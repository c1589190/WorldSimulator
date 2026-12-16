import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewIntake, reconsider } from '../default/pilot/host-review.mjs';
import { parseRulings, translateWithGmLlm } from '../../packages/decision-agent/dist/gm-model.js';
import { parseIntent } from '../../packages/decision-agent/dist/decision/intent.js';

test('DM 单字段工单、明确弃权和兼容旧格式',()=>{
  const text='核实赤字，提出三个方案，暂不削减支出。';
  const {items}=parseIntent(JSON.stringify({orders:[{content:text},{content:text}]}));
  assert.equal(items[0].raw_order,text);
  assert.notEqual(items[0].item_id,items[1].item_id);
  assert.equal(parseIntent('{"orders":[]}').submission_status,'abstained');
  assert.equal(parseIntent('{"orders":[{"content":"  "}]}'),undefined);
  assert.equal(parseIntent('{"submission_status":"abstained","items":[]}').submission_status,'abstained');
});

test('一条错误或重复不丢弃相邻独立裁定',()=>{
  const ok={item_id:'A',mapped:true,outcome:'approved',authority_basis:'确认'};
  for(const invalid of [[{item_id:'B'}],[{...ok,item_id:'B',note:1}],[{...ok,item_id:'B'},{...ok,item_id:'B'}]]) {
    const result=parseRulings(JSON.stringify({translations:[ok,...invalid]}),['A','B']);
    assert.deepEqual([...result.byItemId.keys()],['A']);
    assert.deepEqual([...result.errors.keys()],['B']);
  }
});

test('GM 定向重试只读取目标条款的续办记录，禁止跨条款办结',async()=>{
  const prior=['A','B'].map((item_id,index)=>({item_id,matters:[{
    matter_id:'sha256:'+String(index).repeat(64),subject:item_id,state:'waiting',next:'等待反馈',
  }]}));
  const invoke=async matter=>translateWithGmLlm({seatId:'fr',prior,mandates:[],simDate:'1936-02-01',commodityCatalog:{},
    items:[{item_id:'A',raw_order:'继续办理'}],llm:{baseUrl:'https://fixture.invalid',apiKey:'fixture',model:'fixture',stream:false,
      fetchImpl:async(_url,init)=>{
        const request=JSON.parse(JSON.parse(init.body).messages.at(-1).content);
        assert.deepEqual(request.prior_matters,[prior[0]]);
        const translations=[{item_id:'A',mapped:true,outcome:'approved',matters:[{...matter,state:'closed'}]}];
        return Response.json({choices:[{message:{content:JSON.stringify({translations})}}]});
      }}});
  assert.equal((await invoke(prior[0].matters[0])).byItemId.size,1);
  const invalid=await invoke(prior[1].matters[0]);
  assert.equal(invalid.byItemId.size,0);
  assert.match(invalid.errors.get('A'),/不属于/);
});

test('主持初审可查资料，退回本人，再次核实修订版',async()=>{
  let version=1;
  const calls=[];
  const gm={call:async(name,args)=>{
    calls.push(name);
    if(name==='gm_return_submission') {assert.equal(args.content_hash,'v1');return;}
    return [{decision:{round_id:'r',seat_id:'fr',items:[{raw_order:'核实赤字'}]},content_hash:'v'+version}];
  }};
  const responses=[{action:'read',view:'accounts'},{action:'return',reason:'请核实期限'},{action:'accept'}];
  await reviewIntake({gm,roundId:'r',deadline:Date.now()+10000,seats:[{id:'fr'},{id:'pl'}],choose:async()=>responses.shift(),
    read:async(seat,view)=>{assert.ok(['pending','accounts'].includes(view));return [];},redispatch:async seats=>{assert.deepEqual(seats,[{id:'fr'}]);version++;}});
  assert.deepEqual(calls,['gm_review_intake','gm_return_submission','gm_review_intake']);
});

test('到期待办提示 GM 复核，明确弃权仍保留',async()=>{
  const calls=[];
  const pending=[{reference:'old',review:[{due:true,replies:[]}]}];
  const gm={call:async name=>{calls.push(name);return [{decision:{round_id:'r',seat_id:'fr',items:[]}}];}};
  let queries=0;
  await reviewIntake({gm,roundId:'r',seats:[{id:'fr'}],read:async()=>pending,
    choose:async(_,data)=>{assert.deepEqual(data.evidence.review,pending);return ++queries===1?{action:'return',reason:'补交'}:{action:'accept'};}});
  assert.equal(queries,2);
  assert.deepEqual(calls,['gm_review_intake']);
});

test('GM 只可按冻结原文核对采购商品，不能替换金额或修改结构化条款',async()=>{
  const command={cmd_id:'a',op_type:'UpdateBudgetLine',source_ruling_id:'r',payload:{kind:'procurement',good_id:'error',monthly_cap:300}};
  const bundle={commands:[command],rulings:[{ruling_id:'r',source_type:'seat_item',source_seat_id:'fr',source_ref:'order-1',outcome:'approved',authority_basis:'核实'}]};
  const failure={kind:'validation',command_id:'a',code:'invalid_input'};
  const item={item_id:'order-1',raw_order:'采购小麦，每月上限300'};
  const frozen={submissions:[{decision:{seat_id:'fr',items:[item]}}]};
  const repair=overrides=>reconsider(bundle,failure,async()=>({action:'remap',reason:'核对原文',quote:'小麦',good_id:'grain',...overrides}),frozen,{grain:{name:'小麦'},rice:{name:'稻米'}});
  assert.deepEqual((await repair()).commands[0].payload,{...command.payload,good_id:'grain'});
  assert.equal(command.payload.good_id,'error');
  assert.equal(await repair({monthly_cap:900}),undefined);
  assert.equal(await repair({quote:'稻米',good_id:'rice'}),undefined);
  item.structured={payload:command.payload};
  assert.equal(await repair(),undefined);
});

test('重裁只接受 GM 明示决定，连带暂缓整个关联组，保留无关条款和原单',async()=>{
  const rulings=['A','B','C'].map(id=>({source_type:'seat_item',ruling_id:id,outcome:'approved',command_ids:[id]}));
  const bundle={rulings,commands:rulings.map(({ruling_id:id})=>({cmd_id:id,source_ruling_id:id,requires_commands:id==='B'?['A']:[]}))};
  const failure={kind:'validation',code:'invalid_input',command_id:'A'};
  const approve=async()=>({action:'defer',reason:'待补条件'});
  assert.equal(await reconsider(bundle,failure,async()=>({action:'stop'})),undefined);
  assert.equal(await reconsider(bundle,{...failure,code:'conservation'},approve),undefined);
  const next=await reconsider(bundle,failure,approve);
  assert.deepEqual(next.commands.map(c=>c.cmd_id),['C']);
  assert.deepEqual(next.rulings.map(r=>r.outcome),['deferred','deferred','approved']);
  assert.equal(bundle.commands.length,3);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionLoop } from '../dist/decision/tool-loop.js';
import { prepareCandidate } from '../../../scenarios/default/pilot/assistance.mjs';
import { reviewIntake } from '../../../scenarios/default/pilot/host-review.mjs';

const query = { id:'q', type:'function', function:{name:'world_list_letters',arguments:'{}'} };
const confirmed = { id:'c', type:'function', function:{name:'world_confirm_candidate',arguments:'{}'} };

test('DM 默认连续查阅 40 次并协商 12 次，直到本人确认才结束', async () => {
  let queries=0, discussions=0;
  const result=await decisionLoop({
    messages:[], signal:new AbortController().signal,
    ga:{resume:async()=>undefined, discuss:async()=>{discussions++;return '候选';},
      select:()=>({intent:{items:[]},confirmation:{version:'latest'}})},
    request:async(step,allowTools,consultationOnly)=>{
      assert.equal(allowTools,true);
      assert.equal(consultationOnly,false);
      if (step<40) return {content:null,tool_calls:[query]};
      if (step<52) return {content:'继续核对'};
      return {content:null,tool_calls:[confirmed]};
    },
    toolkit:{async execute(){queries++;return {ok:true,output:'[]'};}},
  });
  assert.equal(queries,40);
  assert.equal(discussions,12);
  assert.equal(result.confirmation.version,'latest');
});

test('无步数上限时主动取消仍立即结束', async () => {
  const stop=new AbortController();
  let calls=0;
  await assert.rejects(decisionLoop({messages:[],signal:stop.signal,
    request:async()=>{assert.ok(++calls<=13);return {content:null,tool_calls:[query]};},
    toolkit:{async execute(){if(calls===13) stop.abort();return {ok:true,output:'[]'};}},
  }),{name:'AbortError'});
  assert.equal(calls,13);
});

test('GA 可按需多次回查本事项早期原文，准备候选仍使用当前版本', async()=>{
  const history=Array.from({length:21},(_,i)=>({actor:'dm',version:String(i),body:{text:String(i)}}));
  let reads=0;
  const result=await prepareCandidate({history:()=>history,prepare:data=>data},'20',async(_,evidence)=>{
    if (reads) assert.equal(evidence.page[0].body.text,String(reads-1));
    if (reads<12) return {action:'read',start:reads++};
    return {orders:[{content:'核对完毕'}]};
  },Date.now()+5000);
  assert.equal(reads,12);
  assert.equal(result.version,'20');
  assert.equal(result.options[0].orders[0].content,'核对完毕');
});

test('GA 查询中取消不会把迟到的回复写入准备区', async()=>{
  const stop=new AbortController();
  const ga={history:()=>[{version:'v',actor:'dm',body:{text:'待查'}}],prepare:()=>assert.fail()};
  await assert.rejects(prepareCandidate(ga,'v',async(_,data,deadline,signal)=>{
    assert.equal(signal,stop.signal);
    stop.abort();
    return {orders:[{content:'迟到的回复'}]};
  },Date.now()+5000,stop.signal),{name:'AbortError'});
});

test('GM 多次查证和退回只重派待澄清席位，截止后禁止继续请求', async()=>{
  let revisions=0, reads=0, firstSeat=0;
  const seats=[{id:'a'},{id:'b'}];
  const options={roundId:'r',deadline:Date.now()+5000,seats,
    gm:{async call(name){if(name==='gm_review_intake') return seats.map(({id})=>({
      content_hash:id+revisions,decision:{round_id:'r',seat_id:id,items:[{raw_order:id}]},
    }));assert.equal(name,'gm_return_submission');}},
    read:async(_,view)=>view==='pending'?[]:++reads,
    choose:async(_,{orders})=>{
      if(orders[0].raw_order==='a'){firstSeat++;return {action:'accept'};}
      if(reads<15) return {action:'read',view:'accounts'};
      return revisions<3?{action:'return',reason:'请澄清'}:{action:'accept'};
    },
    redispatch:async batch=>{assert.deepEqual(batch,[seats[1]]);revisions++;},
  };
  await reviewIntake(options);
  assert.deepEqual([firstSeat,reads,revisions],[1,15,3]);
  await assert.rejects(reviewIntake({...options,deadline:0,choose:()=>assert.fail()}),/初审未完成/);
});

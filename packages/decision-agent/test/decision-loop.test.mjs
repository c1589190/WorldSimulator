import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionLoop } from '../dist/decision/tool-loop.js';

const call = { id: 'read', type: 'function', function: { name: 'world_list_letters', arguments: '{}' } };
const order = JSON.stringify({ submission_status: 'abstained', items: [] });

test('正文与确认或弃权同条时仅保留正文，随后单独确认最新版本', async()=>{
  const saved=[];
  const actions=['world_confirm_candidate','world_abstain','world_confirm_candidate'];
  const result=await decisionLoop({messages:[],signal:new AbortController().signal,
    ga:{resume:async()=>undefined,discuss:async text=>{saved.push(text);return '核对'+text;},
      select:name=>{assert.equal(name,'world_confirm_candidate');return {confirmation:saved.length};}},
    request:async step=>({content:['撤销前案','只做调查',null][step],tool_calls:[{...call,function:{name:actions[step],arguments:'{}'}}]}),
    toolkit:{execute:()=>assert.fail()},
  });
  assert.deepEqual(saved,['撤销前案','只做调查']);
  assert.equal(result.confirmation,2);
});

test('GA 返回旧稿、局部补充或错误结构时保留待译，不生成候选',async()=>{
  const {prepareCandidate}=await import('../../../scenarios/default/pilot/assistance.mjs');
  const old={orders:[{content:'按原案办理'}]};
  const change='撤销前案，只做调查';
  const history=()=>[{actor:'dm',body:{text:'按原案办理'}},{actor:'ga',body:{options:[old]}},
    {actor:'dm',version:'v',body:{text:change}}];
  const ga={history,prepare:data=>data};
  for(const answer of [old,{orders:[{content:change}]},{orders:[]},null,{orders:'错误'}]) {
    assert.deepEqual(await prepareCandidate(ga,'v',async()=>answer),{version:'v',failure:'invalid_translation'});
  }
  const updated=await prepareCandidate(ga,'v',async()=>({orders:[{content:'只做调查'}]}));
  assert.deepEqual(updated.options,[{orders:[{content:'只做调查'}]}]);
});

test('最后一个工具步骤后的格式修正不能再次调用工具', async () => {
  const allowed = [];
  const messages = [];
  const executed = [];
  const result = await decisionLoop({
    messages, maxSteps: 1, allowedCase: () => false,
    request: async (step, tools) => {
      allowed.push(tools);
      return step === 2 ? { content: order } : { content: null, tool_calls: [call] };
    },
    toolkit: { async execute(name) { executed.push(name); return { ok: true, output: '[]' }; } },
  });
  assert.deepEqual(allowed, [true, false, false]);
  assert.deepEqual(executed, ['world_list_letters']);
  assert.equal(result.count, 1);
  assert.equal(result.intent.submission_status, 'abstained');
  assert.equal(messages.filter(m => m.role === 'tool').length, 1);
});

test('查询额度耗尽后只保留协商和本人确认，额外查询不执行', async () => {
  const phases=[];
  let reads=0;
  const confirm={...call,function:{name:'world_confirm_candidate',arguments:'{}'}};
  const result=await decisionLoop({
    messages:[],maxSteps:1,allowedCase:()=>false,
    ga:{resume:async()=>undefined,discuss:async text=>{assert.equal(text,'只调查');return '候选';},
      select:name=>{assert.equal(name,'world_confirm_candidate');return {intent:{items:[]},confirmation:{version:'v'}};}},
    request:async(step,tools,only)=>{
      phases.push(only);
      if (step===2) return {content:'只调查'};
      return {content:null,tool_calls:[step===3?confirm:call]};
    },
    toolkit:{async execute(){reads++;return {ok:true,output:'[]'};}},
  });
  assert.deepEqual(phases,[false,true,true,true]);
  assert.equal(reads,1);
  assert.equal(result.confirmation.version,'v');
});

test('未获准的议题只能修正一次，连续两次失败不生成原单', async () => {
  let attempts = 0;
  await assert.rejects(decisionLoop({
    messages: [], maxSteps: 4, allowedCase: () => false,
    request: async () => {
      attempts++;
      return { content: JSON.stringify({ ...JSON.parse(order), case_id: 'hidden' }) };
    },
  }), { category: 'schema_invalid' });
  assert.equal(attempts, 2);
});

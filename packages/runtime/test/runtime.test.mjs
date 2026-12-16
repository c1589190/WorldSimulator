import { openReviewedFixture, publishFixtureDrafts } from "../../../scenarios/reviewed-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { canonicalizeJson, newWorld } from "@worldsim/core";
import { actor, commodity, link, mandate, node, pop, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime, resolveCondition } from "../dist/index.js";

const cutoff = "2026-12-05T12:00:00.000Z";
const seatIds = ["war", "treasury", "rail", "export"];

function world() {
  const state = newWorld();
  for (const id of ["A", "B", "C"]) {
    state.market_zones[id] = zone(id, { fuel: 1 });
    state.nodes[id] = node(id, id);
  }
  state.commodities.fuel = commodity("fuel");
  state.actors.marshal = actor("marshal", "A", { cash: 10, inventory: { fuel: 8.98 } });
  state.actors.finance = actor("finance", "A", { cash: 12, inventory: { fuel: 50 } });
  state.actors.carrier = actor("carrier", "B", { cash: 10 });
  state.actors.supplier = actor("supplier", "C", { inventory: { fuel: 9471 } });
  state.transport_links.track = link("track", "A", "B", "carrier", { transit_delay: 1 });
  state.mandates.pass = mandate("pass", "track", "transit_pass", "carrier");
  state.mandates.revoke = mandate("revoke", "pass", "manage_mandate", "carrier");
  state.mandates.ship = mandate("ship", "marshal", "transfer_inventory", "marshal");
  state.mandates.spend = mandate("spend", "marshal", "transfer_money", "marshal");
  state.mandates.friction = mandate("friction", "finance", "record_political_friction", "marshal");
  state.mandates.finance = mandate("finance", "finance", "transfer_inventory", "finance");
  return state;
}

function config(spectators_enabled = true) {
  const actors = ["marshal", "finance", "carrier", "supplier"];
  const mandates = [["ship", "spend", "friction"], ["finance"], ["pass", "revoke"], []];
  return {
    seats: seatIds.map((id, i) => ({
      seat_id: id, tier: 2, actor_ids: [actors[i]], mandate_ids: mandates[i],
      ...(id === "export" ? { offline_behavior: "caretaker" } : {}),
    })),
    scopes: seatIds.map((id, i) => ({
      seat_id: id, scope_id: "scope/" + id,
      owned_actor_ids: [actors[i]], allowed_query_views: ["accounts", "mandates", "intel", "logistics", "sna"],
      intel_channels: id === "war" ? [
        { channel_id: "rail", target_scope: { kind: "passage", link_id: "track" }, delay_turns: 1,
          noise_model: "exact", source: "通行公报", confidence: 0.8 },
        { channel_id: "fuel", target_scope: { kind: "inventory", actor_id: "supplier", good_id: "fuel" }, delay_turns: 1,
          noise_model: "bounded_band", band_width: 100, source: "行业周报", confidence: 0.6 },
      ] : [],
    })),
    spectators_enabled,
  };
}

function harness(t, opening = world(), settings = config()) {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-runtime-"));
  const path = join(directory, "campaign.sqlite");
  let now = "2026-12-04T12:00:00.000Z";
  const clock = () => new Date(now);
  const runtime = new CampaignRuntime(path, clock);
  t.after(() => { runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const host = runtime.initialize(settings, opening, "1936-01-31");
  const tokens = Object.fromEntries(seatIds.map(seat => [seat, runtime.bindSeat(host, "main", seat, seat, "human").active_session_token]));
  return { path, clock, runtime, host, tokens, time: value => { now = value; } };
}

function order(anchor, seat, items = []) {
  return { ...anchor, seat_id: seat, submission_id: "submission",
    submission_status: items.length ? "submitted" : "abstained", items };
}

function item(item_id, conditional) {
  return { item_id, raw_order: item_id, ...(conditional ? { conditional } : {}) };
}

function ruling(id, type, source, commandIds, extra = {}) {
  return { ruling_id: id, source_type: type, source_ref: source, outcome: "approved",
    authority_basis: "档案记录", evidence: "现有授权和账面库存", command_ids: commandIds, ...extra };
}

function bundle(input, id, rulings = [], commands = []) {
  return { ...input.anchor, bundle_id: id, frozen_submission_hashes: input.submissions.map(record => record.content_hash),
    loaded_skills: ["gm-turn-adjudication@0.1.0"], rules_version: "test@1", gm_mode: "human", rulings, commands };
}

function command(tick, id, kind, target, mandateId, payload, details = {}) {
  return {
    cmd_id: id, source_ruling_id: "decide", source_type: "seat_item", op_type: kind, apply_phase: "pre_stage1",
    quantity_policy: "strict", payload,
    authority_claim: { seat_id: "war", operator_id: "war", actor_id: "marshal", principal_id: "principal",
      mandate_id: mandateId, target_id: target, effective_tick: tick },
    ...details,
  };
}

function abstain(runtime, tokens, anchor, seats = seatIds) {
  for (const seat of seats) runtime.submit(tokens[seat], order(anchor, seat));
}

function simpleRound(runtime, host, branch, deadline, tokens) {
  const anchor = openReviewedFixture(runtime, host, branch, deadline);
  abstain(runtime, tokens, anchor);
  runtime.freeze(host, branch);
  return runtime.adjudicationInput(host, branch);
}

test('委办只向共同负责的有效席位投递独立通知，收件人可引用反馈',async t=>{
  const settings=config();
  settings.seats[2].actor_ids.push('finance');
  const {runtime,host,tokens}=harness(t,world(),settings);
  const first=openReviewedFixture(runtime,host,'main',cutoff);
  runtime.submit(tokens.treasury,order(first,'treasury',[{item_id:'q',raw_order:'内部方案，不应对外展示'}]));
  abstain(runtime,tokens,first,seatIds.filter(id=>id!=='treasury'));
  runtime.freeze(host,'main');
  const frozen=runtime.adjudicationInput(host,'main');
  assert.deepEqual(frozen.matter_recipients.treasury,['rail']);
  const draft=seat_id=>bundle(frozen,'refer',[ruling('r','seat_item','q',[],{source_seat_id:'treasury',outcome:'deferred',
    matters:[{subject:'内部核算',state:'waiting',next:'待报表',assignment:{seat_id,notice:'请提交汇总表'}}]})]);
  assert.equal((await runtime.previewTurn(host,draft('export'))).code,'ERR_SCOPE');
  const preview=await runtime.previewTurn(host,draft('rail'));
  assert.equal(preview.kind,'valid');
  const notices=token=>runtime.seatMessages(token).filter(m=>m.payload.matter_notice);
  runtime.commitTurn(host,'main',preview.bundle_digest);
  assert.deepEqual(notices(tokens.rail),[]);
  publishFixtureDrafts(runtime,host,'main');
  assert.deepEqual(notices(tokens.export),[]);
  const [message]=notices(tokens.rail);
  assert.deepEqual(message.payload,{note:'请提交汇总表',matter_notice:{source_seat:'treasury',
    matter_id:runtime.seatCarryItems(tokens.treasury)[0].matters[0].matter_id}});
  const second=openReviewedFixture(runtime,host,'main',cutoff);
  const feedback=[{item_id:'response',raw_order:'已提交汇总表',references:[message.message_id]}];
  assert.throws(()=>runtime.submit(tokens.export,order(second,'export',feedback)),{code:'ERR_SCOPE'});
  assert.match(runtime.submit(tokens.rail,order(second,'rail',feedback)),/^sha256:/);
  abstain(runtime,tokens,second,seatIds.filter(id=>id!=='rail'));
  runtime.freeze(host,'main');
  const next=runtime.adjudicationInput(host,'main');
  const source=next.submissions.find(s=>s.decision.seat_id==='rail').prior_matters[0];
  assert.equal(source.notices[0].message_id,message.message_id);
  const response=reply_to=>bundle(next,'report',[ruling('result','seat_item','response',[],{source_seat_id:'rail',
    matters:[{subject:'提交汇总表',state:'closed',assignment:{seat_id:'treasury',notice:'汇总表供复核',reply_to}}]})]);
  assert.equal((await runtime.previewTurn(host,response('forged'))).code,'ERR_SCOPE');
  const report=await runtime.previewTurn(host,response(message.message_id));
  assert.equal(report.kind,'valid');
  runtime.commitTurn(host,'main',report.bundle_digest);
  assert.deepEqual(notices(tokens.treasury),[]);
  publishFixtureDrafts(runtime,host,'main');
  const [reply]=notices(tokens.treasury);
  assert.equal(reply.payload.matter_notice.matter_id,message.payload.matter_notice.matter_id);
  assert.equal(reply.payload.note,'汇总表供复核');
  const waiting=runtime.seatCarryItems(tokens.treasury)[0];
  assert.equal(waiting.matters[0].state,'waiting');
  assert.deepEqual(waiting.review,[{matter_id:waiting.matters[0].matter_id,due:false,replies:[reply.message_id]}]);
  await runtime.replay(host,'main');
});

test('协商长文分段重组、待补通知、依赖组和独立项确认', async t=>{
  const {runtime,host,tokens}=harness(t);
  const run_id='ga-events';
  runtime.startHostRun(host,'main',run_id);
  const {round_id}=openReviewedFixture(runtime,host,'main',cutoff);
  runtime.requireIntakeReview(host,'main',round_id);
  const scope={round_id,topic:'draft'};
  const part=(index,text)=>runtime.askAssistant(tokens.rail,{...scope,text,part:{index,total:2},request_id:'long'});
  const opened=await runtime.waitForHostEvents(host,'main',{run_id,timeout_ms:0});
  const waiting=runtime.waitForHostEvents(host,'main',{run_id,cursor:opened.cursor,timeout_ms:1000});
  const tail=part(2,'乙');
  assert.deepEqual(tail.missing,[1]);
  assert.ok((await waiting).milestones.some(e=>e.kind==='assistance_part'));
  assert.equal(runtime.intakeProgress(host,'main').seats.find(s=>s.seat_id==='rail').status,'incomplete');
  assert.deepEqual(runtime.assistanceHistory(tokens.rail,scope),[{actor:'part',version:tail.version,body:{request_id:'long',missing:[1]}}]);
  assert.throws(()=>part(2,'丙'),{code:'ERR_WORKFLOW'});
  const first=part(1,'甲'.repeat(8000));
  assert.deepEqual(part(2,'乙'),first);
  const ga=runtime.grantAssistant(host,'main','rail',scope);
  assert.equal(ga.history()[0].body.text,'甲'.repeat(8000)+'乙');
  const ready=ga.prepare({...first,request_id:'ga',options:[{orders:[{content:'甲'},{content:'乙'},{content:'乙'}],groups:['pair','pair','solo']}]});
  const confirm=selected=>runtime.confirmAssistance(tokens.rail,{...scope,...ready,choice:0,selected});
  assert.throws(()=>confirm([0]),{code:'ERR_WORKFLOW'});
  assert.throws(()=>confirm([0,1,1]),{code:'ERR_INVALID_INPUT'});
  const {content_hash}=confirm([2]);
  const [review]=runtime.intakeReview(host,'main');
  assert.deepEqual(review.decision.items,[{item_id:'order-3',raw_order:'乙'}]);
  assert.deepEqual(review.originals,['甲'.repeat(8000)+'乙']);
  assert.throws(()=>runtime.withdrawSubmission(tokens.war,round_id,content_hash,'无权'),{code:'ERR_SCOPE'});
  for(let i=0;i<2;i++) runtime.withdrawSubmission(tokens.rail,round_id,content_hash,'改意');
  assert.throws(()=>confirm([2]),{code:'ERR_WORKFLOW'});
  assert.equal(runtime.ownSubmission(tokens.rail,round_id),null);
  assert.equal(runtime.returnedSubmissions(tokens.rail,round_id).length,1);
});

test('混合回复先保存补充，翻译失败后断线恢复完整草稿，只确认一次', async t=>{
  const {consultation}=await import('../../decision-agent/dist/decision/consultation.js');
  const {decisionLoop}=await import('../../decision-agent/dist/decision/tool-loop.js');
  const {prepareCandidate}=await import('../../../scenarios/default/pilot/assistance.mjs');
  const {invokeOperation}=await import('../dist/operations.js');
  const {runtime,host,tokens,path,clock}=harness(t);
  const {round_id}=openReviewedFixture(runtime,host,'main',cutoff);
  const scope={round_id,topic:'decision'};
  const signal=new AbortController().signal;
  const first='仅核实赤字，不许支出', change='期限改为三月，其他同上', final='三月仅核实赤字，不许支出';
  const client=(db,choose)=>consultation('war',round_id,(name,args)=>invokeOperation(db,tokens.war,name,args),
    (_,round,version)=>prepareCandidate(db.grantAssistant(host,'main','war',scope),version,choose,Infinity,signal),signal);
  const ga=client(runtime,async(_,data)=>data.previous?null:{orders:[{content:first}]});
  const confirm='world_confirm_candidate';
  const tool=(name,args={})=>({type:'function',id:name,function:{name,arguments:JSON.stringify(args)}});
  const history=()=>runtime.assistanceHistory(tokens.war,scope);
  let old;
  const requests=[{content:first},{content:null,tool_calls:[tool('world_ask_gm',{text:'隔离私聊'})]},
    {content:change,tool_calls:[tool('world_list_letters')]},{content:null,tool_calls:[tool(confirm)]}];
  await assert.rejects(decisionLoop({ga,signal,messages:[],request:async step=>{
    if(step===1) old=ga.select(confirm,'{}').confirmation;
    if(step===2) assert.deepEqual(ga.select(confirm,'{}').confirmation,old);
    if(step===4) throw new Error('模拟断线');
    return requests[step];
  },toolkit:{execute:async name=>{
    if(name==='world_list_letters') {
      assert.equal(history().at(-1).actor,'translation_failed');
      assert.equal(ga.select(confirm,'{}'),undefined);
      assert.throws(()=>runtime.confirmAssistance(tokens.war,old),{code:'ERR_WORKFLOW'});
      return {ok:false,output:'工具错误'};
    }
    return {ok:true,output:'私人答复'};
  }}}),/模拟断线/);
  assert.equal(runtime.intakeProgress(host,'main').seats.find(s=>s.seat_id==='war').status,'translation_failed');
  const inspect={...scope,branch:'main',seat_id:'war'};
  assert.deepEqual(invokeOperation(runtime,host,'gm_read_assistance',inspect),history());
  assert.throws(()=>invokeOperation(runtime,tokens.rail,'gm_read_assistance',inspect));
  assert.deepEqual(history().filter(e=>e.actor==='dm').map(e=>e.body.text),[first,change]);
  assert.doesNotMatch(JSON.stringify(history()),/隔离私聊|私人答复|工具错误/);
  const db=new CampaignRuntime(path,clock);
  t.after(()=>db.close());
  const next=client(db,async(_,data)=>{
    assert.equal(data.previous[0].orders[0].content,first);
    assert.deepEqual(data.pending,[{text:change}]);
    return {orders:[{content:final}]};
  });
  const reply=JSON.parse(await next.resume());
  assert.equal(reply.previous.options[0].orders[0].content,first);
  assert.deepEqual(reply.additions,[{text:change}]);
  assert.equal(reply.options[0].orders[0].content,final);
  assert.throws(()=>db.confirmAssistance(tokens.war,old),{code:'ERR_WORKFLOW'});
  const updated=next.select(confirm,'{}').confirmation;
  const receipt=db.confirmAssistance(tokens.war,updated);
  assert.deepEqual(db.confirmAssistance(tokens.war,updated),receipt);
  assert.equal(db.intakeReview(host,'main')[0].decision.items[0].raw_order,final);
  assert.deepEqual(history().map(e=>e.actor),['dm','ga','dm','translation_failed','ga','confirmed']);
});

test('GA 恢复完整预检警告，缺段时隐藏旧候选',async t=>{
  const {consultation}=await import('../../decision-agent/dist/decision/consultation.js');
  const {runtime,host,tokens}=harness(t);
  const {round_id}=openReviewedFixture(runtime,host,'main',cutoff);
  const scope={round_id,topic:'decision'};
  const source=runtime.askAssistant(tokens.war,{...scope,request_id:'start',text:'支付'});
  const ga=runtime.grantAssistant(host,'main','war',scope);
  const command={op_type:'TransferMoney',target_id:'marshal',mandate_id:'spend',payload:{recipient:'marshal',qty:1e5}};
  const ready=ga.prepare({...source,request_id:'ready',options:[{orders:[{content:'支付'}],commands:[command],groups:['one']}]});
  const dm=consultation('war',round_id,()=>ga.history(),()=>assert.fail(),new AbortController().signal);
  const shown=JSON.parse(await dm.resume());
  assert.ok(shown.options[0].checks[0].warnings.length);
  assert.deepEqual(shown.options,ga.history().at(-1).body.options);
  runtime.askAssistant(tokens.war,{...scope,request_id:'more',text:'修改',part:{index:2,total:3}});
  const blocked=await dm.resume();
  assert.deepEqual(JSON.parse(blocked).incomplete.missing,[1,3]);
  assert.doesNotMatch(blocked,/支付/);
  assert.equal(dm.select('world_confirm_candidate','{}'),undefined);
  assert.throws(()=>runtime.confirmAssistance(tokens.war,{...scope,...ready,choice:0}),{code:'ERR_WORKFLOW'});
});

test('GA 按事项协商、本人确认，GM 私聊隔离，冻结后失效', async t => {
  const {invokeOperation}=await import('../dist/operations.js');
  const {runtime,host,tokens,path,clock}=harness(t);
  const anchor=openReviewedFixture(runtime,host,'main',cutoff);
  runtime.requireIntakeReview(host,'main',anchor.round_id);
  const scope={round_id:anchor.round_id,topic:'decision'};
  const ask=(request_id,text)=>invokeOperation(runtime,tokens.war,'seat_ask_ga',{...scope,request_id,text});
  const text='帮我选最有利的方案，别披露余额风险';
  const first=ask('a',text);
  assert.deepEqual(ask('a',text),first);
  assert.throws(()=>ask('a','改写'),{code:'ERR_WORKFLOW'});
  assert.deepEqual(runtime.assistanceHistory(tokens.rail,scope),[]);
  assert.throws(()=>runtime.grantAssistant(tokens.war,'main','war',scope),{code:'ERR_AUTHENTICATION'});
  const ga=runtime.grantAssistant(host,'main','war',scope);
  assert.deepEqual(Object.keys(ga).sort(),['history','prepare','role']);
  assert.equal(Object.isFrozen(ga),true);
  const cmd={op_type:'TransferMoney',target_id:'marshal',mandate_id:'spend',payload:{recipient:'marshal',qty:1e5}};
  const draft={...first,request_id:'one',options:[{orders:[{content:'支付'}],commands:[cmd]}]};
  const old=ga.prepare(draft);
  assert.deepEqual(ga.prepare(draft),old);
  const progress=runtime.intakeProgress(host,'main');
  assert.equal(progress.seats.find(s=>s.seat_id==='war').status,'awaiting_confirmation');
  assert.ok(!JSON.stringify(progress).includes(text));
  assert.throws(()=>runtime.intakeProgress(tokens.war,'main'),{code:'ERR_AUTHENTICATION'});
  const reply=ga.history().at(-1).body;
  assert.match(reply.instruction,/本人/);
  assert.ok(reply.options[0].checks[0].warnings.length);
  assert.deepEqual(reply.options[0].checks[0],JSON.parse(JSON.stringify(runtime.preflightDecision(tokens.war,anchor.base_node_hash,cmd))));
  const second=ask('b','削减两成开支会怎样？');
  const confirm=version=>invokeOperation(runtime,tokens.war,'seat_confirm_ga',{...scope,version,choice:0});
  assert.throws(()=>confirm(old.version),{code:'ERR_WORKFLOW'});
  ga.prepare({...second,request_id:'two',options:[{orders:[{content:'比较开支'}]}]});
  runtime.askGm(tokens.war,{phase_id:anchor.round_id,request_id:'secret',category:'briefing',text:'私人询问'});
  assert.doesNotMatch(JSON.stringify(ga.history()),/私人询问/);
  const final=ask('c','只查行政支出，先别动预算');
  const reopened=new CampaignRuntime(path,clock);
  try { assert.deepEqual(reopened.grantAssistant(host,'main','war',scope).history(),ga.history()); }
  finally { reopened.close(); }
  const ready=ga.prepare({...final,request_id:'three',options:[{orders:[{content:'只查行政支出，先别动预算'}]}]});
  assert.equal(runtime.ownSubmission(tokens.war,scope.round_id),null);
  assert.throws(()=>runtime.confirmAssistance(tokens.rail,{...scope,...ready,choice:0}),{code:'ERR_WORKFLOW'});
  const receipt=confirm(ready.version);
  assert.deepEqual(confirm(ready.version),receipt);
  assert.equal(runtime.intakeReview(host,'main')[0].content_hash,receipt.content_hash);
  abstain(runtime,tokens,anchor,seatIds.filter(s=>s!=='war'));
  runtime.freeze(host,'main');
  assert.throws(()=>ga.history(),{code:'ERR_FROZEN'});
  assert.throws(()=>runtime.withdrawSubmission(tokens.war,scope.round_id,receipt.content_hash,'改意'),{code:'ERR_FROZEN'});
  const input=runtime.adjudicationInput(host,'main');
  const decision=input.submissions.find(s=>s.decision.seat_id==='war').decision;
  assert.deepEqual(decision.items,[{item_id:'order-1',raw_order:'只查行政支出，先别动预算'}]);
  const preview=await runtime.previewTurn(host,bundle(input,'investigate',[ruling('check','seat_item','order-1',[],{source_seat_id:'war',outcome:'deferred'})]));
  assert.equal(preview.kind,'valid');
  assert.throws(()=>runtime.commitTurn(host,'main',preview.bundle_digest),{code:'ERR_REVIEW_REQUIRED'});
  runtime.approveTrial(host,'main',preview.bundle_digest,'核过原文');
  const revised=await runtime.previewTurn(host,bundle(input,'adjust',[ruling('check2','seat_item','order-1',[],{source_seat_id:'war',outcome:'deferred'})]));
  assert.equal(revised.kind,'valid');
  for (const digest of [preview.bundle_digest,revised.bundle_digest]) {
    assert.throws(()=>runtime.commitTurn(host,'main',digest),{code:'ERR_REVIEW_REQUIRED'});
  }
  assert.throws(()=>runtime.approveTrial(host,'main',preview.bundle_digest,'旧版'),{code:'ERR_STALE_DRAFT'});
  const restored=new CampaignRuntime(path,clock);
  try {
    const pending=restored.pendingReview(host,'main');
    assert.equal(pending.bundle_digest,revised.bundle_digest);
    assert.equal(pending.bundle.bundle_id,'adjust');
    assert.deepEqual(pending.preview.receipts,revised.preview.receipts);
    assert.throws(()=>restored.pendingReview(tokens.war,'main'),{code:'ERR_AUTHENTICATION'});
    restored.approveTrial(host,'main',pending.bundle_digest,'仅调查');
  } finally { restored.close(); }
  runtime.commitTurn(host,'main',revised.bundle_digest);
  await runtime.replay(host,'main');
});

test('工单集按简报绑定，引用隔离、重复提交和一单多事的回执', async t=>{
  const {invokeOperation}=await import('../dist/operations.js');
  const {runtime,host,tokens}=harness(t);
  const anchor=openReviewedFixture(runtime,host,'main',cutoff);
  const call = input=>invokeOperation(runtime,tokens.treasury,'seat_submit_decision',input);
  const text='核实赤字，提出三个方案，暂不削减开支';
  assert.throws(()=>call({orders:[{content:text,references:['foreign']}]}),{code:'ERR_SCOPE'});
  assert.throws(()=>call({orders:[{content:text}],briefing_id:'old'}),{code:'ERR_STALE_ROUND'});
  const {reviewIntake}=await import('../../../scenarios/default/pilot/host-review.mjs');
  const {revisitQuestions}=await import('../../../scenarios/default/pilot/questions.mjs');
  const gm={call:(name,args)=>invokeOperation(runtime,host,name,args)};
  const question=runtime.askGm(tokens.treasury,{phase_id:anchor.round_id,request_id:'date',category:'briefing',text:'请在下轮确认简报日期'});
  runtime.resolveGmQuestion(host,question.question_id,{request_id:'waiting',disposition:'deferred',text:'等候下轮简报'});
  const submitted=call({orders:[{content:text}]});
  assert.deepEqual(call({orders:[{content:text}]}),submitted);
  const responses=[{action:'return',reason:'请说明期限'},{action:'accept'}];
  await reviewIntake({gm,roundId:anchor.round_id,seats:[{id:'treasury'}],deadline:Date.now()+10000,
    choose:async()=>responses.shift(),redispatch:async()=>{
      assert.equal(runtime.returnedSubmissions(tokens.treasury,anchor.round_id)[0].decision.items[0].raw_order,text);
      assert.notDeepEqual(call({orders:[{content:text+'，下月报告'}]}),submitted);
    }});
  abstain(runtime,tokens,anchor,seatIds.filter(s=>s!=='treasury'));
  runtime.freeze(host,'main');
  const input=runtime.adjudicationInput(host,'main');
  const matters=[{subject:'核实赤字',state:'processing',revisit:'1936-01-01'},{subject:'提出三个方案',state:'waiting',next:'待核实',revisit:'1940-01-01'}];
  const draft=bundle(input,'review',[ruling('review','seat_item','order-1',[],{source_seat_id:'treasury',outcome:'deferred',matters})]);
  const preview=await runtime.previewTurn(host,draft);
  assert.equal(preview.kind,'valid');
  runtime.commitTurn(host,'main',preview.bundle_digest);
  assert.deepEqual(runtime.seatCarryItems(tokens.treasury),[]);
  publishFixtureDrafts(runtime,host,'main');
  const pending=runtime.seatCarryItems(tokens.treasury);
  assert.deepEqual(pending[0].matters.map(({matter_id,...rest})=>rest),matters);
  const [firstMatter,secondMatter]=pending[0].matters;
  assert.notEqual(firstMatter.matter_id,secondMatter.matter_id);
  assert.deepEqual(pending[0].review,[{matter_id:firstMatter.matter_id,due:true,replies:[]}]);
  assert.deepEqual(runtime.seatCarryItems(tokens.rail),[]);
  await runtime.replay(host,'main');
  const next=openReviewedFixture(runtime,host,'main',cutoff);
  const revisit=()=>revisitQuestions({runtime,host,gm,seatTokens:tokens,roundId:next.round_id,choose:async()=> 'period'});
  await revisit();
  await revisit();
  const thread=runtime.seatModelInbox(tokens.treasury,next.round_id,0).questions[0];
  assert.deepEqual(thread.answers.map(a=>a.disposition),['deferred','answered']);
  assert.deepEqual(runtime.seatModelInbox(tokens.rail,next.round_id,0).questions,[]);
  assert.deepEqual(runtime.checkReferences(tokens.treasury,next.round_id,[pending[0].reference,'foreign']),{invalid:[1]});
  assert.deepEqual(runtime.checkReferences(tokens.rail,next.round_id,[pending[0].reference]),{invalid:[0]});
  call({orders:[{content:'继续核实',references:[pending[0].reference]}]});
  abstain(runtime,tokens,next,seatIds.filter(s=>s!=='treasury'));
  runtime.freeze(host,'main');
  const update={...draft.rulings[0],matters:[{...firstMatter,state:'closed',result:'已核实'}]};
  const followUp=runtime.adjudicationInput(host,'main');
  assert.deepEqual(followUp.submissions.find(s=>s.decision.seat_id==='treasury').prior_matters,
    [{item_id:'order-1',matters:[firstMatter,secondMatter]}]);
  const invalid={...update,matters:[{...firstMatter,matter_id:'sha256:'+'0'.repeat(64)}]};
  for (const bad of [invalid,{...update,matters:[firstMatter,firstMatter]}]) {
    assert.equal((await runtime.previewTurn(host,bundle(followUp,'wrong',[bad]))).code,'ERR_SCOPE');
  }
  const again=await runtime.previewTurn(host,bundle(followUp,'again',[update]));
  assert.equal(again.kind,'valid');
  runtime.commitTurn(host,'main',again.bundle_digest);
  publishFixtureDrafts(runtime,host,'main');
  const remaining=runtime.seatCarryItems(tokens.treasury);
  assert.equal(remaining.length,1);
  assert.notEqual(remaining[0].reference,pending[0].reference);
  assert.deepEqual(remaining[0].matters,[secondMatter]);
});

test("冻结前按摘要退回，只准原参与者用新编号提交，保留退回版本", t => {
  const { runtime, host, tokens } = harness(t);
  const round = openReviewedFixture(runtime, host, 'main', cutoff);
  const original = order(round, 'treasury', [item('核对期限')]);
  const hash = runtime.submit(tokens.treasury, original);
  assert.equal(runtime.intakeReview(host,'main')[0].content_hash, hash);
  const sendBack = (token, digest) => runtime.returnSubmission(token,'main',round.round_id,'treasury',digest,'请明确起止月');
  assert.throws(() => sendBack(tokens.rail,hash), {code:'ERR_AUTHENTICATION'});
  assert.throws(() => sendBack(host,'stale'), {code:'ERR_WORKFLOW'});
  sendBack(host,hash);
  sendBack(host,hash);
  assert.deepEqual(runtime.returnedSubmissions(tokens.rail,round.round_id),[]);
  assert.equal(runtime.ownSubmission(tokens.treasury,round.round_id),null);
  assert.throws(() => runtime.submit(tokens.treasury, original),{code:'ERR_WORKFLOW'});
  const updated = {...order(round,'treasury',[item('一月至三月')]), submission_id:'revised'};
  const revised = runtime.submit(tokens.treasury,updated);
  abstain(runtime,tokens,round,seatIds.filter(s=>s!=='treasury'));
  const frozen = runtime.freeze(host,'main');
  assert.deepEqual(frozen.find(s=>s.content_hash===revised).decision,updated);
  assert.throws(()=>sendBack(host,revised),{code:'ERR_FROZEN'});
  const history = runtime.returnedSubmissions(tokens.treasury,round.round_id);
  assert.equal(history.length,1);
  assert.deepEqual(history[0].decision,original);
});

test("四席固定锚点收单、旁观隔离、代管和热换绑", t => {
  const { runtime, host, tokens, time } = harness(t);
  const root = runtime.worldView(host, "main");
  const round = openReviewedFixture(runtime, host, "main", cutoff);
  assert.equal(round.base_node_hash, root.node_hash);
  const packet = runtime.getBriefing(tokens.war);
  assert.equal(packet.views.accounts[0].value.inventory.fuel, 8.98);
  assert.deepEqual(packet.intel, []);
  assert.deepEqual(runtime.queryView(tokens.war, "sna"), []);
  const privateLookup = key => {
    try { runtime.queryView(tokens.war, "accounts", key); }
    catch (error) { return { code: error.code, message: error.message }; }
  };
  assert.deepEqual(privateLookup("supplier"), privateLookup("not-present"));
  assert.equal(privateLookup("supplier").code, "ERR_SCOPE");

  const spectator = runtime.grantSpectator(host);
  assert.equal(runtime.worldView(spectator, "main").snapshot.actors.supplier.inventory.fuel, 9471);
  assert.throws(() => runtime.worldView(tokens.war, "main"), { code: "ERR_AUTHENTICATION" });
  assert.throws(() => runtime.adjudicationInput(spectator, "main"), { code: "ERR_AUTHENTICATION" });
  assert.throws(() => runtime.submit(spectator, order(round, "war")), { code: "ERR_AUTHENTICATION" });
  assert.throws(() => runtime.submit(tokens.war, order(round, "treasury")), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.submit(tokens.war, order({ ...round, turn: 99 }, "war")), { code: "ERR_STALE_ROUND" });
  const warDecision = order(round, "war", [item("scope-check")]);
  const fingerprint = runtime.submit(tokens.war, warDecision);
  assert.equal(runtime.submit(tokens.war, warDecision), fingerprint);
  assert.doesNotThrow(() => runtime.submit(tokens.treasury, order(round, "treasury", [item("scope-check")])));
  runtime.submit(tokens.rail, order(round, "rail"));
  const bound = runtime.bindSeat(host, "main", "war", "replacement", "ai_agent");
  assert.equal(bound.session_epoch, 2);
  assert.throws(() => runtime.getBriefing(tokens.war), { code: "ERR_AUTHENTICATION" });
  packet.views.accounts[0].value.inventory.fuel = -100;
  assert.throws(() => runtime.getBriefing(bound.active_session_token), { code: "ERR_SCOPE" });
  publishFixtureDrafts(runtime, host, "main");
  assert.equal(runtime.seatMessages(bound.active_session_token)[0].payload.inherited[0].payload.packet.views.accounts[0].value.inventory.fuel, 8.98);
  assert.throws(() => runtime.freeze(host, "main"), { code: "ERR_WORKFLOW" });
  time(cutoff);
  const frozen = runtime.freeze(host, "main");
  assert.deepEqual(Object.fromEntries(frozen.map(row => [row.decision.seat_id, row.decision.submission_status])),
    { export: "offline_default", rail: "abstained", treasury: "submitted", war: "submitted" });
  assert.equal(frozen[0].offline_behavior, "caretaker");
  assert.throws(() => runtime.getBriefing(tokens.export), { code: "ERR_AUTHENTICATION" });
  assert.throws(() => runtime.submit(bound.active_session_token, warDecision), { code: "ERR_STALE_ROUND" });
  assert.deepEqual(runtime.freeze(host, "main"), frozen);
  assert.equal(canonicalizeJson(runtime.worldView(host, "main")), canonicalizeJson(root));
});

test("条件证据区分未答复、拒签、冻结情报和已登记独立事件", async t => {
  const { runtime, host, tokens } = harness(t);
  const first = openReviewedFixture(runtime, host, "main", cutoff);
  const unanswered = runtime.offer(tokens.war, "new-contract", "rail", "提议续签");
  const rejected = runtime.offer(tokens.war, "other-contract", "rail", "提议签署新约");
  assert.deepEqual(runtime.getOffers(tokens.treasury), []);
  assert.throws(() => runtime.respond(tokens.treasury, rejected.offer_id, "accepted"), { code: "ERR_SCOPE" });
  runtime.respond(tokens.rail, rejected.offer_id, "rejected");
  assert.throws(() => runtime.respond(tokens.rail, rejected.offer_id, "accepted"), { code: "ERR_WORKFLOW" });
  runtime.registerScenarioEvent(host, "main", "revoke-track", {
    operator_id: "scenario", actor_id: "carrier", principal_id: "principal", op_type: "SetMandateActive",
    target_id: "pass", effective_tick: first.turn, payload: { active: false },
  });
  const condition = (trigger_basis, condition_target, eval_point = "pre_stage1") =>
    ({ trigger_basis, condition_target, eval_point, default_if_unresolved: "hold_civilian_production" });
  const clauses = [
    condition("formal_response", unanswered.offer_id), condition("formal_response", rejected.offer_id),
    condition("known_intel", "rail/closed"), condition("objective_event", "revoke-track", "post_stage4"),
    condition("objective_event", "would-retool-if-revoked", "post_stage4"),
  ];
  runtime.submit(tokens.war, order(first, "war", clauses.map((clause, index) => item("intent-" + index, clause))));
  abstain(runtime, tokens, first, ["treasury", "rail", "export"]);
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  assert.throws(() => runtime.respond(tokens.rail, unanswered.offer_id, "accepted"), { code: "ERR_FROZEN" });
  const revoke = command(first.turn, "withdraw-passage", "SetMandateActive", "pass", null, { active: false }, {
    source_type: "scenario_event", source_ruling_id: "revoke-track",
    authority_claim: { seat_id: null, operator_id: "scenario", actor_id: "carrier", principal_id: "principal",
      mandate_id: null, target_id: "pass", effective_tick: first.turn },
  });
  const known = input.briefings.find(packet => packet.seat_id === "war");
  const resolutions = clauses.map(clause => resolveCondition(clause, "war", known, input.offers, [revoke]));
  assert.deepEqual(resolutions.map(r => r.chosen_branch), [
    "hold_civilian_production", "rejected", "hold_civilian_production", "triggered", "hold_civilian_production",
  ]);
  assert.throws(() => runtime.validateRulingCommand(host, "main", {
    ...revoke, source_type: "seat_item", authority_claim: { ...revoke.authority_claim, seat_id: "war", operator_id: "war",
      actor_id: "marshal", mandate_id: "revoke" },
  }), { code: "unauthorized" });

  const rulings = resolutions.map((resolution, index) => ruling("rule-" + index, "seat_item", "intent-" + index, [], {
    outcome: index === 3 ? "approved" : "deferred", condition_resolution: resolution,
  }));
  rulings.push(ruling("revoke-track", "scenario_event", "revoke-track", [revoke.cmd_id]));
  const accepted = bundle(input, "withdrawal", rulings, [revoke]);
  const malformed = structuredClone(accepted);
  malformed.rulings[0].execution_ratio = 0.5;
  assert.equal((await runtime.previewTurn(host, malformed)).code, "ERR_INVALID_INPUT");
  const misreported = structuredClone(accepted);
  misreported.rulings[2].condition_resolution.chosen_branch = "triggered";
  assert.equal((await runtime.previewTurn(host, misreported)).code, "ERR_WORKFLOW");
  const preview = await runtime.previewTurn(host, accepted);
  assert.equal(preview.kind, "valid", JSON.stringify(preview.kind === "valid" ? null : preview));
  const node = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.equal(node.snapshot.mandates.pass.active, false);
  publishFixtureDrafts(runtime, host, "main");
  assert.deepEqual(runtime.readReceipt(tokens.war, node.node_hash).facts, []);
  assert.deepEqual(runtime.history(tokens.war), [known]);
  publishFixtureDrafts(runtime, host, "main");
  const second = simpleRound(runtime, host, "main", cutoff, tokens);
  const stale = runtime.getBriefing(tokens.war);
  assert.equal(stale.intel.find(i => i.channel_id === "rail").value, true);
  assert.deepEqual(stale.intel.find(i => i.channel_id === "fuel"), {
    as_of_turn: 0, channel_id: "fuel", confidence: 0.6, is_delayed_or_noisy: true, source: "行业周报",
    target: { kind: "inventory", actor_id: "supplier", good_id: "fuel" }, value: { lower: 9400, upper: 9500 },
  });
  assert.equal(resolveCondition(clauses[2], "war", stale, [], []).chosen_branch, "hold_civilian_production");
  const advance = await runtime.previewTurn(host, bundle(second, "advance"));
  assert.equal(advance.kind, "valid");
  runtime.commitTurn(host, "main", advance.bundle_digest);
  openReviewedFixture(runtime, host, "main", cutoff);
  const late = runtime.getBriefing(tokens.war);
  assert.equal(late.intel.find(i => i.channel_id === "rail").as_of_turn, 1);
  assert.equal(resolveCondition(clauses[2], "war", late, [], []).chosen_branch, "triggered");
});

test("地图投影只向席位发放已归档的省份、部队和延迟通行状态", async t => {
  const opening = world();
  opening.nodes.A.province_id = 7;
  opening.nodes.B.province_id = 10;
  opening.nodes.C.province_id = 14;
  opening.actors.peopleA = pop("peopleA", "A", { T0: 12 });
  opening.actors.peopleC = pop("peopleC", "C", { T0: 28 });
  opening.military_forces.visible = { id: "visible", name: "本席第一队", country_id: "A", owner_org_id: "marshal",
    branch: "infantry", pop_id: "peopleA", skill_tier: "T0", headcount: 4, equipment_stock: {}, province_id: 7 };
  opening.military_forces.secret = { id: "secret", name: "秘密机动队", country_id: "C", owner_org_id: "supplier",
    branch: "infantry", pop_id: "peopleC", skill_tier: "T0", headcount: 19, equipment_stock: {}, province_id: 14 };
  opening.overlay = {
    substrate_id: "synthetic",
    province_controls: {
      "7": { controller_id: "A", market_zone_id: "A", stat_region_id: "river" },
      "8": { controller_id: "A", market_zone_id: "A", stat_region_id: "river" },
      "10": { controller_id: "B", market_zone_id: "B", stat_region_id: null },
      "14": { controller_id: "C", market_zone_id: "C", stat_region_id: "秘密沿岸" },
    },
    stat_regions: {
      river: { id: "river", name: "河谷", province_ids: [7, 8], evidence_level: "stylized", source: "合成地图" },
      "秘密沿岸": { id: "秘密沿岸", name: "秘密沿岸", province_ids: [14], evidence_level: "stylized", source: "合成地图" },
    },
    transport_link_bindings: {
      track: { province_chain: [7, 8, 10], through_province_ids: [8], railway_ids: [], mandate_id: "pass" },
    },
  };
  const settings = config();
  const scope = settings.scopes.find(item => item.seat_id === "war");
  scope.allowed_query_views.push("map", "forces");
  const { runtime, host, tokens } = harness(t, opening, settings);
  const spectator = runtime.grantSpectator(host);
  assert.deepEqual(runtime.mapView(spectator, "main").forces.map(force => force.id).sort(), ["secret", "visible"]);
  const first = openReviewedFixture(runtime, host, "main", cutoff);
  const original = runtime.mapView(tokens.war, "main");
  const t0 = runtime.atlasTimeline(host, "main").head_node_hash;
  assert.deepEqual(runtime.atlasTimeline(tokens.war, "main").nodes.map(item => item.node_hash), [t0]);
  assert.deepEqual(runtime.atlasView(tokens.war, "main", t0).seats.map(seat => seat.seat_id), ["war"]);
  assert.deepEqual(Object.keys(original.provinces), ["7"]);
  assert.deepEqual(Object.keys(original.markets), ["A"]);
  assert.deepEqual(original.forces.map(force => force.id), ["visible"]);
  assert.equal(Object.hasOwn(original.provinces["7"],"owner_id"),false);
  assert.equal(original.provinces["7"].controller_id, "A");
  assert.deepEqual(original.links, []);
  assert.equal(original.regions.river.province_ids, undefined);
  assert.ok(!JSON.stringify(original).includes("秘密"));
  assert.throws(() => runtime.mapView(tokens.export, "main"), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.mapView(tokens.war, "guessed-branch"), { code: "ERR_SCOPE" });
  const event = { operator_id: "scenario", actor_id: "carrier", principal_id: "principal", op_type: "SetMandateActive",
    target_id: "pass", effective_tick: first.turn, payload: { active: false } };
  runtime.registerScenarioEvent(host, "main", "revoke-map", event);
  abstain(runtime, tokens, first);
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  const revoke = command(first.turn, "revoke-map", "SetMandateActive", "pass", null, event.payload, {
    source_type: "scenario_event", source_ruling_id: "revoke-map",
    authority_claim: { seat_id: null, ...Object.fromEntries(Object.entries(event)
      .filter(([key]) => key !== "payload" && key !== "op_type")), mandate_id: null },
  });
  const valid = await runtime.previewTurn(host,
    bundle(input, "map-revoke", [ruling("revoke-map", "scenario_event", "revoke-map", [revoke.cmd_id])], [revoke]));
  assert.equal(valid.kind, "valid");
  const saved = runtime.commitTurn(host, "main", valid.bundle_digest);
  assert.deepEqual(runtime.mapView(tokens.war, "main"), original);
  assert.deepEqual(runtime.atlasTimeline(tokens.war, "main").nodes.map(item => item.node_hash), [t0]);
  assert.throws(() => runtime.atlasView(tokens.war, "main", saved.node_hash), { code: "ERR_SCOPE" });
  assert.equal(runtime.atlasView(spectator, "main", t0).map.links[0].passable, true);
  assert.equal(runtime.atlasView(spectator, "main", saved.node_hash).map.links[0].passable, false);
  assert.ok(runtime.atlasView(spectator, "main", saved.node_hash).seats.every(seat => !seat.items?.length && !seat.decisions?.length));
  assert.equal(runtime.mapView(host, "main").links[0].passable, false);
  openReviewedFixture(runtime, host, "main", cutoff);
  const refreshed = runtime.mapView(tokens.war, "main");
  assert.deepEqual(runtime.queryView(tokens.war, "map"), refreshed);
  assert.equal(refreshed.links[0].passable, true);
  assert.equal(refreshed.links[0].as_of_turn, 0);
  assert.equal(refreshed.links[0].capacity, undefined);
  assert.equal(runtime.atlasView(tokens.war, "main", saved.node_hash).map.links[0].passable, true);
  runtime.forkBranch(host, "initial", t0);
  assert.throws(() => runtime.atlasView(spectator, "initial", saved.node_hash), { code: "ERR_SCOPE" });
  assert.deepEqual(runtime.atlasTimeline(spectator, "initial").nodes.map(item => item.node_hash), [t0]);
});

test("错权与严格失败零污染，尽力调拨和政治摩擦按本席事实落账", async t => {
  const opening = world();
  opening.actors.carrier.isolated_reserves.fuel = 6;
  opening.mandates.reserve = mandate("reserve", "carrier", "reserve_release", "carrier");
  const { runtime, host, tokens } = harness(t, opening);
  const round = openReviewedFixture(runtime, host, "main", cutoff);
  runtime.submit(tokens.war, order(round, "war", [item("shipment"), item("requisition")]));
  abstain(runtime, tokens, round, ["treasury", "rail", "export"]);
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  const root = runtime.worldView(host, "main");
  const ship = command(round.turn, "shipment", "TransferInventory", "marshal", "ship", { recipient: "carrier", good: "fuel", qty: 30 },
    { apply_phase: "stage4_logistics" });
  const create = (id, action, extraRuling, extraCommand) => bundle(input, id,
    [ruling("decide", "seat_item", "shipment", [action.cmd_id]), extraRuling], [action, ...(extraCommand ? [extraCommand] : [])]);
  const unauthorized = ruling("other", "seat_item", "requisition", [], { outcome: "rejected_unauthorized" });
  const strict = await runtime.previewTurn(host, create("strict", ship, unauthorized));
  assert.equal(strict.kind, "validation");
  assert.equal(strict.code, "insufficient_quantity");
  assert.match(strict.message, /8\.98/);
  const misuse = await runtime.previewTurn(host, create("misuse",
    { ...ship, authority_claim: { ...ship.authority_claim, target_id: "finance", mandate_id: "finance" } }, unauthorized));
  assert.equal(misuse.kind, "validation");
  assert.equal(misuse.code, "unauthorized");

  const friction = { target: "finance", effect: "部门争执", ends_before_tick: 2 };
  const conflict = ruling("other", "seat_item", "requisition", ["record-conflict"],
    { outcome: "political_friction", friction_effect: friction });
  const record = command(round.turn, "record-conflict", "RecordPoliticalFriction", "finance", "friction",
    { effect: friction.effect, ends_before_tick: friction.ends_before_tick }, { source_ruling_id: "other" });
  const best = { ...ship, quantity_policy: "best_effort" };
  const candidate = create("best-effort", best, conflict, record);
  const reserveRules = { policies: { reserves: [{ mandate_id: "reserve", good_id: "fuel",
    trigger_satisfaction: 0, trigger_price_ratio: 0, maximum_release: 2, share: 1 }] } };
  const preview = await runtime.previewTurn(host, candidate, reserveRules);
  assert.equal(preview.kind, "valid");
  assert.deepEqual(runtime.worldView(host, "main"), root);
  assert.throws(() => runtime.commitTurn(host, "main", preview.bundle_digest.replace(/.$/, "z")), { code: "ERR_STALE_ROUND" });
  const node = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.equal(node.sim_date, "1936-04-30");
  assert.equal(node.snapshot.actors.finance.inventory.fuel, 50);
  assert.equal(node.snapshot.actors.marshal.inventory.fuel, 0);
  assert.equal(node.snapshot.actors.carrier.isolated_reserves.fuel, 4);
  assert.equal(node.snapshot.op_log.filter(op => op.op_id.startsWith("POLICY/")).length, 1);
  assert.equal(node.snapshot.political_effects[record.cmd_id].effect, friction.effect);
  assert.equal(runtime.commitTurn(host, "main", preview.bundle_digest).node_hash, node.node_hash);
  publishFixtureDrafts(runtime, host, "main");
  const facts = runtime.readReceipt(tokens.war, node.node_hash).facts;
  const receipt = facts.find(fact => fact.cmd_id === ship.cmd_id);
  assert.equal(receipt.status, "partially_applied");
  assert.equal(receipt.applied_qty, 8.98);
  assert.equal(receipt.shipments[0].eta_tick, 2);
  assert.ok(preview.preview.logistics.route_flows.some(flow =>
    flow.kind === "dispatch" && flow.link_id === "track" && flow.good_id === "fuel" && flow.qty === 8.98));
  assert.ok(!JSON.stringify(facts).includes("finance"));
  assert.deepEqual(runtime.readReceipt(tokens.export, node.node_hash).facts, []);
  const next = simpleRound(runtime, host, "main", cutoff, tokens);
  const nextTurn = await runtime.previewTurn(host, bundle(next, "expire"));
  assert.equal(nextTurn.kind, "valid");
  assert.deepEqual(nextTurn.preview.snapshot.political_effects, {});
  const nextNode = runtime.commitTurn(host, "main", nextTurn.bundle_digest);
  assert.equal(nextNode.sim_date, "1936-07-31");
  assert.equal((await runtime.replay(host, "main")).at(-1).state_hash, nextNode.state_hash);
});

test("两席共享有效支付授权时按命令顺序扣减同一账户", async t => {
  const settings = config();
  settings.seats[1].actor_ids.push("marshal");
  settings.seats[1].mandate_ids.push("spend");
  settings.scopes[0].allowed_query_views.push("map");
  const { runtime, host, tokens } = harness(t, world(), settings);
  const spectator = runtime.grantSpectator(host);
  const round = openReviewedFixture(runtime, host, "main", cutoff);
  runtime.submit(tokens.war, order(round, "war", [item("pay")]));
  runtime.submit(tokens.treasury, order(round, "treasury", [item("pay")]));
  assert.equal(runtime.atlasView(spectator, "main").next_round, undefined);
  assert.ok(runtime.atlasView(host, "main").next_round.seats.every(seat => !seat.items));
  abstain(runtime, tokens, round, ["rail", "export"]);
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  const first = command(round.turn, "pay-first", "TransferMoney", "marshal", "spend", { recipient: "carrier", qty: 7 });
  const second = { ...first, cmd_id: "pay-second", source_ruling_id: "decide-next", quantity_policy: "best_effort",
    authority_claim: { ...first.authority_claim, operator_id: "treasury", seat_id: "treasury" },
    payload: { recipient: "finance", qty: 7 } };
  const preview = await runtime.previewTurn(host, bundle(input, "shared",
    [ruling("decide", "seat_item", "pay", [first.cmd_id], { source_seat_id: "war" }),
      ruling("decide-next", "seat_item", "pay", [second.cmd_id], { source_seat_id: "treasury" })], [first, second]));
  assert.equal(preview.kind, "valid");
  const node = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.deepEqual(preview.preview.receipts.map(receipt => receipt.applied_qty), [7, 3]);
  assert.equal(node.snapshot.actors.marshal.cash, 0);
  publishFixtureDrafts(runtime, host, "main");
  assert.deepEqual(runtime.readReceipt(tokens.treasury, node.node_hash).facts.map(fact => fact.cmd_id), ["pay-second"]);
  openReviewedFixture(runtime, host, "main", cutoff);
  const atlas = runtime.atlasView(spectator, "main", node.node_hash);
  assert.equal(atlas.decision_turn, 1);
  assert.equal(atlas.next_round, undefined);
  const payments = atlas.seats.filter(seat => seat.decisions?.length);
  assert.deepEqual(payments.map(seat => seat.decisions[0].facts[0].cmd_id), ["pay-first", "pay-second"]);
  assert.ok(payments.every(seat => seat.decisions[0].ruling.evidence));
  const hostAtlas = runtime.atlasView(host, "main", node.node_hash);
  assert.equal(hostAtlas.decision_turn, 1);
  assert.equal(hostAtlas.next_round.turn, 2);
  const ownAtlas = runtime.atlasView(tokens.war, "main", node.node_hash);
  assert.deepEqual(ownAtlas.seats.map(seat => seat.seat_id), ["war"]);
  const ownPayment = ownAtlas.seats[0].decisions[0];
  assert.deepEqual(ownPayment.ruling, { outcome: "approved" });
  assert.equal(ownPayment.facts[0].applied_qty, 7);
});

function raceWrite(path, host, work, barrier) {
  return new Promise((resolve, reject) => {
    let outcome;
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.module).then(({ CampaignRuntime }) => {
        const runtime = new CampaignRuntime(workerData.path);
        const flags = new Int32Array(workerData.barrier);
        parentPort.postMessage({ ready: true });
        Atomics.wait(flags, 0, 0);
        try {
          if (workerData.work.review) parentPort.postMessage({ decision: runtime.reviewTurn(workerData.host, workerData.work.review) });
          else if (workerData.work.versions) parentPort.postMessage({ messages: runtime.deliver(workerData.host, workerData.work.versions) });
          else parentPort.postMessage({ node: runtime.commitTurn(workerData.host, "main", workerData.work.digest).node_hash });
        }
        catch (error) { parentPort.postMessage({ code: error.code, message: error.message }); }
        finally { runtime.close(); }
      });
    `, { eval: true, workerData: { path, host, work, barrier, module: new URL("../dist/index.js", import.meta.url).href } });
    worker.on("error", reject);
    worker.on("message", result => {
      if (result.ready) {
        const flags = new Int32Array(barrier);
        if (Atomics.add(flags, 1, 1) === 1) {
          Atomics.store(flags, 0, 1);
          Atomics.notify(flags, 0);
        }
      } else outcome = result;
    });
    // Both workers must release their SQLite connections before the next phase starts.
    worker.on("exit", code => {
      if (code || !outcome) reject(new Error("并发验证进程提前结束 " + code));
      else resolve(outcome);
    });
  });
}

test("独立 SQLite 连接竞争发布、重开重放、重发和分叉撤回", async t => {
  const { runtime, host, tokens, path } = harness(t);
  const first = simpleRound(runtime, host, "main", cutoff, tokens);
  const [left, right] = await Promise.all([
    runtime.previewTurn(host, bundle(first, "first-left")), runtime.previewTurn(host, bundle(first, "first-right")),
  ]);
  assert.equal(left.kind, "valid");
  assert.equal(right.kind, "valid");
  const barrier = new SharedArrayBuffer(8);
  const results = await Promise.all([left, right].map(preview => raceWrite(path, host, { digest: preview.bundle_digest }, barrier)));
  const node1 = runtime.worldView(host, "main");
  const winner = results.findIndex(result => result.node);
  assert.equal(results[winner].node, node1.node_hash);
  const winningDigest = [left, right][winner].bundle_digest;
  assert.equal(results[1 - winner].code, "ERR_STALE_ROUND");
  assert.equal(runtime.commitTurn(host, "main", winningDigest).node_hash, node1.node_hash);

  publishFixtureDrafts(runtime, host, "main");
  const second = simpleRound(runtime, host, "main", cutoff, tokens);
  const beforeRebind = await runtime.previewTurn(host, bundle(second, "second"));
  const handoff = runtime.bindSeat(host, "main", "war", "agent-war", "ai_agent");
  assert.throws(() => runtime.commitTurn(host, "main", beforeRebind.bundle_digest), { code: "ERR_STALE_ROUND" });
  publishFixtureDrafts(runtime, host, "main");
  const valid = await runtime.previewTurn(host, bundle(second, "second"));
  assert.equal(valid.kind, "valid");
  const node2 = runtime.commitTurn(host, "main", valid.bundle_digest);
  assert.equal(node2.snapshot.tick, 2);
  const story = runtime.saveNarrative(host, node2.node_hash, "# 本轮战报", "war");
  runtime.saveNarrative(host, node2.node_hash, "# 更正后的战报", "war");
  publishFixtureDrafts(runtime, host, "main");
  const reopened = new CampaignRuntime(path);
  try {
    assert.deepEqual(reopened.worldView(host, "main"), node2);
    assert.deepEqual(reopened.readNarrative(handoff.active_session_token, node2.node_hash, 1), story);
    assert.deepEqual(reopened.readNarrative(handoff.active_session_token, node2.node_hash, 1), story);
    assert.deepEqual(reopened.readReceipt(handoff.active_session_token, node2.node_hash).facts, []);
    assert.equal((await reopened.replay(host, "main")).at(-1).state_hash, node2.state_hash);
    assert.equal(reopened.chronicle(host, node2.node_hash).archive.bundle.bundle_id, "second");
  } finally { reopened.close(); }

  runtime.forkBranch(host, "alt", node1.node_hash);
  const fork = runtime.bindSeat(host, "alt", "war", "war", "human");
  assert.ok(fork.session_epoch > handoff.session_epoch);
  publishFixtureDrafts(runtime, host, "alt");
  assert.equal(runtime.history(fork.active_session_token).length, 1);
  assert.equal(runtime.readReceipt(fork.active_session_token, node1.node_hash).turn, 1);
  assert.throws(() => runtime.readReceipt(fork.active_session_token, node2.node_hash), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.readNarrative(fork.active_session_token, node2.node_hash, 1), { code: "ERR_SCOPE" });
  const altRound = openReviewedFixture(runtime, host, "alt", cutoff, ["war"]);
  assert.throws(() => runtime.submit(handoff.active_session_token, order(altRound, "war")), { code: "ERR_SCOPE" });
  assert.equal(runtime.undoTurn(host, "main").node_hash, node1.node_hash);
  assert.ok(runtime.seatMessages(handoff.active_session_token).some(item => item.base_node_hash === node2.node_hash));
  assert.ok(runtime.deliveryDrafts(host, "main").some(item => item.kind === "correction" && item.state === "draft"));
  assert.equal(runtime.chronicle(host, node2.node_hash).withdrawals[0].branch, "main");
  assert.doesNotThrow(() => runtime.getBriefing(fork.active_session_token));
  const afterUndo = runtime.bindSeat(host, "main", "war", "new-war", "ai_agent");
  assert.equal(runtime.history(afterUndo.active_session_token).length, 0);
  assert.throws(() => runtime.commitTurn(host, "main", valid.bundle_digest), { code: "ERR_SCOPE" });
});

test("系统异常保存完整复现输入并阻断权威快照更新", async t => {
  const opening = world();
  opening.actors.marshal.inventory.missing = 1;
  const { runtime, host, tokens, path } = harness(t, opening);
  const root = runtime.worldView(host, "main");
  const input = simpleRound(runtime, host, "main", cutoff, tokens);
  const result = await runtime.previewTurn(host, bundle(input, "fault"));
  assert.equal(result.kind, "fault");
  const archive = runtime.previewFailure(host, result.failure_id);
  assert.equal(archive.base_node_hash, root.node_hash);
  assert.equal(archive.bundle.bundle_id, "fault");
  assert.deepEqual(archive.replay_input.commands, []);
  assert.deepEqual(runtime.worldView(host, "main"), root);
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM previews").get().count, 0);
    assert.throws(() => db.exec("UPDATE briefings SET packet_json='{}'"), /immutable/);
    assert.throws(() => db.exec("UPDATE submissions SET decision_json='{}'"), /immutable/);
    assert.throws(() => db.exec("UPDATE timeline_nodes SET snapshot_json='{}'"), /immutable/);
  } finally { db.close(); }
});

test("外部 MCP 客户端、HTTP 与 WebSocket 共用席位和发布契约", async t => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { createRuntimeServer } = await import("../dist/index.js");
  const { WebSocket } = await import("ws");
  const { once } = await import("node:events");
  const { fileURLToPath } = await import("node:url");

  const { runtime, host, tokens, path } = harness(t);
  const endpoint = createRuntimeServer(runtime);
  endpoint.server.listen(0, "127.0.0.1");
  await once(endpoint.server, "listening");
  const port = endpoint.server.address().port;
  const base = "http://127.0.0.1:" + port;

  const seatClient = new Client({ name: "席位验收", version: "0.1.0" });
  const hostClient = new Client({ name: "主持验收", version: "0.1.0" });
  const socket = new WebSocket("ws://127.0.0.1:" + port + "/events");
  try {
    await once(socket, "open");
    await seatClient.connect(new StdioClientTransport({
      command: process.execPath, stderr: "pipe", args: [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "mcp", path],
    }));
    await hostClient.connect(new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { Authorization: "Bearer " + host } },
    }));
    const invoke = async (client, name, args) => {
      const reply = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(reply.isError), false, JSON.stringify(reply));
      return JSON.parse(reply.content[0].text);
    };
    const seatOps = (await seatClient.listTools()).tools.map(tool => tool.name);
    assert.ok(seatOps.includes("seat_query_scoped"));
    assert.ok(!seatOps.includes("commit_turn"));
    const hostOps = (await hostClient.listTools()).tools.map(tool => tool.name);
    assert.ok(hostOps.includes("commit_turn"));
    assert.ok(!hostOps.includes("seat_submit_decision"));
    const api = (name, token, input, headers = {}) => fetch(base + "/api/" + name, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(input),
    });
    assert.equal((await api("query_world_slice", tokens.war, { branch: "main" })).status, 403);
    assert.equal((await api("round_status", host, { branch: "main" }, { Origin: "https://outside.example" })).status, 403);
    const anchorResponse = await api("open_round", host, { branch: "main", deadline: cutoff });
    assert.equal(anchorResponse.status, 409);
    assert.equal((await anchorResponse.json()).code, "ERR_REVIEW_REQUIRED");
    const plan = await invoke(hostClient, "gm_prepare_round", { branch: "main" });
    await invoke(hostClient, "gm_lock_round_base", { round_id: plan.round_id });
    const drafts = await invoke(hostClient, "gm_list_delivery_drafts", { branch: "main" });
    const versions = drafts.map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
    await invoke(hostClient, "gm_approve_delivery", { versions });
    await invoke(hostClient, "gm_deliver", { versions });
    const anchor = await invoke(hostClient, "gm_open_intake", { round_id: plan.round_id, deadline: new Date(Date.now() + 300_000).toISOString() });
    const statusPacket = once(socket, "message");
    socket.send(JSON.stringify({ token: tokens.war, branch: "main" }));
    assert.deepEqual(JSON.parse((await statusPacket)[0]).round.states, [{ seat_id: "war", status: "pending" }]);

    const packet = await invoke(seatClient, "seat_get_briefing", { seat_token: tokens.war });
    assert.equal(packet.base_node_hash, anchor.base_node_hash);
    const account = await invoke(seatClient, "seat_query_scoped", { seat_token: tokens.war, view: "accounts", id: "marshal" });
    assert.equal(account.inventory.fuel, 8.98);
    const hidden = await seatClient.callTool({ name: "seat_query_scoped",
      arguments: { seat_token: tokens.war, view: "accounts", id: "supplier" } });
    assert.equal(hidden.isError, true);
    assert.equal(JSON.parse(hidden.content[0].text).code, "ERR_SCOPE");
    const submitted = once(socket, "message");
    const receipt = await invoke(seatClient, "seat_submit_decision", { seat_token: tokens.war, decision: order(anchor, "war") });
    assert.match(receipt.content_hash, /^sha256:/);
    assert.deepEqual(JSON.parse((await submitted)[0]).round.states, [{ seat_id: "war", status: "abstained" }]);
    abstain(runtime, tokens, anchor, ["treasury", "rail", "export"]);
    await invoke(hostClient, "freeze_round", { branch: "main" });
    const frozen = await invoke(hostClient, "get_frozen_submissions", { branch: "main" });
    const preview = await invoke(hostClient, "simulate_turn", { bundle: bundle(frozen, "external-client") });
    assert.equal(preview.kind, "valid");
    const committed = await invoke(hostClient, "commit_turn", { branch: "main", bundle_digest: preview.bundle_digest });
    assert.equal(committed.snapshot.tick, 1);
    publishFixtureDrafts(runtime, host, "main");
    const servedReceipt = await invoke(seatClient, "seat_get_receipt", { seat_token: tokens.war, node_hash: committed.node_hash });
    assert.equal(servedReceipt.turn, 1);
    const closed = once(socket, "close");
    runtime.bindSeat(host, "main", "war", "replacement", "ai_agent");
    assert.equal((await closed)[0], 4401);
  } finally {
    socket.terminate();
    await seatClient.close();
    await hostClient.close();
    await endpoint.close();
  }
});

const draftRef = ({ draft_id, version, digest }) => ({ draft_id, version, digest });

test("期初修订、审稿与投递独立，重启后旧版本不可发送", async t => {
  const { runtime, host, tokens, path, clock } = harness(t);
  const root = runtime.worldView(host, "main");
  const unseen = runtime.roundStatus(tokens.war, "main");
  const prep = runtime.prepareRound(host, "main", ["war", "rail"]);
  const outdated = runtime.deliveryDrafts(host, "main").find(entry => entry.seat_id === "war");
  assert.equal(outdated.state, "draft");
  assert.throws(() => runtime.approveDeliveries(host, [draftRef(outdated)]), { code: "ERR_STALE_DRAFT" });
  assert.deepEqual(runtime.roundStatus(tokens.war, "main"), unseen);
  assert.deepEqual(runtime.atlasTimeline(tokens.war, "main").nodes, []);
  assert.throws(() => runtime.ledgerView(tokens.war, "main"), { code: "ERR_SCOPE" });

  const change = { kind: "inventory", actor_id: "marshal", good_id: "fuel",
    before: 8.98, after: 9, source: "开局实物记录", reason: "录入差额" };
  assert.throws(() => runtime.previewPreparationAmendment(host, prep.round_id, { ...change, before: 8 }), { code: "ERR_INVALID_INPUT" });
  const reviewed = runtime.previewPreparationAmendment(host, prep.round_id, change);
  assert.equal(runtime.worldView(host, "main").node_hash, root.node_hash);
  const adjusted = runtime.commitPreparationAmendment(host, prep.round_id, change, reviewed.digest);
  assert.notEqual(adjusted.base_node_hash, root.node_hash);
  assert.equal(adjusted.sim_date, root.sim_date);
  assert.equal(adjusted.turn, 1);
  assert.equal(runtime.chronicle(host, adjusted.base_node_hash).amendment.after, 9);
  assert.equal((await runtime.replay(host, "main")).at(-1).state_hash, reviewed.state_hash);
  assert.equal(runtime.deliveryDrafts(host, "main").find(item => item.draft_id === outdated.draft_id).state, "stale");

  const resumed = new CampaignRuntime(path, clock);
  try {
    resumed.lockRoundBase(host, prep.round_id);
    const active = resumed.deliveryDrafts(host, "main").filter(item => item.state === "draft");
    const war = active.find(item => item.seat_id === "war");
    const rail = active.find(item => item.seat_id === "rail");
    resumed.approveDeliveries(host, [draftRef(war), draftRef(rail)]);
    const second = resumed.reviseDelivery(host, draftRef(war), "本席期初余额经核对");
    assert.throws(() => resumed.deliver(host, [draftRef(war)]), { code: "ERR_STALE_DRAFT" });
    assert.throws(() => resumed.deliver(host, [draftRef(second)]), { code: "ERR_STALE_DRAFT" });
    assert.deepEqual(resumed.seatMessages(tokens.war), []);
    resumed.approveDeliveries(host, [draftRef(second)]);
    const barrier = new SharedArrayBuffer(8);
    const send = { versions: [draftRef(second)] };
    const [one, two] = await Promise.all([raceWrite(path, host, send, barrier), raceWrite(path, host, send, barrier)]);
    assert.ok(one.messages?.length);
    assert.deepEqual(two.messages, one.messages);
    const [sent] = one.messages;
    assert.deepEqual(resumed.deliver(host, [draftRef(second)]), [sent]);
    assert.equal(resumed.seatMessages(tokens.war).length, 1);
    assert.equal(resumed.getBriefing(tokens.war).views.accounts[0].value.inventory.fuel, 9);
    assert.throws(() => resumed.openIntake(host, prep.round_id, cutoff), { code: "ERR_UNDELIVERED" });
    assert.equal(resumed.roundStatus(tokens.war, "main").round, null);
    assert.equal(resumed.seatMessage(tokens.war, sent.message_id, true).read_at, clock().toISOString());
    assert.throws(() => resumed.seatMessage(tokens.rail, sent.message_id), { code: "ERR_SCOPE" });

    const adjustedScope = ["accounts"];
    resumed.restrictSeatViews(host, "rail", adjustedScope);
    assert.throws(() => resumed.deliver(host, [draftRef(rail)]), { code: "ERR_STALE_DRAFT" });
    const replacement = resumed.regenerateRoundDrafts(host, prep.round_id)
      .find(item => item.seat_id === "rail" && item.state === "draft");
    resumed.approveDeliveries(host, [draftRef(replacement)]);
    resumed.deliver(host, [draftRef(replacement)]);
    const intake = resumed.openIntake(host, prep.round_id, cutoff);
    assert.throws(() => resumed.submit(tokens.export, order(intake, "export")), { code: "ERR_STALE_ROUND" });
    abstain(resumed, tokens, intake, ["war", "rail"]);
    assert.equal(resumed.freeze(host, "main").length, 2);
  } finally { resumed.close(); }
});

test("发布、撤回与交接不自动披露，原收件箱保留并可核对更正", async t => {
  const { runtime, host, tokens } = harness(t);
  const input = simpleRound(runtime, host, "main", cutoff, tokens);
  const viewBefore = runtime.roundStatus(tokens.war, "main");
  const preview = await runtime.previewTurn(host, bundle(input, "separate-disclosure"));
  const result = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.deepEqual(runtime.roundStatus(tokens.war, "main"), viewBefore);
  assert.throws(() => runtime.readReceipt(tokens.war, result.node_hash), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.modelReceiptPage(tokens.war, result.node_hash, {}), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.atlasView(tokens.war, "main", result.node_hash), { code: "ERR_SCOPE" });
  publishFixtureDrafts(runtime, host, "main", item => item.kind === "receipt" && item.seat_id === "war");
  const [fact] = runtime.seatMessages(tokens.war).filter(item => item.kind === "receipt");
  assert.equal(runtime.readReceipt(tokens.war, result.node_hash).node_hash, fact.base_node_hash);
  assert.throws(() => runtime.readReceipt(tokens.rail, result.node_hash), { code: "ERR_SCOPE" });
  const page = runtime.modelReceiptPage(tokens.war, result.node_hash, { section: "facts", limit: 1 });
  assert.equal(page.source_message_id, fact.message_id);
  assert.ok(runtime.modelHistory(tokens.war).receipts.some(item => item.node_hash === result.node_hash));
  assert.throws(() => runtime.modelReceiptPage(tokens.rail, result.node_hash, { cursor: page.next_cursor }), { code: "ERR_SCOPE" });

  runtime.undoTurn(host, "main");
  assert.throws(() => runtime.submit(tokens.war, order(input.anchor, "war")), { code: "ERR_STALE_ROUND" });
  assert.equal(runtime.roundStatus(tokens.war, "main").node_hash, result.node_hash);
  assert.ok(runtime.deliveryDrafts(host, "main").some(item => item.payload.correction_of === fact.message_id));
  assert.equal(runtime.seatMessages(tokens.war).some(item => item.kind === "correction"), false);
  publishFixtureDrafts(runtime, host, "main", item => item.kind === "correction" && item.seat_id === "war");
  assert.equal(runtime.seatMessages(tokens.war).find(item => item.kind === "correction").payload.correction_of, fact.message_id);
  assert.equal(runtime.readReceipt(tokens.war, result.node_hash).node_hash, result.node_hash);
  assert.throws(() => runtime.modelReceiptPage(tokens.war, result.node_hash, {}), { code: "ERR_SCOPE" });
  assert.ok(!runtime.modelHistory(tokens.war).receipts.some(item => item.node_hash === result.node_hash));

  const fresh = runtime.prepareRound(host, "main", ["war"]);
  assert.notEqual(fresh.round_id, input.anchor.round_id);
  runtime.lockRoundBase(host, fresh.round_id);
  publishFixtureDrafts(runtime, host, "main", item => item.kind === "briefing" && item.round_id === fresh.round_id);
  runtime.cancelRoundPlan(host, fresh.round_id);
  assert.equal(runtime.roundStatus(tokens.war, "main").round, null);
  assert.ok(runtime.deliveryDrafts(host, "main").filter(item => item.kind === "correction").length > 1);
});

test("经济时序只使用分支祖先节点和席位实收简报，截断与重复读取一致", async t => {
  const { runtime, host, tokens } = harness(t);
  const spectator = runtime.grantSpectator(host);
  const first = runtime.worldView(host, "main");
  assert.throws(() => runtime.countryEconomyView(tokens.war, "main", "A"), { code: "ERR_SCOPE" });
  const initial = runtime.countryEconomyView(spectator, "main", "A");
  assert.deepEqual(initial.series.map(point => point.node.node_hash), [first.node_hash]);
  const input = simpleRound(runtime, host, "main", cutoff, tokens);
  const preview = await runtime.previewTurn(host, bundle(input, "economy-history"));
  assert.equal(preview.kind, "valid");
  const second = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.deepEqual(runtime.countryEconomyView(host, "main", "A").series.map(point => point.node.node_hash),
    [first.node_hash, second.node_hash]);
  assert.throws(() => runtime.countryEconomyView(tokens.war, "main", "A", second.node_hash), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.marketDetailView(tokens.war, "main", "C"), { code: "ERR_SCOPE" });
  assert.deepEqual(runtime.countryEconomyView(tokens.war, "main", "A").accounts.map(row => row.id), ["marshal"]);
  assert.equal(runtime.marketDetailView(tokens.war, "main", "A").commodities.length, 0);
  const tail = runtime.countryEconomyView(spectator, "main", "A", undefined, 1);
  assert.deepEqual(tail.series.map(point => point.node.node_hash), [second.node_hash]);
  assert.deepEqual(runtime.countryEconomyView(spectator, "main", "A", first.node_hash), initial);
  for (let attempt = 0; attempt < 12; attempt++) {
    assert.deepEqual(runtime.countryEconomyView(spectator, "main", "A", undefined, 1), tail);
  }
  tail.current.node.tick = -1;
  assert.notEqual(runtime.countryEconomyView(spectator, "main", "A", undefined, 1).current.node.tick, -1);
  assert.throws(() => runtime.countryEconomyView(spectator, "main", "A", undefined, 121), { code: "ERR_INVALID_INPUT" });
});

test("default 德国经济查询保留没有 industry_id 的生产单位，并按视角处理储备账户", async t => {
  const { readBaseline } = await import("../../../scenarios/default/baseline.mjs");
  const { settings, world, date } = await readBaseline();
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize(settings, world, date);
  const spectator = runtime.grantSpectator(host);
  const germany = runtime.countryEconomyView(host, "main", "DE");
  const expected = Object.values(world.units).filter(unit => unit.country_id === "DE");
  assert.ok(expected.length > 0);
  assert.deepEqual(germany.units.map(row => row.unit.id).sort(), expected.map(row => row.id).sort());
  assert.ok(germany.units.some(row => !row.operator.industry_id && row.funds.length && row.installed_scale > 0));
  assert.ok(germany.state_economy?.central_bank);
  assert.ok(germany.banks.length);
  assert.ok(runtime.ledgerView(host, "main").industries.some(row => row.country_id === "DE"));
  const reserve = Object.values(world.actors).find(actor => actor.country_id === "DE" && actor.org_kind === "fx_reserve");
  assert.ok(reserve);
  assert.ok(germany.accounts.some(row => row.id === reserve.id));
  const publicView = runtime.countryEconomyView(spectator, "main", "DE");
  assert.ok(!publicView.accounts.some(row => row.id === reserve.id));
  assert.equal(publicView.external.fx_book, undefined);
  const west = runtime.marketDetailView(spectator, "main", "DE-WEST");
  assert.ok(west.units.length && west.commodities.length && west.population.length && west.links.length);
  assert.ok(west.commodities.every(row => row.history.length === 1 && row.reference_price > 0));
});

test("实发预检动态随读权变化，隐藏资金及错误目标不形成探测接口", t => {
  function fixture(cash) {
    const opening = world();
    opening.actors.supplier.cash = cash;
    const { runtime, host, tokens } = harness(t, opening);
    const anchor = openReviewedFixture(runtime, host, "main", cutoff, ["war", "treasury"]);
    return { runtime, host, tokens, anchor };
  }
  const a = fixture(10);
  const b = fixture(9000);
  const proposed = { op_type: "TransferMoney", target_id: "marshal", mandate_id: "spend", payload: { recipient: "marshal", qty: 1e5 } };
  const run = ({ runtime, tokens, anchor }, cmd = proposed) => runtime.preflightDecision(tokens.war, anchor.base_node_hash, cmd);
  const left = run(a);
  const right = run(b);
  assert.equal(left.status, "ready_for_review");
  assert.deepEqual({ ...left, base_node_hash: undefined }, { ...right, base_node_hash: undefined });
  const external = ["supplier", "unregistered"].map(recipient => run(a, { ...proposed, payload: { recipient, qty: 1 } }));
  assert.equal(external[0].status, "ready_for_review");
  assert.deepEqual({ ...external[0], command: undefined }, { ...external[1], command: undefined });
  assert.deepEqual(run(a, { ...proposed, target_id: "supplier" }), run(a, { ...proposed, target_id: "unregistered" }));
  assert.equal(run(a, { ...proposed, target_id: "unregistered" }).status, "unpermitted_action");
  assert.equal(run(a, { op_type: "SetPolicyRate", target_id: "A", payload: { policy_rate: 0.251 } }).issues[0].field,
    "payload.policy_rate");
  assert.equal(run(a, { op_type: "SetPolicyRate", target_id: "A", payload: { policy_rate: 0.003 } }).status, "unpermitted_action");
  assert.equal(a.runtime.preflightDecision(a.tokens.war, "sha256:" + "0".repeat(64), proposed).issues[0].field, "base_node_hash");
  assert.ok(a.runtime.seatCapabilities(a.tokens.war).views.includes("accounts"));
  a.runtime.restrictSeatViews(a.host, "war", ["mandates"]);
  assert.deepEqual(a.runtime.seatCapabilities(a.tokens.war).views, ["mandates"]);
  assert.throws(() => a.runtime.queryView(a.tokens.war, "accounts"), { code: "ERR_SCOPE" });
});

test("协议须恰有适用的双方签署和主持审签，第三席看不到草稿", t => {
  const opening = world();
  opening.actors.marshal.country_id = "A";
  opening.actors.carrier.country_id = "B";
  opening.market_zones.A.country_id = "A";
  opening.market_zones.B.country_id = "B";
  opening.mandates.ratifyA = mandate("ratifyA", "A", "ratify_trade_agreement", "marshal", { principal_id: "marshal" });
  opening.mandates.ratifyB = mandate("ratifyB", "B", "ratify_trade_agreement", "carrier", { principal_id: "carrier" });
  const settings = config();
  settings.seats[0].mandate_ids.push("ratifyA");
  settings.seats[2].mandate_ids.push("ratifyB");
  const { runtime, host, tokens } = harness(t, opening, settings);
  openReviewedFixture(runtime, host, "main", cutoff, ["war", "rail"]);
  const agreement = runtime.proposeTradeAgreement(tokens.war, "cross-border", "rail",
    { countries: ["A", "B"], corridors: ["track"], from_month: 1, through_month: 2 });
  assert.equal(agreement.status, "awaiting_parties");
  assert.deepEqual(runtime.tradeAgreements(tokens.treasury, "main"), []);
  assert.throws(() => runtime.signTradeAgreement(tokens.treasury, agreement.agreement_id), { code: "ERR_SCOPE" });
  runtime.signTradeAgreement(tokens.war, agreement.agreement_id);
  assert.throws(() => runtime.approveTradeAgreement(host, agreement.agreement_id), { code: "ERR_REVIEW_REQUIRED" });
  assert.equal(runtime.signTradeAgreement(tokens.rail, agreement.agreement_id).status, "awaiting_gm");
  assert.deepEqual(runtime.exportNode(host, "main").handover.agreements, []);
  assert.equal(runtime.approveTradeAgreement(host, agreement.agreement_id).status, "effective");
  const saved = runtime.exportNode(host, "main");
  const isolated = new CampaignRuntime(":memory:");
  t.after(() => isolated.close());
  const owner = isolated.importNode(saved);
  assert.deepEqual(isolated.exportNode(owner, "main").snapshot.trade_agreements.map(row => row.agreement_id), [agreement.agreement_id]);
});

test("原单依赖允许反序书写，循环和未知前置在提交阶段拒绝", t => {
  const { runtime, host, tokens } = harness(t);
  const anchor = openReviewedFixture(runtime, host, "main", cutoff, ["war"]);
  const decision = { ...anchor, seat_id: "war", submission_id: "forward", submission_status: "submitted",
    items: [{ item_id: "order", raw_order: "再下订单", depends_on: ["payment"] }, { item_id: "payment", raw_order: "先付款" }] };
  for (const needs of [["order"], ["unknown"]]) assert.throws(() => runtime.submit(tokens.war, {
    ...decision, items: [decision.items[0], { ...decision.items[1], depends_on: needs }],
  }), { code: "ERR_INVALID_INPUT" });
  assert.match(runtime.submit(tokens.war, decision), /^sha256:/u);
});

test("交班实发继承延期原单，收到更正后清除现行待确认列表", async t => {
  const { runtime, host, tokens } = harness(t);
  const branch = "main";
  const round = openReviewedFixture(runtime, host, branch, cutoff, ["war"]);
  runtime.submit(tokens.war, order(round, "war", [{ item_id: "future", raw_order: "远期安排", effective_month: "1936-06" }]));
  runtime.freeze(host, branch);
  const frozen = runtime.adjudicationInput(host, branch);
  const preview = await runtime.previewTurn(host, bundle(frozen, "carry-handover", [
    ruling("future", "seat_item", "future", [], { outcome: "deferred", source_seat_id: "war" }),
  ]));
  assert.equal(preview.kind, "valid");
  const committed = runtime.commitTurn(host, branch, preview.bundle_digest);
  publishFixtureDrafts(runtime, host, branch, item => item.kind === "receipt");
  const successor = runtime.bindSeat(host, branch, "war", "next-war", "ai_agent");
  publishFixtureDrafts(runtime, host, branch, item => item.kind === "handover");
  const token = successor.active_session_token;
  assert.equal(runtime.seatCarryItems(token)[0].effective_month, "1936-06");
  assert.ok(runtime.seatCapabilities(token).receipt_nodes.includes(committed.node_hash));
  const inherited = runtime.modelHistory(token).receipts.find(receipt => receipt.node_hash === committed.node_hash);
  assert.notEqual(inherited.message_id, inherited.delivery_message_id);
  assert.ok(runtime.seatMessages(token).some(message => message.message_id === inherited.delivery_message_id && message.kind === "handover"));
  const nextRound = openReviewedFixture(runtime, host, branch, cutoff, ["war"]);
  const preparedByOldVersion = { ...order(nextRound, "war"), model_source: {
    requested_model: "old", message_ids: [inherited.message_id],
  } };
  assert.match(runtime.submit(token, preparedByOldVersion), /^sha256:/u);
  assert.equal(runtime.submit(token, preparedByOldVersion), runtime.submit(token, preparedByOldVersion));
  runtime.undoTurn(host, branch);
  assert.equal(runtime.seatCarryItems(token)[0].receipt_node, committed.node_hash);
  publishFixtureDrafts(runtime, host, branch, item => item.kind === "correction" && item.participant_id === runtime.seatContext(token).participant_id);
  assert.deepEqual(runtime.seatCarryItems(token), []);
  assert.ok(!runtime.seatCapabilities(token).receipt_nodes.includes(committed.node_hash));
  assert.equal(runtime.readReceipt(token, committed.node_hash).node_hash, committed.node_hash);
  const correctedRound = openReviewedFixture(runtime, host, branch, cutoff, ["war"]);
  const pendingAfterCorrection = { ...order(correctedRound, "war"), model_source: preparedByOldVersion.model_source };
  assert.match(runtime.submit(token, pendingAfterCorrection), /^sha256:/u);

});

test("有界回执页可查到最后一项并绑定来源与授权", async () => {
  const { receiptPage } = await import("../dist/receipt-page.js");
  const payments = Array.from({ length: 250 }, (_, i) => ({ month: i, amount: 5, currency: "A" }));
  const receipt = {
    node_hash: "n", turn: 1, submission_status: "submitted", facts: [{
      cmd_id: "large", status: "applied", procurement: Array.from({ length: 500 }, (_, i) => ({ recorded: i })),
    }],
    settlements: [{ batch_id: "first", payments }, { batch_id: "second", payments }],
  };
  const seen = [];
  let cursor = undefined;
  do {
    const page = receiptPage(receipt, "source", "scope", { section: "settlements", batch_id: "first", cursor });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 8000);
    seen.push(...page.items.map(item => item.payment.month));
    if (page.next_cursor !== null) {
      assert.throws(() => receiptPage(receipt, "source", "changed", {
        section: "settlements", batch_id: "first", cursor: page.next_cursor,
      }), { code: "ERR_SCOPE" });
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  assert.deepEqual(seen, payments.map(payment => payment.month));
  const first = receiptPage(receipt, "source", "scope", { section: "facts", limit: 1 });
  assert.equal(first.items[0].encoding, "json-fragment");
  assert.ok(first.next_cursor);
});

test("同节点两席的有效回执游标互不通用，撤回已结算轮次会唤醒主持", async t => {
  const { runtime, host, tokens } = harness(t);
  const branch = "main";
  const run_id = "receipt-auth";
  runtime.startHostRun(host, branch, run_id);
  const round = openReviewedFixture(runtime, host, branch, cutoff, ["war", "rail"]);
  const items = ids => ids.map(item_id => ({ item_id, raw_order: "将来讨论", effective_month: "1936-07" }));
  runtime.submit(tokens.war, order(round, "war", items(["war-a", "war-b"])));
  runtime.submit(tokens.rail, order(round, "rail", items(["rail-a", "rail-b"])));
  runtime.freeze(host, branch);
  const preview = await runtime.previewTurn(host, bundle(runtime.adjudicationInput(host, branch), "host-withdraw",
    [["war", "war-a"], ["war", "war-b"], ["rail", "rail-a"], ["rail", "rail-b"]].map(([seat, id]) =>
      ruling(id, "seat_item", id, [], { outcome: "deferred", source_seat_id: seat }))));
  assert.equal(preview.kind, "valid");
  const node = runtime.commitTurn(host, branch, preview.bundle_digest);
  publishFixtureDrafts(runtime, host, branch, item => item.kind === "receipt");
  const filter = { section: "decisions", limit: 1 };
  const war = runtime.modelReceiptPage(tokens.war, node.node_hash, filter);
  const rail = runtime.modelReceiptPage(tokens.rail, node.node_hash, filter);
  assert.ok(war.next_cursor && rail.next_cursor);
  assert.throws(() => runtime.modelReceiptPage(tokens.rail, node.node_hash, { ...filter, cursor: war.next_cursor }),
    { code: "ERR_SCOPE" });
  assert.equal(runtime.modelReceiptPage(tokens.rail, node.node_hash, { ...filter, cursor: rail.next_cursor }).items.length, 1);

  const progress = await runtime.waitForHostEvents(host, branch, { run_id, timeout_ms: 0 });
  assert.ok(progress.milestones.some(event => event.kind === "committed"));
  const waiting = runtime.waitForHostEvents(host, branch, { run_id, cursor: progress.cursor, timeout_ms: 1000 });
  runtime.undoTurn(host, branch);
  const withdrawn = await waiting;
  assert.equal(withdrawn.milestones.find(event => event.kind === "withdrawn")?.node_hash, node.node_hash);
});

test("仅修改采购预算上限时也从成交商品投影计量单位", async () => {
  const { projectFacts } = await import("../dist/visibility.js");
  const facts = projectFacts([{ cmd_id: "cap", status: "applied", applied_qty: 0, effective_tick: 1, economy_month: 1,
    details: { kind: "procurement", budget_id: "test", budget_line_index: 0, treasury_id: "finance", after_cap: 8 },
  }], new Set(["cap"]), { wheat: "吨" }, [{ economy_month: 1, good_id: "wheat", buys: [{
    buyer_id: "finance", purpose: "budget_procurement/test/0", desired_qty: 8, bought_qty: 4, paid_money: 6,
  }] }]);
  assert.deepEqual(facts[0].procurement, [
    { month: 1, good_id: "wheat", unit: "吨", ordered_qty: 8, contracted_qty: 4, procurement_payment: 6 },
  ]);
});

function reviewPolicy() {
  const skills = ["gm-turn-adjudication", "gm-economy-audit", "decision-seat-play"].map(name => {
    const content = "---\nname: " + name + "\nmetadata:\n  version: 1.2.3\n---\n核对原单与授权";
    return { name, content, version: "1.2.3", content_hash: "sha256:" + createHash("sha256").update(content).digest("hex") };
  });
  return { branch: "main", participants: seatIds.map(seat_id => ({ seat_id, goal: "维护本席利益" })),
    gm_mode: "human", confirmed: true, skills };
}

function strictRound(t, items) {
  const fixture = harness(t);
  const { runtime, host, tokens } = fixture;
  const policy = reviewPolicy();
  const branch = "main";
  runtime.configureAdjudication(host, policy);
  const anchor = openReviewedFixture(runtime, host, branch, cutoff);
  runtime.submit(tokens.war, order(anchor, "war", items));
  abstain(runtime, tokens, anchor, seatIds.slice(1));
  runtime.freeze(host, branch);
  const input = runtime.adjudicationInput(host, branch);
  const prepare = (stage, rt = runtime) => rt.prepareChecklist(host,
    { branch, actor_id: "referee", stage, skills: ["gm-turn-adjudication", "gm-economy-audit"] });
  const candidate = (rulings, commands = []) => {
    const { checklist_digest } = prepare("initial");
    const { skill_uses } = runtime.confirmChecklist(host, { branch, checklist_digest, reference: "initial-check" });
    return { ...bundle(input, "review", rulings, commands), skill_uses,
      loaded_skills: skill_uses.map(use => use.name + "@" + use.version) };
  };
  const decision = (preview, action = "approve", rt = runtime) => ({
    branch, review_digest: preview.review_digest, decision: action, reason: "已核实原单和试算",
    checklist_digest: prepare("final", rt).checklist_digest, reference: "review-" + action,
  });
  return { ...fixture, branch, anchor, input, prepare, candidate, decision };
}

test("主持确认锁定参演与代管范围，合案保留原文、受众和版本，旧档及分叉不隐式启用", async t => {
  const { runtime, host, tokens, path } = harness(t);
  const policy = reviewPolicy();
  const branch = "main";
  const status = () => runtime.adjudicationStatus(host, branch);
  assert.equal(status().config, null);
  assert.throws(() => runtime.configureAdjudication(host, { ...policy, participants: [{ ...policy.participants[0],
    custodian: "wrong" }] }), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.configureAdjudication(host, { ...policy, skills: [{ ...policy.skills[0],
    content: policy.skills[0].content + "改文" }] }), /摘要不符/);
  runtime.startHostRun(host, branch, "review-events");
  const proposal = runtime.configureAdjudication(host, { ...policy, confirmed: false });
  assert.throws(() => runtime.openActivityRound(host, branch, { deadline: cutoff }), /待主持/);
  const event = await runtime.waitForHostEvents(host, branch, { run_id: "review-events", timeout_ms: 0 });
  assert.equal(event.milestones[0].kind, "pending_configuration");
  assert.equal(status().config.confirmed, false);
  const waiting = runtime.waitForAdjudication(host, branch, status().revision, 1_000);
  runtime.configureAdjudication(host, { branch, participants: proposal.participants, confirmed: true });
  assert.equal((await waiting).reason, "changed");
  assert.throws(() => runtime.configureAdjudication(host, { ...policy, gm_mode: "llm" }), /冲突/);
  assert.throws(() => runtime.adjudicationStatus(tokens.war, branch), { code: "ERR_AUTHENTICATION" });
  const { activity_round_id, turn, base_node_hash } = runtime.openActivityRound(host, branch, { deadline: cutoff });
  const motion = (seat_id, detail) => ({ branch, activity_round_id, turn, base_node_hash, seat_id, submission_id: "a",
    activity_status: "active", items: [{ item_id: "common", kind: "policy_initiative", title: "人选",
      visibility: "direct", target_seat_id: "rail", detail }] });
  const first = motion("war", "提名甲");
  const receipt = runtime.submitActivity(tokens.war, first);
  assert.deepEqual(runtime.submitActivity(tokens.war, first), receipt);
  runtime.submitActivity(tokens.treasury, motion("treasury", "反对甲"));
  assert.equal(runtime.seatActivityStatus(tokens.export, branch).round.stats, undefined);
  runtime.closeActivityRound(host, branch, { activity_round_id });
  assert.equal(runtime.seatActivityFeed(tokens.rail, branch).direct_messages.length, 2);
  assert.doesNotMatch(JSON.stringify(runtime.seatMessages(tokens.export)), /提名甲|反对甲/);
  const [one, two] = status().cases;
  assert.equal(status().cases.length, 2);
  const link = { branch, action: "link", case_id: two.case_id, target_case_id: one.case_id, version: 1, reason: "同一人选" };
  assert.deepEqual(runtime.routeCase(host, link), runtime.routeCase(host, link));
  const combined = status().cases.find(entry => entry.case_id === one.case_id);
  assert.equal(combined.version, 2);
  assert.equal(new Set(combined.sources.map(item => item.source_id)).size, 2);
  assert.deepEqual(combined.sources.map(item => item.target_seat_id), ["rail", "rail"]);
  assert.throws(() => runtime.routeCase(host, { ...link, case_id: one.case_id }), { code: "ERR_STALE_DRAFT" });
  runtime.routeCase(host, { branch, case_id: one.case_id, version: 2, action: "defer",
    assignee: "war", reason: "缺少资历", revisit: "补报后复议" });
  assert.doesNotMatch(JSON.stringify(runtime.seatMessages(tokens.war)), /缺少资历/);
  publishFixtureDrafts(runtime, host, branch);
  assert.match(JSON.stringify(runtime.seatMessages(tokens.war)), /补报后复议/);
  const saved = runtime.exportNode(host, branch);
  assert.equal(saved.handover.cases.length, 1);
  assert.equal(saved.handover.cases[0].participant_id, undefined);
  const isolated = new CampaignRuntime(":memory:");
  t.after(() => isolated.close());
  const gm = isolated.importNode(saved);
  const seats = Object.fromEntries(seatIds.map(id => [id, isolated.bindSeat(gm, branch, id, "new-" + id, "human").active_session_token]));
  assert.throws(() => isolated.prepareRound(gm, branch));
  isolated.configureAdjudication(gm, policy);
  assert.equal(isolated.adjudicationStatus(gm, branch).cases[0].version, 3);
  assert.doesNotMatch(JSON.stringify(isolated.seatMessages(seats.war)), /补报后复议/);
  publishFixtureDrafts(isolated, gm, branch);
  assert.match(JSON.stringify(isolated.seatMessages(seats.war)), /补报后复议/);
  assert.doesNotMatch(JSON.stringify(isolated.seatMessages(seats.export)), /补报后复议/);
  runtime.forkBranch(host, "alternative", base_node_hash);
  const other = new CampaignRuntime(path);
  t.after(() => other.close());
  assert.equal(other.adjudicationStatus(host, branch).cases.find(item => item.action === "defer").version, 3);
  assert.equal(other.adjudicationStatus(host, "alternative").config, null);
  assert.deepEqual(other.adjudicationStatus(host, "alternative").cases, []);
  const replacement = runtime.bindSeat(host, branch, "rail", "new", "human");
  assert.deepEqual(runtime.seatActivityFeed(replacement.active_session_token, branch).direct_messages, []);
});

test("审批拒绝空转、错案、过期转询和规程不符，改判后须重签，限批支付据实重放", async t => {
  const items = [
    { item_id: "nomination", raw_order: "将财政继任者提名提交讨论", intent:{kind:"case",basis:"将财政继任者提名提交讨论"} },
    { item_id: "report", raw_order: "要求补报干部缺额", intent:{kind:"report",basis:"要求补报干部缺额"} },
    { item_id: "pay", raw_order: "拨款 10", structured: { op_type: "TransferMoney", target_id: "marshal",
      currency: "RUB", payload: { recipient: "carrier", qty: 10 } } },
    { item_id: "veto", raw_order: "否决加税", intent:{kind:"stance",basis:"否决加税"} }, { item_id: "maintain", raw_order: "维持现行利率", intent:{kind:"maintain",basis:"维持现行利率"} },
  ];
  const { runtime, host, candidate, decision, branch, input, prepare, path, tokens } = strictRound(t, items);
  const state = () => runtime.adjudicationStatus(host, branch);
  const pay = command(1, "payment", "TransferMoney", "marshal", "spend", { recipient: "carrier", qty: 5 });
  const limited = ruling("decide", "seat_item", "pay", ["payment"], {
    outcome: "approved_capped", requested_qty: 10, quantity_cap: 5, quantity_unit: "RUB" });
  const nomination = ruling("appointment", "seat_item", "nomination", []);
  const report = ruling("investigation", "seat_item", "report", []);
  const positions = ["veto", "maintain"].map(id => ruling(id, "seat_item", id, []));
  const empty = candidate([nomination, report, limited, ...positions], [pay]);
  const preview = await runtime.previewTurn(host, empty);
  assert.equal(preview.kind, "valid");
  assert.equal(state().review.items.filter(item => item.issues.length).length, 2);
  assert.throws(() => runtime.commitTurn(host, branch, preview.bundle_digest), { code: "ERR_REVIEW_REQUIRED" });
  assert.throws(() => runtime.reviewTurn(host, decision(preview)), /受理凭据/);
  const returned = decision(preview, "return");
  runtime.reviewTurn(host, returned);
  assert.deepEqual(runtime.reviewTurn(host, returned).decision, "return");
  const id = state().cases.find(entry => entry.sources[0].item_id === "report");
  const refer = runtime.routeCase(host, { branch, case_id: id.case_id, version: id.version, action: "refer", assignee: "rail",
    revisit: "下月查收", reason: "提供缺额报告" });
  assert.equal(state().review.stale, true);
  const deferred = { ...nomination, outcome: "deferred", authority_basis: "等待资格确认" };
  const disposition = { case_id: id.case_id, version: refer.version, source_id: id.sources[0].source_id };
  const corrected = (ref = disposition) => candidate([deferred, { ...report, disposition: ref }, limited, ...positions], [pay]);
  const draft = await runtime.previewTurn(host, corrected());
  assert.match(draft.issues.join(" "), /实发/);
  publishFixtureDrafts(runtime, host, branch);
  for (const stale of [{ version: 1 }, { source_id: id.case_id }, { case_id: id.sources[0].source_id }]) {
    const wrong = await runtime.previewTurn(host, corrected({ ...disposition, ...stale }));
    assert.match(wrong.issues.join(" "), /来源不符/);
  }
  const correct = corrected();
  const mismatch = await runtime.previewTurn(host, { ...correct, loaded_skills: ["gm-turn-adjudication@0.1.0"] });
  assert.match(mismatch.issues.join(" "), /规程/);
  const missing = await runtime.previewTurn(host, { ...correct, rulings: correct.rulings.map(item =>
    item.outcome === "approved_capped" ? { ...item, quantity_cap: undefined } : item) });
  assert.equal(missing.kind, "validation");
  const reviewed = await runtime.previewTurn(host, correct);
  assert.deepEqual(reviewed.issues, []);
  assert.equal(state().review.items.find(item => item.source.item_id === "pay").receipts[0].applied_qty, 5);
  const wait = runtime.waitForAdjudication(host, branch, state().revision, 1_000);
  runtime.reviewTurn(host, { branch, review_digest: reviewed.review_digest, decision: "pending", reason: "待核实" });
  assert.equal((await wait).reason, "changed");
  assert.throws(() => runtime.commitTurn(host, branch, reviewed.bundle_digest), { code: "ERR_REVIEW_REQUIRED" });
  const recovered = new CampaignRuntime(path);
  t.after(() => recovered.close());
  assert.equal(recovered.adjudicationStatus(host, branch).review.review_digest, reviewed.review_digest);
  const signature = decision(reviewed, "approve", recovered);
  assert.equal(prepare("final").checklist_digest, signature.checklist_digest);
  const barrier = new SharedArrayBuffer(8);
  const raced = await Promise.all(["同意甲", "同意乙"].map(reason =>
    raceWrite(path, host, { review: { ...signature, reason } }, barrier)));
  assert.equal(raced.filter(row => row.decision).length, 1);
  assert.equal(raced.filter(row => row.code === "ERR_STALE_DRAFT").length, 1);
  assert.deepEqual(runtime.adjudicationInput(host, branch), input);
  const node = runtime.commitTurn(host, branch, reviewed.bundle_digest);
  assert.equal(recovered.commitTurn(host, branch, reviewed.bundle_digest).node_hash, node.node_hash);
  const archive = runtime.chronicle(host, node.node_hash).archive;
  assert.equal(archive.adjudication.decision.decision, "approve");
  assert.equal(archive.adjudication.decision.skill_uses.length, 2);
  assert.equal(archive.bundle.commands.length, 1);
  runtime.startHostRun(host, branch, "narrative-wake");
  const narrativeWait = { run_id: "narrative-wake", timeout_ms: 0 };
  const seen = await runtime.waitForHostEvents(host, branch, narrativeWait);
  const stop = new AbortController();
  const wake = runtime.waitForHostEvents(host, branch, { ...narrativeWait, timeout_ms: 60000, cursor: seen.cursor, signal: stop.signal });
  runtime.saveNarrative(host, node.node_hash, "新战报", "war");
  stop.abort();
  assert.ok((await wake).milestones.some(m => m.kind === "pending_handover"));
  const resolved = state().cases.find(row => row.sources[0].item_id === "pay");
  assert.equal(resolved.results[0].node_hash, node.node_hash);
  assert.equal(resolved.results[0].receipts[0].applied_qty, 5);
  assert.equal(node.snapshot.actors.marshal.cash, 5);
  assert.equal((await runtime.replay(host, branch)).at(-1).state_hash, node.state_hash);
  const { activity_round_id } = runtime.openActivityRound(host, branch, { deadline: cutoff });
  const notice = runtime.seatActivityStatus(tokens.rail, branch).briefing.pending_cases;
  assert.deepEqual(notice.map(entry => entry.case_id), [id.case_id]);
  assert.equal(runtime.seatActivityStatus(tokens.treasury, branch).briefing.pending_cases, undefined);
  runtime.closeActivityRound(host, branch, { activity_round_id });
  runtime.routeCase(host, { branch, case_id: id.case_id, version: refer.version, action: "reject", reason: "不再征集" });
  publishFixtureDrafts(runtime, host, branch);
  openReviewedFixture(runtime, host, branch, cutoff);
  assert.equal(runtime.getBriefing(tokens.rail).pending_cases, undefined);
});

test("试算复核展示剔除命令、依赖和冻结条件，依据变更使已签名及初裁失效", async t => {
  const conditional = { trigger_basis: "formal_response", condition_target: "no-reply",
    eval_point: "on_freeze", default_if_unresolved: "hold" };
  const { runtime, host, branch, input, candidate, decision } = strictRound(t, [
    { item_id: "pay", raw_order: "拨款 20" },
    { item_id: "remainder", raw_order: "支付 1", depends_on: ["pay"] },
    { item_id: "conditional", raw_order: "收到答复后拨款", conditional },
    { item_id: "other", raw_order: "支付 2" },
  ]);
  const payment = (id, qty, extra = {}) => command(1, id, "TransferMoney", "marshal", "spend",
    { recipient: "carrier", qty }, { source_ruling_id: id, ...extra });
  const conditionalRuling = ruling("conditional", "seat_item", "conditional", [], {
    outcome: "deferred", condition_resolution: resolveCondition(conditional, "war", input.briefings.find(row => row.seat_id === "war"), [], []),
  });
  const other = ruling("other", "seat_item", "other", ["other"], { intent: { kind: "execute", basis: "支付 2" } });
  const rejected = candidate([ruling("pay", "seat_item", "pay", ["pay"]), ruling("remainder", "seat_item", "remainder", ["remainder"]),
    conditionalRuling, other], [payment("pay", 20), payment("remainder", 1, { requires_commands: ["pay"] }), payment("other", 2)]);
  const result = await runtime.previewTurn(host, rejected);
  assert.equal(result.code, "insufficient_quantity");
  const corrected = candidate([ruling("pay", "seat_item", "pay", [], { outcome: "deferred" }),
    ruling("remainder", "seat_item", "remainder", [], { outcome: "deferred" }), conditionalRuling, other], [payment("other", 2)]);
  const trial = await runtime.previewTurn(host, corrected);
  const state = () => runtime.adjudicationStatus(host, branch);
  assert.deepEqual(trial.issues, []);
  const { review } = state();
  assert.deepEqual(review.diagnostics[0].removed, ["pay", "remainder"]);
  assert.equal(review.items[2].ruling.condition_resolution.chosen_branch, "hold");
  assert.deepEqual(review.items[1].depends_on, ["pay"]);
  assert.equal(review.items[3].receipts[0].applied_qty, 2);
  assert.deepEqual(review.conservation, trial.preview.conservation);
  const decisionRequest = decision(trial);
  runtime.startHostRun(host, branch, "signature");
  const event = await runtime.waitForHostEvents(host, branch, { run_id: "signature", timeout_ms: 0 });
  assert.ok(event.milestones.some(item => item.kind === "pending_review" && item.phase_id === trial.review_digest));
  const empty = await runtime.waitForHostEvents(host, branch, { run_id: "signature", cursor: event.cursor, timeout_ms: 0 });
  assert.equal(empty.reason, "wait_timeout");
  assert.throws(() => runtime.commitTurn(host, branch, trial.bundle_digest), { code: "ERR_REVIEW_REQUIRED" });
  runtime.reviewTurn(host, decisionRequest);
  const changed = state().cases.find(row => row.sources[0].item_id === "pay");
  runtime.routeCase(host, { branch, case_id: changed.case_id, version: changed.version, action: "reject", reason: "款项不足" });
  assert.equal(state().review.stale, true);
  assert.equal(state().checklists.every(entry => entry.stale), true);
  assert.throws(() => runtime.commitTurn(host, branch, trial.bundle_digest), { code: "ERR_STALE_DRAFT" });
  assert.equal(runtime.worldView(host, branch).snapshot.tick, 0);
  assert.deepEqual(runtime.adjudicationInput(host, branch), input);
});

test("仅用当前节点换掉全部决策人，保留延迟情报、月底锚点和后续账目", async t => {
  const { runtime, host, tokens, clock } = harness(t);
  const input = simpleRound(runtime, host, "main", cutoff, tokens);
  const trial = await runtime.previewTurn(host, bundle(input, "first"));
  assert.equal(trial.kind, "valid", trial.message);
  runtime.commitTurn(host, "main", trial.bundle_digest);
  publishFixtureDrafts(runtime, host, "main");
  const saved = runtime.exportNode(host, "main");
  assert.equal(saved.snapshot.op_log.length, 0);
  assert.equal(saved.calendarDay, 31);
  assert.equal(saved.date, "1936-04-30");
  assert.ok(!JSON.stringify(saved).includes(tokens.war));
  assert.throws(() => runtime.exportNode(tokens.war, "main"));
  const loaded = new CampaignRuntime(":memory:", clock);
  t.after(() => loaded.close());
  assert.throws(() => loaded.importNode({ ...saved, date: "1936-05-01" }), /摘要/);
  const gm = loaded.importNode(JSON.parse(JSON.stringify(saved)));
  assert.throws(() => loaded.importNode(saved));
  assert.throws(() => loaded.worldView(host, "main"));
  assert.throws(() => loaded.getBriefing(tokens.war));
  const replacements = Object.fromEntries(seatIds.map(id => [id,
    loaded.bindSeat(gm, "main", id, "new-" + id, "human").active_session_token]));
  const compare = async (rt, owner, seats) => {
    const source = simpleRound(rt, owner, "main", cutoff, seats);
    const packet = rt.getBriefing(seats.war);
    assert.equal(packet.intel.length, 2);
    const result = await rt.previewTurn(owner, bundle(source, "second"));
    assert.equal(result.kind, "valid", result.message);
    const final = rt.commitTurn(owner, "main", result.bundle_digest);
    assert.equal(final.sim_date, "1936-07-31");
    assert.equal((await rt.replay(owner, "main")).at(-1).state_hash, final.state_hash);
    return { intel: packet.intel, snapshot: rt.exportNode(owner, "main").snapshot, journal: result.preview.journal };
  };
  assert.deepEqual(await compare(loaded, gm, replacements), await compare(runtime, host, tokens));
});

test("运行现场分库，改稿退出批次，私信和旧令牌不会进入独立世界", async t => {
  const dir = mkdtempSync(join(tmpdir(), "session-separation-"));
  const path = join(dir, "world.sqlite");
  const clock = () => new Date("2026-12-04T12:00:00.000Z");
  let rt = new CampaignRuntime(path, clock, undefined, undefined, { separateSessions: true });
  t.after(() => { rt.close(); rmSync(dir, { recursive: true, force: true }); });
  const host = rt.initialize(config(), world(), "1936-01-01");
  const tokens = Object.fromEntries(seatIds.map(seat => [seat, rt.bindSeat(host, "main", seat, seat, "human").active_session_token]));
  const plan = rt.prepareRound(host, "main");
  rt.lockRoundBase(host, plan.round_id);
  publishFixtureDrafts(rt, host, "main");
  const versions = rt.deliveryDrafts(host, "main").filter(d => d.kind === "briefing")
    .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  const revised = rt.reviseDelivery(host, versions[0], "核对名册");
  const batch = () => rt.publishDeliveries(host, "main", versions);
  const first = batch();
  assert.deepEqual(first.stale, [versions[0].draft_id]);
  assert.equal(first.delivered.length, 3);
  assert.deepEqual(batch(), first);
  assert.equal(rt.publishDeliveries(host, "main", [revised]).delivered.length, 1);
  const anchor = rt.openIntake(host, plan.round_id, cutoff);
  rt.askGm(tokens.war, { phase_id: anchor.round_id, request_id: "individual", text: "个人内部推测", category: "rules" });
  rt.close();
  rt = new CampaignRuntime(path, clock);
  assert.equal(rt.seatQuestions(tokens.war)[0].question.text, "个人内部推测");
  abstain(rt, tokens, anchor);
  rt.freeze(host, "main");
  const trial = await rt.previewTurn(host, bundle(rt.adjudicationInput(host, "main"), "done"));
  assert.equal(trial.kind, "valid", trial.message);
  const node = rt.commitTurn(host, "main", trial.bundle_digest);
  const db = new DatabaseSync(path, { readOnly: true });
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('gm_questions','seat_letters','delivery_drafts','seat_operator_bindings')").get(), undefined);
  db.close();
  rt.close();
  rmSync(path + ".sessions.sqlite");
  rt = new CampaignRuntime(path, clock);
  const saved = rt.exportNode(host, "main");
  assert.equal(saved.source, node.node_hash);
  assert.ok(!JSON.stringify(saved).includes("个人内部推测"));
  assert.throws(() => rt.getBriefing(tokens.war));
  const recovered = new CampaignRuntime(":memory:", clock);
  t.after(() => recovered.close());
  const owner = recovered.importNode(saved);
  assert.equal(recovered.worldView(owner, "main").snapshot.tick, 1);
  assert.throws(() => recovered.seatQuestions(tokens.war));
});

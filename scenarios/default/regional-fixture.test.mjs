import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalStateHash, simulateTurn } from "@worldsim/core";
import { CampaignRuntime } from "@worldsim/runtime";
import { loadProjectSkills, attachGmSkills } from "@worldsim/decision-agent";
import { regionalFixture, regionalSelection, regionalOrders } from "./regional-fixture.mjs";
import { openReviewedFixture, publishFixtureDrafts } from "../reviewed-fixture.mjs";
import { adjudicateFrozenRound } from "@worldsim/decision-agent/gm-translator";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { callModel } from "@worldsim/decision-agent/llm-client";
import { regionalUsage } from "./regional-usage.mjs";

test("单省可单独登记，跨州共用 3+2，挂接名册不改账簿、选区、法权或市场",async t=>{
  const { settings,world,date } = regionalFixture();
  const before = await canonicalStateHash(world);
  const { regions,...plain } = settings;
  for (const config of [plain,settings,{ ...settings, regions: [{ ...regions[1],areas:["Michigan"] }] }]) {
    const rt = new CampaignRuntime(":memory:");
    t.after(()=>rt.close());
    const host = rt.initialize(config,world,date);
    const head = rt.worldView(host,"main");
    assert.equal(head.state_hash,before);
    assert.deepEqual(head.snapshot,world);
    assert.equal((await rt.replay(host,"main"))[0].state_hash,before);
  }
  for (const r of regions) {
    assert.deepEqual(r.slots.map(s=>s.rank),["standing","standing","standing","reserve","reserve"]);
    assert.ok(r.areas.every(area=>world.politics.seats[area+"/one"].district===area));
  }
  assert.notEqual(world.actors.Ford.id,world.actors["GM-auto"].id);
  assert.equal(world.units["GM-auto-plant"].operator_id,"GM-auto");
  const {snapshot} = await simulateTurn(world,{economy_version:"dynamic-market-v2",months:1,start_date:date});
  assert.equal(snapshot.actors["Flint-workers"].cash,2);
  assert.equal(snapshot.claims["US-due"].last_paid,1);
});

test("无办理事项时可用零席或单席代表地方意见",()=>{
 for(const count of [0,1]){
  const {settings,world,date}=regionalFixture();
  for(const r of settings.regions){r.tasks=[];r.slots=r.slots.slice(0,count);}
  const rt=new CampaignRuntime(":memory:");
  try{const h=rt.initialize(settings,world,date);assert.deepEqual(rt.worldView(h,"main").snapshot,world);}
  finally{rt.close();}
 }
});

test("大区拒绝失效引用、越区委托、重复事项和缺少无人应答安排的按需席",()=>{
  for(const mutate of [
    r=>r.areas.push("Urals"),r=>r.areas.push("unknown"),r=>r.slots.pop(),r=>r.slots[4].rank="illegal",
    r=>delete r.slots[1].offline_behavior,r=>delete r.slots[0].wake,r=>r.tasks[0].subject="ghost",
    r=>r.tasks[0].mandate_ids=["state-OH/election"],r=>r.tasks[1].mandate_ids=["Ford/contract"],
    r=>r.tasks[1].eligible=["regional:SU/1"],r=>r.tasks.push(r.tasks[0]),
  ]) {
    const { settings,world,date }=regionalFixture();
    mutate(settings.regions[1]);
    const rt=new CampaignRuntime(":memory:");
    try { assert.throws(()=>rt.initialize(settings,world,date),{code:"ERR_INVALID_INPUT"}); }
    finally { rt.close(); }
  }
});

const deadline = "2099-01-01T00:00:00.000Z";
const capital = "regional:US/2", reserve = "regional:US/5";
const local = id => "regional:SU/" + id;
function campaign(t) {
  const { settings,world,date }=regionalFixture();
  const dir=mkdtempSync(join(tmpdir(),"world-regional-"));
  const file=join(dir,"campaign.sqlite");
  let now=new Date();
  const open=()=>new CampaignRuntime(file,()=>now);
  let rt=open();
  const host=rt.initialize(settings,world,date);
  const tokens={}, operators={};
  const fixed=settings.seats.map(s=>s.seat_id);
  function bind(branch){
    tokens[branch]={};
    for(const id of [...fixed,...settings.regions.flatMap(r=>r.slots.map(s=>s.seat_id))]){
      operators[id]="operator/"+id;
      tokens[branch][id]=rt.bindSeat(host,branch,id,operators[id],"human").active_session_token;
    }
  }
  bind("main");
  t.after(()=>{rt.close();rmSync(dir,{recursive:true,force:true});});
  const state=(branch="main")=>rt.adjudicationStatus(host,branch).regional;
  const choose=(branch="main")=>regionalSelection(state(branch));
  const start=(request=choose())=>{
    const {branch}=request;
    const plan=rt.confirmRegionalPlan(host,request);
    assert.deepEqual(rt.confirmRegionalPlan(host,request),plan);
    publishFixtureDrafts(rt,host,branch);
    const activity=rt.openActivityRound(host,branch,{deadline});
    return {plan,activity};
  };
  const intake=(branch="main")=>{
    rt.closeActivityRound(host,branch);
    return openReviewedFixture(rt,host,branch,deadline);
  };
  const decision=(anchor,seat_id)=>({...anchor,seat_id,submission_id:"submit-"+seat_id,
    ...regionalOrders(rt.getBriefing(tokens[anchor.branch][seat_id]))});
  async function end(anchor) {
    const {branch}=anchor;
    for(const {seat_id} of rt.roundStatus(host,branch).round.states) {
      rt.submit(tokens[branch][seat_id],decision(anchor,seat_id));
    }
    rt.freeze(host,branch);
    const input=rt.adjudicationInput(host,branch);
    const { bundle }=await adjudicateFrozenRound({ input,world:rt.worldView(host,branch).snapshot,
      seatOperators:operators,bundleId:"regional-"+anchor.turn,mode:"deterministic",rulesVersion:"dynamic-market-v2" });
    const preview=await rt.previewTurn(host,bundle);
    assert.equal(preview.kind,"valid",preview.message);
    const node=rt.commitTurn(host,branch,preview.bundle_digest);
    publishFixtureDrafts(rt,host,branch);
    return node;
  }
  return {get rt(){return rt;},restart(){rt.close();rt=open();},expire(){now=new Date("2099-02-01");},
    host,tokens,fixed,bind,state,choose,start,intake,end,decision };
}

test("先核准再交流，平稳地区不开例行收单，固定席照常冻结，工资和债务照付",async t=>{
  const c=campaign(t);
  assert.throws(()=>c.rt.openActivityRound(c.host,"main",{deadline}),{code:"ERR_REVIEW_REQUIRED"});
  const {plan,activity}=c.start();
  assert.deepEqual(plan.active,[]);
  assert.deepEqual(activity.seats,c.fixed);
  assert.throws(()=>c.rt.prepareRound(c.host,"main"),{code:"ERR_WORKFLOW"});
  c.rt.closeActivityRound(c.host,"main");
  assert.throws(()=>c.rt.prepareRound(c.host,"main",c.fixed.slice(1)),{code:"ERR_SCOPE"});
  const anchor=openReviewedFixture(c.rt,c.host,"main",deadline);
  const head=await c.end(anchor);
  assert.equal(head.snapshot.actors["Flint-workers"].cash,2);
  assert.equal(head.snapshot.claims["US-due"].last_paid,1);
  const arc=c.rt.chronicle(c.host,head.node_hash).archive;
  assert.equal(arc.submissions.length,2);
  assert.deepEqual(arc.regional,plan);
  assert.ok(arc.submissions.every(s=>s.decision.submission_status==="abstained"));
});

test("三方独立表态，来信只唤醒通信，缺同意和超期无人答复保留原处置",async t=>{
  const c=campaign(t);
  c.start();
  await c.end(c.intake());
  const {plan,activity}=c.start();
  assert.deepEqual(plan.active.filter(s=>s.startsWith("regional:SU")), [local(1),local(2),local(5)]);
  const tokens=c.tokens.main;
  for (const seat_id of plan.active) c.rt.submitActivity(tokens[seat_id],{
    activity_round_id:activity.activity_round_id,turn:2,base_node_hash:plan.request.base_node_hash,
    branch:"main",seat_id,submission_id:"talk-"+seat_id,activity_status:"active",
    items:[{item_id:"statement",visibility:"public",kind:"public_statement",title:"独立意见",detail:seat_id}],
  });
  const anchor=c.intake();
  const letter=c.rt.sendSeatLetter(tokens[local(1)],{request_id:"ask",phase_id:anchor.round_id,recipient:local(4),text:"询问意见"});
  assert.equal(c.rt.readSeatLetter(tokens[local(4)],letter.message_id).text,"询问意见");
  assert.throws(()=>c.rt.submit(tokens[local(4)],{...anchor,seat_id:local(4),submission_id:"fake",submission_status:"abstained",items:[]}));
  const fake=c.decision(anchor,local(1));
  fake.items[0].structured.mandate_id="nominate";
  assert.throws(()=>c.rt.submit(tokens[local(1)],fake),{code:"ERR_SCOPE"});
  assert.throws(()=>c.rt.freeze(c.host,"main"),{code:"ERR_WORKFLOW"});
  c.expire();
  assert.throws(()=>c.rt.freeze(c.host,"main"),{code:"ERR_WORKFLOW"});
  const frozen=c.rt.freeze(c.host,"main",true);
  assert.equal(frozen.find(row=>row.decision.seat_id===local(5)).offline_behavior,"defer");
  assert.ok(frozen.every(row=>row.decision.submission_status==="offline_default"));
  assert.ok(!frozen.some(row=>row.decision.seat_id===local(4)));
  assert.ok(c.state().current.assignments.find(a=>a.subject==="faction").pending.includes("independent/faction/appointment"));
  assert.throws(()=>c.rt.confirmRegionalPlan(c.host,{...plan.request,reason:"事后改判"}),{code:"ERR_STALE_DRAFT"});
});

test("代管只采信主体已收材料，主持的全案理由另行存档",async t=>{
  const c=campaign(t);
  c.start();
  await c.end(c.intake());
  c.start();
  const head=await c.end(c.intake());
  c.rt.saveNarrative(c.host,head.node_hash,"仅供工业管理者的工厂报告",local(2));
  const draft=c.rt.deliveryDrafts(c.host,"main").find(d=>d.kind==="narrative" && d.seat_id===local(2));
  const request=c.choose();
  const row=request.assignments.find(a=>a.task==="factory/investment");
  row.custody.evidence=[draft.draft_id];
  assert.throws(()=>c.rt.confirmRegionalPlan(c.host,request),{code:"ERR_SCOPE"});
  assert.doesNotMatch(JSON.stringify(c.state().tasks),/仅供工业管理者/);
  publishFixtureDrafts(c.rt,c.host,"main");
  const known=c.state().tasks.find(a=>a.subject==="factory").materials.at(-1);
  assert.equal(known.text,"仅供工业管理者的工厂报告");
  row.custody.evidence=[known.id];
  const other=request.assignments.find(a=>a.task==="party/investment");
  other.custody.evidence=[known.id];
  assert.throws(()=>c.rt.confirmRegionalPlan(c.host,request),{code:"ERR_SCOPE"});
  other.custody.evidence=["opening/party/investment"];
  row.reason="主持核对双方争议，保持原立场";
  c.start(request);
  const result=await c.end(c.intake());
  const saved=c.rt.chronicle(c.host,result.node_hash).archive.regional.assignments.find(a=>a.subject==="factory");
  assert.deepEqual(saved.custody,{choice:"hold",evidence:[known.id]});
  assert.equal(saved.reason,row.reason);
});

test("同一协议分席和合席，交接前后分叉、重启，私信不转授，按原账户各付一次",async t=>{
  const c=campaign(t);
  c.start();
  await c.end(c.intake());
  c.start();
  const a=c.intake();
  const tokens=c.tokens.main;
  const prior=c.rt.getBriefing(tokens[capital]);
  assert.deepEqual(prior.views.accounts.map(r=>r.id).sort(),["Chrysler","Ford","GM-auto"]);
  const note=c.rt.sendSeatLetter(tokens["regional:US/3"],{request_id:"private",phase_id:a.round_id,recipient:capital,text:"资本席私记"});
  const common=await c.end(a);
  c.restart();
  c.rt.forkBranch(c.host,"together",common.node_hash);
  c.bind("together");
  const fork=c.choose("together");
  fork.assignments.find(t=>t.task==="Ford/contract").seat_id=capital;
  c.start(fork);
  const other=await c.end(c.intake("together"));
  assert.equal(other.snapshot.actors.Ford.cash,114);
  const request=c.choose();
  const {plan}=c.start(request);
  const handoff=plan.assignments.find(t=>t.subject==="Ford");
  assert.deepEqual([handoff.previous,handoff.seat_id,handoff.action],[capital,reserve,"transfer"]);
  c.restart();
  assert.deepEqual(c.state().current,plan);
  const b=c.intake();
  assert.throws(()=>c.rt.readSeatLetter(tokens[reserve],note.message_id),{code:"ERR_SCOPE"});
  const packet=c.rt.getBriefing(tokens[reserve]);
  assert.deepEqual(packet.views.accounts.map(r=>r.id),["Ford"]);
  assert.deepEqual(packet.regional_tasks[0].pending,["contract-review"]);
  assert.doesNotMatch(JSON.stringify(packet),/资本席私记/);
  assert.ok(!c.rt.getBriefing(tokens[capital]).views.accounts.some(r=>r.id==="Ford"));
  const duplicate=c.decision(b,reserve);
  duplicate.seat_id=capital;
  assert.throws(()=>c.rt.submit(tokens[capital],duplicate),{code:"ERR_SCOPE"});
  const bad=c.decision(b,reserve);
  bad.items.push({...bad.items[0],item_id:"duplicated"});
  assert.throws(()=>c.rt.submit(tokens[reserve],bad),{code:"ERR_WORKFLOW"});
  const split=await c.end(b);
  assert.equal(split.snapshot.actors.Ford.cash,114);
  assert.equal(split.snapshot.actors.union.cash,130);
  c.rt.forkBranch(c.host,"after",split.node_hash);
  c.bind("after");
  const after=c.choose("after");
  after.enabled=false;
  after.assignments=after.assignments.map(row=>({...row,seat_id:null,custody:{choice:"defer",evidence:["opening/"+row.task]}}));
  const disabled=c.start(after);
  assert.deepEqual(disabled.activity.seats,c.fixed);
  assert.equal(disabled.plan.assignments.find(t=>t.subject==="Ford").previous,reserve);
  await c.end(c.intake("after"));
  assert.deepEqual(c.rt.openActivityRound(c.host,"after",{deadline}).seats,c.fixed);
  const merged=c.start();
  assert.equal(merged.plan.assignments.find(t=>t.subject==="Ford").previous,reserve);
  const d=c.intake();
  assert.throws(()=>c.rt.submit(tokens[reserve],{...duplicate,...d,seat_id:reserve}));
  const last=await c.end(d);
  assert.equal(last.snapshot.actors.Ford.cash,111);
  assert.equal(last.snapshot.actors.union.cash,135);
  assert.equal(last.snapshot.op_log.filter(r=>r.mandate_id==="Ford/contract").length,3);
  c.restart();
  for(const branch of ["main","together","after"]) {
    assert.equal((await c.rt.replay(c.host,branch)).at(-1).state_hash,c.rt.worldView(c.host,branch).state_hash);
  }
  assert.equal(c.rt.chronicle(c.host,split.node_hash).archive.regional.active.includes(reserve),true);
  assert.equal(c.rt.chronicle(c.host,other.node_hash).archive.regional.active.includes(reserve),false);
});

test("五名额两人交流，多次来信、实际限流重试、去重恢复与缺报", async () => {
  const regions = [regionalFixture().settings.regions[1]];
  const active = [capital, reserve];
  const records = [];
  const log = (seat, phase, observation = { usage:{ prompt_tokens:12,cached_tokens:4 } }) =>
    records.push({ request_id: String(records.length), seat, phase, ...observation });
  for (const seat of active) {
    log(seat,"activity");
    log(seat,"decision");
  }
  log(capital,"communication");
  let sends = 0;
  await callModel({
    baseUrl:"https://fixture.invalid", apiKey:"mock",signal:AbortSignal.timeout(3000),
    request:{ model:"mock", apiFormat:"chat_completions", stream:false, messages:[{role:"user",content:"答复"}] },
    fetchImpl:async () => ++sends === 1 ? new Response(null,{status:429,headers:{"Retry-After":"0"}}) :
      Response.json({ choices:[{message:{role:"assistant",content:"收到"}}], usage:{prompt_tokens:8} }),
    observe: observation=>log(capital,"communication",observation),
  });
  assert.equal(sends,2);
  log("GM","translation",{role:"gm",usage:null});
  const input = { turn:3,regions,plan:{ active },mock:true,external:true,
    submissions: active.map((seat_id,i)=>({decision:{seat_id,submission_status:i?"abstained":"submitted"}})) };
  const report = regionalUsage({...input,rows:[...records,...structuredClone(records)]});
  const [area] = report.regions;
  assert.deepEqual([area.capacity,area.selected,area.participants,area.submitted,area.abstained],[5,2,2,1,1]);
  assert.equal(area.observed_by_phase.communication,3);
  assert.equal(report.dm.requests,7);
  assert.equal(area.prompt_tokens,null);
  assert.equal(report.gm.requests,1);
  assert.equal(report.gm.prompt_tokens,null);
  assert.equal(report.gm.total_requests,null);
  assert.equal(report.cost,null);
  assert.equal(regionalUsage({...input,rows:records.slice(1)}).local.requests,null);
  assert.equal(regionalUsage({...input,rows:records,missing:true}).gm.requests,null);
});

test("主持事件提示选席，候选人有通信地址，只有当期核准者参演", async t => {
  const { rt, host, tokens, choose } = campaign(t);
  const branch = "main", run_id = "regional-review";
  rt.startHostRun(host,branch,run_id);
  rt.configureAdjudication(host,{branch,gm_mode:"human",confirmed:true,
    participants:Object.keys(tokens.main).map(seat_id=>({seat_id,goal:"听取本地区意见"}))});
  const pending = () => rt.waitForHostEvents(host,branch,{run_id,timeout_ms:0});
  assert.ok((await pending()).milestones.some(m=>m.kind==="pending_regional_plan"));
  const status = () => rt.adjudicationStatus(host,branch);
  const waiting = rt.waitForAdjudication(host,branch,status().revision,1000);
  const request = choose();
  const row = request.assignments.find(a=>a.task==="Ford/contract");
  row.seat_id = capital;
  delete row.custody;
  rt.confirmRegionalPlan(host,request);
  assert.equal((await waiting).reason,"changed");
  assert.ok(!(await pending()).milestones.some(m=>m.kind==="pending_regional_plan"));
  assert.equal(status().roster.filter(s=>s.active).length,3);
  assert.equal(status().roster.filter(s=>s.live).length,12);
});

test("大区附录只在明确选用时进入模型和主持规程，旧局仍按原文签发", () => {
  const selection = ["decision-seat-play","gm-turn-adjudication"];
  const [ordinary, original] = loadProjectSkills(selection);
  const [regional, extended] = loadProjectSkills(selection,true);
  assert.doesNotMatch(ordinary.content,/regional_tasks/);
  assert.doesNotMatch(original.content,/gm_confirm_regional_plan/);
  assert.match(regional.content,/regional_tasks/);
  assert.match(extended.content,/gm_confirm_regional_plan/);
  const use = ({content, ...skill}) => ({...skill, actor_id:"GM",stage:"initial",reference:"review",input_hash:skill.content_hash});
  assert.doesNotThrow(()=>attachGmSkills({},[use(original)],"human"));
  assert.doesNotThrow(()=>attachGmSkills({},[use(extended)],"human",true));
  assert.throws(()=>attachGmSkills({},[use(extended)],"human"),/内容摘要/);
  assert.throws(()=>attachGmSkills({},[use(original)],"human",true),/内容摘要/);
});

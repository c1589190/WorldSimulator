import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { newWorld } from "@worldsim/core";
import { CampaignRuntime, createRuntimeServer } from "@worldsim/runtime";
import {
  adjudicateFrozenRound, attachGmSkills, createFileAgentContextProvider, loadProjectSkills,
  runActivityRound, runDecisionAgents, WorkspaceManager,
} from "../dist/decision-agents.js";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";
import { activityBriefing, communicationBriefing, decisionBriefing } from "../dist/model-context.js";
import { seatProcedure,verifyArchivedSkills } from "../dist/project-skills.js";

const branch = "main";
const deadline = "2099-01-01T00:00:00.000Z";
const dissent = "此案资格审查尚无结论，反对更替";
const skills = loadProjectSkills();
const dmSkill = skills.find(s => s.name === "decision-seat-play");
const hash = input => "sha256:" + createHash("sha256").update(input).digest("hex");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

test("仅配置规程或只向模型发送旧版本标签均不能生成使用记录", () => {
  const procedure = seatProcedure({ id: "desk" }, "decision");
  assert.throws(() => procedure.evidence("unused"), /缺少实发模型输入/u);
  assert.throws(() => procedure.observeInput({ messages: [{ role: "system", content: "decision-seat-play@0.3.0" }] }),
    /正文未进入/u);
  const body = { instructions: procedure.prompt("仅处理本席原单"), input: [{ role: "user", content: procedure.charter }] };
  procedure.observeInput(body);
  const { skill_uses: [use] } = procedure.evidence("responses-call");
  assert.equal(use.reference, "responses-call");
  assert.equal(use.content_hash, dmSkill.content_hash);
  assert.equal(use.input_hash, hash(JSON.stringify(body)));
});

test("DM 仅使用本席实发材料，模拟真人主持按阶段审阅异议、退回初裁后重算并批准精确版本", async t => {
  const runtime = new CampaignRuntime(":memory:");
  const ids = ["decision", "opponent"];
  const host = runtime.initialize({
    spectators_enabled: false,
    seats: ids.map(seat_id => ({ seat_id, tier: 2, actor_ids: [], mandate_ids: [] })),
    scopes: ids.map(seat_id => ({ seat_id, scope_id: seat_id, owned_actor_ids: [], allowed_query_views: [], intel_channels: [] })),
  }, newWorld(), "1936-01-01");
  const seats = ids.map(id => ({ id, role: id, objective: "核实授权",
    token: runtime.bindSeat(host, branch, id, "operator/" + id, "ai_agent").active_session_token }));
  runtime.configureAdjudication(host, { branch, skills, confirmed: true, gm_mode: "human",
    participants: ids.map(seat_id => ({ seat_id, goal: "核实授权" })) });
  const requests = [];
  const relay = createServer(async (request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw);
    const activity = !!JSON.parse(messages[2].content).activity_briefing;
    const seat = JSON.parse(messages[1].content).role;
    const content = activity ? {
      activity_status: "active", items: [{ item_id: "i", kind: "policy_initiative", title: "资格争议", visibility: "gm_only",
        detail: seat === "opponent" ? dissent : "请求提交任免讨论" },
        { item_id: "memo", kind: "internal_prep", title: "会前提纲", visibility: "gm_only", detail: "仅供个人准备，无须另立一案" }],
    } : { submission_status: "submitted", items: [
      { item_id: "no", raw_order: "否决加税方案", intent: { kind: "stance", basis: "否决加税" } },
    ] };
    const id = "call-" + (requests.length + 1);
    requests.push({ id, raw, messages });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id, choices: [{ message: { content: JSON.stringify(content) } }] }));
  });
  const server = createRuntimeServer(runtime);
  t.after(async () => { await server.close(); await new Promise(resolve => relay.close(resolve)); runtime.close(); });
  const options = { runtime: await listen(server.server), baseUrl: await listen(relay), branch, apiKey: "offline", model: "fixture",
    concurrency: 1, timeoutMs: 10_000, memoryPath: ":memory:", stream: false, politicalAdjudication: true };
  runtime.openActivityRound(host, branch, { deadline });
  const activity = await runActivityRound(options, seats);
  assert.deepEqual(activity.map(r => r.status), ["submitted", "submitted"], JSON.stringify(activity));
  runtime.closeActivityRound(host, branch);
  const before = runtime.adjudicationStatus(host, branch).cases;
  assert.equal(before.length, 2, "内部提纲不作为待裁动议");
  const [first, other] = before;
  const batch = [
    { case_id: other.case_id, version: other.version, action: "link", target_case_id: first.case_id, reason: "保留异议" },
    { case_id: first.case_id, version: first.version, action: "reject", reason: "缺少候选资料" },
  ];
  assert.throws(() => runtime.routeCases(host, branch, [batch[0], { ...batch[1], version: first.version + 1 }]));
  assert.deepEqual(runtime.adjudicationStatus(host, branch).cases, before, "续办失败应回滚同批并案");
  const routed = runtime.routeCases(host, branch, batch);
  assert.equal(routed[1].version, first.version + 2);
  assert.deepEqual(runtime.routeCases(host, branch, batch), routed, "重试不应重复并入来源");
  assert.equal(runtime.adjudicationStatus(host, branch).cases.find(c => c.case_id === first.case_id).sources.length, 2);
  openReviewedFixture(runtime, host, branch, deadline, ["decision"]);
  const wrongPhase = await runDecisionAgents({ ...options, politicalAgendaId: "other" }, seats);
  assert.deepEqual(wrongPhase.map(r => r.status), ["skipped", "skipped"]);
  assert.equal(requests.length, 2);
  const [decision] = await runDecisionAgents(options, [seats[0]]);
  assert.equal(decision.status, "submitted", JSON.stringify(decision));
  const [frozen] = runtime.freeze(host, branch);
  assert.equal(frozen.decision.items[0].intent.basis, "否决加税");
  assert.deepEqual(frozen.decision.model_source.skill_uses, decision.skill_uses);
  const uses = runtime.adjudicationStatus(host, branch).skill_uses;
  assert.deepEqual(uses.map(use => use.stage), ["activity", "activity", "decision"]);
  for (const [i, use] of uses.entries()) {
    const { raw, messages, id } = requests[i];
    assert.ok(messages[0].content.includes(dmSkill.content));
    assert.match(JSON.parse(messages[1].content).charter, /核实授权/u);
    assert.ok(!raw.includes(dissent));
    assert.ok(!raw.includes("gm-turn-adjudication"));
    assert.equal(use.reference, id);
    assert.equal(use.content_hash, dmSkill.content_hash);
    assert.equal(use.input_hash, hash(raw));
    assert.equal(use.method, "model");
  }

  const pick = stage => runtime.prepareChecklist(host, {
    branch, stage, actor_id: "gm", skills: ["gm-turn-adjudication", "gm-politics-diplomacy"],
  });
  const initial = pick("initial");
  assert.equal(initial.skill_uses, undefined);
  assert.ok(JSON.stringify(initial.materials).includes(dissent));
  assert.equal(initial.skills.length, 2);
  const confirmed = runtime.confirmChecklist(host, { branch, checklist_digest: initial.checklist_digest, reference: "查阅初裁" });
  const candidate = await adjudicateFrozenRound({ input: runtime.adjudicationInput(host, branch), world: runtime.worldView(host, branch).snapshot,
    seatOperators: { decision: "operator/decision" }, mode: "deterministic", bundleId: "candidate", politicalAdjudication: true });
  const bundle = attachGmSkills(candidate.bundle, confirmed.skill_uses, "human");
  const preview = await runtime.previewTurn(host, bundle);
  assert.equal(preview.kind, "valid");
  const decide = (decision, reason) => {
    const final = pick("final");
    assert.ok(JSON.stringify(final.materials).includes(dissent));
    assert.ok(final.skills.every(skill => hash(skill.content) === skill.content_hash));
    return runtime.reviewTurn(host, { branch, checklist_digest: final.checklist_digest, review_digest: final.materials.review_digest,
      reference: "复核-" + decision, reason, decision });
  };
  const returned = decide("return", "补全表态依据");
  assert.throws(() => runtime.commitTurn(host, branch, preview.bundle_digest));
  const revised = { ...bundle, bundle_id: "revised", rulings: bundle.rulings.map(r => ({ ...r, authority_basis: "明确否决加税，不执行" })) };
  const rerun = await runtime.previewTurn(host, revised);
  const approved = decide("approve", "已确认否决依据与实做一致");
  assert.notEqual(returned.review_digest, approved.review_digest);
  assert.deepEqual(approved.skill_uses.map(use => use.stage), ["final", "final"]);
  assert.ok(approved.skill_uses.every(use => use.input_hash !== confirmed.input_hash));
  assert.throws(() => runtime.commitTurn(host, branch, preview.bundle_digest));
  const node = runtime.commitTurn(host, branch, rerun.bundle_digest);
  await runtime.replay(host, branch);
  assert.equal(runtime.worldView(host, branch).node_hash, node.node_hash);
  assert.equal(requests.length, 3);
});

test("活动、行政和通信的精简模型输入保留实发待办及行政任期，不推测未投递通知", () => {
  const pending_cases = [{ case_id: "case", version: 1, message_id: "notice", action: "refer", revisit: "下个活动轮" }];
  const political_identity = { office: "dept", appointment: "new", person: "next" };
  const packet = { political_identity, intel: [], views: {} };
  const activity = { public_overview: { markets: [], recent_public_activities: [], direct_messages: [] } };
  for (const project of [decisionBriefing, communicationBriefing]) {
    const result = project({ ...packet, pending_cases }, "compact", true);
    assert.deepEqual(result.pending_cases, pending_cases);
    assert.deepEqual(result.political_identity, political_identity);
    assert.equal("pending_cases" in project(packet, "compact", true), false);
  }
  assert.deepEqual(activityBriefing({ ...activity, pending_cases }, "compact", true).pending_cases, pending_cases);
  assert.equal("pending_cases" in activityBriefing(activity, "compact", true), false);
});

test("同席换任和分叉时不继承私人笔记，原任仍可访问本人材料", t => {
  mkdirSync(join(process.cwd(), ".local"), { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local", "agent-scope-"));
  const manager = new WorkspaceManager({ baseDir: dir, campaignId: "test" });
  const viewer = createFileAgentContextProvider({ workspaceBaseDir: dir, campaignId: "test" });
  t.after(() => { viewer.close(); manager.close(); rmSync(dir, { recursive: true, force: true }); });
  const file = "working-notes/brief-summary.md";
  const old = manager.seat("office", "old");
  old.workspaceWrite(file, "旧任私记");
  const next = manager.seat("office", "new");
  const fork = manager.seat("office", "fork");
  assert.deepEqual(viewer.listSeats(), ["office"]);
  assert.equal(viewer.readFile("office", file, { participant_id: "old", branch }).content, "旧任私记");
  for (const participant_id of ["new", "fork", "unknown"]) {
    const audience = { branch, participant_id };
    assert.equal(viewer.readFile("office", file, audience), null);
    assert.ok(!viewer.seatSummary("office", audience)?.files.some(entry => entry.path === file));
  }
  assert.equal(viewer.readFile("office", file, "spectator"), null);
  next.workspaceWrite(file, "新任私记");
  assert.equal(old.workspaceRead(file).content, "旧任私记");
  assert.throws(() => fork.workspaceRead(file));
});

test("指定议案只处理实发通知，议事原单按委托隔离且重试不另向模型交单", async t => {
  const { defaultOpening } = await import("../../../scenarios/default/scenario.mjs");
  const { createPoliticalFixture, fixturePoliticalReply, POLITICAL_FIXTURE: f } = await import("../../../scenarios/default/political-fixture.mjs");
  const { world, settings, date } = defaultOpening();
  const runtime = new CampaignRuntime(":memory:");
  const host = runtime.initialize(settings, createPoliticalFixture(world), date);
  const ids = [f.nominator, f.dissenter].map(actor => "actor:" + actor);
  const seats = ids.map(id => ({ ...f.profiles[id], id,
    token: runtime.bindSeat(host, branch, id, "operator/" + id, "ai_agent").active_session_token }));
  runtime.configureAdjudication(host, { branch, confirmed: true, skills,
    participants: seats.map(s => ({ seat_id: s.id, goal: s.objective })) });
  const round = runtime.openActivityRound(host, branch, { deadline });
  runtime.submitActivity(seats[0].token, {
    branch, turn: round.turn, base_node_hash: round.base_node_hash, activity_round_id: round.activity_round_id,
    seat_id: ids[0], submission_id: "proposal", activity_status: "active",
    items: [{ item_id: "su", title: "提请审查任命", detail: "请提交人事程序", visibility: "gm_only", kind: "policy_initiative" }],
  });
  runtime.closeActivityRound(host, branch);
  const [{ case_id, version }] = runtime.adjudicationStatus(host, branch).cases;
  runtime.routeCase(host, { branch, case_id, version, action: "open", matter: f.matter, reason: "受理意见" });
  const drafts = runtime.stagePoliticalAgenda(host, branch, f.matter, [f.nominator, f.dissenter]);
  runtime.approveDeliveries(host, drafts);
  const requests = [];
  const relay = createServer(async (request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw);
    const { docket } = JSON.parse(messages[1].content);
    requests.push({ raw, docket });
    const content = JSON.stringify(fixturePoliticalReply(docket, false));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "political-" + requests.length, choices: [{ message: { content } }] }));
  });
  const server = createRuntimeServer(runtime);
  t.after(async () => { await server.close(); await new Promise(resolve => relay.close(resolve)); runtime.close(); });
  const options = { runtime: await listen(server.server), baseUrl: await listen(relay), branch, apiKey: "offline", model: "fixture",
    concurrency: 1, timeoutMs: 10_000, memoryPath: ":memory:", stream: false, politicalAdjudication: true, politicalAgendaId: f.matter,
    recordMetric: metric => metrics.push(metric) };
  const metrics = [];
  const notDelivered = await runDecisionAgents(options, seats);
  assert.deepEqual(notDelivered.map(row => row.submitted), [0, 0]);
  runtime.deliver(host, drafts);
  const wrong = await runDecisionAgents({ ...options, politicalAgendaId: "SU/other" }, seats);
  assert.deepEqual(wrong.map(row => row.submitted), [0, 0]);
  assert.equal(requests.length, 0);
  const results = await runDecisionAgents(options, seats);
  assert.deepEqual(results.map(row => row.submitted), [2, 1], JSON.stringify(results));
  assert.deepEqual(requests.map(r => r.docket.grants[0].permissions.includes("propose")), [true, false]);
  assert.deepEqual(results.map(row => row.skill_uses[0].input_hash), requests.map(r => hash(r.raw)));
  const retried = await runDecisionAgents(options, seats);
  assert.deepEqual(retried.map(row => row.submitted), [0, 0]);
  assert.equal(requests.length, 2);
  assert.deepEqual(metrics.filter(r => r.kind === "model").map(r => [r.phase,r.phase_id,r.seat]),
    seats.map(s => ["political",f.matter,s.id]));
  assert.ok(metrics.every(r => r.phase === "political"));
  assert.deepEqual(runtime.politicalRequests(host, branch, f.matter).map(row => row.record.input.kind), ["propose", "sign", "amend"]);
});

test("审签时从原动议、已办结私信与主持答复继续调查，收齐后交单且恢复不重复", async t => {
  const { defaultOpening } = await import("../../../scenarios/default/scenario.mjs");
  const { createPoliticalFixture, POLITICAL_FIXTURE: f } = await import("../../../scenarios/default/political-fixture.mjs");
  const { RuntimeMcpClient, runtimeMcpUrl } = await import("@worldsim/runtime");
  const { SeatMailCoordinator } = await import("../dist/decision-agents.js");
  const { world, settings, date } = defaultOpening();
  const rt = new CampaignRuntime(":memory:");
  const host = rt.initialize(settings,createPoliticalFixture(world),date);
  const seats = [f.nominator, f.dissenter].map(actor => {
    const id = "actor:" + actor;
    return { id, ...f.profiles[id], token:rt.bindSeat(host,branch,id,id,"ai_agent").active_session_token };
  });
  const [a,b] = seats;
  rt.configureAdjudication(host,{ branch,confirmed:true,skills,participants:seats.map(s=>({seat_id:s.id,goal:s.objective})) });
  const round = rt.openActivityRound(host,branch,{deadline});
  const item = { item_id:"query",visibility:"gm_only",kind:"policy_initiative",title:"复核",detail:"请主持核实候选人任期" };
  const motion = { branch,turn:1,base_node_hash:round.base_node_hash,activity_round_id:round.activity_round_id,
    seat_id:a.id,submission_id:"submit",activity_status:"active",items:[item] };
  rt.submitActivity(a.token,motion);
  rt.submitActivity(a.token,motion);
  assert.equal(rt.gmQuestions(host,branch).length,1);
  const first = rt.gmQuestions(host,branch)[0];
  rt.resolveGmQuestion(host,first.question_id,{request_id:"r",disposition:"answered",text:"任期材料待补"});
  const letter = rt.sendSeatLetter(b.token,{ phase_id:round.activity_round_id,recipient:a.id,text:"已与地方商量",request_id:"l" });
  rt.readSeatLetter(a.token,letter.message_id,true);
  rt.closeActivityRound(host,branch);
  const [{ case_id,version }] = rt.adjudicationStatus(host,branch).cases;
  rt.routeCase(host,{branch,case_id,version,action:"open",matter:f.matter,reason:"核实后审议"});
  const drafts = rt.stagePoliticalAgenda(host,branch,f.matter,[f.nominator]);
  rt.approveDeliveries(host,drafts);
  rt.deliver(host,drafts);
  const { phase_id } = rt.openPoliticalMail(host,branch,f.matter,deadline);
  rt.startHostRun(host,branch,"watch");
  const {cursor} = await rt.waitForHostEvents(host,branch,{run_id:"watch",timeout_ms:0});
  const answer = rt.waitForHostEvents(host,branch,{run_id:"watch",cursor,timeout_ms:10000}).then(event=>{
    const question_id = event.questions[0].question_id;
    rt.resolveGmQuestion(host,first.question_id,{request_id:"continued",disposition:"answered",text:"补到原岗交接清单"});
    rt.resolveGmQuestion(host,question_id,{ request_id:"reply",disposition:"answered",text:"本人表示愿意调任",
      source:{ kind:"interview",origin:"候选人",date } });
  });
  const calls = [];
  const relay = createServer(async (req,res)=>{
    req.setEncoding("utf8");
    let raw = "";
    for await (const part of req) raw += part;
    calls.push(JSON.parse(raw));
    const message = calls.length===1 ? { tool_calls:[{id:"ask",type:"function",function:{
      name:"world_ask_gm",arguments:JSON.stringify({request_id:"ask",category:"inquiry",text:"可否面谈？"})}}] } :
      calls.length===2 ? {content:JSON.stringify({actions:[{grant:"wrong",input:{kind:"sign"}}]})} :
      {content:JSON.stringify({actions:[{grant:"SU/succession/nominator",input:{kind:"sign"}}]})};
    res.end(JSON.stringify({id:"consultation"+calls.length,choices:[{message}]}));
  });
  const server = createRuntimeServer(rt);
  const opts = { runtime:await listen(server.server), baseUrl:await listen(relay),branch,model:"test",apiKey:"fixture",stream:false,
    concurrency:1,timeoutMs:15000,politicalAdjudication:true,politicalAgendaId:f.matter,memoryPath:":memory:",maxToolSteps:1 };
  const gm = new RuntimeMcpClient(runtimeMcpUrl(opts.runtime),host,"test");
  t.after(async()=>{await gm.close();await server.close();relay.close();rt.close()});
  await gm.connect();
  const mail = new SeatMailCoordinator({...opts,host:gm,phase:"decision",phaseId:phase_id,consultation:true,deadline,finishAfterMs:0},seats);
  const result = await mail.run(()=>runDecisionAgents({...opts,mail},[a]));
  await answer;
  assert.equal(result[0].submitted,1,JSON.stringify(result));
  assert.equal(calls.length,3);
  assert.match(JSON.stringify(calls[2]),/委托或动作越权/);
  assert.equal(calls[2].tools,undefined);
  const tools = calls[0].tools.map(t=>t.function.name);
  assert.ok(tools.includes("world_ask_gm") && tools.includes("world_wait_gm") && tools.includes("world_send_letter"));
  assert.ok(!tools.includes("world_submit_political"));
  for (const content of [item.detail,"任期材料待补",letter.text]) assert.ok(JSON.stringify(calls[0]).includes(content));
  assert.match(JSON.stringify(calls[1]),/本人表示愿意调任/);
  assert.doesNotMatch(JSON.stringify(calls[0]),/补到原岗交接清单/);
  assert.match(JSON.stringify(calls[1]),/补到原岗交接清单/);
  assert.equal(JSON.stringify(calls[1]).split("任期材料待补").length,2);
  assert.ok(rt.gmQuestions(host,branch).every(q=>q.answers[0].model_inputs[0].phase_id===phase_id));
  assert.deepEqual(rt.consultationContext(b.token).questions,[]);
  assert.equal((await runDecisionAgents(opts,[a]))[0].submitted,0);
  assert.equal(calls.length,3);
});
test("恢复时席位与主持均使用分支锁定的规程，摘要不符则在模型调用前拒绝",()=>{
  const historical=skills.map(row=>{
    const content=row.content.replace("  version: "+row.version,"  version: 0.0.1")+"\n归档时的附记\n";
    return {...row,content,content_hash:hash(content),version:"0.0.1"};
  });
  const checked=verifyArchivedSkills(historical);
  const dm=checked.find(entry=>entry.name==="decision-seat-play");
  for(const stage of ["decision","political","activity"]){
    const use=seatProcedure({id:"A",role:"经办"},stage,dm);
    const instructions=use.prompt("归档测试");
    assert.ok(instructions.includes(dm.content));
    use.observeInput({instructions});
    assert.equal(use.evidence("trial").skill_uses[0].version,"0.0.1");
  }
  const {content,...gm}=checked.find(entry=>entry.name==="gm-turn-adjudication");
  const initial=[{...gm,stage:"initial",actor_id:"host",method:"human",reference:"review",input_hash:hash("paper")}];
  assert.throws(()=>attachGmSkills({},initial,"human"),/摘要/);
  assert.deepEqual(attachGmSkills({},initial,"human",false,checked).loaded_skills,["gm-turn-adjudication@0.0.1"]);
  assert.throws(()=>verifyArchivedSkills([...historical,dm]),/重复/);
  assert.throws(()=>verifyArchivedSkills(historical.map(s=>({...s,content:s.content+"x"}))),/校验/);
  assert.throws(()=>seatProcedure({id:"A"},"political",{...dm,version:"0.1.0"}),/校验/);
});

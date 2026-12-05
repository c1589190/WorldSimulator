import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyGovernmentChange, canonicalizeJson, CommandGate, newWorld, politicalCaseStatus } from "@worldsim/core";
import { actor, mandate, node, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "../dist/index.js";
import { belgianJuneReform, beneluxGovernment } from "../../../scenarios/benelux-1936/government.mjs";

const source = { source: "fixture:government", status: "verified" };
const legacyConfig = { seats: [], scopes: [], spectators_enabled: true };
const briefingRef = ({ draft_id, version, digest }) => ({ draft_id, version, digest });

function political(country, date, operations, mode = "procedure") {
  return { country, date, operations, mode, evidence: source, reason: "可回放测试" };
}

function setup(t, opening = newWorld()) {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-government-"));
  const filename = join(directory, "campaign.sqlite");
  const runtime = new CampaignRuntime(filename);
  const host = runtime.initialize(legacyConfig, opening, "1936-01-01");
  t.after(() => { runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const save = (change, branch = "main") => runtime.saveGovernmentDraft(host, { branch }, change);
  const approve = (draft, instance = runtime) => {
    const preview = instance.previewGovernmentChange(host, draft);
    assert.deepEqual(preview.blockers, []);
    return instance.commitGovernmentChange(host, draft, preview.digest);
  };
  const apply = (change, branch = "main") => approve(save(change, branch));
  return { filename, runtime, host, save, approve, apply };
}

function publish(runtime, host, kinds = ["invitation", "handover", "briefing"], branch = "main") {
  for (const kind of kinds) {
    const drafts = runtime.deliveryDrafts(host, branch).filter(item => item.kind === kind && item.state === "draft").map(briefingRef);
    runtime.approveDeliveries(host, drafts);
    runtime.deliver(host, drafts);
  }
}

async function settle(runtime, host, seats = [], holders = {}, branch = "main") {
  const { round_id } = runtime.prepareRound(host, branch, seats);
  runtime.lockRoundBase(host, round_id);
  publish(runtime, host, undefined, branch);
  const anchor = runtime.openIntake(host, round_id, new Date(Date.now() + 120_000).toISOString());
  for (const seat of seats) {
    const token = holders[seat];
    const current = runtime.getBriefing(token);
    runtime.submit(token, { ...anchor, seat_id: seat, submission_id: "fixture/" + seat, submission_status: "abstained",
      items: [], ...(current.political_identity ? { political_identity: current.political_identity } : {}) });
  }
  runtime.freeze(host, branch);
  const input = runtime.adjudicationInput(host, branch);
  const result = await runtime.previewTurn(host, { ...input.anchor, bundle_id: "gov-fixture/" + anchor.turn, rules_version: "test",
    loaded_skills: [], gm_mode: "human", frozen_submission_hashes: input.submissions.map(item => item.content_hash),
    rulings: [], commands: [] });
  assert.equal(result.kind, "valid", JSON.stringify(result));
  return runtime.commitTurn(host, branch, result.bundle_digest);
}

test("模板版本和编制独立，可复核关系和生效时间", async t => {
  const { runtime, host, apply, save } = setup(t);
  const root = runtime.worldView(host, "main");
  assert.equal("government" in root.snapshot, false);
  const office = { id: "office", kind: "office", name: "部长", parent: null, lawful: true, operational: true, evidence: source };
  const declare = version => ({ kind: "put_template", template: { id: "cabinet", version, label: "模板", nodes: [office] } });
  const use = version => ({ kind: "use_template", template: "cabinet", version });
  const before = apply(political("BE", "1936-01-01", [declare(1), use(1)], "initialize"));
  apply(political("NL", "1936-01-01", [declare(2), use(2)], "initialize"));
  const main = runtime.queryGovernment(host, { branch: "main", country: "BE" });
  assert.equal(main.government.template.version, 1);
  assert.equal(Object.keys(main.government.appointments).length, 0);
  assert.equal(main.templates.length, 2);
  assert.equal(runtime.queryGovernment(host, { branch: "main", country: "BE", node_hash: before.node_hash }).templates.length, 1);
  const replacement = save(political("BE", "1936-02-02", [{ kind: "edit_node", node: "office", parent: "office" }], "correction"));
  assert.match(runtime.previewGovernmentChange(host, replacement).blockers[0].message, /循环/);
  const wrong = save(political("BE", "1936-02-02", [{ kind: "put_relation", relation: {
    id: "unknown", from: "office", to: "missing", type: "oversees", evidence: source,
  } }], "correction"));
  assert.equal(runtime.previewGovernmentChange(host, wrong).blockers[0].path, "relation/unknown");
  assert.equal(canonicalizeJson(runtime.queryGovernment(host, { branch: "main", country: "BE" })), canonicalizeJson(main));
  const result = await runtime.replay(host, "main");
  assert.equal(result[0].node_hash, root.node_hash);
  assert.equal(result.length, 3);
});

test("比利时改组在季度内发布，原任凭证失效，收件保留并经 GM 交接", async t => {
  const { runtime, host, filename, apply, save, approve } = setup(t);
  const root = runtime.worldView(host, "main");
  apply(beneluxGovernment("BE"));
  await settle(runtime, host);
  const financeSeat = "government:BE/finance";
  const premierSeat = "government:BE/premier";
  const old = runtime.bindSeat(host, "main", financeSeat, "gerard-human", "human");
  const ongoing = runtime.bindSeat(host, "main", premierSeat, "van-zeeland-human", "human");
  publish(runtime, host);
  assert.equal(runtime.queryGovernment(old.active_session_token, { branch: "main", country: "BE" }).government.people.gerard.name,
    "马克斯-莱奥·热拉尔");
  assert.throws(() => runtime.queryGovernment(old.active_session_token, { branch: "main", country: "LU" }), { code: "ERR_SCOPE" });
  const reform = belgianJuneReform();
  const future = save(political("BE", "1936-08-01", [{ kind: "edit_node", node: "government", name: "排期事项" }], "correction"));
  assert.match(runtime.previewGovernmentChange(host, future).blockers[0].message, /排期/);
  const blocked = save({ ...political("BE", reform.date, reform.effects, "enact"), case_id: "june" });
  assert.match(runtime.previewGovernmentChange(host, blocked).blockers[0].message, /批准/);

  apply(political("BE", "1936-06-12", [{ kind: "open_case", id: "june", title: "内阁改组",
    office: "premier", person: "van-zeeland", procedure: "cabinet-formation", effects: reform.effects }]));
  apply(political("BE", "1936-06-13", [
    { kind: "record_step", case_id: "june", step: "appointment", mode: "vote",
      votes: [{ office: "sovereign", person: "leopold", choice: "yes" }] },
    { kind: "record_step", case_id: "june", step: "countersign", mode: "vote",
      votes: [{ office: "premier", person: "van-zeeland", choice: "yes" }] },
  ]));
  const plan = runtime.prepareRound(host, "main", [financeSeat, premierSeat]);
  runtime.lockRoundBase(host, plan.round_id);
  publish(runtime, host);
  const oldRound = runtime.openIntake(host, plan.round_id, new Date(Date.now() + 60_000).toISOString());
  const oldItem = { ...oldRound, political_identity: runtime.getBriefing(old.active_session_token).political_identity,
    seat_id: financeSeat, submission_id: "before", submission_status: "abstained", items: [] };
  const oldDigest = runtime.submit(old.active_session_token, oldItem);
  const intent = { ...political("BE", reform.date, reform.effects, "enact"), case_id: "june", evidence: reform.evidence };
  const draft = save(intent);
  const diff = runtime.previewGovernmentChange(host, draft);
  assert.ok(diff.will_reopen_intake);
  assert.equal(diff.retained_submissions, 1);
  assert.ok(diff.delta.some(item => item.path === "appointment/finance-second-cabinet"));
  assert.ok(diff.recipients.includes(financeSeat));
  const copy = new CampaignRuntime(filename);
  let revised;
  try {
    const restored = copy.governmentDraft(host, draft);
    assert.deepEqual(restored.change, draft.change);
    revised = approve(draft, copy);
    assert.equal(copy.commitGovernmentChange(host, draft, diff.digest).node_hash, revised.node_hash);
  } finally { copy.close(); }
  assert.equal(revised.snapshot.tick, 1);
  assert.equal(revised.sim_date, reform.date);
  const previous = runtime.queryGovernment(host, { branch: "main", country: "BE", date: "1936-06-12" });
  assert.equal(previous.government.appointments["finance-opening"].until, undefined);
  const published = runtime.queryGovernment(host, { branch: "main", country: "BE" });
  assert.equal(published.government.appointments["finance-second-cabinet"].person, "de-man");
  assert.equal(published.government.appointments["premier-opening"].person, "van-zeeland");
  assert.throws(() => runtime.submit(old.active_session_token, oldItem), { code: "ERR_AUTHENTICATION" });
  assert.equal(runtime.ownSubmission(old.inbox_token, oldRound.round_id).content_hash, oldDigest);
  assert.ok(runtime.seatMessages(old.inbox_token).some(item => item.kind === "briefing"));
  assert.equal(runtime.seatMessages(ongoing.active_session_token).some(item => item.kind === "government"), false);
  const successor = runtime.bindSeat(host, "main", financeSeat, "de-man-human", "human");
  assert.deepEqual(runtime.seatMessages(successor.active_session_token), []);
  const appoint = runtime.deliveryDrafts(host, "main").find(item => item.kind === "handover" && item.seat_id === financeSeat && item.state === "draft");
  assert.equal(appoint.payload.government.government.people["de-man"].name, "亨德里克·德曼");
  publish(runtime, host, ["handover", "government"]);
  assert.ok(runtime.seatMessages(successor.active_session_token).some(item => item.kind === "handover"));
  assert.ok(runtime.seatMessages(ongoing.active_session_token).some(item => item.kind === "government"));
  runtime.forkBranch(host, "alternative", previous.node_hash);
  assert.equal(runtime.queryGovernment(host, { branch: "alternative", country: "BE" }).government.people["de-man"], undefined);
  const t2 = await settle(runtime, host);
  assert.equal(t2.sim_date, "1936-07-01");
  assert.equal(t2.snapshot.tick, 2);
  const replay = await runtime.replay(host, "main");
  assert.equal(replay[0].state_hash, root.state_hash);
  assert.equal(replay.at(-1).state_hash, t2.state_hash);
});

test("荷兰兼任者按职务提交，集体程序拒绝一个人重复签署", t => {
  const { runtime, host, apply, save } = setup(t);
  const opening = beneluxGovernment("NL");
  opening.operations.find(item => item.kind === "assign" && item.appointment.id === "defence-opening").appointment.until = "1936-03-03";
  apply(opening);
  const ids = ["government:NL/premier", "government:NL/defence"];
  const [chief, defence] = ids.map(id => runtime.bindSeat(host, "main", id, "colijn-human", "human"));
  const plan = runtime.prepareRound(host, "main", ids);
  runtime.lockRoundBase(host, plan.round_id);
  publish(runtime, host);
  const anchor = runtime.openIntake(host, plan.round_id, new Date(Date.now() + 60_000).toISOString());
  const a = runtime.getBriefing(chief.active_session_token).political_identity;
  const b = runtime.getBriefing(defence.active_session_token).political_identity;
  assert.equal(a.person, b.person);
  const chiefContext = runtime.seatContext(chief.active_session_token);
  const defenceContext = runtime.seatContext(defence.active_session_token);
  assert.equal(chiefContext.memory_owner_id, defenceContext.memory_owner_id);
  assert.notEqual(chiefContext.participant_id, defenceContext.participant_id);
  assert.doesNotThrow(() => runtime.submit(chief.active_session_token, { ...anchor, seat_id: ids[0],
    submission_id: "chief", submission_status: "abstained", items: [], political_identity: a }));
  assert.notEqual(a.office, b.office);
  const order = { ...anchor, seat_id: ids[1], submission_id: "holds", submission_status: "abstained", items: [] };
  assert.throws(() => runtime.submit(defence.active_session_token, { ...order, political_identity: a }), { code: "ERR_SCOPE" });
  assert.doesNotThrow(() => runtime.submit(defence.active_session_token, { ...order, political_identity: b }));
  const effects = [{ kind: "edit_node", node: "cabinet", name: "内阁议程调整" }];
  apply(political("NL", "1936-03-01", [{ kind: "open_case", id: "agenda", title: "议程", office: "premier",
    person: "colijn", procedure: "cabinet-agenda", effects }]));
  const bad = save(political("NL", "1936-03-01", [{ kind: "record_step", case_id: "agenda", step: "cabinet-vote", mode: "vote",
    votes: [a, b].map(({ office, person }) => ({ office, person, choice: "yes" })) }]));
  assert.match(runtime.previewGovernmentChange(host, bad).blockers[0].message, /不同任职者/);
  const expired = apply(political("NL", "1936-03-03", [{ kind: "edit_node", node: "cabinet", name: "内阁" }], "correction"));
  assert.equal(expired.snapshot.government.countries.NL.appointments["defence-opening"].until, "1936-03-03");
  assert.equal(runtime.queryGovernment(host, { branch: "main", country: "NL", date: "1936-03-02" }).effective_appointments.defence.person, "colijn");
  assert.equal(runtime.queryGovernment(host, { branch: "main", country: "NL" }).effective_appointments.defence, undefined);
  assert.throws(() => runtime.getBriefing(defence.active_session_token), { code: "ERR_AUTHENTICATION" });
  assert.equal(runtime.seatContext(chief.active_session_token).seat_id, ids[0]);
});

test("卢森堡二读必须满足等待期或两机关免除，并能走实际 MCP", async t => {
  const { runtime, host, apply } = setup(t);
  apply(beneluxGovernment("LU"));
  const effects = [{ kind: "edit_node", node: "government", name: "调整后的政府" }];
  const chair = { office: "chamber-delegate", person: "chamber-delegate", choice: "yes" };
  const council = { office: "council-delegate", person: "council-delegate", choice: "yes" };
  apply(political("LU", "1936-01-02", [
    { kind: "open_case", id: "bill", title: "法案", office: "premier", person: "bech", procedure: "ordinary-bill", effects },
    { kind: "record_step", case_id: "bill", step: "first-reading", mode: "vote", votes: [chair] },
  ]));
  const { server, close } = createRuntimeServer(runtime);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const gm = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:" + server.address().port), host, "government-test");
  await gm.connect();
  try {
    const saveThroughMcp = async (date, mode, votes) => gm.call("gm_record_procedure_step", {
      branch: "main", country: "LU", date, reason: "演练二读", evidence: source,
      step: { kind: "record_step", case_id: "bill", step: "second-reading", mode, votes },
    });
    const preview = draft => gm.call("gm_preview_government_change", { draft_id: draft.draft_id, version: draft.version });
    const waiting = await preview(await saveThroughMcp("1936-02-01", "vote", [chair]));
    assert.match(waiting.blockers[0].message, /1936-04-02/);
    const lacking = await preview(await saveThroughMcp("1936-02-01", "waive", [chair]));
    assert.match(lacking.blockers[0].message, /尚欠/);
    const draft = await saveThroughMcp("1936-02-01", "waive", [chair, council]);
    const ticket = await preview(draft);
    assert.equal(ticket.blockers.length, 0);
    await gm.call("gm_commit_government_change", { draft_id: draft.draft_id, version: draft.version, digest: ticket.digest });
    const result = await gm.call("gm_query_political_case", { branch: "main", country: "LU", case_id: "bill" });
    assert.equal(politicalCaseStatus(result, "1936-02-01"), "passed");
    assert.equal(result.records[1].outcome, "waived");
    const applied = apply({ ...political("LU", "1936-02-01", effects, "enact"), case_id: "bill" });
    assert.equal(applied.snapshot.government.countries.LU.nodes.government.name, "调整后的政府");
  } finally {
    await gm.close();
    await close();
  }
});

test("预算授权必须基于有效程序，并可由下一任合法执行", async t => {
  const opening = newWorld();
  opening.market_zones.BE = zone("BE");
  opening.nodes.BE = node("BE", "BE");
  opening.actors["BE-state"] = actor("BE-state", "BE", { cash: 100 });
  opening.actors["BE-recipient"] = actor("BE-recipient", "BE");
  const { runtime, host, save, apply } = setup(t, opening);
  apply(beneluxGovernment("BE", "1936-01-01", opening));
  const finance = "government:BE/finance";
  const original = runtime.bindSeat(host, "main", finance, "gerard", "human");
  const grant = mandate("supply-budget", "BE-state", "transfer_money", "BE-state", { principal_id: "BE-state", starts_at_tick: 1 });
  const command = { cmd_id: "appropriation", source_ruling_id: "budget", source_type: "seat_item",
    op_type: "TransferMoney", apply_phase: "pre_stage1", quantity_policy: "strict",
    authority_claim: { seat_id: finance, operator_id: "gerard", actor_id: "BE-state", principal_id: "BE-state",
      mandate_id: grant.id, target_id: "BE-state", effective_tick: 1 }, payload: { recipient: "BE-recipient", qty: 10 } };
  const context = (operator, mandate_ids) => ({ seats: { [finance]: { operator_id: operator, actor_ids: ["BE-state"], mandate_ids } } });
  const world = () => ({ ...runtime.worldView(host, "main").snapshot, tick: 1 });
  assert.throws(() => CommandGate.validate(world(), command, context("gerard", [grant.id])), /权源/);
  const effects = [{ kind: "issue_mandate", office: "finance", mandate: grant }];
  const correction = save(political("BE", "1936-01-15", effects, "correction"));
  assert.match(runtime.previewGovernmentChange(host, correction).blockers[0].message, /各自的依据/);
  const approval = (id, step, office, person, choice = "yes") => ({ kind: "record_step", case_id: id, step, mode: "vote",
    votes: [{ office, person, choice }] });
  const open = (id, proposed) => ({ kind: "open_case", id, title: "预算及授权", office: "premier",
    person: "van-zeeland", procedure: "cabinet-formation", effects: proposed });
  const date = "1936-01-15";
  apply(political("BE", date, [open("rejected", effects), approval("rejected", "appointment", "sovereign", "leopold", "no")]));
  const denied = save({ ...political("BE", date, effects, "enact"), case_id: "rejected" });
  assert.match(runtime.previewGovernmentChange(host, denied).blockers[0].message, /批准/);
  const bare = save(political("BE", date, [open("missing", effects), { ...approval("missing", "appointment", "sovereign", "leopold"), votes: [] }]));
  assert.match(runtime.previewGovernmentChange(host, bare).blockers[0].message, /法定人数/);
  assert.equal(runtime.queryGovernment(host, { branch: "main", country: "BE" }).government.cases.missing, undefined);
  apply(political("BE", date, [open("budget", effects), approval("budget", "appointment", "sovereign", "leopold"),
    approval("budget", "countersign", "premier", "van-zeeland")]));
  const issued = apply({ ...political("BE", date, effects, "enact"), case_id: "budget" });
  assert.equal(issued.snapshot.government.countries.BE.mandate_sources[grant.id].case_id, "budget");
  assert.doesNotThrow(() => CommandGate.validate(world(), command, context("gerard", [grant.id])));
  const reform = belgianJuneReform("1936-02-01");
  apply(political("BE", reform.date, [open("handover", reform.effects), approval("handover", "appointment", "sovereign", "leopold"),
    approval("handover", "countersign", "premier", "van-zeeland")]));
  const next = apply({ ...political("BE", reform.date, reform.effects, "enact"), case_id: "handover" });
  assert.equal(next.snapshot.government.countries.BE.mandate_sources[grant.id].case_id, "budget");
  assert.throws(() => runtime.seatContext(original.active_session_token), { code: "ERR_AUTHENTICATION" });
  const successor = runtime.bindSeat(host, "main", finance, "de-man", "human");
  const plan = runtime.prepareRound(host, "main", [finance]);
  runtime.lockRoundBase(host, plan.round_id);
  publish(runtime, host);
  assert.ok(runtime.getBriefing(successor.active_session_token).views.mandates.some(item => item.id === grant.id));
  assert.throws(() => CommandGate.validate(world(), command, context("de-man", [grant.id])), /操作者/);
  assert.doesNotThrow(() => CommandGate.validate(world(), {
    ...command, authority_claim: { ...command.authority_claim, operator_id: "de-man" },
  }, context("de-man", [grant.id])));
});

test("撤并必须注明承继；基点、旧批准及两连接发布保持一致", async t => {
  const { runtime, host, filename, save, approve, apply } = setup(t);
  apply(beneluxGovernment("BE"));
  const correction = operations => political("BE", "1936-02-01", operations, "correction");
  const target = { kind: "put_node", node: { id: "executive", kind: "institution", name: "执行机关", parent: null,
    lawful: true, operational: true, evidence: source } };
  const invalid = save(correction([target, { kind: "retire_node", node: "government", replacements: ["executive"], dispositions: {} }]));
  assert.match(runtime.previewGovernmentChange(host, invalid).blockers[0].path, /node\//);
  const gov = runtime.queryGovernment(host, { branch: "main", country: "BE" }).government;
  const dispositions = Object.fromEntries(Object.values(gov.nodes)
    .flatMap(item => [ ...(item.parent === "government" ? [["node/" + item.id, "executive"]] : []),
      ...(item.access?.visible_node_ids.includes("government") ? [["access/" + item.id, "executive"]] : []) ]));
  const draft = save(correction([target, { kind: "retire_node", node: "government", replacements: ["executive"], dispositions }]));
  const old = runtime.previewGovernmentChange(host, draft);
  const competing = save(correction([{ kind: "edit_node", node: "government", name: "有冲突的更名" }]));
  const other = new CampaignRuntime(filename);
  try {
    const pending = other.previewGovernmentChange(host, competing);
    const next = runtime.commitGovernmentChange(host, draft, old.digest);
    assert.throws(() => other.commitGovernmentChange(host, competing, pending.digest), { code: "ERR_STALE_DRAFT" });
    assert.equal(other.commitGovernmentChange(host, draft, old.digest).node_hash, next.node_hash);
    const latest = other.queryGovernment(host, { branch: "main", country: "BE" }).government;
    assert.equal(latest.nodes.government.name, gov.nodes.government.name);
    assert.equal(latest.nodes.government.retired, "1936-02-01");
    assert.equal(latest.nodes.premier.parent, "executive");
    assert.equal(latest.successions[0].dispositions["node/premier"], "executive");
    assert.ok(runtime.chronicle(host, next.node_hash).government_change);
    const restored = runtime.undoTurn(host, "main");
    assert.equal(restored.node_hash, old.node_hash);
    assert.throws(() => other.commitGovernmentChange(host, competing, pending.digest), { code: "ERR_STALE_DRAFT" });
    const updated = other.saveGovernmentDraft(host, { branch: "main" }, competing.change, competing);
    assert.equal(updated.version, 2);
    assert.equal(other.governmentDraft(host, competing).state, "superseded");
    assert.equal(other.cancelGovernmentDraft(host, updated).state, "cancelled");
    assert.ok(other.previewGovernmentChange(host, updated).blockers.length);
    const alternative = save(correction([{ kind: "edit_node", node: "government", name: "政府记录复核" }]));
    assert.equal(approve(alternative).snapshot.government.countries.BE.nodes.government.name, "政府记录复核");
  } finally { other.close(); }
  const replay = await runtime.replay(host, "main");
  assert.equal(replay.length, 3);
});

test("提案或签署受事项辖区约束", t => {
  const { runtime, host, apply, save } = setup(t);
  apply(beneluxGovernment("BE"));
  const gov = runtime.queryGovernment(host, { branch: "main", country: "BE" }).government;
  const constitution = "1936-02-01";
  apply(political("BE", constitution, [
    { kind: "put_power", power: { ...gov.powers["premier-proposals"], jurisdiction: ["district-a"] } },
    { kind: "put_power", power: { ...gov.powers["sovereign-appointment"], jurisdiction: ["district-b"] } },
  ], "correction"));
  const proposal = jurisdiction => ({ kind: "open_case", id: "local", title: "地方事项",
    office: "premier", person: "van-zeeland", procedure: "cabinet-formation", jurisdiction,
    effects: [{ kind: "edit_node", node: "finance", name: "财政职务" }] });
  for (const scope of [[], ["district-b"], ["district-a", "district-b"]]) {
    const borrowed = save(political("BE", constitution, [proposal(scope)]));
    assert.match(runtime.previewGovernmentChange(host, borrowed).blockers[0].message, /管辖范围/);
  }
  apply(political("BE", constitution, [proposal(["district-a"])]));
  const signature = save(political("BE", constitution, [{ kind: "record_step", case_id: "local", step: "appointment", mode: "vote",
    votes: [{ office: "sovereign", person: "leopold", choice: "yes" }] }]));
  assert.match(runtime.previewGovernmentChange(host, signature).blockers[0].message, /合资格范围/);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { newWorld, simulateTurn } from "@worldsim/core";
import { actor, mandate, node, zone } from "../../core/test/fixtures.mjs";
import { openReviewedFixture, publishFixtureDrafts } from "../../../scenarios/reviewed-fixture.mjs";
import { loadProjectSkills, attachGmSkills } from "../dist/decision-agents.js";
import { CampaignRuntime, suggestDecisionIntent } from "@worldsim/runtime";
import { validateBundle } from "../../runtime/dist/adjudication.js";
import { defaultOpening } from "../../../scenarios/default/scenario.mjs";
import { adjudicateFrozenRound } from "../dist/gm-translator.js";

const suSeat = "government:SU/SU/premier";
const suOrders = [
  { item_id: "nomination", intent:{kind:"case",basis:"原单声明"}, raw_order: "请将财政继任提名提交党内讨论。" },
  { item_id: "vacancies", intent:{kind:"report",basis:"原单声明"}, raw_order: "要求国防机关报送干部缺额与任职资料。" },
  { item_id: "rate-policy", structured:{op_type:"SetPolicyRate",target_id:"SU",mandate_id:"econ/SU/policy_rate",payload:{policy_rate:0.005}}, raw_order: "将 SU 央行月政策利率调整至 policy_rate=0.005 以稳定信贷与物价" },
];

function offlineTranslator(translations, inspect) {
  return {
    baseUrl: "https://fixture.invalid", apiKey: "fixture", model: "fixture", stream: false,
    fetchImpl: async (_url, init) => {
      inspect?.(JSON.parse(init.body).messages);
      return Response.json({ id: "translation", choices: [{ message: { content: JSON.stringify({ translations }) } }] });
    },
  };
}

function freezeSuOrders(t, strict = false, items = suOrders) {
  const { settings, world, date } = defaultOpening();
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({ ...settings, months_per_turn: 1 }, world, date);
  const operator = "agent/su";
  const token = runtime.bindSeat(host, "main", suSeat, operator, "ai_agent").active_session_token;
  if (strict) runtime.configureAdjudication(host, {
    branch: "main", confirmed: true, gm_mode: "human", skills: loadProjectSkills(),
    participants: [{ seat_id: suSeat, goal: "依法办理" }],
  });
  const { turn, base_node_hash, round_id } = openReviewedFixture(runtime, host, "main", "2099-01-01T00:00:00.000Z", [suSeat]);
  const { political_identity } = runtime.getBriefing(token);
  const hash = runtime.submit(token, {
    branch: "main", turn, base_node_hash, round_id, political_identity, submission_id: "su-1",
    seat_id: suSeat, submission_status: "submitted", items,
  });
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  assert.equal(input.submissions[0].content_hash, hash);
  return { runtime, host, token, fixture: { input, world, seatOperators: { [suSeat]: operator }, bundleId: "su-test" } };
}

test("苏联原单旧版对照保留两项暂缓、离线模型的两项空批准及唯一利率命令", async t => {
  const { fixture } = freezeSuOrders(t);
  const { input } = fixture;
  const deterministic = await adjudicateFrozenRound({ ...fixture, mode: "deterministic" });
  assert.deepEqual(deterministic.bundle.rulings.map(r => r.outcome), ["deferred", "deferred", "approved"]);
  assert.deepEqual(deterministic.unmapped.map(r => r.raw_order), suOrders.slice(0, 2).map(o => o.raw_order));
  const llm = offlineTranslator(suOrders.slice(0, 2).map(({ item_id }) => ({
    item_id, mapped: true, outcome: "approved", authority_basis: "无需引擎命令",
  })), messages => assert.deepEqual(JSON.parse(messages.at(-1).content).items, suOrders.slice(0, 2)));
  const hybrid = await adjudicateFrozenRound({ ...fixture, mode: "hybrid", llm });
  assert.deepEqual(hybrid.bundle.rulings.map(r => r.outcome), ["approved", "approved", "approved"]);
  assert.deepEqual(hybrid.unmapped, []);
  for (const { bundle } of [deterministic, hybrid]) {
    assert.deepEqual(bundle.commands.map(c => c.op_type), ["SetPolicyRate"]);
    assert.equal(bundle.commands[0].payload.policy_rate, 0.005);
    assert.deepEqual(bundle.rulings.map(r => r.command_ids), [[], [], [bundle.commands[0].cmd_id]]);
    assert.deepEqual(bundle.rulings.map(r => r.source_ref), suOrders.map(o => o.item_id));
    assert.deepEqual(bundle.rulings.map(r => r.evidence), suOrders.map(o => o.raw_order));
    const [guide] = loadProjectSkills(["gm-turn-adjudication"]);
    assert.deepEqual(bundle.loaded_skills,bundle === hybrid.bundle ? [guide.name+"@"+guide.version] : []);
    assert.equal(bundle.skill_uses, undefined);
    validateBundle(bundle, input.submissions, input.briefings, input.offers, new Set());
  }
  const strict = await adjudicateFrozenRound({ ...fixture, mode: "hybrid", llm, politicalAdjudication: true });
  assert.deepEqual(strict.bundle.loaded_skills, []);
  assert.deepEqual(strict.bundle.rulings.map(r => r.intent.kind), ["case", "report", "execute"]);
  assert.deepEqual(strict.unmapped.map(r => r.item_id), ["nomination", "vacancies"]);
  assert.ok(strict.unmapped.every(r => /空批准/u.test(r.reason)));
  assert.deepEqual(strict.bundle.commands, hybrid.bundle.commands);
  assert.deepEqual(input.submissions[0].decision.items, suOrders);
});

function scopedFixture(items) {
  const world = newWorld();
  world.market_zones.SU = zone("SU");
  world.nodes.SU = node("SU", "SU");
  world.actors.treasury = actor("treasury", "SU", { cash: 20 });
  world.actors.city = actor("city", "SU");
  world.mandates.pay = mandate("pay", "treasury", "transfer_money", "treasury");
  world.mandates.rate = mandate("rate", "SU", "set_policy_rate", "treasury");
  const input = {
    anchor: { turn: 1, branch: "main", base_node_hash: "base", round_id: "round" }, offers: [],
    submissions: [{ content_hash: "frozen", decision: { seat_id: suSeat, items } }],
    briefings: [{ seat_id: suSeat, sim_date: "1936-01-01", intel: [], views: { mandates: [{ id: "pay" }, { id: "rate" }] } }],
  };
  return { world, input, seatOperators: { [suSeat]: "agent" }, bundleId: "test", politicalAdjudication: true };
}

test("政治审签保留否决、维持现状和未满足的前提，冲突建议不改写原单或产生反向执行", async () => {
  const fixture = scopedFixture([
    { item_id: "no", intent:{kind:"stance",basis:"原单声明"}, raw_order: "否决将利率提高到 policy_rate=0.05 的提案" },
    { item_id: "hold", intent:{kind:"maintain",basis:"原单声明"}, raw_order: "维持现行政策利率 policy_rate=0.005 不变" },
    { item_id: "conditional", intent:{kind:"execute",basis:"原单声明"}, raw_order: "条件成立时调整利率 policy_rate=0.002", conditional: {
      trigger_basis: "formal_response", condition_target: "pact/accepted", eval_point: "on_freeze", default_if_unresolved: "hold",
    } },
    { item_id: "pay", raw_order: "向地方拨款 10", intent: { kind: "execute", basis: "拨款 10" } },
    { item_id: "pact", raw_order: "倡议与主要贸易伙伴建立 SU 外汇平准互换机制" },
  ]);
  const original = structuredClone(fixture.input);
  const llm = offlineTranslator([
    { item_id: "pay", mapped: true, outcome: "approved", intent: { kind: "maintain", basis: "误读为维持现状" } },
    { item_id: "pact", mapped: false, outcome: "deferred", unmapped_reason: "等候跨国协商" },
  ]);
  const { bundle, unmapped } = await adjudicateFrozenRound({ ...fixture, mode: "hybrid", llm });
  assert.deepEqual(fixture.input, original);
  assert.deepEqual(bundle.commands, []);
  assert.deepEqual(bundle.rulings.map(r => r.outcome), ["approved", "approved", "deferred", "deferred", "deferred"]);
  assert.deepEqual(bundle.rulings.map(r => r.intent.kind), ["stance", "maintain", "execute", "execute", "unclear"]);
  assert.equal(bundle.rulings[2].condition_resolution.chosen_branch, "hold");
  assert.equal(bundle.rulings[3].intent.basis, "拨款 10");
  assert.match(bundle.rulings[3].intent.ambiguity, /转译建议 maintain/u);
  assert.equal(bundle.rulings[4].authority_basis, "等候跨国协商");
  assert.deepEqual(unmapped.map(r => r.item_id), ["pay", "pact"]);

  const attempted = await adjudicateFrozenRound({ ...fixture, mode: "llm", llm: offlineTranslator([{
    item_id: "no", mapped: true, outcome: "approved",
    command: { op_type: "SetPolicyRate", mandate_id: "rate", payload: { policy_rate: 0.05 } },
  }]) });
  assert.deepEqual(attempted.bundle.commands, []);
  assert.match(attempted.bundle.rulings[0].intent.ambiguity, /与原单意图或裁定不符/u);
});

test("申请 10、限批 5 时保留上限、单位与证据，实付 5。缺上限、单位、证据或命令超量须复核", async () => {
  const fixture = scopedFixture([{ item_id: "pay", raw_order: "向地方拨款 10" }]);
  const translation = {
    item_id: "pay", intent:{kind:"execute",basis:"向地方拨款 10"}, mapped: true, outcome: "approved_capped", requested_qty: 10, quantity_cap: 5, quantity_unit: "b",
    evidence: "只能拨 5", command: { op_type: "TransferMoney", mandate_id: "pay", payload: { recipient: "city", qty: 5 } },
  };
  const translate = override => adjudicateFrozenRound({ ...fixture, mode: "llm", llm: offlineTranslator([{ ...translation, ...override }]) });
  const { bundle } = await translate({});
  const { outcome, quantity_cap, quantity_unit, requested_qty, evidence } = bundle.rulings[0];
  assert.deepEqual({ outcome, quantity_cap, quantity_unit, requested_qty, evidence }, {
    outcome: "approved_capped", requested_qty: 10, quantity_cap: 5, quantity_unit: "b", evidence: "只能拨 5",
  });
  const sim = await simulateTurn(fixture.world, { commands: bundle.commands, authority: { seats: {
    [suSeat]: { operator_id: "agent", actor_ids: ["treasury"], mandate_ids: ["pay"] },
  } } });
  assert.equal(sim.receipts[0].applied_qty, 5);
  assert.equal(sim.snapshot.actors.city.cash, 5);
  assert.equal(sim.snapshot.actors.treasury.cash, 15);
  for (const override of [{ quantity_cap: undefined }, { quantity_unit: undefined }, { evidence: undefined },
    { requested_qty: 4 }, { quantity_cap: 3 }, { command: undefined, commands: [translation.command, translation.command] }]) {
    const result = await translate(override);
    assert.equal(result.bundle.rulings[0].outcome, "deferred");
    assert.deepEqual(result.bundle.commands, []);
    assert.match(result.unmapped[0].reason, /限批/u);
  }
});

test("仅归档初裁实际使用的项目规程，未确认、冒用旧版本、同版换文或误用最终复核均拦截", () => {
  const skills = loadProjectSkills();
  assert.equal(skills.length, 5);
  assert.throws(() => loadProjectSkills(["../outside"]), /未知项目规程/u);
  for (const skill of skills) {
    const file = readFileSync(new URL("../../../skills/" + skill.name + "/SKILL.md", import.meta.url), "utf8");
    assert.equal(skill.content, file);
    assert.equal(skill.content_hash, "sha256:" + createHash("sha256").update(file).digest("hex"));
    assert.ok(file.includes("  version: " + skill.version));
  }
  const uses = skills.filter(s => ["gm-turn-adjudication", "gm-politics-diplomacy"].includes(s.name))
    .map(({ content: _, ...meta }) => ({ ...meta, stage: "initial", actor_id: "host", method: "checklist",
      reference: "review-1", input_hash: "sha256:" + "1".repeat(64) }));
  const previous = { loaded_skills: ["gm-turn-adjudication@0.3.0"], gm_mode: "hybrid" };
  const signed = attachGmSkills(previous, uses, "human");
  assert.deepEqual(signed.loaded_skills, uses.map(s => s.name + "@" + s.version));
  assert.equal(signed.gm_mode, "human");
  assert.deepEqual(signed.skill_uses, uses);
  assert.deepEqual(previous, { loaded_skills: ["gm-turn-adjudication@0.3.0"], gm_mode: "hybrid" });
  assert.throws(() => attachGmSkills(previous, [], "human"), /缺少总主持/u);
  const edited = skills.find(skill => skill.name === "gm-turn-adjudication").content + "\n同版改文";
  const changedHash = "sha256:" + createHash("sha256").update(edited).digest("hex");
  for (const change of [{ version: "0.3.0" }, { content_hash: changedHash }, { reference: "" }, { stage: "final" }]) {
    assert.throws(() => attachGmSkills(previous, [{ ...uses[0], ...change }], "human"), /初裁规程/u);
  }
});

test("政治审签阻止苏联两项空批准，补入拒绝理由和实发补报通知后仅执行原利率命令", async t => {
  const { runtime, host, fixture, token } = freezeSuOrders(t, true);
  const branch = "main";
  const llm = offlineTranslator(suOrders.slice(0, 2).map(({ item_id }) => ({ item_id, mapped: true, outcome: "approved" })));
  const translated = await adjudicateFrozenRound({ ...fixture, mode: "hybrid", llm, politicalAdjudication: true });
  const checklist = stage => runtime.prepareChecklist(host, { branch, stage, actor_id: "reviewer",
    skills: ["gm-turn-adjudication", "gm-politics-diplomacy", "gm-economy-audit"] });
  const trial = async bundle => {
    const initial = runtime.confirmChecklist(host, { branch, checklist_digest: checklist("initial").checklist_digest, reference: bundle.bundle_id });
    const preview = await runtime.previewTurn(host, attachGmSkills(bundle, initial.skill_uses, "human"));
    assert.equal(preview.kind, "valid", preview.message);
    return preview;
  };
  const review = (preview, decision) => runtime.reviewTurn(host, {
    branch, review_digest: preview.review_digest, decision, reason: "核对原单逐项处置",
    reference: "fixture-" + decision, checklist_digest: checklist("final").checklist_digest,
  });
  const blocked = await trial(translated.bundle);
  for (const { item_id } of suOrders.slice(0, 2)) assert.ok(blocked.issues.some(issue => issue.includes(item_id)));
  assert.throws(() => review(blocked, "approve"), { code: "ERR_WORKFLOW" });
  assert.throws(() => runtime.commitTurn(host, branch, blocked.bundle_digest));
  review(blocked, "return");
  const { cases } = runtime.adjudicationStatus(host, branch);
  const route = (itemId, choice) => {
    const { case_id, version } = cases.find(c => c.sources.some(s => s.item_id === itemId));
    return runtime.routeCase(host, { branch, case_id, version, ...choice });
  };
  const rejected = route("nomination", { action: "reject", reason: "本席未获党内提名委托" });
  const report = route("vacancies", { action: "refer", assignee: suSeat, reason: "向国防机关转询缺额", revisit: "下次简报前" });
  publishFixtureDrafts(runtime, host, branch, draft => draft.draft_id === report.draft_id);
  const reference = row => ({ case_id: row.case_id, version: row.version, source_id: row.sources[0].source_id });
  const [one, two, rate] = translated.bundle.rulings;
  const fixed = await trial({ ...translated.bundle, bundle_id: "su-revised", rulings: [
    { ...one, outcome: "rejected_unauthorized", authority_basis: rejected.reason, disposition: reference(rejected) },
    { ...two, authority_basis: report.reason, disposition: reference(report) }, rate,
  ] });
  assert.deepEqual(fixed.issues, []);
  assert.deepEqual(fixed.preview.receipts.map(r => r.cmd_id), rate.command_ids);
  assert.equal(rate.command_ids.length, 1);
  review(fixed, "approve");
  assert.equal(runtime.commitTurn(host, branch, fixed.bundle_digest).snapshot.tick, 1);
  runtime.openActivityRound(host, branch, { deadline: "2099-01-01T00:00:00.000Z" });
  const { pending_cases } = runtime.seatActivityStatus(token, branch).briefing;
  assert.deepEqual(pending_cases.map(task => task.case_id), [report.case_id]);
  assert.equal(pending_cases[0].version, report.version);
  assert.equal(pending_cases[0].revisit, report.revisit);
  assert.equal(runtime.seatMessage(token, pending_cases[0].message_id).draft_id, report.draft_id);
  runtime.closeActivityRound(host, branch);
  openReviewedFixture(runtime, host, branch, "2099-01-01T00:00:00.000Z", [suSeat]);
  const briefing = runtime.getBriefing(token);
  assert.deepEqual(briefing.pending_cases, pending_cases);
  assert.deepEqual(briefing.political_identity, fixture.input.submissions[0].decision.political_identity);
});

import { funded, statement, reserve } from "../../core/test/support-fixture.mjs";
test("出资审签按原委托限批，旧版本与越权发布失效，交接只续办原账户", async t => {
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const world = funded();
  const branch = "main", seat_id = "delegate";
  const host = runtime.initialize({ spectators_enabled: false, months_per_turn: 1, economy_rules_version: "dynamic-market-v2",
    seats: [{ seat_id, tier: 2, actor_ids: ["firm"], mandate_ids: ["position","fund"] }],
    scopes: [{ seat_id, scope_id: "local", owned_actor_ids: ["firm"], intel_channels: [], allowed_query_views: ["accounts","mandates"] }],
  }, world, "1936-01-01");
  const bind = name => runtime.bindSeat(host, branch, seat_id, name, "human").active_session_token;
  const token = bind("representative");
  runtime.configureAdjudication(host, { branch, confirmed: true, gm_mode: "human", skills: loadProjectSkills(),
    participants: [{ seat_id, goal: "核对资金" }] });
  const begin = () => openReviewedFixture(runtime, host, branch, "2099-01-01T00:00:00.000Z");
  const anchor = begin();
  const items = [statement(), reserve()].map(c => ({ item_id: c.cmd_id, raw_order: "登记本企业决定 " + c.cmd_id,
    structured: { op_type: c.op_type, target_id: "firm", mandate_id: c.authority_claim.mandate_id, payload: c.payload } }));
  const preflight = command => runtime.preflightDecision(token, anchor.base_node_hash, command);
  assert.equal(preflight(items[1].structured).status, "ready_for_review");
  assert.equal(preflight({ ...items[1].structured, payload: { ...items[1].structured.payload, recipient: "other" } }).status, "invalid_fields");
  assert.equal(preflight({ ...items[1].structured, mandate_id: "position" }).status, "unpermitted_action");
  runtime.submit(token, { ...anchor, seat_id, submission_id: "funding", submission_status: "submitted", items });
  runtime.freeze(host, branch);
  const input = runtime.adjudicationInput(host, branch);
  const { bundle } = await adjudicateFrozenRound({ input, world, seatOperators: { delegate: "representative" }, bundleId: "funding",
    mode: "deterministic", politicalAdjudication: true, rulesVersion: "dynamic-market-v2" });
  assert.deepEqual(bundle.commands.map(c => c.op_type), ["RecordSupport","ReserveCommitment"]);
  const checklist = stage => runtime.prepareChecklist(host, { branch, stage, actor_id: "reviewer",
    skills: ["gm-turn-adjudication", "gm-politics-diplomacy", "gm-economy-audit"] });
  const initial = runtime.confirmChecklist(host, { branch, checklist_digest: checklist("initial").checklist_digest, reference: bundle.bundle_id });
  const trial = async candidate => {
    return runtime.previewTurn(host, attachGmSkills(candidate, initial.skill_uses, "human"));
  };
  const review = (p, decision) => runtime.reviewTurn(host, { branch, review_digest: p.review_digest, decision,
    reason: "核对出资上限", reference: decision, checklist_digest: checklist("final").checklist_digest });
  const forged = structuredClone(bundle);
  forged.commands[1].payload.recipient = "other";
  assert.equal((await trial(forged)).kind, "validation");
  const first = await trial(bundle);
  assert.equal(first.kind, "valid", first.message);
  assert.equal(runtime.adjudicationStatus(host, branch).review.support.commitments[0].reserved, 100);
  review(first, "return");
  const amended = structuredClone(bundle);
  amended.bundle_id = "reduce";
  Object.assign(amended.rulings[1], { outcome: "approved_capped", requested_qty: 100, quantity_cap: 80, quantity_unit: "b" });
  amended.commands[1].payload.qty = 80;
  const next = await trial(amended);
  assert.equal(next.kind, "valid", next.message);
  assert.deepEqual(next.issues, []);
  assert.notEqual(first.review_digest, next.review_digest);
  assert.throws(() => review(first, "approve"), { code: "ERR_STALE_DRAFT" });
  assert.throws(() => runtime.commitTurn(token, branch, next.bundle_digest));
  assert.throws(() => runtime.commitTurn(host, branch, first.bundle_digest));
  assert.equal(runtime.worldView(host, branch).snapshot.actors.firm.earmarked, undefined);
  assert.equal(next.preview.receipts[1].requested_qty, 100);
  assert.equal(next.preview.receipts[1].approved_qty, 80);
  const report = runtime.adjudicationStatus(host, branch).review.support;
  assert.deepEqual(report.commitments.map(c => [c.requested,c.approved,c.reserved,c.paid]), [[100,80,80,0]]);
  assert.equal(report.pending[0].reason, "payment_pending");
  review(next, "approve");
  const committed = runtime.commitTurn(host, branch, next.bundle_digest);
  assert.equal(committed.snapshot.actors.firm.earmarked.cash, 80);
  assert.equal((await runtime.replay(host, branch)).at(-1).state_hash, committed.state_hash);
  publishFixtureDrafts(runtime, host, branch);
  const nextSeat = bind("successor");
  begin();
  const packet = runtime.getBriefing(nextSeat);
  assert.deepEqual(packet.support.positions.map(p => p.id), ["yes"]);
  assert.equal(packet.support.commitments[0].remaining, 80);
  assert.doesNotMatch(JSON.stringify(packet.support), /estimate|representative/);
});

test("人事试局中按原文确认维持月利率，保留席位另写的理由且不生成命令", async t => {
  const raw_order = "维持 SU 月度政策利率 0.003（约合年化 3.6%）不变，本回合不调整。";
  const order = { item_id: "hold", raw_order, intent: { kind: "maintain", target_id: "econ/SU/policy_rate",
    basis: "现行利率不变，人事交接待核" } };
  const { runtime, host, fixture } = freezeSuOrders(t, true, [order]);
  const { bundle } = await adjudicateFrozenRound({ ...fixture, mode: "hybrid", politicalAdjudication: true });
  assert.deepEqual(bundle.commands, []);
  assert.equal(bundle.rulings[0].outcome,"approved");
  assert.equal(bundle.rulings[0].intent.basis,raw_order);
  assert.deepEqual(fixture.input.submissions[0].decision.items[0],order);
  const { checklist_digest } = runtime.prepareChecklist(host, { branch:"main", stage:"initial",
    actor_id: "reviewer", skills: ["gm-turn-adjudication","gm-economy-audit"] });
  const { skill_uses } = runtime.confirmChecklist(host,{ branch:"main",checklist_digest,reference:"initial" });
  const result = await runtime.previewTurn(host,attachGmSkills(bundle,skill_uses,"human"));
  assert.equal(result.kind,"valid");
  assert.deepEqual(result.issues,[]);
  for (const text of ["将月政策利率上调到0.004", "维持 SU 月度政策利率 0.003 不变，并转账100元", "先提高利率后保持不动"]) {
    assert.equal(suggestDecisionIntent({...order,raw_order:text}).kind,"maintain");
  }
  assert.equal(suggestDecisionIntent({...order,structured:{op_type:"SetPolicyRate"}}).kind,"execute");
});

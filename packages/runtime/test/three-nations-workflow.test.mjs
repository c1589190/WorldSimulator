import { openReviewedFixture, publishFixtureDrafts } from "../../../scenarios/reviewed-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CampaignRuntime, resolveCondition } from "../dist/index.js";
import { makePilotBundle, pilotAuthority, preparePilot, seatOrder, seats } from "../../../scenarios/three-nations/workflow.mjs";
import { firstRoundBundle, submitFirstRoundExamples } from "../../../scenarios/three-nations/first-round.mjs";

const inf = "infantry_equipment";
const oreLine = "L-B3-A1-XRAIL";
const fuelLine = "L-C2-A3-XSEA";
const pass = "M-PASS-L-B3-A1-XRAIL";
const state = "ORG-A-STATE";
const steel = "ORG-A1-STEEL";

function item(item_id, raw_order, conditional) {
  return { item_id, raw_order, ...(conditional ? { conditional } : {}) };
}

function adjudicate(world, turn, operator, seat, id, mandate_id, op_type, apply_phase, payload, quantity_policy = "strict") {
  const { agent_id, principal_id, target_ref } = world.mandates[mandate_id];
  const source_ruling_id = "rule/" + id;
  return {
    cmd_id: "exec/" + id, source_ruling_id, source_type: "seat_item", op_type, apply_phase, payload, quantity_policy,
    authority_claim: { seat_id: seat, operator_id: operator, principal_id, actor_id: agent_id,
      mandate_id, target_id: target_ref, effective_tick: turn },
  };
}

function rule(command, intent, evidence) {
  return { ruling_id: command.source_ruling_id, source_type: "seat_item", source_ref: intent,
    source_seat_id: command.authority_claim.seat_id, outcome: "approved", authority_basis: command.authority_claim.mandate_id,
    evidence, command_ids: [command.cmd_id] };
}

function audited(preview) {
  assert.equal(preview.kind, "valid", JSON.stringify(preview.kind === "valid" ? null : preview));
  const { tick, ...residuals } = preview.preview.conservation;
  assert.equal(Object.keys(residuals).length, 11);
  assert.ok(Math.max(...Object.values(residuals)) < 1e-9);
}

test("三国 T4 四席剧本回放两季、人机契约交班、离线恢复与首轮分叉", async t => {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-four-seats-"));
  const dbPath = join(directory, "pilot.sqlite");
  const runtime = new CampaignRuntime(dbPath, () => new Date("2026-12-04T12:00:00Z"));
  t.after(() => { runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const setup = await preparePilot(runtime);
  const { host } = setup;
  const human = setup.seats;
  const t4 = runtime.worldView(host, "main");
  assert.equal(t4.snapshot.tick, 4);
  openReviewedFixture(runtime, host, "main", setup.deadline);
  const warBrief = runtime.getBriefing(human[seats.war]);
  const treasury = warBrief.views.accounts.find(entry => entry.id === state).value;
  assert.equal(warBrief.intel.find(entry => entry.channel_id === "ore-passage").as_of_turn, 3);
  assert.ok(warBrief.intel.find(entry => entry.channel_id === "fuel-band").value.upper > 0);
  assert.throws(() => runtime.queryView(human[seats.war], "accounts", "ORG-C2-OIL"), { code: "ERR_SCOPE" });

  submitFirstRoundExamples(runtime, human);
  runtime.freeze(host, "main");
  const first = runtime.adjudicationInput(host, "main");
  const financeFirst = await runtime.previewTurn(host, firstRoundBundle(t4.snapshot, first, seats.finance), { demographics: true });
  audited(financeFirst);
  const financeResults = Object.fromEntries(financeFirst.preview.receipts.map(receipt => [receipt.cmd_id, receipt]));
  assert.equal(financeResults["exec/stock-war"].applied_qty, 9);
  assert.equal(financeResults["exec/stock-finance"].applied_qty, 16);
  assert.equal(financeResults["exec/cash-war"].status, "partially_applied");
  assert.equal(financeResults["exec/convert"].status, "applied");
  const pre5 = await runtime.previewTurn(host, firstRoundBundle(t4.snapshot, first, seats.war), { demographics: true });
  audited(pre5);
  assert.equal(runtime.worldView(host, "main").node_hash, t4.node_hash);
  assert.notEqual(financeFirst.bundle_digest, pre5.bundle_digest);
  const results = Object.fromEntries(pre5.preview.receipts.map(receipt => [receipt.cmd_id, receipt]));
  assert.equal(results["exec/cash-finance"].status, "partially_applied");
  assert.ok(Math.abs(results["exec/cash-war"].applied_qty + results["exec/cash-finance"].applied_qty - treasury.cash) < 1e-9);
  assert.equal(results["exec/stock-finance"].applied_qty, 9);
  assert.equal(results["exec/convert"].status, "applied");
  assert.ok(pre5.preview.journal.some(entry => entry.category === "capital_spending" && entry.qty === 40));
  const t5 = runtime.commitTurn(host, "main", pre5.bundle_digest);
  assert.equal(t5.snapshot.mandates[pass].active, false);
  assert.ok(t5.snapshot.transport_links[oreLine].in_transit.some(batch => batch.consignee_id === steel && batch.qty === 22));
  assert.ok(t5.snapshot.transport_links[fuelLine].in_transit.some(batch => batch.qty === 12));
  assert.equal(t5.snapshot.units["U-A4-MECH"].last_outputs[inf] ?? 0, 0);

  const agents = Object.fromEntries(Object.keys(human).map(id => [id,
    runtime.bindSeat(host, "main", id, "agent/" + id, "ai_agent").active_session_token]));
  const turn6 = openReviewedFixture(runtime, host, "main", setup.deadline);
  assert.throws(() => runtime.submit(human[seats.war], seatOrder(turn6, seats.war)), { code: "ERR_AUTHENTICATION" });
  const aiPacket = runtime.getBriefing(agents[seats.war]);
  assert.ok(runtime.history(agents[seats.war]).some(old => old.briefing_id === warBrief.briefing_id));
  assert.equal(aiPacket.intel.find(entry => entry.channel_id === "ore-passage").value, true);
  assert.equal(aiPacket.intel.find(entry => entry.channel_id === "ore-passage").as_of_turn, 4);
  const condition = { trigger_basis: "known_intel", condition_target: "ore-passage/closed",
    eval_point: "pre_stage1", default_if_unresolved: "hold_existing_plan" };
  const aiIntents = {
    [seats.war]: [item("replan", "确知铁路撤权后再调整钢厂计划", condition)],
    [seats.finance]: [item("credit", "为 A1 钢厂续拨 5 元")],
    [seats.railway]: [item("leave-closed", "维持关闭，观察在途铁矿")],
    [seats.exporter]: [item("followup", "向 A3 发运 5 吨燃油")],
  };
  for (const [id, token] of Object.entries(agents)) runtime.submit(token, seatOrder(turn6, id, aiIntents[id]));
  runtime.freeze(host, "main");
  const second = runtime.adjudicationInput(host, "main");
  const nextCommands = [
    adjudicate(t5.snapshot, turn6.turn, "agent/" + seats.finance, seats.finance, "credit", pilotAuthority.cash,
      "TransferMoney", "pre_stage1", { recipient: steel, qty: 5 }, "best_effort"),
    adjudicate(t5.snapshot, turn6.turn, "agent/" + seats.exporter, seats.exporter, "followup", pilotAuthority.fuel,
      "TransferInventory", "stage4_logistics", { recipient: "ORG-A3-MINE", good: "fuel", qty: 5 }),
  ];
  const resolutions = [
    { ruling_id: "defer/replan", source_type: "seat_item", source_ref: "replan", outcome: "deferred", command_ids: [],
      authority_basis: "实发简报", evidence: "通报延迟一季",
      condition_resolution: resolveCondition(condition, seats.war, aiPacket, second.offers, nextCommands) },
    { ruling_id: "hold/rail", source_type: "seat_item", source_ref: "leave-closed", outcome: "approved",
      command_ids: [], authority_basis: pilotAuthority.revoke, evidence: "维持现有关闭状态" },
    ...nextCommands.map(command => rule(command, command.cmd_id.slice(5), "新一轮已冻结申请")),
  ];
  assert.equal(resolutions[0].condition_resolution.chosen_branch, "hold_existing_plan");
  const pre6 = await runtime.previewTurn(host, makePilotBundle(second, "play/T6", resolutions, nextCommands, "llm"), { demographics: true });
  audited(pre6);
  const t6 = runtime.commitTurn(host, "main", pre6.bundle_digest);
  assert.ok(t6.snapshot.transport_links[oreLine].in_transit.some(batch => batch.status === "stranded" && batch.qty === 22));
  assert.ok(pre6.preview.logistics.arrivals.some(batch => batch.qty === 12 && batch.good_id === "fuel"));
  const t7 = openReviewedFixture(runtime, host, "main", setup.deadline);
  assert.equal(t7.turn, 7);
  assert.equal(runtime.getBriefing(agents[seats.war]).intel.find(entry => entry.channel_id === "ore-passage").value, false);

  const report = runtime.saveNarrative(host, t6.node_hash, "## 本席结算\n继续核对在途批次", seats.war);
  publishFixtureDrafts(runtime, host, "main");
  const resumed = new CampaignRuntime(dbPath);
  try {
    assert.deepEqual(resumed.worldView(host, "main"), t6);
    assert.deepEqual(resumed.readNarrative(agents[seats.war], t6.node_hash, report.version), report);
    assert.deepEqual(resumed.readNarrative(agents[seats.war], t6.node_hash, report.version), report);
    assert.equal((await resumed.replay(host, "main")).at(-1).state_hash, t6.state_hash);
    assert.equal(resumed.chronicle(host, t6.node_hash).archive.bundle.gm_mode, "llm");
    resumed.forkBranch(host, "alternative", t5.node_hash);
    const alt = resumed.bindSeat(host, "alternative", seats.war, "agent/fork", "ai_agent").active_session_token;
    assert.equal(resumed.history(alt).length, 0);
    assert.throws(() => resumed.readReceipt(alt, t6.node_hash), { code: "ERR_SCOPE" });
  } finally { resumed.close(); }
});

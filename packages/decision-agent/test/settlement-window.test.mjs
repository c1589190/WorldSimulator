import assert from "node:assert/strict";
import { test } from "node:test";
import { newWorld } from "@worldsim/core";
import { CampaignRuntime, resolveCondition } from "@worldsim/runtime";
import { actor, mandate, node, zone } from "../../core/test/fixtures.mjs";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";
import { adjudicateFrozenRound } from "../dist/gm-translator.js";

const dynamic = "dynamic-market-v2";
const pay = (item_id, effective_month, conditional) => ({
  item_id, ...(effective_month && { effective_month }), raw_order: "拨款 5", mode_hint: "strict",
  structured: { op_type: "TransferMoney", target_id: "treasury", mandate_id: "pay", payload: { recipient: "town", qty: 5 } },
  ...(conditional && { conditional }),
});
const condition = (eval_point = "pre_stage1") => ({
  trigger_basis: "objective_event", condition_target: "weather", eval_point, default_if_unresolved: "hold",
});

function campaign(t, settings = { months_per_turn: 2 }, opening = "1936-01-01") {
  const world = newWorld();
  world.market_zones.home = zone("home");
  world.nodes.home = node("home", "home");
  world.actors.treasury = actor("treasury", "home", { cash: 25 });
  world.actors.town = actor("town", "home");
  world.mandates.pay = mandate("pay", "treasury", "transfer_money", "treasury");
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const host = rt.initialize({ ...settings, spectators_enabled: false,
    seats: [{ seat_id: "finance", tier: 2, actor_ids: ["treasury"], mandate_ids: ["pay"] }],
    scopes: [{ seat_id: "finance", scope_id: "own", owned_actor_ids: ["treasury"],
      intel_channels: [], allowed_query_views: ["accounts", "mandates"] }],
  }, world, opening);
  const token = rt.bindSeat(host, "main", "finance", "operator", "human").active_session_token;
  const round = async (items, eventMonth, rulesVersion) => {
    const anchor = openReviewedFixture(rt, host, "main", "2099-02-01T00:00:00.000Z");
    if (eventMonth) rt.registerScenarioEvent(host, "main", "weather", {
      operator_id: "scenario", actor_id: "scenario", principal_id: "scenario", op_type: "AdjustClimate",
      effective_tick: anchor.turn, target_id: "home", payload: { climate_factor: 0.8 },
      apply_phase: "pre_stage1", economic_substep: eventMonth,
    });
    rt.submit(token, { ...anchor, seat_id: "finance", submission_id: "decision-" + anchor.turn,
      submission_status: "submitted", items });
    rt.freeze(host, "main");
    const input = rt.adjudicationInput(host, "main");
    const { bundle } = await adjudicateFrozenRound({ input, mode: "deterministic", rulesVersion,
      world: rt.worldView(host, "main").snapshot, seatOperators: { finance: "operator" }, bundleId: "r" + anchor.turn });
    return { input, bundle };
  };
  const preview = bundle => rt.previewTurn(host, bundle);
  const commit = async bundle => {
    const trial = await preview(bundle);
    assert.equal(trial.kind, "valid", trial.message);
    const node = rt.commitTurn(host, "main", trial.bundle_digest);
    assert.equal((await rt.replay(host, "main")).at(-1).state_hash, node.state_hash);
    return { node, preview: trial.preview };
  };
  return { round, preview, commit, rt, host };
}

test("月末开局跨过闰二月后，简报、经济月报和时间线仍按开局日结算", async t => {
  const { round, commit } = campaign(t, { months_per_turn: 1 }, "1936-01-31");
  for (const date of ["1936-02-29", "1936-03-31", "1936-04-30"]) {
    const { input, bundle } = await round([pay("now", undefined)]);
    const { node, preview } = await commit(bundle);
    assert.equal(input.settlement_date, date);
    assert.equal(node.sim_date, date);
    assert.equal(preview.months[0].date, date);
  }
});

test("期内政治节点不滚动经济期，未写月份的指令不得倒签到期初", async t => {
  const { round, preview, commit, rt, host } = campaign(t, { economy_rules_version: dynamic });
  const evidence = { source: "test", status: "estimated" };
  const draft = rt.saveGovernmentDraft(host, { branch: "main" }, {
    date: "1936-02-05", country: "home", mode: "initialize", evidence, reason: "试验",
    operations: [{ kind: "put_person", person: { id: "mayor", name: "市长", evidence } }],
  });
  const checked = rt.previewGovernmentChange(host, draft);
  assert.deepEqual(checked.blockers, []);
  rt.commitGovernmentChange(host, draft, checked.digest);
  const { input, bundle } = await round([pay("now", undefined), pay("past", "1936-01")]);
  assert.equal(input.economy_start_date, "1936-01-01");
  assert.equal(input.settlement_date, "1936-04-01");
  assert.deepEqual(bundle.rulings.map(r => r.outcome), ["approved", "deferred"]);
  assert.deepEqual(bundle.commands.map(c => c.economic_substep), [2]);
  const backdated = { ...bundle.commands[0], economic_substep: 1 };
  assert.throws(() => rt.validateRulingCommand(host, "main", backdated), /追溯/);
  assert.equal((await preview({ ...bundle, commands: [backdated] })).kind, "validation");
  const result = await commit(bundle);
  assert.equal(result.preview.receipts[0].economy_month, 2);
  assert.equal(result.node.sim_date, "1936-04-01");
});

test("首轮及续轮沿同一两月窗口办理，结算月不提前执行", async t => {
  const { round, commit, preview } = campaign(t);
  for (const [month, outside, expected] of [["1936-02", "1936-03", 5], ["1936-04", "1936-05", 10]]) {
    const { input, bundle } = await round([pay("inside", month), pay("outside", outside)], null, dynamic);
    assert.equal(input.economy_rules_version, dynamic);
    assert.equal(input.briefings[0].settlement_date, outside + "-01");
    assert.deepEqual(bundle.rulings.map(r => r.outcome), ["approved", "deferred"]);
    assert.deepEqual(bundle.commands.map(c => c.economic_substep), [2]);
    assert.equal((await preview({ ...bundle, rules_version: "fixed-v1", commands: bundle.commands.map(c => {
      const { economic_substep, ...rest } = c;
      return rest;
    }) })).kind, "validation");
    const result = await commit(bundle);
    assert.equal(result.node.snapshot.actors.town.cash, expected);
    assert.equal(result.node.sim_date, outside + "-01");
    assert.equal(result.preview.receipts[0].economy_month, result.node.snapshot.economy_month);
  }
});

test("显式季度动态版首回合可在第三个月执行，旧季度固定版不接受子步", async t => {
  for (const version of [dynamic, "fixed-v1"]) {
    const { round, commit } = campaign(t, { economy_rules_version: version });
    const { input, bundle } = await round([pay("end", "1936-03")]);
    assert.equal(input.economy_rules_version, version);
    assert.equal(bundle.rules_version, version);
    assert.deepEqual(bundle.commands.map(c => c.economic_substep), version === dynamic ? [3] : []);
    assert.equal((await commit(bundle)).node.sim_date, "1936-04-01");
  }
});

test("自动裁定只读判断点前的独立事件，晚到的天气不触发早月付款", async t => {
  const { round, preview, commit } = campaign(t, { months_per_turn: 3, economy_rules_version: dynamic });
  const { bundle } = await round([pay("early", "1936-01", condition()), pay("same", "1936-02", condition()),
    pay("after", "1936-03", condition()), pay("freeze", "1936-03", condition("on_freeze"))], 2);
  const decisions = bundle.rulings.filter(r => r.source_type === "seat_item");
  assert.deepEqual(decisions.map(r => r.condition_resolution.chosen_branch), ["hold", "triggered", "triggered", "hold"]);
  assert.equal(bundle.commands.filter(c => c.source_type === "scenario_event").length, 1);
  const swapped = structuredClone(bundle);
  swapped.commands.reverse();
  assert.equal((await preview(swapped)).kind, "validation", "同阶段先付款再出现条件须被拒绝");
  const tampered = structuredClone(bundle);
  tampered.commands.find(c => c.source_type === "scenario_event").economic_substep = 1;
  assert.equal((await preview(tampered)).kind, "validation");
  const duplicate = structuredClone(bundle);
  const repeat = { ...duplicate.commands[0], cmd_id: "repeat" };
  duplicate.commands.push(repeat);
  duplicate.rulings[0].command_ids.push(repeat.cmd_id);
  assert.equal((await preview(duplicate)).kind, "validation");
  const { node } = await commit(bundle);
  assert.equal(node.snapshot.actors.town.cash, 10);
});

test("手写裁定也不能用后月事件触发前月付款", async t => {
  const { round, preview } = campaign(t, { months_per_turn: 3, economy_rules_version: dynamic });
  const { bundle, input } = await round([pay("early", "1936-01", condition())], 3, dynamic);
  const event = { cmd_id: "weather-command", source_type: "scenario_event", source_ruling_id: "weather",
    op_type: "AdjustClimate", apply_phase: "pre_stage1", economic_substep: 3, quantity_policy: "strict",
    payload: { climate_factor: 0.8 }, authority_claim: { operator_id: "scenario", actor_id: "scenario",
      principal_id: "scenario", seat_id: null, mandate_id: null, target_id: "home", effective_tick: 1 } };
  const action = { cmd_id: "payment", source_type: "seat_item", source_ruling_id: "finance/early",
    op_type: "TransferMoney", apply_phase: "pre_stage1", economic_substep: 1, quantity_policy: "strict",
    payload: { recipient: "town", qty: 5 }, authority_claim: { operator_id: "operator", actor_id: "treasury",
      principal_id: "principal", seat_id: "finance", mandate_id: "pay", target_id: "treasury", effective_tick: 1 } };
  const ruling = { outcome: "approved", authority_basis: "测试", evidence: "气候" };
  const rulings = [{ ...ruling, ruling_id: "weather", source_ref: "weather", source_type: "scenario_event", command_ids: [event.cmd_id] },
    { ...ruling, ruling_id: "finance/early", source_ref: "early", source_type: "seat_item", command_ids: [action.cmd_id],
      condition_resolution: { evaluated_at: "pre_stage1", evidence_ref: event.cmd_id, chosen_branch: "triggered" } }];
  assert.equal((await preview({ ...bundle, rulings, commands: [event, action] })).kind, "validation");
  const resolve = (e, month, point = "pre_stage1") => resolveCondition(condition(point), "finance", input.briefings[0], [], [e], month).chosen_branch;
  assert.equal(resolve(event, 1), "hold");
  assert.equal(resolve({ ...event, economic_substep: 1, apply_phase: "post_stage6" }, 2), "triggered");
  assert.equal(resolve({ ...event, requires_commands: ["failed"] }, 3), "hold");
  assert.equal(resolve({ ...event, quantity_policy: "best_effort" }, 3), "hold");
  assert.equal(resolve(event, 3, "on_freeze"), "hold");
});

test("先列晚月命令也不改变真实顺序，前置条款只付一部分时后月不执行", async t => {
  const { round, commit } = campaign(t);
  const first = pay("first", "1936-01");
  first.mode_hint = "best_effort";
  first.structured.payload.qty = 30;
  const next = { ...pay("second", "1936-02", condition()), depends_on: ["first"] };
  const { bundle } = await round([next, first], 1);
  const { preview, node } = await commit({ ...bundle, commands: [...bundle.commands].reverse() });
  assert.equal(node.snapshot.actors.town.cash, 25);
  assert.deepEqual(preview.receipts.filter(row => row.source_ruling_id !== "weather").map(row =>
    [row.economy_month, row.status]), [[1, "partially_applied"], [2, "no_effect"]]);
  assert.equal(preview.receipts.at(-1).details.reason, "dependency_not_fulfilled");
});

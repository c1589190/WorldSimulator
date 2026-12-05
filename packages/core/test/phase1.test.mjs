import assert from "node:assert/strict";
import { test } from "node:test";
import { loadThreeNations, threeNationsTurn } from "../../../scenarios/three-nations/scenario.mjs";
import { canonicalizeJson, newWorld, passageAvailable, simulateTurn, strategicCapacity } from "../dist/index.js";
import { newClaim } from "../dist/claims.js";
import { depositCash, originateLoan, poolGap } from "../dist/finance.js";
import { actor, binding, commodity, fund, mandate, node, pop, recipe, unit, zone } from "./fixtures.mjs";

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) <= 1e-9, `${actual} != ${expected}`);
}

function verify(result) {
  assert.equal(Object.keys(result.conservation).length, 12);
  const { tick, ...errors } = result.conservation;
  assert.equal(tick, result.snapshot.tick);
  for (const [key, value] of Object.entries(errors)) {
    assert.ok(value >= 0 && value <= 1e-9, `T${tick} ${key} = ${value}`);
  }
}

function minimal() {
  const world = newWorld();
  world.nodes.Z = node("Z", "Z");
  world.market_zones.Z = zone("Z");
  return world;
}

function bank(id, cash, reserveRatio) {
  return actor(id, "Z", {
    actor_type: "credit_pool", cash, capital_equity: cash, reserve_ratio: reserveRatio, base_interest_rate: 0.04,
    deposit_interest_rate: 0.02, min_capital_ratio: 0.08, next_loan_seq: 1, deposits_in: {}, loans_out: {},
  });
}

test("两笔同顺位口粮索取共享保护底数，任何次序都只划走六袋", async () => {
  const world = minimal();
  world.commodities.grain = commodity("grain", "L1");
  world.actors.household = pop("household", "Z", {}, { inventory: { grain: 10 } });
  world.actors.first = actor("first", "Z");
  world.actors.second = actor("second", "Z");
  world.mandates.protection = mandate("protection", "pop:household", "l1_floor_veto", "first", {
    priority: 25, params: { min_grain: 4 },
  });
  for (const id of ["first", "second"]) world.claims[id] = {
    ...newClaim(id, "household", id, "fixed"), asset: "grain", rate_or_amount: 6,
  };
  const turn = await simulateTurn(world);
  verify(turn);
  near(turn.snapshot.actors.household.inventory.grain, 4);
  near(turn.snapshot.claims.first.last_paid, 3);
  near(turn.snapshot.claims.second.last_paid, 3);
});

test("现金积累改变生计耐受期，不改变无产权劳动者的阶级", async () => {
  const world = await loadThreeNations();
  const worker = world.actors["POP-A1-WORKERS"];
  const low = await simulateTurn(world);
  worker.cash += 50000;
  const high = await simulateTurn(world);
  verify(low);
  verify(high);
  assert.equal(low.snapshot.actors[worker.id].derived_class, "无产阶级");
  assert.equal(high.snapshot.actors[worker.id].derived_class, "无产阶级");
  assert.ok(high.snapshot.actors[worker.id].cash_endurance_ticks > 100);
  worker.participation_rate = 0;
  const idle = await simulateTurn(world);
  verify(idle);
  assert.equal(idle.snapshot.actors[worker.id].tick_wage_income, 0);
  assert.equal(idle.snapshot.actors[worker.id].derived_class, "无产阶级");
});

test("回款付薪的工厂撤掉工时后，旧契约不会产生新工资", async () => {
  const world = await loadThreeNations();
  const mine = world.units["U-B2-EST"];
  world.mandates.hiring = mandate("hiring", mine.id, "set_labor_binding", mine.operator_id);
  const first = await simulateTurn(world);
  const firstWages = Object.values(first.snapshot.claims).filter(claim => claim.unit_id === mine.id && claim.rule_type === "wage_post_sale");
  assert.ok(firstWages.some(claim => claim.last_due > 0));

  const commands = mine.labor_bindings.map(binding => ({
    cmd_id: `no-workers/${binding.id}`, source_ruling_id: "no-workers", source_type: "seat_item", op_type: "SetLaborBinding",
    quantity_policy: "strict", apply_phase: "pre_stage1",
    authority_claim: { seat_id: "estate", operator_id: "human", principal_id: "principal", actor_id: mine.operator_id,
      target_id: mine.id, mandate_id: "hiring", effective_tick: 2 },
    payload: { id: binding.id, pop_id: binding.pop_id, skill_tier: binding.skill_tier,
      requested_workers: 0, priority: binding.priority, wage_per_hour: binding.wage_per_hour, is_guaranteed: binding.is_guaranteed },
  }));
  const second = await simulateTurn(first.snapshot, { commands, authority: { seats: {
    estate: { operator_id: "human", actor_ids: [mine.operator_id] },
  } } });
  verify(second);
  const wages = Object.values(second.snapshot.claims).filter(claim => claim.unit_id === mine.id && claim.rule_type === "wage_post_sale");
  assert.equal(wages.length, firstWages.length);
  assert.equal(wages.reduce((sum, claim) => sum + claim.last_due, 0), 0);
});

test("同矿半产时常年工获五十小时保证工资，临时工仅获二十五小时工资", async () => {
  const w = minimal();
  w.commodities.parts = commodity("parts");
  w.commodities.coal = commodity("coal");
  w.actors.org = actor("org", "Z", { cash: 500, inventory: { parts: 5 } });
  w.actors.permanent = pop("permanent", "Z", { T0: 5 });
  w.actors.casual = pop("casual", "Z", { T0: 5 });
  w.funds.mine = fund("mine", "矿井", "Z", "org", 10);
  w.recipes.mine = recipe("mine", "矿井", { coal: 5 }, { flow_inputs: { parts: 1 }, labor_reqs: { T0: 10 } });
  w.units.mine = unit("mine", "Z", "org", "mine", "mine", [
    binding("permanent-job", "permanent", "T0", 5, { is_guaranteed: true, wage_per_hour: 1 }),
    binding("casual-job", "casual", "T0", 5, { priority: 2, wage_per_hour: 1 }),
  ]);
  const turn = await simulateTurn(w);
  verify(turn);
  near(turn.snapshot.units.mine.last_scale, 5);
  near(turn.snapshot.actors.permanent.tick_wage_income, 50);
  near(turn.snapshot.actors.casual.tick_wage_income, 25);
});

test("同经营者的上游产出无法按编号顺序漏进本期下游开工库存", async () => {
  const world = minimal();
  world.commodities.steel = commodity("steel");
  world.commodities.product = commodity("product");
  world.actors.firm = actor("firm", "Z");
  world.funds.up = fund("up", "上游", "Z", "firm", 10);
  world.funds.down = fund("down", "下游", "Z", "firm", 10);
  world.recipes.up = recipe("up", "上游", { steel: 1 });
  world.recipes.down = recipe("down", "下游", { product: 1 }, { flow_inputs: { steel: 1 } });
  world.units.first = unit("first", "Z", "firm", "up", "up");
  world.units.second = unit("second", "Z", "firm", "down", "down");
  const first = await simulateTurn(world);
  verify(first);
  near(first.snapshot.units.first.last_scale, 10);
  near(first.snapshot.units.second.last_scale, 0);
  const next = await simulateTurn(first.snapshot);
  verify(next);
  near(next.snapshot.units.second.last_scale, 10);
});

test("同一借款人的短贷与长贷分合同入账，信用镜像通过整季复核", async () => {
  const w = minimal();
  w.actors.bank = bank("bank", 500, 0.2);
  w.actors.firm = actor("firm", "Z");
  near(originateLoan(w, w.actors.bank, w.actors.firm, 100, { term: 4 }).principal, 100);
  near(originateLoan(w, w.actors.bank, w.actors.firm, 25, { workingCapital: true }).principal, 25);
  assert.equal(Object.keys(w.actors.bank.loans_out).length, 2);
  near(w.actors.firm.loans.bank, 125);
  near(poolGap(w.actors.bank), 0);
  verify(await simulateTurn(w));
});

test("全额准备金钱庄仅能贷出自有现金，储户本金仍由库现覆盖", async () => {
  const w = minimal();
  w.actors.usurer = bank("usurer", 0, 1);
  w.actors.client = pop("client", "Z", {}, { cash: 150 });
  w.actors.borrower = pop("borrower", "Z");
  depositCash(w.actors.client, w.actors.usurer, 150);
  assert.equal(originateLoan(w, w.actors.usurer, w.actors.borrower, 100), null);
  w.actors.usurer.cash += 100;
  w.actors.usurer.capital_equity += 100;
  near(originateLoan(w, w.actors.usurer, w.actors.borrower, 125).principal, 100);
  near(w.actors.usurer.cash, 150);
  near(w.actors.usurer.deposits_in.client, 150);
  verify(await simulateTurn(w));
});

test("自动扩建须有现货物料，并经过两期工期才增加产能", async () => {
  const w = minimal();
  w.market_zones.Z.prices = { steel: 4, parts: 6, input: 1, output: 12 };
  w.commodities.steel = commodity("steel", "industrial", 4);
  w.commodities.parts = commodity("parts", "industrial", 6);
  w.commodities.input = commodity("input");
  w.commodities.output = commodity("output", "industrial", 12);
  w.actors.firm = actor("firm", "Z", { cash: 1000, inventory: { input: 60, steel: 15 } });
  const spare = w.actors.construction = actor("construction", "Z", { inventory: { parts: 10 } });
  w.actors.buyer = actor("buyer", "Z", { cash: 3000 });
  w.funds.mill = fund("mill", "线体", "Z", "firm", 10);
  w.funds.buyer = fund("buyer", "购入线体", "Z", "buyer", 20);
  w.recipes.make = recipe("make", "线体", { output: 2 }, { flow_inputs: { input: 1 } });
  w.recipes.buy = recipe("buy", "购入线体", { steel: 8 }, { flow_inputs: { output: 1 } });
  w.units.mill = unit("mill", "Z", "firm", "make", "mill");
  w.units.buyer = unit("buyer", "Z", "buyer", "buy", "buyer");
  w.mandates.capex = mandate("capex", "mill", "begin_expansion", "firm");
  const options = { policies: { expansion: [{
    mandate_id: "capex", fund_id: "mill", payout_actor_id: spare.id,
    material_per_capacity: { steel: 1.5, parts: 0.8 }, cash_per_capacity: 4, build_ticks: 2,
    minimum_utilization: .92, maximum_inventory_cycles: 1.5, minimum_margin_ratio: .25,
    growth_fraction: .08, maximum_capacity: 2,
  }] } };
  let next = await simulateTurn(w, options);
  next = await simulateTurn(next.snapshot, options);
  verify(next);
  near(next.snapshot.funds.mill.capacity, 10);
  assert.equal(Object.keys(next.snapshot.expansion_orders).length, 0);
  const grant = {
    cmd_id: "parts", source_ruling_id: "parts", source_type: "scenario_event", op_type: "TransferInventory",
    quantity_policy: "strict", apply_phase: "pre_stage1", payload: { recipient: "firm", good: "parts", qty: 10 },
    authority_claim: { seat_id: null, operator_id: "scenario", actor_id: "scenario", principal_id: "scenario",
      mandate_id: null, target_id: "construction", effective_tick: 3 },
  };
  next = await simulateTurn(next.snapshot, { ...options, commands: [grant], authority: {
    seats: {}, scenario_events: { parts: { ...grant.authority_claim, op_type: grant.op_type, payload: grant.payload } },
  } });
  verify(next);
  near(next.snapshot.funds.mill.capacity, 10);
  const order = Object.values(next.snapshot.expansion_orders)[0];
  assert.equal(order.remaining_ticks, 2);
  near(order.delta_capacity, 0.8);
  near(next.snapshot.actors.firm.inventory.parts, 9.36);
  next = await simulateTurn(next.snapshot);
  verify(next);
  near(next.snapshot.funds.mill.capacity, 10);
  next = await simulateTurn(next.snapshot);
  verify(next);
  near(next.snapshot.funds.mill.capacity, 10.8);
  assert.equal(Object.keys(next.snapshot.expansion_orders).length, 0);
});

test("动员上限同时约束技能与时点库存，已入库产出不会重复相加", () => {
  const w = minimal();
  w.commodities.steel = commodity("steel");
  w.commodities.product = commodity("product");
  w.actors.firm = actor("firm", "Z", { inventory: { steel: 100 } });
  w.actors.technicians = pop("technicians", "Z", { T2: 10 });
  w.funds.facility = fund("facility", "精密装配", "Z", "firm", 100);
  w.recipes.final = recipe("final", "精密装配", { product: 1 }, { flow_inputs: { steel: 1 }, labor_reqs: { T1: 2, T2: 1 } });
  w.units.final = unit("final", "Z", "firm", "final", "facility", [], { last_outputs: { steel: 50 } });
  near(strategicCapacity(w, "Z", "product").mobilization.after_conversion, 100 / 3);
  w.actors.firm.inventory.steel = 10;
  near(strategicCapacity(w, "Z", "product").mobilization.after_conversion, 10);
});

test("三国十二季每季十一项守恒达标，冻结的外部命令可重放至同一哈希", async () => {
  const opening = await loadThreeNations();
  let state = opening;
  const archived = [];
  for (let i = 0; i < 12; i++) {
    const input = threeNationsTurn(state);
    const turn = await simulateTurn(state, input);
    verify(turn);
    archived.push({ input: JSON.parse(canonicalizeJson(input)), turn });
    state = turn.snapshot;
  }
  const t3 = archived[2].turn;
  near(t3.receipts.find(receipt => receipt.cmd_id === "THREE/3/reserve/B1").applied_qty, 65);
  near(t3.receipts.find(receipt => receipt.cmd_id === "THREE/3/reserve/B4").applied_qty, 0);
  const rail = "L-B3-A1-XRAIL";
  const t4 = archived[3].turn.snapshot;
  assert.equal(passageAvailable(t4, rail), true);
  assert.ok(t4.transport_links[rail].in_transit.some(batch => batch.good_id === "iron_ore"));
  assert.equal(archived[4].turn.snapshot.mandates["M-PASS-L-B3-A1-XRAIL"].active, false);
  assert.ok(archived[4].turn.snapshot.transport_links[rail].in_transit.some(batch => batch.status === "stranded"));
  assert.equal(archived[6].turn.receipts.find(receipt => receipt.cmd_id === "THREE/7/retool/A4").status, "applied");
  assert.equal(archived[8].turn.snapshot.mandates["M-PASS-L-B3-A1-XRAIL"].active, true);
  assert.ok(archived[8].turn.receipts.some(receipt => receipt.details.disabled > 0));
  assert.ok(Object.values(state.claims).some(claim => claim.rule_type === "pension"));
  assert.ok(archived.some(({ turn }) => turn.journal.some(entry => entry.type === "money" && entry.category === "tax")));
  let replay = opening;
  for (const { input, turn } of archived) {
    const again = await simulateTurn(replay, input);
    assert.equal(again.state_hash, turn.state_hash);
    assert.equal(again.preview_digest, turn.preview_digest);
    replay = again.snapshot;
  }
  assert.equal(opening.tick, 0);
});

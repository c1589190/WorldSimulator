import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalizeJson, CommandRejection, copyWorld, newWorld, simulateTurn } from "../dist/index.js";
import { planRecruitment, resetAllocations } from "../dist/manpower.js";
import { actor, binding, commodity, fund, link, mandate, node, pop, recipe, unit, zone } from "./fixtures.mjs";

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
}

function verifyAudit(turn) {
  assert.equal(Object.keys(turn.conservation).length, 12);
  for (const [name, value] of Object.entries(turn.conservation)) {
    if (name !== "tick") assert.ok(value <= 1e-9, `${name}: ${value}`);
  }
}

function riverbend({ share = false, floor = 0, suspended = false, reduce = false } = {}) {
  const w = newWorld();
  w.market_zones.RB = zone("RB", { grain: 1 });
  w.market_zones.RB.price_caps.grain = 1;
  w.nodes.RB = node("RB", "RB");
  w.nodes.drought = { ...node("drought", "RB"), climate_factor: .5 };
  w.commodities.grain = commodity("grain", "L1");

  w.actors.estate = actor("estate", "RB", { inventory: { grain: 2 } });
  w.actors.owner = pop("owner", "RB", {}, { elderly_disabled: 70, l1_per_capita: { grain: 1 } });
  w.actors.tenant = pop("tenant", "RB", { T0: 2 }, { hours_per_worker: 300, inventory: { grain: 2 } });
  w.actors.other = pop("other", "RB", { T0: 8 }, {
    hours_per_worker: 200, inventory: { grain: 8 }, elderly_disabled: 120, l1_per_capita: { grain: 1 },
  });
  w.actors.hand = pop("hand", "RB", { T0: 2 }, { hours_per_worker: 300 });
  w.actors.town = pop("town", "RB", {}, { cash: 80, elderly_disabled: 80, l1_per_capita: { grain: 1 } });

  w.funds.F1 = fund("F1", "耕地", "drought", "owner", 20, { operator_id: "tenant" });
  w.funds.F2 = fund("F2", "耕地", "RB", "owner", 80, { operator_id: "other" });
  w.funds.F3 = fund("F3", "耕地", "RB", "owner", 20, { operator_id: "estate" });
  w.recipes.R1 = recipe("R1", "耕地", { grain: 3 }, { flow_inputs: { grain: .1 }, labor_reqs: { T0: 30 }, climate_sensitive: true });
  w.recipes.R2 = recipe("R2", "耕地", { grain: 2 }, { flow_inputs: { grain: .1 }, labor_reqs: { T0: 20 } });
  w.recipes.R3 = recipe("R3", "耕地", { grain: 4 }, { flow_inputs: { grain: .1 }, labor_reqs: { T0: 30 } });
  w.units.U1 = unit("U1", "RB", "tenant", "R1", "F1", [binding("family", "tenant", "T0", 2)], { node_id: "drought" });
  w.units.U2 = unit("U2", "RB", "other", "R2", "F2", [binding("family", "other", "T0", 8)]);
  w.units.U3 = unit("U3", "RB", "estate", "R3", "F3", [binding("hired", "hand", "T0", 2, { wage_per_hour: .1 })],
    { wage_regime: "post_sale", target_stock_periods: 0 });
  w.mandates.cap = mandate("cap", "RB", "price_cap", "owner");
  w.mandates.collect = mandate("collect", "U1", "collect_rent", "owner", { active: !suspended, principal_id: "owner" });
  w.mandates.evict = mandate("evict", "U1", "evict", "owner", { principal_id: "owner" });
  if (floor) w.mandates.floor = mandate("floor", "pop:tenant", "l1_floor_veto", "owner", { priority: 10, params: { min_grain: floor } });
  if (reduce) w.mandates.reduce = mandate("reduce", "U1", "rent_reduction", "owner", { priority: 10, params: { rate_multiplier: 0.5 } });

  function rent(id, payer, unitId, rate, extra = {}) {
    return {
      id, unit_id: unitId, payer_id: payer, payee_id: "owner", rule_type: "share_output", asset: "grain", rate_or_amount: rate,
      priority: 1, mandate_id: null, arrears: 0, overdue_ticks: 0, overdue_threshold: 1, accrue_arrears: true,
      resolution_rule: "collateral_seizure", collateral_fund_id: null, guarantor_id: null, allow_cross_asset: false,
      active: true, terminated_tick: null, termination_reason: null, last_due: 0, last_paid: 0,
      last_arrears_paid: 0, last_current_paid: 0, last_new_arrears: 0, ...extra,
    };
  }
  w.claims.fixed = rent("fixed", "tenant", "U1", share ? 0.25 : 40, {
    rule_type: share ? "share_output" : "fixed", mandate_id: "collect", collateral_fund_id: "F1",
  });
  w.claims.share = rent("share", "other", "U2", 0.25);
  return w;
}

test("河湾首季对照逐项复现收成、实收与欠租，并验证旧欠跨季留存", async () => {
  const base = riverbend();
  const turn = await simulateTurn(base);
  const w = turn.snapshot;
  verifyAudit(turn);
  near(w.units.U1.last_outputs.grain, 30);
  near(w.units.U2.last_outputs.grain, 160);
  near(w.units.U3.last_outputs.grain, 80);
  near(w.claims.fixed.last_due, 40);
  near(w.claims.fixed.last_paid, 30);
  near(w.claims.fixed.arrears, 10);
  near(w.claims.share.last_paid, 40);
  assert.equal(w.funds.F1.operator_id, "owner");
  assert.equal(w.claims.fixed.active, false);
  assert.equal(w.actors.tenant.derived_class, "无产阶级");
  near(w.actors.hand.tick_wage_income, 60);
  const next = await simulateTurn(w);
  verifyAudit(next);
  near(next.snapshot.claims.fixed.last_due, 0);
  near(next.snapshot.claims.fixed.arrears, 10);
  assert.equal(base.tick, 0);
  assert.equal(base.funds.F1.operator_id, "tenant");
});

test("河湾定租、分成、口粮保护、法定减租和暂停执行使用同一账簿", async () => {
  for (const [options, due, paid, arrears] of [
    [{ share: true }, 7.5, 7.5, 0], [{ floor: 12 }, 40, 18, 22],
    [{ reduce: true }, 20, 20, 0], [{ suspended: true }, 40, 0, 40],
  ]) {
    const turn = await simulateTurn(riverbend(options));
    verifyAudit(turn);
    near(turn.snapshot.claims.fixed.last_due, due);
    near(turn.snapshot.claims.fixed.last_paid, paid);
    near(turn.snapshot.claims.fixed.arrears, arrears);
  }
});

function coalSteel(regime, guaranteed, steelCash, ore) {
  const w = newWorld();
  w.market_zones.FR = zone("FR", { coal: 1, ore: 1, steel: 4 });
  w.nodes.FR = node("FR", "FR");
  w.commodities = { coal: commodity("coal"), ore: commodity("ore"), steel: commodity("steel", "industrial", 4),
    machines: commodity("machines", "industrial", 12) };
  w.actors.steel = actor("steel", "FR", { cash: steelCash, inventory: { coal: 80, ore } });
  w.actors.buyer = actor("buyer", "FR", { cash: 500 });
  w.actors.workers = pop("workers", "FR", { T1: 20 });
  w.actors.bank = actor("bank", "FR", {
    actor_type: "credit_pool", cash: 1000, reserve_ratio: .2, base_interest_rate: .04, deposit_interest_rate: .02,
    capital_equity: 1000, min_capital_ratio: .08, next_loan_seq: 1, deposits_in: {}, loans_out: {},
  });
  w.funds.furnace = fund("furnace", "高炉", "FR", "steel", 10);
  w.funds.assembly = fund("assembly", "设备厂", "FR", "buyer", 25);
  w.recipes.steel = recipe("steel", "高炉", { steel: 2 }, { flow_inputs: { coal: 1, ore: 1 }, labor_reqs: { T1: 10 } });
  w.recipes.assembly = recipe("assembly", "设备厂", { machines: 1 }, { flow_inputs: { steel: 1 } });
  w.units.steel = unit("steel", "FR", "steel", "steel", "furnace",
    [binding("steel-job", "workers", "T1", 10, { is_guaranteed: guaranteed, wage_per_hour: .4 })],
    { wage_regime: regime, credit_pool_id: "bank", target_stock_periods: 2 });
  w.units.assembly = unit("assembly", "FR", "buyer", "assembly", "assembly");
  return w;
}

test("煤钢同一工艺验证三种工资制度与常年工、临时工口径", async () => {
  for (const [regime, guaranteed, liquid, ore, expected] of [
    ["working_capital", true, 10, 5, 40], ["working_capital", false, 10, 5, 20],
    ["cash_prepaid", true, 20, 20, 20], ["post_sale", false, 0, 5, 20],
  ]) {
    const turn = await simulateTurn(coalSteel(regime, guaranteed, liquid, ore));
    verifyAudit(turn);
    near(turn.snapshot.units.steel.last_scale, 5);
    near(turn.snapshot.actors.workers.tick_wage_income, expected);
    near(turn.snapshot.actors.steel.inventory.coal, 75);
    near(turn.snapshot.units.assembly.last_scale, 0); // 钢产出只能进入下期 Stage 2
    if (regime === "working_capital") near(turn.snapshot.units.steel.last_wc_borrowed, 30);
    if (regime === "post_sale") near(Object.values(turn.snapshot.claims)[0].last_paid, 20);
  }
});

test("资源竞争与征召按显式顺位和 ID 执行，反转映射仍逐字节相同", async () => {
  const opening = coalSteel("cash_prepaid", true, 20, 20);
  opening.actors.second = pop("second", "FR", { T1: 20 }, { mobilization_priority: -1 });
  opening.units.steel.labor_bindings.push(binding("second-job", "second", "T1", 20, { priority: 2 }));
  resetAllocations(opening);
  const reverse = copyWorld(opening);
  reverse.actors = Object.fromEntries(Object.entries(reverse.actors).reverse());
  reverse.units = Object.fromEntries(Object.entries(reverse.units).reverse());
  assert.deepEqual(planRecruitment(opening, { country_id: "FR", skill_tier: "T1", headcount: 6 }),
    [{ pop_id: "second", from: "alloc_idle_domestic", headcount: 6 }]);
  assert.deepEqual(planRecruitment(reverse, { country_id: "FR", skill_tier: "T1", headcount: 6 }),
    planRecruitment(opening, { country_id: "FR", skill_tier: "T1", headcount: 6 }));
  const [left, right] = await Promise.all([simulateTurn(opening), simulateTurn(reverse)]);
  assert.equal(left.state_hash, right.state_hash);
  assert.equal(left.preview_digest, right.preview_digest);
});

function command(kind, target, mandateId, payload, extra = {}) {
  return {
    cmd_id: `command/${kind}/${target}`, source_ruling_id: "ruling", source_type: "seat_item",
    op_type: kind, apply_phase: "pre_stage1", quantity_policy: "strict", payload,
    authority_claim: { seat_id: "war", operator_id: "operator", actor_id: "steel", principal_id: "principal",
      mandate_id: mandateId, target_id: target, effective_tick: 1 },
    ...extra,
  };
}

const authority = { seats: { war: { operator_id: "operator", actor_ids: ["steel"] } } };

test("五要素拒错权和严格不足，尽力命令按物流时滞保留具名货权", async () => {
  const w = coalSteel("cash_prepaid", true, 40, 5);
  w.market_zones.BE = zone("BE");
  w.nodes.BE = node("BE", "BE");
  w.actors.supplier = actor("supplier", "BE", { inventory: { ore: 8.98 } });
  w.transport_links.rail = link("rail", "BE", "FR", "supplier", { transit_delay: 1, phys_capacity: 20 });
  w.mandates.pass = mandate("pass", "rail", "transit_pass", "supplier");
  w.mandates.dispatch = mandate("dispatch", "supplier", "transfer_inventory", "steel");
  const base = canonicalizeJson(w);
  const transfer = command("TransferInventory", "supplier", "dispatch", { recipient: "steel", good: "ore", qty: 15 },
    { apply_phase: "stage4_logistics" });
  await assert.rejects(simulateTurn(w, { authority, commands: [{ ...transfer,
    authority_claim: { ...transfer.authority_claim, mandate_id: "pass" },
  }] }), error => error instanceof CommandRejection && error.code === "unauthorized");
  await assert.rejects(simulateTurn(w, { authority, commands: [transfer] }),
    error => error instanceof CommandRejection && error.code === "insufficient_quantity");
  assert.equal(canonicalizeJson(w), base);
  const first = await simulateTurn(w, { authority, commands: [{ ...transfer, quantity_policy: "best_effort" }] });
  verifyAudit(first);
  near(first.receipts[0].applied_qty, 8.98);
  assert.equal(first.receipts[0].status, "partially_applied");
  near(first.snapshot.units.steel.last_scale, 5);
  assert.equal(first.snapshot.transport_links.rail.in_transit[0].owner_id, "steel");
  const second = await simulateTurn(first.snapshot);
  verifyAudit(second);
  near(second.snapshot.units.steel.last_scale, 0);
  near(second.snapshot.actors.steel.inventory.ore, 8.98);
});

test("占领枢纽立刻切断轨道并切换居民市场区，原法定归属与在途货权留存", async () => {
  const w = coalSteel("cash_prepaid", true, 40, 5);
  w.market_zones.BE = zone("BE");
  w.market_zones.NL = zone("NL");
  w.nodes.BE = { ...node("BE", "BE"), province_id: 71 };
  w.actors.supplier = actor("supplier", "BE", { inventory: { ore: 8.98 } });
  w.actors.resident = pop("resident", "BE", { T0: 2 }, { inventory: { coal: 3 } });
  w.transport_links.rail = link("rail", "BE", "FR", "supplier", { transit_delay: 1, phys_capacity: 20, in_transit: [{
    batch_id: "existing", carrier_id: "supplier", shipper_id: "supplier", owner_id: "steel", consignee_id: "steel",
    payer_id: "steel", good_id: "ore", qty: 7, origin_zone: "BE", target_zone: "FR", eta_tick: 1, status: "in_transit",
  }] });
  w.mandates.pass = mandate("pass", "rail", "transit_pass", "supplier");
  w.mandates.control = mandate("control", "71", "set_controller", "steel");
  w.overlay = {
    substrate_id: "test", stat_regions: {}, province_controls: { "71": {
      owner_id: "BE", controller_id: "BE", market_zone_id: "BE", stat_region_id: null,
    } }, transport_link_bindings: { rail: {
      railway_ids: [], province_chain: [71], through_province_ids: [71], mandate_id: "pass",
    } },
  };
  const result = await simulateTurn(w, { authority, commands: [
    command("SetController", "71", "control", { controller: "NL", market_zone_id: "NL" }),
  ] });
  verifyAudit(result);
  assert.equal(result.snapshot.overlay.province_controls["71"].owner_id, "BE");
  assert.equal(result.snapshot.overlay.province_controls["71"].controller_id, "NL");
  assert.equal(result.snapshot.actors.resident.market_zone_id, "NL");
  assert.equal(result.snapshot.transport_links.rail.in_transit[0].status, "stranded");
  assert.equal(result.snapshot.transport_links.rail.in_transit[0].owner_id, "steel");
});

test("法比铁路单变量对照连续七季验证滞留、缺矿停产与次季恢复", async () => {
  let w = coalSteel("working_capital", true, 120, 20);
  w.market_zones.FR.prices.ore = 1.7;
  w.market_zones.BE = zone("BE", { ore: .75 });
  w.nodes.BE = node("BE", "BE");
  w.actors.mine = actor("mine", "BE", { inventory: { ore: 120 } });
  w.transport_links.rail = link("rail", "BE", "FR", "mine", { transit_delay: 1, phys_capacity: 12, unit_freight_cost: .1 });
  w.mandates.pass = mandate("pass", "rail", "transit_pass", "mine");
  w.mandates.govern = mandate("govern", "pass", "manage_mandate", "steel");
  const turns = [];
  for (let tick = 1; tick <= 7; tick++) {
    const op = command("SetMandateActive", "pass", "govern", { active: tick === 6 });
    const commands = tick === 3 || tick === 6 ? [{ ...op, cmd_id: `pass/${tick}`,
      authority_claim: { ...op.authority_claim, effective_tick: tick },
    }] : [];
    const turn = await simulateTurn(w, { commands, authority });
    verifyAudit(turn);
    turns.push(turn);
    w = turn.snapshot;
  }
  const output = tick => turns[tick - 1].snapshot.units.steel.last_scale;
  near(output(1), 10);
  near(output(2), 10);
  assert.ok(output(3) > 5);
  assert.ok(turns[2].snapshot.transport_links.rail.in_transit.some(batch => batch.status === "stranded"));
  near(output(5), 0);
  near(output(6), 0);
  assert.ok(turns[5].logistics.arrivals.some(batch => batch.good_id === "ore"));
  assert.ok(output(7) > 5);
});

test("行军须相邻，凭占领授权也须有在场编制", async () => {
  const opening = coalSteel("cash_prepaid", true, 40, 5);
  const people = opening.actors.workers;
  people.alloc_military.T1 = 2;
  people.alloc_idle_domestic.T1 -= 2;
  opening.market_zones.BE = zone("BE");
  opening.military_forces.garrison = {
    id: "garrison", name: "试验分队", country_id: "FR", owner_org_id: "steel", branch: "infantry",
    pop_id: people.id, skill_tier: "T1", headcount: 2, equipment_stock: {}, province_id: 7,
  };
  opening.mandates.move = mandate("move", "garrison", "move_force", "steel");
  opening.mandates.occupy = mandate("occupy", "8", "occupy_province", "steel");
  opening.overlay = { substrate_id: "fixture", stat_regions: {}, transport_link_bindings: {}, province_controls: {
    "7": { owner_id: "FR", controller_id: "FR", market_zone_id: "FR", stat_region_id: null },
    "8": { owner_id: "BE", controller_id: "BE", market_zone_id: "BE", stat_region_id: null },
    "9": { owner_id: "BE", controller_id: "BE", market_zone_id: "BE", stat_region_id: null },
  } };
  const substrate = { provinces: [{ id: 7, kind: "land", neighbor_ids: [8] }, { id: 8, kind: "land", neighbor_ids: [7, 9] },
    { id: 9, kind: "land", neighbor_ids: [8] }], railways: [] };
  const move = command("MoveForce", "garrison", "move", { province_id: 8 });
  const attack = command("OccupyProvince", "8", "occupy", { force_id: "garrison", market_zone_id: "FR" });
  await assert.rejects(simulateTurn(opening, { authority, substrate, commands: [attack] }), { code: "unauthorized" });
  await assert.rejects(simulateTurn(opening, { authority, substrate, commands: [{ ...move, payload: { province_id: 9 } }] }),
    { code: "invalid_input" });
  await assert.rejects(simulateTurn(opening, { authority, substrate, commands: [move, {
    ...attack, payload: { ...attack.payload, market_zone_id: "BE" },
  }] }), { code: "invalid_input" });
  const preview = await simulateTurn(opening, { authority, substrate, commands: [move, attack] });
  assert.equal(preview.snapshot.military_forces.garrison.province_id, 8);
  assert.deepEqual(preview.snapshot.overlay.province_controls["8"],
    { owner_id: "BE", controller_id: "FR", market_zone_id: "FR", stat_region_id: null });
  assert.equal(opening.military_forces.garrison.province_id, 7);
  verifyAudit(preview);
});

test("建造项目缺料停滞，跨季补料后仅完工一次并释放设施", async () => {
  let w = newWorld();
  w.market_zones.S = zone("S");
  w.nodes.S = node("S", "S");
  w.actors.steel = actor("steel", "S", { inventory: { metal: 3 } });
  w.actors.supplier = actor("supplier", "S", { inventory: { metal: 4 } });
  w.commodities.metal = commodity("metal");
  w.commodities.progress = commodity("progress", "industrial", 1, { kind: "service", trade_access: "non_market" });
  w.funds.slot = fund("slot", "建造设施", "S", "steel", 4, { spec_rating: 100, bound_project_id: "project" });
  w.recipes.build = recipe("build", "建造设施", { progress: 1 }, { flow_inputs: { metal: 1 } });
  w.units.build = unit("build", "S", "steel", "build", "slot", [], { target_project_id: "project" });
  w.projects.project = {
    id: "project", name: "试验建设项目", country_id: "S", owner_id: "steel", node_id: "S", slipway_fund_id: "slot",
    target_fund_type: "成套设施", target_capacity: 7, target_spec_rating: 90, required_progress: 7,
    accumulated_progress: 0, invested_materials: {}, status: "IN_PROGRESS",
  };
  w.mandates.supply = mandate("supply", "supplier", "transfer_inventory", "steel");
  for (let tick = 1; tick <= 4; tick++) {
    const supply = command("TransferInventory", "supplier", "supply", { recipient: "steel", good: "metal", qty: 4 });
    const commands = tick === 3 ? [{ ...supply, authority_claim: { ...supply.authority_claim, effective_tick: tick } }] : [];
    const turn = await simulateTurn(w, { commands, authority });
    verifyAudit(turn);
    w = turn.snapshot;
    near(w.projects.project.accumulated_progress, tick < 3 ? 3 : 7);
  }
  assert.equal(w.projects.project.status, "COMPLETED");
  assert.equal(w.funds.slot.bound_project_id, null);
  assert.equal(w.funds["BUILT/project"].capacity, 7);
  assert.equal(w.op_log.filter(op => op.op_type === "CompleteProject").length, 1);
});

test("断供期间在读批次不自动毕业，复供后毕业人数和现役索引一致", async () => {
  let w = newWorld();
  w.market_zones.S = zone("S");
  w.nodes.S = node("S", "S");
  w.actors.steel = actor("steel", "S", { inventory: { fuel: 1 } });
  w.actors.supplier = actor("supplier", "S", { inventory: { fuel: 1 } });
  w.actors.teachers = pop("teachers", "S", { T3: 1 });
  w.actors.students = pop("students", "S", { T1: 4 });
  w.commodities.fuel = commodity("fuel");
  w.funds.school = fund("school", "训练设施", "S", "steel", 2);
  w.recipes.train = recipe("train", "训练设施", {}, { flow_inputs: { fuel: 1 }, labor_reqs: { T3: 5 },
    education: { source_tier: "T1", target_tier: "T2", duration: 2, tuition_per_student: 0, military_branch: "air" } });
  w.units.school = unit("school", "S", "steel", "train", "school", [binding("teacher", "teachers", "T3", 1)], {
    is_public_education: true,
  });
  w.mandates.supply = mandate("supply", "supplier", "transfer_inventory", "steel");
  for (let tick = 1; tick <= 3; tick++) {
    const delivery = command("TransferInventory", "supplier", "supply", { recipient: "steel", good: "fuel", qty: 1 });
    const commands = tick === 3 ? [{ ...delivery, authority_claim: { ...delivery.authority_claim, effective_tick: tick } }] : [];
    const turn = await simulateTurn(w, { authority, commands });
    verifyAudit(turn);
    w = turn.snapshot;
    if (tick < 3) {
      assert.equal(Object.values(w.school_reservoirs)[0].completed_ticks, 1);
      assert.equal(w.actors.students.working_age_by_tier.T2, 0);
    }
  }
  assert.equal(Object.keys(w.school_reservoirs).length, 0);
  assert.equal(w.actors.students.working_age_by_tier.T1, 3);
  assert.equal(w.actors.students.working_age_by_tier.T2, 1);
  assert.equal(w.actors.students.alloc_military.T2, 1);
  assert.equal(Object.values(w.military_forces)[0].headcount, 1);
});

test("结算账目失败不会推进原世界的期次、余额或操作日志", async () => {
  const world = coalSteel("cash_prepaid", true, 40, 10);
  world.actors.bank.capital_equity -= 1;
  const before = canonicalizeJson(world);
  await assert.rejects(simulateTurn(world), { name: "ConservationError", metric: "pool_gap", subject: "bank" });
  assert.equal(canonicalizeJson(world), before);
});

test("河湾下季改营按实有种子、资金和工时承接十亩，旧欠未随改营注销", async () => {
  const baseline = riverbend();
  baseline.actors.sponsor = actor("sponsor", "RB", { cash: 70, isolated_reserves: { grain: 3 } });
  baseline.mandates.pay = mandate("pay", "sponsor", "transfer_money", "steel");
  baseline.mandates.seed = mandate("seed", "sponsor", "reserve_release", "steel");
  baseline.mandates.convert = mandate("convert", "F1", "convert_reclaimed_fund", "steel");
  const first = await simulateTurn(baseline);
  const commands = [
    command("TransferMoney", "sponsor", "pay", { recipient: "estate", qty: 70 }),
    command("ReleaseReserve", "sponsor", "seed", { recipient: "estate", good: "grain", qty: 3 }),
    command("ConvertReclaimedFund", "F1", "convert", {
      new_fund_id: "reclaimed", target_unit_id: "U3", pop_id: "tenant", skill_tier: "T0",
      wage_per_hour: .1, max_workers: 1, consented_hours: 300, qty: 20,
    }, { quantity_policy: "best_effort" }),
  ].map(op => ({ ...op, authority_claim: { ...op.authority_claim, effective_tick: 2 } }));
  const result = await simulateTurn(first.snapshot, { authority, commands });
  verifyAudit(result);
  near(result.receipts[2].applied_qty, 10);
  near(result.receipts[2].details.hired, 1);
  near(result.snapshot.funds.F2.capacity, 80);
  near(result.snapshot.funds.F3.capacity + result.snapshot.funds.reclaimed.capacity, 30);
  near(result.snapshot.funds.F1.capacity, 10);
  near(result.snapshot.units.U3.last_outputs.grain, 120);
  near(result.snapshot.actors.tenant.alloc_idle_domestic.T0, 1);
  near(result.snapshot.claims.fixed.last_due, 0);
  near(result.snapshot.claims.fixed.arrears, 10);
});

test("剧本冲击须匹配已登记命令的操作、客体、生效期和参数", async () => {
  const w = riverbend();
  const cmd = command("AdjustClimate", "drought", null, { climate_factor: .25 }, { source_type: "scenario_event" });
  const external = { ...cmd, authority_claim: { ...cmd.authority_claim, seat_id: null } };
  const opts = {
    seats: {},
    scenario_events: { ruling: { actor_id: "steel", operator_id: "operator", principal_id: "principal",
      target_id: "drought", effective_tick: 1, op_type: "AdjustClimate", payload: { climate_factor: .25 } } },
  };
  await assert.rejects(simulateTurn(w, { authority: opts, commands: [{ ...external, payload: { climate_factor: 99 } }] }),
    { name: "CommandRejection", code: "unauthorized" });
  const result = await simulateTurn(w, { authority: opts, commands: [external] });
  near(result.snapshot.units.U1.last_outputs.grain, 15);
  verifyAudit(result);
});

test("河湾雇佣制转移歉收风险，续约分支保有经营权与原欠租", async () => {
  const wage = riverbend();
  wage.funds.F1.operator_id = "estate";
  wage.units.U1.operator_id = "estate";
  wage.units.U1.wage_regime = "post_sale";
  wage.units.U1.labor_bindings[0].is_guaranteed = true;
  wage.units.U1.labor_bindings[0].wage_per_hour = 0.1;
  wage.actors.estate.cash = 100;
  wage.actors.estate.inventory.grain = 4;
  wage.actors.tenant.inventory.grain = 0;
  delete wage.claims.fixed;
  const wageTurn = await simulateTurn(wage);
  verifyAudit(wageTurn);
  const rentWorkers = Object.values(wageTurn.snapshot.claims).find(claim => claim.unit_id === "U1" && claim.rule_type === "wage_post_sale");
  near(wageTurn.snapshot.units.U1.last_outputs.grain, 30);
  near(rentWorkers.last_due, 60);
  near(rentWorkers.last_paid, 60);
  near(wageTurn.snapshot.actors.tenant.cash, 60);

  const renewed = riverbend();
  renewed.mandates.evict.active = false;
  const keep = await simulateTurn(renewed);
  verifyAudit(keep);
  assert.equal(keep.snapshot.funds.F1.operator_id, "tenant");
  assert.equal(keep.snapshot.claims.fixed.active, true);
  near(keep.snapshot.claims.fixed.arrears, 10);
});

test("煤钢两因素从同一基线独立比较封锁与期初库存挪用", async () => {
  const w = coalSteel("working_capital", true, 120, 20);
  w.market_zones.FR.prices.ore = 1.7;
  w.market_zones.BE = zone("BE", { ore: .75 });
  w.nodes.BE = node("BE", "BE");
  w.actors.mine = actor("mine", "BE", { inventory: { ore: 120 } });
  w.actors.reserve = actor("reserve", "FR");
  w.transport_links.rail = link("rail", "BE", "FR", "mine", { transit_delay: 1, phys_capacity: 12, unit_freight_cost: .1 });
  w.mandates.pass = mandate("pass", "rail", "transit_pass", "mine");
  w.mandates.govern = mandate("govern", "pass", "manage_mandate", "steel");
  w.mandates.divert = mandate("divert", "steel", "reserve_store", "steel");
  const initial = await simulateTurn(w);
  verifyAudit(initial);
  const signature = canonicalizeJson(initial.snapshot);
  for (const [revoke, divert, t2, t3] of [
    [false, false, 20, true], [true, false, 20, false], [false, true, 0, true], [true, true, 0, false],
  ]) {
    const ops = [];
    if (revoke) ops.push(command("SetMandateActive", "pass", "govern", { active: false }));
    if (divert) ops.push(command("TransferInventory", "steel", "divert", {
      recipient: "reserve", qty: initial.snapshot.actors.steel.inventory.ore, good: "ore", to_reserve: true,
    }));
    const turn2 = await simulateTurn(initial.snapshot, { authority, commands: ops.map(op => ({
      ...op, authority_claim: { ...op.authority_claim, effective_tick: 2 },
    })) });
    const turn3 = await simulateTurn(turn2.snapshot);
    verifyAudit(turn2);
    verifyAudit(turn3);
    near(turn2.snapshot.units.steel.last_outputs.steel ?? 0, t2);
    if (t3) assert.ok(turn3.snapshot.units.steel.last_outputs.steel > 10);
    else near(turn3.snapshot.units.steel.last_outputs.steel ?? 0, 0);
    if (revoke) assert.ok(turn3.snapshot.transport_links.rail.in_transit.some(batch => batch.status === "stranded"));
    assert.equal(canonicalizeJson(initial.snapshot), signature);
  }
});

test("兼容产线支付改造费，停产两季后按新工艺效率爬坡", async () => {
  let w = newWorld();
  w.market_zones.S = zone("S");
  w.nodes.S = node("S", "S");
  w.actors.steel = actor("steel", "S", { cash: 100, inventory: { metal: 30 } });
  w.actors.state = actor("state", "S", { org_kind: "state" });
  w.commodities.metal = commodity("metal");
  w.commodities.old = commodity("old");
  w.commodities.new = commodity("new", "strategic", 2, { trade_access: "restricted" });
  w.funds.plant = fund("plant", "通用产线", "S", "steel", 10, { compatible_recipes: ["old", "new"] });
  w.recipes.old = recipe("old", "通用产线", { old: 1 }, { flow_inputs: { metal: 1 } });
  w.recipes.new = recipe("new", "通用产线", { new: 1 }, {
    flow_inputs: { metal: 1 }, conversion_cost: 40, conversion_ticks: 2, base_efficiency: .6, efficiency_ramp: .2,
  });
  w.units.plant = unit("plant", "S", "steel", "old", "plant");
  w.mandates.conversion = mandate("conversion", "plant", "switch_recipe", "steel");
  for (const [tick, expected] of [[1, 0], [2, 0], [3, 6], [4, 8]]) {
    const current = await simulateTurn(w, {
      authority, commands: tick === 1 ? [command("SwitchRecipe", "plant", "conversion", { recipe: "new" })] : [],
    });
    verifyAudit(current);
    w = current.snapshot;
    near(w.units.plant.last_scale, expected);
  }
  assert.equal(w.units.plant.active_recipe_id, "new");
  near(w.actors.state.cash, 40);
  near(w.actors.steel.inventory.new, 14);
});

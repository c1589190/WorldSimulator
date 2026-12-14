import assert from "node:assert/strict";
import test from "node:test";
import { canonicalStateHash, compactWorld, newWorld, simulateTurn, validateOpening } from "@worldsim/core";
import { assembleEconomy, fiscalSchema, industrySchema } from "../dist/scenario-economy.js";
import { node, zone } from "../../core/test/fixtures.mjs";

const date = "1912-01-01";
const january = { economy_version: "dynamic-market-v2", months: 1, start_date: date, demographics: false };
const countries = [
  { id: "AA", name: "丘陵", currency: "H", fiscal: { treasury_cash: 0, debt_ceiling: 0, monthly_budget: 50, corporate_profit_tax: 0 } },
  { id: "BB", name: "平原", currency: "P", fiscal: { treasury_cash: 0, debt_ceiling: 500, monthly_budget: 50,
    corporate_profit_tax: 0, policy_rate: 0.008, deposit_insurance: true, bank_capital: 3750 } },
];
const zones = [
  { id: "west", name: "西岸", country: "AA", population: 1000, industries: [
    { good: "米", monthly_output: 1000, unit_price: 5, unit: "袋" },
    { good: "布", monthly_output: 500, tier: "L2", unit: "匹", inputs: { 纤维: 0.1 } },
  ] },
  { id: "east", name: "东岸", country: "AA", population: 500, industries: [
    { good: "纤维", monthly_output: 200, tier: "industrial", wage_per_hour: 0.01 },
  ] },
  { id: "north", name: "北城", country: "BB", population: 1500, industries: [
    { good: "米", monthly_output: 1500, unit_price: 2.5, unit: "袋" },
  ] },
];

function geographicWorld(roster = countries) {
  const world = newWorld();
  for (const area of zones) {
    const { currency } = roster.find(c => c.id === area.country);
    world.nodes[area.id] = node(area.id, area.id, area.country);
    world.market_zones[area.id] = { ...zone(area.id, {}, area.country), name: area.name,
      currency, exchange_rate: currency === "H" ? 1 : 2 };
  }
  return world;
}

function assemble(roster = countries, regions = zones, day = date) {
  const world = geographicWorld(roster);
  assembleEconomy(world, roster, regions, day);
  validateOpening(world);
  return world;
}

function closed(preview) {
  for (const [key, error] of Object.entries(preview.conservation)) {
    if (key !== "tick") assert.ok(Math.abs(error) < 1e-5, key + " " + error);
  }
}

test("自建两国三地区按物量与本币组装，独立输入顺序不影响开局，跨年连续结算", async () => {
  const opening = assemble();
  const reordered = assemble(countries.toReversed(), zones.toReversed().map(z => ({ ...z, industries: z.industries.toReversed() })));
  assert.equal(await canonicalStateHash(opening), await canonicalStateHash(reordered));
  assert.equal(opening.monetary.rates.P.effective_date, date);
  assert.equal(opening.monetary.rates.P.rate, 2);
  assert.equal(opening.market_zones.north.prices["米"], 2.5);
  assert.equal(opening.market_zones.east.prices["米"], 5);
  assert.equal(opening.actors["BB/bank"].cash, opening.actors["BB/bank"].capital_equity);
  assert.equal(opening.state_economy.BB.central_bank.deposit_insurance, true);
  assert.equal(opening.state_economy.AA.central_bank.deposit_insurance, false);
  assert.equal(opening.actors["west/industry/布"].inventory["纤维"], 50);
  assert.equal(opening.actors["east/households"].l1_per_capita["纤维"], undefined);
  for (const region of zones) {
    const pop = opening.actors[region.id + "/households"];
    assert.equal(pop.working_age_by_tier.T0 + pop.youth + pop.elderly_disabled, region.population);
    assert.equal(opening.actors[region.id + "/carrier"].country_id, region.country);
  }
  const first = await simulateTurn(opening, january);
  closed(first);
  assert.ok(first.snapshot.actors["west/households"].tick_wage_income > 0);
  assert.ok(Math.abs(first.snapshot.units["west/industry/布/plant"].last_outputs["布"] - 500) < 1e-8);
  assert.equal(first.conservation["cash_err/P"], 0);
  assert.equal(first.conservation["cash_err/H"], 0);
  const [limited, borrowing] = first.snapshot.fiscal_reports;
  assert.equal(limited.fiscal_shortfall, 50);
  assert.equal(limited.spend_social_transfer, 0);
  assert.equal(borrowing.bonds_sold_market, 50);
  assert.ok(borrowing.spend_social_transfer > 0);
  let world = compactWorld(first.snapshot);
  for (let month = 2; month <= 12; month++) {
    const next = await simulateTurn(world, { ...january, start_date: "1912-" + String(month).padStart(2, "0") + "-01" });
    closed(next);
    if (month === 12) assert.equal(next.months[0].date, "1913-01-01");
    world = next.snapshot;
  }
  assert.equal(world.economy_month, 12);
  assert.equal(world.monetary.rates.P.effective_date, date);
});

test("财政命令限定本国受托账户及客体，政策变化走正式内核命令", async () => {
  const world = assemble();
  const seat = "government:AA/head", operator = "agent-AA", treasury = "AA/treasury";
  const grants = Object.values(world.mandates).filter(m => m.agent_id === treasury);
  assert.deepEqual(grants.map(m => m.action).sort(), ["set_policy_rate", "set_tax_rates", "update_budget_line"]);
  assert.ok(grants.every(g => g.principal_id === treasury && g.target_ref === "AA" && g.active));
  const authority = { seats: { [seat]: { operator_id: operator, actor_ids: [treasury], mandate_ids: grants.map(m => m.id) } } };
  const commands = [
    ["SetPolicyRate", "set_policy_rate", { policy_rate: 0.005 }],
    ["SetTaxRates", "set_tax_rates", { corporate_profit_tax: 0.2 }],
    ["UpdateBudgetLine", "update_budget_line", { kind: "social_transfer", monthly_cap: 0 }],
  ].map(([op_type, action, payload]) => ({
    cmd_id: action, op_type, payload, source_type: "seat_item", source_ruling_id: "confirm/" + action,
    apply_phase: "pre_stage1", quantity_policy: "strict", authority_claim: {
      operator_id: operator, seat_id: seat, actor_id: treasury, principal_id: treasury, target_id: "AA",
      mandate_id: "AA/" + action, effective_tick: 1,
    },
  }));
  const denied = structuredClone(commands);
  denied[0].authority_claim.target_id = "BB";
  await assert.rejects(simulateTurn(world, { ...january, authority, commands: denied }), /权源|不匹配/);
  const result = await simulateTurn(world, { ...january, authority, commands });
  assert.equal(result.receipts.length, 3);
  assert.ok(result.receipts.every(r => r.status === "applied"));
  assert.equal(result.snapshot.state_economy.AA.central_bank.policy_rate, 0.005);
  assert.equal(result.snapshot.state_economy.AA.tax_code.corporate_profit_tax, 0.2);
  assert.equal(result.snapshot.state_economy.AA.budget.lines[0].monthly_cap, 0);
  assert.equal(result.snapshot.state_economy.BB.central_bank.policy_rate, 0.008);
  closed(result);
});

test("共用一种货币时清算账户唯一，固定汇率按基准归一，日期来自本批资料", async () => {
  const shared = countries.map(c => ({ ...c, currency: "U" }));
  const world = assemble(shared, zones, "2000-02-29");
  assert.deepEqual(Object.keys(world.monetary.reserves), ["U"]);
  assert.equal(world.monetary.rates.U.rate, 1);
  assert.equal(world.monetary.rates.U.effective_date, "2000-02-29");
  assert.equal(world.market_zones.west.exchange_rate, 1);
  assert.ok(Object.values(world.actors).every(a => a.currency === "U"));
  const next = await simulateTurn(world, { ...january, start_date: "2000-02-29" });
  closed(next);
  assert.equal(next.months[0].date, "2000-03-29");
});

test("坏输入、同区重复行业、异名单位、缺失原料与同币不同汇率不会生成部分账本", () => {
  assert.equal(industrySchema.safeParse({ good: "棉", monthly_output: 100 }).success, true);
  for (const industry of [{ good: "原料", monthly_output: 0 }, { good: "__proto__", monthly_output: 1 },
    { good: "棉", monthly_output: 1, invented: 1 }, { good: "棉", monthly_output: 1, inputs: { 棉纱: -1 } }]) {
    assert.equal(industrySchema.safeParse(industry).success, false);
  }
  for (const fiscal of [{ monthly_budget: -1 }, { policy_rate: 0.26 }, { corporate_profit_tax: 0.81 }, { min_reserve_ratio: 1 }]) {
    assert.equal(fiscalSchema.safeParse(fiscal).success, false);
  }
  for (const [mutate, reason] of [
    [z => z[0].industries.push(z[0].industries[0]), /重复/],
    [z => { z[2].industries[0].unit = "斤"; }, /单位冲突/],
    [z => { z[0].industries[1].inputs = { 未知: 1 }; }, /缺少原料/],
    [z => { z[0].country = "BB"; }, /引用不一致/],
    [(_, w) => { w.market_zones.east.exchange_rate = 2; }, /汇率/],
  ]) {
    const world = geographicWorld(), regions = structuredClone(zones);
    mutate(regions, world);
    const previous = structuredClone(world);
    assert.throws(() => assembleEconomy(world, countries, regions, date), reason);
    assert.deepEqual(world, previous);
  }
});

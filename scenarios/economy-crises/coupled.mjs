import assert from "node:assert/strict";
import { newWorld } from "@worldsim/core";
import { runComparison } from "./campaign.mjs";
import { bank, commodity, household, mandate, organization, plant, zone } from "./fixtures.mjs";

const date = "1936-01-01";

export function coupledOpening() {
  const world = newWorld();
  zone(world, "home", "HOME", "A", { food: 0.8, steel: 10, materials: 2 });
  zone(world, "abroad", "ABROAD", "B", { food: 1, steel: 4, materials: 2 });
  for (const [good, price, tier] of [["food", 2, "L1"], ["steel", 10, "industrial"], ["materials", 2, "industrial"]]) {
    commodity(world, good, price, tier);
  }
  const workers = household(world, "workers", "home", 50, 3, { l1_per_capita: { food: 0.24 }, reinvestment_rate: 0.15 });
  const farmer = household(world, "farmer", "home", 1, 10, { l1_per_capita: { food: 0.25 }, inventory: { food: 1 } });
  plant(world, farmer, "food", 7);
  const builder = organization(world, "builder", "home", 10);
  const money = bank(world, "bank", "home", 200);
  money.reserve_ratio = 0;
  const steel = organization(world, "steel", "home", 90, { org_kind: "enterprises", industry_id: "steel",
    preferred_credit_pool_id: money.id, inventory: { materials: 80 } });
  const mill = plant(world, steel, "steel", 10, { pop_id: workers.id, requested_workers: 10,
    wage_per_hour: 3, signed_month: 0, contract_months: 2 });
  world.units[mill].expansion = { contractor: builder.id, material_per_capacity: { materials: 1 },
    cost_per_capacity: 4, months: 1, scale_fraction: 1, maintenance_per_capacity: 1, term_months: 2,
    work_per_capacity: 0.05, construction_wage: 0.25 };
  world.recipes[mill].flow_inputs = { materials: 1 };
  world.funds[mill].valuation_per_unit = 8;
  household(world, "owner-a", "home", 1, 26, { preferred_credit_pool_id: money.id, reinvestment_rate: 0.6 });
  household(world, "owner-b", "home", 1, 26, { preferred_credit_pool_id: money.id, reinvestment_rate: 0.6 });
  const metalWorker = organization(world, "steel-users", "home", 300);
  Object.assign(metalWorker, { actor_type: "external_market", buy_caps: { steel: 11 }, sell_offers: {}, remaining_season_quota: {} });
  const foreignFarmer = household(world, "foreign-farmer", "abroad", 1, 10, { l1_per_capita: { food: 0.25 } });
  plant(world, foreignFarmer, "food", 3);
  organization(world, "local-reserve", "home", 0, { org_kind: "fx_reserve" });
  organization(world, "foreign-reserve", "abroad", 12, { org_kind: "fx_reserve" });
  organization(world, "treasury", "home", 75, { org_kind: "state", isolated_reserves: { food: 24 } });
  mandate(world, "public-stock", "treasury", "reserve_release", "treasury");
  organization(world, "carrier", "home", 0);
  world.transport_links.channel = { id: "channel", from_zone_id: "abroad", to_zone_id: "home", carrier_org_id: "carrier",
    customs_org_id: null, phys_capacity: 12, unit_freight_cost: 0.25, unit_tariff: 0, transit_delay: 0, in_transit: [], last_flow: {} };
  mandate(world, "open-channel", "carrier", "transit_pass", "channel");
  world.monetary = {
    version: "fixed-v1", reference_currency: "A",
    currencies: { A: { name: "A", decimals: 3, opening_rate: 1 }, B: { name: "B", decimals: 3, opening_rate: 1 } },
    rates: { A: { rate: 1, version: "A-0", effective_date: date, source: "耦合期初" },
      B: { rate: 1, version: "B-0", effective_date: date, source: "耦合期初" } },
    reserves: { A: "local-reserve", B: "foreign-reserve" },
  };
  return world;
}

const restriction = {
  ltv_limit: 0.1,
  labor_market: { minimum_wages: { home: 1 } },
  inventory_tax: { rate: 0.1, recipient: "treasury" },
  ban_portfolio_exchange: true,
  reserves: [{ mandate_id: "public-stock", good_id: "food", trigger_satisfaction: 0.85,
    trigger_price_ratio: 1.25, maximum_release: 4, share: 1 }],
};

export async function verifyCoupled() {
  const summarize = preview => {
    const world = preview.snapshot;
    return {
      months: preview.months,
      investments: world.op_log.filter(op => op.op_type === "HouseholdInvestment"),
      liquidation: world.op_log.filter(op => op.op_type === "BatchLiquidation"),
      inventoryOrders: world.op_log.filter(op => op.op_type === "HouseholdInventoryOrder"),
      quantities: world.l1_breakdown_logs.filter(row => row.pop_id === "workers"),
      reserve: world.actors["foreign-reserve"].cash,
      publicFood: world.actors.treasury.isolated_reserves.food,
      stockTax: preview.journal.filter(row => row.category === "tax" && row.payee === "treasury" && row.reference === "food")
        .reduce((sum, row) => sum + row.qty, 0),
      bankEquity: world.actors.bank.capital_equity,
      openingPlantCapacity: Object.values(world.funds).find(asset => asset.operator_id === "steel" && !asset.batch_unit_id)?.capacity,
      construction: world.op_log.filter(op => op.op_type === "ConstructionWork"),
      grainHeld: ["owner-a", "owner-b"].map(id => world.actors[id].trading_inventory?.food ?? 0),
      steelPrices: world.market_zones.home.price_history.map(row => row.steel),
      foodPrices: world.market_zones.home.price_history.map(row => row.food),
      issuedLoans: preview.journal.filter(row => row.category === "loan_origination"),
      releases: preview.receipts,
    };
  };
  const { stressed, control } = await runComparison(coupledOpening(), date, 1, {}, { policies: restriction },
    { monthsPerTurn: 3, rulesVersion: "dynamic-market-v2", summarize });
  const [free] = stressed;
  const [regulated] = control;
  for (const branch of [free, regulated]) {
    assert.deepEqual(branch.months.map(row => row.date), ["1936-02-01", "1936-03-01", "1936-04-01"]);
    for (const { conservation } of branch.months) {
      for (const metric of ["base_cash_err", "flow_err", "contract_err", "net_fin_err", "actor_cf_err"]) {
        assert.equal(conservation[metric], 0);
      }
    }
    assert.ok(Number.isFinite(branch.bankEquity));
  }
  const badDebt = branch => branch.liquidation.reduce((total, row) => total + row.payload.written_off, 0);
  assert.ok(badDebt(free) >= 30);
  assert.ok(badDebt(regulated) < badDebt(free) / 2);
  assert.ok(free.openingPlantCapacity > 0);
  assert.ok(free.construction.some(row => row.payload.worked > 0 && row.payload.completed === row.payload.required));
  assert.ok(free.steelPrices.at(-1) < free.steelPrices[0] / 2);
  for (const owner of ["owner-a", "owner-b"]) {
    assert.ok(free.investments.some(row => row.actor_id === owner && row.op_id.startsWith("BATCH/1/")));
    assert.ok(free.inventoryOrders.some(row => row.actor_id === owner && row.payload.month > 1 &&
      row.payload.expected_return >= row.payload.visible_industry_return));
  }
  assert.ok(free.grainHeld.every(qty => qty > 0));
  assert.ok(free.quantities[1].satisfaction_ratio < 0.7);
  assert.ok(regulated.quantities[2].satisfaction_ratio - free.quantities[2].satisfaction_ratio >= 0.2);
  assert.ok(regulated.publicFood < free.publicFood);
  assert.ok(regulated.stockTax > 0);
  assert.ok(regulated.bankEquity > free.bankEquity);
  return { free, regulated };
}

export async function verifyDynamicLeverage() {
  const results = [];
  for (const openingEquity of [26, 25, 27]) {
    const world = coupledOpening();
    const legacyFund = Object.values(world.funds).find(asset => asset.operator_id === "steel");
    const survivor = household(world, "surviving-capital", "home", 1, 120, { reinvestment_rate: 0 });
    legacyFund.owner_id = survivor.id;
    world.actors["owner-a"].cash = openingEquity;
    world.actors["owner-b"].cash = openingEquity;
    const policy = { fx_market: { regime: "fixed" }, ban_inventory_investment: true };
    const { stressed: [free], control: [limited] } = await runComparison(world, date, 1, { policies: policy },
      { policies: { ...policy, ltv_limit: 0 } }, { monthsPerTurn: 3, rulesVersion: "dynamic-market-v2" });
    const auctions = free.snapshot.op_log.filter(row => row.op_type === "BatchLiquidation");
    assert.ok(auctions.length >= 2);
    const merged = auctions.find(row => row.payload.buyer === survivor.id);
    assert.ok(merged && merged.payload.recovered > 0 && merged.payload.written_off > 0);
    assert.equal(free.snapshot.funds[merged.payload.fund_id].owner_id, survivor.id);
    assert.ok(free.journal.some(row => row.type === "money" && row.reference === merged.payload.loan_id && row.payer === survivor.id));
    assert.equal(free.snapshot.funds[legacyFund.id].owner_id, survivor.id);
    assert.ok(free.snapshot.funds[legacyFund.id].capacity > 0 && free.snapshot.actors.steel.control_blocks[survivor.id] > 0);
    assert.ok(!limited.snapshot.op_log.some(row => row.op_type === "BatchLiquidation"));
    results.push({ openingEquity, acquisitions: auctions.filter(row => row.payload.buyer === survivor.id).length,
      bankLoss: auctions.reduce((sum, row) => sum + row.payload.written_off, 0) });
  }
  return results;
}

export async function verifyDisclosedConstruction() {
  const options = { monthsPerTurn: 3, rulesVersion: "dynamic-market-v2" };
  const rules = { policies: { ban_inventory_investment: true, fx_market: { regime: "fixed" } } };
  const opening = coupledOpening();
  const { stressed: [opaque] } = await runComparison(opening, date, 1, rules, rules, options);
  const disclosedOpening = coupledOpening();
  mandate(disclosedOpening, "registry", "treasury", "construction_disclosure", "home");
  disclosedOpening.mandates.registry.params.delay_months = 0;
  const { stressed: [disclosed] } = await runComparison(disclosedOpening, date, 1, rules, rules, options);
  const simultaneous = preview => preview.snapshot.op_log.filter(row => row.op_type === "HouseholdInvestment" && row.payload.month === 1);
  assert.ok(simultaneous(opaque).some(row => row.actor_id === "owner-a"));
  assert.ok(simultaneous(opaque).some(row => row.actor_id === "owner-b"));
  const size = rows => rows.reduce((total, row) => total + row.payload.quantity, 0);
  assert.ok(size(simultaneous(disclosed)) < size(simultaneous(opaque)));
}

export async function verifyNamedFirmSpinout() {
  const world = coupledOpening();
  world.economy_month = 0;
  const factory = organization(world, "independent-steel", "home", 0);
  const plant = Object.values(world.units).find(unit => unit.operator_id === "steel");
  const fund = world.funds[plant.bound_fund_ids[0]];
  const amendment = { kind: "industry_spinout", source: "产权及运营授权演练", reason: "登记有独立决策权限的具名企业",
    pool_id: "steel", enterprise_id: factory.id, unit_ids: [plant.id], cash: 20, inventory: { materials: 30 } };
  const controls = { policies: { ban_inventory_investment: true, ban_portfolio_exchange: true, ltv_limit: 0 } };
  for (const id of ["owner-a", "owner-b", "workers", "farmer"]) world.actors[id].reinvestment_rate = 0;
  const { stressed: [settled] } = await runComparison(world, date, 1, controls, controls,
    { rulesVersion: "dynamic-market-v2", amendment });
  assert.equal(settled.snapshot.units[plant.id].operator_id, factory.id);
  assert.equal(settled.snapshot.funds[fund.id].operator_id, factory.id);
  assert.equal(settled.snapshot.funds[fund.id].owner_id, fund.owner_id);
  assert.equal(settled.snapshot.actors[factory.id].industry_id, "steel");
  assert.equal(Object.values(settled.snapshot.funds).filter(asset => asset.fund_type === fund.fund_type).length, 1);
}

export async function verifyDynamicReserveRequirement() {
  const world = coupledOpening();
  world.actors.bank.cash = world.actors.bank.capital_equity = 18;
  const fixed = { fx_market: { regime: "fixed" } };
  const { stressed: [unrestricted], control: [regulated] } = await runComparison(world, date, 1,
    { policies: fixed }, { policies: { ...fixed, minimum_reserve_ratio: { bank: 0.9 } } }, { rulesVersion: "dynamic-market-v2" });
  const funded = preview => preview.journal.filter(event => event.type === "money" && event.category === "loan_origination")
    .reduce((sum, row) => sum + row.qty, 0);
  assert.ok(funded(unrestricted) > 40);
  assert.ok(funded(regulated) > 0 && funded(regulated) <= 20 + 1e-6);
  assert.equal(regulated.snapshot.actors.bank.reserve_ratio, 0);
  assert.equal(regulated.conservation.contract_err, 0);
}

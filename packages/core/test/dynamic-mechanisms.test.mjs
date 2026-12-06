import test from "node:test";
import assert from "node:assert/strict";
import { newWorld, simulateTurn } from "../dist/index.js";
import { bank, commodity, household, mandate, organization, plant, zone } from "../../../scenarios/economy-crises/fixtures.mjs";

const START_DATE = "1936-01-01";
const DYNAMIC = "dynamic-market-v2";

function addMonetary(world, currencies = ["A"]) {
  world.monetary = {
    version: "fixed-v1",
    reference_currency: currencies[0],
    currencies: Object.fromEntries(currencies.map(code => [code, { name: code, decimals: 2, opening_rate: 1 }])),
    rates: Object.fromEntries(currencies.map(code => [code, { rate: 1, version: `${code}-0`, effective_date: START_DATE, source: "test" }])),
    reserves: Object.fromEntries(currencies.map(code => [code, `reserve-${code}`])),
  };
  for (const code of currencies) {
    const z = Object.values(world.market_zones).find(item => item.currency === code);
    if (z && !world.actors[`reserve-${code}`]) {
      organization(world, `reserve-${code}`, z.id, 100, { org_kind: "fx_reserve" });
    }
  }
}

function assertCleanConservation(preview) {
  for (const month of preview.months ?? [{ conservation: preview.conservation }]) {
    for (const metric of ["base_cash_err", "flow_err", "contract_err", "net_fin_err", "actor_cf_err", "pool_gap"]) {
      assert.ok(Math.abs(month.conservation[metric] ?? 0) < 1e-6, `${metric}=${month.conservation[metric]}`);
    }
  }
}

test("动态模式全链路最小货币单位定点记账与多地点/在途存货成本分账对账", async () => {
  const world = newWorld();
  zone(world, "home", "HOME", "A", { ore: 2, steel: 10, food: 2 });
  zone(world, "abroad", "ABROAD", "A", { ore: 1, steel: 10, food: 2 });
  world.nodes["home-east"] = { id: "home-east", name: "Home East", country_id: "HOME", market_zone_id: "home" };
  world.nodes["home-west"] = { id: "home-west", name: "Home West", country_id: "HOME", market_zone_id: "home" };
  commodity(world, "ore", 2, "industrial");
  commodity(world, "steel", 10, "industrial");
  commodity(world, "food", 2, "L1");
  addMonetary(world, ["A"]);

  const pool = bank(world, "bank", "home", 100);
  pool.deposit_interest_rate = 0.03;
  pool.base_interest_rate = 0.05;
  // 3 equal depositors so 0.01-grid largest-remainder allocation is exercised
  for (const id of ["dep-1", "dep-2", "dep-3"]) {
    const dep = household(world, id, "home", 1, 10, { preferred_credit_pool_id: pool.id, reinvestment_rate: 0 });
    dep.deposits[pool.id] = 33.33;
    pool.deposits_in[id] = 33.33;
    pool.cash += 33.33;
  }
  const workers = household(world, "workers", "home", 20, 20, { l1_per_capita: { food: 0.2 }, reinvestment_rate: 0 });
  const firm = organization(world, "multi-site", "home", 80, {
    org_kind: "enterprise", preferred_credit_pool_id: pool.id,
    inventory: { ore: 10 },
  });
  // Two plants in two different nodes under one enterprise
  const eastUnit = plant(world, firm, "steel", 5, {
    pop_id: workers.id, requested_workers: 5, wage_per_hour: 1.337, signed_month: 0, contract_months: 6,
  });
  world.units[eastUnit].node_id = "home-east";
  world.funds[eastUnit].node_id = "home-east";
  world.recipes[eastUnit].flow_inputs = { ore: 1 };
  const westUnit = "multi-site-west-plant";
  world.funds[westUnit] = { ...structuredClone(world.funds[eastUnit]), id: westUnit, node_id: "home-west" };
  world.units[westUnit] = {
    ...structuredClone(world.units[eastUnit]), id: westUnit, node_id: "home-west", bound_fund_ids: [westUnit],
    labor_bindings: [{ ...structuredClone(world.units[eastUnit].labor_bindings[0]), id: "employment-west" }],
  };

  // Delayed ore shipment in transit to firm
  const carrier = organization(world, "carrier", "home", 0);
  const supplier = organization(world, "abroad-mine", "abroad", 0, { inventory: { ore: 20 }, market_min_prices: { ore: 1 } });
  world.transport_links.sea = {
    id: "sea", from_zone_id: "abroad", to_zone_id: "home", carrier_org_id: carrier.id, customs_org_id: null,
    phys_capacity: 50, unit_freight_cost: 0.25, unit_tariff: 0, transit_delay: 1, in_transit: [], last_flow: {},
  };
  mandate(world, "sea-pass", carrier.id, "transit_pass", "sea");
  // Add an interest-bearing loan so bank earns interest and distributes deposit interest across 3 depositors
  pool.loans_out["LN-bank-0001"] = {
    loan_id: "LN-bank-0001", borrower_id: firm.id, principal: 50, interest_rate: 0.06, is_working_capital: false,
    originated_tick: 0, term_ticks: 12, amortization_rate: 0.1, priority: 1, overdue_ticks: 0, overdue_threshold: 2,
    resolution_rule: "bankruptcy_writeoff", collateral_fund_id: null, guarantor_id: null,
  };
  firm.loans[pool.id] = 50;
  pool.capital_equity += 50;
  pool.next_loan_seq = 2;

  const res = await simulateTurn(world, { economy_version: DYNAMIC, start_date: START_DATE, months: 1 });
  assertCleanConservation(res);

  // Verify fixed-point quantization on wages, loan service, deposit interest
  const moneyEvents = res.journal.filter(entry => entry.type === "money" && ["wage", "loan_interest", "loan_repayment", "deposit_interest"].includes(entry.category));
  assert.ok(moneyEvents.length > 0);
  for (const event of moneyEvents) {
    assert.ok(Number.isInteger(event.minor_units), `minor_units should be integer for ${event.category}: ${event.minor_units}`);
    assert.ok(Math.abs(event.qty - event.minor_units / 100) < 1e-9, `qty ${event.qty} not on 0.01 grid`);
  }

  // Verify multi-node location inventory sub-ledger
  const firmAfter = res.snapshot.actors[firm.id];
  const locCosts = firmAfter.location_inventory_costs ?? {};
  assert.ok((locCosts["home-east"]?.inventory?.steel ?? 0) > 0, "home-east should track steel cost");
  assert.ok((locCosts["home-west"]?.inventory?.steel ?? 0) > 0, "home-west should track steel cost");
  const actorRow = res.accounts.actors.find(row => row.actor_id === firm.id);
  assert.ok(actorRow && typeof actorRow.in_transit_inventory_cost === "number");
  assert.ok(actorRow.in_transit_inventory_cost > 0, "delayed ore purchase should show in_transit_inventory_cost");
  assert.ok(actorRow.inventory_cost_by_location["home-east"] > 0 && actorRow.inventory_cost_by_location["home-west"] > 0);
  assert.ok(supplier.id === "abroad-mine");
});

test("内生阶级资本门槛：底层工人仅储蓄不建钢厂，富余资产阶级执行实业投资", async () => {
  const world = newWorld();
  zone(world, "home", "HOME", "A", { food: 2, steel: 12, materials: 2 });
  commodity(world, "food", 2, "L1");
  commodity(world, "steel", 12, "industrial");
  commodity(world, "materials", 2, "industrial");
  addMonetary(world, ["A"]);

  const pool = bank(world, "bank", "home", 300);
  pool.reserve_ratio = 0.05;
  pool.deposit_interest_rate = 0.01;
  const builder = organization(world, "builder", "home", 20);
  const workers = household(world, "workers", "home", 100, 60, {
    l1_per_capita: { food: 0.2 }, preferred_credit_pool_id: pool.id, reinvestment_rate: 0.5,
  });
  const capitalists = household(world, "capitalists", "home", 2, 120, {
    l1_per_capita: { food: 0.2 }, preferred_credit_pool_id: pool.id, reinvestment_rate: 0.6,
  });
  const steel = organization(world, "steel", "home", 100, {
    org_kind: "enterprises", industry_id: "steel", preferred_credit_pool_id: pool.id, inventory: { materials: 100 },
  });
  const mill = plant(world, steel, "steel", 10, {
    pop_id: workers.id, requested_workers: 10, wage_per_hour: 2, signed_month: 0, contract_months: 6,
  });
  world.units[mill].expansion = {
    contractor: builder.id, material_per_capacity: { materials: 1 }, cost_per_capacity: 4, months: 1,
    scale_fraction: 1, maintenance_per_capacity: 0.5, term_months: 6, work_per_capacity: 0.05, construction_wage: 0.2,
  };
  world.recipes[mill].flow_inputs = { materials: 1 };
  world.funds[mill].valuation_per_unit = 8;
  const buyer = organization(world, "steel-buyer", "home", 500);
  Object.assign(buyer, { actor_type: "external_market", buy_caps: { steel: 30 }, sell_offers: {}, remaining_season_quota: {} });
  organization(world, "farm", "home", 0, { org_kind: "enterprises", industry_id: "food", inventory: { food: 100 }, market_min_prices: { food: 2 } });

  const res = await simulateTurn(world, { economy_version: DYNAMIC, start_date: START_DATE, months: 1 });
  assertCleanConservation(res);

  const investments = res.snapshot.op_log.filter(op => op.op_type === "HouseholdInvestment");
  assert.ok(investments.some(op => op.actor_id === capitalists.id), "wealthy capitalists should invest in steel expansion");
  assert.ok(!investments.some(op => op.actor_id === workers.id), "poor workers must NOT build steel plants");
  assert.ok(!res.snapshot.op_log.some(op => op.actor_id === workers.id && (op.op_type === "HouseholdInventoryOrder" || op.op_type === "HouseholdExchange")));
  assert.ok(res.journal.some(j => j.type === "money" && j.category === "deposit_placement" && j.payer === workers.id && j.qty > 0));
  assert.ok((res.snapshot.actors[workers.id].deposits[pool.id] ?? 0) > 0, "workers with spare cash should only place bank deposits");
});

test("存量老厂顺周期重估 + 破产清算向外部现金买家开放竞拍并改写控制权", async () => {
  const world = newWorld();
  zone(world, "home", "HOME", "A", { food: 1, steel: 10, materials: 2 });
  commodity(world, "food", 1, "L1");
  commodity(world, "steel", 10, "industrial");
  commodity(world, "materials", 2, "industrial");
  addMonetary(world, ["A"]);

  const pool = bank(world, "bank", "home", 200);
  pool.reserve_ratio = 0;
  const builder = organization(world, "builder", "home", 10);
  const workers = household(world, "workers", "home", 50, 50, { l1_per_capita: { food: 0.2 }, reinvestment_rate: 0 });
  const steel = organization(world, "steel", "home", 90, {
    org_kind: "enterprises", industry_id: "steel", preferred_credit_pool_id: pool.id, inventory: { materials: 80 },
  });
  const mill = plant(world, steel, "steel", 10, {
    pop_id: workers.id, requested_workers: 10, wage_per_hour: 3, signed_month: 0, contract_months: 6,
  });
  world.units[mill].expansion = {
    contractor: builder.id, material_per_capacity: { materials: 1 }, cost_per_capacity: 4, months: 1,
    scale_fraction: 1, maintenance_per_capacity: 1, term_months: 2, work_per_capacity: 0.05, construction_wage: 0.25,
  };
  world.recipes[mill].flow_inputs = { materials: 1 };
  world.funds[mill].valuation_per_unit = 8;
  // Legacy plant starts WITHOUT replacement_value!
  assert.equal(world.funds[mill].replacement_value, undefined);

  household(world, "owner-a", "home", 1, 20, { preferred_credit_pool_id: pool.id, reinvestment_rate: 0.6 });
  household(world, "owner-b", "home", 1, 20, { preferred_credit_pool_id: pool.id, reinvestment_rate: 0.6 });
  // External vulture capitalist owns ZERO steel funds at opening and does not invest in Month 1 (reinvestment_rate: 0)
  const vulture = household(world, "vulture-capital", "home", 1, 150, { reinvestment_rate: 0 });
  const steelUsers = organization(world, "steel-users", "home", 300);
  Object.assign(steelUsers, { actor_type: "external_market", buy_caps: { steel: 11 }, sell_offers: {}, remaining_season_quota: {} });
  organization(world, "grain-seller", "home", 0, { inventory: { food: 100 }, market_min_prices: { food: 1 } });

  const res = await simulateTurn(world, {
    economy_version: DYNAMIC, start_date: START_DATE, months: 3,
    policies: { fx_market: { regime: "fixed" }, ban_inventory_investment: true },
  });
  assertCleanConservation(res);

  // 1. Legacy opening plant dynamically revalued downward during steel glut
  const legacyAfter = res.snapshot.funds[mill];
  assert.ok(legacyAfter.replacement_value !== undefined, "legacy plant should initialize replacement_value");
  assert.ok(legacyAfter.valuation_per_unit < 8, `legacy valuation should revalue down during glut, got ${legacyAfter.valuation_per_unit}`);

  // 2. External vulture capitalist wins bankrupt batch auction and gains steel control_blocks
  const auctions = res.snapshot.op_log.filter(op => op.op_type === "BatchLiquidation");
  assert.ok(auctions.length >= 1, "should have defaulted batch liquidations");
  const won = auctions.find(op => op.payload.buyer === vulture.id);
  assert.ok(won, "external cash buyer should win bankrupt batch auction");
  assert.ok(won.payload.offers >= 1 && won.payload.recovered > 0 && won.payload.written_off > 0);
  assert.equal(res.snapshot.funds[won.payload.fund_id].owner_id, vulture.id);
  assert.ok((res.snapshot.actors[steel.id].control_blocks?.[vulture.id] ?? 0) > 0, "external winner should appear in control_blocks");
});

test("银行挤兑、停兑冻结存款与健康第三方企业信贷传染（对比存款保险分支）", async () => {
  function bankCrisisOpening() {
    const world = newWorld();
    zone(world, "home", "HOME", "A", { goods: 10, food: 1 });
    commodity(world, "goods", 10, "L2");
    commodity(world, "food", 1, "L1");
    addMonetary(world, ["A"]);

    // Fractional reserve bank: cash=25, deposits=100, loans=90 -> capital_equity=15
    const pool = bank(world, "bank", "home", 25);
    pool.reserve_ratio = 0.1;
    pool.min_capital_ratio = 0.08;
    pool.capital_equity = 15;

    const saverA = household(world, "saver-a", "home", 1, 0, { reinvestment_rate: 0 });
    const saverB = household(world, "saver-b", "home", 1, 0, { reinvestment_rate: 0 });
    // Healthy firm operates on bank deposits + working-capital credit (zero vault cash of its own)
    const healthy = organization(world, "healthy-firm", "home", 0, {
      org_kind: "enterprise", preferred_credit_pool_id: pool.id,
    });
    const workers = household(world, "workers", "home", 20, 10, { l1_per_capita: { food: 0.2 }, reinvestment_rate: 0 });
    organization(world, "food-vendor", "home", 0, { inventory: { food: 200 }, market_min_prices: { food: 1 } });

    // Deposits totaling 100 across saver-a (40), saver-b (40), healthy-firm (20)
    for (const [actor, dep] of [[saverA, 40], [saverB, 40], [healthy, 20]]) {
      actor.deposits[pool.id] = dep;
      pool.deposits_in[actor.id] = dep;
    }

    // Insolvent borrower defaults in Month 1 (loan=40, overdue_threshold=1, cash=0) -> wipes out bank equity (15 - 40 = -25 -> haircut!)
    const badFirm = organization(world, "bad-firm", "home", 0);
    // Healthy borrower owes 50 long-term performing loan (to balance sheet: 25 cash + 90 loans - 100 deposits = 15 equity)
    const steadyBorrower = organization(world, "steady-borrower", "home", 100);
    pool.loans_out["LN-bank-0001"] = {
      loan_id: "LN-bank-0001", borrower_id: badFirm.id, principal: 40, interest_rate: 0.05, is_working_capital: true,
      originated_tick: 0, term_ticks: 1, amortization_rate: 1, priority: 1, overdue_ticks: 0, overdue_threshold: 1,
      resolution_rule: "bankruptcy_writeoff", collateral_fund_id: null, guarantor_id: null,
    };
    pool.loans_out["LN-bank-0002"] = {
      loan_id: "LN-bank-0002", borrower_id: steadyBorrower.id, principal: 50, interest_rate: 0.01, is_working_capital: false,
      originated_tick: 0, term_ticks: 12, amortization_rate: 0.05, priority: 1, overdue_ticks: 0, overdue_threshold: 4,
      resolution_rule: "bankruptcy_writeoff", collateral_fund_id: null, guarantor_id: null,
    };
    badFirm.loans[pool.id] = 40;
    steadyBorrower.loans[pool.id] = 50;
    pool.next_loan_seq = 3;

    // Healthy firm needs its bank deposits to hire workers (bill = 20/month); buyers also settle via bank deposits!
    const u = plant(world, healthy, "goods", 10, {
      pop_id: workers.id, requested_workers: 10, wage_per_hour: 2, signed_month: 0, contract_months: 6,
    });
    world.units[u].wage_regime = "working_capital";
    world.units[u].credit_pool_id = pool.id;

    const ext = organization(world, "goods-buyers", "home", 0);
    Object.assign(ext, { actor_type: "external_market", buy_caps: { goods: 30 }, sell_offers: {}, remaining_season_quota: {} });
    ext.deposits[pool.id] = 200;
    pool.deposits_in[ext.id] = 200;
    pool.cash += 20;
    pool.loans_out["LN-bank-0003"] = {
      loan_id: "LN-bank-0003", borrower_id: steadyBorrower.id, principal: 180, interest_rate: 0.005, is_working_capital: false,
      originated_tick: 0, term_ticks: 24, amortization_rate: 0.01, priority: 1, overdue_ticks: 0, overdue_threshold: 4,
      resolution_rule: "bankruptcy_writeoff", collateral_fund_id: null, guarantor_id: null,
    };
    steadyBorrower.loans[pool.id] = 230;
    pool.next_loan_seq = 4;
    return world;
  }

  const runBranch = await simulateTurn(bankCrisisOpening(), {
    economy_version: DYNAMIC, start_date: START_DATE, months: 3,
    policies: { fx_market: { regime: "fixed" } },
  });
  const insuredBranch = await simulateTurn(bankCrisisOpening(), {
    economy_version: DYNAMIC, start_date: START_DATE, months: 3,
    policies: { fx_market: { regime: "fixed" }, deposit_insurance: true },
  });
  assertCleanConservation(runBranch);
  assertCleanConservation(insuredBranch);

  // Laissez-faire branch: bad-firm defaults -> haircut -> bank run -> bank suspension -> healthy-firm output collapses!
  assert.ok(runBranch.snapshot.op_log.some(op => op.op_type === "DepositHaircut"), "insolvent bank should haircut deposits");
  const runEvent = runBranch.snapshot.op_log.find(op => op.op_type === "BankRun" && op.payload.suspended === true);
  assert.ok(runEvent, "depositors should trigger run & suspend bank");
  assert.equal(runEvent.payload.remaining_cash, 0, "vault cash should be drained to zero during the run");
  assert.ok(runBranch.snapshot.op_log.some(op => op.op_type === "BankSuspension"));
  assert.equal(runBranch.snapshot.actors.bank.liquidity_suspended, true);

  // Deposit insurance branch: no bank run, no suspension, healthy-firm produces strictly more goods in month 3
  assert.ok(!insuredBranch.snapshot.op_log.some(op => op.op_type === "BankRun"), "deposit insurance should prevent panic run");
  assert.ok(!insuredBranch.snapshot.actors.bank.liquidity_suspended);
  const runOutput = Object.values(runBranch.snapshot.units)[0].last_scale;
  const insuredOutput = Object.values(insuredBranch.snapshot.units)[0].last_scale;
  assert.ok(insuredOutput > runOutput, `insured firm output (${insuredOutput}) should exceed bank-run contagion output (${runOutput})`);
});

test("跨区空间套利：资产阶级资本低买高卖跨越 1 月运期获利并缓解高价区口粮短缺", async () => {
  function arbOpening(enableMerchant) {
    const world = newWorld();
    zone(world, "cheap", "HOME", "A", { grain: 2 });
    zone(world, "dear", "HOME", "A", { grain: 9 });
    commodity(world, "grain", 2, "L1");
    addMonetary(world, ["A"]);

    // Cheap zone has abundant grain supply at price 2
    organization(world, "cheap-farm", "cheap", 0, { inventory: { grain: 100 }, market_min_prices: { grain: 2 } });
    // Dear zone has only 2 units of expensive local grain and 10 consumers needing 10 grain/month
    organization(world, "dear-hoarder", "dear", 0, { inventory: { grain: 2 }, market_min_prices: { grain: 9 } });
    household(world, "consumers", "dear", 10, 200, { l1_per_capita: { grain: 1 }, reinvestment_rate: 0 });
    // Merchant capitalist in dear zone (no local food need, steady price history -> localMomentum <= 0)
    household(world, "merchant", "dear", 1, 100, { reinvestment_rate: enableMerchant ? 0.8 : 0 });

    const carrier = organization(world, "carrier", "dear", 0);
    // 1-month transit delay: spot L1 consumers (restock_within_ticks: 0) CANNOT directly buy from cheap zone!
    world.transport_links.rail = {
      id: "rail", from_zone_id: "cheap", to_zone_id: "dear", carrier_org_id: carrier.id, customs_org_id: null,
      phys_capacity: 50, unit_freight_cost: 1, unit_tariff: 0, transit_delay: 1, in_transit: [], last_flow: {},
    };
    mandate(world, "rail-pass", carrier.id, "transit_pass", "rail");
    return world;
  }

  const withArb = await simulateTurn(arbOpening(true), {
    economy_version: DYNAMIC, start_date: START_DATE, months: 3,
    policies: { fx_market: { regime: "fixed" } },
  });
  const withoutArb = await simulateTurn(arbOpening(false), {
    economy_version: DYNAMIC, start_date: START_DATE, months: 3,
    policies: { fx_market: { regime: "fixed" } },
  });
  assertCleanConservation(withArb);
  assertCleanConservation(withoutArb);

  // Merchant placed cross-zone spatial arbitrage order and shipped cheap grain across the delayed link
  const arbOrders = withArb.snapshot.op_log.filter(op => op.op_type === "HouseholdInventoryOrder" && op.payload.arbitrage_source_zone === "cheap");
  assert.ok(arbOrders.length >= 1, "merchant should submit spatial arbitrage order sourcing from cheap zone");
  assert.ok(withArb.logistics.dispatches.some(d => d.origin_zone === "cheap" && d.target_zone === "dear" && d.owner_id === "merchant"));
  assert.equal(withoutArb.logistics.dispatches.length, 0, "without merchant arbitrage, 1-month delayed rail stays unused by spot L1 buyers");

  // Consumers in dear zone get much higher L1 satisfaction in month 2-3 thanks to merchant arbitrage!
  const avgSat = preview => preview.snapshot.l1_breakdown_logs.filter(r => r.pop_id === "consumers")
    .reduce((s, r) => s + r.satisfaction_ratio, 0) / 3;
  assert.ok(avgSat(withArb) > avgSat(withoutArb) + 0.3, `arbitrage should raise satisfaction: ${avgSat(withArb)} vs ${avgSat(withoutArb)}`);

  // Merchant realizes real net wealth gain (cash + trading inventory + in-transit acquisition cost > opening 100)
  const m = withArb.snapshot.actors.merchant;
  const inTransitValue = withArb.snapshot.transport_links.rail.in_transit
    .filter(b => b.owner_id === "merchant").reduce((s, b) => s + (b.acquisition_cost ?? 0), 0);
  const endWealth = m.cash + (m.trading_inventory?.grain ?? 0) * withArb.snapshot.market_zones.dear.prices.grain + inTransitValue;
  assert.ok(endWealth > 105, `merchant should earn real arbitrage profit: ending wealth ${endWealth}`);
});

test("劳动力买方垄断集中度 HHI：单一寡头压低续约工资且紧缺时不自我抬价", async () => {
  function laborWorld(employerCount, totalRequested, openingWage) {
    const world = newWorld();
    zone(world, "town", "HOME", "A", { grain: 4, goods: 10 });
    commodity(world, "grain", 4, "L1");
    commodity(world, "goods", 10, "L2");
    household(world, "workers", "town", 20, 20, { l1_per_capita: { grain: 0.5 }, reinvestment_rate: 0 });
    const perFirm = totalRequested / employerCount;
    for (let i = 0; i < employerCount; i++) {
      const firm = organization(world, `firm-${i}`, "town", 200);
      plant(world, firm, "goods", perFirm, {
        pop_id: "workers", requested_workers: perFirm, wage_per_hour: openingWage, renew_from_tick: 1,
      });
    }
    return world;
  }

  // Case 1: Labor surplus (jobRatio = 15 / 20 = 0.75) -> monopsony (1 firm, HHI=1) depresses wage strictly below competitive (5 firms, HHI=0.2)
  const monoSurplus = await simulateTurn(laborWorld(1, 15, 4), { policies: { labor_market: {} } });
  const compSurplus = await simulateTurn(laborWorld(5, 15, 4), { policies: { labor_market: {} } });
  const monoWageSurplus = Object.values(monoSurplus.snapshot.units)[0].labor_bindings[0].wage_per_hour;
  const compWageSurplus = Object.values(compSurplus.snapshot.units)[0].labor_bindings[0].wage_per_hour;
  assert.ok(monoWageSurplus < compWageSurplus * 0.85, `monopsony wage (${monoWageSurplus}) should be much lower than competitive (${compWageSurplus})`);

  // Case 2: Labor shortage (jobRatio = 30 / 20 = 1.5) -> 5 competing firms bid wage UP above 3, single monopsonist does NOT bid against itself
  const monoShortage = await simulateTurn(laborWorld(1, 30, 3), { policies: { labor_market: {} } });
  const compShortage = await simulateTurn(laborWorld(5, 30, 3), { policies: { labor_market: {} } });
  const monoWageShortage = Object.values(monoShortage.snapshot.units)[0].labor_bindings[0].wage_per_hour;
  const compWageShortage = Object.values(compShortage.snapshot.units)[0].labor_bindings[0].wage_per_hour;
  assert.equal(monoWageShortage, 3, "single monopsonist must not bid wages up against itself");
  assert.ok(compWageShortage > 4, `5 competing firms should bid wage up sharply, got ${compWageShortage}`);

  // Case 3: Industry pool (enterprises) with concentrated control_blocks (HHI=1) vs dispersed (HHI=0)
  function poolWorld(blocks) {
    const world = newWorld();
    zone(world, "town", "HOME", "A", { grain: 4, goods: 10 });
    commodity(world, "grain", 4, "L1");
    commodity(world, "goods", 10, "L2");
    household(world, "workers", "town", 20, 20, { l1_per_capita: { grain: 0.5 }, reinvestment_rate: 0 });
    household(world, "tycoon", "town", 1, 100, { reinvestment_rate: 0 });
    const poolOrg = organization(world, "industry-pool", "town", 200, {
      org_kind: "enterprises", industry_id: "goods", control_blocks: blocks,
    });
    plant(world, poolOrg, "goods", 15, {
      pop_id: "workers", requested_workers: 15, wage_per_hour: 4, renew_from_tick: 1,
    });
    return world;
  }
  const cartelPool = await simulateTurn(poolWorld({ tycoon: 1 }), { policies: { labor_market: {} } });
  const dispersedPool = await simulateTurn(poolWorld({}), { policies: { labor_market: {} } });
  const cartelWage = Object.values(cartelPool.snapshot.units)[0].labor_bindings[0].wage_per_hour;
  const dispersedWage = Object.values(dispersedPool.snapshot.units)[0].labor_bindings[0].wage_per_hour;
  assert.ok(cartelWage < dispersedWage * 0.85, `concentrated control_blocks wage (${cartelWage}) should be lower than dispersed (${dispersedWage})`);
});

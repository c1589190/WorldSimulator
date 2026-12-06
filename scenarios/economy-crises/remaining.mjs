import assert from "node:assert/strict";
import { newClaim, newWorld } from "@worldsim/core";
import { runComparison } from "./campaign.mjs";
import { bank, commodity, household, mandate, organization, plant, zone } from "./fixtures.mjs";
import setup from "./calibration.json" with { type: "json" };

const competitive = { mode: "competitive" };
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} ≠ ${expected}`);
const money = (preview, category) => preview.journal.filter(row => row.type === "money" && row.category === category)
  .reduce((total, row) => total + row.qty, 0);

async function wageCase(applicants, dynamic = false) {
  const c = setup.wages;
  const world = newWorld();
  const goodPrice = c.opening_wage + c.material_cost;
  zone(world, "town", "town", "TST", { goods: goodPrice, staple: c.opening_wage, materials: c.material_cost });
  commodity(world, "goods", goodPrice, "L2");
  commodity(world, "staple", c.opening_wage);
  commodity(world, "materials", c.material_cost, "industrial");
  household(world, "workers", "town", applicants, 0, {
    inventory: { staple: applicants * setup.turns }, l1_per_capita: { staple: 1 },
    l2_per_capita: { goods: c.workers / applicants },
  });
  const buyers = c.workers - c.workers * c.opening_wage / goodPrice;
  household(world, "other-buyers", "town", 1, buyers * goodPrice * setup.turns + 1, { l2_per_capita: { goods: buyers } });
  const seller = organization(world, "factory", "town", c.workers * c.opening_wage, {
    inventory: { materials: c.workers * setup.turns },
    ...(dynamic && { org_kind: "enterprises", industry_id: "goods" }),
  });
  const unit = plant(world, seller, "goods", c.workers, { pop_id: "workers", requested_workers: c.workers,
    wage_per_hour: c.opening_wage, renew_from_tick: c.renewal_month,
    ...(dynamic && { signed_month: 0, contract_months: c.renewal_month }) });
  world.recipes[unit].flow_inputs.materials = 1;
  world.units[unit].target_stock_periods = 0.1;
  const rules = minimum_wages => ({ policies: { local_market: competitive, labor_market: { minimum_wages } } });
  const { stressed, control } = await runComparison(world, setup.date, setup.turns, rules({}), rules({ town: c.opening_wage }),
    { rulesVersion: dynamic ? "dynamic-market-v2" : "economy-crises-v1" });
  const report = trail => trail.map(preview => {
    const market = preview.markets.find(row => row.good_id === "goods");
    return { date: preview.date, wage: money(preview, "wage"), sales: market?.volume, price: market?.price,
      workerPurchases: market?.buys.find(row => row.buyer_id === "workers")?.bought_qty ?? 0,
      inventory: preview.snapshot.actors.factory.inventory.goods ?? 0,
      renewed: preview.snapshot.op_log.some(op => op.op_type === "WageRenewal" && op.tick === preview.snapshot.tick),
      employed: preview.snapshot.units[unit].labor_bindings[0].approved_workers };
  });
  const stress = report(stressed);
  const baseline = report(control);
  assert.deepEqual(stress[0], baseline[0]);
  near(stress[0].wage, c.workers * c.opening_wage);
  near(stress[0].sales, c.workers);
  assert.ok(stress[1].renewed);
  assert.ok(1 - stress[1].wage / stress[0].wage >= c.minimum_pay_cut);
  assert.ok(stress[1].workerPurchases < stress[0].workerPurchases);
  assert.ok(stress[1].inventory > stress[0].inventory);
  if (dynamic) {
    assert.ok(baseline[1].wage > stress[1].wage);
    assert.ok(baseline[1].workerPurchases > stress[1].workerPurchases);
    return { applicants, stress, control: baseline };
  }
  assert.ok(stress[2].employed < stress[1].employed && stress[2].wage < stress[1].wage);
  for (const month of baseline) {
    near(month.wage, stress[0].wage);
    near(month.sales, stress[0].sales);
    near(month.inventory, 0);
  }
  return { applicants, stress, control: baseline };
}

async function leverageCase(constructionFee) {
  const c = setup.leverage;
  const world = newWorld();
  zone(world, "industry", "industry", "TST", { goods: c.unit_price, materials: 1, construction: 1 });
  commodity(world, "goods", c.unit_price, "L2");
  commodity(world, "materials", 1, "industrial");
  commodity(world, "construction", 1, "industrial");
  world.commodities.construction.kind = "service";
  world.commodities.construction.trade_access = "non_market";
  household(world, "consumers", "industry", c.monthly_demand, c.monthly_demand * c.unit_price * setup.turns, {
    l2_per_capita: { goods: 1 }, market_max_prices: { goods: c.unit_price },
  });
  household(world, "building-workers", "industry", 5, 0);
  const builder = organization(world, "builder", "industry", 0);
  plant(world, builder, "construction", 5, { pop_id: "building-workers", requested_workers: 5, wage_per_hour: 2 });
  bank(world, "bank", "industry", 500);
  const firm = organization(world, "manufacturer", "industry", 0, {
    preferred_credit_pool_id: "bank", inventory: { materials: c.material_units }, market_min_prices: { goods: c.unit_price },
  });
  const fund = plant(world, firm, "goods", c.initial_capacity);
  const healthyPrice = 40;
  zone(world, "tools-district", "industry", "TST", { tools: healthyPrice });
  commodity(world, "tools", healthyPrice, "L2");
  household(world, "tool-workers", "tools-district", 100, 0);
  household(world, "tool-buyers", "tools-district", 100, 4000, { l2_per_capita: { tools: 1 } });
  const healthy = organization(world, "tool-factory", "tools-district", 0, {
    preferred_credit_pool_id: "bank", market_min_prices: { tools: healthyPrice },
  });
  const tools = plant(world, healthy, "tools", 100, { pop_id: "tool-workers", requested_workers: 100, wage_per_hour: 35 });
  Object.assign(world.units[tools], { wage_regime: "working_capital", line_state: "CONVERTING",
    converting_to_recipe_id: tools, conversion_remaining_ticks: setup.turns });
  const rules = loan_to_cash_flow => ({ policies: { local_market: competitive, capital: {
    construction_operators: { industry: "builder" }, construction_cost: constructionFee / c.initial_capacity,
    maintenance_cost: c.maintenance_cost, expansion_fraction: 1, loan_to_cash_flow,
    build_ticks: 1, loan_term: c.loan_term, amortization: c.amortization,
    material_per_capacity: { materials: c.material_units / c.initial_capacity },
  } } });
  const { stressed, control } = await runComparison(world, setup.date, setup.turns + 1, rules(c.stress_credit), rules(c.control_credit));
  const report = trail => trail.map(preview => ({
    date: preview.date,
    bank_debt: preview.snapshot.actors.manufacturer.loans.bank ?? 0,
    bank_equity: preview.snapshot.actors.bank.capital_equity,
    healthy_credit: preview.snapshot.units[tools].last_wc_borrowed,
    disbursed: money(preview, "loan_origination"),
    construction: money(preview, "capital_spending"),
    construction_wages: preview.snapshot.actors["building-workers"].tick_wage_income,
    maintenance: money(preview, "maintenance"),
    capacity: preview.snapshot.funds[fund].capacity,
    owner: preview.snapshot.funds[fund].owner_id,
    in_construction: Object.keys(preview.snapshot.expansion_orders).length,
    production: preview.snapshot.units[fund].last_outputs.goods ?? 0,
    inventory: preview.snapshot.actors.manufacturer.inventory.goods ?? 0,
    writeoff: preview.snapshot.op_log.filter(op => op.op_type === "BankruptcyWriteoff" && op.tick === preview.snapshot.tick)
      .reduce((sum, op) => sum + op.payload.written_off, 0),
  }));
  const stress = report(stressed);
  const baseline = report(control);
  assert.ok(stress[0].disbursed > 0);
  near(stress[0].construction, constructionFee);
  assert.equal(stress[0].in_construction, 1);
  assert.equal(stressed[0].snapshot.actors.manufacturer.inventory.materials, 0);
  assert.equal(stress[0].capacity, c.initial_capacity);
  assert.equal(stress[1].capacity, 2 * c.initial_capacity);
  assert.ok(stress[1].construction_wages > 0);
  assert.equal(stress[2].production, 2 * c.initial_capacity);
  assert.ok(stress[2].inventory > stress[1].inventory);
  assert.ok(stress[2].writeoff >= c.minimum_writeoff);
  assert.equal(stress[2].bank_debt, 0);
  assert.equal(stress[2].owner, "bank");
  assert.ok(stress[2].bank_equity < stress[1].bank_equity);
  assert.deepEqual(stressed[2].snapshot.units[fund].bound_fund_ids, []);
  assert.ok(baseline.slice(0, setup.turns).every(month => month.writeoff === 0 && month.disbursed === 0 && month.owner === "manufacturer"));
  assert.ok(baseline[3].healthy_credit > 0 && stress[3].healthy_credit < baseline[3].healthy_credit);
  return { construction_fee: constructionFee, stress, control: baseline };
}

async function fxCase(reserves) {
  const c = setup.fx_run;
  const world = newWorld();
  zone(world, "home", "HOME", "TST", { grain: 2 });
  zone(world, "abroad", "ABROAD", "FXT", { grain: 1 });
  commodity(world, "grain", 1);
  household(world, "importers", "home", c.import_units, 100, { l1_per_capita: { grain: 1 } });
  organization(world, "exporter", "abroad", 0, { inventory: { grain: 100 } });
  organization(world, "home-reserve", "home", 0, { org_kind: "fx_reserve" });
  organization(world, "foreign-reserve", "abroad", reserves, { org_kind: "fx_reserve" });
  world.monetary = {
    version: "fixed-v1", reference_currency: "TST",
    currencies: { TST: { name: "TST", opening_rate: 1, decimals: 4 }, FXT: { name: "FXT", opening_rate: 1, decimals: 4 } },
    rates: Object.fromEntries(["TST", "FXT"].map(currency => [currency,
      { rate: 1, effective_date: setup.date, source: "实验开局", version: "parity/" + currency }])),
    reserves: { TST: "home-reserve", FXT: "foreign-reserve" },
  };
  world.transport_links.route = { id: "route", from_zone_id: "abroad", to_zone_id: "home", carrier_org_id: "exporter",
    customs_org_id: null, phys_capacity: 100, unit_freight_cost: 0, unit_tariff: 0, transit_delay: 0, in_transit: [], last_flow: {} };
  mandate(world, "port-passage", "exporter", "transit_pass", "route");
  const policies = ["firm-a", "firm-b"].map(id => {
    const wallet = id + "-wallet";
    organization(world, id, "home", c.foreign_due, { foreign_wallets: { FXT: wallet } });
    organization(world, wallet, "home", 0, { currency: "FXT", org_kind: "foreign_wallet" });
    mandate(world, id + "-portfolio-right", id, "portfolio_exchange", id);
    const due = id + "-payable-date";
    mandate(world, due, wallet, "foreign_payable_due", wallet);
    world.mandates[due].starts_at_tick = c.due_month;
    const claim = id + "-trade-credit";
    world.claims[claim] = { ...newClaim(claim, wallet, "exporter", "foreign_payable"), arrears: c.foreign_due, mandate_id: due };
    return { actor_id: id, currency: "FXT", claim_id: claim, lead_ticks: c.lead_ticks, reserve_coverage_trigger: c.reserve_coverage_trigger };
  });
  const { stressed, control } = await runComparison(world, setup.date, setup.turns,
    { policies: { portfolio_exchange: policies } }, {});
  const report = trail => trail.map(preview => ({
    date: preview.date,
    reserves: preview.snapshot.actors["foreign-reserve"].cash,
    portfolio_receipts: preview.snapshot.actors["firm-a-wallet"].cash + preview.snapshot.actors["firm-b-wallet"].cash,
    imported: preview.logistics.dispatches.reduce((total, row) => total + row.qty, 0),
    import_block: preview.logistics.diagnostics.find(row => row.zone_id === "abroad" && row.good_id === "grain")?.unshipped_reason ?? null,
    exchange_coverage: preview.snapshot.op_log.find(row => row.op_type === "PortfolioExchange" &&
      row.tick === preview.snapshot.tick)?.payload.reserve_coverage ?? null,
    remaining_stock: preview.snapshot.actors.exporter.inventory.grain,
    import_budget: preview.snapshot.actors.importers.cash,
  }));
  const stress = report(stressed);
  const baseline = report(control);
  assert.deepEqual(stress[0], baseline[0]);
  near(stress[0].imported, c.import_units);
  near(stress[1].portfolio_receipts, stress[0].reserves);
  near(stress[1].reserves, 0);
  assert.equal(stress[1].import_block, "fx_liquidity");
  assert.ok(stress[1].exchange_coverage !== null && stress[1].exchange_coverage < c.reserve_coverage_trigger);
  assert.ok(c.import_units - stress[1].imported >= c.minimum_unfilled_imports);
  assert.ok(stress[1].remaining_stock >= c.import_units);
  assert.ok(stress[1].import_budget >= c.import_units);
  assert.ok(baseline.every(month => Math.abs(month.imported - c.import_units) < 1e-7 && month.portfolio_receipts === 0));
  const payableAfterDue = Object.values(stressed[2].snapshot.claims).reduce((sum, claim) => sum + claim.arrears, 0);
  near(payableAfterDue + stress[1].portfolio_receipts, 2 * c.foreign_due);
  const floating = await runComparison(world, setup.date, setup.turns,
    { policies: { portfolio_exchange: policies, fx_market: { regime: "floating" } } }, {});
  const quotes = floating.stressed.map(preview => preview.snapshot.monetary.rates.FXT.rate);
  near(quotes[0], 1);
  assert.ok(quotes[1] > quotes[0], "实际购汇需求超过存量后应重报外币价");
  assert.equal(floating.stressed[1].snapshot.monetary.rates.FXT.effective_date, floating.stressed[1].date);
  assert.ok(floating.control.every(preview => preview.snapshot.monetary.rates.FXT.rate === 1));
  return { opening_reserves: reserves, stress, control: baseline, payable_after_due: payableAfterDue, floating_quotes: quotes };
}

export async function verifyWages() {
  const results = [];
  for (const value of setup.wages.applicants) results.push(await wageCase(value));
  return results;
}

export async function verifyDynamicWages() {
  const results = [];
  for (const value of setup.wages.applicants) results.push(await wageCase(value, true));
  return results;
}

export async function verifyLeverage() {
  const results = [];
  for (const value of setup.leverage.construction_fee) results.push(await leverageCase(value));
  return results;
}

export async function verifyFxRun() {
  const results = [];
  for (const value of setup.fx_run.clearing_reserves) results.push(await fxCase(value));
  return results;
}

export async function verifyWagePriority() {
  const world = newWorld();
  zone(world, "town", "town", "TST", { goods: 4 });
  commodity(world, "goods", 4, "L2");
  household(world, "workers", "town", 10, 0);
  const creditor = bank(world, "bank", "town", 100);
  const employer = organization(world, "factory", "town", 40);
  const unit = plant(world, employer, "goods", 10, { pop_id: "workers", requested_workers: 10, wage_per_hour: 3 });
  world.units[unit].wage_regime = "post_sale";
  creditor.capital_equity += 40;
  creditor.loans_out.opening = { loan_id: "opening", borrower_id: "factory", principal: 40, interest_rate: 0,
    is_working_capital: false, originated_tick: 0, term_ticks: 1, amortization_rate: 1,
    priority: 1, overdue_ticks: 0, overdue_threshold: 2, resolution_rule: "bankruptcy_writeoff",
    collateral_fund_id: null, guarantor_id: null };
  employer.loans.bank = 40;
  const { stressed: [loanFirst], control: [wageFirst] } = await runComparison(world, setup.date, 1,
    { policies: { labor_market: {} } }, { policies: { labor_market: { wage_priority_zones: ["town"] } } });
  const claim = result => Object.values(result.snapshot.claims).find(item => item.rule_type === "wage_post_sale");
  assert.equal(claim(loanFirst).arrears, 30);
  assert.equal(claim(loanFirst).payee_id, "workers");
  assert.equal(loanFirst.snapshot.actors.workers.cash, 0);
  assert.equal(money(loanFirst, "loan_repayment"), 40);
  assert.equal(claim(wageFirst).arrears, 0);
  assert.equal(wageFirst.snapshot.actors.workers.cash, 30);
  assert.equal(money(wageFirst, "loan_repayment"), 10);
  return { arrears: 30, wage_first: 30, loan_first: 40 };
}

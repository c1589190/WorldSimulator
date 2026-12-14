import test from "node:test";
import assert from "node:assert/strict";
import { applyGovernmentChange, newWorld, simulateTurn } from "../dist/index.js";
import { resolveMarketDecree } from "../dist/market-decree.js";
import { resolveDynamicPolicies } from "../dist/state-economy.js";
import { bank, commodity, household, mandate, organization, plant, zone } from "../../../scenarios/economy-crises/fixtures.mjs";

const START_DATE = "1936-01-01";
const DYNAMIC = "dynamic-market-v2";

function addMonetary(world, specs = [["A", 1]]) {
  world.monetary = {
    version: "fixed-v1",
    reference_currency: specs[0][0],
    currencies: Object.fromEntries(specs.map(([code, opening]) => [code, { name: code, decimals: 2, opening_rate: opening }])),
    rates: Object.fromEntries(specs.map(([code, opening]) => [code, { rate: opening, version: `${code}-0`, effective_date: START_DATE, source: "test" }])),
    reserves: Object.fromEntries(specs.map(([code]) => [code, `reserve-${code}`])),
  };
  for (const [code] of specs) {
    const z = Object.values(world.market_zones).find(item => item.currency === code);
    if (z && !world.actors[`reserve-${code}`]) {
      organization(world, `reserve-${code}`, z.id, 1000, { org_kind: "fx_reserve" });
    }
  }
}

function defaultRegime(country, treasuryId, issuerId, overrides = {}) {
  return {
    country_id: country,
    tax_code: { corporate_profit_tax: 0.1, treasury_id: treasuryId, ...(overrides.tax_code ?? {}) },
    budget: overrides.budget ?? null,
    central_bank: {
      issuer_org_id: issuerId, policy_rate: 0.005, discount_window_enabled: false,
      lolr_collateral_haircut: 0.25, lolr_monthly_limit: 0, min_reserve_ratio: 0.05,
      deposit_insurance: false, monetization_limit_per_quarter: 0, fx_regime: "fixed",
      ...(overrides.central_bank ?? {}),
    },
    regulation: { minimum_wages: {}, ...(overrides.regulation ?? {}) },
    sovereign_bonds: {},
    ...(overrides.state_holding_org_id ? { state_holding_org_id: overrides.state_holding_org_id } : {}),
  };
}

function assertCleanConservation(preview) {
  for (const month of preview.months ?? [{ conservation: preview.conservation }]) {
    for (const metric of ["base_cash_err", "flow_err", "contract_err", "net_fin_err", "actor_cf_err", "pool_gap"]) {
      assert.ok(Math.abs(month.conservation[metric] ?? 0) < 1e-6, `${metric}=${month.conservation[metric]}`);
    }
  }
}

test("P0：存量设备实物维护消耗支撑重工需求，商业银行利率随央行基准与流动性内生浮动", async () => {
  function upkeepWorld(withPhysicalUpkeep) {
    const world = newWorld();
    zone(world, "home", "HOME", "A", { steel: 6, cloth: 10, food: 1 });
    commodity(world, "steel", 6, "industrial");
    commodity(world, "cloth", 10, "L2");
    commodity(world, "food", 1, "L1");
    addMonetary(world, [["A", 1]]);

    const treasury = organization(world, "treasury", "home", 100, { org_kind: "state" });
    const issuer = organization(world, "issuer", "home", 0, { org_kind: "issuer" });
    const pool = bank(world, "bank", "home", 500);
    pool.base_interest_rate = 0.05; // artificially high opening rate
    pool.deposit_interest_rate = 0.03;
    const workers = household(world, "workers", "home", 30, 60, { l1_per_capita: { food: 0.2 }, reinvestment_rate: 0 });
    organization(world, "farm", "home", 0, { org_kind: "enterprises", industry_id: "food", inventory: { food: 200 }, market_min_prices: { food: 1 } });

    const steelMill = organization(world, "steel-co", "home", 100, { org_kind: "enterprises", industry_id: "steel" });
    plant(world, steelMill, "steel", 10, { pop_id: workers.id, requested_workers: 5, wage_per_hour: 1, signed_month: 0, contract_months: 6 });

    const textile = organization(world, "textile-co", "home", 200, { org_kind: "enterprise", inventory: { steel: withPhysicalUpkeep ? 4 : 0 } });
    const texUnit = plant(world, textile, "cloth", 20, { pop_id: workers.id, requested_workers: 10, wage_per_hour: 1, signed_month: 0, contract_months: 6 });
    if (withPhysicalUpkeep) {
      world.funds[texUnit].upkeep = { contractor: treasury.id, cost_per_capacity: 0, material_per_capacity: { steel: 0.2 } };
    }
    const ext = organization(world, "cloth-buyers", "home", 500);
    Object.assign(ext, { actor_type: "external_market", buy_caps: { cloth: 20 }, sell_offers: {}, remaining_season_quota: {} });

    world.state_economy = {
      HOME: defaultRegime("HOME", treasury.id, issuer.id, {
        central_bank: { policy_rate: 0.005, fx_regime: "fixed" },
      }),
    };
    return world;
  }

  const withMat = await simulateTurn(upkeepWorld(true), { economy_version: DYNAMIC, start_date: START_DATE, months: 3 });
  const withoutMat = await simulateTurn(upkeepWorld(false), { economy_version: DYNAMIC, start_date: START_DATE, months: 3 });
  assertCleanConservation(withMat);
  assertCleanConservation(withoutMat);

  // Physical upkeep generates real steel demand & higher steel volume
  const steelVol = preview => preview.markets.filter(m => m.good_id === "steel").reduce((s, m) => s + m.volume, 0);
  assert.ok(steelVol(withMat) > steelVol(withoutMat) + 5, `physical upkeep steel vol (${steelVol(withMat)}) should exceed control (${steelVol(withoutMat)})`);
  assert.ok(withMat.journal.some(e => e.type === "flow" && e.category === "input" && e.good === "steel" && e.reference.endsWith("/upkeep")));

  // Bank lending rate endogenously declined from 0.05 toward central bank policy_rate (0.005) due to excess liquidity
  assert.ok(withMat.snapshot.actors.bank.base_interest_rate < 0.02, `bank rate should fall toward CB rate, got ${withMat.snapshot.actors.bank.base_interest_rate}`);
});

test("P1：多税种征管 + 常态预算执行（紧缩国库 vs 公共工程与社会转移财政乘数对照）", async () => {
  function fiscalWorld(withActiveBudget) {
    const world = newWorld();
    zone(world, "home", "HOME", "A", { food: 2, steel: 5 });
    zone(world, "port", "HOME", "A", { food: 2, steel: 5 });
    commodity(world, "food", 2, "L1");
    commodity(world, "steel", 5, "industrial");
    addMonetary(world, [["A", 1]]);

    const treasury = organization(world, "treasury", "home", 300, { org_kind: "state" });
    const issuer = organization(world, "issuer", "home", 0, { org_kind: "issuer" });
    const builder = organization(world, "builder", "home", 20);
    const carrier = organization(world, "carrier", "home", 0);
    world.transport_links.highway = {
      id: "highway", from_zone_id: "home", to_zone_id: "port", carrier_org_id: carrier.id, customs_org_id: null,
      phys_capacity: 20, unit_freight_cost: 0.5, unit_tariff: 0, transit_delay: 0, in_transit: [], last_flow: {},
    };
    mandate(world, "road-pass", carrier.id, "transit_pass", "highway");

    // Hungry workers with almost zero cash; abundant food & steel supply idle waiting for demand
    const workers = household(world, "workers", "home", 20, 4, { l1_per_capita: { food: 1 }, reinvestment_rate: 0 });
    household(world, "rich", "home", 1, 200, { reinvestment_rate: 0 });
    organization(world, "farms", "home", 0, { org_kind: "enterprises", industry_id: "food", inventory: { food: 200 }, market_min_prices: { food: 2 } });
    const steelOrg = organization(world, "steel-co", "home", 50, { org_kind: "enterprises", industry_id: "steel", inventory: { steel: 50 } });
    plant(world, steelOrg, "steel", 10, { pop_id: workers.id, requested_workers: 5, wage_per_hour: 1, signed_month: 0, contract_months: 6 });

    world.state_economy = {
      HOME: defaultRegime("HOME", treasury.id, issuer.id, {
        tax_code: {
          treasury_id: treasury.id,
          sales_tax_by_tier: { industrial: 0.05 },
          corporate_profit_tax: 0.15,
          wealth_tax_rate: 0.02,
        },
        budget: withActiveBudget ? {
          budget_id: "new-deal-1936",
          enacted_case_id: null,
          effective_from_month: 1,
          expires_after_month: null,
          treasury_id: treasury.id,
          debt_ceiling: 200,
          lines: [
            { kind: "social_transfer", priority: 1, monthly_cap: 40, max_l1_satisfaction: 1, per_capita_amount: 1.5 },
            {
              kind: "public_works", priority: 2, monthly_cap: 50, contractor_id: builder.id,
              target_link_id: "highway", capacity_gain_per_unit: 0.2,
              good_id: "steel", qty: 5, max_price: 8, wage_transfer_pop_id: workers.id, wage_share: 0.4,
            },
          ],
        } : null,
      }),
    };
    return world;
  }

  const stimulus = await simulateTurn(fiscalWorld(true), { economy_version: DYNAMIC, start_date: START_DATE, months: 3 });
  const austerity = await simulateTurn(fiscalWorld(false), { economy_version: DYNAMIC, start_date: START_DATE, months: 3 });
  assertCleanConservation(stimulus);
  assertCleanConservation(austerity);

  const stimReports = stimulus.snapshot.fiscal_reports;
  const austReports = austerity.snapshot.fiscal_reports;
  assert.equal(stimReports.length, 3);
  assert.ok(stimReports.some(r => r.tax_wealth > 0), "wealth tax should be collected from rich household");
  assert.ok(stimReports.some(r => r.tax_sales > 0), "sales tax should be collected on industrial steel sales");
  assert.ok(stimReports.some(r => r.spend_social_transfer > 0 && r.spend_public_works > 0));

  // Keynesian multiplier: workers L1 satisfaction, steel sales, and highway infrastructure capacity all beat austerity
  assert.ok(stimReports.at(-1).avg_l1_satisfaction > austReports.at(-1).avg_l1_satisfaction + 0.4,
    `stimulus L1 (${stimReports.at(-1).avg_l1_satisfaction}) should greatly exceed austerity (${austReports.at(-1).avg_l1_satisfaction})`);
  assert.ok(stimulus.snapshot.transport_links.highway.phys_capacity > austerity.snapshot.transport_links.highway.phys_capacity + 10,
    "public works should physically expand highway transport capacity");
});

test("P2A：市场化主权债认购、债市罢工（流拍缩支）与央行限额货币化兜底", async () => {
  function bondWorld({ wealthTax, recentDefault, cbMonetization }) {
    const world = newWorld();
    zone(world, "home", "HOME", "A", { food: 2 });
    commodity(world, "food", 2, "L1");
    addMonetary(world, [["A", 1]]);

    const treasury = organization(world, "treasury", "home", 0, { org_kind: "state" }); // zero opening cash -> must issue bonds!
    const issuer = organization(world, "issuer", "home", 0, { org_kind: "issuer" });
    const pool = bank(world, "bank", "home", 120);
    pool.reserve_ratio = 0.1;
    household(world, "workers", "home", 10, 0, { l1_per_capita: { food: 1 }, reinvestment_rate: 0 });
    household(world, "capitalist", "home", 1, 150, { reinvestment_rate: 0.5 });
    organization(world, "farms", "home", 0, { org_kind: "enterprises", industry_id: "food", inventory: { food: 100 }, market_min_prices: { food: 2 } });

    const regime = defaultRegime("HOME", treasury.id, issuer.id, {
      tax_code: { treasury_id: treasury.id, corporate_profit_tax: 0, wealth_tax_rate: wealthTax },
      central_bank: { policy_rate: 0.01, monetization_limit_per_quarter: cbMonetization, fx_regime: "fixed" },
      budget: {
        budget_id: "deficit-budget", enacted_case_id: null, effective_from_month: 1, expires_after_month: null,
        treasury_id: treasury.id, debt_ceiling: 200,
        lines: [{ kind: "social_transfer", priority: 1, monthly_cap: 30, max_l1_satisfaction: 1, per_capita_amount: 3 }],
      },
    });
    if (recentDefault) regime.sovereign_default_month = 0;
    world.state_economy = { HOME: regime };
    return world;
  }

  // 1. Healthy bond market: commercial bank & capitalist voluntarily buy bonds, funding transfers & paying bond interest
  const marketFunded = await simulateTurn(bondWorld({ wealthTax: 0, recentDefault: false, cbMonetization: 0 }), {
    economy_version: DYNAMIC, start_date: START_DATE, months: 2,
  });
  assertCleanConservation(marketFunded);
  assert.ok(marketFunded.snapshot.fiscal_reports[0].bonds_sold_market >= 29, "market should subscribe sovereign bonds");
  assert.ok(marketFunded.snapshot.fiscal_reports[1].spend_debt_interest > 0, "treasury should pay bond interest in month 2");
  assert.ok(Object.keys(marketFunded.snapshot.state_economy.HOME.sovereign_bonds).length > 0);

  // 2. Bond strike (recent sovereign default + heavy wealth tax, no CB monetization): market refuses to buy -> FiscalShortfall!
  const bondStrike = await simulateTurn(bondWorld({ wealthTax: 0.05, recentDefault: true, cbMonetization: 0 }), {
    economy_version: DYNAMIC, start_date: START_DATE, months: 1,
  });
  assertCleanConservation(bondStrike);
  assert.equal(bondStrike.snapshot.fiscal_reports[0].bonds_sold_market, 0, "private investors should strike after default");
  assert.ok(bondStrike.snapshot.fiscal_reports[0].bonds_unsubscribed >= 29);
  assert.ok(bondStrike.snapshot.op_log.some(op => op.op_type === "FiscalShortfall"));

  // 3. Central Bank monetization backstop during bond strike: base cash expands strictly conserving ledger
  const cbBackstop = await simulateTurn(bondWorld({ wealthTax: 0.05, recentDefault: true, cbMonetization: 30 }), {
    economy_version: DYNAMIC, start_date: START_DATE, months: 1,
  });
  assertCleanConservation(cbBackstop);
  assert.equal(cbBackstop.snapshot.fiscal_reports[0].bonds_sold_market, 0);
  assert.equal(cbBackstop.snapshot.fiscal_reports[0].bonds_sold_cb, 30);
  assert.equal(cbBackstop.snapshot.actors.issuer.issued_currency_liability, 30);
  assert.equal(cbBackstop.snapshot.actors.treasury.public_debt.issuer, 30);
});

test("局部经济制度仅作用于适用市场，显式全局规则仍可用于对照", async () => {
  const world = newWorld();
  const restricted = { ltv_limit: 0.25, ban_inventory_investment: true, ban_portfolio_exchange: true };
  for (const [id, country] of [["insured", "A"], ["uninsured", "B"], ["local-insured", "B"]]) {
    zone(world, id, country, country);
    const pool = bank(world, `${id}/bank`, id, 20);
    const saver = household(world, `${id}/saver`, id, 1, 0, { reinvestment_rate: 0 });
    pool.capital_equity = 0;
    pool.deposits_in[saver.id] = 20;
    saver.deposits[pool.id] = 20;
  }
  addMonetary(world, [["A", 1], ["B", 1]]);
  world.state_economy = Object.fromEntries([["A", "insured"], ["B", "uninsured"]].map(([country, id]) => {
    const treasury = organization(world, `${id}/treasury`, id, 0, { org_kind: "state" });
    const issuer = organization(world, `${id}/issuer`, id, 0, { org_kind: "issuer" });
    return [country, defaultRegime(country, treasury.id, issuer.id, country === "A" ? {
      central_bank: { deposit_insurance: true }, regulation: restricted,
    } : {})];
  }));
  world.market_zones["local-insured"].decree = {
    ...resolveMarketDecree(world, "local-insured"), ...restricted, deposit_insurance: true,
  };

  const options = { economy_version: DYNAMIC, start_date: START_DATE, months: 1 };
  const runs = preview => preview.snapshot.op_log.filter(op => op.op_type === "BankRun").map(op => op.actor_id);
  const local = await simulateTurn(world, options);
  assertCleanConservation(local);
  assert.deepEqual(runs(local), ["uninsured/bank"]);

  const global = { ...restricted, deposit_insurance: true };
  const control = await simulateTurn(world, { ...options, policies: global });
  assertCleanConservation(control);
  assert.deepEqual(runs(control), []);
  for (const [key, value] of Object.entries(global)) {
    assert.equal(resolveDynamicPolicies(world)[key], undefined, `${key} 串入全局规则`);
    assert.equal(resolveDynamicPolicies(world, global)[key], value);
  }
});

test("库存投资禁令与抵押率按投资人所在市场分别结算", async () => {
  const world = newWorld();
  commodity(world, "grain", 10);
  for (const id of ["regulated", "open", "closed"]) {
    const market = zone(world, id, "HOME", "A", { grain: 10 });
    market.price_history = [{ grain: 5 }, { grain: 10 }];
    const pool = bank(world, id + "/bank", id, 100);
    household(world, id + "/investor", id, 1, 20, {
      reinvestment_rate: 1, preferred_credit_pool_id: pool.id, trading_inventory: { grain: 10 },
    });
    organization(world, id + "/seller", id, 0, { inventory: { grain: 20 } });
  }
  addMonetary(world);
  world.market_zones.regulated.decree = { ...resolveMarketDecree(world, "regulated"), ltv_limit: 0.25 };
  world.market_zones.closed.decree = { ...resolveMarketDecree(world, "closed"), ban_inventory_investment: true };

  const preview = await simulateTurn(world, { economy_version: DYNAMIC, start_date: START_DATE, months: 1 });
  assertCleanConservation(preview);
  const investors = preview.snapshot.op_log.filter(op => op.op_type === "HouseholdInventoryOrder").map(op => op.actor_id);
  assert.deepEqual(investors.sort(), ["open/investor", "regulated/investor"]);
  assert.equal(Object.values(preview.snapshot.actors["regulated/bank"].loans_out)[0]?.principal, 25);
  assert.equal(Object.values(preview.snapshot.actors["open/bank"].loans_out)[0]?.principal, 55);
});

test("投资性购汇禁令按投资人所在市场执行，同币市场仍可采用不同制度", async () => {
  const world = newWorld();
  zone(world, "open", "HOME", "A");
  zone(world, "closed", "HOME", "A");
  zone(world, "foreign", "FOREIGN", "B");
  addMonetary(world, [["A", 1], ["B", 1]]);
  world.monetary.rate_history = [{ A: 1, B: 0.5 }, { A: 1, B: 1 }];
  for (const id of ["open", "closed"]) household(world, id + "/investor", id, 1, 20, { reinvestment_rate: 1 });
  world.market_zones.closed.decree = { ...resolveMarketDecree(world, "closed"), ban_portfolio_exchange: true };

  const preview = await simulateTurn(world, { economy_version: DYNAMIC, start_date: START_DATE, months: 1 });
  assertCleanConservation(preview);
  const open = preview.snapshot.actors["open/investor"];
  const closed = preview.snapshot.actors["closed/investor"];
  assert.ok(preview.snapshot.actors[open.foreign_wallets?.B]?.cash > 0);
  assert.equal(closed.foreign_wallets?.B, undefined);
  assert.equal(closed.cash, 20);
});

test("P2B：央行最后贷款人（LOLR）贴现窗抵押再贷款阻断挤兑停兑（对比放任停兑）", async () => {
  function lolrOpening(enableLolr) {
    const world = newWorld();
    zone(world, "home", "HOME", "A", { goods: 10, food: 1 });
    commodity(world, "goods", 10, "L2");
    commodity(world, "food", 1, "L1");
    addMonetary(world, [["A", 1]]);

    const treasury = organization(world, "treasury", "home", 100, { org_kind: "state" });
    const issuer = organization(world, "issuer", "home", 0, { org_kind: "issuer" });
    // Illiquid-but-solvent bank (Bagehot's rule): cash=60 + loans(25+450)=535 - deposits(455) = equity 80.
    // Eligible collateral (450 * 0.9 = 405) + cash (60) = 465 > total deposits (455), so LOLR can cover a full panic run.
    // When bad-firm (25) defaults -> equity drops to ~55 (< min_capital_ratio 0.15 * 450 = 67.5) -> undercapitalized panic run!
    const pool = bank(world, "bank", "home", 60);
    pool.reserve_ratio = 0.1;
    pool.min_capital_ratio = 0.15;
    pool.capital_equity = 80;

    const saverA = household(world, "saver-a", "home", 1, 0, { reinvestment_rate: 0 });
    const saverB = household(world, "saver-b", "home", 1, 0, { reinvestment_rate: 0 });
    const healthy = organization(world, "healthy-firm", "home", 0, { org_kind: "enterprise", preferred_credit_pool_id: pool.id });
    const workers = household(world, "workers", "home", 20, 10, { l1_per_capita: { food: 0.2 }, reinvestment_rate: 0 });
    organization(world, "food-vendor", "home", 0, { inventory: { food: 200 }, market_min_prices: { food: 1 } });

    const ext = organization(world, "goods-buyers", "home", 0);
    Object.assign(ext, { actor_type: "external_market", buy_caps: { goods: 30 }, sell_offers: {}, remaining_season_quota: {} });
    for (const [actor, dep] of [[saverA, 40], [saverB, 40], [healthy, 60], [ext, 315]]) {
      actor.deposits[pool.id] = dep;
      pool.deposits_in[actor.id] = dep;
    }

    const badFirm = organization(world, "bad-firm", "home", 0);
    const steady = organization(world, "steady-borrower", "home", 400);
    pool.loans_out["LN-bank-0001"] = {
      loan_id: "LN-bank-0001", borrower_id: badFirm.id, principal: 25, interest_rate: 0.05, is_working_capital: true,
      originated_tick: 0, term_ticks: 1, amortization_rate: 1, priority: 1, overdue_ticks: 0, overdue_threshold: 1,
      resolution_rule: "bankruptcy_writeoff", collateral_fund_id: null, guarantor_id: null,
    };
    pool.loans_out["LN-bank-0002"] = {
      loan_id: "LN-bank-0002", borrower_id: steady.id, principal: 450, interest_rate: 0.01, is_working_capital: false,
      originated_tick: 0, term_ticks: 24, amortization_rate: 0.01, priority: 1, overdue_ticks: 0, overdue_threshold: 4,
      resolution_rule: "bankruptcy_writeoff", collateral_fund_id: null, guarantor_id: null,
    };
    badFirm.loans[pool.id] = 25;
    steady.loans[pool.id] = 450;
    pool.next_loan_seq = 3;

    const u = plant(world, healthy, "goods", 10, {
      pop_id: workers.id, requested_workers: 10, wage_per_hour: 6, signed_month: 0, contract_months: 6,
    });
    world.units[u].wage_regime = "working_capital";
    world.units[u].credit_pool_id = pool.id;

    world.state_economy = {
      HOME: defaultRegime("HOME", treasury.id, issuer.id, {
        central_bank: {
          discount_window_enabled: enableLolr,
          lolr_collateral_haircut: 0.1,
          lolr_monthly_limit: 400,
          deposit_insurance: false,
          fx_regime: "fixed",
        },
      }),
    };
    return world;
  }

  const noLolr = await simulateTurn(lolrOpening(false), { economy_version: DYNAMIC, start_date: START_DATE, months: 3 });
  const withLolr = await simulateTurn(lolrOpening(true), { economy_version: DYNAMIC, start_date: START_DATE, months: 3 });
  assertCleanConservation(noLolr);
  assertCleanConservation(withLolr);

  assert.equal(noLolr.snapshot.actors.bank.liquidity_suspended, true);
  const noLolrOutput = Object.values(noLolr.snapshot.units)[0].last_scale;
  const withLolrOutput = Object.values(withLolr.snapshot.units)[0].last_scale;

  assert.ok(withLolr.snapshot.op_log.some(op => op.op_type === "CentralBankLolrAdvance"), "CB should provide LOLR advance");
  assert.ok(!withLolr.snapshot.actors.bank.liquidity_suspended, "LOLR should prevent bank liquidity suspension");
  assert.ok(withLolr.snapshot.actors.issuer.issued_currency_liability > 0, "LOLR advance expands base money");
  assert.ok(withLolrOutput > noLolrOutput * 3, `LOLR output (${withLolrOutput}) should vastly exceed suspended-bank contagion (${noLolrOutput})`);
});

test("P2C：国有控股（IRI 模式）竞拍破产钢厂进入控制块并以公共平价出货压低垄断价", async () => {
  function iriWorld(enableIri) {
    const world = newWorld();
    zone(world, "home", "HOME", "A", { food: 1, steel: 10, materials: 2 });
    commodity(world, "food", 1, "L1");
    commodity(world, "steel", 10, "industrial");
    commodity(world, "materials", 2, "industrial");
    addMonetary(world, [["A", 1]]);

    const treasury = organization(world, "treasury", "home", 100, { org_kind: "state" });
    const issuer = organization(world, "issuer", "home", 0, { org_kind: "issuer" });
    const iri = organization(world, "iri", "home", enableIri ? 150 : 0, { org_kind: "state_holding" });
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

    household(world, "owner-a", "home", 1, 20, { preferred_credit_pool_id: pool.id, reinvestment_rate: 0.6 });
    const steelUsers = organization(world, "steel-users", "home", 300);
    Object.assign(steelUsers, { actor_type: "external_market", buy_caps: { steel: 11 }, sell_offers: {}, remaining_season_quota: {} });
    organization(world, "grain-seller", "home", 0, { inventory: { food: 100 }, market_min_prices: { food: 1 } });

    world.state_economy = {
      HOME: defaultRegime("HOME", treasury.id, issuer.id, {
        ...(enableIri ? { state_holding_org_id: iri.id } : {}),
        regulation: { minimum_wages: {}, ban_inventory_investment: true },
      }),
    };
    return world;
  }

  const res = await simulateTurn(iriWorld(true), { economy_version: DYNAMIC, start_date: START_DATE, months: 3 });
  assertCleanConservation(res);

  const won = res.snapshot.op_log.find(op => op.op_type === "BatchLiquidation" && op.payload.buyer === "iri");
  assert.ok(won, "IRI state holding should win bankrupt steel batch auction");
  assert.equal(res.snapshot.funds[won.payload.fund_id].owner_id, "iri");
  assert.ok((res.snapshot.actors.steel.control_blocks?.iri ?? 0) > 0, "IRI should enter steel control_blocks");
});

test("P3：政府编制议会表决立法修改税法与预算案，及行政/央行命令（调关税、调息、银行注资复业）", async () => {
  const world = newWorld();
  zone(world, "home", "HOME", "A", { food: 2 });
  zone(world, "abroad", "ABROAD", "A", { food: 1 });
  commodity(world, "food", 2, "L1");
  addMonetary(world, [["A", 1]]);

  const treasury = organization(world, "treasury", "home", 200, { org_kind: "state" });
  const issuer = organization(world, "issuer", "home", 0, { org_kind: "issuer" });
  const pool = bank(world, "bank", "home", 1);
  pool.liquidity_suspended = true;
  pool.capital_equity = 0.5;
  const saver = household(world, "saver", "home", 1, 0, { reinvestment_rate: 0 });
  saver.deposits[pool.id] = 20;
  pool.deposits_in[saver.id] = 20;
  pool.loans_out["LN-bank-0001"] = {
    loan_id: "LN-bank-0001", borrower_id: treasury.id, principal: 19.5, interest_rate: 0.01, is_working_capital: false,
    originated_tick: 0, term_ticks: 12, amortization_rate: 0.05, priority: 1, overdue_ticks: 0, overdue_threshold: 4,
    resolution_rule: "bankruptcy_writeoff", collateral_fund_id: null, guarantor_id: null,
  };
  treasury.loans[pool.id] = 19.5;
  pool.next_loan_seq = 2;

  const workers = household(world, "workers", "home", 10, 0, { l1_per_capita: { food: 1 }, reinvestment_rate: 0 });
  organization(world, "farms", "home", 0, { org_kind: "enterprises", industry_id: "food", inventory: { food: 100 }, market_min_prices: { food: 2 } });
  const carrier = organization(world, "carrier", "home", 0);
  world.transport_links.border = {
    id: "border", from_zone_id: "abroad", to_zone_id: "home", carrier_org_id: carrier.id, customs_org_id: treasury.id,
    phys_capacity: 50, unit_freight_cost: 0, unit_tariff: 0.1, transit_delay: 0, in_transit: [], last_flow: {},
  };

  // Initialize constitutional government with Finance Minister + Parliament
  const ev = { source: "test-constitution", status: "verified" };
  let snap = applyGovernmentChange(world, {
    country: "HOME", date: "1936-01-01", mode: "initialize", reason: "init", evidence: ev,
    operations: [
      { kind: "put_node", node: { id: "parliament", name: "议会", kind: "body", parent: null, lawful: true, operational: true, evidence: ev } },
      { kind: "put_node", node: { id: "minister", name: "财政部长", kind: "office", parent: null, lawful: true, operational: true, evidence: ev } },
      { kind: "put_node", node: { id: "mp-1", name: "议员甲", kind: "office", parent: null, lawful: true, operational: true, evidence: ev } },
      { kind: "put_person", person: { id: "alice", name: "Alice", evidence: ev } },
      { kind: "put_person", person: { id: "bob", name: "Bob", evidence: ev } },
      { kind: "assign", appointment: { id: "apt-1", office: "minister", person: "alice", kind: "incumbent", from: "1936-01-01", evidence: ev } },
      { kind: "assign", appointment: { id: "apt-2", office: "mp-1", person: "bob", kind: "incumbent", from: "1936-01-01", evidence: ev } },
      { kind: "put_relation", relation: { id: "rel-1", type: "member", from: "mp-1", to: "parliament", weight: 1, evidence: ev } },
      { kind: "put_power", power: { id: "pow-1", node: "minister", role: "propose", subject: "fiscal_law", evidence: ev } },
      { kind: "put_power", power: { id: "pow-2", node: "parliament", role: "vote", subject: "fiscal_law", evidence: ev } },
      { kind: "put_procedure", procedure: { id: "proc-fiscal", subject: "fiscal_law", steps: [{ id: "vote", role: "vote", body: "parliament", quorum: 1, threshold: 1 }], evidence: ev } },
    ],
  });

  const enactedEffects = [
    { kind: "set_tax_code", tax_code: { treasury_id: treasury.id, corporate_profit_tax: 0.2, sales_tax_by_tier: { L1: 0.05 } } },
    {
      kind: "enact_budget",
      budget: {
        budget_id: "budget-1936-act", enacted_case_id: null, effective_from_month: 1, expires_after_month: null,
        treasury_id: treasury.id, debt_ceiling: 100,
        lines: [{ kind: "social_transfer", priority: 1, monthly_cap: 20, max_l1_satisfaction: 1, per_capita_amount: 2 }],
      },
    },
    {
      kind: "set_central_bank",
      central_bank: {
        issuer_org_id: issuer.id, policy_rate: 0.008, discount_window_enabled: true, lolr_collateral_haircut: 0.2,
        lolr_monthly_limit: 50, min_reserve_ratio: 0.05, deposit_insurance: false, monetization_limit_per_quarter: 0, fx_regime: "fixed",
      },
    },
  ];

  // Bypassing parliamentary procedure via `revise` MUST fail
  assert.throws(() => applyGovernmentChange(snap, {
    country: "HOME", date: "1936-01-05", mode: "revise", reason: "illegal bypass", evidence: ev,
    operations: enactedEffects,
  }), /依据/u);

  // Follow constitutional procedure: open_case -> record_step (parliament votes yes) -> enact
  snap = applyGovernmentChange(snap, {
    country: "HOME", date: "1936-01-05", mode: "procedure", reason: "propose budget", evidence: ev,
    operations: [{ kind: "open_case", id: "case-budget-1936", title: "1936 财政法案", office: "minister", person: "alice", procedure: "proc-fiscal", effects: enactedEffects }],
  });
  snap = applyGovernmentChange(snap, {
    country: "HOME", date: "1936-01-06", mode: "procedure", reason: "vote pass", evidence: ev,
    operations: [{ kind: "record_step", case_id: "case-budget-1936", step: "vote", mode: "vote", votes: [{ office: "mp-1", person: "bob", choice: "yes" }] }],
  });
  snap = applyGovernmentChange(snap, {
    country: "HOME", date: "1936-01-07", mode: "enact", case_id: "case-budget-1936", reason: "enact budget", evidence: ev,
    operations: enactedEffects,
  });
  assert.equal(snap.state_economy.HOME.budget.enacted_case_id, "case-budget-1936");

  // Grant executive mandates and execute SetTariff, SetPolicyRate, and InjectBankCapital (reopening suspended bank!)
  const editable = structuredClone(snap);
  mandate(editable, "m-tariff", treasury.id, "set_tariff", "border");
  mandate(editable, "m-rate", issuer.id, "set_policy_rate", "HOME");
  mandate(editable, "m-bailout", treasury.id, "inject_bank_capital", "bank");

  const res = await simulateTurn(editable, {
    economy_version: DYNAMIC, start_date: START_DATE, months: 1,
    authority: { seats: {}, host_operator_ids: ["host"] },
    commands: [
      {
        cmd_id: "cmd-tariff", source_ruling_id: "r1", source_type: "gm_override", apply_phase: "pre_stage1", economic_substep: 1,
        quantity_policy: "strict", op_type: "SetTariff", payload: { unit_tariff: 0.75 },
        authority_claim: { seat_id: null, operator_id: "host", principal_id: treasury.id, actor_id: treasury.id, mandate_id: "m-tariff", target_id: "border", effective_tick: 1 },
      },
      {
        cmd_id: "cmd-rate", source_ruling_id: "r2", source_type: "gm_override", apply_phase: "pre_stage1", economic_substep: 1,
        quantity_policy: "strict", op_type: "SetPolicyRate", payload: { policy_rate: 0.02, min_reserve_ratio: 0.12 },
        authority_claim: { seat_id: null, operator_id: "host", principal_id: issuer.id, actor_id: issuer.id, mandate_id: "m-rate", target_id: "HOME", effective_tick: 1 },
      },
      {
        cmd_id: "cmd-bailout", source_ruling_id: "r3", source_type: "gm_override", apply_phase: "pre_stage1", economic_substep: 1,
        quantity_policy: "strict", op_type: "InjectBankCapital", payload: { qty: 20 },
        authority_claim: { seat_id: null, operator_id: "host", principal_id: treasury.id, actor_id: treasury.id, mandate_id: "m-bailout", target_id: "bank", effective_tick: 1 },
      },
    ],
  });
  assertCleanConservation(res);

  // Verify enacted law executed automatically with ZERO TurnOptions.policies
  assert.ok(res.snapshot.fiscal_reports[0].spend_social_transfer >= 19.99, "enacted budget should execute automatically");
  assert.ok(res.snapshot.actors[workers.id].l1_satisfaction > 0.9, "workers fed by enacted social transfer");
  assert.equal(res.snapshot.transport_links.border.unit_tariff, 0.75);
  assert.equal(res.snapshot.state_economy.HOME.central_bank.policy_rate, 0.02);
  assert.equal(res.snapshot.actors.bank.liquidity_suspended, false, "state capital injection should reopen suspended bank");
  assert.ok(res.snapshot.op_log.some(op => op.op_type === "BankReopened"));
});

test("五国 1936 政经制度谱系对照（美/英/法/德/意）：地中海封锁触发意大利能源与里拉危机", async () => {
  function fiveNation1936(mediterraneanBlockade) {
    const world = newWorld();
    const specs = [
      ["US", "USD", 1.0, { coal: 2, steel: 10, food: 2 }],
      ["GB", "GBP", 4.9, { coal: 0.4, steel: 2.2, food: 0.5 }],
      ["FR", "FRF", 0.066, { coal: 35, steel: 160, food: 25 }],
      ["DE", "RM", 0.40, { coal: 4.5, steel: 26, food: 5 }],
      ["IT", "ITL", 0.08, { coal: 50, steel: 200, food: 25 }],
    ];
    for (const [c, curr, , prices] of specs) zone(world, `${c}-MAIN`, c, curr, { ...prices });
    commodity(world, "coal", 2, "industrial");
    commodity(world, "steel", 10, "industrial");
    commodity(world, "food", 2, "L1");
    addMonetary(world, specs.map(([, curr, rate]) => [curr, rate]));

    world.state_economy = {};
    for (const [c, curr, rate] of specs) {
      const z = `${c}-MAIN`;
      const scale = 1 / rate; // roughly equal real purchasing power across currencies
      world.actors[`reserve-${curr}`].cash = 800 * scale;
      const treasury = organization(world, `${c}/treasury`, z, 400 * scale, { org_kind: "state" });
      const issuer = organization(world, `${c}/issuer`, z, 0, { org_kind: "issuer" });
      const pool = bank(world, `${c}/bank`, z, 400 * scale);
      pool.reserve_ratio = 0.1;
      const workers = household(world, `${c}/workers`, z, 30, 60 * scale, {
        l1_per_capita: { food: 0.5 }, preferred_credit_pool_id: pool.id, reinvestment_rate: 0.1,
      });
      household(world, `${c}/capitalists`, z, 2, 250 * scale, {
        l1_per_capita: { food: 0.5 }, preferred_credit_pool_id: pool.id, reinvestment_rate: 0.5,
      });
      organization(world, `${c}/farms`, z, 50 * scale, {
        org_kind: "enterprises", industry_id: "food", inventory: { food: 200 }, market_min_prices: { food: world.market_zones[z].prices.food },
      });

      // Coal endowment: GB & DE & US coal-rich; IT coal-scarce (must import!)
      const coalCap = c === "GB" || c === "DE" || c === "US" ? 40 : c === "FR" ? 15 : 2;
      const coalOrg = organization(world, `${c}/coal`, z, 100 * scale, {
        org_kind: "enterprises", industry_id: "coal", inventory: { coal: coalCap * 2 },
      });
      plant(world, coalOrg, "coal", coalCap, {
        pop_id: workers.id, requested_workers: 6, wage_per_hour: 1 * scale, signed_month: 0, contract_months: 6,
      });

      // Steel mills consume coal (1 coal -> 1 steel)
      const steelCap = c === "IT" ? 18 : 20;
      const steelOrg = organization(world, `${c}/steel`, z, 300 * scale, {
        org_kind: "enterprises", industry_id: "steel", inventory: { coal: c === "IT" ? 16 : 20 },
      });
      const sm = plant(world, steelOrg, "steel", steelCap, {
        pop_id: workers.id, requested_workers: steelCap, wage_per_hour: 1.2 * scale, signed_month: 0, contract_months: 6,
      });
      world.recipes[sm].flow_inputs = { coal: 1 };
      world.funds[sm].upkeep = { contractor: treasury.id, cost_per_capacity: 0, material_per_capacity: { steel: 0.05 } };

      const ext = organization(world, `${c}/industry-demand`, z, 1000 * scale);
      Object.assign(ext, { actor_type: "external_market", buy_caps: { steel: 20 }, sell_offers: {}, remaining_season_quota: {} });
      organization(world, `${c}/carrier`, z, 0);

      // Distinct 1936 regime per country on the same kernel
      const iri = c === "IT" ? organization(world, "IT/iri", z, 200 * scale, { org_kind: "state_holding" }) : undefined;
      world.state_economy[c] = defaultRegime(c, treasury.id, issuer.id, {
        tax_code: {
          treasury_id: treasury.id,
          corporate_profit_tax: c === "US" || c === "FR" ? 0.18 : 0.12,
          wealth_tax_rate: c === "FR" ? 0.02 : 0.005,
        },
        central_bank: {
          policy_rate: c === "GB" ? 0.004 : c === "US" ? 0.003 : 0.006,
          deposit_insurance: c === "US",
          discount_window_enabled: c === "US" || c === "GB",
          lolr_monthly_limit: 200 * scale,
          monetization_limit_per_quarter: c === "DE" || c === "IT" ? 150 * scale : 0,
          fx_regime: "floating",
        },
        regulation: {
          minimum_wages: c === "FR" ? { [z]: 1.4 * scale } : {},
          collective_bargaining_weight: c === "FR" ? 0.6 : c === "US" ? 0.4 : 0,
          ban_portfolio_exchange: c === "DE" || c === "IT",
        },
        ...(iri ? { state_holding_org_id: iri.id } : {}),
        budget: {
          budget_id: `${c}-budget-1936`, enacted_case_id: null, effective_from_month: 1, expires_after_month: null,
          treasury_id: treasury.id, debt_ceiling: 500 * scale,
          lines: [
            ...(c === "US" || c === "FR" ? [{ kind: "social_transfer", priority: 1, monthly_cap: 30 * scale, max_l1_satisfaction: 0.95, per_capita_amount: 0.8 * scale }] : []),
            ...(c === "DE" || c === "IT" ? [{ kind: "procurement", priority: 1, monthly_cap: 80 * scale, good_id: "steel", qty: 8, max_price: world.market_zones[z].prices.steel * 1.6, delivery_months: 1 }] : []),
          ],
        },
      });
    }

    // Trade links: GB sea coal -> IT (can be blockaded!), DE Alpine rail coal -> IT (capacity-limited), plus GB<->FR<->DE
    const links = [
      ["gb-it-sea", "GB-MAIN", "IT-MAIN", "GB/carrier", 25, 0.05, 0, 0, !mediterraneanBlockade],
      ["it-gb-sea", "IT-MAIN", "GB-MAIN", "IT/carrier", 25, 1.0, 0, 0, !mediterraneanBlockade],
      ["de-it-rail", "DE-MAIN", "IT-MAIN", "DE/carrier", 5, 0.4, 0, 0, true], // Alpine rail bottleneck: only 5 units/month!
      ["it-de-rail", "IT-MAIN", "DE-MAIN", "IT/carrier", 10, 1.5, 0, 0, true],
      ["gb-fr-sea", "GB-MAIN", "FR-MAIN", "GB/carrier", 20, 0.05, 0, 0, true],
      ["de-fr-rail", "DE-MAIN", "FR-MAIN", "DE/carrier", 20, 0.3, 0, 0, true],
    ];
    for (const [id, from, to, carrier, cap, freight, tariff, delay, open] of links) {
      world.transport_links[id] = {
        id, from_zone_id: from, to_zone_id: to, carrier_org_id: carrier, customs_org_id: null,
        phys_capacity: cap, unit_freight_cost: freight, unit_tariff: tariff, transit_delay: delay, in_transit: [], last_flow: {},
      };
      if (open) mandate(world, `pass-${id}`, carrier, "transit_pass", id);
    }
    return world;
  }

  let openSnap = fiveNation1936(false);
  let blockSnap = fiveNation1936(true);
  let dOpen = START_DATE;
  let dBlock = START_DATE;
  let openSteel = 0;
  let blockSteel = 0;
  for (let q = 0; q < 2; q++) {
    const rOpen = await simulateTurn(openSnap, { economy_version: DYNAMIC, start_date: dOpen, months: 3 });
    const rBlock = await simulateTurn(blockSnap, { economy_version: DYNAMIC, start_date: dBlock, months: 3 });
    assertCleanConservation(rOpen);
    assertCleanConservation(rBlock);
    openSnap = rOpen.snapshot;
    blockSnap = rBlock.snapshot;
    dOpen = rOpen.months.at(-1).date;
    dBlock = rBlock.months.at(-1).date;
    openSteel += openSnap.units["IT/steel-plant"].last_scale;
    blockSteel += blockSnap.units["IT/steel-plant"].last_scale;
  }

  // Under British Mediterranean blockade, Italy's steel output drops sharply (choked by 5-unit Alpine rail cap)
  assert.ok(openSteel > blockSteel + 8, `Open-sea Italian steel (${openSteel}) should far exceed blockaded (${blockSteel})`);
  // All 5 currencies remain finite & realistic under simultaneous floating FX
  for (const code of ["USD", "GBP", "FRF", "RM", "ITL"]) {
    const r = blockSnap.monetary.rates[code].rate;
    assert.ok(Number.isFinite(r) && r > 0, `rate ${code} invalid: ${r}`);
  }
  // All 5 countries produce structured fiscal reports each month (6 months * 5 countries = 30 rows)
  assert.equal(openSnap.fiscal_reports.length, 30);
});

test("预算采购在自然月变更，前置付款发生部分执行时跳过后续条款", async () => {
  const world = newWorld();
  zone(world, "home", "HOME", "A", { steel: 5 });
  commodity(world, "steel", 5, "industrial");
  addMonetary(world);
  const treasury = organization(world, "treasury", "home", 100, { org_kind: "state" });
  const issuer = organization(world, "issuer", "home", 0, { org_kind: "issuer" });
  const supplier = organization(world, "supplier", "home", 0, { inventory: { steel: 20 }, market_min_prices: { steel: 5 } });
  world.state_economy = { HOME: defaultRegime("HOME", treasury.id, issuer.id, { budget: {
    budget_id: "standing", enacted_case_id: null, effective_from_month: 1, expires_after_month: null,
    treasury_id: treasury.id, debt_ceiling: 50, lines: [{ kind: "military_upkeep", priority: 1, monthly_cap: 0, pay_per_personnel: 1 }],
  } }) };
  mandate(world, "budget-adjust", treasury.id, "update_budget_line", "HOME");
  mandate(world, "pay", treasury.id, "transfer_money", treasury.id);
  const budget = world.mandates["budget-adjust"];
  const transfer = world.mandates.pay;
  const cmd = (id, step, grant, op_type, payload, dependencies = []) => ({
    cmd_id: id, source_ruling_id: id, source_type: "gm_override", op_type, payload,
    apply_phase: "pre_stage1", economic_substep: step, quantity_policy: "best_effort",
    ...(dependencies.length ? { requires_commands: dependencies } : {}),
    authority_claim: { seat_id: null, operator_id: "gm", principal_id: treasury.id, actor_id: treasury.id,
      effective_tick: 1, mandate_id: grant.id, target_id: grant.target_ref },
  });
  const upkeep = cmd("update-upkeep", 2, budget, "UpdateBudgetLine", { kind: "military_upkeep", monthly_cap: 0, pay_per_personnel: 2 });
  const order = cmd("order", 2, budget, "UpdateBudgetLine", { kind: "procurement", monthly_cap: 50, good_id: "steel", qty: 4, max_price: 8 });
  const opts = { economy_version: DYNAMIC, start_date: START_DATE, months: 2,
    fiscal_command_version: 2, authority: { seats: {}, host_operator_ids: ["gm"] } };
  const success = await simulateTurn(world, { ...opts, commands: [upkeep, order] });
  assertCleanConservation(success);
  assert.equal(success.snapshot.state_economy.HOME.budget.lines[0].pay_per_personnel, 2);
  assert.equal(success.receipts.find(row => row.cmd_id === "update-upkeep").details.before_pay_per_personnel, 1);
  assert.equal(success.snapshot.fiscal_reports.find(row => row.month === 1).spend_procurement, 0);
  assert.ok(success.snapshot.fiscal_reports.find(row => row.month === 2).spend_procurement > 0);
  const pay = cmd("pay-all", 1, transfer, "TransferMoney", { recipient: supplier.id, qty: 200 });
  const deferred = await simulateTurn(world, { ...opts, commands: [pay, { ...order, requires_commands: [pay.cmd_id] }] });
  assertCleanConservation(deferred);
  assert.equal(deferred.receipts[0].status, "partially_applied");
  assert.equal(deferred.receipts[1].status, "no_effect");
  assert.equal(deferred.receipts[1].details.reason, "dependency_not_fulfilled");
  assert.equal(deferred.snapshot.state_economy.HOME.budget.lines.length, 1);
  const early = { ...order, economic_substep: 1, requires_commands: [pay.cmd_id] };
  const reversed = await simulateTurn(world, { ...opts, commands: [early, pay] });
  assert.deepEqual(reversed.receipts.map(row => row.cmd_id), [pay.cmd_id, early.cmd_id]);
  await assert.rejects(simulateTurn(world, { ...opts, commands: [early, { ...pay, economic_substep: 2 }] }), /前置命令不能晚于/u);
});

test("生效过境条款使用现有运力，并以双方选择的币种清算，期满收回新增通行", async () => {
  const world = newWorld();
  zone(world, "from", "HOME", "A", { steel: 2 });
  zone(world, "to", "ABROAD", "B", { steel: 20 });
  commodity(world, "steel", 2, "L2");
  addMonetary(world, [["A", 1], ["B", 1]]);
  const seller = organization(world, "seller", "from", 0, { inventory: { steel: 50 }, market_min_prices: { steel: 2 } });
  const buyer = household(world, "buyer", "to", 8, 500, { l2_per_capita: { steel: 1 }, reinvestment_rate: 0 });
  const carrier = organization(world, "carrier", "from", 0);
  world.transport_links.track = {
    id: "track", from_zone_id: "from", to_zone_id: "to", carrier_org_id: carrier.id, customs_org_id: null,
    phys_capacity: 4, unit_freight_cost: 0, unit_tariff: 0, transit_delay: 0, in_transit: [], last_flow: {},
  };
  const terms = { agreement_id: "bilateral", countries: ["HOME", "ABROAD"], corridors: ["track"], from_month: 1, through_month: 1,
    clearing: { buyer: buyer.id, seller: seller.id, currency: "B", goods: ["steel"] } };
  const closed = await simulateTurn(world, { economy_version: DYNAMIC, start_date: START_DATE, months: 2, trade_agreements: [terms] });
  assertCleanConservation(closed);
  const delivered = closed.logistics.dispatches.filter(row => row.shipper_id === seller.id && row.payer_id === buyer.id);
  assert.ok(delivered.length);
  assert.ok(delivered.reduce((n, row) => n + row.qty, 0) <= 4);
  assert.ok(delivered.every(row => row.eta_tick === 1));
  assert.ok(closed.logistics.settlements.flatMap(row => row.payments).some(payment =>
    payment.agreement_id === "bilateral" && payment.invoice_currency === "B" && payment.recipient_currency === "A"));
});

const allocationId = "allocation/bill/bridge";
function grantWorld(monthly_cap = 20) {
  const world = newWorld();
  zone(world, "home", "HOME", "A", { food: 1 });
  commodity(world, "food", 1, "L1");
  addMonetary(world);
  organization(world, "treasury", "home", 120, { org_kind: "state" });
  organization(world, "issuer", "home", 0, { org_kind: "issuer" });
  organization(world, "town", "home", 0, { org_kind: "state" });
  world.state_economy = { HOME: defaultRegime("HOME", "treasury", "issuer", { budget: {
    budget_id: "budget", enacted_case_id: null, effective_from_month: 1, expires_after_month: null,
    treasury_id: "treasury", debt_ceiling: 0, lines: [{ kind: "local_grant", commitment_id: "bridge", monthly_cap, priority: 1 }],
  } }) };
  mandate(world, allocationId, "treasury", "transfer_money", "treasury");
  world.mandates[allocationId].params.maximum = 30;
  world.politics = { jurisdictions: {}, actors: {}, chambers: {}, caucuses: {}, seats: {}, terms: {}, grants: {}, elections: {},
    matters: { bill: { id: "bill", kind: "budget", phase: "enacted", revision: 2,
      offers: [{ id: "bridge", jurisdiction: "town", status: "accepted", payer: "treasury", recipient: "town",
        amount: 30, mandate: allocationId }] } } };
  return world;
}

const grantOptions = { economy_version: DYNAMIC, start_date: START_DATE, months: 3,
  authority: { seats: {}, host_operator_ids: ["gm"] } };
const grantOrder = (step, qty, policy = "strict") => ({
  cmd_id: "manual", source_ruling_id: "gm-order", source_type: "gm_override", op_type: "TransferMoney",
  payload: { recipient: "town", qty }, apply_phase: "pre_stage1", economic_substep: step, quantity_policy: policy,
  authority_claim: { seat_id: null, operator_id: "gm", principal_id: "treasury", actor_id: "treasury",
    effective_tick: 1, mandate_id: allocationId, target_id: "treasury" },
});

test("地方拨款须有已生效的预算与唯一有效授权，不能选中同名承诺", async () => {
  for (const [reason, alter] of [
    ["协商中", w => w.politics.matters.bill.phase = "negotiation"],
    ["未授予", w => delete w.mandates[allocationId]],
    ["已撤销", w => w.mandates[allocationId].active = false],
    ["未到期", w => w.mandates[allocationId].starts_at_tick = 2],
    ["错账户", w => w.mandates[allocationId].target_ref = "town"],
    ["同名", w => {
      const other = structuredClone(w.politics.matters.bill);
      other.id = "other";
      other.offers[0].mandate = "allocation/other/bridge";
      w.mandates[other.offers[0].mandate] = { ...w.mandates[allocationId], id: other.offers[0].mandate };
      w.politics.matters.other = other;
    }],
  ]) {
    const w = grantWorld();
    alter(w);
    const trial = await simulateTurn(w, grantOptions);
    assert.equal(trial.snapshot.actors.town.cash, 0, reason);
    if (reason === "同名") {
      w.state_economy.HOME.budget.legislative_matter_id = "bill";
      const named = await simulateTurn(w, grantOptions);
      assert.equal(named.snapshot.actors.town.cash, 30);
      assert.deepEqual(named.snapshot.op_log.filter(op => op.op_type === "TransferMoney")
        .map(op => [op.mandate_id, op.payload.revision]), [[allocationId, 2], [allocationId, 2]]);
    }
  }
});

test("地方拨款按授权上限和原币最小单位支付，不得四舍五入扩大申请或余额", async () => {
  const w = grantWorld();
  w.mandates[allocationId].params.maximum = 10.007;
  await assert.rejects(simulateTurn(w, { ...grantOptions, commands: [grantOrder(1, 9.999)] }), /最小单位/);
  const trial = await simulateTurn(w, { ...grantOptions, commands: [grantOrder(1, 9.999, "best_effort")] });
  assert.equal(trial.receipts[0].approved_qty, 9.99);
  assert.equal(trial.receipts[0].applied_qty, 9.99);
  assert.equal(trial.snapshot.actors.town.cash, 10);
  assertCleanConservation(trial);
});

test("地方拨款累计限额跨月、跨回合，自动和手动共用已付记录", async () => {
  const base = grantWorld(30);
  const auto = await simulateTurn(base, grantOptions);
  assertCleanConservation(auto);
  assert.equal(auto.snapshot.actors.town.cash, 30);
  assert.equal(base.actors.town.cash, 0);
  const legacy = await simulateTurn(base, { ...grantOptions, allocation_version: 1 });
  assert.equal(legacy.snapshot.actors.town.cash, 90, "旧局仍按原规则复算");
  const first = await simulateTurn(grantWorld(), { ...grantOptions, months: 1 });
  const continued = await simulateTurn(first.snapshot, { ...grantOptions, start_date: "1936-02-01", months: 2 });
  assert.equal(continued.snapshot.actors.town.cash, 30);
  assert.deepEqual(continued.snapshot.fiscal_reports.map(r => r.spend_local_grant), [20, 10, 0]);
  await assert.rejects(simulateTurn(grantWorld(), { ...grantOptions, commands: [grantOrder(2, 20)] }), /额度/);
  for (const [step, amount, actual] of [[1, 20, 20], [2, 20, 10], [3, 20, 0]]) {
    const trial = await simulateTurn(grantWorld(), { ...grantOptions, commands: [grantOrder(step, amount, "best_effort")] });
    assertCleanConservation(trial);
    assert.equal(trial.receipts[0].applied_qty, actual);
    assert.equal(trial.snapshot.actors.town.cash, 30);
    assert.equal(trial.snapshot.fiscal_reports.reduce((sum, r) => sum + r.spend_local_grant, 0), 30);
    assert.equal(trial.snapshot.op_log.filter(o => o.mandate_id === allocationId)
      .reduce((sum, o) => sum + o.payload.applied_qty, 0), 30);
  }
});

function monetizedBudget() {
  const w = grantWorld(30);
  w.actors.treasury.cash = 0;
  w.politics.matters.bill.offers[0].amount = w.mandates[allocationId].params.maximum = 300;
  w.state_economy.HOME.budget.debt_ceiling = 300;
  w.state_economy.HOME.central_bank.monetization_limit_per_quarter = 30;
  return w;
}

test("央行只在自然季度重置认购限额，跨季、年末与不同回合长度一致", async () => {
  for (const [startMonth, cadence, expected] of [
    [1, [3], [30, 0, 0]], [1, [1, 1, 1], [30, 0, 0]], [1, [2, 2], [30, 0, 0, 30]],
    [2, [3], [30, 0, 30]], [12, [2], [30, 30]],
  ]) {
    let w = monetizedBudget();
    let offset = startMonth - 1;
    for (const months of cadence) {
      const start_date = new Date(Date.UTC(1936, offset, 1)).toISOString().slice(0, 10);
      const result = await simulateTurn(w, { ...grantOptions, start_date, months });
      assertCleanConservation(result);
      w = result.snapshot;
      offset += months;
    }
    assert.deepEqual(w.fiscal_reports.map(r => r.bonds_sold_cb), expected, JSON.stringify(cadence));
  }
});

test("逐券本金与直接发行在财政报告各计一次，回笼不得冲销尚未到期的债券", async () => {
  const w = monetizedBudget();
  for (const op of ["issue", "redeem"]) {
    mandate(w, op, "issuer", "currency_" + op, "treasury");
    w.mandates[op].params.maximum = 100;
  }
  const run = (base, operation, amount, start_date) => simulateTurn(base, { ...grantOptions, months: 1, start_date,
    policies: { treasury_money: [{ mandate_id: operation, treasury_id: "treasury", operation, amount }] } });
  const mixed = await run(w, "issue", 10, START_DATE);
  assert.equal(mixed.snapshot.actors.treasury.public_debt.issuer, 30);
  assert.equal(mixed.snapshot.fiscal_reports[0].bonds_sold_cb, 20);
  assert.equal(mixed.snapshot.fiscal_reports[0].sovereign_debt_outstanding, 30);
  const next = structuredClone(mixed.snapshot);
  next.state_economy.HOME.budget = null;
  next.actors.treasury.cash += 20;
  next.actors.town.cash -= 20;
  const redeemed = await run(next, "redeem", 10, "1936-02-01");
  assert.equal(redeemed.snapshot.fiscal_reports.at(-1).sovereign_debt_outstanding, 20);
  assert.equal(redeemed.snapshot.actors.issuer.public_bonds.treasury, 20);
  await assert.rejects(run(next, "redeem", 15, "1936-02-01"), /本金/);
});
test("公共工程只能按现金及实际采购扩容，空标、部分成交与旧版预留分列", async () => {
  const run = async (stock, version = 2) => {
    const world = newWorld();
    zone(world,"home","HOME","A",{steel:5});
    zone(world,"port","HOME","A",{steel:5});
    commodity(world,"steel",5,"industrial");
    addMonetary(world);
    organization(world,"treasury","home",100,{org_kind:"state"});
    organization(world,"issuer","home",0,{org_kind:"issuer"});
    organization(world,"builder","home",0,{inventory:{steel:stock},market_min_prices:{steel:5}});
    organization(world,"carrier","home",0);
    world.transport_links.link = {id:"link",from_zone_id:"home",to_zone_id:"port",carrier_org_id:"carrier",
      customs_org_id:null,phys_capacity:20,unit_freight_cost:0.5,unit_tariff:0,transit_delay:0,in_transit:[],last_flow:{}};
    mandate(world,"road","carrier","transit_pass","link");
    world.state_economy = { HOME:defaultRegime("HOME","treasury","issuer",{budget:{
      budget_id:"home/budget",enacted_case_id:null,effective_from_month:1,expires_after_month:null,
      treasury_id:"treasury",debt_ceiling:0,lines:[
        {kind:"public_service",priority:2,monthly_cap:0,recipient_unit_ids:[]},
        {kind:"public_works",priority:1,monthly_cap:50,contractor_id:"builder",target_link_id:"link",
          capacity_gain_per_unit:0.2,good_id:"steel",qty:10,max_price:5},
      ]}}) };
    const result = await simulateTurn(world,{economy_version:DYNAMIC,start_date:START_DATE,months:1,
      fiscal_accounting_version:2,fiscal_terms_version:version});
    assertCleanConservation(result);
    const paid = result.snapshot.fiscal_reports[0].spend_public_works;
    const line = result.budget_coverage[0].lines?.[1];
    if (version === 2) {
      assert.equal(line.direct_paid,0);
      assert.equal(line.procurement_paid,paid);
    } else assert.equal(line,undefined);
    return {paid,capacity:result.snapshot.transport_links.link.phys_capacity};
  };
  assert.deepEqual(await run(0,1),{paid:0,capacity:30});
  assert.deepEqual(await run(0),{paid:0,capacity:20});
  const partial = await run(3);
  assert.ok(partial.paid>0 && partial.paid<50);
  assert.ok(Math.abs(partial.capacity-20-0.2*partial.paid)<1e-8);
});

test("临时预算按实际经济月恢复，不能指定空白工程、重叠期限或跟随修改其他参数",async ()=>{
  const world = newWorld();
  zone(world,"home","HOME","A",{steel:5});
  commodity(world,"steel",5,"industrial");
  addMonetary(world);
  organization(world,"treasury","home",300,{org_kind:"state"});
  organization(world,"issuer","home",0,{org_kind:"issuer"});
  organization(world,"builder","home",0);
  world.state_economy = { HOME:defaultRegime("HOME","treasury","issuer",{budget:{
    budget_id:"home/budget",enacted_case_id:null,effective_from_month:1,expires_after_month:4,
    treasury_id:"treasury",debt_ceiling:0,lines:[
      {kind:"public_works",priority:1,monthly_cap:12,contractor_id:"builder"},
    ]}}) };
  mandate(world,"budget","treasury","update_budget_line","HOME");
  const opts = {economy_version:DYNAMIC,start_date:START_DATE,months:3,
    fiscal_command_version:2,fiscal_accounting_version:2,authority:{seats:{},host_operator_ids:["gm"]}};
  const term = {cmd_id:"M2",source_ruling_id:"M2",source_type:"gm_override",op_type:"UpdateBudgetLine",
    payload:{kind:"public_works",monthly_cap:25,duration_months:1},apply_phase:"pre_stage1",economic_substep:2,quantity_policy:"strict",
    authority_claim:{seat_id:null,operator_id:"gm",principal_id:"treasury",actor_id:"treasury",effective_tick:1,
      mandate_id:"budget",target_id:"HOME"}};
  const result = await simulateTurn(world,{...opts,commands:[term]});
  assertCleanConservation(result);
  assert.deepEqual(result.snapshot.fiscal_reports.map(row=>row.spend_public_works),[12,25,12]);
  assert.deepEqual(result.budget_coverage.map(row=>row.lines[0].direct_paid),[12,25,12]);
  assert.equal(result.receipts[0].details.last_month,2);
  assert.deepEqual(result.snapshot.state_economy.HOME.budget.lines,world.state_economy.HOME.budget.lines);
  const longer = {...term,payload:{...term.payload,duration_months:2}};
  const twoMonths = await simulateTurn(world,{...opts,months:2,commands:[longer]});
  assert.deepEqual(twoMonths.snapshot.state_economy.HOME.budget.lines[0].cap_term,{last_month:3,restore_cap:12});
  const next = await simulateTurn(twoMonths.snapshot,{...opts,start_date:"1936-03-01",months:2,commands:[]});
  assert.deepEqual(next.snapshot.fiscal_reports.slice(-2).map(row=>row.spend_public_works),[25,12]);
  assert.equal(next.snapshot.state_economy.HOME.budget.lines[0].cap_term,undefined);
  for (const invalid of [{duration_months:0},{duration_months:1.5},{duration_months:9},{wage_share:0}])
    await assert.rejects(simulateTurn(world,{...opts,commands:[{...term,payload:{...term.payload,...invalid}}]}),/临时/);
  await assert.rejects(simulateTurn(world,{...opts,commands:[longer,{...term,cmd_id:"M3",economic_substep:3}]}),/已有临时/);
  world.state_economy.HOME.budget.lines=[];
  const empty = {...term,payload:{kind:"public_works",monthly_cap:25}};
  await assert.rejects(simulateTurn(world,{...opts,commands:[empty]}),/承包方/);
  await assert.rejects(simulateTurn(world,{...opts,commands:[{...empty,payload:{...empty.payload,contractor_id:"treasury"}}]}),/承包方/);
  const old = await simulateTurn(world,{...opts,commands:[empty],fiscal_terms_version:1});
  assert.equal(old.snapshot.state_economy.HOME.budget.lines[0].contractor_id,"treasury");
});

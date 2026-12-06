import test from "node:test";
import assert from "node:assert/strict";
import { newWorld, simulateTurn } from "../dist/index.js";
import { commodity, household, mandate, organization, plant, zone } from "../../../scenarios/economy-crises/fixtures.mjs";

const START_DATE = "1936-01-01";
const DYNAMIC = "dynamic-market-v2";

function nextMonthDate(start, months) {
  const d = new Date(start);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function assertConservation(preview, currencies = []) {
  for (const month of preview.months ?? [{ conservation: preview.conservation }]) {
    for (const metric of ["base_cash_err", "flow_err", "contract_err", "net_fin_err", "actor_cf_err", "pool_gap"]) {
      assert.ok(Math.abs(month.conservation[metric] ?? 0) < 1e-6, `${metric}=${month.conservation[metric]}`);
    }
    for (const code of currencies) {
      assert.ok(Math.abs(month.conservation[`cash_err/${code}`] ?? 0) < 1e-6, `cash_err/${code}=${month.conservation[`cash_err/${code}`]}`);
    }
  }
}

function addMonetary(world, specs, channels, reserveCash = 50000) {
  world.monetary = {
    version: "fixed-v1",
    reference_currency: specs[0][0],
    currencies: Object.fromEntries(specs.map(([code, opening, issuerCountry]) => [
      code,
      { name: code, decimals: 2, opening_rate: opening, ...(issuerCountry ? { issuer_country_id: issuerCountry } : {}) },
    ])),
    rates: Object.fromEntries(specs.map(([code, opening]) => [
      code,
      { rate: opening, version: `${code}-0`, effective_date: START_DATE, source: "test" },
    ])),
    reserves: Object.fromEntries(specs.map(([code]) => [code, `reserve-${code}`])),
    ...(channels ? { channels } : {}),
  };
  const firstZone = Object.values(world.market_zones)[0];
  for (const [code, , issuerCountry] of specs) {
    const z = Object.values(world.market_zones).find(item => item.currency === code) ?? firstZone;
    const cash = typeof reserveCash === "object" ? (reserveCash[code] ?? 50000) : reserveCash;
    const res = organization(world, `reserve-${code}`, z.id, cash, {
      org_kind: "fx_reserve",
      currency: code,
      country_id: issuerCountry ?? z.country_id,
    });
    res.cash = cash;
  }
}

function occupiedDecreeBase(fiscalId, unitCurr, taxCurrencies, settlementPolicy, openOfferShares = {}) {
  return {
    unit_of_account: unitCurr,
    tax_currencies: taxCurrencies,
    settlement_policy: settlementPolicy,
    fiscal_account_id: fiscalId,
    tax_code: {
      sales_tax_by_tier: { L1: 0.1 },
      corporate_profit_tax: 0.2,
    },
    minimum_wage: 0,
    wage_priority: false,
    collective_bargaining_weight: 0,
    price_caps: {},
    ration_tiers: {},
    min_reserve_ratio: 0.05,
    deposit_insurance: false,
    ban_inventory_investment: false,
    ban_portfolio_exchange: false,
    open_offer_shares: openOfferShares,
    public_pricing_owners: [],
    governance_status: "occupied",
  };
}

test("M1 场景 1A：占领区改法币不自动换汇（exclusive 休克 vs 显式换汇 vs multi_currency 税收驱动）", async () => {
  function buildOccupiedWorld(settlementPolicy) {
    const world = newWorld();
    const occZone = zone(world, "wallonia", "DE", "BEF", { food: 10 });
    zone(world, "berlin", "DE", "RM", { food: 1 });
    commodity(world, "food", 1, "L1");
    addMonetary(world, [["USD", 1, "US"], ["RM", 0.4, "DE"], ["BEF", 0.04, "BE"]]);

    const deFiscal = organization(world, "de-occ-treasury", "wallonia", 0, {
      org_kind: "state",
      currency: "RM",
      country_id: "DE",
    });
    const workers = household(world, "wallonia-workers", "wallonia", 10, 500, {
      currency: "BEF",
      country_id: "DE",
      l1_per_capita: { food: 1 },
      reinvestment_rate: 0,
    });
    const farm = organization(world, "wallonia-farm", "wallonia", 200, {
      org_kind: "enterprise",
      currency: "BEF",
      country_id: "DE",
      inventory: { food: 100 },
      market_min_prices: { food: 10 },
    });
    plant(world, farm, "food", 20, {
      pop_id: workers.id,
      requested_workers: 5,
      wage_per_hour: 10,
      signed_month: 0,
      contract_months: 6,
    });

    occZone.decree = occupiedDecreeBase(deFiscal.id, "BEF", ["BEF"], { mode: "exclusive" }, { [farm.id]: 1 });
    mandate(world, "m-decree", "de-occ-treasury", "set_market_decree", "wallonia");
    mandate(world, "m-fx-workers", "wallonia-workers", "exchange_currency", "wallonia-workers");

    const authority = { seats: {}, host_operator_ids: ["gm"] };
    const switchCmd = {
      cmd_id: "CMD-DECREE-RM",
      source_ruling_id: "R-1",
      source_type: "gm_override",
      apply_phase: "pre_stage1",
      economic_substep: 1,
      authority_claim: {
        seat_id: null,
        operator_id: "gm",
        principal_id: "de-occ-treasury",
        actor_id: "de-occ-treasury",
        mandate_id: "m-decree",
        target_id: "wallonia",
        effective_tick: 1,
      },
      quantity_policy: "strict",
      op_type: "SetMarketDecree",
      payload: {
        unit_of_account: "RM",
        tax_currencies: ["RM"],
        settlement_policy: settlementPolicy,
      },
    };
    return { world, authority, switchCmd };
  }

  // Branch 1: exclusive without FX -> real liquidity shock, zero RM balance untouched
  const b1 = buildOccupiedWorld({ mode: "exclusive" });
  const r1 = await simulateTurn(b1.world, {
    economy_version: DYNAMIC,
    start_date: START_DATE,
    months: 1,
    commands: [b1.switchCmd],
    authority: b1.authority,
  });
  assertConservation(r1, ["USD", "RM", "BEF"]);
  const w1 = r1.snapshot.actors["wallonia-workers"];
  assert.equal(w1.cash, 500, "改法币不得自动修改住户原有 BEF 余额");
  assert.equal(w1.cash_by_currency?.RM ?? 0, 0, "未换汇前不得凭空生成 RM");
  assert.equal(w1.l1_satisfaction, 0, "exclusive 强推新法币且无供给时应发生真实流动性休克与断粮");
  assert.equal(r1.snapshot.market_reports.at(-1).collected_tax, 0);

  // Branch 2: exclusive + ExchangeCurrency (BEF -> RM) -> clears in RM & collects RM tax
  const b2 = buildOccupiedWorld({ mode: "exclusive" });
  const fxCmd = {
    cmd_id: "CMD-FX-WORKERS",
    source_ruling_id: "R-2",
    source_type: "gm_override",
    apply_phase: "pre_stage1",
    economic_substep: 1,
    authority_claim: {
      seat_id: null,
      operator_id: "gm",
      principal_id: "wallonia-workers",
      actor_id: "wallonia-workers",
      mandate_id: "m-fx-workers",
      target_id: "wallonia-workers",
      effective_tick: 1,
    },
    quantity_policy: "best_effort",
    op_type: "ExchangeCurrency",
    payload: { from_currency: "BEF", to_currency: "RM", qty: 40 },
  };
  const r2 = await simulateTurn(b2.world, {
    economy_version: DYNAMIC,
    start_date: START_DATE,
    months: 1,
    commands: [b2.switchCmd, fxCmd],
    authority: b2.authority,
  });
  assertConservation(r2, ["USD", "RM", "BEF"]);
  const w2 = r2.snapshot.actors["wallonia-workers"];
  assert.ok(w2.cash < 500, "显式换汇后 BEF 余额应真实扣减");
  assert.ok(w2.l1_satisfaction >= 0.99, `换得 RM 后应能正常购粮，实际 l1_satisfaction=${w2.l1_satisfaction}`);
  const rep2 = r2.snapshot.market_reports.find(m => m.zone_id === "wallonia");
  assert.ok((rep2.turnover_by_currency.RM ?? 0) > 0, "应记录 RM 成交额");
  assert.ok(rep2.collected_tax > 0, "占领方应以 RM 实际征收到税款");
  assert.ok((r2.snapshot.actors["de-occ-treasury"].cash ?? 0) > 0, "占领财政金库应实际收到 RM 税款");

  // Branch 3: multi_currency (BEF + RM allowed in private trade, tax_currencies = ["RM"])
  const b3 = buildOccupiedWorld({ mode: "multi_currency", allowed_currencies: ["BEF", "RM"] });
  const r3 = await simulateTurn(b3.world, {
    economy_version: DYNAMIC,
    start_date: START_DATE,
    months: 1,
    commands: [b3.switchCmd],
    authority: b3.authority,
  });
  assertConservation(r3, ["USD", "RM", "BEF"]);
  const w3 = r3.snapshot.actors["wallonia-workers"];
  assert.ok(w3.l1_satisfaction >= 0.99, `多币过渡模式下应可用 BEF 直接买粮，实际 l1_satisfaction=${w3.l1_satisfaction}`);
  const rep3 = r3.snapshot.market_reports.find(m => m.zone_id === "wallonia");
  assert.ok((rep3.turnover_by_currency.BEF ?? 0) > 0, "应记录 BEF 私人成交额");
  assert.ok(rep3.assessed_tax > 0, "应记下法定应征税额");
  assert.equal(rep3.collected_tax, 0, "在纳税人取得 RM 前，只收 RM 的法定税实收为 0");
});

test("M1 场景 1B：格雷欣法则（多币市场优先花出近期贬值更快的劣币）", async () => {
  const world = newWorld();
  const z = zone(world, "occ", "DE", "RM", { food: 2.5 });
  commodity(world, "food", 1, "L1");
  addMonetary(world, [["USD", 1, "US"], ["RM", 0.4, "DE"], ["RKK", 0.2, "DE"]]);
  world.monetary.rate_history = [
    { USD: 1, RM: 0.4, RKK: 0.4 },
    { USD: 1, RM: 0.4, RKK: 0.25 },
  ];

  const fiscal = organization(world, "treasury", "occ", 0, { org_kind: "state", currency: "RM", country_id: "DE" });
  household(world, "buyer", "occ", 10, 100, {
    currency: "RM",
    cash_by_currency: { RKK: 100 },
    l1_per_capita: { food: 1 },
    reinvestment_rate: 0,
  });
  const seller = organization(world, "seller", "occ", 0, {
    org_kind: "enterprise",
    currency: "RM",
    inventory: { food: 100 },
    market_min_prices: { food: 2.5 },
  });
  z.decree = occupiedDecreeBase(
    fiscal.id,
    "RM",
    ["RM"],
    { mode: "multi_currency", allowed_currencies: ["RM", "RKK"] },
    { [seller.id]: 1 },
  );

  const preview = await simulateTurn(world, { economy_version: DYNAMIC, start_date: START_DATE, months: 1 });
  assertConservation(preview, ["USD", "RM", "RKK"]);
  const afterBuyer = preview.snapshot.actors.buyer;
  assert.ok((afterBuyer.cash_by_currency?.RKK ?? 0) < 100, "贬值劣币 RKK 应被优先花出");
  assert.equal(afterBuyer.cash, 100, "RKK 足够支付时，良币 RM 应被留存不被消耗");
  const rep = preview.snapshot.market_reports.find(m => m.zone_id === "occ");
  assert.ok((rep.turnover_by_currency.RKK ?? 0) > 0, "多币成交应计入 RKK");
  assert.equal(rep.turnover_by_currency.RM ?? 0, 0);
});

test("M1 场景 1C：客观市场不替犯错政府自动修正限价法令", async () => {
  const world = newWorld();
  const z = zone(world, "z1", "DE", "BEF", { food: 10 });
  commodity(world, "food", 1, "L1");
  addMonetary(world, [["USD", 1, "US"], ["RM", 0.4, "DE"], ["BEF", 0.04, "BE"]]);
  const fiscal = organization(world, "de-treasury", "z1", 0, { org_kind: "state", currency: "RM", country_id: "DE" });
  household(world, "pop1", "z1", 10, 100, {
    currency: "RM",
    l1_per_capita: { food: 1 },
    reinvestment_rate: 0,
  });
  organization(world, "farm1", "z1", 0, {
    org_kind: "enterprise",
    currency: "RM",
    inventory: { food: 50 },
    market_min_prices: { food: 3 },
  });
  z.decree = {
    ...occupiedDecreeBase(fiscal.id, "BEF", ["BEF"], { mode: "exclusive" }),
    price_caps: { food: 0.2 },
  };
  mandate(world, "m-decree", "de-treasury", "set_market_decree", "z1");

  const preview = await simulateTurn(world, {
    economy_version: DYNAMIC,
    start_date: START_DATE,
    months: 1,
    commands: [{
      cmd_id: "CMD-SWITCH-ONLY",
      source_ruling_id: "R-1",
      source_type: "gm_override",
      apply_phase: "pre_stage1",
      economic_substep: 1,
      authority_claim: {
        seat_id: null,
        operator_id: "gm",
        principal_id: "de-treasury",
        actor_id: "de-treasury",
        mandate_id: "m-decree",
        target_id: "z1",
        effective_tick: 1,
      },
      quantity_policy: "strict",
      op_type: "SetMarketDecree",
      payload: { unit_of_account: "RM", tax_currencies: ["RM"] },
    }],
    authority: { seats: {}, host_operator_ids: ["gm"] },
  });

  assertConservation(preview, ["USD", "RM", "BEF"]);
  assert.equal(preview.snapshot.market_zones.z1.decree.price_caps.food, 0.2, "系统不得替政府自动重算未显式调整的限价");
  const foodClearing = preview.markets.find(m => m.zone_id === "z1" && m.good_id === "food");
  assert.equal(foodClearing?.volume ?? 0, 0, "限价低于卖方成本时市场应客观成交为 0");
  assert.equal(preview.snapshot.actors.pop1.l1_satisfaction, 0);
});

test("M1 场景 2：同国多币（在岸 CNY 固定 + 离岸 CNH 浮动 + 单向/限额通道）与真实汇率崩盘", async () => {
  const world = newWorld();
  const zOnshore = zone(world, "shanghai", "CN", "CNY", { food: 3.33, cloth: 33.33 });
  const zOffshore = zone(world, "hk", "CN", "CNH", { food: 3.33, cloth: 33.33 });
  zone(world, "ny", "US", "USD", { food: 1, cloth: 10 });
  commodity(world, "food", 1, "L1");
  commodity(world, "cloth", 10, "L2");

  // Single country CN issues CNY (fixed peg) and CNH (floating)
  addMonetary(world, [["USD", 1, "US"], ["CNY", 0.3, "CN"], ["CNH", 0.3, "CN"]], [
    { from: "CNH", to: "USD", receive_account: "reserve-CNH", pay_account: "reserve-USD" },
    { from: "USD", to: "CNH", receive_account: "reserve-USD", pay_account: "reserve-CNH" },
    { from: "CNY", to: "CNH", receive_account: "reserve-CNY", pay_account: "reserve-CNH", monthly_quota: 500 },
    // Note: NO CNH -> CNY channel! Offshore CNH cannot freely convert back to onshore CNY
  ], { USD: 80000, CNY: 50000, CNH: 500 });
  const issuerCny = organization(world, "issuer-cny", "shanghai", 0, { org_kind: "issuer", currency: "CNY", country_id: "CN", issued_currency_liability: 0 });
  const issuerCnh = organization(world, "issuer-cnh", "hk", 0, { org_kind: "issuer", currency: "CNH", country_id: "CN", issued_currency_liability: 0 });
  const issuerUsd = organization(world, "issuer-usd", "ny", 0, { org_kind: "issuer", currency: "USD", country_id: "US", issued_currency_liability: 0 });
  world.monetary.authorities = {
    USD: {
      currency_id: "USD", issuer_country_id: "US", issuer_org_id: issuerUsd.id,
      policy_rate: 0.005, discount_window_enabled: false, lolr_collateral_haircut: 0.25,
      lolr_monthly_limit: 0, monetization_limit_per_quarter: 0, fx_regime: "fixed",
    },
    CNY: {
      currency_id: "CNY", issuer_country_id: "CN", issuer_org_id: issuerCny.id,
      policy_rate: 0.005, discount_window_enabled: false, lolr_collateral_haircut: 0.25,
      lolr_monthly_limit: 0, monetization_limit_per_quarter: 0, fx_regime: "fixed",
    },
    CNH: {
      currency_id: "CNH", issuer_country_id: "CN", issuer_org_id: issuerCnh.id,
      policy_rate: 0.005, discount_window_enabled: false, lolr_collateral_haircut: 0.25,
      lolr_monthly_limit: 0, monetization_limit_per_quarter: 0, fx_regime: "floating",
    },
  };

  const cnTreasury = organization(world, "cn-treasury", "shanghai", 2000, {
    org_kind: "state",
    currency: "CNY",
    country_id: "CN",
    cash_by_currency: { CNH: 30000 },
  });
  mandate(world, "m-issue-cnh", issuerCnh.id, "currency_issue", cnTreasury.id);
  world.mandates["m-issue-cnh"].params = { maximum: 5000000 };
  mandate(world, "m-fx-treasury", cnTreasury.id, "exchange_currency", cnTreasury.id);

  // Domestic HK households hold ample CNH and buy scarce cloth every month while CNH collapses
  household(world, "hk-pop", "hk", 10, 15000, {
    currency: "CNH",
    country_id: "CN",
    l1_per_capita: { food: 0.5 },
    l2_per_capita: { cloth: 10 },
    savings_propensity: 0.85,
    reinvestment_rate: 0,
  });
  const hkShop = organization(world, "hk-shop", "hk", 0, {
    org_kind: "enterprise",
    currency: "CNH",
    country_id: "CN",
    inventory: { food: 500, cloth: 2 },
    market_min_prices: { food: 3.33, cloth: 40 },
  });
  plant(world, hkShop, "cloth", 2, null);
  zOnshore.decree = occupiedDecreeBase(cnTreasury.id, "CNY", ["CNY"], { mode: "exclusive" });
  zOffshore.decree = occupiedDecreeBase(cnTreasury.id, "CNH", ["CNH"], { mode: "exclusive" }, { [hkShop.id]: 1 });

  let current = world;
  let blockedAttemptReceipt = null;
  let quotaCappedReceipt = null;
  for (let m = 0; m < 10; m++) {
    const startDate = nextMonthDate(START_DATE, m);
    const cmds = [
      {
        cmd_id: `CMD-SELL-CNH-${m}`,
        source_ruling_id: `R-SELL-${m}`,
        source_type: "gm_override",
        apply_phase: "pre_stage1",
        economic_substep: 1,
        authority_claim: {
          seat_id: null,
          operator_id: "gm",
          principal_id: cnTreasury.id,
          actor_id: cnTreasury.id,
          mandate_id: "m-fx-treasury",
          target_id: cnTreasury.id,
          effective_tick: current.tick + 1,
        },
        quantity_policy: "best_effort",
        op_type: "ExchangeCurrency",
        payload: { from_currency: "CNH", to_currency: "USD", qty: 2500 },
      },
      {
        cmd_id: `CMD-BLOCKED-CNH-CNY-${m}`,
        source_ruling_id: `R-BLK-${m}`,
        source_type: "gm_override",
        apply_phase: "pre_stage1",
        economic_substep: 1,
        authority_claim: {
          seat_id: null,
          operator_id: "gm",
          principal_id: cnTreasury.id,
          actor_id: cnTreasury.id,
          mandate_id: "m-fx-treasury",
          target_id: cnTreasury.id,
          effective_tick: current.tick + 1,
        },
        quantity_policy: "best_effort",
        op_type: "ExchangeCurrency",
        payload: { from_currency: "CNH", to_currency: "CNY", qty: 100 },
      },
      ...(m === 0 ? [{
        cmd_id: "CMD-QUOTA-CNY-CNH",
        source_ruling_id: "R-QUOTA",
        source_type: "gm_override",
        apply_phase: "pre_stage1",
        economic_substep: 1,
        authority_claim: {
          seat_id: null,
          operator_id: "gm",
          principal_id: cnTreasury.id,
          actor_id: cnTreasury.id,
          mandate_id: "m-fx-treasury",
          target_id: cnTreasury.id,
          effective_tick: current.tick + 1,
        },
        quantity_policy: "best_effort",
        op_type: "ExchangeCurrency",
        payload: { from_currency: "CNY", to_currency: "CNH", qty: 2000 },
      }] : []),
    ];
    const preview = await simulateTurn(current, {
      economy_version: DYNAMIC,
      start_date: startDate,
      months: 1,
      commands: cmds,
      authority: { seats: {}, host_operator_ids: ["gm"] },
      policies: {
        treasury_money: [{ mandate_id: "m-issue-cnh", treasury_id: cnTreasury.id, amount: 50000, operation: "issue" }],
      },
    });
    assertConservation(preview, ["USD", "CNY", "CNH"]);
    if (m === 0) {
      blockedAttemptReceipt = preview.receipts.find(r => r.cmd_id === "CMD-BLOCKED-CNH-CNY-0");
      quotaCappedReceipt = preview.receipts.find(r => r.cmd_id === "CMD-QUOTA-CNY-CNH");
    }
    current = preview.snapshot;
  }

  assert.equal(blockedAttemptReceipt.status, "no_effect");
  assert.equal(blockedAttemptReceipt.details.unfilled_reason, "channel_blocked", "禁止 CNH 回流 CNY 的通道必须拦截");
  assert.ok(quotaCappedReceipt.details.sold <= 500 + 1e-6 && quotaCappedReceipt.details.sold > 0,
    `CNY->CNH 单向通道月配额 500 必须生效，实际 sold=${quotaCappedReceipt.details.sold}`);
  assert.equal(current.monetary.rates.CNY.rate, 0.3, "在岸 CNY 应保持固定汇率不变");
  assert.ok(current.monetary.rates.CNH.rate < 0.08, `离岸 CNH 应大幅贬值形成在岸离岸汇差，实际 rate=${current.monetary.rates.CNH.rate}`);

  // Verify CNH prices break past 8 * openingPrice without static cap
  const openingClothCnh = 10 / 0.3;
  const clothPriceCnh = current.market_zones.hk.prices.cloth;
  assert.ok(clothPriceCnh > openingClothCnh * 8, `CNH 崩盘下物价应突破静态 8 倍开局上限 (${openingClothCnh * 8})，实际=${clothPriceCnh}`);
});

import test from "node:test";
import assert from "node:assert/strict";
import { newWorld, simulateTurn } from "../dist/index.js";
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
      organization(world, `reserve-${code}`, z.id, 5000, { org_kind: "fx_reserve" });
    }
  }
}

function defaultRegime(country, treasuryId, issuerId, overrides = {}) {
  return {
    country_id: country,
    tax_code: { corporate_profit_tax: 0.12, treasury_id: treasuryId, ...(overrides.tax_code ?? {}) },
    budget: overrides.budget ?? null,
    central_bank: {
      issuer_org_id: issuerId, policy_rate: 0.005, discount_window_enabled: false,
      lolr_collateral_haircut: 0.25, lolr_monthly_limit: 0, min_reserve_ratio: 0.05,
      deposit_insurance: false, monetization_limit_per_quarter: 0, fx_regime: "fixed",
      ...(overrides.central_bank ?? {}),
    },
    regulation: { minimum_wages: {}, ...(overrides.regulation ?? {}) },
    sovereign_bonds: overrides.sovereign_bonds ?? {},
  };
}

function assertCleanConservation(preview) {
  for (const month of preview.months ?? [{ conservation: preview.conservation }]) {
    for (const metric of ["base_cash_err", "flow_err", "contract_err", "net_fin_err", "actor_cf_err", "pool_gap"]) {
      assert.ok(Math.abs(month.conservation[metric] ?? 0) < 1e-5, `${metric}=${month.conservation[metric]}`);
    }
  }
}

function makeCmd(id, mandateId, actorId, targetId, opType, payload) {
  return {
    cmd_id: id,
    source_ruling_id: `ruling-${id}`,
    source_type: "gm_override",
    apply_phase: "pre_stage1",
    economic_substep: 1,
    authority_claim: {
      seat_id: null,
      operator_id: "gm",
      principal_id: actorId,
      actor_id: actorId,
      mandate_id: mandateId,
      target_id: targetId,
      effective_tick: 1,
    },
    quantity_policy: "best_effort",
    op_type: opType,
    payload,
  };
}

test("综合民众满意度、L2消费、分区投影与业主退出失业率口径（兼顾 fixed-v1 兼容）", async () => {
  function buildSatWorld({ l2Shortfall = false, highUnemployment = false, suspendBank = false }) {
    const world = newWorld();
    zone(world, "z1", "HOME", "A", { grain: 2, cloth: 5 });
    commodity(world, "grain", 2, "L1");
    commodity(world, "cloth", 5, "L2");
    addMonetary(world, [["A", 1]]);

    const treasury = organization(world, "treasury", "z1", 500, { org_kind: "state" });
    const issuer = organization(world, "issuer", "z1", 0, { org_kind: "issuer" });
    const pool = bank(world, "bank", "z1", 400);
    if (suspendBank) pool.liquidity_suspended = true;

    const workers = household(world, "workers", "z1", 20, 400, {
      l1_per_capita: { grain: 0.5 },
      l2_per_capita: { cloth: 0.8 },
      preferred_credit_pool_id: pool.id,
      inventory: { grain: 20, ...(l2Shortfall ? {} : { cloth: 16 }) },
    });
    // Non-working capitalists must NOT inflate unemployment_rate
    const owners = household(world, "owners", "z1", 20, 800, {
      l1_per_capita: { grain: 0.5 },
      l2_per_capita: { cloth: 0.5 },
      participation_rate: 0,
      inventory: { grain: 20, cloth: 10 },
    });
    assert.equal(owners.participation_rate, 0);

    const farm = organization(world, "farm", "z1", 400, { inventory: { grain: 40 } });
    const mill = organization(world, "mill", "z1", 400, { inventory: { cloth: l2Shortfall ? 0 : 40 } });
    plant(world, farm, "grain", 20, { pop_id: workers.id, requested_workers: highUnemployment ? 2 : 10, wage_per_hour: 1 });
    plant(world, mill, "cloth", l2Shortfall ? 0 : 20, { pop_id: workers.id, requested_workers: highUnemployment ? 2 : 10, wage_per_hour: 1 });

    world.state_economy = { HOME: defaultRegime("HOME", treasury.id, issuer.id) };
    return world;
  }

  const healthyRes = await simulateTurn(buildSatWorld({}), { economy_version: DYNAMIC, start_date: START_DATE, months: 1 });
  const shortL2Res = await simulateTurn(buildSatWorld({ l2Shortfall: true, highUnemployment: true, suspendBank: true }), {
    economy_version: DYNAMIC, start_date: START_DATE, months: 1,
  });
  assertCleanConservation(healthyRes);
  assertCleanConservation(shortL2Res);

  const hRep = healthyRes.snapshot.fiscal_reports[0];
  const dRep = shortL2Res.snapshot.fiscal_reports[0];
  assert.ok(hRep.avg_l1_satisfaction >= 0.99);
  assert.ok(dRep.avg_l1_satisfaction >= 0.99, "L1 口粮均满足");
  assert.ok(hRep.unemployment_rate < 0.05, `owners 不计入失业率: ${hRep.unemployment_rate}`);
  assert.ok(dRep.unemployment_rate > 0.70, `高失业分支应反映真实失业率: ${dRep.unemployment_rate}`);
  assert.ok((hRep.avg_public_satisfaction ?? 1) > (dRep.avg_public_satisfaction ?? 1) + 0.25,
    `综合满意度应显著区分(${hRep.avg_public_satisfaction} vs ${dRep.avg_public_satisfaction})`);
  assert.ok((hRep.avg_l2_satisfaction ?? 1) > (dRep.avg_l2_satisfaction ?? 0) + 0.3,
    `L2满意度应反映消费缺口(${hRep.avg_l2_satisfaction} vs ${dRep.avg_l2_satisfaction})`);
  assert.ok(dRep.zone_satisfaction?.z1, "应写入分区民众满意度明细");
  assert.ok((shortL2Res.snapshot.actors.workers.unrest ?? 0) > (healthyRes.snapshot.actors.workers.unrest ?? 0),
    "综合满意度低于阈值时应积累社会骚乱");

  // Backward compatibility in fixed-v1
  const fixedRes = await simulateTurn(buildSatWorld({ l2Shortfall: true, highUnemployment: true }), { months: 1 });
  assertCleanConservation(fixedRes);
  assert.equal(fixedRes.snapshot.economy_month, undefined);
});

test("SetTariff 从价税率（含分商品税率并清零旧从量税）、海关实收关税与 SFC 守恒", async () => {
  function tradeWorld() {
    const world = newWorld();
    zone(world, "EX", "EXP", "A", { steel: 10, grain: 2 });
    zone(world, "IM", "IMP", "B", { steel: 10, grain: 2 });
    commodity(world, "steel", 10, "industrial");
    commodity(world, "grain", 2, "L1");
    addMonetary(world, [["A", 1], ["B", 1]]);

    const exTreasury = organization(world, "ex-treasury", "EX", 300, { org_kind: "state" });
    const imTreasury = organization(world, "im-treasury", "IM", 300, { org_kind: "state" });
    const exIssuer = organization(world, "ex-issuer", "EX", 0, { org_kind: "issuer" });
    const imIssuer = organization(world, "im-issuer", "IM", 0, { org_kind: "issuer" });
    const carrier = organization(world, "carrier", "EX", 50);
    const exporter = organization(world, "ex-mill", "EX", 200, { inventory: { steel: 30 } });
    const importer = organization(world, "im-factory", "IM", 800, { inventory: { grain: 20 } });
    household(world, "im-workers", "IM", 10, 400, {
      l1_per_capita: { grain: 0.2 },
      l2_per_capita: { goods: 0.5 },
      inventory: { grain: 10 },
    });

    commodity(world, "goods", 20, "L2");
    world.market_zones.EX.prices.goods = 20;
    world.market_zones.IM.prices.goods = 20;
    const unitId = plant(world, importer, "goods", 5, {
      pop_id: "im-workers",
      requested_workers: 5,
      wage_per_hour: 1,
    });
    world.recipes[unitId].flow_inputs = { steel: 1 };

    world.transport_links["EX->IM"] = {
      id: "EX->IM", from_zone_id: "EX", to_zone_id: "IM",
      carrier_org_id: carrier.id, customs_org_id: imTreasury.id,
      phys_capacity: 50, unit_freight_cost: 0.2, unit_tariff: 0.5, transit_delay: 0, in_transit: [], last_flow: {},
    };
    mandate(world, "pass-ex-im", carrier.id, "transit_pass", "EX->IM");
    mandate(world, "m-tariff-im", imTreasury.id, "set_tariff", "EX->IM");

    world.state_economy = {
      EXP: defaultRegime("EXP", exTreasury.id, exIssuer.id),
      IMP: defaultRegime("IMP", imTreasury.id, imIssuer.id),
    };
    return world;
  }

  const w = tradeWorld();
  const authority = { seats: {}, host_operator_ids: ["gm"] };
  const cmd = makeCmd("C-TARIFF", "m-tariff-im", "im-treasury", "EX->IM", "SetTariff", {
    ad_valorem_rate: 0.2,
    goods: { steel: 0.3 },
  });
  const res = await simulateTurn(w, {
    economy_version: DYNAMIC,
    start_date: START_DATE,
    months: 1,
    commands: [cmd],
    authority,
  });
  assertCleanConservation(res);
  const link = res.snapshot.transport_links["EX->IM"];
  assert.equal(link.unit_tariff, 0, "纯从价指令应清零旧 unit_tariff");
  assert.equal(link.ad_valorem_tariff, 0.2);
  assert.equal(link.good_ad_valorem_tariffs?.steel, 0.3);
  assert.ok((link.last_flow?.steel ?? 0) > 0, `应通过 EX->IM 进口钢材，实际 last_flow=${JSON.stringify(link.last_flow)}`);
  const impFiscal = res.snapshot.fiscal_reports.find(r => r.country_id === "IMP");
  assert.ok((impFiscal?.tax_tariff ?? 0) > 0, `应实收从价关税，实际 tax_tariff=${impFiscal?.tax_tariff}`);
  assert.ok(res.snapshot.actors["im-treasury"].cash > 300, "IMP 国库现金应实收从价关税");
});

test("SetTaxRates、UpdateBudgetLine（含停用）与 target_cash_buffer_months 主权发债触发及 SFC 守恒", async () => {
  function fiscalWorld() {
    const world = newWorld();
    zone(world, "h", "H", "A", { grain: 2, cloth: 10 });
    commodity(world, "grain", 2, "L1");
    commodity(world, "cloth", 10, "L2");
    addMonetary(world, [["A", 1]]);

    const treasury = organization(world, "treasury", "h", 30, { org_kind: "state" });
    const issuer = organization(world, "issuer", "h", 0, { org_kind: "issuer" });
    const b = bank(world, "bank", "h", 500);
    const workers = household(world, "workers", "h", 20, 400, {
      l1_per_capita: { grain: 0.5 }, l2_per_capita: { cloth: 0.2 }, inventory: { grain: 20 },
      preferred_credit_pool_id: b.id,
    });
    const mill = organization(world, "mill", "h", 600, {
      inventory: { cloth: 40 },
      tax_rate: 0.1,
      tax_recipient_id: treasury.id,
      preferred_credit_pool_id: b.id,
    });
    plant(world, mill, "cloth", 10, { pop_id: workers.id, requested_workers: 5, wage_per_hour: 2 });

    mandate(world, "m-tax", treasury.id, "set_tax_rates", "H");
    mandate(world, "m-bud", treasury.id, "update_budget_line", "H");

    world.state_economy = {
      H: defaultRegime("H", treasury.id, issuer.id, {
        budget: {
          budget_id: "B-H",
          enacted_case_id: null,
          effective_from_month: 1,
          expires_after_month: null,
          treasury_id: treasury.id,
          debt_ceiling: 300,
          target_cash_buffer_months: 2.0,
          lines: [
            { kind: "public_service", priority: 1, monthly_cap: 20, recipient_unit_ids: [] },
            { kind: "social_transfer", priority: 2, monthly_cap: 15, max_l1_satisfaction: 1.0, per_capita_amount: 0.5 },
          ],
        },
      }),
    };
    return world;
  }

  const authority = { seats: {}, host_operator_ids: ["gm"] };
  const taxCmd = makeCmd("C-TAX", "m-tax", "treasury", "H", "SetTaxRates", {
    corporate_profit_tax: 0.25,
    sales_tax_by_tier: { L2: 0.1 },
  });
  const budDisableCmd = makeCmd("C-BUD", "m-bud", "treasury", "H", "UpdateBudgetLine", {
    kind: "social_transfer",
    monthly_cap: 0,
  });

  const res = await simulateTurn(fiscalWorld(), {
    economy_version: DYNAMIC,
    start_date: START_DATE,
    months: 1,
    commands: [taxCmd, budDisableCmd],
    authority,
  });
  assertCleanConservation(res);
  assert.equal(res.snapshot.state_economy.H.tax_code.corporate_profit_tax, 0.25);
  assert.equal(res.snapshot.state_economy.H.tax_code.sales_tax_by_tier?.L2, 0.1);
  const transferLine = res.snapshot.state_economy.H.budget.lines.find(l => l.kind === "social_transfer");
  assert.equal(transferLine.monthly_cap, 0);
  const f = res.snapshot.fiscal_reports[0];
  assert.equal(f.spend_social_transfer, 0, "停用后社会转移支出应为 0");
  assert.ok(f.bonds_requested > 0, `国库现金低于 2 个月预算缓冲应触发主权发债，实际 bonds_requested=${f.bonds_requested}`);
});

test("dynamic-market-v2 工资向下粘性、短缺重振排产与自营口粮保底价避免悬崖坍缩", async () => {
  const world = newWorld();
  zone(world, "z1", "HOME", "A", { grain: 20, cloth: 40 });
  commodity(world, "grain", 20, "L1");
  commodity(world, "cloth", 40, "L2");
  addMonetary(world, [["A", 1]]);

  const treasury = organization(world, "treasury", "z1", 200, { org_kind: "state" });
  const issuer = organization(world, "issuer", "z1", 0, { org_kind: "issuer" });
  const farmers = household(world, "farmers", "z1", 100, 400, {
    l1_per_capita: { grain: 0.02 },
    l2_per_capita: { cloth: 0.05 },
    participation_rate: 0.65,
  });
  const workers = household(world, "workers", "z1", 100, 400, {
    l1_per_capita: { grain: 0.02 },
    l2_per_capita: { cloth: 0.05 },
    participation_rate: 0.65,
  });
  // Self-employed grain surplus producer (costs = 0 without imputed floor)
  plant(world, farmers, "grain", 20, { pop_id: farmers.id, requested_workers: 60, wage_per_hour: 0 });
  // Cloth plant with jobRatio < 1 (40 req / 65 labor force) and high opening wage 0.4
  const mill = organization(world, "mill", "z1", 500, {
    inventory: {},
    tax_rate: 0.1,
    tax_recipient_id: treasury.id,
  });
  plant(world, mill, "cloth", 10, { pop_id: workers.id, requested_workers: 40, wage_per_hour: 0.4 });
  // Trigger funded_shortfall recovery path
  world.market_zones.z1.funded_shortfall = { cloth: 8 };

  world.state_economy = { HOME: defaultRegime("HOME", treasury.id, issuer.id) };

  const res = await simulateTurn(world, { economy_version: DYNAMIC, start_date: START_DATE, months: 6 });
  assertCleanConservation(res);

  const wageAfter6m = Object.values(res.snapshot.units).find(u => u.operator_id === mill.id).labor_bindings[0].wage_per_hour;
  assert.ok(wageAfter6m > 0.12, `dynamic-market-v2 应保持工资向下粘性而非直接坠崖，6月后工资=${wageAfter6m}`);
  const grainPrice6m = res.snapshot.market_zones.z1.prices.grain;
  assert.ok(grainPrice6m >= 9.0, `自营农业应保持平价保底而不呈 0.7^n 崩塌，6月粮价=${grainPrice6m}`);
});

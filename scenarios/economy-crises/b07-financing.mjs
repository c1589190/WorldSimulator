// 合成对照。政府向工薪住户转移，企业须从同一家银行借工资周转款。
import { newWorld } from "@worldsim/core";
import { bank, commodity, household, organization, plant, zone } from "./fixtures.mjs";

export function financingOpening({ need = 60, ceiling = 40, bankCash = 20, backstop = 8,
  recentDefault = false, reserveRatio = 1, payroll = 0 } = {}) {
  const world = newWorld();
  zone(world, "home", "H", "A", { grain: 12 });
  commodity(world, "grain", 12);
  organization(world, "treasury", "home", 0, { org_kind: "state" });
  organization(world, "issuer", "home", 0, { org_kind: "issuer" });
  organization(world, "reserve", "home", 0, { org_kind: "fx_reserve" });
  world.monetary = {
    version: "fixed-v1", reference_currency: "A",
    currencies: { A: { name: "A", decimals: 2, opening_rate: 1 } },
    rates: { A: { rate: 1, version: "A-0", effective_date: "1936-01-01", source: "合成开局" } },
    reserves: { A: "reserve" },
  };
  bank(world, "bank", "home", bankCash).reserve_ratio = reserveRatio;
  household(world, "workers", "home", 10, 0, { l1_per_capita: { grain: 1 }, reinvestment_rate: 0 });
  if (payroll > 0) {
    const firm = organization(world, "firm", "home", 0, { preferred_credit_pool_id: "bank" });
    const id = plant(world, firm, "grain", 10, {
      pop_id: "workers", requested_workers: 10, wage_per_hour: payroll / 10, signed_month: 0, contract_months: 3,
    });
    world.units[id].wage_regime = "working_capital";
  }
  world.state_economy = { H: {
    country_id: "H", tax_code: { treasury_id: "treasury", corporate_profit_tax: 0 },
    central_bank: {
      issuer_org_id: "issuer", policy_rate: 0.01, fx_regime: "fixed", discount_window_enabled: false,
      lolr_collateral_haircut: 0.25, lolr_monthly_limit: 0, min_reserve_ratio: 0.1, deposit_insurance: true,
      monetization_limit_per_quarter: backstop,
    },
    sovereign_bonds: {}, ...(recentDefault && { sovereign_default_month: 0 }),
    regulation: { minimum_wages: {} },
    budget: {
      budget_id: "relief", treasury_id: "treasury", effective_from_month: 1, expires_after_month: null,
      enacted_case_id: null, debt_ceiling: ceiling,
      lines: [{ kind: "social_transfer", priority: 1, monthly_cap: need, max_l1_satisfaction: 1, per_capita_amount: need / 10 }],
    },
  } };
  return world;
}

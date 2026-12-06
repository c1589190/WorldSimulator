import { newClaim } from "@worldsim/core";
import { goods, historicalGoods, stateEconomyCalibration, strata } from "./calibration.mjs";

const skills = count => ({ T0: count, T1: 0, T2: 0, T3: 0 });
const cashIn = (country, dollars) => dollars / country.usd_per_currency.value;

function account(country, zone, key, name, cash) {
  return {
    id: zone.id + "/" + key, name, country_id: country.id, currency: country.currency,
    node_id: zone.id, market_zone_id: zone.id, cash: cashIn(country, cash), inventory: {}, isolated_reserves: {},
    deposits: {}, loans: {}, preferred_credit_pool_id: null, tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0,
  };
}

export function organization(world, country, zone, key, name, cash, kind = "enterprise") {
  const org = {
    ...account(country, zone, key, name, cash), actor_type: "organization", org_kind: kind,
    reserve_spoilage_rate: 0, tax_rate: 0,
    ...(kind === "issuer" ? { issued_currency_liability: 0 } : {}),
  };
  world.actors[org.id] = org;
  return org;
}

function households(world, country, zone, count, serviceCount) {
  const shares = {
    farmers: zone.farm,
    owners: 0.055,
    workers: Math.min(zone.output[0] > 0.3 ? 0.49 : 0.39, Math.max(0.15, 0.86 - zone.farm - 0.055)),
  };
  let unassigned = count;
  const pops = {};
  for (const [key, profile] of Object.entries(strata).sort(([a], [b]) => Number(a === "service") - Number(b === "service"))) {
    const size = key === "service" ? unassigned : Math.round(count * shares[key]);
    unassigned -= size;
    const youth = Math.round(size * (key === "farmers" ? 0.29 : 0.24));
    const older = Math.round(size * 0.12);
    const adults = size - youth - older;
    const military = key === "workers" ? Math.min(adults, serviceCount) : 0;
    const pop = {
      ...account(country, zone, key, profile.name, size * profile.cash / 1000),
      actor_type: "pop", cohort_source: "剧本估计：全国人口按市场区、收入来源及城乡比例拆分",
      youth, elderly_disabled: older, urban_rural: profile.residence, working_age_by_tier: skills(adults),
      alloc_military: skills(military), alloc_idle_domestic: skills(adults - military), alloc_active_labor: skills(0), alloc_in_training: skills(0),
      participation_rate: key === "owners" ? 0.4 : 0.65, hours_per_worker: 1,
      savings_propensity: key === "owners" ? 0.27 : 0.12, l1_satisfaction: 1,
      labor_efficiency_mod: 1, unrest: 0, derived_class: "unclassified", derived_stratum: "unclassified",
      cash_endurance_ticks: 0, income_history: [], l1_per_capita: { grain: profile.grain / 1000 },
      l2_per_capita: { coal: profile.coal / 1000, manufactures: profile.manufactures / 1000, fuel: profile.fuel / 1000, services: profile.services / 1000 },
      l3_per_capita: {},
    };
    world.actors[pop.id] = pops[key] = pop;
  }
  return pops;
}

function plant(world, { country, zone, good, capacity, operator, owner, labor, wage, output = good, inputs, treasuryId }) {
  const id = zone.id + "/" + good;
  const heavyUpkeep = (good === "steel" || good === "iron") && capacity > 0;
  world.funds[id] = {
    id, fund_type: id, node_id: zone.id, owner_id: owner.id, operator_id: operator.id,
    capacity, spec_rating: 0, depreciation_rate: 0, depletable_reserve: null, compatible_recipes: [id],
    bound_project_id: null, valuation_per_unit: cashIn(country, goods[good]?.base ?? 0),
    ...(heavyUpkeep ? { upkeep: { contractor: treasuryId, cost_per_capacity: 0, material_per_capacity: { steel: 0.005 } } } : {}),
  };
  world.recipes[id] = {
    id, name: goods[good]?.name ?? "公共物资维护", fund_type: id, fund_per_scale: 1,
    labor_reqs: { T0: goods[good]?.labor ?? 12 }, flow_inputs: inputs ?? goods[good]?.inputs ?? {},
    flow_outputs: output ? { [output]: 1 } : {}, climate_sensitive: good === "grain", education: null,
    conversion_ticks: 0, conversion_cost: 0, base_efficiency: 1, efficiency_ramp: 0, immediate_intra_tick_delivery: false,
  };
  world.units[id] = {
    id, name: world.recipes[id].name, country_id: country.id, node_id: zone.id, market_zone_id: zone.id,
    operator_id: operator.id, active_recipe_id: id, bound_fund_ids: [id],
    labor_bindings: [{
      id: id + "/work", pop_id: labor.id, skill_tier: "T0", requested_workers: Math.ceil(capacity * world.recipes[id].labor_reqs.T0),
      priority: 1, is_guaranteed: false, wage_per_hour: cashIn(country, wage), approved_workers: 0, contracted_hours: 0,
      actual_hours_worked: 0, guaranteed_pay: 0, wage_accrued: 0, wage_paid_stage1: 0,
    }],
    wage_regime: "cash_prepaid", credit_pool_id: null, line_state: "ACTIVE", converting_to_recipe_id: null, conversion_remaining_ticks: 0,
    line_efficiency: 1, target_stock_periods: 1.15, direct_output_to_org_id: null, is_public_education: false,
    public_sponsor_org_id: null, last_scale: 0, last_installed_scale: 0, last_outputs: {}, last_bottleneck: "",
    last_shortfall_scale: 0, last_wc_borrowed: 0,
  };
  if (output && output !== "services" && world.commodities[output].kind === "flow") operator.inventory[output] = (operator.inventory[output] ?? 0) + capacity * 0.24;
  for (const [input, qty] of Object.entries(world.recipes[id].flow_inputs)) {
    operator.inventory[input] = (operator.inventory[input] ?? 0) + capacity * qty * 0.9;
  }
  if (heavyUpkeep && good !== "steel") {
    operator.inventory.steel = (operator.inventory.steel ?? 0) + capacity * 0.02;
  }
  if (operator.id !== owner.id) {
    const claim = id + "/rent";
    const rentFactor = owner.id === treasuryId ? 0.04 : (good === "manufactures" || good === "fuel" ? 0.14 : 0.22);
    world.claims[claim] = {
      ...newClaim(claim, operator.id, owner.id, "fixed"), unit_id: id,
      rate_or_amount: cashIn(country, capacity * (goods[good].base * rentFactor)),
    };
  }
}

export function openEconomy(world, country, zones, capital) {
  const capitalZone = zones[0];
  const total = country.population.value;
  const military = country.defense.personnel.value;
  const treasury = organization(world, country, capitalZone, "treasury", country.name + "中央国库", total * 0.035, "state");
  const issuer = organization(world, country, capitalZone, "issuer", country.name + "中央银行发行部", 0, "issuer");
  const service = organization(world, country, capitalZone, "military", country.name + "军务总账", Math.max(military * 0.45, total * 0.002), "state");
  const histValue = historicalGoods.reduce((s, g) => s + ((country.production[g]?.value ?? 0) / 4) * goods[g].base, 0);
  const reserve = organization(world, country, capitalZone, "fx", country.name + "外汇清算账户", Math.max(total * 0.06, histValue * 1.5), "fx_reserve");
  const bank = {
    ...account(country, capitalZone, "bank", country.name + "本币信贷池", total * 0.06),
    actor_type: "credit_pool", deposits_in: {}, loans_out: {}, capital_equity: cashIn(country, total * 0.06),
    reserve_ratio: 0.15, min_capital_ratio: 0.08, base_interest_rate: 0.018, deposit_interest_rate: 0.003, next_loan_seq: 1,
  };
  world.actors[bank.id] = bank;

  let unassigned = total;
  let capitalWorkersId = null;
  for (const [index, zone] of zones.entries()) {
    const count = index === zones.length - 1 ? unassigned : Math.round(total * zone.people);
    unassigned -= count;
    const rate = country.usd_per_currency.value;
    world.nodes[zone.id] = {
      id: zone.id, name: zone.name, country_id: country.id, market_zone_id: zone.id, province_id: zone.anchor,
      urban_rural: "mixed", climate_factor: 1,
    };
    world.market_zones[zone.id] = {
      id: zone.id, name: zone.name, country_id: country.id, currency: country.currency,
      exchange_rate: rate, price_history: [], price_caps: {}, ration_tiers: {},
      prices: Object.fromEntries(Object.entries(goods).map(([good, row]) => [good, row.base / rate])),
    };
    const local = organization(world, country, zone, "local", zone.name + "地方公库", count * 0.006, "state");
    const carrier = organization(world, country, zone, "carrier", zone.name + "承运部门", count * 0.004, "enterprise");
    const pops = households(world, country, zone, count, index === 0 ? military : 0);
    if (index === 0) capitalWorkersId = pops.workers.id;
    for (const pop of Object.values(pops)) pop.preferred_credit_pool_id = bank.id;
    for (const [good, row] of Object.entries(goods)) {
      const historicalIndex = historicalGoods.indexOf(good);
      const capacity = historicalIndex >= 0
        ? (country.production[good]?.value ?? 0) / 4 * zone.output[historicalIndex]
        : count * ({ services: 0.00050, fuel: 0.000035, manufactures: 0.000055 }[good]);
      if (capacity <= 0) continue;
      const farm = good === "grain";
      const services = good === "services";
      const stateOwned = services && zone === capitalZone;
      const firm = farm
        ? pops.farmers
        : organization(world, country, zone, good + "-operator", row.name + "经营部门", capacity * row.base * 2.5,
            stateOwned ? "state_enterprise" : "enterprise");
      if (!farm) {
        Object.assign(firm, {
          tax_rate: 0.12, tax_recipient_id: treasury.id,
          tax_cash_buffer: firm.cash * 0.8, preferred_credit_pool_id: bank.id,
          ...(services ? { stock_spoilage_rates: { services: 1 } } : {}),
        });
      }
      plant(world, {
        country, zone, good, capacity, operator: firm, owner: farm ? firm : stateOwned ? treasury : pops.owners,
        labor: farm ? pops.farmers : services ? pops.service : pops.workers, wage: farm ? 0 : services ? 0.036 : 0.024,
        treasuryId: treasury.id,
      });
    }
    carrier.tax_rate = 0.04;
    carrier.tax_recipient_id = local.id;
    if (index === 0) {
      world.military_forces[country.id + "/service"] = {
        id: country.id + "/service", name: country.name + "军事人力总表",
        country_id: country.id, owner_org_id: service.id, branch: "personnel", headcount: military,
        pop_id: pops.workers.id, skill_tier: "T0", province_id: capital, equipment_stock: {},
      };
      plant(world, {
        country, zone, good: "public-maintenance", capacity: military / 1500, operator: service, owner: service,
        labor: pops.service, wage: 0.030, output: null, inputs: { grain: 0.09, coal: 0.21, steel: 0.11, fuel: 0.08 },
        treasuryId: treasury.id,
      });
    }
  }

  // Register persistent political-economy regime (state_economy) for dynamic-market-v2 and constitutional legislation
  const cfg = stateEconomyCalibration[country.id];
  if (cfg) {
    const treasuryOpening = treasury.cash;
    const steelPrice = goods.steel.base / country.usd_per_currency.value;
    const budgetLines = [
      {
        kind: "public_service", priority: 1, monthly_cap: treasuryOpening * 0.06,
        recipient_unit_ids: zones.map(z => z.id + "/services"),
      },
      {
        kind: "military_upkeep", priority: 2, monthly_cap: treasuryOpening * 0.05,
        pay_per_personnel: cashIn(country, 0.025),
      },
      {
        kind: "public_works", priority: 3, monthly_cap: treasuryOpening * 0.035,
        contractor_id: capitalZone.id + "/manufactures-operator",
        wage_transfer_pop_id: capitalWorkersId,
        wage_share: 0.65,
        good_id: "steel",
        qty: Math.max(2, Math.round((country.production.steel?.value ?? 0) / 80)),
        max_price: steelPrice * 1.4,
      },
    ];
    if (cfg.social_transfer) {
      budgetLines.push({
        kind: "social_transfer", priority: 4, monthly_cap: treasuryOpening * 0.04,
        max_l1_satisfaction: 0.92, per_capita_amount: cashIn(country, 0.003),
      });
    }
    if (cfg.rearmament_procurement) {
      const qty = Math.max(1, Math.round((country.production.steel?.value ?? 0) / 120));
      budgetLines.push({
        kind: "procurement", priority: 4, monthly_cap: treasuryOpening * 0.06,
        good_id: "steel", qty, max_price: steelPrice * 1.5, delivery_months: 1, to_reserve: true,
      });
    }
    world.state_economy ??= {};
    world.state_economy[country.id] = {
      country_id: country.id,
      tax_code: {
        treasury_id: treasury.id,
        corporate_profit_tax: cfg.corporate_profit_tax,
        wealth_tax_rate: cfg.wealth_tax_rate,
      },
      budget: {
        budget_id: `${country.id}-budget-1936`,
        enacted_case_id: null,
        effective_from_month: 1,
        expires_after_month: null,
        treasury_id: treasury.id,
        debt_ceiling: treasuryOpening * 2.5,
        lines: budgetLines,
      },
      central_bank: {
        issuer_org_id: issuer.id,
        policy_rate: cfg.policy_rate,
        discount_window_enabled: cfg.discount_window_enabled,
        lolr_collateral_haircut: cfg.lolr_collateral_haircut,
        lolr_monthly_limit: bank.cash * 0.8,
        min_reserve_ratio: cfg.min_reserve_ratio,
        deposit_insurance: cfg.deposit_insurance,
        monetization_limit_per_quarter: treasuryOpening * cfg.monetization_share,
        fx_regime: cfg.fx_regime,
      },
      regulation: {
        minimum_wages: {},
        collective_bargaining_weight: cfg.collective_bargaining_weight,
        ...(cfg.ban_portfolio_exchange ? { ban_portfolio_exchange: true } : {}),
      },
      sovereign_bonds: {},
    };
  }

  const mandates = [];
  const addExecMandate = (suffix, action, principal, agent, target, params = {}) => {
    const id = `econ/${country.id}/${suffix}`;
    world.mandates[id] = {
      id, principal_id: principal, agent_id: agent, target_ref: target, action,
      active: true, starts_at_tick: 0, ends_before_tick: null, priority: 10, fee_rate: 0, params,
    };
    mandates.push(id);
  };
  addExecMandate("transfer_money", "transfer_money", treasury.id, treasury.id, treasury.id);
  addExecMandate("policy_rate", "set_policy_rate", issuer.id, treasury.id, country.id);
  addExecMandate("inject_bank_capital", "inject_bank_capital", treasury.id, treasury.id, bank.id);
  addExecMandate("exchange_currency", "exchange_currency", treasury.id, treasury.id, treasury.id);
  for (const zone of zones) {
    addExecMandate(`market_decree/${zone.id}`, "set_market_decree", treasury.id, treasury.id, zone.id);
  }

  return { treasury: treasury.id, issuer: issuer.id, reserve: reserve.id, service: service.id, bank: bank.id, mandates };
}

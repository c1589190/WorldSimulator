import { newClaim } from "@worldsim/core";
import { goods, historicalGoods, strata } from "./calibration.mjs";

const skills = count => ({ T0: count, T1: 0, T2: 0, T3: 0 });
const cashIn = (country, dollars) => dollars / country.usd_per_currency.value;

function account(country, zone, key, name, cash) {
  return { id: zone.id + "/" + key, name, country_id: country.id, currency: country.currency,
    node_id: zone.id, market_zone_id: zone.id, cash: cashIn(country, cash), inventory: {}, isolated_reserves: {},
    deposits: {}, loans: {}, preferred_credit_pool_id: null, tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0 };
}

export function organization(world, country, zone, key, name, cash, kind = "enterprise") {
  const org = { ...account(country, zone, key, name, cash), actor_type: "organization", org_kind: kind,
    reserve_spoilage_rate: 0, tax_rate: 0 };
  world.actors[org.id] = org;
  return org;
}

function households(world, country, zone, count, serviceCount) {
  const shares = { farmers: zone.farm, owners: 0.055, workers: zone.output[0] > 0.3 ? 0.49 : 0.39 };
  let unassigned = count;
  const pops = {};
  for (const [key, profile] of Object.entries(strata).sort(([a], [b]) => Number(a === "service") - Number(b === "service"))) {
    const size = key === "service" ? unassigned : Math.round(count * shares[key]);
    unassigned -= size;
    const youth = Math.round(size * (key === "farmers" ? 0.29 : 0.24));
    const older = Math.round(size * 0.12);
    const adults = size - youth - older;
    const military = key === "workers" ? serviceCount : 0;
    const pop = {
      ...account(country, zone, key, profile.name, size * profile.cash / 1000),
      actor_type: "pop", cohort_source: "剧本估计：全国人口按市场区、收入来源及城乡比例拆分",
      youth, elderly_disabled: older, urban_rural: profile.residence, working_age_by_tier: skills(adults),
      alloc_military: skills(military), alloc_idle_domestic: skills(adults - military), alloc_active_labor: skills(0), alloc_in_training: skills(0),
      participation_rate: key === "owners" ? 0.4 : 0.65, hours_per_worker: 1,
      savings_propensity: key === "owners" ? 0.27 : 0.12, l1_satisfaction: 1,
      labor_efficiency_mod: 1, unrest: 0, derived_class: "unclassified", derived_stratum: "unclassified",
      cash_endurance_ticks: 0, income_history: [], l1_per_capita: { grain: profile.grain / 1000 },
      l2_per_capita: { coal: profile.coal / 1000, manufactures: profile.manufactures / 1000, fuel: profile.fuel / 1000 },
      l3_per_capita: {},
    };
    world.actors[pop.id] = pops[key] = pop;
  }
  return pops;
}

function plant(world, { country, zone, good, capacity, operator, owner, labor, wage, output = good, inputs }) {
  const id = zone.id + "/" + good;
  world.funds[id] = { id, fund_type: id, node_id: zone.id, owner_id: owner.id, operator_id: operator.id,
    capacity, spec_rating: 0, depreciation_rate: 0, depletable_reserve: null, compatible_recipes: [id],
    bound_project_id: null, valuation_per_unit: cashIn(country, goods[good]?.base ?? 0) };
  world.recipes[id] = { id, name: goods[good]?.name ?? "公共物资维护", fund_type: id, fund_per_scale: 1,
    labor_reqs: { T0: goods[good]?.labor ?? 12 }, flow_inputs: inputs ?? goods[good]?.inputs ?? {},
    flow_outputs: output ? { [output]: 1 } : {}, climate_sensitive: good === "grain", education: null,
    conversion_ticks: 0, conversion_cost: 0, base_efficiency: 1, efficiency_ramp: 0, immediate_intra_tick_delivery: false };
  world.units[id] = {
    id, name: world.recipes[id].name, country_id: country.id, node_id: zone.id, market_zone_id: zone.id,
    operator_id: operator.id, active_recipe_id: id, bound_fund_ids: [id],
    labor_bindings: [{ id: id + "/work", pop_id: labor.id, skill_tier: "T0", requested_workers: Math.ceil(capacity * world.recipes[id].labor_reqs.T0),
      priority: 1, is_guaranteed: false, wage_per_hour: cashIn(country, wage), approved_workers: 0, contracted_hours: 0,
      actual_hours_worked: 0, guaranteed_pay: 0, wage_accrued: 0, wage_paid_stage1: 0 }],
    wage_regime: "cash_prepaid", credit_pool_id: null, line_state: "ACTIVE", converting_to_recipe_id: null, conversion_remaining_ticks: 0,
    line_efficiency: 1, target_stock_periods: 1.15, direct_output_to_org_id: null, is_public_education: false,
    public_sponsor_org_id: null, last_scale: 0, last_installed_scale: 0, last_outputs: {}, last_bottleneck: "",
    last_shortfall_scale: 0, last_wc_borrowed: 0,
  };
  if (output && world.commodities[output].kind === "flow") operator.inventory[output] = capacity * 0.24;
  for (const [input, qty] of Object.entries(world.recipes[id].flow_inputs)) operator.inventory[input] = capacity * qty * 0.9;
  if (operator.id !== owner.id) {
    const claim = id + "/rent";
    world.claims[claim] = { ...newClaim(claim, operator.id, owner.id, "fixed"), unit_id: id,
      rate_or_amount: cashIn(country, capacity * (goods[good].base * 0.018)) };
  }
}

export function openEconomy(world, country, zones, capital) {
  const capitalZone = zones[0];
  const total = country.population.value;
  const military = country.defense.personnel.value;
  const treasury = organization(world, country, capitalZone, "treasury", country.name + "中央国库", total * 0.008, "state");
  const service = organization(world, country, capitalZone, "military", country.name + "军务总账", military * 0.45, "state");
  const reserve = organization(world, country, capitalZone, "fx", country.name + "外汇清算账户", total * 0.004, "fx_reserve");
  const bank = { ...account(country, capitalZone, "bank", country.name + "本币信贷池", total * 0.015),
    actor_type: "credit_pool", deposits_in: {}, loans_out: {}, capital_equity: cashIn(country, total * 0.015),
    reserve_ratio: 0.15, min_capital_ratio: 0.08, base_interest_rate: 0.018, deposit_interest_rate: 0.003, next_loan_seq: 1 };
  world.actors[bank.id] = bank;
  let unassigned = total;
  for (const [index, zone] of zones.entries()) {
    const count = index === zones.length - 1 ? unassigned : Math.round(total * zone.people);
    unassigned -= count;
    const rate = country.usd_per_currency.value;
    world.nodes[zone.id] = { id: zone.id, name: zone.name, country_id: country.id, market_zone_id: zone.id, province_id: zone.anchor,
      urban_rural: "mixed", climate_factor: 1 };
    world.market_zones[zone.id] = { id: zone.id, name: zone.name, country_id: country.id, currency: country.currency,
      exchange_rate: rate, price_history: [], price_caps: {}, ration_tiers: {},
      prices: Object.fromEntries(Object.entries(goods).map(([good, row]) => [good, row.base / rate])) };
    const local = organization(world, country, zone, "local", zone.name + "地方公库", count * 0.0017, "state");
    const carrier = organization(world, country, zone, "carrier", zone.name + "承运部门", count * 0.001, "enterprise");
    const pops = households(world, country, zone, count, index === 0 ? military : 0);
    for (const pop of Object.values(pops)) pop.preferred_credit_pool_id = bank.id;
    for (const [good, row] of Object.entries(goods)) {
      const historicalIndex = historicalGoods.indexOf(good);
      const capacity = historicalIndex >= 0 ? country.production[good].value / 4 * zone.output[historicalIndex] :
        count * ({ services: 0.0003, fuel: 0.000020, manufactures: 0.0000033 }[good]);
      if (capacity === 0) continue;
      const farm = good === "grain";
      const services = good === "services";
      const stateOwned = services && zone === capitalZone;
      const firm = farm ? pops.farmers : organization(world, country, zone, good + "-operator", row.name + "经营部门", capacity * row.base * 2.5,
        stateOwned ? "state_enterprise" : "enterprise");
      if (!farm) Object.assign(firm, { tax_rate: 0.12, tax_recipient_id: treasury.id,
        tax_cash_buffer: firm.cash * 0.8, preferred_credit_pool_id: bank.id });
      plant(world, { country, zone, good, capacity, operator: firm, owner: farm ? firm : stateOwned ? treasury : pops.owners,
        labor: farm ? pops.farmers : services ? pops.service : pops.workers, wage: farm ? 0 : services ? 0.32 : 0.26 });
    }
    carrier.tax_rate = 0.04;
    carrier.tax_recipient_id = local.id;
    if (index === 0) {
      world.military_forces[country.id + "/service"] = { id: country.id + "/service", name: country.name + "军事人力总表",
        country_id: country.id, owner_org_id: service.id, branch: "personnel", headcount: military,
        pop_id: pops.workers.id, skill_tier: "T0", province_id: capital, equipment_stock: {} };
      plant(world, { country, zone, good: "public-maintenance", capacity: military / 1500, operator: service, owner: service,
        labor: pops.service, wage: 0.29, output: null, inputs: { grain: 0.09, coal: 0.21, steel: 0.11, fuel: 0.08 } });
    }
  }
  return { treasury: treasury.id, reserve: reserve.id };
}

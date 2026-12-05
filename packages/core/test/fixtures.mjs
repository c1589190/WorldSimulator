import { zeroSkills } from "../dist/state.js";

export function node(id, zone, country = zone) {
  return { id, name: id, country_id: country, market_zone_id: zone, province_id: null, urban_rural: "mixed", climate_factor: 1 };
}

export function zone(id, prices = {}, country = id) {
  return { id, name: id, country_id: country, currency: "b", exchange_rate: 1, prices,
    price_caps: {}, ration_tiers: {}, price_history: [] };
}

export function actor(id, zoneId, extra = {}) {
  return {
    id, name: id, country_id: zoneId, node_id: zoneId, market_zone_id: zoneId,
    actor_type: "organization", org_kind: "enterprise", cash: 0, inventory: {}, isolated_reserves: {}, deposits: {}, loans: {},
    tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0, preferred_credit_pool_id: null,
    reserve_spoilage_rate: 0, tax_rate: 0, ...extra,
  };
}

export function pop(id, zoneId, workers = {}, extra = {}) {
  return actor(id, zoneId, {
    actor_type: "pop", youth: 0, elderly_disabled: 0, urban_rural: "rural", working_age_by_tier: { ...zeroSkills(), ...workers },
    participation_rate: 1, hours_per_worker: 10, l1_per_capita: {}, l2_per_capita: {}, l3_per_capita: {},
    savings_propensity: 0, l1_satisfaction: 1, labor_efficiency_mod: 1, unrest: 0, derived_class: "unclassified",
    derived_stratum: "unclassified", cash_endurance_ticks: 0, income_history: [], alloc_active_labor: zeroSkills(),
    alloc_in_training: zeroSkills(), alloc_military: zeroSkills(), alloc_idle_domestic: { ...zeroSkills(), ...workers }, ...extra,
  });
}

export function commodity(id, tier = "industrial", price = 1, extra = {}) {
  return { id, name: id, kind: "flow", trade_access: "public", tier, unit_transport_load: 1, base_price: price, ...extra };
}

export function mandate(id, target, action, agent, extra = {}) {
  return { id, target_ref: target, action, agent_id: agent, principal_id: "principal", active: true, starts_at_tick: 0,
    ends_before_tick: null, priority: 1, fee_rate: 0, params: {}, ...extra };
}

export function link(id, from, to, carrier, extra = {}) {
  return { id, from_zone_id: from, to_zone_id: to, carrier_org_id: carrier, customs_org_id: null,
    phys_capacity: 100, unit_freight_cost: 0, unit_tariff: 0, transit_delay: 0, in_transit: [], last_flow: {}, ...extra };
}

export function binding(id, popId, tier, count, extra = {}) {
  return { id, pop_id: popId, skill_tier: tier, requested_workers: count, priority: 1,
    wage_per_hour: 0, is_guaranteed: false, approved_workers: 0, contracted_hours: 0,
    actual_hours_worked: 0, guaranteed_pay: 0, wage_accrued: 0, wage_paid_stage1: 0, ...extra };
}

export function recipe(id, type, outputs, extra = {}) {
  return { id, name: id, fund_type: type, fund_per_scale: 1, flow_inputs: {}, labor_reqs: {}, flow_outputs: outputs,
    climate_sensitive: false, education: null, conversion_ticks: 1, conversion_cost: 0, base_efficiency: 0.6,
    efficiency_ramp: 0.2, immediate_intra_tick_delivery: false, ...extra };
}

export function fund(id, type, nodeId, owner, capacity, extra = {}) {
  return { id, fund_type: type, node_id: nodeId, owner_id: owner, operator_id: owner, capacity, spec_rating: 0,
    depreciation_rate: 0, depletable_reserve: null, compatible_recipes: [], bound_project_id: null,
    valuation_per_unit: 1, ...extra };
}

export function unit(id, zoneId, operator, recipeId, boundFund, bindings = [], extra = {}) {
  return {
    id, name: id, country_id: zoneId, node_id: zoneId, market_zone_id: zoneId, operator_id: operator, active_recipe_id: recipeId,
    bound_fund_ids: [boundFund], labor_bindings: bindings, wage_regime: "cash_prepaid", credit_pool_id: null, line_state: "ACTIVE",
    converting_to_recipe_id: null, conversion_remaining_ticks: 0, line_efficiency: 1, target_stock_periods: 1,
    direct_output_to_org_id: null, target_project_id: null, is_public_education: false, public_sponsor_org_id: null,
    last_scale: 0, last_installed_scale: 0, last_outputs: {}, last_bottleneck: "", last_shortfall_scale: 0,
    last_wc_borrowed: 0, ...extra,
  };
}

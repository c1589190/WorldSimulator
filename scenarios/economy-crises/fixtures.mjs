export const skills = count => ({ T0: count, T1: 0, T2: 0, T3: 0 });

export function zone(world, id, country = id, currency = "TST", prices = {}) {
  world.nodes[id] = { id, name: id, country_id: country, market_zone_id: id, province_id: null, urban_rural: "mixed", climate_factor: 1 };
  world.market_zones[id] = { id, name: id, country_id: country, currency, exchange_rate: 1,
    prices, price_history: [], price_caps: {}, ration_tiers: {} };
  return world.market_zones[id];
}

export function commodity(world, id, price, tier = "L1") {
  world.commodities[id] = { id, name: id, kind: "flow", tier, trade_access: "public", base_price: price, unit_transport_load: 1 };
}

function account(world, id, zoneId, cash, inventory = {}) {
  const market = world.market_zones[zoneId];
  return { id, name: id, country_id: market.country_id, node_id: zoneId, market_zone_id: zoneId,
    currency: market.currency, cash, inventory, isolated_reserves: {}, deposits: {}, loans: {}, preferred_credit_pool_id: null,
    tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0 };
}

export function organization(world, id, zoneId, cash, fields = {}) {
  return world.actors[id] = { ...account(world, id, zoneId, cash), actor_type: "organization", org_kind: "enterprise",
    reserve_spoilage_rate: 0, tax_rate: 0, ...fields };
}

export function household(world, id, zoneId, people, cash, fields = {}) {
  return world.actors[id] = { ...account(world, id, zoneId, cash), actor_type: "pop", urban_rural: "mixed",
    youth: 0, elderly_disabled: 0, working_age_by_tier: skills(people), hours_per_worker: 1,
    alloc_idle_domestic: skills(people), alloc_active_labor: skills(0), alloc_military: skills(0), alloc_in_training: skills(0),
    participation_rate: 1, l1_per_capita: {}, l2_per_capita: {}, l3_per_capita: {},
    savings_propensity: 0, l1_satisfaction: 1, labor_efficiency_mod: 1, unrest: 0, derived_class: "unclassified",
    derived_stratum: "unclassified", cash_endurance_ticks: 0, income_history: [], ...fields };
}

export function bank(world, id, zoneId, cash) {
  return world.actors[id] = { ...account(world, id, zoneId, cash), actor_type: "credit_pool",
    reserve_ratio: 0.1, min_capital_ratio: 0.08, base_interest_rate: 0.01, deposit_interest_rate: 0,
    capital_equity: cash, next_loan_seq: 1, deposits_in: {}, loans_out: {} };
}

export function plant(world, operator, good, capacity, labor) {
  const id = operator.id + "-plant";
  world.funds[id] = { id, fund_type: id, node_id: operator.node_id, owner_id: operator.id, operator_id: operator.id,
    capacity, spec_rating: 0, depreciation_rate: 0, depletable_reserve: null,
    compatible_recipes: [id], bound_project_id: null, valuation_per_unit: 1 };
  world.recipes[id] = { id, name: good, fund_type: id, fund_per_scale: 1, labor_reqs: labor ? { T0: 1 } : {},
    flow_inputs: {}, flow_outputs: { [good]: 1 }, climate_sensitive: false, education: null,
    conversion_ticks: 0, conversion_cost: 0, base_efficiency: 1, efficiency_ramp: 0, immediate_intra_tick_delivery: false };
  world.units[id] = { id, name: good, country_id: operator.country_id, node_id: operator.node_id,
    market_zone_id: operator.market_zone_id, operator_id: operator.id, active_recipe_id: id, bound_fund_ids: [id],
    labor_bindings: labor ? [{ id: "employment", skill_tier: "T0", priority: 1, is_guaranteed: true, approved_workers: 0,
      contracted_hours: 0, actual_hours_worked: 0, guaranteed_pay: 0, wage_accrued: 0, wage_paid_stage1: 0, ...labor }] : [],
    wage_regime: "cash_prepaid", credit_pool_id: operator.preferred_credit_pool_id, line_state: "ACTIVE",
    converting_to_recipe_id: null, conversion_remaining_ticks: 0, line_efficiency: 1, target_stock_periods: 1,
    direct_output_to_org_id: null, is_public_education: false, public_sponsor_org_id: null,
    last_scale: 0, last_installed_scale: 0, last_outputs: {}, last_bottleneck: "", last_shortfall_scale: 0, last_wc_borrowed: 0 };
  return id;
}

export function mandate(world, id, principal, action, target) {
  world.mandates[id] = { id, principal_id: principal, agent_id: principal, action, target_ref: target,
    active: true, starts_at_tick: 0, ends_before_tick: null, priority: 10, fee_rate: 0, params: {} };
}

import { newWorld } from "@worldsim/core";
import { economies, sources, usdPerUnit } from "./history.mjs";

const goods = {
  energy: { name: "进口能源篮子", tier: "L1", base: 4 },
  necessities: { name: "其他家庭必需品篮子", tier: "L1", base: 3 },
};
const reference = "EUR";
const openingRate = code => usdPerUnit[code] / usdPerUnit[reference];
const skills = count => ({ T0: count, T1: 0, T2: 0, T3: 0 });
const empty = skills(0);
const targetDemand = (country, good) => country.imports / (good === "energy" ? 7 : 5);
const account = (id, name, country, value) => ({
  id, name, country_id: country.id, currency: country.currency, market_zone_id: country.id, node_id: country.id,
  cash: value / openingRate(country.currency), inventory: {}, isolated_reserves: {}, deposits: {}, loans: {},
  preferred_credit_pool_id: null, tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0,
});
const organization = (id, name, country, cash, kind = "enterprise") => ({
  ...account(id, name, country, cash), actor_type: "organization", org_kind: kind, reserve_spoilage_rate: 0, tax_rate: 0,
});

function producer(world, country, good, capacity, actor, worker) {
  const id = country.id + "/" + good;
  world.funds[id] = { id, fund_type: id, node_id: country.id, owner_id: actor.id, operator_id: actor.id, capacity,
    spec_rating: 0, depreciation_rate: 0, depletable_reserve: null, compatible_recipes: [id], bound_project_id: null, valuation_per_unit: 0 };
  world.recipes[id] = { id, name: goods[good].name, fund_type: id, fund_per_scale: 1, labor_reqs: { T0: 1 }, flow_inputs: {},
    flow_outputs: { [good]: 1 }, climate_sensitive: false, education: null, conversion_ticks: 0, conversion_cost: 0,
    base_efficiency: 1, efficiency_ramp: 0, immediate_intra_tick_delivery: true };
  world.units[id] = {
    id, name: goods[good].name, node_id: country.id, market_zone_id: country.id, country_id: country.id, operator_id: actor.id,
    active_recipe_id: id, bound_fund_ids: [id], labor_bindings: [{ id, pop_id: worker.id, skill_tier: "T0",
      requested_workers: capacity, priority: 1, wage_per_hour: 0.18 / openingRate(country.currency),
      is_guaranteed: true, approved_workers: 0, contracted_hours: 0, actual_hours_worked: 0, guaranteed_pay: 0, wage_accrued: 0, wage_paid_stage1: 0 }],
    wage_regime: "cash_prepaid", credit_pool_id: null, line_state: "ACTIVE", converting_to_recipe_id: null,
    conversion_remaining_ticks: 0, line_efficiency: 1, target_stock_periods: 1, direct_output_to_org_id: null,
    is_public_education: false, public_sponsor_org_id: null, last_scale: 0, last_installed_scale: 0, last_outputs: {},
    last_bottleneck: "", last_shortfall_scale: 0, last_wc_borrowed: 0,
  };
}

function openCountry(world, country) {
  const { id, name, currency, population } = country;
  const factor = openingRate(currency);
  world.nodes[id] = { id, name, country_id: id, market_zone_id: id, province_id: null, urban_rural: "mixed", climate_factor: 1 };
  const energyMultiplier = id === "US" ? 0.78 : id === "GB" ? 0.92 : 1.53;
  const necessitiesMultiplier = ["NL", "DE"].includes(id) ? 0.83 : 1.32;
  world.market_zones[id] = { id, name, country_id: id, currency, exchange_rate: factor, price_history: [], price_caps: {}, ration_tiers: {},
    prices: { energy: 4 * energyMultiplier / factor, necessities: 3 * necessitiesMultiplier / factor } };
  const adult = Math.round(population * 0.61);
  const youth = Math.round(population * 0.20);
  const worker = {
    ...account(id + "/households", name + "家庭", country, country.gdp * 3.5),
    actor_type: "pop", urban_rural: "mixed", youth, elderly_disabled: population - youth - adult, working_age_by_tier: skills(adult),
    alloc_idle_domestic: skills(adult), alloc_active_labor: { ...empty }, alloc_in_training: { ...empty }, alloc_military: { ...empty },
    participation_rate: 0.62, hours_per_worker: 1, savings_propensity: 0.1, l1_satisfaction: 1, labor_efficiency_mod: 1, unrest: 0,
    derived_class: "unclassified", derived_stratum: "unclassified", cash_endurance_ticks: 0, income_history: [],
    l1_per_capita: Object.fromEntries(Object.keys(goods).map(good => [good, targetDemand(country, good) / population])), l2_per_capita: {}, l3_per_capita: {},
  };
  const firm = organization(id + "/producers", name + "生产部门", country, country.gdp * 0.2);
  const port = organization(id + "/port", name + "承运账户", country, country.imports * 0.1);
  for (const item of [worker, firm, port]) world.actors[item.id] = item;
  const energy = targetDemand(country, "energy") * (id === "US" ? 1.30 : id === "GB" ? 2.9 : 0.28);
  const necessities = targetDemand(country, "necessities") * (["NL", "DE"].includes(id) ? 1.55 : 1.04);
  producer(world, country, "energy", energy, firm, worker);
  producer(world, country, "necessities", necessities, firm, worker);
}

function clearingAccounts(world, dollarWindow) {
  const houses = Object.fromEntries(economies.slice(0, 3).map(country => [country.currency, country]));
  // Separate the two USD books to make third-currency settlement draw actual USD liquidity.
  for (const [book, reserves] of Object.entries({
    A: { EUR: 50000, GBP: 50000, USD: dollarWindow },
    B: { EUR: 50000, GBP: 50000, USD: 30000 },
  })) for (const [currency, cash] of Object.entries(reserves)) {
    const id = "reserve/" + book + "/" + currency;
    world.actors[id] = organization(id, book + " " + currency + " 清算账户", houses[currency], cash, "fx_reserve");
  }
  const trapped = "reserve/restricted/USD";
  world.actors[trapped] = organization(trapped, "隔离美元储备", houses.USD, 50000 - dollarWindow, "fx_reserve");
  return [
    ["EUR", "USD", "A"], ["GBP", "USD", "A"], ["USD", "EUR", "B"], ["USD", "GBP", "B"],
    ["EUR", "GBP", "A"], ["GBP", "EUR", "A"],
  ].map(([from, to, book]) => ({ from, to, receive_account: `reserve/${book}/${from}`, pay_account: `reserve/${book}/${to}` }));
}

export function atlanticOpening({ dollarWindow = 50000, invoiceMode = "dollar" } = {}) {
  const world = newWorld();
  const date = "2024-01-01";
  for (const [id, good] of Object.entries(goods)) world.commodities[id] = { id, name: good.name, kind: "flow", tier: good.tier,
    base_price: good.base, trade_access: "public", unit_transport_load: 1 };
  for (const country of economies) openCountry(world, country);
  const invoices = [];
  for (const from of economies) for (const to of economies) {
    if (from.id === to.id || (from.id !== "US" && to.id === "US")) continue;
    const id = from.id + "/" + to.id;
    const shipper = from.id + "/port";
    world.transport_links[id] = { id, from_zone_id: from.id, to_zone_id: to.id, carrier_org_id: shipper,
      customs_org_id: null, phys_capacity: Math.min(from.exports, to.imports) / 3, unit_freight_cost: 0.07 / openingRate(from.currency),
      unit_tariff: 0, transit_delay: 0, in_transit: [], last_flow: {} };
    world.mandates[id] = { id, principal_id: shipper, agent_id: shipper, target_ref: id, action: "transit_pass",
      active: true, starts_at_tick: 0, ends_before_tick: null, priority: 1, fee_rate: 0, params: {} };
    if (["US", "GB"].includes(from.id)) invoices.push({ from_zone: from.id, to_zone: to.id, good_id: "energy",
      currency: invoiceMode === "dollar" ? "USD" : from.currency,
      unit_price: (from.id === "US" ? 2.75 : 3.08) / openingRate(invoiceMode === "dollar" ? "USD" : from.currency) });
  }
  world.monetary = {
    version: "fixed-v1", reference_currency: reference,
    currencies: Object.fromEntries(Object.keys(usdPerUnit).map(code => [code, { name: code, decimals: 4, opening_rate: openingRate(code) }])),
    rates: Object.fromEntries(Object.keys(usdPerUnit).map(code => [code,
      { rate: openingRate(code), effective_date: date, source: sources.fx + " · 2024 年均用于基准校准", version: "2024/" + code }])),
    reserves: {}, channels: clearingAccounts(world, dollarWindow), invoices,
  };
  const settings = { seats: [], scopes: [], spectators_enabled: true,
    measurements: { account_currency: "EUR", good_units: { energy: "模型篮子", necessities: "模型篮子" } } };
  return { world, date, settings };
}

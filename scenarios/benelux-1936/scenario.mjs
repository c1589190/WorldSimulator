import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { newWorld } from "@worldsim/core";
import { coverage, history, sources } from "./history.mjs";
import { configureBeneluxMoney } from "./currencies.mjs";
import { addBelgianCohorts } from "./population.mjs";

const prices = { grain: 12, coal: 3, iron: 4, steel: 24, fuel: 16 };
const goodNames = { grain: "口粮折算品", coal: "煤炭", iron: "铁矿石", steel: "钢材", fuel: "燃油" };
const currency = "校准币";
const skill = t0 => ({ T0: t0, T1: 0, T2: 0, T3: 0 });
const openingPrices = {
  "BE-CENTRAL": { grain: 13, coal: 4 },
  "BE-WALLONIA": { grain: 15, coal: 2.5, iron: 6 },
  "NL-PORT": { grain: 10, coal: 4.4, fuel: 10 },
  "NL-LIMBURG": { grain: 14, coal: 2.7 },
  "LU-MINETTE": { grain: 15, coal: 5.6, iron: 2.2 },
};

function account(id, name, country_id, node, cash, inventory = {}) {
  return { id, name, country_id, node_id: node, market_zone_id: node, cash, inventory,
    isolated_reserves: {}, deposits: {}, loans: {}, tick_claim_income: 0, tick_operating_income: 0,
    tick_wage_income: 0, preferred_credit_pool_id: null };
}

function organization(world, id, name, country, zone, cash, inventory, kind = "enterprise") {
  world.actors[id] = { ...account(id, name, country, zone, cash, inventory),
    actor_type: "organization", org_kind: kind, reserve_spoilage_rate: 0, tax_rate: 0 };
  return world.actors[id];
}

function authorize(world, id, principal, agent, action, target) {
  world.mandates[id] = { id, principal_id: principal, agent_id: agent, action, target_ref: target,
    active: true, starts_at_tick: 0, ends_before_tick: null, priority: 20, fee_rate: 0, params: {} };
}

async function loadTerritory(root, provinces) {
  const groups = await Promise.all([
    "submissions/research-1936-3/commands.json", "work-all-countries/commands-all.json",
  ].map(async file => JSON.parse(await readFile(join(root, file), "utf8"))));
  const tags = new Map(Object.entries(history).map(([id, profile]) => [profile.tag, id]));
  const records = new Map();
  for (const row of groups.flat()) {
    const country = tags.get(row.assignment?.countryId);
    if (!country || row.op !== "setTerritory" || row.field !== "owner") continue;
    const source = row.assignment.evidence.source;
    const stateId = Number(/history\/states\/(\d+)/u.exec(source)?.[1]);
    for (const raw of row.provinceIds) {
      const id = Number(raw);
      const province = provinces.get(id);
      if (province?.kind !== "land" || province.state_id !== stateId) throw new Error("旧版省份与底板不符 " + raw);
      if (country === "NL" && stateId === 2975) continue;
      if (records.has(id)) throw new Error("旧版领土重复 " + raw);
      records.set(id, { country, source });
    }
  }
  return records;
}

function buildGeography(world, records, provinces) {
  for (const [provinceId, { country, source }] of records) {
    const state = provinces.get(provinceId).state_id;
    const zones = history[country].zones;
    const zone = zones.find(item => item.stateIds?.includes(state)) ?? zones[0];
    const regionId = country + "/STATE/" + state;
    world.overlay.stat_regions[regionId] ??= { id: regionId, name: zone.name + " · 州 " + state, province_ids: [],
      evidence_level: "estimated", source: source + "。仅作本土归属对照。市场边界为剧本划分。" };
    world.overlay.stat_regions[regionId].province_ids.push(provinceId);
    world.overlay.province_controls[provinceId] = { owner_id: country, controller_id: country,
      market_zone_id: zone.id, stat_region_id: regionId };
  }
}

function buildPlant(world, operator, zone, good, annual, worker) {
  const id = zone + "/" + good;
  const scale = annual / 4;
  const inputs = good === "steel" ? { coal: 0.95, iron: 1.8 } : {};
  world.funds[id] = { id, fund_type: id, node_id: zone, owner_id: operator.id, operator_id: operator.id, capacity: scale,
    spec_rating: 0, depreciation_rate: 0, depletable_reserve: null, compatible_recipes: [id], bound_project_id: null, valuation_per_unit: 1 };
  world.recipes[id] = { id, name: goodNames[good], fund_type: id, fund_per_scale: 1, labor_reqs: { T0: 1 },
    flow_inputs: inputs, flow_outputs: { [good]: 1 }, climate_sensitive: good === "grain", education: null,
    conversion_ticks: 0, conversion_cost: 0, base_efficiency: 1, efficiency_ramp: 0, immediate_intra_tick_delivery: false };
  world.units[id] = { id, name: goodNames[good] + "部门", country_id: operator.country_id, node_id: zone, market_zone_id: zone,
    operator_id: operator.id, active_recipe_id: id, bound_fund_ids: [id],
    labor_bindings: [{ id, pop_id: worker, skill_tier: "T0", requested_workers: scale, priority: 1, is_guaranteed: false,
      wage_per_hour: 0.12, approved_workers: 0, contracted_hours: 0, actual_hours_worked: 0, guaranteed_pay: 0,
      wage_accrued: 0, wage_paid_stage1: 0 }], wage_regime: "cash_prepaid", credit_pool_id: null,
    line_state: "ACTIVE", converting_to_recipe_id: null, conversion_remaining_ticks: 0, line_efficiency: 1,
    target_stock_periods: 1.25, direct_output_to_org_id: null, is_public_education: false, public_sponsor_org_id: null,
    last_scale: 0, last_installed_scale: 0, last_outputs: {}, last_bottleneck: "", last_shortfall_scale: 0, last_wc_borrowed: 0 };
  operator.inventory[good] = (operator.inventory[good] ?? 0) + 0.35 * scale;
  for (const [input, use] of Object.entries(inputs)) operator.inventory[input] = (operator.inventory[input] ?? 0) + 1.2 * scale * use;
}

function buildCountries(world, settings, profiles) {
  for (const [country, profile] of Object.entries(history)) {
    const [capitalZone, industryZone] = [profile.zones[0].id, profile.zones.at(-1).id];
    let remaining = profile.population;
    const popIds = [];
    for (const zone of profile.zones) {
      const population = zone === profile.zones.at(-1) ? remaining : Math.round(profile.population * zone.share / 100);
      remaining -= population;
      const youth = Math.round(population * 0.26);
      const elderly = Math.round(population * 0.12);
      const staff = zone.id === capitalZone ? profile.serviceCount : 0;
      const adults = population - youth - elderly;
      const id = zone.id + "-population";
      popIds.push(id);
      world.market_zones[zone.id] = { id: zone.id, name: zone.name, country_id: country, currency, exchange_rate: 1,
        prices: { ...prices, ...openingPrices[zone.id] }, price_caps: {}, ration_tiers: {}, price_history: [] };
      world.nodes[zone.id] = { id: zone.id, name: zone.name, country_id: country, market_zone_id: zone.id,
        province_id: zone.anchor, climate_factor: 1, urban_rural: "mixed" };
      world.actors[id] = { ...account(id, zone.name + "居民", country, zone.id, population * 0.006),
        actor_type: "pop", youth, elderly_disabled: elderly, urban_rural: "mixed", working_age_by_tier: skill(adults),
        hours_per_worker: 1, participation_rate: 0.65, l1_per_capita: { grain: 0.000075 }, l2_per_capita: { coal: 0.000025 },
        l3_per_capita: {}, savings_propensity: 0.1, l1_satisfaction: 1, labor_efficiency_mod: 1, unrest: 0,
        derived_class: "unclassified", derived_stratum: "unclassified", cash_endurance_ticks: 0, income_history: [],
        alloc_active_labor: skill(0), alloc_in_training: skill(0), alloc_military: skill(staff), alloc_idle_domestic: skill(adults - staff) };
    }
    const gov = organization(world, country + "-state", profile.name + "政府 · " + profile.premier, country, capitalZone,
      600 + profile.population * 0.001, { grain: 16 + profile.population * 0.00002 }, "state");
    const industry = organization(world, country + "-industry", profile.name + "工矿联合账户", country, industryZone,
      25000, { grain: 20, fuel: 120 });
    const farms = organization(world, country + "-farms", profile.name + "农业账户", country, capitalZone, 1400, {});
    const defense = organization(world, country + "-service", profile.name + "本土军务总署", country, capitalZone,
      30 + profile.serviceCount * 0.04, { grain: 1 + profile.serviceCount * 0.00018, fuel: 1 + profile.serviceCount * 0.00012 });
    const carrier = organization(world, country + "-carrier", profile.name + "铁路与港口承运账户", country, capitalZone, 2400, {});
    const forceId = country + "-home-service";
    world.military_forces[forceId] = { id: forceId, name: profile.name + "本土兵力总表", country_id: country,
      owner_org_id: defense.id, branch: "infantry", pop_id: popIds[0], skill_tier: "T0", headcount: profile.serviceCount,
      equipment_stock: {}, province_id: profile.capital };
    for (const [zone, good, annual] of profile.industries) {
      buildPlant(world, good === "grain" ? farms : industry, zone, good, annual, zone + "-population");
    }
    authorize(world, country + "/FUND", gov.id, gov.id, "transfer_money", gov.id);
    authorize(world, country + "/TRANSFER", gov.id, industry.id, "transfer_inventory", industry.id);
    authorize(world, country + "/RESERVE", gov.id, defense.id, "reserve_store", defense.id);
    const note = `1936 年本土剧本，君主为${profile.sovereign}，政府首脑为${profile.premier}。全国人口基准 ${profile.population} 人。实物数值以千吨计，金额以校准币计。所有行动按已有授权，单条可执行提案的 raw_order 请直接写成下列约定的单行文字，理由放 rationale。可以弃权。`;
    const roles = [
      ["government", "政府席", [gov.id], "FUND",
        `财政席编列经济与军务开支。可提议「拨款 ${industry.id} <金额>」或「拨款 ${defense.id} <金额>」，金额自行据账本决定。`],
      ["economy", "经济席", [industry.id, farms.id, carrier.id, ...popIds], "TRANSFER",
        `监控工矿和居民市场。在有合理用途时，可提议「调拨 ${defense.id} grain <数量>」或「调拨 ${defense.id} fuel <数量>」，分别对应粮食和燃油，从本国工业账户发出，数量自行决定。跨区到货依赖通行和运力。`],
      ["defense", "军务席", [defense.id], "RESERVE",
        `本国兵力总表 ${profile.serviceCount} 人（${profile.serviceBasis}）。管本土军务后勤。可以把现有库存转隔离储备，格式「入储 grain <数量>」或「入储 fuel <数量>」，数量自行决定。`],
    ];
    const land = Object.entries(world.overlay.province_controls).filter(([, tile]) => tile.owner_id === country).map(([id]) => Number(id));
    for (const [kind, label, owned, grant, objective] of roles) {
      const id = country + "-" + kind;
      settings.seats.push({ seat_id: id, tier: 2, actor_ids: owned, mandate_ids: [country + "/" + grant], offline_behavior: "hold" });
      settings.scopes.push({ scope_id: "scope/" + id, seat_id: id, owned_actor_ids: owned,
        visible_province_ids: kind === "government" ? land : profile.zones.map(zone => zone.anchor),
        intel_channels: [], allowed_query_views: ["accounts", "forces", "logistics", "mandates", "intel", "map", "sna", "capacity"] });
      profiles[id] = { role: profile.name + label, objective: note + objective };
    }
  }
}

function buildTrade(world, map) {
  const zones = world.overlay.province_controls;
  const edges = new Map();
  for (const rail of map.railways) {
    const route = rail.province_ids.map(id => zones[id]?.market_zone_id);
    if (route.some(id => !id) || new Set(route).size !== 2 || route[0] === route.at(-1)) continue;
    const key = [route[0], route.at(-1)].sort().join("/");
    if (!edges.has(key)) edges.set(key, { rail, start: route[0], end: route.at(-1) });
  }
  for (const { rail, start, end } of edges.values()) {
    for (const [from, to, path] of [[start, end, rail.province_ids], [end, start, [...rail.province_ids].reverse()]]) {
      const country = world.market_zones[from].country_id;
      const carrier = country + "-carrier";
      const id = from + "/" + to;
      const mandate = "PASS/" + id;
      const domestic = country === world.market_zones[to].country_id;
      world.transport_links[id] = { id, from_zone_id: from, to_zone_id: to, carrier_org_id: carrier, customs_org_id: null,
        phys_capacity: domestic ? 2800 : 1600, unit_freight_cost: domestic ? 0.1 : 0.35, unit_tariff: 0,
        transit_delay: domestic ? 0 : 1, in_transit: [], last_flow: {} };
      world.overlay.transport_link_bindings[id] = { railway_ids: [rail.id], province_chain: path, through_province_ids: [], mandate_id: mandate };
      authorize(world, mandate, carrier, carrier, "transit_pass", id);
    }
  }
  const port = "NL-PORT";
  world.actors["ROW-port"] = { ...account("ROW-port", "域外供需在荷兰港口的折算账户", "ROW", port, 45000,
    { grain: 12000, fuel: 5500, iron: 4300 }), actor_type: "external_market",
    sell_offers: { grain: 1600, fuel: 500, iron: 600 }, buy_caps: { coal: 900, steel: 400 }, remaining_season_quota: {} };
  return [...new Set([...edges.values()].map(entry => entry.rail.id))];
}

export async function openBenelux(substrateFile, historicalRoot, { populationDemo = false, currencies = false } = {}) {
  const bytes = await readFile(substrateFile);
  const map = JSON.parse(bytes);
  const provinces = new Map(map.provinces.map(item => [item.id, item]));
  const territory = await loadTerritory(historicalRoot, provinces);
  const world = newWorld();
  world.overlay = { substrate_id: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    province_controls: {}, stat_regions: {}, transport_link_bindings: {} };
  const settings = { spectators_enabled: true, seats: [], scopes: [], measurements: { account_currency: currency,
    good_units: Object.fromEntries(Object.keys(prices).map(good => [good, "千吨"])), transport_load_unit: "千吨等效载荷" } };
  const profiles = {};
  buildGeography(world, territory, provinces);
  for (const id of Object.keys(prices)) {
    world.commodities[id] = { id, name: goodNames[id], kind: "flow", tier: id === "grain" ? "L1" : "industrial",
      trade_access: "public", unit_transport_load: 1, base_price: prices[id] };
  }
  buildCountries(world, settings, profiles);
  const rails = buildTrade(world, map);
  if (populationDemo) addBelgianCohorts(world, settings);
  if (currencies) {
    configureBeneluxMoney(world, settings);
    for (const [seat, profile] of Object.entries(profiles)) {
      const code = world.actors[settings.scopes.find(scope => scope.seat_id === seat).owned_actor_ids[0]].currency;
      profile.objective = profile.objective.replace("金额以校准币计", "金额以 " + code + " 计");
    }
  }
  settings.topology = { provinces: [...territory.keys()].map(id => {
    const { kind, neighbor_ids } = provinces.get(id);
    return { id, kind, neighbor_ids };
  }), railways: map.railways.filter(rail => rails.includes(rail.id)) };
  const countries = Object.fromEntries(Object.entries(history).map(([id, profile]) => {
    const provinces = [...territory.values()].filter(tile => tile.country === id).length;
    if (provinces !== profile.provinceCount || world.overlay.province_controls[profile.capital]?.owner_id !== id) {
      throw new Error(`国家领土或首都与本土底册不一致 ${id}，省数 ${provinces}/${profile.provinceCount}`);
    }
    return [id, { provinces, population: profile.population, government: profile.premier, forces: profile.serviceCount }];
  }));
  const estate = { coverage, countries, sources, routes: Object.keys(world.transport_links), seats: Object.keys(profiles) };
  return { world, settings, profiles, estate };
}

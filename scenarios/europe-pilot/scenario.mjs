import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { newWorld } from "@worldsim/core";
import measurements from "./measurements.json" with { type: "json" };

export const seats = { france: "FR-industry", belgium: "BE-industry" };
export const zones = { france: "MZ-FR-NORD", belgium: "MZ-BE-HAINAUT", metz: "MZ-METZ" };
export const ids = {
  foundry: "FR-foundry", government: "FR-state", mine: "BE-mining", railway: "BE-rail",
  relay: "BE-yard", force: "FR-border-detachment", link: "HAINAUT-NORD", passage: "PASS-HAINAUT-NORD",
  move: "FR-MOVE-DETACHMENT", occupy: "FR-OCCUPY-RELAY", ship: "BE-COAL-DISPATCH", budget: "FR-INDUSTRIAL-BUDGET",
};

const source = {
  wallonia: "UNESCO 瓦隆主要采矿遗址 https://whc.unesco.org/en/list/1344/",
  maubeuge: "法国文化部莫伯日钢铁厂记录 https://pop.culture.gouv.fr/notice/merimee/IA59001892",
  metz: "法国国家档案馆，阿尔萨斯－洛林 1871 年兼并及 1919 年归还 https://rdf.archives-nationales.culture.gouv.fr/garance/entities/agent/051275/ https://rdf.archives-nationales.culture.gouv.fr/garance/entities/agent/051293/",
};

function skills(t0 = 0, t1 = 0) { return { T0: t0, T1: t1, T2: 0, T3: 0 }; }

function organization(id, name, country, location, cash, inventory, org_kind = "enterprise") {
  return { id, name, country_id: country, node_id: location, market_zone_id: country === "FR" ? zones.france : zones.belgium,
    actor_type: "organization", org_kind, cash, inventory, isolated_reserves: {}, deposits: {}, loans: {},
    tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0, preferred_credit_pool_id: null,
    reserve_spoilage_rate: 0, tax_rate: 0 };
}

function workers(id, name, country, location, working_age_by_tier) {
  return { ...organization(id, name, country, location, 35, {}), actor_type: "pop", youth: 5, elderly_disabled: 7,
    urban_rural: "urban", working_age_by_tier, hours_per_worker: 10, participation_rate: 1,
    l1_per_capita: { grain: 0.03 }, l2_per_capita: {}, l3_per_capita: {}, savings_propensity: 0.1,
    l1_satisfaction: 1, labor_efficiency_mod: 1, unrest: 0, derived_class: "unclassified",
    derived_stratum: "unclassified", cash_endurance_ticks: 0, income_history: [],
    alloc_active_labor: skills(), alloc_in_training: skills(), alloc_military: skills(),
    alloc_idle_domestic: { ...working_age_by_tier } };
}

function plant(world, { id, name, nodeId, operator, capacity, worker, tier, hours, inputs, outputs }) {
  const facility = "F/" + id;
  const recipe = "R/" + id;
  const location = world.nodes[nodeId];
  world.funds[facility] = {
    id: facility, fund_type: id, node_id: nodeId, owner_id: operator, operator_id: operator,
    capacity, spec_rating: 0, depreciation_rate: 0, depletable_reserve: null, compatible_recipes: [recipe],
    bound_project_id: null, valuation_per_unit: 2,
  };
  world.recipes[recipe] = {
    id: recipe, name, fund_type: id, fund_per_scale: 1, labor_reqs: { [tier]: hours }, flow_inputs: inputs, flow_outputs: outputs,
    climate_sensitive: false, education: null, conversion_ticks: 1, conversion_cost: 0, base_efficiency: 0.7,
    efficiency_ramp: 0.15, immediate_intra_tick_delivery: false,
  };
  world.units[id] = {
    id, name, country_id: location.country_id, node_id: nodeId, market_zone_id: location.market_zone_id, operator_id: operator,
    active_recipe_id: recipe, bound_fund_ids: [facility], labor_bindings: [{
      id: id + "/labour", pop_id: worker, skill_tier: tier, requested_workers: 20, priority: 1,
      wage_per_hour: 0.3, is_guaranteed: false, approved_workers: 0, contracted_hours: 0, actual_hours_worked: 0,
      guaranteed_pay: 0, wage_accrued: 0, wage_paid_stage1: 0,
    }], wage_regime: "cash_prepaid", credit_pool_id: null, line_state: "ACTIVE", converting_to_recipe_id: null,
    conversion_remaining_ticks: 0, line_efficiency: 1, target_stock_periods: 1.5, direct_output_to_org_id: null,
    target_project_id: null, is_public_education: false, public_sponsor_org_id: null, last_scale: 0,
    last_installed_scale: 0, last_outputs: {}, last_bottleneck: "", last_shortfall_scale: 0, last_wc_borrowed: 0,
  };
}

function authorize(world, id, principal_id, agent_id, action, target_ref) {
  world.mandates[id] = { id, principal_id, agent_id, action, target_ref, active: true, starts_at_tick: 0,
    ends_before_tick: null, priority: 20, fee_rate: 0, params: {} };
}

function buildRegions(world, model, era) {
  const regions = [
    { id: "nord", name: "法国北部工业区", province_ids: model.fr.province_ids, owner: "FR", zone: zones.france,
      evidence_level: "stylized", evidence: source.maubeuge + "。历史行业据此定位，账面数值为压力测试假设。" },
    { id: "hainaut", name: "比利时埃诺煤矿区", province_ids: model.be.province_ids, owner: "BE", zone: zones.belgium,
      evidence_level: "stylized", evidence: source.wallonia + "。矿业地理据此定位，账面数值为压力测试假设。" },
    { id: "metz", name: "梅斯时代切换区", province_ids: model.me.province_ids, owner: era === "1912" ? "DE" : "FR",
      zone: zones.metz, evidence_level: "verified", evidence: source.metz + "。标注覆盖法定归属，区域边界沿用底板。" },
  ];
  for (const { id, name, province_ids, owner, zone, evidence_level, evidence } of regions) {
    world.overlay.stat_regions[id] = { id, name, province_ids, evidence_level, source: evidence };
    for (const province_id of province_ids) world.overlay.province_controls[province_id] = {
      owner_id: owner, controller_id: owner, market_zone_id: zone, stat_region_id: id,
    };
  }
}

function defineEconomy(world, model, era) {
  for (const [id, name, base_price, tier] of [["coal", "煤炭", 1, "industrial"], ["iron", "铁矿", 1.4, "industrial"],
    ["steel", "钢材", 4.5, "industrial"], ["grain", "粮食", 1.2, "L1"]]) {
    world.commodities[id] = { id, name, kind: "flow", tier, trade_access: "public", unit_transport_load: 1, base_price };
  }
  for (const [id, name, country_id] of [[zones.france, "莫伯日钢区", "FR"], [zones.belgium, "埃诺矿区", "BE"],
    [zones.metz, "梅斯", era === "1912" ? "DE" : "FR"]]) {
    world.market_zones[id] = { id, name, country_id, currency: "测试币", exchange_rate: 1,
      prices: { coal: country_id === "BE" ? 0.8 : 1.5, iron: 1.4, steel: 4.5, grain: 1.2 },
      price_caps: {}, ration_tiers: {}, price_history: [] };
  }
  for (const [id, name, province_id, country_id, market_zone_id] of [
    ["north", "莫伯日", model.foundry, "FR", zones.france],
    ["mine", "沙勒罗瓦", model.mine, "BE", zones.belgium],
    ["relay", "跨境铁路转运站", model.relay, "BE", zones.belgium],
  ]) world.nodes[id] = { id, name, province_id, country_id, market_zone_id, urban_rural: "urban", climate_factor: 1 };

  const actors = [
    organization(ids.government, "法国试点财政", "FR", "north", 540, { grain: 150 }, "state"),
    organization(ids.foundry, "莫伯日联营钢厂", "FR", "north", 240, { coal: 14, iron: 65 }),
    organization(ids.mine, "埃诺煤业", "BE", "mine", 320, { coal: 48, grain: 100 }),
    organization(ids.railway, "埃诺铁路承运方", "BE", "mine", 120, {}, "state"),
    organization(ids.relay, "铁路转运站", "BE", "relay", 30, { coal: 8, grain: 25 }),
    workers("FR-workers", "莫伯日工人", "FR", "north", skills(12, 22)),
    workers("BE-workers", "埃诺矿工", "BE", "mine", skills(24, 6)),
    workers("BE-relay-residents", "转运站居民", "BE", "relay", skills(8, 3)),
  ];
  world.actors = Object.fromEntries(actors.map(actor => [actor.id, actor]));
  const french = world.actors["FR-workers"];
  french.alloc_military.T0 = 4;
  french.alloc_idle_domestic.T0 -= 4;
  world.military_forces[ids.force] = {
    id: ids.force, name: "法国边境试演分队", country_id: "FR", owner_org_id: ids.government, branch: "infantry",
    pop_id: french.id, skill_tier: "T0", headcount: 4, equipment_stock: {}, province_id: model.foundry,
  };
  plant(world, { id: "steelworks", name: "莫伯日钢材", nodeId: "north", operator: ids.foundry,
    capacity: era === "1912" ? 8 : 12, worker: french.id, tier: "T1", hours: 8, inputs: { iron: 1, coal: 1 }, outputs: { steel: 2 } });
  plant(world, { id: "colliery", name: "埃诺煤矿", nodeId: "mine", operator: ids.mine, capacity: 9, worker: "BE-workers",
    tier: "T0", hours: 8, inputs: {}, outputs: { coal: 3 } });
  world.funds["relay-yard"] = { id: "relay-yard", fund_type: "logistics-yard", node_id: "relay", owner_id: ids.relay,
    operator_id: ids.relay, capacity: 5, spec_rating: 0, depreciation_rate: 0,
    depletable_reserve: null, compatible_recipes: [], bound_project_id: null, valuation_per_unit: 3 };
}

export async function openEurope(substrateFile, era) {
  if (era !== "1936" && era !== "1912") throw new Error("欧洲试点支持 1936 与 1912");
  const bytes = await readFile(substrateFile);
  const map = JSON.parse(bytes);
  if (map.schema_version !== 1 || !Array.isArray(map.provinces) || !Array.isArray(map.railways)) throw new Error("欧洲底板版本或结构无效");
  function location(name) {
    const result = map.provinces.find(item => item.name === name && item.kind === "land");
    if (!result) throw new Error("欧洲底板缺少试点省份 " + name);
    return result;
  }
  const foundry = location("Maubeuge");
  const mine = location("Charleroi");
  const metz = location("Metz");
  const fr = map.states.find(item => item.id === foundry.state_id);
  const be = map.states.find(item => item.id === mine.state_id);
  const me = map.states.find(item => item.id === metz.state_id);
  if (!fr || !be || !me) throw new Error("欧洲底板缺少试点州");
  const rail = map.railways.find(item => item.province_ids.includes(mine.id) && item.province_ids.includes(foundry.id) &&
    item.province_ids.every(id => fr.province_ids.includes(id) || be.province_ids.includes(id)));
  if (!rail) throw new Error("欧洲底板缺少埃诺至莫伯日铁路");
  const path = rail.province_ids[0] === foundry.id ? [...rail.province_ids].reverse() : [...rail.province_ids];
  const relay = path.at(-2);
  if (path[0] !== mine.id || path.at(-1) !== foundry.id || relay === mine.id ||
    !be.province_ids.includes(relay) || !foundry.neighbor_ids.includes(relay)) throw new Error("埃诺转运省拓扑与场景不匹配");
  const model = { fr, be, me, foundry: foundry.id, mine: mine.id, metz: metz.id, relay, path, railway: rail.id };

  const world = newWorld();
  world.overlay = { substrate_id: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    province_controls: {}, stat_regions: {}, transport_link_bindings: {} };
  buildRegions(world, model, era);
  defineEconomy(world, model, era);
  world.transport_links[ids.link] = {
    id: ids.link, from_zone_id: zones.belgium, to_zone_id: zones.france, carrier_org_id: ids.railway, customs_org_id: ids.government,
    phys_capacity: 24, unit_freight_cost: 0.12, unit_tariff: 0.08, transit_delay: 1, in_transit: [], last_flow: {},
  };
  world.overlay.transport_link_bindings[ids.link] = {
    railway_ids: [rail.id], province_chain: path, through_province_ids: [relay], mandate_id: ids.passage,
    required_controller_ids: { [relay]: "BE" },
  };
  authorize(world, ids.passage, ids.railway, ids.railway, "transit_pass", ids.link);
  authorize(world, ids.ship, ids.railway, ids.mine, "transfer_inventory", ids.mine);
  authorize(world, ids.move, ids.government, ids.government, "move_force", ids.force);
  authorize(world, ids.occupy, ids.government, ids.government, "occupy_province", String(relay));
  authorize(world, ids.budget, ids.government, ids.government, "transfer_money", ids.government);
  const owned = {
    [seats.france]: [ids.government, ids.foundry, "FR-workers"],
    [seats.belgium]: [ids.mine, ids.railway, ids.relay, "BE-workers", "BE-relay-residents"],
  };
  const indices = new Set(Object.keys(world.overlay.province_controls).map(Number));
  const topology = {
    provinces: map.provinces.filter(item => indices.has(item.id)).map(item => ({ id: item.id, kind: item.kind, neighbor_ids: item.neighbor_ids })),
    railways: [{ id: rail.id, province_ids: rail.province_ids }],
  };
  const settings = {
    topology, measurements, spectators_enabled: true,
    seats: [
      { seat_id: seats.france, tier: 2, actor_ids: owned[seats.france], mandate_ids: [ids.move, ids.occupy, ids.budget] },
      { seat_id: seats.belgium, tier: 2, actor_ids: owned[seats.belgium], mandate_ids: [ids.ship, ids.passage] },
    ],
    scopes: Object.entries(owned).map(([seat_id, owned_actor_ids]) => ({
      seat_id, scope_id: "scope/" + seat_id, owned_actor_ids, visible_province_ids: seat_id === seats.france ? fr.province_ids : be.province_ids,
      allowed_query_views: ["accounts", "forces", "logistics", "mandates", "intel", "map", "sna", "capacity"],
      intel_channels: [{ channel_id: "railway-bulletin", target_scope: { kind: "passage", link_id: ids.link },
        delay_turns: seat_id === seats.france ? 1 : 0, noise_model: "exact", source: "铁路运行通告", confidence: 0.9 }],
    })),
  };
  return { opening: world, settings, model, date: era + "-01-01" };
}

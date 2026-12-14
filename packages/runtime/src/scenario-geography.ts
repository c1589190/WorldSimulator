import { auditMapTopology, findMapPath, linkPathIssues, newWorld, sortedProvinces, topologyDelta,
  type WorldState } from "@worldsim/core";
import { unique, type ScenarioData } from "./scenario-data.js";
import type { ScenarioAtlas } from "./scenario-atlas.js";

type Selector = import("zod").output<typeof import("./scenario-data.js").landSelection> & { id:string };

export function selectLand(atlas:ScenarioAtlas, selector:Selector) {
  const { index, mounted:{substrate:map} } = atlas;
  const { id, province_ids = [], state_ids = [], exclude_provinces = [], areas=[], exclude_areas=[], exclude_states=[] } = selector;
  for(const [l,t,r,b] of [...areas,...exclude_areas])
    if (l<0 || t<0 || r>map.width || b>map.height) throw new Error(id+" 选区超出底图范围");
  const selected = unique(province_ids,id + " 地块");
  for (const n of unique(state_ids,id + " 州")) {
    const state = index.states.get(n);
    if (!state) throw new Error(id + " 州不存在 " + n);
    for (const p of state.province_ids) if (index.provinces.get(p)?.kind === "land") selected.add(p);
  }
  if (areas.length || exclude_areas.length) {
    for (const p of map.provinces) {
      if (p.kind !== "land") continue;
      const [x,y]=p.label_point;
      const inside=([l,t,r,b]:typeof areas[number])=>x>=l && y>=t && x<r && y<b;
      if (areas.some(inside)) selected.add(p.id);
      if (exclude_areas.some(inside)) selected.delete(p.id);
    }
  }
  for(const n of unique(exclude_states,id+" 排除州")) {
    const state=index.states.get(n);
    if (!state) throw new Error(id+" 待排除的州不存在 "+n);
    for(const p of state.province_ids) selected.delete(p);
  }
  for (const n of exclude_provinces) if (!selected.delete(n)) throw new Error(id + " 未选中待排除的地块 " + n);
  for (const n of selected) if (index.provinces.get(n)?.kind !== "land") throw new Error(id + " 需要陆地编号 " + n);
  if (!selected.size) throw new Error(id + " 请指定至少一个陆地地块或州");
  return sortedProvinces(selected);
}

export function assembleGeography(data:ScenarioData, atlas:ScenarioAtlas) {
  if (data.substrate_id !== atlas.mounted.substrate_id) throw new Error("剧本与本地地理底图的内容摘要不一致");
  const world = newWorld();
  world.economy_month = 0;
  world.overlay = { substrate_id:data.substrate_id, province_controls:{}, stat_regions:{}, transport_link_bindings:{} };
  const { province_controls:controls, stat_regions:regions } = world.overlay;
  const countries = new Map(data.countries.map(row => [row.id,row]));
  const country = (id:string, source:string) => {
    const found = countries.get(id);
    if (!found) throw new Error(source + " 引用了未登记国家 " + id);
    return found;
  };
  const missing:string[] = [];
  if (!countries.size) missing.push("请先登记国家 countries");
  for (const row of data.zones) {
    const sovereign = country(row.country,row.id);
    const ids = selectLand(atlas,row);
    const anchor = row.anchor ?? ids[0]!;
    if (!ids.includes(anchor)) throw new Error(row.id + " 经济节点必须位于本区 " + anchor);
    world.market_zones[row.id] = { id:row.id, name:row.name, country_id:row.country,
      currency:sovereign.currency, exchange_rate:sovereign.exchange_rate,
      prices:{},price_caps:{},ration_tiers:{},price_history:[] };
    world.nodes[row.id] = { id:row.id, name:row.name, country_id:row.country, market_zone_id:row.id,
      province_id:anchor, urban_rural:"mixed",climate_factor:1 };
    for (const p of ids) {
      if (controls[p]) throw new Error("地块 " + p + " 重复划给 " + controls[p]!.market_zone_id + " 和 " + row.id);
      controls[p] = { owner_id:row.country,controller_id:row.country,market_zone_id:row.id,stat_region_id:null };
    }
    if (row.population === undefined) missing.push(row.id + " 缺人口 population");
    if (row.industries === undefined) missing.push(row.id + " 缺产业清单 industries");
  }
  for (const row of data.districts) {
    country(row.country,row.id);
    const ids = selectLand(atlas,row);
    for (const p of ids) {
      const cell = controls[p];
      if (!cell || cell.stat_region_id) throw new Error(row.id + " 行政区地块未分区或重复 " + p);
      cell.stat_region_id = row.id;
    }
    regions[row.id] = { id:row.id,name:row.name,province_ids:ids,source:row.evidence!.source,
      evidence_level:row.evidence!.status === "verified" ? "verified" : "estimated" };
  }
  const changed = new Set<number>();
  for (const row of data.controls) {
    if (!row.owner && !row.controller) throw new Error(row.id + " 需要法定归属或实际控制国");
    if (row.owner) country(row.owner,row.id);
    if (row.controller) country(row.controller,row.id);
    for (const p of selectLand(atlas,row)) {
      const cell = controls[p];
      if (!cell || changed.has(p)) throw new Error(row.id + " 控制关系地块未分区或重复 " + p);
      changed.add(p);
      if (row.owner) cell.owner_id = row.owner;
      if (row.controller) cell.controller_id = row.controller;
    }
  }
  for (const district of data.districts) for (const p of regions[district.id]!.province_ids) {
    if (controls[p]!.owner_id !== district.country)
      throw new Error(district.id + " 地块 " + p + " 的法定归属与行政辖区不符");
  }
  const routes = new Set(Object.keys(controls).map(Number));
  const rails = new Set<string>();
  for (const row of data.links) {
    const from = world.market_zones[row.from], to = world.market_zones[row.to];
    if (!from || !to || from === to) throw new Error(row.id + " 运输起讫区无效");
    const carrier = row.from + "/carrier";
    world.transport_links[row.id] = { id:row.id,from_zone_id:row.from,to_zone_id:row.to,
      carrier_org_id:carrier,customs_org_id:from.country_id === to.country_id ? null : to.country_id + "/treasury",
      phys_capacity:row.capacity,unit_freight_cost:row.freight,unit_tariff:row.tariff,transit_delay:row.delay,
      in_transit:[],last_flow:{} };
    const mandate = "passage/" + row.id;
    world.mandates[mandate] = { id:mandate,principal_id:carrier,agent_id:carrier,target_ref:row.id,
      action:"transit_pass",active:true,starts_at_tick:0,ends_before_tick:null,priority:10,fee_rate:0,params:{} };
    let path = row.path;
    if (!path) {
      const found = findMapPath(world,atlas.index,{market_zone_id:row.from},{market_zone_id:row.to},row.mode,false,true);
      if (!found.reachable) throw new Error(row.id + " 未找到连接路径 " + found.reason);
      path = found.province_chain;
    }
    const railway = new Set<string>();
    let sea = false;
    for (const [i,p] of path.entries()) {
      const kind = atlas.index.provinces.get(p)?.kind;
      if (kind === "sea") sea = true;
      if (!kind || kind === "lake" || (kind === "sea" && (row.mode === "land" || row.mode === "rail")))
        throw new Error(row.id + " 沿途地块与运输方式不符 " + p);
      routes.add(p);
      if (!i || row.mode !== "rail") continue;
      const prev = path[i-1]!;
      const train = atlas.index.railEdges.get([Math.min(prev,p),Math.max(prev,p)].join("/"))?.[0];
      if (!train) throw new Error(row.id + " 铁路缺段 " + prev + " 至 " + p);
      railway.add(train);
      rails.add(train);
    }
    if (row.mode === "maritime" && !sea) throw new Error(row.id + " 海路未经过海域");
    world.overlay.transport_link_bindings[row.id] = { railway_ids:[...railway],railway_scope:"segments",
      province_chain:[...path],through_province_ids:[],mandate_id:mandate,
      required_controller_ids:Object.fromEntries(path.filter(p => controls[p]).map(p => [p,controls[p]!.controller_id])) };
    const errors = linkPathIssues(world,atlas.index,row.id);
    if (errors.length) throw new Error(row.id + " 通道无效 " + errors.join("、"));
  }
  for (const row of [...data.offices,...data.parties]) country(row.country,row.id);
  for (const row of data.countries) {
    if (!data.zones.some(z => z.country === row.id)) missing.push(row.id + " 缺经济区 zones");
    if (!data.offices.some(o => o.country === row.id)) missing.push(row.id + " 缺政府职位 offices");
    if (row.system !== "executive" && !row.chamber_size) missing.push(row.id + " 请指定议事机关席额 chamber_size");
    const occupied = data.parties.filter(p => p.country === row.id).reduce((sum,p) => sum + p.seats,0);
    if (occupied > (row.chamber_size ?? 0)) throw new Error(row.id + " 政党占席超过议事机关容量");
  }
  if (!data.offices.some(o => o.mode === "ai_agent")) missing.push("方案 A 至少需要一名 ai_agent 执政席");
  for (const o of data.offices) {
    if (o.until && o.until <= data.scenario.date) throw new Error(o.id + " 任期截止须晚于开局");
    unique(o.authority,o.id + " 授权");
  }
  for (const deal of data.agreements) {
    const [a,b] = deal.countries;
    country(a,deal.id); country(b,deal.id);
    if (a === b || deal.from_month > deal.through_month) throw new Error(deal.id + " 缔约国或协议期限无效");
    for (const route of unique(deal.corridors,deal.id)) {
      const link = world.transport_links[route];
      const pair = link && [link.from_zone_id,link.to_zone_id].map(id => world.market_zones[id]!.country_id);
      if (!pair?.includes(a) || !pair.includes(b)) throw new Error(deal.id + " 通道不属于两缔约国 " + route);
    }
  }
  const topology = topologyDelta(undefined,atlas.index,routes,rails);
  const findings = auditMapTopology(world,atlas.index);
  const blocker = findings.find(f => f.severity === "error");
  if (blocker) throw new Error("地图错误 " + blocker.key + " " + blocker.reason);
  return { world,topology,missing,findings };
}

export function geographySummary(data:ScenarioData, world:WorldState) {
  return {
    countries:data.countries.length, zones:data.zones.length, provinces:Object.keys(world.overlay!.province_controls).length,
    districts:data.districts.length, routes:data.links.length, agreements:data.agreements.length,
    population:data.zones.reduce((n,z) => n + (z.population ?? 0),0),
    unknown_population:data.zones.filter(z => z.population === undefined).length,
    industries:data.zones.reduce((n,z) => n + (z.industries?.length ?? 0),0),
    seats:data.offices.filter(o => o.mode === "ai_agent").length, gaps:data.gaps.length,
  };
}

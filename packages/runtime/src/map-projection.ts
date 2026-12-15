import { passageBlocker, transportLinkCapacity, type CanonicalWorldSnapshot, type Id } from "@worldsim/core";
import { currenciesAt } from "./currency-view.js";
import type { IntelEntry, MapBatch, MapLink, TimelineNode, VisibilityScope, WorkbenchMap } from "./contracts.js";

type SeatMap = { readonly scope: VisibilityScope; readonly intel: readonly IntelEntry[]; readonly ancestors: readonly TimelineNode[] };

function ownsBatch(owners: ReadonlySet<Id>, batch: CanonicalWorldSnapshot["transport_links"][Id]["in_transit"][number]): boolean {
  return owners.has(batch.owner_id) || owners.has(batch.consignee_id) || owners.has(batch.shipper_id) || owners.has(batch.payer_id);
}

function batches(world: CanonicalWorldSnapshot, id: Id, owners?: ReadonlySet<Id>, includeWaterborne = true): MapBatch[] {
  return world.transport_links[id]?.in_transit
    .filter(batch => (!owners || ownsBatch(owners, batch)) && (includeWaterborne || !batch.journey?.legs.some(leg => leg.voyage_id)))
    .map(batch => ({ id: batch.batch_id, good_id: batch.good_id, qty: batch.qty, eta_tick: batch.eta_tick,
      status: owners && batch.status === "stranded" ? "unavailable" : batch.status })) ?? [];
}

export function linkGeometry(world: CanonicalWorldSnapshot, id: Id) {
  const binding = Object.hasOwn(world.overlay?.transport_link_bindings ?? {}, id) ? world.overlay!.transport_link_bindings[id] : undefined;
  const link = binding && Object.hasOwn(world.transport_links, id) ? world.transport_links[id] : undefined;
  if (!binding || !link) return;
  return { id, province_chain: binding.province_chain, railway_ids: binding.railway_ids,
    through_province_ids: binding.through_province_ids, from_zone_id: link.from_zone_id, to_zone_id: link.to_zone_id,
    ...(link.from_node_id && link.to_node_id ? { freight: { from_node_id: link.from_node_id, to_node_id: link.to_node_id,
      transit_months: link.transit_delay, water: Object.hasOwn(world.waterborne?.waterways ?? {}, id),
      facility_ids: Object.values(world.overlay?.infrastructure?.facilities ?? {}).filter(item => item.link_ids.includes(id)).map(item => item.id),
    } } : {}) };
}

function restrictedLinks(world: CanonicalWorldSnapshot, seat: SeatMap, owners: ReadonlySet<Id>, id?: Id,
  includeBatches = true, showGeometry = true): MapLink[] {
  const visible = new Map<Id, MapLink>();
  const showsShipments = includeBatches && seat.scope.allowed_query_views.includes("logistics");
  for (const info of seat.intel) {
    if (info.target.kind !== "passage") continue;
    const { link_id } = info.target;
    if (id !== undefined && id !== link_id) continue;
    const prior = visible.get(link_id);
    if (prior && (prior.as_of_turn > info.as_of_turn ||
      (prior.as_of_turn === info.as_of_turn && (prior.confidence ?? 0) >= info.confidence))) continue;
    const observed = seat.ancestors.find(item => item.snapshot.tick === info.as_of_turn);
    const link = observed?.snapshot.transport_links[link_id];
    const geometry = showGeometry && observed && linkGeometry(observed.snapshot, link_id);
    const saved = seat.ancestors[0]?.delayed?.find(row => row.entry.as_of_turn === info.as_of_turn &&
      row.entry.channel_id === info.channel_id && row.geometry?.id === link_id)?.geometry;
    const evidence = geometry || (showGeometry && saved) || (saved && { id: link_id, from_zone_id: saved.from_zone_id,
      to_zone_id: saved.to_zone_id, province_chain: [], railway_ids: [], through_province_ids: [] }) || (link && { id: link_id, from_zone_id: link.from_zone_id, to_zone_id: link.to_zone_id,
      province_chain: [], railway_ids: [], through_province_ids: [] });
    if (!evidence) continue;
    visible.set(link_id, {
      ...evidence, as_of_turn: info.as_of_turn, passable: info.value === true || info.value === "present",
      source: info.source, confidence: info.confidence, batches: showsShipments ? batches(world, link_id, owners) : [],
    });
  }
  return [...visible.values()];
}

export function projectTransportLinks(node: TimelineNode, audience: WorkbenchMap["audience"], seat?: SeatMap, id?: Id,
  includeBatches = false, showGeometry = true): MapLink[] {
  const world = node.snapshot;
  if (seat) return restrictedLinks(world, seat, new Set(seat.scope.owned_actor_ids), id, includeBatches, showGeometry);
  if (audience === "seat") return [];
  return (id === undefined ? Object.keys(world.overlay?.transport_link_bindings ?? {}) : [id]).flatMap(linkId => {
    if (audience === "spectator" && Object.hasOwn(world.waterborne?.waterways ?? {}, linkId)) return [];
    const geometry = linkGeometry(world, linkId);
    if (!geometry) return [];
    const blocker = passageBlocker(world, linkId);
    return [{ ...geometry, as_of_turn: world.tick, passable: blocker === undefined,
      ...(blocker ? { blocker } : {}), capacity: blocker ? 0 : transportLinkCapacity(world, linkId),
      batches: includeBatches ? batches(world, linkId, undefined, audience === "host") : [] }];
  });
}

export function createMapProjection(
  node: TimelineNode, audience: WorkbenchMap["audience"], seat?: SeatMap, transportLinks?: readonly MapLink[],
): WorkbenchMap {
  const world = node.snapshot;
  const owners = new Set(seat?.scope.owned_actor_ids);
  const visibleProvinces = new Set(seat?.scope.visible_province_ids?.map(String));
  const actorMarkets = new Set<Id>();
  if (seat?.scope.allowed_query_views.includes("accounts")) {
    for (const id of owners) {
      const actor = world.actors[id];
      if (!actor) continue;
      actorMarkets.add(actor.market_zone_id);
      const province = world.nodes[actor.node_id]?.province_id;
      if (province != null) visibleProvinces.add(String(province));
    }
  }

  const forces = Object.values(world.military_forces).flatMap(force => {
    if (force.province_id === null || (seat && (!seat.scope.allowed_query_views.includes("forces") || !owners.has(force.owner_org_id)))) return [];
    visibleProvinces.add(String(force.province_id));
    return [{ id: force.id, name: force.name, country_id: force.country_id, branch: force.branch,
      province_id: force.province_id, headcount: force.headcount, equipment_stock: force.equipment_stock }];
  });
  const provinces = Object.fromEntries(Object.entries(world.overlay?.province_controls ?? {})
    .filter(([id]) => !seat || visibleProvinces.has(id)));
  const regionIds = new Set(Object.values(provinces).map(province => province.stat_region_id));
  const regions = Object.fromEntries(Object.values(world.overlay?.stat_regions ?? {}).flatMap(region =>
    !seat || regionIds.has(region.id)
      ? [[region.id, { id: region.id, name: region.name, ...(region.capital && (!seat || provinces[region.capital]) && {capital:region.capital,...(!seat&&{capital_basis:region.capital_basis,aggregates:region.aggregates})}), evidence_level: region.evidence_level, source: region.source }]] : []));
  const provinceMarkets = new Set(Object.values(provinces).map(province => province.market_zone_id));
  const goods = new Set<Id>();
  const markets = Object.fromEntries(Object.values(world.market_zones).flatMap(zone => {
    if (seat && !provinceMarkets.has(zone.id) && !actorMarkets.has(zone.id)) return [];
    const canSeePrices = !seat || actorMarkets.has(zone.id);
    if (canSeePrices) for (const id of Object.keys(zone.prices)) goods.add(id);
    return [[zone.id, { id: zone.id, name: zone.name, currency: zone.currency, country_id: zone.country_id, ...(canSeePrices ? {
      prices: zone.prices, ...(world.monetary ? (world.monetary.rates[zone.currency] ? { exchange_rate: world.monetary.rates[zone.currency]!.rate } : {}) : { exchange_rate: zone.exchange_rate }),
    } : {}) }]];
  }));

  const links = transportLinks ?? projectTransportLinks(node, audience, seat, undefined, true);
  for (const link of links) for (const batch of link.batches) goods.add(batch.good_id);
  const rivers = world.overlay?.infrastructure?.rivers;
  const visibleRivers = rivers && Object.fromEntries(Object.entries(rivers).filter(([, river]) =>
    !seat || river.province_ids.every(id => visibleProvinces.has(String(id)))));
  return {
    ...(world.monetary && !seat ? { monetary: currenciesAt(world)! } : {}),
    audience, sim_date: node.sim_date, as_of_turn: world.tick, substrate_id: world.overlay?.substrate_id ?? null,
    provinces, regions, markets, forces, links,
    ...(audience==="host" && world.chronology && {relations:world.chronology.relations}),
    ...(visibleRivers ? { rivers: visibleRivers } : {}),
    goods: Object.fromEntries([...goods].sort().map(id => [id, world.commodities[id]?.name ?? id])),
  };
}

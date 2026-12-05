import { passageBlocker, type CanonicalWorldSnapshot, type Id } from "@worldsim/core";
import { currenciesAt } from "./currency-view.js";
import type { IntelEntry, MapBatch, MapLink, TimelineNode, VisibilityScope, WorkbenchMap } from "./contracts.js";

type SeatMap = { readonly scope: VisibilityScope; readonly intel: readonly IntelEntry[]; readonly ancestors: readonly TimelineNode[] };

function ownsBatch(owners: ReadonlySet<Id>, batch: CanonicalWorldSnapshot["transport_links"][Id]["in_transit"][number]): boolean {
  return owners.has(batch.owner_id) || owners.has(batch.consignee_id) || owners.has(batch.shipper_id) || owners.has(batch.payer_id);
}

function batches(world: CanonicalWorldSnapshot, id: Id, owners?: ReadonlySet<Id>): MapBatch[] {
  return world.transport_links[id]?.in_transit
    .filter(batch => !owners || ownsBatch(owners, batch))
    .map(batch => ({ id: batch.batch_id, good_id: batch.good_id, qty: batch.qty, eta_tick: batch.eta_tick,
      status: owners && batch.status === "stranded" ? "unavailable" : batch.status })) ?? [];
}

function linkGeometry(world: CanonicalWorldSnapshot, id: Id) {
  const binding = Object.hasOwn(world.overlay?.transport_link_bindings ?? {}, id) ? world.overlay!.transport_link_bindings[id] : undefined;
  const link = binding && Object.hasOwn(world.transport_links, id) ? world.transport_links[id] : undefined;
  if (!binding || !link) return;
  return { id, province_chain: binding.province_chain, railway_ids: binding.railway_ids,
    through_province_ids: binding.through_province_ids, from_zone_id: link.from_zone_id, to_zone_id: link.to_zone_id };
}

function restrictedLinks(world: CanonicalWorldSnapshot, seat: SeatMap, owners: ReadonlySet<Id>): MapLink[] {
  const visible = new Map<Id, MapLink>();
  const showsShipments = seat.scope.allowed_query_views.includes("logistics");
  for (const info of seat.intel) {
    if (info.target.kind !== "passage") continue;
    const { link_id } = info.target;
    const prior = visible.get(link_id);
    if (prior && (prior.as_of_turn > info.as_of_turn ||
      (prior.as_of_turn === info.as_of_turn && (prior.confidence ?? 0) >= info.confidence))) continue;
    const observed = seat.ancestors.find(item => item.snapshot.tick === info.as_of_turn);
    const geometry = observed && linkGeometry(observed.snapshot, link_id);
    if (!geometry) continue;
    visible.set(link_id, {
      ...geometry, as_of_turn: info.as_of_turn, passable: info.value === true || info.value === "present",
      source: info.source, confidence: info.confidence, batches: showsShipments ? batches(world, link_id, owners) : [],
    });
  }
  return [...visible.values()];
}

export function createMapProjection(
  node: TimelineNode, audience: WorkbenchMap["audience"], seat?: SeatMap,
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
      ? [[region.id, { id: region.id, name: region.name, evidence_level: region.evidence_level, source: region.source }]] : []));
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

  const links = seat ? restrictedLinks(world, seat, owners) : Object.keys(world.overlay?.transport_link_bindings ?? {}).flatMap(id => {
    const geometry = linkGeometry(world, id);
    if (!geometry) return [];
    const blocker = passageBlocker(world, id);
    return [{ ...geometry, as_of_turn: world.tick, passable: blocker === undefined,
      ...(blocker ? { blocker } : {}), capacity: blocker ? 0 : world.transport_links[id]!.phys_capacity, batches: batches(world, id) }];
  });
  for (const link of links) for (const batch of link.batches) goods.add(batch.good_id);
  return {
    ...(world.monetary && !seat ? { monetary: currenciesAt(world)! } : {}),
    audience, sim_date: node.sim_date, as_of_turn: world.tick, substrate_id: world.overlay?.substrate_id ?? null,
    provinces, regions, markets, forces, links,
    goods: Object.fromEntries([...goods].sort().map(id => [id, world.commodities[id]?.name ?? id])),
  };
}

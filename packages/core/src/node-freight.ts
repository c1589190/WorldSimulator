import type { Actor, Id, TransitBatch, TransportLink } from "./domain.js";
import { facilityCapacity, transportLinkCapacity } from "./infrastructure.js";
import { hasFreightPassage } from "./logistics.js";
import { linkFees } from "./monetary.js";
import { compareIds, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { lookup, orderedValues, QUANTITY_EPSILON } from "./state.js";
import { firstFreightDay, freightDayMonth, freightLinkForLeg, ratedVoyageLoad, voyageOffer, voyageTimes } from "./waterborne.js";

export interface FreightNetwork {
  schema_version: 1;
  markets: Record<Id, Id[]>;
  max_months: number;
  max_legs: number;
  max_search_states: number;
}

export interface FreightLeg {
  readonly link_id: Id;
  readonly from_node_id: Id;
  readonly to_node_id: Id;
  readonly departure_month: number;
  readonly arrival_month: number;
  readonly departure_day?: number;
  readonly arrival_day?: number;
  readonly voyage_id?: Id;
  readonly unit_freight?: number;
}

export function handlingWindows(world: CanonicalWorldSnapshot, leg: FreightLeg) {
  const link = lookup(world.transport_links, leg.link_id);
  if (!link) return [];
  return [
    ...(link.load_facility_id ? [{ facility_id: link.load_facility_id, month: leg.departure_month }] : []),
    ...(link.unload_facility_id ? [{ facility_id: link.unload_facility_id, month: leg.arrival_month }] : []),
  ];
}

export function remainingHandlingLoad(world: CanonicalWorldSnapshot, legs: readonly FreightLeg[],
  available?: (facilityId: Id, month: number) => number): number {
  const counts = new Map<string, number>();
  let load = Infinity;
  for (const leg of legs) for (const { facility_id, month } of handlingWindows(world, leg)) {
    const key = JSON.stringify([facility_id, month]);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    const facility = lookup(world.overlay?.infrastructure?.facilities ?? {}, facility_id);
    const ceiling = facility ? facilityCapacity(facility, month) ?? 0 : 0;
    load = Math.min(load, ceiling / count, (available?.(facility_id, month) ?? Infinity) / count);
  }
  return load;
}

export interface FreightJourney {
  origin_node_id: Id;
  destination_node_id: Id;
  current_holding_location: { kind: "link" | "node"; id: Id };
  legs: FreightLeg[];
  next_leg: number;
  awaiting_instruction?: true;
  charges: FreightCharge[];
}

export interface FreightCharge {
  leg_index: number;
  escrow_id: Id;
  recipient_id: Id;
  category: "freight" | "tariff" | "market_trade" | "procurement";
}

export interface FreightReservation {
  id: Id;
  booked_month: number;
  batch: TransitBatch & { journey: FreightJourney };
  source_bucket: "inventory" | "isolated_reserves" | "trading_inventory";
  source_basis: number;
  mandate_id: Id | null;
}

export interface NodeFreightRequest {
  readonly origin_node_id: Id;
  readonly destination_node_id: Id;
  readonly earliest_month: number;
  readonly latest_month: number;
  readonly minimum_load?: number;
  readonly depart_immediately?: boolean;
  readonly earliest_day?: number;
  readonly latest_day?: number;
  readonly unit_load?: number;
  readonly capacity_basis?: "rated";
  readonly passage_at_month?: (link: Readonly<TransportLink>, month: number) => boolean;
}

export interface NodeFreightRoute {
  readonly legs: readonly FreightLeg[];
  readonly arrival_month: number;
  readonly cost: number;
  readonly load_capacity: number;
}

export type NodeFreightResult =
  | { readonly reachable: true; readonly route: NodeFreightRoute }
  | { readonly reachable: false; readonly reason: "network_unavailable" | "unregistered_location" | "no_connected_route" | "search_limit" };

type NodeView = CanonicalWorldSnapshot["nodes"][Id];

export function freightLocation(world: CanonicalWorldSnapshot, id: Id): NodeView | undefined {
  const node = lookup(world.nodes, id);
  if (!node) return;
  if (node.freight_location?.kind === "province" && node.province_id !== null &&
    Number.isSafeInteger(node.province_id) && node.province_id >= 0 &&
    lookup(world.overlay?.province_controls ?? {}, String(node.province_id))) return node;
  if (node.freight_location?.kind === "external_port" && node.province_id === null && node.freight_location.source.trim()) return node;
}

export function usesNodeFreight(world: CanonicalWorldSnapshot, goodId: Id, origin: Id, destination: Id): boolean {
  const markets = world.freight_network?.markets;
  return markets !== undefined && Boolean(lookup(markets, origin)?.includes(goodId) || lookup(markets, destination)?.includes(goodId));
}

export function validateFreightNetwork(world: CanonicalWorldSnapshot): void {
  const settings = world.freight_network;
  if (settings && (settings.schema_version !== 1 || ![settings.max_months, settings.max_legs, settings.max_search_states]
    .every(value => Number.isSafeInteger(value) && value > 0))) throw new Error("实体货运网络或搜索参数无效");
  for (const [zone, goods] of Object.entries(settings?.markets ?? {})) {
    if (!lookup(world.market_zones, zone) || !goods.length || new Set(goods).size !== goods.length ||
      goods.some(good => lookup(world.commodities, good)?.kind !== "flow")) {
      throw new Error(`实体货运市场区或商品无效 ${zone}`);
    }
  }
  for (const node of orderedValues(world.nodes)) {
    if (node.freight_location && (!freightLocation(world, node.id) || !lookup(world.market_zones, node.market_zone_id))) {
      throw new Error(`实体货运节点缺有效省份或外部口岸资料 ${node.id}`);
    }
  }
  for (const link of orderedValues(world.transport_links)) {
    if (link.from_node_id === undefined && link.to_node_id === undefined) continue;
    if (!settings || !link.from_node_id || !link.to_node_id || link.from_node_id === link.to_node_id) {
      throw new Error(`实体货运通道须登记两个不同经济节点 ${link.id}`);
    }
    const from = freightLocation(world, link.from_node_id);
    const to = freightLocation(world, link.to_node_id);
    if (!from || !to) throw new Error(`实体货运通道引用无效地点 ${link.id}`);
    const binding = lookup(world.overlay?.transport_link_bindings ?? {}, link.id);
    if ((from.province_id !== null || to.province_id !== null) && (!binding ||
      (from.province_id !== null && from.province_id !== binding.province_chain[0]) ||
      (to.province_id !== null && to.province_id !== binding.province_chain.at(-1)))) {
      throw new Error(`实体货运通道与省份端点不符 ${link.id}`);
    }
    for (const [facilityId, node] of [[link.load_facility_id, from], [link.unload_facility_id, to]] as const) {
      if (!facilityId) continue;
      const facility = lookup(world.overlay?.infrastructure?.facilities ?? {}, facilityId);
      if (!facility || !facility.link_ids.includes(link.id) || !["port", "hub"].includes(facility.kind) ||
        node.province_id === null || !facility.province_ids.includes(node.province_id)) {
        throw new Error(`装卸设施须绑定通道及实际作业省份 ${link.id}/${facilityId}`);
      }
    }
  }
}

type NodeLink = TransportLink & { readonly from_node_id: Id; readonly to_node_id: Id };
type State = { readonly node: Id; readonly route: NodeFreightRoute; readonly key: string; readonly visited: ReadonlySet<Id> };

function compareStates(left: State, right: State): number {
  return left.route.cost - right.route.cost || left.route.arrival_month - right.route.arrival_month ||
    (left.route.legs.at(-1)?.arrival_day ?? 0) - (right.route.legs.at(-1)?.arrival_day ?? 0) ||
    left.route.legs.length - right.route.legs.length || compareIds(left.key, right.key);
}

/** 在显式物流节点间找有确定交期的路线。余量由调用方按月提供，试算保持纯读。 */
export function findNodeFreightRoute(
  world: WorldState, request: NodeFreightRequest, payer?: Actor,
  remaining?: (linkId: Id, departureMonth: number) => number,
  handling?: (facilityId: Id, month: number) => number,
): NodeFreightResult {
  const settings = world.freight_network;
  if (!settings) return { reachable: false, reason: "network_unavailable" };
  const origin = freightLocation(world, request.origin_node_id);
  const target = freightLocation(world, request.destination_node_id);
  if (!origin || !target) return { reachable: false, reason: "unregistered_location" };
  const minLoad = request.minimum_load ?? 0;
  const start = request.earliest_month;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(request.latest_month) ||
    request.latest_month < start || !Number.isFinite(minLoad) || minLoad < 0) throw new RangeError("实体货运窗口或负载下限无效");
  const last = Math.min(request.latest_month, start + settings.max_months);
  const epoch = world.waterborne?.epoch_day;
  const byLink = new Map<Id, NonNullable<WorldState["waterborne"]>["voyages"][Id][]>();
  for (const voyage of orderedValues(world.waterborne?.voyages ?? {})) {
    if (voyage.stage !== "candidate" && voyage.stage !== "committed") continue;
    const group = byLink.get(voyage.link_id) ?? [];
    group.push(voyage);
    byLink.set(voyage.link_id, group);
  }
  const outgoing = new Map<Id, NodeLink[]>();
  for (const link of orderedValues(world.transport_links)) {
    if (link.from_node_id === undefined || link.to_node_id === undefined ||
      !freightLocation(world, link.from_node_id) || !freightLocation(world, link.to_node_id) ||
      (!request.passage_at_month && !hasFreightPassage(world, link))) continue;
    const group = outgoing.get(link.from_node_id) ?? [];
    group.push({ ...link, from_node_id: link.from_node_id, to_node_id: link.to_node_id });
    outgoing.set(link.from_node_id, group);
  }
  const root: State = { node: origin.id, route: {
    legs: [], arrival_month: start, cost: 0, load_capacity: Infinity,
  }, key: "", visited: new Set([origin.id]) };
  const frontier: State[] = [root];
  let examined = 1;
  while (frontier.length) {
    frontier.sort(compareStates);
    const state = frontier.shift()!;
    if (state.node === target.id) {
      if (request.latest_day === undefined || (state.route.legs.at(-1)?.arrival_day ?? -Infinity) <= request.latest_day) {
        return { reachable: true, route: state.route };
      }
      continue;
    }
    if (state.route.legs.length >= settings.max_legs) continue;
    for (const link of outgoing.get(state.node) ?? []) {
      if (state.visited.has(link.to_node_id)) continue;
      const startDay = epoch === undefined ? undefined : Math.max(firstFreightDay(epoch, state.route.arrival_month),
        state.route.legs.at(-1)?.arrival_day ?? -Infinity);
      const candidates: { leg: FreightLeg; load: number }[] = [];
      if (epoch !== undefined && lookup(world.waterborne!.waterways, link.id)) {
        const planned = state.route.legs.flatMap(leg => leg.voyage_id ? [world.waterborne!.voyages[leg.voyage_id]!] : []);
        for (const voyage of byLink.get(link.id) ?? []) {
          if (voyage.departure_day < Math.max(startDay!, request.earliest_day ?? -Infinity)) continue;
          const depart = freightDayMonth(epoch, voyage.departure_day);
          const arrivalDay = voyageTimes(world, voyage).arrival;
          const arrival = freightDayMonth(epoch, arrivalDay);
          if (arrival > last || (request.depart_immediately && !state.route.legs.length && depart !== start)) continue;
          if (++examined > settings.max_search_states) return { reachable: false, reason: "search_limit" };
          const offer = request.capacity_basis === "rated" ? { load: ratedVoyageLoad(world, voyage), rate: 0 } : voyageOffer(world, voyage, planned);
          if (!offer || offer.load <= QUANTITY_EPSILON) continue;
          candidates.push({ load: offer.load, leg: { link_id: link.id, from_node_id: link.from_node_id, to_node_id: link.to_node_id,
            departure_month: depart, arrival_month: arrival, departure_day: voyage.departure_day, arrival_day: arrivalDay,
            voyage_id: voyage.id, unit_freight: offer.rate } });
        }
      } else for (let depart = state.route.arrival_month; depart <= last - link.transit_delay; depart++) {
        if (request.depart_immediately && !state.route.legs.length && depart !== start) break;
        if (++examined > settings.max_search_states) return { reachable: false, reason: "search_limit" };
        const arrival = depart + link.transit_delay;
        const day = epoch === undefined ? undefined : Math.max(firstFreightDay(epoch, depart), startDay!);
        candidates.push({ load: Infinity, leg: { link_id: link.id, from_node_id: link.from_node_id, to_node_id: link.to_node_id,
          departure_month: depart, arrival_month: arrival, ...(day === undefined ? {} : {
            departure_day: day, arrival_day: depart === arrival ? day : firstFreightDay(epoch!, arrival),
          }) } });
      }
      for (const { leg, load } of candidates) {
        if (request.passage_at_month && (!request.passage_at_month(link, leg.departure_month) ||
          !request.passage_at_month(link, leg.arrival_month))) continue;
        const pricedLink = freightLinkForLeg(world, leg, request.unit_load);
        const fee = request.capacity_basis === "rated" ? 0 : world.monetary ? linkFees(world, pricedLink, payer) :
          (payer?.id === link.carrier_org_id ? 0 : pricedLink.unit_freight_cost) + (payer?.id === link.customs_org_id ? 0 : link.unit_tariff);
        if (!Number.isFinite(fee) || fee < 0) continue;
        const legs = [...state.route.legs, leg];
        const capacity = Math.min(state.route.load_capacity, load, transportLinkCapacity(world, link.id, leg.departure_month),
          remaining?.(link.id, leg.departure_month) ?? Infinity, remainingHandlingLoad(world, legs, handling));
        if (capacity <= QUANTITY_EPSILON || capacity + QUANTITY_EPSILON < minLoad) continue;
        frontier.push({ node: link.to_node_id, route: { legs, arrival_month: leg.arrival_month, cost: state.route.cost + fee, load_capacity: capacity },
          key: JSON.stringify(legs.map(leg => [leg.link_id, leg.departure_day ?? leg.departure_month, leg.voyage_id ?? null])),
          visited: new Set([...state.visited, link.to_node_id]) });
      }
    }
  }
  return { reachable: false, reason: "no_connected_route" };
}

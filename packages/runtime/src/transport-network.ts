import {
  activeFacilityRevision, activeTransportCommitments, copyWorld, facilityCapacity, findNodeFreightRoute, freightDayMonth, freightLocation,
  infrastructureMonth, inventoryAtNode, hasFreightPassage, passageBlocker, readWaterborneOffers, transportLinkCapacity,
  type Id, type LogisticsResult, type CanonicalWorldSnapshot,
} from "@worldsim/core";
import type { BriefingPacket, DisclosedSupplyStock, MapLink, TimelineNode, TransportDispatchGrant, VisibilityScope, WorkbenchMap } from "./contracts.js";
import type { TransportRow } from "./transport-view.js";
import { disclosedSupplyPaths } from "./supply-observations.js";
import { RuntimeError } from "./visibility.js";

type World = CanonicalWorldSnapshot;
type EconomicNode = World["nodes"][Id];
type Direction = "connection" | "local" | "incoming" | "outgoing" | "transit";

export interface TransportMapQuery {
  readonly branch: Id;
  readonly node_hash?: string | undefined;
  readonly market_id?: Id | undefined;
}

export interface TransportMapEdge {
  readonly id: Id;
  readonly from: Id;
  readonly to: Id;
  readonly mode: TransportRow["mode"];
  readonly direction: Direction;
  readonly passable: boolean | null;
  readonly observed_at?: number;
  readonly evidence: "registered" | "schematic" | "text";
  readonly province_ids: readonly number[];
  readonly traffic?: number;
}

export interface TransportMapView {
  readonly node_hash: string;
  readonly sim_date: string;
  readonly market_id: Id | null;
  readonly markets: readonly { id: Id; name: string; anchor: number | null }[];
  readonly edges: readonly TransportMapEdge[];
  readonly facilities: readonly { id: Id; name: string; province_ids: readonly number[]; kind: string; evidence: string }[];
}

interface Access {
  readonly role: WorkbenchMap["audience"];
  readonly geography: boolean;
  readonly links: readonly MapLink[];
  readonly scope?: VisibilityScope | undefined;
  readonly packet?: BriefingPacket | undefined;
  readonly map?: WorkbenchMap | undefined;
  readonly monthsPerTurn?: number | undefined;
}

function ownsBooking(world: World, linkId: Id, owners: ReadonlySet<Id>) {
  const relevant = (batch: World["transport_links"][Id]["in_transit"][number]) =>
    [batch.owner_id, batch.consignee_id, batch.payer_id, batch.shipper_id].some(id => owners.has(id)) &&
    Boolean(batch.journey?.legs.some(leg => leg.link_id === linkId && leg.voyage_id));
  return Object.values(world.transport_links).some(link => link.in_transit.some(relevant)) ||
    Object.values(world.freight_reservations ?? {}).some(({ batch }) => relevant(batch));
}

function observedWaterway(world: World, linkId: Id, access: Access, forecast = false) {
  const water = world.waterborne?.waterways[linkId];
  if (!water || !Object.hasOwn(world.waterborne!.waterways, linkId)) return;
  const voyages = Object.values(world.waterborne!.voyages).filter(row => row.link_id === linkId);
  const publicService = voyages.some(row => row.public_service);
  const publishedSailing = voyages.some(row => row.public_service && (row.stage === "candidate" || row.stage === "committed"));
  if (access.role === "host") {
    const accepted = forecast && hasFreightPassage(world, world.transport_links[linkId]!)
      ? readWaterborneOffers(world, new Set(voyages.map(row => row.id))).size > 0 : false;
    return { water, available: publishedSailing || accepted };
  }
  const owners = new Set(access.scope?.owned_actor_ids);
  const ownsVoyage = voyages.some(row => {
    const ship = world.waterborne!.vessels[row.vessel_id];
    const fund = ship && world.funds[ship.fund_id];
    return fund && (owners.has(fund.owner_id) || owners.has(fund.operator_id));
  });
  if (publicService || ownsVoyage || (owners.size && ownsBooking(world, linkId, owners))) return { water, available: publishedSailing };
}

function corridorMode(world: World, linkId: Id, role: Access["role"], observed: MapLink | undefined,
  water: ReturnType<typeof observedWaterway>): TransportRow["mode"] {
  return water?.water.waters ?? (observed?.railway_ids.length ? "rail" :
    role === "host" && world.transport_links[linkId]?.from_node_id ? "land" : "unknown");
}

export function estimateCorridor(node: TimelineNode, id: Id, access: Access) {
  const world = node.snapshot;
  const link = Object.hasOwn(world.transport_links, id) ? world.transport_links[id] : undefined;
  const observed = access.links[0];
  const water = link && observedWaterway(world, id, access, true);
  if (!link || (access.role !== "host" && !observed && !water)) throw new RuntimeError("ERR_SCOPE");
  const passage = observed?.passable ?? (access.role === "host" ? passageBlocker(world, id) === undefined : null);
  return { node_hash: node.node_hash, sim_date: node.sim_date, corridor_id: id,
    mode: corridorMode(world, id, access.role, observed, water),
    estimate: water?.available ? "published_schedule" : passage === true ? "observed_passage" :
      passage === false ? "observed_closure" : "insufficient_evidence",
    ...(observed?.as_of_turn === undefined ? {} : { observed_at: observed.as_of_turn }) };
}

export function transportNetwork(node: TimelineNode, query: TransportMapQuery, access: Access): TransportMapView {
  const world = node.snapshot;
  const admin = access.role === "host";
  const links = new Map(access.links.map(row => [row.id, row]));
  const provinceControls = admin ? world.overlay?.province_controls : access.map?.provinces;
  const anchors = new Map<Id, number>();
  const mappedZones = new Map<number, Id>();
  if (access.geography) for (const [key, province] of Object.entries(provinceControls ?? {})) {
    const id = Number(key);
    const previous = anchors.get(province.market_zone_id);
    if (previous === undefined || id < previous) anchors.set(province.market_zone_id, id);
    mappedZones.set(id, province.market_zone_id);
  }
  const ids = admin ? Object.keys(world.transport_links) : [...new Set([
    ...links.keys(), ...Object.keys(world.waterborne?.waterways ?? {}),
  ])];
  const edges: TransportMapEdge[] = [];
  const markets = new Set<Id>(admin ? Object.keys(world.market_zones) : Object.keys(access.map?.markets ?? {}));
  for (const id of ids.sort()) {
    const link = world.transport_links[id];
    const observed = links.get(id);
    const water = observedWaterway(world, id, access);
    if (!link || (!admin && !observed && !water)) continue;
    const from = observed?.from_zone_id ?? link.from_zone_id, to = observed?.to_zone_id ?? link.to_zone_id;
    markets.add(from);
    markets.add(to);
    const binding = access.geography && (observed ?? (water ? world.overlay?.transport_link_bindings[id] : undefined));
    const chain = binding ? binding.province_chain : [];
    const focused = query.market_id;
    let direction: Direction = from === to ? "local" : "connection";
    if (focused) {
      if (from === focused && to === focused) direction = "local";
      else if (from === focused) direction = "outgoing";
      else if (to === focused) direction = "incoming";
      else if (binding && [...chain, ...binding.through_province_ids].some(p => mappedZones.get(p) === focused)) direction = "transit";
      else continue;
    }
    const indirect = [anchors.get(from), anchors.get(to)].filter((p): p is number => p !== undefined);
    const province_ids = chain.length > 1 ? chain : indirect;
    const traffic = focused ? (admin ? link.in_transit.length : observed?.batches.length) : undefined;
    edges.push({ id, from, to, direction, province_ids, mode: corridorMode(world, id, access.role, observed, water),
      evidence: chain.length > 1 ? "registered" : indirect.length === 2 && from !== to ? "schematic" : "text",
      passable: observed?.passable ?? (admin ? passageBlocker(world, id) === undefined : null),
      ...(observed ? { observed_at: observed.as_of_turn } : {}), ...(traffic ? { traffic } : {}) });
  }
  if (query.market_id && !markets.has(query.market_id)) throw new RuntimeError("ERR_SCOPE");
  const facilities = query.market_id && access.geography ? Object.values(world.overlay?.infrastructure?.facilities ?? {}).flatMap(item => {
    const provinces = item.province_ids.filter(id => mappedZones.get(id) === query.market_id);
    if (!provinces.length || (!admin && provinces.length !== item.province_ids.length)) return [];
    const month = infrastructureMonth(world);
    const revision = activeFacilityRevision(item, month);
    return [{ id: item.id, name: item.name, province_ids: provinces, kind: item.kind, evidence: revision?.evidence ?? "location_only" }];
  }) : [];
  return { node_hash: node.node_hash, sim_date: node.sim_date, market_id: query.market_id ?? null, edges, facilities,
    markets: [...markets].sort().map(id => ({ id, name: world.market_zones[id]?.name ?? id, anchor: anchors.get(id) ?? null })) };
}

export interface SupplyMapQuery {
  readonly branch: Id;
  readonly node_hash?: string | undefined;
  readonly country_id?: Id | undefined;
  readonly district_id?: Id | undefined;
  readonly good_id?: Id | undefined;
  readonly month?: number | undefined;
  readonly settled_month?: number | undefined;
}
interface Totals {
  demand: number;
  consumed: number;
  shortage: number;
  received: number;
}
interface Coverage {
  readonly province_id: number;
  readonly state: "covered" | "limited" | "disconnected" | "unknown";
  readonly detail: "local_stock" | "network" | "no_stock" | "no_route" | "insufficient_evidence";
  readonly max_quantity?: number;
  readonly source_node_id?: Id;
  readonly path?: readonly Id[];
  readonly demand?: number;
  readonly demand_state?: "registered" | "none" | "unknown";
}
export interface SupplyMapView {
  readonly node_hash: string;
  readonly sim_date: string;
  readonly month: number;
  readonly settled_month: number;
  readonly country_id: Id | null;
  readonly good_id: Id | null;
  readonly countries: readonly { id: Id; name: string }[];
  readonly goods: readonly { id: Id; name: string }[];
  readonly districts: readonly Id[];
  readonly coverage: readonly Coverage[];
  readonly settlement: {
    readonly recorded: boolean;
    readonly totals: Totals;
    readonly unknown_province: Totals;
    readonly unknown_country: Totals;
    readonly provinces: readonly ({ province_id: number } & Totals)[];
  };
  readonly dispatch: readonly { resource: string; resource_id: Id; month: number; day?: number; remaining: number | null }[];
}

const zero = (): Totals => ({ demand: 0, consumed: 0, shortage: 0, received: 0 });
const epsilon = 1e-7;

function poolKey(resource: string, id: Id, month: number) { return JSON.stringify([resource, id, month]); }

export function projectSupplyMap(node: TimelineNode, query: SupplyMapQuery, access: Access, logistics?: LogisticsResult,
  previous?: World): SupplyMapView {
  const world = node.snapshot;
  const admin = access.role === "host";
  const owners = new Set(access.scope?.owned_actor_ids);
  const map = access.map;
  const provinces = access.geography ? admin ? world.overlay?.province_controls : map?.provinces : undefined;
  const visible = (province: number) => Object.hasOwn(provinces ?? {}, province);
  const countries = new Map<Id, string>();
  for (const market of Object.values(admin ? world.market_zones : map?.markets ?? {})) {
    if (market.country_id) countries.set(market.country_id, market.country_id);
  }
  const forces = Object.values(world.military_forces).filter(force => admin ||
    (access.scope?.allowed_query_views.includes("forces") && owners.has(force.owner_org_id) &&
      access.packet?.views.forces?.some(row => row.id === force.id)));
  for (const force of forces) countries.set(force.country_id, force.country_id);
  const forceIds = new Set(forces.map(force => force.id));
  type ReportPlacement = { force_id: Id; country_id?: Id; owner_org_id?: Id; district_id?: Id };
  function attribution(row: ReportPlacement) {
    const current = world.military_forces[row.force_id], prior = previous?.military_forces[row.force_id];
    const verified = row.country_id ?? (current?.country_id === prior?.country_id ? prior?.country_id : undefined);
    const knownDistrict = row.district_id ?? (current?.supply_district_id === prior?.supply_district_id ? prior?.supply_district_id : undefined);
    const authorized = admin || (forceIds.has(row.force_id) &&
      (row.owner_org_id ? owners.has(row.owner_org_id) : prior ? owners.has(prior.owner_org_id) : true));
    return { verified, knownDistrict, authorized, current: current?.country_id, prior: prior?.country_id };
  }
  const closed = infrastructureMonth(world);
  const month = query.month ?? closed + 1;
  const settled_month = query.settled_month ?? closed;
  const monthsPerTurn = access.monthsPerTurn ?? 3;
  const tickAt = (window: number) => world.tick + Math.ceil((window - closed) / monthsPerTurn);
  const targetTick = tickAt(month);
  const selectableHorizon = admin ? world.freight_network?.max_months ?? 0 : monthsPerTurn - 1;
  if (month <= closed || month > closed + 1 + selectableHorizon || settled_month > closed) throw new RuntimeError("ERR_INVALID_INPUT");
  const periodRows = (logistics?.unit_supply ?? []).filter(row => row.month === settled_month);
  for (const row of periodRows) {
    const place = attribution(row);
    if (place.authorized && place.verified) countries.set(place.verified, place.verified);
  }
  const country_id = query.country_id ?? null;
  if (country_id && !countries.has(country_id)) throw new RuntimeError("ERR_SCOPE");
  const countryForces = forces.filter(force => force.country_id === country_id);
  const districts = [...new Set([
    ...countryForces.flatMap(force => force.supply_district_id ? [force.supply_district_id] : []),
    ...periodRows.flatMap(row => {
      const place = attribution(row);
      return place.authorized && place.verified === country_id && place.knownDistrict ? [place.knownDistrict] : [];
    }),
  ])].sort();
  if (query.district_id && !districts.includes(query.district_id)) throw new RuntimeError("ERR_SCOPE");
  const selected = countryForces.filter(force => !query.district_id || force.supply_district_id === query.district_id);
  function placement(row: ReportPlacement) {
    const { authorized, current, prior, verified, knownDistrict } = attribution(row);
    if (!authorized || !country_id || (query.district_id && query.district_id !== knownDistrict)) return;
    if (verified === country_id) return "verified";
    if (!verified && (current === country_id || prior === country_id)) return "unattributed";
  }
  const registeredGoods = [...new Set([
    ...selected.flatMap(force => Object.keys(force.supply_requirements ?? {})),
    ...periodRows.filter(placement).map(row => row.good_id),
  ])].sort();
  const goods = country_id && admin ? [...new Set([...registeredGoods,
    ...Object.values(world.commodities).filter(good => good.kind === "flow").map(good => good.id)])].sort() : registeredGoods;
  const good_id = query.good_id ?? registeredGoods[0] ?? null;
  if (good_id && !goods.includes(good_id)) throw new RuntimeError("ERR_SCOPE");
  const totals = zero(), unknown = zero(), unattributed = zero();
  const actual = new Map<number, Totals>();
  function bucket(province: number | null | undefined) {
    if (province == null || !visible(province)) return unknown;
    const row = actual.get(province) ?? zero();
    actual.set(province, row);
    return row;
  }
  const receiptMonth = (receipt: NonNullable<LogisticsResult["supply_receipts"]>[number]) =>
    receipt.month ?? (previous && infrastructureMonth(previous) === closed - 1 ? closed : undefined);
  const placedReceipts = new Set((logistics?.supply_receipts ?? []).filter(row => receiptMonth(row) === settled_month && placement(row) === "verified")
    .map(row => JSON.stringify([row.force_id, row.good_id])));
  let recorded = false;
  for (const row of periodRows) {
    if (row.good_id !== good_id) continue;
    const place = placement(row);
    if (!place) continue;
    recorded = true;
    if (place === "unattributed") {
      for (const key of ["demand", "consumed", "shortage", "received"] as const) unattributed[key] += row[key];
      continue;
    }
    const provincial = bucket(row.province_id);
    for (const key of ["demand", "consumed", "shortage"] as const) {
      totals[key] += row[key];
      provincial[key] += row[key];
    }
    if (placedReceipts.has(JSON.stringify([row.force_id, row.good_id]))) continue;
    totals.received += row.received;
    unknown.received += row.received;
  }
  for (const row of logistics?.supply_receipts ?? []) {
    if (receiptMonth(row) !== settled_month || row.good_id !== good_id || placement(row) !== "verified") continue;
    recorded = true;
    totals.received += row.qty;
    bucket(row.province_id === undefined ? world.nodes[row.node_id]?.province_id : row.province_id).received += row.qty;
  }

  const dispatchGrants = access.scope?.transport_dispatch ?? [];
  const permits = (resource: TransportDispatchGrant["resource"], id: Id, time: number) => admin ||
    dispatchGrants.some(row => row.resource === resource && row.resource_id === id &&
      row.from_month <= time && time <= row.through_month);
  const reserved = admin || dispatchGrants.length ? activeTransportCommitments(world, closed).reserved : [];
  const dispatch = new Map<string, SupplyMapView["dispatch"][number]>();
  for (const row of reserved) {
    if (row.month !== month || !permits(row.resource, row.resource_id, row.month)) continue;
    const key = JSON.stringify([poolKey(row.resource, row.resource_id, row.month), row.resource === "berth" ? row.day ?? null : null]);
    const effective = row.resource === "corridor" ? transportLinkCapacity(world, row.resource_id, month) : row.effective;
    const remaining = dispatch.get(key)?.remaining ?? effective;
    dispatch.set(key, { resource: row.resource, resource_id: row.resource_id, month: row.month,
      ...(row.day === undefined ? {} : { day: row.day }), remaining: remaining === null ? null : Math.max(0, remaining - row.amount) });
  }
  for (const grant of dispatchGrants) {
    if (month < grant.from_month || month > grant.through_month || grant.resource === "berth") continue;
    const id = grant.resource_id;
    const key = JSON.stringify([poolKey(grant.resource, id, month), null]);
    if (dispatch.has(key)) continue;
    const facility = world.overlay?.infrastructure?.facilities?.[id];
    const voyage = world.waterborne?.voyages[id];
    const vessel = voyage && world.waterborne?.vessels[voyage.vessel_id];
    const max = vessel && world.funds[vessel.fund_id]?.capacity;
    const remaining = grant.resource === "corridor" && Object.hasOwn(world.transport_links, id) ? transportLinkCapacity(world, id, month) :
      grant.resource === "facility" && facility ? facilityCapacity(facility, month) :
      grant.resource === "voyage" && voyage?.stage === "committed" && max !== undefined &&
        freightDayMonth(world.waterborne!.epoch_day, voyage.departure_day) === month ?
        Math.min(max, transportLinkCapacity(world, voyage.link_id, month)) : null;
    dispatch.set(key, { resource: grant.resource, resource_id: id, month, remaining });
  }
  const coverage: Coverage[] = [];
  if (country_id) {
    const nodes = new Map<number, EconomicNode[]>();
    const forceProvinces = new Set(selected.flatMap(force => force.province_id == null ? [] : [force.province_id]));
    const publishedStocks = access.scope?.allowed_query_views.includes("accounts") ?
      (access.packet?.views.accounts ?? []).flatMap(entry => owners.has(entry.id) && world.actors[entry.id]?.country_id === country_id
        ? (entry.value as { supply_stocks?: DisclosedSupplyStock[] }).supply_stocks ?? [] : []) : [];
    const observed = !admin && access.packet && map && good_id ?
      disclosedSupplyPaths(access.packet, map, access.links, publishedStocks, country_id, good_id, closed + 1, month, dispatchGrants) : undefined;
    for (const candidate of admin ? Object.values(world.nodes) : []) {
      const at = candidate.province_id;
      if (at == null || !visible(at) || !freightLocation(world, candidate.id)) continue;
      const list = nodes.get(at) ?? [];
      list.push(candidate);
      nodes.set(at, list);
    }
    const origins = admin ? Object.values(world.nodes).filter(row => freightLocation(world, row.id)) : [];
    const principals = new Set(selected.map(force => force.owner_org_id));
    const regime = world.state_economy?.[country_id];
    for (const id of [regime?.tax_code.treasury_id, regime?.budget?.treasury_id]) if (id) principals.add(id);
    const authorized = new Set(principals);
    for (const row of Object.values(world.mandates)) {
      if (row.action === "transfer_inventory" && row.target_ref === row.agent_id && principals.has(row.principal_id) &&
        row.active && row.starts_at_tick <= targetTick && (row.ends_before_tick === null || row.ends_before_tick > targetTick)) authorized.add(row.agent_id);
    }
    const stocks = admin ? [...authorized].flatMap(id => world.actors[id] ? [world.actors[id]!] : []) : [];
    const mutable = admin && world.freight_network && origins.length ? copyWorld(world) : undefined;
    if (mutable) {
      mutable.tick = targetTick;
      mutable.economy_month = month;
    }
    const sources = stocks.flatMap(actor => origins.flatMap(origin => {
      if (!good_id) return [];
      const qty = inventoryAtNode(actor, origin.id, good_id);
      return qty > epsilon ? [{ actor, origin, qty }] : [];
    })).sort((a, b) => a.origin.id.localeCompare(b.origin.id) || a.actor.id.localeCompare(b.actor.id));
    const load = (good_id && world.commodities[good_id]?.unit_transport_load) || 0;
    for (const [id, province] of Object.entries(provinces ?? {})) {
      const province_id = Number(id);
      if (province.controller_id !== country_id && world.market_zones[province.market_zone_id]?.country_id !== country_id &&
          !forceProvinces.has(province_id)) continue;
      if (query.district_id && !forceProvinces.has(province_id)) continue;
      const localForces = selected.filter(force => force.province_id === province_id);
      const needs = good_id ? localForces.flatMap(force => {
        const line = force.supply_requirements?.[good_id];
        return line ? [Number(line.fixed ?? 0) + Number(line.per_person ?? 0) * force.headcount] : [];
      }) : [];
      const demand = needs.reduce((sum, qty) => sum + qty, 0);
      const demand_state = needs.length ? "registered" : localForces.length || !admin ? "unknown" : "none";
      const destinations = nodes.get(province_id);
      const disclosed = observed?.get(province_id);
      let best: Coverage | undefined = disclosed ? { province_id, source_node_id: disclosed.source_node_id,
        path: disclosed.path, ...(disclosed.max_quantity === undefined ? {} : { max_quantity: disclosed.max_quantity }),
        state: disclosed.blocked ? "limited" : "covered",
        detail: disclosed.blocked ? "no_route" : disclosed.path.length ? "network" : "local_stock" } : undefined;
      let searchLimit = false;
      if (good_id) for (const force of localForces) {
        const stock = admin ? Object.entries(world.actors[force.owner_org_id]?.unit_supply_stock?.[force.id] ?? {})
          .filter(([nodeId]) => world.nodes[nodeId]?.province_id === province_id).map(([nodeId, contents]) =>
            ({ node_id: nodeId, goods: contents.quantities })) :
          ((access.packet?.views.forces?.find(row => row.id === force.id)?.value as { supply_stocks?: DisclosedSupplyStock[] } | undefined)
            ?.supply_stocks ?? []).filter(row => row.province_id === province_id);
        for (const row of stock) {
          const qty = Number(row.goods[good_id] ?? 0);
          if (qty > (best?.max_quantity ?? epsilon)) {
            best = { province_id, state: "covered", detail: "local_stock", source_node_id: row.node_id, max_quantity: qty, path: [] };
          }
        }
      }
      for (const target of destinations ?? []) for (const { actor, origin, qty } of sources) {
        let candidate: Coverage | undefined;
        if (origin.id === target.id) {
          candidate = { province_id, state: "covered", detail: "local_stock", source_node_id: origin.id, max_quantity: qty, path: [] };
        } else if (mutable && load > 0) {
          const result = findNodeFreightRoute(mutable, {
            origin_node_id: origin.id, destination_node_id: target.id, earliest_month: month,
            latest_month: month + mutable.freight_network!.max_months, depart_immediately: true, unit_load: load, capacity_basis: "rated",
            passage_at_month: (edge, window) => hasFreightPassage({ ...mutable, tick: tickAt(window) }, edge),
          }, mutable.actors[actor.id]);
          if (result.reachable) candidate = { province_id, state: "covered", detail: "network", source_node_id: origin.id,
            max_quantity: Math.min(qty, result.route.load_capacity / load), path: result.route.legs.map(leg => leg.link_id) };
          else searchLimit ||= result.reason === "search_limit";
        }
        if (candidate && (!best || candidate.max_quantity! > best.max_quantity!)) best = candidate;
      }
      const estimate: Coverage = best ?? (admin && good_id && destinations?.length && !searchLimit ? {
        province_id, state: sources.length ? "disconnected" : "limited", detail: sources.length ? "no_route" : "no_stock",
      } : { province_id, state: "unknown", detail: "insufficient_evidence" });
      coverage.push({ ...estimate, demand_state, ...(needs.length ? { demand } : {}) });
    }
  }
  return { node_hash: node.node_hash, sim_date: node.sim_date, month, settled_month, country_id, good_id,
    countries: [...countries.keys()].sort().map(id => ({ id, name: countries.get(id)! })), districts,
    goods: goods.map(id => ({ id, name: world.commodities[id]?.name ?? id })), coverage, dispatch: [...dispatch.values()],
    settlement: { recorded, totals, unknown_province: unknown, unknown_country: unattributed,
      provinces: [...actual].map(([province_id, row]) => ({ province_id, ...row })) } };
}

import {
  activeFacilityRevision, facilityCapacity, hasFreightPassage, infrastructureMonth, readWaterborneOffers, voyageTimes,
  type CanonicalWorldSnapshot, type Id, type LogisticsResult, type TurnPreview,
} from "@worldsim/core";
import type { IntelEntry, TimelineNode, VisibilityScope } from "./contracts.js";
import { digest } from "./store.js";
import { RuntimeError } from "./visibility.js";

export const freightSections = ["services", "routes", "ports", "vessels", "voyages", "batches", "intel"] as const;
export type FreightSection = typeof freightSections[number];

type World = CanonicalWorldSnapshot;
type Batch = World["transport_links"][Id]["in_transit"][number];
type Voyage = NonNullable<World["waterborne"]>["voyages"][Id];
type Payment = Extract<TurnPreview["journal"][number], { type: "money" }>;
type Flow = Extract<TurnPreview["journal"][number], { type: "flow" }>;
type Event = NonNullable<LogisticsResult["voyage_events"]>[number] | NonNullable<LogisticsResult["journey_events"]>[number];
type Handling = NonNullable<LogisticsResult["facility_loads"]>[number];

export interface FreightPayment {
  readonly category: Payment["category"];
  readonly month?: number;
  readonly amount: number;
  readonly currency: Id | null;
  readonly payer?: Id;
  readonly payee?: Id;
}

type Leg = NonNullable<Batch["journey"]>["legs"][number];
type Endpoint = { readonly node_id: Id; readonly port_id: Id | null; readonly province_id: number | null };
type CargoPosition = { readonly kind: "node" | "link"; readonly id: Id };
type Status = Voyage["stage"] | Batch["status"] | "reserved" | "cancelled";

interface FreightBase {
  readonly id: Id;
  readonly name: string;
  readonly port_ids: readonly Id[];
}

interface SailingService extends FreightBase {
  readonly kind: "service";
  readonly link_id: Id;
  readonly waters: "river" | "coastal" | "ocean";
  readonly from: Endpoint;
  readonly to: Endpoint;
  readonly departure: string;
  readonly arrival: string;
  readonly bookable?: boolean;
  readonly quote?: number;
  readonly currency: Id | null;
  readonly source: string;
}

interface ShippingRoute extends FreightBase {
  readonly kind: "route";
  readonly waters: SailingService["waters"];
  readonly from: Endpoint;
  readonly to: Endpoint;
  readonly province_chain: readonly number[];
  readonly source: string;
  readonly available: boolean;
  readonly sailing_days?: number;
  readonly turnaround_days?: number;
}

interface FreightPort extends FreightBase {
  readonly kind: "port";
  readonly province_ids: readonly number[];
  readonly evidence: "location_only" | "estimated" | "confirmed";
  readonly effective_from_month: number;
  readonly source: string;
  readonly capacity?: number | null;
  readonly berths?: number;
  readonly storage_limit?: number;
  readonly handled_load?: number;
}

interface FreightVessel extends FreightBase {
  readonly kind: "vessel";
  readonly asset_id: Id;
  readonly position: Id | null;
  readonly available: string;
  readonly out_of_service: boolean;
  readonly capacity: number;
  readonly waters: readonly SailingService["waters"][];
  readonly owner: Id;
  readonly operator: Id;
}

interface FreightVoyage extends FreightBase {
  readonly kind: "voyage";
  readonly link_id: Id;
  readonly vessel_id: Id;
  readonly status: Voyage["stage"];
  readonly departure: string;
  readonly arrival: string;
  readonly actual_departure?: string;
  readonly actual_arrival?: string;
  readonly outcome?: NonNullable<Voyage["outcome"]>;
  readonly events?: readonly Event[];
  readonly operating?: {
    readonly from: Endpoint;
    readonly fuel_good: Id;
    readonly fuel_required: number;
    readonly fuel_stock: number;
    readonly fuel_locked: number;
    readonly fuel_consumed: number;
    readonly remaining?: number;
    readonly load?: number;
    readonly expenses: readonly FreightPayment[];
    readonly payments: readonly FreightPayment[];
    readonly holds: readonly FreightPayment[];
  };
}

interface FreightBatch extends FreightBase {
  readonly kind: "batch";
  readonly good_id: Id;
  readonly quantity: number;
  readonly status: Batch["status"] | "reserved" | "cancelled";
  readonly owner_id: Id;
  readonly position: CargoPosition;
  readonly destination_id: Id;
  readonly delivery_month: number;
  readonly arrival?: string;
  readonly legs?: readonly (Leg & { readonly departure?: string; readonly arrival?: string })[];
  readonly events?: readonly Event[];
  readonly handling?: readonly Handling[];
  readonly payments?: readonly FreightPayment[];
  readonly holds?: readonly FreightPayment[];
  readonly inventory_flows?: readonly Flow[];
}

interface FreightIntel extends FreightBase {
  readonly kind: "intel";
  readonly report: IntelEntry;
}

export type FreightRecord = SailingService | ShippingRoute | FreightPort | FreightVessel | FreightVoyage | FreightBatch | FreightIntel;
export type FreightListRow = FreightBase & { readonly kind: FreightRecord["kind"]; readonly status?: Status;
  readonly departure?: string; readonly arrival?: string; readonly quote?: number; readonly currency?: Id | null;
  readonly quantity?: number; readonly good_id?: Id; readonly evidence?: FreightPort["evidence"]; readonly available?: boolean | string;
};
export interface FreightMap {
  readonly routes: readonly ShippingRoute[];
  readonly ports: readonly Pick<FreightPort, "id" | "name" | "province_ids" | "evidence">[];
}
export interface FreightView extends FreightMap {
  readonly sections: Readonly<Record<FreightSection, readonly FreightRecord[]>>;
}
export interface FreightQuery {
  readonly branch: Id;
  readonly node_hash?: string | undefined;
  readonly section?: FreightSection | undefined;
  readonly id?: Id | undefined;
  readonly port_id?: Id | undefined;
  readonly detail?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: Id | undefined;
}
export interface FreightPage {
  readonly node_hash: string;
  readonly sim_date: string;
  readonly counts: Readonly<Record<FreightSection, number>>;
  readonly rows: readonly (FreightRecord | FreightListRow)[];
  readonly next_cursor: Id | null;
}

const date = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10);
const refs = (/^((?:FREIGHT-RESERVE|VOYAGE-ESCROW)\/)(.+)\/\d+$/u);
const sorted = <T extends { id: Id }>(rows: readonly T[]) => [...rows].sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
const nonNull = (id: Id | null): id is Id => id !== null;
const read = <T>(rows: Readonly<Record<Id, T>> | undefined, id: Id) => rows && Object.hasOwn(rows, id) ? rows[id] : undefined;

function endpoint(world: World, link: World["transport_links"][Id], end: "from" | "to", geometry: boolean): Endpoint {
  const node_id = (end === "from" ? link.from_node_id : link.to_node_id)!;
  return { node_id, port_id: (end === "from" ? link.load_facility_id : link.unload_facility_id) ?? null,
    province_id: geometry ? read(world.nodes, node_id)?.province_id ?? null : null };
}

export function visibleVoyageReference(world: World, id: Id | undefined, link: Id, admin: boolean, owners: ReadonlySet<Id>) {
  if (!id) return undefined;
  return admin || read(world.waterborne?.voyages, id)?.public_service ||
    owners.has(read(world.transport_links, link)?.carrier_org_id ?? "") ? id : undefined;
}

function ownsCargo(owners: ReadonlySet<Id>, batch: Batch): boolean {
  return [batch.owner_id, batch.payer_id, batch.shipper_id, batch.consignee_id].some(id => owners.has(id));
}

function currency(world: World, actorId: Id | null) {
  const actor = actorId === null ? undefined : read(world.actors, actorId);
  return actor?.currency ?? (actor ? read(world.market_zones, actor.market_zone_id)?.currency : undefined) ?? null;
}

function fuelAt(world: World, operator: Id, node: Id, good: Id): number {
  const account = world.actors[operator];
  const inventory = account?.location_inventory_qty?.[node]?.inventory;
  const located = inventory && typeof inventory === "object" && !Array.isArray(inventory)
    ? (inventory as Readonly<Record<Id, unknown>>)[good] : undefined;
  return typeof located === "number" ? located : account?.node_id === node ? account.inventory[good] ?? 0 : 0;
}

function paymentRow(world: World, row: Payment & { month?: number }, payer?: Id, payee?: Id): FreightPayment {
  return { category: row.category, amount: row.qty, currency: row.currency ?? currency(world, row.payee ?? row.payer),
    ...(row.month !== undefined ? { month: row.month } : {}),
    ...(payer ? { payer } : {}), ...(payee ? { payee } : {}) };
}

interface ProjectionOptions {
  readonly role: "host" | "seat" | "spectator";
  readonly scope?: VisibilityScope;
  readonly intel?: readonly IntelEntry[];
  readonly logistics?: LogisticsResult | undefined;
  readonly journal?: TurnPreview["journal"] | undefined;
  readonly parent?: World | undefined;
  readonly cancelledCargo?: ReadonlySet<Id>;
  readonly ancestors?: readonly TimelineNode[] | undefined;
  readonly showGeometry?: boolean | undefined;
  readonly includesDetail?: ((section: FreightSection, id: Id) => boolean) | undefined;
}

export function projectFreight(node: TimelineNode, options: ProjectionOptions): FreightView | undefined {
  const { snapshot: world } = node;
  const fleet = world.waterborne;
  if (!fleet || (options.role === "seat" && !options.scope?.allowed_query_views.includes("logistics"))) return;
  const admin = options.role === "host";
  const geometry = options.showGeometry ?? (options.role !== "seat" || Boolean(options.scope?.allowed_query_views.includes("map")));
  const includesDetail = options.includesDetail ?? (() => true);
  const owners = new Set(options.scope?.owned_actor_ids ?? []);
  const { logistics, journal } = options;
  const forecasts = new Set<Id>();
  const voyageRows = sorted(Object.values(fleet.voyages));
  const published = new Set(voyageRows.filter(voyage => voyage.public_service).map(voyage => voyage.id));
  for (const voyage of voyageRows) {
    const link = world.transport_links[voyage.link_id]!;
    if (admin && hasFreightPassage(world, link)) forecasts.add(voyage.id);
  }
  const offers = readWaterborneOffers(world, forecasts);
  const services: SailingService[] = [];
  const routesVisible = new Set<Id>(admin ? Object.keys(fleet.waterways) : []);
  const portIds = new Set<Id>();
  const batches = new Map<Id, { batch: Batch; status: FreightBatch["status"] }>();
  const events = new Map<Id, Event[]>();
  for (const event of [...logistics?.voyage_events ?? [], ...logistics?.journey_events ?? []]) {
    const id = "voyage_id" in event ? "voyage/" + event.voyage_id : "batch/" + event.batch_id;
    const list = events.get(id) ?? [];
    list.push(event);
    events.set(id, list);
  }
  const entries = new Map<Id, (Payment | Flow)[]>();
  for (const row of journal ?? []) {
    if (!row.reference || (row.type !== "money" && row.type !== "flow")) continue;
    const list = entries.get(row.reference) ?? [];
    list.push(row);
    entries.set(row.reference, list);
  }
  const payments = (id: Id, payer: Id, escrowPrefix: string) => (entries.get(id) ?? []).flatMap(row => {
    if (row.type !== "money") return [];
    if (admin) return [paymentRow(world, row, row.payer ?? undefined, row.payee ?? undefined)];
    if (!owners.has(row.payer ?? "") && !owners.has(row.payee ?? "") &&
      !(owners.has(payer) && row.payer?.startsWith(escrowPrefix + id + "/") && row.category !== "fx")) return [];
    const safeId = (value: Id | null) => value && refs.test(value) ? (owners.has(payer) ? payer : undefined) : value ?? undefined;
    return [paymentRow(world, row, safeId(row.payer), safeId(row.payee))];
  });
  const holds = (ids: readonly Id[], payer: Id, payees: readonly Id[]) => ids.flatMap((id, i) => {
    const escrow = read(world.actors, id);
    if (!escrow || (!admin && !owners.has(payer))) return [];
    return [{ category: "freight_reserve" as const, amount: escrow.cash, currency: currency(world, id), payer,
      ...(payees[i] ? { payee: payees[i] } : {}) }];
  });

  for (const voyage of voyageRows) {
    const offer = offers.get(voyage.id);
    if (admin ? !offer && !published.has(voyage.id) : !published.has(voyage.id)) continue;
    const route = fleet.waterways[voyage.link_id]!;
    const link = world.transport_links[voyage.link_id]!;
    const from = endpoint(world, link, "from", geometry), to = endpoint(world, link, "to", geometry);
    const ids = [from.port_id, to.port_id].filter(nonNull);
    routesVisible.add(link.id);
    ids.forEach(id => portIds.add(id));
    services.push({ kind: "service", id: voyage.id, name: from.node_id + " → " + to.node_id, port_ids: ids,
      link_id: link.id, waters: route.waters, from, to, departure: date(voyage.departure_day), arrival: date(voyageTimes(world, voyage).arrival),
      bookable: voyage.stage === "candidate" || voyage.stage === "committed",
      ...(offer ? { quote: offer.rate } : {}), currency: currency(world, link.carrier_org_id), source: route.source });
  }

  function note(batch: Batch, state: FreightBatch["status"]) {
    if (!batch.journey?.legs.some(leg => leg.voyage_id) || (!admin && !ownsCargo(owners, batch))) return;
    batches.set(batch.batch_id, { batch, status: state });
  }
  for (const link of Object.values(world.transport_links)) for (const batch of link.in_transit) note(batch, batch.status);
  for (const row of Object.values(world.freight_reservations ?? {})) note(row.batch, "reserved");
  for (const batch of logistics?.arrivals ?? []) note(batch, "arrived");
  for (const row of Object.values(options.parent?.freight_reservations ?? {})) {
    if (!batches.has(row.id) && (options.cancelledCargo?.has(row.id) ||
      (events.get("batch/" + row.id) ?? []).some(event => event.kind === "reservation_cancelled"))) note(row.batch, "cancelled");
  }

  const handlingByBatch = new Map<Id, Handling[]>();
  for (const record of logistics?.facility_loads ?? []) {
    if (!batches.has(record.batch_id)) continue;
    const list = handlingByBatch.get(record.batch_id) ?? [];
    list.push(record);
    handlingByBatch.set(record.batch_id, list);
  }
  const cargo: FreightBatch[] = [...batches].map(([id, { batch, status }]) => {
    const journey = batch.journey!;
    const ids = new Set<Id>();
    const legs = journey.legs.map(leg => {
      const route = read(fleet.waterways, leg.link_id);
      const edge = world.transport_links[leg.link_id];
      if (route && edge) {
        routesVisible.add(leg.link_id);
        for (const id of [edge.load_facility_id, edge.unload_facility_id]) if (id) { ids.add(id); portIds.add(id); }
      }
      const { arrival_day, departure_day, unit_freight, voyage_id, ...rest } = leg;
      const revealVoyage = visibleVoyageReference(world, voyage_id, leg.link_id, admin, owners);
      return { ...rest,
        ...(revealVoyage ? { voyage_id } : {}), ...(unit_freight !== undefined && (admin || owners.has(batch.payer_id)) ? { unit_freight } : {}),
        ...(departure_day === undefined ? {} : { departure: date(departure_day) }),
        ...(arrival_day === undefined ? {} : { arrival: date(arrival_day) }) };
    });
    const arrival = legs.at(-1)?.arrival;
    const current = world.freight_reservations?.[id]?.batch ?? (status === "arrived" || status === "cancelled" ? undefined : batch);
    const activeCharges = current?.journey?.charges ?? [];
    return { kind: "batch", id, name: world.commodities[batch.good_id]?.name ?? batch.good_id, port_ids: [...ids],
      good_id: batch.good_id, quantity: batch.qty, status, owner_id: batch.owner_id, position: journey.current_holding_location,
      destination_id: journey.destination_node_id, delivery_month: batch.eta_tick, ...(arrival ? { arrival } : {}), legs,
      events: includesDetail("batches", id) ? events.get("batch/" + id) ?? [] : [],
      handling: includesDetail("batches", id) ? handlingByBatch.get(id) ?? [] : [],
      payments: includesDetail("batches", id) ? payments(id, batch.payer_id, "FREIGHT-RESERVE/") : [],
      holds: includesDetail("batches", id) ? holds(activeCharges.map(charge => charge.escrow_id), batch.payer_id, activeCharges.map(charge => charge.recipient_id)) : [],
      ...(includesDetail("batches", id) && (admin || owners.has(batch.owner_id) || owners.has(batch.shipper_id)) ? {
        inventory_flows: (entries.get(id) ?? []).filter((row): row is Flow => row.type === "flow"),
      } : {}) };
  });

  const vessels: FreightVessel[] = sorted(Object.values(fleet.vessels)).flatMap(vessel => {
    const asset = world.funds[vessel.fund_id]!;
    if (!admin && !owners.has(asset.owner_id) && !owners.has(asset.operator_id)) return [];
    const here = vessel.port_node_id;
    const ids = here === null ? [] : Object.keys(fleet.berths).filter(id =>
      world.overlay?.infrastructure?.facilities?.[id]?.province_ids.includes(world.nodes[here]?.province_id ?? -1));
    ids.forEach(id => portIds.add(id));
    return [{ kind: "vessel", id: vessel.id, name: vessel.id, port_ids: ids, asset_id: asset.id, owner: asset.owner_id,
      operator: asset.operator_id, position: here, available: date(vessel.available_day), out_of_service: vessel.out_of_service,
      capacity: asset.capacity, waters: vessel.waters }];
  });

  const voyages: FreightVoyage[] = voyageRows.flatMap(voyage => {
    const ship = fleet.vessels[voyage.vessel_id]!;
    const operator = world.funds[ship.fund_id]!.operator_id;
    if (!admin && !owners.has(operator) && !owners.has(world.funds[ship.fund_id]!.owner_id)) return [];
    const route = fleet.waterways[voyage.link_id]!;
    const link = world.transport_links[voyage.link_id]!;
    const from = endpoint(world, link, "from", geometry), to = endpoint(world, link, "to", geometry);
    const ids = [from.port_id, to.port_id].filter(nonNull);
    routesVisible.add(link.id);
    ids.forEach(id => portIds.add(id));
    const recorded = events.get("voyage/" + voyage.id) ?? [];
    const voyageEvents = admin ? recorded : recorded.flatMap(event => {
      if (!("voyage_id" in event)) return [];
      return [{ voyage_id: event.voyage_id, day: event.day, kind: event.kind }];
    });
    const actual = recorded.find(event => "voyage_id" in event && event.kind === "departed");
    const detail = includesDetail("voyages", voyage.id) && (admin || owners.has(operator)) ? { from, fuel_good: route.fuel_good_id, fuel_required: route.fuel_qty,
      fuel_stock: fuelAt(world, operator, from.node_id, route.fuel_good_id),
      fuel_locked: voyage.commitment ? route.fuel_qty : 0, fuel_consumed: voyage.actual_departure_day === undefined ? 0 : route.fuel_qty,
      ...(admin && actual && "load" in actual && actual.load !== undefined ? { load: actual.load } : {}),
      ...(admin && offers.get(voyage.id) ? { remaining: offers.get(voyage.id)!.load } : {}),
      expenses: voyage.expenses.map(item => ({ category: item.kind === "crew" ? "wage" as const : "freight" as const,
        amount: item.qty, currency: currency(world, item.recipient_id), payer: operator, payee: item.recipient_id })),
      payments: payments(voyage.id, operator, "VOYAGE-ESCROW/"),
      holds: holds(voyage.commitment?.accounts ?? [], operator, voyage.expenses.filter(item => item.qty > 0).map(item => item.recipient_id)),
    } : undefined;
    return [{ kind: "voyage", id: voyage.id, name: from.node_id + " → " + to.node_id, port_ids: ids, link_id: link.id,
      vessel_id: ship.id, status: voyage.stage, departure: date(voyage.departure_day),
      arrival: date(voyageTimes(world, voyage).arrival), events: voyageEvents,
      ...(voyage.actual_departure_day !== undefined ? { actual_departure: date(voyage.actual_departure_day) } : {}),
      ...(voyage.actual_arrival_day !== undefined ? { actual_arrival: date(voyage.actual_arrival_day) } : {}),
      ...(voyage.outcome ? { outcome: voyage.outcome } : {}), ...(detail ? { operating: detail } : {}) }];
  });

  const leased = new Set(options.scope?.visible_province_ids);
  const ports: FreightPort[] = sorted(Object.values(world.overlay?.infrastructure?.facilities ?? {})).flatMap(port => {
    if (port.kind !== "port" || (!admin && !portIds.has(port.id) && !port.province_ids.some(id => leased.has(id)))) return [];
    const month = infrastructureMonth(world);
    const evidence = activeFacilityRevision(port, month) ?? port.revisions[0];
    if (!evidence) return [];
    const recorded = includesDetail("ports", port.id) ? logistics?.facility_loads?.filter(load => load.facility_id === port.id) : undefined;
    return [{ kind: "port", id: port.id, name: port.name, port_ids: [port.id], province_ids: geometry ? port.province_ids : [],
      evidence: evidence.evidence, effective_from_month: evidence.effective_from_month, source: evidence.source,
      ...(admin ? { capacity: facilityCapacity(port, month),
        ...(fleet.berths[port.id] !== undefined ? { berths: fleet.berths[port.id] } : {}),
        ...(fleet.storage?.[port.id] !== undefined ? { storage_limit: fleet.storage[port.id] } : {}),
        ...(recorded ? { handled_load: recorded.reduce((qty, row) => qty + row.load, 0) } : {}) } : {}) }];
  });
  const availableRoutes = new Set(services.filter(row => row.bookable).map(row => row.link_id));
  const routes: ShippingRoute[] = [...routesVisible].sort().map(id => {
    const route = fleet.waterways[id]!;
    const link = world.transport_links[id]!;
    const from = endpoint(world, link, "from", geometry), to = endpoint(world, link, "to", geometry);
    return { kind: "route", id, name: from.node_id + " → " + to.node_id, port_ids: [from.port_id, to.port_id].filter(nonNull),
      waters: route.waters, from, to, source: route.source, available: availableRoutes.has(id),
      province_chain: geometry ? world.overlay?.transport_link_bindings[id]?.province_chain ?? [] : [],
      ...(admin ? { sailing_days: route.sailing_days, turnaround_days: route.turnaround_days } : {}) };
  });
  const intel: FreightIntel[] = (options.intel ?? []).flatMap(info => {
    if (info.target.kind === "inventory") return [];
    const observed = info.as_of_turn === world.tick ? node : options.ancestors?.find(item => item.snapshot.tick === info.as_of_turn);
    const link = observed?.snapshot.transport_links[info.target.link_id];
    return [{ kind: "intel", id: info.channel_id, name: info.target.link_id,
      port_ids: [link?.load_facility_id, link?.unload_facility_id].filter((id): id is Id => id !== undefined), report: info }];
  });
  return { routes, ports: ports.map(({ id, name, province_ids, evidence }) => ({ id, name, province_ids, evidence })),
    sections: { services, routes, ports, vessels, voyages, batches: sorted(cargo), intel: sorted(intel) } };
}

function summarize(row: FreightRecord): FreightListRow {
  const { kind, id, name, port_ids } = row;
  return { kind, id, name, port_ids,
    ...("status" in row ? { status: row.status } : {}), ...("departure" in row ? { departure: row.departure } : {}),
    ...("arrival" in row && row.arrival !== undefined ? { arrival: row.arrival } : {}),
    ...("quote" in row ? { quote: row.quote, currency: row.currency } : {}),
    ...("quantity" in row ? { quantity: row.quantity, good_id: row.good_id } : {}),
    ...("available" in row ? { available: row.available } : {}),
    ...("evidence" in row ? { evidence: row.evidence } : {}) };
}

export function freightPage(view: FreightView | undefined, node: Pick<TimelineNode, "node_hash" | "sim_date">,
  query: FreightQuery, access: string): FreightPage {
  const limit = query.limit ?? 30;
  const section = query.section ?? "services";
  const counts = Object.fromEntries(freightSections.map(section => [section, (view?.sections[section] ?? []).filter(row =>
    !query.port_id || row.port_ids.includes(query.port_id)).length])) as Record<FreightSection, number>;
  const matching = (view?.sections[section] ?? []).filter(row =>
    (!query.id || row.id === query.id) && (!query.port_id || row.port_ids.includes(query.port_id)));
  const key = [query.branch, node.node_hash, access, section, query.id ?? null, query.port_id ?? null, query.detail ?? false];
  const cursorFor = (row: FreightRecord) => digest([key, row.id]);
  const start = query.cursor ? matching.findIndex(row => cursorFor(row) === query.cursor) + 1 : 0;
  if (query.cursor && !start) throw new RuntimeError("ERR_SCOPE");
  const page = matching.slice(start, start + limit);
  return { node_hash: node.node_hash, sim_date: node.sim_date, counts,
    rows: page.map(row => query.detail ? row : summarize(row)),
    next_cursor: matching.length > start + limit ? cursorFor(page.at(-1)!) : null };
}

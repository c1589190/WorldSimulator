import type { CanonicalWorldSnapshot, Id, LogisticsResult, MapSubstrate, TransportPurposeEvidence, TurnPreview } from "@worldsim/core";
import { activeFacilityRevision, activeTransportCommitments, facilityCapacity, infrastructureMonth, transportWindows } from "@worldsim/core";
import type { MapLink, TimelineNode, TransportDispatchGrant, WorkbenchMap } from "./contracts.js";
import type { FreightRecord, FreightView } from "./freight-view.js";
import { visibleVoyageReference } from "./freight-view.js";
import { digest } from "./store.js";
import { RuntimeError } from "./visibility.js";

export const transportModes = ["land", "rail", "river", "coastal", "ocean", "mixed", "unknown"] as const;
export const transportPurposes = ["civilian", "military", "unknown"] as const;
export const transportRanges = ["local", "domestic", "international", "off_map", "unknown"] as const;
export const transportSections = ["corridors", "markets", "facilities", "cargo", "legs", "services", "voyages",
  "vessels", "intel", "forces", "supply", "capacity"] as const;

type Mode = typeof transportModes[number];
type Purpose = typeof transportPurposes[number];
type Range = typeof transportRanges[number];
type Section = typeof transportSections[number];
type World = CanonicalWorldSnapshot;
type Batch = World["transport_links"][Id]["in_transit"][number];

export type PurposeEvidence = TransportPurposeEvidence;

export interface TransportRow {
  readonly id: Id;
  readonly name: string;
  readonly section: Section;
  readonly mode: Mode;
  readonly purpose: Purpose;
  readonly ranges: readonly Range[];
  readonly province_ids?: readonly number[];
  readonly market_ids?: readonly Id[];
  readonly facility_ids?: readonly Id[];
  readonly quantity?: number;
  readonly good_id?: Id;
  readonly state?: string;
  readonly purpose_evidence?: PurposeEvidence;
  readonly detail?: Readonly<Record<string, unknown>> | FreightRecord;
}

export interface TransportQuery {
  readonly branch: Id;
  readonly node_hash?: string | undefined;
  readonly section?: Section | undefined;
  readonly mode?: Mode | undefined;
  readonly purpose?: Purpose | undefined;
  readonly range?: Range | undefined;
  readonly id?: Id | undefined;
  readonly market_id?: Id | undefined;
  readonly facility_id?: Id | undefined;
  readonly search?: string | undefined;
  readonly cursor?: string | undefined;
  readonly detail?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface TransportPage {
  readonly node_hash: string;
  readonly sim_date: string;
  readonly counts: Readonly<Record<Section, number>>;
  readonly rows: readonly TransportRow[];
  readonly next_cursor: string | null;
}

type IndexedRow = Omit<TransportRow, "detail"> & { detail?: () => TransportRow["detail"] };

function capacityWindows(node: TimelineNode, options: ProjectionOptions) {
  if (options.role !== "host" && !options.dispatch?.length) return [];
  const month = node.snapshot.economy_month ?? node.snapshot.tick * 3;
  const permitted = (row: { resource: string; resource_id: Id; month: number }) => options.role === "host" ||
    options.dispatch?.some(grant => grant.resource === row.resource && grant.resource_id === row.resource_id &&
      grant.from_month <= row.month && grant.through_month >= row.month);
  const key = (row: { resource: string; resource_id: Id; month: number; day?: number }) =>
    JSON.stringify([row.resource, row.resource_id, row.month, row.resource === "berth" ? row.day ?? null : null]);
  const actual = options.logistics?.transport_operations;
  const { reserved, pending } = activeTransportCommitments(node.snapshot, month);
  const waiting = new Map<string, number>();
  for (const op of pending.filter(permitted)) waiting.set(key(op), (waiting.get(key(op)) ?? 0) + op.amount);
  const suspended = transportWindows([], pending.filter(permitted));
  const windows = new Map(transportWindows(actual?.filter(permitted) ?? [], reserved.filter(permitted)).map(row => [key(row), row]));
  for (const row of suspended) if (!windows.has(key(row))) windows.set(key(row), { ...row, reserved: 0 });
  return [...windows].map(([id, row]) => {
    const historical = row.month < month;
    return { ...row, used: actual || row.month > month ? row.used : null, reserved: historical ? null : row.reserved,
      pending: waiting.get(id) ?? (historical ? null : 0),
      remaining: historical || (!actual && row.month <= month) ? null :
        row.effective === null ? null : Math.max(0, row.effective - row.used - row.reserved) };
  });
}

interface ProjectionOptions {
  readonly map?: WorkbenchMap | undefined;
  readonly role: WorkbenchMap["audience"];
  readonly freight?: FreightView | undefined;
  readonly owners?: ReadonlySet<Id> | undefined;
  readonly showForces?: boolean | undefined;
  readonly showGeometry?: boolean | undefined;
  readonly supportNodes?: MapSubstrate["supply_nodes"] | undefined;
  readonly dispatch?: readonly TransportDispatchGrant[] | undefined;
  readonly logistics?: LogisticsResult | undefined;
  readonly markets?: TurnPreview["markets"] | undefined;
  readonly previous?: World | undefined;
  readonly purposeEvidence?: ReadonlyMap<Id, PurposeEvidence> | undefined;
  readonly id?: Id | undefined;
  readonly observedLinks?: readonly MapLink[] | undefined;
}

function location(world: World, from?: Id, to?: Id, endpoints?: readonly (Id | undefined)[]) {
  const market_ids = [...new Set([from, to].filter((id): id is Id => id !== undefined))];
  const left = from && world.market_zones[from];
  const right = to && world.market_zones[to];
  const ranges: Range[] = [left && right
    ? left.id === right.id ? "local" : left.country_id === right.country_id ? "domestic" : "international"
    : "unknown"];
  const province_ids = [...new Set((endpoints ?? []).flatMap(id => {
    const province = id === undefined ? undefined : world.nodes[id]?.province_id;
    return province == null ? [] : [province];
  }))];
  if (endpoints?.some(id => id !== undefined && world.nodes[id]?.province_id == null)) ranges.push("off_map");
  return { market_ids, ranges, ...(province_ids.length ? { province_ids } : {}) };
}

function modeAt(world: World, id: Id, hasGeometry: boolean): Mode {
  const water = world.waterborne?.waterways[id]?.waters;
  if (water) return water;
  const link = world.transport_links[id];
  if (!link) return "unknown";
  if (hasGeometry && world.overlay?.transport_link_bindings[id]?.railway_ids.length) return "rail";
  return link.from_node_id && link.to_node_id ? "land" : "unknown";
}

function belongsTo(batch: Batch, owners: ReadonlySet<Id>): boolean {
  return [batch.owner_id, batch.shipper_id, batch.consignee_id, batch.payer_id].some(id => owners.has(id));
}

export function projectTransport(node: TimelineNode, options: ProjectionOptions): IndexedRow[] {
  const world = node.snapshot;
  const admin = options.role === "host";
  const owners = options.owners ?? new Set<Id>();
  const mapLinks = new Map((options.observedLinks ?? options.map?.links)?.map(link => [link.id, link]));
  const include = (id: Id) => options.id === undefined || options.id === id;
  const waterRoutes = new Map(options.freight?.routes.map(link => [link.id, link]));
  const facilityIds = new Set(options.freight?.ports.map(port => port.id));
  const batchDetails = new Map<Id, FreightRecord>(options.freight?.sections.batches.map(row => [row.id, row]));
  let cachedWindows: ReturnType<typeof capacityWindows> | undefined;
  const windows = () => cachedWindows ??= capacityWindows(node, options);
  const resourceWindows = (id: Id, facility = false) => {
    const rows = windows().filter(row => row.resource_id === id &&
      (facility ? row.resource === "facility" || row.resource === "berth" : row.resource === "corridor"));
    return rows.length || options.logistics?.transport_operations ? rows : null;
  };
  const rows: IndexedRow[] = [];

  const corridorIds = admin ? Object.keys(world.transport_links) : [...new Set([...mapLinks.keys(), ...waterRoutes.keys()])];
  for (const id of corridorIds) {
    if (!include(id)) continue;
    const link = world.transport_links[id];
    const map = mapLinks.get(id);
    const water = waterRoutes.get(id);
    const from = map?.from_zone_id ?? link?.from_zone_id;
    const to = map?.to_zone_id ?? link?.to_zone_id;
    if (!from || !to) continue;
    rows.push({ section: "corridors", id, name: `${world.market_zones[from]?.name ?? from} → ${world.market_zones[to]?.name ?? to}`,
      mode: water?.waters ?? (map && !admin ? map.railway_ids.length ? "rail" : "unknown" : modeAt(world, id, admin)),
      purpose: "unknown", ...location(world, from, to, admin || water ? [link?.from_node_id, link?.to_node_id] : undefined),
      ...(options.showGeometry && (water || map) ? { province_ids: water?.province_chain ?? map?.province_chain ?? [] } : {}),
      state: link?.from_node_id && link.to_node_id && (admin || water) ? "named" : "zone",
      detail: () => ({ ...(admin || water ? { from_node_id: link?.from_node_id, to_node_id: link?.to_node_id } : {}),
        ...(water ? { water } : {}), ...(admin ? { route_flows: options.logistics?.route_flows?.filter(flow => flow.link_id === id) ?? null,
          rated_load: link?.phys_capacity, capacity_windows: resourceWindows(id) } : {}),
        ...(map ? { passable: map.passable, source: map.source, confidence: map.confidence, as_of_turn: map.as_of_turn } : {}) }) });
  }

  const clearings = new Map<Id, { good_id: Id; volume: number; price: number }[]>();
  for (const { zone_id, good_id, volume, price } of options.markets ?? []) {
    const list = clearings.get(zone_id) ?? [];
    list.push({ good_id, volume, price });
    clearings.set(zone_id, list);
  }
  for (const market of Object.values(admin ? world.market_zones : options.map?.markets ?? {})) {
    if (!include(market.id)) continue;
    rows.push({ section: "markets", id: market.id, name: market.name, mode: "unknown", purpose: "unknown",
      market_ids: [market.id], ranges: ["local"], state: "market_pool", detail: () => ({ clearings: clearings.get(market.id) ?? null }) });
  }

  for (const facility of Object.values(world.overlay?.infrastructure?.facilities ?? {})) {
    if (!include(facility.id)) continue;
    if (!admin && !facilityIds.has(facility.id)) {
      if (options.role !== "seat" || !options.showGeometry || !facility.province_ids.length ||
          !facility.province_ids.every(id => Object.hasOwn(options.map?.provinces ?? {}, id))) continue;
    }
    const month = infrastructureMonth(world);
    const revision = activeFacilityRevision(facility, month);
    const port = options.freight?.sections.ports.find(row => row.id === facility.id);
    rows.push({ section: "facilities", id: facility.id, name: facility.name, purpose: "unknown", ranges: ["unknown"],
      mode: facility.kind === "rail_segment" ? "rail" : "unknown", facility_ids: [facility.id],
      ...(options.showGeometry ? { province_ids: facility.province_ids } : {}), state: revision?.evidence ?? "location_only",
      detail: () => ({ kind: facility.kind, source: revision?.source, ...(admin ? { effective_load: facilityCapacity(facility, month),
        capacity_windows: resourceWindows(facility.id, true) } : {}), ...(port ? { port } : {}) }) });
  }
  if (options.showGeometry) for (const point of options.supportNodes ?? []) {
    if (!include(point.id)) continue;
    if (Object.hasOwn(world.overlay?.infrastructure?.facilities ?? {}, point.id) ||
        (!admin && !Object.hasOwn(options.map?.provinces ?? {}, point.province_id))) continue;
    rows.push({ section: "facilities", id: point.id, name: "补给节点 " + point.id, mode: "unknown",
      purpose: "unknown", ranges: ["unknown"], province_ids: [point.province_id], state: "location_only",
      detail: () => ({ kind: "supply_point", source: "地图底图" }) });
  }

  const cargo = new Map<Id, { batch: Batch; state: string; link?: Id }>();
  for (const batch of options.logistics?.arrivals ?? []) cargo.set(batch.batch_id, { batch, state: "arrived" });
  for (const link of Object.values(world.transport_links)) {
    for (const batch of link.in_transit) cargo.set(batch.batch_id, { batch, state: batch.status, link: link.id });
  }
  for (const { batch } of Object.values(world.freight_reservations ?? {})) cargo.set(batch.batch_id, { batch, state: "reserved" });
  for (const { batch, state, link } of cargo.values()) {
    if (!include(batch.batch_id) && !options.id?.startsWith(batch.batch_id + "/")) continue;
    if (!admin && (options.role !== "seat" || !belongsTo(batch, owners))) continue;
    const evidence = batch.purpose_evidence ?? options.purposeEvidence?.get(batch.batch_id);
    const journey = batch.journey;
    const legs = journey?.legs ?? [];
    const modes = new Set<Mode>(legs.map(leg => modeAt(world, leg.link_id, admin || mapLinks.has(leg.link_id))));
    if (!modes.size && link) modes.add(modeAt(world, link, admin || mapLinks.has(link)));
    const mode = modes.size > 1 && !modes.has("unknown") ? "mixed" : modes.size === 1 ? [...modes][0]! : "unknown";
    const name = world.commodities[batch.good_id]?.name ?? batch.good_id;
    const common = { name, purpose: evidence?.purpose ?? "unknown" as const, good_id: batch.good_id, quantity: batch.qty,
      ...(evidence ? { purpose_evidence: evidence } : {}) };
    const position = location(world, batch.origin_zone, batch.target_zone, [journey?.origin_node_id, journey?.destination_node_id]);
    if (include(batch.batch_id)) rows.push({ ...common, ...position, section: "cargo", id: batch.batch_id, mode, state,
      detail: () => batchDetails.get(batch.batch_id) ?? { position: journey?.current_holding_location ?? (link ? { kind: "link", id: link } : null),
        origin_node_id: journey?.origin_node_id, destination_node_id: journey?.destination_node_id, eta_tick: batch.eta_tick,
        leg_ids: legs.map((_, index) => `${batch.batch_id}/${index}`) } });
    for (const [index, leg] of legs.entries()) {
      if (!include(`${batch.batch_id}/${index}`)) continue;
      const corridor = world.transport_links[leg.link_id];
      if (!corridor) continue;
      rows.push({ ...common, ...location(world, corridor.from_zone_id, corridor.to_zone_id, [corridor.from_node_id, corridor.to_node_id]),
        id: `${batch.batch_id}/${index}`, section: "legs", mode: modeAt(world, leg.link_id, admin || mapLinks.has(leg.link_id)),
        name: `${name} · ${index + 1}`, facility_ids: [corridor.load_facility_id, corridor.unload_facility_id].flatMap(id => id ? [id] : []),
        detail: () => {
          const { voyage_id, unit_freight, ...schedule } = leg;
          const visibleVoyage = visibleVoyageReference(world, voyage_id, leg.link_id, admin, owners);
          return { ...schedule, batch_id: batch.batch_id, index, ...(visibleVoyage ? { voyage_id: visibleVoyage } : {}),
            ...(unit_freight !== undefined && (admin || owners.has(batch.payer_id)) ? { unit_freight } : {}) };
        } });
    }
  }

  for (const [section, list] of Object.entries(options.freight?.sections ?? {})) {
    if (section !== "services" && section !== "voyages" && section !== "vessels" && section !== "intel") continue;
    for (const row of list) {
      if (!include(row.id)) continue;
      const route = "link_id" in row ? waterRoutes.get(row.link_id) : undefined;
      const link = route && world.transport_links[route.id];
      rows.push({ section, id: row.id, name: row.name, purpose: "unknown", mode: route?.waters ?? "unknown",
        ...location(world, link?.from_zone_id, link?.to_zone_id, [link?.from_node_id, link?.to_node_id]),
        facility_ids: row.port_ids, ...("status" in row ? { state: row.status } : {}), detail: () => row });
    }
  }

  for (const window of !options.id || /^(corridor|facility|voyage|berth)\/.+\/\d+\/(?:-|\d+)$/u.test(options.id) ? windows() : []) {
    const { resource, resource_id, month, day } = window;
    const facility = resource === "facility" || resource === "berth";
    const id = [resource, resource_id, month, day ?? "-"].join("/");
    if (!include(id)) continue;
    rows.push({ section: "capacity", id, name: resource_id, mode: "unknown",
      purpose: "unknown", ranges: ["unknown"], ...(facility ? { facility_ids: [resource_id] } : {}), detail: () => window });
  }

  if (admin || options.showForces) for (const force of Object.values(world.military_forces)) {
    if (!include(force.id)) continue;
    if (!admin && !owners.has(force.owner_org_id)) continue;
    const previous = options.previous?.military_forces[force.id];
    rows.push({ section: "forces", id: force.id, name: force.name, mode: "unknown", purpose: "military", ranges: ["unknown"],
      ...(options.showGeometry && force.province_id != null ? { province_ids: [force.province_id] } : {}),
      detail: () => ({ country_id: force.country_id, branch: force.branch, headcount: force.headcount,
        supply: force.supply_requirements ? "registered" : null, ...(previous && (admin || previous.owner_org_id === force.owner_org_id) &&
          previous.province_id !== force.province_id && options.showGeometry ?
          { movement: { date: node.sim_date, previous: previous.province_id, current: force.province_id } } : {}) }) });
    const stock = world.actors[force.owner_org_id]?.unit_supply_stock?.[force.id];
    const periods = options.logistics?.unit_supply?.filter(row => row.force_id === force.id);
    const receipts = options.logistics?.supply_receipts?.filter(row => row.force_id === force.id);
    const waiting = [...cargo.values()].filter(item => item.batch.supply?.to_force_id === force.id && item.state !== "arrived");
    if (force.supply_requirements || stock || periods?.length || receipts?.length || waiting.length) rows.push({
      section: "supply", id: force.id, name: force.name, mode: "unknown", purpose: "military", ranges: ["unknown"],
      ...(options.showGeometry && force.province_id != null ? { province_ids: [force.province_id] } : {}),
      detail: () => ({ requirements: force.supply_requirements ?? null, stocks: stock ?? null,
        periods: periods?.map(item => {
          if (options.showGeometry) return item;
          const { province_id: _province, ...published } = item;
          return published;
        }) ?? null, receipts: receipts?.map(item => {
          if (options.showGeometry) return item;
          const { province_id: _province, ...published } = item;
          return published;
        }) ?? null,
        waiting: waiting.map(item => ({ batch_id: item.batch.batch_id, good_id: item.batch.good_id, qty: item.batch.qty,
          state: item.state, destination_node_id: item.batch.journey?.destination_node_id })) }),
    });
  }
  return options.showGeometry ? rows : rows.map(({ province_ids: _provinces, ...row }) => row);
}

export function transportPage(rows: readonly IndexedRow[], node: TimelineNode, query: TransportQuery, access: string): TransportPage {
  const { branch, section, id, mode, purpose, range, facility_id, market_id, detail } = query;
  const search = query.search?.trim().normalize("NFKC").toLowerCase() || null;
  const filtered = rows.filter(row => (!id || row.id === id) && (!mode || row.mode === mode) && (!purpose || row.purpose === purpose) &&
    (!range || row.ranges.includes(range)) && (!facility_id || row.facility_ids?.includes(facility_id)) &&
    (!market_id || row.market_ids?.includes(market_id)) &&
    (!search || `${row.name} ${row.id}`.normalize("NFKC").toLowerCase().includes(search)));
  const counts = Object.fromEntries(transportSections.map(kind => [kind, 0])) as Record<Section, number>;
  for (const row of filtered) counts[row.section]++;
  const ordered = filtered.filter(row => !section || row.section === section).sort((a, b) =>
    a.section.localeCompare(b.section, "en") || a.id.localeCompare(b.id, "en"));
  if (id && !ordered.length) throw new RuntimeError("ERR_SCOPE");
  const queryKey = [branch, node.node_hash, access, section ?? null, id ?? null, mode ?? null, purpose ?? null, range ?? null,
    facility_id ?? null, market_id ?? null, detail ?? false, search];
  const cursorFor = (row: Pick<TransportRow, "id" | "section">) => digest([queryKey, row.section, row.id]);
  const offset = query.cursor ? ordered.findIndex(row => cursorFor(row) === query.cursor) + 1 : 0;
  if (query.cursor && offset === 0) throw new RuntimeError("ERR_SCOPE");
  const limit = Math.max(1, Math.min(100, query.limit ?? 25));
  const page = ordered.slice(offset, offset + limit);
  return { node_hash: node.node_hash, sim_date: node.sim_date, counts,
    rows: page.map(({ detail: build, purpose_evidence, ...row }) => detail
      ? { ...row, ...(purpose_evidence ? { purpose_evidence } : {}), ...(build ? { detail: build()! } : {}) } : row),
    next_cursor: offset + limit < ordered.length ? cursorFor(page.at(-1)!) : null };
}

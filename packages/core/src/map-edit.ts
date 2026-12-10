import { takeBalances, verifyTurn, ConservationError } from "./audit.js";
import { applyProvinceMarkets, bindRailwayPaths } from "./control.js";
import type { Amounts, Id, MarketZone, TransportLink } from "./domain.js";
import { facilityCapacity, infrastructureMonth, transportLinkCapacity } from "./infrastructure.js";
import type { Journal, LedgerEntry } from "./ledger.js";
import { passageBlocker, type PassageBlocker } from "./logistics.js";
import {
  auditMapTopology, bindingProvinces, connectedProvinces, controlAt, createMapIndex, findMapPath, intersectsBounds,
  linkPathIssues, mapDefectKinds, mergeMapTopology, neighboringAssignment, sortedProvinces, topologyDelta,
  type MapEndpoint, type MapFinding, type MapIndex, type RouteMode, type TopologyDelta,
} from "./map-topology.js";
import { canonicalizeJson, compareIds, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import type { Bounds, FacilityRevision, MapTopology, ProvinceControl, RiverSegment, StatRegion, TransportFacility, TransportLinkBinding } from "./spatial.js";
import { copyWorld, economicTick, lookup, orderedValues } from "./state.js";
import { transportCommitments } from "./transport-records.js";
import { validateOpening } from "./validate.js";
import { firstFreightDay, type Vessel, type Voyage, type WaterborneNetwork, type Waterway } from "./waterborne.js";

export * from "./map-topology.js";

export type ProvinceSelector =
  | { kind: "provinces"; province_ids: readonly number[] }
  | { kind: "states"; state_ids: readonly number[]; include_unassigned?: boolean | undefined; only_unassigned?: boolean | undefined }
  | { kind: "zone"; market_zone_id: Id }
  | { kind: "country"; country_id: Id }
  | { kind: "bbox"; bounds: Bounds; country_id?: Id | undefined }
  | { kind: "enclosed_holes"; country_ids?: readonly Id[] | undefined; min_neighbor_ratio?: number | undefined }
  | { kind: "component"; market_zone_id: Id; component_rank: number }
  | { kind: "protrusions"; market_zone_id: Id; max_same_neighbors?: number | undefined; min_other_neighbors?: number | undefined };

type ProvinceOperation = { selector: ProvinceSelector; max_provinces?: number | undefined };
type EntityPolicy = "reject" | "cascade_with_transfer";
export type MapEditOperation =
  | (ProvinceOperation & { kind: "assign_provinces"; owner_id?: Id | undefined; controller_id?: Id | undefined;
    market_zone_id?: Id | undefined; stat_region_id?: Id | null | undefined; infer_from_neighbors?: boolean | undefined;
    entity_policy?: EntityPolicy | undefined })
  | (ProvinceOperation & { kind: "unassign_provinces"; anchor_guard?: "reject" | "relocate" | undefined })
  | (ProvinceOperation & { kind: "reassign_zone"; market_zone_id: Id; owner_id?: Id | undefined; controller_id?: Id | undefined;
    entity_policy?: EntityPolicy | undefined })
  | { kind: "upsert_market_zone"; market_zone_id: Id; name: string; country_id: Id; currency: Id;
    exchange_rate?: number | undefined; prices?: Amounts | undefined }
  | { kind: "merge_market_zones"; source_zone_id: Id; target_zone_id: Id }
  | { kind: "upsert_stat_region"; stat_region_id: Id; name: string; evidence_level: StatRegion["evidence_level"]; source: string;
    selector?: ProvinceSelector | undefined; max_provinces?: number | undefined }
  | { kind: "delete_stat_region"; stat_region_id: Id }
  | { kind: "upsert_river_segment"; river: RiverSegment }
  | { kind: "upsert_transport_facility"; facility: Omit<TransportFacility, "revisions">; revision: FacilityRevision }
  | { kind: "configure_waterborne"; epoch_day: number }
  | { kind: "set_waterborne_port"; port_id: Id; berths: number; storage_limit?: number | undefined }
  | { kind: "upsert_waterway"; waterway: Waterway }
  | { kind: "upsert_vessel"; vessel: Vessel }
  | { kind: "set_vessel_service"; vessel_id: Id; out_of_service: boolean }
  | { kind: "upsert_voyage_candidate"; voyage: Pick<Voyage, "id" | "vessel_id" | "link_id" | "departure_day" |
    "expected_load" | "minimum_load" | "markup" | "use_cost" | "expenses"> & { public_service?: boolean | undefined } }
  | { kind: "bind_transport_link"; link_id: Id; province_chain?: readonly number[] | undefined; railway_ids?: readonly Id[] | undefined;
    auto_route?: { mode: RouteMode; prefer_rail?: boolean | undefined; from?: MapEndpoint | undefined; to?: MapEndpoint | undefined } | undefined;
    through_province_ids?: readonly number[] | undefined; allowed_controller_ids?: readonly Id[] | undefined;
    required_controller_ids?: Readonly<Record<string, Id>> | undefined; mandate_id?: Id | null | undefined }
  | { kind: "relocate_anchor"; entity_type: "node" | "military_force"; entity_id: Id; province_id: number;
    entity_policy?: EntityPolicy | undefined };

export interface MapEditChange {
  reason: string;
  evidence: string;
  operations: readonly MapEditOperation[];
}

export type MapEditCode =
  | "ERR_MAP_SUBSTRATE_REQUIRED" | "ERR_MAP_ENTITY_ANCHORED" | "ERR_MAP_ZONE_COUNTRY_MISMATCH"
  | "ERR_MAP_NONCONTIGUOUS_PATH" | "ERR_MAP_WATER_PROVINCE" | "ERR_MAP_CAP_EXCEEDED"
  | "ERR_MAP_UNKNOWN_REFERENCE" | "ERR_MAP_EMPTY_SELECTION" | "ERR_MAP_VALIDATION" | "ERR_MAP_CONSERVATION" | "ERR_MAP_NO_CHANGE";

export interface MapEditBlocker {
  code: MapEditCode;
  op_index: number | null;
  message: string;
  province_ids?: number[];
  entity_ids?: Id[];
  suggested_fix: string;
}

export class MapEditError extends Error {
  constructor(readonly blocker: MapEditBlocker, readonly diff_summary?: MapEditSummary) {
    super(blocker.message);
    this.name = "MapEditError";
  }
}

type Updates<T> = readonly (readonly [Id, T | null])[];
export interface ResolvedMapPatch {
  readonly substrate_id: Id;
  readonly controls: Updates<ProvinceControl>;
  readonly regions: Updates<StatRegion>;
  readonly zones: Updates<MarketZone>;
  readonly links: Updates<TransportLink>;
  readonly bindings: Updates<TransportLinkBinding>;
  readonly nodes: readonly (readonly [Id, number | null, Id])[];
  readonly forces: readonly (readonly [Id, number | null])[];
  readonly invoices?: NonNullable<WorldState["monetary"]>["invoices"];
  readonly regulation: Updates<NonNullable<WorldState["state_economy"]>[Id]["regulation"]>;
  readonly infrastructure?: NonNullable<NonNullable<WorldState["overlay"]>["infrastructure"]>;
  readonly waterborne?: WaterborneNetwork;
  readonly infrastructure_delta?: { readonly rivers?: Updates<RiverSegment>; readonly facilities?: Updates<TransportFacility> };
  readonly waterborne_delta?: { readonly epoch_day?: number; readonly waterways: Updates<Waterway>; readonly vessels: Updates<Vessel>;
    readonly voyages: Updates<Voyage>; readonly berths: Updates<number>; readonly storage?: Updates<number> };
}

type Transfer = Extract<LedgerEntry, { type: "flow" }>;
interface PassageStatus { passable: boolean; blocker: PassageBlocker | null }
export interface MapEditSummary {
  provinces: { added: number; removed: number; changed: number; ids: number[] };
  affected: { nodes: Id[]; accounts: Id[]; units: Id[]; forces: Id[]; links: Id[]; markets: Id[]; stat_regions: Id[] };
  defects: {
    before: Record<string, number>; after: Record<string, number>;
    resolved: MapFinding[]; introduced: MapFinding[];
  };
  passages: { link_id: Id; before: PassageStatus; after: PassageStatus }[];
  infrastructure?: {
    rivers: Id[];
    facilities: Id[];
    capacity_changes: { link_id: Id; before: number; after: number }[];
    resource_changes: { facility_id: Id; month: number; before: number | null; after: number | null }[];
    cargo: Id[];
  };
  waterborne?: { ports: Id[]; waterways: Id[]; vessels: Id[]; voyages: Id[]; cargo: Id[];
    berth_changes: { port_id: Id; before: number | null; after: number | null }[];
    storage_changes: { port_id: Id; before: number | null; after: number | null }[] };
  inventory_transfers: Transfer[];
  conservation: Amounts;
}

function different(left: unknown, right: unknown) {
  return canonicalizeJson(left ?? null) !== canonicalizeJson(right ?? null);
}

function changes<T>(a: Readonly<Record<Id, T>>, b: Readonly<Record<Id, T>>): (readonly [Id, T | null])[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(compareIds).flatMap(id =>
    different(lookup(a, id), lookup(b, id)) ? [[id, lookup(b, id) ?? null] as const] : []);
}

function write<T>(table: Record<Id, T>, id: Id, value: T) {
  Object.defineProperty(table, id, { value, enumerable: true, writable: true, configurable: true });
}

function applyUpdates<T>(table: Record<Id, T>, updates: Updates<T>) {
  for (const [id, value] of updates) {
    if (value === null) delete table[id];
    else write(table, id, structuredClone(value));
  }
}

function fail(code: MapEditCode, message: string, suggested_fix: string, op_index: number | null,
  details: Pick<MapEditBlocker, "province_ids" | "entity_ids"> = {}, summary?: MapEditSummary): never {
  throw new MapEditError({ code, message, suggested_fix, op_index, ...details }, summary);
}

const withProvinces = (ids: number[]) => ({ province_ids: ids });
const withEntities = (ids: Id[]) => ({ entity_ids: ids });
const requireSubstrate = (index: MapIndex, op: number | null, full = true) => {
  if (full ? !index.full : !index.hasTopology) fail("ERR_MAP_SUBSTRATE_REQUIRED", "当前操作缺少省份几何或拓扑",
    "使用 WORLDSIM_MAP_SUBSTRATE 挂载与剧本匹配的底图。", op);
};

export function selectMapProvinces(world: CanonicalWorldSnapshot, index: MapIndex, selector: ProvinceSelector, op: number | null = null): number[] {
  const controls = Object.entries(world.overlay?.province_controls ?? {});
  switch (selector.kind) {
    case "provinces": return sortedProvinces(selector.province_ids);
    case "states": {
      requireSubstrate(index, op);
      const selected = selector.state_ids.flatMap(id => {
        const state = index.states.get(id);
        if (!state) return fail("ERR_MAP_UNKNOWN_REFERENCE", "未知州 " + id, "检查州编号。", op);
        return state.province_ids.filter(province => index.provinces.get(province)?.kind === "land");
      });
      return sortedProvinces(selected.filter(id => selector.only_unassigned ? !controlAt(world, id) :
        selector.include_unassigned || controlAt(world, id)));
    }
    case "zone": return sortedProvinces(controls.flatMap(([id, control]) => control.market_zone_id === selector.market_zone_id ? [Number(id)] : []));
    case "country": return sortedProvinces(controls.flatMap(([id, control]) => control.owner_id === selector.country_id ? [Number(id)] : []));
    case "bbox": {
      requireSubstrate(index, op);
      if (selector.bounds[0] > selector.bounds[2] || selector.bounds[1] > selector.bounds[3]) {
        fail("ERR_MAP_VALIDATION", "边界框坐标颠倒", "按西、北、东、南填写边界框。", op);
      }
      return sortedProvinces([...index.provinces.values()].flatMap(shape =>
        shape.kind === "land" && shape.bounds && intersectsBounds(shape.bounds, selector.bounds) &&
        (!selector.country_id || controlAt(world, shape.id)?.owner_id === selector.country_id) ? [shape.id] : []));
    }
    case "enclosed_holes":
      requireSubstrate(index, op);
      return sortedProvinces(auditMapTopology(world, index, { kinds: ["enclosed_holes"],
        country_ids: selector.country_ids, min_neighbor_ratio: selector.min_neighbor_ratio ?? 1 }).flatMap(row => row.province_ids));
    case "protrusions":
      requireSubstrate(index, op, false);
      return sortedProvinces(auditMapTopology(world, index, { kinds: ["border_protrusions"], market_zone_ids: [selector.market_zone_id],
        max_same_neighbors: selector.max_same_neighbors, min_other_neighbors: selector.min_other_neighbors }).flatMap(row => row.province_ids));
    case "component": {
      requireSubstrate(index, op, false);
      const ids = selectMapProvinces(world, index, { kind: "zone", market_zone_id: selector.market_zone_id }, op);
      return connectedProvinces(index, ids)[selector.component_rank] ?? [];
    }
  }
}

function finalWorld(snapshot: CanonicalWorldSnapshot, patch: ResolvedMapPatch, topology?: MapTopology) {
  const world = copyWorld(snapshot);
  if (!world.overlay || world.overlay.substrate_id !== patch.substrate_id) {
    fail("ERR_MAP_SUBSTRATE_REQUIRED", "补丁底图与快照不匹配", "在配套底图的分支上重新预览。", null);
  }
  const opening = takeBalances(world);
  applyUpdates(world.overlay.province_controls, patch.controls);
  applyUpdates(world.overlay.stat_regions, patch.regions);
  applyUpdates(world.overlay.transport_link_bindings, patch.bindings);
  if (patch.infrastructure) world.overlay.infrastructure = structuredClone(patch.infrastructure);
  if (patch.waterborne) world.waterborne = structuredClone(patch.waterborne);
  if (patch.infrastructure_delta) {
    const delta = patch.infrastructure_delta;
    const register = world.overlay.infrastructure ??= { schema_version: 1 };
    if (delta.rivers) applyUpdates(register.rivers ??= {}, delta.rivers);
    if (delta.facilities) applyUpdates(register.facilities ??= {}, delta.facilities);
  }
  if (patch.waterborne_delta) {
    const delta = patch.waterborne_delta;
    const fleet = world.waterborne ??= { schema_version: 1, epoch_day: delta.epoch_day!, waterways: {}, vessels: {}, voyages: {}, berths: {} };
    applyUpdates(fleet.waterways, delta.waterways);
    applyUpdates(fleet.vessels, delta.vessels);
    applyUpdates(fleet.voyages, delta.voyages);
    applyUpdates(fleet.berths, delta.berths);
    if (delta.storage) applyUpdates(fleet.storage ??= {}, delta.storage);
  }
  applyUpdates(world.market_zones, patch.zones);
  applyUpdates(world.transport_links, patch.links);
  for (const [id, province, market] of patch.nodes) {
    world.nodes[id]!.province_id = province;
    world.nodes[id]!.market_zone_id = market;
  }
  for (const [id, province] of patch.forces) world.military_forces[id]!.province_id = province;
  if (patch.invoices && world.monetary) world.monetary.invoices = structuredClone(patch.invoices);
  for (const [country, regulation] of patch.regulation) if (regulation) world.state_economy![country]!.regulation = structuredClone(regulation);
  const journal: Journal = [];
  try {
    applyProvinceMarkets(world, journal, true);
    bindRailwayPaths(world, topology);
    validateOpening(world);
    return { snapshot: world, inventory_transfers: journal.filter((entry): entry is Transfer => entry.type === "flow"),
      conservation: verifyTurn(world, opening, journal) };
  } catch (error) {
    if (error instanceof ConservationError) fail("ERR_MAP_CONSERVATION", error.message, "核对涉及的账户、库存及跨区迁移。", null);
    fail("ERR_MAP_VALIDATION", error instanceof Error ? error.message : "地图期初校验失败",
      "核对市场币种、经济主体与通道引用。", null);
  }
}

export function replayMapPatch(snapshot: CanonicalWorldSnapshot, patch: ResolvedMapPatch, topology?: MapTopology) {
  return finalWorld(snapshot, patch, topology);
}

interface PendingAnchor {
  index: number;
  allowTransfer: boolean;
  allowRelocate: boolean;
}

function makePatch(before: CanonicalWorldSnapshot, draft: WorldState): ResolvedMapPatch {
  const opening = copyWorld(before);
  const a = opening.overlay!;
  const b = draft.overlay!;
  const oldFleet = opening.waterborne;
  const fleet = draft.waterborne;
  return {
    substrate_id: a.substrate_id,
    controls: changes(a.province_controls, b.province_controls).sort(([a], [b]) => Number(a) - Number(b)),
    regions: changes(a.stat_regions, b.stat_regions),
    zones: changes(opening.market_zones, draft.market_zones),
    links: changes(opening.transport_links, draft.transport_links),
    bindings: changes(a.transport_link_bindings, b.transport_link_bindings),
    ...(b.infrastructure && different(a.infrastructure, b.infrastructure) ? { infrastructure_delta: {
      ...(b.infrastructure.rivers ? { rivers: changes(a.infrastructure?.rivers ?? {}, b.infrastructure.rivers) } : {}),
      ...(b.infrastructure.facilities ? { facilities: changes(a.infrastructure?.facilities ?? {}, b.infrastructure.facilities) } : {}),
    } } : {}),
    ...(fleet && different(oldFleet, fleet) ? { waterborne_delta: {
      ...(!oldFleet ? { epoch_day: fleet.epoch_day } : {}),
      waterways: changes(oldFleet?.waterways ?? {}, fleet.waterways),
      vessels: changes(oldFleet?.vessels ?? {}, fleet.vessels),
      voyages: changes(oldFleet?.voyages ?? {}, fleet.voyages),
      berths: changes(oldFleet?.berths ?? {}, fleet.berths),
      ...(fleet.storage ? { storage: changes(oldFleet?.storage ?? {}, fleet.storage) } : {}),
    } } : {}),
    nodes: orderedValues(draft.nodes).flatMap(node => {
      const old = opening.nodes[node.id]!;
      return old.province_id !== node.province_id || old.market_zone_id !== node.market_zone_id
        ? [[node.id, node.province_id, node.market_zone_id] as const] : [];
    }),
    forces: orderedValues(draft.military_forces).flatMap(force => opening.military_forces[force.id]!.province_id !== force.province_id
      ? [[force.id, force.province_id] as const] : []),
    ...(different(opening.monetary?.invoices, draft.monetary?.invoices) && draft.monetary?.invoices
      ? { invoices: draft.monetary.invoices } : {}),
    regulation: changes(Object.fromEntries(Object.entries(opening.state_economy ?? {}).map(([id, state]) => [id, state.regulation])),
      Object.fromEntries(Object.entries(draft.state_economy ?? {}).map(([id, state]) => [id, state.regulation]))),
  };
}

function summarize(before: CanonicalWorldSnapshot, result: ReturnType<typeof finalWorld>, patch: ResolvedMapPatch, index: MapIndex): MapEditSummary {
  const after = result.snapshot;
  const was = auditMapTopology(before, index);
  const now = auditMapTopology(after, index);
  const key = (finding: MapFinding) => finding.kind + "/" + finding.key;
  const oldKeys = new Set(was.map(key));
  const newKeys = new Set(now.map(key));
  const counts = (findings: readonly MapFinding[]) => Object.fromEntries(mapDefectKinds.map(kind =>
    [kind, findings.reduce((total, finding) => total + Number(finding.kind === kind), 0)]));
  const affected = {
    nodes: orderedValues(after.nodes).filter(node => different(node, before.nodes[node.id])).map(node => node.id),
    accounts: orderedValues(after.actors).filter(actor => actor.market_zone_id !== before.actors[actor.id]?.market_zone_id).map(actor => actor.id),
    units: orderedValues(after.units).filter(unit => unit.market_zone_id !== before.units[unit.id]?.market_zone_id).map(unit => unit.id),
    forces: patch.forces.map(([id]) => id),
    links: [] as Id[],
    markets: [...new Set([...patch.zones.map(([id]) => id), ...patch.controls.flatMap(([id, control]) =>
      [control?.market_zone_id ?? [], controlAt(before, Number(id))?.market_zone_id ?? []]).flat()])].sort(compareIds),
    stat_regions: patch.regions.map(([id]) => id),
  };
  const touched = new Set(patch.controls.map(([id]) => Number(id)));
  const editedLinks = new Set([...patch.bindings, ...patch.links].map(([id]) => id));
  let infrastructure: MapEditSummary["infrastructure"];
  if (patch.infrastructure || patch.infrastructure_delta) {
    const old = before.overlay!.infrastructure;
    const next = after.overlay!.infrastructure;
    const rivers = changes(old?.rivers ?? {}, next?.rivers ?? {}).map(([id]) => id);
    const facilities = changes(old?.facilities ?? {}, next?.facilities ?? {}).map(([id]) => id);
    const affectedLinks = new Set(facilities.flatMap(id => [
      ...old?.facilities?.[id]?.link_ids ?? [], ...next?.facilities?.[id]?.link_ids ?? [],
    ]));
    for (const id of affectedLinks) editedLinks.add(id);
    const month = infrastructureMonth(after);
    const promises = transportCommitments(before, month);
    const resource_changes = facilities.flatMap(facility_id => {
      const previous = old?.facilities?.[facility_id];
      const current = next?.facilities?.[facility_id];
      const months = new Set([month, ...[...previous?.revisions ?? [], ...current?.revisions ?? []]
        .map(row => row.effective_from_month).filter(period => period >= month),
      ...promises.filter(row => row.resource === "facility" && row.resource_id === facility_id).map(row => row.month)]);
      return [...months].sort((left, right) => left - right).flatMap(period => {
        const was = previous ? facilityCapacity(previous, period) : null;
        const becomes = current ? facilityCapacity(current, period) : null;
        return was === becomes ? [] : [{ facility_id, month: period, before: was, after: becomes }];
      });
    });
    const changed = new Set(resource_changes.map(row => JSON.stringify([row.facility_id, row.month])));
    const cargo = [...new Set(promises.filter(row => row.resource === "facility" && changed.has(JSON.stringify([row.resource_id, row.month])))
      .map(row => row.batch_id))].sort(compareIds);
    infrastructure = { rivers, facilities, resource_changes, cargo, capacity_changes: [...affectedLinks].sort(compareIds).map(link_id => ({
      link_id, before: transportLinkCapacity(before, link_id), after: transportLinkCapacity(after, link_id),
    })) };
  }
  let waterborne: MapEditSummary["waterborne"];
  const oldFleet = before.waterborne;
  const fleet = after.waterborne;
  if (fleet && (patch.waterborne || patch.waterborne_delta || infrastructure || editedLinks.size || touched.size)) {
    const ports = new Set<Id>([...Object.keys(fleet.berths).filter(id =>
      fleet.berths[id] !== oldFleet?.berths[id] || fleet.storage?.[id] !== oldFleet?.storage?.[id]),
      ...infrastructure?.facilities.filter(id => lookup(fleet.berths, id) !== undefined) ?? []]);
    const waterways = new Set<Id>(Object.keys(fleet.waterways).filter(id => {
      const link = after.transport_links[id]!;
      return different(fleet.waterways[id], oldFleet?.waterways[id]) || editedLinks.has(id) ||
        ports.has(link.load_facility_id!) || ports.has(link.unload_facility_id!) ||
        after.overlay?.transport_link_bindings[id]?.province_chain.some(province => touched.has(province));
    }));
    const vessels = new Set<Id>(Object.keys(fleet.vessels).filter(id => different(fleet.vessels[id], oldFleet?.vessels[id])));
    const voyages = new Set<Id>(Object.values(fleet.voyages).filter(row =>
      different(row, oldFleet?.voyages[row.id]) || (["candidate", "committed", "sailing"].includes(row.stage) &&
      (vessels.has(row.vessel_id) || waterways.has(row.link_id)))).map(row => row.id));
    for (const id of voyages) {
      const voyage = fleet.voyages[id]!;
      vessels.add(voyage.vessel_id);
      waterways.add(voyage.link_id);
    }
    for (const id of waterways) {
      const link = after.transport_links[id]!;
      ports.add(link.load_facility_id!);
      ports.add(link.unload_facility_id!);
      editedLinks.add(id);
    }
    const cargo = new Set<Id>();
    for (const batch of [...Object.values(after.freight_reservations ?? {}).map(item => item.batch),
      ...Object.values(after.transport_links).flatMap(link => link.in_transit)]) {
      const journey = batch.journey;
      if (!journey) continue;
      const owedUnload = journey.current_holding_location.kind === "link" ? journey.legs[journey.next_leg - 1] : undefined;
      const activeLegs = [...(owedUnload ? [owedUnload] : []), ...journey.legs.slice(journey.next_leg)];
      if (activeLegs.some(leg => leg.voyage_id && (voyages.has(leg.voyage_id) || waterways.has(leg.link_id)))) cargo.add(batch.batch_id);
    }
    if (ports.size || waterways.size || vessels.size || voyages.size || patch.waterborne || patch.waterborne_delta) waterborne = {
      ports: [...ports].sort(compareIds), waterways: [...waterways].sort(compareIds), vessels: [...vessels].sort(compareIds),
      voyages: [...voyages].sort(compareIds), cargo: [...cargo].sort(compareIds),
      berth_changes: [...ports].sort(compareIds).flatMap(port_id => {
        const before = oldFleet?.berths[port_id] ?? null, after = fleet.berths[port_id] ?? null;
        return before === after ? [] : [{ port_id, before, after }];
      }),
      storage_changes: [...ports].sort(compareIds).flatMap(port_id => {
        const before = oldFleet?.storage?.[port_id] ?? null, after = fleet.storage?.[port_id] ?? null;
        return before === after ? [] : [{ port_id, before, after }];
      }),
    };
  }
  const legacyPaths = Object.fromEntries(Object.entries(before.overlay!.transport_link_bindings).map(([id, binding]) =>
    [id, binding.railway_scope === "segments" ? binding : { ...binding, province_chain: [...new Set([
      ...binding.province_chain, ...binding.railway_ids.flatMap(rail => index.railways.get(rail)?.province_ids ?? []),
    ])] }]));
  const previousPassage = { ...before, overlay: { ...before.overlay!, transport_link_bindings: legacyPaths } };
  const passages = orderedValues(after.transport_links).flatMap(link => {
    const oldBinding = lookup(before.overlay!.transport_link_bindings, link.id);
    const newBinding = lookup(after.overlay!.transport_link_bindings, link.id);
    const oldBlocker = passageBlocker(previousPassage, link.id) ?? null;
    const newBlocker = passageBlocker(after, link.id) ?? null;
    if (!editedLinks.has(link.id) && !different(oldBlocker, newBlocker) &&
      (!oldBinding || !bindingProvinces(index, oldBinding).some(id => touched.has(id))) &&
      (!newBinding || !bindingProvinces(index, newBinding).some(id => touched.has(id)))) return [];
    affected.links.push(link.id);
    return [{ link_id: link.id, before: { passable: oldBlocker === null, blocker: oldBlocker },
      after: { passable: newBlocker === null, blocker: newBlocker } }];
  });
  return {
    provinces: { ids: [...touched], added: patch.controls.filter(([id, value]) => value && !controlAt(before, Number(id))).length,
      removed: patch.controls.filter(([, value]) => value === null).length,
      changed: patch.controls.filter(([id, value]) => value && controlAt(before, Number(id))).length },
    affected, passages,
    defects: { before: counts(was), after: counts(now),
      resolved: was.filter(row => !newKeys.has(key(row))), introduced: now.filter(row => !oldKeys.has(key(row))) },
    inventory_transfers: result.inventory_transfers, conservation: result.conservation,
    ...(infrastructure ? { infrastructure } : {}),
    ...(waterborne ? { waterborne } : {}),
  };
}

export function previewMapEdit(snapshot: CanonicalWorldSnapshot, operations: readonly MapEditOperation[], index: MapIndex, base?: MapTopology) {
  const draft = copyWorld(snapshot);
  const overlay = draft.overlay;
  if (!overlay) fail("ERR_MAP_SUBSTRATE_REQUIRED", "当前节点没有地图叠层", "选择已有地图叠层的剧本。", null);
  const pending = new Map<number, PendingAnchor>();
  const bindingsEdited = new Map<Id, number>();
  const relocated = new Map<string, number>();
  const infrastructureProvinces = new Set<number>();
  const explicitlyRemoved = new Map<number, number>();
  const countries = new Set([...Object.values(draft.market_zones).map(zone => zone.country_id),
    ...Object.values(overlay.province_controls).flatMap(control => [control.owner_id, control.controller_id])]);
  function land(id: number, op: number) {
    if (!Number.isSafeInteger(id) || id < 0) fail("ERR_MAP_VALIDATION", "无效省份编号", "提供非负整数省份编号。", op);
    const province = index.provinces.get(id);
    if (!province && !controlAt(draft, id)) {
      requireSubstrate(index, op);
      fail("ERR_MAP_UNKNOWN_REFERENCE", "未知省份 " + id, "从底图检索省份编号。", op, withProvinces([id]));
    }
    if (province && province.kind !== "land") fail("ERR_MAP_WATER_PROVINCE", "海域或湖泊不可登记实控 " + id,
      "选择陆地省份。海域可在通道路径内使用。", op, withProvinces([id]));
  }

  function select(selection: ProvinceOperation, op: number) {
    const ids = selectMapProvinces(draft, index, selection.selector, op);
    const limit = selection.max_provinces ?? 500;
    if (!ids.length) fail("ERR_MAP_EMPTY_SELECTION", "选择器未命中省份", "查询当前叠层并缩小或修订选择条件。", op);
    if (ids.length > limit) fail("ERR_MAP_CAP_EXCEEDED", `选中 ${ids.length} 省，超过上限 ${limit}`,
      "缩小选择范围，或核对覆盖范围后调高 max_provinces。", op);
    for (const id of ids) land(id, op);
    return ids;
  }

  function zone(id: Id, op: number) {
    return lookup(draft.market_zones, id) ?? fail("ERR_MAP_UNKNOWN_REFERENCE", "未知市场区 " + id,
      "指定已有市场区，或先新增该市场区。", op, withEntities([id]));
  }

  function recordLocations(provinces: readonly number[], op: number) {
    requireSubstrate(index, op, false);
    for (const province of provinces) {
      if (!index.provinces.has(province)) fail("ERR_MAP_UNKNOWN_REFERENCE", "设施或河段所在省份未见于底图",
        "核对底图省份编号。", op, withProvinces([province]));
      infrastructureProvinces.add(province);
    }
  }

  function changeControl(id: number, control: ProvinceControl, op: number, policy?: EntityPolicy) {
    if (!countries.has(control.owner_id) || !countries.has(control.controller_id) ||
      zone(control.market_zone_id, op).country_id !== control.controller_id) {
      fail("ERR_MAP_ZONE_COUNTRY_MISMATCH", "市场区须属于实控方，法定归属和实控方须已登记",
        "核对 owner_id、controller_id 和 market_zone_id。", op, withProvinces([id]));
    }
    if (control.stat_region_id !== null && !lookup(overlay!.stat_regions, control.stat_region_id)) {
      fail("ERR_MAP_UNKNOWN_REFERENCE", "未知统计区 " + control.stat_region_id, "先新增统计区或将 stat_region_id 设为 null。", op);
    }
    const before = controlAt(draft, id);
    if (before && (before.market_zone_id !== control.market_zone_id || before.owner_id !== control.owner_id ||
      before.controller_id !== control.controller_id)) {
      pending.set(id, { index: op, allowTransfer: policy === "cascade_with_transfer", allowRelocate: true });
    }
    write(overlay!.province_controls, String(id), control);
  }

  function merge(source: Id, target: Id, op: number) {
    const from = zone(source, op);
    const to = zone(target, op);
    if (source === target || from.country_id !== to.country_id || from.currency !== to.currency) {
      fail("ERR_MAP_ZONE_COUNTRY_MISMATCH", "合并须指定两个同国同币种市场区",
        "改选同一国家与同一币种的目标市场区。", op, withEntities([source, target]));
    }
    const remap = (id: Id) => id === source ? target : id;
    for (const [id, control] of Object.entries(overlay!.province_controls)) {
      if (control.market_zone_id === source) changeControl(Number(id), { ...control, market_zone_id: target }, op, "cascade_with_transfer");
    }
    for (const node of orderedValues(draft.nodes)) node.market_zone_id = remap(node.market_zone_id);
    for (const link of orderedValues(draft.transport_links)) {
      const changed = link.from_zone_id === source || link.to_zone_id === source;
      link.from_zone_id = remap(link.from_zone_id);
      link.to_zone_id = remap(link.to_zone_id);
      if (changed && link.from_zone_id === link.to_zone_id) {
        fail("ERR_MAP_NONCONTIGUOUS_PATH", "合并会产生通道自环 " + link.id,
          "改选无直接通道相连的市场区，保留在途货物及通道授权。", op, withEntities([link.id]));
      }
      for (const batch of link.in_transit) {
        batch.origin_zone = remap(batch.origin_zone);
        batch.target_zone = remap(batch.target_zone);
      }
    }
    to.prices = { ...from.prices, ...to.prices };
    to.price_caps = { ...from.price_caps, ...to.price_caps };
    for (const [good, priorities] of Object.entries(from.ration_tiers)) {
      write(to.ration_tiers, good, { ...priorities, ...lookup(to.ration_tiers, good) });
    }
    if (from.funded_shortfall) {
      to.funded_shortfall ??= {};
      for (const [good, amount] of Object.entries(from.funded_shortfall)) write(to.funded_shortfall, good,
        (lookup(to.funded_shortfall, good) ?? 0) + amount);
    }
    if (draft.monetary?.invoices) {
      const invoices = new Map<string, NonNullable<typeof draft.monetary.invoices>[number]>();
      for (const invoice of draft.monetary.invoices) {
        const adjusted = { ...invoice, from_zone: remap(invoice.from_zone), to_zone: remap(invoice.to_zone) };
        if (adjusted.from_zone === adjusted.to_zone) continue;
        const key = JSON.stringify([adjusted.from_zone, adjusted.to_zone, adjusted.good_id ?? null]);
        const prior = invoices.get(key);
        if (prior && different(prior, adjusted)) fail("ERR_MAP_VALIDATION", "合并后的跨区报价冲突",
          "选用报价条款一致的市场区。", op, withEntities([source, target]));
        invoices.set(key, adjusted);
      }
      draft.monetary.invoices = [...invoices.values()];
    }
    for (const state of Object.values(draft.state_economy ?? {})) {
      const regulation = state.regulation;
      if (regulation.wage_priority_zones?.includes(source)) regulation.wage_priority_zones = [...new Set(regulation.wage_priority_zones.map(remap))];
      const wage = lookup(regulation.minimum_wages, source);
      if (wage !== undefined) {
        write(regulation.minimum_wages, target, Math.max(lookup(regulation.minimum_wages, target) ?? 0, wage));
        delete regulation.minimum_wages[source];
      }
    }
    delete draft.market_zones[source];
  }

  operations.forEach((operation, i) => {
    switch (operation.kind) {
      case "assign_provinces": {
        const selected = select(operation, i);
        const assignments = selected.map(id => {
          const existing = controlAt(draft, id);
          const inferred = operation.infer_from_neighbors ? neighboringAssignment(draft, index, id,
            control => !operation.owner_id || control.owner_id === operation.owner_id) : undefined;
          const market = operation.market_zone_id ?? inferred?.market_zone_id ?? existing?.market_zone_id;
          const owner = operation.owner_id ?? inferred?.owner_id ?? existing?.owner_id;
          if (!market || !owner) fail("ERR_MAP_UNKNOWN_REFERENCE", "缺少法定归属或市场区，邻接归属无唯一多数",
            "显式指定 owner_id 和 market_zone_id，或缩小推断范围。", i, withProvinces([id]));
          return { owner_id: owner, market_zone_id: market,
            controller_id: operation.controller_id ?? inferred?.controller_id ?? zone(market, i).country_id,
            stat_region_id: operation.stat_region_id === undefined ? existing?.stat_region_id ?? null : operation.stat_region_id };
        });
        selected.forEach((id, index) => changeControl(id, assignments[index]!, i, operation.entity_policy));
        break;
      }
      case "unassign_provinces":
        for (const id of select(operation, i)) {
          if (!controlAt(draft, id)) continue;
          if (operation.anchor_guard !== "relocate") {
            const links = Object.entries(overlay.transport_link_bindings).filter(([, binding]) =>
              bindingProvinces(index, binding).includes(id)).map(([key]) => key);
            if (links.length) fail("ERR_MAP_ENTITY_ANCHORED", "省份锚定了运输通道",
              "设置 anchor_guard: relocate 并为受影响通道绑定新路径。", i, { ...withProvinces([id]), ...withEntities(links) });
          }
          pending.set(id, { index: i, allowTransfer: false, allowRelocate: operation.anchor_guard === "relocate" });
          explicitlyRemoved.set(id, i);
          delete overlay.province_controls[String(id)];
        }
        break;
      case "reassign_zone":
        for (const id of select(operation, i)) {
          const control = controlAt(draft, id);
          if (!control) fail("ERR_MAP_UNKNOWN_REFERENCE", "待改划省份未登记归属 " + id, "先执行 assign_provinces。", i, withProvinces([id]));
          changeControl(id, { ...control, owner_id: operation.owner_id ?? control.owner_id,
            controller_id: operation.controller_id ?? zone(operation.market_zone_id, i).country_id,
            market_zone_id: operation.market_zone_id }, i, operation.entity_policy);
        }
        break;
      case "upsert_market_zone": {
        const id = operation.market_zone_id;
        const before = lookup(draft.market_zones, id);
        if (!countries.has(operation.country_id)) fail("ERR_MAP_UNKNOWN_REFERENCE", "市场区的国家未登记",
          "指定已存在的国家。", i, withEntities([operation.country_id]));
        if (before && (before.country_id !== operation.country_id || before.currency !== operation.currency)) {
          fail("ERR_MAP_ZONE_COUNTRY_MISMATCH", "既有市场区包含原币账簿和国家引用",
            "新增目标市场区，再显式迁移获准省份。", i, withEntities([id]));
        }
        const prices = operation.prices ?? before?.prices ?? {};
        if (Object.entries(prices).some(([good, price]) => !lookup(draft.commodities, good) || !Number.isFinite(price) || price <= 0)) {
          fail("ERR_MAP_VALIDATION", "市场标价引用未知商品或包含无效价格", "仅填写已登记商品的正数报价。", i, withEntities([id]));
        }
        const rate = operation.exchange_rate ?? before?.exchange_rate ?? lookup(draft.monetary?.rates ?? {}, operation.currency)?.rate ?? 1;
        if (!Number.isFinite(rate) || rate <= 0) fail("ERR_MAP_VALIDATION", "汇率须为正数", "检查 exchange_rate。", i);
        write(draft.market_zones, id, { price_caps: {}, ration_tiers: {}, price_history: [], ...before,
          id, name: operation.name, country_id: operation.country_id, currency: operation.currency, exchange_rate: rate, prices });
        break;
      }
      case "merge_market_zones": merge(operation.source_zone_id, operation.target_zone_id, i); break;
      case "upsert_stat_region": {
        const id = operation.stat_region_id;
        const old = lookup(overlay.stat_regions, id);
        if (operation.selector) {
          const provinces = new Set(select({ selector: operation.selector, max_provinces: operation.max_provinces }, i));
          for (const province of provinces) if (!controlAt(draft, province)) fail("ERR_MAP_UNKNOWN_REFERENCE",
            "统计区包含未归属省份", "先登记归属，或调整统计区选择器。", i, withProvinces([province]));
          for (const [key, control] of Object.entries(overlay.province_controls)) {
            if (provinces.has(Number(key))) control.stat_region_id = id;
            else if (control.stat_region_id === id) control.stat_region_id = null;
          }
        }
        write(overlay.stat_regions, id, { id, name: operation.name, evidence_level: operation.evidence_level, source: operation.source,
          province_ids: old?.province_ids ?? [] });
        break;
      }
      case "delete_stat_region":
        if (!lookup(overlay.stat_regions, operation.stat_region_id)) fail("ERR_MAP_UNKNOWN_REFERENCE", "待删除统计区不存在",
          "查询后指定有效的统计区编号。", i, withEntities([operation.stat_region_id]));
        delete overlay.stat_regions[operation.stat_region_id];
        for (const control of Object.values(overlay.province_controls)) {
          if (control.stat_region_id === operation.stat_region_id) control.stat_region_id = null;
        }
        break;
      case "upsert_river_segment": {
        const { river } = operation;
        recordLocations(river.province_ids, i);
        const infrastructure = overlay.infrastructure ??= { schema_version: 1 };
        const rivers = infrastructure.rivers ??= {};
        const prior = lookup(rivers, river.id);
        if (prior && river.version <= prior.version) fail("ERR_MAP_VALIDATION", "河段修订须使用更高版本",
          "读取现有河段版本后重新提交草稿。", i, withEntities([river.id]));
        write(rivers, river.id, structuredClone(river));
        break;
      }
      case "upsert_transport_facility": {
        const { facility, revision } = operation;
        recordLocations(facility.province_ids, i);
        const infrastructure = overlay.infrastructure ??= { schema_version: 1 };
        const facilities = infrastructure.facilities ??= {};
        const old = lookup(facilities, facility.id);
        if (revision.effective_from_month < infrastructureMonth(draft)) fail("ERR_MAP_VALIDATION",
          "设施的新修订须在当前或未来月份生效", "从更早的节点分支，或指定当前及未来的月份。", i, withEntities([facility.id]));
        write(facilities, facility.id, { ...structuredClone(facility),
          revisions: [...old?.revisions ?? [], structuredClone(revision)] });
        break;
      }
      case "configure_waterborne": {
        if (!draft.freight_network || (draft.waterborne && draft.waterborne.epoch_day !== operation.epoch_day)) fail("ERR_MAP_VALIDATION",
          "须启用实体运输，并沿用已登记的水运日历", "选用实体履约剧本并核对开局日期。", i);
        draft.waterborne ??= { schema_version: 1, epoch_day: operation.epoch_day, waterways: {}, vessels: {}, voyages: {}, berths: {} };
        break;
      }
      case "set_waterborne_port":
      case "upsert_waterway":
      case "upsert_vessel":
      case "set_vessel_service":
      case "upsert_voyage_candidate": {
        const fleet = draft.waterborne;
        if (!fleet) fail("ERR_MAP_VALIDATION", "当前剧本尚未登记水运日历", "在同一草稿先登记水运日历。", i);
        if (operation.kind === "set_waterborne_port") {
          write(fleet.berths, operation.port_id, operation.berths);
          if (operation.storage_limit !== undefined) write(fleet.storage ??= {}, operation.port_id, operation.storage_limit);
        } else if (operation.kind === "upsert_waterway") {
          const route = operation.waterway;
          if (different(route, lookup(fleet.waterways, route.id)) && Object.values(fleet.voyages).some(voyage =>
            voyage.link_id === route.id && voyage.stage !== "candidate" && voyage.stage !== "cancelled")) fail("ERR_MAP_VALIDATION",
            "航段已有承诺或履约记录", "登记新航段以保留历史通道。", i, withEntities([route.id]));
          write(fleet.waterways, route.id, structuredClone(route));
        } else if (operation.kind === "upsert_vessel") {
          const ship = operation.vessel;
          if (different(ship, lookup(fleet.vessels, ship.id)) && Object.values(fleet.voyages).some(voyage =>
            voyage.vessel_id === ship.id && voyage.stage !== "candidate" && voyage.stage !== "cancelled")) fail("ERR_MAP_VALIDATION",
            "船舶已有承诺或履约记录", "使用船舶工况操作，船位沿航次更新。", i, withEntities([ship.id]));
          write(fleet.vessels, ship.id, structuredClone(ship));
        } else if (operation.kind === "set_vessel_service") {
          const ship = lookup(fleet.vessels, operation.vessel_id);
          if (!ship) fail("ERR_MAP_UNKNOWN_REFERENCE", "船舶未登记", "查询船舶台账。", i, withEntities([operation.vessel_id]));
          ship.out_of_service = operation.out_of_service;
        } else {
          const { public_service, ...data } = operation.voyage;
          const previous = lookup(fleet.voyages, data.id);
          const nextDay = firstFreightDay(fleet.epoch_day, economicTick(draft) + 1);
          if ((previous && previous.stage !== "candidate") || data.departure_day < nextDay) fail("ERR_MAP_VALIDATION",
            "仅可修改尚未承诺且未过期的候选班次", "已承诺航次通过运营命令取消。", i, withEntities([data.id]));
          write(fleet.voyages, data.id, { ...structuredClone(data), stage: "candidate",
            ...(public_service === undefined ? {} : { public_service }) });
        }
        break;
      }
      case "bind_transport_link": {
        requireSubstrate(index, i, false);
        const id = operation.link_id;
        const link = lookup(draft.transport_links, id);
        if (!link) fail("ERR_MAP_UNKNOWN_REFERENCE", "未知通道 " + id, "从地图摘要或通道审计取得编号。", i, withEntities([id]));
        const prior = lookup(overlay.transport_link_bindings, id);
        const route = operation.auto_route;
        const endpoint = (market_zone_id: Id, province_id: number | undefined): MapEndpoint =>
          province_id !== undefined && controlAt(draft, province_id)?.market_zone_id === market_zone_id
            ? { province_id } : { market_zone_id };
        const result = route ? findMapPath(draft, index, route.from ?? endpoint(link.from_zone_id, prior?.province_chain[0]),
          route.to ?? endpoint(link.to_zone_id, prior?.province_chain.at(-1)), route.mode, route.prefer_rail, true) : undefined;
        if (result && !result.reachable) fail("ERR_MAP_NONCONTIGUOUS_PATH", "自动寻路失败 " + result.reason,
          "核对起止点、地图覆盖和路径模式。", i, withEntities([id]));
        const path = operation.province_chain ?? result?.province_chain ?? prior?.province_chain;
        if (!path || Boolean(operation.province_chain && route)) fail("ERR_MAP_NONCONTIGUOUS_PATH",
          "须指定一种路径来源", "提供 province_chain 或 auto_route。", i, withEntities([id]));
        const allowed = operation.allowed_controller_ids ?? prior?.allowed_controller_ids;
        const required = operation.required_controller_ids ?? prior?.required_controller_ids;
        if ((allowed ?? []).some(country => !countries.has(country)) || Object.values(required ?? {}).some(country => !countries.has(country))) {
          fail("ERR_MAP_UNKNOWN_REFERENCE", "通行条件引用未登记的实控国", "核对允许或必需的实控国编号。", i, withEntities([id]));
        }
        write(overlay.transport_link_bindings, id, { railway_ids: [...new Set(operation.railway_ids ?? result?.railway_ids ??
          (operation.province_chain ? [] : prior?.railway_ids ?? []))].sort(compareIds),
          railway_scope: "segments", province_chain: [...path], through_province_ids: sortedProvinces(operation.through_province_ids ??
            prior?.through_province_ids ?? []), mandate_id: operation.mandate_id === undefined ? prior?.mandate_id ?? null : operation.mandate_id,
          ...(allowed ? { allowed_controller_ids: [...new Set(allowed)].sort(compareIds) } : {}),
          ...(required ? { required_controller_ids: { ...required } } : {}) });
        bindingsEdited.set(id, i);
        break;
      }
      case "relocate_anchor": {
        const { entity_id: id, province_id: province, entity_type: type } = operation;
        land(province, i);
        const entity = type === "node" ? lookup(draft.nodes, id) : lookup(draft.military_forces, id);
        if (!entity) fail("ERR_MAP_UNKNOWN_REFERENCE", "未知锚定实体 " + id, "核对实体类型和编号。", i, withEntities([id]));
        const control = controlAt(draft, province);
        if (!control) fail("ERR_MAP_ENTITY_ANCHORED", "新锚点未登记归属", "先为目标省份登记归属。", i, withProvinces([province]));
        if (type === "node" && draft.nodes[id]!.market_zone_id !== control.market_zone_id &&
          operation.entity_policy !== "cascade_with_transfer") fail("ERR_MAP_ENTITY_ANCHORED", "重定位会跨市场区迁移节点",
          "改选本市场区锚点，或明确 cascade_with_transfer。", i, { ...withProvinces([province]), ...withEntities([id]) });
        if (entity.province_id !== province) relocated.set(type + "/" + id, i);
        entity.province_id = province;
        break;
      }
    }
  });

  const anchors = [
    ...orderedValues(draft.nodes).map(node => ({ type: "node", id: node.id, province: node.province_id, zone: node.market_zone_id,
      original: snapshot.nodes[node.id]?.province_id })),
    ...orderedValues(draft.military_forces).map(force => ({ type: "military_force", id: force.id, province: force.province_id, zone: null,
      original: snapshot.military_forces[force.id]?.province_id })),
  ];
  for (const { type, id, province, zone, original } of anchors) {
    const moved = relocated.get(type + "/" + id);
    const last = original != null ? pending.get(original) : undefined;
    if (moved === undefined && !last) continue;
    const previous = original == null ? undefined : controlAt(snapshot, original);
    const control = province === null ? undefined : controlAt(draft, province);
    const legalChange = previous && control && previous.owner_id !== control.owner_id;
    if (!control || (last && moved !== undefined && !last.allowRelocate) ||
      (last && moved === undefined && (legalChange || (type === "military_force" && previous?.controller_id !== control.controller_id) ||
        (zone && zone !== control.market_zone_id && !last.allowTransfer)))) {
      fail("ERR_MAP_ENTITY_ANCHORED", "地图改划仍影响锚定实体 " + id,
        "显式重定位实体。节点同国跨区可选择 cascade_with_transfer；撤销归属需声明 anchor_guard: relocate。", last?.index ?? moved ?? null,
        { ...withProvinces(sortedProvinces([original, province].filter((value): value is number => value != null))), ...withEntities([id]) });
    }
  }
  const memberships = new Map<Id, number[]>();
  for (const [key, control] of Object.entries(overlay.province_controls)) {
    if (control.stat_region_id === null) continue;
    if (!lookup(overlay.stat_regions, control.stat_region_id)) fail("ERR_MAP_UNKNOWN_REFERENCE", "省份引用未登记统计区",
      "补充统计区或清除省份引用。", null, withProvinces([Number(key)]));
    const group = memberships.get(control.stat_region_id) ?? [];
    group.push(Number(key));
    memberships.set(control.stat_region_id, group);
  }
  for (const region of Object.values(overlay.stat_regions)) region.province_ids = sortedProvinces(memberships.get(region.id) ?? []);
  const referenced = new Set([...Object.keys(overlay.province_controls).map(Number), ...infrastructureProvinces]);
  const rails = new Set<Id>();
  for (const [id, binding] of Object.entries(overlay.transport_link_bindings)) {
    const provinces = bindingProvinces(index, binding);
    const edited = bindingsEdited.get(id);
    for (const province of provinces) {
      const removed = explicitlyRemoved.get(province);
      if (removed !== undefined && !controlAt(draft, province)) fail("ERR_MAP_ENTITY_ANCHORED", "省份仍锚定通道 " + id,
        "在同一草稿中先为通道绑定新的连续路径。", removed, { ...withProvinces([province]), ...withEntities([id]) });
    }
    if (edited !== undefined) {
      const issues = linkPathIssues(draft, index, id);
      if (issues.length) fail("ERR_MAP_NONCONTIGUOUS_PATH", "通道绑定不符合完整性规则 " + issues.join("、"),
        "核对通道端点市场区、连续邻接、铁路区段和通行关口。", edited,
        { ...withProvinces(provinces), ...withEntities([id]) });
    }
    for (const province of provinces) referenced.add(province);
    for (const rail of binding.railway_ids) rails.add(rail);
  }
  const delta = topologyDelta(base, index, referenced, rails);
  const topology = delta.provinces.length || delta.railways.length ? mergeMapTopology(base, delta) : base;
  const patch = makePatch(snapshot, draft);
  if (![patch.controls, patch.regions, patch.zones, patch.links, patch.bindings, patch.nodes, patch.forces, patch.regulation]
    .some(updates => updates.length) && !patch.invoices && !patch.infrastructure_delta && !patch.waterborne_delta) fail("ERR_MAP_NO_CHANGE", "草稿没有产生地图变更",
    "核对当前叠层或调整操作。", null);
  const final = finalWorld(snapshot, patch, topology);
  const summary = summarize(snapshot, final, patch, index.provinces.size ? index : createMapIndex(topology));
  const introduced = summary.defects.introduced.filter(finding => finding.severity === "error");
  if (introduced.length) {
    const first = introduced[0]!;
    const operation = first.entity_ids?.map(id => bindingsEdited.get(id)).find(index => index !== undefined) ??
      first.province_ids.map(id => pending.get(id)?.index).find(index => index !== undefined);
    fail(first.kind === "link_path_integrity" ? "ERR_MAP_NONCONTIGUOUS_PATH" : "ERR_MAP_ENTITY_ANCHORED",
      "地图编辑新增引用缺陷 " + first.reason, "根据审计重新绑定通道或重定位实体。", operation ?? null,
      { ...withProvinces(first.province_ids), ...(first.entity_ids ? withEntities(first.entity_ids) : {}) }, summary);
  }
  return { snapshot: final.snapshot, resolved_patch: patch, topology_delta: delta, diff_summary: summary };
}

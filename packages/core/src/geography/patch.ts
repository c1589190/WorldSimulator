import { canonicalizeJson, compareIds, type CanonicalWorldSnapshot, type WorldState } from "../snapshot.js";
import { type Id } from "../domain.js";
import { lookup, copyWorld, orderedValues } from "../state.js";
import { type Updates, type MapEditCode, type MapEditBlocker, type MapEditSummary, MapEditError, type ProvinceSelector, type ResolvedMapPatch, type Transfer } from "./edit-types.js";
import { type MapIndex, sortedProvinces, controlAt, intersectsBounds, auditMapTopology, connectedProvinces } from "../map-topology.js";
import { type MapTopology } from "../spatial.js";
import { takeBalances, verifyTurn, ConservationError } from "../audit.js";
import { type Journal } from "../ledger.js";
import { applyProvinceMarkets, bindRailwayPaths } from "../control.js";
import { validateOpening } from "../validate.js";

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
    case "country": return sortedProvinces(controls.flatMap(([id, control]) => control.controller_id === selector.country_id ? [Number(id)] : []));
    case "bbox": {
      requireSubstrate(index, op);
      if (selector.bounds[0] > selector.bounds[2] || selector.bounds[1] > selector.bounds[3]) {
        fail("ERR_MAP_VALIDATION", "边界框坐标颠倒", "按西、北、东、南填写边界框。", op);
      }
      return sortedProvinces([...index.provinces.values()].flatMap(shape =>
        shape.kind === "land" && shape.bounds && intersectsBounds(shape.bounds, selector.bounds) &&
        (!selector.country_id || controlAt(world, shape.id)?.controller_id === selector.country_id) ? [shape.id] : []));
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

export { finalWorld, different, changes, fail, type PendingAnchor, requireSubstrate, withProvinces, withEntities, write, makePatch };

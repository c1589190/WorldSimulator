import type { Id } from "./domain.js";
import type { CanonicalWorldSnapshot } from "./snapshot.js";
import type { Bounds, MapSubstrate, MapTopology, ProvinceControl, ProvincePolygon, TransportLinkBinding } from "./spatial.js";
import { compareIds } from "./snapshot.js";
import { lookup, orderedValues } from "./state.js";

type TopologyProvince = MapTopology["provinces"][number];
export type IndexedProvince = TopologyProvince & Partial<Pick<ProvincePolygon, "name" | "state_id" | "bounds">>;
export type TopologyDelta = MapTopology;
export type RouteMode = "land" | "rail" | "maritime" | "mixed";
export type MapEndpoint = { province_id: number } | { market_zone_id: Id };

export const sortedProvinces = (ids: Iterable<number>) => [...new Set(ids)].sort((a, b) => a - b);

export function mergeMapTopology(base: MapTopology | undefined, delta: TopologyDelta): MapTopology {
  const provinces = new Map((base?.provinces ?? []).map(province => [province.id, province]));
  for (const province of delta.provinces) {
    const before = provinces.get(province.id);
    if (before && before.kind !== province.kind) throw new Error("地图拓扑地类与基表冲突 " + province.id);
    provinces.set(province.id, { id: province.id, kind: province.kind,
      neighbor_ids: sortedProvinces([...(before?.neighbor_ids ?? []), ...province.neighbor_ids]) });
  }
  const railways = new Map((base?.railways ?? []).map(rail => [rail.id, rail]));
  for (const rail of delta.railways) {
    const before = railways.get(rail.id);
    if (before && (before.province_ids.length !== rail.province_ids.length ||
      before.province_ids.some((id, i) => id !== rail.province_ids[i]))) throw new Error("铁路拓扑与基表冲突 " + rail.id);
    railways.set(rail.id, rail);
  }
  return { provinces: [...provinces.values()].sort((a, b) => a.id - b.id),
    railways: [...railways.values()].sort((a, b) => compareIds(a.id, b.id)) };
}

export function createMapIndex(topology?: MapTopology, substrate?: MapSubstrate) {
  const provinces = new Map<number, IndexedProvince>((substrate?.provinces ?? []).map(province => [
    province.id, { id: province.id, kind: province.kind, name: province.name, state_id: province.state_id,
      bounds: province.bounds, neighbor_ids: province.neighbor_ids },
  ]));
  for (const province of topology?.provinces ?? []) {
    if (!provinces.has(province.id)) provinces.set(province.id, province);
  }
  const neighbors = new Map([...provinces.keys()].map(id => [id, new Set<number>()]));
  for (const province of provinces.values()) for (const adjacent of province.neighbor_ids) {
    if (adjacent !== province.id && neighbors.has(adjacent)) {
      neighbors.get(province.id)!.add(adjacent);
      neighbors.get(adjacent)!.add(province.id);
    }
  }
  for (const [id, province] of provinces) provinces.set(id, { ...province, neighbor_ids: sortedProvinces(neighbors.get(id)!) });
  const railways = new Map([...(topology?.railways ?? []), ...(substrate?.railways ?? [])].map(rail => [rail.id, rail]));
  const railEdges = new Map<string, Id[]>();
  for (const { id, province_ids: path } of [...railways.values()].sort((a, b) => compareIds(a.id, b.id))) {
    for (let i = 1; i < path.length; i++) {
      const key = edgeKey(path[i - 1]!, path[i]!);
      const existing = railEdges.get(key);
      if (existing) existing.push(id);
      else railEdges.set(key, [id]);
    }
  }
  return { full: Boolean(substrate), hasTopology: Boolean(topology || substrate), provinces, railways, railEdges,
    states: new Map((substrate?.states ?? []).map(state => [state.id, state])) };
}
export type MapIndex = ReturnType<typeof createMapIndex>;

const edgeKey = (a: number, b: number) => a < b ? a + "/" + b : b + "/" + a;
export const controlAt = (world: CanonicalWorldSnapshot, id: number) => lookup(world.overlay?.province_controls ?? {}, String(id));

export function intersectsBounds(a: Bounds, b: Bounds): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

export function connectedProvinces(index: MapIndex, ids: Iterable<number>): number[][] {
  const remaining = new Set(sortedProvinces(ids));
  const groups: number[][] = [];
  for (const id of remaining) {
    const group = [id];
    remaining.delete(id);
    for (let i = 0; i < group.length; i++) for (const next of index.provinces.get(group[i]!)?.neighbor_ids ?? []) {
      if (remaining.delete(next)) group.push(next);
    }
    groups.push(sortedProvinces(group));
  }
  return groups.sort((a, b) => b.length - a.length || a[0]! - b[0]!);
}

export function neighborControls(world: CanonicalWorldSnapshot, index: MapIndex, province: number) {
  return (index.provinces.get(province)?.neighbor_ids ?? []).flatMap(id =>
    index.provinces.get(id)?.kind === "land" ? [{ id, control: controlAt(world, id) }] : []);
}

export function neighboringAssignment(world: CanonicalWorldSnapshot, index: MapIndex, province: number,
  accept: (control: Readonly<ProvinceControl>) => boolean) {
  const groups = new Map<string, { control: Readonly<ProvinceControl>; count: number }>();
  for (const { control } of neighborControls(world, index, province)) {
    if (!control || !accept(control)) continue;
    const key = JSON.stringify([control.owner_id, control.controller_id, control.market_zone_id]);
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { control, count: 1 });
  }
  const ranking = [...groups.values()].sort((a, b) => b.count - a.count);
  return ranking[0] && ranking[0].count > (ranking[1]?.count ?? 0) ? ranking[0].control : undefined;
}

/** 正向和反向边一并记录，既有基表始终保持只读。 */
export function topologyDelta(base: MapTopology | undefined, index: MapIndex, requiredIds: Iterable<number>,
  requiredRailways: Iterable<Id>): TopologyDelta {
  const current = new Map((base?.provinces ?? []).map(row => [row.id, row]));
  const required = new Set(requiredIds);
  const ids = new Set([...current.keys(), ...required]);
  const additions = new Map<number, Set<number>>();
  for (const id of required) {
    if (!current.has(id)) additions.set(id, new Set());
  }
  function add(id: number, next: number) {
    if (current.get(id)?.neighbor_ids.includes(next)) return;
    const neighbors = additions.get(id) ?? new Set();
    neighbors.add(next);
    additions.set(id, neighbors);
  }
  for (const id of required) for (const next of index.provinces.get(id)?.neighbor_ids ?? []) {
    if (ids.has(next)) { add(id, next); add(next, id); }
  }
  const knownRails = new Set((base?.railways ?? []).map(row => row.id));
  return { provinces: [...additions].sort(([a], [b]) => a - b).flatMap(([id, neighbors]) => {
    const shape = index.provinces.get(id);
    return shape ? [{ id, kind: shape.kind, neighbor_ids: sortedProvinces(neighbors) }] : [];
  }), railways: [...new Set(requiredRailways)].sort(compareIds).flatMap(id => {
    const rail = index.railways.get(id);
    return rail && !knownRails.has(id) ? [{ id, province_ids: rail.province_ids }] : [];
  }) };
}

function endpoints(world: CanonicalWorldSnapshot, endpoint: MapEndpoint) {
  if ("province_id" in endpoint) return [endpoint.province_id];
  return sortedProvinces(Object.entries(world.overlay?.province_controls ?? {}).filter(([, control]) =>
    control.market_zone_id === endpoint.market_zone_id).map(([id]) => Number(id)));
}

export type MapPath = {
  reachable: true; province_chain: number[]; railway_ids: Id[]; controller_ids: Id[]; unassigned_land_ids: number[]; cost: number;
} | { reachable: false; reason: "topology_unavailable" | "endpoint_unavailable" | "no_connected_path" };

type SearchStep = { id: number; maritime: boolean; cost: number; key: string };
class RouteQueue {
  readonly #items: SearchStep[] = [];
  #before(a: SearchStep, b: SearchStep) {
    return a.cost < b.cost || (a.cost === b.cost && (a.id < b.id || (a.id === b.id && !a.maritime && b.maritime)));
  }
  push(step: SearchStep) {
    const items = this.#items;
    let i = items.length;
    items.push(step);
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (!this.#before(step, items[parent]!)) break;
      items[i] = items[parent]!;
      i = parent;
    }
    items[i] = step;
  }
  pop() {
    const items = this.#items;
    const next = items[0];
    const last = items.pop();
    if (!last || !items.length) return next;
    let i = 0;
    while (i * 2 + 1 < items.length) {
      let child = i * 2 + 1;
      if (child + 1 < items.length && this.#before(items[child + 1]!, items[child]!)) child++;
      if (!this.#before(items[child]!, last)) break;
      items[i] = items[child]!;
      i = child;
    }
    items[i] = last;
    return next;
  }
}

export function findMapPath(world: CanonicalWorldSnapshot, index: MapIndex, from: MapEndpoint, to: MapEndpoint,
  mode: RouteMode = "land", preferRail = false, controlledLandOnly = false): MapPath {
  if (!index.hasTopology) return { reachable: false, reason: "topology_unavailable" };
  const usable = (id: number) => {
    const shape = index.provinces.get(id);
    if (shape?.kind === "land") return !controlledLandOnly || Boolean(controlAt(world, id));
    return shape?.kind === "sea" && (mode === "maritime" || mode === "mixed");
  };
  const starts = endpoints(world, from).filter(usable);
  const targets = new Set(endpoints(world, to).filter(usable));
  if (!starts.length || !targets.size) return { reachable: false, reason: "endpoint_unavailable" };
  const queue = new RouteQueue();
  const costs = new Map<string, number>();
  const previous = new Map<string, SearchStep>();
  function offer(id: number, maritime: boolean, cost: number, prior?: SearchStep) {
    const key = id + "/" + Number(maritime);
    if (cost >= (costs.get(key) ?? Infinity)) return;
    costs.set(key, cost);
    if (prior) previous.set(key, prior);
    queue.push({ id, key, maritime, cost });
  }
  for (const start of starts) offer(start, index.provinces.get(start)?.kind === "sea", 0);
  for (let step = queue.pop(); step; step = queue.pop()) {
    if (step.cost !== costs.get(step.key)) continue;
    if (targets.has(step.id) && (mode !== "maritime" || step.maritime)) {
      const chain: number[] = [];
      for (let current: SearchStep | undefined = step; current; current = previous.get(current.key)) chain.push(current.id);
      chain.reverse();
      const rails = chain.slice(1).flatMap((id, i) => index.railEdges.get(edgeKey(chain[i]!, id)) ?? []);
      return { reachable: true, province_chain: chain, railway_ids: [...new Set(rails)].sort(compareIds),
        controller_ids: [...new Set(chain.flatMap(id => controlAt(world, id)?.controller_id ?? []))].sort(compareIds),
        unassigned_land_ids: chain.filter(id => index.provinces.get(id)?.kind === "land" && !controlAt(world, id)), cost: step.cost };
    }
    for (const next of index.provinces.get(step.id)!.neighbor_ids) {
      if (!usable(next)) continue;
      const rail = index.railEdges.has(edgeKey(step.id, next));
      if (mode === "rail" && !rail) continue;
      // 海上路线的陆上段可连接港口和枢纽，但优先留在海上。
      const sea = index.provinces.get(next)?.kind === "sea";
      if (mode === "maritime" && step.maritime && !sea) {
        let prior: SearchStep | undefined = step;
        while (prior && prior.id !== next) prior = previous.get(prior.key);
        if (prior) continue;
      }
      const weight = mode === "maritime" && !sea ? 3 : preferRail && !rail ? 2 : 1;
      offer(next, step.maritime || sea, step.cost + weight, step);
    }
  }
  return { reachable: false, reason: "no_connected_path" };
}

export function bindingProvinces(index: MapIndex, binding: Readonly<{
  province_chain: readonly number[]; through_province_ids: readonly number[];
  railway_ids: readonly Id[]; railway_scope?: TransportLinkBinding["railway_scope"];
}>): number[] {
  return sortedProvinces([...binding.province_chain, ...binding.through_province_ids,
    ...(binding.railway_scope === "segments" ? [] : binding.railway_ids.flatMap(id => index.railways.get(id)?.province_ids ?? []))]);
}

export const mapDefectKinds = ["enclosed_holes", "disconnected_zones", "split_states", "border_protrusions",
  "link_path_integrity", "entity_anchor_integrity"] as const;
export type MapDefectKind = typeof mapDefectKinds[number];

export interface MapFinding {
  kind: MapDefectKind;
  key: string;
  severity: "warning" | "error";
  reason: string;
  province_ids: number[];
  country_ids: Id[];
  market_zone_ids: Id[];
  entity_ids?: Id[];
  state_id?: number;
  ratio?: number;
  component_rank?: number;
  suggested_ops: import("./map-edit.js").MapEditOperation[];
}

export interface MapAuditOptions {
  country_ids?: readonly Id[] | undefined;
  market_zone_ids?: readonly Id[] | undefined;
  kinds?: readonly MapDefectKind[] | undefined;
  min_neighbor_ratio?: number | undefined;
  max_same_neighbors?: number | undefined;
  min_other_neighbors?: number | undefined;
}

function countryIds(control: Readonly<ProvinceControl> | undefined): Id[] {
  return control ? [...new Set([control.owner_id, control.controller_id])] : [];
}

function provincesFinding(kind: MapDefectKind, key: string, reason: string, province_ids: number[],
  controls: readonly (Readonly<ProvinceControl> | undefined)[]): MapFinding {
  return { kind, key, reason, severity: "warning", province_ids,
    country_ids: [...new Set(controls.flatMap(countryIds))].sort(compareIds),
    market_zone_ids: [...new Set(controls.flatMap(control => control?.market_zone_id ?? []))].sort(compareIds), suggested_ops: [] };
}

export function linkPathIssues(world: CanonicalWorldSnapshot, index: MapIndex, id: Id): string[] {
  const link = lookup(world.transport_links, id);
  const binding = lookup(world.overlay?.transport_link_bindings ?? {}, id);
  if (!link) return ["unknown_link"];
  if (!binding) return ["missing_binding"];
  const path = binding.province_chain;
  const issues: string[] = [];
  if (path.length < 2 || path.length !== new Set(path).size) issues.push("invalid_chain");
  if (controlAt(world, path[0]!)?.market_zone_id !== link.from_zone_id ||
    controlAt(world, path.at(-1)!)?.market_zone_id !== link.to_zone_id) issues.push("endpoint_zone_mismatch");
  const provinces = bindingProvinces(index, binding);
  if (index.hasTopology && provinces.some(province => !index.provinces.has(province))) issues.push("unknown_province");
  if (provinces.some(province => index.provinces.get(province)?.kind === "land" && !controlAt(world, province))) {
    issues.push("unassigned_land");
  }
  if (index.hasTopology && path.slice(1).some((province, i) =>
    !index.provinces.get(path[i]!)?.neighbor_ids.includes(province))) issues.push("noncontiguous_chain");
  if (index.hasTopology && binding.railway_ids.some(rail => !index.railways.has(rail))) issues.push("unknown_railway");
  if (binding.railway_scope === "segments" && index.hasTopology && binding.railway_ids.some(rail =>
    !path.slice(1).some((province, i) => index.railEdges.get(edgeKey(path[i]!, province))?.includes(rail)))) issues.push("unused_railway");
  if (binding.through_province_ids.some(province => !controlAt(world, province)) ||
    Object.keys(binding.required_controller_ids ?? {}).some(province =>
      !provinces.includes(Number(province)) || !controlAt(world, Number(province)))) issues.push("invalid_control_gate");
  const mandate = binding.mandate_id && lookup(world.mandates, binding.mandate_id);
  if (binding.mandate_id && (!mandate || mandate.action !== "transit_pass" || mandate.target_ref !== id ||
    mandate.agent_id !== link.carrier_org_id)) issues.push("invalid_mandate");
  return issues;
}

export function auditMapTopology(world: CanonicalWorldSnapshot, index: MapIndex, options: MapAuditOptions = {}): MapFinding[] {
  const controls = world.overlay?.province_controls ?? {};
  const findings: MapFinding[] = [];
  const includes = (kind: MapDefectKind) => !options.kinds || options.kinds.includes(kind);
  for (const [id, shape] of index.provinces) {
    if (shape.kind !== "land") continue;
    const control = controlAt(world, id);
    if (!control && index.full && includes("enclosed_holes")) {
      const adjacent = neighborControls(world, index, id);
      const covered = adjacent.flatMap(row => row.control ? [row.control] : []);
      const ratio = adjacent.length ? covered.length / adjacent.length : 0;
      if (covered.length >= 2 && ratio >= (options.min_neighbor_ratio ?? .5)) {
        const finding = provincesFinding("enclosed_holes", String(id), ratio === 1 ? "enclosed" : "border_gap", [id], covered);
        finding.ratio = ratio;
        const target = neighboringAssignment(world, index, id, () => true);
        if (target) finding.suggested_ops.push({ kind: "assign_provinces", selector: { kind: "provinces", province_ids: [id] },
          owner_id: target.owner_id, controller_id: target.controller_id, market_zone_id: target.market_zone_id });
        findings.push(finding);
      }
    } else if (control && includes("border_protrusions")) {
      const adjacent = neighborControls(world, index, id);
      const same = adjacent.filter(row => row.control?.market_zone_id === control.market_zone_id);
      const other = adjacent.flatMap(row => row.control && row.control.market_zone_id !== control.market_zone_id ? [row.control] : []);
      if (same.length <= (options.max_same_neighbors ?? 1) && other.length >= (options.min_other_neighbors ?? 2)) {
        const finding = provincesFinding("border_protrusions", String(id), "narrow_attachment", [id], [control]);
        const target = neighboringAssignment(world, index, id, candidate => candidate.market_zone_id !== control.market_zone_id &&
          candidate.controller_id === control.controller_id);
        if (target) finding.suggested_ops.push({ kind: "reassign_zone", selector: { kind: "provinces", province_ids: [id] },
          market_zone_id: target.market_zone_id });
        findings.push(finding);
      }
    }
  }
  if (index.hasTopology && includes("disconnected_zones")) {
    const byZone = new Map<Id, number[]>();
    for (const [id, control] of Object.entries(controls)) {
      const known = index.provinces.get(Number(id));
      if (known?.kind !== "land") continue;
      const group = byZone.get(control.market_zone_id) ?? [];
      group.push(Number(id));
      byZone.set(control.market_zone_id, group);
    }
    for (const [zone, ids] of byZone) connectedProvinces(index, ids).slice(1).forEach((group, i) => {
      const finding = provincesFinding("disconnected_zones", zone + "/" + group[0], "isolated_component", group,
        group.map(id => controlAt(world, id)));
      finding.component_rank = i + 1;
      const control = controlAt(world, group[0]!)!;
      const targets = new Set(group.map(id => neighboringAssignment(world, index, id, candidate =>
        candidate.market_zone_id !== zone && candidate.controller_id === control.controller_id)?.market_zone_id));
      const [target] = targets;
      if (targets.size === 1 && target) finding.suggested_ops.push({ kind: "reassign_zone",
        selector: { kind: "provinces", province_ids: group }, market_zone_id: target });
      findings.push(finding);
    });
  }
  if (includes("split_states")) for (const state of index.states.values()) {
    const ids = sortedProvinces(state.province_ids.filter(id => index.provinces.get(id)?.kind === "land"));
    const local = ids.map(id => controlAt(world, id));
    if (!local.some(Boolean) || new Set(local.map(control => control?.market_zone_id)).size < 2) continue;
    const finding = provincesFinding("split_states", String(state.id), "multiple_market_assignments", ids, local);
    finding.state_id = state.id;
    findings.push(finding);
  }
  if (includes("link_path_integrity") && world.overlay) {
    const ids = [...new Set([...Object.keys(world.transport_links), ...Object.keys(world.overlay.transport_link_bindings)])];
    for (const id of ids) {
      const link = lookup(world.transport_links, id);
      const binding = lookup(world.overlay.transport_link_bindings, id);
      const provinces = binding ? bindingProvinces(index, binding) : [];
      const endpoints = link ? [link.from_zone_id, link.to_zone_id] : [];
      const controls = provinces.flatMap(province => controlAt(world, province) ?? []);
      const markets = [...new Set([...endpoints, ...controls.map(control => control.market_zone_id)])].sort(compareIds);
      const countries = [...endpoints.flatMap(zone => lookup(world.market_zones, zone)?.country_id ?? []),
        ...controls.flatMap(countryIds)];
      for (const reason of linkPathIssues(world, index, id)) findings.push({
        kind: "link_path_integrity", severity: "error", key: id + "/" + reason, reason, province_ids: provinces,
        country_ids: [...new Set(countries)].sort(compareIds), market_zone_ids: markets, entity_ids: [id],
        suggested_ops: link && index.hasTopology ? [{ kind: "bind_transport_link", link_id: id,
          auto_route: { mode: "mixed" } }] : [],
      });
    }
  }
  if (includes("entity_anchor_integrity") && world.overlay) {
    const add = (entity: { id: Id; country_id: Id; province_id: number | null }, type: string, zone?: Id) => {
      if (entity.province_id === null) return;
      const control = controlAt(world, entity.province_id);
      const shape = index.provinces.get(entity.province_id);
      const reason = !control ? "unassigned_anchor" :
        shape && shape.kind !== "land" ? "water_anchor" : zone && control.market_zone_id !== zone ? "anchor_zone_mismatch" : null;
      if (reason) findings.push({ kind: "entity_anchor_integrity", key: type + "/" + entity.id + "/" + reason,
        reason, severity: "error", province_ids: [entity.province_id], country_ids: [entity.country_id],
        market_zone_ids: zone ? [zone] : [], entity_ids: [entity.id], suggested_ops: [] });
    };
    for (const node of orderedValues(world.nodes)) add(node, "node", node.market_zone_id);
    for (const force of orderedValues(world.military_forces)) add(force, "military_force");
  }
  return findings.filter(finding =>
    (!options.country_ids?.length || options.country_ids.some(id => finding.country_ids.includes(id))) &&
    (!options.market_zone_ids?.length || options.market_zone_ids.some(id => finding.market_zone_ids.includes(id))))
    .sort((a, b) => mapDefectKinds.indexOf(a.kind) - mapDefectKinds.indexOf(b.kind) || compareIds(a.key, b.key));
}

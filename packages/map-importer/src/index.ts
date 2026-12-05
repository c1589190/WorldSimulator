import { join } from "node:path";
import type { MapSubstrate, ProvinceGroup, ProvinceKind, Railway, SupplyNode } from "@worldsim/core";
import { readBitmap } from "./bmp.js";
import { integer, readDefinitions, readGroups, readLocalisation, readSpecialAdjacencies, rows } from "./hoi4-text.js";
import { traceBoundaries } from "./topology.js";

export interface ImportOptions {
  readonly language?: string;
}

export interface MapImportReport {
  readonly width: number;
  readonly height: number;
  readonly provinces: number;
  readonly states: number;
  readonly strategic_regions: number;
  readonly railways: number;
  readonly supply_nodes: number;
  readonly special_adjacencies: number;
  readonly arcs: number;
  readonly vertices: number;
}

function frozen<T extends object>(value: T): T {
  if (Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === "object") frozen(child);
  }
  return Object.freeze(value);
}

function memberships(groups: readonly ProvinceGroup[], known: ReadonlySet<number>, context: string): Map<number, number> {
  const index = new Map<number, number>();
  for (const group of groups) {
    for (const province of group.province_ids) {
      if (!known.has(province)) throw new Error(`${context} ${group.id} 引用无几何的省份 ${province}`);
      if (index.has(province)) throw new Error(`${context} ${group.id} 重复归入省份 ${province}`);
      index.set(province, group.id);
    }
  }
  return index;
}

function tokens(text: string, source: string): number[] {
  return text.split("#", 1)[0]!.trim().split(/\s+/).map(value => integer(value, source));
}

export function compileHoi4Map(root: string, options: ImportOptions = {}): {
  readonly substrate: MapSubstrate;
  readonly report: MapImportReport;
} {
  const map = join(root, "map");
  const bitmap = readBitmap(join(map, "provinces.bmp"), 24);
  const elevation = readBitmap(join(map, "heightmap.bmp"), 8);
  const { width, height } = bitmap;
  if (width !== elevation.width || height !== elevation.height) {
    throw new Error("heightmap.bmp 与 provinces.bmp 图幅尺寸不一致");
  }
  const definitions = readDefinitions(join(map, "definition.csv"));
  const colorIndex = new Map(definitions.map(({ rgb }, index) => [rgb, index]));
  const stats = definitions.map(() => ({
    area: 0, sumX: 0, sumY: 0, minHeight: 255, maxHeight: 0,
    minX: width, minY: height, maxX: 0, maxY: 0,
    anchorX: 0.5, anchorY: 0.5, anchorDistance: Infinity,
  }));
  const labels = new Int32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const rgb = bitmap.valueAt(x, y);
      const index = colorIndex.get(rgb);
      if (index === undefined) {
        throw new Error(`provinces.bmp (${x}, ${y}) 使用未定义颜色 #${rgb.toString(16).padStart(6, "0")}`);
      }
      const stat = stats[index]!;
      labels[y * width + x] = index;
      stat.area++;
      stat.sumX += x;
      stat.sumY += y;
      stat.minX = Math.min(x, stat.minX);
      stat.minY = Math.min(y, stat.minY);
      stat.maxX = Math.max(x + 1, stat.maxX);
      stat.maxY = Math.max(y + 1, stat.maxY);
      const heightValue = elevation.valueAt(x, y);
      stat.minHeight = Math.min(stat.minHeight, heightValue);
      stat.maxHeight = Math.max(stat.maxHeight, heightValue);
    }
  }
  for (const stat of stats) {
    if (stat.area === 0) continue;
    stat.sumX /= stat.area;
    stat.sumY /= stat.area;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const stat = stats[labels[y * width + x]!]!;
      const distance = (x - stat.sumX) ** 2 + (y - stat.sumY) ** 2;
      if (distance < stat.anchorDistance) {
        stat.anchorDistance = distance;
        stat.anchorX = x + 0.5;
        stat.anchorY = y + 0.5;
      }
    }
  }

  const known = new Set<number>();
  const kinds = new Map<number, ProvinceKind>();
  for (const [index, definition] of definitions.entries()) {
    const stat = stats[index]!;
    if (!stat.area) continue; // 允许定义表保留图幅未用的色号，其余表仍须引用实际几何
    known.add(definition.id);
    kinds.set(definition.id, definition.kind);
  }

  const localisation = readLocalisation(join(root, "localisation"), options.language ?? "english");
  const states = readGroups(join(root, "history", "states"), "state", localisation);
  const strategicRegions = readGroups(join(map, "strategicregions"), "strategic_region", localisation);
  const stateFor = memberships(states, known, "州");
  const regionFor = memberships(strategicRegions, known, "战略区");
  const { arcs, boundaries } = traceBoundaries({ width, height, labels }, definitions.length);
  const provinces = definitions.flatMap((definition, index) => {
    const stat = stats[index]!;
    if (!stat.area) return [];
    const id = definition.id;
    const kind = kinds.get(id)!;
    const region = regionFor.get(id);
    const state = stateFor.get(id);
    if (region === undefined || (kind === "land" && state === undefined)) {
      throw new Error(`省份 ${id} 缺少所属${region === undefined ? "战略区" : "州"}`);
    }
    if (state !== undefined && kind === "sea") throw new Error(`州 ${state} 包含海省 ${id}`);
    const boundary = boundaries[index]!;
    if (!boundary.rings.length) throw new Error(`省份 ${id} 缺少闭合几何`);
    return [{
      ...definition,
      name: localisation.get(`PROV${id}`) ?? localisation.get(`VICTORY_POINTS_${id}`) ?? `省份 ${id}`,
      kind,
      state_id: state ?? null,
      strategic_region_id: region,
      neighbor_ids: [...boundary.neighbors].map(neighbor => definitions[neighbor]!.id).sort((a, b) => a - b),
      rings: boundary.rings,
      bounds: [stat.minX, stat.minY, stat.maxX, stat.maxY] as const,
      label_point: [stat.anchorX, stat.anchorY] as const,
      pixel_area: stat.area,
      heightmap_range: [stat.minHeight, stat.maxHeight] as const,
    }];
  });

  const specialNeighbors = new Map<number, Set<number>>();
  const specialAdjacencies = readSpecialAdjacencies(join(map, "adjacencies.csv")).map(({ edge, source }) => {
    for (const id of [edge.from, edge.to, edge.through]) {
      if (id !== null && !known.has(id)) throw new Error(`${source} 引用无几何的省份 ${id}`);
    }
    if (edge.type !== "impassable") {
      for (const [from, to] of [[edge.from, edge.to], [edge.to, edge.from]] as const) {
        const neighbors = specialNeighbors.get(from) ?? new Set<number>();
        neighbors.add(to);
        specialNeighbors.set(from, neighbors);
      }
    }
    return edge;
  });

  const byId = new Map(provinces.map(province => [province.id, province]));
  const railNeighbors = new Set<number>();
  const railways: Railway[] = rows(join(map, "railways.txt")).map(({ text, source }) => {
    const [level, length, ...path] = tokens(text, source);
    if (!level || length !== path.length || path.length < 2) {
      throw new Error(`${source} 铁路等级或声明路径长度无效`);
    }
    for (const [index, id] of path.entries()) {
      if (kinds.get(id) !== "land") throw new Error(`${source} 铁路经过非陆地或不存在的省份 ${id}`);
      const previous = path[index - 1];
      if (previous !== undefined && !byId.get(previous)!.neighbor_ids.includes(id) && !specialNeighbors.get(previous)?.has(id)) {
        throw new Error(`${source} 铁路不连续 ${previous} → ${id}`);
      }
      railNeighbors.add(id);
    }
    return { id: `railway-${source.split(":")[1]!.padStart(4, "0")}`, level, province_ids: path };
  });
  const hubProvinces = new Set<number>();
  const supplyNodes: SupplyNode[] = rows(join(map, "supply_nodes.txt")).map(({ text, source }) => {
    const values = tokens(text, source);
    const [marker, id] = values;
    if (values.length !== 2 || marker !== 1 || id === undefined || kinds.get(id) !== "land" || hubProvinces.has(id)) {
      throw new Error(`${source} 补给节点须位于唯一且有效的陆地省份`);
    }
    if (
      !railNeighbors.has(id) &&
      !byId.get(id)!.neighbor_ids.some(neighbor => kinds.get(neighbor) === "land") &&
      ![...(specialNeighbors.get(id) ?? [])].some(neighbor => kinds.get(neighbor) === "land")
    ) throw new Error(`${source} 补给节点所在省份 ${id} 没有可达陆路`);
    hubProvinces.add(id);
    return { id: `supply-${id}`, province_id: id };
  });

  const substrate = frozen<MapSubstrate>({
    schema_version: 1, width, height, arcs, provinces, states, strategic_regions: strategicRegions,
    railways, supply_nodes: supplyNodes, special_adjacencies: specialAdjacencies,
  });
  const report = frozen<MapImportReport>({
    width, height, provinces: provinces.length, states: states.length, strategic_regions: strategicRegions.length,
    railways: railways.length, supply_nodes: supplyNodes.length, special_adjacencies: specialAdjacencies.length,
    arcs: arcs.length, vertices: arcs.reduce((sum, arc) => sum + arc.length / 2, 0),
  });
  return { substrate, report };
}

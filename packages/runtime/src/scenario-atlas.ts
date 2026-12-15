import { createMapIndex, intersectsBounds, type Bounds, type MapSubstrate, type ProvincePolygon, type ScenarioOverlay } from "@worldsim/core";
import { z } from "zod";
import { digest } from "./store.js";
import { landSelection, selectionBox as bounds } from "./scenario-data.js";
import { selectLand } from "./scenario-geography.js";
import type { MountedMapSubstrate } from "./map-substrate.js";

/** Always available, including fresh checkouts with no locally licensed map. */
export function gridSubstrate(): MountedMapSubstrate {
  const width = 6, height = 4;
  const arcs: number[][] = [];
  const provinces: ProvincePolygon[] = [];
  for (let r = 0; r < height; r++) for (let c = 0; c < width; c++) {
    const id = 1 + r * width + c;
    const x = c * 100, y = r * 100;
    const neighbors = [c && id - 1, c + 1 < width && id + 1, r && id - width, r + 1 < height && id + width];
    arcs.push([x,y, x+100,y, x+100,y+100, x,y+100, x,y]);
    provinces.push({ id, name: "P" + id, rgb: id, kind: "land", coastal: false, terrain: "plains", continent: 1,
      state_id: 1 + Math.floor(c / 2), strategic_region_id: 1,
      neighbor_ids: neighbors.filter((n): n is number => Boolean(n)), pixel_area: 10000, heightmap_range: [0, 0],
      bounds: [x, y, x + 100, y + 100], label_point: [x + 50, y + 50], rings: [[id]] });
  }
  const substrate: MapSubstrate = { schema_version: 1, width: 100 * width, height: 100 * height, arcs, provinces,
    states: [1, 2, 3].map(id => ({ id, name: ["West","Central","East"][id-1]!,
      province_ids: provinces.filter(p => p.state_id === id).map(p => p.id) })),
    strategic_regions: [{ id: 1, name: "Grid", province_ids: provinces.map(p => p.id) }],
    railways: [], supply_nodes: [], special_adjacencies: [] };
  return { substrate_id: digest(substrate), substrate };
}

export function scenarioAtlas(id: string, mounted: MountedMapSubstrate) {
  const { substrate_id, substrate } = mounted;
  const index = createMapIndex(undefined, substrate);
  const summary = { id, substrate_id, width: substrate.width, height: substrate.height,
    states: substrate.states.length, land: substrate.provinces.filter(p => p.kind === "land").length,
    railways: substrate.railways.length };
  return { summary, mounted, index };
}

export type ScenarioAtlas = ReturnType<typeof scenarioAtlas>;
export const page = { offset: z.int().nonnegative().default(0), limit: z.int().min(1).max(100).default(30) };
export const atlasQuery = z.strictObject({
  ...page, map: z.string().optional(), selection: landSelection.optional(), view: z.enum(["states","provinces","railways"]).default("states"),
  search: z.string().max(120).optional(), state_ids: z.array(z.int().nonnegative()).max(1000).optional(),
  province_ids: z.array(z.int().nonnegative()).max(1000).optional(), bounds: bounds.optional(),
  country: z.string().optional(), zone: z.string().optional(), unassigned: z.boolean().optional(),
});
export const imageQuery = z.strictObject({ selection: landSelection.optional(), map: z.string().optional(), bounds: bounds.optional(),
  layer: z.enum(["states","zones","controllers","districts"]).default("controllers"),
  labels: z.enum(["auto","provinces","none"]).default("auto"), width: z.int().min(300).max(1600).default(960) });

export function pageOf<T>(rows: readonly T[], { offset, limit }: { offset: number; limit: number }) {
  return { total: rows.length, rows: rows.slice(offset, offset + limit), next_offset: offset + limit < rows.length ? offset + limit : null };
}

export function queryGeography(atlas: ScenarioAtlas, query: z.output<typeof atlasQuery>, overlay?: ScenarioOverlay | null) {
  const { substrate: map } = atlas.mounted;
  const term = query.search?.toLowerCase() ?? "";
  const match = (id: number|string, name = "") => !term || String(id) === term || name.toLowerCase().includes(term);
  const land = query.selection && new Set(selectLand(atlas,{id:"选区",...query.selection}));
  const summary = land ? { selected:land.size } : {};
  const provinces = new Set(query.province_ids);
  const states = new Set(query.state_ids);
  const selected = map.provinces.filter(p => {
    const c = overlay?.province_controls[p.id];
    return (!land || land.has(p.id)) && (!query.province_ids || provinces.has(p.id)) && (!query.state_ids || p.state_id !== null && states.has(p.state_id)) &&
      (!query.bounds || intersectsBounds(p.bounds, query.bounds)) && (!query.country || c?.controller_id === query.country) &&
      (!query.zone || c?.market_zone_id === query.zone) &&
      (query.unassigned === undefined || p.kind === "land" && query.unassigned === !c);
  });
  if (query.view === "provinces") {
    const found = pageOf(selected.filter(p => match(p.id,p.name)),query);
    return { ...summary,...found, rows: found.rows.map(p => ({ id:p.id, name:p.name, kind:p.kind, terrain:p.terrain, state_id:p.state_id,
      bounds:p.bounds, label_point:p.label_point, neighbors:atlas.index.provinces.get(p.id)?.neighbor_ids, control:overlay?.province_controls[p.id] ?? null })) };
  }
  const ids = new Set(selected.map(p => p.id));
  const groups = query.view === "states" ? map.states : map.railways;
  return { ...summary, ...pageOf(groups.filter(g => match(g.id,"name" in g ? g.name : "") && g.province_ids.some(id => ids.has(id)))
    .map(g => ({ id:g.id, ...("name" in g ? { name:g.name } : { level:g.level }), count:g.province_ids.length,
      sample:g.province_ids.slice(0,8) })),query) };
}

// Use the whole layer for the palette, even for cropped previews. Maximize angular
// separation at shared borders, using the least crowded hues for isolated groups.
function colorLayer(map: MapSubstrate, group: (p:ProvincePolygon) => string | null | undefined) {
  const ids = new Map<number,string>();
  const graph = new Map<string,Set<string>>();
  for (const p of map.provinces) {
    if (p.kind !== "land") continue;
    const id = group(p);
    if (id) {
      ids.set(p.id,id);
      if (!graph.has(id)) graph.set(id,new Set());
    }
  }
  for (const p of map.provinces) {
    const id = ids.get(p.id);
    if (!id) continue;
    for (const n of p.neighbor_ids) {
      const other = ids.get(n);
      if (other && other !== id) {
        graph.get(id)!.add(other);
        graph.get(other)!.add(id);
      }
    }
  }
  const hues = new Map<string,number>(), palette = new Map<string,string>();
  const distance = (a:number,b:number) => Math.min(Math.abs(a-b),360-Math.abs(a-b));
  const free = Array<number>(36).fill(180);
  for (const id of [...graph.keys()].sort()) {
    const seed = Number.parseInt(digest(id).slice(7,14),16);
    const neighbors = [...graph.get(id)!].flatMap(n => hues.has(n) ? [hues.get(n)!] : []);
    let hue = 0, best = -1;
    for (let i = 0; i < free.length; i++) {
      const k = (seed+i)%free.length, angle = k*10;
      const border = neighbors.reduce((gap,b) => Math.min(gap,distance(angle,b)),180);
      const score = Math.min(100,border)*2 + free[k]!;
      if (score > best) { hue = angle; best = score; }
    }
    for (let i = 0; i < free.length; i++) free[i] = Math.min(free[i]!,distance(hue,i*10));
    hues.set(id,hue);
    palette.set(id,`hsl(${hue},${50 + seed%15}%,${61 + seed%13}%)`);
  }
  return {ids,palette};
}

/** Draw substrate arcs without exporting coordinates or loading a browser. */
export async function scenarioImage(map: MapSubstrate, overlay: Pick<ScenarioOverlay,"province_controls"> | null, query: z.output<typeof imageQuery>, land?:ReadonlySet<number>) {
  const { createCanvas } = await import("@napi-rs/canvas");
  const box: Bounds = query.bounds ?? [0,0,map.width,map.height];
  if (box[0] < 0 || box[1] < 0 || box[2] > map.width || box[3] > map.height ||
      box[2]-box[0] < 1 || box[3]-box[1] < 1) throw new Error("地图范围超出底图或不足一像素");
  const width = query.width, height = Math.min(1200,Math.max(240,Math.round(width * (box[3]-box[1]) / (box[2]-box[0]))));
  const scale = Math.min(width / (box[2]-box[0]),height / (box[3]-box[1]));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#e1edf4";
  ctx.fillRect(0,0,width,height);
  const x = (n:number) => (n - (box[0]+box[2])/2)*scale + width/2;
  const y = (n:number) => (n - (box[1]+box[3])/2)*scale + height/2;
  ctx.beginPath();
  ctx.rect(x(box[0]),y(box[1]),(box[2]-box[0])*scale,(box[3]-box[1])*scale);
  ctx.clip();
  const legend = new Map<string,string>();
  const labels: [string,number,number][] = [];
  const largest = new Map<string,ProvincePolygon>();
  const {ids,palette} = colorLayer(map,p => {
    if(land && !land.has(p.id)) return undefined;
    const c = overlay?.province_controls[p.id];
    return query.layer === "states" ? p.state_id?.toString() : query.layer === "controllers" ? c?.controller_id :
      query.layer === "districts" ? c?.stat_region_id : query.layer === "zones" ? c?.market_zone_id : c?.controller_id;
  });
  for (const p of map.provinces) {
    if (p.kind !== "land" || !intersectsBounds(p.bounds,box)) continue;
    const id = ids.get(p.id);
    if (id && !legend.has(id)) legend.set(id,palette.get(id)!);
    if (id && (!largest.has(id) || largest.get(id)!.pixel_area < p.pixel_area)) largest.set(id,p);
    ctx.fillStyle = id ? legend.get(id)! : land?.has(p.id) ? "#edbc74" : "#e3e1dc";
    ctx.beginPath();
    for (const ring of p.rings) {
      let first = true;
      for (const ref of ring) {
        const arc = map.arcs[Math.abs(ref)-1]!;
        for (let k = 0; k < arc.length; k += 2) {
          const j = ref > 0 ? k : arc.length - k - 2;
          const px = x(arc[j]!), py = y(arc[j+1]!);
          if (first) ctx.moveTo(px,py);
          else ctx.lineTo(px,py);
          first = false;
        }
      }
      ctx.closePath();
    }
    ctx.fill("evenodd");
    ctx.lineWidth = .65;
    ctx.strokeStyle = land?.has(p.id) ? "#9d461c" : "#52636b70";
    ctx.stroke();
    if (query.labels === "provinces" || (query.labels === "auto" && p.pixel_area*scale*scale > 3500))
      labels.push([String(p.id), x(p.label_point[0]), y(p.label_point[1])]);
  }
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = "#fff";
  ctx.fillStyle = "#162f42";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const drawLabel = (s:string,px:number,py:number) => { ctx.strokeText(s,px,py); ctx.fillText(s,px,py); };
  ctx.font = "13px sans-serif";
  for (const row of labels) drawLabel(...row);
  if (query.labels === "auto" && largest.size <= 80) {
    ctx.font = "bold 15px sans-serif";
    for (const [id,p] of largest) drawLabel(id,x(p.label_point[0]),y(p.label_point[1])-17);
  }
  return { ...(land && {selected:land.size}), png:canvas.toBuffer("image/png"), width,height, layer:query.layer, bounds:box,
    legend:Object.fromEntries([...legend].slice(0,80)), categories:legend.size };
}

import type { Bounds, MapSubstrate, Point, ProvincePolygon, Railway } from "@worldsim/core";
import type { MapForce, MapLink, WorkbenchMap } from "@worldsim/runtime";
import { priceIn } from "./currency-display.js";
import { geographicName, matchingRoute, type RouteFilter } from "./atlas-windows.js";

import { surfacePick, type Mode, type Selection, type Surface } from "./map-modes.js";
import type { SupplyMapView, TransportMapEdge, TransportMapView } from "@worldsim/runtime";

type TransportShape = { edge: TransportMapEdge; points: Point[]; path: Path2D };
export type { Mode, Selection, Surface } from "./map-modes.js";

type ProvinceShape = { readonly province: ProvincePolygon; readonly outline: Path2D };
type RailSegment = { readonly id: string; readonly start: Point; readonly end: Point };
type RouteShape = { readonly link: MapLink; readonly line: Path2D; readonly anchor: Point };
type ForceShape = { readonly force: MapForce; readonly anchor: Point; readonly offset: number };
type Borders = { shared: Path2D; coast: Path2D; coverage: Path2D };

class Grid<T> {
  readonly #cells = new Map<string, T[]>();
  readonly #size: number;

  constructor(size: number) { this.#size = size; }

  #keys([x0, y0, x1, y1]: Bounds): string[] {
    const keys: string[] = [];
    for (let y = Math.floor(y0 / this.#size); y <= Math.floor(y1 / this.#size); y++) {
      for (let x = Math.floor(x0 / this.#size); x <= Math.floor(x1 / this.#size); x++) keys.push(`${x},${y}`);
    }
    return keys;
  }

  insert(bounds: Bounds, value: T) {
    for (const key of this.#keys(bounds)) {
      const bucket = this.#cells.get(key);
      if (bucket) bucket.push(value);
      else this.#cells.set(key, [value]);
    }
  }

  search(bounds: Bounds): Set<T> {
    const results = new Set<T>();
    for (const key of this.#keys(bounds)) {
      for (const value of this.#cells.get(key) ?? []) results.add(value);
    }
    return results;
  }
}

const landColors: Readonly<Record<string, string>> = {
  plains: "#959f75", forest: "#657f56", hills: "#8d9369", mountain: "#938674", desert: "#b89e6b",
  marsh: "#73886e", urban: "#9c9380", jungle: "#5c7c54",
};
const waterColors = { sea: "#315263", lake: "#4d7685" };
const regionColors = ["#9fa85c", "#b47264", "#5a978d", "#ad9273", "#9e84a4", "#7796b9", "#c09152", "#7d9169", "#c18494"];

function regionColor(id: string): string {
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return regionColors[hash % regionColors.length]!;
}

function linePath(points: readonly Point[]): Path2D {
  const path = new Path2D();
  path.moveTo(...points[0]!);
  for (const point of points.slice(1)) path.lineTo(...point);
  return path;
}

function provincePath(map: MapSubstrate, province: ProvincePolygon): Path2D {
  const path = new Path2D();
  for (const ring of province.rings) {
    let first = true;
    for (const ref of ring) {
      const arc = map.arcs[Math.abs(ref) - 1]!;
      const start = ref > 0 ? 0 : arc.length - 2;
      const step = ref > 0 ? 2 : -2;
      for (let index = start; index >= 0 && index < arc.length; index += step) {
        const x = arc[index]!;
        const y = arc[index + 1]!;
        if (first) path.moveTo(x, y);
        else if (index !== start) path.lineTo(x, y);
        first = false;
      }
    }
    path.closePath();
  }
  return path;
}

function segmentDistance([x, y]: Point, { start: [ax, ay], end: [bx, by] }: RailSegment): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSquared));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

export class MapView {
  readonly #canvas: HTMLCanvasElement;
  readonly #context: CanvasRenderingContext2D;
  readonly #map: MapSubstrate;
  readonly #shapes = new Map<number, ProvinceShape>();
  readonly #provinceGrid: Grid<ProvinceShape>;
  readonly #railGrid: Grid<RailSegment>;
  readonly #railPath = new Path2D();
  readonly #railways = new Map<string, Railway>();
  readonly #stateMembers = new Map<number, readonly number[]>();
  readonly #supply = new Map<string, number>();
  readonly #marketMembers = new Map<string, number[]>();
  readonly #routeShapes = new Map<string, RouteShape>();
  #transport: TransportMapView | null = null;
  #coverage: SupplyMapView | null = null;
  #supplySettlement = false;
  #transportShapes: TransportShape[] = [];
  #transportGrid?: Grid<RailSegment>;
  readonly #forceShapes = new Map<string, ForceShape>();
  readonly #waterArcs = new Set<number>();
  #routeGrid: Grid<RailSegment>;
  #projection: WorkbenchMap | null = null;
  #riverPath: Path2D | null = null;
  #serviceRoutes = new Path2D();
  #inactiveWaterRoutes = new Path2D();
  #waterPorts: Point[] = [];
  #riverLayer = true;
  #freightLayer = true;
  #terrain: HTMLImageElement | null = null;
  #terrainCache: HTMLCanvasElement | null = null;
  #surface: Surface = "terrain";
  #good = "";
  #currency = "";
  #priceBounds: readonly [number, number] = [0, 0];
  #borders: Borders | null = null;
  #country: string | null = null;
  #highlightPaths = new Map<string, { fill: Path2D; edge: Path2D }>();
  #terrainBorders = true;
  #routeLayer = true;
  #routeFilter: RouteFilter = "all";
  #forceLayer = true;
  #surfaceCache: HTMLCanvasElement | null = null;
  readonly #onSelect: (selection: Selection | null) => void;
  #mode: Mode = "province";
  #selection: Selection | null = null;
  #fit = 1;
  #scale = 1;
  #x = 0;
  #y = 0;
  #frame = 0;

  constructor(canvas: HTMLCanvasElement, map: MapSubstrate, onSelect: (selection: Selection | null) => void,
    private readonly onHover: (selection: Selection | null, event?: PointerEvent) => void) {
    this.#canvas = canvas;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("浏览器没有启用 Canvas 2D");
    this.#context = context;
    this.#map = map;
    this.#onSelect = onSelect;
    this.#provinceGrid = new Grid(Math.max(8, Math.ceil(Math.max(map.width, map.height) / 48)));
    this.#railGrid = new Grid(Math.max(8, Math.ceil(Math.max(map.width, map.height) / 40)));
    this.#routeGrid = new Grid(Math.max(8, Math.ceil(Math.max(map.width, map.height) / 40)));
    for (const province of map.provinces) {
      const shape = { province, outline: provincePath(map, province) };
      this.#shapes.set(province.id, shape);
      this.#provinceGrid.insert(province.bounds, shape);
      if (province.kind !== "land") {
        for (const ring of province.rings) for (const ref of ring) this.#waterArcs.add(Math.abs(ref));
      }
    }
    for (const state of map.states) this.#stateMembers.set(state.id, state.province_ids);
    for (const node of map.supply_nodes) this.#supply.set(node.id, node.province_id);
    for (const railway of map.railways) {
      this.#railways.set(railway.id, railway);
      const points = railway.province_ids.map(id => this.#anchor(id));
      this.#railPath.moveTo(...points[0]!);
      for (let i = 1; i < points.length; i++) {
        const start = points[i - 1]!;
        const end = points[i]!;
        this.#railPath.lineTo(...end);
        this.#railGrid.insert([
          Math.min(start[0], end[0]), Math.min(start[1], end[1]),
          Math.max(start[0], end[0]), Math.max(start[1], end[1]),
        ], { id: railway.id, start, end });
      }
    }
    this.#resize();
    new ResizeObserver(() => this.#resize()).observe(canvas);
    this.#connectControls();
  }

  setMode(mode: Mode) {
    this.#mode = mode;
    this.#requestFrame();
  }

  selectEntity(mode: "force" | "link", id: string) {
    this.selectCountry(null);
    if ((mode === "force" ? this.#forceShapes.has(id) : this.#routeShapes.has(id))) {
      this.#selection = { mode, id };
      this.#requestFrame();
    }
  }

  selectMarket(id: string) {
    this.selectCountry(null);
    this.#selection = { mode: "market", id };
    this.#requestFrame();
  }

  clearSelection() {
    this.#selection = null;
    this.#requestFrame();
  }

  setTransportMaps(transport: TransportMapView | null, coverage: SupplyMapView | null, settlement = false) {
    this.#transport = transport;
    this.#coverage = coverage;
    this.#supplySettlement = settlement;
    this.#transportShapes = [];
    const grid = new Grid<RailSegment>(Math.max(8, Math.ceil(Math.max(this.#map.width, this.#map.height) / 40)));
    this.#transportGrid = grid;
    const groups = new Map<string, TransportMapEdge[]>();
    for (const edge of transport?.edges ?? []) {
      if (edge.evidence === "text" || edge.province_ids.length < 2 || edge.province_ids.some(id => !this.#shapes.has(id))) continue;
      const forward = edge.province_ids.join("/");
      const reverse = [...edge.province_ids].reverse().join("/");
      const key = forward < reverse ? forward : reverse;
      const group = groups.get(key) ?? [];
      group.push(edge);
      groups.set(key, group);
    }
    for (const [key, edges] of groups) for (const [index, edge] of edges.entries()) {
      const centers = edge.province_ids.map(id => this.#anchor(id));
      const displacement = (index - (edges.length - 1) / 2) * (transport?.market_id ? 3.8 : 2.2) *
        (edge.province_ids.join("/") === key ? 1 : -1);
      const points = centers.map(([x, y], i): Point => {
        const start = centers[Math.max(0, i - 1)]!, end = centers[Math.min(centers.length - 1, i + 1)]!;
        const dx = end[0] - start[0], dy = end[1] - start[1];
        const length = Math.hypot(dx, dy) || 1;
        return [x - dy * displacement / length, y + dx * displacement / length];
      });
      this.#transportShapes.push({ edge, points, path: linePath(points) });
      for (const [position, start] of points.slice(0, -1).entries()) {
        const end = points[position + 1]!;
        grid.insert([Math.min(start[0], end[0]), Math.min(start[1], end[1]),
          Math.max(start[0], end[0]), Math.max(start[1], end[1])], { id: edge.id, start, end });
      }
    }
    this.#requestFrame();
  }

  selectCountry(id: string | null) {
    this.#country = id;
    this.#requestFrame();
  }

  showTerrainBorders(visible: boolean) {
    this.#terrainBorders = visible;
    this.#requestFrame();
  }

  setTerrain(image: HTMLImageElement) {
    if (image.naturalWidth !== this.#map.width || image.naturalHeight !== this.#map.height) return;
    this.#terrain = image;
    this.#terrainCache = null;
    this.#surfaceCache = null;
    this.#requestFrame();
  }

  setProjection(projection: WorkbenchMap | null) {
    this.#highlightPaths.clear();
    this.#projection = projection;
    this.#riverPath = projection?.rivers ? new Path2D() : null;
    for (const river of Object.values(projection?.rivers ?? {})) {
      if (river.line) this.#riverPath?.addPath(linePath(river.line));
    }
    this.#serviceRoutes = new Path2D();
    this.#inactiveWaterRoutes = new Path2D();
    this.#waterPorts = (projection?.freight?.ports ?? []).flatMap(port =>
      port.province_ids.filter(id => this.#shapes.has(id)).map(id => this.#anchor(id)));
    const waterLinks = new Set((projection?.freight?.routes ?? []).map(route => route.id));
    for (const route of projection?.freight?.routes ?? []) {
      const ids = route.province_chain;
      if (ids.length < 2 || ids.some(id => !this.#shapes.has(id))) continue;
      (route.available ? this.#serviceRoutes : this.#inactiveWaterRoutes).addPath(linePath(ids.map(id => this.#anchor(id))));
    }
    this.#marketMembers.clear();
    this.#routeShapes.clear();
    this.#forceShapes.clear();
    this.#routeGrid = new Grid(Math.max(8, Math.ceil(Math.max(this.#map.width, this.#map.height) / 40)));
    for (const [id, control] of Object.entries(projection?.provinces ?? {})) {
      const province = Number(id);
      if (!this.#shapes.has(province)) continue;
      const members = this.#marketMembers.get(control.market_zone_id);
      if (members) members.push(province);
      else this.#marketMembers.set(control.market_zone_id, [province]);
    }
    for (const link of projection?.links ?? []) {
      if (waterLinks.has(link.id)) continue;
      const provinceIds = link.province_chain.length > 1 ? link.province_chain
        : link.railway_ids.flatMap(id => this.#railways.get(id)?.province_ids ?? []);
      if (provinceIds.length < 2 || provinceIds.some(id => !this.#shapes.has(id))) continue;
      const points = provinceIds.map(id => this.#anchor(id));
      this.#routeShapes.set(link.id, { link, anchor: points[Math.floor(points.length / 2)]!, line: linePath(points) });
      for (let i = 1; i < points.length; i++) {
        const start = points[i - 1]!;
        const end = points[i]!;
        this.#routeGrid.insert([Math.min(start[0], end[0]), Math.min(start[1], end[1]),
          Math.max(start[0], end[0]), Math.max(start[1], end[1])], { id: link.id, start, end });
      }
    }
    const stacked = new Map<number, number>();
    for (const force of projection?.forces ?? []) {
      if (!this.#shapes.has(force.province_id)) continue;
      const offset = stacked.get(force.province_id) ?? 0;
      stacked.set(force.province_id, offset + 1);
      this.#forceShapes.set(force.id, { force, anchor: this.#anchor(force.province_id), offset });
    }
    this.setSurface(this.#surface, this.#good, this.#currency);
    if (this.#selection) {
      const { mode, id } = this.#selection;
      const known = mode === "link" ? this.#routeShapes.has(id) : mode === "force" ? this.#forceShapes.has(id)
        : mode === "market" ? this.#marketMembers.has(id) : true;
      if (!known) this.#selection = null;
    }
  }

  setSurface(surface: Surface, good = "", currency = "") {
    this.#surface = surface;
    this.#good = good;
    this.#currency = currency;
    this.#surfaceCache = null;
    const prices = Object.values(this.#projection?.markets ?? {}).flatMap(market => {
      const price = priceIn(market, good, currency, this.#projection?.monetary);
      return price === undefined ? [] : [price];
    });
    this.#priceBounds = prices.length > 0 ? [Math.min(...prices), Math.max(...prices)] : [0, 0];
    this.#borders = this.#boundaries(surface);
    this.onHover(null);
    this.#requestFrame();
  }

  setMarkers(routes: boolean, forces: boolean) {
    this.#routeLayer = routes;
    this.#forceLayer = forces;
    this.#requestFrame();
  }

  setWaterLayers(rivers: boolean, freight: boolean) {
    this.#riverLayer = rivers;
    this.#freightLayer = freight;
    this.#requestFrame();
  }

  setRouteFilter(filter: RouteFilter) {
    this.#routeFilter = filter;
    this.#requestFrame();
  }

  frameProvinces(ids: readonly number[]) {
    const bounds = ids.flatMap(id => {
      const shape = this.#shapes.get(id);
      return shape ? [shape.province.bounds] : [];
    });
    if (!bounds.length) return;
    const west = Math.min(...bounds.map(box => box[0]));
    const north = Math.min(...bounds.map(box => box[1]));
    const east = Math.max(...bounds.map(box => box[2]));
    const south = Math.max(...bounds.map(box => box[3]));
    const { clientWidth, clientHeight } = this.#canvas;
    const fit = Math.min(clientWidth * .56 / Math.max(1, east - west), clientHeight * .54 / Math.max(1, south - north));
    this.#scale = Math.max(this.#fit, Math.min(this.#fit * 50, fit));
    this.#x = clientWidth / 2 - (west + east) / 2 * this.#scale;
    this.#y = clientHeight / 2 - (north + south) / 2 * this.#scale;
    this.#requestFrame();
  }

  locate(id: string, notify = true): boolean {
    const numericId = Number(id);
    const mode = this.#mode;
    let anchor: Point | undefined;
    if (mode === "province" && /^\d+$/.test(id)) {
      anchor = this.#shapes.get(numericId)?.province.label_point;
      id = String(numericId);
    } else if (mode === "state" && /^\d+$/.test(id)) {
      const members = this.#stateMembers.get(numericId);
      if (members?.length) anchor = this.#anchor(members[Math.floor(members.length / 2)]!);
      id = String(numericId);
    } else if (mode === "railway") {
      const path = this.#railways.get(id)?.province_ids;
      if (path?.length) anchor = this.#anchor(path[Math.floor(path.length / 2)]!);
    } else if (mode === "supply") {
      const province = this.#supply.get(id);
      if (province !== undefined) anchor = this.#anchor(province);
    } else if (mode === "market") {
      const province = this.#marketMembers.get(id)?.[0];
      if (province !== undefined) anchor = this.#anchor(province);
    } else if (mode === "link") {
      anchor = this.#routeShapes.get(id)?.anchor;
    } else if (mode === "force") {
      anchor = this.#forceShapes.get(id)?.anchor;
    }
    if (!anchor) return false;
    this.#scale = Math.max(this.#scale, this.#fit * 3);
    this.#x = this.#canvas.clientWidth / 2 - anchor[0] * this.#scale;
    this.#y = this.#canvas.clientHeight / 2 - anchor[1] * this.#scale;
    if (notify) this.#select({ mode, id });
    else this.#requestFrame();
    return true;
  }

  reset() {
    this.#scale = this.#fit;
    this.#x = (this.#canvas.clientWidth - this.#map.width * this.#scale) / 2;
    this.#y = (this.#canvas.clientHeight - this.#map.height * this.#scale) / 2;
    this.#requestFrame();
  }

  zoom(factor: number, x = this.#canvas.clientWidth / 2, y = this.#canvas.clientHeight / 2) {
    const [worldX, worldY] = this.#toWorld(x, y);
    this.#scale = Math.min(this.#fit * 120, Math.max(this.#fit * .85, this.#scale * factor));
    this.#x = x - worldX * this.#scale;
    this.#y = y - worldY * this.#scale;
    this.#requestFrame();
  }

  #resize() {
    const { clientWidth, clientHeight } = this.#canvas;
    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(clientWidth * dpr);
    const height = Math.round(clientHeight * dpr);
    if (this.#canvas.width === width && this.#canvas.height === height) return;
    this.#canvas.width = width;
    this.#canvas.height = height;
    this.#fit = Math.max(.001, Math.min(clientWidth / this.#map.width, clientHeight / this.#map.height) * .94);
    this.reset();
  }

  #anchor(id: number): Point { return this.#shapes.get(id)!.province.label_point; }

  #toWorld(x: number, y: number): Point {
    return [(x - this.#x) / this.#scale, (y - this.#y) / this.#scale];
  }

  #select(selection: Selection | null) {
    this.#selection = selection;
    this.#onSelect(selection);
    this.#requestFrame();
  }

  #pick(screenX: number, screenY: number, drill = false): Selection | null {
    const point = this.#toWorld(screenX, screenY);
    const [x, y] = point;
    const radius = 9 / this.#scale;
    if (this.#transport && !drill) {
      let best: { id: string; distance: number } | undefined;
      for (const segment of this.#transportGrid?.search([x - radius, y - radius, x + radius, y + radius]) ?? []) {
        const distance = segmentDistance(point, segment);
        if (distance < (best?.distance ?? radius * .55)) best = { id: segment.id, distance };
      }
      if (best) return { mode: "link", id: best.id };
    }
    if (this.#mode === "supply") {
      let best: { id: string; distance: number } | undefined;
      for (const [id, province] of this.#supply) {
        const anchor = this.#anchor(province);
        const distance = Math.hypot(x - anchor[0], y - anchor[1]);
        if (distance < (best?.distance ?? radius)) best = { id, distance };
      }
      return best ? { mode: "supply", id: best.id } : null;
    }
    if (!this.#transport && !this.#coverage && !drill && (this.#mode === "force" || (this.#mode === "province" && this.#forceLayer))) {
      for (const { force, anchor, offset } of this.#forceShapes.values()) {
        const dx = x - anchor[0] - offset * 24 / this.#scale;
        const dy = y - anchor[1];
        if (Math.abs(dx) <= 12 / this.#scale && Math.abs(dy) <= 8 / this.#scale) return { mode: "force", id: force.id };
      }
      if (this.#mode === "force") return null;
    }
    if (!this.#transport && !this.#coverage && !drill && (this.#mode === "railway" || this.#mode === "link" || (this.#mode === "province" && this.#routeLayer))) {
      let best: { id: string; distance: number } | undefined;
      const grid = this.#mode === "railway" ? this.#railGrid : this.#routeGrid;
      for (const segment of grid.search([x - radius, y - radius, x + radius, y + radius])) {
        if (this.#mode !== "railway" && !this.#visibleRoute(this.#routeShapes.get(segment.id)!.link)) continue;
        const distance = segmentDistance(point, segment);
        if (distance < (best?.distance ?? radius * (this.#mode === "province" ? .5 : 1))) best = { id: segment.id, distance };
      }
      if (best) return { mode: this.#mode === "railway" ? "railway" : "link", id: best.id };
      if (this.#mode !== "province") return null;
    }
    this.#context.resetTransform();
    for (const { province, outline } of this.#provinceGrid.search([x, y, x, y])) {
      const [minX, minY, maxX, maxY] = province.bounds;
      if (x < minX || x > maxX || y < minY || y > maxY) continue;
      if (this.#context.isPointInPath(outline, x, y, "evenodd")) {
        if (this.#transport) return surfacePick("market", province, this.#projection?.provinces[String(province.id)], drill);
        if (this.#coverage) return { mode: "province", id: String(province.id), province: province.id };
        if (this.#mode === "state") return province.state_id == null ? null : { mode: "state", id: String(province.state_id) };
        return surfacePick(this.#surface, province, this.#projection?.provinces[String(province.id)], drill);
      }
    }
    return null;
  }

  #connectControls() {
    const canvas = this.#canvas;
    let drag: { pointer: number; downX: number; downY: number; x: number; y: number; moved: boolean } | undefined;
    canvas.addEventListener("pointerdown", event => {
      if (event.button !== 0 || drag) return;
      canvas.setPointerCapture(event.pointerId);
      drag = { pointer: event.pointerId, downX: event.clientX, downY: event.clientY, x: this.#x, y: this.#y, moved: false };
    });
    canvas.addEventListener("pointerleave", () => this.onHover(null));
    canvas.addEventListener("pointermove", event => {
      if (!drag) {
        const rect = canvas.getBoundingClientRect();
        this.onHover(this.#pick(event.clientX - rect.left, event.clientY - rect.top, event.altKey || event.shiftKey), event);
        return;
      }
      if (drag.pointer !== event.pointerId) return;
      const dx = event.clientX - drag.downX;
      const dy = event.clientY - drag.downY;
      if (Math.hypot(dx, dy) > 4) drag.moved = true;
      if (!drag.moved) return;
      this.onHover(null);
      canvas.classList.add("dragging");
      this.#x = drag.x + dx;
      this.#y = drag.y + dy;
      this.#requestFrame();
    });
    canvas.addEventListener("pointerup", event => {
      if (drag?.pointer !== event.pointerId) return;
      if (!drag.moved) {
        const rect = canvas.getBoundingClientRect();
        this.#select(this.#pick(event.clientX - rect.left, event.clientY - rect.top, event.altKey || event.shiftKey));
      }
    });
    canvas.addEventListener("lostpointercapture", () => {
      drag = undefined;
      canvas.classList.remove("dragging");
    });
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
      const delta = Math.max(-400, Math.min(400, event.deltaY * multiplier));
      this.zoom(Math.exp(-delta * .002), event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false });
    canvas.addEventListener("keydown", event => {
      switch (event.key) {
        case "+": case "=": this.zoom(1.4); break;
        case "-": this.zoom(1 / 1.4); break;
        case "Home": this.reset(); break;
        case "ArrowLeft": this.#x += 45; break;
        case "ArrowRight": this.#x -= 45; break;
        case "ArrowUp": this.#y += 45; break;
        case "ArrowDown": this.#y -= 45; break;
        default: return;
      }
      event.preventDefault();
      this.#requestFrame();
    });
  }

  #requestFrame() {
    if (this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      this.#draw();
    });
  }

  #region(province: number, surface = this.#surface): string | undefined {
    const control = this.#projection?.provinces[String(province)];
    if (surface === "owner" || surface === "terrain") return control?.owner_id;
    if (surface === "controller") return control?.controller_id;
    return control?.market_zone_id;
  }

  #boundaries(surface: Surface): Borders | null {
    if (!this.#projection) return null;
    const arcs = new Map<number, Set<string>>();
    const shared = new Set<number>();
    for (const id of Object.keys(this.#projection.provinces)) {
      const province = this.#shapes.get(Number(id))?.province;
      const region = this.#region(Number(id), surface);
      if (province?.kind !== "land" || !region) continue;
      for (const ring of province.rings) for (const ref of ring) {
        const key = Math.abs(ref);
        const prior = arcs.get(key);
        if (prior) {
          prior.add(region);
          shared.add(key);
        } else arcs.set(key, new Set([region]));
      }
    }
    const paths: Borders = { shared: new Path2D(), coast: new Path2D(), coverage: new Path2D() };
    for (const [ref, regions] of arcs) {
      if (shared.has(ref) && regions.size === 1) continue;
      const path = shared.has(ref) ? paths.shared : this.#waterArcs.has(ref) ? paths.coast : paths.coverage;
      const arc = this.#map.arcs[ref - 1]!;
      path.moveTo(arc[0]!, arc[1]!);
      for (let i = 2; i < arc.length; i += 2) path.lineTo(arc[i]!, arc[i + 1]!);
    }
    return paths;
  }

  #drawBorders(borders: Borders, selected: boolean) {
    const context = this.#context;
    const scale = this.#scale;
    context.lineWidth = (selected ? 3 : 1.65) / scale;
    context.strokeStyle = selected ? "#ffe098" : "#e4ecd5";
    context.stroke(borders.shared);
    context.strokeStyle = selected ? "#ffe098" : "#8fb9c5";
    context.stroke(borders.coast);
    context.strokeStyle = selected ? "#ffe098" : "#c5cdb2";
    context.setLineDash([4 / scale, 3 / scale]);
    context.stroke(borders.coverage);
    context.setLineDash([]);
  }

  #landColor(province: ProvincePolygon): string {
    if (this.#surface === "terrain") return landColors[province.terrain] ?? landColors.plains!;
    const region = this.#region(province.id);
    if (!region) return "#56635d";
    if (this.#surface !== "price") return regionColor(region);
    const market = this.#projection?.markets[region];
    const price = priceIn(market, this.#good, this.#currency, this.#projection?.monetary);
    if (price === undefined) return "#56635d";
    const [low, high] = this.#priceBounds;
    const range = high > low ? (price - low) / (high - low) : .5;
    return `hsl(${Math.round(210 - 190 * range)} 52% ${50 + 10 * range}%)`;
  }

  #paint(context: CanvasRenderingContext2D, shape: ProvinceShape, lineWidth: number) {
    const { province, outline } = shape;
    if (this.#terrain && (province.kind !== "land" || !this.#region(province.id))) return;
    context.fillStyle = province.kind === "land" ? this.#landColor(province) : waterColors[province.kind];
    if (this.#terrain) context.globalAlpha = .53;
    context.fill(outline, "evenodd");
    context.globalAlpha = 1;
    if (this.#terrain) return;
    context.lineWidth = lineWidth;
    context.strokeStyle = province.kind === "land" ? "#273e3877" : "#233f5255";
    context.stroke(outline);
  }

  #layer(): HTMLCanvasElement {
    const cached = this.#surface === "terrain" ? this.#terrainCache : this.#surfaceCache;
    if (cached) return cached;
    const layer = document.createElement("canvas");
    layer.width = this.#map.width;
    layer.height = this.#map.height;
    const context = layer.getContext("2d")!;
    for (const shape of this.#shapes.values()) this.#paint(context, shape, .65);
    if (this.#surface === "terrain") this.#terrainCache = layer;
    else this.#surfaceCache = layer;
    return layer;
  }

  #draw() {
    const context = this.#context;
    const dpr = window.devicePixelRatio || 1;
    const scale = this.#scale;
    context.resetTransform();
    context.fillStyle = "#294858";
    context.fillRect(0, 0, this.#canvas.width, this.#canvas.height);
    context.setTransform(scale * dpr, 0, 0, scale * dpr, this.#x * dpr, this.#y * dpr);
    const [left, top] = this.#toWorld(0, 0);
    const [right, bottom] = this.#toWorld(this.#canvas.clientWidth, this.#canvas.clientHeight);
    const viewport: Bounds = [left, top, right, bottom];
    if (this.#terrain) context.drawImage(this.#terrain, 0, 0);
    if (!this.#terrain || this.#surface !== "terrain") {
      if (scale * dpr < 1.5) context.drawImage(this.#layer(), 0, 0);
      else for (const shape of this.#provinceGrid.search(viewport)) this.#paint(context, shape, .65 / scale);
    }

    if (this.#riverLayer && this.#riverPath) {
      context.strokeStyle = "#5c9fc6";
      context.lineWidth = 1.2 / scale;
      context.stroke(this.#riverPath);
    }
    if (this.#borders && (this.#surface !== "terrain" || this.#terrainBorders)) this.#drawBorders(this.#borders, false);
    if (this.#country) this.#highlight({ mode: "country", id: this.#country });

    if (this.#mode === "railway" || this.#mode === "supply") {
      context.strokeStyle = "#e1af6b";
      context.lineWidth = 1.15 / scale;
      context.lineJoin = "round";
      context.stroke(this.#railPath);
      context.fillStyle = "#f8cf80";
      const points = new Path2D();
      const radius = (this.#mode === "supply" ? 2.7 : 1.6) / scale;
      for (const id of this.#supply.values()) {
        const [x, y] = this.#anchor(id);
        points.moveTo(x + radius, y);
        points.arc(x, y, radius, 0, Math.PI * 2);
      }
      context.fill(points);
    }

    if (this.#transport) this.#drawTransport();
    if (this.#coverage) this.#drawSupply();
    if (!this.#transport && !this.#coverage && (this.#routeLayer || this.#mode === "link")) this.#drawRoutes();
    if (!this.#transport && !this.#coverage && this.#freightLayer) {
      context.strokeStyle = "#82dcd1";
      context.lineWidth = 2 / scale;
      context.stroke(this.#serviceRoutes);
      context.strokeStyle = "#82a6ab";
      context.setLineDash([4 / scale, 4 / scale]);
      context.stroke(this.#inactiveWaterRoutes);
      context.setLineDash([]);
      context.fillStyle = "#b8eee3";
      const size = 5 / scale;
      for (const [x, y] of this.#waterPorts) context.fillRect(x - size / 2, y - size / 2, size, size);
    }
    if (!this.#transport && !this.#coverage && (this.#forceLayer || this.#mode === "force")) this.#drawForces();
    this.#drawPlaces(viewport);
    if (this.#selection && this.#selection.mode !== "country") this.#highlight(this.#selection);
    context.resetTransform();
  }

  #drawTransport() {
    const context = this.#context, scale = this.#scale;
    for (const { edge, points, path } of this.#transportShapes) {
      const water = edge.mode === "river" || edge.mode === "coastal" || edge.mode === "ocean";
      const color = edge.passable === false ? "#ee8073" : edge.passable === null ? "#adb9bf" :
        water ? "#63d9df" : edge.mode === "rail" ? "#fed183" : "#c7e9a7";
      context.strokeStyle = color;
      context.lineWidth = (edge.traffic ? 3.1 : edge.direction === "transit" ? 1.3 : 1.9) / scale;
      context.setLineDash(edge.evidence === "schematic" || edge.direction === "transit" ? [5 / scale, 4 / scale] : []);
      context.stroke(path);
      context.setLineDash([]);
      const middle = Math.floor((points.length - 1) / 2);
      const start = points[middle]!, end = points[middle + 1]!;
      const angle = Math.atan2(end[1] - start[1], end[0] - start[0]);
      const x = start[0] * .4 + end[0] * .6, y = start[1] * .4 + end[1] * .6;
      context.beginPath();
      context.moveTo(x + Math.cos(angle + 2.5) * 5 / scale, y + Math.sin(angle + 2.5) * 5 / scale);
      context.lineTo(x, y);
      context.lineTo(x + Math.cos(angle - 2.5) * 5 / scale, y + Math.sin(angle - 2.5) * 5 / scale);
      context.stroke();
    }
    const size = 5 / scale;
    for (const facility of this.#transport?.facilities ?? []) for (const province of facility.province_ids) {
      if (!this.#shapes.has(province)) continue;
      const [x, y] = this.#anchor(province);
      context.fillStyle = facility.evidence === "confirmed" ? "#e5ddb9" : "#899ba3";
      context.fillRect(x - size / 2, y - size / 2, size, size);
    }
  }

  #drawSupply() {
    const context = this.#context;
    if (this.#supplySettlement) {
      for (const row of this.#coverage?.settlement.provinces ?? []) {
        const shape = this.#shapes.get(row.province_id);
        if (!shape) continue;
        if (row.demand > 0) {
          context.fillStyle = row.shortage > 0 ? "#df765bd0" : "#58b89bd0";
          context.fill(shape.outline, "evenodd");
        }
        if (row.received > 0) {
          const [x, y] = this.#anchor(row.province_id);
          context.beginPath();
          context.arc(x, y, 3.5 / this.#scale, 0, Math.PI * 2);
          context.fillStyle = "#b9e3ff";
          context.fill();
        }
      }
      return;
    }
    const colors = { covered: "#58b89bd0", limited: "#e7bb67c0", disconnected: "#df765bd0", unknown: "#a5acb573" };
    for (const row of this.#coverage?.coverage ?? []) {
      const shape = this.#shapes.get(row.province_id);
      if (!shape) continue;
      context.fillStyle = colors[row.state];
      context.fill(shape.outline, "evenodd");
    }
  }

  #drawPlaces(viewport: Bounds) {
    const s = this.#scale;
    if (s < Math.max(.9, this.#fit * 4.8)) return;
    const context = this.#context;
    const used: Point[] = [];
    context.font = `600 ${12 / s}px system-ui, sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "top";
    context.lineWidth = 3 / s;
    context.strokeStyle = "#243730c7";
    context.fillStyle = "#ffeed0";
    const candidates = [...this.#provinceGrid.search(viewport)].filter(item => item.province.kind === "land" &&
      !item.province.name.startsWith("省份 ") && (s >= 2.6 || Boolean(this.#projection?.provinces[item.province.id])));
    candidates.sort((a, b) => Number(b.province.terrain === "urban") - Number(a.province.terrain === "urban") ||
      b.province.pixel_area - a.province.pixel_area);
    for (const { province } of candidates) {
      const [x, y] = province.label_point;
      if (x < viewport[0] || x > viewport[2] || y < viewport[1] || y > viewport[3] ||
        used.some(([fromX, fromY]) => Math.abs(x - fromX) < 92 / s && Math.abs(y - fromY) < 19 / s)) continue;
      used.push([x, y]);
      const label = geographicName(province.name);
      context.strokeText(label, x, y + 10 / s);
      context.fillText(label, x, y + 10 / s);
      if (used.length >= 64) break;
    }
  }
  #visibleRoute(link: MapLink) {
    if (this.#selection?.mode === "link" && this.#selection.id === link.id) return true;
    if (!matchingRoute(link, this.#routeFilter)) return false;
    const overview = this.#routeShapes.size > 24 && this.#scale < this.#fit * 2 && this.#mode !== "link";
    return !overview || link.passable === false || link.batches.length > 0;
  }

  #drawRoutes() {
    const context = this.#context;
    const scale = this.#scale;
    for (const { link, line, anchor } of this.#routeShapes.values()) {
      if (!this.#visibleRoute(link)) continue;
      context.lineWidth = 2.3 / scale;
      context.strokeStyle = link.passable === false ? "#f17e6e" : link.passable === true ? "#69d7bf" : "#9cabb2";
      context.setLineDash(link.passable === false ? [6 / scale, 4 / scale] : []);
      context.stroke(line);
      context.setLineDash([]);
      if (link.blocker?.reason === "province" && this.#shapes.has(link.blocker.province_id)) {
        const [x, y] = this.#anchor(link.blocker.province_id);
        const r = 3.8 / scale;
        context.beginPath();
        context.moveTo(x - r, y - r);
        context.lineTo(x + r, y + r);
        context.moveTo(x + r, y - r);
        context.lineTo(x - r, y + r);
        context.stroke();
      }
      if (link.batches.length > 0) {
        context.fillStyle = link.batches.some(item => item.status === "stranded" || item.status === "unavailable") ? "#f1a876" : "#f5d082";
        context.beginPath();
        context.arc(...anchor, 4 / scale, 0, Math.PI * 2);
        context.fill();
      }
    }
  }

  #drawForces() {
    const context = this.#context;
    const scale = this.#scale;
    context.font = `${11 / scale}px system-ui, sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    for (const { force, anchor: [x, y], offset } of this.#forceShapes.values()) {
      const center = x + offset * 24 / scale;
      context.fillStyle = regionColor(force.country_id);
      context.strokeStyle = "#1a2a33";
      context.lineWidth = 1.4 / scale;
      context.fillRect(center - 11 / scale, y - 7 / scale, 22 / scale, 14 / scale);
      context.strokeRect(center - 11 / scale, y - 7 / scale, 22 / scale, 14 / scale);
      context.fillStyle = "#0d2028";
      context.fillText(({ infantry: "步", armor: "装", airforce: "空", navy: "海" } as Record<string, string>)[force.branch] ?? "军", center, y);
    }
  }

  #highlight({ mode, id }: Selection) {
    const context = this.#context;
    context.strokeStyle = "#fcf3c7";
    context.lineWidth = 2.35 / this.#scale;
    if (mode === "railway") {
      const provinces = this.#railways.get(id)!.province_ids;
      context.beginPath();
      context.moveTo(...this.#anchor(provinces[0]!));
      for (const province of provinces.slice(1)) context.lineTo(...this.#anchor(province));
      context.stroke();
      return;
    }
    if (mode === "supply") {
      context.beginPath();
      context.arc(...this.#anchor(this.#supply.get(id)!), 6 / this.#scale, 0, Math.PI * 2);
      context.stroke();
      return;
    }
    if (mode === "link") {
      const route = this.#routeShapes.get(id);
      if (route) context.stroke(route.line);
      return;
    }
    if (mode === "force") {
      const force = this.#forceShapes.get(id);
      if (force) context.strokeRect(force.anchor[0] + (force.offset * 24 - 12) / this.#scale,
        force.anchor[1] - 8 / this.#scale, 24 / this.#scale, 16 / this.#scale);
      return;
    }
    const ownership = this.#surface === "controller" ? "controller" : "owner";
    const key = JSON.stringify([mode, id, ownership]);
    let geometry = this.#highlightPaths.get(key);
    if (!geometry) {
      const ids = mode === "state" ? this.#stateMembers.get(Number(id)) ?? []
        : mode === "market" ? this.#marketMembers.get(id) ?? []
        : mode === "country" ? Object.keys(this.#projection?.provinces ?? {}).map(Number)
          .filter(province => this.#region(province, ownership) === id) : [Number(id)];
      const fill = new Path2D();
      const edge = new Path2D();
      const arcs = new Set<number>();
      for (const province of ids) {
        const shape = this.#shapes.get(province);
        if (!shape || (mode !== "province" && shape.province.kind !== "land")) continue;
        fill.addPath(shape.outline);
        for (const ring of shape.province.rings) for (const ref of ring) {
          const arc = Math.abs(ref);
          if (!arcs.delete(arc)) arcs.add(arc);
        }
      }
      for (const ref of arcs) {
        const arc = this.#map.arcs[ref - 1]!;
        edge.moveTo(arc[0]!, arc[1]!);
        for (let i = 2; i < arc.length; i += 2) edge.lineTo(arc[i]!, arc[i + 1]!);
      }
      geometry = { fill, edge };
      if (this.#highlightPaths.size >= 32) this.#highlightPaths.clear();
      this.#highlightPaths.set(key, geometry);
    }
    context.fillStyle = "#fff4c82b";
    context.fill(geometry.fill, "evenodd");
    context.stroke(geometry.edge);
  }
}

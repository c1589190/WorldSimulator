interface Raster {
  readonly width: number;
  readonly height: number;
  /** 每个像素中的值是省份定义表下标。 */
  readonly labels: Int32Array;
}

interface Arc {
  readonly start: number;
  readonly end: number;
  readonly firstDirection: number;
  readonly lastDirection: number;
  readonly left: number;
  readonly right: number;
  readonly coordinates: number[];
}

interface FaceEdge {
  readonly ref: number;
  readonly start: number;
  readonly end: number;
  readonly departure: number;
  readonly arrival: number;
}

export interface ProvinceBoundary {
  readonly rings: number[][];
  readonly neighbors: Set<number>;
}

/** 在像素共享边上建图。所有省份引用同一条边界，简化只删除共线点。 */
export function traceBoundaries(raster: Raster, provinceCount: number): {
  arcs: number[][];
  boundaries: ProvinceBoundary[];
} {
  const { width, height, labels } = raster;
  const stride = width + 1;
  const exterior = -1;
  const starts: number[] = [0];
  const ends: number[] = [0];
  const lefts: number[] = [exterior];
  const rights: number[] = [exterior];
  const incident = new Map<number, number[]>();

  function addIncident(vertex: number, edge: number) {
    const edges = incident.get(vertex);
    if (edges) edges.push(edge);
    else incident.set(vertex, [edge]);
  }

  function addEdge(start: number, end: number, left: number, right: number) {
    const edge = starts.length;
    starts.push(start);
    ends.push(end);
    lefts.push(left);
    rights.push(right);
    addIncident(start, edge);
    addIncident(end, -edge);
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      const corner = y * stride + x;
      const face = labels[pixel]!;
      const above = y === 0 ? exterior : labels[pixel - width]!;
      const west = x === 0 ? exterior : labels[pixel - 1]!;
      if (above !== face) addEdge(corner, corner + 1, above, face);
      if (west !== face) addEdge(corner, corner + stride, face, west);
      if (x === width - 1) addEdge(corner + 1, corner + 1 + stride, exterior, face);
      if (y === height - 1) addEdge(corner + stride, corner + stride + 1, face, exterior);
    }
  }

  function endOf(edge: number): number {
    return edge > 0 ? ends[edge]! : starts[-edge]!;
  }

  function direction(start: number, end: number): number {
    switch (end - start) {
      case 1: return 0;
      case stride: return 1;
      case -1: return 2;
      default: return 3;
    }
  }

  const visited = new Uint8Array(starts.length);
  const arcs: Arc[] = [];
  function traceArc(start: number, firstEdge: number) {
    const coordinates = [start % stride, Math.floor(start / stride)];
    let edge = firstEdge;
    let vertex = start;
    const firstDirection = direction(start, endOf(edge));
    let lastDirection = firstDirection;
    for (;;) {
      visited[Math.abs(edge)] = 1;
      const end = endOf(edge);
      const movement = direction(vertex, end);
      if (movement !== lastDirection) coordinates.push(vertex % stride, Math.floor(vertex / stride));
      vertex = end;
      lastDirection = movement;
      const exits = incident.get(end)!;
      if (end === start || exits.length !== 2) break;
      edge = exits[0] === -edge ? exits[1]! : exits[0]!;
    }
    coordinates.push(vertex % stride, Math.floor(vertex / stride));
    const id = Math.abs(firstEdge);
    const left = (firstEdge > 0 ? lefts : rights)[id]!;
    const right = (firstEdge > 0 ? rights : lefts)[id]!;
    arcs.push({ start, end: vertex, firstDirection, lastDirection, left, right, coordinates });
  }

  for (const [vertex, edges] of incident) {
    if (edges.length === 2) continue;
    for (const edge of edges) {
      if (!visited[Math.abs(edge)]) traceArc(vertex, edge);
    }
  }
  for (let edge = 1; edge < starts.length; edge++) {
    if (!visited[edge]) traceArc(starts[edge]!, edge);
  }

  const faces = Array.from({ length: provinceCount }, () => ({
    neighbors: new Set<number>(),
    edges: [] as FaceEdge[],
  }));
  for (const [index, arc] of arcs.entries()) {
    const ref = index + 1;
    if (arc.right !== exterior) {
      faces[arc.right]!.edges.push({
        ref, start: arc.start, end: arc.end, departure: arc.firstDirection, arrival: arc.lastDirection,
      });
    }
    if (arc.left !== exterior) {
      faces[arc.left]!.edges.push({
        ref: -ref, start: arc.end, end: arc.start,
        departure: (arc.lastDirection + 2) % 4, arrival: (arc.firstDirection + 2) % 4,
      });
    }
    if (arc.left !== exterior && arc.right !== exterior) {
      faces[arc.left]!.neighbors.add(arc.right);
      faces[arc.right]!.neighbors.add(arc.left);
    }
  }

  return {
    arcs: arcs.map(arc => arc.coordinates),
    boundaries: faces.map(({ edges, neighbors }) => ({ rings: buildRings(edges), neighbors })),
  };
}

function buildRings(edges: readonly FaceEdge[]): number[][] {
  const exits = new Map<number, FaceEdge[]>();
  for (const edge of edges) {
    const choices = exits.get(edge.start);
    if (choices) choices.push(edge);
    else exits.set(edge.start, [edge]);
  }
  // 省份始终在行进方向右侧。交角优先右转，让对角相碰的飞地各自闭合。
  const turnRank = [1, 0, 3, 2];
  const used = new Set<number>();
  const rings: number[][] = [];
  for (const first of edges) {
    if (used.has(first.ref)) continue;
    const ring: number[] = [];
    let current = first;
    do {
      if (used.has(current.ref)) throw new Error("共享弧段无法闭合为省份边界");
      used.add(current.ref);
      ring.push(current.ref);
      const candidates = exits.get(current.end);
      if (!candidates) throw new Error("省份边界存在断点");
      const incoming = current.arrival;
      current = candidates.reduce((best, candidate) => {
        const rank = (edge: FaceEdge) => turnRank[(edge.departure - incoming + 4) % 4]!;
        return rank(candidate) < rank(best) ? candidate : best;
      });
    } while (current !== first);
    rings.push(ring);
  }
  return rings;
}

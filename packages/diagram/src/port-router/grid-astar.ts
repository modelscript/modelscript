// SPDX-License-Identifier: AGPL-3.0-or-later

import { countPolylineWireCrossings, segmentIntersectsRect } from "./geometry.js";
import { pruneOrthogonalLoops, simplifyCollinearPoints } from "./polyline-cleanup.js";
import type { PointLike, RectLike } from "./types.js";

/** Search state node used by the Hanan grid A* router. */
interface GridNode {
  /** Grid X coordinate. */
  x: number;
  /** Grid Y coordinate. */
  y: number;
  /** Direction of arrival at this node (`"h"` horizontal, `"v"` vertical, or `"none"` at start). */
  dir: "h" | "v" | "none";
  /** Accumulated path cost (`g + h` plus bend penalties). */
  cost: number;
  /** Number of 90-degree bends accumulated along the path. */
  bends: number;
  /** Total estimated cost (g + h) used by priority queue. */
  f?: number | undefined;
  /** Predecessor node along the lowest-cost path. */
  parent?: GridNode | undefined;
}

/**
 * Zero-dependency min-binary heap priority queue for A* routing.
 * Replaces O(N log N) Array.prototype.sort and O(N) Array.prototype.shift thrashing in pathfinding loops.
 */
export class BinaryHeap<T> {
  private readonly data: T[] = [];

  constructor(private readonly scoreFn: (item: T) => number) {}

  get size(): number {
    return this.data.length;
  }

  push(item: T): void {
    this.data.push(item);
    this.bubbleUp(this.data.length - 1);
  }

  pop(): T | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0]!;
    const bottom = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = bottom;
      this.sinkDown(0);
    }
    return top;
  }

  peek(): T | undefined {
    return this.data[0];
  }

  clear(): void {
    this.data.length = 0;
  }

  private bubbleUp(n: number): void {
    const item = this.data[n]!;
    const score = this.scoreFn(item);
    while (n > 0) {
      const parentN = (n - 1) >> 1;
      const parent = this.data[parentN]!;
      if (score >= this.scoreFn(parent)) break;
      this.data[n] = parent;
      n = parentN;
    }
    this.data[n] = item;
  }

  private sinkDown(n: number): void {
    const length = this.data.length;
    const item = this.data[n]!;
    const elemScore = this.scoreFn(item);

    while (true) {
      const child2N = (n + 1) << 1;
      const child1N = child2N - 1;
      let swap: number | null = null;
      let swapScore = elemScore;

      if (child1N < length) {
        const child1 = this.data[child1N]!;
        const child1Score = this.scoreFn(child1);
        if (child1Score < elemScore) {
          swap = child1N;
          swapScore = child1Score;
        }
      }

      if (child2N < length) {
        const child2 = this.data[child2N]!;
        const child2Score = this.scoreFn(child2);
        if (child2Score < swapScore) {
          swap = child2N;
        }
      }

      if (swap === null) break;
      this.data[n] = this.data[swap]!;
      this.data[swap] = item;
      n = swap;
    }
  }
}

/**
 * Routes an orthogonal path on a 2D occupancy grid (`cols x rows`) using the WebAssembly
 * binary-heap A* kernel (`diagram_route_orthogonal_astar`) when available.
 */
interface DiagramAStarWasmExports {
  __new: (size: number, id: number) => number;
  __pin?: ((ptr: number) => number) | undefined;
  __unpin?: ((ptr: number) => void) | undefined;
  memory: { buffer: ArrayBufferLike };
  diagram_route_orthogonal_astar: (
    cols: number,
    rows: number,
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    startDir: number,
    bendPenalty: number,
    crossingPenalty: number,
    gridPtr: number,
    gScorePtr: number,
    parentPtr: number,
    closedPtr: number,
    heapStatesPtr: number,
    heapPrioritiesPtr: number,
    outWaypointsPtr: number,
    maxWaypoints: number,
  ) => number;
}

interface DiagramAStarScratch {
  wasm: DiagramAStarWasmExports;
  maxCells: number;
  gridPtr: number;
  gScorePtr: number;
  parentPtr: number;
  closedPtr: number;
  heapStatesPtr: number;
  heapPrioritiesPtr: number;
  outWaypointsPtr: number;
}

let diagramAStarScratch: DiagramAStarScratch | null = null;

function ensureDiagramAStarScratch(wasm: DiagramAStarWasmExports, totalCells: number): DiagramAStarScratch {
  if (diagramAStarScratch && diagramAStarScratch.wasm === wasm && diagramAStarScratch.maxCells >= totalCells) {
    return diagramAStarScratch;
  }
  if (diagramAStarScratch && diagramAStarScratch.wasm === wasm && typeof wasm.__unpin === "function") {
    const old = diagramAStarScratch;
    for (const ptr of [
      old.gridPtr,
      old.gScorePtr,
      old.parentPtr,
      old.closedPtr,
      old.heapStatesPtr,
      old.heapPrioritiesPtr,
      old.outWaypointsPtr,
    ]) {
      try {
        wasm.__unpin(ptr);
      } catch {
        // ignore if runtime lacks pin tracking
      }
    }
  }
  const maxCells = Math.max(totalCells, 16384);
  const totalStates = maxCells * 4;
  const maxWaypoints = Math.min(maxCells, 1024);
  const alloc = (bytes: number): number => {
    const ptr = wasm.__new(bytes, 0);
    if (typeof wasm.__pin === "function") {
      try {
        wasm.__pin(ptr);
      } catch {
        // ignore
      }
    }
    return ptr;
  };

  diagramAStarScratch = {
    wasm,
    maxCells,
    gridPtr: alloc(maxCells),
    gScorePtr: alloc(totalStates * 8),
    parentPtr: alloc(totalStates * 4),
    closedPtr: alloc(totalStates),
    heapStatesPtr: alloc(totalStates * 4),
    heapPrioritiesPtr: alloc(totalStates * 8),
    outWaypointsPtr: alloc(maxWaypoints * 2 * 4),
  };
  return diagramAStarScratch;
}

export function routeOrthogonalGridAStar(options: {
  cols: number;
  rows: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  startDir?: number | undefined;
  bendPenalty?: number | undefined;
  crossingPenalty?: number | undefined;
  grid: Uint8Array;
}): [number, number][] {
  const { cols, rows, startX, startY, endX, endY, grid } = options;
  const wasm =
    typeof globalThis !== "undefined"
      ? (globalThis as { __modelscript_wasm_exports__?: Partial<DiagramAStarWasmExports> | undefined })
          .__modelscript_wasm_exports__
      : null;
  if (wasm && typeof wasm.diagram_route_orthogonal_astar === "function" && wasm.__new && wasm.memory) {
    const validWasm = wasm as DiagramAStarWasmExports;
    // Each grid cell has 4 directional states (N, E, S, W) to penalize 90-degree bends accurately
    const totalCells = cols * rows;
    const maxWaypoints = Math.min(totalCells, 1024);
    const sc = ensureDiagramAStarScratch(validWasm, totalCells);

    // Copy occupancy grid (0 = free, 1 = obstacle, 2 = existing wire) into WASM linear memory
    new Uint8Array(validWasm.memory.buffer, sc.gridPtr, totalCells).set(grid.subarray(0, totalCells));

    const count: number = validWasm.diagram_route_orthogonal_astar(
      cols,
      rows,
      startX,
      startY,
      endX,
      endY,
      options.startDir ?? -1,
      options.bendPenalty ?? 2.5,
      options.crossingPenalty ?? 4.0,
      sc.gridPtr,
      sc.gScorePtr,
      sc.parentPtr,
      sc.closedPtr,
      sc.heapStatesPtr,
      sc.heapPrioritiesPtr,
      sc.outWaypointsPtr,
      maxWaypoints,
    );

    // Unpack interleaved (x, y) int32 waypoint pairs returned by the WASM kernel
    const outView = new Int32Array(validWasm.memory.buffer, sc.outWaypointsPtr, count * 2);
    const waypoints: [number, number][] = [];
    for (let i = 0; i < count; i++) {
      waypoints.push([outView[i * 2]!, outView[i * 2 + 1]!]);
    }
    return waypoints;
  }

  // Deterministic obstacle-aware orthogonal routing when WASM router is not loaded or fails
  return routeOrthogonalGridAStarPureTs(cols, rows, startX, startY, endX, endY, grid, options.bendPenalty ?? 2.5);
}

/**
 * Pure-TypeScript obstacle-aware orthogonal A* grid router for fallback when WASM is not loaded.
 */
function routeOrthogonalGridAStarPureTs(
  cols: number,
  rows: number,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  grid: Uint8Array,
  bendPenalty = 2.5,
): [number, number][] {
  const sX = Math.round(startX);
  const sY = Math.round(startY);
  const eX = Math.round(endX);
  const eY = Math.round(endY);

  if (sX === eX && sY === eY) {
    return [[sX, sY]];
  }

  const isSegmentFree = (x0: number, y0: number, x1: number, y1: number): boolean => {
    const minX = Math.min(x0, x1);
    const maxX = Math.max(x0, x1);
    const minY = Math.min(y0, y1);
    const maxY = Math.max(y0, y1);
    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        if ((x === sX && y === sY) || (x === eX && y === eY)) continue;
        if (x >= 0 && x < cols && y >= 0 && y < rows) {
          if (grid[x + y * cols] === 1) return false;
        }
      }
    }
    return true;
  };

  // Straight line check
  if ((sX === eX || sY === eY) && isSegmentFree(sX, sY, eX, eY)) {
    return [
      [sX, sY],
      [eX, eY],
    ];
  }

  // Option A: Horizontal first -> (midX, sY) -> (midX, eY) -> (eX, eY)
  const midX = Math.round((sX + eX) / 2);
  if (isSegmentFree(sX, sY, midX, sY) && isSegmentFree(midX, sY, midX, eY) && isSegmentFree(midX, eY, eX, eY)) {
    return [
      [sX, sY],
      [midX, sY],
      [midX, eY],
      [eX, eY],
    ];
  }

  // Option B: Vertical first -> (sX, midY) -> (eX, midY) -> (eX, eY)
  const midY = Math.round((sY + eY) / 2);
  if (isSegmentFree(sX, sY, sX, midY) && isSegmentFree(sX, midY, eX, midY) && isSegmentFree(eX, midY, eX, eY)) {
    return [
      [sX, sY],
      [sX, midY],
      [eX, midY],
      [eX, eY],
    ];
  }

  // Full A* search on grid
  const total = cols * rows;
  if (total === 0 || total > 50000) {
    return [
      [sX, sY],
      [midX, sY],
      [midX, eY],
      [eX, eY],
    ];
  }

  const DIRS: [number, number][] = [
    [0, -1],
    [1, 0],
    [0, 1],
    [-1, 0],
  ];
  const gScore = new Float32Array(total * 4).fill(Infinity);
  const parent = new Int32Array(total * 4).fill(-1);

  const openSet: number[] = [];
  const fScoreMap: number[] = [];

  const startIndex = sY * cols + sX;
  const endIndex = eY * cols + eX;

  for (let d = 0; d < 4; d++) {
    const sId = startIndex * 4 + d;
    gScore[sId] = 0;
    const h = Math.abs(sX - eX) + Math.abs(sY - eY);
    openSet.push(sId);
    fScoreMap.push(h);
  }

  let foundEndState = -1;
  let iterations = 0;
  const maxIterations = Math.min(total * 2, 8000);

  while (openSet.length > 0 && iterations++ < maxIterations) {
    let bestIdx = 0;
    let minF = fScoreMap[0]!;
    for (let i = 1; i < openSet.length; i++) {
      if (fScoreMap[i]! < minF) {
        minF = fScoreMap[i]!;
        bestIdx = i;
      }
    }

    const currState = openSet[bestIdx]!;
    openSet.splice(bestIdx, 1);
    fScoreMap.splice(bestIdx, 1);

    const currCell = Math.floor(currState / 4);
    const currDir = currState % 4;
    const cx = currCell % cols;
    const cy = Math.floor(currCell / cols);

    if (currCell === endIndex) {
      foundEndState = currState;
      break;
    }

    for (let nd = 0; nd < 4; nd++) {
      if (Math.abs(nd - currDir) === 2) continue; // no 180 reversals
      const [dx, dy] = DIRS[nd]!;
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
      const nextCell = ny * cols + nx;
      if (grid[nextCell] === 1 && nextCell !== endIndex) continue;

      const isBend = nd !== currDir;
      const cost = 1.0 + (isBend ? bendPenalty : 0) + (grid[nextCell] === 2 ? 3.0 : 0);
      const tentativeG = gScore[currState]! + cost;
      const nextState = nextCell * 4 + nd;

      if (tentativeG < gScore[nextState]!) {
        gScore[nextState] = tentativeG;
        parent[nextState] = currState;
        const h = Math.abs(nx - eX) + Math.abs(ny - eY);
        openSet.push(nextState);
        fScoreMap.push(tentativeG + h);
      }
    }
  }

  if (foundEndState === -1) {
    return [
      [sX, sY],
      [midX, sY],
      [midX, eY],
      [eX, eY],
    ];
  }

  const rawPath: [number, number][] = [];
  let s = foundEndState;
  while (s !== -1) {
    const c = Math.floor(s / 4);
    rawPath.push([c % cols, Math.floor(c / cols)]);
    s = parent[s]!;
  }
  rawPath.reverse();

  if (rawPath.length <= 2) return rawPath;
  const compressed: [number, number][] = [rawPath[0]!];
  for (let i = 1; i < rawPath.length - 1; i++) {
    const prev = compressed[compressed.length - 1]!;
    const curr = rawPath[i]!;
    const next = rawPath[i + 1]!;
    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    if ((dx1 === 0 && dx2 !== 0) || (dy1 === 0 && dy2 !== 0) || (dx1 !== 0 && dx2 === 0) || (dy1 !== 0 && dy2 === 0)) {
      compressed.push(curr);
    }
  }
  compressed.push(rawPath[rawPath.length - 1]!);
  return compressed;
}

/**
 * Discovers and traverses internal corridor channels between obstacles using A* pathfinding.
 * Prefers minimal-bend highway corridors through inter-block gaps over outer bounding box detours.
 */
export function findInternalChannelRoute(
  source: PointLike,
  target: PointLike,
  obstacles: RectLike[],
  padding = 10,
  bendPenalty = 35,
  existingWires?: PointLike[][],
): PointLike[] | null {
  if (obstacles.length === 0) return null;

  const xs = new Set<number>([source.x, target.x]);
  const ys = new Set<number>([source.y, target.y]);

  for (const obs of obstacles) {
    xs.add(obs.x - padding);
    xs.add(obs.x + obs.width + padding);
    ys.add(obs.y - padding);
    ys.add(obs.y + obs.height + padding);
  }

  // Add midpoints between obstacles that form horizontal or vertical corridors
  for (let i = 0; i < obstacles.length; i++) {
    const o1 = obstacles[i]!;
    for (let j = i + 1; j < obstacles.length; j++) {
      const o2 = obstacles[j]!;
      // Check if they share an overlapping Y band (corridor between X coordinates)
      const yOverlap = Math.min(o1.y + o1.height, o2.y + o2.height) - Math.max(o1.y, o2.y);
      if (yOverlap > 0) {
        const left = o1.x < o2.x ? o1 : o2;
        const right = o1.x < o2.x ? o2 : o1;
        const gapX = right.x - (left.x + left.width);
        if (gapX > padding * 2 && gapX < 350) {
          xs.add(Math.round((left.x + left.width + right.x) / 2));
        }
      }

      // Check if they share an overlapping X band (corridor between Y coordinates)
      const xOverlap = Math.min(o1.x + o1.width, o2.x + o2.width) - Math.max(o1.x, o2.x);
      if (xOverlap > 0) {
        const top = o1.y < o2.y ? o1 : o2;
        const bottom = o1.y < o2.y ? o2 : o1;
        const gapY = bottom.y - (top.y + top.height);
        if (gapY > padding * 2 && gapY < 350) {
          ys.add(Math.round((top.y + top.height + bottom.y) / 2));
        }
      }
    }
  }

  const sortedX = Array.from(xs).sort((a, b) => a - b);
  const sortedY = Array.from(ys).sort((a, b) => a - b);

  const startH = Math.abs(target.x - source.x) + Math.abs(target.y - source.y);
  const open = new BinaryHeap<GridNode>((n) => n.f ?? n.cost);
  open.push({
    x: source.x,
    y: source.y,
    dir: "none",
    cost: 0,
    bends: 0,
    f: startH,
  });
  const closed = new Set<string>();

  const isSegmentValid = (p1: PointLike, p2: PointLike): boolean => {
    return !obstacles.some((r) => segmentIntersectsRect(p1, p2, r, padding - 2));
  };

  let iterations = 0;
  const maxIterations = 5000;
  while (open.size > 0 && iterations++ < maxIterations) {
    const curr = open.pop()!;
    if (curr.x === target.x && curr.y === target.y) {
      const path: PointLike[] = [];
      let c: GridNode | undefined = curr;
      while (c) {
        path.push({ x: c.x, y: c.y });
        c = c.parent;
      }
      path.reverse();

      const simplified = simplifyCollinearPoints(path, 0.001);
      return pruneOrthogonalLoops(simplified, { obstacles });
    }

    const stateKey = `${curr.x},${curr.y},${curr.dir}`;
    if (closed.has(stateKey)) continue;
    closed.add(stateKey);

    // Expand horizontal moves
    for (const nx of sortedX) {
      if (nx === curr.x) continue;
      const nextP: PointLike = { x: nx, y: curr.y };
      if (!isSegmentValid(curr, nextP)) continue;
      const dist = Math.abs(nx - curr.x);
      const isBend = curr.dir === "v";
      const bendCost = isBend ? bendPenalty : 0;
      let wireCost = 0;
      if (existingWires && existingWires.length > 0) {
        const stats = countPolylineWireCrossings([curr, nextP], existingWires);
        wireCost = stats.overlaps * 500 + stats.crossings * 50;
      }
      const nextCost = curr.cost + dist + bendCost + wireCost;
      const nextBends = curr.bends + (isBend ? 1 : 0);
      const remainingDist = Math.abs(target.x - nx) + Math.abs(target.y - curr.y);
      const minRemainingBends = nx !== target.x && curr.y !== target.y ? 1 : 0;
      const h = remainingDist + minRemainingBends * bendPenalty;
      open.push({
        x: nx,
        y: curr.y,
        dir: "h",
        cost: nextCost,
        bends: nextBends,
        f: nextCost + h,
        parent: curr,
      });
    }

    // Expand vertical moves
    for (const ny of sortedY) {
      if (ny === curr.y) continue;
      const nextP: PointLike = { x: curr.x, y: ny };
      if (!isSegmentValid(curr, nextP)) continue;
      const dist = Math.abs(ny - curr.y);
      const isBend = curr.dir === "h";
      const bendCost = isBend ? bendPenalty : 0;
      let wireCost = 0;
      if (existingWires && existingWires.length > 0) {
        const stats = countPolylineWireCrossings([curr, nextP], existingWires);
        wireCost = stats.overlaps * 500 + stats.crossings * 50;
      }
      const nextCost = curr.cost + dist + bendCost + wireCost;
      const nextBends = curr.bends + (isBend ? 1 : 0);
      const remainingDist = Math.abs(target.x - curr.x) + Math.abs(target.y - ny);
      const minRemainingBends = curr.x !== target.x && ny !== target.y ? 1 : 0;
      const h = remainingDist + minRemainingBends * bendPenalty;
      open.push({
        x: curr.x,
        y: ny,
        dir: "v",
        cost: nextCost,
        bends: nextBends,
        f: nextCost + h,
        parent: curr,
      });
    }
  }

  return null;
}

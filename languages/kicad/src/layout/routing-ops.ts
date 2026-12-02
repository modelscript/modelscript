// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Programmatic PCB Routing, Meander Length-Tuning,
 * Pad/Via Teardrop Filleting, and Ground / Guard Via Stitching.
 */

import type { KiCadArc, KiCadBoard, KiCadGraphicPoly, KiCadPad, KiCadSegment, KiCadVia } from "../types.js";

export interface DiffPairRouteOptions {
  netP: string;
  netN: string;
  layer?: string;
  widthMm?: number;
  spacingMm?: number;
  startP: [number, number];
  endP: [number, number];
  startN?: [number, number];
  endN?: [number, number];
  obstacles?: Array<{ minX: number; minY: number; maxX: number; maxY: number }>;
}

export interface DiffPairRouteResult {
  board: KiCadBoard;
  segmentsAdded: number;
  lengthPMm: number;
  lengthNMm: number;
  skewMm: number;
}

export interface MeanderOptions {
  net: string;
  targetLengthMm: number;
  amplitudeMm?: number;
  pitchMm?: number;
  layer?: string;
}

export interface MeanderResult {
  board: KiCadBoard;
  achievedLengthMm: number;
  addedLengthMm: number;
  lobesInserted: number;
}

export interface TeardropOptions {
  maxRatio?: number;
  minPadDiameterMm?: number;
}

export interface TeardropPolygon {
  layer: string;
  netName: string;
  vertices: Array<[number, number]>;
}

export interface TeardropResult {
  board: KiCadBoard;
  teardropsAdded: number;
  polygons: TeardropPolygon[];
}

export interface ViaStitchOptions {
  netName?: string;
  pitchMm?: number;
  insetMm?: number;
  drillMm?: number;
  sizeMm?: number;
  guardNet?: string;
  guardOffsetMm?: number;
}

export interface ViaStitchResult {
  board: KiCadBoard;
  viasAdded: number;
}

interface Box2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function segmentLengthMm(seg: Pick<KiCadSegment, "start" | "end">): number {
  return Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]);
}

function arcLengthMm(arc: KiCadArc): number {
  const [ax, ay] = arc.start;
  const [bx, by] = arc.mid;
  const [cx, cy] = arc.end;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-8) {
    return Math.hypot(bx - ax, by - ay) + Math.hypot(cx - bx, cy - by);
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const ang0 = Math.atan2(ay - uy, ax - ux);
  const angM = Math.atan2(by - uy, bx - ux);
  const ang1 = Math.atan2(cy - uy, cx - ux);
  const normPos = (ang: number): number => ((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const sweepCcw = normPos(ang1 - ang0);
  const midCcw = normPos(angM - ang0);
  const totalSweep = midCcw <= sweepCcw ? sweepCcw : sweepCcw - Math.PI * 2;
  return r * Math.abs(totalSweep);
}

function ensureNet(board: KiCadBoard, netName: string): number {
  const existing = board.nets.find((n) => n.name === netName);
  if (existing) return existing.id;
  let maxId = 0;
  for (const net of board.nets) {
    if (net.id > maxId) maxId = net.id;
  }
  const id = maxId + 1;
  board.nets.push({ id, name: netName });
  return id;
}

function pointDist(a: readonly [number, number], b: readonly [number, number]): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

function distPointToSegment(
  px: number,
  py: number,
  a: readonly [number, number],
  b: readonly [number, number],
): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-12) {
    return Math.hypot(px - a[0], py - a[1]);
  }
  const t = Math.max(0, Math.min(1, ((px - a[0]) * abx + (py - a[1]) * aby) / lenSq));
  return Math.hypot(px - (a[0] + t * abx), py - (a[1] + t * aby));
}

function distSegmentToSegment(
  a0: readonly [number, number],
  a1: readonly [number, number],
  b0: readonly [number, number],
  b1: readonly [number, number],
): number {
  if (segmentsProperlyIntersectOrTouch(a0, a1, b0, b1)) return 0;
  return Math.min(
    distPointToSegment(a0[0], a0[1], b0, b1),
    distPointToSegment(a1[0], a1[1], b0, b1),
    distPointToSegment(b0[0], b0[1], a0, a1),
    distPointToSegment(b1[0], b1[1], a0, a1),
  );
}

function orient2d(a: readonly [number, number], b: readonly [number, number], c: readonly [number, number]): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegmentBounding(
  p: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
): boolean {
  return (
    p[0] >= Math.min(a[0], b[0]) - 1e-9 &&
    p[0] <= Math.max(a[0], b[0]) + 1e-9 &&
    p[1] >= Math.min(a[1], b[1]) - 1e-9 &&
    p[1] <= Math.max(a[1], b[1]) + 1e-9
  );
}

function segmentsProperlyIntersectOrTouch(
  a0: readonly [number, number],
  a1: readonly [number, number],
  b0: readonly [number, number],
  b1: readonly [number, number],
): boolean {
  const o1 = orient2d(a0, a1, b0);
  const o2 = orient2d(a0, a1, b1);
  const o3 = orient2d(b0, b1, a0);
  const o4 = orient2d(b0, b1, a1);
  if (
    ((o1 > 1e-9 && o2 < -1e-9) || (o1 < -1e-9 && o2 > 1e-9)) &&
    ((o3 > 1e-9 && o4 < -1e-9) || (o3 < -1e-9 && o4 > 1e-9))
  ) {
    return true;
  }
  if (Math.abs(o1) <= 1e-9 && onSegmentBounding(b0, a0, a1)) return true;
  if (Math.abs(o2) <= 1e-9 && onSegmentBounding(b1, a0, a1)) return true;
  if (Math.abs(o3) <= 1e-9 && onSegmentBounding(a0, b0, b1)) return true;
  if (Math.abs(o4) <= 1e-9 && onSegmentBounding(a1, b0, b1)) return true;
  return false;
}

function pointInPolygon(x: number, y: number, vertices: readonly [number, number][]): boolean {
  const n = vertices.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const vi = vertices[i];
    const vj = vertices[j];
    if (!vi || !vj) continue;
    const xi = vi[0];
    const yi = vi[1];
    const xj = vj[0];
    const yj = vj[1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function distPointToPolygonEdges(x: number, y: number, vertices: readonly [number, number][]): number {
  const n = vertices.length;
  if (n < 2) return Infinity;
  let minD = Infinity;
  for (let i = 0; i < n; i++) {
    const a = vertices[i];
    const b = vertices[(i + 1) % n];
    if (!a || !b) continue;
    const d = distPointToSegment(x, y, a, b);
    if (d < minD) minD = d;
  }
  return minD;
}

function signedPolygonArea2(vertices: readonly [number, number][]): number {
  const n = vertices.length;
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const a = vertices[i];
    const b = vertices[(i + 1) % n];
    if (!a || !b) continue;
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  return area2;
}

function clipSegmentToBoxInterior(
  a: readonly [number, number],
  b: readonly [number, number],
  box: Box2D,
): { tEnter: number; tExit: number; enter: [number, number]; exit: [number, number] } | undefined {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;

  const checks: ReadonlyArray<[number, number]> = [
    [-dx, a[0] - box.minX],
    [dx, box.maxX - a[0]],
    [-dy, a[1] - box.minY],
    [dy, box.maxY - a[1]],
  ];

  for (const [p, q] of checks) {
    if (Math.abs(p) <= 1e-12) {
      if (q <= 1e-9) return undefined;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return undefined;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return undefined;
        if (r < t1) t1 = r;
      }
    }
  }

  if (t1 - t0 <= 1e-6) return undefined;
  return {
    tEnter: t0,
    tExit: t1,
    enter: [a[0] + t0 * dx, a[1] + t0 * dy],
    exit: [a[0] + t1 * dx, a[1] + t1 * dy],
  };
}

function boxPerimeterParam(pt: readonly [number, number], box: Box2D): number {
  const w = box.maxX - box.minX;
  const h = box.maxY - box.minY;
  const dBottom = Math.abs(pt[1] - box.minY);
  const dRight = Math.abs(pt[0] - box.maxX);
  const dTop = Math.abs(pt[1] - box.maxY);
  const dLeft = Math.abs(pt[0] - box.minX);
  const minD = Math.min(dBottom, dRight, dTop, dLeft);
  if (minD === dBottom) return pt[0] - box.minX;
  if (minD === dRight) return w + (pt[1] - box.minY);
  if (minD === dTop) return w + h + (box.maxX - pt[0]);
  return 2 * w + h + (box.maxY - pt[1]);
}

function boxPerimeterDetours(
  enter: [number, number],
  exit: [number, number],
  box: Box2D,
): [[number, number][], [number, number][]] {
  const w = box.maxX - box.minX;
  const h = box.maxY - box.minY;
  const perim = 2 * (w + h);
  const corners: Array<{ s: number; pt: [number, number] }> = [
    { s: 0, pt: [box.minX, box.minY] },
    { s: w, pt: [box.maxX, box.minY] },
    { s: w + h, pt: [box.maxX, box.maxY] },
    { s: 2 * w + h, pt: [box.minX, box.maxY] },
  ];

  const sEnter = boxPerimeterParam(enter, box);
  const sExit = boxPerimeterParam(exit, box);

  const forwardSpan = (sExit - sEnter + perim) % perim;
  const ccwCorners = corners
    .map((c) => ({ offset: (c.s - sEnter + perim) % perim, pt: c.pt }))
    .filter((c) => c.offset > 1e-6 && c.offset < forwardSpan - 1e-6)
    .sort((x, y) => x.offset - y.offset)
    .map((c) => c.pt);

  const backwardSpan = (sEnter - sExit + perim) % perim;
  const cwCorners = corners
    .map((c) => ({ offset: (sEnter - c.s + perim) % perim, pt: c.pt }))
    .filter((c) => c.offset > 1e-6 && c.offset < backwardSpan - 1e-6)
    .sort((x, y) => x.offset - y.offset)
    .map((c) => c.pt);

  return [
    [enter, ...ccwCorners, exit],
    [enter, ...cwCorners, exit],
  ];
}

function polylineLength(pts: readonly [number, number][]): number {
  let total = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (a && b) total += pointDist(a, b);
  }
  return total;
}

function simplifyPolyline(pts: readonly [number, number][]): [number, number][] {
  const deduped: [number, number][] = [];
  for (const pt of pts) {
    const prev = deduped[deduped.length - 1];
    if (!prev || pointDist(prev, pt) > 1e-6) {
      deduped.push([pt[0], pt[1]]);
    }
  }
  if (deduped.length <= 2) return deduped;

  const out: [number, number][] = [deduped[0]!];
  for (let i = 1; i + 1 < deduped.length; i++) {
    const prev = out[out.length - 1]!;
    const curr = deduped[i]!;
    const next = deduped[i + 1]!;
    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const l1 = Math.hypot(dx1, dy1);
    const l2 = Math.hypot(dx2, dy2);
    if (l1 <= 1e-7 || l2 <= 1e-7) continue;
    const cross = Math.abs((dx1 * dy2 - dy1 * dx2) / (l1 * l2));
    const dot = (dx1 * dx2 + dy1 * dy2) / (l1 * l2);
    if (cross < 1e-5 && dot > 0) {
      continue;
    }
    out.push(curr);
  }
  out.push(deduped[deduped.length - 1]!);
  return out;
}

function polylineIntersectsAnyBox(pts: readonly [number, number][], boxes: readonly Box2D[]): boolean {
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (!a || !b) continue;
    for (const box of boxes) {
      if (clipSegmentToBoxInterior(a, b, box)) {
        return true;
      }
    }
  }
  return false;
}

function routeVisibilityFallback(
  start: [number, number],
  end: [number, number],
  boxes: readonly Box2D[],
): [number, number][] | undefined {
  const nodes: [number, number][] = [start, end];
  for (const box of boxes) {
    const candidates: [number, number][] = [
      [box.minX, box.minY],
      [box.maxX, box.minY],
      [box.maxX, box.maxY],
      [box.minX, box.maxY],
    ];
    for (const pt of candidates) {
      const insideOther = boxes.some(
        (other) =>
          pt[0] > other.minX + 1e-6 &&
          pt[0] < other.maxX - 1e-6 &&
          pt[1] > other.minY + 1e-6 &&
          pt[1] < other.maxY - 1e-6,
      );
      if (!insideOther) nodes.push(pt);
    }
  }

  const n = nodes.length;
  const dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const visited = new Uint8Array(n);
  dist[0] = 0;

  for (let iter = 0; iter < n; iter++) {
    let u = -1;
    let bestD = Infinity;
    for (let i = 0; i < n; i++) {
      if (!visited[i] && (dist[i] ?? Infinity) < bestD) {
        bestD = dist[i]!;
        u = i;
      }
    }
    if (u === -1 || u === 1) break;
    visited[u] = 1;
    const pu = nodes[u]!;

    for (let v = 0; v < n; v++) {
      if (visited[v]) continue;
      const pv = nodes[v]!;
      let blocked = false;
      for (const box of boxes) {
        if (clipSegmentToBoxInterior(pu, pv, box)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      const alt = bestD + pointDist(pu, pv);
      if (alt < (dist[v] ?? Infinity)) {
        dist[v] = alt;
        prev[v] = u;
      }
    }
  }

  if (!Number.isFinite(dist[1])) return undefined;
  const path: [number, number][] = [];
  let cur = 1;
  while (cur !== -1) {
    path.push(nodes[cur]!);
    cur = prev[cur] ?? -1;
  }
  path.reverse();
  return simplifyPolyline(path);
}

function routeCenterlineAroundObstacles(
  start: [number, number],
  end: [number, number],
  obstacles: readonly Box2D[],
  margin: number,
): [number, number][] {
  if (obstacles.length === 0) {
    return [start, end];
  }

  const boxes: Box2D[] = obstacles.map((o) => {
    let m = margin;
    for (const pt of [start, end]) {
      if (pt[0] > o.minX - m && pt[0] < o.maxX + m && pt[1] > o.minY - m && pt[1] < o.maxY + m) {
        const dxOut = Math.max(o.minX - pt[0], pt[0] - o.maxX, 0);
        const dyOut = Math.max(o.minY - pt[1], pt[1] - o.maxY, 0);
        const distToRaw = Math.hypot(dxOut, dyOut);
        if (distToRaw > 1e-4) {
          m = Math.min(m, distToRaw * 0.95);
        } else {
          m = 0;
        }
      }
    }
    return {
      minX: o.minX - m,
      minY: o.minY - m,
      maxX: o.maxX + m,
      maxY: o.maxY + m,
    };
  });

  const recurse = (
    a: [number, number],
    b: [number, number],
    depth: number,
    usedBoxes: Set<number>,
  ): [number, number][] => {
    if (depth > 12 || pointDist(a, b) <= 1e-6) return [a, b];

    let bestHitIdx = -1;
    let bestHit: ReturnType<typeof clipSegmentToBoxInterior>;
    for (let i = 0; i < boxes.length; i++) {
      if (usedBoxes.has(i)) continue;
      const box = boxes[i];
      if (!box) continue;
      const hit = clipSegmentToBoxInterior(a, b, box);
      if (hit && (!bestHit || hit.tEnter < bestHit.tEnter)) {
        bestHit = hit;
        bestHitIdx = i;
      }
    }

    if (!bestHit || bestHitIdx < 0) return [a, b];

    const box = boxes[bestHitIdx]!;
    const nextUsed = new Set(usedBoxes);
    nextUsed.add(bestHitIdx);

    const [pathA, pathB] = boxPerimeterDetours(bestHit.enter, bestHit.exit, box);
    const fullA = [a, ...pathA, b];
    const fullB = [a, ...pathB, b];
    const clearHits = (pts: readonly [number, number][]): number => {
      let hits = 0;
      for (let k = 0; k + 1 < pts.length; k++) {
        const p0 = pts[k]!;
        const p1 = pts[k + 1]!;
        for (let j = 0; j < boxes.length; j++) {
          if (j === bestHitIdx) continue;
          if (clipSegmentToBoxInterior(p0, p1, boxes[j]!)) hits++;
        }
      }
      return hits;
    };

    const hitsA = clearHits(fullA);
    const hitsB = clearHits(fullB);
    const chosen =
      hitsA !== hitsB
        ? hitsA < hitsB
          ? pathA
          : pathB
        : polylineLength(fullA) <= polylineLength(fullB)
          ? pathA
          : pathB;

    const combined: [number, number][] = [];
    const chain = [a, ...chosen, b];
    for (let k = 0; k + 1 < chain.length; k++) {
      const segPts = recurse(chain[k]!, chain[k + 1]!, depth + 1, nextUsed);
      if (combined.length === 0) {
        combined.push(...segPts);
      } else {
        combined.push(...segPts.slice(1));
      }
    }
    return combined;
  };

  const detour = simplifyPolyline(recurse(start, end, 0, new Set()));
  if (!polylineIntersectsAnyBox(detour, boxes)) {
    return detour;
  }

  return routeVisibilityFallback(start, end, boxes) ?? detour;
}

function offsetPolyline(pts: readonly [number, number][], signedHalfOffset: number): [number, number][] {
  if (pts.length < 2) return pts.map((p) => [p[0], p[1]]);
  const segTangents: [number, number][] = [];
  const segNormals: [number, number][] = [];

  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len <= 1e-9) {
      const prevU = segTangents[segTangents.length - 1] ?? [1, 0];
      const prevN = segNormals[segNormals.length - 1] ?? [0, 1];
      segTangents.push(prevU);
      segNormals.push(prevN);
    } else {
      const ux = dx / len;
      const uy = dy / len;
      segTangents.push([ux, uy]);
      segNormals.push([-uy, ux]);
    }
  }

  const out: [number, number][] = [];
  const firstN = segNormals[0]!;
  out.push([pts[0]![0] + signedHalfOffset * firstN[0], pts[0]![1] + signedHalfOffset * firstN[1]]);

  for (let i = 1; i + 1 < pts.length; i++) {
    const p = pts[i]!;
    const nPrev = segNormals[i - 1]!;
    const nNext = segNormals[i]!;
    const denom = 1 + nPrev[0] * nNext[0] + nPrev[1] * nNext[1];
    if (denom >= 0.2) {
      const mx = (nPrev[0] + nNext[0]) / denom;
      const my = (nPrev[1] + nNext[1]) / denom;
      out.push([p[0] + signedHalfOffset * mx, p[1] + signedHalfOffset * my]);
    } else {
      out.push([p[0] + signedHalfOffset * nPrev[0], p[1] + signedHalfOffset * nPrev[1]]);
      out.push([p[0] + signedHalfOffset * nNext[0], p[1] + signedHalfOffset * nNext[1]]);
    }
  }

  const lastN = segNormals[segNormals.length - 1]!;
  const lastP = pts[pts.length - 1]!;
  out.push([lastP[0] + signedHalfOffset * lastN[0], lastP[1] + signedHalfOffset * lastN[1]]);
  return simplifyPolyline(out);
}

/**
 * Routes a coupled differential pair (`netP` / `netN`) at center-to-center separation
 * `widthMm + spacingMm`, detouring orthogonally around any blocking obstacle bounding boxes.
 */
export function routeDiffPair(board: KiCadBoard, options: DiffPairRouteOptions): DiffPairRouteResult {
  const nextBoard = structuredClone(board);
  const netIdP = ensureNet(nextBoard, options.netP);
  const netIdN = ensureNet(nextBoard, options.netN);

  const layer = options.layer ?? "F.Cu";
  const widthMm = Math.max(0.05, options.widthMm ?? 0.2);
  const spacingMm = Math.max(0.05, options.spacingMm ?? 0.2);
  const pitch = widthMm + spacingMm;

  const dx = options.endP[0] - options.startP[0];
  const dy = options.endP[1] - options.startP[1];
  const baseLen = Math.hypot(dx, dy);
  const ux = baseLen > 1e-9 ? dx / baseLen : 1;
  const uy = baseLen > 1e-9 ? dy / baseLen : 0;
  const nx = -uy;
  const ny = ux;

  const startN: [number, number] = options.startN
    ? [options.startN[0], options.startN[1]]
    : [options.startP[0] + nx * pitch, options.startP[1] + ny * pitch];
  const endN: [number, number] = options.endN
    ? [options.endN[0], options.endN[1]]
    : [options.endP[0] + nx * pitch, options.endP[1] + ny * pitch];

  const avgOffX = 0.5 * (startN[0] - options.startP[0] + (endN[0] - options.endP[0]));
  const avgOffY = 0.5 * (startN[1] - options.startP[1] + (endN[1] - options.endP[1]));
  const sideSign = avgOffX * nx + avgOffY * ny >= 0 ? 1 : -1;

  const cStart: [number, number] = [0.5 * (options.startP[0] + startN[0]), 0.5 * (options.startP[1] + startN[1])];
  const cEnd: [number, number] = [0.5 * (options.endP[0] + endN[0]), 0.5 * (options.endP[1] + endN[1])];

  const detourMargin = 0.5 * pitch + 0.5 * widthMm + Math.max(0.15, spacingMm * 0.5);
  const centerline = routeCenterlineAroundObstacles(cStart, cEnd, options.obstacles ?? [], detourMargin);

  const ptsP = offsetPolyline(centerline, -sideSign * 0.5 * pitch);
  const ptsN = offsetPolyline(centerline, sideSign * 0.5 * pitch);

  if (ptsP.length > 0 && pointDist(options.startP, ptsP[0]!) > 1e-4) {
    ptsP.unshift([options.startP[0], options.startP[1]]);
  }
  if (ptsP.length > 0 && pointDist(options.endP, ptsP[ptsP.length - 1]!) > 1e-4) {
    ptsP.push([options.endP[0], options.endP[1]]);
  }
  if (ptsN.length > 0 && pointDist(startN, ptsN[0]!) > 1e-4) {
    ptsN.unshift([startN[0], startN[1]]);
  }
  if (ptsN.length > 0 && pointDist(endN, ptsN[ptsN.length - 1]!) > 1e-4) {
    ptsN.push([endN[0], endN[1]]);
  }

  let segmentsAdded = 0;
  let lengthPMm = 0;
  let lengthNMm = 0;

  const emitTrack = (pts: readonly [number, number][], netId: number, netName: string): number => {
    let total = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (!a || !b) continue;
      const len = pointDist(a, b);
      if (len <= 1e-6) continue;
      nextBoard.segments.push({
        start: [a[0], a[1]],
        end: [b[0], b[1]],
        width: widthMm,
        layer,
        netId,
        netName,
      });
      total += len;
      segmentsAdded++;
    }
    return total;
  };

  lengthPMm = emitTrack(ptsP, netIdP, options.netP);
  lengthNMm = emitTrack(ptsN, netIdN, options.netN);

  return {
    board: nextBoard,
    segmentsAdded,
    lengthPMm,
    lengthNMm,
    skewMm: Math.abs(lengthPMm - lengthNMm),
  };
}

function measureNetLength(board: KiCadBoard, net: string, layer?: string): number {
  let total = 0;
  for (const seg of board.segments) {
    if (seg.netName !== net) continue;
    if (layer !== undefined && seg.layer !== layer) continue;
    total += segmentLengthMm(seg);
  }
  for (const arc of board.arcs) {
    if (arc.netName !== net) continue;
    if (layer !== undefined && arc.layer !== layer) continue;
    total += arcLengthMm(arc);
  }
  return total;
}

function isSideClearForMeander(
  board: KiCadBoard,
  hostSeg: KiCadSegment,
  startT: number,
  endT: number,
  sideSign: 1 | -1,
  amplitudeMm: number,
): boolean {
  const dx = hostSeg.end[0] - hostSeg.start[0];
  const dy = hostSeg.end[1] - hostSeg.start[1];
  const segLen = Math.hypot(dx, dy);
  if (segLen <= 1e-9) return false;
  const ux = dx / segLen;
  const uy = dy / segLen;
  const nx = -uy * sideSign;
  const ny = ux * sideSign;

  const clearanceMargin = 0.5 * hostSeg.width + 0.15;
  const sweepStart: [number, number] = [
    hostSeg.start[0] + ux * startT + nx * (0.5 * amplitudeMm),
    hostSeg.start[1] + uy * startT + ny * (0.5 * amplitudeMm),
  ];
  const sweepEnd: [number, number] = [
    hostSeg.start[0] + ux * endT + nx * (0.5 * amplitudeMm),
    hostSeg.start[1] + uy * endT + ny * (0.5 * amplitudeMm),
  ];
  const outerMid: [number, number] = [
    hostSeg.start[0] + ux * (0.5 * (startT + endT)) + nx * amplitudeMm,
    hostSeg.start[1] + uy * (0.5 * (startT + endT)) + ny * amplitudeMm,
  ];

  if (board.outline.length >= 3) {
    if (!pointInPolygon(outerMid[0], outerMid[1], board.outline)) {
      return false;
    }
    if (distPointToPolygonEdges(outerMid[0], outerMid[1], board.outline) < clearanceMargin) {
      return false;
    }
  }

  for (const other of board.segments) {
    if (other.netName === hostSeg.netName || other.layer !== hostSeg.layer) continue;
    const d = distSegmentToSegment(sweepStart, sweepEnd, other.start, other.end);
    if (d < 0.5 * amplitudeMm + clearanceMargin + 0.5 * other.width) {
      return false;
    }
  }

  return true;
}

/**
 * Inserts a non-self-overlapping serpentine/accordion length-tuning meander into the
 * longest qualifying straight segment of `net` so its routed length matches `targetLengthMm`.
 */
export function insertLengthTuningMeander(board: KiCadBoard, options: MeanderOptions): MeanderResult {
  const nextBoard = structuredClone(board);
  const initialLengthMm = measureNetLength(nextBoard, options.net, options.layer);
  const needed = options.targetLengthMm - initialLengthMm;

  if (needed <= 1e-4) {
    return {
      board: nextBoard,
      achievedLengthMm: initialLengthMm,
      addedLengthMm: 0,
      lobesInserted: 0,
    };
  }

  const candidateIndices = nextBoard.segments
    .map((seg, idx) => ({ seg, idx, len: segmentLengthMm(seg) }))
    .filter(
      (entry) =>
        entry.seg.netName === options.net &&
        (options.layer === undefined || entry.seg.layer === options.layer) &&
        entry.len > entry.seg.width + 0.3,
    )
    .sort((a, b) => b.len - a.len);

  for (const candidate of candidateIndices) {
    const seg = candidate.seg;
    const L = candidate.len;
    const leadMargin = Math.min(0.5, L * 0.1);
    const availSpan = L - 2 * leadMargin;
    const minPitch = Math.max(0.2, seg.width + 0.15);
    const targetAmp = Math.max(0.1, options.amplitudeMm ?? 2.0);

    let pitchAlt = Math.max(options.pitchMm ?? 1.0, minPitch);
    if (options.pitchMm === undefined && availSpan < pitchAlt && availSpan >= minPitch) {
      pitchAlt = Math.max(minPitch, availSpan / 2);
    }

    const plusClear = isSideClearForMeander(nextBoard, seg, leadMargin, L - leadMargin, 1, targetAmp);
    const minusClear = isSideClearForMeander(nextBoard, seg, leadMargin, L - leadMargin, -1, targetAmp);

    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const ux = dx / L;
    const uy = dy / L;
    const nx = -uy;
    const ny = ux;

    const pt = (t: number, d: number): [number, number] => [
      seg.start[0] + ux * t + nx * d,
      seg.start[1] + uy * t + ny * d,
    ];

    const emitted: KiCadSegment[] = [];
    const pushSeg = (a: [number, number], b: [number, number]): void => {
      if (pointDist(a, b) <= 1e-7) return;
      emitted.push({
        start: [a[0], a[1]],
        end: [b[0], b[1]],
        width: seg.width,
        layer: seg.layer,
        netId: seg.netId,
        netName: seg.netName,
      });
    };

    let lobesInserted = 0;

    if (plusClear !== minusClear) {
      // Single-sided accordion on the unobstructed side to avoid crossing adjacent traces
      const side: 1 | -1 = plusClear ? 1 : -1;
      const minHalfStep = minPitch;
      let singlePitch = Math.max(options.pitchMm ?? 2 * minHalfStep, 2 * minHalfStep);
      if (options.pitchMm === undefined && availSpan < singlePitch && availSpan >= minHalfStep) {
        singlePitch = Math.max(minHalfStep, availSpan);
      }
      const wLobe = Math.max(minHalfStep, singlePitch * 0.5);
      const gLobe = Math.max(minHalfStep, singlePitch - wLobe);
      const maxLobes = availSpan >= wLobe ? 1 + Math.floor((availSpan - wLobe + 1e-9) / (wLobe + gLobe)) : 0;

      if (maxLobes >= 1) {
        const lobes = Math.min(maxLobes, Math.max(1, Math.ceil(needed / (2 * targetAmp))));
        const amp = needed / (2 * lobes);
        const spanUsed = lobes * wLobe + (lobes - 1) * gLobe;
        const leadIn = (L - spanUsed) * 0.5;

        pushSeg(seg.start, pt(leadIn, 0));
        for (let i = 0; i < lobes; i++) {
          const t0 = leadIn + i * (wLobe + gLobe);
          const t1 = t0 + wLobe;
          pushSeg(pt(t0, 0), pt(t0, side * amp));
          pushSeg(pt(t0, side * amp), pt(t1, side * amp));
          pushSeg(pt(t1, side * amp), pt(t1, 0));
          if (i + 1 < lobes) {
            pushSeg(pt(t1, 0), pt(t1 + gLobe, 0));
          }
        }
        pushSeg(pt(leadIn + spanUsed, 0), seg.end);
        lobesInserted = lobes;
      }
    } else {
      // Alternating serpentine (+/-)
      const maxLobes = Math.floor((availSpan + 1e-9) / pitchAlt);
      if (maxLobes >= 1) {
        const lobes = Math.min(maxLobes, Math.max(1, Math.ceil(needed / (2 * targetAmp))));
        const amp = needed / (2 * lobes);
        const spanUsed = lobes * pitchAlt;
        const leadIn = (L - spanUsed) * 0.5;
        const initialSide: 1 | -1 = minusClear && !plusClear ? -1 : 1;

        pushSeg(seg.start, pt(leadIn, 0));
        for (let i = 0; i < lobes; i++) {
          const t0 = leadIn + i * pitchAlt;
          const t1 = t0 + pitchAlt;
          const side = (i % 2 === 0 ? initialSide : -initialSide) as 1 | -1;
          const ySide = side * amp;
          if (i === 0) {
            pushSeg(pt(t0, 0), pt(t0, ySide));
          } else {
            pushSeg(pt(t0, -ySide), pt(t0, ySide));
          }
          pushSeg(pt(t0, ySide), pt(t1, ySide));
          if (i === lobes - 1) {
            pushSeg(pt(t1, ySide), pt(t1, 0));
          }
        }
        pushSeg(pt(leadIn + spanUsed, 0), seg.end);
        lobesInserted = lobes;
      }
    }

    if (lobesInserted > 0 && emitted.length > 0) {
      nextBoard.segments.splice(candidate.idx, 1, ...emitted);
      const achievedLengthMm = measureNetLength(nextBoard, options.net, options.layer);
      return {
        board: nextBoard,
        achievedLengthMm,
        addedLengthMm: achievedLengthMm - initialLengthMm,
        lobesInserted,
      };
    }
  }

  return {
    board: nextBoard,
    achievedLengthMm: initialLengthMm,
    addedLengthMm: 0,
    lobesInserted: 0,
  };
}

function padMatchesLayer(pad: KiCadPad, fpLayer: string, segLayer: string): boolean {
  if (pad.layers.length === 0) return fpLayer === segLayer;
  if (pad.layers.includes(segLayer)) return true;
  if (segLayer.endsWith(".Cu") && pad.layers.includes("*.Cu")) return true;
  if (
    pad.padType === "thru_hole" &&
    segLayer.endsWith(".Cu") &&
    pad.layers.includes("F.Cu") &&
    pad.layers.includes("B.Cu")
  ) {
    return true;
  }
  return false;
}

function viaMatchesLayer(via: KiCadVia, segLayer: string): boolean {
  if (via.layers.length === 0 || via.layers.includes("*.Cu") || via.layers.includes(segLayer)) {
    return true;
  }
  if (via.layers.includes("F.Cu") && via.layers.includes("B.Cu") && segLayer.endsWith(".Cu")) {
    return true;
  }
  return false;
}

function sameNetEntity(netIdA: number, netNameA: string, netIdB: number, netNameB: string): boolean {
  if (netNameA !== "" && netNameB !== "") return netNameA === netNameB;
  if (netIdA > 0 && netIdB > 0) return netIdA === netIdB;
  return false;
}

/**
 * Generates tapered 4-point teardrop fillet polygons where trace segments enter
 * matching-net pads or vias (`outerRadius >= seg.width * 1.1`), appending them to
 * `board.graphicPolys`.
 */
export function generatePadViaTeardrops(board: KiCadBoard, options?: TeardropOptions): TeardropResult {
  const nextBoard = structuredClone(board);
  const maxRatio = Math.max(0.1, options?.maxRatio ?? 1.0);
  const minPadDiameterMm = Math.max(0, options?.minPadDiameterMm ?? 0);

  const netNameById = new Map<number, string>();
  for (const net of nextBoard.nets) {
    netNameById.set(net.id, net.name);
  }

  const resolveNetName = (netId: number, netName: string): string => netName || netNameById.get(netId) || "";

  const polygons: TeardropPolygon[] = [];
  const graphicPolys: KiCadGraphicPoly[] = [...(nextBoard.graphicPolys ?? [])];
  const seen = new Set<string>();

  interface TargetCircle {
    kind: "pad" | "via";
    center: [number, number];
    outerRadius: number;
    netId: number;
    netName: string;
    matchesLayer: (layer: string) => boolean;
  }

  const targets: TargetCircle[] = [];
  for (const fp of nextBoard.footprints) {
    for (const pad of fp.pads) {
      const outerRadius = 0.5 * Math.min(pad.size[0], pad.size[1]);
      if (2 * outerRadius < minPadDiameterMm) continue;
      targets.push({
        kind: "pad",
        center: [pad.boardPos[0], pad.boardPos[1]],
        outerRadius,
        netId: pad.netId,
        netName: resolveNetName(pad.netId, pad.netName),
        matchesLayer: (layer) => padMatchesLayer(pad, fp.layer, layer),
      });
    }
  }
  for (const via of nextBoard.vias) {
    const outerRadius = 0.5 * via.size;
    if (2 * outerRadius < minPadDiameterMm) continue;
    targets.push({
      kind: "via",
      center: [via.at[0], via.at[1]],
      outerRadius,
      netId: via.netId,
      netName: resolveNetName(via.netId, via.netName),
      matchesLayer: (layer) => viaMatchesLayer(via, layer),
    });
  }

  for (let sIdx = 0; sIdx < nextBoard.segments.length; sIdx++) {
    const seg = nextBoard.segments[sIdx]!;
    const segLen = segmentLengthMm(seg);
    if (segLen <= seg.width * 0.5 + 1e-4) continue;
    const segNetName = resolveNetName(seg.netId, seg.netName);

    const endpoints: Array<{ ep: [number, number]; other: [number, number] }> = [
      { ep: seg.start, other: seg.end },
      { ep: seg.end, other: seg.start },
    ];

    for (const { ep, other } of endpoints) {
      const dx = other[0] - ep[0];
      const dy = other[1] - ep[1];
      const ux = dx / segLen;
      const uy = dy / segLen;
      const nx = -uy;
      const ny = ux;

      for (const target of targets) {
        if (target.outerRadius < seg.width * 1.1) continue;
        if (!target.matchesLayer(seg.layer)) continue;
        if (!sameNetEntity(seg.netId, segNetName, target.netId, target.netName)) continue;

        const dist = pointDist(ep, target.center);
        if (dist > target.outerRadius + seg.width * 0.5 + 0.05) continue;

        const projOther = (other[0] - target.center[0]) * ux + (other[1] - target.center[1]) * uy;
        if (projOther <= target.outerRadius * 1.05) continue;

        const dedupKey = `${sIdx}:${target.kind}:${target.center[0].toFixed(4)},${target.center[1].toFixed(4)}:${seg.layer}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        const r = target.outerRadius;
        const hw = 0.5 * seg.width;
        const wBase = r * 0.9;
        const desiredNeckFromCenter = Math.max(r * 1.25, r * (1 + maxRatio));
        const dNeckFromCenter = Math.min(projOther * 0.85, desiredNeckFromCenter);
        const clampedNeckFromCenter = Math.max(dNeckFromCenter, Math.min(projOther * 0.9, r * 1.1));

        const centerToEpProj = (target.center[0] - ep[0]) * ux + (target.center[1] - ep[1]) * uy;
        const sOnSeg = Math.max(0.02, Math.min(segLen * 0.9, clampedNeckFromCenter + centerToEpProj));
        const neckCenter: [number, number] = [ep[0] + ux * sOnSeg, ep[1] + uy * sOnSeg];

        const p1: [number, number] = [target.center[0] + nx * wBase, target.center[1] + ny * wBase];
        const p2: [number, number] = [target.center[0] - nx * wBase, target.center[1] - ny * wBase];
        const n1: [number, number] = [neckCenter[0] + nx * hw, neckCenter[1] + ny * hw];
        const n2: [number, number] = [neckCenter[0] - nx * hw, neckCenter[1] - ny * hw];

        const vertices: Array<[number, number]> = [p1, n1, n2, p2];
        polygons.push({
          layer: seg.layer,
          netName: segNetName || target.netName,
          vertices,
        });
        graphicPolys.push({
          vertices,
          layer: seg.layer,
          filled: true,
        });
      }
    }
  }

  if (graphicPolys.length > 0) {
    nextBoard.graphicPolys = graphicPolys;
  }

  return {
    board: nextBoard,
    teardropsAdded: polygons.length,
    polygons,
  };
}

function distPointToPad(px: number, py: number, fpRotation: number, pad: KiCadPad): number {
  const cx = pad.boardPos[0];
  const cy = pad.boardPos[1];
  const halfW = 0.5 * pad.size[0];
  const halfH = 0.5 * pad.size[1];
  if (pad.shape === "circle" && Math.abs(halfW - halfH) <= 1e-6) {
    return Math.max(0, Math.hypot(px - cx, py - cy) - halfW);
  }
  const rotDeg = pad.hasExplicitRotation ? pad.rotation : pad.rotation || fpRotation;
  const rad = (-rotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  const lx = dx * cos - dy * sin;
  const ly = dx * sin + dy * cos;
  const qx = Math.max(0, Math.abs(lx) - halfW);
  const qy = Math.max(0, Math.abs(ly) - halfH);
  return Math.hypot(qx, qy);
}

/**
 * Generates ground stitching vias along `board.outline` (inset by `insetMm`) and/or
 * parallel coplanar guard-via fences alongside `guardNet` trace segments, rejecting
 * candidates that violate clearances to pads, foreign-net segments, existing vias,
 * or `keepoutZones`.
 */
export function generateGroundStitchingVias(board: KiCadBoard, options?: ViaStitchOptions): ViaStitchResult {
  const nextBoard = structuredClone(board);
  const netName = options?.netName ?? "GND";
  const netId = ensureNet(nextBoard, netName);

  const pitchMm = Math.max(0.2, options?.pitchMm ?? 5.0);
  const insetMm = Math.max(0.1, options?.insetMm ?? 1.0);
  const drillMm = Math.max(0.1, options?.drillMm ?? 0.3);
  const sizeMm = Math.max(drillMm + 0.1, options?.sizeMm ?? 0.6);
  const guardOffsetMm = Math.max(0.1, options?.guardOffsetMm ?? 1.0);

  const viaRadius = 0.5 * sizeMm;
  const clearanceMm = 0.2;
  const candidates: Array<[number, number]> = [];

  // 1. Perimeter outline inset sampling
  if (nextBoard.outline.length >= 3) {
    const area2 = signedPolygonArea2(nextBoard.outline);
    const nSign = area2 >= 0 ? 1 : -1;
    const nVerts = nextBoard.outline.length;

    for (let i = 0; i < nVerts; i++) {
      const v0 = nextBoard.outline[i]!;
      const v1 = nextBoard.outline[(i + 1) % nVerts]!;
      const ex = v1[0] - v0[0];
      const ey = v1[1] - v0[1];
      const edgeLen = Math.hypot(ex, ey);
      if (edgeLen <= 2 * insetMm + 1e-4) continue;

      const ux = ex / edgeLen;
      const uy = ey / edgeLen;
      let inNx = -uy * nSign;
      let inNy = ux * nSign;

      const midCheck: [number, number] = [0.5 * (v0[0] + v1[0]) + inNx * 0.05, 0.5 * (v0[1] + v1[1]) + inNy * 0.05];
      if (!pointInPolygon(midCheck[0], midCheck[1], nextBoard.outline)) {
        inNx = -inNx;
        inNy = -inNy;
      }

      const tStart = insetMm;
      const tEnd = edgeLen - insetMm;
      let lastT = -Infinity;
      for (let t = tStart; t <= tEnd + 1e-6; t += pitchMm) {
        const clampedT = Math.min(t, tEnd);
        candidates.push([v0[0] + ux * clampedT + inNx * insetMm, v0[1] + uy * clampedT + inNy * insetMm]);
        lastT = clampedT;
      }
      if (tEnd - lastT >= Math.max(sizeMm + clearanceMm, pitchMm * 0.4)) {
        candidates.push([v0[0] + ux * tEnd + inNx * insetMm, v0[1] + uy * tEnd + inNy * insetMm]);
      }
    }
  }

  // 2. Coplanar guard-via fences alongside guardNet segments
  if (options?.guardNet) {
    for (const seg of nextBoard.segments) {
      if (seg.netName !== options.guardNet) continue;
      const dx = seg.end[0] - seg.start[0];
      const dy = seg.end[1] - seg.start[1];
      const segLen = Math.hypot(dx, dy);
      if (segLen <= 1e-6) continue;

      const ux = dx / segLen;
      const uy = dy / segLen;
      const nx = -uy;
      const ny = ux;
      const centerOffset = 0.5 * seg.width + viaRadius + guardOffsetMm;

      const sampleTs: number[] = [];
      if (segLen < pitchMm) {
        sampleTs.push(0.5 * segLen);
      } else {
        const count = Math.floor(segLen / pitchMm) + 1;
        const span = (count - 1) * pitchMm;
        const t0 = 0.5 * (segLen - span);
        for (let k = 0; k < count; k++) {
          sampleTs.push(t0 + k * pitchMm);
        }
      }

      for (const t of sampleTs) {
        const bx = seg.start[0] + ux * t;
        const by = seg.start[1] + uy * t;
        candidates.push([bx + nx * centerOffset, by + ny * centerOffset]);
        candidates.push([bx - nx * centerOffset, by - ny * centerOffset]);
      }
    }
  }

  const isCandidateValid = (cx: number, cy: number): boolean => {
    if (nextBoard.outline.length >= 3) {
      if (!pointInPolygon(cx, cy, nextBoard.outline)) return false;
      const minEdgeClr = Math.min(insetMm - 1e-4, viaRadius + 0.1);
      if (distPointToPolygonEdges(cx, cy, nextBoard.outline) < minEdgeClr) return false;
    }

    for (const hole of nextBoard.outlineHoles ?? []) {
      if (hole.length < 3) continue;
      if (pointInPolygon(cx, cy, hole)) return false;
      if (distPointToPolygonEdges(cx, cy, hole) < viaRadius + clearanceMm) return false;
    }

    for (const fp of nextBoard.footprints) {
      for (const pad of fp.pads) {
        if (distPointToPad(cx, cy, fp.rotation, pad) < viaRadius + clearanceMm) {
          return false;
        }
      }
    }

    for (const seg of nextBoard.segments) {
      if (seg.netName === netName) continue;
      if (distPointToSegment(cx, cy, seg.start, seg.end) < 0.5 * seg.width + viaRadius + clearanceMm) {
        return false;
      }
    }

    for (const arc of nextBoard.arcs) {
      if (arc.netName === netName) continue;
      const d = Math.min(distPointToSegment(cx, cy, arc.start, arc.mid), distPointToSegment(cx, cy, arc.mid, arc.end));
      if (d < 0.5 * arc.width + viaRadius + clearanceMm) {
        return false;
      }
    }

    for (const via of nextBoard.vias) {
      if (Math.hypot(cx - via.at[0], cy - via.at[1]) < viaRadius + 0.5 * via.size + clearanceMm) {
        return false;
      }
    }

    for (const kz of nextBoard.keepoutZones ?? []) {
      if (!kz.noVias && !kz.noCopperPour) continue;
      if (kz.vertices.length < 3) continue;
      const appliesToCu =
        kz.layers.length === 0 ||
        kz.layers.includes("*.Cu") ||
        kz.layers.includes("F.Cu") ||
        kz.layers.includes("B.Cu") ||
        kz.layers.some((l) => l.endsWith(".Cu")) ||
        kz.layer === "*.Cu" ||
        kz.layer.endsWith(".Cu");
      if (!appliesToCu) continue;
      if (pointInPolygon(cx, cy, kz.vertices)) return false;
      if (distPointToPolygonEdges(cx, cy, kz.vertices) < viaRadius + 0.05) return false;
    }

    return true;
  };

  let viasAdded = 0;
  for (const [cx, cy] of candidates) {
    if (!isCandidateValid(cx, cy)) continue;
    nextBoard.vias.push({
      at: [cx, cy],
      size: sizeMm,
      drill: drillMm,
      layers: ["F.Cu", "B.Cu"],
      netId,
      netName,
    });
    viasAdded++;
  }

  return {
    board: nextBoard,
    viasAdded,
  };
}

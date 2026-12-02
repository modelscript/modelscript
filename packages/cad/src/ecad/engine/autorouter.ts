// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Multi-Layer PathFinder Negotiated-Congestion Autorouter.
 *
 * Implements an industrial multi-layer PCB autorouter over `PCBLayout`:
 *   - Board bounding-box & multi-layer octilinear (45°/90°) grid construction
 *   - Static obstacle rasterization (other-net pads, preserved tracks/vias,
 *     board outline, interior cutouts/holes, and keepout zones)
 *   - Prim's Minimum Spanning Tree (MST) net decomposition & net ordering
 *   - PathFinder negotiated-congestion rip-up & reroute loop:
 *     `presentCost = 1 + pFactor * occupancy`, `historyCost += hFactor * overuse`
 *   - Collinear trace segment cleanup & optional diff-pair / length-matching meanders
 */

import type { KeepoutRegion, PCBLayout, PadDefinition, TraceSegment, ViaDefinition } from "../gerber.js";
import {
  ASTAR_FLAG_OCC_BLOCKED,
  ASTAR_FLAG_OWN_CENTER,
  ASTAR_FLAG_STATIC_BLOCKED,
  isEcadWasmAvailable,
  wasmEcadAstarRouteGrid,
} from "../wasm-ecad.js";

const WASM_ASTAR_CELL_THRESHOLD = 4096;

// ── Public Types ──

export interface DiffPairSpec {
  posNet: string;
  negNet: string;
  gapMm?: number | undefined;
}

export interface AutorouteOptions {
  /** Routing grid step in mm (default 0.25, or auto-scaled for very large boards). */
  gridStepMm: number;
  /** Maximum PathFinder negotiated-congestion rip-up/reroute iterations (default 16). */
  maxIterations: number;
  /** Default routed track width in mm (default 0.25). */
  trackWidthMm: number;
  /** Via outer pad diameter in mm (default 0.6). */
  viaDiameterMm: number;
  /** Via drill hole diameter in mm (default 0.3). */
  viaDrillMm: number;
  /** Minimum copper-to-copper clearance in mm (default 0.2). */
  clearanceMm: number;
  /** Cost penalty for inserting a layer-transition via (default 2.0). */
  viaCost: number;
  /** Cost penalty for changing trace direction (default 0.25). */
  bendCost: number;
  /** Copper routing layers (defaults to board stackup/pad copper layers, e.g. ["F.Cu", "B.Cu"]). */
  layers?: string[] | undefined;
  /** Optional list of net names to route (routes all multi-pin nets if omitted). */
  netFilter?: string[] | undefined;
  /** Whether to keep and route around existing board traces/vias (default true). */
  preserveExistingTracks?: boolean | undefined;
  /** Optional differential pairs to co-prioritize and skew-match. */
  diffPairs?: DiffPairSpec[] | undefined;
  /** Maximum allowed length delta in mm for length-matching meander tuning. */
  maxLengthMatchDeltaMm?: number | undefined;
}

export interface AutorouteNetStats {
  net: string;
  routed: boolean;
  pinCount: number;
  subnetCount: number;
  routedSubnets: number;
  segments: number;
  vias: number;
  lengthMm: number;
}

export interface AutorouteReport {
  routedNets: string[];
  unroutedNets: string[];
  totalSegments: number;
  totalVias: number;
  iterations: number;
  ripupCount: number;
  converged: boolean;
  unroutedConnections: number;
  netLengthsMm: Record<string, number>;
  netStats: Record<string, AutorouteNetStats>;
}

export interface AutorouteResult {
  layout: PCBLayout;
  report: AutorouteReport;
}

// ── Layer Normalization ──

function normalizeLayerKey(layer: string): string {
  const trimmed = layer.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "f.cu" || lower === "topcopper" || lower === "top") return "top";
  if (lower === "b.cu" || lower === "bottomcopper" || lower === "bottom") return "bottom";
  const inMatch = /^in(\d+)\.cu$/i.exec(trimmed);
  if (inMatch) return `inner${inMatch[1]!}`;
  const innerMatch = /^innercopper(\d+)$/i.exec(trimmed);
  if (innerMatch) return `inner${innerMatch[1]!}`;
  return lower;
}

function isWildcardCopperLayer(layer: string): boolean {
  const l = layer.trim().toLowerCase();
  return l === "*.cu" || l === "all" || l === "*.copper";
}

function isThroughHolePad(pad: PadDefinition): boolean {
  if (pad.drill > 0 && pad.plated !== false) return true;
  if (pad.layers?.some(isWildcardCopperLayer)) return true;
  return false;
}

function padMatchesLayer(pad: PadDefinition, layerKey: string): boolean {
  if (isThroughHolePad(pad)) return true;
  if (pad.layers && pad.layers.length > 0) {
    for (const l of pad.layers) {
      if (isWildcardCopperLayer(l) || normalizeLayerKey(l) === layerKey) return true;
    }
    return false;
  }
  return normalizeLayerKey(pad.layer) === layerKey;
}

function keepoutMatchesLayer(kz: KeepoutRegion, layerKey: string): boolean {
  const l = kz.layer.trim();
  if (!l || isWildcardCopperLayer(l)) return true;
  return normalizeLayerKey(l) === layerKey;
}

function resolveDefaultLayers(layout: PCBLayout): string[] {
  const stackupCopper = (layout.stackup ?? []).filter((s) => s.type === "CONDUCTOR").map((s) => s.name);
  if (stackupCopper.length >= 2) {
    return Array.from(new Set(stackupCopper));
  }

  let usesCanonical = false;
  let usesKiCad = false;
  const seenKeys = new Map<string, string>();

  const recordLayer = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || isWildcardCopperLayer(trimmed)) return;
    if (trimmed === "TopCopper" || trimmed === "BottomCopper" || /^InnerCopper\d+$/i.test(trimmed)) {
      usesCanonical = true;
    } else if (trimmed === "F.Cu" || trimmed === "B.Cu" || /^In\d+\.Cu$/i.test(trimmed)) {
      usesKiCad = true;
    }
    const key = normalizeLayerKey(trimmed);
    if (!seenKeys.has(key)) seenKeys.set(key, trimmed);
  };

  for (const p of layout.pads) {
    recordLayer(p.layer);
    for (const l of p.layers ?? []) recordLayer(l);
  }
  for (const t of layout.traces) recordLayer(t.layer);

  if (usesCanonical && !usesKiCad) {
    const out = ["TopCopper", "BottomCopper"];
    for (const [k, v] of seenKeys) {
      if (k !== "top" && k !== "bottom") out.push(v);
    }
    return out;
  }

  const out = ["F.Cu", "B.Cu"];
  for (const [k, v] of seenKeys) {
    if (k !== "top" && k !== "bottom") out.push(v);
  }
  return out;
}

// ── Geometry Helpers ──

function distPointToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function pointToPadDist(px: number, py: number, pad: PadDefinition): number {
  if (pad.shape === "circle") {
    return Math.hypot(px - pad.center[0], py - pad.center[1]) - pad.width * 0.5;
  }
  const hx = pad.width * 0.5;
  const hy = pad.height * 0.5;
  const dx = Math.abs(px - pad.center[0]) - hx;
  const dy = Math.abs(py - pad.center[1]) - hy;
  if (dx > 0 || dy > 0) {
    return Math.hypot(Math.max(0, dx), Math.max(0, dy));
  }
  return Math.max(dx, dy);
}

function pointInPolygon(px: number, py: number, poly: readonly [number, number][]): boolean {
  if (poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const pi = poly[i]!;
    const pj = poly[j]!;
    if (pi[1] > py !== pj[1] > py && px < ((pj[0] - pi[0]) * (py - pi[1])) / (pj[1] - pi[1]) + pi[0]) {
      inside = !inside;
    }
  }
  return inside;
}

function distToPolygonEdges(px: number, py: number, poly: readonly [number, number][]): number {
  if (poly.length < 2) return Infinity;
  let minD = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const d = distPointToSeg(px, py, a[0], a[1], b[0], b[1]);
    if (d < minD) minD = d;
  }
  return minD;
}

function segsIntersect(
  a0x: number,
  a0y: number,
  a1x: number,
  a1y: number,
  b0x: number,
  b0y: number,
  b1x: number,
  b1y: number,
): boolean {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const o1 = orient(a0x, a0y, a1x, a1y, b0x, b0y);
  const o2 = orient(a0x, a0y, a1x, a1y, b1x, b1y);
  const o3 = orient(b0x, b0y, b1x, b1y, a0x, a0y);
  const o4 = orient(b0x, b0y, b1x, b1y, a1x, a1y);
  if (
    ((o1 > 1e-9 && o2 < -1e-9) || (o1 < -1e-9 && o2 > 1e-9)) &&
    ((o3 > 1e-9 && o4 < -1e-9) || (o3 < -1e-9 && o4 > 1e-9))
  ) {
    return true;
  }
  const onSeg = (px: number, py: number, ax: number, ay: number, bx: number, by: number) =>
    px >= Math.min(ax, bx) - 1e-9 &&
    px <= Math.max(ax, bx) + 1e-9 &&
    py >= Math.min(ay, by) - 1e-9 &&
    py <= Math.max(ay, by) + 1e-9;
  if (Math.abs(o1) <= 1e-9 && onSeg(b0x, b0y, a0x, a0y, a1x, a1y)) return true;
  if (Math.abs(o2) <= 1e-9 && onSeg(b1x, b1y, a0x, a0y, a1x, a1y)) return true;
  if (Math.abs(o3) <= 1e-9 && onSeg(a0x, a0y, b0x, b0y, b1x, b1y)) return true;
  if (Math.abs(o4) <= 1e-9 && onSeg(a1x, a1y, b0x, b0y, b1x, b1y)) return true;
  return false;
}

function distSegToSeg(
  a0x: number,
  a0y: number,
  a1x: number,
  a1y: number,
  b0x: number,
  b0y: number,
  b1x: number,
  b1y: number,
): number {
  if (segsIntersect(a0x, a0y, a1x, a1y, b0x, b0y, b1x, b1y)) return 0;
  return Math.min(
    distPointToSeg(a0x, a0y, b0x, b0y, b1x, b1y),
    distPointToSeg(a1x, a1y, b0x, b0y, b1x, b1y),
    distPointToSeg(b0x, b0y, a0x, a0y, a1x, a1y),
    distPointToSeg(b1x, b1y, a0x, a0y, a1x, a1y),
  );
}

// ── Fast Typed Min-Heap ──

class MinHeap {
  private ids: Int32Array;
  private keys: Float64Array;
  private size = 0;

  constructor(initialCapacity = 1024) {
    this.ids = new Int32Array(initialCapacity);
    this.keys = new Float64Array(initialCapacity);
  }

  get length(): number {
    return this.size;
  }

  clear(): void {
    this.size = 0;
  }

  push(id: number, key: number): void {
    if (this.size >= this.ids.length) {
      const nextCap = this.ids.length * 2;
      const nextIds = new Int32Array(nextCap);
      const nextKeys = new Float64Array(nextCap);
      nextIds.set(this.ids);
      nextKeys.set(this.keys);
      this.ids = nextIds;
      this.keys = nextKeys;
    }
    let idx = this.size++;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      const pk = this.keys[parent]!;
      if (pk <= key) break;
      this.ids[idx] = this.ids[parent]!;
      this.keys[idx] = pk;
      idx = parent;
    }
    this.ids[idx] = id;
    this.keys[idx] = key;
  }

  pop(): { id: number; key: number } {
    const topId = this.ids[0]!;
    const topKey = this.keys[0]!;
    const lastIdx = --this.size;
    if (lastIdx > 0) {
      const id = this.ids[lastIdx]!;
      const key = this.keys[lastIdx]!;
      let idx = 0;
      const half = this.size >> 1;
      while (idx < half) {
        let child = (idx << 1) + 1;
        const right = child + 1;
        if (right < this.size && this.keys[right]! < this.keys[child]!) {
          child = right;
        }
        const ck = this.keys[child]!;
        if (key <= ck) break;
        this.ids[idx] = this.ids[child]!;
        this.keys[idx] = ck;
        idx = child;
      }
      this.ids[idx] = id;
      this.keys[idx] = key;
    }
    return { id: topId, key: topKey };
  }
}

// ── Internal Routing Structures ──

interface SubnetTask {
  fromPadIdx: number;
  toPadIdx: number;
}

interface NetRoutePlan {
  netIdx: number;
  netName: string;
  pads: PadDefinition[];
  subnets: SubnetTask[];
  bboxDiag: number;
  priorityBoost: number;
}

interface RoutedNetState {
  /** Centerline grid cell indices (traces). */
  centerCells: number[];
  /** Via planar grid cell indices (`y * nx + x`). */
  viaXYs: number[];
  /** Unique trace-halo grid cell indices marked in `traceHaloOcc`. */
  traceHaloCells: number[];
  /** Unique via-track-halo planar cells marked in `viaTrackHaloOcc`. */
  viaTrackHaloXYs: number[];
  /** Unique via-via-halo planar cells marked in `viaViaHaloOcc`. */
  viaViaHaloXYs: number[];
  /** Resulting segments for this net (on current iteration). */
  segments: TraceSegment[];
  /** Resulting vias for this net (on current iteration). */
  vias: ViaDefinition[];
  routedSubnets: number;
  fullyRouted: boolean;
}

const PLANAR_DIRS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
];

function computeHaloOffsets(radiusMm: number, gridStepMm: number): Array<readonly [number, number]> {
  const maxStep = Math.ceil(radiusMm / gridStepMm);
  const offsets: Array<readonly [number, number]> = [];
  const limitSq = (radiusMm - 1e-6) * (radiusMm - 1e-6);
  for (let dy = -maxStep; dy <= maxStep; dy++) {
    for (let dx = -maxStep; dx <= maxStep; dx++) {
      const distSq = (dx * gridStepMm) ** 2 + (dy * gridStepMm) ** 2;
      if (distSq < limitSq) {
        offsets.push([dx, dy]);
      }
    }
  }
  return offsets;
}

function buildCollinearCleanedSegments(
  waypoints: Array<{ x: number; y: number; layer: string }>,
  width: number,
  net: string,
): TraceSegment[] {
  if (waypoints.length < 2) return [];
  const deduped: Array<{ x: number; y: number; layer: string }> = [waypoints[0]!];
  for (let i = 1; i < waypoints.length; i++) {
    const prev = deduped[deduped.length - 1]!;
    const cur = waypoints[i]!;
    if (cur.layer !== prev.layer || Math.hypot(cur.x - prev.x, cur.y - prev.y) > 1e-5) {
      deduped.push(cur);
    }
  }

  const out: TraceSegment[] = [];
  let runStart = 0;
  while (runStart < deduped.length - 1) {
    const first = deduped[runStart]!;
    const second = deduped[runStart + 1]!;
    if (first.layer !== second.layer) {
      runStart++;
      continue;
    }
    let runEnd = runStart + 1;
    const dx1 = second.x - first.x;
    const dy1 = second.y - first.y;
    const len1 = Math.hypot(dx1, dy1);
    while (runEnd + 1 < deduped.length) {
      const next = deduped[runEnd + 1]!;
      const prev = deduped[runEnd]!;
      if (next.layer !== first.layer) break;
      const dx2 = next.x - prev.x;
      const dy2 = next.y - prev.y;
      const len2 = Math.hypot(dx2, dy2);
      if (len1 <= 1e-9 || len2 <= 1e-9) break;
      const cross = Math.abs(dx1 * dy2 - dy1 * dx2) / (len1 * len2);
      const dot = (dx1 * dx2 + dy1 * dy2) / (len1 * len2);
      if (cross < 1e-5 && dot > 0.999) {
        runEnd++;
      } else {
        break;
      }
    }
    const endPt = deduped[runEnd]!;
    if (Math.hypot(endPt.x - first.x, endPt.y - first.y) > 1e-5) {
      out.push({
        start: [roundMm(first.x), roundMm(first.y)],
        end: [roundMm(endPt.x), roundMm(endPt.y)],
        width,
        layer: first.layer,
        net,
      });
    }
    runStart = runEnd;
  }
  return out;
}

function roundMm(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function segmentsClearanceOk(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  layer: string,
  net: string,
  width: number,
  clearance: number,
  pads: readonly PadDefinition[],
  traces: readonly TraceSegment[],
  vias: readonly ViaDefinition[],
  outline: readonly [number, number][] | null,
  holes: readonly [number, number][][],
  keepouts: readonly KeepoutRegion[],
): boolean {
  const layerKey = normalizeLayerKey(layer);
  const halfW = width * 0.5;

  if (outline && outline.length >= 3) {
    const midX = (ax + bx) * 0.5;
    const midY = (ay + by) * 0.5;
    if (!pointInPolygon(ax, ay, outline) || !pointInPolygon(bx, by, outline) || !pointInPolygon(midX, midY, outline)) {
      return false;
    }
    if (
      distToPolygonEdges(ax, ay, outline) < halfW + clearance ||
      distToPolygonEdges(bx, by, outline) < halfW + clearance
    ) {
      return false;
    }
  }

  for (const hole of holes) {
    if (hole.length < 3) continue;
    if (pointInPolygon(ax, ay, hole) || pointInPolygon(bx, by, hole)) return false;
    for (let i = 0; i < hole.length; i++) {
      const h0 = hole[i]!;
      const h1 = hole[(i + 1) % hole.length]!;
      if (distSegToSeg(ax, ay, bx, by, h0[0], h0[1], h1[0], h1[1]) < halfW + clearance) {
        return false;
      }
    }
  }

  for (const kz of keepouts) {
    if (kz.noTracks === false || kz.vertices.length < 3 || !keepoutMatchesLayer(kz, layerKey)) continue;
    if (pointInPolygon(ax, ay, kz.vertices) || pointInPolygon(bx, by, kz.vertices)) return false;
    for (let i = 0; i < kz.vertices.length; i++) {
      const k0 = kz.vertices[i]!;
      const k1 = kz.vertices[(i + 1) % kz.vertices.length]!;
      if (distSegToSeg(ax, ay, bx, by, k0[0], k0[1], k1[0], k1[1]) < halfW + clearance) {
        return false;
      }
    }
  }

  for (const p of pads) {
    if (p.net === net) continue;
    if (!padMatchesLayer(p, layerKey)) continue;
    const padBound = Math.max(p.width, p.height) * 0.5;
    if (distPointToSeg(p.center[0], p.center[1], ax, ay, bx, by) < padBound + halfW + clearance) {
      return false;
    }
  }

  for (const t of traces) {
    if (t.net === net) continue;
    if (normalizeLayerKey(t.layer) !== layerKey) continue;
    if (distSegToSeg(ax, ay, bx, by, t.start[0], t.start[1], t.end[0], t.end[1]) < halfW + t.width * 0.5 + clearance) {
      return false;
    }
  }

  for (const v of vias) {
    if (v.net === net) continue;
    const viaOuterR = v.drill * 0.5 + v.annularRing;
    if (distPointToSeg(v.center[0], v.center[1], ax, ay, bx, by) < viaOuterR + halfW + clearance) {
      return false;
    }
  }

  return true;
}

function insertMeanderLength(
  netName: string,
  targetLengthMm: number,
  currentLengthMm: number,
  traces: TraceSegment[],
  vias: readonly ViaDefinition[],
  pads: readonly PadDefinition[],
  outline: readonly [number, number][] | null,
  holes: readonly [number, number][][],
  keepouts: readonly KeepoutRegion[],
  clearanceMm: number,
): number {
  let deficit = targetLengthMm - currentLengthMm;
  if (deficit <= 1e-4) return currentLengthMm;

  // Candidate straight segments of this net sorted longest first
  const indices = traces
    .map((t, idx) => ({ idx, t, len: Math.hypot(t.end[0] - t.start[0], t.end[1] - t.start[1]) }))
    .filter((item) => item.t.net === netName && item.len >= 2.0)
    .sort((a, b) => b.len - a.len);

  let totalAdded = 0;
  for (const item of indices) {
    if (deficit <= 1e-4) break;
    const seg = traces[item.idx];
    if (!seg || seg.net !== netName) continue;
    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const len = Math.hypot(dx, dy);
    const ux = dx / len;
    const uy = dy / len;
    const nx = -uy;
    const ny = ux;

    const pitch = Math.max(seg.width * 2 + clearanceMm * 2, 0.9);
    const usableStart = Math.min(1.0, len * 0.2);
    const usableEnd = len - usableStart;
    const usableLen = usableEnd - usableStart;
    if (usableLen < pitch) continue;

    // A single rectangular trombone lobe of width `lobeW` and amplitude `amp` adds `2 * amp` length.
    const maxLobes = Math.max(1, Math.floor(usableLen / (pitch * 1.5)));
    const lobeW = Math.min(pitch * 0.8, usableLen / (maxLobes * 1.4));
    const maxAmp = Math.min(3.5, Math.max(0.4, deficit * 0.5));

    let inserted = false;
    for (const sign of [1, -1]) {
      for (let numLobes = maxLobes; numLobes >= 1; numLobes--) {
        const amp = Math.min(maxAmp, deficit / (2 * numLobes));
        if (amp < 0.15) continue;
        const stepSpan = usableLen / numLobes;
        if (stepSpan <= lobeW + 0.1) continue;

        const polyPts: Array<[number, number]> = [[seg.start[0], seg.start[1]]];
        for (let k = 0; k < numLobes; k++) {
          const t0 = usableStart + k * stepSpan + (stepSpan - lobeW) * 0.5;
          const t1 = t0 + lobeW;
          polyPts.push([seg.start[0] + ux * t0, seg.start[1] + uy * t0]);
          polyPts.push([seg.start[0] + ux * t0 + nx * sign * amp, seg.start[1] + uy * t0 + ny * sign * amp]);
          polyPts.push([seg.start[0] + ux * t1 + nx * sign * amp, seg.start[1] + uy * t1 + ny * sign * amp]);
          polyPts.push([seg.start[0] + ux * t1, seg.start[1] + uy * t1]);
        }
        polyPts.push([seg.end[0], seg.end[1]]);

        // Verify clearance of every meander segment against all other nets
        let valid = true;
        for (let p = 0; p < polyPts.length - 1; p++) {
          const a = polyPts[p]!;
          const b = polyPts[p + 1]!;
          if (
            !segmentsClearanceOk(
              a[0],
              a[1],
              b[0],
              b[1],
              seg.layer,
              netName,
              seg.width,
              clearanceMm,
              pads,
              traces,
              vias,
              outline,
              holes,
              keepouts,
            )
          ) {
            valid = false;
            break;
          }
        }
        if (!valid) continue;

        // Replace `seg` with meander segments
        const replacements: TraceSegment[] = [];
        for (let p = 0; p < polyPts.length - 1; p++) {
          const a = polyPts[p]!;
          const b = polyPts[p + 1]!;
          if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-5) {
            replacements.push({
              start: [roundMm(a[0]), roundMm(a[1])],
              end: [roundMm(b[0]), roundMm(b[1])],
              width: seg.width,
              layer: seg.layer,
              net: netName,
            });
          }
        }
        traces.splice(item.idx, 1, ...replacements);
        const added = 2 * numLobes * amp;
        totalAdded += added;
        deficit -= added;
        inserted = true;
        break;
      }
      if (inserted) break;
    }
  }

  return currentLengthMm + totalAdded;
}

// ── Main PathFinder Autorouter ──

/**
 * Routes nets in a `PCBLayout` using a multi-layer PathFinder negotiated-congestion
 * grid A* autorouter with 45°/90° octilinear routing, automatic via insertion,
 * collinear cleanup, and optional differential-pair / length-matching meanders.
 */
export function autoroutePcbLayout(layout: PCBLayout, options?: Partial<AutorouteOptions>): AutorouteResult {
  const layers = options?.layers && options.layers.length > 0 ? [...options.layers] : resolveDefaultLayers(layout);
  const layerKeys = layers.map(normalizeLayerKey);
  const nz = layers.length;

  const maxIterations = Math.max(1, options?.maxIterations ?? 16);
  const trackWidthMm = options?.trackWidthMm ?? 0.25;
  const viaDiameterMm = options?.viaDiameterMm ?? 0.6;
  const viaDrillMm = options?.viaDrillMm ?? 0.3;
  const clearanceMm = options?.clearanceMm ?? 0.2;
  const viaCost = options?.viaCost ?? 2.0;
  const bendCost = options?.bendCost ?? 0.25;
  const preserveExistingTracks = options?.preserveExistingTracks !== false;
  const viaAnnularRingMm = Math.max(0.05, (viaDiameterMm - viaDrillMm) * 0.5);

  const preservedTraces: TraceSegment[] = preserveExistingTracks ? [...layout.traces] : [];
  const preservedVias: ViaDefinition[] = preserveExistingTracks ? [...layout.vias] : [];
  const outlineVerts = layout.outline && layout.outline.vertices.length >= 3 ? layout.outline.vertices : null;
  const outlineHoles = layout.outline?.holes ?? [];
  const keepouts = layout.keepouts ?? [];

  // 1. Compute board bounding box
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expandBounds = (x: number, y: number, pad = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - pad < minX) minX = x - pad;
    if (y - pad < minY) minY = y - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y + pad > maxY) maxY = y + pad;
  };
  if (outlineVerts) {
    for (const [x, y] of outlineVerts) expandBounds(x, y, 0);
  } else {
    for (const p of layout.pads) {
      expandBounds(p.center[0], p.center[1], Math.max(p.width, p.height) * 0.5 + 3.0);
    }
    for (const t of preservedTraces) {
      expandBounds(t.start[0], t.start[1], 3.0);
      expandBounds(t.end[0], t.end[1], 3.0);
    }
    for (const c of layout.netlist.components) {
      if (c.placement) expandBounds(c.placement.x, c.placement.y, 4.0);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 20;
    maxY = 20;
  }

  let gridStepMm = options?.gridStepMm ?? 0.25;
  const spanW = Math.max(1, maxX - minX);
  const spanH = Math.max(1, maxY - minY);
  if (options?.gridStepMm === undefined) {
    const estCells = (spanW / gridStepMm) * (spanH / gridStepMm);
    if (estCells > 160_000) {
      gridStepMm = Math.max(gridStepMm, Math.sqrt((spanW * spanH) / 140_000));
    }
  }

  const originX = minX;
  const originY = minY;
  const nx = Math.max(2, Math.floor(spanW / gridStepMm) + 1);
  const ny = Math.max(2, Math.floor(spanH / gridStepMm) + 1);
  const planeSize = nx * ny;
  const totalCells = planeSize * nz;

  const cellX = (x: number) => originX + x * gridStepMm;
  const cellY = (y: number) => originY + y * gridStepMm;
  const toGridX = (wx: number) => Math.max(0, Math.min(nx - 1, Math.round((wx - originX) / gridStepMm)));
  const toGridY = (wy: number) => Math.max(0, Math.min(ny - 1, Math.round((wy - originY) / gridStepMm)));
  const cellId = (x: number, y: number, z: number) => z * planeSize + y * nx + x;

  // 2. Collect pads & target nets
  const padsByNet = new Map<string, PadDefinition[]>();
  for (const pad of layout.pads) {
    if (!pad.net) continue;
    let arr = padsByNet.get(pad.net);
    if (!arr) {
      arr = [];
      padsByNet.set(pad.net, arr);
    }
    arr.push(pad);
  }

  const netFilterSet = options?.netFilter ? new Set(options.netFilter) : null;
  const diffPairNetBoost = new Map<string, number>();
  const diffPairEdgeClearance = new Map<string, number>();
  if (options?.diffPairs) {
    options.diffPairs.forEach((dp, idx) => {
      diffPairNetBoost.set(dp.posNet, 1000 - idx * 2);
      diffPairNetBoost.set(dp.negNet, 999 - idx * 2);
      if (dp.gapMm !== undefined) {
        diffPairEdgeClearance.set(dp.posNet, Math.max(clearanceMm, dp.gapMm));
        diffPairEdgeClearance.set(dp.negNet, Math.max(clearanceMm, dp.gapMm));
      }
    });
  }

  const targetNetNames: string[] = [];
  for (const [netName, netPads] of padsByNet) {
    if (netFilterSet && !netFilterSet.has(netName)) continue;
    if (netPads.length < 2) continue;
    targetNetNames.push(netName);
  }

  const netNameToIdx = new Map<string, number>();
  targetNetNames.forEach((n, i) => netNameToIdx.set(n, i));

  // 3. Static obstacle rasterization
  const staticGlobalBlock = new Uint8Array(totalCells);
  const staticViaGlobalBlock = new Uint8Array(planeSize);
  // -1 = free, k >= 0 = exclusively net k's static pad/trace halo, -2 = 2+ nets or non-routed net
  const staticPadOwner = new Int32Array(totalCells).fill(-1);
  const staticViaOwner = new Int32Array(planeSize).fill(-1);
  const ownPadCenterMask = new Int32Array(totalCells).fill(-1);

  const edgeClr = Math.min(clearanceMm, 0.25);
  const traceMargin = trackWidthMm * 0.5 + clearanceMm;
  const viaMargin = viaDiameterMm * 0.5 + clearanceMm;

  // Board outline, holes, and keepouts
  for (let y = 0; y < ny; y++) {
    const wy = cellY(y);
    for (let x = 0; x < nx; x++) {
      const wx = cellX(x);
      const xy = y * nx + x;

      if (outlineVerts) {
        if (!pointInPolygon(wx, wy, outlineVerts) || distToPolygonEdges(wx, wy, outlineVerts) < edgeClr) {
          staticViaGlobalBlock[xy] = 1;
          for (let z = 0; z < nz; z++) {
            staticGlobalBlock[z * planeSize + xy] = 1;
          }
          continue;
        }
      }

      for (const hole of outlineHoles) {
        if (hole.length < 3) continue;
        if (pointInPolygon(wx, wy, hole) || distToPolygonEdges(wx, wy, hole) < viaMargin) {
          staticViaGlobalBlock[xy] = 1;
        }
        if (pointInPolygon(wx, wy, hole) || distToPolygonEdges(wx, wy, hole) < traceMargin) {
          for (let z = 0; z < nz; z++) {
            staticGlobalBlock[z * planeSize + xy] = 1;
          }
        }
      }
    }
  }

  for (const kz of keepouts) {
    if (kz.vertices.length < 3) continue;
    let kMinX = Infinity;
    let kMinY = Infinity;
    let kMaxX = -Infinity;
    let kMaxY = -Infinity;
    for (const [vx, vy] of kz.vertices) {
      if (vx < kMinX) kMinX = vx;
      if (vy < kMinY) kMinY = vy;
      if (vx > kMaxX) kMaxX = vx;
      if (vy > kMaxY) kMaxY = vy;
    }
    const gx0 = toGridX(kMinX - viaMargin);
    const gx1 = toGridX(kMaxX + viaMargin);
    const gy0 = toGridY(kMinY - viaMargin);
    const gy1 = toGridY(kMaxY + viaMargin);

    for (let y = gy0; y <= gy1; y++) {
      const wy = cellY(y);
      for (let x = gx0; x <= gx1; x++) {
        const wx = cellX(x);
        const inside = pointInPolygon(wx, wy, kz.vertices);
        const edgeDist = inside ? 0 : distToPolygonEdges(wx, wy, kz.vertices);
        const xy = y * nx + x;
        if (kz.noVias !== false && (inside || edgeDist < viaMargin)) {
          staticViaGlobalBlock[xy] = 1;
        }
        if (kz.noTracks !== false && (inside || edgeDist < traceMargin)) {
          for (let z = 0; z < nz; z++) {
            if (keepoutMatchesLayer(kz, layerKeys[z]!)) {
              staticGlobalBlock[z * planeSize + xy] = 1;
            }
          }
        }
      }
    }
  }

  const markStaticOwner = (arr: Int32Array, idx: number, owner: number) => {
    const cur = arr[idx]!;
    if (cur === -1) arr[idx] = owner;
    else if (cur !== owner) arr[idx] = -2;
  };

  // Pads as static obstacles for other nets
  for (const pad of layout.pads) {
    const owner = pad.net ? (netNameToIdx.get(pad.net) ?? -2) : -2;
    const padHalfW = pad.width * 0.5;
    const padHalfH = pad.height * 0.5;
    const bloat = Math.max(viaMargin, traceMargin) + gridStepMm;
    const gx0 = toGridX(pad.center[0] - padHalfW - bloat);
    const gx1 = toGridX(pad.center[0] + padHalfW + bloat);
    const gy0 = toGridY(pad.center[1] - padHalfH - bloat);
    const gy1 = toGridY(pad.center[1] + padHalfH + bloat);
    const tht = isThroughHolePad(pad);

    for (let y = gy0; y <= gy1; y++) {
      const wy = cellY(y);
      for (let x = gx0; x <= gx1; x++) {
        const wx = cellX(x);
        const d = pointToPadDist(wx, wy, pad);
        const xy = y * nx + x;
        if (d < viaMargin) {
          markStaticOwner(staticViaOwner, xy, owner);
        }
        if (d < traceMargin) {
          for (let z = 0; z < nz; z++) {
            if (tht || padMatchesLayer(pad, layerKeys[z]!)) {
              markStaticOwner(staticPadOwner, z * planeSize + xy, owner);
            }
          }
        }
        if (d <= 0.01 && owner >= 0) {
          for (let z = 0; z < nz; z++) {
            if (tht || padMatchesLayer(pad, layerKeys[z]!)) {
              ownPadCenterMask[z * planeSize + xy] = owner;
            }
          }
        }
      }
    }
  }

  // Preserved traces & vias as static obstacles for other nets
  if (preserveExistingTracks) {
    for (const tr of preservedTraces) {
      const owner = tr.net ? (netNameToIdx.get(tr.net) ?? -2) : -2;
      const trMargin = tr.width * 0.5 + clearanceMm;
      const trViaMargin = tr.width * 0.5 + viaDiameterMm * 0.5 + clearanceMm;
      const bloat = Math.max(trMargin, trViaMargin) + gridStepMm;
      const gx0 = toGridX(Math.min(tr.start[0], tr.end[0]) - bloat);
      const gx1 = toGridX(Math.max(tr.start[0], tr.end[0]) + bloat);
      const gy0 = toGridY(Math.min(tr.start[1], tr.end[1]) - bloat);
      const gy1 = toGridY(Math.max(tr.start[1], tr.end[1]) + bloat);
      const trLayerKey = normalizeLayerKey(tr.layer);

      for (let y = gy0; y <= gy1; y++) {
        const wy = cellY(y);
        for (let x = gx0; x <= gx1; x++) {
          const wx = cellX(x);
          const d = distPointToSeg(wx, wy, tr.start[0], tr.start[1], tr.end[0], tr.end[1]);
          const xy = y * nx + x;
          if (d < trViaMargin) {
            markStaticOwner(staticViaOwner, xy, owner);
          }
          if (d < trMargin) {
            for (let z = 0; z < nz; z++) {
              if (layerKeys[z] === trLayerKey) {
                markStaticOwner(staticPadOwner, z * planeSize + xy, owner);
              }
            }
          }
        }
      }
    }

    for (const v of preservedVias) {
      const owner = v.net ? (netNameToIdx.get(v.net) ?? -2) : -2;
      const vOuter = v.drill * 0.5 + v.annularRing;
      const vViaMargin = vOuter + viaDiameterMm * 0.5 + clearanceMm;
      const vTrackMargin = vOuter + trackWidthMm * 0.5 + clearanceMm;
      const bloat = Math.max(vViaMargin, vTrackMargin) + gridStepMm;
      const gx0 = toGridX(v.center[0] - bloat);
      const gx1 = toGridX(v.center[0] + bloat);
      const gy0 = toGridY(v.center[1] - bloat);
      const gy1 = toGridY(v.center[1] + bloat);
      for (let y = gy0; y <= gy1; y++) {
        const wy = cellY(y);
        for (let x = gx0; x <= gx1; x++) {
          const wx = cellX(x);
          const d = Math.hypot(wx - v.center[0], wy - v.center[1]);
          const xy = y * nx + x;
          if (d < vViaMargin) {
            markStaticOwner(staticViaOwner, xy, owner);
          }
          if (d < vTrackMargin) {
            for (let z = 0; z < nz; z++) {
              markStaticOwner(staticPadOwner, z * planeSize + xy, owner);
            }
          }
        }
      }
    }
  }

  const isTraceBlockedForNet = (c: number, netIdx: number): boolean => {
    if (ownPadCenterMask[c] === netIdx) return false;
    if (staticGlobalBlock[c] !== 0) return true;
    const owner = staticPadOwner[c]!;
    return owner !== -1 && owner !== netIdx;
  };

  const isViaBlockedForNet = (xy: number, netIdx: number): boolean => {
    if (staticViaGlobalBlock[xy] !== 0) return true;
    const vOwner = staticViaOwner[xy]!;
    if (vOwner !== -1 && vOwner !== netIdx) return true;
    for (let z = 0; z < nz; z++) {
      const c = z * planeSize + xy;
      if (staticGlobalBlock[c] !== 0) return true;
      const pOwner = staticPadOwner[c]!;
      if (pOwner !== -1 && pOwner !== netIdx) return true;
    }
    return false;
  };

  // Helper to pick best snap cell(s) for a pad on each allowed layer
  const findPadSnapCells = (pad: PadDefinition, netIdx: number): number[] => {
    const cx = toGridX(pad.center[0]);
    const cy = toGridY(pad.center[1]);
    const maxRing = Math.max(2, Math.ceil((Math.max(pad.width, pad.height) * 0.5 + gridStepMm) / gridStepMm));
    const snaps: number[] = [];

    for (let z = 0; z < nz; z++) {
      if (!padMatchesLayer(pad, layerKeys[z]!)) continue;
      let bestCell = -1;
      let bestDist = Infinity;
      for (let r = 0; r <= maxRing; r++) {
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
            const gx = cx + dx;
            const gy = cy + dy;
            if (gx < 0 || gx >= nx || gy < 0 || gy >= ny) continue;
            const c = cellId(gx, gy, z);
            if (isTraceBlockedForNet(c, netIdx)) continue;
            const wx = cellX(gx);
            const wy = cellY(gy);
            // Make sure the stub from pad.center to (wx, wy) does not clip another net's pad
            let stubOk = true;
            for (const other of layout.pads) {
              if (other.net === pad.net || !padMatchesLayer(other, layerKeys[z]!)) continue;
              const otherR = Math.max(other.width, other.height) * 0.5;
              if (
                distPointToSeg(other.center[0], other.center[1], pad.center[0], pad.center[1], wx, wy) <
                otherR + traceMargin - 1e-4
              ) {
                stubOk = false;
                break;
              }
            }
            if (!stubOk) continue;
            const d = Math.hypot(wx - pad.center[0], wy - pad.center[1]);
            if (d < bestDist) {
              bestDist = d;
              bestCell = c;
            }
          }
        }
        if (bestCell >= 0) break;
      }
      if (bestCell >= 0) snaps.push(bestCell);
    }
    // Fallback if outline margin touched edge pad: allow own pad cell inside outline
    if (snaps.length === 0) {
      for (let z = 0; z < nz; z++) {
        if (!padMatchesLayer(pad, layerKeys[z]!)) continue;
        const c = cellId(cx, cy, z);
        if (staticPadOwner[c] === -1 || staticPadOwner[c] === netIdx || ownPadCenterMask[c] === netIdx) {
          snaps.push(c);
        }
      }
    }
    return snaps;
  };

  // 4. Build Prim's MST per net
  const netPlans: NetRoutePlan[] = targetNetNames.map((netName, netIdx) => {
    const netPads = padsByNet.get(netName)!;
    // Detect already-connected pad components from preserved traces/vias
    const parent = Array.from({ length: netPads.length }, (_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]!]!;
        i = parent[i]!;
      }
      return i;
    };
    const unite = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    if (preserveExistingTracks && preservedTraces.length > 0) {
      const netTraces = preservedTraces.filter((t) => t.net === netName);
      if (netTraces.length > 0) {
        for (let i = 0; i < netPads.length; i++) {
          const pi = netPads[i]!;
          const ri = Math.max(pi.width, pi.height) * 0.5 + 0.05;
          for (let j = i + 1; j < netPads.length; j++) {
            const pj = netPads[j]!;
            const rj = Math.max(pj.width, pj.height) * 0.5 + 0.05;
            const hitI = netTraces.some(
              (t) =>
                distPointToSeg(pi.center[0], pi.center[1], t.start[0], t.start[1], t.end[0], t.end[1]) <=
                ri + t.width * 0.5,
            );
            const hitJ = netTraces.some(
              (t) =>
                distPointToSeg(pj.center[0], pj.center[1], t.start[0], t.start[1], t.end[0], t.end[1]) <=
                rj + t.width * 0.5,
            );
            if (hitI && hitJ && netTraces.length === 1) {
              unite(i, j);
            }
          }
        }
      }
    }

    const subnets: SubnetTask[] = [];
    const visited = new Set<number>([0]);
    while (visited.size < netPads.length) {
      let bestU = -1;
      let bestV = -1;
      let bestDist = Infinity;
      for (const u of visited) {
        for (let v = 0; v < netPads.length; v++) {
          if (visited.has(v)) continue;
          const d = Math.hypot(
            netPads[u]!.center[0] - netPads[v]!.center[0],
            netPads[u]!.center[1] - netPads[v]!.center[1],
          );
          if (d < bestDist) {
            bestDist = d;
            bestU = u;
            bestV = v;
          }
        }
      }
      if (bestU < 0 || bestV < 0) break;
      visited.add(bestV);
      if (bestDist > 1e-4 && find(bestU) !== find(bestV)) {
        unite(bestU, bestV);
        subnets.push({ fromPadIdx: bestU, toPadIdx: bestV });
      }
    }

    let nMinX = Infinity;
    let nMinY = Infinity;
    let nMaxX = -Infinity;
    let nMaxY = -Infinity;
    for (const p of netPads) {
      if (p.center[0] < nMinX) nMinX = p.center[0];
      if (p.center[1] < nMinY) nMinY = p.center[1];
      if (p.center[0] > nMaxX) nMaxX = p.center[0];
      if (p.center[1] > nMaxY) nMaxY = p.center[1];
    }
    const bboxDiag = Math.hypot(nMaxX - nMinX, nMaxY - nMinY);
    const priorityBoost = diffPairNetBoost.get(netName) ?? 0;

    return { netIdx, netName, pads: netPads, subnets, bboxDiag, priorityBoost };
  });

  // Sort nets: diff pairs first, then shorter bounding-box / lower-fanout nets first
  const orderedPlans = [...netPlans].sort((a, b) => {
    if (a.priorityBoost !== b.priorityBoost) return b.priorityBoost - a.priorityBoost;
    if (Math.abs(a.bboxDiag - b.bboxDiag) > 1e-3) return a.bboxDiag - b.bboxDiag;
    return a.subnets.length - b.subnets.length;
  });

  // 5. PathFinder congestion & halo tables
  const traceHaloOcc = new Uint16Array(totalCells);
  const viaTrackHaloOcc = new Uint16Array(planeSize);
  const viaViaHaloOcc = new Uint16Array(planeSize);
  const traceHistory = new Float32Array(totalCells);
  const viaHistory = new Float32Array(planeSize);

  const trackHaloOffsets = computeHaloOffsets(trackWidthMm + clearanceMm, gridStepMm);
  const viaTrackHaloOffsets = computeHaloOffsets(viaDiameterMm * 0.5 + trackWidthMm * 0.5 + clearanceMm, gridStepMm);
  const viaViaHaloOffsets = computeHaloOffsets(viaDiameterMm + clearanceMm, gridStepMm);

  // Per-net membership stamp arrays (avoids allocating Sets during halo updates / A*)
  const netCenterStamp = new Int32Array(totalCells).fill(-1);
  const netTraceHaloStamp = new Int32Array(totalCells).fill(-1);
  const netViaTrackHaloStamp = new Int32Array(planeSize).fill(-1);
  const netViaViaHaloStamp = new Int32Array(planeSize).fill(-1);

  const netStates: RoutedNetState[] = netPlans.map(() => ({
    centerCells: [],
    viaXYs: [],
    traceHaloCells: [],
    viaTrackHaloXYs: [],
    viaViaHaloXYs: [],
    segments: [],
    vias: [],
    routedSubnets: 0,
    fullyRouted: false,
  }));

  const ripUpNet = (netIdx: number) => {
    const st = netStates[netIdx]!;
    for (const c of st.traceHaloCells) {
      if (traceHaloOcc[c]! > 0) traceHaloOcc[c]!--;
    }
    for (const xy of st.viaTrackHaloXYs) {
      if (viaTrackHaloOcc[xy]! > 0) viaTrackHaloOcc[xy]!--;
    }
    for (const xy of st.viaViaHaloXYs) {
      if (viaViaHaloOcc[xy]! > 0) viaViaHaloOcc[xy]!--;
    }
    st.centerCells = [];
    st.viaXYs = [];
    st.traceHaloCells = [];
    st.viaTrackHaloXYs = [];
    st.viaViaHaloXYs = [];
    st.segments = [];
    st.vias = [];
    st.routedSubnets = 0;
    st.fullyRouted = false;
  };

  const useWasmAstar = totalCells >= WASM_ASTAR_CELL_THRESHOLD && isEcadWasmAvailable();

  // Scratch A* arrays reused across all searches (TS fallback when below WASM threshold)
  const gScore = useWasmAstar ? null : new Float64Array(totalCells);
  const gScoreEpochArr = useWasmAstar ? null : new Int32Array(totalCells);
  const parentCell = useWasmAstar ? null : new Int32Array(totalCells);
  const inDirArr = useWasmAstar ? null : new Int8Array(totalCells);
  const closedEpoch = useWasmAstar ? null : new Int32Array(totalCells);
  const goalMaskEpoch = useWasmAstar ? null : new Int32Array(totalCells);
  const heap = useWasmAstar ? null : new MinHeap(Math.max(1024, nx + ny));
  let searchEpoch = 1;

  // Reusable flat buffers for WASM A* grid routing
  const wasmCellFlags = useWasmAstar ? new Uint8Array(totalCells) : null;
  const wasmCellCost = useWasmAstar ? new Float32Array(totalCells) : null;
  const wasmViaFlags = useWasmAstar && nz > 1 ? new Uint8Array(planeSize) : null;
  const wasmViaCost = useWasmAstar && nz > 1 ? new Float32Array(planeSize) : null;

  const gScoreEpochCheck = (id: number, epoch: number): boolean => gScoreEpochArr![id] === epoch;
  const markGScoreEpoch = (id: number, epoch: number): void => {
    gScoreEpochArr![id] = epoch;
  };

  // Stamp unique halo cells for netIdx after a net's subnets are committed
  let commitStampCounter = 1;
  const commitStampArr = new Int32Array(totalCells);
  const commitViaTrackStamp = new Int32Array(planeSize);
  const commitViaViaStamp = new Int32Array(planeSize);

  const commitNetOccupancy = (netIdx: number) => {
    const st = netStates[netIdx]!;
    const stamp = ++commitStampCounter;

    const addTraceHalo = (c: number) => {
      if (commitStampArr[c] !== stamp) {
        commitStampArr[c] = stamp;
        traceHaloOcc[c]!++;
        st.traceHaloCells.push(c);
      }
    };
    const addViaTrackHalo = (xy: number) => {
      if (commitViaTrackStamp[xy] !== stamp) {
        commitViaTrackStamp[xy] = stamp;
        viaTrackHaloOcc[xy]!++;
        st.viaTrackHaloXYs.push(xy);
      }
    };
    const addViaViaHalo = (xy: number) => {
      if (commitViaViaStamp[xy] !== stamp) {
        commitViaViaStamp[xy] = stamp;
        viaViaHaloOcc[xy]!++;
        st.viaViaHaloXYs.push(xy);
      }
    };

    for (const c of st.centerCells) {
      const z = Math.floor(c / planeSize);
      const rem = c - z * planeSize;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      for (const [dx, dy] of trackHaloOffsets) {
        const hx = x + dx;
        const hy = y + dy;
        if (hx >= 0 && hx < nx && hy >= 0 && hy < ny) {
          addTraceHalo(z * planeSize + hy * nx + hx);
        }
      }
      for (const [dx, dy] of viaTrackHaloOffsets) {
        const hx = x + dx;
        const hy = y + dy;
        if (hx >= 0 && hx < nx && hy >= 0 && hy < ny) {
          addViaTrackHalo(hy * nx + hx);
        }
      }
    }

    for (const xy of st.viaXYs) {
      const y = Math.floor(xy / nx);
      const x = xy - y * nx;
      for (const [dx, dy] of viaTrackHaloOffsets) {
        const hx = x + dx;
        const hy = y + dy;
        if (hx >= 0 && hx < nx && hy >= 0 && hy < ny) {
          const hxy = hy * nx + hx;
          for (let z = 0; z < nz; z++) {
            addTraceHalo(z * planeSize + hxy);
          }
        }
      }
      for (const [dx, dy] of viaViaHaloOffsets) {
        const hx = x + dx;
        const hy = y + dy;
        if (hx >= 0 && hx < nx && hy >= 0 && hy < ny) {
          addViaViaHalo(hy * nx + hx);
        }
      }
    }
  };

  // Precompute pad snap cells per net & pad
  const padSnapCache = new Map<string, number[]>();
  for (const plan of netPlans) {
    for (let i = 0; i < plan.pads.length; i++) {
      padSnapCache.set(`${plan.netIdx}:${i}`, findPadSnapCells(plan.pads[i]!, plan.netIdx));
    }
  }

  let ownStampCounter = 1;
  const routeNet = (plan: NetRoutePlan, pFactor: number, allowCongestion: boolean): boolean => {
    const netIdx = plan.netIdx;
    const st = netStates[netIdx]!;
    const ownStamp = ++ownStampCounter;
    const maxExpansions = Math.max(40_000, totalCells * 2);

    const isOwnCenter = (c: number) => netCenterStamp[c] === ownStamp;
    const isOwnTraceHalo = (c: number) => netTraceHaloStamp[c] === ownStamp;
    const isOwnViaTrackHalo = (xy: number) => netViaTrackHaloStamp[xy] === ownStamp;
    const isOwnViaViaHalo = (xy: number) => netViaViaHaloStamp[xy] === ownStamp;

    if (useWasmAstar) {
      const cf = wasmCellFlags!;
      const cc = wasmCellCost!;
      for (let c = 0; c < totalCells; c++) {
        let flags = 0;
        if (isTraceBlockedForNet(c, netIdx)) flags |= ASTAR_FLAG_STATIC_BLOCKED;
        const otherOcc = traceHaloOcc[c]!;
        if (!allowCongestion && otherOcc > 0) flags |= ASTAR_FLAG_OCC_BLOCKED;
        cf[c] = flags;
        cc[c] = otherOcc > 0 ? pFactor * otherOcc + traceHistory[c]! : 0;
      }
      if (nz > 1) {
        const vf = wasmViaFlags!;
        const vc = wasmViaCost!;
        for (let xy = 0; xy < planeSize; xy++) {
          const viaOcc = viaTrackHaloOcc[xy]! + viaViaHaloOcc[xy]!;
          vf[xy] = isViaBlockedForNet(xy, netIdx) || (!allowCongestion && viaOcc > 0) ? 1 : 0;
          vc[xy] = viaOcc > 0 ? pFactor * viaOcc + viaHistory[xy]! : 0;
        }
      }
    }

    const refreshWasmTraceHaloCell = (hc: number) => {
      const otherOcc = traceHaloOcc[hc]! - (isOwnTraceHalo(hc) ? 1 : 0);
      if (!allowCongestion && otherOcc > 0) {
        wasmCellFlags![hc] = wasmCellFlags![hc]! | ASTAR_FLAG_OCC_BLOCKED;
      } else {
        wasmCellFlags![hc] = wasmCellFlags![hc]! & ~ASTAR_FLAG_OCC_BLOCKED;
      }
      wasmCellCost![hc] = otherOcc > 0 ? pFactor * otherOcc + traceHistory[hc]! : 0;
    };

    const refreshWasmViaCell = (xy: number) => {
      if (nz <= 1) return;
      const otherVT = viaTrackHaloOcc[xy]! - (isOwnViaTrackHalo(xy) ? 1 : 0);
      const otherVV = viaViaHaloOcc[xy]! - (isOwnViaViaHalo(xy) ? 1 : 0);
      const viaOcc = otherVT + otherVV;
      wasmViaFlags![xy] = isViaBlockedForNet(xy, netIdx) || (!allowCongestion && viaOcc > 0) ? 1 : 0;
      wasmViaCost![xy] = viaOcc > 0 ? pFactor * viaOcc + viaHistory[xy]! : 0;
    };

    const markLocalNetCells = (cells: number[], vias: number[]) => {
      for (const c of cells) {
        netCenterStamp[c] = ownStamp;
        if (useWasmAstar) {
          wasmCellFlags![c] = wasmCellFlags![c]! | ASTAR_FLAG_OWN_CENTER;
        }
        const z = Math.floor(c / planeSize);
        const rem = c - z * planeSize;
        const y = Math.floor(rem / nx);
        const x = rem - y * nx;
        for (const [dx, dy] of trackHaloOffsets) {
          const hx = x + dx;
          const hy = y + dy;
          if (hx >= 0 && hx < nx && hy >= 0 && hy < ny) {
            const hc = z * planeSize + hy * nx + hx;
            netTraceHaloStamp[hc] = ownStamp;
            if (useWasmAstar) refreshWasmTraceHaloCell(hc);
          }
        }
        for (const [dx, dy] of viaTrackHaloOffsets) {
          const hx = x + dx;
          const hy = y + dy;
          if (hx >= 0 && hx < nx && hy >= 0 && hy < ny) {
            const hxy = hy * nx + hx;
            netViaTrackHaloStamp[hxy] = ownStamp;
            if (useWasmAstar) refreshWasmViaCell(hxy);
          }
        }
      }
      for (const xy of vias) {
        const y = Math.floor(xy / nx);
        const x = xy - y * nx;
        for (const [dx, dy] of viaTrackHaloOffsets) {
          const hx = x + dx;
          const hy = y + dy;
          if (hx >= 0 && hx < nx && hy >= 0 && hy < ny) {
            const hxy = hy * nx + hx;
            for (let z = 0; z < nz; z++) {
              const hc = z * planeSize + hxy;
              netTraceHaloStamp[hc] = ownStamp;
              if (useWasmAstar) refreshWasmTraceHaloCell(hc);
            }
          }
        }
        for (const [dx, dy] of viaViaHaloOffsets) {
          const hx = x + dx;
          const hy = y + dy;
          if (hx >= 0 && hx < nx && hy >= 0 && hy < ny) {
            const hxy = hy * nx + hx;
            netViaViaHaloStamp[hxy] = ownStamp;
            if (useWasmAstar) refreshWasmViaCell(hxy);
          }
        }
      }
    };

    const allSegments: TraceSegment[] = [];
    const viaSeen = new Set<number>();
    const allVias: ViaDefinition[] = [];
    let routedSubnets = 0;

    for (const sub of plan.subnets) {
      const startPad = plan.pads[sub.fromPadIdx]!;
      const goalPad = plan.pads[sub.toPadIdx]!;
      const startCells = padSnapCache.get(`${netIdx}:${sub.fromPadIdx}`) ?? [];
      const goalCells = padSnapCache.get(`${netIdx}:${sub.toPadIdx}`) ?? [];
      if (startCells.length === 0 || goalCells.length === 0) continue;

      const goalCenterGx = toGridX(goalPad.center[0]);
      const goalCenterGy = toGridY(goalPad.center[1]);
      let revCells: number[] | null = null;

      if (useWasmAstar) {
        const pathCoords = wasmEcadAstarRouteGrid({
          nx,
          ny,
          nz,
          gridStepMm,
          viaCost,
          bendCost,
          maxExpansions,
          goalCenterGx,
          goalCenterGy,
          cellFlags: wasmCellFlags!,
          cellCost: wasmCellCost!,
          viaFlags: wasmViaFlags ?? undefined,
          viaCostGrid: wasmViaCost ?? undefined,
          startCells,
          goalCells,
        });
        if (pathCoords && pathCoords.length >= 3) {
          const nPts = pathCoords.length / 3;
          revCells = new Array<number>(nPts);
          for (let i = 0; i < nPts; i++) {
            const px = pathCoords[i * 3]!;
            const py = pathCoords[i * 3 + 1]!;
            const pz = pathCoords[i * 3 + 2]!;
            revCells[i] = pz * planeSize + py * nx + px;
          }
        }
      } else {
        const epoch = ++searchEpoch;
        heap!.clear();

        for (const gc of goalCells) {
          goalMaskEpoch![gc] = epoch;
        }

        const goalZSet = new Set<number>(goalCells.map((gc) => Math.floor(gc / planeSize)));

        const heuristic = (gx: number, gy: number, gz: number): number => {
          const dx = Math.abs(gx - goalCenterGx);
          const dy = Math.abs(gy - goalCenterGy);
          const dMin = Math.min(dx, dy);
          const dMax = Math.max(dx, dy);
          const h2d = (dMin * Math.SQRT2 + (dMax - dMin)) * gridStepMm;
          const hVia = goalZSet.has(gz) ? 0 : viaCost;
          return (h2d + hVia) * 1.05;
        };

        for (const sc of startCells) {
          markGScoreEpoch(sc, epoch);
          gScore![sc] = 0;
          parentCell![sc] = -1;
          inDirArr![sc] = -1;
          closedEpoch![sc] = 0;
          const sz = Math.floor(sc / planeSize);
          const srem = sc - sz * planeSize;
          const sy = Math.floor(srem / nx);
          const sx = srem - sy * nx;
          heap!.push(sc, heuristic(sx, sy, sz));
        }

        let foundGoal = -1;
        let expansions = 0;

        while (heap!.length > 0 && expansions < maxExpansions) {
          const { id: cur } = heap!.pop();
          if (closedEpoch![cur] === epoch) continue;
          const curG = gScore![cur]!;
          closedEpoch![cur] = epoch;
          expansions++;

          if (goalMaskEpoch![cur] === epoch) {
            foundGoal = cur;
            break;
          }

          const cz = Math.floor(cur / planeSize);
          const crem = cur - cz * planeSize;
          const cy = Math.floor(crem / nx);
          const cx = crem - cy * nx;
          const cDir = inDirArr![cur]!;

          // 1. Planar 8-connected moves
          for (let d = 0; d < PLANAR_DIRS.length; d++) {
            const [dx, dy, distScale] = PLANAR_DIRS[d]!;
            const nxCell = cx + dx;
            const nyCell = cy + dy;
            if (nxCell < 0 || nxCell >= nx || nyCell < 0 || nyCell >= ny) continue;
            const nId = cz * planeSize + nyCell * nx + nxCell;
            if (closedEpoch![nId] === epoch) continue;
            if (isTraceBlockedForNet(nId, netIdx) && goalMaskEpoch![nId] !== epoch) continue;

            // Prevent diagonal corner-cutting across statically blocked pad/keepout corners or crossing traces
            if (dx !== 0 && dy !== 0) {
              const c1 = cz * planeSize + cy * nx + nxCell;
              const c2 = cz * planeSize + nyCell * nx + cx;
              if (
                goalMaskEpoch![nId] !== epoch &&
                (isTraceBlockedForNet(c1, netIdx) || isTraceBlockedForNet(c2, netIdx))
              ) {
                continue;
              }
              if (!allowCongestion) {
                const occ1 = traceHaloOcc[c1]! - (isOwnTraceHalo(c1) ? 1 : 0);
                const occ2 = traceHaloOcc[c2]! - (isOwnTraceHalo(c2) ? 1 : 0);
                if (occ1 > 0 && occ2 > 0) continue;
              }
            }

            const otherOcc = traceHaloOcc[nId]! - (isOwnTraceHalo(nId) ? 1 : 0);
            if (!allowCongestion && otherOcc > 0) continue;

            let stepCost = distScale * gridStepMm;
            if (isOwnCenter(nId)) {
              stepCost *= 0.15;
            }

            // Bend penalty (and strong penalty against < 90 deg acute turns)
            let bendPenalty = 0;
            if (cDir >= 0 && cDir < 8 && cDir !== d) {
              const [pdx, pdy] = PLANAR_DIRS[cDir]!;
              const dot = pdx * dx + pdy * dy;
              if (dot < -1e-6) {
                bendPenalty = bendCost * 6.0;
              } else {
                bendPenalty = bendCost;
              }
            }

            const congestionCost = otherOcc > 0 ? pFactor * otherOcc + traceHistory[nId]! : 0;
            const candG = curG + stepCost + bendPenalty + congestionCost;

            const prevG = gScoreEpochCheck(nId, epoch) ? gScore![nId]! : Infinity;
            if (candG < prevG) {
              markGScoreEpoch(nId, epoch);
              gScore![nId] = candG;
              parentCell![nId] = cur;
              inDirArr![nId] = d;
              heap!.push(nId, candG + heuristic(nxCell, nyCell, cz));
            }
          }

          // 2. Layer transition via moves (only if >= 2 layers and not at exact goal)
          if (nz > 1) {
            const cxy = cy * nx + cx;
            if (!isViaBlockedForNet(cxy, netIdx)) {
              const otherViaTrackOcc = viaTrackHaloOcc[cxy]! - (isOwnViaTrackHalo(cxy) ? 1 : 0);
              const otherViaViaOcc = viaViaHaloOcc[cxy]! - (isOwnViaViaHalo(cxy) ? 1 : 0);
              const viaOcc = otherViaTrackOcc + otherViaViaOcc;
              if (allowCongestion || viaOcc === 0) {
                const viaCongestion = viaOcc > 0 ? pFactor * viaOcc + viaHistory[cxy]! : 0;
                for (let lz = 0; lz < nz; lz++) {
                  if (lz === cz) continue;
                  const nId = lz * planeSize + cxy;
                  if (closedEpoch![nId] === epoch) continue;
                  if (isTraceBlockedForNet(nId, netIdx) && goalMaskEpoch![nId] !== epoch) continue;
                  const otherLayerTraceOcc = traceHaloOcc[nId]! - (isOwnTraceHalo(nId) ? 1 : 0);
                  if (!allowCongestion && otherLayerTraceOcc > 0) continue;

                  const candG =
                    curG +
                    viaCost +
                    viaCongestion +
                    (otherLayerTraceOcc > 0 ? pFactor * otherLayerTraceOcc + traceHistory[nId]! : 0);
                  const prevG = gScoreEpochCheck(nId, epoch) ? gScore![nId]! : Infinity;
                  if (candG < prevG) {
                    markGScoreEpoch(nId, epoch);
                    gScore![nId] = candG;
                    parentCell![nId] = cur;
                    inDirArr![nId] = 8;
                    heap!.push(nId, candG + heuristic(cx, cy, lz));
                  }
                }
              }
            }
          }
        }

        if (foundGoal >= 0) {
          revCells = [];
          for (let c = foundGoal; c !== -1; c = parentCell![c]!) {
            revCells.push(c);
            if (startCells.includes(c) && parentCell![c] === -1) break;
          }
          revCells.reverse();
        }
      }

      if (!revCells || revCells.length === 0) continue;

      const subViaXYs: number[] = [];
      const waypoints: Array<{ x: number; y: number; layer: string }> = [];
      const firstCell = revCells[0]!;
      const firstZ = Math.floor(firstCell / planeSize);
      waypoints.push({ x: startPad.center[0], y: startPad.center[1], layer: layers[firstZ]! });

      let prevZ = firstZ;
      for (const c of revCells) {
        const z = Math.floor(c / planeSize);
        const rem = c - z * planeSize;
        const y = Math.floor(rem / nx);
        const x = rem - y * nx;
        const wx = cellX(x);
        const wy = cellY(y);
        if (z !== prevZ) {
          const xy = y * nx + x;
          subViaXYs.push(xy);
          if (!viaSeen.has(xy)) {
            viaSeen.add(xy);
            allVias.push({
              center: [roundMm(wx), roundMm(wy)],
              drill: viaDrillMm,
              annularRing: viaAnnularRingMm,
              layers: [layers[prevZ]!, layers[z]!],
              net: plan.netName,
            });
          }
          prevZ = z;
        }
        waypoints.push({ x: wx, y: wy, layer: layers[z]! });
      }
      const lastCell = revCells[revCells.length - 1]!;
      const lastZ = Math.floor(lastCell / planeSize);
      waypoints.push({ x: goalPad.center[0], y: goalPad.center[1], layer: layers[lastZ]! });

      const subSegs = buildCollinearCleanedSegments(waypoints, trackWidthMm, plan.netName);
      allSegments.push(...subSegs);
      st.centerCells.push(...revCells);
      st.viaXYs.push(...subViaXYs);
      markLocalNetCells(revCells, subViaXYs);
      routedSubnets++;
    }

    st.segments = allSegments;
    st.vias = allVias;
    st.routedSubnets = routedSubnets;
    st.fullyRouted = routedSubnets === plan.subnets.length;
    commitNetOccupancy(netIdx);
    return st.fullyRouted;
  };

  // 6. PathFinder negotiated-congestion rip-up & reroute loop
  const findCongestedNets = (): { congestedNets: Set<number>; overuseCount: number } => {
    const congested = new Set<number>();
    let overuse = 0;
    for (const plan of orderedPlans) {
      const st = netStates[plan.netIdx]!;
      if (!st.fullyRouted) {
        congested.add(plan.netIdx);
      }
      let netOverused = false;
      for (const c of st.centerCells) {
        const occ = traceHaloOcc[c]!;
        if (occ > 1) {
          overuse += occ - 1;
          netOverused = true;
        }
      }
      for (const xy of st.viaXYs) {
        const vtOcc = viaTrackHaloOcc[xy]!;
        const vvOcc = viaViaHaloOcc[xy]!;
        if (vtOcc > 1 || vvOcc > 1) {
          overuse += Math.max(0, vtOcc - 1) + Math.max(0, vvOcc - 1);
          netOverused = true;
        }
      }
      if (netOverused) congested.add(plan.netIdx);
    }
    return { congestedNets: congested, overuseCount: overuse };
  };

  let iterations = 0;
  let ripupCount = 0;
  let converged = orderedPlans.length === 0;
  const hFactor = 0.5;

  if (orderedPlans.length > 0) {
    // Iteration 0: initial global route allowing negotiated sharing
    iterations = 1;
    for (const plan of orderedPlans) {
      routeNet(plan, 0.5, true);
    }

    let status = findCongestedNets();
    if (status.congestedNets.size === 0 && status.overuseCount === 0) {
      converged = true;
    } else {
      for (let iter = 1; iter < maxIterations; iter++) {
        iterations = iter + 1;

        // Accumulate history cost on overused cells
        for (let c = 0; c < totalCells; c++) {
          const occ = traceHaloOcc[c]!;
          if (occ > 1) {
            traceHistory[c] = traceHistory[c]! + hFactor * (occ - 1);
          }
        }
        for (let xy = 0; xy < planeSize; xy++) {
          const vt = viaTrackHaloOcc[xy]!;
          const vv = viaViaHaloOcc[xy]!;
          if (vt > 1 || vv > 1) {
            viaHistory[xy] = viaHistory[xy]! + hFactor * (Math.max(0, vt - 1) + Math.max(0, vv - 1));
          }
        }

        const pFactor = 0.5 * Math.pow(1.45, iter);
        const toReroute = orderedPlans.filter((p) => status.congestedNets.has(p.netIdx));
        if (iter % 2 === 1) {
          toReroute.reverse();
        }

        for (const plan of toReroute) {
          ripUpNet(plan.netIdx);
          ripupCount++;
        }
        for (const plan of toReroute) {
          routeNet(plan, pFactor, true);
        }

        status = findCongestedNets();
        if (status.congestedNets.size === 0 && status.overuseCount === 0) {
          converged = true;
          break;
        }
      }

      // Final strict non-overlapping pass on any remaining congested nets so we never emit shorts
      if (!converged) {
        const finalCongested = orderedPlans.filter((p) => status.congestedNets.has(p.netIdx));
        for (const plan of finalCongested) {
          ripUpNet(plan.netIdx);
          ripupCount++;
        }
        for (const plan of finalCongested) {
          routeNet(plan, 10.0, false);
        }
        const finalStatus = findCongestedNets();
        converged = finalStatus.congestedNets.size === 0 && finalStatus.overuseCount === 0;
      }
    }
  }

  // 7. Assemble traces & vias
  const finalTraces: TraceSegment[] = [...preservedTraces];
  const finalVias: ViaDefinition[] = [...preservedVias];
  for (const plan of netPlans) {
    const st = netStates[plan.netIdx]!;
    finalTraces.push(...st.segments);
    finalVias.push(...st.vias);
  }

  const computeNetLengths = (traces: readonly TraceSegment[]): Map<string, number> => {
    const lengths = new Map<string, number>();
    for (const t of traces) {
      if (!t.net) continue;
      const len = Math.hypot(t.end[0] - t.start[0], t.end[1] - t.start[1]);
      lengths.set(t.net, (lengths.get(t.net) ?? 0) + len);
    }
    return lengths;
  };

  // 8. Optional differential-pair & length-matching meander pass
  if (options?.diffPairs && options.diffPairs.length > 0) {
    const maxDelta = options.maxLengthMatchDeltaMm ?? 0.5;
    for (const dp of options.diffPairs) {
      const lengths = computeNetLengths(finalTraces);
      const lenP = lengths.get(dp.posNet);
      const lenN = lengths.get(dp.negNet);
      if (lenP === undefined || lenN === undefined) continue;
      const targetLen = Math.max(lenP, lenN);
      const effClr = Math.max(
        clearanceMm,
        diffPairEdgeClearance.get(dp.posNet) ?? clearanceMm,
        diffPairEdgeClearance.get(dp.negNet) ?? clearanceMm,
      );
      if (lenP < targetLen - maxDelta) {
        insertMeanderLength(
          dp.posNet,
          targetLen,
          lenP,
          finalTraces,
          finalVias,
          layout.pads,
          outlineVerts,
          outlineHoles,
          keepouts,
          effClr,
        );
      } else if (lenN < targetLen - maxDelta) {
        insertMeanderLength(
          dp.negNet,
          targetLen,
          lenN,
          finalTraces,
          finalVias,
          layout.pads,
          outlineVerts,
          outlineHoles,
          keepouts,
          effClr,
        );
      }
    }
  } else if (options?.maxLengthMatchDeltaMm !== undefined && targetNetNames.length >= 2) {
    const maxDelta = options.maxLengthMatchDeltaMm;
    const lengths = computeNetLengths(finalTraces);
    let maxLen = 0;
    for (const name of targetNetNames) {
      const l = lengths.get(name) ?? 0;
      if (l > maxLen) maxLen = l;
    }
    for (const name of targetNetNames) {
      const l = lengths.get(name) ?? 0;
      if (l > 0 && l < maxLen - maxDelta) {
        insertMeanderLength(
          name,
          maxLen,
          l,
          finalTraces,
          finalVias,
          layout.pads,
          outlineVerts,
          outlineHoles,
          keepouts,
          clearanceMm,
        );
      }
    }
  }

  // 9. Build report
  const finalLengths = computeNetLengths(finalTraces);
  const segCountByNet = new Map<string, number>();
  const viaCountByNet = new Map<string, number>();
  for (const t of finalTraces) {
    if (t.net) segCountByNet.set(t.net, (segCountByNet.get(t.net) ?? 0) + 1);
  }
  for (const v of finalVias) {
    if (v.net) viaCountByNet.set(v.net, (viaCountByNet.get(v.net) ?? 0) + 1);
  }

  const routedNets: string[] = [];
  const unroutedNets: string[] = [];
  let unroutedConnections = 0;
  const netLengthsMm: Record<string, number> = {};
  const netStats: Record<string, AutorouteNetStats> = {};

  for (const plan of netPlans) {
    const st = netStates[plan.netIdx]!;
    const len = roundMm(finalLengths.get(plan.netName) ?? 0);
    const segs = segCountByNet.get(plan.netName) ?? 0;
    const vias = viaCountByNet.get(plan.netName) ?? 0;
    netLengthsMm[plan.netName] = len;

    const routed = st.fullyRouted;
    if (routed) {
      routedNets.push(plan.netName);
    } else {
      unroutedNets.push(plan.netName);
      unroutedConnections += Math.max(0, plan.subnets.length - st.routedSubnets);
    }

    netStats[plan.netName] = {
      net: plan.netName,
      routed,
      pinCount: plan.pads.length,
      subnetCount: plan.subnets.length,
      routedSubnets: st.routedSubnets,
      segments: segs,
      vias,
      lengthMm: len,
    };
  }

  // Include lengths of any preserved-only nets not in netPlans
  for (const [netName, len] of finalLengths) {
    if (!(netName in netLengthsMm)) {
      netLengthsMm[netName] = roundMm(len);
    }
  }

  const routedLayout: PCBLayout = {
    ...layout,
    traces: finalTraces,
    vias: finalVias,
  };

  return {
    layout: routedLayout,
    report: {
      routedNets,
      unroutedNets,
      totalSegments: finalTraces.length,
      totalVias: finalVias.length,
      iterations,
      ripupCount,
      converged,
      unroutedConnections,
      netLengthsMm,
      netStats,
    },
  };
}

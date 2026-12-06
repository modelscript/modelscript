// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/eda — Constraint-Aware PCB Auto-Placer Engine.
 *
 * Implements a deterministic, constraint-aware PCB component placement engine:
 *   1. Component courtyard inference (`BomEntry.bodySizeMm`, existing pad bbox,
 *      `DEFAULT_PACKAGE_DIMENSIONS` lookup, or 4x4 mm fallback)
 *   2. Connector edge-anchoring (explicit `edgeAnchors` or auto-detected connectors)
 *      and locked component preservation
 *   3. Connectivity-weighted barycenter initialization projected into polygon board
 *      outlines (respecting `edgeMarginMm`, cutout holes, and `noComponents` keepouts)
 *   4. Greedy grid-snapped overlap & keepout legalization
 *   5. Deterministic Simulated Annealing (Mulberry32 PRNG) over translation,
 *      compatible pairwise swap, and 90-degree rotation moves minimizing HPWL,
 *      decoupling-capacitor-to-IC distance, overlaps, out-of-bounds, and keepout penalties
 */

import type { BoardOutline, BomEntry, KeepoutRegion, PCBLayout, PadDefinition } from "../gerber.js";
import type { NetlistComponent, NetlistGraph } from "../netlist.js";
import { DEFAULT_PACKAGE_DIMENSIONS } from "../pcba-3d.js";

// ── Public Types ──

export type AutoplaceEdge = "north" | "south" | "east" | "west";

export interface AutoplaceInput {
  netlist: NetlistGraph;
  outline: BoardOutline;
  bom?: Record<string, BomEntry>;
  existingPads?: PadDefinition[];
  keepouts?: KeepoutRegion[];
}

export interface AutoplaceOptions {
  /** Placement grid snap step in mm (default 0.5). */
  gridMm?: number;
  /** Minimum courtyard-to-courtyard clearance between components in mm (default 1.0). */
  componentClearanceMm?: number;
  /** Minimum clearance from component courtyard to board outline/holes in mm (default 2.0). */
  edgeMarginMm?: number;
  /** Explicit component-to-board-edge anchor constraints. */
  edgeAnchors?: Record<string, AutoplaceEdge>;
  /** Reference designators whose positions and angles must remain fixed. */
  lockedComponents?: string[];
  /** Maximum Simulated Annealing outer iterations (default 400). */
  maxIterations?: number;
  /** Deterministic PRNG seed (default 42). */
  seed?: number;
  /** Penalty weight pulling 2-pin decoupling capacitors toward connected ICs (default 3.0). */
  decouplingProximityWeight?: number;
  /** Whether to preserve existing traces/vias/arcs in output layout (default false). */
  preserveTraces?: boolean;
}

export interface AutoplaceComponentResult {
  name: string;
  x: number;
  y: number;
  angle: number;
  widthMm: number;
  heightMm: number;
  edgeAnchored?: AutoplaceEdge | null;
  locked: boolean;
}

export interface AutoplaceResult {
  layout: PCBLayout;
  initialHpwlMm: number;
  finalHpwlMm: number;
  hpwlReductionPct: number;
  overlapCount: number;
  outOfBoundsCount: number;
  keepoutViolations: number;
  iterations: number;
  placements: AutoplaceComponentResult[];
}

// ── Internal Data Structures ──

interface LocalPadTemplate {
  lx: number;
  ly: number;
  localRot: number;
  basePad: PadDefinition;
  net: string;
}

interface ComponentMeta {
  index: number;
  name: string;
  component: NetlistComponent;
  footprint: string | null;
  layer: string;
  side: "top" | "bottom";
  hasThruHole: boolean;
  widthMm: number;
  heightMm: number;
  locked: boolean;
  edgeAnchor: AutoplaceEdge | null;
  hasInitialPlacement: boolean;
  initX: number;
  initY: number;
  initAngle: number;
  localPads: LocalPadTemplate[];
  nets: string[];
  isDecouplingCap: boolean;
  isIc: boolean;
  decouplingTargets: number[];
}

interface PlacementPose {
  x: number;
  y: number;
  angle: number;
}

interface PreparedKeepout {
  layer: string;
  side: "top" | "bottom" | "all";
  vertices: [number, number][];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface OutlineInfo {
  vertices: [number, number][];
  holes: [number, number][][];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cx: number;
  cy: number;
  isAxisAlignedRect: boolean;
}

interface NetLink {
  id: string;
  endpoints: Array<{ compIdx: number; padIdx: number }>;
}

interface EvalMetrics {
  hpwl: number;
  decouplingDist: number;
  edgePenalty: number;
  overlapCount: number;
  overlapSeverity: number;
  outOfBoundsCount: number;
  oobSeverity: number;
  keepoutViolations: number;
  keepoutSeverity: number;
  totalCost: number;
  feasible: boolean;
}

// ── Constants & Deterministic PRNG ──

const DEFAULT_GRID_MM = 0.5;
const DEFAULT_COMPONENT_CLEARANCE_MM = 1.0;
const DEFAULT_EDGE_MARGIN_MM = 2.0;
const DEFAULT_MAX_ITERATIONS = 400;
const DEFAULT_SEED = 42;
const DEFAULT_DECOUPLING_WEIGHT = 3.0;
const DEFAULT_COURTYARD_MM = 4.0;

const WEIGHT_OVERLAP = 600;
const WEIGHT_OOB = 1200;
const WEIGHT_KEEPOUT = 900;
const WEIGHT_EDGE_DRIFT = 400;

const PACKAGE_LOOKUP_ENTRIES: Array<{ normKey: string; width: number; length: number }> = Object.entries(
  DEFAULT_PACKAGE_DIMENSIONS,
)
  .map(([key, dim]) => ({
    normKey: key.toUpperCase().replace(/[_\s]+/g, "-"),
    width: dim.width,
    length: dim.length,
  }))
  .sort((a, b) => b.normKey.length - a.normKey.length);

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundCoord(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function normalizeDeg(deg: number): number {
  const m = ((deg % 360) + 360) % 360;
  return Math.abs(m - 360) < 1e-6 || Math.abs(m) < 1e-6 ? 0 : roundCoord(m);
}

function snapNearest(v: number, grid: number): number {
  if (grid <= 0) return roundCoord(v);
  return roundCoord(Math.round(v / grid) * grid);
}

function snapUp(v: number, grid: number): number {
  if (grid <= 0) return roundCoord(v);
  return roundCoord(Math.ceil((v - 1e-9) / grid) * grid);
}

function snapDown(v: number, grid: number): number {
  if (grid <= 0) return roundCoord(v);
  return roundCoord(Math.floor((v + 1e-9) / grid) * grid);
}

function normalizeSide(layer: string): "top" | "bottom" {
  const l = layer.trim().toLowerCase();
  if (l === "bottomcopper" || l === "b.cu" || l === "bottom") return "bottom";
  return "top";
}

function effectiveHalfExtents(w: number, h: number, angleDeg: number): { hw: number; hh: number } {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  return {
    hw: 0.5 * (w * c + h * s),
    hh: 0.5 * (w * s + h * c),
  };
}

function localToBoard(cx: number, cy: number, angleDeg: number, lx: number, ly: number): [number, number] {
  const rad = (-angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [roundCoord(cx + lx * cos - ly * sin), roundCoord(cy + lx * sin + ly * cos)];
}

function boardToLocal(cx: number, cy: number, angleDeg: number, wx: number, wy: number): [number, number] {
  const dx = wx - cx;
  const dy = wy - cy;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [dx * cos - dy * sin, dx * sin + dy * cos];
}

// ── Polygon Geometry Helpers ──

function computeBbox(vertices: readonly [number, number][]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of vertices) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

function isPointOnSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number, eps = 1e-6): boolean {
  const cross = (px - ax) * (by - ay) - (py - ay) * (bx - ax);
  if (Math.abs(cross) > eps * Math.max(1, Math.hypot(bx - ax, by - ay))) return false;
  const dot = (px - ax) * (bx - ax) + (py - ay) * (by - ay);
  if (dot < -eps) return false;
  const lenSq = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
  return dot <= lenSq + eps;
}

function pointInPolygon(px: number, py: number, poly: readonly [number, number][]): boolean {
  const n = poly.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (isPointOnSegment(px, py, xi, yi, xj, yj)) return true;
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointToSegmentDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function minDistToPolygonEdges(px: number, py: number, poly: readonly [number, number][]): number {
  const n = poly.length;
  if (n < 2) return Infinity;
  let minD = Infinity;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]!;
    const [bx, by] = poly[(i + 1) % n]!;
    const d = pointToSegmentDist(px, py, ax, ay, bx, by);
    if (d < minD) minD = d;
  }
  return minD;
}

function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const ccw = (p1x: number, p1y: number, p2x: number, p2y: number, p3x: number, p3y: number) =>
    (p3y - p1y) * (p2x - p1x) - (p2y - p1y) * (p3x - p1x);

  const d1 = ccw(cx, cy, dx, dy, ax, ay);
  const d2 = ccw(cx, cy, dx, dy, bx, by);
  const d3 = ccw(ax, ay, bx, by, cx, cy);
  const d4 = ccw(ax, ay, bx, by, dx, dy);

  if (
    ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) &&
    ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))
  ) {
    return true;
  }
  if (Math.abs(d1) <= 1e-9 && isPointOnSegment(ax, ay, cx, cy, dx, dy)) return true;
  if (Math.abs(d2) <= 1e-9 && isPointOnSegment(bx, by, cx, cy, dx, dy)) return true;
  if (Math.abs(d3) <= 1e-9 && isPointOnSegment(cx, cy, ax, ay, bx, by)) return true;
  if (Math.abs(d4) <= 1e-9 && isPointOnSegment(dx, dy, ax, ay, bx, by)) return true;
  return false;
}

function aabbIntersectsPolygon(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  poly: readonly [number, number][],
  polyBbox: { minX: number; minY: number; maxX: number; maxY: number },
): boolean {
  if (
    maxX <= polyBbox.minX + 1e-6 ||
    minX >= polyBbox.maxX - 1e-6 ||
    maxY <= polyBbox.minY + 1e-6 ||
    minY >= polyBbox.maxY - 1e-6
  ) {
    return false;
  }

  // Sample corners, edge midpoints, and center of AABB inside polygon
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const samples: [number, number][] = [
    [cx, cy],
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
    [cx, minY],
    [maxX, cy],
    [cx, maxY],
    [minX, cy],
  ];
  for (const [sx, sy] of samples) {
    if (pointInPolygon(sx, sy, poly)) {
      // Avoid false positive when touching only at boundary
      if (minDistToPolygonEdges(sx, sy, poly) > 1e-5) return true;
    }
  }

  // Check if any polygon vertex lies strictly inside AABB
  for (const [vx, vy] of poly) {
    if (vx > minX + 1e-6 && vx < maxX - 1e-6 && vy > minY + 1e-6 && vy < maxY - 1e-6) {
      return true;
    }
  }

  // Check if any polygon edge crosses AABB edges (strict interior crossing)
  const rectEdges: Array<[number, number, number, number]> = [
    [minX, minY, maxX, minY],
    [maxX, minY, maxX, maxY],
    [maxX, maxY, minX, maxY],
    [minX, maxY, minX, minY],
  ];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]!;
    const [bx, by] = poly[(i + 1) % n]!;
    // Midpoint of segment inside AABB handles collinear/interior cuts
    const mx = (ax + bx) * 0.5;
    const my = (ay + by) * 0.5;
    if (mx > minX + 1e-6 && mx < maxX - 1e-6 && my > minY + 1e-6 && my < maxY - 1e-6) return true;
    for (const [rx1, ry1, rx2, ry2] of rectEdges) {
      if (segmentsIntersect(ax, ay, bx, by, rx1, ry1, rx2, ry2)) {
        // Verify not just grazing corner
        return true;
      }
    }
  }

  return false;
}

function buildOutlineInfo(outline: BoardOutline): OutlineInfo {
  const vertices =
    outline.vertices.length >= 3
      ? outline.vertices
      : ([
          [0, 0],
          [100, 0],
          [100, 80],
          [0, 80],
        ] as [number, number][]);
  const holes = (outline.holes ?? []).filter((h) => h.length >= 3);
  const { minX, minY, maxX, maxY } = computeBbox(vertices);
  let isAxisAlignedRect = vertices.length === 4 && holes.length === 0;
  if (isAxisAlignedRect) {
    for (const [vx, vy] of vertices) {
      const onX = Math.abs(vx - minX) < 1e-6 || Math.abs(vx - maxX) < 1e-6;
      const onY = Math.abs(vy - minY) < 1e-6 || Math.abs(vy - maxY) < 1e-6;
      if (!onX || !onY) {
        isAxisAlignedRect = false;
        break;
      }
    }
  }
  return {
    vertices,
    holes,
    minX,
    minY,
    maxX,
    maxY,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
    isAxisAlignedRect,
  };
}

function computeOobSeverity(
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  outline: OutlineInfo,
  edgeMarginMm: number,
): number {
  const left = cx - hw;
  const right = cx + hw;
  const bottom = cy - hh;
  const top = cy + hh;

  const boxPen =
    Math.max(0, outline.minX + edgeMarginMm - left) +
    Math.max(0, right - (outline.maxX - edgeMarginMm)) +
    Math.max(0, outline.minY + edgeMarginMm - bottom) +
    Math.max(0, top - (outline.maxY - edgeMarginMm));

  if (outline.isAxisAlignedRect) {
    return boxPen > 1e-6 ? boxPen : 0;
  }

  let polyPen = boxPen;
  const pts: [number, number][] = [
    [cx, cy],
    [left, bottom],
    [right, bottom],
    [right, top],
    [left, top],
    [cx, bottom],
    [right, cy],
    [cx, top],
    [left, cy],
  ];

  for (const [px, py] of pts) {
    const inside = pointInPolygon(px, py, outline.vertices);
    const dist = minDistToPolygonEdges(px, py, outline.vertices);
    if (!inside) {
      polyPen += edgeMarginMm + dist;
    } else if (dist < edgeMarginMm - 1e-6) {
      polyPen += edgeMarginMm - dist;
    }

    for (const hole of outline.holes) {
      const inHole = pointInPolygon(px, py, hole);
      const hDist = minDistToPolygonEdges(px, py, hole);
      if (inHole) {
        polyPen += edgeMarginMm + hDist;
      } else if (hDist < edgeMarginMm - 1e-6) {
        polyPen += edgeMarginMm - hDist;
      }
    }
  }

  return polyPen > 1e-6 ? polyPen : 0;
}

function prepareKeepouts(keepouts: readonly KeepoutRegion[] | undefined): PreparedKeepout[] {
  if (!keepouts || keepouts.length === 0) return [];
  const result: PreparedKeepout[] = [];
  for (const k of keepouts) {
    if (k.vertices.length < 3) continue;
    if (k.noComponents === false) continue;
    if (k.noComponents === undefined && (k.noTracks || k.noVias || k.noCopperPour)) continue;
    const normL = k.layer.trim().toLowerCase();
    const side: "top" | "bottom" | "all" =
      normL === "" || normL === "all" || normL === "*.cu" ? "all" : normalizeSide(k.layer);
    const bbox = computeBbox(k.vertices);
    result.push({
      layer: k.layer,
      side,
      vertices: k.vertices,
      ...bbox,
    });
  }
  return result;
}

function computeKeepoutSeverity(
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  compSide: "top" | "bottom",
  keepouts: readonly PreparedKeepout[],
): { count: number; severity: number } {
  if (keepouts.length === 0) return { count: 0, severity: 0 };
  const minX = cx - hw;
  const maxX = cx + hw;
  const minY = cy - hh;
  const maxY = cy + hh;
  let count = 0;
  let severity = 0;

  for (const k of keepouts) {
    if (k.side !== "all" && k.side !== compSide) continue;
    if (aabbIntersectsPolygon(minX, minY, maxX, maxY, k.vertices, k)) {
      count++;
      const ovX = Math.min(maxX, k.maxX) - Math.max(minX, k.minX);
      const ovY = Math.min(maxY, k.maxY) - Math.max(minY, k.minY);
      const pen = Math.max(0.5, Math.min(Math.max(0, ovX), Math.max(0, ovY)));
      severity += 1 + pen;
    }
  }

  return { count, severity };
}

// ── Courtyard & Pad Inference ──

function lookupPackageDimensions(footprint: string | null | undefined): [number, number] | null {
  if (!footprint) return null;
  const normFp = footprint.toUpperCase().replace(/[_\s]+/g, "-");
  for (const entry of PACKAGE_LOOKUP_ENTRIES) {
    if (normFp === entry.normKey) {
      return [entry.width, entry.length];
    }
  }
  for (const entry of PACKAGE_LOOKUP_ENTRIES) {
    const idx = normFp.indexOf(entry.normKey);
    if (idx < 0) continue;
    const beforeOk = idx === 0 || !/[A-Z0-9]/.test(normFp[idx - 1]!);
    const afterIdx = idx + entry.normKey.length;
    const afterOk = afterIdx >= normFp.length || !/[A-Z0-9]/.test(normFp[afterIdx]!);
    if (beforeOk && afterOk) {
      return [entry.width, entry.length];
    }
  }
  for (const entry of PACKAGE_LOOKUP_ENTRIES) {
    if (normFp.includes(entry.normKey)) {
      return [entry.width, entry.length];
    }
  }
  return null;
}

function synthesizeLocalPads(
  comp: NetlistComponent,
  widthMm: number,
  heightMm: number,
  layer: string,
  pinToNet: ReadonlyMap<string, string>,
): LocalPadTemplate[] {
  const pins = comp.pins;
  if (pins.length === 0) return [];

  const result: LocalPadTemplate[] = [];
  const makePad = (pin: string, lx: number, ly: number, pw: number, ph: number): LocalPadTemplate => {
    const net = pinToNet.get(`${comp.name}.${pin}`) ?? "";
    const basePad: PadDefinition = {
      center: [lx, ly],
      shape: "roundrect",
      width: roundCoord(pw),
      height: roundCoord(ph),
      drill: 0,
      layer,
      net,
      component: comp.name,
    };
    return { lx: roundCoord(lx), ly: roundCoord(ly), localRot: 0, basePad, net };
  };

  if (pins.length === 1) {
    const pw = Math.min(1.2, widthMm * 0.6);
    const ph = Math.min(1.2, heightMm * 0.6);
    result.push(makePad(pins[0]!, 0, 0, pw, ph));
    return result;
  }

  if (pins.length === 2) {
    const span = Math.max(0.6, widthMm * 0.65);
    const pw = Math.min(1.0, Math.max(0.3, span * 0.45));
    const ph = Math.min(1.2, Math.max(0.4, heightMm * 0.7));
    result.push(makePad(pins[0]!, -span * 0.5, 0, pw, ph));
    result.push(makePad(pins[1]!, span * 0.5, 0, pw, ph));
    return result;
  }

  if (pins.length <= 4) {
    const cols = 2;
    const rows = Math.ceil(pins.length / 2);
    const dx = Math.max(0.6, (widthMm * 0.6) / Math.max(1, cols - 1));
    const dy = Math.max(0.6, (heightMm * 0.6) / Math.max(1, rows - 1));
    const pw = Math.min(0.9, dx * 0.5);
    const ph = Math.min(0.9, dy * 0.5);
    for (let i = 0; i < pins.length; i++) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      const lx = (c - (cols - 1) * 0.5) * dx;
      const ly = (r - (rows - 1) * 0.5) * dy;
      result.push(makePad(pins[i]!, lx, ly, pw, ph));
    }
    return result;
  }

  // Dual-row or quad perimeter IC arrangement inside courtyard
  if (pins.length >= 16 && Math.abs(widthMm - heightMm) <= Math.max(widthMm, heightMm) * 0.25) {
    const perSide = Math.ceil(pins.length / 4);
    const spanX = Math.max(2.0, widthMm * 0.75);
    const spanY = Math.max(2.0, heightMm * 0.75);
    const pitchX = spanX / Math.max(1, perSide);
    const pitchY = spanY / Math.max(1, perSide);
    const padS = Math.min(0.7, Math.min(pitchX, pitchY) * 0.55);
    for (let i = 0; i < pins.length; i++) {
      const side = Math.floor(i / perSide);
      const idx = i % perSide;
      const frac = perSide <= 1 ? 0 : idx / (perSide - 1) - 0.5;
      let lx = 0;
      let ly = 0;
      if (side === 0) {
        lx = -widthMm * 0.42;
        ly = frac * spanY;
      } else if (side === 1) {
        lx = frac * spanX;
        ly = heightMm * 0.42;
      } else if (side === 2) {
        lx = widthMm * 0.42;
        ly = -frac * spanY;
      } else {
        lx = -frac * spanX;
        ly = -heightMm * 0.42;
      }
      result.push(makePad(pins[i]!, lx, ly, padS, padS));
    }
    return result;
  }

  const perSide = Math.ceil(pins.length / 2);
  const spanX = Math.max(1.5, widthMm * 0.75);
  const pitch = spanX / Math.max(1, perSide - 1);
  const pw = Math.min(0.65, pitch * 0.55);
  const ph = Math.min(1.4, heightMm * 0.3);
  const rowY = Math.max(0.8, heightMm * 0.38);
  for (let i = 0; i < pins.length; i++) {
    const bottom = i < perSide;
    const col = bottom ? i : pins.length - 1 - i;
    const lx = (col - (perSide - 1) * 0.5) * pitch;
    const ly = bottom ? -rowY : rowY;
    result.push(makePad(pins[i]!, lx, ly, pw, ph));
  }
  return result;
}

// ── Heuristic Classifiers ──

function isConnectorComponent(name: string, footprint: string | null): boolean {
  if (/^J\d+/i.test(name)) return true;
  if (footprint && /usb|sma|rj45|pinheader|barrel|jack/i.test(footprint)) return true;
  return false;
}

function isPowerOrGroundNet(netId: string): boolean {
  const n = netId.trim();
  if (!n) return false;
  if (
    /^(gnd|vss|agnd|dgnd|pgnd|vcc|vdd|vbat|vin|vout|avdd|dvdd|vref|pwr|power|\+?\d+(?:[._]\d+)?v\d*|\d+v\d+)$/i.test(n)
  ) {
    return true;
  }
  return /(^|[_-])(gnd|vcc|vdd|vss|3v3|5v|1v8|12v)($|[_-])/i.test(n);
}

function isGroundNet(netId: string): boolean {
  return /(^|[_-])(gnd|vss|agnd|dgnd|pgnd)($|[_-])/i.test(netId.trim());
}

function isDecouplingCapacitorCandidate(
  comp: NetlistComponent,
  padCount: number,
  footprint: string | null,
  bom?: BomEntry,
): boolean {
  const pinCount = padCount > 0 ? padCount : comp.pins.length;
  if (pinCount !== 2) return false;
  if (/^C\d+/i.test(comp.name)) return true;
  const fp = (footprint ?? "").toLowerCase();
  const val = (bom?.value ?? "").toLowerCase();
  return fp.includes("c_") || fp.includes("cap") || /\b\d+(?:\.\d+)?\s*[unp]f\b/.test(val);
}

function isIcCandidate(comp: NetlistComponent, padCount: number): boolean {
  if (/^(U|IC)\d+/i.test(comp.name)) return true;
  return Math.max(comp.pins.length, padCount) >= 6;
}

function nearestEdgeForPoint(x: number, y: number, outline: OutlineInfo): AutoplaceEdge {
  const dWest = Math.abs(x - outline.minX);
  const dEast = Math.abs(outline.maxX - x);
  const dSouth = Math.abs(y - outline.minY);
  const dNorth = Math.abs(outline.maxY - y);
  let best: AutoplaceEdge = "west";
  let bestD = dWest;
  if (dSouth < bestD) {
    bestD = dSouth;
    best = "south";
  }
  if (dEast < bestD) {
    bestD = dEast;
    best = "east";
  }
  if (dNorth < bestD) {
    best = "north";
  }
  return best;
}

function snapPoseToEdge(
  x: number,
  y: number,
  angle: number,
  w: number,
  h: number,
  edge: AutoplaceEdge,
  outline: OutlineInfo,
  edgeMarginMm: number,
  gridMm: number,
): PlacementPose {
  const { hw, hh } = effectiveHalfExtents(w, h, angle);
  const xMin = snapUp(outline.minX + edgeMarginMm + hw, gridMm);
  const xMax = snapDown(outline.maxX - edgeMarginMm - hw, gridMm);
  const yMin = snapUp(outline.minY + edgeMarginMm + hh, gridMm);
  const yMax = snapDown(outline.maxY - edgeMarginMm - hh, gridMm);

  const clampX = (vx: number) =>
    xMin <= xMax ? Math.min(xMax, Math.max(xMin, snapNearest(vx, gridMm))) : snapNearest(outline.cx, gridMm);
  const clampY = (vy: number) =>
    yMin <= yMax ? Math.min(yMax, Math.max(yMin, snapNearest(vy, gridMm))) : snapNearest(outline.cy, gridMm);

  switch (edge) {
    case "west":
      return { x: xMin <= xMax ? xMin : snapNearest(outline.cx, gridMm), y: clampY(y), angle };
    case "east":
      return { x: xMin <= xMax ? xMax : snapNearest(outline.cx, gridMm), y: clampY(y), angle };
    case "south":
      return { x: clampX(x), y: yMin <= yMax ? yMin : snapNearest(outline.cy, gridMm), angle };
    case "north":
      return { x: clampX(x), y: yMin <= yMax ? yMax : snapNearest(outline.cy, gridMm), angle };
  }
}

function clampPoseToOutlineBbox(
  x: number,
  y: number,
  angle: number,
  w: number,
  h: number,
  outline: OutlineInfo,
  edgeMarginMm: number,
  gridMm: number,
): PlacementPose {
  const { hw, hh } = effectiveHalfExtents(w, h, angle);
  const xMin = snapUp(outline.minX + edgeMarginMm + hw, gridMm);
  const xMax = snapDown(outline.maxX - edgeMarginMm - hw, gridMm);
  const yMin = snapUp(outline.minY + edgeMarginMm + hh, gridMm);
  const yMax = snapDown(outline.maxY - edgeMarginMm - hh, gridMm);
  const nx = xMin <= xMax ? Math.min(xMax, Math.max(xMin, snapNearest(x, gridMm))) : snapNearest(outline.cx, gridMm);
  const ny = yMin <= yMax ? Math.min(yMax, Math.max(yMin, snapNearest(y, gridMm))) : snapNearest(outline.cy, gridMm);
  return { x: nx, y: ny, angle };
}

// ── Main Auto-Placer Implementation ──

/**
 * Deterministically places components of a `NetlistGraph` within a `BoardOutline`
 * subject to courtyard clearances, edge margins, edge-connector anchors, locked
 * components, keepout regions, and decoupling capacitor proximity constraints.
 */
export function autoplacePcbLayout(input: AutoplaceInput, options?: AutoplaceOptions): AutoplaceResult {
  const gridMm = Math.max(0.05, options?.gridMm ?? DEFAULT_GRID_MM);
  const componentClearanceMm = Math.max(0, options?.componentClearanceMm ?? DEFAULT_COMPONENT_CLEARANCE_MM);
  const edgeMarginMm = Math.max(0, options?.edgeMarginMm ?? DEFAULT_EDGE_MARGIN_MM);
  const maxIterations = Math.max(0, Math.round(options?.maxIterations ?? DEFAULT_MAX_ITERATIONS));
  const seed = options?.seed ?? DEFAULT_SEED;
  const decouplingWeight = Math.max(0, options?.decouplingProximityWeight ?? DEFAULT_DECOUPLING_WEIGHT);
  const edgeAnchors = options?.edgeAnchors ?? {};
  const lockedSet = new Set(options?.lockedComponents ?? []);

  const outline = buildOutlineInfo(input.outline);
  const keepouts = prepareKeepouts(input.keepouts);
  const rng = createMulberry32(seed);

  // Build pin -> net lookup
  const pinToNet = new Map<string, string>();
  const compNetsMap = new Map<string, Set<string>>();
  for (const net of input.netlist.nets) {
    for (const p of net.pins) {
      pinToNet.set(`${p.component}.${p.localName}`, net.id);
      if (net.id) {
        let s = compNetsMap.get(p.component);
        if (!s) {
          s = new Set<string>();
          compNetsMap.set(p.component, s);
        }
        s.add(net.id);
      }
    }
  }

  // Group existing pads by component name
  const padsByComp = new Map<string, PadDefinition[]>();
  for (const pad of input.existingPads ?? []) {
    let arr = padsByComp.get(pad.component);
    if (!arr) {
      arr = [];
      padsByComp.set(pad.component, arr);
    }
    arr.push(pad);
    if (pad.net) {
      let s = compNetsMap.get(pad.component);
      if (!s) {
        s = new Set<string>();
        compNetsMap.set(pad.component, s);
      }
      s.add(pad.net);
    }
  }

  // Build component metadata
  const metas: ComponentMeta[] = [];
  let autoConnectorIdx = 0;
  const edgeCycle: AutoplaceEdge[] = ["west", "south", "east", "north"];

  for (let i = 0; i < input.netlist.components.length; i++) {
    const comp = input.netlist.components[i]!;
    const compPads = padsByComp.get(comp.name) ?? [];
    const bomEntry = input.bom?.[comp.name];
    const footprint = comp.placement?.footprint ?? bomEntry?.footprint ?? null;
    const layer = comp.placement?.layer ?? compPads[0]?.layer ?? "TopCopper";
    const side = normalizeSide(layer);
    const hasThruHole = compPads.some((p) => p.drill > 0 || p.layers?.some((l) => l.toLowerCase() === "*.cu"));

    const locked = lockedSet.has(comp.name);
    const hasInitialPlacement = comp.placement !== null || compPads.length > 0;

    let initX = outline.cx;
    let initY = outline.cy;
    let initAngle = 0;
    if (comp.placement) {
      initX = comp.placement.x;
      initY = comp.placement.y;
      initAngle = comp.placement.angle;
    } else if (compPads.length > 0) {
      let sx = 0;
      let sy = 0;
      for (const p of compPads) {
        sx += p.center[0];
        sy += p.center[1];
      }
      initX = sx / compPads.length;
      initY = sy / compPads.length;
    }

    // Build local pad templates if existing pads exist
    let localPads: LocalPadTemplate[] = [];
    if (compPads.length > 0) {
      localPads = compPads.map((p) => {
        const [lx, ly] = boardToLocal(initX, initY, initAngle, p.center[0], p.center[1]);
        return {
          lx,
          ly,
          localRot: (p.rotation ?? initAngle) - initAngle,
          basePad: p,
          net: p.net,
        };
      });
    }

    // Infer courtyard dimensions: BomEntry.bodySizeMm -> existingPads bbox -> DEFAULT_PACKAGE_DIMENSIONS -> 4x4
    let widthMm = DEFAULT_COURTYARD_MM;
    let heightMm = DEFAULT_COURTYARD_MM;
    if (bomEntry?.bodySizeMm && bomEntry.bodySizeMm[0] > 0 && bomEntry.bodySizeMm[1] > 0) {
      widthMm = bomEntry.bodySizeMm[0];
      heightMm = bomEntry.bodySizeMm[1];
    } else if (localPads.length > 0) {
      let minLx = Infinity;
      let maxLx = -Infinity;
      let minLy = Infinity;
      let maxLy = -Infinity;
      for (const lp of localPads) {
        const { hw, hh } = effectiveHalfExtents(lp.basePad.width, lp.basePad.height, lp.localRot);
        if (lp.lx - hw < minLx) minLx = lp.lx - hw;
        if (lp.lx + hw > maxLx) maxLx = lp.lx + hw;
        if (lp.ly - hh < minLy) minLy = lp.ly - hh;
        if (lp.ly + hh > maxLy) maxLy = lp.ly + hh;
      }
      widthMm = Math.max(0.5, roundCoord(maxLx - minLx));
      heightMm = Math.max(0.5, roundCoord(maxLy - minLy));
    } else {
      const pkgDim = lookupPackageDimensions(footprint);
      if (pkgDim) {
        widthMm = pkgDim[0];
        heightMm = pkgDim[1];
      }
    }

    // Synthesize default pads if none existed for this component
    if (localPads.length === 0) {
      localPads = synthesizeLocalPads(comp, widthMm, heightMm, layer, pinToNet);
    }

    // Edge anchor resolution
    let edgeAnchor: AutoplaceEdge | null = null;
    if (!locked) {
      const explicitEdge = edgeAnchors[comp.name];
      if (explicitEdge) {
        edgeAnchor = explicitEdge;
      } else if (isConnectorComponent(comp.name, footprint)) {
        if (comp.placement) {
          edgeAnchor = nearestEdgeForPoint(initX, initY, outline);
        } else {
          edgeAnchor = edgeCycle[autoConnectorIdx % edgeCycle.length]!;
          autoConnectorIdx++;
        }
      }
    }

    const nets = [...(compNetsMap.get(comp.name) ?? [])];
    const isDecap = isDecouplingCapacitorCandidate(comp, compPads.length, footprint, bomEntry);
    const isIc = isIcCandidate(comp, compPads.length);

    metas.push({
      index: i,
      name: comp.name,
      component: comp,
      footprint,
      layer,
      side,
      hasThruHole,
      widthMm,
      heightMm,
      locked,
      edgeAnchor,
      hasInitialPlacement,
      initX,
      initY,
      initAngle,
      localPads,
      nets,
      isDecouplingCap: isDecap,
      isIc,
      decouplingTargets: [],
    });
  }

  // Link decoupling capacitors to target ICs
  const compIndexByName = new Map<string, number>();
  for (const m of metas) compIndexByName.set(m.name, m.index);

  for (const cap of metas) {
    if (!cap.isDecouplingCap || cap.nets.length === 0) continue;
    const hasPowerNet = cap.nets.some(isPowerOrGroundNet);
    const scoredIcs: Array<{ idx: number; score: number }> = [];
    for (const ic of metas) {
      if (!ic.isIc || ic.index === cap.index) continue;
      let sharedCount = 0;
      let sharedNonGround = 0;
      for (const n of cap.nets) {
        if (ic.nets.includes(n)) {
          sharedCount++;
          if (!isGroundNet(n)) sharedNonGround++;
        }
      }
      if (sharedCount === 0) continue;
      // Pull toward ICs sharing power+gnd or signal/non-ground power rail
      if (sharedCount >= 2 || sharedNonGround > 0 || !hasPowerNet) {
        scoredIcs.push({ idx: ic.index, score: sharedNonGround * 3 + sharedCount });
      }
    }
    if (scoredIcs.length > 0) {
      scoredIcs.sort((a, b) => b.score - a.score || a.idx - b.idx);
      const topScore = scoredIcs[0]!.score;
      cap.decouplingTargets = scoredIcs.filter((s) => s.score === topScore).map((s) => s.idx);
    }
  }

  // Build net endpoint index for fast HPWL evaluation
  const netLinks: NetLink[] = [];
  for (const net of input.netlist.nets) {
    const endpoints: Array<{ compIdx: number; padIdx: number }> = [];
    const seenKey = new Set<string>();
    for (const pin of net.pins) {
      const compIdx = compIndexByName.get(pin.component);
      if (compIdx === undefined) continue;
      const meta = metas[compIdx]!;
      let padIdx = -1;
      for (let pi = 0; pi < meta.localPads.length; pi++) {
        if (meta.localPads[pi]!.net === net.id) {
          // Match local pad order if component has multiple pins on same net
          const key = `${compIdx}:${pi}`;
          if (!seenKey.has(key)) {
            padIdx = pi;
            seenKey.add(key);
            break;
          }
        }
      }
      if (padIdx < 0 && meta.localPads.length > 0) {
        // Fallback: match by pin index in component.pins
        const pinPos = meta.component.pins.indexOf(pin.localName);
        if (pinPos >= 0 && pinPos < meta.localPads.length) padIdx = pinPos;
      }
      endpoints.push({ compIdx, padIdx });
    }
    if (endpoints.length >= 2) {
      netLinks.push({ id: net.id, endpoints });
    }
  }

  // Evaluation helper
  const evaluatePoses = (poses: readonly PlacementPose[]): EvalMetrics => {
    let hpwl = 0;
    for (const nl of netLinks) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const ep of nl.endpoints) {
        const pose = poses[ep.compIdx]!;
        const meta = metas[ep.compIdx]!;
        let px = pose.x;
        let py = pose.y;
        if (ep.padIdx >= 0 && ep.padIdx < meta.localPads.length) {
          const lp = meta.localPads[ep.padIdx]!;
          [px, py] = localToBoard(pose.x, pose.y, pose.angle, lp.lx, lp.ly);
        }
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      if (Number.isFinite(minX)) {
        hpwl += maxX - minX + (maxY - minY);
      }
    }

    // Decoupling distance penalty
    let decouplingDist = 0;
    for (const cap of metas) {
      if (cap.decouplingTargets.length === 0) continue;
      const capPose = poses[cap.index]!;
      let bestDist = Infinity;
      for (const icIdx of cap.decouplingTargets) {
        const icMeta = metas[icIdx]!;
        const icPose = poses[icIdx]!;
        let matchedSharedPad = false;
        for (const lp of icMeta.localPads) {
          if (!lp.net || !cap.nets.includes(lp.net)) continue;
          matchedSharedPad = true;
          const [px, py] = localToBoard(icPose.x, icPose.y, icPose.angle, lp.lx, lp.ly);
          const d = Math.hypot(capPose.x - px, capPose.y - py);
          if (d < bestDist) bestDist = d;
        }
        if (!matchedSharedPad) {
          const d = Math.hypot(capPose.x - icPose.x, capPose.y - icPose.y);
          if (d < bestDist) bestDist = d;
        }
      }
      if (Number.isFinite(bestDist)) {
        decouplingDist += bestDist;
      }
    }

    // Overlaps, OOB, Keepouts, Edge drift
    let overlapCount = 0;
    let overlapSeverity = 0;
    let outOfBoundsCount = 0;
    let oobSeverity = 0;
    let keepoutViolations = 0;
    let keepoutSeverity = 0;
    let edgePenalty = 0;

    const halfs = poses.map((p, idx) => effectiveHalfExtents(metas[idx]!.widthMm, metas[idx]!.heightMm, p.angle));

    for (let i = 0; i < metas.length; i++) {
      const m = metas[i]!;
      const p = poses[i]!;
      const { hw, hh } = halfs[i]!;

      if (!m.locked) {
        const oob = computeOobSeverity(p.x, p.y, hw, hh, outline, edgeMarginMm);
        if (oob > 0) {
          outOfBoundsCount++;
          oobSeverity += 1 + oob;
        }
        const ko = computeKeepoutSeverity(p.x, p.y, hw, hh, m.side, keepouts);
        if (ko.count > 0) {
          keepoutViolations += ko.count;
          keepoutSeverity += ko.severity;
        }
        if (m.edgeAnchor) {
          const target = snapPoseToEdge(
            p.x,
            p.y,
            p.angle,
            m.widthMm,
            m.heightMm,
            m.edgeAnchor,
            outline,
            edgeMarginMm,
            gridMm,
          );
          const drift = Math.abs(p.x - target.x) + Math.abs(p.y - target.y);
          if (drift > 1e-4) edgePenalty += drift;
        }
      }

      for (let j = i + 1; j < metas.length; j++) {
        const mj = metas[j]!;
        if (m.side !== mj.side && !m.hasThruHole && !mj.hasThruHole) continue;
        const pj = poses[j]!;
        const { hw: hwj, hh: hhj } = halfs[j]!;
        const reqDx = hw + hwj + componentClearanceMm;
        const reqDy = hh + hhj + componentClearanceMm;
        const ovX = reqDx - Math.abs(p.x - pj.x);
        const ovY = reqDy - Math.abs(p.y - pj.y);
        if (ovX > 1e-6 && ovY > 1e-6) {
          overlapCount++;
          overlapSeverity += 1 + Math.min(ovX, ovY) + ovX * ovY * 0.25;
        }
      }
    }

    const totalCost =
      hpwl +
      decouplingWeight * decouplingDist +
      WEIGHT_EDGE_DRIFT * edgePenalty +
      WEIGHT_OVERLAP * overlapSeverity +
      WEIGHT_OOB * oobSeverity +
      WEIGHT_KEEPOUT * keepoutSeverity;

    return {
      hpwl: roundCoord(hpwl),
      decouplingDist: roundCoord(decouplingDist),
      edgePenalty: roundCoord(edgePenalty),
      overlapCount,
      overlapSeverity,
      outOfBoundsCount,
      oobSeverity,
      keepoutViolations,
      keepoutSeverity,
      totalCost,
      feasible: overlapCount === 0 && outOfBoundsCount === 0 && keepoutViolations === 0,
    };
  };

  // Early exit for empty component list
  if (metas.length === 0) {
    return {
      layout: {
        traces: [],
        pads: [],
        vias: [],
        outline: input.outline,
        netlist: {
          ...input.netlist,
          components: [],
        },
        ...(input.bom ? { bom: { ...input.bom } } : {}),
        ...(input.keepouts ? { keepouts: [...input.keepouts] } : {}),
      },
      initialHpwlMm: 0,
      finalHpwlMm: 0,
      hpwlReductionPct: 0,
      overlapCount: 0,
      outOfBoundsCount: 0,
      keepoutViolations: 0,
      iterations: 0,
      placements: [],
    };
  }

  // Step 1: Build baseline initial poses (to compute meaningful initialHpwlMm)
  const initialPoses: PlacementPose[] = new Array(metas.length);
  {
    const usableW = Math.max(gridMm, outline.maxX - outline.minX - 2 * edgeMarginMm);
    let cursorX = outline.minX + edgeMarginMm;
    let cursorY = outline.minY + edgeMarginMm;
    let rowMaxH = 0;

    for (let i = 0; i < metas.length; i++) {
      const m = metas[i]!;
      if (m.hasInitialPlacement) {
        initialPoses[i] = { x: m.initX, y: m.initY, angle: m.initAngle };
      } else {
        if (cursorX + m.widthMm > outline.minX + edgeMarginMm + usableW && cursorX > outline.minX + edgeMarginMm) {
          cursorX = outline.minX + edgeMarginMm;
          cursorY += rowMaxH + componentClearanceMm;
          rowMaxH = 0;
        }
        const px = snapNearest(cursorX + m.widthMm * 0.5, gridMm);
        const py = snapNearest(cursorY + m.heightMm * 0.5, gridMm);
        initialPoses[i] = { x: px, y: py, angle: 0 };
        cursorX += m.widthMm + componentClearanceMm;
        if (m.heightMm > rowMaxH) rowMaxH = m.heightMm;
      }
    }
  }

  const initialEval = evaluatePoses(initialPoses);
  const initialHpwlMm = initialEval.hpwl;
  const anyExistingPlacement = metas.some((m) => m.hasInitialPlacement);

  // Step 2: Connectivity-weighted barycenter initialization
  const poses: PlacementPose[] = initialPoses.map((p, i) => {
    const m = metas[i]!;
    if (m.locked) return { ...p };
    if (m.edgeAnchor) {
      return snapPoseToEdge(p.x, p.y, p.angle, m.widthMm, m.heightMm, m.edgeAnchor, outline, edgeMarginMm, gridMm);
    }
    return clampPoseToOutlineBbox(p.x, p.y, p.angle, m.widthMm, m.heightMm, outline, edgeMarginMm, gridMm);
  });

  // Build adjacency weights for barycenter
  const adjWeights: Array<Array<{ neighbor: number; weight: number }>> = metas.map(() => []);
  for (const nl of netLinks) {
    const uniqueComps = [...new Set(nl.endpoints.map((e) => e.compIdx))];
    if (uniqueComps.length < 2) continue;
    const netW = 1 / (uniqueComps.length - 1);
    for (let a = 0; a < uniqueComps.length; a++) {
      for (let b = a + 1; b < uniqueComps.length; b++) {
        const ca = uniqueComps[a]!;
        const cb = uniqueComps[b]!;
        adjWeights[ca]!.push({ neighbor: cb, weight: netW });
        adjWeights[cb]!.push({ neighbor: ca, weight: netW });
      }
    }
  }
  for (const cap of metas) {
    for (const icIdx of cap.decouplingTargets) {
      adjWeights[cap.index]!.push({ neighbor: icIdx, weight: decouplingWeight * 1.5 });
      adjWeights[icIdx]!.push({ neighbor: cap.index, weight: 0.25 });
    }
  }

  // Spread edge-anchored connectors along their edge first, then iterate barycenter
  for (let pass = 0; pass < 8; pass++) {
    for (const m of metas) {
      if (m.locked) continue;
      const neighbors = adjWeights[m.index]!;
      let sumX = 0;
      let sumY = 0;
      let sumW = 0;
      for (const nb of neighbors) {
        const np = poses[nb.neighbor]!;
        sumX += np.x * nb.weight;
        sumY += np.y * nb.weight;
        sumW += nb.weight;
      }
      if (sumW > 0) {
        const tx = sumX / sumW;
        const ty = sumY / sumW;
        if (m.edgeAnchor) {
          poses[m.index] = snapPoseToEdge(
            tx,
            ty,
            poses[m.index]!.angle,
            m.widthMm,
            m.heightMm,
            m.edgeAnchor,
            outline,
            edgeMarginMm,
            gridMm,
          );
        } else {
          poses[m.index] = clampPoseToOutlineBbox(
            tx,
            ty,
            poses[m.index]!.angle,
            m.widthMm,
            m.heightMm,
            outline,
            edgeMarginMm,
            gridMm,
          );
        }
      }
    }
  }

  // Helper: check if pose for component `idx` is legal against fixed subset `placedIndices`
  const isCandidateValid = (
    idx: number,
    cand: PlacementPose,
    placedIndices: readonly number[],
  ): { valid: boolean; penalty: number } => {
    const m = metas[idx]!;
    const { hw, hh } = effectiveHalfExtents(m.widthMm, m.heightMm, cand.angle);
    const oob = computeOobSeverity(cand.x, cand.y, hw, hh, outline, edgeMarginMm);
    const ko = computeKeepoutSeverity(cand.x, cand.y, hw, hh, m.side, keepouts);
    let ovPenalty = 0;
    let ovCount = 0;

    for (const otherIdx of placedIndices) {
      if (otherIdx === idx) continue;
      const om = metas[otherIdx]!;
      if (m.side !== om.side && !m.hasThruHole && !om.hasThruHole) continue;
      const op = poses[otherIdx]!;
      const { hw: ohw, hh: ohh } = effectiveHalfExtents(om.widthMm, om.heightMm, op.angle);
      const ovX = hw + ohw + componentClearanceMm - Math.abs(cand.x - op.x);
      const ovY = hh + ohh + componentClearanceMm - Math.abs(cand.y - op.y);
      if (ovX > 1e-6 && ovY > 1e-6) {
        ovCount++;
        ovPenalty += 1 + Math.min(ovX, ovY);
      }
    }

    const totalPenalty = WEIGHT_OVERLAP * ovPenalty + WEIGHT_OOB * oob + WEIGHT_KEEPOUT * ko.severity;
    return {
      valid: oob <= 0 && ko.count === 0 && ovCount === 0,
      penalty: totalPenalty,
    };
  };

  // Step 3: Greedy overlap & keepout legalization
  const legalizeAll = (order: readonly number[]) => {
    const placed: number[] = [];
    for (const idx of order) {
      if (metas[idx]!.locked) placed.push(idx);
    }

    for (const idx of order) {
      const m = metas[idx]!;
      if (m.locked) continue;

      const startPose = poses[idx]!;
      const startCheck = isCandidateValid(idx, startPose, placed);
      if (startCheck.valid) {
        placed.push(idx);
        continue;
      }

      let bestPose = startPose;
      let bestPenalty = startCheck.penalty;
      let foundValid = false;

      const boardSpan = Math.max(outline.maxX - outline.minX, outline.maxY - outline.minY);
      const maxRadiusSteps = Math.max(12, Math.ceil(boardSpan / gridMm));

      if (m.edgeAnchor) {
        const isHoriz = m.edgeAnchor === "north" || m.edgeAnchor === "south";
        const anglesToTry = [startPose.angle, normalizeDeg(startPose.angle + 180)];
        for (const ang of anglesToTry) {
          for (let r = 0; r <= maxRadiusSteps && !foundValid; r++) {
            const offsets = r === 0 ? [0] : [-r * gridMm, r * gridMm];
            for (const off of offsets) {
              const cand = snapPoseToEdge(
                isHoriz ? startPose.x + off : startPose.x,
                isHoriz ? startPose.y : startPose.y + off,
                ang,
                m.widthMm,
                m.heightMm,
                m.edgeAnchor,
                outline,
                edgeMarginMm,
                gridMm,
              );
              const chk = isCandidateValid(idx, cand, placed);
              if (chk.valid) {
                bestPose = cand;
                bestPenalty = 0;
                foundValid = true;
                break;
              }
              if (chk.penalty < bestPenalty) {
                bestPenalty = chk.penalty;
                bestPose = cand;
              }
            }
          }
        }
      } else {
        // 2D expanding perimeter ring spiral search
        const anglesToTry = [startPose.angle, normalizeDeg(startPose.angle + 90)];
        const step = Math.max(gridMm, Math.min(2.0, Math.min(m.widthMm, m.heightMm) * 0.5));
        const searchStep = snapNearest(step, gridMm) || gridMm;
        const maxRings = Math.max(10, Math.ceil(boardSpan / searchStep));

        for (let r = 0; r <= maxRings && !foundValid; r++) {
          for (let dxIdx = -r; dxIdx <= r && !foundValid; dxIdx++) {
            for (let dyIdx = -r; dyIdx <= r && !foundValid; dyIdx++) {
              if (r > 0 && Math.abs(dxIdx) !== r && Math.abs(dyIdx) !== r) continue;
              const cx = startPose.x + dxIdx * searchStep;
              const cy = startPose.y + dyIdx * searchStep;
              for (const ang of anglesToTry) {
                const cand = clampPoseToOutlineBbox(cx, cy, ang, m.widthMm, m.heightMm, outline, edgeMarginMm, gridMm);
                const chk = isCandidateValid(idx, cand, placed);
                if (chk.valid) {
                  bestPose = cand;
                  bestPenalty = 0;
                  foundValid = true;
                  break;
                }
                if (chk.penalty < bestPenalty) {
                  bestPenalty = chk.penalty;
                  bestPose = cand;
                }
              }
            }
          }
        }
      }

      poses[idx] = bestPose;
      placed.push(idx);
    }
  };

  const legalizeOrder = metas
    .map((m) => m.index)
    .sort((a, b) => {
      const ma = metas[a]!;
      const mb = metas[b]!;
      if (ma.locked !== mb.locked) return ma.locked ? -1 : 1;
      if (Boolean(ma.edgeAnchor) !== Boolean(mb.edgeAnchor)) return ma.edgeAnchor ? -1 : 1;
      const areaDiff = mb.widthMm * mb.heightMm - ma.widthMm * ma.heightMm;
      if (Math.abs(areaDiff) > 1e-6) return areaDiff;
      return a - b;
    });

  legalizeAll(legalizeOrder);

  // Step 4: Deterministic Simulated Annealing
  const movableIndices = metas.filter((m) => !m.locked).map((m) => m.index);
  const freeIndices = metas.filter((m) => !m.locked && !m.edgeAnchor).map((m) => m.index);

  // Build compatible swap pairs (free-with-free, or same-edge-with-same-edge)
  const swapPairs: Array<[number, number]> = [];
  for (let a = 0; a < movableIndices.length; a++) {
    for (let b = a + 1; b < movableIndices.length; b++) {
      const ia = movableIndices[a]!;
      const ib = movableIndices[b]!;
      if (metas[ia]!.edgeAnchor === metas[ib]!.edgeAnchor) {
        swapPairs.push([ia, ib]);
      }
    }
  }

  let currentEval = evaluatePoses(poses);
  let bestOverallPoses = poses.map((p) => ({ ...p }));
  let bestOverallEval = currentEval;
  let bestFeasiblePoses: PlacementPose[] | null = currentEval.feasible ? poses.map((p) => ({ ...p })) : null;
  let bestFeasibleEval: EvalMetrics | null = currentEval.feasible ? currentEval : null;

  // If the input already had a feasible placement with even lower cost, keep it as a baseline candidate
  if (anyExistingPlacement && initialEval.feasible) {
    if (!bestFeasibleEval || initialEval.totalCost < bestFeasibleEval.totalCost) {
      bestFeasiblePoses = initialPoses.map((p) => ({ ...p }));
      bestFeasibleEval = initialEval;
    }
  }

  const boardSpan = Math.max(10, outline.maxX - outline.minX, outline.maxY - outline.minY);
  const tStart = Math.max(12, boardSpan * 0.35);
  const tEnd = 0.05;
  const cooling = maxIterations > 1 ? Math.pow(tEnd / tStart, 1 / (maxIterations - 1)) : 1;
  const movesPerIter = movableIndices.length > 0 ? Math.max(3, Math.min(8, movableIndices.length)) : 0;

  let temp = tStart;
  let executedIterations = 0;

  if (movableIndices.length > 0 && maxIterations > 0) {
    for (let iter = 0; iter < maxIterations; iter++) {
      executedIterations++;
      const progress = iter / Math.max(1, maxIterations - 1);
      const maxJump = Math.max(gridMm, boardSpan * 0.35 * (1 - 0.85 * progress));

      for (let step = 0; step < movesPerIter; step++) {
        const moveRoll = rng();
        const saved: Array<{ idx: number; pose: PlacementPose }> = [];

        if (moveRoll < 0.62 || (swapPairs.length === 0 && moveRoll < 0.8)) {
          // Grid-snapped translation move
          const idx = movableIndices[Math.floor(rng() * movableIndices.length)]!;
          const m = metas[idx]!;
          const oldPose = poses[idx]!;
          saved.push({ idx, pose: oldPose });

          const dx = snapNearest((rng() * 2 - 1) * maxJump, gridMm);
          const dy = snapNearest((rng() * 2 - 1) * maxJump, gridMm);

          if (m.edgeAnchor) {
            const isHoriz = m.edgeAnchor === "north" || m.edgeAnchor === "south";
            poses[idx] = snapPoseToEdge(
              isHoriz ? oldPose.x + dx : oldPose.x,
              isHoriz ? oldPose.y : oldPose.y + dy,
              oldPose.angle,
              m.widthMm,
              m.heightMm,
              m.edgeAnchor,
              outline,
              edgeMarginMm,
              gridMm,
            );
          } else {
            poses[idx] = clampPoseToOutlineBbox(
              oldPose.x + dx,
              oldPose.y + dy,
              oldPose.angle,
              m.widthMm,
              m.heightMm,
              outline,
              edgeMarginMm,
              gridMm,
            );
          }
        } else if (moveRoll < 0.82 && swapPairs.length > 0) {
          // Compatible pairwise swap
          const pair = swapPairs[Math.floor(rng() * swapPairs.length)]!;
          const [ia, ib] = pair;
          const ma = metas[ia]!;
          const mb = metas[ib]!;
          const pa = poses[ia]!;
          const pb = poses[ib]!;
          saved.push({ idx: ia, pose: pa }, { idx: ib, pose: pb });

          poses[ia] = ma.edgeAnchor
            ? snapPoseToEdge(
                pb.x,
                pb.y,
                pa.angle,
                ma.widthMm,
                ma.heightMm,
                ma.edgeAnchor,
                outline,
                edgeMarginMm,
                gridMm,
              )
            : clampPoseToOutlineBbox(pb.x, pb.y, pa.angle, ma.widthMm, ma.heightMm, outline, edgeMarginMm, gridMm);
          poses[ib] = mb.edgeAnchor
            ? snapPoseToEdge(
                pa.x,
                pa.y,
                pb.angle,
                mb.widthMm,
                mb.heightMm,
                mb.edgeAnchor,
                outline,
                edgeMarginMm,
                gridMm,
              )
            : clampPoseToOutlineBbox(pa.x, pa.y, pb.angle, mb.widthMm, mb.heightMm, outline, edgeMarginMm, gridMm);
        } else {
          // 90-degree rotation move (for non-locked components)
          const pool = freeIndices.length > 0 && rng() < 0.8 ? freeIndices : movableIndices;
          const idx = pool[Math.floor(rng() * pool.length)]!;
          const m = metas[idx]!;
          const oldPose = poses[idx]!;
          saved.push({ idx, pose: oldPose });

          const delta = rng() < 0.5 ? 90 : 270;
          const newAngle = normalizeDeg(oldPose.angle + delta);
          poses[idx] = m.edgeAnchor
            ? snapPoseToEdge(
                oldPose.x,
                oldPose.y,
                newAngle,
                m.widthMm,
                m.heightMm,
                m.edgeAnchor,
                outline,
                edgeMarginMm,
                gridMm,
              )
            : clampPoseToOutlineBbox(
                oldPose.x,
                oldPose.y,
                newAngle,
                m.widthMm,
                m.heightMm,
                outline,
                edgeMarginMm,
                gridMm,
              );
        }

        const candEval = evaluatePoses(poses);
        const deltaCost = candEval.totalCost - currentEval.totalCost;

        if (deltaCost <= 0 || rng() < Math.exp(-deltaCost / Math.max(1e-6, temp))) {
          currentEval = candEval;
          if (candEval.totalCost < bestOverallEval.totalCost) {
            bestOverallEval = candEval;
            bestOverallPoses = poses.map((p) => ({ ...p }));
          }
          if (candEval.feasible && (!bestFeasibleEval || candEval.totalCost < bestFeasibleEval.totalCost)) {
            bestFeasibleEval = candEval;
            bestFeasiblePoses = poses.map((p) => ({ ...p }));
          }
        } else {
          for (const s of saved) poses[s.idx] = s.pose;
        }
      }

      temp *= cooling;
    }
  }

  // Restore best feasible solution (or legalize best overall if needed)
  if (bestFeasiblePoses) {
    for (let i = 0; i < poses.length; i++) poses[i] = { ...bestFeasiblePoses[i]! };
  } else {
    for (let i = 0; i < poses.length; i++) poses[i] = { ...bestOverallPoses[i]! };
    legalizeAll(legalizeOrder);
  }

  // Final deterministic local coordinate-descent polish (strict improvements only, preserving feasibility)
  let finalEval = evaluatePoses(poses);
  if (movableIndices.length > 0) {
    const stepSizes = [gridMm * 2, gridMm];
    for (const stepSz of stepSizes) {
      let improved = true;
      let polishRounds = 0;
      while (improved && polishRounds < 3) {
        improved = false;
        polishRounds++;
        for (const idx of movableIndices) {
          const m = metas[idx]!;
          const orig = poses[idx]!;
          const candidates: PlacementPose[] = [];
          const deltas = m.edgeAnchor
            ? m.edgeAnchor === "north" || m.edgeAnchor === "south"
              ? [
                  [-stepSz, 0],
                  [stepSz, 0],
                ]
              : [
                  [0, -stepSz],
                  [0, stepSz],
                ]
            : [
                [-stepSz, 0],
                [stepSz, 0],
                [0, -stepSz],
                [0, stepSz],
              ];
          for (const [dx, dy] of deltas) {
            candidates.push(
              m.edgeAnchor
                ? snapPoseToEdge(
                    orig.x + dx!,
                    orig.y + dy!,
                    orig.angle,
                    m.widthMm,
                    m.heightMm,
                    m.edgeAnchor,
                    outline,
                    edgeMarginMm,
                    gridMm,
                  )
                : clampPoseToOutlineBbox(
                    orig.x + dx!,
                    orig.y + dy!,
                    orig.angle,
                    m.widthMm,
                    m.heightMm,
                    outline,
                    edgeMarginMm,
                    gridMm,
                  ),
            );
          }
          for (const rotDelta of [90, 270]) {
            const ang = normalizeDeg(orig.angle + rotDelta);
            candidates.push(
              m.edgeAnchor
                ? snapPoseToEdge(
                    orig.x,
                    orig.y,
                    ang,
                    m.widthMm,
                    m.heightMm,
                    m.edgeAnchor,
                    outline,
                    edgeMarginMm,
                    gridMm,
                  )
                : clampPoseToOutlineBbox(orig.x, orig.y, ang, m.widthMm, m.heightMm, outline, edgeMarginMm, gridMm),
            );
          }

          let bestLocal = orig;
          let bestLocalEval = finalEval;
          for (const cand of candidates) {
            if (cand.x === orig.x && cand.y === orig.y && cand.angle === orig.angle) continue;
            poses[idx] = cand;
            const ce = evaluatePoses(poses);
            const okFeasible = !bestLocalEval.feasible || ce.feasible;
            if (okFeasible && ce.totalCost < bestLocalEval.totalCost - 1e-6) {
              bestLocal = cand;
              bestLocalEval = ce;
              improved = true;
            }
          }
          poses[idx] = bestLocal;
          finalEval = bestLocalEval;
        }
      }
    }
  }

  // Step 5: Materialize updated PCBLayout (components, transformed pads, BOM fabPolygons)
  const updatedComponents: NetlistComponent[] = metas.map((m, idx) => {
    const p = poses[idx]!;
    return {
      ...m.component,
      pins: [...m.component.pins],
      placement: {
        footprint: m.footprint,
        layer: m.layer,
        x: roundCoord(p.x),
        y: roundCoord(p.y),
        angle: normalizeDeg(p.angle),
      },
    };
  });

  const updatedPads: PadDefinition[] = [];
  for (let i = 0; i < metas.length; i++) {
    const m = metas[i]!;
    const p = poses[i]!;
    const deltaAngle = normalizeDeg(p.angle - m.initAngle);
    const swapWH = deltaAngle === 90 || deltaAngle === 270;
    for (const lp of m.localPads) {
      const [wx, wy] = localToBoard(p.x, p.y, p.angle, lp.lx, lp.ly);
      const nextPad: PadDefinition = {
        ...lp.basePad,
        center: [wx, wy],
        width: swapWH ? lp.basePad.height : lp.basePad.width,
        height: swapWH ? lp.basePad.width : lp.basePad.height,
      };
      if (deltaAngle !== 0 || lp.basePad.rotation !== undefined) {
        nextPad.rotation = normalizeDeg((lp.basePad.rotation ?? m.initAngle) + deltaAngle);
      }
      updatedPads.push(nextPad);
    }
  }

  let updatedBom: Record<string, BomEntry> | undefined;
  if (input.bom) {
    updatedBom = {};
    for (const [ref, entry] of Object.entries(input.bom)) {
      const compIdx = compIndexByName.get(ref);
      if (compIdx !== undefined && entry.fabPolygon) {
        const m = metas[compIdx]!;
        const p = poses[compIdx]!;
        const transformedPoly = entry.fabPolygon.map(([fx, fy]): [number, number] => {
          const [lx, ly] = boardToLocal(m.initX, m.initY, m.initAngle, fx, fy);
          return localToBoard(p.x, p.y, p.angle, lx, ly);
        });
        updatedBom[ref] = { ...entry, fabPolygon: transformedPoly };
      } else {
        updatedBom[ref] = { ...entry };
      }
    }
  }

  const layout: PCBLayout = {
    traces: [],
    pads: updatedPads,
    vias: [],
    outline: {
      vertices: outline.vertices.map(([vx, vy]) => [vx, vy] as [number, number]),
      ...(outline.holes.length > 0
        ? { holes: outline.holes.map((h) => h.map(([hx, hy]) => [hx, hy] as [number, number])) }
        : {}),
    },
    netlist: {
      ...input.netlist,
      components: updatedComponents,
    },
    ...(updatedBom ? { bom: updatedBom } : {}),
    ...(input.keepouts ? { keepouts: [...input.keepouts] } : {}),
  };

  const finalHpwlMm = finalEval.hpwl;
  const hpwlReductionPct = initialHpwlMm > 1e-6 ? roundCoord(((initialHpwlMm - finalHpwlMm) / initialHpwlMm) * 100) : 0;

  const placements: AutoplaceComponentResult[] = metas.map((m, idx) => {
    const p = poses[idx]!;
    return {
      name: m.name,
      x: roundCoord(p.x),
      y: roundCoord(p.y),
      angle: normalizeDeg(p.angle),
      widthMm: m.widthMm,
      heightMm: m.heightMm,
      edgeAnchored: m.edgeAnchor,
      locked: m.locked,
    };
  });

  return {
    layout,
    initialHpwlMm,
    finalHpwlMm,
    hpwlReductionPct,
    overlapCount: finalEval.overlapCount,
    outOfBoundsCount: finalEval.outOfBoundsCount,
    keepoutViolations: finalEval.keepoutViolations,
    iterations: executedIterations,
    placements,
  };
}

/**
 * Re-places components in an existing `PCBLayout` while preserving board metadata
 * (`stackup`, `bom`, `keepouts`, `zones`, `outline`, graphics, and netlist).
 */
export function autoplaceExistingLayout(layout: PCBLayout, options?: AutoplaceOptions): AutoplaceResult {
  const margin = Math.max(0, options?.edgeMarginMm ?? DEFAULT_EDGE_MARGIN_MM);
  let outline = layout.outline;
  if (!outline || outline.vertices.length < 3) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of layout.pads) {
      if (p.center[0] < minX) minX = p.center[0];
      if (p.center[0] > maxX) maxX = p.center[0];
      if (p.center[1] < minY) minY = p.center[1];
      if (p.center[1] > maxY) maxY = p.center[1];
    }
    for (const c of layout.netlist.components) {
      if (c.placement) {
        if (c.placement.x < minX) minX = c.placement.x;
        if (c.placement.x > maxX) maxX = c.placement.x;
        if (c.placement.y < minY) minY = c.placement.y;
        if (c.placement.y > maxY) maxY = c.placement.y;
      }
    }
    if (!Number.isFinite(minX)) {
      outline = {
        vertices: [
          [0, 0],
          [100, 0],
          [100, 80],
          [0, 80],
        ],
      };
    } else {
      const pad = margin + 10;
      const w = Math.max(40, maxX - minX + pad * 2);
      const h = Math.max(40, maxY - minY + pad * 2);
      const x0 = Math.floor(minX - pad);
      const y0 = Math.floor(minY - pad);
      outline = {
        vertices: [
          [x0, y0],
          [x0 + w, y0],
          [x0 + w, y0 + h],
          [x0, y0 + h],
        ],
      };
    }
  }

  const result = autoplacePcbLayout(
    {
      netlist: layout.netlist,
      outline,
      ...(layout.bom ? { bom: layout.bom } : {}),
      existingPads: layout.pads,
      ...(layout.keepouts ? { keepouts: layout.keepouts } : {}),
    },
    options,
  );

  const preserveTraces = options?.preserveTraces === true;
  const mergedLayout: PCBLayout = {
    ...result.layout,
    traces: preserveTraces ? [...layout.traces] : [],
    vias: preserveTraces ? [...layout.vias] : [],
    ...(preserveTraces && layout.arcs ? { arcs: [...layout.arcs] } : {}),
    ...(layout.stackup ? { stackup: [...layout.stackup] } : {}),
    ...(layout.zones ? { zones: [...layout.zones] } : {}),
    ...(layout.graphicLines ? { graphicLines: [...layout.graphicLines] } : {}),
    ...(layout.graphicPolys ? { graphicPolys: [...layout.graphicPolys] } : {}),
    ...(layout.graphicTexts ? { graphicTexts: [...layout.graphicTexts] } : {}),
    ...(layout.negativePlaneLayers ? { negativePlaneLayers: [...layout.negativePlaneLayers] } : {}),
    ...(layout.gerberX2 !== undefined ? { gerberX2: layout.gerberX2 } : {}),
  };

  return {
    ...result,
    layout: mergedLayout,
  };
}

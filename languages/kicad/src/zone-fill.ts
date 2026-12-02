// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Copper Zone Pour & Thermal Relief Engine.
 *
 * Implements deterministic grid-based 2D occupancy, clearance cutouts,
 * thermal-relief spoke generation, 4-connected island removal, and simple
 * boundary-loop polygon extraction for KiCad copper zones.
 */

import {
  ZonePadShapeCode,
  isEcadWasmAvailable,
  wasmEcadZoneFillRasterize,
  type WasmZonePolygonExclusion,
} from "@modelscript/cad/ecad";
import { chamferPolygon2D, generateHatchedPolygons, polygonArea2D } from "@modelscript/cad/ecad/polygon-bool";
import type { KiCadArc, KiCadBoard, KiCadPad, KiCadSegment, KiCadVia, KiCadZone } from "./types.js";

export interface ZonePourOptions {
  clearanceMm?: number;
  gridResolutionMm?: number;
  thermalGapMm?: number;
  thermalBridgeWidthMm?: number;
  keepIslands?: boolean;
  clipToBoardOutline?: boolean;
  hatchPitchMm?: number;
  hatchWidthMm?: number;
  hatchAngleDeg?: number;
  cornerChamferMm?: number;
  respectPriorities?: boolean;
  excludePolygons?: readonly (readonly [number, number][])[];
}

export interface KiCadZoneFillResult {
  zone: KiCadZone;
  filledPolygons: Array<Array<[number, number]>>;
  removedIslandCount: number;
  thermalSpokeCount: number;
  filledAreaMm2: number;
}

interface KiCadZoneExt extends KiCadZone {
  connectPads?: string;
  thermalGap?: number;
  thermalBridgeWidth?: number;
  priority?: number;
}

interface BBox2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface PreparedPad {
  cx: number;
  cy: number;
  cos: number;
  sin: number;
  halfW: number;
  halfH: number;
  shape: KiCadPad["shape"];
  roundrectRratio: number;
  drillHalf: number;
  clearance: number;
  thermalGap: number;
  bridgeHalfW: number;
  bbox: BBox2D;
}

interface PreparedVia {
  x: number;
  y: number;
  radius: number;
  clearance: number;
  bbox: BBox2D;
}

interface PreparedSegment {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  abx: number;
  aby: number;
  lenSq: number;
  halfWidth: number;
  clearance: number;
  bbox: BBox2D;
}

interface PreparedKeepout {
  vertices: [number, number][];
  bbox: BBox2D;
}

interface GridPoint {
  vx: number;
  vy: number;
}

interface GridEdge {
  toVx: number;
  toVy: number;
  dir: number;
  used: boolean;
}

const DEFAULT_CLEARANCE_MM = 0.25;
const DEFAULT_THERMAL_GAP_MM = 0.3;
const DEFAULT_THERMAL_BRIDGE_WIDTH_MM = 0.4;
const MAX_GRID_CELLS = 90000;
const WASM_ZONE_FILL_CELL_THRESHOLD = 1024;

function toZonePadShapeCode(shape: KiCadPad["shape"]): ZonePadShapeCode {
  switch (shape) {
    case "circle":
      return ZonePadShapeCode.Circle;
    case "oval":
      return ZonePadShapeCode.Oval;
    case "roundrect":
      return ZonePadShapeCode.RoundRect;
    default:
      return ZonePadShapeCode.Rect;
  }
}

function computePolygonBBox(vertices: readonly [number, number][]): BBox2D {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of vertices) {
    const x = pt[0];
    const y = pt[1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

function pointInPolygon(x: number, y: number, vertices: readonly [number, number][]): boolean {
  const n = vertices.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const vi = vertices[i]!;
    const vj = vertices[j]!;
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

function isSameNet(zone: KiCadZone, netId: number, netName: string): boolean {
  if (zone.netId > 0 && netId > 0) {
    return zone.netId === netId;
  }
  if (zone.netName !== "" && netName !== "") {
    return zone.netName === netName;
  }
  return false;
}

function buildCopperLayerOrder(board: KiCadBoard): Map<string, number> {
  const order = new Map<string, number>();
  let idx = 0;
  for (const layerDef of board.layers) {
    if (
      layerDef.name.endsWith(".Cu") ||
      layerDef.type === "signal" ||
      layerDef.type === "power" ||
      layerDef.type === "mixed"
    ) {
      order.set(layerDef.name, idx++);
    }
  }
  return order;
}

function padMatchesLayer(pad: KiCadPad, fpLayer: string, zoneLayer: string): boolean {
  if (pad.layers.length === 0) {
    return fpLayer === zoneLayer;
  }
  if (pad.layers.includes(zoneLayer)) return true;
  if (zoneLayer.endsWith(".Cu") && pad.layers.includes("*.Cu")) return true;
  if (
    pad.padType === "thru_hole" &&
    zoneLayer.endsWith(".Cu") &&
    pad.layers.includes("F.Cu") &&
    pad.layers.includes("B.Cu")
  ) {
    return true;
  }
  return false;
}

function viaMatchesLayer(via: KiCadVia, zoneLayer: string, copperOrder: Map<string, number>): boolean {
  if (via.layers.length === 0 || via.layers.includes("*.Cu") || via.layers.includes(zoneLayer)) {
    return true;
  }
  if (via.layers.includes("F.Cu") && via.layers.includes("B.Cu") && zoneLayer.endsWith(".Cu")) {
    return true;
  }
  const zoneIdx = copperOrder.get(zoneLayer);
  if (zoneIdx !== undefined && via.layers.length >= 2) {
    let minIdx = Infinity;
    let maxIdx = -Infinity;
    for (const lyr of via.layers) {
      const idx = copperOrder.get(lyr);
      if (idx !== undefined) {
        if (idx < minIdx) minIdx = idx;
        if (idx > maxIdx) maxIdx = idx;
      }
    }
    if (minIdx <= zoneIdx && zoneIdx <= maxIdx) return true;
  }
  return false;
}

function keepoutMatchesLayer(layers: readonly string[], primaryLayer: string, zoneLayer: string): boolean {
  if (primaryLayer === zoneLayer) return true;
  if (layers.includes(zoneLayer)) return true;
  if (zoneLayer.endsWith(".Cu") && (layers.includes("*.Cu") || primaryLayer === "*.Cu")) return true;
  return false;
}

function tessellateArc(arc: KiCadArc, segments = 16): [number, number][] {
  const [ax, ay] = arc.start;
  const [bx, by] = arc.mid;
  const [cx, cy] = arc.end;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-8) {
    return [arc.start, arc.mid, arc.end];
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
  const normPos = (a: number): number => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const sweepCcw = normPos(ang1 - ang0);
  const midCcw = normPos(angM - ang0);
  const totalSweep = midCcw <= sweepCcw ? sweepCcw : sweepCcw - Math.PI * 2;
  const out: [number, number][] = [];
  for (let i = 0; i <= segments; i++) {
    const a = ang0 + (totalSweep * i) / segments;
    out.push([ux + Math.cos(a) * r, uy + Math.sin(a) * r]);
  }
  return out;
}

function createPreparedSegment(
  start: readonly [number, number],
  end: readonly [number, number],
  width: number,
  clearance: number,
): PreparedSegment {
  const ax = start[0];
  const ay = start[1];
  const bx = end[0];
  const by = end[1];
  const abx = bx - ax;
  const aby = by - ay;
  const halfWidth = width * 0.5;
  const padMargin = halfWidth + clearance;
  return {
    ax,
    ay,
    bx,
    by,
    abx,
    aby,
    lenSq: abx * abx + aby * aby,
    halfWidth,
    clearance,
    bbox: {
      minX: Math.min(ax, bx) - padMargin,
      minY: Math.min(ay, by) - padMargin,
      maxX: Math.max(ax, bx) + padMargin,
      maxY: Math.max(ay, by) + padMargin,
    },
  };
}

function distToPreparedSegment(x: number, y: number, seg: PreparedSegment): number {
  if (seg.lenSq <= 1e-12) {
    return Math.hypot(x - seg.ax, y - seg.ay);
  }
  const tRaw = ((x - seg.ax) * seg.abx + (y - seg.ay) * seg.aby) / seg.lenSq;
  const t = tRaw < 0 ? 0 : tRaw > 1 ? 1 : tRaw;
  const projX = seg.ax + t * seg.abx;
  const projY = seg.ay + t * seg.aby;
  return Math.hypot(x - projX, y - projY);
}

function worldToPadLocal(x: number, y: number, pad: PreparedPad): [number, number] {
  const dx = x - pad.cx;
  const dy = y - pad.cy;
  // Inverse of transformPadToBoard rotation (-rotDeg): rotate by +rotDeg
  return [dx * pad.cos - dy * pad.sin, dx * pad.sin + dy * pad.cos];
}

function padLocalSignedDistance(lx: number, ly: number, pad: PreparedPad): number {
  const hw = Math.max(pad.halfW, pad.drillHalf);
  const hh = Math.max(pad.halfH, pad.drillHalf);
  if (pad.shape === "circle") {
    return Math.hypot(lx, ly) - Math.max(hw, hh);
  }
  if (pad.shape === "oval") {
    if (hw >= hh) {
      const r = hh;
      const segHalf = hw - r;
      const dx = Math.max(0, Math.abs(lx) - segHalf);
      return Math.hypot(dx, ly) - r;
    }
    const r = hw;
    const segHalf = hh - r;
    const dy = Math.max(0, Math.abs(ly) - segHalf);
    return Math.hypot(lx, dy) - r;
  }
  if (pad.shape === "roundrect") {
    const r = Math.min(hw, hh) * pad.roundrectRratio;
    const ihw = Math.max(0, hw - r);
    const ihh = Math.max(0, hh - r);
    const dx = Math.abs(lx) - ihw;
    const dy = Math.abs(ly) - ihh;
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
  }
  // rect, trapezoid, custom
  const dx = Math.abs(lx) - hw;
  const dy = Math.abs(ly) - hh;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
}

function inBBox(x: number, y: number, b: BBox2D): boolean {
  return x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;
}

function isOnThermalSpoke(lx: number, ly: number, bridgeHalfW: number): number {
  // Returns 0=North (+y), 1=South (-y), 2=East (+x), 3=West (-x), or -1 if not in a spoke corridor
  if (ly > 0 && Math.abs(lx) <= bridgeHalfW) return 0;
  if (ly < 0 && Math.abs(lx) <= bridgeHalfW) return 1;
  if (lx > 0 && Math.abs(ly) <= bridgeHalfW) return 2;
  if (lx < 0 && Math.abs(ly) <= bridgeHalfW) return 3;
  return -1;
}

function traceGridComponentLoops(mask: Uint8Array, nx: number, ny: number): GridPoint[][] {
  const stride = nx + 1;
  const outEdges = new Map<number, GridEdge[]>();

  const addEdge = (uVx: number, uVy: number, vVx: number, vVy: number, dir: number): void => {
    const key = uVy * stride + uVx;
    let list = outEdges.get(key);
    if (!list) {
      list = [];
      outEdges.set(key, list);
    }
    list.push({ toVx: vVx, toVy: vVy, dir, used: false });
  };

  for (let r = 0; r < ny; r++) {
    const rowOff = r * nx;
    for (let c = 0; c < nx; c++) {
      if (mask[rowOff + c] !== 1) continue;
      // Occupied cell on LEFT of directed edge:
      // Bottom: (c, r) -> (c+1, r), dir 0 (+x)
      if (r === 0 || mask[(r - 1) * nx + c] !== 1) {
        addEdge(c, r, c + 1, r, 0);
      }
      // Right: (c+1, r) -> (c+1, r+1), dir 1 (+y)
      if (c + 1 === nx || mask[rowOff + c + 1] !== 1) {
        addEdge(c + 1, r, c + 1, r + 1, 1);
      }
      // Top: (c+1, r+1) -> (c, r+1), dir 2 (-x)
      if (r + 1 === ny || mask[(r + 1) * nx + c] !== 1) {
        addEdge(c + 1, r + 1, c, r + 1, 2);
      }
      // Left: (c, r+1) -> (c, r), dir 3 (-y)
      if (c === 0 || mask[rowOff + c - 1] !== 1) {
        addEdge(c, r + 1, c, r, 3);
      }
    }
  }

  const pickNextEdge = (key: number, inDir: number): GridEdge | undefined => {
    const list = outEdges.get(key);
    if (!list) return undefined;
    // Prefer sharpest RIGHT turn to separate outer contours from interior hole contours cleanly
    const pref0 = (inDir + 3) % 4;
    const pref1 = inDir;
    const pref2 = (inDir + 1) % 4;
    for (const targetDir of [pref0, pref1, pref2]) {
      for (const e of list) {
        if (!e.used && e.dir === targetDir) return e;
      }
    }
    for (const e of list) {
      if (!e.used) return e;
    }
    return undefined;
  };

  const simpleLoops: GridPoint[][] = [];

  for (const [startKey, edges] of outEdges) {
    for (const firstEdge of edges) {
      if (firstEdge.used) continue;

      const startVx = startKey % stride;
      const startVy = Math.floor(startKey / stride);
      firstEdge.used = true;

      const stack: GridPoint[] = [{ vx: startVx, vy: startVy }];
      const posInStack = new Map<number, number>([[startKey, 0]]);

      let curVx = firstEdge.toVx;
      let curVy = firstEdge.toVy;
      let curDir = firstEdge.dir;

      while (true) {
        const curKey = curVy * stride + curVx;
        const existingIdx = posInStack.get(curKey);
        if (existingIdx !== undefined) {
          const cycle = stack.slice(existingIdx);
          if (cycle.length >= 3) {
            simpleLoops.push(cycle);
          }
          // Pop back to existingIdx so any figure-8 pinch splits into simple loops
          for (let k = existingIdx + 1; k < stack.length; k++) {
            const pt = stack[k]!;
            posInStack.delete(pt.vy * stride + pt.vx);
          }
          stack.length = existingIdx + 1;
          if (curKey === startKey) {
            // Check if there is still an unused outgoing edge from startKey? Usually walk finishes here
            break;
          }
        } else {
          posInStack.set(curKey, stack.length);
          stack.push({ vx: curVx, vy: curVy });
        }

        const nextEdge = pickNextEdge(curKey, curDir);
        if (!nextEdge) break;
        nextEdge.used = true;
        curVx = nextEdge.toVx;
        curVy = nextEdge.toVy;
        curDir = nextEdge.dir;
      }
    }
  }

  return simpleLoops;
}

function simplifyCollinearGridLoop(loop: readonly GridPoint[]): GridPoint[] {
  const n = loop.length;
  if (n < 3) return [];
  const out: GridPoint[] = [];
  for (let i = 0; i < n; i++) {
    const prev = loop[(i - 1 + n) % n]!;
    const curr = loop[i]!;
    const next = loop[(i + 1) % n]!;
    const dx1 = curr.vx - prev.vx;
    const dy1 = curr.vy - prev.vy;
    const dx2 = next.vx - curr.vx;
    const dy2 = next.vy - curr.vy;
    if (dx1 * dy2 - dy1 * dx2 !== 0) {
      out.push(curr);
    }
  }
  return out;
}

function gridLoopSignedArea2(loop: readonly GridPoint[]): number {
  let area2 = 0;
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % n]!;
    area2 += a.vx * b.vy - b.vx * a.vy;
  }
  return area2;
}

function extractConnectedSubMasks(mask: Uint8Array, nx: number, ny: number): Uint8Array[] {
  const total = nx * ny;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const results: Uint8Array[] = [];

  for (let i = 0; i < total; i++) {
    if (mask[i] !== 1 || visited[i] === 1) continue;
    const compMask = new Uint8Array(total);
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    while (head < tail) {
      const cur = queue[head++]!;
      compMask[cur] = 1;
      const r = Math.floor(cur / nx);
      const c = cur % nx;
      if (c + 1 < nx) {
        const nb = cur + 1;
        if (mask[nb] === 1 && visited[nb] === 0) {
          visited[nb] = 1;
          queue[tail++] = nb;
        }
      }
      if (c > 0) {
        const nb = cur - 1;
        if (mask[nb] === 1 && visited[nb] === 0) {
          visited[nb] = 1;
          queue[tail++] = nb;
        }
      }
      if (r + 1 < ny) {
        const nb = cur + nx;
        if (mask[nb] === 1 && visited[nb] === 0) {
          visited[nb] = 1;
          queue[tail++] = nb;
        }
      }
      if (r > 0) {
        const nb = cur - nx;
        if (mask[nb] === 1 && visited[nb] === 0) {
          visited[nb] = 1;
          queue[tail++] = nb;
        }
      }
    }
    results.push(compMask);
  }
  return results;
}

function maskToSimplePolygons(
  compMask: Uint8Array,
  nx: number,
  ny: number,
  minX: number,
  minY: number,
  stepX: number,
  stepY: number,
): Array<Array<[number, number]>> {
  const rawLoops = traceGridComponentLoops(compMask, nx, ny);
  const outerLoops: GridPoint[][] = [];
  const holeLoops: GridPoint[][] = [];

  for (const raw of rawLoops) {
    const simplified = simplifyCollinearGridLoop(raw);
    if (simplified.length < 3) continue;
    const area2 = gridLoopSignedArea2(simplified);
    if (area2 > 0) {
      outerLoops.push(simplified);
    } else if (area2 < 0) {
      holeLoops.push(simplified);
    }
  }

  if (holeLoops.length === 0) {
    const polys: Array<Array<[number, number]>> = [];
    for (const loop of outerLoops) {
      polys.push(
        loop.map((pt): [number, number] => [
          Number((minX + pt.vx * stepX).toFixed(6)),
          Number((minY + pt.vy * stepY).toFixed(6)),
        ]),
      );
    }
    return polys;
  }

  // Fracture component across an interior hole along a grid line so every emitted polygon is strictly hole-free.
  const hole = holeLoops[0]!;
  let minVx = Infinity;
  let maxVx = -Infinity;
  let minVy = Infinity;
  let maxVy = -Infinity;
  for (const pt of hole) {
    if (pt.vx < minVx) minVx = pt.vx;
    if (pt.vx > maxVx) maxVx = pt.vx;
    if (pt.vy < minVy) minVy = pt.vy;
    if (pt.vy > maxVy) maxVy = pt.vy;
  }

  const spanC = maxVx - minVx;
  const spanR = maxVy - minVy;
  const total = nx * ny;
  const maskA = new Uint8Array(total);
  const maskB = new Uint8Array(total);

  if (spanC >= spanR) {
    const cCut = spanC >= 2 ? Math.floor((minVx + maxVx) / 2) : minVx;
    for (let r = 0; r < ny; r++) {
      const rowOff = r * nx;
      for (let c = 0; c < nx; c++) {
        const idx = rowOff + c;
        if (compMask[idx] !== 1) continue;
        if (c < cCut) maskA[idx] = 1;
        else maskB[idx] = 1;
      }
    }
  } else {
    const rCut = spanR >= 2 ? Math.floor((minVy + maxVy) / 2) : minVy;
    for (let r = 0; r < ny; r++) {
      const rowOff = r * nx;
      for (let c = 0; c < nx; c++) {
        const idx = rowOff + c;
        if (compMask[idx] !== 1) continue;
        if (r < rCut) maskA[idx] = 1;
        else maskB[idx] = 1;
      }
    }
  }

  const out: Array<Array<[number, number]>> = [];
  for (const halfMask of [maskA, maskB]) {
    for (const subComp of extractConnectedSubMasks(halfMask, nx, ny)) {
      const subPolys = maskToSimplePolygons(subComp, nx, ny, minX, minY, stepX, stepY);
      for (const poly of subPolys) out.push(poly);
    }
  }
  return out;
}

interface ExclusionEdge {
  ax: number;
  ay: number;
  abx: number;
  aby: number;
  lenSq: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface PreparedExclusion {
  vertices: readonly [number, number][];
  bbox: BBox2D;
  clearance: number;
  edges: ExclusionEdge[];
}

function buildPreparedExclusion(vertices: readonly [number, number][], clearance: number): PreparedExclusion {
  const rawBox = computePolygonBBox(vertices);
  const c = Math.max(0, clearance);
  const edges: ExclusionEdge[] = [];
  if (c > 0 && vertices.length >= 2) {
    const n = vertices.length;
    for (let i = 0; i < n; i++) {
      const a = vertices[i]!;
      const b = vertices[(i + 1) % n]!;
      const abx = b[0] - a[0];
      const aby = b[1] - a[1];
      edges.push({
        ax: a[0],
        ay: a[1],
        abx,
        aby,
        lenSq: abx * abx + aby * aby,
        minX: Math.min(a[0], b[0]) - c,
        minY: Math.min(a[1], b[1]) - c,
        maxX: Math.max(a[0], b[0]) + c,
        maxY: Math.max(a[1], b[1]) + c,
      });
    }
  }
  return {
    vertices,
    bbox: {
      minX: rawBox.minX - c,
      minY: rawBox.minY - c,
      maxX: rawBox.maxX + c,
      maxY: rawBox.maxY + c,
    },
    clearance: c,
    edges,
  };
}

function pointBlockedByExclusion(x: number, y: number, ex: PreparedExclusion): boolean {
  if (!inBBox(x, y, ex.bbox)) return false;
  if (pointInPolygon(x, y, ex.vertices)) return true;
  if (ex.clearance <= 0) return false;
  const cSq = ex.clearance * ex.clearance;
  for (const e of ex.edges) {
    if (x < e.minX || x > e.maxX || y < e.minY || y > e.maxY) continue;
    let dSq: number;
    if (e.lenSq <= 1e-12) {
      const dx = x - e.ax;
      const dy = y - e.ay;
      dSq = dx * dx + dy * dy;
    } else {
      const tRaw = ((x - e.ax) * e.abx + (y - e.ay) * e.aby) / e.lenSq;
      const t = tRaw < 0 ? 0 : tRaw > 1 ? 1 : tRaw;
      const dx = x - (e.ax + t * e.abx);
      const dy = y - (e.ay + t * e.aby);
      dSq = dx * dx + dy * dy;
    }
    if (dSq <= cSq) return true;
  }
  return false;
}

interface PourInternalResult extends KiCadZoneFillResult {
  solidPolygons: Array<Array<[number, number]>>;
}

function pourKiCadZoneInternal(
  board: KiCadBoard,
  zone: KiCadZone,
  options?: ZonePourOptions,
  extraExclusions?: readonly PreparedExclusion[],
): PourInternalResult {
  const emptyResult = (): PourInternalResult => ({
    zone: { ...zone, filledPolygons: [] },
    filledPolygons: [],
    solidPolygons: [],
    removedIslandCount: 0,
    thermalSpokeCount: 0,
    filledAreaMm2: 0,
  });

  if (!zone.layer.endsWith(".Cu") || zone.vertices.length < 3) {
    return emptyResult();
  }

  let zoneVertices: readonly [number, number][] = zone.vertices;
  if (options?.cornerChamferMm !== undefined && options.cornerChamferMm > 0) {
    const chamfered = chamferPolygon2D(zone.vertices, options.cornerChamferMm);
    if (chamfered.length >= 3) {
      zoneVertices = chamfered;
    }
  }

  const extZone = zone as KiCadZoneExt;
  const clipToOutline = options?.clipToBoardOutline !== false && board.outline.length >= 3;
  const zoneBox = computePolygonBBox(zoneVertices);
  let minX = zoneBox.minX;
  let minY = zoneBox.minY;
  let maxX = zoneBox.maxX;
  let maxY = zoneBox.maxY;

  if (clipToOutline) {
    const outlineBox = computePolygonBBox(board.outline);
    minX = Math.max(minX, outlineBox.minX);
    minY = Math.max(minY, outlineBox.minY);
    maxX = Math.min(maxX, outlineBox.maxX);
    maxY = Math.min(maxY, outlineBox.maxY);
  }

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (spanX <= 1e-6 || spanY <= 1e-6) {
    return emptyResult();
  }

  const clearanceMm = Math.max(0, options?.clearanceMm ?? zone.clearance ?? DEFAULT_CLEARANCE_MM);
  const thermalGapMm = Math.max(0, options?.thermalGapMm ?? extZone.thermalGap ?? DEFAULT_THERMAL_GAP_MM);
  const defaultBridgeW = Math.max(
    0.05,
    options?.thermalBridgeWidthMm ?? extZone.thermalBridgeWidth ?? DEFAULT_THERMAL_BRIDGE_WIDTH_MM,
  );
  const zoneSolidConnect = extZone.connectPads === "yes" || extZone.connectPads === "solid";

  const copperOrder = buildCopperLayerOrder(board);

  // Collect layer-matched objects to determine adaptive grid resolution and build fast spatial records
  const foreignPads: PreparedPad[] = [];
  const thermalPads: PreparedPad[] = [];
  const solidSameNetPads: PreparedPad[] = [];
  let hasSameNetAnchorOnLayer = false;

  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (!padMatchesLayer(pad, fp.layer, zone.layer)) continue;

      const padRotDeg = pad.hasExplicitRotation ? pad.rotation : pad.rotation || fp.rotation;
      const rad = (padRotDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const cx = pad.boardPos[0];
      const cy = pad.boardPos[1];
      const halfW = pad.size[0] * 0.5;
      const halfH = pad.size[1] * 0.5;
      const drillHalf = Math.max(
        pad.drill * 0.5,
        pad.drillSize ? Math.max(pad.drillSize[0], pad.drillSize[1]) * 0.5 : 0,
      );
      const maxExtent = Math.hypot(Math.max(halfW, drillHalf), Math.max(halfH, drillHalf));

      const sameNet = isSameNet(zone, pad.netId, pad.netName);
      const canConnect = sameNet && pad.padType !== "np_thru_hole" && pad.zoneConnect !== 0;

      if (!canConnect) {
        const margin = maxExtent + clearanceMm;
        foreignPads.push({
          cx,
          cy,
          cos,
          sin,
          halfW,
          halfH,
          shape: pad.shape,
          roundrectRratio: pad.roundrectRratio ?? 0.25,
          drillHalf,
          clearance: clearanceMm,
          thermalGap: 0,
          bridgeHalfW: 0,
          bbox: { minX: cx - margin, minY: cy - margin, maxX: cx + margin, maxY: cy + margin },
        });
        continue;
      }

      hasSameNetAnchorOnLayer = true;
      const isSolid = pad.zoneConnect === 2 || (pad.zoneConnect === undefined && zoneSolidConnect);
      const bridgeW = Math.max(0.05, options?.thermalBridgeWidthMm ?? pad.thermalBridgeWidth ?? defaultBridgeW);
      const margin = maxExtent + (isSolid ? 0 : thermalGapMm);
      const prepared: PreparedPad = {
        cx,
        cy,
        cos,
        sin,
        halfW,
        halfH,
        shape: pad.shape,
        roundrectRratio: pad.roundrectRratio ?? 0.25,
        drillHalf,
        clearance: clearanceMm,
        thermalGap: thermalGapMm,
        bridgeHalfW: bridgeW * 0.5,
        bbox: { minX: cx - margin, minY: cy - margin, maxX: cx + margin, maxY: cy + margin },
      };

      if (isSolid) {
        solidSameNetPads.push(prepared);
      } else {
        thermalPads.push(prepared);
      }
    }
  }

  const foreignVias: PreparedVia[] = [];
  const sameNetVias: PreparedVia[] = [];
  for (const via of board.vias) {
    if (!viaMatchesLayer(via, zone.layer, copperOrder)) continue;
    const radius = Math.max(via.size * 0.5, via.drill * 0.5);
    const sameNet = isSameNet(zone, via.netId, via.netName);
    const margin = radius + (sameNet ? 0 : clearanceMm);
    const pv: PreparedVia = {
      x: via.at[0],
      y: via.at[1],
      radius,
      clearance: clearanceMm,
      bbox: {
        minX: via.at[0] - margin,
        minY: via.at[1] - margin,
        maxX: via.at[0] + margin,
        maxY: via.at[1] + margin,
      },
    };
    if (sameNet) {
      hasSameNetAnchorOnLayer = true;
      sameNetVias.push(pv);
    } else {
      foreignVias.push(pv);
    }
  }

  const foreignSegments: PreparedSegment[] = [];
  const sameNetSegments: PreparedSegment[] = [];
  const pushTraceSeg = (seg: KiCadSegment): void => {
    if (seg.layer !== zone.layer) return;
    const sameNet = isSameNet(zone, seg.netId, seg.netName);
    const prepared = createPreparedSegment(seg.start, seg.end, seg.width, sameNet ? 0 : clearanceMm);
    if (sameNet) {
      hasSameNetAnchorOnLayer = true;
      sameNetSegments.push(prepared);
    } else {
      foreignSegments.push(prepared);
    }
  };
  for (const seg of board.segments) {
    pushTraceSeg(seg);
  }
  for (const arc of board.arcs) {
    if (arc.layer !== zone.layer) continue;
    const pts = tessellateArc(arc, 16);
    const sameNet = isSameNet(zone, arc.netId, arc.netName);
    for (let i = 0; i + 1 < pts.length; i++) {
      const prepared = createPreparedSegment(pts[i]!, pts[i + 1]!, arc.width, sameNet ? 0 : clearanceMm);
      if (sameNet) {
        hasSameNetAnchorOnLayer = true;
        sameNetSegments.push(prepared);
      } else {
        foreignSegments.push(prepared);
      }
    }
  }

  const keepouts: PreparedKeepout[] = [];
  for (const kz of board.keepoutZones ?? []) {
    if (!kz.noCopperPour && !kz.noTracks) continue;
    if (kz.vertices.length < 3) continue;
    if (!keepoutMatchesLayer(kz.layers, kz.layer, zone.layer)) continue;
    keepouts.push({
      vertices: kz.vertices,
      bbox: computePolygonBBox(kz.vertices),
    });
  }

  const exclusions: PreparedExclusion[] = extraExclusions ? [...extraExclusions] : [];
  for (const exPoly of options?.excludePolygons ?? []) {
    if (exPoly.length >= 3) {
      exclusions.push(buildPreparedExclusion(exPoly, 0));
    }
  }

  // Choose deterministic adaptive grid resolution
  const maxSpan = Math.max(spanX, spanY);
  let res: number;
  if (options?.gridResolutionMm !== undefined && options.gridResolutionMm > 0) {
    res = Math.max(0.02, options.gridResolutionMm);
  } else {
    const baseRes = Math.max(0.08, Math.min(0.4, maxSpan / 72));
    let targetFeature = baseRes;
    if (clearanceMm > 0) {
      targetFeature = Math.min(targetFeature, Math.max(0.05, clearanceMm * 0.7));
    }
    if (thermalPads.length > 0) {
      const minBridge = thermalPads.reduce((m, p) => Math.min(m, p.bridgeHalfW * 2), defaultBridgeW);
      if (thermalGapMm > 0) {
        targetFeature = Math.min(targetFeature, Math.max(0.05, thermalGapMm * 0.55));
      }
      targetFeature = Math.min(targetFeature, Math.max(0.05, minBridge * 0.5));
    }
    res = Math.min(baseRes, targetFeature);
    if ((spanX / res) * (spanY / res) > MAX_GRID_CELLS) {
      res = Math.sqrt((spanX * spanY) / MAX_GRID_CELLS);
    }
  }

  const nx = Math.max(1, Math.ceil(spanX / res));
  const ny = Math.max(1, Math.ceil(spanY / res));
  const stepX = spanX / nx;
  const stepY = spanY / ny;
  const maxStep = Math.max(stepX, stepY);

  // Ensure thermal bridges remain resolvable even if caller passed a coarse gridResolutionMm
  for (const tp of thermalPads) {
    const minHalfBridge = Math.min(Math.max(tp.halfW, tp.halfH), maxStep * 0.52);
    if (tp.bridgeHalfW < minHalfBridge) {
      tp.bridgeHalfW = minHalfBridge;
    }
  }

  const totalCells = nx * ny;
  const holes = clipToOutline ? (board.outlineHoles ?? []) : [];
  const anchorPadTol = maxStep * 0.6;
  const allAnchorPads = [...thermalPads, ...solidSameNetPads];

  let numComponents = 0;
  let compIds: Int32Array | null = null;
  let compCellCounts: ArrayLike<number> | null = null;
  let compAnchored: ArrayLike<number | boolean> | null = null;

  if (totalCells >= WASM_ZONE_FILL_CELL_THRESHOLD && isEcadWasmAvailable()) {
    try {
      const wasmExclusions: WasmZonePolygonExclusion[] = [];
      for (const h of holes) {
        if (h.length >= 3) wasmExclusions.push({ vertices: h, clearance: 0 });
      }
      for (const kz of keepouts) {
        wasmExclusions.push({ vertices: kz.vertices, clearance: 0 });
      }
      for (const ex of exclusions) {
        wasmExclusions.push({ vertices: ex.vertices, clearance: ex.clearance });
      }

      const packedPads = new Float64Array(foreignPads.length * 9);
      for (let i = 0; i < foreignPads.length; i++) {
        const fp = foreignPads[i]!;
        const hx = Math.max(fp.halfW, fp.drillHalf);
        const hy = Math.max(fp.halfH, fp.drillHalf);
        const off = i * 9;
        packedPads[off] = fp.cx;
        packedPads[off + 1] = fp.cy;
        packedPads[off + 2] = fp.cos;
        packedPads[off + 3] = fp.sin;
        packedPads[off + 4] = hx;
        packedPads[off + 5] = hy;
        packedPads[off + 6] = Math.min(hx, hy) * fp.roundrectRratio;
        packedPads[off + 7] = fp.clearance;
        packedPads[off + 8] = toZonePadShapeCode(fp.shape);
      }

      const segTotal = foreignSegments.length + foreignVias.length;
      const packedSegments = new Float64Array(segTotal * 6);
      for (let i = 0; i < foreignSegments.length; i++) {
        const fs = foreignSegments[i]!;
        const clr = fs.halfWidth + fs.clearance;
        const off = i * 6;
        packedSegments[off] = fs.ax;
        packedSegments[off + 1] = fs.ay;
        packedSegments[off + 2] = fs.abx;
        packedSegments[off + 3] = fs.aby;
        packedSegments[off + 4] = fs.lenSq;
        packedSegments[off + 5] = clr * clr;
      }
      for (let i = 0; i < foreignVias.length; i++) {
        const fv = foreignVias[i]!;
        const clr = fv.radius + fv.clearance;
        const off = (foreignSegments.length + i) * 6;
        packedSegments[off] = fv.x;
        packedSegments[off + 1] = fv.y;
        packedSegments[off + 2] = 0;
        packedSegments[off + 3] = 0;
        packedSegments[off + 4] = 0;
        packedSegments[off + 5] = clr * clr;
      }

      const packedThermalPads = new Float64Array(thermalPads.length * 10);
      for (let i = 0; i < thermalPads.length; i++) {
        const tp = thermalPads[i]!;
        const hx = Math.max(tp.halfW, tp.drillHalf);
        const hy = Math.max(tp.halfH, tp.drillHalf);
        const off = i * 10;
        packedThermalPads[off] = tp.cx;
        packedThermalPads[off + 1] = tp.cy;
        packedThermalPads[off + 2] = tp.cos;
        packedThermalPads[off + 3] = tp.sin;
        packedThermalPads[off + 4] = hx;
        packedThermalPads[off + 5] = hy;
        packedThermalPads[off + 6] = Math.min(hx, hy) * tp.roundrectRratio;
        packedThermalPads[off + 7] = tp.thermalGap;
        packedThermalPads[off + 8] = tp.bridgeHalfW;
        packedThermalPads[off + 9] = toZonePadShapeCode(tp.shape);
      }

      let seedCells: Int32Array | undefined;
      if (hasSameNetAnchorOnLayer && options?.keepIslands !== true) {
        const seedSet = new Set<number>();
        const clampCol = (x: number): number => Math.max(0, Math.min(nx - 1, Math.floor((x - minX) / stepX)));
        const clampRow = (y: number): number => Math.max(0, Math.min(ny - 1, Math.floor((y - minY) / stepY)));

        for (const ap of allAnchorPads) {
          const cMin = clampCol(ap.bbox.minX - anchorPadTol);
          const cMax = clampCol(ap.bbox.maxX + anchorPadTol);
          const rMin = clampRow(ap.bbox.minY - anchorPadTol);
          const rMax = clampRow(ap.bbox.maxY + anchorPadTol);
          for (let r = rMin; r <= rMax; r++) {
            const y = minY + (r + 0.5) * stepY;
            const rowOff = r * nx;
            for (let c = cMin; c <= cMax; c++) {
              const x = minX + (c + 0.5) * stepX;
              const [lx, ly] = worldToPadLocal(x, y, ap);
              if (padLocalSignedDistance(lx, ly, ap) <= anchorPadTol) {
                seedSet.add(rowOff + c);
              }
            }
          }
        }

        for (const sv of sameNetVias) {
          const tolR = sv.radius + anchorPadTol;
          const cMin = clampCol(sv.x - tolR);
          const cMax = clampCol(sv.x + tolR);
          const rMin = clampRow(sv.y - tolR);
          const rMax = clampRow(sv.y + tolR);
          for (let r = rMin; r <= rMax; r++) {
            const y = minY + (r + 0.5) * stepY;
            const rowOff = r * nx;
            for (let c = cMin; c <= cMax; c++) {
              const x = minX + (c + 0.5) * stepX;
              if (Math.hypot(x - sv.x, y - sv.y) <= tolR) {
                seedSet.add(rowOff + c);
              }
            }
          }
        }

        for (const ss of sameNetSegments) {
          const cMin = clampCol(ss.bbox.minX - anchorPadTol);
          const cMax = clampCol(ss.bbox.maxX + anchorPadTol);
          const rMin = clampRow(ss.bbox.minY - anchorPadTol);
          const rMax = clampRow(ss.bbox.maxY + anchorPadTol);
          for (let r = rMin; r <= rMax; r++) {
            const y = minY + (r + 0.5) * stepY;
            const rowOff = r * nx;
            for (let c = cMin; c <= cMax; c++) {
              const x = minX + (c + 0.5) * stepX;
              if (distToPreparedSegment(x, y, ss) <= ss.halfWidth + anchorPadTol) {
                seedSet.add(rowOff + c);
              }
            }
          }
        }

        if (seedSet.size > 0) {
          seedCells = Int32Array.from(seedSet);
        }
      }

      const wasmRes = wasmEcadZoneFillRasterize({
        nx,
        ny,
        minX,
        minY,
        stepX,
        stepY,
        zoneVertices,
        outlineVertices: clipToOutline ? board.outline : undefined,
        exclusions: wasmExclusions.length > 0 ? wasmExclusions : undefined,
        segments: packedSegments.length > 0 ? packedSegments : undefined,
        pads: packedPads.length > 0 ? packedPads : undefined,
        thermalPads: packedThermalPads.length > 0 ? packedThermalPads : undefined,
        labelComponents: true,
        seedCells,
      });

      if (wasmRes.componentIds && wasmRes.componentCounts && wasmRes.componentAnchored) {
        numComponents = wasmRes.numComponents ?? 0;
        compIds = wasmRes.componentIds;
        compCellCounts = wasmRes.componentCounts;
        compAnchored = wasmRes.componentAnchored;
      }
    } catch {
      // Fall back to pure-TypeScript rasterizer and BFS below
    }
  }

  if (compIds === null || compCellCounts === null || compAnchored === null) {
    const grid = new Uint8Array(totalCells);

    for (let r = 0; r < ny; r++) {
      const y = minY + (r + 0.5) * stepY;
      const rowOff = r * nx;
      for (let c = 0; c < nx; c++) {
        const x = minX + (c + 0.5) * stepX;

        if (!pointInPolygon(x, y, zoneVertices)) continue;
        if (clipToOutline && !pointInPolygon(x, y, board.outline)) continue;
        if (holes.length > 0 && holes.some((h) => h.length >= 3 && pointInPolygon(x, y, h))) continue;

        let blocked = false;
        for (const kz of keepouts) {
          if (inBBox(x, y, kz.bbox) && pointInPolygon(x, y, kz.vertices)) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;

        for (const ex of exclusions) {
          if (pointBlockedByExclusion(x, y, ex)) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;

        for (const fp of foreignPads) {
          if (!inBBox(x, y, fp.bbox)) continue;
          const [lx, ly] = worldToPadLocal(x, y, fp);
          if (padLocalSignedDistance(lx, ly, fp) <= fp.clearance) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;

        for (const fv of foreignVias) {
          if (!inBBox(x, y, fv.bbox)) continue;
          if (Math.hypot(x - fv.x, y - fv.y) <= fv.radius + fv.clearance) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;

        for (const fs of foreignSegments) {
          if (!inBBox(x, y, fs.bbox)) continue;
          if (distToPreparedSegment(x, y, fs) <= fs.halfWidth + fs.clearance) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;

        for (const tp of thermalPads) {
          if (!inBBox(x, y, tp.bbox)) continue;
          const [lx, ly] = worldToPadLocal(x, y, tp);
          const dist = padLocalSignedDistance(lx, ly, tp);
          if (dist > 0 && dist <= tp.thermalGap) {
            if (isOnThermalSpoke(lx, ly, tp.bridgeHalfW) === -1) {
              blocked = true;
              break;
            }
          }
        }
        if (blocked) continue;

        grid[rowOff + c] = 1;
      }
    }

    // 4-connected component labeling + anchor / island removal
    const tsCompIds = new Int32Array(totalCells).fill(-1);
    const tsCompCellCounts: number[] = [];
    const tsCompAnchored: boolean[] = [];
    const queue = new Int32Array(totalCells);

    for (let i = 0; i < totalCells; i++) {
      if (grid[i] !== 1 || tsCompIds[i] !== -1) continue;
      const cid = numComponents++;
      let count = 0;
      let anchored = false;

      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      tsCompIds[i] = cid;

      while (head < tail) {
        const cur = queue[head++]!;
        count++;
        const r = Math.floor(cur / nx);
        const c = cur % nx;

        if (!anchored && hasSameNetAnchorOnLayer) {
          const x = minX + (c + 0.5) * stepX;
          const y = minY + (r + 0.5) * stepY;

          for (const ap of allAnchorPads) {
            if (!inBBox(x, y, ap.bbox)) continue;
            const [lx, ly] = worldToPadLocal(x, y, ap);
            if (padLocalSignedDistance(lx, ly, ap) <= anchorPadTol) {
              anchored = true;
              break;
            }
          }
          if (!anchored) {
            for (const sv of sameNetVias) {
              if (Math.hypot(x - sv.x, y - sv.y) <= sv.radius + anchorPadTol) {
                anchored = true;
                break;
              }
            }
          }
          if (!anchored) {
            for (const ss of sameNetSegments) {
              if (distToPreparedSegment(x, y, ss) <= ss.halfWidth + anchorPadTol) {
                anchored = true;
                break;
              }
            }
          }
        }

        if (c + 1 < nx) {
          const nb = cur + 1;
          if (grid[nb] === 1 && tsCompIds[nb] === -1) {
            tsCompIds[nb] = cid;
            queue[tail++] = nb;
          }
        }
        if (c > 0) {
          const nb = cur - 1;
          if (grid[nb] === 1 && tsCompIds[nb] === -1) {
            tsCompIds[nb] = cid;
            queue[tail++] = nb;
          }
        }
        if (r + 1 < ny) {
          const nb = cur + nx;
          if (grid[nb] === 1 && tsCompIds[nb] === -1) {
            tsCompIds[nb] = cid;
            queue[tail++] = nb;
          }
        }
        if (r > 0) {
          const nb = cur - nx;
          if (grid[nb] === 1 && tsCompIds[nb] === -1) {
            tsCompIds[nb] = cid;
            queue[tail++] = nb;
          }
        }
      }

      tsCompCellCounts.push(count);
      tsCompAnchored.push(anchored);
    }

    compIds = tsCompIds;
    compCellCounts = tsCompCellCounts;
    compAnchored = tsCompAnchored;
  }

  const keepIslands = options?.keepIslands === true;
  const keepComponent = new Uint8Array(numComponents);
  if (keepIslands) {
    keepComponent.fill(1);
  } else if (hasSameNetAnchorOnLayer) {
    for (let cid = 0; cid < numComponents; cid++) {
      if (compAnchored[cid]) keepComponent[cid] = 1;
    }
  } else if (numComponents > 0) {
    // No same-net copper anchors exist on this layer: keep the largest connected region
    let bestCid = 0;
    let bestCount = -1;
    for (let cid = 0; cid < numComponents; cid++) {
      const cnt = compCellCounts[cid] ?? 0;
      if (cnt > bestCount) {
        bestCount = cnt;
        bestCid = cid;
      }
    }
    keepComponent[bestCid] = 1;
  }

  let removedIslandCount = 0;
  let keptCellCount = 0;
  for (let cid = 0; cid < numComponents; cid++) {
    if (keepComponent[cid] === 1) {
      keptCellCount += compCellCounts[cid] ?? 0;
    } else {
      removedIslandCount++;
    }
  }

  const keptMask = new Uint8Array(totalCells);
  for (let i = 0; i < totalCells; i++) {
    const cid = compIds[i]!;
    if (cid >= 0 && keepComponent[cid] === 1) {
      keptMask[i] = 1;
    }
  }

  // Count thermal spokes accurately against surviving poured cells
  let thermalSpokeCount = 0;
  for (const tp of thermalPads) {
    const outerReach = tp.thermalGap + maxStep * 2.5;
    const cMin = Math.max(0, Math.floor((tp.bbox.minX - maxStep * 3 - minX) / stepX));
    const cMax = Math.min(nx - 1, Math.floor((tp.bbox.maxX + maxStep * 3 - minX) / stepX));
    const rMin = Math.max(0, Math.floor((tp.bbox.minY - maxStep * 3 - minY) / stepY));
    const rMax = Math.min(ny - 1, Math.floor((tp.bbox.maxY + maxStep * 3 - minY) / stepY));

    const spokeHasBridge = [false, false, false, false];
    const spokeHasPourOutside = [false, false, false, false];

    for (let r = rMin; r <= rMax; r++) {
      const y = minY + (r + 0.5) * stepY;
      const rowOff = r * nx;
      for (let c = cMin; c <= cMax; c++) {
        if (keptMask[rowOff + c] !== 1) continue;
        const x = minX + (c + 0.5) * stepX;
        const [lx, ly] = worldToPadLocal(x, y, tp);
        const dir = isOnThermalSpoke(lx, ly, tp.bridgeHalfW);
        if (dir < 0) continue;
        const dist = padLocalSignedDistance(lx, ly, tp);
        if (dist > 0 && dist <= tp.thermalGap) {
          spokeHasBridge[dir] = true;
        } else if (dist > tp.thermalGap && dist <= outerReach) {
          spokeHasPourOutside[dir] = true;
        }
      }
    }

    for (let dir = 0; dir < 4; dir++) {
      if (spokeHasBridge[dir] && spokeHasPourOutside[dir]) {
        thermalSpokeCount++;
      }
    }
  }

  // Extract hole-free simple boundary polygons per kept component
  const solidPolygons: Array<Array<[number, number]>> = [];
  for (let cid = 0; cid < numComponents; cid++) {
    if (keepComponent[cid] !== 1) continue;
    const compMask = new Uint8Array(totalCells);
    for (let i = 0; i < totalCells; i++) {
      if (compIds[i] === cid) compMask[i] = 1;
    }
    const polys = maskToSimplePolygons(compMask, nx, ny, minX, minY, stepX, stepY);
    for (const poly of polys) {
      solidPolygons.push(poly);
    }
  }

  let filledPolygons = solidPolygons;
  let filledAreaMm2 = keptCellCount * stepX * stepY;

  if (options?.hatchPitchMm !== undefined && options.hatchPitchMm > 0) {
    const pitchMm = options.hatchPitchMm;
    const widthMm = Math.max(0.05, Math.min(pitchMm, options.hatchWidthMm ?? pitchMm * 0.5));
    const angleDeg = options.hatchAngleDeg ?? 45;
    if (widthMm < pitchMm - 1e-6) {
      const hatched: Array<Array<[number, number]>> = [];
      let hatchedArea = 0;
      for (const poly of solidPolygons) {
        const strips = generateHatchedPolygons(poly, pitchMm, widthMm, angleDeg);
        for (const s of strips) {
          hatched.push(s);
          hatchedArea += polygonArea2D(s);
        }
      }
      filledPolygons = hatched;
      filledAreaMm2 = hatchedArea;
    }
  }

  const updatedZone: KiCadZone = {
    ...zone,
    filledPolygons: filledPolygons.map((vertices) => ({
      layer: zone.layer,
      vertices,
    })),
  };

  return {
    zone: updatedZone,
    filledPolygons,
    solidPolygons,
    removedIslandCount,
    thermalSpokeCount,
    filledAreaMm2,
  };
}

/**
 * Pours a single KiCad copper zone on its target layer, applying board-outline
 * clipping, foreign-net clearances, keepouts, thermal-relief spokes, island
 * removal, corner chamfering, hatched fills, and simple polygon extraction.
 */
export function pourKiCadZone(board: KiCadBoard, zone: KiCadZone, options?: ZonePourOptions): KiCadZoneFillResult {
  const res = pourKiCadZoneInternal(board, zone, options);
  return {
    zone: res.zone,
    filledPolygons: res.filledPolygons,
    removedIslandCount: res.removedIslandCount,
    thermalSpokeCount: res.thermalSpokeCount,
    filledAreaMm2: res.filledAreaMm2,
  };
}

/**
 * Shallow-clones `board` and fills every copper zone (`layer` ending in `.Cu`
 * with at least 3 outline vertices), honoring zone priority order on each
 * layer so higher-priority zones carve out lower-priority zones.
 */
export function pourBoardCopperZones(board: KiCadBoard, options?: ZonePourOptions): KiCadBoard {
  const outZones: KiCadZone[] = [...board.zones];
  const respectPriorities = options?.respectPriorities !== false;

  const copperIndices = board.zones
    .map((zone, index) => ({
      index,
      zone,
      priority: (zone as KiCadZoneExt).priority ?? 0,
    }))
    .filter((item) => item.zone.layer.endsWith(".Cu") && item.zone.vertices.length >= 3);

  if (respectPriorities) {
    copperIndices.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.index - b.index;
    });
  }

  const pouredByLayer = new Map<
    string,
    Array<{ netId: number; netName: string; clearance: number; polygons: Array<Array<[number, number]>> }>
  >();

  for (const item of copperIndices) {
    const zone = item.zone;
    const zoneClearance = Math.max(0, options?.clearanceMm ?? zone.clearance ?? DEFAULT_CLEARANCE_MM);
    const higherZones = pouredByLayer.get(zone.layer) ?? [];
    const priorityExclusions: PreparedExclusion[] = [];

    if (respectPriorities) {
      for (const hp of higherZones) {
        const sameNet = isSameNet(zone, hp.netId, hp.netName);
        const exclClearance = sameNet ? 0 : Math.max(zoneClearance, hp.clearance);
        for (const poly of hp.polygons) {
          if (poly.length >= 3) {
            priorityExclusions.push(buildPreparedExclusion(poly, exclClearance));
          }
        }
      }
    }

    const res = pourKiCadZoneInternal(board, zone, options, priorityExclusions);
    outZones[item.index] = res.zone;

    if (res.solidPolygons.length > 0) {
      let layerList = pouredByLayer.get(zone.layer);
      if (!layerList) {
        layerList = [];
        pouredByLayer.set(zone.layer, layerList);
      }
      layerList.push({
        netId: zone.netId,
        netName: zone.netName,
        clearance: zoneClearance,
        polygons: res.solidPolygons,
      });
    }
  }

  return {
    ...board,
    zones: outZones,
  };
}

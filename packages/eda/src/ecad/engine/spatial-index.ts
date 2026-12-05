// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Spatial Grid Index for PCB Layout Primitives.
 *
 * Provides O(1) amortized viewport culling (`queryRect`) and point hit-testing
 * (`hitTestPoint`) across pads, traces, vias, and component bounding boxes.
 *
 * Uses packed integer grid keys `(gx + 32768) * 65536 + (gy + 32768)` and
 * reusable stamp arrays to avoid per-query Set/string allocations.
 */

import type { PadDefinition, PCBLayout, TraceSegment, ViaDefinition } from "../gerber.js";

// ── Public types ──

/** Axis-aligned bounding box in board coordinates (mm). */
export interface SpatialBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Indexed PCB primitive category. */
export type SpatialHitKind = "pad" | "trace" | "via" | "component";

/** Hit-test match returned by `PcbSpatialIndex.hitTestPoint`. */
export interface SpatialHitResult {
  kind: SpatialHitKind;
  index: number;
  component?: string | undefined;
  net?: string | undefined;
  distanceMm: number;
  bounds: SpatialBounds;
}

/** Deduplicated indices of primitives overlapping a rectangular query region. */
export interface SpatialRectQueryResult {
  padIndices: number[];
  traceIndices: number[];
  viaIndices: number[];
  components: string[];
}

// ── Internal constants & geometry helpers ──

const GRID_OFFSET = 32768;
const GRID_STRIDE = 65536;
const DEFAULT_HIT_TOLERANCE_MM = 0.25;

const KIND_PRIORITY: Record<SpatialHitKind, number> = {
  pad: 0,
  via: 1,
  trace: 2,
  component: 3,
};

function packGridKey(gx: number, gy: number): number {
  return (gx + GRID_OFFSET) * GRID_STRIDE + (gy + GRID_OFFSET);
}

function boundsOverlap(a: SpatialBounds, b: SpatialBounds): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

function isFiniteBounds(b: SpatialBounds): boolean {
  return Number.isFinite(b.minX) && Number.isFinite(b.minY) && Number.isFinite(b.maxX) && Number.isFinite(b.maxY);
}

function computePadBounds(pad: PadDefinition): SpatialBounds {
  const cx = pad.center[0];
  const cy = pad.center[1];
  const hw = Math.max(0, pad.width * 0.5);
  const hh = Math.max(0, pad.height * 0.5);

  if (pad.shape === "circle") {
    const r = Math.max(hw, hh);
    return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r };
  }

  const rotDeg = pad.rotation ?? 0;
  if (rotDeg === 0) {
    return { minX: cx - hw, minY: cy - hh, maxX: cx + hw, maxY: cy + hh };
  }

  const theta = (rotDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(theta));
  const s = Math.abs(Math.sin(theta));
  const ex = hw * c + hh * s;
  const ey = hw * s + hh * c;
  return { minX: cx - ex, minY: cy - ey, maxX: cx + ex, maxY: cy + ey };
}

function computeTraceBounds(trace: TraceSegment): SpatialBounds {
  const x1 = trace.start[0];
  const y1 = trace.start[1];
  const x2 = trace.end[0];
  const y2 = trace.end[1];
  const hw = Math.max(0, trace.width * 0.5);
  return {
    minX: Math.min(x1, x2) - hw,
    minY: Math.min(y1, y2) - hw,
    maxX: Math.max(x1, x2) + hw,
    maxY: Math.max(y1, y2) + hw,
  };
}

function computeViaBounds(via: ViaDefinition): SpatialBounds {
  const cx = via.center[0];
  const cy = via.center[1];
  const r = Math.max(0, via.drill * 0.5 + via.annularRing);
  return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r };
}

function pointToSegmentDistance(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0) {
    return Math.hypot(px - x1, py - y1);
  }
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function pointToRectDistance(px: number, py: number, b: SpatialBounds): number {
  const dx = px < b.minX ? b.minX - px : px > b.maxX ? px - b.maxX : 0;
  const dy = py < b.minY ? b.minY - py : py > b.maxY ? py - b.maxY : 0;
  return dx === 0 && dy === 0 ? 0 : Math.hypot(dx, dy);
}

function distanceToPad(px: number, py: number, pad: PadDefinition): number {
  const dx = px - pad.center[0];
  const dy = py - pad.center[1];
  const hw = Math.max(0, pad.width * 0.5);
  const hh = Math.max(0, pad.height * 0.5);

  if (pad.shape === "circle") {
    const r = Math.max(hw, hh);
    return Math.max(0, Math.hypot(dx, dy) - r);
  }

  const rotDeg = pad.rotation ?? 0;
  let lx = dx;
  let ly = dy;
  if (rotDeg !== 0) {
    const theta = (rotDeg * Math.PI) / 180;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    lx = dx * cos + dy * sin;
    ly = -dx * sin + dy * cos;
  }

  if (pad.shape === "oval") {
    const r = Math.min(hw, hh);
    if (hw >= hh) {
      const halfSeg = hw - r;
      const sx = Math.max(0, Math.abs(lx) - halfSeg);
      return Math.max(0, Math.hypot(sx, ly) - r);
    }
    const halfSeg = hh - r;
    const sy = Math.max(0, Math.abs(ly) - halfSeg);
    return Math.max(0, Math.hypot(lx, sy) - r);
  }

  if (pad.shape === "roundrect") {
    const ratio = Math.min(0.5, Math.max(0, pad.chamferRatio ?? 0));
    const cornerR = Math.min(hw, hh) * 2 * ratio;
    if (cornerR > 0) {
      const qx = Math.abs(lx) - (hw - cornerR);
      const qy = Math.abs(ly) - (hh - cornerR);
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const inside = Math.min(Math.max(qx, qy), 0);
      return Math.max(0, outside + inside - cornerR);
    }
  }

  const qx = Math.abs(lx) - hw;
  const qy = Math.abs(ly) - hh;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
}

function distanceToVia(px: number, py: number, via: ViaDefinition): number {
  const r = Math.max(0, via.drill * 0.5 + via.annularRing);
  return Math.max(0, Math.hypot(px - via.center[0], py - via.center[1]) - r);
}

function distanceToTrace(px: number, py: number, trace: TraceSegment): number {
  const hw = Math.max(0, trace.width * 0.5);
  const d = pointToSegmentDistance(px, py, trace.start[0], trace.start[1], trace.end[0], trace.end[1]);
  return Math.max(0, d - hw);
}

function pushToBucket(grid: Map<number, number[]>, key: number, index: number): void {
  const bucket = grid.get(key);
  if (bucket === undefined) {
    grid.set(key, [index]);
  } else {
    bucket.push(index);
  }
}

// ── Spatial Index Class ──

/** Uniform spatial grid index over PCB pads, traces, vias, and component bounds. */
export class PcbSpatialIndex {
  readonly cellSizeMm: number;
  private readonly invCellSize: number;

  private readonly pads: readonly PadDefinition[];
  private readonly traces: readonly TraceSegment[];
  private readonly vias: readonly ViaDefinition[];

  private readonly padBounds: SpatialBounds[];
  private readonly traceBounds: SpatialBounds[];
  private readonly viaBounds: SpatialBounds[];
  private readonly componentNames: string[];
  private readonly componentIndices: number[];
  private readonly componentBounds: SpatialBounds[];

  private readonly padGrid = new Map<number, number[]>();
  private readonly traceGrid = new Map<number, number[]>();
  private readonly viaGrid = new Map<number, number[]>();
  private readonly componentGrid = new Map<number, number[]>();

  private readonly padVisited: Int32Array;
  private readonly traceVisited: Int32Array;
  private readonly viaVisited: Int32Array;
  private readonly componentVisited: Int32Array;
  private queryStamp = 0;

  constructor(layout: PCBLayout, cellSizeMm?: number) {
    this.pads = layout.pads;
    this.traces = layout.traces;
    this.vias = layout.vias;

    this.padBounds = new Array<SpatialBounds>(this.pads.length);
    this.traceBounds = new Array<SpatialBounds>(this.traces.length);
    this.viaBounds = new Array<SpatialBounds>(this.vias.length);

    const compBoundsMap = new Map<string, SpatialBounds>();

    let itemMinX = Infinity;
    let itemMinY = Infinity;
    let itemMaxX = -Infinity;
    let itemMaxY = -Infinity;

    const expandItemBounds = (b: SpatialBounds): void => {
      if (!isFiniteBounds(b)) return;
      if (b.minX < itemMinX) itemMinX = b.minX;
      if (b.minY < itemMinY) itemMinY = b.minY;
      if (b.maxX > itemMaxX) itemMaxX = b.maxX;
      if (b.maxY > itemMaxY) itemMaxY = b.maxY;
    };

    for (let i = 0; i < this.pads.length; i++) {
      const pad = this.pads[i]!;
      const b = computePadBounds(pad);
      this.padBounds[i] = b;
      expandItemBounds(b);

      if (pad.component && isFiniteBounds(b)) {
        const existing = compBoundsMap.get(pad.component);
        if (existing !== undefined) {
          if (b.minX < existing.minX) existing.minX = b.minX;
          if (b.minY < existing.minY) existing.minY = b.minY;
          if (b.maxX > existing.maxX) existing.maxX = b.maxX;
          if (b.maxY > existing.maxY) existing.maxY = b.maxY;
        } else {
          compBoundsMap.set(pad.component, {
            minX: b.minX,
            minY: b.minY,
            maxX: b.maxX,
            maxY: b.maxY,
          });
        }
      }
    }

    for (let i = 0; i < this.traces.length; i++) {
      const b = computeTraceBounds(this.traces[i]!);
      this.traceBounds[i] = b;
      expandItemBounds(b);
    }

    for (let i = 0; i < this.vias.length; i++) {
      const b = computeViaBounds(this.vias[i]!);
      this.viaBounds[i] = b;
      expandItemBounds(b);
    }

    const netlistCompIndex = new Map<string, number>();
    const netlistComponents = layout.netlist.components;
    for (let i = 0; i < netlistComponents.length; i++) {
      const comp = netlistComponents[i]!;
      if (!comp.name) continue;
      if (!netlistCompIndex.has(comp.name)) {
        netlistCompIndex.set(comp.name, i);
      }
      if (!compBoundsMap.has(comp.name) && comp.placement !== null) {
        const px = comp.placement.x;
        const py = comp.placement.y;
        if (Number.isFinite(px) && Number.isFinite(py)) {
          const b: SpatialBounds = { minX: px, minY: py, maxX: px, maxY: py };
          compBoundsMap.set(comp.name, b);
          expandItemBounds(b);
        }
      }
    }

    this.componentNames = [];
    this.componentIndices = [];
    this.componentBounds = [];
    const emittedComponents = new Set<string>();

    for (let i = 0; i < netlistComponents.length; i++) {
      const name = netlistComponents[i]!.name;
      if (!name || emittedComponents.has(name)) continue;
      const b = compBoundsMap.get(name);
      if (b === undefined) continue;
      emittedComponents.add(name);
      this.componentNames.push(name);
      this.componentIndices.push(i);
      this.componentBounds.push(b);
    }

    let extraCompIndex = netlistComponents.length;
    for (const [name, b] of compBoundsMap) {
      if (emittedComponents.has(name)) continue;
      emittedComponents.add(name);
      this.componentNames.push(name);
      this.componentIndices.push(extraCompIndex++);
      this.componentBounds.push(b);
    }

    // Compute board area from outline when available, falling back to item bounds.
    let boardArea = 0;
    if (layout.outline !== null && layout.outline.vertices.length > 0) {
      let oMinX = Infinity;
      let oMinY = Infinity;
      let oMaxX = -Infinity;
      let oMaxY = -Infinity;
      for (const [vx, vy] of layout.outline.vertices) {
        if (!Number.isFinite(vx) || !Number.isFinite(vy)) continue;
        if (vx < oMinX) oMinX = vx;
        if (vy < oMinY) oMinY = vy;
        if (vx > oMaxX) oMaxX = vx;
        if (vy > oMaxY) oMaxY = vy;
      }
      if (Number.isFinite(oMinX)) {
        boardArea = Math.max(0, (oMaxX - oMinX) * (oMaxY - oMinY));
      }
    }
    if (boardArea <= 0 && Number.isFinite(itemMinX)) {
      boardArea = Math.max(0, (itemMaxX - itemMinX) * (itemMaxY - itemMinY));
    }

    const itemCount = this.pads.length + this.traces.length + this.vias.length + this.componentBounds.length;

    if (cellSizeMm !== undefined && Number.isFinite(cellSizeMm) && cellSizeMm > 0) {
      this.cellSizeMm = cellSizeMm;
    } else {
      this.cellSizeMm = Math.max(2, Math.min(10, Math.sqrt(boardArea / Math.max(1, itemCount)) * 2));
    }
    this.invCellSize = 1 / this.cellSizeMm;

    this.padVisited = new Int32Array(this.pads.length);
    this.traceVisited = new Int32Array(this.traces.length);
    this.viaVisited = new Int32Array(this.vias.length);
    this.componentVisited = new Int32Array(this.componentBounds.length);

    for (let i = 0; i < this.padBounds.length; i++) {
      this.insertBounds(this.padGrid, i, this.padBounds[i]!);
    }
    for (let i = 0; i < this.traceBounds.length; i++) {
      this.insertTrace(i, this.traces[i]!, this.traceBounds[i]!);
    }
    for (let i = 0; i < this.viaBounds.length; i++) {
      this.insertBounds(this.viaGrid, i, this.viaBounds[i]!);
    }
    for (let i = 0; i < this.componentBounds.length; i++) {
      this.insertBounds(this.componentGrid, i, this.componentBounds[i]!);
    }
  }

  /** Query all primitives whose bounding boxes overlap `bounds`. */
  queryRect(bounds: SpatialBounds): SpatialRectQueryResult {
    const qMinX = bounds.minX;
    const qMinY = bounds.minY;
    const qMaxX = bounds.maxX;
    const qMaxY = bounds.maxY;

    if (
      !Number.isFinite(qMinX) ||
      !Number.isFinite(qMinY) ||
      !Number.isFinite(qMaxX) ||
      !Number.isFinite(qMaxY) ||
      qMaxX < qMinX ||
      qMaxY < qMinY
    ) {
      return { padIndices: [], traceIndices: [], viaIndices: [], components: [] };
    }

    const stamp = this.nextStamp();
    const gx0 = Math.floor(qMinX * this.invCellSize);
    const gx1 = Math.floor(qMaxX * this.invCellSize);
    const gy0 = Math.floor(qMinY * this.invCellSize);
    const gy1 = Math.floor(qMaxY * this.invCellSize);

    const padIndices: number[] = [];
    const traceIndices: number[] = [];
    const viaIndices: number[] = [];
    const components: string[] = [];

    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const key = packGridKey(gx, gy);

        const pBucket = this.padGrid.get(key);
        if (pBucket !== undefined) {
          for (let i = 0; i < pBucket.length; i++) {
            const idx = pBucket[i]!;
            if (this.padVisited[idx] === stamp) continue;
            this.padVisited[idx] = stamp;
            if (boundsOverlap(this.padBounds[idx]!, bounds)) {
              padIndices.push(idx);
            }
          }
        }

        const tBucket = this.traceGrid.get(key);
        if (tBucket !== undefined) {
          for (let i = 0; i < tBucket.length; i++) {
            const idx = tBucket[i]!;
            if (this.traceVisited[idx] === stamp) continue;
            this.traceVisited[idx] = stamp;
            if (boundsOverlap(this.traceBounds[idx]!, bounds)) {
              traceIndices.push(idx);
            }
          }
        }

        const vBucket = this.viaGrid.get(key);
        if (vBucket !== undefined) {
          for (let i = 0; i < vBucket.length; i++) {
            const idx = vBucket[i]!;
            if (this.viaVisited[idx] === stamp) continue;
            this.viaVisited[idx] = stamp;
            if (boundsOverlap(this.viaBounds[idx]!, bounds)) {
              viaIndices.push(idx);
            }
          }
        }

        const cBucket = this.componentGrid.get(key);
        if (cBucket !== undefined) {
          for (let i = 0; i < cBucket.length; i++) {
            const idx = cBucket[i]!;
            if (this.componentVisited[idx] === stamp) continue;
            this.componentVisited[idx] = stamp;
            if (boundsOverlap(this.componentBounds[idx]!, bounds)) {
              components.push(this.componentNames[idx]!);
            }
          }
        }
      }
    }

    return { padIndices, traceIndices, viaIndices, components };
  }

  /**
   * Hit-test all primitives within `toleranceMm` of `(x, y)`,
   * sorted by priority (`pad` > `via` > `trace` > `component`) then ascending distance.
   */
  hitTestPoint(x: number, y: number, toleranceMm: number = DEFAULT_HIT_TOLERANCE_MM): SpatialHitResult[] {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(toleranceMm) || toleranceMm < 0) {
      return [];
    }

    const tol = toleranceMm;
    const queryBounds: SpatialBounds = {
      minX: x - tol,
      minY: y - tol,
      maxX: x + tol,
      maxY: y + tol,
    };

    const stamp = this.nextStamp();
    const gx0 = Math.floor(queryBounds.minX * this.invCellSize);
    const gx1 = Math.floor(queryBounds.maxX * this.invCellSize);
    const gy0 = Math.floor(queryBounds.minY * this.invCellSize);
    const gy1 = Math.floor(queryBounds.maxY * this.invCellSize);

    const hits: SpatialHitResult[] = [];

    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const key = packGridKey(gx, gy);

        const pBucket = this.padGrid.get(key);
        if (pBucket !== undefined) {
          for (let i = 0; i < pBucket.length; i++) {
            const idx = pBucket[i]!;
            if (this.padVisited[idx] === stamp) continue;
            this.padVisited[idx] = stamp;
            const b = this.padBounds[idx]!;
            if (!boundsOverlap(b, queryBounds)) continue;
            const pad = this.pads[idx]!;
            const dist = distanceToPad(x, y, pad);
            if (dist <= tol) {
              hits.push({
                kind: "pad",
                index: idx,
                ...(pad.component ? { component: pad.component } : {}),
                ...(pad.net ? { net: pad.net } : {}),
                distanceMm: dist,
                bounds: b,
              });
            }
          }
        }

        const vBucket = this.viaGrid.get(key);
        if (vBucket !== undefined) {
          for (let i = 0; i < vBucket.length; i++) {
            const idx = vBucket[i]!;
            if (this.viaVisited[idx] === stamp) continue;
            this.viaVisited[idx] = stamp;
            const b = this.viaBounds[idx]!;
            if (!boundsOverlap(b, queryBounds)) continue;
            const via = this.vias[idx]!;
            const dist = distanceToVia(x, y, via);
            if (dist <= tol) {
              hits.push({
                kind: "via",
                index: idx,
                ...(via.net ? { net: via.net } : {}),
                distanceMm: dist,
                bounds: b,
              });
            }
          }
        }

        const tBucket = this.traceGrid.get(key);
        if (tBucket !== undefined) {
          for (let i = 0; i < tBucket.length; i++) {
            const idx = tBucket[i]!;
            if (this.traceVisited[idx] === stamp) continue;
            this.traceVisited[idx] = stamp;
            const b = this.traceBounds[idx]!;
            if (!boundsOverlap(b, queryBounds)) continue;
            const trace = this.traces[idx]!;
            const dist = distanceToTrace(x, y, trace);
            if (dist <= tol) {
              hits.push({
                kind: "trace",
                index: idx,
                ...(trace.net ? { net: trace.net } : {}),
                distanceMm: dist,
                bounds: b,
              });
            }
          }
        }

        const cBucket = this.componentGrid.get(key);
        if (cBucket !== undefined) {
          for (let i = 0; i < cBucket.length; i++) {
            const idx = cBucket[i]!;
            if (this.componentVisited[idx] === stamp) continue;
            this.componentVisited[idx] = stamp;
            const b = this.componentBounds[idx]!;
            if (!boundsOverlap(b, queryBounds)) continue;
            const dist = pointToRectDistance(x, y, b);
            if (dist <= tol) {
              hits.push({
                kind: "component",
                index: this.componentIndices[idx]!,
                component: this.componentNames[idx]!,
                distanceMm: dist,
                bounds: b,
              });
            }
          }
        }
      }
    }

    hits.sort((a, b) => {
      const pa = KIND_PRIORITY[a.kind];
      const pb = KIND_PRIORITY[b.kind];
      if (pa !== pb) return pa - pb;
      if (a.distanceMm !== b.distanceMm) return a.distanceMm - b.distanceMm;
      return a.index - b.index;
    });

    return hits;
  }

  private nextStamp(): number {
    if (this.queryStamp >= 0x7fffffff) {
      this.padVisited.fill(0);
      this.traceVisited.fill(0);
      this.viaVisited.fill(0);
      this.componentVisited.fill(0);
      this.queryStamp = 1;
    } else {
      this.queryStamp += 1;
    }
    return this.queryStamp;
  }

  private insertBounds(grid: Map<number, number[]>, index: number, b: SpatialBounds): void {
    if (!isFiniteBounds(b)) return;
    const gx0 = Math.floor(b.minX * this.invCellSize);
    const gx1 = Math.floor(b.maxX * this.invCellSize);
    const gy0 = Math.floor(b.minY * this.invCellSize);
    const gy1 = Math.floor(b.maxY * this.invCellSize);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        pushToBucket(grid, packGridKey(gx, gy), index);
      }
    }
  }

  private insertTrace(index: number, trace: TraceSegment, b: SpatialBounds): void {
    if (!isFiniteBounds(b)) return;
    const gx0 = Math.floor(b.minX * this.invCellSize);
    const gx1 = Math.floor(b.maxX * this.invCellSize);
    const gy0 = Math.floor(b.minY * this.invCellSize);
    const gy1 = Math.floor(b.maxY * this.invCellSize);

    const cellSpan = (gx1 - gx0 + 1) * (gy1 - gy0 + 1);
    const x1 = trace.start[0];
    const y1 = trace.start[1];
    const x2 = trace.end[0];
    const y2 = trace.end[1];
    const dx = x2 - x1;

    if (cellSpan <= 64 || dx === 0 || y2 === y1) {
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          pushToBucket(this.traceGrid, packGridKey(gx, gy), index);
        }
      }
      return;
    }

    // Thick-line column clipping avoids O(N^2) cell insertion on long diagonal traces.
    const hw = Math.max(0, trace.width * 0.5) + 1e-9;
    const dy = y2 - y1;
    const invDx = 1 / dx;

    for (let gx = gx0; gx <= gx1; gx++) {
      const colLeft = gx * this.cellSizeMm - hw;
      const colRight = (gx + 1) * this.cellSizeMm + hw;
      const ta = (colLeft - x1) * invDx;
      const tb = (colRight - x1) * invDx;
      const tLow = Math.max(0, Math.min(ta, tb));
      const tHigh = Math.min(1, Math.max(ta, tb));
      if (tHigh < tLow) continue;

      const ya = y1 + tLow * dy;
      const yb = y1 + tHigh * dy;
      const gyStart = Math.max(gy0, Math.floor((Math.min(ya, yb) - hw) * this.invCellSize));
      const gyEnd = Math.min(gy1, Math.floor((Math.max(ya, yb) + hw) * this.invCellSize));
      for (let gy = gyStart; gy <= gyEnd; gy++) {
        pushToBucket(this.traceGrid, packGridKey(gx, gy), index);
      }
    }
  }
}

/** Build a `PcbSpatialIndex` from a `PCBLayout`. */
export function buildPcbSpatialIndex(layout: PCBLayout, cellSizeMm?: number): PcbSpatialIndex {
  return new PcbSpatialIndex(layout, cellSizeMm);
}

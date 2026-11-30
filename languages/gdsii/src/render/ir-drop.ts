// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Power Delivery Network (PDN) DC IR-Drop Solver & Heatmap Renderer for `@modelscript/gdsii`.
 *
 * Rasterizes power metal polygons (`METAL1`, `METAL2`, or custom metal layers) onto a
 * 2D finite-volume conductance grid, enforces Dirichlet VDD boundary conditions at pad
 * locations, distributes current sinks, and solves `G v = i` via Successive Over-Relaxation
 * (SOR) to compute per-cell voltage, IR drop, and current density `J` in A/um^2.
 */

import {
  DEFAULT_CMOS_LAYER_STACK,
  lowerGdsiiToGeometry,
  mergeBBox,
  type GdsiiBBox,
  type GdsiiFlatPolygon,
  type GdsiiLowerOptions,
} from "../cad/index.js";
import type { GdsiiLayerStackEntry, GdsiiLibrary, GdsiiPoint } from "../types.js";

export interface GdsiiIrDropCurrentSink {
  /** Normalized X coordinate in [0..1] across the analyzed bounding box. */
  xNorm: number;
  /** Normalized Y coordinate in [0..1] across the analyzed bounding box. */
  yNorm: number;
  /** Sink current draw in Amperes. */
  currentA: number;
}

export interface GdsiiIrDropOptions extends GdsiiLowerOptions {
  /** Target power metal layer numbers (default: `[5, 7]`, or all metal layers present if empty). */
  layers?: number[] | undefined;
  /** CMOS process layer stack definitions (default: `DEFAULT_CMOS_LAYER_STACK`). */
  layerStack?: GdsiiLayerStackEntry[] | undefined;
  /** Grid columns (default: 48). */
  cols?: number | undefined;
  /** Grid rows (default: 48). */
  rows?: number | undefined;
  /** Supply voltage VDD in Volts (default: 1.8). */
  vddVolts?: number | undefined;
  /** Total uniform current draw in Amperes when `currentSinks` is omitted (default: 0.01). */
  totalCurrentA?: number | undefined;
  /** Normalized `[xNorm, yNorm]` pad locations in `[0..1, 0..1]` snapped to nearest occupied cell. */
  padLocations?: ReadonlyArray<readonly [number, number]> | undefined;
  /** Explicit localized current sinks; overrides uniform `totalCurrentA` distribution. */
  currentSinks?: ReadonlyArray<GdsiiIrDropCurrentSink> | undefined;
  /** SOR relaxation factor in `(0, 2)` (default: 1.6). */
  omega?: number | undefined;
  /** Convergence voltage delta tolerance in Volts (default: 1e-7). */
  tolerance?: number | undefined;
  /** Maximum SOR iterations (default: 2000). */
  maxIterations?: number | undefined;
}

export interface GdsiiIrDropResult {
  topStructure: string;
  layers: number[];
  bboxUm: GdsiiBBox | null;
  cols: number;
  rows: number;
  cellWidthUm: number;
  cellHeightUm: number;
  vddVolts: number;
  totalCurrentA: number;
  /** Binary occupancy mask (`rows * cols`, 1 = metal present). */
  occupiedMask: Uint8Array;
  /** Binary Dirichlet pad mask (`rows * cols`, 1 = fixed VDD pad). */
  padMask: Uint8Array;
  /** Binary mask of occupied cells electrically connected to at least one pad. */
  connectedMask: Uint8Array;
  /** Solved node voltages in Volts (`rows * cols`). */
  voltageGrid: Float64Array;
  /** IR drop `vddVolts - voltage` in Volts (`rows * cols`). */
  irDropGrid: Float64Array;
  /** Current density magnitude `|grad V| / (Rs * t)` in A/um^2 (`rows * cols`). */
  currentDensityGrid: Float64Array;
  maxIrDropVolts: number;
  maxIrDropPercent: number;
  avgIrDropVolts: number;
  minVoltageVolts: number;
  maxCurrentDensityAPerUm2: number;
  peakDropCell: { col: number; row: number } | null;
  occupiedCellCount: number;
  padCellCount: number;
  disconnectedCellCount: number;
  iterations: number;
  converged: boolean;
  maxResidualVolts: number;
}

export interface GdsiiIrDropHeatmapSvgOptions {
  widthPx?: number | undefined;
  heightPx?: number | undefined;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function pointInPolygon(x: number, y: number, pts: readonly GdsiiPoint[]): boolean {
  const n = pts.length;
  if (n < 3) return false;
  let inside = false;
  let j = n - 1;
  for (let i = 0; i < n; i++) {
    const pi = pts[i]!;
    const pj = pts[j]!;
    const intersects = pi.y > y !== pj.y > y && x < ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
    j = i;
  }
  return inside;
}

function cellIntersectsPolygon(
  cellMinX: number,
  cellMinY: number,
  cellMaxX: number,
  cellMaxY: number,
  poly: GdsiiFlatPolygon,
  thinFeature: boolean,
): boolean {
  const cx = 0.5 * (cellMinX + cellMaxX);
  const cy = 0.5 * (cellMinY + cellMaxY);
  if (pointInPolygon(cx, cy, poly.pointsUm)) return true;

  if (!thinFeature) return false;

  // Sub-cell 3x3 probe for narrow rails smaller than one grid cell
  const dx = cellMaxX - cellMinX;
  const dy = cellMaxY - cellMinY;
  for (let sy = 0; sy < 3; sy++) {
    const py = cellMinY + ((sy + 0.5) / 3) * dy;
    for (let sx = 0; sx < 3; sx++) {
      const px = cellMinX + ((sx + 0.5) / 3) * dx;
      if (pointInPolygon(px, py, poly.pointsUm)) return true;
    }
  }

  // Fallback for ultra-thin axis-aligned strips narrower than dx/3 or dy/3
  return (
    poly.bboxUm.maxX >= cellMinX &&
    poly.bboxUm.minX <= cellMaxX &&
    poly.bboxUm.maxY >= cellMinY &&
    poly.bboxUm.minY <= cellMaxY &&
    (poly.bboxUm.width < dx * 0.35 || poly.bboxUm.height < dy * 0.35)
  );
}

function findNearestCell(
  targetCol: number,
  targetRow: number,
  cols: number,
  rows: number,
  mask: Uint8Array,
  excludeMask?: Uint8Array,
): number {
  let bestIdx = -1;
  let bestDist2 = Infinity;
  for (let r = 0; r < rows; r++) {
    const dr = r - targetRow;
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const idx = rowOff + c;
      if (mask[idx] !== 1) continue;
      if (excludeMask && excludeMask[idx] === 1) continue;
      const dc = c - targetCol;
      const dist2 = dc * dc + dr * dr;
      if (dist2 < bestDist2) {
        bestDist2 = dist2;
        bestIdx = idx;
      }
    }
  }
  return bestIdx;
}

function resolveTargetLayers(
  polygons: readonly GdsiiFlatPolygon[],
  explicitLayers: readonly number[] | undefined,
  stackByLayer: ReadonlyMap<number, GdsiiLayerStackEntry>,
): number[] {
  const presentLayers = new Set<number>();
  for (const poly of polygons) {
    if (poly.areaUm2 > 0) presentLayers.add(poly.layer);
  }

  if (explicitLayers && explicitLayers.length > 0) {
    const filtered = explicitLayers.filter((l) => presentLayers.has(l));
    return filtered.length > 0 ? [...new Set(filtered)] : [...explicitLayers];
  }

  const defaultMetals = [5, 7].filter((l) => presentLayers.has(l));
  if (defaultMetals.length > 0) return defaultMetals;

  const stackMetals = [...presentLayers]
    .filter((l) => {
      const entry = stackByLayer.get(l);
      return entry !== undefined && (/^METAL/i.test(entry.name) || entry.sheetResistanceOhmSq <= 0.5);
    })
    .sort((a, b) => a - b);
  if (stackMetals.length > 0) return stackMetals;

  return [...presentLayers].sort((a, b) => a - b);
}

/**
 * Solves DC PDN IR drop (`G v = i`) across rasterized power metal polygons in a `GdsiiLibrary`.
 */
export function solveGdsiiIrDrop(library: GdsiiLibrary, options?: GdsiiIrDropOptions): GdsiiIrDropResult {
  const flat = lowerGdsiiToGeometry(library, options);
  const stack = options?.layerStack ?? DEFAULT_CMOS_LAYER_STACK;
  const stackByLayer = new Map<number, GdsiiLayerStackEntry>();
  for (const entry of stack) {
    stackByLayer.set(entry.layer, entry);
  }

  const cols = Math.max(2, Math.floor(options?.cols ?? 48));
  const rows = Math.max(2, Math.floor(options?.rows ?? 48));
  const totalCells = cols * rows;
  const vddVolts = options?.vddVolts ?? 1.8;
  const omega = clamp(options?.omega ?? 1.6, 0.1, 1.95);
  const tolerance = Math.max(1e-12, options?.tolerance ?? 1e-7);
  const maxIterations = Math.max(1, Math.floor(options?.maxIterations ?? 2000));

  const targetLayers = resolveTargetLayers(flat.polygons, options?.layers, stackByLayer);
  const targetLayerSet = new Set<number>(targetLayers);
  const selectedPolys = flat.polygons.filter((p) => p.areaUm2 > 0 && targetLayerSet.has(p.layer));

  let bboxUm: GdsiiBBox | null = null;
  for (const poly of selectedPolys) {
    bboxUm = mergeBBox(bboxUm, poly.bboxUm);
  }

  const occupiedMask = new Uint8Array(totalCells);
  const padMask = new Uint8Array(totalCells);
  const connectedMask = new Uint8Array(totalCells);
  const voltageGrid = new Float64Array(totalCells);
  const irDropGrid = new Float64Array(totalCells);
  const currentDensityGrid = new Float64Array(totalCells);

  if (!bboxUm || bboxUm.width <= 0 || bboxUm.height <= 0 || selectedPolys.length === 0) {
    return {
      topStructure: flat.topStructure,
      layers: targetLayers,
      bboxUm,
      cols,
      rows,
      cellWidthUm: 1,
      cellHeightUm: 1,
      vddVolts,
      totalCurrentA: options?.totalCurrentA ?? 0.01,
      occupiedMask,
      padMask,
      connectedMask,
      voltageGrid,
      irDropGrid,
      currentDensityGrid,
      maxIrDropVolts: 0,
      maxIrDropPercent: 0,
      avgIrDropVolts: 0,
      minVoltageVolts: vddVolts,
      maxCurrentDensityAPerUm2: 0,
      peakDropCell: null,
      occupiedCellCount: 0,
      padCellCount: 0,
      disconnectedCellCount: 0,
      iterations: 0,
      converged: true,
      maxResidualVolts: 0,
    };
  }

  const cellWidthUm = Math.max(bboxUm.width / cols, 1e-6);
  const cellHeightUm = Math.max(bboxUm.height / rows, 1e-6);
  const sheetCond = new Float64Array(totalCells);
  const thicknessSum = new Float64Array(totalCells);
  const layerOcc = new Uint8Array(totalCells);

  // Rasterize per layer so overlapping same-layer polygons union cleanly while
  // multi-layer overlaps combine sheet conductances in parallel.
  for (const layerNum of targetLayers) {
    const layerPolys = selectedPolys.filter((p) => p.layer === layerNum);
    if (layerPolys.length === 0) continue;

    layerOcc.fill(0);
    const entry = stackByLayer.get(layerNum);
    const rs = Math.max(entry?.sheetResistanceOhmSq ?? 0.08, 1e-6);
    const thicknessUm = Math.max(entry?.thicknessUm ?? 0.4, 1e-6);
    const gSheet = 1 / rs;

    for (const poly of layerPolys) {
      const cStart = clamp(Math.floor((poly.bboxUm.minX - bboxUm.minX) / cellWidthUm), 0, cols - 1);
      const cEnd = clamp(Math.floor((poly.bboxUm.maxX - bboxUm.minX) / cellWidthUm), 0, cols - 1);
      const rStart = clamp(Math.floor((poly.bboxUm.minY - bboxUm.minY) / cellHeightUm), 0, rows - 1);
      const rEnd = clamp(Math.floor((poly.bboxUm.maxY - bboxUm.minY) / cellHeightUm), 0, rows - 1);
      const thinFeature = poly.bboxUm.width < cellWidthUm * 1.5 || poly.bboxUm.height < cellHeightUm * 1.5;

      for (let r = rStart; r <= rEnd; r++) {
        const y0 = bboxUm.minY + r * cellHeightUm;
        const y1 = y0 + cellHeightUm;
        const rowOff = r * cols;
        for (let c = cStart; c <= cEnd; c++) {
          const idx = rowOff + c;
          if (layerOcc[idx] === 1) continue;
          const x0 = bboxUm.minX + c * cellWidthUm;
          const x1 = x0 + cellWidthUm;
          if (cellIntersectsPolygon(x0, y0, x1, y1, poly, thinFeature)) {
            layerOcc[idx] = 1;
          }
        }
      }
    }

    for (let i = 0; i < totalCells; i++) {
      if (layerOcc[i] === 1) {
        occupiedMask[i] = 1;
        sheetCond[i] = sheetCond[i]! + gSheet;
        thicknessSum[i] = thicknessSum[i]! + thicknessUm;
      }
    }
  }

  let occupiedCellCount = 0;
  for (let i = 0; i < totalCells; i++) {
    if (occupiedMask[i] === 1) occupiedCellCount++;
  }

  if (occupiedCellCount === 0) {
    return {
      topStructure: flat.topStructure,
      layers: targetLayers,
      bboxUm,
      cols,
      rows,
      cellWidthUm,
      cellHeightUm,
      vddVolts,
      totalCurrentA: options?.totalCurrentA ?? 0.01,
      occupiedMask,
      padMask,
      connectedMask,
      voltageGrid,
      irDropGrid,
      currentDensityGrid,
      maxIrDropVolts: 0,
      maxIrDropPercent: 0,
      avgIrDropVolts: 0,
      minVoltageVolts: vddVolts,
      maxCurrentDensityAPerUm2: 0,
      peakDropCell: null,
      occupiedCellCount: 0,
      padCellCount: 0,
      disconnectedCellCount: 0,
      iterations: 0,
      converged: true,
      maxResidualVolts: 0,
    };
  }

  // Snap pad locations to nearest occupied cells
  const padSpecs: ReadonlyArray<readonly [number, number]> =
    options?.padLocations && options.padLocations.length > 0
      ? options.padLocations
      : [
          [0, 0],
          [1, 0],
          [0, 1],
          [1, 1],
        ];

  for (const [xNorm, yNorm] of padSpecs) {
    const tc = clamp(xNorm, 0, 1) * (cols - 1);
    const tr = clamp(yNorm, 0, 1) * (rows - 1);
    const nearest = findNearestCell(tc, tr, cols, rows, occupiedMask);
    if (nearest >= 0) padMask[nearest] = 1;
  }

  let padCellCount = 0;
  for (let i = 0; i < totalCells; i++) {
    if (padMask[i] === 1) padCellCount++;
  }

  // If default corner pads covered every occupied cell (tiny layout), keep only one pad
  if (!options?.padLocations?.length && padCellCount === occupiedCellCount && occupiedCellCount > 1) {
    padMask.fill(0);
    const firstPad = findNearestCell(0, 0, cols, rows, occupiedMask);
    if (firstPad >= 0) {
      padMask[firstPad] = 1;
      padCellCount = 1;
    }
  }

  // BFS from pads to identify electrically connected cells (avoids singular/divergent floating islands)
  const bfsQueue = new Int32Array(totalCells);
  let qHead = 0;
  let qTail = 0;
  for (let i = 0; i < totalCells; i++) {
    if (padMask[i] === 1) {
      connectedMask[i] = 1;
      bfsQueue[qTail++] = i;
    }
  }

  while (qHead < qTail) {
    const curr = bfsQueue[qHead++]!;
    const r = Math.floor(curr / cols);
    const c = curr - r * cols;
    if (c > 0) {
      const n = curr - 1;
      if (occupiedMask[n] === 1 && connectedMask[n] === 0) {
        connectedMask[n] = 1;
        bfsQueue[qTail++] = n;
      }
    }
    if (c + 1 < cols) {
      const n = curr + 1;
      if (occupiedMask[n] === 1 && connectedMask[n] === 0) {
        connectedMask[n] = 1;
        bfsQueue[qTail++] = n;
      }
    }
    if (r > 0) {
      const n = curr - cols;
      if (occupiedMask[n] === 1 && connectedMask[n] === 0) {
        connectedMask[n] = 1;
        bfsQueue[qTail++] = n;
      }
    }
    if (r + 1 < rows) {
      const n = curr + cols;
      if (occupiedMask[n] === 1 && connectedMask[n] === 0) {
        connectedMask[n] = 1;
        bfsQueue[qTail++] = n;
      }
    }
  }

  let connectedCellCount = 0;
  let nonPadConnectedCount = 0;
  for (let i = 0; i < totalCells; i++) {
    if (connectedMask[i] === 1) {
      connectedCellCount++;
      if (padMask[i] === 0) nonPadConnectedCount++;
    }
  }
  const disconnectedCellCount = occupiedCellCount - connectedCellCount;

  // Distribute current sinks across connected non-pad cells
  const sinkCurrentA = new Float64Array(totalCells);
  let totalCurrentA = 0;
  if (options?.currentSinks && options.currentSinks.length > 0) {
    for (const sink of options.currentSinks) {
      const tc = clamp(sink.xNorm, 0, 1) * (cols - 1);
      const tr = clamp(sink.yNorm, 0, 1) * (rows - 1);
      const target =
        nonPadConnectedCount > 0
          ? findNearestCell(tc, tr, cols, rows, connectedMask, padMask)
          : findNearestCell(tc, tr, cols, rows, connectedMask);
      if (target >= 0 && sink.currentA > 0) {
        sinkCurrentA[target] = sinkCurrentA[target]! + sink.currentA;
        totalCurrentA += sink.currentA;
      }
    }
  } else {
    totalCurrentA = Math.max(0, options?.totalCurrentA ?? 0.01);
    if (nonPadConnectedCount > 0 && totalCurrentA > 0) {
      const perCell = totalCurrentA / nonPadConnectedCount;
      for (let i = 0; i < totalCells; i++) {
        if (connectedMask[i] === 1 && padMask[i] === 0) {
          sinkCurrentA[i] = perCell;
        }
      }
    }
  }

  // Precompute finite-volume edge conductances (harmonic mean sheet conductance * cell aspect)
  const gLeft = new Float64Array(totalCells);
  const gRight = new Float64Array(totalCells);
  const gDown = new Float64Array(totalCells);
  const gUp = new Float64Array(totalCells);
  const gInvSum = new Float64Array(totalCells);

  const aspectX = cellHeightUm / cellWidthUm;
  const aspectY = cellWidthUm / cellHeightUm;

  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const idx = rowOff + c;
      if (connectedMask[idx] !== 1 || padMask[idx] === 1) continue;
      const g0 = sheetCond[idx]!;
      let sum = 0;

      if (c > 0 && connectedMask[idx - 1] === 1) {
        const gn = sheetCond[idx - 1]!;
        const g = ((2 * g0 * gn) / (g0 + gn)) * aspectX;
        gLeft[idx] = g;
        sum += g;
      }
      if (c + 1 < cols && connectedMask[idx + 1] === 1) {
        const gn = sheetCond[idx + 1]!;
        const g = ((2 * g0 * gn) / (g0 + gn)) * aspectX;
        gRight[idx] = g;
        sum += g;
      }
      if (r > 0 && connectedMask[idx - cols] === 1) {
        const gn = sheetCond[idx - cols]!;
        const g = ((2 * g0 * gn) / (g0 + gn)) * aspectY;
        gDown[idx] = g;
        sum += g;
      }
      if (r + 1 < rows && connectedMask[idx + cols] === 1) {
        const gn = sheetCond[idx + cols]!;
        const g = ((2 * g0 * gn) / (g0 + gn)) * aspectY;
        gUp[idx] = g;
        sum += g;
      }

      if (sum > 0) {
        gInvSum[idx] = 1 / sum;
      }
    }
  }

  // Solve G u = i directly in IR-drop coordinates (u = vddVolts - V, u = 0 at pads)
  // to avoid floating-point cancellation against vddVolts.
  let iterations = 0;
  let converged = nonPadConnectedCount === 0;
  for (let iter = 1; iter <= maxIterations && !converged; iter++) {
    iterations = iter;
    let maxDelta = 0;
    let currentMaxDrop = 0;

    for (let r = 0; r < rows; r++) {
      const rowOff = r * cols;
      for (let c = 0; c < cols; c++) {
        const idx = rowOff + c;
        if (connectedMask[idx] !== 1 || padMask[idx] === 1) continue;
        const invSum = gInvSum[idx]!;
        if (invSum === 0) continue;

        let neighborSum = sinkCurrentA[idx]!;
        if (c > 0) neighborSum += gLeft[idx]! * irDropGrid[idx - 1]!;
        if (c + 1 < cols) neighborSum += gRight[idx]! * irDropGrid[idx + 1]!;
        if (r > 0) neighborSum += gDown[idx]! * irDropGrid[idx - cols]!;
        if (r + 1 < rows) neighborSum += gUp[idx]! * irDropGrid[idx + cols]!;

        const uOld = irDropGrid[idx]!;
        const uStar = neighborSum * invSum;
        const uNew = (1 - omega) * uOld + omega * uStar;
        irDropGrid[idx] = uNew;

        const delta = Math.abs(uNew - uOld);
        if (delta > maxDelta) maxDelta = delta;
        if (uNew > currentMaxDrop) currentMaxDrop = uNew;
      }
    }

    // Require both absolute tolerance and relative step precision (4e-5 of peak drop)
    const effectiveTol = Math.min(tolerance, Math.max(1e-12, currentMaxDrop * 4e-5));
    if (maxDelta < effectiveTol) {
      converged = true;
    }
  }

  // Reconstruct node voltages and compute residual, IR-drop stats, and current density J = |grad V| / (Rs * t)
  let maxResidualVolts = 0;
  let maxIrDropVolts = 0;
  let irDropSum = 0;
  let minVoltageVolts = vddVolts;
  let maxCurrentDensityAPerUm2 = 0;
  let peakDropCell: { col: number; row: number } | null = null;

  for (let i = 0; i < totalCells; i++) {
    if (connectedMask[i] === 1) {
      voltageGrid[i] = vddVolts - irDropGrid[i]!;
    }
  }

  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const idx = rowOff + c;
      if (connectedMask[idx] !== 1) continue;

      const drop = irDropGrid[idx]!;
      const v = voltageGrid[idx]!;

      if (v < minVoltageVolts) minVoltageVolts = v;
      if (drop >= maxIrDropVolts) {
        maxIrDropVolts = drop;
        peakDropCell = { col: c, row: r };
      }

      if (padMask[idx] === 0) {
        irDropSum += drop;
        const invSum = gInvSum[idx]!;
        if (invSum > 0) {
          let neighborSum = sinkCurrentA[idx]!;
          if (c > 0) neighborSum += gLeft[idx]! * irDropGrid[idx - 1]!;
          if (c + 1 < cols) neighborSum += gRight[idx]! * irDropGrid[idx + 1]!;
          if (r > 0) neighborSum += gDown[idx]! * irDropGrid[idx - cols]!;
          if (r + 1 < rows) neighborSum += gUp[idx]! * irDropGrid[idx + cols]!;
          const residual = Math.abs(drop - neighborSum * invSum);
          if (residual > maxResidualVolts) maxResidualVolts = residual;
        }
      }

      const hasLeft = c > 0 && connectedMask[idx - 1] === 1;
      const hasRight = c + 1 < cols && connectedMask[idx + 1] === 1;
      let dVdx = 0;
      if (hasLeft && hasRight) {
        dVdx = (voltageGrid[idx + 1]! - voltageGrid[idx - 1]!) / (2 * cellWidthUm);
      } else if (hasRight) {
        dVdx = (voltageGrid[idx + 1]! - v) / cellWidthUm;
      } else if (hasLeft) {
        dVdx = (v - voltageGrid[idx - 1]!) / cellWidthUm;
      }

      const hasDown = r > 0 && connectedMask[idx - cols] === 1;
      const hasUp = r + 1 < rows && connectedMask[idx + cols] === 1;
      let dVdy = 0;
      if (hasDown && hasUp) {
        dVdy = (voltageGrid[idx + cols]! - voltageGrid[idx - cols]!) / (2 * cellHeightUm);
      } else if (hasUp) {
        dVdy = (voltageGrid[idx + cols]! - v) / cellHeightUm;
      } else if (hasDown) {
        dVdy = (v - voltageGrid[idx - cols]!) / cellHeightUm;
      }

      const gradV = Math.hypot(dVdx, dVdy);
      const tEff = Math.max(thicknessSum[idx]!, 1e-6);
      const j = (gradV * sheetCond[idx]!) / tEff;
      currentDensityGrid[idx] = j;
      if (j > maxCurrentDensityAPerUm2) {
        maxCurrentDensityAPerUm2 = j;
      }
    }
  }

  const avgIrDropVolts = nonPadConnectedCount > 0 ? irDropSum / nonPadConnectedCount : 0;
  const maxIrDropPercent = vddVolts > 0 ? (maxIrDropVolts / vddVolts) * 100 : 0;

  return {
    topStructure: flat.topStructure,
    layers: targetLayers,
    bboxUm,
    cols,
    rows,
    cellWidthUm,
    cellHeightUm,
    vddVolts,
    totalCurrentA,
    occupiedMask,
    padMask,
    connectedMask,
    voltageGrid,
    irDropGrid,
    currentDensityGrid,
    maxIrDropVolts,
    maxIrDropPercent,
    avgIrDropVolts,
    minVoltageVolts,
    maxCurrentDensityAPerUm2,
    peakDropCell,
    occupiedCellCount,
    padCellCount,
    disconnectedCellCount,
    iterations,
    converged,
    maxResidualVolts,
  };
}

function irDropRampColor(tNorm: number): string {
  const t = clamp(tNorm, 0, 1);
  // Blue (#2563eb) -> Cyan (#06b6d4) -> Yellow (#facc15) -> Red (#ef4444)
  const stops: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.0, 37, 99, 235],
    [0.33, 6, 182, 212],
    [0.66, 250, 204, 21],
    [1.0, 239, 68, 68],
  ];

  let lo = stops[0]!;
  let hi = stops[stops.length - 1]!;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    if (t >= a[0] && t <= b[0]) {
      lo = a;
      hi = b;
      break;
    }
  }

  const span = Math.max(hi[0] - lo[0], 1e-6);
  const f = (t - lo[0]) / span;
  const r = Math.round(lo[1] + (hi[1] - lo[1]) * f);
  const g = Math.round(lo[2] + (hi[2] - lo[2]) * f);
  const b = Math.round(lo[3] + (hi[3] - lo[3]) * f);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

function escapeXml(str: string): string {
  return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/**
 * Renders a dark-themed SVG IR-drop heatmap with a blue->cyan->yellow->red color scale,
 * color bar legend, pad markers, and peak drop annotation.
 */
export function renderIrDropHeatmapSvg(result: GdsiiIrDropResult, options?: GdsiiIrDropHeatmapSvgOptions): string {
  const widthPx = Math.max(320, Math.floor(options?.widthPx ?? 760));
  const heightPx = Math.max(260, Math.floor(options?.heightPx ?? 560));

  const marginLeft = 28;
  const marginTop = 64;
  const marginRight = 132;
  const marginBottom = 42;
  const plotW = Math.max(80, widthPx - marginLeft - marginRight);
  const plotH = Math.max(80, heightPx - marginTop - marginBottom);

  const cellW = plotW / result.cols;
  const cellH = plotH / result.rows;
  const maxDrop = Math.max(result.maxIrDropVolts, 1e-12);

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}" viewBox="0 0 ${widthPx} ${heightPx}">`,
  );
  lines.push(`<defs>`);
  lines.push(`  <linearGradient id="irDropScale" x1="0" y1="1" x2="0" y2="0">`);
  lines.push(`    <stop offset="0%" stop-color="#2563eb"/>`);
  lines.push(`    <stop offset="33%" stop-color="#06b6d4"/>`);
  lines.push(`    <stop offset="66%" stop-color="#facc15"/>`);
  lines.push(`    <stop offset="100%" stop-color="#ef4444"/>`);
  lines.push(`  </linearGradient>`);
  lines.push(`</defs>`);

  // Dark canvas & plot frame
  lines.push(`<rect x="0" y="0" width="${widthPx}" height="${heightPx}" fill="#0b1120"/>`);
  lines.push(
    `<rect x="${marginLeft}" y="${marginTop}" width="${plotW}" height="${plotH}" fill="#111827" stroke="#334155" stroke-width="1"/>`,
  );

  // Header & metrics
  const titleName = escapeXml(result.topStructure || "GDSII_PDN");
  const layerLabel = result.layers.length > 0 ? result.layers.map((l) => `L${l}`).join(", ") : "none";
  const maxMv = (result.maxIrDropVolts * 1e3).toFixed(3);
  const pctStr = result.maxIrDropPercent.toFixed(2);
  const jStr = result.maxCurrentDensityAPerUm2.toExponential(2);
  lines.push(
    `<text x="${marginLeft}" y="26" fill="#f8fafc" font-family="ui-sans-serif, system-ui, sans-serif" font-size="15" font-weight="600">PDN IR-Drop Heatmap — ${titleName} (${layerLabel})</text>`,
  );
  lines.push(
    `<text x="${marginLeft}" y="46" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">VDD=${result.vddVolts.toFixed(2)}V  I_tot=${result.totalCurrentA.toExponential(2)}A  MaxDrop=${maxMv}mV (${pctStr}%)  J_max=${jStr} A/um²</text>`,
  );

  // Heatmap cells (flipped Y so row 0 = bottom minY, row rows-1 = top maxY)
  lines.push(`<g data-layer="ir-drop-cells">`);
  for (let r = 0; r < result.rows; r++) {
    const sy = marginTop + (result.rows - 1 - r) * cellH;
    const rowOff = r * result.cols;
    let c = 0;
    while (c < result.cols) {
      const idx = rowOff + c;
      if (result.occupiedMask[idx] !== 1) {
        c++;
        continue;
      }
      const color =
        result.connectedMask[idx] === 1 ? irDropRampColor((result.irDropGrid[idx] ?? 0) / maxDrop) : "#475569";

      // Run-length merge horizontally identical colors for compact SVG output
      let runEnd = c + 1;
      while (runEnd < result.cols) {
        const nIdx = rowOff + runEnd;
        if (result.occupiedMask[nIdx] !== 1) break;
        const nColor =
          result.connectedMask[nIdx] === 1 ? irDropRampColor((result.irDropGrid[nIdx] ?? 0) / maxDrop) : "#475569";
        if (nColor !== color) break;
        runEnd++;
      }

      const sx = marginLeft + c * cellW;
      const rw = (runEnd - c) * cellW + 0.3;
      const rh = cellH + 0.3;
      lines.push(
        `  <rect x="${sx.toFixed(2)}" y="${sy.toFixed(2)}" width="${rw.toFixed(2)}" height="${rh.toFixed(2)}" fill="${color}"/>`,
      );
      c = runEnd;
    }
  }
  lines.push(`</g>`);

  // VDD pad indicators
  lines.push(`<g data-layer="vdd-pads">`);
  const padMarkR = Math.max(2, Math.min(cellW, cellH) * 0.32);
  for (let r = 0; r < result.rows; r++) {
    const cy = marginTop + (result.rows - 1 - r + 0.5) * cellH;
    const rowOff = r * result.cols;
    for (let c = 0; c < result.cols; c++) {
      if (result.padMask[rowOff + c] !== 1) continue;
      const cx = marginLeft + (c + 0.5) * cellW;
      lines.push(
        `  <circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${padMarkR.toFixed(2)}" fill="#f8fafc" stroke="#0f172a" stroke-width="1"/>`,
      );
    }
  }
  lines.push(`</g>`);

  // Peak IR drop annotation
  if (result.peakDropCell && result.occupiedCellCount > 0) {
    const px = marginLeft + (result.peakDropCell.col + 0.5) * cellW;
    const py = marginTop + (result.rows - 1 - result.peakDropCell.row + 0.5) * cellH;
    const labelRight = px < marginLeft + plotW * 0.65;
    const tx = labelRight ? px + 10 : px - 10;
    const anchor = labelRight ? "start" : "end";
    const ty = clamp(py - 8, marginTop + 14, marginTop + plotH - 6);

    lines.push(`<g data-layer="peak-annotation">`);
    lines.push(
      `  <circle cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" r="6" fill="none" stroke="#ffffff" stroke-width="1.5"/>`,
    );
    lines.push(
      `  <line x1="${(px - 9).toFixed(2)}" y1="${py.toFixed(2)}" x2="${(px + 9).toFixed(2)}" y2="${py.toFixed(2)}" stroke="#ffffff" stroke-width="1.2"/>`,
    );
    lines.push(
      `  <line x1="${px.toFixed(2)}" y1="${(py - 9).toFixed(2)}" x2="${px.toFixed(2)}" y2="${(py + 9).toFixed(2)}" stroke="#ffffff" stroke-width="1.2"/>`,
    );
    lines.push(
      `  <text x="${tx.toFixed(2)}" y="${ty.toFixed(2)}" text-anchor="${anchor}" fill="#ffffff" font-family="ui-monospace, monospace" font-size="11" font-weight="600">Peak: ${maxMv} mV</text>`,
    );
    lines.push(`</g>`);
  }

  // Color bar legend
  const barX = marginLeft + plotW + 24;
  const barY = marginTop + 12;
  const barW = 18;
  const barH = Math.max(60, plotH - 24);
  lines.push(`<g data-layer="legend">`);
  lines.push(
    `  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" fill="url(#irDropScale)" stroke="#475569" stroke-width="1"/>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${barY + 10}" fill="#f87171" font-family="ui-monospace, monospace" font-size="11">${maxMv} mV</text>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${(barY + barH * 0.5 + 4).toFixed(1)}" fill="#fde047" font-family="ui-monospace, monospace" font-size="11">${(result.maxIrDropVolts * 500).toFixed(3)} mV</text>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${barY + barH}" fill="#60a5fa" font-family="ui-monospace, monospace" font-size="11">0.000 mV</text>`,
  );
  lines.push(
    `  <text x="${barX}" y="${marginTop + 2}" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">IR Drop</text>`,
  );
  lines.push(`</g>`);

  // Footer dimensions
  if (result.bboxUm) {
    lines.push(
      `<text x="${marginLeft}" y="${heightPx - 14}" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Grid ${result.cols}x${result.rows}  Die=[${result.bboxUm.minX.toFixed(2)}, ${result.bboxUm.minY.toFixed(2)}]..[${result.bboxUm.maxX.toFixed(2)}, ${result.bboxUm.maxY.toFixed(2)}] um  Iters=${result.iterations} (${result.converged ? "converged" : "max-iter"})</text>`,
    );
  }

  lines.push(`</svg>`);
  return lines.join("\n") + "\n";
}

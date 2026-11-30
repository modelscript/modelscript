// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 2.5D/3D Electro-Thermal Finite-Volume Solver & Heatmap Renderer for `@modelscript/gdsii`.
 *
 * Discretizes a flattened GDSII die into a 3D multi-layer finite-volume thermal mesh
 * (silicon substrate + CMOS device/BEOL layers), assigns per-cell thermal conductivity
 * `k` (Si = 148, metal = 237, poly = 30, oxide dielectric = 1.4 W/m*K), injects
 * uniform or localized power dissipation on the active device layer, applies a bottom
 * heat-sink Robin convective boundary and weak top convective boundary, and solves
 * steady-state 3D heat conduction `nabla . (k nabla T) + q''' = 0` via SOR on
 * `Float64Array` buffers.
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

export interface GdsiiThermalPowerSource {
  /** Normalized X coordinate in [0..1] across the die bounding box. */
  xNorm: number;
  /** Normalized Y coordinate in [0..1] across the die bounding box. */
  yNorm: number;
  /** Dissipated power in Watts. */
  powerWatts: number;
}

export interface GdsiiThermalOptions extends GdsiiLowerOptions {
  /** CMOS process layer stack definitions (default: `DEFAULT_CMOS_LAYER_STACK`). */
  layerStack?: GdsiiLayerStackEntry[] | undefined;
  /** Grid columns along X (default: 32). */
  cols?: number | undefined;
  /** Grid rows along Y (default: 32). */
  rows?: number | undefined;
  /** Silicon substrate thickness in micrometers (default: 20). */
  substrateThicknessUm?: number | undefined;
  /** Ambient / heat-sink reference temperature in degrees Celsius (default: 25). */
  ambientC?: number | undefined;
  /** Bottom heat-sink convective heat transfer coefficient in W/(m^2*K) (default: 10000). */
  hSinkWPerM2K?: number | undefined;
  /** Top die surface weak convective coefficient in W/(m^2*K) (default: 10). */
  hTopWPerM2K?: number | undefined;
  /** Total uniform power dissipation in Watts when `powerSources` is omitted (default: 0.05). */
  totalPowerW?: number | undefined;
  /** Explicit localized power sources on the active device layer; overrides `totalPowerW`. */
  powerSources?: ReadonlyArray<GdsiiThermalPowerSource> | undefined;
  /** SOR relaxation factor in `(0, 2)` (default: 1.7). */
  omega?: number | undefined;
  /** Convergence tolerance in degrees Celsius (default: 1e-6). */
  tolerance?: number | undefined;
  /** Maximum SOR iterations (default: 2000). */
  maxIterations?: number | undefined;
}

export interface GdsiiThermalResult {
  topStructure: string;
  bboxUm: GdsiiBBox | null;
  cols: number;
  rows: number;
  numZLayers: number;
  zLayerNames: string[];
  cellWidthUm: number;
  cellHeightUm: number;
  ambientC: number;
  totalPowerW: number;
  hSinkWPerM2K: number;
  /** Steady-state temperature in deg-C on the active device 2D slice (`rows * cols`). */
  temperatureGrid: Float64Array;
  /** Injected power in Watts per cell on the active device 2D slice (`rows * cols`). */
  powerGrid: Float64Array;
  maxTempC: number;
  avgTempC: number;
  minTempC: number;
  hotspotCell: { col: number; row: number } | null;
  converged: boolean;
  iterations: number;
  maxResidualC: number;
}

export interface GdsiiThermalHeatmapSvgOptions {
  widthPx?: number | undefined;
  heightPx?: number | undefined;
}

const K_SILICON = 148.0;
const K_METAL = 237.0;
const K_POLY = 30.0;
const K_OXIDE = 1.4;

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

  const dx = cellMaxX - cellMinX;
  const dy = cellMaxY - cellMinY;
  for (let sy = 0; sy < 3; sy++) {
    const py = cellMinY + ((sy + 0.5) / 3) * dy;
    for (let sx = 0; sx < 3; sx++) {
      const px = cellMinX + ((sx + 0.5) / 3) * dx;
      if (pointInPolygon(px, py, poly.pointsUm)) return true;
    }
  }

  return (
    poly.bboxUm.maxX >= cellMinX &&
    poly.bboxUm.minX <= cellMaxX &&
    poly.bboxUm.maxY >= cellMinY &&
    poly.bboxUm.minY <= cellMaxY &&
    (poly.bboxUm.width < dx * 0.35 || poly.bboxUm.height < dy * 0.35)
  );
}

interface ThermalZLayerSpec {
  name: string;
  thicknessUm: number;
  backgroundK: number;
  layerConductivities: Array<{ layer: number; k: number }>;
}

function classifyStackEntryK(entry: GdsiiLayerStackEntry): number {
  const upper = entry.name.toUpperCase();
  if (upper.includes("POLY")) return K_POLY;
  if (upper.includes("NWELL") || upper.includes("ACTIVE") || upper.includes("DIFF") || upper.includes("SUB")) {
    return K_SILICON;
  }
  if (
    upper.includes("METAL") ||
    upper.includes("VIA") ||
    upper.includes("CONTACT") ||
    entry.sheetResistanceOhmSq <= 20
  ) {
    return K_METAL;
  }
  return K_OXIDE;
}

function buildZLayerSpecs(stack: readonly GdsiiLayerStackEntry[], substrateThicknessUm: number): ThermalZLayerSpec[] {
  const specs: ThermalZLayerSpec[] = [
    {
      name: "SUBSTRATE_SI",
      thicknessUm: Math.max(1, substrateThicknessUm),
      backgroundK: K_SILICON,
      layerConductivities: [],
    },
  ];

  // Active silicon surface / device layer (NWELL + ACTIVE) sits directly on bulk substrate
  const activeEntries = stack.filter((e) => {
    const upper = e.name.toUpperCase();
    return upper.includes("NWELL") || upper.includes("ACTIVE") || upper.includes("DIFF");
  });
  const nonActiveEntries = stack
    .filter((e) => !activeEntries.includes(e))
    .slice()
    .sort((a, b) => a.zMinUm - b.zMinUm);

  if (activeEntries.length > 0) {
    let maxThickness = 0.15;
    for (const e of activeEntries) {
      if (e.thicknessUm > maxThickness && e.zMinUm >= 0) maxThickness = e.thicknessUm;
    }
    specs.push({
      name: "ACTIVE_SI",
      thicknessUm: Math.max(0.05, maxThickness),
      backgroundK: K_SILICON,
      layerConductivities: activeEntries.map((e) => ({ layer: e.layer, k: classifyStackEntryK(e) })),
    });
  } else {
    specs.push({
      name: "ACTIVE_SI",
      thicknessUm: 0.2,
      backgroundK: K_SILICON,
      layerConductivities: [],
    });
  }

  for (const entry of nonActiveEntries) {
    specs.push({
      name: entry.name,
      thicknessUm: Math.max(0.05, entry.thicknessUm),
      backgroundK: K_OXIDE,
      layerConductivities: [{ layer: entry.layer, k: classifyStackEntryK(entry) }],
    });
  }

  return specs;
}

function rasterizeLayerMask(
  polygons: readonly GdsiiFlatPolygon[],
  bboxUm: GdsiiBBox,
  cols: number,
  rows: number,
  cellWidthUm: number,
  cellHeightUm: number,
  outMask: Uint8Array,
): void {
  outMask.fill(0);
  for (const poly of polygons) {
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
        if (outMask[idx] === 1) continue;
        const x0 = bboxUm.minX + c * cellWidthUm;
        const x1 = x0 + cellWidthUm;
        if (cellIntersectsPolygon(x0, y0, x1, y1, poly, thinFeature)) {
          outMask[idx] = 1;
        }
      }
    }
  }
}

/**
 * Solves steady-state 3D multi-layer heat conduction for a `GdsiiLibrary` using
 * a finite-volume grid and Successive Over-Relaxation (SOR) on `Float64Array` buffers.
 */
export function solveGdsiiThermal(library: GdsiiLibrary, options?: GdsiiThermalOptions): GdsiiThermalResult {
  const flat = lowerGdsiiToGeometry(library, options);
  const stack = options?.layerStack ?? DEFAULT_CMOS_LAYER_STACK;
  const cols = Math.max(2, Math.floor(options?.cols ?? 32));
  const rows = Math.max(2, Math.floor(options?.rows ?? 32));
  const sliceSize = cols * rows;
  const ambientC = options?.ambientC ?? 25;
  const hSinkWPerM2K = Math.max(1e-3, options?.hSinkWPerM2K ?? 10000);
  const hTopWPerM2K = Math.max(0, options?.hTopWPerM2K ?? 10);
  const substrateThicknessUm = Math.max(1, options?.substrateThicknessUm ?? 20);
  const omega = clamp(options?.omega ?? 1.7, 0.1, 1.95);
  const tolerance = Math.max(1e-12, options?.tolerance ?? 1e-6);
  const maxIterations = Math.max(1, Math.floor(options?.maxIterations ?? 2000));

  const zSpecs = buildZLayerSpecs(stack, substrateThicknessUm);
  const numZLayers = zSpecs.length;
  const zLayerNames = zSpecs.map((s) => s.name);
  const activeZ = numZLayers > 1 ? 1 : 0;

  let bboxUm: GdsiiBBox | null = flat.bboxUm;
  if (!bboxUm) {
    for (const poly of flat.polygons) {
      bboxUm = mergeBBox(bboxUm, poly.bboxUm);
    }
  }

  const temperatureGrid = new Float64Array(sliceSize);
  const powerGrid = new Float64Array(sliceSize);
  temperatureGrid.fill(ambientC);

  if (!bboxUm || flat.polygons.length === 0) {
    return {
      topStructure: flat.topStructure,
      bboxUm: null,
      cols,
      rows,
      numZLayers,
      zLayerNames,
      cellWidthUm: 1,
      cellHeightUm: 1,
      ambientC,
      totalPowerW: options?.totalPowerW ?? 0.05,
      hSinkWPerM2K,
      temperatureGrid,
      powerGrid,
      maxTempC: ambientC,
      avgTempC: ambientC,
      minTempC: ambientC,
      hotspotCell: null,
      converged: true,
      iterations: 0,
      maxResidualC: 0,
    };
  }

  const widthUm = Math.max(bboxUm.width, 0.1);
  const heightUm = Math.max(bboxUm.height, 0.1);
  const cellWidthUm = widthUm / cols;
  const cellHeightUm = heightUm / rows;
  const dxM = cellWidthUm * 1e-6;
  const dyM = cellHeightUm * 1e-6;
  const areaXY = dxM * dyM;

  // Populate 3D thermal conductivity array k[z * sliceSize + r * cols + c]
  const totalNodes = numZLayers * sliceSize;
  const k3d = new Float64Array(totalNodes);
  const maskBuf = new Uint8Array(sliceSize);

  const polysByLayer = new Map<number, GdsiiFlatPolygon[]>();
  for (const poly of flat.polygons) {
    if (poly.areaUm2 <= 0) continue;
    let list = polysByLayer.get(poly.layer);
    if (!list) {
      list = [];
      polysByLayer.set(poly.layer, list);
    }
    list.push(poly);
  }

  for (let z = 0; z < numZLayers; z++) {
    const spec = zSpecs[z]!;
    const zOff = z * sliceSize;
    k3d.fill(spec.backgroundK, zOff, zOff + sliceSize);
    for (const lc of spec.layerConductivities) {
      const layerPolys = polysByLayer.get(lc.layer);
      if (!layerPolys || layerPolys.length === 0) continue;
      rasterizeLayerMask(layerPolys, bboxUm, cols, rows, cellWidthUm, cellHeightUm, maskBuf);
      for (let i = 0; i < sliceSize; i++) {
        if (maskBuf[i] === 1) {
          k3d[zOff + i] = lc.k;
        }
      }
    }
  }

  // Inject heat power onto the active device layer (z = activeZ)
  let totalPowerW = 0;
  if (options?.powerSources && options.powerSources.length > 0) {
    for (const src of options.powerSources) {
      if (src.powerWatts <= 0) continue;
      const col = clamp(Math.round(clamp(src.xNorm, 0, 1) * (cols - 1)), 0, cols - 1);
      const row = clamp(Math.round(clamp(src.yNorm, 0, 1) * (rows - 1)), 0, rows - 1);
      const idx = row * cols + col;
      powerGrid[idx] = (powerGrid[idx] ?? 0) + src.powerWatts;
      totalPowerW += src.powerWatts;
    }
  } else {
    totalPowerW = Math.max(0, options?.totalPowerW ?? 0.05);
    if (totalPowerW > 0) {
      const perCellPower = totalPowerW / sliceSize;
      powerGrid.fill(perCellPower);
    }
  }

  if (totalPowerW <= 0) {
    return {
      topStructure: flat.topStructure,
      bboxUm,
      cols,
      rows,
      numZLayers,
      zLayerNames,
      cellWidthUm,
      cellHeightUm,
      ambientC,
      totalPowerW: 0,
      hSinkWPerM2K,
      temperatureGrid,
      powerGrid,
      maxTempC: ambientC,
      avgTempC: ambientC,
      minTempC: ambientC,
      hotspotCell: { col: 0, row: 0 },
      converged: true,
      iterations: 0,
      maxResidualC: 0,
    };
  }

  // Precompute 3D finite-volume edge conductances (W/K)
  const gLeft = new Float64Array(totalNodes);
  const gRight = new Float64Array(totalNodes);
  const gDown = new Float64Array(totalNodes);
  const gUp = new Float64Array(totalNodes);
  const gZBelow = new Float64Array(totalNodes);
  const gZAbove = new Float64Array(totalNodes);
  const gInvSum = new Float64Array(totalNodes);

  const dzM = new Float64Array(numZLayers);
  for (let z = 0; z < numZLayers; z++) {
    dzM[z] = zSpecs[z]!.thicknessUm * 1e-6;
  }

  const gSinkSlice = new Float64Array(sliceSize);
  const gTopSlice = new Float64Array(sliceSize);
  let totalBoundaryCond = 0;

  for (let z = 0; z < numZLayers; z++) {
    const zOff = z * sliceSize;
    const dz = dzM[z]!;
    const areaX = dyM * dz;
    const areaY = dxM * dz;

    for (let r = 0; r < rows; r++) {
      const rowOff = zOff + r * cols;
      for (let c = 0; c < cols; c++) {
        const idx = rowOff + c;
        const k0 = k3d[idx]!;
        let sum = 0;

        if (c > 0) {
          const kn = k3d[idx - 1]!;
          const g = ((2 * k0 * kn) / (k0 + kn)) * (areaX / dxM);
          gLeft[idx] = g;
          sum += g;
        }
        if (c + 1 < cols) {
          const kn = k3d[idx + 1]!;
          const g = ((2 * k0 * kn) / (k0 + kn)) * (areaX / dxM);
          gRight[idx] = g;
          sum += g;
        }
        if (r > 0) {
          const kn = k3d[idx - cols]!;
          const g = ((2 * k0 * kn) / (k0 + kn)) * (areaY / dyM);
          gDown[idx] = g;
          sum += g;
        }
        if (r + 1 < rows) {
          const kn = k3d[idx + cols]!;
          const g = ((2 * k0 * kn) / (k0 + kn)) * (areaY / dyM);
          gUp[idx] = g;
          sum += g;
        }

        if (z > 0) {
          const kb = k3d[idx - sliceSize]!;
          const g = areaXY / (dz / (2 * k0) + dzM[z - 1]! / (2 * kb));
          gZBelow[idx] = g;
          sum += g;
        } else {
          // Bottom substrate Robin heat-sink boundary
          const gSink = areaXY / (dz / (2 * k0) + 1 / hSinkWPerM2K);
          gSinkSlice[r * cols + c] = gSink;
          sum += gSink;
          totalBoundaryCond += gSink;
        }

        if (z + 1 < numZLayers) {
          const ka = k3d[idx + sliceSize]!;
          const g = areaXY / (dz / (2 * k0) + dzM[z + 1]! / (2 * ka));
          gZAbove[idx] = g;
          sum += g;
        } else if (hTopWPerM2K > 0) {
          // Top die surface weak convective boundary
          const gTop = areaXY / (dz / (2 * k0) + 1 / hTopWPerM2K);
          gTopSlice[r * cols + c] = gTop;
          sum += gTop;
          totalBoundaryCond += gTop;
        }

        if (sum > 0) {
          gInvSum[idx] = 1 / sum;
        }
      }
    }
  }

  // Solve in excess temperature theta = T - ambientC to avoid cancellation and ensure linearity
  const theta = new Float64Array(totalNodes);
  const initialMeanTheta = totalBoundaryCond > 0 ? totalPowerW / totalBoundaryCond : 0;
  theta.fill(initialMeanTheta);

  const activeOff = activeZ * sliceSize;
  const topOff = (numZLayers - 1) * sliceSize;

  let iterations = 0;
  let converged = false;

  for (let iter = 1; iter <= maxIterations && !converged; iter++) {
    iterations = iter;
    let maxDelta = 0;
    let peakTheta = 0;

    for (let z = 0; z < numZLayers; z++) {
      const zOff = z * sliceSize;
      const isActive = z === activeZ;
      for (let r = 0; r < rows; r++) {
        const rowOff = zOff + r * cols;
        for (let c = 0; c < cols; c++) {
          const idx = rowOff + c;
          const invSum = gInvSum[idx]!;
          if (invSum === 0) continue;

          let rhs = isActive ? powerGrid[r * cols + c]! : 0;
          if (c > 0) rhs += gLeft[idx]! * theta[idx - 1]!;
          if (c + 1 < cols) rhs += gRight[idx]! * theta[idx + 1]!;
          if (r > 0) rhs += gDown[idx]! * theta[idx - cols]!;
          if (r + 1 < rows) rhs += gUp[idx]! * theta[idx + cols]!;
          if (z > 0) rhs += gZBelow[idx]! * theta[idx - sliceSize]!;
          if (z + 1 < numZLayers) rhs += gZAbove[idx]! * theta[idx + sliceSize]!;

          const oldVal = theta[idx]!;
          const star = rhs * invSum;
          const newVal = (1 - omega) * oldVal + omega * star;
          theta[idx] = newVal;

          const delta = Math.abs(newVal - oldVal);
          if (delta > maxDelta) maxDelta = delta;
          if (newVal > peakTheta) peakTheta = newVal;
        }
      }
    }

    // Coarse 1-DOF energy conservation projection every 8 iterations eliminates the slow
    // constant mode between internal conductances and the convective heat-sink boundary.
    if (iter % 8 === 0 && totalBoundaryCond > 0) {
      let qOut = 0;
      for (let i = 0; i < sliceSize; i++) {
        qOut += gSinkSlice[i]! * theta[i]! + gTopSlice[i]! * theta[topOff + i]!;
      }
      const shift = (totalPowerW - qOut) / totalBoundaryCond;
      if (Math.abs(shift) > 0) {
        for (let i = 0; i < totalNodes; i++) {
          theta[i] = theta[i]! + shift;
        }
        peakTheta += shift;
      }
    }

    const effectiveTol = Math.min(tolerance, Math.max(1e-12, peakTheta * 1e-6));
    if (iter >= 4 && maxDelta < effectiveTol) {
      // Check actual 3D PDE residual on active slice before declaring convergence
      let checkRes = 0;
      for (let r = 0; r < rows; r++) {
        const rowOff = activeOff + r * cols;
        for (let c = 0; c < cols; c++) {
          const idx = rowOff + c;
          const invSum = gInvSum[idx]!;
          if (invSum === 0) continue;
          let rhs = powerGrid[r * cols + c]!;
          if (c > 0) rhs += gLeft[idx]! * theta[idx - 1]!;
          if (c + 1 < cols) rhs += gRight[idx]! * theta[idx + 1]!;
          if (r > 0) rhs += gDown[idx]! * theta[idx - cols]!;
          if (r + 1 < rows) rhs += gUp[idx]! * theta[idx + cols]!;
          if (activeZ > 0) rhs += gZBelow[idx]! * theta[idx - sliceSize]!;
          if (activeZ + 1 < numZLayers) rhs += gZAbove[idx]! * theta[idx + sliceSize]!;
          const res = Math.abs(theta[idx]! - rhs * invSum);
          if (res > checkRes) checkRes = res;
        }
      }
      if (checkRes < effectiveTol * 5) {
        converged = true;
      }
    }
  }

  // Extract active-layer temperatures and full 3D residual statistics
  let maxResidualC = 0;
  for (let z = 0; z < numZLayers; z++) {
    const zOff = z * sliceSize;
    const isActive = z === activeZ;
    for (let r = 0; r < rows; r++) {
      const rowOff = zOff + r * cols;
      for (let c = 0; c < cols; c++) {
        const idx = rowOff + c;
        const invSum = gInvSum[idx]!;
        if (invSum === 0) continue;
        let rhs = isActive ? powerGrid[r * cols + c]! : 0;
        if (c > 0) rhs += gLeft[idx]! * theta[idx - 1]!;
        if (c + 1 < cols) rhs += gRight[idx]! * theta[idx + 1]!;
        if (r > 0) rhs += gDown[idx]! * theta[idx - cols]!;
        if (r + 1 < rows) rhs += gUp[idx]! * theta[idx + cols]!;
        if (z > 0) rhs += gZBelow[idx]! * theta[idx - sliceSize]!;
        if (z + 1 < numZLayers) rhs += gZAbove[idx]! * theta[idx + sliceSize]!;
        const res = Math.abs(theta[idx]! - rhs * invSum);
        if (res > maxResidualC) maxResidualC = res;
      }
    }
  }

  let maxTempC = -Infinity;
  let minTempC = Infinity;
  let tempSum = 0;
  let hotspotCell: { col: number; row: number } | null = null;

  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const idx = rowOff + c;
      const tC = ambientC + theta[activeOff + idx]!;
      temperatureGrid[idx] = tC;
      tempSum += tC;
      if (tC > maxTempC) {
        maxTempC = tC;
        hotspotCell = { col: c, row: r };
      }
      if (tC < minTempC) {
        minTempC = tC;
      }
    }
  }

  const avgTempC = sliceSize > 0 ? tempSum / sliceSize : ambientC;

  return {
    topStructure: flat.topStructure,
    bboxUm,
    cols,
    rows,
    numZLayers,
    zLayerNames,
    cellWidthUm,
    cellHeightUm,
    ambientC,
    totalPowerW,
    hSinkWPerM2K,
    temperatureGrid,
    powerGrid,
    maxTempC,
    avgTempC,
    minTempC,
    hotspotCell,
    converged,
    iterations,
    maxResidualC,
  };
}

function infernoRampColor(tNorm: number): string {
  const t = clamp(tNorm, 0, 1);
  // Inferno/Ironbow palette: near-black -> indigo -> magenta-red -> bright orange -> pale yellow
  const stops: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.0, 13, 8, 135],
    [0.25, 114, 1, 168],
    [0.5, 189, 55, 134],
    [0.75, 251, 159, 58],
    [1.0, 252, 255, 164],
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

function formatTempC(tempC: number): string {
  if (Math.abs(tempC) >= 1000) return tempC.toFixed(1);
  return tempC.toFixed(2);
}

/**
 * Renders a dark-themed inferno/ironbow SVG thermal heatmap with deg-C legend
 * and peak temperature hotspot callout.
 */
export function renderThermalHeatmapSvg(result: GdsiiThermalResult, options?: GdsiiThermalHeatmapSvgOptions): string {
  const widthPx = Math.max(320, Math.floor(options?.widthPx ?? 760));
  const heightPx = Math.max(260, Math.floor(options?.heightPx ?? 560));

  const marginLeft = 28;
  const marginTop = 64;
  const marginRight = 136;
  const marginBottom = 42;
  const plotW = Math.max(80, widthPx - marginLeft - marginRight);
  const plotH = Math.max(80, heightPx - marginTop - marginBottom);

  const cellW = plotW / result.cols;
  const cellH = plotH / result.rows;
  const tMin = result.minTempC;
  const tMax = result.maxTempC;
  const tSpan = Math.max(tMax - tMin, 1e-9);

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}" viewBox="0 0 ${widthPx} ${heightPx}">`,
  );
  lines.push(`<defs>`);
  lines.push(`  <linearGradient id="thermalInfernoScale" x1="0" y1="1" x2="0" y2="0">`);
  lines.push(`    <stop offset="0%" stop-color="#0d0887"/>`);
  lines.push(`    <stop offset="25%" stop-color="#7201a8"/>`);
  lines.push(`    <stop offset="50%" stop-color="#bd3786"/>`);
  lines.push(`    <stop offset="75%" stop-color="#fb9f3a"/>`);
  lines.push(`    <stop offset="100%" stop-color="#fcffa4"/>`);
  lines.push(`  </linearGradient>`);
  lines.push(`</defs>`);

  // Dark background & plot frame
  lines.push(`<rect x="0" y="0" width="${widthPx}" height="${heightPx}" fill="#0b1120"/>`);
  lines.push(
    `<rect x="${marginLeft}" y="${marginTop}" width="${plotW}" height="${plotH}" fill="#111827" stroke="#334155" stroke-width="1"/>`,
  );

  // Header & thermal telemetry
  const titleName = escapeXml(result.topStructure || "GDSII_DIE");
  const powerMw = (result.totalPowerW * 1e3).toFixed(2);
  lines.push(
    `<text x="${marginLeft}" y="26" fill="#f8fafc" font-family="ui-sans-serif, system-ui, sans-serif" font-size="15" font-weight="600">3D Electro-Thermal Heatmap — ${titleName}</text>`,
  );
  lines.push(
    `<text x="${marginLeft}" y="46" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">T_amb=${result.ambientC.toFixed(1)}°C  P_tot=${powerMw}mW  T_max=${formatTempC(tMax)}°C  T_avg=${formatTempC(result.avgTempC)}°C  Z=${result.numZLayers} layers</text>`,
  );

  // Thermal grid cells (flipped Y so row 0 = minY bottom, row rows-1 = maxY top)
  lines.push(`<g data-layer="thermal-cells">`);
  for (let r = 0; r < result.rows; r++) {
    const sy = marginTop + (result.rows - 1 - r) * cellH;
    const rowOff = r * result.cols;
    let c = 0;
    while (c < result.cols) {
      const idx = rowOff + c;
      const color = infernoRampColor(((result.temperatureGrid[idx] ?? tMin) - tMin) / tSpan);

      let runEnd = c + 1;
      while (runEnd < result.cols) {
        const nIdx = rowOff + runEnd;
        const nColor = infernoRampColor(((result.temperatureGrid[nIdx] ?? tMin) - tMin) / tSpan);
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

  // Peak temperature hotspot callout
  if (result.hotspotCell) {
    const px = marginLeft + (result.hotspotCell.col + 0.5) * cellW;
    const py = marginTop + (result.rows - 1 - result.hotspotCell.row + 0.5) * cellH;
    const labelRight = px < marginLeft + plotW * 0.65;
    const tx = labelRight ? px + 10 : px - 10;
    const anchor = labelRight ? "start" : "end";
    const ty = clamp(py - 8, marginTop + 14, marginTop + plotH - 6);

    lines.push(`<g data-layer="hotspot-annotation">`);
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
      `  <text x="${tx.toFixed(2)}" y="${ty.toFixed(2)}" text-anchor="${anchor}" fill="#ffffff" font-family="ui-monospace, monospace" font-size="11" font-weight="600">Hotspot: ${formatTempC(tMax)} °C</text>`,
    );
    lines.push(`</g>`);
  }

  // Deg-C color bar legend
  const barX = marginLeft + plotW + 24;
  const barY = marginTop + 12;
  const barW = 18;
  const barH = Math.max(60, plotH - 24);
  const tMid = 0.5 * (tMin + tMax);
  lines.push(`<g data-layer="legend">`);
  lines.push(
    `  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" fill="url(#thermalInfernoScale)" stroke="#475569" stroke-width="1"/>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${barY + 10}" fill="#fcffa4" font-family="ui-monospace, monospace" font-size="11">${formatTempC(tMax)} °C</text>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${(barY + barH * 0.5 + 4).toFixed(1)}" fill="#fb9f3a" font-family="ui-monospace, monospace" font-size="11">${formatTempC(tMid)} °C</text>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${barY + barH}" fill="#a78bfa" font-family="ui-monospace, monospace" font-size="11">${formatTempC(tMin)} °C</text>`,
  );
  lines.push(
    `  <text x="${barX}" y="${marginTop + 2}" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">Temp (°C)</text>`,
  );
  lines.push(`</g>`);

  // Footer
  if (result.bboxUm) {
    lines.push(
      `<text x="${marginLeft}" y="${heightPx - 14}" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Grid ${result.cols}x${result.rows}x${result.numZLayers}  Die=[${result.bboxUm.minX.toFixed(2)}, ${result.bboxUm.minY.toFixed(2)}]..[${result.bboxUm.maxX.toFixed(2)}, ${result.bboxUm.maxY.toFixed(2)}] um  Iters=${result.iterations} (${result.converged ? "converged" : "max-iter"})</text>`,
    );
  }

  lines.push(`</svg>`);
  return lines.join("\n") + "\n";
}

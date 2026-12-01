// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports } from "@modelscript/runtime";
import type { MappedGateNetlist } from "../synth/synthesize.js";
import { ROW_HEIGHT_DB, SITE_WIDTH_DB, type StdCellMacro } from "./stdcells.js";

export interface CellRegionBox {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  strength: number;
}

export interface ElectrostaticPlacementContext {
  macros: readonly StdCellMacro[];
  ioPinPos: ReadonlyMap<string, { x: number; y: number }>;
  coreX0Db: number;
  coreY0Db: number;
  coreWidthDb: number;
  coreHeightDb: number;
  iterations?: number | undefined;
  warmStartCoords?: ReadonlyMap<string, { xDb: number; yDb: number }> | undefined;
  /** Optional per-cell soft floorplan region bounds (length = `netlist.cells.length`). */
  cellRegions?: ReadonlyArray<CellRegionBox | null> | undefined;
  /** Optional per-cell bit-slice / register-column target X coordinate (`NaN` = unconstrained). */
  bitSliceTargetX?: Float64Array | undefined;
  /** Optional per-cell horizontal bit-slice stripe target Y coordinate (`NaN` = unconstrained). */
  bitSliceTargetY?: Float64Array | undefined;
  checkCancelled?: (() => void) | undefined;
}

export interface ElectrostaticPlacementOutput {
  cx: Float64Array;
  cy: Float64Array;
  iterations: number;
  overflowRatio: number;
}

interface DctTable {
  cosTable: Float64Array;
  scale0: number;
  scaleK: number;
}

interface WasmDctContext {
  n: number;
  basePtr: number;
  rePtr: number;
  imPtr: number;
  memory: WebAssembly.Memory;
  fftRadix2: (rePtr: number, imPtr: number, n: number, inverse: number) => void;
  freeFn: (ptr: number) => void;
  cosT: Float64Array;
  sinT: Float64Array;
  scale0: number;
  scaleK: number;
  reView: Float64Array;
  imView: Float64Array;
}

interface PoissonScratch {
  rhs: Float64Array;
  tmp: Float64Array;
  spec: Float64Array;
  phi: Float64Array;
  ex: Float64Array;
  ey: Float64Array;
}

/**
 * Computes a 1D orthonormal Discrete Cosine Transform (DCT-II) or inverse (IDCT-II)
 * along a vector of length N. Used as fallback when WASM FFT is unavailable.
 */
function buildDctMatrices(n: number): DctTable {
  const cosTable = new Float64Array(n * n);
  for (let k = 0; k < n; k++) {
    for (let x = 0; x < n; x++) {
      cosTable[k * n + x] = Math.cos((Math.PI * k * (x + 0.5)) / n);
    }
  }
  return {
    cosTable,
    scale0: Math.sqrt(1 / n),
    scaleK: Math.sqrt(2 / n),
  };
}

interface WasmFftExportsShape {
  wasmFftRadix2?: unknown;
  memory?: unknown;
  atomicChunkAlloc?: unknown;
  atomicChunkFree?: unknown;
  alloc?: unknown;
  free?: unknown;
}

function tryCreateWasmDctContext(n: number): WasmDctContext | null {
  try {
    const raw = getDefaultWasmExports() as unknown as WasmFftExportsShape | null | undefined;
    if (!raw) return null;
    if (typeof raw.wasmFftRadix2 !== "function") return null;
    if (!(raw.memory instanceof WebAssembly.Memory)) return null;

    let allocFn: ((bytes: number) => number) | null = null;
    let freeFn: ((ptr: number) => void) | null = null;
    if (typeof raw.atomicChunkAlloc === "function" && typeof raw.atomicChunkFree === "function") {
      allocFn = raw.atomicChunkAlloc as (bytes: number) => number;
      freeFn = raw.atomicChunkFree as (ptr: number) => void;
    } else if (typeof raw.alloc === "function" && typeof raw.free === "function") {
      allocFn = raw.alloc as (bytes: number) => number;
      freeFn = raw.free as (ptr: number) => void;
    }
    if (!allocFn || !freeFn) return null;

    const bytesPerVec = n * 8;
    const basePtr = allocFn(bytesPerVec * 2);
    if (!Number.isFinite(basePtr) || basePtr <= 0) return null;

    const rePtr = basePtr;
    const imPtr = basePtr + bytesPerVec;
    const memory = raw.memory;
    const cosT = new Float64Array(n);
    const sinT = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const theta = (Math.PI * k) / (2 * n);
      cosT[k] = Math.cos(theta);
      sinT[k] = Math.sin(theta);
    }

    return {
      n,
      basePtr,
      rePtr,
      imPtr,
      memory,
      fftRadix2: raw.wasmFftRadix2 as (rePtr: number, imPtr: number, n: number, inverse: number) => void,
      freeFn,
      cosT,
      sinT,
      scale0: Math.sqrt(1 / n),
      scaleK: Math.sqrt(2 / n),
      reView: new Float64Array(memory.buffer, rePtr, n),
      imView: new Float64Array(memory.buffer, imPtr, n),
    };
  } catch {
    return null;
  }
}

function refreshWasmViews(ctx: WasmDctContext): void {
  if (ctx.reView.buffer !== ctx.memory.buffer) {
    ctx.reView = new Float64Array(ctx.memory.buffer, ctx.rePtr, ctx.n);
    ctx.imView = new Float64Array(ctx.memory.buffer, ctx.imPtr, ctx.n);
  }
}

/**
 * 1D orthonormal DCT-II in O(N log N) via Makhoul's N-point Radix-2 FFT in WASM linear memory.
 */
function wasmDct1dForward(
  ctx: WasmDctContext,
  src: Float64Array,
  srcOff: number,
  srcStride: number,
  dst: Float64Array,
  dstOff: number,
  dstStride: number,
): void {
  refreshWasmViews(ctx);
  const { n, reView, imView, cosT, sinT, scale0, scaleK } = ctx;
  const half = n >> 1;
  for (let m = 0; m < half; m++) {
    reView[m] = src[srcOff + (m << 1) * srcStride]!;
    reView[n - 1 - m] = src[srcOff + ((m << 1) + 1) * srcStride]!;
  }
  imView.fill(0);

  ctx.fftRadix2(ctx.rePtr, ctx.imPtr, n, 0);
  refreshWasmViews(ctx);
  const reOut = ctx.reView;
  const imOut = ctx.imView;

  for (let k = 0; k < n; k++) {
    const alpha = k === 0 ? scale0 : scaleK;
    const val = reOut[k]! * cosT[k]! + imOut[k]! * sinT[k]!;
    dst[dstOff + k * dstStride] = val * alpha;
  }
}

/**
 * 1D orthonormal IDCT-II (DCT-III) in O(N log N) via N-point Radix-2 IFFT in WASM linear memory.
 */
function wasmDct1dInverse(
  ctx: WasmDctContext,
  src: Float64Array,
  srcOff: number,
  srcStride: number,
  dst: Float64Array,
  dstOff: number,
  dstStride: number,
): void {
  refreshWasmViews(ctx);
  const { n, reView, imView, cosT, sinT, scale0, scaleK } = ctx;
  for (let k = 0; k < n; k++) {
    const alpha = k === 0 ? scale0 : scaleK;
    const a = n * src[srcOff + k * srcStride]! * alpha;
    reView[k] = a * cosT[k]!;
    imView[k] = a * sinT[k]!;
  }

  ctx.fftRadix2(ctx.rePtr, ctx.imPtr, n, 1);
  refreshWasmViews(ctx);
  const reOut = ctx.reView;

  const half = n >> 1;
  for (let m = 0; m < half; m++) {
    dst[dstOff + (m << 1) * dstStride] = reOut[m]!;
    dst[dstOff + ((m << 1) + 1) * dstStride] = reOut[n - 1 - m]!;
  }
}

/**
 * Solves the 2D Neumann Poisson equation `nabla^2 phi = -(rho - mean)` via separable DCT-II
 * (using O(N log N) WASM FFT when available, or O(N^2) matrix fallback) and extracts
 * smooth central-difference electrostatic field `(ex, ey) = -nabla phi`.
 */
function solvePoissonElectrostaticField(
  density: Float64Array,
  nx: number,
  ny: number,
  binW: number,
  binH: number,
  targetDensity: number,
  scratch: PoissonScratch,
  wasmDct: WasmDctContext | null,
  dctX: DctTable | null,
  dctY: DctTable | null,
): { ex: Float64Array; ey: Float64Array; overflowRatio: number } {
  const n = nx * ny;
  const { rhs, tmp, spec, phi, ex, ey } = scratch;
  let totalExcess = 0;
  let totalArea = 0;
  let sumDensity = 0;

  for (let i = 0; i < n; i++) {
    const d = density[i]!;
    sumDensity += d;
    totalArea += d;
    if (d > targetDensity) {
      totalExcess += d - targetDensity;
    }
  }
  const meanDensity = sumDensity / n;
  for (let i = 0; i < n; i++) {
    rhs[i] = density[i]! - meanDensity;
  }

  // Forward 2D DCT: X then Y
  if (wasmDct && nx === ny) {
    for (let y = 0; y < ny; y++) {
      wasmDct1dForward(wasmDct, rhs, y * nx, 1, tmp, y * nx, 1);
    }
    for (let kx = 0; kx < nx; kx++) {
      wasmDct1dForward(wasmDct, tmp, kx, nx, spec, kx, nx);
    }
  } else {
    const dx = dctX!;
    const dy = dctY!;
    for (let y = 0; y < ny; y++) {
      const rowOff = y * nx;
      for (let kx = 0; kx < nx; kx++) {
        let acc = 0;
        const cOff = kx * nx;
        for (let x = 0; x < nx; x++) {
          acc += rhs[rowOff + x]! * dx.cosTable[cOff + x]!;
        }
        tmp[rowOff + kx] = acc * (kx === 0 ? dx.scale0 : dx.scaleK);
      }
    }
    for (let kx = 0; kx < nx; kx++) {
      for (let ky = 0; ky < ny; ky++) {
        let acc = 0;
        const cOff = ky * ny;
        for (let y = 0; y < ny; y++) {
          acc += tmp[y * nx + kx]! * dy.cosTable[cOff + y]!;
        }
        spec[ky * nx + kx] = acc * (ky === 0 ? dy.scale0 : dy.scaleK);
      }
    }
  }

  // Spectral Poisson divisor: -((pi*kx/Lx)^2 + (pi*ky/Ly)^2)
  const lx = nx * binW;
  const ly = ny * binH;
  for (let ky = 0; ky < ny; ky++) {
    const wy = (Math.PI * ky) / ly;
    for (let kx = 0; kx < nx; kx++) {
      if (kx === 0 && ky === 0) {
        spec[0] = 0;
        continue;
      }
      const wx = (Math.PI * kx) / lx;
      const denom = wx * wx + wy * wy;
      spec[ky * nx + kx] = spec[ky * nx + kx]! / denom;
    }
  }

  // Inverse 2D DCT -> potential phi
  if (wasmDct && nx === ny) {
    for (let ky = 0; ky < ny; ky++) {
      wasmDct1dInverse(wasmDct, spec, ky * nx, 1, tmp, ky * nx, 1);
    }
    for (let x = 0; x < nx; x++) {
      wasmDct1dInverse(wasmDct, tmp, x, nx, phi, x, nx);
    }
  } else {
    const dx = dctX!;
    const dy = dctY!;
    for (let ky = 0; ky < ny; ky++) {
      const rowOff = ky * nx;
      for (let x = 0; x < nx; x++) {
        let acc = 0;
        for (let kx = 0; kx < nx; kx++) {
          const s = kx === 0 ? dx.scale0 : dx.scaleK;
          acc += spec[rowOff + kx]! * s * dx.cosTable[kx * nx + x]!;
        }
        tmp[rowOff + x] = acc;
      }
    }
    for (let x = 0; x < nx; x++) {
      for (let y = 0; y < ny; y++) {
        let acc = 0;
        for (let ky = 0; ky < ny; ky++) {
          const s = ky === 0 ? dy.scale0 : dy.scaleK;
          acc += tmp[ky * nx + x]! * s * dy.cosTable[ky * ny + y]!;
        }
        phi[y * nx + x] = acc;
      }
    }
  }

  // Central-difference gradient field: E = -grad(phi) pushes cells away from hot density peaks
  for (let y = 0; y < ny; y++) {
    const yPrev = Math.max(0, y - 1);
    const yNext = Math.min(ny - 1, y + 1);
    const dyDenom = Math.max(1, (yNext - yPrev) * binH);
    for (let x = 0; x < nx; x++) {
      const xPrev = Math.max(0, x - 1);
      const xNext = Math.min(nx - 1, x + 1);
      const dxDenom = Math.max(1, (xNext - xPrev) * binW);
      ex[y * nx + x] = -(phi[y * nx + xNext]! - phi[y * nx + xPrev]!) / dxDenom;
      ey[y * nx + x] = -(phi[yNext * nx + x]! - phi[yPrev * nx + x]!) / dyDenom;
    }
  }

  const overflowRatio = totalArea > 0 ? totalExcess / totalArea : 0;
  return { ex, ey, overflowRatio };
}

/**
 * High-scale ePlace / DREAMPlace-style analytical electrostatic global placer.
 * Solves the 2D Neumann Poisson density potential with Nesterov accelerated gradient updates
 * to spread >200 standard cells uniformly across the die before row legalization.
 */
export function runElectrostaticGlobalPlacement(
  netlist: MappedGateNetlist,
  ctx: ElectrostaticPlacementContext,
): ElectrostaticPlacementOutput {
  const numCells = netlist.cells.length;
  const cx = new Float64Array(numCells);
  const cy = new Float64Array(numCells);
  if (numCells === 0) {
    return { cx, cy, iterations: 0, overflowRatio: 0 };
  }

  const { macros, ioPinPos, coreX0Db, coreY0Db, coreWidthDb, coreHeightDb } = ctx;
  const rawGrid = Math.max(8, Math.ceil(Math.sqrt(numCells) * 1.25));
  let gridDim = 8;
  while (gridDim < 64 && gridDim < rawGrid) {
    gridDim <<= 1;
  }
  const nx = gridDim;
  const ny = gridDim;
  const binW = coreWidthDb / nx;
  const binH = coreHeightDb / ny;
  const binArea = binW * binH;

  // Build O(pins) CSR cell-to-net adjacency with deduplicated non-clock nets per cell
  // Exclude clockNet (handled later by CTS H-tree) and compute net degree to downweight huge fanout buses
  const clockNetName = netlist.clockNet ?? null;
  const netNameToId = new Map<string, number>();
  const cellNetStart = new Int32Array(numCells + 1);
  const flatCellNets: number[] = [];
  const cellSeen = new Set<number>();

  for (let i = 0; i < numCells; i++) {
    cellNetStart[i] = flatCellNets.length;
    cellSeen.clear();
    const c = netlist.cells[i]!;
    for (const net of Object.values(c.inputs)) {
      if (clockNetName && net === clockNetName) continue;
      let nid = netNameToId.get(net);
      if (nid === undefined) {
        nid = netNameToId.size;
        netNameToId.set(net, nid);
      }
      if (!cellSeen.has(nid)) {
        cellSeen.add(nid);
        flatCellNets.push(nid);
      }
    }
    for (const net of Object.values(c.outputs)) {
      if (clockNetName && net === clockNetName) continue;
      let nid = netNameToId.get(net);
      if (nid === undefined) {
        nid = netNameToId.size;
        netNameToId.set(net, nid);
      }
      if (!cellSeen.has(nid)) {
        cellSeen.add(nid);
        flatCellNets.push(nid);
      }
    }
  }
  cellNetStart[numCells] = flatCellNets.length;

  const numNets = netNameToId.size;
  const cellNetIds = Int32Array.from(flatCellNets);
  const netDegree = new Int32Array(numNets);
  for (let p = 0; p < cellNetIds.length; p++) {
    const nid = cellNetIds[p]!;
    netDegree[nid] = netDegree[nid]! + 1;
  }
  const netPinWeight = new Float64Array(numNets);
  for (let nid = 0; nid < numNets; nid++) {
    const d = netDegree[nid]!;
    // RePlAce/B2B-style edge weighting: keep local 2..6 pin nets strong, prevent huge broadcast nets from collapsing die
    netPinWeight[nid] = d > 8 ? 8 / d : 1;
  }
  const netIoSumX = new Float64Array(numNets);
  const netIoSumY = new Float64Array(numNets);
  const netIoWeight = new Float64Array(numNets);
  for (const [netName, nid] of netNameToId) {
    const io = ioPinPos.get(netName);
    if (io) {
      netIoSumX[nid] = io.x * 2;
      netIoSumY[nid] = io.y * 2;
      netIoWeight[nid] = 2;
    }
  }

  const netSumX = new Float64Array(numNets);
  const netSumY = new Float64Array(numNets);
  const netWeight = new Float64Array(numNets);

  // Check warm-start eligibility (>= 75% cell ID match)
  const warmMap = ctx.warmStartCoords;
  let matchedCount = 0;
  if (warmMap && warmMap.size > 0) {
    for (let i = 0; i < numCells; i++) {
      if (warmMap.has(netlist.cells[i]!.id)) {
        matchedCount += 1;
      }
    }
  }
  const hasWarmStart = warmMap !== undefined && matchedCount / numCells >= 0.75;

  const cxMid = coreX0Db + coreWidthDb * 0.5;
  const cyMid = coreY0Db + coreHeightDb * 0.5;
  const xPrev = new Float64Array(numCells);
  const yPrev = new Float64Array(numCells);

  if (hasWarmStart && warmMap) {
    const isMatched = new Uint8Array(numCells);
    netSumX.set(netIoSumX);
    netSumY.set(netIoSumY);
    netWeight.set(netIoWeight);

    for (let i = 0; i < numCells; i++) {
      const prior = warmMap.get(netlist.cells[i]!.id);
      if (prior) {
        isMatched[i] = 1;
        const halfW = macros[i]!.widthDb * 0.5;
        cx[i] = Math.max(coreX0Db + halfW, Math.min(coreX0Db + coreWidthDb - halfW, prior.xDb));
        cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - ROW_HEIGHT_DB, prior.yDb));
        const pStart = cellNetStart[i]!;
        const pEnd = cellNetStart[i + 1]!;
        for (let p = pStart; p < pEnd; p++) {
          const nid = cellNetIds[p]!;
          netSumX[nid] = netSumX[nid]! + cx[i]!;
          netSumY[nid] = netSumY[nid]! + cy[i]!;
          netWeight[nid] = netWeight[nid]! + 1;
        }
      }
    }

    for (let i = 0; i < numCells; i++) {
      if (isMatched[i]) continue;
      const pStart = cellNetStart[i]!;
      const pEnd = cellNetStart[i + 1]!;
      let sumX = 0;
      let sumY = 0;
      let count = 0;
      for (let p = pStart; p < pEnd; p++) {
        const nid = cellNetIds[p]!;
        const w = netWeight[nid]!;
        if (w > 0) {
          sumX += netSumX[nid]! / w;
          sumY += netSumY[nid]! / w;
          count += 1;
        }
      }
      const angle = i * 2.399963229728653;
      const jitterX = Math.cos(angle) * SITE_WIDTH_DB * 0.5;
      const jitterY = Math.sin(angle) * SITE_WIDTH_DB * 0.5;
      const baseX = count > 0 ? sumX / count : cxMid;
      const baseY = count > 0 ? sumY / count : cyMid;
      const halfW = macros[i]!.widthDb * 0.5;
      cx[i] = Math.max(coreX0Db + halfW, Math.min(coreX0Db + coreWidthDb - halfW, baseX + jitterX));
      cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - ROW_HEIGHT_DB, baseY + jitterY));
    }

    xPrev.set(cx);
    yPrev.set(cy);
  } else {
    // Deterministic initial spread inside assigned floorplan regions (or center) + 16 quadratic clustering sweeps
    // so strongly connected logic gates group together locally before Poisson density spreading
    const cellRegions = ctx.cellRegions;
    const bitSliceTargetX = ctx.bitSliceTargetX;
    const bitSliceTargetY = ctx.bitSliceTargetY;
    for (let i = 0; i < numCells; i++) {
      const angle = i * 2.399963229728653;
      const rad = Math.min(0.35, 0.08 + 0.25 * Math.sqrt((i + 0.5) / numCells));
      const reg = cellRegions?.[i] ?? null;
      const rxMid = reg ? (reg.x0 + reg.x1) * 0.5 : cxMid;
      const ryMid = reg ? (reg.y0 + reg.y1) * 0.5 : cyMid;
      const rxSpan = reg ? Math.max(SITE_WIDTH_DB * 2, reg.x1 - reg.x0) : coreWidthDb;
      const rySpan = reg ? Math.max(ROW_HEIGHT_DB, reg.y1 - reg.y0) : coreHeightDb;
      const sliceX = bitSliceTargetX ? bitSliceTargetX[i]! : Number.NaN;
      const sliceY = bitSliceTargetY ? bitSliceTargetY[i]! : Number.NaN;
      const baseX = Number.isFinite(sliceX) ? sliceX : rxMid;
      const baseY = Number.isFinite(sliceY) ? sliceY : ryMid;
      const x0 = baseX + Math.cos(angle) * rad * (Number.isFinite(sliceX) ? SITE_WIDTH_DB * 4 : rxSpan * 0.8);
      const y0 = baseY + Math.sin(angle) * rad * (Number.isFinite(sliceY) ? ROW_HEIGHT_DB * 0.8 : rySpan * 0.8);
      const halfW = macros[i]!.widthDb * 0.5;
      cx[i] = Math.max(coreX0Db + halfW, Math.min(coreX0Db + coreWidthDb - halfW, x0));
      cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - ROW_HEIGHT_DB, y0));
    }
    for (let q = 0; q < 16; q++) {
      netSumX.set(netIoSumX);
      netSumY.set(netIoSumY);
      netWeight.set(netIoWeight);
      for (let i = 0; i < numCells; i++) {
        const pStart = cellNetStart[i]!;
        const pEnd = cellNetStart[i + 1]!;
        const x = cx[i]!;
        const y = cy[i]!;
        for (let p = pStart; p < pEnd; p++) {
          const nid = cellNetIds[p]!;
          netSumX[nid] = netSumX[nid]! + x;
          netSumY[nid] = netSumY[nid]! + y;
          netWeight[nid] = netWeight[nid]! + 1;
        }
      }
      for (let i = 0; i < numCells; i++) {
        const pStart = cellNetStart[i]!;
        const pEnd = cellNetStart[i + 1]!;
        const curX = cx[i]!;
        const curY = cy[i]!;
        let sumX = 0;
        let sumY = 0;
        let wSum = 0;
        for (let p = pStart; p < pEnd; p++) {
          const nid = cellNetIds[p]!;
          const pw = netWeight[nid]! - 1;
          if (pw > 0) {
            const w = netPinWeight[nid]!;
            sumX += ((netSumX[nid]! - curX) / pw) * w;
            sumY += ((netSumY[nid]! - curY) / pw) * w;
            wSum += w;
          }
        }
        const halfW = macros[i]!.widthDb * 0.5;
        let nextX = wSum > 0 ? 0.25 * curX + 0.75 * (sumX / wSum) : curX;
        let nextY = wSum > 0 ? 0.25 * curY + 0.75 * (sumY / wSum) : curY;
        const reg = cellRegions?.[i] ?? null;
        if (reg) {
          const s = Math.min(0.85, reg.strength);
          if (nextX < reg.x0) nextX += (reg.x0 - nextX) * s;
          else if (nextX > reg.x1) nextX += (reg.x1 - nextX) * s;
          if (nextY < reg.y0) nextY += (reg.y0 - nextY) * s;
          else if (nextY > reg.y1) nextY += (reg.y1 - nextY) * s;
        }
        const sliceX = bitSliceTargetX ? bitSliceTargetX[i]! : Number.NaN;
        if (Number.isFinite(sliceX)) {
          nextX = nextX * 0.65 + sliceX * 0.35;
        }
        const sliceY = bitSliceTargetY ? bitSliceTargetY[i]! : Number.NaN;
        if (Number.isFinite(sliceY)) {
          nextY = nextY * 0.65 + sliceY * 0.35;
        }
        cx[i] = Math.max(coreX0Db + halfW, Math.min(coreX0Db + coreWidthDb - halfW, nextX));
        cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - ROW_HEIGHT_DB, nextY));
      }
    }
    xPrev.set(cx);
    yPrev.set(cy);
  }

  let totalCellArea = 0;
  for (let i = 0; i < numCells; i++) {
    totalCellArea += macros[i]!.widthDb * ROW_HEIGHT_DB;
  }
  const avgDensity = Math.min(0.9, Math.max(0.15, totalCellArea / Math.max(1, coreWidthDb * coreHeightDb)));
  const maxIter = hasWarmStart ? Math.max(1, ctx.iterations ?? 6) : Math.max(10, ctx.iterations ?? 64);

  const gridLen = nx * ny;
  const density = new Float64Array(gridLen);
  const wireGx = new Float64Array(numCells);
  const wireGy = new Float64Array(numCells);
  const elecX = new Float64Array(numCells);
  const elecY = new Float64Array(numCells);
  const scratch: PoissonScratch = {
    rhs: new Float64Array(gridLen),
    tmp: new Float64Array(gridLen),
    spec: new Float64Array(gridLen),
    phi: new Float64Array(gridLen),
    ex: new Float64Array(gridLen),
    ey: new Float64Array(gridLen),
  };

  const wasmDct = tryCreateWasmDctContext(gridDim);
  const dctX = wasmDct ? null : buildDctMatrices(nx);
  const dctY = wasmDct ? null : buildDctMatrices(ny);

  let nesterovA = 1;
  let lastOverflow = 1;
  let completedIters = 0;
  let adaptiveLambdaScale = hasWarmStart ? 0.65 : 0.25;

  try {
    for (let iter = 0; iter < maxIter; iter++) {
      ctx.checkCancelled?.();
      completedIters = iter + 1;
      density.fill(0);

      // Bilinear density splatting
      for (let i = 0; i < numCells; i++) {
        const gx = Math.max(0, Math.min(nx - 1.0001, (cx[i]! - coreX0Db) / binW - 0.5));
        const gy = Math.max(0, Math.min(ny - 1.0001, (cy[i]! - coreY0Db) / binH - 0.5));
        const ix = Math.floor(gx);
        const iy = Math.floor(gy);
        const fx = gx - ix;
        const fy = gy - iy;
        const cellFrac = (macros[i]!.widthDb * ROW_HEIGHT_DB) / Math.max(1, binArea);

        density[iy * nx + ix]! += cellFrac * (1 - fx) * (1 - fy);
        if (ix + 1 < nx) density[iy * nx + ix + 1]! += cellFrac * fx * (1 - fy);
        if (iy + 1 < ny) density[(iy + 1) * nx + ix]! += cellFrac * (1 - fx) * fy;
        if (ix + 1 < nx && iy + 1 < ny) density[(iy + 1) * nx + ix + 1]! += cellFrac * fx * fy;
      }

      const field = solvePoissonElectrostaticField(
        density,
        nx,
        ny,
        binW,
        binH,
        avgDensity,
        scratch,
        wasmDct,
        dctX,
        dctY,
      );
      lastOverflow = field.overflowRatio;

      // O(pins) net-centroid accumulation pass
      netSumX.set(netIoSumX);
      netSumY.set(netIoSumY);
      netWeight.set(netIoWeight);
      for (let i = 0; i < numCells; i++) {
        const pStart = cellNetStart[i]!;
        const pEnd = cellNetStart[i + 1]!;
        const x = cx[i]!;
        const y = cy[i]!;
        for (let p = pStart; p < pEnd; p++) {
          const nid = cellNetIds[p]!;
          netSumX[nid] = netSumX[nid]! + x;
          netSumY[nid] = netSumY[nid]! + y;
          netWeight[nid] = netWeight[nid]! + 1;
        }
      }

      // Ramp scale-invariant RePlAce density penalty against wirelength gradient magnitude
      const stepSize = (hasWarmStart ? 0.14 : 0.22) * (1 - 0.45 * ((iter + 1) / maxIter));
      const nextA = 0.5 * (1 + Math.sqrt(1 + 4 * nesterovA * nesterovA));
      const momentum = (nesterovA - 1) / nextA;
      nesterovA = nextA;

      let sumWireAbs = 0;
      let sumElecAbs = 0;
      for (let i = 0; i < numCells; i++) {
        const pStart = cellNetStart[i]!;
        const pEnd = cellNetStart[i + 1]!;
        let sumX = 0;
        let sumY = 0;
        let wSum = 0;
        const curX = cx[i]!;
        const curY = cy[i]!;

        for (let p = pStart; p < pEnd; p++) {
          const nid = cellNetIds[p]!;
          const pw = netWeight[nid]! - 1;
          if (pw > 0) {
            const w = netPinWeight[nid]!;
            sumX += ((netSumX[nid]! - curX) / pw) * w;
            sumY += ((netSumY[nid]! - curY) / pw) * w;
            wSum += w;
          }
        }
        const targetX = wSum > 0 ? sumX / wSum : curX;
        const targetY = wSum > 0 ? sumY / wSum : curY;
        let gxVal = targetX - curX;
        let gyVal = targetY - curY;

        // Soft hierarchical floorplan region fence attraction
        const reg = ctx.cellRegions?.[i] ?? null;
        if (reg) {
          const s = reg.strength;
          if (curX < reg.x0) gxVal += (reg.x0 - curX) * s * 2.2;
          else if (curX > reg.x1) gxVal += (reg.x1 - curX) * s * 2.2;
          if (curY < reg.y0) gyVal += (reg.y0 - curY) * s * 2.2;
          else if (curY > reg.y1) gyVal += (reg.y1 - curY) * s * 2.2;
        }
        // Structured datapath bit-slice alignment pull (X column and/or Y horizontal stripe)
        const sliceX = ctx.bitSliceTargetX ? ctx.bitSliceTargetX[i]! : Number.NaN;
        if (Number.isFinite(sliceX)) {
          gxVal += (sliceX - curX) * 0.45;
        }
        const sliceY = ctx.bitSliceTargetY ? ctx.bitSliceTargetY[i]! : Number.NaN;
        if (Number.isFinite(sliceY)) {
          gyVal += (sliceY - curY) * 0.55;
        }

        wireGx[i] = gxVal;
        wireGy[i] = gyVal;

        const bx = Math.max(0, Math.min(nx - 1, Math.floor((curX - coreX0Db) / binW)));
        const by = Math.max(0, Math.min(ny - 1, Math.floor((curY - coreY0Db) / binH)));
        const exVal = field.ex[by * nx + bx]!;
        const eyVal = field.ey[by * nx + bx]!;
        elecX[i] = exVal;
        elecY[i] = eyVal;

        sumWireAbs += Math.abs(gxVal) + Math.abs(gyVal);
        sumElecAbs += Math.abs(exVal) + Math.abs(eyVal);
      }

      if (!hasWarmStart && iter > 0) {
        // RePlAce gentle penalty ramp until density overflow drops below 0.12
        const ramp = lastOverflow > 0.25 ? 1.06 : lastOverflow > 0.12 ? 1.03 : 1.0;
        adaptiveLambdaScale = Math.min(5.5, adaptiveLambdaScale * ramp);
      }
      const lambdaElec =
        sumElecAbs > 1e-6 ? adaptiveLambdaScale * (Math.max(sumWireAbs, numCells * binW * 0.25) / sumElecAbs) : 0;

      const maxStepX = coreWidthDb * 0.08;
      const maxStepY = coreHeightDb * 0.08;
      for (let i = 0; i < numCells; i++) {
        const curX = cx[i]!;
        const curY = cy[i]!;
        const dxRaw = stepSize * (wireGx[i]! + elecX[i]! * lambdaElec);
        const dyRaw = stepSize * (wireGy[i]! + elecY[i]! * lambdaElec);
        const nextX = curX + Math.max(-maxStepX, Math.min(maxStepX, dxRaw));
        const nextY = curY + Math.max(-maxStepY, Math.min(maxStepY, dyRaw));

        // Nesterov lookahead with clamp inside core boundary + soft-hard region fence projection
        let xMom = nextX + momentum * (nextX - xPrev[i]!);
        let yMom = nextY + momentum * (nextY - yPrev[i]!);
        const halfW = macros[i]!.widthDb * 0.5;

        const reg = ctx.cellRegions?.[i] ?? null;
        if (reg) {
          const clampBlend = Math.min(0.85, 0.35 + 0.45 * reg.strength);
          if (xMom < reg.x0 + halfW) xMom += (reg.x0 + halfW - xMom) * clampBlend;
          else if (xMom > reg.x1 - halfW) xMom += (reg.x1 - halfW - xMom) * clampBlend;
          if (yMom < reg.y0) yMom += (reg.y0 - yMom) * clampBlend;
          else if (yMom > reg.y1 - ROW_HEIGHT_DB) yMom += (reg.y1 - ROW_HEIGHT_DB - yMom) * clampBlend;
        }
        const sliceX = ctx.bitSliceTargetX ? ctx.bitSliceTargetX[i]! : Number.NaN;
        if (Number.isFinite(sliceX)) {
          xMom = xMom * 0.82 + sliceX * 0.18;
        }
        const sliceY = ctx.bitSliceTargetY ? ctx.bitSliceTargetY[i]! : Number.NaN;
        if (Number.isFinite(sliceY)) {
          yMom = yMom * 0.78 + sliceY * 0.22;
        }

        const clampedX = Math.max(coreX0Db + halfW, Math.min(coreX0Db + coreWidthDb - halfW, xMom));
        const clampedY = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - ROW_HEIGHT_DB, yMom));
        xPrev[i] = clampedX;
        yPrev[i] = clampedY;
        cx[i] = clampedX;
        cy[i] = clampedY;
      }

      if (!hasWarmStart && iter >= 14 && lastOverflow < 0.08) {
        break;
      }
    }
  } finally {
    if (wasmDct) {
      wasmDct.freeFn(wasmDct.basePtr);
    }
  }

  return {
    cx,
    cy,
    iterations: completedIters,
    overflowRatio: Number(lastOverflow.toFixed(4)),
  };
}

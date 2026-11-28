// SPDX-License-Identifier: AGPL-3.0-or-later

import type { MappedGateNetlist } from "../synth/synthesize.js";
import { ROW_HEIGHT_DB, type StdCellMacro } from "./stdcells.js";

export interface ElectrostaticPlacementContext {
  macros: readonly StdCellMacro[];
  ioPinPos: ReadonlyMap<string, { x: number; y: number }>;
  coreX0Db: number;
  coreY0Db: number;
  coreWidthDb: number;
  coreHeightDb: number;
  iterations?: number | undefined;
}

export interface ElectrostaticPlacementOutput {
  cx: Float64Array;
  cy: Float64Array;
  iterations: number;
  overflowRatio: number;
}

/**
 * Computes a 1D orthonormal Discrete Cosine Transform (DCT-II) or inverse (IDCT-II)
 * along a vector of length N. Used for fast exact Neumann Poisson solves on dense grids.
 */
function buildDctMatrices(n: number): { cosTable: Float64Array; scale0: number; scaleK: number } {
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

/**
 * Solves the 2D Neumann Poisson equation `nabla^2 phi = -(rho - mean)` via separable DCT-II
 * and extracts smooth central-difference electrostatic field `(ex, ey) = -nabla phi`.
 */
function solvePoissonElectrostaticField(
  density: Float64Array,
  nx: number,
  ny: number,
  binW: number,
  binH: number,
  targetDensity: number,
  dctX: { cosTable: Float64Array; scale0: number; scaleK: number },
  dctY: { cosTable: Float64Array; scale0: number; scaleK: number },
): { ex: Float64Array; ey: Float64Array; overflowRatio: number } {
  const n = nx * ny;
  const rhs = new Float64Array(n);
  let totalExcess = 0;
  let totalArea = 0;
  let sumDensity = 0;

  for (let i = 0; i < n; i++) {
    sumDensity += density[i]!;
    totalArea += density[i]!;
    if (density[i]! > targetDensity) {
      totalExcess += density[i]! - targetDensity;
    }
  }
  const meanDensity = sumDensity / n;
  for (let i = 0; i < n; i++) {
    rhs[i] = density[i]! - meanDensity;
  }

  // Forward 2D DCT: X then Y
  const tmp = new Float64Array(n);
  const spec = new Float64Array(n);
  for (let y = 0; y < ny; y++) {
    const rowOff = y * nx;
    for (let kx = 0; kx < nx; kx++) {
      let acc = 0;
      const cOff = kx * nx;
      for (let x = 0; x < nx; x++) {
        acc += rhs[rowOff + x]! * dctX.cosTable[cOff + x]!;
      }
      tmp[rowOff + kx] = acc * (kx === 0 ? dctX.scale0 : dctX.scaleK);
    }
  }
  for (let kx = 0; kx < nx; kx++) {
    for (let ky = 0; ky < ny; ky++) {
      let acc = 0;
      const cOff = ky * ny;
      for (let y = 0; y < ny; y++) {
        acc += tmp[y * nx + kx]! * dctY.cosTable[cOff + y]!;
      }
      spec[ky * nx + kx] = acc * (ky === 0 ? dctY.scale0 : dctY.scaleK);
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
  const phi = new Float64Array(n);
  for (let ky = 0; ky < ny; ky++) {
    const rowOff = ky * nx;
    for (let x = 0; x < nx; x++) {
      let acc = 0;
      for (let kx = 0; kx < nx; kx++) {
        const s = kx === 0 ? dctX.scale0 : dctX.scaleK;
        acc += spec[rowOff + kx]! * s * dctX.cosTable[kx * nx + x]!;
      }
      tmp[rowOff + x] = acc;
    }
  }
  for (let x = 0; x < nx; x++) {
    for (let y = 0; y < ny; y++) {
      let acc = 0;
      for (let ky = 0; ky < ny; ky++) {
        const s = ky === 0 ? dctY.scale0 : dctY.scaleK;
        acc += tmp[ky * nx + x]! * s * dctY.cosTable[ky * ny + y]!;
      }
      phi[y * nx + x] = acc;
    }
  }

  // Central-difference gradient field: E = -grad(phi) pushes cells away from hot density peaks
  const ex = new Float64Array(n);
  const ey = new Float64Array(n);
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
  const gridDim = Math.min(32, Math.max(8, Math.ceil(Math.sqrt(numCells) * 1.25)));
  const nx = gridDim;
  const ny = gridDim;
  const binW = coreWidthDb / nx;
  const binH = coreHeightDb / ny;
  const binArea = binW * binH;

  const dctX = buildDctMatrices(nx);
  const dctY = buildDctMatrices(ny);

  // Build net adjacency for analytical wirelength attraction
  const netToCells = new Map<string, number[]>();
  const cellNets: string[][] = new Array(numCells);
  for (let i = 0; i < numCells; i++) {
    const c = netlist.cells[i]!;
    const nets = [...Object.values(c.inputs), ...Object.values(c.outputs)];
    cellNets[i] = nets;
    for (const net of nets) {
      let arr = netToCells.get(net);
      if (!arr) {
        arr = [];
        netToCells.set(net, arr);
      }
      arr.push(i);
    }
  }

  // Deterministic initial spread near center with small golden-ratio jitter
  const cxMid = coreX0Db + coreWidthDb * 0.5;
  const cyMid = coreY0Db + coreHeightDb * 0.5;
  const xPrev = new Float64Array(numCells);
  const yPrev = new Float64Array(numCells);
  for (let i = 0; i < numCells; i++) {
    const angle = i * 2.399963229728653;
    const rad = Math.min(0.35, 0.08 + 0.25 * Math.sqrt((i + 0.5) / numCells));
    const x0 = cxMid + Math.cos(angle) * rad * coreWidthDb;
    const y0 = cyMid + Math.sin(angle) * rad * coreHeightDb;
    const halfW = macros[i]!.widthDb * 0.5;
    cx[i] = Math.max(coreX0Db + halfW, Math.min(coreX0Db + coreWidthDb - halfW, x0));
    cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - ROW_HEIGHT_DB, y0));
    xPrev[i] = cx[i]!;
    yPrev[i] = cy[i]!;
  }

  const totalCellArea = macros.reduce((acc, m) => acc + m.widthDb * ROW_HEIGHT_DB, 0);
  const avgDensity = Math.min(0.9, Math.max(0.15, totalCellArea / Math.max(1, coreWidthDb * coreHeightDb)));
  const maxIter = Math.max(10, ctx.iterations ?? 32);
  const density = new Float64Array(nx * ny);

  let nesterovA = 1;
  let lastOverflow = 1;
  let completedIters = 0;

  for (let iter = 0; iter < maxIter; iter++) {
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

    const field = solvePoissonElectrostaticField(density, nx, ny, binW, binH, avgDensity, dctX, dctY);
    lastOverflow = field.overflowRatio;

    // Gradually ramp density penalty lambda relative to wirelength attraction
    const progress = (iter + 1) / maxIter;
    const lambdaElec = (0.35 + 1.85 * progress) * Math.max(coreWidthDb, coreHeightDb);
    const stepSize = 0.22 * (1 - 0.45 * progress);
    const nextA = 0.5 * (1 + Math.sqrt(1 + 4 * nesterovA * nesterovA));
    const momentum = (nesterovA - 1) / nextA;
    nesterovA = nextA;

    for (let i = 0; i < numCells; i++) {
      const nets = cellNets[i]!;
      let targetX = cx[i]!;
      let targetY = cy[i]!;
      let sumX = 0;
      let sumY = 0;
      let weight = 0;

      for (const net of nets) {
        const io = ioPinPos.get(net);
        if (io) {
          sumX += io.x * 2;
          sumY += io.y * 2;
          weight += 2;
        }
        const peers = netToCells.get(net);
        if (peers) {
          for (const pIdx of peers) {
            if (pIdx === i) continue;
            sumX += cx[pIdx]!;
            sumY += cy[pIdx]!;
            weight += 1;
          }
        }
      }
      if (weight > 0) {
        targetX = sumX / weight;
        targetY = sumY / weight;
      }

      const bx = Math.max(0, Math.min(nx - 1, Math.floor((cx[i]! - coreX0Db) / binW)));
      const by = Math.max(0, Math.min(ny - 1, Math.floor((cy[i]! - coreY0Db) / binH)));
      const elecFx = field.ex[by * nx + bx]! * lambdaElec;
      const elecFy = field.ey[by * nx + bx]! * lambdaElec;

      const wireGradX = targetX - cx[i]!;
      const wireGradY = targetY - cy[i]!;

      const nextX = cx[i]! + stepSize * (wireGradX + elecFx);
      const nextY = cy[i]! + stepSize * (wireGradY + elecFy);

      // Nesterov lookahead with clamp inside core boundary
      const xMom = nextX + momentum * (nextX - xPrev[i]!);
      const yMom = nextY + momentum * (nextY - yPrev[i]!);
      const halfW = macros[i]!.widthDb * 0.5;

      xPrev[i] = nextX;
      yPrev[i] = nextY;
      cx[i] = Math.max(coreX0Db + halfW, Math.min(coreX0Db + coreWidthDb - halfW, xMom));
      cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - ROW_HEIGHT_DB, yMom));
    }

    if (iter >= 14 && lastOverflow < 0.08) {
      break;
    }
  }

  return {
    cx,
    cy,
    iterations: completedIters,
    overflowRatio: Number(lastOverflow.toFixed(4)),
  };
}

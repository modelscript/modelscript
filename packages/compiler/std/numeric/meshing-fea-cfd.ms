// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Meshing, High-Order FEA, Mixed-Precision AMG, LBM/Adjoint-LBM & Compressible Nodal DG:
// - Mesh Quality Analyzer (MeshQualityAnalyzer): scaled Jacobian, aspect ratio, skewness
// - 2:1 Balanced Octree AMR & Trilinear Prolongation / Conservative Restriction (OctreeAmrAdapter)
// - Conformal Boundary Layer Prism-to-Tet Extruder (BoundaryLayerExtruder)
// - Structured Kuhn Tet4 Mesher & Quadratic Tet10 Promotion (Tet4Mesher)
// - 10-Node Quadratic Tet10 Stiffness (4-pt Gauss), Mass (11-pt Keast), & Stress (Tet10Element)
// - Mixed-Precision f32/f64 SA-AMG Preconditioner & Flexible PCG (MixedPrecisionAmg)
// - D2Q9 & D3Q19 Lattice Boltzmann, 2:1 Octree LBM Coupling, & Exact Reverse-Mode Adjoint LBM
// - 1D/2D Compressible Nodal Discontinuous Galerkin with SSP-RK3 & Zhang-Shu Positivity Limiter

import { ScratchPool } from "../alloc/scratch-pool";
import { dotF64, luFactorF32, luSolveF32 } from "../linalg/linalg";
import { floorF64 } from "../math/ad/dual-unboxed";
import {
  absF32,
  ceilF64,
  cosF64,
  fabs,
  fmax,
  fmin,
  isFiniteF64,
  MATH_SQRT2,
  sinF64,
  sqrtF32,
  sqrtF64,
} from "../math/elementary";
import {
  AmgLevel,
  AmgPreconditioner,
  CsrMat,
  eulerHllcFlux3D,
  eulerRusanovFlux3D,
} from "./fem-cfd";

export newtype MeshNodeId = i32;
export newtype MeshElemId = i32;
export newtype DgElemId = i32;
export newtype LbmCellId = i32;

export enum LbmCellKind {
  Fluid = 0,
  ObstacleSolid = 1,
  ChannelWall = 2,
  VelocityInlet = 3,
  PressureOutlet = 4
}

export enum DgFluxKind {
  Rusanov = 0,
  Hllc = 1
}

export enum DgBcKind {
  Periodic = 0,
  Extrapolation = 1
}

const DBL_INF: f64 = 1.0e300;
const DG_MIN_DENS: f64 = 1.0e-9;
const DG_MIN_PRES: f64 = 1.0e-9;

// ============================================================================
// 1. SoA Tetrahedral Mesh & Quality Analyzer (TetMeshSoA, MeshQualityAnalyzer)
// ============================================================================

export struct TetMeshSoA {
  numNodes: i32;
  numElems: i32;
  nodesPerElem: i32; // 4 (Tet4) or 10 (Tet10)
  x: ptr<f64>;
  y: ptr<f64>;
  z: ptr<f64>;
  conn: ptr<i32>; // numElems * nodesPerElem

  create(pool: ptr<ScratchPool>, numNodes: i32, numElems: i32, nodesPerElem: i32): ptr<TetMeshSoA> {
    let nn: i32 = numNodes if numNodes > 0 else 1;
    let ne: i32 = numElems if numElems > 0 else 1;
    let npe: i32 = 10 if nodesPerElem == 10 else 4;
    let m: ptr<TetMeshSoA> = pool.allocBytes(sizeof(TetMeshSoA) as i32) as ptr<TetMeshSoA>;
    m.numNodes = nn;
    m.numElems = ne;
    m.nodesPerElem = npe;
    m.x = pool.allocF64(nn);
    m.y = pool.allocF64(nn);
    m.z = pool.allocF64(nn);
    m.conn = pool.allocI32(ne * npe);
    return m;
  }
}

export struct MeshQualityMetrics {
  minJacobian: f64;
  maxJacobian: f64;
  avgJacobian: f64;
  minAspectRatio: f64;
  maxAspectRatio: f64;
  avgAspectRatio: f64;
  maxSkewness: f64;
  avgSkewness: f64;
  numInverted: i32;
  elementJacobians: ptr<f64>;
  elementAspectRatios: ptr<f64>;
  elementSkewness: ptr<f64>;
}

export struct MeshQualityAnalyzer {
  analyze(pool: ptr<ScratchPool>, mesh: ptr<TetMeshSoA>): MeshQualityMetrics {
    let ne: i32 = mesh.numElems;
    let jacs: ptr<f64> = pool.allocF64(ne);
    let ars: ptr<f64> = pool.allocF64(ne);
    let skews: ptr<f64> = pool.allocF64(ne);
    let stats: ptr<f64> = pool.allocF64(8);
    let invCnt: i32 = analyzeTetMeshQualityKernel(mesh, jacs, ars, skews, stats);
    return MeshQualityMetrics {
      minJacobian: stats[0],
      maxJacobian: stats[1],
      avgJacobian: stats[2],
      minAspectRatio: stats[3],
      maxAspectRatio: stats[4],
      avgAspectRatio: stats[5],
      maxSkewness: stats[6],
      avgSkewness: stats[7],
      numInverted: invCnt,
      elementJacobians: jacs,
      elementAspectRatios: ars,
      elementSkewness: skews,
    };
  }
}

@no_gc
export function analyzeTetMeshQualityKernel(
  mesh: ptr<TetMeshSoA>,
  outJac: ptr<f64>,
  outAr: ptr<f64>,
  outSkew: ptr<f64>,
  outStats8: ptr<f64>
): i32 {
  let ne: i32 = mesh.numElems;
  let npe: i32 = mesh.nodesPerElem;
  let minJ: f64 = DBL_INF;
  let maxJ: f64 = -DBL_INF;
  let sumJ: f64 = 0.0;
  let minAr: f64 = DBL_INF;
  let maxAr: f64 = -DBL_INF;
  let sumAr: f64 = 0.0;
  let maxSk: f64 = 0.0;
  let sumSk: f64 = 0.0;
  let numInv: i32 = 0;

  for (let e: i32 = 0; e < ne; e += 1) {
    let b: i32 = e * npe;
    let i0: i32 = mesh.conn[b];
    let i1: i32 = mesh.conn[b + 1];
    let i2: i32 = mesh.conn[b + 2];
    let i3: i32 = mesh.conn[b + 3];

    let x0: f64 = mesh.x[i0]; let y0: f64 = mesh.y[i0]; let z0: f64 = mesh.z[i0];
    let x1: f64 = mesh.x[i1]; let y1: f64 = mesh.y[i1]; let z1: f64 = mesh.z[i1];
    let x2: f64 = mesh.x[i2]; let y2: f64 = mesh.y[i2]; let z2: f64 = mesh.z[i2];
    let x3: f64 = mesh.x[i3]; let y3: f64 = mesh.y[i3]; let z3: f64 = mesh.z[i3];

    let e1x: f64 = x1 - x0; let e1y: f64 = y1 - y0; let e1z: f64 = z1 - z0;
    let e2x: f64 = x2 - x0; let e2y: f64 = y2 - y0; let e2z: f64 = z2 - z0;
    let e3x: f64 = x3 - x0; let e3y: f64 = y3 - y0; let e3z: f64 = z3 - z0;

    let cx: f64 = e1y * e2z - e1z * e2y;
    let cy: f64 = e1z * e2x - e1x * e2z;
    let cz: f64 = e1x * e2y - e1y * e2x;
    let detJ: f64 = cx * e3x + cy * e3y + cz * e3z;

    let l1: f64 = sqrtF64(e1x * e1x + e1y * e1y + e1z * e1z);
    let l2: f64 = sqrtF64(e2x * e2x + e2y * e2y + e2z * e2z);
    let l3: f64 = sqrtF64(e3x * e3x + e3y * e3y + e3z * e3z);

    let e4x: f64 = x2 - x1; let e4y: f64 = y2 - y1; let e4z: f64 = z2 - z1;
    let e5x: f64 = x3 - x1; let e5y: f64 = y3 - y1; let e5z: f64 = z3 - z1;
    let e6x: f64 = x3 - x2; let e6y: f64 = y3 - y2; let e6z: f64 = z3 - z2;
    let l4: f64 = sqrtF64(e4x * e4x + e4y * e4y + e4z * e4z);
    let l5: f64 = sqrtF64(e5x * e5x + e5y * e5y + e5z * e5z);
    let l6: f64 = sqrtF64(e6x * e6x + e6y * e6y + e6z * e6z);

    let d0: f64 = l1 * l2 * l3;
    let d1: f64 = l1 * l4 * l5;
    let d2: f64 = l2 * l4 * l6;
    let d3: f64 = l3 * l5 * l6;
    let denom: f64 = fmax(fmax(d0, d1), fmax(d2, d3));
    let scaledJ: f64 = 0.0;
    if (denom > 1.0e-15) {
      scaledJ = (MATH_SQRT2 * detJ) / denom;
      if (scaledJ > 1.0) scaledJ = 1.0;
      if (scaledJ < -1.0) scaledJ = -1.0;
    }
    if (scaledJ <= 0.0) numInv += 1;

    let maxLen: f64 = fmax(fmax(fmax(l1, l2), fmax(l3, l4)), fmax(l5, l6));
    let minLen: f64 = fmax(1.0e-12, fmin(fmin(fmin(l1, l2), fmin(l3, l4)), fmin(l5, l6)));
    let ar: f64 = maxLen / minLen;
    let skew: f64 = 1.0 - (scaledJ if scaledJ > 0.0 else 0.0);

    outJac[e] = scaledJ;
    outAr[e] = ar;
    outSkew[e] = skew;
    if (scaledJ < minJ) minJ = scaledJ;
    if (scaledJ > maxJ) maxJ = scaledJ;
    sumJ += scaledJ;
    if (ar < minAr) minAr = ar;
    if (ar > maxAr) maxAr = ar;
    sumAr += ar;
    if (skew > maxSk) maxSk = skew;
    sumSk += skew;
  }

  let invNe: f64 = (1.0 / (ne as f64)) if ne > 0 else 0.0;
  outStats8[0] = minJ if ne > 0 else 0.0;
  outStats8[1] = maxJ if ne > 0 else 0.0;
  outStats8[2] = sumJ * invNe;
  outStats8[3] = minAr if ne > 0 else 1.0;
  outStats8[4] = maxAr if ne > 0 else 1.0;
  outStats8[5] = sumAr * invNe;
  outStats8[6] = maxSk;
  outStats8[7] = sumSk * invNe;
  return numInv;
}

// ============================================================================
// 2. 2:1 Balanced Octree AMR & Boundary Layer Extruder
// ============================================================================

export struct OctreeAmrAdapter {
  computeFeatureIndicator3D(
    nx: i32,
    ny: i32,
    nz: i32,
    dx: f64,
    vx: ptr<f32>,
    vy: ptr<f32>,
    vz: ptr<f32>,
    outIndicator: ptr<f32>
  ): f64 {
    return amrFeatureIndicatorKernel(nx, ny, nz, dx, vx, vy, vz, outIndicator);
  }

  computeAdjointIndicator(
    n: i32,
    featureInd: ptr<f32>,
    adjointSens: ptr<f32>,
    outIndicator: ptr<f32>
  ): f64 {
    return amrAdjointIndicatorKernel(n, featureInd, adjointSens, outIndicator);
  }

  buildRefinementMap2To1(
    pool: ptr<ScratchPool>,
    nx: i32,
    ny: i32,
    nz: i32,
    indicator: ptr<f32>,
    refineFraction: f64,
    maxLevel: i32,
    outLevel: ptr<u8>
  ): i32 {
    let total: i32 = nx * ny * nz;
    let refined: i32 = 0;
    with (pool.scope()) {
      let sorted: ptr<f32> = pool.allocBytes(total * 4) as ptr<f32>;
      for (let i: i32 = 0; i < total; i += 1) sorted[i] = indicator[i];
      refined = amrBuild2To1Kernel(nx, ny, nz, indicator, sorted, refineFraction, maxLevel, outLevel);
    }
    return refined;
  }

  prolongCoarseToFine3D(
    coarse: ptr<f32>,
    nx: i32,
    ny: i32,
    nz: i32,
    fineOut: ptr<f32>
  ): void {
    amrProlong3DKernel(coarse, nx, ny, nz, fineOut);
  }

  restrictFineToCoarse3D(
    fine: ptr<f32>,
    cnx: i32,
    cny: i32,
    cnz: i32,
    coarseOut: ptr<f32>
  ): void {
    amrRestrict3DKernel(fine, cnx, cny, cnz, coarseOut);
  }
}

@no_gc
export function amrFeatureIndicatorKernel(
  nx: i32,
  ny: i32,
  nz: i32,
  dx: f64,
  vx: ptr<f32>,
  vy: ptr<f32>,
  vz: ptr<f32>,
  outInd: ptr<f32>
): f64 {
  let total: i32 = nx * ny * nz;
  for (let i: i32 = 0; i < total; i += 1) outInd[i] = 0.0f32;
  let inv2dx: f64 = 1.0 / (2.0 * fmax(1.0e-9, dx));
  let maxVal: f64 = 0.0;
  for (let z: i32 = 1; z < nz - 1; z += 1) {
    for (let y: i32 = 1; y < ny - 1; y += 1) {
      for (let x: i32 = 1; x < nx - 1; x += 1) {
        let idx: i32 = x + y * nx + z * nx * ny;
        let xm: i32 = idx - 1; let xp: i32 = idx + 1;
        let ym: i32 = idx - nx; let yp: i32 = idx + nx;
        let zm: i32 = idx - nx * ny; let zp: i32 = idx + nx * ny;

        let dvzDy: f64 = ((vz[yp] as f64) - (vz[ym] as f64)) * inv2dx;
        let dvyDz: f64 = ((vy[zp] as f64) - (vy[zm] as f64)) * inv2dx;
        let dvxDz: f64 = ((vx[zp] as f64) - (vx[zm] as f64)) * inv2dx;
        let dvzDx: f64 = ((vz[xp] as f64) - (vz[xm] as f64)) * inv2dx;
        let dvyDx: f64 = ((vy[xp] as f64) - (vy[xm] as f64)) * inv2dx;
        let dvxDy: f64 = ((vx[yp] as f64) - (vx[ym] as f64)) * inv2dx;

        let wx: f64 = dvzDy - dvyDz;
        let wy: f64 = dvxDz - dvzDx;
        let wz: f64 = dvyDx - dvxDy;
        let vm: f64 = sqrtF64(wx * wx + wy * wy + wz * wz);
        outInd[idx] = vm as f32;
        if (vm > maxVal) maxVal = vm;
      }
    }
  }
  return maxVal;
}

@no_gc
export function amrAdjointIndicatorKernel(n: i32, featureInd: ptr<f32>, adjointSens: ptr<f32>, outInd: ptr<f32>): f64 {
  let maxVal: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let val: f64 = (absF32(adjointSens[i]) as f64) * ((featureInd[i] as f64) + 1.0e-6);
    outInd[i] = val as f32;
    if (val > maxVal) maxVal = val;
  }
  return maxVal;
}

@no_gc
function amrQuickSortF32(arr: ptr<f32>, lo: i32, hi: i32): void {
  if (lo >= hi) return;
  let pivot: f32 = arr[(lo + hi) / 2];
  let i: i32 = lo;
  let j: i32 = hi;
  while (i <= j) {
    while (arr[i] < pivot) i += 1;
    while (arr[j] > pivot) j -= 1;
    if (i <= j) {
      let tmp: f32 = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
      i += 1; j -= 1;
    }
  }
  if (lo < j) amrQuickSortF32(arr, lo, j);
  if (i < hi) amrQuickSortF32(arr, i, hi);
}

@no_gc
function amrBuild2To1Kernel(
  nx: i32,
  ny: i32,
  nz: i32,
  indicator: ptr<f32>,
  sorted: ptr<f32>,
  refineFraction: f64,
  maxLevel: i32,
  level: ptr<u8>
): i32 {
  let total: i32 = nx * ny * nz;
  if (total <= 0) return 0;
  amrQuickSortF32(sorted, 0, total - 1);
  let t1Idx: i32 = floorF64((total as f64) * (1.0 - refineFraction)) as i32;
  if (t1Idx < 0) t1Idx = 0;
  if (t1Idx >= total) t1Idx = total - 1;
  let t2Idx: i32 = floorF64((total as f64) * (1.0 - refineFraction * 0.25)) as i32;
  if (t2Idx < 0) t2Idx = 0;
  if (t2Idx >= total) t2Idx = total - 1;
  let th1: f32 = sorted[t1Idx];
  let th2: f32 = sorted[t2Idx];

  for (let i: i32 = 0; i < total; i += 1) {
    let v: f32 = indicator[i];
    if (v > (0.0f32) && v >= th2 && maxLevel >= 2) level[i] = 2u8;
    else if (v > (0.0f32) && v >= th1) level[i] = 1u8;
    else level[i] = 0u8;
  }

  let changed: bool = true;
  let passes: i32 = 0;
  while (changed && passes < maxLevel + 2) {
    changed = false;
    passes += 1;
    for (let z: i32 = 0; z < nz; z += 1) {
      for (let y: i32 = 0; y < ny; y += 1) {
        for (let x: i32 = 0; x < nx; x += 1) {
          let idx: i32 = x + y * nx + z * nx * ny;
          let cur: i32 = level[idx] as i32;
          let maxNbr: i32 = 0;
          if (x > 0 && (level[idx - 1] as i32) > maxNbr) maxNbr = level[idx - 1] as i32;
          if (x + 1 < nx && (level[idx + 1] as i32) > maxNbr) maxNbr = level[idx + 1] as i32;
          if (y > 0 && (level[idx - nx] as i32) > maxNbr) maxNbr = level[idx - nx] as i32;
          if (y + 1 < ny && (level[idx + nx] as i32) > maxNbr) maxNbr = level[idx + nx] as i32;
          if (z > 0 && (level[idx - nx * ny] as i32) > maxNbr) maxNbr = level[idx - nx * ny] as i32;
          if (z + 1 < nz && (level[idx + nx * ny] as i32) > maxNbr) maxNbr = level[idx + nx * ny] as i32;
          if (maxNbr > cur + 1) {
            level[idx] = (maxNbr - 1) as u8;
            changed = true;
          }
        }
      }
    }
  }

  let cnt: i32 = 0;
  for (let i: i32 = 0; i < total; i += 1) {
    if ((level[i] as i32) > 0) cnt += 1;
  }
  return cnt;
}

@no_gc
export function amrProlong3DKernel(coarse: ptr<f32>, nx: i32, ny: i32, nz: i32, fine: ptr<f32>): void {
  let fnx: i32 = nx * 2;
  let fny: i32 = ny * 2;
  let fnz: i32 = nz * 2;
  let cStrZ: i32 = nx * ny;
  let fStrZ: i32 = fnx * fny;

  for (let fz: i32 = 0; fz < fnz; fz += 1) {
    let cz: f64 = 0.5 * (fz as f64) - 0.25;
    let z0: i32 = (floorF64(cz) as i32) if nz > 1 else 0;
    if (z0 < 0) z0 = 0;
    if (nz > 1 && z0 > nz - 2) z0 = nz - 2;
    let z1: i32 = (z0 + 1) if nz > 1 else 0;
    let tz: f64 = (cz - (z0 as f64)) if nz > 1 else 0.0;
    let wz0: f64 = 1.0 - tz;

    for (let fy: i32 = 0; fy < fny; fy += 1) {
      let cy: f64 = 0.5 * (fy as f64) - 0.25;
      let y0: i32 = (floorF64(cy) as i32) if ny > 1 else 0;
      if (y0 < 0) y0 = 0;
      if (ny > 1 && y0 > ny - 2) y0 = ny - 2;
      let y1: i32 = (y0 + 1) if ny > 1 else 0;
      let ty: f64 = (cy - (y0 as f64)) if ny > 1 else 0.0;
      let wy0: f64 = 1.0 - ty;

      for (let fx: i32 = 0; fx < fnx; fx += 1) {
        let cx: f64 = 0.5 * (fx as f64) - 0.25;
        let x0: i32 = (floorF64(cx) as i32) if nx > 1 else 0;
        if (x0 < 0) x0 = 0;
        if (nx > 1 && x0 > nx - 2) x0 = nx - 2;
        let x1: i32 = (x0 + 1) if nx > 1 else 0;
        let tx: f64 = (cx - (x0 as f64)) if nx > 1 else 0.0;
        let wx0: f64 = 1.0 - tx;

        let c000: f64 = coarse[x0 + y0 * nx + z0 * cStrZ] as f64;
        let c100: f64 = coarse[x1 + y0 * nx + z0 * cStrZ] as f64;
        let c010: f64 = coarse[x0 + y1 * nx + z0 * cStrZ] as f64;
        let c110: f64 = coarse[x1 + y1 * nx + z0 * cStrZ] as f64;
        let c001: f64 = coarse[x0 + y0 * nx + z1 * cStrZ] as f64;
        let c101: f64 = coarse[x1 + y0 * nx + z1 * cStrZ] as f64;
        let c011: f64 = coarse[x0 + y1 * nx + z1 * cStrZ] as f64;
        let c111: f64 = coarse[x1 + y1 * nx + z1 * cStrZ] as f64;

        let c00: f64 = wx0 * c000 + tx * c100;
        let c10: f64 = wx0 * c010 + tx * c110;
        let c01: f64 = wx0 * c001 + tx * c101;
        let c11: f64 = wx0 * c011 + tx * c111;
        let c0: f64 = wy0 * c00 + ty * c10;
        let c1: f64 = wy0 * c01 + ty * c11;
        fine[fx + fy * fnx + fz * fStrZ] = (wz0 * c0 + tz * c1) as f32;
      }
    }
  }
}

@no_gc
export function amrRestrict3DKernel(fine: ptr<f32>, cnx: i32, cny: i32, cnz: i32, coarse: ptr<f32>): void {
  let fnx: i32 = cnx * 2;
  let fny: i32 = cny * 2;
  let fStrZ: i32 = fnx * fny;
  let cStrZ: i32 = cnx * cny;
  for (let cz: i32 = 0; cz < cnz; cz += 1) {
    for (let cy: i32 = 0; cy < cny; cy += 1) {
      for (let cx: i32 = 0; cx < cnx; cx += 1) {
        let fx: i32 = cx * 2; let fy: i32 = cy * 2; let fz: i32 = cz * 2;
        let s: f64 = 0.0;
        for (let dz: i32 = 0; dz < 2; dz += 1) {
          for (let dy: i32 = 0; dy < 2; dy += 1) {
            for (let dx: i32 = 0; dx < 2; dx += 1) {
              s += fine[(fx + dx) + (fy + dy) * fnx + (fz + dz) * fStrZ] as f64;
            }
          }
        }
        coarse[cx + cy * cnx + cz * cStrZ] = (0.125 * s) as f32;
      }
    }
  }
}

// --- Boundary Layer Extruder ---

export struct BoundaryLayerExtruder {
  extrude(
    pool: ptr<ScratchPool>,
    numBaseNodes: i32,
    numBaseTris: i32,
    surfCoords: ptr<f64>,
    surfTris: ptr<i32>,
    firstLayerHeight: f64,
    numLayers: i32,
    growthRatio: f64
  ): ptr<TetMeshSoA> {
    let totalNodes: i32 = numBaseNodes * (numLayers + 1);
    let totalTets: i32 = numBaseTris * numLayers * 3;
    let mesh: ptr<TetMeshSoA> = TetMeshSoA.create(pool, totalNodes, totalTets, 4);
    with (pool.scope()) {
      let normals: ptr<f64> = pool.allocF64(numBaseNodes * 3);
      extrudeBoundaryLayersKernel(numBaseNodes, numBaseTris, surfCoords, surfTris, firstLayerHeight, numLayers, growthRatio, normals, mesh);
    }
    return mesh;
  }
}

@no_gc
function signedTetDetJ(m: ptr<TetMeshSoA>, a: i32, b: i32, c: i32, d: i32): f64 {
  let ax: f64 = m.x[a]; let ay: f64 = m.y[a]; let az: f64 = m.z[a];
  let ux: f64 = m.x[b] - ax; let uy: f64 = m.y[b] - ay; let uz: f64 = m.z[b] - az;
  let vx: f64 = m.x[c] - ax; let vy: f64 = m.y[c] - ay; let vz: f64 = m.z[c] - az;
  let wx: f64 = m.x[d] - ax; let wy: f64 = m.y[d] - ay; let wz: f64 = m.z[d] - az;
  return ux * (vy * wz - vz * wy) + uy * (vz * wx - vx * wz) + uz * (vx * wy - vy * wx);
}

@no_gc
function emitPositiveTet(m: ptr<TetMeshSoA>, elemIdx: i32, a: i32, b: i32, c: i32, d: i32): void {
  let detJ: f64 = signedTetDetJ(m, a, b, c, d);
  let off: i32 = elemIdx * 4;
  m.conn[off] = a;
  m.conn[off + 1] = b;
  if (detJ < 0.0) {
    m.conn[off + 2] = d;
    m.conn[off + 3] = c;
  } else {
    m.conn[off + 2] = c;
    m.conn[off + 3] = d;
  }
}

@no_gc
function extrudeBoundaryLayersKernel(
  numBaseNodes: i32,
  numBaseTris: i32,
  surfCoords: ptr<f64>,
  surfTris: ptr<i32>,
  h1: f64,
  numLayers: i32,
  r: f64,
  normals: ptr<f64>,
  mesh: ptr<TetMeshSoA>
): void {
  for (let i: i32 = 0; i < numBaseNodes * 3; i += 1) normals[i] = 0.0;
  for (let t: i32 = 0; t < numBaseTris; t += 1) {
    let i0: i32 = surfTris[t * 3];
    let i1: i32 = surfTris[t * 3 + 1];
    let i2: i32 = surfTris[t * 3 + 2];
    let ax: f64 = surfCoords[i1 * 3] - surfCoords[i0 * 3];
    let ay: f64 = surfCoords[i1 * 3 + 1] - surfCoords[i0 * 3 + 1];
    let az: f64 = surfCoords[i1 * 3 + 2] - surfCoords[i0 * 3 + 2];
    let bx: f64 = surfCoords[i2 * 3] - surfCoords[i0 * 3];
    let by: f64 = surfCoords[i2 * 3 + 1] - surfCoords[i0 * 3 + 1];
    let bz: f64 = surfCoords[i2 * 3 + 2] - surfCoords[i0 * 3 + 2];
    let nx: f64 = ay * bz - az * by;
    let ny: f64 = az * bx - ax * bz;
    let nz: f64 = ax * by - ay * bx;
    normals[i0 * 3] += nx; normals[i0 * 3 + 1] += ny; normals[i0 * 3 + 2] += nz;
    normals[i1 * 3] += nx; normals[i1 * 3 + 1] += ny; normals[i1 * 3 + 2] += nz;
    normals[i2 * 3] += nx; normals[i2 * 3 + 1] += ny; normals[i2 * 3 + 2] += nz;
  }
  for (let i: i32 = 0; i < numBaseNodes; i += 1) {
    let nx: f64 = normals[i * 3];
    let ny: f64 = normals[i * 3 + 1];
    let nz: f64 = normals[i * 3 + 2];
    let len: f64 = sqrtF64(nx * nx + ny * ny + nz * nz);
    if (len > 1.0e-12) {
      normals[i * 3] = nx / len;
      normals[i * 3 + 1] = ny / len;
      normals[i * 3 + 2] = nz / len;
    } else {
      normals[i * 3 + 2] = 1.0;
    }
    mesh.x[i] = surfCoords[i * 3];
    mesh.y[i] = surfCoords[i * 3 + 1];
    mesh.z[i] = surfCoords[i * 3 + 2];
  }

  let curOffset: f64 = 0.0;
  let layerH: f64 = h1;
  for (let layer: i32 = 1; layer <= numLayers; layer += 1) {
    curOffset += layerH;
    let base: i32 = layer * numBaseNodes;
    for (let i: i32 = 0; i < numBaseNodes; i += 1) {
      mesh.x[base + i] = surfCoords[i * 3] + curOffset * normals[i * 3];
      mesh.y[base + i] = surfCoords[i * 3 + 1] + curOffset * normals[i * 3 + 1];
      mesh.z[base + i] = surfCoords[i * 3 + 2] + curOffset * normals[i * 3 + 2];
    }
    layerH *= r;
  }

  let elemPtr: i32 = 0;
  for (let layer: i32 = 0; layer < numLayers; layer += 1) {
    let bBase: i32 = layer * numBaseNodes;
    let tBase: i32 = (layer + 1) * numBaseNodes;
    for (let t: i32 = 0; t < numBaseTris; t += 1) {
      let i0: i32 = surfTris[t * 3];
      let i1: i32 = surfTris[t * 3 + 1];
      let i2: i32 = surfTris[t * 3 + 2];
      if (i1 < i0 && i1 < i2) {
        let tmp: i32 = i0; i0 = i1; i1 = i2; i2 = tmp;
      } else if (i2 < i0 && i2 < i1) {
        let tmp: i32 = i0; i0 = i2; i2 = i1; i1 = tmp;
      }
      let n0: i32 = bBase + i0; let n1: i32 = bBase + i1; let n2: i32 = bBase + i2;
      let m0: i32 = tBase + i0; let m1: i32 = tBase + i1; let m2: i32 = tBase + i2;
      if (n1 < n2) {
        emitPositiveTet(mesh, elemPtr, n0, n1, n2, m2); elemPtr += 1;
        emitPositiveTet(mesh, elemPtr, n0, n1, m2, m1); elemPtr += 1;
        emitPositiveTet(mesh, elemPtr, n0, m0, m1, m2); elemPtr += 1;
      } else {
        emitPositiveTet(mesh, elemPtr, n0, n1, n2, m1); elemPtr += 1;
        emitPositiveTet(mesh, elemPtr, n0, n2, m2, m1); elemPtr += 1;
        emitPositiveTet(mesh, elemPtr, n0, m0, m1, m2); elemPtr += 1;
      }
    }
  }
}

// ============================================================================
// 3. Structured Tet4 Mesher, Tet10 Promotion & Tet10 Stiffness/Mass
// ============================================================================

export struct Tet4Mesher {
  createBoxMesh(
    pool: ptr<ScratchPool>,
    width: f64,
    height: f64,
    depth: f64,
    nx: i32,
    ny: i32,
    nz: i32,
    ox: f64,
    oy: f64,
    oz: f64
  ): ptr<TetMeshSoA> {
    let numNX: i32 = nx + 1;
    let numNY: i32 = ny + 1;
    let numNZ: i32 = nz + 1;
    let totalNodes: i32 = numNX * numNY * numNZ;
    let totalElems: i32 = nx * ny * nz * 6;
    let m: ptr<TetMeshSoA> = TetMeshSoA.create(pool, totalNodes, totalElems, 4);
    tet4BoxKernel(m, width, height, depth, nx, ny, nz, ox, oy, oz);
    return m;
  }

  promoteToTet10(pool: ptr<ScratchPool>, linear: ptr<TetMeshSoA>): ptr<TetMeshSoA> {
    let ne: i32 = linear.numElems;
    let nn: i32 = linear.numNodes;
    // Upper bound on unique edges is 6 * ne; open-addressed hash table of size >= 16 * ne
    let htCap: i32 = 16;
    while (htCap < ne * 16) htCap *= 2;
    let maxMid: i32 = ne * 6;

    let quad: ptr<TetMeshSoA> = TetMeshSoA.create(pool, nn + maxMid, ne, 10);
    with (pool.scope()) {
      let htKeyA: ptr<i32> = pool.allocI32(htCap);
      let htKeyB: ptr<i32> = pool.allocI32(htCap);
      let htVal: ptr<i32> = pool.allocI32(htCap);
      let midCntPtr: ptr<i32> = pool.allocI32(1);
      midCntPtr[0] = 0;
      let midCount: i32 = tet4PromoteTet10Kernel(linear, quad, htCap, htKeyA, htKeyB, htVal, midCntPtr);
      quad.numNodes = nn + midCount;
    }
    return quad;
  }
}

@no_gc
function tet4BoxKernel(
  m: ptr<TetMeshSoA>,
  width: f64,
  height: f64,
  depth: f64,
  nx: i32,
  ny: i32,
  nz: i32,
  ox: f64,
  oy: f64,
  oz: f64
): void {
  let numNX: i32 = nx + 1;
  let numNY: i32 = ny + 1;
  let dx: f64 = width / (nx as f64);
  let dy: f64 = height / (ny as f64);
  let dz: f64 = depth / (nz as f64);

  for (let iz: i32 = 0; iz <= nz; iz += 1) {
    for (let iy: i32 = 0; iy <= ny; iy += 1) {
      for (let ix: i32 = 0; ix <= nx; ix += 1) {
        let idx: i32 = ix + iy * numNX + iz * numNX * numNY;
        m.x[idx] = ox + (ix as f64) * dx;
        m.y[idx] = oy + (iy as f64) * dy;
        m.z[idx] = oz + (iz as f64) * dz;
      }
    }
  }

  let ePtr: i32 = 0;
  for (let iz: i32 = 0; iz < nz; iz += 1) {
    for (let iy: i32 = 0; iy < ny; iy += 1) {
      for (let ix: i32 = 0; ix < nx; ix += 1) {
        let v0: i32 = ix + iy * numNX + iz * numNX * numNY;
        let v1: i32 = (ix + 1) + iy * numNX + iz * numNX * numNY;
        let v2: i32 = (ix + 1) + (iy + 1) * numNX + iz * numNX * numNY;
        let v3: i32 = ix + (iy + 1) * numNX + iz * numNX * numNY;
        let v4: i32 = ix + iy * numNX + (iz + 1) * numNX * numNY;
        let v5: i32 = (ix + 1) + iy * numNX + (iz + 1) * numNX * numNY;
        let v6: i32 = (ix + 1) + (iy + 1) * numNX + (iz + 1) * numNX * numNY;
        let v7: i32 = ix + (iy + 1) * numNX + (iz + 1) * numNX * numNY;

        m.conn[ePtr] = v0; m.conn[ePtr + 1] = v1; m.conn[ePtr + 2] = v2; m.conn[ePtr + 3] = v6; ePtr += 4;
        m.conn[ePtr] = v0; m.conn[ePtr + 1] = v5; m.conn[ePtr + 2] = v1; m.conn[ePtr + 3] = v6; ePtr += 4;
        m.conn[ePtr] = v0; m.conn[ePtr + 1] = v2; m.conn[ePtr + 2] = v3; m.conn[ePtr + 3] = v6; ePtr += 4;
        m.conn[ePtr] = v0; m.conn[ePtr + 1] = v3; m.conn[ePtr + 2] = v7; m.conn[ePtr + 3] = v6; ePtr += 4;
        m.conn[ePtr] = v0; m.conn[ePtr + 1] = v4; m.conn[ePtr + 2] = v5; m.conn[ePtr + 3] = v6; ePtr += 4;
        m.conn[ePtr] = v0; m.conn[ePtr + 1] = v7; m.conn[ePtr + 2] = v4; m.conn[ePtr + 3] = v6; ePtr += 4;
      }
    }
  }
}

@no_gc
function tet4GetOrInsertMidEdge(
  nn: i32,
  a: i32,
  b: i32,
  htCap: i32,
  htKeyA: ptr<i32>,
  htKeyB: ptr<i32>,
  htVal: ptr<i32>,
  midCountPtr: ptr<i32>,
  quad: ptr<TetMeshSoA>
): i32 {
  let lo: i32 = a if a < b else b;
  let hi: i32 = b if a < b else a;
  let mask: i32 = htCap - 1;
  let h: i32 = ((lo * 73856093) ^ (hi * 19349663)) & mask;
  while (htKeyA[h] != -1) {
    if (htKeyA[h] == lo && htKeyB[h] == hi) return htVal[h];
    h = (h + 1) & mask;
  }
  let midIdx: i32 = nn + midCountPtr[0];
  midCountPtr[0] += 1;
  htKeyA[h] = lo;
  htKeyB[h] = hi;
  htVal[h] = midIdx;
  quad.x[midIdx] = 0.5 * (quad.x[lo] + quad.x[hi]);
  quad.y[midIdx] = 0.5 * (quad.y[lo] + quad.y[hi]);
  quad.z[midIdx] = 0.5 * (quad.z[lo] + quad.z[hi]);
  return midIdx;
}

@no_gc
function tet4PromoteTet10Kernel(
  linear: ptr<TetMeshSoA>,
  quad: ptr<TetMeshSoA>,
  htCap: i32,
  htKeyA: ptr<i32>,
  htKeyB: ptr<i32>,
  htVal: ptr<i32>,
  midCntPtr: ptr<i32>
): i32 {
  let nn: i32 = linear.numNodes;
  let ne: i32 = linear.numElems;
  for (let i: i32 = 0; i < nn; i += 1) {
    quad.x[i] = linear.x[i];
    quad.y[i] = linear.y[i];
    quad.z[i] = linear.z[i];
  }
  for (let i: i32 = 0; i < htCap; i += 1) htKeyA[i] = -1;
  midCntPtr[0] = 0;

  for (let e: i32 = 0; e < ne; e += 1) {
    let n0: i32 = linear.conn[e * 4];
    let n1: i32 = linear.conn[e * 4 + 1];
    let n2: i32 = linear.conn[e * 4 + 2];
    let n3: i32 = linear.conn[e * 4 + 3];

    let n4: i32 = tet4GetOrInsertMidEdge(nn, n0, n1, htCap, htKeyA, htKeyB, htVal, midCntPtr, quad);
    let n5: i32 = tet4GetOrInsertMidEdge(nn, n1, n2, htCap, htKeyA, htKeyB, htVal, midCntPtr, quad);
    let n6: i32 = tet4GetOrInsertMidEdge(nn, n2, n0, htCap, htKeyA, htKeyB, htVal, midCntPtr, quad);
    let n7: i32 = tet4GetOrInsertMidEdge(nn, n0, n3, htCap, htKeyA, htKeyB, htVal, midCntPtr, quad);
    let n8: i32 = tet4GetOrInsertMidEdge(nn, n1, n3, htCap, htKeyA, htKeyB, htVal, midCntPtr, quad);
    let n9: i32 = tet4GetOrInsertMidEdge(nn, n2, n3, htCap, htKeyA, htKeyB, htVal, midCntPtr, quad);

    let o: i32 = e * 10;
    quad.conn[o] = n0; quad.conn[o + 1] = n1; quad.conn[o + 2] = n2; quad.conn[o + 3] = n3;
    quad.conn[o + 4] = n4; quad.conn[o + 5] = n5; quad.conn[o + 6] = n6;
    quad.conn[o + 7] = n7; quad.conn[o + 8] = n8; quad.conn[o + 9] = n9;
  }
  return midCntPtr[0];
}

// --- Quadratic 10-Node Tetrahedral Element (Tet10Element) ---

@no_gc
export function tet10ShapeFunctions(l0: f64, l1: f64, l2: f64, l3: f64, outN10: ptr<f64>): void {
  outN10[0] = l0 * (2.0 * l0 - 1.0);
  outN10[1] = l1 * (2.0 * l1 - 1.0);
  outN10[2] = l2 * (2.0 * l2 - 1.0);
  outN10[3] = l3 * (2.0 * l3 - 1.0);
  outN10[4] = 4.0 * l0 * l1;
  outN10[5] = 4.0 * l1 * l2;
  outN10[6] = 4.0 * l2 * l0;
  outN10[7] = 4.0 * l0 * l3;
  outN10[8] = 4.0 * l1 * l3;
  outN10[9] = 4.0 * l2 * l3;
}

@no_gc
export function tet10NaturalDerivs(l0: f64, l1: f64, l2: f64, l3: f64, dNdr: ptr<f64>, dNds: ptr<f64>, dNdt: ptr<f64>): void {
  dNdr[0] = 1.0 - 4.0 * l0; dNds[0] = 1.0 - 4.0 * l0; dNdt[0] = 1.0 - 4.0 * l0;
  dNdr[1] = 4.0 * l1 - 1.0; dNds[1] = 0.0;            dNdt[1] = 0.0;
  dNdr[2] = 0.0;            dNds[2] = 4.0 * l2 - 1.0; dNdt[2] = 0.0;
  dNdr[3] = 0.0;            dNds[3] = 0.0;            dNdt[3] = 4.0 * l3 - 1.0;
  dNdr[4] = 4.0 * (l0 - l1); dNds[4] = -4.0 * l1;     dNdt[4] = -4.0 * l1;
  dNdr[5] = 4.0 * l2;        dNds[5] = 4.0 * l1;      dNdt[5] = 0.0;
  dNdr[6] = -4.0 * l2;       dNds[6] = 4.0 * (l0 - l2); dNdt[6] = -4.0 * l2;
  dNdr[7] = -4.0 * l3;       dNds[7] = -4.0 * l3;     dNdt[7] = 4.0 * (l0 - l3);
  dNdr[8] = 4.0 * l3;        dNds[8] = 0.0;           dNdt[8] = 4.0 * l1;
  dNdr[9] = 0.0;             dNds[9] = 4.0 * l3;      dNdt[9] = 4.0 * l2;
}

export struct Tet10Element {
  computeStiffness(
    pool: ptr<ScratchPool>,
    coords30: ptr<f64>,
    d36: ptr<f64>,
    keOut900: ptr<f64>,
    bGaussOut720: ptr<f64>
  ): f64 {
    let vol: f64 = -1.0;
    with (pool.scope()) {
      let work: ptr<f64> = pool.allocF64(240);
      vol = tet10StiffnessKernel(coords30, d36, keOut900, bGaussOut720, work);
    }
    return vol;
  }

  computeMass(
    pool: ptr<ScratchPool>,
    coords30: ptr<f64>,
    rho: f64,
    meOut900: ptr<f64>
  ): f64 {
    let vol: f64 = -1.0;
    with (pool.scope()) {
      let work: ptr<f64> = pool.allocF64(48);
      vol = tet10MassKernel(coords30, rho, meOut900, work);
    }
    return vol;
  }

  computeVonMisesStress(
    bGauss720: ptr<f64>,
    d36: ptr<f64>,
    ue30: ptr<f64>,
    eps6: ptr<f64>,
    stressOut6: ptr<f64>
  ): f64 {
    return tet10StressKernel(bGauss720, d36, ue30, eps6, stressOut6);
  }
}

@no_gc
export function tet10StiffnessKernel(
  coords30: ptr<f64>,
  d36: ptr<f64>,
  keOut900: ptr<f64>,
  bGaussOut720: ptr<f64>,
  work240: ptr<f64>
): f64 {
  let s5: f64 = sqrtF64(5.0);
  let alpha: f64 = (5.0 + 3.0 * s5) / 20.0;
  let beta: f64 = (5.0 - s5) / 20.0;
  let wG: f64 = 1.0 / 24.0;

  let dNdr: ptr<f64> = work240;
  let dNds: ptr<f64> = ((work240 as usize) + ((10 * 8) as usize)) as ptr<f64>;
  let dNdt: ptr<f64> = ((work240 as usize) + ((20 * 8) as usize)) as ptr<f64>;
  let dNdx: ptr<f64> = ((work240 as usize) + ((30 * 8) as usize)) as ptr<f64>;
  let dNdy: ptr<f64> = ((work240 as usize) + ((40 * 8) as usize)) as ptr<f64>;
  let dNdz: ptr<f64> = ((work240 as usize) + ((50 * 8) as usize)) as ptr<f64>;
  let dbMat: ptr<f64> = ((work240 as usize) + ((60 * 8) as usize)) as ptr<f64>; // 180 f64s

  for (let i: i32 = 0; i < 900; i += 1) keOut900[i] = 0.0;
  let totalVol: f64 = 0.0;

  for (let g: i32 = 0; g < 4; g += 1) {
    let l0: f64 = alpha if g == 0 else beta;
    let l1: f64 = alpha if g == 1 else beta;
    let l2: f64 = alpha if g == 2 else beta;
    let l3: f64 = alpha if g == 3 else beta;
    tet10NaturalDerivs(l0, l1, l2, l3, dNdr, dNds, dNdt);

    let j11: f64 = 0.0; let j12: f64 = 0.0; let j13: f64 = 0.0;
    let j21: f64 = 0.0; let j22: f64 = 0.0; let j23: f64 = 0.0;
    let j31: f64 = 0.0; let j32: f64 = 0.0; let j33: f64 = 0.0;
    for (let i: i32 = 0; i < 10; i += 1) {
      let x: f64 = coords30[i * 3]; let y: f64 = coords30[i * 3 + 1]; let z: f64 = coords30[i * 3 + 2];
      j11 += dNdr[i] * x; j12 += dNdr[i] * y; j13 += dNdr[i] * z;
      j21 += dNds[i] * x; j22 += dNds[i] * y; j23 += dNds[i] * z;
      j31 += dNdt[i] * x; j32 += dNdt[i] * y; j33 += dNdt[i] * z;
    }
    let detJ: f64 = j11 * (j22 * j33 - j23 * j32) - j12 * (j21 * j33 - j23 * j31) + j13 * (j21 * j32 - j22 * j31);
    if (!isFiniteF64(detJ) || detJ <= 1.0e-18) return -1.0;

    totalVol += detJ * wG;
    let invD: f64 = 1.0 / detJ;
    let i11: f64 = (j22 * j33 - j23 * j32) * invD;
    let i12: f64 = (j13 * j32 - j12 * j33) * invD;
    let i13: f64 = (j12 * j23 - j13 * j22) * invD;
    let i21: f64 = (j23 * j31 - j21 * j33) * invD;
    let i22: f64 = (j11 * j33 - j13 * j31) * invD;
    let i23: f64 = (j13 * j21 - j11 * j23) * invD;
    let i31: f64 = (j21 * j32 - j22 * j31) * invD;
    let i32: f64 = (j12 * j31 - j11 * j32) * invD;
    let i33: f64 = (j11 * j22 - j12 * j21) * invD;

    for (let i: i32 = 0; i < 10; i += 1) {
      let dr: f64 = dNdr[i]; let ds: f64 = dNds[i]; let dt: f64 = dNdt[i];
      dNdx[i] = i11 * dr + i12 * ds + i13 * dt;
      dNdy[i] = i21 * dr + i22 * ds + i23 * dt;
      dNdz[i] = i31 * dr + i32 * ds + i33 * dt;
    }

    let bMat: ptr<f64> = ((bGaussOut720 as usize) + (((g * 180) as usize) * 8)) as ptr<f64>;
    for (let i: i32 = 0; i < 180; i += 1) bMat[i] = 0.0;
    for (let i: i32 = 0; i < 10; i += 1) {
      let col: i32 = i * 3;
      let bx: f64 = dNdx[i]; let by: f64 = dNdy[i]; let bz: f64 = dNdz[i];
      bMat[0 * 30 + col + 0] = bx;
      bMat[1 * 30 + col + 1] = by;
      bMat[2 * 30 + col + 2] = bz;
      bMat[3 * 30 + col + 0] = by; bMat[3 * 30 + col + 1] = bx;
      bMat[4 * 30 + col + 1] = bz; bMat[4 * 30 + col + 2] = by;
      bMat[5 * 30 + col + 0] = bz; bMat[5 * 30 + col + 2] = bx;
    }

    for (let r: i32 = 0; r < 6; r += 1) {
      for (let c: i32 = 0; c < 30; c += 1) {
        let s: f64 = 0.0;
        for (let k: i32 = 0; k < 6; k += 1) s += d36[r * 6 + k] * bMat[k * 30 + c];
        dbMat[r * 30 + c] = s;
      }
    }
    let dV: f64 = wG * detJ;
    for (let r: i32 = 0; r < 30; r += 1) {
      for (let c: i32 = 0; c < 30; c += 1) {
        let s: f64 = 0.0;
        for (let k: i32 = 0; k < 6; k += 1) s += bMat[k * 30 + r] * dbMat[k * 30 + c];
        keOut900[r * 30 + c] += dV * s;
      }
    }
  }
  return totalVol;
}

@no_gc
export function tet10MassKernel(coords30: ptr<f64>, rho: f64, meOut900: ptr<f64>, work48: ptr<f64>): f64 {
  let dNdr: ptr<f64> = work48;
  let dNds: ptr<f64> = ((work48 as usize) + ((10 * 8) as usize)) as ptr<f64>;
  let dNdt: ptr<f64> = ((work48 as usize) + ((20 * 8) as usize)) as ptr<f64>;
  let nShape: ptr<f64> = ((work48 as usize) + ((30 * 8) as usize)) as ptr<f64>;

  for (let i: i32 = 0; i < 900; i += 1) meOut900[i] = 0.0;
  let w0: f64 = -148.0 / (1875.0 * 6.0);
  let w1: f64 = 343.0 / (7500.0 * 6.0);
  let w2: f64 = 56.0 / (375.0 * 6.0);
  let a1: f64 = 11.0 / 14.0;
  let b1: f64 = 1.0 / 14.0;
  let sq5224: f64 = sqrtF64(5.0 / 224.0);
  let a2: f64 = 0.25 + sq5224;
  let b2: f64 = 0.25 - sq5224;
  let totalVol: f64 = 0.0;

  for (let g: i32 = 0; g < 11; g += 1) {
    let l0: f64 = 0.25; let l1: f64 = 0.25; let l2: f64 = 0.25; let l3: f64 = 0.25;
    let w: f64 = w0;
    if (g >= 1 && g <= 4) {
      w = w1;
      l0 = a1 if g == 1 else b1; l1 = a1 if g == 2 else b1; l2 = a1 if g == 3 else b1; l3 = a1 if g == 4 else b1;
    } else if (g >= 5) {
      w = w2;
      l0 = a2 if (g == 5 || g == 6 || g == 7) else b2;
      l1 = a2 if (g == 5 || g == 8 || g == 9) else b2;
      l2 = a2 if (g == 6 || g == 8 || g == 10) else b2;
      l3 = a2 if (g == 7 || g == 9 || g == 10) else b2;
    }
    tet10NaturalDerivs(l0, l1, l2, l3, dNdr, dNds, dNdt);
    tet10ShapeFunctions(l0, l1, l2, l3, nShape);

    let j11: f64 = 0.0; let j12: f64 = 0.0; let j13: f64 = 0.0;
    let j21: f64 = 0.0; let j22: f64 = 0.0; let j23: f64 = 0.0;
    let j31: f64 = 0.0; let j32: f64 = 0.0; let j33: f64 = 0.0;
    for (let i: i32 = 0; i < 10; i += 1) {
      let x: f64 = coords30[i * 3]; let y: f64 = coords30[i * 3 + 1]; let z: f64 = coords30[i * 3 + 2];
      j11 += dNdr[i] * x; j12 += dNdr[i] * y; j13 += dNdr[i] * z;
      j21 += dNds[i] * x; j22 += dNds[i] * y; j23 += dNds[i] * z;
      j31 += dNdt[i] * x; j32 += dNdt[i] * y; j33 += dNdt[i] * z;
    }
    let detJ: f64 = j11 * (j22 * j33 - j23 * j32) - j12 * (j21 * j33 - j23 * j31) + j13 * (j21 * j32 - j22 * j31);
    if (!isFiniteF64(detJ) || detJ <= 1.0e-18) return -1.0;
    let dV: f64 = w * detJ;
    totalVol += dV;
    let fac: f64 = rho * dV;
    for (let i: i32 = 0; i < 10; i += 1) {
      let ni: f64 = nShape[i];
      for (let j: i32 = 0; j < 10; j += 1) {
        let val: f64 = fac * ni * nShape[j];
        for (let d: i32 = 0; d < 3; d += 1) meOut900[(i * 3 + d) * 30 + (j * 3 + d)] += val;
      }
    }
  }
  return totalVol;
}

@no_gc
export function tet10StressKernel(
  bGauss720: ptr<f64>,
  d36: ptr<f64>,
  ue30: ptr<f64>,
  eps6: ptr<f64>,
  stressOut6: ptr<f64>
): f64 {
  for (let i: i32 = 0; i < 6; i += 1) stressOut6[i] = 0.0;
  for (let g: i32 = 0; g < 4; g += 1) {
    let bMat: ptr<f64> = ((bGauss720 as usize) + (((g * 180) as usize) * 8)) as ptr<f64>;
    for (let r: i32 = 0; r < 6; r += 1) {
      let s: f64 = 0.0;
      for (let c: i32 = 0; c < 30; c += 1) s += bMat[r * 30 + c] * ue30[c];
      eps6[r] = s;
    }
    for (let r: i32 = 0; r < 6; r += 1) {
      let s: f64 = 0.0;
      for (let c: i32 = 0; c < 6; c += 1) s += d36[r * 6 + c] * eps6[c];
      stressOut6[r] += 0.25 * s;
    }
  }
  let sxx: f64 = stressOut6[0]; let syy: f64 = stressOut6[1]; let szz: f64 = stressOut6[2];
  let sxy: f64 = stressOut6[3]; let syz: f64 = stressOut6[4]; let szx: f64 = stressOut6[5];
  let d1: f64 = sxx - syy; let d2: f64 = syy - szz; let d3: f64 = szz - sxx;
  let vm2: f64 = 0.5 * (d1 * d1 + d2 * d2 + d3 * d3) + 3.0 * (sxy * sxy + syz * syz + szx * szx);
  return sqrtF64(vm2 if vm2 > 0.0 else 0.0);
}

// ============================================================================
// 4. Mixed-Precision (f32 Inner V-Cycle + f64 Outer FPCG) SA-AMG Preconditioner
// ============================================================================

export struct CsrMatF32 {
  rows: i32;
  cols: i32;
  nnz: i32;
  rowOffsets: ptr<i32>;
  colIndices: ptr<i32>;
  values: ptr<f32>;

  fromCsr64(pool: ptr<ScratchPool>, src: ptr<CsrMat>): ptr<CsrMatF32> {
    let m: ptr<CsrMatF32> = pool.allocBytes(sizeof(CsrMatF32) as i32) as ptr<CsrMatF32>;
    m.rows = src.rows;
    m.cols = src.cols;
    m.nnz = src.nnz;
    m.rowOffsets = src.rowOffsets;
    m.colIndices = src.colIndices;
    let nnzSafe: i32 = src.nnz if src.nnz > 0 else 1;
    m.values = pool.allocBytes(nnzSafe * 4) as ptr<f32>;
    for (let i: i32 = 0; i < src.nnz; i += 1) m.values[i] = src.values[i] as f32;
    return m;
  }
}

@no_gc
export function csrSpmvF32Kernel(m: ptr<CsrMatF32>, x: ptr<f32>, y: ptr<f32>): void {
  for (let i: i32 = 0; i < m.rows; i += 1) {
    let s: f32 = 0.0f32;
    let st: i32 = m.rowOffsets[i];
    let en: i32 = m.rowOffsets[i + 1];
    for (let k: i32 = st; k < en; k += 1) s = s + m.values[k] * x[m.colIndices[k]];
    y[i] = s;
  }
}

@no_gc
export function csrJacobiSmoothF32Kernel(
  m: ptr<CsrMatF32>,
  invDiag: ptr<f32>,
  rhs: ptr<f32>,
  x: ptr<f32>,
  tmp: ptr<f32>,
  omega: f32,
  sweeps: i32
): void {
  let n: i32 = m.rows;
  for (let s: i32 = 0; s < sweeps; s += 1) {
    csrSpmvF32Kernel(m, x, tmp);
    for (let i: i32 = 0; i < n; i += 1) {
      x[i] = x[i] + omega * invDiag[i] * (rhs[i] - tmp[i]);
    }
  }
}

export struct AmgLevelF32 {
  aMat: ptr<CsrMatF32>;
  pMat: ptr<CsrMatF32>;
  rMat: ptr<CsrMatF32>;
  invDiag: ptr<f32>;
  omegaSmooth: f32;
  res: ptr<f32>;
  tmp: ptr<f32>;
  coarseRhs: ptr<f32>;
  coarseSol: ptr<f32>;
  coarseDenseF32: ptr<f32>;
  coarsePiv: ptr<i32>;
}

export struct MixedPrecisionAmg {
  numLevels: i32;
  smootherSweeps: i32;
  bytesF32: i32;
  equivBytesF64: i32;
  levels: ptr<AmgLevelF32>;
  rF32: ptr<f32>;
  zF32: ptr<f32>;

  create(
    pool: ptr<ScratchPool>,
    aFine64: ptr<CsrMat>,
    theta: f64,
    maxCoarseSize: i32,
    maxLevels: i32,
    sweeps: i32
  ): ptr<MixedPrecisionAmg> {
    let amg64: ptr<AmgPreconditioner> = AmgPreconditioner.create(pool, aFine64, theta, maxCoarseSize, maxLevels, sweeps);
    let nl: i32 = amg64.numLevels;
    let mp: ptr<MixedPrecisionAmg> = pool.allocBytes(sizeof(MixedPrecisionAmg) as i32) as ptr<MixedPrecisionAmg>;
    mp.numLevels = nl;
    mp.smootherSweeps = amg64.smootherSweeps;
    mp.levels = pool.allocBytes((sizeof(AmgLevelF32) as i32) * nl) as ptr<AmgLevelF32>;
    let nFine: i32 = aFine64.rows;
    mp.rF32 = pool.allocBytes(nFine * 4) as ptr<f32>;
    mp.zF32 = pool.allocBytes(nFine * 4) as ptr<f32>;

    let floatElems: i32 = 2 * nFine;
    let idxBytes: i32 = 0;

    for (let lvl: i32 = 0; lvl < nl; lvl += 1) {
      let src: ptr<AmgLevel> = ((amg64.levels as usize) + ((lvl as usize) * (sizeof(AmgLevel) as usize))) as ptr<AmgLevel>;
      let dst: ptr<AmgLevelF32> = ((mp.levels as usize) + ((lvl as usize) * (sizeof(AmgLevelF32) as usize))) as ptr<AmgLevelF32>;
      let n: i32 = src.aMat.rows;
      dst.aMat = CsrMatF32.fromCsr64(pool, src.aMat);
      dst.invDiag = pool.allocBytes(n * 4) as ptr<f32>;
      for (let i: i32 = 0; i < n; i += 1) dst.invDiag[i] = src.invDiag[i] as f32;
      dst.omegaSmooth = src.omegaSmooth as f32;
      dst.res = pool.allocBytes(n * 4) as ptr<f32>;
      dst.tmp = pool.allocBytes(n * 4) as ptr<f32>;
      for (let i: i32 = 0; i < n; i += 1) { dst.res[i] = 0.0f32; dst.tmp[i] = 0.0f32; }
      floatElems += dst.aMat.nnz + n * 3;
      if (lvl > 0) idxBytes += (n + 1 + dst.aMat.nnz) * 4;

      if ((src.pMat as usize) != 0 && (src.rMat as usize) != 0) {
        dst.pMat = CsrMatF32.fromCsr64(pool, src.pMat);
        dst.rMat = CsrMatF32.fromCsr64(pool, src.rMat);
        let nc: i32 = dst.rMat.rows;
        dst.coarseRhs = pool.allocBytes(nc * 4) as ptr<f32>;
        dst.coarseSol = pool.allocBytes(nc * 4) as ptr<f32>;
        floatElems += dst.pMat.nnz + dst.rMat.nnz + 2 * nc;
        idxBytes += (dst.pMat.rows + 1 + dst.pMat.nnz + dst.rMat.rows + 1 + dst.rMat.nnz) * 4;
      } else {
        dst.pMat = 0 as ptr<CsrMatF32>;
        dst.rMat = 0 as ptr<CsrMatF32>;
      }

      if (lvl == nl - 1) {
        dst.coarseDenseF32 = pool.allocBytes(n * n * 4) as ptr<f32>;
        dst.coarsePiv = pool.allocI32(n);
        for (let i: i32 = 0; i < n * n; i += 1) dst.coarseDenseF32[i] = 0.0f32;
        for (let i: i32 = 0; i < n; i += 1) {
          for (let k: i32 = dst.aMat.rowOffsets[i]; k < dst.aMat.rowOffsets[i + 1]; k += 1) {
            dst.coarseDenseF32[i * n + dst.aMat.colIndices[k]] = dst.aMat.values[k];
          }
        }
        luFactorF32(n, dst.coarseDenseF32, dst.coarsePiv);
        floatElems += n * n;
        idxBytes += n * 4;
      }
    }
    mp.bytesF32 = idxBytes + floatElems * 4;
    mp.equivBytesF64 = idxBytes + floatElems * 8;
    return mp;
  }

  bandwidthReductionPct(): f64 {
    if (this.equivBytesF64 <= 0) return 0.0;
    return (((this.equivBytesF64 - this.bytesF32) as f64) / (this.equivBytesF64 as f64)) * 100.0;
  }

  applyVcycleF32(r64: ptr<f64>, z64: ptr<f64>): void {
    mixedAmgApplyVcycleKernel(this, r64, z64);
  }

  solvePcg(
    pool: ptr<ScratchPool>,
    aFine64: ptr<CsrMat>,
    b64: ptr<f64>,
    x64: ptr<f64>,
    maxIter: i32,
    tol: f64
  ): i32 {
    let n: i32 = aFine64.rows;
    let iters: i32 = -1;
    with (pool.scope()) {
      let r: ptr<f64> = pool.allocF64(n);
      let z: ptr<f64> = pool.allocF64(n);
      let zPrev: ptr<f64> = pool.allocF64(n);
      let p: ptr<f64> = pool.allocF64(n);
      let ap: ptr<f64> = pool.allocF64(n);
      let rPrev: ptr<f64> = pool.allocF64(n);
      iters = mixedAmgFpcgKernel(this, aFine64, b64, x64, maxIter, tol, r, z, zPrev, p, ap, rPrev);
    }
    return iters;
  }
}

@no_gc
function mixedAmgVcycleRec(mp: ptr<MixedPrecisionAmg>, lvl: i32, rhs: ptr<f32>, x: ptr<f32>): void {
  let lv: ptr<AmgLevelF32> = ((mp.levels as usize) + ((lvl as usize) * (sizeof(AmgLevelF32) as usize))) as ptr<AmgLevelF32>;
  let n: i32 = lv.aMat.rows;
  if (lvl == mp.numLevels - 1) {
    luSolveF32(n, lv.coarseDenseF32, lv.coarsePiv, rhs, x);
    return;
  }
  csrJacobiSmoothF32Kernel(lv.aMat, lv.invDiag, rhs, x, lv.tmp, lv.omegaSmooth, mp.smootherSweeps);
  csrSpmvF32Kernel(lv.aMat, x, lv.tmp);
  for (let i: i32 = 0; i < n; i += 1) lv.res[i] = rhs[i] - lv.tmp[i];
  csrSpmvF32Kernel(lv.rMat, lv.res, lv.coarseRhs);
  let nc: i32 = lv.rMat.rows;
  for (let i: i32 = 0; i < nc; i += 1) lv.coarseSol[i] = 0.0f32;
  mixedAmgVcycleRec(mp, lvl + 1, lv.coarseRhs, lv.coarseSol);
  csrSpmvF32Kernel(lv.pMat, lv.coarseSol, lv.tmp);
  for (let i: i32 = 0; i < n; i += 1) x[i] = x[i] + lv.tmp[i];
  csrJacobiSmoothF32Kernel(lv.aMat, lv.invDiag, rhs, x, lv.tmp, lv.omegaSmooth, mp.smootherSweeps);
}

@no_gc
export function mixedAmgApplyVcycleKernel(mp: ptr<MixedPrecisionAmg>, r64: ptr<f64>, z64: ptr<f64>): void {
  let lv0: ptr<AmgLevelF32> = mp.levels;
  let n: i32 = lv0.aMat.rows;
  let maxAbs: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let a: f64 = fabs(r64[i]);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs < 1.0e-300) {
    for (let i: i32 = 0; i < n; i += 1) z64[i] = 0.0;
    return;
  }
  let invScale: f64 = 1.0 / maxAbs;
  for (let i: i32 = 0; i < n; i += 1) {
    mp.rF32[i] = (r64[i] * invScale) as f32;
    mp.zF32[i] = 0.0f32;
  }
  mixedAmgVcycleRec(mp, 0, mp.rF32, mp.zF32);
  for (let i: i32 = 0; i < n; i += 1) z64[i] = (mp.zF32[i] as f64) * maxAbs;
}

@no_gc
function mixedAmgFpcgKernel(
  mp: ptr<MixedPrecisionAmg>,
  aMat: ptr<CsrMat>,
  b: ptr<f64>,
  x: ptr<f64>,
  maxIter: i32,
  tol: f64,
  r: ptr<f64>,
  z: ptr<f64>,
  zPrev: ptr<f64>,
  p: ptr<f64>,
  ap: ptr<f64>,
  rPrev: ptr<f64>
): i32 {
  let n: i32 = aMat.rows;
  csrSpmvKernel(aMat, x, ap);
  for (let i: i32 = 0; i < n; i += 1) r[i] = b[i] - ap[i];
  let bNorm: f64 = sqrtF64(dotF64(n, b, b));
  if (bNorm < 1.0e-30) bNorm = 1.0;

  mixedAmgApplyVcycleKernel(mp, r, z);
  for (let i: i32 = 0; i < n; i += 1) p[i] = z[i];
  let rz: f64 = dotF64(n, r, z);

  for (let it: i32 = 1; it <= maxIter; it += 1) {
    csrSpmvKernel(aMat, p, ap);
    let pAp: f64 = dotF64(n, p, ap);
    if (fabs(pAp) < 1.0e-30) return it;
    let alpha: f64 = rz / pAp;
    for (let i: i32 = 0; i < n; i += 1) {
      rPrev[i] = r[i];
      zPrev[i] = z[i];
      x[i] += alpha * p[i];
      r[i] -= alpha * ap[i];
    }
    let rNorm: f64 = sqrtF64(dotF64(n, r, r));
    if (rNorm / bNorm <= tol) return it;

    mixedAmgApplyVcycleKernel(mp, r, z);
    // Polak-Ribiere beta for Flexible PCG with inexact f32 preconditioner
    let rDiffZ: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) rDiffZ += (r[i] - rPrev[i]) * z[i];
    let rzNew: f64 = dotF64(n, r, z);
    let beta: f64 = rDiffZ / (rz if fabs(rz) > 1.0e-30 else 1.0e-30);
    if (beta < 0.0) beta = 0.0;
    for (let i: i32 = 0; i < n; i += 1) p[i] = z[i] + beta * p[i];
    rz = rzNew;
  }
  return -1;
}

// ============================================================================
// 5. D2Q9 & D3Q19 Lattice Boltzmann, Octree Scaling & Reverse-Mode Adjoint LBM
// ============================================================================

@no_gc function d2q9Cx(q: i32): i32 {
  if (q == 1 || q == 5 || q == 8) return 1;
  if (q == 3 || q == 6 || q == 7) return -1;
  return 0;
}
@no_gc function d2q9Cy(q: i32): i32 {
  if (q == 2 || q == 5 || q == 6) return 1;
  if (q == 4 || q == 7 || q == 8) return -1;
  return 0;
}
@no_gc function d2q9Opp(q: i32): i32 {
  if (q == 0) return 0;
  if (q == 1) return 3; if (q == 3) return 1;
  if (q == 2) return 4; if (q == 4) return 2;
  if (q == 5) return 7; if (q == 7) return 5;
  if (q == 6) return 8;
  return 6;
}
@no_gc function d2q9W(q: i32): f64 {
  if (q == 0) return 4.0 / 9.0;
  if (q <= 4) return 1.0 / 9.0;
  return 1.0 / 36.0;
}

@no_gc export function d3q19Cx(q: i32): i32 {
  if (q == 1 || q == 7 || q == 9 || q == 11 || q == 13) return 1;
  if (q == 2 || q == 8 || q == 10 || q == 12 || q == 14) return -1;
  return 0;
}
@no_gc export function d3q19Cy(q: i32): i32 {
  if (q == 3 || q == 7 || q == 10 || q == 15 || q == 17) return 1;
  if (q == 4 || q == 8 || q == 9 || q == 16 || q == 18) return -1;
  return 0;
}
@no_gc export function d3q19Cz(q: i32): i32 {
  if (q == 5 || q == 11 || q == 14 || q == 15 || q == 18) return 1;
  if (q == 6 || q == 12 || q == 13 || q == 16 || q == 17) return -1;
  return 0;
}
@no_gc export function d3q19Opp(q: i32): i32 {
  if (q == 0) return 0;
  return (q + 1) if (q % 2 == 1) else (q - 1);
}
@no_gc export function d3q19W(q: i32): f64 {
  if (q == 0) return 1.0 / 3.0;
  if (q <= 6) return 1.0 / 18.0;
  return 1.0 / 36.0;
}

@no_gc
export function computeAcousticFineTau(coarseTau: f64): f64 {
  return 0.5 + 2.0 * (coarseTau - 0.5);
}

@no_gc
export function computeLbmPhysicalViscosity(tau: f64, dx: f64, dt: f64): f64 {
  return (1.0 / 3.0) * (tau - 0.5) * ((dx * dx) / dt);
}

export struct LbmSolver2D {
  nx: i32;
  ny: i32;
  totalCells: i32;
  tau: f64;
  uInX: f64;
  uInY: f64;
  ping: bool;
  f0: ptr<f32>;
  f1: ptr<f32>;
  rho: ptr<f32>;
  ux: ptr<f32>;
  uy: ptr<f32>;
  cellTypes: ptr<u8>;

  create(pool: ptr<ScratchPool>, nx: i32, ny: i32, tau: f64, uInX: f64, uInY: f64): ptr<LbmSolver2D> {
    let tot: i32 = nx * ny;
    let s: ptr<LbmSolver2D> = pool.allocBytes(sizeof(LbmSolver2D) as i32) as ptr<LbmSolver2D>;
    s.nx = nx; s.ny = ny; s.totalCells = tot;
    s.tau = tau; s.uInX = uInX; s.uInY = uInY; s.ping = true;
    s.f0 = pool.allocBytes(tot * 9 * 4) as ptr<f32>;
    s.f1 = pool.allocBytes(tot * 9 * 4) as ptr<f32>;
    s.rho = pool.allocBytes(tot * 4) as ptr<f32>;
    s.ux = pool.allocBytes(tot * 4) as ptr<f32>;
    s.uy = pool.allocBytes(tot * 4) as ptr<f32>;
    s.cellTypes = pool.allocU8(tot);
    for (let i: i32 = 0; i < tot; i += 1) s.cellTypes[i] = 0u8;
    s.initEquilibrium();
    return s;
  }

  initEquilibrium(): void {
    lbm2dInitKernel(this);
  }

  step(): void {
    lbm2dStepKernel(this);
  }
}

@no_gc
export function lbm2dInitKernel(s: ptr<LbmSolver2D>): void {
  let tot: i32 = s.totalCells;
  for (let idx: i32 = 0; idx < tot; idx += 1) {
    let ct: i32 = s.cellTypes[idx] as i32;
    let isSolid: bool = ct == 1 || ct == 2;
    let ux: f64 = 0.0 if isSolid else s.uInX;
    let uy: f64 = 0.0 if isSolid else s.uInY;
    let uSq: f64 = ux * ux + uy * uy;
    s.rho[idx] = 1.0f32;
    s.ux[idx] = ux as f32;
    s.uy[idx] = uy as f32;
    for (let q: i32 = 0; q < 9; q += 1) {
      let cu: f64 = (d2q9Cx(q) as f64) * ux + (d2q9Cy(q) as f64) * uy;
      let feq: f32 = (d2q9W(q) * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * uSq)) as f32;
      s.f0[q * tot + idx] = feq;
      s.f1[q * tot + idx] = feq;
    }
  }
}

@no_gc
export function lbm2dStepKernel(s: ptr<LbmSolver2D>): void {
  let nx: i32 = s.nx; let ny: i32 = s.ny; let tot: i32 = s.totalCells;
  let omega: f64 = 1.0 / s.tau;
  let fSrc: ptr<f32> = s.f0 if s.ping else s.f1;
  let fDst: ptr<f32> = s.f1 if s.ping else s.f0;

  for (let y: i32 = 0; y < ny; y += 1) {
    for (let x: i32 = 0; x < nx; x += 1) {
      let idx: i32 = x + y * nx;
      let ct: i32 = s.cellTypes[idx] as i32;
      if (ct == 1 || ct == 2) continue;

      let rho: f64 = 0.0; let jx: f64 = 0.0; let jy: f64 = 0.0;
      for (let q: i32 = 0; q < 9; q += 1) {
        let fq: f64 = fSrc[q * tot + idx] as f64;
        rho += fq;
        jx += (d2q9Cx(q) as f64) * fq;
        jy += (d2q9Cy(q) as f64) * fq;
      }
      if (ct == 3) { jx = rho * s.uInX; jy = rho * s.uInY; }
      else if (ct == 4) { rho = 1.0; }
      let invR: f64 = 1.0 / (rho if rho > 1.0e-8 else 1.0e-8);
      let ux: f64 = jx * invR;
      let uy: f64 = jy * invR;
      let uSq: f64 = ux * ux + uy * uy;
      s.rho[idx] = rho as f32;
      s.ux[idx] = ux as f32;
      s.uy[idx] = uy as f32;

      for (let q: i32 = 0; q < 9; q += 1) {
        let cx: i32 = d2q9Cx(q); let cy: i32 = d2q9Cy(q);
        let cu: f64 = (cx as f64) * ux + (cy as f64) * uy;
        let feq: f64 = d2q9W(q) * rho * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * uSq);
        let fq: f64 = fSrc[q * tot + idx] as f64;
        let fPost: f32 = (fq - omega * (fq - feq)) as f32;

        let nxC: i32 = x + cx; let nyC: i32 = y + cy;
        if (nxC < 0 || nxC >= nx || nyC < 0 || nyC >= ny) {
          fDst[d2q9Opp(q) * tot + idx] = fPost;
        } else {
          let tIdx: i32 = nxC + nyC * nx;
          let tCt: i32 = s.cellTypes[tIdx] as i32;
          if (tCt == 1 || tCt == 2) fDst[d2q9Opp(q) * tot + idx] = fPost;
          else fDst[q * tot + tIdx] = fPost;
        }
      }
    }
  }
  s.ping = !s.ping;
}

export struct LbmSolver3D {
  nx: i32;
  ny: i32;
  nz: i32;
  totalCells: i32;
  tau: f64;
  uInX: f64;
  uInY: f64;
  uInZ: f64;
  ping: bool;
  f0: ptr<f32>;
  f1: ptr<f32>;
  rho: ptr<f32>;
  ux: ptr<f32>;
  uy: ptr<f32>;
  uz: ptr<f32>;
  cellTypes: ptr<u8>;

  create(pool: ptr<ScratchPool>, nx: i32, ny: i32, nz: i32, tau: f64, uInX: f64, uInY: f64, uInZ: f64): ptr<LbmSolver3D> {
    let tot: i32 = nx * ny * nz;
    let s: ptr<LbmSolver3D> = pool.allocBytes(sizeof(LbmSolver3D) as i32) as ptr<LbmSolver3D>;
    s.nx = nx; s.ny = ny; s.nz = nz; s.totalCells = tot;
    s.tau = tau; s.uInX = uInX; s.uInY = uInY; s.uInZ = uInZ; s.ping = true;
    s.f0 = pool.allocBytes(tot * 19 * 4) as ptr<f32>;
    s.f1 = pool.allocBytes(tot * 19 * 4) as ptr<f32>;
    s.rho = pool.allocBytes(tot * 4) as ptr<f32>;
    s.ux = pool.allocBytes(tot * 4) as ptr<f32>;
    s.uy = pool.allocBytes(tot * 4) as ptr<f32>;
    s.uz = pool.allocBytes(tot * 4) as ptr<f32>;
    s.cellTypes = pool.allocU8(tot);
    for (let i: i32 = 0; i < tot; i += 1) s.cellTypes[i] = 0u8;
    s.initEquilibrium();
    return s;
  }

  initEquilibrium(): void {
    lbm3dInitKernel(this);
  }

  step(): void {
    lbm3dStepKernel(this);
  }
}

@no_gc
export function lbm3dInitKernel(s: ptr<LbmSolver3D>): void {
  let tot: i32 = s.totalCells;
  for (let idx: i32 = 0; idx < tot; idx += 1) {
    let ct: i32 = s.cellTypes[idx] as i32;
    let isSolid: bool = ct == 1 || ct == 2;
    let ux: f64 = 0.0 if isSolid else s.uInX;
    let uy: f64 = 0.0 if isSolid else s.uInY;
    let uz: f64 = 0.0 if isSolid else s.uInZ;
    let uSq: f64 = ux * ux + uy * uy + uz * uz;
    s.rho[idx] = 1.0f32;
    s.ux[idx] = ux as f32;
    s.uy[idx] = uy as f32;
    s.uz[idx] = uz as f32;
    for (let q: i32 = 0; q < 19; q += 1) {
      let cu: f64 = (d3q19Cx(q) as f64) * ux + (d3q19Cy(q) as f64) * uy + (d3q19Cz(q) as f64) * uz;
      let feq: f32 = (d3q19W(q) * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * uSq)) as f32;
      s.f0[q * tot + idx] = feq;
      s.f1[q * tot + idx] = feq;
    }
  }
}

@no_gc
export function lbm3dStepKernel(s: ptr<LbmSolver3D>): void {
  let nx: i32 = s.nx; let ny: i32 = s.ny; let nz: i32 = s.nz; let tot: i32 = s.totalCells;
  let omega: f64 = 1.0 / s.tau;
  let fSrc: ptr<f32> = s.f0 if s.ping else s.f1;
  let fDst: ptr<f32> = s.f1 if s.ping else s.f0;

  for (let z: i32 = 0; z < nz; z += 1) {
    for (let y: i32 = 0; y < ny; y += 1) {
      for (let x: i32 = 0; x < nx; x += 1) {
        let idx: i32 = x + y * nx + z * nx * ny;
        let ct: i32 = s.cellTypes[idx] as i32;
        if (ct == 1 || ct == 2) continue;

        let rho: f64 = 0.0; let jx: f64 = 0.0; let jy: f64 = 0.0; let jz: f64 = 0.0;
        for (let q: i32 = 0; q < 19; q += 1) {
          let fq: f64 = fSrc[q * tot + idx] as f64;
          rho += fq;
          jx += (d3q19Cx(q) as f64) * fq;
          jy += (d3q19Cy(q) as f64) * fq;
          jz += (d3q19Cz(q) as f64) * fq;
        }
        if (ct == 3) { jx = rho * s.uInX; jy = rho * s.uInY; jz = rho * s.uInZ; }
        else if (ct == 4) { rho = 1.0; }
        let invR: f64 = 1.0 / (rho if rho > 1.0e-8 else 1.0e-8);
        let ux: f64 = jx * invR; let uy: f64 = jy * invR; let uz: f64 = jz * invR;
        let uSq: f64 = ux * ux + uy * uy + uz * uz;
        s.rho[idx] = rho as f32; s.ux[idx] = ux as f32; s.uy[idx] = uy as f32; s.uz[idx] = uz as f32;

        for (let q: i32 = 0; q < 19; q += 1) {
          let cx: i32 = d3q19Cx(q); let cy: i32 = d3q19Cy(q); let cz: i32 = d3q19Cz(q);
          let cu: f64 = (cx as f64) * ux + (cy as f64) * uy + (cz as f64) * uz;
          let feq: f64 = d3q19W(q) * rho * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * uSq);
          let fq: f64 = fSrc[q * tot + idx] as f64;
          let fPost: f32 = (fq - omega * (fq - feq)) as f32;

          let nxC: i32 = x + cx; let nyC: i32 = y + cy; let nzC: i32 = z + cz;
          if (nxC < 0 || nxC >= nx || nyC < 0 || nyC >= ny || nzC < 0 || nzC >= nz) {
            fDst[d3q19Opp(q) * tot + idx] = fPost;
          } else {
            let tIdx: i32 = nxC + nyC * nx + nzC * nx * ny;
            let tCt: i32 = s.cellTypes[tIdx] as i32;
            if (tCt == 1 || tCt == 2) fDst[d3q19Opp(q) * tot + idx] = fPost;
            else fDst[q * tot + tIdx] = fPost;
          }
        }
      }
    }
  }
  s.ping = !s.ping;
}

// --- Reverse-Mode Discrete Adjoint D3Q19 LBM Solver ---

export struct AdjointLbmResult {
  objective: f64;
  gradient: ptr<f64>;
  sensitivityField: ptr<f32>;
  velocityMagnitude: ptr<f32>;
}

export struct AdjointLbmSolver {
  nx: i32;
  ny: i32;
  nz: i32;
  totalCells: i32;
  tau: f64;
  maxResistance: f64;
  dragPowerWeight: f64;
  uInX: f64;
  uInY: f64;
  uInZ: f64;
  cellTypes: ptr<u8>;

  create(
    pool: ptr<ScratchPool>,
    nx: i32,
    ny: i32,
    nz: i32,
    tau: f64,
    maxResistance: f64,
    dragPowerWeight: f64,
    uInX: f64,
    uInY: f64,
    uInZ: f64
  ): ptr<AdjointLbmSolver> {
    let tot: i32 = nx * ny * nz;
    let a: ptr<AdjointLbmSolver> = pool.allocBytes(sizeof(AdjointLbmSolver) as i32) as ptr<AdjointLbmSolver>;
    a.nx = nx; a.ny = ny; a.nz = nz; a.totalCells = tot;
    a.tau = tau;
    a.maxResistance = maxResistance if maxResistance > 0.0 else 0.9;
    a.dragPowerWeight = dragPowerWeight if dragPowerWeight > 0.0 else 1.0;
    a.uInX = uInX; a.uInY = uInY; a.uInZ = uInZ;
    a.cellTypes = pool.allocU8(tot);
    for (let i: i32 = 0; i < tot; i += 1) a.cellTypes[i] = 0u8;
    return a;
  }

  evaluate(
    pool: ptr<ScratchPool>,
    alpha: ptr<f64>,
    numSteps: i32,
    computeGradient: bool
  ): AdjointLbmResult {
    let tot: i32 = this.totalCells;
    let grad: ptr<f64> = pool.allocF64(tot);
    let sens: ptr<f32> = pool.allocBytes(tot * 4) as ptr<f32>;
    let velMag: ptr<f32> = pool.allocBytes(tot * 4) as ptr<f32>;
    let obj: f64 = 0.0;

    with (pool.scope()) {
      let fHist: ptr<f64> = pool.allocF64((numSteps + 1) * tot * 19);
      let fPost: ptr<f64> = pool.allocF64(tot * 19);
      let rhoHist: ptr<f64> = pool.allocF64(numSteps * tot);
      let uxHist: ptr<f64> = pool.allocF64(numSteps * tot);
      let uyHist: ptr<f64> = pool.allocF64(numSteps * tot);
      let uzHist: ptr<f64> = pool.allocF64(numSteps * tot);
      let adjFNext: ptr<f64> = pool.allocF64(tot * 19);
      let adjFPost: ptr<f64> = pool.allocF64(tot * 19);
      let adjFCur: ptr<f64> = pool.allocF64(tot * 19);
      obj = adjointLbmEvaluateKernel(
        this, alpha, numSteps, computeGradient,
        fHist, fPost, rhoHist, uxHist, uyHist, uzHist, adjFNext, adjFPost, adjFCur,
        grad, sens, velMag
      );
    }
    return AdjointLbmResult {
      objective: obj,
      gradient: grad,
      sensitivityField: sens,
      velocityMagnitude: velMag,
    };
  }
}

@no_gc
function adjointLbmEvaluateKernel(
  a: ptr<AdjointLbmSolver>,
  alpha: ptr<f64>,
  steps: i32,
  computeGradient: bool,
  fHist: ptr<f64>,
  fPost: ptr<f64>,
  rhoHist: ptr<f64>,
  uxHist: ptr<f64>,
  uyHist: ptr<f64>,
  uzHist: ptr<f64>,
  adjFNext: ptr<f64>,
  adjFPost: ptr<f64>,
  adjFCur: ptr<f64>,
  grad: ptr<f64>,
  sens: ptr<f32>,
  velMag: ptr<f32>
): f64 {
  let nx: i32 = a.nx; let ny: i32 = a.ny; let nz: i32 = a.nz; let tot: i32 = a.totalCells;
  let omega: f64 = 1.0 / a.tau;
  let dMax: f64 = a.maxResistance;
  let wPwr: f64 = a.dragPowerWeight;
  let strideF: i32 = tot * 19;

  for (let idx: i32 = 0; idx < tot; idx += 1) {
    let ct: i32 = a.cellTypes[idx] as i32;
    let isSolid: bool = ct == 1 || ct == 2;
    let ux: f64 = 0.0 if isSolid else a.uInX;
    let uy: f64 = 0.0 if isSolid else a.uInY;
    let uz: f64 = 0.0 if isSolid else a.uInZ;
    let uSq: f64 = ux * ux + uy * uy + uz * uz;
    for (let q: i32 = 0; q < 19; q += 1) {
      let cu: f64 = (d3q19Cx(q) as f64) * ux + (d3q19Cy(q) as f64) * uy + (d3q19Cz(q) as f64) * uz;
      fHist[q * tot + idx] = d3q19W(q) * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * uSq);
    }
    grad[idx] = 0.0;
    sens[idx] = 0.0f32;
  }

  let obj: f64 = 0.0;
  for (let t: i32 = 0; t < steps; t += 1) {
    let fCur: ptr<f64> = ((fHist as usize) + (((t * strideF) as usize) * 8)) as ptr<f64>;
    let fNext: ptr<f64> = ((fHist as usize) + ((((t + 1) * strideF) as usize) * 8)) as ptr<f64>;
    for (let i: i32 = 0; i < strideF; i += 1) fNext[i] = 0.0;

    for (let idx: i32 = 0; idx < tot; idx += 1) {
      let ct: i32 = a.cellTypes[idx] as i32;
      if (ct == 1 || ct == 2) {
        for (let q: i32 = 0; q < 19; q += 1) fPost[q * tot + idx] = fCur[q * tot + idx];
        continue;
      }
      let rho: f64 = 0.0; let jx: f64 = 0.0; let jy: f64 = 0.0; let jz: f64 = 0.0;
      for (let q: i32 = 0; q < 19; q += 1) {
        let fq: f64 = fCur[q * tot + idx];
        rho += fq;
        jx += (d3q19Cx(q) as f64) * fq;
        jy += (d3q19Cy(q) as f64) * fq;
        jz += (d3q19Cz(q) as f64) * fq;
      }
      if (ct == 3) { jx = rho * a.uInX; jy = rho * a.uInY; jz = rho * a.uInZ; }
      else if (ct == 4) { rho = 1.0; }
      let invR: f64 = 1.0 / (rho if rho > 1.0e-8 else 1.0e-8);
      let uxRaw: f64 = jx * invR; let uyRaw: f64 = jy * invR; let uzRaw: f64 = jz * invR;
      rhoHist[t * tot + idx] = rho;
      uxHist[t * tot + idx] = uxRaw;
      uyHist[t * tot + idx] = uyRaw;
      uzHist[t * tot + idx] = uzRaw;

      let damp: f64 = 1.0 - dMax * alpha[idx];
      let ux: f64 = damp * uxRaw; let uy: f64 = damp * uyRaw; let uz: f64 = damp * uzRaw;
      let uSq: f64 = ux * ux + uy * uy + uz * uz;
      obj += wPwr * dMax * alpha[idx] * (uxRaw * uxRaw + uyRaw * uyRaw + uzRaw * uzRaw);

      for (let q: i32 = 0; q < 19; q += 1) {
        let cu: f64 = (d3q19Cx(q) as f64) * ux + (d3q19Cy(q) as f64) * uy + (d3q19Cz(q) as f64) * uz;
        let feq: f64 = d3q19W(q) * rho * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * uSq);
        let fq: f64 = fCur[q * tot + idx];
        fPost[q * tot + idx] = fq - omega * (fq - feq);
      }
    }

    for (let z: i32 = 0; z < nz; z += 1) {
      for (let y: i32 = 0; y < ny; y += 1) {
        for (let x: i32 = 0; x < nx; x += 1) {
          let idx: i32 = x + y * nx + z * nx * ny;
          let ct: i32 = a.cellTypes[idx] as i32;
          if (ct == 1 || ct == 2) continue;
          for (let q: i32 = 0; q < 19; q += 1) {
            let nxC: i32 = x + d3q19Cx(q); let nyC: i32 = y + d3q19Cy(q); let nzC: i32 = z + d3q19Cz(q);
            let val: f64 = fPost[q * tot + idx];
            if (nxC < 0 || nxC >= nx || nyC < 0 || nyC >= ny || nzC < 0 || nzC >= nz) {
              fNext[d3q19Opp(q) * tot + idx] = val;
            } else {
              let tIdx: i32 = nxC + nyC * nx + nzC * nx * ny;
              let tCt: i32 = a.cellTypes[tIdx] as i32;
              if (tCt == 1 || tCt == 2) fNext[d3q19Opp(q) * tot + idx] = val;
              else fNext[q * tot + tIdx] = val;
            }
          }
        }
      }
    }
  }

  let lastOff: i32 = (steps - 1) * tot;
  for (let idx: i32 = 0; idx < tot; idx += 1) {
    let damp: f64 = 1.0 - dMax * alpha[idx];
    let ux: f64 = uxHist[lastOff + idx];
    let uy: f64 = uyHist[lastOff + idx];
    let uz: f64 = uzHist[lastOff + idx];
    velMag[idx] = (sqrtF64(ux * ux + uy * uy + uz * uz) * damp) as f32;
  }

  if (!computeGradient) return obj;

  for (let i: i32 = 0; i < strideF; i += 1) adjFNext[i] = 0.0;
  let t: i32 = steps - 1;
  while (t >= 0) {
    for (let i: i32 = 0; i < strideF; i += 1) { adjFPost[i] = 0.0; adjFCur[i] = 0.0; }

    for (let z: i32 = 0; z < nz; z += 1) {
      for (let y: i32 = 0; y < ny; y += 1) {
        for (let x: i32 = 0; x < nx; x += 1) {
          let idx: i32 = x + y * nx + z * nx * ny;
          let ct: i32 = a.cellTypes[idx] as i32;
          if (ct == 1 || ct == 2) continue;
          for (let q: i32 = 0; q < 19; q += 1) {
            let nxC: i32 = x + d3q19Cx(q); let nyC: i32 = y + d3q19Cy(q); let nzC: i32 = z + d3q19Cz(q);
            if (nxC < 0 || nxC >= nx || nyC < 0 || nyC >= ny || nzC < 0 || nzC >= nz) {
              adjFPost[q * tot + idx] = adjFNext[d3q19Opp(q) * tot + idx];
            } else {
              let tIdx: i32 = nxC + nyC * nx + nzC * nx * ny;
              let tCt: i32 = a.cellTypes[tIdx] as i32;
              if (tCt == 1 || tCt == 2) adjFPost[q * tot + idx] = adjFNext[d3q19Opp(q) * tot + idx];
              else adjFPost[q * tot + idx] = adjFNext[q * tot + tIdx];
            }
          }
        }
      }
    }

    let tOff: i32 = t * tot;
    for (let idx: i32 = 0; idx < tot; idx += 1) {
      let ct: i32 = a.cellTypes[idx] as i32;
      if (ct == 1 || ct == 2) continue;
      let rho: f64 = rhoHist[tOff + idx];
      let invR: f64 = 1.0 / (rho if rho > 1.0e-8 else 1.0e-8);
      let uxRaw: f64 = uxHist[tOff + idx];
      let uyRaw: f64 = uyHist[tOff + idx];
      let uzRaw: f64 = uzHist[tOff + idx];
      let damp: f64 = 1.0 - dMax * alpha[idx];
      let ux: f64 = damp * uxRaw; let uy: f64 = damp * uyRaw; let uz: f64 = damp * uzRaw;
      let uSq: f64 = ux * ux + uy * uy + uz * uz;

      grad[idx] += wPwr * dMax * (uxRaw * uxRaw + uyRaw * uyRaw + uzRaw * uzRaw);
      let adjUxRaw: f64 = 2.0 * wPwr * dMax * alpha[idx] * uxRaw;
      let adjUyRaw: f64 = 2.0 * wPwr * dMax * alpha[idx] * uyRaw;
      let adjUzRaw: f64 = 2.0 * wPwr * dMax * alpha[idx] * uzRaw;

      let adjRho: f64 = 0.0; let adjUx: f64 = 0.0; let adjUy: f64 = 0.0; let adjUz: f64 = 0.0;
      for (let q: i32 = 0; q < 19; q += 1) {
        let aPost: f64 = adjFPost[q * tot + idx];
        adjFCur[q * tot + idx] += (1.0 - omega) * aPost;
        let aFeq: f64 = omega * aPost;
        let cx: f64 = d3q19Cx(q) as f64; let cy: f64 = d3q19Cy(q) as f64; let cz: f64 = d3q19Cz(q) as f64;
        let cu: f64 = cx * ux + cy * uy + cz * uz;
        let wq: f64 = d3q19W(q);
        adjRho += aFeq * wq * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * uSq);
        let aCu: f64 = aFeq * wq * rho * (3.0 + 9.0 * cu);
        let aUSq: f64 = aFeq * wq * rho * (-1.5);
        adjUx += aCu * cx + 2.0 * aUSq * ux;
        adjUy += aCu * cy + 2.0 * aUSq * uy;
        adjUz += aCu * cz + 2.0 * aUSq * uz;
      }

      grad[idx] += -dMax * (adjUx * uxRaw + adjUy * uyRaw + adjUz * uzRaw);
      adjUxRaw += damp * adjUx;
      adjUyRaw += damp * adjUy;
      adjUzRaw += damp * adjUz;

      if (ct == 3) { adjUxRaw = 0.0; adjUyRaw = 0.0; adjUzRaw = 0.0; }
      else if (ct == 4) { adjRho = 0.0; }

      let adjJx: f64 = adjUxRaw * invR;
      let adjJy: f64 = adjUyRaw * invR;
      let adjJz: f64 = adjUzRaw * invR;
      let adjRhoTot: f64 = adjRho - (adjUxRaw * uxRaw + adjUyRaw * uyRaw + adjUzRaw * uzRaw) * invR;
      for (let q: i32 = 0; q < 19; q += 1) {
        adjFCur[q * tot + idx] += adjRhoTot
          + adjJx * (d3q19Cx(q) as f64)
          + adjJy * (d3q19Cy(q) as f64)
          + adjJz * (d3q19Cz(q) as f64);
      }
    }

    for (let i: i32 = 0; i < strideF; i += 1) adjFNext[i] = adjFCur[i];
    t -= 1;
  }

  for (let idx: i32 = 0; idx < tot; idx += 1) sens[idx] = fabs(grad[idx]) as f32;
  return obj;
}

// ============================================================================
// 6. 1D/2D Compressible Nodal Discontinuous Galerkin (CompressibleDgSolver)
// ============================================================================

export struct CompressibleDgSolver {
  nx: i32;
  ny: i32;
  dx: f64;
  dy: f64;
  order: i32;      // 1, 2, or 3
  n1: i32;         // order + 1
  nyNodes: i32;    // is2D ? n1 : 1
  nodesPerElem: i32;
  totalDofs: i32;
  is2D: bool;
  gamma: f64;
  cfl: f64;
  fluxKind: DgFluxKind;
  bcX: DgBcKind;
  bcY: DgBcKind;
  gllNodes: ptr<f64>;   // n1
  gllWeights: ptr<f64>; // n1
  diffMatrix: ptr<f64>; // n1 * n1
  state: ptr<f64>;      // 5 * totalDofs (SoA)
  u0: ptr<f64>;
  u1: ptr<f64>;
  rhs: ptr<f64>;
  fluxBuf: ptr<f64>;    // 5 * n1
  tmpL: ptr<f64>;       // 5
  tmpR: ptr<f64>;       // 5
  tmpF: ptr<f64>;       // 5

  create(
    pool: ptr<ScratchPool>,
    nx: i32,
    ny: i32,
    dx: f64,
    dy: f64,
    order: i32,
    gamma: f64,
    fluxKind: DgFluxKind,
    bcX: DgBcKind,
    bcY: DgBcKind,
    cfl: f64
  ): ptr<CompressibleDgSolver> {
    let ord: i32 = 1 if order < 1 else (3 if order > 3 else order);
    let n1: i32 = ord + 1;
    let is2d: bool = ny > 1;
    let nyN: i32 = n1 if is2d else 1;
    let npe: i32 = n1 * nyN;
    let totDofs: i32 = nx * ny * npe;
    let dg: ptr<CompressibleDgSolver> = pool.allocBytes(sizeof(CompressibleDgSolver) as i32) as ptr<CompressibleDgSolver>;
    dg.nx = nx; dg.ny = ny; dg.dx = dx; dg.dy = dy if dy > 0.0 else dx;
    dg.order = ord; dg.n1 = n1; dg.nyNodes = nyN;
    dg.nodesPerElem = npe; dg.totalDofs = totDofs; dg.is2D = is2d;
    dg.gamma = gamma if gamma > 1.0 else 1.4;
    dg.cfl = cfl if cfl > 0.0 else 0.3;
    dg.fluxKind = fluxKind; dg.bcX = bcX; dg.bcY = bcY;
    dg.gllNodes = pool.allocF64(n1);
    dg.gllWeights = pool.allocF64(n1);
    dg.diffMatrix = pool.allocF64(n1 * n1);
    dg.state = pool.allocF64(5 * totDofs);
    dg.u0 = pool.allocF64(5 * totDofs);
    dg.u1 = pool.allocF64(5 * totDofs);
    dg.rhs = pool.allocF64(5 * totDofs);
    dg.fluxBuf = pool.allocF64(5 * n1);
    dg.tmpL = pool.allocF64(5);
    dg.tmpR = pool.allocF64(5);
    dg.tmpF = pool.allocF64(5);

    with (pool.scope()) {
      let bary: ptr<f64> = pool.allocF64(n1);
      dgBuildBasisKernel(ord, n1, dg.gllNodes, dg.gllWeights, dg.diffMatrix, bary);
    }
    return dg;
  }

  initSodShockTube1D(): void {
    let td: i32 = this.totalDofs;
    let gm1: f64 = this.gamma - 1.0;
    let half: i32 = this.nx / 2;
    for (let ey: i32 = 0; ey < this.ny; ey += 1) {
      for (let ex: i32 = 0; ex < this.nx; ex += 1) {
        let rho: f64 = 1.0 if ex < half else 0.125;
        let pres: f64 = 1.0 if ex < half else 0.1;
        for (let iy: i32 = 0; iy < this.nyNodes; iy += 1) {
          for (let ix: i32 = 0; ix < this.n1; ix += 1) {
            let dof: i32 = (ey * this.nx + ex) * this.nodesPerElem + iy * this.n1 + ix;
            this.state[0 * td + dof] = rho;
            this.state[1 * td + dof] = 0.0;
            this.state[2 * td + dof] = 0.0;
            this.state[3 * td + dof] = 0.0;
            this.state[4 * td + dof] = pres / gm1;
          }
        }
      }
    }
  }

  computeCflTimestep(): f64 {
    return dgComputeDtKernel(this);
  }

  stepSspRk3(dt: f64): void {
    dgSspRk3StepKernel(this, dt);
  }
}

@no_gc
function dgBuildBasisKernel(
  ord: i32,
  n1: i32,
  nodes: ptr<f64>,
  weights: ptr<f64>,
  dMat: ptr<f64>,
  bary: ptr<f64>
): void {
  if (ord == 1) {
    nodes[0] = -1.0; nodes[1] = 1.0;
    weights[0] = 1.0; weights[1] = 1.0;
  } else if (ord == 2) {
    nodes[0] = -1.0; nodes[1] = 0.0; nodes[2] = 1.0;
    weights[0] = 1.0 / 3.0; weights[1] = 4.0 / 3.0; weights[2] = 1.0 / 3.0;
  } else {
    let s: f64 = 1.0 / sqrtF64(5.0);
    nodes[0] = -1.0; nodes[1] = -s; nodes[2] = s; nodes[3] = 1.0;
    weights[0] = 1.0 / 6.0; weights[1] = 5.0 / 6.0; weights[2] = 5.0 / 6.0; weights[3] = 1.0 / 6.0;
  }
  for (let j: i32 = 0; j < n1; j += 1) {
    let prod: f64 = 1.0;
    for (let k: i32 = 0; k < n1; k += 1) {
      if (k != j) prod *= nodes[j] - nodes[k];
    }
    bary[j] = 1.0 / prod;
  }
  for (let i: i32 = 0; i < n1; i += 1) {
    let rowSum: f64 = 0.0;
    for (let j: i32 = 0; j < n1; j += 1) {
      if (i != j) {
        let val: f64 = bary[j] / (bary[i] * (nodes[i] - nodes[j]));
        dMat[i * n1 + j] = val;
        rowSum += val;
      }
    }
    dMat[i * n1 + i] = -rowSum;
  }
}

@no_gc
export function dgComputeDtKernel(dg: ptr<CompressibleDgSolver>): f64 {
  let td: i32 = dg.totalDofs;
  let gm1: f64 = dg.gamma - 1.0;
  let invDx: f64 = 1.0 / dg.dx;
  let invDy: f64 = (1.0 / dg.dy) if dg.is2D else 0.0;
  let maxRate: f64 = 1.0e-9;

  for (let i: i32 = 0; i < td; i += 1) {
    let rho: f64 = fmax(dg.state[0 * td + i], DG_MIN_DENS);
    let u: f64 = dg.state[1 * td + i] / rho;
    let v: f64 = dg.state[2 * td + i] / rho;
    let rE: f64 = dg.state[4 * td + i];
    let p: f64 = fmax(gm1 * (rE - 0.5 * rho * (u * u + v * v)), DG_MIN_PRES);
    let c: f64 = sqrtF64((dg.gamma * p) / rho);
    let rate: f64 = (fabs(u) + c) * invDx + (((fabs(v) + c) * invDy) if dg.is2D else 0.0);
    if (rate > maxRate) maxRate = rate;
  }
  return (dg.cfl / ((2 * dg.order + 1) as f64)) / maxRate;
}

@no_gc
function dgEvalEulerFlux(u5: ptr<f64>, nx: f64, ny: f64, gamma: f64, out5: ptr<f64>): void {
  let rho: f64 = fmax(u5[0], DG_MIN_DENS);
  let vx: f64 = u5[1] / rho;
  let vy: f64 = u5[2] / rho;
  let rE: f64 = u5[4];
  let p: f64 = fmax((gamma - 1.0) * (rE - 0.5 * rho * (vx * vx + vy * vy)), DG_MIN_PRES);
  let qn: f64 = vx * nx + vy * ny;
  out5[0] = rho * qn;
  out5[1] = rho * vx * qn + p * nx;
  out5[2] = rho * vy * qn + p * ny;
  out5[3] = 0.0;
  out5[4] = (rE + p) * qn;
}

@no_gc
function dgEvalRhs(dg: ptr<CompressibleDgSolver>, uIn: ptr<f64>): void {
  let td: i32 = dg.totalDofs;
  let nx: i32 = dg.nx; let ny: i32 = dg.ny;
  let n1: i32 = dg.n1; let nyN: i32 = dg.nyNodes;
  let npe: i32 = dg.nodesPerElem;
  let invJx: f64 = 2.0 / dg.dx;
  let invJy: f64 = (2.0 / dg.dy) if dg.is2D else 0.0;
  let useHllc: bool = false;
  switch (dg.fluxKind) {
    Hllc => { useHllc = true; },
    _ => { useHllc = false; }
  }
  let perX: bool = true;
  switch (dg.bcX) {
    Extrapolation => { perX = false; },
    _ => { perX = true; }
  }
  let perY: bool = true;
  switch (dg.bcY) {
    Extrapolation => { perY = false; },
    _ => { perY = true; }
  }

  for (let i: i32 = 0; i < 5 * td; i += 1) dg.rhs[i] = 0.0;

  for (let ey: i32 = 0; ey < ny; ey += 1) {
    for (let ex: i32 = 0; ex < nx; ex += 1) {
      let eBase: i32 = (ey * nx + ex) * npe;

      // 1. X-direction volume & surface flux terms
      for (let iy: i32 = 0; iy < nyN; iy += 1) {
        for (let ix: i32 = 0; ix < n1; ix += 1) {
          let dof: i32 = eBase + iy * n1 + ix;
          for (let v: i32 = 0; v < 5; v += 1) dg.tmpL[v] = uIn[v * td + dof];
          dgEvalEulerFlux(dg.tmpL, 1.0, 0.0, dg.gamma, dg.tmpF);
          for (let v: i32 = 0; v < 5; v += 1) dg.fluxBuf[v * n1 + ix] = dg.tmpF[v];
        }
        for (let ix: i32 = 0; ix < n1; ix += 1) {
          let dof: i32 = eBase + iy * n1 + ix;
          for (let v: i32 = 0; v < 5; v += 1) {
            let df: f64 = 0.0;
            for (let k: i32 = 0; k < n1; k += 1) df += dg.diffMatrix[ix * n1 + k] * dg.fluxBuf[v * n1 + k];
            dg.rhs[v * td + dof] -= invJx * df;
          }
        }

        // Left face (ix = 0, outward normal -1)
        let dL: i32 = eBase + iy * n1;
        let exNbrL: i32 = (ex - 1) if ex > 0 else ((nx - 1) if perX else 0);
        let dNbrL: i32 = dL if (ex == 0 && !perX) else ((ey * nx + exNbrL) * npe + iy * n1 + (n1 - 1));
        for (let v: i32 = 0; v < 5; v += 1) {
          dg.tmpL[v] = uIn[v * td + dL];
          dg.tmpR[v] = uIn[v * td + dNbrL];
        }
        if (useHllc) eulerHllcFlux3D(dg.tmpL, dg.tmpR, -1.0, 0.0, 0.0, dg.gamma, dg.tmpF);
        else eulerRusanovFlux3D(dg.tmpL, dg.tmpR, -1.0, 0.0, 0.0, dg.gamma, dg.tmpF);
        let w0Inv: f64 = invJx / dg.gllWeights[0];
        for (let v: i32 = 0; v < 5; v += 1) {
          dg.rhs[v * td + dL] -= w0Inv * (dg.tmpF[v] + dg.fluxBuf[v * n1 + 0]);
        }

        // Right face (ix = n1 - 1, outward normal +1)
        let dR: i32 = eBase + iy * n1 + (n1 - 1);
        let exNbrR: i32 = (ex + 1) if ex + 1 < nx else (0 if perX else (nx - 1));
        let dNbrR: i32 = dR if (ex == nx - 1 && !perX) else ((ey * nx + exNbrR) * npe + iy * n1);
        for (let v: i32 = 0; v < 5; v += 1) {
          dg.tmpL[v] = uIn[v * td + dR];
          dg.tmpR[v] = uIn[v * td + dNbrR];
        }
        if (useHllc) eulerHllcFlux3D(dg.tmpL, dg.tmpR, 1.0, 0.0, 0.0, dg.gamma, dg.tmpF);
        else eulerRusanovFlux3D(dg.tmpL, dg.tmpR, 1.0, 0.0, 0.0, dg.gamma, dg.tmpF);
        let wnInv: f64 = invJx / dg.gllWeights[n1 - 1];
        for (let v: i32 = 0; v < 5; v += 1) {
          dg.rhs[v * td + dR] -= wnInv * (dg.tmpF[v] - dg.fluxBuf[v * n1 + (n1 - 1)]);
        }
      }

      // 2. Y-direction volume & surface flux terms (2D mode)
      if (dg.is2D) {
        for (let ix: i32 = 0; ix < n1; ix += 1) {
          for (let iy: i32 = 0; iy < nyN; iy += 1) {
            let dof: i32 = eBase + iy * n1 + ix;
            for (let v: i32 = 0; v < 5; v += 1) dg.tmpL[v] = uIn[v * td + dof];
            dgEvalEulerFlux(dg.tmpL, 0.0, 1.0, dg.gamma, dg.tmpF);
            for (let v: i32 = 0; v < 5; v += 1) dg.fluxBuf[v * n1 + iy] = dg.tmpF[v];
          }
          for (let iy: i32 = 0; iy < nyN; iy += 1) {
            let dof: i32 = eBase + iy * n1 + ix;
            for (let v: i32 = 0; v < 5; v += 1) {
              let df: f64 = 0.0;
              for (let k: i32 = 0; k < nyN; k += 1) df += dg.diffMatrix[iy * n1 + k] * dg.fluxBuf[v * n1 + k];
              dg.rhs[v * td + dof] -= invJy * df;
            }
          }

          let dB: i32 = eBase + ix;
          let eyNbrB: i32 = (ey - 1) if ey > 0 else ((ny - 1) if perY else 0);
          let dNbrB: i32 = dB if (ey == 0 && !perY) else ((eyNbrB * nx + ex) * npe + (nyN - 1) * n1 + ix);
          for (let v: i32 = 0; v < 5; v += 1) { dg.tmpL[v] = uIn[v * td + dB]; dg.tmpR[v] = uIn[v * td + dNbrB]; }
          if (useHllc) eulerHllcFlux3D(dg.tmpL, dg.tmpR, 0.0, -1.0, 0.0, dg.gamma, dg.tmpF);
          else eulerRusanovFlux3D(dg.tmpL, dg.tmpR, 0.0, -1.0, 0.0, dg.gamma, dg.tmpF);
          let w0y: f64 = invJy / dg.gllWeights[0];
          for (let v: i32 = 0; v < 5; v += 1) dg.rhs[v * td + dB] -= w0y * (dg.tmpF[v] + dg.fluxBuf[v * n1 + 0]);

          let dT: i32 = eBase + (nyN - 1) * n1 + ix;
          let eyNbrT: i32 = (ey + 1) if ey + 1 < ny else (0 if perY else (ny - 1));
          let dNbrT: i32 = dT if (ey == ny - 1 && !perY) else ((eyNbrT * nx + ex) * npe + ix);
          for (let v: i32 = 0; v < 5; v += 1) { dg.tmpL[v] = uIn[v * td + dT]; dg.tmpR[v] = uIn[v * td + dNbrT]; }
          if (useHllc) eulerHllcFlux3D(dg.tmpL, dg.tmpR, 0.0, 1.0, 0.0, dg.gamma, dg.tmpF);
          else eulerRusanovFlux3D(dg.tmpL, dg.tmpR, 0.0, 1.0, 0.0, dg.gamma, dg.tmpF);
          let wny: f64 = invJy / dg.gllWeights[nyN - 1];
          for (let v: i32 = 0; v < 5; v += 1) dg.rhs[v * td + dT] -= wny * (dg.tmpF[v] - dg.fluxBuf[v * n1 + (nyN - 1)]);
        }
      }
    }
  }
}

@no_gc
function dgApplyPositivityLimiter(dg: ptr<CompressibleDgSolver>, uBuf: ptr<f64>): void {
  let td: i32 = dg.totalDofs;
  let nx: i32 = dg.nx; let ny: i32 = dg.ny;
  let n1: i32 = dg.n1; let nyN: i32 = dg.nyNodes;
  let npe: i32 = dg.nodesPerElem;
  let gm1: f64 = dg.gamma - 1.0;
  let wTot: f64 = 4.0 if dg.is2D else 2.0;

  for (let ey: i32 = 0; ey < ny; ey += 1) {
    for (let ex: i32 = 0; ex < nx; ex += 1) {
      let eBase: i32 = (ey * nx + ex) * npe;
      let avg0: f64 = 0.0; let avg1: f64 = 0.0; let avg2: f64 = 0.0; let avg4: f64 = 0.0;
      let minRho: f64 = DBL_INF;
      for (let iy: i32 = 0; iy < nyN; iy += 1) {
        let wy: f64 = dg.gllWeights[iy] if dg.is2D else 1.0;
        for (let ix: i32 = 0; ix < n1; ix += 1) {
          let w: f64 = dg.gllWeights[ix] * wy;
          let dof: i32 = eBase + iy * n1 + ix;
          let r: f64 = uBuf[0 * td + dof];
          avg0 += w * r;
          avg1 += w * uBuf[1 * td + dof];
          avg2 += w * uBuf[2 * td + dof];
          avg4 += w * uBuf[4 * td + dof];
          if (r < minRho) minRho = r;
        }
      }
      avg0 /= wTot; avg1 /= wTot; avg2 /= wTot; avg4 /= wTot;
      if (avg0 < DG_MIN_DENS) avg0 = DG_MIN_DENS;

      let theta1: f64 = 1.0;
      if (minRho < DG_MIN_DENS && avg0 > minRho) {
        let cand: f64 = (avg0 - DG_MIN_DENS) / (avg0 - minRho);
        if (cand < theta1) theta1 = cand if cand > 0.0 else 0.0;
      }
      if (theta1 < 1.0) {
        for (let loc: i32 = 0; loc < npe; loc += 1) {
          let dof: i32 = eBase + loc;
          uBuf[0 * td + dof] = theta1 * (uBuf[0 * td + dof] - avg0) + avg0;
        }
      }

      // Pressure positivity scaling
      let theta2: f64 = 1.0;
      for (let loc: i32 = 0; loc < npe; loc += 1) {
        let dof: i32 = eBase + loc;
        let r: f64 = uBuf[0 * td + dof];
        let u: f64 = uBuf[1 * td + dof];
        let v: f64 = uBuf[2 * td + dof];
        let e: f64 = uBuf[4 * td + dof];
        let p: f64 = gm1 * (e - 0.5 * (u * u + v * v) / fmax(r, DG_MIN_DENS));
        if (p < DG_MIN_PRES) {
          let pAvg: f64 = gm1 * (avg4 - 0.5 * (avg1 * avg1 + avg2 * avg2) / avg0);
          if (pAvg > p) {
            let tCand: f64 = (pAvg - DG_MIN_PRES) / (pAvg - p);
            if (tCand < theta2) theta2 = tCand if tCand > 0.0 else 0.0;
          }
        }
      }
      if (theta2 < 1.0) {
        for (let loc: i32 = 0; loc < npe; loc += 1) {
          let dof: i32 = eBase + loc;
          uBuf[0 * td + dof] = theta2 * (uBuf[0 * td + dof] - avg0) + avg0;
          uBuf[1 * td + dof] = theta2 * (uBuf[1 * td + dof] - avg1) + avg1;
          uBuf[2 * td + dof] = theta2 * (uBuf[2 * td + dof] - avg2) + avg2;
          uBuf[4 * td + dof] = theta2 * (uBuf[4 * td + dof] - avg4) + avg4;
        }
      }
    }
  }
}

@no_gc
export function dgSspRk3StepKernel(dg: ptr<CompressibleDgSolver>, dt: f64): void {
  let len: i32 = 5 * dg.totalDofs;
  for (let i: i32 = 0; i < len; i += 1) dg.u0[i] = dg.state[i];

  // Stage 1: u1 = u0 + dt * L(u0)
  dgEvalRhs(dg, dg.u0);
  for (let i: i32 = 0; i < len; i += 1) dg.u1[i] = dg.u0[i] + dt * dg.rhs[i];
  dgApplyPositivityLimiter(dg, dg.u1);

  // Stage 2: u2 = 0.75 * u0 + 0.25 * (u1 + dt * L(u1))
  dgEvalRhs(dg, dg.u1);
  for (let i: i32 = 0; i < len; i += 1) dg.state[i] = 0.75 * dg.u0[i] + 0.25 * (dg.u1[i] + dt * dg.rhs[i]);
  dgApplyPositivityLimiter(dg, dg.state);

  // Stage 3: u^{n+1} = (1/3) * u0 + (2/3) * (u2 + dt * L(u2))
  dgEvalRhs(dg, dg.state);
  for (let i: i32 = 0; i < len; i += 1) dg.state[i] = (1.0 / 3.0) * dg.u0[i] + (2.0 / 3.0) * (dg.state[i] + dt * dg.rhs[i]);
  dgApplyPositivityLimiter(dg, dg.state);
}

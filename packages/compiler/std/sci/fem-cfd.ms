// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Structural FEA, Topology Optimization, SA-AMG Preconditioning, & Compressible CFD:
// - SoA Tet4 3D Linear Elasticity Stiffness Assembly & Von Mises Stress (tet4-stiffness.ts)
// - SIMP Structural Topology Optimization with OC Filter (topology-opt.ts)
// - Smoothed-Aggregation Algebraic Multigrid (SA-AMG) + PCG (amg-preconditioner.ts)
// - 1D/2D Compressible Euler FVM with Rusanov & HLLC Riemann Fluxes & Minmod MUSCL (compressible-fvm.ts)

import { ScratchPool } from "../alloc/scratch-pool";
import { choleskyFactorF64, choleskySolveF64, dotF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import { ceilF64, cosF64, fabs, fmax, fmin, powF64, sinF64, sqrtF64 } from "../math/elementary";

export newtype NodeId = i32;
export newtype ElemId = i32;
export newtype CellId = i32;

export enum FluxKind {
  Rusanov = 0,
  Hllc = 1
}

export enum SmootherKind {
  Jacobi = 0,
  Chebyshev = 1
}

// ============================================================================
// 1. SoA Tet4 3D Linear Elasticity Stiffness Assembly & Stress
// ============================================================================

@no_gc
export fn tet4ConstitutiveMatrix(eMod: f64, nu: f64, outD36: ptr<f64>): void {
  let lam: f64 = (eMod * nu) / ((1.0 + nu) * (1.0 - 2.0 * nu));
  let mu: f64 = eMod / (2.0 * (1.0 + nu));
  for (let i: i32 = 0; i < 36; i += 1) outD36[i] = 0.0;
  outD36[0] = lam + 2.0 * mu; outD36[1] = lam;            outD36[2] = lam;
  outD36[6] = lam;            outD36[7] = lam + 2.0 * mu; outD36[8] = lam;
  outD36[12] = lam;           outD36[13] = lam;           outD36[14] = lam + 2.0 * mu;
  outD36[21] = mu;
  outD36[28] = mu;
  outD36[35] = mu;
}

@no_gc
export fn tet4ElementStiffness(
  coords12: ptr<f64>,
  d36: ptr<f64>,
  keOut144: ptr<f64>,
  bOut72: ptr<f64>,
  dbScratch72: ptr<f64>
): f64 {
  let x0: f64 = coords12[0]; let y0: f64 = coords12[1]; let z0: f64 = coords12[2];
  let x21: f64 = coords12[3] - x0; let y21: f64 = coords12[4] - y0; let z21: f64 = coords12[5] - z0;
  let x31: f64 = coords12[6] - x0; let y31: f64 = coords12[7] - y0; let z31: f64 = coords12[8] - z0;
  let x41: f64 = coords12[9] - x0; let y41: f64 = coords12[10] - y0; let z41: f64 = coords12[11] - z0;

  let detJ: f64 = x21 * (y31 * z41 - y41 * z31) - y21 * (x31 * z41 - x41 * z31) + z21 * (x31 * y41 - x41 * y31);
  if (detJ <= 1.0e-18) return -1.0;

  let vol: f64 = detJ / 6.0;
  let inv6V: f64 = 1.0 / detJ;

  let b1: f64 = inv6V * (y31 * z41 - y41 * z31);
  let c1: f64 = inv6V * (z31 * x41 - z41 * x31);
  let d1: f64 = inv6V * (x31 * y41 - x41 * y31);

  let b2: f64 = inv6V * (y41 * z21 - y21 * z41);
  let c2: f64 = inv6V * (z41 * x21 - z21 * x41);
  let d2: f64 = inv6V * (x41 * y21 - x21 * y41);

  let b3: f64 = inv6V * (y21 * z31 - y31 * z21);
  let c3: f64 = inv6V * (z21 * x31 - z31 * x21);
  let d3: f64 = inv6V * (x21 * y31 - x31 * y21);

  let b0: f64 = -(b1 + b2 + b3);
  let c0: f64 = -(c1 + c2 + c3);
  let d0: f64 = -(d1 + d2 + d3);

  for (let i: i32 = 0; i < 72; i += 1) bOut72[i] = 0.0;
  for (let i: i32 = 0; i < 4; i += 1) {
    let bi: f64 = i == 0 ? b0 : (i == 1 ? b1 : (i == 2 ? b2 : b3));
    let ci: f64 = i == 0 ? c0 : (i == 1 ? c1 : (i == 2 ? c2 : c3));
    let di: f64 = i == 0 ? d0 : (i == 1 ? d1 : (i == 2 ? d2 : d3));
    let col: i32 = i * 3;
    bOut72[0 * 12 + col + 0] = bi;
    bOut72[1 * 12 + col + 1] = ci;
    bOut72[2 * 12 + col + 2] = di;
    bOut72[3 * 12 + col + 0] = ci;
    bOut72[3 * 12 + col + 1] = bi;
    bOut72[4 * 12 + col + 1] = di;
    bOut72[4 * 12 + col + 2] = ci;
    bOut72[5 * 12 + col + 0] = di;
    bOut72[5 * 12 + col + 2] = bi;
  }

  for (let r: i32 = 0; r < 6; r += 1) {
    for (let c: i32 = 0; c < 12; c += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < 6; k += 1) s += d36[r * 6 + k] * bOut72[k * 12 + c];
      dbScratch72[r * 12 + c] = s;
    }
  }
  for (let r: i32 = 0; r < 12; r += 1) {
    for (let c: i32 = 0; c < 12; c += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < 6; k += 1) s += bOut72[k * 12 + r] * dbScratch72[k * 12 + c];
      keOut144[r * 12 + c] = vol * s;
    }
  }
  return vol;
}

@no_gc
export fn tet4ElementStress(
  b72: ptr<f64>,
  d36: ptr<f64>,
  ue12: ptr<f64>,
  epsScratch6: ptr<f64>,
  stressOut6: ptr<f64>
): f64 {
  for (let r: i32 = 0; r < 6; r += 1) {
    let s: f64 = 0.0;
    for (let c: i32 = 0; c < 12; c += 1) s += b72[r * 12 + c] * ue12[c];
    epsScratch6[r] = s;
  }
  for (let r: i32 = 0; r < 6; r += 1) {
    let s: f64 = 0.0;
    for (let c: i32 = 0; c < 6; c += 1) s += d36[r * 6 + c] * epsScratch6[c];
    stressOut6[r] = s;
  }
  let sxx: f64 = stressOut6[0];
  let syy: f64 = stressOut6[1];
  let szz: f64 = stressOut6[2];
  let sxy: f64 = stressOut6[3];
  let syz: f64 = stressOut6[4];
  let szx: f64 = stressOut6[5];
  let d1: f64 = sxx - syy;
  let d2: f64 = syy - szz;
  let d3: f64 = szz - sxx;
  let vm2: f64 = 0.5 * (d1 * d1 + d2 * d2 + d3 * d3 + 6.0 * (sxy * sxy + syz * syz + szx * szx));
  return sqrtF64(vm2 > 0.0 ? vm2 : 0.0);
}

export struct Tet4MeshSoA {
  numNodes: i32;
  numElems: i32;
  x: ptr<f64>;
  y: ptr<f64>;
  z: ptr<f64>;
  n0: ptr<i32>;
  n1: ptr<i32>;
  n2: ptr<i32>;
  n3: ptr<i32>;

  fn create(pool: ptr<ScratchPool>, numNodes: i32, numElems: i32): ptr<Tet4MeshSoA> {
    let m: ptr<Tet4MeshSoA> = pool.allocBytes(sizeof(Tet4MeshSoA) as i32) as ptr<Tet4MeshSoA>;
    m.numNodes = numNodes;
    m.numElems = numElems;
    m.x = pool.allocF64(numNodes);
    m.y = pool.allocF64(numNodes);
    m.z = pool.allocF64(numNodes);
    m.n0 = pool.allocI32(numElems);
    m.n1 = pool.allocI32(numElems);
    m.n2 = pool.allocI32(numElems);
    m.n3 = pool.allocI32(numElems);
    return m;
  }

  fn assembleDenseK(self: ptr<Tet4MeshSoA>, pool: ptr<ScratchPool>, d36: ptr<f64>, kGlobal: ptr<f64>): bool {
    let ok: bool = false;
    with (pool.scope()) {
      let coords: ptr<f64> = pool.allocF64(12);
      let ke: ptr<f64> = pool.allocF64(144);
      let bMat: ptr<f64> = pool.allocF64(72);
      let dbMat: ptr<f64> = pool.allocF64(72);
      let dofs: ptr<i32> = pool.allocI32(12);
      ok = tet4AssembleDenseKernel(self, d36, kGlobal, coords, ke, bMat, dbMat, dofs);
    }
    return ok;
  }
}

@no_gc
export fn tet4AssembleDenseKernel(
  m: ptr<Tet4MeshSoA>,
  d36: ptr<f64>,
  kGlobal: ptr<f64>,
  coords: ptr<f64>,
  ke: ptr<f64>,
  bMat: ptr<f64>,
  dbMat: ptr<f64>,
  dofs: ptr<i32>
): bool {
  let ndof: i32 = m.numNodes * 3;
  for (let i: i32 = 0; i < ndof * ndof; i += 1) kGlobal[i] = 0.0;
  for (let e: i32 = 0; e < m.numElems; e += 1) {
    let i0: i32 = m.n0[e]; let i1: i32 = m.n1[e]; let i2: i32 = m.n2[e]; let i3: i32 = m.n3[e];
    coords[0] = m.x[i0]; coords[1] = m.y[i0]; coords[2] = m.z[i0];
    coords[3] = m.x[i1]; coords[4] = m.y[i1]; coords[5] = m.z[i1];
    coords[6] = m.x[i2]; coords[7] = m.y[i2]; coords[8] = m.z[i2];
    coords[9] = m.x[i3]; coords[10] = m.y[i3]; coords[11] = m.z[i3];
    let vol: f64 = tet4ElementStiffness(coords, d36, ke, bMat, dbMat);
    if (vol <= 0.0) return false;
    dofs[0] = i0 * 3; dofs[1] = i0 * 3 + 1; dofs[2] = i0 * 3 + 2;
    dofs[3] = i1 * 3; dofs[4] = i1 * 3 + 1; dofs[5] = i1 * 3 + 2;
    dofs[6] = i2 * 3; dofs[7] = i2 * 3 + 1; dofs[8] = i2 * 3 + 2;
    dofs[9] = i3 * 3; dofs[10] = i3 * 3 + 1; dofs[11] = i3 * 3 + 2;
    for (let r: i32 = 0; r < 12; r += 1) {
      let gr: i32 = dofs[r];
      for (let c: i32 = 0; c < 12; c += 1) {
        kGlobal[gr * ndof + dofs[c]] += ke[r * 12 + c];
      }
    }
  }
  return true;
}

// ============================================================================
// 2. SIMP Structural Topology Optimization (Q4 Cantilever)
// ============================================================================

@no_gc
export fn q4ElementStiffness(nu: f64, outKe64: ptr<f64>): void {
  let k0: f64 = 0.5 - nu / 6.0;
  let k1: f64 = 0.125 + nu / 8.0;
  let k2: f64 = -0.25 - nu / 12.0;
  let k3: f64 = -0.125 + (3.0 * nu) / 8.0;
  let k4: f64 = -0.25 + nu / 12.0;
  let k5: f64 = -0.125 - nu / 8.0;
  let k6: f64 = nu / 6.0;
  let k7: f64 = 0.125 - (3.0 * nu) / 8.0;
  let kArr: ptr<f64> = [k0, k1, k2, k3, k4, k5, k6, k7] as ptr<f64>;
  let idx: ptr<i32> = [
    0, 1, 2, 3, 4, 5, 6, 7,
    1, 0, 7, 6, 5, 4, 3, 2,
    2, 7, 0, 5, 6, 3, 4, 1,
    3, 6, 5, 0, 7, 2, 1, 4,
    4, 5, 6, 7, 0, 1, 2, 3,
    5, 4, 3, 2, 1, 0, 7, 6,
    6, 3, 4, 1, 2, 7, 0, 5,
    7, 2, 1, 4, 3, 6, 5, 0
  ] as ptr<i32>;
  let scale: f64 = 1.0 / (1.0 - nu * nu);
  for (let i: i32 = 0; i < 64; i += 1) outKe64[i] = scale * kArr[idx[i]];
}

export struct SimpOptimizer {
  nelx: i32;
  nely: i32;
  numElems: i32;
  ndof: i32;
  nfree: i32;
  volFrac: f64;
  penal: f64;
  rmin: f64;
  e0: f64;
  eMin: f64;
  compliance: f64;
  densities: ptr<f64>; // numElems
  xNew: ptr<f64>;      // numElems
  dc: ptr<f64>;        // numElems
  dcn: ptr<f64>;       // numElems
  ke64: ptr<f64>;      // 64
  uGlobal: ptr<f64>;   // ndof
  fFree: ptr<f64>;     // nfree
  uFree: ptr<f64>;     // nfree
  dofToFree: ptr<i32>; // ndof
  freeMap: ptr<i32>;   // ndof

  fn create(pool: ptr<ScratchPool>, nelx: i32, nely: i32, volFrac: f64, penal: f64, rmin: f64, nu: f64): ptr<SimpOptimizer> {
    let opt: ptr<SimpOptimizer> = pool.allocBytes(sizeof(SimpOptimizer) as i32) as ptr<SimpOptimizer>;
    opt.nelx = nelx;
    opt.nely = nely;
    opt.numElems = nelx * nely;
    opt.ndof = 2 * (nelx + 1) * (nely + 1);
    opt.volFrac = volFrac;
    opt.penal = penal;
    opt.rmin = rmin;
    opt.e0 = 1.0;
    opt.eMin = 1.0e-6;
    opt.compliance = 0.0;
    opt.densities = pool.allocF64(opt.numElems);
    opt.xNew = pool.allocF64(opt.numElems);
    opt.dc = pool.allocF64(opt.numElems);
    opt.dcn = pool.allocF64(opt.numElems);
    opt.ke64 = pool.allocF64(64);
    opt.uGlobal = pool.allocF64(opt.ndof);
    opt.dofToFree = pool.allocI32(opt.ndof);
    opt.freeMap = pool.allocI32(opt.ndof);
    q4ElementStiffness(nu, opt.ke64);
    for (let e: i32 = 0; e < opt.numElems; e += 1) opt.densities[e] = volFrac;

    let nf: i32 = 0;
    for (let d: i32 = 0; d < opt.ndof; d += 1) {
      let isLeftClamp: bool = d < 2 * (nely + 1);
      if (isLeftClamp) {
        opt.dofToFree[d] = -1;
      } else {
        opt.dofToFree[d] = nf;
        opt.freeMap[nf] = d;
        nf += 1;
      }
    }
    opt.nfree = nf;
    opt.fFree = pool.allocF64(nf > 0 ? nf : 1);
    opt.uFree = pool.allocF64(nf > 0 ? nf : 1);
    for (let i: i32 = 0; i < nf; i += 1) {
      opt.fFree[i] = 0.0;
      opt.uFree[i] = 0.0;
    }
    for (let d: i32 = 0; d < opt.ndof; d += 1) opt.uGlobal[d] = 0.0;
    let loadNode: i32 = nelx * (nely + 1) + nely;
    let loadDof: i32 = 2 * loadNode + 1;
    if (opt.dofToFree[loadDof] >= 0) opt.fFree[opt.dofToFree[loadDof]] = -1.0;
    return opt;
  }

  fn step(self: ptr<SimpOptimizer>, pool: ptr<ScratchPool>): f64 {
    let comp: f64 = 0.0;
    with (pool.scope()) {
      let nf: i32 = self.nfree;
      let kFree: ptr<f64> = pool.allocF64(nf * nf);
      let piv: ptr<i32> = pool.allocI32(nf);
      let dofs: ptr<i32> = pool.allocI32(8);
      comp = simpStepKernel(self, kFree, piv, dofs);
    }
    return comp;
  }
}

@no_gc
export fn simpStepKernel(opt: ptr<SimpOptimizer>, kFree: ptr<f64>, piv: ptr<i32>, dofs: ptr<i32>): f64 {
  let nelx: i32 = opt.nelx;
  let nely: i32 = opt.nely;
  let nf: i32 = opt.nfree;
  for (let i: i32 = 0; i < nf * nf; i += 1) kFree[i] = 0.0;

  for (let ex: i32 = 0; ex < nelx; ex += 1) {
    for (let ey: i32 = 0; ey < nely; ey += 1) {
      let xe: f64 = opt.densities[ex * nely + ey];
      let ee: f64 = opt.eMin + powF64(xe, opt.penal) * (opt.e0 - opt.eMin);
      let n1: i32 = ex * (nely + 1) + ey;
      let n2: i32 = (ex + 1) * (nely + 1) + ey;
      dofs[0] = 2 * n1; dofs[1] = 2 * n1 + 1; dofs[2] = 2 * n2; dofs[3] = 2 * n2 + 1;
      dofs[4] = 2 * n2 + 2; dofs[5] = 2 * n2 + 3; dofs[6] = 2 * n1 + 2; dofs[7] = 2 * n1 + 3;
      for (let i: i32 = 0; i < 8; i += 1) {
        let fi: i32 = opt.dofToFree[dofs[i]];
        if (fi < 0) continue;
        for (let j: i32 = 0; j < 8; j += 1) {
          let fj: i32 = opt.dofToFree[dofs[j]];
          if (fj < 0) continue;
          kFree[fi * nf + fj] += ee * opt.ke64[i * 8 + j];
        }
      }
    }
  }
  if (!luFactorF64(nf, kFree, piv)) return opt.compliance;
  luSolveF64(nf, kFree, piv, opt.fFree, opt.uFree);
  for (let d: i32 = 0; d < opt.ndof; d += 1) opt.uGlobal[d] = 0.0;
  for (let i: i32 = 0; i < nf; i += 1) opt.uGlobal[opt.freeMap[i]] = opt.uFree[i];

  let comp: f64 = 0.0;
  for (let ex: i32 = 0; ex < nelx; ex += 1) {
    for (let ey: i32 = 0; ey < nely; ey += 1) {
      let n1: i32 = ex * (nely + 1) + ey;
      let n2: i32 = (ex + 1) * (nely + 1) + ey;
      dofs[0] = 2 * n1; dofs[1] = 2 * n1 + 1; dofs[2] = 2 * n2; dofs[3] = 2 * n2 + 1;
      dofs[4] = 2 * n2 + 2; dofs[5] = 2 * n2 + 3; dofs[6] = 2 * n1 + 2; dofs[7] = 2 * n1 + 3;
      let ce: f64 = 0.0;
      for (let i: i32 = 0; i < 8; i += 1) {
        let ui: f64 = opt.uGlobal[dofs[i]];
        for (let j: i32 = 0; j < 8; j += 1) ce += ui * opt.ke64[i * 8 + j] * opt.uGlobal[dofs[j]];
      }
      let eIdx: i32 = ex * nely + ey;
      let xe: f64 = opt.densities[eIdx];
      comp += (opt.eMin + powF64(xe, opt.penal) * (opt.e0 - opt.eMin)) * ce;
      opt.dc[eIdx] = -opt.penal * powF64(xe, opt.penal - 1.0) * (opt.e0 - opt.eMin) * ce;
    }
  }
  opt.compliance = comp;

  let rCeil: i32 = ceilF64(opt.rmin) as i32;
  for (let ex: i32 = 0; ex < nelx; ex += 1) {
    for (let ey: i32 = 0; ey < nely; ey += 1) {
      let sumW: f64 = 0.0;
      let sumVal: f64 = 0.0;
      let iMin: i32 = ex - rCeil > 0 ? ex - rCeil : 0;
      let iMax: i32 = ex + rCeil < nelx - 1 ? ex + rCeil : nelx - 1;
      let jMin: i32 = ey - rCeil > 0 ? ey - rCeil : 0;
      let jMax: i32 = ey + rCeil < nely - 1 ? ey + rCeil : nely - 1;
      for (let ix: i32 = iMin; ix <= iMax; ix += 1) {
        for (let iy: i32 = jMin; iy <= jMax; iy += 1) {
          let dx: f64 = (ex - ix) as f64;
          let dy: f64 = (ey - iy) as f64;
          let fac: f64 = opt.rmin - sqrtF64(dx * dx + dy * dy);
          if (fac > 0.0) {
            let nIdx: i32 = ix * nely + iy;
            sumW += fac;
            sumVal += fac * opt.densities[nIdx] * opt.dc[nIdx];
          }
        }
      }
      let eIdx: i32 = ex * nely + ey;
      let denom: f64 = opt.densities[eIdx] * sumW;
      opt.dcn[eIdx] = sumVal / (denom > 1.0e-12 ? denom : 1.0e-12);
    }
  }

  let l1: f64 = 0.0;
  let l2: f64 = 1.0e6;
  let move: f64 = 0.2;
  while ((l2 - l1) / (l1 + l2 + 1.0e-12) > 1.0e-4) {
    let lmid: f64 = 0.5 * (l1 + l2);
    let volSum: f64 = 0.0;
    for (let e: i32 = 0; e < opt.numElems; e += 1) {
      let xe: f64 = opt.densities[e];
      let arg: f64 = -opt.dcn[e] / (lmid > 1.0e-15 ? lmid : 1.0e-15);
      let be: f64 = sqrtF64(arg > 0.0 ? arg : 0.0);
      let cand: f64 = xe * be;
      if (cand > xe + move) cand = xe + move;
      if (cand > 1.0) cand = 1.0;
      if (cand < xe - move) cand = xe - move;
      if (cand < 0.001) cand = 0.001;
      opt.xNew[e] = cand;
      volSum += cand;
    }
    if (volSum - opt.volFrac * (opt.numElems as f64) > 0.0) l1 = lmid;
    else l2 = lmid;
  }
  for (let e: i32 = 0; e < opt.numElems; e += 1) opt.densities[e] = opt.xNew[e];
  return comp;
}

// ============================================================================
// 3. Smoothed-Aggregation AMG Preconditioner + PCG (SoA CSR)
// ============================================================================

export struct CsrMat {
  rows: i32;
  cols: i32;
  nnz: i32;
  rowOffsets: ptr<i32>;
  colIndices: ptr<i32>;
  values: ptr<f64>;

  fn create(pool: ptr<ScratchPool>, rows: i32, cols: i32, nnz: i32): ptr<CsrMat> {
    let m: ptr<CsrMat> = pool.allocBytes(sizeof(CsrMat) as i32) as ptr<CsrMat>;
    m.rows = rows;
    m.cols = cols;
    m.nnz = nnz;
    m.rowOffsets = pool.allocI32(rows + 1);
    m.colIndices = pool.allocI32(nnz > 0 ? nnz : 1);
    m.values = pool.allocF64(nnz > 0 ? nnz : 1);
    return m;
  }

  fn fromDense(pool: ptr<ScratchPool>, rows: i32, cols: i32, dense: ptr<f64>, eps: f64): ptr<CsrMat> {
    let nnz: i32 = 0;
    for (let i: i32 = 0; i < rows * cols; i += 1) {
      if (fabs(dense[i]) > eps) nnz += 1;
    }
    let m: ptr<CsrMat> = CsrMat.create(pool, rows, cols, nnz);
    let k: i32 = 0;
    for (let r: i32 = 0; r < rows; r += 1) {
      m.rowOffsets[r] = k;
      for (let c: i32 = 0; c < cols; c += 1) {
        let v: f64 = dense[r * cols + c];
        if (fabs(v) > eps) {
          m.colIndices[k] = c;
          m.values[k] = v;
          k += 1;
        }
      }
    }
    m.rowOffsets[rows] = k;
    return m;
  }

  fn spmv(self: ptr<CsrMat>, x: ptr<f64>, y: ptr<f64>): void {
    csrSpmvKernel(self, x, y);
  }
}

@no_gc
export fn csrSpmvKernel(m: ptr<CsrMat>, x: ptr<f64>, y: ptr<f64>): void {
  for (let i: i32 = 0; i < m.rows; i += 1) {
    let s: f64 = 0.0;
    let st: i32 = m.rowOffsets[i];
    let en: i32 = m.rowOffsets[i + 1];
    for (let k: i32 = st; k < en; k += 1) s += m.values[k] * x[m.colIndices[k]];
    y[i] = s;
  }
}

@no_gc
export fn csrExtractInvDiag(m: ptr<CsrMat>, invDiagOut: ptr<f64>): void {
  for (let i: i32 = 0; i < m.rows; i += 1) {
    let d: f64 = 0.0;
    let st: i32 = m.rowOffsets[i];
    let en: i32 = m.rowOffsets[i + 1];
    for (let k: i32 = st; k < en; k += 1) {
      if (m.colIndices[k] == i) { d = m.values[k]; break; }
    }
    invDiagOut[i] = fabs(d) > 1.0e-30 ? (1.0 / d) : 1.0;
  }
}

@no_gc
export fn csrJacobiSmooth(
  aMat: ptr<CsrMat>,
  invDiag: ptr<f64>,
  rhs: ptr<f64>,
  x: ptr<f64>,
  tmp: ptr<f64>,
  omega: f64,
  sweeps: i32
): void {
  let n: i32 = aMat.rows;
  for (let s: i32 = 0; s < sweeps; s += 1) {
    csrSpmvKernel(aMat, x, tmp);
    for (let i: i32 = 0; i < n; i += 1) {
      x[i] += omega * invDiag[i] * (rhs[i] - tmp[i]);
    }
  }
}

export fn csrTranspose(pool: ptr<ScratchPool>, m: ptr<CsrMat>): ptr<CsrMat> {
  let rows: i32 = m.rows;
  let cols: i32 = m.cols;
  let nnz: i32 = m.nnz;
  let tMat: ptr<CsrMat> = CsrMat.create(pool, cols, rows, nnz);
  with (pool.scope()) {
    let counts: ptr<i32> = pool.allocI32(cols);
    let cursor: ptr<i32> = pool.allocI32(cols);
    for (let j: i32 = 0; j < cols; j += 1) counts[j] = 0;
    for (let k: i32 = 0; k < nnz; k += 1) counts[m.colIndices[k]] += 1;
    tMat.rowOffsets[0] = 0;
    for (let j: i32 = 0; j < cols; j += 1) {
      tMat.rowOffsets[j + 1] = tMat.rowOffsets[j] + counts[j];
      cursor[j] = tMat.rowOffsets[j];
    }
    for (let i: i32 = 0; i < rows; i += 1) {
      for (let k: i32 = m.rowOffsets[i]; k < m.rowOffsets[i + 1]; k += 1) {
        let c: i32 = m.colIndices[k];
        let pos: i32 = cursor[c];
        cursor[c] = pos + 1;
        tMat.colIndices[pos] = i;
        tMat.values[pos] = m.values[k];
      }
    }
  }
  return tMat;
}

export fn csrSpgemm(pool: ptr<ScratchPool>, aMat: ptr<CsrMat>, bMat: ptr<CsrMat>, dropTol: f64): ptr<CsrMat> {
  let m: i32 = aMat.rows;
  let n: i32 = bMat.cols;
  let nnzOut: i32 = 0;
  with (pool.scope()) {
    let marker: ptr<i32> = pool.allocI32(n);
    for (let j: i32 = 0; j < n; j += 1) marker[j] = -1;
    for (let i: i32 = 0; i < m; i += 1) {
      for (let ka: i32 = aMat.rowOffsets[i]; ka < aMat.rowOffsets[i + 1]; ka += 1) {
        let k: i32 = aMat.colIndices[ka];
        for (let kb: i32 = bMat.rowOffsets[k]; kb < bMat.rowOffsets[k + 1]; kb += 1) {
          let j: i32 = bMat.colIndices[kb];
          if (marker[j] != i) { marker[j] = i; nnzOut += 1; }
        }
      }
    }
  }
  let cMat: ptr<CsrMat> = CsrMat.create(pool, m, n, nnzOut);
  with (pool.scope()) {
    let marker: ptr<i32> = pool.allocI32(n);
    let accum: ptr<f64> = pool.allocF64(n);
    let rowCols: ptr<i32> = pool.allocI32(n);
    for (let j: i32 = 0; j < n; j += 1) marker[j] = -1;
    let outK: i32 = 0;
    cMat.rowOffsets[0] = 0;
    for (let i: i32 = 0; i < m; i += 1) {
      let rLen: i32 = 0;
      for (let ka: i32 = aMat.rowOffsets[i]; ka < aMat.rowOffsets[i + 1]; ka += 1) {
        let k: i32 = aMat.colIndices[ka];
        let aik: f64 = aMat.values[ka];
        if (aik == 0.0) continue;
        for (let kb: i32 = bMat.rowOffsets[k]; kb < bMat.rowOffsets[k + 1]; kb += 1) {
          let j: i32 = bMat.colIndices[kb];
          let prod: f64 = aik * bMat.values[kb];
          if (marker[j] != i) {
            marker[j] = i;
            accum[j] = prod;
            rowCols[rLen] = j;
            rLen += 1;
          } else {
            accum[j] += prod;
          }
        }
      }
      // Sort rowCols ascending
      for (let a: i32 = 1; a < rLen; a += 1) {
        let key: i32 = rowCols[a];
        let b: i32 = a - 1;
        while (b >= 0 && rowCols[b] > key) { rowCols[b + 1] = rowCols[b]; b -= 1; }
        rowCols[b + 1] = key;
      }
      for (let idx: i32 = 0; idx < rLen; idx += 1) {
        let j: i32 = rowCols[idx];
        let val: f64 = accum[j];
        if (fabs(val) > dropTol) {
          cMat.colIndices[outK] = j;
          cMat.values[outK] = val;
          outK += 1;
        }
      }
      cMat.rowOffsets[i + 1] = outK;
    }
    cMat.nnz = outK;
  }
  return cMat;
}

export fn amgAggregateGraph(
  pool: ptr<ScratchPool>,
  aMat: ptr<CsrMat>,
  invDiag: ptr<f64>,
  theta: f64,
  outAggId: ptr<i32>
): i32 {
  let n: i32 = aMat.rows;
  let numAggs: i32 = 0;
  with (pool.scope()) {
    let phase1: ptr<i32> = pool.allocI32(n);
    for (let i: i32 = 0; i < n; i += 1) outAggId[i] = -1;

    // Phase 1: Greedy root aggregation
    for (let i: i32 = 0; i < n; i += 1) {
      if (outAggId[i] != -1) continue;
      let di: f64 = fabs(1.0 / invDiag[i]);
      let allFree: bool = true;
      let strongCnt: i32 = 0;
      for (let k: i32 = aMat.rowOffsets[i]; k < aMat.rowOffsets[i + 1]; k += 1) {
        let j: i32 = aMat.colIndices[k];
        if (j == i) continue;
        let dj: f64 = fabs(1.0 / invDiag[j]);
        if (fabs(aMat.values[k]) >= theta * sqrtF64(di * dj)) {
          strongCnt += 1;
          if (outAggId[j] != -1) { allFree = false; break; }
        }
      }
      if (allFree && strongCnt > 0) {
        let id: i32 = numAggs;
        numAggs += 1;
        outAggId[i] = id;
        for (let k: i32 = aMat.rowOffsets[i]; k < aMat.rowOffsets[i + 1]; k += 1) {
          let j: i32 = aMat.colIndices[k];
          if (j == i) continue;
          let dj: f64 = fabs(1.0 / invDiag[j]);
          if (fabs(aMat.values[k]) >= theta * sqrtF64(di * dj)) outAggId[j] = id;
        }
      }
    }

    // Phase 2: Attach remaining nodes to strongest-coupled Phase 1 aggregate
    for (let i: i32 = 0; i < n; i += 1) phase1[i] = outAggId[i];
    for (let i: i32 = 0; i < n; i += 1) {
      if (outAggId[i] != -1) continue;
      let di: f64 = fabs(1.0 / invDiag[i]);
      let bestAgg: i32 = -1;
      let bestW: f64 = -1.0;
      for (let k: i32 = aMat.rowOffsets[i]; k < aMat.rowOffsets[i + 1]; k += 1) {
        let j: i32 = aMat.colIndices[k];
        if (j == i || phase1[j] == -1) continue;
        let dj: f64 = fabs(1.0 / invDiag[j]);
        let w: f64 = fabs(aMat.values[k]);
        if (w >= theta * sqrtF64(di * dj) && w > bestW) {
          bestW = w;
          bestAgg = phase1[j];
        }
      }
      if (bestAgg != -1) outAggId[i] = bestAgg;
    }

    // Phase 3: Group leftovers pairwise or singleton
    for (let i: i32 = 0; i < n; i += 1) {
      if (outAggId[i] != -1) continue;
      let id: i32 = numAggs;
      numAggs += 1;
      outAggId[i] = id;
      for (let k: i32 = aMat.rowOffsets[i]; k < aMat.rowOffsets[i + 1]; k += 1) {
        let j: i32 = aMat.colIndices[k];
        if (j != i && outAggId[j] == -1) outAggId[j] = id;
      }
    }
  }
  return numAggs;
}

export struct AmgLevel {
  aMat: ptr<CsrMat>;
  pMat: ptr<CsrMat>;
  rMat: ptr<CsrMat>;
  invDiag: ptr<f64>;
  omegaSmooth: f64;
  res: ptr<f64>;
  tmp: ptr<f64>;
  coarseRhs: ptr<f64>;
  coarseSol: ptr<f64>;
  coarseDense: ptr<f64>;
  coarsePiv: ptr<i32>;
}

export struct AmgPreconditioner {
  numLevels: i32;
  smootherSweeps: i32;
  levels: ptr<AmgLevel>; // array of up to maxLevels AmgLevel structs

  fn create(
    pool: ptr<ScratchPool>,
    aFine: ptr<CsrMat>,
    theta: f64,
    maxCoarseSize: i32,
    maxLevels: i32,
    sweeps: i32
  ): ptr<AmgPreconditioner> {
    let ml: i32 = maxLevels > 1 ? maxLevels : 1;
    let amg: ptr<AmgPreconditioner> = pool.allocBytes(sizeof(AmgPreconditioner) as i32) as ptr<AmgPreconditioner>;
    amg.numLevels = 0;
    amg.smootherSweeps = sweeps > 0 ? sweeps : 2;
    amg.levels = pool.allocBytes((sizeof(AmgLevel) as i32) * ml) as ptr<AmgLevel>;

    let curA: ptr<CsrMat> = aFine;
    for (let lvl: i32 = 0; lvl < ml; lvl += 1) {
      let n: i32 = curA.rows;
      let lvPtr: ptr<AmgLevel> = ((amg.levels as usize) + ((lvl as usize) * (sizeof(AmgLevel) as usize))) as ptr<AmgLevel>;
      lvPtr.aMat = curA;
      lvPtr.invDiag = pool.allocF64(n);
      csrExtractInvDiag(curA, lvPtr.invDiag);
      lvPtr.omegaSmooth = 0.67;
      lvPtr.res = pool.allocF64(n);
      lvPtr.tmp = pool.allocF64(n);
      for (let i: i32 = 0; i < n; i += 1) { lvPtr.res[i] = 0.0; lvPtr.tmp[i] = 0.0; }
      amg.numLevels += 1;

      if (n <= maxCoarseSize || lvl == ml - 1) {
        lvPtr.coarseDense = pool.allocF64(n * n);
        lvPtr.coarsePiv = pool.allocI32(n);
        for (let i: i32 = 0; i < n * n; i += 1) lvPtr.coarseDense[i] = 0.0;
        for (let i: i32 = 0; i < n; i += 1) {
          for (let k: i32 = curA.rowOffsets[i]; k < curA.rowOffsets[i + 1]; k += 1) {
            lvPtr.coarseDense[i * n + curA.colIndices[k]] = curA.values[k];
          }
        }
        luFactorF64(n, lvPtr.coarseDense, lvPtr.coarsePiv);
        break;
      }

      let aggId: ptr<i32> = pool.allocI32(n);
      let numAggs: i32 = amgAggregateGraph(pool, curA, lvPtr.invDiag, theta, aggId);
      if (numAggs <= 0 || numAggs >= n) {
        lvPtr.coarseDense = pool.allocF64(n * n);
        lvPtr.coarsePiv = pool.allocI32(n);
        for (let i: i32 = 0; i < n * n; i += 1) lvPtr.coarseDense[i] = 0.0;
        for (let i: i32 = 0; i < n; i += 1) {
          for (let k: i32 = curA.rowOffsets[i]; k < curA.rowOffsets[i + 1]; k += 1) {
            lvPtr.coarseDense[i * n + curA.colIndices[k]] = curA.values[k];
          }
        }
        luFactorF64(n, lvPtr.coarseDense, lvPtr.coarsePiv);
        break;
      }

      // Build tentative prolongator P0 -> smooth P = (I - 0.5*D^-1*A) * P0
      let p0: ptr<CsrMat> = CsrMat.create(pool, n, numAggs, n);
      let aggSz: ptr<i32> = pool.allocI32(numAggs);
      for (let a: i32 = 0; a < numAggs; a += 1) aggSz[a] = 0;
      for (let i: i32 = 0; i < n; i += 1) aggSz[aggId[i]] += 1;
      for (let i: i32 = 0; i < n; i += 1) {
        let a: i32 = aggId[i];
        p0.rowOffsets[i] = i;
        p0.colIndices[i] = a;
        p0.values[i] = 1.0 / sqrtF64(aggSz[a] as f64);
      }
      p0.rowOffsets[n] = n;

      let sMat: ptr<CsrMat> = CsrMat.create(pool, n, n, curA.nnz);
      for (let i: i32 = 0; i <= n; i += 1) sMat.rowOffsets[i] = curA.rowOffsets[i];
      for (let i: i32 = 0; i < n; i += 1) {
        let sc: f64 = -0.5 * lvPtr.invDiag[i];
        for (let k: i32 = curA.rowOffsets[i]; k < curA.rowOffsets[i + 1]; k += 1) {
          let j: i32 = curA.colIndices[k];
          sMat.colIndices[k] = j;
          sMat.values[k] = (j == i ? 1.0 : 0.0) + sc * curA.values[k];
        }
      }
      let pSmooth: ptr<CsrMat> = csrSpgemm(pool, sMat, p0, 1.0e-15);
      let rMat: ptr<CsrMat> = csrTranspose(pool, pSmooth);
      lvPtr.pMat = pSmooth;
      lvPtr.rMat = rMat;
      lvPtr.coarseRhs = pool.allocF64(numAggs);
      lvPtr.coarseSol = pool.allocF64(numAggs);
      let apMat: ptr<CsrMat> = csrSpgemm(pool, curA, pSmooth, 1.0e-15);
      curA = csrSpgemm(pool, rMat, apMat, 1.0e-15);
    }
    return amg;
  }

  fn applyVcycle(self: ptr<AmgPreconditioner>, rhs: ptr<f64>, x: ptr<f64>): void {
    amgVcycleRec(self, 0, rhs, x);
  }

  fn solvePcg(self: ptr<AmgPreconditioner>, pool: ptr<ScratchPool>, b: ptr<f64>, x: ptr<f64>, maxIter: i32, tol: f64): i32 {
    let lv0: ptr<AmgLevel> = self.levels;
    let n: i32 = lv0.aMat.rows;
    let iters: i32 = -1;
    with (pool.scope()) {
      let r: ptr<f64> = pool.allocF64(n);
      let z: ptr<f64> = pool.allocF64(n);
      let p: ptr<f64> = pool.allocF64(n);
      let ap: ptr<f64> = pool.allocF64(n);
      csrSpmvKernel(lv0.aMat, x, ap);
      for (let i: i32 = 0; i < n; i += 1) { r[i] = b[i] - ap[i]; z[i] = 0.0; }
      let bNorm: f64 = sqrtF64(dotF64(n, b, b));
      if (bNorm < 1.0e-30) bNorm = 1.0;
      amgVcycleRec(self, 0, r, z);
      for (let i: i32 = 0; i < n; i += 1) p[i] = z[i];
      let rz: f64 = dotF64(n, r, z);
      for (let it: i32 = 1; it <= maxIter; it += 1) {
        csrSpmvKernel(lv0.aMat, p, ap);
        let pAp: f64 = dotF64(n, p, ap);
        if (fabs(pAp) < 1.0e-30) { iters = it; break; }
        let alpha: f64 = rz / pAp;
        for (let i: i32 = 0; i < n; i += 1) {
          x[i] += alpha * p[i];
          r[i] -= alpha * ap[i];
          z[i] = 0.0;
        }
        let rNorm: f64 = sqrtF64(dotF64(n, r, r));
        if (rNorm / bNorm <= tol) { iters = it; break; }
        amgVcycleRec(self, 0, r, z);
        let rzNew: f64 = dotF64(n, r, z);
        let beta: f64 = rzNew / (fabs(rz) > 1.0e-30 ? rz : 1.0e-30);
        for (let i: i32 = 0; i < n; i += 1) p[i] = z[i] + beta * p[i];
        rz = rzNew;
      }
    }
    return iters;
  }
}

fn amgVcycleRec(amg: ptr<AmgPreconditioner>, lvl: i32, rhs: ptr<f64>, x: ptr<f64>): void {
  let lv: ptr<AmgLevel> = ((amg.levels as usize) + ((lvl as usize) * (sizeof(AmgLevel) as usize))) as ptr<AmgLevel>;
  let n: i32 = lv.aMat.rows;
  if (lvl == amg.numLevels - 1) {
    luSolveF64(n, lv.coarseDense, lv.coarsePiv, rhs, x);
    return;
  }
  csrJacobiSmooth(lv.aMat, lv.invDiag, rhs, x, lv.tmp, lv.omegaSmooth, amg.smootherSweeps);
  csrSpmvKernel(lv.aMat, x, lv.tmp);
  for (let i: i32 = 0; i < n; i += 1) lv.res[i] = rhs[i] - lv.tmp[i];
  csrSpmvKernel(lv.rMat, lv.res, lv.coarseRhs);
  let nc: i32 = lv.rMat.rows;
  for (let i: i32 = 0; i < nc; i += 1) lv.coarseSol[i] = 0.0;
  amgVcycleRec(amg, lvl + 1, lv.coarseRhs, lv.coarseSol);
  csrSpmvKernel(lv.pMat, lv.coarseSol, lv.tmp);
  for (let i: i32 = 0; i < n; i += 1) x[i] += lv.tmp[i];
  csrJacobiSmooth(lv.aMat, lv.invDiag, rhs, x, lv.tmp, lv.omegaSmooth, amg.smootherSweeps);
}

// ============================================================================
// 4. Compressible Euler FVM (1D & 2D SoA + Rusanov / HLLC Fluxes + Minmod MUSCL)
// ============================================================================

const MIN_DENS: f64 = 1.0e-9;
const MIN_PRES: f64 = 1.0e-9;

@no_gc
export fn fvmMinmod(a: f64, b: f64): f64 {
  if (a * b <= 0.0) return 0.0;
  return fabs(a) < fabs(b) ? a : b;
}

@no_gc
export fn eulerRusanovFlux3D(
  uL5: ptr<f64>,
  uR5: ptr<f64>,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  out5: ptr<f64>
): void {
  let gm1: f64 = gamma - 1.0;
  let rhoL: f64 = fmax(uL5[0], MIN_DENS);
  let uLx: f64 = uL5[1] / rhoL;
  let uLy: f64 = uL5[2] / rhoL;
  let uLz: f64 = uL5[3] / rhoL;
  let rEL: f64 = uL5[4];
  let pL: f64 = fmax(gm1 * (rEL - 0.5 * rhoL * (uLx * uLx + uLy * uLy + uLz * uLz)), MIN_PRES);
  let cL: f64 = sqrtF64((gamma * pL) / rhoL);
  let qnL: f64 = uLx * nx + uLy * ny + uLz * nz;

  let rhoR: f64 = fmax(uR5[0], MIN_DENS);
  let uRx: f64 = uR5[1] / rhoR;
  let uRy: f64 = uR5[2] / rhoR;
  let uRz: f64 = uR5[3] / rhoR;
  let rER: f64 = uR5[4];
  let pR: f64 = fmax(gm1 * (rER - 0.5 * rhoR * (uRx * uRx + uRy * uRy + uRz * uRz)), MIN_PRES);
  let cR: f64 = sqrtF64((gamma * pR) / rhoR);
  let qnR: f64 = uRx * nx + uRy * ny + uRz * nz;

  let lamMax: f64 = fmax(fabs(qnL) + cL, fabs(qnR) + cR);
  let fL0: f64 = rhoL * qnL;
  let fL1: f64 = rhoL * uLx * qnL + pL * nx;
  let fL2: f64 = rhoL * uLy * qnL + pL * ny;
  let fL3: f64 = rhoL * uLz * qnL + pL * nz;
  let fL4: f64 = (rEL + pL) * qnL;

  let fR0: f64 = rhoR * qnR;
  let fR1: f64 = rhoR * uRx * qnR + pR * nx;
  let fR2: f64 = rhoR * uRy * qnR + pR * ny;
  let fR3: f64 = rhoR * uRz * qnR + pR * nz;
  let fR4: f64 = (rER + pR) * qnR;

  out5[0] = 0.5 * (fL0 + fR0) - 0.5 * lamMax * (uR5[0] - uL5[0]);
  out5[1] = 0.5 * (fL1 + fR1) - 0.5 * lamMax * (uR5[1] - uL5[1]);
  out5[2] = 0.5 * (fL2 + fR2) - 0.5 * lamMax * (uR5[2] - uL5[2]);
  out5[3] = 0.5 * (fL3 + fR3) - 0.5 * lamMax * (uR5[3] - uL5[3]);
  out5[4] = 0.5 * (fL4 + fR4) - 0.5 * lamMax * (rER - rEL);
}

@no_gc
export fn eulerHllcFlux3D(
  uL5: ptr<f64>,
  uR5: ptr<f64>,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  out5: ptr<f64>
): void {
  let gm1: f64 = gamma - 1.0;
  let rhoL: f64 = fmax(uL5[0], MIN_DENS);
  let uLx: f64 = uL5[1] / rhoL;
  let uLy: f64 = uL5[2] / rhoL;
  let uLz: f64 = uL5[3] / rhoL;
  let rEL: f64 = uL5[4];
  let pL: f64 = fmax(gm1 * (rEL - 0.5 * rhoL * (uLx * uLx + uLy * uLy + uLz * uLz)), MIN_PRES);
  let cL: f64 = sqrtF64((gamma * pL) / rhoL);
  let qnL: f64 = uLx * nx + uLy * ny + uLz * nz;
  let hl: f64 = (rEL + pL) / rhoL;

  let rhoR: f64 = fmax(uR5[0], MIN_DENS);
  let uRx: f64 = uR5[1] / rhoR;
  let uRy: f64 = uR5[2] / rhoR;
  let uRz: f64 = uR5[3] / rhoR;
  let rER: f64 = uR5[4];
  let pR: f64 = fmax(gm1 * (rER - 0.5 * rhoR * (uRx * uRx + uRy * uRy + uRz * uRz)), MIN_PRES);
  let cR: f64 = sqrtF64((gamma * pR) / rhoR);
  let qnR: f64 = uRx * nx + uRy * ny + uRz * nz;
  let hr: f64 = (rER + pR) / rhoR;

  let srL: f64 = sqrtF64(rhoL);
  let srR: f64 = sqrtF64(rhoR);
  let invSr: f64 = 1.0 / (srL + srR);
  let uT: f64 = (srL * uLx + srR * uRx) * invSr;
  let vT: f64 = (srL * uLy + srR * uRy) * invSr;
  let wT: f64 = (srL * uLz + srR * uRz) * invSr;
  let hT: f64 = (srL * hl + srR * hr) * invSr;
  let cT: f64 = sqrtF64(fmax(gm1 * (hT - 0.5 * (uT * uT + vT * vT + wT * wT)), 1.0e-12));
  let qnT: f64 = uT * nx + vT * ny + wT * nz;

  let sL: f64 = fmin(qnL - cL, qnT - cT);
  let sR: f64 = fmax(qnR + cR, qnT + cT);

  if (sL >= 0.0) {
    out5[0] = rhoL * qnL;
    out5[1] = rhoL * uLx * qnL + pL * nx;
    out5[2] = rhoL * uLy * qnL + pL * ny;
    out5[3] = rhoL * uLz * qnL + pL * nz;
    out5[4] = (rEL + pL) * qnL;
    return;
  }
  if (sR <= 0.0) {
    out5[0] = rhoR * qnR;
    out5[1] = rhoR * uRx * qnR + pR * nx;
    out5[2] = rhoR * uRy * qnR + pR * ny;
    out5[3] = rhoR * uRz * qnR + pR * nz;
    out5[4] = (rER + pR) * qnR;
    return;
  }

  let denom: f64 = rhoL * (sL - qnL) - rhoR * (sR - qnR);
  let sStar: f64 = fabs(denom) > 1.0e-30 ? (pR - pL + rhoL * qnL * (sL - qnL) - rhoR * qnR * (sR - qnR)) / denom : 0.5 * (qnL + qnR);

  if (sStar >= 0.0) {
    let fL0: f64 = rhoL * qnL;
    let fL1: f64 = rhoL * uLx * qnL + pL * nx;
    let fL2: f64 = rhoL * uLy * qnL + pL * ny;
    let fL3: f64 = rhoL * uLz * qnL + pL * nz;
    let fL4: f64 = (rEL + pL) * qnL;
    let dSL: f64 = sL - sStar;
    let dQnL: f64 = sL - qnL;
    let fac: f64 = fabs(dSL) > 1.0e-30 ? (rhoL * dQnL) / dSL : rhoL;
    let pTerm: f64 = fabs(dQnL) > 1.0e-30 ? pL / (rhoL * dQnL) : 0.0;
    out5[0] = fL0 + sL * (fac - rhoL);
    out5[1] = fL1 + sL * (fac * (uLx + (sStar - qnL) * nx) - rhoL * uLx);
    out5[2] = fL2 + sL * (fac * (uLy + (sStar - qnL) * ny) - rhoL * uLy);
    out5[3] = fL3 + sL * (fac * (uLz + (sStar - qnL) * nz) - rhoL * uLz);
    out5[4] = fL4 + sL * (fac * (rEL / rhoL + (sStar - qnL) * (sStar + pTerm)) - rEL);
  } else {
    let fR0: f64 = rhoR * qnR;
    let fR1: f64 = rhoR * uRx * qnR + pR * nx;
    let fR2: f64 = rhoR * uRy * qnR + pR * ny;
    let fR3: f64 = rhoR * uRz * qnR + pR * nz;
    let fR4: f64 = (rER + pR) * qnR;
    let dSR: f64 = sR - sStar;
    let dQnR: f64 = sR - qnR;
    let fac: f64 = fabs(dSR) > 1.0e-30 ? (rhoR * dQnR) / dSR : rhoR;
    let pTerm: f64 = fabs(dQnR) > 1.0e-30 ? pR / (rhoR * dQnR) : 0.0;
    out5[0] = fR0 + sR * (fac - rhoR);
    out5[1] = fR1 + sR * (fac * (uRx + (sStar - qnR) * nx) - rhoR * uRx);
    out5[2] = fR2 + sR * (fac * (uRy + (sStar - qnR) * ny) - rhoR * uRy);
    out5[3] = fR3 + sR * (fac * (uRz + (sStar - qnR) * nz) - rhoR * uRz);
    out5[4] = fR4 + sR * (fac * (rER / rhoR + (sStar - qnR) * (sStar + pTerm)) - rER);
  }
}

export struct EulerField1D {
  nCells: i32;
  dx: f64;
  gamma: f64;
  rho: ptr<f64>;
  rhoU: ptr<f64>;
  rhoE: ptr<f64>;
  rhoNext: ptr<f64>;
  rhoUNext: ptr<f64>;
  rhoENext: ptr<f64>;
  uL5: ptr<f64>;
  uR5: ptr<f64>;
  flux5: ptr<f64>;

  fn create(pool: ptr<ScratchPool>, nCells: i32, dx: f64, gamma: f64): ptr<EulerField1D> {
    let f: ptr<EulerField1D> = pool.allocBytes(sizeof(EulerField1D) as i32) as ptr<EulerField1D>;
    f.nCells = nCells;
    f.dx = dx;
    f.gamma = gamma;
    f.rho = pool.allocF64(nCells);
    f.rhoU = pool.allocF64(nCells);
    f.rhoE = pool.allocF64(nCells);
    f.rhoNext = pool.allocF64(nCells);
    f.rhoUNext = pool.allocF64(nCells);
    f.rhoENext = pool.allocF64(nCells);
    f.uL5 = pool.allocF64(5);
    f.uR5 = pool.allocF64(5);
    f.flux5 = pool.allocF64(5);
    return f;
  }

  fn initSodShockTube(self: ptr<EulerField1D>): void {
    let half: i32 = self.nCells / 2;
    let gm1: f64 = self.gamma - 1.0;
    for (let i: i32 = 0; i < self.nCells; i += 1) {
      let r: f64 = i < half ? 1.0 : 0.125;
      let p: f64 = i < half ? 1.0 : 0.1;
      self.rho[i] = r;
      self.rhoU[i] = 0.0;
      self.rhoE[i] = p / gm1;
    }
  }

  fn computeDt(self: ptr<EulerField1D>, cfl: f64): f64 {
    return euler1dDtKernel(self, cfl);
  }

  fn stepEuler(self: ptr<EulerField1D>, dt: f64, fluxKind: FluxKind): void {
    euler1dStepKernel(self, dt, fluxKind);
  }
}

@no_gc
export fn euler1dDtKernel(f: ptr<EulerField1D>, cfl: f64): f64 {
  let maxSpd: f64 = 1.0e-9;
  let gm1: f64 = f.gamma - 1.0;
  for (let i: i32 = 0; i < f.nCells; i += 1) {
    let r: f64 = fmax(f.rho[i], MIN_DENS);
    let u: f64 = f.rhoU[i] / r;
    let p: f64 = fmax(gm1 * (f.rhoE[i] - 0.5 * r * u * u), MIN_PRES);
    let c: f64 = sqrtF64((f.gamma * p) / r);
    let spd: f64 = fabs(u) + c;
    if (spd > maxSpd) maxSpd = spd;
  }
  return cfl * f.dx / maxSpd;
}

@no_gc
export fn euler1dStepKernel(f: ptr<EulerField1D>, dt: f64, fluxKind: FluxKind): void {
  let n: i32 = f.nCells;
  let dtdx: f64 = dt / f.dx;
  let useHllc: bool = false;
  match (fluxKind) {
    Hllc => { useHllc = true; },
    _ => { useHllc = false; }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    f.rhoNext[i] = f.rho[i];
    f.rhoUNext[i] = f.rhoU[i];
    f.rhoENext[i] = f.rhoE[i];
  }
  for (let iface: i32 = 0; iface < n - 1; iface += 1) {
    let iL: i32 = iface;
    let iR: i32 = iface + 1;
    let iLL: i32 = iL > 0 ? iL - 1 : 0;
    let iRR: i32 = iR + 1 < n ? iR + 1 : n - 1;
    // 2nd-order MUSCL reconstruction with minmod slope limiter
    let sL0: f64 = fvmMinmod(f.rho[iR] - f.rho[iL], f.rho[iL] - f.rho[iLL]);
    let sL1: f64 = fvmMinmod(f.rhoU[iR] - f.rhoU[iL], f.rhoU[iL] - f.rhoU[iLL]);
    let sL4: f64 = fvmMinmod(f.rhoE[iR] - f.rhoE[iL], f.rhoE[iL] - f.rhoE[iLL]);
    let sR0: f64 = fvmMinmod(f.rho[iRR] - f.rho[iR], f.rho[iR] - f.rho[iL]);
    let sR1: f64 = fvmMinmod(f.rhoU[iRR] - f.rhoU[iR], f.rhoU[iR] - f.rhoU[iL]);
    let sR4: f64 = fvmMinmod(f.rhoE[iRR] - f.rhoE[iR], f.rhoE[iR] - f.rhoE[iL]);

    f.uL5[0] = f.rho[iL] + 0.5 * sL0; f.uL5[1] = f.rhoU[iL] + 0.5 * sL1; f.uL5[2] = 0.0; f.uL5[3] = 0.0; f.uL5[4] = f.rhoE[iL] + 0.5 * sL4;
    f.uR5[0] = f.rho[iR] - 0.5 * sR0; f.uR5[1] = f.rhoU[iR] - 0.5 * sR1; f.uR5[2] = 0.0; f.uR5[3] = 0.0; f.uR5[4] = f.rhoE[iR] - 0.5 * sR4;

    if (useHllc) eulerHllcFlux3D(f.uL5, f.uR5, 1.0, 0.0, 0.0, f.gamma, f.flux5);
    else eulerRusanovFlux3D(f.uL5, f.uR5, 1.0, 0.0, 0.0, f.gamma, f.flux5);

    f.rhoNext[iL] -= dtdx * f.flux5[0];
    f.rhoUNext[iL] -= dtdx * f.flux5[1];
    f.rhoENext[iL] -= dtdx * f.flux5[4];
    f.rhoNext[iR] += dtdx * f.flux5[0];
    f.rhoUNext[iR] += dtdx * f.flux5[1];
    f.rhoENext[iR] += dtdx * f.flux5[4];
  }
  for (let i: i32 = 1; i < n - 1; i += 1) {
    f.rho[i] = fmax(f.rhoNext[i], MIN_DENS);
    f.rhoU[i] = f.rhoUNext[i];
    f.rhoE[i] = fmax(f.rhoENext[i], MIN_PRES);
  }
}

export struct EulerField2D {
  nx: i32;
  ny: i32;
  dx: f64;
  dy: f64;
  gamma: f64;
  rho: ptr<f64>;
  rhoU: ptr<f64>;
  rhoV: ptr<f64>;
  rhoE: ptr<f64>;
  rhoNext: ptr<f64>;
  rhoUNext: ptr<f64>;
  rhoVNext: ptr<f64>;
  rhoENext: ptr<f64>;
  uL5: ptr<f64>;
  uR5: ptr<f64>;
  flux5: ptr<f64>;

  fn create(pool: ptr<ScratchPool>, nx: i32, ny: i32, dx: f64, dy: f64, gamma: f64): ptr<EulerField2D> {
    let n: i32 = nx * ny;
    let f: ptr<EulerField2D> = pool.allocBytes(sizeof(EulerField2D) as i32) as ptr<EulerField2D>;
    f.nx = nx;
    f.ny = ny;
    f.dx = dx;
    f.dy = dy;
    f.gamma = gamma;
    f.rho = pool.allocF64(n);
    f.rhoU = pool.allocF64(n);
    f.rhoV = pool.allocF64(n);
    f.rhoE = pool.allocF64(n);
    f.rhoNext = pool.allocF64(n);
    f.rhoUNext = pool.allocF64(n);
    f.rhoVNext = pool.allocF64(n);
    f.rhoENext = pool.allocF64(n);
    f.uL5 = pool.allocF64(5);
    f.uR5 = pool.allocF64(5);
    f.flux5 = pool.allocF64(5);
    return f;
  }

  fn stepEuler(self: ptr<EulerField2D>, dt: f64, fluxKind: FluxKind): void {
    euler2dStepKernel(self, dt, fluxKind);
  }
}

@no_gc
export fn euler2dStepKernel(f: ptr<EulerField2D>, dt: f64, fluxKind: FluxKind): void {
  let nx: i32 = f.nx;
  let ny: i32 = f.ny;
  let n: i32 = nx * ny;
  let dtdx: f64 = dt / f.dx;
  let dtdy: f64 = dt / f.dy;
  let useHllc: bool = false;
  match (fluxKind) {
    Hllc => { useHllc = true; },
    _ => { useHllc = false; }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    f.rhoNext[i] = f.rho[i];
    f.rhoUNext[i] = f.rhoU[i];
    f.rhoVNext[i] = f.rhoV[i];
    f.rhoENext[i] = f.rhoE[i];
  }
  // X-direction interior faces
  for (let iy: i32 = 0; iy < ny; iy += 1) {
    for (let ix: i32 = 0; ix < nx - 1; ix += 1) {
      let iL: i32 = iy * nx + ix;
      let iR: i32 = iL + 1;
      f.uL5[0] = f.rho[iL]; f.uL5[1] = f.rhoU[iL]; f.uL5[2] = f.rhoV[iL]; f.uL5[3] = 0.0; f.uL5[4] = f.rhoE[iL];
      f.uR5[0] = f.rho[iR]; f.uR5[1] = f.rhoU[iR]; f.uR5[2] = f.rhoV[iR]; f.uR5[3] = 0.0; f.uR5[4] = f.rhoE[iR];
      if (useHllc) eulerHllcFlux3D(f.uL5, f.uR5, 1.0, 0.0, 0.0, f.gamma, f.flux5);
      else eulerRusanovFlux3D(f.uL5, f.uR5, 1.0, 0.0, 0.0, f.gamma, f.flux5);
      f.rhoNext[iL] -= dtdx * f.flux5[0];
      f.rhoUNext[iL] -= dtdx * f.flux5[1];
      f.rhoVNext[iL] -= dtdx * f.flux5[2];
      f.rhoENext[iL] -= dtdx * f.flux5[4];
      f.rhoNext[iR] += dtdx * f.flux5[0];
      f.rhoUNext[iR] += dtdx * f.flux5[1];
      f.rhoVNext[iR] += dtdx * f.flux5[2];
      f.rhoENext[iR] += dtdx * f.flux5[4];
    }
  }
  // Y-direction interior faces
  for (let iy: i32 = 0; iy < ny - 1; iy += 1) {
    for (let ix: i32 = 0; ix < nx; ix += 1) {
      let iL: i32 = iy * nx + ix;
      let iR: i32 = iL + nx;
      f.uL5[0] = f.rho[iL]; f.uL5[1] = f.rhoU[iL]; f.uL5[2] = f.rhoV[iL]; f.uL5[3] = 0.0; f.uL5[4] = f.rhoE[iL];
      f.uR5[0] = f.rho[iR]; f.uR5[1] = f.rhoU[iR]; f.uR5[2] = f.rhoV[iR]; f.uR5[3] = 0.0; f.uR5[4] = f.rhoE[iR];
      if (useHllc) eulerHllcFlux3D(f.uL5, f.uR5, 0.0, 1.0, 0.0, f.gamma, f.flux5);
      else eulerRusanovFlux3D(f.uL5, f.uR5, 0.0, 1.0, 0.0, f.gamma, f.flux5);
      f.rhoNext[iL] -= dtdy * f.flux5[0];
      f.rhoUNext[iL] -= dtdy * f.flux5[1];
      f.rhoVNext[iL] -= dtdy * f.flux5[2];
      f.rhoENext[iL] -= dtdy * f.flux5[4];
      f.rhoNext[iR] += dtdy * f.flux5[0];
      f.rhoUNext[iR] += dtdy * f.flux5[1];
      f.rhoVNext[iR] += dtdy * f.flux5[2];
      f.rhoENext[iR] += dtdy * f.flux5[4];
    }
  }
  for (let iy: i32 = 1; iy < ny - 1; iy += 1) {
    for (let ix: i32 = 1; ix < nx - 1; ix += 1) {
      let i: i32 = iy * nx + ix;
      f.rho[i] = fmax(f.rhoNext[i], MIN_DENS);
      f.rhoU[i] = f.rhoUNext[i];
      f.rhoV[i] = f.rhoVNext[i];
      f.rhoE[i] = fmax(f.rhoENext[i], MIN_PRES);
    }
  }
}

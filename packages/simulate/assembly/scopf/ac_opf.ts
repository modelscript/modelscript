// SPDX-License-Identifier: AGPL-3.0-or-later
import { scopf_solveLinearInPlace, clamp01 } from "./helpers";

// 3. Primal-Dual Interior-Point Newton Step for AC-OPF
// ---------------------------------------------------------------------------

/**
 * Executes one Primal-Dual Interior-Point (PDIP / MIPS) Newton step for AC-OPF.
 *
 * State layout (`nVars = 2*nBus + 2*nGen`):
 *   `x[0 .. nBus-1]`             = Vm (p.u.)
 *   `x[nBus .. 2*nBus-1]`        = Va (rad)
 *   `x[2*nBus .. 2*nBus+nGen-1]` = Pg (p.u.)
 *   `x[2*nBus+nGen .. nVars-1]`  = Qg (p.u.)
 *
 * Assembles KKT residuals (dual stationarity, AC nodal P/Q balance, branch thermal limits
 * `Pf^2 + Qf^2 <= ratePu^2`, and log-barrier complementarity), solves the condensed
 * `(nVars + 2*nBus) x (nVars + 2*nBus)` KKT linear system via partial-pivoting LU,
 * recovers slack & multiplier steps, applies fraction-to-the-boundary updates in place,
 * and writes `[kktInf, eqInf, ineqInf, compGap, alphaPrimal, alphaDual]` to `outDiagPtr`.
 *
 * Returns `1` if the Newton linear solve succeeded, `0` if singular or invalid inputs.
 */
export function ac_opf_newton_step(
  nBus: i32,
  nGen: i32,
  nRated: i32,
  sbase: f64,
  gBusPtr: usize,
  bBusPtr: usize,
  pLoadPuPtr: usize,
  qLoadPuPtr: usize,
  genBusPtr: usize,
  c2Ptr: usize,
  c1Ptr: usize,
  brFromPtr: usize,
  brToPtr: usize,
  brRPtr: usize,
  brXPtr: usize,
  brBChgPtr: usize,
  brRatePuPtr: usize,
  xLBPtr: usize,
  xUBPtr: usize,
  xPtr: usize,
  sPtr: usize,
  lamPtr: usize,
  nuPtr: usize,
  zLPtr: usize,
  zUPtr: usize,
  mu: f64,
  tau: f64,
  reg: f64,
  outDiagPtr: usize,
): i32 {
  if (nBus <= 0 || nGen <= 0 || gBusPtr == 0 || bBusPtr == 0 || xPtr == 0 || lamPtr == 0) {
    return 0;
  }

  const nVars = 2 * nBus + 2 * nGen;
  const nEq = 2 * nBus;
  const nKkt = nVars + nEq;
  const hasIneq = nRated > 0 && sPtr != 0 && nuPtr != 0 && brFromPtr != 0 && brToPtr != 0;

  const pCalcPtr = heap.alloc(<usize>nBus << 3);
  const qCalcPtr = heap.alloc(<usize>nBus << 3);
  const eqResPtr = heap.alloc(<usize>nEq << 3);
  const gradFPtr = heap.alloc(<usize>nVars << 3);
  const dualResPtr = heap.alloc(<usize>nVars << 3);
  const jgPtr = heap.alloc((<usize>nEq * <usize>nVars) << 3);
  const kktMatPtr = heap.alloc((<usize>nKkt * <usize>nKkt) << 3);
  const kktRhsPtr = heap.alloc(<usize>nKkt << 3);
  const kktSolPtr = heap.alloc(<usize>nKkt << 3);

  memory.fill(gradFPtr, 0, <usize>nVars << 3);
  memory.fill(jgPtr, 0, (<usize>nEq * <usize>nVars) << 3);
  memory.fill(kktMatPtr, 0, (<usize>nKkt * <usize>nKkt) << 3);
  memory.fill(kktRhsPtr, 0, <usize>nKkt << 3);

  // 1. Objective gradient & Hessian diagonal (scaled by 1/sbase as in direct-ac-opf.ts)
  for (let g: i32 = 0; g < nGen; g++) {
    const pgPu = load<f64>(xPtr + (<usize>(2 * nBus + g) << 3));
    const c2 = c2Ptr != 0 ? load<f64>(c2Ptr + (<usize>g << 3)) : 0.0;
    const c1 = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>g << 3)) : 0.0;
    const idx = 2 * nBus + g;
    store<f64>(gradFPtr + (<usize>idx << 3), 2.0 * c2 * sbase * pgPu + c1);
    const hDiag = 2.0 * c2 * sbase;
    store<f64>(kktMatPtr + ((<usize>idx * <usize>nKkt + <usize>idx) << 3), hDiag);
  }

  // 2. Nodal power injections & equality Jacobian J_g
  for (let i: i32 = 0; i < nBus; i++) {
    const vi = load<f64>(xPtr + (<usize>i << 3));
    const ai = load<f64>(xPtr + (<usize>(nBus + i) << 3));
    let pi: f64 = 0.0;
    let qi: f64 = 0.0;
    for (let j: i32 = 0; j < nBus; j++) {
      const gij = load<f64>(gBusPtr + ((<usize>i * <usize>nBus + <usize>j) << 3));
      const bij = load<f64>(bBusPtr + ((<usize>i * <usize>nBus + <usize>j) << 3));
      if (gij == 0.0 && bij == 0.0) continue;
      const vj = load<f64>(xPtr + (<usize>j << 3));
      const theta = ai - load<f64>(xPtr + (<usize>(nBus + j) << 3));
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const vivj = vi * vj;
      pi += vivj * (gij * cosT + bij * sinT);
      qi += vivj * (gij * sinT - bij * cosT);
    }
    store<f64>(pCalcPtr + (<usize>i << 3), pi);
    store<f64>(qCalcPtr + (<usize>i << 3), qi);

    for (let j: i32 = 0; j < nBus; j++) {
      const gij = load<f64>(gBusPtr + ((<usize>i * <usize>nBus + <usize>j) << 3));
      const bij = load<f64>(bBusPtr + ((<usize>i * <usize>nBus + <usize>j) << 3));
      const rowP = <usize>i * <usize>nVars;
      const rowQ = <usize>(nBus + i) * <usize>nVars;
      if (i == j) {
        store<f64>(jgPtr + ((rowP + <usize>j) << 3), vi > 1e-12 ? pi / vi + gij * vi : 0.0);
        store<f64>(jgPtr + ((rowP + <usize>(nBus + j)) << 3), -qi - bij * vi * vi);
        store<f64>(jgPtr + ((rowQ + <usize>j) << 3), vi > 1e-12 ? qi / vi - bij * vi : 0.0);
        store<f64>(jgPtr + ((rowQ + <usize>(nBus + j)) << 3), pi - gij * vi * vi);
      } else if (gij != 0.0 || bij != 0.0) {
        const vj = load<f64>(xPtr + (<usize>j << 3));
        const theta = ai - load<f64>(xPtr + (<usize>(nBus + j) << 3));
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);
        store<f64>(jgPtr + ((rowP + <usize>j) << 3), vi * (gij * cosT + bij * sinT));
        store<f64>(jgPtr + ((rowP + <usize>(nBus + j)) << 3), vi * vj * (gij * sinT - bij * cosT));
        store<f64>(jgPtr + ((rowQ + <usize>j) << 3), vi * (gij * sinT - bij * cosT));
        store<f64>(jgPtr + ((rowQ + <usize>(nBus + j)) << 3), -vi * vj * (gij * cosT + bij * sinT));
      }
    }
  }

  // Generator equality Jacobian entries & power balance residuals
  let eqInf: f64 = 0.0;
  for (let i: i32 = 0; i < nBus; i++) {
    let pgSum: f64 = 0.0;
    let qgSum: f64 = 0.0;
    for (let g: i32 = 0; g < nGen; g++) {
      if (load<i32>(genBusPtr + (<usize>g << 2)) == i) {
        pgSum += load<f64>(xPtr + (<usize>(2 * nBus + g) << 3));
        qgSum += load<f64>(xPtr + (<usize>(2 * nBus + nGen + g) << 3));
        store<f64>(jgPtr + ((<usize>i * <usize>nVars + <usize>(2 * nBus + g)) << 3), -1.0);
        store<f64>(jgPtr + ((<usize>(nBus + i) * <usize>nVars + <usize>(2 * nBus + nGen + g)) << 3), -1.0);
      }
    }
    const pLoad = pLoadPuPtr != 0 ? load<f64>(pLoadPuPtr + (<usize>i << 3)) : 0.0;
    const qLoad = qLoadPuPtr != 0 ? load<f64>(qLoadPuPtr + (<usize>i << 3)) : 0.0;
    const rp = load<f64>(pCalcPtr + (<usize>i << 3)) + pLoad - pgSum;
    const rq = load<f64>(qCalcPtr + (<usize>i << 3)) + qLoad - qgSum;
    store<f64>(eqResPtr + (<usize>i << 3), rp);
    store<f64>(eqResPtr + (<usize>(nBus + i) << 3), rq);
    if (Math.abs(rp) > eqInf) eqInf = Math.abs(rp);
    if (Math.abs(rq) > eqInf) eqInf = Math.abs(rq);
  }

  // 3. Branch thermal inequalities h(x) + s = 0 and Gauss-Newton Hessian J_h^T (nu/s) J_h
  const ineqResPtr = hasIneq ? heap.alloc(<usize>nRated << 3) : 0;
  const jhPtr = hasIneq ? heap.alloc((<usize>nRated * <usize>nVars) << 3) : 0;
  if (jhPtr != 0) memory.fill(jhPtr, 0, (<usize>nRated * <usize>nVars) << 3);

  let ineqInf: f64 = 0.0;
  let compGapSum: f64 = 0.0;
  let compCount: i32 = 0;

  if (hasIneq) {
    for (let r: i32 = 0; r < nRated; r++) {
      const f = load<i32>(brFromPtr + (<usize>r << 2));
      const t = load<i32>(brToPtr + (<usize>r << 2));
      if (f < 0 || f >= nBus || t < 0 || t >= nBus) continue;

      const brR = load<f64>(brRPtr + (<usize>r << 3));
      const brX = load<f64>(brXPtr + (<usize>r << 3));
      const bChg = brBChgPtr != 0 ? load<f64>(brBChgPtr + (<usize>r << 3)) : 0.0;
      const ratePu = load<f64>(brRatePuPtr + (<usize>r << 3));
      const z2 = brR * brR + brX * brX;
      if (z2 < 1e-18) continue;

      const gBr = brR / z2;
      const bBr = -brX / z2;
      const vf = load<f64>(xPtr + (<usize>f << 3));
      const vt = load<f64>(xPtr + (<usize>t << 3));
      const dTh = load<f64>(xPtr + (<usize>(nBus + f) << 3)) - load<f64>(xPtr + (<usize>(nBus + t) << 3));
      const cD = Math.cos(dTh);
      const sD = Math.sin(dTh);

      const pf = vf * vf * gBr - vf * vt * (gBr * cD + bBr * sD);
      const qf = -vf * vf * (bBr + 0.5 * bChg) - vf * vt * (gBr * sD - bBr * cD);
      const hVal = pf * pf + qf * qf - ratePu * ratePu;
      const sr = Math.max(1e-12, load<f64>(sPtr + (<usize>r << 3)));
      const nur = Math.max(1e-12, load<f64>(nuPtr + (<usize>r << 3)));
      const rIneq = hVal + sr;
      store<f64>(ineqResPtr + (<usize>r << 3), rIneq);
      if (Math.abs(rIneq) > ineqInf) ineqInf = Math.abs(rIneq);
      compGapSum += sr * nur;
      compCount++;

      // Analytical gradients of Pf and Qf wrt [Vf, Vt, thF, thT]
      const dPf_Vf = 2.0 * vf * gBr - vt * (gBr * cD + bBr * sD);
      const dPf_Vt = -vf * (gBr * cD + bBr * sD);
      const dPf_ThF = vf * vt * (gBr * sD - bBr * cD);
      const dPf_ThT = -dPf_ThF;

      const dQf_Vf = -2.0 * vf * (bBr + 0.5 * bChg) - vt * (gBr * sD - bBr * cD);
      const dQf_Vt = -vf * (gBr * sD - bBr * cD);
      const dQf_ThF = -vf * vt * (gBr * cD + bBr * sD);
      const dQf_ThT = -dQf_ThF;

      const jVf = 2.0 * (pf * dPf_Vf + qf * dQf_Vf);
      const jVt = 2.0 * (pf * dPf_Vt + qf * dQf_Vt);
      const jThF = 2.0 * (pf * dPf_ThF + qf * dQf_ThF);
      const jThT = 2.0 * (pf * dPf_ThT + qf * dQf_ThT);

      const rowH = <usize>r * <usize>nVars;
      store<f64>(jhPtr + ((rowH + <usize>f) << 3), jVf);
      store<f64>(jhPtr + ((rowH + <usize>t) << 3), jVt);
      store<f64>(jhPtr + ((rowH + <usize>(nBus + f)) << 3), jThF);
      store<f64>(jhPtr + ((rowH + <usize>(nBus + t)) << 3), jThT);

      // Condense D_h = nu/s into KKT (1,1) block on the 4 nonzero indices
      const dh = nur / sr;
      const idx0 = f;
      const idx1 = t;
      const idx2 = nBus + f;
      const idx3 = nBus + t;
      const idxs: StaticArray<i32> = [idx0, idx1, idx2, idx3];
      const vals: StaticArray<f64> = [jVf, jVt, jThF, jThT];
      for (let a: i32 = 0; a < 4; a++) {
        const ia = idxs[a];
        const va = vals[a];
        for (let b: i32 = 0; b < 4; b++) {
          const ib = idxs[b];
          const off = kktMatPtr + ((<usize>ia * <usize>nKkt + <usize>ib) << 3);
          store<f64>(off, load<f64>(off) + dh * va * vals[b]);
        }
      }

      // Effective RHS multiplier term: nu + (nu*rIneq - (sr*nur - mu))/sr = (nu*rIneq + mu)/sr
      const effNu = (nur * rIneq + mu) / sr;
      for (let a: i32 = 0; a < 4; a++) {
        const ia = idxs[a];
        const off = kktRhsPtr + (<usize>ia << 3);
        store<f64>(off, load<f64>(off) - effNu * vals[a]);
      }
    }
  }

  // 4. Assemble full KKT matrix & RHS
  // Dual residual = gradF + Jg^T * lam + Jh^T * nu - zL + zU
  memory.copy(dualResPtr, gradFPtr, <usize>nVars << 3);
  for (let e: i32 = 0; e < nEq; e++) {
    const lVal = load<f64>(lamPtr + (<usize>e << 3));
    const rowE = <usize>e * <usize>nVars;
    for (let v: i32 = 0; v < nVars; v++) {
      const jv = load<f64>(jgPtr + ((rowE + <usize>v) << 3));
      if (jv != 0.0) {
        const dOff = dualResPtr + (<usize>v << 3);
        store<f64>(dOff, load<f64>(dOff) + jv * lVal);
        // Copy J_g into lower-left (nVars+e, v) and J_g^T into upper-right (v, nVars+e)
        store<f64>(kktMatPtr + ((<usize>(nVars + e) * <usize>nKkt + <usize>v) << 3), jv);
        store<f64>(kktMatPtr + ((<usize>v * <usize>nKkt + <usize>(nVars + e)) << 3), jv);
      }
    }
  }
  if (hasIneq) {
    for (let r: i32 = 0; r < nRated; r++) {
      const nuVal = load<f64>(nuPtr + (<usize>r << 3));
      const rowH = <usize>r * <usize>nVars;
      for (let v: i32 = 0; v < nVars; v++) {
        const jv = load<f64>(jhPtr + ((rowH + <usize>v) << 3));
        if (jv != 0.0) {
          const dOff = dualResPtr + (<usize>v << 3);
          store<f64>(dOff, load<f64>(dOff) + jv * nuVal);
        }
      }
    }
  }

  // Box-bound barrier terms & fixed variable pinning
  const safeReg = reg > 0.0 ? reg : 1e-8;
  for (let v: i32 = 0; v < nVars; v++) {
    const xv = load<f64>(xPtr + (<usize>v << 3));
    const lb = xLBPtr != 0 ? load<f64>(xLBPtr + (<usize>v << 3)) : -1e20;
    const ub = xUBPtr != 0 ? load<f64>(xUBPtr + (<usize>v << 3)) : 1e20;

    // Accumulate gradF + Jg^T*lam into kktRhs[v] (Jh term already subtracted above)
    let jgLam: f64 = 0.0;
    for (let e: i32 = 0; e < nEq; e++) {
      const jv = load<f64>(jgPtr + ((<usize>e * <usize>nVars + <usize>v) << 3));
      if (jv != 0.0) jgLam += jv * load<f64>(lamPtr + (<usize>e << 3));
    }

    const diagOff = kktMatPtr + ((<usize>v * <usize>nKkt + <usize>v) << 3);
    const rhsOff = kktRhsPtr + (<usize>v << 3);

    if (ub - lb <= 1e-12) {
      // Fixed variable (e.g., slack bus voltage angle Va[slack] = 0)
      store<f64>(diagOff, 1e12);
      store<f64>(rhsOff, 1e12 * (lb - xv));
      if (zLPtr != 0) store<f64>(zLPtr + (<usize>v << 3), 0.0);
      if (zUPtr != 0) store<f64>(zUPtr + (<usize>v << 3), 0.0);
      continue;
    }

    let sigma: f64 = safeReg;
    let barrierGrad: f64 = 0.0;

    if (lb > -1e15 && zLPtr != 0) {
      const dxL = Math.max(1e-12, xv - lb);
      const zl = Math.max(1e-12, load<f64>(zLPtr + (<usize>v << 3)));
      sigma += zl / dxL;
      barrierGrad -= mu / dxL;
      const dOff = dualResPtr + (<usize>v << 3);
      store<f64>(dOff, load<f64>(dOff) - zl);
      compGapSum += dxL * zl;
      compCount++;
    }
    if (ub < 1e15 && zUPtr != 0) {
      const dxU = Math.max(1e-12, ub - xv);
      const zu = Math.max(1e-12, load<f64>(zUPtr + (<usize>v << 3)));
      sigma += zu / dxU;
      barrierGrad += mu / dxU;
      const dOff = dualResPtr + (<usize>v << 3);
      store<f64>(dOff, load<f64>(dOff) + zu);
      compGapSum += dxU * zu;
      compCount++;
    }

    store<f64>(diagOff, load<f64>(diagOff) + sigma);
    store<f64>(rhsOff, load<f64>(rhsOff) - (load<f64>(gradFPtr + (<usize>v << 3)) + jgLam + barrierGrad));
  }

  for (let e: i32 = 0; e < nEq; e++) {
    store<f64>(kktMatPtr + ((<usize>(nVars + e) * <usize>nKkt + <usize>(nVars + e)) << 3), -1e-10);
    store<f64>(kktRhsPtr + (<usize>(nVars + e) << 3), -load<f64>(eqResPtr + (<usize>e << 3)));
  }

  let kktInf: f64 = Math.max(eqInf, ineqInf);
  for (let v: i32 = 0; v < nVars; v++) {
    const lb = xLBPtr != 0 ? load<f64>(xLBPtr + (<usize>v << 3)) : -1e20;
    const ub = xUBPtr != 0 ? load<f64>(xUBPtr + (<usize>v << 3)) : 1e20;
    if (ub - lb <= 1e-12) continue;
    const dv = Math.abs(load<f64>(dualResPtr + (<usize>v << 3)));
    if (dv > kktInf) kktInf = dv;
  }
  const compGap = compCount > 0 ? compGapSum / <f64>compCount : 0.0;

  // 5. Solve KKT linear system
  const solved = scopf_solveLinearInPlace(kktMatPtr, kktRhsPtr, nKkt, kktSolPtr);
  if (!solved) {
    if (ineqResPtr != 0) heap.free(ineqResPtr);
    if (jhPtr != 0) heap.free(jhPtr);
    heap.free(pCalcPtr);
    heap.free(qCalcPtr);
    heap.free(eqResPtr);
    heap.free(gradFPtr);
    heap.free(dualResPtr);
    heap.free(jgPtr);
    heap.free(kktMatPtr);
    heap.free(kktRhsPtr);
    heap.free(kktSolPtr);
    return 0;
  }

  // 6. Recover slack / multiplier steps & compute fraction-to-the-boundary step lengths
  const dsPtr = hasIneq ? heap.alloc(<usize>nRated << 3) : 0;
  const dnuPtr = hasIneq ? heap.alloc(<usize>nRated << 3) : 0;
  const dzLPtr = zLPtr != 0 ? heap.alloc(<usize>nVars << 3) : 0;
  const dzUPtr = zUPtr != 0 ? heap.alloc(<usize>nVars << 3) : 0;

  let alphaP: f64 = 1.0;
  let alphaD: f64 = 1.0;
  const safeTau = tau > 0.0 && tau < 1.0 ? tau : 0.995;

  for (let v: i32 = 0; v < nVars; v++) {
    const xv = load<f64>(xPtr + (<usize>v << 3));
    const dx = load<f64>(kktSolPtr + (<usize>v << 3));
    const lb = xLBPtr != 0 ? load<f64>(xLBPtr + (<usize>v << 3)) : -1e20;
    const ub = xUBPtr != 0 ? load<f64>(xUBPtr + (<usize>v << 3)) : 1e20;
    if (ub - lb <= 1e-12) continue;

    if (lb > -1e15) {
      const gapL = Math.max(1e-12, xv - lb);
      if (dx < 0.0) {
        const cand = (-safeTau * gapL) / dx;
        if (cand < alphaP) alphaP = cand;
      }
      if (zLPtr != 0) {
        const zl = Math.max(1e-12, load<f64>(zLPtr + (<usize>v << 3)));
        const dzl = -zl + (mu - zl * dx) / gapL;
        store<f64>(dzLPtr + (<usize>v << 3), dzl);
        if (dzl < 0.0) {
          const cand = (-safeTau * zl) / dzl;
          if (cand < alphaD) alphaD = cand;
        }
      }
    }

    if (ub < 1e15) {
      const gapU = Math.max(1e-12, ub - xv);
      if (dx > 0.0) {
        const cand = (safeTau * gapU) / dx;
        if (cand < alphaP) alphaP = cand;
      }
      if (zUPtr != 0) {
        const zu = Math.max(1e-12, load<f64>(zUPtr + (<usize>v << 3)));
        const dzu = -zu + (mu + zu * dx) / gapU;
        store<f64>(dzUPtr + (<usize>v << 3), dzu);
        if (dzu < 0.0) {
          const cand = (-safeTau * zu) / dzu;
          if (cand < alphaD) alphaD = cand;
        }
      }
    }
  }

  if (hasIneq) {
    for (let r: i32 = 0; r < nRated; r++) {
      const rowH = <usize>r * <usize>nVars;
      let jhDx: f64 = 0.0;
      for (let v: i32 = 0; v < nVars; v++) {
        jhDx += load<f64>(jhPtr + ((rowH + <usize>v) << 3)) * load<f64>(kktSolPtr + (<usize>v << 3));
      }
      const sr = Math.max(1e-12, load<f64>(sPtr + (<usize>r << 3)));
      const nur = Math.max(1e-12, load<f64>(nuPtr + (<usize>r << 3)));
      const ds = -load<f64>(ineqResPtr + (<usize>r << 3)) - jhDx;
      const dnu = -(sr * nur - mu + nur * ds) / sr;
      store<f64>(dsPtr + (<usize>r << 3), ds);
      store<f64>(dnuPtr + (<usize>r << 3), dnu);
      if (ds < 0.0) {
        const cand = (-safeTau * sr) / ds;
        if (cand < alphaP) alphaP = cand;
      }
      if (dnu < 0.0) {
        const cand = (-safeTau * nur) / dnu;
        if (cand < alphaD) alphaD = cand;
      }
    }
  }

  alphaP = clamp01(alphaP);
  alphaD = clamp01(alphaD);

  // 7. Apply primal & dual updates in place
  for (let v: i32 = 0; v < nVars; v++) {
    const lb = xLBPtr != 0 ? load<f64>(xLBPtr + (<usize>v << 3)) : -1e20;
    const ub = xUBPtr != 0 ? load<f64>(xUBPtr + (<usize>v << 3)) : 1e20;
    if (ub - lb <= 1e-12) {
      store<f64>(xPtr + (<usize>v << 3), lb);
      continue;
    }
    let nx = load<f64>(xPtr + (<usize>v << 3)) + alphaP * load<f64>(kktSolPtr + (<usize>v << 3));
    if (lb > -1e15 && nx <= lb) nx = lb + 1e-10;
    if (ub < 1e15 && nx >= ub) nx = ub - 1e-10;
    store<f64>(xPtr + (<usize>v << 3), nx);

    if (zLPtr != 0 && lb > -1e15) {
      const nzl = Math.max(1e-12, load<f64>(zLPtr + (<usize>v << 3)) + alphaD * load<f64>(dzLPtr + (<usize>v << 3)));
      store<f64>(zLPtr + (<usize>v << 3), nzl);
    }
    if (zUPtr != 0 && ub < 1e15) {
      const nzu = Math.max(1e-12, load<f64>(zUPtr + (<usize>v << 3)) + alphaD * load<f64>(dzUPtr + (<usize>v << 3)));
      store<f64>(zUPtr + (<usize>v << 3), nzu);
    }
  }

  for (let e: i32 = 0; e < nEq; e++) {
    const lOff = lamPtr + (<usize>e << 3);
    store<f64>(lOff, load<f64>(lOff) + alphaD * load<f64>(kktSolPtr + (<usize>(nVars + e) << 3)));
  }

  if (hasIneq) {
    for (let r: i32 = 0; r < nRated; r++) {
      const ns = Math.max(1e-12, load<f64>(sPtr + (<usize>r << 3)) + alphaP * load<f64>(dsPtr + (<usize>r << 3)));
      const nnu = Math.max(1e-12, load<f64>(nuPtr + (<usize>r << 3)) + alphaD * load<f64>(dnuPtr + (<usize>r << 3)));
      store<f64>(sPtr + (<usize>r << 3), ns);
      store<f64>(nuPtr + (<usize>r << 3), nnu);
    }
  }

  if (outDiagPtr != 0) {
    store<f64>(outDiagPtr, kktInf);
    store<f64>(outDiagPtr + 8, eqInf);
    store<f64>(outDiagPtr + 16, ineqInf);
    store<f64>(outDiagPtr + 24, compGap);
    store<f64>(outDiagPtr + 32, alphaP);
    store<f64>(outDiagPtr + 40, alphaD);
  }

  if (dsPtr != 0) heap.free(dsPtr);
  if (dnuPtr != 0) heap.free(dnuPtr);
  if (dzLPtr != 0) heap.free(dzLPtr);
  if (dzUPtr != 0) heap.free(dzUPtr);
  if (ineqResPtr != 0) heap.free(ineqResPtr);
  if (jhPtr != 0) heap.free(jhPtr);
  heap.free(pCalcPtr);
  heap.free(qCalcPtr);
  heap.free(eqResPtr);
  heap.free(gradFPtr);
  heap.free(dualResPtr);
  heap.free(jgPtr);
  heap.free(kktMatPtr);
  heap.free(kktRhsPtr);
  heap.free(kktSolPtr);

  return 1;
}


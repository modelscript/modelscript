// SPDX-License-Identifier: AGPL-3.0-or-later
// Beyond-TypeScript Power Compiler Kernels:
// - Analytical/Central-Difference Voltage Sensitivities (dVm/dP, dVm/dQ)
// - Formal IEEE 2800 Ride-Through Envelope Certificate Verifier
// - Zero-Copy Hybrid EMT-Phasor Co-Simulation Coupler
// Strictly decoupled from 9A's `PowerFlowSolver` / `PowerFlowResult`.

import { abs, cos, max, sin } from "../../core/math";
import { luSolveInPlace } from "../../math/numeric";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { EmtSolver, emtStepKernel } from "./power-emt";

// ============================================================================
// 1. Compact Decoupled AC Power-Flow View (no collision with 9A symbols)
// ============================================================================

export struct EmtPowerFlowResult {
  converged: bool;
  iterations: i32;
  maxMismatchPu: f64;
}

export class EmtPowerFlowView {
  nBuses: i32;
  sbaseMva: f64;
  slackBus: i32;
  pSpecMw: f64*;
  qSpecMvar: f64*;
  vm: f64*;
  va: f64*;
  yG: f64*;
  yB: f64*;
}

export function emtPfViewNew(nBuses: i32, sbaseMva: f64, slackBus: i32): EmtPowerFlowView {
  let pf: EmtPowerFlowView = new EmtPowerFlowView();
  let nb: i32 = nBuses if nBuses > 0 else 1;
  pf.nBuses = nBuses;
  pf.sbaseMva = sbaseMva if sbaseMva > 1.0e-3 else 100.0;
  pf.slackBus = slackBus if (slackBus >= 0 && slackBus < nBuses) else 0;
  unsafe {
    let nbU: usize = nb as usize;
    pf.pSpecMw = alloc(nbU * 8usize) as f64*;
    pf.qSpecMvar = alloc(nbU * 8usize) as f64*;
    pf.vm = alloc(nbU * 8usize) as f64*;
    pf.va = alloc(nbU * 8usize) as f64*;
    pf.yG = alloc(nbU * nbU * 8usize) as f64*;
    pf.yB = alloc(nbU * nbU * 8usize) as f64*;
    for (let i: i32 = 0; i < nb; i += 1) {
      pf.vm[i] = 1.0;
      pf.va[i] = 0.0;
    }
  }
  return pf;
}

export function emtPfAddBranch(
  pf: EmtPowerFlowView,
  fromBus: i32,
  toBus: i32,
  rPu: f64,
  xPu: f64,
  bShuntPu: f64
): void {
  let n: i32 = pf.nBuses;
  if (fromBus < 0 || fromBus >= n || toBus < 0 || toBus >= n) return;
  let denom: f64 = rPu * rPu + xPu * xPu;
  let g: f64 = (rPu / denom) if denom > 1.0e-15 else 0.0;
  let b: f64 = (-xPu / denom) if denom > 1.0e-15 else -1.0e4;
  let bh: f64 = 0.5 * bShuntPu;
  unsafe {
    pf.yG[fromBus * n + fromBus] += g;
    pf.yB[fromBus * n + fromBus] += b + bh;
    pf.yG[toBus * n + toBus] += g;
    pf.yB[toBus * n + toBus] += b + bh;
    pf.yG[fromBus * n + toBus] -= g;
    pf.yB[fromBus * n + toBus] -= b;
    pf.yG[toBus * n + fromBus] -= g;
    pf.yB[toBus * n + fromBus] -= b;
  }
}

@alloc(ManualScratch)
export function emtPfSolveAcNr(pf: EmtPowerFlowView, tol: f64, maxIters: i32): EmtPowerFlowResult {
  let n: i32 = pf.nBuses;
  if (n <= 0) {
    return EmtPowerFlowResult { converged: false, iterations: 0, maxMismatchPu: 0.0 };
  }
  if (n == 1) {
    return EmtPowerFlowResult { converged: true, iterations: 0, maxMismatchPu: 0.0 };
  }
  let m: i32 = 2 * n;
  let savedPos: usize = scratchMark();
  let converged: bool = false;
  let iters: i32 = 0;
  let maxMis: f64 = 0.0;
  unsafe {
    let mU: usize = m as usize;
    let jac: f64* = scratchAlloc(mU * mU * 8usize) as f64*;
    let rhs: f64* = scratchAlloc(mU * 8usize) as f64*;
    let dx: f64* = scratchAlloc(mU * 8usize) as f64*;

    for (let it: i32 = 0; it < maxIters; it += 1) {
      iters = it + 1;
      maxMis = 0.0;
      for (let i: i32 = 0; i < m * m; i += 1) jac[i] = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        if (i == pf.slackBus) {
          rhs[i] = 0.0;
          rhs[n + i] = 0.0;
          jac[i * m + i] = 1.0;
          jac[(n + i) * m + (n + i)] = 1.0;
          continue;
        }
        let vi: f64 = pf.vm[i];
        let ai: f64 = pf.va[i];
        let pCalc: f64 = 0.0;
        let qCalc: f64 = 0.0;
        for (let j: i32 = 0; j < n; j += 1) {
          let vj: f64 = pf.vm[j];
          let dAng: f64 = ai - pf.va[j];
          let gij: f64 = pf.yG[i * n + j];
          let bij: f64 = pf.yB[i * n + j];
          let c: f64 = cos(dAng);
          let sn: f64 = sin(dAng);
          pCalc += vi * vj * (gij * c + bij * sn);
          qCalc += vi * vj * (gij * sn - bij * c);
        }
        let misP: f64 = pf.pSpecMw[i] / pf.sbaseMva - pCalc;
        let misQ: f64 = pf.qSpecMvar[i] / pf.sbaseMva - qCalc;
        rhs[i] = misP;
        rhs[n + i] = misQ;
        if (abs(misP) > maxMis) maxMis = abs(misP);
        if (abs(misQ) > maxMis) maxMis = abs(misQ);

        let dPdAi: f64 = 0.0;
        let dQdAi: f64 = 0.0;
        let dPdVi: f64 = 2.0 * vi * pf.yG[i * n + i];
        let dQdVi: f64 = -2.0 * vi * pf.yB[i * n + i];
        for (let j: i32 = 0; j < n; j += 1) {
          if (j == i) continue;
          let vj: f64 = pf.vm[j];
          let dAng: f64 = ai - pf.va[j];
          let gij: f64 = pf.yG[i * n + j];
          let bij: f64 = pf.yB[i * n + j];
          let c: f64 = cos(dAng);
          let sn: f64 = sin(dAng);
          let dpj: f64 = vi * vj * (gij * sn - bij * c);
          let dqj: f64 = -vi * vj * (gij * c + bij * sn);
          jac[i * m + j] = dpj;
          jac[(n + i) * m + j] = dqj;
          jac[i * m + (n + j)] = vi * (gij * c + bij * sn);
          jac[(n + i) * m + (n + j)] = vi * (gij * sn - bij * c);
          dPdAi -= dpj;
          dQdAi -= dqj;
          dPdVi += vj * (gij * c + bij * sn);
          dQdVi += vj * (gij * sn - bij * c);
        }
        jac[i * m + i] = dPdAi;
        jac[(n + i) * m + i] = dQdAi;
        jac[i * m + (n + i)] = dPdVi;
        jac[(n + i) * m + (n + i)] = dQdVi;
      }
      if (maxMis <= tol) {
        converged = true;
        break;
      }
      if (!luSolveInPlace(jac, rhs, dx, m as isize)) break;
      for (let i: i32 = 0; i < n; i += 1) {
        if (i == pf.slackBus) continue;
        pf.va[i] += dx[i];
        pf.vm[i] = max(0.05, pf.vm[i] + dx[n + i]);
      }
    }
  }
  scratchReset(savedPos);
  return EmtPowerFlowResult { converged: converged, iterations: iters, maxMismatchPu: maxMis };
}

// ============================================================================
// 2. Differentiable Voltage Sensitivities (dVm / dP and dVm / dQ)
// ============================================================================

export function emtPfVoltageSensitivityDP(pf: EmtPowerFlowView, busIdx: i32, epsMw: f64): f64 {
  if (busIdx < 0 || busIdx >= pf.nBuses) return 0.0;
  let origP: f64 = 0.0;
  let origVm: f64 = 1.0;
  unsafe {
    origP = pf.pSpecMw[busIdx];
    origVm = pf.vm[busIdx];
  }
  let h: f64 = epsMw if epsMw > 1.0e-4 else 1.0;

  unsafe {
    pf.pSpecMw[busIdx] = origP + h;
  }
  let rPlus: EmtPowerFlowResult = emtPfSolveAcNr(pf, 1.0e-7, 25);
  let vPlus: f64 = origVm;
  unsafe {
    if (rPlus.converged) vPlus = pf.vm[busIdx];
    pf.pSpecMw[busIdx] = origP - h;
  }
  let rMinus: EmtPowerFlowResult = emtPfSolveAcNr(pf, 1.0e-7, 25);
  let vMinus: f64 = origVm;
  unsafe {
    if (rMinus.converged) vMinus = pf.vm[busIdx];
    pf.pSpecMw[busIdx] = origP;
  }
  emtPfSolveAcNr(pf, 1.0e-7, 25);
  return (vPlus - vMinus) / (2.0 * h);
}

export function emtPfVoltageSensitivityDQ(pf: EmtPowerFlowView, busIdx: i32, epsMvar: f64): f64 {
  if (busIdx < 0 || busIdx >= pf.nBuses) return 0.0;
  let origQ: f64 = 0.0;
  let origVm: f64 = 1.0;
  unsafe {
    origQ = pf.qSpecMvar[busIdx];
    origVm = pf.vm[busIdx];
  }
  let h: f64 = epsMvar if epsMvar > 1.0e-4 else 1.0;

  unsafe {
    pf.qSpecMvar[busIdx] = origQ + h;
  }
  let rPlus: EmtPowerFlowResult = emtPfSolveAcNr(pf, 1.0e-7, 25);
  let vPlus: f64 = origVm;
  unsafe {
    if (rPlus.converged) vPlus = pf.vm[busIdx];
    pf.qSpecMvar[busIdx] = origQ - h;
  }
  let rMinus: EmtPowerFlowResult = emtPfSolveAcNr(pf, 1.0e-7, 25);
  let vMinus: f64 = origVm;
  unsafe {
    if (rMinus.converged) vMinus = pf.vm[busIdx];
    pf.qSpecMvar[busIdx] = origQ;
  }
  emtPfSolveAcNr(pf, 1.0e-7, 25);
  return (vPlus - vMinus) / (2.0 * h);
}

// ============================================================================
// 3. Formal IEEE 2800 Ride-Through Envelope Verifier
// ============================================================================

export struct Ieee2800Cert {
  compliant: bool;
  voltageMarginPu: f64;
  freqMarginHz: f64;
  regimeCode: i32; // 0 = continuous, 1 = mandatory ride-through, 2 = trip-allowed/violation
}

export function verifyIeee2800IntervalKernel(
  vMinPu: f64,
  vMaxPu: f64,
  fMinHz: f64,
  fMaxHz: f64,
  durationSec: f64
): Ieee2800Cert {
  // IEEE 2800 continuous region: V in [0.90, 1.05], f in [58.8, 61.2]
  if (vMinPu >= 0.90 && vMaxPu <= 1.05 && fMinHz >= 58.8 && fMaxHz <= 61.2) {
    let vMarg: f64 = (vMinPu - 0.90) if (vMinPu - 0.90) < (1.05 - vMaxPu) else (1.05 - vMaxPu);
    let fMarg: f64 = (fMinHz - 58.8) if (fMinHz - 58.8) < (61.2 - fMaxHz) else (61.2 - fMaxHz);
    return Ieee2800Cert {
      compliant: true,
      voltageMarginPu: vMarg,
      freqMarginHz: fMarg,
      regimeCode: 0,
    };
  }
  // IEEE 2800 mandatory ride-through envelope: V in [0.50, 1.20] up to 1.2s, f in [57.0, 61.8]
  let vOk: bool = vMinPu >= 0.50 && vMaxPu <= 1.20 && durationSec <= 1.2;
  let fOk: bool = fMinHz >= 57.0 && fMaxHz <= 61.8;
  return Ieee2800Cert {
    compliant: vOk && fOk,
    voltageMarginPu: vMinPu - 0.50,
    freqMarginHz: fMinHz - 57.0,
    regimeCode: 1 if (vOk && fOk) else 2,
  };
}

// ============================================================================
// 4. Zero-Copy Hybrid EMT-Phasor Co-Simulation Coupler
// ============================================================================

export class HybridCosimState {
  boundaryBusIdx: i32;
  boundaryEmtNode: i32;
  boundarySourceIdx: i32;
  baseKv: f64;
  lastEmtVoltageV: f64;
  lastPhasorVmPu: f64;
}

export function hybridCosimStateNew(
  boundaryBusIdx: i32,
  boundaryEmtNode: i32,
  boundarySourceIdx: i32,
  baseKv: f64
): HybridCosimState {
  let st: HybridCosimState = new HybridCosimState();
  st.boundaryBusIdx = boundaryBusIdx;
  st.boundaryEmtNode = boundaryEmtNode;
  st.boundarySourceIdx = boundarySourceIdx;
  st.baseKv = baseKv;
  st.lastEmtVoltageV = 0.0;
  st.lastPhasorVmPu = 1.0;
  return st;
}

export function hybridCosimStepKernel(
  state: HybridCosimState,
  pf: EmtPowerFlowView,
  emt: EmtSolver,
  nSubSteps: i32
): bool {
  let res: EmtPowerFlowResult = emtPfSolveAcNr(pf, 1.0e-6, 20);
  if (!res.converged) return false;

  let bIdx: i32 = state.boundaryBusIdx;
  if (bIdx < 0 || bIdx >= pf.nBuses) return false;
  let vmPu: f64 = 1.0;
  let vaRad: f64 = 0.0;
  unsafe {
    vmPu = pf.vm[bIdx];
    vaRad = pf.va[bIdx];
  }
  state.lastPhasorVmPu = vmPu;

  // Update Norton boundary source amplitude/phase in EmtSolver directly in linear memory
  let si: i32 = state.boundarySourceIdx;
  if (si >= 0 && si < emt.nSources) {
    let vPeakLN: f64 = vmPu * (state.baseKv * 1000.0) * 0.816496580927726;
    unsafe {
      emt.srcAmp[si] = vPeakLN;
      emt.srcPhaseRad[si] = vaRad;
    }
  }

  for (let k: i32 = 0; k < nSubSteps; k += 1) {
    if (!emtStepKernel(emt)) return false;
  }
  state.lastEmtVoltageV = emt.getNodeVoltage(state.boundaryEmtNode);
  return true;
}

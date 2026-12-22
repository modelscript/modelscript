// SPDX-License-Identifier: AGPL-3.0-or-later
// Decoupled Hybrid RMS-EMT Co-Simulation Coupler.
// Links a compact implicit-trapezoidal nodal RMS DAE view (`EmtRmsDaeView`) with Dommel
// companion-circuit EMT (`EmtSolver`) via Norton boundary projection & guarded DFT P/Q feedback.
// Strictly decoupled from 9A's `RmsDaeSystem` / `PowerFlowSolver`.

import { PI, TAU, abs, cos, isFinite, max, sin, sqrt } from "../../core/math";
import { luSolveInPlace } from "../../math/numeric";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { EmtSolver, emtFactorSystemKernel, emtStepKernel } from "./power-emt";
import { emtInitSteadyStateKernel } from "./power-emt-ext";

const SQRT_2_OVER_3: f64 = 0.816496580927726;
const INV_SQRT_3: f64 = 0.5773502691896257;
const INV_SQRT_2: f64 = 0.7071067811865475;

// ============================================================================
// 1. Compact Decoupled RMS DAE View (no dependency on 9A's power-rms-dae.ms)
// ============================================================================

export class EmtRmsEvent {
  timeSec: f64;
  busIdx: i32;
  deltaG: f64;
  deltaB: f64;
  applied: i32;
}

export class EmtRmsDaeView {
  nBuses: i32;
  nEvents: i32;
  capEvents: i32;
  omegaBase: f64;
  sbase: f64;
  slackBus: i32;
  y: f64*; // [0..nBuses) angles rad, [nBuses..2*nBuses) magnitudes pu
  pGen: f64*;
  qGen: f64*;
  busLoadG: f64*;
  busLoadB: f64*;
  yG: f64*; // dense n x n nodal conductance matrix
  yB: f64*; // dense n x n nodal susceptance matrix
  evTime: f64*;
  evBus: i32*;
  evDeltaG: f64*;
  evDeltaB: f64*;
  evApplied: i32*;
}

export function emtRmsDaeViewNew(
  nBuses: i32,
  maxEvents: i32,
  sbase: f64,
  freqHz: f64,
  slackBus: i32
): EmtRmsDaeView {
  let r: EmtRmsDaeView = new EmtRmsDaeView();
  let nb: i32 = nBuses if nBuses > 0 else 1;
  let ce: i32 = maxEvents if maxEvents > 0 else 1;
  r.nBuses = nBuses;
  r.nEvents = 0;
  r.capEvents = ce;
  r.omegaBase = TAU * (freqHz if freqHz > 1.0 else 60.0);
  r.sbase = sbase if sbase > 1.0e-3 else 100.0;
  r.slackBus = slackBus if (slackBus >= 0 && slackBus < nBuses) else 0;
  unsafe {
    let nbU: usize = nb as usize;
    let ceU: usize = ce as usize;
    r.y = alloc(2usize * nbU * 8usize) as f64*;
    r.pGen = alloc(nbU * 8usize) as f64*;
    r.qGen = alloc(nbU * 8usize) as f64*;
    r.busLoadG = alloc(nbU * 8usize) as f64*;
    r.busLoadB = alloc(nbU * 8usize) as f64*;
    r.yG = alloc(nbU * nbU * 8usize) as f64*;
    r.yB = alloc(nbU * nbU * 8usize) as f64*;
    r.evTime = alloc(ceU * 8usize) as f64*;
    r.evBus = alloc(ceU * 4usize) as i32*;
    r.evDeltaG = alloc(ceU * 8usize) as f64*;
    r.evDeltaB = alloc(ceU * 8usize) as f64*;
    r.evApplied = alloc(ceU * 4usize) as i32*;
    for (let i: i32 = 0; i < nb; i += 1) {
      r.y[i] = 0.0;
      r.y[nb + i] = 1.0;
    }
  }
  return r;
}

export function emtRmsDaeAddBranch(
  rms: EmtRmsDaeView,
  fromBus: i32,
  toBus: i32,
  rPu: f64,
  xPu: f64,
  bShuntPu: f64
): void {
  let n: i32 = rms.nBuses;
  if (fromBus < 0 || fromBus >= n || toBus < 0 || toBus >= n) return;
  let denom: f64 = rPu * rPu + xPu * xPu;
  let g: f64 = (rPu / denom) if denom > 1.0e-15 else 0.0;
  let b: f64 = (-xPu / denom) if denom > 1.0e-15 else -1.0e4;
  let bh: f64 = 0.5 * bShuntPu;
  unsafe {
    rms.yG[fromBus * n + fromBus] += g;
    rms.yB[fromBus * n + fromBus] += b + bh;
    rms.yG[toBus * n + toBus] += g;
    rms.yB[toBus * n + toBus] += b + bh;
    rms.yG[fromBus * n + toBus] -= g;
    rms.yB[fromBus * n + toBus] -= b;
    rms.yG[toBus * n + fromBus] -= g;
    rms.yB[toBus * n + fromBus] -= b;
  }
}

export function emtRmsDaeSetBusLoad(rms: EmtRmsDaeView, busIdx: i32, gPu: f64, bPu: f64): void {
  if (busIdx < 0 || busIdx >= rms.nBuses) return;
  unsafe {
    rms.busLoadG[busIdx] = gPu;
    rms.busLoadB[busIdx] = bPu;
  }
}

export function emtRmsDaeSetBusGen(rms: EmtRmsDaeView, busIdx: i32, pPu: f64, qPu: f64): void {
  if (busIdx < 0 || busIdx >= rms.nBuses) return;
  unsafe {
    rms.pGen[busIdx] = pPu;
    rms.qGen[busIdx] = qPu;
  }
}

export function emtRmsDaeAddEvent(
  rms: EmtRmsDaeView,
  timeSec: f64,
  busIdx: i32,
  deltaG: f64,
  deltaB: f64
): i32 {
  let idx: i32 = rms.nEvents;
  if (idx >= rms.capEvents) return -1;
  rms.nEvents = idx + 1;
  unsafe {
    rms.evTime[idx] = timeSec;
    rms.evBus[idx] = busIdx;
    rms.evDeltaG[idx] = deltaG;
    rms.evDeltaB[idx] = deltaB;
    rms.evApplied[idx] = 0;
  }
  return idx;
}

// Solves steady-state nodal AC power balance for non-slack buses using Newton-Raphson.
@alloc(ManualScratch)
function emtRmsDaeSolvePowerBalance(rms: EmtRmsDaeView, tol: f64, maxIters: i32): f64 {
  let n: i32 = rms.nBuses;
  if (n <= 1) return 0.0;
  let m: i32 = 2 * n;
  let savedPos: usize = scratchMark();
  let maxMis: f64 = 0.0;
  unsafe {
    let mU: usize = m as usize;
    let jac: f64* = scratchAlloc(mU * mU * 8usize) as f64*;
    let rhs: f64* = scratchAlloc(mU * 8usize) as f64*;
    let dx: f64* = scratchAlloc(mU * 8usize) as f64*;

    for (let it: i32 = 0; it < maxIters; it += 1) {
      maxMis = 0.0;
      for (let i: i32 = 0; i < m * m; i += 1) jac[i] = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        if (i == rms.slackBus) {
          rhs[i] = 0.0;
          rhs[n + i] = 0.0;
          jac[i * m + i] = 1.0;
          jac[(n + i) * m + (n + i)] = 1.0;
          continue;
        }
        let vi: f64 = rms.y[n + i];
        let ai: f64 = rms.y[i];
        let pCalc: f64 = vi * vi * rms.busLoadG[i];
        let qCalc: f64 = -vi * vi * rms.busLoadB[i];
        for (let j: i32 = 0; j < n; j += 1) {
          let vj: f64 = rms.y[n + j];
          let dAng: f64 = ai - rms.y[j];
          let gij: f64 = rms.yG[i * n + j];
          let bij: f64 = rms.yB[i * n + j];
          let c: f64 = cos(dAng);
          let sn: f64 = sin(dAng);
          pCalc += vi * vj * (gij * c + bij * sn);
          qCalc += vi * vj * (gij * sn - bij * c);
        }
        let misP: f64 = rms.pGen[i] - pCalc;
        let misQ: f64 = rms.qGen[i] - qCalc;
        rhs[i] = misP;
        rhs[n + i] = misQ;
        if (abs(misP) > maxMis) maxMis = abs(misP);
        if (abs(misQ) > maxMis) maxMis = abs(misQ);

        // Build Jacobian row analytically
        let gii: f64 = rms.yG[i * n + i] + rms.busLoadG[i];
        let bii: f64 = rms.yB[i * n + i] + rms.busLoadB[i];
        let dPdAi: f64 = 0.0;
        let dQdAi: f64 = 0.0;
        let dPdVi: f64 = 2.0 * vi * gii;
        let dQdVi: f64 = -2.0 * vi * bii;
        for (let j: i32 = 0; j < n; j += 1) {
          if (j == i) continue;
          let vj: f64 = rms.y[n + j];
          let dAng: f64 = ai - rms.y[j];
          let gij: f64 = rms.yG[i * n + j];
          let bij: f64 = rms.yB[i * n + j];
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
      if (maxMis < tol) break;
      if (!luSolveInPlace(jac, rhs, dx, m as isize)) break;
      for (let i: i32 = 0; i < n; i += 1) {
        if (i == rms.slackBus) continue;
        rms.y[i] += dx[i];
        let vNew: f64 = rms.y[n + i] + dx[n + i];
        rms.y[n + i] = max(0.05, vNew);
      }
    }
  }
  scratchReset(savedPos);
  return maxMis;
}

export function emtRmsDaeInit(rms: EmtRmsDaeView): f64 {
  return emtRmsDaeSolvePowerBalance(rms, 1.0e-10, 30);
}

export function emtRmsDaeApplyEvent(rms: EmtRmsDaeView, evIdx: i32): bool {
  if (evIdx < 0 || evIdx >= rms.nEvents) return false;
  unsafe {
    if (rms.evApplied[evIdx] != 0) return true;
    let b: i32 = rms.evBus[evIdx];
    if (b >= 0 && b < rms.nBuses) {
      rms.busLoadG[b] += rms.evDeltaG[evIdx];
      rms.busLoadB[b] += rms.evDeltaB[evIdx];
    }
    rms.evApplied[evIdx] = 1;
  }
  emtRmsDaeSolvePowerBalance(rms, 1.0e-9, 25);
  return true;
}

export function emtRmsDaeStepTrap(rms: EmtRmsDaeView, dt: f64): bool {
  if (dt <= 0.0) return false;
  let res: f64 = emtRmsDaeSolvePowerBalance(rms, 1.0e-9, 20);
  return isFinite(res);
}

// ============================================================================
// 2. Hybrid RMS-EMT Co-Simulation Coupler
// ============================================================================

export class HybridRmsEmtSystem {
  rms: EmtRmsDaeView;
  emt: EmtSolver;
  boundaryBusIdx: i32;
  boundaryEmtNode: i32;
  boundarySrcIdx: i32;
  baseKv: f64;
  dtRms: f64;
  dtEmt: f64;
  tNow: f64;
  subSteps: i32;
  lastEmtPeakV: f64;
  lastEmtRmsV: f64;
  lastRmsVmPu: f64;
  lastRmsVaRad: f64;
  lastFeedP: f64;
  lastFeedQ: f64;

  winSteps: i32;
  ringCap: i32;
  ringHead: i32;
  ringCount: i32;
  hasBaseline: i32;
  vBoundRing: f64*;
  vSrcRing: f64*;
  iNortonRing: f64*;
  tRing: f64*;
  freqHz: f64;
  baseRmsLoadG: f64;
  baseRmsLoadB: f64;
  baseEmtG: f64;
  baseEmtB: f64;
  filtDeltaG: f64;
  filtDeltaB: f64;
  appliedDeltaG: f64;
  appliedDeltaB: f64;
}

export function hybridRmsEmtNew(
  rms: EmtRmsDaeView,
  emt: EmtSolver,
  boundaryBusIdx: i32,
  boundaryEmtNode: i32,
  boundarySrcIdx: i32,
  baseKv: f64,
  dtRms: f64,
  dtEmt: f64
): HybridRmsEmtSystem {
  let sys: HybridRmsEmtSystem = new HybridRmsEmtSystem();
  let dtRmsUse: f64 = dtRms if dtRms > 1.0e-6 else 0.005;
  let dtEmtUse: f64 = dtEmt if dtEmt > 1.0e-9 else (emt.dt if emt.dt > 1.0e-9 else 5.0e-5);
  let subSteps: i32 = ((dtRmsUse / dtEmtUse) + 0.5) as i32;
  if (subSteps < 1) subSteps = 1;

  let freqHz: f64 = 60.0;
  unsafe {
    if (boundarySrcIdx >= 0 && boundarySrcIdx < emt.nSources && emt.srcFreqHz[boundarySrcIdx] > 1.0) {
      freqHz = emt.srcFreqHz[boundarySrcIdx];
    } else if (rms.omegaBase > 1.0) {
      freqHz = rms.omegaBase / TAU;
    }
  }

  let winSteps: i32 = ((1.0 / (freqHz * dtEmtUse)) + 0.5) as i32;
  if (winSteps < 8) winSteps = 8;
  if (winSteps > 2048) winSteps = 2048;
  let ringCap: i32 = winSteps + 4;

  sys.rms = rms;
  sys.emt = emt;
  sys.boundaryBusIdx = boundaryBusIdx;
  sys.boundaryEmtNode = boundaryEmtNode;
  sys.boundarySrcIdx = boundarySrcIdx;
  sys.baseKv = baseKv if baseKv > 1.0e-3 else 230.0;
  sys.dtRms = dtRmsUse;
  sys.dtEmt = dtEmtUse;
  sys.tNow = 0.0;
  sys.subSteps = subSteps;
  sys.lastEmtPeakV = 0.0;
  sys.lastEmtRmsV = 0.0;
  sys.lastRmsVmPu = 1.0;
  sys.lastRmsVaRad = 0.0;
  sys.lastFeedP = 0.0;
  sys.lastFeedQ = 0.0;

  sys.winSteps = winSteps;
  sys.ringCap = ringCap;
  sys.ringHead = 0;
  sys.ringCount = 0;
  sys.hasBaseline = 0;
  unsafe {
    let rcU: usize = ringCap as usize;
    sys.vBoundRing = alloc(rcU * 8usize) as f64*;
    sys.vSrcRing = alloc(rcU * 8usize) as f64*;
    sys.iNortonRing = alloc(rcU * 8usize) as f64*;
    sys.tRing = alloc(rcU * 8usize) as f64*;
  }
  sys.freqHz = freqHz;
  sys.baseRmsLoadG = 0.0;
  sys.baseRmsLoadB = 0.0;
  sys.baseEmtG = 0.0;
  sys.baseEmtB = 0.0;
  sys.filtDeltaG = 0.0;
  sys.filtDeltaB = 0.0;
  sys.appliedDeltaG = 0.0;
  sys.appliedDeltaB = 0.0;
  return sys;
}

export function hybridRmsEmtInit(sys: HybridRmsEmtSystem): f64 {
  let rms: EmtRmsDaeView = sys.rms;
  let emt: EmtSolver = sys.emt;

  let initRes: f64 = emtRmsDaeInit(rms);
  sys.tNow = 0.0;
  sys.ringHead = 0;
  sys.ringCount = 0;
  sys.hasBaseline = 0;
  sys.baseEmtG = 0.0;
  sys.baseEmtB = 0.0;
  sys.filtDeltaG = 0.0;
  sys.filtDeltaB = 0.0;
  sys.appliedDeltaG = 0.0;
  sys.appliedDeltaB = 0.0;
  sys.lastFeedP = 0.0;
  sys.lastFeedQ = 0.0;

  let b: i32 = sys.boundaryBusIdx;
  let nb: i32 = rms.nBuses;
  let fHz: f64 = (rms.omegaBase / TAU) if rms.omegaBase > 1.0 else 60.0;
  let vmPu: f64 = 1.0;
  let vaRad: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < sys.ringCap; i += 1) {
      sys.vBoundRing[i] = 0.0;
      sys.vSrcRing[i] = 0.0;
      sys.iNortonRing[i] = 0.0;
      sys.tRing[i] = 0.0;
    }
    if (b >= 0 && b < nb) {
      vmPu = rms.y[nb + b];
      vaRad = rms.y[b];
      sys.baseRmsLoadG = rms.busLoadG[b];
      sys.baseRmsLoadB = rms.busLoadB[b];
    }
    sys.lastRmsVmPu = vmPu;
    sys.lastRmsVaRad = vaRad;

    let si: i32 = sys.boundarySrcIdx;
    if (si >= 0 && si < emt.nSources) {
      emt.srcKind[si] = 1;
      if (emt.srcFreqHz[si] <= 1.0e-6) {
        emt.srcFreqHz[si] = fHz;
      } else {
        fHz = emt.srcFreqHz[si];
      }
      emt.srcAmp[si] = vmPu * sys.baseKv * SQRT_2_OVER_3;
      emt.srcPhaseRad[si] = vaRad;
    }
  }
  sys.freqHz = fHz;
  emt.time = 0.0;
  emt.stepCount = 0;
  emt.factored = false;
  emtFactorSystemKernel(emt);
  emtInitSteadyStateKernel(emt, fHz);

  unsafe {
    let bn: i32 = sys.boundaryEmtNode;
    let v0: f64 = abs(emt.vNode[bn]) if (bn >= 0 && bn < emt.nNodes) else 0.0;
    let vExpectedPeak: f64 = vmPu * sys.baseKv * SQRT_2_OVER_3;
    sys.lastEmtPeakV = max(v0, vExpectedPeak * 0.5) if v0 > 1.0e-6 else vExpectedPeak;
    sys.lastEmtRmsV = sys.lastEmtPeakV * INV_SQRT_2;
  }
  return initRes;
}

function applyDueRmsEvents(rms: EmtRmsDaeView, tCutoff: f64): bool {
  unsafe {
    for (let i: i32 = 0; i < rms.nEvents; i += 1) {
      if (rms.evApplied[i] == 0 && rms.evTime[i] <= tCutoff + 1.0e-12) {
        if (!emtRmsDaeApplyEvent(rms, i)) return false;
      }
    }
  }
  return true;
}

export function hybridRmsEmtStep(sys: HybridRmsEmtSystem): bool {
  let rms: EmtRmsDaeView = sys.rms;
  let emt: EmtSolver = sys.emt;
  let nb: i32 = rms.nBuses;
  let b: i32 = sys.boundaryBusIdx;
  let bn: i32 = sys.boundaryEmtNode;
  let si: i32 = sys.boundarySrcIdx;

  // 1. Apply any RMS events due at sys.tNow
  if (!applyDueRmsEvents(rms, sys.tNow)) return false;

  let vm0: f64 = 1.0;
  let va0: f64 = 0.0;
  unsafe {
    if (b >= 0 && b < nb) {
      vm0 = rms.y[nb + b];
      va0 = rms.y[b];
    }
  }

  // 2. Step RMS DAE by dtRms honoring sub-interval events
  let targetT: f64 = sys.tNow + sys.dtRms;
  let curT: f64 = sys.tNow;
  while (curT < targetT - 1.0e-12) {
    let tNext: f64 = targetT;
    unsafe {
      for (let i: i32 = 0; i < rms.nEvents; i += 1) {
        if (rms.evApplied[i] == 0 && rms.evTime[i] > curT + 1.0e-12 && rms.evTime[i] < tNext) {
          tNext = rms.evTime[i];
        }
      }
    }
    let h: f64 = tNext - curT;
    if (h <= 1.0e-12) break;
    if (!emtRmsDaeStepTrap(rms, h)) return false;
    curT += h;
    if (curT < targetT - 1.0e-12) {
      if (!applyDueRmsEvents(rms, curT)) return false;
    }
  }

  let vm1: f64 = 1.0;
  let va1: f64 = 0.0;
  unsafe {
    if (b >= 0 && b < nb) {
      vm1 = rms.y[nb + b];
      va1 = rms.y[b];
    }
  }

  let dVa: f64 = va1 - va0;
  while (dVa > PI) dVa -= TAU;
  while (dVa < -PI) dVa += TAU;

  // 3. Run subSteps of EmtSolver driven by interpolated boundary (Vm, Va)
  let nSub: i32 = sys.subSteps if sys.subSteps > 0 else 1;
  let srcNode: i32 = -1;
  let gInt: f64 = 0.0;
  let srcKind: i32 = 1;
  let srcFreq: f64 = sys.freqHz;
  unsafe {
    if (si >= 0 && si < emt.nSources) {
      srcNode = emt.srcNode[si];
      gInt = emt.srcGInt[si];
      srcKind = emt.srcKind[si];
      if (emt.srcFreqHz[si] > 1.0) srcFreq = emt.srcFreqHz[si];
    }
  }

  for (let k: i32 = 0; k < nSub; k += 1) {
    if (si >= 0 && si < emt.nSources) {
      let frac: f64 = ((k + 1) as f64) / (nSub as f64);
      let vmK: f64 = vm0 + frac * (vm1 - vm0);
      let vaK: f64 = va0 + frac * dVa;
      unsafe {
        emt.srcAmp[si] = vmK * sys.baseKv * SQRT_2_OVER_3;
        emt.srcPhaseRad[si] = vaK;
      }
    }
    if (!emtStepKernel(emt)) return false;

    unsafe {
      let vBound: f64 = emt.vNode[bn] if (bn >= 0 && bn < emt.nNodes) else 0.0;
      let vSrcTerm: f64 = emt.vNode[srcNode] if (srcNode >= 0 && srcNode < emt.nNodes) else vBound;
      let iNorton: f64 = 0.0;
      if (si >= 0 && si < emt.nSources) {
        let vSrcInst: f64 = emt.srcAmp[si];
        if (srcKind == 1) {
          vSrcInst = emt.srcAmp[si] * cos(TAU * srcFreq * emt.time + emt.srcPhaseRad[si]);
        } else if (srcKind == 2) {
          vSrcInst = emt.srcAmp[si] if emt.time > 0.0 else 0.0;
        }
        iNorton = (vSrcInst - vSrcTerm) * gInt;
      }
      let head: i32 = sys.ringHead;
      sys.vBoundRing[head] = vBound;
      sys.vSrcRing[head] = vSrcTerm;
      sys.iNortonRing[head] = iNorton;
      sys.tRing[head] = emt.time;
      sys.ringHead = (head + 1) % sys.ringCap;
      if (sys.ringCount < sys.winSteps) sys.ringCount += 1;
    }
  }

  // 4. Compute half-cycle RMS/peak and exact 2x2 least-squares DFT fundamental (P, Q)
  let cnt: i32 = sys.ringCount;
  let halfWin: i32 = sys.winSteps / 2;
  if (halfWin < 4) halfWin = 4;
  let pkCnt: i32 = cnt if cnt < halfWin else halfWin;

  let vPeak: f64 = 0.0;
  let sumVB2: f64 = 0.0;
  let omega: f64 = TAU * srcFreq;
  let m00: f64 = 0.0;
  let m01: f64 = 0.0;
  let m11: f64 = 0.0;
  let bv0: f64 = 0.0;
  let bv1: f64 = 0.0;
  let bi0: f64 = 0.0;
  let bi1: f64 = 0.0;
  unsafe {
    for (let m: i32 = 0; m < pkCnt; m += 1) {
      let idx: i32 = (sys.ringHead - 1 - m + sys.ringCap) % sys.ringCap;
      let vb: f64 = sys.vBoundRing[idx];
      let avb: f64 = abs(vb);
      if (avb > vPeak) vPeak = avb;
      sumVB2 += vb * vb;
    }
    for (let m: i32 = 0; m < cnt; m += 1) {
      let idx: i32 = (sys.ringHead - 1 - m + sys.ringCap) % sys.ringCap;
      let ang: f64 = omega * sys.tRing[idx];
      let cA: f64 = cos(ang);
      let sA: f64 = sin(ang);
      let vs: f64 = sys.vSrcRing[idx];
      let iN: f64 = sys.iNortonRing[idx];
      m00 += cA * cA;
      m01 += cA * sA;
      m11 += sA * sA;
      bv0 += vs * cA;
      bv1 += vs * sA;
      bi0 += iN * cA;
      bi1 += iN * sA;
    }
  }
  let vBoundRms: f64 = sqrt(sumVB2 / (pkCnt as f64)) if pkCnt > 0 else 0.0;

  let det: f64 = m00 * m11 - m01 * m01;
  let p1ph: f64 = 0.0;
  let q1ph: f64 = 0.0;
  let vSrcRms2: f64 = 0.0;
  if (det > 1.0e-9) {
    let invDet: f64 = 1.0 / det;
    let vRe: f64 = (m11 * bv0 - m01 * bv1) * invDet;
    let vIm: f64 = -(m00 * bv1 - m01 * bv0) * invDet;
    let iRe: f64 = (m11 * bi0 - m01 * bi1) * invDet;
    let iIm: f64 = -(m00 * bi1 - m01 * bi0) * invDet;
    p1ph = 0.5 * (vRe * iRe + vIm * iIm);
    q1ph = 0.5 * (vIm * iRe - vRe * iIm);
    vSrcRms2 = 0.5 * (vRe * vRe + vIm * vIm);
  }

  let sbase: f64 = rms.sbase if rms.sbase > 1.0e-3 else 100.0;
  let p3phPu: f64 = (3.0 * p1ph) / sbase;
  let q3phPu: f64 = (3.0 * q1ph) / sbase;

  sys.lastEmtPeakV = vPeak;
  sys.lastEmtRmsV = vBoundRms;
  sys.lastFeedP = p3phPu;
  sys.lastFeedQ = q3phPu;

  // 5. Feed guarded incremental boundary admittance delta back into RMS busLoadG/B
  let vBaseLnRms: f64 = sys.baseKv * INV_SQRT_3;
  let vSrcRmsPu2: f64 = (vSrcRms2 / (vBaseLnRms * vBaseLnRms)) if vBaseLnRms > 1.0e-6 else 1.0;
  if (vSrcRmsPu2 < 0.02) vSrcRmsPu2 = 0.02;

  if (cnt >= halfWin && det > 1.0e-9 && isFinite(p3phPu) && isFinite(q3phPu)) {
    let gEmt: f64 = p3phPu / vSrcRmsPu2;
    let bEmt: f64 = -q3phPu / vSrcRmsPu2;
    if (sys.hasBaseline == 0 && cnt >= sys.winSteps) {
      sys.baseEmtG = gEmt;
      sys.baseEmtB = bEmt;
      sys.hasBaseline = 1;
    } else if (sys.hasBaseline != 0 && b >= 0 && b < nb) {
      let rawDG: f64 = gEmt - sys.baseEmtG;
      let rawDB: f64 = bEmt - sys.baseEmtB;
      if (abs(rawDG) < 1.0e-7) rawDG = 0.0;
      if (abs(rawDB) < 1.0e-7) rawDB = 0.0;

      let alpha: f64 = 0.25;
      let nextDG: f64 = sys.filtDeltaG + alpha * (rawDG - sys.filtDeltaG);
      let nextDB: f64 = sys.filtDeltaB + alpha * (rawDB - sys.filtDeltaB);

      let maxDelta: f64 = max(0.5, 0.5 * (abs(sys.baseRmsLoadG) + abs(sys.baseRmsLoadB)));
      if (maxDelta > 2.0) maxDelta = 2.0;
      if (nextDG > maxDelta) nextDG = maxDelta;
      if (nextDG < -maxDelta) nextDG = -maxDelta;
      if (nextDB > maxDelta) nextDB = maxDelta;
      if (nextDB < -maxDelta) nextDB = -maxDelta;

      unsafe {
        let candG: f64 = rms.busLoadG[b] + (nextDG - sys.appliedDeltaG);
        if (candG < 0.0) {
          nextDG = sys.appliedDeltaG - rms.busLoadG[b];
          candG = 0.0;
        }
        rms.busLoadG[b] = candG;
        rms.busLoadB[b] += (nextDB - sys.appliedDeltaB);
      }
      sys.filtDeltaG = nextDG;
      sys.filtDeltaB = nextDB;
      sys.appliedDeltaG = nextDG;
      sys.appliedDeltaB = nextDB;
    }
  }

  // 6. Advance macro time and apply any RMS events aligned at targetT
  sys.tNow = targetT;
  if (!applyDueRmsEvents(rms, sys.tNow)) return false;
  unsafe {
    if (b >= 0 && b < nb) {
      sys.lastRmsVmPu = rms.y[nb + b];
      sys.lastRmsVaRad = rms.y[b];
    }
  }
  return true;
}

export function hybridRmsEmtRun(
  sys: HybridRmsEmtSystem,
  tEnd: f64,
  outT: f64*,
  outRmsVm: f64*,
  outEmtPeakV: f64*,
  maxPts: i32
): i32 {
  if (sys.dtRms <= 0.0 || tEnd < sys.tNow) return -1;
  let rms: EmtRmsDaeView = sys.rms;
  let nb: i32 = rms.nBuses;
  let b: i32 = sys.boundaryBusIdx;

  if (!applyDueRmsEvents(rms, sys.tNow)) return -1;
  unsafe {
    if (b >= 0 && b < nb) {
      sys.lastRmsVmPu = rms.y[nb + b];
      sys.lastRmsVaRad = rms.y[b];
    }
  }

  let ptCount: i32 = 0;
  unsafe {
    if (maxPts > 0) {
      if ((outT as usize) != 0) outT[0] = sys.tNow;
      if ((outRmsVm as usize) != 0) outRmsVm[0] = sys.lastRmsVmPu;
      if ((outEmtPeakV as usize) != 0) outEmtPeakV[0] = sys.lastEmtPeakV;
      ptCount = 1;
    }

    while (sys.tNow < tEnd - 1.0e-12) {
      if (!hybridRmsEmtStep(sys)) return -1;
      if (ptCount < maxPts) {
        if ((outT as usize) != 0) outT[ptCount] = sys.tNow;
        if ((outRmsVm as usize) != 0) outRmsVm[ptCount] = sys.lastRmsVmPu;
        if ((outEmtPeakV as usize) != 0) outEmtPeakV[ptCount] = sys.lastEmtPeakV;
        ptCount += 1;
      }
    }
  }
  return ptCount;
}

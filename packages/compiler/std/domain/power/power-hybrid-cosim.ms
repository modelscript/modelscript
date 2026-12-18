// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC End-to-End Hybrid RMS–EMT Co-Simulation Coupler.
// Links Implicit Trapezoidal RMS DAE (RmsDaeSystem) with Dommel Companion-Circuit
// EMT (EmtSolver) via Norton boundary source projection & guarded DFT P/Q feedback.

import { ScratchPool } from "../../alloc/scratch-pool";
import {
  cosF64,
  fabs,
  fmax,
  fmin,
  isFiniteF64,
  MATH_PI,
  MATH_TWO_PI,
  sinF64,
  sqrtF64,
} from "../../math/elementary";
import { EmtSolver, emtFactorSystemKernel, emtStepKernel } from "./power-systems";
import { emtInitSteadyStateKernel } from "./power-emt-ext";
import {
  RmsDaeEvent,
  RmsDaeSystem,
  rmsDaeApplyEvent,
  rmsDaeInitFromPowerFlow,
  rmsDaeStepTrap,
} from "./power-rms-dae";

const SQRT_2_OVER_3: f64 = 0.816496580927726;
const INV_SQRT_3: f64 = 0.5773502691896257;
const INV_SQRT_2: f64 = 0.7071067811865475;

export struct HybridRmsEmtSystem {
  rms: ptr<RmsDaeSystem>;
  emt: ptr<EmtSolver>;
  boundaryBusIdx: i32;
  boundaryEmtNode: i32;
  boundarySrcIdx: i32;
  _pad0: i32;
  baseKv: f64;
  dtRms: f64;
  dtEmt: f64;
  tNow: f64;
  subSteps: i32;
  _pad1: i32;
  lastEmtPeakV: f64;
  lastEmtRmsV: f64;
  lastRmsVmPu: f64;
  lastRmsVaRad: f64;
  lastFeedP: f64;
  lastFeedQ: f64;

  // Internal full/half-cycle window & guarded feedback state
  winSteps: i32;
  ringCap: i32;
  ringHead: i32;
  ringCount: i32;
  hasBaseline: i32;
  _pad2: i32;
  vBoundRing: ptr<f64>;
  vSrcRing: ptr<f64>;
  iNortonRing: ptr<f64>;
  tRing: ptr<f64>;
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
  pool: ptr<ScratchPool>,
  rms: ptr<RmsDaeSystem>,
  emt: ptr<EmtSolver>,
  boundaryBusIdx: i32,
  boundaryEmtNode: i32,
  boundarySrcIdx: i32,
  baseKv: f64,
  dtRms: f64,
  dtEmt: f64
): ptr<HybridRmsEmtSystem> {
  let sys: ptr<HybridRmsEmtSystem> = pool.allocBytes(sizeof(HybridRmsEmtSystem) as i32) as ptr<HybridRmsEmtSystem>;
  let dtRmsUse: f64 = dtRms if dtRms > 1.0e-6 else 0.005;
  let dtEmtUse: f64 = dtEmt if dtEmt > 1.0e-9 else (emt.dt if ((emt as usize) != 0 && emt.dt > 1.0e-9) else 5.0e-5);
  let subSteps: i32 = ((dtRmsUse / dtEmtUse) + 0.5) as i32;
  if (subSteps < 1) subSteps = 1;

  let freqHz: f64 = 60.0;
  if ((emt as usize) != 0 && boundarySrcIdx >= 0 && boundarySrcIdx < emt.nSources && emt.srcFreqHz[boundarySrcIdx] > 1.0) {
    freqHz = emt.srcFreqHz[boundarySrcIdx];
  } else if ((rms as usize) != 0 && rms.omegaBase > 1.0) {
    freqHz = rms.omegaBase / MATH_TWO_PI;
  }

  // Full 60 Hz cycle window rejects both DC offsets and 2*omega ripple
  let winSteps: i32 = ((1.0 / (freqHz * dtEmtUse)) + 0.5) as i32;
  if (winSteps < 8) winSteps = 8;
  if (winSteps > 2048) winSteps = 2048;
  let ringCap: i32 = winSteps + 4;

  sys.rms = rms;
  sys.emt = emt;
  sys.boundaryBusIdx = boundaryBusIdx;
  sys.boundaryEmtNode = boundaryEmtNode;
  sys.boundarySrcIdx = boundarySrcIdx;
  sys._pad0 = 0;
  sys.baseKv = baseKv if baseKv > 1.0e-3 else 230.0;
  sys.dtRms = dtRmsUse;
  sys.dtEmt = dtEmtUse;
  sys.tNow = 0.0;
  sys.subSteps = subSteps;
  sys._pad1 = 0;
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
  sys._pad2 = 0;
  sys.vBoundRing = pool.allocF64(ringCap);
  sys.vSrcRing = pool.allocF64(ringCap);
  sys.iNortonRing = pool.allocF64(ringCap);
  sys.tRing = pool.allocF64(ringCap);
  for (let i: i32 = 0; i < ringCap; i += 1) {
    sys.vBoundRing[i] = 0.0;
    sys.vSrcRing[i] = 0.0;
    sys.iNortonRing[i] = 0.0;
    sys.tRing[i] = 0.0;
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

export function hybridRmsEmtInit(sys: ptr<HybridRmsEmtSystem>, pool: ptr<ScratchPool>): f64 {
  if ((sys as usize) == 0 || (sys.rms as usize) == 0 || (sys.emt as usize) == 0) return -1.0;
  let rms: ptr<RmsDaeSystem> = sys.rms;
  let emt: ptr<EmtSolver> = sys.emt;

  let initRes: f64 = rmsDaeInitFromPowerFlow(rms, pool);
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
  for (let i: i32 = 0; i < sys.ringCap; i += 1) {
    sys.vBoundRing[i] = 0.0;
    sys.vSrcRing[i] = 0.0;
    sys.iNortonRing[i] = 0.0;
    sys.tRing[i] = 0.0;
  }

  let b: i32 = sys.boundaryBusIdx;
  let nb: i32 = rms.nBuses;
  let vmPu: f64 = rms.y[nb + b] if (b >= 0 && b < nb) else 1.0;
  let vaRad: f64 = rms.y[b] if (b >= 0 && b < nb) else 0.0;
  sys.lastRmsVmPu = vmPu;
  sys.lastRmsVaRad = vaRad;
  sys.baseRmsLoadG = rms.busLoadG[b] if (b >= 0 && b < nb) else 0.0;
  sys.baseRmsLoadB = rms.busLoadB[b] if (b >= 0 && b < nb) else 0.0;

  let fHz: f64 = (rms.omegaBase / MATH_TWO_PI) if rms.omegaBase > 1.0 else 60.0;
  let si: i32 = sys.boundarySrcIdx;
  if (si >= 0 && si < emt.nSources) {
    emt.srcKind[si] = 1;
    if (emt.srcFreqHz[si] <= 1.0e-6) {
      emt.srcFreqHz[si] = fHz;
    } else {
      fHz = emt.srcFreqHz[si];
    }
    // Line-to-neutral peak voltage in kV: Vm_pu * baseKv_LL * sqrt(2/3)
    emt.srcAmp[si] = vmPu * sys.baseKv * SQRT_2_OVER_3;
    emt.srcPhaseRad[si] = vaRad;
  }
  sys.freqHz = fHz;

  emt.time = 0.0;
  emt.stepCount = 0;
  emt.factored = false;
  emtFactorSystemKernel(emt);
  emtInitSteadyStateKernel(emt, pool, fHz);

  let bn: i32 = sys.boundaryEmtNode;
  let v0: f64 = fabs(emt.vNode[bn]) if (bn >= 0 && bn < emt.nNodes) else 0.0;
  let vExpectedPeak: f64 = vmPu * sys.baseKv * SQRT_2_OVER_3;
  sys.lastEmtPeakV = fmax(v0, vExpectedPeak * 0.5) if v0 > 1.0e-6 else vExpectedPeak;
  sys.lastEmtRmsV = sys.lastEmtPeakV * INV_SQRT_2;
  return initRes;
}

@no_gc
function applyDueRmsEvents(rms: ptr<RmsDaeSystem>, pool: ptr<ScratchPool>, tCutoff: f64): bool {
  for (let i: i32 = 0; i < rms.nEvents; i += 1) {
    let ev: ptr<RmsDaeEvent> = ((rms.events as usize) + ((i * (sizeof(RmsDaeEvent) as i32)) as usize)) as ptr<RmsDaeEvent>;
    if (ev.applied == 0 && ev.timeSec <= tCutoff + 1.0e-12) {
      if (!rmsDaeApplyEvent(rms, pool, i)) return false;
    }
  }
  return true;
}

export function hybridRmsEmtStep(sys: ptr<HybridRmsEmtSystem>, pool: ptr<ScratchPool>): bool {
  if ((sys as usize) == 0 || (sys.rms as usize) == 0 || (sys.emt as usize) == 0) return false;
  let rms: ptr<RmsDaeSystem> = sys.rms;
  let emt: ptr<EmtSolver> = sys.emt;
  let nb: i32 = rms.nBuses;
  let b: i32 = sys.boundaryBusIdx;
  let bn: i32 = sys.boundaryEmtNode;
  let si: i32 = sys.boundarySrcIdx;

  // 1. Apply any RMS events due at sys.tNow before integrating this macro-step
  if (!applyDueRmsEvents(rms, pool, sys.tNow)) return false;

  let vm0: f64 = rms.y[nb + b] if (b >= 0 && b < nb) else 1.0;
  let va0: f64 = rms.y[b] if (b >= 0 && b < nb) else 0.0;

  // 2. Step RMS DAE by dtRms (honoring any sub-interval events strictly inside the step)
  let targetT: f64 = sys.tNow + sys.dtRms;
  let curT: f64 = sys.tNow;
  while (curT < targetT - 1.0e-12) {
    let tNext: f64 = targetT;
    for (let i: i32 = 0; i < rms.nEvents; i += 1) {
      let ev: ptr<RmsDaeEvent> = ((rms.events as usize) + ((i * (sizeof(RmsDaeEvent) as i32)) as usize)) as ptr<RmsDaeEvent>;
      if (ev.applied == 0 && ev.timeSec > curT + 1.0e-12 && ev.timeSec < tNext) {
        tNext = ev.timeSec;
      }
    }
    let h: f64 = tNext - curT;
    if (h <= 1.0e-12) break;
    if (!rmsDaeStepTrap(rms, pool, h)) return false;
    curT += h;
    if (curT < targetT - 1.0e-12) {
      if (!applyDueRmsEvents(rms, pool, curT)) return false;
    }
  }

  let vm1: f64 = rms.y[nb + b] if (b >= 0 && b < nb) else 1.0;
  let va1: f64 = rms.y[b] if (b >= 0 && b < nb) else 0.0;

  let dVa: f64 = va1 - va0;
  while (dVa > MATH_PI) dVa -= MATH_TWO_PI;
  while (dVa < -MATH_PI) dVa += MATH_TWO_PI;

  // 3. Run subSteps of EmtSolver driven by interpolated boundary (Vm, Va)
  let nSub: i32 = sys.subSteps if sys.subSteps > 0 else 1;
  let srcNode: i32 = emt.srcNode[si] if (si >= 0 && si < emt.nSources) else -1;
  let gInt: f64 = emt.srcGInt[si] if (si >= 0 && si < emt.nSources) else 0.0;
  let srcKind: i32 = emt.srcKind[si] if (si >= 0 && si < emt.nSources) else 1;
  let srcFreq: f64 = emt.srcFreqHz[si] if (si >= 0 && si < emt.nSources && emt.srcFreqHz[si] > 1.0) else sys.freqHz;

  for (let k: i32 = 0; k < nSub; k += 1) {
    if (si >= 0 && si < emt.nSources) {
      let frac: f64 = ((k + 1) as f64) / (nSub as f64);
      let vmK: f64 = vm0 + frac * (vm1 - vm0);
      let vaK: f64 = va0 + frac * dVa;
      emt.srcAmp[si] = vmK * sys.baseKv * SQRT_2_OVER_3;
      emt.srcPhaseRad[si] = vaK;
    }
    if (!emtStepKernel(emt)) return false;

    let vBound: f64 = emt.vNode[bn] if (bn >= 0 && bn < emt.nNodes) else 0.0;
    let vSrcTerm: f64 = emt.vNode[srcNode] if (srcNode >= 0 && srcNode < emt.nNodes) else vBound;
    let iNorton: f64 = 0.0;
    if (si >= 0 && si < emt.nSources) {
      let vSrcInst: f64 = emt.srcAmp[si];
      if (srcKind == 1) {
        vSrcInst = emt.srcAmp[si] * cosF64(MATH_TWO_PI * srcFreq * emt.time + emt.srcPhaseRad[si]);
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

  // 4. Compute window RMS/peak (over recent half-cycle for snappy fault tracking)
  //    and exact 2x2 least-squares fundamental DFT phasor for (P, Q)
  let cnt: i32 = sys.ringCount;
  let halfWin: i32 = sys.winSteps / 2;
  if (halfWin < 4) halfWin = 4;
  let pkCnt: i32 = cnt if cnt < halfWin else halfWin;

  let vPeak: f64 = 0.0;
  let sumVB2: f64 = 0.0;
  for (let m: i32 = 0; m < pkCnt; m += 1) {
    let idx: i32 = (sys.ringHead - 1 - m + sys.ringCap) % sys.ringCap;
    let vb: f64 = sys.vBoundRing[idx];
    let avb: f64 = fabs(vb);
    if (avb > vPeak) vPeak = avb;
    sumVB2 += vb * vb;
  }
  let vBoundRms: f64 = sqrtF64(sumVB2 / (pkCnt as f64)) if pkCnt > 0 else 0.0;

  let omega: f64 = MATH_TWO_PI * srcFreq;
  let m00: f64 = 0.0;
  let m01: f64 = 0.0;
  let m11: f64 = 0.0;
  let bv0: f64 = 0.0;
  let bv1: f64 = 0.0;
  let bi0: f64 = 0.0;
  let bi1: f64 = 0.0;

  for (let m: i32 = 0; m < cnt; m += 1) {
    let idx: i32 = (sys.ringHead - 1 - m + sys.ringCap) % sys.ringCap;
    let ang: f64 = omega * sys.tRing[idx];
    let cA: f64 = cosF64(ang);
    let sA: f64 = sinF64(ang);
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

  let sbase: f64 = rms.pf.sbase if rms.pf.sbase > 1.0e-3 else 100.0;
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

  if (cnt >= halfWin && det > 1.0e-9 && isFiniteF64(p3phPu) && isFiniteF64(q3phPu)) {
    let gEmt: f64 = p3phPu / vSrcRmsPu2;
    let bEmt: f64 = -q3phPu / vSrcRmsPu2;
    if (sys.hasBaseline == 0 && cnt >= sys.winSteps) {
      sys.baseEmtG = gEmt;
      sys.baseEmtB = bEmt;
      sys.hasBaseline = 1;
    } else if (sys.hasBaseline != 0 && b >= 0 && b < nb) {
      let rawDG: f64 = gEmt - sys.baseEmtG;
      let rawDB: f64 = bEmt - sys.baseEmtB;
      if (fabs(rawDG) < 1.0e-7) rawDG = 0.0;
      if (fabs(rawDB) < 1.0e-7) rawDB = 0.0;

      let alpha: f64 = 0.25;
      let nextDG: f64 = sys.filtDeltaG + alpha * (rawDG - sys.filtDeltaG);
      let nextDB: f64 = sys.filtDeltaB + alpha * (rawDB - sys.filtDeltaB);

      // Guard excursion relative to nominal bus load admittance for DAE stability
      let maxDelta: f64 = fmax(0.5, 0.5 * (fabs(sys.baseRmsLoadG) + fabs(sys.baseRmsLoadB)));
      if (maxDelta > 2.0) maxDelta = 2.0;
      if (nextDG > maxDelta) nextDG = maxDelta;
      if (nextDG < -maxDelta) nextDG = -maxDelta;
      if (nextDB > maxDelta) nextDB = maxDelta;
      if (nextDB < -maxDelta) nextDB = -maxDelta;

      let candG: f64 = rms.busLoadG[b] + (nextDG - sys.appliedDeltaG);
      if (candG < 0.0) {
        nextDG = sys.appliedDeltaG - rms.busLoadG[b];
        candG = 0.0;
      }
      rms.busLoadG[b] = candG;
      rms.busLoadB[b] += (nextDB - sys.appliedDeltaB);
      sys.filtDeltaG = nextDG;
      sys.filtDeltaB = nextDB;
      sys.appliedDeltaG = nextDG;
      sys.appliedDeltaB = nextDB;
    }
  }

  // 6. Advance macro time and apply any RMS events aligned at targetT
  sys.tNow = targetT;
  if (!applyDueRmsEvents(rms, pool, sys.tNow)) return false;
  if (b >= 0 && b < nb) {
    sys.lastRmsVmPu = rms.y[nb + b];
    sys.lastRmsVaRad = rms.y[b];
  }
  return true;
}

export function hybridRmsEmtRun(
  sys: ptr<HybridRmsEmtSystem>,
  pool: ptr<ScratchPool>,
  tEnd: f64,
  outT: ptr<f64>,
  outRmsVm: ptr<f64>,
  outEmtPeakV: ptr<f64>,
  maxPts: i32
): i32 {
  if ((sys as usize) == 0 || (sys.rms as usize) == 0 || sys.dtRms <= 0.0 || tEnd < sys.tNow) return -1;
  let rms: ptr<RmsDaeSystem> = sys.rms;
  let nb: i32 = rms.nBuses;
  let b: i32 = sys.boundaryBusIdx;

  if (!applyDueRmsEvents(rms, pool, sys.tNow)) return -1;
  if (b >= 0 && b < nb) {
    sys.lastRmsVmPu = rms.y[nb + b];
    sys.lastRmsVaRad = rms.y[b];
  }

  let ptCount: i32 = 0;
  if (maxPts > 0) {
    if ((outT as usize) != 0) outT[0] = sys.tNow;
    if ((outRmsVm as usize) != 0) outRmsVm[0] = sys.lastRmsVmPu;
    if ((outEmtPeakV as usize) != 0) outEmtPeakV[0] = sys.lastEmtPeakV;
    ptCount = 1;
  }

  while (sys.tNow < tEnd - 1.0e-12) {
    if (!hybridRmsEmtStep(sys, pool)) return -1;
    if (ptCount < maxPts) {
      if ((outT as usize) != 0) outT[ptCount] = sys.tNow;
      if ((outRmsVm as usize) != 0) outRmsVm[ptCount] = sys.lastRmsVmPu;
      if ((outEmtPeakV as usize) != 0) outEmtPeakV[ptCount] = sys.lastEmtPeakV;
      ptCount += 1;
    }
  }
  return ptCount;
}

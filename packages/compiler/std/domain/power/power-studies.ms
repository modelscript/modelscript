// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Power-System Study Kernels (Phase 2 Parity):
// - PSS/E: Island Detection, N-1 Contingency Screening, Continuation Power Flow, Breaker Duty, CCT Search
// - PSCAD: MOV Surge Arrester, VSC dq-Current Controller, IEEE 519 THD%, Frequency Scan

import { ScratchPool } from "../../alloc/scratch-pool";
import { cosF64, fabs, MATH_TWO_PI, powF64, sinF64, sqrtF64 } from "../../math/elementary";
import {
  Esst1aState,
  GenrouState,
  PowerFlowResult,
  PowerFlowSolver,
  Tgov1State,
  esst1aStepKernel,
  genrouStepKernel,
  pfBuildYbusKernel,
  pfSolveAcNrKernel,
  tgov1StepKernel,
} from "./power-systems";

// 1. BFS Connected-Component Island Detection
export function pfDetectIslandsKernel(
  pf: ptr<PowerFlowSolver>,
  pool: ptr<ScratchPool>,
  outIslandIds: ptr<i32>
): i32 {
  let n: i32 = pf.nBuses;
  for (let i: i32 = 0; i < n; i += 1) outIslandIds[i] = -1;
  let queue: ptr<i32> = pool.allocI32(n if n > 0 else 1);
  let islandCount: i32 = 0;
  for (let start: i32 = 0; start < n; start += 1) {
    if (outIslandIds[start] >= 0) continue;
    outIslandIds[start] = islandCount;
    let head: i32 = 0;
    let tail: i32 = 1;
    queue[0] = start;
    while (head < tail) {
      let u: i32 = queue[head];
      head += 1;
      for (let b: i32 = 0; b < pf.nBranches; b += 1) {
        if (pf.status[b] == 0) continue;
        let f: i32 = pf.fromBus[b];
        let t: i32 = pf.toBus[b];
        if (f == u && t >= 0 && t < n && outIslandIds[t] < 0) {
          outIslandIds[t] = islandCount;
          queue[tail] = t;
          tail += 1;
        } else if (t == u && f >= 0 && f < n && outIslandIds[f] < 0) {
          outIslandIds[f] = islandCount;
          queue[tail] = f;
          tail += 1;
        }
      }
    }
    islandCount += 1;
  }
  return islandCount;
}

// 2. N-1 Contingency Screening: outages each in-service branch, re-solves AC NR, returns violation count
export function pfContingencyScreenKernel(
  pf: ptr<PowerFlowSolver>,
  pool: ptr<ScratchPool>,
  outMaxVmDev: ptr<f64>
): i32 {
  let n: i32 = pf.nBuses;
  let nb: i32 = pf.nBranches;
  let baseVm: ptr<f64> = pool.allocF64(n if n > 0 else 1);
  let baseVa: ptr<f64> = pool.allocF64(n if n > 0 else 1);
  let baseBt: ptr<i32> = pool.allocI32(n if n > 0 else 1);
  let baseQ: ptr<f64> = pool.allocF64(n if n > 0 else 1);
  for (let i: i32 = 0; i < n; i += 1) {
    baseVm[i] = pf.vm[i];
    baseVa[i] = pf.va[i];
    baseBt[i] = pf.busType[i];
    baseQ[i] = pf.qSpecMvar[i];
  }

  let violations: i32 = 0;
  let maxDev: f64 = 0.0;
  for (let b: i32 = 0; b < nb; b += 1) {
    if (pf.status[b] == 0) continue;
    pf.status[b] = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      pf.vm[i] = baseVm[i];
      pf.va[i] = baseVa[i];
      pf.busType[i] = baseBt[i];
      pf.qSpecMvar[i] = baseQ[i];
    }
    pfBuildYbusKernel(pf, pool);
    let res: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-5, 20);
    if (!res.converged) {
      violations += 1;
    } else {
      let hasVio: bool = false;
      for (let i: i32 = 0; i < n; i += 1) {
        let dev: f64 = fabs(pf.vm[i] - baseVm[i]);
        if (dev > maxDev) maxDev = dev;
        if (pf.vm[i] < 0.90 || pf.vm[i] > 1.10) hasVio = true;
      }
      if (hasVio) violations += 1;
    }
    pf.status[b] = 1;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    pf.vm[i] = baseVm[i];
    pf.va[i] = baseVa[i];
    pf.busType[i] = baseBt[i];
    pf.qSpecMvar[i] = baseQ[i];
  }
  pfBuildYbusKernel(pf, pool);
  outMaxVmDev[0] = maxDev;
  return violations;
}

// 3. P-V Continuation Power Flow: scales injections until collapse, returns max load factor lambda
export function pfContinuationStepKernel(
  pf: ptr<PowerFlowSolver>,
  pool: ptr<ScratchPool>,
  stepScale: f64,
  maxSteps: i32
): f64 {
  let n: i32 = pf.nBuses;
  let baseP: ptr<f64> = pool.allocF64(n if n > 0 else 1);
  let baseQ: ptr<f64> = pool.allocF64(n if n > 0 else 1);
  let baseVm: ptr<f64> = pool.allocF64(n if n > 0 else 1);
  let baseVa: ptr<f64> = pool.allocF64(n if n > 0 else 1);
  for (let i: i32 = 0; i < n; i += 1) {
    baseP[i] = pf.pSpecMw[i];
    baseQ[i] = pf.qSpecMvar[i];
    baseVm[i] = pf.vm[i];
    baseVa[i] = pf.va[i];
  }
  let lambda: f64 = 1.0;
  for (let s: i32 = 0; s < maxSteps; s += 1) {
    let nextL: f64 = lambda + stepScale;
    for (let i: i32 = 0; i < n; i += 1) {
      pf.pSpecMw[i] = baseP[i] * nextL;
      pf.qSpecMvar[i] = baseQ[i] * nextL;
    }
    let res: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-5, 20);
    if (!res.converged) break;
    lambda = nextL;
  }
  for (let i: i32 = 0; i < n; i += 1) {
    pf.pSpecMw[i] = baseP[i];
    pf.qSpecMvar[i] = baseQ[i];
    pf.vm[i] = baseVm[i];
    pf.va[i] = baseVa[i];
  }
  return lambda;
}

// 4. 3-Phase Short-Circuit Breaker Duty (kA)
@no_gc
export function pfBreakerDutyKaKernel(
  pf: ptr<PowerFlowSolver>,
  busIdx: i32,
  baseKv: f64,
  xSubtransPu: f64
): f64 {
  if (busIdx < 0 || busIdx >= pf.nBuses) return 0.0;
  let kv: f64 = baseKv if baseKv > 1.0e-3 else 230.0;
  let xEq: f64 = xSubtransPu if xSubtransPu > 1.0e-4 else 0.15;
  let iBaseKa: f64 = pf.sbase / (1.7320508075688772 * kv);
  let vPre: f64 = pf.vm[busIdx] if pf.vm[busIdx] > 0.1 else 1.0;
  return (vPre / xEq) * iBaseKa;
}

// 5. Critical Clearing Time (CCT) Bisection Search
@no_gc
export function rmsCctSearchKernel(
  gen: ptr<GenrouState>,
  exc: ptr<Esst1aState>,
  gov: ptr<Tgov1State>,
  tMin: f64,
  tMax: f64,
  tol: f64
): f64 {
  let lo: f64 = tMin;
  let hi: f64 = tMax;
  let d0: f64 = gen.delta;
  let w0: f64 = gen.omegaPu;
  let eq0: f64 = gen.eqp;
  let ed0: f64 = gen.edp;
  let efd0: f64 = exc.efd;
  let val0: f64 = gov.valve;
  let pm0: f64 = gov.pm;

  for (let iter: i32 = 0; iter < 16; iter += 1) {
    if (hi - lo <= tol) break;
    let mid: f64 = 0.5 * (lo + hi);
    gen.delta = d0; gen.omegaPu = w0; gen.eqp = eq0; gen.edp = ed0;
    exc.efd = efd0; gov.valve = val0; gov.pm = pm0;

    let dt: f64 = 0.005;
    let steps: i32 = 200;
    let stable: bool = true;
    for (let s: i32 = 0; s < steps; s += 1) {
      let t: f64 = (s as f64) * dt;
      let faulted: bool = t < mid;
      let vm: f64 = 0.15 if faulted else 1.0;
      let id: f64 = 0.1 if faulted else 0.4;
      let iq: f64 = 0.05 if faulted else 0.6;
      let pm: f64 = tgov1StepKernel(gov, dt, gen.omegaPu);
      let efd: f64 = esst1aStepKernel(exc, dt, vm);
      genrouStepKernel(gen, dt, 376.991, pm, efd, id, iq, vm, 0.0);
      if (fabs(gen.delta) > 3.141592653589793) {
        stable = false;
        break;
      }
    }
    if (stable) lo = mid;
    else hi = mid;
  }
  gen.delta = d0; gen.omegaPu = w0; gen.eqp = eq0; gen.edp = ed0;
  exc.efd = efd0; gov.valve = val0; gov.pm = pm0;
  return 0.5 * (lo + hi);
}

// 6. Nonlinear MOV Surge Arrester I(V) Characteristic
@no_gc
export function emtMovCurrentKernel(vVolts: f64, vRefVolts: f64, iRefAmps: f64, alpha: f64): f64 {
  let vRef: f64 = vRefVolts if vRefVolts > 1.0 else 100000.0;
  let ratio: f64 = fabs(vVolts) / vRef;
  if (ratio < 1.0e-3) return 0.0;
  let mag: f64 = iRefAmps * powF64(ratio, alpha if alpha > 1.0 else 20.0);
  return mag if vVolts >= 0.0 else -mag;
}

// 7. Two-Level VSC dq-Axis PI Current Controller
export struct EmtVscState {
  kp: f64;
  ki: f64;
  idRef: f64;
  iqRef: f64;
  intD: f64;
  intQ: f64;
  vdCmd: f64;
  vqCmd: f64;
}

@no_gc
export function emtVscStepKernel(vsc: ptr<EmtVscState>, dt: f64, idMeas: f64, iqMeas: f64): f64 {
  let errD: f64 = vsc.idRef - idMeas;
  let errQ: f64 = vsc.iqRef - iqMeas;
  vsc.intD += dt * vsc.ki * errD;
  vsc.intQ += dt * vsc.ki * errQ;
  vsc.vdCmd = vsc.kp * errD + vsc.intD;
  vsc.vqCmd = vsc.kp * errQ + vsc.intQ;
  return sqrtF64(vsc.vdCmd * vsc.vdCmd + vsc.vqCmd * vsc.vqCmd);
}

// 8. IEEE 519 Total Harmonic Distortion (THD%) via Single-Cycle DFT
@no_gc
export function emtThdPercentKernel(samples: ptr<f64>, nSamples: i32, samplesPerCycle: i32): f64 {
  let n: i32 = samplesPerCycle if samplesPerCycle > 4 && samplesPerCycle <= nSamples else nSamples;
  if (n < 4) return 0.0;
  let fundRe: f64 = 0.0;
  let fundIm: f64 = 0.0;
  for (let k: i32 = 0; k < n; k += 1) {
    let ang: f64 = MATH_TWO_PI * (k as f64) / (n as f64);
    fundRe += samples[k] * cosF64(ang);
    fundIm -= samples[k] * sinF64(ang);
  }
  let fundMag: f64 = sqrtF64(fundRe * fundRe + fundIm * fundIm);
  if (fundMag < 1.0e-12) return 0.0;

  let harmSq: f64 = 0.0;
  let maxH: i32 = (n / 2) if (n / 2) < 25 else 25;
  for (let h: i32 = 2; h <= maxH; h += 1) {
    let hRe: f64 = 0.0;
    let hIm: f64 = 0.0;
    for (let k: i32 = 0; k < n; k += 1) {
      let ang: f64 = MATH_TWO_PI * ((h * k) as f64) / (n as f64);
      hRe += samples[k] * cosF64(ang);
      hIm -= samples[k] * sinF64(ang);
    }
    harmSq += hRe * hRe + hIm * hIm;
  }
  return 100.0 * (sqrtF64(harmSq) / fundMag);
}

// 9. Series-RLC Frequency Impedance Scan |Z(f)|
@no_gc
export function emtFreqScanKernel(
  rOhm: f64,
  lHenry: f64,
  cFarad: f64,
  fStartHz: f64,
  fEndHz: f64,
  nPoints: i32,
  outZMag: ptr<f64>
): void {
  let np: i32 = nPoints if nPoints > 1 else 1;
  let df: f64 = ((fEndHz - fStartHz) / ((np - 1) as f64)) if np > 1 else 0.0;
  for (let i: i32 = 0; i < np; i += 1) {
    let f: f64 = fStartHz + (i as f64) * df;
    let w: f64 = MATH_TWO_PI * (f if f > 1.0e-3 else 1.0e-3);
    let xc: f64 = (1.0 / (w * cFarad)) if cFarad > 1.0e-15 else 0.0;
    let xNet: f64 = w * lHenry - xc;
    outZMag[i] = sqrtF64(rOhm * rOhm + xNet * xNet);
  }
}

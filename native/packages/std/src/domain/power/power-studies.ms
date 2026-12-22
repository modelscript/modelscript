// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Power-System Study Kernels (Phase 2 Parity):
// - PSS/E: Island Detection, N-1 Contingency Screening, Continuation Power Flow, Breaker Duty, CCT Search
// - PSCAD: MOV Surge Arrester, VSC dq-Current Controller, IEEE 519 THD%, Frequency Scan
// Wired onto `core/math`, `mem/arena`, `power-flow.ms`, and 9A's `models/`.

import { PI, TAU, abs, cos, pow, sin, sqrt } from "../../core/math";
import { scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import {
  MK_ESST1A,
  MK_GENROU,
  dyrExciterStepKernel,
  dyrSyncGenStepKernel,
} from "./models/machines-exciters";
import { MK_TGOV1, dyrGovernorStepKernel } from "./models/gov-pss-ibr-loads";
import {
  PowerFlowResult,
  PowerFlowSolver,
  pfBuildYbusKernel,
  pfSolveAcNrKernel,
} from "./power-flow";

// 1. BFS Connected-Component Island Detection
@alloc(ManualScratch)
export function pfDetectIslandsKernel(pf: PowerFlowSolver, outIslandIds: i32*): i32 {
  let n: i32 = pf.nBuses;
  let savedPos: usize = scratchMark();
  let islandCount: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) outIslandIds[i] = -1;
    let qCap: usize = (n if n > 0 else 1) as usize;
    let queue = scratchAlloc(qCap * 4usize) as i32*;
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
  }
  scratchReset(savedPos);
  return islandCount;
}

// 2. N-1 Contingency Screening: outages each in-service branch, re-solves AC NR, returns violation count
@alloc(ManualScratch)
export function pfContingencyScreenKernel(pf: PowerFlowSolver, outMaxVmDev: f64*): i32 {
  let n: i32 = pf.nBuses;
  let nb: i32 = pf.nBranches;
  let savedPos: usize = scratchMark();
  let violations: i32 = 0;
  let maxDev: f64 = 0.0;
  unsafe {
    let nU: usize = (n if n > 0 else 1) as usize;
    let baseVm = scratchAlloc(nU * 8usize) as f64*;
    let baseVa = scratchAlloc(nU * 8usize) as f64*;
    let baseBt = scratchAlloc(nU * 4usize) as i32*;
    let baseQ = scratchAlloc(nU * 8usize) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      baseVm[i] = pf.vm[i];
      baseVa[i] = pf.va[i];
      baseBt[i] = pf.busType[i];
      baseQ[i] = pf.qSpecMvar[i];
    }

    for (let b: i32 = 0; b < nb; b += 1) {
      if (pf.status[b] == 0) continue;
      pf.status[b] = 0;
      for (let i: i32 = 0; i < n; i += 1) {
        pf.vm[i] = baseVm[i];
        pf.va[i] = baseVa[i];
        pf.busType[i] = baseBt[i];
        pf.qSpecMvar[i] = baseQ[i];
      }
      pfBuildYbusKernel(pf);
      let res: PowerFlowResult = pfSolveAcNrKernel(pf, 1.0e-5, 20);
      if (!res.converged) {
        violations += 1;
      } else {
        let hasVio: bool = false;
        for (let i: i32 = 0; i < n; i += 1) {
          let dev: f64 = abs(pf.vm[i] - baseVm[i]);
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
    pfBuildYbusKernel(pf);
    outMaxVmDev[0] = maxDev;
  }
  scratchReset(savedPos);
  return violations;
}

// 3. P-V Continuation Power Flow: scales injections until collapse, returns max load factor lambda
@alloc(ManualScratch)
export function pfContinuationStepKernel(
  pf: PowerFlowSolver,
  stepScale: f64,
  maxSteps: i32
): f64 {
  let n: i32 = pf.nBuses;
  let savedPos: usize = scratchMark();
  let lambda: f64 = 1.0;
  unsafe {
    let nU: usize = (n if n > 0 else 1) as usize;
    let baseP = scratchAlloc(nU * 8usize) as f64*;
    let baseQ = scratchAlloc(nU * 8usize) as f64*;
    let baseVm = scratchAlloc(nU * 8usize) as f64*;
    let baseVa = scratchAlloc(nU * 8usize) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      baseP[i] = pf.pSpecMw[i];
      baseQ[i] = pf.qSpecMvar[i];
      baseVm[i] = pf.vm[i];
      baseVa[i] = pf.va[i];
    }
    for (let s: i32 = 0; s < maxSteps; s += 1) {
      let nextL: f64 = lambda + stepScale;
      for (let i: i32 = 0; i < n; i += 1) {
        pf.pSpecMw[i] = baseP[i] * nextL;
        pf.qSpecMvar[i] = baseQ[i] * nextL;
      }
      let res: PowerFlowResult = pfSolveAcNrKernel(pf, 1.0e-5, 20);
      if (!res.converged) break;
      lambda = nextL;
    }
    for (let i: i32 = 0; i < n; i += 1) {
      pf.pSpecMw[i] = baseP[i];
      pf.qSpecMvar[i] = baseQ[i];
      pf.vm[i] = baseVm[i];
      pf.va[i] = baseVa[i];
    }
  }
  scratchReset(savedPos);
  return lambda;
}

// 4. 3-Phase Short-Circuit Breaker Duty (kA)
export function pfBreakerDutyKaKernel(
  pf: PowerFlowSolver,
  busIdx: i32,
  baseKv: f64,
  xSubtransPu: f64
): f64 {
  if (busIdx < 0 || busIdx >= pf.nBuses) return 0.0;
  let kv: f64 = baseKv if baseKv > 1.0e-3 else 230.0;
  let xEq: f64 = xSubtransPu if xSubtransPu > 1.0e-4 else 0.15;
  let iBaseKa: f64 = pf.sbase / (1.7320508075688772 * kv);
  let vmVal: f64 = 1.0;
  unsafe { vmVal = pf.vm[busIdx]; }
  let vPre: f64 = vmVal if vmVal > 0.1 else 1.0;
  return (vPre / xEq) * iBaseKa;
}

// 5. Critical Clearing Time (CCT) Bisection Search using 9A's DYR GENROU/ESST1A/TGOV1 kernels
// (decoupled from 9B's `GenrouState`/`Esst1aState`/`Tgov1State`).
export function rmsCctSearchKernel(
  genPCount: i32,
  genParams: f64*,
  genStates: f64*,
  excPCount: i32,
  excParams: f64*,
  excStates: f64*,
  govPCount: i32,
  govParams: f64*,
  govStates: f64*,
  tMin: f64,
  tMax: f64,
  tol: f64
): f64 {
  let lo: f64 = tMin;
  let hi: f64 = tMax;
  unsafe {
    let g0: f64 = genStates[0];
    let g1: f64 = genStates[1];
    let g2: f64 = genStates[2];
    let g3: f64 = genStates[3];
    let g4: f64 = genStates[4];
    let g5: f64 = genStates[5];
    let g6: f64 = genStates[6];
    let e0: f64 = excStates[0];
    let e1: f64 = excStates[1];
    let e2: f64 = excStates[2];
    let e4: f64 = excStates[4];
    let e5: f64 = excStates[5];
    let v0: f64 = govStates[0];
    let v1: f64 = govStates[1];
    let v2: f64 = govStates[2];

    for (let iter: i32 = 0; iter < 16; iter += 1) {
      if (hi - lo <= tol) break;
      let mid: f64 = 0.5 * (lo + hi);
      genStates[0] = g0; genStates[1] = g1; genStates[2] = g2; genStates[3] = g3;
      genStates[4] = g4; genStates[5] = g5; genStates[6] = g6;
      excStates[0] = e0; excStates[1] = e1; excStates[2] = e2; excStates[4] = e4; excStates[5] = e5;
      govStates[0] = v0; govStates[1] = v1; govStates[2] = v2;

      let dt: f64 = 0.005;
      let steps: i32 = 200;
      let stable: bool = true;
      for (let s: i32 = 0; s < steps; s += 1) {
        let t: f64 = (s as f64) * dt;
        let vm: f64 = 0.15 if t < mid else 1.0;
        let pm: f64 = dyrGovernorStepKernel(MK_TGOV1, govPCount, govParams, govStates, dt, genStates[1]);
        let efd: f64 = dyrExciterStepKernel(MK_ESST1A, excPCount, excParams, excStates, dt, vm, genStates[1], 0.0, excStates[4], 0.1);
        dyrSyncGenStepKernel(MK_GENROU, genPCount, genParams, genStates, dt, vm, pm, efd);
        if (abs(genStates[0]) > PI) {
          stable = false;
          break;
        }
      }
      if (stable) lo = mid;
      else hi = mid;
    }

    genStates[0] = g0; genStates[1] = g1; genStates[2] = g2; genStates[3] = g3;
    genStates[4] = g4; genStates[5] = g5; genStates[6] = g6;
    excStates[0] = e0; excStates[1] = e1; excStates[2] = e2; excStates[4] = e4; excStates[5] = e5;
    govStates[0] = v0; govStates[1] = v1; govStates[2] = v2;
  }
  return 0.5 * (lo + hi);
}

// 6. Nonlinear MOV Surge Arrester I(V) Characteristic
export function emtMovCurrentKernel(vVolts: f64, vRefVolts: f64, iRefAmps: f64, alpha: f64): f64 {
  let vRef: f64 = vRefVolts if vRefVolts > 1.0 else 100000.0;
  let ratio: f64 = abs(vVolts) / vRef;
  if (ratio < 1.0e-3) return 0.0;
  let mag: f64 = iRefAmps * pow(ratio, alpha if alpha > 1.0 else 20.0);
  return mag if vVolts >= 0.0 else -mag;
}

// 7. Two-Level VSC dq-Axis PI Current Controller
export class EmtVscState {
  kp: f64;
  ki: f64;
  idRef: f64;
  iqRef: f64;
  intD: f64;
  intQ: f64;
  vdCmd: f64;
  vqCmd: f64;
}

export function emtVscStepKernel(vsc: EmtVscState, dt: f64, idMeas: f64, iqMeas: f64): f64 {
  let errD: f64 = vsc.idRef - idMeas;
  let errQ: f64 = vsc.iqRef - iqMeas;
  vsc.intD += dt * vsc.ki * errD;
  vsc.intQ += dt * vsc.ki * errQ;
  vsc.vdCmd = vsc.kp * errD + vsc.intD;
  vsc.vqCmd = vsc.kp * errQ + vsc.intQ;
  return sqrt(vsc.vdCmd * vsc.vdCmd + vsc.vqCmd * vsc.vqCmd);
}

// 8. IEEE 519 Total Harmonic Distortion (THD%) via Single-Cycle DFT
export function emtThdPercentKernel(samples: f64*, nSamples: i32, samplesPerCycle: i32): f64 {
  let n: i32 = samplesPerCycle if (samplesPerCycle > 4 && samplesPerCycle <= nSamples) else nSamples;
  if (n < 4) return 0.0;
  let fundRe: f64 = 0.0;
  let fundIm: f64 = 0.0;
  let harmSq: f64 = 0.0;
  unsafe {
    for (let k: i32 = 0; k < n; k += 1) {
      let ang: f64 = TAU * (k as f64) / (n as f64);
      fundRe += samples[k] * cos(ang);
      fundIm -= samples[k] * sin(ang);
    }
    let fundMag: f64 = sqrt(fundRe * fundRe + fundIm * fundIm);
    if (fundMag < 1.0e-12) return 0.0;

    let maxH: i32 = (n / 2) if (n / 2) < 25 else 25;
    for (let h: i32 = 2; h <= maxH; h += 1) {
      let hRe: f64 = 0.0;
      let hIm: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        let ang: f64 = TAU * ((h * k) as f64) / (n as f64);
        hRe += samples[k] * cos(ang);
        hIm -= samples[k] * sin(ang);
      }
      harmSq += hRe * hRe + hIm * hIm;
    }
    return 100.0 * (sqrt(harmSq) / fundMag);
  }
}

// 9. Series-RLC Frequency Impedance Scan |Z(f)|
export function emtFreqScanKernel(
  rOhm: f64,
  lHenry: f64,
  cFarad: f64,
  fStartHz: f64,
  fEndHz: f64,
  nPoints: i32,
  outZMag: f64*
): void {
  let np: i32 = nPoints if nPoints > 1 else 1;
  let df: f64 = ((fEndHz - fStartHz) / ((np - 1) as f64)) if np > 1 else 0.0;
  unsafe {
    for (let i: i32 = 0; i < np; i += 1) {
      let f: f64 = fStartHz + (i as f64) * df;
      let w: f64 = TAU * (f if f > 1.0e-3 else 1.0e-3);
      let xc: f64 = (1.0 / (w * cFarad)) if cFarad > 1.0e-15 else 0.0;
      let xNet: f64 = w * lHenry - xc;
      outZMag[i] = sqrt(rOhm * rOhm + xNet * xNet);
    }
  }
}

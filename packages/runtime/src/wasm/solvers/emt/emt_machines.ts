// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedFloat64Array } from "../../core/array";
import { EmtSolverState } from "./emt_state";

/** Adds a 3-phase 6th-order subtransient Park $d$-$q$ synchronous generator/motor. */
export function emtAddSynchronousMachine(
  s: EmtSolverState,
  nodeA: i32,
  nodeB: i32,
  nodeC: i32,
  sBaseMva: f64,
  vBaseKvLL: f64,
  freqHz: f64,
  xd: f64,
  xq: f64,
  xdPrime: f64,
  xqPrime: f64,
  xdSub: f64,
  td0Prime: f64,
  tq0Prime: f64,
  td0Sub: f64,
  tq0Sub: f64,
  hInertia: f64,
  dampingD: f64,
  pmPu: f64,
  efPu: f64
): i32 {
  if (s.nMachines >= s.maxMachines) return -1;
  let idx = s.nMachines++;

  let vBasePeak = (vBaseKvLL * 1000.0) * Math.sqrt(2.0 / 3.0);
  let sBaseVa = sBaseMva * 1e6;
  let iBasePeak = (2.0 * sBaseVa) / (3.0 * vBasePeak);
  let zBase = (vBaseKvLL * vBaseKvLL) / Math.max(1e-3, sBaseMva);
  let xSub = xdSub > 1e-4 ? xdSub : 0.2;
  let gSub = 1.0 / Math.max(1e-4, xSub * zBase);
  let omegaSync = 2.0 * Math.PI * freqHz;

  let arg = (pmPu * xdPrime) / (efPu > 0.1 ? efPu : 0.1);
  if (arg > 0.9) arg = 0.9;
  if (arg < -0.9) arg = -0.9;
  let delta0 = Math.asin(arg);

  store<i32>(s.macNodeAPtr + (((idx as usize)) << 2), nodeA);
  store<i32>(s.macNodeBPtr + (((idx as usize)) << 2), nodeB);
  store<i32>(s.macNodeCPtr + (((idx as usize)) << 2), nodeC);
  store<f64>(s.macVBasePeakPtr + (((idx as usize)) << 3), vBasePeak);
  store<f64>(s.macIBasePeakPtr + (((idx as usize)) << 3), iBasePeak);
  store<f64>(s.macOmegaSyncPtr + (((idx as usize)) << 3), omegaSync);
  store<f64>(s.macGSubPtr + (((idx as usize)) << 3), gSub);
  store<f64>(s.macXdPtr + (((idx as usize)) << 3), xd);
  store<f64>(s.macXqPtr + (((idx as usize)) << 3), xq);
  store<f64>(s.macXdPrimePtr + (((idx as usize)) << 3), xdPrime);
  store<f64>(s.macXqPrimePtr + (((idx as usize)) << 3), xqPrime);
  store<f64>(s.macXdSubPtr + (((idx as usize)) << 3), xSub);
  store<f64>(s.macTd0PrimePtr + (((idx as usize)) << 3), td0Prime > 1e-3 ? td0Prime : 5.0);
  store<f64>(s.macTq0PrimePtr + (((idx as usize)) << 3), tq0Prime > 1e-3 ? tq0Prime : 0.8);
  store<f64>(s.macTd0SubPtr + (((idx as usize)) << 3), td0Sub > 1e-4 ? td0Sub : 0.035);
  store<f64>(s.macTq0SubPtr + (((idx as usize)) << 3), tq0Sub > 1e-4 ? tq0Sub : 0.05);
  store<f64>(s.macHInertiaPtr + (((idx as usize)) << 3), hInertia > 0.05 ? hInertia : 3.5);
  store<f64>(s.macDampingPtr + (((idx as usize)) << 3), dampingD);
  store<f64>(s.macPmPuPtr + (((idx as usize)) << 3), pmPu);
  store<f64>(s.macEfPuPtr + (((idx as usize)) << 3), efPu);
  store<f64>(s.macDeltaRadPtr + (((idx as usize)) << 3), delta0);
  store<f64>(s.macOmegaPuPtr + (((idx as usize)) << 3), 1.0);
  store<f64>(s.macEqPrimePtr + (((idx as usize)) << 3), efPu);
  store<f64>(s.macEdPrimePtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.macEqSubPtr + (((idx as usize)) << 3), efPu);
  store<f64>(s.macEdSubPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.macTePuPtr + (((idx as usize)) << 3), pmPu);
  store<f64>(s.macITermAPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.macITermBPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.macITermCPtr + (((idx as usize)) << 3), 0.0);

  return idx as i32;
}

/** Adds a 3-phase 5th-order Krause $d$-$q$ induction machine or Type-3 DFIG with rotor crowbar protection. */
export function emtAddInductionMachine(
  s: EmtSolverState,
  nodeA: i32,
  nodeB: i32,
  nodeC: i32,
  sBaseMva: f64,
  vBaseKvLL: f64,
  freqHz: f64,
  rsPu: f64,
  xsPu: f64,
  xmPu: f64,
  rrPu: f64,
  xrPu: f64,
  hInertia: f64,
  dampingD: f64,
  tmLoadPu: f64,
  isDfig: bool,
  crowbarThresholdPu: f64
): i32 {
  if (s.nIndMachines >= s.maxIndMachines) return -1;
  let idx = s.nIndMachines++;

  let vBasePeak = (vBaseKvLL * 1000.0) * Math.sqrt(2.0 / 3.0);
  let zBase = (vBaseKvLL * vBaseKvLL) / Math.max(1e-3, sBaseMva);
  let xPrime = xsPu + (xmPu * xrPu) / Math.max(1e-4, xmPu + xrPu);
  let omegaSync = 2.0 * Math.PI * (freqHz > 1.0 ? freqHz : 60.0);
  let t0Prime = (xrPu + xmPu) / (omegaSync * Math.max(1e-5, rrPu));
  let gEq = 1.0 / Math.max(1e-4, xPrime * zBase);

  store<i32>(s.indNodeAPtr + (((idx as usize)) << 2), nodeA);
  store<i32>(s.indNodeBPtr + (((idx as usize)) << 2), nodeB);
  store<i32>(s.indNodeCPtr + (((idx as usize)) << 2), nodeC);
  store<f64>(s.indVBasePeakPtr + (((idx as usize)) << 3), vBasePeak);
  store<f64>(s.indOmegaSyncPtr + (((idx as usize)) << 3), omegaSync);
  store<f64>(s.indGEqPtr + (((idx as usize)) << 3), gEq);
  store<f64>(s.indRsPuPtr + (((idx as usize)) << 3), rsPu);
  store<f64>(s.indXsPuPtr + (((idx as usize)) << 3), xsPu);
  store<f64>(s.indXmPuPtr + (((idx as usize)) << 3), xmPu);
  store<f64>(s.indRrPuPtr + (((idx as usize)) << 3), rrPu);
  store<f64>(s.indXrPuPtr + (((idx as usize)) << 3), xrPu);
  store<f64>(s.indXPrimePtr + (((idx as usize)) << 3), xPrime);
  store<f64>(s.indT0PrimePtr + (((idx as usize)) << 3), t0Prime);
  store<f64>(s.indHInertiaPtr + (((idx as usize)) << 3), hInertia > 0.05 ? hInertia : 0.8);
  store<f64>(s.indDampingPtr + (((idx as usize)) << 3), dampingD);
  store<f64>(s.indTmLoadPuPtr + (((idx as usize)) << 3), tmLoadPu);
  store<f64>(s.indCrowbarThPtr + (((idx as usize)) << 3), crowbarThresholdPu > 0.1 ? crowbarThresholdPu : 2.2);
  store<f64>(s.indCrowbarResPtr + (((idx as usize)) << 3), 0.15);
  store<f64>(s.indVRotorDPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.indVRotorQPtr + (((idx as usize)) << 3), 0.0);
  store<u32>(s.indIsDfigPtr + (((idx as usize)) << 2), isDfig ? 1 : 0);
  store<u32>(s.indCrowbarActivePtr + (((idx as usize)) << 2), 0);
  store<f64>(s.indOmegaRPuPtr + (((idx as usize)) << 3), 0.985);
  store<f64>(s.indEdPrimePtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.indEqPrimePtr + (((idx as usize)) << 3), 0.92);
  store<f64>(s.indTePuPtr + (((idx as usize)) << 3), tmLoadPu);
  store<f64>(s.indRotorIMagPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.indITermAPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.indITermBPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.indITermCPtr + (((idx as usize)) << 3), 0.0);

  return idx as i32;
}

/** Sets optional induction machine / DFIG initial slip, rotor voltages, crowbar resistance, and base overrides. */
export function emtSetInductionMachineParams(
  s: EmtSolverState,
  indIdx: u32,
  initialSlip: f64,
  vRotorDPu: f64,
  vRotorQPu: f64,
  crowbarResistancePu: f64,
  vBasePeakOverride: f64,
  gEqOverride: f64
): void {
  if (indIdx >= s.nIndMachines) return;
  let off8 = (indIdx as usize) << 3;
  let omegaR = 1.0 - initialSlip;
  let absSlip = Math.abs(initialSlip);
  let initEmfScale = Math.max(0.15, 1.0 - 0.75 * Math.min(1.0, absSlip));
  let eq0 = 0.92 * initEmfScale;
  let sgn: f64 = initialSlip >= 0.0 ? 1.0 : -1.0;
  let ed0 = -0.08 * sgn * initEmfScale;
  store<f64>(s.indOmegaRPuPtr + off8, omegaR);
  store<f64>(s.indEqPrimePtr + off8, eq0);
  store<f64>(s.indEdPrimePtr + off8, ed0);
  store<f64>(s.indVRotorDPtr + off8, vRotorDPu);
  store<f64>(s.indVRotorQPtr + off8, vRotorQPu);
  store<f64>(s.indCrowbarResPtr + off8, crowbarResistancePu > 0.0 ? crowbarResistancePu : 0.15);
  if (vBasePeakOverride > 0.0) {
    store<f64>(s.indVBasePeakPtr + off8, vBasePeakOverride);
  }
  if (gEqOverride > 0.0) {
    store<f64>(s.indGEqPtr + off8, gEqOverride);
  }
}

/** Injects 6th-order synchronous and 5th-order induction machine Norton currents into `bVec`. */
export function emtInjectMachineNortonCurrents(s: EmtSolverState, n: u32, t: f64): void {
  for (let m: u32 = 0; m < s.nMachines; m++) {
    let nodeA = load<i32>(s.macNodeAPtr + (((m as usize)) << 2));
    let nodeB = load<i32>(s.macNodeBPtr + (((m as usize)) << 2));
    let nodeC = load<i32>(s.macNodeCPtr + (((m as usize)) << 2));
    let vBasePeak = load<f64>(s.macVBasePeakPtr + (((m as usize)) << 3));
    let omegaSync = load<f64>(s.macOmegaSyncPtr + (((m as usize)) << 3));
    let gSub = load<f64>(s.macGSubPtr + (((m as usize)) << 3));
    let delta = load<f64>(s.macDeltaRadPtr + (((m as usize)) << 3));
    let edSub = load<f64>(s.macEdSubPtr + (((m as usize)) << 3));
    let eqSub = load<f64>(s.macEqSubPtr + (((m as usize)) << 3));

    let thetaA = omegaSync * t + delta;
    let thetaB = thetaA - (2.0 * Math.PI) / 3.0;
    let thetaC = thetaA + (2.0 * Math.PI) / 3.0;

    let ea = (eqSub * Math.sin(thetaA) + edSub * Math.cos(thetaA)) * vBasePeak;
    let eb = (eqSub * Math.sin(thetaB) + edSub * Math.cos(thetaB)) * vBasePeak;
    let ec = (eqSub * Math.sin(thetaC) + edSub * Math.cos(thetaC)) * vBasePeak;

    if (nodeA >= 0 && (nodeA as u32) < n) {
      let p = s.bVecPtr + (((nodeA as usize)) << 3);
      store<f64>(p, load<f64>(p) + gSub * ea);
    }
    if (nodeB >= 0 && (nodeB as u32) < n) {
      let p = s.bVecPtr + (((nodeB as usize)) << 3);
      store<f64>(p, load<f64>(p) + gSub * eb);
    }
    if (nodeC >= 0 && (nodeC as u32) < n) {
      let p = s.bVecPtr + (((nodeC as usize)) << 3);
      store<f64>(p, load<f64>(p) + gSub * ec);
    }
  }

  for (let im: u32 = 0; im < s.nIndMachines; im++) {
    let nodeA = load<i32>(s.indNodeAPtr + (((im as usize)) << 2));
    let nodeB = load<i32>(s.indNodeBPtr + (((im as usize)) << 2));
    let nodeC = load<i32>(s.indNodeCPtr + (((im as usize)) << 2));
    let vBasePeak = load<f64>(s.indVBasePeakPtr + (((im as usize)) << 3));
    let omegaSync = load<f64>(s.indOmegaSyncPtr + (((im as usize)) << 3));
    let gEq = load<f64>(s.indGEqPtr + (((im as usize)) << 3));
    let edPrime = load<f64>(s.indEdPrimePtr + (((im as usize)) << 3));
    let eqPrime = load<f64>(s.indEqPrimePtr + (((im as usize)) << 3));

    let thetaA = omegaSync * t;
    let thetaB = thetaA - (2.0 * Math.PI) / 3.0;
    let thetaC = thetaA + (2.0 * Math.PI) / 3.0;

    let ea = (eqPrime * Math.sin(thetaA) + edPrime * Math.cos(thetaA)) * vBasePeak;
    let eb = (eqPrime * Math.sin(thetaB) + edPrime * Math.cos(thetaB)) * vBasePeak;
    let ec = (eqPrime * Math.sin(thetaC) + edPrime * Math.cos(thetaC)) * vBasePeak;

    if (nodeA >= 0 && (nodeA as u32) < n) {
      let p = s.bVecPtr + (((nodeA as usize)) << 3);
      store<f64>(p, load<f64>(p) + gEq * ea);
    }
    if (nodeB >= 0 && (nodeB as u32) < n) {
      let p = s.bVecPtr + (((nodeB as usize)) << 3);
      store<f64>(p, load<f64>(p) + gEq * eb);
    }
    if (nodeC >= 0 && (nodeC as u32) < n) {
      let p = s.bVecPtr + (((nodeC as usize)) << 3);
      store<f64>(p, load<f64>(p) + gEq * ec);
    }
  }
}

/** Updates 6th-order Park d-q synchronous machines for step `t`. */
export function emtUpdateSynchronousMachines(
  s: EmtSolverState,
  n: u32,
  t: f64,
  dt: f64,
  vVec: UnmanagedFloat64Array
): void {
  for (let m: u32 = 0; m < s.nMachines; m++) {
    let off4 = (m as usize) << 2;
    let off8 = (m as usize) << 3;
    let nodeA = load<i32>(s.macNodeAPtr + off4);
    let nodeB = load<i32>(s.macNodeBPtr + off4);
    let nodeC = load<i32>(s.macNodeCPtr + off4);
    let va: f64 = (nodeA >= 0 && (nodeA as u32) < n) ? vVec[nodeA] : 0.0;
    let vb: f64 = (nodeB >= 0 && (nodeB as u32) < n) ? vVec[nodeB] : 0.0;
    let vc: f64 = (nodeC >= 0 && (nodeC as u32) < n) ? vVec[nodeC] : 0.0;

    let vBasePeak = load<f64>(s.macVBasePeakPtr + off8);
    let omegaSync = load<f64>(s.macOmegaSyncPtr + off8);
    let gSub = load<f64>(s.macGSubPtr + off8);
    let delta = load<f64>(s.macDeltaRadPtr + off8);
    let omegaPu = load<f64>(s.macOmegaPuPtr + off8);
    let eqPrime = load<f64>(s.macEqPrimePtr + off8);
    let edPrime = load<f64>(s.macEdPrimePtr + off8);
    let eqSub = load<f64>(s.macEqSubPtr + off8);
    let edSub = load<f64>(s.macEdSubPtr + off8);

    let thetaA = omegaSync * t + delta;
    let thetaB = thetaA - (2.0 * Math.PI) / 3.0;
    let thetaC = thetaA + (2.0 * Math.PI) / 3.0;

    let eaCur = (eqSub * Math.sin(thetaA) + edSub * Math.cos(thetaA)) * vBasePeak;
    let ebCur = (eqSub * Math.sin(thetaB) + edSub * Math.cos(thetaB)) * vBasePeak;
    let ecCur = (eqSub * Math.sin(thetaC) + edSub * Math.cos(thetaC)) * vBasePeak;
    store<f64>(s.macITermAPtr + off8, gSub * (eaCur - va));
    store<f64>(s.macITermBPtr + off8, gSub * (ebCur - vb));
    store<f64>(s.macITermCPtr + off8, gSub * (ecCur - vc));

    let vqPu: f64 = 0.0;
    let vdPu: f64 = 0.0;
    if (nodeB >= 0 && nodeC >= 0) {
      vqPu = (2.0 / 3.0) * ((va * Math.sin(thetaA) + vb * Math.sin(thetaB) + vc * Math.sin(thetaC)) / vBasePeak);
      vdPu = (2.0 / 3.0) * ((va * Math.cos(thetaA) + vb * Math.cos(thetaB) + vc * Math.cos(thetaC)) / vBasePeak);
    } else {
      vqPu = Math.min(1.5, Math.max(0.0, (Math.abs(va) / vBasePeak) * Math.SQRT2));
    }

    let xd = load<f64>(s.macXdPtr + off8);
    let xq = load<f64>(s.macXqPtr + off8);
    let xdPrime = load<f64>(s.macXdPrimePtr + off8);
    let xqPrime = load<f64>(s.macXqPrimePtr + off8);
    let xdSub = load<f64>(s.macXdSubPtr + off8);
    let td0Prime = load<f64>(s.macTd0PrimePtr + off8);
    let tq0Prime = load<f64>(s.macTq0PrimePtr + off8);
    let td0Sub = load<f64>(s.macTd0SubPtr + off8);
    let tq0Sub = load<f64>(s.macTq0SubPtr + off8);
    let hInertia = load<f64>(s.macHInertiaPtr + off8);
    let dampingD = load<f64>(s.macDampingPtr + off8);
    let pmPu = load<f64>(s.macPmPuPtr + off8);
    let efPu = load<f64>(s.macEfPuPtr + off8);

    let id = Math.max(-5.0, Math.min(5.0, (eqSub - vqPu) / xdSub));
    let iq = Math.max(-5.0, Math.min(5.0, (vdPu - edSub) / xdSub + pmPu * Math.max(0.2, vqPu)));

    let dEqPrime = (efPu - eqPrime - (xd - xdPrime) * id) / td0Prime;
    let dEdPrime = (-edPrime + (xq - xqPrime) * iq) / tq0Prime;
    eqPrime += dEqPrime * dt;
    edPrime += dEdPrime * dt;

    let dEqSub = (eqPrime - eqSub - (xdPrime - xdSub) * id) / td0Sub;
    let dEdSub = (edPrime - edSub + (xqPrime - xdSub) * iq) / tq0Sub;
    eqSub += dEqSub * dt;
    edSub += dEdSub * dt;

    let tePu = eqSub * iq + edSub * id;
    let dOmega = (pmPu - tePu - dampingD * (omegaPu - 1.0)) / (2.0 * hInertia);
    omegaPu += dOmega * dt;
    delta += (omegaPu - 1.0) * omegaSync * dt;

    store<f64>(s.macDeltaRadPtr + off8, delta);
    store<f64>(s.macOmegaPuPtr + off8, omegaPu);
    store<f64>(s.macEqPrimePtr + off8, eqPrime);
    store<f64>(s.macEdPrimePtr + off8, edPrime);
    store<f64>(s.macEqSubPtr + off8, eqSub);
    store<f64>(s.macEdSubPtr + off8, edSub);
    store<f64>(s.macTePuPtr + off8, tePu);
  }
}

/** Updates 5th-order induction machines & DFIGs (Krause dq0 + rotor crowbar protection). */
export function emtUpdateInductionMachines(
  s: EmtSolverState,
  n: u32,
  t: f64,
  dt: f64,
  vVec: UnmanagedFloat64Array
): void {
  for (let im: u32 = 0; im < s.nIndMachines; im++) {
    let off4 = (im as usize) << 2;
    let off8 = (im as usize) << 3;
    let nodeA = load<i32>(s.indNodeAPtr + off4);
    let nodeB = load<i32>(s.indNodeBPtr + off4);
    let nodeC = load<i32>(s.indNodeCPtr + off4);
    let va: f64 = (nodeA >= 0 && (nodeA as u32) < n) ? vVec[nodeA] : 0.0;
    let vb: f64 = (nodeB >= 0 && (nodeB as u32) < n) ? vVec[nodeB] : 0.0;
    let vc: f64 = (nodeC >= 0 && (nodeC as u32) < n) ? vVec[nodeC] : 0.0;

    let vBasePeak = load<f64>(s.indVBasePeakPtr + off8);
    let omegaSync = load<f64>(s.indOmegaSyncPtr + off8);
    let gEq = load<f64>(s.indGEqPtr + off8);
    let rs = load<f64>(s.indRsPuPtr + off8);
    let xs = load<f64>(s.indXsPuPtr + off8);
    let xm = load<f64>(s.indXmPuPtr + off8);
    let rr = load<f64>(s.indRrPuPtr + off8);
    let xr = load<f64>(s.indXrPuPtr + off8);
    let xPrime = load<f64>(s.indXPrimePtr + off8);
    let hInertia = load<f64>(s.indHInertiaPtr + off8);
    let dampingD = load<f64>(s.indDampingPtr + off8);
    let tmLoadPu = load<f64>(s.indTmLoadPuPtr + off8);
    let crowbarTh = load<f64>(s.indCrowbarThPtr + off8);
    let crowbarRes = load<f64>(s.indCrowbarResPtr + off8);
    let vRotorD = load<f64>(s.indVRotorDPtr + off8);
    let vRotorQ = load<f64>(s.indVRotorQPtr + off8);
    let isDfig = load<u32>(s.indIsDfigPtr + off4);
    let crowbarActive = load<u32>(s.indCrowbarActivePtr + off4);
    let omegaRPu = load<f64>(s.indOmegaRPuPtr + off8);
    let edPrime = load<f64>(s.indEdPrimePtr + off8);
    let eqPrime = load<f64>(s.indEqPrimePtr + off8);

    let thetaA = omegaSync * t;
    let thetaB = thetaA - (2.0 * Math.PI) / 3.0;
    let thetaC = thetaA + (2.0 * Math.PI) / 3.0;

    let eaCur = (eqPrime * Math.sin(thetaA) + edPrime * Math.cos(thetaA)) * vBasePeak;
    let ebCur = (eqPrime * Math.sin(thetaB) + edPrime * Math.cos(thetaB)) * vBasePeak;
    let ecCur = (eqPrime * Math.sin(thetaC) + edPrime * Math.cos(thetaC)) * vBasePeak;
    store<f64>(s.indITermAPtr + off8, gEq * (eaCur - va));
    store<f64>(s.indITermBPtr + off8, gEq * (ebCur - vb));
    store<f64>(s.indITermCPtr + off8, gEq * (ecCur - vc));

    let vqPu: f64 = 0.0;
    let vdPu: f64 = 0.0;
    if (nodeB >= 0 && nodeC >= 0) {
      vqPu = (2.0 / 3.0) * ((va * Math.sin(thetaA) + vb * Math.sin(thetaB) + vc * Math.sin(thetaC)) / vBasePeak);
      vdPu = (2.0 / 3.0) * ((va * Math.cos(thetaA) + vb * Math.cos(thetaB) + vc * Math.cos(thetaC)) / vBasePeak);
    } else {
      vqPu = Math.min(1.5, Math.max(0.2, (Math.abs(va) / vBasePeak) * Math.SQRT2));
      vdPu = 0.0;
    }

    let vTermMagPu = Math.max(0.05, Math.hypot(vqPu, vdPu));
    let slip = 1.0 - omegaRPu;
    let xStator = xs + xm;
    let xRotor = xr + xm;
    let rrEff = crowbarActive != 0 ? rr + crowbarRes : rr;
    let t0Prime = xRotor / (omegaSync * Math.max(1e-4, rrEff));

    let denom = rs * rs + xPrime * xPrime;
    let dvq = vqPu - eqPrime;
    let dvd = vdPu - edPrime;
    let iqsPu = Math.max(-6.0, Math.min(6.0, (rs * dvq - xPrime * dvd) / denom));
    let idsPu = Math.max(-6.0, Math.min(6.0, (xPrime * dvq + rs * dvd) / denom));

    let zSlip = Math.hypot(rrEff / Math.max(1e-3, Math.abs(slip)), xPrime);
    let iSlipMag = vTermMagPu / Math.max(0.08, zSlip);
    let iDynMag = Math.hypot(iqsPu, idsPu);
    let statorCurrentMagPu = 0.5 * iDynMag + 0.5 * iSlipMag;
    let rotorCurrentMagPu = (xm / xRotor) * statorCurrentMagPu;
    store<f64>(s.indRotorIMagPtr + off8, rotorCurrentMagPu);

    if (isDfig != 0 && rotorCurrentMagPu > crowbarTh) {
      crowbarActive = 1;
      store<u32>(s.indCrowbarActivePtr + off4, 1);
    }

    let vdrPu: f64 = (isDfig != 0 && crowbarActive == 0) ? vRotorD : 0.0;
    let vqrPu: f64 = (isDfig != 0 && crowbarActive == 0) ? vRotorQ : 0.0;

    let r2OverS = Math.abs(slip) > 1e-4 ? rrEff / slip : rrEff * 1e4 * (slip >= 0.0 ? 1.0 : -1.0);
    let teSteadyPu =
      (vTermMagPu * vTermMagPu * r2OverS) / ((rs + r2OverS) * (rs + r2OverS) + xPrime * xPrime);
    let teConverterBoost: f64 = (isDfig != 0 && crowbarActive == 0)
      ? -(xm / xRotor) * vqrPu * vTermMagPu * 2.5
      : 0.0;
    let teDynPu = eqPrime * iqsPu + edPrime * idsPu;
    let tePu = 0.75 * (teSteadyPu + teConverterBoost) + 0.25 * teDynPu;

    let dtSub = dt * 0.25;
    let xDiff = xStator - xPrime;
    let slipOmega = slip * omegaSync;
    for (let k: i32 = 0; k < 4; k++) {
      let dEq = -(eqPrime - xDiff * idsPu) / t0Prime - slipOmega * edPrime + omegaSync * (xm / xRotor) * vdrPu;
      let dEd = -(edPrime + xDiff * iqsPu) / t0Prime + slipOmega * eqPrime - omegaSync * (xm / xRotor) * vqrPu;
      eqPrime = Math.max(-1.5, Math.min(1.5, eqPrime + dEq * dtSub));
      edPrime = Math.max(-1.5, Math.min(1.5, edPrime + dEd * dtSub));
    }

    let dOmega = (tePu - tmLoadPu - dampingD * (omegaRPu - 1.0)) / (2.0 * hInertia);
    omegaRPu = Math.max(0.0, Math.min(2.0, omegaRPu + dOmega * dt));

    store<f64>(s.indOmegaRPuPtr + off8, omegaRPu);
    store<f64>(s.indEdPrimePtr + off8, edPrime);
    store<f64>(s.indEqPrimePtr + off8, eqPrime);
    store<f64>(s.indTePuPtr + off8, tePu);
  }
}

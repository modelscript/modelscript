// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedFloat64Array } from "../../core/array";
import {
  EMT_BRANCH_TYPE_CAPACITOR,
  EMT_BRANCH_TYPE_INDUCTOR,
  EMT_BRANCH_TYPE_PARALLEL_RLC,
  EMT_BRANCH_TYPE_RESISTOR,
  EMT_BRANCH_TYPE_SERIES_RLC,
  EMT_SOURCE_TYPE_AC_CURRENT,
  EMT_SOURCE_TYPE_AC_VOLTAGE,
  EMT_SOURCE_TYPE_DC_CURRENT,
  EMT_SOURCE_TYPE_DC_VOLTAGE,
} from "./emt_constants";
import { EmtSolverState } from "./emt_state";
import { emtApplyCdaDamping } from "./emt_matrix";

/** Adds a discretized trapezoidal companion $R$-$L$-$C$ branch between `fromNode` and `toNode`. */
export function emtAddBranch(s: EmtSolverState, fromNode: i32, toNode: i32, r: f64, l: f64, c: f64): i32 {
  if (s.nBranches >= s.maxBranches) return -1;
  let idx = s.nBranches++;

  let isSeries: bool = c > 0.0 && (l > 0.0 || r > 0.0);
  let gR: f64 = 0.0;
  let gL: f64 = 0.0;
  let alphaL: f64 = 1.0;
  let gC: f64 = 0.0;
  let gTotal: f64 = 0.0;
  let type: u32 = EMT_BRANCH_TYPE_PARALLEL_RLC;

  if (isSeries) {
    let zEq = r + (2.0 * l) / s.dt + s.dt / (2.0 * c);
    gTotal = zEq > 1e-18 ? 1.0 / zEq : 1e6;
    gL = gTotal;
    type = EMT_BRANCH_TYPE_SERIES_RLC;
  } else {
    gR = r > 0.0 ? 1.0 / r : 0.0;
    let rEff: f64 = r > 0.0 ? r : 0.0;
    gL = l > 0.0 ? s.dt / (2.0 * l + rEff * s.dt) : 0.0;
    alphaL = l > 0.0 ? (2.0 * l - rEff * s.dt) / (2.0 * l + rEff * s.dt) : 1.0;
    gC = c > 0.0 ? (2.0 * c) / s.dt : 0.0;
    gTotal = l > 0.0 ? (gL + gC) : (c > 0.0 ? (gC + gR) : (r > 0.0 ? gR : 1e4));
    if (l == 0.0 && c == 0.0) type = EMT_BRANCH_TYPE_RESISTOR;
    else if (r == 0.0 && c == 0.0) type = EMT_BRANCH_TYPE_INDUCTOR;
    else if (r == 0.0 && l == 0.0) type = EMT_BRANCH_TYPE_CAPACITOR;
  }

  let off4 = (idx as usize) << 2;
  let off8 = (idx as usize) << 3;
  store<i32>(s.branchFromPtr + off4, fromNode);
  store<i32>(s.branchToPtr + off4, toNode);
  store<u32>(s.branchTypePtr + off4, type);
  store<f64>(s.branchGLPtr + off8, gL);
  store<f64>(s.branchAlphaLPtr + off8, alphaL);
  store<f64>(s.branchGCPtr + off8, gC);
  store<f64>(s.branchGRPtr + off8, gR);
  store<f64>(s.branchGTotalPtr + off8, gTotal);
  store<f64>(s.branchIHistLPtr + off8, 0.0);
  store<f64>(s.branchIHistCPtr + off8, 0.0);
  store<f64>(s.branchCurrentPtr + off8, 0.0);
  store<f64>(s.branchRPtr + off8, r);
  store<f64>(s.branchLPtr + off8, l);
  store<f64>(s.branchCPtr + off8, c);
  store<f64>(s.branchVCapPtr + off8, 0.0);
  store<f64>(s.branchIPrevPtr + off8, 0.0);
  store<u32>(s.branchIsSeriesPtr + off4, isSeries ? 1 : 0);
  store<u32>(s.branchHasZeroSeqPtr + off4, 0);
  store<u32>(s.branchPhaseIdxPtr + off4, 0);
  store<i32>(s.branchBaseIdxPtr + off4, -1);
  store<f64>(s.branchR0Ptr + off8, r);
  store<f64>(s.branchL0Ptr + off8, l);
  store<f64>(s.branchC0Ptr + off8, c);
  store<f64>(s.branchGL0Ptr + off8, 0.0);
  store<f64>(s.branchAlphaL0Ptr + off8, 1.0);
  store<f64>(s.branchGC0Ptr + off8, 0.0);
  store<f64>(s.branchGR0Ptr + off8, 0.0);
  store<f64>(s.branchGTotal0Ptr + off8, 0.0);
  store<f64>(s.branchGMutualPtr + off8, 0.0);
  store<f64>(s.branchIHistL0Ptr + off8, 0.0);
  store<f64>(s.branchIHistC0Ptr + off8, 0.0);
  store<f64>(s.branchVCap0Ptr + off8, 0.0);
  store<f64>(s.branchIPrev0Ptr + off8, 0.0);

  return idx as i32;
}

/** Adds a 3-phase mutually coupled RLC branch with positive-sequence and zero-sequence parameters. */
export function emtAddThreePhaseZeroSeqBranch(
  s: EmtSolverState,
  fromA: i32,
  toA: i32,
  fromB: i32,
  toB: i32,
  fromC: i32,
  toC: i32,
  r1: f64,
  l1: f64,
  c1: f64,
  r0: f64,
  l0: f64,
  c0: f64
): i32 {
  if (s.nBranches + 3 > s.maxBranches) return -1;
  let baseIdx = s.nBranches;

  let isSeries: bool = c1 > 0.0 && (l1 > 0.0 || r1 > 0.0);
  let dt = s.dt;

  let gR1: f64 = 0.0;
  let gL1: f64 = 0.0;
  let alphaL1: f64 = 1.0;
  let gC1: f64 = 0.0;
  let gTotal1: f64 = 0.0;

  let gR0: f64 = 0.0;
  let gL0: f64 = 0.0;
  let alphaL0: f64 = 1.0;
  let gC0: f64 = 0.0;
  let gTotal0: f64 = 0.0;
  let type: u32 = EMT_BRANCH_TYPE_PARALLEL_RLC;

  if (isSeries) {
    let zEq1 = r1 + (2.0 * l1) / dt + dt / (2.0 * c1);
    gTotal1 = zEq1 > 1e-18 ? 1.0 / zEq1 : 1e6;
    gL1 = gTotal1;
    let zEq0 = c0 > 0.0
      ? r0 + (2.0 * l0) / dt + dt / (2.0 * c0)
      : (l0 > 0.0 ? r0 + (2.0 * l0) / dt : (r0 > 0.0 ? r0 : 1e-4));
    gTotal0 = zEq0 > 1e-18 ? 1.0 / zEq0 : 1e6;
    gL0 = gTotal0;
    type = EMT_BRANCH_TYPE_SERIES_RLC;
  } else {
    let r1Eff: f64 = r1 > 0.0 ? r1 : 0.0;
    gL1 = l1 > 0.0 ? dt / (2.0 * l1 + r1Eff * dt) : 0.0;
    alphaL1 = l1 > 0.0 ? (2.0 * l1 - r1Eff * dt) / (2.0 * l1 + r1Eff * dt) : 1.0;
    gC1 = c1 > 0.0 ? (2.0 * c1) / dt : 0.0;
    gR1 = l1 == 0.0 ? (r1 > 0.0 ? 1.0 / r1 : (c1 == 0.0 ? 1e4 : 0.0)) : 0.0;
    gTotal1 = gL1 + gC1 + gR1;

    let r0Eff: f64 = r0 > 0.0 ? r0 : 0.0;
    gL0 = l0 > 0.0 ? dt / (2.0 * l0 + r0Eff * dt) : 0.0;
    alphaL0 = l0 > 0.0 ? (2.0 * l0 - r0Eff * dt) / (2.0 * l0 + r0Eff * dt) : 1.0;
    gC0 = c0 > 0.0 ? (2.0 * c0) / dt : 0.0;
    gR0 = l0 == 0.0 ? (r0 > 0.0 ? 1.0 / r0 : (c0 == 0.0 ? 1e4 : 0.0)) : 0.0;
    gTotal0 = gL0 + gC0 + gR0;
  }

  let gTotal = (2.0 * gTotal1 + gTotal0) / 3.0;
  let gMutual = (gTotal0 - gTotal1) / 3.0;

  for (let p: u32 = 0; p < 3; p++) {
    let idx = s.nBranches++;
    let fN = p == 0 ? fromA : (p == 1 ? fromB : fromC);
    let tN = p == 0 ? toA : (p == 1 ? toB : toC);
    let off4 = (idx as usize) << 2;
    let off8 = (idx as usize) << 3;
    store<i32>(s.branchFromPtr + off4, fN);
    store<i32>(s.branchToPtr + off4, tN);
    store<u32>(s.branchTypePtr + off4, type);
    store<f64>(s.branchGLPtr + off8, gL1);
    store<f64>(s.branchAlphaLPtr + off8, alphaL1);
    store<f64>(s.branchGCPtr + off8, gC1);
    store<f64>(s.branchGRPtr + off8, gR1);
    store<f64>(s.branchGTotalPtr + off8, gTotal);
    store<f64>(s.branchIHistLPtr + off8, 0.0);
    store<f64>(s.branchIHistCPtr + off8, 0.0);
    store<f64>(s.branchCurrentPtr + off8, 0.0);
    store<f64>(s.branchRPtr + off8, r1);
    store<f64>(s.branchLPtr + off8, l1);
    store<f64>(s.branchCPtr + off8, c1);
    store<f64>(s.branchVCapPtr + off8, 0.0);
    store<f64>(s.branchIPrevPtr + off8, 0.0);
    store<u32>(s.branchIsSeriesPtr + off4, isSeries ? 1 : 0);
    store<u32>(s.branchHasZeroSeqPtr + off4, 1);
    store<u32>(s.branchPhaseIdxPtr + off4, p);
    store<i32>(s.branchBaseIdxPtr + off4, baseIdx as i32);
    store<f64>(s.branchR0Ptr + off8, r0);
    store<f64>(s.branchL0Ptr + off8, l0);
    store<f64>(s.branchC0Ptr + off8, c0);
    store<f64>(s.branchGL0Ptr + off8, gL0);
    store<f64>(s.branchAlphaL0Ptr + off8, alphaL0);
    store<f64>(s.branchGC0Ptr + off8, gC0);
    store<f64>(s.branchGR0Ptr + off8, gR0);
    store<f64>(s.branchGTotal0Ptr + off8, gTotal0);
    store<f64>(s.branchGMutualPtr + off8, gMutual);
    store<f64>(s.branchIHistL0Ptr + off8, 0.0);
    store<f64>(s.branchIHistC0Ptr + off8, 0.0);
    store<f64>(s.branchVCap0Ptr + off8, 0.0);
    store<f64>(s.branchIPrev0Ptr + off8, 0.0);
  }

  return baseIdx as i32;
}

/** Adds an AC or DC Norton voltage source or ideal current source connected to `node`. */
export function emtAddSource(
  s: EmtSolverState,
  node: i32,
  vPeakKv: f64,
  freqHz: f64,
  phaseRad: f64,
  gSource: f64,
  type: u32
): i32 {
  if (s.nSources >= s.maxSources) return -1;
  let idx = s.nSources++;

  let isCurrent = type == EMT_SOURCE_TYPE_AC_CURRENT || type == EMT_SOURCE_TYPE_DC_CURRENT;
  let omega = 2.0 * Math.PI * freqHz;
  let mag = isCurrent ? vPeakKv : vPeakKv * 1000.0;
  let gVal = isCurrent ? 0.0 : (gSource > 0.0 ? gSource : 1000.0);

  store<i32>(s.sourceNodePtr + (((idx as usize)) << 2), node);
  store<u32>(s.sourceTypePtr + (((idx as usize)) << 2), type);
  store<f64>(s.sourceVPeakPtr + (((idx as usize)) << 3), mag);
  store<f64>(s.sourceOmegaPtr + (((idx as usize)) << 3), omega);
  store<f64>(s.sourcePhasePtr + (((idx as usize)) << 3), phaseRad);
  store<f64>(s.sourceGPtr + (((idx as usize)) << 3), gVal);

  return idx as i32;
}

/** Adds a 4-terminal coupled transformer winding. */
export function emtAddTransformerWinding(
  s: EmtSolverState,
  pPos: i32,
  pNeg: i32,
  sPos: i32,
  sNeg: i32,
  gLeakage: f64,
  alphaL: f64,
  turnsRatio: f64
): i32 {
  if (s.nWindings >= s.maxWindings) return -1;
  let idx = s.nWindings++;

  store<i32>(s.xfmrPPosPtr + (((idx as usize)) << 2), pPos);
  store<i32>(s.xfmrPNegPtr + (((idx as usize)) << 2), pNeg);
  store<i32>(s.xfmrSPosPtr + (((idx as usize)) << 2), sPos);
  store<i32>(s.xfmrSNegPtr + (((idx as usize)) << 2), sNeg);
  store<f64>(s.xfmrGLeakagePtr + (((idx as usize)) << 3), gLeakage);
  store<f64>(s.xfmrAlphaLPtr + (((idx as usize)) << 3), alphaL);
  store<f64>(s.xfmrTurnsRatioPtr + (((idx as usize)) << 3), turnsRatio);
  store<f64>(s.xfmrIHistPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.xfmrCurrentPPtr + (((idx as usize)) << 3), 0.0);

  return idx as i32;
}

/** Adds a time-switched fault conductance between `nodeA` and `nodeB` (or ground if `nodeB < 0`). */
export function emtAddFault(
  s: EmtSolverState,
  nodeA: i32,
  nodeB: i32,
  startSec: f64,
  endSec: f64,
  gFault: f64
): i32 {
  if (s.nFaults >= s.maxFaults) return -1;
  let idx = s.nFaults++;

  store<i32>(s.faultNodeAPtr + (((idx as usize)) << 2), nodeA);
  store<i32>(s.faultNodeBPtr + (((idx as usize)) << 2), nodeB);
  store<f64>(s.faultStartSecPtr + (((idx as usize)) << 3), startSec);
  store<f64>(s.faultEndSecPtr + (((idx as usize)) << 3), endSec);
  store<f64>(s.faultGPtr + (((idx as usize)) << 3), gFault);
  store<u32>(s.faultActivePtr + (((idx as usize)) << 2), 0);

  return idx as i32;
}

/** Adds a circuit breaker pole between `fromNode` and `toNode`. */
export function emtAddBreaker(
  s: EmtSolverState,
  fromNode: i32,
  toNode: i32,
  gClosed: f64,
  gOpen: f64,
  closedInitially: bool,
  openTimeSec: f64,
  closeTimeSec: f64,
  choppingCurrentAmp: f64
): i32 {
  if (s.nBreakers >= s.maxBreakers) return -1;
  let idx = s.nBreakers++;

  let gInit = closedInitially ? gClosed : gOpen;
  let stateInit: u32 = closedInitially ? 1 : 0;

  store<i32>(s.brkFromPtr + (((idx as usize)) << 2), fromNode);
  store<i32>(s.brkToPtr + (((idx as usize)) << 2), toNode);
  store<f64>(s.brkGClosedPtr + (((idx as usize)) << 3), gClosed);
  store<f64>(s.brkGOpenPtr + (((idx as usize)) << 3), gOpen);
  store<f64>(s.brkGCurrentPtr + (((idx as usize)) << 3), gInit);
  store<f64>(s.brkOpenTimePtr + (((idx as usize)) << 3), openTimeSec);
  store<f64>(s.brkCloseTimePtr + (((idx as usize)) << 3), closeTimeSec);
  store<f64>(s.brkChopAmpPtr + (((idx as usize)) << 3), choppingCurrentAmp);
  store<f64>(s.brkCurrentPtr + (((idx as usize)) << 3), 0.0);
  store<u32>(s.brkStatePtr + (((idx as usize)) << 2), stateInit);
  store<u32>(s.brkIsDiodePtr + (((idx as usize)) << 2), 0);
  store<u32>(s.brkPendingClosePtr + (((idx as usize)) << 2), 0);

  return idx as i32;
}

/** Configures breaker pole `brkIdx` as an ideal unidirectional diode. */
export function emtSetBreakerDiode(s: EmtSolverState, brkIdx: u32, isDiode: bool): void {
  if (brkIdx >= s.nBreakers) return;
  store<u32>(s.brkIsDiodePtr + (((brkIdx as usize)) << 2), isDiode ? 1 : 0);
}

/** Applies an external open/close command to breaker `brkIdx` (1=trip, 2=status_open, 3=status_close). */
export function emtSetBreakerCommand(s: EmtSolverState, brkIdx: u32, cmd: u32): void {
  if (brkIdx >= s.nBreakers) return;
  let off4 = (brkIdx as usize) << 2;
  let state = load<u32>(s.brkStatePtr + off4);
  if (cmd == 1) {
    if (state == 1) store<u32>(s.brkStatePtr + off4, 2);
  } else if (cmd == 2) {
    store<u32>(s.brkPendingClosePtr + off4, 0);
    if (state == 1) store<u32>(s.brkStatePtr + off4, 2);
  } else if (cmd == 3) {
    if (state == 2) store<u32>(s.brkStatePtr + off4, 1);
    else if (state == 0 || state == 3) store<u32>(s.brkPendingClosePtr + off4, 1);
  }
}

/** Registers an external Norton equivalent injection port at `node` with shunt conductance `gEq`. */
export function emtAddExternalNortonPort(s: EmtSolverState, node: i32, gEq: f64): i32 {
  if (s.nExtPorts >= s.maxExtPorts) return -1;
  let idx = s.nExtPorts++;
  store<i32>(s.extPortNodePtr + (((idx as usize)) << 2), node);
  store<f64>(s.extPortGEqPtr + (((idx as usize)) << 3), gEq);
  store<f64>(s.extPortIInjPtr + (((idx as usize)) << 3), 0.0);
  return idx as i32;
}

/** Updates the Norton current injection (Amperes) for external port `portIdx`. */
export function emtSetExternalNortonCurrent(s: EmtSolverState, portIdx: u32, iInjAmp: f64): void {
  if (portIdx >= s.nExtPorts) return;
  store<f64>(s.extPortIInjPtr + (((portIdx as usize)) << 3), iInjAmp);
}

/** Seeds initial nodal voltage at $t = 0^-$ for steady-state initialization. */
export function emtSetNodeVoltage(s: EmtSolverState, nodeIdx: u32, vVolts: f64): void {
  if (nodeIdx >= s.nNodes) return;
  let off8 = (nodeIdx as usize) << 3;
  store<f64>(s.vVecPtr + off8, vVolts);
  store<f64>(s.vPrevPtr + off8, vVolts);
}

/** Seeds initial RLC / Series-RLC / Zero-Seq companion history state at $t = 0^-$. */
export function emtSetBranchState(
  s: EmtSolverState,
  branchIdx: u32,
  iHistL: f64,
  iHistC: f64,
  current: f64,
  vCap: f64,
  iPrev: f64,
  iHistL0: f64,
  iHistC0: f64,
  vCap0: f64,
  iPrev0: f64
): void {
  if (branchIdx >= s.nBranches) return;
  let off8 = (branchIdx as usize) << 3;
  store<f64>(s.branchIHistLPtr + off8, iHistL);
  store<f64>(s.branchIHistCPtr + off8, iHistC);
  store<f64>(s.branchCurrentPtr + off8, current);
  store<f64>(s.branchVCapPtr + off8, vCap);
  store<f64>(s.branchIPrevPtr + off8, iPrev);
  store<f64>(s.branchIHistL0Ptr + off8, iHistL0);
  store<f64>(s.branchIHistC0Ptr + off8, iHistC0);
  store<f64>(s.branchVCap0Ptr + off8, vCap0);
  store<f64>(s.branchIPrev0Ptr + off8, iPrev0);
}

/** Seeds initial transformer winding history current at $t = 0^-$. */
export function emtSetXfmrState(s: EmtSolverState, xfmrIdx: u32, iHistP: f64, currentP: f64): void {
  if (xfmrIdx >= s.nWindings) return;
  let off8 = (xfmrIdx as usize) << 3;
  store<f64>(s.xfmrIHistPtr + off8, iHistP);
  store<f64>(s.xfmrCurrentPPtr + off8, currentP);
}

/** Seeds initial breaker pole current at $t = 0^-$. */
export function emtSetBreakerCurrent(s: EmtSolverState, brkIdx: u32, current: f64): void {
  if (brkIdx >= s.nBreakers) return;
  store<f64>(s.brkCurrentPtr + (((brkIdx as usize)) << 3), current);
}

/** Evaluates discrete fault and breaker switching events at time `t`, refactorizing $[G]$ and applying CDA if topology changed. */
export function emtProcessSwitchingEvents(s: EmtSolverState, t: f64): void {
  let topologyChanged: bool = false;
  for (let f: u32 = 0; f < s.nFaults; f++) {
    let startSec = load<f64>(s.faultStartSecPtr + (((f as usize)) << 3));
    let endSec = load<f64>(s.faultEndSecPtr + (((f as usize)) << 3));
    let isActive = load<u32>(s.faultActivePtr + (((f as usize)) << 2)) != 0;
    let shouldActive = t >= startSec && t < endSec;
    if (shouldActive != isActive) {
      let nodeA = load<i32>(s.faultNodeAPtr + (((f as usize)) << 2));
      let nodeB = load<i32>(s.faultNodeBPtr + (((f as usize)) << 2));
      let gFault = load<f64>(s.faultGPtr + (((f as usize)) << 3));
      let deltaG = shouldActive ? gFault : -gFault;
      if (nodeB >= 0) {
        s.stampConductance(nodeA, nodeB, deltaG);
      } else {
        s.stampShunt(nodeA, deltaG);
      }
      store<u32>(s.faultActivePtr + (((f as usize)) << 2), shouldActive ? 1 : 0);
      topologyChanged = true;
    }
  }

  for (let brk: u32 = 0; brk < s.nBreakers; brk++) {
    let off4 = (brk as usize) << 2;
    let off8 = (brk as usize) << 3;
    let state = load<u32>(s.brkStatePtr + off4);
    let pendingClose = load<u32>(s.brkPendingClosePtr + off4);
    let openTime = load<f64>(s.brkOpenTimePtr + off8);
    let closeTime = load<f64>(s.brkCloseTimePtr + off8);
    if ((state == 0 || state == 3) && (pendingClose != 0 || (state == 0 && t >= closeTime))) {
      store<u32>(s.brkPendingClosePtr + off4, 0);
      let fromNode = load<i32>(s.brkFromPtr + off4);
      let toNode = load<i32>(s.brkToPtr + off4);
      let gClosed = load<f64>(s.brkGClosedPtr + off8);
      let gCur = load<f64>(s.brkGCurrentPtr + off8);
      s.stampConductance(fromNode, toNode, gClosed - gCur);
      store<f64>(s.brkGCurrentPtr + off8, gClosed);
      store<u32>(s.brkStatePtr + off4, 1);
      topologyChanged = true;
    } else if (state == 1 && t >= openTime) {
      store<u32>(s.brkStatePtr + off4, 2);
    }
  }

  if (topologyChanged) {
    s.factorizeCurrentG();
    emtApplyCdaDamping(s);
  }
}

/** Injects AC/DC voltage/current sources and external Norton port currents into `bVec`. */
export function emtInjectSourcesAndExtPorts(s: EmtSolverState, n: u32, t: f64): void {
  for (let src: u32 = 0; src < s.nSources; src++) {
    let node = load<i32>(s.sourceNodePtr + (((src as usize)) << 2));
    if (node >= 0 && (node as u32) < n) {
      let type = load<u32>(s.sourceTypePtr + (((src as usize)) << 2));
      let mag = load<f64>(s.sourceVPeakPtr + (((src as usize)) << 3));
      let omega = load<f64>(s.sourceOmegaPtr + (((src as usize)) << 3));
      let phase = load<f64>(s.sourcePhasePtr + (((src as usize)) << 3));
      let gSource = load<f64>(s.sourceGPtr + (((src as usize)) << 3));

      let bPtr = s.bVecPtr + (((node as usize)) << 3);
      if (type == EMT_SOURCE_TYPE_AC_VOLTAGE) {
        store<f64>(bPtr, load<f64>(bPtr) + gSource * (mag * Math.sin(omega * t + phase)));
      } else if (type == EMT_SOURCE_TYPE_DC_VOLTAGE) {
        store<f64>(bPtr, load<f64>(bPtr) + gSource * mag);
      } else if (type == EMT_SOURCE_TYPE_AC_CURRENT) {
        store<f64>(bPtr, load<f64>(bPtr) + mag * Math.sin(omega * t + phase));
      } else if (type == EMT_SOURCE_TYPE_DC_CURRENT) {
        store<f64>(bPtr, load<f64>(bPtr) + mag);
      }
    }
  }
}

/** Injects external Norton port currents (FMU IBR / co-simulation). */
export function emtInjectExtPortCurrents(s: EmtSolverState, n: u32): void {
  for (let ep: u32 = 0; ep < s.nExtPorts; ep++) {
    let node = load<i32>(s.extPortNodePtr + (((ep as usize)) << 2));
    if (node >= 0 && (node as u32) < n) {
      let iInj = load<f64>(s.extPortIInjPtr + (((ep as usize)) << 3));
      let p = s.bVecPtr + (((node as usize)) << 3);
      store<f64>(p, load<f64>(p) + iInj);
    }
  }
}

/** Subtracts RLC branch and coupled transformer winding history currents from `bVec`. */
export function emtSubtractBranchAndXfmrHistory(s: EmtSolverState, n: u32): void {
  for (let b: u32 = 0; b < s.nBranches; b++) {
    let off4 = (b as usize) << 2;
    let off8 = (b as usize) << 3;
    let fromNode = load<i32>(s.branchFromPtr + off4);
    let toNode = load<i32>(s.branchToPtr + off4);
    let iHistL = load<f64>(s.branchIHistLPtr + off8);
    let iHistC = load<f64>(s.branchIHistCPtr + off8);
    let iHistL0 = load<f64>(s.branchIHistL0Ptr + off8);
    let iHistC0 = load<f64>(s.branchIHistC0Ptr + off8);
    let iHistTotal = iHistL + iHistC + iHistL0 + iHistC0;

    if (fromNode >= 0 && (fromNode as u32) < n) {
      let bPtr = s.bVecPtr + (((fromNode as usize)) << 3);
      store<f64>(bPtr, load<f64>(bPtr) - iHistTotal);
    }
    if (toNode >= 0 && (toNode as u32) < n) {
      let bPtr = s.bVecPtr + (((toNode as usize)) << 3);
      store<f64>(bPtr, load<f64>(bPtr) + iHistTotal);
    }
  }

  for (let w: u32 = 0; w < s.nWindings; w++) {
    let pPos = load<i32>(s.xfmrPPosPtr + (((w as usize)) << 2));
    let pNeg = load<i32>(s.xfmrPNegPtr + (((w as usize)) << 2));
    let sPos = load<i32>(s.xfmrSPosPtr + (((w as usize)) << 2));
    let sNeg = load<i32>(s.xfmrSNegPtr + (((w as usize)) << 2));
    let a = load<f64>(s.xfmrTurnsRatioPtr + (((w as usize)) << 3));
    let iHistP = load<f64>(s.xfmrIHistPtr + (((w as usize)) << 3));
    let iHistS = -a * iHistP;

    if (pPos >= 0 && (pPos as u32) < n) {
      let p = s.bVecPtr + (((pPos as usize)) << 3);
      store<f64>(p, load<f64>(p) - iHistP);
    }
    if (pNeg >= 0 && (pNeg as u32) < n) {
      let p = s.bVecPtr + (((pNeg as usize)) << 3);
      store<f64>(p, load<f64>(p) + iHistP);
    }
    if (sPos >= 0 && (sPos as u32) < n) {
      let p = s.bVecPtr + (((sPos as usize)) << 3);
      store<f64>(p, load<f64>(p) - iHistS);
    }
    if (sNeg >= 0 && (sNeg as u32) < n) {
      let p = s.bVecPtr + (((sNeg as usize)) << 3);
      store<f64>(p, load<f64>(p) + iHistS);
    }
  }
}

/** Checks circuit breaker zero-crossings and ideal diode switching with linear sub-step interpolation. */
export function emtCheckBreakerZeroCrossings(
  s: EmtSolverState,
  n: u32,
  vVec: UnmanagedFloat64Array
): bool {
  let breakerZeroCrossed: bool = false;
  let minAlpha: f64 = 1.0;
  for (let brk: u32 = 0; brk < s.nBreakers; brk++) {
    let off4 = (brk as usize) << 2;
    let off8 = (brk as usize) << 3;
    let fromNode = load<i32>(s.brkFromPtr + off4);
    let toNode = load<i32>(s.brkToPtr + off4);
    let vFrom: f64 = (fromNode >= 0 && (fromNode as u32) < n) ? vVec[fromNode] : 0.0;
    let vTo: f64 = (toNode >= 0 && (toNode as u32) < n) ? vVec[toNode] : 0.0;
    let gCur = load<f64>(s.brkGCurrentPtr + off8);
    let newCurrent = (vFrom - vTo) * gCur;
    let prevCurrent = load<f64>(s.brkCurrentPtr + off8);

    let state = load<u32>(s.brkStatePtr + off4);
    let isDiode = load<u32>(s.brkIsDiodePtr + off4) != 0;
    if (isDiode) {
      if (state == 1) {
        if (newCurrent < 0.0) {
          state = 2;
          store<u32>(s.brkStatePtr + off4, 2);
        }
      } else if (vFrom - vTo > 0.0) {
        store<u32>(s.brkPendingClosePtr + off4, 1);
      }
    }

    if (state == 2) {
      let chopAmp = load<f64>(s.brkChopAmpPtr + off8);
      let crossedZero = prevCurrent * newCurrent <= 0.0 && s.stepCount > 0;
      let belowChop = Math.abs(newCurrent) <= chopAmp;
      if (crossedZero || belowChop || isDiode) {
        let denom = Math.abs(prevCurrent) + Math.abs(newCurrent);
        let alpha: f64 = (crossedZero && denom > 1e-12) ? (Math.abs(prevCurrent) / denom) : 1.0;
        if (alpha < minAlpha) minAlpha = alpha;

        let gOpen = load<f64>(s.brkGOpenPtr + off8);
        s.stampConductance(fromNode, toNode, gOpen - gCur);
        store<f64>(s.brkGCurrentPtr + off8, gOpen);
        newCurrent = 0.0;
        store<u32>(s.brkStatePtr + off4, 3);
        breakerZeroCrossed = true;
      }
    }

    store<f64>(s.brkCurrentPtr + off8, newCurrent);
  }

  if (breakerZeroCrossed) {
    if (s.enableInterpolation && s.stepCount > 0 && minAlpha < 1.0) {
      for (let i: u32 = 0; i < n; i++) {
        let offset = (i as usize) << 3;
        let vp = load<f64>(s.vPrevPtr + offset);
        let vc = load<f64>(s.vVecPtr + offset);
        store<f64>(s.vVecPtr + offset, (1.0 - minAlpha) * vp + minAlpha * vc);
      }
    }
    s.factorizeCurrentG();
  }
  return breakerZeroCrossed;
}

/** Updates RLC / Series-RLC / Zero-Sequence branch currents and coupled transformer windings for the next step. */
export function emtUpdateBranchesAndWindings(
  s: EmtSolverState,
  n: u32,
  dt: f64,
  vVec: UnmanagedFloat64Array,
  breakerZeroCrossed: bool
): void {
  for (let b: u32 = 0; b < s.nBranches; b++) {
    let off4 = (b as usize) << 2;
    let off8 = (b as usize) << 3;
    let fromNode = load<i32>(s.branchFromPtr + off4);
    let toNode = load<i32>(s.branchToPtr + off4);
    let vFrom: f64 = (fromNode >= 0 && (fromNode as u32) < n) ? vVec[fromNode] : 0.0;
    let vTo: f64 = (toNode >= 0 && (toNode as u32) < n) ? vVec[toNode] : 0.0;
    let vBranch = vFrom - vTo;
    let vDiff = vBranch;
    let vZero: f64 = 0.0;

    let hasZeroSeq = load<u32>(s.branchHasZeroSeqPtr + off4) != 0;
    let baseIdxU = load<i32>(s.branchBaseIdxPtr + off4);
    if (hasZeroSeq && baseIdxU >= 0 && (<u32>baseIdxU) + 2 < s.nBranches) {
      let bi = <u32>baseIdxU;
      let f0 = load<i32>(s.branchFromPtr + (((bi as usize)) << 2));
      let t0 = load<i32>(s.branchToPtr + (((bi as usize)) << 2));
      let f1 = load<i32>(s.branchFromPtr + ((((bi + 1) as usize)) << 2));
      let t1 = load<i32>(s.branchToPtr + ((((bi + 1) as usize)) << 2));
      let f2 = load<i32>(s.branchFromPtr + ((((bi + 2) as usize)) << 2));
      let t2 = load<i32>(s.branchToPtr + ((((bi + 2) as usize)) << 2));
      let v0Br: f64 = ((f0 >= 0 && (<u32>f0) < n) ? vVec[f0] : 0.0) - ((t0 >= 0 && (<u32>t0) < n) ? vVec[t0] : 0.0);
      let v1Br: f64 = ((f1 >= 0 && (<u32>f1) < n) ? vVec[f1] : 0.0) - ((t1 >= 0 && (<u32>t1) < n) ? vVec[t1] : 0.0);
      let v2Br: f64 = ((f2 >= 0 && (<u32>f2) < n) ? vVec[f2] : 0.0) - ((t2 >= 0 && (<u32>t2) < n) ? vVec[t2] : 0.0);
      vZero = (v0Br + v1Br + v2Br) / 3.0;
      vDiff = vBranch - vZero;
    }

    let isSeries = load<u32>(s.branchIsSeriesPtr + off4) != 0;
    let gL = load<f64>(s.branchGLPtr + off8);
    let alphaL = load<f64>(s.branchAlphaLPtr + off8);
    let gC = load<f64>(s.branchGCPtr + off8);
    let gR = load<f64>(s.branchGRPtr + off8);
    let iHistL = load<f64>(s.branchIHistLPtr + off8);
    let iHistC = load<f64>(s.branchIHistCPtr + off8);

    let iBranch: f64 = 0.0;
    if (isSeries) {
      let r1 = load<f64>(s.branchRPtr + off8);
      let l1 = load<f64>(s.branchLPtr + off8);
      let c1 = load<f64>(s.branchCPtr + off8);
      let rC1: f64 = c1 > 0.0 ? dt / (2.0 * c1) : 0.0;
      let rL1: f64 = (2.0 * l1) / dt;
      let i1 = gL * vDiff + iHistL;
      let vCapPrev = load<f64>(s.branchVCapPtr + off8);
      let iPrev1 = load<f64>(s.branchIPrevPtr + off8);
      let vcNew = vCapPrev + rC1 * (i1 + iPrev1);
      store<f64>(s.branchVCapPtr + off8, vcNew);
      store<f64>(s.branchIPrevPtr + off8, i1);
      let nextHistL: f64 = (breakerZeroCrossed && s.enableCda)
        ? gL * (rL1 * i1 - vcNew)
        : (l1 > 0.0
            ? gL * (vDiff + (rL1 - r1 - rC1) * i1 - 2.0 * vcNew)
            : -gL * (vcNew + rC1 * i1));
      store<f64>(s.branchIHistLPtr + off8, nextHistL);
      iBranch += i1;

      if (hasZeroSeq) {
        let r0 = load<f64>(s.branchR0Ptr + off8);
        let l0 = load<f64>(s.branchL0Ptr + off8);
        let c0 = load<f64>(s.branchC0Ptr + off8);
        let gTotal0 = load<f64>(s.branchGTotal0Ptr + off8);
        let iHistL0 = load<f64>(s.branchIHistL0Ptr + off8);
        let rC0: f64 = c0 > 0.0 ? dt / (2.0 * c0) : 0.0;
        let rL0: f64 = (2.0 * l0) / dt;
        let i0 = gTotal0 * vZero + iHistL0;
        let vc0Prev = load<f64>(s.branchVCap0Ptr + off8);
        let iPrev0 = load<f64>(s.branchIPrev0Ptr + off8);
        let vc0New = vc0Prev + rC0 * (i0 + iPrev0);
        store<f64>(s.branchVCap0Ptr + off8, vc0New);
        store<f64>(s.branchIPrev0Ptr + off8, i0);
        let nextHistL0: f64 = (breakerZeroCrossed && s.enableCda)
          ? gTotal0 * (rL0 * i0 - vc0New)
          : (l0 > 0.0
              ? gTotal0 * (vZero + (rL0 - r0 - rC0) * i0 - 2.0 * vc0New)
              : -gTotal0 * (vc0New + rC0 * i0));
        store<f64>(s.branchIHistL0Ptr + off8, nextHistL0);
        iBranch += i0;
      }
    } else {
      if (gL > 0.0) {
        let iL = gL * vDiff + iHistL;
        if (breakerZeroCrossed && s.enableCda) {
          store<f64>(s.branchIHistLPtr + off8, iL);
        } else {
          store<f64>(s.branchIHistLPtr + off8, alphaL * iL + gL * vDiff);
        }
        iBranch += iL;
      }
      if (gC > 0.0) {
        let iC = gC * vDiff + iHistC;
        if (breakerZeroCrossed && s.enableCda) {
          store<f64>(s.branchIHistCPtr + off8, -gC * vDiff);
        } else {
          store<f64>(s.branchIHistCPtr + off8, -iC - gC * vDiff);
        }
        iBranch += iC;
      }
      if (gR > 0.0 && gL == 0.0) {
        iBranch += vDiff * gR;
      }

      if (hasZeroSeq) {
        let gL0 = load<f64>(s.branchGL0Ptr + off8);
        let alphaL0 = load<f64>(s.branchAlphaL0Ptr + off8);
        let gC0 = load<f64>(s.branchGC0Ptr + off8);
        let gR0 = load<f64>(s.branchGR0Ptr + off8);
        let iHistL0 = load<f64>(s.branchIHistL0Ptr + off8);
        let iHistC0 = load<f64>(s.branchIHistC0Ptr + off8);
        if (gL0 > 0.0) {
          let iL0 = gL0 * vZero + iHistL0;
          if (breakerZeroCrossed && s.enableCda) {
            store<f64>(s.branchIHistL0Ptr + off8, iL0);
          } else {
            store<f64>(s.branchIHistL0Ptr + off8, alphaL0 * iL0 + gL0 * vZero);
          }
          iBranch += iL0;
        }
        if (gC0 > 0.0) {
          let iC0 = gC0 * vZero + iHistC0;
          if (breakerZeroCrossed && s.enableCda) {
            store<f64>(s.branchIHistC0Ptr + off8, -gC0 * vZero);
          } else {
            store<f64>(s.branchIHistC0Ptr + off8, -iC0 - gC0 * vZero);
          }
          iBranch += iC0;
        }
        if (gR0 > 0.0 && gL0 == 0.0) {
          iBranch += vZero * gR0;
        }
      }
    }

    store<f64>(s.branchCurrentPtr + off8, iBranch);
  }

  for (let w: u32 = 0; w < s.nWindings; w++) {
    let pPos = load<i32>(s.xfmrPPosPtr + (((w as usize)) << 2));
    let pNeg = load<i32>(s.xfmrPNegPtr + (((w as usize)) << 2));
    let sPos = load<i32>(s.xfmrSPosPtr + (((w as usize)) << 2));
    let sNeg = load<i32>(s.xfmrSNegPtr + (((w as usize)) << 2));
    let vpPos: f64 = (pPos >= 0 && (pPos as u32) < n) ? vVec[pPos] : 0.0;
    let vpNeg: f64 = (pNeg >= 0 && (pNeg as u32) < n) ? vVec[pNeg] : 0.0;
    let vsPos: f64 = (sPos >= 0 && (sPos as u32) < n) ? vVec[sPos] : 0.0;
    let vsNeg: f64 = (sNeg >= 0 && (sNeg as u32) < n) ? vVec[sNeg] : 0.0;

    let a = load<f64>(s.xfmrTurnsRatioPtr + (((w as usize)) << 3));
    let g = load<f64>(s.xfmrGLeakagePtr + (((w as usize)) << 3));
    let alphaL = load<f64>(s.xfmrAlphaLPtr + (((w as usize)) << 3));
    let iHistP = load<f64>(s.xfmrIHistPtr + (((w as usize)) << 3));

    let vWind = (vpPos - vpNeg) - a * (vsPos - vsNeg);
    let iPrimary = g * vWind + iHistP;
    store<f64>(s.xfmrCurrentPPtr + (((w as usize)) << 3), iPrimary);
    if (breakerZeroCrossed && s.enableCda) {
      store<f64>(s.xfmrIHistPtr + (((w as usize)) << 3), iPrimary);
    } else {
      store<f64>(s.xfmrIHistPtr + (((w as usize)) << 3), alphaL * iPrimary + g * vWind);
    }
  }
}

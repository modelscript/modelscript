// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Simultaneous Implicit Trapezoidal RMS DAE Solver & Event Engine.
// Supports GENROU-style 4th-order synchronous machines, IEEE non-windup AVR,
// TGOV1 governor, PSS2A stabilizer, IBRs (GFL/GFM), dynamic loads, FACTS/HVDC,
// constant-Z loads, and discrete fault/switching/relay events.
// Wired onto `core/math`, `mem/arena`, `math/sparse`, and `math/sparse-lu`.

import { PI, TAU, abs, atan2, cos, isFinite, max, min, pow, sin, sqrt } from "../../core/math";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { CsrMatrix } from "../../math/sparse";
import { sparseLuSolveCsr } from "../../math/sparse-lu";
import {
  PbOut,
  pbClamp,
  pbDeadband,
  pbLeadLagInto,
  pbNonWindupIntegrator,
  pbNonWindupLagInto,
  pbQuadraticSat,
  pbWashoutInto,
} from "./power-blocks";
import { DyrModelKind } from "./models/registry";
import { PowerFlowSolver, pfBuildYbusKernel } from "./power-flow";

// Event kinds:
//   1 = Bus 3-phase fault
//   2 = Clear bus fault
//   3 = Branch trip
//   4 = Generator trip
//   5 = Bus load step
//   6 = IBR trip
//   7 = Dynamic load trip
//   8 = FACTS/HVDC trip
export struct RmsDaeEvent {
  kind: i32;
  targetIdx: i32;
  applied: i32;
  timeSec: f64;
  rFaultPu: f64;
  xFaultPu: f64;
  deltaP: f64;
  deltaQ: f64;
}

export class RmsDaeSystem {
  x: f64*;
  y: f64*;
  nStates: i32;
  nAlg: i32;
  nBuses: i32;
  nMachines: i32;
  maxMachines: i32;
  nEvents: i32;
  maxEvents: i32;
  probeBusIdx: i32;
  tNow: f64;
  omegaBase: f64;
  pf: PowerFlowSolver;

  // Event SoA (maxEvents)
  evKind: i32*;
  evTargetIdx: i32*;
  evApplied: i32*;
  evTimeSec: f64*;
  evRFaultPu: f64*;
  evXFaultPu: f64*;
  evDeltaP: f64*;
  evDeltaQ: f64*;

  // Bus SoA (nBuses)
  busLoadP0: f64*;
  busLoadQ0: f64*;
  busLoadExplicit: i32*;
  busLoadG: f64*;
  busLoadB: f64*;
  busFaultG: f64*;
  busFaultB: f64*;
  busMachStart: i32*;
  busMachList: i32*;
  busIrGen: f64*;
  busIiGen: f64*;

  // Machine SoA (maxMachines)
  machBus: i32*;
  machOnline: i32*;
  machStateOff: i32*;
  machNStates: i32*;
  machMbase: f64*;
  machH: f64*;
  machD: f64*;
  machRa: f64*;
  machXd: f64*;
  machXq: f64*;
  machXdp: f64*;
  machXqp: f64*;
  machTd0p: f64*;
  machTq0p: f64*;
  machXl: f64*;
  machS10: f64*;
  machS12: f64*;
  machEfd0: f64*;
  machPm0: f64*;

  // Exciter (AVR - non-windup lag)
  machHasAvr: i32*;
  machKa: f64*;
  machTa: f64*;
  machVrMin: f64*;
  machVrMax: f64*;
  machVref: f64*;

  // Governor (TGOV1 - non-windup valve + lead-lag turbine)
  machHasGov: i32*;
  machR: f64*;
  machT1: f64*;
  machT2: f64*;
  machT3: f64*;
  machVMin: f64*;
  machVMax: f64*;
  machPref: f64*;

  // Stabilizer (PSS2A - washout + lead-lag)
  machHasPss: i32*;
  machKs1: f64*;
  machTw1: f64*;
  machT1Pss: f64*;
  machT2Pss: f64*;
  machVsMin: f64*;
  machVsMax: f64*;

  // Solver scratch buffers (sized for maxStates + 2*nBuses)
  xPrev: f64*;
  fPrev: f64*;
  fCur: f64*;
  gCur: f64*;
  resVec: f64*;
  rhsVec: f64*;
  dzVec: f64*;
  clampFlags: i32*;
  clampTargets: f64*;
  pbDx: f64*;
  pbY: f64*;
  pbClamped: i32*;
  pbAlg: i32*;
  cTmp: f64*;
  admTmp: f64*;

  // Extended device counts & capacities
  nIbrs: i32;
  maxIbrs: i32;
  nDynLoads: i32;
  maxDynLoads: i32;
  nFacts: i32;
  maxFacts: i32;
  nRelays: i32;
  maxRelays: i32;

  // Bus-to-device CSR indices
  busIbrStart: i32*;
  busIbrList: i32*;
  busDynLoadStart: i32*;
  busDynLoadList: i32*;
  busFactsStart: i32*;
  busFactsList: i32*;

  // IBR SoA
  ibrBus: i32*;
  ibrKind: i32*;
  ibrOnline: i32*;
  ibrStateOff: i32*;
  ibrMbase: f64*;
  ibrImax: f64*;
  ibrKqv: f64*;
  ibrDbd: f64*;
  ibrTg: f64*;
  ibrMp: f64*;
  ibrMq: f64*;
  ibrH: f64*;
  ibrXv: f64*;
  ibrP0: f64*;
  ibrQ0: f64*;
  ibrVref: f64*;
  ibrE0: f64*;

  // Dynamic Load SoA
  loadBus: i32*;
  loadKind: i32*;
  loadOnline: i32*;
  loadStateOff: i32*;
  loadP0Spec: f64*;
  loadQ0Spec: f64*;
  loadP0: f64*;
  loadQ0: f64*;
  loadV0: f64*;
  loadFMot: f64*;
  loadHMot: f64*;
  loadRr: f64*;
  loadXlr: f64*;
  loadDExp: f64*;
  loadS0: f64*;
  loadScale: f64*;
  loadBmag: f64*;

  // FACTS / HVDC SoA
  factsBus: i32*;
  factsKind: i32*;
  factsOnline: i32*;
  factsStateOff: i32*;
  factsP0: f64*;
  factsQ0: f64*;
  factsVref: f64*;
  factsGain: f64*;
  factsTreg: f64*;
  factsBmin: f64*;
  factsBmax: f64*;
  factsB0: f64*;

  // Protection Relay SoA
  relayBus: i32*;
  relayKind: i32*;
  relayTargetKind: i32*;
  relayTargetIdx: i32*;
  relayTripped: i32*;
  relayVlow: f64*;
  relayVhigh: f64*;
  relayTpickup: f64*;
  relayTimer: f64*;
  relayPrevAngle: f64*;
}

export function rmsDaeNew(
  pf: PowerFlowSolver,
  maxMachines: i32,
  maxEvents: i32
): RmsDaeSystem {
  let nb: i32 = pf.nBuses if pf.nBuses > 0 else 1;
  let mm: i32 = maxMachines if maxMachines > 0 else 1;
  let me: i32 = maxEvents if maxEvents > 0 else 1;
  let maxDev: i32 = mm if mm > nb else nb;
  if (maxDev < 32) maxDev = 32;
  let maxStates: i32 = mm * 9 + maxDev * 6;
  let maxDim: i32 = maxStates + 2 * nb;

  let nbU: usize = nb as usize;
  let mmU: usize = mm as usize;
  let meU: usize = me as usize;
  let mdU: usize = maxDev as usize;
  let msU: usize = maxStates as usize;
  let dimU: usize = maxDim as usize;

  let sys: RmsDaeSystem = 0 as RmsDaeSystem;
  unsafe {
    sys = alloc(sizeof(RmsDaeSystem)) as RmsDaeSystem;
    sys.probeBusIdx = 0;
    sys.x = alloc(msU * 8usize) as f64*;
    sys.y = alloc(2usize * nbU * 8usize) as f64*;
    sys.nStates = 0;
    sys.nAlg = 2 * pf.nBuses;
    sys.nBuses = pf.nBuses;
    sys.nMachines = 0;
    sys.maxMachines = maxMachines;
    sys.nEvents = 0;
    sys.maxEvents = maxEvents;
    sys.tNow = 0.0;
    sys.omegaBase = TAU * 60.0;
    sys.pf = pf;

    sys.evKind = alloc(meU * 4usize) as i32*;
    sys.evTargetIdx = alloc(meU * 4usize) as i32*;
    sys.evApplied = alloc(meU * 4usize) as i32*;
    sys.evTimeSec = alloc(meU * 8usize) as f64*;
    sys.evRFaultPu = alloc(meU * 8usize) as f64*;
    sys.evXFaultPu = alloc(meU * 8usize) as f64*;
    sys.evDeltaP = alloc(meU * 8usize) as f64*;
    sys.evDeltaQ = alloc(meU * 8usize) as f64*;

    sys.busLoadP0 = alloc(nbU * 8usize) as f64*;
    sys.busLoadQ0 = alloc(nbU * 8usize) as f64*;
    sys.busLoadExplicit = alloc(nbU * 4usize) as i32*;
    sys.busLoadG = alloc(nbU * 8usize) as f64*;
    sys.busLoadB = alloc(nbU * 8usize) as f64*;
    sys.busFaultG = alloc(nbU * 8usize) as f64*;
    sys.busFaultB = alloc(nbU * 8usize) as f64*;
    sys.busMachStart = alloc((nbU + 1usize) * 4usize) as i32*;
    sys.busMachList = alloc(mmU * 4usize) as i32*;
    sys.busIrGen = alloc(nbU * 8usize) as f64*;
    sys.busIiGen = alloc(nbU * 8usize) as f64*;

    for (let i: i32 = 0; i < nb; i += 1) {
      sys.busLoadP0[i] = 0.0;
      sys.busLoadQ0[i] = 0.0;
      sys.busLoadExplicit[i] = 0;
      sys.busLoadG[i] = 0.0;
      sys.busLoadB[i] = 0.0;
      sys.busFaultG[i] = 0.0;
      sys.busFaultB[i] = 0.0;
      sys.busMachStart[i] = 0;
    }
    sys.busMachStart[nb] = 0;

    sys.machBus = alloc(mmU * 4usize) as i32*;
    sys.machOnline = alloc(mmU * 4usize) as i32*;
    sys.machStateOff = alloc(mmU * 4usize) as i32*;
    sys.machNStates = alloc(mmU * 4usize) as i32*;
    sys.machMbase = alloc(mmU * 8usize) as f64*;
    sys.machH = alloc(mmU * 8usize) as f64*;
    sys.machD = alloc(mmU * 8usize) as f64*;
    sys.machRa = alloc(mmU * 8usize) as f64*;
    sys.machXd = alloc(mmU * 8usize) as f64*;
    sys.machXq = alloc(mmU * 8usize) as f64*;
    sys.machXdp = alloc(mmU * 8usize) as f64*;
    sys.machXqp = alloc(mmU * 8usize) as f64*;
    sys.machTd0p = alloc(mmU * 8usize) as f64*;
    sys.machTq0p = alloc(mmU * 8usize) as f64*;
    sys.machXl = alloc(mmU * 8usize) as f64*;
    sys.machS10 = alloc(mmU * 8usize) as f64*;
    sys.machS12 = alloc(mmU * 8usize) as f64*;
    sys.machEfd0 = alloc(mmU * 8usize) as f64*;
    sys.machPm0 = alloc(mmU * 8usize) as f64*;

    sys.machHasAvr = alloc(mmU * 4usize) as i32*;
    sys.machKa = alloc(mmU * 8usize) as f64*;
    sys.machTa = alloc(mmU * 8usize) as f64*;
    sys.machVrMin = alloc(mmU * 8usize) as f64*;
    sys.machVrMax = alloc(mmU * 8usize) as f64*;
    sys.machVref = alloc(mmU * 8usize) as f64*;

    sys.machHasGov = alloc(mmU * 4usize) as i32*;
    sys.machR = alloc(mmU * 8usize) as f64*;
    sys.machT1 = alloc(mmU * 8usize) as f64*;
    sys.machT2 = alloc(mmU * 8usize) as f64*;
    sys.machT3 = alloc(mmU * 8usize) as f64*;
    sys.machVMin = alloc(mmU * 8usize) as f64*;
    sys.machVMax = alloc(mmU * 8usize) as f64*;
    sys.machPref = alloc(mmU * 8usize) as f64*;

    sys.machHasPss = alloc(mmU * 4usize) as i32*;
    sys.machKs1 = alloc(mmU * 8usize) as f64*;
    sys.machTw1 = alloc(mmU * 8usize) as f64*;
    sys.machT1Pss = alloc(mmU * 8usize) as f64*;
    sys.machT2Pss = alloc(mmU * 8usize) as f64*;
    sys.machVsMin = alloc(mmU * 8usize) as f64*;
    sys.machVsMax = alloc(mmU * 8usize) as f64*;

    sys.xPrev = alloc(msU * 8usize) as f64*;
    sys.fPrev = alloc(msU * 8usize) as f64*;
    sys.fCur = alloc(msU * 8usize) as f64*;
    sys.gCur = alloc(2usize * nbU * 8usize) as f64*;
    sys.resVec = alloc(dimU * 8usize) as f64*;
    sys.rhsVec = alloc(dimU * 8usize) as f64*;
    sys.dzVec = alloc(dimU * 8usize) as f64*;
    sys.clampFlags = alloc(msU * 4usize) as i32*;
    sys.clampTargets = alloc(msU * 8usize) as f64*;
    sys.pbDx = alloc(8usize) as f64*;
    sys.pbY = alloc(8usize) as f64*;
    sys.pbClamped = alloc(4usize) as i32*;
    sys.pbAlg = alloc(4usize) as i32*;
    sys.cTmp = alloc(4usize * 8usize) as f64*;
    sys.admTmp = alloc(4usize * 8usize) as f64*;

    sys.nIbrs = 0;
    sys.maxIbrs = maxDev;
    sys.nDynLoads = 0;
    sys.maxDynLoads = maxDev;
    sys.nFacts = 0;
    sys.maxFacts = maxDev;
    sys.nRelays = 0;
    sys.maxRelays = maxDev;

    sys.busIbrStart = alloc((nbU + 1usize) * 4usize) as i32*;
    sys.busIbrList = alloc(mdU * 4usize) as i32*;
    sys.busDynLoadStart = alloc((nbU + 1usize) * 4usize) as i32*;
    sys.busDynLoadList = alloc(mdU * 4usize) as i32*;
    sys.busFactsStart = alloc((nbU + 1usize) * 4usize) as i32*;
    sys.busFactsList = alloc(mdU * 4usize) as i32*;
    for (let i: i32 = 0; i <= nb; i += 1) {
      sys.busIbrStart[i] = 0;
      sys.busDynLoadStart[i] = 0;
      sys.busFactsStart[i] = 0;
    }

    sys.ibrBus = alloc(mdU * 4usize) as i32*;
    sys.ibrKind = alloc(mdU * 4usize) as i32*;
    sys.ibrOnline = alloc(mdU * 4usize) as i32*;
    sys.ibrStateOff = alloc(mdU * 4usize) as i32*;
    sys.ibrMbase = alloc(mdU * 8usize) as f64*;
    sys.ibrImax = alloc(mdU * 8usize) as f64*;
    sys.ibrKqv = alloc(mdU * 8usize) as f64*;
    sys.ibrDbd = alloc(mdU * 8usize) as f64*;
    sys.ibrTg = alloc(mdU * 8usize) as f64*;
    sys.ibrMp = alloc(mdU * 8usize) as f64*;
    sys.ibrMq = alloc(mdU * 8usize) as f64*;
    sys.ibrH = alloc(mdU * 8usize) as f64*;
    sys.ibrXv = alloc(mdU * 8usize) as f64*;
    sys.ibrP0 = alloc(mdU * 8usize) as f64*;
    sys.ibrQ0 = alloc(mdU * 8usize) as f64*;
    sys.ibrVref = alloc(mdU * 8usize) as f64*;
    sys.ibrE0 = alloc(mdU * 8usize) as f64*;

    sys.loadBus = alloc(mdU * 4usize) as i32*;
    sys.loadKind = alloc(mdU * 4usize) as i32*;
    sys.loadOnline = alloc(mdU * 4usize) as i32*;
    sys.loadStateOff = alloc(mdU * 4usize) as i32*;
    sys.loadP0Spec = alloc(mdU * 8usize) as f64*;
    sys.loadQ0Spec = alloc(mdU * 8usize) as f64*;
    sys.loadP0 = alloc(mdU * 8usize) as f64*;
    sys.loadQ0 = alloc(mdU * 8usize) as f64*;
    sys.loadV0 = alloc(mdU * 8usize) as f64*;
    sys.loadFMot = alloc(mdU * 8usize) as f64*;
    sys.loadHMot = alloc(mdU * 8usize) as f64*;
    sys.loadRr = alloc(mdU * 8usize) as f64*;
    sys.loadXlr = alloc(mdU * 8usize) as f64*;
    sys.loadDExp = alloc(mdU * 8usize) as f64*;
    sys.loadS0 = alloc(mdU * 8usize) as f64*;
    sys.loadScale = alloc(mdU * 8usize) as f64*;
    sys.loadBmag = alloc(mdU * 8usize) as f64*;

    sys.factsBus = alloc(mdU * 4usize) as i32*;
    sys.factsKind = alloc(mdU * 4usize) as i32*;
    sys.factsOnline = alloc(mdU * 4usize) as i32*;
    sys.factsStateOff = alloc(mdU * 4usize) as i32*;
    sys.factsP0 = alloc(mdU * 8usize) as f64*;
    sys.factsQ0 = alloc(mdU * 8usize) as f64*;
    sys.factsVref = alloc(mdU * 8usize) as f64*;
    sys.factsGain = alloc(mdU * 8usize) as f64*;
    sys.factsTreg = alloc(mdU * 8usize) as f64*;
    sys.factsBmin = alloc(mdU * 8usize) as f64*;
    sys.factsBmax = alloc(mdU * 8usize) as f64*;
    sys.factsB0 = alloc(mdU * 8usize) as f64*;

    sys.relayBus = alloc(mdU * 4usize) as i32*;
    sys.relayKind = alloc(mdU * 4usize) as i32*;
    sys.relayTargetKind = alloc(mdU * 4usize) as i32*;
    sys.relayTargetIdx = alloc(mdU * 4usize) as i32*;
    sys.relayTripped = alloc(mdU * 4usize) as i32*;
    sys.relayVlow = alloc(mdU * 8usize) as f64*;
    sys.relayVhigh = alloc(mdU * 8usize) as f64*;
    sys.relayTpickup = alloc(mdU * 8usize) as f64*;
    sys.relayTimer = alloc(mdU * 8usize) as f64*;
    sys.relayPrevAngle = alloc(mdU * 8usize) as f64*;

    for (let i: i32 = 0; i < maxStates; i += 1) {
      sys.x[i] = 0.0;
      sys.clampFlags[i] = 0;
      sys.clampTargets[i] = 0.0;
    }
  }
  return sys;
}

function rmsDaeRecomputeLayout(sys: RmsDaeSystem): void {
  let off: i32 = 0;
  unsafe {
    for (let m: i32 = 0; m < sys.nMachines; m += 1) {
      let nSt: i32 = 4;
      if (sys.machHasAvr[m] != 0) nSt += 1;
      if (sys.machHasGov[m] != 0) nSt += 2;
      if (sys.machHasPss[m] != 0) nSt += 2;
      sys.machStateOff[m] = off;
      sys.machNStates[m] = nSt;
      off += nSt;
    }
    for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
      sys.ibrStateOff[k] = off;
      off += 4;
    }
    for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
      sys.loadStateOff[d] = off;
      off += 1;
    }
    for (let f: i32 = 0; f < sys.nFacts; f += 1) {
      sys.factsStateOff[f] = off;
      off += 1;
    }
  }
  sys.nStates = off;
}

export function rmsDaeSetFreqHz(sys: RmsDaeSystem, freqHz: f64): void {
  if (freqHz > 1.0) {
    sys.omegaBase = TAU * freqHz;
  }
}

export function rmsDaeSetBusLoad(sys: RmsDaeSystem, busIdx: i32, pLoadPu: f64, qLoadPu: f64): void {
  if (busIdx < 0 || busIdx >= sys.nBuses) return;
  unsafe {
    sys.busLoadP0[busIdx] = pLoadPu;
    sys.busLoadQ0[busIdx] = qLoadPu;
    sys.busLoadExplicit[busIdx] = 1;
  }
}

export function rmsDaeAddMachine(
  sys: RmsDaeSystem,
  busIdx: i32,
  mbase: f64,
  hSec: f64,
  dPu: f64,
  xd: f64,
  xq: f64,
  xdp: f64,
  xqp: f64,
  td0p: f64,
  tq0p: f64,
  ra: f64,
  ka: f64,
  ta: f64,
  rDroop: f64,
  t1Gov: f64,
  t3Gov: f64
): i32 {
  if (sys.nMachines >= sys.maxMachines) return -1;
  if (busIdx < 0 || busIdx >= sys.nBuses) return -1;
  let m: i32 = sys.nMachines;
  sys.nMachines = m + 1;
  unsafe {
    sys.machBus[m] = busIdx;
    sys.machOnline[m] = 1;
    sys.machMbase[m] = mbase if mbase > 0.0 else sys.pf.sbase;
    sys.machH[m] = hSec if hSec > 1.0e-4 else 3.0;
    sys.machD[m] = dPu if dPu >= 0.0 else 0.0;
    sys.machRa[m] = ra if ra >= 0.0 else 0.0;
    sys.machXdp[m] = xdp if xdp > 1.0e-4 else 0.25;
    sys.machXd[m] = xd if xd >= sys.machXdp[m] else sys.machXdp[m];
    sys.machXqp[m] = xqp if xqp > 1.0e-4 else 0.45;
    sys.machXq[m] = xq if xq >= sys.machXqp[m] else sys.machXqp[m];
    sys.machTd0p[m] = td0p if td0p > 1.0e-4 else 5.0;
    sys.machTq0p[m] = tq0p if tq0p > 1.0e-4 else 0.5;
    sys.machXl[m] = min(0.14, 0.7 * sys.machXdp[m]);
    sys.machS10[m] = 0.0;
    sys.machS12[m] = 0.0;
    sys.machEfd0[m] = 1.0;
    sys.machPm0[m] = 0.0;

    if (ka > 0.0) {
      sys.machHasAvr[m] = 1;
      sys.machKa[m] = ka;
      sys.machTa[m] = ta if ta > 1.0e-6 else 0.02;
      sys.machVrMin[m] = -5.0;
      sys.machVrMax[m] = 5.0;
    } else {
      sys.machHasAvr[m] = 0;
    }

    if (rDroop > 0.0) {
      sys.machHasGov[m] = 1;
      sys.machR[m] = rDroop;
      sys.machT1[m] = t1Gov if t1Gov > 1.0e-6 else 0.5;
      sys.machT2[m] = 0.0;
      sys.machT3[m] = t3Gov if t3Gov > 1.0e-6 else 1.0;
      sys.machVMin[m] = 0.0;
      sys.machVMax[m] = 1.5;
    } else {
      sys.machHasGov[m] = 0;
    }

    sys.machHasPss[m] = 0;
  }
  rmsDaeRecomputeLayout(sys);
  return m;
}

export function rmsDaeSetMachineAvr(
  sys: RmsDaeSystem,
  machIdx: i32,
  ka: f64,
  ta: f64,
  vrMin: f64,
  vrMax: f64
): void {
  if (machIdx < 0 || machIdx >= sys.nMachines) return;
  unsafe {
    if (ka > 0.0) {
      sys.machHasAvr[machIdx] = 1;
      sys.machKa[machIdx] = ka;
      sys.machTa[machIdx] = ta if ta > 1.0e-6 else 0.02;
      sys.machVrMin[machIdx] = vrMin;
      sys.machVrMax[machIdx] = vrMax;
    } else {
      sys.machHasAvr[machIdx] = 0;
    }
  }
  rmsDaeRecomputeLayout(sys);
}

export function rmsDaeSetMachineGov(
  sys: RmsDaeSystem,
  machIdx: i32,
  rDroop: f64,
  t1: f64,
  t2: f64,
  t3: f64,
  vMin: f64,
  vMax: f64
): void {
  if (machIdx < 0 || machIdx >= sys.nMachines) return;
  unsafe {
    if (rDroop > 0.0) {
      sys.machHasGov[machIdx] = 1;
      sys.machR[machIdx] = rDroop;
      sys.machT1[machIdx] = t1 if t1 > 1.0e-6 else 0.5;
      sys.machT2[machIdx] = t2 if t2 >= 0.0 else 0.0;
      sys.machT3[machIdx] = t3 if t3 > 1.0e-6 else 1.0;
      sys.machVMin[machIdx] = vMin;
      sys.machVMax[machIdx] = vMax;
    } else {
      sys.machHasGov[machIdx] = 0;
    }
  }
  rmsDaeRecomputeLayout(sys);
}

export function rmsDaeSetMachinePss(
  sys: RmsDaeSystem,
  machIdx: i32,
  ks1: f64,
  tw1: f64,
  t1: f64,
  t2: f64,
  vsMin: f64,
  vsMax: f64
): void {
  if (machIdx < 0 || machIdx >= sys.nMachines) return;
  unsafe {
    if (abs(ks1) > 0.0) {
      sys.machHasPss[machIdx] = 1;
      sys.machKs1[machIdx] = ks1;
      sys.machTw1[machIdx] = tw1 if tw1 > 1.0e-6 else 5.0;
      sys.machT1Pss[machIdx] = t1 if t1 >= 0.0 else 0.0;
      sys.machT2Pss[machIdx] = t2 if t2 > 1.0e-6 else 0.05;
      sys.machVsMin[machIdx] = vsMin;
      sys.machVsMax[machIdx] = vsMax;
    } else {
      sys.machHasPss[machIdx] = 0;
    }
  }
  rmsDaeRecomputeLayout(sys);
}

export function rmsDaeSetMachineSat(
  sys: RmsDaeSystem,
  machIdx: i32,
  xl: f64,
  s10: f64,
  s12: f64
): void {
  if (machIdx < 0 || machIdx >= sys.nMachines) return;
  unsafe {
    sys.machXl[machIdx] = xl if xl >= 0.0 else 0.0;
    sys.machS10[machIdx] = s10 if s10 >= 0.0 else 0.0;
    sys.machS12[machIdx] = s12 if s12 >= 0.0 else 0.0;
  }
}

export function rmsDaeAddEvent(
  sys: RmsDaeSystem,
  kind: i32,
  timeSec: f64,
  targetIdx: i32,
  rFaultPu: f64,
  xFaultPu: f64,
  deltaP: f64,
  deltaQ: f64
): i32 {
  if (sys.nEvents >= sys.maxEvents) return -1;
  let idx: i32 = sys.nEvents;
  sys.nEvents = idx + 1;
  unsafe {
    sys.evKind[idx] = kind;
    sys.evTargetIdx[idx] = targetIdx;
    sys.evApplied[idx] = 0;
    sys.evTimeSec[idx] = timeSec;
    sys.evRFaultPu[idx] = rFaultPu;
    sys.evXFaultPu[idx] = xFaultPu;
    sys.evDeltaP[idx] = deltaP;
    sys.evDeltaQ[idx] = deltaQ;
  }
  return idx;
}

export function rmsDaeAddIbr(
  sys: RmsDaeSystem,
  busIdx: i32,
  kind: i32,
  mbase: f64,
  iMax: f64,
  kqv: f64,
  dbd: f64,
  tG: f64,
  mp: f64,
  mq: f64,
  hSynth: f64,
  xv: f64
): i32 {
  if (sys.nIbrs >= sys.maxIbrs) return -1;
  if (busIdx < 0 || busIdx >= sys.nBuses) return -1;
  let k: i32 = sys.nIbrs;
  sys.nIbrs = k + 1;
  unsafe {
    sys.ibrBus[k] = busIdx;
    sys.ibrKind[k] = kind if kind > 0 else (DyrModelKind.REGC_A as i32);
    sys.ibrOnline[k] = 1;
    sys.ibrMbase[k] = mbase if mbase > 0.0 else sys.pf.sbase;
    sys.ibrImax[k] = iMax if iMax > 0.05 else 1.2;
    sys.ibrKqv[k] = kqv if kqv >= 0.0 else 2.0;
    sys.ibrDbd[k] = dbd if dbd >= 0.0 else 0.05;
    sys.ibrTg[k] = tG if tG > 1.0e-4 else 0.02;
    sys.ibrMp[k] = mp if mp > 1.0e-4 else 0.05;
    sys.ibrMq[k] = mq if mq >= 0.0 else 0.05;
    sys.ibrH[k] = hSynth if hSynth > 0.05 else 2.0;
    sys.ibrXv[k] = xv if xv > 1.0e-3 else 0.15;
    sys.ibrP0[k] = 0.0;
    sys.ibrQ0[k] = 0.0;
    sys.ibrVref[k] = 1.0;
    sys.ibrE0[k] = 1.0;
  }
  rmsDaeRecomputeLayout(sys);
  return k;
}

export function rmsDaeAddDynLoad(
  sys: RmsDaeSystem,
  busIdx: i32,
  kind: i32,
  p0Pu: f64,
  q0Pu: f64,
  fMot: f64,
  hMot: f64,
  rr: f64,
  xLr: f64,
  dExp: f64
): i32 {
  if (sys.nDynLoads >= sys.maxDynLoads) return -1;
  if (busIdx < 0 || busIdx >= sys.nBuses) return -1;
  let d: i32 = sys.nDynLoads;
  sys.nDynLoads = d + 1;
  let k: i32 = kind if kind > 0 else (DyrModelKind.CIM5 as i32);
  unsafe {
    sys.loadBus[d] = busIdx;
    sys.loadKind[d] = k;
    sys.loadOnline[d] = 1;
    sys.loadP0Spec[d] = p0Pu;
    sys.loadQ0Spec[d] = q0Pu;
    sys.loadP0[d] = p0Pu if p0Pu > 0.0 else 0.0;
    sys.loadQ0[d] = q0Pu;
    sys.loadV0[d] = 1.0;
    sys.loadFMot[d] = pbClamp(fMot, 0.0, 1.0);
    if (k == (DyrModelKind.LD1PAC as i32)) {
      sys.loadHMot[d] = hMot if hMot > 1.0e-3 else 0.033;
      sys.loadRr[d] = rr if rr > 0.05 else 0.6;
      sys.loadXlr[d] = 0.18;
      sys.loadDExp[d] = 0.0;
      sys.loadS0[d] = 0.0;
    } else {
      sys.loadHMot[d] = hMot if hMot > 0.05 else 1.2;
      sys.loadRr[d] = rr if rr > 1.0e-4 else 0.02;
      sys.loadXlr[d] = xLr if xLr > 1.0e-3 else 0.18;
      sys.loadDExp[d] = dExp if dExp >= 0.0 else 2.0;
      sys.loadS0[d] = 0.02;
    }
    sys.loadScale[d] = 0.0;
    sys.loadBmag[d] = 0.0;
  }
  rmsDaeRecomputeLayout(sys);
  return d;
}

export function rmsDaeAddFacts(
  sys: RmsDaeSystem,
  busIdx: i32,
  kind: i32,
  pOrder: f64,
  qOrder: f64,
  gain: f64,
  tReg: f64,
  bMin: f64,
  bMax: f64
): i32 {
  if (sys.nFacts >= sys.maxFacts) return -1;
  if (busIdx < 0 || busIdx >= sys.nBuses) return -1;
  let f: i32 = sys.nFacts;
  sys.nFacts = f + 1;
  let k: i32 = kind if kind > 0 else (DyrModelKind.SVSMO1 as i32);
  let isHvdc: bool = k == (DyrModelKind.CDC4T as i32) || k == (DyrModelKind.VSC_DC as i32);
  unsafe {
    sys.factsBus[f] = busIdx;
    sys.factsKind[f] = k;
    sys.factsOnline[f] = 1;
    sys.factsP0[f] = pOrder;
    sys.factsQ0[f] = qOrder;
    sys.factsVref[f] = 1.0;
    sys.factsGain[f] = gain if gain > 0.0 else (5.0 if isHvdc else 50.0);
    sys.factsTreg[f] = tReg if tReg > 1.0e-4 else 0.02;
    if (bMax > bMin) {
      sys.factsBmin[f] = bMin;
      sys.factsBmax[f] = bMax;
    } else {
      sys.factsBmin[f] = -1.2 if isHvdc else -1.0;
      sys.factsBmax[f] = 1.2 if isHvdc else 1.5;
    }
    sys.factsB0[f] = 0.0;
  }
  rmsDaeRecomputeLayout(sys);
  return f;
}

export function rmsDaeAddRelay(
  sys: RmsDaeSystem,
  busIdx: i32,
  kind: i32,
  targetKind: i32,
  targetIdx: i32,
  vLow: f64,
  vHigh: f64,
  tPickup: f64
): i32 {
  if (sys.nRelays >= sys.maxRelays) return -1;
  if (busIdx < 0 || busIdx >= sys.nBuses) return -1;
  let r: i32 = sys.nRelays;
  sys.nRelays = r + 1;
  unsafe {
    sys.relayBus[r] = busIdx;
    sys.relayKind[r] = kind if kind > 0 else (DyrModelKind.VTGTPAT as i32);
    sys.relayTargetKind[r] = targetKind;
    sys.relayTargetIdx[r] = targetIdx;
    sys.relayTripped[r] = 0;
    sys.relayVlow[r] = vLow;
    sys.relayVhigh[r] = vHigh;
    sys.relayTpickup[r] = tPickup if tPickup > 1.0e-4 else 0.05;
    sys.relayTimer[r] = 0.0;
    sys.relayPrevAngle[r] = 0.0;
  }
  return r;
}

function rebuildBusDeviceIndex(
  nb: i32,
  nDev: i32,
  devBus: i32*,
  startOut: i32*,
  listOut: i32*
): void {
  unsafe {
    for (let b: i32 = 0; b <= nb; b += 1) startOut[b] = 0;
    for (let d: i32 = 0; d < nDev; d += 1) {
      let b: i32 = devBus[d];
      if (b >= 0 && b < nb) startOut[b + 1] += 1;
    }
    for (let b: i32 = 0; b < nb; b += 1) startOut[b + 1] += startOut[b];
    for (let b: i32 = 0; b < nb; b += 1) {
      let wp: i32 = startOut[b];
      for (let d: i32 = 0; d < nDev; d += 1) {
        if (devBus[d] == b) {
          listOut[wp] = d;
          wp += 1;
        }
      }
    }
  }
}

function rmsDaeRebuildBusMachIndex(sys: RmsDaeSystem): void {
  let nb: i32 = sys.nBuses;
  rebuildBusDeviceIndex(nb, sys.nMachines, sys.machBus, sys.busMachStart, sys.busMachList);
  rebuildBusDeviceIndex(nb, sys.nIbrs, sys.ibrBus, sys.busIbrStart, sys.busIbrList);
  rebuildBusDeviceIndex(nb, sys.nDynLoads, sys.loadBus, sys.busDynLoadStart, sys.busDynLoadList);
  rebuildBusDeviceIndex(nb, sys.nFacts, sys.factsBus, sys.busFactsStart, sys.busFactsList);
}

function evalMachineF(
  sys: RmsDaeSystem,
  m: i32,
  x: f64*,
  y: f64*,
  fLocal: f64*,
  clampLocal: i32*,
  targetLocal: f64*
): void {
  unsafe {
    let nSt: i32 = sys.machNStates[m];
    if (sys.machOnline[m] == 0) {
      for (let k: i32 = 0; k < nSt; k += 1) {
        fLocal[k] = 0.0;
        if ((clampLocal as usize) != 0) clampLocal[k] = 0;
      }
      return;
    }

    let off: i32 = sys.machStateOff[m];
    let b: i32 = sys.machBus[m];
    let nb: i32 = sys.nBuses;
    let thB: f64 = y[b];
    let vB: f64 = y[nb + b];

    let delta: f64 = x[off + 0];
    let omega: f64 = x[off + 1];
    let eqp: f64 = x[off + 2];
    let edp: f64 = x[off + 3];

    let ra: f64 = sys.machRa[m];
    let xd: f64 = sys.machXd[m];
    let xq: f64 = sys.machXq[m];
    let xdp: f64 = sys.machXdp[m];
    let xqp: f64 = sys.machXqp[m];
    let det: f64 = ra * ra + xdp * xqp;
    let invDet: f64 = (1.0 / det) if det > 1.0e-12 else 1.0;

    let dAng: f64 = delta - thB;
    let sDA: f64 = sin(dAng);
    let cDA: f64 = cos(dAng);
    let vd: f64 = vB * sDA;
    let vq: f64 = vB * cDA;

    let rhsD: f64 = edp - vd;
    let rhsQ: f64 = eqp - vq;
    let id: f64 = (ra * rhsD + xqp * rhsQ) * invDet;
    let iq: f64 = (-xdp * rhsD + ra * rhsQ) * invDet;
    let pe: f64 = (vd + ra * id) * id + (vq + ra * iq) * iq;

    let satVal: f64 = 0.0;
    let s10: f64 = sys.machS10[m];
    let s12: f64 = sys.machS12[m];
    if (s10 > 0.0 || s12 > 0.0) {
      let sD: f64 = sin(delta);
      let cD: f64 = cos(delta);
      let vrB: f64 = vB * cos(thB);
      let viB: f64 = vB * sin(thB);
      let irMach: f64 = id * sD + iq * cD;
      let iiMach: f64 = -id * cD + iq * sD;
      let xl: f64 = sys.machXl[m];
      let psiAgR: f64 = vrB + ra * irMach - xl * iiMach;
      let psiAgI: f64 = viB + ra * iiMach + xl * irMach;
      let eAg: f64 = sqrt(psiAgR * psiAgR + psiAgI * psiAgI);
      satVal = pbQuadraticSat(eAg, 1.0, s10, 1.2, s12);
    }
    let qSatRatio: f64 = (xq - sys.machXl[m]) / max(0.1, xd - sys.machXl[m]);

    let curIdx: i32 = 4;
    let avrIdx: i32 = -1;
    let govIdx: i32 = -1;
    let pssIdx: i32 = -1;
    if (sys.machHasAvr[m] != 0) { avrIdx = curIdx; curIdx += 1; }
    if (sys.machHasGov[m] != 0) { govIdx = curIdx; curIdx += 2; }
    if (sys.machHasPss[m] != 0) { pssIdx = curIdx; curIdx += 2; }

    let vStab: f64 = 0.0;
    if (pssIdx >= 0) {
      let xWash: f64 = x[off + pssIdx];
      let xLead: f64 = x[off + pssIdx + 1];
      pbWashoutInto(xWash, omega - 1.0, sys.machKs1[m], sys.machTw1[m], sys.pbDx, sys.pbY, sys.pbClamped, sys.pbAlg);
      fLocal[pssIdx] = sys.pbDx[0];
      let yWash: f64 = sys.pbY[0];
      pbLeadLagInto(xLead, yWash, sys.machT1Pss[m], sys.machT2Pss[m], sys.pbDx, sys.pbY, sys.pbClamped, sys.pbAlg);
      fLocal[pssIdx + 1] = sys.pbDx[0];
      if ((clampLocal as usize) != 0) {
        clampLocal[pssIdx] = 0;
        clampLocal[pssIdx + 1] = 0;
      }
      vStab = pbClamp(sys.pbY[0], sys.machVsMin[m], sys.machVsMax[m]);
    }

    let efd: f64 = sys.machEfd0[m];
    if (avrIdx >= 0) {
      let xAvr: f64 = x[off + avrIdx];
      let vErr: f64 = sys.machVref[m] - vB + vStab;
      pbNonWindupLagInto(xAvr, vErr, sys.machKa[m], sys.machTa[m], sys.machVrMin[m], sys.machVrMax[m], sys.pbDx, sys.pbY, sys.pbClamped, sys.pbAlg);
      fLocal[avrIdx] = sys.pbDx[0];
      efd = sys.pbY[0];
      if ((clampLocal as usize) != 0) {
        let cf: i32 = sys.pbClamped[0];
        clampLocal[avrIdx] = cf;
        if ((targetLocal as usize) != 0) {
          targetLocal[avrIdx] = sys.machVrMax[m] if cf > 0 else sys.machVrMin[m];
        }
      }
    }

    let pm: f64 = sys.machPm0[m];
    if (govIdx >= 0) {
      let xValve: f64 = x[off + govIdx];
      let xTurb: f64 = x[off + govIdx + 1];
      let rDroop: f64 = sys.machR[m] if sys.machR[m] > 1.0e-6 else 0.05;
      let uGov: f64 = sys.machPref[m] - (omega - 1.0) / rDroop;
      pbNonWindupLagInto(xValve, uGov, 1.0, sys.machT1[m], sys.machVMin[m], sys.machVMax[m], sys.pbDx, sys.pbY, sys.pbClamped, sys.pbAlg);
      fLocal[govIdx] = sys.pbDx[0];
      let yValve: f64 = sys.pbY[0];
      let vClamped: i32 = sys.pbClamped[0];
      pbLeadLagInto(xTurb, yValve, sys.machT2[m], sys.machT3[m], sys.pbDx, sys.pbY, sys.pbClamped, sys.pbAlg);
      fLocal[govIdx + 1] = sys.pbDx[0];
      pm = sys.pbY[0];
      if ((clampLocal as usize) != 0) {
        clampLocal[govIdx] = vClamped;
        clampLocal[govIdx + 1] = 0;
        if ((targetLocal as usize) != 0) {
          targetLocal[govIdx] = sys.machVMax[m] if vClamped > 0 else sys.machVMin[m];
        }
      }
    }

    let twoH: f64 = 2.0 * sys.machH[m];
    fLocal[0] = sys.omegaBase * (omega - 1.0);
    fLocal[1] = (pm - pe - sys.machD[m] * (omega - 1.0)) / twoH;
    fLocal[2] = (efd - eqp - (xd - xdp) * id - satVal * eqp) / sys.machTd0p[m];
    fLocal[3] = (-edp + (xq - xqp) * iq - satVal * qSatRatio * edp) / sys.machTq0p[m];

    if ((clampLocal as usize) != 0) {
      clampLocal[0] = 0;
      clampLocal[1] = 0;
      clampLocal[2] = 0;
      clampLocal[3] = 0;
    }
  }
}

function evalIbrGLocalInto(sys: RmsDaeSystem, k: i32, x: f64*, y: f64*, out: f64*): void {
  unsafe {
    if (sys.ibrOnline[k] == 0) {
      out[0] = 0.0;
      out[1] = 0.0;
      return;
    }
    let off: i32 = sys.ibrStateOff[k];
    let b: i32 = sys.ibrBus[k];
    let nb: i32 = sys.nBuses;
    let thB: f64 = y[b];
    let vB: f64 = y[nb + b];

    if (sys.ibrKind[k] == (DyrModelKind.REGFM_A1 as i32)) {
      let delta: f64 = x[off + 0];
      let eMag: f64 = x[off + 2];
      let rv: f64 = 0.01;
      let xv: f64 = sys.ibrXv[k];
      let dVr: f64 = eMag * cos(delta) - vB * cos(thB);
      let dVi: f64 = eMag * sin(delta) - vB * sin(thB);
      let invZ2: f64 = 1.0 / (rv * rv + xv * xv);
      let iRe: f64 = (rv * dVr + xv * dVi) * invZ2;
      let iIm: f64 = (rv * dVi - xv * dVr) * invZ2;
      let iMag: f64 = sqrt(iRe * iRe + iIm * iIm);
      let iMax: f64 = sys.ibrImax[k];
      if (iMag > iMax && iMag > 1.0e-12) {
        let sc: f64 = iMax / iMag;
        iRe *= sc;
        iIm *= sc;
      }
      out[0] = iRe;
      out[1] = iIm;
      return;
    }

    let ip: f64 = x[off + 0];
    let iq: f64 = x[off + 1];
    let cTh: f64 = cos(thB);
    let sTh: f64 = sin(thB);
    out[0] = ip * cTh + iq * sTh;
    out[1] = ip * sTh - iq * cTh;
  }
}

function evalIbrGInto(sys: RmsDaeSystem, k: i32, x: f64*, y: f64*, out: f64*): void {
  evalIbrGLocalInto(sys, k, x, y, out);
  unsafe {
    let sRatio: f64 = sys.ibrMbase[k] / sys.pf.sbase;
    out[0] *= sRatio;
    out[1] *= sRatio;
  }
}

function evalIbrF(
  sys: RmsDaeSystem,
  k: i32,
  x: f64*,
  y: f64*,
  fLocal: f64*,
  clampLocal: i32*,
  targetLocal: f64*
): void {
  unsafe {
    if (sys.ibrOnline[k] == 0) {
      for (let r: i32 = 0; r < 4; r += 1) {
        fLocal[r] = 0.0;
        if ((clampLocal as usize) != 0) clampLocal[r] = 0;
      }
      return;
    }
    let off: i32 = sys.ibrStateOff[k];
    let b: i32 = sys.ibrBus[k];
    let nb: i32 = sys.nBuses;
    let thB: f64 = y[b];
    let vB: f64 = y[nb + b];

    if (sys.ibrKind[k] == (DyrModelKind.REGFM_A1 as i32)) {
      let omegaGfm: f64 = x[off + 1];
      let eMag: f64 = x[off + 2];
      let pFilt: f64 = x[off + 3];
      evalIbrGLocalInto(sys, k, x, y, sys.cTmp);
      let vr: f64 = vB * cos(thB);
      let vi: f64 = vB * sin(thB);
      let pMeas: f64 = vr * sys.cTmp[0] + vi * sys.cTmp[1];
      let qMeas: f64 = vi * sys.cTmp[0] - vr * sys.cTmp[1];
      let twoH: f64 = max(0.2, 2.0 * sys.ibrH[k]);
      let mp: f64 = sys.ibrMp[k];
      let tq: f64 = sys.ibrTg[k];

      fLocal[0] = sys.omegaBase * (omegaGfm - 1.0);
      fLocal[1] = (sys.ibrP0[k] - pMeas - (omegaGfm - 1.0) / mp) / twoH;
      fLocal[2] = (sys.ibrE0[k] + sys.ibrMq[k] * (sys.ibrQ0[k] - qMeas) - eMag) / tq;
      fLocal[3] = (pMeas - pFilt) / tq;
      if ((clampLocal as usize) != 0) {
        clampLocal[0] = 0;
        clampLocal[1] = 0;
        clampLocal[2] = 0;
        clampLocal[3] = 0;
      }
      return;
    }

    let ip: f64 = x[off + 0];
    let iq: f64 = x[off + 1];
    let vFilt: f64 = x[off + 2];
    let qInt: f64 = x[off + 3];
    let iMax: f64 = sys.ibrImax[k];
    let tG: f64 = sys.ibrTg[k];
    let tFltr: f64 = max(0.005, 0.5 * tG);

    fLocal[2] = (vB - vFilt) / tFltr;

    let vRef: f64 = sys.ibrVref[k];
    let dvDb: f64 = pbDeadband(vRef - vFilt, -sys.ibrDbd[k], sys.ibrDbd[k]);
    let kiQ: f64 = 1.0 if sys.ibrKqv[k] > 0.0 else 0.0;
    let nwQ: PbOut = pbNonWindupIntegrator(qInt, kiQ * dvDb, 1.0, -iMax, iMax);
    fLocal[3] = nwQ.dx;
    if ((clampLocal as usize) != 0) {
      clampLocal[0] = 0;
      clampLocal[1] = 0;
      clampLocal[2] = 0;
      clampLocal[3] = nwQ.clamped;
      if ((targetLocal as usize) != 0) {
        targetLocal[3] = iMax if nwQ.clamped > 0 else -iMax;
      }
    }

    let iqCmd: f64 = pbClamp(nwQ.y + sys.ibrKqv[k] * dvDb, -iMax, iMax);
    let ipRem: f64 = sqrt(max(1.0e-6, iMax * iMax - iq * iq));
    let brkpt: f64 = min(0.85, 0.9 * vRef);
    let zerox: f64 = 0.4 * brkpt;
    let lvScale: f64 = pbClamp((vFilt - zerox) / max(0.1, brkpt - zerox), 0.0, 1.0) if vFilt < brkpt else 1.0;
    let p0: f64 = sys.ibrP0[k];
    let ipCmd: f64 = pbClamp(p0 / max(0.15, vFilt), -ipRem, ipRem);
    if (p0 >= 0.0) ipCmd *= lvScale;

    fLocal[0] = (ipCmd - ip) / tG;
    fLocal[1] = (iqCmd - iq) / tG;
  }
}

function evalDynLoadAdmittanceInto(sys: RmsDaeSystem, d: i32, x: f64*, vB: f64, outAdm: f64*): void {
  unsafe {
    if (sys.loadOnline[d] == 0) {
      outAdm[0] = 0.0;
      outAdm[1] = 0.0;
      outAdm[2] = 0.0;
      return;
    }
    let off: i32 = sys.loadStateOff[d];
    let v0: f64 = sys.loadV0[d] if sys.loadV0[d] > 0.1 else 1.0;
    let v02: f64 = v0 * v0;
    let p0: f64 = sys.loadP0[d];
    let q0: f64 = sys.loadQ0[d];

    if (sys.loadKind[d] == (DyrModelKind.LD1PAC as i32)) {
      let stall: f64 = pbClamp(x[off], 0.0, 1.0);
      let gLd: f64 = (p0 / v02) * ((1.0 - stall) + 2.5 * stall);
      let bLd: f64 = (-q0 / v02) * ((1.0 - stall) + 4.5 * stall);
      outAdm[0] = gLd;
      outAdm[1] = bLd;
      outAdm[2] = gLd;
      return;
    }

    let fMot: f64 = sys.loadFMot[d];
    let fStatic: f64 = 1.0 - fMot;
    let gMot: f64 = 0.0;
    let bMot: f64 = 0.0;
    if (fMot > 1.0e-6) {
      let s: f64 = max(0.001, x[off]);
      let rEff: f64 = sys.loadRr[d] / s;
      let xLr: f64 = sys.loadXlr[d];
      let z2: f64 = rEff * rEff + xLr * xLr;
      let sc: f64 = sys.loadScale[d];
      gMot = sc * (rEff / z2);
      bMot = -sc * (xLr / z2) + sys.loadBmag[d];
    }

    let gZip: f64 = 0.0;
    let bZip: f64 = 0.0;
    if (fStatic > 1.0e-6) {
      let vZip: f64 = max(0.2, vB / v0);
      let zipMult: f64 = 0.4 + 0.3 / vZip + 0.3 / (vZip * vZip);
      gZip = (fStatic * p0 / v02) * zipMult;
      bZip = (-fStatic * q0 / v02) * zipMult;
    }

    outAdm[0] = gMot + gZip;
    outAdm[1] = bMot + bZip;
    outAdm[2] = gMot;
  }
}

function evalDynLoadGInto(sys: RmsDaeSystem, d: i32, x: f64*, y: f64*, out: f64*): void {
  unsafe {
    if (sys.loadOnline[d] == 0) {
      out[0] = 0.0;
      out[1] = 0.0;
      return;
    }
    let b: i32 = sys.loadBus[d];
    let nb: i32 = sys.nBuses;
    let thB: f64 = y[b];
    let vB: f64 = y[nb + b];
    let vr: f64 = vB * cos(thB);
    let vi: f64 = vB * sin(thB);
    evalDynLoadAdmittanceInto(sys, d, x, vB, sys.admTmp);
    out[0] = sys.admTmp[0] * vr - sys.admTmp[1] * vi;
    out[1] = sys.admTmp[0] * vi + sys.admTmp[1] * vr;
  }
}

function evalDynLoadF(
  sys: RmsDaeSystem,
  d: i32,
  x: f64*,
  y: f64*,
  fLocal: f64*,
  clampLocal: i32*,
  targetLocal: f64*
): void {
  unsafe {
    if (sys.loadOnline[d] == 0) {
      fLocal[0] = 0.0;
      if ((clampLocal as usize) != 0) clampLocal[0] = 0;
      return;
    }
    let off: i32 = sys.loadStateOff[d];
    let b: i32 = sys.loadBus[d];
    let nb: i32 = sys.nBuses;
    let vB: f64 = y[nb + b];

    if (sys.loadKind[d] == (DyrModelKind.LD1PAC as i32)) {
      let vStall: f64 = sys.loadRr[d];
      let tStall: f64 = sys.loadHMot[d];
      let stallTarget: f64 = 0.0 if vB >= vStall else pbClamp((vStall - vB) / 0.05, 0.0, 1.0);
      pbNonWindupLagInto(x[off], stallTarget, 1.0, tStall, 0.0, 1.0, sys.pbDx, sys.pbY, sys.pbClamped, sys.pbAlg);
      fLocal[0] = sys.pbDx[0];
      if ((clampLocal as usize) != 0) {
        let cf: i32 = sys.pbClamped[0];
        clampLocal[0] = cf;
        if ((targetLocal as usize) != 0) targetLocal[0] = 1.0 if cf > 0 else 0.0;
      }
      return;
    }

    let pMot0: f64 = sys.loadFMot[d] * sys.loadP0[d];
    if (sys.loadFMot[d] <= 1.0e-6 || pMot0 <= 1.0e-8) {
      fLocal[0] = sys.loadS0[d] - x[off];
      if ((clampLocal as usize) != 0) clampLocal[0] = 0;
      return;
    }

    evalDynLoadAdmittanceInto(sys, d, x, vB, sys.admTmp);
    let s: f64 = x[off];
    let s0: f64 = sys.loadS0[d];
    let te: f64 = vB * vB * sys.admTmp[2];
    let speedRatio: f64 = max(0.05, 1.0 - s) / max(0.05, 1.0 - s0);
    let tm: f64 = pMot0 * pow(speedRatio, sys.loadDExp[d]);
    let twoHm: f64 = max(0.05, 2.0 * sys.loadHMot[d] * pMot0);
    let nw: PbOut = pbNonWindupIntegrator(s, tm - te, twoHm, 0.001, 0.99);
    fLocal[0] = nw.dx;
    if ((clampLocal as usize) != 0) {
      clampLocal[0] = nw.clamped;
      if ((targetLocal as usize) != 0) targetLocal[0] = 0.99 if nw.clamped > 0 else 0.001;
    }
  }
}

function evalFactsGInto(sys: RmsDaeSystem, f: i32, x: f64*, y: f64*, out: f64*): void {
  unsafe {
    if (sys.factsOnline[f] == 0) {
      out[0] = 0.0;
      out[1] = 0.0;
      return;
    }
    let off: i32 = sys.factsStateOff[f];
    let b: i32 = sys.factsBus[f];
    let nb: i32 = sys.nBuses;
    let thB: f64 = y[b];
    let vB: f64 = y[nb + b];
    let cTh: f64 = cos(thB);
    let sTh: f64 = sin(thB);
    let k: i32 = sys.factsKind[f];

    if (k == (DyrModelKind.CSVGN1 as i32) || k == (DyrModelKind.SVSMO1 as i32)) {
      let bSvc: f64 = x[off];
      out[0] = bSvc * (vB * sTh);
      out[1] = -bSvc * (vB * cTh);
      return;
    }
    if (k == (DyrModelKind.SVSMO3 as i32)) {
      let iqStat: f64 = x[off];
      out[0] = iqStat * sTh;
      out[1] = -iqStat * cTh;
      return;
    }

    let iMax: f64 = sys.factsBmax[f] if sys.factsBmax[f] > 0.05 else 1.2;
    let vEff: f64 = max(0.15, vB);
    let ip: f64 = pbClamp(x[off] / vEff, -iMax, iMax);
    let iqBase: f64 = sys.factsQ0[f] / vEff;
    let iq: f64 = pbClamp(iqBase + sys.factsGain[f] * (sys.factsVref[f] - vB), -iMax, iMax) if k == (DyrModelKind.VSC_DC as i32) else pbClamp(iqBase, -iMax, iMax);
    out[0] = ip * cTh + iq * sTh;
    out[1] = ip * sTh - iq * cTh;
  }
}

function evalFactsF(
  sys: RmsDaeSystem,
  f: i32,
  x: f64*,
  y: f64*,
  fLocal: f64*,
  clampLocal: i32*,
  targetLocal: f64*
): void {
  unsafe {
    if (sys.factsOnline[f] == 0) {
      fLocal[0] = 0.0;
      if ((clampLocal as usize) != 0) clampLocal[0] = 0;
      return;
    }
    let off: i32 = sys.factsStateOff[f];
    let b: i32 = sys.factsBus[f];
    let nb: i32 = sys.nBuses;
    let vB: f64 = y[nb + b];
    let k: i32 = sys.factsKind[f];

    if (k == (DyrModelKind.CDC4T as i32) || k == (DyrModelKind.VSC_DC as i32)) {
      let vRef: f64 = sys.factsVref[f];
      let vBlock: f64 = 0.35 if k == (DyrModelKind.CDC4T as i32) else 0.20;
      let vKnee: f64 = max(vBlock + 0.1, 0.85 * vRef);
      let vdcol: f64 = pbClamp((vB - vBlock) / max(0.1, vKnee - vBlock), 0.0, 1.0);
      let pTarget: f64 = sys.factsP0[f] * vdcol;
      let pLim: f64 = max(abs(sys.factsP0[f]) + 0.5, sys.factsBmax[f]);
      pbNonWindupLagInto(x[off], pTarget, 1.0, sys.factsTreg[f], -pLim, pLim, sys.pbDx, sys.pbY, sys.pbClamped, sys.pbAlg);
      fLocal[0] = sys.pbDx[0];
      if ((clampLocal as usize) != 0) {
        let cf: i32 = sys.pbClamped[0];
        clampLocal[0] = cf;
        if ((targetLocal as usize) != 0) targetLocal[0] = pLim if cf > 0 else -pLim;
      }
      return;
    }

    let u: f64 = sys.factsB0[f] + sys.factsGain[f] * (sys.factsVref[f] - vB);
    pbNonWindupLagInto(x[off], u, 1.0, sys.factsTreg[f], sys.factsBmin[f], sys.factsBmax[f], sys.pbDx, sys.pbY, sys.pbClamped, sys.pbAlg);
    fLocal[0] = sys.pbDx[0];
    if ((clampLocal as usize) != 0) {
      let cf: i32 = sys.pbClamped[0];
      clampLocal[0] = cf;
      if ((targetLocal as usize) != 0) {
        targetLocal[0] = sys.factsBmax[f] if cf > 0 else sys.factsBmin[f];
      }
    }
  }
}

export function rmsDaeEvalF(sys: RmsDaeSystem, x: f64*, y: f64*, fOut: f64*): void {
  unsafe {
    for (let m: i32 = 0; m < sys.nMachines; m += 1) {
      let off: i32 = sys.machStateOff[m];
      evalMachineF(sys, m, x, y, ((fOut as usize) + ((off * 8) as usize)) as f64*, 0 as i32*, 0 as f64*);
    }
    for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
      let off: i32 = sys.ibrStateOff[k];
      evalIbrF(sys, k, x, y, ((fOut as usize) + ((off * 8) as usize)) as f64*, 0 as i32*, 0 as f64*);
    }
    for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
      let off: i32 = sys.loadStateOff[d];
      evalDynLoadF(sys, d, x, y, ((fOut as usize) + ((off * 8) as usize)) as f64*, 0 as i32*, 0 as f64*);
    }
    for (let f: i32 = 0; f < sys.nFacts; f += 1) {
      let off: i32 = sys.factsStateOff[f];
      evalFactsF(sys, f, x, y, ((fOut as usize) + ((off * 8) as usize)) as f64*, 0 as i32*, 0 as f64*);
    }
  }
}

export function rmsDaeEvalG(sys: RmsDaeSystem, x: f64*, y: f64*, gOut: f64*): void {
  let nb: i32 = sys.nBuses;
  let pf: PowerFlowSolver = sys.pf;
  let sbase: f64 = pf.sbase;
  unsafe {
    for (let i: i32 = 0; i < nb; i += 1) {
      sys.busIrGen[i] = 0.0;
      sys.busIiGen[i] = 0.0;
    }

    for (let m: i32 = 0; m < sys.nMachines; m += 1) {
      if (sys.machOnline[m] == 0) continue;
      let b: i32 = sys.machBus[m];
      let off: i32 = sys.machStateOff[m];
      let delta: f64 = x[off + 0];
      let eqp: f64 = x[off + 2];
      let edp: f64 = x[off + 3];
      let thB: f64 = y[b];
      let vB: f64 = y[nb + b];

      let ra: f64 = sys.machRa[m];
      let xdp: f64 = sys.machXdp[m];
      let xqp: f64 = sys.machXqp[m];
      let det: f64 = ra * ra + xdp * xqp;
      let invDet: f64 = (1.0 / det) if det > 1.0e-12 else 1.0;

      let dAng: f64 = delta - thB;
      let vd: f64 = vB * sin(dAng);
      let vq: f64 = vB * cos(dAng);
      let id: f64 = (ra * (edp - vd) + xqp * (eqp - vq)) * invDet;
      let iq: f64 = (-xdp * (edp - vd) + ra * (eqp - vq)) * invDet;

      let sD: f64 = sin(delta);
      let cD: f64 = cos(delta);
      let sRatio: f64 = sys.machMbase[m] / sbase;
      sys.busIrGen[b] += sRatio * (id * sD + iq * cD);
      sys.busIiGen[b] += sRatio * (-id * cD + iq * sD);
    }

    for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
      if (sys.ibrOnline[k] == 0) continue;
      evalIbrGInto(sys, k, x, y, sys.cTmp);
      let b: i32 = sys.ibrBus[k];
      sys.busIrGen[b] += sys.cTmp[0];
      sys.busIiGen[b] += sys.cTmp[1];
    }
    for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
      if (sys.loadOnline[d] == 0) continue;
      evalDynLoadGInto(sys, d, x, y, sys.cTmp);
      let b: i32 = sys.loadBus[d];
      sys.busIrGen[b] -= sys.cTmp[0];
      sys.busIiGen[b] -= sys.cTmp[1];
    }
    for (let f: i32 = 0; f < sys.nFacts; f += 1) {
      if (sys.factsOnline[f] == 0) continue;
      evalFactsGInto(sys, f, x, y, sys.cTmp);
      let b: i32 = sys.factsBus[f];
      sys.busIrGen[b] += sys.cTmp[0];
      sys.busIiGen[b] += sys.cTmp[1];
    }

    let hasCsr: bool = pf.yNnz > 0 && ((pf.yRowPtr[nb as isize] as i32) == pf.yNnz);
    for (let i: i32 = 0; i < nb; i += 1) {
      let vi: f64 = y[nb + i];
      let thi: f64 = y[i];
      let vrI: f64 = vi * cos(thi);
      let viI: f64 = vi * sin(thi);

      let iLoadR: f64 = sys.busLoadG[i] * vrI - sys.busLoadB[i] * viI;
      let iLoadI: f64 = sys.busLoadG[i] * viI + sys.busLoadB[i] * vrI;

      let iNetR: f64 = 0.0;
      let iNetI: f64 = 0.0;
      if (hasCsr) {
        let rs: isize = pf.yRowPtr[i as isize];
        let re: isize = pf.yRowPtr[(i + 1) as isize];
        for (let idx: isize = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx] as i32;
          let vk: f64 = y[nb + k];
          let thk: f64 = y[k];
          let vrK: f64 = vk * cos(thk);
          let viK: f64 = vk * sin(thk);
          let g: f64 = pf.yG[idx as i32];
          let b: f64 = pf.yB[idx as i32];
          iNetR += g * vrK - b * viK;
          iNetI += g * viK + b * vrK;
        }
      } else {
        for (let k: i32 = 0; k < nb; k += 1) {
          let vk: f64 = y[nb + k];
          let thk: f64 = y[k];
          let vrK: f64 = vk * cos(thk);
          let viK: f64 = vk * sin(thk);
          let g: f64 = pf.gBus[i * nb + k];
          let b: f64 = pf.bBus[i * nb + k];
          iNetR += g * vrK - b * viK;
          iNetI += g * viK + b * vrK;
        }
      }

      gOut[i] = sys.busIrGen[i] - iLoadR - iNetR;
      gOut[nb + i] = sys.busIiGen[i] - iLoadI - iNetI;
    }
  }
}

export function rmsDaeInitFromPowerFlow(sys: RmsDaeSystem): f64 {
  let pf: PowerFlowSolver = sys.pf;
  let nb: i32 = sys.nBuses;
  sys.tNow = 0.0;
  rmsDaeRecomputeLayout(sys);
  rmsDaeRebuildBusMachIndex(sys);
  pfBuildYbusKernel(pf);

  let maxRes: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < sys.nEvents; i += 1) sys.evApplied[i] = 0;
    for (let m: i32 = 0; m < sys.nMachines; m += 1) sys.machOnline[m] = 1;
    for (let k: i32 = 0; k < sys.nIbrs; k += 1) sys.ibrOnline[k] = 1;
    for (let d: i32 = 0; d < sys.nDynLoads; d += 1) sys.loadOnline[d] = 1;
    for (let f: i32 = 0; f < sys.nFacts; f += 1) sys.factsOnline[f] = 1;
    for (let i: i32 = 0; i < nb; i += 1) {
      pf.gShuntPu[i] -= sys.busFaultG[i];
      pf.bShuntPu[i] -= sys.busFaultB[i];
      sys.busFaultG[i] = 0.0;
      sys.busFaultB[i] = 0.0;
      sys.y[i] = pf.va[i];
      sys.y[nb + i] = pf.vm[i] if pf.vm[i] > 1.0e-4 else 1.0;
    }
    for (let r: i32 = 0; r < sys.nRelays; r += 1) {
      sys.relayTripped[r] = 0;
      sys.relayTimer[r] = 0.0;
      let rb: i32 = sys.relayBus[r];
      sys.relayPrevAngle[r] = sys.y[rb] if (rb >= 0 && rb < nb) else 0.0;
    }
    pfBuildYbusKernel(pf);

    let hasCsr: bool = pf.yNnz > 0 && ((pf.yRowPtr[nb as isize] as i32) == pf.yNnz);
    for (let i: i32 = 0; i < nb; i += 1) {
      let iRe: f64 = 0.0;
      let iIm: f64 = 0.0;
      if (hasCsr) {
        let rs: isize = pf.yRowPtr[i as isize];
        let re: isize = pf.yRowPtr[(i + 1) as isize];
        for (let idx: isize = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx] as i32;
          let vk: f64 = sys.y[nb + k];
          let thk: f64 = sys.y[k];
          let vrK: f64 = vk * cos(thk);
          let viK: f64 = vk * sin(thk);
          let g: f64 = pf.yG[idx as i32];
          let b: f64 = pf.yB[idx as i32];
          iRe += g * vrK - b * viK;
          iIm += g * viK + b * vrK;
        }
      } else {
        for (let k: i32 = 0; k < nb; k += 1) {
          let vk: f64 = sys.y[nb + k];
          let thk: f64 = sys.y[k];
          let vrK: f64 = vk * cos(thk);
          let viK: f64 = vk * sin(thk);
          let g: f64 = pf.gBus[i * nb + k];
          let b: f64 = pf.bBus[i * nb + k];
          iRe += g * vrK - b * viK;
          iIm += g * viK + b * vrK;
        }
      }

      let vi: f64 = sys.y[nb + i];
      let thi: f64 = sys.y[i];
      let vrI: f64 = vi * cos(thi);
      let viI: f64 = vi * sin(thi);
      let vm2: f64 = vi * vi;
      let pCalc0: f64 = vrI * iRe + viI * iIm;
      let qCalc0: f64 = viI * iRe - vrI * iIm;

      // 1. FACTS / HVDC
      let fStart: i32 = sys.busFactsStart[i];
      let fEnd: i32 = sys.busFactsStart[i + 1];
      let iFactsR0: f64 = 0.0;
      let iFactsI0: f64 = 0.0;
      for (let fp: i32 = fStart; fp < fEnd; fp += 1) {
        let f: i32 = sys.busFactsList[fp];
        let fOff: i32 = sys.factsStateOff[f];
        let fk: i32 = sys.factsKind[f];
        sys.factsVref[f] = vi;
        if (fk == (DyrModelKind.CDC4T as i32) || fk == (DyrModelKind.VSC_DC as i32)) {
          sys.x[fOff] = sys.factsP0[f];
        } else if (fk == (DyrModelKind.SVSMO3 as i32)) {
          let iq0: f64 = sys.factsQ0[f] / vi;
          sys.factsB0[f] = iq0;
          sys.x[fOff] = iq0;
        } else {
          let b0: f64 = sys.factsQ0[f] / vm2;
          sys.factsB0[f] = b0;
          sys.x[fOff] = b0;
        }
        evalFactsGInto(sys, f, sys.x, sys.y, sys.cTmp);
        iFactsR0 += sys.cTmp[0];
        iFactsI0 += sys.cTmp[1];
      }
      let pFacts0: f64 = vrI * iFactsR0 + viI * iFactsI0;
      let qFacts0: f64 = viI * iFactsR0 - vrI * iFactsI0;

      // 2. Static + Dynamic Loads
      let mStart: i32 = sys.busMachStart[i];
      let mEnd: i32 = sys.busMachStart[i + 1];
      let ibrStart: i32 = sys.busIbrStart[i];
      let ibrEnd: i32 = sys.busIbrStart[i + 1];
      let hasGen: bool = (mEnd > mStart) || (ibrEnd > ibrStart);

      let pStatic: f64 = sys.busLoadP0[i];
      let qStatic: f64 = sys.busLoadQ0[i];
      if (!hasGen && sys.busLoadExplicit[i] == 0) {
        pStatic = -pCalc0 + pFacts0;
        qStatic = -qCalc0 + qFacts0;
      }

      let dlStart: i32 = sys.busDynLoadStart[i];
      let dlEnd: i32 = sys.busDynLoadStart[i + 1];
      let iDynLoadR0: f64 = 0.0;
      let iDynLoadI0: f64 = 0.0;
      if (dlEnd > dlStart) {
        let nAuto: i32 = 0;
        let pExpSum: f64 = 0.0;
        let qExpSum: f64 = 0.0;
        for (let dp: i32 = dlStart; dp < dlEnd; dp += 1) {
          let d: i32 = sys.busDynLoadList[dp];
          if (sys.loadP0Spec[d] > 0.0) {
            pExpSum += sys.loadP0Spec[d];
            qExpSum += sys.loadQ0Spec[d];
          } else {
            nAuto += 1;
          }
        }
        let pAutoPool: f64 = pStatic;
        let qAutoPool: f64 = qStatic;
        if (!hasGen && sys.busLoadExplicit[i] == 0) {
          pAutoPool = pStatic - pExpSum;
          qAutoPool = qStatic - qExpSum;
          pStatic = 0.0 if nAuto > 0 else (pStatic - pExpSum);
          qStatic = 0.0 if nAuto > 0 else (qStatic - qExpSum);
        } else if (nAuto > 0) {
          pStatic = 0.0;
          qStatic = 0.0;
        }
        for (let dp: i32 = dlStart; dp < dlEnd; dp += 1) {
          let d: i32 = sys.busDynLoadList[dp];
          let dOff: i32 = sys.loadStateOff[d];
          if (sys.loadP0Spec[d] > 0.0) {
            sys.loadP0[d] = sys.loadP0Spec[d];
            sys.loadQ0[d] = sys.loadQ0Spec[d];
          } else if (nAuto > 0) {
            sys.loadP0[d] = pAutoPool / (nAuto as f64);
            sys.loadQ0[d] = qAutoPool / (nAuto as f64);
          }
          sys.loadV0[d] = vi;
          if (sys.loadKind[d] == (DyrModelKind.LD1PAC as i32)) {
            sys.loadS0[d] = 0.0;
            sys.x[dOff] = 0.0;
          } else {
            let s0: f64 = 0.02;
            sys.loadS0[d] = s0;
            sys.x[dOff] = s0;
            let pMot0: f64 = sys.loadFMot[d] * sys.loadP0[d];
            let qMot0: f64 = sys.loadFMot[d] * sys.loadQ0[d];
            let rEff0: f64 = sys.loadRr[d] / s0;
            let xLr: f64 = sys.loadXlr[d];
            let z2_0: f64 = rEff0 * rEff0 + xLr * xLr;
            let gUnit0: f64 = rEff0 / z2_0;
            let bUnit0: f64 = -xLr / z2_0;
            if (sys.loadFMot[d] > 1.0e-6 && pMot0 > 1.0e-8) {
              let sc: f64 = pMot0 / (vm2 * gUnit0);
              sys.loadScale[d] = sc;
              sys.loadBmag[d] = (-qMot0 / vm2) - sc * bUnit0;
            } else {
              sys.loadScale[d] = 0.0;
              sys.loadBmag[d] = -qMot0 / vm2;
            }
          }
          evalDynLoadGInto(sys, d, sys.x, sys.y, sys.cTmp);
          iDynLoadR0 += sys.cTmp[0];
          iDynLoadI0 += sys.cTmp[1];
        }
      }

      if (!hasGen && sys.busLoadExplicit[i] == 0) {
        sys.busLoadP0[i] = pStatic;
        sys.busLoadQ0[i] = qStatic;
      }
      sys.busLoadG[i] = pStatic / vm2;
      sys.busLoadB[i] = -qStatic / vm2;

      // 3. Synchronous machines & IBRs
      if (hasGen) {
        let totalMbase: f64 = 0.0;
        for (let mp: i32 = mStart; mp < mEnd; mp += 1) totalMbase += sys.machMbase[sys.busMachList[mp]];
        for (let kp: i32 = ibrStart; kp < ibrEnd; kp += 1) totalMbase += sys.ibrMbase[sys.busIbrList[kp]];
        if (totalMbase <= 0.0) totalMbase = pf.sbase;

        let iLoadR0: f64 = sys.busLoadG[i] * vrI - sys.busLoadB[i] * viI;
        let iLoadI0: f64 = sys.busLoadG[i] * viI + sys.busLoadB[i] * vrI;
        let irGenBus: f64 = iRe + iLoadR0 + iDynLoadR0 - iFactsR0;
        let iiGenBus: f64 = iIm + iLoadI0 + iDynLoadI0 - iFactsI0;

        for (let mp: i32 = mStart; mp < mEnd; mp += 1) {
          let m: i32 = sys.busMachList[mp];
          let share: f64 = sys.machMbase[m] / totalMbase;
          let sRatio: f64 = sys.machMbase[m] / pf.sbase;
          let irMach: f64 = (irGenBus * share) / sRatio;
          let iiMach: f64 = (iiGenBus * share) / sRatio;

          let ra: f64 = sys.machRa[m];
          let xd: f64 = sys.machXd[m];
          let xq: f64 = sys.machXq[m];
          let xdp: f64 = sys.machXdp[m];
          let xqp: f64 = sys.machXqp[m];
          let xl: f64 = sys.machXl[m];
          let s10: f64 = sys.machS10[m];
          let s12: f64 = sys.machS12[m];

          let satVal: f64 = 0.0;
          if (s10 > 0.0 || s12 > 0.0) {
            let psiAgR: f64 = vrI + ra * irMach - xl * iiMach;
            let psiAgI: f64 = viI + ra * iiMach + xl * irMach;
            let eAg: f64 = sqrt(psiAgR * psiAgR + psiAgI * psiAgI);
            satVal = pbQuadraticSat(eAg, 1.0, s10, 1.2, s12);
          }
          let qSatRatio: f64 = (xq - xl) / max(0.1, xd - xl);
          let xqSat: f64 = xqp + (xq - xqp) / (1.0 + satVal * qSatRatio);

          let eqr: f64 = vrI + ra * irMach - xqSat * iiMach;
          let eqi: f64 = viI + ra * iiMach + xqSat * irMach;
          let delta0: f64 = atan2(eqi, eqr);

          let sD: f64 = sin(delta0);
          let cD: f64 = cos(delta0);
          let vd0: f64 = vrI * sD - viI * cD;
          let vq0: f64 = vrI * cD + viI * sD;
          let id0: f64 = irMach * sD - iiMach * cD;
          let iq0: f64 = irMach * cD + iiMach * sD;

          let eqp0: f64 = vq0 + ra * iq0 + xdp * id0;
          let edp0: f64 = vd0 + ra * id0 - xqp * iq0;
          let efd0: f64 = eqp0 + (xd - xdp) * id0 + satVal * eqp0;
          let pm0: f64 = (vd0 + ra * id0) * id0 + (vq0 + ra * iq0) * iq0;

          sys.machEfd0[m] = efd0;
          sys.machPm0[m] = pm0;

          let off: i32 = sys.machStateOff[m];
          sys.x[off + 0] = delta0;
          sys.x[off + 1] = 1.0;
          sys.x[off + 2] = eqp0;
          sys.x[off + 3] = edp0;

          let curIdx: i32 = 4;
          if (sys.machHasAvr[m] != 0) {
            if (efd0 > sys.machVrMax[m]) sys.machVrMax[m] = efd0 + 1.0;
            if (efd0 < sys.machVrMin[m]) sys.machVrMin[m] = efd0 - 1.0;
            sys.machVref[m] = vi + efd0 / sys.machKa[m];
            sys.x[off + curIdx] = efd0;
            curIdx += 1;
          }
          if (sys.machHasGov[m] != 0) {
            if (pm0 > sys.machVMax[m]) sys.machVMax[m] = pm0 + 0.5;
            if (pm0 < sys.machVMin[m]) sys.machVMin[m] = pm0 - 0.5;
            sys.machPref[m] = pm0;
            sys.x[off + curIdx] = pm0;
            sys.x[off + curIdx + 1] = pm0;
            curIdx += 2;
          }
          if (sys.machHasPss[m] != 0) {
            sys.x[off + curIdx] = 0.0;
            sys.x[off + curIdx + 1] = 0.0;
          }
        }

        for (let kp: i32 = ibrStart; kp < ibrEnd; kp += 1) {
          let k: i32 = sys.busIbrList[kp];
          let share: f64 = sys.ibrMbase[k] / totalMbase;
          let sRatio: f64 = sys.ibrMbase[k] / pf.sbase;
          let irIbr: f64 = (irGenBus * share) / sRatio;
          let iiIbr: f64 = (iiGenBus * share) / sRatio;
          let p0Ibr: f64 = vrI * irIbr + viI * iiIbr;
          let q0Ibr: f64 = viI * irIbr - vrI * iiIbr;
          let ip0: f64 = p0Ibr / vi;
          let iq0: f64 = q0Ibr / vi;
          let iHyp: f64 = sqrt(ip0 * ip0 + iq0 * iq0);
          if (iHyp * 1.02 > sys.ibrImax[k]) sys.ibrImax[k] = iHyp * 1.02;

          sys.ibrP0[k] = p0Ibr;
          sys.ibrQ0[k] = q0Ibr;
          sys.ibrVref[k] = vi;
          let kOff: i32 = sys.ibrStateOff[k];
          if (sys.ibrKind[k] == (DyrModelKind.REGFM_A1 as i32)) {
            let rv: f64 = 0.01;
            let xv: f64 = sys.ibrXv[k];
            let eR0: f64 = vrI + rv * irIbr - xv * iiIbr;
            let eI0: f64 = viI + rv * iiIbr + xv * irIbr;
            let eMag0: f64 = sqrt(eR0 * eR0 + eI0 * eI0);
            sys.ibrE0[k] = eMag0;
            sys.x[kOff + 0] = atan2(eI0, eR0);
            sys.x[kOff + 1] = 1.0;
            sys.x[kOff + 2] = eMag0;
            sys.x[kOff + 3] = p0Ibr;
          } else {
            sys.x[kOff + 0] = ip0;
            sys.x[kOff + 1] = iq0;
            sys.x[kOff + 2] = vi;
            sys.x[kOff + 3] = iq0;
          }
        }
      }
    }

    rmsDaeEvalF(sys, sys.x, sys.y, sys.fCur);
    rmsDaeEvalG(sys, sys.x, sys.y, sys.gCur);
    for (let i: i32 = 0; i < sys.nStates; i += 1) {
      let a: f64 = abs(sys.fCur[i]);
      if (a > maxRes) maxRes = a;
    }
    for (let i: i32 = 0; i < sys.nAlg; i += 1) {
      let a: f64 = abs(sys.gCur[i]);
      if (a > maxRes) maxRes = a;
    }
  }
  return maxRes;
}

function rmsDaeEvalFWithClamps(sys: RmsDaeSystem, x: f64*, y: f64*, fOut: f64*): void {
  unsafe {
    for (let m: i32 = 0; m < sys.nMachines; m += 1) {
      let off: i32 = sys.machStateOff[m];
      evalMachineF(
        sys, m, x, y,
        ((fOut as usize) + ((off * 8) as usize)) as f64*,
        ((sys.clampFlags as usize) + ((off * 4) as usize)) as i32*,
        ((sys.clampTargets as usize) + ((off * 8) as usize)) as f64*
      );
    }
    for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
      let off: i32 = sys.ibrStateOff[k];
      evalIbrF(
        sys, k, x, y,
        ((fOut as usize) + ((off * 8) as usize)) as f64*,
        ((sys.clampFlags as usize) + ((off * 4) as usize)) as i32*,
        ((sys.clampTargets as usize) + ((off * 8) as usize)) as f64*
      );
    }
    for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
      let off: i32 = sys.loadStateOff[d];
      evalDynLoadF(
        sys, d, x, y,
        ((fOut as usize) + ((off * 8) as usize)) as f64*,
        ((sys.clampFlags as usize) + ((off * 4) as usize)) as i32*,
        ((sys.clampTargets as usize) + ((off * 8) as usize)) as f64*
      );
    }
    for (let f: i32 = 0; f < sys.nFacts; f += 1) {
      let off: i32 = sys.factsStateOff[f];
      evalFactsF(
        sys, f, x, y,
        ((fOut as usize) + ((off * 8) as usize)) as f64*,
        ((sys.clampFlags as usize) + ((off * 4) as usize)) as i32*,
        ((sys.clampTargets as usize) + ((off * 8) as usize)) as f64*
      );
    }
  }
}

function rmsDaeClampNonWindupStates(sys: RmsDaeSystem, x: f64*): void {
  unsafe {
    for (let m: i32 = 0; m < sys.nMachines; m += 1) {
      let off: i32 = sys.machStateOff[m];
      let curIdx: i32 = 4;
      if (sys.machHasAvr[m] != 0) {
        x[off + curIdx] = pbClamp(x[off + curIdx], sys.machVrMin[m], sys.machVrMax[m]);
        curIdx += 1;
      }
      if (sys.machHasGov[m] != 0) {
        x[off + curIdx] = pbClamp(x[off + curIdx], sys.machVMin[m], sys.machVMax[m]);
      }
    }
    for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
      let off: i32 = sys.ibrStateOff[k];
      if (sys.ibrKind[k] == (DyrModelKind.REGFM_A1 as i32)) {
        x[off + 1] = pbClamp(x[off + 1], 0.5, 1.5);
        x[off + 2] = pbClamp(x[off + 2], 0.4, 1.6);
      } else {
        let im: f64 = sys.ibrImax[k];
        x[off + 3] = pbClamp(x[off + 3], -im, im);
      }
    }
    for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
      let off: i32 = sys.loadStateOff[d];
      if (sys.loadKind[d] == (DyrModelKind.LD1PAC as i32)) {
        x[off] = pbClamp(x[off], 0.0, 1.0);
      } else {
        x[off] = pbClamp(x[off], 0.001, 0.99);
      }
    }
    for (let f: i32 = 0; f < sys.nFacts; f += 1) {
      let off: i32 = sys.factsStateOff[f];
      let fk: i32 = sys.factsKind[f];
      if (fk == (DyrModelKind.CDC4T as i32) || fk == (DyrModelKind.VSC_DC as i32)) {
        let pLim: f64 = max(abs(sys.factsP0[f]) + 0.5, sys.factsBmax[f]);
        x[off] = pbClamp(x[off], -pLim, pLim);
      } else {
        x[off] = pbClamp(x[off], sys.factsBmin[f], sys.factsBmax[f]);
      }
    }
  }
}

function emitAlgJacobianRow(
  sys: RmsDaeSystem,
  busIdx: i32,
  isImag: i32,
  x: f64*,
  y: f64*,
  jColIdx: isize*,
  jVals: f64*,
  jNnzIn: isize,
  algOnly: bool
): isize {
  let nb: i32 = sys.nBuses;
  let ns: i32 = sys.nStates;
  let colOff: i32 = 0 if algOnly else ns;
  let pf: PowerFlowSolver = sys.pf;
  let sbase: f64 = pf.sbase;
  let jNnz: isize = jNnzIn;
  unsafe {
    let thI: f64 = y[busIdx];
    let vI: f64 = y[nb + busIdx];
    let cThI: f64 = cos(thI);
    let sThI: f64 = sin(thI);
    let vrI: f64 = vI * cThI;
    let viI: f64 = vI * sThI;

    let dGenDTh: f64 = 0.0;
    let dGenDV: f64 = 0.0;
    let dDynLoadDTh: f64 = 0.0;
    let dDynLoadDV: f64 = 0.0;

    let mStart: i32 = sys.busMachStart[busIdx];
    let mEnd: i32 = sys.busMachStart[busIdx + 1];
    for (let mp: i32 = mStart; mp < mEnd; mp += 1) {
      let m: i32 = sys.busMachList[mp];
      if (sys.machOnline[m] == 0) continue;
      let off: i32 = sys.machStateOff[m];
      let delta: f64 = x[off + 0];
      let eqp: f64 = x[off + 2];
      let edp: f64 = x[off + 3];

      let ra: f64 = sys.machRa[m];
      let xdp: f64 = sys.machXdp[m];
      let xqp: f64 = sys.machXqp[m];
      let det: f64 = ra * ra + xdp * xqp;
      let invDet: f64 = (1.0 / det) if det > 1.0e-12 else 1.0;

      let dAng: f64 = delta - thI;
      let sDA: f64 = sin(dAng);
      let cDA: f64 = cos(dAng);
      let vd: f64 = vI * sDA;
      let vq: f64 = vI * cDA;
      let id: f64 = (ra * (edp - vd) + xqp * (eqp - vq)) * invDet;
      let iq: f64 = (-xdp * (edp - vd) + ra * (eqp - vq)) * invDet;

      let sD: f64 = sin(delta);
      let cD: f64 = cos(delta);
      let sRatio: f64 = sys.machMbase[m] / sbase;

      let dIdDVd: f64 = -ra * invDet;
      let dIdDVq: f64 = -xqp * invDet;
      let dIqDVd: f64 = xdp * invDet;
      let dIqDVq: f64 = -ra * invDet;

      if (!algOnly) {
        let dIdDd: f64 = dIdDVd * vq - dIdDVq * vd;
        let dIqDd: f64 = dIqDVd * vq - dIqDVq * vd;
        let dIdDEqp: f64 = xqp * invDet;
        let dIqDEqp: f64 = ra * invDet;
        let dIdDEdp: f64 = ra * invDet;
        let dIqDEdp: f64 = -xdp * invDet;

        let dColDelta: f64 = 0.0;
        let dColEqp: f64 = 0.0;
        let dColEdp: f64 = 0.0;
        if (isImag == 0) {
          dColDelta = sRatio * (dIdDd * sD + id * cD + dIqDd * cD - iq * sD);
          dColEqp = sRatio * (dIdDEqp * sD + dIqDEqp * cD);
          dColEdp = sRatio * (dIdDEdp * sD + dIqDEdp * cD);
        } else {
          dColDelta = sRatio * (-dIdDd * cD + id * sD + dIqDd * sD + iq * cD);
          dColEqp = sRatio * (-dIdDEqp * cD + dIqDEqp * sD);
          dColEdp = sRatio * (-dIdDEdp * cD + dIqDEdp * sD);
        }
        jColIdx[jNnz] = (off + 0) as isize;
        jVals[jNnz as i32] = dColDelta;
        jNnz += 1;
        jColIdx[jNnz] = (off + 2) as isize;
        jVals[jNnz as i32] = dColEqp;
        jNnz += 1;
        jColIdx[jNnz] = (off + 3) as isize;
        jVals[jNnz as i32] = dColEdp;
        jNnz += 1;
      }

      let dIdDTh: f64 = dIdDVd * (-vq) + dIdDVq * vd;
      let dIqDTh: f64 = dIqDVd * (-vq) + dIqDVq * vd;
      let dIdDV: f64 = dIdDVd * sDA + dIdDVq * cDA;
      let dIqDV: f64 = dIqDVd * sDA + dIqDVq * cDA;
      if (isImag == 0) {
        dGenDTh += sRatio * (dIdDTh * sD + dIqDTh * cD);
        dGenDV += sRatio * (dIdDV * sD + dIqDV * cD);
      } else {
        dGenDTh += sRatio * (-dIdDTh * cD + dIqDTh * sD);
        dGenDV += sRatio * (-dIdDV * cD + dIqDV * sD);
      }
    }

    let iStart: i32 = sys.busIbrStart[busIdx];
    let iEnd: i32 = sys.busIbrStart[busIdx + 1];
    for (let kp: i32 = iStart; kp < iEnd; kp += 1) {
      let k: i32 = sys.busIbrList[kp];
      if (sys.ibrOnline[k] == 0) continue;
      let off: i32 = sys.ibrStateOff[k];
      evalIbrGInto(sys, k, x, y, sys.cTmp);
      let baseVal: f64 = sys.cTmp[0] if isImag == 0 else sys.cTmp[1];

      if (!algOnly) {
        for (let c: i32 = 0; c < 4; c += 1) {
          let orig: f64 = x[off + c];
          let eps: f64 = 1.0e-7 * (1.0 + abs(orig));
          x[off + c] = orig + eps;
          evalIbrGInto(sys, k, x, y, sys.cTmp);
          x[off + c] = orig;
          let dVal: f64 = ((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseVal) / eps;
          if (abs(dVal) > 1.0e-15) {
            jColIdx[jNnz] = (off + c) as isize;
            jVals[jNnz as i32] = dVal;
            jNnz += 1;
          }
        }
      }

      let epsTh: f64 = 1.0e-7 * (1.0 + abs(thI));
      y[busIdx] = thI + epsTh;
      evalIbrGInto(sys, k, x, y, sys.cTmp);
      y[busIdx] = thI;
      dGenDTh += ((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseVal) / epsTh;

      let epsV: f64 = 1.0e-7 * (1.0 + abs(vI));
      y[nb + busIdx] = vI + epsV;
      evalIbrGInto(sys, k, x, y, sys.cTmp);
      y[nb + busIdx] = vI;
      dGenDV += ((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseVal) / epsV;
    }

    let dlStart: i32 = sys.busDynLoadStart[busIdx];
    let dlEnd: i32 = sys.busDynLoadStart[busIdx + 1];
    for (let dp: i32 = dlStart; dp < dlEnd; dp += 1) {
      let d: i32 = sys.busDynLoadList[dp];
      if (sys.loadOnline[d] == 0) continue;
      let off: i32 = sys.loadStateOff[d];
      evalDynLoadGInto(sys, d, x, y, sys.cTmp);
      let baseDraw: f64 = sys.cTmp[0] if isImag == 0 else sys.cTmp[1];

      if (!algOnly) {
        let orig: f64 = x[off];
        let eps: f64 = 1.0e-7 * (1.0 + abs(orig));
        x[off] = orig + eps;
        evalDynLoadGInto(sys, d, x, y, sys.cTmp);
        x[off] = orig;
        let dCol: f64 = -((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseDraw) / eps;
        if (abs(dCol) > 1.0e-15) {
          jColIdx[jNnz] = off as isize;
          jVals[jNnz as i32] = dCol;
          jNnz += 1;
        }
      }

      let epsTh: f64 = 1.0e-7 * (1.0 + abs(thI));
      y[busIdx] = thI + epsTh;
      evalDynLoadGInto(sys, d, x, y, sys.cTmp);
      y[busIdx] = thI;
      dDynLoadDTh += ((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseDraw) / epsTh;

      let epsV: f64 = 1.0e-7 * (1.0 + abs(vI));
      y[nb + busIdx] = vI + epsV;
      evalDynLoadGInto(sys, d, x, y, sys.cTmp);
      y[nb + busIdx] = vI;
      dDynLoadDV += ((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseDraw) / epsV;
    }

    let fStart: i32 = sys.busFactsStart[busIdx];
    let fEnd: i32 = sys.busFactsStart[busIdx + 1];
    for (let fp: i32 = fStart; fp < fEnd; fp += 1) {
      let f: i32 = sys.busFactsList[fp];
      if (sys.factsOnline[f] == 0) continue;
      let off: i32 = sys.factsStateOff[f];
      evalFactsGInto(sys, f, x, y, sys.cTmp);
      let baseInj: f64 = sys.cTmp[0] if isImag == 0 else sys.cTmp[1];

      if (!algOnly) {
        let orig: f64 = x[off];
        let eps: f64 = 1.0e-7 * (1.0 + abs(orig));
        x[off] = orig + eps;
        evalFactsGInto(sys, f, x, y, sys.cTmp);
        x[off] = orig;
        let dCol: f64 = ((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseInj) / eps;
        if (abs(dCol) > 1.0e-15) {
          jColIdx[jNnz] = off as isize;
          jVals[jNnz as i32] = dCol;
          jNnz += 1;
        }
      }

      let epsTh: f64 = 1.0e-7 * (1.0 + abs(thI));
      y[busIdx] = thI + epsTh;
      evalFactsGInto(sys, f, x, y, sys.cTmp);
      y[busIdx] = thI;
      dGenDTh += ((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseInj) / epsTh;

      let epsV: f64 = 1.0e-7 * (1.0 + abs(vI));
      y[nb + busIdx] = vI + epsV;
      evalFactsGInto(sys, f, x, y, sys.cTmp);
      y[nb + busIdx] = vI;
      dGenDV += ((sys.cTmp[0] if isImag == 0 else sys.cTmp[1]) - baseInj) / epsV;
    }

    let gL: f64 = sys.busLoadG[busIdx];
    let bL: f64 = sys.busLoadB[busIdx];
    let dLoadDTh: f64 = ((-gL * viI - bL * vrI) if isImag == 0 else (gL * vrI - bL * viI)) + dDynLoadDTh;
    let dLoadDV: f64 = ((gL * cThI - bL * sThI) if isImag == 0 else (gL * sThI + bL * cThI)) + dDynLoadDV;
    let hasCsr: bool = pf.yNnz > 0 && ((pf.yRowPtr[nb as isize] as i32) == pf.yNnz);

    if (hasCsr) {
      let rs: isize = pf.yRowPtr[busIdx as isize];
      let re: isize = pf.yRowPtr[(busIdx + 1) as isize];
      let diagDone: bool = false;
      for (let idx: isize = rs; idx < re; idx += 1) {
        let k: i32 = pf.yColIdx[idx] as i32;
        if (!diagDone && k > busIdx) {
          jColIdx[jNnz] = (colOff + busIdx) as isize;
          jVals[jNnz as i32] = dGenDTh - dLoadDTh;
          jNnz += 1;
          diagDone = true;
        }
        let vk: f64 = y[nb + k];
        let thk: f64 = y[k];
        let vrK: f64 = vk * cos(thk);
        let viK: f64 = vk * sin(thk);
        let g: f64 = pf.yG[idx as i32];
        let b: f64 = pf.yB[idx as i32];
        let dNetDTh: f64 = (-g * viK - b * vrK) if isImag == 0 else (g * vrK - b * viK);
        let val: f64 = -dNetDTh;
        if (k == busIdx) {
          val += dGenDTh - dLoadDTh;
          diagDone = true;
        }
        jColIdx[jNnz] = (colOff + k) as isize;
        jVals[jNnz as i32] = val;
        jNnz += 1;
      }
      if (!diagDone) {
        jColIdx[jNnz] = (colOff + busIdx) as isize;
        jVals[jNnz as i32] = dGenDTh - dLoadDTh;
        jNnz += 1;
      }
    } else {
      for (let k: i32 = 0; k < nb; k += 1) {
        let g: f64 = pf.gBus[busIdx * nb + k];
        let b: f64 = pf.bBus[busIdx * nb + k];
        if (k != busIdx && abs(g) <= 1.0e-14 && abs(b) <= 1.0e-14) continue;
        let vk: f64 = y[nb + k];
        let thk: f64 = y[k];
        let vrK: f64 = vk * cos(thk);
        let viK: f64 = vk * sin(thk);
        let dNetDTh: f64 = (-g * viK - b * vrK) if isImag == 0 else (g * vrK - b * viK);
        let val: f64 = -dNetDTh;
        if (k == busIdx) val += dGenDTh - dLoadDTh;
        jColIdx[jNnz] = (colOff + k) as isize;
        jVals[jNnz as i32] = val;
        jNnz += 1;
      }
    }

    if (hasCsr) {
      let rs: isize = pf.yRowPtr[busIdx as isize];
      let re: isize = pf.yRowPtr[(busIdx + 1) as isize];
      let diagDone: bool = false;
      for (let idx: isize = rs; idx < re; idx += 1) {
        let k: i32 = pf.yColIdx[idx] as i32;
        if (!diagDone && k > busIdx) {
          jColIdx[jNnz] = (colOff + nb + busIdx) as isize;
          jVals[jNnz as i32] = dGenDV - dLoadDV;
          jNnz += 1;
          diagDone = true;
        }
        let thk: f64 = y[k];
        let cThK: f64 = cos(thk);
        let sThK: f64 = sin(thk);
        let g: f64 = pf.yG[idx as i32];
        let b: f64 = pf.yB[idx as i32];
        let dNetDV: f64 = (g * cThK - b * sThK) if isImag == 0 else (g * sThK + b * cThK);
        let val: f64 = -dNetDV;
        if (k == busIdx) {
          val += dGenDV - dLoadDV;
          diagDone = true;
        }
        jColIdx[jNnz] = (colOff + nb + k) as isize;
        jVals[jNnz as i32] = val;
        jNnz += 1;
      }
      if (!diagDone) {
        jColIdx[jNnz] = (colOff + nb + busIdx) as isize;
        jVals[jNnz as i32] = dGenDV - dLoadDV;
        jNnz += 1;
      }
    } else {
      for (let k: i32 = 0; k < nb; k += 1) {
        let g: f64 = pf.gBus[busIdx * nb + k];
        let b: f64 = pf.bBus[busIdx * nb + k];
        if (k != busIdx && abs(g) <= 1.0e-14 && abs(b) <= 1.0e-14) continue;
        let thk: f64 = y[k];
        let cThK: f64 = cos(thk);
        let sThK: f64 = sin(thk);
        let dNetDV: f64 = (g * cThK - b * sThK) if isImag == 0 else (g * sThK + b * cThK);
        let val: f64 = -dNetDV;
        if (k == busIdx) val += dGenDV - dLoadDV;
        jColIdx[jNnz] = (colOff + nb + k) as isize;
        jVals[jNnz as i32] = val;
        jNnz += 1;
      }
    }
  }
  return jNnz;
}

function evalDevLocalF(sys: RmsDaeSystem, devKind: i32, devIdx: i32, x: f64*, y: f64*, fOut: f64*): void {
  if (devKind == 0) {
    evalMachineF(sys, devIdx, x, y, fOut, 0 as i32*, 0 as f64*);
  } else if (devKind == 1) {
    evalIbrF(sys, devIdx, x, y, fOut, 0 as i32*, 0 as f64*);
  } else if (devKind == 2) {
    evalDynLoadF(sys, devIdx, x, y, fOut, 0 as i32*, 0 as f64*);
  } else {
    evalFactsF(sys, devIdx, x, y, fOut, 0 as i32*, 0 as f64*);
  }
}

function stampDevDiffJacobian(
  sys: RmsDaeSystem,
  devKind: i32,
  devIdx: i32,
  halfDt: f64,
  fBase: f64*,
  fPert: f64*,
  dfdx: f64*,
  dfdth: f64*,
  dfdv: f64*,
  jRowPtr: isize*,
  jColIdx: isize*,
  jVals: f64*,
  jNnzIn: isize
): isize {
  let ns: i32 = sys.nStates;
  let nb: i32 = sys.nBuses;
  let jNnz: isize = jNnzIn;
  let off: i32 = 0;
  let nSt: i32 = 1;
  let b: i32 = 0;
  let online: i32 = 0;

  unsafe {
    if (devKind == 0) {
      off = sys.machStateOff[devIdx];
      nSt = sys.machNStates[devIdx];
      b = sys.machBus[devIdx];
      online = sys.machOnline[devIdx];
    } else if (devKind == 1) {
      off = sys.ibrStateOff[devIdx];
      nSt = 4;
      b = sys.ibrBus[devIdx];
      online = sys.ibrOnline[devIdx];
    } else if (devKind == 2) {
      off = sys.loadStateOff[devIdx];
      nSt = 1;
      b = sys.loadBus[devIdx];
      online = sys.loadOnline[devIdx];
    } else {
      off = sys.factsStateOff[devIdx];
      nSt = 1;
      b = sys.factsBus[devIdx];
      online = sys.factsOnline[devIdx];
    }

    if (online == 0) {
      for (let r: i32 = 0; r < nSt; r += 1) {
        jRowPtr[(off + r) as isize] = jNnz;
        jColIdx[jNnz] = (off + r) as isize;
        jVals[jNnz as i32] = 1.0;
        jNnz += 1;
      }
      return jNnz;
    }

    for (let r: i32 = 0; r < nSt; r += 1) fBase[r] = sys.fCur[off + r];

    for (let c: i32 = 0; c < nSt; c += 1) {
      let orig: f64 = sys.x[off + c];
      let eps: f64 = 1.0e-7 * (1.0 + abs(orig));
      sys.x[off + c] = orig + eps;
      evalDevLocalF(sys, devKind, devIdx, sys.x, sys.y, fPert);
      sys.x[off + c] = orig;
      for (let r: i32 = 0; r < nSt; r += 1) dfdx[r * 9 + c] = (fPert[r] - fBase[r]) / eps;
    }

    let origTh: f64 = sys.y[b];
    let epsTh: f64 = 1.0e-7 * (1.0 + abs(origTh));
    sys.y[b] = origTh + epsTh;
    evalDevLocalF(sys, devKind, devIdx, sys.x, sys.y, fPert);
    sys.y[b] = origTh;
    for (let r: i32 = 0; r < nSt; r += 1) dfdth[r] = (fPert[r] - fBase[r]) / epsTh;

    let origV: f64 = sys.y[nb + b];
    let epsV: f64 = 1.0e-7 * (1.0 + abs(origV));
    sys.y[nb + b] = origV + epsV;
    evalDevLocalF(sys, devKind, devIdx, sys.x, sys.y, fPert);
    sys.y[nb + b] = origV;
    for (let r: i32 = 0; r < nSt; r += 1) dfdv[r] = (fPert[r] - fBase[r]) / epsV;

    for (let r: i32 = 0; r < nSt; r += 1) {
      jRowPtr[(off + r) as isize] = jNnz;
      if (sys.clampFlags[off + r] != 0) {
        jColIdx[jNnz] = (off + r) as isize;
        jVals[jNnz as i32] = 1.0;
        jNnz += 1;
        continue;
      }
      for (let c: i32 = 0; c < nSt; c += 1) {
        let val: f64 = (1.0 if r == c else 0.0) - halfDt * dfdx[r * 9 + c];
        if (r == c || abs(val) > 1.0e-15) {
          jColIdx[jNnz] = (off + c) as isize;
          jVals[jNnz as i32] = val;
          jNnz += 1;
        }
      }
      let vTh: f64 = -halfDt * dfdth[r];
      if (abs(vTh) > 1.0e-15) {
        jColIdx[jNnz] = (ns + b) as isize;
        jVals[jNnz as i32] = vTh;
        jNnz += 1;
      }
      let vVm: f64 = -halfDt * dfdv[r];
      if (abs(vVm) > 1.0e-15) {
        jColIdx[jNnz] = (ns + nb + b) as isize;
        jVals[jNnz as i32] = vVm;
        jNnz += 1;
      }
    }
  }
  return jNnz;
}

function rmsDaeEvalTrapResNorm(
  sys: RmsDaeSystem,
  x: f64*,
  y: f64*,
  f: f64*,
  g: f64*,
  halfDt: f64,
  outRes: f64*,
  outRhs: f64*,
  outMaxRes: f64*,
  outL2Sq: f64*
): bool {
  let ns: i32 = sys.nStates;
  let na: i32 = sys.nAlg;
  let maxR: f64 = 0.0;
  let l2: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < ns; i += 1) {
      let rVal: f64 = (x[i] - sys.clampTargets[i]) if sys.clampFlags[i] != 0 else (x[i] - sys.xPrev[i] - halfDt * (sys.fPrev[i] + f[i]));
      if (!isFinite(rVal)) return false;
      if ((outRes as usize) != 0) outRes[i] = rVal;
      if ((outRhs as usize) != 0) outRhs[i] = -rVal;
      l2 += rVal * rVal;
      let ar: f64 = abs(rVal);
      if (ar > maxR) maxR = ar;
    }
    for (let i: i32 = 0; i < na; i += 1) {
      let gVal: f64 = g[i];
      if (!isFinite(gVal)) return false;
      if ((outRes as usize) != 0) outRes[ns + i] = gVal;
      if ((outRhs as usize) != 0) outRhs[ns + i] = -gVal;
      l2 += gVal * gVal;
      let ag: f64 = abs(gVal);
      if (ag > maxR) maxR = ag;
    }
    if (!isFinite(l2)) return false;
    outMaxRes[0] = maxR;
    outL2Sq[0] = l2;
  }
  return true;
}

@alloc(ManualScratch)
export function rmsDaeStepTrap(sys: RmsDaeSystem, dt: f64): bool {
  if (dt <= 0.0) return true;
  let ns: i32 = sys.nStates;
  let nb: i32 = sys.nBuses;
  let na: i32 = sys.nAlg;
  let dim: i32 = ns + na;
  if (dim <= 0) return true;

  let halfDt: f64 = 0.5 * dt;
  let tol: f64 = 1.0e-9;
  let maxIter: i32 = 20;
  let converged: bool = false;

  let savedPos: usize = scratchMark();
  unsafe {
    for (let i: i32 = 0; i < ns; i += 1) sys.xPrev[i] = sys.x[i];

    let nsU: usize = (ns if ns > 0 else 1) as usize;
    let naU: usize = (na if na > 0 else 1) as usize;
    let dimU: usize = dim as usize;
    let yPrev = scratchAlloc(naU * 8usize) as f64*;
    for (let i: i32 = 0; i < na; i += 1) yPrev[i] = sys.y[i];
    rmsDaeEvalF(sys, sys.xPrev, yPrev, sys.fPrev);

    let xTrial = scratchAlloc(nsU * 8usize) as f64*;
    let yTrial = scratchAlloc(naU * 8usize) as f64*;
    let fTrial = scratchAlloc(nsU * 8usize) as f64*;
    let gTrial = scratchAlloc(naU * 8usize) as f64*;
    let maxResBox = scratchAlloc(8usize) as f64*;
    let l2Box = scratchAlloc(8usize) as f64*;
    let trialMaxBox = scratchAlloc(8usize) as f64*;
    let trialL2Box = scratchAlloc(8usize) as f64*;

    let maxJnz: usize = (ns * 11 + 2 * (sys.nMachines * 3 + sys.nIbrs * 4 + sys.nDynLoads + sys.nFacts + 2 * (sys.pf.yNnz + nb)) + 64) as usize;
    let jRowPtr = scratchAlloc((dimU + 1usize) * sizeof(isize)) as isize*;
    let jColIdx = scratchAlloc(maxJnz * sizeof(isize)) as isize*;
    let jVals = scratchAlloc(maxJnz * 8usize) as f64*;

    let fBase = scratchAlloc(9usize * 8usize) as f64*;
    let fPert = scratchAlloc(9usize * 8usize) as f64*;
    let dfdx = scratchAlloc(81usize * 8usize) as f64*;
    let dfdth = scratchAlloc(9usize * 8usize) as f64*;
    let dfdv = scratchAlloc(9usize * 8usize) as f64*;

    for (let iter: i32 = 0; iter < maxIter; iter += 1) {
      rmsDaeEvalFWithClamps(sys, sys.x, sys.y, sys.fCur);
      rmsDaeEvalG(sys, sys.x, sys.y, sys.gCur);

      if (!rmsDaeEvalTrapResNorm(sys, sys.x, sys.y, sys.fCur, sys.gCur, halfDt, sys.resVec, sys.rhsVec, maxResBox, l2Box)) {
        break;
      }
      let maxRes: f64 = maxResBox[0];
      let resL2Sq: f64 = l2Box[0];
      if (maxRes > 1.0e15) break;
      if (maxRes < tol) {
        converged = true;
        break;
      }

      let jNnz: isize = 0;
      for (let m: i32 = 0; m < sys.nMachines; m += 1) {
        jNnz = stampDevDiffJacobian(sys, 0, m, halfDt, fBase, fPert, dfdx, dfdth, dfdv, jRowPtr, jColIdx, jVals, jNnz);
      }
      for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
        jNnz = stampDevDiffJacobian(sys, 1, k, halfDt, fBase, fPert, dfdx, dfdth, dfdv, jRowPtr, jColIdx, jVals, jNnz);
      }
      for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
        jNnz = stampDevDiffJacobian(sys, 2, d, halfDt, fBase, fPert, dfdx, dfdth, dfdv, jRowPtr, jColIdx, jVals, jNnz);
      }
      for (let f: i32 = 0; f < sys.nFacts; f += 1) {
        jNnz = stampDevDiffJacobian(sys, 3, f, halfDt, fBase, fPert, dfdx, dfdth, dfdv, jRowPtr, jColIdx, jVals, jNnz);
      }

      for (let i: i32 = 0; i < nb; i += 1) {
        jRowPtr[(ns + i) as isize] = jNnz;
        jNnz = emitAlgJacobianRow(sys, i, 0, sys.x, sys.y, jColIdx, jVals, jNnz, false);
      }
      for (let i: i32 = 0; i < nb; i += 1) {
        jRowPtr[(ns + nb + i) as isize] = jNnz;
        jNnz = emitAlgJacobianRow(sys, i, 1, sys.x, sys.y, jColIdx, jVals, jNnz, false);
      }
      jRowPtr[dim as isize] = jNnz;

      let jMat = CsrMatrix.fromRaw(dim as isize, dim as isize, jNnz, jRowPtr, jColIdx, jVals);
      if (!sparseLuSolveCsr(jMat, sys.rhsVec, sys.dzVec)) break;

      let dzBad: bool = false;
      for (let i: i32 = 0; i < dim; i += 1) {
        if (!isFinite(sys.dzVec[i])) {
          dzBad = true;
          break;
        }
      }
      if (dzBad) break;

      let alphaBase: f64 = 1.0;
      for (let i: i32 = 0; i < nb; i += 1) {
        let dTh: f64 = abs(sys.dzVec[ns + i]);
        if (dTh * alphaBase > 0.5) alphaBase = 0.5 / dTh;
      }

      let lsScale: f64 = 1.0;
      let accepted: bool = false;
      let bestAlpha: f64 = alphaBase * 0.125;
      let bestL2Sq: f64 = 1.0e300;
      for (let ls: i32 = 0; ls < 4; ls += 1) {
        let alpha: f64 = alphaBase * lsScale;
        for (let i: i32 = 0; i < ns; i += 1) xTrial[i] = sys.x[i] + alpha * sys.dzVec[i];
        rmsDaeClampNonWindupStates(sys, xTrial);

        for (let i: i32 = 0; i < nb; i += 1) {
          yTrial[i] = sys.y[i] + alpha * sys.dzVec[ns + i];
          yTrial[nb + i] = pbClamp(sys.y[nb + i] + alpha * sys.dzVec[ns + nb + i], 1.0e-4, 2.5);
        }

        rmsDaeEvalF(sys, xTrial, yTrial, fTrial);
        rmsDaeEvalG(sys, xTrial, yTrial, gTrial);

        if (rmsDaeEvalTrapResNorm(sys, xTrial, yTrial, fTrial, gTrial, halfDt, 0 as f64*, 0 as f64*, trialMaxBox, trialL2Box)) {
          let trialMaxRes: f64 = trialMaxBox[0];
          let trialL2Sq: f64 = trialL2Box[0];
          if (trialL2Sq < bestL2Sq) {
            bestL2Sq = trialL2Sq;
            bestAlpha = alpha;
          }
          if (trialL2Sq < resL2Sq || trialMaxRes < maxRes || trialMaxRes < tol) {
            for (let i: i32 = 0; i < ns; i += 1) sys.x[i] = xTrial[i];
            for (let i: i32 = 0; i < na; i += 1) sys.y[i] = yTrial[i];
            accepted = true;
            break;
          }
        }
        lsScale *= 0.5;
      }

      if (!accepted) {
        if (bestL2Sq < 1.0e299) {
          for (let i: i32 = 0; i < ns; i += 1) sys.x[i] += bestAlpha * sys.dzVec[i];
          rmsDaeClampNonWindupStates(sys, sys.x);
          for (let i: i32 = 0; i < nb; i += 1) {
            sys.y[i] += bestAlpha * sys.dzVec[ns + i];
            sys.y[nb + i] = pbClamp(sys.y[nb + i] + bestAlpha * sys.dzVec[ns + nb + i], 1.0e-4, 2.5);
          }
        } else {
          break;
        }
      }
    }

    if (!converged) {
      for (let i: i32 = 0; i < ns; i += 1) sys.x[i] = sys.xPrev[i];
      for (let i: i32 = 0; i < na; i += 1) sys.y[i] = yPrev[i];
    }
  }
  scratchReset(savedPos);
  return converged;
}

@alloc(ManualScratch)
function rmsDaeApplyEventSpec(
  sys: RmsDaeSystem,
  evKind: i32,
  tgt: i32,
  rFaultPu: f64,
  xFaultPu: f64,
  deltaP: f64,
  deltaQ: f64
): bool {
  let pf: PowerFlowSolver = sys.pf;
  let nb: i32 = sys.nBuses;
  unsafe {
    if (evKind == 1) {
      if (tgt < 0 || tgt >= nb) return false;
      let r: f64 = rFaultPu;
      let x: f64 = xFaultPu;
      let denom: f64 = r * r + x * x;
      if (denom < 1.0e-8) {
        r = 1.0e-4;
        x = 1.0e-4;
        denom = 2.0e-8;
      }
      let gf: f64 = r / denom;
      let bf: f64 = -x / denom;
      sys.busFaultG[tgt] += gf;
      sys.busFaultB[tgt] += bf;
      pf.gShuntPu[tgt] += gf;
      pf.bShuntPu[tgt] += bf;
      pfBuildYbusKernel(pf);
    } else if (evKind == 2) {
      if (tgt < 0 || tgt >= nb) return false;
      pf.gShuntPu[tgt] -= sys.busFaultG[tgt];
      pf.bShuntPu[tgt] -= sys.busFaultB[tgt];
      sys.busFaultG[tgt] = 0.0;
      sys.busFaultB[tgt] = 0.0;
      pfBuildYbusKernel(pf);
    } else if (evKind == 3) {
      if (tgt < 0 || tgt >= pf.nBranches) return false;
      pf.status[tgt] = 0;
      pfBuildYbusKernel(pf);
    } else if (evKind == 4) {
      if (tgt < 0 || tgt >= sys.nMachines) return false;
      sys.machOnline[tgt] = 0;
    } else if (evKind == 5) {
      if (tgt < 0 || tgt >= nb) return false;
      let vCur: f64 = sys.y[nb + tgt];
      let vCur2: f64 = max(0.04, vCur * vCur);
      sys.busLoadG[tgt] += deltaP / vCur2;
      sys.busLoadB[tgt] -= deltaQ / vCur2;
    } else if (evKind == 6) {
      if (tgt < 0 || tgt >= sys.nIbrs) return false;
      sys.ibrOnline[tgt] = 0;
    } else if (evKind == 7) {
      if (tgt < 0 || tgt >= sys.nDynLoads) return false;
      sys.loadOnline[tgt] = 0;
    } else if (evKind == 8) {
      if (tgt < 0 || tgt >= sys.nFacts) return false;
      sys.factsOnline[tgt] = 0;
    } else {
      return false;
    }
  }

  let dim: i32 = 2 * nb;
  let ok: bool = false;
  let savedPos: usize = scratchMark();
  unsafe {
    let hasCsr: bool = pf.yNnz > 0 && ((pf.yRowPtr[nb as isize] as i32) == pf.yNnz);
    let maxNnz: usize = (4 * (pf.yNnz + nb) + 16) as usize;
    let dU: usize = dim as usize;
    let nbU: usize = nb as usize;
    let rowPtr = scratchAlloc((dU + 1usize) * sizeof(isize)) as isize*;
    let colIdx = scratchAlloc(maxNnz * sizeof(isize)) as isize*;
    let vals = scratchAlloc(maxNnz * 8usize) as f64*;
    let rhs = scratchAlloc(dU * 8usize) as f64*;
    let sol = scratchAlloc(dU * 8usize) as f64*;
    let yrrArr = scratchAlloc(nbU * 8usize) as f64*;
    let yriArr = scratchAlloc(nbU * 8usize) as f64*;
    let yirArr = scratchAlloc(nbU * 8usize) as f64*;
    let yiiArr = scratchAlloc(nbU * 8usize) as f64*;

    for (let i: i32 = 0; i < nb; i += 1) {
      let iNortR: f64 = 0.0;
      let iNortI: f64 = 0.0;
      let yrr: f64 = sys.busLoadG[i];
      let yri: f64 = -sys.busLoadB[i];
      let yir: f64 = sys.busLoadB[i];
      let yii: f64 = sys.busLoadG[i];

      let mStart: i32 = sys.busMachStart[i];
      let mEnd: i32 = sys.busMachStart[i + 1];
      for (let mp: i32 = mStart; mp < mEnd; mp += 1) {
        let m: i32 = sys.busMachList[mp];
        if (sys.machOnline[m] == 0) continue;
        let off: i32 = sys.machStateOff[m];
        let delta: f64 = sys.x[off + 0];
        let eqp: f64 = sys.x[off + 2];
        let edp: f64 = sys.x[off + 3];

        let ra: f64 = sys.machRa[m];
        let xdp: f64 = sys.machXdp[m];
        let xqp: f64 = sys.machXqp[m];
        let det: f64 = ra * ra + xdp * xqp;
        let invDet: f64 = (1.0 / det) if det > 1.0e-12 else 1.0;

        let sD: f64 = sin(delta);
        let cD: f64 = cos(delta);
        let id0: f64 = (ra * edp + xqp * eqp) * invDet;
        let iq0: f64 = (-xdp * edp + ra * eqp) * invDet;
        let sRatio: f64 = sys.machMbase[m] / pf.sbase;
        iNortR += sRatio * (id0 * sD + iq0 * cD);
        iNortI += sRatio * (-id0 * cD + iq0 * sD);

        let aDq: f64 = ra * invDet;
        let bDq: f64 = xqp * invDet;
        let cDq: f64 = -xdp * invDet;
        let dDq: f64 = ra * invDet;
        let t00: f64 = aDq * sD + bDq * cD;
        let t01: f64 = -aDq * cD + bDq * sD;
        let t10: f64 = cDq * sD + dDq * cD;
        let t11: f64 = -cDq * cD + dDq * sD;
        yrr += sRatio * (sD * t00 + cD * t10);
        yri += sRatio * (sD * t01 + cD * t11);
        yir += sRatio * (-cD * t00 + sD * t10);
        yii += sRatio * (-cD * t01 + sD * t11);
      }

      let iStart: i32 = sys.busIbrStart[i];
      let iEnd: i32 = sys.busIbrStart[i + 1];
      for (let kp: i32 = iStart; kp < iEnd; kp += 1) {
        let k: i32 = sys.busIbrList[kp];
        if (sys.ibrOnline[k] == 0) continue;
        evalIbrGInto(sys, k, sys.x, sys.y, sys.cTmp);
        iNortR += sys.cTmp[0];
        iNortI += sys.cTmp[1];
      }

      let dlStart: i32 = sys.busDynLoadStart[i];
      let dlEnd: i32 = sys.busDynLoadStart[i + 1];
      for (let dp: i32 = dlStart; dp < dlEnd; dp += 1) {
        let d: i32 = sys.busDynLoadList[dp];
        if (sys.loadOnline[d] == 0) continue;
        evalDynLoadAdmittanceInto(sys, d, sys.x, sys.y[nb + i], sys.admTmp);
        yrr += sys.admTmp[0];
        yri += -sys.admTmp[1];
        yir += sys.admTmp[1];
        yii += sys.admTmp[0];
      }

      let fStart: i32 = sys.busFactsStart[i];
      let fEnd: i32 = sys.busFactsStart[i + 1];
      for (let fp: i32 = fStart; fp < fEnd; fp += 1) {
        let f: i32 = sys.busFactsList[fp];
        if (sys.factsOnline[f] == 0) continue;
        let fk: i32 = sys.factsKind[f];
        if (fk == (DyrModelKind.CSVGN1 as i32) || fk == (DyrModelKind.SVSMO1 as i32)) {
          let bSvc: f64 = sys.x[sys.factsStateOff[f]];
          yri += -bSvc;
          yir += bSvc;
        } else {
          evalFactsGInto(sys, f, sys.x, sys.y, sys.cTmp);
          iNortR += sys.cTmp[0];
          iNortI += sys.cTmp[1];
        }
      }

      rhs[i] = iNortR;
      rhs[nb + i] = iNortI;
      yrrArr[i] = yrr;
      yriArr[i] = yri;
      yirArr[i] = yir;
      yiiArr[i] = yii;
    }

    let nnz: isize = 0;
    for (let i: i32 = 0; i < nb; i += 1) {
      rowPtr[i as isize] = nnz;
      if (hasCsr) {
        let rs: isize = pf.yRowPtr[i as isize];
        let re: isize = pf.yRowPtr[(i + 1) as isize];
        let diagDone: bool = false;
        for (let idx: isize = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx] as i32;
          if (!diagDone && k > i) {
            colIdx[nnz] = i as isize; vals[nnz as i32] = yrrArr[i]; nnz += 1;
            diagDone = true;
          }
          let g: f64 = pf.yG[idx as i32];
          if (k == i) { g += yrrArr[i]; diagDone = true; }
          colIdx[nnz] = k as isize; vals[nnz as i32] = g; nnz += 1;
        }
        if (!diagDone) { colIdx[nnz] = i as isize; vals[nnz as i32] = yrrArr[i]; nnz += 1; }

        diagDone = false;
        for (let idx: isize = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx] as i32;
          if (!diagDone && k > i) {
            colIdx[nnz] = (nb + i) as isize; vals[nnz as i32] = yriArr[i]; nnz += 1;
            diagDone = true;
          }
          let bVal: f64 = -pf.yB[idx as i32];
          if (k == i) { bVal += yriArr[i]; diagDone = true; }
          colIdx[nnz] = (nb + k) as isize; vals[nnz as i32] = bVal; nnz += 1;
        }
        if (!diagDone) { colIdx[nnz] = (nb + i) as isize; vals[nnz as i32] = yriArr[i]; nnz += 1; }
      } else {
        for (let k: i32 = 0; k < nb; k += 1) {
          let g: f64 = pf.gBus[i * nb + k] + (yrrArr[i] if k == i else 0.0);
          if (k == i || abs(g) > 1.0e-14) {
            colIdx[nnz] = k as isize; vals[nnz as i32] = g; nnz += 1;
          }
        }
        for (let k: i32 = 0; k < nb; k += 1) {
          let bVal: f64 = -pf.bBus[i * nb + k] + (yriArr[i] if k == i else 0.0);
          if (k == i || abs(bVal) > 1.0e-14) {
            colIdx[nnz] = (nb + k) as isize; vals[nnz as i32] = bVal; nnz += 1;
          }
        }
      }
    }

    for (let i: i32 = 0; i < nb; i += 1) {
      rowPtr[(nb + i) as isize] = nnz;
      if (hasCsr) {
        let rs: isize = pf.yRowPtr[i as isize];
        let re: isize = pf.yRowPtr[(i + 1) as isize];
        let diagDone: bool = false;
        for (let idx: isize = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx] as i32;
          if (!diagDone && k > i) {
            colIdx[nnz] = i as isize; vals[nnz as i32] = yirArr[i]; nnz += 1;
            diagDone = true;
          }
          let bVal: f64 = pf.yB[idx as i32];
          if (k == i) { bVal += yirArr[i]; diagDone = true; }
          colIdx[nnz] = k as isize; vals[nnz as i32] = bVal; nnz += 1;
        }
        if (!diagDone) { colIdx[nnz] = i as isize; vals[nnz as i32] = yirArr[i]; nnz += 1; }

        diagDone = false;
        for (let idx: isize = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx] as i32;
          if (!diagDone && k > i) {
            colIdx[nnz] = (nb + i) as isize; vals[nnz as i32] = yiiArr[i]; nnz += 1;
            diagDone = true;
          }
          let g: f64 = pf.yG[idx as i32];
          if (k == i) { g += yiiArr[i]; diagDone = true; }
          colIdx[nnz] = (nb + k) as isize; vals[nnz as i32] = g; nnz += 1;
        }
        if (!diagDone) { colIdx[nnz] = (nb + i) as isize; vals[nnz as i32] = yiiArr[i]; nnz += 1; }
      } else {
        for (let k: i32 = 0; k < nb; k += 1) {
          let bVal: f64 = pf.bBus[i * nb + k] + (yirArr[i] if k == i else 0.0);
          if (k == i || abs(bVal) > 1.0e-14) {
            colIdx[nnz] = k as isize; vals[nnz as i32] = bVal; nnz += 1;
          }
        }
        for (let k: i32 = 0; k < nb; k += 1) {
          let g: f64 = pf.gBus[i * nb + k] + (yiiArr[i] if k == i else 0.0);
          if (k == i || abs(g) > 1.0e-14) {
            colIdx[nnz] = (nb + k) as isize; vals[nnz as i32] = g; nnz += 1;
          }
        }
      }
    }
    rowPtr[dim as isize] = nnz;

    let aMat = CsrMatrix.fromRaw(dim as isize, dim as isize, nnz, rowPtr, colIdx, vals);
    ok = sparseLuSolveCsr(aMat, rhs, sol);
    if (ok) {
      for (let i: i32 = 0; i < nb; i += 1) {
        let vr: f64 = sol[i];
        let vi: f64 = sol[nb + i];
        let vm: f64 = sqrt(vr * vr + vi * vi);
        if (vm < 1.0e-4) vm = 1.0e-4;
        sys.y[i] = atan2(vi, vr);
        sys.y[nb + i] = vm;
      }
      if (sys.nIbrs > 0 || sys.nDynLoads > 0 || sys.nFacts > 0) {
        let yBase = scratchAlloc(dU * 8usize) as f64*;
        let yCand = scratchAlloc(dU * 8usize) as f64*;
        let gCand = scratchAlloc(dU * 8usize) as f64*;
        for (let it: i32 = 0; it < 25; it += 1) {
          rmsDaeEvalG(sys, sys.x, sys.y, sys.gCur);
          let maxG: f64 = 0.0;
          let gL2Sq: f64 = 0.0;
          let gBad: bool = false;
          for (let i: i32 = 0; i < dim; i += 1) {
            let gv: f64 = sys.gCur[i];
            if (!isFinite(gv)) {
              gBad = true;
              break;
            }
            rhs[i] = -gv;
            gL2Sq += gv * gv;
            let ag: f64 = abs(gv);
            if (ag > maxG) maxG = ag;
          }
          if (gBad || maxG < 1.0e-11) break;
          let gNnz: isize = 0;
          for (let i: i32 = 0; i < nb; i += 1) {
            rowPtr[i as isize] = gNnz;
            gNnz = emitAlgJacobianRow(sys, i, 0, sys.x, sys.y, colIdx, vals, gNnz, true);
          }
          for (let i: i32 = 0; i < nb; i += 1) {
            rowPtr[(nb + i) as isize] = gNnz;
            gNnz = emitAlgJacobianRow(sys, i, 1, sys.x, sys.y, colIdx, vals, gNnz, true);
          }
          rowPtr[dim as isize] = gNnz;
          let gMat = CsrMatrix.fromRaw(dim as isize, dim as isize, gNnz, rowPtr, colIdx, vals);
          if (!sparseLuSolveCsr(gMat, rhs, sol)) break;
          for (let i: i32 = 0; i < dim; i += 1) yBase[i] = sys.y[i];
          let alpha: f64 = 1.0;
          let accepted: bool = false;
          let bestAlpha: f64 = 0.125;
          let bestL2Sq: f64 = 1.0e300;
          for (let ls: i32 = 0; ls < 4; ls += 1) {
            for (let i: i32 = 0; i < nb; i += 1) {
              yCand[i] = yBase[i] + alpha * sol[i];
              yCand[nb + i] = pbClamp(yBase[nb + i] + alpha * sol[nb + i], 1.0e-4, 2.5);
            }
            rmsDaeEvalG(sys, sys.x, yCand, gCand);
            let candL2Sq: f64 = 0.0;
            let candMaxG: f64 = 0.0;
            let candBad: bool = false;
            for (let i: i32 = 0; i < dim; i += 1) {
              let gv: f64 = gCand[i];
              if (!isFinite(gv)) {
                candBad = true;
                break;
              }
              candL2Sq += gv * gv;
              let ag: f64 = abs(gv);
              if (ag > candMaxG) candMaxG = ag;
            }
            if (!candBad && isFinite(candL2Sq)) {
              if (candL2Sq < bestL2Sq) {
                bestL2Sq = candL2Sq;
                bestAlpha = alpha;
              }
              if (candL2Sq < gL2Sq || candMaxG < maxG || candMaxG < 1.0e-11) {
                for (let i: i32 = 0; i < dim; i += 1) sys.y[i] = yCand[i];
                accepted = true;
                break;
              }
            }
            alpha *= 0.5;
          }
          if (!accepted) {
            if (bestL2Sq < 1.0e299) {
              for (let i: i32 = 0; i < nb; i += 1) {
                sys.y[i] = yBase[i] + bestAlpha * sol[i];
                sys.y[nb + i] = pbClamp(yBase[nb + i] + bestAlpha * sol[nb + i], 1.0e-4, 2.5);
              }
            } else {
              break;
            }
          }
        }
      }
    }
  }
  scratchReset(savedPos);
  return ok;
}

export function rmsDaeApplyEvent(sys: RmsDaeSystem, evIdx: i32): bool {
  if (evIdx < 0 || evIdx >= sys.nEvents) return false;
  unsafe {
    if (!rmsDaeApplyEventSpec(
      sys,
      sys.evKind[evIdx],
      sys.evTargetIdx[evIdx],
      sys.evRFaultPu[evIdx],
      sys.evXFaultPu[evIdx],
      sys.evDeltaP[evIdx],
      sys.evDeltaQ[evIdx]
    )) {
      return false;
    }
    sys.evApplied[evIdx] = 1;
  }
  return true;
}

function syncRelayAngles(sys: RmsDaeSystem): void {
  let nb: i32 = sys.nBuses;
  unsafe {
    for (let r: i32 = 0; r < sys.nRelays; r += 1) {
      let rb: i32 = sys.relayBus[r];
      if (rb >= 0 && rb < nb) sys.relayPrevAngle[r] = sys.y[rb];
    }
  }
}

function evalRelayBusOmega(sys: RmsDaeSystem, r: i32, h: f64): f64 {
  unsafe {
    let b: i32 = sys.relayBus[r];
    let mStart: i32 = sys.busMachStart[b];
    let mEnd: i32 = sys.busMachStart[b + 1];
    for (let mp: i32 = mStart; mp < mEnd; mp += 1) {
      let m: i32 = sys.busMachList[mp];
      if (sys.machOnline[m] != 0) return sys.x[sys.machStateOff[m] + 1];
    }
    let iStart: i32 = sys.busIbrStart[b];
    let iEnd: i32 = sys.busIbrStart[b + 1];
    for (let kp: i32 = iStart; kp < iEnd; kp += 1) {
      let k: i32 = sys.busIbrList[kp];
      if (sys.ibrOnline[k] != 0 && sys.ibrKind[k] == (DyrModelKind.REGFM_A1 as i32)) {
        return sys.x[sys.ibrStateOff[k] + 1];
      }
    }
    let dTh: f64 = sys.y[b] - sys.relayPrevAngle[r];
    if (dTh > PI) dTh -= TAU;
    if (dTh < -PI) dTh += TAU;
    return 1.0 + (dTh / max(1.0e-6, h)) / sys.omegaBase;
  }
}

export function rmsDaeSetProbeBus(sys: RmsDaeSystem, busIdx: i32): void {
  if ((sys as usize) != 0) sys.probeBusIdx = busIdx;
}

export function rmsDaeRun(
  sys: RmsDaeSystem,
  tEnd: f64,
  dt: f64,
  outT: f64*,
  outDelta0: f64*,
  outVm0: f64*,
  maxPts: i32
): i32 {
  if (dt <= 0.0 || tEnd < sys.tNow) return -1;
  let ptCount: i32 = 0;

  unsafe {
    for (let i: i32 = 0; i < sys.nEvents; i += 1) {
      if (sys.evApplied[i] == 0 && sys.evTimeSec[i] <= sys.tNow + 1.0e-12) {
        if (!rmsDaeApplyEvent(sys, i)) return -1;
      }
    }
    syncRelayAngles(sys);

    let pBus: i32 = sys.probeBusIdx if (sys.probeBusIdx >= 0 && sys.probeBusIdx < sys.nBuses) else 0;
    if (maxPts > 0) {
      if ((outT as usize) != 0) outT[0] = sys.tNow;
      if ((outDelta0 as usize) != 0) outDelta0[0] = sys.x[0] if sys.nMachines > 0 else 0.0;
      if ((outVm0 as usize) != 0) outVm0[0] = sys.y[sys.nBuses + pBus] if sys.nBuses > 0 else 1.0;
      ptCount = 1;
    }

    let nb: i32 = sys.nBuses;
    let hCur: f64 = dt;
    let consecOk: i32 = 0;
    let hMin: f64 = dt / 64.0;
    let nextSampleT: f64 = sys.tNow + dt;

    while (sys.tNow < tEnd - 1.0e-12) {
      let tNextTarget: f64 = tEnd;
      for (let i: i32 = 0; i < sys.nEvents; i += 1) {
        if (sys.evApplied[i] == 0 && sys.evTimeSec[i] > sys.tNow + 1.0e-12 && sys.evTimeSec[i] < tNextTarget) {
          tNextTarget = sys.evTimeSec[i];
        }
      }
      let remToTarget: f64 = tNextTarget - sys.tNow;
      if (remToTarget <= 1.0e-12) break;
      let h: f64 = remToTarget if remToTarget < hCur else hCur;

      if (!rmsDaeStepTrap(sys, h)) {
        hCur = h * 0.5;
        if (hCur < hMin - 1.0e-15) return -1;
        consecOk = 0;
        continue;
      }
      sys.tNow += h;
      if (abs(sys.tNow - tNextTarget) <= 1.0e-14) sys.tNow = tNextTarget;
      consecOk += 1;
      if (consecOk >= 2 && hCur < dt) hCur = min(dt, hCur * 1.5);

      let hadEvent: bool = false;
      for (let i: i32 = 0; i < sys.nEvents; i += 1) {
        if (sys.evApplied[i] == 0 && sys.evTimeSec[i] <= sys.tNow + 1.0e-12) {
          if (!rmsDaeApplyEvent(sys, i)) return -1;
          hadEvent = true;
        }
      }

      for (let r: i32 = 0; r < sys.nRelays; r += 1) {
        if (sys.relayTripped[r] != 0) continue;
        let rb: i32 = sys.relayBus[r];
        let rk: i32 = sys.relayKind[r];
        let vLo: f64 = sys.relayVlow[r];
        let vHi: f64 = sys.relayVhigh[r];
        let violated: bool = false;

        if (rk == (DyrModelKind.FRQTPAT as i32)) {
          let omega: f64 = evalRelayBusOmega(sys, r, h);
          if (vLo < 10.0) {
            violated = omega < vLo || (vHi > 0.0 && omega > vHi);
          } else {
            let freqHz: f64 = (sys.omegaBase / TAU) * omega;
            violated = freqHz < vLo || (vHi > 0.0 && freqHz > vHi);
          }
        } else if (rk == (DyrModelKind.VTGTPAT as i32)) {
          let vb: f64 = sys.y[nb + rb];
          violated = vb < vLo || (vHi > 0.0 && vb > vHi);
        } else {
          let vb: f64 = sys.y[nb + rb];
          violated = vb < vLo;
        }

        sys.relayPrevAngle[r] = sys.y[rb];
        if (violated) {
          sys.relayTimer[r] += h;
          if (sys.relayTimer[r] + 1.0e-12 >= sys.relayTpickup[r]) {
            sys.relayTripped[r] = 1;
            let evIdx: i32 = rmsDaeAddEvent(
              sys, sys.relayTargetKind[r], sys.tNow, sys.relayTargetIdx[r], 0.0, 0.0, 0.0, 0.0
            );
            if (evIdx >= 0) {
              if (!rmsDaeApplyEvent(sys, evIdx)) return -1;
            } else {
              if (!rmsDaeApplyEventSpec(sys, sys.relayTargetKind[r], sys.relayTargetIdx[r], 0.0, 0.0, 0.0, 0.0)) {
                return -1;
              }
            }
            hadEvent = true;
          }
        } else {
          sys.relayTimer[r] = max(0.0, sys.relayTimer[r] - 5.0 * h);
        }
      }
      if (hadEvent) syncRelayAngles(sys);

      let isEnd: bool = sys.tNow >= tEnd - 1.0e-12;
      let remDtSteps: i32 = ((max(0.0, tEnd - sys.tNow) / dt) + 0.999999) as i32;
      let atSampleT: bool = sys.tNow + 1.0e-12 >= nextSampleT;
      if (atSampleT) {
        while (nextSampleT <= sys.tNow + 1.0e-12) nextSampleT += dt;
      }
      let alignedEvt: bool = hadEvent || abs(sys.tNow - tNextTarget) <= 1.0e-12;
      let shouldRecord: bool = alignedEvt || isEnd || atSampleT || (ptCount + remDtSteps < maxPts);
      if (shouldRecord) {
        if (ptCount < maxPts - 1 || (isEnd && ptCount < maxPts)) {
          if ((outT as usize) != 0) outT[ptCount] = sys.tNow;
          if ((outDelta0 as usize) != 0) outDelta0[ptCount] = sys.x[0] if sys.nMachines > 0 else 0.0;
          if ((outVm0 as usize) != 0) outVm0[ptCount] = sys.y[sys.nBuses + pBus] if sys.nBuses > 0 else 1.0;
          ptCount += 1;
        } else if (isEnd && maxPts > 0) {
          let lastIdx: i32 = maxPts - 1;
          if ((outT as usize) != 0) outT[lastIdx] = sys.tNow;
          if ((outDelta0 as usize) != 0) outDelta0[lastIdx] = sys.x[0] if sys.nMachines > 0 else 0.0;
          if ((outVm0 as usize) != 0) outVm0[lastIdx] = sys.y[sys.nBuses + pBus] if sys.nBuses > 0 else 1.0;
        }
      }
    }
  }
  return ptCount;
}

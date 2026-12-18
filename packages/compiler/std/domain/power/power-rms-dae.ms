// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Simultaneous Implicit Trapezoidal RMS DAE Solver & Event Engine.
// Supports GENROU-style 4th-order synchronous machines, IEEE non-windup AVR,
// TGOV1 governor, PSS2A stabilizer, constant-Z loads, and discrete fault/switching events.

import { ScratchPool, ScratchScope } from "../../alloc/scratch-pool";
import { csrSolveLuF64 } from "../../linalg/sparse_lu";
import {
  atan2F64,
  cosF64,
  fabs,
  fmax,
  fmin,
  isFiniteF64,
  MATH_TWO_PI,
  powF64,
  sinF64,
  sqrtF64,
} from "../../math/elementary";
import { CsrMatrix } from "../../math/sparse-matrix";
import {
  PbOut,
  pbClamp,
  pbDeadband,
  pbLeadLag,
  pbLeadLagInto,
  pbNonWindupIntegrator,
  pbNonWindupLag,
  pbNonWindupLagInto,
  pbQuadraticSat,
  pbWashout,
  pbWashoutInto,
} from "./power-blocks";
import { DyrModelKind } from "./models/registry";
import { pfBuildYbusKernel, PowerFlowSolver } from "./power-systems";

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
  _pad: i32;
  timeSec: f64;
  rFaultPu: f64;
  xFaultPu: f64;
  deltaP: f64;
  deltaQ: f64;
}

export struct RmsDaeSystem {
  x: ptr<f64>;
  y: ptr<f64>;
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
  pf: ptr<PowerFlowSolver>;
  events: ptr<RmsDaeEvent>;

  // Bus SoA (nBuses)
  busLoadP0: ptr<f64>;
  busLoadQ0: ptr<f64>;
  busLoadExplicit: ptr<i32>;
  busLoadG: ptr<f64>;
  busLoadB: ptr<f64>;
  busFaultG: ptr<f64>;
  busFaultB: ptr<f64>;
  busMachStart: ptr<i32>;
  busMachList: ptr<i32>;
  busIrGen: ptr<f64>;
  busIiGen: ptr<f64>;

  // Machine SoA (maxMachines)
  machBus: ptr<i32>;
  machOnline: ptr<i32>;
  machStateOff: ptr<i32>;
  machNStates: ptr<i32>;
  machMbase: ptr<f64>;
  machH: ptr<f64>;
  machD: ptr<f64>;
  machRa: ptr<f64>;
  machXd: ptr<f64>;
  machXq: ptr<f64>;
  machXdp: ptr<f64>;
  machXqp: ptr<f64>;
  machTd0p: ptr<f64>;
  machTq0p: ptr<f64>;
  machXl: ptr<f64>;
  machS10: ptr<f64>;
  machS12: ptr<f64>;
  machEfd0: ptr<f64>;
  machPm0: ptr<f64>;

  // Exciter (AVR - non-windup lag)
  machHasAvr: ptr<i32>;
  machKa: ptr<f64>;
  machTa: ptr<f64>;
  machVrMin: ptr<f64>;
  machVrMax: ptr<f64>;
  machVref: ptr<f64>;

  // Governor (TGOV1 - non-windup valve + lead-lag turbine)
  machHasGov: ptr<i32>;
  machR: ptr<f64>;
  machT1: ptr<f64>;
  machT2: ptr<f64>;
  machT3: ptr<f64>;
  machVMin: ptr<f64>;
  machVMax: ptr<f64>;
  machPref: ptr<f64>;

  // Stabilizer (PSS2A - washout + lead-lag)
  machHasPss: ptr<i32>;
  machKs1: ptr<f64>;
  machTw1: ptr<f64>;
  machT1Pss: ptr<f64>;
  machT2Pss: ptr<f64>;
  machVsMin: ptr<f64>;
  machVsMax: ptr<f64>;

  // Solver scratch buffers (sized for maxStates + 2*nBuses)
  xPrev: ptr<f64>;
  fPrev: ptr<f64>;
  fCur: ptr<f64>;
  gCur: ptr<f64>;
  resVec: ptr<f64>;
  rhsVec: ptr<f64>;
  dzVec: ptr<f64>;
  clampFlags: ptr<i32>;
  clampTargets: ptr<f64>;
  pbTmp: ptr<PbOut>;
  cTmp: ptr<f64>;
  admTmp: ptr<f64>;

  // Extended device counts & capacities (IBRs, Dynamic Loads, FACTS/HVDC, Relays)
  nIbrs: i32;
  maxIbrs: i32;
  nDynLoads: i32;
  maxDynLoads: i32;
  nFacts: i32;
  maxFacts: i32;
  nRelays: i32;
  maxRelays: i32;

  // Bus-to-device CSR indices
  busIbrStart: ptr<i32>;
  busIbrList: ptr<i32>;
  busDynLoadStart: ptr<i32>;
  busDynLoadList: ptr<i32>;
  busFactsStart: ptr<i32>;
  busFactsList: ptr<i32>;

  // IBR SoA (maxIbrs, 4 states each: GFL=[ip, iq, vFilt, qInt], GFM=[delta, omega, eMag, pFilt])
  ibrBus: ptr<i32>;
  ibrKind: ptr<i32>;
  ibrOnline: ptr<i32>;
  ibrStateOff: ptr<i32>;
  ibrMbase: ptr<f64>;
  ibrImax: ptr<f64>;
  ibrKqv: ptr<f64>;
  ibrDbd: ptr<f64>;
  ibrTg: ptr<f64>;
  ibrMp: ptr<f64>;
  ibrMq: ptr<f64>;
  ibrH: ptr<f64>;
  ibrXv: ptr<f64>;
  ibrP0: ptr<f64>;
  ibrQ0: ptr<f64>;
  ibrVref: ptr<f64>;
  ibrE0: ptr<f64>;

  // Dynamic Load SoA (maxDynLoads, 1 state each: slip s or stallFrac)
  loadBus: ptr<i32>;
  loadKind: ptr<i32>;
  loadOnline: ptr<i32>;
  loadStateOff: ptr<i32>;
  loadP0Spec: ptr<f64>;
  loadQ0Spec: ptr<f64>;
  loadP0: ptr<f64>;
  loadQ0: ptr<f64>;
  loadV0: ptr<f64>;
  loadFMot: ptr<f64>;
  loadHMot: ptr<f64>;
  loadRr: ptr<f64>;
  loadXlr: ptr<f64>;
  loadDExp: ptr<f64>;
  loadS0: ptr<f64>;
  loadScale: ptr<f64>;
  loadBmag: ptr<f64>;

  // FACTS / HVDC SoA (maxFacts, 1 state each: bSvc/iqStat/pDc)
  factsBus: ptr<i32>;
  factsKind: ptr<i32>;
  factsOnline: ptr<i32>;
  factsStateOff: ptr<i32>;
  factsP0: ptr<f64>;
  factsQ0: ptr<f64>;
  factsVref: ptr<f64>;
  factsGain: ptr<f64>;
  factsTreg: ptr<f64>;
  factsBmin: ptr<f64>;
  factsBmax: ptr<f64>;
  factsB0: ptr<f64>;

  // Protection Relay SoA (maxRelays, discrete pickup timer & trip)
  relayBus: ptr<i32>;
  relayKind: ptr<i32>;
  relayTargetKind: ptr<i32>;
  relayTargetIdx: ptr<i32>;
  relayTripped: ptr<i32>;
  relayVlow: ptr<f64>;
  relayVhigh: ptr<f64>;
  relayTpickup: ptr<f64>;
  relayTimer: ptr<f64>;
  relayPrevAngle: ptr<f64>;
}

export function rmsDaeNew(
  pool: ptr<ScratchPool>,
  pf: ptr<PowerFlowSolver>,
  maxMachines: i32,
  maxEvents: i32
): ptr<RmsDaeSystem> {
  let sys: ptr<RmsDaeSystem> = pool.allocBytes(sizeof(RmsDaeSystem) as i32) as ptr<RmsDaeSystem>;
  sys.probeBusIdx = 0;
  let nb: i32 = pf.nBuses if pf.nBuses > 0 else 1;
  let mm: i32 = maxMachines if maxMachines > 0 else 1;
  let me: i32 = maxEvents if maxEvents > 0 else 1;
  let maxDev: i32 = mm if mm > nb else nb;
  if (maxDev < 32) maxDev = 32;
  let maxStates: i32 = mm * 9 + maxDev * 6;
  let maxDim: i32 = maxStates + 2 * nb;

  sys.x = pool.allocF64(maxStates);
  sys.y = pool.allocF64(2 * nb);
  sys.nStates = 0;
  sys.nAlg = 2 * pf.nBuses;
  sys.nBuses = pf.nBuses;
  sys.nMachines = 0;
  sys.maxMachines = maxMachines;
  sys.nEvents = 0;
  sys.maxEvents = maxEvents;
  sys.tNow = 0.0;
  sys.omegaBase = MATH_TWO_PI * 60.0;
  sys.pf = pf;
  sys.events = pool.allocBytes(me * (sizeof(RmsDaeEvent) as i32)) as ptr<RmsDaeEvent>;

  sys.busLoadP0 = pool.allocF64(nb);
  sys.busLoadQ0 = pool.allocF64(nb);
  sys.busLoadExplicit = pool.allocI32(nb);
  sys.busLoadG = pool.allocF64(nb);
  sys.busLoadB = pool.allocF64(nb);
  sys.busFaultG = pool.allocF64(nb);
  sys.busFaultB = pool.allocF64(nb);
  sys.busMachStart = pool.allocI32(nb + 1);
  sys.busMachList = pool.allocI32(mm);
  sys.busIrGen = pool.allocF64(nb);
  sys.busIiGen = pool.allocF64(nb);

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

  sys.machBus = pool.allocI32(mm);
  sys.machOnline = pool.allocI32(mm);
  sys.machStateOff = pool.allocI32(mm);
  sys.machNStates = pool.allocI32(mm);
  sys.machMbase = pool.allocF64(mm);
  sys.machH = pool.allocF64(mm);
  sys.machD = pool.allocF64(mm);
  sys.machRa = pool.allocF64(mm);
  sys.machXd = pool.allocF64(mm);
  sys.machXq = pool.allocF64(mm);
  sys.machXdp = pool.allocF64(mm);
  sys.machXqp = pool.allocF64(mm);
  sys.machTd0p = pool.allocF64(mm);
  sys.machTq0p = pool.allocF64(mm);
  sys.machXl = pool.allocF64(mm);
  sys.machS10 = pool.allocF64(mm);
  sys.machS12 = pool.allocF64(mm);
  sys.machEfd0 = pool.allocF64(mm);
  sys.machPm0 = pool.allocF64(mm);

  sys.machHasAvr = pool.allocI32(mm);
  sys.machKa = pool.allocF64(mm);
  sys.machTa = pool.allocF64(mm);
  sys.machVrMin = pool.allocF64(mm);
  sys.machVrMax = pool.allocF64(mm);
  sys.machVref = pool.allocF64(mm);

  sys.machHasGov = pool.allocI32(mm);
  sys.machR = pool.allocF64(mm);
  sys.machT1 = pool.allocF64(mm);
  sys.machT2 = pool.allocF64(mm);
  sys.machT3 = pool.allocF64(mm);
  sys.machVMin = pool.allocF64(mm);
  sys.machVMax = pool.allocF64(mm);
  sys.machPref = pool.allocF64(mm);

  sys.machHasPss = pool.allocI32(mm);
  sys.machKs1 = pool.allocF64(mm);
  sys.machTw1 = pool.allocF64(mm);
  sys.machT1Pss = pool.allocF64(mm);
  sys.machT2Pss = pool.allocF64(mm);
  sys.machVsMin = pool.allocF64(mm);
  sys.machVsMax = pool.allocF64(mm);

  sys.xPrev = pool.allocF64(maxStates);
  sys.fPrev = pool.allocF64(maxStates);
  sys.fCur = pool.allocF64(maxStates);
  sys.gCur = pool.allocF64(2 * nb);
  sys.resVec = pool.allocF64(maxDim);
  sys.rhsVec = pool.allocF64(maxDim);
  sys.dzVec = pool.allocF64(maxDim);
  sys.clampFlags = pool.allocI32(maxStates);
  sys.clampTargets = pool.allocF64(maxStates);
  sys.pbTmp = pool.allocBytes(sizeof(PbOut) as i32) as ptr<PbOut>;
  sys.cTmp = pool.allocF64(4);
  sys.admTmp = pool.allocF64(4);

  sys.nIbrs = 0;
  sys.maxIbrs = maxDev;
  sys.nDynLoads = 0;
  sys.maxDynLoads = maxDev;
  sys.nFacts = 0;
  sys.maxFacts = maxDev;
  sys.nRelays = 0;
  sys.maxRelays = maxDev;

  sys.busIbrStart = pool.allocI32(nb + 1);
  sys.busIbrList = pool.allocI32(maxDev);
  sys.busDynLoadStart = pool.allocI32(nb + 1);
  sys.busDynLoadList = pool.allocI32(maxDev);
  sys.busFactsStart = pool.allocI32(nb + 1);
  sys.busFactsList = pool.allocI32(maxDev);
  for (let i: i32 = 0; i <= nb; i += 1) {
    sys.busIbrStart[i] = 0;
    sys.busDynLoadStart[i] = 0;
    sys.busFactsStart[i] = 0;
  }

  sys.ibrBus = pool.allocI32(maxDev);
  sys.ibrKind = pool.allocI32(maxDev);
  sys.ibrOnline = pool.allocI32(maxDev);
  sys.ibrStateOff = pool.allocI32(maxDev);
  sys.ibrMbase = pool.allocF64(maxDev);
  sys.ibrImax = pool.allocF64(maxDev);
  sys.ibrKqv = pool.allocF64(maxDev);
  sys.ibrDbd = pool.allocF64(maxDev);
  sys.ibrTg = pool.allocF64(maxDev);
  sys.ibrMp = pool.allocF64(maxDev);
  sys.ibrMq = pool.allocF64(maxDev);
  sys.ibrH = pool.allocF64(maxDev);
  sys.ibrXv = pool.allocF64(maxDev);
  sys.ibrP0 = pool.allocF64(maxDev);
  sys.ibrQ0 = pool.allocF64(maxDev);
  sys.ibrVref = pool.allocF64(maxDev);
  sys.ibrE0 = pool.allocF64(maxDev);

  sys.loadBus = pool.allocI32(maxDev);
  sys.loadKind = pool.allocI32(maxDev);
  sys.loadOnline = pool.allocI32(maxDev);
  sys.loadStateOff = pool.allocI32(maxDev);
  sys.loadP0Spec = pool.allocF64(maxDev);
  sys.loadQ0Spec = pool.allocF64(maxDev);
  sys.loadP0 = pool.allocF64(maxDev);
  sys.loadQ0 = pool.allocF64(maxDev);
  sys.loadV0 = pool.allocF64(maxDev);
  sys.loadFMot = pool.allocF64(maxDev);
  sys.loadHMot = pool.allocF64(maxDev);
  sys.loadRr = pool.allocF64(maxDev);
  sys.loadXlr = pool.allocF64(maxDev);
  sys.loadDExp = pool.allocF64(maxDev);
  sys.loadS0 = pool.allocF64(maxDev);
  sys.loadScale = pool.allocF64(maxDev);
  sys.loadBmag = pool.allocF64(maxDev);

  sys.factsBus = pool.allocI32(maxDev);
  sys.factsKind = pool.allocI32(maxDev);
  sys.factsOnline = pool.allocI32(maxDev);
  sys.factsStateOff = pool.allocI32(maxDev);
  sys.factsP0 = pool.allocF64(maxDev);
  sys.factsQ0 = pool.allocF64(maxDev);
  sys.factsVref = pool.allocF64(maxDev);
  sys.factsGain = pool.allocF64(maxDev);
  sys.factsTreg = pool.allocF64(maxDev);
  sys.factsBmin = pool.allocF64(maxDev);
  sys.factsBmax = pool.allocF64(maxDev);
  sys.factsB0 = pool.allocF64(maxDev);

  sys.relayBus = pool.allocI32(maxDev);
  sys.relayKind = pool.allocI32(maxDev);
  sys.relayTargetKind = pool.allocI32(maxDev);
  sys.relayTargetIdx = pool.allocI32(maxDev);
  sys.relayTripped = pool.allocI32(maxDev);
  sys.relayVlow = pool.allocF64(maxDev);
  sys.relayVhigh = pool.allocF64(maxDev);
  sys.relayTpickup = pool.allocF64(maxDev);
  sys.relayTimer = pool.allocF64(maxDev);
  sys.relayPrevAngle = pool.allocF64(maxDev);

  for (let i: i32 = 0; i < maxStates; i += 1) {
    sys.x[i] = 0.0;
    sys.clampFlags[i] = 0;
    sys.clampTargets[i] = 0.0;
  }
  return sys;
}

@no_gc
function rmsDaeRecomputeLayout(sys: ptr<RmsDaeSystem>): void {
  let off: i32 = 0;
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
  sys.nStates = off;
}

@no_gc
export function rmsDaeSetFreqHz(sys: ptr<RmsDaeSystem>, freqHz: f64): void {
  if (freqHz > 1.0) {
    sys.omegaBase = MATH_TWO_PI * freqHz;
  }
}

@no_gc
export function rmsDaeSetBusLoad(sys: ptr<RmsDaeSystem>, busIdx: i32, pLoadPu: f64, qLoadPu: f64): void {
  if (busIdx < 0 || busIdx >= sys.nBuses) return;
  sys.busLoadP0[busIdx] = pLoadPu;
  sys.busLoadQ0[busIdx] = qLoadPu;
  sys.busLoadExplicit[busIdx] = 1;
}

@no_gc
export function rmsDaeAddMachine(
  sys: ptr<RmsDaeSystem>,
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
  sys.machXl[m] = fmin(0.14, 0.7 * sys.machXdp[m]);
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
  rmsDaeRecomputeLayout(sys);
  return m;
}

@no_gc
export function rmsDaeSetMachineAvr(
  sys: ptr<RmsDaeSystem>,
  machIdx: i32,
  ka: f64,
  ta: f64,
  vrMin: f64,
  vrMax: f64
): void {
  if (machIdx < 0 || machIdx >= sys.nMachines) return;
  if (ka > 0.0) {
    sys.machHasAvr[machIdx] = 1;
    sys.machKa[machIdx] = ka;
    sys.machTa[machIdx] = ta if ta > 1.0e-6 else 0.02;
    sys.machVrMin[machIdx] = vrMin;
    sys.machVrMax[machIdx] = vrMax;
  } else {
    sys.machHasAvr[machIdx] = 0;
  }
  rmsDaeRecomputeLayout(sys);
}

@no_gc
export function rmsDaeSetMachineGov(
  sys: ptr<RmsDaeSystem>,
  machIdx: i32,
  rDroop: f64,
  t1: f64,
  t2: f64,
  t3: f64,
  vMin: f64,
  vMax: f64
): void {
  if (machIdx < 0 || machIdx >= sys.nMachines) return;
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
  rmsDaeRecomputeLayout(sys);
}

@no_gc
export function rmsDaeSetMachinePss(
  sys: ptr<RmsDaeSystem>,
  machIdx: i32,
  ks1: f64,
  tw1: f64,
  t1: f64,
  t2: f64,
  vsMin: f64,
  vsMax: f64
): void {
  if (machIdx < 0 || machIdx >= sys.nMachines) return;
  if (fabs(ks1) > 0.0) {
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
  rmsDaeRecomputeLayout(sys);
}

@no_gc
export function rmsDaeSetMachineSat(
  sys: ptr<RmsDaeSystem>,
  machIdx: i32,
  xl: f64,
  s10: f64,
  s12: f64
): void {
  if (machIdx < 0 || machIdx >= sys.nMachines) return;
  sys.machXl[machIdx] = xl if xl >= 0.0 else 0.0;
  sys.machS10[machIdx] = s10 if s10 >= 0.0 else 0.0;
  sys.machS12[machIdx] = s12 if s12 >= 0.0 else 0.0;
}

@no_gc
export function rmsDaeAddEvent(
  sys: ptr<RmsDaeSystem>,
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
  let ev: ptr<RmsDaeEvent> = ((sys.events as usize) + ((idx * (sizeof(RmsDaeEvent) as i32)) as usize)) as ptr<RmsDaeEvent>;
  ev.kind = kind;
  ev.targetIdx = targetIdx;
  ev.applied = 0;
  ev.timeSec = timeSec;
  ev.rFaultPu = rFaultPu;
  ev.xFaultPu = xFaultPu;
  ev.deltaP = deltaP;
  ev.deltaQ = deltaQ;
  return idx;
}

@no_gc
export function rmsDaeAddIbr(
  sys: ptr<RmsDaeSystem>,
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

  rmsDaeRecomputeLayout(sys);
  return k;
}

@no_gc
export function rmsDaeAddDynLoad(
  sys: ptr<RmsDaeSystem>,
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
    sys.loadHMot[d] = hMot if hMot > 1.0e-3 else 0.033; // tStall
    sys.loadRr[d] = rr if rr > 0.05 else 0.6;          // vStall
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

  rmsDaeRecomputeLayout(sys);
  return d;
}

@no_gc
export function rmsDaeAddFacts(
  sys: ptr<RmsDaeSystem>,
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

  rmsDaeRecomputeLayout(sys);
  return f;
}

@no_gc
export function rmsDaeAddRelay(
  sys: ptr<RmsDaeSystem>,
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
  return r;
}

@no_gc
function rebuildBusDeviceIndex(
  nb: i32,
  nDev: i32,
  devBus: ptr<i32>,
  startOut: ptr<i32>,
  listOut: ptr<i32>
): void {
  for (let b: i32 = 0; b <= nb; b += 1) {
    startOut[b] = 0;
  }
  for (let d: i32 = 0; d < nDev; d += 1) {
    let b: i32 = devBus[d];
    if (b >= 0 && b < nb) {
      startOut[b + 1] += 1;
    }
  }
  for (let b: i32 = 0; b < nb; b += 1) {
    startOut[b + 1] += startOut[b];
  }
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

@no_gc
function rmsDaeRebuildBusMachIndex(sys: ptr<RmsDaeSystem>): void {
  let nb: i32 = sys.nBuses;
  rebuildBusDeviceIndex(nb, sys.nMachines, sys.machBus, sys.busMachStart, sys.busMachList);
  rebuildBusDeviceIndex(nb, sys.nIbrs, sys.ibrBus, sys.busIbrStart, sys.busIbrList);
  rebuildBusDeviceIndex(nb, sys.nDynLoads, sys.loadBus, sys.busDynLoadStart, sys.busDynLoadList);
  rebuildBusDeviceIndex(nb, sys.nFacts, sys.factsBus, sys.busFactsStart, sys.busFactsList);
}

/**
 * Evaluates differential RHS f_m for machine `m` into `fLocal` (size >= machNStates[m]).
 * Optionally writes non-windup clamp flags (-1/0/1) and pinned target values.
 */
@no_gc
function evalMachineF(
  sys: ptr<RmsDaeSystem>,
  m: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fLocal: ptr<f64>,
  clampLocal: ptr<i32>,
  targetLocal: ptr<f64>
): void {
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
  let sDA: f64 = sinF64(dAng);
  let cDA: f64 = cosF64(dAng);
  let vd: f64 = vB * sDA;
  let vq: f64 = vB * cDA;

  let rhsD: f64 = edp - vd;
  let rhsQ: f64 = eqp - vq;
  let id: f64 = (ra * rhsD + xqp * rhsQ) * invDet;
  let iq: f64 = (-xdp * rhsD + ra * rhsQ) * invDet;

  // Air-gap electrical power Pe = (Vd + Ra*Id)*Id + (Vq + Ra*Iq)*Iq
  let pe: f64 = (vd + ra * id) * id + (vq + ra * iq) * iq;

  // Magnetic saturation evaluated on air-gap flux |V + (Ra + j*Xl)*I|
  let satVal: f64 = 0.0;
  let s10: f64 = sys.machS10[m];
  let s12: f64 = sys.machS12[m];
  if (s10 > 0.0 || s12 > 0.0) {
    let sD: f64 = sinF64(delta);
    let cD: f64 = cosF64(delta);
    let vrB: f64 = vB * cosF64(thB);
    let viB: f64 = vB * sinF64(thB);
    let irMach: f64 = id * sD + iq * cD;
    let iiMach: f64 = -id * cD + iq * sD;
    let xl: f64 = sys.machXl[m];
    let psiAgR: f64 = vrB + ra * irMach - xl * iiMach;
    let psiAgI: f64 = viB + ra * iiMach + xl * irMach;
    let eAg: f64 = sqrtF64(psiAgR * psiAgR + psiAgI * psiAgI);
    satVal = pbQuadraticSat(eAg, 1.0, s10, 1.2, s12);
  }
  let qSatRatio: f64 = (xq - sys.machXl[m]) / fmax(0.1, xd - sys.machXl[m]);

  // Controller state offsets
  let curIdx: i32 = 4;
  let avrIdx: i32 = -1;
  let govIdx: i32 = -1;
  let pssIdx: i32 = -1;
  if (sys.machHasAvr[m] != 0) { avrIdx = curIdx; curIdx += 1; }
  if (sys.machHasGov[m] != 0) { govIdx = curIdx; curIdx += 2; }
  if (sys.machHasPss[m] != 0) { pssIdx = curIdx; curIdx += 2; }

  // PSS2A stabilizer
  let vStab: f64 = 0.0;
  let pb: ptr<PbOut> = sys.pbTmp;
  if (pssIdx >= 0) {
    let xWash: f64 = x[off + pssIdx];
    let xLead: f64 = x[off + pssIdx + 1];
    pbWashoutInto(xWash, omega - 1.0, sys.machKs1[m], sys.machTw1[m], pb);
    fLocal[pssIdx] = pb.dx;
    let yWash: f64 = pb.y;
    pbLeadLagInto(xLead, yWash, sys.machT1Pss[m], sys.machT2Pss[m], pb);
    fLocal[pssIdx + 1] = pb.dx;
    if ((clampLocal as usize) != 0) {
      clampLocal[pssIdx] = 0;
      clampLocal[pssIdx + 1] = 0;
    }
    vStab = pbClamp(pb.y, sys.machVsMin[m], sys.machVsMax[m]);
  }

  // ESST1A AVR (non-windup lag)
  let efd: f64 = sys.machEfd0[m];
  if (avrIdx >= 0) {
    let xAvr: f64 = x[off + avrIdx];
    let vErr: f64 = sys.machVref[m] - vB + vStab;
    pbNonWindupLagInto(
      xAvr,
      vErr,
      sys.machKa[m],
      sys.machTa[m],
      sys.machVrMin[m],
      sys.machVrMax[m],
      pb
    );
    fLocal[avrIdx] = pb.dx;
    efd = pb.y;
    if ((clampLocal as usize) != 0) {
      clampLocal[avrIdx] = pb.clamped;
      if ((targetLocal as usize) != 0) {
        targetLocal[avrIdx] = sys.machVrMax[m] if pb.clamped > 0 else sys.machVrMin[m];
      }
    }
  }

  // TGOV1 Governor (non-windup valve + lead-lag turbine)
  let pm: f64 = sys.machPm0[m];
  if (govIdx >= 0) {
    let xValve: f64 = x[off + govIdx];
    let xTurb: f64 = x[off + govIdx + 1];
    let rDroop: f64 = sys.machR[m] if sys.machR[m] > 1.0e-6 else 0.05;
    let uGov: f64 = sys.machPref[m] - (omega - 1.0) / rDroop;
    pbNonWindupLagInto(
      xValve,
      uGov,
      1.0,
      sys.machT1[m],
      sys.machVMin[m],
      sys.machVMax[m],
      pb
    );
    fLocal[govIdx] = pb.dx;
    let yValve: f64 = pb.y;
    let vClamped: i32 = pb.clamped;
    pbLeadLagInto(xTurb, yValve, sys.machT2[m], sys.machT3[m], pb);
    fLocal[govIdx + 1] = pb.dx;
    pm = pb.y;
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

@no_gc
function evalIbrGLocalInto(
  sys: ptr<RmsDaeSystem>,
  k: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  out: ptr<f64>
): void {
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
    let dVr: f64 = eMag * cosF64(delta) - vB * cosF64(thB);
    let dVi: f64 = eMag * sinF64(delta) - vB * sinF64(thB);
    let invZ2: f64 = 1.0 / (rv * rv + xv * xv);
    let iRe: f64 = (rv * dVr + xv * dVi) * invZ2;
    let iIm: f64 = (rv * dVi - xv * dVr) * invZ2;
    let iMag: f64 = sqrtF64(iRe * iRe + iIm * iIm);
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
  let cTh: f64 = cosF64(thB);
  let sTh: f64 = sinF64(thB);
  out[0] = ip * cTh + iq * sTh;
  out[1] = ip * sTh - iq * cTh;
}

@no_gc
function evalIbrGInto(
  sys: ptr<RmsDaeSystem>,
  k: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  out: ptr<f64>
): void {
  evalIbrGLocalInto(sys, k, x, y, out);
  let sRatio: f64 = sys.ibrMbase[k] / sys.pf.sbase;
  out[0] *= sRatio;
  out[1] *= sRatio;
}

@no_gc
function evalIbrF(
  sys: ptr<RmsDaeSystem>,
  k: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fLocal: ptr<f64>,
  clampLocal: ptr<i32>,
  targetLocal: ptr<f64>
): void {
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
    let cLoc: ptr<f64> = sys.cTmp;
    evalIbrGLocalInto(sys, k, x, y, cLoc);
    let vr: f64 = vB * cosF64(thB);
    let vi: f64 = vB * sinF64(thB);
    let pMeas: f64 = vr * cLoc[0] + vi * cLoc[1];
    let qMeas: f64 = vi * cLoc[0] - vr * cLoc[1];
    let twoH: f64 = fmax(0.2, 2.0 * sys.ibrH[k]);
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
  let tFltr: f64 = fmax(0.005, 0.5 * tG);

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
  let ipRem: f64 = sqrtF64(fmax(1.0e-6, iMax * iMax - iq * iq));
  let brkpt: f64 = fmin(0.85, 0.9 * vRef);
  let zerox: f64 = 0.4 * brkpt;
  let lvScale: f64 = pbClamp((vFilt - zerox) / fmax(0.1, brkpt - zerox), 0.0, 1.0) if vFilt < brkpt else 1.0;
  let p0: f64 = sys.ibrP0[k];
  let ipCmd: f64 = pbClamp(p0 / fmax(0.15, vFilt), -ipRem, ipRem);
  if (p0 >= 0.0) ipCmd *= lvScale;

  fLocal[0] = (ipCmd - ip) / tG;
  fLocal[1] = (iqCmd - iq) / tG;
}

@no_gc
function evalDynLoadAdmittanceInto(
  sys: ptr<RmsDaeSystem>,
  d: i32,
  x: ptr<f64>,
  vB: f64,
  outAdm: ptr<f64>
): void {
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
    let s: f64 = fmax(0.001, x[off]);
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
    let vZip: f64 = fmax(0.2, vB / v0);
    let zipMult: f64 = 0.4 + 0.3 / vZip + 0.3 / (vZip * vZip);
    gZip = (fStatic * p0 / v02) * zipMult;
    bZip = (-fStatic * q0 / v02) * zipMult;
  }

  outAdm[0] = gMot + gZip;
  outAdm[1] = bMot + bZip;
  outAdm[2] = gMot;
}

@no_gc
function evalDynLoadGInto(
  sys: ptr<RmsDaeSystem>,
  d: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  out: ptr<f64>
): void {
  if (sys.loadOnline[d] == 0) {
    out[0] = 0.0;
    out[1] = 0.0;
    return;
  }
  let b: i32 = sys.loadBus[d];
  let nb: i32 = sys.nBuses;
  let thB: f64 = y[b];
  let vB: f64 = y[nb + b];
  let vr: f64 = vB * cosF64(thB);
  let vi: f64 = vB * sinF64(thB);
  let adm: ptr<f64> = sys.admTmp;
  evalDynLoadAdmittanceInto(sys, d, x, vB, adm);
  out[0] = adm[0] * vr - adm[1] * vi;
  out[1] = adm[0] * vi + adm[1] * vr;
}

@no_gc
function evalDynLoadF(
  sys: ptr<RmsDaeSystem>,
  d: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fLocal: ptr<f64>,
  clampLocal: ptr<i32>,
  targetLocal: ptr<f64>
): void {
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
    let pb: ptr<PbOut> = sys.pbTmp;
    pbNonWindupLagInto(x[off], stallTarget, 1.0, tStall, 0.0, 1.0, pb);
    fLocal[0] = pb.dx;
    if ((clampLocal as usize) != 0) {
      clampLocal[0] = pb.clamped;
      if ((targetLocal as usize) != 0) targetLocal[0] = 1.0 if pb.clamped > 0 else 0.0;
    }
    return;
  }

  let pMot0: f64 = sys.loadFMot[d] * sys.loadP0[d];
  if (sys.loadFMot[d] <= 1.0e-6 || pMot0 <= 1.0e-8) {
    fLocal[0] = sys.loadS0[d] - x[off];
    if ((clampLocal as usize) != 0) clampLocal[0] = 0;
    return;
  }

  let adm: ptr<f64> = sys.admTmp;
  evalDynLoadAdmittanceInto(sys, d, x, vB, adm);
  let s: f64 = x[off];
  let s0: f64 = sys.loadS0[d];
  let te: f64 = vB * vB * adm[2];
  let speedRatio: f64 = fmax(0.05, 1.0 - s) / fmax(0.05, 1.0 - s0);
  let tm: f64 = pMot0 * powF64(speedRatio, sys.loadDExp[d]);
  let twoHm: f64 = fmax(0.05, 2.0 * sys.loadHMot[d] * pMot0);
  let nw: PbOut = pbNonWindupIntegrator(s, tm - te, twoHm, 0.001, 0.99);
  fLocal[0] = nw.dx;
  if ((clampLocal as usize) != 0) {
    clampLocal[0] = nw.clamped;
    if ((targetLocal as usize) != 0) targetLocal[0] = 0.99 if nw.clamped > 0 else 0.001;
  }
}

@no_gc
function evalFactsGInto(
  sys: ptr<RmsDaeSystem>,
  f: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  out: ptr<f64>
): void {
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
  let cTh: f64 = cosF64(thB);
  let sTh: f64 = sinF64(thB);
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
  let vEff: f64 = fmax(0.15, vB);
  let ip: f64 = pbClamp(x[off] / vEff, -iMax, iMax);
  let iqBase: f64 = sys.factsQ0[f] / vEff;
  let iq: f64 = pbClamp(iqBase + sys.factsGain[f] * (sys.factsVref[f] - vB), -iMax, iMax) if k == (DyrModelKind.VSC_DC as i32) else pbClamp(iqBase, -iMax, iMax);
  out[0] = ip * cTh + iq * sTh;
  out[1] = ip * sTh - iq * cTh;
}

@no_gc
function evalFactsF(
  sys: ptr<RmsDaeSystem>,
  f: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fLocal: ptr<f64>,
  clampLocal: ptr<i32>,
  targetLocal: ptr<f64>
): void {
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
  let pb: ptr<PbOut> = sys.pbTmp;

  if (k == (DyrModelKind.CDC4T as i32) || k == (DyrModelKind.VSC_DC as i32)) {
    let vRef: f64 = sys.factsVref[f];
    let vBlock: f64 = 0.35 if k == (DyrModelKind.CDC4T as i32) else 0.20;
    let vKnee: f64 = fmax(vBlock + 0.1, 0.85 * vRef);
    let vdcol: f64 = pbClamp((vB - vBlock) / fmax(0.1, vKnee - vBlock), 0.0, 1.0);
    let pTarget: f64 = sys.factsP0[f] * vdcol;
    let pLim: f64 = fmax(fabs(sys.factsP0[f]) + 0.5, sys.factsBmax[f]);
    pbNonWindupLagInto(x[off], pTarget, 1.0, sys.factsTreg[f], -pLim, pLim, pb);
    fLocal[0] = pb.dx;
    if ((clampLocal as usize) != 0) {
      clampLocal[0] = pb.clamped;
      if ((targetLocal as usize) != 0) targetLocal[0] = pLim if pb.clamped > 0 else -pLim;
    }
    return;
  }

  let u: f64 = sys.factsB0[f] + sys.factsGain[f] * (sys.factsVref[f] - vB);
  pbNonWindupLagInto(x[off], u, 1.0, sys.factsTreg[f], sys.factsBmin[f], sys.factsBmax[f], pb);
  fLocal[0] = pb.dx;
  if ((clampLocal as usize) != 0) {
    clampLocal[0] = pb.clamped;
    if ((targetLocal as usize) != 0) {
      targetLocal[0] = sys.factsBmax[f] if pb.clamped > 0 else sys.factsBmin[f];
    }
  }
}

@no_gc
export function rmsDaeEvalF(sys: ptr<RmsDaeSystem>, x: ptr<f64>, y: ptr<f64>, fOut: ptr<f64>): void {
  for (let m: i32 = 0; m < sys.nMachines; m += 1) {
    let off: i32 = sys.machStateOff[m];
    let fPtr: ptr<f64> = ((fOut as usize) + ((off * 8) as usize)) as ptr<f64>;
    evalMachineF(sys, m, x, y, fPtr, 0 as ptr<i32>, 0 as ptr<f64>);
  }
  for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
    let off: i32 = sys.ibrStateOff[k];
    let fPtr: ptr<f64> = ((fOut as usize) + ((off * 8) as usize)) as ptr<f64>;
    evalIbrF(sys, k, x, y, fPtr, 0 as ptr<i32>, 0 as ptr<f64>);
  }
  for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
    let off: i32 = sys.loadStateOff[d];
    let fPtr: ptr<f64> = ((fOut as usize) + ((off * 8) as usize)) as ptr<f64>;
    evalDynLoadF(sys, d, x, y, fPtr, 0 as ptr<i32>, 0 as ptr<f64>);
  }
  for (let f: i32 = 0; f < sys.nFacts; f += 1) {
    let off: i32 = sys.factsStateOff[f];
    let fPtr: ptr<f64> = ((fOut as usize) + ((off * 8) as usize)) as ptr<f64>;
    evalFactsF(sys, f, x, y, fPtr, 0 as ptr<i32>, 0 as ptr<f64>);
  }
}

@no_gc
export function rmsDaeEvalG(sys: ptr<RmsDaeSystem>, x: ptr<f64>, y: ptr<f64>, gOut: ptr<f64>): void {
  let nb: i32 = sys.nBuses;
  let pf: ptr<PowerFlowSolver> = sys.pf;
  let sbase: f64 = pf.sbase;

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
    let vd: f64 = vB * sinF64(dAng);
    let vq: f64 = vB * cosF64(dAng);
    let id: f64 = (ra * (edp - vd) + xqp * (eqp - vq)) * invDet;
    let iq: f64 = (-xdp * (edp - vd) + ra * (eqp - vq)) * invDet;

    let sD: f64 = sinF64(delta);
    let cD: f64 = cosF64(delta);
    let sRatio: f64 = sys.machMbase[m] / sbase;
    sys.busIrGen[b] += sRatio * (id * sD + iq * cD);
    sys.busIiGen[b] += sRatio * (-id * cD + iq * sD);
  }

  let cBuf: ptr<f64> = sys.cTmp;
  for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
    if (sys.ibrOnline[k] == 0) continue;
    evalIbrGInto(sys, k, x, y, cBuf);
    let b: i32 = sys.ibrBus[k];
    sys.busIrGen[b] += cBuf[0];
    sys.busIiGen[b] += cBuf[1];
  }

  for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
    if (sys.loadOnline[d] == 0) continue;
    evalDynLoadGInto(sys, d, x, y, cBuf);
    let b: i32 = sys.loadBus[d];
    sys.busIrGen[b] -= cBuf[0];
    sys.busIiGen[b] -= cBuf[1];
  }

  for (let f: i32 = 0; f < sys.nFacts; f += 1) {
    if (sys.factsOnline[f] == 0) continue;
    evalFactsGInto(sys, f, x, y, cBuf);
    let b: i32 = sys.factsBus[f];
    sys.busIrGen[b] += cBuf[0];
    sys.busIiGen[b] += cBuf[1];
  }

  let hasCsr: bool = pf.yNnz > 0 && (pf.yRowPtr[nb] == pf.yNnz);
  for (let i: i32 = 0; i < nb; i += 1) {
    let vi: f64 = y[nb + i];
    let thi: f64 = y[i];
    let vrI: f64 = vi * cosF64(thi);
    let viI: f64 = vi * sinF64(thi);

    let iLoadR: f64 = sys.busLoadG[i] * vrI - sys.busLoadB[i] * viI;
    let iLoadI: f64 = sys.busLoadG[i] * viI + sys.busLoadB[i] * vrI;

    let iNetR: f64 = 0.0;
    let iNetI: f64 = 0.0;
    if (hasCsr) {
      let rs: i32 = pf.yRowPtr[i];
      let re: i32 = pf.yRowPtr[i + 1];
      for (let idx: i32 = rs; idx < re; idx += 1) {
        let k: i32 = pf.yColIdx[idx];
        let vk: f64 = y[nb + k];
        let thk: f64 = y[k];
        let vrK: f64 = vk * cosF64(thk);
        let viK: f64 = vk * sinF64(thk);
        let g: f64 = pf.yG[idx];
        let b: f64 = pf.yB[idx];
        iNetR += g * vrK - b * viK;
        iNetI += g * viK + b * vrK;
      }
    } else {
      for (let k: i32 = 0; k < nb; k += 1) {
        let vk: f64 = y[nb + k];
        let thk: f64 = y[k];
        let vrK: f64 = vk * cosF64(thk);
        let viK: f64 = vk * sinF64(thk);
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

/**
 * Initializes all machine, IBR, dynamic load, FACTS states, controller references,
 * constant-Z loads, relays, and bus algebraic variables from a solved PowerFlowSolver
 * so f(x0, y0) = 0 and g(x0, y0) = 0. Returns max(|f0|, |g0|).
 */
export function rmsDaeInitFromPowerFlow(sys: ptr<RmsDaeSystem>, pool: ptr<ScratchPool>): f64 {
  let pf: ptr<PowerFlowSolver> = sys.pf;
  let nb: i32 = sys.nBuses;
  sys.tNow = 0.0;
  rmsDaeRecomputeLayout(sys);
  rmsDaeRebuildBusMachIndex(sys);
  pfBuildYbusKernel(pf, pool);

  for (let i: i32 = 0; i < sys.nEvents; i += 1) {
    let ev: ptr<RmsDaeEvent> = ((sys.events as usize) + ((i * (sizeof(RmsDaeEvent) as i32)) as usize)) as ptr<RmsDaeEvent>;
    ev.applied = 0;
  }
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
  pfBuildYbusKernel(pf, pool);

  let maxRes: f64 = 0.0;
  with (pool.scope()) {
    let iNetR0: ptr<f64> = pool.allocF64(nb);
    let iNetI0: ptr<f64> = pool.allocF64(nb);
    let hasCsr: bool = pf.yNnz > 0 && (pf.yRowPtr[nb] == pf.yNnz);

    for (let i: i32 = 0; i < nb; i += 1) {
      let iRe: f64 = 0.0;
      let iIm: f64 = 0.0;
      if (hasCsr) {
        let rs: i32 = pf.yRowPtr[i];
        let re: i32 = pf.yRowPtr[i + 1];
        for (let idx: i32 = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx];
          let vk: f64 = sys.y[nb + k];
          let thk: f64 = sys.y[k];
          let vrK: f64 = vk * cosF64(thk);
          let viK: f64 = vk * sinF64(thk);
          let g: f64 = pf.yG[idx];
          let b: f64 = pf.yB[idx];
          iRe += g * vrK - b * viK;
          iIm += g * viK + b * vrK;
        }
      } else {
        for (let k: i32 = 0; k < nb; k += 1) {
          let vk: f64 = sys.y[nb + k];
          let thk: f64 = sys.y[k];
          let vrK: f64 = vk * cosF64(thk);
          let viK: f64 = vk * sinF64(thk);
          let g: f64 = pf.gBus[i * nb + k];
          let b: f64 = pf.bBus[i * nb + k];
          iRe += g * vrK - b * viK;
          iIm += g * viK + b * vrK;
        }
      }
      iNetR0[i] = iRe;
      iNetI0[i] = iIm;

      let vi: f64 = sys.y[nb + i];
      let thi: f64 = sys.y[i];
      let vrI: f64 = vi * cosF64(thi);
      let viI: f64 = vi * sinF64(thi);
      let vm2: f64 = vi * vi;
      let pCalc0: f64 = vrI * iRe + viI * iIm;
      let qCalc0: f64 = viI * iRe - vrI * iIm;

      // 1. Initialize FACTS / HVDC on bus i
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

      // 2. Allocate Static + Dynamic Loads on bus i
      let mStart: i32 = sys.busMachStart[i];
      let mEnd: i32 = sys.busMachStart[i + 1];
      let ibrStart: i32 = sys.busIbrStart[i];
      let ibrEnd: i32 = sys.busIbrStart[i + 1];
      let hasMach: bool = mEnd > mStart;
      let hasIbr: bool = ibrEnd > ibrStart;
      let hasGen: bool = hasMach || hasIbr;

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

      // 3. Allocate generation current across synchronous machines & IBRs on bus i
      if (hasGen) {
        let totalMbase: f64 = 0.0;
        for (let mp: i32 = mStart; mp < mEnd; mp += 1) {
          totalMbase += sys.machMbase[sys.busMachList[mp]];
        }
        for (let kp: i32 = ibrStart; kp < ibrEnd; kp += 1) {
          totalMbase += sys.ibrMbase[sys.busIbrList[kp]];
        }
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
            let eAg: f64 = sqrtF64(psiAgR * psiAgR + psiAgI * psiAgI);
            satVal = pbQuadraticSat(eAg, 1.0, s10, 1.2, s12);
          }
          let qSatRatio: f64 = (xq - xl) / fmax(0.1, xd - xl);
          let xqSat: f64 = xqp + (xq - xqp) / (1.0 + satVal * qSatRatio);

          let eqr: f64 = vrI + ra * irMach - xqSat * iiMach;
          let eqi: f64 = viI + ra * iiMach + xqSat * irMach;
          let delta0: f64 = atan2F64(eqi, eqr);

          let sD: f64 = sinF64(delta0);
          let cD: f64 = cosF64(delta0);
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
          let iHyp: f64 = sqrtF64(ip0 * ip0 + iq0 * iq0);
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
            let eMag0: f64 = sqrtF64(eR0 * eR0 + eI0 * eI0);
            sys.ibrE0[k] = eMag0;
            sys.x[kOff + 0] = atan2F64(eI0, eR0);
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
      let a: f64 = fabs(sys.fCur[i]);
      if (a > maxRes) maxRes = a;
    }
    for (let i: i32 = 0; i < sys.nAlg; i += 1) {
      let a: f64 = fabs(sys.gCur[i]);
      if (a > maxRes) maxRes = a;
    }
  }
  return maxRes;
}

/**
 * Evaluates full f(x, y) and populates clampFlags & clampTargets for all states.
 */
@no_gc
function rmsDaeEvalFWithClamps(sys: ptr<RmsDaeSystem>, x: ptr<f64>, y: ptr<f64>, fOut: ptr<f64>): void {
  for (let m: i32 = 0; m < sys.nMachines; m += 1) {
    let off: i32 = sys.machStateOff[m];
    let fPtr: ptr<f64> = ((fOut as usize) + ((off * 8) as usize)) as ptr<f64>;
    let cPtr: ptr<i32> = ((sys.clampFlags as usize) + ((off * 4) as usize)) as ptr<i32>;
    let tPtr: ptr<f64> = ((sys.clampTargets as usize) + ((off * 8) as usize)) as ptr<f64>;
    evalMachineF(sys, m, x, y, fPtr, cPtr, tPtr);
  }
  for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
    let off: i32 = sys.ibrStateOff[k];
    let fPtr: ptr<f64> = ((fOut as usize) + ((off * 8) as usize)) as ptr<f64>;
    let cPtr: ptr<i32> = ((sys.clampFlags as usize) + ((off * 4) as usize)) as ptr<i32>;
    let tPtr: ptr<f64> = ((sys.clampTargets as usize) + ((off * 8) as usize)) as ptr<f64>;
    evalIbrF(sys, k, x, y, fPtr, cPtr, tPtr);
  }
  for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
    let off: i32 = sys.loadStateOff[d];
    let fPtr: ptr<f64> = ((fOut as usize) + ((off * 8) as usize)) as ptr<f64>;
    let cPtr: ptr<i32> = ((sys.clampFlags as usize) + ((off * 4) as usize)) as ptr<i32>;
    let tPtr: ptr<f64> = ((sys.clampTargets as usize) + ((off * 8) as usize)) as ptr<f64>;
    evalDynLoadF(sys, d, x, y, fPtr, cPtr, tPtr);
  }
  for (let f: i32 = 0; f < sys.nFacts; f += 1) {
    let off: i32 = sys.factsStateOff[f];
    let fPtr: ptr<f64> = ((fOut as usize) + ((off * 8) as usize)) as ptr<f64>;
    let cPtr: ptr<i32> = ((sys.clampFlags as usize) + ((off * 4) as usize)) as ptr<i32>;
    let tPtr: ptr<f64> = ((sys.clampTargets as usize) + ((off * 8) as usize)) as ptr<f64>;
    evalFactsF(sys, f, x, y, fPtr, cPtr, tPtr);
  }
}

/**
 * Clamps non-windup states in `x` to their configured [min, max] bounds.
 */
@no_gc
function rmsDaeClampNonWindupStates(sys: ptr<RmsDaeSystem>, x: ptr<f64>): void {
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
      let pLim: f64 = fmax(fabs(sys.factsP0[f]) + 0.5, sys.factsBmax[f]);
      x[off] = pbClamp(x[off], -pLim, pLim);
    } else {
      x[off] = pbClamp(x[off], sys.factsBmin[f], sys.factsBmax[f]);
    }
  }
}

/**
 * Emits algebraic Jacobian row for bus `busIdx` (isImag = 0 for g_r, 1 for g_i)
 * with strictly increasing, unique column indices.
 * When `algOnly` is true, omits state columns (< nStates) and emits columns in [0 .. 2*nb-1].
 */
@no_gc
function emitAlgJacobianRow(
  sys: ptr<RmsDaeSystem>,
  busIdx: i32,
  isImag: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  jColIdx: ptr<i32>,
  jVals: ptr<f64>,
  jNnzIn: i32,
  algOnly: bool
): i32 {
  let nb: i32 = sys.nBuses;
  let ns: i32 = sys.nStates;
  let colOff: i32 = 0 if algOnly else ns;
  let pf: ptr<PowerFlowSolver> = sys.pf;
  let sbase: f64 = pf.sbase;
  let jNnz: i32 = jNnzIn;

  let thI: f64 = y[busIdx];
  let vI: f64 = y[nb + busIdx];
  let cThI: f64 = cosF64(thI);
  let sThI: f64 = sinF64(thI);
  let vrI: f64 = vI * cThI;
  let viI: f64 = vI * sThI;

  let dGenDTh: f64 = 0.0;
  let dGenDV: f64 = 0.0;
  let dDynLoadDTh: f64 = 0.0;
  let dDynLoadDV: f64 = 0.0;

  // 1a. Machine state columns (strictly increasing)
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
    let sDA: f64 = sinF64(dAng);
    let cDA: f64 = cosF64(dAng);
    let vd: f64 = vI * sDA;
    let vq: f64 = vI * cDA;
    let id: f64 = (ra * (edp - vd) + xqp * (eqp - vq)) * invDet;
    let iq: f64 = (-xdp * (edp - vd) + ra * (eqp - vq)) * invDet;

    let sD: f64 = sinF64(delta);
    let cD: f64 = cosF64(delta);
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
      jColIdx[jNnz] = off + 0;
      jVals[jNnz] = dColDelta;
      jNnz += 1;
      jColIdx[jNnz] = off + 2;
      jVals[jNnz] = dColEqp;
      jNnz += 1;
      jColIdx[jNnz] = off + 3;
      jVals[jNnz] = dColEdp;
      jNnz += 1;
    }

    // Accumulate dI_gen / dtheta_i and dI_gen / dV_i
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

  // 1b. IBR state columns (strictly increasing after machines)
  let cBuf: ptr<f64> = sys.cTmp;
  let iStart: i32 = sys.busIbrStart[busIdx];
  let iEnd: i32 = sys.busIbrStart[busIdx + 1];
  for (let kp: i32 = iStart; kp < iEnd; kp += 1) {
    let k: i32 = sys.busIbrList[kp];
    if (sys.ibrOnline[k] == 0) continue;
    let off: i32 = sys.ibrStateOff[k];
    evalIbrGInto(sys, k, x, y, cBuf);
    let baseVal: f64 = cBuf[0] if isImag == 0 else cBuf[1];

    if (!algOnly) {
      for (let c: i32 = 0; c < 4; c += 1) {
        let orig: f64 = x[off + c];
        let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
        x[off + c] = orig + eps;
        evalIbrGInto(sys, k, x, y, cBuf);
        x[off + c] = orig;
        let dVal: f64 = ((cBuf[0] if isImag == 0 else cBuf[1]) - baseVal) / eps;
        if (fabs(dVal) > 1.0e-15) {
          jColIdx[jNnz] = off + c;
          jVals[jNnz] = dVal;
          jNnz += 1;
        }
      }
    }

    let epsTh: f64 = 1.0e-7 * (1.0 + fabs(thI));
    y[busIdx] = thI + epsTh;
    evalIbrGInto(sys, k, x, y, cBuf);
    y[busIdx] = thI;
    dGenDTh += ((cBuf[0] if isImag == 0 else cBuf[1]) - baseVal) / epsTh;

    let epsV: f64 = 1.0e-7 * (1.0 + fabs(vI));
    y[nb + busIdx] = vI + epsV;
    evalIbrGInto(sys, k, x, y, cBuf);
    y[nb + busIdx] = vI;
    dGenDV += ((cBuf[0] if isImag == 0 else cBuf[1]) - baseVal) / epsV;
  }

  // 1c. Dynamic Load state columns (strictly increasing after IBRs)
  let dlStart: i32 = sys.busDynLoadStart[busIdx];
  let dlEnd: i32 = sys.busDynLoadStart[busIdx + 1];
  for (let dp: i32 = dlStart; dp < dlEnd; dp += 1) {
    let d: i32 = sys.busDynLoadList[dp];
    if (sys.loadOnline[d] == 0) continue;
    let off: i32 = sys.loadStateOff[d];
    evalDynLoadGInto(sys, d, x, y, cBuf);
    let baseDraw: f64 = cBuf[0] if isImag == 0 else cBuf[1];

    if (!algOnly) {
      let orig: f64 = x[off];
      let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
      x[off] = orig + eps;
      evalDynLoadGInto(sys, d, x, y, cBuf);
      x[off] = orig;
      let dCol: f64 = -((cBuf[0] if isImag == 0 else cBuf[1]) - baseDraw) / eps;
      if (fabs(dCol) > 1.0e-15) {
        jColIdx[jNnz] = off;
        jVals[jNnz] = dCol;
        jNnz += 1;
      }
    }

    let epsTh: f64 = 1.0e-7 * (1.0 + fabs(thI));
    y[busIdx] = thI + epsTh;
    evalDynLoadGInto(sys, d, x, y, cBuf);
    y[busIdx] = thI;
    dDynLoadDTh += ((cBuf[0] if isImag == 0 else cBuf[1]) - baseDraw) / epsTh;

    let epsV: f64 = 1.0e-7 * (1.0 + fabs(vI));
    y[nb + busIdx] = vI + epsV;
    evalDynLoadGInto(sys, d, x, y, cBuf);
    y[nb + busIdx] = vI;
    dDynLoadDV += ((cBuf[0] if isImag == 0 else cBuf[1]) - baseDraw) / epsV;
  }

  // 1d. FACTS / HVDC state columns (strictly increasing after DynLoads)
  let fStart: i32 = sys.busFactsStart[busIdx];
  let fEnd: i32 = sys.busFactsStart[busIdx + 1];
  for (let fp: i32 = fStart; fp < fEnd; fp += 1) {
    let f: i32 = sys.busFactsList[fp];
    if (sys.factsOnline[f] == 0) continue;
    let off: i32 = sys.factsStateOff[f];
    evalFactsGInto(sys, f, x, y, cBuf);
    let baseInj: f64 = cBuf[0] if isImag == 0 else cBuf[1];

    if (!algOnly) {
      let orig: f64 = x[off];
      let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
      x[off] = orig + eps;
      evalFactsGInto(sys, f, x, y, cBuf);
      x[off] = orig;
      let dCol: f64 = ((cBuf[0] if isImag == 0 else cBuf[1]) - baseInj) / eps;
      if (fabs(dCol) > 1.0e-15) {
        jColIdx[jNnz] = off;
        jVals[jNnz] = dCol;
        jNnz += 1;
      }
    }

    let epsTh: f64 = 1.0e-7 * (1.0 + fabs(thI));
    y[busIdx] = thI + epsTh;
    evalFactsGInto(sys, f, x, y, cBuf);
    y[busIdx] = thI;
    dGenDTh += ((cBuf[0] if isImag == 0 else cBuf[1]) - baseInj) / epsTh;

    let epsV: f64 = 1.0e-7 * (1.0 + fabs(vI));
    y[nb + busIdx] = vI + epsV;
    evalFactsGInto(sys, f, x, y, cBuf);
    y[nb + busIdx] = vI;
    dGenDV += ((cBuf[0] if isImag == 0 else cBuf[1]) - baseInj) / epsV;
  }

  let gL: f64 = sys.busLoadG[busIdx];
  let bL: f64 = sys.busLoadB[busIdx];
  let dLoadDTh: f64 = ((-gL * viI - bL * vrI) if isImag == 0 else (gL * vrI - bL * viI)) + dDynLoadDTh;
  let dLoadDV: f64 = ((gL * cThI - bL * sThI) if isImag == 0 else (gL * sThI + bL * cThI)) + dDynLoadDV;

  let hasCsr: bool = pf.yNnz > 0 && (pf.yRowPtr[nb] == pf.yNnz);

  // 2. theta_k columns (colOff + k, strictly increasing)
  if (hasCsr) {
    let rs: i32 = pf.yRowPtr[busIdx];
    let re: i32 = pf.yRowPtr[busIdx + 1];
    let diagDone: bool = false;
    for (let idx: i32 = rs; idx < re; idx += 1) {
      let k: i32 = pf.yColIdx[idx];
      if (!diagDone && k > busIdx) {
        jColIdx[jNnz] = colOff + busIdx;
        jVals[jNnz] = dGenDTh - dLoadDTh;
        jNnz += 1;
        diagDone = true;
      }
      let vk: f64 = y[nb + k];
      let thk: f64 = y[k];
      let vrK: f64 = vk * cosF64(thk);
      let viK: f64 = vk * sinF64(thk);
      let g: f64 = pf.yG[idx];
      let b: f64 = pf.yB[idx];
      let dNetDTh: f64 = (-g * viK - b * vrK) if isImag == 0 else (g * vrK - b * viK);
      let val: f64 = -dNetDTh;
      if (k == busIdx) {
        val += dGenDTh - dLoadDTh;
        diagDone = true;
      }
      jColIdx[jNnz] = colOff + k;
      jVals[jNnz] = val;
      jNnz += 1;
    }
    if (!diagDone) {
      jColIdx[jNnz] = colOff + busIdx;
      jVals[jNnz] = dGenDTh - dLoadDTh;
      jNnz += 1;
    }
  } else {
    for (let k: i32 = 0; k < nb; k += 1) {
      let g: f64 = pf.gBus[busIdx * nb + k];
      let b: f64 = pf.bBus[busIdx * nb + k];
      if (k != busIdx && fabs(g) <= 1.0e-14 && fabs(b) <= 1.0e-14) continue;
      let vk: f64 = y[nb + k];
      let thk: f64 = y[k];
      let vrK: f64 = vk * cosF64(thk);
      let viK: f64 = vk * sinF64(thk);
      let dNetDTh: f64 = (-g * viK - b * vrK) if isImag == 0 else (g * vrK - b * viK);
      let val: f64 = -dNetDTh;
      if (k == busIdx) val += dGenDTh - dLoadDTh;
      jColIdx[jNnz] = colOff + k;
      jVals[jNnz] = val;
      jNnz += 1;
    }
  }

  // 3. V_k columns (colOff + nb + k, strictly increasing)
  if (hasCsr) {
    let rs: i32 = pf.yRowPtr[busIdx];
    let re: i32 = pf.yRowPtr[busIdx + 1];
    let diagDone: bool = false;
    for (let idx: i32 = rs; idx < re; idx += 1) {
      let k: i32 = pf.yColIdx[idx];
      if (!diagDone && k > busIdx) {
        jColIdx[jNnz] = colOff + nb + busIdx;
        jVals[jNnz] = dGenDV - dLoadDV;
        jNnz += 1;
        diagDone = true;
      }
      let thk: f64 = y[k];
      let cThK: f64 = cosF64(thk);
      let sThK: f64 = sinF64(thk);
      let g: f64 = pf.yG[idx];
      let b: f64 = pf.yB[idx];
      let dNetDV: f64 = (g * cThK - b * sThK) if isImag == 0 else (g * sThK + b * cThK);
      let val: f64 = -dNetDV;
      if (k == busIdx) {
        val += dGenDV - dLoadDV;
        diagDone = true;
      }
      jColIdx[jNnz] = colOff + nb + k;
      jVals[jNnz] = val;
      jNnz += 1;
    }
    if (!diagDone) {
      jColIdx[jNnz] = colOff + nb + busIdx;
      jVals[jNnz] = dGenDV - dLoadDV;
      jNnz += 1;
    }
  } else {
    for (let k: i32 = 0; k < nb; k += 1) {
      let g: f64 = pf.gBus[busIdx * nb + k];
      let b: f64 = pf.bBus[busIdx * nb + k];
      if (k != busIdx && fabs(g) <= 1.0e-14 && fabs(b) <= 1.0e-14) continue;
      let thk: f64 = y[k];
      let cThK: f64 = cosF64(thk);
      let sThK: f64 = sinF64(thk);
      let dNetDV: f64 = (g * cThK - b * sThK) if isImag == 0 else (g * sThK + b * cThK);
      let val: f64 = -dNetDV;
      if (k == busIdx) val += dGenDV - dLoadDV;
      jColIdx[jNnz] = colOff + nb + k;
      jVals[jNnz] = val;
      jNnz += 1;
    }
  }

  return jNnz;
}

@no_gc
function evalDevLocalF(
  sys: ptr<RmsDaeSystem>,
  devKind: i32,
  devIdx: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fOut: ptr<f64>
): void {
  if (devKind == 0) {
    evalMachineF(sys, devIdx, x, y, fOut, 0 as ptr<i32>, 0 as ptr<f64>);
  } else if (devKind == 1) {
    evalIbrF(sys, devIdx, x, y, fOut, 0 as ptr<i32>, 0 as ptr<f64>);
  } else if (devKind == 2) {
    evalDynLoadF(sys, devIdx, x, y, fOut, 0 as ptr<i32>, 0 as ptr<f64>);
  } else {
    evalFactsF(sys, devIdx, x, y, fOut, 0 as ptr<i32>, 0 as ptr<f64>);
  }
}

@no_gc
function stampDevDiffJacobian(
  sys: ptr<RmsDaeSystem>,
  devKind: i32,
  devIdx: i32,
  halfDt: f64,
  fBase: ptr<f64>,
  fPert: ptr<f64>,
  dfdx: ptr<f64>,
  dfdth: ptr<f64>,
  dfdv: ptr<f64>,
  jRowPtr: ptr<i32>,
  jColIdx: ptr<i32>,
  jVals: ptr<f64>,
  jNnzIn: i32
): i32 {
  let ns: i32 = sys.nStates;
  let nb: i32 = sys.nBuses;
  let jNnz: i32 = jNnzIn;
  let off: i32 = 0;
  let nSt: i32 = 1;
  let b: i32 = 0;
  let online: i32 = 0;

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
      jRowPtr[off + r] = jNnz;
      jColIdx[jNnz] = off + r;
      jVals[jNnz] = 1.0;
      jNnz += 1;
    }
    return jNnz;
  }

  for (let r: i32 = 0; r < nSt; r += 1) {
    fBase[r] = sys.fCur[off + r];
  }

  for (let c: i32 = 0; c < nSt; c += 1) {
    let orig: f64 = sys.x[off + c];
    let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
    sys.x[off + c] = orig + eps;
    evalDevLocalF(sys, devKind, devIdx, sys.x, sys.y, fPert);
    sys.x[off + c] = orig;
    for (let r: i32 = 0; r < nSt; r += 1) {
      dfdx[r * 9 + c] = (fPert[r] - fBase[r]) / eps;
    }
  }

  let origTh: f64 = sys.y[b];
  let epsTh: f64 = 1.0e-7 * (1.0 + fabs(origTh));
  sys.y[b] = origTh + epsTh;
  evalDevLocalF(sys, devKind, devIdx, sys.x, sys.y, fPert);
  sys.y[b] = origTh;
  for (let r: i32 = 0; r < nSt; r += 1) {
    dfdth[r] = (fPert[r] - fBase[r]) / epsTh;
  }

  let origV: f64 = sys.y[nb + b];
  let epsV: f64 = 1.0e-7 * (1.0 + fabs(origV));
  sys.y[nb + b] = origV + epsV;
  evalDevLocalF(sys, devKind, devIdx, sys.x, sys.y, fPert);
  sys.y[nb + b] = origV;
  for (let r: i32 = 0; r < nSt; r += 1) {
    dfdv[r] = (fPert[r] - fBase[r]) / epsV;
  }

  for (let r: i32 = 0; r < nSt; r += 1) {
    jRowPtr[off + r] = jNnz;
    if (sys.clampFlags[off + r] != 0) {
      jColIdx[jNnz] = off + r;
      jVals[jNnz] = 1.0;
      jNnz += 1;
      continue;
    }
    for (let c: i32 = 0; c < nSt; c += 1) {
      let val: f64 = (1.0 if r == c else 0.0) - halfDt * dfdx[r * 9 + c];
      if (r == c || fabs(val) > 1.0e-15) {
        jColIdx[jNnz] = off + c;
        jVals[jNnz] = val;
        jNnz += 1;
      }
    }
    let vTh: f64 = -halfDt * dfdth[r];
    if (fabs(vTh) > 1.0e-15) {
      jColIdx[jNnz] = ns + b;
      jVals[jNnz] = vTh;
      jNnz += 1;
    }
    let vVm: f64 = -halfDt * dfdv[r];
    if (fabs(vVm) > 1.0e-15) {
      jColIdx[jNnz] = ns + nb + b;
      jVals[jNnz] = vVm;
      jNnz += 1;
    }
  }
  return jNnz;
}

@no_gc
function rmsDaeEvalTrapResNorm(
  sys: ptr<RmsDaeSystem>,
  x: ptr<f64>,
  y: ptr<f64>,
  f: ptr<f64>,
  g: ptr<f64>,
  halfDt: f64,
  outRes: ptr<f64>,
  outRhs: ptr<f64>,
  outMaxRes: ptr<f64>,
  outL2Sq: ptr<f64>
): bool {
  let ns: i32 = sys.nStates;
  let na: i32 = sys.nAlg;
  let maxR: f64 = 0.0;
  let l2: f64 = 0.0;
  for (let i: i32 = 0; i < ns; i += 1) {
    let rVal: f64 = (x[i] - sys.clampTargets[i]) if sys.clampFlags[i] != 0 else (x[i] - sys.xPrev[i] - halfDt * (sys.fPrev[i] + f[i]));
    if (!isFiniteF64(rVal)) return false;
    if ((outRes as usize) != 0) outRes[i] = rVal;
    if ((outRhs as usize) != 0) outRhs[i] = -rVal;
    l2 += rVal * rVal;
    let ar: f64 = fabs(rVal);
    if (ar > maxR) maxR = ar;
  }
  for (let i: i32 = 0; i < na; i += 1) {
    let gVal: f64 = g[i];
    if (!isFiniteF64(gVal)) return false;
    if ((outRes as usize) != 0) outRes[ns + i] = gVal;
    if ((outRhs as usize) != 0) outRhs[ns + i] = -gVal;
    l2 += gVal * gVal;
    let ag: f64 = fabs(gVal);
    if (ag > maxR) maxR = ag;
  }
  if (!isFiniteF64(l2)) return false;
  outMaxRes[0] = maxR;
  outL2Sq[0] = l2;
  return true;
}

/**
 * Simultaneous Implicit Trapezoidal Newton-Raphson step over [x; y]:
 *   R_x = x - x_n - (dt/2)*(f(x_n, y_n) + f(x, y)) = 0  (or x - limit when clamped)
 *   R_y = g(x, y) = 0
 * Assembles sparse CSR Jacobian J = [I - (dt/2)*fx, -(dt/2)*fy; gx, gy] and solves
 * via csrSolveLuF64 (which calls csrSolveLuSparseF64 for dim > 64) from std/linalg/sparse_lu.ms.
 */
export function rmsDaeStepTrap(sys: ptr<RmsDaeSystem>, pool: ptr<ScratchPool>, dt: f64): bool {
  if (dt <= 0.0) return true;
  let ns: i32 = sys.nStates;
  let nb: i32 = sys.nBuses;
  let na: i32 = sys.nAlg;
  let dim: i32 = ns + na;
  if (dim <= 0) return true;

  for (let i: i32 = 0; i < ns; i += 1) {
    sys.xPrev[i] = sys.x[i];
  }

  let halfDt: f64 = 0.5 * dt;
  let tol: f64 = 1.0e-9;
  let maxIter: i32 = 20;
  let converged: bool = false;

  let sc: ScratchScope = pool.scope();
  let yPrev: ptr<f64> = pool.allocF64(na if na > 0 else 1);
  for (let i: i32 = 0; i < na; i += 1) {
    yPrev[i] = sys.y[i];
  }
  rmsDaeEvalF(sys, sys.xPrev, yPrev, sys.fPrev);

  let xTrial: ptr<f64> = pool.allocF64(ns if ns > 0 else 1);
  let yTrial: ptr<f64> = pool.allocF64(na if na > 0 else 1);
  let fTrial: ptr<f64> = pool.allocF64(ns if ns > 0 else 1);
  let gTrial: ptr<f64> = pool.allocF64(na if na > 0 else 1);
  let maxResBox: ptr<f64> = pool.allocF64(1);
  let l2Box: ptr<f64> = pool.allocF64(1);
  let trialMaxBox: ptr<f64> = pool.allocF64(1);
  let trialL2Box: ptr<f64> = pool.allocF64(1);

  let maxJnz: i32 = ns * 11 + 2 * (sys.nMachines * 3 + sys.nIbrs * 4 + sys.nDynLoads + sys.nFacts + 2 * (sys.pf.yNnz + nb)) + 64;
  let jPtr: usize = pool.allocBytes(sizeof(CsrMatrix) as i32);
  let jMat: CsrMatrix = (jPtr as CsrMatrix);
  jMat.rows = dim;
  jMat.cols = dim;
  let jRowPtr: ptr<i32> = pool.allocI32(dim + 1);
  let jColIdx: ptr<i32> = pool.allocI32(maxJnz);
  let jVals: ptr<f64> = pool.allocF64(maxJnz);
  jMat.rowPtr = jRowPtr as usize;
  jMat.colIdx = jColIdx as usize;
  jMat.valsPtr = jVals as usize;

  let fBase: ptr<f64> = pool.allocF64(9);
  let fPert: ptr<f64> = pool.allocF64(9);
  let dfdx: ptr<f64> = pool.allocF64(81);
  let dfdth: ptr<f64> = pool.allocF64(9);
  let dfdv: ptr<f64> = pool.allocF64(9);

  for (let iter: i32 = 0; iter < maxIter; iter += 1) {
    rmsDaeEvalFWithClamps(sys, sys.x, sys.y, sys.fCur);
    rmsDaeEvalG(sys, sys.x, sys.y, sys.gCur);

    if (!rmsDaeEvalTrapResNorm(sys, sys.x, sys.y, sys.fCur, sys.gCur, halfDt, sys.resVec, sys.rhsVec, maxResBox, l2Box)) {
      break;
    }
    let maxRes: f64 = maxResBox[0];
    let resL2Sq: f64 = l2Box[0];
    if (maxRes > 1.0e15) {
      break;
    }
    if (maxRes < tol) {
      converged = true;
      break;
    }

    let jNnz: i32 = 0;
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
      jRowPtr[ns + i] = jNnz;
      jNnz = emitAlgJacobianRow(sys, i, 0, sys.x, sys.y, jColIdx, jVals, jNnz, false);
    }
    for (let i: i32 = 0; i < nb; i += 1) {
      jRowPtr[ns + nb + i] = jNnz;
      jNnz = emitAlgJacobianRow(sys, i, 1, sys.x, sys.y, jColIdx, jVals, jNnz, false);
    }
    jRowPtr[dim] = jNnz;
    jMat.nnz = jNnz;

    if (!csrSolveLuF64(jPtr, sys.rhsVec, sys.dzVec)) {
      break;
    }
    let dzBad: bool = false;
    for (let i: i32 = 0; i < dim; i += 1) {
      if (!isFiniteF64(sys.dzVec[i])) {
        dzBad = true;
        break;
      }
    }
    if (dzBad) {
      break;
    }

    let alphaBase: f64 = 1.0;
    for (let i: i32 = 0; i < nb; i += 1) {
      let dTh: f64 = fabs(sys.dzVec[ns + i]);
      if (dTh * alphaBase > 0.5) alphaBase = 0.5 / dTh;
    }

    let lsScale: f64 = 1.0;
    let accepted: bool = false;
    let bestAlpha: f64 = alphaBase * 0.125;
    let bestL2Sq: f64 = 1.0e300;
    for (let ls: i32 = 0; ls < 4; ls += 1) {
      let alpha: f64 = alphaBase * lsScale;
      for (let i: i32 = 0; i < ns; i += 1) {
        xTrial[i] = sys.x[i] + alpha * sys.dzVec[i];
      }
      rmsDaeClampNonWindupStates(sys, xTrial);

      for (let i: i32 = 0; i < nb; i += 1) {
        yTrial[i] = sys.y[i] + alpha * sys.dzVec[ns + i];
        yTrial[nb + i] = pbClamp(sys.y[nb + i] + alpha * sys.dzVec[ns + nb + i], 1.0e-4, 2.5);
      }

      rmsDaeEvalF(sys, xTrial, yTrial, fTrial);
      rmsDaeEvalG(sys, xTrial, yTrial, gTrial);

      if (rmsDaeEvalTrapResNorm(sys, xTrial, yTrial, fTrial, gTrial, halfDt, 0 as ptr<f64>, 0 as ptr<f64>, trialMaxBox, trialL2Box)) {
        let trialMaxRes: f64 = trialMaxBox[0];
        let trialL2Sq: f64 = trialL2Box[0];
        if (trialL2Sq < bestL2Sq) {
          bestL2Sq = trialL2Sq;
          bestAlpha = alpha;
        }
        if (trialL2Sq < resL2Sq || trialMaxRes < maxRes || trialMaxRes < tol) {
          for (let i: i32 = 0; i < ns; i += 1) {
            sys.x[i] = xTrial[i];
          }
          for (let i: i32 = 0; i < na; i += 1) {
            sys.y[i] = yTrial[i];
          }
          accepted = true;
          break;
        }
      }
      lsScale *= 0.5;
    }

    if (!accepted) {
      if (bestL2Sq < 1.0e299) {
        for (let i: i32 = 0; i < ns; i += 1) {
          sys.x[i] += bestAlpha * sys.dzVec[i];
        }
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
    for (let i: i32 = 0; i < ns; i += 1) {
      sys.x[i] = sys.xPrev[i];
    }
    for (let i: i32 = 0; i < na; i += 1) {
      sys.y[i] = yPrev[i];
    }
  }
  sc.exit();
  return converged;
}

function rmsDaeApplyEventSpec(
  sys: ptr<RmsDaeSystem>,
  pool: ptr<ScratchPool>,
  evKind: i32,
  tgt: i32,
  rFaultPu: f64,
  xFaultPu: f64,
  deltaP: f64,
  deltaQ: f64
): bool {
  let pf: ptr<PowerFlowSolver> = sys.pf;
  let nb: i32 = sys.nBuses;

  if (evKind == 1) {
    // 3-phase bus fault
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
    pfBuildYbusKernel(pf, pool);
  } else if (evKind == 2) {
    // Clear bus fault
    if (tgt < 0 || tgt >= nb) return false;
    pf.gShuntPu[tgt] -= sys.busFaultG[tgt];
    pf.bShuntPu[tgt] -= sys.busFaultB[tgt];
    sys.busFaultG[tgt] = 0.0;
    sys.busFaultB[tgt] = 0.0;
    pfBuildYbusKernel(pf, pool);
  } else if (evKind == 3) {
    // Branch trip
    if (tgt < 0 || tgt >= pf.nBranches) return false;
    pf.status[tgt] = 0;
    pfBuildYbusKernel(pf, pool);
  } else if (evKind == 4) {
    // Generator trip
    if (tgt < 0 || tgt >= sys.nMachines) return false;
    sys.machOnline[tgt] = 0;
  } else if (evKind == 5) {
    // Bus load step (constant-impedance equivalent at current voltage)
    if (tgt < 0 || tgt >= nb) return false;
    let vCur: f64 = sys.y[nb + tgt];
    let vCur2: f64 = fmax(0.04, vCur * vCur);
    sys.busLoadG[tgt] += deltaP / vCur2;
    sys.busLoadB[tgt] -= deltaQ / vCur2;
  } else if (evKind == 6) {
    // IBR trip
    if (tgt < 0 || tgt >= sys.nIbrs) return false;
    sys.ibrOnline[tgt] = 0;
  } else if (evKind == 7) {
    // Dynamic load trip
    if (tgt < 0 || tgt >= sys.nDynLoads) return false;
    sys.loadOnline[tgt] = 0;
  } else if (evKind == 8) {
    // FACTS/HVDC trip
    if (tgt < 0 || tgt >= sys.nFacts) return false;
    sys.factsOnline[tgt] = 0;
  } else {
    return false;
  }

  // Solve g(x^-, y^+) = 0 in rectangular (Vr, Vi) coordinates via Norton linear solve + polar NR polish
  let dim: i32 = 2 * nb;
  let ok: bool = false;
  with (pool.scope()) {
    let hasCsr: bool = pf.yNnz > 0 && (pf.yRowPtr[nb] == pf.yNnz);
    let maxNnz: i32 = 4 * (pf.yNnz + nb) + 16;
    let aPtr: usize = pool.allocBytes(sizeof(CsrMatrix) as i32);
    let aMat: CsrMatrix = (aPtr as CsrMatrix);
    aMat.rows = dim;
    aMat.cols = dim;
    let rowPtr: ptr<i32> = pool.allocI32(dim + 1);
    let colIdx: ptr<i32> = pool.allocI32(maxNnz);
    let vals: ptr<f64> = pool.allocF64(maxNnz);
    aMat.rowPtr = rowPtr as usize;
    aMat.colIdx = colIdx as usize;
    aMat.valsPtr = vals as usize;

    let rhs: ptr<f64> = pool.allocF64(dim);
    let sol: ptr<f64> = pool.allocF64(dim);
    let yrrArr: ptr<f64> = pool.allocF64(nb);
    let yriArr: ptr<f64> = pool.allocF64(nb);
    let yirArr: ptr<f64> = pool.allocF64(nb);
    let yiiArr: ptr<f64> = pool.allocF64(nb);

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

        let sD: f64 = sinF64(delta);
        let cD: f64 = cosF64(delta);
        let id0: f64 = (ra * edp + xqp * eqp) * invDet;
        let iq0: f64 = (-xdp * edp + ra * eqp) * invDet;
        let sRatio: f64 = sys.machMbase[m] / pf.sbase;
        iNortR += sRatio * (id0 * sD + iq0 * cD);
        iNortI += sRatio * (-id0 * cD + iq0 * sD);

        // Y_nort = sRatio * R(delta) * Y_dq * R(delta)^T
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

    let nnz: i32 = 0;
    // Rows 0 .. nb-1 (real current balance)
    for (let i: i32 = 0; i < nb; i += 1) {
      rowPtr[i] = nnz;
      if (hasCsr) {
        let rs: i32 = pf.yRowPtr[i];
        let re: i32 = pf.yRowPtr[i + 1];
        let diagDone: bool = false;
        for (let idx: i32 = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx];
          if (!diagDone && k > i) {
            colIdx[nnz] = i; vals[nnz] = yrrArr[i]; nnz += 1;
            diagDone = true;
          }
          let g: f64 = pf.yG[idx];
          if (k == i) { g += yrrArr[i]; diagDone = true; }
          colIdx[nnz] = k; vals[nnz] = g; nnz += 1;
        }
        if (!diagDone) { colIdx[nnz] = i; vals[nnz] = yrrArr[i]; nnz += 1; }

        diagDone = false;
        for (let idx: i32 = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx];
          if (!diagDone && k > i) {
            colIdx[nnz] = nb + i; vals[nnz] = yriArr[i]; nnz += 1;
            diagDone = true;
          }
          let bVal: f64 = -pf.yB[idx];
          if (k == i) { bVal += yriArr[i]; diagDone = true; }
          colIdx[nnz] = nb + k; vals[nnz] = bVal; nnz += 1;
        }
        if (!diagDone) { colIdx[nnz] = nb + i; vals[nnz] = yriArr[i]; nnz += 1; }
      } else {
        for (let k: i32 = 0; k < nb; k += 1) {
          let g: f64 = pf.gBus[i * nb + k] + (yrrArr[i] if k == i else 0.0);
          if (k == i || fabs(g) > 1.0e-14) {
            colIdx[nnz] = k; vals[nnz] = g; nnz += 1;
          }
        }
        for (let k: i32 = 0; k < nb; k += 1) {
          let bVal: f64 = -pf.bBus[i * nb + k] + (yriArr[i] if k == i else 0.0);
          if (k == i || fabs(bVal) > 1.0e-14) {
            colIdx[nnz] = nb + k; vals[nnz] = bVal; nnz += 1;
          }
        }
      }
    }
    // Rows nb .. 2*nb-1 (imag current balance)
    for (let i: i32 = 0; i < nb; i += 1) {
      rowPtr[nb + i] = nnz;
      if (hasCsr) {
        let rs: i32 = pf.yRowPtr[i];
        let re: i32 = pf.yRowPtr[i + 1];
        let diagDone: bool = false;
        for (let idx: i32 = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx];
          if (!diagDone && k > i) {
            colIdx[nnz] = i; vals[nnz] = yirArr[i]; nnz += 1;
            diagDone = true;
          }
          let bVal: f64 = pf.yB[idx];
          if (k == i) { bVal += yirArr[i]; diagDone = true; }
          colIdx[nnz] = k; vals[nnz] = bVal; nnz += 1;
        }
        if (!diagDone) { colIdx[nnz] = i; vals[nnz] = yirArr[i]; nnz += 1; }

        diagDone = false;
        for (let idx: i32 = rs; idx < re; idx += 1) {
          let k: i32 = pf.yColIdx[idx];
          if (!diagDone && k > i) {
            colIdx[nnz] = nb + i; vals[nnz] = yiiArr[i]; nnz += 1;
            diagDone = true;
          }
          let g: f64 = pf.yG[idx];
          if (k == i) { g += yiiArr[i]; diagDone = true; }
          colIdx[nnz] = nb + k; vals[nnz] = g; nnz += 1;
        }
        if (!diagDone) { colIdx[nnz] = nb + i; vals[nnz] = yiiArr[i]; nnz += 1; }
      } else {
        for (let k: i32 = 0; k < nb; k += 1) {
          let bVal: f64 = pf.bBus[i * nb + k] + (yirArr[i] if k == i else 0.0);
          if (k == i || fabs(bVal) > 1.0e-14) {
            colIdx[nnz] = k; vals[nnz] = bVal; nnz += 1;
          }
        }
        for (let k: i32 = 0; k < nb; k += 1) {
          let g: f64 = pf.gBus[i * nb + k] + (yiiArr[i] if k == i else 0.0);
          if (k == i || fabs(g) > 1.0e-14) {
            colIdx[nnz] = nb + k; vals[nnz] = g; nnz += 1;
          }
        }
      }
    }
    rowPtr[dim] = nnz;
    aMat.nnz = nnz;

    ok = csrSolveLuF64(aPtr, rhs, sol);
    if (ok) {
      for (let i: i32 = 0; i < nb; i += 1) {
        let vr: f64 = sol[i];
        let vi: f64 = sol[nb + i];
        let vm: f64 = sqrtF64(vr * vr + vi * vi);
        if (vm < 1.0e-4) vm = 1.0e-4;
        sys.y[i] = atan2F64(vi, vr);
        sys.y[nb + i] = vm;
      }
      if (sys.nIbrs > 0 || sys.nDynLoads > 0 || sys.nFacts > 0) {
        let yBase: ptr<f64> = pool.allocF64(dim);
        let yCand: ptr<f64> = pool.allocF64(dim);
        let gCand: ptr<f64> = pool.allocF64(dim);
        for (let it: i32 = 0; it < 25; it += 1) {
          rmsDaeEvalG(sys, sys.x, sys.y, sys.gCur);
          let maxG: f64 = 0.0;
          let gL2Sq: f64 = 0.0;
          let gBad: bool = false;
          for (let i: i32 = 0; i < dim; i += 1) {
            let gv: f64 = sys.gCur[i];
            if (!isFiniteF64(gv)) {
              gBad = true;
              break;
            }
            rhs[i] = -gv;
            gL2Sq += gv * gv;
            let ag: f64 = fabs(gv);
            if (ag > maxG) maxG = ag;
          }
          if (gBad || maxG < 1.0e-11) break;
          let gNnz: i32 = 0;
          for (let i: i32 = 0; i < nb; i += 1) {
            rowPtr[i] = gNnz;
            gNnz = emitAlgJacobianRow(sys, i, 0, sys.x, sys.y, colIdx, vals, gNnz, true);
          }
          for (let i: i32 = 0; i < nb; i += 1) {
            rowPtr[nb + i] = gNnz;
            gNnz = emitAlgJacobianRow(sys, i, 1, sys.x, sys.y, colIdx, vals, gNnz, true);
          }
          rowPtr[dim] = gNnz;
          aMat.nnz = gNnz;
          if (!csrSolveLuF64(aPtr, rhs, sol)) break;
          for (let i: i32 = 0; i < dim; i += 1) {
            yBase[i] = sys.y[i];
          }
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
              if (!isFiniteF64(gv)) {
                candBad = true;
                break;
              }
              candL2Sq += gv * gv;
              let ag: f64 = fabs(gv);
              if (ag > candMaxG) candMaxG = ag;
            }
            if (!candBad && isFiniteF64(candL2Sq)) {
              if (candL2Sq < bestL2Sq) {
                bestL2Sq = candL2Sq;
                bestAlpha = alpha;
              }
              if (candL2Sq < gL2Sq || candMaxG < maxG || candMaxG < 1.0e-11) {
                for (let i: i32 = 0; i < dim; i += 1) {
                  sys.y[i] = yCand[i];
                }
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
  return ok;
}

/**
 * Applies discrete event `evIdx`, rebuilds Y_bus, and solves algebraic re-initialization
 * g(x^-, y^+) = 0 via exact Norton-equivalent network solve + polar NR polish.
 */
export function rmsDaeApplyEvent(sys: ptr<RmsDaeSystem>, pool: ptr<ScratchPool>, evIdx: i32): bool {
  if (evIdx < 0 || evIdx >= sys.nEvents) return false;
  let ev: ptr<RmsDaeEvent> = ((sys.events as usize) + ((evIdx * (sizeof(RmsDaeEvent) as i32)) as usize)) as ptr<RmsDaeEvent>;
  if (!rmsDaeApplyEventSpec(sys, pool, ev.kind, ev.targetIdx, ev.rFaultPu, ev.xFaultPu, ev.deltaP, ev.deltaQ)) {
    return false;
  }
  ev.applied = 1;
  return true;
}

@no_gc
function syncRelayAngles(sys: ptr<RmsDaeSystem>): void {
  let nb: i32 = sys.nBuses;
  for (let r: i32 = 0; r < sys.nRelays; r += 1) {
    let rb: i32 = sys.relayBus[r];
    if (rb >= 0 && rb < nb) {
      sys.relayPrevAngle[r] = sys.y[rb];
    }
  }
}

@no_gc
function evalRelayBusOmega(sys: ptr<RmsDaeSystem>, r: i32, h: f64): f64 {
  let b: i32 = sys.relayBus[r];
  let mStart: i32 = sys.busMachStart[b];
  let mEnd: i32 = sys.busMachStart[b + 1];
  for (let mp: i32 = mStart; mp < mEnd; mp += 1) {
    let m: i32 = sys.busMachList[mp];
    if (sys.machOnline[m] != 0) {
      return sys.x[sys.machStateOff[m] + 1];
    }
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
  if (dTh > 3.141592653589793) dTh -= MATH_TWO_PI;
  if (dTh < -3.141592653589793) dTh += MATH_TWO_PI;
  return 1.0 + (dTh / fmax(1.0e-6, h)) / sys.omegaBase;
}

/**
 * Runs exact event-aligned Implicit Trapezoidal integration from tNow to tEnd.
 * Evaluates protection relay pickup timers and trips target devices/branches via rmsDaeApplyEvent.
 * Returns number of trajectory points recorded (or -1 on solver failure).
 */
export function rmsDaeSetProbeBus(sys: ptr<RmsDaeSystem>, busIdx: i32): void {
  if ((sys as usize) != 0) {
    sys.probeBusIdx = busIdx;
  }
}

export function rmsDaeRun(
  sys: ptr<RmsDaeSystem>,
  pool: ptr<ScratchPool>,
  tEnd: f64,
  dt: f64,
  outT: ptr<f64>,
  outDelta0: ptr<f64>,
  outVm0: ptr<f64>,
  maxPts: i32
): i32 {
  if (dt <= 0.0 || tEnd < sys.tNow) return -1;

  // Apply any events already due at tNow before recording initial point
  for (let i: i32 = 0; i < sys.nEvents; i += 1) {
    let ev: ptr<RmsDaeEvent> = ((sys.events as usize) + ((i * (sizeof(RmsDaeEvent) as i32)) as usize)) as ptr<RmsDaeEvent>;
    if (ev.applied == 0 && ev.timeSec <= sys.tNow + 1.0e-12) {
      if (!rmsDaeApplyEvent(sys, pool, i)) return -1;
    }
  }
  syncRelayAngles(sys);

  let pBus: i32 = sys.probeBusIdx if (sys.probeBusIdx >= 0 && sys.probeBusIdx < sys.nBuses) else 0;
  let ptCount: i32 = 0;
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
      let ev: ptr<RmsDaeEvent> = ((sys.events as usize) + ((i * (sizeof(RmsDaeEvent) as i32)) as usize)) as ptr<RmsDaeEvent>;
      if (ev.applied == 0 && ev.timeSec > sys.tNow + 1.0e-12 && ev.timeSec < tNextTarget) {
        tNextTarget = ev.timeSec;
      }
    }
    let remToTarget: f64 = tNextTarget - sys.tNow;
    if (remToTarget <= 1.0e-12) break;
    let h: f64 = remToTarget if remToTarget < hCur else hCur;

    if (!rmsDaeStepTrap(sys, pool, h)) {
      hCur = h * 0.5;
      if (hCur < hMin - 1.0e-15) {
        return -1;
      }
      consecOk = 0;
      continue;
    }
    sys.tNow += h;
    if (fabs(sys.tNow - tNextTarget) <= 1.0e-14) {
      sys.tNow = tNextTarget;
    }
    consecOk += 1;
    if (consecOk >= 2 && hCur < dt) {
      hCur = fmin(dt, hCur * 1.5);
    }

    // Apply all events aligned at sys.tNow
    let hadEvent: bool = false;
    for (let i: i32 = 0; i < sys.nEvents; i += 1) {
      let ev: ptr<RmsDaeEvent> = ((sys.events as usize) + ((i * (sizeof(RmsDaeEvent) as i32)) as usize)) as ptr<RmsDaeEvent>;
      if (ev.applied == 0 && ev.timeSec <= sys.tNow + 1.0e-12) {
        if (!rmsDaeApplyEvent(sys, pool, i)) return -1;
        hadEvent = true;
      }
    }

    // Evaluate protection relays (accumulate pickup timers and trip when violated >= tPickup)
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
          let freqHz: f64 = (sys.omegaBase / MATH_TWO_PI) * omega;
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
            if (!rmsDaeApplyEvent(sys, pool, evIdx)) return -1;
          } else {
            if (!rmsDaeApplyEventSpec(sys, pool, sys.relayTargetKind[r], sys.relayTargetIdx[r], 0.0, 0.0, 0.0, 0.0)) {
              return -1;
            }
          }
          hadEvent = true;
        }
      } else {
        sys.relayTimer[r] = fmax(0.0, sys.relayTimer[r] - 5.0 * h);
      }
    }
    if (hadEvent) syncRelayAngles(sys);

    let isEnd: bool = sys.tNow >= tEnd - 1.0e-12;
    let remDtSteps: i32 = ((fmax(0.0, tEnd - sys.tNow) / dt) + 0.999999) as i32;
    let atSampleT: bool = sys.tNow + 1.0e-12 >= nextSampleT;
    if (atSampleT) {
      while (nextSampleT <= sys.tNow + 1.0e-12) {
        nextSampleT += dt;
      }
    }
    let alignedEvt: bool = hadEvent || fabs(sys.tNow - tNextTarget) <= 1.0e-12;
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

  return ptCount;
}

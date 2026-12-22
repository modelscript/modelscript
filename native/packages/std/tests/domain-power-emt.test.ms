// SPDX-License-Identifier: AGPL-3.0-or-later
// Test suite for EMT / Dynamics / Protection / Hybrid Co-Sim / Beyond power modules.

import { TAU, abs, cos, exp, sin } from "@modelscript/std/core/math";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import {
  ArcFlashResult,
  CsmfBlockKind,
  CsmfGraph,
  DirectionalMode,
  DistanceCharacteristic,
  DistanceZone,
  DistanceZoneSetting,
  ElectrodeConfig,
  EmtBranchKind,
  EmtMovState,
  EmtPowerFlowResult,
  EmtPowerFlowView,
  EmtRmsDaeView,
  EmtSatCoreState,
  EmtSolver,
  EmtSourceKind,
  Esst1aState,
  GenrouState,
  GensalState,
  HybridCosimState,
  HybridRmsEmtSystem,
  Ieee2800Cert,
  Ieeet1State,
  PllState,
  PpeCategory,
  ProtectionRelay,
  Pss2aState,
  Reeca1State,
  Regca1State,
  ReliabilityAnalyzer,
  ReliabilityIndices,
  Repca1State,
  Tgov1State,
  UlmPoleFilter,
  abcToDq0Kernel,
  csmfAddBlock,
  csmfConnect,
  csmfGraphNew,
  csmfStep,
  distanceZoneContains,
  dq0ToAbcKernel,
  emtAddBergeronLineKernel,
  emtAddCoupledRl3PhKernel,
  emtAdjustTapsAndShuntsKernel,
  emtFactorSystemDirectCsrKernel,
  emtFactorSystemKernel,
  emtFactorSystemSparseKernel,
  emtInitSteadyStateKernel,
  emtMovNew,
  emtPfAddBranch,
  emtPfSolveAcNr,
  emtPfViewNew,
  emtPfVoltageSensitivityDP,
  emtPfVoltageSensitivityDQ,
  emtRmsDaeAddBranch,
  emtRmsDaeAddEvent,
  emtRmsDaeInit,
  emtRmsDaeSetBusGen,
  emtRmsDaeSetBusLoad,
  emtRmsDaeViewNew,
  emtSatCoreNew,
  emtSetSwitchStateKernel,
  emtSolverNew,
  emtStampMovNewton,
  emtStampSatCore,
  emtStepKernel,
  esst1aStepKernel,
  genrouInitFromPowerFlow,
  genrouStepKernel,
  gensalStepKernel,
  hybridCosimStateNew,
  hybridCosimStepKernel,
  hybridRmsEmtInit,
  hybridRmsEmtNew,
  hybridRmsEmtRun,
  ieee1584ArcFlash,
  ieeet1StepKernel,
  pllStepKernel,
  protectionRelayNew,
  pss2aStepKernel,
  reeca1StepKernel,
  regca1StepKernel,
  reliabilityAnalyzerNew,
  repca1StepKernel,
  rmsMachineStepSingle,
  tgov1StepKernel,
  ulmPoleStepKernel,
  verifyIeee2800IntervalKernel,
} from "@modelscript/std/domain/power/emt-index";

// 1. RC charging response vs analytical + switch open/close triggering CDA
export function test_emt_rc_charging_and_switch_cda(): i32 {
  arenaInit(32);
  let dt: f64 = 1.0e-5;
  let rVal: f64 = 100.0;
  let cVal: f64 = 1.0e-5; // tau = 1 ms
  let vSrc: f64 = 10.0;

  let emt: EmtSolver = emtSolverNew(2, 4, 2, dt);
  emt.addSource(EmtSourceKind.Dc, 0, vSrc, 0.0, 0.0, 1.0e-3);
  emt.addBranch(EmtBranchKind.Resistor, 0, 1, rVal, 0.0, 0.0);
  emt.addBranch(EmtBranchKind.Capacitor, 1, -1, 0.0, 0.0, cVal);
  if (!emtFactorSystemKernel(emt)) return 1;

  let tau: f64 = rVal * cVal;
  for (let k: i32 = 0; k < 200; k += 1) {
    if (!emtStepKernel(emt)) return 2;
  }
  let vCap: f64 = emt.getNodeVoltage(1);
  let vExact: f64 = vSrc * (1.0 - exp(-emt.time / tau));
  if (abs(vCap - vExact) > 0.02) return 3;

  // Test switch opening with CDA damping
  let swEmt: EmtSolver = emtSolverNew(2, 4, 2, 5.0e-5);
  swEmt.addSource(EmtSourceKind.Dc, 0, 100.0, 0.0, 0.0, 0.1);
  let swId: i32 = swEmt.addSwitch(0, 1, 0.01, 1.0e8, true);
  swEmt.addBranch(EmtBranchKind.Resistor, 1, -1, 10.0, 0.0, 0.0);
  if (!swEmt.factorSystem()) return 4;
  if (!swEmt.step()) return 5;
  if (swEmt.getNodeVoltage(1) < 90.0) return 6;
  emtSetSwitchStateKernel(swEmt, swId, false);
  if (swEmt.cdaStepsLeft != 2) return 7;
  if (!swEmt.step()) return 8;
  if (swEmt.cdaStepsLeft != 0) return 9;
  if (abs(swEmt.getNodeVoltage(1)) > 1.0e-3) return 10;
  return 0;
}

// 2. Bergeron traveling-wave line propagation + dense vs sparse CSR LDL^T parity
export function test_emt_bergeron_and_sparse_csr(): i32 {
  arenaInit(32);
  let dt: f64 = 5.0e-5;
  let tauSec: f64 = 2.5e-4; // 5 steps

  let denseEmt: EmtSolver = emtSolverNew(2, 4, 2, dt);
  denseEmt.addSource(EmtSourceKind.Dc, 0, 100.0, 0.0, 0.0, 1.0);
  denseEmt.addBergeronLine(0, 1, 400.0, tauSec, 4.0);
  denseEmt.addBranch(EmtBranchKind.Resistor, 1, -1, 400.0, 0.0, 0.0);
  if (!denseEmt.factorSystem()) return 1;

  let csrEmt: EmtSolver = emtSolverNew(2, 4, 2, dt);
  csrEmt.addSource(EmtSourceKind.Dc, 0, 100.0, 0.0, 0.0, 1.0);
  csrEmt.addBergeronLine(0, 1, 400.0, tauSec, 4.0);
  csrEmt.addBranch(EmtBranchKind.Resistor, 1, -1, 400.0, 0.0, 0.0);
  if (!emtFactorSystemDirectCsrKernel(csrEmt)) return 2;

  for (let k: i32 = 0; k < 10; k += 1) {
    if (!denseEmt.step()) return 3;
    if (!csrEmt.step()) return 4;
    if (abs(denseEmt.getNodeVoltage(1) - csrEmt.getNodeVoltage(1)) > 1.0e-9) return 5;
    if (k < 3 && abs(denseEmt.getNodeVoltage(1)) > 1.0e-9) return 6;
  }
  if (denseEmt.getNodeVoltage(1) < 20.0) return 7;

  // Also test sparse-from-dense factorization path
  let spEmt: EmtSolver = emtSolverNew(2, 4, 2, dt);
  spEmt.addSource(EmtSourceKind.Dc, 0, 50.0, 0.0, 0.0, 1.0);
  spEmt.addBranch(EmtBranchKind.Resistor, 0, 1, 9.0, 0.0, 0.0);
  spEmt.addBranch(EmtBranchKind.Resistor, 1, -1, 10.0, 0.0, 0.0);
  if (!emtFactorSystemSparseKernel(spEmt)) return 8;
  if (!spEmt.step()) return 9;
  if (abs(spEmt.getNodeVoltage(1) - 25.0) > 1.0e-9) return 10;
  return 0;
}

// 3. Phasor-domain complex nodal steady-state initialization
export function test_emt_phasor_steady_state_init(): i32 {
  arenaInit(32);
  let dt: f64 = 1.0e-4;
  let freqHz: f64 = 60.0;
  let amp: f64 = 100.0;
  let rVal: f64 = 10.0;
  let lVal: f64 = 0.05;

  let emt: EmtSolver = emtSolverNew(2, 4, 2, dt);
  emt.addSource(EmtSourceKind.Cosine, 0, amp, freqHz, 0.0, 0.01);
  emt.addBranch(EmtBranchKind.SeriesRl, 0, 1, rVal, lVal, 0.0);
  emt.addBranch(EmtBranchKind.Resistor, 1, -1, 20.0, 0.0, 0.0);
  if (!emtInitSteadyStateKernel(emt, freqHz)) return 1;

  let omega: f64 = TAU * freqHz;
  let xL: f64 = omega * lVal;
  let rTot: f64 = rVal + 20.0 + 0.01;
  let zMagSq: f64 = rTot * rTot + xL * xL;
  let v1Re: f64 = emt.getNodeVoltage(1);
  let v1Expected: f64 = (amp * 20.0 * rTot) / zMagSq;
  if (abs(v1Re - v1Expected) > 0.2) return 3;

  // Step a full 60 Hz cycle and confirm amplitude stays bounded near steady state
  let peakV1: f64 = 0.0;
  for (let k: i32 = 0; k < 167; k += 1) {
    if (!emt.step()) return 4;
    let v: f64 = abs(emt.getNodeVoltage(1));
    if (v > peakV1) peakV1 = v;
  }
  if (peakV1 < 50.0 || peakV1 > 105.0) return 5;
  return 0;
}

// 4. CSMF control-block DAG + MOV arrester Newton linearization + saturable core
export function test_csmf_mov_and_satcore(): i32 {
  arenaInit(32);
  let g: CsmfGraph = csmfGraphNew(16);
  let cRef: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_CONST, 2.0, 0.0, 0.0, 0.0);
  let cMeas: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_CONST, 0.5, 0.0, 0.0, 0.0);
  let sumId: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_SUM, 1.0, -1.0, 0.0, 0.0);
  let gainId: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_GAIN, 4.0, 0.0, 0.0, 0.0);
  let piId: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_PI, 1.0, 10.0, -5.0, 5.0);
  let llId: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_LEAD_LAG, 1.0, 0.1, 0.05, 0.0);
  let cmpId: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_COMPARATOR, 3.0, 0.0, 1.0, 0.0);
  let faultId: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_TIMED_FAULT, 0.02, 0.05, 0.0, 0.0);
  let selId: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_SELECTOR, 0.0, 0.0, 0.0, 0.0);
  let limId: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_LIMITER, -2.0, 2.0, 0.0, 0.0);

  if (!csmfConnect(g, cRef, sumId, 0)) return 1;
  if (!csmfConnect(g, cMeas, sumId, 1)) return 2;
  if (!csmfConnect(g, sumId, gainId, 0)) return 3;
  if (!csmfConnect(g, sumId, piId, 0)) return 4;
  if (!csmfConnect(g, piId, llId, 0)) return 5;
  if (!csmfConnect(g, gainId, cmpId, 0)) return 6;
  if (!csmfConnect(g, cMeas, selId, 0)) return 7;
  if (!csmfConnect(g, cRef, selId, 1)) return 8;
  if (!csmfConnect(g, faultId, selId, 2)) return 9;
  if (!csmfConnect(g, gainId, limId, 0)) return 10;

  csmfStep(g, 0.0, 0.01);
  if (abs(g.getOutput(sumId) - 1.5) > 1.0e-12) return 11;
  if (abs(g.getOutput(gainId) - 6.0) > 1.0e-12) return 12;
  if (abs(g.getOutput(cmpId) - 1.0) > 1.0e-12) return 13;
  if (abs(g.getOutput(selId) - 0.5) > 1.0e-12) return 14;
  if (abs(g.getOutput(limId) - 2.0) > 1.0e-12) return 15;
  csmfStep(g, 0.03, 0.01);
  if (abs(g.getOutput(selId) - 2.0) > 1.0e-12) return 16;
  if (g.getOutput(llId) <= 0.0) return 17;

  // MOV nonlinear linearization & clamping continuation above 2*vRef
  let emt: EmtSolver = emtSolverNew(2, 4, 2, 5.0e-5);
  let brL: i32 = emt.addBranch(EmtBranchKind.Inductor, 0, -1, 0.0, 0.5, 0.0);
  let mov: EmtMovState = emtMovNew(0, -1, 1000.0, 100.0, 20.0);
  let gVal: f64 = 0.0;
  let iHist: f64 = 0.0;
  let iLow: f64 = 0.0;
  let iRef: f64 = 0.0;
  let iHigh: f64 = 0.0;
  unsafe {
    let gBuf: f64* = alloc(8usize) as f64*;
    let hBuf: f64* = alloc(8usize) as f64*;
    iLow = emtStampMovNewton(emt, mov, 500.0, gBuf, hBuf);
    iRef = emtStampMovNewton(emt, mov, 1000.0, gBuf, hBuf);
    iHigh = emtStampMovNewton(emt, mov, 2500.0, gBuf, hBuf);
    gVal = gBuf[0];
    iHist = hBuf[0];
  }
  if (abs(iRef - 100.0) > 1.0e-4) return 18;
  if (!(iLow < iRef && iRef < iHigh)) return 19;
  if (gVal <= 0.0 || iHist == 0.0) return 20;

  // Saturable core flux knee switching
  let core: EmtSatCoreState = emtSatCoreNew(brL, 0.01, 0.5, 0.05);
  unsafe {
    emt.vNode[0] = 500.0;
    emt.vPrev[0] = 500.0;
  }
  if (!emtStampSatCore(emt, core, 1.0e-4)) return 21;
  if (core.saturated != 1) return 22;
  unsafe {
    if (abs(emt.brL[brL] - 0.05) > 1.0e-9) return 23;
  }
  return 0;
}

// 5. RMS dynamic blocks, abc <-> dq0 round-trip, PLL, ULM, and 3-phase coupled RL
export function test_dynamics_and_transforms(): i32 {
  arenaInit(32);
  let g: GenrouState = new GenrouState();
  g.hSec = 3.5;
  g.dPu = 1.0;
  g.xd = 1.8;
  g.xq = 1.7;
  g.xdp = 0.3;
  g.xqp = 0.55;
  g.xdpp = 0.22;
  g.td0p = 6.0;
  g.tq0p = 0.5;
  let efd0: f64 = genrouInitFromPowerFlow(g, 1.02, 0.1, 0.8, 0.2);
  if (efd0 <= 0.5 || abs(g.omegaPu - 1.0) > 1.0e-12) return 1;

  let avr: Esst1aState = new Esst1aState();
  avr.ka = 50.0; avr.ta = 0.05; avr.vrMin = 0.0; avr.vrMax = 5.0; avr.vRef = 1.02; avr.efd = efd0;
  let gov: Tgov1State = new Tgov1State();
  gov.rDroop = 0.05; gov.t1 = 0.5; gov.t2 = 0.0; gov.t3 = 1.0; gov.vMax = 1.2; gov.vMin = 0.0;
  gov.pRef = 0.8; gov.valve = 0.8; gov.pm = 0.8;
  rmsMachineStepSingle(g, avr, gov, 1.02, 0.1, 0.005, TAU * 60.0);
  if (abs(g.omegaPu - 1.0) > 0.05) return 2;

  let pss: Pss2aState = new Pss2aState();
  pss.ks1 = 5.0; pss.tw1 = 5.0; pss.t1 = 0.2; pss.t2 = 0.05; pss.vsMax = 0.1; pss.vsMin = -0.1;
  let vs: f64 = pss2aStepKernel(pss, 0.01, 1.01);
  if (vs <= 0.0 || vs > 0.1) return 3;

  let reg: Regca1State = new Regca1State();
  reg.tg = 0.02; reg.iqrmax = 2.0; reg.iqrmin = -2.0; reg.ipCmd = 0.8; reg.iqCmd = 0.2;
  regca1StepKernel(reg, 0.01, 0.7);
  if (reg.ipOut <= 0.0 || reg.iqOut <= 0.0) return 4;

  let gs: GensalState = new GensalState();
  gs.hSec = 3.0; gs.dPu = 1.0; gs.xd = 1.5; gs.xq = 1.0; gs.xdp = 0.3; gs.td0p = 5.0;
  gs.omegaPu = 1.0; gs.eqp = 1.0;
  gensalStepKernel(gs, 0.01, TAU * 60.0, 0.5, 1.5, 0.2, 0.4, 1.0, 0.0);
  if (gs.pePu <= 0.0) return 5;

  let ree: Reeca1State = new Reeca1State();
  ree.kpq = 0.5; ree.kiq = 1.0; ree.pRef = 0.8; ree.qRef = 0.3;
  reeca1StepKernel(ree, 0.01, 1.0, 0.1);
  if (abs(ree.ipCmd - 0.8) > 1.0e-12 || ree.iqCmd <= 0.0) return 6;

  let iee: Ieeet1State = new Ieeet1State();
  iee.ka = 40.0; iee.ta = 0.05; iee.ke = 1.0; iee.te = 0.5; iee.vrMax = 4.0; iee.vrMin = -4.0;
  iee.vRef = 1.0;
  if (ieeet1StepKernel(iee, 0.01, 0.95) <= 0.0) return 7;

  let rep: Repca1State = new Repca1State();
  rep.kp = 1.0; rep.ki = 2.0; rep.vRef = 1.0; rep.qMax = 0.5; rep.qMin = -0.5;
  if (repca1StepKernel(rep, 0.01, 0.95) <= 0.0) return 8;

  let ulm: UlmPoleFilter = new UlmPoleFilter();
  ulm.alpha = 0.5; ulm.beta = 0.5; ulm.state = 0.0;
  let y1: f64 = ulmPoleStepKernel(ulm, 2.0);
  if (abs(y1 - 1.0) > 1.0e-12) return 9;

  // abc <-> dq0 round-trip
  let theta: f64 = 0.73;
  let va: f64 = 1.0 * cos(theta);
  let vb: f64 = 1.0 * cos(theta - 2.0943951023931953);
  let vc: f64 = 1.0 * cos(theta + 2.0943951023931953);
  unsafe {
    let dq0: f64* = alloc(24usize) as f64*;
    let abc: f64* = alloc(24usize) as f64*;
    abcToDq0Kernel(va, vb, vc, theta, dq0);
    if (abs(dq0[0] - 1.0) > 1.0e-10 || abs(dq0[1]) > 1.0e-10 || abs(dq0[2]) > 1.0e-10) return 10;
    dq0ToAbcKernel(dq0[0], dq0[1], dq0[2], theta, abc);
    if (abs(abc[0] - va) > 1.0e-10 || abs(abc[1] - vb) > 1.0e-10 || abs(abc[2] - vc) > 1.0e-10) return 11;
  }

  // PLL locks near 60 Hz
  let pll: PllState = new PllState();
  pll.kp = 60.0; pll.ki = 1800.0; pll.omegaNom = TAU * 60.0; pll.theta = 0.0; pll.freqHz = 60.0;
  let dtPll: f64 = 1.0e-4;
  for (let k: i32 = 0; k < 200; k += 1) {
    let t: f64 = (k as f64) * dtPll;
    let ang: f64 = TAU * 60.0 * t;
    pllStepKernel(
      pll, dtPll,
      cos(ang),
      cos(ang - 2.0943951023931953),
      cos(ang + 2.0943951023931953)
    );
  }
  if (abs(pll.freqHz - 60.0) > 1.0) return 12;

  // Decoupled shunt control & 3-phase coupled RL
  unsafe {
    let bType: i32* = alloc(12usize) as i32*;
    let vm: f64* = alloc(24usize) as f64*;
    let bSh: f64* = alloc(24usize) as f64*;
    bType[0] = 0; bType[1] = 2; bType[2] = 2;
    vm[0] = 1.0; vm[1] = 0.90; vm[2] = 1.10;
    if (!emtAdjustTapsAndShuntsKernel(3, bType, vm, bSh, 0.95, 1.05, 0.05)) return 13;
    if (abs(bSh[1] - 0.05) > 1.0e-12 || abs(bSh[2] + 0.05) > 1.0e-12) return 14;
  }

  let emt3: EmtSolver = emtSolverNew(6, 8, 1, 5.0e-5);
  emtAddCoupledRl3PhKernel(emt3, 0, 1, 2, 3, 4, 5, 1.0, 0.01, 0.002);
  if (emt3.nBranches != 5) return 15;
  return 0;
}

// 6. ProtectionRelay (Mho/Quad Zone 1/2/3) & IEEE 1584 Arc Flash
export function test_protection_and_arc_flash(): i32 {
  arenaInit(32);
  let relay: ProtectionRelay = protectionRelayNew(0.04);
  relay.setZone(DistanceZone.Zone1, DistanceCharacteristic.Mho, DirectionalMode.Forward, 8.0, 75.0, 0.0, 0.0);
  relay.setZone(DistanceZone.Zone2, DistanceCharacteristic.Quadrilateral, DirectionalMode.Forward, 12.0, 75.0, 4.0, 0.2);

  let z1: DistanceZoneSetting = relay.zone1;
  if (!z1.isInside(1.0, 4.0)) return 1;
  if (z1.isInside(1.0, -4.0)) return 2;
  if (!distanceZoneContains(relay.zone2, 2.5, 9.5)) return 3;

  // Instantaneous Zone1 trip
  if (!relay.stepPoint(0.01, 0.1, 1.0, 4.0)) return 4;
  if (!relay.tripped || relay.tripZone != DistanceZone.Zone1) return 5;
  if (abs(relay.clearingTimeSec - 0.14) > 1.0e-12) return 6;

  // Delayed Zone2 trip
  relay.reset();
  if (relay.stepPoint(0.1, 0.1, 2.5, 9.5)) return 7;
  if (!relay.stepPoint(0.15, 0.25, 2.5, 9.5)) return 8;
  if (relay.tripZone != DistanceZone.Zone2) return 9;

  // IEEE 1584 arc flash checks across electrode configs
  let afVcb: ArcFlashResult = ieee1584ArcFlash(0.48, 25.0, ElectrodeConfig.Vcb, 32.0, 455.0, 0.2);
  let afHcb: ArcFlashResult = ieee1584ArcFlash(0.48, 25.0, ElectrodeConfig.Hcb, 32.0, 455.0, 0.2);
  if (afVcb.arcingCurrentKa <= 0.0 || afVcb.arcingCurrentKa >= 25.0) return 10;
  if (abs(afVcb.reducedArcingCurrentKa - 0.85 * afVcb.arcingCurrentKa) > 1.0e-9) return 11;
  if (afHcb.incidentEnergyCalPerCm2 <= afVcb.incidentEnergyCalPerCm2) return 12;
  if (afVcb.arcFlashBoundaryMm <= 0.0 || abs(afVcb.arcFlashBoundaryInches * 25.4 - afVcb.arcFlashBoundaryMm) > 1.0e-6) return 13;
  if (afVcb.ppeCategory == PpeCategory.Cat1 && afVcb.incidentEnergyCalPerCm2 > 4.0) return 14;
  return 0;
}

// 7. ReliabilityAnalyzer radial feeder FMEA & IEEE 1366 indices
export function test_reliability_ieee1366(): i32 {
  arenaInit(32);
  let rel: ReliabilityAnalyzer = reliabilityAnalyzerNew(4, 3, 2, 0);
  rel.setBranch(0, 0, 1, 0.2, 0.5, 4.0, false, true, false, 0.75);
  rel.setBranch(1, 1, 2, 0.1, 0.2, 3.0, false, false, true, 0.5);
  rel.setBranch(2, 1, 3, 0.3, 0.4, 2.0, true, false, false, 0.5);
  rel.setLoadPoint(0, 2, 100.0, 500.0);
  rel.setLoadPoint(1, 3, 200.0, 1000.0);

  let idx: ReliabilityIndices = rel.evaluate();
  if (abs(idx.totalCustomers - 300.0) > 1.0e-9) return 1;
  if (abs(idx.totalLoadKw - 1500.0) > 1.0e-9) return 2;
  if (idx.saifi <= 0.0 || idx.saidi <= 0.0) return 3;
  if (abs(idx.caidi - idx.saidi / idx.saifi) > 1.0e-9) return 4;
  if (abs(idx.asai - (1.0 - idx.saidi / 8760.0)) > 1.0e-12) return 5;
  if (idx.maifi <= 0.0 || idx.eensMwh <= 0.0) return 6;
  return 0;
}

// 8. Hybrid RMS-EMT co-simulation coupler with load-step event
export function test_hybrid_rms_emt_cosim(): i32 {
  arenaInit(32);
  let rms: EmtRmsDaeView = emtRmsDaeViewNew(2, 4, 100.0, 60.0, 0);
  emtRmsDaeAddBranch(rms, 0, 1, 0.02, 0.10, 0.0);
  emtRmsDaeSetBusLoad(rms, 1, 0.5, 0.1);
  emtRmsDaeSetBusGen(rms, 1, 0.0, 0.0);
  emtRmsDaeAddEvent(rms, 0.02, 1, 0.5, 0.1);

  let initRes: f64 = emtRmsDaeInit(rms);
  if (initRes > 1.0e-6) return 1;

  let emt: EmtSolver = emtSolverNew(2, 4, 2, 1.0e-4);
  emt.addSource(EmtSourceKind.Cosine, 0, 100.0, 60.0, 0.0, 0.5);
  emt.addBranch(EmtBranchKind.SeriesRl, 0, 1, 5.0, 0.02, 0.0);
  emt.addBranch(EmtBranchKind.Resistor, 1, -1, 50.0, 0.0, 0.0);

  let hyb: HybridRmsEmtSystem = hybridRmsEmtNew(rms, emt, 1, 1, 0, 230.0, 0.005, 1.0e-4);
  let hInit: f64 = hybridRmsEmtInit(hyb);
  if (hInit > 1.0e-6) return 2;

  let nPts: i32 = 0;
  unsafe {
    let outT: f64* = alloc(32usize * 8usize) as f64*;
    let outVm: f64* = alloc(32usize * 8usize) as f64*;
    let outPk: f64* = alloc(32usize * 8usize) as f64*;
    nPts = hybridRmsEmtRun(hyb, 0.05, outT, outVm, outPk, 32);
    if (nPts < 10) return 3;
    // After the load step at t = 0.02, RMS voltage at bus 1 should drop
    if (outVm[nPts - 1] >= outVm[0]) return 4;
    if (outPk[nPts - 1] <= 10.0) return 5;
  }
  return 0;
}

// 9. Beyond kernels: voltage sensitivities, IEEE 2800 ride-through verifier, & EMT-phasor coupler
export function test_beyond_sensitivities_ieee2800_cosim(): i32 {
  arenaInit(32);
  let pf: EmtPowerFlowView = emtPfViewNew(2, 100.0, 0);
  emtPfAddBranch(pf, 0, 1, 0.02, 0.10, 0.0);
  unsafe {
    pf.pSpecMw[1] = -50.0;
    pf.qSpecMvar[1] = -20.0;
  }
  let res: EmtPowerFlowResult = emtPfSolveAcNr(pf, 1.0e-8, 30);
  if (!res.converged) return 1;

  let dVdP: f64 = emtPfVoltageSensitivityDP(pf, 1, 1.0);
  let dVdQ: f64 = emtPfVoltageSensitivityDQ(pf, 1, 1.0);
  if (dVdP <= 0.0 || dVdQ <= 0.0) return 2;
  if (dVdQ <= dVdP) return 3; // In inductive network (X/R = 5), voltage is more sensitive to Q than P

  let c0: Ieee2800Cert = verifyIeee2800IntervalKernel(0.95, 1.03, 59.8, 60.2, 10.0);
  let c1: Ieee2800Cert = verifyIeee2800IntervalKernel(0.65, 1.10, 58.0, 61.5, 0.8);
  let c2: Ieee2800Cert = verifyIeee2800IntervalKernel(0.40, 1.05, 59.0, 60.5, 0.5);
  if (!c0.compliant || c0.regimeCode != 0) return 4;
  if (!c1.compliant || c1.regimeCode != 1) return 5;
  if (c2.compliant || c2.regimeCode != 2) return 6;

  let emt: EmtSolver = emtSolverNew(2, 4, 2, 1.0e-4);
  emt.addSource(EmtSourceKind.Cosine, 0, 100.0, 60.0, 0.0, 0.5);
  emt.addBranch(EmtBranchKind.Resistor, 0, 1, 10.0, 0.0, 0.0);
  emt.addBranch(EmtBranchKind.Resistor, 1, -1, 100.0, 0.0, 0.0);
  if (!emt.factorSystem()) return 7;

  let cs: HybridCosimState = hybridCosimStateNew(1, 1, 0, 230.0);
  if (!hybridCosimStepKernel(cs, pf, emt, 10)) return 8;
  if (cs.lastPhasorVmPu < 0.8 || cs.lastPhasorVmPu > 1.1) return 9;
  if (abs(cs.lastEmtVoltageV) < 10.0) return 10;
  return 0;
}

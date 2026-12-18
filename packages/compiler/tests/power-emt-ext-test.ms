// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 PSCAD EMT Fidelity Verification Suite:
// 1. Phasor steady-state initialization (`emtInitSteadyStateKernel`)
// 2. CSMF DAG evaluation, PI convergence & `tfaultn` timed fault pulse
// 3. Nonlinear MOV arrester (`emtStampMovNewton`) & 2-slope saturable core (`emtStampSatCore`)
// 4. `pscadParsePscx` + `pscadSimulatePscx` / `pscadSimulatePscxEx` on `.pscx` + timed faults

import { host_print, host_read_file } from "../stage0/arena";
import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs, MATH_HALF_PI } from "../std/math/elementary";
import { stdBufDataPtr, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import {
  EmtBranchKind,
  EmtNodeId,
  EmtSolver,
  EmtSourceKind,
  emtAddBranchKernel,
  emtAddSourceKernel,
  emtFactorSystemKernel,
  emtSolverNew,
  emtStepKernel,
} from "../std/domain/power/power-systems";
import {
  CsmfBlockKind,
  CsmfGraph,
  EmtMovState,
  EmtSatCoreState,
  csmfAddBlock,
  csmfConnect,
  csmfGraphNew,
  csmfStep,
  emtInitSteadyStateKernel,
  emtStampMovNewton,
  emtStampSatCore,
} from "../std/domain/power/power-emt-ext";
import {
  PscadCircuit,
  pscadParsePscx,
  pscadSimulatePscx,
  pscadSimulatePscxEx,
} from "../languages/pscad/pscx-parser";

function unescapeLit(pool: ptr<ScratchPool>, p: ptr<u8>, outLen: ptr<i32>): usize {
  let buf: usize = pool.allocBytes(2048);
  let i: i32 = 0;
  let o: i32 = 0;
  while (load<u8>((p as usize) + (i as usize)) != (0u8) && o < 2040) {
    let c: u8 = load<u8>((p as usize) + (i as usize));
    if (c == 92) {
      let nxt: u8 = load<u8>((p as usize) + ((i + 1) as usize));
      if (nxt == 110) { store<u8>(buf + (o as usize), 10u8); o += 1; i += 2; continue; }
      if (nxt == 34) { store<u8>(buf + (o as usize), 34u8); o += 1; i += 2; continue; }
    }
    store<u8>(buf + (o as usize), c);
    o += 1;
    i += 1;
  }
  outLen[0] = o;
  return buf;
}

function cstrLen(p: ptr<u8>): i32 {
  let n: i32 = 0;
  while (load<u8>((p as usize) + (n as usize)) != (0u8)) n += 1;
  return n;
}

function readEitherPath(p1: ptr<u8>, p2: ptr<u8>, buf: usize, cap: i32): i32 {
  let n: i32 = host_read_file(p1 as usize, cstrLen(p1), buf, cap);
  if (n > 0) return n;
  return host_read_file(p2 as usize, cstrLen(p2), buf, cap);
}

export function main(): i32 {
  stdArenaInit(32);
  let pool: ptr<ScratchPool> = scratchPoolNew(4 * 1024 * 1024);

  // =========================================================================
  // 1. Verify emtInitSteadyStateKernel eliminates DC turn-on transient
  // =========================================================================
  let dt: f64 = 5.0e-5;
  let stepsPerCycle: i32 = 334; // ~1 cycle at 60 Hz

  let emtCold: ptr<EmtSolver> = emtSolverNew(pool, 1, 2, 1, dt);
  emtAddSourceKernel(emtCold, EmtSourceKind.Cosine, 0 as EmtNodeId, 100.0, 60.0, -MATH_HALF_PI, 0.5);
  emtAddBranchKernel(emtCold, EmtBranchKind.SeriesRl, 0 as EmtNodeId, (-1) as EmtNodeId, 2.0, 0.05, 0.0);
  let peakCold: f64 = 0.0;
  for (let i: i32 = 0; i < stepsPerCycle; i += 1) {
    if (!emtStepKernel(emtCold)) return 1;
    let ia: f64 = fabs(emtCold.brCurrent[0]);
    if (ia > peakCold) peakCold = ia;
  }

  let emtSteady: ptr<EmtSolver> = emtSolverNew(pool, 1, 2, 1, dt);
  emtAddSourceKernel(emtSteady, EmtSourceKind.Cosine, 0 as EmtNodeId, 100.0, 60.0, -MATH_HALF_PI, 0.5);
  emtAddBranchKernel(emtSteady, EmtBranchKind.SeriesRl, 0 as EmtNodeId, (-1) as EmtNodeId, 2.0, 0.05, 0.0);
  if (!emtInitSteadyStateKernel(emtSteady, pool, 60.0)) return 2;

  let peakCycle1: f64 = 0.0;
  for (let i: i32 = 0; i < stepsPerCycle; i += 1) {
    if (!emtStepKernel(emtSteady)) return 3;
    let ia: f64 = fabs(emtSteady.brCurrent[0]);
    if (ia > peakCycle1) peakCycle1 = ia;
  }
  let peakCycle2: f64 = 0.0;
  for (let i: i32 = 0; i < stepsPerCycle; i += 1) {
    if (!emtStepKernel(emtSteady)) return 4;
    let ia: f64 = fabs(emtSteady.brCurrent[0]);
    if (ia > peakCycle2) peakCycle2 = ia;
  }
  // Cold start has large DC offset (~9.5 A vs ~5.26 A steady peak); steady-state init stays within 2%
  if (peakCycle1 >= peakCold * 0.75) return 5;
  if (fabs(peakCycle1 - peakCycle2) / peakCycle2 > 0.02) return 6;

  // =========================================================================
  // 2. Verify CsmfGraph PI controller convergence & CSMF_TIMED_FAULT pulse
  // =========================================================================
  let g: ptr<CsmfGraph> = csmfGraphNew(pool, 32);
  let bRef: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_CONST, 10.0, 0.0, 0.0, 0.0);
  let bSum: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_SUM, 1.0, -1.0, 0.0, 0.0);
  let bPi: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_PI, 0.5, 25.0, -50.0, 50.0);
  let bLim: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_LIMITER, -20.0, 20.0, 0.0, 0.0);
  let bGain: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_GAIN, 1.0, 0.0, 0.0, 0.0);
  let bLag: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_LEAD_LAG, 1.0, 0.0, 0.01, 0.0);
  let bCmp: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_COMPARATOR, 5.0, 0.0, 1.0, 0.0);
  let bZero: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_CONST, 0.0, 0.0, 0.0, 0.0);
  let bHigh: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_CONST, 100.0, 0.0, 0.0, 0.0);
  let bFlt: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_TIMED_FAULT, 0.05, 0.02, 0.0, 0.0);
  let bSel: i32 = csmfAddBlock(g, CsmfBlockKind.CSMF_SELECTOR, 0.0, 0.0, 0.0, 0.0);

  if (!csmfConnect(g, bRef, bSum, 0)) return 7;
  if (!csmfConnect(g, bLag, bSum, 1)) return 8;
  if (!csmfConnect(g, bSum, bPi, 0)) return 9;
  if (!csmfConnect(g, bPi, bLim, 0)) return 10;
  if (!csmfConnect(g, bLim, bGain, 0)) return 11;
  if (!csmfConnect(g, bGain, bLag, 0)) return 12;
  if (!csmfConnect(g, bLag, bCmp, 0)) return 13;
  if (!csmfConnect(g, bZero, bSel, 0)) return 14;
  if (!csmfConnect(g, bHigh, bSel, 1)) return 15;
  if (!csmfConnect(g, bFlt, bSel, 2)) return 16;

  let csmfDt: f64 = 0.001;
  for (let s: i32 = 0; s < 1000; s += 1) {
    let t: f64 = (s as f64) * csmfDt;
    csmfStep(g, t, csmfDt);
    if (s == 20) {
      if (g.out[bFlt] != 0.0 || g.out[bSel] != 0.0) return 17;
    } else if (s == 50 || s == 65) {
      if (g.out[bFlt] != 1.0 || g.out[bSel] != 100.0) return 18;
    } else if (s == 70) {
      if (g.out[bFlt] != 0.0 || g.out[bSel] != 0.0) return 19;
    }
  }
  if (fabs(g.out[bLag] - 10.0) > 0.05) return 20;
  if (g.out[bCmp] != 1.0) return 21;

  // =========================================================================
  // 3. Verify emtStampMovNewton overvoltage clamping & emtStampSatCore
  // =========================================================================
  let mov: ptr<EmtMovState> = pool.allocBytes(sizeof(EmtMovState) as i32) as ptr<EmtMovState>;
  mov.nodeA = 0;
  mov.nodeB = -1;
  mov.vRef = 100000.0;
  mov.iRef = 100.0;
  mov.alpha = 20.0;
  mov.lastI = 0.0;

  let gMovOut: ptr<f64> = pool.allocF64(1);
  let iHistMovOut: ptr<f64> = pool.allocF64(1);

  // Below vRef: minimal leakage
  let iLow: f64 = emtStampMovNewton(0 as ptr<EmtSolver>, mov, 50000.0, gMovOut, iHistMovOut);
  if (iLow >= 0.1 || gMovOut[0] >= 1.0e-4) return 22;

  // Above vRef: strong clamping conductance + exact Norton identity g*v + iHist == i
  let vOver: f64 = 150000.0;
  let iHigh: f64 = emtStampMovNewton(0 as ptr<EmtSolver>, mov, vOver, gMovOut, iHistMovOut);
  if (iHigh <= 1.0e5 || gMovOut[0] <= 10.0 || mov.lastI != iHigh) return 23;
  if (fabs(gMovOut[0] * vOver + iHistMovOut[0] - iHigh) > 1.0e-3) return 24;

  // Closed-loop Newton clamping on EmtSolver (200 kV source with 50 Ohm Rint clamped near vRef)
  let emtMov: ptr<EmtSolver> = emtSolverNew(pool, 1, 2, 1, dt);
  emtAddSourceKernel(emtMov, EmtSourceKind.Dc, 0 as EmtNodeId, 200000.0, 0.0, 0.0, 50.0);
  let vClamp: f64 = 120000.0;
  let gSrc: f64 = emtMov.srcGInt[0];
  for (let iter: i32 = 0; iter < 20; iter += 1) {
    emtMov.rhsBuf[0] = gSrc * 200000.0;
    emtStampMovNewton(emtMov, mov, vClamp, gMovOut, iHistMovOut);
    vClamp = emtMov.rhsBuf[0] / (gSrc + gMovOut[0]);
  }
  if (vClamp >= 130000.0 || vClamp <= 95000.0) return 25;

  // 2-slope saturable transformer core flux tracking & inductance switching
  let emtSat: ptr<EmtSolver> = emtSolverNew(pool, 1, 2, 1, dt);
  emtAddSourceKernel(emtSat, EmtSourceKind.Cosine, 0 as EmtNodeId, 1000.0, 60.0, 0.0, 0.1);
  let satBr = emtAddBranchKernel(emtSat, EmtBranchKind.Inductor, 0 as EmtNodeId, (-1) as EmtNodeId, 0.0, 1.0, 0.0);
  let core: ptr<EmtSatCoreState> = pool.allocBytes(sizeof(EmtSatCoreState) as i32) as ptr<EmtSatCoreState>;
  core.brIdx = satBr as i32;
  core.fluxKnee = 1.5;
  core.lUnsat = 1.0;
  core.lSat = 0.02;
  core.fluxWb = 0.0;
  core.saturated = 0;

  if (!emtStepKernel(emtSat)) return 26;
  if (!emtStampSatCore(emtSat, core, dt)) return 27;
  if (core.saturated != 0 || fabs(emtSat.brL[0] - 1.0) > 1.0e-9) return 28;

  for (let s: i32 = 1; s < 100; s += 1) {
    if (!emtStepKernel(emtSat)) return 29;
    if (!emtStampSatCore(emtSat, core, dt)) return 30;
  }
  if (fabs(core.fluxWb) <= 1.5 || core.saturated != 1) return 31;
  if (fabs(emtSat.brL[0] - 0.02) > 1.0e-9 || fabs(emtSat.brCurrent[0]) <= 5.0) return 32;

  // =========================================================================
  // 4. Verify pscadParsePscx + pscadSimulatePscx / Ex on .pscx & timed faults
  // =========================================================================
  let fileCap: i32 = 65536;
  let fileBuf: usize = pool.allocBytes(fileCap);
  let sampleLen: i32 = readEitherPath(
    "tests/sample-emt.pscx" as ptr<u8>,
    "packages/compiler/tests/sample-emt.pscx" as ptr<u8>,
    fileBuf, fileCap
  );
  if (sampleLen <= 0) return 33;
  let sampleCirc: ptr<PscadCircuit> = pscadParsePscx(pool, fileBuf, sampleLen);
  if (sampleCirc.nNodes != 4 || sampleCirc.nBranches != 4 || sampleCirc.nSources != 1) return 34;
  let sampleEmt: ptr<EmtSolver> = pscadSimulatePscx(pool, sampleCirc, 5.0e-5, 200);
  if (sampleEmt.stepCount != 200 || ((sampleEmt.vNode[0] * 1000.0) as i32) != -80107) return 35;

  // Test real PSCAD example (three_phase_fault.pscx with tpflt)
  let exLen: i32 = readEitherPath(
    "../../languages/pscad/examples/02-three-phase-rlc-fault/three_phase_fault.pscx" as ptr<u8>,
    "languages/pscad/examples/02-three-phase-rlc-fault/three_phase_fault.pscx" as ptr<u8>,
    fileBuf, fileCap
  );
  if (exLen <= 0) return 36;
  let exCirc: ptr<PscadCircuit> = pscadParsePscx(pool, fileBuf, exLen);
  if (exCirc.nSources < 1 || exCirc.nBranches < 3) return 37;
  if (fabs(exCirc.faultTOn - 0.10) > 1.0e-6 || fabs(exCirc.faultTDur - 0.083) > 1.0e-6) return 38;
  let exEmt: ptr<EmtSolver> = pscadSimulatePscxEx(pool, exCirc, 5.0e-5, 100, true);
  if (exEmt.stepCount != 100) return 39;

  // Test tfaultn + tpflt timed fault open -> fault -> reopen sequence
  let lenBox: ptr<i32> = pool.allocI32(1);
  let fltXmlLit: ptr<u8> = "<project name=\"flt_test\"><schematic><User name=\"source_1\" from=\"0\" V=\"100.0\" f=\"60.0\" R=\"1.0\"/><User name=\"resistor\" from=\"0\" to=\"-1\" R=\"100.0\"/><User name=\"tpflt\" from=\"0\" to=\"-1\"><param name=\"RON\" value=\"0.01\"/><param name=\"ROFF\" value=\"1.0e6\"/></User><User name=\"tfaultn\"><param name=\"TF\" value=\"0.005\"/><param name=\"DF\" value=\"0.005\"/></User></schematic></project>" as ptr<u8>;
  let fltXml: usize = unescapeLit(pool, fltXmlLit, lenBox);
  let fltCirc: ptr<PscadCircuit> = pscadParsePscx(pool, fltXml, lenBox[0]);
  if (fabs(fltCirc.faultTOn - 0.005) > 1.0e-9 || fabs(fltCirc.faultTDur - 0.005) > 1.0e-9) return 40;
  let fb: i32 = fltCirc.faultBranchIdx;
  if (fb < 0 || fltCirc.brKind[fb] != 6) return 41;

  // Before fault (t = 0.004 < 0.005): switch open
  let emtPre: ptr<EmtSolver> = pscadSimulatePscx(pool, fltCirc, 5.0e-5, 80);
  if (emtPre.brClosed[fb] != 0) return 42;

  // During fault (t = 0.0075 in [0.005, 0.010)): switch closed & voltage sagged
  let emtDuring: ptr<EmtSolver> = pscadSimulatePscx(pool, fltCirc, 5.0e-5, 150);
  if (emtDuring.brClosed[fb] != 1 || fabs(emtDuring.vNode[0]) >= 5.0) return 43;

  // After fault cleared (t = 0.012 >= 0.010): switch reopened
  let emtPost: ptr<EmtSolver> = pscadSimulatePscx(pool, fltCirc, 5.0e-5, 240);
  if (emtPost.brClosed[fb] != 0) return 44;

  let msg: usize = stdBufNew(64);
  stdBufStr(msg, "power-emt-ext-test PASS\n" as ptr<u8>);
  host_print(stdBufDataPtr(msg), stdBufLen(msg));
  return 0;
}

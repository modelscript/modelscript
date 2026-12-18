// SPDX-License-Identifier: AGPL-3.0-or-later
// Item 5 Verification: End-to-End Hybrid RMS–EMT Co-Simulation Engine.
// Couples a 3-bus/2-gen RmsDaeSystem with an RLC+source EmtSolver pocket over 0.15s
// with a 3-phase fault at 0.04–0.08s, verifying flat steady state, sag tracking, and recovery.

import { host_print } from "../stage0/arena";
import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs, isFiniteF64 } from "../std/math/elementary";
import { stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import {
  BranchId,
  BusId,
  BusType,
  EmtBranchKind,
  EmtNodeId,
  EmtSolver,
  EmtSourceKind,
  PowerFlowResult,
  PowerFlowSolver,
  emtAddBranchKernel,
  emtAddSourceKernel,
  emtSolverNew,
  pfSolveAcNrKernel,
  powerFlowSolverNew,
} from "../std/domain/power/power-systems";
import {
  RmsDaeSystem,
  rmsDaeAddEvent,
  rmsDaeAddMachine,
  rmsDaeNew,
} from "../std/domain/power/power-rms-dae";
import {
  HybridRmsEmtSystem,
  hybridRmsEmtInit,
  hybridRmsEmtNew,
  hybridRmsEmtRun,
} from "../std/domain/power/power-hybrid-cosim";

function printScaled(label: ptr<u8>, val: f64, scale: f64): void {
  let buf: usize = stdBufNew(128);
  stdBufStr(buf, label);
  stdBufI32(buf, (val * scale) as i32);
  stdBufByte(buf, 10);
  host_print(stdBufDataPtr(buf), stdBufLen(buf));
}

function buildThreeBusGrid(pool: ptr<ScratchPool>): ptr<PowerFlowSolver> {
  let pf: ptr<PowerFlowSolver> = powerFlowSolverNew(pool, 3, 3, 100.0);
  pf.setBus(0 as BusId, BusType.Slack, 1.04, 0.0, 0.0, 0.0);
  pf.setBus(1 as BusId, BusType.Pv, 1.02, 0.0, 60.0, 0.0);
  pf.setBus(2 as BusId, BusType.Pq, 1.00, 0.0, -120.0, -35.0);

  pf.setBranch(0 as BranchId, 0 as BusId, 1 as BusId, 0.01, 0.08, 0.02, 200.0);
  pf.setBranch(1 as BranchId, 1 as BusId, 2 as BusId, 0.015, 0.10, 0.02, 200.0);
  pf.setBranch(2 as BranchId, 0 as BusId, 2 as BusId, 0.01, 0.09, 0.02, 200.0);
  pf.buildYbus(pool);
  return pf;
}

function buildTwoGenRms(pool: ptr<ScratchPool>, pf: ptr<PowerFlowSolver>): ptr<RmsDaeSystem> {
  let rms: ptr<RmsDaeSystem> = rmsDaeNew(pool, pf, 4, 8);
  rmsDaeAddMachine(
    rms, 0, 100.0, 4.0, 1.5,
    1.8, 1.7, 0.30, 0.50, 5.0, 0.6, 0.002,
    100.0, 0.02, 0.05, 0.4, 1.0
  );
  rmsDaeAddMachine(
    rms, 1, 100.0, 3.5, 1.2,
    1.7, 1.6, 0.28, 0.48, 4.5, 0.5, 0.002,
    100.0, 0.02, 0.05, 0.4, 1.0
  );
  return rms;
}

function buildRlcEmtPocket(pool: ptr<ScratchPool>, dtEmt: f64, outSrcIdx: ptr<i32>): ptr<EmtSolver> {
  // 2-node RLC + Norton boundary source pocket (230 kV nominal LL -> ~187 kV LN peak)
  let emt: ptr<EmtSolver> = emtSolverNew(pool, 2, 4, 1, dtEmt);
  outSrcIdx[0] = emtAddSourceKernel(emt, EmtSourceKind.Cosine, 0 as EmtNodeId, 187.0, 60.0, 0.0, 0.25);
  emtAddBranchKernel(emt, EmtBranchKind.SeriesRl, 0 as EmtNodeId, 1 as EmtNodeId, 5.0, 0.05, 0.0);
  emtAddBranchKernel(emt, EmtBranchKind.Resistor, 1 as EmtNodeId, (-1) as EmtNodeId, 500.0, 0.0, 0.0);
  emtAddBranchKernel(emt, EmtBranchKind.Capacitor, 1 as EmtNodeId, (-1) as EmtNodeId, 0.0, 0.0, 1.0e-6);
  return emt;
}

export function main(): i32 {
  stdArenaInit(32);
  let pool: ptr<ScratchPool> = scratchPoolNew(8 * 1024 * 1024);

  let pf: ptr<PowerFlowSolver> = buildThreeBusGrid(pool);
  let pfRes: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-12, 30);
  if (!pfRes.converged) return 1;

  let dtRms: f64 = 0.005;
  let dtEmt: f64 = 5.0e-5;
  let maxPts: i32 = 128;
  let outT: ptr<f64> = pool.allocF64(maxPts);
  let outRmsVm: ptr<f64> = pool.allocF64(maxPts);
  let outEmtPeakV: ptr<f64> = pool.allocF64(maxPts);
  let srcBox: ptr<i32> = pool.allocI32(1);

  // 1. Steady-state flat test (0.05s, no events)
  let rmsFlat: ptr<RmsDaeSystem> = buildTwoGenRms(pool, pf);
  let emtFlat: ptr<EmtSolver> = buildRlcEmtPocket(pool, dtEmt, srcBox);
  let hFlat: ptr<HybridRmsEmtSystem> = hybridRmsEmtNew(pool, rmsFlat, emtFlat, 2, 0, srcBox[0], 230.0, dtRms, dtEmt);
  if (hFlat.subSteps != 100) return 2;

  let initResFlat: f64 = hybridRmsEmtInit(hFlat, pool);
  if (!isFiniteF64(initResFlat) || initResFlat >= 1.0e-10) return 3;

  let nFlat: i32 = hybridRmsEmtRun(hFlat, pool, 0.05, outT, outRmsVm, outEmtPeakV, maxPts);
  if (nFlat < 11) return 4;
  let vm2Init: f64 = outRmsVm[0];
  let maxFlatDrift: f64 = 0.0;
  for (let i: i32 = 0; i < nFlat; i += 1) {
    let d: f64 = fabs(outRmsVm[i] - vm2Init);
    if (d > maxFlatDrift) maxFlatDrift = d;
  }
  if (!isFiniteF64(maxFlatDrift) || maxFlatDrift >= 1.0e-5) return 5;

  // 2. Coupled 0.15s fault test (fault on Bus 2 from 0.04s to 0.08s)
  let pf2: ptr<PowerFlowSolver> = buildThreeBusGrid(pool);
  let pfRes2: PowerFlowResult = pfSolveAcNrKernel(pf2, pool, 1.0e-12, 30);
  if (!pfRes2.converged) return 6;

  let rms: ptr<RmsDaeSystem> = buildTwoGenRms(pool, pf2);
  let emt: ptr<EmtSolver> = buildRlcEmtPocket(pool, dtEmt, srcBox);
  let hSys: ptr<HybridRmsEmtSystem> = hybridRmsEmtNew(pool, rms, emt, 2, 0, srcBox[0], 230.0, dtRms, dtEmt);

  if (rmsDaeAddEvent(rms, 1, 0.04, 2, 0.005, 0.02, 0.0, 0.0) < 0) return 7;
  if (rmsDaeAddEvent(rms, 2, 0.08, 2, 0.0, 0.0, 0.0, 0.0) < 0) return 8;

  let initRes: f64 = hybridRmsEmtInit(hSys, pool);
  if (!isFiniteF64(initRes) || initRes >= 1.0e-10) return 9;

  let nPts: i32 = hybridRmsEmtRun(hSys, pool, 0.15, outT, outRmsVm, outEmtPeakV, maxPts);
  if (nPts < 31) return 10;
  if (fabs(outT[nPts - 1] - 0.15) > 1.0e-9) return 11;
  if (emt.stepCount != 3000) return 12;

  let preVm: f64 = outRmsVm[0];
  let preEmtPeak: f64 = outEmtPeakV[0];
  let minRmsVm: f64 = 10.0;
  let minEmtPeak: f64 = 1.0e9;

  for (let i: i32 = 0; i < nPts; i += 1) {
    let t: f64 = outT[i];
    let vm: f64 = outRmsVm[i];
    let pk: f64 = outEmtPeakV[i];
    if (!isFiniteF64(vm) || !isFiniteF64(pk) || vm <= 0.0 || pk <= 0.0) return 13;
    if (t >= 0.045 - 1.0e-9 && t <= 0.080 + 1.0e-9) {
      if (vm < minRmsVm) minRmsVm = vm;
      if (pk < minEmtPeak) minEmtPeak = pk;
    }
  }

  let endVm: f64 = outRmsVm[nPts - 1];
  let endEmtPeak: f64 = outEmtPeakV[nPts - 1];

  // Verify fault sag & recovery on both RMS and EMT sides
  if (minRmsVm >= preVm - 0.25) return 14;
  if (minEmtPeak >= preEmtPeak * 0.70) return 15;
  if (endVm <= minRmsVm + 0.20 || endVm < 0.85) return 16;
  if (endEmtPeak <= minEmtPeak * 1.25) return 17;
  if (!isFiniteF64(hSys.lastEmtRmsV) || hSys.lastEmtRmsV <= 0.0) return 18;
  if (!isFiniteF64(hSys.lastFeedP) || !isFiniteF64(hSys.lastFeedQ) || hSys.lastFeedP <= 0.0) return 19;

  printScaled("initRes_1e12=" as ptr<u8>, initRes, 1.0e12);
  printScaled("flatDrift_1e12=" as ptr<u8>, maxFlatDrift, 1.0e12);
  printScaled("minRmsVm_mV=" as ptr<u8>, minRmsVm, 1000.0);
  printScaled("minEmtPeak_mV=" as ptr<u8>, minEmtPeak, 1000.0);
  printScaled("endRmsVm_mV=" as ptr<u8>, endVm, 1000.0);
  printScaled("endEmtPeak_mV=" as ptr<u8>, endEmtPeak, 1000.0);
  printScaled("lastFeedP_1e6=" as ptr<u8>, hSys.lastFeedP, 1.0e6);

  return 0;
}

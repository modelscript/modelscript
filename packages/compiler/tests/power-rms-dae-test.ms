// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1 Verification: Zero-GC Control Blocks + Simultaneous Implicit RMS DAE Solver + Event Engine.

import { host_print } from "../stage0/arena";
import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs, isFiniteF64 } from "../std/math/elementary";
import { stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import {
  PbOut,
  pbClamp,
  pbDeadband,
  pbExponentialSat,
  pbFirstOrderLag,
  pbLeadLag,
  pbNonWindupIntegrator,
  pbNonWindupLag,
  pbQuadraticSat,
  pbRateLimitedLag,
  pbWashout,
  pbWindupLag,
} from "../std/domain/power/power-blocks";
import {
  RmsDaeSystem,
  rmsDaeAddEvent,
  rmsDaeAddMachine,
  rmsDaeApplyEvent,
  rmsDaeEvalG,
  rmsDaeInitFromPowerFlow,
  rmsDaeNew,
  rmsDaeRun,
  rmsDaeSetMachineAvr,
  rmsDaeSetMachinePss,
  rmsDaeSetMachineSat,
} from "../std/domain/power/power-rms-dae";
import {
  BranchId,
  BusId,
  BusType,
  pfSolveAcNrKernel,
  PowerFlowResult,
  PowerFlowSolver,
  powerFlowSolverNew,
} from "../std/domain/power/power-systems";

function printScaled(label: ptr<u8>, val: f64, scale: f64): void {
  let buf: usize = stdBufNew(128);
  stdBufStr(buf, label);
  stdBufI32(buf, (val * scale) as i32);
  stdBufByte(buf, 10);
  host_print(stdBufDataPtr(buf), stdBufLen(buf));
}

function testControlBlocks(): i32 {
  // pbClamp
  if (fabs(pbClamp(1.5, -1.0, 1.0) - 1.0) > 1.0e-12) return 10;
  if (fabs(pbClamp(-2.0, -1.0, 1.0) - (-1.0)) > 1.0e-12) return 11;
  if (fabs(pbClamp(0.3, -1.0, 1.0) - 0.3) > 1.0e-12) return 12;

  // pbDeadband
  if (fabs(pbDeadband(0.02, -0.05, 0.05) - 0.0) > 1.0e-12) return 13;
  if (fabs(pbDeadband(0.12, -0.05, 0.05) - 0.07) > 1.0e-12) return 14;
  if (fabs(pbDeadband(-0.15, -0.05, 0.05) - (-0.10)) > 1.0e-12) return 15;

  // pbNonWindupLag: free region, upper clamp, lower clamp, unlatch, degenerate T
  let nwFree: PbOut = pbNonWindupLag(1.0, 0.5, 4.0, 0.5, -2.0, 2.0);
  if (nwFree.clamped != 0 || nwFree.algebraic != 0) return 16;
  if (fabs(nwFree.dx - 2.0) > 1.0e-12 || fabs(nwFree.y - 1.0) > 1.0e-12) return 17;

  let nwHi: PbOut = pbNonWindupLag(2.0, 1.0, 4.0, 0.5, -2.0, 2.0);
  if (nwHi.clamped != 1 || fabs(nwHi.dx) > 1.0e-12 || fabs(nwHi.y - 2.0) > 1.0e-12) return 18;

  let nwLo: PbOut = pbNonWindupLag(-2.0, -1.0, 4.0, 0.5, -2.0, 2.0);
  if (nwLo.clamped != -1 || fabs(nwLo.dx) > 1.0e-12 || fabs(nwLo.y - (-2.0)) > 1.0e-12) return 19;

  let nwUnlatch: PbOut = pbNonWindupLag(2.0, 0.25, 4.0, 0.5, -2.0, 2.0);
  if (nwUnlatch.clamped != 0 || fabs(nwUnlatch.dx - (-2.0)) > 1.0e-12) return 20;

  let nwAlg: PbOut = pbNonWindupLag(0.0, 1.0, 5.0, 0.0, -2.0, 2.0);
  if (nwAlg.algebraic != 1 || nwAlg.clamped != 1 || fabs(nwAlg.y - 2.0) > 1.0e-12) return 21;

  // pbLeadLag
  let ll: PbOut = pbLeadLag(0.4, 1.0, 0.3, 0.1);
  if (ll.algebraic != 0 || fabs(ll.dx - 6.0) > 1.0e-12) return 22;
  if (fabs(ll.y - 2.2) > 1.0e-12) return 23;

  let llAlg: PbOut = pbLeadLag(0.4, 1.0, 0.3, 1.0e-8);
  if (llAlg.algebraic != 1 || fabs(llAlg.y - 1.0) > 1.0e-12) return 24;

  // Remaining control blocks
  let fo: PbOut = pbFirstOrderLag(0.5, 1.0, 2.0, 0.5);
  if (fabs(fo.dx - 3.0) > 1.0e-12 || fabs(fo.y - 0.5) > 1.0e-12) return 25;

  let wl: PbOut = pbWindupLag(2.5, 1.0, 4.0, 0.5, -2.0, 2.0);
  if (wl.clamped != 1 || fabs(wl.y - 2.0) > 1.0e-12 || fabs(wl.dx - 3.0) > 1.0e-12) return 26;

  let nwi: PbOut = pbNonWindupIntegrator(1.0, -0.5, 2.0, 0.0, 1.0);
  if (nwi.clamped != 0 || fabs(nwi.dx - (-0.25)) > 1.0e-12) return 27;

  let wo: PbOut = pbWashout(0.2, 0.1, 5.0, 2.0);
  if (fabs(wo.y - 0.3) > 1.0e-12 || fabs(wo.dx - 0.15) > 1.0e-12) return 28;

  let rl: PbOut = pbRateLimitedLag(0.5, 1.5, 0.1, -2.0, 2.0, 0.0, 1.0);
  if (rl.clamped != 0 || fabs(rl.dx - 2.0) > 1.0e-12) return 29;

  let qSat: f64 = pbQuadraticSat(1.2, 1.0, 0.1, 1.2, 0.4);
  if (fabs(qSat - 0.4) > 1.0e-9) return 30;
  let eSat: f64 = pbExponentialSat(1.2, 1.0, 0.1, 1.2, 0.4);
  if (fabs(eSat - 0.4) > 1.0e-9) return 31;

  return 0;
}

function buildThreeBusSystem(pool: ptr<ScratchPool>): ptr<PowerFlowSolver> {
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

function testSparse35BusSystem(pool: ptr<ScratchPool>): i32 {
  // 35 buses, 35 ring+chord branches, 10 generators => dim = 10*7 + 2*35 = 140 > 64 (exercises csrSolveLuSparseF64)
  let nb: i32 = 35;
  let nbr: i32 = 38;
  let pf: ptr<PowerFlowSolver> = powerFlowSolverNew(pool, nb, nbr, 100.0);
  for (let i: i32 = 0; i < nb; i += 1) {
    if (i == 0) {
      pf.setBus(i as BusId, BusType.Slack, 1.04, 0.0, 0.0, 0.0);
    } else if (i < 10) {
      pf.setBus(i as BusId, BusType.Pv, 1.02, 0.0, 25.0, 0.0);
    } else {
      pf.setBus(i as BusId, BusType.Pq, 1.00, 0.0, -10.0, -3.0);
    }
  }
  for (let i: i32 = 0; i < nb; i += 1) {
    let nxt: i32 = (i + 1) % nb;
    pf.setBranch(i as BranchId, i as BusId, nxt as BusId, 0.01, 0.08, 0.01, 200.0);
  }
  pf.setBranch(35 as BranchId, 0 as BusId, 12 as BusId, 0.01, 0.09, 0.01, 200.0);
  pf.setBranch(36 as BranchId, 5 as BusId, 20 as BusId, 0.01, 0.09, 0.01, 200.0);
  pf.setBranch(37 as BranchId, 9 as BusId, 28 as BusId, 0.01, 0.09, 0.01, 200.0);
  pf.buildYbus(pool);
  let pfRes: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-11, 30);
  if (!pfRes.converged) return 60;

  let sys: ptr<RmsDaeSystem> = rmsDaeNew(pool, pf, 10, 4);
  for (let m: i32 = 0; m < 10; m += 1) {
    rmsDaeAddMachine(
      sys, m, 100.0, 4.0, 1.2,
      1.8, 1.7, 0.30, 0.50, 5.0, 0.6, 0.002,
      80.0, 0.02, 0.05, 0.4, 1.0
    );
  }
  let res0: f64 = rmsDaeInitFromPowerFlow(sys, pool);
  if (res0 >= 1.0e-10) return 61;

  rmsDaeAddEvent(sys, 1, 0.05, 15, 0.002, 0.01, 0.0, 0.0);
  rmsDaeAddEvent(sys, 2, 0.12, 15, 0.0, 0.0, 0.0, 0.0);
  let outT: ptr<f64> = pool.allocF64(64);
  let outD: ptr<f64> = pool.allocF64(64);
  let outV: ptr<f64> = pool.allocF64(64);
  let nPts: i32 = rmsDaeRun(sys, pool, 0.25, 0.01, outT, outD, outV, 64);
  if (nPts < 26) return 62;
  if (!isFiniteF64(outD[nPts - 1]) || !isFiniteF64(outV[nPts - 1])) return 63;
  return 0;
}

export function main(): i32 {
  stdArenaInit(32);
  let pool: ptr<ScratchPool> = scratchPoolNew(4 * 1024 * 1024);

  let cbRc: i32 = testControlBlocks();
  if (cbRc != 0) return cbRc;

  // 1. Solve 3-bus AC power flow
  let pf: ptr<PowerFlowSolver> = buildThreeBusSystem(pool);
  let pfRes: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-12, 30);
  if (!pfRes.converged) return 40;

  // 2. Build 2-gen RMS DAE system & initialize from power flow
  let sys: ptr<RmsDaeSystem> = rmsDaeNew(pool, pf, 4, 8);
  let m0: i32 = rmsDaeAddMachine(
    sys, 0, 100.0, 4.0, 1.5,
    1.8, 1.7, 0.30, 0.50, 5.0, 0.6, 0.002,
    100.0, 0.02, 0.05, 0.4, 1.0
  );
  let m1: i32 = rmsDaeAddMachine(
    sys, 1, 100.0, 3.5, 1.2,
    1.7, 1.6, 0.28, 0.48, 4.5, 0.5, 0.002,
    100.0, 0.02, 0.05, 0.4, 1.0
  );
  if (m0 != 0 || m1 != 1) return 41;
  rmsDaeSetMachinePss(sys, m0, 8.0, 5.0, 0.2, 0.05, -0.1, 0.1);
  rmsDaeSetMachineSat(sys, m1, 0.12, 0.08, 0.32);
  // Tight AVR limit on m1 so non-windup clamping engages during severe fault & unlatches after
  rmsDaeSetMachineAvr(sys, m1, 120.0, 0.02, -3.0, 3.0);

  let initRes: f64 = rmsDaeInitFromPowerFlow(sys, pool);
  if (!isFiniteF64(initRes) || initRes >= 1.0e-10) return 42;

  let delta0Init: f64 = sys.x[0];
  let vm0Init: f64 = sys.y[sys.nBuses];

  // 3. Flat run (0.2s, no events): verify equilibrium holds to < 1e-8
  let maxPts: i32 = 256;
  let outT: ptr<f64> = pool.allocF64(maxPts);
  let outDelta0: ptr<f64> = pool.allocF64(maxPts);
  let outVm0: ptr<f64> = pool.allocF64(maxPts);

  let nFlat: i32 = rmsDaeRun(sys, pool, 0.2, 0.01, outT, outDelta0, outVm0, maxPts);
  if (nFlat < 21) return 43;

  let maxFlatDrift: f64 = 0.0;
  for (let i: i32 = 0; i < nFlat; i += 1) {
    let d: f64 = fabs(outDelta0[i] - delta0Init);
    if (d > maxFlatDrift) maxFlatDrift = d;
  }
  if (!isFiniteF64(maxFlatDrift) || maxFlatDrift >= 1.0e-8) return 44;

  // 4. 3-phase bus fault on Bus 2 from t=0.1s to t=0.2s, simulate to tEnd=0.8s
  let initRes2: f64 = rmsDaeInitFromPowerFlow(sys, pool);
  if (initRes2 >= 1.0e-10) return 45;

  let evFault: i32 = rmsDaeAddEvent(sys, 1, 0.1, 2, 0.001, 0.005, 0.0, 0.0);
  let evClear: i32 = rmsDaeAddEvent(sys, 2, 0.2, 2, 0.0, 0.0, 0.0, 0.0);
  if (evFault < 0 || evClear < 0) return 46;

  let nFault: i32 = rmsDaeRun(sys, pool, 0.8, 0.005, outT, outDelta0, outVm0, maxPts);
  if (nFault < 160) return 47;
  if (fabs(outT[nFault - 1] - 0.8) > 1.0e-9) return 48;

  let minVmDuringFault: f64 = 10.0;
  let maxDeltaSwing: f64 = 0.0;
  for (let i: i32 = 0; i < nFault; i += 1) {
    let t: f64 = outT[i];
    let d: f64 = outDelta0[i];
    let v: f64 = outVm0[i];
    if (!isFiniteF64(d) || !isFiniteF64(v)) return 49;
    if (t > 0.1001 && t <= 0.2001) {
      if (v < minVmDuringFault) minVmDuringFault = v;
    }
    let swing: f64 = fabs(d - delta0Init);
    if (swing > maxDeltaSwing) maxDeltaSwing = swing;
  }

  if (minVmDuringFault >= vm0Init - 0.10) return 50;
  if (maxDeltaSwing < 0.02 || maxDeltaSwing > 3.0) return 51;
  let vmEnd: f64 = outVm0[nFault - 1];
  if (vmEnd < 0.90 || vmEnd > 1.15) return 52;

  // 5. Exercise branch trip (kind=3), load step (kind=5), and gen trip (kind=4)
  let evLoad: i32 = rmsDaeAddEvent(sys, 5, 0.85, 2, 0.0, 0.0, 0.15, 0.05);
  let evBrTrip: i32 = rmsDaeAddEvent(sys, 3, 0.90, 1, 0.0, 0.0, 0.0, 0.0);
  let evGenTrip: i32 = rmsDaeAddEvent(sys, 4, 0.95, 1, 0.0, 0.0, 0.0, 0.0);
  if (evLoad < 0 || evBrTrip < 0 || evGenTrip < 0) return 53;
  if (!rmsDaeApplyEvent(sys, pool, evLoad)) return 54;
  if (!rmsDaeApplyEvent(sys, pool, evBrTrip)) return 55;
  if (!rmsDaeApplyEvent(sys, pool, evGenTrip)) return 56;
  rmsDaeEvalG(sys, sys.x, sys.y, sys.gCur);
  let maxGPost: f64 = 0.0;
  for (let i: i32 = 0; i < sys.nAlg; i += 1) {
    let ag: f64 = fabs(sys.gCur[i]);
    if (ag > maxGPost) maxGPost = ag;
  }
  if (maxGPost >= 1.0e-10) return 57;

  // 6. Exercise >64-DOF sparse LU path (35-bus / 10-gen, dim=140)
  let spRc: i32 = testSparse35BusSystem(pool);
  if (spRc != 0) return spRc;

  printScaled("initRes_1e12=" as ptr<u8>, initRes, 1.0e12);
  printScaled("flatDrift_1e12=" as ptr<u8>, maxFlatDrift, 1.0e12);
  printScaled("minVmFault_mV=" as ptr<u8>, minVmDuringFault, 1000.0);
  printScaled("maxSwing_mrad=" as ptr<u8>, maxDeltaSwing, 1000.0);
  printScaled("vmEnd_mV=" as ptr<u8>, vmEnd, 1000.0);
  printScaled("postEventG_1e12=" as ptr<u8>, maxGPost, 1.0e12);

  return 0;
}

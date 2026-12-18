// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 Verification: Coupled IBR (GFL + GFM), Dynamic Load (CIM5), FACTS (SVSMO1),
// Protection Relay (VTGTPAT), and psseBuildRmsDae Modal Bridge Integration.

import { host_print } from "../stage0/arena";
import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs, isFiniteF64 } from "../std/math/elementary";
import { stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import { DyrModelKind } from "../std/domain/power/models/registry";
import { ModalAnalysisResult } from "../std/domain/power/power-modal";
import {
  RmsDaeSystem,
  rmsDaeAddDynLoad,
  rmsDaeAddEvent,
  rmsDaeAddFacts,
  rmsDaeAddIbr,
  rmsDaeAddMachine,
  rmsDaeAddRelay,
  rmsDaeEvalG,
  rmsDaeInitFromPowerFlow,
  rmsDaeNew,
  rmsDaeRun,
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
import { PsseRawCase } from "../languages/psse/raw-parser";
import { PsseDyrCase, psseParseDyr } from "../languages/psse/dyr-parser";
import { psseBuildRmsDae, psseComputeModalAnalysis } from "../languages/psse/rms-modal-bridge";

function printScaled(label: ptr<u8>, val: f64, scale: f64): void {
  let buf: usize = stdBufNew(128);
  stdBufStr(buf, label);
  stdBufI32(buf, (val * scale) as i32);
  stdBufByte(buf, 10);
  host_print(stdBufDataPtr(buf), stdBufLen(buf));
}

function unescapeLit(pool: ptr<ScratchPool>, p: ptr<u8>, outLen: ptr<i32>): usize {
  let buf: usize = pool.allocBytes(4096);
  let i: i32 = 0;
  let o: i32 = 0;
  while (load<u8>((p as usize) + (i as usize)) != (0u8) && o < 4080) {
    let c: u8 = load<u8>((p as usize) + (i as usize));
    if (c == 92) {
      let nxt: u8 = load<u8>((p as usize) + ((i + 1) as usize));
      if (nxt == 110) { store<u8>(buf + (o as usize), 10u8); o += 1; i += 2; continue; }
    }
    store<u8>(buf + (o as usize), c);
    o += 1;
    i += 1;
  }
  outLen[0] = o;
  return buf;
}

function buildFiveBusPf(pool: ptr<ScratchPool>): ptr<PowerFlowSolver> {
  let pf: ptr<PowerFlowSolver> = powerFlowSolverNew(pool, 5, 6, 100.0);
  pf.setBus(0 as BusId, BusType.Slack, 1.04, 0.0, 0.0, 0.0);
  pf.setBus(1 as BusId, BusType.Pv, 1.02, 0.0, 50.0, 0.0);
  pf.setBus(2 as BusId, BusType.Pv, 1.01, 0.0, 40.0, 0.0);
  pf.setBus(3 as BusId, BusType.Pq, 1.00, 0.0, -110.0, -35.0);
  pf.setBus(4 as BusId, BusType.Pq, 1.00, 0.0, -30.0, -10.0);

  pf.setBranch(0 as BranchId, 0 as BusId, 3 as BusId, 0.010, 0.08, 0.02, 200.0);
  pf.setBranch(1 as BranchId, 1 as BusId, 3 as BusId, 0.012, 0.09, 0.02, 200.0);
  pf.setBranch(2 as BranchId, 2 as BusId, 4 as BusId, 0.012, 0.09, 0.02, 200.0);
  pf.setBranch(3 as BranchId, 3 as BusId, 4 as BusId, 0.010, 0.07, 0.02, 200.0);
  pf.setBranch(4 as BranchId, 0 as BusId, 1 as BusId, 0.015, 0.10, 0.02, 200.0);
  pf.setBranch(5 as BranchId, 1 as BusId, 4 as BusId, 0.015, 0.10, 0.02, 200.0);
  pf.buildYbus(pool);
  return pf;
}

function buildFiveBusMixedSystem(pool: ptr<ScratchPool>, pf: ptr<PowerFlowSolver>): ptr<RmsDaeSystem> {
  let sys: ptr<RmsDaeSystem> = rmsDaeNew(pool, pf, 4, 16);
  // Bus 0: GENROU synchronous generator with AVR + GOV
  rmsDaeAddMachine(
    sys, 0, 100.0, 4.0, 1.5,
    1.8, 1.7, 0.30, 0.50, 5.0, 0.6, 0.002,
    100.0, 0.02, 0.05, 0.4, 1.0
  );
  // Bus 1: Grid-following IBR (REGC_A/REEC_A)
  rmsDaeAddIbr(
    sys, 1, DyrModelKind.REGC_A as i32,
    100.0, 1.3, 2.5, 0.04, 0.02, 0.05, 0.05, 2.0, 0.15
  );
  // Bus 2: Grid-forming IBR (REGFM_A1)
  rmsDaeAddIbr(
    sys, 2, DyrModelKind.REGFM_A1 as i32,
    100.0, 1.3, 0.0, 0.0, 0.02, 0.05, 0.05, 2.0, 0.15
  );
  // Bus 3: CIM5 induction motor dynamic load (100% motor)
  rmsDaeAddDynLoad(
    sys, 3, DyrModelKind.CIM5 as i32,
    0.0, 0.0, 1.0, 1.2, 0.015, 0.12, 2.0
  );
  // Bus 4: SVSMO1 SVC regulating Bus 4 voltage
  rmsDaeAddFacts(
    sys, 4, DyrModelKind.SVSMO1 as i32,
    0.0, 0.0, 40.0, 0.02, -1.0, 1.5
  );
  // Bus 1: VTGTPAT undervoltage relay targeting GFL IBR 0 (trip if V1 < 0.65 for 0.18s)
  rmsDaeAddRelay(
    sys, 1, DyrModelKind.VTGTPAT as i32,
    6, 0, 0.65, 1.25, 0.18
  );
  return sys;
}

function testPsseBridgeMixed(pool: ptr<ScratchPool>): i32 {
  let raw: ptr<PsseRawCase> = pool.allocBytes(sizeof(PsseRawCase) as i32) as ptr<PsseRawCase>;
  raw.sbase = 100.0;
  raw.nBuses = 5;
  raw.nBranches = 6;
  raw.busIds = pool.allocI32(5);
  raw.busTypes = pool.allocI32(5);
  raw.busVm = pool.allocF64(5);
  raw.busVaRad = pool.allocF64(5);
  raw.busPMw = pool.allocF64(5);
  raw.busQMvar = pool.allocF64(5);
  raw.busGShuntPu = pool.allocF64(5);
  raw.busBShuntPu = pool.allocF64(5);
  for (let i: i32 = 0; i < 5; i += 1) {
    raw.busIds[i] = i + 1;
    raw.busGShuntPu[i] = 0.0;
    raw.busBShuntPu[i] = 0.0;
    raw.busVaRad[i] = 0.0;
  }
  raw.busTypes[0] = 0; raw.busVm[0] = 1.04; raw.busPMw[0] = 0.0;    raw.busQMvar[0] = 0.0;
  raw.busTypes[1] = 1; raw.busVm[1] = 1.02; raw.busPMw[1] = 50.0;   raw.busQMvar[1] = 0.0;
  raw.busTypes[2] = 1; raw.busVm[2] = 1.01; raw.busPMw[2] = 40.0;   raw.busQMvar[2] = 0.0;
  raw.busTypes[3] = 2; raw.busVm[3] = 1.00; raw.busPMw[3] = -110.0; raw.busQMvar[3] = -35.0;
  raw.busTypes[4] = 2; raw.busVm[4] = 1.00; raw.busPMw[4] = -30.0;  raw.busQMvar[4] = -10.0;

  raw.brFrom = pool.allocI32(6);
  raw.brTo = pool.allocI32(6);
  raw.brR = pool.allocF64(6);
  raw.brX = pool.allocF64(6);
  raw.brB = pool.allocF64(6);
  raw.brTap = pool.allocF64(6);
  raw.brFrom[0] = 0; raw.brTo[0] = 3; raw.brR[0] = 0.010; raw.brX[0] = 0.08; raw.brB[0] = 0.02; raw.brTap[0] = 1.0;
  raw.brFrom[1] = 1; raw.brTo[1] = 3; raw.brR[1] = 0.012; raw.brX[1] = 0.09; raw.brB[1] = 0.02; raw.brTap[1] = 1.0;
  raw.brFrom[2] = 2; raw.brTo[2] = 4; raw.brR[2] = 0.012; raw.brX[2] = 0.09; raw.brB[2] = 0.02; raw.brTap[2] = 1.0;
  raw.brFrom[3] = 3; raw.brTo[3] = 4; raw.brR[3] = 0.010; raw.brX[3] = 0.07; raw.brB[3] = 0.02; raw.brTap[3] = 1.0;
  raw.brFrom[4] = 0; raw.brTo[4] = 1; raw.brR[4] = 0.015; raw.brX[4] = 0.10; raw.brB[4] = 0.02; raw.brTap[4] = 1.0;
  raw.brFrom[5] = 1; raw.brTo[5] = 4; raw.brR[5] = 0.015; raw.brX[5] = 0.10; raw.brB[5] = 0.02; raw.brTap[5] = 1.0;

  let dyrLit: ptr<u8> = "1 'GENROU' 1 5.0 0.035 0.6 0.05 4.0 1.5 1.8 1.7 0.3 0.5 0.2 0.12 0.0 0.0 /\n1 'ESST1A' 1 0.02 0.2 -0.2 1.0 1.0 0.0 0.0 100.0 0.02 5.0 -5.0 5.0 -5.0 0.05 0.0 1.0 /\n1 'TGOV1' 1 0.05 0.4 1.5 0.0 0.0 1.0 0.0 /\n2 'REGC_A' 1 0.02 10.0 0.9 0.4 1.22 1.2 0.8 0.4 -1.3 0.02 0.7 999.0 -999.0 0.7 /\n2 'REEC_A' 1 0.85 1.15 0.01 -0.04 0.04 2.5 1.05 -1.05 1.0 0.0 0.0 0.0 0.05 0.436 -0.436 1.1 0.9 0.0 0.1 0.0 40.0 0.0 0.02 99.0 -99.0 1.0 0.0 1.3 0.02 /\n3 'REGFM_A1' 1 0.05 0.05 0.02 0.02 0.01 0.15 1.3 2.0 /\n4 'CIM5' 1 0.01 0.1 3.0 0.015 0.12 0.05 0.1 1.2 2.0 /\n5 'SVSMO1' 1 0.01 40.0 0.1 0.5 0.02 1.5 -1.0 /\n2 'VTGTPAT' 1 0.65 1.25 0.13 0.05 /\n" as ptr<u8>;
  let lenBox: ptr<i32> = pool.allocI32(1);
  let dyrBuf: usize = unescapeLit(pool, dyrLit, lenBox);
  let dyr: ptr<PsseDyrCase> = psseParseDyr(pool, dyrBuf, lenBox[0]);

  let sysB: ptr<RmsDaeSystem> = psseBuildRmsDae(pool, raw, dyr);
  if (sysB.nMachines != 1 || sysB.nIbrs != 2 || sysB.nDynLoads != 1 || sysB.nFacts != 1 || sysB.nRelays != 1) {
    return 70;
  }
  let resB: f64 = rmsDaeInitFromPowerFlow(sysB, pool);
  if (!isFiniteF64(resB) || resB >= 1.0e-10) return 71;

  let mRes: ptr<ModalAnalysisResult> = psseComputeModalAnalysis(pool, sysB);
  if ((mRes as usize) == 0) return 72;
  if (mRes.nStates != sysB.nStates || mRes.nModes <= 0) return 73;
  return 0;
}

export function main(): i32 {
  stdArenaInit(32);
  let pool: ptr<ScratchPool> = scratchPoolNew(8 * 1024 * 1024);

  let pf: ptr<PowerFlowSolver> = buildFiveBusPf(pool);
  let pfRes: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-12, 30);
  if (!pfRes.converged) return 1;

  // 1. Initialize 5-bus coupled system
  let sys: ptr<RmsDaeSystem> = buildFiveBusMixedSystem(pool, pf);
  if (sys.nStates != 17) return 2;

  let initRes: f64 = rmsDaeInitFromPowerFlow(sys, pool);
  if (!isFiniteF64(initRes) || initRes >= 1.0e-10) return 3;

  let gflOff: i32 = sys.ibrStateOff[0];
  let gfmOff: i32 = sys.ibrStateOff[1];
  let motOff: i32 = sys.loadStateOff[0];
  let svcOff: i32 = sys.factsStateOff[0];

  let delta0Init: f64 = sys.x[0];
  let gflIp0: f64 = sys.x[gflOff + 0];
  let gflIq0: f64 = sys.x[gflOff + 1];
  let gfmDelta0: f64 = sys.x[gfmOff + 0];
  let slip0: f64 = sys.x[motOff];
  let svcB0: f64 = sys.x[svcOff];

  // 2. Flat run (0.2s, no events): verify equilibrium holds to < 1e-8 across all device types
  let maxPts: i32 = 256;
  let outT: ptr<f64> = pool.allocF64(maxPts);
  let outD0: ptr<f64> = pool.allocF64(maxPts);
  let outV0: ptr<f64> = pool.allocF64(maxPts);

  let nFlat: i32 = rmsDaeRun(sys, pool, 0.2, 0.01, outT, outD0, outV0, maxPts);
  if (nFlat < 21) return 4;

  let maxDrift: f64 = 0.0;
  for (let i: i32 = 0; i < nFlat; i += 1) {
    let d: f64 = fabs(outD0[i] - delta0Init);
    if (d > maxDrift) maxDrift = d;
  }
  let dIbr: f64 = fabs(sys.x[gflOff + 0] - gflIp0) + fabs(sys.x[gfmOff + 0] - gfmDelta0);
  let dMot: f64 = fabs(sys.x[motOff] - slip0);
  let dSvc: f64 = fabs(sys.x[svcOff] - svcB0);
  if (dIbr > maxDrift) maxDrift = dIbr;
  if (dMot > maxDrift) maxDrift = dMot;
  if (dSvc > maxDrift) maxDrift = dSvc;
  if (!isFiniteF64(maxDrift) || maxDrift >= 1.0e-8) return 5;

  // 3. Fault + clear ride-through on Bus 3 (0.05s to 0.15s < 0.18s relay pickup)
  let initRes2: f64 = rmsDaeInitFromPowerFlow(sys, pool);
  if (initRes2 >= 1.0e-10) return 6;

  rmsDaeAddEvent(sys, 1, 0.05, 3, 0.005, 0.02, 0.0, 0.0);
  rmsDaeAddEvent(sys, 2, 0.15, 3, 0.0, 0.0, 0.0, 0.0);

  let maxIqRide: f64 = gflIq0;
  let maxSvcB: f64 = svcB0;
  let maxSlip: f64 = slip0;
  let tCur: f64 = 0.0;
  while (tCur < 0.15 - 1.0e-9) {
    let tStepEnd: f64 = tCur + 0.01;
    let nSeg: i32 = rmsDaeRun(sys, pool, tStepEnd, 0.005, outT, outD0, outV0, 8);
    if (nSeg < 0) return 7;
    if (sys.x[gflOff + 1] > maxIqRide) maxIqRide = sys.x[gflOff + 1];
    if (sys.x[svcOff] > maxSvcB) maxSvcB = sys.x[svcOff];
    if (sys.x[motOff] > maxSlip) maxSlip = sys.x[motOff];
    tCur = sys.tNow;
  }
  let nPost: i32 = rmsDaeRun(sys, pool, 0.60, 0.005, outT, outD0, outV0, maxPts);
  if (nPost < 80) return 8;
  if (sys.relayTripped[0] != 0) return 9;
  if (maxIqRide <= gflIq0 + 0.15) return 10;
  if (maxSvcB <= svcB0 + 0.10) return 11;
  if (maxSlip <= slip0 + 0.001) return 12;
  let v3Post: f64 = sys.y[sys.nBuses + 3];
  if (!isFiniteF64(v3Post) || v3Post < 0.85 || v3Post > 1.15) return 13;

  // 4. Severe sustained low-voltage event at Bus 1 -> VTGTPAT relay pickup & IBR trip
  let sysTrip: ptr<RmsDaeSystem> = buildFiveBusMixedSystem(pool, pf);
  let initRes3: f64 = rmsDaeInitFromPowerFlow(sysTrip, pool);
  if (initRes3 >= 1.0e-10) return 14;

  rmsDaeAddEvent(sysTrip, 1, 0.05, 1, 0.002, 0.01, 0.0, 0.0);
  let nTripRun: i32 = rmsDaeRun(sysTrip, pool, 0.40, 0.005, outT, outD0, outV0, maxPts);
  if (nTripRun < 70) return 15;
  if (sysTrip.relayTripped[0] != 1) return 16;
  if (sysTrip.ibrOnline[0] != 0) return 17;

  rmsDaeEvalG(sysTrip, sysTrip.x, sysTrip.y, sysTrip.gCur);
  let maxGPostTrip: f64 = 0.0;
  for (let i: i32 = 0; i < sysTrip.nAlg; i += 1) {
    let ag: f64 = fabs(sysTrip.gCur[i]);
    if (ag > maxGPostTrip) maxGPostTrip = ag;
  }
  if (!isFiniteF64(maxGPostTrip) || maxGPostTrip >= 1.0e-8) return 18;

  // 5. Exercise psseBuildRmsDae + psseComputeModalAnalysis bridge on 5-bus mixed grid
  let bridgeRc: i32 = testPsseBridgeMixed(pool);
  if (bridgeRc != 0) return bridgeRc;

  printScaled("initRes_1e12=" as ptr<u8>, initRes, 1.0e12);
  printScaled("flatDrift_1e12=" as ptr<u8>, maxDrift, 1.0e12);
  printScaled("lvrtMaxIq_mPu=" as ptr<u8>, maxIqRide, 1000.0);
  printScaled("svcMaxB_mPu=" as ptr<u8>, maxSvcB, 1000.0);
  printScaled("motorMaxSlip_1e4=" as ptr<u8>, maxSlip, 10000.0);
  printScaled("v3Post_mV=" as ptr<u8>, v3Post, 1000.0);
  printScaled("postTripG_1e12=" as ptr<u8>, maxGPostTrip, 1.0e12);

  return 0;
}

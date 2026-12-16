// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Power-Systems Lowerer:
// Lowers ModelScript `table` / `connect` / `when` models into:
// - `PowerFlowSolver` (AC Newton-Raphson & DC Power Flow)
// - `EmtSolver` (Dommel companion-circuit EMT with switches & Bergeron lines)
// - `GenrouState` / `Esst1aState` / `Tgov1State` (RMS transient stability)

import { ScratchPool } from "../std/alloc/scratch-pool";
import { SymBlockHeader, SymNode, symLitEq, symStrEq } from "../dsl/sym";
import { MATH_PI } from "../std/math/elementary";
import {
  BranchId,
  BusId,
  BusType,
  EmtBranchId,
  EmtBranchKind,
  EmtNodeId,
  EmtSolver,
  EmtSourceKind,
  PowerFlowResult,
  PowerFlowSolver,
  emtAddBergeronLineKernel,
  emtAddBranchKernel,
  emtAddSourceKernel,
  emtAddSwitchKernel,
  emtSetSwitchStateKernel,
  emtSolverNew,
  emtStepKernel,
  pfSolveAcNrKernel,
  powerFlowSolverNew,
} from "../std/sci/power-systems";
import { tableGetF64, tableGetI32, tableLen } from "../std/data/table";

fn cstrEq(p: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (len != litLen) return false;
  for (let i: i32 = 0; i < len; i += 1) {
    if (load<u8>(p + (i as usize)) != load<u8>((lit as usize) + (i as usize))) return false;
  }
  return true;
}

export fn qtyScaleFactor(unitPtr: usize, unitLen: i32): f64 {
  if (cstrEq(unitPtr, unitLen, "kV" as ptr<u8>, 2)) return 1.0e3;
  if (cstrEq(unitPtr, unitLen, "MV" as ptr<u8>, 2)) return 1.0e6;
  if (cstrEq(unitPtr, unitLen, "mV" as ptr<u8>, 2)) return 1.0e-3;
  if (cstrEq(unitPtr, unitLen, "kA" as ptr<u8>, 2)) return 1.0e3;
  if (cstrEq(unitPtr, unitLen, "mA" as ptr<u8>, 2)) return 1.0e-3;
  if (cstrEq(unitPtr, unitLen, "us" as ptr<u8>, 2)) return 1.0e-6;
  if (cstrEq(unitPtr, unitLen, "ms" as ptr<u8>, 2)) return 1.0e-3;
  if (cstrEq(unitPtr, unitLen, "mOhm" as ptr<u8>, 4)) return 1.0e-3;
  if (cstrEq(unitPtr, unitLen, "kOhm" as ptr<u8>, 4)) return 1.0e3;
  if (cstrEq(unitPtr, unitLen, "MOhm" as ptr<u8>, 4)) return 1.0e6;
  if (cstrEq(unitPtr, unitLen, "mH" as ptr<u8>, 2)) return 1.0e-3;
  if (cstrEq(unitPtr, unitLen, "uH" as ptr<u8>, 2)) return 1.0e-6;
  if (cstrEq(unitPtr, unitLen, "uF" as ptr<u8>, 2)) return 1.0e-6;
  if (cstrEq(unitPtr, unitLen, "nF" as ptr<u8>, 2)) return 1.0e-9;
  if (cstrEq(unitPtr, unitLen, "deg" as ptr<u8>, 3)) return MATH_PI / 180.0;
  if (cstrEq(unitPtr, unitLen, "MVA" as ptr<u8>, 3)) return 1.0e6;
  if (cstrEq(unitPtr, unitLen, "kVA" as ptr<u8>, 3)) return 1.0e3;
  return 1.0;
}

// Lower SoA Bus & Branch tables (5 f64 cols per bus: [type, vm, vaRad, pMw, qMvar];
// 6 f64 cols per branch: [fromIdx, toIdx, rPu, xPu, bChgPu, tap]) into PowerFlowSolver.
export fn powerLowerTablesToPowerFlow(
  pool: ptr<ScratchPool>,
  nBuses: i32,
  busTypes: ptr<i32>,
  busVm: ptr<f64>,
  busVaRad: ptr<f64>,
  busPMw: ptr<f64>,
  busQMvar: ptr<f64>,
  nBranches: i32,
  brFrom: ptr<i32>,
  brTo: ptr<i32>,
  brR: ptr<f64>,
  brX: ptr<f64>,
  brB: ptr<f64>,
  brTap: ptr<f64>,
  sbase: f64
): ptr<PowerFlowSolver> {
  let pf: ptr<PowerFlowSolver> = powerFlowSolverNew(pool, nBuses, nBranches, sbase);
  for (let i: i32 = 0; i < nBuses; i += 1) {
    let btRaw: i32 = busTypes[i];
    let bt: BusType = btRaw == 0 ? BusType.Slack : (btRaw == 1 ? BusType.Pv : BusType.Pq);
    pf.setBus(i as BusId, bt, busVm[i], busVaRad[i], busPMw[i], busQMvar[i]);
  }
  for (let k: i32 = 0; k < nBranches; k += 1) {
    pf.setBranch(
      k as BranchId,
      brFrom[k] as BusId,
      brTo[k] as BusId,
      brR[k],
      brX[k],
      brB[k],
      9999.0
    );
    pf.setBranchTap(k as BranchId, brTap[k] > 0.0 ? brTap[k] : 1.0, 0.0);
  }
  pf.buildYbus(pool);
  return pf;
}

export fn powerSolveAcCase(
  pool: ptr<ScratchPool>,
  pf: ptr<PowerFlowSolver>,
  tol: f64,
  maxIter: i32
): PowerFlowResult {
  return pfSolveAcNrKernel(pf, pool, tol, maxIter);
}

// Lower SoA branch/source tables into EmtSolver
export fn powerLowerTablesToEmt(
  pool: ptr<ScratchPool>,
  nNodes: i32,
  nBranches: i32,
  brKind: ptr<i32>,
  brFrom: ptr<i32>,
  brTo: ptr<i32>,
  brR: ptr<f64>,
  brL: ptr<f64>,
  brC: ptr<f64>,
  nSources: i32,
  srcNode: ptr<i32>,
  srcAmp: ptr<f64>,
  srcFreqHz: ptr<f64>,
  srcPhaseRad: ptr<f64>,
  srcRInt: ptr<f64>,
  dt: f64
): ptr<EmtSolver> {
  let emt: ptr<EmtSolver> = emtSolverNew(pool, nNodes, nBranches > 0 ? nBranches : 1, nSources > 0 ? nSources : 1, dt);
  for (let b: i32 = 0; b < nBranches; b += 1) {
    let k: i32 = brKind[b];
    if (k == 6) {
      emtAddSwitchKernel(emt, brFrom[b] as EmtNodeId, brTo[b] as EmtNodeId, brR[b], 1.0e8, brL[b] > 0.5);
    } else if (k == 7) {
      emtAddBergeronLineKernel(emt, pool, brFrom[b] as EmtNodeId, brTo[b] as EmtNodeId, brL[b], brC[b], brR[b]);
    } else {
      let bk: EmtBranchKind = k == 0 ? EmtBranchKind.Resistor :
        (k == 1 ? EmtBranchKind.Inductor :
        (k == 2 ? EmtBranchKind.Capacitor :
        (k == 3 ? EmtBranchKind.SeriesRl :
        (k == 4 ? EmtBranchKind.SeriesRlc : EmtBranchKind.ParallelRlc))));
      emtAddBranchKernel(emt, bk, brFrom[b] as EmtNodeId, brTo[b] as EmtNodeId, brR[b], brL[b], brC[b]);
    }
  }
  for (let s: i32 = 0; s < nSources; s += 1) {
    let sk: EmtSourceKind = srcFreqHz[s] > 0.0 ? EmtSourceKind.Cosine : EmtSourceKind.Dc;
    emtAddSourceKernel(emt, sk, srcNode[s] as EmtNodeId, srcAmp[s], srcFreqHz[s], srcPhaseRad[s], srcRInt[s]);
  }
  return emt;
}

fn evalSymScalar(nodePtr: usize): f64 {
  if (nodePtr == 0) return 0.0;
  let n: SymNode = changetype<SymNode>(nodePtr);
  if (n.kind == 42) return n.floatVal;
  if (n.kind == 30) return n.intVal as f64;
  if (n.kind == 34 && n.op == 51) return -evalSymScalar(n.leftPtr);
  if (n.kind == 37 && symLitEq(n.namePtr, n.nameLen, "__qty" as usize) && n.leftPtr != 0) {
    let a0: SymNode = changetype<SymNode>(n.leftPtr);
    let v: f64 = evalSymScalar(n.leftPtr);
    if (a0.nextPtr != 0) {
      let u: SymNode = changetype<SymNode>(a0.nextPtr);
      if (symLitEq(u.namePtr, u.nameLen, "j" as usize)) return 0.0;
      v *= qtyScaleFactor(u.namePtr, u.nameLen);
    }
    return v;
  }
  if (n.kind == 35) {
    let l: f64 = evalSymScalar(n.leftPtr);
    let r: f64 = evalSymScalar(n.rightPtr);
    if (n.op == 50) return l + r;
    if (n.op == 51) return l - r;
    if (n.op == 52) return l * r;
    if (n.op == 53 && r != 0.0) return l / r;
  }
  if (n.kind == 33) {
    if (symLitEq(n.namePtr, n.nameLen, "Slack" as usize)) return 0.0;
    if (symLitEq(n.namePtr, n.nameLen, "PV" as usize)) return 1.0;
    if (symLitEq(n.namePtr, n.nameLen, "PQ" as usize)) return 2.0;
  }
  return 0.0;
}

// Extract imaginary (j) part of complex impedance expressions like `0.01 + 0.1j`.
export fn evalSymImag(nodePtr: usize): f64 {
  if (nodePtr == 0) return 0.0;
  let n: SymNode = changetype<SymNode>(nodePtr);
  if (n.kind == 34 && n.op == 51) return -evalSymImag(n.leftPtr);
  if (n.kind == 35) {
    let l: f64 = evalSymImag(n.leftPtr);
    let r: f64 = evalSymImag(n.rightPtr);
    if (n.op == 50) return l + r;
    if (n.op == 51) return l - r;
  }
  if (n.kind == 37 && symLitEq(n.namePtr, n.nameLen, "__qty" as usize) && n.leftPtr != 0) {
    let a0: SymNode = changetype<SymNode>(n.leftPtr);
    if (a0.nextPtr != 0) {
      let u: SymNode = changetype<SymNode>(a0.nextPtr);
      if (symLitEq(u.namePtr, u.nameLen, "j" as usize)) {
        return evalSymScalar(n.leftPtr);
      }
    }
  }
  return 0.0;
}

// Extract scheduled `when (t >= tSwitch) { ... }` event times from __ms_sym_ptr.
export fn powerExtractWhenSwitchTimes(
  symPtr: usize,
  symCount: i32,
  entNamePtr: usize,
  entNameLen: i32,
  outTimesSec: ptr<f64>,
  maxEvents: i32
): i32 {
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < symCount && cnt < maxEvents; i += 1) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(symPtr + ((i * 24) as usize));
    if (!symStrEq(hdr.entPtr, hdr.entLen, entNamePtr, entNameLen)) continue;
    let cur: usize = hdr.firstExpr;
    while (cur != 0 && cnt < maxEvents) {
      let sn: SymNode = changetype<SymNode>(cur);
      // NK_IF (when lowered to conditional) with binary comparison `t >= tSwitch`
      if (sn.kind == 36 && sn.leftPtr != 0) {
        let cond: SymNode = changetype<SymNode>(sn.leftPtr);
        if (cond.kind == 35 && cond.rightPtr != 0) {
          outTimesSec[cnt] = evalSymScalar(cond.rightPtr);
          cnt += 1;
        }
      }
      cur = sn.nextPtr;
    }
  }
  return cnt;
}

// Run EmtSolver for `nSteps` while automatically triggering `when (t >= tSwitch)` breaker opens.
export fn powerSimulateSymEmtCase(
  pool: ptr<ScratchPool>,
  symPtr: usize,
  symCount: i32,
  entNamePtr: usize,
  entNameLen: i32,
  emt: ptr<EmtSolver>,
  switchBr: EmtBranchId,
  nSteps: i32
): i32 {
  let maxEv: i32 = 32;
  let evTimes: ptr<f64> = pool.allocF64(maxEv);
  let nEv: i32 = powerExtractWhenSwitchTimes(symPtr, symCount, entNamePtr, entNameLen, evTimes, maxEv);
  let nextEv: i32 = 0;
  for (let s: i32 = 0; s < nSteps; s += 1) {
    while (nextEv < nEv && emt.time >= evTimes[nextEv]) {
      emtSetSwitchStateKernel(emt, switchBr, false);
      nextEv += 1;
    }
    if (!emtStepKernel(emt)) return s;
  }
  return nSteps;
}

fn findSymBusIdx(busIds: ptr<i32>, nBuses: i32, id: i32): i32 {
  for (let b: i32 = 0; b < nBuses; b += 1) {
    if (busIds[b] == id) return b;
  }
  return -1;
}

// Lower AST `table Bus(...)` and `table Branch(...)` from __ms_sym_ptr directly into PowerFlowSolver.
@unsafe
export fn powerLowerSymTablesToPowerFlow(
  pool: ptr<ScratchPool>,
  symPtr: usize,
  symCount: i32,
  entNamePtr: usize,
  entNameLen: i32,
  sbase: f64
): ptr<PowerFlowSolver> {
  let maxB: i32 = 16384;
  let maxBr: i32 = 32768;
  let busIds: ptr<i32> = pool.allocI32(maxB);
  let busTypes: ptr<i32> = pool.allocI32(maxB);
  let busVm: ptr<f64> = pool.allocF64(maxB);
  let busVa: ptr<f64> = pool.allocF64(maxB);
  let busP: ptr<f64> = pool.allocF64(maxB);
  let busQ: ptr<f64> = pool.allocF64(maxB);
  let nBuses: i32 = 0;

  let brFrom: ptr<i32> = pool.allocI32(maxBr);
  let brTo: ptr<i32> = pool.allocI32(maxBr);
  let brR: ptr<f64> = pool.allocF64(maxBr);
  let brX: ptr<f64> = pool.allocF64(maxBr);
  let brB: ptr<f64> = pool.allocF64(maxBr);
  let brTap: ptr<f64> = pool.allocF64(maxBr);
  let nBranches: i32 = 0;

  for (let i: i32 = 0; i < symCount; i += 1) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(symPtr + ((i * 24) as usize));
    if (!symStrEq(hdr.entPtr, hdr.entLen, entNamePtr, entNameLen)) continue;
    if (!symLitEq(hdr.blkPtr, hdr.blkLen, "table" as usize)) continue;
    let typePtr: usize = hdr.firstExpr;
    if (typePtr == 0) continue;
    let typeN: SymNode = changetype<SymNode>(typePtr);
    let colsPtr: usize = typeN.nextPtr;
    if (colsPtr == 0) continue;
    let rowPtr: usize = changetype<SymNode>(colsPtr).nextPtr;

    if (symLitEq(typeN.namePtr, typeN.nameLen, "Bus" as usize)) {
      while (rowPtr != 0 && nBuses < maxB) {
        let rn: SymNode = changetype<SymNode>(rowPtr);
        let c0: usize = rn.leftPtr;
        let c1: usize = c0 != 0 ? changetype<SymNode>(c0).nextPtr : 0;
        let c2: usize = c1 != 0 ? changetype<SymNode>(c1).nextPtr : 0;
        let c3: usize = c2 != 0 ? changetype<SymNode>(c2).nextPtr : 0;
        let c4: usize = c3 != 0 ? changetype<SymNode>(c3).nextPtr : 0;
        let c5: usize = c4 != 0 ? changetype<SymNode>(c4).nextPtr : 0;
        let c6: usize = c5 != 0 ? changetype<SymNode>(c5).nextPtr : 0;
        busIds[nBuses] = evalSymScalar(c0) as i32;
        // Columns: (id, kv, kind, vm, va[, p_mw, q_mvar])
        busTypes[nBuses] = evalSymScalar(c2) as i32;
        busVm[nBuses] = c3 != 0 ? evalSymScalar(c3) : 1.0;
        busVa[nBuses] = c4 != 0 ? evalSymScalar(c4) : 0.0;
        busP[nBuses] = c5 != 0 ? evalSymScalar(c5) : 0.0;
        busQ[nBuses] = c6 != 0 ? evalSymScalar(c6) : 0.0;
        nBuses += 1;
        rowPtr = rn.nextPtr;
      }
    } else if (symLitEq(typeN.namePtr, typeN.nameLen, "Branch" as usize)) {
      while (rowPtr != 0 && nBranches < maxBr) {
        let rn: SymNode = changetype<SymNode>(rowPtr);
        let c0: usize = rn.leftPtr;
        let c1: usize = c0 != 0 ? changetype<SymNode>(c0).nextPtr : 0;
        let c2: usize = c1 != 0 ? changetype<SymNode>(c1).nextPtr : 0;
        let c3: usize = c2 != 0 ? changetype<SymNode>(c2).nextPtr : 0;
        let c4: usize = c3 != 0 ? changetype<SymNode>(c3).nextPtr : 0;
        let c5: usize = c4 != 0 ? changetype<SymNode>(c4).nextPtr : 0;
        let fid: i32 = evalSymScalar(c0) as i32;
        let tid: i32 = evalSymScalar(c1) as i32;
        let fIdx: i32 = findSymBusIdx(busIds, nBuses, fid);
        let tIdx: i32 = findSymBusIdx(busIds, nBuses, tid);
        if (fIdx >= 0 && tIdx >= 0) {
          brFrom[nBranches] = fIdx;
          brTo[nBranches] = tIdx;
          brR[nBranches] = evalSymScalar(c2);
          brX[nBranches] = evalSymScalar(c3);
          brB[nBranches] = c4 != 0 ? evalSymScalar(c4) : 0.0;
          brTap[nBranches] = c5 != 0 ? evalSymScalar(c5) : 1.0;
          nBranches += 1;
        }
        rowPtr = rn.nextPtr;
      }
    }
  }
  return powerLowerTablesToPowerFlow(
    pool, nBuses, busTypes, busVm, busVa, busP, busQ,
    nBranches, brFrom, brTo, brR, brX, brB, brTap, sbase
  );
}

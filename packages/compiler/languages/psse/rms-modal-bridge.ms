// SPDX-License-Identifier: AGPL-3.0-or-later
// Bridge between parsed PSS/E (.raw + .dyr), the Implicit RMS DAE Solver, and Small-Signal Modal Analysis.

import { cosF64, fabs, fmax, fmin, powF64, sinF64, sqrtF64 } from "../../std/math/elementary";
import { CsrMatrix } from "../../std/math/sparse-matrix";
import { ScratchPool, ScratchScope } from "../../std/alloc/scratch-pool";
import { pfBuildYbusCsrDirectKernel, PowerFlowSolver } from "../../std/domain/power/power-systems";
import {
  PbOut,
  pbClamp,
  pbDeadband,
  pbLeadLagInto,
  pbNonWindupIntegrator,
  pbNonWindupLagInto,
  pbQuadraticSat,
  pbWashoutInto,
} from "../../std/domain/power/power-blocks";
import { DyrModelBank, DyrModelFamily, DyrModelKind, DyrModelRecord } from "../../std/domain/power/models/registry";
import {
  rmsDaeAddDynLoad,
  rmsDaeAddFacts,
  rmsDaeAddIbr,
  rmsDaeAddMachine,
  rmsDaeAddRelay,
  rmsDaeEvalF,
  rmsDaeEvalG,
  rmsDaeNew,
  rmsDaeSetMachineAvr,
  rmsDaeSetMachineGov,
  rmsDaeSetMachinePss,
  rmsDaeSetMachineSat,
  RmsDaeSystem,
} from "../../std/domain/power/power-rms-dae";
import { ModalAnalysisResult, ModalMode, modalAnalyzeMatrix, modalReduceStateMatrix } from "../../std/domain/power/power-modal";
import { modalSparseShiftInvert, SparseModalResult } from "../../std/domain/power/power-modal-sparse";
import { powerLowerTablesToPowerFlow, powerSolveAcCase } from "../../domains/power-lowerer";
import { PsseRawCase } from "./raw-parser";
import { PsseDyrCase } from "./dyr-parser";

@no_gc
function dyrRecAt(bank: ptr<DyrModelBank>, idx: i32): ptr<DyrModelRecord> {
  return ((bank.records as usize) + ((idx * (sizeof(DyrModelRecord) as i32)) as usize)) as ptr<DyrModelRecord>;
}

@no_gc
function findRawBusIdx(raw: ptr<PsseRawCase>, busNum: i32): i32 {
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busIds[i] == busNum) return i;
  }
  return -1;
}

@no_gc
function isSyncGenKind(kind: i32): bool {
  return (
    kind == (DyrModelKind.GENCLS as i32) ||
    kind == (DyrModelKind.GENROU as i32) ||
    kind == (DyrModelKind.GENROE as i32) ||
    kind == (DyrModelKind.GENSAL as i32) ||
    kind == (DyrModelKind.GENSAE as i32) ||
    kind == (DyrModelKind.GENTPJ as i32)
  );
}

export function psseFindBusIndex(raw: ptr<PsseRawCase>, busNum: i32): i32 {
  return findRawBusIdx(raw, busNum);
}

export function psseBuildRmsDae(
  pool: ptr<ScratchPool>,
  raw: ptr<PsseRawCase>,
  dyr: ptr<PsseDyrCase>
): ptr<RmsDaeSystem> {
  let pf: ptr<PowerFlowSolver> = powerLowerTablesToPowerFlow(
    pool,
    raw.nBuses,
    raw.busTypes,
    raw.busVm,
    raw.busVaRad,
    raw.busPMw,
    raw.busQMvar,
    raw.nBranches,
    raw.brFrom,
    raw.brTo,
    raw.brR,
    raw.brX,
    raw.brB,
    raw.brTap,
    raw.sbase
  );
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busGShuntPu[i] != 0.0 || raw.busBShuntPu[i] != 0.0) {
      pf.gShuntPu[i] = raw.busGShuntPu[i];
      pf.bShuntPu[i] = raw.busBShuntPu[i];
    }
  }
  pf.buildYbus(pool);
  powerSolveAcCase(pool, pf, 1.0e-8, 40);

  let maxMachines: i32 = 64;
  if ((dyr as usize) != 0 && (dyr.bank as usize) != 0 && dyr.bank.count > maxMachines) {
    maxMachines = dyr.bank.count + 8;
  } else if (raw.nBuses > maxMachines) {
    maxMachines = raw.nBuses;
  }
  let sys: ptr<RmsDaeSystem> = rmsDaeNew(pool, pf, maxMachines, 32);

  let addedAny: bool = false;
  if ((dyr as usize) != 0 && (dyr.bank as usize) != 0 && dyr.bank.count > 0) {
    let bank: ptr<DyrModelBank> = dyr.bank;
    for (let i: i32 = 0; i < bank.count; i += 1) {
      let rec: ptr<DyrModelRecord> = dyrRecAt(bank, i);
      if (!isSyncGenKind(rec.kind)) continue;
      let busIdx: i32 = findRawBusIdx(raw, rec.busNum);
      if (busIdx < 0) continue;

      let p: ptr<f64> = rec.params;
      let pc: i32 = rec.paramCount;
      let hSec: f64 = 4.0;
      let dPu: f64 = 1.0;
      let xd: f64 = 1.8;
      let xq: f64 = 1.7;
      let xdp: f64 = 0.3;
      let xqp: f64 = 0.5;
      let td0p: f64 = 5.0;
      let tq0p: f64 = 0.5;
      let xl: f64 = 0.12;
      let s10: f64 = 0.0;
      let s12: f64 = 0.0;

      if (rec.kind == (DyrModelKind.GENCLS as i32)) {
        hSec = p[0] if pc > 0 && p[0] > 0.0 else 4.0;
        dPu = p[1] if pc > 1 && p[1] >= 0.0 else 1.0;
        xd = 0.3; xq = 0.3; xdp = 0.3; xqp = 0.3;
        td0p = 8.0; tq0p = 8.0; xl = 0.1;
      } else if (rec.kind == (DyrModelKind.GENSAL as i32) || rec.kind == (DyrModelKind.GENSAE as i32)) {
        td0p = p[0] if pc > 0 && p[0] > 0.0 else 5.0;
        hSec = p[3] if pc > 3 && p[3] > 0.0 else 4.0;
        dPu = p[4] if pc > 4 && p[4] >= 0.0 else 1.0;
        xd = p[5] if pc > 5 && p[5] > 0.0 else 1.8;
        xq = p[6] if pc > 6 && p[6] > 0.0 else 1.2;
        xdp = p[7] if pc > 7 && p[7] > 0.0 else 0.35;
        xqp = xq;
        tq0p = 0.5;
        xl = p[9] if pc > 9 && p[9] >= 0.0 else 0.12;
        s10 = p[10] if pc > 10 && p[10] >= 0.0 else 0.0;
        s12 = p[11] if pc > 11 && p[11] >= 0.0 else 0.0;
      } else {
        // GENROU / GENROE / GENTPJ
        td0p = p[0] if pc > 0 && p[0] > 0.0 else 5.0;
        tq0p = p[2] if pc > 2 && p[2] > 0.0 else 0.5;
        hSec = p[4] if pc > 4 && p[4] > 0.0 else 4.0;
        dPu = p[5] if pc > 5 && p[5] >= 0.0 else 1.0;
        xd = p[6] if pc > 6 && p[6] > 0.0 else 1.8;
        xq = p[7] if pc > 7 && p[7] > 0.0 else 1.7;
        xdp = p[8] if pc > 8 && p[8] > 0.0 else 0.3;
        xqp = p[9] if pc > 9 && p[9] > 0.0 else 0.5;
        xl = p[11] if pc > 11 && p[11] >= 0.0 else 0.12;
        s10 = p[12] if pc > 12 && p[12] >= 0.0 else 0.0;
        s12 = p[13] if pc > 13 && p[13] >= 0.0 else 0.0;
      }

      let mIdx: i32 = rmsDaeAddMachine(
        sys, busIdx, raw.sbase, hSec, dPu, xd, xq, xdp, xqp, td0p, tq0p, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
      );
      if (mIdx < 0) continue;
      addedAny = true;
      rmsDaeSetMachineSat(sys, mIdx, xl, s10, s12);

      // Attach matching Exciter, Governor, and Stabilizer on same bus
      let avrDone: bool = false;
      let govDone: bool = false;
      let pssDone: bool = false;
      for (let j: i32 = 0; j < bank.count; j += 1) {
        let aux: ptr<DyrModelRecord> = dyrRecAt(bank, j);
        if (aux.busNum != rec.busNum) continue;
        let ap: ptr<f64> = aux.params;
        let apc: i32 = aux.paramCount;
        if (!avrDone && aux.family == (DyrModelFamily.Exciter as i32)) {
          let ka: f64 = 100.0;
          let ta: f64 = 0.05;
          let vrMin: f64 = -5.0;
          let vrMax: f64 = 5.0;
          if (aux.kind == (DyrModelKind.SEXS as i32)) {
            ka = ap[2] if apc > 2 && ap[2] > 0.0 else 100.0;
            ta = ap[3] if apc > 3 && ap[3] > 1.0e-4 else 0.05;
            vrMin = ap[4] if apc > 4 else 0.0;
            vrMax = ap[5] if apc > 5 else 5.0;
          } else if (aux.kind == (DyrModelKind.ESST1A as i32)) {
            ka = ap[7] if apc > 7 && ap[7] > 0.0 else 200.0;
            ta = ap[8] if apc > 8 && ap[8] > 1.0e-4 else 0.02;
            vrMax = ap[11] if apc > 11 else 5.0;
            vrMin = ap[12] if apc > 12 else -5.0;
          } else if (aux.kind == (DyrModelKind.EXST1 as i32)) {
            ka = ap[4] if apc > 4 && ap[4] > 0.0 else 100.0;
            ta = ap[5] if apc > 5 && ap[5] > 1.0e-4 else 0.02;
            vrMax = ap[6] if apc > 6 else 5.0;
            vrMin = ap[7] if apc > 7 else -5.0;
          } else {
            ka = ap[1] if apc > 1 && ap[1] > 0.0 else 100.0;
            ta = ap[2] if apc > 2 && ap[2] > 1.0e-4 else 0.04;
            vrMax = ap[3] if apc > 3 else 5.0;
            vrMin = ap[4] if apc > 4 else -5.0;
          }
          if (vrMax <= vrMin) { vrMin = -5.0; vrMax = 5.0; }
          rmsDaeSetMachineAvr(sys, mIdx, ka, ta, vrMin, vrMax);
          avrDone = true;
        } else if (!govDone && aux.family == (DyrModelFamily.Governor as i32)) {
          let rDr: f64 = ap[0] if apc > 0 && ap[0] > 1.0e-4 else 0.05;
          let t1: f64 = ap[1] if apc > 1 && ap[1] > 1.0e-4 else 0.5;
          let vMax: f64 = ap[2] if apc > 2 && ap[2] > 0.0 else 1.5;
          let vMin: f64 = ap[3] if apc > 3 else 0.0;
          let t2: f64 = ap[4] if apc > 4 && ap[4] >= 0.0 else 0.0;
          let t3: f64 = ap[5] if apc > 5 && ap[5] > 1.0e-4 else 1.0;
          if (vMax <= vMin) vMax = vMin + 1.5;
          rmsDaeSetMachineGov(sys, mIdx, rDr, t1, t2, t3, vMin, vMax);
          govDone = true;
        } else if (!pssDone && aux.family == (DyrModelFamily.Stabilizer as i32)) {
          let tw1: f64 = ap[1] if apc > 1 && ap[1] > 1.0e-4 else 5.0;
          let ks1: f64 = ap[7] if apc > 7 && fabs(ap[7]) > 0.0 else 5.0;
          let t1: f64 = ap[9] if apc > 9 && ap[9] >= 0.0 else 0.2;
          let t2: f64 = ap[10] if apc > 10 && ap[10] > 1.0e-4 else 0.05;
          rmsDaeSetMachinePss(sys, mIdx, ks1, tw1, t1, t2, -0.1, 0.1);
          pssDone = true;
        }
      }
    }

    // Pass 2: IBRs (REGC_A/B, REEC_A/C/D, REPC_A/B, DER_A, REGFM_A1)
    for (let i: i32 = 0; i < bank.count; i += 1) {
      let rec: ptr<DyrModelRecord> = dyrRecAt(bank, i);
      if (rec.family != (DyrModelFamily.Ibr as i32)) continue;
      let busIdx: i32 = findRawBusIdx(raw, rec.busNum);
      if (busIdx < 0) continue;

      let k: i32 = rec.kind;
      let p: ptr<f64> = rec.params;
      let pc: i32 = rec.paramCount;

      if (k == (DyrModelKind.REGFM_A1 as i32)) {
        let mp: f64 = p[0] if pc > 0 && p[0] > 1.0e-4 else 0.05;
        let mq: f64 = p[1] if pc > 1 && p[1] >= 0.0 else 0.05;
        let tp: f64 = p[2] if pc > 2 && p[2] > 1.0e-4 else 0.02;
        let xv: f64 = p[5] if pc > 5 && p[5] > 1.0e-3 else 0.15;
        let iMax: f64 = p[6] if pc > 6 && p[6] > 0.1 else 1.2;
        let hSynth: f64 = p[7] if pc > 7 && p[7] > 0.05 else 2.0;
        if (rmsDaeAddIbr(sys, busIdx, k, raw.sbase, iMax, 0.0, 0.0, tp, mp, mq, hSynth, xv) >= 0) {
          addedAny = true;
        }
        continue;
      }

      if (k == (DyrModelKind.DER_A as i32)) {
        let kqv: f64 = p[2] if pc > 2 && p[2] >= 0.0 else 2.0;
        let tG: f64 = p[4] if pc > 4 && p[4] > 1.0e-4 else 0.02;
        let iMax: f64 = p[10] if pc > 10 && p[10] > 0.1 else 1.2;
        if (rmsDaeAddIbr(sys, busIdx, k, raw.sbase, iMax, kqv, 0.05, tG, 0.05, 0.05, 2.0, 0.15) >= 0) {
          addedAny = true;
        }
        continue;
      }

      let isRegc: bool = k == (DyrModelKind.REGC_A as i32) || k == (DyrModelKind.REGC_B as i32);
      let isReec: bool =
        k == (DyrModelKind.REEC_A as i32) ||
        k == (DyrModelKind.REEC_C as i32) ||
        k == (DyrModelKind.REEC_D as i32);
      let isRepc: bool = k == (DyrModelKind.REPC_A as i32) || k == (DyrModelKind.REPC_B as i32);

      // Avoid double-instantiating co-located REGC + REEC + REPC on the same bus
      if (isReec || isRepc) {
        let hasRegcOnBus: bool = false;
        let hasReecOnBus: bool = false;
        for (let j: i32 = 0; j < bank.count; j += 1) {
          let aux: ptr<DyrModelRecord> = dyrRecAt(bank, j);
          if (aux.busNum != rec.busNum) continue;
          if (aux.kind == (DyrModelKind.REGC_A as i32) || aux.kind == (DyrModelKind.REGC_B as i32)) {
            hasRegcOnBus = true;
          }
          if (
            aux.kind == (DyrModelKind.REEC_A as i32) ||
            aux.kind == (DyrModelKind.REEC_C as i32) ||
            aux.kind == (DyrModelKind.REEC_D as i32)
          ) {
            hasReecOnBus = true;
          }
        }
        if (hasRegcOnBus || (isRepc && hasReecOnBus)) continue;
      }

      let tG: f64 = p[0] if isRegc && pc > 0 && p[0] > 1.0e-4 else 0.02;
      let iMax: f64 = 1.25;
      let kqv: f64 = 2.0;
      let dbd: f64 = 0.05;
      for (let j: i32 = 0; j < bank.count; j += 1) {
        let aux: ptr<DyrModelRecord> = dyrRecAt(bank, j);
        if (aux.busNum != rec.busNum) continue;
        let ap: ptr<f64> = aux.params;
        let apc: i32 = aux.paramCount;
        if (
          aux.kind == (DyrModelKind.REEC_A as i32) ||
          aux.kind == (DyrModelKind.REEC_C as i32) ||
          aux.kind == (DyrModelKind.REEC_D as i32)
        ) {
          if (apc > 3 && fabs(ap[3]) >= 0.0) dbd = fabs(ap[3]);
          if (apc > 5 && ap[5] >= 0.0) kqv = ap[5];
          if (aux.kind != (DyrModelKind.REEC_C as i32) && apc > 27 && ap[27] > 0.1) {
            iMax = ap[27];
          }
        }
      }
      if (rmsDaeAddIbr(sys, busIdx, k, raw.sbase, iMax, kqv, dbd, tG, 0.05, 0.05, 2.0, 0.15) >= 0) {
        addedAny = true;
      }
    }

    // Pass 3: Dynamic Loads (CLOD, CIM5, IEEEL, LD1PAC)
    for (let i: i32 = 0; i < bank.count; i += 1) {
      let rec: ptr<DyrModelRecord> = dyrRecAt(bank, i);
      if (rec.family != (DyrModelFamily.Load as i32)) continue;
      let busIdx: i32 = findRawBusIdx(raw, rec.busNum);
      if (busIdx < 0) continue;

      let k: i32 = rec.kind;
      let p: ptr<f64> = rec.params;
      let pc: i32 = rec.paramCount;
      let fMot: f64 = 1.0;
      let hMot: f64 = 1.2;
      let rr: f64 = 0.02;
      let xLr: f64 = 0.18;
      let dExp: f64 = 2.0;

      if (k == (DyrModelKind.CLOD as i32)) {
        let pctLg: f64 = p[0] if pc > 0 else 25.0;
        let pctSm: f64 = p[1] if pc > 1 else 25.0;
        fMot = (pctLg + pctSm) / 100.0;
        if (fMot < 0.0) fMot = 0.0;
        if (fMot > 1.0) fMot = 1.0;
        hMot = p[5] if pc > 5 && p[5] > 0.05 else 1.5;
      } else if (k == (DyrModelKind.CIM5 as i32)) {
        fMot = 1.0;
        rr = p[3] if pc > 3 && p[3] > 1.0e-4 else 0.015;
        xLr = p[4] if pc > 4 && p[4] > 1.0e-3 else 0.12;
        hMot = p[7] if pc > 7 && p[7] > 0.05 else 1.2;
        dExp = p[8] if pc > 8 && p[8] >= 0.0 else 2.0;
      } else if (k == (DyrModelKind.IEEEL as i32)) {
        fMot = 0.0;
      } else if (k == (DyrModelKind.LD1PAC as i32)) {
        fMot = 1.0;
        rr = p[0] if pc > 0 && p[0] > 0.05 else 0.6;
        hMot = p[1] if pc > 1 && p[1] > 1.0e-3 else 0.033;
      }
      rmsDaeAddDynLoad(sys, busIdx, k, 0.0, 0.0, fMot, hMot, rr, xLr, dExp);
    }

    // Pass 4: FACTS & HVDC (CSVGN1, SVSMO1, SVSMO3, CDC4T, VSC_DC)
    for (let i: i32 = 0; i < bank.count; i += 1) {
      let rec: ptr<DyrModelRecord> = dyrRecAt(bank, i);
      if (rec.family != (DyrModelFamily.Facts as i32) && rec.family != (DyrModelFamily.Hvdc as i32)) continue;
      let busIdx: i32 = findRawBusIdx(raw, rec.busNum);
      if (busIdx < 0) continue;

      let k: i32 = rec.kind;
      let p: ptr<f64> = rec.params;
      let pc: i32 = rec.paramCount;
      let gain: f64 = 50.0;
      let tReg: f64 = 0.02;
      let bMin: f64 = -1.0;
      let bMax: f64 = 1.5;

      if (k == (DyrModelKind.CSVGN1 as i32)) {
        gain = p[0] if pc > 0 && p[0] > 0.0 else 100.0;
        tReg = p[3] if pc > 3 && p[3] > 1.0e-4 else 0.02;
        bMin = p[6] if pc > 6 else -1.0;
        bMax = p[7] if pc > 7 else 1.5;
      } else if (k == (DyrModelKind.SVSMO1 as i32)) {
        gain = p[1] if pc > 1 && p[1] > 0.0 else 50.0;
        tReg = p[4] if pc > 4 && p[4] > 1.0e-4 else 0.02;
        bMax = p[5] if pc > 5 else 1.5;
        bMin = p[6] if pc > 6 else -1.0;
      } else if (k == (DyrModelKind.SVSMO3 as i32)) {
        tReg = p[0] if pc > 0 && p[0] > 1.0e-4 else 0.01;
        gain = p[1] if pc > 1 && p[1] > 0.0 else 10.0;
        bMax = p[3] if pc > 3 else 1.1;
        bMin = p[4] if pc > 4 else -1.1;
      } else if (k == (DyrModelKind.CDC4T as i32)) {
        tReg = p[3] if pc > 3 && p[3] > 1.0e-4 else 0.02;
        gain = 5.0;
        bMin = -1.2;
        bMax = 1.2;
      } else if (k == (DyrModelKind.VSC_DC as i32)) {
        tReg = p[0] if pc > 0 && p[0] > 1.0e-4 else 0.02;
        gain = p[2] if pc > 2 && p[2] > 0.0 else 5.0;
        let iMax: f64 = p[3] if pc > 3 && p[3] > 0.1 else 1.1;
        bMin = -iMax;
        bMax = iMax;
      }
      if (bMax <= bMin) { bMin = -1.0; bMax = 1.5; }
      rmsDaeAddFacts(sys, busIdx, k, 0.0, 0.0, gain, tReg, bMin, bMax);
    }

    // Pass 5: Protection Relays (FRQTPAT, VTGTPAT, DISTRL)
    for (let i: i32 = 0; i < bank.count; i += 1) {
      let rec: ptr<DyrModelRecord> = dyrRecAt(bank, i);
      if (rec.family != (DyrModelFamily.Relay as i32)) continue;
      let busIdx: i32 = findRawBusIdx(raw, rec.busNum);
      if (busIdx < 0) continue;

      let k: i32 = rec.kind;
      let p: ptr<f64> = rec.params;
      let pc: i32 = rec.paramCount;
      let vLow: f64 = 0.7;
      let vHigh: f64 = 1.2;
      let tPickup: f64 = 0.15;

      if (k == (DyrModelKind.FRQTPAT as i32)) {
        vLow = p[0] if pc > 0 && p[0] > 0.0 else 57.5;
        vHigh = p[1] if pc > 1 && p[1] > 0.0 else 61.5;
        let tp: f64 = p[2] if pc > 2 && p[2] >= 0.0 else 0.1;
        let tb: f64 = p[3] if pc > 3 && p[3] >= 0.0 else 0.05;
        tPickup = tp + tb;
      } else if (k == (DyrModelKind.VTGTPAT as i32)) {
        vLow = p[0] if pc > 0 && p[0] > 0.0 else 0.7;
        vHigh = p[1] if pc > 1 && p[1] > 0.0 else 1.2;
        let tp: f64 = p[2] if pc > 2 && p[2] >= 0.0 else 0.2;
        let tb: f64 = p[3] if pc > 3 && p[3] >= 0.0 else 0.05;
        tPickup = tp + tb;
      } else {
        vLow = p[0] if pc > 0 && p[0] > 0.0 else 0.85;
        vHigh = 0.0;
        let t1: f64 = p[1] if pc > 1 && p[1] >= 0.0 else 0.0;
        let tb: f64 = p[6] if pc > 6 && p[6] >= 0.0 else 0.05;
        tPickup = t1 + tb;
      }

      // Resolve target on busIdx (prefer IBR -> Machine -> DynLoad -> Branch)
      let targetKind: i32 = -1;
      let targetIdx: i32 = -1;
      for (let kp: i32 = 0; kp < sys.nIbrs; kp += 1) {
        if (sys.ibrBus[kp] == busIdx) { targetKind = 6; targetIdx = kp; break; }
      }
      if (targetIdx < 0) {
        for (let mp: i32 = 0; mp < sys.nMachines; mp += 1) {
          if (sys.machBus[mp] == busIdx) { targetKind = 4; targetIdx = mp; break; }
        }
      }
      if (targetIdx < 0) {
        for (let dp: i32 = 0; dp < sys.nDynLoads; dp += 1) {
          if (sys.loadBus[dp] == busIdx) { targetKind = 7; targetIdx = dp; break; }
        }
      }
      if (targetIdx < 0) {
        for (let br: i32 = 0; br < pf.nBranches; br += 1) {
          if (pf.fromBus[br] == busIdx || pf.toBus[br] == busIdx) { targetKind = 3; targetIdx = br; break; }
        }
      }
      if (targetIdx >= 0) {
        rmsDaeAddRelay(sys, busIdx, k, targetKind, targetIdx, vLow, vHigh, tPickup);
      }
    }
  }

  // Fallback synthetic classical machines if .dyr wasn't provided
  if (!addedAny) {
    for (let i: i32 = 0; i < raw.nBuses; i += 1) {
      if (raw.busTypes[i] == 2 || raw.busTypes[i] == 3) {
        rmsDaeAddMachine(sys, i, raw.sbase, 5.0, 1.0, 1.8, 1.7, 0.3, 0.5, 5.0, 0.5, 0.0, 50.0, 0.05, 0.05, 0.5, 1.0);
      }
    }
  }

  return sys;
}

struct BridgeComplex {
  re: f64;
  im: f64;
}

struct BridgeDynAdm {
  gTot: f64;
  bTot: f64;
  gMot: f64;
}

@no_gc
function rebuildBusDeviceIndexLocal(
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
function ensureBusDeviceIndex(sys: ptr<RmsDaeSystem>): void {
  let nb: i32 = sys.nBuses;
  if (sys.busMachStart[nb] != sys.nMachines) {
    rebuildBusDeviceIndexLocal(nb, sys.nMachines, sys.machBus, sys.busMachStart, sys.busMachList);
  }
  if (sys.busIbrStart[nb] != sys.nIbrs) {
    rebuildBusDeviceIndexLocal(nb, sys.nIbrs, sys.ibrBus, sys.busIbrStart, sys.busIbrList);
  }
  if (sys.busDynLoadStart[nb] != sys.nDynLoads) {
    rebuildBusDeviceIndexLocal(nb, sys.nDynLoads, sys.loadBus, sys.busDynLoadStart, sys.busDynLoadList);
  }
  if (sys.busFactsStart[nb] != sys.nFacts) {
    rebuildBusDeviceIndexLocal(nb, sys.nFacts, sys.factsBus, sys.busFactsStart, sys.busFactsList);
  }
}

@no_gc
function evalMachineFLocal(
  sys: ptr<RmsDaeSystem>,
  m: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fLocal: ptr<f64>
): void {
  let nSt: i32 = sys.machNStates[m];
  if (sys.machOnline[m] == 0) {
    for (let k: i32 = 0; k < nSt; k += 1) {
      fLocal[k] = 0.0;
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

  let pe: f64 = (vd + ra * id) * id + (vq + ra * iq) * iq;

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

  let curIdx: i32 = 4;
  let avrIdx: i32 = -1;
  let govIdx: i32 = -1;
  let pssIdx: i32 = -1;
  if (sys.machHasAvr[m] != 0) { avrIdx = curIdx; curIdx += 1; }
  if (sys.machHasGov[m] != 0) { govIdx = curIdx; curIdx += 2; }
  if (sys.machHasPss[m] != 0) { pssIdx = curIdx; curIdx += 2; }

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
    vStab = pbClamp(pb.y, sys.machVsMin[m], sys.machVsMax[m]);
  }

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
  }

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
    pbLeadLagInto(xTurb, yValve, sys.machT2[m], sys.machT3[m], pb);
    fLocal[govIdx + 1] = pb.dx;
    pm = pb.y;
  }

  let twoH: f64 = 2.0 * sys.machH[m];
  fLocal[0] = sys.omegaBase * (omega - 1.0);
  fLocal[1] = (pm - pe - sys.machD[m] * (omega - 1.0)) / twoH;
  fLocal[2] = (efd - eqp - (xd - xdp) * id - satVal * eqp) / sys.machTd0p[m];
  fLocal[3] = (-edp + (xq - xqp) * iq - satVal * qSatRatio * edp) / sys.machTq0p[m];
}

@no_gc
function evalIbrGLocal2(
  sys: ptr<RmsDaeSystem>,
  k: i32,
  x: ptr<f64>,
  y: ptr<f64>
): BridgeComplex {
  if (sys.ibrOnline[k] == 0) {
    return BridgeComplex { re: 0.0, im: 0.0 };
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
    return BridgeComplex { re: iRe, im: iIm };
  }

  let ip: f64 = x[off + 0];
  let iq: f64 = x[off + 1];
  let cTh: f64 = cosF64(thB);
  let sTh: f64 = sinF64(thB);
  return BridgeComplex { re: ip * cTh + iq * sTh, im: ip * sTh - iq * cTh };
}

@no_gc
function evalIbrG2(
  sys: ptr<RmsDaeSystem>,
  k: i32,
  x: ptr<f64>,
  y: ptr<f64>
): BridgeComplex {
  let loc: BridgeComplex = evalIbrGLocal2(sys, k, x, y);
  let sRatio: f64 = sys.ibrMbase[k] / sys.pf.sbase;
  return BridgeComplex { re: loc.re * sRatio, im: loc.im * sRatio };
}

@no_gc
function evalIbrFLocal(
  sys: ptr<RmsDaeSystem>,
  k: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fLocal: ptr<f64>
): void {
  if (sys.ibrOnline[k] == 0) {
    for (let r: i32 = 0; r < 4; r += 1) {
      fLocal[r] = 0.0;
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
    let cLoc: BridgeComplex = evalIbrGLocal2(sys, k, x, y);
    let vr: f64 = vB * cosF64(thB);
    let vi: f64 = vB * sinF64(thB);
    let pMeas: f64 = vr * cLoc.re + vi * cLoc.im;
    let qMeas: f64 = vi * cLoc.re - vr * cLoc.im;
    let twoH: f64 = fmax(0.2, 2.0 * sys.ibrH[k]);
    let mp: f64 = sys.ibrMp[k];
    let tq: f64 = sys.ibrTg[k];

    fLocal[0] = sys.omegaBase * (omegaGfm - 1.0);
    fLocal[1] = (sys.ibrP0[k] - pMeas - (omegaGfm - 1.0) / mp) / twoH;
    fLocal[2] = (sys.ibrE0[k] + sys.ibrMq[k] * (sys.ibrQ0[k] - qMeas) - eMag) / tq;
    fLocal[3] = (pMeas - pFilt) / tq;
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
function evalDynLoadAdmLocal(
  sys: ptr<RmsDaeSystem>,
  d: i32,
  x: ptr<f64>,
  vB: f64
): BridgeDynAdm {
  if (sys.loadOnline[d] == 0) {
    return BridgeDynAdm { gTot: 0.0, bTot: 0.0, gMot: 0.0 };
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
    return BridgeDynAdm { gTot: gLd, bTot: bLd, gMot: gLd };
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

  return BridgeDynAdm { gTot: gMot + gZip, bTot: bMot + bZip, gMot: gMot };
}

@no_gc
function evalDynLoadGLocal(
  sys: ptr<RmsDaeSystem>,
  d: i32,
  x: ptr<f64>,
  y: ptr<f64>
): BridgeComplex {
  if (sys.loadOnline[d] == 0) {
    return BridgeComplex { re: 0.0, im: 0.0 };
  }
  let b: i32 = sys.loadBus[d];
  let nb: i32 = sys.nBuses;
  let thB: f64 = y[b];
  let vB: f64 = y[nb + b];
  let vr: f64 = vB * cosF64(thB);
  let vi: f64 = vB * sinF64(thB);
  let adm: BridgeDynAdm = evalDynLoadAdmLocal(sys, d, x, vB);
  return BridgeComplex {
    re: adm.gTot * vr - adm.bTot * vi,
    im: adm.gTot * vi + adm.bTot * vr,
  };
}

@no_gc
function evalDynLoadFLocal(
  sys: ptr<RmsDaeSystem>,
  d: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fLocal: ptr<f64>
): void {
  if (sys.loadOnline[d] == 0) {
    fLocal[0] = 0.0;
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
    return;
  }

  let pMot0: f64 = sys.loadFMot[d] * sys.loadP0[d];
  if (sys.loadFMot[d] <= 1.0e-6 || pMot0 <= 1.0e-8) {
    fLocal[0] = sys.loadS0[d] - x[off];
    return;
  }

  let adm: BridgeDynAdm = evalDynLoadAdmLocal(sys, d, x, vB);
  let s: f64 = x[off];
  let s0: f64 = sys.loadS0[d];
  let te: f64 = vB * vB * adm.gMot;
  let speedRatio: f64 = fmax(0.05, 1.0 - s) / fmax(0.05, 1.0 - s0);
  let tm: f64 = pMot0 * powF64(speedRatio, sys.loadDExp[d]);
  let twoHm: f64 = fmax(0.05, 2.0 * sys.loadHMot[d] * pMot0);
  let nw: PbOut = pbNonWindupIntegrator(s, tm - te, twoHm, 0.001, 0.99);
  fLocal[0] = nw.dx;
}

@no_gc
function evalFactsGLocal(
  sys: ptr<RmsDaeSystem>,
  f: i32,
  x: ptr<f64>,
  y: ptr<f64>
): BridgeComplex {
  if (sys.factsOnline[f] == 0) {
    return BridgeComplex { re: 0.0, im: 0.0 };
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
    return BridgeComplex { re: bSvc * (vB * sTh), im: -bSvc * (vB * cTh) };
  }
  if (k == (DyrModelKind.SVSMO3 as i32)) {
    let iqStat: f64 = x[off];
    return BridgeComplex { re: iqStat * sTh, im: -iqStat * cTh };
  }

  let iMax: f64 = sys.factsBmax[f] if sys.factsBmax[f] > 0.05 else 1.2;
  let vEff: f64 = fmax(0.15, vB);
  let ip: f64 = pbClamp(x[off] / vEff, -iMax, iMax);
  let iqBase: f64 = sys.factsQ0[f] / vEff;
  let iq: f64 = pbClamp(iqBase + sys.factsGain[f] * (sys.factsVref[f] - vB), -iMax, iMax) if k == (DyrModelKind.VSC_DC as i32) else pbClamp(iqBase, -iMax, iMax);
  return BridgeComplex { re: ip * cTh + iq * sTh, im: ip * sTh - iq * cTh };
}

@no_gc
function evalFactsFLocal(
  sys: ptr<RmsDaeSystem>,
  f: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fLocal: ptr<f64>
): void {
  if (sys.factsOnline[f] == 0) {
    fLocal[0] = 0.0;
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
    return;
  }

  let u: f64 = sys.factsB0[f] + sys.factsGain[f] * (sys.factsVref[f] - vB);
  pbNonWindupLagInto(x[off], u, 1.0, sys.factsTreg[f], sys.factsBmin[f], sys.factsBmax[f], pb);
  fLocal[0] = pb.dx;
}

@no_gc
function evalDevFLocal(
  sys: ptr<RmsDaeSystem>,
  devKind: i32,
  devIdx: i32,
  x: ptr<f64>,
  y: ptr<f64>,
  fOut: ptr<f64>
): void {
  if (devKind == 0) {
    evalMachineFLocal(sys, devIdx, x, y, fOut);
  } else if (devKind == 1) {
    evalIbrFLocal(sys, devIdx, x, y, fOut);
  } else if (devKind == 2) {
    evalDynLoadFLocal(sys, devIdx, x, y, fOut);
  } else {
    evalFactsFLocal(sys, devIdx, x, y, fOut);
  }
}

function makeModalCsr(
  pool: ptr<ScratchPool>,
  rows: i32,
  cols: i32,
  maxNnz: i32
): ptr<CsrMatrix> {
  let cap: i32 = maxNnz if maxNnz > 0 else 1;
  let mp: usize = pool.allocBytes(sizeof(CsrMatrix) as i32);
  let m: CsrMatrix = (mp as CsrMatrix);
  m.rows = rows;
  m.cols = cols;
  m.nnz = 0;
  m.rowPtr = pool.allocI32(rows + 1) as usize;
  m.colIdx = pool.allocI32(cap) as usize;
  m.valsPtr = pool.allocF64(cap) as usize;
  return mp as ptr<CsrMatrix>;
}

@no_gc
function stampDevFxFy(
  sys: ptr<RmsDaeSystem>,
  devKind: i32,
  devIdx: i32,
  fBase: ptr<f64>,
  fPert: ptr<f64>,
  dfdx: ptr<f64>,
  dfdth: ptr<f64>,
  dfdv: ptr<f64>,
  fxRp: ptr<i32>,
  fxCi: ptr<i32>,
  fxVp: ptr<f64>,
  fyRp: ptr<i32>,
  fyCi: ptr<i32>,
  fyVp: ptr<f64>,
  countsOut: ptr<i32>
): void {
  let nb: i32 = sys.nBuses;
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

  let fxNnz: i32 = countsOut[0];
  let fyNnz: i32 = countsOut[1];

  if (online == 0) {
    for (let r: i32 = 0; r < nSt; r += 1) {
      fxRp[off + r] = fxNnz;
      fyRp[off + r] = fyNnz;
    }
    return;
  }

  evalDevFLocal(sys, devKind, devIdx, sys.x, sys.y, fBase);

  for (let c: i32 = 0; c < nSt; c += 1) {
    let orig: f64 = sys.x[off + c];
    let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
    sys.x[off + c] = orig + eps;
    evalDevFLocal(sys, devKind, devIdx, sys.x, sys.y, fPert);
    sys.x[off + c] = orig;
    for (let r: i32 = 0; r < nSt; r += 1) {
      dfdx[r * 9 + c] = (fPert[r] - fBase[r]) / eps;
    }
  }

  if (b >= 0 && b < nb) {
    let origTh: f64 = sys.y[b];
    let epsTh: f64 = 1.0e-7 * (1.0 + fabs(origTh));
    sys.y[b] = origTh + epsTh;
    evalDevFLocal(sys, devKind, devIdx, sys.x, sys.y, fPert);
    sys.y[b] = origTh;
    for (let r: i32 = 0; r < nSt; r += 1) {
      dfdth[r] = (fPert[r] - fBase[r]) / epsTh;
    }

    let origV: f64 = sys.y[nb + b];
    let epsV: f64 = 1.0e-7 * (1.0 + fabs(origV));
    sys.y[nb + b] = origV + epsV;
    evalDevFLocal(sys, devKind, devIdx, sys.x, sys.y, fPert);
    sys.y[nb + b] = origV;
    for (let r: i32 = 0; r < nSt; r += 1) {
      dfdv[r] = (fPert[r] - fBase[r]) / epsV;
    }
  } else {
    for (let r: i32 = 0; r < nSt; r += 1) {
      dfdth[r] = 0.0;
      dfdv[r] = 0.0;
    }
  }

  for (let r: i32 = 0; r < nSt; r += 1) {
    fxRp[off + r] = fxNnz;
    for (let c: i32 = 0; c < nSt; c += 1) {
      let val: f64 = dfdx[r * 9 + c];
      if (r == c || fabs(val) > 1.0e-15) {
        fxCi[fxNnz] = off + c;
        fxVp[fxNnz] = val;
        fxNnz += 1;
      }
    }

    fyRp[off + r] = fyNnz;
    if (b >= 0 && b < nb) {
      let vTh: f64 = dfdth[r];
      if (fabs(vTh) > 1.0e-15) {
        fyCi[fyNnz] = b;
        fyVp[fyNnz] = vTh;
        fyNnz += 1;
      }
      let vVm: f64 = dfdv[r];
      if (fabs(vVm) > 1.0e-15) {
        fyCi[fyNnz] = nb + b;
        fyVp[fyNnz] = vVm;
        fyNnz += 1;
      }
    }
  }

  countsOut[0] = fxNnz;
  countsOut[1] = fyNnz;
}

function assembleSparseFxFy(
  pool: ptr<ScratchPool>,
  sys: ptr<RmsDaeSystem>,
  fxCsr: ptr<CsrMatrix>,
  fyCsr: ptr<CsrMatrix>
): void {
  let ns: i32 = sys.nStates;
  let fBase: ptr<f64> = pool.allocF64(9);
  let fPert: ptr<f64> = pool.allocF64(9);
  let dfdx: ptr<f64> = pool.allocF64(81);
  let dfdth: ptr<f64> = pool.allocF64(9);
  let dfdv: ptr<f64> = pool.allocF64(9);
  let counts: ptr<i32> = pool.allocI32(2);
  counts[0] = 0;
  counts[1] = 0;

  let fxRp: ptr<i32> = fxCsr.rowPtr as ptr<i32>;
  let fxCi: ptr<i32> = fxCsr.colIdx as ptr<i32>;
  let fxVp: ptr<f64> = fxCsr.valsPtr as ptr<f64>;
  let fyRp: ptr<i32> = fyCsr.rowPtr as ptr<i32>;
  let fyCi: ptr<i32> = fyCsr.colIdx as ptr<i32>;
  let fyVp: ptr<f64> = fyCsr.valsPtr as ptr<f64>;

  for (let m: i32 = 0; m < sys.nMachines; m += 1) {
    stampDevFxFy(sys, 0, m, fBase, fPert, dfdx, dfdth, dfdv, fxRp, fxCi, fxVp, fyRp, fyCi, fyVp, counts);
  }
  for (let k: i32 = 0; k < sys.nIbrs; k += 1) {
    stampDevFxFy(sys, 1, k, fBase, fPert, dfdx, dfdth, dfdv, fxRp, fxCi, fxVp, fyRp, fyCi, fyVp, counts);
  }
  for (let d: i32 = 0; d < sys.nDynLoads; d += 1) {
    stampDevFxFy(sys, 2, d, fBase, fPert, dfdx, dfdth, dfdv, fxRp, fxCi, fxVp, fyRp, fyCi, fyVp, counts);
  }
  for (let f: i32 = 0; f < sys.nFacts; f += 1) {
    stampDevFxFy(sys, 3, f, fBase, fPert, dfdx, dfdth, dfdv, fxRp, fxCi, fxVp, fyRp, fyCi, fyVp, counts);
  }

  fxRp[ns] = counts[0];
  fxCsr.nnz = counts[0];
  fyRp[ns] = counts[1];
  fyCsr.nnz = counts[1];
}

@no_gc
function assembleSparseGxGy(
  sys: ptr<RmsDaeSystem>,
  gxCsr: ptr<CsrMatrix>,
  gyCsr: ptr<CsrMatrix>
): void {
  let nb: i32 = sys.nBuses;
  let na: i32 = sys.nAlg;
  let pf: ptr<PowerFlowSolver> = sys.pf;
  let sbase: f64 = pf.sbase;
  let x: ptr<f64> = sys.x;
  let y: ptr<f64> = sys.y;

  let gxRp: ptr<i32> = gxCsr.rowPtr as ptr<i32>;
  let gxCi: ptr<i32> = gxCsr.colIdx as ptr<i32>;
  let gxVp: ptr<f64> = gxCsr.valsPtr as ptr<f64>;
  let gyRp: ptr<i32> = gyCsr.rowPtr as ptr<i32>;
  let gyCi: ptr<i32> = gyCsr.colIdx as ptr<i32>;
  let gyVp: ptr<f64> = gyCsr.valsPtr as ptr<f64>;

  let gxNnz: i32 = 0;
  let gyNnz: i32 = 0;

  for (let isImag: i32 = 0; isImag <= 1; isImag += 1) {
    for (let busIdx: i32 = 0; busIdx < nb; busIdx += 1) {
      let row: i32 = isImag * nb + busIdx;
      gxRp[row] = gxNnz;
      gyRp[row] = gyNnz;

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

      // 1a. Machine state columns + bus voltage/angle derivatives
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
        if (fabs(dColDelta) > 1.0e-15) {
          gxCi[gxNnz] = off + 0;
          gxVp[gxNnz] = dColDelta;
          gxNnz += 1;
        }
        if (fabs(dColEqp) > 1.0e-15) {
          gxCi[gxNnz] = off + 2;
          gxVp[gxNnz] = dColEqp;
          gxNnz += 1;
        }
        if (fabs(dColEdp) > 1.0e-15) {
          gxCi[gxNnz] = off + 3;
          gxVp[gxNnz] = dColEdp;
          gxNnz += 1;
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

      // 1b. IBR state columns
      let iStart: i32 = sys.busIbrStart[busIdx];
      let iEnd: i32 = sys.busIbrStart[busIdx + 1];
      for (let kp: i32 = iStart; kp < iEnd; kp += 1) {
        let k: i32 = sys.busIbrList[kp];
        if (sys.ibrOnline[k] == 0) continue;
        let off: i32 = sys.ibrStateOff[k];
        let c0: BridgeComplex = evalIbrG2(sys, k, x, y);
        let baseVal: f64 = c0.re if isImag == 0 else c0.im;

        for (let c: i32 = 0; c < 4; c += 1) {
          let orig: f64 = x[off + c];
          let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
          x[off + c] = orig + eps;
          let cP: BridgeComplex = evalIbrG2(sys, k, x, y);
          x[off + c] = orig;
          let dVal: f64 = ((cP.re if isImag == 0 else cP.im) - baseVal) / eps;
          if (fabs(dVal) > 1.0e-15) {
            gxCi[gxNnz] = off + c;
            gxVp[gxNnz] = dVal;
            gxNnz += 1;
          }
        }

        let epsTh: f64 = 1.0e-7 * (1.0 + fabs(thI));
        y[busIdx] = thI + epsTh;
        let cTh: BridgeComplex = evalIbrG2(sys, k, x, y);
        y[busIdx] = thI;
        dGenDTh += ((cTh.re if isImag == 0 else cTh.im) - baseVal) / epsTh;

        let epsV: f64 = 1.0e-7 * (1.0 + fabs(vI));
        y[nb + busIdx] = vI + epsV;
        let cV: BridgeComplex = evalIbrG2(sys, k, x, y);
        y[nb + busIdx] = vI;
        dGenDV += ((cV.re if isImag == 0 else cV.im) - baseVal) / epsV;
      }

      // 1c. Dynamic Load state columns
      let dlStart: i32 = sys.busDynLoadStart[busIdx];
      let dlEnd: i32 = sys.busDynLoadStart[busIdx + 1];
      for (let dp: i32 = dlStart; dp < dlEnd; dp += 1) {
        let d: i32 = sys.busDynLoadList[dp];
        if (sys.loadOnline[d] == 0) continue;
        let off: i32 = sys.loadStateOff[d];
        let cD0: BridgeComplex = evalDynLoadGLocal(sys, d, x, y);
        let baseDraw: f64 = cD0.re if isImag == 0 else cD0.im;

        let orig: f64 = x[off];
        let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
        x[off] = orig + eps;
        let cDP: BridgeComplex = evalDynLoadGLocal(sys, d, x, y);
        x[off] = orig;
        let dCol: f64 = -((cDP.re if isImag == 0 else cDP.im) - baseDraw) / eps;
        if (fabs(dCol) > 1.0e-15) {
          gxCi[gxNnz] = off;
          gxVp[gxNnz] = dCol;
          gxNnz += 1;
        }

        let epsTh: f64 = 1.0e-7 * (1.0 + fabs(thI));
        y[busIdx] = thI + epsTh;
        let cDTh: BridgeComplex = evalDynLoadGLocal(sys, d, x, y);
        y[busIdx] = thI;
        dDynLoadDTh += ((cDTh.re if isImag == 0 else cDTh.im) - baseDraw) / epsTh;

        let epsV: f64 = 1.0e-7 * (1.0 + fabs(vI));
        y[nb + busIdx] = vI + epsV;
        let cDV: BridgeComplex = evalDynLoadGLocal(sys, d, x, y);
        y[nb + busIdx] = vI;
        dDynLoadDV += ((cDV.re if isImag == 0 else cDV.im) - baseDraw) / epsV;
      }

      // 1d. FACTS / HVDC state columns
      let fStart: i32 = sys.busFactsStart[busIdx];
      let fEnd: i32 = sys.busFactsStart[busIdx + 1];
      for (let fp: i32 = fStart; fp < fEnd; fp += 1) {
        let f: i32 = sys.busFactsList[fp];
        if (sys.factsOnline[f] == 0) continue;
        let off: i32 = sys.factsStateOff[f];
        let cF0: BridgeComplex = evalFactsGLocal(sys, f, x, y);
        let baseInj: f64 = cF0.re if isImag == 0 else cF0.im;

        let orig: f64 = x[off];
        let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
        x[off] = orig + eps;
        let cFP: BridgeComplex = evalFactsGLocal(sys, f, x, y);
        x[off] = orig;
        let dCol: f64 = ((cFP.re if isImag == 0 else cFP.im) - baseInj) / eps;
        if (fabs(dCol) > 1.0e-15) {
          gxCi[gxNnz] = off;
          gxVp[gxNnz] = dCol;
          gxNnz += 1;
        }

        let epsTh: f64 = 1.0e-7 * (1.0 + fabs(thI));
        y[busIdx] = thI + epsTh;
        let cFTh: BridgeComplex = evalFactsGLocal(sys, f, x, y);
        y[busIdx] = thI;
        dGenDTh += ((cFTh.re if isImag == 0 else cFTh.im) - baseInj) / epsTh;

        let epsV: f64 = 1.0e-7 * (1.0 + fabs(vI));
        y[nb + busIdx] = vI + epsV;
        let cFV: BridgeComplex = evalFactsGLocal(sys, f, x, y);
        y[nb + busIdx] = vI;
        dGenDV += ((cFV.re if isImag == 0 else cFV.im) - baseInj) / epsV;
      }

      let gL: f64 = sys.busLoadG[busIdx];
      let bL: f64 = sys.busLoadB[busIdx];
      let dLoadDTh: f64 = ((-gL * viI - bL * vrI) if isImag == 0 else (gL * vrI - bL * viI)) + dDynLoadDTh;
      let dLoadDV: f64 = ((gL * cThI - bL * sThI) if isImag == 0 else (gL * sThI + bL * cThI)) + dDynLoadDV;

      // 2. theta_k columns (0 .. nb - 1, strictly increasing)
      let rs: i32 = pf.yRowPtr[busIdx];
      let re: i32 = pf.yRowPtr[busIdx + 1];
      let diagDone: bool = false;
      for (let idx: i32 = rs; idx < re; idx += 1) {
        let k: i32 = pf.yColIdx[idx];
        if (!diagDone && k > busIdx) {
          gyCi[gyNnz] = busIdx;
          gyVp[gyNnz] = dGenDTh - dLoadDTh;
          gyNnz += 1;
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
        if (k == busIdx || fabs(val) > 1.0e-15) {
          gyCi[gyNnz] = k;
          gyVp[gyNnz] = val;
          gyNnz += 1;
        }
      }
      if (!diagDone) {
        gyCi[gyNnz] = busIdx;
        gyVp[gyNnz] = dGenDTh - dLoadDTh;
        gyNnz += 1;
      }

      // 3. V_k columns (nb .. 2*nb - 1, strictly increasing)
      diagDone = false;
      for (let idx: i32 = rs; idx < re; idx += 1) {
        let k: i32 = pf.yColIdx[idx];
        if (!diagDone && k > busIdx) {
          gyCi[gyNnz] = nb + busIdx;
          gyVp[gyNnz] = dGenDV - dLoadDV;
          gyNnz += 1;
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
        if (k == busIdx || fabs(val) > 1.0e-15) {
          gyCi[gyNnz] = nb + k;
          gyVp[gyNnz] = val;
          gyNnz += 1;
        }
      }
      if (!diagDone) {
        gyCi[gyNnz] = nb + busIdx;
        gyVp[gyNnz] = dGenDV - dLoadDV;
        gyNnz += 1;
      }
    }
  }

  gxRp[na] = gxNnz;
  gxCsr.nnz = gxNnz;
  gyRp[na] = gyNnz;
  gyCsr.nnz = gyNnz;
}

function psseComputeModalAnalysisSparse(
  pool: ptr<ScratchPool>,
  sys: ptr<RmsDaeSystem>
): ptr<ModalAnalysisResult> {
  let ns: i32 = sys.nStates;
  let nb: i32 = sys.nBuses;
  let na: i32 = sys.nAlg;
  let pf: ptr<PowerFlowSolver> = sys.pf;
  if (!(pf.yNnz > 0 && pf.yRowPtr[nb] == pf.yNnz)) {
    pfBuildYbusCsrDirectKernel(pf, pool);
  }
  ensureBusDeviceIndex(sys);

  let maxFxNnz: i32 = ns * 9 + 16;
  let maxFyNnz: i32 = ns * 2 + 16;
  let maxGxNnz: i32 = 2 * (sys.nMachines * 3 + sys.nIbrs * 4 + sys.nDynLoads + sys.nFacts) + 16;
  let maxGyNnz: i32 = 4 * (pf.yNnz + nb) + 16;

  let fxCsr: ptr<CsrMatrix> = makeModalCsr(pool, ns, ns, maxFxNnz);
  let fyCsr: ptr<CsrMatrix> = makeModalCsr(pool, ns, na, maxFyNnz);
  let gxCsr: ptr<CsrMatrix> = makeModalCsr(pool, na, ns, maxGxNnz);
  let gyCsr: ptr<CsrMatrix> = makeModalCsr(pool, na, na, maxGyNnz);

  assembleSparseFxFy(pool, sys, fxCsr, fyCsr);
  assembleSparseGxGy(sys, gxCsr, gyCsr);

  let sp: ptr<SparseModalResult> = modalSparseShiftInvert(
    pool, ns, na, fxCsr, fyCsr, gxCsr, gyCsr, -0.15, 8, 24
  );
  if ((sp as usize) == 0) {
    return 0 as ptr<ModalAnalysisResult>;
  }

  let nConv: i32 = sp.nConverged;
  let res: ptr<ModalAnalysisResult> = pool.allocBytes(sizeof(ModalAnalysisResult) as i32) as ptr<ModalAnalysisResult>;
  let modes: ptr<ModalMode> = pool.allocBytes((sizeof(ModalMode) as i32) * (nConv if nConv > 0 else 1)) as ptr<ModalMode>;
  let modeStride: usize = sizeof(ModalMode) as usize;

  let minDamp: f64 = 1.0;
  let sawNonZero: bool = false;
  let unstableCount: i32 = 0;

  for (let i: i32 = 0; i < nConv; i += 1) {
    let re: f64 = sp.re[i];
    let im: f64 = sp.im[i];
    let freqHz: f64 = sp.freqHz[i];
    let zeta: f64 = sp.dampingRatio[i];
    let mag: f64 = sqrtF64(re * re + im * im);
    if (mag >= 1.0e-5) {
      if (re > 1.0e-6) {
        unstableCount += 1;
      }
      if (!sawNonZero || zeta < minDamp) {
        minDamp = zeta;
        sawNonZero = true;
      }
    }
    let mp: ptr<ModalMode> = ((modes as usize) + ((i as usize) * modeStride)) as ptr<ModalMode>;
    mp.re = re;
    mp.im = im;
    mp.freqHz = freqHz;
    mp.dampingRatio = zeta;
    mp.dominantState = 0;
    mp.maxParticipation = 0.0;
  }

  res.nStates = ns;
  res.nModes = nConv;
  res.minDampingRatio = minDamp;
  res.unstableCount = unstableCount;
  res.modes = modes;
  res.participation = 0 as ptr<f64>;
  return res;
}

export function psseComputeModalAnalysis(
  pool: ptr<ScratchPool>,
  sys: ptr<RmsDaeSystem>
): ptr<ModalAnalysisResult> {
  let ns: i32 = sys.nStates;
  let na: i32 = sys.nAlg;
  if (ns <= 0 || na <= 0) return 0 as ptr<ModalAnalysisResult>;

  if (sys.nBuses > 64 || na > 128) {
    return psseComputeModalAnalysisSparse(pool, sys);
  }

  let sc: ScratchScope = pool.scope();
  let f0: ptr<f64> = sc.allocF64(ns);
  let g0: ptr<f64> = sc.allocF64(na);
  let fPert: ptr<f64> = sc.allocF64(ns);
  let gPert: ptr<f64> = sc.allocF64(na);
  let fx: ptr<f64> = sc.allocF64(ns * ns);
  let fy: ptr<f64> = sc.allocF64(ns * na);
  let gx: ptr<f64> = sc.allocF64(na * ns);
  let gy: ptr<f64> = sc.allocF64(na * na);
  let aOut: ptr<f64> = sc.allocF64(ns * ns);

  rmsDaeEvalF(sys, sys.x, sys.y, f0);
  rmsDaeEvalG(sys, sys.x, sys.y, g0);

  for (let j: i32 = 0; j < ns; j += 1) {
    let orig: f64 = sys.x[j];
    let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
    sys.x[j] = orig + eps;
    rmsDaeEvalF(sys, sys.x, sys.y, fPert);
    rmsDaeEvalG(sys, sys.x, sys.y, gPert);
    sys.x[j] = orig;
    for (let r: i32 = 0; r < ns; r += 1) {
      fx[r * ns + j] = (fPert[r] - f0[r]) / eps;
    }
    for (let r: i32 = 0; r < na; r += 1) {
      gx[r * ns + j] = (gPert[r] - g0[r]) / eps;
    }
  }

  for (let j: i32 = 0; j < na; j += 1) {
    let orig: f64 = sys.y[j];
    let eps: f64 = 1.0e-7 * (1.0 + fabs(orig));
    sys.y[j] = orig + eps;
    rmsDaeEvalF(sys, sys.x, sys.y, fPert);
    rmsDaeEvalG(sys, sys.x, sys.y, gPert);
    sys.y[j] = orig;
    for (let r: i32 = 0; r < ns; r += 1) {
      fy[r * na + j] = (fPert[r] - f0[r]) / eps;
    }
    for (let r: i32 = 0; r < na; r += 1) {
      gy[r * na + j] = (gPert[r] - g0[r]) / eps;
    }
  }

  let ok: bool = modalReduceStateMatrix(pool, ns, na, fx, fy, gx, gy, aOut);
  if (!ok) {
    return 0 as ptr<ModalAnalysisResult>;
  }
  return modalAnalyzeMatrix(pool, aOut, ns);
}

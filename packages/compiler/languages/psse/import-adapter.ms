// SPDX-License-Identifier: AGPL-3.0-or-later
// Polyglot Import Adapter for PSS/E (.raw + .dyr) -> PolyglotImportResult (DAE, Ontology, DataTable).

import { stdAlloc } from "../../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import { asinF64, clampF64, fabs, MATH_PI, MATH_TWO_PI, sinF64 } from "../../std/math/elementary";
import { stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufReset, stdBufStr } from "../../std/text/buf";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_NONE,
  DB_EQ_SIMPLE,
  DB_FN_COS,
  DB_FN_SIN,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_MUL,
  DB_OP_SUB,
  daeBuilderNew,
  dbAddEq,
  dbAddVar,
  dbExprBin,
  dbExprCall,
  dbExprDer,
  dbExprNeg,
  dbExprReal,
  dbExprVar,
} from "../../std/dae/dae-builder";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS } from "../../std/dae/dae-model";
import { tableNew, tablePushPtr } from "../../std/data/table";
import {
  ontoAddClass,
  ontoAddDisjoint,
  ontoAddFact,
  ontoAddSubClass,
  ontoClassify,
  ontoDynamicNew,
  ontoFindSymbol,
  ontoIntern,
} from "../../std/formal/ontology";
import { LANG_PSSE, PolyglotImportResult, polyglotResultNew } from "../../std/interop/polyglot-types";
import { DyrModelBank, DyrModelFamily, DyrModelKind, DyrModelRecord } from "../../std/sci/power-models/registry";
import { psseParseRaw, PsseRawCase } from "./raw-parser";
import { psseParseDyr, PsseDyrCase } from "./dyr-parser";

export struct PsseBusRow {
  busId: i32;
  busType: i32;
  vmPu: f64;
  vaDeg: f64;
  pMw: f64;
  qMvar: f64;
  gShuntPu: f64;
  bShuntPu: f64;
}

@no_gc
fn dyrRecAt(bank: ptr<DyrModelBank>, idx: i32): ptr<DyrModelRecord> {
  return ((bank.records as usize) + ((idx * (sizeof(DyrModelRecord) as i32)) as usize)) as ptr<DyrModelRecord>;
}

@no_gc
fn findRawBusIdx(raw: ptr<PsseRawCase>, busNum: i32): i32 {
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busIds[i] == busNum) return i;
  }
  return -1;
}

@no_gc
fn isSyncGenKind(kind: i32): bool {
  return (
    kind == (DyrModelKind.GENCLS as i32) ||
    kind == (DyrModelKind.GENROU as i32) ||
    kind == (DyrModelKind.GENROE as i32) ||
    kind == (DyrModelKind.GENSAL as i32) ||
    kind == (DyrModelKind.GENSAE as i32) ||
    kind == (DyrModelKind.GENTPJ as i32)
  );
}

fn pushPrefixAndId(buf: usize, prefix: ptr<u8>, id: i32): void {
  stdBufReset(buf);
  stdBufStr(buf, prefix);
  stdBufI32(buf, id);
}

fn pushBusGenName(buf: usize, prefix: ptr<u8>, busId: i32, genIdx: i32): void {
  stdBufReset(buf);
  stdBufStr(buf, prefix);
  stdBufI32(buf, busId);
  stdBufStr(buf, "_" as ptr<u8>);
  stdBufI32(buf, genIdx);
}

fn accumExpr(bp: usize, acc: i32, term: i32): i32 {
  if (acc < 0) return term;
  return dbExprBin(bp, DB_OP_ADD, acc, term);
}

@unsafe
export fn psseToDae(rawPtr: usize, dyrPtr: usize, namePtr: usize, nameLen: i32): usize {
  let effNamePtr: usize = namePtr;
  let effNameLen: i32 = nameLen;
  if (effNamePtr == 0 || effNameLen <= 0) {
    effNamePtr = "PsseCase" as ptr<u8> as usize;
    effNameLen = 8;
  }
  let bp: usize = daeBuilderNew(effNamePtr, effNameLen);
  if (rawPtr == 0) return bp;

  let raw: ptr<PsseRawCase> = rawPtr as ptr<PsseRawCase>;
  let nBuses: i32 = raw.nBuses;
  if (nBuses <= 0) return bp;

  let sbase: f64 = raw.sbase > 0.0 ? raw.sbase : 100.0;
  let nameBuf: usize = stdBufNew(64);

  // 1. Add bus voltage angle (theta_<busNum>) and magnitude (V_<busNum>) variables
  let thetaVars: ptr<i32> = stdAlloc(nBuses * 4) as ptr<i32>;
  let vVars: ptr<i32> = stdAlloc(nBuses * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nBuses; i += 1) {
    let busId: i32 = raw.busIds[i];
    let vm0: f64 = raw.busVm[i] > 0.0 ? raw.busVm[i] : 1.0;
    let va0: f64 = raw.busVaRad[i];

    pushPrefixAndId(nameBuf, "theta_" as ptr<u8>, busId);
    thetaVars[i] = dbAddVar(
      bp,
      stdBufDataPtr(nameBuf),
      stdBufLen(nameBuf),
      DAE_TYPE_REAL,
      DAE_VAR_CONTINUOUS,
      DAE_CAUS_LOCAL,
      DAE_VFLAG_NONE,
      va0
    );

    pushPrefixAndId(nameBuf, "V_" as ptr<u8>, busId);
    vVars[i] = dbAddVar(
      bp,
      stdBufDataPtr(nameBuf),
      stdBufLen(nameBuf),
      DAE_TYPE_REAL,
      DAE_VAR_CONTINUOUS,
      DAE_CAUS_LOCAL,
      DAE_VFLAG_NONE,
      vm0
    );
  }

  // 2. Build Y-bus admittance matrix (G + jB) from branches, transformers, and shunts
  let nn: i32 = nBuses * nBuses;
  let gBus: ptr<f64> = stdAlloc(nn * 8) as ptr<f64>;
  let bBus: ptr<f64> = stdAlloc(nn * 8) as ptr<f64>;
  for (let i: i32 = 0; i < nn; i += 1) {
    gBus[i] = 0.0;
    bBus[i] = 0.0;
  }
  for (let i: i32 = 0; i < nBuses; i += 1) {
    gBus[i * nBuses + i] = raw.busGShuntPu[i];
    bBus[i * nBuses + i] = raw.busBShuntPu[i];
  }
  for (let k: i32 = 0; k < raw.nBranches; k += 1) {
    let f: i32 = raw.brFrom[k];
    let t: i32 = raw.brTo[k];
    if (f < 0 || f >= nBuses || t < 0 || t >= nBuses) continue;
    let r: f64 = raw.brR[k];
    let x: f64 = raw.brX[k];
    let denom: f64 = r * r + x * x;
    if (denom < 1.0e-12) denom = 1.0e-12;
    let gs: f64 = r / denom;
    let bs: f64 = -x / denom;
    let bHalf: f64 = 0.5 * raw.brB[k];
    let tap: f64 = raw.brTap[k] > 1.0e-6 ? raw.brTap[k] : 1.0;
    let tap2: f64 = tap * tap;

    gBus[f * nBuses + f] += gs / tap2;
    bBus[f * nBuses + f] += (bs + bHalf) / tap2;
    gBus[t * nBuses + t] += gs;
    bBus[t * nBuses + t] += bs + bHalf;

    let gFt: f64 = -gs / tap;
    let bFt: f64 = -bs / tap;
    gBus[f * nBuses + t] += gFt;
    bBus[f * nBuses + t] += bFt;
    gBus[t * nBuses + f] += gFt;
    bBus[t * nBuses + f] += bFt;
  }

  // 3. Emit nodal AC power flow / slack / PV boundary equations (2 equations per bus -> square)
  for (let i: i32 = 0; i < nBuses; i += 1) {
    let bt: i32 = raw.busTypes[i]; // 0=Slack (ide 3), 1=PV (ide 2), 2=PQ (ide 1)
    let vm0: f64 = raw.busVm[i] > 0.0 ? raw.busVm[i] : 1.0;
    let va0: f64 = raw.busVaRad[i];
    let viE: i32 = dbExprVar(bp, vVars[i]);
    let tiE: i32 = dbExprVar(bp, thetaVars[i]);

    if (bt == 0) {
      dbAddEq(bp, DB_EQ_SIMPLE, viE, dbExprReal(bp, vm0), 0);
      dbAddEq(bp, DB_EQ_SIMPLE, tiE, dbExprReal(bp, va0), 0);
      continue;
    }

    if (bt == 1) {
      dbAddEq(bp, DB_EQ_SIMPLE, viE, dbExprReal(bp, vm0), 0);
    }

    // Active power injection P_i(V, theta) = P_spec_pu
    let pAcc: i32 = -1;
    let qAcc: i32 = -1;
    let rowOff: i32 = i * nBuses;
    for (let j: i32 = 0; j < nBuses; j += 1) {
      let gij: f64 = gBus[rowOff + j];
      let bij: f64 = bBus[rowOff + j];
      if (fabs(gij) <= 1.0e-12 && fabs(bij) <= 1.0e-12) continue;

      if (j == i) {
        let vi2: i32 = dbExprBin(bp, DB_OP_MUL, viE, viE);
        if (fabs(gij) > 1.0e-12) {
          pAcc = accumExpr(bp, pAcc, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, gij), vi2));
        }
        if (bt != 1 && fabs(bij) > 1.0e-12) {
          qAcc = accumExpr(bp, qAcc, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, -bij), vi2));
        }
      } else {
        let vjE: i32 = dbExprVar(bp, vVars[j]);
        let tjE: i32 = dbExprVar(bp, thetaVars[j]);
        let vivj: i32 = dbExprBin(bp, DB_OP_MUL, viE, vjE);
        let dTheta: i32 = dbExprBin(bp, DB_OP_SUB, tiE, tjE);
        let cE: i32 = dbExprCall(bp, DB_FN_COS, dTheta, -1);
        let sE: i32 = dbExprCall(bp, DB_FN_SIN, dTheta, -1);

        let pInner: i32 = -1;
        if (fabs(gij) > 1.0e-12) {
          pInner = accumExpr(bp, pInner, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, gij), cE));
        }
        if (fabs(bij) > 1.0e-12) {
          pInner = accumExpr(bp, pInner, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, bij), sE));
        }
        if (pInner >= 0) {
          pAcc = accumExpr(bp, pAcc, dbExprBin(bp, DB_OP_MUL, vivj, pInner));
        }

        if (bt != 1) {
          let qInner: i32 = -1;
          if (fabs(gij) > 1.0e-12) {
            qInner = accumExpr(bp, qInner, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, gij), sE));
          }
          if (fabs(bij) > 1.0e-12) {
            qInner = accumExpr(bp, qInner, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, -bij), cE));
          }
          if (qInner >= 0) {
            qAcc = accumExpr(bp, qAcc, dbExprBin(bp, DB_OP_MUL, vivj, qInner));
          }
        }
      }
    }

    let pSpecPu: f64 = raw.busPMw[i] / sbase;
    if (pAcc < 0) pAcc = dbExprReal(bp, 0.0);
    dbAddEq(bp, DB_EQ_SIMPLE, pAcc, dbExprReal(bp, pSpecPu), 0);

    if (bt != 1) {
      let qSpecPu: f64 = raw.busQMvar[i] / sbase;
      if (qAcc < 0) qAcc = dbExprReal(bp, 0.0);
      dbAddEq(bp, DB_EQ_SIMPLE, qAcc, dbExprReal(bp, qSpecPu), 0);
    }
  }

  // 4. Add dynamic generator swing equations (+ attached exciter & governor) from PsseDyrCase
  if (dyrPtr != 0) {
    let dyr: ptr<PsseDyrCase> = dyrPtr as ptr<PsseDyrCase>;
    if ((dyr.bank as usize) != 0 && dyr.bank.count > 0) {
      let bank: ptr<DyrModelBank> = dyr.bank;
      let busGenCnt: ptr<i32> = stdAlloc(nBuses * 4) as ptr<i32>;
      for (let i: i32 = 0; i < nBuses; i += 1) busGenCnt[i] = 0;

      let omegaB: f64 = MATH_TWO_PI * 60.0;

      for (let i: i32 = 0; i < bank.count; i += 1) {
        let rec: ptr<DyrModelRecord> = dyrRecAt(bank, i);
        if (!isSyncGenKind(rec.kind)) continue;
        let busIdx: i32 = findRawBusIdx(raw, rec.busNum);
        if (busIdx < 0) continue;

        busGenCnt[busIdx] += 1;
        let genOrd: i32 = busGenCnt[busIdx];
        let busId: i32 = raw.busIds[busIdx];

        let p: ptr<f64> = rec.params;
        let pc: i32 = rec.paramCount;
        let hSec: f64 = 4.0;
        let dPu: f64 = 1.0;
        let xdp: f64 = 0.3;

        if (rec.kind == (DyrModelKind.GENCLS as i32)) {
          hSec = pc > 0 && p[0] > 0.0 ? p[0] : 4.0;
          dPu = pc > 1 && p[1] >= 0.0 ? p[1] : 1.0;
          xdp = 0.3;
        } else if (rec.kind == (DyrModelKind.GENSAL as i32) || rec.kind == (DyrModelKind.GENSAE as i32)) {
          hSec = pc > 3 && p[3] > 0.0 ? p[3] : 4.0;
          dPu = pc > 4 && p[4] >= 0.0 ? p[4] : 1.0;
          xdp = pc > 7 && p[7] > 1.0e-4 ? p[7] : 0.35;
        } else {
          // GENROU / GENROE / GENTPJ
          hSec = pc > 4 && p[4] > 0.0 ? p[4] : 4.0;
          dPu = pc > 5 && p[5] >= 0.0 ? p[5] : 1.0;
          xdp = pc > 8 && p[8] > 1.0e-4 ? p[8] : 0.3;
        }

        // Look up co-located Exciter and Governor on the same bus
        let hasExc: bool = false;
        let ka: f64 = 100.0;
        let ta: f64 = 0.05;
        let hasGov: bool = false;
        let rDroop: f64 = 0.05;
        let tGov: f64 = 0.5;

        for (let j: i32 = 0; j < bank.count; j += 1) {
          let aux: ptr<DyrModelRecord> = dyrRecAt(bank, j);
          if (aux.busNum != rec.busNum) continue;
          let ap: ptr<f64> = aux.params;
          let apc: i32 = aux.paramCount;
          if (!hasExc && aux.family == (DyrModelFamily.Exciter as i32)) {
            if (aux.kind == (DyrModelKind.SEXS as i32)) {
              ka = apc > 2 && ap[2] > 0.0 ? ap[2] : 100.0;
              ta = apc > 3 && ap[3] > 1.0e-3 ? ap[3] : 0.05;
            } else if (aux.kind == (DyrModelKind.ESST1A as i32)) {
              ka = apc > 7 && ap[7] > 0.0 ? ap[7] : 200.0;
              ta = apc > 8 && ap[8] > 1.0e-3 ? ap[8] : 0.02;
            } else if (aux.kind == (DyrModelKind.EXST1 as i32)) {
              ka = apc > 4 && ap[4] > 0.0 ? ap[4] : 100.0;
              ta = apc > 5 && ap[5] > 1.0e-3 ? ap[5] : 0.02;
            } else {
              ka = apc > 1 && ap[1] > 0.0 ? ap[1] : 100.0;
              ta = apc > 2 && ap[2] > 1.0e-3 ? ap[2] : 0.04;
            }
            hasExc = true;
          } else if (!hasGov && aux.family == (DyrModelFamily.Governor as i32)) {
            rDroop = apc > 0 && ap[0] > 1.0e-4 ? ap[0] : 0.05;
            tGov = apc > 1 && ap[1] > 1.0e-3 ? ap[1] : 0.5;
            hasGov = true;
          }
        }

        let v0: f64 = raw.busVm[busIdx] > 0.0 ? raw.busVm[busIdx] : 1.0;
        let theta0: f64 = raw.busVaRad[busIdx];
        let efd0: f64 = v0 > 1.0 ? v0 + 0.06 : 1.08;
        let pGenPu: f64 = raw.busPMw[busIdx] / sbase;
        if (pGenPu <= 0.0) pGenPu = 0.5;
        let pMaxPu: f64 = (efd0 * v0) / xdp;
        let sinRatio: f64 = clampF64(pGenPu / pMaxPu, -0.85, 0.85);
        let delta0: f64 = theta0 + asinF64(sinRatio);
        let pe0: f64 = pMaxPu * sinF64(delta0 - theta0);

        pushBusGenName(nameBuf, "delta_" as ptr<u8>, busId, genOrd);
        let deltaV: i32 = dbAddVar(
          bp, stdBufDataPtr(nameBuf), stdBufLen(nameBuf),
          DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, delta0
        );

        pushBusGenName(nameBuf, "omega_" as ptr<u8>, busId, genOrd);
        let omegaV: i32 = dbAddVar(
          bp, stdBufDataPtr(nameBuf), stdBufLen(nameBuf),
          DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 1.0
        );

        pushBusGenName(nameBuf, "Pe_" as ptr<u8>, busId, genOrd);
        let peV: i32 = dbAddVar(
          bp, stdBufDataPtr(nameBuf), stdBufLen(nameBuf),
          DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, pe0
        );

        let deltaE: i32 = dbExprVar(bp, deltaV);
        let omegaE: i32 = dbExprVar(bp, omegaV);
        let peE: i32 = dbExprVar(bp, peV);
        let vBusE: i32 = dbExprVar(bp, vVars[busIdx]);
        let tBusE: i32 = dbExprVar(bp, thetaVars[busIdx]);

        // Optional Exciter state Efd_<bus>_<id>
        let efdE: i32 = dbExprReal(bp, efd0);
        if (hasExc) {
          pushBusGenName(nameBuf, "Efd_" as ptr<u8>, busId, genOrd);
          let efdV: i32 = dbAddVar(
            bp, stdBufDataPtr(nameBuf), stdBufLen(nameBuf),
            DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, efd0
          );
          efdE = dbExprVar(bp, efdV);
          // Ta * der(Efd) = Efd0 + Ka * (Vref - V_bus) - Efd
          let vErr: i32 = dbExprBin(bp, DB_OP_SUB, dbExprReal(bp, v0), vBusE);
          let excTarget: i32 = dbExprBin(
            bp, DB_OP_ADD, dbExprReal(bp, efd0), dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, ka), vErr)
          );
          let excRhs: i32 = dbExprBin(bp, DB_OP_SUB, excTarget, efdE);
          let excLhs: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, ta), dbExprDer(bp, efdE));
          dbAddEq(bp, DB_EQ_SIMPLE, excLhs, excRhs, 0);
        }

        // Optional Governor state Pm_<bus>_<id>
        let pmE: i32 = dbExprReal(bp, pe0);
        let dOmega: i32 = dbExprBin(bp, DB_OP_SUB, omegaE, dbExprReal(bp, 1.0));
        if (hasGov) {
          pushBusGenName(nameBuf, "Pm_" as ptr<u8>, busId, genOrd);
          let pmV: i32 = dbAddVar(
            bp, stdBufDataPtr(nameBuf), stdBufLen(nameBuf),
            DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, pe0
          );
          pmE = dbExprVar(bp, pmV);
          // T_gov * der(Pm) = Pm0 - Pm - (1/R) * (omega - 1.0)
          let droopTerm: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, 1.0 / rDroop), dOmega);
          let govRhs: i32 = dbExprBin(
            bp, DB_OP_SUB, dbExprBin(bp, DB_OP_SUB, dbExprReal(bp, pe0), pmE), droopTerm
          );
          let govLhs: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, tGov), dbExprDer(bp, pmE));
          dbAddEq(bp, DB_EQ_SIMPLE, govLhs, govRhs, 0);
        }

        // Swing equation 1: der(delta) = omega_b * (omega - 1.0)
        let derDeltaE: i32 = dbExprDer(bp, deltaE);
        let sw1Rhs: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, omegaB), dOmega);
        dbAddEq(bp, DB_EQ_SIMPLE, derDeltaE, sw1Rhs, 0);

        // Swing equation 2: 2.0 * H * der(omega) = Pm - Pe - D * (omega - 1.0)
        let sw2Lhs: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, 2.0 * hSec), dbExprDer(bp, omegaE));
        let pmMinusPe: i32 = dbExprBin(bp, DB_OP_SUB, pmE, peE);
        let sw2Rhs: i32 = dPu > 0.0
          ? dbExprBin(bp, DB_OP_SUB, pmMinusPe, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, dPu), dOmega))
          : pmMinusPe;
        dbAddEq(bp, DB_EQ_SIMPLE, sw2Lhs, sw2Rhs, 0);

        // Electrical power coupling: Pe = (Efd * V_bus / Xdp) * sin(delta - theta_bus)
        let efdVbus: i32 = dbExprBin(bp, DB_OP_MUL, efdE, vBusE);
        let pGain: i32 = dbExprBin(bp, DB_OP_DIV, efdVbus, dbExprReal(bp, xdp));
        let sinDelta: i32 = dbExprCall(bp, DB_FN_SIN, dbExprBin(bp, DB_OP_SUB, deltaE, tBusE), -1);
        let peCoupling: i32 = dbExprBin(bp, DB_OP_MUL, pGain, sinDelta);
        dbAddEq(bp, DB_EQ_SIMPLE, peE, peCoupling, 0);
      }
    }
  }

  return bp;
}

fn internPrefixedId(oPtr: usize, buf: usize, prefix: ptr<u8>, id: i32): i32 {
  pushPrefixAndId(buf, prefix, id);
  return ontoIntern(oPtr, stdBufDataPtr(buf), stdBufLen(buf));
}

@unsafe
export fn psseToOntology(rawPtr: usize, dyrPtr: usize): usize {
  let oPtr: usize = ontoDynamicNew();

  // TBox taxonomy
  let cBus: i32 = ontoAddClass(oPtr, "Bus" as ptr<u8> as usize, 3);
  let cSlack: i32 = ontoAddClass(oPtr, "SlackBus" as ptr<u8> as usize, 8);
  let cPv: i32 = ontoAddClass(oPtr, "PVBus" as ptr<u8> as usize, 5);
  let cPq: i32 = ontoAddClass(oPtr, "PQBus" as ptr<u8> as usize, 5);
  ontoAddSubClass(oPtr, cSlack, cBus);
  ontoAddSubClass(oPtr, cPv, cBus);
  ontoAddSubClass(oPtr, cPq, cBus);
  ontoAddDisjoint(oPtr, cSlack, cPv);
  ontoAddDisjoint(oPtr, cSlack, cPq);
  ontoAddDisjoint(oPtr, cPv, cPq);

  let cGen: i32 = ontoAddClass(oPtr, "Generator" as ptr<u8> as usize, 9);
  let cBranch: i32 = ontoAddClass(oPtr, "Branch" as ptr<u8> as usize, 6);
  let cXfmr: i32 = ontoAddClass(oPtr, "Transformer" as ptr<u8> as usize, 11);
  ontoAddSubClass(oPtr, cXfmr, cBranch);
  let cLoad: i32 = ontoAddClass(oPtr, "Load" as ptr<u8> as usize, 4);

  let cDyn: i32 = ontoAddClass(oPtr, "DynamicModel" as ptr<u8> as usize, 12);
  let cExc: i32 = ontoAddClass(oPtr, "Exciter" as ptr<u8> as usize, 7);
  let cGov: i32 = ontoAddClass(oPtr, "Governor" as ptr<u8> as usize, 8);
  ontoAddSubClass(oPtr, cExc, cDyn);
  ontoAddSubClass(oPtr, cGov, cDyn);

  // Predicates
  let pTypeOf: i32 = ontoIntern(oPtr, "typeOf" as ptr<u8> as usize, 6);
  let pConnTo: i32 = ontoIntern(oPtr, "connectedTo" as ptr<u8> as usize, 11);
  let pAttTo: i32 = ontoIntern(oPtr, "attachedTo" as ptr<u8> as usize, 10);
  let pIsA: i32 = ontoFindSymbol(oPtr, "isA" as ptr<u8> as usize, 3);

  let nameBuf: usize = stdBufNew(64);

  if (rawPtr != 0) {
    let raw: ptr<PsseRawCase> = rawPtr as ptr<PsseRawCase>;
    let nBuses: i32 = raw.nBuses;
    let busSyms: ptr<i32> = stdAlloc((nBuses > 0 ? nBuses : 1) * 4) as ptr<i32>;

    // Buses + implicit Generators & Loads
    for (let i: i32 = 0; i < nBuses; i += 1) {
      let busId: i32 = raw.busIds[i];
      let bSym: i32 = internPrefixedId(oPtr, nameBuf, "bus_" as ptr<u8>, busId);
      busSyms[i] = bSym;
      if (bSym <= 0) continue;

      let bt: i32 = raw.busTypes[i];
      let bCls: i32 = bt == 0 ? cSlack : (bt == 1 ? cPv : cPq);
      ontoAddFact(oPtr, pTypeOf, bSym, bCls, 0, 1);
      if (pIsA > 0) ontoAddFact(oPtr, pIsA, bSym, bCls, 0, 1);

      if (bt == 0 || bt == 1 || raw.busPMw[i] > 0.0) {
        let gSym: i32 = internPrefixedId(oPtr, nameBuf, "gen_" as ptr<u8>, busId);
        if (gSym > 0) {
          ontoAddFact(oPtr, pTypeOf, gSym, cGen, 0, 1);
          if (pIsA > 0) ontoAddFact(oPtr, pIsA, gSym, cGen, 0, 1);
          ontoAddFact(oPtr, pAttTo, gSym, bSym, 0, 1);
        }
      }

      if (raw.busPMw[i] < 0.0 || raw.busQMvar[i] < 0.0) {
        let lSym: i32 = internPrefixedId(oPtr, nameBuf, "load_" as ptr<u8>, busId);
        if (lSym > 0) {
          ontoAddFact(oPtr, pTypeOf, lSym, cLoad, 0, 1);
          if (pIsA > 0) ontoAddFact(oPtr, pIsA, lSym, cLoad, 0, 1);
          ontoAddFact(oPtr, pAttTo, lSym, bSym, 0, 1);
        }
      }
    }

    // Branches & Transformers
    for (let k: i32 = 0; k < raw.nBranches; k += 1) {
      let fIdx: i32 = raw.brFrom[k];
      let tIdx: i32 = raw.brTo[k];
      if (fIdx < 0 || fIdx >= nBuses || tIdx < 0 || tIdx >= nBuses) continue;
      let isXfmr: bool = fabs(raw.brTap[k] - 1.0) > 1.0e-6;
      let brSym: i32 = internPrefixedId(oPtr, nameBuf, isXfmr ? ("xfmr_" as ptr<u8>) : ("branch_" as ptr<u8>), k + 1);
      let brCls: i32 = isXfmr ? cXfmr : cBranch;
      if (brSym > 0) {
        ontoAddFact(oPtr, pTypeOf, brSym, brCls, 0, 1);
        if (pIsA > 0) ontoAddFact(oPtr, pIsA, brSym, brCls, 0, 1);
        if (busSyms[fIdx] > 0) ontoAddFact(oPtr, pConnTo, brSym, busSyms[fIdx], 0, 1);
        if (busSyms[tIdx] > 0) ontoAddFact(oPtr, pConnTo, brSym, busSyms[tIdx], 0, 1);
      }
      if (busSyms[fIdx] > 0 && busSyms[tIdx] > 0) {
        ontoAddFact(oPtr, pConnTo, busSyms[fIdx], busSyms[tIdx], 0, 1);
      }
    }
  }

  // Dynamic machine / exciter / governor records
  if (dyrPtr != 0) {
    let dyr: ptr<PsseDyrCase> = dyrPtr as ptr<PsseDyrCase>;
    if ((dyr.bank as usize) != 0 && dyr.bank.count > 0) {
      let bank: ptr<DyrModelBank> = dyr.bank;
      for (let i: i32 = 0; i < bank.count; i += 1) {
        let rec: ptr<DyrModelRecord> = dyrRecAt(bank, i);
        let bSym: i32 = internPrefixedId(oPtr, nameBuf, "bus_" as ptr<u8>, rec.busNum);
        let dCls: i32 = cDyn;
        let prefix: ptr<u8> = "dyn_" as ptr<u8>;
        if (rec.family == (DyrModelFamily.Exciter as i32) || rec.family == (DyrModelFamily.Limiter as i32)) {
          dCls = cExc;
          prefix = "exc_" as ptr<u8>;
        } else if (rec.family == (DyrModelFamily.Governor as i32)) {
          dCls = cGov;
          prefix = "gov_" as ptr<u8>;
        } else if (rec.family == (DyrModelFamily.Generator as i32)) {
          dCls = cDyn;
          prefix = "mach_" as ptr<u8>;
        }
        pushBusGenName(nameBuf, prefix, rec.busNum, i + 1);
        let dSym: i32 = ontoIntern(oPtr, stdBufDataPtr(nameBuf), stdBufLen(nameBuf));
        if (dSym > 0) {
          ontoAddFact(oPtr, pTypeOf, dSym, dCls, 0, 1);
          if (pIsA > 0) ontoAddFact(oPtr, pIsA, dSym, dCls, 0, 1);
          if (bSym > 0) ontoAddFact(oPtr, pAttTo, dSym, bSym, 0, 1);
        }
      }
    }
  }

  ontoClassify(oPtr);
  return oPtr;
}

@unsafe
export fn psseToTable(rawPtr: usize): usize {
  if (rawPtr == 0) return tableNew(0, 8);
  let raw: ptr<PsseRawCase> = rawPtr as ptr<PsseRawCase>;
  let count: i32 = raw.nBuses;
  let dt: usize = tableNew(count, 8);
  let radToDeg: f64 = 180.0 / MATH_PI;
  for (let i: i32 = 0; i < count; i += 1) {
    let rp: usize = stdAlloc(sizeof(PsseBusRow));
    let row: PsseBusRow = changetype<PsseBusRow>(rp);
    row.busId = raw.busIds[i];
    row.busType = raw.busTypes[i];
    row.vmPu = raw.busVm[i];
    row.vaDeg = raw.busVaRad[i] * radToDeg;
    row.pMw = raw.busPMw[i];
    row.qMvar = raw.busQMvar[i];
    row.gShuntPu = raw.busGShuntPu[i];
    row.bShuntPu = raw.busBShuntPu[i];
    tablePushPtr(dt, rp);
  }
  return dt;
}

@unsafe
export fn psseImportSource(
  rawSrcPtr: usize,
  rawSrcLen: i32,
  dyrSrcPtr: usize,
  dyrSrcLen: i32,
  targetPtr: usize,
  targetLen: i32
): usize {
  let resPtr: usize = polyglotResultNew(LANG_PSSE);
  let r: PolyglotImportResult = changetype<PolyglotImportResult>(resPtr);

  if (rawSrcPtr == 0 || rawSrcLen <= 0) {
    if (dyrSrcPtr != 0 && dyrSrcLen > 0) {
      let pool: ptr<ScratchPool> = scratchPoolNew(4 * 1024 * 1024);
      let dyr: ptr<PsseDyrCase> = psseParseDyr(pool, dyrSrcPtr, dyrSrcLen);
      if ((dyr as usize) != 0) {
        r.auxPtr = dyr as usize;
        r.daePtr = daeBuilderNew(targetLen > 0 ? targetPtr : ("PsseDyr" as usize), targetLen > 0 ? targetLen : 7);
        r.ontoPtr = psseToOntology(0, dyr as usize);
        r.tablePtr = tableNew(0, 8);
        return resPtr;
      }
    }
    r.errCount = 1;
    r.tablePtr = tableNew(0, 8);
    return resPtr;
  }

  let pool: ptr<ScratchPool> = scratchPoolNew(8 * 1024 * 1024);
  let raw: ptr<PsseRawCase> = psseParseRaw(pool, rawSrcPtr, rawSrcLen);
  if ((raw as usize) == 0 || raw.nBuses <= 0) {
    r.errCount = 1;
    r.tablePtr = tableNew(0, 8);
    return resPtr;
  }

  let dyr: ptr<PsseDyrCase> = 0 as ptr<PsseDyrCase>;
  if (dyrSrcPtr != 0 && dyrSrcLen > 0) {
    dyr = psseParseDyr(pool, dyrSrcPtr, dyrSrcLen);
  }

  r.auxPtr = raw as usize;
  r.daePtr = psseToDae(raw as usize, dyr as usize, targetPtr, targetLen);
  r.ontoPtr = psseToOntology(raw as usize, dyr as usize);
  r.tablePtr = psseToTable(raw as usize);
  return resPtr;
}

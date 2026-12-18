// SPDX-License-Identifier: AGPL-3.0-or-later
// PSCAD (.pscx) Polyglot Import Adapter:
// Lowers PscadCircuit into DaeBuilder (nodal MNA + KCL), OntologyModel, DataTable,
// and PolyglotImportResult.

import { stdAlloc } from "../../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import { MATH_TWO_PI } from "../../std/math/elementary";
import { StdBuf, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufReset, stdBufStr } from "../../std/text/buf";
import { DataTable, tableNew } from "../../std/data/table";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS } from "../../std/dae/dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_NONE,
  DB_EQ_SIMPLE,
  DB_FN_COS,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_GE,
  DB_OP_LT,
  DB_OP_MUL,
  DB_OP_SUB,
  daeBuilderNew,
  dbAddEq,
  dbAddVar,
  dbExprBin,
  dbExprCall,
  dbExprDer,
  dbExprIf,
  dbExprNeg,
  dbExprReal,
  dbExprTime,
  dbExprVar,
  dbSetVarUnit,
} from "../../std/dae/dae-builder";
import {
  ontoAddClass,
  ontoAddDisjoint,
  ontoAddFact,
  ontoAddSubClass,
  ontoAddSymmetric,
  ontoClassify,
  ontoDynamicNew,
  ontoFindSymbol,
  ontoIntern,
} from "../../std/knowledge/ontology";
import { LANG_PSCAD, PolyglotImportResult, langStemName, polyglotResultNew } from "../../std/interop/polyglot-types";
import { PscadCircuit, pscadParsePscx } from "./pscx-parser";

function fmtIndexedName(buf: usize, prefix: ptr<u8>, idx: i32): void {
  stdBufReset(buf);
  stdBufStr(buf, prefix);
  stdBufI32(buf, idx);
}

function addVoltageVar(bp: usize, nameBuf: usize, prefix: ptr<u8>, idx: i32): i32 {
  fmtIndexedName(nameBuf, prefix, idx);
  let vid: i32 = dbAddVar(
    bp,
    stdBufDataPtr(nameBuf),
    stdBufLen(nameBuf),
    DAE_TYPE_REAL,
    DAE_VAR_CONTINUOUS,
    DAE_CAUS_LOCAL,
    DAE_VFLAG_NONE,
    0.0
  );
  dbSetVarUnit(bp, vid, "V" as usize, 1);
  return vid;
}

function addCurrentVar(bp: usize, nameBuf: usize, prefix: ptr<u8>, idx: i32): i32 {
  fmtIndexedName(nameBuf, prefix, idx);
  let vid: i32 = dbAddVar(
    bp,
    stdBufDataPtr(nameBuf),
    stdBufLen(nameBuf),
    DAE_TYPE_REAL,
    DAE_VAR_CONTINUOUS,
    DAE_CAUS_LOCAL,
    DAE_VFLAG_FLOW,
    0.0
  );
  dbSetVarUnit(bp, vid, "A" as usize, 1);
  return vid;
}

function nodeVoltageExpr(bp: usize, vVars: ptr<i32>, nNodes: i32, nodeIdx: i32): i32 {
  if (nodeIdx >= 0 && nodeIdx < nNodes) {
    return dbExprVar(bp, vVars[nodeIdx]);
  }
  return dbExprReal(bp, 0.0);
}

function branchVoltageDiffExpr(bp: usize, vVars: ptr<i32>, nNodes: i32, fromN: i32, toN: i32): i32 {
  let hasFrom: bool = fromN >= 0 && fromN < nNodes;
  let hasTo: bool = toN >= 0 && toN < nNodes;
  if (hasFrom && hasTo) {
    if (fromN == toN) return dbExprReal(bp, 0.0);
    return dbExprBin(bp, DB_OP_SUB, dbExprVar(bp, vVars[fromN]), dbExprVar(bp, vVars[toN]));
  }
  if (hasFrom) return dbExprVar(bp, vVars[fromN]);
  if (hasTo) return dbExprNeg(bp, dbExprVar(bp, vVars[toN]));
  return dbExprReal(bp, 0.0);
}

function accumKclTerm(bp: usize, nodeKcl: ptr<i32>, nNodes: i32, nodeIdx: i32, termExpr: i32, sign: i32): void {
  if (nodeIdx < 0 || nodeIdx >= nNodes) return;
  if (nodeKcl[nodeIdx] < 0) {
    nodeKcl[nodeIdx] = termExpr if sign > 0 else dbExprNeg(bp, termExpr);
  } else {
    nodeKcl[nodeIdx] = dbExprBin(bp, DB_OP_ADD if sign > 0 else DB_OP_SUB, nodeKcl[nodeIdx], termExpr);
  }
}

export function pscadToDae(circPtr: usize, namePtr: usize, nameLen: i32): usize {
  let effNamePtr: usize = namePtr if (namePtr != 0 && nameLen > 0) else ("PscadCircuit" as usize);
  let effNameLen: i32 = nameLen if (namePtr != 0 && nameLen > 0) else 12;
  let bp: usize = daeBuilderNew(effNamePtr, effNameLen);
  if (circPtr == 0) return bp;

  let c: ptr<PscadCircuit> = circPtr as ptr<PscadCircuit>;
  let nNodes: i32 = c.nNodes;
  if (nNodes <= 0) return bp;

  let nameBuf: StdBuf = stdBufNew(64);
  let vVars: ptr<i32> = stdAlloc(nNodes * 4) as ptr<i32>;
  let nodeKcl: ptr<i32> = stdAlloc(nNodes * 4) as ptr<i32>;
  for (let n: i32 = 0; n < nNodes; n += 1) {
    vVars[n] = addVoltageVar(bp, nameBuf, "v_" as ptr<u8>, n);
    nodeKcl[n] = -1;
  }

  let hasGroundRef: bool = c.nSources > 0;
  for (let b: i32 = 0; b < c.nBranches; b += 1) {
    let fromN: i32 = c.brFrom[b];
    let toN: i32 = c.brTo[b];
    if (fromN < 0 || fromN >= nNodes || toN < 0 || toN >= nNodes) {
      hasGroundRef = true;
    }

    let kind: i32 = c.brKind[b];
    let iVar: i32 = addCurrentVar(bp, nameBuf, "i_" as ptr<u8>, b);
    let iExpr: i32 = dbExprVar(bp, iVar);
    let vDiff: i32 = branchVoltageDiffExpr(bp, vVars, nNodes, fromN, toN);

    if (fromN != toN) {
      accumKclTerm(bp, nodeKcl, nNodes, fromN, iExpr, 1);
      accumKclTerm(bp, nodeKcl, nNodes, toN, iExpr, -1);
    }

    if (kind == 1) {
      // Inductor: L * der(i_b) = v_a - v_b
      let lVal: f64 = c.brL[b] if c.brL[b] > 1.0e-15 else 1.0e-6;
      let lhs: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, lVal), dbExprDer(bp, iExpr));
      dbAddEq(bp, DB_EQ_SIMPLE, lhs, vDiff, 0);
    } else if (kind == 2) {
      // Capacitor: C * der(vc_b) = i_b, vc_b = v_a - v_b
      let capVal: f64 = c.brC[b] if c.brC[b] > 1.0e-15 else 1.0e-9;
      let vcVar: i32 = addVoltageVar(bp, nameBuf, "vc_" as ptr<u8>, b);
      let vcExpr: i32 = dbExprVar(bp, vcVar);
      let lhsCap: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, capVal), dbExprDer(bp, vcExpr));
      dbAddEq(bp, DB_EQ_SIMPLE, lhsCap, iExpr, 0);
      dbAddEq(bp, DB_EQ_SIMPLE, vcExpr, vDiff, 0);
    } else if (kind == 3) {
      // Series RL: L * der(i_b) + R * i_b = v_a - v_b
      let rVal: f64 = c.brR[b] if c.brR[b] >= 0.0 else 0.0;
      let lVal: f64 = c.brL[b] if c.brL[b] > 1.0e-15 else 1.0e-6;
      let lTerm: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, lVal), dbExprDer(bp, iExpr));
      let lhs: i32 = dbExprBin(bp, DB_OP_ADD, lTerm, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, rVal), iExpr)) if rVal > 0.0 else lTerm;
      dbAddEq(bp, DB_EQ_SIMPLE, lhs, vDiff, 0);
    } else if (kind == 4) {
      // Series RLC: L * der(i_b) + R * i_b + vc_b = v_a - v_b, C * der(vc_b) = i_b
      let rVal: f64 = c.brR[b] if c.brR[b] >= 0.0 else 0.0;
      let lVal: f64 = c.brL[b] if c.brL[b] > 1.0e-15 else 1.0e-6;
      let capVal: f64 = c.brC[b] if c.brC[b] > 1.0e-15 else 1.0e-9;
      let vcVar: i32 = addVoltageVar(bp, nameBuf, "vc_" as ptr<u8>, b);
      let vcExpr: i32 = dbExprVar(bp, vcVar);
      let lTerm: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, lVal), dbExprDer(bp, iExpr));
      let lhsBase: i32 = dbExprBin(bp, DB_OP_ADD, lTerm, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, rVal), iExpr)) if rVal > 0.0 else lTerm;
      let lhs: i32 = dbExprBin(bp, DB_OP_ADD, lhsBase, vcExpr);
      dbAddEq(bp, DB_EQ_SIMPLE, lhs, vDiff, 0);
      dbAddEq(bp, DB_EQ_SIMPLE, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, capVal), dbExprDer(bp, vcExpr)), iExpr, 0);
    } else if (kind == 5) {
      // Parallel RLC: total branch current i_b = i_R + i_L + i_C
      let rVal: f64 = c.brR[b];
      let lVal: f64 = c.brL[b];
      let capVal: f64 = c.brC[b];
      let sumI: i32 = dbExprBin(bp, DB_OP_DIV, vDiff, dbExprReal(bp, rVal)) if rVal > 1.0e-12 else dbExprReal(bp, 0.0);
      if (lVal > 1.0e-15) {
        let ilVar: i32 = addCurrentVar(bp, nameBuf, "il_" as ptr<u8>, b);
        let ilExpr: i32 = dbExprVar(bp, ilVar);
        dbAddEq(bp, DB_EQ_SIMPLE, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, lVal), dbExprDer(bp, ilExpr)), vDiff, 0);
        sumI = dbExprBin(bp, DB_OP_ADD, sumI, ilExpr) if rVal > 1.0e-12 else ilExpr;
      }
      if (capVal > 1.0e-15) {
        let vcVar: i32 = addVoltageVar(bp, nameBuf, "vc_" as ptr<u8>, b);
        let icVar: i32 = addCurrentVar(bp, nameBuf, "ic_" as ptr<u8>, b);
        let vcExpr: i32 = dbExprVar(bp, vcVar);
        let icExpr: i32 = dbExprVar(bp, icVar);
        dbAddEq(bp, DB_EQ_SIMPLE, vcExpr, vDiff, 0);
        dbAddEq(bp, DB_EQ_SIMPLE, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, capVal), dbExprDer(bp, vcExpr)), icExpr, 0);
        sumI = dbExprBin(bp, DB_OP_ADD, sumI, icExpr) if (rVal > 1.0e-12 || lVal > 1.0e-15) else icExpr;
      }
      dbAddEq(bp, DB_EQ_SIMPLE, iExpr, sumI, 0);
    } else if (kind == 6) {
      // Switch / breaker / timed fault: i_b * R_eff = v_a - v_b
      let rOn: f64 = c.brR[b] if c.brR[b] > 1.0e-9 else 1.0e-4;
      let rOff: f64 = c.brROff[b] if c.brROff[b] > 1.0 else 1.0e8;
      let tOn: f64 = c.brTOn[b];
      let tDur: f64 = c.brTDur[b];
      let rEffExpr: i32 = -1;
      if (tOn > 0.0) {
        let tExpr: i32 = dbExprTime(bp);
        let condOn: i32 = dbExprBin(bp, DB_OP_GE, tExpr, dbExprReal(bp, tOn));
        if (tDur > 0.0) {
          let condBeforeEnd: i32 = dbExprBin(bp, DB_OP_LT, tExpr, dbExprReal(bp, tOn + tDur));
          let closedBranch: i32 = dbExprIf(bp, condBeforeEnd, dbExprReal(bp, rOn), dbExprReal(bp, rOff));
          rEffExpr = dbExprIf(bp, condOn, closedBranch, dbExprReal(bp, rOff));
        } else {
          rEffExpr = dbExprIf(bp, condOn, dbExprReal(bp, rOn), dbExprReal(bp, rOff));
        }
      } else {
        let rEff: f64 = rOn if c.brL[b] > 0.5 else rOff;
        rEffExpr = dbExprReal(bp, rEff);
      }
      dbAddEq(bp, DB_EQ_SIMPLE, dbExprBin(bp, DB_OP_MUL, iExpr, rEffExpr), vDiff, 0);
    } else if (kind == 7) {
      // Bergeron transmission line lumped RL approximation: (Zc * tau) * der(i_b) + R * i_b = v_a - v_b
      let rLine: f64 = c.brR[b] if c.brR[b] >= 0.0 else 0.0;
      let zc: f64 = c.brL[b] if c.brL[b] > 1.0e-3 else 400.0;
      let tau: f64 = c.brC[b] if c.brC[b] > 1.0e-9 else 2.0e-4;
      let lLine: f64 = zc * tau;
      let lTerm: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, lLine), dbExprDer(bp, iExpr));
      let lhs: i32 = dbExprBin(bp, DB_OP_ADD, lTerm, dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, rLine), iExpr)) if rLine > 0.0 else lTerm;
      dbAddEq(bp, DB_EQ_SIMPLE, lhs, vDiff, 0);
    } else {
      // Resistor (kind == 0): i_b = (v_a - v_b) / R
      let rVal: f64 = c.brR[b] if c.brR[b] > 1.0e-12 else 1.0e-6;
      let rhs: i32 = dbExprBin(bp, DB_OP_DIV, vDiff, dbExprReal(bp, rVal));
      dbAddEq(bp, DB_EQ_SIMPLE, iExpr, rhs, 0);
    }
  }

  // Voltage sources connected between ground (0 V) and srcNode[s]
  for (let s: i32 = 0; s < c.nSources; s += 1) {
    let sNode: i32 = c.srcNode[s];
    if (sNode < 0 || sNode >= nNodes) continue;

    let iSrcVar: i32 = addCurrentVar(bp, nameBuf, "i_src_" as ptr<u8>, s);
    let iSrcExpr: i32 = dbExprVar(bp, iSrcVar);
    // i_src_s enters sNode from ground
    accumKclTerm(bp, nodeKcl, nNodes, sNode, iSrcExpr, -1);

    let amp: f64 = c.srcAmp[s];
    let freqHz: f64 = c.srcFreqHz[s];
    let phaseRad: f64 = c.srcPhaseRad[s];
    let rInt: f64 = c.srcRInt[s];

    let vSrcExpr: i32 = -1;
    if (freqHz > 0.0) {
      let omegaT: i32 = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, MATH_TWO_PI * freqHz), dbExprTime(bp));
      let arg: i32 = dbExprBin(bp, DB_OP_ADD, omegaT, dbExprReal(bp, phaseRad)) if phaseRad != 0.0 else omegaT;
      let cosExpr: i32 = dbExprCall(bp, DB_FN_COS, arg, -1);
      vSrcExpr = dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, amp), cosExpr);
    } else {
      vSrcExpr = dbExprReal(bp, amp);
    }

    let vNodeExpr: i32 = nodeVoltageExpr(bp, vVars, nNodes, sNode);
    if (rInt > 1.0e-12) {
      // v_node + i_src * R_int = V_src(t)
      let lhs: i32 = dbExprBin(bp, DB_OP_ADD, vNodeExpr, dbExprBin(bp, DB_OP_MUL, iSrcExpr, dbExprReal(bp, rInt)));
      dbAddEq(bp, DB_EQ_SIMPLE, lhs, vSrcExpr, 0);
    } else {
      // Ideal voltage source: v_node = V_src(t)
      dbAddEq(bp, DB_EQ_SIMPLE, vNodeExpr, vSrcExpr, 0);
    }
  }

  // KCL at every non-ground electrical node (or ground reference if circuit is ungrounded)
  for (let n: i32 = 0; n < nNodes; n += 1) {
    if ((!hasGroundRef && n == 0) || nodeKcl[n] < 0) {
      dbAddEq(bp, DB_EQ_SIMPLE, dbExprVar(bp, vVars[n]), dbExprReal(bp, 0.0), 0);
    } else {
      dbAddEq(bp, DB_EQ_SIMPLE, nodeKcl[n], dbExprReal(bp, 0.0), 0);
    }
  }

  return bp;
}

function ontoAddTypedEntity(
  op: usize,
  pTypeOf: i32,
  pIsA: i32,
  nameBuf: usize,
  prefix: ptr<u8>,
  idx: i32,
  clsSym: i32
): i32 {
  fmtIndexedName(nameBuf, prefix, idx);
  let sym: i32 = ontoIntern(op, stdBufDataPtr(nameBuf), stdBufLen(nameBuf));
  if (sym > 0 && clsSym > 0) {
    if (pTypeOf > 0) ontoAddFact(op, pTypeOf, sym, clsSym, 0, 1);
    if (pIsA > 0) ontoAddFact(op, pIsA, sym, clsSym, 0, 1);
  }
  return sym;
}

export function pscadToOntology(circPtr: usize): usize {
  let op: usize = ontoDynamicNew();

  let cComp: i32 = ontoAddClass(op, "ElectricalComponent" as usize, 19);
  let cPassive: i32 = ontoAddClass(op, "PassiveBranch" as usize, 13);
  let cRes: i32 = ontoAddClass(op, "Resistor" as usize, 8);
  let cInd: i32 = ontoAddClass(op, "Inductor" as usize, 8);
  let cCap: i32 = ontoAddClass(op, "Capacitor" as usize, 9);
  let cSource: i32 = ontoAddClass(op, "Source" as usize, 6);
  let cVSrc: i32 = ontoAddClass(op, "VoltageSource" as usize, 13);
  let cISrc: i32 = ontoAddClass(op, "CurrentSource" as usize, 13);
  let cSwitch: i32 = ontoAddClass(op, "Switch" as usize, 6);
  let cNode: i32 = ontoAddClass(op, "ElectricalNode" as usize, 14);

  ontoAddSubClass(op, cPassive, cComp);
  ontoAddSubClass(op, cRes, cPassive);
  ontoAddSubClass(op, cInd, cPassive);
  ontoAddSubClass(op, cCap, cPassive);
  ontoAddSubClass(op, cSource, cComp);
  ontoAddSubClass(op, cVSrc, cSource);
  ontoAddSubClass(op, cISrc, cSource);
  ontoAddSubClass(op, cSwitch, cComp);
  ontoAddDisjoint(op, cComp, cNode);

  let pTypeOf: i32 = ontoIntern(op, "typeOf" as usize, 6);
  let pConnectedTo: i32 = ontoIntern(op, "connectedTo" as usize, 11);
  let pIsA: i32 = ontoFindSymbol(op, "isA" as usize, 3);
  ontoAddSymmetric(op, pConnectedTo);

  if (circPtr == 0) {
    ontoClassify(op);
    return op;
  }

  let c: ptr<PscadCircuit> = circPtr as ptr<PscadCircuit>;
  let nameBuf: StdBuf = stdBufNew(64);
  let nNodes: i32 = c.nNodes if c.nNodes > 0 else 0;
  let nodeSyms: ptr<i32> = stdAlloc((nNodes if nNodes > 0 else 1) * 4) as ptr<i32>;
  for (let n: i32 = 0; n < nNodes; n += 1) {
    nodeSyms[n] = ontoAddTypedEntity(op, pTypeOf, pIsA, nameBuf, "node_" as ptr<u8>, n, cNode);
  }

  let gndSym: i32 = ontoIntern(op, "node_gnd" as usize, 8);
  if (gndSym > 0) {
    if (pTypeOf > 0) ontoAddFact(op, pTypeOf, gndSym, cNode, 0, 1);
    if (pIsA > 0) ontoAddFact(op, pIsA, gndSym, cNode, 0, 1);
  }

  for (let b: i32 = 0; b < c.nBranches; b += 1) {
    let k: i32 = c.brKind[b];
    let cls: i32 = cPassive;
    if (k == 0) cls = cRes;
    else if (k == 1) cls = cInd;
    else if (k == 2) cls = cCap;
    else if (k == 6) cls = cSwitch;

    let brSym: i32 = ontoAddTypedEntity(op, pTypeOf, pIsA, nameBuf, "br_" as ptr<u8>, b, cls);
    if (brSym > 0 && pConnectedTo > 0) {
      let fN: i32 = c.brFrom[b];
      let tN: i32 = c.brTo[b];
      let fSym: i32 = nodeSyms[fN] if (fN >= 0 && fN < nNodes) else gndSym;
      let tSym: i32 = nodeSyms[tN] if (tN >= 0 && tN < nNodes) else gndSym;
      if (fSym > 0) ontoAddFact(op, pConnectedTo, brSym, fSym, 0, 1);
      if (tSym > 0) ontoAddFact(op, pConnectedTo, brSym, tSym, 0, 1);
    }
  }

  for (let s: i32 = 0; s < c.nSources; s += 1) {
    let srcSym: i32 = ontoAddTypedEntity(op, pTypeOf, pIsA, nameBuf, "src_" as ptr<u8>, s, cVSrc);
    if (srcSym > 0 && pConnectedTo > 0) {
      let sN: i32 = c.srcNode[s];
      let nSym: i32 = nodeSyms[sN] if (sN >= 0 && sN < nNodes) else gndSym;
      if (nSym > 0) ontoAddFact(op, pConnectedTo, srcSym, nSym, 0, 1);
      if (gndSym > 0) ontoAddFact(op, pConnectedTo, srcSym, gndSym, 0, 1);
    }
  }

  ontoClassify(op);
  return op;
}

// Populates a DataTable with 6 f64 columns per branch: [R, L, C, kind, fromNode, toNode] (rowSize = 48 bytes).
// When nBranches == 0 and nSources > 0, populates [R_int, V_amp, freqHz, -1, srcNode, -1] per source.
export function pscadToTable(circPtr: usize): usize {
  if (circPtr == 0) return tableNew(16, 48);
  let c: ptr<PscadCircuit> = circPtr as ptr<PscadCircuit>;
  let nRows: i32 = c.nBranches if c.nBranches > 0 else c.nSources;
  let tp: usize = tableNew(nRows if nRows > 4 else 16, 48);
  let rowsPtr: ptr<f64> = (tp as DataTable).dataPtr as ptr<f64>;

  if (c.nBranches > 0) {
    for (let b: i32 = 0; b < c.nBranches; b += 1) {
      let base: i32 = b * 6;
      rowsPtr[base + 0] = c.brR[b];
      rowsPtr[base + 1] = c.brL[b];
      rowsPtr[base + 2] = c.brC[b];
      rowsPtr[base + 3] = c.brKind[b] as f64;
      rowsPtr[base + 4] = c.brFrom[b] as f64;
      rowsPtr[base + 5] = c.brTo[b] as f64;
    }
    (tp as DataTable).len = c.nBranches;
  } else if (c.nSources > 0) {
    for (let s: i32 = 0; s < c.nSources; s += 1) {
      let base: i32 = s * 6;
      rowsPtr[base + 0] = c.srcRInt[s];
      rowsPtr[base + 1] = c.srcAmp[s];
      rowsPtr[base + 2] = c.srcFreqHz[s];
      rowsPtr[base + 3] = -1.0;
      rowsPtr[base + 4] = c.srcNode[s] as f64;
      rowsPtr[base + 5] = -1.0;
    }
    (tp as DataTable).len = c.nSources;
  }
  return tp;
}

export function pscadImportSource(srcPtr: usize, srcLen: i32, targetPtr: usize, targetLen: i32): usize {
  let resPtr: usize = polyglotResultNew(LANG_PSCAD);
  let r: PolyglotImportResult = (resPtr as PolyglotImportResult);
  if (srcPtr == 0 || srcLen <= 0) {
    r.errCount = 1;
    return resPtr;
  }

  let pool: ptr<ScratchPool> = scratchPoolNew(1024 * 1024);
  let circ: ptr<PscadCircuit> = pscadParsePscx(pool, srcPtr, srcLen);
  let circPtr: usize = circ as usize;
  if (circPtr == 0) {
    r.errCount = 1;
    return resPtr;
  }

  let modNamePtr: usize = "PscadCircuit" as usize;
  let modNameLen: i32 = 12;
  if (targetPtr != 0 && targetLen > 0) {
    let outLenBox: ptr<i32> = pool.allocI32(1);
    let stemPtr: usize = langStemName(targetPtr, targetLen, outLenBox as usize);
    if (stemPtr != 0 && outLenBox[0] > 0) {
      modNamePtr = stemPtr;
      modNameLen = outLenBox[0];
    }
  }

  r.auxPtr = circPtr;
  r.daePtr = pscadToDae(circPtr, modNamePtr, modNameLen);
  r.ontoPtr = pscadToOntology(circPtr);
  r.tablePtr = pscadToTable(circPtr);
  return resPtr;
}

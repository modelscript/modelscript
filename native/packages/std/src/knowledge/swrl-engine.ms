// SPDX-License-Identifier: AGPL-3.0-or-later
// Dense Integer & Bitwise SWRL Rule Engine (re-exported by std/knowledge/ontology-ext.ms).

// Extended Ontology, Manufacturing SHACL, Dense Integer SWRL, Policy Store,
// Cryptographic Semantic Attestation, Federated Dossier, Semantic History,
// Allen Interval Temporal Bridge, and Binary Warm-Start Snapshot Store.
// Ported from packages/ontology/src/{bfo_vocabulary,manufacturing_shacl,
//   swrl_int_engine,policy_store,semantic_attestation,federated_dossier,
//   semantic_history,temporal_bridge,warm_start_snapshot}.ts.

import { knAlloc, knLoadU8, knStoreU8, knLoadI32, knStoreI32, knLoadI64, knStoreI64, knLoadF64, knStoreF64, knCopy } from "./support";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "./support";
import {
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufPatch32,
  stdBufReset,
  stdBufSlice,
  stdBufStr,
  stdBufU32,
} from "./support";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "./support";
import { Octagon, octAddDiff, octAddLower, octAddUpper, octClose, octGet, octNew, octUpperBound } from "./verify-lite";
import {
  OntologyModel,
  ontoAddClass,
  ontoAddDisjoint,
  ontoAddDomain,
  ontoAddFact,
  ontoAddRange,
  ontoAddSubClass,
  ontoAddSymmetric,
  ontoAddTransitive,
  ontoDynamicNew,
  ontoIntern,
  ontoIsSubtype,
} from "./ontology";
import { DatalogEngine, DlFact } from "./verify-lite";
import { TypeReasoner } from "./reasoner";
import { taxComputeIntervals } from "./taxonomy";
import {
  ShaclConstraint,
  ShaclDatatype,
  ShaclSeverity,
  ShaclValidator,
  ShapeId,
  TermId,
  ValidationReport,
} from "./shacl";
export * from "./ontology-ext-core";

// ============================================================================
// 3. Dense Integer & Bitwise SWRL Rule Engine (swrl_int_engine.ts)
// ============================================================================

export enum SwrlIntAtomKind {
  ClassAtom = 0,
  IndividualPropertyAtom = 1,
  DataPropertyAtom = 2,
  SameIndividualAtom = 3,
  DifferentIndividualsAtom = 4,
  BuiltInAtom = 5,
}

export enum SwrlIntBuiltIn {
  Add = 0,
  Subtract = 1,
  Multiply = 2,
  Divide = 3,
  Mod = 4,
  BitAnd = 5,
  BitOr = 6,
  BitXor = 7,
  BitShl = 8,
  BitShr = 9,
  Equal = 10,
  NotEqual = 11,
  LessThan = 12,
  LessThanOrEqual = 13,
  GreaterThan = 14,
  GreaterThanOrEqual = 15,
}

export class SwrlIntAtom {
  kind: SwrlIntAtomKind;
  builtIn: SwrlIntBuiltIn;
  predOrClass: i32; // positive SwrlTermId
  arg1: i32;        // >0 = term ID, <0 = variable -(slot + 1)
  arg2: i32;        // >0 = term ID or inline i32, <0 = variable -(slot + 1)
  arg3: i32;        // >0 = term ID or inline i32, <0 = variable -(slot + 1)
  arg2IsImm: bool;  // true if arg2 is an immediate i32 literal (for data/builtin ops)
  arg3IsImm: bool;  // true if arg3 is an immediate i32 literal (for builtin ops)
}

export class SwrlIntRule {
  bodyStart: i32;
  bodyLen: i32;
  headStart: i32;
  headLen: i32;
}

export function swrlIntVar(slot: i32): i32 {
  return -(slot + 1);
}

export function swrlIntEvalBuiltInOp(op: SwrlIntBuiltIn, a: i32, b: i32, outOk: u8*): i32 {
  unsafe {
  outOk[0] = 1u8;
  let res: i32 = 0;
  if (op == SwrlIntBuiltIn.Add) { res = a + b; } else if (op == SwrlIntBuiltIn.Subtract) { res = a - b; } else if (op == SwrlIntBuiltIn.Multiply) { res = a * b; } else if (op == SwrlIntBuiltIn.Divide) {
      if (b == 0) { outOk[0] = 0u8; res = 0; }
      else { res = a / b; }
    } else if (op == SwrlIntBuiltIn.Mod) {
      if (b == 0) { outOk[0] = 0u8; res = 0; }
      else { res = a % b; }
    } else if (op == SwrlIntBuiltIn.BitAnd) { res = a & b; } else if (op == SwrlIntBuiltIn.BitOr) { res = a | b; } else if (op == SwrlIntBuiltIn.BitXor) { res = a ^ b; } else if (op == SwrlIntBuiltIn.BitShl) { res = a << (b & 31); } else if (op == SwrlIntBuiltIn.BitShr) { res = a >> (b & 31); } else if (op == SwrlIntBuiltIn.Equal) { res = 1 if a == b else 0; } else if (op == SwrlIntBuiltIn.NotEqual) { res = 1 if a != b else 0; } else if (op == SwrlIntBuiltIn.LessThan) { res = 1 if a < b else 0; } else if (op == SwrlIntBuiltIn.LessThanOrEqual) { res = 1 if a <= b else 0; } else if (op == SwrlIntBuiltIn.GreaterThan) { res = 1 if a > b else 0; } else if (op == SwrlIntBuiltIn.GreaterThanOrEqual) { res = 1 if a >= b else 0; }
  return res;
  }
}

function swrlIsComparisonBuiltIn(op: SwrlIntBuiltIn): bool {
  return op == SwrlIntBuiltIn.Equal ||
    op == SwrlIntBuiltIn.NotEqual ||
    op == SwrlIntBuiltIn.LessThan ||
    op == SwrlIntBuiltIn.LessThanOrEqual ||
    op == SwrlIntBuiltIn.GreaterThan ||
    op == SwrlIntBuiltIn.GreaterThanOrEqual;
}

class SwrlIntRowBuffer {
  width: i32;
  curRows: i32*;
  curCap: i32;
  curCount: i32;
  nextRows: i32*;
  nextCap: i32;
  nextCount: i32;

  static create(width: i32, initCap: i32): SwrlIntRowBuffer {
    unsafe {
    let w: i32 = width if width > 1 else 1;
    let c: i32 = initCap if initCap > 16 else 32;
    let b: SwrlIntRowBuffer = new SwrlIntRowBuffer();
    b.width = w;
    b.curCap = c;
    b.nextCap = c;
    b.curRows = knAlloc(c * w * 4) as i32*;
    b.nextRows = knAlloc(c * w * 4) as i32*;
    b.curCount = 1;
    b.nextCount = 0;
    for (let i: i32 = 0; i < w; i += 1) b.curRows[i] = 0;
    return b;
      }
  }

  ensureNextCap(): void {
    unsafe {
    if (this.nextCount < this.nextCap) return;
    let nc: i32 = this.nextCap * 2;
    let nr: i32* = knAlloc(nc * this.width * 4) as i32*;
    let total: i32 = this.nextCount * this.width;
    for (let i: i32 = 0; i < total; i += 1) nr[i] = this.nextRows[i];
    this.nextRows = nr;
    this.nextCap = nc;
      }
  }

  appendCopy(srcRow: i32): void {
    unsafe {
    this.ensureNextCap();
    let w: i32 = this.width;
    let sOff: i32 = srcRow * w;
    let dOff: i32 = this.nextCount * w;
    for (let k: i32 = 0; k < w; k += 1) this.nextRows[dOff + k] = this.curRows[sOff + k];
    this.nextCount += 1;
      }
  }

  appendCopy1(srcRow: i32, col1: i32, val1: i32): void {
    unsafe {
    this.ensureNextCap();
    let w: i32 = this.width;
    let sOff: i32 = srcRow * w;
    let dOff: i32 = this.nextCount * w;
    for (let k: i32 = 0; k < w; k += 1) this.nextRows[dOff + k] = this.curRows[sOff + k];
    this.nextRows[dOff + col1] = val1;
    this.nextCount += 1;
      }
  }

  appendCopy2(srcRow: i32, col1: i32, val1: i32, col2: i32, val2: i32): void {
    unsafe {
    this.ensureNextCap();
    let w: i32 = this.width;
    let sOff: i32 = srcRow * w;
    let dOff: i32 = this.nextCount * w;
    for (let k: i32 = 0; k < w; k += 1) this.nextRows[dOff + k] = this.curRows[sOff + k];
    this.nextRows[dOff + col1] = val1;
    this.nextRows[dOff + col2] = val2;
    this.nextCount += 1;
      }
  }

  commitStep(): i32 {
    let tmpR: i32* = this.curRows;
    let tmpC: i32 = this.curCap;
    this.curRows = this.nextRows;
    this.curCap = this.nextCap;
    this.curCount = this.nextCount;
    this.nextRows = tmpR;
    this.nextCap = tmpC;
    this.nextCount = 0;
    return this.curCount;
  }
}

export class SwrlIntEngine {
  interner: StringInterner;
  scratch: ScratchPool;
  maxVars: i32;

  // Class assertions (SoA)
  clsIds: i32*;
  clsInds: i32*;
  clsCount: i32;
  clsCap: i32;

  // Object property edges (SoA)
  objSubj: i32*;
  objPred: i32*;
  objObj: i32*;
  objCount: i32;
  objCap: i32;

  // Integer data property assertions (SoA)
  dataSubj: i32*;
  dataPred: i32*;
  dataVal: i32*;
  dataCount: i32;
  dataCap: i32;

  // Same/Different individual pairs
  sameA: i32*;
  sameB: i32*;
  sameCount: i32;
  diffA: i32*;
  diffB: i32*;
  diffCount: i32;
  pairCap: i32;

  // SoA Rules & Atoms pool
  atomKind: i32*;
  atomBuiltIn: i32*;
  atomPred: i32*;
  atomArg1: i32*;
  atomArg2: i32*;
  atomArg3: i32*;
  atomArg2Imm: u8*;
  atomArg3Imm: u8*;
  atomRuleId: i32*;
  atomIsHead: u8*;
  atomCount: i32;
  atomCap: i32;
  ruleCount: i32;

  okFlag: u8*;

  static create(maxVars: i32): SwrlIntEngine {
    unsafe {
    let e: SwrlIntEngine = new SwrlIntEngine();
    e.interner = stringInternerNew(256, 8192) as StringInterner;
    e.scratch = scratchPoolNew(8192);
    e.maxVars = maxVars if maxVars > 1 else 16;

    e.clsCap = 256;
    e.clsCount = 0;
    e.clsIds = knAlloc(e.clsCap * 4) as i32*;
    e.clsInds = knAlloc(e.clsCap * 4) as i32*;

    e.objCap = 256;
    e.objCount = 0;
    e.objSubj = knAlloc(e.objCap * 4) as i32*;
    e.objPred = knAlloc(e.objCap * 4) as i32*;
    e.objObj = knAlloc(e.objCap * 4) as i32*;

    e.dataCap = 256;
    e.dataCount = 0;
    e.dataSubj = knAlloc(e.dataCap * 4) as i32*;
    e.dataPred = knAlloc(e.dataCap * 4) as i32*;
    e.dataVal = knAlloc(e.dataCap * 4) as i32*;

    e.pairCap = 64;
    e.sameCount = 0;
    e.sameA = knAlloc(e.pairCap * 4) as i32*;
    e.sameB = knAlloc(e.pairCap * 4) as i32*;
    e.diffCount = 0;
    e.diffA = knAlloc(e.pairCap * 4) as i32*;
    e.diffB = knAlloc(e.pairCap * 4) as i32*;

    e.atomCap = 256;
    e.atomCount = 0;
    e.atomKind = knAlloc(e.atomCap * 4) as i32*;
    e.atomBuiltIn = knAlloc(e.atomCap * 4) as i32*;
    e.atomPred = knAlloc(e.atomCap * 4) as i32*;
    e.atomArg1 = knAlloc(e.atomCap * 4) as i32*;
    e.atomArg2 = knAlloc(e.atomCap * 4) as i32*;
    e.atomArg3 = knAlloc(e.atomCap * 4) as i32*;
    e.atomArg2Imm = knAlloc(e.atomCap) as u8*;
    e.atomArg3Imm = knAlloc(e.atomCap) as u8*;
    e.atomRuleId = knAlloc(e.atomCap * 4) as i32*;
    e.atomIsHead = knAlloc(e.atomCap) as u8*;
    e.ruleCount = 0;
    e.okFlag = knAlloc(8) as u8*;
    return e;
      }
  }

  intern(sPtr: usize, sLen: i32): SwrlTermId {
    unsafe {
    let raw: i32 = stringInternerIntern(this.interner, sPtr, sLen);
    return (raw + 1 if raw >= 0 else 0) as SwrlTermId;
      }
  }

  hasClassAssertion(clsId: i32, indId: i32): bool {
    unsafe {
    for (let i: i32 = 0; i < this.clsCount; i += 1) {
      if (this.clsIds[i] == clsId && this.clsInds[i] == indId) return true;
    }
    return false;
      }
  }

  addClassAssertion(clsId: i32, indId: i32): bool {
    unsafe {
    if (clsId <= 0 || indId <= 0) return false;
    if (this.hasClassAssertion(clsId, indId)) return false;
    if (this.clsCount >= this.clsCap) {
      let nc: i32 = this.clsCap * 2;
      let nC: i32* = knAlloc(nc * 4) as i32*;
      let nI: i32* = knAlloc(nc * 4) as i32*;
      for (let i: i32 = 0; i < this.clsCount; i += 1) { nC[i] = this.clsIds[i]; nI[i] = this.clsInds[i]; }
      this.clsIds = nC;
      this.clsInds = nI;
      this.clsCap = nc;
    }
    this.clsIds[this.clsCount] = clsId;
    this.clsInds[this.clsCount] = indId;
    this.clsCount += 1;
    return true;
      }
  }

  hasObjectAssertion(subj: i32, pred: i32, obj: i32): bool {
    unsafe {
    for (let i: i32 = 0; i < this.objCount; i += 1) {
      if (this.objSubj[i] == subj && this.objPred[i] == pred && this.objObj[i] == obj) return true;
    }
    return false;
      }
  }

  addObjectAssertion(subj: i32, pred: i32, obj: i32): bool {
    unsafe {
    if (subj <= 0 || pred <= 0 || obj <= 0) return false;
    if (this.hasObjectAssertion(subj, pred, obj)) return false;
    if (this.objCount >= this.objCap) {
      let nc: i32 = this.objCap * 2;
      let nS: i32* = knAlloc(nc * 4) as i32*;
      let nP: i32* = knAlloc(nc * 4) as i32*;
      let nO: i32* = knAlloc(nc * 4) as i32*;
      for (let i: i32 = 0; i < this.objCount; i += 1) { nS[i] = this.objSubj[i]; nP[i] = this.objPred[i]; nO[i] = this.objObj[i]; }
      this.objSubj = nS;
      this.objPred = nP;
      this.objObj = nO;
      this.objCap = nc;
    }
    this.objSubj[this.objCount] = subj;
    this.objPred[this.objCount] = pred;
    this.objObj[this.objCount] = obj;
    this.objCount += 1;
    return true;
      }
  }

  hasDataAssertion(subj: i32, pred: i32, val: i32): bool {
    unsafe {
    for (let i: i32 = 0; i < this.dataCount; i += 1) {
      if (this.dataSubj[i] == subj && this.dataPred[i] == pred && this.dataVal[i] == val) return true;
    }
    return false;
      }
  }

  addDataAssertion(subj: i32, pred: i32, val: i32): bool {
    unsafe {
    if (subj <= 0 || pred <= 0) return false;
    if (this.hasDataAssertion(subj, pred, val)) return false;
    if (this.dataCount >= this.dataCap) {
      let nc: i32 = this.dataCap * 2;
      let nS: i32* = knAlloc(nc * 4) as i32*;
      let nP: i32* = knAlloc(nc * 4) as i32*;
      let nV: i32* = knAlloc(nc * 4) as i32*;
      for (let i: i32 = 0; i < this.dataCount; i += 1) { nS[i] = this.dataSubj[i]; nP[i] = this.dataPred[i]; nV[i] = this.dataVal[i]; }
      this.dataSubj = nS;
      this.dataPred = nP;
      this.dataVal = nV;
      this.dataCap = nc;
    }
    this.dataSubj[this.dataCount] = subj;
    this.dataPred[this.dataCount] = pred;
    this.dataVal[this.dataCount] = val;
    this.dataCount += 1;
    return true;
      }
  }

  addSameIndividual(a: i32, b: i32): void {
    unsafe {
    if (this.sameCount >= this.pairCap) return;
    this.sameA[this.sameCount] = a;
    this.sameB[this.sameCount] = b;
    this.sameCount += 1;
      }
  }

  addDifferentIndividuals(a: i32, b: i32): void {
    unsafe {
    if (this.diffCount >= this.pairCap) return;
    this.diffA[this.diffCount] = a;
    this.diffB[this.diffCount] = b;
    this.diffCount += 1;
      }
  }

  isSameInd(a: i32, b: i32): bool {
    unsafe {
    if (a == b) return true;
    for (let i: i32 = 0; i < this.sameCount; i += 1) {
      if ((this.sameA[i] == a && this.sameB[i] == b) || (this.sameA[i] == b && this.sameB[i] == a)) return true;
    }
    return false;
      }
  }

  isDiffInd(a: i32, b: i32): bool {
    unsafe {
    if (this.isSameInd(a, b)) return false;
    for (let i: i32 = 0; i < this.diffCount; i += 1) {
      if ((this.diffA[i] == a && this.diffB[i] == b) || (this.diffA[i] == b && this.diffB[i] == a)) return true;
    }
    return a != b;
      }
  }

  ensureAtomCap(): void {
    unsafe {
    if (this.atomCount < this.atomCap) return;
    let nc: i32 = this.atomCap * 2;
    let nK: i32* = knAlloc(nc * 4) as i32*;
    let nB: i32* = knAlloc(nc * 4) as i32*;
    let nP: i32* = knAlloc(nc * 4) as i32*;
    let nA1: i32* = knAlloc(nc * 4) as i32*;
    let nA2: i32* = knAlloc(nc * 4) as i32*;
    let nA3: i32* = knAlloc(nc * 4) as i32*;
    let nI2: u8* = knAlloc(nc) as u8*;
    let nI3: u8* = knAlloc(nc) as u8*;
    let nR: i32* = knAlloc(nc * 4) as i32*;
    let nH: u8* = knAlloc(nc) as u8*;
    for (let i: i32 = 0; i < this.atomCount; i += 1) {
      nK[i] = this.atomKind[i];
      nB[i] = this.atomBuiltIn[i];
      nP[i] = this.atomPred[i];
      nA1[i] = this.atomArg1[i];
      nA2[i] = this.atomArg2[i];
      nA3[i] = this.atomArg3[i];
      nI2[i] = this.atomArg2Imm[i];
      nI3[i] = this.atomArg3Imm[i];
      nR[i] = this.atomRuleId[i];
      nH[i] = this.atomIsHead[i];
    }
    this.atomKind = nK;
    this.atomBuiltIn = nB;
    this.atomPred = nP;
    this.atomArg1 = nA1;
    this.atomArg2 = nA2;
    this.atomArg3 = nA3;
    this.atomArg2Imm = nI2;
    this.atomArg3Imm = nI3;
    this.atomRuleId = nR;
    this.atomIsHead = nH;
    this.atomCap = nc;
      }
  }

  pushAtomFields(
    ruleId: i32,
    isHead: bool,
    kind: SwrlIntAtomKind,
    builtIn: SwrlIntBuiltIn,
    pred: i32,
    arg1: i32,
    arg2: i32,
    arg3: i32,
    arg2IsImm: bool,
    arg3IsImm: bool
  ): i32 {
    unsafe {
    this.ensureAtomCap();
    let idx: i32 = this.atomCount;
    this.atomKind[idx] = kind as i32;
    this.atomBuiltIn[idx] = builtIn as i32;
    this.atomPred[idx] = pred;
    this.atomArg1[idx] = arg1;
    this.atomArg2[idx] = arg2;
    this.atomArg3[idx] = arg3;
    this.atomArg2Imm[idx] = (1 if arg2IsImm else 0) as u8;
    this.atomArg3Imm[idx] = (1 if arg3IsImm else 0) as u8;
    this.atomRuleId[idx] = ruleId;
    this.atomIsHead[idx] = (1 if isHead else 0) as u8;
    this.atomCount = idx + 1;
    return idx;
      }
  }

  beginRule(): i32 {
    let rid: i32 = this.ruleCount;
    this.ruleCount = rid + 1;
    return rid;
  }

  addBodyClass(ruleId: i32, clsId: i32, arg1: i32): void {
    this.pushAtomFields(ruleId, false, SwrlIntAtomKind.ClassAtom, SwrlIntBuiltIn.Add, clsId, arg1, 0, 0, false, false);
  }

  addBodyObjProp(ruleId: i32, predId: i32, arg1: i32, arg2: i32): void {
    this.pushAtomFields(ruleId, false, SwrlIntAtomKind.IndividualPropertyAtom, SwrlIntBuiltIn.Add, predId, arg1, arg2, 0, false, false);
  }

  addBodyDataProp(ruleId: i32, predId: i32, arg1: i32, arg2: i32, arg2IsImm: bool): void {
    this.pushAtomFields(ruleId, false, SwrlIntAtomKind.DataPropertyAtom, SwrlIntBuiltIn.Add, predId, arg1, arg2, 0, arg2IsImm, false);
  }

  addBodyBuiltIn(
    ruleId: i32,
    op: SwrlIntBuiltIn,
    arg1: i32,
    arg2: i32,
    arg3: i32,
    arg2IsImm: bool,
    arg3IsImm: bool
  ): void {
    this.pushAtomFields(ruleId, false, SwrlIntAtomKind.BuiltInAtom, op, 0, arg1, arg2, arg3, arg2IsImm, arg3IsImm);
  }

  addHeadClass(ruleId: i32, clsId: i32, arg1: i32): void {
    this.pushAtomFields(ruleId, true, SwrlIntAtomKind.ClassAtom, SwrlIntBuiltIn.Add, clsId, arg1, 0, 0, false, false);
  }

  addHeadObjProp(ruleId: i32, predId: i32, arg1: i32, arg2: i32): void {
    this.pushAtomFields(ruleId, true, SwrlIntAtomKind.IndividualPropertyAtom, SwrlIntBuiltIn.Add, predId, arg1, arg2, 0, false, false);
  }

  addHeadDataProp(ruleId: i32, predId: i32, arg1: i32, arg2: i32, arg2IsImm: bool): void {
    this.pushAtomFields(ruleId, true, SwrlIntAtomKind.DataPropertyAtom, SwrlIntBuiltIn.Add, predId, arg1, arg2, 0, arg2IsImm, false);
  }

  addRule(body: SwrlIntAtom, bodyLen: i32, head: SwrlIntAtom, headLen: i32): i32 {
    unsafe {
    let rid: i32 = this.beginRule();
    let stride: i32 = sizeof(SwrlIntAtom) as i32;
    for (let i: i32 = 0; i < bodyLen; i += 1) {
      let a: SwrlIntAtom = ((body as usize) + ((i * stride) as usize)) as SwrlIntAtom;
      this.pushAtomFields(rid, false, a.kind, a.builtIn, a.predOrClass, a.arg1, a.arg2, a.arg3, a.arg2IsImm, a.arg3IsImm);
    }
    for (let i: i32 = 0; i < headLen; i += 1) {
      let a: SwrlIntAtom = ((head as usize) + ((i * stride) as usize)) as SwrlIntAtom;
      this.pushAtomFields(rid, true, a.kind, a.builtIn, a.predOrClass, a.arg1, a.arg2, a.arg3, a.arg2IsImm, a.arg3IsImm);
    }
    return rid;
      }
  }

  estimateAtomSlotCost(atomIdx: i32, boundMask: u8*): i32 {
    unsafe {
    let kind: SwrlIntAtomKind = this.atomKind[atomIdx] as SwrlIntAtomKind;
    let builtIn: SwrlIntBuiltIn = this.atomBuiltIn[atomIdx] as SwrlIntBuiltIn;
    let predOrClass: i32 = this.atomPred[atomIdx];
    let arg1: i32 = this.atomArg1[atomIdx];
    let arg2: i32 = this.atomArg2[atomIdx];
    let arg3: i32 = this.atomArg3[atomIdx];
    let arg2IsImm: bool = this.atomArg2Imm[atomIdx] != (0u8);
    let arg3IsImm: bool = this.atomArg3Imm[atomIdx] != (0u8);
    let cost: i32 = 1000000;
    if (kind == SwrlIntAtomKind.ClassAtom) {
        let v: i32 = ((-arg1) - 1) if arg1 < 0 else -1;
        if (v < 0 || (v < this.maxVars && boundMask[v] != (0u8))) {
          cost = 1;
        } else {
          let card: i32 = 0;
          for (let i: i32 = 0; i < this.clsCount; i += 1) {
            if (this.clsIds[i] == predOrClass) card += 1;
          }
          cost = 2 + card;
        }
      } else if (kind == SwrlIntAtomKind.IndividualPropertyAtom) {
        let v1: i32 = ((-arg1) - 1) if arg1 < 0 else -1;
        let v2: i32 = ((-arg2) - 1) if arg2 < 0 else -1;
        let b1: bool = v1 < 0 || (v1 < this.maxVars && boundMask[v1] != (0u8));
        let b2: bool = v2 < 0 || (v2 < this.maxVars && boundMask[v2] != (0u8));
        if (b1 && b2) cost = 1;
        else if (b1 || b2) cost = 10;
        else cost = 50 + this.objCount;
      } else if (kind == SwrlIntAtomKind.DataPropertyAtom) {
        let v1: i32 = ((-arg1) - 1) if arg1 < 0 else -1;
        let v2: i32 = ((-arg2) - 1) if (!arg2IsImm && arg2 < 0) else -1;
        let b1: bool = v1 < 0 || (v1 < this.maxVars && boundMask[v1] != (0u8));
        let b2: bool = arg2IsImm || v2 < 0 || (v2 < this.maxVars && boundMask[v2] != (0u8));
        if (b1 && b2) cost = 1;
        else if (b1) cost = 8;
        else cost = 40 + this.dataCount;
      } else if (kind == SwrlIntAtomKind.SameIndividualAtom) {
        let v1: i32 = ((-arg1) - 1) if arg1 < 0 else -1;
        let v2: i32 = ((-arg2) - 1) if arg2 < 0 else -1;
        let b1: bool = v1 < 0 || (v1 < this.maxVars && boundMask[v1] != (0u8));
        let b2: bool = v2 < 0 || (v2 < this.maxVars && boundMask[v2] != (0u8));
        cost = 0 if (b1 && b2) else 1000000;
      } else if (kind == SwrlIntAtomKind.DifferentIndividualsAtom) {
        let v1: i32 = ((-arg1) - 1) if arg1 < 0 else -1;
        let v2: i32 = ((-arg2) - 1) if arg2 < 0 else -1;
        let b1: bool = v1 < 0 || (v1 < this.maxVars && boundMask[v1] != (0u8));
        let b2: bool = v2 < 0 || (v2 < this.maxVars && boundMask[v2] != (0u8));
        cost = 0 if (b1 && b2) else 1000000;
      } else if (kind == SwrlIntAtomKind.BuiltInAtom) {
        if (swrlIsComparisonBuiltIn(builtIn)) {
          let v1: i32 = ((-arg1) - 1) if arg1 < 0 else -1;
          let v2: i32 = ((-arg2) - 1) if (!arg2IsImm && arg2 < 0) else -1;
          let b1: bool = v1 < 0 || (v1 < this.maxVars && boundMask[v1] != (0u8));
          let b2: bool = arg2IsImm || v2 < 0 || (v2 < this.maxVars && boundMask[v2] != (0u8));
          cost = 0 if (b1 && b2) else 1000000;
        } else {
          let v2: i32 = ((-arg2) - 1) if (!arg2IsImm && arg2 < 0) else -1;
          let v3: i32 = ((-arg3) - 1) if (!arg3IsImm && arg3 < 0) else -1;
          let b2: bool = arg2IsImm || v2 < 0 || (v2 < this.maxVars && boundMask[v2] != (0u8));
          let b3: bool = arg3IsImm || v3 < 0 || (v3 < this.maxVars && boundMask[v3] != (0u8));
          cost = 0 if (b2 && b3) else 1000000;
        }
      }
    return cost;
      }
  }

  markBoundFromSlot(atomIdx: i32, boundMask: u8*): void {
    unsafe {
    let kind: SwrlIntAtomKind = this.atomKind[atomIdx] as SwrlIntAtomKind;
    let builtIn: SwrlIntBuiltIn = this.atomBuiltIn[atomIdx] as SwrlIntBuiltIn;
    let arg1: i32 = this.atomArg1[atomIdx];
    let arg2: i32 = this.atomArg2[atomIdx];
    let arg2IsImm: bool = this.atomArg2Imm[atomIdx] != (0u8);
    if (kind == SwrlIntAtomKind.ClassAtom) {
      if (arg1 < 0) { let v: i32 = (-arg1) - 1; if (v < this.maxVars) boundMask[v] = 1u8; }
    } else if (kind == SwrlIntAtomKind.IndividualPropertyAtom) {
      if (arg1 < 0) { let v: i32 = (-arg1) - 1; if (v < this.maxVars) boundMask[v] = 1u8; }
      if (arg2 < 0) { let v: i32 = (-arg2) - 1; if (v < this.maxVars) boundMask[v] = 1u8; }
    } else if (kind == SwrlIntAtomKind.DataPropertyAtom) {
      if (arg1 < 0) { let v: i32 = (-arg1) - 1; if (v < this.maxVars) boundMask[v] = 1u8; }
      if (!arg2IsImm && arg2 < 0) { let v: i32 = (-arg2) - 1; if (v < this.maxVars) boundMask[v] = 1u8; }
    } else if (kind == SwrlIntAtomKind.BuiltInAtom && !swrlIsComparisonBuiltIn(builtIn)) {
      if (arg1 < 0) { let v: i32 = (-arg1) - 1; if (v < this.maxVars) boundMask[v] = 1u8; }
    }
      }
  }

  evalAtomIndices(
    atomIndices: i32*,
    bodyLen: i32,
    outRows: i32*,
    maxOutRows: i32
  ): i32 {
    unsafe {
    if (bodyLen <= 0) return 1;
    let w: i32 = this.maxVars;
    let buf: SwrlIntRowBuffer = SwrlIntRowBuffer.create(w, 32);

    let sc: ScratchScope = scratchScope(this.scratch);
    
      let used: u8* = sc.allocU8(bodyLen);
      let order: i32* = sc.allocI32(bodyLen);
      let boundMask: u8* = sc.allocU8(w);
      let stepBound: u8* = sc.allocU8(w);
      for (let i: i32 = 0; i < bodyLen; i += 1) used[i] = 0u8;
      for (let i: i32 = 0; i < w; i += 1) {
        boundMask[i] = 0u8;
        stepBound[i] = 0u8;
      }

      for (let step: i32 = 0; step < bodyLen; step += 1) {
        let bestIdx: i32 = -1;
        let bestCost: i32 = 10000000;
        for (let i: i32 = 0; i < bodyLen; i += 1) {
          if (used[i] != (0u8)) continue;
          let c: i32 = this.estimateAtomSlotCost(atomIndices[i], boundMask);
          if (bestIdx < 0 || c < bestCost) {
            bestCost = c;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) bestIdx = 0;
        used[bestIdx] = 1u8;
        order[step] = atomIndices[bestIdx];
        this.markBoundFromSlot(atomIndices[bestIdx], boundMask);
      }

      for (let step: i32 = 0; step < bodyLen; step += 1) {
        let rowCount: i32 = buf.curCount;
        if (rowCount == 0) break;
        let aIdx: i32 = order[step];
        let kind: SwrlIntAtomKind = this.atomKind[aIdx] as SwrlIntAtomKind;
        let builtIn: SwrlIntBuiltIn = this.atomBuiltIn[aIdx] as SwrlIntBuiltIn;
        let predOrClass: i32 = this.atomPred[aIdx];
        let arg1: i32 = this.atomArg1[aIdx];
        let arg2: i32 = this.atomArg2[aIdx];
        let arg3: i32 = this.atomArg3[aIdx];
        let arg2IsImm: bool = this.atomArg2Imm[aIdx] != (0u8);
        let arg3IsImm: bool = this.atomArg3Imm[aIdx] != (0u8);

        if (kind == SwrlIntAtomKind.ClassAtom) {
            let isVar: bool = arg1 < 0;
            let col: i32 = ((-arg1) - 1) if isVar else -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let bound: i32 = buf.curRows[r * w + col] if isVar else arg1;
              if (bound != 0) {
                if (this.hasClassAssertion(predOrClass, bound)) buf.appendCopy(r);
              } else if (isVar) {
                for (let i: i32 = 0; i < this.clsCount; i += 1) {
                  if (this.clsIds[i] == predOrClass) buf.appendCopy1(r, col, this.clsInds[i]);
                }
              }
            }
          } else if (kind == SwrlIntAtomKind.IndividualPropertyAtom) {
            let sIsVar: bool = arg1 < 0;
            let oIsVar: bool = arg2 < 0;
            let sCol: i32 = ((-arg1) - 1) if sIsVar else -1;
            let oCol: i32 = ((-arg2) - 1) if oIsVar else -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let rOff: i32 = r * w;
              let sVal: i32 = buf.curRows[rOff + sCol] if sIsVar else arg1;
              let oVal: i32 = buf.curRows[rOff + oCol] if oIsVar else arg2;
              if (sVal != 0 && oVal != 0) {
                if (this.hasObjectAssertion(sVal, predOrClass, oVal)) buf.appendCopy(r);
              } else if (sVal != 0 && oIsVar) {
                for (let i: i32 = 0; i < this.objCount; i += 1) {
                  if (this.objPred[i] == predOrClass && this.objSubj[i] == sVal) buf.appendCopy1(r, oCol, this.objObj[i]);
                }
              } else if (oVal != 0 && sIsVar) {
                for (let i: i32 = 0; i < this.objCount; i += 1) {
                  if (this.objPred[i] == predOrClass && this.objObj[i] == oVal) buf.appendCopy1(r, sCol, this.objSubj[i]);
                }
              } else if (sIsVar && oIsVar) {
                let sameCol: bool = sCol == oCol;
                for (let i: i32 = 0; i < this.objCount; i += 1) {
                  if (this.objPred[i] != predOrClass) continue;
                  let sv: i32 = this.objSubj[i];
                  let ov: i32 = this.objObj[i];
                  if (sameCol) {
                    if (sv == ov) buf.appendCopy1(r, sCol, sv);
                  } else {
                    buf.appendCopy2(r, sCol, sv, oCol, ov);
                  }
                }
              }
            }
          } else if (kind == SwrlIntAtomKind.DataPropertyAtom) {
            let sIsVar: bool = arg1 < 0;
            let vIsVar: bool = (!arg2IsImm) && (arg2 < 0);
            let sCol: i32 = ((-arg1) - 1) if sIsVar else -1;
            let vCol: i32 = ((-arg2) - 1) if vIsVar else -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let rOff: i32 = r * w;
              let sVal: i32 = buf.curRows[rOff + sCol] if sIsVar else arg1;
              let vVal: i32 = buf.curRows[rOff + vCol] if vIsVar else arg2;
              if (sVal != 0 && (!vIsVar || (stepBound[vCol] != (0u8) && vVal != 0))) {
                if (this.hasDataAssertion(sVal, predOrClass, vVal)) buf.appendCopy(r);
              } else if (sVal != 0 && vIsVar) {
                for (let i: i32 = 0; i < this.dataCount; i += 1) {
                  if (this.dataPred[i] == predOrClass && this.dataSubj[i] == sVal) buf.appendCopy1(r, vCol, this.dataVal[i]);
                }
              } else if (sIsVar && !vIsVar) {
                for (let i: i32 = 0; i < this.dataCount; i += 1) {
                  if (this.dataPred[i] == predOrClass && this.dataVal[i] == arg2) buf.appendCopy1(r, sCol, this.dataSubj[i]);
                }
              } else if (sIsVar && vIsVar) {
                for (let i: i32 = 0; i < this.dataCount; i += 1) {
                  if (this.dataPred[i] == predOrClass) buf.appendCopy2(r, sCol, this.dataSubj[i], vCol, this.dataVal[i]);
                }
              }
            }
          } else if (kind == SwrlIntAtomKind.SameIndividualAtom) {
            let v1: i32 = ((-arg1) - 1) if arg1 < 0 else -1;
            let v2: i32 = ((-arg2) - 1) if arg2 < 0 else -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let a: i32 = buf.curRows[r * w + v1] if v1 >= 0 else arg1;
              let b: i32 = buf.curRows[r * w + v2] if v2 >= 0 else arg2;
              if (a != 0 && b != 0 && this.isSameInd(a, b)) buf.appendCopy(r);
            }
          } else if (kind == SwrlIntAtomKind.DifferentIndividualsAtom) {
            let v1: i32 = ((-arg1) - 1) if arg1 < 0 else -1;
            let v2: i32 = ((-arg2) - 1) if arg2 < 0 else -1;
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let a: i32 = buf.curRows[r * w + v1] if v1 >= 0 else arg1;
              let b: i32 = buf.curRows[r * w + v2] if v2 >= 0 else arg2;
              if (a != 0 && b != 0 && this.isDiffInd(a, b)) buf.appendCopy(r);
            }
          } else if (kind == SwrlIntAtomKind.BuiltInAtom) {
            let isCmp: bool = swrlIsComparisonBuiltIn(builtIn);
            for (let r: i32 = 0; r < rowCount; r += 1) {
              let rOff: i32 = r * w;
              if (isCmp) {
                let a: i32 = buf.curRows[rOff + ((-arg1) - 1)] if arg1 < 0 else arg1;
                let b: i32 = buf.curRows[rOff + ((-arg2) - 1)] if (!arg2IsImm && arg2 < 0) else arg2;
                let res: i32 = swrlIntEvalBuiltInOp(builtIn, a, b, this.okFlag);
                if (this.okFlag[0] != (0u8) && res != 0) buf.appendCopy(r);
              } else {
                let a: i32 = buf.curRows[rOff + ((-arg2) - 1)] if (!arg2IsImm && arg2 < 0) else arg2;
                let b: i32 = buf.curRows[rOff + ((-arg3) - 1)] if (!arg3IsImm && arg3 < 0) else arg3;
                let outVal: i32 = swrlIntEvalBuiltInOp(builtIn, a, b, this.okFlag);
                if (this.okFlag[0] == (0u8)) continue;
                if (arg1 < 0) {
                  let outCol: i32 = (-arg1) - 1;
                  if (stepBound[outCol] != (0u8)) {
                    if (buf.curRows[rOff + outCol] == outVal) buf.appendCopy(r);
                  } else {
                    buf.appendCopy1(r, outCol, outVal);
                  }
                } else if (arg1 == outVal) {
                  buf.appendCopy(r);
                }
              }
            }
          }
        this.markBoundFromSlot(aIdx, stepBound);
        if (buf.commitStep() == 0) break;
      }
    
    sc.exit();

    let copyRows: i32 = buf.curCount if buf.curCount < maxOutRows else maxOutRows;
    if ((outRows as usize) != 0 && copyRows > 0) {
      let total: i32 = copyRows * w;
      for (let i: i32 = 0; i < total; i += 1) outRows[i] = buf.curRows[i];
    }
    return buf.curCount;
      }
  }

  evalFixpoint(maxPasses: i32): i32 {
    unsafe {
    let totalAdded: i32 = 0;
    let w: i32 = this.maxVars;
    let maxRows: i32 = 512;
    let rowBuf: i32* = knAlloc(maxRows * w * 4) as i32*;
    let bodyIdxBuf: i32* = knAlloc(64 * 4) as i32*;
    let headIdxBuf: i32* = knAlloc(64 * 4) as i32*;

    for (let pass: i32 = 0; pass < maxPasses; pass += 1) {
      let passAdded: i32 = 0;
      for (let ri: i32 = 0; ri < this.ruleCount; ri += 1) {
        let bLen: i32 = 0;
        let hLen: i32 = 0;
        for (let ai: i32 = 0; ai < this.atomCount; ai += 1) {
          if (this.atomRuleId[ai] != ri) continue;
          if (this.atomIsHead[ai] == (0u8)) {
            if (bLen < 64) { bodyIdxBuf[bLen] = ai; bLen += 1; }
          } else {
            if (hLen < 64) { headIdxBuf[hLen] = ai; hLen += 1; }
          }
        }
        let nRows: i32 = this.evalAtomIndices(bodyIdxBuf, bLen, rowBuf, maxRows);
        let limit: i32 = nRows if nRows < maxRows else maxRows;
        for (let r: i32 = 0; r < limit; r += 1) {
          let rOff: i32 = r * w;
          for (let hi: i32 = 0; hi < hLen; hi += 1) {
            let haIdx: i32 = headIdxBuf[hi];
            let kind: SwrlIntAtomKind = this.atomKind[haIdx] as SwrlIntAtomKind;
            let pred: i32 = this.atomPred[haIdx];
            let a1: i32 = this.atomArg1[haIdx];
            let a2: i32 = this.atomArg2[haIdx];
            let a2Imm: bool = this.atomArg2Imm[haIdx] != (0u8);
            if (kind == SwrlIntAtomKind.ClassAtom) {
                let ind: i32 = rowBuf[rOff + ((-a1) - 1)] if a1 < 0 else a1;
                if (this.addClassAssertion(pred, ind)) passAdded += 1;
              } else if (kind == SwrlIntAtomKind.IndividualPropertyAtom) {
                let s: i32 = rowBuf[rOff + ((-a1) - 1)] if a1 < 0 else a1;
                let o: i32 = rowBuf[rOff + ((-a2) - 1)] if a2 < 0 else a2;
                if (this.addObjectAssertion(s, pred, o)) passAdded += 1;
              } else if (kind == SwrlIntAtomKind.DataPropertyAtom) {
                let s: i32 = rowBuf[rOff + ((-a1) - 1)] if a1 < 0 else a1;
                let v: i32 = rowBuf[rOff + ((-a2) - 1)] if (!a2Imm && a2 < 0) else a2;
                if (this.addDataAssertion(s, pred, v)) passAdded += 1;
              } else if (kind == SwrlIntAtomKind.SameIndividualAtom) {
                let a: i32 = rowBuf[rOff + ((-a1) - 1)] if a1 < 0 else a1;
                let b: i32 = rowBuf[rOff + ((-a2) - 1)] if a2 < 0 else a2;
                if (!this.isSameInd(a, b)) {
                  this.addSameIndividual(a, b);
                  passAdded += 1;
                }
              } else {}
          }
        }
      }
      totalAdded += passAdded;
      if (passAdded == 0) break;
    }
    return totalAdded;
      }
  }
}


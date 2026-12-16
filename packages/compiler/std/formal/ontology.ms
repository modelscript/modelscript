// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Static + Dynamic + Composed Ontology & Reasoner Layer:
// - Zero-copy view over .rodata SymBlockHeader / SymNode tables (ONTO_KIND_STATIC)
// - Programmatic runtime OntologyModel builder (ONTO_KIND_DYNAMIC)
// - Mix-and-match composition (ONTO_KIND_COMPOSED)
// - TBox classification & consistency via TypeReasoner (SAT + Octagon + Interval Taxonomy)
// - ABox & Horn/Datalog rule evaluation with PosBool provenance & retraction via DatalogEngine
// - Ontology <-> DAEModel connector compatibility check & AOT flat checker codegen

import { stdAlloc } from "../alloc/arena";
import { PolyglotImportResult } from "../interop/polyglot-types";
import { NK_CALL, NK_IDENT, NK_INT, NK_STR } from "../../stage0/ast";
import { reloc, SymBlockHeader, SymNode, symLitEq, symStrEq } from "../../dsl/sym";
import {
  DL_RULE_JOIN,
  DL_RULE_NEG,
  dlAddFact,
  dlAddJoinRule,
  dlAddNegRule,
  dlEvalFixedPoint,
  dlFactCount,
  dlFactProv,
  dlFindFact,
  dlNew,
  dlRetractToken,
  DlFact,
  DlRule,
  DatalogEngine,
} from "./datalog";
import {
  reasonerAddBoolClause,
  reasonerAddDiff,
  reasonerAddLower,
  reasonerAddSubtype,
  reasonerAddUpper,
  reasonerCheckConsistent,
  reasonerCheckSubtype,
  reasonerNew,
  TypeReasoner,
} from "./reasoner";
import { taxAddSubtype, taxComputeIntervals, taxIsSubtype, taxNew } from "./taxonomy";

export const ONTO_KIND_STATIC: i32 = 1;
export const ONTO_KIND_DYNAMIC: i32 = 2;
export const ONTO_KIND_COMPOSED: i32 = 3;

export newtype OntoSymId = i32;

export enum OntologyKind {
  Static = 1,
  Dynamic = 2,
  Composed = 3,
}

export enum OntologyAxiomKind {
  SubClass = 1,
  Disjoint = 2,
  Equivalent = 3,
  Transitive = 4,
  Symmetric = 5,
  Inverse = 6,
  Domain = 7,
  Range = 8,
  Functional = 9,
  Irreflexive = 10,
  Asymmetric = 11,
}

const MAX_ONTO_SYMS: i32 = 256;
const MAX_ONTO_PAIRS: i32 = 256;

export struct OntologyModel {
  kind: i32;
  reasonerPtr: usize;
  dlPtr: usize;
  symCap: i32;
  symCount: i32;
  symPtrs: usize;
  symLens: usize;
  disjointCount: i32;
  disjointA: usize;
  disjointB: usize;
  equivCount: i32;
  equivA: usize;
  equivB: usize;
  transCount: i32;
  transRels: usize;
  symmCount: i32;
  symmRels: usize;
  invCount: i32;
  invA: usize;
  invB: usize;
  domCount: i32;
  domRels: usize;
  domCls: usize;
  rngCount: i32;
  rngRels: usize;
  rngCls: usize;
  someCount: i32;
  someSub: usize;
  someRel: usize;
  someTgt: usize;
  allCount: i32;
  allCls: usize;
  allRel: usize;
  allTgt: usize;
  funcCount: i32;
  funcRels: usize;
  irreflCount: i32;
  irreflRels: usize;
  asymCount: i32;
  asymRels: usize;
  cardCount: i32;
  cardCls: usize;
  cardRel: usize;
  cardMin: usize;
  cardMax: usize;
  tempCount: i32;
  tempSyms: usize;
  isAPredId: i32;
  entNamePtr: usize;
  entNameLen: i32;
  parentA: usize;
  parentB: usize;

  fn create(): ptr<OntologyModel> {
    return ontoDynamicNew() as ptr<OntologyModel>;
  }

  fn fromEntity(entNamePtr: usize, entNameLen: i32): ptr<OntologyModel> {
    return ontoFromEntity(entNamePtr, entNameLen) as ptr<OntologyModel>;
  }

  fn compose(a: ptr<OntologyModel>, b: ptr<OntologyModel>): ptr<OntologyModel> {
    return ontoCompose(a as usize, b as usize) as ptr<OntologyModel>;
  }

  fn kindEnum(self: ptr<OntologyModel>): OntologyKind {
    if (self.kind == 1) return 1 as OntologyKind;
    if (self.kind == 3) return 3 as OntologyKind;
    return 2 as OntologyKind;
  }

  fn intern(self: ptr<OntologyModel>, namePtr: usize, nameLen: i32): i32 {
    return ontoIntern(self as usize, namePtr, nameLen);
  }

  fn findSymbol(self: ptr<OntologyModel>, namePtr: usize, nameLen: i32): i32 {
    return ontoFindSymbol(self as usize, namePtr, nameLen);
  }

  fn addClass(self: ptr<OntologyModel>, namePtr: usize, nameLen: i32): i32 {
    return ontoAddClass(self as usize, namePtr, nameLen);
  }

  fn addSubclass(self: ptr<OntologyModel>, childId: i32, parentId: i32): bool {
    return ontoAddSubClass(self as usize, childId, parentId);
  }

  fn addSubClass(self: ptr<OntologyModel>, childId: i32, parentId: i32): bool {
    return ontoAddSubClass(self as usize, childId, parentId);
  }

  fn isSubclass(self: ptr<OntologyModel>, childId: i32, parentId: i32): bool {
    return ontoIsSubtype(self as usize, childId, parentId);
  }

  fn isSubtype(self: ptr<OntologyModel>, childId: i32, parentId: i32): bool {
    return ontoIsSubtype(self as usize, childId, parentId);
  }

  fn addDisjoint(self: ptr<OntologyModel>, clsA: i32, clsB: i32): bool {
    return ontoAddDisjoint(self as usize, clsA, clsB);
  }

  fn areDisjoint(self: ptr<OntologyModel>, clsA: i32, clsB: i32): bool {
    return ontoAreDisjoint(self as usize, clsA, clsB);
  }

  fn addEquivalent(self: ptr<OntologyModel>, clsA: i32, clsB: i32): bool {
    return ontoAddEquivalent(self as usize, clsA, clsB);
  }

  fn addTransitive(self: ptr<OntologyModel>, relId: i32): bool {
    return ontoAddTransitive(self as usize, relId);
  }

  fn addSymmetric(self: ptr<OntologyModel>, relId: i32): bool {
    return ontoAddSymmetric(self as usize, relId);
  }

  fn addInverse(self: ptr<OntologyModel>, rel1: i32, rel2: i32): bool {
    return ontoAddInverse(self as usize, rel1, rel2);
  }

  fn addDomain(self: ptr<OntologyModel>, relId: i32, clsId: i32): bool {
    return ontoAddDomain(self as usize, relId, clsId);
  }

  fn addRange(self: ptr<OntologyModel>, relId: i32, clsId: i32): bool {
    return ontoAddRange(self as usize, relId, clsId);
  }

  fn addSomeValuesFrom(self: ptr<OntologyModel>, subCls: i32, relId: i32, targetCls: i32): bool {
    return ontoAddSomeValuesFrom(self as usize, subCls, relId, targetCls);
  }

  fn addAllValuesFrom(self: ptr<OntologyModel>, clsId: i32, relId: i32, targetCls: i32): bool {
    return ontoAddAllValuesFrom(self as usize, clsId, relId, targetCls);
  }

  fn addPropertyChain(self: ptr<OntologyModel>, r1: i32, r2: i32, r3: i32): bool {
    return ontoAddPropertyChain(self as usize, r1, r2, r3);
  }

  fn addFunctional(self: ptr<OntologyModel>, relId: i32): bool {
    return ontoAddFunctional(self as usize, relId);
  }

  fn addIrreflexive(self: ptr<OntologyModel>, relId: i32): bool {
    return ontoAddIrreflexive(self as usize, relId);
  }

  fn addAsymmetric(self: ptr<OntologyModel>, relId: i32): bool {
    return ontoAddAsymmetric(self as usize, relId);
  }

  fn addReifiedRelation(self: ptr<OntologyModel>, relId: i32, srcCls: i32, tgtCls: i32): bool {
    return ontoAddReifiedRelation(self as usize, relId, srcCls, tgtCls);
  }

  fn addMinCard(self: ptr<OntologyModel>, clsId: i32, relId: i32, minN: i32): bool {
    return ontoAddMinCard(self as usize, clsId, relId, minN);
  }

  fn addMaxCard(self: ptr<OntologyModel>, clsId: i32, relId: i32, maxN: i32): bool {
    return ontoAddMaxCard(self as usize, clsId, relId, maxN);
  }

  fn addExactCard(self: ptr<OntologyModel>, clsId: i32, relId: i32, exactN: i32): bool {
    return ontoAddExactCard(self as usize, clsId, relId, exactN);
  }

  fn addTemporalInterval(self: ptr<OntologyModel>, intervalSymId: i32, tStartMs: i32, tEndMs: i32): i32 {
    return ontoAddTemporalInterval(self as usize, intervalSymId, tStartMs, tEndMs);
  }

  fn addHappensBefore(self: ptr<OntologyModel>, intervalA: i32, intervalB: i32): bool {
    return ontoAddHappensBefore(self as usize, intervalA, intervalB);
  }

  fn addHappensDuring(self: ptr<OntologyModel>, inner: i32, outer: i32): bool {
    return ontoAddHappensDuring(self as usize, inner, outer);
  }

  fn addMaxDuration(self: ptr<OntologyModel>, intervalId: i32, maxDurMs: i32): bool {
    return ontoAddMaxDuration(self as usize, intervalId, maxDurMs);
  }

  fn addSubsets(self: ptr<OntologyModel>, subFeat: i32, superFeat: i32): bool {
    return ontoAddSubsets(self as usize, subFeat, superFeat);
  }

  fn addRedefines(self: ptr<OntologyModel>, redefFeat: i32, origFeat: i32, newType: i32, origType: i32): bool {
    return ontoAddRedefines(self as usize, redefFeat, origFeat, newType, origType);
  }

  fn addNumericUpper(self: ptr<OntologyModel>, varId: i32, c: i32): void {
    ontoAddNumericUpper(self as usize, varId, c);
  }

  fn addNumericLower(self: ptr<OntologyModel>, varId: i32, c: i32): void {
    ontoAddNumericLower(self as usize, varId, c);
  }

  fn addNumericDiff(self: ptr<OntologyModel>, v: i32, u: i32, c: i32): void {
    ontoAddNumericDiff(self as usize, v, u, c);
  }

  fn addBoolClause(self: ptr<OntologyModel>, litsPtr: ptr<i32>, len: i32): bool {
    return ontoAddBoolClause(self as usize, litsPtr, len);
  }

  fn addFact(self: ptr<OntologyModel>, predId: i32, a1: i32, a2: i32, a3: i32, prov: i32): i32 {
    return ontoAddFact(self as usize, predId, a1, a2, a3, prov);
  }

  fn retractToken(self: ptr<OntologyModel>, tokenId: i32): i32 {
    return ontoRetractToken(self as usize, tokenId);
  }

  fn classify(self: ptr<OntologyModel>): bool {
    return ontoClassify(self as usize);
  }

  fn checkBundle(self: ptr<OntologyModel>): bool {
    return ontoCheckBundle(self as usize);
  }

  fn evalRules(self: ptr<OntologyModel>): i32 {
    return ontoEvalRules(self as usize);
  }

  fn hasFact(self: ptr<OntologyModel>, predId: i32, a1: i32, a2: i32, a3: i32): bool {
    return ontoHasFact(self as usize, predId, a1, a2, a3);
  }

  fn factProvenance(self: ptr<OntologyModel>, predId: i32, a1: i32, a2: i32, a3: i32): i32 {
    return ontoFactProvenance(self as usize, predId, a1, a2, a3);
  }

  fn factCount(self: ptr<OntologyModel>): i32 {
    return ontoFactCount(self as usize);
  }

  fn checkConnect(self: ptr<OntologyModel>, portTypeA: i32, portTypeB: i32): bool {
    return ontoCheckConnect(self as usize, portTypeA, portTypeB);
  }

  fn emitFlatCheckerMs(self: ptr<OntologyModel>, outBuf: usize, maxCap: i32): i32 {
    return ontoEmitFlatCheckerMs(self as usize, outBuf, maxCap);
  }

  fn loadTurtle(self: ptr<OntologyModel>, ttlPtr: usize, ttlLen: i32): i32 {
    return ontoLoadTurtle(self as usize, ttlPtr, ttlLen);
  }

  fn emitTurtle(self: ptr<OntologyModel>, outBuf: usize, maxCap: i32): i32 {
    return ontoEmitTurtle(self as usize, outBuf, maxCap);
  }
}

@unsafe
function getSlotPtr(arr: usize, idx: i32): usize {
  return load<i64>(arr + ((idx * 8) as usize)) as usize;
}

@unsafe
function setSlotPtr(arr: usize, idx: i32, val: usize): void {
  store<i64>(arr + ((idx * 8) as usize), val as i64);
}

@unsafe
function getSlotI32(arr: usize, idx: i32): i32 {
  return load<i32>(arr + ((idx * 4) as usize));
}

@unsafe
function setSlotI32(arr: usize, idx: i32, val: i32): void {
  store<i32>(arr + ((idx * 4) as usize), val);
}

function allocOntologyBase(kind: i32): usize {
  let op: usize = stdAlloc(sizeof(OntologyModel));
  let o: OntologyModel = changetype<OntologyModel>(op);
  o.kind = kind;
  o.reasonerPtr = reasonerNew(MAX_ONTO_SYMS, 128, MAX_ONTO_SYMS);
  o.dlPtr = dlNew(2048, 256);
  o.symCap = MAX_ONTO_SYMS;
  o.symCount = 0;
  o.symPtrs = stdAlloc(MAX_ONTO_SYMS * 8);
  o.symLens = stdAlloc(MAX_ONTO_SYMS * 4);
  o.disjointCount = 0;
  o.disjointA = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.disjointB = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.equivCount = 0;
  o.equivA = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.equivB = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.transCount = 0;
  o.transRels = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.symmCount = 0;
  o.symmRels = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.invCount = 0;
  o.invA = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.invB = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.domCount = 0;
  o.domRels = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.domCls = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.rngCount = 0;
  o.rngRels = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.rngCls = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.someCount = 0;
  o.someSub = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.someRel = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.someTgt = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.allCount = 0;
  o.allCls = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.allRel = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.allTgt = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.funcCount = 0;
  o.funcRels = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.irreflCount = 0;
  o.irreflRels = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.asymCount = 0;
  o.asymRels = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.cardCount = 0;
  o.cardCls = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.cardRel = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.cardMin = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.cardMax = stdAlloc(MAX_ONTO_PAIRS * 4);
  o.tempCount = 0;
  o.tempSyms = stdAlloc(64 * 4);
  o.entNamePtr = 0;
  o.entNameLen = 0;
  o.parentA = 0;
  o.parentB = 0;
  o.isAPredId = ontoIntern(op, "isA" as usize, 3);
  return op;
}

export fn ontoDynamicNew(): usize {
  return allocOntologyBase(ONTO_KIND_DYNAMIC);
}

// 1-based symbol IDs (1..symCount) so Datalog predicates are always > 0.
export fn ontoFindSymbol(oPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (oPtr == 0 || namePtr == 0 || nameLen <= 0) return -1;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  for (let i: i32 = 1; i <= o.symCount; i++) {
    let sp: usize = getSlotPtr(o.symPtrs, i);
    let sl: i32 = getSlotI32(o.symLens, i);
    if (symStrEq(sp, sl, namePtr, nameLen)) return i;
  }
  return -1;
}

@unsafe
export fn ontoIntern(oPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (oPtr == 0 || namePtr == 0 || nameLen <= 0) return -1;
  let existing: i32 = ontoFindSymbol(oPtr, namePtr, nameLen);
  if (existing > 0) return existing;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.symCount + 1 >= o.symCap) return -1;
  let id: i32 = o.symCount + 1;
  o.symCount = id;
  let copy: usize = stdAlloc(nameLen + 1);
  for (let i: i32 = 0; i < nameLen; i++) {
    store<u8>(copy + (i as usize), load<u8>(namePtr + (i as usize)));
  }
  store<u8>(copy + (nameLen as usize), 0);
  setSlotPtr(o.symPtrs, id, copy);
  setSlotI32(o.symLens, id, nameLen);
  return id;
}

export fn ontoAddClass(oPtr: usize, namePtr: usize, nameLen: i32): i32 {
  return ontoIntern(oPtr, namePtr, nameLen);
}

export fn ontoAddSubClass(oPtr: usize, childId: i32, parentId: i32): bool {
  if (oPtr == 0 || childId <= 0 || parentId <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  return reasonerAddSubtype(o.reasonerPtr, parentId, childId);
}

export fn ontoAddDisjoint(oPtr: usize, clsA: i32, clsB: i32): bool {
  if (oPtr == 0 || clsA <= 0 || clsB <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.disjointCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.disjointCount;
  o.disjointCount = idx + 1;
  setSlotI32(o.disjointA, idx, clsA);
  setSlotI32(o.disjointB, idx, clsB);
  return true;
}

export fn ontoAreDisjoint(oPtr: usize, clsA: i32, clsB: i32): bool {
  if (oPtr == 0 || clsA <= 0 || clsB <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  for (let i: i32 = 0; i < o.disjointCount; i++) {
    let da: i32 = getSlotI32(o.disjointA, i);
    let db: i32 = getSlotI32(o.disjointB, i);
    if ((ontoIsSubtype(oPtr, clsA, da) && ontoIsSubtype(oPtr, clsB, db)) ||
        (ontoIsSubtype(oPtr, clsA, db) && ontoIsSubtype(oPtr, clsB, da))) {
      return true;
    }
  }
  return false;
}

export fn ontoAddEquivalent(oPtr: usize, clsA: i32, clsB: i32): bool {
  if (oPtr == 0 || clsA <= 0 || clsB <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.equivCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.equivCount;
  o.equivCount = idx + 1;
  setSlotI32(o.equivA, idx, clsA);
  setSlotI32(o.equivB, idx, clsB);
  return true;
}

export fn ontoAddTransitive(oPtr: usize, relId: i32): bool {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.transCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.transCount;
  o.transCount = idx + 1;
  setSlotI32(o.transRels, idx, relId);
  // r(x, z) :- r(x, y), r(y, z)
  dlAddJoinRule(o.dlPtr, 0, relId, relId, relId, 2, 1, 1, 5, 0);
  return true;
}

export fn ontoAddSymmetric(oPtr: usize, relId: i32): bool {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.symmCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.symmCount;
  o.symmCount = idx + 1;
  setSlotI32(o.symmRels, idx, relId);
  // r(y, x) :- r(x, y)
  dlAddJoinRule(o.dlPtr, 0, relId, relId, -1, 0, 0, 2, 1, 0);
  return true;
}

export fn ontoAddInverse(oPtr: usize, rel1: i32, rel2: i32): bool {
  if (oPtr == 0 || rel1 <= 0 || rel2 <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.invCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.invCount;
  o.invCount = idx + 1;
  setSlotI32(o.invA, idx, rel1);
  setSlotI32(o.invB, idx, rel2);
  dlAddJoinRule(o.dlPtr, 0, rel2, rel1, -1, 0, 0, 2, 1, 0);
  dlAddJoinRule(o.dlPtr, 0, rel1, rel2, -1, 0, 0, 2, 1, 0);
  return true;
}

export fn ontoAddDomain(oPtr: usize, relId: i32, clsId: i32): bool {
  if (oPtr == 0 || relId <= 0 || clsId <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.domCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.domCount;
  o.domCount = idx + 1;
  setSlotI32(o.domRels, idx, relId);
  setSlotI32(o.domCls, idx, clsId);
  // cls(x) :- rel(x, y)
  dlAddJoinRule(o.dlPtr, 0, clsId, relId, -1, 0, 0, 1, 0, 0);
  return true;
}

export fn ontoAddRange(oPtr: usize, relId: i32, clsId: i32): bool {
  if (oPtr == 0 || relId <= 0 || clsId <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.rngCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.rngCount;
  o.rngCount = idx + 1;
  setSlotI32(o.rngRels, idx, relId);
  setSlotI32(o.rngCls, idx, clsId);
  // cls(y) :- rel(x, y)
  dlAddJoinRule(o.dlPtr, 0, clsId, relId, -1, 0, 0, 2, 0, 0);
  return true;
}

// EL++: subCls <= exists rel.targetCls (TBox completion + satisfiability)
export fn ontoAddSomeValuesFrom(oPtr: usize, subCls: i32, relId: i32, targetCls: i32): bool {
  if (oPtr == 0 || subCls <= 0 || relId <= 0 || targetCls <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.someCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.someCount;
  o.someCount = idx + 1;
  setSlotI32(o.someSub, idx, subCls);
  setSlotI32(o.someRel, idx, relId);
  setSlotI32(o.someTgt, idx, targetCls);
  return true;
}

// EL++ / OWL 2 RL: cls <= forall rel.targetCls  ==>  targetCls(y) :- cls(x), rel(x, y)
export fn ontoAddAllValuesFrom(oPtr: usize, clsId: i32, relId: i32, targetCls: i32): bool {
  if (oPtr == 0 || clsId <= 0 || relId <= 0 || targetCls <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.allCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.allCount;
  o.allCount = idx + 1;
  setSlotI32(o.allCls, idx, clsId);
  setSlotI32(o.allRel, idx, relId);
  setSlotI32(o.allTgt, idx, targetCls);
  dlAddJoinRule(o.dlPtr, 0, targetCls, clsId, relId, 1, 1, 5, 0, 0);
  return true;
}

// Property chain: r1 o r2 <= r3  ==>  r3(x, z) :- r1(x, y), r2(y, z)
export fn ontoAddPropertyChain(oPtr: usize, r1: i32, r2: i32, r3: i32): bool {
  if (oPtr == 0 || r1 <= 0 || r2 <= 0 || r3 <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  dlAddJoinRule(o.dlPtr, 0, r3, r1, r2, 2, 1, 1, 5, 0);
  return true;
}

export fn ontoAddFunctional(oPtr: usize, relId: i32): bool {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.funcCount >= MAX_ONTO_PAIRS) return false;
  setSlotI32(o.funcRels, o.funcCount, relId);
  o.funcCount += 1;
  return true;
}

export fn ontoAddIrreflexive(oPtr: usize, relId: i32): bool {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.irreflCount >= MAX_ONTO_PAIRS) return false;
  setSlotI32(o.irreflRels, o.irreflCount, relId);
  o.irreflCount += 1;
  return true;
}

export fn ontoAddAsymmetric(oPtr: usize, relId: i32): bool {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  if (o.asymCount >= MAX_ONTO_PAIRS) return false;
  setSlotI32(o.asymRels, o.asymCount, relId);
  o.asymCount += 1;
  return true;
}

// OML-style reified relation entity: sets domain(rel, srcCls) and range(rel, tgtCls)
export fn ontoAddReifiedRelation(oPtr: usize, relId: i32, srcCls: i32, tgtCls: i32): bool {
  if (!ontoAddDomain(oPtr, relId, srcCls)) return false;
  return ontoAddRange(oPtr, relId, tgtCls);
}

function getOrCreateCardSlot(o: OntologyModel, clsId: i32, relId: i32): i32 {
  for (let i: i32 = 0; i < o.cardCount; i++) {
    if (getSlotI32(o.cardCls, i) == clsId && getSlotI32(o.cardRel, i) == relId) return i;
  }
  if (o.cardCount >= 64) return -1;
  let idx: i32 = o.cardCount;
  o.cardCount = idx + 1;
  setSlotI32(o.cardCls, idx, clsId);
  setSlotI32(o.cardRel, idx, relId);
  setSlotI32(o.cardMin, idx, 0);
  setSlotI32(o.cardMax, idx, 1000000000);
  return idx;
}

export fn ontoAddMinCard(oPtr: usize, clsId: i32, relId: i32, minN: i32): bool {
  if (oPtr == 0 || clsId <= 0 || relId <= 0 || minN < 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let idx: i32 = getOrCreateCardSlot(o, clsId, relId);
  if (idx < 0) return false;
  if (minN > getSlotI32(o.cardMin, idx)) setSlotI32(o.cardMin, idx, minN);
  reasonerAddLower(o.reasonerPtr, idx, minN);
  return true;
}

export fn ontoAddMaxCard(oPtr: usize, clsId: i32, relId: i32, maxN: i32): bool {
  if (oPtr == 0 || clsId <= 0 || relId <= 0 || maxN < 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let idx: i32 = getOrCreateCardSlot(o, clsId, relId);
  if (idx < 0) return false;
  if (maxN < getSlotI32(o.cardMax, idx)) setSlotI32(o.cardMax, idx, maxN);
  reasonerAddUpper(o.reasonerPtr, idx, maxN);
  return true;
}

export fn ontoAddExactCard(oPtr: usize, clsId: i32, relId: i32, exactN: i32): bool {
  if (!ontoAddMinCard(oPtr, clsId, relId, exactN)) return false;
  return ontoAddMaxCard(oPtr, clsId, relId, exactN);
}

// Space-Time (SysML v2 / BFO TemporalRegion) backed by Octagon vars 64..127 (2 vars per interval: tStart, tEnd).
function getOrCreateTempSlot(o: OntologyModel, intervalSymId: i32): i32 {
  for (let i: i32 = 0; i < o.tempCount; i++) {
    if (getSlotI32(o.tempSyms, i) == intervalSymId) return i;
  }
  if (o.tempCount >= 32) return -1;
  let idx: i32 = o.tempCount;
  o.tempCount = idx + 1;
  setSlotI32(o.tempSyms, idx, intervalSymId);
  let vStart: i32 = 64 + idx * 2;
  let vEnd: i32 = vStart + 1;
  // Valid interval invariant: tStart <= tEnd  <==>  tStart - tEnd <= 0
  reasonerAddDiff(o.reasonerPtr, vStart, vEnd, 0);
  return idx;
}

export fn ontoAddTemporalInterval(oPtr: usize, intervalSymId: i32, tStartMs: i32, tEndMs: i32): i32 {
  if (oPtr == 0 || intervalSymId <= 0) return -1;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let idx: i32 = getOrCreateTempSlot(o, intervalSymId);
  if (idx < 0) return -1;
  let vStart: i32 = 64 + idx * 2;
  let vEnd: i32 = vStart + 1;
  reasonerAddLower(o.reasonerPtr, vStart, tStartMs);
  reasonerAddUpper(o.reasonerPtr, vStart, tStartMs);
  reasonerAddLower(o.reasonerPtr, vEnd, tEndMs);
  reasonerAddUpper(o.reasonerPtr, vEnd, tEndMs);
  return idx;
}

// SysML v2 happensBefore(A, B): tEnd(A) <= tStart(B)
export fn ontoAddHappensBefore(oPtr: usize, intervalA: i32, intervalB: i32): bool {
  if (oPtr == 0 || intervalA <= 0 || intervalB <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let ia: i32 = getOrCreateTempSlot(o, intervalA);
  let ib: i32 = getOrCreateTempSlot(o, intervalB);
  if (ia < 0 || ib < 0) return false;
  let vEndA: i32 = 64 + ia * 2 + 1;
  let vStartB: i32 = 64 + ib * 2;
  reasonerAddDiff(o.reasonerPtr, vEndA, vStartB, 0);
  return true;
}

// SysML v2 happensDuring(inner, outer): tStart(outer) <= tStart(inner) && tEnd(inner) <= tEnd(outer)
export fn ontoAddHappensDuring(oPtr: usize, inner: i32, outer: i32): bool {
  if (oPtr == 0 || inner <= 0 || outer <= 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let ii: i32 = getOrCreateTempSlot(o, inner);
  let io: i32 = getOrCreateTempSlot(o, outer);
  if (ii < 0 || io < 0) return false;
  let vStartIn: i32 = 64 + ii * 2;
  let vEndIn: i32 = vStartIn + 1;
  let vStartOut: i32 = 64 + io * 2;
  let vEndOut: i32 = vStartOut + 1;
  reasonerAddDiff(o.reasonerPtr, vStartOut, vStartIn, 0);
  reasonerAddDiff(o.reasonerPtr, vEndIn, vEndOut, 0);
  return true;
}

// Duration bound: tEnd - tStart <= maxDurMs
export fn ontoAddMaxDuration(oPtr: usize, intervalId: i32, maxDurMs: i32): bool {
  if (oPtr == 0 || intervalId <= 0 || maxDurMs < 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let idx: i32 = getOrCreateTempSlot(o, intervalId);
  if (idx < 0) return false;
  let vStart: i32 = 64 + idx * 2;
  let vEnd: i32 = vStart + 1;
  reasonerAddDiff(o.reasonerPtr, vEnd, vStart, maxDurMs);
  return true;
}

// KerML feature subsetting (`subFeat :> superFeat`)
export fn ontoAddSubsets(oPtr: usize, subFeat: i32, superFeat: i32): bool {
  return ontoAddSubClass(oPtr, subFeat, superFeat);
}

// KerML feature redefinition (`redefFeat :>> origFeat` with covariant type narrowing)
export fn ontoAddRedefines(oPtr: usize, redefFeat: i32, origFeat: i32, newType: i32, origType: i32): bool {
  if (oPtr == 0 || redefFeat <= 0 || origFeat <= 0) return false;
  if (!ontoAddSubClass(oPtr, redefFeat, origFeat)) return false;
  if (newType > 0 && origType > 0 && newType != origType) {
    // Enforce covariant type narrowing: newType <: origType via SAT implication + Taxonomy
    let o: OntologyModel = changetype<OntologyModel>(oPtr);
    taxComputeIntervals(changetype<TypeReasoner>(o.reasonerPtr).taxPtr);
    let cl: ptr<i32> = stdAlloc(8) as ptr<i32>;
    cl[0] = -newType;
    cl[1] = origType;
    reasonerAddBoolClause(o.reasonerPtr, cl, 2);
    if (!ontoIsSubtype(oPtr, newType, origType)) {
      // Force unsatisfiability if newType is not a subtype of origType
      let u1: ptr<i32> = stdAlloc(4) as ptr<i32>;
      u1[0] = newType;
      reasonerAddBoolClause(o.reasonerPtr, u1, 1);
      u1[0] = -newType;
      reasonerAddBoolClause(o.reasonerPtr, u1, 1);
      return false;
    }
  }
  return true;
}

export fn ontoAddNumericUpper(oPtr: usize, varId: i32, c: i32): void {
  if (oPtr == 0) return;
  reasonerAddUpper(changetype<OntologyModel>(oPtr).reasonerPtr, varId, c);
}

export fn ontoAddNumericLower(oPtr: usize, varId: i32, c: i32): void {
  if (oPtr == 0) return;
  reasonerAddLower(changetype<OntologyModel>(oPtr).reasonerPtr, varId, c);
}

export fn ontoAddNumericDiff(oPtr: usize, v: i32, u: i32, c: i32): void {
  if (oPtr == 0) return;
  reasonerAddDiff(changetype<OntologyModel>(oPtr).reasonerPtr, v, u, c);
}

export fn ontoAddBoolClause(oPtr: usize, litsPtr: ptr<i32>, len: i32): bool {
  if (oPtr == 0) return false;
  return reasonerAddBoolClause(changetype<OntologyModel>(oPtr).reasonerPtr, litsPtr, len);
}

export fn ontoAddFact(oPtr: usize, predId: i32, a1: i32, a2: i32, a3: i32, prov: i32): i32 {
  if (oPtr == 0 || predId <= 0) return -1;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let fIdx: i32 = dlAddFact(o.dlPtr, predId, a1, a2, a3, prov);
  // Mirror `isA(ind, cls)` as unary `cls(ind)` so rules like `VoltageSource(x)` fire directly
  if (predId == o.isAPredId && a1 > 0 && a2 > 0) {
    dlAddFact(o.dlPtr, a2, a1, 0, 0, prov);
  }
  return fIdx;
}

export fn ontoRetractToken(oPtr: usize, tokenId: i32): i32 {
  if (oPtr == 0) return 0;
  return dlRetractToken(changetype<OntologyModel>(oPtr).dlPtr, tokenId);
}

export fn ontoAddJoinRule(
  oPtr: usize,
  stratum: i32,
  headPred: i32,
  b1Pred: i32,
  b2Pred: i32,
  b1JoinSlot: i32,
  b2JoinSlot: i32,
  h1Src: i32,
  h2Src: i32,
  h3Src: i32
): i32 {
  if (oPtr == 0) return -1;
  return dlAddJoinRule(
    changetype<OntologyModel>(oPtr).dlPtr,
    stratum,
    headPred,
    b1Pred,
    b2Pred,
    b1JoinSlot,
    b2JoinSlot,
    h1Src,
    h2Src,
    h3Src
  );
}

export fn ontoAddNegRule(
  oPtr: usize,
  stratum: i32,
  headPred: i32,
  posPred: i32,
  negPred: i32,
  posSlot1: i32,
  negSlot1: i32,
  posSlot2: i32,
  negSlot2: i32,
  h1Src: i32,
  h2Src: i32,
  h3Src: i32
): i32 {
  if (oPtr == 0) return -1;
  return dlAddNegRule(
    changetype<OntologyModel>(oPtr).dlPtr,
    stratum,
    headPred,
    posPred,
    negPred,
    posSlot1,
    negSlot1,
    posSlot2,
    negSlot2,
    h1Src,
    h2Src,
    h3Src
  );
}

@unsafe
function internSymArg(oPtr: usize, argPtr: usize, delta: usize): i32 {
  if (argPtr == 0) return 0;
  let n: SymNode = changetype<SymNode>(reloc(argPtr, delta));
  if (n.kind == NK_INT) return n.intVal;
  if ((n.kind == NK_IDENT || n.kind == NK_STR) && n.nameLen > 0) {
    return ontoIntern(oPtr, reloc(n.namePtr, delta), n.nameLen);
  }
  return 0;
}

function findVarInList(varsPtr: usize, varLens: usize, varCount: i32, namePtr: usize, nameLen: i32): i32 {
  for (let i: i32 = 0; i < varCount; i++) {
    let vp: usize = getSlotPtr(varsPtr, i);
    let vl: i32 = getSlotI32(varLens, i);
    if (symStrEq(vp, vl, namePtr, nameLen)) return i;
  }
  return -1;
}

@unsafe
function lowerSymRuleCall(oPtr: usize, callPtr: usize, delta: usize): void {
  let c: SymNode = changetype<SymNode>(reloc(callPtr, delta));
  if (c.kind != NK_CALL) return;
  let cname: usize = reloc(c.namePtr, delta);
  if (!symLitEq(cname, c.nameLen, "rule" as usize) && !symLitEq(cname, c.nameLen, "infer" as usize)) return;

  let headPtr: usize = c.leftPtr;
  if (headPtr == 0) return;
  let head: SymNode = changetype<SymNode>(reloc(headPtr, delta));
  if (head.kind != NK_CALL) return;
  let b1Ptr: usize = head.nextPtr;
  if (b1Ptr == 0) return;
  let b1: SymNode = changetype<SymNode>(reloc(b1Ptr, delta));
  if (b1.kind != NK_CALL) return;

  let b2Ptr: usize = b1.nextPtr;
  let isNeg: bool = false;
  let b2NodePtr: usize = b2Ptr;
  if (b2Ptr != 0) {
    let b2Check: SymNode = changetype<SymNode>(reloc(b2Ptr, delta));
    if (b2Check.kind == NK_CALL && symLitEq(reloc(b2Check.namePtr, delta), b2Check.nameLen, "not" as usize)) {
      isNeg = true;
      b2NodePtr = b2Check.leftPtr;
    }
  }

  let headPred: i32 = ontoIntern(oPtr, reloc(head.namePtr, delta), head.nameLen);
  let b1Pred: i32 = ontoIntern(oPtr, reloc(b1.namePtr, delta), b1.nameLen);
  let b2Pred: i32 = -1;
  if (b2NodePtr != 0) {
    let b2: SymNode = changetype<SymNode>(reloc(b2NodePtr, delta));
    if (b2.kind == NK_CALL) {
      b2Pred = ontoIntern(oPtr, reloc(b2.namePtr, delta), b2.nameLen);
    }
  }

  // Collect argument names for b1 (slots 1..3) and b2 (slots 4..6)
  let b1Vars: usize = stdAlloc(24);
  let b1Lens: usize = stdAlloc(12);
  let b1Cnt: i32 = 0;
  let a: usize = b1.leftPtr;
  while (a != 0 && b1Cnt < 3) {
    let an: SymNode = changetype<SymNode>(reloc(a, delta));
    setSlotPtr(b1Vars, b1Cnt, reloc(an.namePtr, delta));
    setSlotI32(b1Lens, b1Cnt, an.nameLen);
    b1Cnt += 1;
    a = an.nextPtr;
  }

  let b2Vars: usize = stdAlloc(24);
  let b2Lens: usize = stdAlloc(12);
  let b2Cnt: i32 = 0;
  if (b2Pred > 0 && b2NodePtr != 0) {
    let b2: SymNode = changetype<SymNode>(reloc(b2NodePtr, delta));
    a = b2.leftPtr;
    while (a != 0 && b2Cnt < 3) {
      let an: SymNode = changetype<SymNode>(reloc(a, delta));
      setSlotPtr(b2Vars, b2Cnt, reloc(an.namePtr, delta));
      setSlotI32(b2Lens, b2Cnt, an.nameLen);
      b2Cnt += 1;
      a = an.nextPtr;
    }
  }

  // Find join slots between b1 and b2
  let j1s1: i32 = 0;
  let j1s2: i32 = 0;
  let j2s1: i32 = 0;
  let j2s2: i32 = 0;
  if (b2Pred > 0) {
    for (let i: i32 = 0; i < b1Cnt; i++) {
      let m: i32 = findVarInList(b2Vars, b2Lens, b2Cnt, getSlotPtr(b1Vars, i), getSlotI32(b1Lens, i));
      if (m >= 0) {
        if (j1s1 == 0) {
          j1s1 = i + 1;
          j1s2 = m + 1;
        } else if (j2s1 == 0) {
          j2s1 = i + 1;
          j2s2 = m + 1;
        }
      }
    }
  }

  // Map head args to 1..3 (b1) or 4..6 (b2)
  let hSrc: ptr<i32> = stdAlloc(12) as ptr<i32>;
  hSrc[0] = 0;
  hSrc[1] = 0;
  hSrc[2] = 0;
  let ha: usize = head.leftPtr;
  let hi: i32 = 0;
  while (ha != 0 && hi < 3) {
    let han: SymNode = changetype<SymNode>(reloc(ha, delta));
    let hp: usize = reloc(han.namePtr, delta);
    let hl: i32 = han.nameLen;
    let idx1: i32 = findVarInList(b1Vars, b1Lens, b1Cnt, hp, hl);
    if (idx1 >= 0) {
      hSrc[hi] = idx1 + 1;
    } else if (b2Pred > 0 && !isNeg) {
      let idx2: i32 = findVarInList(b2Vars, b2Lens, b2Cnt, hp, hl);
      if (idx2 >= 0) hSrc[hi] = idx2 + 4;
    }
    hi += 1;
    ha = han.nextPtr;
  }

  if (isNeg && b2Pred > 0) {
    ontoAddNegRule(oPtr, 1, headPred, b1Pred, b2Pred, j1s1, j1s2, j2s1, j2s2, hSrc[0], hSrc[1], hSrc[2]);
  } else {
    ontoAddJoinRule(oPtr, 0, headPred, b1Pred, b2Pred, j1s1, j1s2, hSrc[0], hSrc[1], hSrc[2]);
  }
}

// Shared axiom dispatch used by both runtime SymNode lowering and compile-time AstNode verification.
export fn ontoDispatchAxiom(
  oPtr: usize,
  cname: usize,
  nameLen: i32,
  a1: i32,
  a2: i32,
  a3: i32,
  hasA2: bool,
  hasA3: bool
): bool {
  if (symLitEq(cname, nameLen, "subClass" as usize) || symLitEq(cname, nameLen, "subClassOf" as usize)) {
    ontoAddSubClass(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "disjoint" as usize)) {
    ontoAddDisjoint(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "equivalent" as usize)) {
    ontoAddEquivalent(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "transitive" as usize)) {
    ontoAddTransitive(oPtr, a1);
    return true;
  } else if (symLitEq(cname, nameLen, "symmetric" as usize)) {
    ontoAddSymmetric(oPtr, a1);
    return true;
  } else if (symLitEq(cname, nameLen, "inverse" as usize)) {
    ontoAddInverse(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "domain" as usize)) {
    ontoAddDomain(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "range" as usize)) {
    ontoAddRange(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "functional" as usize)) {
    ontoAddFunctional(oPtr, a1);
    return true;
  } else if (symLitEq(cname, nameLen, "irreflexive" as usize)) {
    ontoAddIrreflexive(oPtr, a1);
    return true;
  } else if (symLitEq(cname, nameLen, "asymmetric" as usize)) {
    ontoAddAsymmetric(oPtr, a1);
    return true;
  } else if (symLitEq(cname, nameLen, "happensBefore" as usize)) {
    ontoAddHappensBefore(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "happensDuring" as usize)) {
    ontoAddHappensDuring(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "maxDuration" as usize)) {
    ontoAddMaxDuration(oPtr, a1, a2);
    return true;
  } else if (symLitEq(cname, nameLen, "subsets" as usize)) {
    ontoAddSubsets(oPtr, a1, a2);
    return true;
  } else if (hasA2 && hasA3) {
    if (symLitEq(cname, nameLen, "temporalInterval" as usize)) {
      ontoAddTemporalInterval(oPtr, a1, a2, a3);
      return true;
    } else if (symLitEq(cname, nameLen, "someValuesFrom" as usize)) {
      ontoAddSomeValuesFrom(oPtr, a1, a2, a3);
      return true;
    } else if (symLitEq(cname, nameLen, "allValuesFrom" as usize)) {
      ontoAddAllValuesFrom(oPtr, a1, a2, a3);
      return true;
    } else if (symLitEq(cname, nameLen, "propertyChain" as usize)) {
      ontoAddPropertyChain(oPtr, a1, a2, a3);
      return true;
    } else if (symLitEq(cname, nameLen, "reifiedRelation" as usize)) {
      ontoAddReifiedRelation(oPtr, a1, a2, a3);
      return true;
    } else if (symLitEq(cname, nameLen, "minCard" as usize)) {
      ontoAddMinCard(oPtr, a1, a2, a3);
      return true;
    } else if (symLitEq(cname, nameLen, "maxCard" as usize)) {
      ontoAddMaxCard(oPtr, a1, a2, a3);
      return true;
    } else if (symLitEq(cname, nameLen, "exactCard" as usize)) {
      ontoAddExactCard(oPtr, a1, a2, a3);
      return true;
    }
  }
  return false;
}

@unsafe
function lowerSymAxiomNode(oPtr: usize, nodePtr: usize, delta: usize): void {
  if (nodePtr == 0) return;
  let n: SymNode = changetype<SymNode>(reloc(nodePtr, delta));
  if (n.kind != NK_CALL) return;
  let arg1Ptr: usize = n.leftPtr;
  if (arg1Ptr == 0) return;
  let arg1: SymNode = changetype<SymNode>(reloc(arg1Ptr, delta));
  let arg2Ptr: usize = arg1.nextPtr;
  let arg3Ptr: usize = 0;
  if (arg2Ptr != 0) {
    arg3Ptr = changetype<SymNode>(reloc(arg2Ptr, delta)).nextPtr;
  }
  ontoDispatchAxiom(
    oPtr,
    reloc(n.namePtr, delta),
    n.nameLen,
    internSymArg(oPtr, arg1Ptr, delta),
    arg2Ptr != 0 ? internSymArg(oPtr, arg2Ptr, delta) : 0,
    arg3Ptr != 0 ? internSymArg(oPtr, arg3Ptr, delta) : 0,
    arg2Ptr != 0,
    arg3Ptr != 0
  );
}

@unsafe
function lowerSymFactNode(oPtr: usize, nodePtr: usize, delta: usize): void {
  if (nodePtr == 0) return;
  let n: SymNode = changetype<SymNode>(reloc(nodePtr, delta));
  if (n.kind != NK_CALL) return;
  let predId: i32 = ontoIntern(oPtr, reloc(n.namePtr, delta), n.nameLen);
  let a1: i32 = 0;
  let a2: i32 = 0;
  let a3: i32 = 0;
  let cur: usize = n.leftPtr;
  if (cur != 0) {
    a1 = internSymArg(oPtr, cur, delta);
    let c1: SymNode = changetype<SymNode>(reloc(cur, delta));
    cur = c1.nextPtr;
    if (cur != 0) {
      a2 = internSymArg(oPtr, cur, delta);
      let c2: SymNode = changetype<SymNode>(reloc(cur, delta));
      cur = c2.nextPtr;
      if (cur != 0) {
        a3 = internSymArg(oPtr, cur, delta);
      }
    }
  }
  ontoAddFact(oPtr, predId, a1, a2, a3, 1);
}

@unsafe
export fn ontoFromStaticSym(
  symPtr: usize,
  symCount: i32,
  propPtr: usize,
  propCount: i32,
  baseDelta: usize,
  namePtr: usize,
  nameLen: i32
): usize {
  if (symPtr == 0 || symCount <= 0) return 0;
  let op: usize = allocOntologyBase(ONTO_KIND_STATIC);
  let o: OntologyModel = changetype<OntologyModel>(op);
  o.entNamePtr = namePtr;
  o.entNameLen = nameLen;

  let relSymPtr: usize = symPtr + baseDelta;
  let matched: bool = false;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let entMatch: bool = nameLen <= 0 || symStrEq(reloc(hdr.entPtr, baseDelta), hdr.entLen, namePtr, nameLen);
    if (!entMatch) continue;
    let blkPtr: usize = reloc(hdr.blkPtr, baseDelta);
    let isAxiom: bool = symLitEq(blkPtr, hdr.blkLen, "axiom" as usize) || symLitEq(blkPtr, hdr.blkLen, "axioms" as usize);
    let isRules: bool = symLitEq(blkPtr, hdr.blkLen, "rules" as usize) || symLitEq(blkPtr, hdr.blkLen, "rule" as usize);
    let isFacts: bool = symLitEq(blkPtr, hdr.blkLen, "facts" as usize);
    if (!isAxiom && !isRules && !isFacts) continue;

    matched = true;
    let cur: usize = hdr.firstExpr;
    while (cur != 0) {
      let node: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
      if (isAxiom) lowerSymAxiomNode(op, cur, baseDelta);
      else if (isRules) lowerSymRuleCall(op, cur, baseDelta);
      else if (isFacts) lowerSymFactNode(op, cur, baseDelta);
      cur = node.nextPtr;
    }
  }

  if (!matched) return 0;
  return op;
}

export fn ontoFromEntity(entNamePtr: usize, entNameLen: i32): usize {
  let symPtr: usize = __ms_sym_ptr();
  let symCount: i32 = __ms_sym_count();
  let propPtr: usize = __ms_prop_ptr();
  let propCount: i32 = __ms_prop_count();
  return ontoFromStaticSym(symPtr, symCount, propPtr, propCount, 0, entNamePtr, entNameLen);
}

function copyOntologyInto(dstPtr: usize, srcPtr: usize): void {
  if (dstPtr == 0 || srcPtr == 0) return;
  let src: OntologyModel = changetype<OntologyModel>(srcPtr);
  let dst: OntologyModel = changetype<OntologyModel>(dstPtr);

  // Build symbol ID remap from src (1..src.symCount) to dst
  let remap: ptr<i32> = stdAlloc((src.symCount + 2) * 4) as ptr<i32>;
  remap[0] = 0;
  for (let i: i32 = 1; i <= src.symCount; i++) {
    remap[i] = ontoIntern(dstPtr, getSlotPtr(src.symPtrs, i), getSlotI32(src.symLens, i));
  }

  // Copy taxonomy subtype edges via O(1) pairs where child <: parent
  taxComputeIntervals(changetype<TypeReasoner>(src.reasonerPtr).taxPtr);
  for (let c: i32 = 1; c <= src.symCount; c++) {
    for (let p: i32 = 1; p <= src.symCount; p++) {
      if (c != p && reasonerCheckSubtype(src.reasonerPtr, c, p)) {
        ontoAddSubClass(dstPtr, remap[c], remap[p]);
      }
    }
  }

  for (let i: i32 = 0; i < src.disjointCount; i++) {
    ontoAddDisjoint(dstPtr, remap[getSlotI32(src.disjointA, i)], remap[getSlotI32(src.disjointB, i)]);
  }
  for (let i: i32 = 0; i < src.equivCount; i++) {
    ontoAddEquivalent(dstPtr, remap[getSlotI32(src.equivA, i)], remap[getSlotI32(src.equivB, i)]);
  }
  for (let i: i32 = 0; i < src.transCount; i++) {
    ontoAddTransitive(dstPtr, remap[getSlotI32(src.transRels, i)]);
  }
  for (let i: i32 = 0; i < src.symmCount; i++) {
    ontoAddSymmetric(dstPtr, remap[getSlotI32(src.symmRels, i)]);
  }
  for (let i: i32 = 0; i < src.invCount; i++) {
    ontoAddInverse(dstPtr, remap[getSlotI32(src.invA, i)], remap[getSlotI32(src.invB, i)]);
  }
  for (let i: i32 = 0; i < src.domCount; i++) {
    ontoAddDomain(dstPtr, remap[getSlotI32(src.domRels, i)], remap[getSlotI32(src.domCls, i)]);
  }
  for (let i: i32 = 0; i < src.rngCount; i++) {
    ontoAddRange(dstPtr, remap[getSlotI32(src.rngRels, i)], remap[getSlotI32(src.rngCls, i)]);
  }
  for (let i: i32 = 0; i < src.someCount; i++) {
    ontoAddSomeValuesFrom(dstPtr, remap[getSlotI32(src.someSub, i)], remap[getSlotI32(src.someRel, i)], remap[getSlotI32(src.someTgt, i)]);
  }
  for (let i: i32 = 0; i < src.allCount; i++) {
    ontoAddAllValuesFrom(dstPtr, remap[getSlotI32(src.allCls, i)], remap[getSlotI32(src.allRel, i)], remap[getSlotI32(src.allTgt, i)]);
  }
  for (let i: i32 = 0; i < src.funcCount; i++) {
    ontoAddFunctional(dstPtr, remap[getSlotI32(src.funcRels, i)]);
  }
  for (let i: i32 = 0; i < src.irreflCount; i++) {
    ontoAddIrreflexive(dstPtr, remap[getSlotI32(src.irreflRels, i)]);
  }
  for (let i: i32 = 0; i < src.asymCount; i++) {
    ontoAddAsymmetric(dstPtr, remap[getSlotI32(src.asymRels, i)]);
  }
  for (let i: i32 = 0; i < src.cardCount; i++) {
    let mc: i32 = remap[getSlotI32(src.cardCls, i)];
    let mr: i32 = remap[getSlotI32(src.cardRel, i)];
    let mn: i32 = getSlotI32(src.cardMin, i);
    let mx: i32 = getSlotI32(src.cardMax, i);
    if (mn > 0) ontoAddMinCard(dstPtr, mc, mr, mn);
    if (mx < 1000000000) ontoAddMaxCard(dstPtr, mc, mr, mx);
  }

  // Copy Datalog facts
  let srcDl: DatalogEngine = changetype<DatalogEngine>(src.dlPtr);
  for (let i: i32 = 0; i < srcDl.factCount; i++) {
    let f: DlFact = changetype<DlFact>(srcDl.factsPtr + ((i * 32) as usize));
    if (f.pred <= 0) continue;
    let mp: i32 = f.pred <= src.symCount ? remap[f.pred] : f.pred;
    let ma1: i32 = (f.arg1 > 0 && f.arg1 <= src.symCount) ? remap[f.arg1] : f.arg1;
    let ma2: i32 = (f.arg2 > 0 && f.arg2 <= src.symCount) ? remap[f.arg2] : f.arg2;
    let ma3: i32 = (f.arg3 > 0 && f.arg3 <= src.symCount) ? remap[f.arg3] : f.arg3;
    dlAddFact(dst.dlPtr, mp, ma1, ma2, ma3, f.prov);
  }

  // Copy Datalog rules
  for (let i: i32 = 0; i < srcDl.ruleCount; i++) {
    let r: DlRule = changetype<DlRule>(srcDl.rulesPtr + ((i * 52) as usize));
    let mh: i32 = (r.headPred > 0 && r.headPred <= src.symCount) ? remap[r.headPred] : r.headPred;
    let mb1: i32 = (r.b1Pred > 0 && r.b1Pred <= src.symCount) ? remap[r.b1Pred] : r.b1Pred;
    let mb2: i32 = (r.b2Pred > 0 && r.b2Pred <= src.symCount) ? remap[r.b2Pred] : r.b2Pred;
    if (r.kind == DL_RULE_NEG) {
      dlAddNegRule(
        dst.dlPtr, r.stratum, mh, mb1, mb2,
        r.join1Slot1, r.join1Slot2, r.join2Slot1, r.join2Slot2,
        r.h1Src, r.h2Src, r.h3Src
      );
    } else {
      dlAddJoinRule(
        dst.dlPtr, r.stratum, mh, mb1, mb2,
        r.join1Slot1, r.join1Slot2, r.h1Src, r.h2Src, r.h3Src
      );
    }
  }
}

export fn ontoCompose(ontoA: usize, ontoB: usize): usize {
  if (ontoA == 0 && ontoB == 0) return 0;
  let op: usize = allocOntologyBase(ONTO_KIND_COMPOSED);
  let o: OntologyModel = changetype<OntologyModel>(op);
  o.parentA = ontoA;
  o.parentB = ontoB;
  if (ontoA != 0) copyOntologyInto(op, ontoA);
  if (ontoB != 0) copyOntologyInto(op, ontoB);
  return op;
}

export fn ontoComposeFromResult(ontoPtr: usize, importResPtr: usize): usize {
  if (importResPtr == 0) return ontoPtr;
  let r: PolyglotImportResult = changetype<PolyglotImportResult>(importResPtr);
  if (r.ontoPtr == 0) return ontoPtr;
  return ontoCompose(ontoPtr, r.ontoPtr);
}

// Classify TBox + check SAT/Octagon consistency + check ABox disjointness conflicts.
export fn ontoClassify(oPtr: usize): bool {
  if (oPtr == 0) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let r: TypeReasoner = changetype<TypeReasoner>(o.reasonerPtr);
  taxComputeIntervals(r.taxPtr);

  // Encode subtype edges into SAT: child -> parent (~child \/ parent)
  let clause: ptr<i32> = stdAlloc(16) as ptr<i32>;
  for (let c: i32 = 1; c <= o.symCount; c++) {
    for (let p: i32 = 1; p <= o.symCount; p++) {
      if (c != p && taxIsSubtype(r.taxPtr, c, p)) {
        clause[0] = -c;
        clause[1] = p;
        reasonerAddBoolClause(o.reasonerPtr, clause, 2);
      }
    }
  }

  // Encode equivalent(A, B): A <-> B
  for (let i: i32 = 0; i < o.equivCount; i++) {
    let a: i32 = getSlotI32(o.equivA, i);
    let b: i32 = getSlotI32(o.equivB, i);
    clause[0] = -a; clause[1] = b;
    reasonerAddBoolClause(o.reasonerPtr, clause, 2);
    clause[0] = -b; clause[1] = a;
    reasonerAddBoolClause(o.reasonerPtr, clause, 2);
  }

  // Encode disjoint(A, B): ~A \/ ~B
  for (let i: i32 = 0; i < o.disjointCount; i++) {
    let a: i32 = getSlotI32(o.disjointA, i);
    let b: i32 = getSlotI32(o.disjointB, i);
    clause[0] = -a;
    clause[1] = -b;
    reasonerAddBoolClause(o.reasonerPtr, clause, 2);
  }

  // Propagate inherited cardinality bounds into Octagon so Sub <: Super checks minCard(Sub) <= maxCard(Super)
  for (let i: i32 = 0; i < o.cardCount; i++) {
    let ci: i32 = getSlotI32(o.cardCls, i);
    let ri: i32 = getSlotI32(o.cardRel, i);
    for (let j: i32 = 0; j < o.cardCount; j++) {
      if (i == j) continue;
      let cj: i32 = getSlotI32(o.cardCls, j);
      let rj: i32 = getSlotI32(o.cardRel, j);
      if (ri == rj && taxIsSubtype(r.taxPtr, ci, cj)) {
        let pMin: i32 = getSlotI32(o.cardMin, j);
        let pMax: i32 = getSlotI32(o.cardMax, j);
        if (pMin > 0) reasonerAddLower(o.reasonerPtr, i, pMin);
        if (pMax < 1000000000) reasonerAddUpper(o.reasonerPtr, i, pMax);
      }
    }
  }

  // EL++ TBox conflict check: (A <= exists R.B) & (A' <= forall R.C) with A <= A' and disjoint(B, C) => A unsatisfiable
  for (let i: i32 = 0; i < o.someCount; i++) {
    let sCls: i32 = getSlotI32(o.someSub, i);
    let sRel: i32 = getSlotI32(o.someRel, i);
    let sTgt: i32 = getSlotI32(o.someTgt, i);
    for (let j: i32 = 0; j < o.allCount; j++) {
      let aCls: i32 = getSlotI32(o.allCls, j);
      let aRel: i32 = getSlotI32(o.allRel, j);
      let aTgt: i32 = getSlotI32(o.allTgt, j);
      if (sRel == aRel && (sCls == aCls || taxIsSubtype(r.taxPtr, sCls, aCls))) {
        for (let d: i32 = 0; d < o.disjointCount; d++) {
          let da: i32 = getSlotI32(o.disjointA, d);
          let db: i32 = getSlotI32(o.disjointB, d);
          let h1: bool = (sTgt == da || taxIsSubtype(r.taxPtr, sTgt, da)) && (aTgt == db || taxIsSubtype(r.taxPtr, aTgt, db));
          let h2: bool = (sTgt == db || taxIsSubtype(r.taxPtr, sTgt, db)) && (aTgt == da || taxIsSubtype(r.taxPtr, aTgt, da));
          if (h1 || h2) return false;
        }
      }
    }
  }

  if (!reasonerCheckConsistent(o.reasonerPtr)) return false;

  // Check ABox individuals: no individual may belong to two disjoint classes (directly or via subtype)
  let dl: DatalogEngine = changetype<DatalogEngine>(o.dlPtr);
  for (let i: i32 = 0; i < dl.factCount; i++) {
    let f1: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
    if (f1.pred != o.isAPredId || f1.arg1 <= 0 || f1.arg2 <= 0) continue;
    let ind: i32 = f1.arg1;
    let c1: i32 = f1.arg2;
    for (let j: i32 = i; j < dl.factCount; j++) {
      let f2: DlFact = changetype<DlFact>(dl.factsPtr + ((j * 32) as usize));
      if (f2.pred != o.isAPredId || f2.arg1 != ind || f2.arg2 <= 0) continue;
      let c2: i32 = f2.arg2;
      for (let d: i32 = 0; d < o.disjointCount; d++) {
        let da: i32 = getSlotI32(o.disjointA, d);
        let db: i32 = getSlotI32(o.disjointB, d);
        let hit1: bool = (c1 == da || taxIsSubtype(r.taxPtr, c1, da)) && (c2 == db || taxIsSubtype(r.taxPtr, c2, db));
        let hit2: bool = (c1 == db || taxIsSubtype(r.taxPtr, c1, db)) && (c2 == da || taxIsSubtype(r.taxPtr, c2, da));
        if (hit1 || hit2) return false;
      }
    }
  }

  // Check functional, irreflexive, asymmetric property constraints in ABox
  for (let k: i32 = 0; k < o.funcCount; k++) {
    let rel: i32 = getSlotI32(o.funcRels, k);
    for (let i: i32 = 0; i < dl.factCount; i++) {
      let f1: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
      if (f1.pred != rel) continue;
      for (let j: i32 = i + 1; j < dl.factCount; j++) {
        let f2: DlFact = changetype<DlFact>(dl.factsPtr + ((j * 32) as usize));
        if (f2.pred == rel && f2.arg1 == f1.arg1 && f2.arg2 != f1.arg2) return false;
      }
    }
  }
  for (let k: i32 = 0; k < o.irreflCount; k++) {
    let rel: i32 = getSlotI32(o.irreflRels, k);
    for (let i: i32 = 0; i < dl.factCount; i++) {
      let f1: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
      if (f1.pred == rel && f1.arg1 == f1.arg2) return false;
    }
  }
  for (let k: i32 = 0; k < o.asymCount; k++) {
    let rel: i32 = getSlotI32(o.asymRels, k);
    for (let i: i32 = 0; i < dl.factCount; i++) {
      let f1: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
      if (f1.pred != rel) continue;
      if (dlFindFact(o.dlPtr, rel, f1.arg2, f1.arg1, 0) >= 0) return false;
    }
  }

  // Check ABox maxCard constraints
  for (let k: i32 = 0; k < o.cardCount; k++) {
    let clsId: i32 = getSlotI32(o.cardCls, k);
    let relId: i32 = getSlotI32(o.cardRel, k);
    let maxN: i32 = getSlotI32(o.cardMax, k);
    if (maxN >= 1000000000) continue;
    for (let i: i32 = 0; i < dl.factCount; i++) {
      let f1: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
      if (f1.pred != o.isAPredId || f1.arg1 <= 0 || f1.arg2 <= 0) continue;
      if (f1.arg2 != clsId && !taxIsSubtype(r.taxPtr, f1.arg2, clsId)) continue;
      let cnt: i32 = 0;
      for (let j: i32 = 0; j < dl.factCount; j++) {
        let fr: DlFact = changetype<DlFact>(dl.factsPtr + ((j * 32) as usize));
        if (fr.pred == relId && fr.arg1 == f1.arg1) cnt += 1;
      }
      if (cnt > maxN) return false;
    }
  }
  return true;
}

// OML-style closed-world bundle check: runs ontoClassify + verifies minCard on all individuals.
export fn ontoCheckBundle(oPtr: usize): bool {
  if (!ontoClassify(oPtr)) return false;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let r: TypeReasoner = changetype<TypeReasoner>(o.reasonerPtr);
  let dl: DatalogEngine = changetype<DatalogEngine>(o.dlPtr);
  for (let k: i32 = 0; k < o.cardCount; k++) {
    let clsId: i32 = getSlotI32(o.cardCls, k);
    let relId: i32 = getSlotI32(o.cardRel, k);
    let minN: i32 = getSlotI32(o.cardMin, k);
    if (minN <= 0) continue;
    for (let i: i32 = 0; i < dl.factCount; i++) {
      let f1: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
      if (f1.pred != o.isAPredId || f1.arg1 <= 0 || f1.arg2 <= 0) continue;
      if (f1.arg2 != clsId && !taxIsSubtype(r.taxPtr, f1.arg2, clsId)) continue;
      let cnt: i32 = 0;
      for (let j: i32 = 0; j < dl.factCount; j++) {
        let fr: DlFact = changetype<DlFact>(dl.factsPtr + ((j * 32) as usize));
        if (fr.pred == relId && fr.arg1 == f1.arg1) cnt += 1;
      }
      if (cnt < minN) return false;
    }
  }
  return true;
}

export fn ontoIsSubtype(oPtr: usize, childId: i32, parentId: i32): bool {
  if (oPtr == 0) return false;
  if (childId == parentId && childId > 0) return true;
  return reasonerCheckSubtype(changetype<OntologyModel>(oPtr).reasonerPtr, childId, parentId);
}

export fn ontoEvalRules(oPtr: usize): i32 {
  if (oPtr == 0) return 0;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  // Propagate unary class membership up taxonomy before fixed-point evaluation
  let dl: DatalogEngine = changetype<DatalogEngine>(o.dlPtr);
  let r: TypeReasoner = changetype<TypeReasoner>(o.reasonerPtr);
  taxComputeIntervals(r.taxPtr);
  let initCount: i32 = dl.factCount;
  for (let i: i32 = 0; i < initCount; i++) {
    let f: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
    if (f.pred == o.isAPredId && f.arg1 > 0 && f.arg2 > 0) {
      for (let p: i32 = 1; p <= o.symCount; p++) {
        if (p != f.arg2 && taxIsSubtype(r.taxPtr, f.arg2, p)) {
          dlAddFact(o.dlPtr, p, f.arg1, 0, 0, f.prov);
        }
      }
    }
  }
  return dlEvalFixedPoint(o.dlPtr);
}

export fn ontoHasFact(oPtr: usize, predId: i32, a1: i32, a2: i32, a3: i32): bool {
  if (oPtr == 0 || predId <= 0) return false;
  return dlFindFact(changetype<OntologyModel>(oPtr).dlPtr, predId, a1, a2, a3) >= 0;
}

export fn ontoFactProvenance(oPtr: usize, predId: i32, a1: i32, a2: i32, a3: i32): i32 {
  if (oPtr == 0 || predId <= 0) return 0;
  let dlPtr: usize = changetype<OntologyModel>(oPtr).dlPtr;
  let idx: i32 = dlFindFact(dlPtr, predId, a1, a2, a3);
  if (idx < 0) return 0;
  return dlFactProv(dlPtr, idx);
}

export fn ontoFactCount(oPtr: usize): i32 {
  if (oPtr == 0) return 0;
  return dlFactCount(changetype<OntologyModel>(oPtr).dlPtr);
}

// Ontology <-> DAEModel bridge: verify whether two connector/port types are compatible.
export fn ontoCheckConnect(oPtr: usize, portTypeA: i32, portTypeB: i32): bool {
  if (oPtr == 0 || portTypeA <= 0 || portTypeB <= 0) return false;
  if (portTypeA == portTypeB) return true;
  if (ontoIsSubtype(oPtr, portTypeA, portTypeB) || ontoIsSubtype(oPtr, portTypeB, portTypeA)) {
    return true;
  }
  return false;
}

@unsafe
function emitStrBuf(outBuf: usize, maxCap: i32, pos: i32, s: ptr<u8>): i32 {
  let i: i32 = 0;
  while (s[i] != 0) {
    if (pos < maxCap) store<u8>(outBuf + (pos as usize), s[i]);
    pos += 1;
    i += 1;
  }
  return pos;
}

@unsafe
function emitI32Buf(outBuf: usize, maxCap: i32, pos: i32, v: i32): i32 {
  if (v == 0) {
    if (pos < maxCap) store<u8>(outBuf + (pos as usize), 48);
    return pos + 1;
  }
  let buf: ptr<u8> = stdAlloc(16) as ptr<u8>;
  let n: i32 = v;
  let k: i32 = 0;
  if (n < 0) {
    if (pos < maxCap) store<u8>(outBuf + (pos as usize), 45);
    pos += 1;
    n = -n;
  }
  while (n > 0) {
    buf[k] = (48 + (n % 10)) as u8;
    n = n / 10;
    k += 1;
  }
  while (k > 0) {
    k -= 1;
    if (pos < maxCap) store<u8>(outBuf + (pos as usize), buf[k]);
    pos += 1;
  }
  return pos;
}

// Emit flat zero-allocation ModelScript O(1) subtype interval checker (mirrors daeEmitFlatResidualMs).
export fn ontoEmitFlatCheckerMs(oPtr: usize, outBuf: usize, maxCap: i32): i32 {
  if (oPtr == 0 || outBuf == 0 || maxCap <= 0) return 0;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let r: TypeReasoner = changetype<TypeReasoner>(o.reasonerPtr);
  taxComputeIntervals(r.taxPtr);

  let pos: i32 = 0;
  pos = emitStrBuf(outBuf, maxCap, pos, "export fn ontoCheckSubtypeFlat(childId: i32, parentId: i32): bool {\n" as ptr<u8>);
  pos = emitStrBuf(outBuf, maxCap, pos, "  if (childId == parentId && childId > 0) return true;\n" as ptr<u8>);
  for (let c: i32 = 1; c <= o.symCount; c++) {
    for (let p: i32 = 1; p <= o.symCount; p++) {
      if (c != p && taxIsSubtype(r.taxPtr, c, p)) {
        pos = emitStrBuf(outBuf, maxCap, pos, "  if (childId == " as ptr<u8>);
        pos = emitI32Buf(outBuf, maxCap, pos, c);
        pos = emitStrBuf(outBuf, maxCap, pos, " && parentId == " as ptr<u8>);
        pos = emitI32Buf(outBuf, maxCap, pos, p);
        pos = emitStrBuf(outBuf, maxCap, pos, ") return true;\n" as ptr<u8>);
      }
    }
  }
  pos = emitStrBuf(outBuf, maxCap, pos, "  return false;\n}\n" as ptr<u8>);
  return pos;
}

function ttlIsWs(c: u8): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

@unsafe
function ttlSkipWsAndComments(ptr: usize, len: i32, pos: i32): i32 {
  let p: i32 = pos;
  while (p < len) {
    let c: u8 = load<u8>(ptr + (p as usize));
    if (ttlIsWs(c)) {
      p += 1;
    } else if (c == 35) {
      // '#' comment until newline
      while (p < len && load<u8>(ptr + (p as usize)) != 10) p += 1;
    } else {
      break;
    }
  }
  return p;
}

@unsafe
function ttlReadTerm(ptr: usize, len: i32, posPtr: ptr<i32>, outLenPtr: ptr<i32>): usize {
  let p: i32 = ttlSkipWsAndComments(ptr, len, posPtr[0]);
  if (p >= len) {
    posPtr[0] = p;
    outLenPtr[0] = 0;
    return 0;
  }
  let c: u8 = load<u8>(ptr + (p as usize));
  if (c == 60) {
    // '<uri>'
    p += 1;
    let start: i32 = p;
    while (p < len && load<u8>(ptr + (p as usize)) != 62) p += 1;
    let end: i32 = p;
    if (p < len && load<u8>(ptr + (p as usize)) == 62) p += 1;
    posPtr[0] = p;
    outLenPtr[0] = end - start;
    return ptr + (start as usize);
  }
  if (c == 34) {
    // '"lit"'
    p += 1;
    let start: i32 = p;
    while (p < len && load<u8>(ptr + (p as usize)) != 34) p += 1;
    let end: i32 = p;
    if (p < len && load<u8>(ptr + (p as usize)) == 34) p += 1;
    posPtr[0] = p;
    outLenPtr[0] = end - start;
    return ptr + (start as usize);
  }
  let start: i32 = p;
  while (p < len) {
    let ch: u8 = load<u8>(ptr + (p as usize));
    if (ttlIsWs(ch) || ch == 46 || ch == 59 || ch == 44) break;
    p += 1;
  }
  posPtr[0] = p;
  outLenPtr[0] = p - start;
  return ptr + (start as usize);
}

@unsafe
function ttlLocalName(termPtr: usize, termLen: i32, outLenPtr: ptr<i32>): usize {
  // Strip prefix before last '#' or '/' or ':'
  let cut: i32 = 0;
  for (let i: i32 = 0; i < termLen; i++) {
    let ch: u8 = load<u8>(termPtr + (i as usize));
    if (ch == 35 || ch == 47 || ch == 58) cut = i + 1;
  }
  if (cut < termLen) {
    outLenPtr[0] = termLen - cut;
    return termPtr + (cut as usize);
  }
  outLenPtr[0] = termLen;
  return termPtr;
}

// Parse W3C Turtle (`.ttl`) triples directly into OntologyModel in linear memory.
@unsafe
export fn ontoLoadTurtle(oPtr: usize, ttlPtr: usize, ttlLen: i32): i32 {
  if (oPtr == 0 || ttlPtr == 0 || ttlLen <= 0) return 0;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let posPtr: ptr<i32> = stdAlloc(8) as ptr<i32>;
  let lenPtr: ptr<i32> = stdAlloc(8) as ptr<i32>;
  let locLenPtr: ptr<i32> = stdAlloc(8) as ptr<i32>;
  posPtr[0] = 0;
  let triplesLoaded: i32 = 0;

  while (posPtr[0] < ttlLen) {
    posPtr[0] = ttlSkipWsAndComments(ttlPtr, ttlLen, posPtr[0]);
    if (posPtr[0] >= ttlLen) break;
    let firstCh: u8 = load<u8>(ttlPtr + (posPtr[0] as usize));
    if (firstCh == 64) {
      // @prefix / @base directive until '.'
      while (posPtr[0] < ttlLen && load<u8>(ttlPtr + (posPtr[0] as usize)) != 46) posPtr[0] += 1;
      if (posPtr[0] < ttlLen) posPtr[0] += 1;
      continue;
    }

    let sPtr: usize = ttlReadTerm(ttlPtr, ttlLen, posPtr, lenPtr);
    let sLen: i32 = lenPtr[0];
    if (sLen <= 0) { posPtr[0] += 1; continue; }
    let pPtr: usize = ttlReadTerm(ttlPtr, ttlLen, posPtr, lenPtr);
    let pLen: i32 = lenPtr[0];
    let oTermPtr: usize = ttlReadTerm(ttlPtr, ttlLen, posPtr, lenPtr);
    let oLen: i32 = lenPtr[0];

    posPtr[0] = ttlSkipWsAndComments(ttlPtr, ttlLen, posPtr[0]);
    if (posPtr[0] < ttlLen && load<u8>(ttlPtr + (posPtr[0] as usize)) == 46) posPtr[0] += 1;
    if (pLen <= 0 || oLen <= 0) continue;

    let sLoc: usize = ttlLocalName(sPtr, sLen, locLenPtr);
    let sLocLen: i32 = locLenPtr[0];
    let pLoc: usize = ttlLocalName(pPtr, pLen, locLenPtr);
    let pLocLen: i32 = locLenPtr[0];
    let oLoc: usize = ttlLocalName(oTermPtr, oLen, locLenPtr);
    let oLocLen: i32 = locLenPtr[0];

    let sId: i32 = ontoIntern(oPtr, sLoc, sLocLen);
    let oId: i32 = ontoIntern(oPtr, oLoc, oLocLen);

    if (symLitEq(pLoc, pLocLen, "subClassOf" as usize)) {
      ontoAddSubClass(oPtr, sId, oId);
    } else if (symLitEq(pLoc, pLocLen, "disjointWith" as usize)) {
      ontoAddDisjoint(oPtr, sId, oId);
    } else if (symLitEq(pLoc, pLocLen, "equivalentClass" as usize)) {
      ontoAddEquivalent(oPtr, sId, oId);
    } else if (symLitEq(pLoc, pLocLen, "inverseOf" as usize)) {
      ontoAddInverse(oPtr, sId, oId);
    } else if (symLitEq(pLoc, pLocLen, "domain" as usize)) {
      ontoAddDomain(oPtr, sId, oId);
    } else if (symLitEq(pLoc, pLocLen, "range" as usize)) {
      ontoAddRange(oPtr, sId, oId);
    } else if (symLitEq(pPtr, pLen, "a" as usize) || symLitEq(pLoc, pLocLen, "type" as usize)) {
      if (symLitEq(oLoc, oLocLen, "TransitiveProperty" as usize)) ontoAddTransitive(oPtr, sId);
      else if (symLitEq(oLoc, oLocLen, "SymmetricProperty" as usize)) ontoAddSymmetric(oPtr, sId);
      else if (symLitEq(oLoc, oLocLen, "FunctionalProperty" as usize)) ontoAddFunctional(oPtr, sId);
      else if (symLitEq(oLoc, oLocLen, "IrreflexiveProperty" as usize)) ontoAddIrreflexive(oPtr, sId);
      else if (symLitEq(oLoc, oLocLen, "AsymmetricProperty" as usize)) ontoAddAsymmetric(oPtr, sId);
      else if (!symLitEq(oLoc, oLocLen, "Class" as usize)) ontoAddFact(oPtr, o.isAPredId, sId, oId, 0, 1);
    } else {
      let pId: i32 = ontoIntern(oPtr, pLoc, pLocLen);
      ontoAddFact(oPtr, pId, sId, oId, 0, 1);
    }
    triplesLoaded += 1;
  }
  return triplesLoaded;
}

@unsafe
function emitSymBuf(o: OntologyModel, outBuf: usize, maxCap: i32, pos: i32, symId: i32): i32 {
  if (symId <= 0 || symId > o.symCount) return pos;
  let sp: usize = getSlotPtr(o.symPtrs, symId);
  let sl: i32 = getSlotI32(o.symLens, symId);
  let p: i32 = pos;
  for (let i: i32 = 0; i < sl; i++) {
    if (p < maxCap) store<u8>(outBuf + (p as usize), load<u8>(sp + (i as usize)));
    p += 1;
  }
  return p;
}

// Serialize OntologyModel to W3C Turtle (`.ttl`) in linear memory.
export fn ontoEmitTurtle(oPtr: usize, outBuf: usize, maxCap: i32): i32 {
  if (oPtr == 0 || outBuf == 0 || maxCap <= 0) return 0;
  let o: OntologyModel = changetype<OntologyModel>(oPtr);
  let r: TypeReasoner = changetype<TypeReasoner>(o.reasonerPtr);
  taxComputeIntervals(r.taxPtr);

  let pos: i32 = 0;
  pos = emitStrBuf(outBuf, maxCap, pos, "@prefix ms: <urn:modelscript:onto#> .\n" as ptr<u8>);
  pos = emitStrBuf(outBuf, maxCap, pos, "@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .\n" as ptr<u8>);
  pos = emitStrBuf(outBuf, maxCap, pos, "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n" as ptr<u8>);
  pos = emitStrBuf(outBuf, maxCap, pos, "@prefix owl: <http://www.w3.org/2002/07/owl#> .\n\n" as ptr<u8>);

  for (let c: i32 = 1; c <= o.symCount; c++) {
    for (let p: i32 = 1; p <= o.symCount; p++) {
      if (c != p && taxIsSubtype(r.taxPtr, c, p)) {
        pos = emitStrBuf(outBuf, maxCap, pos, "ms:" as ptr<u8>);
        pos = emitSymBuf(o, outBuf, maxCap, pos, c);
        pos = emitStrBuf(outBuf, maxCap, pos, " rdfs:subClassOf ms:" as ptr<u8>);
        pos = emitSymBuf(o, outBuf, maxCap, pos, p);
        pos = emitStrBuf(outBuf, maxCap, pos, " .\n" as ptr<u8>);
      }
    }
  }
  for (let i: i32 = 0; i < o.disjointCount; i++) {
    pos = emitStrBuf(outBuf, maxCap, pos, "ms:" as ptr<u8>);
    pos = emitSymBuf(o, outBuf, maxCap, pos, getSlotI32(o.disjointA, i));
    pos = emitStrBuf(outBuf, maxCap, pos, " owl:disjointWith ms:" as ptr<u8>);
    pos = emitSymBuf(o, outBuf, maxCap, pos, getSlotI32(o.disjointB, i));
    pos = emitStrBuf(outBuf, maxCap, pos, " .\n" as ptr<u8>);
  }
  let dl: DatalogEngine = changetype<DatalogEngine>(o.dlPtr);
  for (let i: i32 = 0; i < dl.factCount; i++) {
    let f: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
    if (f.pred <= 0 || f.arg1 <= 0 || f.arg2 <= 0) continue;
    pos = emitStrBuf(outBuf, maxCap, pos, "ms:" as ptr<u8>);
    pos = emitSymBuf(o, outBuf, maxCap, pos, f.arg1);
    if (f.pred == o.isAPredId) {
      pos = emitStrBuf(outBuf, maxCap, pos, " rdf:type ms:" as ptr<u8>);
    } else {
      pos = emitStrBuf(outBuf, maxCap, pos, " ms:" as ptr<u8>);
      pos = emitSymBuf(o, outBuf, maxCap, pos, f.pred);
      pos = emitStrBuf(outBuf, maxCap, pos, " ms:" as ptr<u8>);
    }
    pos = emitSymBuf(o, outBuf, maxCap, pos, f.arg2);
    pos = emitStrBuf(outBuf, maxCap, pos, " .\n" as ptr<u8>);
  }
  return pos;
}

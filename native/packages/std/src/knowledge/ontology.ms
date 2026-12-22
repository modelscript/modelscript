// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Static + Dynamic + Composed Ontology & Reasoner Layer:
// - Zero-copy view over .rodata SymBlockHeader / SymNode tables (ONTO_KIND_STATIC)
// - Programmatic runtime OntologyModel builder (ONTO_KIND_DYNAMIC)
// - Mix-and-match composition (ONTO_KIND_COMPOSED)
// - TBox classification & consistency via TypeReasoner (SAT + Octagon + Interval Taxonomy)
// - ABox & Horn/Datalog rule evaluation with PosBool provenance & retraction via DatalogEngine
// - Ontology <-> DAEModel connector compatibility check & AOT flat checker codegen

import { knAlloc, knLoadU8, knStoreU8, knLoadI32, knStoreI32, knLoadI64, knStoreI64, knLoadF64, knStoreF64, knCopy } from "./support";
import { PolyglotImportResult } from "../interop/polyglot-types";
import { NK_CALL, NK_IDENT, NK_INT, NK_STR } from "./support";
import { reloc, SymBlockHeader, SymNode, symLitEq, symStrEq } from "./support";
import {
  DL_RULE_JOIN,
  DL_RULE_NEG,
  dlAddFact,
  dlAddJoinRule,
  dlAddNegRule,
  dlEvalFixedPoint,
  dlFactCount,
  dlFactField,
  dlFactProv,
  dlFindFact,
  dlNew,
  dlRetractToken,
  dlRuleField,
  DlFact,
  DlRule,
  DatalogEngine,
} from "./verify-lite";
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

export class OntologyModel {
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

  static create(): OntologyModel {
    unsafe {
    return ontoDynamicNew() as OntologyModel;
      }
  }

  static fromEntity(entNamePtr: usize, entNameLen: i32): OntologyModel {
    unsafe {
    return ontoFromEntity(entNamePtr, entNameLen) as OntologyModel;
      }
  }

  static compose(a: OntologyModel, b: OntologyModel): OntologyModel {
    unsafe {
    return ontoCompose(a as usize, b as usize) as OntologyModel;
      }
  }

  kindEnum(): OntologyKind {
    unsafe {
    if (this.kind == 1) return 1 as OntologyKind;
    if (this.kind == 3) return 3 as OntologyKind;
    return 2 as OntologyKind;
      }
  }

  intern(namePtr: usize, nameLen: i32): i32 {
    unsafe {
    return ontoIntern(this as usize, namePtr, nameLen);
      }
  }

  findSymbol(namePtr: usize, nameLen: i32): i32 {
    unsafe {
    return ontoFindSymbol(this as usize, namePtr, nameLen);
      }
  }

  addClass(namePtr: usize, nameLen: i32): i32 {
    unsafe {
    return ontoAddClass(this as usize, namePtr, nameLen);
      }
  }

  addSubclass(childId: i32, parentId: i32): bool {
    unsafe {
    return ontoAddSubClass(this as usize, childId, parentId);
      }
  }

  addSubClass(childId: i32, parentId: i32): bool {
    unsafe {
    return ontoAddSubClass(this as usize, childId, parentId);
      }
  }

  isSubclass(childId: i32, parentId: i32): bool {
    unsafe {
    return ontoIsSubtype(this as usize, childId, parentId);
      }
  }

  isSubtype(childId: i32, parentId: i32): bool {
    unsafe {
    return ontoIsSubtype(this as usize, childId, parentId);
      }
  }

  addDisjoint(clsA: i32, clsB: i32): bool {
    unsafe {
    return ontoAddDisjoint(this as usize, clsA, clsB);
      }
  }

  areDisjoint(clsA: i32, clsB: i32): bool {
    unsafe {
    return ontoAreDisjoint(this as usize, clsA, clsB);
      }
  }

  addEquivalent(clsA: i32, clsB: i32): bool {
    unsafe {
    return ontoAddEquivalent(this as usize, clsA, clsB);
      }
  }

  addTransitive(relId: i32): bool {
    unsafe {
    return ontoAddTransitive(this as usize, relId);
      }
  }

  addSymmetric(relId: i32): bool {
    unsafe {
    return ontoAddSymmetric(this as usize, relId);
      }
  }

  addInverse(rel1: i32, rel2: i32): bool {
    unsafe {
    return ontoAddInverse(this as usize, rel1, rel2);
      }
  }

  addDomain(relId: i32, clsId: i32): bool {
    unsafe {
    return ontoAddDomain(this as usize, relId, clsId);
      }
  }

  addRange(relId: i32, clsId: i32): bool {
    unsafe {
    return ontoAddRange(this as usize, relId, clsId);
      }
  }

  addSomeValuesFrom(subCls: i32, relId: i32, targetCls: i32): bool {
    unsafe {
    return ontoAddSomeValuesFrom(this as usize, subCls, relId, targetCls);
      }
  }

  addAllValuesFrom(clsId: i32, relId: i32, targetCls: i32): bool {
    unsafe {
    return ontoAddAllValuesFrom(this as usize, clsId, relId, targetCls);
      }
  }

  addPropertyChain(r1: i32, r2: i32, r3: i32): bool {
    unsafe {
    return ontoAddPropertyChain(this as usize, r1, r2, r3);
      }
  }

  addFunctional(relId: i32): bool {
    unsafe {
    return ontoAddFunctional(this as usize, relId);
      }
  }

  addIrreflexive(relId: i32): bool {
    unsafe {
    return ontoAddIrreflexive(this as usize, relId);
      }
  }

  addAsymmetric(relId: i32): bool {
    unsafe {
    return ontoAddAsymmetric(this as usize, relId);
      }
  }

  addReifiedRelation(relId: i32, srcCls: i32, tgtCls: i32): bool {
    unsafe {
    return ontoAddReifiedRelation(this as usize, relId, srcCls, tgtCls);
      }
  }

  addMinCard(clsId: i32, relId: i32, minN: i32): bool {
    unsafe {
    return ontoAddMinCard(this as usize, clsId, relId, minN);
      }
  }

  addMaxCard(clsId: i32, relId: i32, maxN: i32): bool {
    unsafe {
    return ontoAddMaxCard(this as usize, clsId, relId, maxN);
      }
  }

  addExactCard(clsId: i32, relId: i32, exactN: i32): bool {
    unsafe {
    return ontoAddExactCard(this as usize, clsId, relId, exactN);
      }
  }

  addTemporalInterval(intervalSymId: i32, tStartMs: i32, tEndMs: i32): i32 {
    unsafe {
    return ontoAddTemporalInterval(this as usize, intervalSymId, tStartMs, tEndMs);
      }
  }

  addHappensBefore(intervalA: i32, intervalB: i32): bool {
    unsafe {
    return ontoAddHappensBefore(this as usize, intervalA, intervalB);
      }
  }

  addHappensDuring(inner: i32, outer: i32): bool {
    unsafe {
    return ontoAddHappensDuring(this as usize, inner, outer);
      }
  }

  addMaxDuration(intervalId: i32, maxDurMs: i32): bool {
    unsafe {
    return ontoAddMaxDuration(this as usize, intervalId, maxDurMs);
      }
  }

  addSubsets(subFeat: i32, superFeat: i32): bool {
    unsafe {
    return ontoAddSubsets(this as usize, subFeat, superFeat);
      }
  }

  addRedefines(redefFeat: i32, origFeat: i32, newType: i32, origType: i32): bool {
    unsafe {
    return ontoAddRedefines(this as usize, redefFeat, origFeat, newType, origType);
      }
  }

  addNumericUpper(varId: i32, c: i32): void {
    unsafe {
    ontoAddNumericUpper(this as usize, varId, c);
      }
  }

  addNumericLower(varId: i32, c: i32): void {
    unsafe {
    ontoAddNumericLower(this as usize, varId, c);
      }
  }

  addNumericDiff(v: i32, u: i32, c: i32): void {
    unsafe {
    ontoAddNumericDiff(this as usize, v, u, c);
      }
  }

  addBoolClause(litsPtr: i32*, len: i32): bool {
    unsafe {
    return ontoAddBoolClause(this as usize, litsPtr, len);
      }
  }

  addFact(predId: i32, a1: i32, a2: i32, a3: i32, prov: i32): i32 {
    unsafe {
    return ontoAddFact(this as usize, predId, a1, a2, a3, prov);
      }
  }

  retractToken(tokenId: i32): i32 {
    unsafe {
    return ontoRetractToken(this as usize, tokenId);
      }
  }

  classify(): bool {
    unsafe {
    return ontoClassify(this as usize);
      }
  }

  checkBundle(): bool {
    unsafe {
    return ontoCheckBundle(this as usize);
      }
  }

  evalRules(): i32 {
    unsafe {
    return ontoEvalRules(this as usize);
      }
  }

  hasFact(predId: i32, a1: i32, a2: i32, a3: i32): bool {
    unsafe {
    return ontoHasFact(this as usize, predId, a1, a2, a3);
      }
  }

  factProvenance(predId: i32, a1: i32, a2: i32, a3: i32): i32 {
    unsafe {
    return ontoFactProvenance(this as usize, predId, a1, a2, a3);
      }
  }

  factCount(): i32 {
    unsafe {
    return ontoFactCount(this as usize);
      }
  }

  checkConnect(portTypeA: i32, portTypeB: i32): bool {
    unsafe {
    return ontoCheckConnect(this as usize, portTypeA, portTypeB);
      }
  }

  emitFlatCheckerMs(outBuf: usize, maxCap: i32): i32 {
    unsafe {
    return ontoEmitFlatCheckerMs(this as usize, outBuf, maxCap);
      }
  }

  loadTurtle(ttlPtr: usize, ttlLen: i32): i32 {
    unsafe {
    return ontoLoadTurtle(this as usize, ttlPtr, ttlLen);
      }
  }

  emitTurtle(outBuf: usize, maxCap: i32): i32 {
    unsafe {
    return ontoEmitTurtle(this as usize, outBuf, maxCap);
      }
  }
}

function getSlotPtr(arr: usize, idx: i32): usize {
  unsafe {
  return knLoadI64(arr + ((idx * 8) as usize)) as usize;
  }
}

function setSlotPtr(arr: usize, idx: i32, val: usize): void {
  unsafe {
  knStoreI64(arr + ((idx * 8) as usize), val as i64);
  }
}

function getSlotI32(arr: usize, idx: i32): i32 {
  unsafe {
  return knLoadI32(arr + ((idx * 4) as usize));
  }
}

function setSlotI32(arr: usize, idx: i32, val: i32): void {
  unsafe {
  knStoreI32(arr + ((idx * 4) as usize), val);
  }
}

function allocOntologyBase(kind: i32): usize {
  unsafe {
  let o = new OntologyModel();
  let op: usize = o as usize;
  o.kind = kind;
  o.reasonerPtr = reasonerNew(MAX_ONTO_SYMS, 128, MAX_ONTO_SYMS);
  o.dlPtr = dlNew(2048, 256);
  o.symCap = MAX_ONTO_SYMS;
  o.symCount = 0;
  o.symPtrs = knAlloc(MAX_ONTO_SYMS * 8);
  o.symLens = knAlloc(MAX_ONTO_SYMS * 4);
  o.disjointCount = 0;
  o.disjointA = knAlloc(MAX_ONTO_PAIRS * 4);
  o.disjointB = knAlloc(MAX_ONTO_PAIRS * 4);
  o.equivCount = 0;
  o.equivA = knAlloc(MAX_ONTO_PAIRS * 4);
  o.equivB = knAlloc(MAX_ONTO_PAIRS * 4);
  o.transCount = 0;
  o.transRels = knAlloc(MAX_ONTO_PAIRS * 4);
  o.symmCount = 0;
  o.symmRels = knAlloc(MAX_ONTO_PAIRS * 4);
  o.invCount = 0;
  o.invA = knAlloc(MAX_ONTO_PAIRS * 4);
  o.invB = knAlloc(MAX_ONTO_PAIRS * 4);
  o.domCount = 0;
  o.domRels = knAlloc(MAX_ONTO_PAIRS * 4);
  o.domCls = knAlloc(MAX_ONTO_PAIRS * 4);
  o.rngCount = 0;
  o.rngRels = knAlloc(MAX_ONTO_PAIRS * 4);
  o.rngCls = knAlloc(MAX_ONTO_PAIRS * 4);
  o.someCount = 0;
  o.someSub = knAlloc(MAX_ONTO_PAIRS * 4);
  o.someRel = knAlloc(MAX_ONTO_PAIRS * 4);
  o.someTgt = knAlloc(MAX_ONTO_PAIRS * 4);
  o.allCount = 0;
  o.allCls = knAlloc(MAX_ONTO_PAIRS * 4);
  o.allRel = knAlloc(MAX_ONTO_PAIRS * 4);
  o.allTgt = knAlloc(MAX_ONTO_PAIRS * 4);
  o.funcCount = 0;
  o.funcRels = knAlloc(MAX_ONTO_PAIRS * 4);
  o.irreflCount = 0;
  o.irreflRels = knAlloc(MAX_ONTO_PAIRS * 4);
  o.asymCount = 0;
  o.asymRels = knAlloc(MAX_ONTO_PAIRS * 4);
  o.cardCount = 0;
  o.cardCls = knAlloc(MAX_ONTO_PAIRS * 4);
  o.cardRel = knAlloc(MAX_ONTO_PAIRS * 4);
  o.cardMin = knAlloc(MAX_ONTO_PAIRS * 4);
  o.cardMax = knAlloc(MAX_ONTO_PAIRS * 4);
  o.tempCount = 0;
  o.tempSyms = knAlloc(64 * 4);
  o.entNamePtr = 0;
  o.entNameLen = 0;
  o.parentA = 0;
  o.parentB = 0;
  o.isAPredId = ontoIntern(op, "isA" as usize, 3);
  return op;
  }
}

export function ontoDynamicNew(): usize {
  return allocOntologyBase(ONTO_KIND_DYNAMIC);
}

// 1-based symbol IDs (1..symCount) so Datalog predicates are always > 0.
export function ontoFindSymbol(oPtr: usize, namePtr: usize, nameLen: i32): i32 {
  unsafe {
  if (oPtr == 0 || namePtr == 0 || nameLen <= 0) return -1;
  let o: OntologyModel = (oPtr as OntologyModel);
  for (let i: i32 = 1; i <= o.symCount; i++) {
    let sp: usize = getSlotPtr(o.symPtrs, i);
    let sl: i32 = getSlotI32(o.symLens, i);
    if (symStrEq(sp, sl, namePtr, nameLen)) return i;
  }
  return -1;
  }
}

export function ontoIntern(oPtr: usize, namePtr: usize, nameLen: i32): i32 {
  unsafe {
  if (oPtr == 0 || namePtr == 0 || nameLen <= 0) return -1;
  let existing: i32 = ontoFindSymbol(oPtr, namePtr, nameLen);
  if (existing > 0) return existing;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.symCount + 1 >= o.symCap) return -1;
  let id: i32 = o.symCount + 1;
  o.symCount = id;
  let copy: usize = knAlloc(nameLen + 1);
  for (let i: i32 = 0; i < nameLen; i++) {
    knStoreU8(copy + (i as usize), knLoadU8(namePtr + (i as usize)));
  }
  knStoreU8(copy + (nameLen as usize), 0);
  setSlotPtr(o.symPtrs, id, copy);
  setSlotI32(o.symLens, id, nameLen);
  return id;
  }
}

export function ontoAddClass(oPtr: usize, namePtr: usize, nameLen: i32): i32 {
  return ontoIntern(oPtr, namePtr, nameLen);
}

export function ontoAddSubClass(oPtr: usize, childId: i32, parentId: i32): bool {
  unsafe {
  if (oPtr == 0 || childId <= 0 || parentId <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  return reasonerAddSubtype(o.reasonerPtr, parentId, childId);
  }
}

export function ontoAddDisjoint(oPtr: usize, clsA: i32, clsB: i32): bool {
  unsafe {
  if (oPtr == 0 || clsA <= 0 || clsB <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.disjointCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.disjointCount;
  o.disjointCount = idx + 1;
  setSlotI32(o.disjointA, idx, clsA);
  setSlotI32(o.disjointB, idx, clsB);
  return true;
  }
}

export function ontoAreDisjoint(oPtr: usize, clsA: i32, clsB: i32): bool {
  unsafe {
  if (oPtr == 0 || clsA <= 0 || clsB <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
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
}

export function ontoAddEquivalent(oPtr: usize, clsA: i32, clsB: i32): bool {
  unsafe {
  if (oPtr == 0 || clsA <= 0 || clsB <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.equivCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.equivCount;
  o.equivCount = idx + 1;
  setSlotI32(o.equivA, idx, clsA);
  setSlotI32(o.equivB, idx, clsB);
  return true;
  }
}

export function ontoAddTransitive(oPtr: usize, relId: i32): bool {
  unsafe {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.transCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.transCount;
  o.transCount = idx + 1;
  setSlotI32(o.transRels, idx, relId);
  // r(x, z) :- r(x, y), r(y, z)
  dlAddJoinRule(o.dlPtr, 0, relId, relId, relId, 2, 1, 1, 5, 0);
  return true;
  }
}

export function ontoAddSymmetric(oPtr: usize, relId: i32): bool {
  unsafe {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.symmCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.symmCount;
  o.symmCount = idx + 1;
  setSlotI32(o.symmRels, idx, relId);
  // r(y, x) :- r(x, y)
  dlAddJoinRule(o.dlPtr, 0, relId, relId, -1, 0, 0, 2, 1, 0);
  return true;
  }
}

export function ontoAddInverse(oPtr: usize, rel1: i32, rel2: i32): bool {
  unsafe {
  if (oPtr == 0 || rel1 <= 0 || rel2 <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.invCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.invCount;
  o.invCount = idx + 1;
  setSlotI32(o.invA, idx, rel1);
  setSlotI32(o.invB, idx, rel2);
  dlAddJoinRule(o.dlPtr, 0, rel2, rel1, -1, 0, 0, 2, 1, 0);
  dlAddJoinRule(o.dlPtr, 0, rel1, rel2, -1, 0, 0, 2, 1, 0);
  return true;
  }
}

export function ontoAddDomain(oPtr: usize, relId: i32, clsId: i32): bool {
  unsafe {
  if (oPtr == 0 || relId <= 0 || clsId <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.domCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.domCount;
  o.domCount = idx + 1;
  setSlotI32(o.domRels, idx, relId);
  setSlotI32(o.domCls, idx, clsId);
  // cls(x) :- rel(x, y)
  dlAddJoinRule(o.dlPtr, 0, clsId, relId, -1, 0, 0, 1, 0, 0);
  return true;
  }
}

export function ontoAddRange(oPtr: usize, relId: i32, clsId: i32): bool {
  unsafe {
  if (oPtr == 0 || relId <= 0 || clsId <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.rngCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.rngCount;
  o.rngCount = idx + 1;
  setSlotI32(o.rngRels, idx, relId);
  setSlotI32(o.rngCls, idx, clsId);
  // cls(y) :- rel(x, y)
  dlAddJoinRule(o.dlPtr, 0, clsId, relId, -1, 0, 0, 2, 0, 0);
  return true;
  }
}

// EL++: subCls <= exists rel.targetCls (TBox completion + satisfiability)
export function ontoAddSomeValuesFrom(oPtr: usize, subCls: i32, relId: i32, targetCls: i32): bool {
  unsafe {
  if (oPtr == 0 || subCls <= 0 || relId <= 0 || targetCls <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.someCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.someCount;
  o.someCount = idx + 1;
  setSlotI32(o.someSub, idx, subCls);
  setSlotI32(o.someRel, idx, relId);
  setSlotI32(o.someTgt, idx, targetCls);
  return true;
  }
}

// EL++ / OWL 2 RL: cls <= forall rel.targetCls  ==>  targetCls(y) :- cls(x), rel(x, y)
export function ontoAddAllValuesFrom(oPtr: usize, clsId: i32, relId: i32, targetCls: i32): bool {
  unsafe {
  if (oPtr == 0 || clsId <= 0 || relId <= 0 || targetCls <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.allCount >= MAX_ONTO_PAIRS) return false;
  let idx: i32 = o.allCount;
  o.allCount = idx + 1;
  setSlotI32(o.allCls, idx, clsId);
  setSlotI32(o.allRel, idx, relId);
  setSlotI32(o.allTgt, idx, targetCls);
  dlAddJoinRule(o.dlPtr, 0, targetCls, clsId, relId, 1, 1, 5, 0, 0);
  return true;
  }
}

// Property chain: r1 o r2 <= r3  ==>  r3(x, z) :- r1(x, y), r2(y, z)
export function ontoAddPropertyChain(oPtr: usize, r1: i32, r2: i32, r3: i32): bool {
  unsafe {
  if (oPtr == 0 || r1 <= 0 || r2 <= 0 || r3 <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  dlAddJoinRule(o.dlPtr, 0, r3, r1, r2, 2, 1, 1, 5, 0);
  return true;
  }
}

export function ontoAddFunctional(oPtr: usize, relId: i32): bool {
  unsafe {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.funcCount >= MAX_ONTO_PAIRS) return false;
  setSlotI32(o.funcRels, o.funcCount, relId);
  o.funcCount += 1;
  return true;
  }
}

export function ontoAddIrreflexive(oPtr: usize, relId: i32): bool {
  unsafe {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.irreflCount >= MAX_ONTO_PAIRS) return false;
  setSlotI32(o.irreflRels, o.irreflCount, relId);
  o.irreflCount += 1;
  return true;
  }
}

export function ontoAddAsymmetric(oPtr: usize, relId: i32): bool {
  unsafe {
  if (oPtr == 0 || relId <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  if (o.asymCount >= MAX_ONTO_PAIRS) return false;
  setSlotI32(o.asymRels, o.asymCount, relId);
  o.asymCount += 1;
  return true;
  }
}

// OML-style reified relation entity: sets domain(rel, srcCls) and range(rel, tgtCls)
export function ontoAddReifiedRelation(oPtr: usize, relId: i32, srcCls: i32, tgtCls: i32): bool {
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

export function ontoAddMinCard(oPtr: usize, clsId: i32, relId: i32, minN: i32): bool {
  unsafe {
  if (oPtr == 0 || clsId <= 0 || relId <= 0 || minN < 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  let idx: i32 = getOrCreateCardSlot(o, clsId, relId);
  if (idx < 0) return false;
  if (minN > getSlotI32(o.cardMin, idx)) setSlotI32(o.cardMin, idx, minN);
  reasonerAddLower(o.reasonerPtr, idx, minN);
  return true;
  }
}

export function ontoAddMaxCard(oPtr: usize, clsId: i32, relId: i32, maxN: i32): bool {
  unsafe {
  if (oPtr == 0 || clsId <= 0 || relId <= 0 || maxN < 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  let idx: i32 = getOrCreateCardSlot(o, clsId, relId);
  if (idx < 0) return false;
  if (maxN < getSlotI32(o.cardMax, idx)) setSlotI32(o.cardMax, idx, maxN);
  reasonerAddUpper(o.reasonerPtr, idx, maxN);
  return true;
  }
}

export function ontoAddExactCard(oPtr: usize, clsId: i32, relId: i32, exactN: i32): bool {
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

export function ontoAddTemporalInterval(oPtr: usize, intervalSymId: i32, tStartMs: i32, tEndMs: i32): i32 {
  unsafe {
  if (oPtr == 0 || intervalSymId <= 0) return -1;
  let o: OntologyModel = (oPtr as OntologyModel);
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
}

// SysML v2 happensBefore(A, B): tEnd(A) <= tStart(B)
export function ontoAddHappensBefore(oPtr: usize, intervalA: i32, intervalB: i32): bool {
  unsafe {
  if (oPtr == 0 || intervalA <= 0 || intervalB <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  let ia: i32 = getOrCreateTempSlot(o, intervalA);
  let ib: i32 = getOrCreateTempSlot(o, intervalB);
  if (ia < 0 || ib < 0) return false;
  let vEndA: i32 = 64 + ia * 2 + 1;
  let vStartB: i32 = 64 + ib * 2;
  reasonerAddDiff(o.reasonerPtr, vEndA, vStartB, 0);
  return true;
  }
}

// SysML v2 happensDuring(inner, outer): tStart(outer) <= tStart(inner) && tEnd(inner) <= tEnd(outer)
export function ontoAddHappensDuring(oPtr: usize, inner: i32, outer: i32): bool {
  unsafe {
  if (oPtr == 0 || inner <= 0 || outer <= 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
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
}

// Duration bound: tEnd - tStart <= maxDurMs
export function ontoAddMaxDuration(oPtr: usize, intervalId: i32, maxDurMs: i32): bool {
  unsafe {
  if (oPtr == 0 || intervalId <= 0 || maxDurMs < 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  let idx: i32 = getOrCreateTempSlot(o, intervalId);
  if (idx < 0) return false;
  let vStart: i32 = 64 + idx * 2;
  let vEnd: i32 = vStart + 1;
  reasonerAddDiff(o.reasonerPtr, vEnd, vStart, maxDurMs);
  return true;
  }
}

// KerML feature subsetting (`subFeat :> superFeat`)
export function ontoAddSubsets(oPtr: usize, subFeat: i32, superFeat: i32): bool {
  return ontoAddSubClass(oPtr, subFeat, superFeat);
}

// KerML feature redefinition (`redefFeat :>> origFeat` with covariant type narrowing)
export function ontoAddRedefines(oPtr: usize, redefFeat: i32, origFeat: i32, newType: i32, origType: i32): bool {
  unsafe {
  if (oPtr == 0 || redefFeat <= 0 || origFeat <= 0) return false;
  if (!ontoAddSubClass(oPtr, redefFeat, origFeat)) return false;
  if (newType > 0 && origType > 0 && newType != origType) {
    // Enforce covariant type narrowing: newType <: origType via SAT implication + Taxonomy
    let o: OntologyModel = (oPtr as OntologyModel);
    taxComputeIntervals((o.reasonerPtr as TypeReasoner).taxPtr);
    let cl: i32* = knAlloc(8) as i32*;
    cl[0] = -newType;
    cl[1] = origType;
    reasonerAddBoolClause(o.reasonerPtr, cl, 2);
    if (!ontoIsSubtype(oPtr, newType, origType)) {
      // Force unsatisfiability if newType is not a subtype of origType
      let u1: i32* = knAlloc(4) as i32*;
      u1[0] = newType;
      reasonerAddBoolClause(o.reasonerPtr, u1, 1);
      u1[0] = -newType;
      reasonerAddBoolClause(o.reasonerPtr, u1, 1);
      return false;
    }
  }
  return true;
  }
}

export function ontoAddNumericUpper(oPtr: usize, varId: i32, c: i32): void {
  unsafe {
  if (oPtr == 0) return;
  reasonerAddUpper((oPtr as OntologyModel).reasonerPtr, varId, c);
  }
}

export function ontoAddNumericLower(oPtr: usize, varId: i32, c: i32): void {
  unsafe {
  if (oPtr == 0) return;
  reasonerAddLower((oPtr as OntologyModel).reasonerPtr, varId, c);
  }
}

export function ontoAddNumericDiff(oPtr: usize, v: i32, u: i32, c: i32): void {
  unsafe {
  if (oPtr == 0) return;
  reasonerAddDiff((oPtr as OntologyModel).reasonerPtr, v, u, c);
  }
}

export function ontoAddBoolClause(oPtr: usize, litsPtr: i32*, len: i32): bool {
  unsafe {
  if (oPtr == 0) return false;
  return reasonerAddBoolClause((oPtr as OntologyModel).reasonerPtr, litsPtr, len);
  }
}

export function ontoAddFact(oPtr: usize, predId: i32, a1: i32, a2: i32, a3: i32, prov: i32): i32 {
  unsafe {
  if (oPtr == 0 || predId <= 0) return -1;
  let o: OntologyModel = (oPtr as OntologyModel);
  let fIdx: i32 = dlAddFact(o.dlPtr, predId, a1, a2, a3, prov);
  // Mirror `isA(ind, cls)` as unary `cls(ind)` so rules like `VoltageSource(x)` fire directly
  if (predId == o.isAPredId && a1 > 0 && a2 > 0) {
    dlAddFact(o.dlPtr, a2, a1, 0, 0, prov);
  }
  return fIdx;
  }
}

export function ontoRetractToken(oPtr: usize, tokenId: i32): i32 {
  unsafe {
  if (oPtr == 0) return 0;
  return dlRetractToken((oPtr as OntologyModel).dlPtr, tokenId);
  }
}

export function ontoAddJoinRule(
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
  unsafe {
  if (oPtr == 0) return -1;
  return dlAddJoinRule(
    (oPtr as OntologyModel).dlPtr,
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
}

export function ontoAddNegRule(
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
  unsafe {
  if (oPtr == 0) return -1;
  return dlAddNegRule(
    (oPtr as OntologyModel).dlPtr,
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
}

function internSymArg(oPtr: usize, argPtr: usize, delta: usize): i32 {
  unsafe {
  if (argPtr == 0) return 0;
  let n: SymNode = ((reloc(argPtr, delta)) as SymNode);
  if (n.kind == NK_INT) return n.intVal;
  if ((n.kind == NK_IDENT || n.kind == NK_STR) && n.nameLen > 0) {
    return ontoIntern(oPtr, reloc(n.namePtr, delta), n.nameLen);
  }
  return 0;
  }
}

function findVarInList(varsPtr: usize, varLens: usize, varCount: i32, namePtr: usize, nameLen: i32): i32 {
  for (let i: i32 = 0; i < varCount; i++) {
    let vp: usize = getSlotPtr(varsPtr, i);
    let vl: i32 = getSlotI32(varLens, i);
    if (symStrEq(vp, vl, namePtr, nameLen)) return i;
  }
  return -1;
}

function lowerSymRuleCall(oPtr: usize, callPtr: usize, delta: usize): void {
  unsafe {
  let c: SymNode = ((reloc(callPtr, delta)) as SymNode);
  if (c.kind != NK_CALL) return;
  let cname: usize = reloc(c.namePtr, delta);
  if (!symLitEq(cname, c.nameLen, "rule" as usize) && !symLitEq(cname, c.nameLen, "infer" as usize)) return;

  let headPtr: usize = c.leftPtr;
  if (headPtr == 0) return;
  let head: SymNode = ((reloc(headPtr, delta)) as SymNode);
  if (head.kind != NK_CALL) return;
  let b1Ptr: usize = head.nextPtr;
  if (b1Ptr == 0) return;
  let b1: SymNode = ((reloc(b1Ptr, delta)) as SymNode);
  if (b1.kind != NK_CALL) return;

  let b2Ptr: usize = b1.nextPtr;
  let isNeg: bool = false;
  let b2NodePtr: usize = b2Ptr;
  if (b2Ptr != 0) {
    let b2Check: SymNode = ((reloc(b2Ptr, delta)) as SymNode);
    if (b2Check.kind == NK_CALL && symLitEq(reloc(b2Check.namePtr, delta), b2Check.nameLen, "not" as usize)) {
      isNeg = true;
      b2NodePtr = b2Check.leftPtr;
    }
  }

  let headPred: i32 = ontoIntern(oPtr, reloc(head.namePtr, delta), head.nameLen);
  let b1Pred: i32 = ontoIntern(oPtr, reloc(b1.namePtr, delta), b1.nameLen);
  let b2Pred: i32 = -1;
  if (b2NodePtr != 0) {
    let b2: SymNode = ((reloc(b2NodePtr, delta)) as SymNode);
    if (b2.kind == NK_CALL) {
      b2Pred = ontoIntern(oPtr, reloc(b2.namePtr, delta), b2.nameLen);
    }
  }

  // Collect argument names for b1 (slots 1..3) and b2 (slots 4..6)
  let b1Vars: usize = knAlloc(24);
  let b1Lens: usize = knAlloc(12);
  let b1Cnt: i32 = 0;
  let a: usize = b1.leftPtr;
  while (a != 0 && b1Cnt < 3) {
    let an: SymNode = ((reloc(a, delta)) as SymNode);
    setSlotPtr(b1Vars, b1Cnt, reloc(an.namePtr, delta));
    setSlotI32(b1Lens, b1Cnt, an.nameLen);
    b1Cnt += 1;
    a = an.nextPtr;
  }

  let b2Vars: usize = knAlloc(24);
  let b2Lens: usize = knAlloc(12);
  let b2Cnt: i32 = 0;
  if (b2Pred > 0 && b2NodePtr != 0) {
    let b2: SymNode = ((reloc(b2NodePtr, delta)) as SymNode);
    a = b2.leftPtr;
    while (a != 0 && b2Cnt < 3) {
      let an: SymNode = ((reloc(a, delta)) as SymNode);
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
  let hSrc: i32* = knAlloc(12) as i32*;
  hSrc[0] = 0;
  hSrc[1] = 0;
  hSrc[2] = 0;
  let ha: usize = head.leftPtr;
  let hi: i32 = 0;
  while (ha != 0 && hi < 3) {
    let han: SymNode = ((reloc(ha, delta)) as SymNode);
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
}

// Shared axiom dispatch used by both runtime SymNode lowering and compile-time AstNode verification.
export function ontoDispatchAxiom(
  oPtr: usize,
  cname: usize,
  nameLen: i32,
  a1: i32,
  a2: i32,
  a3: i32,
  hasA2: bool,
  hasA3: bool
): bool {
  unsafe {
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
}

function lowerSymAxiomNode(oPtr: usize, nodePtr: usize, delta: usize): void {
  unsafe {
  if (nodePtr == 0) return;
  let n: SymNode = ((reloc(nodePtr, delta)) as SymNode);
  if (n.kind != NK_CALL) return;
  let arg1Ptr: usize = n.leftPtr;
  if (arg1Ptr == 0) return;
  let arg1: SymNode = ((reloc(arg1Ptr, delta)) as SymNode);
  let arg2Ptr: usize = arg1.nextPtr;
  let arg3Ptr: usize = 0;
  if (arg2Ptr != 0) {
    arg3Ptr = ((reloc(arg2Ptr, delta)) as SymNode).nextPtr;
  }
  ontoDispatchAxiom(
    oPtr,
    reloc(n.namePtr, delta),
    n.nameLen,
    internSymArg(oPtr, arg1Ptr, delta),
    internSymArg(oPtr, arg2Ptr, delta) if arg2Ptr != 0 else 0,
    internSymArg(oPtr, arg3Ptr, delta) if arg3Ptr != 0 else 0,
    arg2Ptr != 0,
    arg3Ptr != 0
  );
  }
}

function lowerSymFactNode(oPtr: usize, nodePtr: usize, delta: usize): void {
  unsafe {
  if (nodePtr == 0) return;
  let n: SymNode = ((reloc(nodePtr, delta)) as SymNode);
  if (n.kind != NK_CALL) return;
  let predId: i32 = ontoIntern(oPtr, reloc(n.namePtr, delta), n.nameLen);
  let a1: i32 = 0;
  let a2: i32 = 0;
  let a3: i32 = 0;
  let cur: usize = n.leftPtr;
  if (cur != 0) {
    a1 = internSymArg(oPtr, cur, delta);
    let c1: SymNode = ((reloc(cur, delta)) as SymNode);
    cur = c1.nextPtr;
    if (cur != 0) {
      a2 = internSymArg(oPtr, cur, delta);
      let c2: SymNode = ((reloc(cur, delta)) as SymNode);
      cur = c2.nextPtr;
      if (cur != 0) {
        a3 = internSymArg(oPtr, cur, delta);
      }
    }
  }
  ontoAddFact(oPtr, predId, a1, a2, a3, 1);
  }
}

export function ontoFromStaticSym(
  symPtr: usize,
  symCount: i32,
  propPtr: usize,
  propCount: i32,
  baseDelta: usize,
  namePtr: usize,
  nameLen: i32
): usize {
  unsafe {
  if (symPtr == 0 || symCount <= 0) return 0;
  let op: usize = allocOntologyBase(ONTO_KIND_STATIC);
  let o: OntologyModel = (op as OntologyModel);
  o.entNamePtr = namePtr;
  o.entNameLen = nameLen;

  let relSymPtr: usize = symPtr + baseDelta;
  let matched: bool = false;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = ((relSymPtr + ((i as usize) * sizeof(SymBlockHeader))) as SymBlockHeader);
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
      let node: SymNode = ((reloc(cur, baseDelta)) as SymNode);
      if (isAxiom) lowerSymAxiomNode(op, cur, baseDelta);
      else if (isRules) lowerSymRuleCall(op, cur, baseDelta);
      else if (isFacts) lowerSymFactNode(op, cur, baseDelta);
      cur = node.nextPtr;
    }
  }

  if (!matched) return 0;
  return op;
  }
}

export function ontoFromEntity(entNamePtr: usize, entNameLen: i32): usize {
  return 0;
}

function copyOntologyInto(dstPtr: usize, srcPtr: usize): void {
  unsafe {
  if (dstPtr == 0 || srcPtr == 0) return;
  let src: OntologyModel = (srcPtr as OntologyModel);
  let dst: OntologyModel = (dstPtr as OntologyModel);

  // Build symbol ID remap from src (1..src.symCount) to dst
  let remap: i32* = knAlloc((src.symCount + 2) * 4) as i32*;
  remap[0] = 0;
  for (let i: i32 = 1; i <= src.symCount; i++) {
    remap[i] = ontoIntern(dstPtr, getSlotPtr(src.symPtrs, i), getSlotI32(src.symLens, i));
  }

  // Copy taxonomy subtype edges via O(1) pairs where child <: parent
  taxComputeIntervals((src.reasonerPtr as TypeReasoner).taxPtr);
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
  let srcDl: DatalogEngine = (src.dlPtr as DatalogEngine);
  for (let i: i32 = 0; i < srcDl.factCount; i++) {
    let fPred: i32 = dlFactField(src.dlPtr, i, 0);
    if (fPred <= 0) continue;
    let fA1: i32 = dlFactField(src.dlPtr, i, 1);
    let fA2: i32 = dlFactField(src.dlPtr, i, 2);
    let fA3: i32 = dlFactField(src.dlPtr, i, 3);
    let fProv: i32 = dlFactField(src.dlPtr, i, 4);
    let mp: i32 = remap[fPred] if fPred <= src.symCount else fPred;
    let ma1: i32 = remap[fA1] if (fA1 > 0 && fA1 <= src.symCount) else fA1;
    let ma2: i32 = remap[fA2] if (fA2 > 0 && fA2 <= src.symCount) else fA2;
    let ma3: i32 = remap[fA3] if (fA3 > 0 && fA3 <= src.symCount) else fA3;
    dlAddFact(dst.dlPtr, mp, ma1, ma2, ma3, fProv);
  }

  // Copy Datalog rules
  for (let i: i32 = 0; i < srcDl.ruleCount; i++) {
    let rKind: i32 = dlRuleField(src.dlPtr, i, 0);
    let rStratum: i32 = dlRuleField(src.dlPtr, i, 1);
    let rHead: i32 = dlRuleField(src.dlPtr, i, 2);
    let rB1: i32 = dlRuleField(src.dlPtr, i, 3);
    let rB2: i32 = dlRuleField(src.dlPtr, i, 4);
    let rJ1s1: i32 = dlRuleField(src.dlPtr, i, 5);
    let rJ1s2: i32 = dlRuleField(src.dlPtr, i, 6);
    let rJ2s1: i32 = dlRuleField(src.dlPtr, i, 7);
    let rJ2s2: i32 = dlRuleField(src.dlPtr, i, 8);
    let rH1: i32 = dlRuleField(src.dlPtr, i, 9);
    let rH2: i32 = dlRuleField(src.dlPtr, i, 10);
    let rH3: i32 = dlRuleField(src.dlPtr, i, 11);
    let mh: i32 = remap[rHead] if (rHead > 0 && rHead <= src.symCount) else rHead;
    let mb1: i32 = remap[rB1] if (rB1 > 0 && rB1 <= src.symCount) else rB1;
    let mb2: i32 = remap[rB2] if (rB2 > 0 && rB2 <= src.symCount) else rB2;
    if (rKind == DL_RULE_NEG) {
      dlAddNegRule(dst.dlPtr, rStratum, mh, mb1, mb2, rJ1s1, rJ1s2, rJ2s1, rJ2s2, rH1, rH2, rH3);
    } else {
      dlAddJoinRule(dst.dlPtr, rStratum, mh, mb1, mb2, rJ1s1, rJ1s2, rH1, rH2, rH3);
    }
  }
  }
}

export function ontoCompose(ontoA: usize, ontoB: usize): usize {
  unsafe {
  if (ontoA == 0 && ontoB == 0) return 0;
  let op: usize = allocOntologyBase(ONTO_KIND_COMPOSED);
  let o: OntologyModel = (op as OntologyModel);
  o.parentA = ontoA;
  o.parentB = ontoB;
  if (ontoA != 0) copyOntologyInto(op, ontoA);
  if (ontoB != 0) copyOntologyInto(op, ontoB);
  return op;
  }
}

export function ontoComposeFromResult(ontoPtr: usize, importResPtr: usize): usize {
  unsafe {
  if (importResPtr == 0) return ontoPtr;
  let r: PolyglotImportResult = (importResPtr as PolyglotImportResult);
  if (r.ontoPtr == 0) return ontoPtr;
  return ontoCompose(ontoPtr, r.ontoPtr);
  }
}

// Classify TBox + check SAT/Octagon consistency + check ABox disjointness conflicts.
export function ontoClassify(oPtr: usize): bool {
  unsafe {
  if (oPtr == 0) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  let r: TypeReasoner = (o.reasonerPtr as TypeReasoner);
  taxComputeIntervals(r.taxPtr);

  // Encode subtype edges into SAT: child -> parent (~child \/ parent)
  let clause: i32* = knAlloc(16) as i32*;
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
  let dl: DatalogEngine = (o.dlPtr as DatalogEngine);
  for (let i: i32 = 0; i < dl.factCount; i++) {
    let f1Pred: i32 = dlFactField(o.dlPtr, i, 0);
    let f1A1: i32 = dlFactField(o.dlPtr, i, 1);
    let f1A2: i32 = dlFactField(o.dlPtr, i, 2);
    if (f1Pred != o.isAPredId || f1A1 <= 0 || f1A2 <= 0) continue;
    let ind: i32 = f1A1;
    let c1: i32 = f1A2;
    for (let j: i32 = i; j < dl.factCount; j++) {
      let f2Pred: i32 = dlFactField(o.dlPtr, j, 0);
      let f2A1: i32 = dlFactField(o.dlPtr, j, 1);
      let f2A2: i32 = dlFactField(o.dlPtr, j, 2);
      if (f2Pred != o.isAPredId || f2A1 != ind || f2A2 <= 0) continue;
      let c2: i32 = f2A2;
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
      if (dlFactField(o.dlPtr, i, 0) != rel) continue;
      let f1A1: i32 = dlFactField(o.dlPtr, i, 1);
      let f1A2: i32 = dlFactField(o.dlPtr, i, 2);
      for (let j: i32 = i + 1; j < dl.factCount; j++) {
        if (dlFactField(o.dlPtr, j, 0) == rel && dlFactField(o.dlPtr, j, 1) == f1A1 && dlFactField(o.dlPtr, j, 2) != f1A2) return false;
      }
    }
  }
  for (let k: i32 = 0; k < o.irreflCount; k++) {
    let rel: i32 = getSlotI32(o.irreflRels, k);
    for (let i: i32 = 0; i < dl.factCount; i++) {
      if (dlFactField(o.dlPtr, i, 0) == rel && dlFactField(o.dlPtr, i, 1) == dlFactField(o.dlPtr, i, 2)) return false;
    }
  }
  for (let k: i32 = 0; k < o.asymCount; k++) {
    let rel: i32 = getSlotI32(o.asymRels, k);
    for (let i: i32 = 0; i < dl.factCount; i++) {
      if (dlFactField(o.dlPtr, i, 0) != rel) continue;
      if (dlFindFact(o.dlPtr, rel, dlFactField(o.dlPtr, i, 2), dlFactField(o.dlPtr, i, 1), 0) >= 0) return false;
    }
  }

  // Check ABox maxCard constraints
  for (let k: i32 = 0; k < o.cardCount; k++) {
    let clsId: i32 = getSlotI32(o.cardCls, k);
    let relId: i32 = getSlotI32(o.cardRel, k);
    let maxN: i32 = getSlotI32(o.cardMax, k);
    if (maxN >= 1000000000) continue;
    for (let i: i32 = 0; i < dl.factCount; i++) {
      let f1Pred: i32 = dlFactField(o.dlPtr, i, 0);
      let f1A1: i32 = dlFactField(o.dlPtr, i, 1);
      let f1A2: i32 = dlFactField(o.dlPtr, i, 2);
      if (f1Pred != o.isAPredId || f1A1 <= 0 || f1A2 <= 0) continue;
      if (f1A2 != clsId && !taxIsSubtype(r.taxPtr, f1A2, clsId)) continue;
      let cnt: i32 = 0;
      for (let j: i32 = 0; j < dl.factCount; j++) {
        if (dlFactField(o.dlPtr, j, 0) == relId && dlFactField(o.dlPtr, j, 1) == f1A1) cnt += 1;
      }
      if (cnt > maxN) return false;
    }
  }
  return true;
  }
}

// OML-style closed-world bundle check: runs ontoClassify + verifies minCard on all individuals.
export function ontoCheckBundle(oPtr: usize): bool {
  unsafe {
  if (!ontoClassify(oPtr)) return false;
  let o: OntologyModel = (oPtr as OntologyModel);
  let r: TypeReasoner = (o.reasonerPtr as TypeReasoner);
  let dl: DatalogEngine = (o.dlPtr as DatalogEngine);
  for (let k: i32 = 0; k < o.cardCount; k++) {
    let clsId: i32 = getSlotI32(o.cardCls, k);
    let relId: i32 = getSlotI32(o.cardRel, k);
    let minN: i32 = getSlotI32(o.cardMin, k);
    if (minN <= 0) continue;
    for (let i: i32 = 0; i < dl.factCount; i++) {
      let f1Pred: i32 = dlFactField(o.dlPtr, i, 0);
      let f1A1: i32 = dlFactField(o.dlPtr, i, 1);
      let f1A2: i32 = dlFactField(o.dlPtr, i, 2);
      if (f1Pred != o.isAPredId || f1A1 <= 0 || f1A2 <= 0) continue;
      if (f1A2 != clsId && !taxIsSubtype(r.taxPtr, f1A2, clsId)) continue;
      let cnt: i32 = 0;
      for (let j: i32 = 0; j < dl.factCount; j++) {
        if (dlFactField(o.dlPtr, j, 0) == relId && dlFactField(o.dlPtr, j, 1) == f1A1) cnt += 1;
      }
      if (cnt < minN) return false;
    }
  }
  return true;
  }
}

export function ontoIsSubtype(oPtr: usize, childId: i32, parentId: i32): bool {
  unsafe {
  if (oPtr == 0) return false;
  if (childId == parentId && childId > 0) return true;
  return reasonerCheckSubtype((oPtr as OntologyModel).reasonerPtr, childId, parentId);
  }
}

export function ontoEvalRules(oPtr: usize): i32 {
  unsafe {
  if (oPtr == 0) return 0;
  let o: OntologyModel = (oPtr as OntologyModel);
  // Propagate unary class membership up taxonomy before fixed-point evaluation
  let dl: DatalogEngine = (o.dlPtr as DatalogEngine);
  let r: TypeReasoner = (o.reasonerPtr as TypeReasoner);
  taxComputeIntervals(r.taxPtr);
  let initCount: i32 = dl.factCount;
  for (let i: i32 = 0; i < initCount; i++) {
    let fPred: i32 = dlFactField(o.dlPtr, i, 0);
    let fA1: i32 = dlFactField(o.dlPtr, i, 1);
    let fA2: i32 = dlFactField(o.dlPtr, i, 2);
    let fProv: i32 = dlFactField(o.dlPtr, i, 4);
    if (fPred == o.isAPredId && fA1 > 0 && fA2 > 0) {
      for (let p: i32 = 1; p <= o.symCount; p++) {
        if (p != fA2 && taxIsSubtype(r.taxPtr, fA2, p)) {
          dlAddFact(o.dlPtr, p, fA1, 0, 0, fProv);
        }
      }
    }
  }
  return dlEvalFixedPoint(o.dlPtr);
  }
}

export function ontoHasFact(oPtr: usize, predId: i32, a1: i32, a2: i32, a3: i32): bool {
  unsafe {
  if (oPtr == 0 || predId <= 0) return false;
  return dlFindFact((oPtr as OntologyModel).dlPtr, predId, a1, a2, a3) >= 0;
  }
}

export function ontoFactProvenance(oPtr: usize, predId: i32, a1: i32, a2: i32, a3: i32): i32 {
  unsafe {
  if (oPtr == 0 || predId <= 0) return 0;
  let dlPtr: usize = (oPtr as OntologyModel).dlPtr;
  let idx: i32 = dlFindFact(dlPtr, predId, a1, a2, a3);
  if (idx < 0) return 0;
  return dlFactProv(dlPtr, idx);
  }
}

export function ontoFactCount(oPtr: usize): i32 {
  unsafe {
  if (oPtr == 0) return 0;
  return dlFactCount((oPtr as OntologyModel).dlPtr);
  }
}

// Ontology <-> DAEModel bridge: verify whether two connector/port types are compatible.
export function ontoCheckConnect(oPtr: usize, portTypeA: i32, portTypeB: i32): bool {
  if (oPtr == 0 || portTypeA <= 0 || portTypeB <= 0) return false;
  if (portTypeA == portTypeB) return true;
  if (ontoIsSubtype(oPtr, portTypeA, portTypeB) || ontoIsSubtype(oPtr, portTypeB, portTypeA)) {
    return true;
  }
  return false;
}

function emitStrBuf(outBuf: usize, maxCap: i32, pos: i32, s: u8*): i32 {
  unsafe {
  let i: i32 = 0;
  while (s[i] != 0) {
    if (pos < maxCap) knStoreU8(outBuf + (pos as usize), s[i]);
    pos += 1;
    i += 1;
  }
  return pos;
  }
}

function emitI32Buf(outBuf: usize, maxCap: i32, pos: i32, v: i32): i32 {
  unsafe {
  if (v == 0) {
    if (pos < maxCap) knStoreU8(outBuf + (pos as usize), 48);
    return pos + 1;
  }
  let buf: u8* = knAlloc(16) as u8*;
  let n: i32 = v;
  let k: i32 = 0;
  if (n < 0) {
    if (pos < maxCap) knStoreU8(outBuf + (pos as usize), 45);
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
    if (pos < maxCap) knStoreU8(outBuf + (pos as usize), buf[k]);
    pos += 1;
  }
  return pos;
  }
}

// Emit flat zero-allocation ModelScript O(1) subtype interval checker (mirrors daeEmitFlatResidualMs).
export function ontoEmitFlatCheckerMs(oPtr: usize, outBuf: usize, maxCap: i32): i32 {
  unsafe {
  if (oPtr == 0 || outBuf == 0 || maxCap <= 0) return 0;
  let o: OntologyModel = (oPtr as OntologyModel);
  let r: TypeReasoner = (o.reasonerPtr as TypeReasoner);
  taxComputeIntervals(r.taxPtr);

  let pos: i32 = 0;
  pos = emitStrBuf(outBuf, maxCap, pos, "export fn ontoCheckSubtypeFlat(childId: i32, parentId: i32): bool {\n" as u8*);
  pos = emitStrBuf(outBuf, maxCap, pos, "  if (childId == parentId && childId > 0) return true;\n" as u8*);
  for (let c: i32 = 1; c <= o.symCount; c++) {
    for (let p: i32 = 1; p <= o.symCount; p++) {
      if (c != p && taxIsSubtype(r.taxPtr, c, p)) {
        pos = emitStrBuf(outBuf, maxCap, pos, "  if (childId == " as u8*);
        pos = emitI32Buf(outBuf, maxCap, pos, c);
        pos = emitStrBuf(outBuf, maxCap, pos, " && parentId == " as u8*);
        pos = emitI32Buf(outBuf, maxCap, pos, p);
        pos = emitStrBuf(outBuf, maxCap, pos, ") return true;\n" as u8*);
      }
    }
  }
  pos = emitStrBuf(outBuf, maxCap, pos, "  return false;\n}\n" as u8*);
  return pos;
  }
}

function ttlIsWs(c: u8): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

function ttlSkipWsAndComments(ptr: usize, len: i32, pos: i32): i32 {
  unsafe {
  let p: i32 = pos;
  while (p < len) {
    let c: u8 = knLoadU8(ptr + (p as usize));
    if (ttlIsWs(c)) {
      p += 1;
    } else if (c == 35) {
      // '#' comment until newline
      while (p < len && knLoadU8(ptr + (p as usize)) != 10) p += 1;
    } else {
      break;
    }
  }
  return p;
  }
}

function ttlReadTerm(ptr: usize, len: i32, posPtr: i32*, outLenPtr: i32*): usize {
  unsafe {
  let p: i32 = ttlSkipWsAndComments(ptr, len, posPtr[0]);
  if (p >= len) {
    posPtr[0] = p;
    outLenPtr[0] = 0;
    return 0;
  }
  let c: u8 = knLoadU8(ptr + (p as usize));
  if (c == 60) {
    // '<uri>'
    p += 1;
    let start: i32 = p;
    while (p < len && knLoadU8(ptr + (p as usize)) != 62) p += 1;
    let end: i32 = p;
    if (p < len && knLoadU8(ptr + (p as usize)) == 62) p += 1;
    posPtr[0] = p;
    outLenPtr[0] = end - start;
    return ptr + (start as usize);
  }
  if (c == 34) {
    // '"lit"'
    p += 1;
    let start: i32 = p;
    while (p < len && knLoadU8(ptr + (p as usize)) != 34) p += 1;
    let end: i32 = p;
    if (p < len && knLoadU8(ptr + (p as usize)) == 34) p += 1;
    posPtr[0] = p;
    outLenPtr[0] = end - start;
    return ptr + (start as usize);
  }
  let start: i32 = p;
  while (p < len) {
    let ch: u8 = knLoadU8(ptr + (p as usize));
    if (ttlIsWs(ch) || ch == 46 || ch == 59 || ch == 44) break;
    p += 1;
  }
  posPtr[0] = p;
  outLenPtr[0] = p - start;
  return ptr + (start as usize);
  }
}

function ttlLocalName(termPtr: usize, termLen: i32, outLenPtr: i32*): usize {
  unsafe {
  // Strip prefix before last '#' or '/' or ':'
  let cut: i32 = 0;
  for (let i: i32 = 0; i < termLen; i++) {
    let ch: u8 = knLoadU8(termPtr + (i as usize));
    if (ch == 35 || ch == 47 || ch == 58) cut = i + 1;
  }
  if (cut < termLen) {
    outLenPtr[0] = termLen - cut;
    return termPtr + (cut as usize);
  }
  outLenPtr[0] = termLen;
  return termPtr;
  }
}

// Parse W3C Turtle (`.ttl`) triples directly into OntologyModel in linear memory.
export function ontoLoadTurtle(oPtr: usize, ttlPtr: usize, ttlLen: i32): i32 {
  unsafe {
  if (oPtr == 0 || ttlPtr == 0 || ttlLen <= 0) return 0;
  let o: OntologyModel = (oPtr as OntologyModel);
  let posPtr: i32* = knAlloc(8) as i32*;
  let lenPtr: i32* = knAlloc(8) as i32*;
  let locLenPtr: i32* = knAlloc(8) as i32*;
  posPtr[0] = 0;
  let triplesLoaded: i32 = 0;

  while (posPtr[0] < ttlLen) {
    posPtr[0] = ttlSkipWsAndComments(ttlPtr, ttlLen, posPtr[0]);
    if (posPtr[0] >= ttlLen) break;
    let firstCh: u8 = knLoadU8(ttlPtr + (posPtr[0] as usize));
    if (firstCh == 64) {
      // @prefix / @base directive until '.'
      while (posPtr[0] < ttlLen && knLoadU8(ttlPtr + (posPtr[0] as usize)) != 46) posPtr[0] += 1;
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
    if (posPtr[0] < ttlLen && knLoadU8(ttlPtr + (posPtr[0] as usize)) == 46) posPtr[0] += 1;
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
}

function emitSymBuf(o: OntologyModel, outBuf: usize, maxCap: i32, pos: i32, symId: i32): i32 {
  unsafe {
  if (symId <= 0 || symId > o.symCount) return pos;
  let sp: usize = getSlotPtr(o.symPtrs, symId);
  let sl: i32 = getSlotI32(o.symLens, symId);
  let p: i32 = pos;
  for (let i: i32 = 0; i < sl; i++) {
    if (p < maxCap) knStoreU8(outBuf + (p as usize), knLoadU8(sp + (i as usize)));
    p += 1;
  }
  return p;
  }
}

// Serialize OntologyModel to W3C Turtle (`.ttl`) in linear memory.
export function ontoEmitTurtle(oPtr: usize, outBuf: usize, maxCap: i32): i32 {
  unsafe {
  if (oPtr == 0 || outBuf == 0 || maxCap <= 0) return 0;
  let o: OntologyModel = (oPtr as OntologyModel);
  let r: TypeReasoner = (o.reasonerPtr as TypeReasoner);
  taxComputeIntervals(r.taxPtr);

  let pos: i32 = 0;
  pos = emitStrBuf(outBuf, maxCap, pos, "@prefix ms: <urn:modelscript:onto#> .\n" as u8*);
  pos = emitStrBuf(outBuf, maxCap, pos, "@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .\n" as u8*);
  pos = emitStrBuf(outBuf, maxCap, pos, "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n" as u8*);
  pos = emitStrBuf(outBuf, maxCap, pos, "@prefix owl: <http://www.w3.org/2002/07/owl#> .\n\n" as u8*);

  for (let c: i32 = 1; c <= o.symCount; c++) {
    for (let p: i32 = 1; p <= o.symCount; p++) {
      if (c != p && taxIsSubtype(r.taxPtr, c, p)) {
        pos = emitStrBuf(outBuf, maxCap, pos, "ms:" as u8*);
        pos = emitSymBuf(o, outBuf, maxCap, pos, c);
        pos = emitStrBuf(outBuf, maxCap, pos, " rdfs:subClassOf ms:" as u8*);
        pos = emitSymBuf(o, outBuf, maxCap, pos, p);
        pos = emitStrBuf(outBuf, maxCap, pos, " .\n" as u8*);
      }
    }
  }
  for (let i: i32 = 0; i < o.disjointCount; i++) {
    pos = emitStrBuf(outBuf, maxCap, pos, "ms:" as u8*);
    pos = emitSymBuf(o, outBuf, maxCap, pos, getSlotI32(o.disjointA, i));
    pos = emitStrBuf(outBuf, maxCap, pos, " owl:disjointWith ms:" as u8*);
    pos = emitSymBuf(o, outBuf, maxCap, pos, getSlotI32(o.disjointB, i));
    pos = emitStrBuf(outBuf, maxCap, pos, " .\n" as u8*);
  }
  let dl: DatalogEngine = (o.dlPtr as DatalogEngine);
  for (let i: i32 = 0; i < dl.factCount; i++) {
    let fPred: i32 = dlFactField(o.dlPtr, i, 0);
    let fA1: i32 = dlFactField(o.dlPtr, i, 1);
    let fA2: i32 = dlFactField(o.dlPtr, i, 2);
    if (fPred <= 0 || fA1 <= 0 || fA2 <= 0) continue;
    pos = emitStrBuf(outBuf, maxCap, pos, "ms:" as u8*);
    pos = emitSymBuf(o, outBuf, maxCap, pos, fA1);
    if (fPred == o.isAPredId) {
      pos = emitStrBuf(outBuf, maxCap, pos, " rdf:type ms:" as u8*);
    } else {
      pos = emitStrBuf(outBuf, maxCap, pos, " ms:" as u8*);
      pos = emitSymBuf(o, outBuf, maxCap, pos, fPred);
      pos = emitStrBuf(outBuf, maxCap, pos, " ms:" as u8*);
    }
    pos = emitSymBuf(o, outBuf, maxCap, pos, fA2);
    pos = emitStrBuf(outBuf, maxCap, pos, " .\n" as u8*);
  }
  return pos;
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// SHACL Core & Logical Constraint Validator over std/knowledge/ontology & RDF Triples.
// Ported from packages/ontology/src/shacl-validator.ts.

import { knAlloc, knLoadU8, knStoreU8, knLoadI32, knStoreI32, knLoadI64, knStoreI64, knLoadF64, knStoreF64, knCopy } from "./support";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "./support";
import { StdBuf, stdBufByte, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "./support";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "./support";
import { DlFact, DatalogEngine, dlFactField } from "./verify-lite";
import { OntologyModel, ontoIntern, ontoIsSubtype } from "./ontology";
import { TypeReasoner } from "./reasoner";
import { taxComputeIntervals } from "./taxonomy";

export newtype TermId = i32;
export newtype ShapeId = i32;

export enum ShaclConstraint {
  MinCount = 0,
  MaxCount = 1,
  Datatype = 2,
  Pattern = 3,
  MinInclusive = 4,
  MaxInclusive = 5,
  MinExclusive = 6,
  MaxExclusive = 7,
  ClassConstraint = 8,
  HasValue = 9,
  Closed = 10,
  LessThan = 11,
  LessThanOrEquals = 12,
  OrConstraint = 13,
  AndConstraint = 14,
  NotConstraint = 15,
  XoneConstraint = 16,
}

export enum ShaclSeverity {
  Info = 0,
  Warning = 1,
  Violation = 2,
}

export enum ShaclDatatype {
  Any = 0,
  XsdString = 1,
  XsdInteger = 2,
  XsdDecimal = 3,
  XsdBoolean = 4,
  XsdIri = 5,
}

export class ShaclShape {
  id: ShapeId;
  targetClass: TermId;
  path: TermId;
  constraint: ShaclConstraint;
  severity: ShaclSeverity;
  minCount: i32;
  maxCount: i32;
  datatype: ShaclDatatype;
  classId: TermId;
  hasValueId: TermId;
  otherPath: TermId;
  minVal: f64;
  maxVal: f64;
  patternPtr: usize;
  patternLen: i32;
  closed: bool;
  isSubOnly: bool;
  childStart: i32;
  childCount: i32;

  static create(targetClass: TermId, path: TermId, constraint: ShaclConstraint): ShaclShape {
    unsafe {
    let s: ShaclShape = new ShaclShape();
    s.id = 0 as ShapeId;
    s.targetClass = targetClass;
    s.path = path;
    s.constraint = constraint;
    s.severity = ShaclSeverity.Violation;
    s.minCount = 0;
    s.maxCount = 1000000000;
    s.datatype = ShaclDatatype.Any;
    s.classId = 0 as TermId;
    s.hasValueId = 0 as TermId;
    s.otherPath = 0 as TermId;
    s.minVal = -1e308;
    s.maxVal = 1e308;
    s.patternPtr = 0;
    s.patternLen = 0;
    s.closed = false;
    s.isSubOnly = false;
    s.childStart = 0;
    s.childCount = 0;
    return s;
      }
  }
}

export class ValidationReport {
  conforms: bool;
  count: i32;
  cap: i32;
  violationCount: i32;
  warningCount: i32;
  infoCount: i32;
  focusNodes: i32*;
  resultPaths: i32*;
  constraints: i32*;
  severities: i32*;
  observedCounts: i32*;
  expectedInts: i32*;
  observedNums: f64*;
  expectedNums: f64*;

  static create(initCap: i32): ValidationReport {
    unsafe {
    let c: i32 = initCap if initCap > 16 else 32;
    let r: ValidationReport = new ValidationReport();
    r.conforms = true;
    r.count = 0;
    r.cap = c;
    r.violationCount = 0;
    r.warningCount = 0;
    r.infoCount = 0;
    r.focusNodes = knAlloc(c * 4) as i32*;
    r.resultPaths = knAlloc(c * 4) as i32*;
    r.constraints = knAlloc(c * 4) as i32*;
    r.severities = knAlloc(c * 4) as i32*;
    r.observedCounts = knAlloc(c * 4) as i32*;
    r.expectedInts = knAlloc(c * 4) as i32*;
    r.observedNums = knAlloc(c * 8) as f64*;
    r.expectedNums = knAlloc(c * 8) as f64*;
    return r;
      }
  }

  grow(): void {
    unsafe {
    let nc: i32 = this.cap * 2;
    let nFocus: i32* = knAlloc(nc * 4) as i32*;
    let nPath: i32* = knAlloc(nc * 4) as i32*;
    let nCons: i32* = knAlloc(nc * 4) as i32*;
    let nSev: i32* = knAlloc(nc * 4) as i32*;
    let nObsC: i32* = knAlloc(nc * 4) as i32*;
    let nExpI: i32* = knAlloc(nc * 4) as i32*;
    let nObsN: f64* = knAlloc(nc * 8) as f64*;
    let nExpN: f64* = knAlloc(nc * 8) as f64*;
    for (let i: i32 = 0; i < this.count; i += 1) {
      nFocus[i] = this.focusNodes[i];
      nPath[i] = this.resultPaths[i];
      nCons[i] = this.constraints[i];
      nSev[i] = this.severities[i];
      nObsC[i] = this.observedCounts[i];
      nExpI[i] = this.expectedInts[i];
      nObsN[i] = this.observedNums[i];
      nExpN[i] = this.expectedNums[i];
    }
    this.focusNodes = nFocus;
    this.resultPaths = nPath;
    this.constraints = nCons;
    this.severities = nSev;
    this.observedCounts = nObsC;
    this.expectedInts = nExpI;
    this.observedNums = nObsN;
    this.expectedNums = nExpN;
    this.cap = nc;
      }
  }

  record(
    focusNode: i32,
    resultPath: i32,
    constraint: ShaclConstraint,
    severity: ShaclSeverity,
    obsCount: i32,
    expInt: i32,
    obsNum: f64,
    expNum: f64
  ): void {
    unsafe {
    if (this.count >= this.cap) this.grow();
    let idx: i32 = this.count;
    this.focusNodes[idx] = focusNode;
    this.resultPaths[idx] = resultPath;
    this.constraints[idx] = constraint as i32;
    this.severities[idx] = severity as i32;
    this.observedCounts[idx] = obsCount;
    this.expectedInts[idx] = expInt;
    this.observedNums[idx] = obsNum;
    this.expectedNums[idx] = expNum;
    this.count = idx + 1;
    if (severity == ShaclSeverity.Violation) {
      this.violationCount += 1;
      this.conforms = false;
    } else if (severity == ShaclSeverity.Warning) {
      this.warningCount += 1;
    } else if (severity == ShaclSeverity.Info) {
      this.infoCount += 1;
    }
      }
  }

  isConforming(): bool {
    return this.conforms;
  }

  totalCount(): i32 {
    return this.count;
  }

  getSeverity(idx: i32): ShaclSeverity {
    unsafe {
    if (idx < 0 || idx >= this.count) return ShaclSeverity.Info;
    return this.severities[idx] as ShaclSeverity;
      }
  }

  getConstraint(idx: i32): ShaclConstraint {
    unsafe {
    if (idx < 0 || idx >= this.count) return ShaclConstraint.MinCount;
    return this.constraints[idx] as ShaclConstraint;
      }
  }

  getFocusNode(idx: i32): TermId {
    unsafe {
    if (idx < 0 || idx >= this.count) return 0 as TermId;
    return this.focusNodes[idx] as TermId;
      }
  }

  getResultPath(idx: i32): TermId {
    unsafe {
    if (idx < 0 || idx >= this.count) return 0 as TermId;
    return this.resultPaths[idx] as TermId;
      }
  }

  formatText(buf: StdBuf, validator: ShaclValidator): i32 {
    unsafe {
    if ((buf as usize) == 0) return 0;
    let startLen: i32 = stdBufLen(buf);
    stdBufStr(buf, "conforms=" as u8*);
    stdBufStr(buf, ("true" if this.conforms else "false") as u8*);
    stdBufStr(buf, " violations=" as u8*);
    stdBufI32(buf, this.violationCount);
    stdBufStr(buf, " warnings=" as u8*);
    stdBufI32(buf, this.warningCount);
    stdBufByte(buf, 10);
    for (let i: i32 = 0; i < this.count; i += 1) {
      let sev: ShaclSeverity = this.severities[i] as ShaclSeverity;
      if (sev == ShaclSeverity.Violation) { stdBufStr(buf, "[Violation] " as u8*); }
      else if (sev == ShaclSeverity.Warning) { stdBufStr(buf, "[Warning] " as u8*); }
      else if (sev == ShaclSeverity.Info) { stdBufStr(buf, "[Info] " as u8*); }
      if ((validator as usize) != 0) {
        let fp: usize = validator.termPtr(this.focusNodes[i] as TermId);
        let fl: i32 = validator.termLen(this.focusNodes[i] as TermId);
        if (fp != 0 && fl > 0) stdBufSlice(buf, fp as u8*, fl);
        else stdBufI32(buf, this.focusNodes[i]);
        stdBufStr(buf, " path=" as u8*);
        let pp: usize = validator.termPtr(this.resultPaths[i] as TermId);
        let pl: i32 = validator.termLen(this.resultPaths[i] as TermId);
        if (pp != 0 && pl > 0) stdBufSlice(buf, pp as u8*, pl);
        else stdBufI32(buf, this.resultPaths[i]);
      } else {
        stdBufI32(buf, this.focusNodes[i]);
      }
      stdBufStr(buf, " constraint=" as u8*);
      stdBufI32(buf, this.constraints[i]);
      stdBufByte(buf, 10);
    }
    return stdBufLen(buf) - startLen;
      }
  }
}

// @no_gc regex-subset matcher supporting ^, $, ., *, +, ?, and [a-z] character classes.
function matchCharClass(ch: u8, patPtr: usize, patLen: i32, startIdx: i32): bool {
  unsafe {
  let p: i32 = startIdx + 1;
  let neg: bool = false;
  if (p < patLen && knLoadU8(patPtr + (p as usize)) == 94) { // '^'
    neg = true;
    p += 1;
  }
  let matched: bool = false;
  while (p < patLen && knLoadU8(patPtr + (p as usize)) != 93) { // ']'
    let c1: u8 = knLoadU8(patPtr + (p as usize));
    if (p + 2 < patLen && knLoadU8(patPtr + ((p + 1) as usize)) == 45 && knLoadU8(patPtr + ((p + 2) as usize)) != 93) {
      let c2: u8 = knLoadU8(patPtr + ((p + 2) as usize));
      if (ch >= c1 && ch <= c2) matched = true;
      p += 3;
    } else {
      if (ch == c1) matched = true;
      p += 1;
    }
  }
  return !matched if neg else matched;
  }
}

function matchAtom(ch: u8, patPtr: usize, patLen: i32, pIdx: i32): bool {
  unsafe {
  if (pIdx >= patLen) return false;
  let pc: u8 = knLoadU8(patPtr + (pIdx as usize));
  if (pc == 91) { // '['
    return matchCharClass(ch, patPtr, patLen, pIdx);
  }
  if (pc == 92 && pIdx + 1 < patLen) { // '\'
    let esc: u8 = knLoadU8(patPtr + ((pIdx + 1) as usize));
    if (esc == 100) return ch >= 48 && ch <= 57; // \d
    if (esc == 119) return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95; // \w
    return ch == esc;
  }
  if (pc == 46) return true; // '.'
  return ch == pc;
  }
}

function atomSpanEnd(patPtr: usize, patLen: i32, pIdx: i32): i32 {
  unsafe {
  if (pIdx >= patLen) return pIdx;
  let pc: u8 = knLoadU8(patPtr + (pIdx as usize));
  if (pc == 91) {
    let p: i32 = pIdx + 1;
    while (p < patLen && knLoadU8(patPtr + (p as usize)) != 93) p += 1;
    return p + 1 if p < patLen else p;
  }
  if (pc == 92 && pIdx + 1 < patLen) return pIdx + 2;
  return pIdx + 1;
  }
}

function matchHere(tPtr: usize, tLen: i32, ti: i32, patPtr: usize, patLen: i32, pi: i32): bool {
  unsafe {
  if (pi >= patLen) return true;
  if (knLoadU8(patPtr + (pi as usize)) == 36 && pi + 1 == patLen) { // '$'
    return ti == tLen;
  }
  let atomEnd: i32 = atomSpanEnd(patPtr, patLen, pi);
  let quant: u8 = knLoadU8(patPtr + (atomEnd as usize)) if atomEnd < patLen else (0u8);
  if (quant == 42 || quant == 63 || quant == 43) { // '*', '?', '+'
    let minRep: i32 = 1 if quant == 43 else 0;
    let maxRep: i32 = 1 if quant == 63 else (tLen - ti + 1);
    let rep: i32 = 0;
    let curTi: i32 = ti;
    while (rep < minRep) {
      if (curTi >= tLen) return false;
      if (!matchAtom(knLoadU8(tPtr + (curTi as usize)), patPtr, patLen, pi)) return false;
      curTi += 1;
      rep += 1;
    }
    let greedyEnd: i32 = curTi;
    while (rep < maxRep && greedyEnd < tLen) {
      if (!matchAtom(knLoadU8(tPtr + (greedyEnd as usize)), patPtr, patLen, pi)) break;
      greedyEnd += 1;
      rep += 1;
    }
    while (greedyEnd >= curTi) {
      if (matchHere(tPtr, tLen, greedyEnd, patPtr, patLen, atomEnd + 1)) return true;
      greedyEnd -= 1;
    }
    return false;
  }
  if (ti >= tLen) return false;
  if (!matchAtom(knLoadU8(tPtr + (ti as usize)), patPtr, patLen, pi)) return false;
  return matchHere(tPtr, tLen, ti + 1, patPtr, patLen, atomEnd);
  }
}

export function shaclMatchPattern(textPtr: usize, textLen: i32, patPtr: usize, patLen: i32): bool {
  if (patLen <= 0) return true;
  if (textPtr == 0 || patPtr == 0) return false;
  if (knLoadU8(patPtr) == 94) { // '^'
    return matchHere(textPtr, textLen, 0, patPtr, patLen, 1);
  }
  for (let i: i32 = 0; i <= textLen; i += 1) {
    if (matchHere(textPtr, textLen, i, patPtr, patLen, 0)) return true;
  }
  return false;
}

function lexIsInteger(p: usize, len: i32): bool {
  unsafe {
  if (p == 0 || len <= 0) return false;
  let i: i32 = 0;
  let first: u8 = knLoadU8(p);
  if (first == 45 || first == 43) {
    i = 1;
    if (len == 1) return false;
  }
  while (i < len) {
    let ch: u8 = knLoadU8(p + (i as usize));
    if (ch < 48 || ch > 57) return false;
    i += 1;
  }
  return true;
  }
}

function lexIsDecimal(p: usize, len: i32): bool {
  unsafe {
  if (p == 0 || len <= 0) return false;
  let i: i32 = 0;
  let first: u8 = knLoadU8(p);
  if (first == 45 || first == 43) {
    i = 1;
    if (len == 1) return false;
  }
  let dots: i32 = 0;
  let digits: i32 = 0;
  while (i < len) {
    let ch: u8 = knLoadU8(p + (i as usize));
    if (ch >= 48 && ch <= 57) {
      digits += 1;
    } else if (ch == 46) {
      dots += 1;
      if (dots > 1) return false;
    } else {
      return false;
    }
    i += 1;
  }
  return digits > 0;
  }
}

function lexIsBoolean(p: usize, len: i32): bool {
  if (p == 0) return false;
  if (len == 4) {
    return knLoadU8(p) == 116 && knLoadU8(p + 1) == 114 && knLoadU8(p + 2) == 117 && knLoadU8(p + 3) == 101;
  }
  if (len == 5) {
    return knLoadU8(p) == 102 && knLoadU8(p + 1) == 97 && knLoadU8(p + 2) == 108 && knLoadU8(p + 3) == 115 && knLoadU8(p + 4) == 101;
  }
  return false;
}

function lexParseF64(p: usize, len: i32, outOk: u8*): f64 {
  unsafe {
  outOk[0] = 0u8;
  if (p == 0 || len <= 0) return 0.0;
  let i: i32 = 0;
  let neg: bool = false;
  let first: u8 = knLoadU8(p);
  if (first == 45) {
    neg = true;
    i = 1;
  } else if (first == 43) {
    i = 1;
  }
  let intPart: f64 = 0.0;
  let fracPart: f64 = 0.0;
  let fracDiv: f64 = 1.0;
  let inFrac: bool = false;
  let digits: i32 = 0;
  while (i < len) {
    let ch: u8 = knLoadU8(p + (i as usize));
    if (ch >= 48 && ch <= 57) {
      let d: f64 = (ch - 48) as f64;
      if (inFrac) {
        fracDiv = fracDiv * 10.0;
        fracPart = fracPart + d / fracDiv;
      } else {
        intPart = intPart * 10.0 + d;
      }
      digits += 1;
    } else if (ch == 46 && !inFrac) {
      inFrac = true;
    } else {
      return 0.0;
    }
    i += 1;
  }
  if (digits == 0) return 0.0;
  outOk[0] = 1u8;
  let val: f64 = intPart + fracPart;
  return -val if neg else val;
  }
}

function shaclContainsI32(arr: i32*, cnt: i32, val: i32): bool {
  unsafe {
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (arr[i] == val) return true;
  }
  return false;
  }
}

export class ShaclValidator {
  onto: OntologyModel;
  interner: StringInterner;
  scratch: ScratchPool;
  rdfTypeId: TermId;

  // SoA shapes storage
  shapeCount: i32;
  shapeCap: i32;
  shapeTargetClass: i32*;
  shapePath: i32*;
  shapeConstraint: i32*;
  shapeSeverity: i32*;
  shapeMinCount: i32*;
  shapeMaxCount: i32*;
  shapeDatatype: i32*;
  shapeClassId: i32*;
  shapeHasValueId: i32*;
  shapeOtherPath: i32*;
  shapeMinVal: f64*;
  shapeMaxVal: f64*;
  shapePatPtr: usize*;
  shapePatLen: i32*;
  shapeClosed: u8*;
  shapeIsSubOnly: u8*;
  shapeChildStart: i32*;
  shapeChildCount: i32*;

  // Logical child shape IDs pool
  childPool: i32*;
  childPoolLen: i32;
  childPoolCap: i32;

  // Closed-shape allowed path lists (per shape: start, len into allowedPool)
  allowedStart: i32*;
  allowedLen: i32*;
  allowedPool: i32*;
  allowedPoolLen: i32;
  allowedPoolCap: i32;

  // SoA RDF Triples (in addition to onto.dlPtr)
  tripleCount: i32;
  tripleCap: i32;
  tripleSubj: i32*;
  triplePred: i32*;
  tripleObj: i32*;
  tripleDt: i32*;
  tripleNum: f64*;
  tripleHasNum: u8*;
  tripleLexPtr: usize*;
  tripleLexLen: i32*;

  static create(onto: OntologyModel): ShaclValidator {
    unsafe {
    let v: ShaclValidator = new ShaclValidator();
    v.onto = onto;
    v.interner = stringInternerNew(128, 4096) as StringInterner;
    v.scratch = scratchPoolNew(8192);
    v.shapeCap = 64;
    v.shapeCount = 0;
    v.shapeTargetClass = knAlloc(v.shapeCap * 4) as i32*;
    v.shapePath = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeConstraint = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeSeverity = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeMinCount = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeMaxCount = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeDatatype = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeClassId = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeHasValueId = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeOtherPath = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeMinVal = knAlloc(v.shapeCap * 8) as f64*;
    v.shapeMaxVal = knAlloc(v.shapeCap * 8) as f64*;
    v.shapePatPtr = knAlloc(v.shapeCap * 8) as usize*;
    v.shapePatLen = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeClosed = knAlloc(v.shapeCap) as u8*;
    v.shapeIsSubOnly = knAlloc(v.shapeCap) as u8*;
    v.shapeChildStart = knAlloc(v.shapeCap * 4) as i32*;
    v.shapeChildCount = knAlloc(v.shapeCap * 4) as i32*;
    v.allowedStart = knAlloc(v.shapeCap * 4) as i32*;
    v.allowedLen = knAlloc(v.shapeCap * 4) as i32*;

    v.childPoolCap = 128;
    v.childPoolLen = 0;
    v.childPool = knAlloc(v.childPoolCap * 4) as i32*;

    v.allowedPoolCap = 256;
    v.allowedPoolLen = 0;
    v.allowedPool = knAlloc(v.allowedPoolCap * 4) as i32*;

    v.tripleCap = 256;
    v.tripleCount = 0;
    v.tripleSubj = knAlloc(v.tripleCap * 4) as i32*;
    v.triplePred = knAlloc(v.tripleCap * 4) as i32*;
    v.tripleObj = knAlloc(v.tripleCap * 4) as i32*;
    v.tripleDt = knAlloc(v.tripleCap * 4) as i32*;
    v.tripleNum = knAlloc(v.tripleCap * 8) as f64*;
    v.tripleHasNum = knAlloc(v.tripleCap) as u8*;
    v.tripleLexPtr = knAlloc(v.tripleCap * 8) as usize*;
    v.tripleLexLen = knAlloc(v.tripleCap * 4) as i32*;

    v.rdfTypeId = v.intern("rdf:type" as usize, 8);
    return v;
      }
  }

  intern(namePtr: usize, nameLen: i32): TermId {
    unsafe {
    if ((this.onto as usize) != 0) {
      return ontoIntern(this.onto as usize, namePtr, nameLen) as TermId;
    }
    let raw: i32 = stringInternerIntern(this.interner, namePtr, nameLen);
    return (raw + 1 if raw >= 0 else 0) as TermId;
      }
  }

  termPtr(id: TermId): usize {
    unsafe {
    let rawId: i32 = id as i32;
    if (rawId <= 0) return 0;
    if ((this.onto as usize) != 0) {
      if (rawId > this.onto.symCount) return 0;
      return knLoadI64(this.onto.symPtrs + ((rawId * 8) as usize)) as usize;
    }
    return stringInternerPtr(this.interner, rawId - 1);
      }
  }

  termLen(id: TermId): i32 {
    unsafe {
    let rawId: i32 = id as i32;
    if (rawId <= 0) return 0;
    if ((this.onto as usize) != 0) {
      if (rawId > this.onto.symCount) return 0;
      return knLoadI32(this.onto.symLens + ((rawId * 4) as usize));
    }
    return stringInternerLen(this.interner, rawId - 1);
      }
  }

  ensureShapeCap(): void {
    unsafe {
    if (this.shapeCount < this.shapeCap) return;
    let nc: i32 = this.shapeCap * 2;
    let nTc: i32* = knAlloc(nc * 4) as i32*;
    let nPa: i32* = knAlloc(nc * 4) as i32*;
    let nCo: i32* = knAlloc(nc * 4) as i32*;
    let nSe: i32* = knAlloc(nc * 4) as i32*;
    let nMn: i32* = knAlloc(nc * 4) as i32*;
    let nMx: i32* = knAlloc(nc * 4) as i32*;
    let nDt: i32* = knAlloc(nc * 4) as i32*;
    let nCl: i32* = knAlloc(nc * 4) as i32*;
    let nHv: i32* = knAlloc(nc * 4) as i32*;
    let nOp: i32* = knAlloc(nc * 4) as i32*;
    let nMv: f64* = knAlloc(nc * 8) as f64*;
    let nXv: f64* = knAlloc(nc * 8) as f64*;
    let nPp: usize* = knAlloc(nc * 8) as usize*;
    let nPl: i32* = knAlloc(nc * 4) as i32*;
    let nCd: u8* = knAlloc(nc) as u8*;
    let nSo: u8* = knAlloc(nc) as u8*;
    let nCs: i32* = knAlloc(nc * 4) as i32*;
    let nCc: i32* = knAlloc(nc * 4) as i32*;
    let nAs: i32* = knAlloc(nc * 4) as i32*;
    let nAl: i32* = knAlloc(nc * 4) as i32*;
    for (let i: i32 = 0; i < this.shapeCount; i += 1) {
      nTc[i] = this.shapeTargetClass[i];
      nPa[i] = this.shapePath[i];
      nCo[i] = this.shapeConstraint[i];
      nSe[i] = this.shapeSeverity[i];
      nMn[i] = this.shapeMinCount[i];
      nMx[i] = this.shapeMaxCount[i];
      nDt[i] = this.shapeDatatype[i];
      nCl[i] = this.shapeClassId[i];
      nHv[i] = this.shapeHasValueId[i];
      nOp[i] = this.shapeOtherPath[i];
      nMv[i] = this.shapeMinVal[i];
      nXv[i] = this.shapeMaxVal[i];
      nPp[i] = this.shapePatPtr[i];
      nPl[i] = this.shapePatLen[i];
      nCd[i] = this.shapeClosed[i];
      nSo[i] = this.shapeIsSubOnly[i];
      nCs[i] = this.shapeChildStart[i];
      nCc[i] = this.shapeChildCount[i];
      nAs[i] = this.allowedStart[i];
      nAl[i] = this.allowedLen[i];
    }
    this.shapeTargetClass = nTc;
    this.shapePath = nPa;
    this.shapeConstraint = nCo;
    this.shapeSeverity = nSe;
    this.shapeMinCount = nMn;
    this.shapeMaxCount = nMx;
    this.shapeDatatype = nDt;
    this.shapeClassId = nCl;
    this.shapeHasValueId = nHv;
    this.shapeOtherPath = nOp;
    this.shapeMinVal = nMv;
    this.shapeMaxVal = nXv;
    this.shapePatPtr = nPp;
    this.shapePatLen = nPl;
    this.shapeClosed = nCd;
    this.shapeIsSubOnly = nSo;
    this.shapeChildStart = nCs;
    this.shapeChildCount = nCc;
    this.allowedStart = nAs;
    this.allowedLen = nAl;
    this.shapeCap = nc;
      }
  }

  ensureTripleCap(): void {
    unsafe {
    if (this.tripleCount < this.tripleCap) return;
    let nc: i32 = this.tripleCap * 2;
    let nS: i32* = knAlloc(nc * 4) as i32*;
    let nP: i32* = knAlloc(nc * 4) as i32*;
    let nO: i32* = knAlloc(nc * 4) as i32*;
    let nD: i32* = knAlloc(nc * 4) as i32*;
    let nN: f64* = knAlloc(nc * 8) as f64*;
    let nH: u8* = knAlloc(nc) as u8*;
    let nLp: usize* = knAlloc(nc * 8) as usize*;
    let nLl: i32* = knAlloc(nc * 4) as i32*;
    for (let i: i32 = 0; i < this.tripleCount; i += 1) {
      nS[i] = this.tripleSubj[i];
      nP[i] = this.triplePred[i];
      nO[i] = this.tripleObj[i];
      nD[i] = this.tripleDt[i];
      nN[i] = this.tripleNum[i];
      nH[i] = this.tripleHasNum[i];
      nLp[i] = this.tripleLexPtr[i];
      nLl[i] = this.tripleLexLen[i];
    }
    this.tripleSubj = nS;
    this.triplePred = nP;
    this.tripleObj = nO;
    this.tripleDt = nD;
    this.tripleNum = nN;
    this.tripleHasNum = nH;
    this.tripleLexPtr = nLp;
    this.tripleLexLen = nLl;
    this.tripleCap = nc;
      }
  }

  addTriple(subj: TermId, pred: TermId, obj: TermId): void {
    unsafe {
    this.ensureTripleCap();
    let idx: i32 = this.tripleCount;
    this.tripleSubj[idx] = subj as i32;
    this.triplePred[idx] = pred as i32;
    this.tripleObj[idx] = obj as i32;
    this.tripleDt[idx] = ShaclDatatype.XsdIri as i32;
    this.tripleNum[idx] = 0.0;
    this.tripleHasNum[idx] = 0u8;
    this.tripleLexPtr[idx] = this.termPtr(obj);
    this.tripleLexLen[idx] = this.termLen(obj);
    this.tripleCount = idx + 1;
      }
  }

  addDataTriple(
    subj: TermId,
    pred: TermId,
    lexPtr: usize,
    lexLen: i32,
    datatype: ShaclDatatype,
    numVal: f64,
    hasNum: bool
  ): void {
    unsafe {
    this.ensureTripleCap();
    let idx: i32 = this.tripleCount;
    let objTerm: TermId = this.intern(lexPtr, lexLen) if lexLen > 0 else (0 as TermId);
    this.tripleSubj[idx] = subj as i32;
    this.triplePred[idx] = pred as i32;
    this.tripleObj[idx] = objTerm as i32;
    this.tripleDt[idx] = datatype as i32;
    this.tripleNum[idx] = numVal;
    this.tripleHasNum[idx] = (1 if hasNum else 0) as u8;
    this.tripleLexPtr[idx] = lexPtr;
    this.tripleLexLen[idx] = lexLen;
    this.tripleCount = idx + 1;
      }
  }

  addShape(shape: ShaclShape): ShapeId {
    unsafe {
    this.ensureShapeCap();
    let idx: i32 = this.shapeCount;
    shape.id = idx as ShapeId;
    this.shapeTargetClass[idx] = shape.targetClass as i32;
    this.shapePath[idx] = shape.path as i32;
    this.shapeConstraint[idx] = shape.constraint as i32;
    this.shapeSeverity[idx] = shape.severity as i32;
    this.shapeMinCount[idx] = shape.minCount;
    this.shapeMaxCount[idx] = shape.maxCount;
    this.shapeDatatype[idx] = shape.datatype as i32;
    this.shapeClassId[idx] = shape.classId as i32;
    this.shapeHasValueId[idx] = shape.hasValueId as i32;
    this.shapeOtherPath[idx] = shape.otherPath as i32;
    this.shapeMinVal[idx] = shape.minVal;
    this.shapeMaxVal[idx] = shape.maxVal;
    this.shapePatPtr[idx] = shape.patternPtr;
    this.shapePatLen[idx] = shape.patternLen;
    this.shapeClosed[idx] = (1 if shape.closed else 0) as u8;
    this.shapeIsSubOnly[idx] = (1 if shape.isSubOnly else 0) as u8;
    this.shapeChildStart[idx] = shape.childStart;
    this.shapeChildCount[idx] = shape.childCount;
    this.allowedStart[idx] = 0;
    this.allowedLen[idx] = 0;
    this.shapeCount = idx + 1;
    return idx as ShapeId;
      }
  }

  addMinCount(
    targetClass: TermId,
    path: TermId,
    minCount: i32,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ShaclShape = ShaclShape.create(targetClass, path, ShaclConstraint.MinCount);
    s.minCount = minCount;
    s.severity = severity;
    return this.addShape(s);
  }

  addMaxCount(
    targetClass: TermId,
    path: TermId,
    maxCount: i32,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ShaclShape = ShaclShape.create(targetClass, path, ShaclConstraint.MaxCount);
    s.maxCount = maxCount;
    s.severity = severity;
    return this.addShape(s);
  }

  addDatatype(
    targetClass: TermId,
    path: TermId,
    dt: ShaclDatatype,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ShaclShape = ShaclShape.create(targetClass, path, ShaclConstraint.Datatype);
    s.datatype = dt;
    s.severity = severity;
    return this.addShape(s);
  }

  addPattern(
    targetClass: TermId,
    path: TermId,
    patPtr: usize,
    patLen: i32,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ShaclShape = ShaclShape.create(targetClass, path, ShaclConstraint.Pattern);
    s.patternPtr = patPtr;
    s.patternLen = patLen;
    s.severity = severity;
    return this.addShape(s);
  }

  addRange(
    targetClass: TermId,
    path: TermId,
    constraint: ShaclConstraint,
    boundVal: f64,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ShaclShape = ShaclShape.create(targetClass, path, constraint);
    s.minVal = boundVal;
    s.maxVal = boundVal;
    s.severity = severity;
    return this.addShape(s);
  }

  addClassConstraint(
    targetClass: TermId,
    path: TermId,
    requiredClass: TermId,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ShaclShape = ShaclShape.create(targetClass, path, ShaclConstraint.ClassConstraint);
    s.classId = requiredClass;
    s.severity = severity;
    return this.addShape(s);
  }

  addHasValue(
    targetClass: TermId,
    path: TermId,
    requiredVal: TermId,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ShaclShape = ShaclShape.create(targetClass, path, ShaclConstraint.HasValue);
    s.hasValueId = requiredVal;
    s.severity = severity;
    return this.addShape(s);
  }

  addLessThan(
    targetClass: TermId,
    path: TermId,
    otherPath: TermId,
    orEquals: bool,
    severity: ShaclSeverity
  ): ShapeId {
    let kind: ShaclConstraint = ShaclConstraint.LessThanOrEquals if orEquals else ShaclConstraint.LessThan;
    let s: ShaclShape = ShaclShape.create(targetClass, path, kind);
    s.otherPath = otherPath;
    s.severity = severity;
    return this.addShape(s);
  }

  addClosed(
    targetClass: TermId,
    allowedPathsPtr: i32*,
    allowedCount: i32,
    severity: ShaclSeverity
  ): ShapeId {
    unsafe {
    let s: ShaclShape = ShaclShape.create(targetClass, 0 as TermId, ShaclConstraint.Closed);
    s.closed = true;
    s.severity = severity;
    let sid: ShapeId = this.addShape(s);
    let idx: i32 = sid as i32;
    if (this.allowedPoolLen + allowedCount > this.allowedPoolCap) {
      let nc: i32 = (this.allowedPoolCap + allowedCount) * 2;
      let np: i32* = knAlloc(nc * 4) as i32*;
      for (let i: i32 = 0; i < this.allowedPoolLen; i += 1) np[i] = this.allowedPool[i];
      this.allowedPool = np;
      this.allowedPoolCap = nc;
    }
    let start: i32 = this.allowedPoolLen;
    for (let i: i32 = 0; i < allowedCount; i += 1) {
      this.allowedPool[start + i] = allowedPathsPtr[i];
    }
    this.allowedPoolLen = start + allowedCount;
    this.allowedStart[idx] = start;
    this.allowedLen[idx] = allowedCount;
    return sid;
      }
  }

  addLogicalShape(
    targetClass: TermId,
    path: TermId,
    kind: ShaclConstraint,
    childShapeIds: i32*,
    childCount: i32,
    severity: ShaclSeverity
  ): ShapeId {
    unsafe {
    if (this.childPoolLen + childCount > this.childPoolCap) {
      let nc: i32 = (this.childPoolCap + childCount) * 2;
      let np: i32* = knAlloc(nc * 4) as i32*;
      for (let i: i32 = 0; i < this.childPoolLen; i += 1) np[i] = this.childPool[i];
      this.childPool = np;
      this.childPoolCap = nc;
    }
    let start: i32 = this.childPoolLen;
    for (let i: i32 = 0; i < childCount; i += 1) {
      let cid: i32 = childShapeIds[i];
      this.childPool[start + i] = cid;
      if (cid >= 0 && cid < this.shapeCount) {
        this.shapeIsSubOnly[cid] = 1u8;
      }
    }
    this.childPoolLen = start + childCount;
    let s: ShaclShape = ShaclShape.create(targetClass, path, kind);
    s.childStart = start;
    s.childCount = childCount;
    s.severity = severity;
    return this.addShape(s);
      }
  }

  isInstanceOf(indId: i32, clsId: i32): bool {
    unsafe {
    if (indId <= 0 || clsId <= 0) return false;
    if ((this.onto as usize) != 0) {
      let dl: DatalogEngine = (this.onto.dlPtr as DatalogEngine);
      for (let i: i32 = 0; i < dl.factCount; i += 1) {
        let fPred: i32 = dlFactField(this.onto.dlPtr, i, 0);
        let fA1: i32 = dlFactField(this.onto.dlPtr, i, 1);
        let fA2: i32 = dlFactField(this.onto.dlPtr, i, 2);
        if (fPred == this.onto.isAPredId && fA1 == indId && fA2 > 0) {
          if (fA2 == clsId || ontoIsSubtype(this.onto as usize, fA2, clsId)) return true;
        }
      }
    }
    for (let i: i32 = 0; i < this.tripleCount; i += 1) {
      if (this.tripleSubj[i] == indId && this.triplePred[i] == (this.rdfTypeId as i32)) {
        let c: i32 = this.tripleObj[i];
        if (c == clsId) return true;
        if ((this.onto as usize) != 0 && ontoIsSubtype(this.onto as usize, c, clsId)) return true;
      }
    }
    return false;
      }
  }

  collectPropertyValues(
    focusNode: i32,
    path: i32,
    outObjs: i32*,
    outDts: i32*,
    outNums: f64*,
    outHasNum: u8*,
    outLexPtr: usize*,
    outLexLen: i32*,
    maxOut: i32
  ): i32 {
    unsafe {
    let cnt: i32 = 0;
    let okFlag: u8 = 0u8;
    if ((this.onto as usize) != 0) {
      let dl: DatalogEngine = (this.onto.dlPtr as DatalogEngine);
      let wantType: bool = path == (this.rdfTypeId as i32);
      for (let i: i32 = 0; i < dl.factCount && cnt < maxOut; i += 1) {
        let fPred: i32 = dlFactField(this.onto.dlPtr, i, 0);
        let fA1: i32 = dlFactField(this.onto.dlPtr, i, 1);
        let fA2: i32 = dlFactField(this.onto.dlPtr, i, 2);
        if (fPred <= 0 || fA1 != focusNode || fA2 <= 0) continue;
        let hit: bool = (wantType && fPred == this.onto.isAPredId) || (!wantType && fPred == path);
        if (hit) {
          outObjs[cnt] = fA2;
          outDts[cnt] = ShaclDatatype.XsdIri as i32;
          let lp: usize = this.termPtr(fA2 as TermId);
          let ll: i32 = this.termLen(fA2 as TermId);
          outLexPtr[cnt] = lp;
          outLexLen[cnt] = ll;
          let num: f64 = lexParseF64(lp, ll, ((outHasNum as usize) + (cnt as usize)) as u8*);
          outNums[cnt] = num;
          cnt += 1;
        }
      }
    }
    for (let i: i32 = 0; i < this.tripleCount && cnt < maxOut; i += 1) {
      if (this.tripleSubj[i] == focusNode && this.triplePred[i] == path) {
        outObjs[cnt] = this.tripleObj[i];
        outDts[cnt] = this.tripleDt[i];
        outLexPtr[cnt] = this.tripleLexPtr[i];
        outLexLen[cnt] = this.tripleLexLen[i];
        if (this.tripleHasNum[i] != (0u8)) {
          outNums[cnt] = this.tripleNum[i];
          outHasNum[cnt] = 1u8;
        } else {
          let num: f64 = lexParseF64(this.tripleLexPtr[i], this.tripleLexLen[i], ((outHasNum as usize) + ((cnt) as usize)) as u8*);
          outNums[cnt] = num;
        }
        cnt += 1;
      }
    }
    return cnt;
      }
  }

  static checkDatatypeValue(
    dt: ShaclDatatype,
    obsDt: i32,
    lexPtr: usize,
    lexLen: i32
  ): bool {
    let ok: bool = true;
    if (dt == ShaclDatatype.Any) { ok = true; }
    else if (dt == ShaclDatatype.XsdString) { ok = lexLen >= 0; }
    else if (dt == ShaclDatatype.XsdInteger) { ok = obsDt == (ShaclDatatype.XsdInteger as i32) || lexIsInteger(lexPtr, lexLen); }
    else if (dt == ShaclDatatype.XsdDecimal) {
      ok = obsDt == (ShaclDatatype.XsdDecimal as i32) || obsDt == (ShaclDatatype.XsdInteger as i32) || lexIsDecimal(lexPtr, lexLen);
    }
    else if (dt == ShaclDatatype.XsdBoolean) { ok = obsDt == (ShaclDatatype.XsdBoolean as i32) || lexIsBoolean(lexPtr, lexLen); }
    else if (dt == ShaclDatatype.XsdIri) { ok = obsDt == (ShaclDatatype.XsdIri as i32); }
    return ok;
  }

  evalShapeOnNode(
    shapeIdx: i32,
    focusNode: i32,
    report: ValidationReport,
    recordViolations: bool,
    scope: ScratchScope
  ): bool {
    unsafe {
    let path: i32 = this.shapePath[shapeIdx];
    let sev: ShaclSeverity = this.shapeSeverity[shapeIdx] as ShaclSeverity;
    let cons: ShaclConstraint = this.shapeConstraint[shapeIdx] as ShaclConstraint;
    let maxVals: i32 = 128;

    if (cons == ShaclConstraint.Closed) {
      let valid: bool = true;
      let aStart: i32 = this.allowedStart[shapeIdx];
      let aLen: i32 = this.allowedLen[shapeIdx];
      if ((this.onto as usize) != 0) {
        let dl: DatalogEngine = (this.onto.dlPtr as DatalogEngine);
        for (let i: i32 = 0; i < dl.factCount; i += 1) {
          let fPred: i32 = dlFactField(this.onto.dlPtr, i, 0);
          let fA1: i32 = dlFactField(this.onto.dlPtr, i, 1);
          let fA2: i32 = dlFactField(this.onto.dlPtr, i, 2);
          if (fPred <= 0 || fA1 != focusNode || fA2 <= 0) continue;
          if (fPred == this.onto.isAPredId || fPred == (this.rdfTypeId as i32)) continue;
          let allowed: bool = false;
          for (let k: i32 = 0; k < aLen; k += 1) {
            if (this.allowedPool[aStart + k] == fPred) {
              allowed = true;
              break;
            }
          }
          if (!allowed) {
            valid = false;
            if (recordViolations) {
              report.record(focusNode, fPred, ShaclConstraint.Closed, sev, 1, 0, 0.0, 0.0);
            }
          }
        }
      }
      for (let i: i32 = 0; i < this.tripleCount; i += 1) {
        if (this.tripleSubj[i] != focusNode) continue;
        let p: i32 = this.triplePred[i];
        if (p == (this.rdfTypeId as i32)) continue;
        let allowed: bool = false;
        for (let k: i32 = 0; k < aLen; k += 1) {
          if (this.allowedPool[aStart + k] == p) {
            allowed = true;
            break;
          }
        }
        if (!allowed) {
          valid = false;
          if (recordViolations) {
            report.record(focusNode, p, ShaclConstraint.Closed, sev, 1, 0, 0.0, 0.0);
          }
        }
      }
      return valid;
    }

    if (cons == ShaclConstraint.OrConstraint || cons == ShaclConstraint.AndConstraint ||
        cons == ShaclConstraint.NotConstraint || cons == ShaclConstraint.XoneConstraint) {
      let cStart: i32 = this.shapeChildStart[shapeIdx];
      let cCnt: i32 = this.shapeChildCount[shapeIdx];
      if (cons == ShaclConstraint.OrConstraint) {
        for (let i: i32 = 0; i < cCnt; i += 1) {
          if (this.evalShapeOnNode(this.childPool[cStart + i], focusNode, report, false, scope)) return true;
        }
        if (recordViolations) report.record(focusNode, path, ShaclConstraint.OrConstraint, sev, 0, 1, 0.0, 0.0);
        return false;
      }
      if (cons == ShaclConstraint.AndConstraint) {
        let allOk: bool = true;
        for (let i: i32 = 0; i < cCnt; i += 1) {
          if (!this.evalShapeOnNode(this.childPool[cStart + i], focusNode, report, recordViolations, scope)) {
            allOk = false;
          }
        }
        return allOk;
      }
      if (cons == ShaclConstraint.NotConstraint) {
        let passed: bool = cCnt > 0 && this.evalShapeOnNode(this.childPool[cStart], focusNode, report, false, scope);
        if (passed) {
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.NotConstraint, sev, 1, 0, 0.0, 0.0);
          return false;
        }
        return true;
      }
      // XoneConstraint
      let passCnt: i32 = 0;
      for (let i: i32 = 0; i < cCnt; i += 1) {
        if (this.evalShapeOnNode(this.childPool[cStart + i], focusNode, report, false, scope)) passCnt += 1;
      }
      if (passCnt != 1) {
        if (recordViolations) report.record(focusNode, path, ShaclConstraint.XoneConstraint, sev, passCnt, 1, 0.0, 0.0);
        return false;
      }
      return true;
    }

    let objs: i32* = scope.allocI32(maxVals);
    let dts: i32* = scope.allocI32(maxVals);
    let nums: f64* = scope.allocF64(maxVals);
    let hasNum: u8* = scope.allocU8(maxVals);
    let lexPtrs: usize* = scope.allocBytes(maxVals * 8) as usize*;
    let lexLens: i32* = scope.allocI32(maxVals);
    let cnt: i32 = this.collectPropertyValues(focusNode, path, objs, dts, nums, hasNum, lexPtrs, lexLens, maxVals);

    let valid: bool = true;
    if (cons == ShaclConstraint.MinCount) {
      let mc: i32 = this.shapeMinCount[shapeIdx];
      if (cnt < mc) {
        valid = false;
        if (recordViolations) report.record(focusNode, path, ShaclConstraint.MinCount, sev, cnt, mc, 0.0, 0.0);
      }
    } else if (cons == ShaclConstraint.MaxCount) {
      let xc: i32 = this.shapeMaxCount[shapeIdx];
      if (cnt > xc) {
        valid = false;
        if (recordViolations) report.record(focusNode, path, ShaclConstraint.MaxCount, sev, cnt, xc, 0.0, 0.0);
      }
    } else if (cons == ShaclConstraint.HasValue) {
      let hv: i32 = this.shapeHasValueId[shapeIdx];
      let found: bool = false;
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (objs[i] == hv) {
          found = true;
          break;
        }
      }
      if (!found) {
        valid = false;
        if (recordViolations) report.record(focusNode, path, ShaclConstraint.HasValue, sev, cnt, hv, 0.0, 0.0);
      }
    } else if (cons == ShaclConstraint.Datatype) {
      let dt: ShaclDatatype = this.shapeDatatype[shapeIdx] as ShaclDatatype;
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (!this.checkDatatypeValue(dt, dts[i], lexPtrs[i], lexLens[i])) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.Datatype, sev, dts[i], dt as i32, 0.0, 0.0);
        }
      }
    } else if (cons == ShaclConstraint.Pattern) {
      let pp: usize = this.shapePatPtr[shapeIdx];
      let pl: i32 = this.shapePatLen[shapeIdx];
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (!shaclMatchPattern(lexPtrs[i], lexLens[i], pp, pl)) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.Pattern, sev, i, 0, 0.0, 0.0);
        }
      }
    } else if (cons == ShaclConstraint.ClassConstraint) {
      let cid: i32 = this.shapeClassId[shapeIdx];
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (!this.isInstanceOf(objs[i], cid)) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.ClassConstraint, sev, objs[i], cid, 0.0, 0.0);
        }
      }
    } else if (cons == ShaclConstraint.MinInclusive) {
      let mn: f64 = this.shapeMinVal[shapeIdx];
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (hasNum[i] != (0u8) && nums[i] < mn) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.MinInclusive, sev, 1, 0, nums[i], mn);
        }
      }
    } else if (cons == ShaclConstraint.MaxInclusive) {
      let mx: f64 = this.shapeMaxVal[shapeIdx];
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (hasNum[i] != (0u8) && nums[i] > mx) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.MaxInclusive, sev, 1, 0, nums[i], mx);
        }
      }
    } else if (cons == ShaclConstraint.MinExclusive) {
      let mn: f64 = this.shapeMinVal[shapeIdx];
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (hasNum[i] != (0u8) && nums[i] <= mn) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.MinExclusive, sev, 1, 0, nums[i], mn);
        }
      }
    } else if (cons == ShaclConstraint.MaxExclusive) {
      let mx: f64 = this.shapeMaxVal[shapeIdx];
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (hasNum[i] != (0u8) && nums[i] >= mx) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.MaxExclusive, sev, 1, 0, nums[i], mx);
        }
      }
    } else if (cons == ShaclConstraint.LessThan) {
      let oPath: i32 = this.shapeOtherPath[shapeIdx];
      let oObjs: i32* = scope.allocI32(maxVals);
      let oDts: i32* = scope.allocI32(maxVals);
      let oNums: f64* = scope.allocF64(maxVals);
      let oHas: u8* = scope.allocU8(maxVals);
      let oLp: usize* = scope.allocBytes(maxVals * 8) as usize*;
      let oLl: i32* = scope.allocI32(maxVals);
      let oCnt: i32 = this.collectPropertyValues(focusNode, oPath, oObjs, oDts, oNums, oHas, oLp, oLl, maxVals);
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (hasNum[i] == (0u8)) continue;
        for (let j: i32 = 0; j < oCnt; j += 1) {
          if (oHas[j] != (0u8) && nums[i] >= oNums[j]) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.LessThan, sev, 1, 0, nums[i], oNums[j]);
          }
        }
      }
    } else if (cons == ShaclConstraint.LessThanOrEquals) {
      let oPath: i32 = this.shapeOtherPath[shapeIdx];
      let oObjs: i32* = scope.allocI32(maxVals);
      let oDts: i32* = scope.allocI32(maxVals);
      let oNums: f64* = scope.allocF64(maxVals);
      let oHas: u8* = scope.allocU8(maxVals);
      let oLp: usize* = scope.allocBytes(maxVals * 8) as usize*;
      let oLl: i32* = scope.allocI32(maxVals);
      let oCnt: i32 = this.collectPropertyValues(focusNode, oPath, oObjs, oDts, oNums, oHas, oLp, oLl, maxVals);
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (hasNum[i] == (0u8)) continue;
        for (let j: i32 = 0; j < oCnt; j += 1) {
          if (oHas[j] != (0u8) && nums[i] > oNums[j]) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.LessThanOrEquals, sev, 1, 0, nums[i], oNums[j]);
          }
        }
      }
    }
    return valid;
      }
  }

  validateFocus(focusFilter: i32*, filterCount: i32): ValidationReport {
    unsafe {
    let report: ValidationReport = ValidationReport.create(32);
    if ((this.onto as usize) != 0 && this.onto.reasonerPtr != 0) {
      taxComputeIntervals((this.onto.reasonerPtr as TypeReasoner).taxPtr);
    }
    let sc: ScratchScope = scratchScope(this.scratch);
    let maxCand: i32 = 512;
    let candidates: i32* = sc.allocI32(maxCand);
    let candCount: i32 = 0;

    if ((focusFilter as usize) != 0 && filterCount > 0) {
      for (let i: i32 = 0; i < filterCount && candCount < maxCand; i += 1) {
        candidates[candCount] = focusFilter[i];
        candCount += 1;
      }
    } else {
      if ((this.onto as usize) != 0) {
        let dl: DatalogEngine = (this.onto.dlPtr as DatalogEngine);
        for (let i: i32 = 0; i < dl.factCount && candCount < maxCand; i += 1) {
          let fPred: i32 = dlFactField(this.onto.dlPtr, i, 0);
          let fA1: i32 = dlFactField(this.onto.dlPtr, i, 1);
          if (fPred == this.onto.isAPredId && fA1 > 0) {
            if (!shaclContainsI32(candidates, candCount, fA1)) {
              candidates[candCount] = fA1;
              candCount += 1;
            }
          }
        }
      }
      for (let i: i32 = 0; i < this.tripleCount && candCount < maxCand; i += 1) {
        if (this.triplePred[i] == (this.rdfTypeId as i32) && this.tripleSubj[i] > 0) {
          let ind: i32 = this.tripleSubj[i];
          if (!shaclContainsI32(candidates, candCount, ind)) {
            candidates[candCount] = ind;
            candCount += 1;
          }
        }
      }
    }

    for (let si: i32 = 0; si < this.shapeCount; si += 1) {
      if (this.shapeIsSubOnly[si] != (0u8)) continue;
      let tc: i32 = this.shapeTargetClass[si];
      for (let ci: i32 = 0; ci < candCount; ci += 1) {
        let ind: i32 = candidates[ci];
        if (tc == 0 || this.isInstanceOf(ind, tc)) {
          this.evalShapeOnNode(si, ind, report, true, sc);
        }
      }
    }
    sc.exit();
    return report;
      }
  }

  validate(): ValidationReport {
    unsafe {
    return this.validateFocus(0 as i32*, 0);
      }
  }
}

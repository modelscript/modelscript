// SPDX-License-Identifier: AGPL-3.0-or-later
// SHACL Core & Logical Constraint Validator over std/knowledge/ontology & RDF Triples.
// Ported from packages/ontology/src/shacl-validator.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { StdBuf, stdBufByte, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../text/buf";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "../text/interner";
import { DlFact, DatalogEngine } from "../verify/datalog";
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

export struct ShaclShape {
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

  create(targetClass: TermId, path: TermId, constraint: ShaclConstraint): ptr<ShaclShape> {
    let s: ptr<ShaclShape> = stdAlloc(sizeof(ShaclShape) as i32) as ptr<ShaclShape>;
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

export struct ValidationReport {
  conforms: bool;
  count: i32;
  cap: i32;
  violationCount: i32;
  warningCount: i32;
  infoCount: i32;
  focusNodes: ptr<i32>;
  resultPaths: ptr<i32>;
  constraints: ptr<i32>;
  severities: ptr<i32>;
  observedCounts: ptr<i32>;
  expectedInts: ptr<i32>;
  observedNums: ptr<f64>;
  expectedNums: ptr<f64>;

  create(initCap: i32): ptr<ValidationReport> {
    let c: i32 = initCap if initCap > 16 else 32;
    let r: ptr<ValidationReport> = stdAlloc(sizeof(ValidationReport) as i32) as ptr<ValidationReport>;
    r.conforms = true;
    r.count = 0;
    r.cap = c;
    r.violationCount = 0;
    r.warningCount = 0;
    r.infoCount = 0;
    r.focusNodes = stdAlloc(c * 4) as ptr<i32>;
    r.resultPaths = stdAlloc(c * 4) as ptr<i32>;
    r.constraints = stdAlloc(c * 4) as ptr<i32>;
    r.severities = stdAlloc(c * 4) as ptr<i32>;
    r.observedCounts = stdAlloc(c * 4) as ptr<i32>;
    r.expectedInts = stdAlloc(c * 4) as ptr<i32>;
    r.observedNums = stdAlloc(c * 8) as ptr<f64>;
    r.expectedNums = stdAlloc(c * 8) as ptr<f64>;
    return r;
  }

  grow(): void {
    let nc: i32 = this.cap * 2;
    let nFocus: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nPath: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCons: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSev: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nObsC: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nExpI: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nObsN: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nExpN: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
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
    switch (severity) {
      Violation => {
        this.violationCount += 1;
        this.conforms = false;
      },
      Warning => {
        this.warningCount += 1;
      },
      Info => {
        this.infoCount += 1;
      },
    }
  }

  isConforming(): bool {
    return this.conforms;
  }

  totalCount(): i32 {
    return this.count;
  }

  getSeverity(idx: i32): ShaclSeverity {
    if (idx < 0 || idx >= this.count) return ShaclSeverity.Info;
    return this.severities[idx] as ShaclSeverity;
  }

  getConstraint(idx: i32): ShaclConstraint {
    if (idx < 0 || idx >= this.count) return ShaclConstraint.MinCount;
    return this.constraints[idx] as ShaclConstraint;
  }

  getFocusNode(idx: i32): TermId {
    if (idx < 0 || idx >= this.count) return 0 as TermId;
    return this.focusNodes[idx] as TermId;
  }

  getResultPath(idx: i32): TermId {
    if (idx < 0 || idx >= this.count) return 0 as TermId;
    return this.resultPaths[idx] as TermId;
  }

  formatText(buf: ptr<StdBuf>, validator: ptr<ShaclValidator>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    stdBufStr(bPtr, "conforms=" as ptr<u8>);
    stdBufStr(bPtr, ("true" if this.conforms else "false") as ptr<u8>);
    stdBufStr(bPtr, " violations=" as ptr<u8>);
    stdBufI32(bPtr, this.violationCount);
    stdBufStr(bPtr, " warnings=" as ptr<u8>);
    stdBufI32(bPtr, this.warningCount);
    stdBufByte(bPtr, 10);
    for (let i: i32 = 0; i < this.count; i += 1) {
      let sev: ShaclSeverity = this.severities[i] as ShaclSeverity;
      switch (sev) {
        Violation => { stdBufStr(bPtr, "[Violation] " as ptr<u8>); },
        Warning => { stdBufStr(bPtr, "[Warning] " as ptr<u8>); },
        Info => { stdBufStr(bPtr, "[Info] " as ptr<u8>); },
      }
      if ((validator as usize) != 0) {
        let fp: usize = validator.termPtr(this.focusNodes[i] as TermId);
        let fl: i32 = validator.termLen(this.focusNodes[i] as TermId);
        if (fp != 0 && fl > 0) stdBufSlice(bPtr, fp, fl);
        else stdBufI32(bPtr, this.focusNodes[i]);
        stdBufStr(bPtr, " path=" as ptr<u8>);
        let pp: usize = validator.termPtr(this.resultPaths[i] as TermId);
        let pl: i32 = validator.termLen(this.resultPaths[i] as TermId);
        if (pp != 0 && pl > 0) stdBufSlice(bPtr, pp, pl);
        else stdBufI32(bPtr, this.resultPaths[i]);
      } else {
        stdBufI32(bPtr, this.focusNodes[i]);
      }
      stdBufStr(bPtr, " constraint=" as ptr<u8>);
      stdBufI32(bPtr, this.constraints[i]);
      stdBufByte(bPtr, 10);
    }
    return stdBufLen(bPtr) - startLen;
  }
}

// @no_gc regex-subset matcher supporting ^, $, ., *, +, ?, and [a-z] character classes.
@no_gc
function matchCharClass(ch: u8, patPtr: usize, patLen: i32, startIdx: i32): bool {
  let p: i32 = startIdx + 1;
  let neg: bool = false;
  if (p < patLen && load<u8>(patPtr + (p as usize)) == 94) { // '^'
    neg = true;
    p += 1;
  }
  let matched: bool = false;
  while (p < patLen && load<u8>(patPtr + (p as usize)) != 93) { // ']'
    let c1: u8 = load<u8>(patPtr + (p as usize));
    if (p + 2 < patLen && load<u8>(patPtr + ((p + 1) as usize)) == 45 && load<u8>(patPtr + ((p + 2) as usize)) != 93) {
      let c2: u8 = load<u8>(patPtr + ((p + 2) as usize));
      if (ch >= c1 && ch <= c2) matched = true;
      p += 3;
    } else {
      if (ch == c1) matched = true;
      p += 1;
    }
  }
  return !matched if neg else matched;
}

@no_gc
function matchAtom(ch: u8, patPtr: usize, patLen: i32, pIdx: i32): bool {
  if (pIdx >= patLen) return false;
  let pc: u8 = load<u8>(patPtr + (pIdx as usize));
  if (pc == 91) { // '['
    return matchCharClass(ch, patPtr, patLen, pIdx);
  }
  if (pc == 92 && pIdx + 1 < patLen) { // '\'
    let esc: u8 = load<u8>(patPtr + ((pIdx + 1) as usize));
    if (esc == 100) return ch >= 48 && ch <= 57; // \d
    if (esc == 119) return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95; // \w
    return ch == esc;
  }
  if (pc == 46) return true; // '.'
  return ch == pc;
}

@no_gc
function atomSpanEnd(patPtr: usize, patLen: i32, pIdx: i32): i32 {
  if (pIdx >= patLen) return pIdx;
  let pc: u8 = load<u8>(patPtr + (pIdx as usize));
  if (pc == 91) {
    let p: i32 = pIdx + 1;
    while (p < patLen && load<u8>(patPtr + (p as usize)) != 93) p += 1;
    return p + 1 if p < patLen else p;
  }
  if (pc == 92 && pIdx + 1 < patLen) return pIdx + 2;
  return pIdx + 1;
}

@no_gc
function matchHere(tPtr: usize, tLen: i32, ti: i32, patPtr: usize, patLen: i32, pi: i32): bool {
  if (pi >= patLen) return true;
  if (load<u8>(patPtr + (pi as usize)) == 36 && pi + 1 == patLen) { // '$'
    return ti == tLen;
  }
  let atomEnd: i32 = atomSpanEnd(patPtr, patLen, pi);
  let quant: u8 = load<u8>(patPtr + (atomEnd as usize)) if atomEnd < patLen else (0u8);
  if (quant == 42 || quant == 63 || quant == 43) { // '*', '?', '+'
    let minRep: i32 = 1 if quant == 43 else 0;
    let maxRep: i32 = 1 if quant == 63 else (tLen - ti + 1);
    let rep: i32 = 0;
    let curTi: i32 = ti;
    while (rep < minRep) {
      if (curTi >= tLen) return false;
      if (!matchAtom(load<u8>(tPtr + (curTi as usize)), patPtr, patLen, pi)) return false;
      curTi += 1;
      rep += 1;
    }
    let greedyEnd: i32 = curTi;
    while (rep < maxRep && greedyEnd < tLen) {
      if (!matchAtom(load<u8>(tPtr + (greedyEnd as usize)), patPtr, patLen, pi)) break;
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
  if (!matchAtom(load<u8>(tPtr + (ti as usize)), patPtr, patLen, pi)) return false;
  return matchHere(tPtr, tLen, ti + 1, patPtr, patLen, atomEnd);
}

@no_gc
export function shaclMatchPattern(textPtr: usize, textLen: i32, patPtr: usize, patLen: i32): bool {
  if (patLen <= 0) return true;
  if (textPtr == 0 || patPtr == 0) return false;
  if (load<u8>(patPtr) == 94) { // '^'
    return matchHere(textPtr, textLen, 0, patPtr, patLen, 1);
  }
  for (let i: i32 = 0; i <= textLen; i += 1) {
    if (matchHere(textPtr, textLen, i, patPtr, patLen, 0)) return true;
  }
  return false;
}

@no_gc
function lexIsInteger(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return false;
  let i: i32 = 0;
  let first: u8 = load<u8>(p);
  if (first == 45 || first == 43) {
    i = 1;
    if (len == 1) return false;
  }
  while (i < len) {
    let ch: u8 = load<u8>(p + (i as usize));
    if (ch < 48 || ch > 57) return false;
    i += 1;
  }
  return true;
}

@no_gc
function lexIsDecimal(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return false;
  let i: i32 = 0;
  let first: u8 = load<u8>(p);
  if (first == 45 || first == 43) {
    i = 1;
    if (len == 1) return false;
  }
  let dots: i32 = 0;
  let digits: i32 = 0;
  while (i < len) {
    let ch: u8 = load<u8>(p + (i as usize));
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

@no_gc
function lexIsBoolean(p: usize, len: i32): bool {
  if (p == 0) return false;
  if (len == 4) {
    return load<u8>(p) == 116 && load<u8>(p + 1) == 114 && load<u8>(p + 2) == 117 && load<u8>(p + 3) == 101;
  }
  if (len == 5) {
    return load<u8>(p) == 102 && load<u8>(p + 1) == 97 && load<u8>(p + 2) == 108 && load<u8>(p + 3) == 115 && load<u8>(p + 4) == 101;
  }
  return false;
}

@no_gc
function lexParseF64(p: usize, len: i32, outOk: ptr<u8>): f64 {
  outOk[0] = 0u8;
  if (p == 0 || len <= 0) return 0.0;
  let i: i32 = 0;
  let neg: bool = false;
  let first: u8 = load<u8>(p);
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
    let ch: u8 = load<u8>(p + (i as usize));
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

@no_gc
function shaclContainsI32(arr: ptr<i32>, cnt: i32, val: i32): bool {
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (arr[i] == val) return true;
  }
  return false;
}

export struct ShaclValidator {
  onto: ptr<OntologyModel>;
  interner: ptr<StringInterner>;
  scratch: ptr<ScratchPool>;
  rdfTypeId: TermId;

  // SoA shapes storage
  shapeCount: i32;
  shapeCap: i32;
  shapeTargetClass: ptr<i32>;
  shapePath: ptr<i32>;
  shapeConstraint: ptr<i32>;
  shapeSeverity: ptr<i32>;
  shapeMinCount: ptr<i32>;
  shapeMaxCount: ptr<i32>;
  shapeDatatype: ptr<i32>;
  shapeClassId: ptr<i32>;
  shapeHasValueId: ptr<i32>;
  shapeOtherPath: ptr<i32>;
  shapeMinVal: ptr<f64>;
  shapeMaxVal: ptr<f64>;
  shapePatPtr: ptr<usize>;
  shapePatLen: ptr<i32>;
  shapeClosed: ptr<u8>;
  shapeIsSubOnly: ptr<u8>;
  shapeChildStart: ptr<i32>;
  shapeChildCount: ptr<i32>;

  // Logical child shape IDs pool
  childPool: ptr<i32>;
  childPoolLen: i32;
  childPoolCap: i32;

  // Closed-shape allowed path lists (per shape: start, len into allowedPool)
  allowedStart: ptr<i32>;
  allowedLen: ptr<i32>;
  allowedPool: ptr<i32>;
  allowedPoolLen: i32;
  allowedPoolCap: i32;

  // SoA RDF Triples (in addition to onto.dlPtr)
  tripleCount: i32;
  tripleCap: i32;
  tripleSubj: ptr<i32>;
  triplePred: ptr<i32>;
  tripleObj: ptr<i32>;
  tripleDt: ptr<i32>;
  tripleNum: ptr<f64>;
  tripleHasNum: ptr<u8>;
  tripleLexPtr: ptr<usize>;
  tripleLexLen: ptr<i32>;

  create(onto: ptr<OntologyModel>): ptr<ShaclValidator> {
    let v: ptr<ShaclValidator> = stdAlloc(sizeof(ShaclValidator) as i32) as ptr<ShaclValidator>;
    v.onto = onto;
    v.interner = stringInternerNew(0, 128, 4096) as ptr<StringInterner>;
    v.scratch = scratchPoolNew(8192);
    v.shapeCap = 64;
    v.shapeCount = 0;
    v.shapeTargetClass = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapePath = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeConstraint = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeSeverity = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeMinCount = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeMaxCount = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeDatatype = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeClassId = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeHasValueId = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeOtherPath = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeMinVal = stdAlloc(v.shapeCap * 8) as ptr<f64>;
    v.shapeMaxVal = stdAlloc(v.shapeCap * 8) as ptr<f64>;
    v.shapePatPtr = stdAlloc(v.shapeCap * 8) as ptr<usize>;
    v.shapePatLen = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeClosed = stdAlloc(v.shapeCap) as ptr<u8>;
    v.shapeIsSubOnly = stdAlloc(v.shapeCap) as ptr<u8>;
    v.shapeChildStart = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.shapeChildCount = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.allowedStart = stdAlloc(v.shapeCap * 4) as ptr<i32>;
    v.allowedLen = stdAlloc(v.shapeCap * 4) as ptr<i32>;

    v.childPoolCap = 128;
    v.childPoolLen = 0;
    v.childPool = stdAlloc(v.childPoolCap * 4) as ptr<i32>;

    v.allowedPoolCap = 256;
    v.allowedPoolLen = 0;
    v.allowedPool = stdAlloc(v.allowedPoolCap * 4) as ptr<i32>;

    v.tripleCap = 256;
    v.tripleCount = 0;
    v.tripleSubj = stdAlloc(v.tripleCap * 4) as ptr<i32>;
    v.triplePred = stdAlloc(v.tripleCap * 4) as ptr<i32>;
    v.tripleObj = stdAlloc(v.tripleCap * 4) as ptr<i32>;
    v.tripleDt = stdAlloc(v.tripleCap * 4) as ptr<i32>;
    v.tripleNum = stdAlloc(v.tripleCap * 8) as ptr<f64>;
    v.tripleHasNum = stdAlloc(v.tripleCap) as ptr<u8>;
    v.tripleLexPtr = stdAlloc(v.tripleCap * 8) as ptr<usize>;
    v.tripleLexLen = stdAlloc(v.tripleCap * 4) as ptr<i32>;

    v.rdfTypeId = v.intern("rdf:type" as usize, 8);
    return v;
  }

  intern(namePtr: usize, nameLen: i32): TermId {
    if ((this.onto as usize) != 0) {
      return ontoIntern(this.onto as usize, namePtr, nameLen) as TermId;
    }
    let raw: i32 = stringInternerIntern(this.interner as usize, namePtr, nameLen);
    return (raw + 1 if raw >= 0 else 0) as TermId;
  }

  termPtr(id: TermId): usize {
    let rawId: i32 = id as i32;
    if (rawId <= 0) return 0;
    if ((this.onto as usize) != 0) {
      if (rawId > this.onto.symCount) return 0;
      return load<i64>(this.onto.symPtrs + ((rawId * 8) as usize)) as usize;
    }
    return stringInternerPtr(this.interner as usize, rawId - 1);
  }

  termLen(id: TermId): i32 {
    let rawId: i32 = id as i32;
    if (rawId <= 0) return 0;
    if ((this.onto as usize) != 0) {
      if (rawId > this.onto.symCount) return 0;
      return load<i32>(this.onto.symLens + ((rawId * 4) as usize));
    }
    return stringInternerLen(this.interner as usize, rawId - 1);
  }

  ensureShapeCap(): void {
    if (this.shapeCount < this.shapeCap) return;
    let nc: i32 = this.shapeCap * 2;
    let nTc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nPa: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSe: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMx: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nDt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nHv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nOp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nXv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nPp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
    let nPl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCd: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nSo: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nCs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nAs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nAl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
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

  ensureTripleCap(): void {
    if (this.tripleCount < this.tripleCap) return;
    let nc: i32 = this.tripleCap * 2;
    let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nD: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nN: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nH: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nLp: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
    let nLl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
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

  addTriple(subj: TermId, pred: TermId, obj: TermId): void {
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

  addDataTriple(
    subj: TermId,
    pred: TermId,
    lexPtr: usize,
    lexLen: i32,
    datatype: ShaclDatatype,
    numVal: f64,
    hasNum: bool
  ): void {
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

  addShape(shape: ptr<ShaclShape>): ShapeId {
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

  addMinCount(
    targetClass: TermId,
    path: TermId,
    minCount: i32,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, ShaclConstraint.MinCount);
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
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, ShaclConstraint.MaxCount);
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
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, ShaclConstraint.Datatype);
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
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, ShaclConstraint.Pattern);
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
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, constraint);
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
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, ShaclConstraint.ClassConstraint);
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
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, ShaclConstraint.HasValue);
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
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, kind);
    s.otherPath = otherPath;
    s.severity = severity;
    return this.addShape(s);
  }

  addClosed(
    targetClass: TermId,
    allowedPathsPtr: ptr<i32>,
    allowedCount: i32,
    severity: ShaclSeverity
  ): ShapeId {
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, 0 as TermId, ShaclConstraint.Closed);
    s.closed = true;
    s.severity = severity;
    let sid: ShapeId = this.addShape(s);
    let idx: i32 = sid as i32;
    if (this.allowedPoolLen + allowedCount > this.allowedPoolCap) {
      let nc: i32 = (this.allowedPoolCap + allowedCount) * 2;
      let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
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

  addLogicalShape(
    targetClass: TermId,
    path: TermId,
    kind: ShaclConstraint,
    childShapeIds: ptr<i32>,
    childCount: i32,
    severity: ShaclSeverity
  ): ShapeId {
    if (this.childPoolLen + childCount > this.childPoolCap) {
      let nc: i32 = (this.childPoolCap + childCount) * 2;
      let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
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
    let s: ptr<ShaclShape> = ShaclShape.create(targetClass, path, kind);
    s.childStart = start;
    s.childCount = childCount;
    s.severity = severity;
    return this.addShape(s);
  }

  isInstanceOf(indId: i32, clsId: i32): bool {
    if (indId <= 0 || clsId <= 0) return false;
    if ((this.onto as usize) != 0) {
      let dl: DatalogEngine = (this.onto.dlPtr as DatalogEngine);
      for (let i: i32 = 0; i < dl.factCount; i += 1) {
        let f: DlFact = ((dl.factsPtr + ((i * 32) as usize)) as DlFact);
        if (f.pred == this.onto.isAPredId && f.arg1 == indId && f.arg2 > 0) {
          if (f.arg2 == clsId || ontoIsSubtype(this.onto as usize, f.arg2, clsId)) return true;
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

  collectPropertyValues(
    focusNode: i32,
    path: i32,
    outObjs: ptr<i32>,
    outDts: ptr<i32>,
    outNums: ptr<f64>,
    outHasNum: ptr<u8>,
    outLexPtr: ptr<usize>,
    outLexLen: ptr<i32>,
    maxOut: i32
  ): i32 {
    let cnt: i32 = 0;
    let okFlag: u8 = 0u8;
    if ((this.onto as usize) != 0) {
      let dl: DatalogEngine = (this.onto.dlPtr as DatalogEngine);
      let wantType: bool = path == (this.rdfTypeId as i32);
      for (let i: i32 = 0; i < dl.factCount && cnt < maxOut; i += 1) {
        let f: DlFact = ((dl.factsPtr + ((i * 32) as usize)) as DlFact);
        if (f.pred <= 0 || f.arg1 != focusNode || f.arg2 <= 0) continue;
        let hit: bool = (wantType && f.pred == this.onto.isAPredId) || (!wantType && f.pred == path);
        if (hit) {
          outObjs[cnt] = f.arg2;
          outDts[cnt] = ShaclDatatype.XsdIri as i32;
          let lp: usize = this.termPtr(f.arg2 as TermId);
          let ll: i32 = this.termLen(f.arg2 as TermId);
          outLexPtr[cnt] = lp;
          outLexLen[cnt] = ll;
          let num: f64 = lexParseF64(lp, ll, (&outHasNum[cnt]) as ptr<u8>);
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
          let num: f64 = lexParseF64(this.tripleLexPtr[i], this.tripleLexLen[i], (&outHasNum[cnt]) as ptr<u8>);
          outNums[cnt] = num;
        }
        cnt += 1;
      }
    }
    return cnt;
  }

  checkDatatypeValue(
    dt: ShaclDatatype,
    obsDt: i32,
    lexPtr: usize,
    lexLen: i32
  ): bool {
    let ok: bool = true;
    switch (dt) {
      Any => { ok = true; },
      XsdString => { ok = lexLen >= 0; },
      XsdInteger => { ok = obsDt == (ShaclDatatype.XsdInteger as i32) || lexIsInteger(lexPtr, lexLen); },
      XsdDecimal => {
        ok = obsDt == (ShaclDatatype.XsdDecimal as i32) || obsDt == (ShaclDatatype.XsdInteger as i32) || lexIsDecimal(lexPtr, lexLen);
      },
      XsdBoolean => { ok = obsDt == (ShaclDatatype.XsdBoolean as i32) || lexIsBoolean(lexPtr, lexLen); },
      XsdIri => { ok = obsDt == (ShaclDatatype.XsdIri as i32); },
    }
    return ok;
  }

  evalShapeOnNode(
    shapeIdx: i32,
    focusNode: i32,
    report: ptr<ValidationReport>,
    recordViolations: bool,
    scope: ScratchScope
  ): bool {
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
          let f: DlFact = ((dl.factsPtr + ((i * 32) as usize)) as DlFact);
          if (f.pred <= 0 || f.arg1 != focusNode || f.arg2 <= 0) continue;
          if (f.pred == this.onto.isAPredId || f.pred == (this.rdfTypeId as i32)) continue;
          let allowed: bool = false;
          for (let k: i32 = 0; k < aLen; k += 1) {
            if (this.allowedPool[aStart + k] == f.pred) {
              allowed = true;
              break;
            }
          }
          if (!allowed) {
            valid = false;
            if (recordViolations) {
              report.record(focusNode, f.pred, ShaclConstraint.Closed, sev, 1, 0, 0.0, 0.0);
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

    let objs: ptr<i32> = scope.allocI32(maxVals);
    let dts: ptr<i32> = scope.allocI32(maxVals);
    let nums: ptr<f64> = scope.allocF64(maxVals);
    let hasNum: ptr<u8> = scope.allocU8(maxVals);
    let lexPtrs: ptr<usize> = scope.allocBytes(maxVals * 8) as ptr<usize>;
    let lexLens: ptr<i32> = scope.allocI32(maxVals);
    let cnt: i32 = this.collectPropertyValues(focusNode, path, objs, dts, nums, hasNum, lexPtrs, lexLens, maxVals);

    let valid: bool = true;
    switch (cons) {
      MinCount => {
        let mc: i32 = this.shapeMinCount[shapeIdx];
        if (cnt < mc) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.MinCount, sev, cnt, mc, 0.0, 0.0);
        }
      },
      MaxCount => {
        let xc: i32 = this.shapeMaxCount[shapeIdx];
        if (cnt > xc) {
          valid = false;
          if (recordViolations) report.record(focusNode, path, ShaclConstraint.MaxCount, sev, cnt, xc, 0.0, 0.0);
        }
      },
      HasValue => {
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
      },
      Datatype => {
        let dt: ShaclDatatype = this.shapeDatatype[shapeIdx] as ShaclDatatype;
        for (let i: i32 = 0; i < cnt; i += 1) {
          if (!this.checkDatatypeValue(dt, dts[i], lexPtrs[i], lexLens[i])) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.Datatype, sev, dts[i], dt as i32, 0.0, 0.0);
          }
        }
      },
      Pattern => {
        let pp: usize = this.shapePatPtr[shapeIdx];
        let pl: i32 = this.shapePatLen[shapeIdx];
        for (let i: i32 = 0; i < cnt; i += 1) {
          if (!shaclMatchPattern(lexPtrs[i], lexLens[i], pp, pl)) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.Pattern, sev, i, 0, 0.0, 0.0);
          }
        }
      },
      ClassConstraint => {
        let cid: i32 = this.shapeClassId[shapeIdx];
        for (let i: i32 = 0; i < cnt; i += 1) {
          if (!this.isInstanceOf(objs[i], cid)) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.ClassConstraint, sev, objs[i], cid, 0.0, 0.0);
          }
        }
      },
      MinInclusive => {
        let mn: f64 = this.shapeMinVal[shapeIdx];
        for (let i: i32 = 0; i < cnt; i += 1) {
          if (hasNum[i] != (0u8) && nums[i] < mn) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.MinInclusive, sev, 1, 0, nums[i], mn);
          }
        }
      },
      MaxInclusive => {
        let mx: f64 = this.shapeMaxVal[shapeIdx];
        for (let i: i32 = 0; i < cnt; i += 1) {
          if (hasNum[i] != (0u8) && nums[i] > mx) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.MaxInclusive, sev, 1, 0, nums[i], mx);
          }
        }
      },
      MinExclusive => {
        let mn: f64 = this.shapeMinVal[shapeIdx];
        for (let i: i32 = 0; i < cnt; i += 1) {
          if (hasNum[i] != (0u8) && nums[i] <= mn) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.MinExclusive, sev, 1, 0, nums[i], mn);
          }
        }
      },
      MaxExclusive => {
        let mx: f64 = this.shapeMaxVal[shapeIdx];
        for (let i: i32 = 0; i < cnt; i += 1) {
          if (hasNum[i] != (0u8) && nums[i] >= mx) {
            valid = false;
            if (recordViolations) report.record(focusNode, path, ShaclConstraint.MaxExclusive, sev, 1, 0, nums[i], mx);
          }
        }
      },
      LessThan => {
        let oPath: i32 = this.shapeOtherPath[shapeIdx];
        let oObjs: ptr<i32> = scope.allocI32(maxVals);
        let oDts: ptr<i32> = scope.allocI32(maxVals);
        let oNums: ptr<f64> = scope.allocF64(maxVals);
        let oHas: ptr<u8> = scope.allocU8(maxVals);
        let oLp: ptr<usize> = scope.allocBytes(maxVals * 8) as ptr<usize>;
        let oLl: ptr<i32> = scope.allocI32(maxVals);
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
      },
      LessThanOrEquals => {
        let oPath: i32 = this.shapeOtherPath[shapeIdx];
        let oObjs: ptr<i32> = scope.allocI32(maxVals);
        let oDts: ptr<i32> = scope.allocI32(maxVals);
        let oNums: ptr<f64> = scope.allocF64(maxVals);
        let oHas: ptr<u8> = scope.allocU8(maxVals);
        let oLp: ptr<usize> = scope.allocBytes(maxVals * 8) as ptr<usize>;
        let oLl: ptr<i32> = scope.allocI32(maxVals);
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
      },
      _ => {},
    }
    return valid;
  }

  validateFocus(focusFilter: ptr<i32>, filterCount: i32): ptr<ValidationReport> {
    let report: ptr<ValidationReport> = ValidationReport.create(32);
    if ((this.onto as usize) != 0 && this.onto.reasonerPtr != 0) {
      taxComputeIntervals((this.onto.reasonerPtr as TypeReasoner).taxPtr);
    }
    let sc: ScratchScope = scratchScope(this.scratch);
    with (sc) {
      let maxCand: i32 = 512;
      let candidates: ptr<i32> = sc.allocI32(maxCand);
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
            let f: DlFact = ((dl.factsPtr + ((i * 32) as usize)) as DlFact);
            if (f.pred == this.onto.isAPredId && f.arg1 > 0) {
              if (!shaclContainsI32(candidates, candCount, f.arg1)) {
                candidates[candCount] = f.arg1;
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
    }
    return report;
  }

  validate(): ptr<ValidationReport> {
    return this.validateFocus(0 as ptr<i32>, 0);
  }
}

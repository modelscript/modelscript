// SPDX-License-Identifier: AGPL-3.0-or-later
// Compact self-contained verification engines for @modelscript/std/knowledge:
// Octagon abstract domain, DPLL SAT solver, and Stratified Semi-Naive Datalog with PosBool provenance.
// Stage-0 compatible (no generics, class records, strictly unsafe-audited).
import { knAlloc, knAllocI32, knAllocI64, knCopy, knLoadI32, knLoadI64, knStoreI32, knStoreI64 } from "./support";

// =============================================================================
// 1. Octagon Abstract Domain (+/- x_i +/- x_j <= c) with Strong Closure
// =============================================================================

export const OCT_INF: i32 = 1000000000;

export class Octagon {
  numVars: i32;
  dim: i32;
  matPtr: usize;

  addConstraint(i: i32, j: i32, c: i32): void {
    unsafe {
      octAddConstraint(this as usize, i, j, c);
    }
  }

  addUpper(v: i32, c: i32): void {
    unsafe {
      octAddUpper(this as usize, v, c);
    }
  }

  addLower(v: i32, c: i32): void {
    unsafe {
      octAddLower(this as usize, v, c);
    }
  }

  addDiff(v: i32, u: i32, c: i32): void {
    unsafe {
      octAddDiff(this as usize, v, u, c);
    }
  }

  close(): bool {
    unsafe {
      return octClose(this as usize);
    }
  }

  get(i: i32, j: i32): i32 {
    unsafe {
      return octGet(this as usize, i, j);
    }
  }

  upperBound(v: i32): i32 {
    unsafe {
      return octUpperBound(this as usize, v);
    }
  }

  joinWith(other: Octagon): Octagon {
    unsafe {
      return octJoin(this as usize, other as usize) as Octagon;
    }
  }

  widen(next: Octagon): Octagon {
    unsafe {
      return octWiden(this as usize, next as usize) as Octagon;
    }
  }
}

export function octNew(numVars: i32): usize {
  let nv: i32 = numVars if numVars > 0 else 1;
  let dim: i32 = nv * 2;
  let o = new Octagon();
  o.numVars = nv;
  o.dim = dim;
  let m: i32* = knAllocI32(dim * dim);
  unsafe {
    o.matPtr = m as usize;
    for (let i: i32 = 0; i < dim; i += 1) {
      for (let j: i32 = 0; j < dim; j += 1) {
        m[i * dim + j] = 0 if i == j else OCT_INF;
      }
    }
    return o as usize;
  }
}

export function octAddConstraint(octPtr: usize, i: i32, j: i32, c: i32): void {
  if (octPtr == 0) return;
  unsafe {
    let o = octPtr as Octagon;
    if (i < 0 || j < 0 || i >= o.dim || j >= o.dim) return;
    let m = o.matPtr as i32*;
    let idx1: i32 = i * o.dim + j;
    if (c < m[idx1]) m[idx1] = c;
    let bi: i32 = j ^ 1;
    let bj: i32 = i ^ 1;
    let idx2: i32 = bi * o.dim + bj;
    if (c < m[idx2]) m[idx2] = c;
  }
}

// x_v <= c  =>  +x_v - (-x_v) <= 2*c
export function octAddUpper(octPtr: usize, v: i32, c: i32): void {
  octAddConstraint(octPtr, v * 2 + 1, v * 2, c * 2);
}

// x_v >= c  =>  -x_v - (+x_v) <= -2*c
export function octAddLower(octPtr: usize, v: i32, c: i32): void {
  octAddConstraint(octPtr, v * 2, v * 2 + 1, -2 * c);
}

// x_v - x_u <= c
export function octAddDiff(octPtr: usize, v: i32, u: i32, c: i32): void {
  octAddConstraint(octPtr, u * 2, v * 2, c);
}

function octFloorDiv2(val: i32): i32 {
  return (val / 2) if val >= 0 else ((val - 1) / 2);
}

export function octClose(octPtr: usize): bool {
  if (octPtr == 0) return false;
  unsafe {
    let o = octPtr as Octagon;
    let dim: i32 = o.dim;
    let m = o.matPtr as i32*;
    let halfInf: i32 = OCT_INF / 2;

    for (let k: i32 = 0; k < dim; k += 1) {
      for (let i: i32 = 0; i < dim; i += 1) {
        let mik: i32 = m[i * dim + k];
        if (mik >= halfInf) continue;
        for (let j: i32 = 0; j < dim; j += 1) {
          let mkj: i32 = m[k * dim + j];
          if (mkj >= halfInf) continue;
          let cand: i32 = mik + mkj;
          let idx: i32 = i * dim + j;
          if (cand < m[idx]) m[idx] = cand;
        }
      }
    }

    for (let i: i32 = 0; i < dim; i += 1) {
      let bi: i32 = m[i * dim + (i ^ 1)];
      if (bi >= halfInf) continue;
      for (let j: i32 = 0; j < dim; j += 1) {
        let bj: i32 = m[(j ^ 1) * dim + j];
        if (bj >= halfInf) continue;
        let tightened: i32 = octFloorDiv2(bi + bj);
        let idx: i32 = i * dim + j;
        if (tightened < m[idx]) m[idx] = tightened;
      }
    }

    for (let i: i32 = 0; i < dim; i += 1) {
      if (m[i * dim + i] < 0) return false;
    }
    return true;
  }
}

export function octGet(octPtr: usize, i: i32, j: i32): i32 {
  if (octPtr == 0) return OCT_INF;
  unsafe {
    let o = octPtr as Octagon;
    if (i < 0 || j < 0 || i >= o.dim || j >= o.dim) return OCT_INF;
    let m = o.matPtr as i32*;
    return m[i * o.dim + j];
  }
}

export function octUpperBound(octPtr: usize, v: i32): i32 {
  let raw: i32 = octGet(octPtr, v * 2 + 1, v * 2);
  if (raw >= OCT_INF / 2) return OCT_INF;
  return octFloorDiv2(raw);
}

export function octJoin(aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0) return bPtr;
  if (bPtr == 0) return aPtr;
  unsafe {
    let a = aPtr as Octagon;
    let b = bPtr as Octagon;
    let nv: i32 = a.numVars if a.numVars > b.numVars else b.numVars;
    let resPtr: usize = octNew(nv);
    let res = resPtr as Octagon;
    let rDim: i32 = res.dim;
    let rm = res.matPtr as i32*;
    let am = a.matPtr as i32*;
    let bm = b.matPtr as i32*;
    for (let i: i32 = 0; i < rDim; i += 1) {
      for (let j: i32 = 0; j < rDim; j += 1) {
        let va: i32 = am[i * a.dim + j] if (i < a.dim && j < a.dim) else (0 if i == j else OCT_INF);
        let vb: i32 = bm[i * b.dim + j] if (i < b.dim && j < b.dim) else (0 if i == j else OCT_INF);
        let mx: i32 = va if va > vb else vb;
        if (mx >= OCT_INF / 2) mx = OCT_INF;
        rm[i * rDim + j] = 0 if i == j else mx;
      }
    }
    return resPtr;
  }
}

export function octWiden(prevPtr: usize, nextPtr: usize): usize {
  if (prevPtr == 0) return nextPtr;
  if (nextPtr == 0) return prevPtr;
  unsafe {
    let a = prevPtr as Octagon;
    let b = nextPtr as Octagon;
    let nv: i32 = a.numVars if a.numVars > b.numVars else b.numVars;
    let resPtr: usize = octNew(nv);
    let res = resPtr as Octagon;
    let rDim: i32 = res.dim;
    let rm = res.matPtr as i32*;
    let am = a.matPtr as i32*;
    let bm = b.matPtr as i32*;
    for (let i: i32 = 0; i < rDim; i += 1) {
      for (let j: i32 = 0; j < rDim; j += 1) {
        let va: i32 = am[i * a.dim + j] if (i < a.dim && j < a.dim) else (0 if i == j else OCT_INF);
        let vb: i32 = bm[i * b.dim + j] if (i < b.dim && j < b.dim) else (0 if i == j else OCT_INF);
        let w: i32 = va if vb <= va else OCT_INF;
        rm[i * rDim + j] = 0 if i == j else w;
      }
    }
    return resPtr;
  }
}

// =============================================================================
// 2. DPLL SAT Solver with Unit Propagation & Backtracking
// =============================================================================

export enum SatResult {
  Unsat = 0,
  Sat = 1,
  Unknown = 2,
}

export enum TriState {
  Unassigned = 0,
  True = 1,
  False = -1,
}

export class SatSolver {
  numVars: i32;
  clauseCap: i32;
  clauseCount: i32;
  clausesPtr: usize;
  clauseLensPtr: usize;
  assignPtr: usize;

  addClause(litsPtr: i32*, len: i32): bool {
    unsafe {
      return satAddClause(this as usize, litsPtr, len);
    }
  }

  solve(): SatResult {
    unsafe {
      let r: i32 = satSolve(this as usize);
      return (1 if r == 1 else 0) as SatResult;
    }
  }

  value(varId: i32): TriState {
    unsafe {
      let v: i32 = satModelVal(this as usize, varId);
      if (v == 1) return 1 as TriState;
      if (v == -1) return (-1) as TriState;
      return 0 as TriState;
    }
  }
}

export function satNew(numVars: i32): usize {
  let nv: i32 = numVars if numVars > 0 else 1;
  let s = new SatSolver();
  s.numVars = nv;
  s.clauseCap = 128;
  s.clauseCount = 0;
  let cp: i64* = knAllocI64(s.clauseCap);
  let lp: i32* = knAllocI32(s.clauseCap);
  let ap: i32* = knAllocI32(nv + 2);
  unsafe {
    s.clausesPtr = cp as usize;
    s.clauseLensPtr = lp as usize;
    s.assignPtr = ap as usize;
    return s as usize;
  }
}

export function satAddClause(sPtr: usize, litsPtr: i32*, len: i32): bool {
  if (sPtr == 0 || len <= 0) return false;
  unsafe {
    let s = sPtr as SatSolver;
    if (s.clauseCount >= s.clauseCap) {
      let newCap: i32 = s.clauseCap * 2;
      let newCP: i64* = knAllocI64(newCap);
      let newLP: i32* = knAllocI32(newCap);
      knCopy(newCP as usize, s.clausesPtr, s.clauseCount * 8);
      knCopy(newLP as usize, s.clauseLensPtr, s.clauseCount * 4);
      s.clausesPtr = newCP as usize;
      s.clauseLensPtr = newLP as usize;
      s.clauseCap = newCap;
    }
    let dst: i32* = knAllocI32(len);
    for (let i: i32 = 0; i < len; i += 1) {
      dst[i] = litsPtr[i];
    }
    let lArr = s.clauseLensPtr as i32*;
    let cArr = s.clausesPtr as i64*;
    cArr[s.clauseCount] = (dst as usize) as i64;
    lArr[s.clauseCount] = len;
    s.clauseCount += 1;
    return true;
  }
}

function unitPropagate(s: SatSolver): bool {
  unsafe {
    let lens = s.clauseLensPtr as i32*;
    let cArr = s.clausesPtr as i64*;
    let assign = s.assignPtr as i32*;
    let changed: i32 = 1;

    while (changed != 0) {
      changed = 0;
      for (let ci: i32 = 0; ci < s.clauseCount; ci += 1) {
        let lits = (cArr[ci] as usize) as i32*;
        let clen: i32 = lens[ci];
        let satisfied: i32 = 0;
        let unassignedCnt: i32 = 0;
        let unitLit: i32 = 0;

        for (let li: i32 = 0; li < clen; li += 1) {
          let lit: i32 = lits[li];
          let v: i32 = lit if lit >= 0 else -lit;
          if (v < 1 || v > s.numVars) continue;
          let av: i32 = assign[v];
          if (av == 0) {
            unassignedCnt += 1;
            unitLit = lit;
          } else if ((lit > 0 && av == 1) || (lit < 0 && av == -1)) {
            satisfied = 1;
            break;
          }
        }

        if (satisfied != 0) continue;
        if (unassignedCnt == 0) return false;
        if (unassignedCnt == 1) {
          let uv: i32 = unitLit if unitLit >= 0 else -unitLit;
          assign[uv] = 1 if unitLit > 0 else -1;
          changed = 1;
        }
      }
    }
    return true;
  }
}

function dpllSolve(s: SatSolver): i32 {
  let ok: bool = unitPropagate(s);
  if (!ok) return 0;
  unsafe {
    let assign = s.assignPtr as i32*;
    let pick: i32 = 0;
    for (let v: i32 = 1; v <= s.numVars; v += 1) {
      if (assign[v] == 0) {
        pick = v;
        break;
      }
    }
    if (pick == 0) return 1;

    let snap: i32* = knAllocI32(s.numVars + 2);
    for (let v: i32 = 0; v <= s.numVars; v += 1) snap[v] = assign[v];

    assign[pick] = 1;
    let r1: i32 = dpllSolve(s);
    if (r1 == 1) return 1;

    for (let v: i32 = 0; v <= s.numVars; v += 1) assign[v] = snap[v];
    assign[pick] = -1;
    let r2: i32 = dpllSolve(s);
    if (r2 == 1) return 1;

    for (let v: i32 = 0; v <= s.numVars; v += 1) assign[v] = snap[v];
    return 0;
  }
}

export function satSolve(sPtr: usize): i32 {
  if (sPtr == 0) return 0;
  unsafe {
    let s = sPtr as SatSolver;
    let assign = s.assignPtr as i32*;
    for (let v: i32 = 0; v <= s.numVars; v += 1) assign[v] = 0;
    return dpllSolve(s);
  }
}

export function satModelVal(sPtr: usize, varId: i32): i32 {
  if (sPtr == 0) return 0;
  unsafe {
    let s = sPtr as SatSolver;
    if (varId < 1 || varId > s.numVars) return 0;
    let assign = s.assignPtr as i32*;
    return assign[varId];
  }
}

// =============================================================================
// 3. Stratified Semi-Naive Datalog Engine with PosBool Provenance
// =============================================================================

export const DL_RULE_JOIN: i32 = 0;
export const DL_RULE_NEG: i32 = 1;
export const DL_MAX_PREDS: i32 = 256;
export const DL_MAX_ITERS: i32 = 1024;

// Fact binary layout (32 bytes = 8 * i32):
// [0] pred, [1] arg1, [2] arg2, [3] arg3, [4] prov, [5] genIter, [6] predNext, [7] pad
const DL_FACT_BYTES: i32 = 32;
// Rule binary layout (52 bytes = 13 * i32):
// [0] kind, [1] stratum, [2] headPred, [3] b1Pred, [4] b2Pred,
// [5] join1Slot1, [6] join1Slot2, [7] join2Slot1, [8] join2Slot2,
// [9] h1Src, [10] h2Src, [11] h3Src, [12] pad
const DL_RULE_BYTES: i32 = 52;

export class DlFact {
  pred: i32;
  arg1: i32;
  arg2: i32;
  arg3: i32;
  prov: i32;
  genIter: i32;
  predNext: i32;
  pad: i32;
}

export class DlRule {
  kind: i32;
  stratum: i32;
  headPred: i32;
  b1Pred: i32;
  b2Pred: i32;
  join1Slot1: i32;
  join1Slot2: i32;
  join2Slot1: i32;
  join2Slot2: i32;
  h1Src: i32;
  h2Src: i32;
  h3Src: i32;
  pad: i32;
}

export enum DatalogStatus {
  Fixpoint = 0,
  Derived = 1,
  CapacityFull = -1,
  Invalid = -2,
}

export class DatalogEngine {
  factsPtr: usize;
  factCount: i32;
  factCap: i32;
  hashPtr: usize;
  hashMask: i32;
  predHeadPtr: usize;
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  maxStratum: i32;
  curIter: i32;

  addFact(pred: i32, a1: i32, a2: i32, a3: i32, prov: i32): i32 {
    unsafe {
      return dlAddFact(this as usize, pred, a1, a2, a3, prov);
    }
  }

  findFact(pred: i32, a1: i32, a2: i32, a3: i32): i32 {
    unsafe {
      return dlFindFact(this as usize, pred, a1, a2, a3);
    }
  }

  factProv(factIdx: i32): i32 {
    unsafe {
      return dlFactProv(this as usize, factIdx);
    }
  }

  factCountLive(): i32 {
    unsafe {
      return dlFactCount(this as usize);
    }
  }

  retractToken(tokenId: i32): i32 {
    unsafe {
      return dlRetractToken(this as usize, tokenId);
    }
  }

  evalFixedPoint(): i32 {
    unsafe {
      return dlEvalFixedPoint(this as usize);
    }
  }
}

function dlNextPow2(v: i32): i32 {
  let p: i32 = 64;
  while (p < v && p < 1048576) {
    p = p * 2;
  }
  return p;
}

function dlHash(pred: i32, a1: i32, a2: i32, a3: i32): i32 {
  let h: i32 = (pred * 73856093) ^ (a1 * 19349663) ^ (a2 * 83492791) ^ (a3 * 297121507);
  return h & 0x7fffffff;
}

function dlFactSlot(db: DatalogEngine, idx: i32): i32* {
  unsafe {
    return (db.factsPtr + ((idx * DL_FACT_BYTES) as usize)) as i32*;
  }
}

function dlRuleSlot(db: DatalogEngine, idx: i32): i32* {
  unsafe {
    return (db.rulesPtr + ((idx * DL_RULE_BYTES) as usize)) as i32*;
  }
}

export function dlNew(maxFacts: i32, maxRules: i32): usize {
  let fc: i32 = maxFacts if maxFacts > 16 else 256;
  let rc: i32 = maxRules if maxRules > 8 else 64;
  let hCap: i32 = dlNextPow2(fc * 2);

  let db = new DatalogEngine();
  db.factCap = fc;
  db.factCount = 0;
  db.factsPtr = knAlloc(fc * DL_FACT_BYTES);

  db.hashMask = hCap - 1;
  db.hashPtr = knAlloc(hCap * 4);
  db.predHeadPtr = knAlloc(DL_MAX_PREDS * 4);

  db.ruleCap = rc;
  db.ruleCount = 0;
  db.rulesPtr = knAlloc(rc * DL_RULE_BYTES);
  db.maxStratum = 0;
  db.curIter = 0;
  unsafe {
    return db as usize;
  }
}

export function dlFindFact(dbPtr: usize, pred: i32, a1: i32, a2: i32, a3: i32): i32 {
  if (dbPtr == 0 || pred <= 0) return -1;
  unsafe {
    let db = dbPtr as DatalogEngine;
    let hArr = db.hashPtr as i32*;
    let slot: i32 = dlHash(pred, a1, a2, a3) & db.hashMask;
    let guard: i32 = 0;
    let cap: i32 = db.hashMask + 1;
    while (guard < cap) {
      let entry: i32 = hArr[slot];
      if (entry == 0) return -1;
      let fIdx: i32 = entry - 1;
      let f = dlFactSlot(db, fIdx);
      if (f[0] == pred && f[1] == a1 && f[2] == a2 && f[3] == a3) {
        return fIdx;
      }
      slot = (slot + 1) & db.hashMask;
      guard += 1;
    }
    return -1;
  }
}

function dlInsertInternal(
  dbPtr: usize,
  pred: i32,
  a1: i32,
  a2: i32,
  a3: i32,
  prov: i32,
  iterTag: i32,
  outDelta: i32*
): i32 {
  if (dbPtr == 0 || pred <= 0) return -1;
  unsafe {
    let db = dbPtr as DatalogEngine;
    let existing: i32 = dlFindFact(dbPtr, pred, a1, a2, a3);
    if (existing >= 0) {
      let ef = dlFactSlot(db, existing);
      let merged: i32 = ef[4] | prov;
      if (merged != ef[4]) {
        ef[4] = merged;
        ef[5] = iterTag;
        if ((outDelta as usize) != 0) outDelta[0] = 1;
      } else if ((outDelta as usize) != 0) {
        outDelta[0] = 0;
      }
      return existing;
    }

    if (db.factCount >= db.factCap) {
      if ((outDelta as usize) != 0) outDelta[0] = 0;
      return -1;
    }

    let fIdx: i32 = db.factCount;
    db.factCount += 1;
    let f = dlFactSlot(db, fIdx);
    f[0] = pred;
    f[1] = a1;
    f[2] = a2;
    f[3] = a3;
    f[4] = prov;
    f[5] = iterTag;

    let pHead = db.predHeadPtr as i32*;
    let pSlot: i32 = pred & (DL_MAX_PREDS - 1);
    f[6] = pHead[pSlot];
    pHead[pSlot] = fIdx + 1;

    let hArr = db.hashPtr as i32*;
    let hSlot: i32 = dlHash(pred, a1, a2, a3) & db.hashMask;
    let cap: i32 = db.hashMask + 1;
    let guard: i32 = 0;
    while (guard < cap) {
      if (hArr[hSlot] == 0) {
        hArr[hSlot] = fIdx + 1;
        break;
      }
      hSlot = (hSlot + 1) & db.hashMask;
      guard += 1;
    }

    if ((outDelta as usize) != 0) outDelta[0] = 1;
    return fIdx;
  }
}

export function dlAddFact(dbPtr: usize, pred: i32, a1: i32, a2: i32, a3: i32, prov: i32): i32 {
  if (dbPtr == 0) return -1;
  let p: i32 = prov if prov != 0 else 1;
  unsafe {
    let db = dbPtr as DatalogEngine;
    return dlInsertInternal(dbPtr, pred, a1, a2, a3, p, db.curIter, 0 as i32*);
  }
}

export function dlFactProv(dbPtr: usize, factIdx: i32): i32 {
  if (dbPtr == 0 || factIdx < 0) return 0;
  unsafe {
    let db = dbPtr as DatalogEngine;
    if (factIdx >= db.factCount) return 0;
    let f = dlFactSlot(db, factIdx);
    if (f[0] <= 0) return 0;
    return f[4];
  }
}

export function dlFactCount(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  unsafe {
    let db = dbPtr as DatalogEngine;
    let live: i32 = 0;
    for (let i: i32 = 0; i < db.factCount; i += 1) {
      let f = dlFactSlot(db, i);
      if (f[0] > 0) live += 1;
    }
    return live;
  }
}

export function dlFactField(dbPtr: usize, factIdx: i32, fieldIdx: i32): i32 {
  if (dbPtr == 0 || factIdx < 0 || fieldIdx < 0 || fieldIdx >= 8) return 0;
  unsafe {
    let db = dbPtr as DatalogEngine;
    if (factIdx >= db.factCount) return 0;
    let f = dlFactSlot(db, factIdx);
    return f[fieldIdx];
  }
}

export function dlRuleField(dbPtr: usize, ruleIdx: i32, fieldIdx: i32): i32 {
  if (dbPtr == 0 || ruleIdx < 0 || fieldIdx < 0 || fieldIdx >= 13) return 0;
  unsafe {
    let db = dbPtr as DatalogEngine;
    if (ruleIdx >= db.ruleCount) return 0;
    let r = dlRuleSlot(db, ruleIdx);
    return r[fieldIdx];
  }
}

export function dlRetractToken(dbPtr: usize, tokenId: i32): i32 {
  if (dbPtr == 0 || tokenId < 0 || tokenId >= 31) return 0;
  unsafe {
    let db = dbPtr as DatalogEngine;
    let mask: i32 = 1 << tokenId;
    let retracted: i32 = 0;
    for (let i: i32 = 0; i < db.factCount; i += 1) {
      let f = dlFactSlot(db, i);
      if (f[0] <= 0) continue;
      if ((f[4] & mask) != 0) {
        f[4] = f[4] & (~mask);
        if (f[4] == 0) {
          f[0] = 0;
          retracted += 1;
        }
      }
    }
    return retracted;
  }
}

export function dlAddJoinRule(
  dbPtr: usize,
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
  if (dbPtr == 0) return -1;
  unsafe {
    let db = dbPtr as DatalogEngine;
    if (db.ruleCount >= db.ruleCap) return -1;
    let idx: i32 = db.ruleCount;
    db.ruleCount += 1;
    let r = dlRuleSlot(db, idx);
    r[0] = DL_RULE_JOIN;
    r[1] = stratum;
    r[2] = headPred;
    r[3] = b1Pred;
    r[4] = b2Pred;
    r[5] = b1JoinSlot;
    r[6] = b2JoinSlot;
    r[7] = 0;
    r[8] = 0;
    r[9] = h1Src;
    r[10] = h2Src;
    r[11] = h3Src;
    if (stratum > db.maxStratum) db.maxStratum = stratum;
    return idx;
  }
}

export function dlAddNegRule(
  dbPtr: usize,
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
  if (dbPtr == 0) return -1;
  unsafe {
    let db = dbPtr as DatalogEngine;
    if (db.ruleCount >= db.ruleCap) return -1;
    let idx: i32 = db.ruleCount;
    db.ruleCount += 1;
    let r = dlRuleSlot(db, idx);
    r[0] = DL_RULE_NEG;
    r[1] = stratum;
    r[2] = headPred;
    r[3] = posPred;
    r[4] = negPred;
    r[5] = posSlot1;
    r[6] = negSlot1;
    r[7] = posSlot2;
    r[8] = negSlot2;
    r[9] = h1Src;
    r[10] = h2Src;
    r[11] = h3Src;
    if (stratum > db.maxStratum) db.maxStratum = stratum;
    return idx;
  }
}

function dlGetSlot(f: i32*, slot: i32): i32 {
  unsafe {
    if (slot == 1) return f[1];
    if (slot == 2) return f[2];
    if (slot == 3) return f[3];
  }
  return 0;
}

function dlPickHeadArg(src: i32, f1: i32*, f2: i32*): i32 {
  if (src == 0) return 0;
  if (src >= 1 && src <= 3) return dlGetSlot(f1, src);
  unsafe {
    if (src >= 4 && src <= 6 && (f2 as usize) != 0) {
      return dlGetSlot(f2, src - 3);
    }
  }
  return 0;
}

export function dlEvalFixedPoint(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  unsafe {
    let db = dbPtr as DatalogEngine;
    let pHead = db.predHeadPtr as i32*;
    let totalDerived: i32 = 0;
    let deltaFlag: i32* = knAllocI32(1);

    for (let s: i32 = 0; s <= db.maxStratum; s += 1) {
      let iterCount: i32 = 0;
      let firstPassInStratum: bool = true;
      while (iterCount < DL_MAX_ITERS) {
        let prevIter: i32 = db.curIter;
        db.curIter += 1;
        let nextIter: i32 = db.curIter;
        let roundChanges: i32 = 0;

        for (let ri: i32 = 0; ri < db.ruleCount; ri += 1) {
          let r = dlRuleSlot(db, ri);
          if (r[1] != s) continue;

          let kind: i32 = r[0];
          let headPred: i32 = r[2];
          let b1Pred: i32 = r[3];
          let b2Pred: i32 = r[4];
          let j1s1: i32 = r[5];
          let j1s2: i32 = r[6];
          let j2s1: i32 = r[7];
          let j2s2: i32 = r[8];
          let h1Src: i32 = r[9];
          let h2Src: i32 = r[10];
          let h3Src: i32 = r[11];

          let p1Slot: i32 = b1Pred & (DL_MAX_PREDS - 1);
          let entry1: i32 = pHead[p1Slot];

          if (kind == DL_RULE_NEG) {
            let cur1: i32 = entry1;
            while (cur1 > 0) {
              let f1 = dlFactSlot(db, cur1 - 1);
              let next1: i32 = f1[6];
              if (f1[0] == b1Pred && (firstPassInStratum || f1[5] == prevIter)) {
                let blocked: bool = false;
                let p2Slot: i32 = b2Pred & (DL_MAX_PREDS - 1);
                let cur2: i32 = pHead[p2Slot];
                while (cur2 > 0) {
                  let f2 = dlFactSlot(db, cur2 - 1);
                  if (f2[0] == b2Pred) {
                    let ok1: bool = (j1s1 == 0) || (dlGetSlot(f1, j1s1) == dlGetSlot(f2, j1s2));
                    let ok2: bool = (j2s1 == 0) || (dlGetSlot(f1, j2s1) == dlGetSlot(f2, j2s2));
                    if (ok1 && ok2) {
                      blocked = true;
                      break;
                    }
                  }
                  cur2 = f2[6];
                }
                if (!blocked) {
                  let ha1: i32 = dlPickHeadArg(h1Src, f1, 0 as i32*);
                  let ha2: i32 = dlPickHeadArg(h2Src, f1, 0 as i32*);
                  let ha3: i32 = dlPickHeadArg(h3Src, f1, 0 as i32*);
                  deltaFlag[0] = 0;
                  dlInsertInternal(dbPtr, headPred, ha1, ha2, ha3, f1[4], nextIter, deltaFlag);
                  if (deltaFlag[0] != 0) roundChanges += 1;
                }
              }
              cur1 = next1;
            }
          } else if (b2Pred < 0) {
            let cur1: i32 = entry1;
            while (cur1 > 0) {
              let f1 = dlFactSlot(db, cur1 - 1);
              let next1: i32 = f1[6];
              if (f1[0] == b1Pred && (firstPassInStratum || f1[5] == prevIter)) {
                let ha1: i32 = dlPickHeadArg(h1Src, f1, 0 as i32*);
                let ha2: i32 = dlPickHeadArg(h2Src, f1, 0 as i32*);
                let ha3: i32 = dlPickHeadArg(h3Src, f1, 0 as i32*);
                deltaFlag[0] = 0;
                dlInsertInternal(dbPtr, headPred, ha1, ha2, ha3, f1[4], nextIter, deltaFlag);
                if (deltaFlag[0] != 0) roundChanges += 1;
              }
              cur1 = next1;
            }
          } else {
            let p2Slot: i32 = b2Pred & (DL_MAX_PREDS - 1);
            let entry2: i32 = pHead[p2Slot];
            let cur1: i32 = entry1;
            while (cur1 > 0) {
              let f1 = dlFactSlot(db, cur1 - 1);
              let next1: i32 = f1[6];
              if (f1[0] == b1Pred && f1[5] < nextIter) {
                let f1Fresh: bool = firstPassInStratum || f1[5] == prevIter;
                let cur2: i32 = entry2;
                while (cur2 > 0) {
                  let f2 = dlFactSlot(db, cur2 - 1);
                  let next2: i32 = f2[6];
                  if (f2[0] == b2Pred && f2[5] < nextIter) {
                    let f2Fresh: bool = firstPassInStratum || f2[5] == prevIter;
                    if (f1Fresh || f2Fresh) {
                      let match1: bool = (j1s1 == 0) || (dlGetSlot(f1, j1s1) == dlGetSlot(f2, j1s2));
                      if (match1) {
                        let jProv: i32 = f1[4] & f2[4];
                        let ha1: i32 = dlPickHeadArg(h1Src, f1, f2);
                        let ha2: i32 = dlPickHeadArg(h2Src, f1, f2);
                        let ha3: i32 = dlPickHeadArg(h3Src, f1, f2);
                        deltaFlag[0] = 0;
                        dlInsertInternal(dbPtr, headPred, ha1, ha2, ha3, jProv, nextIter, deltaFlag);
                        if (deltaFlag[0] != 0) roundChanges += 1;
                      }
                    }
                  }
                  cur2 = next2;
                }
              }
              cur1 = next1;
            }
          }
        }

        firstPassInStratum = false;
        totalDerived += roundChanges;
        iterCount += 1;
        if (roundChanges == 0) break;
      }
    }

    return totalDerived;
  }
}

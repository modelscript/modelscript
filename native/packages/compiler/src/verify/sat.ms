// SPDX-License-Identifier: AGPL-3.0-or-later
// Watched-Literal CDCL SAT Solver with 1-UIP conflict learning, VSIDS activity scores,
// phase saving, Luby geometric restarts, incremental push/pop & assumptions,
// and self-verifiable LRAT proof trace emission.
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export const SAT_UNSAT: i32 = 0;
export const SAT_SAT: i32 = 1;
export const SAT_UNKNOWN: i32 = 2;

export const SAT_VAL_UNASSIGNED: i32 = 0;
export const SAT_VAL_TRUE: i32 = 1;
export const SAT_VAL_FALSE: i32 = -1;

const SAT_INIT_CLAUSE_CAP: i32 = 128;
const SAT_INIT_LIT_POOL_CAP: i32 = 1024;
const SAT_INIT_WATCH_CAP: i32 = 512;
const SAT_INIT_LRAT_CAP: i32 = 128;
const SAT_INIT_LRAT_DATA_CAP: i32 = 2048;
const SAT_MAX_PUSH: i32 = 64;

function satAbsI32(x: i32): i32 {
  if (x < 0) return -x;
  return x;
}

function satLitToIdx(lit: i32): i32 {
  if (lit > 0) return (lit - 1) * 2;
  return (-lit - 1) * 2 + 1;
}

function satLuby(indexIn: i32): i32 {
  let i = indexIn;
  if (i <= 0) return 1;
  let size = 1;
  let seq = 0;
  while (size < i + 1) {
    seq += 1;
    size = 2 * size + 1;
  }
  while (size - 1 != i) {
    size = (size - 1) / 2;
    seq -= 1;
    i = i % size;
  }
  let res = 1;
  for (let k = 0; k < seq; k += 1) {
    res = res * 2;
  }
  return res;
}

function satI32Realloc(oldPtr: i32*, oldCap: i32, newCap: i32): i32* {
  unsafe {
    let np = alloc((newCap as usize) * 4) as i32*;
    for (let i = 0; i < oldCap; i += 1) np[i] = oldPtr[i];
    return np;
  }
}

function satU8Realloc(oldPtr: u8*, oldCap: i32, newCap: i32): u8* {
  unsafe {
    let np = alloc(newCap as usize) as u8*;
    for (let i = 0; i < oldCap; i += 1) np[i] = oldPtr[i];
    return np;
  }
}

export class CdclSatSolver {
  numVars: i32;
  // Clause database (0-based index -> 1-based clauseId)
  clauseCount: i32;
  clauseCap: i32;
  clauseId: i32*;
  clauseOff: i32*;
  clauseLen: i32*;
  clauseLearned: u8*;
  clauseDeleted: u8*;
  nextClauseId: i32;
  // Flat literal storage
  litPool: i32*;
  litPoolLen: i32;
  litPoolCap: i32;
  // 2-Watched literals linked lists per literal index (2 * numVars)
  watchHead: i32*;
  watchCid: i32*;
  watchNext: i32*;
  watchCount: i32;
  watchCap: i32;
  // Assignment & trail
  assign: i32*; // indexed by var 1..numVars: 0, +1, -1
  level: i32*;  // decision level of var
  reason: i32*; // clause index (0-based) or -1 if decision/unassigned
  savedPhase: i32*; // +1 or -1
  trail: i32*; // assigned literals (signed)
  trailLen: i32;
  qhead: i32;
  trailLim: i32*; // trail start index for each decision level > 0
  decLevel: i32;
  // VSIDS
  activity: f64*;
  varInc: f64;
  varDecay: f64;
  // Conflict analysis scratch
  seen: u8*;
  learnedBuf: i32*;
  hintBuf: i32*;
  hintBufLen: i32;
  hintBufCap: i32;
  hintSeen: u8*;
  hintSeenCap: i32;
  // LRAT proof trace
  emitLrat: bool;
  lratCount: i32;
  lratCap: i32;
  lratClauseId: i32*;
  lratLitOff: i32*;
  lratLitLen: i32*;
  lratHintOff: i32*;
  lratHintLen: i32*;
  lratLits: i32*;
  lratLitsLen: i32;
  lratLitsCap: i32;
  lratHints: i32*;
  lratHintsLen: i32;
  lratHintsCap: i32;
  // Empty clause / immediate UNSAT tracking
  emptyUnsat: bool;
  emptyClauseId: i32;
  // Incremental push/pop stack
  pushTop: i32;
  pushClauseCount: i32*;
  pushLitPoolLen: i32*;
  pushNextCid: i32*;
  pushLratCount: i32*;
  pushLratLitsLen: i32*;
  pushLratHintsLen: i32*;
  pushEmptyUnsat: u8*;
  pushEmptyCid: i32*;
  // Stats
  conflicts: i32;
  decisions: i32;
  propagations: i32;
  restarts: i32;

  constructor(numVarsIn: i32) {
    let nv = numVarsIn if numVarsIn > 0 else 1;
    this.numVars = nv;
    this.clauseCount = 0;
    this.clauseCap = SAT_INIT_CLAUSE_CAP;
    this.nextClauseId = 1;
    this.litPoolLen = 0;
    this.litPoolCap = SAT_INIT_LIT_POOL_CAP;
    this.watchCount = 0;
    this.watchCap = SAT_INIT_WATCH_CAP;
    this.trailLen = 0;
    this.qhead = 0;
    this.decLevel = 0;
    this.varInc = 1.0;
    this.varDecay = 0.95;
    this.hintBufLen = 0;
    this.hintBufCap = 256;
    this.hintSeenCap = 256;
    this.emitLrat = true;
    this.lratCount = 0;
    this.lratCap = SAT_INIT_LRAT_CAP;
    this.lratLitsLen = 0;
    this.lratLitsCap = SAT_INIT_LRAT_DATA_CAP;
    this.lratHintsLen = 0;
    this.lratHintsCap = SAT_INIT_LRAT_DATA_CAP;
    this.emptyUnsat = false;
    this.emptyClauseId = -1;
    this.pushTop = 0;
    this.conflicts = 0;
    this.decisions = 0;
    this.propagations = 0;
    this.restarts = 0;

    let vp = (nv + 2) as usize;
    let lp = (nv * 2 + 2) as usize;
    unsafe {
      this.clauseId = alloc((this.clauseCap as usize) * 4) as i32*;
      this.clauseOff = alloc((this.clauseCap as usize) * 4) as i32*;
      this.clauseLen = alloc((this.clauseCap as usize) * 4) as i32*;
      this.clauseLearned = alloc(this.clauseCap as usize) as u8*;
      this.clauseDeleted = alloc(this.clauseCap as usize) as u8*;
      this.litPool = alloc((this.litPoolCap as usize) * 4) as i32*;

      this.watchHead = alloc(lp * 4) as i32*;
      this.watchCid = alloc((this.watchCap as usize) * 4) as i32*;
      this.watchNext = alloc((this.watchCap as usize) * 4) as i32*;

      this.assign = alloc(vp * 4) as i32*;
      this.level = alloc(vp * 4) as i32*;
      this.reason = alloc(vp * 4) as i32*;
      this.savedPhase = alloc(vp * 4) as i32*;
      this.trail = alloc(vp * 4) as i32*;
      this.trailLim = alloc(vp * 4) as i32*;
      this.activity = alloc(vp * 8) as f64*;
      this.seen = alloc(vp) as u8*;
      this.learnedBuf = alloc(vp * 4) as i32*;
      this.hintBuf = alloc((this.hintBufCap as usize) * 4) as i32*;
      this.hintSeen = alloc(this.hintSeenCap as usize) as u8*;

      this.lratClauseId = alloc((this.lratCap as usize) * 4) as i32*;
      this.lratLitOff = alloc((this.lratCap as usize) * 4) as i32*;
      this.lratLitLen = alloc((this.lratCap as usize) * 4) as i32*;
      this.lratHintOff = alloc((this.lratCap as usize) * 4) as i32*;
      this.lratHintLen = alloc((this.lratCap as usize) * 4) as i32*;
      this.lratLits = alloc((this.lratLitsCap as usize) * 4) as i32*;
      this.lratHints = alloc((this.lratHintsCap as usize) * 4) as i32*;

      this.pushClauseCount = alloc((SAT_MAX_PUSH as usize) * 4) as i32*;
      this.pushLitPoolLen = alloc((SAT_MAX_PUSH as usize) * 4) as i32*;
      this.pushNextCid = alloc((SAT_MAX_PUSH as usize) * 4) as i32*;
      this.pushLratCount = alloc((SAT_MAX_PUSH as usize) * 4) as i32*;
      this.pushLratLitsLen = alloc((SAT_MAX_PUSH as usize) * 4) as i32*;
      this.pushLratHintsLen = alloc((SAT_MAX_PUSH as usize) * 4) as i32*;
      this.pushEmptyUnsat = alloc(SAT_MAX_PUSH as usize) as u8*;
      this.pushEmptyCid = alloc((SAT_MAX_PUSH as usize) * 4) as i32*;

      for (let i = 0; i < nv * 2 + 2; i += 1) this.watchHead[i] = -1;
      for (let v = 0; v <= nv + 1; v += 1) {
        this.assign[v] = SAT_VAL_UNASSIGNED;
        this.level[v] = 0;
        this.reason[v] = -1;
        this.savedPhase[v] = 1;
        this.trail[v] = 0;
        this.trailLim[v] = 0;
        this.activity[v] = 0.0;
        this.seen[v] = 0 as u8;
        this.learnedBuf[v] = 0;
      }
      for (let h = 0; h < this.hintSeenCap; h += 1) this.hintSeen[h] = 0 as u8;
    }
  }

  private ensureClauseCap(): void {
    if (this.clauseCount < this.clauseCap) return;
    let nc = this.clauseCap * 2;
    this.clauseId = satI32Realloc(this.clauseId, this.clauseCap, nc);
    this.clauseOff = satI32Realloc(this.clauseOff, this.clauseCap, nc);
    this.clauseLen = satI32Realloc(this.clauseLen, this.clauseCap, nc);
    this.clauseLearned = satU8Realloc(this.clauseLearned, this.clauseCap, nc);
    this.clauseDeleted = satU8Realloc(this.clauseDeleted, this.clauseCap, nc);
    this.clauseCap = nc;
  }

  private ensureLitPoolCap(extra: i32): void {
    if (this.litPoolLen + extra <= this.litPoolCap) return;
    let nc = this.litPoolCap * 2;
    while (nc < this.litPoolLen + extra) nc = nc * 2;
    this.litPool = satI32Realloc(this.litPool, this.litPoolCap, nc);
    this.litPoolCap = nc;
  }

  private ensureWatchCap(): void {
    if (this.watchCount < this.watchCap) return;
    let nc = this.watchCap * 2;
    this.watchCid = satI32Realloc(this.watchCid, this.watchCap, nc);
    this.watchNext = satI32Realloc(this.watchNext, this.watchCap, nc);
    this.watchCap = nc;
  }

  private ensureHintBufCap(needed: i32): void {
    if (needed <= this.hintBufCap) return;
    let nc = this.hintBufCap * 2;
    while (nc < needed) nc = nc * 2;
    this.hintBuf = satI32Realloc(this.hintBuf, this.hintBufCap, nc);
    this.hintBufCap = nc;
  }

  private ensureHintSeenCap(maxIdx: i32): void {
    if (maxIdx < this.hintSeenCap) return;
    let nc = this.hintSeenCap * 2;
    while (nc <= maxIdx) nc = nc * 2;
    let np = satU8Realloc(this.hintSeen, this.hintSeenCap, nc);
    unsafe {
      for (let i = this.hintSeenCap; i < nc; i += 1) np[i] = 0 as u8;
    }
    this.hintSeen = np;
    this.hintSeenCap = nc;
  }

  private ensureLratCap(litExtra: i32, hintExtra: i32): void {
    if (this.lratCount >= this.lratCap) {
      let nc = this.lratCap * 2;
      this.lratClauseId = satI32Realloc(this.lratClauseId, this.lratCap, nc);
      this.lratLitOff = satI32Realloc(this.lratLitOff, this.lratCap, nc);
      this.lratLitLen = satI32Realloc(this.lratLitLen, this.lratCap, nc);
      this.lratHintOff = satI32Realloc(this.lratHintOff, this.lratCap, nc);
      this.lratHintLen = satI32Realloc(this.lratHintLen, this.lratCap, nc);
      this.lratCap = nc;
    }
    if (this.lratLitsLen + litExtra > this.lratLitsCap) {
      let nc = this.lratLitsCap * 2;
      while (nc < this.lratLitsLen + litExtra) nc = nc * 2;
      this.lratLits = satI32Realloc(this.lratLits, this.lratLitsCap, nc);
      this.lratLitsCap = nc;
    }
    if (this.lratHintsLen + hintExtra > this.lratHintsCap) {
      let nc = this.lratHintsCap * 2;
      while (nc < this.lratHintsLen + hintExtra) nc = nc * 2;
      this.lratHints = satI32Realloc(this.lratHints, this.lratHintsCap, nc);
      this.lratHintsCap = nc;
    }
  }

  private attachWatch(lit: i32, cidx: i32): void {
    this.ensureWatchCap();
    let li = satLitToIdx(lit);
    let wi = this.watchCount;
    this.watchCount = wi + 1;
    unsafe {
      this.watchCid[wi] = cidx;
      this.watchNext[wi] = this.watchHead[li];
      this.watchHead[li] = wi;
    }
  }

  private rebuildWatches(): void {
    this.watchCount = 0;
    unsafe {
      let lim = this.numVars * 2;
      for (let i = 0; i < lim; i += 1) this.watchHead[i] = -1;
      for (let c = 0; c < this.clauseCount; c += 1) {
        if (this.clauseDeleted[c] != (0 as u8)) continue;
        let len = this.clauseLen[c];
        if (len >= 2) {
          let off = this.clauseOff[c];
          this.attachWatch(this.litPool[off], c);
          this.attachWatch(this.litPool[off + 1], c);
        }
      }
    }
  }

  litValue(lit: i32): i32 {
    let v = satAbsI32(lit);
    if (v < 1 || v > this.numVars) return SAT_VAL_UNASSIGNED;
    unsafe {
      let av = this.assign[v];
      if (av == SAT_VAL_UNASSIGNED) return SAT_VAL_UNASSIGNED;
      if (lit > 0) return av;
      return -av;
    }
  }

  modelValue(varId: i32): i32 {
    if (varId < 1 || varId > this.numVars) return SAT_VAL_UNASSIGNED;
    unsafe { return this.assign[varId]; }
  }

  decisionLevel(): i32 {
    return this.decLevel;
  }

  trailCount(): i32 {
    return this.trailLen;
  }

  trailLit(idx: i32): i32 {
    if (idx < 0 || idx >= this.trailLen) return 0;
    unsafe { return this.trail[idx]; }
  }

  private enqueue(lit: i32, reasonCidx: i32): bool {
    let cur = this.litValue(lit);
    if (cur == SAT_VAL_TRUE) return true;
    if (cur == SAT_VAL_FALSE) return false;
    let v = satAbsI32(lit);
    unsafe {
      let sign = 1 if lit > 0 else -1;
      this.assign[v] = sign;
      this.level[v] = this.decLevel;
      this.reason[v] = reasonCidx;
      this.savedPhase[v] = sign;
      this.trail[this.trailLen] = lit;
      this.trailLen = this.trailLen + 1;
    }
    return true;
  }

  backtrackTo(targetLevel: i32): void {
    if (this.decLevel <= targetLevel) return;
    unsafe {
      let lim = this.trailLim[targetLevel];
      while (this.trailLen > lim) {
        this.trailLen = this.trailLen - 1;
        let lit = this.trail[this.trailLen];
        let v = satAbsI32(lit);
        this.assign[v] = SAT_VAL_UNASSIGNED;
        this.reason[v] = -1;
        this.level[v] = 0;
      }
      this.qhead = this.trailLen;
      this.decLevel = targetLevel;
    }
  }

  private resetTrail(): void {
    unsafe {
      while (this.trailLen > 0) {
        this.trailLen = this.trailLen - 1;
        let lit = this.trail[this.trailLen];
        let v = satAbsI32(lit);
        this.assign[v] = SAT_VAL_UNASSIGNED;
        this.reason[v] = -1;
        this.level[v] = 0;
      }
      this.qhead = 0;
      this.decLevel = 0;
    }
  }

  push(): void {
    if (this.pushTop >= SAT_MAX_PUSH) return;
    this.backtrackTo(0);
    let p = this.pushTop;
    unsafe {
      this.pushClauseCount[p] = this.clauseCount;
      this.pushLitPoolLen[p] = this.litPoolLen;
      this.pushNextCid[p] = this.nextClauseId;
      this.pushLratCount[p] = this.lratCount;
      this.pushLratLitsLen[p] = this.lratLitsLen;
      this.pushLratHintsLen[p] = this.lratHintsLen;
      this.pushEmptyUnsat[p] = (1 as u8) if this.emptyUnsat else (0 as u8);
      this.pushEmptyCid[p] = this.emptyClauseId;
    }
    this.pushTop = p + 1;
  }

  pop(): void {
    if (this.pushTop <= 0) return;
    let p = this.pushTop - 1;
    this.pushTop = p;
    this.resetTrail();
    unsafe {
      this.clauseCount = this.pushClauseCount[p];
      this.litPoolLen = this.pushLitPoolLen[p];
      this.nextClauseId = this.pushNextCid[p];
      this.lratCount = this.pushLratCount[p];
      this.lratLitsLen = this.pushLratLitsLen[p];
      this.lratHintsLen = this.pushLratHintsLen[p];
      this.emptyUnsat = this.pushEmptyUnsat[p] != (0 as u8);
      this.emptyClauseId = this.pushEmptyCid[p];
    }
    this.rebuildWatches();
  }

  private bumpVarActivity(v: i32): void {
    if (v < 1 || v > this.numVars) return;
    unsafe {
      let a = this.activity[v] + this.varInc;
      this.activity[v] = a;
      if (a > 1.0e100) {
        for (let i = 1; i <= this.numVars; i += 1) {
          this.activity[i] = this.activity[i] * 1.0e-100;
        }
        this.varInc = this.varInc * 1.0e-100;
      }
    }
  }

  private decayVarActivity(): void {
    this.varInc = this.varInc / this.varDecay;
  }

  private recordLratStep(cid: i32, lits: i32*, lLen: i32, hints: i32*, hLen: i32): void {
    if (!this.emitLrat) return;
    this.ensureLratCap(lLen, hLen);
    let idx = this.lratCount;
    unsafe {
      this.lratClauseId[idx] = cid;
      this.lratLitOff[idx] = this.lratLitsLen;
      this.lratLitLen[idx] = lLen;
      for (let i = 0; i < lLen; i += 1) {
        this.lratLits[this.lratLitsLen + i] = lits[i];
      }
      this.lratLitsLen = this.lratLitsLen + lLen;

      this.lratHintOff[idx] = this.lratHintsLen;
      this.lratHintLen[idx] = hLen;
      for (let i = 0; i < hLen; i += 1) {
        this.lratHints[this.lratHintsLen + i] = hints[i];
      }
      this.lratHintsLen = this.lratHintsLen + hLen;
    }
    this.lratCount = idx + 1;
  }

  private allocClauseRaw(lits: i32*, len: i32, learned: bool): i32 {
    this.ensureClauseCap();
    this.ensureLitPoolCap(len);
    let cidx = this.clauseCount;
    let cid = this.nextClauseId;
    this.nextClauseId = cid + 1;
    let off = this.litPoolLen;
    unsafe {
      this.clauseId[cidx] = cid;
      this.clauseOff[cidx] = off;
      this.clauseLen[cidx] = len;
      this.clauseLearned[cidx] = (1 as u8) if learned else (0 as u8);
      this.clauseDeleted[cidx] = 0 as u8;
      for (let i = 0; i < len; i += 1) {
        this.litPool[off + i] = lits[i];
      }
    }
    this.litPoolLen = off + len;
    this.clauseCount = cidx + 1;
    if (len >= 2) {
      unsafe {
        this.attachWatch(this.litPool[off], cidx);
        this.attachWatch(this.litPool[off + 1], cidx);
      }
    }
    return cidx;
  }

  // Returns clauseId (>= 1) or 0 for tautology / skipped clause.
  addClause(litsIn: i32*, lenIn: i32): i32 {
    if (lenIn <= 0) {
      let cid = this.nextClauseId;
      this.nextClauseId = cid + 1;
      this.emptyUnsat = true;
      this.emptyClauseId = cid;
      return cid;
    }
    unsafe {
      let clean = alloc((lenIn as usize) * 4) as i32*;
      let cleanLen = 0;
      for (let i = 0; i < lenIn; i += 1) {
        let lit = litsIn[i];
        let v = satAbsI32(lit);
        if (v < 1 || v > this.numVars) continue;
        let dup = false;
        let taut = false;
        for (let j = 0; j < cleanLen; j += 1) {
          if (clean[j] == lit) { dup = true; break; }
          if (clean[j] == -lit) { taut = true; break; }
        }
        if (taut) return 0;
        if (!dup) {
          clean[cleanLen] = lit;
          cleanLen += 1;
        }
      }
      if (cleanLen == 0) {
        let cid = this.nextClauseId;
        this.nextClauseId = cid + 1;
        this.emptyUnsat = true;
        this.emptyClauseId = cid;
        return cid;
      }
      let cidx = this.allocClauseRaw(clean, cleanLen, false);
      return this.clauseId[cidx];
    }
  }

  // Add a theory lemma / conflict clause incrementally during DPLL(T).
  // Returns the 0-based clause index (or -1 if empty/immediate conflict).
  addTheoryClause(litsIn: i32*, lenIn: i32): i32 {
    if (lenIn <= 0) {
      let cid = this.nextClauseId;
      this.nextClauseId = cid + 1;
      this.emptyUnsat = true;
      this.emptyClauseId = cid;
      return -1;
    }
    unsafe {
      let clean = alloc((lenIn as usize) * 4) as i32*;
      let cleanLen = 0;
      for (let i = 0; i < lenIn; i += 1) {
        let lit = litsIn[i];
        let v = satAbsI32(lit);
        if (v < 1 || v > this.numVars) continue;
        let dup = false;
        let taut = false;
        for (let j = 0; j < cleanLen; j += 1) {
          if (clean[j] == lit) { dup = true; break; }
          if (clean[j] == -lit) { taut = true; break; }
        }
        if (taut) return -1;
        if (!dup) { clean[cleanLen] = lit; cleanLen += 1; }
      }
      if (cleanLen == 0) {
        let cid = this.nextClauseId;
        this.nextClauseId = cid + 1;
        this.emptyUnsat = true;
        this.emptyClauseId = cid;
        return -1;
      }
      return this.allocClauseRaw(clean, cleanLen, false);
    }
  }

  // Seed unit clauses at level 0 before running BCP. Returns conflict clause index or -1.
  private seedUnitClauses(): i32 {
    unsafe {
      for (let c = 0; c < this.clauseCount; c += 1) {
        if (this.clauseDeleted[c] != (0 as u8)) continue;
        if (this.clauseLen[c] == 1) {
          let lit = this.litPool[this.clauseOff[c]];
          if (!this.enqueue(lit, c)) return c;
        }
      }
    }
    return -1;
  }

  // 2-Watched Literal Boolean Constraint Propagation.
  // Returns conflicting clause index (0-based), or -1 if no conflict.
  propagate(): i32 {
    unsafe {
      while (this.qhead < this.trailLen) {
        let p = this.trail[this.qhead];
        this.qhead = this.qhead + 1;
        this.propagations = this.propagations + 1;

        let falseLit = -p;
        let li = satLitToIdx(falseLit);
        let prev = -1;
        let wi = this.watchHead[li];
        while (wi != -1) {
          let nextWi = this.watchNext[wi];
          let cidx = this.watchCid[wi];
          if (this.clauseDeleted[cidx] != (0 as u8)) {
            if (prev == -1) this.watchHead[li] = nextWi;
            else this.watchNext[prev] = nextWi;
            wi = nextWi;
            continue;
          }
          let off = this.clauseOff[cidx];
          let len = this.clauseLen[cidx];
          // Ensure falseLit is at slot 1
          if (this.litPool[off] == falseLit) {
            let tmp = this.litPool[off];
            this.litPool[off] = this.litPool[off + 1];
            this.litPool[off + 1] = tmp;
          }
          let first = this.litPool[off];
          let firstVal = this.litValue(first);
          if (firstVal == SAT_VAL_TRUE) {
            prev = wi;
            wi = nextWi;
            continue;
          }
          // Search for a replacement non-false literal in slots 2..len-1
          let found = -1;
          for (let k = 2; k < len; k += 1) {
            if (this.litValue(this.litPool[off + k]) != SAT_VAL_FALSE) {
              found = k;
              break;
            }
          }
          if (found != -1) {
            let rep = this.litPool[off + found];
            this.litPool[off + found] = falseLit;
            this.litPool[off + 1] = rep;
            // Remove wi from current list
            if (prev == -1) this.watchHead[li] = nextWi;
            else this.watchNext[prev] = nextWi;
            // Move watch node to rep's list
            let rli = satLitToIdx(rep);
            this.watchNext[wi] = this.watchHead[rli];
            this.watchHead[rli] = wi;
            wi = nextWi;
            continue;
          }
          // No replacement found: clause is unit (first) or conflicting
          if (firstVal == SAT_VAL_FALSE) {
            return cidx;
          }
          this.enqueue(first, cidx);
          prev = wi;
          wi = nextWi;
        }
      }
    }
    return -1;
  }

  private pushHintOnce(cidx: i32): void {
    if (cidx < 0 || cidx >= this.clauseCount) return;
    this.ensureHintSeenCap(cidx);
    unsafe {
      if (this.hintSeen[cidx] != (0 as u8)) return;
      this.hintSeen[cidx] = 1 as u8;
      this.ensureHintBufCap(this.hintBufLen + 1);
      this.hintBuf[this.hintBufLen] = this.clauseId[cidx];
      this.hintBufLen = this.hintBufLen + 1;
    }
  }

  private collectHintsForReason(cidx: i32): void {
    if (cidx < 0 || cidx >= this.clauseCount) return;
    this.ensureHintSeenCap(cidx);
    unsafe {
      if (this.hintSeen[cidx] != (0 as u8)) return;
      this.hintSeen[cidx] = 1 as u8;
      let off = this.clauseOff[cidx];
      let len = this.clauseLen[cidx];
      for (let i = 0; i < len; i += 1) {
        let lit = this.litPool[off + i];
        let v = satAbsI32(lit);
        if (this.level[v] == 0 && this.reason[v] >= 0 && this.reason[v] != cidx) {
          this.collectHintsForReason(this.reason[v]);
        }
      }
      this.ensureHintBufCap(this.hintBufLen + 1);
      this.hintBuf[this.hintBufLen] = this.clauseId[cidx];
      this.hintBufLen = this.hintBufLen + 1;
    }
  }

  private clearHintSeen(): void {
    unsafe {
      for (let i = 0; i < this.clauseCount && i < this.hintSeenCap; i += 1) {
        this.hintSeen[i] = 0 as u8;
      }
    }
    this.hintBufLen = 0;
  }

  private collectLevel0ConflictLrat(conflCidx: i32): i32 {
    this.clearHintSeen();
    this.collectHintsForReason(conflCidx);
    // Reverse? collectHintsForReason emits dependencies BEFORE dependents (topological forward order),
    // which is already exact RUP order!
    let cid = this.nextClauseId;
    this.nextClauseId = cid + 1;
    unsafe {
      let dummyLits = alloc(4 as usize) as i32*;
      this.recordLratStep(cid, dummyLits, 0, this.hintBuf, this.hintBufLen);
    }
    this.emptyUnsat = true;
    this.emptyClauseId = cid;
    return cid;
  }

  // 1-UIP conflict analysis with full LRAT hint chain emission.
  // Returns learned clause length; writes learned clause into this.learnedBuf,
  // backtrack level into outBtLevel[0], and LRAT hints into this.hintBuf[0..this.hintBufLen].
  private analyzeConflict(conflCidx: i32, outBtLevel: i32*): i32 {
    unsafe {
      for (let v = 1; v <= this.numVars; v += 1) this.seen[v] = 0 as u8;
      this.clearHintSeen();
      let learnedLen = 1; // reserve slot 0 for 1-UIP asserting literal
      let pathCount = 0;
      let p = 0;
      let cidx = conflCidx;
      let idx = this.trailLen - 1;
      let dl = this.decLevel;
      let rawHints = alloc(((this.clauseCount + 8) as usize) * 4) as i32*;
      let rawHintLen = 0;

      let done = false;
      while (!done) {
        if (cidx >= 0) {
          this.ensureHintSeenCap(cidx);
          if (this.hintSeen[cidx] == (0 as u8)) {
            this.hintSeen[cidx] = 1 as u8;
            rawHints[rawHintLen] = this.clauseId[cidx];
            rawHintLen += 1;
          }
          let off = this.clauseOff[cidx];
          let len = this.clauseLen[cidx];
          for (let i = 0; i < len; i += 1) {
            let lit = this.litPool[off + i];
            let v = satAbsI32(lit);
            if (p != 0 && v == satAbsI32(p)) continue;
            if (this.seen[v] == (0 as u8)) {
              this.seen[v] = 1 as u8;
              this.bumpVarActivity(v);
              let lv = this.level[v];
              if (lv == dl) {
                pathCount += 1;
              } else if (lv > 0) {
                this.learnedBuf[learnedLen] = lit;
                learnedLen += 1;
              }
            }
          }
        }
        // Pick next seen literal from the trail going backwards
        while (idx >= 0 && this.seen[satAbsI32(this.trail[idx])] == (0 as u8)) {
          idx -= 1;
        }
        if (idx < 0) {
          done = true;
          break;
        }
        p = this.trail[idx];
        let pv = satAbsI32(p);
        cidx = this.reason[pv];
        this.seen[pv] = 0 as u8;
        pathCount -= 1;
        idx -= 1;
        if (pathCount <= 0) {
          done = true;
        }
      }
      this.learnedBuf[0] = -p;

      // Build ordered RUP hint chain:
      // 1) Any level-0 reason dependencies needed by variables in the resolution trace (topological order)
      // 2) Reverse of rawHints (earliest trail reason -> conflict clause)
      let resHints = alloc(((this.clauseCount + 16) as usize) * 4) as i32*;
      let resLen = 0;
      let emitSeen = alloc((this.clauseCount + 8) as usize) as u8*;
      for (let i = 0; i < this.clauseCount + 8; i += 1) emitSeen[i] = 0 as u8;

      // Add level-0 antecedents for any var whose value is forced at level 0 and appears in rawHints
      this.clearHintSeen();
      for (let r = rawHintLen - 1; r >= 0; r -= 1) {
        let rc = this.findClauseIdxById(rawHints[r]);
        if (rc >= 0) {
          let off = this.clauseOff[rc];
          let len = this.clauseLen[rc];
          for (let j = 0; j < len; j += 1) {
            let v = satAbsI32(this.litPool[off + j]);
            if (this.level[v] == 0 && this.reason[v] >= 0) {
              this.collectHintsForReason(this.reason[v]);
            }
          }
        }
      }
      // Copy level-0 dependency hints first
      for (let i = 0; i < this.hintBufLen; i += 1) {
        let hcid = this.hintBuf[i];
        let hidx = this.findClauseIdxById(hcid);
        if (hidx >= 0 && emitSeen[hidx] == (0 as u8)) {
          emitSeen[hidx] = 1 as u8;
          resHints[resLen] = hcid;
          resLen += 1;
        }
      }
      // Append raw resolution hints in reverse order (from earliest reason to conflict clause)
      for (let r = rawHintLen - 1; r >= 0; r -= 1) {
        let hcid = rawHints[r];
        let hidx = this.findClauseIdxById(hcid);
        if (hidx >= 0 && emitSeen[hidx] == (0 as u8)) {
          emitSeen[hidx] = 1 as u8;
          resHints[resLen] = hcid;
          resLen += 1;
        }
      }
      this.ensureHintBufCap(resLen);
      for (let i = 0; i < resLen; i += 1) this.hintBuf[i] = resHints[i];
      this.hintBufLen = resLen;

      // Compute backtrack level & swap highest-level other lit to slot 1
      let bt = 0;
      if (learnedLen > 1) {
        let maxIdx = 1;
        bt = this.level[satAbsI32(this.learnedBuf[1])];
        for (let i = 2; i < learnedLen; i += 1) {
          let lv = this.level[satAbsI32(this.learnedBuf[i])];
          if (lv > bt) {
            bt = lv;
            maxIdx = i;
          }
        }
        let tmp = this.learnedBuf[1];
        this.learnedBuf[1] = this.learnedBuf[maxIdx];
        this.learnedBuf[maxIdx] = tmp;
      }
      outBtLevel[0] = bt;
      return learnedLen;
    }
  }

  private findClauseIdxById(cid: i32): i32 {
    unsafe {
      for (let i = 0; i < this.clauseCount; i += 1) {
        if (this.clauseId[i] == cid) return i;
      }
    }
    return -1;
  }

  private pickDecisionLit(): i32 {
    let bestV = 0;
    let bestAct = -1.0;
    unsafe {
      for (let v = 1; v <= this.numVars; v += 1) {
        if (this.assign[v] == SAT_VAL_UNASSIGNED) {
          let a = this.activity[v];
          if (a > bestAct) {
            bestAct = a;
            bestV = v;
          }
        }
      }
      if (bestV == 0) return 0;
      if (this.savedPhase[bestV] < 0) return -bestV;
      return bestV;
    }
  }

  private solveCore(assump: i32*, assumpLen: i32, maxConflicts: i32): i32 {
    if (this.emptyUnsat) return SAT_UNSAT;
    this.resetTrail();
    let unitConfl = this.seedUnitClauses();
    if (unitConfl >= 0) {
      if (assumpLen == 0) this.collectLevel0ConflictLrat(unitConfl);
      return SAT_UNSAT;
    }
    let initConfl = this.propagate();
    if (initConfl >= 0) {
      if (assumpLen == 0) this.collectLevel0ConflictLrat(initConfl);
      return SAT_UNSAT;
    }

    let lubyIdx = 0;
    let restartLimit = 64 * satLuby(lubyIdx);
    let conflSinceRestart = 0;
    let totalConfl = 0;
    unsafe {
      let btBox = alloc(4 as usize) as i32*;
      while (true) {
        let confl = this.propagate();
        if (confl >= 0) {
          this.conflicts = this.conflicts + 1;
          conflSinceRestart += 1;
          totalConfl += 1;
          if (this.decLevel == 0) {
            if (assumpLen == 0) this.collectLevel0ConflictLrat(confl);
            return SAT_UNSAT;
          }
          if (maxConflicts > 0 && totalConfl >= maxConflicts) {
            return SAT_UNKNOWN;
          }
          let lLen = this.analyzeConflict(confl, btBox);
          let bt = btBox[0];
          this.decayVarActivity();
          let learnedCidx = this.allocClauseRaw(this.learnedBuf, lLen, true);
          let learnedCid = this.clauseId[learnedCidx];
          if (assumpLen == 0) {
            this.recordLratStep(learnedCid, this.learnedBuf, lLen, this.hintBuf, this.hintBufLen);
          }
          this.backtrackTo(bt);
          this.enqueue(this.learnedBuf[0], learnedCidx);
          continue;
        }

        // Handle Luby restart (only when no active assumptions)
        if (assumpLen == 0 && conflSinceRestart >= restartLimit) {
          this.restarts = this.restarts + 1;
          conflSinceRestart = 0;
          lubyIdx += 1;
          restartLimit = 64 * satLuby(lubyIdx);
          this.backtrackTo(0);
          continue;
        }

        // Apply assumptions before branching
        let nextLit = 0;
        while (this.decLevel < assumpLen) {
          let aLit = assump[this.decLevel];
          let av = this.litValue(aLit);
          if (av == SAT_VAL_TRUE) {
            // Assumption already satisfied: create empty level marker and continue
            this.trailLim[this.decLevel] = this.trailLen;
            this.decLevel = this.decLevel + 1;
          } else if (av == SAT_VAL_FALSE) {
            return SAT_UNSAT;
          } else {
            nextLit = aLit;
            break;
          }
        }
        if (nextLit == 0) {
          nextLit = this.pickDecisionLit();
          if (nextLit == 0) return SAT_SAT;
        }
        this.decisions = this.decisions + 1;
        this.trailLim[this.decLevel] = this.trailLen;
        this.decLevel = this.decLevel + 1;
        this.enqueue(nextLit, -1);
      }
    }
    return SAT_UNKNOWN;
  }

  solve(): i32 {
    unsafe { return this.solveCore(0 as i32*, 0, 0); }
  }

  solveWithLimit(maxConflicts: i32): i32 {
    unsafe { return this.solveCore(0 as i32*, 0, maxConflicts); }
  }

  solveWithAssumptions(assump: i32*, assumpLen: i32): i32 {
    return this.solveCore(assump, assumpLen, 0);
  }

  verifyModel(): bool {
    unsafe {
      for (let c = 0; c < this.clauseCount; c += 1) {
        if (this.clauseDeleted[c] != (0 as u8)) continue;
        if (this.clauseLearned[c] != (0 as u8)) continue;
        let off = this.clauseOff[c];
        let len = this.clauseLen[c];
        let sat = false;
        for (let i = 0; i < len; i += 1) {
          if (this.litValue(this.litPool[off + i]) == SAT_VAL_TRUE) {
            sat = true;
            break;
          }
        }
        if (!sat) return false;
      }
    }
    return true;
  }

  // Independent self-check RUP verifier over the emitted LRAT proof trace.
  // Starts ONLY from original clauses (ignores learned clauses and solver assignment)
  // and verifies every LRAT step's hint chain produces unit propagation -> contradiction.
  verifyLratProof(): bool {
    if (!this.emptyUnsat) return false;
    if (this.lratCount <= 0) {
      // Allow trivial empty original clause
      unsafe {
        for (let c = 0; c < this.clauseCount; c += 1) {
          if (this.clauseLearned[c] == (0 as u8) && this.clauseLen[c] == 0) return true;
        }
      }
      return false;
    }
    unsafe {
      let maxKnown = this.clauseCount + this.lratCount + 4;
      let kId = alloc((maxKnown as usize) * 4) as i32*;
      let kOff = alloc((maxKnown as usize) * 4) as i32*;
      let kLen = alloc((maxKnown as usize) * 4) as i32*;
      let kIsLrat = alloc(maxKnown as usize) as u8*;
      let kCount = 0;

      // Load original clauses ONLY
      for (let c = 0; c < this.clauseCount; c += 1) {
        if (this.clauseDeleted[c] != (0 as u8)) continue;
        if (this.clauseLearned[c] != (0 as u8)) continue;
        kId[kCount] = this.clauseId[c];
        kOff[kCount] = this.clauseOff[c];
        kLen[kCount] = this.clauseLen[c];
        kIsLrat[kCount] = 0 as u8;
        kCount += 1;
      }

      let vAssign = alloc(((this.numVars + 2) as usize) * 4) as i32*;
      let provedEmpty = false;

      for (let s = 0; s < this.lratCount; s += 1) {
        for (let v = 1; v <= this.numVars; v += 1) vAssign[v] = 0;
        let lOff = this.lratLitOff[s];
        let lLen = this.lratLitLen[s];
        let hOff = this.lratHintOff[s];
        let hLen = this.lratHintLen[s];

        // Assume negation of every literal in derived clause
        let tautology = false;
        for (let i = 0; i < lLen; i += 1) {
          let lit = this.lratLits[lOff + i];
          let v = satAbsI32(lit);
          let negSign = -1 if lit > 0 else 1;
          if (vAssign[v] == -negSign) { tautology = true; break; }
          vAssign[v] = negSign;
        }
        let derivedConflict = tautology;
        if (!derivedConflict) {
          for (let hi = 0; hi < hLen; hi += 1) {
            let hcid = this.lratHints[hOff + hi];
            let found = -1;
            for (let ki = 0; ki < kCount; ki += 1) {
              if (kId[ki] == hcid) { found = ki; break; }
            }
            if (found < 0) return false;
            let cOff = kOff[found];
            let cLen = kLen[found];
            let src = this.lratLits if kIsLrat[found] != (0 as u8) else this.litPool;
            let sat = false;
            let unassigned = 0;
            let unitLit = 0;
            for (let j = 0; j < cLen; j += 1) {
              let cl = src[cOff + j];
              let cv = satAbsI32(cl);
              let av = vAssign[cv];
              if (av == 0) {
                unassigned += 1;
                unitLit = cl;
              } else if ((cl > 0 && av == 1) || (cl < 0 && av == -1)) {
                sat = true;
                break;
              }
            }
            if (sat) continue;
            if (unassigned == 0) {
              derivedConflict = true;
              break;
            }
            if (unassigned == 1) {
              let uv = satAbsI32(unitLit);
              vAssign[uv] = 1 if unitLit > 0 else -1;
            } else {
              return false; // Hint clause is neither unit nor conflicting!
            }
          }
        }
        if (!derivedConflict) return false;
        // Register derived clause for subsequent steps
        kId[kCount] = this.lratClauseId[s];
        kOff[kCount] = lOff;
        kLen[kCount] = lLen;
        kIsLrat[kCount] = 1 as u8;
        kCount += 1;
        if (lLen == 0) provedEmpty = true;
      }
      return provedEmpty;
    }
  }

  lratStepCount(): i32 {
    return this.lratCount;
  }

  exportLratText(): String {
    let b = new ByteBuffer(256);
    unsafe {
      for (let s = 0; s < this.lratCount; s += 1) {
        b.writeDecimalI32(this.lratClauseId[s]);
        let lOff = this.lratLitOff[s];
        let lLen = this.lratLitLen[s];
        for (let i = 0; i < lLen; i += 1) {
          b.writeByte(' ' as u8);
          b.writeDecimalI32(this.lratLits[lOff + i]);
        }
        b.writeString(" 0" as u8*);
        let hOff = this.lratHintOff[s];
        let hLen = this.lratHintLen[s];
        for (let i = 0; i < hLen; i += 1) {
          b.writeByte(' ' as u8);
          b.writeDecimalI32(this.lratHints[hOff + i]);
        }
        b.writeString(" 0\n" as u8*);
      }
    }
    return String.new(b.data as usize, b.len as isize);
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// GC-free Incremental Lint Runner (`lint__*` hook registry, per-symbol QueryDb caching,
// transitive dirty-lint marking, time-sliced/budgeted iteration, related locations, & fault isolation).
// Ported from `packages/compiler/std/query/lint-runner.ms`.
import { alloc, arenaMark, arenaReset } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import {
  QueryDb,
  queryBeginCompute,
  queryCheckMemo,
  queryCollectDirty,
  queryCollectDirtyByName,
  queryCollectDirtyDomain,
  queryDbLiveMemos,
  queryEndCompute,
  queryGetInputPtr,
  queryMemoKeyId,
  queryMemoKind,
  queryMemoValLen,
  queryMemoValPtr,
} from "./query";
import {
  WorkspaceIndex,
  WsSymbol,
  wsGetSymbolById,
  wsSymbolAtIndex,
} from "./workspace-index";

export const LINT_Q_BASE: i32 = 20000;
export const LINT_STEP_DONE: i32 = 0;
export const LINT_STEP_TASK: i32 = 1;
export const LINT_STEP_YIELD: i32 = 2;

// Builtin lint catalog severities and categories (`MSW001`–`MSW018`).
export const LINT_SEV_INFO: i32 = 1;
export const LINT_SEV_WARNING: i32 = 2;
export const LINT_SEV_ERROR: i32 = 3;

export const LINT_CAT_CORRECTNESS: i32 = 1;
export const LINT_CAT_SUSPICIOUS: i32 = 2;
export const LINT_CAT_STYLE: i32 = 3;
export const LINT_CAT_PERF: i32 = 4;

export const MSW_RULE_COUNT: i32 = 18;
export const MSW_RULE_UNUSED_IMPORT: i32 = 1;
export const MSW_RULE_UNREACHABLE_CODE: i32 = 2;
export const MSW_RULE_EMPTY_CATCH: i32 = 3;
export const MSW_RULE_FLOAT_EQUALITY: i32 = 4;
export const MSW_RULE_PREFER_CONST: i32 = 5;
export const MSW_RULE_REDUNDANT_CAST: i32 = 6;
export const MSW_RULE_UNUSED_PRIVATE_MEMBER: i32 = 7;
export const MSW_RULE_SHADOWED_LOCAL: i32 = 8;
export const MSW_RULE_SELF_ASSIGNMENT: i32 = 9;
export const MSW_RULE_IDENTICAL_BRANCHES: i32 = 10;
export const MSW_RULE_CONST_CONDITION: i32 = 11;
export const MSW_RULE_REDUNDANT_BOOL: i32 = 12;
export const MSW_RULE_UNSIGNED_TAUTOLOGY: i32 = 13;
export const MSW_RULE_SUSPICIOUS_PRECEDENCE: i32 = 14;
export const MSW_RULE_EMPTY_BODY: i32 = 15;
export const MSW_RULE_LOSSY_NARROWING_CAST: i32 = 16;
export const MSW_RULE_IGNORED_CALL_RESULT: i32 = 17;
export const MSW_RULE_NEEDLESS_CLONE_TOSTRING: i32 = 18;

const MAX_LINT_RULES: i32 = 128;
const MAX_LINT_DIAGS: i32 = 1024;
const MAX_LINT_FAILURES: i32 = 128;
const MAX_DIRTY_SYMS: i32 = 1024;

export class LintRule {
  used: i32;
  ruleKind: i32;
  lintId: i32;
  tierMask: i32;
  severity: i32;
  nameOff: i32;
  nameLen: i32;
}

export class LintDiag {
  symbolId: i32;
  lintId: i32;
  severity: i32;
  startOffset: i32;
  endOffset: i32;
  relSymbolId: i32;
  relStartOffset: i32;
  relEndOffset: i32;
  code: i32;
  msgOff: i32;
  msgLen: i32;
}

export class LintFailure {
  used: i32;
  symbolId: i32;
  lintId: i32;
  errCode: i32;
}

export class LintRunner {
  wsPtr: WorkspaceIndex;
  dbPtr: usize;
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  diagsPtr: usize;
  diagCount: i32;
  diagCap: i32;
  failuresPtr: usize;
  failureCount: i32;
  failureCap: i32;
  strSlabPtr: u8*;
  strSlabOff: i32;
  strSlabCap: i32;
  dirtyPtr: i32*;
  dirtyCap: i32;
  dirtyCount: i32;
  filterResourceId: i32;
  cursorSymIdx: i32;
  cursorRuleIdx: i32;
  sliceSteps: i32;
  cacheHits: i32;
  recomputes: i32;
}

function lrRuleAt(lr: LintRunner, idx: i32): LintRule {
  let r: LintRule;
  unsafe { r = (lr.rulesPtr + ((idx as usize) * (sizeof(LintRule) as usize))) as LintRule; }
  return r;
}

function lrDiagAt(lr: LintRunner, idx: i32): LintDiag {
  let d: LintDiag;
  unsafe { d = (lr.diagsPtr + ((idx as usize) * (sizeof(LintDiag) as usize))) as LintDiag; }
  return d;
}

function lrFailAt(lr: LintRunner, idx: i32): LintFailure {
  let f: LintFailure;
  unsafe { f = (lr.failuresPtr + ((idx as usize) * (sizeof(LintFailure) as usize))) as LintFailure; }
  return f;
}

function lrInternMsg(lr: LintRunner, p: u8*, len: i32): i32 {
  if ((p as usize) == 0 || len <= 0) return -1;
  if (lr.strSlabOff + len + 1 > lr.strSlabCap) return -1;
  let off: i32 = lr.strSlabOff;
  copyBytes((lr.strSlabPtr as usize) + (off as usize), p as usize, len as usize);
  unsafe { lr.strSlabPtr[off + len] = 0u8; }
  lr.strSlabOff = off + len + 1;
  return off;
}

export function lintRunnerNew(ws: WorkspaceIndex, dbPtr: usize): LintRunner {
  let lr: LintRunner;
  unsafe { lr = alloc(sizeof(LintRunner) as usize) as LintRunner; }
  lr.wsPtr = ws;
  lr.dbPtr = dbPtr;
  lr.ruleCap = MAX_LINT_RULES;
  lr.rulesPtr = alloc((MAX_LINT_RULES as usize) * (sizeof(LintRule) as usize));
  lr.ruleCount = 0;
  lr.diagCap = MAX_LINT_DIAGS;
  lr.diagsPtr = alloc((MAX_LINT_DIAGS as usize) * (sizeof(LintDiag) as usize));
  lr.diagCount = 0;
  lr.failureCap = MAX_LINT_FAILURES;
  lr.failuresPtr = alloc((MAX_LINT_FAILURES as usize) * (sizeof(LintFailure) as usize));
  lr.failureCount = 0;
  lr.strSlabCap = 32768;
  unsafe { lr.strSlabPtr = alloc(32768) as u8*; }
  lr.strSlabOff = 0;
  lr.dirtyCap = MAX_DIRTY_SYMS;
  unsafe { lr.dirtyPtr = alloc((MAX_DIRTY_SYMS as usize) * 4) as i32*; }
  zeroBytes(lr.dirtyPtr as usize, (MAX_DIRTY_SYMS as usize) * 4);
  lr.dirtyCount = 0;
  lr.filterResourceId = -1;
  lr.cursorSymIdx = 0;
  lr.cursorRuleIdx = 0;
  lr.sliceSteps = 0;
  lr.cacheHits = 0;
  lr.recomputes = 0;
  return lr;
}

export function lintSetResourceFilter(lr: LintRunner, resourceId: i32): void {
  if ((lr as usize) == 0) return;
  lr.filterResourceId = resourceId;
}

export function lintRegisterRule(
  lr: LintRunner,
  ruleKind: i32,
  lintId: i32,
  tierMask: i32,
  severity: i32,
  namePtr: usize,
  nameLen: i32
): i32 {
  if ((lr as usize) == 0) return -1;
  if (lr.ruleCount >= lr.ruleCap) {
    let newCap: i32 = lr.ruleCap * 2;
    let elemSz: usize = sizeof(LintRule) as usize;
    let newBuf: usize = alloc((newCap as usize) * elemSz);
    copyBytes(newBuf, lr.rulesPtr, (lr.ruleCount as usize) * elemSz);
    lr.rulesPtr = newBuf;
    lr.ruleCap = newCap;
  }
  let r: LintRule = lrRuleAt(lr, lr.ruleCount);
  r.used = 1;
  r.ruleKind = ruleKind;
  r.lintId = lintId;
  r.tierMask = tierMask if tierMask != 0 else 1;
  r.severity = severity;
  let namePtrU8: u8* = null;
  unsafe { namePtrU8 = namePtr as u8*; }
  r.nameOff = lrInternMsg(lr, namePtrU8, nameLen);
  r.nameLen = nameLen if nameLen > 0 else 0;
  lr.ruleCount += 1;
  return lr.ruleCount - 1;
}

function growDirtySet(lr: LintRunner): void {
  let oldCap: i32 = lr.dirtyCap;
  let oldTbl: i32* = lr.dirtyPtr;
  let newCap: i32 = oldCap * 2;
  let newTbl: i32* = null;
  unsafe { newTbl = alloc((newCap as usize) * 4) as i32*; }
  zeroBytes(newTbl as usize, (newCap as usize) * 4);
  let mask: i32 = newCap - 1;
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < oldCap; i += 1) {
    let k: i32 = 0;
    unsafe { k = oldTbl[i]; }
    if (k > 0) {
      let slot: i32 = (k * 2654435761) & mask;
      unsafe {
        while (newTbl[slot] != 0) slot = (slot + 1) & mask;
        newTbl[slot] = k;
      }
      cnt += 1;
    }
  }
  lr.dirtyPtr = newTbl;
  lr.dirtyCap = newCap;
  lr.dirtyCount = cnt;
}

export function lintMarkSymbolDirty(lr: LintRunner, symId: i32): void {
  if ((lr as usize) == 0 || symId <= 0) return;
  if ((lr.dirtyCount + 1) * 2 >= lr.dirtyCap) growDirtySet(lr);
  let cap: i32 = lr.dirtyCap;
  let mask: i32 = cap - 1;
  let tbl: i32* = lr.dirtyPtr;
  let slot: i32 = (symId * 2654435761) & mask;
  let firstTomb: i32 = -1;
  for (let p: i32 = 0; p < cap; p += 1) {
    let cur: i32 = 0;
    unsafe { cur = tbl[slot]; }
    if (cur == symId) return;
    if (cur == 0) {
      unsafe { tbl[(firstTomb if firstTomb >= 0 else slot)] = symId; }
      lr.dirtyCount += 1;
      return;
    }
    if (cur < 0 && firstTomb < 0) firstTomb = slot;
    slot = (slot + 1) & mask;
  }
  if (firstTomb >= 0) {
    unsafe { tbl[firstTomb] = symId; }
    lr.dirtyCount += 1;
  }
}

function isSymMarkedDirty(lr: LintRunner, symId: i32): bool {
  if (symId <= 0) return false;
  let cap: i32 = lr.dirtyCap;
  let mask: i32 = cap - 1;
  let tbl: i32* = lr.dirtyPtr;
  let slot: i32 = (symId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p += 1) {
    let cur: i32 = 0;
    unsafe { cur = tbl[slot]; }
    if (cur == 0) return false;
    if (cur == symId) return true;
    slot = (slot + 1) & mask;
  }
  return false;
}

function clearSymDirty(lr: LintRunner, symId: i32): void {
  if (symId <= 0) return;
  let cap: i32 = lr.dirtyCap;
  let mask: i32 = cap - 1;
  let tbl: i32* = lr.dirtyPtr;
  let slot: i32 = (symId * 2654435761) & mask;
  for (let p: i32 = 0; p < cap; p += 1) {
    let cur: i32 = 0;
    unsafe { cur = tbl[slot]; }
    if (cur == 0) return;
    if (cur == symId) {
      unsafe { tbl[slot] = -1; }
      if (lr.dirtyCount > 0) lr.dirtyCount -= 1;
      return;
    }
    slot = (slot + 1) & mask;
  }
}

function markDirtyMemoList(lr: LintRunner, db: QueryDb, dirtyMemos: i32*, cnt: i32): i32 {
  let marked: i32 = 0;
  for (let i: i32 = 0; i < cnt; i += 1) {
    let mIdx: i32 = 0;
    unsafe { mIdx = dirtyMemos[i]; }
    let qk: i32 = queryMemoKind(db, mIdx);
    let depSym: i32 = queryMemoKeyId(db, mIdx);
    if (qk >= LINT_Q_BASE && depSym > 0) {
      lintMarkSymbolDirty(lr, depSym);
      marked += 1;
    }
  }
  return marked;
}

export function lintMarkDirtyTransitive(lr: LintRunner, seedSymId: i32): i32 {
  if ((lr as usize) == 0 || seedSymId <= 0) return 0;
  lintMarkSymbolDirty(lr, seedSymId);
  let marked: i32 = 1;
  if (lr.dbPtr != 0) {
    let db: QueryDb;
    unsafe { db = lr.dbPtr as QueryDb; }
    let maxOut: i32 = queryDbLiveMemos(db) + 64;
    let savedMark: usize = arenaMark();
    let dirtyMemos: i32* = null;
    unsafe { dirtyMemos = alloc((maxOut as usize) * 4) as i32*; }
    let cnt: i32 = queryCollectDirty(db, seedSymId, dirtyMemos as usize, maxOut);
    marked += markDirtyMemoList(lr, db, dirtyMemos, cnt);
    arenaReset(savedMark);
  }
  return marked;
}

export function lintMarkDomainDirtyTransitive(lr: LintRunner, domainId: i32): i32 {
  if ((lr as usize) == 0 || lr.dbPtr == 0) return 0;
  let db: QueryDb;
  unsafe { db = lr.dbPtr as QueryDb; }
  let maxOut: i32 = queryDbLiveMemos(db) + 64;
  let savedMark: usize = arenaMark();
  let dirtyMemos: i32* = null;
  unsafe { dirtyMemos = alloc((maxOut as usize) * 4) as i32*; }
  let cnt: i32 = queryCollectDirtyDomain(db, domainId, dirtyMemos as usize, maxOut);
  let marked: i32 = markDirtyMemoList(lr, db, dirtyMemos, cnt);
  arenaReset(savedMark);
  return marked;
}

export function lintMarkNameDirtyTransitive(lr: LintRunner, namePtr: usize, nameLen: i32): i32 {
  if ((lr as usize) == 0 || namePtr == 0 || nameLen <= 0 || lr.dbPtr == 0) return 0;
  let db: QueryDb;
  unsafe { db = lr.dbPtr as QueryDb; }
  let maxOut: i32 = queryDbLiveMemos(db) + 64;
  let savedMark: usize = arenaMark();
  let dirtyMemos: i32* = null;
  unsafe { dirtyMemos = alloc((maxOut as usize) * 4) as i32*; }
  let cnt: i32 = queryCollectDirtyByName(db, namePtr, nameLen, dirtyMemos as usize, maxOut);
  let marked: i32 = markDirtyMemoList(lr, db, dirtyMemos, cnt);
  arenaReset(savedMark);
  return marked;
}

export function lintClearDiags(lr: LintRunner): void {
  if ((lr as usize) == 0) return;
  lr.diagCount = 0;
}

export function lintEvictSymbolDiags(lr: LintRunner, symId: i32): i32 {
  if ((lr as usize) == 0 || symId <= 0) return 0;
  let w: i32 = 0;
  let removed: i32 = 0;
  let diagSize: usize = sizeof(LintDiag) as usize;
  for (let i: i32 = 0; i < lr.diagCount; i += 1) {
    let d: LintDiag = lrDiagAt(lr, i);
    if (d.symbolId == symId) {
      removed += 1;
      continue;
    }
    if (w != i) {
      copyBytes(
        lr.diagsPtr + ((w as usize) * diagSize),
        lr.diagsPtr + ((i as usize) * diagSize),
        diagSize
      );
    }
    w += 1;
  }
  lr.diagCount = w;
  return removed;
}

export function lintEmitDiag(
  lr: LintRunner,
  symId: i32,
  lintId: i32,
  severity: i32,
  startOff: i32,
  endOff: i32,
  relSymId: i32,
  relStartOff: i32,
  relEndOff: i32,
  code: i32,
  msgPtr: usize,
  msgLen: i32
): i32 {
  if ((lr as usize) == 0) return -1;
  if (lr.diagCount >= lr.diagCap) {
    let newCap: i32 = lr.diagCap * 2;
    let elemSz: usize = sizeof(LintDiag) as usize;
    let newBuf: usize = alloc((newCap as usize) * elemSz);
    copyBytes(newBuf, lr.diagsPtr, (lr.diagCount as usize) * elemSz);
    lr.diagsPtr = newBuf;
    lr.diagCap = newCap;
  }
  let idx: i32 = lr.diagCount;
  let d: LintDiag = lrDiagAt(lr, idx);
  d.symbolId = symId;
  d.lintId = lintId;
  d.severity = severity;
  d.startOffset = startOff;
  d.endOffset = endOff;
  d.relSymbolId = relSymId;
  d.relStartOffset = relStartOff;
  d.relEndOffset = relEndOff;
  d.code = code;
  let msgPtrU8: u8* = null;
  unsafe { msgPtrU8 = msgPtr as u8*; }
  d.msgOff = lrInternMsg(lr, msgPtrU8, msgLen);
  d.msgLen = msgLen if msgLen > 0 else 0;
  lr.diagCount += 1;
  return idx;
}

function lintQueryKind(lintId: i32, tierMask: i32): i32 {
  return LINT_Q_BASE + (lintId * 16) + (tierMask & 15);
}

export function lintCheckSymbolCache(
  lr: LintRunner,
  symId: i32,
  lintId: i32,
  tierMask: i32
): i32 {
  if ((lr as usize) == 0 || symId <= 0 || lr.dbPtr == 0) return 0;
  if (isSymMarkedDirty(lr, symId)) return 0;

  let db: QueryDb;
  unsafe { db = lr.dbPtr as QueryDb; }
  let qk: i32 = lintQueryKind(lintId, tierMask);
  let hit: i32 = queryCheckMemo(db, qk, symId);
  if (hit < 0) return 0;

  let p: usize = queryMemoValPtr(db, hit);
  let len: i32 = queryMemoValLen(db, hit);
  if (len >= 4) {
    let cnt: i32 = 0;
    unsafe { cnt = (p as i32*)[0]; }
    let pos: i32 = 4;
    for (let i: i32 = 0; i < cnt && pos + 32 <= len; i += 1) {
      let sev: i32 = 0;
      let sOff: i32 = 0;
      let eOff: i32 = 0;
      let rSym: i32 = 0;
      let rStart: i32 = 0;
      let rEnd: i32 = 0;
      let code: i32 = 0;
      let mLen: i32 = 0;
      unsafe {
        let rec: i32* = (p + (pos as usize)) as i32*;
        sev = rec[0];
        sOff = rec[1];
        eOff = rec[2];
        rSym = rec[3];
        rStart = rec[4];
        rEnd = rec[5];
        code = rec[6];
        mLen = rec[7];
      }
      pos += 32;
      let mPtr: usize = (p + (pos as usize)) if (mLen > 0 && pos + mLen <= len) else 0;
      lintEmitDiag(lr, symId, lintId, sev, sOff, eOff, rSym, rStart, rEnd, code, mPtr, mLen);
      pos += (mLen + 3) & ~3;
    }
  }
  lr.cacheHits += 1;
  return 1;
}

export function lintStoreSymbolCache(
  lr: LintRunner,
  symId: i32,
  lintId: i32,
  tierMask: i32,
  diagStartIdx: i32,
  diagEndIdx: i32
): i32 {
  if ((lr as usize) == 0 || symId <= 0 || lr.dbPtr == 0) return -1;

  let sIdx: i32 = 0 if diagStartIdx < 0 else diagStartIdx;
  let eIdx: i32 = lr.diagCount if diagEndIdx > lr.diagCount else diagEndIdx;
  let cnt: i32 = (eIdx - sIdx) if eIdx > sIdx else 0;

  let db: QueryDb;
  unsafe { db = lr.dbPtr as QueryDb; }
  let qk: i32 = lintQueryKind(lintId, tierMask);
  let mIdx: i32 = queryBeginCompute(db, qk, symId);
  if (mIdx < 0) return mIdx;
  queryGetInputPtr(db, symId);

  let capBytes: i32 = 4 + cnt * 96;
  let savedMark: usize = arenaMark();
  let buf: usize = alloc(capBytes as usize);
  unsafe { (buf as i32*)[0] = cnt; }
  let pos: i32 = 4;
  for (let i: i32 = sIdx; i < eIdx && pos + 32 <= capBytes; i += 1) {
    let d: LintDiag = lrDiagAt(lr, i);
    let mLen: i32 = d.msgLen;
    if (pos + 32 + ((mLen + 3) & ~3) > capBytes) mLen = 0;
    unsafe {
      let rec: i32* = (buf + (pos as usize)) as i32*;
      rec[0] = d.severity;
      rec[1] = d.startOffset;
      rec[2] = d.endOffset;
      rec[3] = d.relSymbolId;
      rec[4] = d.relStartOffset;
      rec[5] = d.relEndOffset;
      rec[6] = d.code;
      rec[7] = mLen;
    }
    pos += 32;
    if (mLen > 0 && d.msgOff >= 0) {
      copyBytes(
        buf + (pos as usize),
        (lr.strSlabPtr as usize) + (d.msgOff as usize),
        mLen as usize
      );
      pos += (mLen + 3) & ~3;
    }
  }
  let res: i32 = queryEndCompute(db, mIdx, buf, pos);
  arenaReset(savedMark);
  lr.recomputes += 1;
  return res;
}

export function lintRecordFailure(lr: LintRunner, symId: i32, lintId: i32, errCode: i32): i32 {
  if ((lr as usize) == 0) return -1;
  if (lr.failureCount >= lr.failureCap) {
    let newCap: i32 = lr.failureCap * 2;
    let elemSz: usize = sizeof(LintFailure) as usize;
    let newBuf: usize = alloc((newCap as usize) * elemSz);
    copyBytes(newBuf, lr.failuresPtr, (lr.failureCount as usize) * elemSz);
    lr.failuresPtr = newBuf;
    lr.failureCap = newCap;
  }
  let f: LintFailure = lrFailAt(lr, lr.failureCount);
  f.used = 1;
  f.symbolId = symId;
  f.lintId = lintId;
  f.errCode = errCode;
  lr.failureCount += 1;
  return 0;
}

export function lintFailureCount(lr: LintRunner): i32 {
  if ((lr as usize) == 0) return 0;
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < lr.failureCount; i += 1) {
    if (lrFailAt(lr, i).used != 0) cnt += 1;
  }
  return cnt;
}

export function lintClearFailures(lr: LintRunner, symId: i32): void {
  if ((lr as usize) == 0) return;
  for (let i: i32 = 0; i < lr.failureCount; i += 1) {
    let f: LintFailure = lrFailAt(lr, i);
    if (f.used != 0 && (symId <= 0 || f.symbolId == symId)) {
      f.used = 0;
    }
  }
}

export function lintResetCursor(lr: LintRunner): void {
  if ((lr as usize) == 0) return;
  lr.cursorSymIdx = 0;
  lr.cursorRuleIdx = 0;
  lr.sliceSteps = 0;
}

export function lintNextPendingTask(
  lr: LintRunner,
  tierMask: i32,
  maxSteps: i32,
  outSymIdPtr: i32*,
  outLintIdPtr: i32*
): i32 {
  if ((lr as usize) == 0 || (outSymIdPtr as usize) == 0 || (outLintIdPtr as usize) == 0) return LINT_STEP_DONE;
  let totalSyms: i32 = lr.wsPtr.symbolCount;

  while (lr.cursorSymIdx < totalSyms) {
    let sym: WsSymbol = wsSymbolAtIndex(lr.wsPtr, lr.cursorSymIdx);
    if ((sym as usize) == 0) {
      lr.cursorSymIdx += 1;
      lr.cursorRuleIdx = 0;
      continue;
    }
    if (lr.filterResourceId >= 0 && sym.resourceId != lr.filterResourceId) {
      lr.cursorSymIdx += 1;
      lr.cursorRuleIdx = 0;
      continue;
    }
    while (lr.cursorRuleIdx < lr.ruleCount) {
      let r: LintRule = lrRuleAt(lr, lr.cursorRuleIdx);
      if (r.used == 0 || (r.tierMask & tierMask) == 0 || (r.ruleKind >= 0 && sym.ruleKind != r.ruleKind)) {
        lr.cursorRuleIdx += 1;
        continue;
      }

      if (maxSteps > 0 && lr.sliceSteps >= maxSteps) {
        lr.sliceSteps = 0;
        return LINT_STEP_YIELD;
      }
      lr.cursorRuleIdx += 1;
      lr.sliceSteps += 1;

      if (lintCheckSymbolCache(lr, sym.id, r.lintId, tierMask) == 0) {
        unsafe {
          outSymIdPtr[0] = sym.id;
          outLintIdPtr[0] = r.lintId;
        }
        return LINT_STEP_TASK;
      }
    }
    clearSymDirty(lr, sym.id);
    lr.cursorSymIdx += 1;
    lr.cursorRuleIdx = 0;
  }
  lr.sliceSteps = 0;
  return LINT_STEP_DONE;
}

export function lintDiagCount(lr: LintRunner): i32 {
  if ((lr as usize) == 0) return 0;
  return lr.diagCount;
}

export function lintDiagCode(lr: LintRunner, idx: i32): i32 {
  if ((lr as usize) == 0 || idx < 0 || idx >= lr.diagCount) return 0;
  return lrDiagAt(lr, idx).code;
}

export function lintDiagSymbol(lr: LintRunner, idx: i32): i32 {
  if ((lr as usize) == 0 || idx < 0 || idx >= lr.diagCount) return -1;
  return lrDiagAt(lr, idx).symbolId;
}

export function lintDiagRelSymbol(lr: LintRunner, idx: i32): i32 {
  if ((lr as usize) == 0 || idx < 0 || idx >= lr.diagCount) return -1;
  return lrDiagAt(lr, idx).relSymbolId;
}

export function lintCacheHits(lr: LintRunner): i32 {
  if ((lr as usize) == 0) return 0;
  return lr.cacheHits;
}

export function lintRecomputes(lr: LintRunner): i32 {
  if ((lr as usize) == 0) return 0;
  return lr.recomputes;
}

export function lintResolveDiagRange(
  lr: LintRunner,
  diagIdx: i32,
  outStartPtr: i32*,
  outEndPtr: i32*
): i32 {
  if ((lr as usize) == 0 || (outStartPtr as usize) == 0 || (outEndPtr as usize) == 0) return 0;
  if (diagIdx < 0 || diagIdx >= lr.diagCount) return 0;
  let d: LintDiag = lrDiagAt(lr, diagIdx);
  if (d.endOffset > d.startOffset) {
    unsafe {
      outStartPtr[0] = d.startOffset;
      outEndPtr[0] = d.endOffset;
    }
    return 1;
  }
  if ((lr.wsPtr as usize) != 0 && d.symbolId > 0) {
    let sym: WsSymbol = wsGetSymbolById(lr.wsPtr, d.symbolId);
    if ((sym as usize) != 0) {
      unsafe {
        outStartPtr[0] = sym.startOffset;
        outEndPtr[0] = sym.endOffset;
      }
      return 1;
    }
  }
  unsafe {
    outStartPtr[0] = d.startOffset;
    outEndPtr[0] = d.endOffset;
  }
  return 0;
}

export function lintPreflight(lr: LintRunner, tierMask: i32): i32 {
  if ((lr as usize) == 0) return 0;
  let pending: i32 = 0;
  let totalSyms: i32 = lr.wsPtr.symbolCount;
  for (let s: i32 = 0; s < totalSyms; s += 1) {
    let sym: WsSymbol = wsSymbolAtIndex(lr.wsPtr, s);
    if ((sym as usize) == 0) continue;
    if (lr.filterResourceId >= 0 && sym.resourceId != lr.filterResourceId) continue;
    for (let rIdx: i32 = 0; rIdx < lr.ruleCount; rIdx += 1) {
      let r: LintRule = lrRuleAt(lr, rIdx);
      if (r.used == 0 || (r.tierMask & tierMask) == 0 || (r.ruleKind >= 0 && sym.ruleKind != r.ruleKind)) continue;
      if (lintCheckSymbolCache(lr, sym.id, r.lintId, tierMask) == 0) {
        pending += 1;
      }
    }
  }
  return pending;
}

// Builtin `MSW001`–`MSW018` rule registry metadata (GC-free, zero cross-module String globals).
export function lintCatalogCount(): i32 {
  return MSW_RULE_COUNT;
}

export function lintCatalogCodePtr(lintId: i32): usize {
  switch (lintId) {
    case 1: return "MSW001" as usize;
    case 2: return "MSW002" as usize;
    case 3: return "MSW003" as usize;
    case 4: return "MSW004" as usize;
    case 5: return "MSW005" as usize;
    case 6: return "MSW006" as usize;
    case 7: return "MSW007" as usize;
    case 8: return "MSW008" as usize;
    case 9: return "MSW009" as usize;
    case 10: return "MSW010" as usize;
    case 11: return "MSW011" as usize;
    case 12: return "MSW012" as usize;
    case 13: return "MSW013" as usize;
    case 14: return "MSW014" as usize;
    case 15: return "MSW015" as usize;
    case 16: return "MSW016" as usize;
    case 17: return "MSW017" as usize;
    case 18: return "MSW018" as usize;
    default: return "MSW000" as usize;
  }
}

export function lintCatalogCodeLen(lintId: i32): i32 {
  if (lintId >= 1 && lintId <= MSW_RULE_COUNT) return 6;
  return 0;
}

export function lintCatalogNamePtr(lintId: i32): usize {
  switch (lintId) {
    case 1: return "unused-import" as usize;
    case 2: return "unreachable-code" as usize;
    case 3: return "empty-catch" as usize;
    case 4: return "float-equality" as usize;
    case 5: return "prefer-const" as usize;
    case 6: return "redundant-cast" as usize;
    case 7: return "unused-private-member" as usize;
    case 8: return "shadowed-local" as usize;
    case 9: return "self-assignment" as usize;
    case 10: return "identical-branches" as usize;
    case 11: return "const-condition" as usize;
    case 12: return "redundant-bool" as usize;
    case 13: return "unsigned-tautology" as usize;
    case 14: return "suspicious-precedence" as usize;
    case 15: return "empty-body" as usize;
    case 16: return "lossy-narrowing-cast" as usize;
    case 17: return "ignored-call-result" as usize;
    case 18: return "needless-clone-tostring" as usize;
    default: return "unknown" as usize;
  }
}

export function lintCatalogNameLen(lintId: i32): i32 {
  switch (lintId) {
    case 1: return 13;
    case 2: return 16;
    case 3: return 11;
    case 4: return 14;
    case 5: return 12;
    case 6: return 14;
    case 7: return 21;
    case 8: return 14;
    case 9: return 15;
    case 10: return 18;
    case 11: return 15;
    case 12: return 14;
    case 13: return 18;
    case 14: return 21;
    case 15: return 10;
    case 16: return 20;
    case 17: return 19;
    case 18: return 23;
    default: return 7;
  }
}

export function lintCatalogCategory(lintId: i32): i32 {
  switch (lintId) {
    case 1: return LINT_CAT_STYLE;
    case 2: return LINT_CAT_CORRECTNESS;
    case 3: return LINT_CAT_SUSPICIOUS;
    case 4: return LINT_CAT_SUSPICIOUS;
    case 5: return LINT_CAT_STYLE;
    case 6: return LINT_CAT_STYLE;
    case 7: return LINT_CAT_STYLE;
    case 8: return LINT_CAT_SUSPICIOUS;
    case 9: return LINT_CAT_CORRECTNESS;
    case 10: return LINT_CAT_SUSPICIOUS;
    case 11: return LINT_CAT_CORRECTNESS;
    case 12: return LINT_CAT_STYLE;
    case 13: return LINT_CAT_CORRECTNESS;
    case 14: return LINT_CAT_SUSPICIOUS;
    case 15: return LINT_CAT_SUSPICIOUS;
    case 16: return LINT_CAT_SUSPICIOUS;
    case 17: return LINT_CAT_SUSPICIOUS;
    case 18: return LINT_CAT_PERF;
    default: return LINT_CAT_STYLE;
  }
}

export function lintCatalogSeverity(lintId: i32): i32 {
  if (lintId >= 1 && lintId <= MSW_RULE_COUNT) return LINT_SEV_WARNING;
  return LINT_SEV_INFO;
}

export function lintCatalogAutoFixable(lintId: i32): i32 {
  if (
    lintId == MSW_RULE_UNUSED_IMPORT ||
    lintId == MSW_RULE_PREFER_CONST ||
    lintId == MSW_RULE_REDUNDANT_CAST ||
    lintId == MSW_RULE_SELF_ASSIGNMENT ||
    lintId == MSW_RULE_REDUNDANT_BOOL
  ) {
    return 1;
  }
  return 0;
}

export function lintRegisterBuiltinRules(lr: LintRunner, tierMask: i32): i32 {
  if ((lr as usize) == 0) return 0;
  let added: i32 = 0;
  for (let id: i32 = 1; id <= MSW_RULE_COUNT; id += 1) {
    let sev = lintCatalogSeverity(id);
    let idx = lintRegisterRule(lr, -1, id, tierMask, sev, lintCatalogNamePtr(id), lintCatalogNameLen(id));
    if (idx >= 0) added += 1;
  }
  return added;
}

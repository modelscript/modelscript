// SPDX-License-Identifier: AGPL-3.0-or-later
// GC-free Incremental Lint Runner (`lint__*` hook registry, per-symbol QueryDb caching,
// transitive dirty-lint marking, time-sliced/budgeted iteration, related locations, & fault isolation).
// Ported from `packages/runtime/src/workspace/query_engine/lint_runner.ts`.
import { stdAlloc } from "../alloc/arena";
import {
  queryBeginCompute,
  queryCheckMemo,
  queryCollectDirty,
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
  wsSymbolCount,
} from "./workspace-index";

export const LINT_Q_BASE: i32 = 20000;
export const LINT_STEP_DONE: i32 = 0;
export const LINT_STEP_TASK: i32 = 1;
export const LINT_STEP_YIELD: i32 = 2;

const MAX_LINT_RULES: i32 = 128;
const MAX_LINT_DIAGS: i32 = 1024;
const MAX_LINT_FAILURES: i32 = 128;
const MAX_DIRTY_SYMS: i32 = 1024;

export struct LintRule {
  used: i32;
  ruleKind: i32;
  lintId: i32;
  tierMask: i32;
  severity: i32;
  nameOff: i32;
  nameLen: i32;
}

export struct LintDiag {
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

export struct LintFailure {
  used: i32;
  symbolId: i32;
  lintId: i32;
  errCode: i32;
}

export struct LintRunner {
  wsPtr: usize;
  dbPtr: usize;
  rulesPtr: usize;
  ruleCount: i32;
  diagsPtr: usize;
  diagCount: i32;
  failuresPtr: usize;
  failureCount: i32;
  strSlabPtr: usize;
  strSlabOff: i32;
  strSlabCap: i32;
  dirtyPtr: usize;
  cursorSymIdx: i32;
  cursorRuleIdx: i32;
  sliceSteps: i32;
  cacheHits: i32;
  recomputes: i32;
}

function lrRuleAt(lr: LintRunner, idx: i32): LintRule {
  return changetype<LintRule>(lr.rulesPtr + ((idx * sizeof(LintRule)) as usize));
}

function lrDiagAt(lr: LintRunner, idx: i32): LintDiag {
  return changetype<LintDiag>(lr.diagsPtr + ((idx * sizeof(LintDiag)) as usize));
}

function lrFailAt(lr: LintRunner, idx: i32): LintFailure {
  return changetype<LintFailure>(lr.failuresPtr + ((idx * sizeof(LintFailure)) as usize));
}

function lrInternMsg(lr: LintRunner, ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return -1;
  if (lr.strSlabOff + len + 1 > lr.strSlabCap) return -1;
  let off: i32 = lr.strSlabOff;
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(lr.strSlabPtr + ((off + i) as usize), load<u8>(ptr + (i as usize)));
  }
  store<u8>(lr.strSlabPtr + ((off + len) as usize), 0);
  lr.strSlabOff = off + len + 1;
  return off;
}

export function lintRunnerNew(wsPtr: usize, dbPtr: usize): usize {
  let ptr: usize = stdAlloc(sizeof(LintRunner));
  let lr: LintRunner = changetype<LintRunner>(ptr);
  lr.wsPtr = wsPtr;
  lr.dbPtr = dbPtr;
  lr.rulesPtr = stdAlloc(MAX_LINT_RULES * sizeof(LintRule));
  lr.ruleCount = 0;
  lr.diagsPtr = stdAlloc(MAX_LINT_DIAGS * sizeof(LintDiag));
  lr.diagCount = 0;
  lr.failuresPtr = stdAlloc(MAX_LINT_FAILURES * sizeof(LintFailure));
  lr.failureCount = 0;
  lr.strSlabCap = 32768;
  lr.strSlabPtr = stdAlloc(32768);
  lr.strSlabOff = 0;
  lr.dirtyPtr = stdAlloc(MAX_DIRTY_SYMS);
  lr.cursorSymIdx = 0;
  lr.cursorRuleIdx = 0;
  lr.sliceSteps = 0;
  lr.cacheHits = 0;
  lr.recomputes = 0;
  return ptr;
}

export function lintRegisterRule(
  lrPtr: usize,
  ruleKind: i32,
  lintId: i32,
  tierMask: i32,
  severity: i32,
  namePtr: usize,
  nameLen: i32
): i32 {
  if (lrPtr == 0) return -1;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  if (lr.ruleCount >= MAX_LINT_RULES) return -1;
  let r: LintRule = lrRuleAt(lr, lr.ruleCount);
  r.used = 1;
  r.ruleKind = ruleKind;
  r.lintId = lintId;
  r.tierMask = tierMask != 0 ? tierMask : 1;
  r.severity = severity;
  r.nameOff = lrInternMsg(lr, namePtr, nameLen);
  r.nameLen = nameLen > 0 ? nameLen : 0;
  lr.ruleCount += 1;
  return lr.ruleCount - 1;
}

export function lintMarkSymbolDirty(lrPtr: usize, symId: i32): void {
  if (lrPtr == 0 || symId <= 0) return;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  let slot: i32 = symId & (MAX_DIRTY_SYMS - 1);
  store<u8>(lr.dirtyPtr + (slot as usize), 1);
}

function isSymMarkedDirty(lr: LintRunner, symId: i32): bool {
  let slot: i32 = symId & (MAX_DIRTY_SYMS - 1);
  return (load<u8>(lr.dirtyPtr + (slot as usize)) as i32) != 0;
}

function clearSymDirty(lr: LintRunner, symId: i32): void {
  let slot: i32 = symId & (MAX_DIRTY_SYMS - 1);
  store<u8>(lr.dirtyPtr + (slot as usize), 0);
}

export function lintMarkDirtyTransitive(lrPtr: usize, seedSymId: i32): i32 {
  if (lrPtr == 0 || seedSymId <= 0) return 0;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  lintMarkSymbolDirty(lrPtr, seedSymId);
  let marked: i32 = 1;
  if (lr.dbPtr != 0) {
    let dirtyMemos: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
    let cnt: i32 = queryCollectDirty(lr.dbPtr, seedSymId, dirtyMemos, 256);
    for (let i: i32 = 0; i < cnt; i++) {
      let mIdx: i32 = dirtyMemos[i];
      let qk: i32 = queryMemoKind(lr.dbPtr, mIdx);
      let depSym: i32 = queryMemoKeyId(lr.dbPtr, mIdx);
      if (qk >= LINT_Q_BASE && depSym > 0) {
        lintMarkSymbolDirty(lrPtr, depSym);
        marked += 1;
      }
    }
  }
  return marked;
}

export function lintClearDiags(lrPtr: usize): void {
  if (lrPtr == 0) return;
  changetype<LintRunner>(lrPtr).diagCount = 0;
}

export function lintEmitDiag(
  lrPtr: usize,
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
  if (lrPtr == 0) return -1;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  if (lr.diagCount >= MAX_LINT_DIAGS) return -1;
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
  d.msgOff = lrInternMsg(lr, msgPtr, msgLen);
  d.msgLen = msgLen > 0 ? msgLen : 0;
  lr.diagCount += 1;
  return idx;
}

function lintQueryKind(lintId: i32, tierMask: i32): i32 {
  return LINT_Q_BASE + (lintId * 16) + (tierMask & 15);
}

export function lintCheckSymbolCache(
  lrPtr: usize,
  symId: i32,
  lintId: i32,
  tierMask: i32
): i32 {
  if (lrPtr == 0 || symId <= 0) return 0;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  if (lr.dbPtr == 0) return 0;
  if (isSymMarkedDirty(lr, symId)) return 0;

  let qk: i32 = lintQueryKind(lintId, tierMask);
  let hit: i32 = queryCheckMemo(lr.dbPtr, qk, symId);
  if (hit < 0) return 0;

  let p: usize = queryMemoValPtr(lr.dbPtr, hit);
  let len: i32 = queryMemoValLen(lr.dbPtr, hit);
  if (len >= 4) {
    let cnt: i32 = load<i32>(p);
    let pos: i32 = 4;
    for (let i: i32 = 0; i < cnt && pos + 36 <= len; i++) {
      let sev: i32 = load<i32>(p + (pos as usize));
      let sOff: i32 = load<i32>(p + ((pos + 4) as usize));
      let eOff: i32 = load<i32>(p + ((pos + 8) as usize));
      let rSym: i32 = load<i32>(p + ((pos + 12) as usize));
      let rStart: i32 = load<i32>(p + ((pos + 16) as usize));
      let rEnd: i32 = load<i32>(p + ((pos + 20) as usize));
      let code: i32 = load<i32>(p + ((pos + 24) as usize));
      let mLen: i32 = load<i32>(p + ((pos + 28) as usize));
      pos += 32;
      let mPtr: usize = (mLen > 0 && pos + mLen <= len) ? (p + (pos as usize)) : 0;
      lintEmitDiag(lrPtr, symId, lintId, sev, sOff, eOff, rSym, rStart, rEnd, code, mPtr, mLen);
      pos += (mLen + 3) & ~3;
    }
  }
  lr.cacheHits += 1;
  return 1;
}

export function lintStoreSymbolCache(
  lrPtr: usize,
  symId: i32,
  lintId: i32,
  tierMask: i32,
  diagStartIdx: i32,
  diagEndIdx: i32
): i32 {
  if (lrPtr == 0 || symId <= 0) return -1;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  if (lr.dbPtr == 0) return -1;

  let sIdx: i32 = diagStartIdx < 0 ? 0 : diagStartIdx;
  let eIdx: i32 = diagEndIdx > lr.diagCount ? lr.diagCount : diagEndIdx;
  let cnt: i32 = eIdx > sIdx ? (eIdx - sIdx) : 0;

  let qk: i32 = lintQueryKind(lintId, tierMask);
  let mIdx: i32 = queryBeginCompute(lr.dbPtr, qk, symId);
  if (mIdx < 0) return mIdx;
  queryGetInputPtr(lr.dbPtr, symId);

  let capBytes: i32 = 4 + cnt * 96;
  let buf: usize = stdAlloc(capBytes);
  store<i32>(buf, cnt);
  let pos: i32 = 4;
  for (let i: i32 = sIdx; i < eIdx && pos + 36 <= capBytes; i++) {
    let d: LintDiag = lrDiagAt(lr, i);
    store<i32>(buf + (pos as usize), d.severity);
    store<i32>(buf + ((pos + 4) as usize), d.startOffset);
    store<i32>(buf + ((pos + 8) as usize), d.endOffset);
    store<i32>(buf + ((pos + 12) as usize), d.relSymbolId);
    store<i32>(buf + ((pos + 16) as usize), d.relStartOffset);
    store<i32>(buf + ((pos + 20) as usize), d.relEndOffset);
    store<i32>(buf + ((pos + 24) as usize), d.code);
    let mLen: i32 = d.msgLen;
    if (pos + 32 + ((mLen + 3) & ~3) > capBytes) mLen = 0;
    store<i32>(buf + ((pos + 28) as usize), mLen);
    pos += 32;
    if (mLen > 0 && d.msgOff >= 0) {
      let srcP: usize = lr.strSlabPtr + (d.msgOff as usize);
      for (let k: i32 = 0; k < mLen; k++) {
        store<u8>(buf + ((pos + k) as usize), load<u8>(srcP + (k as usize)));
      }
      pos += (mLen + 3) & ~3;
    }
  }
  let res: i32 = queryEndCompute(lr.dbPtr, mIdx, buf, pos);
  clearSymDirty(lr, symId);
  lr.recomputes += 1;
  return res;
}

export function lintRecordFailure(lrPtr: usize, symId: i32, lintId: i32, errCode: i32): i32 {
  if (lrPtr == 0) return -1;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  if (lr.failureCount >= MAX_LINT_FAILURES) return -1;
  let f: LintFailure = lrFailAt(lr, lr.failureCount);
  f.used = 1;
  f.symbolId = symId;
  f.lintId = lintId;
  f.errCode = errCode;
  lr.failureCount += 1;
  return 0;
}

export function lintFailureCount(lrPtr: usize): i32 {
  if (lrPtr == 0) return 0;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < lr.failureCount; i++) {
    if (lrFailAt(lr, i).used != 0) cnt += 1;
  }
  return cnt;
}

export function lintClearFailures(lrPtr: usize, symId: i32): void {
  if (lrPtr == 0) return;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  for (let i: i32 = 0; i < lr.failureCount; i++) {
    let f: LintFailure = lrFailAt(lr, i);
    if (f.used != 0 && (symId <= 0 || f.symbolId == symId)) {
      f.used = 0;
    }
  }
}

export function lintResetCursor(lrPtr: usize): void {
  if (lrPtr == 0) return;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  lr.cursorSymIdx = 0;
  lr.cursorRuleIdx = 0;
  lr.sliceSteps = 0;
}

export function lintNextPendingTask(
  lrPtr: usize,
  tierMask: i32,
  maxSteps: i32,
  outSymIdPtr: ptr<i32>,
  outLintIdPtr: ptr<i32>
): i32 {
  if (lrPtr == 0 || outSymIdPtr == 0 || outLintIdPtr == 0) return LINT_STEP_DONE;
  let lr: LintRunner = changetype<LintRunner>(lrPtr);
  let ws: WorkspaceIndex = changetype<WorkspaceIndex>(lr.wsPtr);
  let totalSyms: i32 = ws.symbolCount;

  while (lr.cursorSymIdx < totalSyms) {
    let sp: usize = wsSymbolAtIndex(lr.wsPtr, lr.cursorSymIdx);
    if (sp == 0) {
      lr.cursorSymIdx += 1;
      lr.cursorRuleIdx = 0;
      continue;
    }
    let sym: WsSymbol = changetype<WsSymbol>(sp);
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

      if (lintCheckSymbolCache(lrPtr, sym.id, r.lintId, tierMask) == 0) {
        outSymIdPtr[0] = sym.id;
        outLintIdPtr[0] = r.lintId;
        return LINT_STEP_TASK;
      }
    }
    lr.cursorSymIdx += 1;
    lr.cursorRuleIdx = 0;
  }
  lr.sliceSteps = 0;
  return LINT_STEP_DONE;
}

export function lintDiagCount(lrPtr: usize): i32 {
  return lrPtr == 0 ? 0 : changetype<LintRunner>(lrPtr).diagCount;
}

export function lintDiagCode(lrPtr: usize, idx: i32): i32 {
  if (lrPtr == 0 || idx < 0 || idx >= changetype<LintRunner>(lrPtr).diagCount) return 0;
  return lrDiagAt(changetype<LintRunner>(lrPtr), idx).code;
}

export function lintDiagSymbol(lrPtr: usize, idx: i32): i32 {
  if (lrPtr == 0 || idx < 0 || idx >= changetype<LintRunner>(lrPtr).diagCount) return -1;
  return lrDiagAt(changetype<LintRunner>(lrPtr), idx).symbolId;
}

export function lintDiagRelSymbol(lrPtr: usize, idx: i32): i32 {
  if (lrPtr == 0 || idx < 0 || idx >= changetype<LintRunner>(lrPtr).diagCount) return -1;
  return lrDiagAt(changetype<LintRunner>(lrPtr), idx).relSymbolId;
}

export function lintCacheHits(lrPtr: usize): i32 {
  return lrPtr == 0 ? 0 : changetype<LintRunner>(lrPtr).cacheHits;
}

export function lintRecomputes(lrPtr: usize): i32 {
  return lrPtr == 0 ? 0 : changetype<LintRunner>(lrPtr).recomputes;
}

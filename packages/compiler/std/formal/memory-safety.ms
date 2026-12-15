// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Syntax Formal Memory Safety Engine:
//   Stage 1: Polonius-style Datalog (datalog.ms) + Andersen Alias (dataflow.ms)
//   Stage 2: Guard-Correlated SAT (reasoner.ms) + Relational Index/Bounds Octagons (octagon.ms)
//   Stage 3: Separation-Logic Shape & Bi-Abduction Kernel (PTS / LSEG / DLSEG)
//   Graduated Ownership Tiers: Stack/Arena (0), Unique/Perceus-Reuse (1), Shared ARC (2)

import { stdAlloc } from "../alloc/arena";
import {
  dlAddFact,
  dlAddJoinRule,
  dlAddNegRule,
  dlEvalFixedPoint,
  dlFactProv,
  dlFindFact,
  dlNew,
} from "./datalog";
import {
  aliasAddAlloc,
  aliasAddCopy,
  aliasAddLoad,
  aliasAddStore,
  aliasMayAlias,
  aliasNew,
  aliasPtsHi,
  aliasPtsLo,
  aliasSolve,
} from "./dataflow";
import {
  Octagon,
  octAddDiff,
  octAddLower,
  octAddUpper,
  octClose,
  octNew,
  octWiden,
} from "./octagon";
import {
  reasonerAddBoolClause,
  reasonerCheckConsistent,
  reasonerNew,
} from "./reasoner";

// Violation codes
export const MEM_ERR_USE_AFTER_FREE: i32 = 1;
export const MEM_ERR_DOUBLE_FREE: i32 = 2;
export const MEM_ERR_USE_AFTER_MOVE: i32 = 3;
export const MEM_ERR_MUT_ALIAS: i32 = 4;
export const MEM_ERR_DANGLING_ESCAPE: i32 = 5;
export const MEM_ERR_OOB: i32 = 6;
export const MEM_ERR_NULL_DEREF: i32 = 7;
export const MEM_WARN_LEAK: i32 = 8;
export const MEM_ERR_DATA_RACE: i32 = 9;
export const MEM_ERR_UNSAFE_RAW_PTR: i32 = 10;
export const MEM_ERR_UNSAFE_FFI: i32 = 11;
export const MEM_ERR_UNSAFE_INDIRECT: i32 = 12;
export const MEM_ERR_CONSERVATIVE_TOP: i32 = 13;
export const MEM_ERR_UNSAFE_GLOBAL_MUT: i32 = 14;

// Graduated lowering tiers
export const MEM_TIER_STACK: i32 = 0;
export const MEM_TIER_UNIQUE: i32 = 1;
export const MEM_TIER_SHARED_ARC: i32 = 2;

// Function summary parameter role bitflags
export const ROLE_READ: i32 = 1;
export const ROLE_MUT_BORROW: i32 = 2;
export const ROLE_CONSUMED: i32 = 4;
export const ROLE_ESCAPES: i32 = 8;

// Datalog predicate IDs (1..255)
const P_EDGE: i32 = 1;
const P_REACH: i32 = 2;
const P_FREED_AT: i32 = 3;
const P_FREED_CAND: i32 = 4;
const P_FREED_LIVE: i32 = 5;
const P_MOVED_AT: i32 = 6;
const P_MOVED_CAND: i32 = 7;
const P_MOVED_LIVE: i32 = 8;
const P_REINIT_AT: i32 = 9;

// Event kinds
const EV_ALLOC: i32 = 1;
const EV_COPY: i32 = 2;
const EV_MOVE: i32 = 3;
const EV_FREE: i32 = 4;
const EV_BORROW: i32 = 5;
const EV_READ: i32 = 6;
const EV_WRITE: i32 = 7;
const EV_RETURN: i32 = 8;
const EV_ESCAPE: i32 = 9;
const EV_IDX_READ: i32 = 10;
const EV_IDX_WRITE: i32 = 11;
const EV_NULL_CHECK: i32 = 12;
const EV_THREAD_ACCESS: i32 = 13;
const EV_CUSTOM_VIOL: i32 = 14;

export struct MemEvent {
  kind: i32;
  pt: i32;
  varId: i32;
  arg2: i32;     // srcVar / targetVar / idxOctVar / isStack
  arg3: i32;     // sizeBytes / isMut / isWrite
  guardLit: i32; // signed SAT literal (0 = unconditional)
  line: i32;
  provBit: i32;  // 1 << (tok % 30)
  fieldId: i32;  // -1 = whole object, >= 0 = field hash
  boundsProved: i32;
  threadId: i32; // -1 = single-thread, >= 0 = thread/workgroup id
  octSnap: usize;
}

export struct MemViolation {
  code: i32;
  point: i32;
  varId: i32;
  otherVarId: i32;
  line: i32;
  killLine: i32;
  prov: i32;
  discharged: i32;
}

export struct FnOwnershipSummary {
  fnIdx: i32;
  paramCount: i32;
  paramRolesLo: i32; // 4 bits per param (params 0..7)
  paramRolesHi: i32; // 4 bits per param (params 8..15)
  returnRole: i32;
  summaryHash: i32;
}

export struct MemCtx {
  maxVars: i32;
  maxPoints: i32;
  dlPtr: usize;
  aliasPtr: usize;
  octPtr: usize;
  curSnapPtr: usize;
  nextHeapObjId: i32;
  nextTok: i32;

  eventsPtr: usize;
  eventCount: i32;
  eventCap: i32;

  violsPtr: usize;
  violCount: i32;
  violCap: i32;

  varIsStackPtr: usize;
  varSizePtr: usize;
  varFirstPtPtr: usize;
  varLastUsePtPtr: usize;
  varEscapedPtr: usize;
  varReturnedPtr: usize;
  varTierPtr: usize;
  varCapPtr: usize;
  varCapOctPtr: usize;
  varReuseSrcPtr: usize;
  varReusedByPtr: usize;
  varNonNullPtr: usize;
  varAllocatedPtr: usize;
  varKillGuardPtr: usize;
  varKillPtPtr: usize;
  varKillLinePtr: usize;
  varMoveGuardPtr: usize;
  varMovePtPtr: usize;
  varMoveLinePtr: usize;

  shapePtr: usize;
  shapeVerifiedCount: i32;
  shapeBiAbducedCount: i32;

  activeViolCount: i32;
  dischargedCount: i32;
  boundsProvedCount: i32;
  reusePairCount: i32;
  overflowed: i32;
}

@unsafe
function getI32Slot(base: usize, idx: i32): i32 {
  return load<i32>(base + ((idx * 4) as usize));
}

@unsafe
function setI32Slot(base: usize, idx: i32, val: i32): void {
  store<i32>(base + ((idx * 4) as usize), val);
}

function evAt(ctx: MemCtx, idx: i32): MemEvent {
  return changetype<MemEvent>(ctx.eventsPtr + ((idx * sizeof(MemEvent)) as usize));
}

function violAt(ctx: MemCtx, idx: i32): MemViolation {
  return changetype<MemViolation>(ctx.violsPtr + ((idx * sizeof(MemViolation)) as usize));
}

function nextProvMask(ctx: MemCtx): i32 {
  let tok: i32 = ctx.nextTok % 30;
  ctx.nextTok += 1;
  return 1 << tok;
}

function setupDatalogRules(dlPtr: usize): void {
  // Stratum 0: CFG transitive reachability
  dlAddJoinRule(dlPtr, 0, P_REACH, P_EDGE, -1, 0, 0, 1, 2, 0);
  dlAddJoinRule(dlPtr, 0, P_REACH, P_REACH, P_EDGE, 2, 1, 1, 5, 0);

  // Stratum 1: Freed propagation (killed by P_REINIT_AT)
  dlAddJoinRule(dlPtr, 1, P_FREED_LIVE, P_FREED_AT, -1, 0, 0, 1, 2, 0);
  dlAddJoinRule(dlPtr, 1, P_FREED_CAND, P_FREED_LIVE, P_EDGE, 2, 1, 1, 5, 0);
  dlAddNegRule(dlPtr, 1, P_FREED_LIVE, P_FREED_CAND, P_REINIT_AT, 1, 1, 2, 2, 1, 2, 0);

  // Stratum 1: Moved propagation (killed by P_REINIT_AT)
  dlAddJoinRule(dlPtr, 1, P_MOVED_LIVE, P_MOVED_AT, -1, 0, 0, 1, 2, 0);
  dlAddJoinRule(dlPtr, 1, P_MOVED_CAND, P_MOVED_LIVE, P_EDGE, 2, 1, 1, 5, 0);
  dlAddNegRule(dlPtr, 1, P_MOVED_LIVE, P_MOVED_CAND, P_REINIT_AT, 1, 1, 2, 2, 1, 2, 0);
}

export function memNew(maxVars: i32, maxPoints: i32): usize {
  let mv: i32 = maxVars > 8 ? maxVars : 64;
  let mp: i32 = maxPoints > 8 ? maxPoints : 256;
  let cp: usize = stdAlloc(sizeof(MemCtx));
  let ctx: MemCtx = changetype<MemCtx>(cp);

  ctx.maxVars = mv;
  ctx.maxPoints = mp;
  ctx.dlPtr = dlNew(mp * 8 + mv * 8 + 512, 32);
  setupDatalogRules(ctx.dlPtr);
  ctx.aliasPtr = aliasNew(mv, mv * 4 + 64);
  ctx.octPtr = octNew(mv > 32 ? 32 : mv);
  ctx.nextHeapObjId = 0;
  ctx.nextTok = 0;

  ctx.eventCap = mp * 4 + 128;
  ctx.eventCount = 0;
  ctx.eventsPtr = stdAlloc(ctx.eventCap * sizeof(MemEvent));

  ctx.violCap = 128;
  ctx.violCount = 0;
  ctx.violsPtr = stdAlloc(ctx.violCap * sizeof(MemViolation));

  ctx.varIsStackPtr = stdAlloc(mv * 4);
  ctx.varSizePtr = stdAlloc(mv * 4);
  ctx.varFirstPtPtr = stdAlloc(mv * 4);
  ctx.varLastUsePtPtr = stdAlloc(mv * 4);
  ctx.varEscapedPtr = stdAlloc(mv * 4);
  ctx.varReturnedPtr = stdAlloc(mv * 4);
  ctx.varTierPtr = stdAlloc(mv * 4);
  ctx.varCapPtr = stdAlloc(mv * 4);
  ctx.varCapOctPtr = stdAlloc(mv * 4);
  ctx.varReuseSrcPtr = stdAlloc(mv * 4);
  ctx.varReusedByPtr = stdAlloc(mv * 4);
  ctx.varNonNullPtr = stdAlloc(mv * 4);
  ctx.varAllocatedPtr = stdAlloc(mv * 4);
  ctx.varKillGuardPtr = stdAlloc(mv * 4);
  ctx.varKillPtPtr = stdAlloc(mv * 4);
  ctx.varKillLinePtr = stdAlloc(mv * 4);
  ctx.varMoveGuardPtr = stdAlloc(mv * 4);
  ctx.varMovePtPtr = stdAlloc(mv * 4);
  ctx.varMoveLinePtr = stdAlloc(mv * 4);
  ctx.shapePtr = shapeNew(mv > 64 ? mv : 64);

  for (let i: i32 = 0; i < mv; i++) {
    setI32Slot(ctx.varFirstPtPtr, i, -1);
    setI32Slot(ctx.varLastUsePtPtr, i, -1);
    setI32Slot(ctx.varTierPtr, i, MEM_TIER_STACK);
    setI32Slot(ctx.varCapPtr, i, -1);
    setI32Slot(ctx.varCapOctPtr, i, -1);
    setI32Slot(ctx.varReuseSrcPtr, i, -1);
    setI32Slot(ctx.varReusedByPtr, i, -1);
    setI32Slot(ctx.varKillPtPtr, i, -1);
    setI32Slot(ctx.varKillLinePtr, i, 0);
    setI32Slot(ctx.varMovePtPtr, i, -1);
    setI32Slot(ctx.varMoveLinePtr, i, 0);
  }

  return cp;
}

function recordEventField(
  ctx: MemCtx,
  kind: i32,
  pt: i32,
  varId: i32,
  arg2: i32,
  arg3: i32,
  guardLit: i32,
  line: i32,
  provBit: i32,
  fieldId: i32
): void {
  if (ctx.eventCount >= ctx.eventCap) return;
  let ev: MemEvent = evAt(ctx, ctx.eventCount);
  ev.kind = kind;
  ev.pt = pt;
  ev.varId = varId;
  ev.arg2 = arg2;
  ev.arg3 = arg3;
  ev.guardLit = guardLit;
  ev.line = line;
  ev.provBit = provBit;
  ev.fieldId = fieldId;
  ev.boundsProved = 0;
  ev.threadId = -1;
  ev.octSnap = ctx.curSnapPtr;
  ctx.eventCount += 1;
}

function recordEvent(
  ctx: MemCtx,
  kind: i32,
  pt: i32,
  varId: i32,
  arg2: i32,
  arg3: i32,
  guardLit: i32,
  line: i32,
  provBit: i32
): void {
  recordEventField(ctx, kind, pt, varId, arg2, arg3, guardLit, line, provBit, -1);
}

function updateUsePoint(ctx: MemCtx, varId: i32, pt: i32): void {
  if (varId < 0 || varId >= ctx.maxVars) return;
  let first: i32 = getI32Slot(ctx.varFirstPtPtr, varId);
  if (first < 0 || pt < first) setI32Slot(ctx.varFirstPtPtr, varId, pt);
  let last: i32 = getI32Slot(ctx.varLastUsePtPtr, varId);
  if (pt > last) setI32Slot(ctx.varLastUsePtPtr, varId, pt);
}

export function memAddEdge(ctxPtr: usize, fromPt: i32, toPt: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  dlAddFact(ctx.dlPtr, P_EDGE, fromPt, toPt, 0, 0x7fffffff);
}

export function memAddAlloc(
  ctxPtr: usize,
  pt: i32,
  varId: i32,
  isStack: i32,
  sizeBytes: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  let objId: i32 = ctx.nextHeapObjId < 63 ? ctx.nextHeapObjId : 63;
  if (ctx.nextHeapObjId >= 63) ctx.overflowed = 1;
  ctx.nextHeapObjId += 1;
  aliasAddAlloc(ctx.aliasPtr, varId, objId);
  setI32Slot(ctx.varIsStackPtr, varId, isStack != 0 ? 1 : 0);
  setI32Slot(ctx.varSizePtr, varId, sizeBytes);
  setI32Slot(ctx.varAllocatedPtr, varId, 1);
  setI32Slot(ctx.varNonNullPtr, varId, 1);
  shapeAddPts(ctx.shapePtr, varId, -1, -1);
  updateUsePoint(ctx, varId, pt);
  dlAddFact(ctx.dlPtr, P_REINIT_AT, varId, pt, 0, 0x7fffffff);
  recordEvent(ctx, EV_ALLOC, pt, varId, isStack, sizeBytes, 0, line, nextProvMask(ctx));
}

export function memAddCopy(ctxPtr: usize, pt: i32, dstVar: i32, srcVar: i32, line: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (dstVar < 0 || dstVar >= ctx.maxVars || srcVar < 0 || srcVar >= ctx.maxVars) return;
  aliasAddCopy(ctx.aliasPtr, dstVar, srcVar);
  if (getI32Slot(ctx.varIsStackPtr, srcVar) != 0) {
    setI32Slot(ctx.varIsStackPtr, dstVar, 1);
  }
  if (getI32Slot(ctx.varAllocatedPtr, srcVar) != 0) {
    setI32Slot(ctx.varAllocatedPtr, dstVar, 1);
  }
  if (getI32Slot(ctx.varNonNullPtr, srcVar) != 0) {
    setI32Slot(ctx.varNonNullPtr, dstVar, 1);
  }
  updateUsePoint(ctx, dstVar, pt);
  updateUsePoint(ctx, srcVar, pt);
  dlAddFact(ctx.dlPtr, P_REINIT_AT, dstVar, pt, 0, 0x7fffffff);
  recordEvent(ctx, EV_COPY, pt, dstVar, srcVar, 0, 0, line, nextProvMask(ctx));
}

export function memAddMove(
  ctxPtr: usize,
  pt: i32,
  fromVar: i32,
  toVar: i32,
  guardLit: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (fromVar < 0 || fromVar >= ctx.maxVars) return;
  let prov: i32 = nextProvMask(ctx);
  if (toVar >= 0 && toVar < ctx.maxVars) {
    aliasAddCopy(ctx.aliasPtr, toVar, fromVar);
    if (getI32Slot(ctx.varIsStackPtr, fromVar) != 0) setI32Slot(ctx.varIsStackPtr, toVar, 1);
    if (getI32Slot(ctx.varAllocatedPtr, fromVar) != 0) setI32Slot(ctx.varAllocatedPtr, toVar, 1);
    if (getI32Slot(ctx.varNonNullPtr, fromVar) != 0) setI32Slot(ctx.varNonNullPtr, toVar, 1);
    let sz: i32 = getI32Slot(ctx.varSizePtr, fromVar);
    if (sz > 0 && getI32Slot(ctx.varSizePtr, toVar) == 0) setI32Slot(ctx.varSizePtr, toVar, sz);
    dlAddFact(ctx.dlPtr, P_REINIT_AT, toVar, pt, 0, 0x7fffffff);
    updateUsePoint(ctx, toVar, pt);
  }
  dlAddFact(ctx.dlPtr, P_MOVED_AT, fromVar, pt, 0, prov);
  setI32Slot(ctx.varMoveGuardPtr, fromVar, guardLit);
  setI32Slot(ctx.varMovePtPtr, fromVar, pt);
  setI32Slot(ctx.varMoveLinePtr, fromVar, line);
  updateUsePoint(ctx, fromVar, pt);
  recordEvent(ctx, EV_MOVE, pt, fromVar, toVar, 0, guardLit, line, prov);
}

export function memAddFree(ctxPtr: usize, pt: i32, varId: i32, guardLit: i32, line: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  let prov: i32 = nextProvMask(ctx);
  dlAddFact(ctx.dlPtr, P_FREED_AT, varId, pt, 0, prov);
  setI32Slot(ctx.varKillGuardPtr, varId, guardLit);
  setI32Slot(ctx.varKillPtPtr, varId, pt);
  setI32Slot(ctx.varKillLinePtr, varId, line);
  updateUsePoint(ctx, varId, pt);
  recordEvent(ctx, EV_FREE, pt, varId, 0, 0, guardLit, line, prov);
}

export function memAddBorrow(
  ctxPtr: usize,
  pt: i32,
  borrowerVar: i32,
  targetVar: i32,
  isMut: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (borrowerVar < 0 || borrowerVar >= ctx.maxVars || targetVar < 0 || targetVar >= ctx.maxVars) return;
  aliasAddCopy(ctx.aliasPtr, borrowerVar, targetVar);
  updateUsePoint(ctx, borrowerVar, pt);
  updateUsePoint(ctx, targetVar, pt);
  recordEvent(ctx, EV_BORROW, pt, borrowerVar, targetVar, isMut != 0 ? 1 : 0, 0, line, nextProvMask(ctx));
}

export function memAddRead(ctxPtr: usize, pt: i32, varId: i32, guardLit: i32, line: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  updateUsePoint(ctx, varId, pt);
  recordEvent(ctx, EV_READ, pt, varId, 0, 0, guardLit, line, nextProvMask(ctx));
}

export function memAddWrite(ctxPtr: usize, pt: i32, varId: i32, guardLit: i32, line: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  updateUsePoint(ctx, varId, pt);
  recordEvent(ctx, EV_WRITE, pt, varId, 0, 0, guardLit, line, nextProvMask(ctx));
}

export function memAddFieldBorrow(
  ctxPtr: usize,
  pt: i32,
  borrowerVar: i32,
  targetVar: i32,
  fieldId: i32,
  isMut: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (borrowerVar < 0 || borrowerVar >= ctx.maxVars || targetVar < 0 || targetVar >= ctx.maxVars) return;
  aliasAddCopy(ctx.aliasPtr, borrowerVar, targetVar);
  updateUsePoint(ctx, borrowerVar, pt);
  updateUsePoint(ctx, targetVar, pt);
  recordEventField(
    ctx,
    EV_BORROW,
    pt,
    borrowerVar,
    targetVar,
    isMut != 0 ? 1 : 0,
    0,
    line,
    nextProvMask(ctx),
    fieldId
  );
}

export function memAddFieldRead(
  ctxPtr: usize,
  pt: i32,
  varId: i32,
  fieldId: i32,
  guardLit: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  updateUsePoint(ctx, varId, pt);
  recordEventField(ctx, EV_READ, pt, varId, 0, 0, guardLit, line, nextProvMask(ctx), fieldId);
}

export function memAddFieldWrite(
  ctxPtr: usize,
  pt: i32,
  varId: i32,
  fieldId: i32,
  guardLit: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  updateUsePoint(ctx, varId, pt);
  recordEventField(ctx, EV_WRITE, pt, varId, 0, 0, guardLit, line, nextProvMask(ctx), fieldId);
}

export function memAddReturn(ctxPtr: usize, pt: i32, varId: i32, line: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  setI32Slot(ctx.varReturnedPtr, varId, 1);
  updateUsePoint(ctx, varId, pt);
  recordEvent(ctx, EV_RETURN, pt, varId, 0, 0, 0, line, nextProvMask(ctx));
}

export function memAddEscape(ctxPtr: usize, pt: i32, varId: i32, line: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  setI32Slot(ctx.varEscapedPtr, varId, 1);
  updateUsePoint(ctx, varId, pt);
  recordEvent(ctx, EV_ESCAPE, pt, varId, 0, 0, 0, line, nextProvMask(ctx));
}

export function memAddOctUpper(ctxPtr: usize, varId: i32, c: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  octAddUpper(ctx.octPtr, varId, c);
}

export function memAddOctLower(ctxPtr: usize, varId: i32, c: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  octAddLower(ctx.octPtr, varId, c);
}

export function memAddOctDiff(ctxPtr: usize, v: i32, u: i32, c: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  octAddDiff(ctx.octPtr, v, u, c);
}

export function memSnapshotOct(ctxPtr: usize): usize {
  if (ctxPtr == 0) return 0;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  return cloneOctagon(ctx.octPtr);
}

export function memPinOct(ctxPtr: usize): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  ctx.curSnapPtr = cloneOctagon(ctx.octPtr);
}

export function memRestoreOct(ctxPtr: usize, snapPtr: usize): void {
  if (ctxPtr == 0 || snapPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  ctx.octPtr = cloneOctagon(snapPtr);
  ctx.curSnapPtr = snapPtr;
}

export function memWidenOct(ctxPtr: usize, preSnapPtr: usize): void {
  if (ctxPtr == 0 || preSnapPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  ctx.octPtr = octWiden(preSnapPtr, ctx.octPtr);
  ctx.curSnapPtr = cloneOctagon(ctx.octPtr);
}

export function memAddIndexWrite(
  ctxPtr: usize,
  pt: i32,
  baseVar: i32,
  idxOctVar: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (baseVar < 0 || baseVar >= ctx.maxVars) return;
  updateUsePoint(ctx, baseVar, pt);
  recordEvent(ctx, EV_IDX_WRITE, pt, baseVar, idxOctVar, 0, 0, line, nextProvMask(ctx));
}

export function memAddIndexRead(
  ctxPtr: usize,
  pt: i32,
  baseVar: i32,
  idxOctVar: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (baseVar < 0 || baseVar >= ctx.maxVars) return;
  updateUsePoint(ctx, baseVar, pt);
  recordEvent(ctx, EV_IDX_READ, pt, baseVar, idxOctVar, 0, 0, line, nextProvMask(ctx));
}

export function memSetCapacity(ctxPtr: usize, baseVar: i32, capConst: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (baseVar < 0 || baseVar >= ctx.maxVars) return;
  setI32Slot(ctx.varCapPtr, baseVar, capConst);
}

export function memSetCapacityVar(ctxPtr: usize, baseVar: i32, capOctVar: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (baseVar < 0 || baseVar >= ctx.maxVars) return;
  setI32Slot(ctx.varCapOctPtr, baseVar, capOctVar);
}

export function memSetNonNull(ctxPtr: usize, varId: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  setI32Slot(ctx.varNonNullPtr, varId, 1);
}

export function memCheckDerefNull(ctxPtr: usize, pt: i32, varId: i32, line: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  updateUsePoint(ctx, varId, pt);
  recordEvent(ctx, EV_NULL_CHECK, pt, varId, 0, 0, 0, line, nextProvMask(ctx));
}

export function memAddStorePtr(
  ctxPtr: usize,
  pt: i32,
  containerVar: i32,
  valVar: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (containerVar < 0 || containerVar >= ctx.maxVars || valVar < 0 || valVar >= ctx.maxVars) return;
  aliasAddStore(ctx.aliasPtr, containerVar, valVar);
  updateUsePoint(ctx, containerVar, pt);
  updateUsePoint(ctx, valVar, pt);
}

export function memAddLoadPtr(
  ctxPtr: usize,
  pt: i32,
  dstVar: i32,
  containerVar: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (dstVar < 0 || dstVar >= ctx.maxVars || containerVar < 0 || containerVar >= ctx.maxVars) return;
  aliasAddLoad(ctx.aliasPtr, dstVar, containerVar);
  if (getI32Slot(ctx.varNonNullPtr, containerVar) != 0) setI32Slot(ctx.varNonNullPtr, dstVar, 1);
  if (getI32Slot(ctx.varAllocatedPtr, containerVar) != 0) setI32Slot(ctx.varAllocatedPtr, dstVar, 1);
  updateUsePoint(ctx, dstVar, pt);
  updateUsePoint(ctx, containerVar, pt);
  dlAddFact(ctx.dlPtr, P_REINIT_AT, dstVar, pt, 0, 0x7fffffff);
}

export function memAddThreadAccess(
  ctxPtr: usize,
  pt: i32,
  threadId: i32,
  varId: i32,
  isWrite: i32,
  idxOctVar: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  updateUsePoint(ctx, varId, pt);
  recordEventField(
    ctx,
    EV_THREAD_ACCESS,
    pt,
    varId,
    idxOctVar,
    isWrite != 0 ? 1 : 0,
    0,
    line,
    nextProvMask(ctx),
    -1
  );
  let ev: MemEvent = evAt(ctx, ctx.eventCount - 1);
  ev.threadId = threadId;
}

export function memAddConservativeCall(ctxPtr: usize, pt: i32, varId: i32, line: i32): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return;
  setI32Slot(ctx.varEscapedPtr, varId, 1);
  updateUsePoint(ctx, varId, pt);
  recordEvent(ctx, EV_WRITE, pt, varId, 0, 0, 0, line, nextProvMask(ctx));
}

export function memHasOverflowed(ctxPtr: usize): bool {
  if (ctxPtr == 0) return false;
  return changetype<MemCtx>(ctxPtr).overflowed != 0;
}

export function memRecordCustomViolation(
  ctxPtr: usize,
  code: i32,
  pt: i32,
  varId: i32,
  line: i32
): void {
  if (ctxPtr == 0) return;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  recordEvent(ctx, EV_CUSTOM_VIOL, pt, varId, code, 0, 0, line, nextProvMask(ctx));
}

function addViolationKill(
  ctx: MemCtx,
  code: i32,
  pt: i32,
  varId: i32,
  otherVarId: i32,
  line: i32,
  killLine: i32,
  prov: i32,
  discharged: i32
): void {
  if (ctx.violCount >= ctx.violCap) return;
  let v: MemViolation = violAt(ctx, ctx.violCount);
  v.code = code;
  v.point = pt;
  v.varId = varId;
  v.otherVarId = otherVarId;
  v.line = line;
  v.killLine = killLine;
  v.prov = prov != 0 ? prov : 1;
  v.discharged = discharged;
  ctx.violCount += 1;
  if (discharged != 0) {
    ctx.dischargedCount += 1;
  } else {
    ctx.activeViolCount += 1;
  }
}

function addViolation(
  ctx: MemCtx,
  code: i32,
  pt: i32,
  varId: i32,
  otherVarId: i32,
  line: i32,
  prov: i32,
  discharged: i32
): void {
  addViolationKill(ctx, code, pt, varId, otherVarId, line, 0, prov, discharged);
}

@unsafe
function cloneOctagon(srcPtr: usize): usize {
  let src: Octagon = changetype<Octagon>(srcPtr);
  let dstPtr: usize = octNew(src.numVars);
  let dst: Octagon = changetype<Octagon>(dstPtr);
  let bytes: i32 = src.dim * src.dim * 4;
  for (let i: i32 = 0; i < bytes; i += 4) {
    store<i32>(dst.matPtr + (i as usize), load<i32>(src.matPtr + (i as usize)));
  }
  return dstPtr;
}

function guardsAreDisjoint(g1: i32, g2: i32): bool {
  if (g1 == 0 || g2 == 0) return false;
  let v1: i32 = g1 > 0 ? g1 : -g1;
  let v2: i32 = g2 > 0 ? g2 : -g2;
  let maxB: i32 = v1 > v2 ? v1 : v2;
  let r: usize = reasonerNew(maxB + 1, 1, 2);
  let c1: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let c2: ptr<i32> = stdAlloc(4) as ptr<i32>;
  c1[0] = g1;
  c2[0] = g2;
  reasonerAddBoolClause(r, c1, 1);
  reasonerAddBoolClause(r, c2, 1);
  return !reasonerCheckConsistent(r);
}

function indicesDisjointInOct(octPtr: usize, idx1: i32, idx2: i32): bool {
  let o: Octagon = changetype<Octagon>(octPtr);
  if (idx1 < 0 || idx2 < 0 || idx1 >= o.numVars || idx2 >= o.numVars) return false;
  if (idx1 == idx2) return false;
  let tmp: usize = cloneOctagon(octPtr);
  octAddDiff(tmp, idx1, idx2, 0);
  octAddDiff(tmp, idx2, idx1, 0);
  return !octClose(tmp);
}

function checkBoundsInOct(octPtr: usize, idxVar: i32, capConst: i32): i32 {
  // Returns: 1 = proved in [0, capConst), -1 = provably OOB, 0 = unknown
  if (capConst <= 0) return -1;
  let o: Octagon = changetype<Octagon>(octPtr);
  if (idxVar < 0 || idxVar >= o.numVars) return 0;

  // Test if idx < 0 is possible
  let tLow: usize = cloneOctagon(octPtr);
  octAddUpper(tLow, idxVar, -1);
  let canUnderflow: bool = octClose(tLow);

  // Test if idx >= capConst is possible
  let tHigh: usize = cloneOctagon(octPtr);
  octAddLower(tHigh, idxVar, capConst);
  let canOverflow: bool = octClose(tHigh);

  if (!canUnderflow && !canOverflow) return 1;

  // Test if idx in [0, capConst - 1] is ever possible
  let tValid: usize = cloneOctagon(octPtr);
  octAddLower(tValid, idxVar, 0);
  octAddUpper(tValid, idxVar, capConst - 1);
  if (!octClose(tValid)) return -1;

  return 0;
}

function checkBoundsInOctSym(octPtr: usize, idxVar: i32, capOctVar: i32): i32 {
  // Returns: 1 = proved in [0, capOctVar), -1 = provably OOB, 0 = unknown
  let o: Octagon = changetype<Octagon>(octPtr);
  if (idxVar < 0 || idxVar >= o.numVars || capOctVar < 0 || capOctVar >= o.numVars) return 0;
  if (idxVar == capOctVar) return -1;

  // Test if idx < 0 is possible
  let tLow: usize = cloneOctagon(octPtr);
  octAddUpper(tLow, idxVar, -1);
  let canUnderflow: bool = octClose(tLow);

  // Test if idx >= cap is possible (cap - idx <= 0)
  let tHigh: usize = cloneOctagon(octPtr);
  octAddDiff(tHigh, capOctVar, idxVar, 0);
  let canOverflow: bool = octClose(tHigh);

  if (!canUnderflow && !canOverflow) return 1;

  // Test if 0 <= idx < cap (idx - cap <= -1) is ever possible
  let tValid: usize = cloneOctagon(octPtr);
  octAddLower(tValid, idxVar, 0);
  octAddDiff(tValid, idxVar, capOctVar, -1);
  if (!octClose(tValid)) return -1;

  return 0;
}

function pointIsBetweenOrReachable(ctx: MemCtx, fromPt: i32, midPt: i32, toPt: i32): bool {
  if (fromPt < 0 || midPt < 0 || toPt < 0) return false;
  if (midPt == toPt) return true;
  let r1: bool = fromPt == midPt || dlFindFact(ctx.dlPtr, P_REACH, fromPt, midPt, 0) >= 0;
  if (!r1) return false;
  return dlFindFact(ctx.dlPtr, P_REACH, midPt, toPt, 0) >= 0;
}

function checkFreedReach(ctx: MemCtx, targetVar: i32, pt: i32, includeSamePt: bool): i32 {
  for (let v: i32 = 0; v < ctx.maxVars; v++) {
    if (v != targetVar && !aliasMayAlias(ctx.aliasPtr, targetVar, v)) continue;
    let fIdx: i32 = dlFindFact(ctx.dlPtr, P_FREED_LIVE, v, pt, 0);
    if (fIdx >= 0) {
      let killPt: i32 = getI32Slot(ctx.varKillPtPtr, v);
      if (includeSamePt || killPt != pt) return fIdx;
    }
    if (includeSamePt) {
      let fAt: i32 = dlFindFact(ctx.dlPtr, P_FREED_AT, v, pt, 0);
      if (fAt >= 0) return fAt;
    }
  }
  return -1;
}

function findFreedAliasSource(ctx: MemCtx, targetVar: i32, pt: i32): i32 {
  for (let v: i32 = 0; v < ctx.maxVars; v++) {
    if (v != targetVar && !aliasMayAlias(ctx.aliasPtr, targetVar, v)) continue;
    if (dlFindFact(ctx.dlPtr, P_FREED_LIVE, v, pt, 0) >= 0) return v;
  }
  return -1;
}

function findDoubleFreeAliasSource(ctx: MemCtx, targetVar: i32, pt: i32): i32 {
  for (let v: i32 = 0; v < ctx.maxVars; v++) {
    if (v != targetVar && !aliasMayAlias(ctx.aliasPtr, targetVar, v)) continue;
    // Check if freed at an earlier point reaching pt
    let fLive: i32 = dlFindFact(ctx.dlPtr, P_FREED_LIVE, v, pt, 0);
    if (fLive >= 0) {
      let fAt: i32 = dlFindFact(ctx.dlPtr, P_FREED_AT, v, pt, 0);
      if (fAt < 0) return v;
      // If also freed at an earlier point reaching pt
      for (let i: i32 = 0; i < ctx.eventCount; i++) {
        let ev: MemEvent = evAt(ctx, i);
        if (ev.kind == EV_FREE && ev.varId == v && ev.pt != pt) {
          if (dlFindFact(ctx.dlPtr, P_REACH, ev.pt, pt, 0) >= 0) return v;
        }
      }
    }
  }
  return -1;
}

function checkMovedReach(ctx: MemCtx, targetVar: i32, pt: i32): i32 {
  let fIdx: i32 = dlFindFact(ctx.dlPtr, P_MOVED_LIVE, targetVar, pt, 0);
  if (fIdx >= 0) {
    let movePt: i32 = getI32Slot(ctx.varMovePtPtr, targetVar);
    if (movePt != pt) return fIdx;
  }
  return -1;
}

function classifyOwnershipTiers(ctx: MemCtx): void {
  // Count how many distinct variables alias each variable
  for (let v: i32 = 0; v < ctx.maxVars; v++) {
    let firstPt: i32 = getI32Slot(ctx.varFirstPtPtr, v);
    if (firstPt < 0) continue;
    let escaped: i32 = getI32Slot(ctx.varEscapedPtr, v);
    let returned: i32 = getI32Slot(ctx.varReturnedPtr, v);
    let isStack: i32 = getI32Slot(ctx.varIsStackPtr, v);

    let hasSharedAlias: bool = false;
    let vLast: i32 = getI32Slot(ctx.varLastUsePtPtr, v);
    for (let u: i32 = 0; u < ctx.maxVars; u++) {
      if (u == v) continue;
      if (getI32Slot(ctx.varFirstPtPtr, u) < 0) continue;
      if (!aliasMayAlias(ctx.aliasPtr, v, u)) continue;
      // Check if u was created by a move from v (affine handoff keeps uniqueness)
      let wasMovedHandoff: bool = false;
      for (let ei: i32 = 0; ei < ctx.eventCount; ei++) {
        let ev: MemEvent = evAt(ctx, ei);
        if (ev.kind == EV_MOVE && ((ev.varId == v && ev.arg2 == u) || (ev.varId == u && ev.arg2 == v))) {
          wasMovedHandoff = true;
          break;
        }
      }
      if (!wasMovedHandoff) {
        let uFirst: i32 = getI32Slot(ctx.varFirstPtPtr, u);
        let uLast: i32 = getI32Slot(ctx.varLastUsePtPtr, u);
        if (uFirst <= vLast && firstPt <= uLast) {
          hasSharedAlias = true;
          break;
        }
      }
    }

    if (hasSharedAlias || escaped != 0) {
      setI32Slot(ctx.varTierPtr, v, MEM_TIER_SHARED_ARC);
    } else if (isStack == 0 || returned != 0) {
      setI32Slot(ctx.varTierPtr, v, MEM_TIER_UNIQUE);
    } else {
      setI32Slot(ctx.varTierPtr, v, MEM_TIER_STACK);
    }
  }

  // Perceus in-place reuse detection:
  // If a TIER_UNIQUE allocation `v` has its last use before/at an allocation `u` of the same sizeBytes
  // and `v` is neither returned nor escaped, `(v, u)` forms a Perceus reuse pair.
  ctx.reusePairCount = 0;
  for (let i: i32 = 0; i < ctx.eventCount; i++) {
    let evA: MemEvent = evAt(ctx, i);
    if (evA.kind != EV_ALLOC) continue;
    let v: i32 = evA.varId;
    if (getI32Slot(ctx.varTierPtr, v) != MEM_TIER_UNIQUE) continue;
    if (getI32Slot(ctx.varReturnedPtr, v) != 0 || getI32Slot(ctx.varEscapedPtr, v) != 0) continue;
    let szA: i32 = getI32Slot(ctx.varSizePtr, v);
    if (szA <= 0) continue;
    let lastV: i32 = getI32Slot(ctx.varLastUsePtPtr, v);

    for (let j: i32 = 0; j < ctx.eventCount; j++) {
      if (i == j) continue;
      let evB: MemEvent = evAt(ctx, j);
      if (evB.kind != EV_ALLOC || evB.varId == v) continue;
      if (evB.arg3 != szA) continue;
      if (getI32Slot(ctx.varReuseSrcPtr, evB.varId) >= 0) continue;
      if (lastV <= evB.pt && (lastV == evB.pt || dlFindFact(ctx.dlPtr, P_REACH, lastV, evB.pt, 0) >= 0)) {
        setI32Slot(ctx.varReuseSrcPtr, evB.varId, v);
        setI32Slot(ctx.varReusedByPtr, v, evB.varId);
        ctx.reusePairCount += 1;
        break;
      }
    }
  }
}

export function memSolve(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  ctx.violCount = 0;
  ctx.activeViolCount = 0;
  ctx.dischargedCount = 0;
  ctx.boundsProvedCount = 0;

  // Stage 1: Solve points-to alias & Datalog Polonius fixed point
  aliasSolve(ctx.aliasPtr);
  dlEvalFixedPoint(ctx.dlPtr);

  // Check per-event violations (UAF, double-free, use-after-move, null-deref, stack-escape, bounds)
  for (let i: i32 = 0; i < ctx.eventCount; i++) {
    let ev: MemEvent = evAt(ctx, i);
    let k: i32 = ev.kind;

    if (k == EV_READ || k == EV_WRITE || k == EV_IDX_READ || k == EV_IDX_WRITE) {
      // Check use-after-free
      let fSrc: i32 = findFreedAliasSource(ctx, ev.varId, ev.pt);
      if (fSrc >= 0) {
        let fIdx: i32 = dlFindFact(ctx.dlPtr, P_FREED_LIVE, fSrc, ev.pt, 0);
        let prov: i32 = dlFactProv(ctx.dlPtr, fIdx) | ev.provBit;
        let killGuard: i32 = getI32Slot(ctx.varKillGuardPtr, fSrc);
        let killLn: i32 = getI32Slot(ctx.varKillLinePtr, fSrc);
        let disch: i32 = guardsAreDisjoint(killGuard, ev.guardLit) ? 1 : 0;
        addViolationKill(ctx, MEM_ERR_USE_AFTER_FREE, ev.pt, ev.varId, fSrc, ev.line, killLn, prov, disch);
      }

      // Check use-after-move
      let mIdx: i32 = checkMovedReach(ctx, ev.varId, ev.pt);
      if (mIdx >= 0) {
        let provM: i32 = dlFactProv(ctx.dlPtr, mIdx) | ev.provBit;
        let moveGuard: i32 = getI32Slot(ctx.varMoveGuardPtr, ev.varId);
        let moveLn: i32 = getI32Slot(ctx.varMoveLinePtr, ev.varId);
        let dischM: i32 = guardsAreDisjoint(moveGuard, ev.guardLit) ? 1 : 0;
        addViolationKill(ctx, MEM_ERR_USE_AFTER_MOVE, ev.pt, ev.varId, -1, ev.line, moveLn, provM, dischM);
      }
    }

    if (k == EV_FREE) {
      let dfSrc: i32 = findDoubleFreeAliasSource(ctx, ev.varId, ev.pt);
      if (dfSrc >= 0) {
        let dfIdx: i32 = dlFindFact(ctx.dlPtr, P_FREED_LIVE, dfSrc, ev.pt, 0);
        let provDf: i32 = dlFactProv(ctx.dlPtr, dfIdx) | ev.provBit;
        let killGuardDf: i32 = getI32Slot(ctx.varKillGuardPtr, dfSrc);
        let killLnDf: i32 = getI32Slot(ctx.varKillLinePtr, dfSrc);
        let dischDf: i32 = guardsAreDisjoint(killGuardDf, ev.guardLit) ? 1 : 0;
        addViolationKill(ctx, MEM_ERR_DOUBLE_FREE, ev.pt, ev.varId, dfSrc, ev.line, killLnDf, provDf, dischDf);
      }
    }

    if (k == EV_RETURN || k == EV_ESCAPE) {
      if (getI32Slot(ctx.varIsStackPtr, ev.varId) != 0) {
        addViolation(ctx, MEM_ERR_DANGLING_ESCAPE, ev.pt, ev.varId, -1, ev.line, ev.provBit, 0);
      }
    }

    if (k == EV_NULL_CHECK) {
      if (getI32Slot(ctx.varNonNullPtr, ev.varId) == 0 && getI32Slot(ctx.varAllocatedPtr, ev.varId) == 0) {
        addViolation(ctx, MEM_ERR_NULL_DEREF, ev.pt, ev.varId, -1, ev.line, ev.provBit, 0);
      }
    }

    if (k == EV_CUSTOM_VIOL) {
      addViolation(ctx, ev.arg2, ev.pt, ev.varId, -1, ev.line, ev.provBit, 0);
    }

    if (k == EV_IDX_READ || k == EV_IDX_WRITE) {
      let capConst: i32 = getI32Slot(ctx.varCapPtr, ev.varId);
      let capOctVar: i32 = getI32Slot(ctx.varCapOctPtr, ev.varId);
      let octForCheck: usize = ev.octSnap != 0 ? ev.octSnap : ctx.octPtr;
      if (capConst >= 0) {
        let bRes: i32 = checkBoundsInOct(octForCheck, ev.arg2, capConst);
        if (bRes == 1) {
          ev.boundsProved = 1;
          ctx.boundsProvedCount += 1;
        } else if (bRes == -1) {
          addViolation(ctx, MEM_ERR_OOB, ev.pt, ev.varId, ev.arg2, ev.line, ev.provBit, 0);
        }
      } else if (capOctVar >= 0) {
        let bSym: i32 = checkBoundsInOctSym(octForCheck, ev.arg2, capOctVar);
        if (bSym == 1) {
          ev.boundsProved = 1;
          ctx.boundsProvedCount += 1;
        } else if (bSym == -1) {
          addViolation(ctx, MEM_ERR_OOB, ev.pt, ev.varId, ev.arg2, ev.line, ev.provBit, 0);
        }
      }
    }
  }

  // Check active borrow conflicts (Polonius loan/borrow overlap)
  for (let i: i32 = 0; i < ctx.eventCount; i++) {
    let bEv: MemEvent = evAt(ctx, i);
    if (bEv.kind != EV_BORROW) continue;
    let bVar: i32 = bEv.varId;
    let tVar: i32 = bEv.arg2;
    let bIsMut: i32 = bEv.arg3;
    let bLast: i32 = getI32Slot(ctx.varLastUsePtPtr, bVar);

    for (let j: i32 = 0; j < ctx.eventCount; j++) {
      if (i == j) continue;
      let oEv: MemEvent = evAt(ctx, j);
      if (oEv.varId == bVar) continue;

      let isConflictKind: bool = false;
      if (bIsMut != 0) {
        isConflictKind = oEv.kind == EV_READ || oEv.kind == EV_WRITE || oEv.kind == EV_BORROW;
      } else {
        isConflictKind = oEv.kind == EV_WRITE || (oEv.kind == EV_BORROW && oEv.arg3 != 0);
      }
      if (!isConflictKind) continue;

      // Check aliasing with target or borrower
      let targetOfOther: i32 = oEv.kind == EV_BORROW ? oEv.arg2 : oEv.varId;
      let aliases: bool =
        oEv.varId == tVar ||
        targetOfOther == tVar ||
        aliasMayAlias(ctx.aliasPtr, bVar, oEv.varId) ||
        aliasMayAlias(ctx.aliasPtr, tVar, targetOfOther);
      if (!aliases) continue;

      // Check if oEv.pt occurs while borrow bVar is live (strictly after bEv.pt and <= bLast, or same pt)
      let liveAtO: bool =
        (bEv.pt == oEv.pt) ||
        (oEv.pt != bEv.pt && pointIsBetweenOrReachable(ctx, bEv.pt, oEv.pt, bLast));
      if (liveAtO) {
        let dischB: i32 = guardsAreDisjoint(bEv.guardLit, oEv.guardLit) ? 1 : 0;
        if (bEv.fieldId >= 0 && oEv.fieldId >= 0 && bEv.fieldId != oEv.fieldId) {
          dischB = 1;
        }
        addViolation(
          ctx,
          MEM_ERR_MUT_ALIAS,
          oEv.pt,
          bVar,
          oEv.varId,
          oEv.line,
          bEv.provBit | oEv.provBit,
          dischB
        );
      }
    }
  }

  // Check simultaneous / aliased index writes & writes at same point (Stage 2 Octagon disjointness)
  for (let i: i32 = 0; i < ctx.eventCount; i++) {
    let e1: MemEvent = evAt(ctx, i);
    if (e1.kind != EV_IDX_WRITE && e1.kind != EV_WRITE) continue;
    for (let j: i32 = i + 1; j < ctx.eventCount; j++) {
      let e2: MemEvent = evAt(ctx, j);
      if (e1.pt != e2.pt) continue;
      let isAccess2: bool =
        e2.kind == EV_IDX_WRITE || e2.kind == EV_IDX_READ || e2.kind == EV_WRITE || e2.kind == EV_READ;
      if (!isAccess2) continue;

      if (
        (e1.kind == EV_IDX_WRITE) &&
        (e2.kind == EV_IDX_WRITE) &&
        (e1.varId == e2.varId || aliasMayAlias(ctx.aliasPtr, e1.varId, e2.varId))
      ) {
        let octForPair: usize = e2.octSnap != 0 ? e2.octSnap : (e1.octSnap != 0 ? e1.octSnap : ctx.octPtr);
        let dischIdx: i32 = indicesDisjointInOct(octForPair, e1.arg2, e2.arg2) ? 1 : 0;
        addViolation(
          ctx,
          MEM_ERR_MUT_ALIAS,
          e1.pt,
          e1.varId,
          e2.varId,
          e2.line,
          e1.provBit | e2.provBit,
          dischIdx
        );
      } else if (e1.varId != e2.varId && aliasMayAlias(ctx.aliasPtr, e1.varId, e2.varId)) {
        let sameFieldOrWholeWrite: bool =
          (e1.fieldId == -1 && e2.fieldId == -1 && e2.kind == EV_WRITE) ||
          (e1.fieldId >= 0 && e1.fieldId == e2.fieldId);
        if (sameFieldOrWholeWrite) {
          let dischW: i32 = guardsAreDisjoint(e1.guardLit, e2.guardLit) ? 1 : 0;
          addViolation(
            ctx,
            MEM_ERR_MUT_ALIAS,
            e1.pt,
            e1.varId,
            e2.varId,
            e2.line,
            e1.provBit | e2.provBit,
            dischW
          );
        }
      } else if (e1.varId == e2.varId && e1.fieldId >= 0 && e2.fieldId >= 0 && e1.fieldId != e2.fieldId) {
        // Distinct fields of the same struct accessed simultaneously are disjoint split borrows
        addViolation(
          ctx,
          MEM_ERR_MUT_ALIAS,
          e1.pt,
          e1.varId,
          e2.varId,
          e2.line,
          e1.provBit | e2.provBit,
          1
        );
      }
    }
  }

  // Check cross-thread / workgroup data races (Send/Sync + Octagon disjoint index)
  for (let i: i32 = 0; i < ctx.eventCount; i++) {
    let t1: MemEvent = evAt(ctx, i);
    if (t1.kind != EV_THREAD_ACCESS) continue;
    for (let j: i32 = i + 1; j < ctx.eventCount; j++) {
      let t2: MemEvent = evAt(ctx, j);
      if (t2.kind != EV_THREAD_ACCESS) continue;
      if (t1.threadId == t2.threadId) continue;
      if (t1.arg3 == 0 && t2.arg3 == 0) continue; // read-read is race-free
      if (t1.varId != t2.varId && !aliasMayAlias(ctx.aliasPtr, t1.varId, t2.varId)) continue;
      let dischRace: i32 = 0;
      if (t1.arg2 >= 0 && t2.arg2 >= 0) {
        let octForRace: usize = t2.octSnap != 0 ? t2.octSnap : (t1.octSnap != 0 ? t1.octSnap : ctx.octPtr);
        if (indicesDisjointInOct(octForRace, t1.arg2, t2.arg2)) dischRace = 1;
      }
      addViolationKill(
        ctx,
        MEM_ERR_DATA_RACE,
        t2.pt,
        t1.varId,
        t2.varId,
        t2.line,
        t1.line,
        t1.provBit | t2.provBit,
        dischRace
      );
    }
  }

  classifyOwnershipTiers(ctx);
  return ctx.activeViolCount;
}

// Query accessors
export function memViolationCount(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return changetype<MemCtx>(ctxPtr).activeViolCount;
}

export function memTotalViolationCount(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return changetype<MemCtx>(ctxPtr).violCount;
}

export function memViolationCode(ctxPtr: usize, idx: i32): i32 {
  if (ctxPtr == 0) return 0;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (idx < 0 || idx >= ctx.violCount) return 0;
  return violAt(ctx, idx).code;
}

export function memViolationLine(ctxPtr: usize, idx: i32): i32 {
  if (ctxPtr == 0) return 0;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (idx < 0 || idx >= ctx.violCount) return 0;
  return violAt(ctx, idx).line;
}

export function memViolationKillLine(ctxPtr: usize, idx: i32): i32 {
  if (ctxPtr == 0) return 0;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (idx < 0 || idx >= ctx.violCount) return 0;
  return violAt(ctx, idx).killLine;
}

export function memGetLastUsePt(ctxPtr: usize, varId: i32): i32 {
  if (ctxPtr == 0) return -1;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return -1;
  return getI32Slot(ctx.varLastUsePtPtr, varId);
}

export function memIsBoundsProvedAt(ctxPtr: usize, pt: i32): bool {
  if (ctxPtr == 0) return false;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  for (let i: i32 = 0; i < ctx.eventCount; i++) {
    let ev: MemEvent = evAt(ctx, i);
    if (ev.pt == pt && ev.boundsProved != 0) return true;
  }
  return false;
}

export function memViolationProv(ctxPtr: usize, idx: i32): i32 {
  if (ctxPtr == 0) return 0;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (idx < 0 || idx >= ctx.violCount) return 0;
  return violAt(ctx, idx).prov;
}

export function memViolationDischarged(ctxPtr: usize, idx: i32): i32 {
  if (ctxPtr == 0) return 0;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (idx < 0 || idx >= ctx.violCount) return 0;
  return violAt(ctx, idx).discharged;
}

export function memDischargedCount(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return changetype<MemCtx>(ctxPtr).dischargedCount;
}

export function memBoundsProvedCount(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return changetype<MemCtx>(ctxPtr).boundsProvedCount;
}

export function memReusePairCount(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return changetype<MemCtx>(ctxPtr).reusePairCount;
}

export function memGetReuseSource(ctxPtr: usize, varId: i32): i32 {
  if (ctxPtr == 0) return -1;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return -1;
  return getI32Slot(ctx.varReuseSrcPtr, varId);
}

export function memGetShape(ctxPtr: usize): usize {
  if (ctxPtr == 0) return 0;
  return changetype<MemCtx>(ctxPtr).shapePtr;
}

export function memShapeVerifyDeref(ctxPtr: usize, varId: i32): bool {
  if (ctxPtr == 0 || varId < 0) return false;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (ctx.shapePtr == 0) return false;
  if (shapeCheckDeref(ctx.shapePtr, varId)) {
    ctx.shapeVerifiedCount += 1;
    return true;
  }
  let antiPtr: usize = stdAlloc(4);
  if (shapeBiAbduce(ctx.shapePtr, varId, antiPtr)) {
    ctx.shapeBiAbducedCount += 1;
    return true;
  }
  return false;
}

export function memShapeVerifiedCount(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return changetype<MemCtx>(ctxPtr).shapeVerifiedCount;
}

export function memShapeBiAbducedCount(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return changetype<MemCtx>(ctxPtr).shapeBiAbducedCount;
}

export function memGetVarTier(ctxPtr: usize, varId: i32): i32 {
  if (ctxPtr == 0) return MEM_TIER_SHARED_ARC;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  if (varId < 0 || varId >= ctx.maxVars) return MEM_TIER_SHARED_ARC;
  return getI32Slot(ctx.varTierPtr, varId);
}

export function memComputeSummary(ctxPtr: usize, fnIdx: i32, paramCount: i32): usize {
  let sp: usize = stdAlloc(sizeof(FnOwnershipSummary));
  let sum: FnOwnershipSummary = changetype<FnOwnershipSummary>(sp);
  sum.fnIdx = fnIdx;
  sum.paramCount = paramCount;
  sum.paramRolesLo = 0;
  sum.paramRolesHi = 0;
  sum.returnRole = 0;
  sum.summaryHash = fnIdx * 131 + paramCount;

  if (ctxPtr == 0) return sp;
  let ctx: MemCtx = changetype<MemCtx>(ctxPtr);
  let pc: i32 = paramCount < 16 ? paramCount : 16;

  for (let p: i32 = 0; p < pc; p++) {
    let roles: i32 = 0;
    for (let i: i32 = 0; i < ctx.eventCount; i++) {
      let ev: MemEvent = evAt(ctx, i);
      if (ev.varId == p) {
        if (ev.kind == EV_READ || ev.kind == EV_IDX_READ) roles = roles | ROLE_READ;
        if (ev.kind == EV_WRITE || ev.kind == EV_IDX_WRITE) roles = roles | ROLE_MUT_BORROW;
        if (ev.kind == EV_FREE || ev.kind == EV_MOVE) roles = roles | ROLE_CONSUMED;
        if (ev.kind == EV_ESCAPE || ev.kind == EV_RETURN) roles = roles | ROLE_ESCAPES;
      } else if (aliasMayAlias(ctx.aliasPtr, p, ev.varId)) {
        if (ev.kind == EV_WRITE || ev.kind == EV_IDX_WRITE) roles = roles | ROLE_MUT_BORROW;
        if (ev.kind == EV_FREE || ev.kind == EV_MOVE) roles = roles | ROLE_CONSUMED;
        if (ev.kind == EV_ESCAPE || ev.kind == EV_RETURN) roles = roles | ROLE_ESCAPES;
      }
    }
    if (p < 8) {
      sum.paramRolesLo = sum.paramRolesLo | (roles << (p * 4));
    } else {
      sum.paramRolesHi = sum.paramRolesHi | (roles << ((p - 8) * 4));
    }
    sum.summaryHash = (sum.summaryHash * 31) ^ (roles + 7 * p);
  }

  for (let i: i32 = 0; i < ctx.eventCount; i++) {
    let ev: MemEvent = evAt(ctx, i);
    if (ev.kind == EV_RETURN) {
      let tier: i32 = memGetVarTier(ctxPtr, ev.varId);
      if (tier == MEM_TIER_UNIQUE) sum.returnRole = sum.returnRole | ROLE_CONSUMED;
      else sum.returnRole = sum.returnRole | ROLE_ESCAPES;
    }
  }
  sum.summaryHash = (sum.summaryHash * 31) ^ sum.returnRole;
  return sp;
}

export function memSummaryParamRole(sumPtr: usize, paramIdx: i32): i32 {
  if (sumPtr == 0 || paramIdx < 0 || paramIdx >= 16) return 0;
  let sum: FnOwnershipSummary = changetype<FnOwnershipSummary>(sumPtr);
  if (paramIdx < 8) return (sum.paramRolesLo >> (paramIdx * 4)) & 15;
  return (sum.paramRolesHi >> ((paramIdx - 8) * 4)) & 15;
}

// ============================================================================
// Stage 3: Separation-Logic Shape & Bi-Abduction Kernel (PTS / LSEG / DLSEG)
// ============================================================================

const SH_PTS: i32 = 1;
const SH_LSEG: i32 = 2;
const SH_DLSEG: i32 = 3;

export struct ShapeAtomRec {
  kind: i32;     // SH_PTS, SH_LSEG, SH_DLSEG
  varId: i32;    // varId (PTS) or headVar (LSEG/DLSEG)
  nextVar: i32;  // nextVar (PTS) or tailVar (LSEG/DLSEG)
  prevVar: i32;  // prevVar (PTS)
  minLen: i32;   // minLen (LSEG/DLSEG)
}

export struct ShapeHeap {
  atomsPtr: usize;
  atomCount: i32;
  atomCap: i32;
  nonNullPtr: usize;
  nonNullCap: i32;
}

function shapeAtomAt(h: ShapeHeap, idx: i32): ShapeAtomRec {
  return changetype<ShapeAtomRec>(h.atomsPtr + ((idx * sizeof(ShapeAtomRec)) as usize));
}

export function shapeNew(maxAtoms: i32): usize {
  let cap: i32 = maxAtoms > 8 ? maxAtoms : 64;
  let sp: usize = stdAlloc(sizeof(ShapeHeap));
  let h: ShapeHeap = changetype<ShapeHeap>(sp);
  h.atomCap = cap;
  h.atomCount = 0;
  h.atomsPtr = stdAlloc(cap * sizeof(ShapeAtomRec));
  h.nonNullCap = cap * 2;
  h.nonNullPtr = stdAlloc(h.nonNullCap * 4);
  return sp;
}

export function shapeAddPts(sPtr: usize, varId: i32, nextVar: i32, prevVar: i32): void {
  if (sPtr == 0) return;
  let h: ShapeHeap = changetype<ShapeHeap>(sPtr);
  if (h.atomCount >= h.atomCap) return;
  let a: ShapeAtomRec = shapeAtomAt(h, h.atomCount);
  a.kind = SH_PTS;
  a.varId = varId;
  a.nextVar = nextVar;
  a.prevVar = prevVar;
  a.minLen = 1;
  h.atomCount += 1;
  shapeAddNonNull(sPtr, varId);
}

export function shapeAddLseg(sPtr: usize, headVar: i32, tailVar: i32, minLen: i32): void {
  if (sPtr == 0) return;
  let h: ShapeHeap = changetype<ShapeHeap>(sPtr);
  if (h.atomCount >= h.atomCap) return;
  let a: ShapeAtomRec = shapeAtomAt(h, h.atomCount);
  a.kind = SH_LSEG;
  a.varId = headVar;
  a.nextVar = tailVar;
  a.prevVar = -1;
  a.minLen = minLen;
  h.atomCount += 1;
  if (minLen >= 1) shapeAddNonNull(sPtr, headVar);
}

export function shapeAddDlseg(sPtr: usize, headVar: i32, tailVar: i32, minLen: i32): void {
  if (sPtr == 0) return;
  let h: ShapeHeap = changetype<ShapeHeap>(sPtr);
  if (h.atomCount >= h.atomCap) return;
  let a: ShapeAtomRec = shapeAtomAt(h, h.atomCount);
  a.kind = SH_DLSEG;
  a.varId = headVar;
  a.nextVar = tailVar;
  a.prevVar = -1;
  a.minLen = minLen;
  h.atomCount += 1;
  if (minLen >= 1) shapeAddNonNull(sPtr, headVar);
}

@unsafe
export function shapeAddNonNull(sPtr: usize, varId: i32): void {
  if (sPtr == 0 || varId < 0) return;
  let h: ShapeHeap = changetype<ShapeHeap>(sPtr);
  if (varId >= h.nonNullCap) return;
  store<i32>(h.nonNullPtr + ((varId * 4) as usize), 1);
}

export function shapeCheckDeref(sPtr: usize, varId: i32): bool {
  if (sPtr == 0 || varId < 0) return false;
  let h: ShapeHeap = changetype<ShapeHeap>(sPtr);
  for (let i: i32 = 0; i < h.atomCount; i++) {
    let a: ShapeAtomRec = shapeAtomAt(h, i);
    if (a.varId == varId) {
      if (a.kind == SH_PTS) return true;
      if ((a.kind == SH_LSEG || a.kind == SH_DLSEG) && a.minLen >= 1) return true;
    }
  }
  return false;
}

export function shapeCheckDisjoint(sPtr: usize, varA: i32, varB: i32): bool {
  if (sPtr == 0 || varA < 0 || varB < 0 || varA == varB) return false;
  let h: ShapeHeap = changetype<ShapeHeap>(sPtr);
  let idxA: i32 = -1;
  let idxB: i32 = -1;
  for (let i: i32 = 0; i < h.atomCount; i++) {
    let a: ShapeAtomRec = shapeAtomAt(h, i);
    if (a.varId == varA && (a.kind == SH_PTS || a.minLen >= 1)) idxA = i;
    if (a.varId == varB && (a.kind == SH_PTS || a.minLen >= 1)) idxB = i;
  }
  // Under separating conjunction `*`, distinct spatial atoms occupy disjoint heap footprints.
  return idxA >= 0 && idxB >= 0 && idxA != idxB;
}

export function shapeCheckDlSymmetry(sPtr: usize, nodeA: i32, nodeB: i32): bool {
  if (sPtr == 0 || nodeA < 0 || nodeB < 0) return false;
  let h: ShapeHeap = changetype<ShapeHeap>(sPtr);
  let aPtsIdx: i32 = -1;
  let bPtsIdx: i32 = -1;
  for (let i: i32 = 0; i < h.atomCount; i++) {
    let a: ShapeAtomRec = shapeAtomAt(h, i);
    if (a.kind == SH_PTS) {
      if (a.varId == nodeA && a.nextVar == nodeB) aPtsIdx = i;
      if (a.varId == nodeB && a.prevVar == nodeA) bPtsIdx = i;
    } else if (a.kind == SH_DLSEG && a.minLen >= 2 && a.varId == nodeA && a.nextVar == nodeB) {
      return true;
    }
  }
  return aPtsIdx >= 0 && bPtsIdx >= 0 && aPtsIdx != bPtsIdx;
}

@unsafe
export function shapeBiAbduce(prePtr: usize, reqVar: i32, outAntiFrameVarPtr: usize): bool {
  if (prePtr == 0 || reqVar < 0) return false;
  if (shapeCheckDeref(prePtr, reqVar)) {
    if (outAntiFrameVarPtr != 0) store<i32>(outAntiFrameVarPtr, -1);
    return true;
  }
  // Synthesize missing anti-frame PTS(reqVar, -1, -1) into prePtr
  shapeAddPts(prePtr, reqVar, -1, -1);
  if (outAntiFrameVarPtr != 0) store<i32>(outAntiFrameVarPtr, reqVar);
  return true;
}

export function shapeFoldLseg(sPtr: usize, headVar: i32, midVar: i32, tailVar: i32): bool {
  if (sPtr == 0 || headVar < 0 || midVar < 0 || tailVar < 0) return false;
  let h: ShapeHeap = changetype<ShapeHeap>(sPtr);
  let headIdx: i32 = -1;
  let tailAtomIdx: i32 = -1;
  let tailMinLen: i32 = 0;
  for (let i: i32 = 0; i < h.atomCount; i++) {
    let a: ShapeAtomRec = shapeAtomAt(h, i);
    if (a.kind == SH_PTS && a.varId == headVar && a.nextVar == midVar) {
      headIdx = i;
    } else if (a.varId == midVar && a.nextVar == tailVar && (a.kind == SH_PTS || a.kind == SH_LSEG)) {
      tailAtomIdx = i;
      tailMinLen = a.kind == SH_PTS ? 1 : a.minLen;
    }
  }
  if (headIdx < 0 || tailAtomIdx < 0 || headIdx == tailAtomIdx) return false;
  let folded: ShapeAtomRec = shapeAtomAt(h, headIdx);
  folded.kind = SH_LSEG;
  folded.varId = headVar;
  folded.nextVar = tailVar;
  folded.prevVar = -1;
  folded.minLen = 1 + tailMinLen;
  // Tombstone absorbed midVar atom
  let absorbed: ShapeAtomRec = shapeAtomAt(h, tailAtomIdx);
  absorbed.kind = 0;
  absorbed.varId = -1;
  absorbed.nextVar = -1;
  return true;
}

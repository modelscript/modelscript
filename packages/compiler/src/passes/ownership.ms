// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Syntax Ownership, Borrow, & Relational Memory Safety Pass.
// Connects ModelScript AST to std/formal/memory-safety.ms (Polonius Datalog +
// Andersen Alias + Guard SAT + Index/Bounds Octagons + Graduated Tiers).

import { alloc, host_eprint, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_DEFER,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_MEMBER,
  NK_NEWTYPE,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STRUCT,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  newNode,
} from "../../stage0/ast";
import {
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I32,
  TY_I64,
  TY_PTR_F32,
  TY_PTR_F64,
  TY_PTR_I32,
  TY_PTR_I64,
  TY_PTR_TAG,
  TY_PTR_U8,
  TY_STRUCT_BASE,
  TY_U32,
  TY_USIZE,
  TY_VOID,
  isPtrType,
} from "../../stage0/checker";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_EQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_OROR,
  TK_PLUS,
  TK_STAR,
} from "../../stage0/lexer";
import {
  FnOwnershipSummary,
  MEM_ERR_CONSERVATIVE_TOP,
  MEM_ERR_DANGLING_ESCAPE,
  MEM_ERR_DATA_RACE,
  MEM_ERR_DOUBLE_FREE,
  MEM_ERR_MUT_ALIAS,
  MEM_ERR_NULL_DEREF,
  MEM_ERR_OOB,
  MEM_ERR_UNSAFE_FFI,
  MEM_ERR_UNSAFE_GLOBAL_MUT,
  MEM_ERR_UNSAFE_INDIRECT,
  MEM_ERR_UNSAFE_RAW_PTR,
  MEM_ERR_USE_AFTER_FREE,
  MEM_ERR_USE_AFTER_MOVE,
  MEM_TIER_SHARED_ARC,
  MEM_TIER_STACK,
  MEM_TIER_UNIQUE,
  ROLE_CONSUMED,
  ROLE_ESCAPES,
  ROLE_MUT_BORROW,
  memAddAlloc,
  memAddBorrow,
  memAddConservativeCall,
  memAddCopy,
  memAddEdge,
  memAddEscape,
  memAddFieldBorrow,
  memAddFieldRead,
  memAddFieldWrite,
  memAddFree,
  memAddIndexRead,
  memAddIndexWrite,
  memAddLoadPtr,
  memAddMove,
  memAddOctDiff,
  memAddOctLower,
  memAddOctUpper,
  memAddRead,
  memAddReturn,
  memAddStorePtr,
  memAddThreadAccess,
  memAddWrite,
  memBoundsProvedCount,
  memCheckDerefNull,
  memComputeSummary,
  memDischargedCount,
  memGetReuseSource,
  memGetShape,
  memGetVarTier,
  memHasOverflowed,
  memIsBoundsProvedAt,
  memNew,
  memPinOct,
  memRecordCustomViolation,
  memRestoreOct,
  memReusePairCount,
  memSetCapacity,
  memSetCapacityVar,
  memSetNonNull,
  memShapeBiAbducedCount,
  memShapeVerifiedCount,
  memShapeVerifyDeref,
  memSnapshotOct,
  memSolve,
  memSummaryParamRole,
  memTotalViolationCount,
  memViolationCode,
  memViolationCount,
  memViolationDischarged,
  memViolationKillLine,
  memViolationLine,
  memViolationProv,
  memWidenOct,
  shapeAddDlseg,
  shapeAddLseg,
  shapeAddPts,
  shapeFoldLseg,
} from "../../std/formal/memory-safety";
import {
  queryBeginCompute,
  queryCheckMemo,
  queryEndCompute,
  queryMemoValLen,
  queryMemoValPtr,
} from "../../std/incremental/query";
import { Buf, bufByte, bufI32, bufLen, bufNew, bufStr } from "../buf";

const Q_FN_OWNERSHIP: i32 = 15;
const MAX_CG_ITERS: i32 = 3;

struct TierEntry {
  fnIdx: i32;
  localIdx: i32;
  tier: i32;
  next: usize;
}

struct ReuseEntry {
  fnIdx: i32;
  localIdx: i32;
  srcLocalIdx: i32;
  next: usize;
}

struct SummaryEntry {
  fnIdx: i32;
  sumPtr: usize;
  hasCalls: i32;
  next: usize;
}

struct LastUseEntry {
  fnIdx: i32;
  localIdx: i32;
  stmtPtr: usize;
  next: usize;
}

struct DiagEntry {
  code: i32;
  line: i32;
  killLine: i32;
  prov: i32;
  next: usize;
}

struct IndexSite {
  nodePtr: usize;
  stmtPtr: usize;
  blockPtr: usize;
  fnNodePtr: usize;
  idxNodePtr: usize;
  pt: i32;
  capConst: i32;
  capLocalIdx: i32;
  capBaseLocalIdx: i32;
  capBaseType: i32;
  capFieldOffset: i32;
  capFieldNamePtr: usize;
  capFieldNameLen: i32;
  proved: i32;
  next: usize;
}

struct PassCtx {
  progPtr: usize;
  fnNodePtr: usize;
  memCtx: usize;
  maxVars: i32;
  paramCount: i32;
  nextPt: i32;
  curGuard: i32;
  nextGuardId: i32;

  guardLocalsPtr: usize;
  guardCount: i32;

  octLocalsPtr: usize;
  octCount: i32;

  curBlockPtr: usize;
  curBlockStmtPtr: usize;
  lastUseStmtsPtr: usize;
  spawnedPtr: usize;
  localCapConstsPtr: usize;
  localCapLocalsPtr: usize;
  firstIndexSite: usize;

  soundMode: i32;
  isUnsafeFn: i32;
  terminated: i32;
  hasOctOps: i32;
}

const OWN_HASH_BUCKETS: i32 = 4096;
const OWN_HASH_MASK: i32 = 4095;
const OWN_SUM_BUCKETS: i32 = 2048;
const OWN_SUM_MASK: i32 = 2047;

let gTierBuckets: usize = 0;
let gReuseBuckets: usize = 0;
let gLastUseBuckets: usize = 0;
let gSummaryBuckets: usize = 0;
let gFirstDiag: usize = 0;
let gLastDiag: usize = 0;
let gDiagCount: i32 = 0;
let gFirstIndexSite: usize = 0;
let gViolations: i32 = 0;
let gDischarged: i32 = 0;
let gUniqueCount: i32 = 0;
let gReuseCount: i32 = 0;
let gShapeVerified: i32 = 0;
let gShapeBiAbduced: i32 = 0;
let gBoundsProved: i32 = 0;
let gLoopsFolded: i32 = 0;
let gBoundsChecksInserted: i32 = 0;
let gBoundsChecksElided: i32 = 0;
let gCacheHits: i32 = 0;
let gSendSyncViolations: i32 = 0;

export function ownershipViolationCount(): i32 {
  return gViolations;
}

export function ownershipSendSyncViolationCount(): i32 {
  return gSendSyncViolations;
}

export function ownershipDischargedCount(): i32 {
  return gDischarged;
}

export function ownershipUniqueCount(): i32 {
  return gUniqueCount;
}

export function ownershipReuseCount(): i32 {
  return gReuseCount;
}

export function ownershipShapeVerifiedCount(): i32 {
  return gShapeVerified;
}

export function ownershipShapeBiAbducedCount(): i32 {
  return gShapeBiAbduced;
}

export function ownershipCacheHits(): i32 {
  return gCacheHits;
}

export function ownershipBoundsProvedCount(): i32 {
  return gBoundsProved;
}

export function ownershipLoopsFoldedCount(): i32 {
  return gLoopsFolded;
}

export function ownershipBoundsChecksInsertedCount(): i32 {
  return gBoundsChecksInserted;
}

export function ownershipBoundsChecksElidedCount(): i32 {
  return gBoundsChecksElided;
}

export function ownershipDiagCount(): i32 {
  return gDiagCount;
}

function getDiagAt(idx: i32): usize {
  if (idx < 0 || idx >= gDiagCount) return 0;
  let cur: usize = gFirstDiag;
  let i: i32 = 0;
  while (cur != 0) {
    if (i == idx) return cur;
    i += 1;
    cur = changetype<DiagEntry>(cur).next;
  }
  return 0;
}

export function ownershipDiagCode(idx: i32): i32 {
  let d: usize = getDiagAt(idx);
  return d != 0 ? changetype<DiagEntry>(d).code : 0;
}

export function ownershipDiagLine(idx: i32): i32 {
  let d: usize = getDiagAt(idx);
  return d != 0 ? changetype<DiagEntry>(d).line : 0;
}

export function ownershipDiagKillLine(idx: i32): i32 {
  let d: usize = getDiagAt(idx);
  return d != 0 ? changetype<DiagEntry>(d).killLine : 0;
}

export function ownershipDiagProv(idx: i32): i32 {
  let d: usize = getDiagAt(idx);
  return d != 0 ? changetype<DiagEntry>(d).prov : 0;
}

@unsafe
function recordDiag(code: i32, line: i32, killLine: i32, prov: i32): void {
  let dp: usize = alloc(sizeof(DiagEntry));
  let de: DiagEntry = changetype<DiagEntry>(dp);
  de.code = code;
  de.line = line;
  de.killLine = killLine;
  de.prov = prov;
  de.next = 0;
  if (gLastDiag != 0) {
    changetype<DiagEntry>(gLastDiag).next = dp;
  } else {
    gFirstDiag = dp;
  }
  gLastDiag = dp;
  gDiagCount += 1;
}

@unsafe
function ownPairBucket(fnIdx: i32, localIdx: i32): i32 {
  let h: i32 = (fnIdx * 16777619) ^ (localIdx * 2654435761);
  return h & OWN_HASH_MASK;
}

@unsafe
function ownFnBucket(fnIdx: i32): i32 {
  return (fnIdx * 2654435761) & OWN_SUM_MASK;
}

@unsafe
function resetOwnershipTables(): void {
  if (gTierBuckets == 0) gTierBuckets = alloc(OWN_HASH_BUCKETS * 8);
  if (gReuseBuckets == 0) gReuseBuckets = alloc(OWN_HASH_BUCKETS * 8);
  if (gLastUseBuckets == 0) gLastUseBuckets = alloc(OWN_HASH_BUCKETS * 8);
  if (gSummaryBuckets == 0) gSummaryBuckets = alloc(OWN_SUM_BUCKETS * 8);
  for (let i: i32 = 0; i < OWN_HASH_BUCKETS; i++) {
    let off: usize = (i * 8) as usize;
    store<i64>(gTierBuckets + off, 0 as i64);
    store<i64>(gReuseBuckets + off, 0 as i64);
    store<i64>(gLastUseBuckets + off, 0 as i64);
  }
  for (let i: i32 = 0; i < OWN_SUM_BUCKETS; i++) {
    store<i64>(gSummaryBuckets + ((i * 8) as usize), 0 as i64);
  }
}

@unsafe
export function ownershipGetLastUseStmt(fnIdx: i32, localIdx: i32): usize {
  if (fnIdx < 0 || localIdx < 0 || gLastUseBuckets == 0) return 0;
  let b: i32 = ownPairBucket(fnIdx, localIdx);
  let cur: usize = load<i64>(gLastUseBuckets + ((b * 8) as usize)) as usize;
  while (cur != 0) {
    let e: LastUseEntry = changetype<LastUseEntry>(cur);
    if (e.fnIdx == fnIdx && e.localIdx == localIdx) return e.stmtPtr;
    cur = e.next;
  }
  return 0;
}

@unsafe
function recordLastUseStmt(fnIdx: i32, localIdx: i32, stmtPtr: usize): void {
  if (fnIdx < 0 || localIdx < 0 || stmtPtr == 0 || gLastUseBuckets == 0) return;
  let b: i32 = ownPairBucket(fnIdx, localIdx);
  let off: usize = (b * 8) as usize;
  let ep: usize = alloc(sizeof(LastUseEntry));
  let ne: LastUseEntry = changetype<LastUseEntry>(ep);
  ne.fnIdx = fnIdx;
  ne.localIdx = localIdx;
  ne.stmtPtr = stmtPtr;
  ne.next = load<i64>(gLastUseBuckets + off) as usize;
  store<i64>(gLastUseBuckets + off, ep as i64);
}

@unsafe
function markVarUsedInCurStmt(p: PassCtx, varId: i32): void {
  if (p.curBlockStmtPtr == 0 || varId < 0 || varId >= p.maxVars) return;
  store<i64>(p.lastUseStmtsPtr + ((varId * 8) as usize), p.curBlockStmtPtr as i64);
}

@unsafe
export function ownershipGetReuseSource(fnIdx: i32, localIdx: i32): i32 {
  if (fnIdx < 0 || localIdx < 0 || gReuseBuckets == 0) return -1;
  let b: i32 = ownPairBucket(fnIdx, localIdx);
  let cur: usize = load<i64>(gReuseBuckets + ((b * 8) as usize)) as usize;
  while (cur != 0) {
    let e: ReuseEntry = changetype<ReuseEntry>(cur);
    if (e.fnIdx == fnIdx && e.localIdx == localIdx) return e.srcLocalIdx;
    cur = e.next;
  }
  return -1;
}

@unsafe
function recordReuseSource(fnIdx: i32, localIdx: i32, srcLocalIdx: i32): void {
  if (fnIdx < 0 || localIdx < 0 || srcLocalIdx < 0 || gReuseBuckets == 0) return;
  let b: i32 = ownPairBucket(fnIdx, localIdx);
  let off: usize = (b * 8) as usize;
  let ep: usize = alloc(sizeof(ReuseEntry));
  let ne: ReuseEntry = changetype<ReuseEntry>(ep);
  ne.fnIdx = fnIdx;
  ne.localIdx = localIdx;
  ne.srcLocalIdx = srcLocalIdx;
  ne.next = load<i64>(gReuseBuckets + off) as usize;
  store<i64>(gReuseBuckets + off, ep as i64);
}

@unsafe
export function ownershipGetLocalTier(fnIdx: i32, localIdx: i32): i32 {
  if (fnIdx < 0 || localIdx < 0 || gTierBuckets == 0) return -1;
  let b: i32 = ownPairBucket(fnIdx, localIdx);
  let cur: usize = load<i64>(gTierBuckets + ((b * 8) as usize)) as usize;
  while (cur != 0) {
    let e: TierEntry = changetype<TierEntry>(cur);
    if (e.fnIdx == fnIdx && e.localIdx == localIdx) return e.tier;
    cur = e.next;
  }
  return -1;
}

@unsafe
function recordLocalTier(fnIdx: i32, localIdx: i32, tier: i32): void {
  if (gTierBuckets == 0) return;
  let b: i32 = ownPairBucket(fnIdx, localIdx);
  let off: usize = (b * 8) as usize;
  let head: usize = load<i64>(gTierBuckets + off) as usize;
  let cur: usize = head;
  while (cur != 0) {
    let e: TierEntry = changetype<TierEntry>(cur);
    if (e.fnIdx == fnIdx && e.localIdx == localIdx) {
      e.tier = tier;
      return;
    }
    cur = e.next;
  }
  let ep: usize = alloc(sizeof(TierEntry));
  let ne: TierEntry = changetype<TierEntry>(ep);
  ne.fnIdx = fnIdx;
  ne.localIdx = localIdx;
  ne.tier = tier;
  ne.next = head;
  store<i64>(gTierBuckets + off, ep as i64);
}

@unsafe
export function ownershipFnSummaryEntry(fnIdx: i32): usize {
  if (gSummaryBuckets == 0) return 0;
  let b: i32 = ownFnBucket(fnIdx);
  let cur: usize = load<i64>(gSummaryBuckets + ((b * 8) as usize)) as usize;
  while (cur != 0) {
    let s: SummaryEntry = changetype<SummaryEntry>(cur);
    if (s.fnIdx == fnIdx) return cur;
    cur = s.next;
  }
  return 0;
}

@unsafe
export function ownershipFnSummary(fnIdx: i32): usize {
  let ePtr: usize = ownershipFnSummaryEntry(fnIdx);
  return ePtr != 0 ? changetype<SummaryEntry>(ePtr).sumPtr : 0;
}

@unsafe
function recordFnSummaryWithCalls(fnIdx: i32, sumPtr: usize, hasCalls: i32): void {
  if (gSummaryBuckets == 0) return;
  let b: i32 = ownFnBucket(fnIdx);
  let off: usize = (b * 8) as usize;
  let head: usize = load<i64>(gSummaryBuckets + off) as usize;
  let cur: usize = head;
  while (cur != 0) {
    let s: SummaryEntry = changetype<SummaryEntry>(cur);
    if (s.fnIdx == fnIdx) {
      s.sumPtr = sumPtr;
      s.hasCalls = hasCalls;
      return;
    }
    cur = s.next;
  }
  let sp: usize = alloc(sizeof(SummaryEntry));
  let ns: SummaryEntry = changetype<SummaryEntry>(sp);
  ns.fnIdx = fnIdx;
  ns.sumPtr = sumPtr;
  ns.hasCalls = hasCalls;
  ns.next = head;
  store<i64>(gSummaryBuckets + off, sp as i64);
}

@unsafe
function recordFnSummary(fnIdx: i32, sumPtr: usize): void {
  recordFnSummaryWithCalls(fnIdx, sumPtr, 1);
}

function allocPt(p: PassCtx): i32 {
  let id: i32 = p.nextPt;
  p.nextPt += 1;
  return id;
}

@unsafe
function internGuardVar(p: PassCtx, localIdx: i32): i32 {
  for (let i: i32 = 0; i < p.guardCount; i++) {
    if (load<i32>(p.guardLocalsPtr + ((i * 4) as usize)) == localIdx) {
      return i + 1;
    }
  }
  if (p.guardCount >= 30) return 0;
  let id: i32 = p.guardCount;
  store<i32>(p.guardLocalsPtr + ((id * 4) as usize), localIdx);
  p.guardCount += 1;
  return id + 1;
}

@unsafe
function internOctVar(p: PassCtx, localIdx: i32): i32 {
  if (localIdx < 0) return -1;
  for (let i: i32 = 0; i < p.octCount; i++) {
    if (load<i32>(p.octLocalsPtr + ((i * 4) as usize)) == localIdx) {
      return i;
    }
  }
  if (p.octCount >= 32) return -1;
  let id: i32 = p.octCount;
  store<i32>(p.octLocalsPtr + ((id * 4) as usize), localIdx);
  p.octCount += 1;
  return id;
}

function isNameEq(n: AstNode, sPtr: usize, sLen: i32): bool {
  return n.kind == NK_IDENT && sliceEq(n.namePtr, n.nameLen, sPtr, sLen);
}

function isSafeRuntimeHookCall(c: AstNode): bool {
  return (
    isNameEq(c, "alloc" as usize, 5) ||
    isNameEq(c, "malloc" as usize, 6) ||
    isNameEq(c, "allocBytes" as usize, 10) ||
    isNameEq(c, "__ms_alloc" as usize, 10) ||
    isNameEq(c, "free" as usize, 4) ||
    isNameEq(c, "__ms_free" as usize, 9) ||
    isNameEq(c, "__ms_arc_release" as usize, 16) ||
    isNameEq(c, "__ms_arc_retain" as usize, 15) ||
    isNameEq(c, "arenaMark" as usize, 9) ||
    isNameEq(c, "arenaReset" as usize, 10) ||
    isNameEq(c, "arenaInit" as usize, 9) ||
    isNameEq(c, "host_exit" as usize, 9)
  );
}

function findProgramFnByIdx(progPtr: usize, wasmIdx: i32): usize {
  if (progPtr == 0 || wasmIdx < 0) return 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && d.resolvedIdx == wasmIdx) return cur;
    cur = d.next;
  }
  return 0;
}

function findProgramFnByNamePtr(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  if (progPtr == 0 || namePtr == 0 || nameLen <= 0) return 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return cur;
    cur = d.next;
  }
  return 0;
}

function fieldTypeByteSizeFromAst(fNode: AstNode): i32 {
  if (fNode.typeNode != 0) {
    let tn: AstNode = changetype<AstNode>(fNode.typeNode);
    if (tn.namePtr != 0) {
      if (sliceEq(tn.namePtr, tn.nameLen, "u8" as usize, 2)) return 1;
      if (sliceEq(tn.namePtr, tn.nameLen, "f64" as usize, 3) || sliceEq(tn.namePtr, tn.nameLen, "i64" as usize, 3)) {
        return 8;
      }
    }
    return 4;
  }
  if (fNode.right != 0) {
    let rk: i32 = changetype<AstNode>(fNode.right).kind;
    if (rk == NK_FLOAT) return 8;
  }
  return 4;
}

function isFieldI32Type(fNode: AstNode): bool {
  if (fNode.typeNode != 0) {
    let tn: AstNode = changetype<AstNode>(fNode.typeNode);
    return tn.namePtr != 0 && sliceEq(tn.namePtr, tn.nameLen, "i32" as usize, 3);
  }
  return fNode.right != 0 && changetype<AstNode>(fNode.right).kind == NK_INT;
}

@unsafe
function findStructLenFieldNode(progPtr: usize, structTypeId: i32, outOffsetPtr: usize): usize {
  if (progPtr == 0 || structTypeId < TY_STRUCT_BASE || structTypeId >= TY_PTR_TAG) return 0;
  let targetId: i32 = structTypeId - TY_STRUCT_BASE;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (
      (d.kind == NK_STRUCT || d.kind == NK_CLASS || d.kind == NK_ENTITY) &&
      d.resolvedIdx == targetId
    ) {
      let isPacked: i32 = d.intVal & 1;
      let offset: i32 = 0;
      let fPtr: usize = d.firstChild;
      while (fPtr != 0) {
        let fNode: AstNode = changetype<AstNode>(fPtr);
        if (fNode.kind == NK_FIELD || fNode.kind == NK_PROP) {
          let fSize: i32 = fieldTypeByteSizeFromAst(fNode);
          let align: i32 = isPacked != 0 ? 1 : fSize;
          if (align > 1) {
            offset = (offset + align - 1) & ~(align - 1);
          }
          if (isFieldI32Type(fNode) && isSliceLenName(fNode.namePtr, fNode.nameLen)) {
            store<i32>(outOffsetPtr, offset);
            return fPtr;
          }
          offset += fSize;
        }
        fPtr = fNode.next;
      }
      return 0;
    }
    cur = d.next;
  }
  return 0;
}

function recordStructFieldIndexSite(
  p: PassCtx,
  idxNode: AstNode,
  nodePtr: usize,
  baseLocal: i32,
  baseType: i32,
  fieldOff: i32,
  lenFieldPtr: usize,
  pt: i32
): void {
  if (p.curBlockPtr == 0 || p.curBlockStmtPtr == 0 || idxNode.right == 0 || lenFieldPtr == 0) return;
  let lf: AstNode = changetype<AstNode>(lenFieldPtr);
  let sp: usize = alloc(sizeof(IndexSite));
  let s: IndexSite = changetype<IndexSite>(sp);
  s.nodePtr = nodePtr;
  s.stmtPtr = p.curBlockStmtPtr;
  s.blockPtr = p.curBlockPtr;
  s.fnNodePtr = p.fnNodePtr;
  s.idxNodePtr = idxNode.right;
  s.pt = pt;
  s.capConst = -1;
  s.capLocalIdx = -1;
  s.capBaseLocalIdx = baseLocal;
  s.capBaseType = baseType;
  s.capFieldOffset = fieldOff;
  s.capFieldNamePtr = lf.namePtr;
  s.capFieldNameLen = lf.nameLen;
  s.proved = 0;
  s.next = p.firstIndexSite;
  p.firstIndexSite = sp;
}

@unsafe
function recordIndexSite(p: PassCtx, idxNode: AstNode, nodePtr: usize, baseVar: i32, pt: i32): void {
  if (p.curBlockPtr == 0 || p.curBlockStmtPtr == 0 || idxNode.right == 0) return;
  if (baseVar < 0 || baseVar >= p.maxVars) return;
  let capC: i32 = load<i32>(p.localCapConstsPtr + ((baseVar * 4) as usize));
  let capL: i32 = load<i32>(p.localCapLocalsPtr + ((baseVar * 4) as usize));
  if (capC < 0 && capL < 0) return;
  let sp: usize = alloc(sizeof(IndexSite));
  let s: IndexSite = changetype<IndexSite>(sp);
  s.nodePtr = nodePtr;
  s.stmtPtr = p.curBlockStmtPtr;
  s.blockPtr = p.curBlockPtr;
  s.fnNodePtr = p.fnNodePtr;
  s.idxNodePtr = idxNode.right;
  s.pt = pt;
  s.capConst = capC;
  s.capLocalIdx = capL;
  s.capBaseLocalIdx = -1;
  s.capBaseType = 0;
  s.capFieldOffset = -1;
  s.capFieldNamePtr = 0;
  s.capFieldNameLen = 0;
  s.proved = 0;
  s.next = p.firstIndexSite;
  p.firstIndexSite = sp;
}
function isAllocCall(callNode: AstNode): bool {
  if (callNode.left == 0) return false;
  let c: AstNode = changetype<AstNode>(callNode.left);
  return (
    isNameEq(c, "alloc" as usize, 5) ||
    isNameEq(c, "malloc" as usize, 6) ||
    isNameEq(c, "allocBytes" as usize, 10) ||
    isNameEq(c, "__ms_alloc" as usize, 10)
  );
}

function isFreeCall(callNode: AstNode): bool {
  if (callNode.left == 0) return false;
  let c: AstNode = changetype<AstNode>(callNode.left);
  return (
    isNameEq(c, "free" as usize, 4) ||
    isNameEq(c, "__ms_free" as usize, 9) ||
    isNameEq(c, "__ms_arc_release" as usize, 16)
  );
}

function extractBaseLocal(exprPtr: usize): i32 {
  if (exprPtr == 0) return -1;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_IDENT) return n.resolvedIdx;
  if (n.kind == NK_CAST || n.kind == NK_MEMBER || n.kind == NK_INDEX) {
    return extractBaseLocal(n.left);
  }
  if (n.kind == NK_CALL && n.resolvedIdx == -4 && n.firstChild != 0) {
    return extractBaseLocal(n.firstChild);
  }
  if (n.kind == NK_BINARY && (n.op == TK_PLUS || n.op == TK_MINUS)) {
    return extractBaseLocal(n.left);
  }
  if (n.kind == NK_UNARY && (n.op == TK_STAR || n.op == TK_AMP)) {
    return extractBaseLocal(n.left);
  }
  return -1;
}

function extractConstSize(exprPtr: usize): i32 {
  if (exprPtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_INT) return n.intVal;
  if (n.kind == NK_BINARY && n.op == TK_STAR && n.left != 0 && n.right != 0) {
    let ln: AstNode = changetype<AstNode>(n.left);
    let rn: AstNode = changetype<AstNode>(n.right);
    if (ln.kind == NK_INT && rn.kind == NK_INT) {
      return ln.intVal * rn.intVal;
    }
  }
  if (n.kind == NK_CALL && isAllocCall(n) && n.firstChild != 0) {
    return extractConstSize(n.firstChild);
  }
  if (n.kind == NK_RECORD_LIT) return 16;
  if (n.kind == NK_ARRAY_LIT) return n.resolvedIdx > 0 ? n.resolvedIdx : 16;
  return 0;
}

function extractAllocCapLocal(exprPtr: usize): i32 {
  if (exprPtr == 0) return -1;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_CALL && isAllocCall(n) && n.firstChild != 0) {
    let arg: AstNode = changetype<AstNode>(n.firstChild);
    if (arg.kind == NK_IDENT && arg.resolvedIdx >= 0) return arg.resolvedIdx;
    if (arg.kind == NK_BINARY && arg.op == TK_STAR) {
      if (arg.left != 0 && changetype<AstNode>(arg.left).kind == NK_IDENT) {
        return changetype<AstNode>(arg.left).resolvedIdx;
      }
      if (arg.right != 0 && changetype<AstNode>(arg.right).kind == NK_IDENT) {
        return changetype<AstNode>(arg.right).resolvedIdx;
      }
    }
  }
  return -1;
}

@unsafe
function hashFieldName(namePtr: usize, nameLen: i32): i32 {
  if (namePtr == 0 || nameLen <= 0) return 0;
  let h: i32 = 216613626;
  for (let i: i32 = 0; i < nameLen; i++) {
    h = (h ^ (load<u8>(namePtr + (i as usize)) as i32)) * 16777619;
  }
  return (h & 0x7fffffff);
}

function isManagedOrPtrType(ty: i32): bool {
  return ty >= TY_STRUCT_BASE || ty >= TY_PTR_TAG;
}

const SCAN_HAS_INDEX: i32 = 1;
const SCAN_HAS_THREAD: i32 = 2;
const SCAN_HAS_CALL: i32 = 4;
const SCAN_HAS_HEAP_OR_PTR: i32 = 8;

@unsafe
function scanFnFeatures(stmtPtr: usize, flagsPtr: ptr<i32>): i32 {
  if (stmtPtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let mx: i32 = 0;
  let k: i32 = n.kind;
  if (n.resolvedIdx > mx && (k == NK_LET || k == NK_IDENT)) mx = n.resolvedIdx;
  if (k == NK_INDEX) {
    flagsPtr[0] = flagsPtr[0] | SCAN_HAS_INDEX | SCAN_HAS_HEAP_OR_PTR;
  } else if (k == NK_CALL) {
    flagsPtr[0] = flagsPtr[0] | SCAN_HAS_CALL;
    if (isThreadSpawnCall(n)) {
      flagsPtr[0] = flagsPtr[0] | SCAN_HAS_THREAD | SCAN_HAS_HEAP_OR_PTR;
    } else if (
      isAllocCall(n) ||
      isFreeCall(n) ||
      n.resolvedIdx == -2 ||
      n.resolvedIdx == -3 ||
      n.resolvedIdx == -4 ||
      isManagedOrPtrType(n.resolvedType) ||
      isPtrType(n.resolvedType)
    ) {
      flagsPtr[0] = flagsPtr[0] | SCAN_HAS_HEAP_OR_PTR;
    }
  } else if (k == NK_MEMBER || k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    flagsPtr[0] = flagsPtr[0] | SCAN_HAS_HEAP_OR_PTR;
  } else if (k == NK_UNARY && (n.op == TK_AMP || n.op == TK_STAR)) {
    flagsPtr[0] = flagsPtr[0] | SCAN_HAS_HEAP_OR_PTR;
  } else if (k == NK_LET && (isManagedOrPtrType(n.resolvedType) || isPtrType(n.resolvedType))) {
    flagsPtr[0] = flagsPtr[0] | SCAN_HAS_HEAP_OR_PTR;
  }
  let c: i32 = scanFnFeatures(n.left, flagsPtr);
  if (c > mx) mx = c;
  c = scanFnFeatures(n.right, flagsPtr);
  if (c > mx) mx = c;
  c = scanFnFeatures(n.extra, flagsPtr);
  if (c > mx) mx = c;
  let ch: usize = n.firstChild;
  while (ch != 0) {
    c = scanFnFeatures(ch, flagsPtr);
    if (c > mx) mx = c;
    ch = changetype<AstNode>(ch).next;
  }
  return mx;
}

function applyRelationalGuardToOct(p: PassCtx, condPtr: usize, negate: bool): void {
  if (condPtr == 0) return;
  let c: AstNode = changetype<AstNode>(condPtr);
  if (c.kind != NK_BINARY) return;
  let op: i32 = c.op;
  if (op == TK_ANDAND && !negate) {
    applyRelationalGuardToOct(p, c.left, false);
    applyRelationalGuardToOct(p, c.right, false);
    return;
  }
  if (c.left == 0 || c.right == 0) return;
  let l: AstNode = changetype<AstNode>(c.left);
  let r: AstNode = changetype<AstNode>(c.right);

  if (negate) {
    if (op == TK_LT) op = TK_GTE;
    else if (op == TK_LTE) op = TK_GT;
    else if (op == TK_GT) op = TK_LTE;
    else if (op == TK_GTE) op = TK_LT;
    else return;
  }

  if (l.kind == NK_IDENT && r.kind == NK_IDENT && l.resolvedIdx >= 0 && r.resolvedIdx >= 0) {
    let vl: i32 = internOctVar(p, l.resolvedIdx);
    let vr: i32 = internOctVar(p, r.resolvedIdx);
    if (vl >= 0 && vr >= 0 && vl != vr) {
      if (op == TK_LT) memAddOctDiff(p.memCtx, vl, vr, -1);
      else if (op == TK_LTE) memAddOctDiff(p.memCtx, vl, vr, 0);
      else if (op == TK_GT) memAddOctDiff(p.memCtx, vr, vl, -1);
      else if (op == TK_GTE) memAddOctDiff(p.memCtx, vr, vl, 0);
    }
    return;
  }

  if (l.kind == NK_IDENT && r.kind == NK_INT && l.resolvedIdx >= 0) {
    let vl: i32 = internOctVar(p, l.resolvedIdx);
    if (vl >= 0) {
      if (op == TK_LT) memAddOctUpper(p.memCtx, vl, r.intVal - 1);
      else if (op == TK_LTE) memAddOctUpper(p.memCtx, vl, r.intVal);
      else if (op == TK_GT) memAddOctLower(p.memCtx, vl, r.intVal + 1);
      else if (op == TK_GTE) memAddOctLower(p.memCtx, vl, r.intVal);
    }
  }
}

function extractBoolGuard(p: PassCtx, condPtr: usize): i32 {
  if (condPtr == 0) return 0;
  let c: AstNode = changetype<AstNode>(condPtr);
  if (c.kind == NK_IDENT && c.resolvedIdx >= 0) {
    return internGuardVar(p, c.resolvedIdx);
  }
  if (c.kind == NK_UNARY && c.op == TK_BANG && c.left != 0) {
    let inner: AstNode = changetype<AstNode>(c.left);
    if (inner.kind == NK_IDENT && inner.resolvedIdx >= 0) {
      return -internGuardVar(p, inner.resolvedIdx);
    }
  }
  return 0;
}

@unsafe
function analyzeExpr(p: PassCtx, exprPtr: usize, pt: i32, isWriteTarget: bool): void {
  if (exprPtr == 0) return;
  let n: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;

  if (k == NK_IDENT) {
    if (n.resolvedIdx >= 0 && n.resolvedIdx < p.maxVars) {
      markVarUsedInCurStmt(p, n.resolvedIdx);
      if (load<i32>(p.spawnedPtr + ((n.resolvedIdx * 4) as usize)) != 0) {
        memAddThreadAccess(p.memCtx, pt, 0, n.resolvedIdx, isWriteTarget ? 1 : 0, -1, n.line);
      }
      if (isWriteTarget) {
        memAddWrite(p.memCtx, pt, n.resolvedIdx, p.curGuard, n.line);
      } else {
        memAddRead(p.memCtx, pt, n.resolvedIdx, p.curGuard, n.line);
      }
    }
    return;
  }

  if (k == NK_UNARY) {
    if (n.op == TK_STAR && n.left != 0) {
      let bv: i32 = extractBaseLocal(n.left);
      if (bv >= 0 && bv < p.maxVars) {
        markVarUsedInCurStmt(p, bv);
        memCheckDerefNull(p.memCtx, pt, bv, n.line);
        if (isWriteTarget) memAddWrite(p.memCtx, pt, bv, p.curGuard, n.line);
        else memAddRead(p.memCtx, pt, bv, p.curGuard, n.line);
        return;
      }
    }
    analyzeExpr(p, n.left, pt, isWriteTarget);
    return;
  }

  if (k == NK_MEMBER) {
    let bv: i32 = extractBaseLocal(n.left);
    if (bv >= 0 && bv < p.maxVars) {
      markVarUsedInCurStmt(p, bv);
      memShapeVerifyDeref(p.memCtx, bv);
      let fid: i32 = hashFieldName(n.namePtr, n.nameLen);
      if (isWriteTarget) memAddFieldWrite(p.memCtx, pt, bv, fid, p.curGuard, n.line);
      else memAddFieldRead(p.memCtx, pt, bv, fid, p.curGuard, n.line);
      return;
    }
    analyzeExpr(p, n.left, pt, isWriteTarget);
    return;
  }

  if (k == NK_INDEX) {
    let bv: i32 = extractBaseLocal(n.left);
    let idxOct: i32 = -1;
    if (n.right != 0) {
      let rn: AstNode = changetype<AstNode>(n.right);
      if (rn.kind == NK_IDENT && rn.resolvedIdx >= 0) {
        idxOct = internOctVar(p, rn.resolvedIdx);
      }
    }
    if (bv >= 0 && bv < p.maxVars) {
      markVarUsedInCurStmt(p, bv);
      if (load<i32>(p.spawnedPtr + ((bv * 4) as usize)) != 0) {
        memAddThreadAccess(p.memCtx, pt, 0, bv, isWriteTarget ? 1 : 0, idxOct, n.line);
      }
      if (isWriteTarget) memAddIndexWrite(p.memCtx, pt, bv, idxOct, n.line);
      else memAddIndexRead(p.memCtx, pt, bv, idxOct, n.line);
      let recordedStructCap: bool = false;
      if (n.left != 0 && changetype<AstNode>(n.left).kind == NK_MEMBER) {
        let memN: AstNode = changetype<AstNode>(n.left);
        if (memN.left != 0) {
          let memObj: AstNode = changetype<AstNode>(memN.left);
          if (memObj.resolvedType >= TY_STRUCT_BASE && memObj.resolvedType < TY_PTR_TAG) {
            let offBox: usize = alloc(4);
            let lfPtr: usize = findStructLenFieldNode(p.progPtr, memObj.resolvedType, offBox);
            if (lfPtr != 0) {
              recordStructFieldIndexSite(p, n, exprPtr, bv, memObj.resolvedType, load<i32>(offBox), lfPtr, pt);
              recordedStructCap = true;
            }
          }
        }
      }
      if (!recordedStructCap) {
        recordIndexSite(p, n, exprPtr, bv, pt);
      }
    } else {
      analyzeExpr(p, n.left, pt, isWriteTarget);
    }
    analyzeExpr(p, n.right, pt, false);
    return;
  }

  if (k == NK_BINARY) {
    if (p.soundMode != 0 && p.isUnsafeFn == 0 && (n.op == TK_PLUS || n.op == TK_MINUS)) {
      let lPtr: bool =
        n.left != 0 &&
        isPtrType(changetype<AstNode>(n.left).resolvedType) &&
        changetype<AstNode>(n.left).resolvedType != TY_USIZE;
      let rPtr: bool =
        n.right != 0 &&
        isPtrType(changetype<AstNode>(n.right).resolvedType) &&
        changetype<AstNode>(n.right).resolvedType != TY_USIZE;
      if (lPtr || rPtr || (isPtrType(n.resolvedType) && n.resolvedType != TY_USIZE)) {
        memRecordCustomViolation(p.memCtx, MEM_ERR_UNSAFE_RAW_PTR, pt, -1, n.line);
      }
    }
    analyzeExpr(p, n.left, pt, false);
    analyzeExpr(p, n.right, pt, false);
    return;
  }

  if (k == NK_CAST) {
    if (p.soundMode != 0 && p.isUnsafeFn == 0 && n.left != 0) {
      let src: AstNode = changetype<AstNode>(n.left);
      let isFromAlloc: bool = src.kind == NK_CALL && isAllocCall(src);
      if (!isFromAlloc && (isManagedOrPtrType(n.resolvedType) || isPtrType(n.resolvedType))) {
        if (!isManagedOrPtrType(src.resolvedType) && !isPtrType(src.resolvedType)) {
          memRecordCustomViolation(p.memCtx, MEM_ERR_UNSAFE_RAW_PTR, pt, -1, n.line);
        }
      }
    }
    analyzeExpr(p, n.left, pt, isWriteTarget);
    return;
  }

  if (k == NK_TERNARY) {
    analyzeExpr(p, n.left, pt, false);
    analyzeExpr(p, n.right, pt, false);
    analyzeExpr(p, n.extra, pt, false);
    return;
  }

  if (k == NK_ASSIGN) {
    let lhsPtr: usize = n.left;
    let rhsPtr: usize = n.right;
    let lhs: AstNode = changetype<AstNode>(lhsPtr);

    if (lhs.kind == NK_IDENT && lhs.resolvedIdx < 0 && p.soundMode != 0 && p.isUnsafeFn == 0) {
      memRecordCustomViolation(p.memCtx, MEM_ERR_UNSAFE_GLOBAL_MUT, pt, -1, n.line);
    }

    if (lhs.kind == NK_IDENT && lhs.resolvedIdx >= 0 && lhs.resolvedIdx < p.maxVars) {
      let dstVar: i32 = lhs.resolvedIdx;
      markVarUsedInCurStmt(p, dstVar);
      if (rhsPtr != 0) {
        let rhs: AstNode = changetype<AstNode>(rhsPtr);
        if ((rhs.kind == NK_CALL && isAllocCall(rhs)) || rhs.kind == NK_RECORD_LIT || rhs.kind == NK_ARRAY_LIT) {
          let sz: i32 = extractConstSize(rhsPtr);
          memAddAlloc(p.memCtx, pt, dstVar, 0, sz > 0 ? sz : 16, n.line);
          if (rhs.kind == NK_ARRAY_LIT && rhs.intVal > 0) {
            memSetCapacity(p.memCtx, dstVar, rhs.intVal);
          }
          analyzeExpr(p, rhsPtr, pt, false);
          return;
        }
        if ((rhs.kind == NK_INDEX || rhs.kind == NK_MEMBER) && (isManagedOrPtrType(lhs.resolvedType) || isManagedOrPtrType(rhs.resolvedType))) {
          let cVar: i32 = extractBaseLocal(rhs.left);
          if (cVar >= 0 && cVar < p.maxVars) {
            memAddLoadPtr(p.memCtx, pt, dstVar, cVar, n.line);
            markVarUsedInCurStmt(p, cVar);
            analyzeExpr(p, rhsPtr, pt, false);
            return;
          }
        }
        let isDirectPtrCopy: bool =
          (rhs.kind == NK_IDENT || rhs.kind == NK_CAST || (rhs.kind == NK_CALL && rhs.resolvedIdx == -4)) &&
          (isManagedOrPtrType(lhs.resolvedType) || isManagedOrPtrType(rhs.resolvedType));
        if (isDirectPtrCopy) {
          let srcVar: i32 = extractBaseLocal(rhsPtr);
          if (srcVar >= 0 && srcVar < p.maxVars) {
            markVarUsedInCurStmt(p, srcVar);
            memAddCopy(p.memCtx, pt, dstVar, srcVar, n.line);
            return;
          }
        }
      }
      analyzeExpr(p, rhsPtr, pt, false);
      return;
    }

    // `*p = val`, `p.f = val`, `a[i] = val`
    if ((lhs.kind == NK_MEMBER || lhs.kind == NK_INDEX) && rhsPtr != 0) {
      let lbv: i32 = extractBaseLocal(lhs.left);
      let rVar: i32 = extractBaseLocal(rhsPtr);
      let rNode: AstNode = changetype<AstNode>(rhsPtr);
      if (lbv >= 0 && lbv < p.maxVars && rVar >= 0 && rVar < p.maxVars) {
        markVarUsedInCurStmt(p, lbv);
        markVarUsedInCurStmt(p, rVar);
        if (lhs.kind == NK_MEMBER) {
          if (sliceEq(lhs.namePtr, lhs.nameLen, "next" as usize, 4)) {
            shapeAddPts(memGetShape(p.memCtx), lbv, rVar, -1);
          } else if (sliceEq(lhs.namePtr, lhs.nameLen, "prev" as usize, 4)) {
            shapeAddPts(memGetShape(p.memCtx), lbv, -1, rVar);
          }
        }
        if (isManagedOrPtrType(rNode.resolvedType) || rNode.kind == NK_CAST) {
          memAddStorePtr(p.memCtx, pt, lbv, rVar, n.line);
        }
      }
    }
    analyzeExpr(p, lhsPtr, pt, true);
    analyzeExpr(p, rhsPtr, pt, false);
    return;
  }

  if (k == NK_CALL) {
    if (p.soundMode != 0 && p.isUnsafeFn == 0) {
      if (n.resolvedIdx == -2 || n.resolvedIdx == -3) {
        memRecordCustomViolation(p.memCtx, MEM_ERR_UNSAFE_RAW_PTR, pt, -1, n.line);
      } else if (n.resolvedIdx == -4) {
        let isAllocWrap: bool =
          n.firstChild != 0 &&
          changetype<AstNode>(n.firstChild).kind == NK_CALL &&
          isAllocCall(changetype<AstNode>(n.firstChild));
        if (!isAllocWrap) {
          memRecordCustomViolation(p.memCtx, MEM_ERR_UNSAFE_RAW_PTR, pt, -1, n.line);
        }
      } else if (n.left != 0) {
        let cn: AstNode = changetype<AstNode>(n.left);
        if (cn.kind != NK_IDENT && n.resolvedIdx != -5) {
          if (!ssNodeHasAnnotation(p.fnNodePtr, "safe_indirect" as usize, 13)) {
            memRecordCustomViolation(p.memCtx, MEM_ERR_UNSAFE_INDIRECT, pt, -1, n.line);
          }
        } else if (!isSafeRuntimeHookCall(cn)) {
          let declFn: usize = findProgramFnByIdx(p.progPtr, n.resolvedIdx);
          if (declFn == 0) declFn = findProgramFnByNamePtr(p.progPtr, cn.namePtr, cn.nameLen);
          if (declFn != 0) {
            let dfn: AstNode = changetype<AstNode>(declFn);
            if ((dfn.op & 2) != 0 && !ssNodeHasAnnotation(declFn, "safe" as usize, 4)) {
              memRecordCustomViolation(p.memCtx, MEM_ERR_UNSAFE_FFI, pt, -1, n.line);
            }
          }
        }
      }
    }

    if (n.resolvedIdx == -28 && n.firstChild != 0) {
      // threadSpawn(workerFn, stackTop, argPtr)
      let a1: usize = changetype<AstNode>(n.firstChild).next;
      let a2: usize = a1 != 0 ? changetype<AstNode>(a1).next : 0;
      if (a2 != 0) {
        let argVar: i32 = extractBaseLocal(a2);
        if (argVar >= 0 && argVar < p.maxVars) {
          markVarUsedInCurStmt(p, argVar);
          store<i32>(p.spawnedPtr + ((argVar * 4) as usize), 1);
          memAddThreadAccess(p.memCtx, pt, 1, argVar, 1, -1, n.line);
        }
      }
      return;
    }
    if (isFreeCall(n)) {
      if (n.firstChild != 0) {
        let arg0: i32 = extractBaseLocal(n.firstChild);
        if (arg0 >= 0 && arg0 < p.maxVars) {
          markVarUsedInCurStmt(p, arg0);
          memAddFree(p.memCtx, pt, arg0, p.curGuard, n.line);
        } else {
          analyzeExpr(p, n.firstChild, pt, false);
        }
      }
      return;
    }

    // Builtin load<T>(p) -> -2, store<T>(p, v) -> -3, changetype<T>(p) -> -4
    if (n.resolvedIdx == -2 && n.firstChild != 0) {
      let pv: i32 = extractBaseLocal(n.firstChild);
      if (pv >= 0 && pv < p.maxVars) {
        markVarUsedInCurStmt(p, pv);
        memCheckDerefNull(p.memCtx, pt, pv, n.line);
        memAddRead(p.memCtx, pt, pv, p.curGuard, n.line);
      }
      let rest: usize = changetype<AstNode>(n.firstChild).next;
      while (rest != 0) {
        analyzeExpr(p, rest, pt, false);
        rest = changetype<AstNode>(rest).next;
      }
      return;
    }
    if (n.resolvedIdx == -3 && n.firstChild != 0) {
      let pv: i32 = extractBaseLocal(n.firstChild);
      if (pv >= 0 && pv < p.maxVars) {
        markVarUsedInCurStmt(p, pv);
        memCheckDerefNull(p.memCtx, pt, pv, n.line);
        memAddWrite(p.memCtx, pt, pv, p.curGuard, n.line);
      }
      let rest: usize = changetype<AstNode>(n.firstChild).next;
      while (rest != 0) {
        analyzeExpr(p, rest, pt, false);
        rest = changetype<AstNode>(rest).next;
      }
      return;
    }

    let sumPtr: usize = n.resolvedIdx >= 0 ? ownershipFnSummary(n.resolvedIdx) : 0;
    let argIdx: i32 = 0;
    let a: usize = n.firstChild;
    while (a != 0) {
      let an: AstNode = changetype<AstNode>(a);
      if (an.kind == NK_IDENT && an.resolvedIdx >= 0 && an.resolvedIdx < p.maxVars && sumPtr != 0) {
        markVarUsedInCurStmt(p, an.resolvedIdx);
        let role: i32 = memSummaryParamRole(sumPtr, argIdx);
        if ((role & ROLE_CONSUMED) != 0) {
          memAddMove(p.memCtx, pt, an.resolvedIdx, -1, p.curGuard, an.line);
        } else if ((role & ROLE_ESCAPES) != 0) {
          memAddEscape(p.memCtx, pt, an.resolvedIdx, an.line);
        } else if ((role & ROLE_MUT_BORROW) != 0) {
          memAddWrite(p.memCtx, pt, an.resolvedIdx, p.curGuard, an.line);
        } else {
          memAddRead(p.memCtx, pt, an.resolvedIdx, p.curGuard, an.line);
        }
      } else {
        analyzeExpr(p, a, pt, false);
      }
      argIdx += 1;
      a = an.next;
    }
    return;
  }

  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let ch: usize = n.firstChild;
    while (ch != 0) {
      let cn: AstNode = changetype<AstNode>(ch);
      if (cn.kind == NK_PROP) analyzeExpr(p, cn.right, pt, false);
      else analyzeExpr(p, ch, pt, false);
      ch = cn.next;
    }
  }
}

@unsafe
function isSliceLenName(ptr: usize, len: i32): bool {
  if (ptr == 0 || len <= 0) return false;
  if (
    sliceEq(ptr, len, "len" as usize, 3) ||
    sliceEq(ptr, len, "n" as usize, 1) ||
    sliceEq(ptr, len, "size" as usize, 4) ||
    sliceEq(ptr, len, "count" as usize, 5) ||
    sliceEq(ptr, len, "cap" as usize, 3)
  ) {
    return true;
  }
  if (len > 3 && sliceEq(ptr + ((len - 3) as usize), 3, "Len" as usize, 3)) return true;
  if (len > 4 && sliceEq(ptr + ((len - 4) as usize), 4, "Size" as usize, 4)) return true;
  if (len > 4 && sliceEq(ptr + ((len - 4) as usize), 4, "_len" as usize, 4)) return true;
  if (len > 5 && sliceEq(ptr + ((len - 5) as usize), 5, "Count" as usize, 5)) return true;
  return false;
}

function ensureBlockStmt(stmtPtr: usize): usize {
  if (stmtPtr == 0) return 0;
  let s: AstNode = changetype<AstNode>(stmtPtr);
  if (s.kind == NK_BLOCK) return stmtPtr;
  let blkPtr: usize = newNode(NK_BLOCK, s.line, s.col);
  let blk: AstNode = changetype<AstNode>(blkPtr);
  blk.firstChild = stmtPtr;
  blk.resolvedType = TY_VOID;
  s.next = 0;
  return blkPtr;
}

function normalizeSoundBlocksStmt(stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;
  if (k == NK_BLOCK) {
    let ch: usize = n.firstChild;
    while (ch != 0) {
      normalizeSoundBlocksStmt(ch);
      ch = changetype<AstNode>(ch).next;
    }
    return;
  }
  if (k == NK_IF) {
    n.right = ensureBlockStmt(n.right);
    normalizeSoundBlocksStmt(n.right);
    if (n.extra != 0) {
      if (changetype<AstNode>(n.extra).kind != NK_IF) {
        n.extra = ensureBlockStmt(n.extra);
      }
      normalizeSoundBlocksStmt(n.extra);
    }
    return;
  }
  if (k == NK_WHILE) {
    n.right = ensureBlockStmt(n.right);
    normalizeSoundBlocksStmt(n.right);
    return;
  }
  if (k == NK_FOR) {
    n.firstChild = ensureBlockStmt(n.firstChild);
    normalizeSoundBlocksStmt(n.firstChild);
    return;
  }
  if (k == NK_DEFER && n.left != 0) {
    normalizeSoundBlocksStmt(n.left);
  }
}

function isTraversalField(namePtr: usize, nameLen: i32): i32 {
  if (namePtr == 0 || nameLen <= 0) return 0;
  if (sliceEq(namePtr, nameLen, "next" as usize, 4)) return 1;
  if (sliceEq(namePtr, nameLen, "prev" as usize, 4)) return 2;
  if (sliceEq(namePtr, nameLen, "left" as usize, 4)) return 3;
  if (sliceEq(namePtr, nameLen, "right" as usize, 5)) return 3;
  if (sliceEq(namePtr, nameLen, "parent" as usize, 6)) return 3;
  if (sliceEq(namePtr, nameLen, "child" as usize, 5)) return 3;
  if (sliceEq(namePtr, nameLen, "head" as usize, 4)) return 3;
  if (sliceEq(namePtr, nameLen, "tail" as usize, 4)) return 3;
  if (sliceEq(namePtr, nameLen, "other" as usize, 5)) return 3;
  return 0;
}

@unsafe
function findCondTraversalInStmt(stmtPtr: usize, outCurVarPtr: usize): i32 {
  if (stmtPtr == 0) return 0;
  let sn: AstNode = changetype<AstNode>(stmtPtr);
  if (sn.kind == NK_BLOCK) {
    let c: usize = sn.firstChild;
    while (c != 0) {
      let fk: i32 = findCondTraversalInStmt(c, outCurVarPtr);
      if (fk != 0) return fk;
      c = changetype<AstNode>(c).next;
    }
    return 0;
  }
  if (sn.kind == NK_IF) {
    let fk1: i32 = findCondTraversalInStmt(sn.right, outCurVarPtr);
    if (fk1 != 0) return fk1;
    return findCondTraversalInStmt(sn.extra, outCurVarPtr);
  }
  if (sn.kind == NK_EXPR_STMT && sn.left != 0) {
    let expr: AstNode = changetype<AstNode>(sn.left);
    if (expr.kind == NK_ASSIGN && expr.left != 0 && expr.right != 0) {
      let lhs: AstNode = changetype<AstNode>(expr.left);
      let rhs: AstNode = changetype<AstNode>(expr.right);
      if (lhs.kind == NK_IDENT && lhs.resolvedIdx >= 0 && rhs.kind == NK_MEMBER) {
        let fk: i32 = isTraversalField(rhs.namePtr, rhs.nameLen);
        if (fk != 0) {
          let bv: i32 = extractBaseLocal(rhs.left);
          if (bv == lhs.resolvedIdx) {
            store<i32>(outCurVarPtr, bv);
            return fk;
          }
        }
      }
    }
  }
  return 0;
}

@unsafe
function foldWhileHeapLoop(p: PassCtx, condPtr: usize, bodyPtr: usize): bool {
  if (bodyPtr == 0) return false;
  let bn: AstNode = changetype<AstNode>(bodyPtr);
  let curStmt: usize = bn.kind == NK_BLOCK ? bn.firstChild : bodyPtr;
  let singleStmt: bool = bn.kind != NK_BLOCK;

  let curVar: i32 = -1;
  let nxtVar: i32 = -1;
  let fieldKind: i32 = 0;
  let nxtLoadIdx: i32 = -1;
  let freeVar: i32 = -1;
  let freeIdx: i32 = -1;
  let advanceCurIdx: i32 = -1;
  let advanceNxtIdx: i32 = -1;
  let idx: i32 = 0;

  while (curStmt != 0) {
    let sn: AstNode = changetype<AstNode>(curStmt);
    if (sn.kind == NK_LET && sn.resolvedIdx >= 0 && sn.right != 0) {
      let rhs: AstNode = changetype<AstNode>(sn.right);
      let fk: i32 = rhs.kind == NK_MEMBER ? isTraversalField(rhs.namePtr, rhs.nameLen) : 0;
      if (fk != 0) {
        let bv: i32 = extractBaseLocal(rhs.left);
        if (bv >= 0 && bv != sn.resolvedIdx) {
          curVar = bv;
          nxtVar = sn.resolvedIdx;
          fieldKind = fk;
          nxtLoadIdx = idx;
        }
      }
    } else if (sn.kind == NK_IF) {
      let cVarBox: usize = alloc(4);
      store<i32>(cVarBox, -1);
      let fkIf: i32 = findCondTraversalInStmt(curStmt, cVarBox);
      if (fkIf != 0) {
        let bvIf: i32 = load<i32>(cVarBox);
        if (bvIf >= 0) {
          curVar = bvIf;
          fieldKind = fkIf;
          advanceCurIdx = idx;
        }
      }
    } else if (sn.kind == NK_EXPR_STMT && sn.left != 0) {
      let expr: AstNode = changetype<AstNode>(sn.left);
      if (expr.kind == NK_ASSIGN && expr.left != 0 && expr.right != 0) {
        let lhs: AstNode = changetype<AstNode>(expr.left);
        let rhs: AstNode = changetype<AstNode>(expr.right);
        if (lhs.kind == NK_IDENT && lhs.resolvedIdx >= 0) {
          let fk2: i32 = rhs.kind == NK_MEMBER ? isTraversalField(rhs.namePtr, rhs.nameLen) : 0;
          if (fk2 != 0) {
            let bv: i32 = extractBaseLocal(rhs.left);
            if (bv == lhs.resolvedIdx) {
              curVar = bv;
              fieldKind = fk2;
              advanceCurIdx = idx;
            } else if (bv >= 0) {
              curVar = bv;
              nxtVar = lhs.resolvedIdx;
              fieldKind = fk2;
              nxtLoadIdx = idx;
            }
          } else if (rhs.kind == NK_IDENT && rhs.resolvedIdx >= 0) {
            if (nxtVar >= 0 && rhs.resolvedIdx == nxtVar && (curVar < 0 || lhs.resolvedIdx == curVar)) {
              curVar = lhs.resolvedIdx;
              advanceNxtIdx = idx;
            }
          }
        }
      } else if (expr.kind == NK_CALL && isFreeCall(expr) && expr.firstChild != 0) {
        let fv: i32 = extractBaseLocal(expr.firstChild);
        if (fv >= 0) {
          freeVar = fv;
          freeIdx = idx;
        }
      }
    }
    idx += 1;
    if (singleStmt) break;
    curStmt = sn.next;
  }

  let shp: usize = memGetShape(p.memCtx);
  if (curVar >= 0 && nxtVar >= 0 && nxtLoadIdx >= 0 && advanceNxtIdx > nxtLoadIdx) {
    let safeFree: bool =
      freeIdx < 0 ||
      (freeVar == curVar && freeIdx > nxtLoadIdx && freeIdx < advanceNxtIdx);
    if (safeFree) {
      if (fieldKind == 2) {
        shapeAddPts(shp, curVar, -1, nxtVar);
        shapeAddDlseg(shp, curVar, 0, 0);
      } else {
        shapeAddPts(shp, curVar, nxtVar, -1);
        shapeAddLseg(shp, nxtVar, 0, 0);
        shapeFoldLseg(shp, curVar, nxtVar, 0);
      }
      gLoopsFolded += 1;
      return true;
    }
    return false;
  }
  if (curVar >= 0 && advanceCurIdx >= 0 && freeIdx < 0) {
    if (fieldKind == 2) shapeAddDlseg(shp, curVar, 0, 0);
    else shapeAddLseg(shp, curVar, 0, 0);
    gLoopsFolded += 1;
    return true;
  }
  return false;
}

@unsafe
function analyzeStmt(p: PassCtx, stmtPtr: usize, entryPt: i32): i32 {
  if (stmtPtr == 0) return entryPt;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;

  if (k == NK_BLOCK) {
    let prevBlk: usize = p.curBlockPtr;
    let prevTop: usize = p.curBlockStmtPtr;
    p.curBlockPtr = stmtPtr;
    let curPt: i32 = entryPt;
    let c: usize = n.firstChild;
    while (c != 0) {
      p.curBlockStmtPtr = c;
      curPt = analyzeStmt(p, c, curPt);
      if (p.terminated != 0) break;
      c = changetype<AstNode>(c).next;
    }
    p.curBlockPtr = prevBlk;
    p.curBlockStmtPtr = prevTop;
    return curPt;
  }

  if (k == NK_LET) {
    let pt: i32 = allocPt(p);
    memAddEdge(p.memCtx, entryPt, pt);
    let vId: i32 = n.resolvedIdx;
    if (vId >= 0 && vId < p.maxVars) {
      markVarUsedInCurStmt(p, vId);
      if (n.right != 0) {
        let rhs: AstNode = changetype<AstNode>(n.right);
        let isExplicitZero: bool =
          (rhs.kind == NK_INT && rhs.intVal == 0) ||
          (rhs.kind == NK_CAST && rhs.left != 0 && changetype<AstNode>(rhs.left).kind == NK_INT && changetype<AstNode>(rhs.left).intVal == 0);
        if (!isExplicitZero) {
          memSetNonNull(p.memCtx, vId);
        }
        if (rhs.kind == NK_INT) {
          let ov: i32 = internOctVar(p, vId);
          if (ov >= 0) {
            memAddOctUpper(p.memCtx, ov, rhs.intVal);
            memAddOctLower(p.memCtx, ov, rhs.intVal);
          }
        } else if ((rhs.kind == NK_INDEX || rhs.kind == NK_MEMBER) && (isManagedOrPtrType(n.resolvedType) || isManagedOrPtrType(rhs.resolvedType))) {
          let cVar: i32 = extractBaseLocal(rhs.left);
          if (cVar >= 0 && cVar < p.maxVars) {
            memAddLoadPtr(p.memCtx, pt, vId, cVar, n.line);
            markVarUsedInCurStmt(p, cVar);
            analyzeExpr(p, n.right, pt, false);
            return pt;
          }
        } else if ((rhs.kind == NK_CALL && isAllocCall(rhs)) || rhs.kind == NK_RECORD_LIT || rhs.kind == NK_ARRAY_LIT || (rhs.kind == NK_CAST && rhs.left != 0 && changetype<AstNode>(rhs.left).kind == NK_CALL && isAllocCall(changetype<AstNode>(rhs.left))) || (rhs.kind == NK_CALL && rhs.resolvedIdx == -4 && rhs.firstChild != 0 && changetype<AstNode>(rhs.firstChild).kind == NK_CALL && isAllocCall(changetype<AstNode>(rhs.firstChild)))) {
          let allocExpr: usize = n.right;
          if (rhs.kind == NK_CAST && rhs.left != 0) allocExpr = rhs.left;
          else if (rhs.kind == NK_CALL && rhs.resolvedIdx == -4 && rhs.firstChild != 0) allocExpr = rhs.firstChild;
          let sz: i32 = extractConstSize(allocExpr);
          memAddAlloc(p.memCtx, pt, vId, 0, sz > 0 ? sz : 16, n.line);
          if (rhs.kind == NK_ARRAY_LIT && rhs.intVal > 0) {
            memSetCapacity(p.memCtx, vId, rhs.intVal);
            store<i32>(p.localCapConstsPtr + ((vId * 4) as usize), rhs.intVal);
          } else {
            let capLocal: i32 = extractAllocCapLocal(allocExpr);
            if (capLocal >= 0) {
              let capOct: i32 = internOctVar(p, capLocal);
              if (capOct >= 0) memSetCapacityVar(p.memCtx, vId, capOct);
              store<i32>(p.localCapLocalsPtr + ((vId * 4) as usize), capLocal);
            } else if (sz > 0 && isPtrType(n.resolvedType) && n.resolvedType != TY_USIZE) {
              let ty: i32 = n.resolvedType;
              let innerTy: i32 = ty >= TY_PTR_TAG ? ty - TY_PTR_TAG : ty;
              let elemSz: i32 = 1;
              if (ty == TY_PTR_I32 || ty == TY_PTR_F32 || innerTy == TY_I32 || innerTy == TY_U32 || innerTy == TY_F32) {
                elemSz = 4;
              } else if (ty == TY_PTR_I64 || ty == TY_PTR_F64 || innerTy == TY_I64 || innerTy == TY_F64 || innerTy == TY_USIZE) {
                elemSz = 8;
              }
              let elemCap: i32 = sz / elemSz;
              if (elemCap > 0) {
                store<i32>(p.localCapConstsPtr + ((vId * 4) as usize), elemCap);
                if (p.soundMode != 0) {
                  memSetCapacity(p.memCtx, vId, elemCap);
                }
              }
            }
          }
          analyzeExpr(p, n.right, pt, false);
          return pt;
        } else if (rhs.kind == NK_UNARY && rhs.op == TK_AMP && rhs.left != 0) {
          let lhsNode: AstNode = changetype<AstNode>(rhs.left);
          if (lhsNode.kind == NK_MEMBER) {
            let mbv: i32 = extractBaseLocal(lhsNode.left);
            if (mbv >= 0 && mbv < p.maxVars) {
              let fid: i32 = hashFieldName(lhsNode.namePtr, lhsNode.nameLen);
              memAddFieldBorrow(p.memCtx, pt, vId, mbv, fid, 1, n.line);
              return pt;
            }
          }
          let targetVar: i32 = extractBaseLocal(rhs.left);
          if (targetVar >= 0 && targetVar < p.maxVars) {
            memAddAlloc(p.memCtx, pt, targetVar, 1, 8, n.line);
            memAddBorrow(p.memCtx, pt, vId, targetVar, 1, n.line);
            return pt;
          }
        } else if (rhs.kind == NK_IDENT && rhs.resolvedIdx >= 0 && rhs.resolvedIdx < p.maxVars) {
          if (isManagedOrPtrType(n.resolvedType) || isManagedOrPtrType(rhs.resolvedType)) {
            let srcCapC: i32 = load<i32>(p.localCapConstsPtr + ((rhs.resolvedIdx * 4) as usize));
            let srcCapL: i32 = load<i32>(p.localCapLocalsPtr + ((rhs.resolvedIdx * 4) as usize));
            if (srcCapC >= 0) store<i32>(p.localCapConstsPtr + ((vId * 4) as usize), srcCapC);
            if (srcCapL >= 0) store<i32>(p.localCapLocalsPtr + ((vId * 4) as usize), srcCapL);
            memAddCopy(p.memCtx, pt, vId, rhs.resolvedIdx, n.line);
            return pt;
          }
        } else if (rhs.kind == NK_CALL && rhs.resolvedIdx == -4 && rhs.firstChild != 0) {
          // changetype<T>(src)
          let srcV: i32 = extractBaseLocal(rhs.firstChild);
          if (srcV >= 0 && srcV < p.maxVars) {
            memAddCopy(p.memCtx, pt, vId, srcV, n.line);
            return pt;
          }
        }
        analyzeExpr(p, n.right, pt, false);
      }
    }
    return pt;
  }

  if (k == NK_EXPR_STMT) {
    let pt: i32 = allocPt(p);
    memAddEdge(p.memCtx, entryPt, pt);
    if (n.left != 0) {
      let lnNode: AstNode = changetype<AstNode>(n.left);
      if (lnNode.kind == NK_ASSIGN && lnNode.left != 0 && changetype<AstNode>(lnNode.left).kind == NK_IDENT) {
        let lhs: AstNode = changetype<AstNode>(lnNode.left);
        if (lhs.resolvedIdx >= 0 && lhs.resolvedIdx < p.maxVars) {
          let dstVar: i32 = lhs.resolvedIdx;
          markVarUsedInCurStmt(p, dstVar);
          let postPt: i32 = allocPt(p);
          memAddEdge(p.memCtx, pt, postPt);
          if (lnNode.right != 0) {
            let rhsPtr: usize = lnNode.right;
            let rhs: AstNode = changetype<AstNode>(rhsPtr);
            if ((rhs.kind == NK_CALL && isAllocCall(rhs)) || rhs.kind == NK_RECORD_LIT || rhs.kind == NK_ARRAY_LIT) {
              analyzeExpr(p, rhsPtr, pt, false);
              let sz: i32 = extractConstSize(rhsPtr);
              memAddAlloc(p.memCtx, postPt, dstVar, 0, sz > 0 ? sz : 16, lnNode.line);
              if (rhs.kind == NK_ARRAY_LIT && rhs.intVal > 0) {
                memSetCapacity(p.memCtx, dstVar, rhs.intVal);
              }
              return postPt;
            }
            if ((rhs.kind == NK_INDEX || rhs.kind == NK_MEMBER) && (isManagedOrPtrType(lhs.resolvedType) || isManagedOrPtrType(rhs.resolvedType))) {
              let cVar: i32 = extractBaseLocal(rhs.left);
              if (cVar >= 0 && cVar < p.maxVars) {
                markVarUsedInCurStmt(p, cVar);
                analyzeExpr(p, rhsPtr, pt, false);
                memAddLoadPtr(p.memCtx, postPt, dstVar, cVar, lnNode.line);
                return postPt;
              }
            }
            let isDirectPtrCopy: bool =
              (rhs.kind == NK_IDENT || rhs.kind == NK_CAST || (rhs.kind == NK_CALL && rhs.resolvedIdx == -4)) &&
              (isManagedOrPtrType(lhs.resolvedType) || isManagedOrPtrType(rhs.resolvedType));
            if (isDirectPtrCopy) {
              let srcVar: i32 = extractBaseLocal(rhsPtr);
              if (srcVar >= 0 && srcVar < p.maxVars) {
                markVarUsedInCurStmt(p, srcVar);
                memAddCopy(p.memCtx, postPt, dstVar, srcVar, lnNode.line);
                return postPt;
              }
            }
            analyzeExpr(p, rhsPtr, pt, false);
          }
          return postPt;
        }
      }
      analyzeExpr(p, n.left, pt, false);
    }
    return pt;
  }

  if (k == NK_RETURN) {
    let pt: i32 = allocPt(p);
    memAddEdge(p.memCtx, entryPt, pt);
    if (n.left != 0) {
      let retN: AstNode = changetype<AstNode>(n.left);
      if (
        retN.kind == NK_IDENT ||
        retN.kind == NK_CAST ||
        (retN.kind == NK_CALL && retN.resolvedIdx == -4)
      ) {
        let rv: i32 = extractBaseLocal(n.left);
        if (rv >= 0 && rv < p.maxVars) {
          memAddReturn(p.memCtx, pt, rv, n.line);
        } else {
          analyzeExpr(p, n.left, pt, false);
        }
      } else {
        analyzeExpr(p, n.left, pt, false);
      }
    }
    p.terminated = 1;
    return pt;
  }

  if (k == NK_IF) {
    let condPt: i32 = allocPt(p);
    memAddEdge(p.memCtx, entryPt, condPt);
    analyzeExpr(p, n.left, condPt, false);

    let gLit: i32 = extractBoolGuard(p, n.left);
    let savedGuard: i32 = p.curGuard;
    let octSnap: usize = p.hasOctOps != 0 ? memSnapshotOct(p.memCtx) : 0;
    let joinPt: i32 = allocPt(p);

    // Then branch
    let thenStart: i32 = allocPt(p);
    memAddEdge(p.memCtx, condPt, thenStart);
    if (gLit != 0) p.curGuard = gLit;
    if (p.hasOctOps != 0) {
      applyRelationalGuardToOct(p, n.left, false);
      memPinOct(p.memCtx);
    }
    p.terminated = 0;
    let thenEnd: i32 = analyzeStmt(p, n.right, thenStart);
    let thenTerm: i32 = p.terminated;
    if (thenTerm == 0) memAddEdge(p.memCtx, thenEnd, joinPt);

    // Else branch
    if (p.hasOctOps != 0) memRestoreOct(p.memCtx, octSnap);
    p.curGuard = savedGuard;
    let elseTerm: i32 = 0;
    if (n.extra != 0) {
      let elseStart: i32 = allocPt(p);
      memAddEdge(p.memCtx, condPt, elseStart);
      if (gLit != 0) p.curGuard = -gLit;
      if (p.hasOctOps != 0) {
        applyRelationalGuardToOct(p, n.left, true);
        memPinOct(p.memCtx);
      }
      p.terminated = 0;
      let elseEnd: i32 = analyzeStmt(p, n.extra, elseStart);
      elseTerm = p.terminated;
      if (elseTerm == 0) memAddEdge(p.memCtx, elseEnd, joinPt);
      if (p.hasOctOps != 0) memRestoreOct(p.memCtx, octSnap);
      p.curGuard = savedGuard;
    } else {
      memAddEdge(p.memCtx, condPt, joinPt);
    }

    p.terminated = (thenTerm != 0 && elseTerm != 0 && n.extra != 0) ? 1 : 0;
    return joinPt;
  }

  if (k == NK_WHILE) {
    let condPt: i32 = allocPt(p);
    let bodyStart: i32 = allocPt(p);
    let exitPt: i32 = allocPt(p);
    memAddEdge(p.memCtx, entryPt, condPt);
    analyzeExpr(p, n.left, condPt, false);
    memAddEdge(p.memCtx, condPt, bodyStart);
    memAddEdge(p.memCtx, condPt, exitPt);

    let octSnap: usize = p.hasOctOps != 0 ? memSnapshotOct(p.memCtx) : 0;
    if (p.hasOctOps != 0) {
      applyRelationalGuardToOct(p, n.left, false);
      memPinOct(p.memCtx);
    }
    p.terminated = 0;
    let bodyEnd: i32 = analyzeStmt(p, n.right, bodyStart);
    let folded: bool = foldWhileHeapLoop(p, n.left, n.right);
    if (p.terminated == 0 && !folded) memAddEdge(p.memCtx, bodyEnd, condPt);
    if (p.hasOctOps != 0) {
      memWidenOct(p.memCtx, octSnap);
      memRestoreOct(p.memCtx, octSnap);
    }
    p.terminated = 0;
    return exitPt;
  }

  if (k == NK_FOR) {
    let initPt: i32 = analyzeStmt(p, n.extra, entryPt);
    let condPt: i32 = allocPt(p);
    let bodyStart: i32 = allocPt(p);
    let exitPt: i32 = allocPt(p);
    memAddEdge(p.memCtx, initPt, condPt);
    if (n.left != 0) analyzeExpr(p, n.left, condPt, false);
    memAddEdge(p.memCtx, condPt, bodyStart);
    memAddEdge(p.memCtx, condPt, exitPt);

    let octSnap: usize = p.hasOctOps != 0 ? memSnapshotOct(p.memCtx) : 0;
    if (p.hasOctOps != 0) {
      if (n.extra != 0) {
        let initN: AstNode = changetype<AstNode>(n.extra);
        if (initN.kind == NK_LET && initN.resolvedIdx >= 0 && initN.right != 0) {
          let initRhs: AstNode = changetype<AstNode>(initN.right);
          if (initRhs.kind == NK_INT) {
            let iOct: i32 = internOctVar(p, initN.resolvedIdx);
            if (iOct >= 0) memAddOctLower(p.memCtx, iOct, initRhs.intVal);
          }
        }
      }
      if (n.left != 0) applyRelationalGuardToOct(p, n.left, false);
      memPinOct(p.memCtx);
    }
    p.terminated = 0;
    let bodyEnd: i32 = analyzeStmt(p, n.firstChild, bodyStart);
    if (n.right != 0) analyzeExpr(p, n.right, bodyEnd, false);
    if (p.terminated == 0) memAddEdge(p.memCtx, bodyEnd, condPt);
    if (p.hasOctOps != 0) {
      memWidenOct(p.memCtx, octSnap);
      memRestoreOct(p.memCtx, octSnap);
    }
    p.terminated = 0;
    return exitPt;
  }

  if (k == NK_DEFER && n.left != 0) {
    return analyzeStmt(p, n.left, entryPt);
  }

  return entryPt;
}

@unsafe
function eprintViolation(fnNode: AstNode, code: i32, line: i32, killLine: i32, prov: i32): void {
  let sb: usize = bufNew(192);
  bufStr(sb, "[memory-safety] ");
  if (code == MEM_ERR_USE_AFTER_FREE) bufStr(sb, "use-after-free");
  else if (code == MEM_ERR_DOUBLE_FREE) bufStr(sb, "double-free");
  else if (code == MEM_ERR_USE_AFTER_MOVE) bufStr(sb, "use-after-move");
  else if (code == MEM_ERR_MUT_ALIAS) bufStr(sb, "mutable-alias-conflict");
  else if (code == MEM_ERR_DANGLING_ESCAPE) bufStr(sb, "dangling-stack-escape");
  else if (code == MEM_ERR_OOB) bufStr(sb, "out-of-bounds");
  else if (code == MEM_ERR_NULL_DEREF) bufStr(sb, "null-dereference");
  else if (code == MEM_ERR_DATA_RACE) bufStr(sb, "data-race");
  else if (code == MEM_ERR_UNSAFE_RAW_PTR) bufStr(sb, "unsafe-raw-ptr");
  else if (code == MEM_ERR_UNSAFE_FFI) bufStr(sb, "unsafe-ffi");
  else if (code == MEM_ERR_UNSAFE_INDIRECT) bufStr(sb, "unsafe-indirect-call");
  else if (code == MEM_ERR_CONSERVATIVE_TOP) bufStr(sb, "conservative-capacity-overflow");
  else if (code == MEM_ERR_UNSAFE_GLOBAL_MUT) bufStr(sb, "unsafe-global-mutation");
  else bufStr(sb, "ownership-violation");

  bufStr(sb, " in ");
  if (fnNode.namePtr != 0 && fnNode.nameLen > 0) {
    for (let i: i32 = 0; i < fnNode.nameLen; i++) {
      bufByte(sb, load<u8>(fnNode.namePtr + (i as usize)) as i32);
    }
  } else {
    bufStr(sb, "<fn>");
  }
  bufStr(sb, " at line ");
  bufI32(sb, line);
  if (killLine > 0) {
    bufStr(sb, " (origin line ");
    bufI32(sb, killLine);
    bufStr(sb, ")");
  }
  bufStr(sb, " (prov=");
  bufI32(sb, prov);
  bufStr(sb, ")\n");
  host_eprint(changetype<Buf>(sb).data as usize, bufLen(sb));
}

@unsafe
function analyzeFn(
  progPtr: usize,
  fnNodePtr: usize,
  strictMode: bool,
  soundMode: bool,
  recordResults: bool
): i32 {
  let fnNode: AstNode = changetype<AstNode>(fnNodePtr);
  if (fnNode.kind != NK_FN || (fnNode.op & 2) != 0 || fnNode.right == 0) return 0;

  let paramCount: i32 = 0;
  let hasPtrParam: bool = false;
  let paramNode: usize = fnNode.firstChild;
  while (paramNode != 0) {
    let pn: AstNode = changetype<AstNode>(paramNode);
    if (isManagedOrPtrType(pn.resolvedType) || isPtrType(pn.resolvedType)) {
      hasPtrParam = true;
    }
    paramCount += 1;
    paramNode = pn.next;
  }

  let flagsBox: ptr<i32> = alloc(4) as ptr<i32>;
  flagsBox[0] = 0;
  let maxLocal: i32 = scanFnFeatures(fnNode.right, flagsBox);
  let scanFlags: i32 = flagsBox[0];
  let hasCalls: i32 = (scanFlags & SCAN_HAS_CALL) != 0 ? 1 : 0;

  if (!hasPtrParam && (scanFlags & (SCAN_HAS_INDEX | SCAN_HAS_THREAD | SCAN_HAS_HEAP_OR_PTR)) == 0) {
    if (!recordResults && ownershipFnSummary(fnNode.resolvedIdx) == 0) {
      let emptySum: usize = memComputeSummary(0, fnNode.resolvedIdx, paramCount);
      recordFnSummaryWithCalls(fnNode.resolvedIdx, emptySum, 0);
    }
    return 0;
  }

  let maxVars: i32 = (maxLocal > paramCount ? maxLocal : paramCount) + 16;
  if (maxVars > 256) maxVars = 256;

  let pPtr: usize = alloc(sizeof(PassCtx));
  let p: PassCtx = changetype<PassCtx>(pPtr);
  p.progPtr = progPtr;
  p.fnNodePtr = fnNodePtr;
  let hasOct: bool = (scanFlags & (SCAN_HAS_INDEX | SCAN_HAS_THREAD)) != 0;
  let maxPts: i32 = (strictMode || soundMode || hasOct) ? (maxVars <= 24 ? 48 : 128) : (maxVars <= 24 ? 24 : 48);
  p.memCtx = memNew(maxVars, maxPts);
  p.maxVars = maxVars;
  p.paramCount = paramCount;
  p.nextPt = 1;
  p.curGuard = 0;
  p.nextGuardId = 1;
  p.guardLocalsPtr = alloc(32 * 4);
  p.guardCount = 0;
  p.octLocalsPtr = alloc(32 * 4);
  p.octCount = 0;
  p.curBlockPtr = 0;
  p.curBlockStmtPtr = 0;
  p.lastUseStmtsPtr = alloc(maxVars * 8);
  p.spawnedPtr = alloc(maxVars * 4);
  p.localCapConstsPtr = alloc(maxVars * 4);
  p.localCapLocalsPtr = alloc(maxVars * 4);
  for (let ci: i32 = 0; ci < maxVars; ci++) {
    store<i32>(p.localCapConstsPtr + ((ci * 4) as usize), -1);
    store<i32>(p.localCapLocalsPtr + ((ci * 4) as usize), -1);
  }
  p.firstIndexSite = 0;
  p.soundMode = soundMode ? 1 : 0;
  p.isUnsafeFn = ssNodeHasAnnotation(fnNodePtr, "unsafe" as usize, 6) ? 1 : 0;
  p.terminated = 0;
  p.hasOctOps = (scanFlags & (SCAN_HAS_INDEX | SCAN_HAS_THREAD)) != 0 ? 1 : 0;

  // Mark params non-null, register Octagon indices for int params, and pair (ptr, len) slices
  let pi: i32 = 0;
  let lenParamCount: i32 = 0;
  let uniqueLenParamIdx: i32 = -1;
  paramNode = fnNode.firstChild;
  while (paramNode != 0) {
    let pn: AstNode = changetype<AstNode>(paramNode);
    memSetNonNull(p.memCtx, pi);
    if (p.hasOctOps != 0 && !isManagedOrPtrType(pn.resolvedType) && !isPtrType(pn.resolvedType)) {
      internOctVar(p, pi);
    }
    if (pn.resolvedType == TY_I32 && isSliceLenName(pn.namePtr, pn.nameLen)) {
      lenParamCount += 1;
      uniqueLenParamIdx = pi;
    }
    pi += 1;
    paramNode = pn.next;
  }
  // Second pass over params: pair adjacent `(ptr, len)` or non-adjacent `<name>Len` / unique len
  pi = 0;
  paramNode = fnNode.firstChild;
  while (paramNode != 0) {
    let pn: AstNode = changetype<AstNode>(paramNode);
    if (isPtrType(pn.resolvedType) && pn.resolvedType != TY_USIZE) {
      let pairedLenIdx: i32 = -1;
      if (pn.next != 0) {
        let nxtP: AstNode = changetype<AstNode>(pn.next);
        if (nxtP.resolvedType == TY_I32 && isSliceLenName(nxtP.namePtr, nxtP.nameLen)) {
          pairedLenIdx = pi + 1;
        }
      }
      if (pairedLenIdx < 0) {
        let pj: i32 = 0;
        let pScan: usize = fnNode.firstChild;
        while (pScan != 0) {
          let pjn: AstNode = changetype<AstNode>(pScan);
          if (pjn.resolvedType == TY_I32 && pn.nameLen > 0 && pn.namePtr != 0 && pjn.namePtr != 0) {
            if (
              pjn.nameLen == pn.nameLen + 3 &&
              sliceEq(pjn.namePtr, pn.nameLen, pn.namePtr, pn.nameLen) &&
              sliceEq(pjn.namePtr + (pn.nameLen as usize), 3, "Len" as usize, 3)
            ) {
              pairedLenIdx = pj;
              break;
            }
            if (
              pjn.nameLen == pn.nameLen + 4 &&
              sliceEq(pjn.namePtr, pn.nameLen, pn.namePtr, pn.nameLen) &&
              sliceEq(pjn.namePtr + (pn.nameLen as usize), 4, "_len" as usize, 4)
            ) {
              pairedLenIdx = pj;
              break;
            }
          }
          pj += 1;
          pScan = pjn.next;
        }
      }
      if (pairedLenIdx < 0 && lenParamCount == 1 && uniqueLenParamIdx >= 0) {
        pairedLenIdx = uniqueLenParamIdx;
      }
      if (pairedLenIdx >= 0) {
        store<i32>(p.localCapLocalsPtr + ((pi * 4) as usize), pairedLenIdx);
        let cOct: i32 = internOctVar(p, pairedLenIdx);
        if (cOct >= 0) memSetCapacityVar(p.memCtx, pi, cOct);
      }
    }
    pi += 1;
    paramNode = pn.next;
  }

  analyzeStmt(p, fnNode.right, 0);

  if (p.soundMode != 0 && p.isUnsafeFn == 0 && memHasOverflowed(p.memCtx)) {
    memRecordCustomViolation(p.memCtx, MEM_ERR_CONSERVATIVE_TOP, p.nextPt, -1, fnNode.line);
  }

  let activeViols: i32 = memSolve(p.memCtx);
  let sumPtr: usize = memComputeSummary(p.memCtx, fnNode.resolvedIdx, paramCount);
  recordFnSummaryWithCalls(fnNode.resolvedIdx, sumPtr, hasCalls);

  if (recordResults) {
    gDischarged += memDischargedCount(p.memCtx);
    gReuseCount += memReusePairCount(p.memCtx);
    gShapeVerified += memShapeVerifiedCount(p.memCtx);
    gShapeBiAbduced += memShapeBiAbducedCount(p.memCtx);
    gBoundsProved += memBoundsProvedCount(p.memCtx);

    let sitePtr: usize = p.firstIndexSite;
    while (sitePtr != 0) {
      let site: IndexSite = changetype<IndexSite>(sitePtr);
      let nextSite: usize = site.next;
      site.proved = memIsBoundsProvedAt(p.memCtx, site.pt) ? 1 : 0;
      site.next = gFirstIndexSite;
      gFirstIndexSite = sitePtr;
      sitePtr = nextSite;
    }

    for (let v: i32 = 0; v < maxVars; v++) {
      let tier: i32 = memGetVarTier(p.memCtx, v);
      recordLocalTier(fnNode.resolvedIdx, v, tier);
      if (tier == MEM_TIER_UNIQUE) gUniqueCount += 1;
      let reuseSrc: i32 = memGetReuseSource(p.memCtx, v);
      if (reuseSrc >= 0) recordReuseSource(fnNode.resolvedIdx, v, reuseSrc);
      let luStmt: usize = load<i64>(p.lastUseStmtsPtr + ((v * 8) as usize)) as usize;
      if (luStmt != 0) recordLastUseStmt(fnNode.resolvedIdx, v, luStmt);
    }

    if (activeViols > 0 && p.isUnsafeFn == 0) {
      let totalV: i32 = memTotalViolationCount(p.memCtx);
      for (let vi: i32 = 0; vi < totalV; vi++) {
        if (memViolationDischarged(p.memCtx, vi) == 0) {
          let vc: i32 = memViolationCode(p.memCtx, vi);
          let vl: i32 = memViolationLine(p.memCtx, vi);
          let vkl: i32 = memViolationKillLine(p.memCtx, vi);
          let vp: i32 = memViolationProv(p.memCtx, vi);
          recordDiag(vc, vl, vkl, vp);
          if (strictMode) {
            eprintViolation(fnNode, vc, vl, vkl, vp);
          }
        }
      }
    }
  }

  return p.isUnsafeFn != 0 ? 0 : activeViols;
}

@unsafe
function fnAstDigest(nodePtr: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 48) return 0;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let h: i32 = (n.kind * 16777619) ^ (n.op * 131) ^ (n.intVal * 31) ^ n.resolvedIdx ^ n.resolvedType;
  if (n.namePtr != 0 && n.nameLen > 0) {
    for (let i: i32 = 0; i < n.nameLen; i++) {
      h = (h * 33) ^ (load<u8>(n.namePtr + (i as usize)) as i32);
    }
  }
  h = (h * 31) ^ fnAstDigest(n.left, depth + 1);
  h = (h * 31) ^ fnAstDigest(n.right, depth + 1);
  h = (h * 31) ^ fnAstDigest(n.extra, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    h = (h * 31) ^ fnAstDigest(ch, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
  return h & 0x7fffffff;
}

function cloneSimpleIndexExpr(srcPtr: usize): usize {
  if (srcPtr == 0) return 0;
  let src: AstNode = changetype<AstNode>(srcPtr);
  if (src.kind != NK_IDENT && src.kind != NK_INT) return 0;
  let dstPtr: usize = newNode(src.kind, src.line, src.col);
  let dst: AstNode = changetype<AstNode>(dstPtr);
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.resolvedType = src.resolvedType;
  dst.resolvedIdx = src.resolvedIdx;
  return dstPtr;
}

@unsafe
export function insertSafeBoundsChecksProgram(progPtr: usize): i32 {
  gBoundsChecksInserted = 0;
  gBoundsChecksElided = 0;
  if (progPtr == 0) return 0;

  let hostExitFn: usize = findProgramFnByNamePtr(progPtr, "host_exit" as usize, 9);
  let sitePtr: usize = gFirstIndexSite;
  while (sitePtr != 0) {
    let site: IndexSite = changetype<IndexSite>(sitePtr);
    if (site.proved != 0) {
      gBoundsChecksElided += 1;
      sitePtr = site.next;
      continue;
    }
    if (
      site.idxNodePtr != 0 &&
      site.blockPtr != 0 &&
      site.stmtPtr != 0 &&
      (site.capConst >= 0 || site.capLocalIdx >= 0 || (site.capBaseLocalIdx >= 0 && site.capFieldOffset >= 0))
    ) {
      let idxNode: AstNode = changetype<AstNode>(site.idxNodePtr);
      let ln: i32 = idxNode.line;
      let tmpLetPtr: usize = 0;
      let lhsIdx1: usize = 0;
      let lhsIdx2: usize = 0;
      if (idxNode.kind == NK_IDENT || idxNode.kind == NK_INT) {
        lhsIdx1 = cloneSimpleIndexExpr(site.idxNodePtr);
        lhsIdx2 = cloneSimpleIndexExpr(site.idxNodePtr);
      } else if (site.fnNodePtr != 0 && site.nodePtr != 0) {
        let fnN: AstNode = changetype<AstNode>(site.fnNodePtr);
        if (fnN.extPtr != 0 && fnN.intVal < 250) {
          let tmpIdx: i32 = fnN.intVal;
          fnN.intVal += 1;
          store<i32>(fnN.extPtr + ((tmpIdx * 4) as usize), TY_I32);

          tmpLetPtr = newNode(NK_LET, ln, 0);
          let tmpLet: AstNode = changetype<AstNode>(tmpLetPtr);
          tmpLet.namePtr = "__ms_idx" as usize;
          tmpLet.nameLen = 8;
          tmpLet.right = site.idxNodePtr;
          tmpLet.resolvedIdx = tmpIdx;
          tmpLet.resolvedType = TY_I32;

          let replPtr: usize = newNode(NK_IDENT, ln, 0);
          let repl: AstNode = changetype<AstNode>(replPtr);
          repl.namePtr = "__ms_idx" as usize;
          repl.nameLen = 8;
          repl.resolvedIdx = tmpIdx;
          repl.resolvedType = TY_I32;
          changetype<AstNode>(site.nodePtr).right = replPtr;

          lhsIdx1 = newNode(NK_IDENT, ln, 0);
          let i1: AstNode = changetype<AstNode>(lhsIdx1);
          i1.namePtr = "__ms_idx" as usize;
          i1.nameLen = 8;
          i1.resolvedIdx = tmpIdx;
          i1.resolvedType = TY_I32;

          lhsIdx2 = newNode(NK_IDENT, ln, 0);
          let i2: AstNode = changetype<AstNode>(lhsIdx2);
          i2.namePtr = "__ms_idx" as usize;
          i2.nameLen = 8;
          i2.resolvedIdx = tmpIdx;
          i2.resolvedType = TY_I32;
        }
      }
      if (lhsIdx1 != 0 && lhsIdx2 != 0) {
        let zeroPtr: usize = newNode(NK_INT, ln, 0);
        let zeroNode: AstNode = changetype<AstNode>(zeroPtr);
        zeroNode.intVal = 0;
        zeroNode.resolvedType = TY_I32;

        let ltPtr: usize = newNode(NK_BINARY, ln, 0);
        let ltNode: AstNode = changetype<AstNode>(ltPtr);
        ltNode.op = TK_LT;
        ltNode.left = lhsIdx1;
        ltNode.right = zeroPtr;
        ltNode.resolvedType = TY_BOOL;

        let capExprPtr: usize = 0;
        if (site.capLocalIdx >= 0) {
          capExprPtr = newNode(NK_IDENT, ln, 0);
          let capIdent: AstNode = changetype<AstNode>(capExprPtr);
          capIdent.resolvedIdx = site.capLocalIdx;
          capIdent.resolvedType = TY_I32;
        } else if (site.capBaseLocalIdx >= 0 && site.capFieldOffset >= 0) {
          let capObjPtr: usize = newNode(NK_IDENT, ln, 0);
          let capObj: AstNode = changetype<AstNode>(capObjPtr);
          capObj.resolvedIdx = site.capBaseLocalIdx;
          capObj.resolvedType = site.capBaseType;

          capExprPtr = newNode(NK_MEMBER, ln, 0);
          let capMem: AstNode = changetype<AstNode>(capExprPtr);
          capMem.left = capObjPtr;
          capMem.resolvedIdx = site.capFieldOffset;
          capMem.resolvedType = TY_I32;
          capMem.namePtr = site.capFieldNamePtr;
          capMem.nameLen = site.capFieldNameLen;
        } else {
          capExprPtr = newNode(NK_INT, ln, 0);
          let capInt: AstNode = changetype<AstNode>(capExprPtr);
          capInt.intVal = site.capConst;
          capInt.resolvedType = TY_I32;
        }

        let gtePtr: usize = newNode(NK_BINARY, ln, 0);
        let gteNode: AstNode = changetype<AstNode>(gtePtr);
        gteNode.op = TK_GTE;
        gteNode.left = lhsIdx2;
        gteNode.right = capExprPtr;
        gteNode.resolvedType = TY_BOOL;

        let condPtr: usize = newNode(NK_BINARY, ln, 0);
        let condNode: AstNode = changetype<AstNode>(condPtr);
        condNode.op = TK_OROR;
        condNode.left = ltPtr;
        condNode.right = gtePtr;
        condNode.resolvedType = TY_BOOL;

        let trapStmtPtr: usize = 0;
        if (hostExitFn != 0) {
          let hfn: AstNode = changetype<AstNode>(hostExitFn);
          let argPtr: usize = newNode(NK_INT, ln, 0);
          let argN: AstNode = changetype<AstNode>(argPtr);
          argN.intVal = 134;
          argN.resolvedType = TY_I32;

          let calleePtr: usize = newNode(NK_IDENT, ln, 0);
          let calleeN: AstNode = changetype<AstNode>(calleePtr);
          calleeN.namePtr = hfn.namePtr;
          calleeN.nameLen = hfn.nameLen;
          calleeN.resolvedIdx = hfn.resolvedIdx;
          calleeN.resolvedType = TY_VOID;

          let callPtr: usize = newNode(NK_CALL, ln, 0);
          let callN: AstNode = changetype<AstNode>(callPtr);
          callN.left = calleePtr;
          callN.firstChild = argPtr;
          callN.resolvedIdx = hfn.resolvedIdx;
          callN.resolvedType = TY_VOID;

          trapStmtPtr = newNode(NK_EXPR_STMT, ln, 0);
          let esN: AstNode = changetype<AstNode>(trapStmtPtr);
          esN.left = callPtr;
          esN.resolvedType = TY_VOID;
        } else {
          trapStmtPtr = newNode(NK_RETURN, ln, 0);
          let retN: AstNode = changetype<AstNode>(trapStmtPtr);
          if (site.fnNodePtr != 0 && changetype<AstNode>(site.fnNodePtr).resolvedType == TY_I32) {
            let rvPtr: usize = newNode(NK_INT, ln, 0);
            let rvN: AstNode = changetype<AstNode>(rvPtr);
            rvN.intVal = -134;
            rvN.resolvedType = TY_I32;
            retN.left = rvPtr;
            retN.resolvedType = TY_I32;
          } else {
            retN.resolvedType = TY_VOID;
          }
        }

        let thenBlkPtr: usize = newNode(NK_BLOCK, ln, 0);
        let thenBlk: AstNode = changetype<AstNode>(thenBlkPtr);
        thenBlk.firstChild = trapStmtPtr;
        thenBlk.resolvedType = TY_VOID;

        let ifPtr: usize = newNode(NK_IF, ln, 0);
        let ifN: AstNode = changetype<AstNode>(ifPtr);
        ifN.left = condPtr;
        ifN.right = thenBlkPtr;
        ifN.resolvedType = TY_VOID;

        let blk: AstNode = changetype<AstNode>(site.blockPtr);
        let prev: usize = 0;
        let cur: usize = blk.firstChild;
        while (cur != 0) {
          if (cur == site.stmtPtr) {
            let headSplice: usize = ifPtr;
            if (tmpLetPtr != 0) {
              changetype<AstNode>(tmpLetPtr).next = ifPtr;
              headSplice = tmpLetPtr;
            }
            ifN.next = cur;
            if (prev == 0) blk.firstChild = headSplice;
            else changetype<AstNode>(prev).next = headSplice;
            gBoundsChecksInserted += 1;
            break;
          }
          prev = cur;
          cur = changetype<AstNode>(cur).next;
        }
      }
    }
    sitePtr = site.next;
  }

  return gBoundsChecksInserted;
}

@unsafe
export function verifyOwnershipProgramMode(
  progPtr: usize,
  strictMode: bool,
  soundMode: bool,
  db: usize
): i32 {
  resetOwnershipTables();
  gFirstDiag = 0;
  gLastDiag = 0;
  gDiagCount = 0;
  gFirstIndexSite = 0;
  gViolations = 0;
  gDischarged = 0;
  gUniqueCount = 0;
  gReuseCount = 0;
  gShapeVerified = 0;
  gShapeBiAbduced = 0;
  gBoundsProved = 0;
  gLoopsFolded = 0;
  gBoundsChecksInserted = 0;
  gBoundsChecksElided = 0;
  gCacheHits = 0;
  if (progPtr == 0) return 0;

  if (soundMode) {
    let curNorm: usize = changetype<AstNode>(progPtr).firstChild;
    while (curNorm != 0) {
      let dn: AstNode = changetype<AstNode>(curNorm);
      if (dn.kind == NK_FN && (dn.op & 2) == 0 && dn.right != 0) {
        normalizeSoundBlocksStmt(dn.right);
      }
      curNorm = dn.next;
    }
  }

  // Iterative worklist/fixpoint over the call graph until all summaries stabilize
  let iter: i32 = 0;
  let maxIters: i32 = (strictMode || soundMode) ? MAX_CG_ITERS : 3;
  while (iter < maxIters) {
    let changed: bool = false;
    let cur: usize = changetype<AstNode>(progPtr).firstChild;
    while (cur != 0) {
      let d: AstNode = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) == 0) {
        let prevEntry: usize = ownershipFnSummaryEntry(d.resolvedIdx);
        let prevSum: usize = prevEntry != 0 ? changetype<SummaryEntry>(prevEntry).sumPtr : 0;
        let prevHash: i32 = prevSum != 0 ? changetype<FnOwnershipSummary>(prevSum).summaryHash : 0;
        if (iter > 0 && prevEntry != 0 && changetype<SummaryEntry>(prevEntry).hasCalls == 0) {
          cur = d.next;
          continue;
        }
        let usedCache: bool = false;
        let fnKey: i32 = 0;
        if (db != 0 && iter == 0 && !soundMode) {
          fnKey = (d.resolvedIdx * 1000003) ^ fnAstDigest(cur, 0);
          let hitIdx: i32 = queryCheckMemo(db, Q_FN_OWNERSHIP, fnKey);
          if (hitIdx >= 0 && queryMemoValLen(db, hitIdx) == sizeof(FnOwnershipSummary)) {
            let cpSum: usize = alloc(sizeof(FnOwnershipSummary));
            let srcSum: usize = queryMemoValPtr(db, hitIdx);
            for (let bi: i32 = 0; bi < sizeof(FnOwnershipSummary); bi += 4) {
              store<i32>(cpSum + (bi as usize), load<i32>(srcSum + (bi as usize)));
            }
            recordFnSummary(d.resolvedIdx, cpSum);
            gCacheHits += 1;
            usedCache = true;
          }
        }
        if (!usedCache) {
          analyzeFn(progPtr, cur, false, soundMode, false);
          if (db != 0 && iter == 0 && !soundMode) {
            let freshSum: usize = ownershipFnSummary(d.resolvedIdx);
            if (freshSum != 0) {
              let m: i32 = queryBeginCompute(db, Q_FN_OWNERSHIP, fnKey);
              queryEndCompute(db, m, freshSum, sizeof(FnOwnershipSummary));
            }
          }
        }
        let nextSum: usize = ownershipFnSummary(d.resolvedIdx);
        let nextHash: i32 = nextSum != 0 ? changetype<FnOwnershipSummary>(nextSum).summaryHash : 0;
        if (prevSum == 0 || prevHash != nextHash) changed = true;
      }
      cur = d.next;
    }
    iter += 1;
    if (!changed) break;
  }

  // Reset loop-fold counter so only the final pass contributes
  gLoopsFolded = 0;

  // Final verification pass: record tiers, Perceus reuse pairs, shape counts, & diagnostics
  let cur2: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur2 != 0) {
    let d2: AstNode = changetype<AstNode>(cur2);
    if (d2.kind == NK_FN && (d2.op & 2) == 0) {
      gViolations += analyzeFn(progPtr, cur2, strictMode, soundMode, true);
    }
    cur2 = d2.next;
  }

  gViolations += verifyConcurrencySendSyncImpl(progPtr, strictMode);

  return gViolations;
}

export function verifyOwnershipProgramCached(progPtr: usize, strictMode: bool, db: usize): i32 {
  return verifyOwnershipProgramMode(progPtr, strictMode, false, db);
}

export function verifyOwnershipProgram(progPtr: usize, strictMode: bool): i32 {
  return verifyOwnershipProgramMode(progPtr, strictMode, false, 0);
}

// --- Send/Sync Concurrency Verification ---

struct SsDeclEntry {
  id: i32;
  namePtr: usize;
  nameLen: i32;
  isNotSend: i32;
  isShared: i32;
  isLocal: i32;
  next: usize;
}

struct SsCtx {
  progPtr: usize;
  firstNotSendStruct: usize;
  firstNotSendFn: usize;
  firstGlobal: usize;
  firstLocal: usize;
  curFnNodePtr: usize;
  strictMode: i32;
}

@unsafe
function ssMatchesMangledOrExact(namePtr: usize, nameLen: i32, targetPtr: usize, targetLen: i32): bool {
  if (namePtr == 0 || nameLen <= 0) return false;
  if (sliceEq(namePtr, nameLen, targetPtr, targetLen)) return true;
  if (nameLen > targetLen + 3 && load<u8>(namePtr) == 95 && load<u8>(namePtr + 1) == 109) {
    let k: i32 = 2;
    while (k < nameLen) {
      let ch: u8 = load<u8>(namePtr + (k as usize));
      if (ch >= 48 && ch <= 57) k += 1;
      else break;
    }
    if (k > 2 && k + 1 + targetLen == nameLen && load<u8>(namePtr + (k as usize)) == 95) {
      return sliceEq(namePtr + ((k + 1) as usize), targetLen, targetPtr, targetLen);
    }
  }
  return false;
}

function ssAnnListHasName(annHead: usize, targetPtr: usize, targetLen: i32): bool {
  let cur: usize = annHead;
  while (cur != 0) {
    let an: AstNode = changetype<AstNode>(cur);
    if (an.kind != NK_ANNOTATION) break;
    if (an.namePtr != 0 && sliceEq(an.namePtr, an.nameLen, targetPtr, targetLen)) {
      return true;
    }
    cur = an.next;
  }
  return false;
}

function ssNodeHasAnnotation(nodePtr: usize, targetPtr: usize, targetLen: i32): bool {
  if (nodePtr == 0) return false;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.typeNode != 0 && ssAnnListHasName(n.typeNode, targetPtr, targetLen)) return true;
  if (n.extra != 0 && ssAnnListHasName(n.extra, targetPtr, targetLen)) return true;
  if (n.left != 0 && ssAnnListHasName(n.left, targetPtr, targetLen)) return true;
  let ch: usize = n.firstChild;
  while (ch != 0) {
    let cn: AstNode = changetype<AstNode>(ch);
    if (cn.kind == NK_ANNOTATION && cn.namePtr != 0 && sliceEq(cn.namePtr, cn.nameLen, targetPtr, targetLen)) {
      return true;
    }
    ch = cn.next;
  }
  return false;
}

function ssHasNotSendAnn(nodePtr: usize): bool {
  return (
    ssNodeHasAnnotation(nodePtr, "not_send" as usize, 8) ||
    ssNodeHasAnnotation(nodePtr, "no_send" as usize, 7) ||
    ssNodeHasAnnotation(nodePtr, "local_only" as usize, 10)
  );
}

function ssHasSharedAnn(nodePtr: usize): bool {
  return ssNodeHasAnnotation(nodePtr, "shared" as usize, 6);
}

function ssPushEntry(head: usize, id: i32, namePtr: usize, nameLen: i32, isNotSend: i32, isShared: i32, isLocal: i32): usize {
  let ep: usize = alloc(sizeof(SsDeclEntry));
  let e: SsDeclEntry = changetype<SsDeclEntry>(ep);
  e.id = id;
  e.namePtr = namePtr;
  e.nameLen = nameLen;
  e.isNotSend = isNotSend;
  e.isShared = isShared;
  e.isLocal = isLocal;
  e.next = head;
  return ep;
}

function ssIsNotSendType(ctx: SsCtx, typeId: i32, typeNodePtr: usize): bool {
  if (typeId >= TY_STRUCT_BASE && typeId < TY_PTR_TAG) {
    let sid: i32 = typeId - TY_STRUCT_BASE;
    let cur: usize = ctx.firstNotSendStruct;
    while (cur != 0) {
      let e: SsDeclEntry = changetype<SsDeclEntry>(cur);
      if (e.id == sid) return true;
      cur = e.next;
    }
  }
  if (typeNodePtr != 0) {
    let tn: AstNode = changetype<AstNode>(typeNodePtr);
    if ((tn.kind == NK_TYPE_NAMED || tn.kind == NK_IDENT) && tn.namePtr != 0 && tn.nameLen > 0) {
      let cur: usize = ctx.firstNotSendStruct;
      while (cur != 0) {
        let e: SsDeclEntry = changetype<SsDeclEntry>(cur);
        if (e.namePtr != 0 && sliceEq(e.namePtr, e.nameLen, tn.namePtr, tn.nameLen)) return true;
        cur = e.next;
      }
    }
  }
  return false;
}

function ssFindEntryInList(head: usize, targetId: i32, namePtr: usize, nameLen: i32): usize {
  // Prefer exact ID match when name also matches (or name is absent)
  if (targetId >= 0) {
    let cur: usize = head;
    while (cur != 0) {
      let e: SsDeclEntry = changetype<SsDeclEntry>(cur);
      if (e.id == targetId) {
        if (namePtr == 0 || nameLen <= 0 || e.namePtr == 0 || e.nameLen <= 0 || sliceEq(e.namePtr, e.nameLen, namePtr, nameLen)) {
          return cur;
        }
      }
      cur = e.next;
    }
  }
  // Fallback to name-only match (handles unchecked/manual ASTs where resolvedIdx is 0)
  if (namePtr != 0 && nameLen > 0) {
    let cur: usize = head;
    while (cur != 0) {
      let e: SsDeclEntry = changetype<SsDeclEntry>(cur);
      if (e.namePtr != 0 && sliceEq(e.namePtr, e.nameLen, namePtr, nameLen)) {
        return cur;
      }
      cur = e.next;
    }
  }
  return 0;
}

function ssLookupVar(ctx: SsCtx, ident: AstNode): usize {
  if (ident.resolvedIdx < 0) {
    let gId: i32 = -(ident.resolvedIdx + 1);
    return ssFindEntryInList(ctx.firstGlobal, gId, ident.namePtr, ident.nameLen);
  }
  let loc: usize = ssFindEntryInList(ctx.firstLocal, ident.resolvedIdx, ident.namePtr, ident.nameLen);
  if (loc != 0) return loc;
  return ssFindEntryInList(ctx.firstGlobal, -1, ident.namePtr, ident.nameLen);
}

function ssIsNotSendFn(ctx: SsCtx, callee: AstNode): bool {
  if (callee.kind != NK_IDENT) return false;
  let cur: usize = ctx.firstNotSendFn;
  while (cur != 0) {
    let e: SsDeclEntry = changetype<SsDeclEntry>(cur);
    if (callee.resolvedIdx > 0 && e.id == callee.resolvedIdx) return true;
    if (e.namePtr != 0 && ssMatchesMangledOrExact(callee.namePtr, callee.nameLen, e.namePtr, e.nameLen)) {
      return true;
    }
    cur = e.next;
  }
  return false;
}

function ssExtractAddrBaseIdent(exprPtr: usize): usize {
  if (exprPtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_IDENT) return exprPtr;
  if (n.kind == NK_MEMBER || n.kind == NK_INDEX || n.kind == NK_CAST) {
    return ssExtractAddrBaseIdent(n.left);
  }
  return 0;
}

@unsafe
function ssIsExprNotSendOrLocalBorrow(ctx: SsCtx, exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;

  if (k == NK_UNARY && n.op == TK_AMP) {
    let basePtr: usize = ssExtractAddrBaseIdent(n.left);
    if (basePtr != 0) {
      let baseIdent: AstNode = changetype<AstNode>(basePtr);
      let entryPtr: usize = ssLookupVar(ctx, baseIdent);
      if (entryPtr != 0) {
        let e: SsDeclEntry = changetype<SsDeclEntry>(entryPtr);
        if (e.isNotSend != 0) return true;
        if (e.isLocal != 0 && e.isShared == 0) return true;
        return false;
      }
      // If not found in globals and resolvedIdx >= 0, treat as unshared local borrow
      if (baseIdent.resolvedIdx >= 0) return true;
      return false;
    }
    return ssIsExprNotSendOrLocalBorrow(ctx, n.left);
  }

  if (k == NK_IDENT) {
    let entryPtr: usize = ssLookupVar(ctx, n);
    if (entryPtr != 0 && changetype<SsDeclEntry>(entryPtr).isNotSend != 0) return true;
    if (ssIsNotSendType(ctx, n.resolvedType, 0)) return true;
    return false;
  }

  if (k == NK_CAST || k == NK_UNARY) {
    return ssIsExprNotSendOrLocalBorrow(ctx, n.left);
  }

  if (k == NK_CALL) {
    if (n.resolvedIdx == -4 && n.firstChild != 0) {
      return ssIsExprNotSendOrLocalBorrow(ctx, n.firstChild);
    }
    if (n.left != 0 && ssIsNotSendFn(ctx, changetype<AstNode>(n.left))) {
      return true;
    }
    return false;
  }

  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    if (ssIsNotSendType(ctx, n.resolvedType, n.left)) return true;
    let ch: usize = n.firstChild;
    while (ch != 0) {
      let cn: AstNode = changetype<AstNode>(ch);
      let valPtr: usize = cn.kind == NK_PROP ? cn.right : ch;
      if (ssIsExprNotSendOrLocalBorrow(ctx, valPtr)) return true;
      ch = cn.next;
    }
    return false;
  }

  if (k == NK_BINARY) {
    return ssIsExprNotSendOrLocalBorrow(ctx, n.left) || ssIsExprNotSendOrLocalBorrow(ctx, n.right);
  }

  if (k == NK_TERNARY) {
    return ssIsExprNotSendOrLocalBorrow(ctx, n.right) || ssIsExprNotSendOrLocalBorrow(ctx, n.extra);
  }

  if (k == NK_MEMBER || k == NK_INDEX) {
    return ssIsExprNotSendOrLocalBorrow(ctx, n.left);
  }

  return false;
}

@unsafe
function eprintSendSyncViolation(fnNode: AstNode, line: i32): void {
  let sb: usize = bufNew(160);
  bufStr(sb, "[memory-safety] send-sync-violation in ");
  if (fnNode.namePtr != 0 && fnNode.nameLen > 0) {
    for (let i: i32 = 0; i < fnNode.nameLen; i++) {
      bufByte(sb, load<u8>(fnNode.namePtr + (i as usize)) as i32);
    }
  } else {
    bufStr(sb, "<fn>");
  }
  bufStr(sb, " at line ");
  bufI32(sb, line);
  bufStr(sb, "\n");
  host_eprint(changetype<Buf>(sb).data as usize, bufLen(sb));
}

@unsafe
function ssRecordViolation(ctx: SsCtx, line: i32): void {
  gSendSyncViolations += 1;
  if (ctx.strictMode != 0 && ctx.curFnNodePtr != 0) {
    eprintSendSyncViolation(changetype<AstNode>(ctx.curFnNodePtr), line);
  }
}

function isThreadSpawnCall(n: AstNode): bool {
  if (n.resolvedIdx == -28) return true;
  if (n.left != 0) {
    let cal: AstNode = changetype<AstNode>(n.left);
    if (cal.kind == NK_IDENT && ssMatchesMangledOrExact(cal.namePtr, cal.nameLen, "threadSpawn" as usize, 11)) {
      return true;
    }
  }
  return false;
}

function isChannelSendCall(n: AstNode): bool {
  if (n.left == 0) return false;
  let cal: AstNode = changetype<AstNode>(n.left);
  if (cal.kind != NK_IDENT) return false;
  return (
    ssMatchesMangledOrExact(cal.namePtr, cal.nameLen, "mpmcSend" as usize, 8) ||
    ssMatchesMangledOrExact(cal.namePtr, cal.nameLen, "mpmcTrySend" as usize, 11) ||
    ssMatchesMangledOrExact(cal.namePtr, cal.nameLen, "oneshotSend" as usize, 11) ||
    ssMatchesMangledOrExact(cal.namePtr, cal.nameLen, "watchSend" as usize, 9) ||
    ssMatchesMangledOrExact(cal.namePtr, cal.nameLen, "watchPublish" as usize, 12)
  );
}

@unsafe
function ssWalkExpr(ctx: SsCtx, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let n: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;

  if (k == NK_CALL) {
    if (isThreadSpawnCall(n)) {
      let arg0: usize = n.firstChild;
      if (arg0 != 0) {
        let a0: AstNode = changetype<AstNode>(arg0);
        if (a0.kind == NK_IDENT && ssIsNotSendFn(ctx, a0)) {
          ssRecordViolation(ctx, n.line);
        }
        let arg1: usize = a0.next;
        if (arg1 != 0) {
          let arg2: usize = changetype<AstNode>(arg1).next;
          if (arg2 != 0 && ssIsExprNotSendOrLocalBorrow(ctx, arg2)) {
            ssRecordViolation(ctx, n.line);
          }
        }
      }
    } else if (isChannelSendCall(n)) {
      let arg0: usize = n.firstChild;
      if (arg0 != 0) {
        let arg1: usize = changetype<AstNode>(arg0).next;
        if (arg1 != 0 && ssIsExprNotSendOrLocalBorrow(ctx, arg1)) {
          ssRecordViolation(ctx, n.line);
        }
      }
    }
    if (n.left != 0 && changetype<AstNode>(n.left).kind != NK_IDENT) {
      ssWalkExpr(ctx, n.left);
    }
    let ch: usize = n.firstChild;
    while (ch != 0) {
      ssWalkExpr(ctx, ch);
      ch = changetype<AstNode>(ch).next;
    }
    return;
  }

  if (k == NK_ASSIGN) {
    ssWalkExpr(ctx, n.left);
    ssWalkExpr(ctx, n.right);
    if (n.left != 0 && changetype<AstNode>(n.left).kind == NK_IDENT && ssIsExprNotSendOrLocalBorrow(ctx, n.right)) {
      let entryPtr: usize = ssLookupVar(ctx, changetype<AstNode>(n.left));
      if (entryPtr != 0) {
        changetype<SsDeclEntry>(entryPtr).isNotSend = 1;
      }
    }
    return;
  }

  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let ch: usize = n.firstChild;
    while (ch != 0) {
      let cn: AstNode = changetype<AstNode>(ch);
      if (cn.kind == NK_PROP) ssWalkExpr(ctx, cn.right);
      else ssWalkExpr(ctx, ch);
      ch = cn.next;
    }
    return;
  }

  if (n.left != 0) ssWalkExpr(ctx, n.left);
  if (n.right != 0) ssWalkExpr(ctx, n.right);
  if (n.extra != 0) ssWalkExpr(ctx, n.extra);
}

function ssWalkStmt(ctx: SsCtx, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let n: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = n.kind;

  if (k == NK_BLOCK) {
    let ch: usize = n.firstChild;
    while (ch != 0) {
      ssWalkStmt(ctx, ch);
      ch = changetype<AstNode>(ch).next;
    }
    return;
  }

  if (k == NK_LET) {
    ssWalkExpr(ctx, n.right);
    let isNs: i32 = (ssHasNotSendAnn(stmtPtr) || ssIsNotSendType(ctx, n.resolvedType, n.typeNode) || ssIsExprNotSendOrLocalBorrow(ctx, n.right)) ? 1 : 0;
    let isSh: i32 = ssHasSharedAnn(stmtPtr) ? 1 : 0;
    ctx.firstLocal = ssPushEntry(ctx.firstLocal, n.resolvedIdx, n.namePtr, n.nameLen, isNs, isSh, 1);
    return;
  }

  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    ssWalkExpr(ctx, n.left);
    return;
  }

  if (k == NK_IF) {
    ssWalkExpr(ctx, n.left);
    ssWalkStmt(ctx, n.right);
    ssWalkStmt(ctx, n.extra);
    return;
  }

  if (k == NK_WHILE) {
    ssWalkExpr(ctx, n.left);
    ssWalkStmt(ctx, n.right);
    return;
  }

  if (k == NK_FOR) {
    ssWalkStmt(ctx, n.extra);
    ssWalkExpr(ctx, n.left);
    ssWalkExpr(ctx, n.right);
    ssWalkStmt(ctx, n.firstChild);
    return;
  }

  if (k == NK_DEFER) {
    ssWalkStmt(ctx, n.left);
  }
}

@unsafe
function verifyConcurrencySendSyncImpl(progPtr: usize, strictMode: bool): i32 {
  gSendSyncViolations = 0;
  if (progPtr == 0) return 0;

  let ctxPtr: usize = alloc(sizeof(SsCtx));
  let ctx: SsCtx = changetype<SsCtx>(ctxPtr);
  ctx.progPtr = progPtr;
  ctx.firstNotSendStruct = 0;
  ctx.firstNotSendFn = 0;
  ctx.firstGlobal = 0;
  ctx.firstLocal = 0;
  ctx.curFnNodePtr = 0;
  ctx.strictMode = strictMode ? 1 : 0;

  // Pass 1: collect @not_send structs/classes/newtypes/entities and functions
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_STRUCT || d.kind == NK_CLASS || d.kind == NK_NEWTYPE || d.kind == NK_ENTITY) {
      if (ssHasNotSendAnn(cur)) {
        ctx.firstNotSendStruct = ssPushEntry(ctx.firstNotSendStruct, d.resolvedIdx, d.namePtr, d.nameLen, 1, 0, 0);
      }
    } else if (d.kind == NK_FN) {
      if (ssHasNotSendAnn(cur)) {
        ctx.firstNotSendFn = ssPushEntry(ctx.firstNotSendFn, d.resolvedIdx, d.namePtr, d.nameLen, 1, 0, 0);
      }
    }
    cur = d.next;
  }

  // Pass 2: collect structs/classes containing @not_send fields, and top-level @not_send globals
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if ((d.kind == NK_STRUCT || d.kind == NK_CLASS) && !ssHasNotSendAnn(cur)) {
      let f: usize = d.firstChild;
      while (f != 0) {
        let fnNode: AstNode = changetype<AstNode>(f);
        if (fnNode.kind == NK_FIELD && (ssHasNotSendAnn(f) || ssIsNotSendType(ctx, fnNode.resolvedType, fnNode.typeNode))) {
          ctx.firstNotSendStruct = ssPushEntry(ctx.firstNotSendStruct, d.resolvedIdx, d.namePtr, d.nameLen, 1, 0, 0);
          break;
        }
        f = fnNode.next;
      }
    } else if (d.kind == NK_GLOBAL_LET) {
      let isNs: i32 = (ssHasNotSendAnn(cur) || ssIsNotSendType(ctx, d.resolvedType, d.typeNode) || ssIsExprNotSendOrLocalBorrow(ctx, d.right)) ? 1 : 0;
      let isSh: i32 = ssHasSharedAnn(cur) ? 1 : 0;
      ctx.firstGlobal = ssPushEntry(ctx.firstGlobal, d.resolvedIdx, d.namePtr, d.nameLen, isNs, isSh, 0);
    }
    cur = d.next;
  }

  // Pass 3: walk all function definitions
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.right != 0) {
      ctx.firstLocal = 0;
      ctx.curFnNodePtr = cur;
      let pPtr: usize = d.firstChild;
      while (pPtr != 0) {
        let pn: AstNode = changetype<AstNode>(pPtr);
        if (pn.kind == NK_PARAM) {
          let isNs: i32 = (ssHasNotSendAnn(pPtr) || ssIsNotSendType(ctx, pn.resolvedType, pn.typeNode)) ? 1 : 0;
          let isSh: i32 = ssHasSharedAnn(pPtr) ? 1 : 0;
          ctx.firstLocal = ssPushEntry(ctx.firstLocal, pn.resolvedIdx, pn.namePtr, pn.nameLen, isNs, isSh, 1);
        }
        pPtr = pn.next;
      }
      ssWalkStmt(ctx, d.right);
    }
    cur = d.next;
  }

  return gSendSyncViolations;
}

export function verifyConcurrencySendSync(progPtr: usize): i32 {
  return verifyConcurrencySendSyncImpl(progPtr, false);
}

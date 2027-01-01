// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-syntax static thread-safety and data-race analysis (`passes/thread-safety.ms`).
//
// Always-on concurrency topology & safety analysis:
//   - `analyzeConcurrencyTopology(prog)` runs immediately after `checkEffects` and before
//     `analyzeAndLowerAllocations` to discover `@interrupt` ISR roots and worker roots
//     (`threadSpawn`, `Pool`/`TaskPool`/`WorkStealingPool`/`WorkerPool`/`Executor`/`SyncScope`
//     `.submit`/`.spawn`/`.spawnValue`, `parFor`/`parMap`, `HttpServer.servePool`, lifted closures,
//     and closed-world virtual dispatch) and expose reachability queries for downstream passes.
//   - `checkParForBeforeLowering(prog)` runs unconditionally (fast no-op when no `parFor`/`parMap`).
//   - `checkThreadSafety(prog)` runs unconditionally after `verifyAllocPlacement` and before
//     `lowerNewExprs`:
//       A. Automatic whole-program thread-safety lattice over `Struct` / `Class` / `Enum`.
//       B. Thread-boundary checks at `threadSpawn`, `Channel.send`, and `SpscRing.tryPush`.
//       C. Unsynchronized global write detection in functions reachable from worker roots.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, DECL_FLAG_DECLARE, NodeKind } from "../ir/ast";
import { diagErrorAtFileId, diagFilePathForId } from "../diag";
import {
  TK_AMP,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_PLUS,
  TK_SHL,
  TK_STAR,
} from "../parse/tokens";
import { ALLOC_GLOBAL, ALLOC_HEAP, ALLOC_PARAM } from "../verify/alias-domain";
import { AbstractHeap, computeAliasIslands } from "../verify/ai-heap-interproc";
import { AffineIndex, proveSlicedIndicesDisjoint } from "../verify/octagon";
import { inferExprTypeNodeRef, monoIdxBuild, monoIdxClear } from "./monomorph";

// Allocation tier constants matching `passes/alloc-analysis.ms` (kept local to avoid cycles).
const TS_TIER_STACK: i32 = 1;
const TS_TIER_SCRATCH: i32 = 2;
const TS_TIER_SCRATCH_B: i32 = 6;
const TS_TIER_STACK_BUF_A: i32 = 7;
const TS_TIER_STACK_BUF_B: i32 = 8;
const TS_TIER_REGION: i32 = 11;

const TS_UNKNOWN: i32 = 0;
const TS_SAFE: i32 = 1;
const TS_UNSAFE_MUT: i32 = 2;
export const TS_FROZEN: i32 = 3;

const REASON_NONE: i32 = 0;
const REASON_MUTATED_FIELD: i32 = 1;
const REASON_RAW_PTR: i32 = 2;
const REASON_NON_SAFE_FIELD: i32 = 3;

const BOUNDARY_SPAWN: i32 = 1;
const BOUNDARY_CHANNEL: i32 = 2;
const BOUNDARY_SPSC: i32 = 3;

const MAX_SCAN_DEPTH: i32 = 128;

function isStackScratchRegionTier(tier: i32): bool {
  return (
    tier == TS_TIER_STACK ||
    tier == TS_TIER_SCRATCH ||
    tier == TS_TIER_SCRATCH_B ||
    tier == TS_TIER_STACK_BUF_A ||
    tier == TS_TIER_STACK_BUF_B ||
    tier == TS_TIER_REGION
  );
}

function sliceEqLit(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  return len == litLen && bytesSliceEqual(ptr, len, lit as usize, litLen);
}

function nodeEqLit(node: AstNode?, lit: u8*, litLen: i32): bool {
  if (node == null) return false;
  return sliceEqLit(node.namePtr, node.nameLen, lit, litLen);
}

function bytesEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  return aLen == bLen && bytesSliceEqual(aPtr, aLen, bPtr, bLen);
}

function sliceContains(hayPtr: usize, hayLen: i32, needle: u8*, needleLen: i32): bool {
  if (needleLen <= 0 || hayLen < needleLen) return false;
  let limit = hayLen - needleLen;
  let i = 0;
  while (i <= limit) {
    if (bytesSliceEqual(hayPtr + (i as usize), needleLen, needle as usize, needleLen)) {
      return true;
    }
    i += 1;
  }
  return false;
}

class StrippedName {
  ptr: usize;
  len: i32;

  constructor(ptr: usize, len: i32) {
    this.ptr = ptr;
    this.len = len;
  }
}

function stripModuleMangle(namePtr: usize, nameLen: i32): StrippedName {
  let p = namePtr;
  let l = nameLen;
  unsafe { if (l > 3 && (p as u8*)[0] == ('_' as u8) && (p as u8*)[1] == ('m' as u8)) {
    let k = 2;
    while (k < l && (p as u8*)[k] >= ('0' as u8) && (p as u8*)[k] <= ('9' as u8)) {
      k += 1;
    }
    if (k < l && k > 2 && (p as u8*)[k] == ('_' as u8)) {
      p = p + ((k + 1) as usize);
      l = l - (k + 1);
    }
  } }
  return new StrippedName(p, l);
}

function isSyncPrimitiveNameRaw(namePtr: usize, nameLen: i32): bool {
  let s = stripModuleMangle(namePtr, nameLen);
  let p = s.ptr;
  let l = s.len;
  if (l <= 0) return false;
  if (l == 5 && bytesSliceEqual(p, l, "Mutex" as usize, 5)) return true;
  if (l == 6 && bytesSliceEqual(p, l, "RwLock" as usize, 6)) return true;
  if (l == 4 && bytesSliceEqual(p, l, "Once" as usize, 4)) return true;
  if (l == 6 && bytesSliceEqual(p, l, "Parker" as usize, 6)) return true;
  if (l == 7 && bytesSliceEqual(p, l, "Barrier" as usize, 7)) return true;
  if (l == 7 && bytesSliceEqual(p, l, "Condvar" as usize, 7)) return true;
  if (l == 9 && bytesSliceEqual(p, l, "Semaphore" as usize, 9)) return true;
  if (l == 6 && bytesSliceEqual(p, l, "Atomic" as usize, 6)) return true;
  if (l > 8 && bytesSliceEqual(p, 8, "Atomic__" as usize, 8)) return true;
  if (l == 6 && bytesSliceEqual(p, l, "Locked" as usize, 6)) return true;
  if (l > 8 && bytesSliceEqual(p, 8, "Locked__" as usize, 8)) return true;
  if (l == 8 && bytesSliceEqual(p, l, "RwLocked" as usize, 8)) return true;
  if (l > 10 && bytesSliceEqual(p, 10, "RwLocked__" as usize, 10)) return true;
  if (l == 7 && bytesSliceEqual(p, l, "Channel" as usize, 7)) return true;
  if (l > 9 && bytesSliceEqual(p, 9, "Channel__" as usize, 9)) return true;
  if (l == 8 && bytesSliceEqual(p, l, "SpscRing" as usize, 8)) return true;
  if (l > 10 && bytesSliceEqual(p, 10, "SpscRing__" as usize, 10)) return true;
  if (l == 8 && bytesSliceEqual(p, l, "OnceLock" as usize, 8)) return true;
  if (l > 10 && bytesSliceEqual(p, 10, "OnceLock__" as usize, 10)) return true;
  if (l == 6 && bytesSliceEqual(p, l, "Future" as usize, 6)) return true;
  if (l > 8 && bytesSliceEqual(p, 8, "Future__" as usize, 8)) return true;
  if (l == 7 && bytesSliceEqual(p, l, "Promise" as usize, 7)) return true;
  if (l > 9 && bytesSliceEqual(p, 9, "Promise__" as usize, 9)) return true;
  if (l == 17 && bytesSliceEqual(p, l, "ConcurrentHashMap" as usize, 17)) return true;
  if (l > 19 && bytesSliceEqual(p, 19, "ConcurrentHashMap__" as usize, 19)) return true;
  return false;
}

function isChannelTypeName(namePtr: usize, nameLen: i32): bool {
  let s = stripModuleMangle(namePtr, nameLen);
  let p = s.ptr;
  let l = s.len;
  if (l == 7 && bytesSliceEqual(p, l, "Channel" as usize, 7)) return true;
  if (l > 9 && bytesSliceEqual(p, 9, "Channel__" as usize, 9)) return true;
  return false;
}

function isSpscRingTypeName(namePtr: usize, nameLen: i32): bool {
  let s = stripModuleMangle(namePtr, nameLen);
  let p = s.ptr;
  let l = s.len;
  if (l == 8 && bytesSliceEqual(p, l, "SpscRing" as usize, 8)) return true;
  if (l > 10 && bytesSliceEqual(p, 10, "SpscRing__" as usize, 10)) return true;
  return false;
}

function matchLoweredChannelSend(namePtr: usize, nameLen: i32): i32 {
  let s = stripModuleMangle(namePtr, nameLen);
  let p = s.ptr;
  let l = s.len;
  // `Channel__*__send` or `Channel__*_send`
  if (l > 14 && bytesSliceEqual(p, 9, "Channel__" as usize, 9)) {
    if (bytesSliceEqual(p + ((l - 6) as usize), 6, "__send" as usize, 6)) return BOUNDARY_CHANNEL;
    if (bytesSliceEqual(p + ((l - 5) as usize), 5, "_send" as usize, 5)) return BOUNDARY_CHANNEL;
  }
  // `SpscRing__*__tryPush` or `SpscRing__*_tryPush`
  if (l > 18 && bytesSliceEqual(p, 10, "SpscRing__" as usize, 10)) {
    if (bytesSliceEqual(p + ((l - 9) as usize), 9, "__tryPush" as usize, 9)) return BOUNDARY_SPSC;
    if (bytesSliceEqual(p + ((l - 8) as usize), 8, "_tryPush" as usize, 8)) return BOUNDARY_SPSC;
  }
  return 0;
}

function isPrimitiveTypeName(ptr: usize, len: i32): bool {
  if (sliceEqLit(ptr, len, "i8" as u8*, 2)) return true;
  if (sliceEqLit(ptr, len, "u8" as u8*, 2)) return true;
  if (sliceEqLit(ptr, len, "i16" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "u16" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "i32" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "u32" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "i64" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "u64" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "f32" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "f64" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "bool" as u8*, 4)) return true;
  if (sliceEqLit(ptr, len, "usize" as u8*, 5)) return true;
  if (sliceEqLit(ptr, len, "isize" as u8*, 5)) return true;
  if (sliceEqLit(ptr, len, "str" as u8*, 3)) return true;
  if (sliceEqLit(ptr, len, "v128" as u8*, 4)) return true;
  if (sliceEqLit(ptr, len, "f32x4" as u8*, 5)) return true;
  if (sliceEqLit(ptr, len, "f64x2" as u8*, 5)) return true;
  if (sliceEqLit(ptr, len, "i32x4" as u8*, 5)) return true;
  if (sliceEqLit(ptr, len, "void" as u8*, 4)) return true;
  if (sliceEqLit(ptr, len, "never" as u8*, 5)) return true;
  if (sliceEqLit(ptr, len, "null" as u8*, 4)) return true;
  return false;
}

function isRuntimeInternalGlobalName(namePtr: usize, nameLen: i32): bool {
  let s = stripModuleMangle(namePtr, nameLen);
  let p = s.ptr;
  let l = s.len;
  if (l <= 0) return true;
  unsafe { if (l >= 2 && (p as u8*)[0] == ('_' as u8) && (p as u8*)[1] == ('_' as u8)) return true; }
  if (sliceEqLit(p, l, "gArena" as u8*, 6)) return true;
  if (sliceEqLit(p, l, "gScratch" as u8*, 8)) return true;
  if (sliceEqLit(p, l, "gScratchB" as u8*, 9)) return true;
  if (sliceEqLit(p, l, "gDefaultHeap" as u8*, 12)) return true;
  if (sliceEqLit(p, l, "gHeap" as u8*, 5)) return true;
  if (sliceEqLit(p, l, "gAllocator" as u8*, 10)) return true;
  return false;
}

let gStdlibFileCache: u8* = 0 as u8*;
let gStdlibFileCacheCap: i32 = 0;

function resetStdlibFileCache(): void {
  if ((gStdlibFileCache as usize) != 0 && gStdlibFileCacheCap > 0) {
    unsafe {
      for (let i = 0; i < gStdlibFileCacheCap; i += 1) gStdlibFileCache[i] = 0u8;
    }
  }
}

function isStdlibFileId(fileId: i32): bool {
  if (fileId <= 0) return false;
  if (fileId < gStdlibFileCacheCap && (gStdlibFileCache as usize) != 0) {
    unsafe {
      let cached = gStdlibFileCache[fileId];
      if (cached != 0u8) return cached == 2u8;
    }
  }
  let fp = diagFilePathForId(fileId);
  let res = false;
  if (fp.isValid() && fp.len > 0) {
    let p = fp.data as usize;
    let l = fp.len as i32;
    if (sliceContains(p, l, "/std/" as u8*, 5) ||
        sliceContains(p, l, "\\std\\" as u8*, 5) ||
        sliceContains(p, l, "@modelscript/std" as u8*, 16)) {
      res = true;
    }
  }
  if (fileId < 16384) {
    if (fileId >= gStdlibFileCacheCap) {
      let newCap = gStdlibFileCacheCap if gStdlibFileCacheCap > 0 else 512;
      while (newCap <= fileId) newCap = newCap * 2;
      unsafe {
        let nb = alloc(newCap as usize) as u8*;
        for (let i = 0; i < gStdlibFileCacheCap; i += 1) nb[i] = gStdlibFileCache[i];
        for (let j = gStdlibFileCacheCap; j < newCap; j += 1) nb[j] = 0u8;
        gStdlibFileCache = nb;
      }
      gStdlibFileCacheCap = newCap;
    }
    unsafe { gStdlibFileCache[fileId] = 2u8 if res else 1u8; }
  }
  return res;
}

function isAllocCallName(namePtr: usize, nameLen: i32): bool {
  if (sliceEqLit(namePtr, nameLen, "__stackAlloc" as u8*, 12)) return true;
  if (sliceEqLit(namePtr, nameLen, "scratchAlloc" as u8*, 12)) return true;
  if (sliceEqLit(namePtr, nameLen, "scratchAllocUninit" as u8*, 18)) return true;
  if (sliceEqLit(namePtr, nameLen, "scratchAllocPool" as u8*, 16)) return true;
  if (sliceEqLit(namePtr, nameLen, "scratchAllocPoolUninit" as u8*, 22)) return true;
  return false;
}

function declHasMarker(prog: AstNode, decl: AstNode, marker: u8*, markerLen: i32): bool {
  let iface = decl.typeNode;
  while (iface != null) {
    if (iface.kind == NodeKind.TypeNamed && sliceEqLit(iface.namePtr, iface.nameLen, marker, markerLen)) {
      return true;
    }
    iface = iface.next;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (
      cur.kind == NodeKind.Impl &&
      sliceEqLit(cur.namePtr, cur.nameLen, marker, markerLen) &&
      cur.typeNode != null &&
      cur.typeNode.kind == NodeKind.TypeNamed &&
      bytesEq(cur.typeNode.namePtr, cur.typeNode.nameLen, decl.namePtr, decl.nameLen)
    ) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function isPoolOrExecutorTypeName(namePtr: usize, nameLen: i32): bool {
  let s = stripModuleMangle(namePtr, nameLen);
  let p = s.ptr;
  let l = s.len;
  if (l <= 0) return false;
  if (l == 4 && bytesSliceEqual(p, l, "Pool" as usize, 4)) return true;
  if (l > 6 && bytesSliceEqual(p, 6, "Pool__" as usize, 6)) return true;
  if (l == 8 && bytesSliceEqual(p, l, "TaskPool" as usize, 8)) return true;
  if (l > 10 && bytesSliceEqual(p, 10, "TaskPool__" as usize, 10)) return true;
  if (l == 16 && bytesSliceEqual(p, l, "WorkStealingPool" as usize, 16)) return true;
  if (l > 18 && bytesSliceEqual(p, 18, "WorkStealingPool__" as usize, 18)) return true;
  if (l == 10 && bytesSliceEqual(p, l, "WorkerPool" as usize, 10)) return true;
  if (l > 12 && bytesSliceEqual(p, 12, "WorkerPool__" as usize, 12)) return true;
  if (l == 8 && bytesSliceEqual(p, l, "Executor" as usize, 8)) return true;
  if (l > 10 && bytesSliceEqual(p, 10, "Executor__" as usize, 10)) return true;
  if (l == 9 && bytesSliceEqual(p, l, "SyncScope" as usize, 9)) return true;
  if (l > 11 && bytesSliceEqual(p, 11, "SyncScope__" as usize, 11)) return true;
  return false;
}

function isWorkerPoolTypeName(namePtr: usize, nameLen: i32): bool {
  let s = stripModuleMangle(namePtr, nameLen);
  let p = s.ptr;
  let l = s.len;
  if (l == 10 && bytesSliceEqual(p, l, "WorkerPool" as usize, 10)) return true;
  if (l > 12 && bytesSliceEqual(p, 12, "WorkerPool__" as usize, 12)) return true;
  return false;
}

function isHttpServerTypeName(namePtr: usize, nameLen: i32): bool {
  let s = stripModuleMangle(namePtr, nameLen);
  let p = s.ptr;
  let l = s.len;
  if (l == 10 && bytesSliceEqual(p, l, "HttpServer" as usize, 10)) return true;
  if (l > 12 && bytesSliceEqual(p, 12, "HttpServer__" as usize, 12)) return true;
  return false;
}

function fnHasInterruptAnnotation(fnDecl: AstNode): bool {
  let ann = fnDecl.typeNode;
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && sliceEqLit(ann.namePtr, ann.nameLen, "interrupt" as u8*, 9)) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

class TsTypeEntry {
  decl: AstNode;
  isClass: i32;
  isEnum: i32;
  isSyncPrim: i32;
  hasMarker: i32;
  hasFrozenMarker: i32;
  status: i32;
  concurrentMutated: i32;
  isFrozen: i32;
  needsFreeze: i32;
  baseNamePtr: usize;
  baseNameLen: i32;
  reachableFromWorker: i32;
  reachableFromIsr: i32;
  mutFieldPtr: usize;
  mutFieldLen: i32;
  badFieldPtr: usize;
  badFieldLen: i32;
  badReason: i32;
  next: TsTypeEntry?;
  hashNext: TsTypeEntry?;
  subNext: TsTypeEntry?;

  constructor(decl: AstNode, isClass: i32, isEnum: i32, isSyncPrim: i32, hasMarker: i32, hasFrozenMarker: i32) {
    this.decl = decl;
    this.isClass = isClass;
    this.isEnum = isEnum;
    this.isSyncPrim = isSyncPrim;
    this.hasMarker = hasMarker;
    this.hasFrozenMarker = hasFrozenMarker;
    this.status = TS_UNKNOWN;
    this.concurrentMutated = 0;
    this.isFrozen = 0;
    this.needsFreeze = 0;
    this.baseNamePtr = 0;
    this.baseNameLen = 0;
    this.reachableFromWorker = 0;
    this.reachableFromIsr = 0;
    this.mutFieldPtr = 0;
    this.mutFieldLen = 0;
    this.badFieldPtr = 0;
    this.badFieldLen = 0;
    this.badReason = REASON_NONE;
    this.next = null;
    this.hashNext = null;
    this.subNext = null;
  }
}

class TsImplNode {
  decl: AstNode;
  next: TsImplNode?;

  constructor(decl: AstNode, next: TsImplNode?) {
    this.decl = decl;
    this.next = next;
  }
}

class TsGlobalEntry {
  decl: AstNode;
  typeNamePtr: usize;
  typeNameLen: i32;
  skip: i32;
  sawSyncWrite: i32;
  concurrentMutated: i32;
  isFrozen: i32;
  guardLocks: LockHeldNode?;
  next: TsGlobalEntry?;
  hashNext: TsGlobalEntry?;

  constructor(decl: AstNode, typeNamePtr: usize, typeNameLen: i32, skip: i32) {
    this.decl = decl;
    this.typeNamePtr = typeNamePtr;
    this.typeNameLen = typeNameLen;
    this.skip = skip;
    this.sawSyncWrite = 0;
    this.concurrentMutated = 0;
    this.isFrozen = 0;
    this.guardLocks = null;
    this.next = null;
    this.hashNext = null;
  }
}

class TsTypeMutNode {
  ty: TsTypeEntry;
  next: TsTypeMutNode?;

  constructor(ty: TsTypeEntry, next: TsTypeMutNode?) {
    this.ty = ty;
    this.next = next;
  }
}

class TsGlobalMutNode {
  glob: TsGlobalEntry;
  next: TsGlobalMutNode?;

  constructor(glob: TsGlobalEntry, next: TsGlobalMutNode?) {
    this.glob = glob;
    this.next = next;
  }
}

class TsFnEdge {
  target: TsFnEntry;
  next: TsFnEdge?;

  constructor(target: TsFnEntry, next: TsFnEdge?) {
    this.target = target;
    this.next = next;
  }
}

class TsReportedGlobal {
  glob: TsGlobalEntry;
  next: TsReportedGlobal?;

  constructor(glob: TsGlobalEntry, next: TsReportedGlobal?) {
    this.glob = glob;
    this.next = next;
  }
}

class TsFnEntry {
  decl: AstNode;
  isWorkerRoot: i32;
  isIsrRoot: i32;
  reachableFromWorker: i32;
  reachableFromIsr: i32;
  edges: TsFnEdge?;
  mutatedTypes: TsTypeMutNode?;
  mutatedGlobals: TsGlobalMutNode?;
  reportedGlobals: TsReportedGlobal?;
  next: TsFnEntry?;
  hashNext: TsFnEntry?;

  constructor(decl: AstNode) {
    this.decl = decl;
    this.isWorkerRoot = 0;
    this.isIsrRoot = 0;
    this.reachableFromWorker = 0;
    this.reachableFromIsr = 0;
    this.edges = null;
    this.mutatedTypes = null;
    this.mutatedGlobals = null;
    this.reportedGlobals = null;
    this.next = null;
    this.hashNext = null;
  }
}

class TsLocalEntry {
  namePtr: usize;
  nameLen: i32;
  typeNamePtr: usize;
  typeNameLen: i32;
  isParam: i32;
  stackTier: i32;
  initFromFresh: i32;
  declLoopDepth: i32;
  next: TsLocalEntry?;

  constructor(
    namePtr: usize,
    nameLen: i32,
    typeNamePtr: usize,
    typeNameLen: i32,
    isParam: i32,
    stackTier: i32,
    initFromFresh: i32,
    declLoopDepth: i32,
    next: TsLocalEntry?
  ) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.typeNamePtr = typeNamePtr;
    this.typeNameLen = typeNameLen;
    this.isParam = isParam;
    this.stackTier = stackTier;
    this.initFromFresh = initFromFresh;
    this.declLoopDepth = declLoopDepth;
    this.next = next;
  }
}

class TsUseAfterState {
  targetCall: AstNode;
  namePtr: usize;
  nameLen: i32;
  seenCall: i32;
  usedAfter: i32;

  constructor(targetCall: AstNode, namePtr: usize, nameLen: i32) {
    this.targetCall = targetCall;
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.seenCall = 0;
    this.usedAfter = 0;
  }
}

class TsAliasState {
  namePtr: usize;
  nameLen: i32;
  transferCall: AstNode;
  aliased: i32;

  constructor(namePtr: usize, nameLen: i32, transferCall: AstNode) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.transferCall = transferCall;
    this.aliased = 0;
  }
}

class TsIslandVarMap {
  cap: i32;
  count: i32;
  ptrs: usize*;
  lens: i32*;

  constructor(maxVars: i32) {
    let c = maxVars if maxVars > 0 else 64;
    this.cap = c;
    this.count = 0;
    unsafe {
      this.ptrs = alloc((c as usize) * 8) as usize*;
      this.lens = alloc((c as usize) * 4) as i32*;
      for (let i = 0; i < c; i += 1) {
        this.ptrs[i] = 0 as usize;
        this.lens[i] = 0;
      }
    }
  }

  find(namePtr: usize, nameLen: i32): i32 {
    if (nameLen <= 0) return -1;
    unsafe {
      for (let i = 0; i < this.count; i += 1) {
        if (bytesEq(this.ptrs[i], this.lens[i], namePtr, nameLen)) return i;
      }
    }
    return -1;
  }

  intern(namePtr: usize, nameLen: i32): i32 {
    if (nameLen <= 0) return -1;
    let existing = this.find(namePtr, nameLen);
    if (existing >= 0) return existing;
    if (this.count >= this.cap) return -1;
    let id = this.count;
    unsafe {
      this.ptrs[id] = namePtr;
      this.lens[id] = nameLen;
    }
    this.count = id + 1;
    return id;
  }
}

class TsIslandUseState {
  targetCall: AstNode;
  vmap: TsIslandVarMap;
  inIsland: u8*;
  seenCall: i32;
  usedAfter: i32;

  constructor(targetCall: AstNode, vmap: TsIslandVarMap, inIsland: u8*) {
    this.targetCall = targetCall;
    this.vmap = vmap;
    this.inIsland = inIsland;
    this.seenCall = 0;
    this.usedAfter = 0;
  }
}

class TsParBinding {
  namePtr: usize;
  nameLen: i32;
  isConst: i32;
  constVal: i32;
  aff: AffineIndex?;
  next: TsParBinding?;

  constructor(
    namePtr: usize,
    nameLen: i32,
    isConst: i32,
    constVal: i32,
    aff: AffineIndex?,
    next: TsParBinding?
  ) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.isConst = isConst;
    this.constVal = constVal;
    this.aff = aff;
    this.next = next;
  }
}

class TsParLoopBound {
  namePtr: usize;
  nameLen: i32;
  lo: i32;
  hi: i32;
  next: TsParLoopBound?;

  constructor(namePtr: usize, nameLen: i32, lo: i32, hi: i32, next: TsParLoopBound?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.lo = lo;
    this.hi = hi;
    this.next = next;
  }
}

class TsParWriteEntry {
  lhs: AstNode;
  idxExpr: AstNode;
  baseKey: String;
  aff: AffineIndex?;
  next: TsParWriteEntry?;

  constructor(lhs: AstNode, idxExpr: AstNode, baseKey: String, aff: AffineIndex?, next: TsParWriteEntry?) {
    this.lhs = lhs;
    this.idxExpr = idxExpr;
    this.baseKey = baseKey;
    this.aff = aff;
    this.next = next;
  }
}

function hashFieldName(ptr: usize, len: i32): i32 {
  let h: u32 = 2166136261 as u32;
  unsafe {
    let p = ptr as u8*;
    for (let i = 0; i < len; i += 1) {
      h = (h ^ (p[i] as u32)) * (16777619 as u32);
    }
  }
  let res = (h as i32) & 0x7fffffff;
  return res if res > 0 else 1;
}

function astIntConst(expr: AstNode?): i64 {
  if (expr == null) return 0 as i64;
  if (expr.intVal64 != (0 as i64)) return expr.intVal64;
  return expr.intVal as i64;
}

function unwrapOptArrayTypeNode(ty: AstNode?): AstNode? {
  let cur = ty;
  let steps = 0;
  while (cur != null && steps < 8) {
    let c = cur;
    if (c.kind == NodeKind.TypeNamed && c.firstChild != null) {
      if (nodeEqLit(c, "opt" as u8*, 3) || nodeEqLit(c, "__array" as u8*, 7)) {
        cur = c.firstChild;
        steps += 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

function unwrapCastExpr(expr: AstNode?): AstNode? {
  let cur = expr;
  let steps = 0;
  while (cur != null && cur.kind == NodeKind.Cast && steps < 8) {
    cur = cur.left;
    steps += 1;
  }
  return cur;
}

function memberRootIdent(node: AstNode?): AstNode? {
  let cur = node;
  let steps = 0;
  while (cur != null && cur.kind == NodeKind.Member && steps < 16) {
    cur = cur.left;
    steps += 1;
  }
  if (cur != null && cur.kind == NodeKind.Ident) return cur;
  return null;
}

function emitStackEscapeError(node: AstNode, boundary: i32): void {
  let msg: u8* = "cannot pass Stack/Scratch/Region-allocated value across threadSpawn" as u8*;
  if (boundary == BOUNDARY_CHANNEL) {
    msg = "cannot pass Stack/Scratch/Region-allocated value across Channel.send" as u8*;
  } else if (boundary == BOUNDARY_SPSC) {
    msg = "cannot pass Stack/Scratch/Region-allocated value across SpscRing.tryPush" as u8*;
  }
  diagErrorAtFileId(node.fileId, node.line, node.col, String.fromCString(msg as usize));
}

function emitMutableClassError(node: AstNode, te: TsTypeEntry): void {
  let cls = stripModuleMangle(te.decl.namePtr, te.decl.nameLen);
  let b = new ByteBuffer(192);
  b.writeString("cannot share mutable class '" as u8*);
  unsafe { b.writeBytes(cls.ptr as u8*, cls.len); }
  b.writeString("' across threads (" as u8*);
  if (te.badFieldLen > 0) {
    b.writeString("field '" as u8*);
    unsafe { b.writeBytes(te.badFieldPtr as u8*, te.badFieldLen); }
    if (te.badReason == REASON_MUTATED_FIELD) {
      b.writeString("' is mutated outside constructor" as u8*);
    } else if (te.badReason == REASON_RAW_PTR) {
      b.writeString("' contains a raw pointer" as u8*);
    } else {
      b.writeString("' is not thread-safe" as u8*);
    }
  } else {
    b.writeString("not thread-safe" as u8*);
  }
  b.writeString("); wrap in Locked<T>, use Atomic<T>, or make immutable" as u8*);
  diagErrorAtFileId(node.fileId, node.line, node.col, b.toView());
}

function emitGlobalRaceError(node: AstNode, globNamePtr: usize, globNameLen: i32): void {
  let g = stripModuleMangle(globNamePtr, globNameLen);
  let b = new ByteBuffer(160);
  b.writeString("unsynchronized write to global '" as u8*);
  unsafe { b.writeBytes(g.ptr as u8*, g.len); }
  b.writeString("' from concurrent thread; use Atomic<T> or Locked<T>" as u8*);
  diagErrorAtFileId(node.fileId, node.line, node.col, b.toView());
}

const TS_FN_BUCKETS: i32 = 4096;
const TS_FN_MASK: i32 = 4095;
const TS_TYPE_BUCKETS: i32 = 1024;
const TS_TYPE_MASK: i32 = 1023;
const TS_GLOBAL_BUCKETS: i32 = 1024;
const TS_GLOBAL_MASK: i32 = 1023;

function fnv1aTs(ptr: usize, len: i32): u32 {
  unsafe {
    let b = ptr as u8*;
    let h: u32 = 2166136261 as u32;
    let i = 0;
    while (i < len) {
      h = (h ^ (b[i] as u32)) * (16777619 as u32);
      i += 1;
    }
    return h;
  }
}

class ThreadSafetyChecker {
  prog: AstNode;
  typesHead: TsTypeEntry?;
  subclassesHead: TsTypeEntry?;
  implsHead: TsImplNode?;
  globalsHead: TsGlobalEntry?;
  fnsHead: TsFnEntry?;
  fnBuckets: usize;
  typeBuckets: usize;
  globalBuckets: usize;
  localsHead: TsLocalEntry?;
  heldSyncLocks: LockHeldNode?;
  currentFnNamePtr: usize;
  currentFnNameLen: i32;
  workerRootCount: i32;
  isrRootCount: i32;
  boundaryCount: i32;
  topologyOnly: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.typesHead = null;
    this.subclassesHead = null;
    this.implsHead = null;
    this.globalsHead = null;
    this.fnsHead = null;
    this.fnBuckets = alloc((TS_FN_BUCKETS * 8) as usize);
    this.typeBuckets = alloc((TS_TYPE_BUCKETS * 8) as usize);
    this.globalBuckets = alloc((TS_GLOBAL_BUCKETS * 8) as usize);
    unsafe {
      let fb = this.fnBuckets as usize*;
      let z = 0;
      while (z < TS_FN_BUCKETS) { fb[z] = 0; z += 1; }
      let tb = this.typeBuckets as usize*;
      let gb = this.globalBuckets as usize*;
      let z2 = 0;
      while (z2 < TS_TYPE_BUCKETS) { tb[z2] = 0; gb[z2] = 0; z2 += 1; }
    }
    this.localsHead = null;
    this.heldSyncLocks = null;
    this.currentFnNamePtr = 0;
    this.currentFnNameLen = 0;
    this.workerRootCount = 0;
    this.isrRootCount = 0;
    this.boundaryCount = 0;
    this.topologyOnly = 0;
  }

  findType(namePtr: usize, nameLen: i32): TsTypeEntry? {
    if (nameLen <= 0 || namePtr == 0) return null;
    let slot = (fnv1aTs(namePtr, nameLen) as i32) & TS_TYPE_MASK;
    let cur: TsTypeEntry? = null;
    unsafe {
      let p = (this.typeBuckets as usize*)[slot];
      if (p != 0) cur = p as TsTypeEntry;
    }
    while (cur != null) {
      if (bytesEq(cur.decl.namePtr, cur.decl.nameLen, namePtr, nameLen)) return cur;
      cur = cur.hashNext;
    }
    return null;
  }

  findGlobal(namePtr: usize, nameLen: i32): TsGlobalEntry? {
    if (nameLen <= 0 || namePtr == 0) return null;
    let slot = (fnv1aTs(namePtr, nameLen) as i32) & TS_GLOBAL_MASK;
    let cur: TsGlobalEntry? = null;
    unsafe {
      let p = (this.globalBuckets as usize*)[slot];
      if (p != 0) cur = p as TsGlobalEntry;
    }
    while (cur != null) {
      if (bytesEq(cur.decl.namePtr, cur.decl.nameLen, namePtr, nameLen)) return cur;
      cur = cur.hashNext;
    }
    return null;
  }

  findFn(namePtr: usize, nameLen: i32): TsFnEntry? {
    if (nameLen <= 0 || namePtr == 0) return null;
    let slot = (fnv1aTs(namePtr, nameLen) as i32) & TS_FN_MASK;
    let cur: TsFnEntry? = null;
    unsafe {
      let p = (this.fnBuckets as usize*)[slot];
      if (p != 0) cur = p as TsFnEntry;
    }
    while (cur != null) {
      if (bytesEq(cur.decl.namePtr, cur.decl.nameLen, namePtr, nameLen)) return cur;
      cur = cur.hashNext;
    }
    return null;
  }

  findFnMethod(typePtr: usize, typeLen: i32, methodPtr: usize, methodLen: i32): TsFnEntry? {
    if (typeLen <= 0 || methodLen <= 0) return null;
    let total = typeLen + 1 + methodLen;
    unsafe { let buf = alloc(total) as u8*;
    let i = 0;
    while (i < typeLen) {
      buf[i] = (typePtr as u8*)[i];
      i += 1;
    }
    buf[typeLen] = '_' as u8;
    let j = 0;
    while (j < methodLen) {
      buf[typeLen + 1 + j] = (methodPtr as u8*)[j];
      j += 1;
    }
    return this.findFn(buf as usize, total); }
  }

  findLocal(namePtr: usize, nameLen: i32): TsLocalEntry? {
    if (nameLen <= 0) return null;
    let cur = this.localsHead;
    while (cur != null) {
      if (bytesEq(cur.namePtr, cur.nameLen, namePtr, nameLen)) return cur;
      cur = cur.next;
    }
    return null;
  }

  pushLocal(
    namePtr: usize,
    nameLen: i32,
    typeNamePtr: usize,
    typeNameLen: i32,
    isParam: i32,
    stackTier: i32,
    initFromFresh: i32,
    declLoopDepth: i32
  ): void {
    this.localsHead = new TsLocalEntry(
      namePtr,
      nameLen,
      typeNamePtr,
      typeNameLen,
      isParam,
      stackTier,
      initFromFresh,
      declLoopDepth,
      this.localsHead
    );
  }

  declHasMarkerIndexed(decl: AstNode, marker: u8*, markerLen: i32): bool {
    let iface = decl.typeNode;
    while (iface != null) {
      if (iface.kind == NodeKind.TypeNamed && sliceEqLit(iface.namePtr, iface.nameLen, marker, markerLen)) {
        return true;
      }
      iface = iface.next;
    }
    let ic = this.implsHead;
    while (ic != null) {
      let cur = ic.decl;
      if (
        sliceEqLit(cur.namePtr, cur.nameLen, marker, markerLen) &&
        cur.typeNode != null &&
        cur.typeNode.kind == NodeKind.TypeNamed &&
        bytesEq(cur.typeNode.namePtr, cur.typeNode.nameLen, decl.namePtr, decl.nameLen)
      ) {
        return true;
      }
      ic = ic.next;
    }
    return false;
  }

  collectDecls(): void {
    let pre = this.prog.firstChild;
    while (pre != null) {
      if (pre.kind == NodeKind.Impl) {
        this.implsHead = new TsImplNode(pre, this.implsHead);
      }
      pre = pre.next;
    }
    let decl = this.prog.firstChild;
    while (decl != null) {
      let k = decl.kind;
      if (k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Enum) {
        let isCls = 1 if k == NodeKind.Class else 0;
        let isEn = 1 if k == NodeKind.Enum else 0;
        let isSp = 1 if isSyncPrimitiveNameRaw(decl.namePtr, decl.nameLen) else 0;
        let hasM = 1 if (
          this.declHasMarkerIndexed(decl, "Send" as u8*, 4) ||
          this.declHasMarkerIndexed(decl, "Sync" as u8*, 4)
        ) else 0;
        let hasF = 1 if this.declHasMarkerIndexed(decl, "Frozen" as u8*, 6) else 0;
        let entry = new TsTypeEntry(decl, isCls, isEn, isSp, hasM, hasF);
        if (isCls != 0 && decl.right != null && decl.right.kind == NodeKind.TypeNamed && decl.right.nameLen > 0) {
          entry.baseNamePtr = decl.right.namePtr;
          entry.baseNameLen = decl.right.nameLen;
          entry.subNext = this.subclassesHead;
          this.subclassesHead = entry;
        }
        entry.next = this.typesHead;
        this.typesHead = entry;
        if (decl.nameLen > 0 && decl.namePtr != 0) {
          let tSlot = (fnv1aTs(decl.namePtr, decl.nameLen) as i32) & TS_TYPE_MASK;
          unsafe {
            let tb = this.typeBuckets as usize*;
            let prev = tb[tSlot];
            if (prev != 0) entry.hashNext = prev as TsTypeEntry;
            tb[tSlot] = entry as usize;
          }
        }
      } else if (k == NodeKind.GlobalLet) {
        let tnPtr: usize = 0;
        let tnLen: i32 = 0;
        let ty = unwrapOptArrayTypeNode(decl.typeNode);
        if (ty != null && ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
          tnPtr = ty.namePtr;
          tnLen = ty.nameLen;
        } else if (decl.right != null) {
          let inf = inferExprTypeNodeRef(this.prog, null, decl.right, 0);
          let uinf = unwrapOptArrayTypeNode(inf);
          if (uinf != null && uinf.kind == NodeKind.TypeNamed && uinf.nameLen > 0) {
            tnPtr = uinf.namePtr;
            tnLen = uinf.nameLen;
          }
        }
        let isTls = false;
        let gan = decl.extra;
        while (gan != null) {
          if (gan.kind == NodeKind.Annotation && sliceEqLit(gan.namePtr, gan.nameLen, "threadLocal" as u8*, 11)) {
            isTls = true;
            break;
          }
          gan = gan.next;
        }
        let skip = 0;
        if (isTls) skip = 1;
        else if (isRuntimeInternalGlobalName(decl.namePtr, decl.nameLen)) skip = 1;
        else if (tnLen > 0 && isSyncPrimitiveNameRaw(tnPtr, tnLen)) skip = 1;
        let ge = new TsGlobalEntry(decl, tnPtr, tnLen, skip);
        ge.next = this.globalsHead;
        this.globalsHead = ge;
        if (decl.nameLen > 0 && decl.namePtr != 0) {
          let gSlot = (fnv1aTs(decl.namePtr, decl.nameLen) as i32) & TS_GLOBAL_MASK;
          unsafe {
            let gb = this.globalBuckets as usize*;
            let prev = gb[gSlot];
            if (prev != 0) ge.hashNext = prev as TsGlobalEntry;
            gb[gSlot] = ge as usize;
          }
        }
      } else if (k == NodeKind.Fn && (decl.op & DECL_FLAG_DECLARE) == 0) {
        let fe = new TsFnEntry(decl);
        fe.next = this.fnsHead;
        this.fnsHead = fe;
        if (decl.nameLen > 0 && decl.namePtr != 0) {
          let fSlot = (fnv1aTs(decl.namePtr, decl.nameLen) as i32) & TS_FN_MASK;
          unsafe {
            let fb = this.fnBuckets as usize*;
            let prev = fb[fSlot];
            if (prev != 0) fe.hashNext = prev as TsFnEntry;
            fb[fSlot] = fe as usize;
          }
        }
      }
      decl = decl.next;
    }
  }

  fnIsCtorForClass(classNamePtr: usize, classNameLen: i32): bool {
    let suffix = "_constructor" as u8*;
    let sufLen = 12;
    if (this.currentFnNameLen != classNameLen + sufLen) return false;
    if (!bytesSliceEqual(this.currentFnNamePtr, classNameLen, classNamePtr, classNameLen)) return false;
    return bytesSliceEqual(this.currentFnNamePtr + (classNameLen as usize), sufLen, suffix as usize, sufLen);
  }

  inferTypeNameForExpr(fnDecl: AstNode?, expr: AstNode?): StrippedName {
    let e = unwrapCastExpr(expr);
    if (e == null) return new StrippedName(0, 0);
    if (e.kind == NodeKind.NewExpr && e.typeNode != null && e.typeNode.kind == NodeKind.TypeNamed) {
      let u = unwrapOptArrayTypeNode(e.typeNode);
      if (u != null && u.kind == NodeKind.TypeNamed && u.nameLen > 0) {
        return new StrippedName(u.namePtr, u.nameLen);
      }
    }
    if (e.kind == NodeKind.Ident) {
      let loc = this.findLocal(e.namePtr, e.nameLen);
      if (loc != null && loc.typeNameLen > 0) {
        return new StrippedName(loc.typeNamePtr, loc.typeNameLen);
      }
      if (loc == null) {
        let g = this.findGlobal(e.namePtr, e.nameLen);
        if (g != null && g.typeNameLen > 0) {
          return new StrippedName(g.typeNamePtr, g.typeNameLen);
        }
      }
    }
    if (e.kind == NodeKind.Member && e.left != null) {
      let baseTy = this.inferTypeNameForExpr(fnDecl, e.left);
      if (baseTy.len > 0) {
        let bte = this.findType(baseTy.ptr, baseTy.len);
        if (bte != null) {
          let f = bte.decl.firstChild;
          while (f != null) {
            if (f.kind == NodeKind.Field && bytesEq(f.namePtr, f.nameLen, e.namePtr, e.nameLen)) {
              let uf = unwrapOptArrayTypeNode(f.typeNode);
              if (uf != null && uf.kind == NodeKind.TypeNamed && uf.nameLen > 0) {
                return new StrippedName(uf.namePtr, uf.nameLen);
              }
            }
            f = f.next;
          }
        }
      }
    }
    if (fnDecl != null) {
      let inf = inferExprTypeNodeRef(this.prog, fnDecl, e, 0);
      let uinf = unwrapOptArrayTypeNode(inf);
      if (uinf != null && uinf.kind == NodeKind.TypeNamed && uinf.nameLen > 0) {
        return new StrippedName(uinf.namePtr, uinf.nameLen);
      }
    }
    return new StrippedName(0, 0);
  }

  exprStackTier(expr: AstNode?): i32 {
    let e = unwrapCastExpr(expr);
    if (e == null) return 0;
    if (e.kind == NodeKind.NewExpr) {
      if (isStackScratchRegionTier(e.op)) return e.op;
      return 0;
    }
    if (e.kind == NodeKind.Call) {
      let cal = e.left;
      if (cal != null && cal.kind == NodeKind.Ident && isAllocCallName(cal.namePtr, cal.nameLen)) {
        if (sliceEqLit(cal.namePtr, cal.nameLen, "__stackAlloc" as u8*, 12)) return TS_TIER_STACK;
        return TS_TIER_SCRATCH;
      }
    }
    if (e.kind == NodeKind.Unary && e.op == TK_AMP) {
      let target = e.left;
      if (target != null && target.kind == NodeKind.Ident) {
        if (this.findLocal(target.namePtr, target.nameLen) != null) return TS_TIER_STACK;
      } else if (target != null && target.kind == NodeKind.Member) {
        let root = memberRootIdent(target);
        if (root != null) {
          let loc = this.findLocal(root.namePtr, root.nameLen);
          if (loc != null) {
            if (loc.stackTier != 0) return loc.stackTier;
            let te = this.findType(loc.typeNamePtr, loc.typeNameLen);
            if (te != null && te.isClass == 0) return TS_TIER_STACK;
          }
        }
      }
    }
    if (e.kind == NodeKind.Ident) {
      let loc = this.findLocal(e.namePtr, e.nameLen);
      if (loc != null && loc.stackTier != 0) return loc.stackTier;
    }
    return 0;
  }

  exprIsFreshAlloc(expr: AstNode?): i32 {
    let e = unwrapCastExpr(expr);
    if (e == null) return 0;
    if (e.kind == NodeKind.NewExpr) return 1;
    return 0;
  }

  addFnMutatedType(fe: TsFnEntry, te: TsTypeEntry): bool {
    let cur = fe.mutatedTypes;
    while (cur != null) {
      if (cur.ty == te) return false;
      cur = cur.next;
    }
    fe.mutatedTypes = new TsTypeMutNode(te, fe.mutatedTypes);
    return true;
  }

  addFnMutatedGlobal(fe: TsFnEntry, ge: TsGlobalEntry): bool {
    let cur = fe.mutatedGlobals;
    while (cur != null) {
      if (cur.glob == ge) return false;
      cur = cur.next;
    }
    fe.mutatedGlobals = new TsGlobalMutNode(ge, fe.mutatedGlobals);
    return true;
  }

  recordAssignTargetMutation(fe: TsFnEntry, lhs: AstNode): void {
    let fnDecl = fe.decl;
    if (lhs.kind == NodeKind.Member) {
      let recv = lhs.left;
      if (recv != null) {
        let baseTy = this.inferTypeNameForExpr(fnDecl, recv);
        if (baseTy.len > 0) {
          let te = this.findType(baseTy.ptr, baseTy.len);
          if (te != null && te.isClass != 0 && te.isSyncPrim == 0 && te.hasMarker == 0) {
            let isThisInOwnCtor =
              recv.kind == NodeKind.Ident &&
              nodeEqLit(recv, "this" as u8*, 4) &&
              this.fnIsCtorForClass(te.decl.namePtr, te.decl.nameLen);
            if (!isThisInOwnCtor) {
              if (te.mutFieldLen == 0) {
                te.mutFieldPtr = lhs.namePtr;
                te.mutFieldLen = lhs.nameLen;
              }
              this.addFnMutatedType(fe, te);
            }
          }
        }
      }
      let root = memberRootIdent(lhs);
      if (root != null && this.findLocal(root.namePtr, root.nameLen) == null) {
        let g = this.findGlobal(root.namePtr, root.nameLen);
        if (g != null && g.skip == 0) {
          this.addFnMutatedGlobal(fe, g);
        }
      }
      return;
    }
    if (lhs.kind == NodeKind.Index && lhs.left != null) {
      let base = unwrapCastExpr(lhs.left);
      if (base != null && base.kind == NodeKind.Member) {
        let baseLeft = base.left;
        if (baseLeft != null) {
          let baseTy = this.inferTypeNameForExpr(fnDecl, baseLeft);
          if (baseTy.len > 0) {
            let te = this.findType(baseTy.ptr, baseTy.len);
            if (te != null && te.isClass != 0 && te.isSyncPrim == 0 && te.hasMarker == 0) {
              let isThisInOwnCtor =
                baseLeft.kind == NodeKind.Ident &&
                nodeEqLit(baseLeft, "this" as u8*, 4) &&
                this.fnIsCtorForClass(te.decl.namePtr, te.decl.nameLen);
              if (!isThisInOwnCtor) {
                if (te.mutFieldLen == 0) {
                  te.mutFieldPtr = base.namePtr;
                  te.mutFieldLen = base.nameLen;
                }
                this.addFnMutatedType(fe, te);
              }
            }
          }
        }
      }
      let root: AstNode? = null;
      if (base != null && base.kind == NodeKind.Ident) root = base;
      else if (base != null && base.kind == NodeKind.Member) root = memberRootIdent(base);
      if (root != null && this.findLocal(root.namePtr, root.nameLen) == null) {
        let g = this.findGlobal(root.namePtr, root.nameLen);
        if (g != null && g.skip == 0) {
          this.addFnMutatedGlobal(fe, g);
        }
      }
      return;
    }
    if (lhs.kind == NodeKind.Ident && this.findLocal(lhs.namePtr, lhs.nameLen) == null) {
      let g = this.findGlobal(lhs.namePtr, lhs.nameLen);
      if (g != null && g.skip == 0) {
        this.addFnMutatedGlobal(fe, g);
      }
    }
  }

  scanMutationsInNode(fe: TsFnEntry, node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let fnDecl = fe.decl;
    let savedLocals = this.localsHead;
    let k = node.kind;
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        this.scanMutationsInNode(fe, ch, depth + 1);
        ch = ch.next;
      }
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.Let) {
      this.scanMutationsInNode(fe, node.right, depth + 1);
      let tn = this.inferLetTypeName(fnDecl, node);
      this.pushLocal(node.namePtr, node.nameLen, tn.ptr, tn.len, 0, 0, 0, 0);
      return;
    }
    if (k == NodeKind.Assign) {
      let lhs = node.left;
      if (lhs != null) {
        this.recordAssignTargetMutation(fe, lhs);
      }
      this.scanMutationsInNode(fe, node.left, depth + 1);
      this.scanMutationsInNode(fe, node.right, depth + 1);
      return;
    }
    this.scanMutationsInNode(fe, node.left, depth + 1);
    this.scanMutationsInNode(fe, node.right, depth + 1);
    this.scanMutationsInNode(fe, node.extra, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanMutationsInNode(fe, ch, depth + 1);
      ch = ch.next;
    }
    if (k == NodeKind.For || k == NodeKind.ForIn) {
      this.localsHead = savedLocals;
    }
  }

  inferLetTypeName(fnDecl: AstNode, letNode: AstNode): StrippedName {
    let ty = unwrapOptArrayTypeNode(letNode.typeNode);
    if (ty != null && ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
      return new StrippedName(ty.namePtr, ty.nameLen);
    }
    if (letNode.right != null) {
      return this.inferTypeNameForExpr(fnDecl, letNode.right);
    }
    return new StrippedName(0, 0);
  }

  pushFnParams(fnDecl: AstNode): void {
    let p = fnDecl.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param) {
        let tnPtr: usize = 0;
        let tnLen: i32 = 0;
        let uty = unwrapOptArrayTypeNode(p.typeNode);
        if (uty != null && uty.kind == NodeKind.TypeNamed && uty.nameLen > 0) {
          tnPtr = uty.namePtr;
          tnLen = uty.nameLen;
        }
        this.pushLocal(p.namePtr, p.nameLen, tnPtr, tnLen, 1, 0, 0, 0);
      }
      p = p.next;
    }
  }

  analyzeClassMutations(): void {
    let fe = this.fnsHead;
    while (fe != null) {
      let fnDecl = fe.decl;
      this.localsHead = null;
      this.currentFnNamePtr = fnDecl.namePtr;
      this.currentFnNameLen = fnDecl.nameLen;
      this.pushFnParams(fnDecl);
      if (fnDecl.right != null) {
        this.scanMutationsInNode(fe, fnDecl.right, 0);
      }
      fe = fe.next;
    }
  }

  computeTypeLattice(): void {
    let hasConcurrency = this.workerRootCount > 0 || this.isrRootCount > 0 || this.boundaryCount > 0;
    let cur = this.typesHead;
    while (cur != null) {
      cur.isFrozen = 0;
      cur.needsFreeze = 0;
      if (cur.isSyncPrim != 0 || cur.hasMarker != 0 || cur.isEnum != 0) {
        cur.status = TS_SAFE;
      } else if (cur.isClass != 0 && cur.mutFieldLen > 0) {
        // Post-Init Freeze: if mutated ONLY during init (zero mutations in worker/ISR/parFor
        // or after any concurrency launch/send), allow freezing provided all fields are safe/frozen.
        if (cur.concurrentMutated == 0 && (hasConcurrency || cur.hasFrozenMarker != 0)) {
          cur.needsFreeze = 1;
          cur.status = TS_UNKNOWN;
        } else {
          cur.status = TS_UNSAFE_MUT;
          cur.badFieldPtr = cur.mutFieldPtr;
          cur.badFieldLen = cur.mutFieldLen;
          cur.badReason = REASON_MUTATED_FIELD;
        }
      } else if (cur.hasFrozenMarker != 0 && cur.concurrentMutated == 0) {
        cur.needsFreeze = 1;
        cur.status = TS_UNKNOWN;
      } else {
        cur.status = TS_UNKNOWN;
      }
      cur = cur.next;
    }

    let round = 0;
    let changed = true;
    while (changed && round < 64) {
      changed = false;
      round += 1;
      cur = this.typesHead;
      while (cur != null) {
        if (cur.status == TS_UNKNOWN) {
          let hasUnknown = false;
          let hasFrozenField = cur.needsFreeze != 0;
          let failed = false;
          let f = cur.decl.firstChild;
          while (f != null) {
            if (f.kind == NodeKind.Field) {
              let fTy = unwrapOptArrayTypeNode(f.typeNode);
              if (fTy != null && fTy.kind == NodeKind.TypeNamed) {
                if (nodeEqLit(fTy, "ptr" as u8*, 3)) {
                  cur.status = TS_UNSAFE_MUT;
                  cur.badFieldPtr = f.namePtr;
                  cur.badFieldLen = f.nameLen;
                  cur.badReason = REASON_RAW_PTR;
                  changed = true;
                  failed = true;
                  break;
                }
                if (nodeEqLit(fTy, "fn" as u8*, 2)) {
                  cur.status = TS_UNSAFE_MUT;
                  cur.badFieldPtr = f.namePtr;
                  cur.badFieldLen = f.nameLen;
                  cur.badReason = REASON_NON_SAFE_FIELD;
                  changed = true;
                  failed = true;
                  break;
                }
                if (!isPrimitiveTypeName(fTy.namePtr, fTy.nameLen)) {
                  let ft = this.findType(fTy.namePtr, fTy.nameLen);
                  if (ft != null) {
                    if (ft.status == TS_UNSAFE_MUT) {
                      cur.status = TS_UNSAFE_MUT;
                      cur.badFieldPtr = f.namePtr;
                      cur.badFieldLen = f.nameLen;
                      cur.badReason = REASON_NON_SAFE_FIELD;
                      changed = true;
                      failed = true;
                      break;
                    }
                    if (ft.status == TS_FROZEN) {
                      hasFrozenField = true;
                    } else if (ft.status == TS_UNKNOWN) {
                      hasUnknown = true;
                    }
                  }
                }
              }
            }
            f = f.next;
          }
          if (!failed && !hasUnknown) {
            if (hasFrozenField) {
              cur.status = TS_FROZEN;
              cur.isFrozen = 1;
            } else {
              cur.status = TS_SAFE;
            }
            changed = true;
          }
        }
        cur = cur.next;
      }
    }

    // Converged recursive types with no concurrent mutation and no raw pointers are safe/frozen.
    cur = this.typesHead;
    while (cur != null) {
      if (cur.status == TS_UNKNOWN) {
        if (cur.needsFreeze != 0) {
          cur.status = TS_FROZEN;
          cur.isFrozen = 1;
        } else {
          cur.status = TS_SAFE;
        }
      }
      cur = cur.next;
    }

    // Finalize TS_FROZEN inference for globals with zero concurrent-phase mutations.
    let g = this.globalsHead;
    while (g != null) {
      g.isFrozen = 0;
      if (g.skip == 0 && g.concurrentMutated == 0 && hasConcurrency) {
        let typeSafeOrFrozen = true;
        if (g.typeNameLen > 0 && !isPrimitiveTypeName(g.typeNamePtr, g.typeNameLen)) {
          let gte = this.findType(g.typeNamePtr, g.typeNameLen);
          if (gte != null && gte.status == TS_UNSAFE_MUT) {
            typeSafeOrFrozen = false;
          }
        }
        if (typeSafeOrFrozen) {
          g.isFrozen = 1;
        }
      }
      g = g.next;
    }
  }

  scanAliasInNode(node: AstNode?, st: TsAliasState, depth: i32): void {
    if (node == null || st.aliased != 0 || depth > MAX_SCAN_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.Let) {
      let rhs = unwrapCastExpr(node.right);
      if (rhs != null && rhs.kind == NodeKind.Ident && bytesEq(rhs.namePtr, rhs.nameLen, st.namePtr, st.nameLen)) {
        st.aliased = 1;
        return;
      }
      if (rhs != null && rhs.kind == NodeKind.Unary && rhs.op == TK_AMP) {
        let tgt = rhs.left;
        if (tgt != null && tgt.kind == NodeKind.Ident && bytesEq(tgt.namePtr, tgt.nameLen, st.namePtr, st.nameLen)) {
          st.aliased = 1;
          return;
        }
      }
      this.scanAliasInNode(node.right, st, depth + 1);
      return;
    }
    if (k == NodeKind.Assign) {
      let rhs = unwrapCastExpr(node.right);
      if (rhs != null && rhs.kind == NodeKind.Ident && bytesEq(rhs.namePtr, rhs.nameLen, st.namePtr, st.nameLen)) {
        st.aliased = 1;
        return;
      }
      this.scanAliasInNode(node.left, st, depth + 1);
      this.scanAliasInNode(node.right, st, depth + 1);
      return;
    }
    if (k == NodeKind.Return) {
      let rv = unwrapCastExpr(node.left);
      if (rv != null && rv.kind == NodeKind.Ident && bytesEq(rv.namePtr, rv.nameLen, st.namePtr, st.nameLen)) {
        st.aliased = 1;
        return;
      }
      this.scanAliasInNode(node.left, st, depth + 1);
      return;
    }
    if (k == NodeKind.Call && node != st.transferCall) {
      let arg = node.firstChild;
      while (arg != null) {
        let ae = unwrapCastExpr(arg);
        if (ae != null && ae.kind == NodeKind.Ident && bytesEq(ae.namePtr, ae.nameLen, st.namePtr, st.nameLen)) {
          // Passing the mutable ref to another call could store an alias.
          // Only ignore calls where `arg` is simply the receiver `x.method()`.
          st.aliased = 1;
          return;
        }
        arg = arg.next;
      }
    }
    this.scanAliasInNode(node.left, st, depth + 1);
    this.scanAliasInNode(node.right, st, depth + 1);
    this.scanAliasInNode(node.extra, st, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanAliasInNode(ch, st, depth + 1);
      ch = ch.next;
    }
  }

  scanUseAfterInNode(node: AstNode?, st: TsUseAfterState, depth: i32): void {
    if (node == null || st.usedAfter != 0 || depth > MAX_SCAN_DEPTH) return;
    if (node == st.targetCall) {
      st.seenCall = 1;
      return;
    }
    let k = node.kind;
    if (k == NodeKind.Ident) {
      if (st.seenCall != 0 && bytesEq(node.namePtr, node.nameLen, st.namePtr, st.nameLen)) {
        st.usedAfter = 1;
      }
      return;
    }
    if (k == NodeKind.If) {
      this.scanUseAfterInNode(node.left, st, depth + 1);
      let before = st.seenCall;
      this.scanUseAfterInNode(node.right, st, depth + 1);
      let afterThen = st.seenCall;
      st.seenCall = before;
      this.scanUseAfterInNode(node.extra, st, depth + 1);
      if (afterThen != 0) st.seenCall = 1;
      return;
    }
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        this.scanUseAfterInNode(ch, st, depth + 1);
        ch = ch.next;
      }
      return;
    }
    if (k == NodeKind.For) {
      this.scanUseAfterInNode(node.extra, st, depth + 1);
      this.scanUseAfterInNode(node.left, st, depth + 1);
      this.scanUseAfterInNode(node.firstChild, st, depth + 1);
      this.scanUseAfterInNode(node.right, st, depth + 1);
      return;
    }
    this.scanUseAfterInNode(node.left, st, depth + 1);
    this.scanUseAfterInNode(node.right, st, depth + 1);
    this.scanUseAfterInNode(node.extra, st, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanUseAfterInNode(ch, st, depth + 1);
      ch = ch.next;
    }
  }

  rootVarIdOfExpr(expr: AstNode?, vmap: TsIslandVarMap): i32 {
    let e = unwrapCastExpr(expr);
    if (e == null) return -1;
    if (e.kind == NodeKind.Ident) return vmap.find(e.namePtr, e.nameLen);
    if (e.kind == NodeKind.Unary && e.op == TK_AMP) {
      return this.rootVarIdOfExpr(e.left, vmap);
    }
    if (e.kind == NodeKind.Member) {
      let r = memberRootIdent(e);
      if (r != null) return vmap.find(r.namePtr, r.nameLen);
    }
    return -1;
  }

  isGlobalIdentExpr(expr: AstNode?, vmap: TsIslandVarMap): bool {
    let e = unwrapCastExpr(expr);
    if (e == null) return false;
    let r: AstNode? = null;
    if (e.kind == NodeKind.Ident) r = e;
    else if (e.kind == NodeKind.Unary && e.op == TK_AMP) {
      let t = unwrapCastExpr(e.left);
      if (t != null && t.kind == NodeKind.Ident) r = t;
      else if (t != null && t.kind == NodeKind.Member) r = memberRootIdent(t);
    } else if (e.kind == NodeKind.Member) {
      r = memberRootIdent(e);
    }
    if (r == null) return false;
    if (vmap.find(r.namePtr, r.nameLen) >= 0) return false;
    return this.findGlobal(r.namePtr, r.nameLen) != null;
  }

  linkRhsIntoVar(heap: AbstractHeap, vmap: TsIslandVarMap, dstVid: i32, rhs: AstNode?, line: i32): void {
    let r = unwrapCastExpr(rhs);
    if (r == null || dstVid < 0) return;
    if (r.kind == NodeKind.NewExpr) {
      heap.allocHeap(dstVid, 8 as i64, 8 as i64, false, line);
      let arg = r.firstChild;
      let ai = 1;
      while (arg != null) {
        let av = this.rootVarIdOfExpr(arg, vmap);
        if (av >= 0) {
          heap.storeField(dstVid, ai, av);
        } else if (this.isGlobalIdentExpr(arg, vmap)) {
          heap.escapeVar(dstVid);
        }
        arg = arg.next;
        ai += 1;
      }
      return;
    }
    if (r.kind == NodeKind.Ident) {
      let sv = vmap.find(r.namePtr, r.nameLen);
      if (sv >= 0) {
        heap.assignCopy(dstVid, sv);
      } else if (this.findGlobal(r.namePtr, r.nameLen) != null) {
        heap.escapeVar(dstVid);
      }
      return;
    }
    if (r.kind == NodeKind.Unary && r.op == TK_AMP) {
      let sv = this.rootVarIdOfExpr(r.left, vmap);
      if (sv >= 0) {
        heap.assignCopy(dstVid, sv);
      } else if (this.isGlobalIdentExpr(r.left, vmap)) {
        heap.escapeVar(dstVid);
      }
      return;
    }
    if (r.kind == NodeKind.Member && r.left != null) {
      let bv = this.rootVarIdOfExpr(r.left, vmap);
      if (bv >= 0) {
        heap.loadField(dstVid, bv, hashFieldName(r.namePtr, r.nameLen));
      } else if (this.isGlobalIdentExpr(r.left, vmap)) {
        heap.escapeVar(dstVid);
      }
      return;
    }
    if (r.kind == NodeKind.Call) {
      heap.allocHeap(dstVid, 8 as i64, 8 as i64, false, line);
      heap.escapeVar(dstVid);
      return;
    }
  }

  buildLocalIslandHeap(node: AstNode?, callNode: AstNode, heap: AbstractHeap, vmap: TsIslandVarMap, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.Let) {
      this.buildLocalIslandHeap(node.right, callNode, heap, vmap, depth + 1);
      let vid = vmap.intern(node.namePtr, node.nameLen);
      if (vid >= 0 && node.right != null) {
        this.linkRhsIntoVar(heap, vmap, vid, node.right, node.line);
      }
      return;
    }
    if (k == NodeKind.Assign) {
      let lhs = node.left;
      let rhs = node.right;
      if (lhs != null && lhs.kind == NodeKind.Member && lhs.left != null) {
        let bv = this.rootVarIdOfExpr(lhs.left, vmap);
        let rv = this.rootVarIdOfExpr(rhs, vmap);
        let fid = hashFieldName(lhs.namePtr, lhs.nameLen);
        let ru = unwrapCastExpr(rhs);
        if (bv >= 0) {
          if (rv >= 0) {
            heap.storeField(bv, fid, rv);
          } else if (this.isGlobalIdentExpr(rhs, vmap)) {
            heap.escapeVar(bv);
          } else if (ru != null && ru.kind == NodeKind.NewExpr) {
            let sid = heap.alias.registerAllocSite(ALLOC_HEAP, 8 as i64, 8 as i64, false, node.line);
            if (sid >= 0 && bv < heap.alias.varCap) {
              let tmpVid = heap.alias.varCap - 1;
              heap.alias.addAddrOf(tmpVid, sid);
              heap.storeField(bv, fid, tmpVid);
            }
          }
        } else if (this.isGlobalIdentExpr(lhs.left, vmap) && rv >= 0) {
          heap.escapeVar(rv);
        }
      } else if (lhs != null && lhs.kind == NodeKind.Index && lhs.left != null) {
        let bv = this.rootVarIdOfExpr(lhs.left, vmap);
        let rv = this.rootVarIdOfExpr(rhs, vmap);
        if (bv >= 0) {
          if (rv >= 0) {
            heap.storeField(bv, 1, rv);
          } else if (this.isGlobalIdentExpr(rhs, vmap)) {
            heap.escapeVar(bv);
          }
        } else if (this.isGlobalIdentExpr(lhs.left, vmap) && rv >= 0) {
          heap.escapeVar(rv);
        }
      } else if (lhs != null && lhs.kind == NodeKind.Ident) {
        let lv = vmap.find(lhs.namePtr, lhs.nameLen);
        if (lv >= 0) {
          this.linkRhsIntoVar(heap, vmap, lv, rhs, node.line);
        } else if (this.findGlobal(lhs.namePtr, lhs.nameLen) != null) {
          let rv = this.rootVarIdOfExpr(rhs, vmap);
          if (rv >= 0) heap.escapeVar(rv);
        }
      }
      this.buildLocalIslandHeap(lhs, callNode, heap, vmap, depth + 1);
      this.buildLocalIslandHeap(rhs, callNode, heap, vmap, depth + 1);
      return;
    }
    if (k == NodeKind.Call && node != callNode) {
      let cal = node.left;
      let recvVid = -1;
      let recvIsGlobal = false;
      let callHash = 1;
      if (cal != null && cal.kind == NodeKind.Member && cal.left != null) {
        recvVid = this.rootVarIdOfExpr(cal.left, vmap);
        recvIsGlobal = recvVid < 0 && this.isGlobalIdentExpr(cal.left, vmap);
        callHash = hashFieldName(cal.namePtr, cal.nameLen);
      }
      let arg = node.firstChild;
      let ai = 0;
      while (arg != null) {
        let av = this.rootVarIdOfExpr(arg, vmap);
        if (av >= 0) {
          if (recvVid >= 0) {
            // Connect argument into receiver's island (e.g. `container.push(item)`).
            heap.storeField(recvVid, callHash + ai, av);
          } else if (recvIsGlobal || cal == null || cal.kind == NodeKind.Ident) {
            heap.escapeVar(av);
          } else {
            heap.escapeVar(av);
          }
        }
        arg = arg.next;
        ai += 1;
      }
    }
    if (k == NodeKind.NewExpr) {
      // Arguments inside inline `new T(arg)` escape only if not bound to a local var.
      // (When bound in `Let`/`Assign`, `linkRhsIntoVar` already handles `NewExpr` directly.)
      let arg = node.firstChild;
      while (arg != null) {
        this.buildLocalIslandHeap(arg, callNode, heap, vmap, depth + 1);
        arg = arg.next;
      }
      return;
    }
    this.buildLocalIslandHeap(node.left, callNode, heap, vmap, depth + 1);
    this.buildLocalIslandHeap(node.right, callNode, heap, vmap, depth + 1);
    this.buildLocalIslandHeap(node.extra, callNode, heap, vmap, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.buildLocalIslandHeap(ch, callNode, heap, vmap, depth + 1);
      ch = ch.next;
    }
  }

  // CFG-aware post-transfer liveness check over ALL variables in the transferred alias island.
  // Returns true iff this AST subtree unconditionally terminates (e.g. via `return`).
  scanPostTransferIslandUse(node: AstNode?, st: TsIslandUseState, depth: i32): bool {
    if (node == null || st.usedAfter != 0 || depth > MAX_SCAN_DEPTH) return false;
    if (node == st.targetCall) {
      st.seenCall = 1;
      return false;
    }
    let k = node.kind;
    if (k == NodeKind.Ident) {
      if (st.seenCall != 0) {
        let vid = st.vmap.find(node.namePtr, node.nameLen);
        if (vid >= 0) {
          unsafe {
            if (st.inIsland[vid] != (0 as u8)) {
              st.usedAfter = 1;
            }
          }
        }
      }
      return false;
    }
    if (k == NodeKind.Return) {
      this.scanPostTransferIslandUse(node.left, st, depth + 1);
      return true;
    }
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        let term = this.scanPostTransferIslandUse(ch, st, depth + 1);
        if (st.usedAfter != 0 || term) return term;
        ch = ch.next;
      }
      return false;
    }
    if (k == NodeKind.If) {
      this.scanPostTransferIslandUse(node.left, st, depth + 1);
      let before = st.seenCall;
      let thenTerm = this.scanPostTransferIslandUse(node.right, st, depth + 1);
      let afterThen = st.seenCall;
      st.seenCall = before;
      let elseTerm = this.scanPostTransferIslandUse(node.extra, st, depth + 1);
      let afterElse = st.seenCall;
      if (thenTerm && !elseTerm) {
        st.seenCall = afterElse;
      } else if (!thenTerm && elseTerm) {
        st.seenCall = afterThen;
      } else {
        st.seenCall = 1 if (afterThen != 0 || afterElse != 0) else 0;
      }
      return thenTerm && elseTerm;
    }
    if (k == NodeKind.While) {
      this.scanPostTransferIslandUse(node.left, st, depth + 1);
      let before = st.seenCall;
      this.scanPostTransferIslandUse(node.right, st, depth + 1);
      if (before == 0 && st.seenCall != 0 && st.usedAfter == 0) {
        // Loop back-edge: any use of the island in cond or body can execute after transfer.
        this.scanPostTransferIslandUse(node.left, st, depth + 1);
        this.scanPostTransferIslandUse(node.right, st, depth + 1);
      }
      return false;
    }
    if (k == NodeKind.For) {
      this.scanPostTransferIslandUse(node.extra, st, depth + 1);
      this.scanPostTransferIslandUse(node.left, st, depth + 1);
      let before = st.seenCall;
      this.scanPostTransferIslandUse(node.firstChild, st, depth + 1);
      this.scanPostTransferIslandUse(node.right, st, depth + 1);
      if (before == 0 && st.seenCall != 0 && st.usedAfter == 0) {
        this.scanPostTransferIslandUse(node.left, st, depth + 1);
        this.scanPostTransferIslandUse(node.firstChild, st, depth + 1);
        this.scanPostTransferIslandUse(node.right, st, depth + 1);
      }
      return false;
    }
    if (k == NodeKind.ForIn) {
      this.scanPostTransferIslandUse(node.left, st, depth + 1);
      let before = st.seenCall;
      this.scanPostTransferIslandUse(node.right, st, depth + 1);
      if (before == 0 && st.seenCall != 0 && st.usedAfter == 0) {
        this.scanPostTransferIslandUse(node.right, st, depth + 1);
      }
      return false;
    }
    if (k == NodeKind.Match) {
      this.scanPostTransferIslandUse(node.left, st, depth + 1);
      let before = st.seenCall;
      let anySeen = before;
      let ch = node.firstChild;
      while (ch != null) {
        st.seenCall = before;
        this.scanPostTransferIslandUse(ch, st, depth + 1);
        if (st.seenCall != 0) anySeen = 1;
        if (st.usedAfter != 0) return false;
        ch = ch.next;
      }
      st.seenCall = anySeen;
      return false;
    }
    if (k == NodeKind.Let) {
      this.scanPostTransferIslandUse(node.right, st, depth + 1);
      return false;
    }
    this.scanPostTransferIslandUse(node.left, st, depth + 1);
    this.scanPostTransferIslandUse(node.right, st, depth + 1);
    this.scanPostTransferIslandUse(node.extra, st, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanPostTransferIslandUse(ch, st, depth + 1);
      ch = ch.next;
    }
    return false;
  }

  isUniqueOwnedMutableRef(fnDecl: AstNode, callNode: AstNode, valNode: AstNode, loopDepth: i32): bool {
    let e = unwrapCastExpr(valNode);
    if (e == null) return true;
    if (e.kind == NodeKind.NewExpr) return true;
    if (e.kind != NodeKind.Ident) return false;
    let loc = this.findLocal(e.namePtr, e.nameLen);
    if (loc == null) return false; // global or unknown
    if (loc.isParam != 0) return false; // caller may still hold alias
    if (loopDepth > loc.declLoopDepth) return false; // sent repeatedly inside loop

    let fnBody = fnDecl.right;
    if (fnBody == null) return false;

    // 1. Build function-local AbstractHeap and partition into connected alias islands.
    let maxVars = 64;
    let heap = new AbstractHeap(maxVars, 64, 128);
    let vmap = new TsIslandVarMap(maxVars - 1);

    let p = fnDecl.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && p.nameLen > 0) {
        let pv = vmap.intern(p.namePtr, p.nameLen);
        if (pv >= 0) {
          let ps = heap.alias.registerAllocSite(ALLOC_PARAM, 8 as i64, 8 as i64, false, p.line);
          if (ps >= 0) heap.alias.addAddrOf(pv, ps);
          heap.escapeVar(pv);
        }
      }
      p = p.next;
    }

    this.buildLocalIslandHeap(fnBody, callNode, heap, vmap, 0);
    let islPart = computeAliasIslands(heap);

    let targetVid = vmap.find(loc.namePtr, loc.nameLen);
    if (targetVid < 0) return false;
    let targetIsl = islPart.islandOfVar(heap, targetVid);
    if (targetIsl < 0) return false;
    if (islPart.isIslandEscaped(targetIsl)) return false;

    // 2. Collect every variable in the same connected alias island.
    let inIsland: u8* = 0 as u8*;
    unsafe {
      inIsland = alloc(maxVars as usize) as u8*;
      for (let v = 0; v < maxVars; v += 1) {
        inIsland[v] = 0 as u8;
      }
      inIsland[targetVid] = 1 as u8;
      for (let v = 0; v < vmap.count; v += 1) {
        if (islPart.islandOfVar(heap, v) == targetIsl) {
          inIsland[v] = 1 as u8;
        }
      }
    }

    // 3. Verify via CFG post-transfer liveness that NO live alias in the island
    //    is read or written after the transfer point.
    let useSt = new TsIslandUseState(callNode, vmap, inIsland);
    this.scanPostTransferIslandUse(fnBody, useSt, 0);
    if (useSt.usedAfter != 0) return false;

    return true;
  }

  // ─── Octagon DBM `parFor` Disjointness Proof ───────────────────────────────

  findParConstBinding(bindings: TsParBinding?, ptr: usize, len: i32): TsParBinding? {
    let cur = bindings;
    while (cur != null) {
      if (bytesEq(cur.namePtr, cur.nameLen, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  findParLoopBound(bounds: TsParLoopBound?, ptr: usize, len: i32): TsParLoopBound? {
    let cur = bounds;
    while (cur != null) {
      if (bytesEq(cur.namePtr, cur.nameLen, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  evalConstIntExpr(expr: AstNode?, bindings: TsParBinding?, depth: i32): TsParBinding? {
    let e = unwrapCastExpr(expr);
    if (e == null || depth > 16) return null;
    if (e.kind == NodeKind.Int) {
      let v = astIntConst(e);
      if (v > (100000000 as i64) || v < (-100000000 as i64)) return null;
      return new TsParBinding(0 as usize, 0, 1, v as i32, null, null);
    }
    if (e.kind == NodeKind.Ident) {
      let b = this.findParConstBinding(bindings, e.namePtr, e.nameLen);
      if (b != null && b.isConst != 0) return b;
      return null;
    }
    if (e.kind == NodeKind.Unary && e.op == TK_MINUS) {
      let inner = this.evalConstIntExpr(e.left, bindings, depth + 1);
      if (inner == null) return null;
      return new TsParBinding(0 as usize, 0, 1, -inner.constVal, null, null);
    }
    if (e.kind == NodeKind.Unary && e.op == TK_PLUS) {
      return this.evalConstIntExpr(e.left, bindings, depth + 1);
    }
    if (e.kind == NodeKind.Binary) {
      let l = this.evalConstIntExpr(e.left, bindings, depth + 1);
      let r = this.evalConstIntExpr(e.right, bindings, depth + 1);
      if (l == null || r == null) return null;
      let lv = l.constVal as i64;
      let rv = r.constVal as i64;
      let res: i64 = 0 as i64;
      if (e.op == TK_PLUS) res = lv + rv;
      else if (e.op == TK_MINUS) res = lv - rv;
      else if (e.op == TK_STAR) res = lv * rv;
      else if (e.op == TK_SHL && rv >= (0 as i64) && rv < (24 as i64)) res = lv << rv;
      else return null;
      if (res > (100000000 as i64) || res < (-100000000 as i64)) return null;
      return new TsParBinding(0 as usize, 0, 1, res as i32, null, null);
    }
    return null;
  }

  extractAffineIndex(
    expr: AstNode?,
    idxPtr: usize,
    idxLen: i32,
    bindings: TsParBinding?,
    bounds: TsParLoopBound?,
    depth: i32
  ): AffineIndex? {
    let e = unwrapCastExpr(expr);
    if (e == null || depth > 24) return null;
    if (e.kind == NodeKind.Int) {
      let v = astIntConst(e);
      if (v > (100000000 as i64) || v < (-100000000 as i64)) return null;
      return new AffineIndex(0, v as i32);
    }
    if (e.kind == NodeKind.Ident) {
      if (bytesEq(e.namePtr, e.nameLen, idxPtr, idxLen)) {
        return new AffineIndex(1, 0);
      }
      // Prefer active inner loop bounds over initial constant bindings (e.g. `let j = 0; while (j < 4)`).
      let lb = this.findParLoopBound(bounds, e.namePtr, e.nameLen);
      if (lb != null) {
        let a = new AffineIndex(0, 0);
        a.setInner(1, lb.lo, lb.hi);
        return a;
      }
      let b = this.findParConstBinding(bindings, e.namePtr, e.nameLen);
      if (b != null) {
        if (b.isConst != 0) return new AffineIndex(0, b.constVal);
        let bAff = b.aff;
        if (bAff != null) {
          let copy = new AffineIndex(bAff.coeff, bAff.offset);
          if (bAff.hasInner) copy.setInner(bAff.innerCoeff, bAff.innerLo, bAff.innerHi);
          return copy;
        }
      }
      return null;
    }
    if (e.kind == NodeKind.Unary && e.op == TK_MINUS) {
      let inner = this.extractAffineIndex(e.left, idxPtr, idxLen, bindings, bounds, depth + 1);
      if (inner == null) return null;
      let neg = new AffineIndex(-inner.coeff, -inner.offset);
      if (inner.hasInner) neg.setInner(-inner.innerCoeff, inner.innerLo, inner.innerHi);
      return neg;
    }
    if (e.kind == NodeKind.Unary && e.op == TK_PLUS) {
      return this.extractAffineIndex(e.left, idxPtr, idxLen, bindings, bounds, depth + 1);
    }
    if (e.kind == NodeKind.Binary) {
      let la = this.extractAffineIndex(e.left, idxPtr, idxLen, bindings, bounds, depth + 1);
      let ra = this.extractAffineIndex(e.right, idxPtr, idxLen, bindings, bounds, depth + 1);
      if (la == null || ra == null) return null;
      if (e.op == TK_PLUS || e.op == TK_MINUS) {
        let sgn = 1 if e.op == TK_PLUS else -1;
        let out = new AffineIndex(la.coeff + sgn * ra.coeff, la.offset + sgn * ra.offset);
        if (la.hasInner && ra.hasInner) {
          // Conservative: only combine two inner terms if they cannot be safely represented as one.
          return null;
        } else if (la.hasInner) {
          out.setInner(la.innerCoeff, la.innerLo, la.innerHi);
        } else if (ra.hasInner) {
          out.setInner(sgn * ra.innerCoeff, ra.innerLo, ra.innerHi);
        }
        return out;
      }
      if (e.op == TK_STAR) {
        if (la.coeff == 0 && !la.hasInner) {
          let scale = la.offset;
          let out = new AffineIndex(scale * ra.coeff, scale * ra.offset);
          if (ra.hasInner) out.setInner(scale * ra.innerCoeff, ra.innerLo, ra.innerHi);
          return out;
        }
        if (ra.coeff == 0 && !ra.hasInner) {
          let scale = ra.offset;
          let out = new AffineIndex(scale * la.coeff, scale * la.offset);
          if (la.hasInner) out.setInner(scale * la.innerCoeff, la.innerLo, la.innerHi);
          return out;
        }
        return null;
      }
      if (e.op == TK_SHL) {
        if (ra.coeff == 0 && !ra.hasInner && ra.offset >= 0 && ra.offset < 24) {
          let scale = 1 << ra.offset;
          let out = new AffineIndex(scale * la.coeff, scale * la.offset);
          if (la.hasInner) out.setInner(scale * la.innerCoeff, la.innerLo, la.innerHi);
          return out;
        }
        return null;
      }
    }
    return null;
  }

  extractInnerWhileBound(cond: AstNode?, bindings: TsParBinding?, bounds: TsParLoopBound?): TsParLoopBound? {
    if (cond == null || cond.kind != NodeKind.Binary) return null;
    let l = unwrapCastExpr(cond.left);
    let r = unwrapCastExpr(cond.right);
    if (l == null || r == null) return null;
    if (l.kind == NodeKind.Ident && (cond.op == TK_LT || cond.op == TK_LTE)) {
      let hiC = this.evalConstIntExpr(r, bindings, 0);
      if (hiC == null) return null;
      let initB = this.findParConstBinding(bindings, l.namePtr, l.nameLen);
      let loVal = initB.constVal if (initB != null && initB.isConst != 0) else 0;
      let hiVal = hiC.constVal if cond.op == TK_LT else (hiC.constVal + 1);
      return new TsParLoopBound(l.namePtr, l.nameLen, loVal, hiVal, bounds);
    }
    if (r.kind == NodeKind.Ident && (cond.op == TK_GT || cond.op == TK_GTE)) {
      let hiC = this.evalConstIntExpr(l, bindings, 0);
      if (hiC == null) return null;
      let initB = this.findParConstBinding(bindings, r.namePtr, r.nameLen);
      let loVal = initB.constVal if (initB != null && initB.isConst != 0) else 0;
      let hiVal = hiC.constVal if cond.op == TK_GT else (hiC.constVal + 1);
      return new TsParLoopBound(r.namePtr, r.nameLen, loVal, hiVal, bounds);
    }
    return null;
  }

  collectParForWrites(
    node: AstNode?,
    idxPtr: usize,
    idxLen: i32,
    bindings: TsParBinding?,
    bounds: TsParLoopBound?,
    writes: TsParWriteEntry?,
    depth: i32
  ): TsParWriteEntry? {
    if (node == null || depth > 64) return writes;
    let k = node.kind;
    if (k == NodeKind.Block) {
      let curB = bindings;
      let curW = writes;
      let ch = node.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Let) {
          curW = this.collectParForWrites(ch.right, idxPtr, idxLen, curB, bounds, curW, depth + 1);
          let cv = this.evalConstIntExpr(ch.right, curB, 0);
          if (cv != null) {
            curB = new TsParBinding(ch.namePtr, ch.nameLen, 1, cv.constVal, null, curB);
          } else {
            let af = this.extractAffineIndex(ch.right, idxPtr, idxLen, curB, bounds, 0);
            if (af != null) {
              curB = new TsParBinding(ch.namePtr, ch.nameLen, 0, 0, af, curB);
            }
          }
        } else {
          curW = this.collectParForWrites(ch, idxPtr, idxLen, curB, bounds, curW, depth + 1);
        }
        ch = ch.next;
      }
      return curW;
    }
    if (k == NodeKind.While) {
      let innerBounds = this.extractInnerWhileBound(node.left, bindings, bounds);
      let effBounds = innerBounds if innerBounds != null else bounds;
      return this.collectParForWrites(node.right, idxPtr, idxLen, bindings, effBounds, writes, depth + 1);
    }
    if (k == NodeKind.For) {
      let curB = bindings;
      let fExtra = node.extra;
      if (fExtra != null && fExtra.kind == NodeKind.Let) {
        let cv = this.evalConstIntExpr(fExtra.right, curB, 0);
        if (cv != null) {
          curB = new TsParBinding(fExtra.namePtr, fExtra.nameLen, 1, cv.constVal, null, curB);
        }
      }
      let innerBounds = this.extractInnerWhileBound(node.left, curB, bounds);
      let effBounds = innerBounds if innerBounds != null else bounds;
      return this.collectParForWrites(node.firstChild, idxPtr, idxLen, curB, effBounds, writes, depth + 1);
    }
    if (k == NodeKind.ForIn) {
      let effBounds = bounds;
      let iter = node.left;
      if (iter != null && iter.kind == NodeKind.Range) {
        let loC = this.evalConstIntExpr(iter.left, bindings, 0);
        let hiC = this.evalConstIntExpr(iter.right, bindings, 0);
        if (loC != null && hiC != null && node.nameLen > 0) {
          effBounds = new TsParLoopBound(node.namePtr, node.nameLen, loC.constVal, hiC.constVal, bounds);
        }
      }
      return this.collectParForWrites(node.right, idxPtr, idxLen, bindings, effBounds, writes, depth + 1);
    }
    if (k == NodeKind.Assign && node.left != null) {
      let lhs = node.left;
      let lhsIdx = lhs.right;
      if (lhs.kind == NodeKind.Index && lhsIdx != null) {
        let baseKey = syncLockTargetKey(unwrapCastExpr(lhs.left));
        let aff = this.extractAffineIndex(lhsIdx, idxPtr, idxLen, bindings, bounds, 0);
        let curW = new TsParWriteEntry(lhs, lhsIdx, baseKey, aff, writes);
        return this.collectParForWrites(node.right, idxPtr, idxLen, bindings, bounds, curW, depth + 1);
      }
    }
    let curW = writes;
    curW = this.collectParForWrites(node.left, idxPtr, idxLen, bindings, bounds, curW, depth + 1);
    curW = this.collectParForWrites(node.right, idxPtr, idxLen, bindings, bounds, curW, depth + 1);
    curW = this.collectParForWrites(node.extra, idxPtr, idxLen, bindings, bounds, curW, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      curW = this.collectParForWrites(ch, idxPtr, idxLen, bindings, bounds, curW, depth + 1);
      ch = ch.next;
    }
    return curW;
  }

  checkParForWritesDisjoint(
    body: AstNode,
    idxPtr: usize,
    idxLen: i32,
    hasBounds: bool,
    lo: i32,
    hi: i32
  ): void {
    let writes = this.collectParForWrites(body, idxPtr, idxLen, null, null, null, 0);
    // 1. Self-disjointness for each write across distinct parallel iterations i != j.
    let w = writes;
    while (w != null) {
      let wAff = w.aff;
      if (wAff == null) {
        if (!this.exprMentionsIdent(w.idxExpr, idxPtr, idxLen, 0)) {
          diagErrorAtFileId(
            w.lhs.fileId,
            w.lhs.line,
            w.lhs.col,
            String.fromCString("data race in 'parFor': index write does not depend on parallel iteration variable" as usize)
          );
        } else {
          diagErrorAtFileId(
            w.lhs.fileId,
            w.lhs.line,
            w.lhs.col,
            String.fromCString("data race in 'parFor': cannot prove parallel index writes are disjoint" as usize)
          );
        }
      } else if (!proveSlicedIndicesDisjoint(wAff, wAff, hasBounds, lo, hi)) {
        if (wAff.coeff == 0) {
          diagErrorAtFileId(
            w.lhs.fileId,
            w.lhs.line,
            w.lhs.col,
            String.fromCString("data race in 'parFor': index write does not depend on parallel iteration variable" as usize)
          );
        } else {
          diagErrorAtFileId(
            w.lhs.fileId,
            w.lhs.line,
            w.lhs.col,
            String.fromCString("data race in 'parFor': overlapping index writes across parallel iterations" as usize)
          );
        }
      }
      w = w.next;
    }
    // 2. Pairwise disjointness across distinct writes to the same base array.
    let w1 = writes;
    while (w1 != null) {
      let w1Aff = w1.aff;
      if (w1Aff != null && w1.baseKey.len > 0) {
        let w2 = w1.next;
        while (w2 != null) {
          let w2Aff = w2.aff;
          if (w2Aff != null && w2.baseKey.len > 0 && w1.baseKey.equals(w2.baseKey)) {
            if (!proveSlicedIndicesDisjoint(w1Aff, w2Aff, hasBounds, lo, hi)) {
              diagErrorAtFileId(
                w1.lhs.fileId,
                w1.lhs.line,
                w1.lhs.col,
                String.fromCString("data race in 'parFor': overlapping index writes across parallel iterations" as usize)
              );
              break;
            }
          }
          w2 = w2.next;
        }
      }
      w1 = w1.next;
    }
  }

  checkParForDisjoint(callNode: AstNode): void {
    // `parFor(lo, hi, body)` — extract optional constant iteration bounds [lo, hi).
    let a0 = callNode.firstChild;
    let a1 = a0.next if a0 != null else null;
    let arg = a1.next if a1 != null else null;
    if (arg == null) return;

    let hasBounds = false;
    let lo = 0;
    let hi = 0;
    let loC = this.evalConstIntExpr(a0, null, 0);
    let hiC = this.evalConstIntExpr(a1, null, 0);
    if (loC != null && hiC != null) {
      hasBounds = true;
      lo = loC.constVal;
      hi = hiC.constVal;
    }

    if (arg.kind == NodeKind.Lambda && arg.firstChild != null && arg.right != null) {
      let idxParam = arg.firstChild;
      if (idxParam.kind == NodeKind.Param && idxParam.nameLen > 0) {
        this.checkParForWritesDisjoint(arg.right, idxParam.namePtr, idxParam.nameLen, hasBounds, lo, hi);
      }
      return;
    }
    // Closure-lifted case: `body` is an Ident referencing a closure struct or lifted fn.
    let targetFnNamePtr: usize = 0;
    let targetFnNameLen: i32 = 0;
    if (arg.kind == NodeKind.Ident && arg.nameLen > 0) {
      targetFnNamePtr = arg.namePtr;
      targetFnNameLen = arg.nameLen;
    } else if (arg.kind == NodeKind.RecordLit && arg.firstChild != null && arg.firstChild.right != null && arg.firstChild.right.kind == NodeKind.Ident) {
      targetFnNamePtr = arg.firstChild.right.namePtr;
      targetFnNameLen = arg.firstChild.right.nameLen;
    }
    if (targetFnNameLen <= 0) return;
    let fe = this.findFn(targetFnNamePtr, targetFnNameLen);
    if (fe != null) {
      let feBody = fe.decl.right;
      if (feBody != null) {
        let p = fe.decl.firstChild;
        // Lifted closures may prepend `__env: ...` before the loop index parameter.
        while (p != null && p.kind == NodeKind.Param && p.nameLen >= 5 && sliceEqLit(p.namePtr, 5, "__env" as u8*, 5)) {
          p = p.next;
        }
        if (p != null && p.kind == NodeKind.Param && p.nameLen > 0) {
          this.checkParForWritesDisjoint(feBody, p.namePtr, p.nameLen, hasBounds, lo, hi);
        }
      }
    }
  }

  exprMentionsIdent(expr: AstNode?, ptr: usize, len: i32, depth: i32): bool {
    if (expr == null || depth > 48) return false;
    if (expr.kind == NodeKind.Ident && expr.nameLen == len && bytesSliceEqual(expr.namePtr, len, ptr, len)) return true;
    if (this.exprMentionsIdent(expr.left, ptr, len, depth + 1)) return true;
    if (this.exprMentionsIdent(expr.right, ptr, len, depth + 1)) return true;
    if (this.exprMentionsIdent(expr.extra, ptr, len, depth + 1)) return true;
    let ch = expr.firstChild;
    while (ch != null) {
      if (this.exprMentionsIdent(ch, ptr, len, depth + 1)) return true;
      ch = ch.next;
    }
    return false;
  }

  checkBoundaryTransfer(fnDecl: AstNode?, callNode: AstNode, boundary: i32, valNode: AstNode, loopDepth: i32): void {
    // 1. Check Stack / Scratch / Region allocation provenance.
    let tier = this.exprStackTier(valNode);
    if (isStackScratchRegionTier(tier)) {
      emitStackEscapeError(valNode, boundary);
      return;
    }
    // 2. Check mutable class reference safety / uniqueness.
    let ty = this.inferTypeNameForExpr(fnDecl, valNode);
    if (ty.len > 0) {
      let te = this.findType(ty.ptr, ty.len);
      if (te != null && te.isClass != 0 && te.status == TS_UNSAFE_MUT) {
        if (fnDecl == null || !this.isUniqueOwnedMutableRef(fnDecl, callNode, valNode, loopDepth)) {
          emitMutableClassError(valNode, te);
        }
      }
    }
  }

  addCallEdge(caller: TsFnEntry, to: TsFnEntry): void {
    let e = caller.edges;
    while (e != null) {
      if (e.target == to) return;
      e = e.next;
    }
    caller.edges = new TsFnEdge(to, caller.edges);
  }

  findFnByNode(fnNode: AstNode): TsFnEntry? {
    let cur = this.fnsHead;
    while (cur != null) {
      if (cur.decl == fnNode) return cur;
      cur = cur.next;
    }
    return null;
  }

  markWorkerFn(fnEntry: TsFnEntry): void {
    if (fnEntry.isWorkerRoot == 0) {
      fnEntry.isWorkerRoot = 1;
      this.workerRootCount += 1;
    }
  }

  markCallbackArgAsWorker(arg: AstNode?): void {
    let e = unwrapCastExpr(arg);
    if (e == null) return;
    if (e.kind == NodeKind.Ident && e.nameLen > 0) {
      let w = this.findFn(e.namePtr, e.nameLen);
      if (w != null) this.markWorkerFn(w);
      return;
    }
    if (e.kind == NodeKind.RecordLit) {
      let prop = e.firstChild;
      while (prop != null) {
        let pv = unwrapCastExpr(prop.right);
        if (pv != null && pv.kind == NodeKind.Ident && pv.nameLen > 0) {
          let w = this.findFn(pv.namePtr, pv.nameLen);
          if (w != null) {
            this.markWorkerFn(w);
            return;
          }
        }
        prop = prop.next;
      }
    }
  }

  isSubtypeOf(sub: TsTypeEntry, basePtr: usize, baseLen: i32): bool {
    let curPtr = sub.baseNamePtr;
    let curLen = sub.baseNameLen;
    let steps = 0;
    while (curLen > 0 && steps < 32) {
      if (bytesEq(curPtr, curLen, basePtr, baseLen)) return true;
      let parent = this.findType(curPtr, curLen);
      if (parent == null) break;
      if (bytesEq(parent.baseNamePtr, parent.baseNameLen, curPtr, curLen)) break;
      curPtr = parent.baseNamePtr;
      curLen = parent.baseNameLen;
      steps += 1;
    }
    return false;
  }

  addVirtualCallEdges(caller: TsFnEntry, basePtr: usize, baseLen: i32, methodPtr: usize, methodLen: i32): void {
    // 1. Resolve upward through inheritance hierarchy from baseType.
    let curPtr = basePtr;
    let curLen = baseLen;
    let steps = 0;
    while (curLen > 0 && steps < 32) {
      let m = this.findFnMethod(curPtr, curLen, methodPtr, methodLen);
      if (m != null) {
        this.addCallEdge(caller, m);
        break;
      }
      let te = this.findType(curPtr, curLen);
      if (te == null || te.baseNameLen <= 0) break;
      if (bytesEq(te.baseNamePtr, te.baseNameLen, curPtr, curLen)) break;
      curPtr = te.baseNamePtr;
      curLen = te.baseNameLen;
      steps += 1;
    }
    // 2. Closed-world virtual dispatch: add edges to subclass overrides.
    let sub = this.subclassesHead;
    while (sub != null) {
      if (this.isSubtypeOf(sub, basePtr, baseLen)) {
        let ov = this.findFnMethod(sub.decl.namePtr, sub.decl.nameLen, methodPtr, methodLen);
        if (ov != null) this.addCallEdge(caller, ov);
      }
      sub = sub.subNext;
    }
  }

  checkCallAndBuildGraph(fnEntry: TsFnEntry?, node: AstNode, loopDepth: i32, inStd: bool): void {
    let cal = node.left;
    if (cal != null && cal.kind == NodeKind.Ident && !inStd && cal.nameLen >= 6) {
      let tailPtr = cal.namePtr + ((cal.nameLen - 6) as usize);
      if (sliceEqLit(tailPtr, 6, "parFor" as u8*, 6) || sliceEqLit(tailPtr, 6, "parMap" as u8*, 6)) {
        this.boundaryCount += 1;
        let a0 = node.firstChild;
        let a1 = a0.next if a0 != null else null;
        let a2 = a1.next if a1 != null else null;
        if (a2 != null) this.markCallbackArgAsWorker(a2);
        if (this.topologyOnly == 0) {
          this.checkParForDisjoint(node);
        }
      }
    }
    let fnDecl = fnEntry.decl if fnEntry != null else null;
    let callee = node.left;
    if (callee == null) return;

    if (callee.kind == NodeKind.Ident) {
      // `threadSpawn(worker, stackTop, arg)`
      if (nodeEqLit(callee, "threadSpawn" as u8*, 11)) {
        this.boundaryCount += 1;
        let a0 = node.firstChild;
        let a1 = a0.next if a0 != null else null;
        let a2 = a1.next if a1 != null else null;
        if (a0 != null) {
          this.markCallbackArgAsWorker(a0);
        }
        if (this.topologyOnly == 0 && a2 != null) {
          this.checkBoundaryTransfer(fnDecl, node, BOUNDARY_SPAWN, a2, loopDepth);
        }
        return;
      }

      // Lowered `Channel__*__send(ch, val)` / `SpscRing__*__tryPush(ring, val)`
      if (!inStd) {
        let loweredKind = matchLoweredChannelSend(callee.namePtr, callee.nameLen);
        if (loweredKind != 0) {
          this.boundaryCount += 1;
          if (this.topologyOnly == 0) {
            let a0 = node.firstChild;
            let a1 = a0.next if a0 != null else null;
            if (a1 != null) {
              this.checkBoundaryTransfer(fnDecl, node, loweredKind, a1, loopDepth);
            }
          }
        }
      }

      if (fnEntry != null) {
        let target = this.findFn(callee.namePtr, callee.nameLen);
        if (target != null) this.addCallEdge(fnEntry, target);
      }
      return;
    }

    if (callee.kind == NodeKind.Member && callee.left != null) {
      let base = callee.left;
      let baseTy = this.inferTypeNameForExpr(fnDecl, base);
      let effBasePtr = baseTy.ptr;
      let effBaseLen = baseTy.len;
      if (effBaseLen <= 0 && base.kind == NodeKind.Ident) {
        effBasePtr = base.namePtr;
        effBaseLen = base.nameLen;
      }
      if (!inStd) {
        if (baseTy.len > 0) {
          if (nodeEqLit(callee, "send" as u8*, 4) && isChannelTypeName(baseTy.ptr, baseTy.len)) {
            this.boundaryCount += 1;
            if (this.topologyOnly == 0) {
              let v = node.firstChild;
              if (v != null) {
                this.checkBoundaryTransfer(fnDecl, node, BOUNDARY_CHANNEL, v, loopDepth);
              }
            }
          } else if (nodeEqLit(callee, "tryPush" as u8*, 7) && isSpscRingTypeName(baseTy.ptr, baseTy.len)) {
            this.boundaryCount += 1;
            if (this.topologyOnly == 0) {
              let v = node.firstChild;
              if (v != null) {
                this.checkBoundaryTransfer(fnDecl, node, BOUNDARY_SPSC, v, loopDepth);
              }
            }
          }
        }
        if (effBaseLen > 0) {
          let isPoolCall = isPoolOrExecutorTypeName(effBasePtr, effBaseLen) && (
            nodeEqLit(callee, "submit" as u8*, 6) ||
            nodeEqLit(callee, "submitClosure" as u8*, 13) ||
            nodeEqLit(callee, "spawn" as u8*, 5) ||
            nodeEqLit(callee, "spawnValue" as u8*, 10)
          );
          if (isPoolCall) {
            this.boundaryCount += 1;
            let pa = node.firstChild;
            while (pa != null) {
              this.markCallbackArgAsWorker(pa);
              pa = pa.next;
            }
            if (this.topologyOnly == 0) {
              let p0 = node.firstChild;
              let p1 = p0.next if p0 != null else null;
              if (p1 != null) {
                this.checkBoundaryTransfer(fnDecl, node, BOUNDARY_SPAWN, p1, loopDepth);
              }
            }
          } else if (isHttpServerTypeName(effBasePtr, effBaseLen) && nodeEqLit(callee, "servePool" as u8*, 9)) {
            this.boundaryCount += 1;
            let ha = node.firstChild;
            let hi = 0;
            while (ha != null && hi < 2) {
              ha = ha.next;
              hi += 1;
            }
            if (ha != null) this.markCallbackArgAsWorker(ha);
          }
        }
      }
      if (fnEntry != null && effBaseLen > 0) {
        this.addVirtualCallEdges(fnEntry, effBasePtr, effBaseLen, callee.namePtr, callee.nameLen);
      }
    }
  }

  scanBoundariesInNode(fnEntry: TsFnEntry?, node: AstNode?, loopDepth: i32, inStd: bool, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let k = node.kind;
    if (
      k == NodeKind.Int ||
      k == NodeKind.Float ||
      k == NodeKind.Bool ||
      k == NodeKind.Str ||
      k == NodeKind.Ident ||
      k == NodeKind.Null ||
      k == NodeKind.Break ||
      k == NodeKind.Continue ||
      k == NodeKind.TypeNamed ||
      k == NodeKind.Param
    ) {
      return;
    }
    let fnDecl = fnEntry.decl if fnEntry != null else null;
    let savedLocals = this.localsHead;
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        this.scanBoundariesInNode(fnEntry, ch, loopDepth, inStd, depth + 1);
        ch = ch.next;
      }
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.While) {
      if (node.left != null) this.scanBoundariesInNode(fnEntry, node.left, loopDepth, inStd, depth + 1);
      if (node.right != null) this.scanBoundariesInNode(fnEntry, node.right, loopDepth + 1, inStd, depth + 1);
      return;
    }
    if (k == NodeKind.For) {
      if (node.extra != null) this.scanBoundariesInNode(fnEntry, node.extra, loopDepth, inStd, depth + 1);
      if (node.left != null) this.scanBoundariesInNode(fnEntry, node.left, loopDepth + 1, inStd, depth + 1);
      if (node.firstChild != null) this.scanBoundariesInNode(fnEntry, node.firstChild, loopDepth + 1, inStd, depth + 1);
      if (node.right != null) this.scanBoundariesInNode(fnEntry, node.right, loopDepth + 1, inStd, depth + 1);
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.ForIn) {
      if (node.left != null) this.scanBoundariesInNode(fnEntry, node.left, loopDepth, inStd, depth + 1);
      if (node.right != null) this.scanBoundariesInNode(fnEntry, node.right, loopDepth + 1, inStd, depth + 1);
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.Let) {
      if (node.right != null) this.scanBoundariesInNode(fnEntry, node.right, loopDepth, inStd, depth + 1);
      let tn = this.inferLetTypeName(fnDecl, node) if fnDecl != null else new StrippedName(0, 0);
      let st = this.exprStackTier(node.right);
      let fresh = this.exprIsFreshAlloc(node.right);
      this.pushLocal(node.namePtr, node.nameLen, tn.ptr, tn.len, 0, st, fresh, loopDepth);
      return;
    }
    if (k == NodeKind.NewExpr) {
      let nTy = node.typeNode;
      if (nTy != null && nTy.kind == NodeKind.TypeNamed) {
        if (fnEntry != null) {
          let ctor = this.findFnMethod(nTy.namePtr, nTy.nameLen, "constructor" as u8*, 11);
          if (ctor != null) this.addCallEdge(fnEntry, ctor);
        }
        let firstArg = node.firstChild;
        if (!inStd && isWorkerPoolTypeName(nTy.namePtr, nTy.nameLen) && firstArg != null) {
          this.markCallbackArgAsWorker(firstArg);
        }
      }
    } else if (k == NodeKind.Call) {
      this.checkCallAndBuildGraph(fnEntry, node, loopDepth, inStd);
    }
    if (node.left != null) this.scanBoundariesInNode(fnEntry, node.left, loopDepth, inStd, depth + 1);
    if (node.right != null) this.scanBoundariesInNode(fnEntry, node.right, loopDepth, inStd, depth + 1);
    if (node.extra != null) this.scanBoundariesInNode(fnEntry, node.extra, loopDepth, inStd, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanBoundariesInNode(fnEntry, ch, loopDepth, inStd, depth + 1);
      ch = ch.next;
    }
  }

  checkBoundariesAndBuildGraph(): void {
    let fe = this.fnsHead;
    while (fe != null) {
      let fnDecl = fe.decl;
      if (fnHasInterruptAnnotation(fnDecl)) {
        if (fe.isIsrRoot == 0) {
          fe.isIsrRoot = 1;
          this.isrRootCount += 1;
        }
      }
      this.localsHead = null;
      this.currentFnNamePtr = fnDecl.namePtr;
      this.currentFnNameLen = fnDecl.nameLen;
      this.pushFnParams(fnDecl);
      let inStd = isStdlibFileId(fnDecl.fileId);
      if (fnDecl.right != null) {
        this.scanBoundariesInNode(fe, fnDecl.right, 0, inStd, 0);
      }
      fe = fe.next;
    }

    // Also scan top-level GlobalLet initializers and ExprStmts for concurrency roots.
    let decl = this.prog.firstChild;
    while (decl != null) {
      let inStd = isStdlibFileId(decl.fileId);
      if (decl.kind == NodeKind.GlobalLet && decl.right != null) {
        this.localsHead = null;
        this.scanBoundariesInNode(null, decl.right, 0, inStd, 0);
      } else if (decl.kind == NodeKind.ExprStmt && decl.left != null) {
        this.localsHead = null;
        this.scanBoundariesInNode(null, decl.left, 0, inStd, 0);
      }
      decl = decl.next;
    }
  }

  propagateWorkerReachability(): void {
    if (this.workerRootCount <= 0) return;
    let changed = true;
    let fe = this.fnsHead;
    while (fe != null) {
      if (fe.isWorkerRoot != 0) fe.reachableFromWorker = 1;
      fe = fe.next;
    }
    while (changed) {
      changed = false;
      fe = this.fnsHead;
      while (fe != null) {
        if (fe.reachableFromWorker != 0) {
          let edge = fe.edges;
          while (edge != null) {
            if (edge.target.reachableFromWorker == 0) {
              edge.target.reachableFromWorker = 1;
              changed = true;
            }
            edge = edge.next;
          }
        }
        fe = fe.next;
      }
    }
  }

  propagateIsrReachability(): void {
    if (this.isrRootCount <= 0) return;
    let changed = true;
    let fe = this.fnsHead;
    while (fe != null) {
      if (fe.isIsrRoot != 0) fe.reachableFromIsr = 1;
      fe = fe.next;
    }
    while (changed) {
      changed = false;
      fe = this.fnsHead;
      while (fe != null) {
        if (fe.reachableFromIsr != 0) {
          let edge = fe.edges;
          while (edge != null) {
            if (edge.target.reachableFromIsr == 0) {
              edge.target.reachableFromIsr = 1;
              changed = true;
            }
            edge = edge.next;
          }
        }
        fe = fe.next;
      }
    }
  }

  markTypeNodeReachable(tyNode: AstNode?, wFlag: i32, iFlag: i32): void {
    let ut = unwrapOptArrayTypeNode(tyNode);
    if (ut == null || ut.kind != NodeKind.TypeNamed || ut.nameLen <= 0) return;
    let te = this.findType(ut.namePtr, ut.nameLen);
    if (te != null) {
      if (wFlag != 0) te.reachableFromWorker = 1;
      if (iFlag != 0) te.reachableFromIsr = 1;
    }
  }

  scanTypesInNode(node: AstNode?, wFlag: i32, iFlag: i32, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.Let) {
      this.markTypeNodeReachable(node.typeNode, wFlag, iFlag);
    } else if (k == NodeKind.NewExpr) {
      this.markTypeNodeReachable(node.typeNode, wFlag, iFlag);
    } else if (k == NodeKind.RecordLit) {
      if (node.left != null && node.left.kind == NodeKind.Ident && node.left.nameLen > 0) {
        let te = this.findType(node.left.namePtr, node.left.nameLen);
        if (te != null) {
          if (wFlag != 0) te.reachableFromWorker = 1;
          if (iFlag != 0) te.reachableFromIsr = 1;
        }
      } else if (node.nameLen > 0) {
        let te = this.findType(node.namePtr, node.nameLen);
        if (te != null) {
          if (wFlag != 0) te.reachableFromWorker = 1;
          if (iFlag != 0) te.reachableFromIsr = 1;
        }
      }
    }
    this.scanTypesInNode(node.left, wFlag, iFlag, depth + 1);
    this.scanTypesInNode(node.right, wFlag, iFlag, depth + 1);
    this.scanTypesInNode(node.extra, wFlag, iFlag, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanTypesInNode(ch, wFlag, iFlag, depth + 1);
      ch = ch.next;
    }
  }

  propagateTypeReachability(): void {
    if (this.workerRootCount <= 0 && this.isrRootCount <= 0) return;
    let fe = this.fnsHead;
    while (fe != null) {
      let wf = fe.reachableFromWorker;
      let irf = fe.reachableFromIsr;
      if (wf != 0 || irf != 0) {
        let p = fe.decl.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param) {
            this.markTypeNodeReachable(p.typeNode, wf, irf);
          }
          p = p.next;
        }
        this.markTypeNodeReachable(fe.decl.extra, wf, irf);
        if (fe.decl.right != null) {
          this.scanTypesInNode(fe.decl.right, wf, irf, 0);
        }
      }
      fe = fe.next;
    }

    let changed = true;
    let round = 0;
    while (changed && round < 64) {
      changed = false;
      round += 1;
      let te = this.typesHead;
      while (te != null) {
        let wf = te.reachableFromWorker;
        let irf = te.reachableFromIsr;
        if (wf != 0 || irf != 0) {
          let f = te.decl.firstChild;
          while (f != null) {
            if (f.kind == NodeKind.Field) {
              let ut = unwrapOptArrayTypeNode(f.typeNode);
              if (ut != null && ut.kind == NodeKind.TypeNamed && ut.nameLen > 0) {
                let ft = this.findType(ut.namePtr, ut.nameLen);
                if (ft != null) {
                  if (wf != 0 && ft.reachableFromWorker == 0) {
                    ft.reachableFromWorker = 1;
                    changed = true;
                  }
                  if (irf != 0 && ft.reachableFromIsr == 0) {
                    ft.reachableFromIsr = 1;
                    changed = true;
                  }
                }
              }
            }
            f = f.next;
          }
        }
        te = te.next;
      }
    }
  }

  hasReportedGlobal(fe: TsFnEntry, ge: TsGlobalEntry): bool {
    let cur = fe.reportedGlobals;
    while (cur != null) {
      if (cur.glob == ge) return true;
      cur = cur.next;
    }
    return false;
  }

  markReportedGlobal(fe: TsFnEntry, ge: TsGlobalEntry): void {
    fe.reportedGlobals = new TsReportedGlobal(ge, fe.reportedGlobals);
  }

  isGlobalWriteGuarded(ge: TsGlobalEntry, targetIdent: AstNode): bool {
    let held = this.heldSyncLocks;
    if (held == null) return false;
    let rawName = targetIdent.nameView();
    let stripped = stripModuleMangle(ge.decl.namePtr, ge.decl.nameLen);
    let strippedView = String.new(stripped.ptr, stripped.len as isize);
    let fullView = ge.decl.nameView();
    if (lockListContains(held, rawName) || lockListContains(held, strippedView) || lockListContains(held, fullView)) {
      return true;
    }
    if (ge.sawSyncWrite == 0) {
      ge.sawSyncWrite = 1;
      ge.guardLocks = cloneLockList(held);
      return true;
    }
    ge.guardLocks = intersectLockLists(ge.guardLocks, held);
    return ge.guardLocks != null;
  }

  scanGlobalWritesInNode(fe: TsFnEntry, node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let savedLocals = this.localsHead;
    let k = node.kind;
    if (k == NodeKind.SyncStmt) {
      let savedLocks = this.heldSyncLocks;
      let t = node.firstChild;
      while (t != null) {
        let key = syncLockTargetKey(t);
        if (key.len > 0) {
          this.heldSyncLocks = new LockHeldNode(key, this.heldSyncLocks);
        }
        t = t.next;
      }
      this.scanGlobalWritesInNode(fe, node.right, depth + 1);
      this.heldSyncLocks = savedLocks;
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        this.scanGlobalWritesInNode(fe, ch, depth + 1);
        ch = ch.next;
      }
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.Let) {
      this.scanGlobalWritesInNode(fe, node.right, depth + 1);
      this.pushLocal(node.namePtr, node.nameLen, 0, 0, 0, 0, 0, 0);
      return;
    }
    if (k == NodeKind.Assign) {
      let lhs = node.left;
      let targetIdent: AstNode? = null;
      if (lhs != null && lhs.kind == NodeKind.Ident) {
        targetIdent = lhs;
      } else if (lhs != null && lhs.kind == NodeKind.Member) {
        targetIdent = memberRootIdent(lhs);
      }
      if (lhs != null && targetIdent != null && this.findLocal(targetIdent.namePtr, targetIdent.nameLen) == null) {
        let g = this.findGlobal(targetIdent.namePtr, targetIdent.nameLen);
        if (g != null && g.skip == 0 && g.isFrozen == 0 && !this.isGlobalWriteGuarded(g, targetIdent) && !this.hasReportedGlobal(fe, g)) {
          this.markReportedGlobal(fe, g);
          emitGlobalRaceError(lhs, g.decl.namePtr, g.decl.nameLen);
        }
      }
      this.scanGlobalWritesInNode(fe, node.left, depth + 1);
      this.scanGlobalWritesInNode(fe, node.right, depth + 1);
      return;
    }
    this.scanGlobalWritesInNode(fe, node.left, depth + 1);
    this.scanGlobalWritesInNode(fe, node.right, depth + 1);
    this.scanGlobalWritesInNode(fe, node.extra, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanGlobalWritesInNode(fe, ch, depth + 1);
      ch = ch.next;
    }
    if (k == NodeKind.For || k == NodeKind.ForIn) {
      this.localsHead = savedLocals;
    }
  }

  checkConcurrentGlobalWrites(): void {
    if (this.workerRootCount <= 0) return;
    let fe = this.fnsHead;
    while (fe != null) {
      if (fe.reachableFromWorker != 0 && !isStdlibFileId(fe.decl.fileId) && fe.decl.right != null) {
        this.localsHead = null;
        this.pushFnParams(fe.decl);
        this.scanGlobalWritesInNode(fe, fe.decl.right, 0);
      }
      fe = fe.next;
    }
  }

  // ─── Post-Init Freeze (`TS_FROZEN`) Inference ─────────────────────────────

  propagateTransitiveMutations(): void {
    let changed = true;
    let round = 0;
    while (changed && round < 64) {
      changed = false;
      round += 1;
      let fe = this.fnsHead;
      while (fe != null) {
        let edge = fe.edges;
        while (edge != null) {
          let tgt = edge.target;
          let tm = tgt.mutatedTypes;
          while (tm != null) {
            if (this.addFnMutatedType(fe, tm.ty)) changed = true;
            tm = tm.next;
          }
          let gm = tgt.mutatedGlobals;
          while (gm != null) {
            if (this.addFnMutatedGlobal(fe, gm.glob)) changed = true;
            gm = gm.next;
          }
          edge = edge.next;
        }
        fe = fe.next;
      }
    }
  }

  markFnMutatedConcurrent(fe: TsFnEntry): void {
    let tm = fe.mutatedTypes;
    while (tm != null) {
      tm.ty.concurrentMutated = 1;
      tm = tm.next;
    }
    let gm = fe.mutatedGlobals;
    while (gm != null) {
      gm.glob.concurrentMutated = 1;
      gm = gm.next;
    }
  }

  isConcurrencyLaunchOrSendCall(fnDecl: AstNode?, node: AstNode, inStd: bool): bool {
    if (inStd || node.kind != NodeKind.Call || node.left == null) return false;
    let cal = node.left;
    if (cal.kind == NodeKind.Ident) {
      if (nodeEqLit(cal, "threadSpawn" as u8*, 11)) return true;
      if (matchLoweredChannelSend(cal.namePtr, cal.nameLen) != 0) return true;
      if (cal.nameLen >= 6) {
        let tailPtr = cal.namePtr + ((cal.nameLen - 6) as usize);
        if (sliceEqLit(tailPtr, 6, "parFor" as u8*, 6) || sliceEqLit(tailPtr, 6, "parMap" as u8*, 6)) {
          return true;
        }
      }
      return false;
    }
    if (cal.kind == NodeKind.Member) {
      let calLeft = cal.left;
      if (calLeft != null) {
        let baseTy = this.inferTypeNameForExpr(fnDecl, calLeft);
        let effPtr = baseTy.ptr;
        let effLen = baseTy.len;
        if (effLen <= 0 && calLeft.kind == NodeKind.Ident) {
          effPtr = calLeft.namePtr;
          effLen = calLeft.nameLen;
        }
      if (baseTy.len > 0) {
        if (nodeEqLit(cal, "send" as u8*, 4) && isChannelTypeName(baseTy.ptr, baseTy.len)) return true;
        if (nodeEqLit(cal, "tryPush" as u8*, 7) && isSpscRingTypeName(baseTy.ptr, baseTy.len)) return true;
      }
      if (effLen > 0) {
        if (isPoolOrExecutorTypeName(effPtr, effLen) && (
          nodeEqLit(cal, "submit" as u8*, 6) ||
          nodeEqLit(cal, "submitClosure" as u8*, 13) ||
          nodeEqLit(cal, "spawn" as u8*, 5) ||
          nodeEqLit(cal, "spawnValue" as u8*, 10)
        )) return true;
        if (isHttpServerTypeName(effPtr, effLen) && nodeEqLit(cal, "servePool" as u8*, 9)) return true;
      }
      }
    }
    return false;
  }

  markAssignTargetConcurrentMut(fnDecl: AstNode?, lhs: AstNode): void {
    if (lhs.kind == NodeKind.Member && lhs.left != null) {
      let baseTy = this.inferTypeNameForExpr(fnDecl, lhs.left);
      if (baseTy.len > 0) {
        let te = this.findType(baseTy.ptr, baseTy.len);
        if (te != null && te.isClass != 0 && te.isSyncPrim == 0 && te.hasMarker == 0) {
          te.concurrentMutated = 1;
        }
      }
      let root = memberRootIdent(lhs);
      if (root != null && this.findLocal(root.namePtr, root.nameLen) == null) {
        let g = this.findGlobal(root.namePtr, root.nameLen);
        if (g != null && g.skip == 0) g.concurrentMutated = 1;
      }
      return;
    }
    if (lhs.kind == NodeKind.Index && lhs.left != null) {
      let base = unwrapCastExpr(lhs.left);
      if (base != null && base.kind == NodeKind.Member && base.left != null) {
        let baseTy = this.inferTypeNameForExpr(fnDecl, base.left);
        if (baseTy.len > 0) {
          let te = this.findType(baseTy.ptr, baseTy.len);
          if (te != null && te.isClass != 0 && te.isSyncPrim == 0 && te.hasMarker == 0) {
            te.concurrentMutated = 1;
          }
        }
      }
      let root: AstNode? = null;
      if (base != null && base.kind == NodeKind.Ident) root = base;
      else if (base != null && base.kind == NodeKind.Member) root = memberRootIdent(base);
      if (root != null && this.findLocal(root.namePtr, root.nameLen) == null) {
        let g = this.findGlobal(root.namePtr, root.nameLen);
        if (g != null && g.skip == 0) g.concurrentMutated = 1;
      }
      return;
    }
    if (lhs.kind == NodeKind.Ident && this.findLocal(lhs.namePtr, lhs.nameLen) == null) {
      let g = this.findGlobal(lhs.namePtr, lhs.nameLen);
      if (g != null && g.skip == 0) g.concurrentMutated = 1;
    }
  }

  markCallConcurrentMut(fnDecl: AstNode?, callNode: AstNode): void {
    let cal = callNode.left;
    if (cal == null) return;
    if (cal.kind == NodeKind.Ident) {
      let target = this.findFn(cal.namePtr, cal.nameLen);
      if (target != null) this.markFnMutatedConcurrent(target);
      return;
    }
    if (cal.kind == NodeKind.Member && cal.left != null) {
      let baseTy = this.inferTypeNameForExpr(fnDecl, cal.left);
      if (baseTy.len > 0) {
        let m = this.findFnMethod(baseTy.ptr, baseTy.len, cal.namePtr, cal.nameLen);
        if (m != null) this.markFnMutatedConcurrent(m);
      }
    }
  }

  scanPostLaunchMutations(fnDecl: AstNode?, node: AstNode?, launchedIn: i32, inStd: bool, depth: i32): i32 {
    if (node == null || depth > MAX_SCAN_DEPTH) return launchedIn;
    let launched = launchedIn;
    let savedLocals = this.localsHead;
    let k = node.kind;
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        launched = this.scanPostLaunchMutations(fnDecl, ch, launched, inStd, depth + 1);
        ch = ch.next;
      }
      this.localsHead = savedLocals;
      return launched;
    }
    if (k == NodeKind.Let) {
      launched = this.scanPostLaunchMutations(fnDecl, node.right, launched, inStd, depth + 1);
      if (fnDecl != null) {
        let tn = this.inferLetTypeName(fnDecl, node);
        this.pushLocal(node.namePtr, node.nameLen, tn.ptr, tn.len, 0, 0, 0, 0);
      }
      return launched;
    }
    if (k == NodeKind.If) {
      launched = this.scanPostLaunchMutations(fnDecl, node.left, launched, inStd, depth + 1);
      let before = launched;
      let afterThen = this.scanPostLaunchMutations(fnDecl, node.right, before, inStd, depth + 1);
      let afterElse = this.scanPostLaunchMutations(fnDecl, node.extra, before, inStd, depth + 1);
      return 1 if (afterThen != 0 || afterElse != 0) else 0;
    }
    if (k == NodeKind.While) {
      launched = this.scanPostLaunchMutations(fnDecl, node.left, launched, inStd, depth + 1);
      let before = launched;
      launched = this.scanPostLaunchMutations(fnDecl, node.right, launched, inStd, depth + 1);
      if (before == 0 && launched != 0) {
        // Loop body launches/sends: subsequent iterations execute concurrently with earlier ones.
        this.scanPostLaunchMutations(fnDecl, node.left, 1, inStd, depth + 1);
        this.scanPostLaunchMutations(fnDecl, node.right, 1, inStd, depth + 1);
      }
      return launched;
    }
    if (k == NodeKind.For) {
      launched = this.scanPostLaunchMutations(fnDecl, node.extra, launched, inStd, depth + 1);
      launched = this.scanPostLaunchMutations(fnDecl, node.left, launched, inStd, depth + 1);
      let before = launched;
      launched = this.scanPostLaunchMutations(fnDecl, node.firstChild, launched, inStd, depth + 1);
      launched = this.scanPostLaunchMutations(fnDecl, node.right, launched, inStd, depth + 1);
      if (before == 0 && launched != 0) {
        this.scanPostLaunchMutations(fnDecl, node.left, 1, inStd, depth + 1);
        this.scanPostLaunchMutations(fnDecl, node.firstChild, 1, inStd, depth + 1);
        this.scanPostLaunchMutations(fnDecl, node.right, 1, inStd, depth + 1);
      }
      this.localsHead = savedLocals;
      return launched;
    }
    if (k == NodeKind.ForIn) {
      launched = this.scanPostLaunchMutations(fnDecl, node.left, launched, inStd, depth + 1);
      let before = launched;
      launched = this.scanPostLaunchMutations(fnDecl, node.right, launched, inStd, depth + 1);
      if (before == 0 && launched != 0) {
        this.scanPostLaunchMutations(fnDecl, node.right, 1, inStd, depth + 1);
      }
      this.localsHead = savedLocals;
      return launched;
    }
    if (k == NodeKind.Assign) {
      launched = this.scanPostLaunchMutations(fnDecl, node.right, launched, inStd, depth + 1);
      if (launched != 0 && node.left != null) {
        this.markAssignTargetConcurrentMut(fnDecl, node.left);
      }
      launched = this.scanPostLaunchMutations(fnDecl, node.left, launched, inStd, depth + 1);
      return launched;
    }
    if (k == NodeKind.Call) {
      // Check `parFor`/`parMap` inline lambda body as a concurrent phase directly.
      if (!inStd && node.left != null && node.left.kind == NodeKind.Ident && node.left.nameLen >= 6) {
        let tailPtr = node.left.namePtr + ((node.left.nameLen - 6) as usize);
        if (sliceEqLit(tailPtr, 6, "parFor" as u8*, 6) || sliceEqLit(tailPtr, 6, "parMap" as u8*, 6)) {
          let a0 = node.firstChild;
          let a1 = a0.next if a0 != null else null;
          let a2 = a1.next if a1 != null else null;
          if (a2 != null && a2.kind == NodeKind.Lambda && a2.right != null) {
            this.scanPostLaunchMutations(fnDecl, a2.right, 1, inStd, depth + 1);
          }
        }
      }
      if (launched != 0) {
        this.markCallConcurrentMut(fnDecl, node);
      }
      launched = this.scanPostLaunchMutations(fnDecl, node.left, launched, inStd, depth + 1);
      let arg = node.firstChild;
      while (arg != null) {
        launched = this.scanPostLaunchMutations(fnDecl, arg, launched, inStd, depth + 1);
        arg = arg.next;
      }
      if (this.isConcurrencyLaunchOrSendCall(fnDecl, node, inStd)) {
        launched = 1;
      }
      return launched;
    }
    launched = this.scanPostLaunchMutations(fnDecl, node.left, launched, inStd, depth + 1);
    launched = this.scanPostLaunchMutations(fnDecl, node.right, launched, inStd, depth + 1);
    launched = this.scanPostLaunchMutations(fnDecl, node.extra, launched, inStd, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      launched = this.scanPostLaunchMutations(fnDecl, ch, launched, inStd, depth + 1);
      ch = ch.next;
    }
    return launched;
  }

  computePostInitFreeze(): void {
    // 1. Any type/global mutated inside a worker- or ISR-reachable function is NOT frozen.
    let fe = this.fnsHead;
    while (fe != null) {
      if (fe.reachableFromWorker != 0 || fe.reachableFromIsr != 0) {
        this.markFnMutatedConcurrent(fe);
      }
      fe = fe.next;
    }
    // 2. Any type/global mutated after a concurrency launch/send point (or inside a `parFor`
    //    body or a loop containing a launch/send) is NOT frozen.
    fe = this.fnsHead;
    while (fe != null) {
      let inStd = isStdlibFileId(fe.decl.fileId);
      if (!inStd && fe.decl.right != null) {
        this.localsHead = null;
        this.pushFnParams(fe.decl);
        this.scanPostLaunchMutations(fe.decl, fe.decl.right, 0, inStd, 0);
      }
      fe = fe.next;
    }
    let decl = this.prog.firstChild;
    while (decl != null) {
      let inStd = isStdlibFileId(decl.fileId);
      if (!inStd && decl.kind == NodeKind.ExprStmt && decl.left != null) {
        this.localsHead = null;
        this.scanPostLaunchMutations(null, decl.left, 0, inStd, 0);
      }
      decl = decl.next;
    }
  }
}

class LockHeldNode {
  name: String;
  next: LockHeldNode?;
  constructor(name: String, next: LockHeldNode?) {
    this.name = name;
    this.next = next;
  }
}

class LockOrderEdge {
  fromName: String;
  toName: String;
  node: AstNode;
  next: LockOrderEdge?;
  constructor(fromName: String, toName: String, node: AstNode, next: LockOrderEdge?) {
    this.fromName = fromName;
    this.toName = toName;
    this.node = node;
    this.next = next;
  }
}

class LockOrderGraph {
  edges: LockOrderEdge?;
  constructor() {
    this.edges = null;
  }

  hasEdge(fromName: String, toName: String): bool {
    let cur = this.edges;
    while (cur != null) {
      if (cur.fromName.equals(fromName) && cur.toName.equals(toName)) return true;
      cur = cur.next;
    }
    return false;
  }

  addEdge(fromName: String, toName: String, node: AstNode): void {
    if (fromName.equals(toName) || this.hasEdge(fromName, toName)) return;
    this.edges = new LockOrderEdge(fromName, toName, node, this.edges);
  }

  canReach(start: String, target: String, depth: i32): bool {
    if (depth > 16) return false;
    let cur = this.edges;
    while (cur != null) {
      if (cur.fromName.equals(start)) {
        if (cur.toName.equals(target)) return true;
        if (this.canReach(cur.toName, target, depth + 1)) return true;
      }
      cur = cur.next;
    }
    return false;
  }
}

function lockListContains(head: LockHeldNode?, name: String): bool {
  let cur = head;
  while (cur != null) {
    if (cur.name.equals(name)) return true;
    cur = cur.next;
  }
  return false;
}

function cloneLockList(head: LockHeldNode?): LockHeldNode? {
  let out: LockHeldNode? = null;
  let cur = head;
  while (cur != null) {
    out = new LockHeldNode(cur.name, out);
    cur = cur.next;
  }
  return out;
}

function intersectLockLists(a: LockHeldNode?, b: LockHeldNode?): LockHeldNode? {
  let out: LockHeldNode? = null;
  let cur = a;
  while (cur != null) {
    if (lockListContains(b, cur.name)) {
      out = new LockHeldNode(cur.name, out);
    }
    cur = cur.next;
  }
  return out;
}

function syncLockTargetKey(expr: AstNode?): String {
  if (expr == null) return String.new(0, 0);
  if (expr.kind == NodeKind.Ident && expr.nameLen > 0) {
    return expr.nameView();
  }
  if (expr.kind == NodeKind.Member) {
    let mb = new ByteBuffer(64);
    let root = expr.left;
    if (root != null) {
      let rk = syncLockTargetKey(root);
      if (rk.len > 0) {
        mb.writeView(rk);
        mb.writeByte('.' as u8);
      }
    }
    mb.writeView(expr.nameView());
    return mb.toView();
  }
  return String.new(0, 0);
}

function removeHeldLock(head: LockHeldNode?, name: String): LockHeldNode? {
  if (head == null) return null;
  if (head.name.equals(name)) return head.next;
  head.next = removeHeldLock(head.next, name);
  return head;
}

function scanLockOrderStmt(st: AstNode?, held: LockHeldNode?, g: LockOrderGraph, depth: i32): LockHeldNode? {
  if (st == null || depth > 48) return held;
  let k = st.kind;
  if (k == NodeKind.SyncStmt) {
    // Nested `synchronized (b)` inside `synchronized (a)` adds edge a -> b.
    // Multiple targets in the SAME `synchronized (a, b)` are address-sorted at runtime,
    // so we do NOT add edges between siblings in the same target list.
    let innerHeld = held;
    let t = st.firstChild;
    while (t != null) {
      let lockName = syncLockTargetKey(t);
      if (lockName.len > 0) {
        let h = held;
        while (h != null) {
          g.addEdge(h.name, lockName, st);
          h = h.next;
        }
        innerHeld = new LockHeldNode(lockName, innerHeld);
      }
      t = t.next;
    }
    scanLockOrderStmt(st.right, innerHeld, g, depth + 1);
    return held;
  }
  if (k == NodeKind.Block) {
    let curHeld = held;
    let c = st.firstChild;
    while (c != null) {
      curHeld = scanLockOrderStmt(c, curHeld, g, depth + 1);
      c = c.next;
    }
    return held;
  }
  if (k == NodeKind.ExprStmt && st.left != null && st.left.kind == NodeKind.Call) {
    let cal = st.left.left;
    if (cal != null && cal.kind == NodeKind.Member) {
      let recv = cal.left;
      if (recv != null && recv.kind == NodeKind.Ident) {
        let mName = cal.nameView();
        let lockName = recv.nameView();
        if (mName.equals(String.fromCString("lock" as usize)) ||
            mName.equals(String.fromCString("lockRead" as usize)) ||
            mName.equals(String.fromCString("lockWrite" as usize))) {
          let h = held;
          while (h != null) {
            g.addEdge(h.name, lockName, st);
            h = h.next;
          }
          return new LockHeldNode(lockName, held);
        }
        if (mName.equals(String.fromCString("unlock" as usize)) ||
            mName.equals(String.fromCString("unlockRead" as usize)) ||
            mName.equals(String.fromCString("unlockWrite" as usize))) {
          return removeHeldLock(held, lockName);
        }
      }
    }
  }
  if (k == NodeKind.If) {
    scanLockOrderStmt(st.right, held, g, depth + 1);
    scanLockOrderStmt(st.extra, held, g, depth + 1);
    return held;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    scanLockOrderStmt(st.right, held, g, depth + 1);
    return held;
  }
  if (k == NodeKind.For) {
    scanLockOrderStmt(st.firstChild, held, g, depth + 1);
    return held;
  }
  return held;
}

function checkLockOrderDeadlocks(prog: AstNode): void {
  let g = new LockOrderGraph();
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
      scanLockOrderStmt(cur.right, null, g, 0);
    }
    cur = cur.next;
  }
  let e = g.edges;
  while (e != null) {
    if (g.canReach(e.toName, e.fromName, 0)) {
      let mb = new ByteBuffer(128);
      mb.writeString("potential deadlock: cyclic lock acquisition order involving '" as u8*);
      mb.writeView(e.fromName);
      mb.writeString("' and '" as u8*);
      mb.writeView(e.toName);
      mb.writeByte('\'' as u8);
      diagErrorAtFileId(e.node.fileId, e.node.line, e.node.col, mb.toView());
      return;
    }
    e = e.next;
  }
}

let gLastTopology: ThreadSafetyChecker? = null;
let gLastFreezeInfo: ThreadSafetyChecker? = null;

export function analyzeConcurrencyTopology(prog: AstNode): void {
  monoIdxBuild(prog);
  let checker = new ThreadSafetyChecker(prog);
  checker.topologyOnly = 1;
  checker.collectDecls();
  checker.checkBoundariesAndBuildGraph();
  checker.propagateWorkerReachability();
  checker.propagateIsrReachability();
  checker.propagateTypeReachability();
  monoIdxClear();
  gLastTopology = checker;
}

export function isTypeFrozen(namePtr: usize, nameLen: i32): bool {
  let info = gLastFreezeInfo;
  if (info == null || nameLen <= 0) return false;
  let te = info.findType(namePtr, nameLen);
  if (te == null) return false;
  return te.isFrozen != 0 || te.status == TS_FROZEN;
}

export function isGlobalFrozen(namePtr: usize, nameLen: i32): bool {
  let info = gLastFreezeInfo;
  if (info == null || nameLen <= 0) return false;
  let ge = info.findGlobal(namePtr, nameLen);
  if (ge == null) return false;
  return ge.isFrozen != 0;
}

export function isFnReachableFromWorker(fnNode: AstNode): bool {
  let topo = gLastTopology;
  if (topo == null || topo.workerRootCount <= 0) return false;
  let fe = topo.findFnByNode(fnNode);
  if (fe == null) return false;
  return fe.reachableFromWorker != 0;
}

export function isFnReachableFromIsr(fnNode: AstNode): bool {
  let topo = gLastTopology;
  if (topo == null || topo.isrRootCount <= 0) return false;
  let fe = topo.findFnByNode(fnNode);
  if (fe == null) return false;
  return fe.reachableFromIsr != 0;
}

export function isTypeReachableFromWorker(namePtr: usize, nameLen: i32): bool {
  let topo = gLastTopology;
  if (topo == null || topo.workerRootCount <= 0 || nameLen <= 0) return false;
  let te = topo.findType(namePtr, nameLen);
  if (te == null) return false;
  return te.reachableFromWorker != 0;
}

export function isTypeReachableFromIsr(namePtr: usize, nameLen: i32): bool {
  let topo = gLastTopology;
  if (topo == null || topo.isrRootCount <= 0 || nameLen <= 0) return false;
  let te = topo.findType(namePtr, nameLen);
  if (te == null) return false;
  return te.reachableFromIsr != 0;
}

export function hasAnyConcurrencyRoots(): bool {
  let topo = gLastTopology;
  if (topo == null) return false;
  return topo.workerRootCount > 0 || topo.isrRootCount > 0;
}

export function hasAnyIsrRoots(): bool {
  let topo = gLastTopology;
  if (topo == null) return false;
  return topo.isrRootCount > 0;
}

export function checkParForBeforeLowering(prog: AstNode): void {
  let checker = new ThreadSafetyChecker(prog);
  let decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.Fn && !isStdlibFileId(decl.fileId) && decl.right != null) {
      scanParForCallsInNode(checker, decl.right, 0);
    }
    decl = decl.next;
  }
}

function scanParForCallsInNode(checker: ThreadSafetyChecker, node: AstNode?, depth: i32): void {
  if (node == null || depth > 64) return;
  if (node.kind == NodeKind.Call && node.left != null) {
    let cal = node.left;
    if (cal.kind == NodeKind.Ident && cal.nameLen >= 6) {
      let tailPtr = cal.namePtr + ((cal.nameLen - 6) as usize);
      if (sliceEqLit(tailPtr, 6, "parFor" as u8*, 6) || sliceEqLit(tailPtr, 6, "parMap" as u8*, 6)) {
        checker.checkParForDisjoint(node);
      }
    }
  }
  scanParForCallsInNode(checker, node.left, depth + 1);
  scanParForCallsInNode(checker, node.right, depth + 1);
  scanParForCallsInNode(checker, node.extra, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    scanParForCallsInNode(checker, ch, depth + 1);
    ch = ch.next;
  }
}

export function checkThreadSafety(prog: AstNode): void {
  resetStdlibFileCache();
  monoIdxBuild(prog);
  checkLockOrderDeadlocks(prog);
  let checker = new ThreadSafetyChecker(prog);
  checker.collectDecls();
  checker.analyzeClassMutations();
  // Pass 1: discover concurrency roots, call graph, and boundary counts before freeze inference.
  checker.topologyOnly = 1;
  checker.checkBoundariesAndBuildGraph();
  checker.propagateWorkerReachability();
  checker.propagateIsrReachability();
  checker.propagateTransitiveMutations();
  checker.computePostInitFreeze();
  checker.computeTypeLattice();
  // Pass 2: enforce thread-boundary transfers, alias-island moves, and Octagon `parFor` checks.
  checker.topologyOnly = 0;
  checker.checkBoundariesAndBuildGraph();
  checker.checkConcurrentGlobalWrites();
  monoIdxClear();
  gLastFreezeInfo = checker;
}

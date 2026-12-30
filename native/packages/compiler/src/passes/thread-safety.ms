// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-syntax static thread-safety and data-race analysis (`passes/thread-safety.ms`).
//
// Active when `--shared-memory` or `--check-threads` is enabled (zero cost otherwise).
// Runs after `analyzeAndLowerAllocations` and before `lowerNewExprs`:
//   A. Automatic whole-program thread-safety lattice over `Struct` / `Class` / `Enum`.
//   B. Thread-boundary checks at `threadSpawn`, `Channel.send`, and `SpscRing.tryPush`:
//        - Rejects Stack/Scratch/Region-allocated values escaping across threads/channels.
//        - Rejects sharing non-uniquely-owned `TS_UNSAFE_MUT` class references.
//   C. Unsynchronized global write detection in functions reachable from `threadSpawn`.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, DECL_FLAG_DECLARE, NodeKind } from "../ir/ast";
import { diagErrorAtFileId, diagFilePathForId } from "../diag";
import { TK_AMP } from "../parse/tokens";
import { getCheckThreads } from "./alloc-config";
import { getEmitSharedMemory } from "../emit/config";
import { inferExprTypeNodeRef } from "./monomorph";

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

function isStdlibFileId(fileId: i32): bool {
  if (fileId <= 0) return false;
  let fp = diagFilePathForId(fileId);
  if (!fp.isValid() || fp.len <= 0) return false;
  let p = fp.data as usize;
  let l = fp.len as i32;
  if (sliceContains(p, l, "/std/" as u8*, 5)) return true;
  if (sliceContains(p, l, "\\std\\" as u8*, 5)) return true;
  if (sliceContains(p, l, "@modelscript/std" as u8*, 16)) return true;
  return false;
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

class TsTypeEntry {
  decl: AstNode;
  isClass: i32;
  isEnum: i32;
  isSyncPrim: i32;
  hasMarker: i32;
  status: i32;
  mutFieldPtr: usize;
  mutFieldLen: i32;
  badFieldPtr: usize;
  badFieldLen: i32;
  badReason: i32;
  next: TsTypeEntry?;

  constructor(decl: AstNode, isClass: i32, isEnum: i32, isSyncPrim: i32, hasMarker: i32) {
    this.decl = decl;
    this.isClass = isClass;
    this.isEnum = isEnum;
    this.isSyncPrim = isSyncPrim;
    this.hasMarker = hasMarker;
    this.status = TS_UNKNOWN;
    this.mutFieldPtr = 0;
    this.mutFieldLen = 0;
    this.badFieldPtr = 0;
    this.badFieldLen = 0;
    this.badReason = REASON_NONE;
    this.next = null;
  }
}

class TsGlobalEntry {
  decl: AstNode;
  typeNamePtr: usize;
  typeNameLen: i32;
  skip: i32;
  next: TsGlobalEntry?;

  constructor(decl: AstNode, typeNamePtr: usize, typeNameLen: i32, skip: i32) {
    this.decl = decl;
    this.typeNamePtr = typeNamePtr;
    this.typeNameLen = typeNameLen;
    this.skip = skip;
    this.next = null;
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
  reachableFromWorker: i32;
  edges: TsFnEdge?;
  reportedGlobals: TsReportedGlobal?;
  next: TsFnEntry?;

  constructor(decl: AstNode) {
    this.decl = decl;
    this.isWorkerRoot = 0;
    this.reachableFromWorker = 0;
    this.edges = null;
    this.reportedGlobals = null;
    this.next = null;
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

class ThreadSafetyChecker {
  prog: AstNode;
  typesHead: TsTypeEntry?;
  globalsHead: TsGlobalEntry?;
  fnsHead: TsFnEntry?;
  localsHead: TsLocalEntry?;
  currentFnNamePtr: usize;
  currentFnNameLen: i32;
  workerRootCount: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.typesHead = null;
    this.globalsHead = null;
    this.fnsHead = null;
    this.localsHead = null;
    this.currentFnNamePtr = 0;
    this.currentFnNameLen = 0;
    this.workerRootCount = 0;
  }

  findType(namePtr: usize, nameLen: i32): TsTypeEntry? {
    if (nameLen <= 0) return null;
    let cur = this.typesHead;
    while (cur != null) {
      if (bytesEq(cur.decl.namePtr, cur.decl.nameLen, namePtr, nameLen)) return cur;
      cur = cur.next;
    }
    return null;
  }

  findGlobal(namePtr: usize, nameLen: i32): TsGlobalEntry? {
    if (nameLen <= 0) return null;
    let cur = this.globalsHead;
    while (cur != null) {
      if (bytesEq(cur.decl.namePtr, cur.decl.nameLen, namePtr, nameLen)) return cur;
      cur = cur.next;
    }
    return null;
  }

  findFn(namePtr: usize, nameLen: i32): TsFnEntry? {
    if (nameLen <= 0) return null;
    let cur = this.fnsHead;
    while (cur != null) {
      if (bytesEq(cur.decl.namePtr, cur.decl.nameLen, namePtr, nameLen)) return cur;
      cur = cur.next;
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

  collectDecls(): void {
    let decl = this.prog.firstChild;
    while (decl != null) {
      let k = decl.kind;
      if (k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Enum) {
        let isCls = 1 if k == NodeKind.Class else 0;
        let isEn = 1 if k == NodeKind.Enum else 0;
        let isSp = 1 if isSyncPrimitiveNameRaw(decl.namePtr, decl.nameLen) else 0;
        let hasM = 1 if (
          declHasMarker(this.prog, decl, "Send" as u8*, 4) ||
          declHasMarker(this.prog, decl, "Sync" as u8*, 4)
        ) else 0;
        let entry = new TsTypeEntry(decl, isCls, isEn, isSp, hasM);
        entry.next = this.typesHead;
        this.typesHead = entry;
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
      } else if (k == NodeKind.Fn && (decl.op & DECL_FLAG_DECLARE) == 0) {
        let fe = new TsFnEntry(decl);
        fe.next = this.fnsHead;
        this.fnsHead = fe;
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

  scanMutationsInNode(fnDecl: AstNode, node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let savedLocals = this.localsHead;
    let k = node.kind;
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        this.scanMutationsInNode(fnDecl, ch, depth + 1);
        ch = ch.next;
      }
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.Let) {
      this.scanMutationsInNode(fnDecl, node.right, depth + 1);
      let tn = this.inferLetTypeName(fnDecl, node);
      this.pushLocal(node.namePtr, node.nameLen, tn.ptr, tn.len, 0, 0, 0, 0);
      return;
    }
    if (k == NodeKind.Assign) {
      let lhs = node.left;
      if (lhs != null && lhs.kind == NodeKind.Member) {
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
              if (!isThisInOwnCtor && te.mutFieldLen == 0) {
                te.mutFieldPtr = lhs.namePtr;
                te.mutFieldLen = lhs.nameLen;
              }
            }
          }
        }
      }
      this.scanMutationsInNode(fnDecl, node.left, depth + 1);
      this.scanMutationsInNode(fnDecl, node.right, depth + 1);
      return;
    }
    this.scanMutationsInNode(fnDecl, node.left, depth + 1);
    this.scanMutationsInNode(fnDecl, node.right, depth + 1);
    this.scanMutationsInNode(fnDecl, node.extra, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanMutationsInNode(fnDecl, ch, depth + 1);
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
        this.scanMutationsInNode(fnDecl, fnDecl.right, 0);
      }
      fe = fe.next;
    }
  }

  computeTypeLattice(): void {
    let cur = this.typesHead;
    while (cur != null) {
      if (cur.isSyncPrim != 0 || cur.hasMarker != 0 || cur.isEnum != 0) {
        cur.status = TS_SAFE;
      } else if (cur.isClass != 0 && cur.mutFieldLen > 0) {
        cur.status = TS_UNSAFE_MUT;
        cur.badFieldPtr = cur.mutFieldPtr;
        cur.badFieldLen = cur.mutFieldLen;
        cur.badReason = REASON_MUTATED_FIELD;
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
                    if (ft.status == TS_UNKNOWN) {
                      hasUnknown = true;
                    }
                  }
                }
              }
            }
            f = f.next;
          }
          if (!failed && !hasUnknown) {
            cur.status = TS_SAFE;
            changed = true;
          }
        }
        cur = cur.next;
      }
    }

    // Converged recursive types with no mutation and no raw pointers are safe.
    cur = this.typesHead;
    while (cur != null) {
      if (cur.status == TS_UNKNOWN) {
        cur.status = TS_SAFE;
      }
      cur = cur.next;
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

  isUniqueOwnedMutableRef(fnDecl: AstNode, callNode: AstNode, valNode: AstNode, loopDepth: i32): bool {
    let e = unwrapCastExpr(valNode);
    if (e == null) return true;
    if (e.kind == NodeKind.NewExpr) return true;
    if (e.kind != NodeKind.Ident) return false;
    let loc = this.findLocal(e.namePtr, e.nameLen);
    if (loc == null) return false; // global or unknown
    if (loc.isParam != 0) return false; // caller may still hold alias
    if (loc.initFromFresh == 0) return false; // copied from another variable/field/global
    if (loopDepth > loc.declLoopDepth) return false; // sent repeatedly inside loop

    let fnBody = fnDecl.right;
    if (fnBody == null) return false;

    let aliasSt = new TsAliasState(loc.namePtr, loc.nameLen, callNode);
    this.scanAliasInNode(fnBody, aliasSt, 0);
    if (aliasSt.aliased != 0) return false;

    let useSt = new TsUseAfterState(callNode, loc.namePtr, loc.nameLen);
    this.scanUseAfterInNode(fnBody, useSt, 0);
    if (useSt.usedAfter != 0) return false;

    return true;
  }

  checkParForDisjoint(callNode: AstNode): void {
    // 3rd argument to `parFor(lo, hi, body)` is the loop callback (lambda or lifted closure fn ref).
    let arg = callNode.firstChild;
    let ai = 0;
    while (arg != null && ai < 2) {
      arg = arg.next;
      ai += 1;
    }
    if (arg == null) return;
    if (arg.kind == NodeKind.Lambda && arg.firstChild != null && arg.right != null) {
      let idxParam = arg.firstChild;
      if (idxParam.kind == NodeKind.Param && idxParam.nameLen > 0) {
        this.checkIndexWritesDependOn(arg.right, idxParam.namePtr, idxParam.nameLen, 0);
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
    if (fe != null && fe.decl.right != null) {
      let p = fe.decl.firstChild;
      // Lifted closures may prepend `__env: ...` before the loop index parameter.
      while (p != null && p.kind == NodeKind.Param && p.nameLen >= 5 && sliceEqLit(p.namePtr, 5, "__env" as u8*, 5)) {
        p = p.next;
      }
      if (p != null && p.kind == NodeKind.Param && p.nameLen > 0) {
        this.checkIndexWritesDependOn(fe.decl.right, p.namePtr, p.nameLen, 0);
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

  checkIndexWritesDependOn(node: AstNode?, idxPtr: usize, idxLen: i32, depth: i32): void {
    if (node == null || depth > 64) return;
    if (node.kind == NodeKind.Assign && node.left != null) {
      let lhs = node.left;
      if (lhs.kind == NodeKind.Index) {
        let idxExpr = lhs.right;
        if (idxExpr != null && !this.exprMentionsIdent(idxExpr, idxPtr, idxLen, 0)) {
          diagErrorAtFileId(
            lhs.fileId,
            lhs.line,
            lhs.col,
            String.fromCString("data race in 'parFor': index write does not depend on parallel iteration variable" as usize)
          );
        }
        return;
      }
    }
    this.checkIndexWritesDependOn(node.left, idxPtr, idxLen, depth + 1);
    this.checkIndexWritesDependOn(node.right, idxPtr, idxLen, depth + 1);
    this.checkIndexWritesDependOn(node.extra, idxPtr, idxLen, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.checkIndexWritesDependOn(ch, idxPtr, idxLen, depth + 1);
      ch = ch.next;
    }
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

  checkCallAndBuildGraph(fnEntry: TsFnEntry?, node: AstNode, loopDepth: i32, inStd: bool): void {
    let cal = node.left;
    if (cal != null && cal.kind == NodeKind.Ident && !inStd && cal.nameLen >= 6) {
      let tailPtr = cal.namePtr + ((cal.nameLen - 6) as usize);
      if (sliceEqLit(tailPtr, 6, "parFor" as u8*, 6) || sliceEqLit(tailPtr, 6, "parMap" as u8*, 6)) {
        this.checkParForDisjoint(node);
      }
    }
    let fnDecl = fnEntry.decl if fnEntry != null else null;
    let callee = node.left;
    if (callee == null) return;

    if (callee.kind == NodeKind.Ident) {
      // `threadSpawn(worker, stackTop, arg)`
      if (nodeEqLit(callee, "threadSpawn" as u8*, 11)) {
        let a0 = node.firstChild;
        let a1 = a0.next if a0 != null else null;
        let a2 = a1.next if a1 != null else null;
        if (a0 != null && a0.kind == NodeKind.Ident) {
          let w = this.findFn(a0.namePtr, a0.nameLen);
          if (w != null) {
            if (w.isWorkerRoot == 0) {
              w.isWorkerRoot = 1;
              this.workerRootCount += 1;
            }
          }
        }
        if (a2 != null) {
          this.checkBoundaryTransfer(fnDecl, node, BOUNDARY_SPAWN, a2, loopDepth);
        }
        return;
      }

      // Lowered `Channel__*__send(ch, val)` / `SpscRing__*__tryPush(ring, val)`
      let loweredKind = matchLoweredChannelSend(callee.namePtr, callee.nameLen);
      if (loweredKind != 0 && !inStd) {
        let a0 = node.firstChild;
        let a1 = a0.next if a0 != null else null;
        if (a1 != null) {
          this.checkBoundaryTransfer(fnDecl, node, loweredKind, a1, loopDepth);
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
      if (!inStd && baseTy.len > 0) {
        if (nodeEqLit(callee, "send" as u8*, 4) && isChannelTypeName(baseTy.ptr, baseTy.len)) {
          let v = node.firstChild;
          if (v != null) {
            this.checkBoundaryTransfer(fnDecl, node, BOUNDARY_CHANNEL, v, loopDepth);
          }
        } else if (nodeEqLit(callee, "tryPush" as u8*, 7) && isSpscRingTypeName(baseTy.ptr, baseTy.len)) {
          let v = node.firstChild;
          if (v != null) {
            this.checkBoundaryTransfer(fnDecl, node, BOUNDARY_SPSC, v, loopDepth);
          }
        }
      }
      if (fnEntry != null) {
        if (baseTy.len > 0) {
          let m = this.findFnMethod(baseTy.ptr, baseTy.len, callee.namePtr, callee.nameLen);
          if (m != null) this.addCallEdge(fnEntry, m);
        } else if (base.kind == NodeKind.Ident) {
          let m = this.findFnMethod(base.namePtr, base.nameLen, callee.namePtr, callee.nameLen);
          if (m != null) this.addCallEdge(fnEntry, m);
        }
      }
    }
  }

  scanBoundariesInNode(fnEntry: TsFnEntry?, node: AstNode?, loopDepth: i32, inStd: bool, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let fnDecl = fnEntry.decl if fnEntry != null else null;
    let savedLocals = this.localsHead;
    let k = node.kind;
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
      this.scanBoundariesInNode(fnEntry, node.left, loopDepth, inStd, depth + 1);
      this.scanBoundariesInNode(fnEntry, node.right, loopDepth + 1, inStd, depth + 1);
      return;
    }
    if (k == NodeKind.For) {
      this.scanBoundariesInNode(fnEntry, node.extra, loopDepth, inStd, depth + 1);
      this.scanBoundariesInNode(fnEntry, node.left, loopDepth + 1, inStd, depth + 1);
      this.scanBoundariesInNode(fnEntry, node.firstChild, loopDepth + 1, inStd, depth + 1);
      this.scanBoundariesInNode(fnEntry, node.right, loopDepth + 1, inStd, depth + 1);
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.ForIn) {
      this.scanBoundariesInNode(fnEntry, node.left, loopDepth, inStd, depth + 1);
      this.scanBoundariesInNode(fnEntry, node.right, loopDepth + 1, inStd, depth + 1);
      this.localsHead = savedLocals;
      return;
    }
    if (k == NodeKind.Let) {
      this.scanBoundariesInNode(fnEntry, node.right, loopDepth, inStd, depth + 1);
      let tn = this.inferLetTypeName(fnDecl, node) if fnDecl != null else new StrippedName(0, 0);
      let st = this.exprStackTier(node.right);
      let fresh = this.exprIsFreshAlloc(node.right);
      this.pushLocal(node.namePtr, node.nameLen, tn.ptr, tn.len, 0, st, fresh, loopDepth);
      return;
    }
    if (k == NodeKind.NewExpr) {
      if (fnEntry != null && node.typeNode != null && node.typeNode.kind == NodeKind.TypeNamed) {
        let ctor = this.findFnMethod(node.typeNode.namePtr, node.typeNode.nameLen, "constructor" as u8*, 11);
        if (ctor != null) this.addCallEdge(fnEntry, ctor);
      }
    } else if (k == NodeKind.Call) {
      this.checkCallAndBuildGraph(fnEntry, node, loopDepth, inStd);
    }
    this.scanBoundariesInNode(fnEntry, node.left, loopDepth, inStd, depth + 1);
    this.scanBoundariesInNode(fnEntry, node.right, loopDepth, inStd, depth + 1);
    this.scanBoundariesInNode(fnEntry, node.extra, loopDepth, inStd, depth + 1);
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
      let isWorkerAnn = false;
      let ann = fnDecl.typeNode;
      while (ann != null) {
        if (ann.kind == NodeKind.Annotation && sliceEqLit(ann.namePtr, ann.nameLen, "worker" as u8*, 6)) {
          isWorkerAnn = true;
          break;
        }
        ann = ann.next;
      }
      if (isWorkerAnn) {
        fe.isWorkerRoot = 1;
        this.workerRootCount += 1;
        let wp = fnDecl.firstChild;
        while (wp != null) {
          if (wp.kind == NodeKind.Param && wp.typeNode != null && wp.typeNode.kind == NodeKind.TypeNamed) {
            let wt = this.findType(wp.typeNode.namePtr, wp.typeNode.nameLen);
            if (wt != null && wt.isClass != 0 && wt.status == TS_UNSAFE_MUT) {
              emitMutableClassError(wp, wt);
            }
          }
          wp = wp.next;
        }
        if (fnDecl.extra != null && fnDecl.extra.kind == NodeKind.TypeNamed) {
          let rt = this.findType(fnDecl.extra.namePtr, fnDecl.extra.nameLen);
          if (rt != null && rt.isClass != 0 && rt.status == TS_UNSAFE_MUT) {
            emitMutableClassError(fnDecl, rt);
          }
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

    // Also scan top-level GlobalLet initializers and ExprStmts for threadSpawn calls.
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

  scanGlobalWritesInNode(fe: TsFnEntry, node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let savedLocals = this.localsHead;
    let k = node.kind;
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
        if (g != null && g.skip == 0 && !this.hasReportedGlobal(fe, g)) {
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

function removeHeldLock(head: LockHeldNode?, name: String): LockHeldNode? {
  if (head == null) return null;
  if (head.name.equals(name)) return head.next;
  head.next = removeHeldLock(head.next, name);
  return head;
}

function scanLockOrderStmt(st: AstNode?, held: LockHeldNode?, g: LockOrderGraph, depth: i32): LockHeldNode? {
  if (st == null || depth > 48) return held;
  let k = st.kind;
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

export function checkParForBeforeLowering(prog: AstNode): void {
  if (getEmitSharedMemory() == 0 && !getCheckThreads()) return;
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
  checkLockOrderDeadlocks(prog);
  if (getEmitSharedMemory() == 0 && !getCheckThreads()) return;
  let checker = new ThreadSafetyChecker(prog);
  checker.collectDecls();
  checker.analyzeClassMutations();
  checker.computeTypeLattice();
  checker.checkBoundariesAndBuildGraph();
  checker.propagateWorkerReachability();
  checker.checkConcurrentGlobalWrites();
}

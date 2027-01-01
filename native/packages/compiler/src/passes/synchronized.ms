// SPDX-License-Identifier: AGPL-3.0-or-later
// Context-adaptive lowering for `synchronized (targets...) { body }` (`passes/synchronized.ms`).
//
// Selects one of 6 hardware synchronization protocols per `SyncStmt`:
//   - Mode 0 (unshared, not ISR-reachable): elide to `{ body }` (0 lock bytes).
//   - Mode 1 (ISR-reachable, embedded or no worker roots): IRQ save/restore + EFF_ISR_SAFE.
//   - Mode 2 (ISR-reachable, kernel SMP): spinLockIrqSave + EFF_NO_BLOCK | EFF_NO_ALLOC.
//   - Mode 3 (kernel/realtime multi-thread or ISR+worker): spinLock + EFF_NO_BLOCK.
//   - Mode 4 (hosted OS threads, no await): 3-state atomic futex mutex (matching mutex.ms).
//   - Mode 5 (await in body): error if ISR/spinlock-protected; otherwise async fiber-parking lock.
//
// Stage-0 bootstrap compatible: no generics, explicit unsafe blocks, no 6-char `*Mark` locals.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId, diagFilePathForId } from "../diag";
import { getPkgTarget } from "../module/package";
import {
  AstNode,
  BLOCK_FLAG_UNSAFE,
  DECL_FLAG_PRIVATE,
  DECL_FLAG_UNSAFE,
  NodeKind,
  appendChild,
  makeBlock,
  makeBool,
  makeCall,
  makeField,
  makeIdent,
  makeInt,
  makeLet,
  makeMember,
  makeParam,
  makeType,
  newNode,
} from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import { TK_AMP, TK_EQ, TK_GT, TK_NEQ, TK_PLUS, TK_STAR } from "../parse/tokens";
import { EFF_ISR_SAFE, EFF_NO_ALLOC, EFF_NO_BLOCK, fnEffectMaskByName } from "./effects";
import {
  hasAnyConcurrencyRoots,
  isFnReachableFromIsr,
  isTypeReachableFromIsr,
  isTypeReachableFromWorker,
} from "./thread-safety";

const SYNC_MODE_ELIDE: i32 = 0;
const SYNC_MODE_IRQ: i32 = 1;
const SYNC_MODE_SPIN_IRQ: i32 = 2;
const SYNC_MODE_SPIN: i32 = 3;
const SYNC_MODE_MUTEX: i32 = 4;
const SYNC_MODE_ASYNC: i32 = 5;

const MAX_SYNC_DEPTH: i32 = 128;

// Fixed low-memory static spinlock slot table for kernel/embedded/no-`alloc` builds:
// 31 x 4-byte i32 words at linear-memory addresses 384..507 (zero heap allocation,
// disjoint from POSIX/Win32 scratch 16..256, WIN32_SCRATCH_LOCK 508,
// arena/heap/region/rc/gc 512..575, SCRATCH_PATH 576..1023, and data segment at 1024).
const SYNC_STATIC_LOCK_BASE: usize = 384;
const SYNC_STATIC_LOCK_SLOTS: i32 = 31;

function syncSliceEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  return aLen == bLen && bytesSliceEqual(aPtr, aLen, bPtr, bLen);
}

function syncSliceEqLit(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  return len == litLen && bytesSliceEqual(ptr, len, lit as usize, litLen);
}

function syncSliceContains(hayPtr: usize, hayLen: i32, needle: u8*, needleLen: i32): bool {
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

function isSyncStdlibFileId(fileId: i32): bool {
  if (fileId <= 0) return false;
  let fp = diagFilePathForId(fileId);
  if (!fp.isValid() || fp.len <= 0) return false;
  let p = fp.data as usize;
  let l = fp.len as i32;
  if (syncSliceContains(p, l, "/std/" as u8*, 5)) return true;
  if (syncSliceContains(p, l, "\\std\\" as u8*, 5)) return true;
  if (syncSliceContains(p, l, "@modelscript/std" as u8*, 16)) return true;
  return false;
}

function syncWriteDec(buf: u8*, pos: i32, val: i32): i32 {
  if (val == 0) {
    unsafe { buf[pos] = '0' as u8; }
    return pos + 1;
  }
  let v = val;
  let start = pos;
  while (v > 0) {
    unsafe { buf[pos] = (('0' as i32) + (v % 10)) as u8; }
    pos += 1;
    v = v / 10;
  }
  let lo = start;
  let hi = pos - 1;
  while (lo < hi) {
    unsafe {
      let tmp = buf[lo];
      buf[lo] = buf[hi];
      buf[hi] = tmp;
    }
    lo += 1;
    hi -= 1;
  }
  return pos;
}

function makeIndexedIdentName(prefixPtr: usize, prefixLen: i32, idx: i32): String {
  unsafe {
    let buf = alloc(prefixLen + 16) as u8*;
    copyBytes(buf as usize, prefixPtr, prefixLen as usize);
    let pos = syncWriteDec(buf, prefixLen, idx);
    buf[pos] = 0 as u8;
    return String.new(buf as usize, pos as isize);
  }
}

function isSyncPrimitiveTypeName(ptr: usize, len: i32): bool {
  if (syncSliceEqLit(ptr, len, "i8" as u8*, 2)) return true;
  if (syncSliceEqLit(ptr, len, "u8" as u8*, 2)) return true;
  if (syncSliceEqLit(ptr, len, "i16" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "u16" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "i32" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "u32" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "i64" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "u64" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "f32" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "f64" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "bool" as u8*, 4)) return true;
  if (syncSliceEqLit(ptr, len, "usize" as u8*, 5)) return true;
  if (syncSliceEqLit(ptr, len, "isize" as u8*, 5)) return true;
  if (syncSliceEqLit(ptr, len, "str" as u8*, 3)) return true;
  if (syncSliceEqLit(ptr, len, "v128" as u8*, 4)) return true;
  if (syncSliceEqLit(ptr, len, "f32x4" as u8*, 5)) return true;
  if (syncSliceEqLit(ptr, len, "f64x2" as u8*, 5)) return true;
  if (syncSliceEqLit(ptr, len, "i32x4" as u8*, 5)) return true;
  if (syncSliceEqLit(ptr, len, "void" as u8*, 4)) return true;
  if (syncSliceEqLit(ptr, len, "char" as u8*, 4)) return true;
  return false;
}

function isExplicitLockTypeName(ptr: usize, len: i32): bool {
  if (syncSliceEqLit(ptr, len, "Mutex" as u8*, 5)) return true;
  if (syncSliceEqLit(ptr, len, "SpinLock" as u8*, 8)) return true;
  if (syncSliceEqLit(ptr, len, "RwLock" as u8*, 6)) return true;
  if (syncSliceEqLit(ptr, len, "Locked" as u8*, 6)) return true;
  if (syncSliceEqLit(ptr, len, "RwLocked" as u8*, 8)) return true;
  return false;
}

function isRawMutexStateLockType(ptr: usize, len: i32): bool {
  if (syncSliceEqLit(ptr, len, "Mutex" as u8*, 5)) return true;
  if (syncSliceEqLit(ptr, len, "SpinLock" as u8*, 8)) return true;
  if (syncSliceEqLit(ptr, len, "RwLock" as u8*, 6)) return true;
  return false;
}

function declHasAnnName(decl: AstNode, lit: u8*, litLen: i32): bool {
  let ann = decl.typeNode;
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && syncSliceEqLit(ann.namePtr, ann.nameLen, lit, litLen)) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

function fnHasInterruptAnn(fnNode: AstNode): bool {
  if (declHasAnnName(fnNode, "interrupt" as u8*, 9)) return true;
  let ann = fnNode.extra;
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && syncSliceEqLit(ann.namePtr, ann.nameLen, "interrupt" as u8*, 9)) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

function typeDeclIsLayoutSensitive(decl: AstNode): bool {
  if (decl.kind == NodeKind.Mmio) return true;
  if (declHasAnnName(decl, "repr" as u8*, 4)) return true;
  if (declHasAnnName(decl, "packed" as u8*, 6)) return true;
  return false;
}

function syncNodeHasAwait(node: AstNode?, depth: i32): bool {
  if (node == null || depth > MAX_SYNC_DEPTH) return false;
  let k = node.kind;
  if (k == NodeKind.Lambda) return false;
  if (k == NodeKind.Await) return true;
  if (syncNodeHasAwait(node.left, depth + 1)) return true;
  if (syncNodeHasAwait(node.right, depth + 1)) return true;
  if (syncNodeHasAwait(node.extra, depth + 1)) return true;
  let ch = node.firstChild;
  while (ch != null) {
    if (syncNodeHasAwait(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function makeAddrOf(expr: AstNode, ln: i32, cl: i32): AstNode {
  let u = newNode(NodeKind.Unary, ln, cl);
  u.op = TK_AMP;
  u.left = expr;
  return u;
}

function makeAssign(lhs: AstNode, rhs: AstNode, ln: i32, cl: i32): AstNode {
  let a = newNode(NodeKind.Assign, ln, cl);
  a.op = TK_EQ;
  a.left = lhs;
  a.right = rhs;
  return a;
}

function makeExprStmt(expr: AstNode, ln: i32, cl: i32): AstNode {
  let es = newNode(NodeKind.ExprStmt, ln, cl);
  es.left = expr;
  return es;
}

function makeDeferCall1(fnName: u8*, fnLen: i32, arg0: AstNode, ln: i32, cl: i32): AstNode {
  let cal = makeCall(makeIdent(fnName as usize, fnLen, ln, cl), ln, cl);
  appendChild(cal, arg0);
  let defNode = newNode(NodeKind.Defer, ln, cl);
  defNode.left = makeExprStmt(cal, ln, cl);
  return defNode;
}

function makeDeferCall2(fnName: u8*, fnLen: i32, arg0: AstNode, arg1: AstNode, ln: i32, cl: i32): AstNode {
  let cal = makeCall(makeIdent(fnName as usize, fnLen, ln, cl), ln, cl);
  appendChild(cal, arg0);
  appendChild(cal, arg1);
  let defNode = newNode(NodeKind.Defer, ln, cl);
  defNode.left = makeExprStmt(cal, ln, cl);
  return defNode;
}

function makePtrI32Type(ln: i32, cl: i32): AstNode {
  let p = makeType("ptr" as usize, 3, ln, cl);
  p.firstChild = makeType("i32" as usize, 3, ln, cl);
  return p;
}

function makeCastUsize(expr: AstNode, ln: i32, cl: i32): AstNode {
  let c = newNode(NodeKind.Cast, ln, cl);
  c.left = expr;
  c.typeNode = makeType("usize" as usize, 5, ln, cl);
  return c;
}

function makeKeyForTarget(expr: AstNode): String {
  if (expr.kind == NodeKind.Ident && expr.nameLen > 0) {
    return expr.nameView();
  }
  if (expr.kind == NodeKind.Member) {
    let b = new ByteBuffer(64);
    let root = expr.left;
    if (root != null && root.kind == NodeKind.Ident && root.nameLen > 0) {
      b.writeView(root.nameView());
      b.writeByte('.' as u8);
    } else if (root != null) {
      b.writeView(makeKeyForTarget(root));
      b.writeByte('.' as u8);
    }
    b.writeView(expr.nameView());
    return b.toView();
  }
  let el = expr.left;
  if (expr.kind == NodeKind.Unary && el != null) {
    let b = new ByteBuffer(64);
    b.writeByte('*' as u8);
    b.writeView(makeKeyForTarget(el));
    return b.toView();
  }
  if (expr.kind == NodeKind.Index && el != null) {
    let b = new ByteBuffer(64);
    b.writeView(makeKeyForTarget(el));
    b.writeString("[]" as u8*);
    return b.toView();
  }
  return String.new(0, 0);
}

const SYNC_TYPE_BUCKETS: i32 = 512;
const SYNC_TYPE_MASK: i32 = 511;

function syncHashBytes(ptr: usize, len: i32): i32 {
  let h: u32 = 2166136261 as u32;
  unsafe {
    let p = ptr as u8*;
    let i = 0;
    while (i < len) {
      h = (h ^ (p[i] as u32)) * (16777619 as u32);
      i += 1;
    }
  }
  return (h as i32) & SYNC_TYPE_MASK;
}

class SyncTypeEntry {
  decl: AstNode;
  isMmio: i32;
  layoutSensitive: i32;
  hasLockField: i32;
  next: SyncTypeEntry?;
  hashNext: SyncTypeEntry?;
  constructor(decl: AstNode, isMmio: i32, layoutSensitive: i32, next: SyncTypeEntry?) {
    this.decl = decl;
    this.isMmio = isMmio;
    this.layoutSensitive = layoutSensitive;
    this.hasLockField = 0;
    this.next = next;
    this.hashNext = null;
  }
}

class SyncNameNode {
  ptr: usize;
  len: i32;
  next: SyncNameNode?;
  constructor(ptr: usize, len: i32, next: SyncNameNode?) {
    this.ptr = ptr;
    this.len = len;
    this.next = next;
  }
}

class SyncLocalEntry {
  namePtr: usize;
  nameLen: i32;
  typePtr: usize;
  typeLen: i32;
  isPtr: i32;
  isMmioHandle: i32;
  isLiteralValue: i32;
  next: SyncLocalEntry?;
  constructor(
    namePtr: usize,
    nameLen: i32,
    typePtr: usize,
    typeLen: i32,
    isPtr: i32,
    isMmioHandle: i32,
    isLiteralValue: i32,
    next: SyncLocalEntry?
  ) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.typePtr = typePtr;
    this.typeLen = typeLen;
    this.isPtr = isPtr;
    this.isMmioHandle = isMmioHandle;
    this.isLiteralValue = isLiteralValue;
    this.next = next;
  }
}

class SyncStaticLockEntry {
  key: String;
  globalName: String;
  slotId: i32;
  next: SyncStaticLockEntry?;
  constructor(key: String, globalName: String, slotId: i32, next: SyncStaticLockEntry?) {
    this.key = key;
    this.globalName = globalName;
    this.slotId = slotId;
    this.next = next;
  }
}

class SyncTargetResolved {
  expr: AstNode;
  key: String;
  useInstanceLockField: i32;
  useExplicitStateField: i32;
  useStaticLockWord: i32;
  typeEntry: SyncTypeEntry?;
  isIsrTouched: i32;
  isWorkerTouched: i32;
  next: SyncTargetResolved?;
  constructor(expr: AstNode, key: String) {
    this.expr = expr;
    this.key = key;
    this.useInstanceLockField = 0;
    this.useExplicitStateField = 0;
    this.useStaticLockWord = 0;
    this.typeEntry = null;
    this.isIsrTouched = 0;
    this.isWorkerTouched = 0;
    this.next = null;
  }
}

class SyncLowerCtx {
  prog: AstNode;
  typesHead: SyncTypeEntry?;
  typeBuckets: usize*;
  globalsHead: SyncNameNode?;
  isrNamesHead: SyncNameNode?;
  staticLocksHead: SyncStaticLockEntry?;
  localsHead: SyncLocalEntry?;
  curFn: AstNode?;
  curEnclosingType: SyncTypeEntry?;
  targetIsEmbedded: bool;
  targetIsKernel: bool;
  targetIsRealtime: bool;
  hasWorkerRoots: bool;
  hasAllocFn: bool;
  nextLockId: i32;
  nextTmpId: i32;
  needIrqHelpers: bool;
  needSpinHelpers: bool;
  needSpinIrqHelpers: bool;
  needMutexHelpers: bool;
  needAsyncHelpers: bool;
  needLockWordClass: bool;
  needStaticLockPtrHelper: bool;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.typesHead = null;
    unsafe {
      let b = alloc((SYNC_TYPE_BUCKETS as usize) * 8) as usize*;
      for (let i = 0; i < SYNC_TYPE_BUCKETS; i += 1) b[i] = 0;
      this.typeBuckets = b;
    }
    this.globalsHead = null;
    this.isrNamesHead = null;
    this.staticLocksHead = null;
    this.localsHead = null;
    this.curFn = null;
    this.curEnclosingType = null;
    let tgt = getPkgTarget();
    this.targetIsEmbedded = tgt.equals(String.fromCString("embedded" as usize));
    this.targetIsKernel = tgt.equals(String.fromCString("kernel" as usize));
    this.targetIsRealtime = tgt.equals(String.fromCString("realtime" as usize));
    this.hasWorkerRoots = hasAnyConcurrencyRoots();
    this.hasAllocFn = false;
    this.nextLockId = 0;
    this.nextTmpId = 0;
    this.needIrqHelpers = false;
    this.needSpinHelpers = false;
    this.needSpinIrqHelpers = false;
    this.needMutexHelpers = false;
    this.needAsyncHelpers = false;
    this.needLockWordClass = false;
    this.needStaticLockPtrHelper = false;
  }

  insertTypeEntry(te: SyncTypeEntry): void {
    this.typesHead = te;
    let d = te.decl;
    if (d.nameLen > 0) {
      let slot = syncHashBytes(d.namePtr, d.nameLen);
      unsafe {
        let prev = this.typeBuckets[slot];
        te.hashNext = (prev as SyncTypeEntry) if prev != 0 else null;
        this.typeBuckets[slot] = te as usize;
      }
    }
  }

  findType(ptr: usize, len: i32): SyncTypeEntry? {
    if (len <= 0) return null;
    let slot = syncHashBytes(ptr, len);
    let cur: SyncTypeEntry? = null;
    unsafe {
      let p = this.typeBuckets[slot];
      if (p != 0) cur = p as SyncTypeEntry;
    }
    while (cur != null) {
      if (syncSliceEq(cur.decl.namePtr, cur.decl.nameLen, ptr, len)) return cur;
      cur = cur.hashNext;
    }
    return null;
  }

  hasGlobal(ptr: usize, len: i32): bool {
    let cur = this.globalsHead;
    while (cur != null) {
      if (syncSliceEq(cur.ptr, cur.len, ptr, len)) return true;
      cur = cur.next;
    }
    return false;
  }

  hasIsrName(ptr: usize, len: i32): bool {
    let cur = this.isrNamesHead;
    while (cur != null) {
      if (syncSliceEq(cur.ptr, cur.len, ptr, len)) return true;
      cur = cur.next;
    }
    return false;
  }

  addIsrName(ptr: usize, len: i32): void {
    if (len <= 0 || this.hasIsrName(ptr, len)) return;
    this.isrNamesHead = new SyncNameNode(ptr, len, this.isrNamesHead);
  }

  findLocal(ptr: usize, len: i32): SyncLocalEntry? {
    let cur = this.localsHead;
    while (cur != null) {
      if (syncSliceEq(cur.namePtr, cur.nameLen, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  collectDecls(): void {
    let d = this.prog.firstChild;
    while (d != null) {
      let k = d.kind;
      if (k == NodeKind.Class || k == NodeKind.Struct) {
        let ls = 1 if typeDeclIsLayoutSensitive(d) else 0;
        let te = new SyncTypeEntry(d, 0, ls, this.typesHead);
        // Check if `__lock` already exists.
        let f = d.firstChild;
        while (f != null) {
          if (f.kind == NodeKind.Field && syncSliceEqLit(f.namePtr, f.nameLen, "__lock" as u8*, 6)) {
            te.hasLockField = 1;
          }
          f = f.next;
        }
        this.insertTypeEntry(te);
      } else if (k == NodeKind.Mmio) {
        this.insertTypeEntry(new SyncTypeEntry(d, 1, 1, this.typesHead));
      } else if (k == NodeKind.GlobalLet && d.nameLen > 0) {
        this.globalsHead = new SyncNameNode(d.namePtr, d.nameLen, this.globalsHead);
      } else if (k == NodeKind.Fn && syncSliceEqLit(d.namePtr, d.nameLen, "alloc" as u8*, 5)) {
        this.hasAllocFn = true;
      }
      d = d.next;
    }
  }

  scanIsrTouches(node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_SYNC_DEPTH) return;
    if (node.kind == NodeKind.Ident && node.nameLen > 0) {
      if (this.hasGlobal(node.namePtr, node.nameLen)) {
        this.addIsrName(node.namePtr, node.nameLen);
      } else {
        let te = this.findType(node.namePtr, node.nameLen);
        if (te != null && te.isMmio != 0) {
          this.addIsrName(node.namePtr, node.nameLen);
        }
      }
    } else if (node.kind == NodeKind.Call && node.left != null && node.left.kind == NodeKind.Member) {
      let base = node.left.left;
      if (base != null && base.kind == NodeKind.Ident) {
        let te = this.findType(base.namePtr, base.nameLen);
        if (te != null && te.isMmio != 0) {
          this.addIsrName(base.namePtr, base.nameLen);
        }
      }
    }
    this.scanIsrTouches(node.left, depth + 1);
    this.scanIsrTouches(node.right, depth + 1);
    this.scanIsrTouches(node.extra, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanIsrTouches(ch, depth + 1);
      ch = ch.next;
    }
  }

  collectIsrTouches(): void {
    let d = this.prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && d.right != null && !isSyncStdlibFileId(d.fileId)) {
        if (fnHasInterruptAnn(d) || isFnReachableFromIsr(d)) {
          this.scanIsrTouches(d.right, 0);
        }
      }
      d = d.next;
    }
  }

  pushLocalFromTypeNode(namePtr: usize, nameLen: i32, tyNode: AstNode?, initExpr: AstNode?): void {
    if (nameLen <= 0) return;
    let tPtr: usize = 0;
    let tLen: i32 = 0;
    let isPtr = 0;
    let isMmioH = 0;
    let isLitVal = 0;
    if (tyNode != null) {
      if (tyNode.kind == NodeKind.TypeNamed) {
        if (syncSliceEqLit(tyNode.namePtr, tyNode.nameLen, "ptr" as u8*, 3)) {
          isPtr = 1;
          let inner = tyNode.firstChild;
          if (inner != null && inner.kind == NodeKind.TypeNamed) {
            tPtr = inner.namePtr;
            tLen = inner.nameLen;
          }
        } else if (syncSliceEqLit(tyNode.namePtr, tyNode.nameLen, "opt" as u8*, 3) && tyNode.firstChild != null) {
          tPtr = tyNode.firstChild.namePtr;
          tLen = tyNode.firstChild.nameLen;
        } else {
          tPtr = tyNode.namePtr;
          tLen = tyNode.nameLen;
        }
      }
    } else if (initExpr != null) {
      let ik = initExpr.kind;
      if (ik == NodeKind.Int || ik == NodeKind.Float || ik == NodeKind.Bool || ik == NodeKind.Str) {
        isLitVal = 1;
      } else if (ik == NodeKind.NewExpr && initExpr.typeNode != null && initExpr.typeNode.kind == NodeKind.TypeNamed) {
        tPtr = initExpr.typeNode.namePtr;
        tLen = initExpr.typeNode.nameLen;
      } else if (ik == NodeKind.Call && initExpr.left != null && initExpr.left.kind == NodeKind.Member) {
        let base = initExpr.left.left;
        if (base != null && base.kind == NodeKind.Ident && syncSliceEqLit(initExpr.left.namePtr, initExpr.left.nameLen, "at" as u8*, 2)) {
          let te = this.findType(base.namePtr, base.nameLen);
          if (te != null && te.isMmio != 0) {
            isMmioH = 1;
            tPtr = base.namePtr;
            tLen = base.nameLen;
          }
        }
      }
    }
    if (tLen > 0) {
      let te = this.findType(tPtr, tLen);
      if (te != null && te.isMmio != 0) isMmioH = 1;
    }
    this.localsHead = new SyncLocalEntry(namePtr, nameLen, tPtr, tLen, isPtr, isMmioH, isLitVal, this.localsHead);
  }

  ensureLockFieldOnType(te: SyncTypeEntry): void {
    if (te.hasLockField != 0 || te.layoutSensitive != 0) return;
    let d = te.decl;
    let ln = d.line;
    let cl = d.col;
    let fld = makeField("__lock" as usize, 6, makeType("i32" as usize, 3, ln, cl), ln, cl);
    fld.op = DECL_FLAG_PRIVATE;
    fld.right = makeInt(0, ln, cl);
    appendChild(d, fld);
    te.hasLockField = 1;
  }

  getOrCreateStaticLockSlot(key: String): i32 {
    let cur = this.staticLocksHead;
    while (cur != null) {
      if (cur.key.equals(key)) return cur.slotId;
      cur = cur.next;
    }
    let id = this.nextLockId;
    this.nextLockId += 1;
    let slot = id % SYNC_STATIC_LOCK_SLOTS;
    let gName = makeIndexedIdentName("__sync_lock_" as usize, 12, id);
    this.staticLocksHead = new SyncStaticLockEntry(key, gName, slot, this.staticLocksHead);
    return slot;
  }

  getOrCreateStaticLockGlobal(key: String, ln: i32, cl: i32): String {
    let cur = this.staticLocksHead;
    while (cur != null) {
      if (cur.key.equals(key)) return cur.globalName;
      cur = cur.next;
    }
    let id = this.nextLockId;
    this.nextLockId += 1;
    let slot = id % SYNC_STATIC_LOCK_SLOTS;
    let gName = makeIndexedIdentName("__sync_lock_" as usize, 12, id);
    this.staticLocksHead = new SyncStaticLockEntry(key, gName, slot, this.staticLocksHead);
    if (this.hasAllocFn && !this.targetIsKernel && !this.targetIsEmbedded) {
      this.needLockWordClass = true;
      let gl = newNode(NodeKind.GlobalLet, ln, cl);
      gl.namePtr = gName.data as usize;
      gl.nameLen = gName.len as i32;
      gl.typeNode = makeType("__SyncLockWord" as usize, 14, ln, cl);
      let nw = newNode(NodeKind.NewExpr, ln, cl);
      nw.typeNode = makeType("__SyncLockWord" as usize, 14, ln, cl);
      gl.right = nw;
      gl.next = this.prog.firstChild;
      this.prog.firstChild = gl;
    }
    return gName;
  }

  isInsideMethod(): bool {
    if (this.curEnclosingType != null) return true;
    let fn = this.curFn;
    if (fn == null) return false;
    if (fn.extLen > 0) return true;
    let p = fn.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && syncSliceEqLit(p.namePtr, p.nameLen, "this" as u8*, 4)) {
        return true;
      }
      p = p.next;
    }
    return false;
  }

  validateAndResolveTarget(expr: AstNode, syncNode: AstNode): SyncTargetResolved? {
    let k = expr.kind;
    if (k == NodeKind.Int || k == NodeKind.Float || k == NodeKind.Bool || k == NodeKind.Str || k == NodeKind.Null) {
      diagErrorAtFileId(expr.fileId, expr.line, expr.col, String.fromCString("cannot synchronize on local value copy" as usize));
      return null;
    }
    let key = makeKeyForTarget(expr);
    let res = new SyncTargetResolved(expr, key);
    let fn = this.curFn;
    if (fn != null && (fnHasInterruptAnn(fn) || isFnReachableFromIsr(fn))) {
      res.isIsrTouched = 1;
    }
    if (this.hasWorkerRoots) {
      res.isWorkerTouched = 1;
    }

    if (k == NodeKind.Ident) {
      if (syncSliceEqLit(expr.namePtr, expr.nameLen, "this" as u8*, 4)) {
        if (!this.isInsideMethod()) {
          diagErrorAtFileId(expr.fileId, expr.line, expr.col, String.fromCString("cannot synchronize on 'this' outside a class or struct method" as usize));
          return null;
        }
        let te = this.curEnclosingType;
        if (te == null && fn != null && fn.extLen > 0) {
          te = this.findType(fn.extPtr, fn.extLen);
        }
        res.typeEntry = te;
        if (te != null) {
          if (isTypeReachableFromIsr(te.decl.namePtr, te.decl.nameLen)) res.isIsrTouched = 1;
          if (isTypeReachableFromWorker(te.decl.namePtr, te.decl.nameLen)) res.isWorkerTouched = 1;
          if (te.layoutSensitive != 0) res.useStaticLockWord = 1;
          else res.useInstanceLockField = 1;
        } else {
          res.useStaticLockWord = 1;
        }
        return res;
      }

      let loc = this.findLocal(expr.namePtr, expr.nameLen);
      if (loc != null) {
        if (loc.isLiteralValue != 0) {
          diagErrorAtFileId(expr.fileId, expr.line, expr.col, String.fromCString("cannot synchronize on local value copy" as usize));
          return null;
        }
        if (loc.typeLen > 0) {
          if (loc.isPtr == 0 && isSyncPrimitiveTypeName(loc.typePtr, loc.typeLen)) {
            diagErrorAtFileId(expr.fileId, expr.line, expr.col, String.fromCString("cannot synchronize on local value copy" as usize));
            return null;
          }
          if (isRawMutexStateLockType(loc.typePtr, loc.typeLen)) {
            res.useExplicitStateField = 1;
            res.isWorkerTouched = 1;
            return res;
          }
          if (isExplicitLockTypeName(loc.typePtr, loc.typeLen)) {
            res.useInstanceLockField = 1;
            res.isWorkerTouched = 1;
            return res;
          }
          let te = this.findType(loc.typePtr, loc.typeLen);
          if (te != null) {
            res.typeEntry = te;
            if (isTypeReachableFromIsr(te.decl.namePtr, te.decl.nameLen)) res.isIsrTouched = 1;
            if (this.hasIsrName(te.decl.namePtr, te.decl.nameLen)) res.isIsrTouched = 1;
            if (isTypeReachableFromWorker(te.decl.namePtr, te.decl.nameLen)) res.isWorkerTouched = 1;
            if (loc.isMmioHandle != 0 || te.layoutSensitive != 0) {
              res.useStaticLockWord = 1;
              return res;
            }
            if (te.decl.kind == NodeKind.Struct && loc.isPtr == 0) {
              diagErrorAtFileId(expr.fileId, expr.line, expr.col, String.fromCString("cannot synchronize on local value copy" as usize));
              return null;
            }
            res.useInstanceLockField = 1;
            return res;
          }
        }
        if (loc.isMmioHandle != 0) {
          res.useStaticLockWord = 1;
          return res;
        }
        if (loc.isPtr != 0) {
          res.useStaticLockWord = 1;
          return res;
        }
        res.useStaticLockWord = 1;
        return res;
      }

      if (this.hasGlobal(expr.namePtr, expr.nameLen)) {
        if (this.hasIsrName(expr.namePtr, expr.nameLen)) res.isIsrTouched = 1;
        res.useStaticLockWord = 1;
        return res;
      }

      let te = this.findType(expr.namePtr, expr.nameLen);
      if (te != null && te.isMmio != 0) {
        if (this.hasIsrName(expr.namePtr, expr.nameLen)) res.isIsrTouched = 1;
        res.typeEntry = te;
        res.useStaticLockWord = 1;
        return res;
      }

      // Fallback for module-mangled / externally imported shared globals
      if (this.hasIsrName(expr.namePtr, expr.nameLen)) res.isIsrTouched = 1;
      res.useStaticLockWord = 1;
      return res;
    }

    if (k == NodeKind.Member || k == NodeKind.Unary || k == NodeKind.Index) {
      res.useStaticLockWord = 1;
      let root = expr;
      while (root.kind == NodeKind.Member && root.left != null) root = root.left;
      if (root.kind == NodeKind.Ident && this.hasIsrName(root.namePtr, root.nameLen)) {
        res.isIsrTouched = 1;
      }
      return res;
    }

    let _unused = syncNode;
    diagErrorAtFileId(expr.fileId, expr.line, expr.col, String.fromCString("cannot synchronize on local value copy" as usize));
    return null;
  }

  checkBodyEffects(node: AstNode?, reqMask: i32, modeLabel: u8*, depth: i32): void {
    if (node == null || depth > MAX_SYNC_DEPTH) return;
    if (node.kind == NodeKind.Call && node.left != null && node.left.kind == NodeKind.Ident) {
      let cal = node.left;
      let mask = fnEffectMaskByName(cal.namePtr, cal.nameLen);
      let viol = mask & reqMask;
      if (viol != 0) {
        let mb = new ByteBuffer(160);
        mb.writeString("call to '" as u8*);
        mb.writeView(cal.nameView());
        mb.writeString("' violates " as u8*);
        mb.writeString(modeLabel);
        mb.writeString(" synchronized block constraints" as u8*);
        if ((viol & EFF_NO_ALLOC) != 0) mb.writeString(" (allocates)" as u8*);
        if ((viol & EFF_NO_BLOCK) != 0) mb.writeString(" (blocks)" as u8*);
        diagErrorAtFileId(node.fileId, node.line, node.col, mb.toView());
      }
    }
    this.checkBodyEffects(node.left, reqMask, modeLabel, depth + 1);
    this.checkBodyEffects(node.right, reqMask, modeLabel, depth + 1);
    this.checkBodyEffects(node.extra, reqMask, modeLabel, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.checkBodyEffects(ch, reqMask, modeLabel, depth + 1);
      ch = ch.next;
    }
  }

  buildLockPtrExpr(t: SyncTargetResolved, ln: i32, cl: i32): AstNode? {
    if (t.useExplicitStateField != 0) {
      let cloned = cloneAstTree(t.expr, 0);
      if (cloned != null) {
        return makeAddrOf(makeMember(cloned, "state" as usize, 5, ln, cl), ln, cl);
      }
    }
    if (t.useInstanceLockField != 0) {
      if (t.typeEntry != null) {
        this.ensureLockFieldOnType(t.typeEntry);
      }
      let cloned = cloneAstTree(t.expr, 0);
      if (cloned != null) {
        return makeAddrOf(makeMember(cloned, "__lock" as usize, 6, ln, cl), ln, cl);
      }
    }
    if (this.hasAllocFn && !this.targetIsKernel && !this.targetIsEmbedded) {
      let gName = this.getOrCreateStaticLockGlobal(t.key, ln, cl);
      return makeAddrOf(makeMember(makeIdent(gName.data as usize, gName.len as i32, ln, cl), "word" as usize, 4, ln, cl), ln, cl);
    }
    this.needStaticLockPtrHelper = true;
    let slotId = this.getOrCreateStaticLockSlot(t.key);
    let slotCall = makeCall(makeIdent("__sync_static_lock_ptr" as usize, 22, ln, cl), ln, cl);
    appendChild(slotCall, makeInt(slotId, ln, cl));
    return slotCall;
  }

  lowerSyncStmt(syncNode: AstNode): AstNode {
    let ln = syncNode.line;
    let cl = syncNode.col;
    let rawBody = syncNode.right;
    let bodyBlk: AstNode = rawBody if rawBody != null else makeBlock(ln, cl);

    // Validate and deduplicate target list.
    let targetExpr = syncNode.firstChild;
    if (targetExpr == null) {
      diagErrorAtFileId(syncNode.fileId, ln, cl, String.fromCString("synchronized statement requires at least one lock target" as usize));
      return bodyBlk;
    }

    let targetsHead: SyncTargetResolved? = null;
    let targetsTail: SyncTargetResolved? = null;
    let targetCount = 0;
    let anyIsr = false;
    let anyWorker = false;

    while (targetExpr != null) {
      let nxt = targetExpr.next;
      targetExpr.next = null;
      let res = this.validateAndResolveTarget(targetExpr, syncNode);
      if (res != null) {
        // Deduplicate identical keys to avoid self-deadlock on `synchronized (a, a)`.
        let dup = false;
        let dc = targetsHead;
        while (dc != null) {
          if (res.key.len > 0 && dc.key.equals(res.key)) {
            dup = true;
            break;
          }
          dc = dc.next;
        }
        if (!dup) {
          if (res.isIsrTouched != 0) anyIsr = true;
          if (res.isWorkerTouched != 0) anyWorker = true;
          if (targetsTail == null) targetsHead = res;
          else targetsTail.next = res;
          targetsTail = res;
          targetCount += 1;
        }
      }
      targetExpr = nxt;
    }

    // Lower nested `synchronized` blocks inside the body first.
    let savedLocals = this.localsHead;
    this.lowerBodyChildren(bodyBlk, 0);
    this.localsHead = savedLocals;

    if (targetCount == 0) {
      return bodyBlk;
    }

    // Select hardware protocol (Modes 0..5).
    let hasAwait = syncNodeHasAwait(bodyBlk, 0);
    let mode = SYNC_MODE_ELIDE;
    if (hasAwait) {
      mode = SYNC_MODE_ASYNC;
    } else if (anyIsr && this.targetIsEmbedded) {
      mode = SYNC_MODE_IRQ;
    } else if (anyIsr && this.targetIsKernel) {
      mode = SYNC_MODE_SPIN_IRQ;
    } else if (anyIsr && !this.hasWorkerRoots) {
      mode = SYNC_MODE_IRQ;
    } else if (anyIsr) {
      mode = SYNC_MODE_SPIN_IRQ;
    } else if ((this.targetIsKernel || this.targetIsRealtime) && anyWorker) {
      mode = SYNC_MODE_SPIN;
    } else if (anyWorker) {
      mode = SYNC_MODE_MUTEX;
    } else {
      mode = SYNC_MODE_ELIDE;
    }

    // Mode 5: await inside synchronized block.
    if (mode == SYNC_MODE_ASYNC) {
      if (anyIsr || this.targetIsKernel || this.targetIsRealtime) {
        diagErrorAtFileId(
          syncNode.fileId,
          ln,
          cl,
          String.fromCString("cannot await inside synchronized block on ISR- or spinlock-protected target" as usize)
        );
      }
      this.needAsyncHelpers = true;
      return syncNode;
    }

    // Mode 0: unshared & not ISR-reachable -> elide to `{ body }`.
    if (mode == SYNC_MODE_ELIDE) {
      return bodyBlk;
    }

    // Enforce mode-specific effect constraints on calls in the body.
    if (mode == SYNC_MODE_IRQ) {
      this.checkBodyEffects(bodyBlk, EFF_ISR_SAFE, "ISR-safe" as u8*, 0);
    } else if (mode == SYNC_MODE_SPIN_IRQ) {
      this.checkBodyEffects(bodyBlk, EFF_NO_BLOCK | EFF_NO_ALLOC, "spinlock IRQ-safe" as u8*, 0);
    } else if (mode == SYNC_MODE_SPIN) {
      this.checkBodyEffects(bodyBlk, EFF_NO_BLOCK, "spinlock" as u8*, 0);
    }

    let outer = makeBlock(ln, cl);

    // Mode 1: IRQ save/restore (0 lock bytes).
    if (mode == SYNC_MODE_IRQ) {
      this.needIrqHelpers = true;
      let tid = this.nextTmpId;
      this.nextTmpId += 1;
      let irqName = makeIndexedIdentName("__irq_" as usize, 6, tid);
      let irqCall = makeCall(makeIdent("__sync_irq_save" as usize, 15, ln, cl), ln, cl);
      let irqLet = makeLet(irqName.data as usize, irqName.len as i32, irqCall, ln, cl);
      appendChild(outer, irqLet);
      appendChild(outer, makeDeferCall1("__sync_irq_restore" as u8*, 18, makeIdent(irqName.data as usize, irqName.len as i32, ln, cl), ln, cl));
      appendChild(outer, bodyBlk);
      return outer;
    }

    // Build lock pointer expressions for Modes 2, 3, 4.
    let ptrNodesHead: AstNode? = null;
    let ptrNodesTail: AstNode? = null;
    let ptrCount = 0;
    let curT = targetsHead;
    while (curT != null) {
      let lp = this.buildLockPtrExpr(curT, ln, cl);
      if (lp != null) {
        lp.next = null;
        if (ptrNodesTail == null) ptrNodesHead = lp;
        else ptrNodesTail.next = lp;
        ptrNodesTail = lp;
        ptrCount += 1;
      }
      curT = curT.next;
    }

    // If lock pointer cannot be materialized without heap on freestanding/kernel/standalone without alloc,
    // emit IRQ save/restore + full fence fallback (zero allocations, zero unresolved symbols).
    if (ptrCount == 0) {
      this.needIrqHelpers = true;
      let tid = this.nextTmpId;
      this.nextTmpId += 1;
      let irqName = makeIndexedIdentName("__irq_" as usize, 6, tid);
      let irqCall = makeCall(makeIdent("__sync_irq_save" as usize, 15, ln, cl), ln, cl);
      let irqLet = makeLet(irqName.data as usize, irqName.len as i32, irqCall, ln, cl);
      appendChild(outer, irqLet);
      appendChild(outer, makeDeferCall1("__sync_irq_restore" as u8*, 18, makeIdent(irqName.data as usize, irqName.len as i32, ln, cl), ln, cl));
      appendChild(outer, bodyBlk);
      return outer;
    }

    // Store lock pointers into local temporaries `__lp_<id>`.
    let lpNamesHead: SyncNameNode? = null;
    let lpNamesTail: SyncNameNode? = null;
    let curPtr = ptrNodesHead;
    while (curPtr != null) {
      let nxt = curPtr.next;
      curPtr.next = null;
      let tid = this.nextTmpId;
      this.nextTmpId += 1;
      let lpName = makeIndexedIdentName("__lp_" as usize, 5, tid);
      let lpLet = makeLet(lpName.data as usize, lpName.len as i32, curPtr, ln, cl);
      lpLet.typeNode = makePtrI32Type(ln, cl);
      appendChild(outer, lpLet);
      let nn = new SyncNameNode(lpName.data as usize, lpName.len as i32, null);
      if (lpNamesTail == null) lpNamesHead = nn;
      else lpNamesTail.next = nn;
      lpNamesTail = nn;
      curPtr = nxt;
    }

    // Multi-target ascending address sort network for AB/BA deadlock freedom.
    if (ptrCount >= 2) {
      let aNode = lpNamesHead;
      while (aNode != null) {
        let bNode = aNode.next;
        while (bNode != null) {
          let cmp = newNode(NodeKind.Binary, ln, cl);
          cmp.op = TK_GT;
          cmp.left = makeCastUsize(makeIdent(aNode.ptr, aNode.len, ln, cl), ln, cl);
          cmp.right = makeCastUsize(makeIdent(bNode.ptr, bNode.len, ln, cl), ln, cl);
          let swapBlk = makeBlock(ln, cl);
          let swTid = this.nextTmpId;
          this.nextTmpId += 1;
          let swName = makeIndexedIdentName("__lsw_" as usize, 6, swTid);
          let swLet = makeLet(swName.data as usize, swName.len as i32, makeIdent(aNode.ptr, aNode.len, ln, cl), ln, cl);
          swLet.typeNode = makePtrI32Type(ln, cl);
          appendChild(swapBlk, swLet);
          appendChild(swapBlk, makeExprStmt(makeAssign(makeIdent(aNode.ptr, aNode.len, ln, cl), makeIdent(bNode.ptr, bNode.len, ln, cl), ln, cl), ln, cl));
          appendChild(swapBlk, makeExprStmt(makeAssign(makeIdent(bNode.ptr, bNode.len, ln, cl), makeIdent(swName.data as usize, swName.len as i32, ln, cl), ln, cl), ln, cl));
          let ifSwap = newNode(NodeKind.If, ln, cl);
          ifSwap.left = cmp;
          ifSwap.right = swapBlk;
          appendChild(outer, ifSwap);
          bNode = bNode.next;
        }
        aNode = aNode.next;
      }
    }

    // Acquire sorted locks in ascending order and emit LIFO `defer` unlocks.
    let acqNode = lpNamesHead;
    let prevAcq: SyncNameNode? = null;
    while (acqNode != null) {
      let acqBlk = outer;
      if (prevAcq != null) {
        let neq = newNode(NodeKind.Binary, ln, cl);
        neq.op = TK_NEQ;
        neq.left = makeCastUsize(makeIdent(acqNode.ptr, acqNode.len, ln, cl), ln, cl);
        neq.right = makeCastUsize(makeIdent(prevAcq.ptr, prevAcq.len, ln, cl), ln, cl);
        let guardBlk = makeBlock(ln, cl);
        let ifNode = newNode(NodeKind.If, ln, cl);
        ifNode.left = neq;
        ifNode.right = guardBlk;
        appendChild(outer, ifNode);
        acqBlk = guardBlk;
      }
      if (mode == SYNC_MODE_SPIN_IRQ) {
        this.needSpinIrqHelpers = true;
        this.needSpinHelpers = true;
        this.needIrqHelpers = true;
        let flTid = this.nextTmpId;
        this.nextTmpId += 1;
        let flName = makeIndexedIdentName("__fl_" as usize, 5, flTid);
        let acqCall = makeCall(makeIdent("__sync_spin_lock_irq_save" as usize, 25, ln, cl), ln, cl);
        appendChild(acqCall, makeIdent(acqNode.ptr, acqNode.len, ln, cl));
        appendChild(acqBlk, makeLet(flName.data as usize, flName.len as i32, acqCall, ln, cl));
        appendChild(
          acqBlk,
          makeDeferCall2(
            "__sync_spin_unlock_irq_restore" as u8*,
            30,
            makeIdent(acqNode.ptr, acqNode.len, ln, cl),
            makeIdent(flName.data as usize, flName.len as i32, ln, cl),
            ln,
            cl
          )
        );
      } else if (mode == SYNC_MODE_SPIN) {
        this.needSpinHelpers = true;
        let acqCall = makeCall(makeIdent("__sync_spin_lock" as usize, 16, ln, cl), ln, cl);
        appendChild(acqCall, makeIdent(acqNode.ptr, acqNode.len, ln, cl));
        appendChild(acqBlk, makeExprStmt(acqCall, ln, cl));
        appendChild(acqBlk, makeDeferCall1("__sync_spin_unlock" as u8*, 18, makeIdent(acqNode.ptr, acqNode.len, ln, cl), ln, cl));
      } else {
        this.needMutexHelpers = true;
        let acqCall = makeCall(makeIdent("__sync_mutex_lock" as usize, 17, ln, cl), ln, cl);
        appendChild(acqCall, makeIdent(acqNode.ptr, acqNode.len, ln, cl));
        appendChild(acqBlk, makeExprStmt(acqCall, ln, cl));
        appendChild(acqBlk, makeDeferCall1("__sync_mutex_unlock" as u8*, 19, makeIdent(acqNode.ptr, acqNode.len, ln, cl), ln, cl));
      }
      prevAcq = acqNode;
      acqNode = acqNode.next;
    }

    appendChild(outer, bodyBlk);
    return outer;
  }

  rewriteStmtSlot(node: AstNode?, depth: i32): AstNode? {
    if (node == null || depth > MAX_SYNC_DEPTH) return node;
    let k = node.kind;
    if (k == NodeKind.SyncStmt) {
      return this.lowerSyncStmt(node);
    }
    if (k == NodeKind.Call && node.left != null && node.left.kind == NodeKind.Ident) {
      if (syncSliceEqLit(node.left.namePtr, node.left.nameLen, "__sync_async_lock" as u8*, 17)) {
        this.needAsyncHelpers = true;
        let fn = this.curFn;
        if ((fn != null && (fnHasInterruptAnn(fn) || isFnReachableFromIsr(fn))) || this.targetIsKernel || this.targetIsRealtime) {
          diagErrorAtFileId(
            node.fileId,
            node.line,
            node.col,
            String.fromCString("cannot await inside synchronized block on ISR- or spinlock-protected target" as usize)
          );
        }
      }
    }
    if (k == NodeKind.Block) {
      let saved = this.localsHead;
      this.lowerBodyChildren(node, depth + 1);
      this.localsHead = saved;
      return node;
    }
    if (k == NodeKind.Let) {
      node.right = this.rewriteStmtSlot(node.right, depth + 1);
      this.pushLocalFromTypeNode(node.namePtr, node.nameLen, node.typeNode, node.right);
      return node;
    }
    if (k == NodeKind.If) {
      node.left = this.rewriteStmtSlot(node.left, depth + 1);
      node.right = this.rewriteStmtSlot(node.right, depth + 1);
      node.extra = this.rewriteStmtSlot(node.extra, depth + 1);
      return node;
    }
    if (k == NodeKind.While || k == NodeKind.ForIn) {
      let saved = this.localsHead;
      node.left = this.rewriteStmtSlot(node.left, depth + 1);
      node.right = this.rewriteStmtSlot(node.right, depth + 1);
      this.localsHead = saved;
      return node;
    }
    if (k == NodeKind.For) {
      let saved = this.localsHead;
      node.extra = this.rewriteStmtSlot(node.extra, depth + 1);
      node.left = this.rewriteStmtSlot(node.left, depth + 1);
      node.right = this.rewriteStmtSlot(node.right, depth + 1);
      this.lowerBodyChildren(node, depth + 1);
      this.localsHead = saved;
      return node;
    }
    if (k == NodeKind.Try) {
      node.left = this.rewriteStmtSlot(node.left, depth + 1);
      node.right = this.rewriteStmtSlot(node.right, depth + 1);
      node.extra = this.rewriteStmtSlot(node.extra, depth + 1);
      return node;
    }
    node.left = this.rewriteStmtSlot(node.left, depth + 1);
    node.right = this.rewriteStmtSlot(node.right, depth + 1);
    node.extra = this.rewriteStmtSlot(node.extra, depth + 1);
    this.lowerBodyChildren(node, depth + 1);
    return node;
  }

  lowerBodyChildren(parent: AstNode, depth: i32): void {
    let prev: AstNode? = null;
    let cur = parent.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      let repl = this.rewriteStmtSlot(cur, depth + 1);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) parent.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      } else {
        if (prev == null) parent.firstChild = nxt;
        else prev.next = nxt;
      }
      cur = nxt;
    }
  }

  hasFnNamed(name: u8*, len: i32): bool {
    let d = this.prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && syncSliceEqLit(d.namePtr, d.nameLen, name, len)) return true;
      d = d.next;
    }
    return false;
  }

  hasTypeNamed(name: u8*, len: i32): bool {
    let d = this.prog.firstChild;
    while (d != null) {
      if ((d.kind == NodeKind.Class || d.kind == NodeKind.Struct) && syncSliceEqLit(d.namePtr, d.nameLen, name, len)) {
        return true;
      }
      d = d.next;
    }
    return false;
  }

  injectHelpers(): void {
    if (this.needStaticLockPtrHelper && !this.hasFnNamed("__sync_static_lock_ptr" as u8*, 22)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.op = DECL_FLAG_UNSAFE;
      fn.namePtr = "__sync_static_lock_ptr" as usize;
      fn.nameLen = 22;
      fn.extra = makePtrI32Type(1, 1);
      appendChild(fn, makeParam("slot" as usize, 4, makeType("i32" as usize, 3, 1, 1), 1, 1));
      let b = makeBlock(1, 1);
      b.op = BLOCK_FLAG_UNSAFE;
      let mul = newNode(NodeKind.Binary, 1, 1);
      mul.op = TK_STAR;
      mul.left = makeIdent("slot" as usize, 4, 1, 1);
      mul.right = makeInt(4, 1, 1);
      let add = newNode(NodeKind.Binary, 1, 1);
      add.op = TK_PLUS;
      add.left = makeInt(SYNC_STATIC_LOCK_BASE as i32, 1, 1);
      add.right = mul;
      let cst = newNode(NodeKind.Cast, 1, 1);
      cst.left = add;
      cst.typeNode = makePtrI32Type(1, 1);
      let ret = newNode(NodeKind.Return, 1, 1);
      ret.left = cst;
      appendChild(b, ret);
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needLockWordClass && !this.hasTypeNamed("__SyncLockWord" as u8*, 14)) {
      let cls = newNode(NodeKind.Class, 1, 1);
      cls.namePtr = "__SyncLockWord" as usize;
      cls.nameLen = 14;
      let fld = makeField("word" as usize, 4, makeType("i32" as usize, 3, 1, 1), 1, 1);
      fld.right = makeInt(0, 1, 1);
      appendChild(cls, fld);
      cls.next = this.prog.firstChild;
      this.prog.firstChild = cls;
    }

    if (this.needIrqHelpers && !this.hasFnNamed("__sync_irq_save" as u8*, 15)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_irq_save" as usize;
      fn.nameLen = 15;
      fn.extra = makeType("i32" as usize, 3, 1, 1);
      let b = makeBlock(1, 1);
      let fc = makeCall(makeIdent("fence" as usize, 5, 1, 1), 1, 1);
      appendChild(fc, makeInt(0, 1, 1));
      appendChild(b, makeExprStmt(fc, 1, 1));
      let ret = newNode(NodeKind.Return, 1, 1);
      ret.left = makeInt(0, 1, 1);
      appendChild(b, ret);
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needIrqHelpers && !this.hasFnNamed("__sync_irq_restore" as u8*, 18)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_irq_restore" as usize;
      fn.nameLen = 18;
      fn.extra = makeType("void" as usize, 4, 1, 1);
      appendChild(fn, makeParam("flags" as usize, 5, makeType("i32" as usize, 3, 1, 1), 1, 1));
      let b = makeBlock(1, 1);
      let fc = makeCall(makeIdent("fence" as usize, 5, 1, 1), 1, 1);
      appendChild(fc, makeInt(0, 1, 1));
      appendChild(b, makeExprStmt(fc, 1, 1));
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needSpinHelpers && !this.hasFnNamed("__sync_spin_lock" as u8*, 16)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_spin_lock" as usize;
      fn.nameLen = 16;
      fn.extra = makeType("void" as usize, 4, 1, 1);
      appendChild(fn, makeParam("lock" as usize, 4, makePtrI32Type(1, 1), 1, 1));
      let b = makeBlock(1, 1);
      let cas = makeCall(makeIdent("atomicCas" as usize, 9, 1, 1), 1, 1);
      appendChild(cas, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(cas, makeInt(0, 1, 1));
      appendChild(cas, makeInt(1, 1, 1));
      appendChild(cas, makeInt(0, 1, 1));
      let cond = newNode(NodeKind.Binary, 1, 1);
      cond.op = TK_NEQ;
      cond.left = cas;
      cond.right = makeInt(0, 1, 1);
      let wh = newNode(NodeKind.While, 1, 1);
      wh.left = cond;
      wh.right = makeBlock(1, 1);
      appendChild(b, wh);
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needSpinHelpers && !this.hasFnNamed("__sync_spin_unlock" as u8*, 18)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_spin_unlock" as usize;
      fn.nameLen = 18;
      fn.extra = makeType("void" as usize, 4, 1, 1);
      appendChild(fn, makeParam("lock" as usize, 4, makePtrI32Type(1, 1), 1, 1));
      let b = makeBlock(1, 1);
      let st = makeCall(makeIdent("atomicStore" as usize, 11, 1, 1), 1, 1);
      appendChild(st, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(st, makeInt(0, 1, 1));
      appendChild(st, makeInt(0, 1, 1));
      appendChild(b, makeExprStmt(st, 1, 1));
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needSpinIrqHelpers && !this.hasFnNamed("__sync_spin_lock_irq_save" as u8*, 25)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_spin_lock_irq_save" as usize;
      fn.nameLen = 25;
      fn.extra = makeType("i32" as usize, 3, 1, 1);
      appendChild(fn, makeParam("lock" as usize, 4, makePtrI32Type(1, 1), 1, 1));
      let b = makeBlock(1, 1);
      let ic = makeCall(makeIdent("__sync_irq_save" as usize, 15, 1, 1), 1, 1);
      appendChild(b, makeLet("flags" as usize, 5, ic, 1, 1));
      let sc = makeCall(makeIdent("__sync_spin_lock" as usize, 16, 1, 1), 1, 1);
      appendChild(sc, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(b, makeExprStmt(sc, 1, 1));
      let ret = newNode(NodeKind.Return, 1, 1);
      ret.left = makeIdent("flags" as usize, 5, 1, 1);
      appendChild(b, ret);
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needSpinIrqHelpers && !this.hasFnNamed("__sync_spin_unlock_irq_restore" as u8*, 30)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_spin_unlock_irq_restore" as usize;
      fn.nameLen = 30;
      fn.extra = makeType("void" as usize, 4, 1, 1);
      appendChild(fn, makeParam("lock" as usize, 4, makePtrI32Type(1, 1), 1, 1));
      appendChild(fn, makeParam("flags" as usize, 5, makeType("i32" as usize, 3, 1, 1), 1, 1));
      let b = makeBlock(1, 1);
      let sc = makeCall(makeIdent("__sync_spin_unlock" as usize, 18, 1, 1), 1, 1);
      appendChild(sc, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(b, makeExprStmt(sc, 1, 1));
      let rc = makeCall(makeIdent("__sync_irq_restore" as usize, 18, 1, 1), 1, 1);
      appendChild(rc, makeIdent("flags" as usize, 5, 1, 1));
      appendChild(b, makeExprStmt(rc, 1, 1));
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needMutexHelpers && !this.hasFnNamed("__sync_mutex_lock" as u8*, 17)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_mutex_lock" as usize;
      fn.nameLen = 17;
      fn.extra = makeType("void" as usize, 4, 1, 1);
      appendChild(fn, makeParam("lock" as usize, 4, makePtrI32Type(1, 1), 1, 1));
      let b = makeBlock(1, 1);
      // Fast path: CAS(0 -> 1); if contended, park in 3-state futex slow path.
      let cas0 = makeCall(makeIdent("atomicCas" as usize, 9, 1, 1), 1, 1);
      appendChild(cas0, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(cas0, makeInt(0, 1, 1));
      appendChild(cas0, makeInt(1, 1, 1));
      appendChild(cas0, makeInt(0, 1, 1));
      let fastIf = newNode(NodeKind.If, 1, 1);
      let neq0 = newNode(NodeKind.Binary, 1, 1);
      neq0.op = TK_NEQ;
      neq0.left = cas0;
      neq0.right = makeInt(0, 1, 1);
      fastIf.left = neq0;
      let slowBlk = makeBlock(1, 1);
      // Slow path: while (atomicExchange(lock, 2, 0) != 0) { atomicWait32(lock, 2, -1); }
      let xchg = makeCall(makeIdent("atomicExchange" as usize, 14, 1, 1), 1, 1);
      appendChild(xchg, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(xchg, makeInt(2, 1, 1));
      appendChild(xchg, makeInt(0, 1, 1));
      let wCond = newNode(NodeKind.Binary, 1, 1);
      wCond.op = TK_NEQ;
      wCond.left = xchg;
      wCond.right = makeInt(0, 1, 1);
      let wBody = makeBlock(1, 1);
      let waitCall = makeCall(makeIdent("atomicWait32" as usize, 12, 1, 1), 1, 1);
      appendChild(waitCall, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(waitCall, makeInt(2, 1, 1));
      appendChild(waitCall, makeInt(-1, 1, 1));
      appendChild(wBody, makeExprStmt(waitCall, 1, 1));
      let wh = newNode(NodeKind.While, 1, 1);
      wh.left = wCond;
      wh.right = wBody;
      appendChild(slowBlk, wh);
      fastIf.right = slowBlk;
      appendChild(b, fastIf);
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needMutexHelpers && !this.hasFnNamed("__sync_mutex_unlock" as u8*, 19)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_mutex_unlock" as usize;
      fn.nameLen = 19;
      fn.extra = makeType("void" as usize, 4, 1, 1);
      appendChild(fn, makeParam("lock" as usize, 4, makePtrI32Type(1, 1), 1, 1));
      let b = makeBlock(1, 1);
      let xchg = makeCall(makeIdent("atomicExchange" as usize, 14, 1, 1), 1, 1);
      appendChild(xchg, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(xchg, makeInt(0, 1, 1));
      appendChild(xchg, makeInt(0, 1, 1));
      appendChild(b, makeLet("prev" as usize, 4, xchg, 1, 1));
      let cmp = newNode(NodeKind.Binary, 1, 1);
      cmp.op = TK_GT;
      cmp.left = makeIdent("prev" as usize, 4, 1, 1);
      cmp.right = makeInt(1, 1, 1);
      let nBlk = makeBlock(1, 1);
      let nCall = makeCall(makeIdent("atomicNotify" as usize, 12, 1, 1), 1, 1);
      appendChild(nCall, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(nCall, makeInt(1, 1, 1));
      appendChild(nBlk, makeExprStmt(nCall, 1, 1));
      let ifNode = newNode(NodeKind.If, 1, 1);
      ifNode.left = cmp;
      ifNode.right = nBlk;
      appendChild(b, ifNode);
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needAsyncHelpers && !this.hasFnNamed("__sync_async_lock" as u8*, 17)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_async_lock" as usize;
      fn.nameLen = 17;
      fn.extra = makeType("bool" as usize, 4, 1, 1);
      appendChild(fn, makeParam("lock" as usize, 4, makePtrI32Type(1, 1), 1, 1));
      let b = makeBlock(1, 1);
      let ret = newNode(NodeKind.Return, 1, 1);
      ret.left = makeBool(1, 1, 1);
      appendChild(b, ret);
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }

    if (this.needAsyncHelpers && !this.hasFnNamed("__sync_async_unlock" as u8*, 19)) {
      let fn = newNode(NodeKind.Fn, 1, 1);
      fn.namePtr = "__sync_async_unlock" as usize;
      fn.nameLen = 19;
      fn.extra = makeType("void" as usize, 4, 1, 1);
      appendChild(fn, makeParam("lock" as usize, 4, makePtrI32Type(1, 1), 1, 1));
      let b = makeBlock(1, 1);
      let st = makeCall(makeIdent("atomicStore" as usize, 11, 1, 1), 1, 1);
      appendChild(st, makeIdent("lock" as usize, 4, 1, 1));
      appendChild(st, makeInt(0, 1, 1));
      appendChild(st, makeInt(0, 1, 1));
      appendChild(b, makeExprStmt(st, 1, 1));
      fn.right = b;
      fn.next = this.prog.firstChild;
      this.prog.firstChild = fn;
    }
  }

  run(): void {
    this.collectDecls();
    this.collectIsrTouches();

    let d = this.prog.firstChild;
    while (d != null) {
      if (!isSyncStdlibFileId(d.fileId)) {
        if (d.kind == NodeKind.Fn && d.right != null) {
          this.curFn = d;
          this.curEnclosingType = null;
          this.localsHead = null;
          let p = d.firstChild;
          while (p != null) {
            if (p.kind == NodeKind.Param) {
              this.pushLocalFromTypeNode(p.namePtr, p.nameLen, p.typeNode, null);
            }
            p = p.next;
          }
          d.right = this.rewriteStmtSlot(d.right, 0);
        } else if (d.kind == NodeKind.Class || d.kind == NodeKind.Struct) {
          let te = this.findType(d.namePtr, d.nameLen);
          let m = d.firstChild;
          while (m != null) {
            if (m.kind == NodeKind.Fn && m.right != null) {
              this.curFn = m;
              this.curEnclosingType = te;
              this.localsHead = null;
              let p = m.firstChild;
              while (p != null) {
                if (p.kind == NodeKind.Param) {
                  this.pushLocalFromTypeNode(p.namePtr, p.nameLen, p.typeNode, null);
                }
                p = p.next;
              }
              m.right = this.rewriteStmtSlot(m.right, 0);
            }
            m = m.next;
          }
        }
      }
      d = d.next;
    }

    this.injectHelpers();
  }
}

export function lowerSynchronized(prog: AstNode): void {
  let ctx = new SyncLowerCtx(prog);
  ctx.run();
}

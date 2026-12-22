// SPDX-License-Identifier: AGPL-3.0-or-later
// Effect & Capability Lattice Verification Pass (`passes/effects.ms`).
//
// Runs after `monomorphProgram` and before `analyzeAndLowerAllocations` / `lowerNewExprs` / `lowerThrows`
// so `NodeKind.NewExpr`, `NodeKind.Throw`, `fn.throwsType`, and `DECL_FLAG_RETHROWS` are all visible.
//
// Supported annotations:
//   - `@effects(no_alloc, no_throws, no_block, no_unsafe, no_recursion, pure, isr_safe)`
//   - `@profile(realtime | kernel | embedded | pure)` (on functions or top-level module)
//   - `@module(realtime | kernel | embedded | pure | no_alloc | no_throws | no_block | no_unsafe | no_recursion | isr_safe)`
//   - `@interrupt` / `@interrupt(...)` (enforces `isr_safe`: `no_alloc | no_block | no_throws`)
//   - `@task(...)` (validates task metadata and enforces any specified effect/profile constraints)
//   - Shorthand annotation: `@pure`
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, CAST_FLAG_USER, NodeKind } from "../ir/ast";
import { diagErrorAtFileId } from "../diag";
import { TK_STAR } from "../parse/tokens";
import { inferExprTypeNodeRef } from "./monomorph";

// Effect / capability lattice bitmask (shared positions for required constraints and observed effects).
export const EFF_NONE: i32 = 0;
export const EFF_NO_ALLOC: i32 = 1; // forbids allocation (new, alloc, allocAligned, Heap.allocate, Arena.allocate, ...)
export const EFF_NO_THROWS: i32 = 2; // forbids throwing (throw, throws signature, calling throws fns)
export const EFF_NO_BLOCK: i32 = 4; // forbids blocking (atomicWait32/64, Mutex.lock, sleep, threadYield, ...)
export const EFF_NO_UNSAFE: i32 = 8; // forbids unsafe raw pointer ops (*p, volatileLoad/Store, load/store, as T*)
export const EFF_GLOBAL_WRITE: i32 = 16; // forbids writing to module globals (part of pure)
export const EFF_THREAD_SAFE: i32 = 32; // reserved for Wave 2A static thread-safety analysis
export const EFF_NO_RECURSION: i32 = 64; // forbids direct, mutual, or transitive recursion

export const EFF_ISR_SAFE: i32 = 7; // EFF_NO_ALLOC | EFF_NO_THROWS | EFF_NO_BLOCK (1 | 2 | 4)
export const EFF_PURE: i32 = 23; // EFF_NO_ALLOC | EFF_NO_THROWS | EFF_NO_BLOCK | EFF_GLOBAL_WRITE (1 | 2 | 4 | 16)

export const PROFILE_REALTIME: i32 = 7; // EFF_NO_ALLOC | EFF_NO_THROWS | EFF_NO_BLOCK
export const PROFILE_KERNEL: i32 = 3; // EFF_NO_ALLOC | EFF_NO_THROWS
export const PROFILE_EMBEDDED: i32 = 3; // EFF_NO_ALLOC | EFF_NO_THROWS
export const PROFILE_PURE: i32 = 23; // EFF_PURE
export const PROFILE_SERVER: i32 = 0; // EFF_NONE (allows allocation, throwing, and blocking)

const REQ_SRC_NONE: i32 = 0;
const REQ_SRC_EFFECTS: i32 = 1;
const REQ_SRC_PROFILE: i32 = 2;
const REQ_SRC_INTERRUPT: i32 = 3;
const REQ_SRC_TASK: i32 = 4;
const REQ_SRC_SHORTHAND: i32 = 5;
const REQ_SRC_MODULE: i32 = 6;

const MAX_SCAN_DEPTH: i32 = 128;

function isPtrTypeNode(ty: AstNode?): bool {
  if (ty == null) return false;
  if (ty.kind != NodeKind.TypeNamed) return false;
  return ty.nameView() == "ptr";
}

function unwrapEffectTypeNode(ty: AstNode?): AstNode? {
  let cur = ty;
  let steps = 0;
  while (cur != null && steps < 4) {
    let c = cur;
    if (c.kind == NodeKind.TypeNamed && c.firstChild != null) {
      let cn = c.nameView();
      if (cn == "opt" || cn == "ptr") {
        cur = c.firstChild;
        steps += 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

function parseEffectIdent(sv: String): i32 {
  switch (sv) {
    case "no_alloc":
      return EFF_NO_ALLOC;
    case "no_throws":
      return EFF_NO_THROWS;
    case "no_block":
      return EFF_NO_BLOCK;
    case "no_unsafe":
      return EFF_NO_UNSAFE;
    case "no_recursion":
      return EFF_NO_RECURSION;
    case "isr_safe":
      return EFF_ISR_SAFE;
    case "pure":
      return EFF_PURE;
    default:
      return -1;
  }
}

function parseProfileIdent(sv: String): i32 {
  switch (sv) {
    case "realtime":
      return PROFILE_REALTIME;
    case "kernel":
      return PROFILE_KERNEL;
    case "embedded":
      return PROFILE_EMBEDDED;
    case "pure":
      return PROFILE_PURE;
    case "server":
      return PROFILE_SERVER;
    default:
      return -1;
  }
}

function isDirectAllocFnName(name: String): bool {
  switch (name) {
    case "alloc":
    case "allocUninit":
    case "allocAligned":
    case "allocInPool":
    case "allocInPoolUninit":
    case "scratchAlloc":
    case "rcAlloc":
    case "Heap_allocate":
    case "Arena_allocate":
      return true;
    default:
      return false;
  }
}

function isDirectBlockFnName(name: String): bool {
  switch (name) {
    case "atomicWait32":
    case "atomicWait64":
    case "threadYield":
    case "threadJoin":
    case "sleep":
    case "sleepMs":
    case "futexWait":
    case "palSleep":
    case "palWait":
    case "palLock":
    case "Mutex_lock":
    case "RwLock_lockRead":
    case "RwLock_lockWrite":
    case "Condvar_wait":
    case "Semaphore_acquire":
      return true;
    default:
      return false;
  }
}

function isDirectUnsafeFnName(name: String): bool {
  switch (name) {
    case "volatileLoad":
    case "volatileStore":
    case "load":
    case "store":
    case "load8":
    case "load16":
    case "load32":
    case "load64":
    case "store8":
    case "store16":
    case "store32":
    case "store64":
    case "scratchMark":
    case "scratchReset":
    case "scratchAlloc":
    case "scratchAllocUninit":
    case "scratchMarkPool":
    case "scratchResetPool":
    case "scratchAllocPool":
    case "scratchAllocPoolUninit":
      return true;
    default:
      return false;
  }
}

class EffectFnEntry {
  fnNode: AstNode;
  reqMask: i32;
  directHas: i32;
  hasMask: i32;
  selfRecursive: i32;
  visitStamp: i32;
  reqSourceKind: i32;
  reqLabelPtr: usize;
  reqLabelLen: i32;
  outEdgesHead: EffectCallEdge?;
  dfsNext: EffectFnEntry?;
  hashNext: EffectFnEntry?;
  next: EffectFnEntry?;

  constructor(fnNode: AstNode) {
    this.fnNode = fnNode;
    this.reqMask = 0;
    this.directHas = 0;
    this.hasMask = 0;
    this.selfRecursive = 0;
    this.visitStamp = 0;
    this.reqSourceKind = REQ_SRC_NONE;
    this.reqLabelPtr = 0;
    this.reqLabelLen = 0;
    this.outEdgesHead = null;
    this.dfsNext = null;
    this.hashNext = null;
    this.next = null;
  }
}

class EffectCallEdge {
  caller: EffectFnEntry;
  callee: EffectFnEntry;
  callerNext: EffectCallEdge?;
  next: EffectCallEdge?;

  constructor(
    caller: EffectFnEntry,
    callee: EffectFnEntry,
    callerNext: EffectCallEdge?,
    next: EffectCallEdge?
  ) {
    this.caller = caller;
    this.callee = callee;
    this.callerNext = callerNext;
    this.next = next;
  }
}

class EffectGlobalEntry {
  namePtr: usize;
  nameLen: i32;
  typeNamePtr: usize;
  typeNameLen: i32;
  next: EffectGlobalEntry?;

  constructor(namePtr: usize, nameLen: i32, typeNamePtr: usize, typeNameLen: i32, next: EffectGlobalEntry?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.typeNamePtr = typeNamePtr;
    this.typeNameLen = typeNameLen;
    this.next = next;
  }
}

class EffectLocalEntry {
  namePtr: usize;
  nameLen: i32;
  typeNamePtr: usize;
  typeNameLen: i32;
  next: EffectLocalEntry?;

  constructor(namePtr: usize, nameLen: i32, typeNamePtr: usize, typeNameLen: i32, next: EffectLocalEntry?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.typeNamePtr = typeNamePtr;
    this.typeNameLen = typeNameLen;
    this.next = next;
  }
}

class ModuleEffectEntry {
  fileId: i32;
  reqMask: i32;
  sourceKind: i32;
  labelPtr: usize;
  labelLen: i32;
  next: ModuleEffectEntry?;

  constructor(fileId: i32, reqMask: i32, sourceKind: i32, labelPtr: usize, labelLen: i32, next: ModuleEffectEntry?) {
    this.fileId = fileId;
    this.reqMask = reqMask;
    this.sourceKind = sourceKind;
    this.labelPtr = labelPtr;
    this.labelLen = labelLen;
    this.next = next;
  }
}

const FN_BUCKET_COUNT: i32 = 4096;
const FN_BUCKET_MASK: u32 = 4095;

function fnv1aEffectBytes(ptr: usize, len: i32): u32 {
  let h: u32 = 2166136261u32;
  unsafe {
    let p = ptr as u8*;
    let i = 0;
    while (i < len) {
      h = (h ^ (p[i] as u32)) * 16777619u32;
      i += 1;
    }
  }
  return h;
}

function fnv1aEffectJoined(aPtr: usize, aLen: i32, sep: u8, bPtr: usize, bLen: i32): u32 {
  let h: u32 = 2166136261u32;
  unsafe {
    let ap = aPtr as u8*;
    let i = 0;
    while (i < aLen) {
      h = (h ^ (ap[i] as u32)) * 16777619u32;
      i += 1;
    }
    h = (h ^ (sep as u32)) * 16777619u32;
    let bp = bPtr as u8*;
    let j = 0;
    while (j < bLen) {
      h = (h ^ (bp[j] as u32)) * 16777619u32;
      j += 1;
    }
  }
  return h;
}

class EffectChecker {
  private prog: AstNode;
  private fnsHead: EffectFnEntry?;
  private fnsTail: EffectFnEntry?;
  private fnBuckets: usize*;
  private edgesHead: EffectCallEdge?;
  private globalsHead: EffectGlobalEntry?;
  private modEffectsHead: ModuleEffectEntry?;
  private localsHead: EffectLocalEntry?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.fnsHead = null;
    this.fnsTail = null;
    unsafe {
      let buckets = alloc((FN_BUCKET_COUNT as usize) * 8) as usize*;
      let i = 0;
      while (i < FN_BUCKET_COUNT) {
        buckets[i] = 0;
        i += 1;
      }
      this.fnBuckets = buckets;
    }
    this.edgesHead = null;
    this.globalsHead = null;
    this.modEffectsHead = null;
    this.localsHead = null;
  }

  private addFn(fnNode: AstNode): EffectFnEntry {
    let entry = new EffectFnEntry(fnNode);
    let tail = this.fnsTail;
    if (tail == null) this.fnsHead = entry;
    else tail.next = entry;
    this.fnsTail = entry;
    let slot = (fnv1aEffectBytes(fnNode.namePtr, fnNode.nameLen) & FN_BUCKET_MASK) as i32;
    unsafe {
      let prev = this.fnBuckets[slot];
      if (prev != 0) entry.hashNext = prev as EffectFnEntry;
      this.fnBuckets[slot] = entry as usize;
    }
    return entry;
  }

  private findFnByName(ptr: usize, len: i32): EffectFnEntry? {
    let slot = (fnv1aEffectBytes(ptr, len) & FN_BUCKET_MASK) as i32;
    let cur: EffectFnEntry? = null;
    unsafe {
      let p = this.fnBuckets[slot];
      if (p != 0) cur = p as EffectFnEntry;
    }
    while (cur != null) {
      let fn = cur.fnNode;
      if (fn.nameLen == len && bytesSliceEqual(fn.namePtr, len, ptr, len)) {
        return cur;
      }
      cur = cur.hashNext;
    }
    return null;
  }

  private findFnByJoinedName(typePtr: usize, typeLen: i32, methodPtr: usize, methodLen: i32): EffectFnEntry? {
    let totalLen = typeLen + 1 + methodLen;
    let slot = (fnv1aEffectJoined(typePtr, typeLen, 95u8, methodPtr, methodLen) & FN_BUCKET_MASK) as i32;
    let cur: EffectFnEntry? = null;
    unsafe {
      let p = this.fnBuckets[slot];
      if (p != 0) cur = p as EffectFnEntry;
    }
    while (cur != null) {
      let fn = cur.fnNode;
      if (fn.nameLen == totalLen) {
        unsafe { if (
          bytesSliceEqual(fn.namePtr, typeLen, typePtr, typeLen) &&
          ((fn.namePtr as u8*)[typeLen] as i32) == 95 && // '_'
          bytesSliceEqual(fn.namePtr + ((typeLen + 1) as usize), methodLen, methodPtr, methodLen)
        ) {
          return cur;
        } }
      }
      cur = cur.hashNext;
    }
    return null;
  }

  private findClassDecl(ptr: usize, len: i32): AstNode? {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Class && cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) {
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  private isClassOrStructDecl(ptr: usize, len: i32): bool {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (
        (cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct) &&
        cur.nameLen == len &&
        bytesSliceEqual(cur.namePtr, len, ptr, len)
      ) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  private findFnByTypeHierarchy(typePtr: usize, typeLen: i32, methodPtr: usize, methodLen: i32): EffectFnEntry? {
    let curPtr = typePtr;
    let curLen = typeLen;
    let steps = 0;
    while (steps < 32 && curLen > 0) {
      let found = this.findFnByJoinedName(curPtr, curLen, methodPtr, methodLen);
      if (found != null) return found;
      let cls = this.findClassDecl(curPtr, curLen);
      if (cls == null) break;
      let baseTy = cls.right;
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
      if (baseTy.nameLen == curLen && bytesSliceEqual(baseTy.namePtr, curLen, curPtr, curLen)) break;
      curPtr = baseTy.namePtr;
      curLen = baseTy.nameLen;
      steps += 1;
    }
    return null;
  }

  private checkDirectMemberEffect(typePtr: usize, typeLen: i32, mName: String, entry: EffectFnEntry): void {
    let tName = String.new(typePtr, typeLen as isize);
    if (mName == "allocate" && (tName == "Heap" || tName == "Arena")) {
      entry.directHas = entry.directHas | EFF_NO_ALLOC;
    }
    switch (mName) {
      case "lock":
        if (tName == "Mutex") entry.directHas = entry.directHas | EFF_NO_BLOCK;
        break;
      case "lockRead":
      case "lockWrite":
        if (tName == "RwLock") entry.directHas = entry.directHas | EFF_NO_BLOCK;
        break;
      case "wait":
        if (tName == "Condvar") entry.directHas = entry.directHas | EFF_NO_BLOCK;
        break;
      case "acquire":
        if (tName == "Semaphore") entry.directHas = entry.directHas | EFF_NO_BLOCK;
        break;
      default:
        break;
    }
  }

  private inferTypeNodeForExpr(curFn: AstNode?, expr: AstNode?): AstNode? {
    if (expr == null) return null;
    let inferred = unwrapEffectTypeNode(inferExprTypeNodeRef(this.prog, curFn, expr, 0));
    if (inferred != null && inferred.kind == NodeKind.TypeNamed && inferred.nameLen > 0) {
      return inferred;
    }
    if (expr.kind == NodeKind.Call) {
      let cal = expr.left;
      if (cal != null && cal.kind == NodeKind.Member && cal.nameView() == "new") {
        let b = cal.left;
        if (b != null && b.kind == NodeKind.Ident && b.nameLen > 0 && this.isClassOrStructDecl(b.namePtr, b.nameLen)) {
          return b;
        }
      }
    }
    return null;
  }

  private addCallEdge(caller: EffectFnEntry, callee: EffectFnEntry): void {
    if (caller == callee) {
      caller.selfRecursive = 1;
      return;
    }
    let edge = new EffectCallEdge(caller, callee, caller.outEdgesHead, this.edgesHead);
    caller.outEdgesHead = edge;
    this.edgesHead = edge;
  }

  private isGlobalName(ptr: usize, len: i32): bool {
    let cur = this.globalsHead;
    while (cur != null) {
      if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) return true;
      cur = cur.next;
    }
    return false;
  }

  private findGlobal(ptr: usize, len: i32): EffectGlobalEntry? {
    let cur = this.globalsHead;
    while (cur != null) {
      if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findLocal(ptr: usize, len: i32): EffectLocalEntry? {
    let cur = this.localsHead;
    while (cur != null) {
      if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private pushLocal(curFn: AstNode?, namePtr: usize, nameLen: i32, tyNode: AstNode?, initNode: AstNode?): void {
    if (nameLen <= 0) return;
    let tPtr: usize = 0;
    let tLen: i32 = 0;
    let unwrapped = unwrapEffectTypeNode(tyNode);
    if (unwrapped != null && unwrapped.kind == NodeKind.TypeNamed && unwrapped.nameLen > 0) {
      tPtr = unwrapped.namePtr;
      tLen = unwrapped.nameLen;
    } else if (initNode != null) {
      if (initNode.kind == NodeKind.NewExpr) {
        let nt = unwrapEffectTypeNode(initNode.typeNode);
        if (nt != null && nt.kind == NodeKind.TypeNamed && nt.nameLen > 0) {
          tPtr = nt.namePtr;
          tLen = nt.nameLen;
        }
      }
      if (tLen <= 0) {
        let inf = this.inferTypeNodeForExpr(curFn, initNode);
        if (inf != null && inf.nameLen > 0) {
          tPtr = inf.namePtr;
          tLen = inf.nameLen;
        }
      }
    }
    this.localsHead = new EffectLocalEntry(namePtr, nameLen, tPtr, tLen, this.localsHead);
  }

  private applyConstraint(entry: EffectFnEntry, mask: i32, srcKind: i32, labelPtr: usize, labelLen: i32): void {
    entry.reqMask = entry.reqMask | mask;
    if (mask != 0 && entry.reqSourceKind == REQ_SRC_NONE) {
      entry.reqSourceKind = srcKind;
      entry.reqLabelPtr = labelPtr;
      entry.reqLabelLen = labelLen;
    }
  }

  private parseAnnListInto(entry: EffectFnEntry, annHead: AstNode?): void {
    let cur = annHead;
    while (cur != null) {
      let an = cur;
      if (an.kind == NodeKind.Annotation) {
        switch (an.nameView()) {
          case "effects":
            let effArg = an.firstChild;
            while (effArg != null) {
              if (effArg.kind == NodeKind.Ident) {
                let eff = parseEffectIdent(effArg.nameView());
                if (eff < 0) {
                  let mb = new ByteBuffer(96);
                  mb.writeString("unknown effect '" as u8*);
                  mb.writeView(effArg.nameView());
                  mb.writeString("' in @effects(...)" as u8*);
                  diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
                } else {
                  this.applyConstraint(entry, eff, REQ_SRC_EFFECTS, effArg.namePtr, effArg.nameLen);
                }
              }
              effArg = effArg.next;
            }
            break;
          case "profile":
            let profArg = an.firstChild;
            if (profArg != null && profArg.kind == NodeKind.Ident) {
              let prof = parseProfileIdent(profArg.nameView());
              if (prof < 0) {
                let mb = new ByteBuffer(96);
                mb.writeString("unknown profile '" as u8*);
                mb.writeView(profArg.nameView());
                mb.writeString("' in @profile(...); expected realtime, kernel, embedded, pure, or server" as u8*);
                diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
              } else {
                this.applyConstraint(entry, prof, REQ_SRC_PROFILE, profArg.namePtr, profArg.nameLen);
              }
            } else if (an.extLen > 0) {
              let sv = an.extView();
              let prof = parseProfileIdent(sv);
              if (prof < 0) {
                let mb = new ByteBuffer(96);
                mb.writeString("unknown profile '" as u8*);
                mb.writeView(sv);
                mb.writeString("' in @profile(...); expected realtime, kernel, embedded, pure, or server" as u8*);
                diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
              } else {
                this.applyConstraint(entry, prof, REQ_SRC_PROFILE, an.extPtr, an.extLen);
              }
            } else {
              let profMsg: String = "@profile expects a profile name (realtime, kernel, embedded, pure, or server)";
              diagErrorAtFileId(an.fileId, an.line, an.col, profMsg);
            }
            break;
          case "interrupt":
            this.applyConstraint(entry, EFF_ISR_SAFE, REQ_SRC_INTERRUPT, "interrupt" as usize, 9);
            break;
          case "task":
            let taskArg = an.firstChild;
            while (taskArg != null) {
              if (taskArg.kind == NodeKind.Ident) {
                let eff = parseEffectIdent(taskArg.nameView());
                if (eff >= 0) {
                  this.applyConstraint(entry, eff, REQ_SRC_TASK, taskArg.namePtr, taskArg.nameLen);
                } else {
                  let prof = parseProfileIdent(taskArg.nameView());
                  if (prof >= 0) {
                    this.applyConstraint(entry, prof, REQ_SRC_TASK, taskArg.namePtr, taskArg.nameLen);
                  }
                }
              } else if (taskArg.kind == NodeKind.Prop && taskArg.nameView() == "profile") {
                let r = taskArg.right;
                if (r != null && r.kind == NodeKind.Ident) {
                  let prof = parseProfileIdent(r.nameView());
                  if (prof >= 0) {
                    this.applyConstraint(entry, prof, REQ_SRC_TASK, r.namePtr, r.nameLen);
                  } else {
                    let mb = new ByteBuffer(96);
                    mb.writeString("unknown profile '" as u8*);
                    mb.writeView(r.nameView());
                    mb.writeString("' in @task(profile: ...)" as u8*);
                    diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
                  }
                }
              }
              taskArg = taskArg.next;
            }
            break;
          case "pure":
            this.applyConstraint(entry, EFF_PURE, REQ_SRC_SHORTHAND, "pure" as usize, 4);
            break;
          default:
            break;
        }
      }
      cur = an.next;
    }
  }

  private parseTopModuleAnnotation(an: AstNode): void {
    switch (an.nameView()) {
      case "module":
        let modArg = an.firstChild;
        while (modArg != null) {
          if (modArg.kind == NodeKind.Ident) {
            let sv = modArg.nameView();
            let eff = parseEffectIdent(sv);
            if (eff >= 0) {
              this.modEffectsHead = new ModuleEffectEntry(an.fileId, eff, REQ_SRC_MODULE, modArg.namePtr, modArg.nameLen, this.modEffectsHead);
            } else {
              let prof = parseProfileIdent(sv);
              if (prof >= 0) {
                this.modEffectsHead = new ModuleEffectEntry(an.fileId, prof, REQ_SRC_MODULE, modArg.namePtr, modArg.nameLen, this.modEffectsHead);
              }
            }
          }
          modArg = modArg.next;
        }
        break;
      case "profile":
        let profArg = an.firstChild;
        if (profArg != null && profArg.kind == NodeKind.Ident) {
          let prof = parseProfileIdent(profArg.nameView());
          if (prof >= 0) {
            this.modEffectsHead = new ModuleEffectEntry(an.fileId, prof, REQ_SRC_PROFILE, profArg.namePtr, profArg.nameLen, this.modEffectsHead);
          }
        } else if (an.extLen > 0) {
          let prof = parseProfileIdent(an.extView());
          if (prof >= 0) {
            this.modEffectsHead = new ModuleEffectEntry(an.fileId, prof, REQ_SRC_PROFILE, an.extPtr, an.extLen, this.modEffectsHead);
          }
        }
        break;
      case "effects":
        let effArg = an.firstChild;
        while (effArg != null) {
          if (effArg.kind == NodeKind.Ident) {
            let eff = parseEffectIdent(effArg.nameView());
            if (eff >= 0) {
              this.modEffectsHead = new ModuleEffectEntry(an.fileId, eff, REQ_SRC_EFFECTS, effArg.namePtr, effArg.nameLen, this.modEffectsHead);
            }
          }
          effArg = effArg.next;
        }
        break;
      default:
        break;
    }
  }

  private checkGlobalWriteLhs(lhs: AstNode?, entry: EffectFnEntry, depth: i32): void {
    if (lhs == null || depth > 32) return;
    switch (lhs.kind) {
      case NodeKind.Ident:
        if (this.findLocal(lhs.namePtr, lhs.nameLen) == null && this.isGlobalName(lhs.namePtr, lhs.nameLen)) {
          entry.directHas = entry.directHas | EFF_GLOBAL_WRITE;
        }
        break;
      case NodeKind.Member:
      case NodeKind.OptMember:
      case NodeKind.Index:
        this.checkGlobalWriteLhs(lhs.left, entry, depth + 1);
        break;
      default:
        break;
    }
  }

  private scanNode(node: AstNode?, entry: EffectFnEntry, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    switch (node.kind) {
      case NodeKind.Block:
        let savedLocals = this.localsHead;
        let ch = node.firstChild;
        while (ch != null) {
          this.scanNode(ch, entry, depth + 1);
          ch = ch.next;
        }
        this.localsHead = savedLocals;
        break;
      case NodeKind.Let:
        this.scanNode(node.right, entry, depth + 1);
        this.pushLocal(entry.fnNode, node.namePtr, node.nameLen, node.typeNode, node.right);
        break;
      case NodeKind.Throw:
        entry.directHas = entry.directHas | EFF_NO_THROWS;
        this.scanNode(node.left, entry, depth + 1);
        break;
      case NodeKind.NewExpr:
        entry.directHas = entry.directHas | EFF_NO_ALLOC;
        let nt = unwrapEffectTypeNode(node.typeNode);
        if (nt != null && nt.kind == NodeKind.TypeNamed && nt.nameLen > 0) {
          let ctor = this.findFnByTypeHierarchy(nt.namePtr, nt.nameLen, "constructor" as usize, 11);
          if (ctor != null) this.addCallEdge(entry, ctor);
        }
        let newArg = node.firstChild;
        while (newArg != null) {
          this.scanNode(newArg, entry, depth + 1);
          newArg = newArg.next;
        }
        break;
      case NodeKind.RecordLit:
        let rid = node.left;
        if (rid != null && rid.kind == NodeKind.Ident && rid.nameLen > 0) {
          if (this.findClassDecl(rid.namePtr, rid.nameLen) != null) {
            entry.directHas = entry.directHas | EFF_NO_ALLOC;
          }
        } else if (node.nameLen > 0) {
          if (this.findClassDecl(node.namePtr, node.nameLen) != null) {
            entry.directHas = entry.directHas | EFF_NO_ALLOC;
          }
        }
        let prop = node.firstChild;
        while (prop != null) {
          this.scanNode(prop, entry, depth + 1);
          prop = prop.next;
        }
        break;
      case NodeKind.ArrayLit:
        entry.directHas = entry.directHas | EFF_NO_ALLOC;
        let el = node.firstChild;
        while (el != null) {
          this.scanNode(el, entry, depth + 1);
          el = el.next;
        }
        break;
      case NodeKind.Unary:
        if (node.op == TK_STAR) {
          entry.directHas = entry.directHas | EFF_NO_UNSAFE;
        }
        this.scanNode(node.left, entry, depth + 1);
        break;
      case NodeKind.Cast: {
        let tn = node.typeNode;
        let isU8Ptr = tn != null && isPtrTypeNode(tn) && tn.firstChild != null && tn.firstChild.kind == NodeKind.TypeNamed && tn.firstChild.nameView() == "u8";
        let isSafeCStrLit = (node.op & CAST_FLAG_USER) == 0 && isU8Ptr && node.left != null && node.left.kind == NodeKind.Str;
        if (isPtrTypeNode(tn) && !isSafeCStrLit) {
          entry.directHas = entry.directHas | EFF_NO_UNSAFE;
        }
        this.scanNode(node.left, entry, depth + 1);
        break;
      }
      case NodeKind.Assign:
        this.checkGlobalWriteLhs(node.left, entry, 0);
        this.scanNode(node.left, entry, depth + 1);
        this.scanNode(node.right, entry, depth + 1);
        break;
      case NodeKind.Call:
        let callee = node.left;
        if (callee != null) {
          if (callee.kind == NodeKind.Ident) {
            let cn = callee.nameView();
            if (isDirectAllocFnName(cn)) entry.directHas = entry.directHas | EFF_NO_ALLOC;
            if (isDirectBlockFnName(cn)) entry.directHas = entry.directHas | EFF_NO_BLOCK;
            if (isDirectUnsafeFnName(cn)) entry.directHas = entry.directHas | EFF_NO_UNSAFE;
            let target = this.findFnByName(callee.namePtr, callee.nameLen);
            if (target != null) this.addCallEdge(entry, target);
          } else if (callee.kind == NodeKind.Member) {
            let base = callee.left;
            let mName = callee.nameView();
            if (base != null) {
              let resolvedTypePtr: usize = 0;
              let resolvedTypeLen: i32 = 0;
              if (base.kind == NodeKind.Ident) {
                let bName = base.nameView();
                if (mName == "grow" && bName == "memory") {
                  entry.directHas = entry.directHas | EFF_NO_ALLOC;
                }
                this.checkDirectMemberEffect(base.namePtr, base.nameLen, mName, entry);
                // Static call: Type.method(...) -> Type_method
                let staticTarget = this.findFnByTypeHierarchy(base.namePtr, base.nameLen, callee.namePtr, callee.nameLen);
                if (staticTarget != null) this.addCallEdge(entry, staticTarget);
                // Instance call: local.method(...) or global.method(...)
                let loc = this.findLocal(base.namePtr, base.nameLen);
                if (loc != null && loc.typeNameLen > 0) {
                  resolvedTypePtr = loc.typeNamePtr;
                  resolvedTypeLen = loc.typeNameLen;
                } else if (loc == null) {
                  let glob = this.findGlobal(base.namePtr, base.nameLen);
                  if (glob != null && glob.typeNameLen > 0) {
                    resolvedTypePtr = glob.typeNamePtr;
                    resolvedTypeLen = glob.typeNameLen;
                  }
                }
              }
              if (resolvedTypeLen <= 0) {
                let baseTy = this.inferTypeNodeForExpr(entry.fnNode, base);
                if (baseTy != null && baseTy.nameLen > 0) {
                  resolvedTypePtr = baseTy.namePtr;
                  resolvedTypeLen = baseTy.nameLen;
                }
              }
              if (resolvedTypeLen > 0) {
                this.checkDirectMemberEffect(resolvedTypePtr, resolvedTypeLen, mName, entry);
                let instTarget = this.findFnByTypeHierarchy(resolvedTypePtr, resolvedTypeLen, callee.namePtr, callee.nameLen);
                if (instTarget != null) this.addCallEdge(entry, instTarget);
              }
              this.scanNode(base, entry, depth + 1);
            }
          } else {
            this.scanNode(callee, entry, depth + 1);
          }
        }
        let callArg = node.firstChild;
        while (callArg != null) {
          this.scanNode(callArg, entry, depth + 1);
          callArg = callArg.next;
        }
        break;
      case NodeKind.For:
        let savedForLocals = this.localsHead;
        this.scanNode(node.extra, entry, depth + 1);
        this.scanNode(node.left, entry, depth + 1);
        this.scanNode(node.right, entry, depth + 1);
        this.scanNode(node.firstChild, entry, depth + 1);
        this.localsHead = savedForLocals;
        break;
      case NodeKind.If:
      case NodeKind.ComptimeIf:
      case NodeKind.While:
      case NodeKind.ForIn:
      case NodeKind.With:
      case NodeKind.Try:
        this.scanNode(node.left, entry, depth + 1);
        this.scanNode(node.right, entry, depth + 1);
        this.scanNode(node.extra, entry, depth + 1);
        break;
      default:
        // Generic fallback for remaining expressions/statements
        if (node.left != null) this.scanNode(node.left, entry, depth + 1);
        if (node.right != null) this.scanNode(node.right, entry, depth + 1);
        if (node.extra != null) this.scanNode(node.extra, entry, depth + 1);
        let fbCh = node.firstChild;
        while (fbCh != null) {
          this.scanNode(fbCh, entry, depth + 1);
          fbCh = fbCh.next;
        }
        break;
    }
  }

  private emitViolation(entry: EffectFnEntry, violMask: i32): void {
    let fn = entry.fnNode;
    let b = new ByteBuffer(192);
    b.writeString("Function '" as u8*);
    b.writeView(fn.nameView());
    b.writeString("' violates '" as u8*);
    let lbl = String.new(entry.reqLabelPtr, entry.reqLabelLen as isize);
    switch (entry.reqSourceKind) {
      case REQ_SRC_EFFECTS: {
        b.writeString("@effects(" as u8*);
        b.writeView(lbl);
        b.writeString(")" as u8*);
        break;
      }
      case REQ_SRC_PROFILE: {
        b.writeString("@profile(" as u8*);
        b.writeView(lbl);
        b.writeString(")" as u8*);
        break;
      }
      case REQ_SRC_INTERRUPT: {
        b.writeString("@interrupt" as u8*);
        break;
      }
      case REQ_SRC_TASK: {
        b.writeString("@task(" as u8*);
        b.writeView(lbl);
        b.writeString(")" as u8*);
        break;
      }
      case REQ_SRC_MODULE: {
        b.writeString("@module(" as u8*);
        b.writeView(lbl);
        b.writeString(")" as u8*);
        break;
      }
      default: {
        b.writeString("@" as u8*);
        b.writeView(lbl);
        break;
      }
    }
    b.writeString("' (" as u8*);
    if (entry.reqSourceKind == REQ_SRC_INTERRUPT) {
      b.writeString("isr_safe: " as u8*);
    }

    let first = true;
    if ((violMask & EFF_NO_ALLOC) != 0) {
      if ((entry.directHas & EFF_NO_ALLOC) != 0) b.writeString("allocates" as u8*);
      else b.writeString("transitively allocates" as u8*);
      first = false;
    }
    if ((violMask & EFF_NO_THROWS) != 0) {
      if (!first) b.writeString(", " as u8*);
      if ((entry.directHas & EFF_NO_THROWS) != 0) b.writeString("throws" as u8*);
      else b.writeString("transitively throws" as u8*);
      first = false;
    }
    if ((violMask & EFF_NO_BLOCK) != 0) {
      if (!first) b.writeString(", " as u8*);
      if ((entry.directHas & EFF_NO_BLOCK) != 0) b.writeString("blocks" as u8*);
      else b.writeString("transitively blocks" as u8*);
      first = false;
    }
    if ((violMask & EFF_NO_UNSAFE) != 0) {
      if (!first) b.writeString(", " as u8*);
      if ((entry.directHas & EFF_NO_UNSAFE) != 0) b.writeString("uses unsafe operations" as u8*);
      else b.writeString("transitively uses unsafe operations" as u8*);
      first = false;
    }
    if ((violMask & EFF_GLOBAL_WRITE) != 0) {
      if (!first) b.writeString(", " as u8*);
      if ((entry.directHas & EFF_GLOBAL_WRITE) != 0) b.writeString("writes to global state" as u8*);
      else b.writeString("transitively writes to global state" as u8*);
      first = false;
    }
    if ((violMask & EFF_NO_RECURSION) != 0) {
      if (!first) b.writeString(", " as u8*);
      if ((entry.directHas & EFF_NO_RECURSION) != 0) b.writeString("may recurse" as u8*);
      else b.writeString("may transitively recurse" as u8*);
      first = false;
    }
    b.writeString(")" as u8*);
    diagErrorAtFileId(fn.fileId, fn.line, fn.col, b.toView());
  }

  public run(): void {
    // Pass 0: Collect top-level globals, module-level effect/profile annotations, and all functions.
    let cur = this.prog.firstChild;
    while (cur != null) {
      switch (cur.kind) {
        case NodeKind.GlobalLet:
          let tPtr: usize = 0;
          let tLen: i32 = 0;
          let tn = unwrapEffectTypeNode(cur.typeNode);
          if (tn != null && tn.kind == NodeKind.TypeNamed && tn.nameLen > 0) {
            tPtr = tn.namePtr;
            tLen = tn.nameLen;
          } else if (cur.right != null) {
            let inf = this.inferTypeNodeForExpr(null, cur.right);
            if (inf != null && inf.nameLen > 0) {
              tPtr = inf.namePtr;
              tLen = inf.nameLen;
            }
          }
          this.globalsHead = new EffectGlobalEntry(cur.namePtr, cur.nameLen, tPtr, tLen, this.globalsHead);
          break;
        case NodeKind.Annotation:
          this.parseTopModuleAnnotation(cur);
          break;
        case NodeKind.Fn:
          let entry = this.addFn(cur);
          this.parseAnnListInto(entry, cur.typeNode);
          break;
        default:
          break;
      }
      cur = cur.next;
    }

    // Apply module-level @module(...) / @profile(...) annotations to functions in the same fileId.
    if (this.modEffectsHead != null) {
      let fe = this.fnsHead;
      while (fe != null) {
        let feCur = fe;
        let fid = feCur.fnNode.fileId;
        let me: ModuleEffectEntry? = this.modEffectsHead;
        while (me != null) {
          let meCur = me;
          if (meCur.fileId == fid) {
            this.applyConstraint(feCur, meCur.reqMask, meCur.sourceKind, meCur.labelPtr, meCur.labelLen);
          }
          me = meCur.next;
        }
        fe = feCur.next;
      }
    }

    // Fast path: if no function carries any effect/profile/module constraint,
    // Passes 1–3 can never emit a violation diagnostic.
    let anyReq = false;
    let feReq = this.fnsHead;
    while (feReq != null) {
      let feReqCur = feReq;
      if (feReqCur.reqMask != 0) {
        anyReq = true;
        break;
      }
      feReq = feReqCur.next;
    }
    if (!anyReq) return;

    // Pass 1: Collect direct effects and call-graph edges for every function.
    let fe = this.fnsHead;
    while (fe != null) {
      let feCur = fe;
      let fn = feCur.fnNode;
      if (fn.throwsType != null || fn.isRethrows()) {
        feCur.directHas = feCur.directHas | EFF_NO_THROWS;
      }
      if (fn.right != null) {
        this.localsHead = null;
        let p = fn.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param) {
            this.pushLocal(fn, p.namePtr, p.nameLen, p.typeNode, null);
          }
          p = p.next;
        }
        this.scanNode(fn.right, feCur, 0);
        this.localsHead = null;
      }
      feCur.hasMask = feCur.directHas;
      fe = feCur.next;
    }

    // Pass 1.5: Detect direct and mutual recursion cycles across the call graph.
    let stamp = 0;
    fe = this.fnsHead;
    while (fe != null) {
      let root = fe;
      if (root.selfRecursive != 0) {
        root.directHas = root.directHas | EFF_NO_RECURSION;
        root.hasMask = root.hasMask | EFF_NO_RECURSION;
      } else if (root.outEdgesHead != null) {
        stamp += 1;
        let stack: EffectFnEntry? = null;
        let foundCycle = false;
        let oe: EffectCallEdge? = root.outEdgesHead;
        while (oe != null) {
          let eOut = oe;
          let callee = eOut.callee;
          if (callee == root) {
            foundCycle = true;
            break;
          }
          if (callee.visitStamp != stamp) {
            callee.visitStamp = stamp;
            callee.dfsNext = stack;
            stack = callee;
          }
          oe = eOut.callerNext;
        }
        while (!foundCycle) {
          let sCur = stack;
          if (sCur == null) break;
          stack = sCur.dfsNext;
          sCur.dfsNext = null;
          let ce: EffectCallEdge? = sCur.outEdgesHead;
          while (ce != null) {
            let eCur = ce;
            let nextFn = eCur.callee;
            if (nextFn == root) {
              foundCycle = true;
              break;
            }
            if (nextFn.visitStamp != stamp) {
              nextFn.visitStamp = stamp;
              nextFn.dfsNext = stack;
              stack = nextFn;
            }
            ce = eCur.callerNext;
          }
        }
        if (foundCycle) {
          root.directHas = root.directHas | EFF_NO_RECURSION;
          root.hasMask = root.hasMask | EFF_NO_RECURSION;
        }
      }
      fe = root.next;
    }

    // Pass 2: Fixed-point transitive propagation across the call graph.
    let changed = true;
    while (changed) {
      changed = false;
      let edge = this.edgesHead;
      while (edge != null) {
        let eCur = edge;
        let nextHas = eCur.caller.hasMask | eCur.callee.hasMask;
        if (nextHas != eCur.caller.hasMask) {
          eCur.caller.hasMask = nextHas;
          changed = true;
        }
        edge = eCur.next;
      }
    }

    // Pass 3: Verify declared constraints against transitive effects and emit diagnostics.
    fe = this.fnsHead;
    while (fe != null) {
      let feCur = fe;
      let viol = feCur.reqMask & feCur.hasMask;
      if (viol != 0) {
        this.emitViolation(feCur, viol);
      }
      fe = feCur.next;
    }
  }
}

export function checkEffects(prog: AstNode): void {
  let checker = new EffectChecker(prog);
  checker.run();
}

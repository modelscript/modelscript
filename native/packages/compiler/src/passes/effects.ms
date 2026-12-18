// SPDX-License-Identifier: AGPL-3.0-or-later
// Effect & Capability Lattice Verification Pass (`passes/effects.ms`).
//
// Runs after `monomorphProgram` and before `analyzeAndLowerAllocations` / `lowerNewExprs` / `lowerThrows`
// so `NodeKind.NewExpr`, `NodeKind.Throw`, `fn.throwsType`, and `DECL_FLAG_RETHROWS` are all visible.
//
// Supported annotations:
//   - `@effects(no_alloc, no_throws, no_block, no_unsafe, pure, isr_safe)`
//   - `@profile(realtime | kernel | embedded | pure)` (on functions or top-level module)
//   - `@module(realtime | kernel | embedded | pure | no_alloc | no_throws | no_block | no_unsafe | isr_safe)`
//   - `@interrupt` / `@interrupt(...)` (enforces `isr_safe`: `no_alloc | no_block | no_throws`)
//   - `@task(...)` (validates task metadata and enforces any specified effect/profile constraints)
//   - Shorthand annotations: `@no_alloc`, `@no_throws`, `@no_block`, `@no_unsafe`, `@isr_safe`, `@pure`
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode, NodeKind } from "../ir/ast";
import { diagErrorAtFileId } from "../diag";
import { TK_STAR } from "../parse/tokens";
import { inferExprTypeNode } from "./monomorph";

// Effect / capability lattice bitmask (shared positions for required constraints and observed effects).
export const EFF_NONE: i32 = 0;
export const EFF_NO_ALLOC: i32 = 1; // forbids allocation (new, alloc, allocAligned, Heap.allocate, Arena.allocate, ...)
export const EFF_NO_THROWS: i32 = 2; // forbids throwing (throw, throws signature, calling throws fns)
export const EFF_NO_BLOCK: i32 = 4; // forbids blocking (atomicWait32/64, Mutex.lock, sleep, threadYield, ...)
export const EFF_NO_UNSAFE: i32 = 8; // forbids unsafe raw pointer ops (*p, volatileLoad/Store, load/store, as T*)
export const EFF_GLOBAL_WRITE: i32 = 16; // forbids writing to module globals (part of pure)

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

function svEqLit(sv: StringView, lit: u8*, litLen: i32): bool {
  return sv.len == (litLen as isize) && bytesSliceEqual(sv.data as usize, sv.len as i32, lit as usize, litLen);
}

function nodeNameEq(n: AstNode, lit: u8*, litLen: i32): bool {
  return n.nameLen == litLen && bytesSliceEqual(n.namePtr, n.nameLen, lit as usize, litLen);
}

function isPtrTypeNode(ty: AstNode?): bool {
  if (ty == null) return false;
  if (ty.kind != NodeKind.TypeNamed) return false;
  return nodeNameEq(ty, "ptr" as u8*, 3);
}

function unwrapEffectTypeNode(ty: AstNode?): AstNode? {
  let cur = ty;
  let steps = 0;
  while (cur != null && steps < 4) {
    let c = cur;
    if (c.kind == NodeKind.TypeNamed && c.firstChild != null) {
      if (
        nodeNameEq(c, "opt" as u8*, 3) ||
        nodeNameEq(c, "ptr" as u8*, 3)
      ) {
        cur = c.firstChild;
        steps += 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

function parseEffectIdent(sv: StringView): i32 {
  if (svEqLit(sv, "no_alloc" as u8*, 8)) return EFF_NO_ALLOC;
  if (svEqLit(sv, "no_throws" as u8*, 9)) return EFF_NO_THROWS;
  if (svEqLit(sv, "no_block" as u8*, 8)) return EFF_NO_BLOCK;
  if (svEqLit(sv, "no_unsafe" as u8*, 9)) return EFF_NO_UNSAFE;
  if (svEqLit(sv, "isr_safe" as u8*, 8)) return EFF_ISR_SAFE;
  if (svEqLit(sv, "pure" as u8*, 4)) return EFF_PURE;
  return -1;
}

function parseProfileIdent(sv: StringView): i32 {
  if (svEqLit(sv, "realtime" as u8*, 8)) return PROFILE_REALTIME;
  if (svEqLit(sv, "kernel" as u8*, 6)) return PROFILE_KERNEL;
  if (svEqLit(sv, "embedded" as u8*, 8)) return PROFILE_EMBEDDED;
  if (svEqLit(sv, "pure" as u8*, 4)) return PROFILE_PURE;
  if (svEqLit(sv, "server" as u8*, 6)) return PROFILE_SERVER;
  return -1;
}

function isDirectAllocFnName(name: StringView): bool {
  if (svEqLit(name, "alloc" as u8*, 5)) return true;
  if (svEqLit(name, "allocUninit" as u8*, 11)) return true;
  if (svEqLit(name, "allocAligned" as u8*, 12)) return true;
  if (svEqLit(name, "allocInPool" as u8*, 11)) return true;
  if (svEqLit(name, "allocInPoolUninit" as u8*, 17)) return true;
  if (svEqLit(name, "scratchAlloc" as u8*, 12)) return true;
  if (svEqLit(name, "rcAlloc" as u8*, 7)) return true;
  if (svEqLit(name, "Heap_allocate" as u8*, 13)) return true;
  if (svEqLit(name, "Arena_allocate" as u8*, 14)) return true;
  return false;
}

function isDirectBlockFnName(name: StringView): bool {
  if (svEqLit(name, "atomicWait32" as u8*, 12)) return true;
  if (svEqLit(name, "atomicWait64" as u8*, 12)) return true;
  if (svEqLit(name, "threadYield" as u8*, 11)) return true;
  if (svEqLit(name, "threadJoin" as u8*, 10)) return true;
  if (svEqLit(name, "sleep" as u8*, 5)) return true;
  if (svEqLit(name, "sleepMs" as u8*, 7)) return true;
  if (svEqLit(name, "futexWait" as u8*, 9)) return true;
  if (svEqLit(name, "palSleep" as u8*, 8)) return true;
  if (svEqLit(name, "palWait" as u8*, 7)) return true;
  if (svEqLit(name, "palLock" as u8*, 7)) return true;
  if (svEqLit(name, "Mutex_lock" as u8*, 10)) return true;
  if (svEqLit(name, "RwLock_lockRead" as u8*, 15)) return true;
  if (svEqLit(name, "RwLock_lockWrite" as u8*, 16)) return true;
  if (svEqLit(name, "Condvar_wait" as u8*, 12)) return true;
  if (svEqLit(name, "Semaphore_acquire" as u8*, 17)) return true;
  return false;
}

function isDirectUnsafeFnName(name: StringView): bool {
  if (svEqLit(name, "volatileLoad" as u8*, 12)) return true;
  if (svEqLit(name, "volatileStore" as u8*, 13)) return true;
  if (svEqLit(name, "load" as u8*, 4)) return true;
  if (svEqLit(name, "store" as u8*, 5)) return true;
  if (svEqLit(name, "load8" as u8*, 5)) return true;
  if (svEqLit(name, "load16" as u8*, 6)) return true;
  if (svEqLit(name, "load32" as u8*, 6)) return true;
  if (svEqLit(name, "load64" as u8*, 6)) return true;
  if (svEqLit(name, "store8" as u8*, 6)) return true;
  if (svEqLit(name, "store16" as u8*, 7)) return true;
  if (svEqLit(name, "store32" as u8*, 7)) return true;
  if (svEqLit(name, "store64" as u8*, 7)) return true;
  return false;
}

class EffectFnEntry {
  fnNode: AstNode;
  reqMask: i32;
  directHas: i32;
  hasMask: i32;
  reqSourceKind: i32;
  reqLabelPtr: usize;
  reqLabelLen: i32;
  next: EffectFnEntry?;

  constructor(fnNode: AstNode) {
    this.fnNode = fnNode;
    this.reqMask = 0;
    this.directHas = 0;
    this.hasMask = 0;
    this.reqSourceKind = REQ_SRC_NONE;
    this.reqLabelPtr = 0;
    this.reqLabelLen = 0;
    this.next = null;
  }
}

class EffectCallEdge {
  caller: EffectFnEntry;
  callee: EffectFnEntry;
  next: EffectCallEdge?;

  constructor(caller: EffectFnEntry, callee: EffectFnEntry, next: EffectCallEdge?) {
    this.caller = caller;
    this.callee = callee;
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

class EffectChecker {
  private prog: AstNode;
  private fnsHead: EffectFnEntry?;
  private fnsTail: EffectFnEntry?;
  private edgesHead: EffectCallEdge?;
  private globalsHead: EffectGlobalEntry?;
  private modEffectsHead: ModuleEffectEntry?;
  private localsHead: EffectLocalEntry?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.fnsHead = null;
    this.fnsTail = null;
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
    return entry;
  }

  private findFnByName(ptr: usize, len: i32): EffectFnEntry? {
    let cur = this.fnsHead;
    while (cur != null) {
      let fn = cur.fnNode;
      if (fn.nameLen == len && bytesSliceEqual(fn.namePtr, len, ptr, len)) {
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  private findFnByJoinedName(typePtr: usize, typeLen: i32, methodPtr: usize, methodLen: i32): EffectFnEntry? {
    let totalLen = typeLen + 1 + methodLen;
    let cur = this.fnsHead;
    while (cur != null) {
      let fn = cur.fnNode;
      if (fn.nameLen == totalLen) {
        if (
          bytesSliceEqual(fn.namePtr, typeLen, typePtr, typeLen) &&
          ((fn.namePtr as u8*)[typeLen] as i32) == 95 && // '_'
          bytesSliceEqual(fn.namePtr + ((typeLen + 1) as usize), methodLen, methodPtr, methodLen)
        ) {
          return cur;
        }
      }
      cur = cur.next;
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

  private checkDirectMemberEffect(typePtr: usize, typeLen: i32, mName: StringView, entry: EffectFnEntry): void {
    if (
      svEqLit(mName, "allocate" as u8*, 8) &&
      (bytesSliceEqual(typePtr, typeLen, "Heap" as usize, 4) || bytesSliceEqual(typePtr, typeLen, "Arena" as usize, 5))
    ) {
      entry.directHas = entry.directHas | EFF_NO_ALLOC;
    }
    if (
      (svEqLit(mName, "lock" as u8*, 4) && bytesSliceEqual(typePtr, typeLen, "Mutex" as usize, 5)) ||
      (svEqLit(mName, "lockRead" as u8*, 8) && bytesSliceEqual(typePtr, typeLen, "RwLock" as usize, 6)) ||
      (svEqLit(mName, "lockWrite" as u8*, 9) && bytesSliceEqual(typePtr, typeLen, "RwLock" as usize, 6)) ||
      (svEqLit(mName, "wait" as u8*, 4) && bytesSliceEqual(typePtr, typeLen, "Condvar" as usize, 7)) ||
      (svEqLit(mName, "acquire" as u8*, 7) && bytesSliceEqual(typePtr, typeLen, "Semaphore" as usize, 9))
    ) {
      entry.directHas = entry.directHas | EFF_NO_BLOCK;
    }
  }

  private inferTypeNodeForExpr(curFn: AstNode?, expr: AstNode?): AstNode? {
    if (expr == null) return null;
    let inferred = unwrapEffectTypeNode(inferExprTypeNode(this.prog, curFn, expr, 0));
    if (inferred != null && inferred.kind == NodeKind.TypeNamed && inferred.nameLen > 0) {
      return inferred;
    }
    if (expr.kind == NodeKind.Call) {
      let cal = expr.left;
      if (cal != null && cal.kind == NodeKind.Member && nodeNameEq(cal, "new" as u8*, 3)) {
        let b = cal.left;
        if (b != null && b.kind == NodeKind.Ident && b.nameLen > 0 && this.isClassOrStructDecl(b.namePtr, b.nameLen)) {
          return b;
        }
      }
    }
    return null;
  }

  private addCallEdge(caller: EffectFnEntry, callee: EffectFnEntry): void {
    if (caller == callee) return;
    this.edgesHead = new EffectCallEdge(caller, callee, this.edgesHead);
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
        if (nodeNameEq(an, "effects" as u8*, 7)) {
          let arg = an.firstChild;
          while (arg != null) {
            if (arg.kind == NodeKind.Ident) {
              let eff = parseEffectIdent(arg.nameView());
              if (eff < 0) {
                let mb = new ByteBuffer(96);
                mb.writeString("unknown effect '" as u8*);
                mb.writeView(arg.nameView());
                mb.writeString("' in @effects(...)" as u8*);
                diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
              } else {
                this.applyConstraint(entry, eff, REQ_SRC_EFFECTS, arg.namePtr, arg.nameLen);
              }
            }
            arg = arg.next;
          }
        } else if (nodeNameEq(an, "profile" as u8*, 7)) {
          let arg = an.firstChild;
          if (arg != null && arg.kind == NodeKind.Ident) {
            let prof = parseProfileIdent(arg.nameView());
            if (prof < 0) {
              let mb = new ByteBuffer(96);
              mb.writeString("unknown profile '" as u8*);
              mb.writeView(arg.nameView());
              mb.writeString("' in @profile(...); expected realtime, kernel, embedded, pure, or server" as u8*);
              diagErrorAtFileId(an.fileId, an.line, an.col, mb.toView());
            } else {
              this.applyConstraint(entry, prof, REQ_SRC_PROFILE, arg.namePtr, arg.nameLen);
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
            diagErrorAtFileId(
              an.fileId,
              an.line,
              an.col,
              StringView.fromCString("@profile expects a profile name (realtime, kernel, embedded, pure, or server)" as usize)
            );
          }
        } else if (nodeNameEq(an, "interrupt" as u8*, 9)) {
          this.applyConstraint(entry, EFF_ISR_SAFE, REQ_SRC_INTERRUPT, "interrupt" as usize, 9);
        } else if (nodeNameEq(an, "task" as u8*, 4)) {
          let arg = an.firstChild;
          while (arg != null) {
            if (arg.kind == NodeKind.Ident) {
              let eff = parseEffectIdent(arg.nameView());
              if (eff >= 0) {
                this.applyConstraint(entry, eff, REQ_SRC_TASK, arg.namePtr, arg.nameLen);
              } else {
                let prof = parseProfileIdent(arg.nameView());
                if (prof >= 0) {
                  this.applyConstraint(entry, prof, REQ_SRC_TASK, arg.namePtr, arg.nameLen);
                }
              }
            } else if (arg.kind == NodeKind.Prop && nodeNameEq(arg, "profile" as u8*, 7)) {
              let r = arg.right;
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
            arg = arg.next;
          }
        } else if (nodeNameEq(an, "no_alloc" as u8*, 8)) {
          this.applyConstraint(entry, EFF_NO_ALLOC, REQ_SRC_SHORTHAND, "no_alloc" as usize, 8);
        } else if (nodeNameEq(an, "no_throws" as u8*, 9)) {
          this.applyConstraint(entry, EFF_NO_THROWS, REQ_SRC_SHORTHAND, "no_throws" as usize, 9);
        } else if (nodeNameEq(an, "no_block" as u8*, 8)) {
          this.applyConstraint(entry, EFF_NO_BLOCK, REQ_SRC_SHORTHAND, "no_block" as usize, 8);
        } else if (nodeNameEq(an, "no_unsafe" as u8*, 9)) {
          this.applyConstraint(entry, EFF_NO_UNSAFE, REQ_SRC_SHORTHAND, "no_unsafe" as usize, 9);
        } else if (nodeNameEq(an, "isr_safe" as u8*, 8)) {
          this.applyConstraint(entry, EFF_ISR_SAFE, REQ_SRC_SHORTHAND, "isr_safe" as usize, 8);
        } else if (nodeNameEq(an, "pure" as u8*, 4)) {
          this.applyConstraint(entry, EFF_PURE, REQ_SRC_SHORTHAND, "pure" as usize, 4);
        }
      }
      cur = an.next;
    }
  }

  private parseTopModuleAnnotation(an: AstNode): void {
    if (nodeNameEq(an, "module" as u8*, 6)) {
      let arg = an.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Ident) {
          let sv = arg.nameView();
          let eff = parseEffectIdent(sv);
          if (eff >= 0) {
            this.modEffectsHead = new ModuleEffectEntry(an.fileId, eff, REQ_SRC_MODULE, arg.namePtr, arg.nameLen, this.modEffectsHead);
          } else {
            let prof = parseProfileIdent(sv);
            if (prof >= 0) {
              this.modEffectsHead = new ModuleEffectEntry(an.fileId, prof, REQ_SRC_MODULE, arg.namePtr, arg.nameLen, this.modEffectsHead);
            }
          }
        }
        arg = arg.next;
      }
    } else if (nodeNameEq(an, "profile" as u8*, 7)) {
      let arg = an.firstChild;
      if (arg != null && arg.kind == NodeKind.Ident) {
        let prof = parseProfileIdent(arg.nameView());
        if (prof >= 0) {
          this.modEffectsHead = new ModuleEffectEntry(an.fileId, prof, REQ_SRC_PROFILE, arg.namePtr, arg.nameLen, this.modEffectsHead);
        }
      } else if (an.extLen > 0) {
        let prof = parseProfileIdent(an.extView());
        if (prof >= 0) {
          this.modEffectsHead = new ModuleEffectEntry(an.fileId, prof, REQ_SRC_PROFILE, an.extPtr, an.extLen, this.modEffectsHead);
        }
      }
    } else if (nodeNameEq(an, "effects" as u8*, 7)) {
      let arg = an.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Ident) {
          let eff = parseEffectIdent(arg.nameView());
          if (eff >= 0) {
            this.modEffectsHead = new ModuleEffectEntry(an.fileId, eff, REQ_SRC_EFFECTS, arg.namePtr, arg.nameLen, this.modEffectsHead);
          }
        }
        arg = arg.next;
      }
    }
  }

  private checkGlobalWriteLhs(lhs: AstNode?, entry: EffectFnEntry, depth: i32): void {
    if (lhs == null || depth > 32) return;
    let k = lhs.kind;
    if (k == NodeKind.Ident) {
      if (this.findLocal(lhs.namePtr, lhs.nameLen) == null && this.isGlobalName(lhs.namePtr, lhs.nameLen)) {
        entry.directHas = entry.directHas | EFF_GLOBAL_WRITE;
      }
      return;
    }
    if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Index) {
      this.checkGlobalWriteLhs(lhs.left, entry, depth + 1);
      return;
    }
  }

  private scanNode(node: AstNode?, entry: EffectFnEntry, depth: i32): void {
    if (node == null || depth > MAX_SCAN_DEPTH) return;
    let k = node.kind;

    if (k == NodeKind.Block) {
      let savedLocals = this.localsHead;
      let ch = node.firstChild;
      while (ch != null) {
        this.scanNode(ch, entry, depth + 1);
        ch = ch.next;
      }
      this.localsHead = savedLocals;
      return;
    }

    if (k == NodeKind.Let) {
      this.scanNode(node.right, entry, depth + 1);
      this.pushLocal(entry.fnNode, node.namePtr, node.nameLen, node.typeNode, node.right);
      return;
    }

    if (k == NodeKind.Throw) {
      entry.directHas = entry.directHas | EFF_NO_THROWS;
      this.scanNode(node.left, entry, depth + 1);
      return;
    }

    if (k == NodeKind.NewExpr) {
      entry.directHas = entry.directHas | EFF_NO_ALLOC;
      let nt = unwrapEffectTypeNode(node.typeNode);
      if (nt != null && nt.kind == NodeKind.TypeNamed && nt.nameLen > 0) {
        let ctor = this.findFnByTypeHierarchy(nt.namePtr, nt.nameLen, "constructor" as usize, 11);
        if (ctor != null) this.addCallEdge(entry, ctor);
      }
      let arg = node.firstChild;
      while (arg != null) {
        this.scanNode(arg, entry, depth + 1);
        arg = arg.next;
      }
      return;
    }

    if (k == NodeKind.RecordLit) {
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
      return;
    }

    if (k == NodeKind.ArrayLit) {
      entry.directHas = entry.directHas | EFF_NO_ALLOC;
      let el = node.firstChild;
      while (el != null) {
        this.scanNode(el, entry, depth + 1);
        el = el.next;
      }
      return;
    }

    if (k == NodeKind.Unary) {
      if (node.op == TK_STAR) {
        entry.directHas = entry.directHas | EFF_NO_UNSAFE;
      }
      this.scanNode(node.left, entry, depth + 1);
      return;
    }

    if (k == NodeKind.Cast) {
      if (isPtrTypeNode(node.typeNode)) {
        entry.directHas = entry.directHas | EFF_NO_UNSAFE;
      }
      this.scanNode(node.left, entry, depth + 1);
      return;
    }

    if (k == NodeKind.Assign) {
      this.checkGlobalWriteLhs(node.left, entry, 0);
      this.scanNode(node.left, entry, depth + 1);
      this.scanNode(node.right, entry, depth + 1);
      return;
    }

    if (k == NodeKind.Call) {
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
              if (svEqLit(mName, "grow" as u8*, 4) && svEqLit(bName, "memory" as u8*, 6)) {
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
      let arg = node.firstChild;
      while (arg != null) {
        this.scanNode(arg, entry, depth + 1);
        arg = arg.next;
      }
      return;
    }

    if (k == NodeKind.For) {
      let savedLocals = this.localsHead;
      this.scanNode(node.extra, entry, depth + 1);
      this.scanNode(node.left, entry, depth + 1);
      this.scanNode(node.right, entry, depth + 1);
      this.scanNode(node.firstChild, entry, depth + 1);
      this.localsHead = savedLocals;
      return;
    }

    if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
      this.scanNode(node.left, entry, depth + 1);
      this.scanNode(node.right, entry, depth + 1);
      this.scanNode(node.extra, entry, depth + 1);
      return;
    }

    if (k == NodeKind.While || k == NodeKind.ForIn || k == NodeKind.With || k == NodeKind.Try) {
      this.scanNode(node.left, entry, depth + 1);
      this.scanNode(node.right, entry, depth + 1);
      this.scanNode(node.extra, entry, depth + 1);
      return;
    }

    // Generic fallback for remaining expressions/statements
    if (node.left != null) this.scanNode(node.left, entry, depth + 1);
    if (node.right != null) this.scanNode(node.right, entry, depth + 1);
    if (node.extra != null) this.scanNode(node.extra, entry, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.scanNode(ch, entry, depth + 1);
      ch = ch.next;
    }
  }

  private emitViolation(entry: EffectFnEntry, violMask: i32): void {
    let fn = entry.fnNode;
    let b = new ByteBuffer(192);
    b.writeString("Function '" as u8*);
    b.writeView(fn.nameView());
    b.writeString("' violates '" as u8*);
    let lbl = StringView.new(entry.reqLabelPtr, entry.reqLabelLen as isize);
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
    }
    b.writeString(")" as u8*);
    diagErrorAtFileId(fn.fileId, fn.line, fn.col, b.toView());
  }

  public run(): void {
    // Pass 0: Collect top-level globals, module-level effect/profile annotations, and all functions.
    let cur = this.prog.firstChild;
    while (cur != null) {
      let k = cur.kind;
      if (k == NodeKind.GlobalLet) {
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
      } else if (k == NodeKind.Annotation) {
        this.parseTopModuleAnnotation(cur);
      } else if (k == NodeKind.Fn) {
        let entry = this.addFn(cur);
        this.parseAnnListInto(entry, cur.typeNode);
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

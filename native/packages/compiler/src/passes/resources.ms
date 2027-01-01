// SPDX-License-Identifier: AGPL-3.0-or-later
// `@local` across-`await` enforcement & `@resource` + `@closes` / `@closes(default)` single-owner
// definite-close checking (`passes/resources.ms`).
//
// Runs in `Elaborator.run()` right after `validateAndInheritContracts(prog)` and right before
// `lowerAsyncFunctions(prog)` / `lowerStmtNode` (so `NodeKind.Await` and `LET_FLAG_USING` are visible).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId, diagFilePathForId } from "../diag";
import {
  AstNode,
  CONTRACT_REQUIRE,
  DECL_FLAG_ASYNC,
  DECL_FLAG_DECLARE,
  NodeKind,
} from "../ir/ast";
import { TK_BANG } from "../parse/tokens";
import { findFnByName, findTypeDeclByName, joinMethodName } from "../elaborate/decls";
import {
  TS_TRANS_CLOSE,
  TYPESTATE_DOUBLE_CLOSE,
  TYPESTATE_USE_AFTER_CLOSE,
  classifyStateFieldTransition,
  verifyTypestateFieldPredicates,
} from "../verify/chc-spacer";

class ClosesMethodNode {
  name: String;
  isDefault: bool;
  next: ClosesMethodNode?;

  constructor(name: String, isDefault: bool, next: ClosesMethodNode?) {
    this.name = name;
    this.isDefault = isDefault;
    this.next = next;
  }
}

export class ResourceTypeInfo {
  name: String;
  isLocal: bool;
  isScoped: bool;
  isResource: bool;
  isExplicitResource: bool;
  isMustClose: bool;
  hasDtor: bool;
  closesHead: ClosesMethodNode?;
  next: ResourceTypeInfo?;

  constructor(name: String, isLocal: bool, isResource: bool, hasDtor: bool) {
    this.name = name;
    this.isLocal = isLocal;
    this.isScoped = isLocal;
    this.isResource = isResource;
    this.isExplicitResource = isResource;
    this.isMustClose = false;
    this.hasDtor = hasDtor;
    this.closesHead = null;
    this.next = null;
  }

  hasClosesMethod(methodName: String): bool {
    let cur = this.closesHead;
    while (cur != null) {
      if (cur.name.equals(methodName)) return true;
      cur = cur.next;
    }
    return false;
  }

  defaultOrUniqueCloses(): String {
    let cur = this.closesHead;
    let first: ClosesMethodNode? = null;
    let count = 0;
    while (cur != null) {
      if (cur.isDefault) return cur.name;
      if (first == null) first = cur;
      count += 1;
      cur = cur.next;
    }
    if (count == 1 && first != null) return first.name;
    return String.new(0, 0);
  }
}

let gResTypesHead: ResourceTypeInfo? = null;
let gResTypeBuckets: usize = 0;
let gResTypeMask: i32 = 0;

function fnv1a32Res(ptr: usize, len: i32): u32 {
  unsafe { let b = ptr as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < len) {
    h = (h ^ (b[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  return h; }
}

function resZeroBuckets(cap: i32): usize {
  let mem = alloc((cap * 8) as usize);
  unsafe { let arr = mem as usize*;
  let i = 0;
  while (i < cap) {
    arr[i] = 0;
    i += 1;
  } }
  return mem;
}

class ResTypeHashNode {
  info: ResourceTypeInfo;
  hashNext: ResTypeHashNode?;
}

class ResDefClosesFn {
  fnNode: AstNode;
  ownerPtr: usize;
  ownerLen: i32;
  extraParams: bool;
  next: ResDefClosesFn?;
}

function hasAnn(head: AstNode?, target: String): bool {
  let cur = head;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(target)) return true;
    cur = cur.next;
  }
  return false;
}

function isDefaultClosesAnn(ann: AstNode): bool {
  let defSv = String.fromCString("default" as usize);
  let arg = ann.firstChild;
  if (arg != null && (arg.kind == NodeKind.Ident || arg.kind == NodeKind.Str) && arg.hasName(defSv)) return true;
  if (ann.extLen > 0 && ann.extView().equals(defSv)) return true;
  return false;
}

function findResType(name: String): ResourceTypeInfo? {
  let nLen = name.len as i32;
  if (nLen <= 0 || gResTypeBuckets == 0) return null;
  let nPtr = name.data as usize;
  let bucket = (fnv1a32Res(nPtr, nLen) as i32) & gResTypeMask;
  unsafe { let slot = (gResTypeBuckets as usize*)[bucket];
  if (slot == 0) return null;
  let cur: ResTypeHashNode? = slot as ResTypeHashNode;
  while (cur != null) {
    let info = cur.info;
    if (info.name.len as i32 == nLen && bytesSliceEqual(info.name.data as usize, nLen, nPtr, nLen)) {
      return info;
    }
    cur = cur.hashNext;
  } }
  return null;
}

function insertResTypeHash(info: ResourceTypeInfo): void {
  let nLen = info.name.len as i32;
  if (nLen <= 0 || gResTypeBuckets == 0) return;
  let nPtr = info.name.data as usize;
  let bucket = (fnv1a32Res(nPtr, nLen) as i32) & gResTypeMask;
  unsafe { let arr = gResTypeBuckets as usize*;
  let slot = arr[bucket];
  let node = ResTypeHashNode { info: info, hashNext: null };
  if (slot != 0) node.hashNext = slot as ResTypeHashNode;
  arr[bucket] = node as usize; }
}

function implementsCloseInterface(typeDecl: AstNode): bool {
  let closeableSv = String.fromCString("Closeable" as usize);
  let mustCloseSv = String.fromCString("MustClose" as usize);
  let throwingCloseSv = String.fromCString("ThrowingCloseable" as usize);
  let closeSv = String.fromCString("Close" as usize);
  let autoCloseSv = String.fromCString("AutoCloseable" as usize);
  let tn = typeDecl.typeNode;
  while (tn != null) {
    if (tn.kind == NodeKind.TypeNamed && (
      tn.hasName(closeableSv) ||
      tn.hasName(mustCloseSv) ||
      tn.hasName(throwingCloseSv) ||
      tn.hasName(closeSv) ||
      tn.hasName(autoCloseSv)
    )) {
      return true;
    }
    tn = tn.next;
  }
  return false;
}

function implementsThrowingCloseInterface(typeDecl: AstNode): bool {
  let throwingCloseSv = String.fromCString("ThrowingCloseable" as usize);
  let tn = typeDecl.typeNode;
  while (tn != null) {
    if (tn.kind == NodeKind.TypeNamed && tn.hasName(throwingCloseSv)) {
      return true;
    }
    tn = tn.next;
  }
  return false;
}

function implementsMustCloseInterface(typeDecl: AstNode): bool {
  let mustCloseSv = String.fromCString("MustClose" as usize);
  let tn = typeDecl.typeNode;
  while (tn != null) {
    if (tn.kind == NodeKind.TypeNamed && tn.hasName(mustCloseSv)) {
      return true;
    }
    tn = tn.next;
  }
  return false;
}

function isLockOrIrqFnName(name: String): bool {
  return name.equals(String.fromCString("spinLock" as usize)) ||
    name.equals(String.fromCString("spinLockIrqSave" as usize)) ||
    name.equals(String.fromCString("palIrqSave" as usize)) ||
    name.equals(String.fromCString("irqSave" as usize)) ||
    name.equals(String.fromCString("acquireLock" as usize)) ||
    name.equals(String.fromCString("lockRead" as usize)) ||
    name.equals(String.fromCString("lockWrite" as usize)) ||
    name.equals(String.fromCString("regionEnter" as usize));
}

function isLockOrIrqMethodName(name: String): bool {
  return name.equals(String.fromCString("lock" as usize)) ||
    name.equals(String.fromCString("tryLock" as usize)) ||
    name.equals(String.fromCString("lockRead" as usize)) ||
    name.equals(String.fromCString("lockWrite" as usize)) ||
    name.equals(String.fromCString("readLock" as usize)) ||
    name.equals(String.fromCString("writeLock" as usize));
}

function exprCallsLockOrIrqPrimitive(expr: AstNode?, depth: i32): bool {
  if (expr == null || depth > 48) return false;
  let k = expr.kind;
  if (k == NodeKind.Lambda) return false;
  if (k == NodeKind.Call && expr.left != null) {
    let cal = expr.left;
    if (cal.kind == NodeKind.Ident && isLockOrIrqFnName(cal.nameView())) {
      return true;
    }
    if (cal.kind == NodeKind.Member && isLockOrIrqMethodName(cal.nameView())) {
      return true;
    }
  }
  if (exprCallsLockOrIrqPrimitive(expr.left, depth + 1)) return true;
  if (exprCallsLockOrIrqPrimitive(expr.right, depth + 1)) return true;
  if (exprCallsLockOrIrqPrimitive(expr.extra, depth + 1)) return true;
  let ch = expr.firstChild;
  while (ch != null) {
    if (exprCallsLockOrIrqPrimitive(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function stmtCallsLockOrIrqPrimitive(stmt: AstNode?, depth: i32): bool {
  if (stmt == null || depth > 48) return false;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return false;
  if (k == NodeKind.Block) {
    let c = stmt.firstChild;
    while (c != null) {
      if (stmtCallsLockOrIrqPrimitive(c, depth + 1)) return true;
      c = c.next;
    }
    return false;
  }
  if (k == NodeKind.Let) {
    return exprCallsLockOrIrqPrimitive(stmt.right, depth + 1);
  }
  if (k == NodeKind.ExprStmt || k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.Defer) {
    return exprCallsLockOrIrqPrimitive(stmt.left, depth + 1);
  }
  if (k == NodeKind.If) {
    return exprCallsLockOrIrqPrimitive(stmt.left, depth + 1) ||
      stmtCallsLockOrIrqPrimitive(stmt.right, depth + 1) ||
      stmtCallsLockOrIrqPrimitive(stmt.extra, depth + 1);
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    return exprCallsLockOrIrqPrimitive(stmt.left, depth + 1) ||
      stmtCallsLockOrIrqPrimitive(stmt.right, depth + 1);
  }
  if (k == NodeKind.For) {
    return exprCallsLockOrIrqPrimitive(stmt.left, depth + 1) ||
      stmtCallsLockOrIrqPrimitive(stmt.firstChild, depth + 1);
  }
  return false;
}

function typeAcquiresLockOrIrq(prog: AstNode, typeDecl: AstNode): bool {
  let tName = typeDecl.nameView();
  let ctorSv = String.fromCString("constructor" as usize);
  let ctorFn = findFnByName(prog, joinMethodName(tName, ctorSv));
  if (ctorFn != null && ctorFn.right != null && stmtCallsLockOrIrqPrimitive(ctorFn.right, 0)) {
    return true;
  }
  // Check unhoisted constructor on generic types.
  let ch = typeDecl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Fn && ch.hasName(ctorSv) && ch.right != null) {
      if (stmtCallsLockOrIrqPrimitive(ch.right, 0)) return true;
    }
    ch = ch.next;
  }
  return false;
}

function isBorrowedViewTypeName(name: String): bool {
  return name.equals(String.fromCString("Slice" as usize)) ||
    name.equals(String.fromCString("Str" as usize)) ||
    name.equals(String.fromCString("View" as usize)) ||
    name.equals(String.fromCString("Span" as usize)) ||
    name.equals(String.fromCString("ByteView" as usize)) ||
    name.equals(String.fromCString("ByteSlice" as usize)) ||
    name.equals(String.fromCString("BytesView" as usize)) ||
    name.equals(String.fromCString("StrView" as usize)) ||
    name.equals(String.fromCString("StringView" as usize)) ||
    name.equals(String.fromCString("BorrowedSlice" as usize)) ||
    name.equals(String.fromCString("RegionRef" as usize)) ||
    name.equals(String.fromCString("StackRef" as usize));
}

function typeHasBorrowedViewField(typeDecl: AstNode): bool {
  let f = typeDecl.firstChild;
  while (f != null) {
    if (f.kind == NodeKind.Field && f.typeNode != null) {
      let tn = f.typeNode;
      if (tn.kind == NodeKind.TypeNamed && isBorrowedViewTypeName(tn.nameView())) {
        return true;
      }
      if (tn.kind == NodeKind.Slice) {
        return true;
      }
    }
    f = f.next;
  }
  return false;
}

function isClosedEnumVariantName(name: String): bool {
  return name.equals(String.fromCString("Closed" as usize)) ||
    name.equals(String.fromCString("Inactive" as usize)) ||
    name.equals(String.fromCString("Unlocked" as usize)) ||
    name.equals(String.fromCString("Released" as usize)) ||
    name.equals(String.fromCString("Committed" as usize)) ||
    name.equals(String.fromCString("RolledBack" as usize)) ||
    name.equals(String.fromCString("Aborted" as usize)) ||
    name.equals(String.fromCString("Done" as usize));
}

function isActiveBoolFieldName(name: String): bool {
  return name.equals(String.fromCString("active" as usize)) ||
    name.equals(String.fromCString("open" as usize)) ||
    name.equals(String.fromCString("locked" as usize)) ||
    name.equals(String.fromCString("valid" as usize)) ||
    name.equals(String.fromCString("alive" as usize));
}

function isClosedBoolFieldName(name: String): bool {
  return name.equals(String.fromCString("closed" as usize)) ||
    name.equals(String.fromCString("released" as usize)) ||
    name.equals(String.fromCString("done" as usize)) ||
    name.equals(String.fromCString("consumed" as usize)) ||
    name.equals(String.fromCString("committed" as usize)) ||
    name.equals(String.fromCString("rolledBack" as usize)) ||
    name.equals(String.fromCString("aborted" as usize));
}

function stmtTransitionsGuardStateClosed(stmt: AstNode?, depth: i32): bool {
  if (stmt == null || depth > 48) return false;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return false;
  if (k == NodeKind.Block) {
    let c = stmt.firstChild;
    while (c != null) {
      if (stmtTransitionsGuardStateClosed(c, depth + 1)) return true;
      c = c.next;
    }
    return false;
  }
  if (k == NodeKind.ExprStmt && stmt.left != null && stmt.left.kind == NodeKind.Assign) {
    let asg = stmt.left;
    let lhs = asg.left;
    let rhs = asg.right;
    if (lhs != null && lhs.kind == NodeKind.Member && rhs != null) {
      let recv = lhs.left;
      if (recv != null && recv.kind == NodeKind.Ident &&
          (recv.hasName(String.fromCString("this" as usize)) || recv.hasName(String.fromCString("self" as usize)))) {
        let fName = lhs.nameView();
        if (isActiveBoolFieldName(fName) && rhs.kind == NodeKind.Bool && rhs.intVal == 0) {
          return true;
        }
        if (isClosedBoolFieldName(fName) && rhs.kind == NodeKind.Bool && rhs.intVal != 0) {
          return true;
        }
        if (fName.equals(String.fromCString("state" as usize))) {
          if (rhs.kind == NodeKind.Int && rhs.intVal == 0) return true;
          if (rhs.kind == NodeKind.Member && isClosedEnumVariantName(rhs.nameView())) return true;
        }
      }
    }
  }
  if (k == NodeKind.If) {
    return stmtTransitionsGuardStateClosed(stmt.right, depth + 1) ||
      stmtTransitionsGuardStateClosed(stmt.extra, depth + 1);
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    return stmtTransitionsGuardStateClosed(stmt.right, depth + 1);
  }
  if (k == NodeKind.For) {
    return stmtTransitionsGuardStateClosed(stmt.firstChild, depth + 1);
  }
  return false;
}

function isStandardTerminalMethodName(name: String): bool {
  return name.equals(String.fromCString("close" as usize)) ||
    name.equals(String.fromCString("commit" as usize)) ||
    name.equals(String.fromCString("rollback" as usize)) ||
    name.equals(String.fromCString("abort" as usize)) ||
    name.equals(String.fromCString("unlock" as usize)) ||
    name.equals(String.fromCString("release" as usize)) ||
    name.equals(String.fromCString("finish" as usize)) ||
    name.equals(String.fromCString("dispose" as usize)) ||
    name.equals(String.fromCString("drop" as usize)) ||
    name.equals(String.fromCString("reset" as usize));
}

function rebuildResTypeHash(resCount: i32): void {
  if (resCount <= 0) return;
  let cap = 16;
  while (cap < resCount * 2) {
    cap = cap * 2;
  }
  gResTypeBuckets = resZeroBuckets(cap);
  gResTypeMask = cap - 1;
  let tiCur = gResTypesHead;
  while (tiCur != null) {
    if (findResType(tiCur.name) == null) {
      insertResTypeHash(tiCur);
    }
    tiCur = tiCur.next;
  }
}

function collectResourceTypes(prog: AstNode): void {
  gResTypesHead = null;
  gResTypeBuckets = 0;
  gResTypeMask = 0;
  let localSv = String.fromCString("local" as usize);
  let resourceSv = String.fromCString("resource" as usize);
  let closesSv = String.fromCString("closes" as usize);
  let closeMethodSv = String.fromCString("close" as usize);
  let dtorSv = String.fromCString("destructor" as usize);
  let resCount = 0;

  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) {
      let implClose = implementsCloseInterface(cur);
      let isMustClose = implementsMustCloseInterface(cur);
      let inferredLocal = typeAcquiresLockOrIrq(prog, cur) || typeHasBorrowedViewField(cur);
      let isLocal = hasAnn(cur.extra, localSv) || hasAnn(cur.typeNode, localSv) || inferredLocal;
      let isResource = hasAnn(cur.extra, resourceSv) || hasAnn(cur.typeNode, resourceSv) || implClose;
      if (isLocal || isResource) {
        let tName = cur.nameView();
        let hasDtor = findFnByName(prog, joinMethodName(tName, dtorSv)) != null;
        let info = new ResourceTypeInfo(tName, isLocal, isResource, hasDtor);
        info.isScoped = isLocal || inferredLocal;
        info.isMustClose = isMustClose;
        if (implClose) {
          let isThrowing = implementsThrowingCloseInterface(cur);
          if (isThrowing) {
            let disposeMethodSv = String.fromCString("dispose" as usize);
            let disposeFn = findFnByName(prog, joinMethodName(tName, disposeMethodSv));
            if (disposeFn != null && disposeFn.throwsType == null) {
              info.closesHead = new ClosesMethodNode(disposeMethodSv, !isMustClose, info.closesHead);
            } else {
              let closeFn = findFnByName(prog, joinMethodName(tName, closeMethodSv));
              if (closeFn != null && closeFn.throwsType == null) {
                info.closesHead = new ClosesMethodNode(closeMethodSv, !isMustClose, info.closesHead);
              }
            }
          } else {
            let closeFn = findFnByName(prog, joinMethodName(tName, closeMethodSv));
            if (closeFn != null && closeFn.throwsType == null) {
              info.closesHead = new ClosesMethodNode(closeMethodSv, !isMustClose, info.closesHead);
            }
          }
        }
        // Also scan unhoisted methods on generic classes/structs (methods remain under
        // `cur.firstChild` until monomorphization), plus terminal state-transition methods
        // for `MustClose` types.
        let ch = cur.firstChild;
        while (ch != null) {
          if (ch.kind == NodeKind.Fn) {
            if (ch.hasName(dtorSv)) info.hasDtor = true;
            let mName = ch.nameView();
            if (implClose && ch.hasName(closeMethodSv) && ch.throwsType == null && !info.hasClosesMethod(closeMethodSv)) {
              info.closesHead = new ClosesMethodNode(closeMethodSv, !isMustClose, info.closesHead);
            }
            if (isMustClose && ch.throwsType == null && !info.hasClosesMethod(mName)) {
              if (isStandardTerminalMethodName(mName) || (ch.right != null && stmtTransitionsGuardStateClosed(ch.right, 0))) {
                info.closesHead = new ClosesMethodNode(mName, false, info.closesHead);
              }
            }
            let ann = ch.typeNode;
            while (ann != null) {
              if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
                if (!info.hasClosesMethod(mName)) {
                  info.closesHead = new ClosesMethodNode(mName, isDefaultClosesAnn(ann), info.closesHead);
                }
                break;
              }
              ann = ann.next;
            }
          }
          ch = ch.next;
        }
        info.next = gResTypesHead;
        gResTypesHead = info;
        resCount += 1;
      }
    }
    cur = cur.next;
  }

  if (resCount == 0) return;
  rebuildResTypeHash(resCount);

  // Attach hoisted `@closes` / `@closes(default)` methods AND inferred `MustClose`
  // terminal methods (`commit()`, `rollback()`, `abort()`, `unlock()`, or state-field
  // closing transitions) onto their owner `ResourceTypeInfo`.
  cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn) {
      let fnName = cur.nameView();
      let hasClosesAnn = false;
      let isDef = false;
      let ann: AstNode? = cur.typeNode;
      while (ann != null) {
        if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
          hasClosesAnn = true;
          isDef = isDefaultClosesAnn(ann);
          break;
        }
        ann = ann.next;
      }
      let matched: ResourceTypeInfo? = null;
      let p0 = cur.firstChild;
      if (p0 != null && p0.kind == NodeKind.Param && p0.typeNode != null && p0.typeNode.kind == NodeKind.TypeNamed) {
        let cand = findResType(p0.typeNode.nameView());
        if (cand != null) {
          let cn = cand.name;
          unsafe { if (fnName.len > cn.len + 1 && fnName.startsWith(cn) && fnName.data[cn.len] == ('_' as u8)) {
            matched = cand;
          } }
        }
      } else if (cur.extLen > 0) {
        let cand = findResType(cur.extView());
        if (cand != null) {
          let cn = cand.name;
          unsafe { if (fnName.len > cn.len + 1 && fnName.startsWith(cn) && fnName.data[cn.len] == ('_' as u8)) {
            matched = cand;
          } }
        }
      }
      if (hasClosesAnn && matched == null) {
        // Fallback: check each `_` prefix against the hash table (only hits for unusual `@closes` fns).
        let best: ResourceTypeInfo? = null;
        let bestIsFirst = false;
        unsafe { let i = 1;
        let fLen = fnName.len as i32;
        while (i < fLen - 1) {
          if (fnName.data[i] == ('_' as u8)) {
            let pfx = fnName.slice(0, i);
            let cand = findResType(pfx);
            if (cand != null) {
              if (best == null) {
                best = cand;
              } else if (best != cand && !bestIsFirst) {
                // Disambiguate rare multi-prefix match using gResTypesHead order.
                let scan = gResTypesHead;
                while (scan != null) {
                  if (scan == best) { bestIsFirst = true; break; }
                  if (scan == cand) { best = cand; break; }
                  scan = scan.next;
                }
              }
            }
          }
          i += 1;
        } }
        matched = best;
      }
      if (matched != null) {
        let tn = matched.name;
        let mName = fnName.slice(tn.len + 1, fnName.len);
        if (hasClosesAnn) {
          if (!matched.hasClosesMethod(mName)) {
            matched.closesHead = new ClosesMethodNode(mName, isDef, matched.closesHead);
          }
        } else if (matched.isMustClose && cur.throwsType == null && !matched.hasClosesMethod(mName)) {
          if (isStandardTerminalMethodName(mName) || (cur.right != null && stmtTransitionsGuardStateClosed(cur.right, 0))) {
            matched.closesHead = new ClosesMethodNode(mName, false, matched.closesHead);
          }
        }
      }
    }
    cur = cur.next;
  }

  // Transitive fixed-point inference: any struct/class holding a `@local`/inferred-local field
  // is inferred `isLocal = true, isScoped = true`, any struct/class holding a `MustClose` field
  // is inferred `isMustClose = true`, and any struct/class holding a `Closeable`/`@resource` field
  // is inferred `isResource = true` (so RAII synthesizes field-drop `close()` automatically).
  let changed = true;
  let rounds = 0;
  while (changed && rounds < 16) {
    changed = false;
    rounds += 1;
    let addedNew = false;
    cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) {
        let tName = cur.nameView();
        let existing = findResType(tName);
        let needLocal = existing != null && existing.isLocal;
        let needScoped = existing != null && existing.isScoped;
        let needRes = existing != null && existing.isResource;
        let needMustClose = existing != null && existing.isMustClose;
        let fCur = cur.firstChild;
        while (fCur != null) {
          if (fCur.kind == NodeKind.Field && fCur.typeNode != null && fCur.typeNode.kind == NodeKind.TypeNamed) {
            let fInfo = findResType(fCur.typeNode.nameView());
            if (fInfo != null) {
              if (fInfo.isLocal && !needLocal) needLocal = true;
              if (fInfo.isScoped && !needScoped) needScoped = true;
              if (fInfo.isMustClose && !needMustClose) {
                needMustClose = true;
                needRes = true;
              }
              if (fInfo.isResource && !needRes) {
                needRes = true;
              }
            }
          }
          fCur = fCur.next;
        }
        if (existing != null) {
          if (needLocal && !existing.isLocal) {
            existing.isLocal = true;
            changed = true;
          }
          if (needScoped && !existing.isScoped) {
            existing.isScoped = true;
            changed = true;
          }
          if (needMustClose && !existing.isMustClose) {
            existing.isMustClose = true;
            changed = true;
          }
          if (needRes && !existing.isResource) {
            existing.isResource = true;
            changed = true;
          }
        } else if (needLocal || needRes || needMustClose) {
          let hasDtor = findFnByName(prog, joinMethodName(tName, dtorSv)) != null;
          let info = new ResourceTypeInfo(tName, needLocal, needRes, hasDtor);
          info.isExplicitResource = false;
          info.isScoped = needScoped;
          info.isMustClose = needMustClose;
          info.next = gResTypesHead;
          gResTypesHead = info;
          resCount += 1;
          addedNew = true;
          changed = true;
        }
      }
      cur = cur.next;
    }
    if (addedNew) {
      rebuildResTypeHash(resCount);
    }
  }
}

export function findResourceCleanupMethod(prog: AstNode, typeName: String): String {
  let info = findResType(typeName);
  if (info == null) collectResourceTypes(prog);
  info = findResType(typeName);
  if (info != null) {
    let cl = info.defaultOrUniqueCloses();
    if (cl.len > 0) return cl;
  }
  let fullFn = findTypeCleanupFn(prog, typeName);
  if (fullFn.len > typeName.len + 1) {
    return fullFn.slice(typeName.len + 1, fullFn.len);
  }
  if (findFnByName(prog, joinMethodName(typeName, String.fromCString("close" as usize))) != null) {
    return String.fromCString("close" as usize);
  }
  if (findFnByName(prog, joinMethodName(typeName, String.fromCString("exit" as usize))) != null) {
    return String.fromCString("exit" as usize);
  }
  return String.new(0, 0);
}

let gClosesCacheActive: bool = false;
let gClosesCacheProg: AstNode? = null;
let gClosesCacheFns: usize = 0;
let gClosesCacheCount: i32 = 0;
let gClosesCacheCap: i32 = 0;

export function beginClosesFnCache(prog: AstNode): void {
  let closesSv = String.fromCString("closes" as usize);
  if (gClosesCacheCap == 0) {
    gClosesCacheCap = 64;
    gClosesCacheFns = alloc((gClosesCacheCap * 8) as usize);
  }
  gClosesCacheCount = 0;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.typeNode != null && cur.throwsType == null) {
      let ann: AstNode? = cur.typeNode;
      let hasCl = false;
      while (ann != null) {
        if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
          hasCl = true;
          break;
        }
        ann = ann.next;
      }
      if (hasCl) {
        if (gClosesCacheCount >= gClosesCacheCap) {
          let newCap = gClosesCacheCap * 2;
          let newBuf = alloc((newCap * 8) as usize);
          unsafe {
            let oldArr = gClosesCacheFns as usize*;
            let newArr = newBuf as usize*;
            let k = 0;
            while (k < gClosesCacheCount) {
              newArr[k] = oldArr[k];
              k += 1;
            }
          }
          gClosesCacheFns = newBuf;
          gClosesCacheCap = newCap;
        }
        let idx = gClosesCacheCount;
        gClosesCacheCount += 1;
        unsafe { (gClosesCacheFns as usize*)[idx] = cur as usize; }
      }
    }
    cur = cur.next;
  }
  gClosesCacheProg = prog;
  gClosesCacheActive = true;
}

export function endClosesFnCache(): void {
  gClosesCacheActive = false;
  gClosesCacheProg = null;
  gClosesCacheCount = 0;
}

// Unified cleanup hook lookup for ANY class/struct (whether `@resource` or not).
// Resolution order:
//   1. Non-throwing 0-arg `@closes("default")` method on `typeName`
//   2. Sole non-throwing 0-arg `@closes` method on `typeName`
// Returns the full hoisted function name (e.g. `Box__i32_drop`), or empty `String`.
export function findTypeCleanupFn(prog: AstNode, typeName: String): String {
  if (typeName.len <= 0) return String.new(0, 0);
  let closesSv = String.fromCString("closes" as usize);
  let singleCloses = String.new(0, 0);
  let closesCount = 0;

  if (gClosesCacheActive && gClosesCacheProg == prog) {
    let ci = 0;
    while (ci < gClosesCacheCount) {
      let curOpt: AstNode? = null;
      unsafe { curOpt = (gClosesCacheFns as usize*)[ci] as AstNode; }
      if (curOpt != null) {
        let cur = curOpt;
        if (cur.nameLen > typeName.len + 1) {
          let fnName = cur.nameView();
          unsafe { if (fnName.data[typeName.len] == ('_' as u8) && fnName.startsWith(typeName)) {
            let p0 = cur.firstChild;
            let isOwner0Arg = false;
            if (p0 != null && p0.kind == NodeKind.Param && p0.next == null) {
              let p0Ty = p0.typeNode;
              if (p0Ty != null && p0Ty.kind == NodeKind.TypeNamed && p0Ty.hasName(typeName)) {
                isOwner0Arg = true;
              }
            } else if (p0 == null && cur.extLen > 0 && cur.extView().equals(typeName)) {
              isOwner0Arg = true;
            }
            if (isOwner0Arg) {
              let ann: AstNode? = cur.typeNode;
              while (ann != null) {
                if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
                  if (isDefaultClosesAnn(ann)) return fnName;
                  singleCloses = fnName;
                  closesCount += 1;
                  break;
                }
                ann = ann.next;
              }
            }
          } }
        }
      }
      ci += 1;
    }
  } else {
    let cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.typeNode != null && cur.throwsType == null && cur.nameLen > typeName.len + 1) {
        let fnName = cur.nameView();
        unsafe { if (fnName.data[typeName.len] == ('_' as u8) && fnName.startsWith(typeName)) {
          // Verify this hoisted method belongs to `typeName` and takes 0 user arguments (only `this: T`).
          let p0 = cur.firstChild;
          let isOwner0Arg = false;
          if (p0 != null && p0.kind == NodeKind.Param && p0.next == null) {
            let p0Ty = p0.typeNode;
            if (p0Ty != null && p0Ty.kind == NodeKind.TypeNamed && p0Ty.hasName(typeName)) {
              isOwner0Arg = true;
            }
          } else if (p0 == null && cur.extLen > 0 && cur.extView().equals(typeName)) {
            isOwner0Arg = true;
          }
          if (isOwner0Arg) {
            let ann: AstNode? = cur.typeNode;
            while (ann != null) {
              if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
                if (isDefaultClosesAnn(ann)) return fnName;
                singleCloses = fnName;
                closesCount += 1;
                break;
              }
              ann = ann.next;
            }
          }
        } }
      }
      cur = cur.next;
    }
  }

  if (closesCount == 1) return singleCloses;
  // Zero-annotation fallback: if `typeName` implements `Closeable`, `MustClose`, `ThrowingCloseable`,
  // `Close`, or `AutoCloseable`, prefer non-throwing 0-arg `TypeName_dispose` for `ThrowingCloseable`,
  // else non-throwing 0-arg `TypeName_close`.
  let td = findTypeDeclByName(prog, typeName);
  if (td != null && (td.kind == NodeKind.Class || td.kind == NodeKind.Struct)) {
    if (implementsCloseInterface(td)) {
      if (implementsThrowingCloseInterface(td)) {
        let disposeFnName = joinMethodName(typeName, String.fromCString("dispose" as usize));
        let disposeFn = findFnByName(prog, disposeFnName);
        if (disposeFn != null && disposeFn.throwsType == null) {
          let dp0 = disposeFn.firstChild;
          if (dp0 == null || (dp0.kind == NodeKind.Param && dp0.next == null)) {
            return disposeFnName;
          }
        }
      }
      let closeFnName = joinMethodName(typeName, String.fromCString("close" as usize));
      let closeFn = findFnByName(prog, closeFnName);
      if (closeFn != null && closeFn.throwsType == null) {
        let p0 = closeFn.firstChild;
        if (p0 == null || (p0.kind == NodeKind.Param && p0.next == null)) {
          return closeFnName;
        }
      }
    }
  }
  return String.new(0, 0);
}

export function isTypeInferredLocal(prog: AstNode, typeName: String): bool {
  if (gResTypesHead == null) collectResourceTypes(prog);
  let info = findResType(typeName);
  return info != null && info.isLocal;
}

export function isTypeInferredScoped(prog: AstNode, typeName: String): bool {
  if (gResTypesHead == null) collectResourceTypes(prog);
  let info = findResType(typeName);
  return info != null && info.isScoped;
}

export function isMustCloseType(prog: AstNode, typeName: String): bool {
  if (gResTypesHead == null) collectResourceTypes(prog);
  let info = findResType(typeName);
  return info != null && info.isMustClose;
}

export function isClosesMethodOnType(prog: AstNode, typeName: String, methodName: String): bool {
  let info = findResType(typeName);
  if (info == null) collectResourceTypes(prog);
  info = findResType(typeName);
  if (info != null && info.hasClosesMethod(methodName)) return true;
  let joined = joinMethodName(typeName, methodName);
  let fn = findFnByName(prog, joined);
  if (fn != null) {
    return hasAnn(fn.typeNode, String.fromCString("closes" as usize));
  }
  return false;
}

function inferLocalTypeName(prog: AstNode, letStmt: AstNode): String {
  let tn = letStmt.typeNode;
  if (tn != null && tn.kind == NodeKind.TypeNamed) return tn.nameView();
  let rhs = letStmt.right;
  if (rhs == null) return String.new(0, 0);
  if (rhs.kind == NodeKind.NewExpr && rhs.typeNode != null && rhs.typeNode.kind == NodeKind.TypeNamed) {
    return rhs.typeNode.nameView();
  }
  if (rhs.kind == NodeKind.RecordLit && rhs.left != null) {
    return rhs.left.nameView();
  }
  if (rhs.kind == NodeKind.Call && rhs.left != null) {
    let cal = rhs.left;
    if (cal.kind == NodeKind.Member && cal.left != null && cal.left.kind == NodeKind.Ident) {
      let fn = findFnByName(prog, joinMethodName(cal.left.nameView(), cal.nameView()));
      if (fn != null && fn.extra != null && fn.extra.kind == NodeKind.TypeNamed) {
        return fn.extra.nameView();
      }
    } else if (cal.kind == NodeKind.Ident) {
      let fn = findFnByName(prog, cal.nameView());
      if (fn != null && fn.extra != null && fn.extra.kind == NodeKind.TypeNamed) {
        return fn.extra.nameView();
      }
    }
  }
  return String.new(0, 0);
}

class TrackedLocal {
  name: String;
  info: ResourceTypeInfo;
  open: bool;
  isUsing: bool;
  fileId: i32;
  line: i32;
  col: i32;
  depth: i32;
  next: TrackedLocal?;

  constructor(
    name: String,
    info: ResourceTypeInfo,
    isUsing: bool,
    fileId: i32,
    line: i32,
    col: i32,
    depth: i32,
    next: TrackedLocal?
  ) {
    this.name = name;
    this.info = info;
    this.open = true;
    this.isUsing = isUsing;
    this.fileId = fileId;
    this.line = line;
    this.col = col;
    this.depth = depth;
    this.next = next;
  }
}

class OpenSnapshot {
  entry: TrackedLocal;
  open: bool;
  next: OpenSnapshot?;

  constructor(entry: TrackedLocal, open: bool, next: OpenSnapshot?) {
    this.entry = entry;
    this.open = open;
    this.next = next;
  }
}

function saveOpenState(head: TrackedLocal?): OpenSnapshot? {
  let snap: OpenSnapshot? = null;
  let cur = head;
  while (cur != null) {
    snap = new OpenSnapshot(cur, cur.open, snap);
    cur = cur.next;
  }
  return snap;
}

function restoreOpenState(snap: OpenSnapshot?): void {
  let s = snap;
  while (s != null) {
    s.entry.open = s.open;
    s = s.next;
  }
}

function mergeOpenState(snap: OpenSnapshot?): void {
  // Conservative join: a resource is considered still open if open on EITHER branch.
  let s = snap;
  while (s != null) {
    if (s.open) s.entry.open = true;
    s = s.next;
  }
}

function findTracked(head: TrackedLocal?, name: String): TrackedLocal? {
  let cur = head;
  while (cur != null) {
    if (cur.name.equals(name)) return cur;
    cur = cur.next;
  }
  return null;
}

function resIsCompilerTemp(ptr: usize, len: i32): bool {
  if (ptr == 0 || len < 2) return false;
  unsafe { return (ptr as u8*)[0] == ('_' as u8) && (ptr as u8*)[1] == ('_' as u8); }
}

function reportUnclosed(entry: TrackedLocal): void {
  let mb = new ByteBuffer(128);
  if (entry.info.isMustClose) {
    mb.writeString("MustClose '" as u8*);
  } else {
    mb.writeString("@resource '" as u8*);
  }
  mb.writeView(entry.name);
  mb.writeString("' must be closed before scope exit" as u8*);
  diagErrorAtFileId(entry.fileId, entry.line, entry.col, mb.toView());
}

function checkExprForResourceAndAwait(
  expr: AstNode?,
  locals: TrackedLocal?,
  isAsync: bool,
  depth: i32
): void {
  if (expr == null || depth > 64) return;
  let k = expr.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Await && isAsync) {
    let cur = locals;
    while (cur != null) {
      if (cur.open && cur.info.isLocal) {
        diagErrorAtFileId(expr.fileId, expr.line, expr.col, "cannot hold @local value across 'await'");
      }
      cur = cur.next;
    }
  }
  if (k == NodeKind.Call && expr.left != null && expr.left.kind == NodeKind.Member) {
    let mem = expr.left;
    if (mem.left != null && mem.left.kind == NodeKind.Ident) {
      let tr = findTracked(locals, mem.left.nameView());
      if (tr != null && tr.info.hasClosesMethod(mem.nameView())) {
        tr.open = false;
      }
    }
  }
  if (k == NodeKind.Assign && expr.right != null && expr.right.kind == NodeKind.Ident) {
    let rhsTr = findTracked(locals, expr.right.nameView());
    if (rhsTr != null && rhsTr.info.isResource) {
      let lhs = expr.left;
      if (lhs != null && (lhs.kind == NodeKind.Member || lhs.kind == NodeKind.Index || (lhs.kind == NodeKind.Ident && rhsTr.info.isMustClose))) {
        rhsTr.open = false;
      }
    }
  }
  checkExprForResourceAndAwait(expr.left, locals, isAsync, depth + 1);
  checkExprForResourceAndAwait(expr.right, locals, isAsync, depth + 1);
  checkExprForResourceAndAwait(expr.extra, locals, isAsync, depth + 1);
  let ch = expr.firstChild;
  while (ch != null) {
    checkExprForResourceAndAwait(ch, locals, isAsync, depth + 1);
    ch = ch.next;
  }
}

class ResourceState {
  locals: TrackedLocal?;
  prog: AstNode;
  isAsync: bool;

  constructor(prog: AstNode, isAsync: bool) {
    this.locals = null;
    this.prog = prog;
    this.isAsync = isAsync;
  }
}

function checkExitUnclosed(locals: TrackedLocal?, minDepth: i32, retExpr: AstNode?, isThrow: bool): void {
  let cur = locals;
  while (cur != null && cur.depth >= minDepth) {
    let needClose = (!isThrow) if cur.info.isMustClose else (cur.info.isExplicitResource && !cur.info.hasDtor && cur.info.defaultOrUniqueCloses().len == 0);
    if (cur.open && !cur.isUsing && needClose) {
      let isReturned = retExpr != null && retExpr.kind == NodeKind.Ident && retExpr.hasName(cur.name);
      if (!isReturned) {
        reportUnclosed(cur);
      }
    }
    cur = cur.next;
  }
}

function checkStmtResources(stmt: AstNode?, st: ResourceState, blockDepth: i32, recDepth: i32): bool {
  if (stmt == null || recDepth > 64) return false;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return false;
  if (k == NodeKind.Block) {
    let savedHead = st.locals;
    let terminated = false;
    let c = stmt.firstChild;
    while (c != null) {
      if (!terminated) {
        if (checkStmtResources(c, st, blockDepth + 1, recDepth + 1)) {
          terminated = true;
        }
      }
      c = c.next;
    }
    if (!terminated) {
      let cur = st.locals;
      while (cur != savedHead && cur != null) {
        let needClose = cur.info.isMustClose ||
          (cur.info.isExplicitResource && !cur.info.hasDtor && cur.info.defaultOrUniqueCloses().len == 0);
        if (cur.open && !cur.isUsing && needClose) {
          reportUnclosed(cur);
        }
        cur = cur.next;
      }
    }
    st.locals = savedHead;
    return terminated;
  }
  if (k == NodeKind.Let) {
    checkExprForResourceAndAwait(stmt.right, st.locals, st.isAsync, 0);
    if (stmt.right != null && stmt.right.kind == NodeKind.Ident && !resIsCompilerTemp(stmt.namePtr, stmt.nameLen)) {
      let movedTr = findTracked(st.locals, stmt.right.nameView());
      if (movedTr != null && movedTr.info.isMustClose) {
        movedTr.open = false;
      }
    }
    let tName = inferLocalTypeName(st.prog, stmt);
    if (tName.len > 0) {
      let info = findResType(tName);
      if (info != null) {
        let isUsing = stmt.isLetUsing();
        st.locals = new TrackedLocal(
          stmt.nameView(),
          info,
          isUsing,
          stmt.fileId,
          stmt.line,
          stmt.col,
          blockDepth,
          st.locals
        );
      }
    }
    return false;
  }
  if (k == NodeKind.ExprStmt) {
    checkExprForResourceAndAwait(stmt.left, st.locals, st.isAsync, 0);
    return false;
  }
  if (k == NodeKind.Return) {
    checkExprForResourceAndAwait(stmt.left, st.locals, st.isAsync, 0);
    checkExitUnclosed(st.locals, 0, stmt.left, false);
    return true;
  }
  if (k == NodeKind.Throw) {
    checkExprForResourceAndAwait(stmt.left, st.locals, st.isAsync, 0);
    checkExitUnclosed(st.locals, 0, null, true);
    return true;
  }
  if (k == NodeKind.If) {
    checkExprForResourceAndAwait(stmt.left, st.locals, st.isAsync, 0);
    let before = saveOpenState(st.locals);
    let thenTerm = checkStmtResources(stmt.right, st, blockDepth, recDepth + 1);
    let afterThen = saveOpenState(st.locals);
    restoreOpenState(before);
    let elseTerm = false;
    if (stmt.extra != null) {
      elseTerm = checkStmtResources(stmt.extra, st, blockDepth, recDepth + 1);
    }
    if (thenTerm && !elseTerm) {
      // keep else state
    } else if (!thenTerm && elseTerm) {
      restoreOpenState(afterThen);
    } else if (!thenTerm && !elseTerm) {
      mergeOpenState(afterThen);
    }
    return thenTerm && elseTerm;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    checkExprForResourceAndAwait(stmt.left, st.locals, st.isAsync, 0);
    let before = saveOpenState(st.locals);
    checkStmtResources(stmt.right, st, blockDepth, recDepth + 1);
    mergeOpenState(before);
    return false;
  }
  if (k == NodeKind.For) {
    checkExprForResourceAndAwait(stmt.left, st.locals, st.isAsync, 0);
    let before = saveOpenState(st.locals);
    checkStmtResources(stmt.firstChild, st, blockDepth, recDepth + 1);
    mergeOpenState(before);
    return false;
  }
  return false;
}

function validateDefaultCloses(prog: AstNode): void {
  let closesSv = String.fromCString("closes" as usize);
  // Pre-index all hoisted `@closes("default")` functions once by owner type name.
  let defCap = 64;
  let defBuckets = resZeroBuckets(defCap);
  let defTails = resZeroBuckets(defCap);
  let defMask = defCap - 1;
  let defCount = 0;

  let fnScan = prog.firstChild;
  while (fnScan != null) {
    if (fnScan.kind == NodeKind.Fn && fnScan.typeNode != null) {
      let ann: AstNode? = fnScan.typeNode;
      let isDef = false;
      while (ann != null) {
        if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv) && isDefaultClosesAnn(ann)) {
          isDef = true;
          break;
        }
        ann = ann.next;
      }
      if (isDef) {
        let p0 = fnScan.firstChild;
        let ownerPtr: usize = 0;
        let ownerLen: i32 = 0;
        let extraParams = false;
        if (p0 != null && p0.kind == NodeKind.Param) {
          let p0Ty = p0.typeNode;
          if (p0Ty != null && p0Ty.kind == NodeKind.TypeNamed && p0Ty.nameLen > 0) {
            ownerPtr = p0Ty.namePtr;
            ownerLen = p0Ty.nameLen;
            if (p0.next != null) extraParams = true;
          }
        } else if (p0 == null && fnScan.extLen > 0) {
          ownerPtr = fnScan.extPtr;
          ownerLen = fnScan.extLen;
        }
        if (ownerLen > 0) {
          let fnName = fnScan.nameView();
          unsafe { if (
            fnName.len > ownerLen + 1 &&
            (fnName.data as u8*)[ownerLen] == ('_' as u8) &&
            bytesSliceEqual(fnName.data as usize, ownerLen, ownerPtr, ownerLen)
          ) {
            if (defCount * 4 >= defCap * 3) {
              let newCap = defCap * 2;
              let newBuckets = resZeroBuckets(newCap);
              let newTails = resZeroBuckets(newCap);
              let newMask = newCap - 1;
              let bi = 0;
              while (bi < defCap) {
                let s = (defBuckets as usize*)[bi];
                if (s != 0) {
                  let node: ResDefClosesFn? = s as ResDefClosesFn;
                  while (node != null) {
                    let nxt = node.next;
                    node.next = null;
                    let nb = (fnv1a32Res(node.ownerPtr, node.ownerLen) as i32) & newMask;
                    let dt = (newTails as usize*)[nb];
                    if (dt == 0) {
                      (newBuckets as usize*)[nb] = node as usize;
                      (newTails as usize*)[nb] = node as usize;
                    } else {
                      (dt as ResDefClosesFn).next = node;
                      (newTails as usize*)[nb] = node as usize;
                    }
                    node = nxt;
                  }
                }
                bi += 1;
              }
              defBuckets = newBuckets;
              defTails = newTails;
              defCap = newCap;
              defMask = newMask;
            }
            let entry = ResDefClosesFn {
              fnNode: fnScan,
              ownerPtr: ownerPtr,
              ownerLen: ownerLen,
              extraParams: extraParams,
              next: null,
            };
            let b = (fnv1a32Res(ownerPtr, ownerLen) as i32) & defMask;
            let tail = (defTails as usize*)[b];
            if (tail == 0) {
              (defBuckets as usize*)[b] = entry as usize;
              (defTails as usize*)[b] = entry as usize;
            } else {
              (tail as ResDefClosesFn).next = entry;
              (defTails as usize*)[b] = entry as usize;
            }
            defCount += 1;
          } }
        }
      }
    }
    fnScan = fnScan.next;
  }

  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct) {
      let tName = cur.nameView();
      let tLen = cur.nameLen;
      let tPtr = cur.namePtr;
      let defaultCount = 0;
      // 1. Check unhoisted methods (generic classes/structs)
      let ch = cur.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Fn) {
          let ann = ch.typeNode;
          while (ann != null) {
            if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv) && isDefaultClosesAnn(ann)) {
              if (ch.firstChild != null) {
                let mb = new ByteBuffer(128);
                mb.writeString("@closes(\"default\") method '" as u8*);
                mb.writeView(ch.nameView());
                mb.writeString("' must take no parameters" as u8*);
                diagErrorAtFileId(ch.fileId, ch.line, ch.col, mb.toView());
              }
              defaultCount += 1;
              if (defaultCount > 1) {
                let mb = new ByteBuffer(128);
                mb.writeString("type '" as u8*);
                mb.writeView(tName);
                mb.writeString("' cannot have multiple @closes(\"default\") methods" as u8*);
                diagErrorAtFileId(ch.fileId, ch.line, ch.col, mb.toView());
              }
              break;
            }
            ann = ann.next;
          }
        }
        ch = ch.next;
      }
      // 2. Check hoisted methods on concrete classes/structs (O(1) bucket lookup)
      if (defCount > 0 && tLen > 0) {
        let b = (fnv1a32Res(tPtr, tLen) as i32) & defMask;
        unsafe { let slot = (defBuckets as usize*)[b];
        if (slot != 0) {
          let dc: ResDefClosesFn? = slot as ResDefClosesFn;
          while (dc != null) {
            if (dc.ownerLen == tLen && bytesSliceEqual(dc.ownerPtr, tLen, tPtr, tLen)) {
              let fn = dc.fnNode;
              if (dc.extraParams) {
                let fnName = fn.nameView();
                let mb = new ByteBuffer(128);
                mb.writeString("@closes(\"default\") method '" as u8*);
                mb.writeView(fnName.slice(tLen + 1, fnName.len));
                mb.writeString("' must take no parameters" as u8*);
                diagErrorAtFileId(fn.fileId, fn.line, fn.col, mb.toView());
              }
              defaultCount += 1;
              if (defaultCount > 1) {
                let mb = new ByteBuffer(128);
                mb.writeString("type '" as u8*);
                mb.writeView(tName);
                mb.writeString("' cannot have multiple @closes(\"default\") methods" as u8*);
                diagErrorAtFileId(fn.fileId, fn.line, fn.col, mb.toView());
              }
            }
            dc = dc.next;
          }
        } }
      }
    }
    cur = cur.next;
  }
}

function resSliceContains(hayPtr: usize, hayLen: i32, needle: u8*, needleLen: i32): bool {
  if (needleLen <= 0 || hayLen < needleLen) return false;
  let limit = hayLen - needleLen;
  let i = 0;
  while (i <= limit) {
    if (bytesSliceEqual(hayPtr + (i as usize), needleLen, needle as usize, needleLen)) return true;
    i += 1;
  }
  return false;
}

function isStdlibFileForTypestate(fileId: i32): bool {
  if (fileId <= 0) return false;
  let fp = diagFilePathForId(fileId);
  if (!fp.isValid() || fp.len <= 0) return false;
  let p = fp.data as usize;
  let l = fp.len as i32;
  if (resSliceContains(p, l, "/std/" as u8*, 5)) return true;
  if (resSliceContains(p, l, "\\std\\" as u8*, 5)) return true;
  if (resSliceContains(p, l, "@modelscript/std" as u8*, 16)) return true;
  return false;
}

function isExcludedTypestateType(name: String): bool {
  if (name.equals(String.fromCString("Slab" as usize))) return true;
  if (name.equals(String.fromCString("DmaPool" as usize))) return true;
  if (name.equals(String.fromCString("Arena" as usize))) return true;
  if (name.equals(String.fromCString("MutexGuard" as usize))) return true;
  if (name.equals(String.fromCString("LockGuard" as usize))) return true;
  if (name.equals(String.fromCString("FiberScheduler" as usize))) return true;
  if (name.equals(String.fromCString("StringBuffer" as usize))) return true;
  if (name.equals(String.fromCString("Box" as usize))) return true;
  if (name.equals(String.fromCString("Vector" as usize))) return true;
  return false;
}

const TS_MAX_METHODS: i32 = 32;
const TS_MAX_SEQ: i32 = 64;

class TypestateTypeSpec {
  typeName: String;
  methodCount: i32;
  methodPtrs: usize*;
  methodLens: i32*;
  requiresOpenFlags: i32*;
  closesFlags: i32*;
  hasAnyClose: bool;
  hasAnyReqOpen: bool;
  next: TypestateTypeSpec?;

  constructor(typeName: String) {
    this.typeName = typeName;
    this.methodCount = 0;
    this.hasAnyClose = false;
    this.hasAnyReqOpen = false;
    this.next = null;
    unsafe {
      this.methodPtrs = alloc((TS_MAX_METHODS as usize) * 8) as usize*;
      this.methodLens = alloc((TS_MAX_METHODS as usize) * 4) as i32*;
      this.requiresOpenFlags = alloc((TS_MAX_METHODS as usize) * 4) as i32*;
      this.closesFlags = alloc((TS_MAX_METHODS as usize) * 4) as i32*;
      let i = 0;
      while (i < TS_MAX_METHODS) {
        this.methodPtrs[i] = 0;
        this.methodLens[i] = 0;
        this.requiresOpenFlags[i] = 0;
        this.closesFlags[i] = 0;
        i += 1;
      }
    }
  }

  findMethodIdx(mName: String): i32 {
    let mLen = mName.len as i32;
    let mPtr = mName.data as usize;
    let i = 0;
    while (i < this.methodCount) {
      unsafe {
        if (this.methodLens[i] == mLen && bytesSliceEqual(this.methodPtrs[i], mLen, mPtr, mLen)) {
          return i;
        }
      }
      i += 1;
    }
    return -1;
  }

  addMethod(mName: String, reqOpen: bool, closes: bool): void {
    if (this.methodCount >= TS_MAX_METHODS) return;
    let idx = this.methodCount;
    this.methodCount += 1;
    unsafe {
      this.methodPtrs[idx] = mName.data as usize;
      this.methodLens[idx] = mName.len as i32;
      this.requiresOpenFlags[idx] = 1 if reqOpen else 0;
      this.closesFlags[idx] = 1 if closes else 0;
    }
    if (reqOpen) this.hasAnyReqOpen = true;
    if (closes) this.hasAnyClose = true;
  }
}

function isBoolClosedStateField(name: String): bool {
  return name.equals(String.fromCString("closed" as usize)) ||
    name.equals(String.fromCString("released" as usize)) ||
    name.equals(String.fromCString("done" as usize)) ||
    name.equals(String.fromCString("consumed" as usize)) ||
    name.equals(String.fromCString("committed" as usize)) ||
    name.equals(String.fromCString("rolledBack" as usize)) ||
    name.equals(String.fromCString("aborted" as usize));
}

function isBoolOpenStateField(name: String): bool {
  return name.equals(String.fromCString("active" as usize)) ||
    name.equals(String.fromCString("open" as usize)) ||
    name.equals(String.fromCString("locked" as usize)) ||
    name.equals(String.fromCString("valid" as usize)) ||
    name.equals(String.fromCString("alive" as usize));
}

function exprIsThisStateField(expr: AstNode?, fieldName: String): bool {
  if (expr == null || expr.kind != NodeKind.Member) return false;
  let recv = expr.left;
  if (recv == null || recv.kind != NodeKind.Ident) return false;
  if (!recv.hasName(String.fromCString("this" as usize))) return false;
  return expr.hasName(fieldName);
}

function exprRequiresFieldOpen(expr: AstNode?, fieldName: String, isClosedField: bool): bool {
  if (expr == null) return false;
  if (!isClosedField && exprIsThisStateField(expr, fieldName)) return true;
  if (isClosedField && expr.kind == NodeKind.Unary && expr.op == TK_BANG && exprIsThisStateField(expr.left, fieldName)) {
    return true;
  }
  return false;
}

function stmtHasIdempotentEarlyReturn(body: AstNode, fieldName: String, isClosedField: bool): bool {
  let s = body.firstChild;
  if (s == null) return false;
  if (s.kind != NodeKind.If) return false;
  let cond = s.left;
  if (cond == null) return false;
  let checksAlreadyClosed = false;
  if (isClosedField && exprIsThisStateField(cond, fieldName)) checksAlreadyClosed = true;
  if (!isClosedField && cond.kind == NodeKind.Unary && cond.op == TK_BANG && exprIsThisStateField(cond.left, fieldName)) {
    checksAlreadyClosed = true;
  }
  if (!checksAlreadyClosed) return false;
  let th = s.right;
  if (th == null) return false;
  if (th.kind == NodeKind.Return) return true;
  if (th.kind == NodeKind.Block && th.firstChild != null && th.firstChild.kind == NodeKind.Return) return true;
  return false;
}

function methodUnconditionallyClosesField(fnNode: AstNode, fieldName: String, isClosedField: bool): bool {
  let body = fnNode.right;
  if (body == null || body.kind != NodeKind.Block) return false;
  if (stmtHasIdempotentEarlyReturn(body, fieldName, isClosedField)) return false;
  let s = body.firstChild;
  while (s != null) {
    if (s.kind == NodeKind.ExprStmt && s.left != null && s.left.kind == NodeKind.Assign) {
      let asg = s.left;
      if (exprIsThisStateField(asg.left, fieldName) && asg.right != null) {
        let rhs = asg.right;
        let rhsIsTrue = rhs.kind == NodeKind.Bool && rhs.intVal != 0;
        let rhsIsFalse = rhs.kind == NodeKind.Bool && rhs.intVal == 0;
        let rhsIsClosedEnum = false;
        if (rhs.kind == NodeKind.Member && rhs.hasName(String.fromCString("Closed" as usize))) {
          rhsIsClosedEnum = true;
        }
        let tr = classifyStateFieldTransition(fieldName, rhsIsFalse, rhsIsTrue, rhsIsClosedEnum);
        if (tr == TS_TRANS_CLOSE) return true;
      }
    }
    s = s.next;
  }
  return false;
}

function methodRequiresFieldOpen(fnNode: AstNode, fieldName: String, isClosedField: bool): bool {
  let c = fnNode.typeNode;
  while (c != null) {
    if (c.kind == NodeKind.Contract && c.op == CONTRACT_REQUIRE && exprRequiresFieldOpen(c.left, fieldName, isClosedField)) {
      return true;
    }
    c = c.next;
  }
  let body = fnNode.right;
  if (body != null && body.kind == NodeKind.Block) {
    let s = body.firstChild;
    if (s != null && s.kind == NodeKind.ExprStmt) {
      let call = s.left;
      if (call != null && call.kind == NodeKind.Call) {
        let cal = call.left;
        if (cal != null && cal.kind == NodeKind.Ident && cal.hasName(String.fromCString("require" as usize))) {
          if (exprRequiresFieldOpen(call.firstChild, fieldName, isClosedField)) return true;
        }
      }
    }
  }
  return false;
}

function collectTypestateSpecs(prog: AstNode): TypestateTypeSpec? {
  let head: TypestateTypeSpec? = null;
  let td = prog.firstChild;
  while (td != null) {
    if ((td.kind == NodeKind.Class || td.kind == NodeKind.Struct) && !isStdlibFileForTypestate(td.fileId)) {
      let tName = td.nameView();
      if (!isExcludedTypestateType(tName) && implementsCloseInterface(td)) {
        let stateFieldName = String.new(0, 0);
        let isClosedField = false;
        let ch = td.firstChild;
        while (ch != null) {
          if (ch.kind == NodeKind.Field && ch.nameLen > 0) {
            let fnm = ch.nameView();
            if (isBoolClosedStateField(fnm)) {
              stateFieldName = fnm;
              isClosedField = true;
              break;
            }
            if (isBoolOpenStateField(fnm) || fnm.equals(String.fromCString("state" as usize))) {
              stateFieldName = fnm;
              isClosedField = false;
              break;
            }
          }
          ch = ch.next;
        }
        if (stateFieldName.len > 0) {
          let spec = new TypestateTypeSpec(tName);
          let m = td.firstChild;
          while (m != null) {
            if (m.kind == NodeKind.Fn && m.nameLen > 0 && !m.hasName(String.fromCString("constructor" as usize))) {
              let mName = m.nameView();
              let reqOpen = methodRequiresFieldOpen(m, stateFieldName, isClosedField);
              let closes = methodUnconditionallyClosesField(m, stateFieldName, isClosedField);
              spec.addMethod(mName, reqOpen, closes);
            }
            m = m.next;
          }
          // Also scan hoisted methods (`TypeName_method`).
          let pf = prog.firstChild;
          while (pf != null) {
            if (pf.kind == NodeKind.Fn && pf.right != null && pf.nameLen > tName.len + 1) {
              let fName = pf.nameView();
              unsafe {
                if ((fName.data as u8*)[tName.len] == ('_' as u8) && fName.startsWith(tName)) {
                  let mName = fName.slice(tName.len + 1, fName.len);
                  if (spec.findMethodIdx(mName) < 0 && !mName.equals(String.fromCString("constructor" as usize))) {
                    let reqOpen = methodRequiresFieldOpen(pf, stateFieldName, isClosedField);
                    let closes = methodUnconditionallyClosesField(pf, stateFieldName, isClosedField);
                    spec.addMethod(mName, reqOpen, closes);
                  }
                }
              }
            }
            pf = pf.next;
          }
          if (spec.hasAnyClose) {
            spec.next = head;
            head = spec;
          }
        }
      }
    }
    td = td.next;
  }
  return head;
}

function findTypestateSpec(head: TypestateTypeSpec?, name: String): TypestateTypeSpec? {
  let cur = head;
  while (cur != null) {
    if (cur.typeName.equals(name)) return cur;
    cur = cur.next;
  }
  return null;
}

class TsLocalEntry {
  name: String;
  spec: TypestateTypeSpec;
  seqMethods: i32*;
  seqLen: i32;
  lastNode: AstNode?;
  next: TsLocalEntry?;

  constructor(name: String, spec: TypestateTypeSpec, next: TsLocalEntry?) {
    this.name = name;
    this.spec = spec;
    this.seqLen = 0;
    this.lastNode = null;
    this.next = next;
    unsafe { this.seqMethods = alloc((TS_MAX_SEQ as usize) * 4) as i32*; }
  }
}

function verifyTsLocalSequence(entry: TsLocalEntry): void {
  if (entry.seqLen <= 0) return;
  let rc = verifyTypestateFieldPredicates(
    true,
    entry.spec.methodCount,
    entry.spec.requiresOpenFlags,
    entry.spec.closesFlags,
    entry.seqLen,
    entry.seqMethods,
    false
  );
  let last = entry.lastNode;
  if (last == null) return;
  if (rc == TYPESTATE_DOUBLE_CLOSE) {
    let mb = new ByteBuffer(96);
    mb.writeString("resource '" as u8*);
    mb.writeView(entry.name);
    mb.writeString("' closed more than once" as u8*);
    diagErrorAtFileId(last.fileId, last.line, last.col, mb.toView());
  } else if (rc == TYPESTATE_USE_AFTER_CLOSE) {
    let mb = new ByteBuffer(96);
    mb.writeString("cannot use resource '" as u8*);
    mb.writeView(entry.name);
    mb.writeString("' after it has been closed" as u8*);
    diagErrorAtFileId(last.fileId, last.line, last.col, mb.toView());
  }
}

function checkBlockTypestate(prog: AstNode, block: AstNode, specs: TypestateTypeSpec?): void {
  if (specs == null || block.kind != NodeKind.Block) return;
  let locals: TsLocalEntry? = null;
  let s = block.firstChild;
  while (s != null) {
    if (s.kind == NodeKind.Let && s.nameLen > 0) {
      let tn = inferLocalTypeName(prog, s);
      let sp = findTypestateSpec(specs, tn);
      if (sp != null) {
        locals = new TsLocalEntry(s.nameView(), sp, locals);
      }
    } else if (s.kind == NodeKind.ExprStmt && s.left != null && s.left.kind == NodeKind.Call) {
      let cal = s.left.left;
      if (cal != null && cal.kind == NodeKind.Member && cal.left != null && cal.left.kind == NodeKind.Ident) {
        let recvName = cal.left.nameView();
        let lc = locals;
        while (lc != null) {
          if (lc.name.equals(recvName)) {
            let mIdx = lc.spec.findMethodIdx(cal.nameView());
            if (mIdx >= 0 && lc.seqLen < TS_MAX_SEQ) {
              unsafe { lc.seqMethods[lc.seqLen] = mIdx; }
              lc.seqLen += 1;
              lc.lastNode = s.left;
              verifyTsLocalSequence(lc);
            }
            break;
          }
          lc = lc.next;
        }
      }
    } else if (s.kind == NodeKind.If || s.kind == NodeKind.While || s.kind == NodeKind.For || s.kind == NodeKind.ForIn || s.kind == NodeKind.Try) {
      // Flush sequences conservatively before branching / looping so branch-conditional closes
      // cannot trigger false positives after the branch.
      let lc = locals;
      while (lc != null) {
        lc.seqLen = 0;
        lc = lc.next;
      }
    }
    s = s.next;
  }
}

export function checkResourcesAndLocalAwait(prog: AstNode): void {
  validateDefaultCloses(prog);
  collectResourceTypes(prog);
  let tsSpecs = collectTypestateSpecs(prog);
  if (gResTypesHead == null && tsSpecs == null) return;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_DECLARE) == 0) {
      let body = cur.right;
      if (body != null) {
        if (gResTypesHead != null) {
          let isAsync = (cur.op & DECL_FLAG_ASYNC) != 0;
          let st = new ResourceState(prog, isAsync);
          checkStmtResources(body, st, 0, 0);
        }
        if (tsSpecs != null && !isStdlibFileForTypestate(cur.fileId)) {
          checkBlockTypestate(prog, body, tsSpecs);
        }
      }
    }
    cur = cur.next;
  }
}

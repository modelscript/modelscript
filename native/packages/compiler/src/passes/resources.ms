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
import { diagErrorAtFileId } from "../diag";
import {
  AstNode,
  DECL_FLAG_ASYNC,
  DECL_FLAG_DECLARE,
  LET_FLAG_USING,
  NodeKind,
} from "../ir/ast";
import { findFnByName, joinMethodName } from "../elaborate/decls";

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
  isResource: bool;
  hasDtor: bool;
  closesHead: ClosesMethodNode?;
  next: ResourceTypeInfo?;

  constructor(name: String, isLocal: bool, isResource: bool, hasDtor: bool) {
    this.name = name;
    this.isLocal = isLocal;
    this.isResource = isResource;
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
  let closeSv = String.fromCString("Close" as usize);
  let autoCloseSv = String.fromCString("AutoCloseable" as usize);
  let tn = typeDecl.typeNode;
  while (tn != null) {
    if (tn.kind == NodeKind.TypeNamed && (tn.hasName(closeSv) || tn.hasName(autoCloseSv))) {
      return true;
    }
    tn = tn.next;
  }
  return false;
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
      let isLocal = hasAnn(cur.extra, localSv) || hasAnn(cur.typeNode, localSv);
      let implClose = implementsCloseInterface(cur);
      let isResource = hasAnn(cur.extra, resourceSv) || hasAnn(cur.typeNode, resourceSv) || implClose;
      if (isLocal || isResource) {
        let tName = cur.nameView();
        let hasDtor = findFnByName(prog, joinMethodName(tName, dtorSv)) != null;
        let info = new ResourceTypeInfo(tName, isLocal, isResource, hasDtor);
        if (implClose) {
          let closeFn = findFnByName(prog, joinMethodName(tName, closeMethodSv));
          if (closeFn != null && closeFn.throwsType == null) {
            info.closesHead = new ClosesMethodNode(closeMethodSv, true, info.closesHead);
          }
        }
        // Also scan unhoisted methods on generic classes/structs (methods remain under
        // `cur.firstChild` until monomorphization).
        let ch = cur.firstChild;
        while (ch != null) {
          if (ch.kind == NodeKind.Fn) {
            if (ch.hasName(dtorSv)) info.hasDtor = true;
            if (implClose && ch.hasName(closeMethodSv) && ch.throwsType == null && !info.hasClosesMethod(closeMethodSv)) {
              info.closesHead = new ClosesMethodNode(closeMethodSv, true, info.closesHead);
            }
            let ann = ch.typeNode;
            while (ann != null) {
              if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
                let mName = ch.nameView();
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

  // Attach hoisted `@closes` / `@closes(default)` methods onto their owner `ResourceTypeInfo`.
  cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.typeNode != null) {
      let ann: AstNode? = cur.typeNode;
      while (ann != null) {
        if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
          let isDef = isDefaultClosesAnn(ann);
          let fnName = cur.nameView();
          // Try direct owner lookup first (O(1)) via `p0.typeNode` or `extView`,
          // preserving exact match semantics of the prefix scan.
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
          if (matched == null) {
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
            if (!matched.hasClosesMethod(mName)) {
              matched.closesHead = new ClosesMethodNode(mName, isDef, matched.closesHead);
            }
          }
          break;
        }
        ann = ann.next;
      }
    }
    cur = cur.next;
  }

  // Transitive fixed-point inference: any struct/class holding a `@local` field is inferred `@local`,
  // and any struct/class holding an unclosed must-close `@resource` field is inferred `@resource`.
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
        let needRes = existing != null && existing.isResource;
        let fCur = cur.firstChild;
        while (fCur != null) {
          if (fCur.kind == NodeKind.Field && fCur.typeNode != null && fCur.typeNode.kind == NodeKind.TypeNamed) {
            let fInfo = findResType(fCur.typeNode.nameView());
            if (fInfo != null) {
              if (fInfo.isLocal && !needLocal) needLocal = true;
              if (fInfo.isResource && !fInfo.hasDtor && fInfo.defaultOrUniqueCloses().len == 0 && !needRes) {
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
          if (needRes && !existing.isResource) {
            existing.isResource = true;
            changed = true;
          }
        } else if (needLocal || needRes) {
          let hasDtor = findFnByName(prog, joinMethodName(tName, dtorSv)) != null;
          let info = new ResourceTypeInfo(tName, needLocal, needRes, hasDtor);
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
          let ann = cur.typeNode;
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

  if (closesCount == 1) return singleCloses;
  return String.new(0, 0);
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

function reportUnclosed(entry: TrackedLocal): void {
  let mb = new ByteBuffer(128);
  mb.writeString("@resource '" as u8*);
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
      if (lhs != null && (lhs.kind == NodeKind.Member || lhs.kind == NodeKind.Index)) {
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

function checkExitUnclosed(locals: TrackedLocal?, minDepth: i32, retExpr: AstNode?): void {
  let cur = locals;
  while (cur != null && cur.depth >= minDepth) {
    if (cur.open && !cur.isUsing && cur.info.isResource && !cur.info.hasDtor && cur.info.defaultOrUniqueCloses().len == 0) {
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
        if (cur.open && !cur.isUsing && cur.info.isResource && !cur.info.hasDtor && cur.info.defaultOrUniqueCloses().len == 0) {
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
    let tName = inferLocalTypeName(st.prog, stmt);
    if (tName.len > 0) {
      let info = findResType(tName);
      if (info != null) {
        let isUsing = (stmt.op & LET_FLAG_USING) != 0;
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
    checkExitUnclosed(st.locals, 0, stmt.left);
    return true;
  }
  if (k == NodeKind.Throw) {
    checkExprForResourceAndAwait(stmt.left, st.locals, st.isAsync, 0);
    checkExitUnclosed(st.locals, 0, null);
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

export function checkResourcesAndLocalAwait(prog: AstNode): void {
  validateDefaultCloses(prog);
  collectResourceTypes(prog);
  if (gResTypesHead == null) return;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
      let isAsync = (cur.op & DECL_FLAG_ASYNC) != 0;
      let st = new ResourceState(prog, isAsync);
      checkStmtResources(cur.right, st, 0, 0);
    }
    cur = cur.next;
  }
}

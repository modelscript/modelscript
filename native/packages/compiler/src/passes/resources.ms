// SPDX-License-Identifier: AGPL-3.0-or-later
// `@local` across-`await` enforcement & `@resource` + `@closes` / `@closes(default)` single-owner
// definite-close checking (`passes/resources.ms`).
//
// Runs in `Elaborator.run()` right after `validateAndInheritContracts(prog)` and right before
// `lowerAsyncFunctions(prog)` / `lowerStmtNode` (so `NodeKind.Await` and `LET_FLAG_USING` are visible).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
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
  name: StringView;
  isDefault: bool;
  next: ClosesMethodNode?;

  constructor(name: StringView, isDefault: bool, next: ClosesMethodNode?) {
    this.name = name;
    this.isDefault = isDefault;
    this.next = next;
  }
}

export class ResourceTypeInfo {
  name: StringView;
  isLocal: bool;
  isResource: bool;
  hasDtor: bool;
  closesHead: ClosesMethodNode?;
  next: ResourceTypeInfo?;

  constructor(name: StringView, isLocal: bool, isResource: bool, hasDtor: bool) {
    this.name = name;
    this.isLocal = isLocal;
    this.isResource = isResource;
    this.hasDtor = hasDtor;
    this.closesHead = null;
    this.next = null;
  }

  hasClosesMethod(methodName: StringView): bool {
    let cur = this.closesHead;
    while (cur != null) {
      if (cur.name.equals(methodName)) return true;
      cur = cur.next;
    }
    return false;
  }

  defaultOrUniqueCloses(): StringView {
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
    return StringView.new(0, 0);
  }
}

let gResTypesHead: ResourceTypeInfo? = null;

function hasAnn(head: AstNode?, target: StringView): bool {
  let cur = head;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(target)) return true;
    cur = cur.next;
  }
  return false;
}

function isDefaultClosesAnn(ann: AstNode): bool {
  let defSv = StringView.fromCString("default" as usize);
  let arg = ann.firstChild;
  if (arg != null && (arg.kind == NodeKind.Ident || arg.kind == NodeKind.Str) && arg.hasName(defSv)) return true;
  if (ann.extLen > 0 && ann.extView().equals(defSv)) return true;
  return false;
}

function findResType(name: StringView): ResourceTypeInfo? {
  let cur = gResTypesHead;
  while (cur != null) {
    if (cur.name.equals(name)) return cur;
    cur = cur.next;
  }
  return null;
}

function collectResourceTypes(prog: AstNode): void {
  gResTypesHead = null;
  let localSv = StringView.fromCString("local" as usize);
  let scopedSv = StringView.fromCString("scoped" as usize);
  let resourceSv = StringView.fromCString("resource" as usize);
  let closesSv = StringView.fromCString("closes" as usize);
  let dtorSv = StringView.fromCString("destructor" as usize);

  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) {
      let isLocal = hasAnn(cur.extra, localSv) || hasAnn(cur.typeNode, localSv) ||
                    hasAnn(cur.extra, scopedSv) || hasAnn(cur.typeNode, scopedSv);
      let isResource = hasAnn(cur.extra, resourceSv) || hasAnn(cur.typeNode, resourceSv);
      if (isLocal || isResource) {
        let tName = cur.nameView();
        let hasDtor = findFnByName(prog, joinMethodName(tName, dtorSv)) != null;
        let info = new ResourceTypeInfo(tName, isLocal, isResource, hasDtor);
        // Also scan unhoisted methods on generic classes/structs (methods remain under
        // `cur.firstChild` until monomorphization).
        let ch = cur.firstChild;
        while (ch != null) {
          if (ch.kind == NodeKind.Fn) {
            if (ch.hasName(dtorSv)) info.hasDtor = true;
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
      }
    }
    cur = cur.next;
  }

  // Attach hoisted `@closes` / `@closes(default)` methods onto their owner `ResourceTypeInfo`.
  cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn) {
      let fnName = cur.nameView();
      let ann = cur.typeNode;
      while (ann != null) {
        if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
          let isDef = isDefaultClosesAnn(ann);
          let ti = gResTypesHead;
          while (ti != null) {
            let tn = ti.name;
            if (fnName.len > tn.len + 1 && fnName.startsWith(tn) && fnName.data[tn.len] == ('_' as u8)) {
              let mName = fnName.slice(tn.len + 1, fnName.len);
              if (!ti.hasClosesMethod(mName)) {
                ti.closesHead = new ClosesMethodNode(mName, isDef, ti.closesHead);
              }
              break;
            }
            ti = ti.next;
          }
          break;
        }
        ann = ann.next;
      }
    }
    cur = cur.next;
  }
}

export function findResourceCleanupMethod(prog: AstNode, typeName: StringView): StringView {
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
  if (findFnByName(prog, joinMethodName(typeName, StringView.fromCString("close" as usize))) != null) {
    return StringView.fromCString("close" as usize);
  }
  if (findFnByName(prog, joinMethodName(typeName, StringView.fromCString("exit" as usize))) != null) {
    return StringView.fromCString("exit" as usize);
  }
  return StringView.new(0, 0);
}

// Unified cleanup hook lookup for ANY class/struct (whether `@resource` or not).
// Resolution order:
//   1. Non-throwing 0-arg `@closes("default")` method on `typeName`
//   2. Sole non-throwing 0-arg `@closes` method on `typeName`
// Returns the full hoisted function name (e.g. `Box__i32_drop`), or empty `StringView`.
export function findTypeCleanupFn(prog: AstNode, typeName: StringView): StringView {
  if (typeName.len <= 0) return StringView.new(0, 0);
  let closesSv = StringView.fromCString("closes" as usize);
  let singleCloses = StringView.new(0, 0);
  let closesCount = 0;

  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn) {
      let fnName = cur.nameView();
      if (fnName.len > typeName.len + 1 && fnName.startsWith(typeName) && fnName.data[typeName.len] == ('_' as u8)) {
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
        if (isOwner0Arg && cur.throwsType == null) {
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
      }
    }
    cur = cur.next;
  }

  if (closesCount == 1) return singleCloses;
  return StringView.new(0, 0);
}

export function isClosesMethodOnType(prog: AstNode, typeName: StringView, methodName: StringView): bool {
  let info = findResType(typeName);
  if (info == null) collectResourceTypes(prog);
  info = findResType(typeName);
  if (info != null && info.hasClosesMethod(methodName)) return true;
  let joined = joinMethodName(typeName, methodName);
  let fn = findFnByName(prog, joined);
  if (fn != null) {
    return hasAnn(fn.typeNode, StringView.fromCString("closes" as usize));
  }
  return false;
}

function inferLocalTypeName(prog: AstNode, letStmt: AstNode): StringView {
  let tn = letStmt.typeNode;
  if (tn != null && tn.kind == NodeKind.TypeNamed) return tn.nameView();
  let rhs = letStmt.right;
  if (rhs == null) return StringView.new(0, 0);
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
  return StringView.new(0, 0);
}

class TrackedLocal {
  name: StringView;
  info: ResourceTypeInfo;
  open: bool;
  isUsing: bool;
  fileId: i32;
  line: i32;
  col: i32;
  depth: i32;
  next: TrackedLocal?;

  constructor(
    name: StringView,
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

function findTracked(head: TrackedLocal?, name: StringView): TrackedLocal? {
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
  let closesSv = StringView.fromCString("closes" as usize);
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct) {
      let tName = cur.nameView();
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
      // 2. Check hoisted methods on concrete classes/structs
      let fn = prog.firstChild;
      while (fn != null) {
        if (fn.kind == NodeKind.Fn) {
          let fnName = fn.nameView();
          if (fnName.len > tName.len + 1 && fnName.startsWith(tName) && fnName.data[tName.len] == ('_' as u8)) {
            let p0 = fn.firstChild;
            let belongsToType = false;
            let extraParams = false;
            if (p0 != null && p0.kind == NodeKind.Param) {
              let p0Ty = p0.typeNode;
              if (p0Ty != null && p0Ty.kind == NodeKind.TypeNamed && p0Ty.hasName(tName)) {
                belongsToType = true;
                if (p0.next != null) extraParams = true;
              }
            } else if (p0 == null && fn.extLen > 0 && fn.extView().equals(tName)) {
              belongsToType = true;
            }
            if (belongsToType) {
              let ann = fn.typeNode;
              while (ann != null) {
                if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv) && isDefaultClosesAnn(ann)) {
                  if (extraParams) {
                    let mb = new ByteBuffer(128);
                    mb.writeString("@closes(\"default\") method '" as u8*);
                    mb.writeView(fnName.slice(tName.len + 1, fnName.len));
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
                  break;
                }
                ann = ann.next;
              }
            }
          }
        }
        fn = fn.next;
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

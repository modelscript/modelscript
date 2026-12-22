// SPDX-License-Identifier: AGPL-3.0-or-later
// Function inlining pass for `@inline`-annotated functions.
//
// Runs after `deferLowerProgram` and before `pruneUnusedExterns` / `checkProgram`:
//   - Collects eligible non-extern, non-generic, non-throwing, non-self-recursive `@inline` functions.
//   - Verifies body shape (no nested `Return`s; value-returning ends with a single `Return(expr)`).
//   - Replaces matching `Call(Ident(fnName), args...)` sites in-place with a `NodeKind.Block`
//     binding each argument once (`let __inl_N_<param>: <type> = arg;`) and alpha-renaming locals.
//   - Recurses up to `MAX_INLINE_DEPTH = 4` to support nested `@inline` calls.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  BLOCK_FLAG_UNSAFE,
  DECL_FLAG_ASYNC,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_OVERRIDE,
  DECL_FLAG_PRIVATE,
  DECL_FLAG_PROTECTED,
  DECL_FLAG_RETHROWS,
  DECL_FLAG_SSA,
  DECL_FLAG_STATIC,
  DECL_FLAG_UNSAFE,
  NodeKind,
  appendChild,
  makeBlock,
  makeIdent,
  makeLetView,
  newNode,
} from "../ir/ast";
import { copyAstNodeScalars } from "../ir/clone";
import { TK_AMP, TK_MINUSMINUS, TK_PLUSPLUS } from "../parse/tokens";

const MAX_INLINE_DEPTH: i32 = 4;
const MAX_CLONE_DEPTH: i32 = 128;
const AUTO_INLINE_MAX_STMTS: i32 = 2;
const AUTO_INLINE_MAX_NODES: i32 = 14;
const AUTO_INLINE_TRIVIAL_NODES: i32 = 6;
const AUTO_INLINE_MAX_PARAMS: i32 = 3;
const AUTO_INLINE_MAX_CALLS: i32 = 3;
const AUTO_INLINE_TRIVIAL_MAX_CALLS: i32 = 16;

function inlNextPow2(n: i32, minCap: i32): i32 {
  let cap = minCap;
  while (cap < n) {
    cap = cap * 2;
  }
  return cap;
}

function fnv1a32Inl(ptr: usize, len: i32): u32 {
  unsafe { let b = ptr as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < len) {
    h = (h ^ (b[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  return h; }
}

function inlZeroBuckets(cap: i32): usize {
  let mem = alloc((cap * 8) as usize);
  unsafe { let arr = mem as usize*;
  let i = 0;
  while (i < cap) {
    arr[i] = 0;
    i += 1;
  } }
  return mem;
}

class InlFnCountEntry {
  ptr: usize;
  len: i32;
  count: i32;
  hash: u32;
  hashNext: InlFnCountEntry?;
}

class InlNameSetEntry {
  ptr: usize;
  len: i32;
  hash: u32;
  hashNext: InlNameSetEntry?;
}

class InlineEntry {
  name: String;
  fnNode: AstNode;
  tmplBody: AstNode;
  paramCount: i32;
  isVoid: bool;
  isAuto: bool;
  stmtCount: i32;
  nodeCount: i32;
  callCount: i32;
  alive: bool;
  visitState: i32;
  next: InlineEntry?;
  hash: u32;
  hashNext: InlineEntry?;
}

class InlineBinding {
  oldPtr: usize;
  oldLen: i32;
  newPtr: usize;
  newLen: i32;
  next: InlineBinding?;
}

class ShadowName {
  ptr: usize;
  len: i32;
  next: ShadowName?;
}

function hasInlineAnnotation(fnNode: AstNode): bool {
  let ann = fnNode.typeNode;
  let target = String.fromCString("inline" as usize);
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && ann.hasName(target)) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

function hasNoInlineAnnotation(fnNode: AstNode): bool {
  let ann = fnNode.typeNode;
  let t1 = String.fromCString("no_inline" as usize);
  let t2 = String.fromCString("noinline" as usize);
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && (ann.hasName(t1) || ann.hasName(t2))) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

function isSimpleI32TypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.op != 0 || ty.firstChild != null || ty.right != null) return false;
  return ty.hasName(String.fromCString("i32" as usize));
}

function isSimpleF64TypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.op != 0 || ty.firstChild != null || ty.right != null) return false;
  return ty.hasName(String.fromCString("f64" as usize));
}

function isVoidTypeNode(ty: AstNode?): bool {
  if (ty == null) return true;
  if (ty.kind != NodeKind.TypeNamed) return false;
  return ty.hasName(String.fromCString("void" as usize));
}

function countParams(fnNode: AstNode): i32 {
  let count = 0;
  let p = fnNode.firstChild;
  while (p != null) {
    if (p.kind != NodeKind.Param || p.nameLen <= 0) return -1;
    count += 1;
    p = p.next;
  }
  return count;
}

function countCallArgs(callNode: AstNode): i32 {
  let count = 0;
  let a = callNode.firstChild;
  while (a != null) {
    if (a.kind == NodeKind.Prop) return -1;
    count += 1;
    a = a.next;
  }
  return count;
}

function copyNodeScalars(dst: AstNode, src: AstNode): void {
  copyAstNodeScalars(dst, src);
}

function findInlineBinding(head: InlineBinding?, namePtr: usize, nameLen: i32): InlineBinding? {
  let cur = head;
  while (cur != null) {
    if (cur.oldLen == nameLen && bytesSliceEqual(cur.oldPtr, cur.oldLen, namePtr, nameLen)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function isNameShadowed(head: ShadowName?, namePtr: usize, nameLen: i32): bool {
  let cur = head;
  while (cur != null) {
    if (cur.len == nameLen && bytesSliceEqual(cur.ptr, cur.len, namePtr, nameLen)) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function pushShadow(head: ShadowName?, namePtr: usize, nameLen: i32): ShadowName? {
  if (namePtr == 0 || nameLen <= 0) return head;
  return ShadowName { ptr: namePtr, len: nameLen, next: head };
}

function pushLetShadows(letNode: AstNode, head: ShadowName?): ShadowName? {
  let out = head;
  if (letNode.op == 0) {
    return pushShadow(out, letNode.namePtr, letNode.nameLen);
  }
  let pat = letNode.firstChild;
  while (pat != null) {
    if (pat.kind == NodeKind.Ident) {
      out = pushShadow(out, pat.namePtr, pat.nameLen);
    }
    pat = pat.next;
  }
  return out;
}

function nodeCallsSelf(node: AstNode?, fnName: String, depth: i32): bool {
  if (node == null) return false;
  if (depth > MAX_CLONE_DEPTH) return true;
  let k = node.kind;
  if (k == NodeKind.TypeNamed) return false;
  if (k == NodeKind.Call) {
    let callee = node.left;
    if (callee != null && callee.kind == NodeKind.Ident && callee.hasName(fnName)) {
      return true;
    }
  }
  if (nodeCallsSelf(node.left, fnName, depth + 1)) return true;
  if (nodeCallsSelf(node.right, fnName, depth + 1)) return true;
  if (k != NodeKind.Call && k != NodeKind.Member && k != NodeKind.OptMember) {
    let ex = node.extra;
    while (ex != null) {
      if (nodeCallsSelf(ex, fnName, depth + 1)) return true;
      ex = ex.next;
    }
  }
  let ch = node.firstChild;
  while (ch != null) {
    if (nodeCallsSelf(ch, fnName, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function isDisallowedKind(k: i32, rejectReturn: bool): bool {
  if (rejectReturn && k == NodeKind.Return) return true;
  return (
    k == NodeKind.Throw ||
    k == NodeKind.Try ||
    k == NodeKind.Label ||
    k == NodeKind.Jump ||
    k == NodeKind.Defer ||
    k == NodeKind.Match ||
    k == NodeKind.ForIn ||
    k == NodeKind.With ||
    k == NodeKind.ComptimeIf ||
    k == NodeKind.Lambda ||
    k == NodeKind.Comp ||
    k == NodeKind.Query
  );
}

function nodeHasDisallowed(node: AstNode?, rejectReturn: bool, depth: i32): bool {
  if (node == null) return false;
  if (depth > MAX_CLONE_DEPTH) return true;
  let k = node.kind;
  if (k == NodeKind.TypeNamed) return false;
  if (isDisallowedKind(k, rejectReturn)) return true;
  if (k == NodeKind.Return && node.op != 0) return true;
  if (nodeHasDisallowed(node.left, rejectReturn, depth + 1)) return true;
  if (nodeHasDisallowed(node.right, rejectReturn, depth + 1)) return true;
  if (k != NodeKind.Call && k != NodeKind.Member && k != NodeKind.OptMember) {
    let ex = node.extra;
    while (ex != null) {
      if (nodeHasDisallowed(ex, rejectReturn, depth + 1)) return true;
      ex = ex.next;
    }
  }
  let ch = node.firstChild;
  while (ch != null) {
    if (nodeHasDisallowed(ch, rejectReturn, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

// Return statement validation and tail-return shape helpers.
// Supports either a single trailing `Return(expr)` or early-return `if`/`else` chains
// (lowered into nested `Ternary` expressions at call sites), while still rejecting
// any `Return` nested inside loops (`While`/`For`) or non-tail statements.
function isSimpleReturnStmt(stmt: AstNode?): bool {
  if (stmt == null) return false;
  if (stmt.kind != NodeKind.Return || stmt.op != 0 || stmt.left == null) return false;
  return !nodeHasDisallowed(stmt.left, true, 0);
}

function isFallthroughEarlyReturnIf(stmt: AstNode?, depth: i32): bool {
  if (stmt == null || depth > MAX_CLONE_DEPTH) return false;
  if (stmt.kind != NodeKind.If || stmt.op != 0) return false;
  if (stmt.left == null || stmt.right == null) return false;
  if (nodeHasDisallowed(stmt.left, true, 0)) return false;
  if (!isTailReturnStmt(stmt.right, depth + 1)) return false;
  if (stmt.extra == null) return true;
  return isFallthroughEarlyReturnIf(stmt.extra, depth + 1);
}

function isTailReturnStmt(stmt: AstNode?, depth: i32): bool {
  if (stmt == null || depth > MAX_CLONE_DEPTH) return false;
  let k = stmt.kind;
  if (isSimpleReturnStmt(stmt)) return true;
  if (k == NodeKind.Block) {
    return isTailReturnList(stmt.firstChild, depth + 1);
  }
  if (k == NodeKind.If && stmt.op == 0) {
    if (stmt.left == null || stmt.right == null || stmt.extra == null) return false;
    if (nodeHasDisallowed(stmt.left, true, 0)) return false;
    return isTailReturnStmt(stmt.right, depth + 1) && isTailReturnStmt(stmt.extra, depth + 1);
  }
  return false;
}

function isTailReturnList(head: AstNode?, depth: i32): bool {
  if (head == null || depth > MAX_CLONE_DEPTH) return false;
  let cur: AstNode? = head;
  while (cur != null) {
    if (cur.next == null) {
      return isTailReturnStmt(cur, depth + 1);
    }
    if (isFallthroughEarlyReturnIf(cur, depth + 1)) {
      return isTailReturnList(cur.next, depth + 1);
    }
    if (nodeHasDisallowed(cur, true, 0)) return false;
    cur = cur.next;
  }
  return false;
}

function isBodyShapeValid(body: AstNode, isVoid: bool): bool {
  let cur = body.firstChild;
  if (isVoid) {
    while (cur != null) {
      if (nodeHasDisallowed(cur, true, 0)) return false;
      cur = cur.next;
    }
    return true;
  }
  return isTailReturnList(cur, 0);
}

function isDisallowedAutoInlineKind(k: i32): bool {
  return (
    k == NodeKind.Throw ||
    k == NodeKind.Try ||
    k == NodeKind.Label ||
    k == NodeKind.Jump ||
    k == NodeKind.Defer ||
    k == NodeKind.Match ||
    k == NodeKind.While ||
    k == NodeKind.For ||
    k == NodeKind.ForIn ||
    k == NodeKind.With ||
    k == NodeKind.ComptimeIf ||
    k == NodeKind.Lambda ||
    k == NodeKind.Comp ||
    k == NodeKind.Query ||
    k == NodeKind.NewExpr ||
    k == NodeKind.DeleteStmt ||
    k == NodeKind.ArrayLit ||
    k == NodeKind.RecordLit ||
    k == NodeKind.Str ||
    k == NodeKind.Assign ||
    k == NodeKind.Await ||
    k == NodeKind.Signal ||
    k == NodeKind.Derived ||
    k == NodeKind.Effect ||
    k == NodeKind.Mmio ||
    k == NodeKind.MmioReg ||
    k == NodeKind.MmioField ||
    k == NodeKind.Fstr ||
    k == NodeKind.Template
  );
}

function isBareFloatLitExpr(n: AstNode?): bool {
  if (n == null) return false;
  if (n.kind == NodeKind.Float) return true;
  if (n.kind == NodeKind.Unary && n.left != null && n.left.kind == NodeKind.Float) return true;
  return false;
}

function isBareIntLitExpr(n: AstNode?): bool {
  if (n == null) return false;
  if (n.kind == NodeKind.Int) return true;
  if (n.kind == NodeKind.Unary && n.left != null && n.left.kind == NodeKind.Int) return true;
  return false;
}

function isColdHelperName(name: String): bool {
  if (name.contains(String.fromCString("__vtab_" as usize))) return true;
  if (name.contains(String.fromCString("__vdisp_" as usize))) return true;
  if (name.contains(String.fromCString("__vfn_" as usize))) return true;
  if (name.contains(String.fromCString("diag" as usize))) return true;
  if (name.contains(String.fromCString("Diag" as usize))) return true;
  if (name.contains(String.fromCString("error" as usize))) return true;
  if (name.contains(String.fromCString("Error" as usize))) return true;
  if (name.contains(String.fromCString("panic" as usize))) return true;
  if (name.contains(String.fromCString("Panic" as usize))) return true;
  if (name.contains(String.fromCString("abort" as usize))) return true;
  if (name.contains(String.fromCString("assert" as usize))) return true;
  if (name.contains(String.fromCString("warn" as usize))) return true;
  if (name.contains(String.fromCString("Warn" as usize))) return true;
  if (name.contains(String.fromCString("print" as usize))) return true;
  if (name.contains(String.fromCString("Print" as usize))) return true;
  if (name.contains(String.fromCString("format" as usize))) return true;
  if (name.contains(String.fromCString("Format" as usize))) return true;
  return false;
}

function isAutoInlineNameDisallowed(fn: AstNode): bool {
  if (fn.hasName(String.fromCString("main" as usize))) return true;
  if (fn.nameLen >= 2) {
    unsafe { let p = fn.namePtr as u8*;
    if (p[0] == '_' && p[1] == '_') return true; }
  }
  return isColdHelperName(fn.nameView());
}

function hasDisallowedAutoReturnType(fn: AstNode): bool {
  let rt = fn.extra;
  if (rt == null || rt.kind != NodeKind.TypeNamed) return false;
  if (rt.hasName(String.fromCString("str" as usize))) return true;
  if (rt.hasName(String.fromCString("String" as usize))) return true;
  if (rt.firstChild != null) {
    if (rt.hasName(String.fromCString("f64" as usize)) || rt.hasName(String.fromCString("f32" as usize))) {
      return true;
    }
  }
  return false;
}

function hasDisallowedAutoParam(fn: AstNode): bool {
  let thisSv = String.fromCString("this" as usize);
  let p = fn.firstChild;
  while (p != null) {
    if (p.kind != NodeKind.Param || p.nameLen <= 0) return true;
    if (p.hasName(thisSv)) return true;
    if (p.right != null) return true;
    // Skip unit-annotated types (`f64<m>`, `f32<s>`) until Block emission unwraps unit types.
    let tn = p.typeNode;
    if (tn != null && tn.kind == NodeKind.TypeNamed && tn.firstChild != null) {
      if (tn.hasName(String.fromCString("f64" as usize)) || tn.hasName(String.fromCString("f32" as usize))) {
        return true;
      }
    }
    p = p.next;
  }
  return false;
}

function isEligibleInlineFn(fn: AstNode, paramCount: i32, isVoid: bool): bool {
  if (fn.kind != NodeKind.Fn || fn.nameLen <= 0) return false;
  if (hasNoInlineAnnotation(fn)) return false;
  if (!hasInlineAnnotation(fn)) return false;
  if ((fn.op & DECL_FLAG_DECLARE) != 0) return false;
  if ((fn.op & DECL_FLAG_UNSAFE) != 0) return false;
  if ((fn.op & 4) != 0 || (fn.op & DECL_FLAG_SSA) != 0) return false;
  if (fn.left != null) return false;
  if (fn.throwsType != null) return false;
  if (paramCount < 0) return false;
  let body = fn.right;
  if (body == null || body.kind != NodeKind.Block) return false;
  if (nodeCallsSelf(body, fn.nameView(), 0)) return false;
  return isBodyShapeValid(body, isVoid);
}

function isEligibleAutoInlineFn(fn: AstNode, paramCount: i32, isVoid: bool): bool {
  if (fn.kind != NodeKind.Fn || fn.nameLen <= 0) return false;
  if (isVoid) return false;
  if (hasNoInlineAnnotation(fn)) return false;
  if (hasInlineAnnotation(fn)) return false;
  if (
    (fn.op & DECL_FLAG_DECLARE) != 0 ||
    (fn.op & 4) != 0 ||
    (fn.op & DECL_FLAG_SSA) != 0 ||
    (fn.op & DECL_FLAG_EXPORT) != 0 ||
    (fn.op & DECL_FLAG_ASYNC) != 0 ||
    (fn.op & DECL_FLAG_RETHROWS) != 0 ||
    (fn.op & DECL_FLAG_OVERRIDE) != 0 ||
    (fn.op & DECL_FLAG_PRIVATE) != 0 ||
    (fn.op & DECL_FLAG_PROTECTED) != 0 ||
    (fn.op & DECL_FLAG_STATIC) != 0 ||
    (fn.op & DECL_FLAG_UNSAFE) != 0
  ) {
    return false;
  }
  if (fn.left != null) return false;
  if (fn.throwsType != null) return false;
  if (paramCount < 0 || paramCount > AUTO_INLINE_MAX_PARAMS) return false;
  if (isAutoInlineNameDisallowed(fn)) return false;
  if (hasDisallowedAutoReturnType(fn)) return false;
  if (hasDisallowedAutoParam(fn)) return false;
  let body = fn.right;
  if (body == null || body.kind != NodeKind.Block) return false;
  if (nodeCallsSelf(body, fn.nameView(), 0)) return false;
  return isBodyShapeValid(body, false);
}

class InlinePass {
  private prog: AstNode;
  private inlineCounter: i32;
  private entries: InlineEntry?;
  private entryBuckets: usize;
  private entryCap: i32;
  private entryMask: i32;
  private entryCount: i32;
  private fnCountBuckets: usize;
  private fnCountMask: i32;
  private addrTakenBuckets: usize;
  private addrTakenCap: i32;
  private addrTakenMask: i32;
  private addrTakenCount: i32;
  private scanNodes: i32;
  private scanStmts: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.inlineCounter = 0;
    this.entries = null;
    this.entryBuckets = 0;
    this.entryCap = 0;
    this.entryMask = 0;
    this.entryCount = 0;
    this.fnCountBuckets = 0;
    this.fnCountMask = 0;
    this.addrTakenBuckets = 0;
    this.addrTakenCap = 0;
    this.addrTakenMask = 0;
    this.addrTakenCount = 0;
    this.scanNodes = 0;
    this.scanStmts = 0;
  }

  private checkAutoNodePure(node: AstNode?, retTy: AstNode?, depth: i32): bool {
    if (node == null) return true;
    if (depth > MAX_CLONE_DEPTH) return false;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return true;
    if (isDisallowedAutoInlineKind(k)) return false;
    this.scanNodes += 1;
    if (this.scanNodes > AUTO_INLINE_MAX_NODES) return false;

    if (k == NodeKind.Unary) {
      if (node.op == TK_AMP || node.op == TK_PLUSPLUS || node.op == TK_MINUSMINUS) {
        return false;
      }
    }
    if (k == NodeKind.Call) {
      if (node.op != 0 || node.extra != null) return false;
      let callee = node.left;
      if (callee == null || callee.kind != NodeKind.Ident || callee.nameLen <= 0) return false;
      if (isColdHelperName(callee.nameView())) return false;
      if (countCallArgs(node) < 0) return false;
    }
    if (k == NodeKind.Return) {
      if (node.op != 0 || node.left == null) return false;
      // Avoid changing literal coercion context when a bare literal is wrapped in a Block/Ternary.
      if (isBareIntLitExpr(node.left) && !isSimpleI32TypeNode(retTy)) return false;
      if (isBareFloatLitExpr(node.left) && !isSimpleF64TypeNode(retTy)) return false;
    }
    if (k == NodeKind.Let) {
      this.scanStmts += 1;
      if (this.scanStmts > AUTO_INLINE_MAX_STMTS) return false;
    }
    if (k == NodeKind.If) {
      this.scanStmts += 1;
      if (this.scanStmts > AUTO_INLINE_MAX_STMTS) return false;
    }
    if (k == NodeKind.Block) {
      let c = node.firstChild;
      while (c != null) {
        if (c.kind != NodeKind.Let && c.kind != NodeKind.If && c.kind != NodeKind.Block) {
          this.scanStmts += 1;
          if (this.scanStmts > AUTO_INLINE_MAX_STMTS) return false;
        }
        if (!this.checkAutoNodePure(c, retTy, depth + 1)) return false;
        c = c.next;
      }
      return true;
    }
    if (k == NodeKind.RecordLit) {
      let c = node.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Prop) {
          if (!this.checkAutoNodePure(c.right, retTy, depth + 1)) return false;
        } else {
          if (!this.checkAutoNodePure(c, retTy, depth + 1)) return false;
        }
        c = c.next;
      }
      return true;
    }
    if (!this.checkAutoNodePure(node.left, retTy, depth + 1)) return false;
    if (!this.checkAutoNodePure(node.right, retTy, depth + 1)) return false;
    if (k != NodeKind.Call && k != NodeKind.Member && k != NodeKind.OptMember) {
      let ex = node.extra;
      while (ex != null) {
        if (!this.checkAutoNodePure(ex, retTy, depth + 1)) return false;
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      if (!this.checkAutoNodePure(ch, retTy, depth + 1)) return false;
      ch = ch.next;
    }
    return true;
  }

  private buildFnCountIndex(): void {
    let fnTotal = 0;
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.nameLen > 0) fnTotal += 1;
      cur = cur.next;
    }
    let cap = inlNextPow2(fnTotal * 2, 16);
    this.fnCountBuckets = inlZeroBuckets(cap);
    this.fnCountMask = cap - 1;
    cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.nameLen > 0) {
        let ptr = cur.namePtr;
        let len = cur.nameLen;
        let h = fnv1a32Inl(ptr, len);
        let b = (h as i32) & this.fnCountMask;
        unsafe { let arr = this.fnCountBuckets as usize*;
        let slot = arr[b];
        let found: InlFnCountEntry? = null;
        if (slot != 0) {
          let ec: InlFnCountEntry? = slot as InlFnCountEntry;
          while (ec != null) {
            if (ec.hash == h && ec.len == len && bytesSliceEqual(ec.ptr, len, ptr, len)) {
              found = ec;
              break;
            }
            ec = ec.hashNext;
          }
        }
        if (found != null) {
          found.count += 1;
        } else {
          let ne = InlFnCountEntry { ptr: ptr, len: len, count: 1, hash: h, hashNext: null };
          if (slot != 0) ne.hashNext = slot as InlFnCountEntry;
          arr[b] = ne as usize;
        } }
      }
      cur = cur.next;
    }
  }

  private isDuplicateFnName(name: String): bool {
    let nLen = name.len as i32;
    if (nLen <= 0 || this.fnCountBuckets == 0) return false;
    let nPtr = name.data as usize;
    let h = fnv1a32Inl(nPtr, nLen);
    let b = (h as i32) & this.fnCountMask;
    unsafe { let slot = (this.fnCountBuckets as usize*)[b];
    if (slot == 0) return false;
    let ec: InlFnCountEntry? = slot as InlFnCountEntry;
    while (ec != null) {
      if (ec.hash == h && ec.len == nLen && bytesSliceEqual(ec.ptr, nLen, nPtr, nLen)) {
        return ec.count > 1;
      }
      ec = ec.hashNext;
    } }
    return false;
  }

  private isAddrTaken(ptr: usize, len: i32): bool {
    if (ptr == 0 || len <= 0 || this.addrTakenBuckets == 0) return false;
    let h = fnv1a32Inl(ptr, len);
    let b = (h as i32) & this.addrTakenMask;
    unsafe { let slot = (this.addrTakenBuckets as usize*)[b];
    if (slot == 0) return false;
    let cur: InlNameSetEntry? = slot as InlNameSetEntry;
    while (cur != null) {
      if (cur.hash == h && cur.len == len && bytesSliceEqual(cur.ptr, len, ptr, len)) {
        return true;
      }
      cur = cur.hashNext;
    } }
    return false;
  }

  private markAddrTaken(ptr: usize, len: i32): void {
    if (ptr == 0 || len <= 0) return;
    let h = fnv1a32Inl(ptr, len);
    let b = (h as i32) & this.addrTakenMask;
    unsafe { let arr = this.addrTakenBuckets as usize*;
    let slot = arr[b];
    if (slot != 0) {
      let cur: InlNameSetEntry? = slot as InlNameSetEntry;
      while (cur != null) {
        if (cur.hash == h && cur.len == len && bytesSliceEqual(cur.ptr, len, ptr, len)) {
          return;
        }
        cur = cur.hashNext;
      }
    }
    if (this.addrTakenCount * 4 >= this.addrTakenCap * 3) {
      let newCap = this.addrTakenCap * 2;
      let newMem = inlZeroBuckets(newCap);
      let newMask = newCap - 1;
      let dstArr = newMem as usize*;
      let bi = 0;
      while (bi < this.addrTakenCap) {
        let s = arr[bi];
        if (s != 0) {
          let ec: InlNameSetEntry? = s as InlNameSetEntry;
          while (ec != null) {
            let nxt = ec.hashNext;
            let nb = (ec.hash as i32) & newMask;
            let dst = dstArr[nb];
            if (dst != 0) ec.hashNext = dst as InlNameSetEntry;
            else ec.hashNext = null;
            dstArr[nb] = ec as usize;
            ec = nxt;
          }
        }
        bi += 1;
      }
      this.addrTakenBuckets = newMem;
      this.addrTakenCap = newCap;
      this.addrTakenMask = newMask;
      arr = dstArr;
      b = (h as i32) & newMask;
      slot = arr[b];
    }
    let ne = InlNameSetEntry { ptr: ptr, len: len, hash: h, hashNext: null };
    if (slot != 0) ne.hashNext = slot as InlNameSetEntry;
    arr[b] = ne as usize;
    this.addrTakenCount += 1; }
  }

  private addEntry(e: InlineEntry): void {
    e.next = this.entries;
    this.entries = e;
    let nLen = e.name.len as i32;
    if (nLen <= 0) return;
    let h = fnv1a32Inl(e.name.data as usize, nLen);
    e.hash = h;
    if (this.entryCount * 4 >= this.entryCap * 3) {
      let newCap = this.entryCap * 2;
      let newMem = inlZeroBuckets(newCap);
      let newMask = newCap - 1;
      unsafe { let oldArr = this.entryBuckets as usize*;
      let dstArr = newMem as usize*;
      // Preserve head-first order when rehashing by walking `this.entries` tail? Even easier:
      // push to bucket tails when migrating each old bucket chain!
      let newTails = inlZeroBuckets(newCap);
      let tailArr = newTails as usize*;
      let bi = 0;
      while (bi < this.entryCap) {
        let s = oldArr[bi];
        if (s != 0) {
          let ec: InlineEntry? = s as InlineEntry;
          while (ec != null) {
            let nxt = ec.hashNext;
            ec.hashNext = null;
            let nb = (ec.hash as i32) & newMask;
            let t = tailArr[nb];
            if (t == 0) {
              dstArr[nb] = ec as usize;
              tailArr[nb] = ec as usize;
            } else {
              (t as InlineEntry).hashNext = ec;
              tailArr[nb] = ec as usize;
            }
            ec = nxt;
          }
        }
        bi += 1;
      } }
      this.entryBuckets = newMem;
      this.entryCap = newCap;
      this.entryMask = newMask;
    }
    let b = (h as i32) & this.entryMask;
    unsafe { let arr = this.entryBuckets as usize*;
    let slot = arr[b];
    if (slot != 0) e.hashNext = slot as InlineEntry;
    else e.hashNext = null;
    arr[b] = e as usize; }
    this.entryCount += 1;
  }

  private scanAddrTakenNode(node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_CLONE_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return;
    if (k == NodeKind.Ident) {
      this.markAddrTaken(node.namePtr, node.nameLen);
      return;
    }
    if (k == NodeKind.Call) {
      let callee = node.left;
      if (callee != null && callee.kind != NodeKind.Ident) {
        this.scanAddrTakenNode(callee, depth + 1);
      }
      let arg = node.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          this.scanAddrTakenNode(arg.right, depth + 1);
        } else {
          this.scanAddrTakenNode(arg, depth + 1);
        }
        arg = arg.next;
      }
      return;
    }
    if (k == NodeKind.RecordLit) {
      let c = node.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Prop) {
          this.scanAddrTakenNode(c.right, depth + 1);
        } else if (c.kind == NodeKind.Spread) {
          this.scanAddrTakenNode(c.left, depth + 1);
        } else {
          this.scanAddrTakenNode(c, depth + 1);
        }
        c = c.next;
      }
      return;
    }
    if (k == NodeKind.Let) {
      this.scanAddrTakenNode(node.right, depth + 1);
      return;
    }
    if (k == NodeKind.Param || k == NodeKind.Field) {
      this.scanAddrTakenNode(node.right, depth + 1);
      return;
    }
    if (node.left != null) this.scanAddrTakenNode(node.left, depth + 1);
    if (node.right != null) this.scanAddrTakenNode(node.right, depth + 1);
    if (
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        this.scanAddrTakenNode(ex, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.scanAddrTakenNode(ch, depth + 1);
      ch = ch.next;
    }
  }

  private collectAddrTaken(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.right != null) {
        this.scanAddrTakenNode(cur.right, 0);
      } else if (cur.kind == NodeKind.GlobalLet && cur.right != null) {
        this.scanAddrTakenNode(cur.right, 0);
      }
      cur = cur.next;
    }
  }

  private countCallsInNode(node: AstNode?, depth: i32): void {
    if (node == null || depth > MAX_CLONE_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return;
    if (k == NodeKind.Call) {
      let callee = node.left;
      if (callee != null && callee.kind == NodeKind.Ident && callee.nameLen > 0) {
        let entry = this.findInline(callee.nameView());
        if (entry != null) entry.callCount += 1;
      } else if (callee != null) {
        this.countCallsInNode(callee, depth + 1);
      }
      let arg = node.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          this.countCallsInNode(arg.right, depth + 1);
        } else {
          this.countCallsInNode(arg, depth + 1);
        }
        arg = arg.next;
      }
      return;
    }
    if (node.left != null) this.countCallsInNode(node.left, depth + 1);
    if (node.right != null) this.countCallsInNode(node.right, depth + 1);
    if (
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        this.countCallsInNode(ex, depth + 1);
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.countCallsInNode(ch, depth + 1);
      ch = ch.next;
    }
  }

  private bodyHasOnlyKnownCalls(node: AstNode?, depth: i32): bool {
    if (node == null) return true;
    if (depth > MAX_CLONE_DEPTH) return false;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return true;
    if (k == NodeKind.Call) {
      let callee = node.left;
      if (callee == null || callee.kind != NodeKind.Ident || callee.nameLen <= 0) return false;
      let target = this.findInline(callee.nameView());
      if (target == null || !target.alive) return false;
      if (countCallArgs(node) != target.paramCount) return false;
      let arg = node.firstChild;
      while (arg != null) {
        if (!this.bodyHasOnlyKnownCalls(arg, depth + 1)) return false;
        arg = arg.next;
      }
      return true;
    }
    if (!this.bodyHasOnlyKnownCalls(node.left, depth + 1)) return false;
    if (!this.bodyHasOnlyKnownCalls(node.right, depth + 1)) return false;
    if (k != NodeKind.Member && k != NodeKind.OptMember) {
      let ex = node.extra;
      while (ex != null) {
        if (!this.bodyHasOnlyKnownCalls(ex, depth + 1)) return false;
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      if (!this.bodyHasOnlyKnownCalls(ch, depth + 1)) return false;
      ch = ch.next;
    }
    return true;
  }

  private nodeReachesEntry(node: AstNode?, origin: InlineEntry, depth: i32): bool {
    if (node == null) return false;
    if (depth > MAX_CLONE_DEPTH) return true;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return false;
    if (k == NodeKind.Call) {
      let callee = node.left;
      if (callee != null && callee.kind == NodeKind.Ident && callee.nameLen > 0) {
        let target = this.findInline(callee.nameView());
        if (target != null && target.alive) {
          if (target == origin) return true;
          if (target.visitState == 0) {
            target.visitState = 1;
            let hit = this.nodeReachesEntry(target.tmplBody, origin, 0);
            target.visitState = 0;
            if (hit) return true;
          }
        }
      }
    }
    if (this.nodeReachesEntry(node.left, origin, depth + 1)) return true;
    if (this.nodeReachesEntry(node.right, origin, depth + 1)) return true;
    if (k != NodeKind.Call && k != NodeKind.Member && k != NodeKind.OptMember) {
      let ex = node.extra;
      while (ex != null) {
        if (this.nodeReachesEntry(ex, origin, depth + 1)) return true;
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      if (this.nodeReachesEntry(ch, origin, depth + 1)) return true;
      ch = ch.next;
    }
    return false;
  }

  private nodeCapturesShadowed(
    node: AstNode?,
    localBound: ShadowName?,
    outerShadow: ShadowName?,
    depth: i32
  ): bool {
    if (node == null || outerShadow == null) return false;
    if (depth > MAX_CLONE_DEPTH) return true;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return false;
    if (k == NodeKind.Ident) {
      if (isNameShadowed(localBound, node.namePtr, node.nameLen)) return false;
      return isNameShadowed(outerShadow, node.namePtr, node.nameLen);
    }
    if (k == NodeKind.Block) {
      let blkBound = localBound;
      let ch = node.firstChild;
      while (ch != null) {
        if (this.nodeCapturesShadowed(ch, blkBound, outerShadow, depth + 1)) return true;
        if (ch.kind == NodeKind.Let) {
          blkBound = pushLetShadows(ch, blkBound);
        }
        ch = ch.next;
      }
      return false;
    }
    if (k == NodeKind.Let) {
      return this.nodeCapturesShadowed(node.right, localBound, outerShadow, depth + 1);
    }
    if (k == NodeKind.For) {
      let forBound = localBound;
      let ex = node.extra;
      if (ex != null) {
        if (this.nodeCapturesShadowed(ex, forBound, outerShadow, depth + 1)) return true;
        if (ex.kind == NodeKind.Let) {
          forBound = pushLetShadows(ex, forBound);
        }
      }
      if (this.nodeCapturesShadowed(node.left, forBound, outerShadow, depth + 1)) return true;
      if (this.nodeCapturesShadowed(node.right, forBound, outerShadow, depth + 1)) return true;
      return this.nodeCapturesShadowed(node.firstChild, forBound, outerShadow, depth + 1);
    }
    if (k == NodeKind.RecordLit) {
      let c = node.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Prop) {
          if (this.nodeCapturesShadowed(c.right, localBound, outerShadow, depth + 1)) return true;
        } else {
          if (this.nodeCapturesShadowed(c, localBound, outerShadow, depth + 1)) return true;
        }
        c = c.next;
      }
      return false;
    }
    if (this.nodeCapturesShadowed(node.left, localBound, outerShadow, depth + 1)) return true;
    if (this.nodeCapturesShadowed(node.right, localBound, outerShadow, depth + 1)) return true;
    if (
      k != NodeKind.Call &&
      k != NodeKind.Member &&
      k != NodeKind.OptMember &&
      k != NodeKind.PathRec &&
      k != NodeKind.PathInv &&
      k != NodeKind.NewExpr &&
      k != NodeKind.DeleteStmt
    ) {
      let ex = node.extra;
      while (ex != null) {
        if (this.nodeCapturesShadowed(ex, localBound, outerShadow, depth + 1)) return true;
        ex = ex.next;
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      if (this.nodeCapturesShadowed(ch, localBound, outerShadow, depth + 1)) return true;
      ch = ch.next;
    }
    return false;
  }

  private bodyCapturesShadowed(entry: InlineEntry, outerShadow: ShadowName?): bool {
    if (outerShadow == null) return false;
    let localBound: ShadowName? = null;
    let p = entry.fnNode.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param) {
        localBound = pushShadow(localBound, p.namePtr, p.nameLen);
      }
      p = p.next;
    }
    return this.nodeCapturesShadowed(entry.tmplBody, localBound, outerShadow, 0);
  }

  private freshInlineName(origPtr: usize, origLen: i32): String {
    let id = this.inlineCounter;
    this.inlineCounter += 1;
    let b = new ByteBuffer(origLen + 24);
    b.writeString("__inl_" as u8*);
    b.writeDecimalI32(id);
    b.writeByte('_');
    unsafe { if (origLen > 0) b.writeBytes(origPtr as u8*, origLen); }
    return b.toView();
  }

  private pushRename(head: InlineBinding?, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): InlineBinding {
    return InlineBinding {
      oldPtr: oldPtr,
      oldLen: oldLen,
      newPtr: newPtr,
      newLen: newLen,
      next: head,
    };
  }

  private findInline(name: String): InlineEntry? {
    let nLen = name.len as i32;
    if (nLen <= 0 || this.entryBuckets == 0) return null;
    let nPtr = name.data as usize;
    let h = fnv1a32Inl(nPtr, nLen);
    let b = (h as i32) & this.entryMask;
    unsafe { let slot = (this.entryBuckets as usize*)[b];
    if (slot == 0) return null;
    let cur: InlineEntry? = slot as InlineEntry;
    while (cur != null) {
      if (cur.alive && cur.hash == h && cur.name.len as i32 == nLen && bytesSliceEqual(cur.name.data as usize, nLen, nPtr, nLen)) {
        return cur;
      }
      cur = cur.hashNext;
    } }
    return null;
  }

  private renameLetBindings(letNode: AstNode, bindings: InlineBinding?): InlineBinding? {
    let out = bindings;
    if (letNode.op == 0) {
      if (letNode.nameLen > 0) {
        let fresh = this.freshInlineName(letNode.namePtr, letNode.nameLen);
        out = this.pushRename(out, letNode.namePtr, letNode.nameLen, fresh.data as usize, fresh.len as i32);
        letNode.namePtr = fresh.data as usize;
        letNode.nameLen = fresh.len as i32;
      }
      return out;
    }
    let pat = letNode.firstChild;
    while (pat != null) {
      if (pat.kind == NodeKind.Ident && pat.nameLen > 0) {
        let fresh = this.freshInlineName(pat.namePtr, pat.nameLen);
        out = this.pushRename(out, pat.namePtr, pat.nameLen, fresh.data as usize, fresh.len as i32);
        pat.namePtr = fresh.data as usize;
        pat.nameLen = fresh.len as i32;
      }
      pat = pat.next;
    }
    return out;
  }

  private cloneChain(headNode: AstNode?, bindings: InlineBinding?, depth: i32): AstNode? {
    let head: AstNode? = null;
    let tail: AstNode? = null;
    let cur = headNode;
    while (cur != null) {
      let cloned = this.cloneAst(cur, bindings, depth);
      if (cloned != null) {
        cloned.next = null;
        if (tail == null) head = cloned;
        else tail.next = cloned;
        tail = cloned;
      }
      cur = cur.next;
    }
    return head;
  }

  private cloneAst(node: AstNode?, bindings: InlineBinding?, depth: i32): AstNode? {
    if (node == null || depth > MAX_CLONE_DEPTH) return null;
    let src = node;
    let k = src.kind;

    if (k == NodeKind.Ident) {
      let b = findInlineBinding(bindings, src.namePtr, src.nameLen);
      let id = makeIdent(
        b.newPtr if b != null else src.namePtr,
        b.newLen if b != null else src.nameLen,
        src.line,
        src.col
      );
      id.endSpan = src.endSpan;
      id.fileId = src.fileId;
      return id;
    }

    let dst = newNode(k, src.line, src.col);
    copyNodeScalars(dst, src);

    if (k == NodeKind.TypeNamed) {
      dst.right = this.cloneAst(src.right, null, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAst(ch, null, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.Block) {
      let blkBindings = bindings;
      let ch = src.firstChild;
      while (ch != null) {
        let clonedCh = this.cloneAst(ch, blkBindings, depth + 1);
        appendChild(dst, clonedCh);
        if (clonedCh != null && clonedCh.kind == NodeKind.Let) {
          blkBindings = this.renameLetBindings(clonedCh, blkBindings);
        }
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.For) {
      let de = this.cloneAst(src.extra, bindings, depth + 1);
      dst.extra = de;
      let forBindings = bindings;
      if (de != null && de.kind == NodeKind.Let) {
        forBindings = this.renameLetBindings(de, forBindings);
      }
      dst.left = this.cloneAst(src.left, forBindings, depth + 1);
      dst.right = this.cloneAst(src.right, forBindings, depth + 1);
      dst.firstChild = this.cloneAst(src.firstChild, forBindings, depth + 1);
      return dst;
    }

    if (k == NodeKind.Let) {
      dst.typeNode = this.cloneAst(src.typeNode, null, depth + 1);
      dst.right = this.cloneAst(src.right, bindings, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAst(ch, null, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.RecordLit) {
      // Struct/class type name in `left` must not be alpha-renamed.
      dst.left = this.cloneAst(src.left, null, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAst(ch, bindings, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.Prop) {
      dst.typeNode = this.cloneAst(src.typeNode, null, depth + 1);
      dst.right = this.cloneAst(src.right, bindings, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAst(ch, bindings, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    dst.typeNode = this.cloneAst(src.typeNode, null, depth + 1);
    dst.throwsType = this.cloneAst(src.throwsType, null, depth + 1);
    dst.left = this.cloneAst(src.left, bindings, depth + 1);
    dst.right = this.cloneAst(src.right, bindings, depth + 1);
    if (
      k == NodeKind.Call ||
      k == NodeKind.Member ||
      k == NodeKind.OptMember ||
      k == NodeKind.PathRec ||
      k == NodeKind.PathInv ||
      k == NodeKind.NewExpr ||
      k == NodeKind.DeleteStmt
    ) {
      dst.extra = this.cloneChain(src.extra, null, depth + 1);
    } else {
      dst.extra = this.cloneChain(src.extra, bindings, depth + 1);
    }
    let ch = src.firstChild;
    while (ch != null) {
      appendChild(dst, this.cloneAst(ch, bindings, depth + 1));
      ch = ch.next;
    }
    return dst;
  }

  private collectCandidates(): void {
    this.addrTakenCap = 256;
    this.addrTakenBuckets = inlZeroBuckets(this.addrTakenCap);
    this.addrTakenMask = this.addrTakenCap - 1;
    this.addrTakenCount = 0;
    this.entryCap = 256;
    this.entryBuckets = inlZeroBuckets(this.entryCap);
    this.entryMask = this.entryCap - 1;
    this.entryCount = 0;
    this.buildFnCountIndex();
    this.collectAddrTaken();
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn) {
        let paramCount = countParams(cur);
        let isVoid = isVoidTypeNode(cur.extra);
        if (isEligibleInlineFn(cur, paramCount, isVoid)) {
          let bodyClone = this.cloneAst(cur.right, null, 0);
          if (bodyClone != null) {
            this.addEntry(InlineEntry {
              name: cur.nameView(),
              fnNode: cur,
              tmplBody: bodyClone,
              paramCount: paramCount,
              isVoid: isVoid,
              isAuto: false,
              stmtCount: 0,
              nodeCount: 0,
              callCount: 0,
              alive: true,
              visitState: 0,
              next: null,
              hash: 0,
              hashNext: null,
            });
          }
        } else if (isEligibleAutoInlineFn(cur, paramCount, isVoid)) {
          let fnName = cur.nameView();
          if (
            !this.isAddrTaken(cur.namePtr, cur.nameLen) &&
            !this.isDuplicateFnName(fnName)
          ) {
            this.scanNodes = 0;
            this.scanStmts = 0;
            if (this.checkAutoNodePure(cur.right, cur.extra, 0)) {
              let bodyClone = this.cloneAst(cur.right, null, 0);
              if (bodyClone != null) {
                this.addEntry(InlineEntry {
                  name: fnName,
                  fnNode: cur,
                  tmplBody: bodyClone,
                  paramCount: paramCount,
                  isVoid: false,
                  isAuto: true,
                  stmtCount: this.scanStmts,
                  nodeCount: this.scanNodes,
                  callCount: 0,
                  alive: true,
                  visitState: 0,
                  next: null,
                  hash: 0,
                  hashNext: null,
                });
              }
            }
          }
        }
      }
      cur = cur.next;
    }

    // Fixed-point prune auto-inline candidates that call any non-eligible function
    // (guarantees pure, non-throwing, non-allocating transitive closure).
    let changed = true;
    while (changed) {
      changed = false;
      let e = this.entries;
      while (e != null) {
        if (e.alive && e.isAuto && !this.bodyHasOnlyKnownCalls(e.tmplBody, 0)) {
          e.alive = false;
          changed = true;
        }
        e = e.next;
      }
    }

    // Reject any auto-inline candidate participating in a direct or mutual call cycle.
    let cyc = this.entries;
    while (cyc != null) {
      if (cyc.alive && cyc.isAuto) {
        cyc.visitState = 1;
        let hasCycle = this.nodeReachesEntry(cyc.tmplBody, cyc, 0);
        cyc.visitState = 0;
        if (hasCycle) {
          cyc.alive = false;
        }
      }
      cyc = cyc.next;
    }

    // Call-site bloat guard for non-trivial auto-inline candidates.
    let scan = this.prog.firstChild;
    while (scan != null) {
      if (scan.kind == NodeKind.Fn && scan.right != null) {
        this.countCallsInNode(scan.right, 0);
      } else if (scan.kind == NodeKind.GlobalLet && scan.right != null) {
        this.countCallsInNode(scan.right, 0);
      }
      scan = scan.next;
    }
    let e = this.entries;
    while (e != null) {
      if (e.alive && e.isAuto) {
        let isSingleCall = e.callCount == 1;
        let isTiny = e.stmtCount == 0 && e.nodeCount <= AUTO_INLINE_TRIVIAL_NODES && e.paramCount <= 2;
        if (!isSingleCall) {
          if (isTiny) {
            if (e.callCount > AUTO_INLINE_TRIVIAL_MAX_CALLS) {
              e.alive = false;
            }
          } else if (e.callCount > AUTO_INLINE_MAX_CALLS) {
            e.alive = false;
          }
        }
      }
      e = e.next;
    }
  }

  private makeTernaryNode(cond: AstNode, thenExpr: AstNode, elseExpr: AstNode, src: AstNode): AstNode {
    let tn = newNode(NodeKind.Ternary, src.line, src.col);
    tn.endSpan = src.endSpan;
    tn.fileId = src.fileId;
    tn.left = cond;
    tn.right = thenExpr;
    tn.extra = elseExpr;
    return tn;
  }

  private lowerFallthroughIf(ifNode: AstNode, restHead: AstNode, bindings: InlineBinding?): AstNode? {
    let cond = this.cloneAst(ifNode.left, bindings, 0);
    let thenExpr = this.lowerTailReturnStmt(ifNode.right, bindings);
    let elseExpr: AstNode? = null;
    let ex = ifNode.extra;
    if (ex != null) {
      elseExpr = this.lowerFallthroughIf(ex, restHead, bindings);
    } else {
      elseExpr = this.lowerTailReturnList(restHead, bindings);
    }
    if (cond == null || thenExpr == null || elseExpr == null) return null;
    return this.makeTernaryNode(cond, thenExpr, elseExpr, ifNode);
  }

  private lowerTailReturnStmt(stmt: AstNode?, bindings: InlineBinding?): AstNode? {
    if (stmt == null) return null;
    let k = stmt.kind;
    if (k == NodeKind.Return) {
      return this.cloneAst(stmt.left, bindings, 0);
    }
    if (k == NodeKind.Block) {
      let res = this.lowerTailReturnList(stmt.firstChild, bindings);
      if (res != null && (stmt.op & BLOCK_FLAG_UNSAFE) != 0) {
        if (res.kind == NodeKind.Block) {
          res.op = res.op | BLOCK_FLAG_UNSAFE;
        } else {
          let ub = makeBlock(stmt.line, stmt.col);
          ub.endSpan = stmt.endSpan;
          ub.fileId = stmt.fileId;
          ub.op = BLOCK_FLAG_UNSAFE;
          res.next = null;
          appendChild(ub, res);
          return ub;
        }
      }
      return res;
    }
    if (k == NodeKind.If) {
      let cond = this.cloneAst(stmt.left, bindings, 0);
      let thenExpr = this.lowerTailReturnStmt(stmt.right, bindings);
      let elseExpr = this.lowerTailReturnStmt(stmt.extra, bindings);
      if (cond == null || thenExpr == null || elseExpr == null) return null;
      return this.makeTernaryNode(cond, thenExpr, elseExpr, stmt);
    }
    return null;
  }

  private lowerTailReturnList(head: AstNode?, bindings: InlineBinding?): AstNode? {
    if (head == null) return null;
    let firstNext = head.next;
    if (firstNext == null) {
      return this.lowerTailReturnStmt(head, bindings);
    }
    if (isFallthroughEarlyReturnIf(head, 0)) {
      return this.lowerFallthroughIf(head, firstNext, bindings);
    }
    let blk = makeBlock(head.line, head.col);
    blk.endSpan = head.endSpan;
    blk.fileId = head.fileId;
    let curBindings = bindings;
    let cur: AstNode? = head;
    while (cur != null) {
      let sn = cur;
      let nxt = sn.next;
      if (nxt == null) {
        let tailExpr = this.lowerTailReturnStmt(sn, curBindings);
        if (tailExpr != null) {
          tailExpr.next = null;
          appendChild(blk, tailExpr);
        }
        break;
      }
      if (isFallthroughEarlyReturnIf(sn, 0)) {
        let tailExpr = this.lowerFallthroughIf(sn, nxt, curBindings);
        if (tailExpr != null) {
          tailExpr.next = null;
          appendChild(blk, tailExpr);
        }
        break;
      }
      let clonedStmt = this.cloneAst(sn, curBindings, 0);
      if (clonedStmt != null) {
        clonedStmt.next = null;
        appendChild(blk, clonedStmt);
        if (clonedStmt.kind == NodeKind.Let) {
          curBindings = this.renameLetBindings(clonedStmt, curBindings);
        }
      }
      cur = nxt;
    }
    return blk;
  }

  private inlineCallInPlace(callNode: AstNode, entry: InlineEntry, shadowed: ShadowName?, depth: i32): void {
    let argHead = callNode.firstChild;
    let savedNext = callNode.next;
    let line = callNode.line;
    let col = callNode.col;

    callNode.kind = NodeKind.Block;
    callNode.op = 1 if entry.isVoid else 0;
    callNode.left = null;
    callNode.right = null;
    callNode.extra = null;
    callNode.typeNode = null;
    callNode.throwsType = null;
    callNode.namePtr = 0;
    callNode.nameLen = 0;
    callNode.extPtr = 0;
    callNode.extLen = 0;
    callNode.resolvedType = 0;
    callNode.resolvedIdx = 0;
    callNode.firstChild = null;
    callNode.next = savedNext;

    let tail: AstNode? = null;
    let bindings: InlineBinding? = null;
    let p = entry.fnNode.firstChild;
    let a = argHead;
    while (p != null && a != null) {
      let pn = p;
      let an = a;
      let nextA = an.next;
      an.next = null;
      let fresh = this.freshInlineName(pn.namePtr, pn.nameLen);
      bindings = this.pushRename(bindings, pn.namePtr, pn.nameLen, fresh.data as usize, fresh.len as i32);
      let letNode = makeLetView(fresh, an, line, col);
      if (pn.typeNode != null) {
        letNode.typeNode = this.cloneAst(pn.typeNode, null, 0);
      }
      if (tail == null) callNode.firstChild = letNode;
      else tail.next = letNode;
      tail = letNode;
      p = pn.next;
      a = nextA;
    }

    let bodyStart: AstNode? = null;
    let stmt = entry.tmplBody.firstChild;
    while (stmt != null) {
      let sn = stmt;
      let nxt = sn.next;
      if (!entry.isVoid && nxt == null) {
        let retExpr = this.lowerTailReturnStmt(sn, bindings);
        if (retExpr != null) {
          retExpr.next = null;
          if (tail == null) callNode.firstChild = retExpr;
          else tail.next = retExpr;
          tail = retExpr;
          if (bodyStart == null) bodyStart = retExpr;
        }
        break;
      }
      if (!entry.isVoid && nxt != null && isFallthroughEarlyReturnIf(sn, 0)) {
        let retExpr = this.lowerFallthroughIf(sn, nxt, bindings);
        if (retExpr != null) {
          retExpr.next = null;
          if (tail == null) callNode.firstChild = retExpr;
          else tail.next = retExpr;
          tail = retExpr;
          if (bodyStart == null) bodyStart = retExpr;
        }
        break;
      }
      let clonedStmt = this.cloneAst(sn, bindings, 0);
      if (clonedStmt != null) {
        clonedStmt.next = null;
        if (tail == null) callNode.firstChild = clonedStmt;
        else tail.next = clonedStmt;
        tail = clonedStmt;
        if (bodyStart == null) bodyStart = clonedStmt;
        if (clonedStmt.kind == NodeKind.Let) {
          bindings = this.renameLetBindings(clonedStmt, bindings);
        }
      }
      stmt = nxt;
    }

    // In expression position (`ExprStmt.left`, etc.), `checkExpr`/`emitExpr` evaluate the final
    // child of a `Block` as an expression. Appending an empty `Block` for non-empty void expansions
    // ensures every preceding statement goes through `checkStmt`/`emitStmt` and yields `TY_VOID`.
    if (entry.isVoid && callNode.firstChild != null) {
      let voidEnd = makeBlock(line, col);
      if (tail == null) callNode.firstChild = voidEnd;
      else tail.next = voidEnd;
    }

    if (depth + 1 < MAX_INLINE_DEPTH && bodyStart != null) {
      let bodyShadow: ShadowName? = null;
      let cur: AstNode? = bodyStart;
      while (cur != null) {
        let nxt = cur.next;
        if (nxt == null) {
          if (!entry.isVoid) {
            this.inlineExpr(cur, bodyShadow, depth + 1);
          }
        } else {
          this.inlineStmt(cur, bodyShadow, depth + 1);
          if (cur.kind == NodeKind.Let) {
            bodyShadow = pushLetShadows(cur, bodyShadow);
          }
        }
        cur = nxt;
      }
    }
  }

  private inlineExpr(expr: AstNode?, shadowed: ShadowName?, depth: i32): void {
    if (expr == null) return;
    let n = expr;
    let k = n.kind;

    if (k == NodeKind.Call) {
      let arg = n.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Prop) {
          if (arg.right != null) this.inlineExpr(arg.right, shadowed, depth);
        } else {
          this.inlineExpr(arg, shadowed, depth);
        }
        arg = arg.next;
      }
      let callee = n.left;
      if (
        depth < MAX_INLINE_DEPTH &&
        n.op == 0 &&
        n.extra == null &&
        callee != null &&
        callee.kind == NodeKind.Ident &&
        callee.nameLen > 0 &&
        !isNameShadowed(shadowed, callee.namePtr, callee.nameLen)
      ) {
        let entry = this.findInline(callee.nameView());
        if (
          entry != null &&
          countCallArgs(n) == entry.paramCount &&
          !this.bodyCapturesShadowed(entry, shadowed)
        ) {
          this.inlineCallInPlace(n, entry, shadowed, depth);
          return;
        }
      }
      if (callee != null && callee.kind != NodeKind.Ident) {
        this.inlineExpr(callee, shadowed, depth);
      }
      return;
    }

    if (k == NodeKind.Block) {
      let blkShadow = shadowed;
      let c = n.firstChild;
      while (c != null) {
        let nxt = c.next;
        if (nxt == null) {
          this.inlineExpr(c, blkShadow, depth);
        } else {
          this.inlineStmt(c, blkShadow, depth);
          if (c.kind == NodeKind.Let) {
            blkShadow = pushLetShadows(c, blkShadow);
          }
        }
        c = nxt;
      }
      return;
    }

    if (
      k == NodeKind.Unary ||
      k == NodeKind.Member ||
      k == NodeKind.OptMember ||
      k == NodeKind.Cast ||
      k == NodeKind.Is ||
      k == NodeKind.Spread ||
      k == NodeKind.PathRec ||
      k == NodeKind.PathInv
    ) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      return;
    }

    if (k == NodeKind.Binary || k == NodeKind.Assign || k == NodeKind.Index || k == NodeKind.Coalesce || k == NodeKind.Range) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      if (n.right != null) this.inlineExpr(n.right, shadowed, depth);
      return;
    }

    if (k == NodeKind.Ternary || k == NodeKind.Slice) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      if (n.right != null) this.inlineExpr(n.right, shadowed, depth);
      if (n.extra != null) this.inlineExpr(n.extra, shadowed, depth);
      return;
    }

    if (k == NodeKind.ArrayLit || k == NodeKind.RecordLit || k == NodeKind.NewExpr) {
      let c = n.firstChild;
      while (c != null) {
        if (c.kind == NodeKind.Prop) {
          if (c.right != null) this.inlineExpr(c.right, shadowed, depth);
        } else if (c.kind == NodeKind.Spread) {
          if (c.left != null) this.inlineExpr(c.left, shadowed, depth);
        } else {
          this.inlineExpr(c, shadowed, depth);
        }
        c = c.next;
      }
      return;
    }
  }

  private inlineStmt(stmt: AstNode?, shadowed: ShadowName?, depth: i32): void {
    if (stmt == null) return;
    let n = stmt;
    let k = n.kind;

    if (k == NodeKind.Block) {
      let blkShadow = shadowed;
      let c = n.firstChild;
      while (c != null) {
        this.inlineStmt(c, blkShadow, depth);
        if (c.kind == NodeKind.Let) {
          blkShadow = pushLetShadows(c, blkShadow);
        }
        c = c.next;
      }
      return;
    }

    if (k == NodeKind.ExprStmt) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      return;
    }

    if (k == NodeKind.Let) {
      if (n.right != null) this.inlineExpr(n.right, shadowed, depth);
      return;
    }

    if (k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      return;
    }

    if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      if (n.right != null) this.inlineStmt(n.right, shadowed, depth);
      if (n.extra != null) this.inlineStmt(n.extra, shadowed, depth);
      return;
    }

    if (k == NodeKind.While) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      if (n.right != null) this.inlineStmt(n.right, shadowed, depth);
      return;
    }

    if (k == NodeKind.For) {
      let forShadow = shadowed;
      let ex = n.extra;
      if (ex != null) {
        this.inlineStmt(ex, forShadow, depth);
        if (ex.kind == NodeKind.Let) {
          forShadow = pushLetShadows(ex, forShadow);
        }
      }
      if (n.left != null) this.inlineExpr(n.left, forShadow, depth);
      if (n.right != null) this.inlineExpr(n.right, forShadow, depth);
      if (n.firstChild != null) this.inlineStmt(n.firstChild, forShadow, depth);
      return;
    }

    if (k == NodeKind.Defer) {
      if (n.left != null) this.inlineStmt(n.left, shadowed, depth);
      return;
    }

    if (k == NodeKind.Jump) {
      if (n.left != null) this.inlineExpr(n.left, shadowed, depth);
      let c = n.firstChild;
      while (c != null) {
        this.inlineExpr(c, shadowed, depth);
        c = c.next;
      }
      if (n.right != null) this.inlineStmt(n.right, shadowed, depth);
      return;
    }
  }

  public run(): void {
    this.collectCandidates();
    if (this.entries == null) return;

    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.right != null) {
        let fnShadow: ShadowName? = null;
        let p = d.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param) {
            fnShadow = pushShadow(fnShadow, p.namePtr, p.nameLen);
          }
          p = p.next;
        }
        this.inlineStmt(d.right, fnShadow, 0);
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        this.inlineExpr(d.right, null, 0);
      }
      cur = d.next;
    }
  }
}

export function inlineAnnotatedFunctions(prog: AstNode): void {
  let pass = new InlinePass(prog);
  pass.run();
}

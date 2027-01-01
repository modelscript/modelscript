// SPDX-License-Identifier: AGPL-3.0-or-later
// Independent post-pass allocation & `@local` non-escape validator (`passes/verify-alloc.ms`).
//
// Runs immediately after `analyzeAndLowerAllocations(prog)` as a small, self-contained TCB check
// verifying that no `__stackAlloc(...)` pointer or `@local`/`@scoped` local directly escapes via
// `return`, global variable assignment, or field assignment (excluding a type's own constructor).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId } from "../diag";
import { AstNode, DECL_FLAG_DECLARE, NodeKind } from "../ir/ast";
import { isTypeInferredLocal, isTypeInferredScoped } from "./resources";

class LocalTag {
  name: String;
  isStack: bool;
  isLocal: bool;
  typeName: String;
  next: LocalTag?;

  constructor(name: String, isStack: bool, isLocal: bool, typeName: String, next: LocalTag?) {
    this.name = name;
    this.isStack = isStack;
    this.isLocal = isLocal;
    this.typeName = typeName;
    this.next = next;
  }
}

class LocalTypeEntry {
  name: String;
  next: LocalTypeEntry?;
  constructor(name: String, next: LocalTypeEntry?) {
    this.name = name;
    this.next = next;
  }
}

function hasLocalAnn(head: AstNode?): bool {
  let localSv = String.fromCString("local" as usize);
  let cur = head;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(localSv)) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function isLocalTypeName(head: LocalTypeEntry?, name: String): bool {
  let cur = head;
  while (cur != null) {
    if (cur.name.equals(name)) return true;
    cur = cur.next;
  }
  return false;
}

function isGlobalName(prog: AstNode, name: String): bool {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.GlobalLet && cur.hasName(name)) return true;
    cur = cur.next;
  }
  return false;
}

function findLocalTag(head: LocalTag?, name: String): LocalTag? {
  let cur = head;
  while (cur != null) {
    if (cur.name.equals(name)) return cur;
    cur = cur.next;
  }
  return null;
}

function isStackAllocCall(expr: AstNode?): bool {
  if (expr == null || expr.kind != NodeKind.Call) return false;
  let cal = expr.left;
  return cal != null && cal.kind == NodeKind.Ident && cal.hasName(String.fromCString("__stackAlloc" as usize));
}

function isOwnCtor(fn: AstNode, typeName: String): bool {
  if (typeName.len <= 0) return false;
  let fnName = fn.nameView();
  let suffix = String.fromCString("_constructor" as usize);
  if (fnName.len <= suffix.len || !fnName.endsWith(suffix)) return false;
  return fnName.slice(0, fnName.len - suffix.len).equals(typeName);
}

function reportStackEscape(node: AstNode, name: String, reason: String): void {
  let mb = new ByteBuffer(128);
  mb.writeString("verify-alloc: stack/local value '" as u8*);
  mb.writeView(name);
  mb.writeString("' escapes via " as u8*);
  mb.writeView(reason);
  diagErrorAtFileId(node.fileId, node.line, node.col, mb.toView());
}

function verifyStmt(
  stmt: AstNode?,
  fn: AstNode,
  prog: AstNode,
  localTypes: LocalTypeEntry?,
  tags: LocalTag?,
  depth: i32
): LocalTag? {
  if (stmt == null || depth > 64) return tags;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return tags;
  if (k == NodeKind.Block) {
    let saved = tags;
    let cur = tags;
    let c = stmt.firstChild;
    while (c != null) {
      cur = verifyStmt(c, fn, prog, localTypes, cur, depth + 1);
      c = c.next;
    }
    return saved;
  }
  if (k == NodeKind.Let) {
    let isStack = isStackAllocCall(stmt.right);
    let isLoc = false;
    let tName = String.new(0, 0);
    let tn = stmt.typeNode;
    if (tn != null && tn.kind == NodeKind.TypeNamed && isLocalTypeName(localTypes, tn.nameView())) {
      isLoc = true;
      tName = tn.nameView();
    }
    let rhs = stmt.right;
    if (!isLoc && rhs != null && rhs.kind == NodeKind.NewExpr && rhs.typeNode != null &&
        rhs.typeNode.kind == NodeKind.TypeNamed && isLocalTypeName(localTypes, rhs.typeNode.nameView())) {
      isLoc = true;
      tName = rhs.typeNode.nameView();
    }
    if (!isLoc && rhs != null && rhs.kind == NodeKind.RecordLit && rhs.left != null &&
        isLocalTypeName(localTypes, rhs.left.nameView())) {
      isLoc = true;
      tName = rhs.left.nameView();
    }
    if (isStack || isLoc) {
      return new LocalTag(stmt.nameView(), isStack, isLoc, tName, tags);
    }
    return tags;
  }
  if (k == NodeKind.Return) {
    let ret = stmt.left;
    if (ret != null && ret.kind == NodeKind.Ident) {
      let tag = findLocalTag(tags, ret.nameView());
      if (tag != null && (tag.isStack || (tag.isLocal && !isOwnCtor(fn, tag.typeName)))) {
        reportStackEscape(stmt, tag.name, String.fromCString("return" as usize));
      }
    }
    return tags;
  }
  if (k == NodeKind.ExprStmt) {
    let ex = stmt.left;
    if (ex != null && ex.kind == NodeKind.Assign && ex.right != null && ex.right.kind == NodeKind.Ident) {
      let tag = findLocalTag(tags, ex.right.nameView());
      if (tag != null && tag.isStack) {
        let lhs = ex.left;
        if (lhs != null && lhs.kind == NodeKind.Ident && isGlobalName(prog, lhs.nameView())) {
          reportStackEscape(stmt, tag.name, String.fromCString("global store" as usize));
        } else if (lhs != null && lhs.kind == NodeKind.Member) {
          reportStackEscape(stmt, tag.name, String.fromCString("field store" as usize));
        }
      }
    }
    return tags;
  }
  if (k == NodeKind.If) {
    verifyStmt(stmt.right, fn, prog, localTypes, tags, depth + 1);
    verifyStmt(stmt.extra, fn, prog, localTypes, tags, depth + 1);
    return tags;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    verifyStmt(stmt.right, fn, prog, localTypes, tags, depth + 1);
    return tags;
  }
  if (k == NodeKind.For) {
    verifyStmt(stmt.firstChild, fn, prog, localTypes, tags, depth + 1);
    return tags;
  }
  return tags;
}

const SHADOW_STACK_WCSU_LIMIT: i32 = 262144;

class BorrowTag {
  viewName: String;
  ownerName: String;
  invalidated: bool;
  next: BorrowTag?;

  constructor(viewName: String, ownerName: String, next: BorrowTag?) {
    this.viewName = viewName;
    this.ownerName = ownerName;
    this.invalidated = false;
    this.next = next;
  }
}

function isViewMethodName(m: String): bool {
  return m.equals(String.fromCString("asView" as usize)) ||
    m.equals(String.fromCString("toView" as usize)) ||
    m.equals(String.fromCString("asSlice" as usize));
}

function isMutatingContainerMethod(m: String): bool {
  return m.equals(String.fromCString("push" as usize)) ||
    m.equals(String.fromCString("clear" as usize)) ||
    m.equals(String.fromCString("resize" as usize)) ||
    m.equals(String.fromCString("reserve" as usize)) ||
    m.equals(String.fromCString("append" as usize));
}

function invalidateBorrowsOf(head: BorrowTag?, ownerName: String): void {
  let cur = head;
  while (cur != null) {
    if (cur.ownerName.equals(ownerName)) cur.invalidated = true;
    cur = cur.next;
  }
}

function resetBorrowView(head: BorrowTag?, viewName: String): void {
  let cur = head;
  while (cur != null) {
    if (cur.viewName.equals(viewName)) cur.invalidated = false;
    cur = cur.next;
  }
}

function checkBorrowUseInExpr(e: AstNode?, borrows: BorrowTag?, depth: i32): void {
  if (e == null || borrows == null || depth > 32) return;
  if (e.kind == NodeKind.Ident) {
    let nm = e.nameView();
    let cur: BorrowTag? = borrows;
    while (cur != null) {
      if (cur.viewName.equals(nm)) {
        if (cur.invalidated) {
          let mb = new ByteBuffer(128);
          mb.writeString("verify-alloc: view '" as u8*);
          mb.writeView(cur.viewName);
          mb.writeString("' used after backing container '" as u8*);
          mb.writeView(cur.ownerName);
          mb.writeString("' was mutated" as u8*);
          diagErrorAtFileId(e.fileId, e.line, e.col, mb.toView());
          cur.invalidated = false;
        }
        return;
      }
      cur = cur.next;
    }
    return;
  }
  if (e.kind == NodeKind.Assign) {
    checkBorrowUseInExpr(e.right, borrows, depth + 1);
    if (e.left != null && e.left.kind == NodeKind.Ident) {
      resetBorrowView(borrows, e.left.nameView());
    }
    return;
  }
  checkBorrowUseInExpr(e.left, borrows, depth + 1);
  checkBorrowUseInExpr(e.right, borrows, depth + 1);
  let ch = e.firstChild;
  while (ch != null) {
    checkBorrowUseInExpr(ch, borrows, depth + 1);
    ch = ch.next;
  }
}

function verifyBorrowsStmt(st: AstNode?, borrows: BorrowTag?, depth: i32): BorrowTag? {
  if (st == null || depth > 48) return borrows;
  let k = st.kind;
  if (k == NodeKind.Block) {
    let saved = borrows;
    let cur = borrows;
    let c = st.firstChild;
    while (c != null) {
      cur = verifyBorrowsStmt(c, cur, depth + 1);
      c = c.next;
    }
    return saved;
  }
  if (k == NodeKind.Let) {
    checkBorrowUseInExpr(st.right, borrows, 0);
    let rhs = st.right;
    if (rhs != null && rhs.kind == NodeKind.Call && rhs.left != null && rhs.left.kind == NodeKind.Member) {
      let recv = rhs.left.left;
      if (recv != null && recv.kind == NodeKind.Ident && isViewMethodName(rhs.left.nameView())) {
        return new BorrowTag(st.nameView(), recv.nameView(), borrows);
      }
    }
    return borrows;
  }
  if (k == NodeKind.ExprStmt) {
    let ex = st.left;
    if (ex != null && ex.kind == NodeKind.Call && ex.left != null && ex.left.kind == NodeKind.Member) {
      let recv = ex.left.left;
      if (recv != null && recv.kind == NodeKind.Ident && isMutatingContainerMethod(ex.left.nameView())) {
        let arg = ex.firstChild;
        while (arg != null) {
          checkBorrowUseInExpr(arg, borrows, 0);
          arg = arg.next;
        }
        invalidateBorrowsOf(borrows, recv.nameView());
        return borrows;
      }
    }
    checkBorrowUseInExpr(ex, borrows, 0);
    return borrows;
  }
  if (k == NodeKind.Return) {
    checkBorrowUseInExpr(st.left, borrows, 0);
    return borrows;
  }
  return borrows;
}

function sumDirectStackBytes(node: AstNode?, depth: i32): i32 {
  if (node == null || depth > 48) return 0;
  let total: i32 = 0;
  if (isStackAllocCall(node)) {
    let arg = node.firstChild;
    if (arg != null && arg.kind == NodeKind.Int && arg.intVal > 0) {
      total += arg.intVal;
    }
  }
  total += sumDirectStackBytes(node.left, depth + 1);
  total += sumDirectStackBytes(node.right, depth + 1);
  total += sumDirectStackBytes(node.extra, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    total += sumDirectStackBytes(ch, depth + 1);
    ch = ch.next;
  }
  return total;
}

const VA_FN_BUCKETS: i32 = 4096;
const VA_FN_MASK: i32 = 4095;

function fnv1aVerifyAlloc(ptr: usize, len: i32): u32 {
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

class FnStackEntry {
  namePtr: usize;
  nameLen: i32;
  directBytes: i32;
  wcsuBytes: i32;
  state: i32; // 0 = unvisited, 1 = visiting (cycle), 2 = done
  fnNode: AstNode;
  next: FnStackEntry?;
  hashNext: FnStackEntry?;

  constructor(namePtr: usize, nameLen: i32, directBytes: i32, fnNode: AstNode, next: FnStackEntry?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.directBytes = directBytes;
    this.wcsuBytes = directBytes;
    this.state = 0;
    this.fnNode = fnNode;
    this.next = next;
    this.hashNext = null;
  }
}

function findFnStackEntry(buckets: usize, namePtr: usize, nameLen: i32): FnStackEntry? {
  if (nameLen <= 0 || namePtr == 0) return null;
  let slot = (fnv1aVerifyAlloc(namePtr, nameLen) as i32) & VA_FN_MASK;
  let cur: FnStackEntry? = null;
  unsafe {
    let p = (buckets as usize*)[slot];
    if (p != 0) cur = p as FnStackEntry;
  }
  while (cur != null) {
    if (cur.nameLen == nameLen && bytesSliceEqual(cur.namePtr, cur.nameLen, namePtr, nameLen)) return cur;
    cur = cur.hashNext;
  }
  return null;
}

function maxCalleeStackInNode(node: AstNode?, buckets: usize, depth: i32, nodeDepth: i32): i32 {
  if (node == null || depth > 12 || nodeDepth > 48) return 0;
  let best: i32 = 0;
  if (node.kind == NodeKind.Call && node.left != null && node.left.kind == NodeKind.Ident) {
    let entry = findFnStackEntry(buckets, node.left.namePtr, node.left.nameLen);
    if (entry != null) {
      let sub = computeCallGraphStackBytes(entry, buckets, depth + 1);
      if (sub > best) best = sub;
    }
  }
  let l = maxCalleeStackInNode(node.left, buckets, depth, nodeDepth + 1);
  if (l > best) best = l;
  let r = maxCalleeStackInNode(node.right, buckets, depth, nodeDepth + 1);
  if (r > best) best = r;
  let ex = maxCalleeStackInNode(node.extra, buckets, depth, nodeDepth + 1);
  if (ex > best) best = ex;
  let ch = node.firstChild;
  while (ch != null) {
    let cs = maxCalleeStackInNode(ch, buckets, depth, nodeDepth + 1);
    if (cs > best) best = cs;
    ch = ch.next;
  }
  return best;
}

function computeCallGraphStackBytes(entry: FnStackEntry, buckets: usize, depth: i32): i32 {
  if (entry.state == 2) return entry.wcsuBytes;
  if (entry.state == 1 || depth > 12) return entry.directBytes;
  entry.state = 1;
  let total = entry.directBytes + maxCalleeStackInNode(entry.fnNode.right, buckets, depth, 0);
  entry.wcsuBytes = total;
  entry.state = 2;
  return total;
}

export function verifyAllocPlacement(prog: AstNode): void {
  let localTypes: LocalTypeEntry? = null;
  let stackTable: FnStackEntry? = null;
  let fnBuckets = alloc((VA_FN_BUCKETS * 8) as usize);
  unsafe {
    let bp = fnBuckets as usize*;
    let z = 0;
    while (z < VA_FN_BUCKETS) {
      bp[z] = 0;
      z += 1;
    }
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if ((cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) &&
        (hasLocalAnn(cur.extra) || hasLocalAnn(cur.typeNode) ||
         (cur.nameLen > 0 && (isTypeInferredLocal(prog, cur.nameView()) || isTypeInferredScoped(prog, cur.nameView()))))) {
      localTypes = new LocalTypeEntry(cur.nameView(), localTypes);
    } else if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
      let directStack = sumDirectStackBytes(cur.right, 0);
      let fe = new FnStackEntry(cur.namePtr, cur.nameLen, directStack, cur, stackTable);
      stackTable = fe;
      if (cur.nameLen > 0 && cur.namePtr != 0) {
        let slot = (fnv1aVerifyAlloc(cur.namePtr, cur.nameLen) as i32) & VA_FN_MASK;
        unsafe {
          let bp = fnBuckets as usize*;
          let prev = bp[slot];
          if (prev != 0) fe.hashNext = prev as FnStackEntry;
          bp[slot] = fe as usize;
        }
      }
    }
    cur = cur.next;
  }
  cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
      verifyStmt(cur.right, cur, prog, localTypes, null, 0);
      verifyBorrowsStmt(cur.right, null, 0);
      let entry = findFnStackEntry(fnBuckets, cur.namePtr, cur.nameLen);
      if (entry != null) {
        let wcsu = computeCallGraphStackBytes(entry, fnBuckets, 0);
        if (wcsu > SHADOW_STACK_WCSU_LIMIT) {
          let mb = new ByteBuffer(128);
          mb.writeString("verify-alloc: static call-graph shadow stack usage in '" as u8*);
          mb.writeView(cur.nameView());
          mb.writeString("' exceeds 256 KiB limit" as u8*);
          diagErrorAtFileId(cur.fileId, cur.line, cur.col, mb.toView());
        }
      }
    }
    cur = cur.next;
  }
}

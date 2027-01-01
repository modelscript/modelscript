// SPDX-License-Identifier: AGPL-3.0-or-later
// General Union Types (`A | B`, `A | B | C`, `A | B | null`) lowering pass.
//
// Lowers every `__union<T0, T1, ...>` type node into a canonical, order-independent,
// deduplicated tagged value struct:
//   struct __Union__<M0>__<M1>... {
//     tag: i32;
//     _v0_0: M0;
//     _v1_0: M1;
//     ...
//   }
// Because the fields follow the `tag: i32` + `_v<k>_0: Mk` layout, `passes/value-structs.ms`
// automatically recognizes it as a tagged enum struct and emits tag-aware `__vclone` and `__veq` (`==`/`!=`).
//
// Also performs:
//   * Implicit widening: `T` -> `U` (wrap in union literal) and subset `U_sub` -> `U_sup` (via synthesized widening helper)
//     in `Let`, `GlobalLet`, `Assign`, `Return`, `Call` args, `RecordLit` fields, and `Ternary` branches.
//   * `expr is T` lowering (`expr.tag == k` or `false`) and flow narrowing in `if (u is T)` / `if (!(u is T))` branches.
//   * `expr as? T` safe cast lowering on union values.
//
// Runs right after `lowerThrows` and before `lowerInterfaceValues` / `lowerValueStructs`.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { TK_ANDAND, TK_BANG, TK_EQ, TK_EQEQ, TK_NEQ } from "../parse/tokens";
import {
  AstNode,
  DECL_FLAG_UNION_OVERLAY,
  NodeKind,
  appendChild,
  makeBlock,
  makeBool,
  makeCall,
  makeField,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLetView,
  makeMember,
  makeParam,
  makeProp,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { findConcreteDecl, findConcreteMethodDecl, fnScopePrewarm, inferExprTypeNodeRef, monoIdxBuild, monoIdxClear } from "./monomorph";

class UnionMember {
  key: String;
  typeNode: AstNode;
  tag: i32;
  next: UnionMember?;
}

class UnionSpec {
  name: String;
  members: UnionMember?;
  memberCount: i32;
  next: UnionSpec?;
}

class WidenHelperSpec {
  name: String;
  srcSpec: UnionSpec;
  dstSpec: UnionSpec;
  excludedMask: i32;
  next: WidenHelperSpec?;
}

class NarrowedUnionVar {
  name: String;
  spec: UnionSpec;
  excludedMask: i32;
  isNullable: bool;
  disabled: bool;
  next: NarrowedUnionVar?;
}

class NonNullVar {
  name: String;
  next: NonNullVar?;
}

export function isUnionTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  return ty.hasName(String.fromCString("__union" as usize));
}

function compareStringViews(a: String, b: String): i32 {
  let aLen = a.len as i32;
  let bLen = b.len as i32;
  let minLen = aLen if aLen < bLen else bLen;
  let i = 0;
  while (i < minLen) {
    unsafe { let ca = a.data[i] as i32;
    let cb = b.data[i] as i32;
    if (ca < cb) return -1;
    if (ca > cb) return 1; }
    i += 1;
  }
  if (aLen < bLen) return -1;
  if (aLen > bLen) return 1;
  return 0;
}

function cloneTypeAst(ty: AstNode?): AstNode? {
  if (ty == null) return null;
  let cn = newNode(ty.kind, ty.line, ty.col);
  cn.namePtr = ty.namePtr;
  cn.nameLen = ty.nameLen;
  cn.op = ty.op;
  cn.intVal = ty.intVal;
  cn.intVal64 = ty.intVal64;
  cn.extPtr = ty.extPtr;
  cn.extLen = ty.extLen;
  let ch = ty.firstChild;
  while (ch != null) {
    appendChild(cn, cloneTypeAst(ch));
    ch = ch.next;
  }
  if (ty.right != null) cn.right = cloneTypeAst(ty.right);
  return cn;
}

function writeMangledType(buf: ByteBuffer, ty: AstNode?): void {
  if (ty == null) {
    buf.writeString("void" as u8*);
    return;
  }
  if (isUnionTypeNode(ty)) {
    let cname = canonicalUnionStructName(ty);
    buf.writeView(cname);
    return;
  }
  if (ty.kind == NodeKind.Int) {
    buf.writeDecimalI32(ty.intVal);
    return;
  }
  buf.writeView(ty.nameView());
  let ch = ty.firstChild;
  while (ch != null) {
    buf.writeString("__" as u8*);
    writeMangledType(buf, ch);
    ch = ch.next;
  }
  if (ty.right != null) {
    buf.writeString("_r_" as u8*);
    writeMangledType(buf, ty.right);
  }
}

export function mangleTypeKey(ty: AstNode?): String {
  let b = new ByteBuffer(32);
  writeMangledType(b, ty);
  return b.toView();
}

function insertSortedUniqueMember(head: UnionMember?, key: String, ty: AstNode): UnionMember {
  let cur = head;
  let prev: UnionMember? = null;
  while (cur != null) {
    let cmp = compareStringViews(key, cur.key);
    if (cmp == 0) {
      return head if head != null else cur;
    }
    if (cmp < 0) break;
    prev = cur;
    cur = cur.next;
  }
  let item = UnionMember { key: key, typeNode: ty, tag: 0, next: cur };
  if (prev == null) return item;
  prev.next = item;
  return head if head != null else item;
}

function collectUnionMembersInto(ty: AstNode?, head: UnionMember?): UnionMember? {
  if (ty == null) return head;
  if (isUnionTypeNode(ty)) {
    let acc = head;
    let ch = ty.firstChild;
    while (ch != null) {
      acc = collectUnionMembersInto(ch, acc);
      ch = ch.next;
    }
    return acc;
  }
  let key = mangleTypeKey(ty);
  return insertSortedUniqueMember(head, key, ty);
}

function assignUnionMemberTags(head: UnionMember?): i32 {
  let cur = head;
  let idx = 0;
  while (cur != null) {
    cur.tag = idx;
    idx += 1;
    cur = cur.next;
  }
  return idx;
}

function buildUnionNameFromMembers(members: UnionMember?): String {
  let b = new ByteBuffer(48);
  b.writeString("__Union" as u8*);
  let cur = members;
  while (cur != null) {
    b.writeString("__" as u8*);
    b.writeView(cur.key);
    cur = cur.next;
  }
  return b.toView();
}

export function canonicalUnionStructName(ty: AstNode): String {
  let members = collectUnionMembersInto(ty, null);
  let count = assignUnionMemberTags(members);
  if (count == 1 && members != null) {
    return members.key;
  }
  return buildUnionNameFromMembers(members);
}

// Check if `calleeErr` is assignable to `callerErr` (identical, member of union, or subset union).
export function isErrorTypeCompatible(calleeErr: AstNode?, callerErr: AstNode?): bool {
  if (calleeErr == null || callerErr == null) return true;
  let calleeMembers = collectUnionMembersInto(calleeErr, null);
  let callerMembers = collectUnionMembersInto(callerErr, null);
  let cm = calleeMembers;
  while (cm != null) {
    let found = false;
    let pm = callerMembers;
    while (pm != null) {
      if (cm.key.equals(pm.key)) {
        found = true;
        break;
      }
      pm = pm.next;
    }
    if (!found) return false;
    cm = cm.next;
  }
  return true;
}

function makeVariantFieldName(tag: i32): String {
  let b = new ByteBuffer(12);
  b.writeString("_v" as u8*);
  b.writeDecimalI32(tag);
  b.writeString("_0" as u8*);
  return b.toView();
}

function makeWidenFnName(srcName: String, dstName: String): String {
  let b = new ByteBuffer(srcName.len + dstName.len + 20);
  b.writeString("__union_widen__" as u8*);
  b.writeView(srcName);
  b.writeString("__" as u8*);
  b.writeView(dstName);
  return b.toView();
}

function makeUnionLit(uName: String, tag: i32, expr: AstNode, line: i32, col: i32): AstNode {
  let rec = newNode(NodeKind.RecordLit, line, col);
  rec.left = makeIdentView(uName, line, col);
  appendChild(rec, makeProp("tag" as usize, 3, makeInt(tag, line, col), line, col));
  let fName = makeVariantFieldName(tag);
  expr.next = null;
  appendChild(rec, makeProp(fName.data as usize, fName.len as i32, expr, line, col));
  return rec;
}

function isIntPrimKey(key: String): bool {
  return (
    key.equals(String.fromCString("i8" as usize)) ||
    key.equals(String.fromCString("u8" as usize)) ||
    key.equals(String.fromCString("i16" as usize)) ||
    key.equals(String.fromCString("u16" as usize)) ||
    key.equals(String.fromCString("i32" as usize)) ||
    key.equals(String.fromCString("u32" as usize)) ||
    key.equals(String.fromCString("i64" as usize)) ||
    key.equals(String.fromCString("u64" as usize)) ||
    key.equals(String.fromCString("isize" as usize)) ||
    key.equals(String.fromCString("usize" as usize))
  );
}

function joinWithUnderscore(a: String, b: String): String {
  let buf = new ByteBuffer(a.len + 1 + b.len);
  buf.writeView(a);
  buf.writeByte('_' as u8);
  buf.writeView(b);
  return buf.toView();
}

function isIfTestingVarIs(stmt: AstNode?, varName: String): bool {
  if (stmt == null) return false;
  let target = stmt;
  if (target.kind == NodeKind.Block) {
    let fc = target.firstChild;
    if (fc == null) return false;
    target = fc;
  }
  if (target.kind != NodeKind.If) return false;
  let cond = target.left;
  if (cond == null) return false;
  if (cond.kind == NodeKind.Unary && cond.op == TK_BANG) cond = cond.left;
  if (cond == null || cond.kind != NodeKind.Is) return false;
  let l = cond.left;
  return l != null && l.kind == NodeKind.Ident && l.hasName(varName);
}

function stmtDirectAssignsVar(node: AstNode?, varName: String, depth: i32): bool {
  if (node == null || depth > 96) return false;
  let k = node.kind;
  if (k == NodeKind.TypeNamed) return false;
  if (k == NodeKind.Assign) {
    let al = node.left;
    if (node.op == TK_EQ && al != null && al.kind == NodeKind.Ident && al.hasName(varName)) {
      return true;
    }
    return stmtDirectAssignsVar(node.left, varName, depth + 1) || stmtDirectAssignsVar(node.right, varName, depth + 1);
  }
  if (k == NodeKind.Block) {
    let cur = node.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Let) {
        if (stmtDirectAssignsVar(cur.right, varName, depth + 1)) return true;
        if (cur.hasName(varName)) return false;
      } else if (stmtDirectAssignsVar(cur, varName, depth + 1)) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }
  if (k == NodeKind.Lambda) {
    let p = node.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && p.hasName(varName)) return false;
      p = p.next;
    }
    return stmtDirectAssignsVar(node.right, varName, depth + 1);
  }
  if (k == NodeKind.For) {
    let ex = node.extra;
    if (ex != null) {
      if (ex.kind == NodeKind.Let) {
        if (stmtDirectAssignsVar(ex.right, varName, depth + 1)) return true;
        if (ex.hasName(varName)) return false;
      } else if (stmtDirectAssignsVar(ex, varName, depth + 1)) {
        return true;
      }
    }
    if (stmtDirectAssignsVar(node.left, varName, depth + 1)) return true;
    if (stmtDirectAssignsVar(node.right, varName, depth + 1)) return true;
    return stmtDirectAssignsVar(node.firstChild, varName, depth + 1);
  }
  if (stmtDirectAssignsVar(node.left, varName, depth + 1)) return true;
  if (stmtDirectAssignsVar(node.right, varName, depth + 1)) return true;
  if ((k == NodeKind.If || k == NodeKind.Ternary) && stmtDirectAssignsVar(node.extra, varName, depth + 1)) return true;
  let ch = node.firstChild;
  while (ch != null) {
    if (stmtDirectAssignsVar(ch, varName, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

// Rewrite reads of `varName` into `varName._v<tag>_0` inside a narrowed branch.
// Stops rewriting within a block if `varName` is shadowed by `let varName` or directly reassigned (`varName = ...`).
function substNarrowedExpr(expr: AstNode?, varName: String, fieldName: String, depth: i32): AstNode? {
  if (expr == null || depth > 96) return expr;
  let e = expr;
  let k = e.kind;
  if (k == NodeKind.Ident) {
    if (e.hasName(varName)) {
      return makeMember(makeIdentView(varName, e.line, e.col), fieldName.data as usize, fieldName.len as i32, e.line, e.col);
    }
    return e;
  }
  if (k == NodeKind.Assign) {
    if (e.right != null) e.right = substNarrowedExpr(e.right, varName, fieldName, depth + 1);
    let el = e.left;
    // If LHS is `varName.field = ...`, `varName[i] = ...`, or compound `varName += ...`,
    // rewrite `varName` inside LHS; if LHS is direct `varName = ...`, do not rewrite LHS.
    if (el != null && !(e.op == TK_EQ && el.kind == NodeKind.Ident && el.hasName(varName))) {
      e.left = substNarrowedExpr(el, varName, fieldName, depth + 1);
    }
    return e;
  }
  if (k == NodeKind.Block) {
    substNarrowedBlock(e, varName, fieldName, depth + 1);
    return e;
  }
  if (k == NodeKind.Lambda) {
    // Skip if lambda param shadows `varName`.
    let p = e.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && p.hasName(varName)) return e;
      p = p.next;
    }
    if (e.right != null) e.right = substNarrowedStmt(e.right, varName, fieldName, depth + 1);
    return e;
  }
  if (e.left != null) e.left = substNarrowedExpr(e.left, varName, fieldName, depth + 1);
  if (e.right != null) e.right = substNarrowedExpr(e.right, varName, fieldName, depth + 1);
  if (k == NodeKind.Ternary && e.extra != null) {
    e.extra = substNarrowedExpr(e.extra, varName, fieldName, depth + 1);
  }
  let prev: AstNode? = null;
  let ch = e.firstChild;
  while (ch != null) {
    let nxt = ch.next;
    ch.next = null;
    let repl = substNarrowedExpr(ch, varName, fieldName, depth + 1);
    if (repl != null) {
      repl.next = nxt;
      if (prev == null) e.firstChild = repl;
      else prev.next = repl;
      prev = repl;
    }
    ch = nxt;
  }
  return e;
}

function substNarrowedStmt(stmt: AstNode?, varName: String, fieldName: String, depth: i32): AstNode? {
  if (stmt == null || depth > 96) return stmt;
  let s = stmt;
  let k = s.kind;
  if (k == NodeKind.Block) {
    substNarrowedBlock(s, varName, fieldName, depth + 1);
    return s;
  }
  if (k == NodeKind.Let) {
    if (s.right != null) s.right = substNarrowedExpr(s.right, varName, fieldName, depth + 1);
    return s;
  }
  if (k == NodeKind.Return || k == NodeKind.ExprStmt || k == NodeKind.Throw) {
    if (s.left != null) s.left = substNarrowedExpr(s.left, varName, fieldName, depth + 1);
    return s;
  }
  if (k == NodeKind.If) {
    if (s.left != null) s.left = substNarrowedExpr(s.left, varName, fieldName, depth + 1);
    if (s.right != null) s.right = substNarrowedStmt(s.right, varName, fieldName, depth + 1);
    if (s.extra != null) s.extra = substNarrowedStmt(s.extra, varName, fieldName, depth + 1);
    return s;
  }
  if (k == NodeKind.While) {
    if (stmtDirectAssignsVar(s, varName, 0)) return s;
    if (s.left != null) s.left = substNarrowedExpr(s.left, varName, fieldName, depth + 1);
    if (s.right != null) s.right = substNarrowedStmt(s.right, varName, fieldName, depth + 1);
    return s;
  }
  if (k == NodeKind.For) {
    if (stmtDirectAssignsVar(s, varName, 0)) return s;
    let shadowed = false;
    let ex = s.extra;
    if (ex != null) {
      s.extra = substNarrowedStmt(ex, varName, fieldName, depth + 1);
      if (ex.kind == NodeKind.Let && ex.hasName(varName)) shadowed = true;
    }
    if (!shadowed) {
      if (s.left != null) s.left = substNarrowedExpr(s.left, varName, fieldName, depth + 1);
      if (s.right != null) s.right = substNarrowedExpr(s.right, varName, fieldName, depth + 1);
      if (s.firstChild != null) s.firstChild = substNarrowedStmt(s.firstChild, varName, fieldName, depth + 1);
    }
    return s;
  }
  if (k == NodeKind.Defer) {
    if (s.left != null) s.left = substNarrowedStmt(s.left, varName, fieldName, depth + 1);
    return s;
  }
  if (k == NodeKind.DeleteStmt) {
    if (s.left != null) s.left = substNarrowedExpr(s.left, varName, fieldName, depth + 1);
    return s;
  }
  return substNarrowedExpr(s, varName, fieldName, depth + 1);
}

function substNarrowedBlock(blk: AstNode, varName: String, fieldName: String, depth: i32): void {
  let prev: AstNode? = null;
  let cur = blk.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    cur.next = null;
    let isShadow = cur.kind == NodeKind.Let && cur.hasName(varName);
    let isDirectReassign = stmtDirectAssignsVar(cur, varName, 0);
    let repl = substNarrowedStmt(cur, varName, fieldName, depth + 1);
    if (repl != null) {
      repl.next = nxt;
      if (prev == null) blk.firstChild = repl;
      else prev.next = repl;
      prev = repl;
    }
    if (isShadow || isDirectReassign) {
      // Stop substituting `varName` for the remainder of this block.
      return;
    }
    cur = nxt;
  }
}

class UnionsPass {
  private prog: AstNode;
  private unions: UnionSpec?;
  private widenHead: WidenHelperSpec?;
  private widenTail: WidenHelperSpec?;
  private tmpCounter: i32;
  private curFn: AstNode?;
  private nonNullVars: NonNullVar?;
  private narrowedVars: NarrowedUnionVar?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.unions = null;
    this.widenHead = null;
    this.widenTail = null;
    this.tmpCounter = 0;
    this.curFn = null;
    this.nonNullVars = null;
    this.narrowedVars = null;
  }

  private findNarrowedVar(name: String): NarrowedUnionVar? {
    let cur = this.narrowedVars;
    while (cur != null) {
      if (cur.name.equals(name)) {
        if (cur.disabled) return null;
        return cur;
      }
      cur = cur.next;
    }
    return null;
  }

  private getEffectiveExcludedMask(name: String, spec: UnionSpec): i32 {
    let nv = this.findNarrowedVar(name);
    if (nv != null && nv.spec.name.equals(spec.name)) return nv.excludedMask;
    return 0;
  }

  private getEffectiveIsNullable(name: String, baseNullable: bool): bool {
    return baseNullable && !this.isKnownNonNull(name);
  }

  private allTagsMask(spec: UnionSpec): i32 {
    if (spec.memberCount <= 0 || spec.memberCount >= 31) return 0;
    return (1 << spec.memberCount) - 1;
  }

  private countRemainingTags(spec: UnionSpec, excludedMask: i32): i32 {
    let rem = 0;
    let m = spec.members;
    while (m != null) {
      if (m.tag < 31 && (excludedMask & (1 << m.tag)) == 0) rem += 1;
      m = m.next;
    }
    return rem;
  }

  private getSingleRemainingTag(spec: UnionSpec, excludedMask: i32): i32 {
    if (spec.memberCount >= 31) return -1;
    let found = -1;
    let m = spec.members;
    while (m != null) {
      if ((excludedMask & (1 << m.tag)) == 0) {
        if (found >= 0) return -1;
        found = m.tag;
      }
      m = m.next;
    }
    return found;
  }

  private isNarrowedSubsetOf(spec: UnionSpec, excludedMask: i32, dstSpec: UnionSpec): bool {
    let m = spec.members;
    while (m != null) {
      if (m.tag < 31 && (excludedMask & (1 << m.tag)) == 0) {
        if (this.findMemberTag(dstSpec, m.key) < 0) return false;
      }
      m = m.next;
    }
    return true;
  }

  private isKnownNonNull(name: String): bool {
    let cur = this.nonNullVars;
    while (cur != null) {
      if (cur.name.equals(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private stmtAlwaysExits(stmt: AstNode?, depth: i32): bool {
    if (stmt == null || depth > 32) return false;
    let k = stmt.kind;
    if (k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.Break || k == NodeKind.Continue) return true;
    if (k == NodeKind.Block) {
      let cur = stmt.firstChild;
      while (cur != null) {
        if (this.stmtAlwaysExits(cur, depth + 1)) return true;
        cur = cur.next;
      }
    }
    return false;
  }

  private nullGuardVarName(cond: AstNode?, wantEqNull: bool): String {
    if (cond == null || cond.kind != NodeKind.Binary) return String.new(0, 0);
    let expectedOp = TK_EQEQ if wantEqNull else TK_NEQ;
    if (cond.op != expectedOp) return String.new(0, 0);
    let l = cond.left;
    let r = cond.right;
    if (l != null && r != null) {
      if (l.kind == NodeKind.Ident && r.kind == NodeKind.Null) return l.nameView();
      if (r.kind == NodeKind.Ident && l.kind == NodeKind.Null) return r.nameView();
    }
    return String.new(0, 0);
  }

  private freshTmpName(): String {
    let b = new ByteBuffer(20);
    b.writeString("__u_tmp" as u8*);
    b.writeDecimalI32(this.tmpCounter);
    this.tmpCounter += 1;
    return b.toView();
  }

  private findUnionByName(name: String): UnionSpec? {
    let cur = this.unions;
    while (cur != null) {
      if (cur.name.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findUnionForTypeNode(ty: AstNode?): UnionSpec? {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return null;
    return this.findUnionByName(ty.nameView());
  }

  // Unwrap `opt<__Union__...>` to its inner `UnionSpec` when widening into a nullable union.
  private findTargetUnionForTypeNode(ty: AstNode?): UnionSpec? {
    if (ty == null || ty.kind != NodeKind.TypeNamed) return null;
    if (ty.firstChild == null) return this.findUnionByName(ty.nameView());
    if (ty.hasName(String.fromCString("opt" as usize)) && ty.firstChild != null) {
      return this.findUnionForTypeNode(ty.firstChild);
    }
    return null;
  }

  private isNullableUnionTypeNode(ty: AstNode?): bool {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild == null) return false;
    if (!ty.hasName(String.fromCString("opt" as usize))) return false;
    return this.findUnionForTypeNode(ty.firstChild) != null;
  }

  private findMemberTag(spec: UnionSpec, key: String): i32 {
    let m = spec.members;
    while (m != null) {
      if (m.key.equals(key)) return m.tag;
      m = m.next;
    }
    return -1;
  }

  private isSubsetUnion(sub: UnionSpec, sup: UnionSpec): bool {
    let m = sub.members;
    while (m != null) {
      if (this.findMemberTag(sup, m.key) < 0) return false;
      m = m.next;
    }
    return true;
  }

  private ensureUnionSpec(ty: AstNode): UnionSpec? {
    // Flatten nested `__union` members before rewriting nested unions inside compound member types.
    let members = collectUnionMembersInto(ty, null);
    let cm = members;
    while (cm != null) {
      this.rewriteTypeNode(cm.typeNode);
      cm = cm.next;
    }
    let count = assignUnionMemberTags(members);
    if (count <= 1) return null;
    let name = buildUnionNameFromMembers(members);
    let existing = this.findUnionByName(name);
    if (existing != null) return existing;

    let spec = UnionSpec {
      name: name,
      members: members,
      memberCount: count,
      next: this.unions,
    };
    this.unions = spec;

    // Synthesize tagged value struct: `tag: i32`, `_v0_0: M0`, `_v1_0: M1`, ...
    let line = ty.line;
    let col = ty.col;
    let st = newNode(NodeKind.Struct, line, col);
    st.namePtr = name.data as usize;
    st.nameLen = name.len as i32;
    appendChild(st, makeField("tag" as usize, 3, makeType("i32" as usize, 3, line, col), line, col));
    let m = members;
    while (m != null) {
      let fnm = makeVariantFieldName(m.tag);
      appendChild(st, makeField(fnm.data as usize, fnm.len as i32, cloneTypeAst(m.typeNode), line, col));
      m = m.next;
    }
    appendChild(this.prog, st);
    return spec;
  }

  private makeNarrowWidenFnName(srcName: String, dstName: String, excludedMask: i32): String {
    let b = new ByteBuffer(srcName.len + dstName.len + 32);
    b.writeString("__union_widen__" as u8*);
    b.writeView(srcName);
    b.writeString("__" as u8*);
    b.writeView(dstName);
    if (excludedMask != 0) {
      b.writeString("_m" as u8*);
      b.writeDecimalI32(excludedMask);
    }
    return b.toView();
  }

  private ensureWidenHelper(srcSpec: UnionSpec, dstSpec: UnionSpec, excludedMask: i32): String {
    let name = this.makeNarrowWidenFnName(srcSpec.name, dstSpec.name, excludedMask);
    let cur = this.widenHead;
    while (cur != null) {
      if (cur.name.equals(name)) return name;
      cur = cur.next;
    }
    let entry = WidenHelperSpec {
      name: name,
      srcSpec: srcSpec,
      dstSpec: dstSpec,
      excludedMask: excludedMask,
      next: null,
    };
    let wt = this.widenTail;
    if (wt == null) {
      this.widenHead = entry;
      this.widenTail = entry;
    } else {
      wt.next = entry;
      this.widenTail = entry;
    }
    return name;
  }

  private emitWidenHelper(spec: WidenHelperSpec): void {
    let fn = newNode(NodeKind.Fn, 1, 1);
    fn.namePtr = spec.name.data as usize;
    fn.nameLen = spec.name.len as i32;
    appendChild(fn, makeParam("src" as usize, 3, makeTypeView(spec.srcSpec.name, 1, 1), 1, 1));
    fn.extra = makeTypeView(spec.dstSpec.name, 1, 1);

    let blk = makeBlock(1, 1);
    let lastActive: UnionMember? = null;
    let scan = spec.srcSpec.members;
    while (scan != null) {
      if (spec.excludedMask == 0 || (scan.tag < 31 && (spec.excludedMask & (1 << scan.tag)) == 0)) {
        lastActive = scan;
      }
      scan = scan.next;
    }
    let m = spec.srcSpec.members;
    while (m != null) {
      let nxt = m.next;
      if (spec.excludedMask != 0 && m.tag < 31 && (spec.excludedMask & (1 << m.tag)) != 0) {
        m = nxt;
        continue;
      }
      let dstTag = this.findMemberTag(spec.dstSpec, m.key);
      if (dstTag < 0) {
        m = nxt;
        continue;
      }
      let srcField = makeVariantFieldName(m.tag);
      let srcVal = makeMember(makeIdent("src" as usize, 3, 1, 1), srcField.data as usize, srcField.len as i32, 1, 1);
      let dstLit = makeUnionLit(spec.dstSpec.name, dstTag, srcVal, 1, 1);
      let ret = newNode(NodeKind.Return, 1, 1);
      ret.left = dstLit;
      if (m != lastActive) {
        let cond = newNode(NodeKind.Binary, 1, 1);
        cond.op = TK_EQEQ;
        cond.left = makeMember(makeIdent("src" as usize, 3, 1, 1), "tag" as usize, 3, 1, 1);
        cond.right = makeInt(m.tag, 1, 1);
        let thenBlk = makeBlock(1, 1);
        appendChild(thenBlk, ret);
        let ifN = newNode(NodeKind.If, 1, 1);
        ifN.left = cond;
        ifN.right = thenBlk;
        appendChild(blk, ifN);
      } else {
        appendChild(blk, ret);
      }
      m = nxt;
    }
    fn.right = blk;
    appendChild(this.prog, fn);
  }

  private rewriteTypeNode(ty: AstNode?): void {
    if (ty == null || ty.kind != NodeKind.TypeNamed) return;
    if (isUnionTypeNode(ty)) {
      let spec = this.ensureUnionSpec(ty);
      if (spec != null) {
        ty.namePtr = spec.name.data as usize;
        ty.nameLen = spec.name.len as i32;
        ty.firstChild = null;
        ty.right = null;
      } else {
        // Degenerate 1-member union (e.g. `i32 | i32`): collapse to the single member.
        let members = collectUnionMembersInto(ty, null);
        if (members != null) {
          let only = members.typeNode;
          ty.namePtr = only.namePtr;
          ty.nameLen = only.nameLen;
          ty.op = only.op;
          ty.extPtr = only.extPtr;
          ty.extLen = only.extLen;
          ty.firstChild = only.firstChild;
          ty.right = only.right;
        }
      }
      return;
    }
    let ch = ty.firstChild;
    while (ch != null) {
      this.rewriteTypeNode(ch);
      ch = ch.next;
    }
    if (ty.right != null) this.rewriteTypeNode(ty.right);
  }

  private rewriteTypesInNode(node: AstNode?, depth: i32): void {
    let cur = node;
    while (cur != null && depth < 128) {
      let n = cur;
      let k = n.kind;
      if (k == NodeKind.TypeNamed) {
        this.rewriteTypeNode(n);
      } else {
        if (n.typeNode != null) this.rewriteTypeNode(n.typeNode);
        if (k == NodeKind.Fn) {
          if (n.extra != null) this.rewriteTypeNode(n.extra);
          if (n.throwsType != null) this.rewriteTypeNode(n.throwsType);
          this.rewriteTypesInNode(n.firstChild, depth + 1);
          if (n.right != null) this.rewriteTypesInNode(n.right, depth + 1);
        } else if (k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Trait) {
          if (n.right != null && n.right.kind == NodeKind.TypeNamed) this.rewriteTypeNode(n.right);
          this.rewriteTypesInNode(n.firstChild, depth + 1);
        } else if (k == NodeKind.GlobalLet) {
          if (n.right != null) this.rewriteTypesInNode(n.right, depth + 1);
        } else {
          if (n.left != null) this.rewriteTypesInNode(n.left, depth + 1);
          if (n.right != null) this.rewriteTypesInNode(n.right, depth + 1);
          if (n.extra != null) this.rewriteTypesInNode(n.extra, depth + 1);
          if (n.firstChild != null) this.rewriteTypesInNode(n.firstChild, depth + 1);
        }
      }
      cur = n.next;
    }
  }

  private widenExprIfNeeded(expr: AstNode?, expectedTy: AstNode?): AstNode? {
    if (expr == null || expectedTy == null) return expr;
    if (expr.kind == NodeKind.Null) return expr;
    let dstSpec = this.findTargetUnionForTypeNode(expectedTy);
    if (dstSpec == null) return expr;

    // Push expected union type into ternary branches (`a if cond else b`).
    if (expr.kind == NodeKind.Ternary) {
      if (expr.right != null) expr.right = this.widenExprIfNeeded(expr.right, expectedTy);
      if (expr.extra != null) expr.extra = this.widenExprIfNeeded(expr.extra, expectedTy);
      return expr;
    }

    let exprTy = inferExprTypeNodeRef(this.prog, this.curFn, expr, 0);
    if (exprTy == null) return expr;

    let exprKey = mangleTypeKey(exprTy);
    // Already the exact target union type!
    if (exprKey.equals(dstSpec.name)) return expr;

    // Case 1: `exprTy` is a direct member of `dstSpec`.
    let tag = this.findMemberTag(dstSpec, exprKey);
    if (tag >= 0) {
      return makeUnionLit(dstSpec.name, tag, expr, expr.line, expr.col);
    }

    // Case 2: `exprTy` is a subset union of `dstSpec`.
    let srcSpec = this.findUnionForTypeNode(exprTy);
    if (srcSpec != null && this.isSubsetUnion(srcSpec, dstSpec)) {
      let fnName = this.ensureWidenHelper(srcSpec, dstSpec, 0);
      let call = makeCall(makeIdentView(fnName, expr.line, expr.col), expr.line, expr.col);
      expr.next = null;
      appendChild(call, expr);
      return call;
    }

    // Case 2b: `expr` is an identifier narrowed to a complement subset of `dstSpec`.
    if (srcSpec != null && expr.kind == NodeKind.Ident) {
      let nv = this.findNarrowedVar(expr.nameView());
      if (
        nv != null &&
        nv.spec.name.equals(srcSpec.name) &&
        !this.getEffectiveIsNullable(nv.name, nv.isNullable) &&
        nv.excludedMask != 0 &&
        this.isNarrowedSubsetOf(nv.spec, nv.excludedMask, dstSpec)
      ) {
        let fnName = this.ensureWidenHelper(srcSpec, dstSpec, nv.excludedMask);
        let call = makeCall(makeIdentView(fnName, expr.line, expr.col), expr.line, expr.col);
        expr.next = null;
        appendChild(call, expr);
        return call;
      }
    }

    // Case 3: Integer literal matching a unique non-i32 integer member (e.g. `42` into `i64 | String`).
    if (expr.kind == NodeKind.Int) {
      let intTag = -1;
      let intCount = 0;
      let intTy: AstNode? = null;
      let m = dstSpec.members;
      while (m != null) {
        if (isIntPrimKey(m.key)) {
          intTag = m.tag;
          intTy = m.typeNode;
          intCount += 1;
        }
        m = m.next;
      }
      if (intCount == 1 && intTag >= 0 && intTy != null) {
        let castN = newNode(NodeKind.Cast, expr.line, expr.col);
        castN.left = expr;
        castN.typeNode = cloneTypeAst(intTy);
        return makeUnionLit(dstSpec.name, intTag, castN, expr.line, expr.col);
      }
    }

    return expr;
  }

  private findCallCalleeFn(call: AstNode): AstNode? {
    let callee = call.left;
    if (callee == null) return null;
    if (callee.kind == NodeKind.Ident) {
      return findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
    }
    if (callee.kind == NodeKind.Member && callee.left != null) {
      let recv = callee.left;
      if (recv.kind == NodeKind.Ident) {
        let sFn = findConcreteMethodDecl(this.prog, recv.nameView(), callee.nameView());
        if (sFn != null) return sFn;
      }
      let recvTy = inferExprTypeNodeRef(this.prog, this.curFn, recv, 0);
      if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
        let baseTy: AstNode? = recvTy;
        if (
          recvTy.firstChild != null &&
          (recvTy.hasName(String.fromCString("ptr" as usize)) ||
            recvTy.hasName(String.fromCString("opt" as usize)))
        ) {
          baseTy = recvTy.firstChild;
        }
        if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null) {
          return findConcreteMethodDecl(this.prog, baseTy.nameView(), callee.nameView());
        }
      }
    }
    return null;
  }

  private detectIsGuard(cond: AstNode?): AstNode? {
    if (cond == null) return null;
    let c: AstNode? = cond;
    if (c != null && c.kind == NodeKind.Unary && c.op == TK_BANG) c = c.left;
    if (c != null && c.kind == NodeKind.Is && c.left != null && c.left.kind == NodeKind.Ident && c.typeNode != null) {
      return c;
    }
    return null;
  }

  private isNegatedIsGuard(cond: AstNode?): bool {
    return cond != null && cond.kind == NodeKind.Unary && cond.op == TK_BANG;
  }

  private disableNarrowedVarsAssignedIn(node: AstNode?): void {
    let nv = this.narrowedVars;
    while (nv != null) {
      if (!nv.disabled && stmtDirectAssignsVar(node, nv.name, 0)) {
        this.narrowedVars = NarrowedUnionVar {
          name: nv.name,
          spec: nv.spec,
          excludedMask: 0,
          isNullable: nv.isNullable,
          disabled: true,
          next: this.narrowedVars,
        };
      }
      nv = nv.next;
    }
  }

  private lowerExpr(expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > 128) return expr;
    let e = expr;
    let k = e.kind;

    if (k == NodeKind.Block) {
      this.lowerBlock(e, depth + 1);
      return e;
    }

    if (k == NodeKind.Ident) {
      let nv = this.findNarrowedVar(e.nameView());
      if (nv != null && !this.getEffectiveIsNullable(nv.name, nv.isNullable)) {
        let sTag = this.getSingleRemainingTag(nv.spec, nv.excludedMask);
        if (sTag >= 0) {
          let fName = makeVariantFieldName(sTag);
          return makeMember(makeIdentView(nv.name, e.line, e.col), fName.data as usize, fName.len as i32, e.line, e.col);
        }
      }
      return e;
    }

    if (k == NodeKind.Lambda) {
      let savedNarrow = this.narrowedVars;
      let p = e.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param) {
          let nv = this.findNarrowedVar(p.nameView());
          if (nv != null) {
            this.narrowedVars = NarrowedUnionVar {
              name: nv.name,
              spec: nv.spec,
              excludedMask: 0,
              isNullable: nv.isNullable,
              disabled: true,
              next: this.narrowedVars,
            };
          }
        }
        p = p.next;
      }
      if (e.right != null) e.right = this.lowerStmt(e.right, depth + 1);
      this.narrowedVars = savedNarrow;
      return e;
    }

    // Recurse into sub-expressions first, preserving `e.left` when it is a type/callee/discriminant/assign target.
    let skipLeft = false;
    if (k == NodeKind.RecordLit) skipLeft = true;
    else if (k == NodeKind.Call && e.left != null && e.left.kind == NodeKind.Ident) skipLeft = true;
    else if (k == NodeKind.Is && e.left != null && e.left.kind == NodeKind.Ident) skipLeft = true;
    else if (k == NodeKind.Cast && (e.op & 1) != 0 && e.left != null && e.left.kind == NodeKind.Ident) skipLeft = true;
    else if (k == NodeKind.Assign && e.op == TK_EQ && e.left != null && e.left.kind == NodeKind.Ident) skipLeft = true;

    if (k == NodeKind.Assign) {
      // Lower RHS before LHS so `u = makeNext(u.a)` sees the narrowed `u` on the RHS.
      if (e.right != null) e.right = this.lowerExpr(e.right, depth + 1);
      if (!skipLeft && e.left != null) e.left = this.lowerExpr(e.left, depth + 1);
    } else {
      if (!skipLeft && e.left != null) e.left = this.lowerExpr(e.left, depth + 1);
      if (e.right != null) e.right = this.lowerExpr(e.right, depth + 1);
    }
    if (k == NodeKind.Ternary && e.extra != null) {
      e.extra = this.lowerExpr(e.extra, depth + 1);
    }
    let prev: AstNode? = null;
    let ch = e.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      ch.next = null;
      let repl = this.lowerExpr(ch, depth + 1);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) e.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      }
      ch = nxt;
    }

    // 1. Lower `expr is T` when `expr` has union (or nullable union) type.
    if (k == NodeKind.Is && e.left != null && e.typeNode != null) {
      let lhsTy = inferExprTypeNodeRef(this.prog, this.curFn, e.left, 0);
      let uSpec = this.findTargetUnionForTypeNode(lhsTy);
      if (uSpec != null) {
        let isNullable = this.isNullableUnionTypeNode(lhsTy);
        let targetKey = mangleTypeKey(e.typeNode);
        let tag = this.findMemberTag(uSpec, targetKey);
        if (tag >= 0) {
          let line = e.line;
          let col = e.col;
          let lhs = e.left;
          if (isNullable && lhs != null) {
            if (lhs.kind == NodeKind.Ident) {
              let uName = lhs.nameView();
              let notNull = newNode(NodeKind.Binary, line, col);
              notNull.op = TK_NEQ;
              notNull.left = makeIdentView(uName, line, col);
              notNull.right = newNode(NodeKind.Null, line, col);
              let tagEq = newNode(NodeKind.Binary, line, col);
              tagEq.op = TK_EQEQ;
              tagEq.left = makeMember(makeIdentView(uName, line, col), "tag" as usize, 3, line, col);
              tagEq.right = makeInt(tag, line, col);
              e.kind = NodeKind.Binary;
              e.op = TK_ANDAND;
              e.left = notNull;
              e.right = tagEq;
              e.typeNode = null;
            } else {
              let tmp = this.freshTmpName();
              let blk = makeBlock(line, col);
              appendChild(blk, makeLetView(tmp, lhs, line, col));
              let notNull = newNode(NodeKind.Binary, line, col);
              notNull.op = TK_NEQ;
              notNull.left = makeIdentView(tmp, line, col);
              notNull.right = newNode(NodeKind.Null, line, col);
              let tagEq = newNode(NodeKind.Binary, line, col);
              tagEq.op = TK_EQEQ;
              tagEq.left = makeMember(makeIdentView(tmp, line, col), "tag" as usize, 3, line, col);
              tagEq.right = makeInt(tag, line, col);
              let andN = newNode(NodeKind.Binary, line, col);
              andN.op = TK_ANDAND;
              andN.left = notNull;
              andN.right = tagEq;
              appendChild(blk, andN);
              return blk;
            }
          } else {
            e.kind = NodeKind.Binary;
            e.op = TK_EQEQ;
            e.left = makeMember(e.left, "tag" as usize, 3, line, col);
            e.right = makeInt(tag, line, col);
            e.typeNode = null;
          }
        } else {
          e.kind = NodeKind.Bool;
          e.op = 0;
          e.intVal = 0;
          e.left = null;
          e.right = null;
          e.typeNode = null;
        }
        return e;
      }
    }

    // 2. Lower `expr as? T` when `expr` has union (or nullable union) type.
    if (k == NodeKind.Cast && (e.op & 1) != 0 && e.left != null && e.typeNode != null) {
      let lhsTy = inferExprTypeNodeRef(this.prog, this.curFn, e.left, 0);
      let uSpec = this.findTargetUnionForTypeNode(lhsTy);
      if (uSpec != null) {
        let isNullable = this.isNullableUnionTypeNode(lhsTy);
        let targetKey = mangleTypeKey(e.typeNode);
        let tag = this.findMemberTag(uSpec, targetKey);
        let line = e.line;
        let col = e.col;
        if (tag < 0) {
          e.kind = NodeKind.Null;
          e.op = 0;
          e.left = null;
          e.typeNode = null;
          return e;
        }
        let fName = makeVariantFieldName(tag);
        let lhs = e.left;
        if (lhs != null && lhs.kind == NodeKind.Ident) {
          let uName = lhs.nameView();
          let tagEq = newNode(NodeKind.Binary, line, col);
          tagEq.op = TK_EQEQ;
          tagEq.left = makeMember(makeIdentView(uName, line, col), "tag" as usize, 3, line, col);
          tagEq.right = makeInt(tag, line, col);
          let cond: AstNode = tagEq;
          if (isNullable) {
            let notNull = newNode(NodeKind.Binary, line, col);
            notNull.op = TK_NEQ;
            notNull.left = makeIdentView(uName, line, col);
            notNull.right = newNode(NodeKind.Null, line, col);
            let andN = newNode(NodeKind.Binary, line, col);
            andN.op = TK_ANDAND;
            andN.left = notNull;
            andN.right = tagEq;
            cond = andN;
          }
          e.kind = NodeKind.Ternary;
          e.op = 0;
          e.left = cond;
          e.right = makeMember(makeIdentView(uName, line, col), fName.data as usize, fName.len as i32, line, col);
          e.extra = newNode(NodeKind.Null, line, col);
          e.typeNode = null;
          return e;
        }
        let tmp = this.freshTmpName();
        let blk = makeBlock(line, col);
        appendChild(blk, makeLetView(tmp, lhs, line, col));
        let tagEq = newNode(NodeKind.Binary, line, col);
        tagEq.op = TK_EQEQ;
        tagEq.left = makeMember(makeIdentView(tmp, line, col), "tag" as usize, 3, line, col);
        tagEq.right = makeInt(tag, line, col);
        let cond: AstNode = tagEq;
        if (isNullable) {
          let notNull = newNode(NodeKind.Binary, line, col);
          notNull.op = TK_NEQ;
          notNull.left = makeIdentView(tmp, line, col);
          notNull.right = newNode(NodeKind.Null, line, col);
          let andN = newNode(NodeKind.Binary, line, col);
          andN.op = TK_ANDAND;
          andN.left = notNull;
          andN.right = tagEq;
          cond = andN;
        }
        let tern = newNode(NodeKind.Ternary, line, col);
        tern.left = cond;
        tern.right = makeMember(makeIdentView(tmp, line, col), fName.data as usize, fName.len as i32, line, col);
        tern.extra = newNode(NodeKind.Null, line, col);
        appendChild(blk, tern);
        return blk;
      }
    }

    // 3. Implicit widening in `Assign` RHS.
    if (k == NodeKind.Assign && e.op == TK_EQ && e.left != null && e.right != null) {
      let lhsTy = inferExprTypeNodeRef(this.prog, this.curFn, e.left, 0);
      if (lhsTy != null) {
        e.right = this.widenExprIfNeeded(e.right, lhsTy);
      }
      return e;
    }

    // 4. Implicit widening in `Call` arguments.
    if (k == NodeKind.Call && e.firstChild != null) {
      let fnDecl = this.findCallCalleeFn(e);
      if (fnDecl != null) {
        let param = fnDecl.firstChild;
        // Skip receiver parameter (`this`/`self`) for instance method calls `obj.m(...)`.
        let callee = e.left;
        if (
          callee != null &&
          callee.kind == NodeKind.Member &&
          param != null &&
          param.kind == NodeKind.Param &&
          (param.hasName(String.fromCString("this" as usize)) || param.hasName(String.fromCString("self" as usize)))
        ) {
          param = param.next;
        }
        let aPrev: AstNode? = null;
        let arg: AstNode? = e.firstChild;
        while (arg != null && param != null) {
          let aNext = arg.next;
          if (param.kind == NodeKind.Param && param.typeNode != null) {
            arg.next = null;
            let widened = this.widenExprIfNeeded(arg, param.typeNode);
            if (widened != null) {
              widened.next = aNext;
              if (aPrev == null) e.firstChild = widened;
              else aPrev.next = widened;
              aPrev = widened;
            } else {
              arg.next = aNext;
              aPrev = arg;
            }
          } else {
            aPrev = arg;
          }
          arg = aNext;
          param = param.next;
        }
      }
      return e;
    }

    // 5. Implicit widening in `RecordLit` field values (including `__ErrRet__`!).
    if (k == NodeKind.RecordLit && e.left != null && e.left.kind == NodeKind.Ident) {
      let recName = e.left;
      let decl = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, recName.namePtr, recName.nameLen);
      if (decl != null) {
        let prop = e.firstChild;
        while (prop != null) {
          if (prop.kind == NodeKind.Prop && prop.right != null) {
            let f = decl.firstChild;
            while (f != null) {
              if (f.kind == NodeKind.Field && f.hasName(prop.nameView()) && f.typeNode != null) {
                prop.right = this.widenExprIfNeeded(prop.right, f.typeNode);
                break;
              }
              f = f.next;
            }
          }
          prop = prop.next;
        }
      }
      return e;
    }

    return e;
  }

  private lowerStmt(stmt: AstNode?, depth: i32): AstNode? {
    if (stmt == null || depth > 128) return stmt;
    let s = stmt;
    let k = s.kind;

    if (k == NodeKind.Block) {
      this.lowerBlock(s, depth + 1);
      return s;
    }

    if (k == NodeKind.Let) {
      if (s.right != null) {
        s.right = this.lowerExpr(s.right, depth + 1);
        if (s.typeNode != null) {
          s.right = this.widenExprIfNeeded(s.right, s.typeNode);
        }
      }
      return s;
    }

    if (k == NodeKind.Return) {
      if (s.left != null) {
        s.left = this.lowerExpr(s.left, depth + 1);
        let cf = this.curFn;
        if (cf != null && cf.extra != null) {
          s.left = this.widenExprIfNeeded(s.left, cf.extra);
        }
      }
      return s;
    }

    if (k == NodeKind.ExprStmt || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      if (s.left != null) s.left = this.lowerExpr(s.left, depth + 1);
      return s;
    }

    if (k == NodeKind.If) {
      // Detect `if (u is T)` or `if (!(u is T))` BEFORE lowering `s.left` so we can narrow branches!
      let cond = this.detectIsGuard(s.left);
      let isNeg = this.isNegatedIsGuard(s.left);
      let narrowVar = String.new(0, 0);
      let narrowSpec: UnionSpec? = null;
      let narrowTag = -1;
      let narrowIsNullable = false;
      let nonNullGuardThen = this.nullGuardVarName(s.left, false);
      let nonNullGuardElse = this.nullGuardVarName(s.left, true);
      if (cond != null && cond.left != null && cond.typeNode != null) {
        let condL = cond.left;
        let lhsTy = inferExprTypeNodeRef(this.prog, this.curFn, condL, 0);
        let uSpec = this.findTargetUnionForTypeNode(lhsTy);
        if (uSpec != null) {
          let tag = this.findMemberTag(uSpec, mangleTypeKey(cond.typeNode));
          if (tag >= 0) {
            narrowVar = condL.nameView();
            narrowSpec = uSpec;
            narrowTag = tag;
            narrowIsNullable = this.isNullableUnionTypeNode(lhsTy) && !this.isKnownNonNull(narrowVar);
          }
        }
      }

      if (s.left != null) s.left = this.lowerExpr(s.left, depth + 1);

      let savedNonNull = this.nonNullVars;
      let savedNarrow = this.narrowedVars;

      if (nonNullGuardThen.len > 0) {
        this.nonNullVars = NonNullVar { name: nonNullGuardThen, next: savedNonNull };
      }
      if (narrowSpec != null && narrowTag >= 0 && narrowVar.len > 0 && narrowSpec.memberCount < 31) {
        let prevMask = this.getEffectiveExcludedMask(narrowVar, narrowSpec);
        let allMask = this.allTagsMask(narrowSpec);
        if (!isNeg) {
          // `if (u is T)` -> `then` narrows strictly to `T` (and implies non-null).
          this.nonNullVars = NonNullVar { name: narrowVar, next: this.nonNullVars };
          this.narrowedVars = NarrowedUnionVar {
            name: narrowVar,
            spec: narrowSpec,
            excludedMask: allMask & ~(1 << narrowTag),
            isNullable: false,
            disabled: false,
            next: savedNarrow,
          };
        } else {
          // `if (!(u is T))` -> `then` excludes `T` (keeps nullability if nullable).
          this.narrowedVars = NarrowedUnionVar {
            name: narrowVar,
            spec: narrowSpec,
            excludedMask: prevMask | (1 << narrowTag),
            isNullable: narrowIsNullable,
            disabled: false,
            next: savedNarrow,
          };
        }
      }
      if (s.right != null) s.right = this.lowerStmt(s.right, depth + 1);

      this.nonNullVars = savedNonNull;
      this.narrowedVars = savedNarrow;
      if (nonNullGuardElse.len > 0) {
        this.nonNullVars = NonNullVar { name: nonNullGuardElse, next: savedNonNull };
      }
      if (narrowSpec != null && narrowTag >= 0 && narrowVar.len > 0 && narrowSpec.memberCount < 31) {
        let prevMask = this.getEffectiveExcludedMask(narrowVar, narrowSpec);
        let allMask = this.allTagsMask(narrowSpec);
        if (!isNeg) {
          // `else` of `if (u is T)` -> excludes `T` (keeps nullability if nullable).
          this.narrowedVars = NarrowedUnionVar {
            name: narrowVar,
            spec: narrowSpec,
            excludedMask: prevMask | (1 << narrowTag),
            isNullable: narrowIsNullable,
            disabled: false,
            next: savedNarrow,
          };
        } else {
          // `else` of `if (!(u is T))` -> strictly `T` (and implies non-null).
          this.nonNullVars = NonNullVar { name: narrowVar, next: this.nonNullVars };
          this.narrowedVars = NarrowedUnionVar {
            name: narrowVar,
            spec: narrowSpec,
            excludedMask: allMask & ~(1 << narrowTag),
            isNullable: false,
            disabled: false,
            next: savedNarrow,
          };
        }
      }
      if (s.extra != null) s.extra = this.lowerStmt(s.extra, depth + 1);

      this.nonNullVars = savedNonNull;
      this.narrowedVars = savedNarrow;
      return s;
    }

    if (k == NodeKind.While) {
      let savedNarrow = this.narrowedVars;
      this.disableNarrowedVarsAssignedIn(s);
      if (s.left != null) s.left = this.lowerExpr(s.left, depth + 1);
      if (s.right != null) s.right = this.lowerStmt(s.right, depth + 1);
      this.narrowedVars = savedNarrow;
      return s;
    }

    if (k == NodeKind.For) {
      let savedNarrow = this.narrowedVars;
      this.disableNarrowedVarsAssignedIn(s);
      if (s.extra != null) s.extra = this.lowerStmt(s.extra, depth + 1);
      if (s.left != null) s.left = this.lowerExpr(s.left, depth + 1);
      if (s.right != null) s.right = this.lowerExpr(s.right, depth + 1);
      if (s.firstChild != null) s.firstChild = this.lowerStmt(s.firstChild, depth + 1);
      this.narrowedVars = savedNarrow;
      return s;
    }

    if (k == NodeKind.Defer) {
      if (s.left != null) s.left = this.lowerStmt(s.left, depth + 1);
      return s;
    }

    return this.lowerExpr(s, depth + 1);
  }

  private lowerBlock(blk: AstNode, depth: i32): void {
    let savedNonNull = this.nonNullVars;
    let savedNarrow = this.narrowedVars;
    let prev: AstNode? = null;
    let cur = blk.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      let guardNonNullVar = String.new(0, 0);
      let guardIsVar = String.new(0, 0);
      let guardIsSpec: UnionSpec? = null;
      let guardIsMask = 0;
      let guardIsNullable = false;
      let guardIsImpliesNonNull = false;
      let isLetShadow = cur.kind == NodeKind.Let;
      let shadowName = cur.nameView() if isLetShadow else String.new(0, 0);

      if (cur.kind == NodeKind.If) {
        let thenExits = this.stmtAlwaysExits(cur.right, 0);
        let elseExits = cur.extra != null && this.stmtAlwaysExits(cur.extra, 0);
        let followElse = thenExits && (cur.extra == null || !elseExits);
        let followThen = !thenExits && elseExits;
        if (followElse || followThen) {
          if (followElse) {
            guardNonNullVar = this.nullGuardVarName(cur.left, true);
          } else {
            guardNonNullVar = this.nullGuardVarName(cur.left, false);
          }
          let isCond = this.detectIsGuard(cur.left);
          let isNeg = this.isNegatedIsGuard(cur.left);
          if (isCond != null && isCond.left != null && isCond.typeNode != null) {
            let condL = isCond.left;
            let lhsTy = inferExprTypeNodeRef(this.prog, this.curFn, condL, 0);
            let uSpec = this.findTargetUnionForTypeNode(lhsTy);
            if (uSpec != null && uSpec.memberCount < 31) {
              let tag = this.findMemberTag(uSpec, mangleTypeKey(isCond.typeNode));
              if (tag >= 0) {
                let vName = condL.nameView();
                let prevMask = this.getEffectiveExcludedMask(vName, uSpec);
                let allMask = this.allTagsMask(uSpec);
                let effNullable = this.isNullableUnionTypeNode(lhsTy) && !this.isKnownNonNull(vName);
                // Fallthrough sees the positive match (`u is T`) iff:
                //   (followThen && !isNeg) || (followElse && isNeg)
                let fallthroughMatches = (followThen && !isNeg) || (followElse && isNeg);
                guardIsVar = vName;
                guardIsSpec = uSpec;
                if (fallthroughMatches) {
                  guardIsMask = allMask & ~(1 << tag);
                  guardIsNullable = false;
                  guardIsImpliesNonNull = true;
                } else {
                  guardIsMask = prevMask | (1 << tag);
                  guardIsNullable = effNullable;
                  guardIsImpliesNonNull = false;
                }
              }
            }
          }
        }
      }

      let curAssignCheck = cur;
      let repl = this.lowerStmt(cur, depth + 1);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) blk.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      }

      if (isLetShadow && shadowName.len > 0) {
        let nv = this.findNarrowedVar(shadowName);
        if (nv != null) {
          this.narrowedVars = NarrowedUnionVar {
            name: nv.name,
            spec: nv.spec,
            excludedMask: 0,
            isNullable: nv.isNullable,
            disabled: true,
            next: this.narrowedVars,
          };
        }
      } else {
        this.disableNarrowedVarsAssignedIn(curAssignCheck);
      }

      if (guardNonNullVar.len > 0) {
        this.nonNullVars = NonNullVar { name: guardNonNullVar, next: this.nonNullVars };
      }
      if (guardIsImpliesNonNull && guardIsVar.len > 0) {
        this.nonNullVars = NonNullVar { name: guardIsVar, next: this.nonNullVars };
      }
      if (guardIsSpec != null && guardIsVar.len > 0) {
        this.narrowedVars = NarrowedUnionVar {
          name: guardIsVar,
          spec: guardIsSpec,
          excludedMask: guardIsMask,
          isNullable: guardIsNullable,
          disabled: false,
          next: this.narrowedVars,
        };
      }
      cur = nxt;
    }
    this.nonNullVars = savedNonNull;
    this.narrowedVars = savedNarrow;
  }

  run(): void {
    // Pass 1: Canonicalize all `__union<...>` type nodes across the program and synthesize value structs.
    this.rewriteTypesInNode(this.prog.firstChild, 0);
    if (this.unions == null) return;

    // Pass 2: Lower `is` checks/narrowing, `as?` safe casts, and implicit widening in all functions and globals.
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.right != null) {
        this.curFn = d;
        d.right = this.lowerStmt(d.right, 0);
        this.curFn = null;
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        this.curFn = null;
        d.right = this.lowerExpr(d.right, 0);
        if (d.typeNode != null) {
          d.right = this.widenExprIfNeeded(d.right, d.typeNode);
        }
      }
      cur = d.next;
    }

    // Pass 3: Emit synthesized subset->superset widening helpers.
    let wh = this.widenHead;
    while (wh != null) {
      this.emitWidenHelper(wh);
      wh = wh.next;
    }
  }
}

export function lowerUnions(prog: AstNode): void {
  let pass = new UnionsPass(prog);
  pass.run();
  compactTaggedEnumsAndUnions(prog);
}

// =============================================================================
// Compact `max(sizes)` payload layout for tagged `enum`s and `A | B` unions.
//
// Transforms any value `struct E` with layout `{ tag: i32; _v<tag>_<idx>: T; ... }`
// (where compactSize < sequentialSize and maxAlign <= 8) into:
//   @__compact_enum
//   struct E {
//     tag: i32;
//     _payload: i64[w8]; // or u32[w4] when maxAlign == 4, or u8[b] when maxAlign < 4
//   }
// plus `DECL_FLAG_UNION_OVERLAY` overlay views per active payload variant:
//   struct <E>__v<tag> { ... } (with DECL_FLAG_UNION_OVERLAY set)
//   struct E__v<tag> {
//     tag: i32;
//     _pad: i32;         // only when maxAlign == 8 so payload starts at offset 8
//     _v<tag>_0: T0;
//     ...
//   }
// Rewrites all `Member` accesses (`e._v<tag>_<idx>`) to `(e as E__v<tag>)._v<tag>_<idx>`
// and all `RecordLit` constructions with payload props into a block allocating the full
// compact `E { tag: k }` (preserving `op` for stack/box allocation) and storing payload
// fields through the `E__v<k>` overlay view.
// =============================================================================

class TypeLayoutEntry {
  name: String;
  decl: AstNode;
  size: i32;
  align: i32;
  isValue: bool;
  isPacked: bool;
  explicitAlign: i32;
  isCompactableEnum: bool;
  next: TypeLayoutEntry?;
  hashNext: TypeLayoutEntry?;
}

class NewtypeLayoutEntry {
  decl: AstNode;
  next: NewtypeLayoutEntry?;
}

const COMPACT_LAYOUT_BUCKETS: i32 = 1024;
const COMPACT_LAYOUT_MASK: i32 = 1023;

function fnv1aCompact(ptr: usize, len: i32): i32 {
  let h: u32 = 2166136261 as u32;
  let i = 0;
  unsafe {
    let b = ptr as u8*;
    while (i < len) {
      h = (h ^ (b[i] as u32)) * (16777619 as u32);
      i += 1;
    }
  }
  return (h as i32) & COMPACT_LAYOUT_MASK;
}

class CompactVariantSpec {
  tag: i32;
  overlayName: String;
  fieldsHead: AstNode?;
  next: CompactVariantSpec?;
}

class CompactEnumSpec {
  name: String;
  decl: AstNode;
  maxAlign: i32;
  payloadBytes: i32;
  variants: CompactVariantSpec?;
  next: CompactEnumSpec?;
}

function alignUpI32(val: i32, align: i32): i32 {
  if (align <= 1) return val;
  return (val + align - 1) & ~(align - 1);
}

function isPow2I32(v: i32): bool {
  return v > 0 && (v & (v - 1)) == 0;
}

function parseCompactVariantTag(name: String): i32 {
  let len = name.len as i32;
  if (len < 5) return -1;
  unsafe { if ((name.data[0] as i32) != '_' || (name.data[1] as i32) != 'v') return -1; }
  let i = 2;
  let tag = 0;
  let tagDigits = 0;
  while (i < len) {
    unsafe { let c = name.data[i] as i32;
    if (c >= '0' && c <= '9') {
      tag = tag * 10 + (c - '0');
      tagDigits += 1;
      i += 1;
    } else {
      break;
    } }
  }
  unsafe { if (tagDigits == 0 || i >= len || (name.data[i] as i32) != '_') return -1; }
  i += 1;
  let idxDigits = 0;
  while (i < len) {
    unsafe { let c = name.data[i] as i32;
    if (c >= '0' && c <= '9') {
      idxDigits += 1;
      i += 1;
    } else {
      return -1;
    } }
  }
  if (idxDigits == 0) return -1;
  return tag;
}

function hasDeclAnnotation(decl: AstNode, name: String): bool {
  let a = decl.extra;
  while (a != null) {
    if (a.hasName(name)) return true;
    a = a.next;
  }
  return false;
}

function declIsPacked(decl: AstNode): bool {
  if ((decl.intVal & 1) != 0) return true;
  let a = decl.extra;
  while (a != null) {
    if (a.hasName(String.fromCString("packed" as usize))) return true;
    if (a.hasName(String.fromCString("repr" as usize))) {
      let arg = a.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Ident && arg.hasName(String.fromCString("packed" as usize))) {
          return true;
        }
        arg = arg.next;
      }
    }
    a = a.next;
  }
  return false;
}

function declExplicitAlign(decl: AstNode): i32 {
  let raw = (decl.intVal >> 8) & 255;
  let res = raw if isPow2I32(raw) else 0;
  let a = decl.extra;
  while (a != null) {
    if (a.hasName(String.fromCString("align" as usize))) {
      if (isPow2I32(a.intVal) && a.intVal > res) res = a.intVal;
    } else if (a.hasName(String.fromCString("repr" as usize))) {
      let arg = a.firstChild;
      while (arg != null) {
        let al = arg.left;
        if (arg.kind == NodeKind.Call && al != null && al.kind == NodeKind.Ident &&
            al.hasName(String.fromCString("align" as usize))) {
          let a0 = arg.firstChild;
          if (a0 != null && a0.kind == NodeKind.Int && isPow2I32(a0.intVal) && a0.intVal > res) {
            res = a0.intVal;
          }
        }
        arg = arg.next;
      }
    }
    a = a.next;
  }
  return res;
}

function isCompactCandidateStruct(d: AstNode): bool {
  if (d.kind != NodeKind.Struct) return false;
  if ((d.op & DECL_FLAG_UNION_OVERLAY) != 0) return false;
  if (hasDeclAnnotation(d, String.fromCString("__compact_enum" as usize))) return false;
  if (declIsPacked(d)) return false;
  if (declExplicitAlign(d) > 8) return false;
  let f = d.firstChild;
  while (f != null && f.kind != NodeKind.Field) f = f.next;
  if (f == null) return false;
  if (!f.hasName(String.fromCString("tag" as usize))) return false;
  let ttn = f.typeNode;
  if (ttn == null || ttn.kind != NodeKind.TypeNamed || !ttn.hasName(String.fromCString("i32" as usize))) return false;
  let firstTag = -1;
  let distinctTags = 0;
  let cur = f.next;
  while (cur != null) {
    if (cur.kind == NodeKind.Field) {
      let tag = parseCompactVariantTag(cur.nameView());
      if (tag < 0) return false;
      if (firstTag < 0) {
        firstTag = tag;
        distinctTags = 1;
      } else if (tag != firstTag) {
        distinctTags = 2;
      }
    } else if (cur.kind == NodeKind.Prop) {
      return false;
    }
    cur = cur.next;
  }
  return distinctTags >= 2;
}

function makeOverlayStructName(enumName: String, tag: i32): String {
  let b = new ByteBuffer(enumName.len + 16);
  b.writeView(enumName);
  b.writeString("__v" as u8*);
  b.writeDecimalI32(tag);
  return b.toView();
}

function addAnnotationNode(decl: AstNode, name: String): void {
  let an = newNode(NodeKind.Annotation, decl.line, decl.col);
  an.namePtr = name.data as usize;
  an.nameLen = name.len as i32;
  an.next = decl.extra;
  decl.extra = an;
}

function makeInlineArrayTypeAst(elemName: String, count: i32, line: i32, col: i32): AstNode {
  let arrTy = newNode(NodeKind.TypeNamed, line, col);
  arrTy.namePtr = "__array" as usize;
  arrTy.nameLen = 7;
  appendChild(arrTy, makeTypeView(elemName, line, col));
  arrTy.right = makeInt(count, line, col);
  return arrTy;
}

function findCompactVariant(spec: CompactEnumSpec, tag: i32): CompactVariantSpec? {
  let v = spec.variants;
  while (v != null) {
    if (v.tag == tag) return v;
    v = v.next;
  }
  return null;
}

function compactSpecHasVariantField(spec: CompactEnumSpec, fieldName: String): CompactVariantSpec? {
  let tag = parseCompactVariantTag(fieldName);
  if (tag < 0) return null;
  let v = findCompactVariant(spec, tag);
  if (v == null) return null;
  let f = v.fieldsHead;
  while (f != null) {
    if (f.kind == NodeKind.Field && f.hasName(fieldName)) return v;
    f = f.next;
  }
  return null;
}

class CompactEnumsPass {
  private prog: AstNode;
  private layouts: TypeLayoutEntry?;
  private layoutBuckets: usize;
  private newtypes: NewtypeLayoutEntry?;
  private compacts: CompactEnumSpec?;
  private tmpCounter: i32;
  private curFn: AstNode?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.layouts = null;
    this.layoutBuckets = 0;
    this.newtypes = null;
    this.compacts = null;
    this.tmpCounter = 0;
    this.curFn = null;
  }

  private freshTmp(prefix: String): String {
    let b = new ByteBuffer(prefix.len + 12);
    b.writeView(prefix);
    b.writeDecimalI32(this.tmpCounter);
    this.tmpCounter += 1;
    return b.toView();
  }

  private findLayout(name: String): TypeLayoutEntry? {
    let nPtr = name.data as usize;
    let nLen = name.len as i32;
    if (nLen <= 0 || nPtr == 0) return null;
    if (this.layoutBuckets != 0) {
      let slot = fnv1aCompact(nPtr, nLen);
      let cur: TypeLayoutEntry? = null;
      unsafe {
        let p = (this.layoutBuckets as usize*)[slot];
        if (p != 0) cur = p as TypeLayoutEntry;
      }
      while (cur != null) {
        let d = cur.decl;
        if (d.nameLen == nLen && bytesSliceEqual(d.namePtr, nLen, nPtr, nLen)) return cur;
        cur = cur.hashNext;
      }
      return null;
    }
    let cur = this.layouts;
    while (cur != null) {
      if (cur.name.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findNewtypeBase(name: String): AstNode? {
    let nPtr = name.data as usize;
    let nLen = name.len as i32;
    if (nLen <= 0 || nPtr == 0) return null;
    let cur = this.newtypes;
    while (cur != null) {
      let d = cur.decl;
      if (d.nameLen == nLen && bytesSliceEqual(d.namePtr, nLen, nPtr, nLen)) return d.typeNode;
      cur = cur.next;
    }
    return null;
  }

  private findCompact(name: String): CompactEnumSpec? {
    let cur = this.compacts;
    while (cur != null) {
      if (cur.name.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  // Returns false if the type size/align cannot be determined safely.
  private computeTypeSizeAlign(ty: AstNode?, outBuf: i32*, depth: i32): bool {
    if (ty == null || depth > 24) return false;
    if (ty.kind != NodeKind.TypeNamed || ty.nameLen <= 0) return false;
    let nv = ty.nameView();

    if (nv.equals(String.fromCString("opt" as usize)) ||
        nv.equals(String.fromCString("ptr" as usize)) ||
        nv.equals(String.fromCString("Fn" as usize)) ||
        nv.equals(String.fromCString("Slice" as usize)) ||
        nv.equals(String.fromCString("usize" as usize)) ||
        nv.equals(String.fromCString("isize" as usize)) ||
        nv.equals(String.fromCString("i32" as usize)) ||
        nv.equals(String.fromCString("u32" as usize)) ||
        nv.equals(String.fromCString("f32" as usize)) ||
        nv.equals(String.fromCString("bool" as usize)) ||
        nv.equals(String.fromCString("str" as usize)) ||
        nv.equals(String.fromCString("string" as usize))) {
      unsafe { outBuf[0] = 4;
      outBuf[1] = 4; }
      return true;
    }
    if (nv.equals(String.fromCString("i8" as usize)) || nv.equals(String.fromCString("u8" as usize))) {
      unsafe { outBuf[0] = 1;
      outBuf[1] = 1; }
      return true;
    }
    if (nv.equals(String.fromCString("i16" as usize)) || nv.equals(String.fromCString("u16" as usize))) {
      unsafe { outBuf[0] = 2;
      outBuf[1] = 2; }
      return true;
    }
    if (nv.equals(String.fromCString("i64" as usize)) ||
        nv.equals(String.fromCString("u64" as usize)) ||
        nv.equals(String.fromCString("f64" as usize))) {
      unsafe { outBuf[0] = 8;
      outBuf[1] = 8; }
      return true;
    }
    if (nv.equals(String.fromCString("void" as usize)) || nv.equals(String.fromCString("never" as usize))) {
      unsafe { outBuf[0] = 0;
      outBuf[1] = 1; }
      return true;
    }
    if (nv.equals(String.fromCString("__array" as usize)) && ty.firstChild != null) {
      unsafe { let elemBuf = alloc(8) as i32*;
      if (!this.computeTypeSizeAlign(ty.firstChild, elemBuf, depth + 1)) return false;
      let rn = ty.right;
      let arrLen = rn.intVal if (rn != null && rn.kind == NodeKind.Int) else 0;
      outBuf[0] = elemBuf[0] * arrLen;
      outBuf[1] = elemBuf[1] if elemBuf[1] > 0 else 1; }
      return true;
    }

    let ntBase = this.findNewtypeBase(nv);
    if (ntBase != null) {
      return this.computeTypeSizeAlign(ntBase, outBuf, depth + 1);
    }

    let le = this.findLayout(nv);
    if (le != null) {
      if (!le.isValue) {
        unsafe { outBuf[0] = 4;
        outBuf[1] = 4; }
        return true;
      }
      if (le.size <= 0) return false;
      unsafe { outBuf[0] = le.size;
      outBuf[1] = le.align if le.align > 0 else 4; }
      return true;
    }
    return false;
  }

  private computeFieldType(fNode: AstNode, outBuf: i32*): bool {
    if (fNode.typeNode != null) {
      return this.computeTypeSizeAlign(fNode.typeNode, outBuf, 0);
    }
    let fr = fNode.right;
    if (fr != null && fr.kind == NodeKind.Float) {
      unsafe { outBuf[0] = 8;
      outBuf[1] = 8; }
      return true;
    }
    unsafe { outBuf[0] = 4;
    outBuf[1] = 4; }
    return true;
  }

  // Returns false if any field type cannot be resolved or align > 8.
  // outBuf[0]=seqSize, outBuf[1]=compactSize, outBuf[2]=maxAlign, outBuf[3]=maxPayloadBytes
  private measureTaggedEnum(d: AstNode, outBuf: i32*): bool {
    let seqOff = 0;
    let seqMaxAlign = 4;
    let maxPayloadBytes = 0;
    let maxAlign = 4;
    let maxVariantAlign = 1;
    unsafe { let fBuf = alloc(8) as i32*;

    let f = d.firstChild;
    while (f != null && f.kind != NodeKind.Field) f = f.next;
    if (f == null) return false;
    // tag: i32
    seqOff = 4;

    // Sequential size pass + track seen tags for per-variant compact size.
    let g = f.next;
    while (g != null) {
      if (g.kind == NodeKind.Field) {
        if (!this.computeFieldType(g, fBuf)) return false;
        let fSz = fBuf[0];
        let fAl = fBuf[1] if fBuf[1] > 0 else 1;
        if (fAl > 8) return false;
        if (fAl > seqMaxAlign) seqMaxAlign = fAl;
        if (fAl > maxAlign) maxAlign = fAl;
        if (fAl > maxVariantAlign) maxVariantAlign = fAl;
        seqOff = alignUpI32(seqOff, fAl) + fSz;
      }
      g = g.next;
    }
    let seqSize = alignUpI32(seqOff, seqMaxAlign);

    // Compact per-variant payload size pass.
    let cur = f.next;
    while (cur != null) {
      if (cur.kind == NodeKind.Field) {
        let tag = parseCompactVariantTag(cur.nameView());
        if (tag < 0) return false;
        let seenEarlier = false;
        let prev = f.next;
        while (prev != null && prev != cur) {
          if (prev.kind == NodeKind.Field && parseCompactVariantTag(prev.nameView()) == tag) {
            seenEarlier = true;
            break;
          }
          prev = prev.next;
        }
        if (!seenEarlier) {
          let vOff = 0;
          let scan: AstNode? = cur;
          while (scan != null) {
            if (scan.kind == NodeKind.Field && parseCompactVariantTag(scan.nameView()) == tag) {
              if (!this.computeFieldType(scan, fBuf)) return false;
              let fSz = fBuf[0];
              let fAl = fBuf[1] if fBuf[1] > 0 else 1;
              vOff = alignUpI32(vOff, fAl) + fSz;
            }
            scan = scan.next;
          }
          if (vOff > maxPayloadBytes) maxPayloadBytes = vOff;
        }
      }
      cur = cur.next;
    }

    let payloadAlign = 1;
    let payloadFieldSize = 0;
    if (maxPayloadBytes > 0) {
      if (maxVariantAlign >= 8) {
        payloadAlign = 8;
        payloadFieldSize = alignUpI32(maxPayloadBytes, 8);
      } else if (maxVariantAlign >= 4) {
        payloadAlign = 4;
        payloadFieldSize = alignUpI32(maxPayloadBytes, 4);
      } else {
        payloadAlign = 1;
        payloadFieldSize = maxPayloadBytes;
      }
    }
    let payloadOff = alignUpI32(4, payloadAlign);
    let compactSize = alignUpI32(payloadOff + payloadFieldSize, maxAlign);

    outBuf[0] = seqSize;
    outBuf[1] = compactSize;
    outBuf[2] = maxAlign;
    outBuf[3] = maxPayloadBytes;
    // Encode payloadAlign in outBuf[4]
    outBuf[4] = payloadAlign; }
    return true;
  }

  private computeAllLayouts(): void {
    let buckets = alloc((COMPACT_LAYOUT_BUCKETS as usize) * (sizeof(usize) as usize));
    unsafe {
      let arr = buckets as usize*;
      for (let i = 0; i < COMPACT_LAYOUT_BUCKETS; i += 1) arr[i] = 0;
    }
    this.layoutBuckets = buckets;
    // Register all structs/classes/entities/metaclasses and newtypes in one pass
    let d = this.prog.firstChild;
    while (d != null) {
      let dk = d.kind;
      if (dk == NodeKind.Struct || dk == NodeKind.Class || dk == NodeKind.Entity || dk == NodeKind.Metaclass) {
        let isVal = dk == NodeKind.Struct && (d.op & DECL_FLAG_UNION_OVERLAY) == 0;
        let prevH: TypeLayoutEntry? = null;
        if (d.nameLen > 0 && d.namePtr != 0) {
          let slot = fnv1aCompact(d.namePtr, d.nameLen);
          unsafe {
            let p = (buckets as usize*)[slot];
            if (p != 0) prevH = p as TypeLayoutEntry;
          }
          let le = TypeLayoutEntry {
            name: d.nameView(),
            decl: d,
            size: 0 if isVal else 4,
            align: 4,
            isValue: isVal,
            isPacked: declIsPacked(d),
            explicitAlign: declExplicitAlign(d),
            isCompactableEnum: isVal && isCompactCandidateStruct(d),
            next: this.layouts,
            hashNext: prevH,
          };
          unsafe {
            (buckets as usize*)[slot] = le as usize;
          }
          this.layouts = le;
        } else {
          let le = TypeLayoutEntry {
            name: d.nameView(),
            decl: d,
            size: 0 if isVal else 4,
            align: 4,
            isValue: isVal,
            isPacked: declIsPacked(d),
            explicitAlign: declExplicitAlign(d),
            isCompactableEnum: isVal && isCompactCandidateStruct(d),
            next: this.layouts,
            hashNext: null,
          };
          this.layouts = le;
        }
      } else if (dk == NodeKind.Newtype && d.nameLen > 0) {
        this.newtypes = NewtypeLayoutEntry { decl: d, next: this.newtypes };
      }
      d = d.next;
    }

    // Fixed-point size/align computation (treating compactable tagged enums as compact!).
    let changed = true;
    let pass = 0;
    unsafe { let fBuf = alloc(8) as i32*;
    let mBuf = alloc(20) as i32*;
    while (changed && pass < 16) {
      changed = false;
      pass += 1;
      let le = this.layouts;
      while (le != null) {
        if (le.isValue) {
          let prevSz = le.size;
          let prevAl = le.align;
          if (le.isCompactableEnum) {
            if (this.measureTaggedEnum(le.decl, mBuf)) {
              let bestSz = mBuf[1] if mBuf[1] < mBuf[0] else mBuf[0];
              let bestAl = mBuf[2];
              if (bestSz != prevSz || bestAl != prevAl) {
                le.size = bestSz;
                le.align = bestAl;
                changed = true;
              }
            }
          } else {
            let off = 0;
            let maxAl = 4;
            let ok = true;
            let f = le.decl.firstChild;
            while (f != null) {
              if (f.kind == NodeKind.Field || f.kind == NodeKind.Prop) {
                if (!this.computeFieldType(f, fBuf)) {
                  ok = false;
                  break;
                }
                let fSz = fBuf[0];
                let fAl = 1 if le.isPacked else (fBuf[1] if fBuf[1] > 0 else 1);
                if (!le.isPacked && fAl > maxAl) maxAl = fAl;
                off = alignUpI32(off, fAl) + fSz;
              }
              f = f.next;
            }
            if (ok) {
              let stAl = 1 if le.isPacked else maxAl;
              if (le.explicitAlign > stAl) stAl = le.explicitAlign;
              let newSz = alignUpI32(off, stAl);
              if (newSz != prevSz || stAl != prevAl) {
                le.size = newSz;
                le.align = stAl;
                changed = true;
              }
            }
          }
        }
        le = le.next;
      }
    } }
  }

  private compactCandidate(le: TypeLayoutEntry): void {
    unsafe { let mBuf = alloc(20) as i32*;
    if (!this.measureTaggedEnum(le.decl, mBuf)) return;
    let seqSize = mBuf[0];
    let compactSize = mBuf[1];
    let maxAlign = mBuf[2];
    let maxPayloadBytes = mBuf[3];
    let payloadAlign = mBuf[4];
    if (compactSize >= seqSize) return;

    let d = le.decl;
    let line = d.line;
    let col = d.col;
    let enumName = d.nameView();

    let tagField = d.firstChild;
    while (tagField != null && tagField.kind != NodeKind.Field) tagField = tagField.next;
    if (tagField == null) return;

    let spec = CompactEnumSpec {
      name: enumName,
      decl: d,
      maxAlign: maxAlign,
      payloadBytes: maxPayloadBytes,
      variants: null,
      next: this.compacts,
    };
    this.compacts = spec;

    // Collect distinct tags and emit `DECL_FLAG_UNION_OVERLAY` `struct <E>__v<tag>` overlays.
    let cur = tagField.next;
    while (cur != null) {
      if (cur.kind == NodeKind.Field) {
        let tag = parseCompactVariantTag(cur.nameView());
        if (tag >= 0 && findCompactVariant(spec, tag) == null) {
          let overlayName = makeOverlayStructName(enumName, tag);
          let ov = newNode(NodeKind.Struct, line, col);
          ov.namePtr = overlayName.data as usize;
          ov.nameLen = overlayName.len as i32;
          ov.op = ov.op | DECL_FLAG_UNION_OVERLAY;
          appendChild(ov, makeField("tag" as usize, 3, makeType("i32" as usize, 3, line, col), line, col));
          if (payloadAlign >= 8) {
            appendChild(ov, makeField("_pad" as usize, 4, makeType("i32" as usize, 3, line, col), line, col));
          }
          let fieldsHead: AstNode? = null;
          let fieldsTail: AstNode? = null;
          let scan: AstNode? = cur;
          while (scan != null) {
            if (scan.kind == NodeKind.Field && parseCompactVariantTag(scan.nameView()) == tag) {
              let sf = makeField(scan.namePtr, scan.nameLen, cloneTypeAst(scan.typeNode), scan.line, scan.col);
              if (fieldsTail == null) {
                fieldsHead = sf;
                fieldsTail = sf;
              } else {
                fieldsTail.next = sf;
                fieldsTail = sf;
              }
            }
            scan = scan.next;
          }
          if (fieldsHead != null) {
            let pf: AstNode? = fieldsHead;
            while (pf != null) {
              let nxt = pf.next;
              pf.next = null;
              appendChild(ov, pf);
              pf = nxt;
            }
          }
          // Walk overlay's real field nodes starting after `tag` (and `_pad`).
          let vFields = ov.firstChild;
          if (vFields != null) vFields = vFields.next; // skip tag
          if (payloadAlign >= 8 && vFields != null) vFields = vFields.next; // skip _pad
          let vSpec = CompactVariantSpec {
            tag: tag,
            overlayName: overlayName,
            fieldsHead: vFields,
            next: spec.variants,
          };
          spec.variants = vSpec;
          appendChild(this.prog, ov);
        }
      }
      cur = cur.next;
    }

    // Mark `E` as `@__compact_enum` and replace its fields with `tag: i32; _payload: ...`.
    addAnnotationNode(d, String.fromCString("__compact_enum" as usize));
    d.firstChild = null;
    tagField.next = null;
    appendChild(d, tagField);
    if (maxPayloadBytes > 0) {
      let payloadTy: AstNode = makeInlineArrayTypeAst(String.fromCString("u8" as usize), maxPayloadBytes, line, col);
      if (payloadAlign >= 8) {
        let words8 = (maxPayloadBytes + 7) / 8;
        payloadTy = makeInlineArrayTypeAst(String.fromCString("i64" as usize), words8, line, col);
      } else if (payloadAlign >= 4) {
        let words4 = (maxPayloadBytes + 3) / 4;
        payloadTy = makeInlineArrayTypeAst(String.fromCString("u32" as usize), words4, line, col);
      }
      appendChild(d, makeField("_payload" as usize, 8, payloadTy, line, col));
    } }
  }

  private unwrapOptName(ty: AstNode?): String {
    if (ty == null || ty.kind != NodeKind.TypeNamed) return String.new(0, 0);
    let fc = ty.firstChild;
    if (fc == null) return ty.nameView();
    if (ty.hasName(String.fromCString("opt" as usize)) &&
        fc.kind == NodeKind.TypeNamed && fc.firstChild == null) {
      return fc.nameView();
    }
    return String.new(0, 0);
  }

  private rewriteRecordLit(rec: AstNode): AstNode {
    let recIdent = rec.left;
    if (recIdent == null || recIdent.kind != NodeKind.Ident) return rec;
    let spec = this.findCompact(recIdent.nameView());
    if (spec == null) return rec;

    // Check if there are any `_v<tag>_<idx>` payload properties.
    let vTag = -1;
    let prop = rec.firstChild;
    while (prop != null) {
      if (prop.kind == NodeKind.Prop) {
        let pt = parseCompactVariantTag(prop.nameView());
        if (pt >= 0) {
          vTag = pt;
          break;
        }
      }
      prop = prop.next;
    }
    if (vTag < 0) return rec;
    let vSpec = findCompactVariant(spec, vTag);
    if (vSpec == null) return rec;

    let line = rec.line;
    let col = rec.col;
    let crName = this.freshTmp(String.fromCString("__cr" as usize));
    let coName = this.freshTmp(String.fromCString("__co" as usize));

    let baseRec = newNode(NodeKind.RecordLit, line, col);
    baseRec.op = rec.op; // Preserve stack (1) / box (2) allocation mode!
    baseRec.left = makeIdentView(spec.name, line, col);

    let tagProp: AstNode? = null;
    let assignsHead: AstNode? = null;
    let assignsTail: AstNode? = null;

    let p = rec.firstChild;
    while (p != null) {
      let nxt = p.next;
      p.next = null;
      if (p.kind == NodeKind.Prop) {
        if (p.hasName(String.fromCString("tag" as usize))) {
          tagProp = p;
        } else if (parseCompactVariantTag(p.nameView()) >= 0 && p.right != null) {
          let lhs = makeMember(makeIdentView(coName, p.line, p.col), p.namePtr, p.nameLen, p.line, p.col);
          let asg = newNode(NodeKind.Assign, p.line, p.col);
          asg.op = TK_EQ;
          asg.left = lhs;
          asg.right = p.right;
          let es = newNode(NodeKind.ExprStmt, p.line, p.col);
          es.left = asg;
          if (assignsTail == null) {
            assignsHead = es;
            assignsTail = es;
          } else {
            assignsTail.next = es;
            assignsTail = es;
          }
        }
      }
      p = nxt;
    }

    if (tagProp != null) {
      appendChild(baseRec, tagProp);
    } else {
      appendChild(baseRec, makeProp("tag" as usize, 3, makeInt(vTag, line, col), line, col));
    }

    let blk = makeBlock(line, col);
    let crLet = makeLetView(crName, baseRec, line, col);
    crLet.typeNode = makeTypeView(spec.name, line, col);
    appendChild(blk, crLet);

    let castOv = newNode(NodeKind.Cast, line, col);
    castOv.left = makeIdentView(crName, line, col);
    castOv.typeNode = makeTypeView(vSpec.overlayName, line, col);
    let coLet = makeLetView(coName, castOv, line, col);
    coLet.typeNode = makeTypeView(vSpec.overlayName, line, col);
    appendChild(blk, coLet);

    let aCur = assignsHead;
    while (aCur != null) {
      let aNxt = aCur.next;
      aCur.next = null;
      appendChild(blk, aCur);
      aCur = aNxt;
    }

    appendChild(blk, makeIdentView(crName, line, col));
    return blk;
  }

  private rewriteExpr(expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > 128) return expr;
    let e = expr;
    let k = e.kind;
    if (k == NodeKind.Block) {
      this.rewriteBlock(e, depth + 1);
      return e;
    }
    if (k == NodeKind.TypeNamed) return e;

    if (e.left != null) e.left = this.rewriteExpr(e.left, depth + 1);
    if (e.right != null) e.right = this.rewriteExpr(e.right, depth + 1);
    if ((k == NodeKind.Ternary || k == NodeKind.If) && e.extra != null) {
      e.extra = this.rewriteExpr(e.extra, depth + 1);
    }
    let prev: AstNode? = null;
    let ch = e.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      ch.next = null;
      let repl = this.rewriteExpr(ch, depth + 1);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) e.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      }
      ch = nxt;
    }

    if (k == NodeKind.RecordLit) {
      return this.rewriteRecordLit(e);
    }

    if (k == NodeKind.Member && e.left != null) {
      let vTag = parseCompactVariantTag(e.nameView());
      if (vTag >= 0) {
        let baseTy = inferExprTypeNodeRef(this.prog, this.curFn, e.left, 0);
        let baseName = this.unwrapOptName(baseTy);
        if (baseName.len > 0) {
          let spec = this.findCompact(baseName);
          if (spec != null) {
            let vSpec = compactSpecHasVariantField(spec, e.nameView());
            if (vSpec != null) {
              let castN = newNode(NodeKind.Cast, e.line, e.col);
              castN.left = e.left;
              castN.typeNode = makeTypeView(vSpec.overlayName, e.line, e.col);
              e.left = castN;
            }
          }
        }
      }
    }
    return e;
  }

  private rewriteStmt(stmt: AstNode?, depth: i32): AstNode? {
    if (stmt == null || depth > 128) return stmt;
    let s = stmt;
    let k = s.kind;
    if (k == NodeKind.Block) {
      this.rewriteBlock(s, depth + 1);
      return s;
    }
    if (k == NodeKind.Let) {
      if (s.right != null) s.right = this.rewriteExpr(s.right, depth + 1);
      return s;
    }
    if (k == NodeKind.Return || k == NodeKind.ExprStmt || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      if (s.left != null) s.left = this.rewriteExpr(s.left, depth + 1);
      return s;
    }
    if (k == NodeKind.If) {
      if (s.left != null) s.left = this.rewriteExpr(s.left, depth + 1);
      if (s.right != null) s.right = this.rewriteStmt(s.right, depth + 1);
      if (s.extra != null) s.extra = this.rewriteStmt(s.extra, depth + 1);
      return s;
    }
    if (k == NodeKind.While) {
      if (s.left != null) s.left = this.rewriteExpr(s.left, depth + 1);
      if (s.right != null) s.right = this.rewriteStmt(s.right, depth + 1);
      return s;
    }
    if (k == NodeKind.For) {
      if (s.extra != null) s.extra = this.rewriteStmt(s.extra, depth + 1);
      if (s.left != null) s.left = this.rewriteExpr(s.left, depth + 1);
      if (s.right != null) s.right = this.rewriteExpr(s.right, depth + 1);
      if (s.firstChild != null) s.firstChild = this.rewriteStmt(s.firstChild, depth + 1);
      return s;
    }
    if (k == NodeKind.Defer) {
      if (s.left != null) s.left = this.rewriteStmt(s.left, depth + 1);
      return s;
    }
    return this.rewriteExpr(s, depth + 1);
  }

  private rewriteBlock(blk: AstNode, depth: i32): void {
    let prev: AstNode? = null;
    let cur = blk.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      let repl = this.rewriteStmt(cur, depth + 1);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) blk.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      }
      cur = nxt;
    }
  }

  run(): void {
    this.computeAllLayouts();
    let le = this.layouts;
    while (le != null) {
      if (le.isCompactableEnum) {
        this.compactCandidate(le);
      }
      le = le.next;
    }
    if (this.compacts == null) return;

    monoIdxBuild(this.prog);
    let d = this.prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && d.right != null) {
        this.curFn = d;
        fnScopePrewarm(d);
        d.right = this.rewriteStmt(d.right, 0);
        this.curFn = null;
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        this.curFn = null;
        d.right = this.rewriteExpr(d.right, 0);
      }
      d = d.next;
    }
    monoIdxClear();
  }
}

function compactTaggedEnumsAndUnions(prog: AstNode): void {
  let pass = new CompactEnumsPass(prog);
  pass.run();
}

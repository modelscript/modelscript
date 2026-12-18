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
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { TK_BANG, TK_EQ, TK_EQEQ } from "../parse/tokens";
import {
  AstNode,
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
import { findConcreteDecl, inferExprTypeNode } from "./monomorph";

class UnionMember {
  key: StringView;
  typeNode: AstNode;
  tag: i32;
  next: UnionMember?;
}

class UnionSpec {
  name: StringView;
  members: UnionMember?;
  memberCount: i32;
  next: UnionSpec?;
}

class WidenHelperSpec {
  name: StringView;
  srcSpec: UnionSpec;
  dstSpec: UnionSpec;
  next: WidenHelperSpec?;
}

export function isUnionTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  return ty.hasName(StringView.fromCString("__union" as usize));
}

function compareStringViews(a: StringView, b: StringView): i32 {
  let aLen = a.len as i32;
  let bLen = b.len as i32;
  let minLen = aLen if aLen < bLen else bLen;
  let i = 0;
  while (i < minLen) {
    let ca = a.data[i] as i32;
    let cb = b.data[i] as i32;
    if (ca < cb) return -1;
    if (ca > cb) return 1;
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

export function mangleTypeKey(ty: AstNode?): StringView {
  let b = new ByteBuffer(32);
  writeMangledType(b, ty);
  return b.toView();
}

function insertSortedUniqueMember(head: UnionMember?, key: StringView, ty: AstNode): UnionMember {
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

function buildUnionNameFromMembers(members: UnionMember?): StringView {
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

export function canonicalUnionStructName(ty: AstNode): StringView {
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

function makeVariantFieldName(tag: i32): StringView {
  let b = new ByteBuffer(12);
  b.writeString("_v" as u8*);
  b.writeDecimalI32(tag);
  b.writeString("_0" as u8*);
  return b.toView();
}

function makeWidenFnName(srcName: StringView, dstName: StringView): StringView {
  let b = new ByteBuffer(srcName.len + dstName.len + 20);
  b.writeString("__union_widen__" as u8*);
  b.writeView(srcName);
  b.writeString("__" as u8*);
  b.writeView(dstName);
  return b.toView();
}

function makeUnionLit(uName: StringView, tag: i32, expr: AstNode, line: i32, col: i32): AstNode {
  let rec = newNode(NodeKind.RecordLit, line, col);
  rec.left = makeIdentView(uName, line, col);
  appendChild(rec, makeProp("tag" as usize, 3, makeInt(tag, line, col), line, col));
  let fName = makeVariantFieldName(tag);
  expr.next = null;
  appendChild(rec, makeProp(fName.data as usize, fName.len as i32, expr, line, col));
  return rec;
}

function isIntPrimKey(key: StringView): bool {
  return (
    key.equals(StringView.fromCString("i8" as usize)) ||
    key.equals(StringView.fromCString("u8" as usize)) ||
    key.equals(StringView.fromCString("i16" as usize)) ||
    key.equals(StringView.fromCString("u16" as usize)) ||
    key.equals(StringView.fromCString("i32" as usize)) ||
    key.equals(StringView.fromCString("u32" as usize)) ||
    key.equals(StringView.fromCString("i64" as usize)) ||
    key.equals(StringView.fromCString("u64" as usize)) ||
    key.equals(StringView.fromCString("isize" as usize)) ||
    key.equals(StringView.fromCString("usize" as usize))
  );
}

function joinWithUnderscore(a: StringView, b: StringView): StringView {
  let buf = new ByteBuffer(a.len + 1 + b.len);
  buf.writeView(a);
  buf.writeByte('_' as u8);
  buf.writeView(b);
  return buf.toView();
}

function isIfTestingVarIs(stmt: AstNode?, varName: StringView): bool {
  if (stmt == null || stmt.kind != NodeKind.If) return false;
  let cond = stmt.left;
  if (cond == null) return false;
  if (cond.kind == NodeKind.Unary && cond.op == TK_BANG) cond = cond.left;
  if (cond == null || cond.kind != NodeKind.Is) return false;
  let l = cond.left;
  return l != null && l.kind == NodeKind.Ident && l.hasName(varName);
}

// Rewrite reads of `varName` into `varName._v<tag>_0` inside a narrowed branch.
// Stops rewriting within a block if `varName` is shadowed by `let varName` or directly reassigned (`varName = ...`).
function substNarrowedExpr(expr: AstNode?, varName: StringView, fieldName: StringView, depth: i32): AstNode? {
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
    // If LHS is `varName.field = ...` or `varName[i] = ...`, rewrite `varName` inside LHS;
    // if LHS is directly `varName = ...`, do not rewrite LHS.
    if (el != null && !(el.kind == NodeKind.Ident && el.hasName(varName))) {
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

function substNarrowedStmt(stmt: AstNode?, varName: StringView, fieldName: StringView, depth: i32): AstNode? {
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
    if (s.left != null) s.left = substNarrowedExpr(s.left, varName, fieldName, depth + 1);
    if (s.right != null) s.right = substNarrowedStmt(s.right, varName, fieldName, depth + 1);
    return s;
  }
  if (k == NodeKind.For) {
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

function substNarrowedBlock(blk: AstNode, varName: StringView, fieldName: StringView, depth: i32): void {
  let prev: AstNode? = null;
  let cur = blk.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    cur.next = null;
    let isShadow = cur.kind == NodeKind.Let && cur.hasName(varName);
    let isDirectReassign = false;
    if (cur.kind == NodeKind.ExprStmt && cur.left != null) {
      let al = cur.left;
      if (al.kind == NodeKind.Assign && al.left != null && al.left.kind == NodeKind.Ident && al.left.hasName(varName)) {
        isDirectReassign = true;
      }
    }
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

  constructor(prog: AstNode) {
    this.prog = prog;
    this.unions = null;
    this.widenHead = null;
    this.widenTail = null;
    this.tmpCounter = 0;
    this.curFn = null;
  }

  private freshTmpName(): StringView {
    let b = new ByteBuffer(20);
    b.writeString("__u_tmp" as u8*);
    b.writeDecimalI32(this.tmpCounter);
    this.tmpCounter += 1;
    return b.toView();
  }

  private findUnionByName(name: StringView): UnionSpec? {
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
    if (ty.hasName(StringView.fromCString("opt" as usize)) && ty.firstChild != null) {
      return this.findUnionForTypeNode(ty.firstChild);
    }
    return null;
  }

  private findMemberTag(spec: UnionSpec, key: StringView): i32 {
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
    // First canonicalize any nested `__union` inside member types.
    let ch = ty.firstChild;
    while (ch != null) {
      this.rewriteTypeNode(ch);
      ch = ch.next;
    }
    let members = collectUnionMembersInto(ty, null);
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

  private ensureWidenHelper(srcSpec: UnionSpec, dstSpec: UnionSpec): StringView {
    let name = makeWidenFnName(srcSpec.name, dstSpec.name);
    let cur = this.widenHead;
    while (cur != null) {
      if (cur.name.equals(name)) return name;
      cur = cur.next;
    }
    let entry = WidenHelperSpec {
      name: name,
      srcSpec: srcSpec,
      dstSpec: dstSpec,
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
    let m = spec.srcSpec.members;
    let lastMember: UnionMember? = null;
    while (m != null) {
      let nxt = m.next;
      let dstTag = this.findMemberTag(spec.dstSpec, m.key);
      let srcField = makeVariantFieldName(m.tag);
      let srcVal = makeMember(makeIdent("src" as usize, 3, 1, 1), srcField.data as usize, srcField.len as i32, 1, 1);
      let dstLit = makeUnionLit(spec.dstSpec.name, dstTag, srcVal, 1, 1);
      let ret = newNode(NodeKind.Return, 1, 1);
      ret.left = dstLit;
      if (nxt != null) {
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
      lastMember = m;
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

    let exprTy = inferExprTypeNode(this.prog, this.curFn, expr, 0);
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
      let fnName = this.ensureWidenHelper(srcSpec, dstSpec);
      let call = makeCall(makeIdentView(fnName, expr.line, expr.col), expr.line, expr.col);
      expr.next = null;
      appendChild(call, expr);
      return call;
    }

    // Case 3: Integer literal matching a unique non-i32 integer member (e.g. `42` into `i64 | StringView`).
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
        let staticFull = joinWithUnderscore(recv.nameView(), callee.nameView());
        let sFn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, staticFull.data as usize, staticFull.len as i32);
        if (sFn != null) return sFn;
      }
      let recvTy = inferExprTypeNode(this.prog, this.curFn, recv, 0);
      if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
        let baseTy: AstNode? = recvTy;
        if (
          recvTy.firstChild != null &&
          (recvTy.hasName(StringView.fromCString("ptr" as usize)) ||
            recvTy.hasName(StringView.fromCString("opt" as usize)) ||
            recvTy.hasName(StringView.fromCString("__own" as usize)))
        ) {
          baseTy = recvTy.firstChild;
        }
        if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null) {
          let mFull = joinWithUnderscore(baseTy.nameView(), callee.nameView());
          return findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, mFull.data as usize, mFull.len as i32);
        }
      }
    }
    return null;
  }

  private lowerExpr(expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > 128) return expr;
    let e = expr;
    let k = e.kind;

    if (k == NodeKind.Block) {
      this.lowerBlock(e, depth + 1);
      return e;
    }

    // Recurse into sub-expressions first.
    if (e.left != null) e.left = this.lowerExpr(e.left, depth + 1);
    if (e.right != null) e.right = this.lowerExpr(e.right, depth + 1);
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
      let lhsTy = inferExprTypeNode(this.prog, this.curFn, e.left, 0);
      let uSpec = this.findTargetUnionForTypeNode(lhsTy);
      if (uSpec != null) {
        let targetKey = mangleTypeKey(e.typeNode);
        let tag = this.findMemberTag(uSpec, targetKey);
        if (tag >= 0) {
          e.kind = NodeKind.Binary;
          e.op = TK_EQEQ;
          e.left = makeMember(e.left, "tag" as usize, 3, e.line, e.col);
          e.right = makeInt(tag, e.line, e.col);
          e.typeNode = null;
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
    if (k == NodeKind.Cast && e.op == 1 && e.left != null && e.typeNode != null) {
      let lhsTy = inferExprTypeNode(this.prog, this.curFn, e.left, 0);
      let uSpec = this.findTargetUnionForTypeNode(lhsTy);
      if (uSpec != null) {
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
          let cond = newNode(NodeKind.Binary, line, col);
          cond.op = TK_EQEQ;
          cond.left = makeMember(makeIdentView(uName, line, col), "tag" as usize, 3, line, col);
          cond.right = makeInt(tag, line, col);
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
        let cond = newNode(NodeKind.Binary, line, col);
        cond.op = TK_EQEQ;
        cond.left = makeMember(makeIdentView(tmp, line, col), "tag" as usize, 3, line, col);
        cond.right = makeInt(tag, line, col);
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
      let lhsTy = inferExprTypeNode(this.prog, this.curFn, e.left, 0);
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
          (param.hasName(StringView.fromCString("this" as usize)) || param.hasName(StringView.fromCString("self" as usize)))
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
      let cond = s.left;
      let isNeg = false;
      if (cond != null && cond.kind == NodeKind.Unary && cond.op == TK_BANG) {
        isNeg = true;
        cond = cond.left;
      }
      let narrowVar = StringView.new(0, 0);
      let narrowSpec: UnionSpec? = null;
      let narrowTag = -1;
      if (cond != null && cond.kind == NodeKind.Is && cond.left != null && cond.left.kind == NodeKind.Ident && cond.typeNode != null) {
        let lhsTy = inferExprTypeNode(this.prog, this.curFn, cond.left, 0);
        let uSpec = this.findTargetUnionForTypeNode(lhsTy);
        if (uSpec != null) {
          let tag = this.findMemberTag(uSpec, mangleTypeKey(cond.typeNode));
          if (tag >= 0) {
            narrowVar = cond.left.nameView();
            narrowSpec = uSpec;
            narrowTag = tag;
          }
        }
      }

      if (s.left != null) s.left = this.lowerExpr(s.left, depth + 1);

      if (narrowSpec != null && narrowTag >= 0 && narrowVar.len > 0) {
        if (!isNeg) {
          if (s.right != null && !isIfTestingVarIs(s.right, narrowVar)) {
            s.right = substNarrowedStmt(s.right, narrowVar, makeVariantFieldName(narrowTag), 0);
          }
          if (narrowSpec.memberCount == 2 && s.extra != null && !isIfTestingVarIs(s.extra, narrowVar)) {
            s.extra = substNarrowedStmt(s.extra, narrowVar, makeVariantFieldName(1 - narrowTag), 0);
          }
        } else {
          if (narrowSpec.memberCount == 2 && s.right != null && !isIfTestingVarIs(s.right, narrowVar)) {
            s.right = substNarrowedStmt(s.right, narrowVar, makeVariantFieldName(1 - narrowTag), 0);
          }
          if (s.extra != null && !isIfTestingVarIs(s.extra, narrowVar)) {
            s.extra = substNarrowedStmt(s.extra, narrowVar, makeVariantFieldName(narrowTag), 0);
          }
        }
      }

      if (s.right != null) s.right = this.lowerStmt(s.right, depth + 1);
      if (s.extra != null) s.extra = this.lowerStmt(s.extra, depth + 1);
      return s;
    }

    if (k == NodeKind.While) {
      if (s.left != null) s.left = this.lowerExpr(s.left, depth + 1);
      if (s.right != null) s.right = this.lowerStmt(s.right, depth + 1);
      return s;
    }

    if (k == NodeKind.For) {
      if (s.extra != null) s.extra = this.lowerStmt(s.extra, depth + 1);
      if (s.left != null) s.left = this.lowerExpr(s.left, depth + 1);
      if (s.right != null) s.right = this.lowerExpr(s.right, depth + 1);
      if (s.firstChild != null) s.firstChild = this.lowerStmt(s.firstChild, depth + 1);
      return s;
    }

    if (k == NodeKind.Defer) {
      if (s.left != null) s.left = this.lowerStmt(s.left, depth + 1);
      return s;
    }

    return this.lowerExpr(s, depth + 1);
  }

  private lowerBlock(blk: AstNode, depth: i32): void {
    let prev: AstNode? = null;
    let cur = blk.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      let repl = this.lowerStmt(cur, depth + 1);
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
}

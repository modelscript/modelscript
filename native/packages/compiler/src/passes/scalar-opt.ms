// SPDX-License-Identifier: AGPL-3.0-or-later
// Tagged value-struct lowering pass for scalar optionals (`T?` / `opt<T>`).
//
// Lowers every `opt<T>` where `T` is a scalar primitive (`i8`..`u64`, `isize`, `usize`,
// `f32`, `f64`, `bool`) or plain int `enum` (elaborated to a `Newtype` over a scalar) into
// a synthetic tagged value struct:
//   struct __Opt__<T> {
//     hasVal: bool;
//     val: T;
//   }
// Because `0`, `0.0`, and `false` carry `hasVal: true` while `null` carries `hasVal: false`,
// scalar optionals can never confuse a zero payload with `null`.
//
// Runs right after `monomorphProgram` and before `checkEffects`, `analyzeAndLowerAllocations`,
// `lowerThrows`, `lowerUnions`, `lowerValueStructs`, `lowerRaii`, and `checkProgram`.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { TK_AMP, TK_ANDAND, TK_BANG, TK_EQ, TK_EQEQ, TK_NEQ, TK_OROR } from "../parse/tokens";
import {
  AstNode,
  NodeKind,
  appendChild,
  makeBlock,
  makeBool,
  makeField,
  makeIdentView,
  makeInt,
  makeLetView,
  makeMember,
  makeProp,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { findConcreteDecl, inferExprTypeNode } from "./monomorph";

class ScalarOptSpec {
  scalarName: StringView;
  structName: StringView;
  scalarType: AstNode;
  next: ScalarOptSpec?;
}

class NarrowVar {
  name: StringView;
  spec: ScalarOptSpec;
  active: i32;
  next: NarrowVar?;
}

function cloneSimpleType(ty: AstNode): AstNode {
  let cn = newNode(ty.kind, ty.line, ty.col);
  cn.fileId = ty.fileId;
  cn.namePtr = ty.namePtr;
  cn.nameLen = ty.nameLen;
  cn.op = ty.op;
  cn.intVal = ty.intVal;
  cn.intVal64 = ty.intVal64;
  cn.extPtr = ty.extPtr;
  cn.extLen = ty.extLen;
  let ch = ty.firstChild;
  while (ch != null) {
    appendChild(cn, cloneSimpleType(ch));
    ch = ch.next;
  }
  if (ty.right != null) cn.right = cloneSimpleType(ty.right);
  return cn;
}

function isPrimitiveScalarName(name: StringView): bool {
  let len = name.len as i32;
  if (len < 2 || len > 5) return false;
  let c0 = name.data[0] as i32;
  let c1 = name.data[1] as i32;
  if (len == 2) {
    if (c0 == 'i' && c1 == '8') return true;
    if (c0 == 'u' && c1 == '8') return true;
    return false;
  }
  if (len == 3) {
    if (name.equals(StringView.fromCString("i16" as usize))) return true;
    if (name.equals(StringView.fromCString("u16" as usize))) return true;
    if (name.equals(StringView.fromCString("i32" as usize))) return true;
    if (name.equals(StringView.fromCString("u32" as usize))) return true;
    if (name.equals(StringView.fromCString("i64" as usize))) return true;
    if (name.equals(StringView.fromCString("u64" as usize))) return true;
    if (name.equals(StringView.fromCString("f32" as usize))) return true;
    if (name.equals(StringView.fromCString("f64" as usize))) return true;
    return false;
  }
  if (len == 4) {
    return name.equals(StringView.fromCString("bool" as usize));
  }
  if (len == 5) {
    return (
      name.equals(StringView.fromCString("isize" as usize)) ||
      name.equals(StringView.fromCString("usize" as usize))
    );
  }
  return false;
}

function isScalarTypeNode(prog: AstNode, ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.firstChild != null || ty.right != null) return false;
  let name = ty.nameView();
  if (isPrimitiveScalarName(name)) return true;
  // Plain int enum before or after elaboration (lowerEnumDecl turns payload-free enums into Newtype = i32).
  let en = findConcreteDecl(prog, NodeKind.Enum, NodeKind.Enum, ty.namePtr, ty.nameLen);
  if (en != null) {
    let ch = en.firstChild;
    while (ch != null) {
      if (ch.firstChild != null || ch.typeNode != null) return false;
      ch = ch.next;
    }
    return true;
  }
  let curPtr = ty.namePtr;
  let curLen = ty.nameLen;
  let steps = 0;
  while (steps < 12) {
    let nt = findConcreteDecl(prog, NodeKind.Newtype, NodeKind.Newtype, curPtr, curLen);
    if (nt == null) return false;
    let baseTy = nt.typeNode;
    if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.firstChild != null || baseTy.right != null) {
      return false;
    }
    if (isPrimitiveScalarName(baseTy.nameView())) return true;
    curPtr = baseTy.namePtr;
    curLen = baseTy.nameLen;
    steps += 1;
  }
  return false;
}

function underlyingScalarPrimName(prog: AstNode, ty: AstNode): StringView {
  let name = ty.nameView();
  if (isPrimitiveScalarName(name)) return name;
  let curPtr = ty.namePtr;
  let curLen = ty.nameLen;
  let steps = 0;
  while (steps < 12) {
    let nt = findConcreteDecl(prog, NodeKind.Newtype, NodeKind.Newtype, curPtr, curLen);
    if (nt == null) return StringView.fromCString("i32" as usize);
    let baseTy = nt.typeNode;
    if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.firstChild != null) {
      return StringView.fromCString("i32" as usize);
    }
    if (isPrimitiveScalarName(baseTy.nameView())) return baseTy.nameView();
    curPtr = baseTy.namePtr;
    curLen = baseTy.nameLen;
    steps += 1;
  }
  return StringView.fromCString("i32" as usize);
}

function makeOptStructName(scalarName: StringView): StringView {
  let b = new ByteBuffer(scalarName.len + 12);
  b.writeString("__Opt__" as u8*);
  b.writeView(scalarName);
  return b.toView();
}

function makeTypedZero(prog: AstNode, scalarTy: AstNode, line: i32, col: i32): AstNode {
  let name = scalarTy.nameView();
  if (name.equals(StringView.fromCString("bool" as usize))) {
    return makeBool(0, line, col);
  }
  if (name.equals(StringView.fromCString("f64" as usize))) {
    let fn64 = newNode(NodeKind.Float, line, col);
    fn64.floatVal = 0.0;
    fn64.op = 0;
    return fn64;
  }
  if (name.equals(StringView.fromCString("f32" as usize))) {
    let fn32 = newNode(NodeKind.Float, line, col);
    fn32.floatVal = 0.0;
    fn32.op = 1;
    return fn32;
  }
  if (name.equals(StringView.fromCString("i32" as usize))) {
    return makeInt(0, line, col);
  }
  let prim = underlyingScalarPrimName(prog, scalarTy);
  let innerZero: AstNode = makeInt(0, line, col);
  if (prim.equals(StringView.fromCString("bool" as usize))) {
    innerZero = makeBool(0, line, col);
  } else if (prim.equals(StringView.fromCString("f64" as usize))) {
    let z64 = newNode(NodeKind.Float, line, col);
    z64.floatVal = 0.0;
    z64.op = 0;
    innerZero = z64;
  } else if (prim.equals(StringView.fromCString("f32" as usize))) {
    let z32 = newNode(NodeKind.Float, line, col);
    z32.floatVal = 0.0;
    z32.op = 1;
    innerZero = z32;
  }
  let cast = newNode(NodeKind.Cast, line, col);
  cast.left = innerZero;
  cast.typeNode = cloneSimpleType(scalarTy);
  return cast;
}

function makeOptRecordLit(
  prog: AstNode,
  spec: ScalarOptSpec,
  hasVal: bool,
  valExpr: AstNode?,
  line: i32,
  col: i32
): AstNode {
  let lit = newNode(NodeKind.RecordLit, line, col);
  lit.left = makeIdentView(spec.structName, line, col);
  let pHas = makeProp("hasVal" as usize, 6, makeBool(1 if hasVal else 0, line, col), line, col);
  let vNode: AstNode = valExpr if valExpr != null else makeTypedZero(prog, spec.scalarType, line, col);
  vNode.next = null;
  let pVal = makeProp("val" as usize, 3, vNode, line, col);
  appendChild(lit, pHas);
  appendChild(lit, pVal);
  return lit;
}

function isCfrSlotExpr(e: AstNode): bool {
  if (e.kind != NodeKind.Index) return false;
  let arr = e.left;
  if (arr == null || arr.kind != NodeKind.Ident) return false;
  return arr.nameView().startsWith(StringView.fromCString("_cfr_" as usize));
}

function isOptStructRecordLit(expr: AstNode, structName: StringView): bool {
  if (expr.kind != NodeKind.RecordLit) return false;
  let id = expr.left;
  return id != null && id.kind == NodeKind.Ident && id.hasName(structName);
}

function isReceiverParam(p: AstNode): bool {
  return (
    p.hasName(StringView.fromCString("this" as usize)) ||
    p.hasName(StringView.fromCString("self" as usize))
  );
}

function isCoalesceTempName(name: StringView): bool {
  let len = name.len as i32;
  if (len < 5) return false;
  return (
    (name.data[0] as i32) == '_' &&
    (name.data[1] as i32) == '_' &&
    (name.data[2] as i32) == 'n' &&
    (name.data[3] as i32) == 'c'
  );
}

function isOptTypeNode(ty: AstNode?): bool {
  return (
    ty != null &&
    ty.kind == NodeKind.TypeNamed &&
    ty.firstChild != null &&
    ty.hasName(StringView.fromCString("opt" as usize))
  );
}

function isSizeofOrAlignofCall(node: AstNode): bool {
  if (node.kind != NodeKind.Call) return false;
  let callee = node.left;
  if (callee == null || callee.kind != NodeKind.Ident) return false;
  return (
    callee.hasName(StringView.fromCString("sizeof" as usize)) ||
    callee.hasName(StringView.fromCString("alignof" as usize))
  );
}

class ScalarOptPass {
  private prog: AstNode;
  private specs: ScalarOptSpec?;
  private curFn: AstNode?;
  private narrowed: NarrowVar?;
  private tmpCounter: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.specs = null;
    this.curFn = null;
    this.narrowed = null;
    this.tmpCounter = 0;
  }

  private freshTmpName(): StringView {
    let b = new ByteBuffer(16);
    b.writeString("__so_" as u8*);
    b.writeDecimalI32(this.tmpCounter);
    this.tmpCounter += 1;
    return b.toView();
  }

  private findSpecByScalarName(name: StringView): ScalarOptSpec? {
    let cur = this.specs;
    while (cur != null) {
      if (cur.scalarName.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findSpecByStructName(name: StringView): ScalarOptSpec? {
    let cur = this.specs;
    while (cur != null) {
      if (cur.structName.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private specForTypeNode(ty: AstNode?): ScalarOptSpec? {
    if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return null;
    return this.findSpecByStructName(ty.nameView());
  }

  private ensureSpec(scalarTy: AstNode): ScalarOptSpec {
    let sName = scalarTy.nameView();
    let existing = this.findSpecByScalarName(sName);
    if (existing != null) return existing;

    let stName = makeOptStructName(sName);
    let tyCopy = cloneSimpleType(scalarTy);
    let spec = ScalarOptSpec {
      scalarName: sName,
      structName: stName,
      scalarType: tyCopy,
      next: this.specs,
    };
    this.specs = spec;

    // Synthesize: struct __Opt__<T> { hasVal: bool; val: T; }
    let line = scalarTy.line;
    let col = scalarTy.col;
    let st = newNode(NodeKind.Struct, line, col);
    st.fileId = scalarTy.fileId;
    st.namePtr = stName.data as usize;
    st.nameLen = stName.len as i32;
    appendChild(st, makeField("hasVal" as usize, 6, makeType("bool" as usize, 4, line, col), line, col));
    appendChild(st, makeField("val" as usize, 3, cloneSimpleType(tyCopy), line, col));
    appendChild(this.prog, st);
    return spec;
  }

  // Pass 1: Rewrite all `opt<ScalarT>` type nodes bottom-up across the entire AST.
  private rewriteTypesInNode(node: AstNode?, depth: i32): void {
    let p = node;
    while (p != null && depth < 160) {
      let n = p;
      // Rewrite children first so `opt<opt<i32>>` lowers inner `opt<i32>` -> `__Opt__i32`
      // and leaves outer `opt<__Opt__i32>` as a nullable value-struct pointer.
      if (n.typeNode != null) this.rewriteTypesInNode(n.typeNode, depth + 1);
      if (n.throwsType != null) this.rewriteTypesInNode(n.throwsType, depth + 1);
      if (n.left != null) this.rewriteTypesInNode(n.left, depth + 1);
      if (n.right != null) this.rewriteTypesInNode(n.right, depth + 1);
      if (n.extra != null) this.rewriteTypesInNode(n.extra, depth + 1);
      if (n.firstChild != null) this.rewriteTypesInNode(n.firstChild, depth + 1);

      if (n.kind == NodeKind.TypeNamed && isOptTypeNode(n)) {
        let inner = n.firstChild;
        if (inner != null && isScalarTypeNode(this.prog, inner)) {
          let spec = this.ensureSpec(inner);
          n.namePtr = spec.structName.data as usize;
          n.nameLen = spec.structName.len as i32;
          n.firstChild = null;
          n.right = null;
        }
      }
      p = n.next;
    }
  }

  private findNarrowed(name: StringView): ScalarOptSpec? {
    let cur = this.narrowed;
    while (cur != null) {
      if (cur.name.equals(name)) {
        if (cur.active != 0) return cur.spec;
        return null;
      }
      cur = cur.next;
    }
    return null;
  }

  private pushNarrowed(head: NarrowVar?, name: StringView, spec: ScalarOptSpec): NarrowVar {
    return NarrowVar { name: name, spec: spec, active: 1, next: head };
  }

  private pushDisabledNarrow(head: NarrowVar?, name: StringView): NarrowVar? {
    let cur = head;
    while (cur != null) {
      if (cur.name.equals(name)) {
        if (cur.active == 0) return head;
        let dummy = cur.spec;
        return NarrowVar { name: name, spec: dummy, active: 0, next: head };
      }
      cur = cur.next;
    }
    return head;
  }

  private inferOptSpecOfExpr(expr: AstNode?): ScalarOptSpec? {
    if (expr == null) return null;
    if (expr.kind == NodeKind.Null) return null;
    if (expr.kind == NodeKind.RecordLit && expr.left != null && expr.left.kind == NodeKind.Ident) {
      return this.findSpecByStructName(expr.left.nameView());
    }
    // If an Ident is currently narrowed, its effective type is the unwrapped scalar, not `__Opt__T`.
    if (expr.kind == NodeKind.Ident && this.findNarrowed(expr.nameView()) != null) {
      return null;
    }
    let ty = inferExprTypeNode(this.prog, this.curFn, expr, 0);
    return this.specForTypeNode(ty);
  }

  private inferRawOptSpecOfIdent(ident: AstNode): ScalarOptSpec? {
    if (ident.kind != NodeKind.Ident) return null;
    let ty = inferExprTypeNode(this.prog, this.curFn, ident, 0);
    return this.specForTypeNode(ty);
  }

  private collectNonNullFromCond(cond: AstNode?, whenTrue: bool, head: NarrowVar?): NarrowVar? {
    if (cond == null) return head;
    let k = cond.kind;
    if (k == NodeKind.Unary && cond.op == TK_BANG) {
      return this.collectNonNullFromCond(cond.left, !whenTrue, head);
    }
    if (k == NodeKind.Binary) {
      if (whenTrue && cond.op == TK_ANDAND) {
        let h1 = this.collectNonNullFromCond(cond.left, true, head);
        return this.collectNonNullFromCond(cond.right, true, h1);
      }
      if (!whenTrue && cond.op == TK_OROR) {
        let h2 = this.collectNonNullFromCond(cond.left, false, head);
        return this.collectNonNullFromCond(cond.right, false, h2);
      }
      if ((whenTrue && cond.op == TK_NEQ) || (!whenTrue && cond.op == TK_EQEQ)) {
        let cl = cond.left;
        let cr = cond.right;
        if (cl != null && cr != null) {
          if (cl.kind == NodeKind.Ident && cr.kind == NodeKind.Null) {
            let sp = this.inferOptSpecOfExpr(cl);
            if (sp != null) return this.pushNarrowed(head, cl.nameView(), sp);
          } else if (cr.kind == NodeKind.Ident && cl.kind == NodeKind.Null) {
            let sp2 = this.inferOptSpecOfExpr(cr);
            if (sp2 != null) return this.pushNarrowed(head, cr.nameView(), sp2);
          }
        }
      }
    }
    return head;
  }

  private stmtAlwaysExits(stmt: AstNode?, depth: i32): bool {
    if (stmt == null || depth > 48) return false;
    let k = stmt.kind;
    if (k == NodeKind.Return || k == NodeKind.Break || k == NodeKind.Continue || k == NodeKind.Throw) {
      return true;
    }
    if (k == NodeKind.Block) {
      let cur = stmt.firstChild;
      while (cur != null) {
        if (this.stmtAlwaysExits(cur, depth + 1)) return true;
        cur = cur.next;
      }
      return false;
    }
    if (k == NodeKind.If && stmt.extra != null) {
      return (
        this.stmtAlwaysExits(stmt.right, depth + 1) &&
        this.stmtAlwaysExits(stmt.extra, depth + 1)
      );
    }
    return false;
  }

  private collectMutatedVarsInStmt(stmt: AstNode?, head: NarrowVar?, depth: i32): NarrowVar? {
    if (stmt == null || depth > 64) return head;
    let acc = head;
    let p: AstNode? = stmt;
    while (p != null) {
      let n = p;
      let k = n.kind;
      if (k == NodeKind.Assign) {
        let nl = n.left;
        if (nl != null && nl.kind == NodeKind.Ident) {
          acc = this.pushDisabledNarrow(acc, nl.nameView());
        }
      } else if (k == NodeKind.Let && n.nameLen > 0) {
        acc = this.pushDisabledNarrow(acc, n.nameView());
      } else {
        if (n.left != null) acc = this.collectMutatedVarsInStmt(n.left, acc, depth + 1);
        if (n.right != null) acc = this.collectMutatedVarsInStmt(n.right, acc, depth + 1);
        if (n.extra != null && (k == NodeKind.If || k == NodeKind.Ternary || k == NodeKind.For)) {
          acc = this.collectMutatedVarsInStmt(n.extra, acc, depth + 1);
        }
        if (n.firstChild != null) acc = this.collectMutatedVarsInStmt(n.firstChild, acc, depth + 1);
      }
      p = n.next;
    }
    return acc;
  }

  private makeHasValCheck(optExpr: AstNode, spec: ScalarOptSpec, negate: bool, line: i32, col: i32): AstNode {
    if (optExpr.kind == NodeKind.Ident) {
      let mem = makeMember(optExpr, "hasVal" as usize, 6, line, col);
      if (negate) {
        let bang = newNode(NodeKind.Unary, line, col);
        bang.op = TK_BANG;
        bang.left = mem;
        return bang;
      }
      return mem;
    }
    let tmp = this.freshTmpName();
    let blk = makeBlock(line, col);
    let letN = makeLetView(tmp, optExpr, line, col);
    letN.typeNode = makeTypeView(spec.structName, line, col);
    appendChild(blk, letN);
    let mem2 = makeMember(makeIdentView(tmp, line, col), "hasVal" as usize, 6, line, col);
    if (negate) {
      let bang2 = newNode(NodeKind.Unary, line, col);
      bang2.op = TK_BANG;
      bang2.left = mem2;
      appendChild(blk, bang2);
    } else {
      appendChild(blk, mem2);
    }
    return blk;
  }

  private makeCompareOptToScalar(
    optExpr: AstNode,
    otherExpr: AstNode,
    spec: ScalarOptSpec,
    isNeq: bool,
    optOnLeft: bool,
    line: i32,
    col: i32
  ): AstNode {
    let cmpOp = TK_NEQ if isNeq else TK_EQEQ;
    let joinOp = TK_OROR if isNeq else TK_ANDAND;
    if (optExpr.kind == NodeKind.Ident) {
      let vName = optExpr.nameView();
      let hasMem = makeMember(optExpr, "hasVal" as usize, 6, line, col);
      let leftCheck: AstNode = hasMem;
      if (isNeq) {
        let bang = newNode(NodeKind.Unary, line, col);
        bang.op = TK_BANG;
        bang.left = hasMem;
        leftCheck = bang;
      }
      let valMem = makeMember(makeIdentView(vName, line, col), "val" as usize, 3, line, col);
      let cmp = newNode(NodeKind.Binary, line, col);
      cmp.op = cmpOp;
      cmp.left = valMem if optOnLeft else otherExpr;
      cmp.right = otherExpr if optOnLeft else valMem;
      let res = newNode(NodeKind.Binary, line, col);
      res.op = joinOp;
      res.left = leftCheck;
      res.right = cmp;
      return res;
    }
    let tmp = this.freshTmpName();
    let blk = makeBlock(line, col);
    let letN = makeLetView(tmp, optExpr, line, col);
    letN.typeNode = makeTypeView(spec.structName, line, col);
    appendChild(blk, letN);
    let hasMem2 = makeMember(makeIdentView(tmp, line, col), "hasVal" as usize, 6, line, col);
    let leftCheck2: AstNode = hasMem2;
    if (isNeq) {
      let bang2 = newNode(NodeKind.Unary, line, col);
      bang2.op = TK_BANG;
      bang2.left = hasMem2;
      leftCheck2 = bang2;
    }
    let valMem2 = makeMember(makeIdentView(tmp, line, col), "val" as usize, 3, line, col);
    let cmp2 = newNode(NodeKind.Binary, line, col);
    cmp2.op = cmpOp;
    cmp2.left = valMem2 if optOnLeft else otherExpr;
    cmp2.right = otherExpr if optOnLeft else valMem2;
    let res2 = newNode(NodeKind.Binary, line, col);
    res2.op = joinOp;
    res2.left = leftCheck2;
    res2.right = cmp2;
    appendChild(blk, res2);
    return blk;
  }

  private wrapIfNeeded(expr: AstNode, expected: AstNode?): AstNode {
    let spec = this.specForTypeNode(expected);
    if (spec == null) return expr;
    if (expr.kind == NodeKind.Null) {
      return makeOptRecordLit(this.prog, spec, false, null, expr.line, expr.col);
    }
    if (isOptStructRecordLit(expr, spec.structName)) return expr;
    let ty = inferExprTypeNode(this.prog, this.curFn, expr, 0);
    if (ty != null && ty.kind == NodeKind.TypeNamed && ty.firstChild == null && ty.hasName(spec.structName)) {
      return expr;
    }
    return makeOptRecordLit(this.prog, spec, true, expr, expr.line, expr.col);
  }

  private resolveCallCalleeFn(call: AstNode): AstNode? {
    let callee = call.left;
    if (callee == null) return null;
    if (callee.kind == NodeKind.Ident) {
      return findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
    }
    if (callee.kind == NodeKind.Member && callee.left != null) {
      let base = callee.left;
      if (base.kind == NodeKind.Ident) {
        let sName = base.nameView();
        let mName = callee.nameView();
        let b = new ByteBuffer(sName.len + mName.len + 4);
        b.writeView(sName);
        b.writeString("_" as u8*);
        b.writeView(mName);
        let staticName = b.toView();
        let sFn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, staticName.data as usize, staticName.len as i32);
        if (sFn != null) return sFn;
      }
      let baseTy = inferExprTypeNode(this.prog, this.curFn, base, 0);
      if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null) {
        let clsName = baseTy.nameView();
        let steps = 0;
        while (steps < 32) {
          let mName2 = callee.nameView();
          let mb = new ByteBuffer(clsName.len + mName2.len + 4);
          mb.writeView(clsName);
          mb.writeString("_" as u8*);
          mb.writeView(mName2);
          let fullName = mb.toView();
          let mFn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, fullName.data as usize, fullName.len as i32);
          if (mFn != null) return mFn;
          let cls = findConcreteDecl(this.prog, NodeKind.Class, NodeKind.Class, clsName.data as usize, clsName.len as i32);
          if (cls == null) break;
          let superTy = cls.right;
          if (superTy == null || superTy.kind != NodeKind.TypeNamed || superTy.nameLen <= 0) break;
          let nextName = superTy.nameView();
          if (nextName.equals(clsName)) break;
          clsName = nextName;
          steps += 1;
        }
      }
    }
    return null;
  }

  private resolveConstructorFn(className: StringView): AstNode? {
    let b = new ByteBuffer(className.len + 16);
    b.writeView(className);
    b.writeString("_constructor" as u8*);
    let cname = b.toView();
    return findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, cname.data as usize, cname.len as i32);
  }

  private lowerCallArgs(call: AstNode, paramHead: AstNode?, skipReceiver: bool, depth: i32): void {
    let p = paramHead;
    if (skipReceiver && p != null && p.kind == NodeKind.Param && isReceiverParam(p)) {
      p = p.next;
    }
    let prev: AstNode? = null;
    let arg = call.firstChild;
    while (arg != null) {
      let nxt = arg.next;
      arg.next = null;
      let expected: AstNode? = null;
      if (p != null && p.kind == NodeKind.Param) {
        expected = p.typeNode;
        p = p.next;
      }
      let repl = this.lowerExpr(arg, expected, false, depth + 1);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) call.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      } else {
        arg.next = nxt;
        prev = arg;
      }
      arg = nxt;
    }
  }

  private lowerIndirectCallArgs(call: AstNode, fnTy: AstNode, depth: i32): void {
    let pt = fnTy.firstChild;
    let prev: AstNode? = null;
    let arg = call.firstChild;
    while (arg != null) {
      let nxt = arg.next;
      arg.next = null;
      let expected: AstNode? = pt;
      if (pt != null) pt = pt.next;
      let repl = this.lowerExpr(arg, expected, false, depth + 1);
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) call.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      } else {
        arg.next = nxt;
        prev = arg;
      }
      arg = nxt;
    }
  }

  private inferTernaryExpectedSpec(thenE: AstNode?, elseE: AstNode?): ScalarOptSpec? {
    let thenSpec = this.inferOptSpecOfExpr(thenE);
    let elseSpec = this.inferOptSpecOfExpr(elseE);
    if (thenSpec != null && elseSpec == null) return thenSpec;
    if (elseSpec != null && thenSpec == null) return elseSpec;
    return null;
  }

  private lowerExpr(expr: AstNode?, expected: AstNode?, isLhs: bool, depth: i32): AstNode? {
    if (expr == null || depth > 128) return expr;
    let e = expr;
    let k = e.kind;

    if (k == NodeKind.Null) {
      if (!isLhs) return this.wrapIfNeeded(e, expected);
      return e;
    }

    if (k == NodeKind.Ident) {
      if (!isLhs) {
        let sp = this.findNarrowed(e.nameView());
        if (sp != null) {
          let unwrapped = makeMember(e, "val" as usize, 3, e.line, e.col);
          return this.wrapIfNeeded(unwrapped, expected);
        }
        return this.wrapIfNeeded(e, expected);
      }
      return e;
    }

    if (k == NodeKind.Block) {
      this.lowerBlock(e, expected, depth + 1);
      return e;
    }

    if (k == NodeKind.Ternary) {
      let saved = this.narrowed;
      let thenVars = this.collectNonNullFromCond(e.left, true, saved);
      let elseVars = this.collectNonNullFromCond(e.left, false, saved);
      if (e.left != null) e.left = this.lowerExpr(e.left, null, false, depth + 1);

      let effExp: AstNode? = expected;
      if (effExp == null) {
        // Check branch types after taking narrowing into account (so `a ?? 99` stays `i32`,
        // while `a ?? b` with `b: i32?` lifts `a.val` to `__Opt__i32`).
        this.narrowed = thenVars;
        let ts = this.inferOptSpecOfExpr(e.right);
        this.narrowed = elseVars;
        let es = this.inferOptSpecOfExpr(e.extra);
        this.narrowed = saved;
        if (ts != null && es == null && e.extra != null) {
          if (e.extra.kind == NodeKind.Null) effExp = makeTypeView(ts.structName, e.line, e.col);
        } else if (es != null && ts == null) {
          let er = e.right;
          if (er != null) {
            let rTy = inferExprTypeNode(this.prog, this.curFn, er, 0);
            if (er.kind == NodeKind.Null || (rTy != null && rTy.kind == NodeKind.TypeNamed && rTy.hasName(es.scalarName))) {
              effExp = makeTypeView(es.structName, e.line, e.col);
            }
          }
        }
      }

      this.narrowed = thenVars;
      if (e.right != null) e.right = this.lowerExpr(e.right, effExp, false, depth + 1);
      this.narrowed = elseVars;
      if (e.extra != null) e.extra = this.lowerExpr(e.extra, effExp, false, depth + 1);
      this.narrowed = saved;
      return e;
    }

    if (k == NodeKind.Try && e.op == 2) {
      if (e.left != null) e.left = this.lowerExpr(e.left, expected, false, depth + 1);
      if (e.right != null) e.right = this.lowerExpr(e.right, expected, false, depth + 1);
      return e;
    }

    if (k == NodeKind.Try) {
      if (e.left != null) e.left = this.lowerExpr(e.left, expected, false, depth + 1);
      if (e.right != null) e.right = this.lowerStmt(e.right, depth + 1);
      return e;
    }

    if (k == NodeKind.Binary) {
      if (e.op == TK_ANDAND || e.op == TK_OROR) {
        let saved = this.narrowed;
        let rhsVars = this.collectNonNullFromCond(e.left, e.op == TK_ANDAND, saved);
        if (e.left != null) e.left = this.lowerExpr(e.left, null, false, depth + 1);
        this.narrowed = rhsVars;
        if (e.right != null) e.right = this.lowerExpr(e.right, null, false, depth + 1);
        this.narrowed = saved;
        return e;
      }

      if (e.op == TK_EQEQ || e.op == TK_NEQ) {
        let bl = e.left;
        let br = e.right;
        if (bl != null && br != null) {
          let isNeq = e.op == TK_NEQ;
          // Handle `x == null` / `x != null` (including when `x` is already narrowed to non-null).
          if (br.kind == NodeKind.Null && bl.kind == NodeKind.Ident && this.findNarrowed(bl.nameView()) != null) {
            return makeBool(1 if isNeq else 0, e.line, e.col);
          }
          if (bl.kind == NodeKind.Null && br.kind == NodeKind.Ident && this.findNarrowed(br.nameView()) != null) {
            return makeBool(1 if isNeq else 0, e.line, e.col);
          }
          let loweredL = this.lowerExpr(bl, null, false, depth + 1);
          let loweredR = this.lowerExpr(br, null, false, depth + 1);
          e.left = loweredL;
          e.right = loweredR;
          if (loweredL != null && loweredR != null) {
            let lSpec = this.inferOptSpecOfExpr(loweredL);
            let rSpec = this.inferOptSpecOfExpr(loweredR);
            if (lSpec != null && loweredR.kind == NodeKind.Null) {
              return this.makeHasValCheck(loweredL, lSpec, !isNeq, e.line, e.col);
            }
            if (rSpec != null && loweredL.kind == NodeKind.Null) {
              return this.makeHasValCheck(loweredR, rSpec, !isNeq, e.line, e.col);
            }
            // Handle `optExpr == scalarVal` / `optExpr != scalarVal` (e.g. `s1 != 77`).
            if (lSpec != null && rSpec == null && loweredR.kind != NodeKind.Null) {
              return this.makeCompareOptToScalar(loweredL, loweredR, lSpec, isNeq, true, e.line, e.col);
            }
            if (rSpec != null && lSpec == null && loweredL.kind != NodeKind.Null) {
              return this.makeCompareOptToScalar(loweredR, loweredL, rSpec, isNeq, false, e.line, e.col);
            }
          }
          if (!isLhs) return this.wrapIfNeeded(e, expected);
          return e;
        }
      }

      if (e.left != null) e.left = this.lowerExpr(e.left, null, false, depth + 1);
      if (e.right != null) e.right = this.lowerExpr(e.right, null, false, depth + 1);
      if (!isLhs) return this.wrapIfNeeded(e, expected);
      return e;
    }

    if (k == NodeKind.Unary) {
      let innerIsLhs = e.op == TK_AMP;
      if (e.left != null) e.left = this.lowerExpr(e.left, null, innerIsLhs, depth + 1);
      if (!isLhs) return this.wrapIfNeeded(e, expected);
      return e;
    }

    if (k == NodeKind.Assign) {
      let nl = e.left;
      if (nl != null) e.left = this.lowerExpr(nl, null, true, depth + 1);
      let lhsTy: AstNode? = null;
      if (e.op == TK_EQ && e.left != null) {
        lhsTy = inferExprTypeNode(this.prog, this.curFn, e.left, 0);
      }
      if (e.right != null) e.right = this.lowerExpr(e.right, lhsTy, false, depth + 1);
      return e;
    }

    if (k == NodeKind.Member) {
      if (e.left != null) e.left = this.lowerExpr(e.left, null, false, depth + 1);
      if (!isLhs) return this.wrapIfNeeded(e, expected);
      return e;
    }

    if (k == NodeKind.Index) {
      if (e.left != null) e.left = this.lowerExpr(e.left, null, false, depth + 1);
      if (e.right != null) e.right = this.lowerExpr(e.right, null, false, depth + 1);
      if (!isLhs) return this.wrapIfNeeded(e, expected);
      return e;
    }

    if (k == NodeKind.Cast) {
      if (e.left != null) e.left = this.lowerExpr(e.left, null, false, depth + 1);
      let castSpec = this.specForTypeNode(e.typeNode);
      if (castSpec != null && e.op == 0 && e.left != null) {
        let el = e.left;
        if (!isCfrSlotExpr(el)) {
          if (el.kind == NodeKind.Null) {
            return makeOptRecordLit(this.prog, castSpec, false, null, e.line, e.col);
          }
          let elTy = inferExprTypeNode(this.prog, this.curFn, el, 0);
          if (elTy != null && elTy.kind == NodeKind.TypeNamed && elTy.firstChild == null && elTy.hasName(castSpec.scalarName)) {
            return makeOptRecordLit(this.prog, castSpec, true, el, e.line, e.col);
          }
        }
      }
      if (!isLhs) return this.wrapIfNeeded(e, expected);
      return e;
    }

    if (k == NodeKind.Is) {
      if (e.left != null) e.left = this.lowerExpr(e.left, null, false, depth + 1);
      return e;
    }

    if (k == NodeKind.Call) {
      if (isSizeofOrAlignofCall(e)) return e;
      let callee = e.left;
      let isMethod = callee != null && callee.kind == NodeKind.Member;
      let calleeFn = this.resolveCallCalleeFn(e);
      if (callee != null) e.left = this.lowerExpr(callee, null, false, depth + 1);
      if (calleeFn != null) {
        let skipRecv = isMethod;
        this.lowerCallArgs(e, calleeFn.firstChild, skipRecv, depth);
      } else if (e.left != null) {
        let calleeTy = inferExprTypeNode(this.prog, this.curFn, e.left, 0);
        if (calleeTy != null && calleeTy.kind == NodeKind.TypeNamed && calleeTy.hasName(StringView.fromCString("Fn" as usize))) {
          this.lowerIndirectCallArgs(e, calleeTy, depth);
        } else {
          this.lowerCallArgs(e, null, false, depth);
        }
      }
      if (!isLhs) return this.wrapIfNeeded(e, expected);
      return e;
    }

    if (k == NodeKind.NewExpr) {
      let ntn = e.typeNode;
      let ctorFn: AstNode? = null;
      if (ntn != null && ntn.kind == NodeKind.TypeNamed && ntn.firstChild == null) {
        ctorFn = this.resolveConstructorFn(ntn.nameView());
      }
      if (ctorFn != null) {
        this.lowerCallArgs(e, ctorFn.firstChild, true, depth);
      } else {
        this.lowerCallArgs(e, null, false, depth);
      }
      return e;
    }

    if (k == NodeKind.RecordLit) {
      let rid = e.left;
      let decl: AstNode? = null;
      if (rid != null && rid.kind == NodeKind.Ident) {
        if (this.findSpecByStructName(rid.nameView()) != null) {
          // Already lowered `__Opt__<T>` record literal; leave props intact.
          return e;
        }
        decl = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, rid.namePtr, rid.nameLen);
      }
      let prop = e.firstChild;
      while (prop != null) {
        if (prop.kind == NodeKind.Prop && prop.right != null) {
          let fTy: AstNode? = null;
          if (decl != null) {
            let pName = prop.nameView();
            let f = decl.firstChild;
            while (f != null) {
              if (f.kind == NodeKind.Field && f.hasName(pName)) {
                fTy = f.typeNode;
                break;
              }
              f = f.next;
            }
          }
          prop.right = this.lowerExpr(prop.right, fTy, false, depth + 1);
        }
        prop = prop.next;
      }
      return e;
    }

    if (k == NodeKind.ArrayLit) {
      let elemExp: AstNode? = null;
      if (expected != null && expected.kind == NodeKind.TypeNamed && expected.hasName(StringView.fromCString("__array" as usize))) {
        elemExp = expected.firstChild;
      }
      let prev: AstNode? = null;
      let ch = e.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        ch.next = null;
        let repl = this.lowerExpr(ch, elemExp, false, depth + 1);
        if (repl != null) {
          repl.next = nxt;
          if (prev == null) e.firstChild = repl;
          else prev.next = repl;
          prev = repl;
        } else {
          ch.next = nxt;
          prev = ch;
        }
        ch = nxt;
      }
      return e;
    }

    if (!isLhs) return this.wrapIfNeeded(e, expected);
    return e;
  }

  private lowerStmt(stmt: AstNode?, depth: i32): AstNode? {
    if (stmt == null || depth > 128) return stmt;
    let s = stmt;
    let k = s.kind;

    if (k == NodeKind.Block) {
      this.lowerBlock(s, null, depth + 1);
      return s;
    }

    if (k == NodeKind.Let) {
      let sr = s.right;
      if (sr != null) {
        // Preserve `__Opt__T` type on coalesce temporaries (`let _nc_K = a;`) when `a` is already narrowed.
        if (isCoalesceTempName(s.nameView()) && sr.kind == NodeKind.Ident) {
          let sp = this.findNarrowed(sr.nameView());
          if (sp != null) {
            let valMem = makeMember(sr, "val" as usize, 3, sr.line, sr.col);
            s.right = makeOptRecordLit(this.prog, sp, true, valMem, sr.line, sr.col);
            return s;
          }
        }
        s.right = this.lowerExpr(sr, s.typeNode, false, depth + 1);
      }
      return s;
    }

    if (k == NodeKind.Return) {
      if (s.left != null) {
        let cf = this.curFn;
        let retExp: AstNode? = cf.extra if cf != null else null;
        s.left = this.lowerExpr(s.left, retExp, false, depth + 1);
      }
      return s;
    }

    if (k == NodeKind.ExprStmt || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      if (s.left != null) s.left = this.lowerExpr(s.left, null, false, depth + 1);
      return s;
    }

    if (k == NodeKind.If) {
      let saved = this.narrowed;
      let thenVars = this.collectNonNullFromCond(s.left, true, saved);
      let elseVars = this.collectNonNullFromCond(s.left, false, saved);
      if (s.left != null) s.left = this.lowerExpr(s.left, null, false, depth + 1);
      this.narrowed = thenVars;
      if (s.right != null) s.right = this.lowerStmt(s.right, depth + 1);
      this.narrowed = elseVars;
      if (s.extra != null) s.extra = this.lowerStmt(s.extra, depth + 1);
      this.narrowed = saved;
      return s;
    }

    if (k == NodeKind.While) {
      let saved = this.narrowed;
      let bodyVars = this.collectNonNullFromCond(s.left, true, saved);
      if (s.left != null) s.left = this.lowerExpr(s.left, null, false, depth + 1);
      this.narrowed = bodyVars;
      if (s.right != null) s.right = this.lowerStmt(s.right, depth + 1);
      this.narrowed = this.collectMutatedVarsInStmt(s.right, saved, 0);
      return s;
    }

    if (k == NodeKind.For) {
      let saved = this.narrowed;
      if (s.extra != null) s.extra = this.lowerStmt(s.extra, depth + 1);
      let bodyVars = this.collectNonNullFromCond(s.left, true, this.narrowed);
      if (s.left != null) s.left = this.lowerExpr(s.left, null, false, depth + 1);
      this.narrowed = bodyVars;
      if (s.firstChild != null) s.firstChild = this.lowerStmt(s.firstChild, depth + 1);
      if (s.right != null) s.right = this.lowerExpr(s.right, null, false, depth + 1);
      this.narrowed = this.collectMutatedVarsInStmt(s.firstChild, saved, 0);
      return s;
    }

    if (k == NodeKind.Defer) {
      if (s.left != null) s.left = this.lowerStmt(s.left, depth + 1);
      return s;
    }

    return this.lowerExpr(s, null, false, depth + 1);
  }

  private lowerBlock(blk: AstNode, lastExpected: AstNode?, depth: i32): void {
    let saved = this.narrowed;
    let prev: AstNode? = null;
    let cur = blk.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      let isLast = nxt == null;

      let exitVars: NarrowVar? = this.narrowed;
      if (cur.kind == NodeKind.If && cur.extra == null && this.stmtAlwaysExits(cur.right, 0)) {
        exitVars = this.collectNonNullFromCond(cur.left, false, this.narrowed);
      }

      let repl: AstNode? = null;
      if (isLast && lastExpected != null) {
        if (cur.kind == NodeKind.ExprStmt && cur.left != null) {
          cur.left = this.lowerExpr(cur.left, lastExpected, false, depth + 1);
          repl = cur;
        } else if (
          cur.kind != NodeKind.Let &&
          cur.kind != NodeKind.Return &&
          cur.kind != NodeKind.If &&
          cur.kind != NodeKind.While &&
          cur.kind != NodeKind.For &&
          cur.kind != NodeKind.Defer &&
          cur.kind != NodeKind.Break &&
          cur.kind != NodeKind.Continue &&
          cur.kind != NodeKind.Throw
        ) {
          repl = this.lowerExpr(cur, lastExpected, false, depth + 1);
        } else {
          repl = this.lowerStmt(cur, depth + 1);
        }
      } else {
        repl = this.lowerStmt(cur, depth + 1);
      }

      if (repl != null) {
        repl.next = nxt;
        if (prev == null) blk.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      }

      // Apply early-exit narrowing, shadowing, and reassignment invalidation for subsequent statements.
      if (cur.kind == NodeKind.If && cur.extra == null && this.stmtAlwaysExits(cur.right, 0)) {
        this.narrowed = exitVars;
      } else if (cur.kind == NodeKind.If) {
        this.narrowed = this.collectMutatedVarsInStmt(cur.right, this.narrowed, 0);
        this.narrowed = this.collectMutatedVarsInStmt(cur.extra, this.narrowed, 0);
      } else if (cur.kind == NodeKind.Let && cur.nameLen > 0) {
        this.narrowed = this.pushDisabledNarrow(this.narrowed, cur.nameView());
      } else if (cur.kind == NodeKind.ExprStmt && cur.left != null) {
        let el = cur.left;
        if (el.kind == NodeKind.Assign && el.left != null && el.left.kind == NodeKind.Ident) {
          this.narrowed = this.pushDisabledNarrow(this.narrowed, el.left.nameView());
        }
      } else if (cur.kind == NodeKind.Assign && cur.left != null && cur.left.kind == NodeKind.Ident) {
        this.narrowed = this.pushDisabledNarrow(this.narrowed, cur.left.nameView());
      }

      cur = nxt;
    }
    this.narrowed = saved;
  }

  private syncClosureReturnIfNeeded(expr: AstNode?, expected: AstNode?): void {
    if (expr == null || expected == null) return;
    if (expr.kind != NodeKind.Cast || expr.extLen <= 0) return;
    if (expected.kind != NodeKind.TypeNamed || !expected.hasName(StringView.fromCString("Fn" as usize))) return;
    let expRet = expected.right;
    let spec = this.specForTypeNode(expRet);
    if (spec == null) return;
    let castTy = expr.typeNode;
    if (castTy == null || castTy.kind != NodeKind.TypeNamed || !castTy.hasName(StringView.fromCString("Fn" as usize))) return;
    let curRet = castTy.right;
    if (curRet != null && curRet.kind == NodeKind.TypeNamed && curRet.firstChild == null && curRet.hasName(spec.structName)) {
      return;
    }
    castTy.right = makeTypeView(spec.structName, castTy.line, castTy.col);
    let lamFn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, expr.extPtr, expr.extLen);
    if (lamFn != null) {
      lamFn.extra = makeTypeView(spec.structName, lamFn.line, lamFn.col);
    }
  }

  private syncClosuresInNode(node: AstNode?, depth: i32): void {
    let p: AstNode? = node;
    while (p != null && depth < 128) {
      let n = p;
      let k = n.kind;
      if (k == NodeKind.Let) {
        if (n.typeNode != null && n.right != null) {
          this.syncClosureReturnIfNeeded(n.right, n.typeNode);
        }
      } else if (k == NodeKind.Return) {
        let cf = this.curFn;
        if (cf != null && cf.extra != null && n.left != null) {
          this.syncClosureReturnIfNeeded(n.left, cf.extra);
        }
      } else if (k == NodeKind.Assign && n.op == TK_EQ && n.left != null && n.right != null) {
        let lhsTy = inferExprTypeNode(this.prog, this.curFn, n.left, 0);
        this.syncClosureReturnIfNeeded(n.right, lhsTy);
      } else if (k == NodeKind.Call && !isSizeofOrAlignofCall(n)) {
        let callee = n.left;
        let isMethod = callee != null && callee.kind == NodeKind.Member;
        let calleeFn = this.resolveCallCalleeFn(n);
        if (calleeFn != null) {
          let pm = calleeFn.firstChild;
          if (isMethod && pm != null && pm.kind == NodeKind.Param && isReceiverParam(pm)) pm = pm.next;
          let arg = n.firstChild;
          while (arg != null && pm != null) {
            if (pm.kind == NodeKind.Param) {
              this.syncClosureReturnIfNeeded(arg, pm.typeNode);
              pm = pm.next;
            }
            arg = arg.next;
          }
        }
      } else if (k == NodeKind.NewExpr && n.typeNode != null && n.typeNode.kind == NodeKind.TypeNamed && n.typeNode.firstChild == null) {
        let ctorFn = this.resolveConstructorFn(n.typeNode.nameView());
        if (ctorFn != null) {
          let pm2 = ctorFn.firstChild;
          if (pm2 != null && pm2.kind == NodeKind.Param && isReceiverParam(pm2)) pm2 = pm2.next;
          let arg2 = n.firstChild;
          while (arg2 != null && pm2 != null) {
            if (pm2.kind == NodeKind.Param) {
              this.syncClosureReturnIfNeeded(arg2, pm2.typeNode);
              pm2 = pm2.next;
            }
            arg2 = arg2.next;
          }
        }
      }
      if (n.left != null) this.syncClosuresInNode(n.left, depth + 1);
      if (n.right != null) this.syncClosuresInNode(n.right, depth + 1);
      if (n.extra != null && (k == NodeKind.If || k == NodeKind.Ternary || k == NodeKind.For)) {
        this.syncClosuresInNode(n.extra, depth + 1);
      }
      if (n.firstChild != null) this.syncClosuresInNode(n.firstChild, depth + 1);
      p = n.next;
    }
  }

  public run(): void {
    // Pass 1: Rewrite all `opt<ScalarT>` types across the program and synthesize `__Opt__<T>` structs.
    this.rewriteTypesInNode(this.prog.firstChild, 0);
    if (this.specs == null) return;

    // Pass 1.5: Sync closure return types (`Fn(...) => u8*` -> `Fn(...) => __Opt__T`) from expected contexts
    // BEFORE Pass 2 lowers lambda bodies, so `return null` / `return x` inside lambdas wrap properly.
    let sc = this.prog.firstChild;
    while (sc != null) {
      let sd = sc;
      if (sd.kind == NodeKind.Fn && sd.right != null) {
        this.curFn = sd;
        this.syncClosuresInNode(sd.right, 0);
        this.curFn = null;
      } else if (sd.kind == NodeKind.GlobalLet && sd.right != null && sd.typeNode != null) {
        this.curFn = null;
        this.syncClosureReturnIfNeeded(sd.right, sd.typeNode);
      }
      sc = sd.next;
    }

    // Pass 2: Wrap `null` / bare scalar values and lower `== null`, `!= null`, `== v`, `!= v`, and narrowing.
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.right != null) {
        this.curFn = d;
        this.narrowed = null;
        d.right = this.lowerStmt(d.right, 0);
        this.narrowed = null;
        this.curFn = null;
      } else if (d.kind == NodeKind.GlobalLet && d.right != null) {
        this.curFn = null;
        this.narrowed = null;
        d.right = this.lowerExpr(d.right, d.typeNode, false, 0);
      }
      cur = d.next;
    }
  }
}

export function lowerScalarOptionals(prog: AstNode): void {
  let pass = new ScalarOptPass(prog);
  pass.run();
}

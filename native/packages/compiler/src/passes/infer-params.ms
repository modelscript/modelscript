// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-annotation parameter type inference pass (`passes/infer-params.ms`).
// Desugars omitted parameter types on private and `.ms` source-module `export function`
// declarations into synthetic generic type parameters (`__T0`, `__T1`, ...) monomorphized
// per call site by `monomorphProgram`, while enforcing concrete types at binary ABI boundaries.
// Stage-0 safe: zero generics, no `Class*` pointer arrays, explicit switch breaks.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { getEmitSharedMode } from "../cli/compile-options";
import { diagErrorAtFileId } from "../diag";
import {
  AstNode,
  DECL_FLAG_INFERRED_PARAMS,
  NodeKind,
  PARAM_FLAG_PACK,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../parse/tokens";

export class InferredParamRecord {
  paramName: String;
  paramIndex: i32;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  hadType: bool;
  synthTypeName: String;
  inferredTypeStr: String;
  ambiguous: bool;
  next: InferredParamRecord?;

  constructor(
    paramName: String,
    paramIndex: i32,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    hadType: bool
  ) {
    this.paramName = paramName;
    this.paramIndex = paramIndex;
    this.line = line;
    this.col = col;
    this.endLine = endLine;
    this.endCol = endCol;
    this.hadType = hadType;
    this.synthTypeName = String.new(0, 0);
    this.inferredTypeStr = String.new(0, 0);
    this.ambiguous = false;
    this.next = null;
  }
}

export class InferredFnRecord {
  fnNode: AstNode;
  fnName: String;
  fileId: i32;
  line: i32;
  col: i32;
  params: InferredParamRecord?;
  paramsTail: InferredParamRecord?;
  callSiteCount: i32;
  hasUnitArg: bool;
  next: InferredFnRecord?;

  constructor(fnNode: AstNode) {
    this.fnNode = fnNode;
    this.fnName = fnNode.nameView();
    this.fileId = fnNode.fileId;
    this.line = fnNode.line;
    this.col = fnNode.col;
    this.params = null;
    this.paramsTail = null;
    this.callSiteCount = 0;
    this.hasUnitArg = false;
    this.next = null;
  }
}

class InferLocal {
  name: String;
  typeNode: AstNode?;
  next: InferLocal?;

  constructor(name: String, typeNode: AstNode?, next: InferLocal?) {
    this.name = name;
    this.typeNode = typeNode;
    this.next = next;
  }
}

class MaterializeEdit {
  insertOff: i32;
  typeStr: String;
  next: MaterializeEdit?;

  constructor(insertOff: i32, typeStr: String) {
    this.insertOff = insertOff;
    this.typeStr = typeStr;
    this.next = null;
  }
}

let gInferredFnHead: InferredFnRecord? = null;
let gInferredFnTail: InferredFnRecord? = null;

export function resetInferredParamRecords(): void {
  gInferredFnHead = null;
  gInferredFnTail = null;
}

export function getInferredFnRecordHead(): InferredFnRecord? {
  return gInferredFnHead;
}

export function findInferredFnRecord(name: String): InferredFnRecord? {
  let cur = gInferredFnHead;
  while (cur != null) {
    if (cur.fnName.equals(name)) return cur;
    cur = cur.next;
  }
  return null;
}

function appendInferredFnRecord(rec: InferredFnRecord): void {
  rec.next = null;
  let tail = gInferredFnTail;
  if (tail == null) {
    gInferredFnHead = rec;
    gInferredFnTail = rec;
  } else {
    tail.next = rec;
    gInferredFnTail = rec;
  }
}

function appendInferredParamRecord(rec: InferredFnRecord, pRec: InferredParamRecord): void {
  pRec.next = null;
  let tail = rec.paramsTail;
  if (tail == null) {
    rec.params = pRec;
    rec.paramsTail = pRec;
  } else {
    tail.next = pRec;
    rec.paramsTail = pRec;
  }
}

function hasAnnotationNamed(fn: AstNode, target: String): bool {
  let cur = fn.typeNode;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(target)) return true;
    cur = cur.next;
  }
  return false;
}

function hasExternalAnnotation(fn: AstNode): bool {
  if (hasAnnotationNamed(fn, String.fromCString("external" as usize))) return true;
  if (hasAnnotationNamed(fn, String.fromCString("extern" as usize))) return true;
  if (hasAnnotationNamed(fn, String.fromCString("خارجي" as usize))) return true;
  return false;
}

function hasCExportAnnotation(fn: AstNode): bool {
  let cur = fn.typeNode;
  let expStr = String.fromCString("export" as usize);
  let cUpper = String.fromCString("C" as usize);
  let cLower = String.fromCString("c" as usize);
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(expStr)) {
      if (cur.extLen > 0) {
        let ev = cur.extView();
        if (ev.equals(cUpper) || ev.equals(cLower)) return true;
      }
    }
    cur = cur.next;
  }
  return false;
}

function abiBoundaryReason(fn: AstNode, inExportInterface: bool): String {
  if (inExportInterface) {
    return String.fromCString("method in 'export interface'" as usize);
  }
  if (fn.isDeclare()) {
    return String.fromCString("'declare' function" as usize);
  }
  if (hasExternalAnnotation(fn)) {
    return String.fromCString("'@external' function" as usize);
  }
  if (hasCExportAnnotation(fn)) {
    return String.fromCString("'@export(\"C\")' function" as usize);
  }
  if (fn.hasName(String.fromCString("main" as usize))) {
    return String.fromCString("'main' entry-point function" as usize);
  }
  if (getEmitSharedMode() && fn.isExport()) {
    return String.fromCString("'export' function in --emit=shared mode" as usize);
  }
  return String.new(0, 0);
}

function emitAbiBoundaryErrors(fn: AstNode, reason: String): void {
  let fnName = fn.nameView();
  let pCur = fn.firstChild;
  let reported = false;
  while (pCur != null) {
    let pn = pCur;
    if (pn.kind == NodeKind.Param && pn.typeNode == null && (pn.op & PARAM_FLAG_PACK) == 0) {
      let mb = new ByteBuffer(160);
      mb.writeString("parameter '" as u8*);
      mb.writeView(pn.nameView());
      mb.writeString("' of " as u8*);
      mb.writeView(reason);
      mb.writeString(" '" as u8*);
      mb.writeView(fnName);
      mb.writeString("' requires an explicit type annotation at the ABI boundary" as u8*);
      let ln = pn.line if pn.line > 0 else fn.line;
      let cl = pn.col if pn.col > 0 else fn.col;
      diagErrorAtFileId(fn.fileId, ln, cl, mb.toView());
      reported = true;
    }
    pCur = pn.next;
  }
  if (!reported) {
    let mb = new ByteBuffer(160);
    mb.writeView(reason);
    mb.writeString(" '" as u8*);
    mb.writeView(fnName);
    mb.writeString("' requires explicit parameter type annotations at the ABI boundary" as u8*);
    diagErrorAtFileId(fn.fileId, fn.line, fn.col, mb.toView());
  }
}

function hasTypeParamName(tpHead: AstNode?, name: String): bool {
  let cur = tpHead;
  while (cur != null) {
    if (cur.hasName(name)) return true;
    cur = cur.next;
  }
  return false;
}

function makeFreshTypeParamName(idx: i32): String {
  let b = new ByteBuffer(16);
  b.writeString("__T" as u8*);
  b.writeDecimalI64(idx as i64);
  return b.toView();
}

function isSynthTypeParamName(name: String): bool {
  if (name.len < 4) return false;
  unsafe {
    if (name.data[0] != ('_' as u8)) return false;
    if (name.data[1] != ('_' as u8)) return false;
    if (name.data[2] != ('T' as u8)) return false;
    let i: isize = 3;
    while (i < name.len) {
      let c = name.data[i];
      if (c < ('0' as u8) || c > ('9' as u8)) return false;
      i += 1;
    }
  }
  return true;
}

function isSynthTypeNode(ty: AstNode?): bool {
  if (ty == null) return false;
  return ty.kind == NodeKind.TypeNamed && ty.firstChild == null && isSynthTypeParamName(ty.nameView());
}

function writeAstTypeNode(b: ByteBuffer, ty: AstNode?, depth: i32): void {
  if (ty == null || depth > 16) return;
  if (ty.kind == NodeKind.TypeNamed) {
    if (ty.hasName(String.fromCString("__union" as usize)) && ty.firstChild != null) {
      let ch: AstNode? = ty.firstChild;
      let first = true;
      while (ch != null) {
        if (!first) b.writeString(" | " as u8*);
        writeAstTypeNode(b, ch, depth + 1);
        first = false;
        ch = ch.next;
      }
      return;
    }
    if (ty.hasName(String.fromCString("Fn" as usize)) && ty.right != null) {
      b.writeByte(40); // '('
      let ch: AstNode? = ty.firstChild;
      let first = true;
      while (ch != null) {
        if (!first) b.writeString(", " as u8*);
        writeAstTypeNode(b, ch, depth + 1);
        first = false;
        ch = ch.next;
      }
      b.writeString(") => " as u8*);
      writeAstTypeNode(b, ty.right, depth + 1);
      return;
    }
    if (ty.nameLen > 0) {
      b.writeView(ty.nameView());
    }
    let fc = ty.firstChild;
    if (fc != null) {
      b.writeByte(60); // '<'
      let ch: AstNode? = fc;
      let first = true;
      while (ch != null) {
        if (!first) b.writeString(", " as u8*);
        writeAstTypeNode(b, ch, depth + 1);
        first = false;
        ch = ch.next;
      }
      b.writeByte(62); // '>'
    }
    return;
  }
  if (ty.kind == NodeKind.Int) {
    b.writeDecimalI64(ty.intVal64 if ty.intVal64 != 0 else (ty.intVal as i64));
    return;
  }
  if (ty.nameLen > 0) {
    b.writeView(ty.nameView());
  }
}

export function formatAstTypeNode(ty: AstNode?): String {
  if (ty == null) return String.new(0, 0);
  let b = new ByteBuffer(48);
  writeAstTypeNode(b, ty, 0);
  return b.toView();
}

function isUnitBearingTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.firstChild == null) return false;
  return ty.hasName(String.fromCString("f64" as usize)) || ty.hasName(String.fromCString("f32" as usize));
}

function isPrimitiveLiteralType(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return false;
  let nm = ty.nameView();
  if (nm.equals(String.fromCString("i32" as usize))) return true;
  if (nm.equals(String.fromCString("f64" as usize))) return true;
  if (nm.equals(String.fromCString("f32" as usize))) return true;
  return false;
}

function astTypeNodesEqual(a: AstNode?, b: AstNode?): bool {
  if (a == null || b == null) return false;
  let sa = formatAstTypeNode(a);
  let sb = formatAstTypeNode(b);
  return sa.len > 0 && sa.equals(sb);
}

function lookupLocalType(locals: InferLocal?, name: String): AstNode? {
  let cur = locals;
  while (cur != null) {
    if (cur.name.equals(name)) return cur.typeNode;
    cur = cur.next;
  }
  return null;
}

function findFnDeclByName(prog: AstNode, name: String): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.hasName(name)) return cur;
    cur = cur.next;
  }
  return null;
}

function findGlobalLetByName(prog: AstNode, name: String): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.GlobalLet && cur.hasName(name)) return cur;
    cur = cur.next;
  }
  return null;
}

function isComparisonOrLogicalOp(op: i32): bool {
  return (
    op == TK_EQEQ ||
    op == TK_NEQ ||
    op == TK_LT ||
    op == TK_LTE ||
    op == TK_GT ||
    op == TK_GTE ||
    op == TK_ANDAND ||
    op == TK_OROR
  );
}

function isLiteralExprNode(expr: AstNode?): bool {
  if (expr == null) return false;
  return expr.kind == NodeKind.Int || expr.kind == NodeKind.Float;
}

function makePrimType(name: String, line: i32, col: i32): AstNode {
  return makeTypeView(name, line, col);
}

function inferExprTypeSyntactic(
  prog: AstNode,
  selfFnName: String,
  locals: InferLocal?,
  expr: AstNode?,
  inBodyReturn: bool,
  hasUnitArg: bool,
  depth: i32
): AstNode? {
  if (expr == null || depth > 32) return null;
  let k = expr.kind;
  if (k == NodeKind.Int) return makePrimType(String.fromCString("i32" as usize), expr.line, expr.col);
  if (k == NodeKind.Float) {
    let fname = String.fromCString("f32" as usize) if expr.op == 1 else String.fromCString("f64" as usize);
    return makePrimType(fname, expr.line, expr.col);
  }
  if (k == NodeKind.Bool) return makePrimType(String.fromCString("bool" as usize), expr.line, expr.col);
  if (k == NodeKind.Cast) {
    return cloneAstTree(expr.typeNode, 0) if expr.typeNode != null else null;
  }
  if (k == NodeKind.NewExpr) {
    return cloneAstTree(expr.typeNode, 0) if expr.typeNode != null else null;
  }
  if (k == NodeKind.RecordLit) {
    let rid = expr.left;
    if (rid != null && rid.kind == NodeKind.Ident && rid.nameLen > 0) {
      let rty = makePrimType(rid.nameView(), expr.line, expr.col);
      if (expr.extra != null) rty.firstChild = cloneAstTree(expr.extra, 0);
      return rty;
    }
    return null;
  }
  if (k == NodeKind.Ident) {
    let lty = lookupLocalType(locals, expr.nameView());
    if (lty != null) return cloneAstTree(lty, 0);
    let gd = findGlobalLetByName(prog, expr.nameView());
    if (gd != null) {
      if (gd.typeNode != null) return cloneAstTree(gd.typeNode, 0);
      if (gd.right != null) {
        return inferExprTypeSyntactic(prog, selfFnName, null, gd.right, inBodyReturn, hasUnitArg, depth + 1);
      }
    }
    return null;
  }
  if (k == NodeKind.Unary) {
    if (expr.op == TK_BANG) {
      return makePrimType(String.fromCString("bool" as usize), expr.line, expr.col);
    }
    if (expr.op == TK_MINUS || expr.op == TK_PLUS || expr.op == TK_TILDE) {
      return inferExprTypeSyntactic(prog, selfFnName, locals, expr.left, inBodyReturn, hasUnitArg, depth + 1);
    }
    return null;
  }
  if (k == NodeKind.Binary) {
    let op = expr.op;
    if (isComparisonOrLogicalOp(op)) {
      return makePrimType(String.fromCString("bool" as usize), expr.line, expr.col);
    }
    let lt = inferExprTypeSyntactic(prog, selfFnName, locals, expr.left, inBodyReturn, hasUnitArg, depth + 1);
    let rt = inferExprTypeSyntactic(prog, selfFnName, locals, expr.right, inBodyReturn, hasUnitArg, depth + 1);
    if (op == TK_STAR || op == TK_SLASH) {
      if (inBodyReturn) {
        if (isSynthTypeNode(lt) && isLiteralExprNode(expr.right)) return lt;
        if (op == TK_STAR && isLiteralExprNode(expr.left) && isSynthTypeNode(rt)) return rt;
        if (hasUnitArg) return null;
      }
      if (lt != null) return lt;
      return rt;
    }
    if (
      op == TK_PLUS ||
      op == TK_MINUS ||
      op == TK_PERCENT ||
      op == TK_AMP ||
      op == TK_PIPE ||
      op == TK_CARET ||
      op == TK_SHL ||
      op == TK_SHR
    ) {
      if (isPrimitiveLiteralType(lt) && isSynthTypeNode(rt)) return rt;
      if (lt != null) return lt;
      return rt;
    }
    return null;
  }
  if (k == NodeKind.Ternary) {
    let tt = inferExprTypeSyntactic(prog, selfFnName, locals, expr.right, inBodyReturn, hasUnitArg, depth + 1);
    let et = inferExprTypeSyntactic(prog, selfFnName, locals, expr.extra, inBodyReturn, hasUnitArg, depth + 1);
    if (tt == null) return et;
    if (et == null) return tt;
    if (isPrimitiveLiteralType(tt) && isSynthTypeNode(et)) return et;
    if (isPrimitiveLiteralType(et) && isSynthTypeNode(tt)) return tt;
    if (astTypeNodesEqual(tt, et)) return tt;
    return null;
  }
  if (k == NodeKind.Call) {
    let callee = expr.left;
    if (callee != null && callee.kind == NodeKind.Ident) {
      if (selfFnName.len > 0 && callee.hasName(selfFnName)) return null;
      let fnDecl = findFnDeclByName(prog, callee.nameView());
      if (fnDecl != null && fnDecl.left == null && fnDecl.extra != null) {
        return cloneAstTree(fnDecl.extra, 0);
      }
    }
    return null;
  }
  return null;
}

function recordCallSiteArgType(rec: InferredFnRecord, argIdx: i32, ty: AstNode?): void {
  if (ty == null) return;
  if (isUnitBearingTypeNode(ty)) rec.hasUnitArg = true;
  let tyStr = formatAstTypeNode(ty);
  if (tyStr.len <= 0 || isSynthTypeParamName(tyStr)) return;
  let p = rec.params;
  while (p != null) {
    if (p.paramIndex == argIdx) {
      if (!p.hadType && !p.ambiguous) {
        if (p.inferredTypeStr.len == 0) {
          p.inferredTypeStr = tyStr;
        } else if (!p.inferredTypeStr.equals(tyStr)) {
          p.ambiguous = true;
          p.inferredTypeStr = String.new(0, 0);
        }
      }
      return;
    }
    p = p.next;
  }
}

function scanNodeForCalls(prog: AstNode, node: AstNode?, localsIn: InferLocal?, depth: i32): void {
  if (node == null || depth > 64) return;
  let n = node;
  if (n.kind == NodeKind.Call) {
    let callee = n.left;
    if (callee != null && callee.kind == NodeKind.Ident) {
      let rec = findInferredFnRecord(callee.nameView());
      if (rec != null) {
        rec.callSiteCount += 1;
        let arg = n.firstChild;
        let idx = 0;
        let emptyName = String.new(0, 0);
        while (arg != null) {
          let argTy = inferExprTypeSyntactic(prog, emptyName, localsIn, arg, false, false, 0);
          recordCallSiteArgType(rec, idx, argTy);
          arg = arg.next;
          idx += 1;
        }
      }
    }
    let argScan = n.firstChild;
    while (argScan != null) {
      scanNodeForCalls(prog, argScan, localsIn, depth + 1);
      argScan = argScan.next;
    }
    if (callee != null && callee.kind != NodeKind.Ident) {
      scanNodeForCalls(prog, callee, localsIn, depth + 1);
    }
    return;
  }
  if (n.kind == NodeKind.Block) {
    let curLocals = localsIn;
    let stmt = n.firstChild;
    while (stmt != null) {
      if (stmt.kind == NodeKind.Let) {
        if (stmt.right != null) scanNodeForCalls(prog, stmt.right, curLocals, depth + 1);
        let lty: AstNode? = stmt.typeNode;
        if (lty == null && stmt.right != null) {
          lty = inferExprTypeSyntactic(prog, String.new(0, 0), curLocals, stmt.right, false, false, 0);
        }
        if (stmt.nameLen > 0) {
          curLocals = new InferLocal(stmt.nameView(), lty, curLocals);
        }
      } else {
        scanNodeForCalls(prog, stmt, curLocals, depth + 1);
      }
      stmt = stmt.next;
    }
    return;
  }
  if (n.kind == NodeKind.For) {
    let curLocals = localsIn;
    if (n.extra != null) {
      let init = n.extra;
      if (init != null && init.kind == NodeKind.Let) {
        if (init.right != null) scanNodeForCalls(prog, init.right, curLocals, depth + 1);
        let lty: AstNode? = init.typeNode;
        if (lty == null && init.right != null) {
          lty = inferExprTypeSyntactic(prog, String.new(0, 0), curLocals, init.right, false, false, 0);
        }
        if (init.nameLen > 0) {
          curLocals = new InferLocal(init.nameView(), lty, curLocals);
        }
      } else {
        scanNodeForCalls(prog, init, curLocals, depth + 1);
      }
    }
    scanNodeForCalls(prog, n.left, curLocals, depth + 1);
    scanNodeForCalls(prog, n.right, curLocals, depth + 1);
    scanNodeForCalls(prog, n.firstChild, curLocals, depth + 1);
    return;
  }
  scanNodeForCalls(prog, n.left, localsIn, depth + 1);
  scanNodeForCalls(prog, n.right, localsIn, depth + 1);
  scanNodeForCalls(prog, n.extra, localsIn, depth + 1);
  let ch = n.firstChild;
  while (ch != null) {
    scanNodeForCalls(prog, ch, localsIn, depth + 1);
    ch = ch.next;
  }
}

function collectCallSiteInferredTypes(prog: AstNode): void {
  let decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.Fn) {
      if (decl.left == null && decl.right != null) {
        let locals: InferLocal? = null;
        let p = decl.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param && p.nameLen > 0 && p.typeNode != null) {
            locals = new InferLocal(p.nameView(), p.typeNode, locals);
          }
          p = p.next;
        }
        scanNodeForCalls(prog, decl.right, locals, 0);
      }
    } else if (decl.kind == NodeKind.GlobalLet) {
      if (decl.right != null) scanNodeForCalls(prog, decl.right, null, 0);
    } else if (decl.kind == NodeKind.ExprStmt) {
      if (decl.left != null) scanNodeForCalls(prog, decl.left, null, 0);
    }
    decl = decl.next;
  }
}

function unifyReturnCandidate(
  acc: AstNode?,
  cand: AstNode?,
  conflictPtr: i32*
): AstNode? {
  if (cand == null) return acc;
  if (acc == null) return cand;
  if (astTypeNodesEqual(acc, cand)) return acc;
  if (isPrimitiveLiteralType(acc) && isSynthTypeNode(cand)) return cand;
  if (isPrimitiveLiteralType(cand) && isSynthTypeNode(acc)) return acc;
  unsafe { conflictPtr[0] = 1; }
  return acc;
}

function collectBodyReturnType(
  prog: AstNode,
  selfFnName: String,
  stmt: AstNode?,
  localsIn: InferLocal?,
  hasUnitArg: bool,
  accIn: AstNode?,
  conflictPtr: i32*,
  depth: i32
): AstNode? {
  if (stmt == null || depth > 48) return accIn;
  unsafe { if (conflictPtr[0] != 0) return accIn; }
  let k = stmt.kind;
  if (k == NodeKind.Lambda || k == NodeKind.Fn) return accIn;
  if (k == NodeKind.Return) {
    if (stmt.left != null) {
      let rt = inferExprTypeSyntactic(prog, selfFnName, localsIn, stmt.left, true, hasUnitArg, 0);
      return unifyReturnCandidate(accIn, rt, conflictPtr);
    }
    return accIn;
  }
  if (k == NodeKind.Block) {
    let curLocals = localsIn;
    let acc = accIn;
    let ch = stmt.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Let) {
        let lty: AstNode? = ch.typeNode;
        if (lty == null && ch.right != null) {
          lty = inferExprTypeSyntactic(prog, selfFnName, curLocals, ch.right, true, hasUnitArg, 0);
        }
        if (ch.nameLen > 0) {
          curLocals = new InferLocal(ch.nameView(), lty, curLocals);
        }
      } else {
        acc = collectBodyReturnType(prog, selfFnName, ch, curLocals, hasUnitArg, acc, conflictPtr, depth + 1);
      }
      ch = ch.next;
    }
    return acc;
  }
  let acc = accIn;
  acc = collectBodyReturnType(prog, selfFnName, stmt.left, localsIn, hasUnitArg, acc, conflictPtr, depth + 1);
  acc = collectBodyReturnType(prog, selfFnName, stmt.right, localsIn, hasUnitArg, acc, conflictPtr, depth + 1);
  acc = collectBodyReturnType(prog, selfFnName, stmt.extra, localsIn, hasUnitArg, acc, conflictPtr, depth + 1);
  let ch = stmt.firstChild;
  while (ch != null) {
    acc = collectBodyReturnType(prog, selfFnName, ch, localsIn, hasUnitArg, acc, conflictPtr, depth + 1);
    ch = ch.next;
  }
  return acc;
}

function inferFnReturnType(prog: AstNode, fn: AstNode, hasUnitArg: bool): AstNode? {
  if (fn.extra != null || fn.right == null) return null;
  let locals: InferLocal? = null;
  let p = fn.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.nameLen > 0 && p.typeNode != null) {
      locals = new InferLocal(p.nameView(), p.typeNode, locals);
    }
    p = p.next;
  }
  let conflictBuf = alloc(4);
  unsafe {
    let conflictPtr = conflictBuf as i32*;
    conflictPtr[0] = 0;
    let res = collectBodyReturnType(prog, fn.nameView(), fn.right, locals, hasUnitArg, null, conflictPtr, 0);
    if (conflictPtr[0] != 0) return null;
    return res;
  }
}

function rewriteInferredFn(fn: AstNode): InferredFnRecord? {
  let tpHead: AstNode? = fn.left;
  let tpTail: AstNode? = tpHead;
  if (tpTail != null) {
    while (tpTail.next != null) {
      tpTail = tpTail.next;
    }
  }
  let rec = new InferredFnRecord(fn);
  let nextIdx = 0;
  let pCur = fn.firstChild;
  let pIndex = 0;
  let addedAny = false;
  while (pCur != null) {
    let pn = pCur;
    if (pn.kind == NodeKind.Param) {
      let hadType = pn.typeNode != null || (pn.op & PARAM_FLAG_PACK) != 0;
      let pRec = new InferredParamRecord(
        pn.nameView(),
        pIndex,
        pn.line,
        pn.col,
        pn.getEndLine(),
        pn.getEndCol(),
        hadType
      );
      if (!hadType) {
        let tpName = makeFreshTypeParamName(nextIdx);
        nextIdx += 1;
        while (hasTypeParamName(tpHead, tpName)) {
          tpName = makeFreshTypeParamName(nextIdx);
          nextIdx += 1;
        }
        let tpNode = newNode(NodeKind.Param, pn.line, pn.col);
        tpNode.setNameView(tpName);
        if (tpTail == null) {
          tpHead = tpNode;
          tpTail = tpNode;
        } else {
          tpTail.next = tpNode;
          tpTail = tpNode;
        }
        pn.typeNode = makeTypeView(tpName, pn.line, pn.col);
        pRec.synthTypeName = tpName;
        addedAny = true;
      }
      appendInferredParamRecord(rec, pRec);
      pIndex += 1;
    }
    pCur = pn.next;
  }
  if (!addedAny) return null;
  fn.left = tpHead;
  return rec;
}

export function inferOmittedParams(prog: AstNode): void {
  if ((prog as usize) == 0) return;
  resetInferredParamRecords();

  let decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.Trait && decl.isExport()) {
      let m = decl.firstChild;
      while (m != null) {
        if (m.kind == NodeKind.Fn && (m.op & DECL_FLAG_INFERRED_PARAMS) != 0) {
          emitAbiBoundaryErrors(m, abiBoundaryReason(m, true));
        }
        m = m.next;
      }
    } else if (decl.kind == NodeKind.Fn && (decl.op & DECL_FLAG_INFERRED_PARAMS) != 0) {
      let reason = abiBoundaryReason(decl, false);
      if (reason.len > 0) {
        emitAbiBoundaryErrors(decl, reason);
      } else {
        let rec = rewriteInferredFn(decl);
        if (rec != null) appendInferredFnRecord(rec);
      }
    }
    decl = decl.next;
  }

  if (gInferredFnHead == null) return;

  // Record call-site concrete argument types and detect unit-bearing arguments.
  collectCallSiteInferredTypes(prog);

  // Synthesize safe return type hints for unannotated return types so callers
  // appearing earlier than appended monomorphizations see concrete return types.
  let recCur = gInferredFnHead;
  while (recCur != null) {
    let fn = recCur.fnNode;
    if (fn.extra == null) {
      let retTy = inferFnReturnType(prog, fn, recCur.hasUnitArg);
      if (retTy != null) {
        fn.extra = retTy;
      }
    }
    recCur = recCur.next;
  }
}

function isIdentCharByte(c: i32): bool {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95;
}

function lineCol1ToOffset(src: String, line: i32, col: i32): i32 {
  if (!src.isValid() || src.len <= 0 || line <= 0 || col <= 0) return -1;
  let n = src.len as i32;
  let curLine = 1;
  let i = 0;
  while (curLine < line && i < n) {
    unsafe { if ((src.data[i] as i32) == 10) curLine += 1; }
    i += 1;
  }
  if (curLine != line) return -1;
  let off = i + (col - 1);
  if (off < 0) off = 0;
  if (off > n) off = n;
  return off;
}

function findParamNameEndOffset(src: String, p: InferredParamRecord): i32 {
  let startOff = lineCol1ToOffset(src, p.line, p.col);
  if (startOff < 0) return -1;
  let limit = src.len as i32;
  if (p.endLine > 0 && p.endCol > 0) {
    let endOff = lineCol1ToOffset(src, p.endLine, p.endCol);
    if (endOff > startOff && endOff <= limit) limit = endOff;
  }
  let nm = p.paramName;
  let nmLen = nm.len as i32;
  if (nmLen <= 0) return -1;
  let i = startOff;
  while (i + nmLen <= limit) {
    let prevOk = true;
    let nextOk = true;
    unsafe {
      if (i > 0 && isIdentCharByte(src.data[i - 1] as i32)) prevOk = false;
      if (i + nmLen < (src.len as i32) && isIdentCharByte(src.data[i + nmLen] as i32)) nextOk = false;
      if (
        prevOk &&
        nextOk &&
        bytesSliceEqual((src.data as usize) + (i as usize), nmLen, nm.data as usize, nmLen)
      ) {
        let after = i + nmLen;
        // Skip if already annotated with ':'.
        let ws = after;
        while (ws < (src.len as i32) && ((src.data[ws] as i32) == 32 || (src.data[ws] as i32) == 9)) {
          ws += 1;
        }
        if (ws < (src.len as i32) && (src.data[ws] as i32) == 58) return -1;
        return after;
      }
    }
    i += 1;
  }
  return -1;
}

function insertEditSortedDesc(head: MaterializeEdit?, edit: MaterializeEdit): MaterializeEdit {
  if (head == null || edit.insertOff > head.insertOff) {
    edit.next = head;
    return edit;
  }
  let cur = head;
  while (cur.next != null) {
    let nxt = cur.next;
    if (nxt != null && edit.insertOff > nxt.insertOff) break;
    cur = nxt;
  }
  edit.next = cur.next;
  cur.next = edit;
  return head;
}

// Rewrites omitted parameter types on functions with a unique concrete inferred
// call-site type back into source text (inserting `: <type>` after parameter names).
export function materializeInferredTypesInSource(src: String, fileId: i32): String {
  if (!src.isValid() || src.len <= 0) return src;
  let editsHead: MaterializeEdit? = null;
  let editCount = 0;

  let rec = gInferredFnHead;
  while (rec != null) {
    if (rec.fileId == fileId) {
      let p = rec.params;
      while (p != null) {
        if (!p.hadType && !p.ambiguous && p.inferredTypeStr.len > 0) {
          let endOff = findParamNameEndOffset(src, p);
          if (endOff >= 0) {
            editsHead = insertEditSortedDesc(editsHead, new MaterializeEdit(endOff, p.inferredTypeStr));
            editCount += 1;
          }
        }
        p = p.next;
      }
    }
    rec = rec.next;
  }

  if (editCount == 0 || editsHead == null) return src;

  // Apply descending edits in reverse-offset order by reversing into ascending order first.
  let ascHead: MaterializeEdit? = null;
  let cur: MaterializeEdit? = editsHead;
  while (cur != null) {
    let nxt = cur.next;
    cur.next = ascHead;
    ascHead = cur;
    cur = nxt;
  }

  let out = new ByteBuffer((src.len as i32) + editCount * 16);
  let pos: i32 = 0;
  let e: MaterializeEdit? = ascHead;
  while (e != null) {
    if (e.insertOff > pos && e.insertOff <= (src.len as i32)) {
      unsafe { out.writeBytes(src.data + (pos as isize), (e.insertOff - pos) as isize); }
    }
    if (e.insertOff >= pos && e.insertOff <= (src.len as i32)) {
      out.writeString(": " as u8*);
      out.writeView(e.typeStr);
      pos = e.insertOff;
    }
    e = e.next;
  }
  if (pos < (src.len as i32)) {
    unsafe { out.writeBytes(src.data + (pos as isize), ((src.len as i32) - pos) as isize); }
  }
  return out.toView();
}

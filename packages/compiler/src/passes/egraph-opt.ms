// SPDX-License-Identifier: AGPL-3.0-or-later
// E-Graph Algebraic Peephole & Strength-Reduction Optimization Pass using std/graph/rewrite.
import { sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ARRAY_LIT,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_CALL,
  NK_CAST,
  NK_DEFER,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_JUMP,
  NK_LET,
  NK_RETURN,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import { TY_F32, TY_F64, TY_I32, TY_I64, TY_U32 } from "../../stage0/checker";
import {
  TK_BANG,
  TK_MINUS,
  TK_PERCENT,
  TK_PLUS,
  TK_SHL,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../../stage0/lexer";
import { EG_ADD, EG_CONST, EG_MUL, EG_SUB, EG_VAR, egraphAdd, egraphNew, egraphUnion } from "../../std/graph/rewrite";

let rewriteCount: i32 = 0;

export function egraphRewriteCount(): i32 {
  return rewriteCount;
}

function copyAstNode(dst: AstNode, src: AstNode): void {
  dst.kind = src.kind;
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.left = src.left;
  dst.right = src.right;
  dst.extra = src.extra;
  dst.firstChild = src.firstChild;
  dst.resolvedType = src.resolvedType;
  dst.resolvedIdx = src.resolvedIdx;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
}

function setZeroNode(node: AstNode, ty: i32): void {
  if (ty == TY_F64 || ty == TY_F32) {
    node.kind = NK_FLOAT;
    node.floatVal = 0.0;
    node.intVal = 0;
  } else {
    node.kind = NK_INT;
    node.intVal = 0;
    node.floatVal = 0.0;
  }
  node.op = 0;
  node.namePtr = 0;
  node.nameLen = 0;
  node.typeNode = 0;
  node.left = 0;
  node.right = 0;
  node.extra = 0;
  node.firstChild = 0;
  node.resolvedType = ty;
}

@unsafe
function hashIdentImm(ptr: usize, len: i32): i32 {
  let h: u32 = 2166136261;
  for (let i: i32 = 0; i < len; i++) {
    h = (h ^ (load<u8>(ptr + (i as usize)) as u32)) * 16777619;
  }
  return -(((h & 0x3fffffff) as i32) + 1);
}

function internAstEgraph(eg: usize, exprPtr: usize): i32 {
  if (exprPtr == 0) return -1;
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_INT) return egraphAdd(eg, EG_CONST, -1, -1, n.intVal);
  if (n.kind == NK_IDENT && n.nameLen > 0) {
    return egraphAdd(eg, EG_VAR, -1, -1, hashIdentImm(n.namePtr, n.nameLen));
  }
  if (n.kind == NK_BINARY) {
    let lc: i32 = internAstEgraph(eg, n.left);
    let rc: i32 = internAstEgraph(eg, n.right);
    if (n.op == TK_PLUS) return egraphAdd(eg, EG_ADD, lc, rc, 0);
    if (n.op == TK_MINUS) return egraphAdd(eg, EG_SUB, lc, rc, 0);
    if (n.op == TK_STAR) return egraphAdd(eg, EG_MUL, lc, rc, 0);
  }
  return egraphAdd(eg, EG_VAR, -1, -1, exprPtr as i32);
}

function isPureExpr(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;
  if (k == NK_INT || k == NK_FLOAT || k == NK_BOOL || k == NK_IDENT) return true;
  if (k == NK_UNARY) {
    return (n.op == TK_MINUS || n.op == TK_BANG || n.op == TK_TILDE) && isPureExpr(n.left);
  }
  if (k == NK_CAST) return isPureExpr(n.left);
  if (k == NK_BINARY) {
    if (n.op == TK_SLASH || n.op == TK_PERCENT) return false;
    return isPureExpr(n.left) && isPureExpr(n.right);
  }
  return false;
}

function exprEqual(aPtr: usize, bPtr: usize): bool {
  if (aPtr == bPtr) return true;
  if (aPtr == 0 || bPtr == 0) return false;
  let a: AstNode = changetype<AstNode>(aPtr);
  let b: AstNode = changetype<AstNode>(bPtr);
  if (a.kind != b.kind) return false;
  let k: i32 = a.kind;
  if (k == NK_INT || k == NK_BOOL) return a.intVal == b.intVal;
  if (k == NK_FLOAT) return a.floatVal == b.floatVal;
  if (k == NK_IDENT) {
    return a.resolvedIdx == b.resolvedIdx && sliceEq(a.namePtr, a.nameLen, b.namePtr, b.nameLen);
  }
  if (k == NK_UNARY) return a.op == b.op && exprEqual(a.left, b.left);
  if (k == NK_CAST) return a.resolvedType == b.resolvedType && exprEqual(a.left, b.left);
  if (k == NK_BINARY) return a.op == b.op && exprEqual(a.left, b.left) && exprEqual(a.right, b.right);
  return false;
}

function isIntOptType(ty: i32): bool {
  return ty == TY_I32 || ty == TY_I64 || ty == TY_U32 || ty == 0;
}

function isFloatOptType(ty: i32): bool {
  return ty == TY_F64 || ty == TY_F32;
}

function isZeroValNode(n: AstNode, isFloat: bool): bool {
  if (!isFloat && n.kind == NK_INT && n.intVal == 0) return true;
  if (isFloat && ((n.kind == NK_FLOAT && n.floatVal == 0.0) || (n.kind == NK_INT && n.intVal == 0))) return true;
  return false;
}

function isOneValNode(n: AstNode, isFloat: bool): bool {
  if (!isFloat && n.kind == NK_INT && n.intVal == 1) return true;
  if (isFloat && ((n.kind == NK_FLOAT && n.floatVal == 1.0) || (n.kind == NK_INT && n.intVal == 1))) return true;
  return false;
}

// Canonicalizes FMA / tensor-fusion patterns:
// 1. Distributive factoring: (a * c) +/- (b * c) -> (a +/- b) * c (pure integer types)
// 2. Left-heavy FMA canonical form: c + (a * b) -> (a * b) + c (pure expressions)
// 3. Algebraic fma(a, b, c) call identities
@unsafe
export function egraphCanonicalizeFma(eg: usize, exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let node: AstNode = changetype<AstNode>(exprPtr);

  if (node.kind == NK_CALL && node.left != 0 && node.firstChild != 0) {
    let callee: AstNode = changetype<AstNode>(node.left);
    if (callee.kind == NK_IDENT && sliceEq(callee.namePtr, callee.nameLen, "fma" as usize, 3)) {
      let aPtr: usize = node.firstChild;
      let bPtr: usize = changetype<AstNode>(aPtr).next;
      let cPtr: usize = bPtr != 0 ? changetype<AstNode>(bPtr).next : 0;
      if (bPtr != 0 && cPtr != 0 && changetype<AstNode>(cPtr).next == 0) {
        let a: AstNode = changetype<AstNode>(aPtr);
        let b: AstNode = changetype<AstNode>(bPtr);
        let c: AstNode = changetype<AstNode>(cPtr);
        let ty: i32 = node.resolvedType;
        let isFl: bool = isFloatOptType(ty);
        if ((isIntOptType(ty) || isFl) && (isZeroValNode(a, isFl) || isZeroValNode(b, isFl)) && isPureExpr(aPtr) && isPureExpr(bPtr)) {
          if (c.resolvedType == ty || ty == 0) {
            copyAstNode(node, c);
            rewriteCount += 1;
            return true;
          }
        }
        if ((isIntOptType(ty) || isFl) && isZeroValNode(c, isFl) && isPureExpr(cPtr)) {
          a.next = 0;
          b.next = 0;
          node.kind = NK_BINARY;
          node.op = TK_STAR;
          node.intVal = ty;
          node.left = aPtr;
          node.right = bPtr;
          node.firstChild = 0;
          rewriteCount += 1;
          return true;
        }
        if ((isIntOptType(ty) || isFl) && isOneValNode(a, isFl) && isPureExpr(aPtr)) {
          b.next = 0;
          c.next = 0;
          node.kind = NK_BINARY;
          node.op = TK_PLUS;
          node.intVal = ty;
          node.left = bPtr;
          node.right = cPtr;
          node.firstChild = 0;
          rewriteCount += 1;
          return true;
        }
        if ((isIntOptType(ty) || isFl) && isOneValNode(b, isFl) && isPureExpr(bPtr)) {
          a.next = 0;
          c.next = 0;
          node.kind = NK_BINARY;
          node.op = TK_PLUS;
          node.intVal = ty;
          node.left = aPtr;
          node.right = cPtr;
          node.firstChild = 0;
          rewriteCount += 1;
          return true;
        }
      }
    }
    return false;
  }

  if (node.kind != NK_BINARY || node.left == 0 || node.right == 0) return false;
  let op: i32 = node.op;
  if (op != TK_PLUS && op != TK_MINUS) return false;

  let l: AstNode = changetype<AstNode>(node.left);
  let r: AstNode = changetype<AstNode>(node.right);
  let ty: i32 = node.resolvedType;

  // Distributive factoring: (a * c) +/- (b * c) -> (a +/- b) * c (pure integer ops)
  if (
    isIntOptType(ty) &&
    l.kind == NK_BINARY && l.op == TK_STAR && l.left != 0 && l.right != 0 &&
    r.kind == NK_BINARY && r.op == TK_STAR && r.left != 0 && r.right != 0 &&
    l.resolvedType == ty && r.resolvedType == ty
  ) {
    let a1: usize = l.left;
    let a2: usize = l.right;
    let b1: usize = r.left;
    let b2: usize = r.right;
    let t1: usize = 0;
    let t2: usize = 0;
    let factor: usize = 0;

    if (exprEqual(a2, b2) && isPureExpr(a2)) {
      t1 = a1; t2 = b1; factor = a2;
    } else if (exprEqual(a1, b1) && isPureExpr(a1)) {
      t1 = a2; t2 = b2; factor = a1;
    } else if (exprEqual(a2, b1) && isPureExpr(a2)) {
      t1 = a1; t2 = b2; factor = a2;
    } else if (exprEqual(a1, b2) && isPureExpr(a1)) {
      t1 = a2; t2 = b1; factor = a1;
    }

    if (factor != 0) {
      let origEc: i32 = internAstEgraph(eg, exprPtr);
      let lPtr: usize = node.left;
      l.op = op;
      l.left = t1;
      l.right = t2;
      l.next = 0;
      l.resolvedType = ty;
      l.intVal = ty;
      node.op = TK_STAR;
      node.left = lPtr;
      node.right = factor;
      node.resolvedType = ty;
      node.intVal = ty;
      let fusedEc: i32 = internAstEgraph(eg, exprPtr);
      egraphUnion(eg, origEc, fusedEc);
      rewriteCount += 1;
      return true;
    }
  }

  // Canonical FMA form: c + (a * b) -> (a * b) + c when pure and left is not already a mul
  if (
    op == TK_PLUS &&
    (isIntOptType(ty) || isFloatOptType(ty)) &&
    l.resolvedType == ty && r.resolvedType == ty &&
    !(l.kind == NK_BINARY && l.op == TK_STAR) &&
    r.kind == NK_BINARY && r.op == TK_STAR &&
    isPureExpr(node.left) && isPureExpr(node.right)
  ) {
    let origEc: i32 = internAstEgraph(eg, exprPtr);
    let tmp: usize = node.left;
    node.left = node.right;
    node.right = tmp;
    let fmaEc: i32 = internAstEgraph(eg, exprPtr);
    egraphUnion(eg, origEc, fmaEc);
    rewriteCount += 1;
    return true;
  }

  return false;
}

@unsafe
function optExpr(eg: usize, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let node = changetype<AstNode>(exprPtr);
  let k = node.kind;

  if (k == NK_UNARY) {
    optExpr(eg, node.left);
    if (node.op == TK_MINUS && node.left != 0) {
      let inner = changetype<AstNode>(node.left);
      if (inner.kind == NK_UNARY && inner.op == TK_MINUS && inner.left != 0) {
        let xNode = changetype<AstNode>(inner.left);
        if (xNode.resolvedType == node.resolvedType || node.resolvedType == 0) {
          let origEc: i32 = internAstEgraph(eg, exprPtr);
          let simEc: i32 = internAstEgraph(eg, inner.left);
          egraphUnion(eg, origEc, simEc);
          copyAstNode(node, xNode);
          rewriteCount += 1;
          return;
        }
      }
    }
    return;
  }

  if (k == NK_BINARY) {
    optExpr(eg, node.left);
    optExpr(eg, node.right);
    if (node.left == 0 || node.right == 0) return;
    let l = changetype<AstNode>(node.left);
    let r = changetype<AstNode>(node.right);
    let ty: i32 = node.resolvedType;
    let isInt: bool = isIntOptType(ty);
    let isFl: bool = isFloatOptType(ty);
    if (!isInt && !isFl) return;

    let op = node.op;
    if (op == TK_PLUS) {
      if (isZeroValNode(r, isFl) && (l.resolvedType == ty || ty == 0)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let simEc: i32 = internAstEgraph(eg, node.left);
        egraphUnion(eg, origEc, simEc);
        copyAstNode(node, l);
        rewriteCount += 1;
        return;
      }
      if (isZeroValNode(l, isFl) && (r.resolvedType == ty || ty == 0)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let simEc: i32 = internAstEgraph(eg, node.right);
        egraphUnion(eg, origEc, simEc);
        copyAstNode(node, r);
        rewriteCount += 1;
        return;
      }
      if (egraphCanonicalizeFma(eg, exprPtr)) {
        if (changetype<AstNode>(exprPtr).kind == NK_BINARY && changetype<AstNode>(exprPtr).op == TK_STAR) {
          optExpr(eg, exprPtr);
        }
        return;
      }
    } else if (op == TK_MINUS) {
      if (isZeroValNode(r, isFl) && (l.resolvedType == ty || ty == 0)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let simEc: i32 = internAstEgraph(eg, node.left);
        egraphUnion(eg, origEc, simEc);
        copyAstNode(node, l);
        rewriteCount += 1;
        return;
      }
      if (isInt && l.resolvedType == ty && r.resolvedType == ty && exprEqual(node.left, node.right) && isPureExpr(node.left)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let zeroEc: i32 = egraphAdd(eg, EG_CONST, -1, -1, 0);
        egraphUnion(eg, origEc, zeroEc);
        setZeroNode(node, ty);
        rewriteCount += 1;
        return;
      }
      if (egraphCanonicalizeFma(eg, exprPtr)) {
        if (changetype<AstNode>(exprPtr).kind == NK_BINARY && changetype<AstNode>(exprPtr).op == TK_STAR) {
          optExpr(eg, exprPtr);
        }
        return;
      }
    } else if (op == TK_STAR) {
      if (isOneValNode(r, isFl) && (l.resolvedType == ty || ty == 0)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let simEc: i32 = internAstEgraph(eg, node.left);
        egraphUnion(eg, origEc, simEc);
        copyAstNode(node, l);
        rewriteCount += 1;
        return;
      }
      if (isOneValNode(l, isFl) && (r.resolvedType == ty || ty == 0)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let simEc: i32 = internAstEgraph(eg, node.right);
        egraphUnion(eg, origEc, simEc);
        copyAstNode(node, r);
        rewriteCount += 1;
        return;
      }
      if (isInt && isZeroValNode(r, false) && isPureExpr(node.left)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let zeroEc: i32 = egraphAdd(eg, EG_CONST, -1, -1, 0);
        egraphUnion(eg, origEc, zeroEc);
        setZeroNode(node, ty);
        rewriteCount += 1;
        return;
      }
      if (isInt && isZeroValNode(l, false) && isPureExpr(node.right)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let zeroEc: i32 = egraphAdd(eg, EG_CONST, -1, -1, 0);
        egraphUnion(eg, origEc, zeroEc);
        setZeroNode(node, ty);
        rewriteCount += 1;
        return;
      }
      if (isInt && l.resolvedType == ty && r.resolvedType == ty && r.kind == NK_INT && (r.intVal == 2 || r.intVal == 4 || r.intVal == 8)) {
        node.op = TK_SHL;
        r.intVal = r.intVal == 2 ? 1 : (r.intVal == 4 ? 2 : 3);
        rewriteCount += 1;
        return;
      }
    } else if (op == TK_SLASH) {
      if (isOneValNode(r, isFl) && (l.resolvedType == ty || ty == 0)) {
        let origEc: i32 = internAstEgraph(eg, exprPtr);
        let simEc: i32 = internAstEgraph(eg, node.left);
        egraphUnion(eg, origEc, simEc);
        copyAstNode(node, l);
        rewriteCount += 1;
        return;
      }
    }
    return;
  }

  if (k == NK_CALL || k == NK_ARRAY_LIT) {
    if (node.left != 0) optExpr(eg, node.left);
    let arg: usize = node.firstChild;
    while (arg != 0) {
      optExpr(eg, arg);
      arg = changetype<AstNode>(arg).next;
    }
    if (k == NK_CALL) {
      egraphCanonicalizeFma(eg, exprPtr);
    }
    return;
  }

  if (k == NK_TERNARY) {
    optExpr(eg, node.left);
    optExpr(eg, node.right);
    optExpr(eg, node.extra);
    return;
  }
  if (node.left != 0) optExpr(eg, node.left);
  if (node.right != 0) optExpr(eg, node.right);
}

function optStmt(eg: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;
  if (k == NK_BLOCK) {
    let cur = node.firstChild;
    while (cur != 0) { optStmt(eg, cur); cur = changetype<AstNode>(cur).next; }
  } else if (k == NK_LET || k == NK_EXPR_STMT || k == NK_RETURN) {
    if (node.left != 0) optExpr(eg, node.left);
    if (node.right != 0) optExpr(eg, node.right);
  } else if (k == NK_IF) {
    optExpr(eg, node.left);
    optStmt(eg, node.right);
    optStmt(eg, node.extra);
  } else if (k == NK_WHILE) {
    optExpr(eg, node.left);
    optStmt(eg, node.right);
  } else if (k == NK_FOR) {
    optStmt(eg, node.extra);
    optExpr(eg, node.left);
    optExpr(eg, node.right);
    optStmt(eg, node.firstChild);
  } else if (k == NK_DEFER) {
    if (node.left != 0) optStmt(eg, node.left);
  } else if (k == NK_JUMP) {
    if (node.left != 0) optExpr(eg, node.left);
    let arg: usize = node.firstChild;
    while (arg != 0) { optExpr(eg, arg); arg = changetype<AstNode>(arg).next; }
  }
}

@unsafe
export function egraphOptProgram(progPtr: usize): void {
  rewriteCount = 0;
  if (progPtr == 0) return;
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      let eg: usize = egraphNew();
      optStmt(eg, d.right);
    } else if (d.kind == NK_GLOBAL_LET && d.right != 0) {
      let eg: usize = egraphNew();
      optExpr(eg, d.right);
    }
    cur = d.next;
  }
}

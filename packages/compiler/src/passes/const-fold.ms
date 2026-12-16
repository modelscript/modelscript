import {
  AstNode,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IF,
  NK_INT,
  NK_LET,
  NK_METACLASS,
  NK_RETURN,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import { TY_F64 } from "../../stage0/checker";
import {
  TK_AMP,
  TK_BANG,
  TK_CARET,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../../stage0/lexer";

function copyAstNode(dst: AstNode, src: AstNode): void {
  dst.kind = src.kind;
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.intVal64 = src.intVal64;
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

function foldExpr(exprPtr: usize): void {
  if (exprPtr == 0) return;
  let node = changetype<AstNode>(exprPtr);
  let k = node.kind;

  if (k == NK_UNARY) {
    foldExpr(node.left);
    if (node.left != 0) {
      let inner = changetype<AstNode>(node.left);
      if (inner.kind == NK_INT) {
        if (node.op == TK_MINUS) {
          node.kind = NK_INT;
          node.intVal = -inner.intVal;
          node.left = 0;
        } else if (node.op == TK_TILDE) {
          node.kind = NK_INT;
          node.intVal = ~inner.intVal;
          node.left = 0;
        } else if (node.op == TK_BANG) {
          node.kind = NK_BOOL;
          node.intVal = inner.intVal == 0 ? 1 : 0;
          node.left = 0;
        }
      } else if (inner.kind == NK_BOOL && node.op == TK_BANG) {
        node.kind = NK_BOOL;
        node.intVal = inner.intVal == 0 ? 1 : 0;
        node.left = 0;
      } else if (inner.kind == NK_FLOAT && node.op == TK_MINUS) {
        node.kind = NK_FLOAT;
        node.floatVal = -inner.floatVal;
        node.left = 0;
      }
    }
    return;
  }

  if (k == NK_BINARY) {
    foldExpr(node.left);
    foldExpr(node.right);
    if (node.left == 0 || node.right == 0) return;
    let l = changetype<AstNode>(node.left);
    let r = changetype<AstNode>(node.right);
    let op = node.op;

    if (l.kind == NK_INT && r.kind == NK_INT && node.intVal != TY_F64) {
      let a = l.intVal;
      let b = r.intVal;
      if ((op == TK_SLASH || op == TK_PERCENT) && b == 0) return;
      let foldedInt = 0;
      let isBool = false;
      let ok = true;
      if (op == TK_PLUS) foldedInt = a + b;
      else if (op == TK_MINUS) foldedInt = a - b;
      else if (op == TK_STAR) foldedInt = a * b;
      else if (op == TK_SLASH) foldedInt = a / b;
      else if (op == TK_PERCENT) foldedInt = a % b;
      else if (op == TK_AMP) foldedInt = a & b;
      else if (op == TK_PIPE) foldedInt = a | b;
      else if (op == TK_CARET) foldedInt = a ^ b;
      else if (op == TK_SHL) foldedInt = a << b;
      else if (op == TK_SHR) foldedInt = a >> b;
      else if (op == TK_EQEQ) { foldedInt = a == b ? 1 : 0; isBool = true; }
      else if (op == TK_NEQ) { foldedInt = a != b ? 1 : 0; isBool = true; }
      else if (op == TK_LT) { foldedInt = a < b ? 1 : 0; isBool = true; }
      else if (op == TK_GT) { foldedInt = a > b ? 1 : 0; isBool = true; }
      else if (op == TK_LTE) { foldedInt = a <= b ? 1 : 0; isBool = true; }
      else if (op == TK_GTE) { foldedInt = a >= b ? 1 : 0; isBool = true; }
      else ok = false;

      if (ok) {
        node.kind = isBool ? NK_BOOL : NK_INT;
        node.intVal = foldedInt;
        node.left = 0;
        node.right = 0;
      }
      return;
    }

    if (node.intVal != TY_F64) {
      if (op == TK_PLUS && r.kind == NK_INT && r.intVal == 0) { copyAstNode(node, l); return; }
      if (op == TK_PLUS && l.kind == NK_INT && l.intVal == 0) { copyAstNode(node, r); return; }
      if (op == TK_MINUS && r.kind == NK_INT && r.intVal == 0) { copyAstNode(node, l); return; }
      if (op == TK_STAR && r.kind == NK_INT && r.intVal == 1) { copyAstNode(node, l); return; }
      if (op == TK_STAR && l.kind == NK_INT && l.intVal == 1) { copyAstNode(node, r); return; }
      if (op == TK_STAR && ((r.kind == NK_INT && r.intVal == 0) || (l.kind == NK_INT && l.intVal == 0))) {
        node.kind = NK_INT;
        node.intVal = 0;
        node.left = 0;
        node.right = 0;
        return;
      }
    }

    if (l.kind == NK_FLOAT && r.kind == NK_FLOAT) {
      let af = l.floatVal;
      let bf = r.floatVal;
      if (op == TK_SLASH && bf == 0.0) return;
      if (op == TK_PLUS) { node.kind = NK_FLOAT; node.floatVal = af + bf; node.left = 0; node.right = 0; }
      else if (op == TK_MINUS) { node.kind = NK_FLOAT; node.floatVal = af - bf; node.left = 0; node.right = 0; }
      else if (op == TK_STAR) { node.kind = NK_FLOAT; node.floatVal = af * bf; node.left = 0; node.right = 0; }
      else if (op == TK_SLASH) { node.kind = NK_FLOAT; node.floatVal = af / bf; node.left = 0; node.right = 0; }
      else if (op == TK_EQEQ) { node.kind = NK_BOOL; node.intVal = af == bf ? 1 : 0; node.left = 0; node.right = 0; }
      else if (op == TK_NEQ) { node.kind = NK_BOOL; node.intVal = af != bf ? 1 : 0; node.left = 0; node.right = 0; }
      else if (op == TK_LT) { node.kind = NK_BOOL; node.intVal = af < bf ? 1 : 0; node.left = 0; node.right = 0; }
      else if (op == TK_GT) { node.kind = NK_BOOL; node.intVal = af > bf ? 1 : 0; node.left = 0; node.right = 0; }
      else if (op == TK_LTE) { node.kind = NK_BOOL; node.intVal = af <= bf ? 1 : 0; node.left = 0; node.right = 0; }
      else if (op == TK_GTE) { node.kind = NK_BOOL; node.intVal = af >= bf ? 1 : 0; node.left = 0; node.right = 0; }
    }
    return;
  }

  if (k == NK_TERNARY) {
    foldExpr(node.left);
    foldExpr(node.right);
    foldExpr(node.extra);
    return;
  }
  if (node.left != 0) foldExpr(node.left);
  if (node.right != 0) foldExpr(node.right);
}

function foldStmt(stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;
  if (k == NK_BLOCK) {
    let cur = node.firstChild;
    while (cur != 0) { foldStmt(cur); cur = changetype<AstNode>(cur).next; }
  } else if (k == NK_LET || k == NK_EXPR_STMT || k == NK_RETURN) {
    if (node.left != 0) foldExpr(node.left);
    if (node.right != 0) foldExpr(node.right);
  } else if (k == NK_IF) {
    foldExpr(node.left);
    foldStmt(node.right);
    foldStmt(node.extra);
  } else if (k == NK_WHILE) {
    foldExpr(node.left);
    foldStmt(node.right);
  } else if (k == NK_FOR) {
    foldStmt(node.extra);
    foldExpr(node.left);
    foldExpr(node.right);
    foldStmt(node.firstChild);
  }
}

export function constFoldProgram(progPtr: usize): void {
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      foldStmt(d.right);
    } else if (d.kind == NK_GLOBAL_LET && d.right != 0) {
      foldExpr(d.right);
    }
    let _e = NK_ENTITY;
    let _m = NK_METACLASS;
    cur = d.next;
  }
}

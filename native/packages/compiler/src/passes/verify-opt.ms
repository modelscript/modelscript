// SPDX-License-Identifier: AGPL-3.0-or-later
// Alive2-Style Translation Validation for `passes/opt.ms` (`--verify-opt`).
// Snapshots pure single-return scalar expressions before `optimizeProgram(prog)` and
// proves `before == after` after optimization via structural equality or `LraTableau`
// (refuting `before < after` and `before > after`).
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId } from "../diag";
import { AstNode, DECL_FLAG_DECLARE, NodeKind, newNode } from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import { TK_MINUS, TK_PLUS, TK_STAR } from "../parse/tokens";
import { LRA_MAX_USER_VARS, LRA_OP_GT, LRA_OP_LT, LRA_UNSAT, LraTableau } from "../verify/lra";

let gVerifyOpt: bool = false;
let gValidatedOptFns: i32 = 0;

export function setVerifyOpt(on: bool): void {
  gVerifyOpt = on;
}

export function getVerifyOpt(): bool {
  return gVerifyOpt;
}

export function getValidatedOptFns(): i32 {
  return gValidatedOptFns;
}

class OptSnapshot {
  fnName: String;
  retExpr: AstNode;
  next: OptSnapshot?;

  constructor(fnName: String, retExpr: AstNode, next: OptSnapshot?) {
    this.fnName = fnName;
    this.retExpr = retExpr;
    this.next = next;
  }
}

let gSnapshots: OptSnapshot? = null;

class LetSubst {
  name: String;
  expr: AstNode;
  next: LetSubst?;

  constructor(name: String, expr: AstNode, next: LetSubst?) {
    this.name = name;
    this.expr = expr;
    this.next = next;
  }
}

function findLetSubst(subs: LetSubst?, name: String): AstNode? {
  let cur = subs;
  while (cur != null) {
    if (cur.name.equals(name)) return cur.expr;
    cur = cur.next;
  }
  return null;
}

function isPureSimpleExpr(e: AstNode?, depth: i32): bool {
  if (e == null || depth > 16) return false;
  let k = e.kind;
  if (k == NodeKind.Int || k == NodeKind.Bool || k == NodeKind.Float || k == NodeKind.Ident) return true;
  if (k == NodeKind.Unary) return isPureSimpleExpr(e.left, depth + 1);
  if (k == NodeKind.Binary) return isPureSimpleExpr(e.left, depth + 1) && isPureSimpleExpr(e.right, depth + 1);
  if (k == NodeKind.Ternary) {
    return isPureSimpleExpr(e.left, depth + 1) &&
      isPureSimpleExpr(e.right, depth + 1) &&
      isPureSimpleExpr(e.extra, depth + 1);
  }
  return false;
}

function substLetsInExpr(e: AstNode?, subs: LetSubst?, depth: i32): AstNode? {
  if (e == null || depth > 24) return null;
  if (e.kind == NodeKind.Ident) {
    let rep = findLetSubst(subs, e.nameView());
    if (rep != null) return cloneAstTree(rep, 0);
    return cloneAstTree(e, 0);
  }
  if (e.kind == NodeKind.Int || e.kind == NodeKind.Bool || e.kind == NodeKind.Float) {
    return cloneAstTree(e, 0);
  }
  if (e.kind == NodeKind.Unary) {
    let n = newNode(e.kind, e.line, e.col);
    n.op = e.op;
    n.left = substLetsInExpr(e.left, subs, depth + 1);
    return n;
  }
  if (e.kind == NodeKind.Binary) {
    let n = newNode(e.kind, e.line, e.col);
    n.op = e.op;
    n.left = substLetsInExpr(e.left, subs, depth + 1);
    n.right = substLetsInExpr(e.right, subs, depth + 1);
    return n;
  }
  if (e.kind == NodeKind.Ternary) {
    let n = newNode(e.kind, e.line, e.col);
    n.left = substLetsInExpr(e.left, subs, depth + 1);
    n.right = substLetsInExpr(e.right, subs, depth + 1);
    n.extra = substLetsInExpr(e.extra, subs, depth + 1);
    return n;
  }
  return null;
}

function astEqOpt(a: AstNode?, b: AstNode?, depth: i32): bool {
  if (a == null && b == null) return true;
  if (a == null || b == null || depth > 24) return false;
  if (a.kind != b.kind) return false;
  let k = a.kind;
  if (k == NodeKind.Int) return a.intVal == b.intVal;
  if (k == NodeKind.Bool) return (a.intVal != 0) == (b.intVal != 0);
  if (k == NodeKind.Float) return a.getFloatVal() == b.getFloatVal();
  if (k == NodeKind.Ident) return a.nameView().equals(b.nameView());
  if (k == NodeKind.Unary) return a.op == b.op && astEqOpt(a.left, b.left, depth + 1);
  if (k == NodeKind.Binary) {
    return a.op == b.op && astEqOpt(a.left, b.left, depth + 1) && astEqOpt(a.right, b.right, depth + 1);
  }
  if (k == NodeKind.Ternary) {
    return astEqOpt(a.left, b.left, depth + 1) &&
      astEqOpt(a.right, b.right, depth + 1) &&
      astEqOpt(a.extra, b.extra, depth + 1);
  }
  return false;
}

function singleReturnFromNode(n: AstNode?): AstNode? {
  if (n == null) return null;
  if (n.kind == NodeKind.Return) return n.left;
  if (n.kind == NodeKind.Block && n.firstChild != null && n.firstChild.next == null) {
    if (n.firstChild.kind == NodeKind.Return) return n.firstChild.left;
  }
  return null;
}

function singleReturnExpr(body: AstNode?): AstNode? {
  if (body == null || body.kind != NodeKind.Block) return null;
  let subs: LetSubst? = null;
  let cur = body.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Let && cur.next != null && cur.right != null && cur.nameLen > 0) {
      if (!isPureSimpleExpr(cur.right, 0)) return null;
      let inlined = substLetsInExpr(cur.right, subs, 0);
      if (inlined == null) return null;
      subs = new LetSubst(cur.nameView(), inlined, subs);
      cur = cur.next;
      continue;
    }
    if (cur.kind == NodeKind.Return && cur.next == null && cur.left != null) {
      if (!isPureSimpleExpr(cur.left, 0)) return null;
      return substLetsInExpr(cur.left, subs, 0);
    }
    if (cur.kind == NodeKind.If && cur.left != null && isPureSimpleExpr(cur.left, 0)) {
      let thenRet = singleReturnFromNode(cur.right);
      let elseRet: AstNode? = null;
      if (cur.extra != null && cur.next == null) {
        elseRet = singleReturnFromNode(cur.extra);
      } else if (cur.extra == null && cur.next != null && cur.next.next == null && cur.next.kind == NodeKind.Return) {
        elseRet = cur.next.left;
      }
      if (thenRet != null && elseRet != null && isPureSimpleExpr(thenRet, 0) && isPureSimpleExpr(elseRet, 0)) {
        let tn = newNode(NodeKind.Ternary, cur.line, cur.col);
        tn.left = substLetsInExpr(cur.left, subs, 0);
        tn.right = substLetsInExpr(thenRet, subs, 0);
        tn.extra = substLetsInExpr(elseRet, subs, 0);
        if (tn.left != null && tn.right != null && tn.extra != null) return tn;
      }
    }
    return null;
  }
  return null;
}

const VAL_PROVED: i32 = 1;
const VAL_UNVALIDATED: i32 = 0;
const VAL_MISMATCH: i32 = -1;

function proveExprEquiv(before: AstNode, after: AstNode): i32 {
  if (astEqOpt(before, after, 0)) return VAL_PROVED;
  if (before.kind == NodeKind.Ternary && after.kind == NodeKind.Ternary) {
    let bt = before.right;
    let be = before.extra;
    let at = after.right;
    let ae = after.extra;
    if (bt != null && be != null && at != null && ae != null) {
      if (!astEqOpt(before.left, after.left, 0)) return VAL_MISMATCH;
      let rt = proveExprEquiv(bt, at);
      let re = proveExprEquiv(be, ae);
      if (rt == VAL_MISMATCH || re == VAL_MISMATCH) return VAL_MISMATCH;
      if (rt == VAL_PROVED && re == VAL_PROVED) return VAL_PROVED;
      return VAL_UNVALIDATED;
    }
  }
  return proveLinearEquiv(before, after);
}

function collectLinearPolyOpt(e: AstNode?, tab: LraTableau, coeffs: f64*, constOut: f64*, sign: f64, depth: i32): bool {
  if (e == null || depth > 16) return false;
  if (e.kind == NodeKind.Int) {
    unsafe { constOut[0] = constOut[0] + sign * (e.intVal as f64); }
    return true;
  }
  if (e.kind == NodeKind.Ident) {
    let v = tab.internVar(e.nameView());
    if (v < 0) return false;
    unsafe { coeffs[v] = coeffs[v] + sign; }
    return true;
  }
  if (e.kind == NodeKind.Unary && e.op == TK_MINUS) {
    return collectLinearPolyOpt(e.left, tab, coeffs, constOut, -sign, depth + 1);
  }
  if (e.kind == NodeKind.Binary) {
    if (e.op == TK_PLUS) {
      return collectLinearPolyOpt(e.left, tab, coeffs, constOut, sign, depth + 1) &&
        collectLinearPolyOpt(e.right, tab, coeffs, constOut, sign, depth + 1);
    }
    if (e.op == TK_MINUS) {
      return collectLinearPolyOpt(e.left, tab, coeffs, constOut, sign, depth + 1) &&
        collectLinearPolyOpt(e.right, tab, coeffs, constOut, -sign, depth + 1);
    }
    if (e.op == TK_STAR) {
      if (e.left != null && e.left.kind == NodeKind.Int) {
        return collectLinearPolyOpt(e.right, tab, coeffs, constOut, sign * (e.left.intVal as f64), depth + 1);
      }
      if (e.right != null && e.right.kind == NodeKind.Int) {
        return collectLinearPolyOpt(e.left, tab, coeffs, constOut, sign * (e.right.intVal as f64), depth + 1);
      }
    }
  }
  return false;
}

function proveLinearEquiv(before: AstNode, after: AstNode): i32 {
  // Check if `before - after == 0` identically via LRA Simplex refutation of `< 0` and `> 0`.
  // Non-linear expressions return VAL_UNVALIDATED (never falsely reported as proved!).
  let ops: i32 = 0;
  while (ops < 2) {
    let tab = new LraTableau();
    unsafe { let coeffs = alloc((LRA_MAX_USER_VARS * 8) as usize) as f64*;
    let cOut = alloc(8 as usize) as f64*;
    let i: i32 = 0;
    while (i < LRA_MAX_USER_VARS) {
      coeffs[i] = 0.0;
      i += 1;
    }
    cOut[0] = 0.0;
    if (!collectLinearPolyOpt(before, tab, coeffs, cOut, 1.0, 0)) return VAL_UNVALIDATED;
    if (!collectLinearPolyOpt(after, tab, coeffs, cOut, -1.0, 0)) return VAL_UNVALIDATED;
    let op = LRA_OP_LT if ops == 0 else LRA_OP_GT;
    let ok = tab.addConstraint(coeffs, tab.userCount, op, -cOut[0]);
    if (!ok) return VAL_UNVALIDATED; }
    if (tab.check(64) != LRA_UNSAT) return VAL_MISMATCH;
    ops += 1;
  }
  return VAL_PROVED;
}

export function snapshotBeforeOpt(prog: AstNode): void {
  gSnapshots = null;
  gValidatedOptFns = 0;
  if (!gVerifyOpt) return;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
      let ret = singleReturnExpr(cur.right);
      if (ret != null) {
        let cloned = cloneAstTree(ret, 0);
        if (cloned != null) {
          gSnapshots = new OptSnapshot(cur.nameView(), cloned, gSnapshots);
        }
      }
    }
    cur = cur.next;
  }
}

export function verifyAfterOpt(prog: AstNode): void {
  if (!gVerifyOpt || gSnapshots == null) return;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
      let nm = cur.nameView();
      let snap = gSnapshots;
      while (snap != null) {
        if (snap.fnName.equals(nm)) {
          let afterRet = singleReturnExpr(cur.right);
          if (afterRet != null) {
            let res = proveExprEquiv(snap.retExpr, afterRet);
            if (res == VAL_MISMATCH) {
              let mb = new ByteBuffer(128);
              mb.writeString("verify-opt: optimization changed semantics of '" as u8*);
              mb.writeView(nm);
              mb.writeByte('\'' as u8);
              diagErrorAtFileId(cur.fileId, cur.line, cur.col, mb.toView());
            } else if (res == VAL_PROVED) {
              gValidatedOptFns += 1;
            }
          }
          break;
        }
        snap = snap.next;
      }
    }
    cur = cur.next;
  }
}

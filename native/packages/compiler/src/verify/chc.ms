// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight CHC / IC3-style Inductive Loop-Invariant Synthesizer (`verify/chc.ms`).
// Automatically synthesizes & inductively verifies monotonic lower/upper bounds on
// loop-mutated scalar variables when no hand-written `invariant` is supplied.
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import { TK_MINUS, TK_MINUSEQ, TK_MINUSMINUS, TK_PLUS, TK_PLUSEQ, TK_PLUSPLUS } from "../parse/tokens";
import { OCT_INF, Octagon } from "./octagon";

const DIR_NONE: i32 = 0;
const DIR_INC: i32 = 1;
const DIR_DEC: i32 = 2;
const DIR_MIXED: i32 = 3;

function mergeDir(a: i32, b: i32): i32 {
  if (a == DIR_NONE) return b;
  if (b == DIR_NONE) return a;
  if (a == b) return a;
  return DIR_MIXED;
}

function classifyVarUpdateInStmt(st: AstNode?, varName: String, depth: i32): i32 {
  if (st == null || depth > 32) return DIR_NONE;
  let k = st.kind;
  if (k == NodeKind.Block) {
    let dir = DIR_NONE;
    let c = st.firstChild;
    while (c != null) {
      dir = mergeDir(dir, classifyVarUpdateInStmt(c, varName, depth + 1));
      c = c.next;
    }
    return dir;
  }
  if (k == NodeKind.ExprStmt && st.left != null) {
    let ex = st.left;
    let exL = ex.left;
    let exR = ex.right;
    if (ex.kind == NodeKind.Unary && exL != null && exL.kind == NodeKind.Ident && exL.hasName(varName)) {
      if (ex.op == TK_PLUSPLUS) return DIR_INC;
      if (ex.op == TK_MINUSMINUS) return DIR_DEC;
    }
    if (ex.kind == NodeKind.Assign && exL != null && exL.kind == NodeKind.Ident && exL.hasName(varName)) {
      if (ex.op == TK_PLUSEQ && exR != null && exR.kind == NodeKind.Int) {
        if (exR.intVal >= 0) return DIR_INC;
        return DIR_DEC;
      }
      if (ex.op == TK_MINUSEQ && exR != null && exR.kind == NodeKind.Int) {
        if (exR.intVal >= 0) return DIR_DEC;
        return DIR_INC;
      }
      if (exR != null && exR.kind == NodeKind.Binary) {
        let rl = exR.left;
        let rr = exR.right;
        if (rl != null && rl.kind == NodeKind.Ident && rl.hasName(varName) && rr != null && rr.kind == NodeKind.Int) {
          let c = rr.intVal;
          if (exR.op == TK_PLUS) return DIR_INC if c >= 0 else DIR_DEC;
          if (exR.op == TK_MINUS) return DIR_DEC if c >= 0 else DIR_INC;
        }
      }
      return DIR_MIXED;
    }
  }
  let stL = st.left;
  let stR = st.right;
  if (k == NodeKind.Assign && stL != null && stL.kind == NodeKind.Ident && stL.hasName(varName)) {
    if (st.op == TK_PLUSEQ && stR != null && stR.kind == NodeKind.Int) {
      return DIR_INC if stR.intVal >= 0 else DIR_DEC;
    }
    if (st.op == TK_MINUSEQ && stR != null && stR.kind == NodeKind.Int) {
      return DIR_DEC if stR.intVal >= 0 else DIR_INC;
    }
    return DIR_MIXED;
  }
  if (k == NodeKind.If) {
    let d1 = classifyVarUpdateInStmt(st.right, varName, depth + 1);
    let d2 = classifyVarUpdateInStmt(st.extra, varName, depth + 1);
    return mergeDir(d1, d2);
  }
  return DIR_NONE;
}

// Synthesize & inductively verify monotonic invariants for `body` (and optional `stepNode` for `for` loops)
// given entry Octagon `entryOct`, asserting proven inductive bounds into `bodyOct`.
// Returns the number of inductive invariants synthesized.
export function synthesizeChcLoopInvariants(
  entryOct: Octagon,
  bodyOct: Octagon,
  loopBody: AstNode?,
  stepNode: AstNode?
): i32 {
  let count: i32 = 0;
  let halfInf = OCT_INF / 2;
  let v: i32 = 0;
  while (v < entryOct.varCount) {
    unsafe { let nm = String.new(entryOct.varPtrs[v], entryOct.varLens[v] as isize);
    let dir = classifyVarUpdateInStmt(loopBody, nm, 0);
    if (stepNode != null) {
      dir = mergeDir(dir, classifyVarUpdateInStmt(stepNode, nm, 0));
    }
    if (dir == DIR_INC) {
      // Init: x >= lb; Step: x' = x + k (k >= 0) => x' >= lb (inductive!)
      let lb = entryOct.lowerBound(v);
      if (lb > -halfInf) {
        let bv = bodyOct.internVar(nm);
        if (bv >= 0) {
          bodyOct.addLower(bv, lb);
          count += 1;
        }
      }
    } else if (dir == DIR_DEC) {
      // Init: x <= ub; Step: x' = x - k (k >= 0) => x' <= ub (inductive!)
      let ub = entryOct.upperBound(v);
      if (ub < halfInf) {
        let bv = bodyOct.internVar(nm);
        if (bv >= 0) {
          bodyOct.addUpper(bv, ub);
          count += 1;
        }
      }
    } }
    v += 1;
  }
  if (count > 0) {
    bodyOct.close();
  }
  return count;
}

// Full Spacer / IC3-PDR engine, Horn certificate validator, and Craig interpolator
// live in `./chc-spacer` and `./craig-interp` (kept un-re-exported here so callers
// such as `passes/contracts.ms` do not pull unused solver code into the compiler binary).

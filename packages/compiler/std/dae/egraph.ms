// SPDX-License-Identifier: AGPL-3.0-or-later
// E-Graph Algebraic Simplifier for DaeBuilder Expressions.
// Performs equality-saturation rewrites: identities, x - x -> 0, a*b + a*c -> a*(b + c).

import { stdAlloc } from "../alloc/arena";
import {
  DB_EQ_REMOVED,
  DB_EXPR_BIN,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_OP_ADD,
  DB_OP_MUL,
  DB_OP_SUB,
  dbEqPtr,
  dbExprBin,
  dbExprPtr,
  dbExprReal,
  DaeBuilder,
  DaeEqRec,
  DaeExprRec,
  ExprId,
} from "./dae-builder";
import { dbFoldExpr } from "./simplify";

fn exprStructEq(bp: usize, aId: i32, bId: i32): bool {
  if (aId == bId) return true;
  let ap: usize = dbExprPtr(bp, aId);
  let bp2: usize = dbExprPtr(bp, bId);
  if (ap == 0 || bp2 == 0) return false;
  let a: DaeExprRec = changetype<DaeExprRec>(ap);
  let b: DaeExprRec = changetype<DaeExprRec>(bp2);
  if (a.kind != b.kind || a.op != b.op) return false;
  if (a.kind == DB_EXPR_VAR || a.kind == DB_EXPR_INT) return a.data1 == b.data1;
  if (a.kind == DB_EXPR_REAL) return a.realVal == b.realVal;
  if (a.kind == DB_EXPR_NEG) return exprStructEq(bp, a.left, b.left);
  if (a.kind == DB_EXPR_BIN) return exprStructEq(bp, a.left, b.left) && exprStructEq(bp, a.right, b.right);
  return false;
}

export fn dbEgraphSimplifyExpr(bp: usize, exprId: i32): i32 {
  let cur: i32 = dbFoldExpr(bp, exprId);
  let ep: usize = dbExprPtr(bp, cur);
  if (ep == 0) return cur;
  let e: DaeExprRec = changetype<DaeExprRec>(ep);
  if (e.kind != DB_EXPR_BIN) return cur;

  let lId: i32 = dbEgraphSimplifyExpr(bp, e.left);
  let rId: i32 = dbEgraphSimplifyExpr(bp, e.right);
  e.left = lId;
  e.right = rId;

  // x - x -> 0
  if (e.op == DB_OP_SUB && exprStructEq(bp, lId, rId)) {
    return dbExprReal(bp, 0.0);
  }
  // a * b + a * c -> a * (b + c)
  if (e.op == DB_OP_ADD) {
    let le: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, lId));
    let re: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, rId));
    if (le.kind == DB_EXPR_BIN && le.op == DB_OP_MUL && re.kind == DB_EXPR_BIN && re.op == DB_OP_MUL) {
      if (exprStructEq(bp, le.left, re.left)) {
        return dbFoldExpr(bp, dbExprBin(bp, DB_OP_MUL, le.left, dbExprBin(bp, DB_OP_ADD, le.right, re.right)));
      }
      if (exprStructEq(bp, le.right, re.right)) {
        return dbFoldExpr(bp, dbExprBin(bp, DB_OP_MUL, dbExprBin(bp, DB_OP_ADD, le.left, re.left), le.right));
      }
    }
  }
  return dbFoldExpr(bp, cur);
}

export fn dbEgraphSimplify(bp: usize): void {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let eq: DaeEqRec = changetype<DaeEqRec>(dbEqPtr(bp, i));
    if (eq.kind == DB_EQ_REMOVED) continue;
    eq.lhs = dbEgraphSimplifyExpr(bp, eq.lhs);
    eq.rhs = dbEgraphSimplifyExpr(bp, eq.rhs);
  }
}

export enum EGraphRuleSet {
  BasicIdentities = 1,
  FactorAndCancel = 2,
  FullSaturation = 3,
}

export struct DaeEGraph {
  daePtr: usize;
  ruleSet: i32;
  passCount: i32;

  fn create(daePtr: usize): ptr<DaeEGraph> {
    let p: usize = stdAlloc(sizeof(DaeEGraph));
    let eg: ptr<DaeEGraph> = p as ptr<DaeEGraph>;
    eg.daePtr = daePtr;
    eg.ruleSet = EGraphRuleSet.FullSaturation as i32;
    eg.passCount = 0;
    return eg;
  }

  fn fromBuilder(b: ptr<DaeBuilder>): ptr<DaeEGraph> {
    return DaeEGraph.create(b as usize);
  }

  fn setRuleSet(self: ptr<DaeEGraph>, ruleSet: EGraphRuleSet): void {
    if ((self as usize) == 0) return;
    self.ruleSet = ruleSet as i32;
  }

  fn simplifyExpr(self: ptr<DaeEGraph>, exprId: ExprId): ExprId {
    if ((self as usize) == 0) return exprId;
    if (self.ruleSet == (EGraphRuleSet.BasicIdentities as i32)) {
      return dbFoldExpr(self.daePtr, exprId as i32) as ExprId;
    }
    return dbEgraphSimplifyExpr(self.daePtr, exprId as i32) as ExprId;
  }

  fn simplifyAll(self: ptr<DaeEGraph>): i32 {
    if ((self as usize) == 0) return 0;
    dbEgraphSimplify(self.daePtr);
    self.passCount += 1;
    return self.passCount;
  }

  fn passes(self: ptr<DaeEGraph>): i32 {
    if ((self as usize) == 0) return 0;
    return self.passCount;
  }
}

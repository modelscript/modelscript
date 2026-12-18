// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight Statement & Function Body Evaluator for Modelica `algorithm` sections
// and compile-time/flatten-time pure function calls.

import { stdAlloc } from "../alloc/arena";
import { powF64 } from "../math/elementary";
import {
  DB_EXPR_BIN,
  DB_EXPR_BOOL,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_EQ,
  DB_OP_GE,
  DB_OP_GT,
  DB_OP_LE,
  DB_OP_LT,
  DB_OP_MUL,
  DB_OP_NE,
  DB_OP_POW,
  DB_OP_SUB,
  DaeBuilder,
  DaeExprRec,
  ExprId,
  VarId,
  dbExprPtr,
} from "./dae-builder";

export newtype StmtId = i32;

export enum StmtKind {
  Block = 1,
  Assign = 2,
  If = 3,
  For = 4,
  While = 5,
  Return = 6,
}

export enum EvalStatus {
  Idle = 0,
  Returned = 1,
  Completed = 2,
}

export const DB_STMT_BLOCK: i32 = 1;
export const DB_STMT_ASSIGN: i32 = 2;
export const DB_STMT_IF: i32 = 3;
export const DB_STMT_FOR: i32 = 4;
export const DB_STMT_WHILE: i32 = 5;
export const DB_STMT_RETURN: i32 = 6;

export struct DaeStmt {
  kind: i32;
  targetVar: i32;
  exprId: i32;
  condExpr: i32;
  stepStart: i32;
  stepStep: i32;
  stepStop: i32;
  firstChild: i32;
  elseChild: i32;
  next: i32;
}

export struct StmtEngine {
  daePtr: usize;
  stmtCount: i32;
  stmtCap: i32;
  stmtsPtr: ptr<DaeStmt>;
  maxVars: i32;
  valsPtr: ptr<f64>;
  hasRet: i32;
  retVal: f64;

  create(daePtr: usize, maxVars: i32): ptr<StmtEngine> {
    return stmtEngineNew(daePtr, maxVars) as ptr<StmtEngine>;
  }

  block(): StmtId {
    return stmtBlock(this as usize) as StmtId;
  }

  assign(targetVar: VarId, exprId: ExprId): StmtId {
    return stmtAssign(this as usize, targetVar as i32, exprId as i32) as StmtId;
  }

  ifStmt(condExpr: ExprId, thenStmt: StmtId, elseStmt: StmtId): StmtId {
    return stmtIf(this as usize, condExpr as i32, thenStmt as i32, elseStmt as i32) as StmtId;
  }

  forStmt(loopVar: VarId, start: i32, step: i32, stop: i32, bodyStmt: StmtId): StmtId {
    return stmtFor(this as usize, loopVar as i32, start, step, stop, bodyStmt as i32) as StmtId;
  }

  retStmt(exprId: ExprId): StmtId {
    return stmtReturn(this as usize, exprId as i32) as StmtId;
  }

  appendStmt(blockId: StmtId, childId: StmtId): void {
    stmtAppend(this as usize, blockId as i32, childId as i32);
  }

  setVar(varId: VarId, val: f64): void {
    stmtSetVar(this as usize, varId as i32, val);
  }

  getVar(varId: VarId): f64 {
    return stmtGetVar(this as usize, varId as i32);
  }

  exec(stmtId: StmtId): f64 {
    return stmtExec(this as usize, stmtId as i32);
  }

  reset(): void {
    if ((this as usize) == 0) return;
    this.hasRet = 0;
    this.retVal = 0.0;
  }
}

export function stmtEngineNew(daePtr: usize, maxVars: i32): usize {
  let mv: i32 = maxVars if maxVars > 16 else 16;
  let ep: usize = stdAlloc(sizeof(StmtEngine));
  let eng: StmtEngine = ep as StmtEngine;
  eng.daePtr = daePtr;
  eng.stmtCount = 0;
  eng.stmtCap = 128;
  eng.stmtsPtr = stdAlloc(eng.stmtCap * sizeof(DaeStmt)) as ptr<DaeStmt>;
  eng.maxVars = mv;
  eng.valsPtr = stdAlloc(mv * 8) as ptr<f64>;
  eng.hasRet = 0;
  eng.retVal = 0.0;
  return ep;
}

function allocStmt(eng: StmtEngine): i32 {
  if (eng.stmtCount >= eng.stmtCap) {
    let nc: i32 = eng.stmtCap * 2;
    let ns: ptr<DaeStmt> = stdAlloc(nc * sizeof(DaeStmt)) as ptr<DaeStmt>;
    memory.copy(ns as usize, eng.stmtsPtr as usize, eng.stmtCount * sizeof(DaeStmt));
    eng.stmtsPtr = ns;
    eng.stmtCap = nc;
  }
  let id: i32 = eng.stmtCount;
  let s: DaeStmt = ((eng.stmtsPtr as usize) + ((id * sizeof(DaeStmt)) as usize)) as DaeStmt;
  s.firstChild = -1;
  s.elseChild = -1;
  s.next = -1;
  eng.stmtCount = id + 1;
  return id;
}

function getStmt(eng: StmtEngine, id: i32): DaeStmt {
  return ((eng.stmtsPtr as usize) + ((id * sizeof(DaeStmt)) as usize)) as DaeStmt;
}

export function stmtBlock(ep: usize): i32 {
  let eng: StmtEngine = ep as StmtEngine;
  let id: i32 = allocStmt(eng);
  getStmt(eng, id).kind = DB_STMT_BLOCK;
  return id;
}

export function stmtAssign(ep: usize, targetVar: i32, exprId: i32): i32 {
  let eng: StmtEngine = ep as StmtEngine;
  let id: i32 = allocStmt(eng);
  let s: DaeStmt = getStmt(eng, id);
  s.kind = DB_STMT_ASSIGN;
  s.targetVar = targetVar;
  s.exprId = exprId;
  return id;
}

export function stmtIf(ep: usize, condExpr: i32, thenStmt: i32, elseStmt: i32): i32 {
  let eng: StmtEngine = ep as StmtEngine;
  let id: i32 = allocStmt(eng);
  let s: DaeStmt = getStmt(eng, id);
  s.kind = DB_STMT_IF;
  s.condExpr = condExpr;
  s.firstChild = thenStmt;
  s.elseChild = elseStmt;
  return id;
}

export function stmtFor(ep: usize, loopVar: i32, start: i32, step: i32, stop: i32, bodyStmt: i32): i32 {
  let eng: StmtEngine = ep as StmtEngine;
  let id: i32 = allocStmt(eng);
  let s: DaeStmt = getStmt(eng, id);
  s.kind = DB_STMT_FOR;
  s.targetVar = loopVar;
  s.stepStart = start;
  s.stepStep = step;
  s.stepStop = stop;
  s.firstChild = bodyStmt;
  return id;
}

export function stmtReturn(ep: usize, exprId: i32): i32 {
  let eng: StmtEngine = ep as StmtEngine;
  let id: i32 = allocStmt(eng);
  let s: DaeStmt = getStmt(eng, id);
  s.kind = DB_STMT_RETURN;
  s.exprId = exprId;
  return id;
}

export function stmtAppend(ep: usize, blockId: i32, childId: i32): void {
  let eng: StmtEngine = ep as StmtEngine;
  let blk: DaeStmt = getStmt(eng, blockId);
  if (blk.firstChild < 0) {
    blk.firstChild = childId;
    return;
  }
  let cur: i32 = blk.firstChild;
  while (getStmt(eng, cur).next >= 0) cur = getStmt(eng, cur).next;
  getStmt(eng, cur).next = childId;
}

export function stmtSetVar(ep: usize, varId: i32, val: f64): void {
  let eng: StmtEngine = ep as StmtEngine;
  if (varId >= 0 && varId < eng.maxVars) eng.valsPtr[varId] = val;
}

export function stmtGetVar(ep: usize, varId: i32): f64 {
  let eng: StmtEngine = ep as StmtEngine;
  return eng.valsPtr[varId] if (varId >= 0 && varId < eng.maxVars) else 0.0;
}

function evalStmtExpr(eng: StmtEngine, exprId: i32): f64 {
  let ePtr: usize = dbExprPtr(eng.daePtr, exprId);
  if (ePtr == 0) return 0.0;
  let e: DaeExprRec = ePtr as DaeExprRec;
  if (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT || e.kind == DB_EXPR_BOOL) {
    return (e.data1 as f64) if e.kind == DB_EXPR_INT else e.realVal;
  }
  if (e.kind == DB_EXPR_VAR) {
    return eng.valsPtr[e.data1] if (e.data1 >= 0 && e.data1 < eng.maxVars) else 0.0;
  }
  if (e.kind == DB_EXPR_NEG) return -evalStmtExpr(eng, e.left);
  if (e.kind == DB_EXPR_BIN) {
    let l: f64 = evalStmtExpr(eng, e.left);
    let r: f64 = evalStmtExpr(eng, e.right);
    if (e.op == DB_OP_ADD) return l + r;
    if (e.op == DB_OP_SUB) return l - r;
    if (e.op == DB_OP_MUL) return l * r;
    if (e.op == DB_OP_DIV) return l / r if r != 0.0 else 0.0;
    if (e.op == DB_OP_POW) return powF64(l, r);
    if (e.op == DB_OP_EQ) return 1.0 if l == r else 0.0;
    if (e.op == DB_OP_NE) return 1.0 if l != r else 0.0;
    if (e.op == DB_OP_LT) return 1.0 if l < r else 0.0;
    if (e.op == DB_OP_LE) return 1.0 if l <= r else 0.0;
    if (e.op == DB_OP_GT) return 1.0 if l > r else 0.0;
    if (e.op == DB_OP_GE) return 1.0 if l >= r else 0.0;
  }
  return 0.0;
}

export function stmtExec(ep: usize, stmtId: i32): f64 {
  let eng: StmtEngine = ep as StmtEngine;
  if (stmtId < 0 || stmtId >= eng.stmtCount || eng.hasRet != 0) return eng.retVal;
  let s: DaeStmt = getStmt(eng, stmtId);
  if (s.kind == DB_STMT_BLOCK) {
    let cur: i32 = s.firstChild;
    while (cur >= 0 && eng.hasRet == 0) {
      stmtExec(ep, cur);
      cur = getStmt(eng, cur).next;
    }
  } else if (s.kind == DB_STMT_ASSIGN) {
    let val: f64 = evalStmtExpr(eng, s.exprId);
    if (s.targetVar >= 0 && s.targetVar < eng.maxVars) eng.valsPtr[s.targetVar] = val;
  } else if (s.kind == DB_STMT_IF) {
    if (evalStmtExpr(eng, s.condExpr) != 0.0) {
      if (s.firstChild >= 0) stmtExec(ep, s.firstChild);
    } else if (s.elseChild >= 0) {
      stmtExec(ep, s.elseChild);
    }
  } else if (s.kind == DB_STMT_FOR) {
    let i: i32 = s.stepStart;
    while (((s.stepStep > 0 && i <= s.stepStop) || (s.stepStep < 0 && i >= s.stepStop)) && eng.hasRet == 0) {
      if (s.targetVar >= 0 && s.targetVar < eng.maxVars) eng.valsPtr[s.targetVar] = i as f64;
      if (s.firstChild >= 0) stmtExec(ep, s.firstChild);
      i += s.stepStep;
    }
  } else if (s.kind == DB_STMT_RETURN) {
    eng.retVal = evalStmtExpr(eng, s.exprId);
    eng.hasRet = 1;
  }
  return eng.retVal;
}

export struct FnEvaluator {
  engine: ptr<StmtEngine>;
  status: i32;

  create(daePtr: usize, maxVars: i32): ptr<FnEvaluator> {
    let p: usize = stdAlloc(sizeof(FnEvaluator));
    let f: ptr<FnEvaluator> = p as ptr<FnEvaluator>;
    f.engine = StmtEngine.create(daePtr, maxVars);
    f.status = EvalStatus.Idle as i32;
    return f;
  }

  fromBuilder(b: ptr<DaeBuilder>, maxVars: i32): ptr<FnEvaluator> {
    return FnEvaluator.create(b as usize, maxVars);
  }

  newBlock(): StmtId {
    return this.engine.block();
  }

  assign(targetVar: VarId, exprId: ExprId): StmtId {
    return this.engine.assign(targetVar, exprId);
  }

  ifStmt(condExpr: ExprId, thenStmt: StmtId, elseStmt: StmtId): StmtId {
    return this.engine.ifStmt(condExpr, thenStmt, elseStmt);
  }

  forStmt(loopVar: VarId, start: i32, step: i32, stop: i32, bodyStmt: StmtId): StmtId {
    return this.engine.forStmt(loopVar, start, step, stop, bodyStmt);
  }

  retStmt(exprId: ExprId): StmtId {
    return this.engine.retStmt(exprId);
  }

  appendStmt(blockId: StmtId, childId: StmtId): void {
    this.engine.appendStmt(blockId, childId);
  }

  setArg(varId: VarId, val: f64): void {
    this.engine.setVar(varId, val);
  }

  getVar(varId: VarId): f64 {
    return this.engine.getVar(varId);
  }

  run(stmtId: StmtId): f64 {
    if ((this as usize) == 0) return 0.0;
    let res: f64 = this.engine.exec(stmtId);
    this.status = (EvalStatus.Returned as i32) if this.engine.hasRet != 0 else (EvalStatus.Completed as i32);
    return res;
  }

  reset(): void {
    if ((this as usize) == 0) return;
    this.engine.reset();
    this.status = EvalStatus.Idle as i32;
  }

  evalStatus(): EvalStatus {
    if ((this as usize) == 0) return EvalStatus.Idle;
    if (this.status == (EvalStatus.Returned as i32)) return EvalStatus.Returned;
    if (this.status == (EvalStatus.Completed as i32)) return EvalStatus.Completed;
    return EvalStatus.Idle;
  }
}

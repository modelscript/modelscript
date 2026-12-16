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

  fn create(daePtr: usize, maxVars: i32): ptr<StmtEngine> {
    return stmtEngineNew(daePtr, maxVars) as ptr<StmtEngine>;
  }

  fn block(self: ptr<StmtEngine>): StmtId {
    return stmtBlock(self as usize) as StmtId;
  }

  fn assign(self: ptr<StmtEngine>, targetVar: VarId, exprId: ExprId): StmtId {
    return stmtAssign(self as usize, targetVar as i32, exprId as i32) as StmtId;
  }

  fn ifStmt(self: ptr<StmtEngine>, condExpr: ExprId, thenStmt: StmtId, elseStmt: StmtId): StmtId {
    return stmtIf(self as usize, condExpr as i32, thenStmt as i32, elseStmt as i32) as StmtId;
  }

  fn forStmt(self: ptr<StmtEngine>, loopVar: VarId, start: i32, step: i32, stop: i32, bodyStmt: StmtId): StmtId {
    return stmtFor(self as usize, loopVar as i32, start, step, stop, bodyStmt as i32) as StmtId;
  }

  fn retStmt(self: ptr<StmtEngine>, exprId: ExprId): StmtId {
    return stmtReturn(self as usize, exprId as i32) as StmtId;
  }

  fn appendStmt(self: ptr<StmtEngine>, blockId: StmtId, childId: StmtId): void {
    stmtAppend(self as usize, blockId as i32, childId as i32);
  }

  fn setVar(self: ptr<StmtEngine>, varId: VarId, val: f64): void {
    stmtSetVar(self as usize, varId as i32, val);
  }

  fn getVar(self: ptr<StmtEngine>, varId: VarId): f64 {
    return stmtGetVar(self as usize, varId as i32);
  }

  fn exec(self: ptr<StmtEngine>, stmtId: StmtId): f64 {
    return stmtExec(self as usize, stmtId as i32);
  }

  fn reset(self: ptr<StmtEngine>): void {
    if ((self as usize) == 0) return;
    self.hasRet = 0;
    self.retVal = 0.0;
  }
}

export fn stmtEngineNew(daePtr: usize, maxVars: i32): usize {
  let mv: i32 = maxVars > 16 ? maxVars : 16;
  let ep: usize = stdAlloc(sizeof(StmtEngine));
  let eng: StmtEngine = changetype<StmtEngine>(ep);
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
  let s: DaeStmt = changetype<DaeStmt>((eng.stmtsPtr as usize) + ((id * sizeof(DaeStmt)) as usize));
  s.firstChild = -1;
  s.elseChild = -1;
  s.next = -1;
  eng.stmtCount = id + 1;
  return id;
}

function getStmt(eng: StmtEngine, id: i32): DaeStmt {
  return changetype<DaeStmt>((eng.stmtsPtr as usize) + ((id * sizeof(DaeStmt)) as usize));
}

export fn stmtBlock(ep: usize): i32 {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
  let id: i32 = allocStmt(eng);
  getStmt(eng, id).kind = DB_STMT_BLOCK;
  return id;
}

export fn stmtAssign(ep: usize, targetVar: i32, exprId: i32): i32 {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
  let id: i32 = allocStmt(eng);
  let s: DaeStmt = getStmt(eng, id);
  s.kind = DB_STMT_ASSIGN;
  s.targetVar = targetVar;
  s.exprId = exprId;
  return id;
}

export fn stmtIf(ep: usize, condExpr: i32, thenStmt: i32, elseStmt: i32): i32 {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
  let id: i32 = allocStmt(eng);
  let s: DaeStmt = getStmt(eng, id);
  s.kind = DB_STMT_IF;
  s.condExpr = condExpr;
  s.firstChild = thenStmt;
  s.elseChild = elseStmt;
  return id;
}

export fn stmtFor(ep: usize, loopVar: i32, start: i32, step: i32, stop: i32, bodyStmt: i32): i32 {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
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

export fn stmtReturn(ep: usize, exprId: i32): i32 {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
  let id: i32 = allocStmt(eng);
  let s: DaeStmt = getStmt(eng, id);
  s.kind = DB_STMT_RETURN;
  s.exprId = exprId;
  return id;
}

export fn stmtAppend(ep: usize, blockId: i32, childId: i32): void {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
  let blk: DaeStmt = getStmt(eng, blockId);
  if (blk.firstChild < 0) {
    blk.firstChild = childId;
    return;
  }
  let cur: i32 = blk.firstChild;
  while (getStmt(eng, cur).next >= 0) cur = getStmt(eng, cur).next;
  getStmt(eng, cur).next = childId;
}

export fn stmtSetVar(ep: usize, varId: i32, val: f64): void {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
  if (varId >= 0 && varId < eng.maxVars) eng.valsPtr[varId] = val;
}

export fn stmtGetVar(ep: usize, varId: i32): f64 {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
  return (varId >= 0 && varId < eng.maxVars) ? eng.valsPtr[varId] : 0.0;
}

function evalStmtExpr(eng: StmtEngine, exprId: i32): f64 {
  let ePtr: usize = dbExprPtr(eng.daePtr, exprId);
  if (ePtr == 0) return 0.0;
  let e: DaeExprRec = changetype<DaeExprRec>(ePtr);
  if (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT || e.kind == DB_EXPR_BOOL) {
    return e.kind == DB_EXPR_INT ? (e.data1 as f64) : e.realVal;
  }
  if (e.kind == DB_EXPR_VAR) {
    return (e.data1 >= 0 && e.data1 < eng.maxVars) ? eng.valsPtr[e.data1] : 0.0;
  }
  if (e.kind == DB_EXPR_NEG) return -evalStmtExpr(eng, e.left);
  if (e.kind == DB_EXPR_BIN) {
    let l: f64 = evalStmtExpr(eng, e.left);
    let r: f64 = evalStmtExpr(eng, e.right);
    if (e.op == DB_OP_ADD) return l + r;
    if (e.op == DB_OP_SUB) return l - r;
    if (e.op == DB_OP_MUL) return l * r;
    if (e.op == DB_OP_DIV) return r != 0.0 ? l / r : 0.0;
    if (e.op == DB_OP_POW) return powF64(l, r);
    if (e.op == DB_OP_EQ) return l == r ? 1.0 : 0.0;
    if (e.op == DB_OP_NE) return l != r ? 1.0 : 0.0;
    if (e.op == DB_OP_LT) return l < r ? 1.0 : 0.0;
    if (e.op == DB_OP_LE) return l <= r ? 1.0 : 0.0;
    if (e.op == DB_OP_GT) return l > r ? 1.0 : 0.0;
    if (e.op == DB_OP_GE) return l >= r ? 1.0 : 0.0;
  }
  return 0.0;
}

export fn stmtExec(ep: usize, stmtId: i32): f64 {
  let eng: StmtEngine = changetype<StmtEngine>(ep);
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

  fn create(daePtr: usize, maxVars: i32): ptr<FnEvaluator> {
    let p: usize = stdAlloc(sizeof(FnEvaluator));
    let f: ptr<FnEvaluator> = p as ptr<FnEvaluator>;
    f.engine = StmtEngine.create(daePtr, maxVars);
    f.status = EvalStatus.Idle as i32;
    return f;
  }

  fn fromBuilder(b: ptr<DaeBuilder>, maxVars: i32): ptr<FnEvaluator> {
    return FnEvaluator.create(b as usize, maxVars);
  }

  fn newBlock(self: ptr<FnEvaluator>): StmtId {
    return self.engine.block();
  }

  fn assign(self: ptr<FnEvaluator>, targetVar: VarId, exprId: ExprId): StmtId {
    return self.engine.assign(targetVar, exprId);
  }

  fn ifStmt(self: ptr<FnEvaluator>, condExpr: ExprId, thenStmt: StmtId, elseStmt: StmtId): StmtId {
    return self.engine.ifStmt(condExpr, thenStmt, elseStmt);
  }

  fn forStmt(self: ptr<FnEvaluator>, loopVar: VarId, start: i32, step: i32, stop: i32, bodyStmt: StmtId): StmtId {
    return self.engine.forStmt(loopVar, start, step, stop, bodyStmt);
  }

  fn retStmt(self: ptr<FnEvaluator>, exprId: ExprId): StmtId {
    return self.engine.retStmt(exprId);
  }

  fn appendStmt(self: ptr<FnEvaluator>, blockId: StmtId, childId: StmtId): void {
    self.engine.appendStmt(blockId, childId);
  }

  fn setArg(self: ptr<FnEvaluator>, varId: VarId, val: f64): void {
    self.engine.setVar(varId, val);
  }

  fn getVar(self: ptr<FnEvaluator>, varId: VarId): f64 {
    return self.engine.getVar(varId);
  }

  fn run(self: ptr<FnEvaluator>, stmtId: StmtId): f64 {
    if ((self as usize) == 0) return 0.0;
    let res: f64 = self.engine.exec(stmtId);
    self.status = self.engine.hasRet != 0 ? (EvalStatus.Returned as i32) : (EvalStatus.Completed as i32);
    return res;
  }

  fn reset(self: ptr<FnEvaluator>): void {
    if ((self as usize) == 0) return;
    self.engine.reset();
    self.status = EvalStatus.Idle as i32;
  }

  fn evalStatus(self: ptr<FnEvaluator>): EvalStatus {
    if ((self as usize) == 0) return EvalStatus.Idle;
    if (self.status == (EvalStatus.Returned as i32)) return EvalStatus.Returned;
    if (self.status == (EvalStatus.Completed as i32)) return EvalStatus.Completed;
    return EvalStatus.Idle;
  }
}

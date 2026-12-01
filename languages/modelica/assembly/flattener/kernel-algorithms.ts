// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  Variability,
  ExprKind,
  BinOp,
  UnaryOp,
  StmtKind,
  VarAttrKind,
  EXPR_STRIDE,
  EXPR_KIND,
  EXPR_DATA1,
  VarAccessor,
} from "../dae";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { WasmBailReason, FLAG_VAR_FINAL, FLAG_VAR_EVALUATE } from "./constants";
import { isOmcNewInst } from "./state";
import {
  locIsNull,
  locType,
  locPtr,
  locOffset,
  locLen,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locFindChild,
  locFindDescendant,
  locFindMatchingDescendant,
  locIntern,
  locMatches,
  locChildCount,
} from "./cst";
import { poolMatchesSimple, stripTrailingSubscriptsId, concatArrayIndex1D, concatArrayIndex2D, internStaticString } from "./strings";
import {
  getArrayCtorCount,
  getArrayCtorElement,
  addArrayCtorFromChunked,
  expandColonToArrayCtor,
  resolveVarToArrayCtor,
} from "./arrays";
import { parseArrayDimensionsLoc, parseForIndexRange } from "./dimensions";
import { ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";

  // ───────────────────────────────────────────────────────────────────────────
  // Algorithm sections
  //
  // Statements are written to the DAE statement arena in pre-order; compound
  // statements carry the number of their direct children (see wasm_dae_printer).
  // Every lower*Stmt method returns the number of top-level statements emitted,
  // which can be 0 (e.g. `assert(true, ...)`) or > 1 (statically selected `if`).
  // ───────────────────────────────────────────────────────────────────────────

export function ka_lowerAlgorithmSectionLoc(self: ModelicaFlattener, sectionLoc: u64, prefixPathId: u32) : u32 {
    if (self.hasError) return 0;
    let isInit = false;
    let firstCh = locFirstNonEmptyChild(sectionLoc);
    if (!locIsNull(firstCh) && locMatches(firstCh, "initial")) isInit = true;

    let ev = self.exprVisitor;
    let prevSymbolic = ev.symbolicSubscripts;
    let prevEqCtx = ev.inEquationContext;
    let prevInInitAlg = self.inInitialAlgorithm;
    ev.symbolicSubscripts = true;
    ev.inEquationContext = true;
    self.inInitialAlgorithm = isInit;
    self.scopeStack.push(0, 0, prefixPathId, 0);

    let secStart = self.dae.stmtCount;
    let start = self.stmtItems.length;
    self.collectStmtItems(sectionLoc);
    let end = self.stmtItems.length;
    for (let i = start; i < end; i += 2) {
      let it = self.stmtItemAt(i);
      if (locType(it) == SyntaxType.STATEMENT) {
        self.lowerStatementLoc(it);
        if (self.hasError) break;
      }
    }
    self.stmtItems.length = start;

    self.scopeStack.pop();
    ev.symbolicSubscripts = prevSymbolic;
    ev.inEquationContext = prevEqCtx;
    self.inInitialAlgorithm = prevInInitAlg;
    if (self.hasError) return 0;

    self.algSections.push(secStart);
    self.algSections.push(self.dae.stmtCount - secStart);
    self.algSections.push(isInit ? 1 : 0);
    self.algSectionCount++;
    return 0;
  }

@inline export function ka_stmtItemAt(self: ModelicaFlattener, i: u32) : u64 {
    return (self.stmtItems.get(i) as u64) | ((self.stmtItems.get(i + 1) as u64) << 32);
  }

  /** CST node types that the statement walker treats as opaque items. */
export function ka_isStmtAtom(self: ModelicaFlattener, t: u16) : boolean {
    return t == SyntaxType.STATEMENT || t == SyntaxType.EXPRESSION || t == SyntaxType.FOR_INDICES ||
      t == SyntaxType.FOR_INDEX || t == SyntaxType.COMPONENT_REFERENCE || t == SyntaxType.FUNCTION_CALL ||
      t == SyntaxType.OUTPUT_EXPRESSION_LIST || t == SyntaxType.ASSIGNMENT_STATEMENT ||
      t == SyntaxType.IF_STATEMENT || t == SyntaxType.FOR_STATEMENT || t == SyntaxType.WHILE_STATEMENT ||
      t == SyntaxType.WHEN_STATEMENT || t == SyntaxType.DESCRIPTION || t == SyntaxType.ANNOTATION_CLAUSE ||
      t == SyntaxType.IDENTIFIER;
  }

  /**
   * Pushes the meaningful children of `nodeLoc` onto `stmtItems`, looking through
   * hidden grammar nodes (repeat/seq/choice wrappers). Zero-length nodes are skipped.
   */
export function ka_collectStmtItems(self: ModelicaFlattener, nodeLoc: u64) : void {
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        if (self.isStmtAtom(locType(ch)) || locChildCount(ch) == 0) {
          self.stmtItems.push((ch & 0xffffffff) as u32);
          self.stmtItems.push((ch >> 32) as u32);
        } else {
          self.collectStmtItems(ch);
        }
      }
      ch = locNextSibling(ch);
    }
  }

export function ka_lowerStatementLoc(self: ModelicaFlattener, loc: u64) : u32 {
    if (self.hasError || locIsNull(loc)) return 0;
    let t = locType(loc);
    if (t == SyntaxType.STATEMENT) {
      let start = self.stmtItems.length;
      self.collectStmtItems(loc);
      let end = self.stmtItems.length;
      let oelLoc: u64 = 0;
      let callLoc: u64 = 0;
      for (let i = start; i < end; i += 2) {
        let it = self.stmtItemAt(i);
        let tt = locType(it);
        if (tt == SyntaxType.OUTPUT_EXPRESSION_LIST) oelLoc = it;
        else if (tt == SyntaxType.FUNCTION_CALL) callLoc = it;
      }
      let count: u32 = 0;
      if (oelLoc != 0 && callLoc != 0) {
        count = self.lowerTupleAssignmentStmt(loc, oelLoc, callLoc);
      } else {
        for (let i = start; i < end; i += 2) {
          let it = self.stmtItemAt(i);
          let tt = locType(it);
          if (tt == SyntaxType.DESCRIPTION || tt == SyntaxType.ANNOTATION_CLAUSE || locMatches(it, ";")) continue;
          count += self.lowerStatementLoc(it);
          if (self.hasError) break;
        }
      }
      self.stmtItems.length = start;
      return count;
    }
    if (t == SyntaxType.ASSIGNMENT_STATEMENT) return self.lowerAssignmentStmt(loc);
    if (t == SyntaxType.FUNCTION_CALL) return self.lowerCallStmt(loc);
    if (t == SyntaxType.IF_STATEMENT) return self.lowerIfStmt(loc);
    if (t == SyntaxType.FOR_STATEMENT) return self.lowerForStmt(loc);
    if (t == SyntaxType.WHILE_STATEMENT) return self.lowerWhileStmt(loc);
    if (t == SyntaxType.WHEN_STATEMENT) return self.lowerWhenStmt(loc);
    if (locMatches(loc, "break")) {
      self.dae.addStatement(StmtKind.Break as i32, 0);
      return 1;
    }
    if (locMatches(loc, "return")) {
      self.dae.addStatement(StmtKind.Return as i32, 0);
      return 1;
    }
    self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
    return 0;
  }

  /** Lowers every STATEMENT item in stmtItems[from, to) and returns the emitted count. */
export function ka_lowerStmtItemRange(self: ModelicaFlattener, from: u32, to: u32) : u32 {
    let count: u32 = 0;
    for (let i = from; i < to; i += 2) {
      let it = self.stmtItemAt(i);
      if (locType(it) == SyntaxType.STATEMENT) {
        count += self.lowerStatementLoc(it);
        if (self.hasError) return 0;
      }
    }
    return count;
  }

@inline export function ka_patchStmt(self: ModelicaFlattener, stmtIdx: u32, field: u32, value: u32) : void {
    self.dae.getStmtData().set(stmtIdx * 4 + field, value as i32);
  }

  /** Returns the variable index of an assignment target expression, or -1. */
export function ka_stmtTargetVar(self: ModelicaFlattener, targetId: u32) : i32 {
    if (targetId >= self.dae.exprCount) return -1;
    let k = self.dae.getExprKind(targetId);
    let nameExpr = targetId;
    if (k == ExprKind.Subscript) nameExpr = self.dae.getExprData1(targetId);
    if (nameExpr >= self.dae.exprCount || self.dae.getExprKind(nameExpr) != ExprKind.Name) return -1;
    let pool = self.dae.getStringPool();
    let nameId = self.exprVisitor.resolveVarName(self.dae.getExprData1(nameExpr));
    let v = self.dae.lookupVariableByName(nameId);
    if (v < 0) v = self.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, 1));
    if (v < 0) v = self.dae.lookupVariableByName(concatArrayIndex2D(pool, nameId, 1, 1));
    return v;
  }

  /** True when assigning to the target would produce an assignment diagnostic in the TS path. */
export function ka_isNonAssignableTarget(self: ModelicaFlattener, targetId: u32) : boolean {
    let v = self.stmtTargetVar(targetId);
    if (v < 0) return false;
    let vari = VarAccessor.at(self.dae.getVarData(), v as u32).variability;
    if (vari == Variability.Constant) return true;
    if (vari == Variability.Parameter) {
      if (self.inInitialAlgorithm) {
        let fixedExpr = self.dae.getVarAttrExpr(v as u32, VarAttrKind.Fixed as u32);
        if (fixedExpr != 0xffffffff && self.evalCondExpr(fixedExpr, 0, false) == 0) {
          return false;
        }
      }
      return true;
    }
    return false;
  }

export function ka_lowerAssignmentStmt(self: ModelicaFlattener, loc: u64) : u32 {
    let start = self.stmtItems.length;
    self.collectStmtItems(loc);
    let end = self.stmtItems.length;
    let targetLoc: u64 = 0;
    let valueLoc: u64 = 0;
    let isDer = false;
    let seenAssign = false;
    for (let i = start; i < end; i += 2) {
      let it = self.stmtItemAt(i);
      let tt = locType(it);
      if (locMatches(it, "der")) isDer = true;
      else if (locMatches(it, ":=")) seenAssign = true;
      else if (!seenAssign && tt == SyntaxType.COMPONENT_REFERENCE) targetLoc = it;
      else if (seenAssign && valueLoc == 0) valueLoc = it;
    }
    self.stmtItems.length = start;
    if (isDer || targetLoc == 0 || valueLoc == 0) {
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
      return 0;
    }
    let ev = self.exprVisitor;
    let pool = self.dae.getStringPool();
    // Assignment to a for-loop iterator is a diagnostic in the TS path.
    let baseLoc = locFindDescendant(targetLoc, SyntaxType.IDENTIFIER);
    if (!locIsNull(baseLoc) && ev.getLoopVar(locIntern(pool, baseLoc)) != 0xffffffff) {
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
      return 0;
    }
    let targetId = ev.visitLoc(targetLoc);
    let valId = ev.visitLoc(valueLoc);
    if (targetId == 0xffffffff || valId == 0xffffffff || self.isNonAssignableTarget(targetId)) {
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
      return 0;
    }
    let v = self.stmtTargetVar(targetId);
    let targetIsReal = ev.isRealExpr(targetId) || ev.isRealArrayName(targetId) ||
      (v >= 0 && self.dae.getVarType(v as u32) == (VarType.Real as i32));
    if (v >= 0 && self.dae.getVarType(v as u32) == (VarType.Integer as i32) && ev.isRealExpr(valId)) {
      // Integer := Real is a type error reported by the TS path.
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
      return 0;
    }
    if (targetIsReal && !ev.isRealExpr(valId)) valId = self.algCastToReal(valId);
    if (self.isOmcCompatibility && isOmcNewInst() &&
        self.dae.getExprKind(targetId) == ExprKind.Name && self.dae.getExprKind(valId) == ExprKind.ArrayCtor) {
      let collapsed = self.tryCollapseArrayCtorToWholeExpr(valId, pool);
      if (collapsed != 0xffffffff) valId = collapsed;
    }
    self.dae.addStatement(StmtKind.Assignment as i32, targetId, valId);
    return 1;
  }

  /** Mirrors the TS `castToRealExpr` for scalar statement values. */
export function ka_algCastToReal(self: ModelicaFlattener, valId: u32) : u32 {
    if (valId >= self.dae.exprCount) return valId;
    let ev = self.exprVisitor;
    let k = self.dae.getExprKind(valId);
    if (k == ExprKind.IntLiteral || k == ExprKind.ArrayCtor || k == ExprKind.IfElse) return ev.castToReal(valId);
    if (k == ExprKind.Call) {
      let pool = self.dae.getStringPool();
      let fnId = self.dae.getExprData1(valId);
      let argc = self.dae.getExprRight(valId);
      let firstArg = self.dae.getExprLeft(valId);
      if (poolMatchesSimple(pool, fnId, "fill") && argc >= 2 && firstArg != 0xffffffff && !ev.isRealExpr(firstArg)) {
        let castFirst = ev.castToReal(firstArg);
        if (castFirst != firstArg) {
          let newCall = self.dae.addExpression(ExprKind.Call, fnId, castFirst, argc);
          for (let i: u32 = 1; i < argc; i++) {
            self.dae.addExpression(ExprKind.Tuple, 0, self.dae.getExprLeft(valId + i), 0);
          }
          return newCall;
        }
      }
    }
    if (k == ExprKind.Negate) {
      let operand = self.dae.getExprLeft(valId);
      if (operand < self.dae.exprCount && self.dae.getExprKind(operand) == ExprKind.IntLiteral) {
        return self.dae.addExpression(ExprKind.Negate, 0, ev.castToReal(operand));
      }
    }
    if (self.isScalarIntExpr(valId)) {
      let castId = internStaticString(self.dae.getStringPool(), "/*Real*/");
      return self.dae.addExpression(ExprKind.Call, castId, valId, 1);
    }
    return valId;
  }

export function ka_isScalarIntExpr(self: ModelicaFlattener, id: u32) : boolean {
    if (id >= self.dae.exprCount) return false;
    let k = self.dae.getExprKind(id);
    if (k == ExprKind.IntLiteral) return true;
    if (k == ExprKind.Name) {
      let nameId = self.dae.getExprData1(id);
      if (self.exprVisitor.getLoopVar(nameId) != 0xffffffff) return true;
      let v = self.dae.lookupVariableByName(self.exprVisitor.resolveVarName(nameId));
      return v >= 0 && self.dae.getVarType(v as u32) == (VarType.Integer as i32);
    }
    if (k == ExprKind.Subscript) {
      let count = self.dae.getExprRight(id);
      for (let i: u32 = 0; i < count; i++) {
        let sub = i == 0 ? self.dae.getExprLeft(id) : self.dae.getExprLeft(id + i);
        if (!self.isScalarIntExpr(sub)) return false;
      }
      let v = self.stmtTargetVar(id);
      return v >= 0 && self.dae.getVarType(v as u32) == (VarType.Integer as i32);
    }
    if (k == ExprKind.Binary) {
      let op = self.dae.getExprData1(id) as u16;
      if (op != (BinOp.Add as u16) && op != (BinOp.Sub as u16) && op != (BinOp.Mul as u16)) return false;
      return self.isScalarIntExpr(self.dae.getExprLeft(id)) && self.isScalarIntExpr(self.dae.getExprRight(id));
    }
    if (k == ExprKind.Negate || k == ExprKind.Unary) {
      return self.isScalarIntExpr(self.dae.getExprLeft(id));
    }
    return false;
  }

export function ka_lowerCallStmt(self: ModelicaFlattener, loc: u64) : u32 {
    let pool = self.dae.getStringPool();
    let nameLoc = locFindChild(loc, SyntaxType.COMPONENT_REFERENCE);
    if (locIsNull(nameLoc)) nameLoc = locFindDescendant(loc, SyntaxType.COMPONENT_REFERENCE);
    if (
      !locIsNull(nameLoc) &&
      locMatches(nameLoc, "reinit") &&
      !(self.isOmcCompatibility && !isOmcNewInst()) &&
      locIsNull(locFindMatchingDescendant(self.rootClassLoc, "\"--allowNonStandardModelica=reinitInAlgorithms\""))
    ) {
      self.setErrorAt(WasmBailReason.AlgorithmReinit, loc);
      return 0;
    }
    let callId = self.exprVisitor.visitLoc(loc);
    if (callId == 0xffffffff || callId >= self.dae.exprCount || self.dae.getExprKind(callId) != ExprKind.Call) {
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
      return 0;
    }
    if (!isOmcNewInst() && poolMatchesSimple(pool, self.dae.getExprData1(callId), "assert")) {
      let firstArg = self.dae.getExprLeft(callId);
      if (firstArg < self.dae.exprCount && self.dae.getExprKind(firstArg) == ExprKind.BoolLiteral &&
          self.dae.getExprData1(firstArg) == 1) {
        return 0;
      }
    }
    self.dae.addStatement(StmtKind.ProcedureCall as i32, callId);
    return 1;
  }

export function ka_lowerTupleAssignmentStmt(self: ModelicaFlattener, stmtLoc: u64, oelLoc: u64, callLoc: u64) : u32 {
    let ev = self.exprVisitor;
    let start = self.stmtItems.length;
    self.collectStmtItems(oelLoc);
    let end = self.stmtItems.length;
    // Targets are recorded as (lo, hi) loc pairs in stmtAux; 0/0 marks an empty slot.
    let auxStart = self.stmtAux.length;
    let cur: u64 = 0;
    for (let i = start; i < end; i += 2) {
      let it = self.stmtItemAt(i);
      if (locMatches(it, ",")) {
        self.stmtAux.push((cur & 0xffffffff) as u32);
        self.stmtAux.push((cur >> 32) as u32);
        cur = 0;
      } else if (locType(it) == SyntaxType.EXPRESSION || locType(it) == SyntaxType.COMPONENT_REFERENCE) {
        cur = it;
      }
    }
    self.stmtAux.push((cur & 0xffffffff) as u32);
    self.stmtAux.push((cur >> 32) as u32);
    self.stmtItems.length = start;
    let auxEnd = self.stmtAux.length;
    let n = (auxEnd - auxStart) / 2;

    let callId = ev.visitLoc(callLoc);
    if (callId == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, stmtLoc);
      return 0;
    }
    // Lower targets first so non-assignable ones can bail before anything is emitted.
    for (let i = auxStart; i < auxEnd; i += 2) {
      let tLoc = (self.stmtAux.get(i) as u64) | ((self.stmtAux.get(i + 1) as u64) << 32);
      let tid: u32 = 0xffffffff;
      if (tLoc != 0) {
        tid = ev.visitLoc(tLoc);
        if (tid == 0xffffffff || self.isNonAssignableTarget(tid)) {
          self.stmtAux.length = auxStart;
          self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, stmtLoc);
          return 0;
        }
      }
      self.stmtAux.set(i, tid);
    }
    self.dae.addStatement(StmtKind.ComplexAssignment as i32, n, callId);
    for (let i = auxStart; i < auxEnd; i += 2) {
      self.dae.addStatement(StmtKind.Assignment as i32, self.stmtAux.get(i));
    }
    self.stmtAux.length = auxStart;
    return 1;
  }

  /**
   * Splits an if/when statement into branches. For each branch, pushes
   * [condItemIdx | 0xffffffff for else, bodyFrom, bodyTo, condExpr] onto stmtAux.
   */
export function ka_collectStmtBranches(self: ModelicaFlattener, start: u32, end: u32, openKw: string, elseIfKw: string, endKw: string) : void {
    let inCond = false;
    let cur: i32 = -1;
    for (let i = start; i < end; i += 2) {
      let it = self.stmtItemAt(i);
      if (locMatches(it, openKw) || locMatches(it, elseIfKw)) {
        if (cur >= 0) self.stmtAux.set((cur as u32) + 2, i);
        cur = self.stmtAux.length as i32;
        self.stmtAux.push(0xffffffff);
        self.stmtAux.push(i + 2);
        self.stmtAux.push(end);
        self.stmtAux.push(0xffffffff);
        inCond = true;
      } else if (locMatches(it, "else")) {
        if (cur >= 0) self.stmtAux.set((cur as u32) + 2, i);
        cur = self.stmtAux.length as i32;
        self.stmtAux.push(0xffffffff);
        self.stmtAux.push(i + 2);
        self.stmtAux.push(end);
        self.stmtAux.push(0xffffffff);
        inCond = false;
      } else if (locMatches(it, "then")) {
        if (cur >= 0) self.stmtAux.set((cur as u32) + 1, i + 2);
        inCond = false;
      } else if (locMatches(it, endKw) || locMatches(it, "end")) {
        if (cur >= 0) self.stmtAux.set((cur as u32) + 2, i);
        return;
      } else if (inCond && cur >= 0 && locType(it) == SyntaxType.EXPRESSION) {
        self.stmtAux.set(cur as u32, i);
      }
    }
  }

export function ka_lowerIfStmt(self: ModelicaFlattener, loc: u64) : u32 {
    let ev = self.exprVisitor;
    let start = self.stmtItems.length;
    self.collectStmtItems(loc);
    let end = self.stmtItems.length;
    let auxStart = self.stmtAux.length;
    self.collectStmtBranches(start, end, "if", "elseif", "end if");
    let auxEnd = self.stmtAux.length;

    // Lower all conditions up front; 0/1 = statically false/true, 2 = dynamic.
    for (let b = auxStart; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx == 0xffffffff) continue;
      let condId = ev.visitLoc(self.stmtItemAt(condIdx));
      if (condId == 0xffffffff) {
        self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, self.stmtItemAt(condIdx));
        self.stmtAux.length = auxStart;
        self.stmtItems.length = start;
        return 0;
      }
      self.stmtAux.set(b + 3, condId);
    }

    let count: u32 = 0;
    let root: u32 = 0xffffffff;
    for (let b = auxStart; b < auxEnd; b += 4) {
      if (self.stmtCondState(b) != 0) {
        root = b;
        break;
      }
    }
    if (root != 0xffffffff) {
      let rootState = self.stmtCondState(root);
      if (rootState != 2) {
        // Statically true condition or unconditional else: inline the branch body.
        count = self.lowerStmtItemRange(self.stmtAux.get(root + 1), self.stmtAux.get(root + 2));
      } else {
        let header = self.dae.addStatement(StmtKind.If as i32, self.stmtAux.get(root + 3), 0, 0);
        let thenCount = self.lowerStmtItemRange(self.stmtAux.get(root + 1), self.stmtAux.get(root + 2));
        let active: u32 = 0;
        for (let b = root + 4; b < auxEnd && !self.hasError; b += 4) {
          let st = self.stmtCondState(b);
          if (st == 0) continue;
          let blk = self.dae.addStatement(StmtKind.Block as i32, st == 2 ? self.stmtAux.get(b + 3) : 0xffffffff, 0);
          let n = self.lowerStmtItemRange(self.stmtAux.get(b + 1), self.stmtAux.get(b + 2));
          self.patchStmt(blk, 2, n);
          active++;
          if (st != 2) break;
        }
        self.patchStmt(header, 2, thenCount);
        self.patchStmt(header, 3, active);
        count = 1;
      }
    }
    self.stmtAux.length = auxStart;
    self.stmtItems.length = start;
    return self.hasError ? 0 : count;
  }

  /** Branch condition state for an if-branch record: 0 = false, 1 = true/else, 2 = dynamic. */
export function ka_stmtCondState(self: ModelicaFlattener, b: u32) : u32 {
    if (self.stmtAux.get(b) == 0xffffffff) return 1;
    let condId = self.stmtAux.get(b + 3);
    if (condId < self.dae.exprCount && self.dae.getExprKind(condId) == ExprKind.BoolLiteral) {
      return self.dae.getExprData1(condId) != 0 ? 1 : 0;
    }
    return 2;
  }

export function ka_lowerWhileStmt(self: ModelicaFlattener, loc: u64) : u32 {
    let start = self.stmtItems.length;
    self.collectStmtItems(loc);
    let end = self.stmtItems.length;
    let condLoc: u64 = 0;
    let bodyFrom: u32 = end;
    let bodyTo: u32 = end;
    for (let i = start; i < end; i += 2) {
      let it = self.stmtItemAt(i);
      if (locMatches(it, "loop")) bodyFrom = i + 2;
      else if (locMatches(it, "end while") || locMatches(it, "end")) { bodyTo = i; break; }
      else if (condLoc == 0 && locType(it) == SyntaxType.EXPRESSION) condLoc = it;
    }
    let condId: u32 = condLoc != 0 ? self.exprVisitor.visitLoc(condLoc) : 0xffffffff;
    if (condId == 0xffffffff) {
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
      return 0;
    }
    let header = self.dae.addStatement(StmtKind.While as i32, condId, 0);
    let n = self.lowerStmtItemRange(bodyFrom, bodyTo);
    self.patchStmt(header, 2, n);
    self.stmtItems.length = start;
    return self.hasError ? 0 : 1;
  }

export function ka_markExprParamsEvaluated(self: ModelicaFlattener, exprId: u32, depth: i32 = 0) : void {
    if (exprId >= self.dae.exprCount || depth > 32) return;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Name) {
      let nameId = self.exprVisitor.resolveVarName(self.dae.getExprData1(exprId));
      let vIdx = self.dae.lookupVariableByName(nameId);
      if (vIdx < 0) vIdx = self.dae.lookupVariableByName(self.dae.getExprData1(exprId));
      if (vIdx >= 0) {
        let va = VarAccessor.at(self.dae.getVarData(), vIdx as u32);
        if (va.variability == Variability.Parameter) {
          va.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
        }
      }
      return;
    }
    if (k == ExprKind.Binary || k == ExprKind.Range) {
      if (k == ExprKind.Range) self.markExprParamsEvaluated(self.dae.getExprData1(exprId), depth + 1);
      self.markExprParamsEvaluated(self.dae.getExprLeft(exprId), depth + 1);
      self.markExprParamsEvaluated(self.dae.getExprRight(exprId), depth + 1);
      return;
    }
    if (k == ExprKind.Unary || k == ExprKind.Negate) {
      self.markExprParamsEvaluated(self.dae.getExprLeft(exprId), depth + 1);
      return;
    }
    if (k == ExprKind.Call) {
      let argc = self.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < argc; i++) {
        self.markExprParamsEvaluated(self.dae.getCallArgExprId(exprId, i), depth + 1);
      }
    }
  }

export function ka_lowerForStmt(self: ModelicaFlattener, loc: u64) : u32 {
    let ev = self.exprVisitor;
    let pool = self.dae.getStringPool();
    let start = self.stmtItems.length;
    self.collectStmtItems(loc);
    let end = self.stmtItems.length;
    let indicesLoc: u64 = 0;
    let bodyFrom: u32 = end;
    let bodyTo: u32 = end;
    for (let i = start; i < end; i += 2) {
      let it = self.stmtItemAt(i);
      if (locType(it) == SyntaxType.FOR_INDICES && indicesLoc == 0) indicesLoc = it;
      else if (locMatches(it, "loop")) bodyFrom = i + 2;
      else if (locMatches(it, "end for") || locMatches(it, "end")) { bodyTo = i; break; }
    }
    if (indicesLoc == 0) {
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
      return 0;
    }

    let idxStart = self.stmtItems.length;
    self.collectStmtItems(indicesLoc);
    let idxEnd = self.stmtItems.length;
    // Per index: [headerStmt, iterNameId, previousBinding] on stmtAux.
    let auxStart = self.stmtAux.length;
    let ok = true;
    for (let i = idxStart; i < idxEnd; i += 2) {
      let fi = self.stmtItemAt(i);
      if (locType(fi) != SyntaxType.FOR_INDEX) continue;
      let idLoc = locFindDescendant(fi, SyntaxType.IDENTIFIER);
      let rangeLoc = locFindChild(fi, SyntaxType.EXPRESSION);
      if (locIsNull(rangeLoc)) rangeLoc = locFindDescendant(fi, SyntaxType.EXPRESSION);
      if (locIsNull(idLoc)) {
        self.setErrorAt(WasmBailReason.ForStatementImplicitRange, fi);
        ok = false;
        break;
      }
      let nameId = locIntern(pool, idLoc);
      let rangeId: u32 = 0xffffffff;
      if (locIsNull(rangeLoc)) {
        let prefixPathId = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
        let inferredDim: u32 = 0;
        for (let k = bodyFrom; k < bodyTo; k += 2) {
          let bodyIt = self.stmtItemAt(k);
          inferredDim = self.searchImplicitArrayDim(bodyIt, nameId, prefixPathId);
          if (inferredDim > 0) break;
        }
        if (inferredDim == 0) {
          self.setErrorAt(WasmBailReason.ForStatementImplicitRange, fi);
          ok = false;
          break;
        }
        rangeId = self.dae.addExpression(
          ExprKind.Range,
          self.dae.addIntLiteral(1),
          0xffffffff,
          self.dae.addIntLiteral(inferredDim as i32),
        );
      } else {
        let prevKeep = ev.keepRanges;
        ev.keepRanges = true;
        rangeId = ev.visitLoc(rangeLoc);
        ev.keepRanges = prevKeep;
        if (rangeId == 0xffffffff) {
          self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, rangeLoc);
          ok = false;
          break;
        }
      }
      let header = self.dae.addStatement(StmtKind.For as i32, nameId, rangeId, 1);
      self.stmtAux.push(header);
      self.stmtAux.push(nameId);
      self.stmtAux.push(ev.getLoopVar(nameId));
      ev.setLoopVar(nameId, self.dae.addExpression(ExprKind.Name, nameId));
    }
    let auxEnd = self.stmtAux.length;
    let prunedEmptyFor = false;
    if (ok && auxEnd > auxStart) {
      let firstHeaderStmt = self.stmtAux.get(auxStart);
      if (isOmcNewInst()) {
        for (let bIdx = auxStart; bIdx < auxEnd; bIdx += 3) {
          let hStmt = self.stmtAux.get(bIdx);
          let rId = self.dae.getStmtData().get(hStmt * 4 + 2) as u32;
          self.markExprParamsEvaluated(rId);
        }
      }
      let n = self.lowerStmtItemRange(bodyFrom, bodyTo);
      if (!self.hasError && n == 0) {
        self.dae.stmtCount = firstHeaderStmt;
        prunedEmptyFor = true;
      } else {
        self.patchStmt(self.stmtAux.get(auxEnd - 3), 3, n);
      }
    }
    // Restore iterator bindings innermost-first.
    let b = auxEnd;
    while (b > auxStart) {
      b -= 3;
      let nameId = self.stmtAux.get(b + 1);
      let prev = self.stmtAux.get(b + 2);
      if (prev == 0xffffffff) ev.removeLoopVar(nameId);
      else ev.setLoopVar(nameId, prev);
    }
    self.stmtAux.length = auxStart;
    self.stmtItems.length = start;
    if (!ok && !self.hasError) self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
    return self.hasError || auxEnd == auxStart || prunedEmptyFor ? 0 : 1;
  }

  /** Interned target names of the direct assignment statements in stmtItems[from, to), pushed onto stmtAux. */
export function ka_collectWhenTargets(self: ModelicaFlattener, from: u32, to: u32) : void {
    let pool = self.dae.getStringPool();
    for (let i = from; i < to; i += 2) {
      let it = self.stmtItemAt(i);
      if (locType(it) != SyntaxType.STATEMENT) continue;
      let asg = locFindDescendant(it, SyntaxType.ASSIGNMENT_STATEMENT);
      let nested = locFindDescendant(it, SyntaxType.IF_STATEMENT);
      if (locIsNull(nested)) nested = locFindDescendant(it, SyntaxType.FOR_STATEMENT);
      if (locIsNull(nested)) nested = locFindDescendant(it, SyntaxType.WHILE_STATEMENT);
      if (locIsNull(nested)) nested = locFindDescendant(it, SyntaxType.WHEN_STATEMENT);
      if (locIsNull(asg) || !locIsNull(nested)) continue;
      let tgt = locFindDescendant(asg, SyntaxType.COMPONENT_REFERENCE);
      if (locIsNull(tgt)) continue;
      let id = locIntern(pool, tgt);
      let dup = false;
      for (let k = self.stmtAux.length; k > 0; k--) {
        if (self.stmtAux.get(k - 1) == 0xffffffff) break;
        if (self.stmtAux.get(k - 1) == id) { dup = true; break; }
      }
      if (!dup) self.stmtAux.push(id);
    }
  }

  /** True when every elsewhen branch assigns the same set of variables as the when branch. */
export function ka_whenTargetsMatch(self: ModelicaFlattener, auxStart: u32, auxEnd: u32) : boolean {
    let setsStart = self.stmtAux.length;
    // Then-branch targets, delimited by a 0xffffffff sentinel.
    self.stmtAux.push(0xffffffff);
    let thenFrom = self.stmtAux.length;
    self.collectWhenTargets(self.stmtAux.get(auxStart + 1), self.stmtAux.get(auxStart + 2));
    let thenTo = self.stmtAux.length;
    let match = true;
    for (let b = auxStart + 4; b < auxEnd && match; b += 4) {
      self.stmtAux.push(0xffffffff);
      let ewFrom = self.stmtAux.length;
      self.collectWhenTargets(self.stmtAux.get(b + 1), self.stmtAux.get(b + 2));
      let ewTo = self.stmtAux.length;
      if (ewTo - ewFrom != thenTo - thenFrom) match = false;
      for (let i = thenFrom; i < thenTo && match; i++) {
        let found = false;
        for (let j = ewFrom; j < ewTo; j++) {
          if (self.stmtAux.get(j) == self.stmtAux.get(i)) { found = true; break; }
        }
        if (!found) match = false;
      }
      self.stmtAux.length = ewFrom - 1;
    }
    self.stmtAux.length = setsStart;
    return match;
  }

export function ka_lowerWhenStmt(self: ModelicaFlattener, loc: u64) : u32 {
    let ev = self.exprVisitor;
    let start = self.stmtItems.length;
    self.collectStmtItems(loc);
    let end = self.stmtItems.length;
    let auxStart = self.stmtAux.length;
    self.collectStmtBranches(start, end, "when", "elsewhen", "end when");
    let auxEnd = self.stmtAux.length;
    let bail = auxEnd == auxStart;

    for (let b = auxStart; b < auxEnd && !bail; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx == 0xffffffff) { bail = true; break; }
      let condLoc = self.stmtItemAt(condIdx);
      // Non-discrete / clocked conditions are diagnostics in the TS path.
      if (!locIsNull(locFindMatchingDescendant(condLoc, "noEvent")) ||
          !locIsNull(locFindMatchingDescendant(condLoc, "Clock"))) { bail = true; break; }
      let condId = ev.visitLoc(condLoc);
      if (condId == 0xffffffff) { bail = true; break; }
      self.stmtAux.set(b + 3, condId);
    }
    if (bail) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.AlgorithmStatementUnsupported, loc);
      return 0;
    }

    let header = self.dae.addStatement(StmtKind.When as i32, self.stmtAux.get(auxStart + 3), 0, (auxEnd - auxStart) / 4 - 1);
    let thenCount = self.lowerStmtItemRange(self.stmtAux.get(auxStart + 1), self.stmtAux.get(auxStart + 2));
    self.patchStmt(header, 2, thenCount);
    for (let b = auxStart + 4; b < auxEnd && !self.hasError; b += 4) {
      let blk = self.dae.addStatement(StmtKind.Block as i32, self.stmtAux.get(b + 3), 0);
      let n = self.lowerStmtItemRange(self.stmtAux.get(b + 1), self.stmtAux.get(b + 2));
      self.patchStmt(blk, 2, n);
    }
    self.stmtAux.length = auxStart;
    self.stmtItems.length = start;
    return self.hasError ? 0 : 1;
  }


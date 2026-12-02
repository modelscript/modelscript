// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { EqKind, ExprKind } from "../dae";
import { ChunkedInt32Array, createChunkedInt32Array } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { WasmBailReason, EXPR_BREAK_COMPONENT_SENTINEL } from "./constants";
import {
  locIsNull,
  locType,
  locLen,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locFindChild,
  locFindDescendant,
  locFindMatchingDescendant,
  locIntern,
  locInternCompact,
  locMatches,
  locChildCount,
  CstNodeView,
} from "./cst";
import { internStaticString, poolMatchesSimple, stripTrailingSubscriptsId } from "./strings";
import { getArrayCtorCount, getArrayCtorElement, resolveVarToArrayCtor } from "./arrays";
import { isConnectorClassLoc, isExpandableConnectorClassLoc } from "./cst-lookup";
import { ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function ke_isEqAtom(self: ModelicaFlattener, t: u16) : boolean {
    return t == SyntaxType.SOME_EQUATION || t == SyntaxType.EQUATION_OR_PROCEDURE ||
      t == SyntaxType.SIMPLE_EQUATION || t == SyntaxType.CONNECT_EQUATION ||
      t == SyntaxType.FUNCTION_CALL || t == SyntaxType.EXPRESSION ||
      t == SyntaxType.IF_EQUATION || t == SyntaxType.FOR_EQUATION ||
      t == SyntaxType.WHEN_EQUATION || t == SyntaxType.DESCRIPTION;
  }

export function ke_collectEqItems(self: ModelicaFlattener, nodeLoc: u64) : void {
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        if (self.isEqAtom(locType(ch)) || locChildCount(ch) == 0) {
          self.stmtItems.push((ch & 0xffffffff) as u32);
          self.stmtItems.push((ch >> 32) as u32);
        } else {
          self.collectEqItems(ch);
        }
      }
      ch = locNextSibling(ch);
    }
  }

export function ke_emitInlineSimplePair(self: ModelicaFlattener, lhsId: u32, rhsId: u32, out: ChunkedInt32Array, depth: i32 = 0) : void {
    if (depth < 8 && self.dae.getExprKind(lhsId) == ExprKind.ArrayCtor && self.dae.getExprKind(rhsId) == ExprKind.ArrayCtor) {
      let lCount = getArrayCtorCount(self.dae, lhsId);
      let rCount = getArrayCtorCount(self.dae, rhsId);
      if (lCount > 0 && lCount == rCount) {
        for (let i: u32 = 0; i < lCount; i++) {
          let lElem = getArrayCtorElement(self.dae, lhsId, i);
          let rElem = getArrayCtorElement(self.dae, rhsId, i);
          self.emitInlineSimplePair(lElem, rElem, out, depth + 1);
        }
        return;
      }
    }
    if (self.exprVisitor.isRealExpr(lhsId) && !self.exprVisitor.isRealExpr(rhsId)) {
      rhsId = self.exprVisitor.castToReal(rhsId);
    } else if (!self.exprVisitor.isRealExpr(lhsId) && self.exprVisitor.isRealExpr(rhsId)) {
      lhsId = self.exprVisitor.castToReal(lhsId);
    }
    out.push(EqKind.Simple as i32);
    out.push(lhsId as i32);
    out.push(rhsId as i32);
  }

export function ke_lowerInlineEquation(self: ModelicaFlattener, eqLoc: u64, out: ChunkedInt32Array, isWhen: boolean) : boolean {
    if (locIsNull(eqLoc) || locMatches(eqLoc, ";") || locLen(eqLoc) == 0 || locType(eqLoc) == SyntaxType.DESCRIPTION) return true;
    let t = locType(eqLoc);
    if (t == SyntaxType.SIMPLE_EQUATION) {
      let eq = CstNodeView.at(eqLoc);
      let lhsLoc: u64 = 0;
      let rhsLoc: u64 = 0;
      let chLoc = eq.firstChildLoc;
      while (!locIsNull(chLoc)) {
        let ch = CstNodeView.at(chLoc);
        if (ch.byteLength > 0) {
          if (lhsLoc == 0) {
            lhsLoc = chLoc;
          } else if (ch.matches("=")) {
            // skip '='
          } else if (rhsLoc == 0) {
            rhsLoc = chLoc;
          }
        }
        chLoc = locNextSibling(chLoc);
      }
      if (locIsNull(lhsLoc) || locIsNull(rhsLoc)) {
        lhsLoc = eq.child(0).loc;
        rhsLoc = eq.child(2).loc;
        if (locIsNull(rhsLoc)) rhsLoc = eq.child(1).loc;
      }
      if (locIsNull(lhsLoc) || locIsNull(rhsLoc)) {
        self.setErrorAt(WasmBailReason.SimpleEquationOperands, eqLoc);
        return false;
      }
      let lhsId = self.exprVisitor.visitLoc(lhsLoc);
      let rhsId = self.exprVisitor.visitLoc(rhsLoc);
      if (lhsId == 0xffffffff || rhsId == 0xffffffff) {
        self.setErrorAt(WasmBailReason.SimpleEquationExpr, eqLoc);
        return false;
      }
      let pool = self.dae.getStringPool();
      lhsId = resolveVarToArrayCtor(self.dae, pool, lhsId, self.exprVisitor.tempBuffer);
      rhsId = resolveVarToArrayCtor(self.dae, pool, rhsId, self.exprVisitor.tempBuffer);
      if (isWhen) {
        let lhsKind = self.dae.getExprKind(lhsId);
        if (lhsKind == ExprKind.Binary || lhsKind == ExprKind.RealLiteral ||
            lhsKind == ExprKind.IntLiteral || lhsKind == ExprKind.Unary) {
          self.setErrorAt(WasmBailReason.InvalidWhenLhs, lhsLoc);
          return false;
        }
      }
      if (!isWhen) {
        self.emitInlineSimplePair(lhsId, rhsId, out);
        return true;
      }
      if (self.exprVisitor.isRealExpr(lhsId) && !self.exprVisitor.isRealExpr(rhsId)) {
        rhsId = self.exprVisitor.castToReal(rhsId);
      } else if (!self.exprVisitor.isRealExpr(lhsId) && self.exprVisitor.isRealExpr(rhsId)) {
        lhsId = self.exprVisitor.castToReal(lhsId);
      }
      out.push(EqKind.Simple as i32);
      out.push(lhsId as i32);
      out.push(rhsId as i32);
      return true;
    }
    if (t == SyntaxType.FUNCTION_CALL) {
      let compRef = locFindChild(eqLoc, SyntaxType.COMPONENT_REFERENCE);
      if (locIsNull(compRef)) compRef = locFirstNonEmptyChild(eqLoc);
      let pool = self.dae.getStringPool();
      let fnNameId = locIntern(pool, compRef);
      if (self.isConnectionsOp(fnNameId)) {
        self.handleConnectionsOp(eqLoc, fnNameId);
        return true;
      }
      let callExpr = self.exprVisitor.visitLoc(eqLoc);
      if (callExpr == 0xffffffff) {
        self.setErrorAt(WasmBailReason.SimpleEquationExpr, eqLoc);
        return false;
      }
      if (
        poolMatchesSimple(pool, fnNameId, "reinit") &&
        self.dae.getExprKind(callExpr) == ExprKind.Call &&
        self.dae.getExprRight(callExpr) == 2
      ) {
        let arg0 = self.dae.getExprLeft(callExpr);
        let arg1 = self.dae.getExprLeft(callExpr + 1);
        if (
          self.dae.getExprKind(arg0) == ExprKind.ArrayCtor &&
          self.dae.getExprKind(arg1) == ExprKind.ArrayCtor
        ) {
          let n0 = getArrayCtorCount(self.dae, arg0);
          let n1 = getArrayCtorCount(self.dae, arg1);
          if (n0 == n1 && n0 > 0) {
            for (let k: u32 = 0; k < n0; k++) {
              let e0 = getArrayCtorElement(self.dae, arg0, k);
              let e1 = getArrayCtorElement(self.dae, arg1, k);
              if (self.exprVisitor.isRealExpr(e0) && !self.exprVisitor.isRealExpr(e1)) {
                e1 = self.exprVisitor.castToReal(e1);
              }
              let rCall = self.dae.addCall(fnNameId as i32, e0, 2);
              self.dae.addExpression(ExprKind.Tuple, 0, e1, 0);
              out.push(EqKind.FunctionCall as i32);
              out.push(rCall as i32);
              out.push(0xffffffff);
            }
            return true;
          }
        }
      }
      out.push(EqKind.FunctionCall as i32);
      out.push(callExpr as i32);
      out.push(0xffffffff);
      return true;
    }
    if (t == SyntaxType.IF_EQUATION) {
      return self.lowerIfEquationInner(eqLoc, false, out) != 0;
    }
    if (t == SyntaxType.FOR_EQUATION) {
      self.lowerForEquation(eqLoc, false, out, isWhen);
      return !self.hasError;
    }
    if (t != SyntaxType.CLASS_DEFINITION && locChildCount(eqLoc) > 0) {
      let ch = locFirstChild(eqLoc);
      while (!locIsNull(ch)) {
        if (!locMatches(ch, ";") && locLen(ch) > 0 && locType(ch) != SyntaxType.DESCRIPTION) {
          if (!self.lowerInlineEquation(ch, out, isWhen)) return false;
        }
        ch = locNextSibling(ch);
      }
      return true;
    }
    return false;
  }

export function ke_lowerIfEquation(self: ModelicaFlattener, ifLoc: u64, isInitial: boolean) : u32 {
    return self.lowerIfEquationInner(ifLoc, isInitial, null);
  }

export function ke_lowerIfEquationInner(self: ModelicaFlattener, ifLoc: u64, isInitial: boolean, outInline: ChunkedInt32Array | null) : u32 {
    let start = self.stmtItems.length;
    self.collectEqItems(ifLoc);
    let end = self.stmtItems.length;
    let auxStart = self.stmtAux.length;
    self.collectStmtBranches(start, end, "if", "elseif", "end if");
    let auxEnd = self.stmtAux.length;

    let numBranches = (auxEnd - auxStart) / 4;
    if (numBranches == 0) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, ifLoc);
      return 0;
    }

    // Static parameter branch evaluation
    let isDynamic = false;
    let chosenBranch: i32 = -1;

    for (let b = auxStart; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx != 0xffffffff) {
        let condLoc = self.stmtItemAt(condIdx);
        let condId = self.exprVisitor.visitLoc(condLoc);
        if (condId == 0xffffffff) {
          isDynamic = true;
          break;
        }
        let st = self.evalCondExpr(condId);
        if (st == 2) {
          isDynamic = true;
          break;
        } else if (st == 1) {
          chosenBranch = (b - auxStart) / 4;
          break;
        }
      } else {
        chosenBranch = (b - auxStart) / 4;
        break;
      }
    }

    if (!isDynamic) {
      if (chosenBranch < 0) {
        self.stmtAux.length = auxStart;
        self.stmtItems.length = start;
        return outInline != null ? 1 : 0;
      }
      let b = auxStart + (chosenBranch as u32) * 4;
      let bodyFrom = self.stmtAux.get(b + 1);
      let bodyTo = self.stmtAux.get(b + 2);
      let locs = new Array<u64>();
      for (let i = bodyFrom; i < bodyTo; i += 2) {
        let it = self.stmtItemAt(i);
        if (!locMatches(it, ";") && locLen(it) > 0 && locType(it) != SyntaxType.DESCRIPTION) {
          locs.push(it);
        }
      }
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      if (outInline != null) {
        for (let i: i32 = 0; i < locs.length; i++) {
          if (!self.lowerInlineEquation(locs[i], outInline, false)) return 0;
          if (self.hasError) return 0;
        }
        return 1;
      }
      let count: u32 = 0;
      for (let i: i32 = 0; i < locs.length; i++) {
        count += self.lowerEquationNode(locs[i], isInitial);
        if (self.hasError) break;
      }
      return self.hasError ? 0 : count;
    }

    // Dynamic if-equation: check for connect()
    for (let b = auxStart; b < auxEnd; b += 4) {
      let bodyFrom = self.stmtAux.get(b + 1);
      let bodyTo = self.stmtAux.get(b + 2);
      for (let i = bodyFrom; i < bodyTo; i += 2) {
        let it = self.stmtItemAt(i);
        if (!locMatches(it, ";") && locLen(it) > 0 && locType(it) != SyntaxType.DESCRIPTION) {
          if (!locIsNull(locFindDescendant(it, SyntaxType.CONNECT_EQUATION))) {
            self.stmtAux.length = auxStart;
            self.stmtItems.length = start;
            self.setErrorAt(WasmBailReason.ConnectInDynamicIf, it);
            return 0;
          }
        }
      }
    }

    let firstCondIdx = self.stmtAux.get(auxStart);
    if (firstCondIdx == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, ifLoc);
      return 0;
    }
    let firstCondLoc = self.stmtItemAt(firstCondIdx);
    let firstCondId = self.exprVisitor.visitLoc(firstCondLoc);
    if (firstCondId == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, firstCondLoc);
      return 0;
    }

    // Buffer all branch equations before appending to `self.ifRecords` so nested if-equations
    // can emit their own complete sub-records without interleaving.
    let thenEqs = createChunkedInt32Array(16);
    let thenFrom = self.stmtAux.get(auxStart + 1);
    let thenTo = self.stmtAux.get(auxStart + 2);
    for (let i = thenFrom; i < thenTo; i += 2) {
      let eqLoc = self.stmtItemAt(i);
      if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
        if (!self.lowerInlineEquation(eqLoc, thenEqs, false)) {
          self.stmtAux.length = auxStart;
          self.stmtItems.length = start;
          if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
          return 0;
        }
      }
    }

    let elseIfBranchCount: i32 = 0;
    let elseIfBuf = createChunkedInt32Array(16);
    let tempEqs = createChunkedInt32Array(16);
    for (let b = auxStart + 4; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx != 0xffffffff) {
        let condLoc = self.stmtItemAt(condIdx);
        let elseCondId = self.exprVisitor.visitLoc(condLoc);
        if (elseCondId == 0xffffffff) {
          self.stmtAux.length = auxStart;
          self.stmtItems.length = start;
          self.setErrorAt(WasmBailReason.WhenOrIfEquation, condLoc);
          return 0;
        }
        let bFrom = self.stmtAux.get(b + 1);
        let bTo = self.stmtAux.get(b + 2);
        tempEqs.length = 0;
        for (let i = bFrom; i < bTo; i += 2) {
          let eqLoc = self.stmtItemAt(i);
          if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
            if (!self.lowerInlineEquation(eqLoc, tempEqs, false)) {
              self.stmtAux.length = auxStart;
              self.stmtItems.length = start;
              if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
              return 0;
            }
          }
        }
        elseIfBranchCount++;
        elseIfBuf.push(elseCondId as i32);
        elseIfBuf.push((tempEqs.length / 3) as i32);
        for (let i: u32 = 0; i < tempEqs.length; i++) {
          elseIfBuf.push(tempEqs.get(i));
        }
      }
    }

    let elseEqs = createChunkedInt32Array(16);
    for (let b = auxStart + 4; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx == 0xffffffff) {
        let bFrom = self.stmtAux.get(b + 1);
        let bTo = self.stmtAux.get(b + 2);
        for (let i = bFrom; i < bTo; i += 2) {
          let eqLoc = self.stmtItemAt(i);
          if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
            if (!self.lowerInlineEquation(eqLoc, elseEqs, false)) {
              self.stmtAux.length = auxStart;
              self.stmtItems.length = start;
              if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
              return 0;
            }
          }
        }
        break;
      }
    }

    let ifEqIdx: i32 = outInline == null ? (self.dae.addEquation(EqKind.If as i32, firstCondId, 0) as i32) : -1;
    let recIdx = self.ifRecordCount as i32;

    self.ifRecords.push(ifEqIdx);
    self.ifRecords.push(firstCondId as i32);
    self.ifRecords.push((thenEqs.length / 3) as i32);
    for (let i: u32 = 0; i < thenEqs.length; i++) {
      self.ifRecords.push(thenEqs.get(i));
    }
    self.ifRecords.push(elseIfBranchCount);
    for (let i: u32 = 0; i < elseIfBuf.length; i++) {
      self.ifRecords.push(elseIfBuf.get(i));
    }
    self.ifRecords.push((elseEqs.length / 3) as i32);
    for (let i: u32 = 0; i < elseEqs.length; i++) {
      self.ifRecords.push(elseEqs.get(i));
    }

    self.ifRecordCount++;
    if (outInline != null) {
      outInline.push(EqKind.If as i32);
      outInline.push(firstCondId as i32);
      outInline.push(recIdx);
    }
    self.stmtAux.length = auxStart;
    self.stmtItems.length = start;
    return 1;
  }

export function ke_lowerWhenEquation(self: ModelicaFlattener, whenLoc: u64, isInitial: boolean) : u32 {
    if (isInitial) {
      self.setErrorAt(WasmBailReason.WhenInInitialEquation, whenLoc);
      return 0;
    }

    let start = self.stmtItems.length;
    self.collectEqItems(whenLoc);
    let end = self.stmtItems.length;
    let auxStart = self.stmtAux.length;
    self.collectStmtBranches(start, end, "when", "elsewhen", "end when");
    let auxEnd = self.stmtAux.length;

    let numBranches = (auxEnd - auxStart) / 4;
    if (numBranches == 0) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, whenLoc);
      return 0;
    }

    // Check conditions for noEvent and connect()
    for (let b = auxStart; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx != 0xffffffff) {
        let condLoc = self.stmtItemAt(condIdx);
        if (
          !locIsNull(locFindMatchingDescendant(condLoc, "noEvent")) ||
          (numBranches > 1 && !locIsNull(locFindMatchingDescendant(condLoc, "Clock")))
        ) {
          self.stmtAux.length = auxStart;
          self.stmtItems.length = start;
          self.setErrorAt(WasmBailReason.WhenConditionNonDiscrete, condLoc);
          return 0;
        }
      }
      let bFrom = self.stmtAux.get(b + 1);
      let bTo = self.stmtAux.get(b + 2);
      for (let i = bFrom; i < bTo; i += 2) {
        let eqLoc = self.stmtItemAt(i);
        if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
          if (!locIsNull(locFindDescendant(eqLoc, SyntaxType.CONNECT_EQUATION))) {
            self.stmtAux.length = auxStart;
            self.stmtItems.length = start;
            self.setErrorAt(WasmBailReason.ConnectInWhen, eqLoc);
            return 0;
          }
        }
      }
    }

    let firstCondIdx = self.stmtAux.get(auxStart);
    if (firstCondIdx == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, whenLoc);
      return 0;
    }
    let firstCondLoc = self.stmtItemAt(firstCondIdx);
    let firstCondId = self.exprVisitor.visitLoc(firstCondLoc);
    if (firstCondId == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, firstCondLoc);
      return 0;
    }
    if (self.dae.getExprKind(firstCondId) == ExprKind.Name) {
      firstCondId = resolveVarToArrayCtor(self.dae, self.dae.getStringPool(), firstCondId, self.exprVisitor.tempBuffer);
    }

    let whenEqIdx = self.dae.addEquation(EqKind.When as i32, firstCondId, 0);

    let tempEqs = createChunkedInt32Array(32);
    self.whenRecords.push(whenEqIdx as i32);
    self.whenRecords.push(firstCondId as i32);

    let thenFrom = self.stmtAux.get(auxStart + 1);
    let thenTo = self.stmtAux.get(auxStart + 2);
    tempEqs.length = 0;
    for (let i = thenFrom; i < thenTo; i += 2) {
      let eqLoc = self.stmtItemAt(i);
      if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
        if (!self.lowerInlineEquation(eqLoc, tempEqs, true)) {
          self.stmtAux.length = auxStart;
          self.stmtItems.length = start;
          if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
          return 0;
        }
      }
    }
    self.whenRecords.push((tempEqs.length / 3) as i32);
    for (let i: u32 = 0; i < tempEqs.length; i++) {
      self.whenRecords.push(tempEqs.get(i));
    }

    // Elsewhen branches
    self.whenRecords.push((numBranches - 1) as i32);
    for (let b = auxStart + 4; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      let condLoc = condIdx != 0xffffffff ? self.stmtItemAt(condIdx) : 0;
      let elseCondId = condLoc != 0 ? self.exprVisitor.visitLoc(condLoc) : 0xffffffff;
      if (elseCondId == 0xffffffff) {
        self.stmtAux.length = auxStart;
        self.stmtItems.length = start;
        self.setErrorAt(WasmBailReason.WhenOrIfEquation, condLoc);
        return 0;
      }
      if (self.dae.getExprKind(elseCondId) == ExprKind.Name) {
        elseCondId = resolveVarToArrayCtor(self.dae, self.dae.getStringPool(), elseCondId, self.exprVisitor.tempBuffer);
      }
      let bFrom = self.stmtAux.get(b + 1);
      let bTo = self.stmtAux.get(b + 2);
      tempEqs.length = 0;
      for (let i = bFrom; i < bTo; i += 2) {
        let eqLoc = self.stmtItemAt(i);
        if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
          if (!self.lowerInlineEquation(eqLoc, tempEqs, true)) {
            self.stmtAux.length = auxStart;
            self.stmtItems.length = start;
            if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
            return 0;
          }
        }
      }
      self.whenRecords.push(elseCondId as i32);
      self.whenRecords.push((tempEqs.length / 3) as i32);
      for (let i: u32 = 0; i < tempEqs.length; i++) {
        self.whenRecords.push(tempEqs.get(i));
      }
    }

    self.whenRecordCount++;
    self.stmtAux.length = auxStart;
    self.stmtItems.length = start;
    return 1;
  }

export function ke_collectConnectRefs(self: ModelicaFlattener, loc: u64) : void {
    let ch = locFirstChild(loc);
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        let t = locType(ch);
        if (t == SyntaxType.COMPONENT_REFERENCE) {
          if (self.connectRefFound == 0) {
            self.connectRef1 = ch;
            self.connectRefFound = 1;
          } else if (self.connectRefFound == 1) {
            self.connectRef2 = ch;
            self.connectRefFound = 2;
            return;
          }
        } else if ((t == SyntaxType.NAME || t == SyntaxType.IDENTIFIER || t == SyntaxType.TOKEN_IDENTIFIER_ALT) && !locMatches(ch, "connect")) {
          if (self.connectRefFound == 0) {
            self.connectRef1 = ch;
            self.connectRefFound = 1;
          } else if (self.connectRefFound == 1) {
            self.connectRef2 = ch;
            self.connectRefFound = 2;
            return;
          }
        } else if (locChildCount(ch) > 0 && !locMatches(ch, "connect") && !locMatches(ch, "(") && !locMatches(ch, ")") && !locMatches(ch, ",") && !locMatches(ch, ";")) {
          self.collectConnectRefs(ch);
          if (self.connectRefFound >= 2) return;
        }
      }
      ch = locNextSibling(ch);
    }
  }

export function ke_lowerConnectEquation(self: ModelicaFlattener, eqLoc: u64) : u32 {
    self.connectRef1 = 0;
    self.connectRef2 = 0;
    self.connectRefFound = 0;
    self.collectConnectRefs(eqLoc);
    if (self.connectRefFound < 2) return 0;
    let c1 = self.connectRef1;
    let c2 = self.connectRef2;

    let pool = self.dae.getStringPool();
    let prefixId = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
    let raw1 = locInternCompact(pool, c1);
    let raw2 = locInternCompact(pool, c2);
    let full1 = prefixId != 0 ? pool.concatIds(prefixId, raw1) : raw1;
    let full2 = prefixId != 0 ? pool.concatIds(prefixId, raw2) : raw2;
    let resolvedFull1 = self.resolveOuterToInner(pool, full1);
    let resolvedFull2 = self.resolveOuterToInner(pool, full2);
    if (self.isComponentDisabled(full1, pool) || (resolvedFull1 != full1 && self.isComponentDisabled(resolvedFull1, pool)) ||
        self.isComponentDisabled(full2, pool) || (resolvedFull2 != full2 && self.isComponentDisabled(resolvedFull2, pool))) {
      return 0;
    }
    if (self.scopeStackPtr != 0) {
      let ss = changetype<ScopeStack>(self.scopeStackPtr);
      let bcPrefix = internStaticString(pool, "__break_connect__");
      let bcKey = pool.concatIds(bcPrefix, pool.concatIds(raw1, raw2));
      if (ss.lookupCurrentPrefix(bcKey, prefixId) == EXPR_BREAK_COMPONENT_SENTINEL) {
        return 0;
      }
      let r1Loc = locFindDescendant(c1, SyntaxType.IDENTIFIER);
      if (locIsNull(r1Loc)) r1Loc = locFindDescendant(c1, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (!locIsNull(r1Loc) && ss.lookupCurrentPrefix(locIntern(pool, r1Loc), prefixId) == EXPR_BREAK_COMPONENT_SENTINEL) {
        return 0;
      }
      let r2Loc = locFindDescendant(c2, SyntaxType.IDENTIFIER);
      if (locIsNull(r2Loc)) r2Loc = locFindDescendant(c2, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (!locIsNull(r2Loc) && ss.lookupCurrentPrefix(locIntern(pool, r2Loc), prefixId) == EXPR_BREAK_COMPONENT_SENTINEL) {
        return 0;
      }
    }

    let prevConnRef = self.exprVisitor.inConnectRef;
    self.exprVisitor.inConnectRef = true;
    let e1 = self.exprVisitor.visitLoc(c1);
    let e2 = self.exprVisitor.visitLoc(c2);
    self.exprVisitor.inConnectRef = prevConnRef;
    if (e1 == 0xffffffff || e2 == 0xffffffff) {
      self.setErrorAt(WasmBailReason.ConnectRefExpr, eqLoc);
      return 0;
    }

    let isC1Outside = self.isConnectRefOutside(raw1, prefixId, pool);
    let isC2Outside = self.isConnectRefOutside(raw2, prefixId, pool);
    let connFlags: u32 = (isC1Outside ? 1 : 0) | (isC2Outside ? 2 : 0);

    return self.emitExpandedConnect(e1, e2, connFlags);
  }

export function ke_emitExpandedConnect(self: ModelicaFlattener, e1: u32, e2: u32, connFlags: u32) : u32 {
    let pool = self.dae.getStringPool();
    let ce1 = self.dae.getExprKind(e1) == ExprKind.ArrayCtor ? e1 : resolveVarToArrayCtor(self.dae, pool, e1, self.exprVisitor.tempBuffer, true);
    let ce2 = self.dae.getExprKind(e2) == ExprKind.ArrayCtor ? e2 : resolveVarToArrayCtor(self.dae, pool, e2, self.exprVisitor.tempBuffer, true);
    if (self.dae.getExprKind(ce1) == ExprKind.ArrayCtor && self.dae.getExprKind(ce2) == ExprKind.ArrayCtor) {
      e1 = ce1;
      e2 = ce2;
      let n1 = getArrayCtorCount(self.dae, e1);
      let n2 = getArrayCtorCount(self.dae, e2);
      if (n1 == n2 && n1 > 0) {
        let total: u32 = 0;
        for (let i: u32 = 0; i < n1; i++) {
          total += self.emitExpandedConnect(getArrayCtorElement(self.dae, e1, i), getArrayCtorElement(self.dae, e2, i), connFlags);
        }
        return total;
      }
    }
    self.dae.addEquation(EqKind.Connect, e1, e2, connFlags);
    return 1;
  }

export function ke_isConnectRefOutside(self: ModelicaFlattener, rawId: u32, prefixId: u32, pool: ArenaStringPool) : boolean {
    if (!pool.hasDot(rawId) && prefixId != 0) return true;
    let firstSeg = rawId;
    while (pool.hasDot(firstSeg)) {
      firstSeg = pool.getParentPrefix(firstSeg);
    }
    firstSeg = stripTrailingSubscriptsId(pool, firstSeg);
    let fullSeg = prefixId != 0 ? pool.concatIds(prefixId, firstSeg) : firstSeg;
    let segCls = self.resolveComponentTypeClassLoc(self.currentClassLoc, fullSeg, pool, 4);
    if (locIsNull(segCls)) {
      segCls = self.resolveComponentTypeClassLoc(self.currentClassLoc, firstSeg, pool, 4);
    }
    if (!locIsNull(segCls)) {
      return isConnectorClassLoc(segCls) || isExpandableConnectorClassLoc(segCls, self.rootProgramLoc, pool);
    }
    return false;
  }

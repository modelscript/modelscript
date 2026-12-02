// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  Variability,
  ExprKind,
  BinOp,
  UnaryOp,
  VarAttrKind,
  VarAccessor,
} from "../dae";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { FLAG_VAR_FINAL, FLAG_VAR_EVALUATE } from "./constants";
import { isOmcNewInst } from "./state";
import {
  locIsNull,
  locType,
  locFirstChild,
  locNextSibling,
  locFindDescendant,
  locIntern,
} from "./cst";
import {
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  stripTrailingSubscriptsId,
  getPathLastPart,
} from "./strings";
import {
  getArrayCtorCount,
  getArrayCtorElement,
  addArrayCtorFromChunked,
  evalNumberOfSymmetricBaseSystems,
} from "./arrays";
import { ScopeStack, findBindingExpressionLoc } from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function ke_exprContainsCall(self: ModelicaFlattener, exprId: u32, depth: i32 = 0) : boolean {
    if (exprId >= self.dae.exprCount || depth > 24) return false;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Call || k == ExprKind.Comprehension) return true;
    if (k == ExprKind.Unary || k == ExprKind.Negate) {
      return self.exprContainsCall(self.dae.getExprLeft(exprId), depth + 1);
    }
    if (k == ExprKind.Binary || k == ExprKind.IfElse) {
      return self.exprContainsCall(self.dae.getExprLeft(exprId), depth + 1) ||
        self.exprContainsCall(self.dae.getExprRight(exprId), depth + 1);
    }
    return false;
  }

export function ke_exprContainsNonCastCall(self: ModelicaFlattener, exprId: u32, depth: i32 = 0) : boolean {
    if (exprId >= self.dae.exprCount || depth > 24) return false;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Call) {
      let fnId = self.dae.getExprData1(exprId);
      let pool = self.dae.getStringPool();
      if (!poolMatchesSimple(pool, fnId, "/*Real*/") && !poolMatchesSimple(pool, fnId, "Real")) {
        return true;
      }
      let argc = self.dae.getExprRight(exprId);
      if (argc > 0 && self.exprContainsNonCastCall(self.dae.getExprLeft(exprId), depth + 1)) return true;
      for (let i: u32 = 1; i < argc; i++) {
        if (exprId + i < self.dae.exprCount && self.dae.getExprKind(exprId + i) == ExprKind.Tuple) {
          if (self.exprContainsNonCastCall(self.dae.getExprLeft(exprId + i), depth + 1)) return true;
        }
      }
      return false;
    }
    if (k == ExprKind.Unary || k == ExprKind.Negate || k == ExprKind.Der || k == ExprKind.Pre) {
      return self.exprContainsNonCastCall(self.dae.getExprLeft(exprId), depth + 1);
    }
    if (k == ExprKind.Binary) {
      return self.exprContainsNonCastCall(self.dae.getExprLeft(exprId), depth + 1) ||
        self.exprContainsNonCastCall(self.dae.getExprRight(exprId), depth + 1);
    }
    if (k == ExprKind.IfElse) {
      return self.exprContainsNonCastCall(self.dae.getExprData1(exprId), depth + 1) ||
        self.exprContainsNonCastCall(self.dae.getExprLeft(exprId), depth + 1) ||
        self.exprContainsNonCastCall(self.dae.getExprRight(exprId), depth + 1);
    }
    if (k == ExprKind.ArrayCtor) {
      let cnt = getArrayCtorCount(self.dae, exprId);
      for (let i: u32 = 0; i < cnt; i++) {
        if (self.exprContainsNonCastCall(getArrayCtorElement(self.dae, exprId, i), depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.Subscript) {
      if (self.exprContainsNonCastCall(self.dae.getExprData1(exprId), depth + 1)) return true;
      let sc = self.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < sc; i++) {
        let si = i == 0 ? self.dae.getExprLeft(exprId) : self.dae.getExprLeft(exprId + i);
        if (self.exprContainsNonCastCall(si, depth + 1)) return true;
      }
      return false;
    }
    return false;
  }

export function ke_exprReferencesVar(self: ModelicaFlattener, exprId: u32, varId: u32, depth: i32 = 0) : boolean {
    if (varId == 0 || exprId >= self.dae.exprCount || depth > 24) return false;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Name) {
      return self.dae.getExprData1(exprId) == varId;
    }
    if (k == ExprKind.Unary || k == ExprKind.Negate || k == ExprKind.Der || k == ExprKind.Pre) {
      return self.exprReferencesVar(self.dae.getExprLeft(exprId), varId, depth + 1);
    }
    if (k == ExprKind.Binary) {
      return self.exprReferencesVar(self.dae.getExprLeft(exprId), varId, depth + 1) ||
        self.exprReferencesVar(self.dae.getExprRight(exprId), varId, depth + 1);
    }
    if (k == ExprKind.IfElse) {
      return self.exprReferencesVar(self.dae.getExprData1(exprId), varId, depth + 1) ||
        self.exprReferencesVar(self.dae.getExprLeft(exprId), varId, depth + 1) ||
        self.exprReferencesVar(self.dae.getExprRight(exprId), varId, depth + 1);
    }
    if (k == ExprKind.Call) {
      let argc = self.dae.getExprRight(exprId);
      if (argc > 0 && self.exprReferencesVar(self.dae.getExprLeft(exprId), varId, depth + 1)) return true;
      for (let i: u32 = 1; i < argc; i++) {
        if (exprId + i < self.dae.exprCount && self.dae.getExprKind(exprId + i) == ExprKind.Tuple) {
          if (self.exprReferencesVar(self.dae.getExprLeft(exprId + i), varId, depth + 1)) return true;
        }
      }
      return false;
    }
    if (k == ExprKind.ArrayCtor) {
      let cnt = getArrayCtorCount(self.dae, exprId);
      for (let i: u32 = 0; i < cnt; i++) {
        if (self.exprReferencesVar(getArrayCtorElement(self.dae, exprId, i), varId, depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.Subscript) {
      if (self.exprReferencesVar(self.dae.getExprData1(exprId), varId, depth + 1)) return true;
      let sc = self.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < sc; i++) {
        let si = i == 0 ? self.dae.getExprLeft(exprId) : self.dae.getExprLeft(exprId + i);
        if (self.exprReferencesVar(si, varId, depth + 1)) return true;
      }
      return false;
    }
    return false;
  }

export function ke_expandDerOverArray(self: ModelicaFlattener, arrCtorId: u32) : u32 {
    let cnt = getArrayCtorCount(self.dae, arrCtorId);
    let sStart = self.exprVisitor.tempBuffer.length;
    for (let i: u32 = 0; i < cnt; i++) {
      self.exprVisitor.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < cnt; i++) {
      let elem = getArrayCtorElement(self.dae, arrCtorId, i);
      let v = self.dae.getExprKind(elem) == ExprKind.ArrayCtor
        ? self.expandDerOverArray(elem)
        : self.dae.addDer(elem);
      self.exprVisitor.tempBuffer.set(sStart + i, v);
    }
    let out = addArrayCtorFromChunked(self.dae, self.exprVisitor.tempBuffer, sStart, cnt);
    self.exprVisitor.tempBuffer.length = sStart;
    return out;
  }

export function ke_expandUnaryCallOverArray(self: ModelicaFlattener, fnNameId: u32, arrCtorId: u32) : u32 {
    let cnt = getArrayCtorCount(self.dae, arrCtorId);
    let sStart = self.exprVisitor.tempBuffer.length;
    for (let i: u32 = 0; i < cnt; i++) {
      self.exprVisitor.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < cnt; i++) {
      let elem = getArrayCtorElement(self.dae, arrCtorId, i);
      let v = self.dae.getExprKind(elem) == ExprKind.ArrayCtor
        ? self.expandUnaryCallOverArray(fnNameId, elem)
        : self.dae.addExpression(ExprKind.Call, fnNameId, elem, 1);
      self.exprVisitor.tempBuffer.set(sStart + i, v);
    }
    let out = addArrayCtorFromChunked(self.dae, self.exprVisitor.tempBuffer, sStart, cnt);
    self.exprVisitor.tempBuffer.length = sStart;
    return out;
  }

export function ke_tryCollapseArrayCtorToWholeExpr(self: ModelicaFlattener, arrCtorId: u32, pool: ArenaStringPool) : u32 {
    let cnt = getArrayCtorCount(self.dae, arrCtorId);
    if (cnt == 0) return 0xffffffff;
    let elem0 = getArrayCtorElement(self.dae, arrCtorId, 0);
    let ek0 = self.dae.getExprKind(elem0);
    if (ek0 == ExprKind.Name) {
      let n0 = self.dae.getExprData1(elem0);
      let base0 = stripTrailingSubscriptsId(pool, n0);
      if (base0 == n0 || concatArrayIndex1D(pool, base0, 1) != n0) return 0xffffffff;
      for (let i: u32 = 1; i < cnt; i++) {
        let ei = getArrayCtorElement(self.dae, arrCtorId, i);
        if (self.dae.getExprKind(ei) != ExprKind.Name || self.dae.getExprData1(ei) != concatArrayIndex1D(pool, base0, i + 1)) {
          return 0xffffffff;
        }
      }
      return self.dae.addExpression(ExprKind.Name, base0);
    }
    if (ek0 == ExprKind.ArrayCtor) {
      let cols = getArrayCtorCount(self.dae, elem0);
      if (cols == 0) return 0xffffffff;
      let e00 = getArrayCtorElement(self.dae, elem0, 0);
      if (self.dae.getExprKind(e00) != ExprKind.Name) return 0xffffffff;
      let n00 = self.dae.getExprData1(e00);
      let base0 = stripTrailingSubscriptsId(pool, n00);
      if (base0 == n00 || concatArrayIndex2D(pool, base0, 1, 1) != n00) return 0xffffffff;
      for (let r: u32 = 0; r < cnt; r++) {
        let rowC = getArrayCtorElement(self.dae, arrCtorId, r);
        if (self.dae.getExprKind(rowC) != ExprKind.ArrayCtor || getArrayCtorCount(self.dae, rowC) != cols) return 0xffffffff;
        for (let c: u32 = 0; c < cols; c++) {
          let rc = getArrayCtorElement(self.dae, rowC, c);
          if (self.dae.getExprKind(rc) != ExprKind.Name || self.dae.getExprData1(rc) != concatArrayIndex2D(pool, base0, r + 1, c + 1)) {
            return 0xffffffff;
          }
        }
      }
      return self.dae.addExpression(ExprKind.Name, base0);
    }
    if (ek0 == ExprKind.Call && self.dae.getExprRight(elem0) == 1 && poolMatchesSimple(pool, self.dae.getExprData1(elem0), "pre")) {
      let preFnId = self.dae.getExprData1(elem0);
      let a0 = self.dae.getExprLeft(elem0);
      if (self.dae.getExprKind(a0) != ExprKind.Name) return 0xffffffff;
      let n0 = self.dae.getExprData1(a0);
      let base0 = stripTrailingSubscriptsId(pool, n0);
      if (base0 == n0 || concatArrayIndex1D(pool, base0, 1) != n0) return 0xffffffff;
      for (let i: u32 = 1; i < cnt; i++) {
        let ei = getArrayCtorElement(self.dae, arrCtorId, i);
        if (self.dae.getExprKind(ei) != ExprKind.Call || self.dae.getExprRight(ei) != 1 || self.dae.getExprData1(ei) != preFnId) {
          return 0xffffffff;
        }
        let ai = self.dae.getExprLeft(ei);
        if (self.dae.getExprKind(ai) != ExprKind.Name || self.dae.getExprData1(ai) != concatArrayIndex1D(pool, base0, i + 1)) {
          return 0xffffffff;
        }
      }
      let baseExpr = self.dae.addExpression(ExprKind.Name, base0);
      return self.dae.addExpression(ExprKind.Call, preFnId, baseExpr, 1);
    }
    return 0xffffffff;
  }

export function ke_evalConstScalar(self: ModelicaFlattener, exprId: u32, depth: i32 = 0, markFinal: boolean = false, constOnly: boolean = false, noMutableRealParams: boolean = false, fromDaeBinding: boolean = false) : bool {
    if (exprId >= self.dae.exprCount || depth > 30) return false;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.RealLiteral) {
      self.scalarOutVal = self.dae.getExprRealValue(exprId);
      return true;
    }
    if (k == ExprKind.IntLiteral) {
      self.scalarOutVal = (self.dae.getExprData1(exprId) as i32) as f64;
      return true;
    }
    if (k == ExprKind.BoolLiteral) {
      self.scalarOutVal = self.dae.getExprData1(exprId) != 0 ? 1.0 : 0.0;
      return true;
    }
    if (k == ExprKind.EnumLiteral) {
      self.scalarOutVal = (self.dae.getExprData1(exprId) as i32) as f64;
      return true;
    }
    if (k == ExprKind.Name) {
      let nameId = self.dae.getExprData1(exprId);
      let pool = self.dae.getStringPool();
      let enumVal = self.lookupEnumLiteral(nameId);
      if (enumVal != 0) {
        let ord = (enumVal >> 32) as i32;
        if (ord >= 1) {
          self.scalarOutVal = ord as f64;
          return true;
        }
      }
      if (pool.hasDot(nameId)) {
        let enumTypeId = pool.getParentPrefix(nameId);
        let targetLitId = getPathLastPart(pool, nameId);
        let enumLoc = self.findClassLoc(self.currentClassLoc, enumTypeId, pool);
        if (locIsNull(enumLoc)) enumLoc = self.findClassLoc(self.rootProgramLoc, enumTypeId, pool);
        let enumListLoc: u64 = !locIsNull(enumLoc) ? locFindDescendant(enumLoc, SyntaxType.ENUM_LIST) : 0;
        if (!locIsNull(enumListLoc)) {
          let stk = new Array<u64>();
          stk.push(enumListLoc);
          let curOrd: i32 = 0;
          while (stk.length > 0) {
            let cur = stk.pop();
            if (locType(cur) == SyntaxType.ENUMERATION_LITERAL) {
              curOrd++;
              let idLoc = locFindDescendant(cur, SyntaxType.IDENTIFIER);
              if (locIsNull(idLoc)) idLoc = locFindDescendant(cur, SyntaxType.TOKEN_IDENTIFIER_ALT);
              if (!locIsNull(idLoc) && locIntern(pool, idLoc) == targetLitId) {
                self.scalarOutVal = curOrd as f64;
                return true;
              }
              continue;
            }
            let sibs = new Array<u64>();
            let ch = locFirstChild(cur);
            while (!locIsNull(ch)) {
              sibs.push(ch);
              ch = locNextSibling(ch);
            }
            for (let si = sibs.length - 1; si >= 0; si--) stk.push(sibs[si]);
          }
        }
      }
      let resolvedNameId = fromDaeBinding ? nameId : self.exprVisitor.resolveVarName(nameId);
      let varIdx: i32 = -1;
      let pfx: u32 = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
      if (fromDaeBinding) {
        varIdx = self.dae.lookupVariableByName(nameId);
      } else {
        if (pfx != 0 && !pool.hasDot(nameId)) {
          varIdx = self.dae.lookupVariableByName(self.exprVisitor.resolveVarName(pool.concatIds(pfx, nameId)));
        }
        if (varIdx < 0) varIdx = self.dae.lookupVariableByName(resolvedNameId);
        if (varIdx < 0) varIdx = self.dae.lookupVariableByName(nameId);
      }
      if (constOnly && varIdx >= 0) {
        let vVarCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32).variability;
        if (vVarCheck != Variability.Constant) return false;
      }
      if (noMutableRealParams && varIdx >= 0) {
        let vaCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        if (isOmcNewInst()) {
          if (vaCheck.variability == Variability.Parameter && !vaCheck.hasFlag(FLAG_VAR_EVALUATE)) {
            return false;
          }
        } else if (vaCheck.variability == Variability.Parameter && vaCheck.varType == (VarType.Real as i32) && !vaCheck.hasFlag(FLAG_VAR_FINAL)) {
          return false;
        }
      }
      if (!fromDaeBinding && self.scopeStackPtr != 0) {
        let ss = changetype<ScopeStack>(self.scopeStackPtr);
        let modVal = ss.lookup(nameId);
        if (modVal != 0xffffffff && modVal != exprId && self.evalConstScalar(modVal, depth + 1, markFinal, constOnly, noMutableRealParams, true)) {
          return true;
        }
      }
      if (varIdx >= 0) {
        let varAcc = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        let vVar = varAcc.variability;
        if (vVar == Variability.Constant || (!constOnly && vVar == Variability.Parameter)) {
          if (noMutableRealParams && vVar == Variability.Parameter) {
            if (isOmcNewInst()) {
              if (!varAcc.hasFlag(FLAG_VAR_EVALUATE)) return false;
            } else if (varAcc.varType == (VarType.Real as i32) && !varAcc.hasFlag(FLAG_VAR_FINAL)) {
              return false;
            }
          }
          let bExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff && bExpr != exprId) {
            if (self.evalConstScalar(bExpr, depth + 1, markFinal, constOnly, noMutableRealParams, true)) {
              if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
              return true;
            }
          }
          let vt = varAcc.varType;
          if (bExpr == 0xffffffff && (vt == VarType.Real || vt == VarType.Integer || vt == VarType.Boolean || vt == VarType.Enumeration)) {
            let fixedExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Fixed as u32);
            if (fixedExpr != 0xffffffff && self.dae.getExprKind(fixedExpr) == ExprKind.BoolLiteral && self.dae.getExprData1(fixedExpr) == 0) {
              return false;
            }
            if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
            self.scalarOutVal = varAcc.startValue;
            return true;
          }
        }
      } else {
        if (!constOnly) {
          let derBExpr = self.lookupDerivedClassParamBinding(nameId, pool);
          if (derBExpr == 0xffffffff && pool.hasDot(nameId)) {
            derBExpr = self.lookupDerivedClassParamBinding(getPathLastPart(pool, nameId), pool);
          }
          if (derBExpr != 0xffffffff && derBExpr != exprId) {
            return self.evalConstScalar(derBExpr, depth + 1, markFinal, constOnly, noMutableRealParams);
          }
        }
        let localNameId = nameId;
        let targetFullId = nameId;
        if (pfx != 0) {
          if (pool.hasPrefix(nameId, pfx)) {
            localNameId = pool.getSuffixAfterPrefix(nameId, pfx);
          } else if (!pool.hasDot(nameId)) {
            targetFullId = pool.concatIds(pfx, nameId);
          }
        }
        if (!constOnly && !noMutableRealParams && !locIsNull(self.currentClassLoc) && depth < 8 && !pool.hasDot(localNameId)) {
          let fwdDecl = self.findParamOrConstDeclInClass(self.currentClassLoc, localNameId, pool, 4);
          if (!locIsNull(fwdDecl)) {
            let fMod = locFindDescendant(fwdDecl, SyntaxType.MODIFICATION);
            let fBind = findBindingExpressionLoc(fMod);
            if (!locIsNull(fBind)) {
              let prevErr = self.hasError;
              let prevCode = self.errorCode;
              let prevS = self.errorStartByte;
              let prevE = self.errorEndByte;
              let fExpr = self.exprVisitor.visitLoc(fBind);
              if (self.hasError && !prevErr) {
                self.hasError = false;
                self.errorCode = prevCode;
                self.errorStartByte = prevS;
                self.errorEndByte = prevE;
              }
              if (
                fExpr != 0xffffffff &&
                fExpr != exprId &&
                !(self.dae.getExprKind(fExpr) == ExprKind.Name && self.dae.getExprData1(fExpr) == nameId) &&
                self.evalConstScalar(fExpr, depth + 1, markFinal, constOnly, noMutableRealParams)
              ) {
                if (markFinal && isOmcNewInst()) {
                  self.markDeferredFinal(targetFullId);
                }
                return true;
              }
            }
          }
        }
        let pkgCheckId = !pool.hasDot(localNameId) ? localNameId : nameId;
        let pkgTargetLoc = !locIsNull(self.evalConstRootPkgLoc) && pkgCheckId != self.evalConstActiveNameId
          ? self.evalConstRootPkgLoc
          : self.currentClassLoc;
        if (!locIsNull(pkgTargetLoc)) {
          let pkgVal = self.evalConstantInPackageHierarchy(pkgTargetLoc, pkgCheckId, pool, depth + 1);
          if (pkgVal >= 0) {
            self.scalarOutVal = pkgVal as f64;
            return true;
          }
        }
      }
      return false;
    }
    if (k == ExprKind.IfElse) {
      let c = self.evalCondExpr(self.dae.getExprData1(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
      if (c == 1) return self.evalConstScalar(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
      if (c == 0) return self.evalConstScalar(self.dae.getExprRight(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
      return false;
    }
    if (k == ExprKind.Call) {
      let fnId = self.dae.getExprData1(exprId);
      let argc = self.dae.getExprRight(exprId);
      let pool = self.dae.getStringPool();
      if ((argc == 1 || argc == 2) && poolMatchesSimple(pool, fnId, "size")) {
        let dimVal: i32 = 1;
        if (argc == 2) {
          if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 1), depth + 1, markFinal, constOnly, noMutableRealParams)) return false;
          dimVal = Math.round(self.scalarOutVal) as i32;
        }
        let a0 = self.dae.getCallArgExprId(exprId, 0);
        let k0 = self.dae.getExprKind(a0);
        if (k0 == ExprKind.ArrayCtor) {
          let c0 = getArrayCtorCount(self.dae, a0);
          if (dimVal == 1) {
            self.scalarOutVal = c0 as f64;
            return true;
          }
          if (dimVal == 2) {
            let c1: u32 = 0;
            if (c0 > 0) {
              let e0 = getArrayCtorElement(self.dae, a0, 0);
              if (self.dae.getExprKind(e0) == ExprKind.ArrayCtor) c1 = getArrayCtorCount(self.dae, e0);
            }
            self.scalarOutVal = c1 as f64;
            return true;
          }
          return false;
        }
        if (k0 == ExprKind.Name) {
          let arrNameId = self.dae.getExprData1(a0);
          if (self.scopeStackPtr != 0) {
            let modArr = changetype<ScopeStack>(self.scopeStackPtr).lookup(arrNameId);
            if (modArr != 0xffffffff && self.dae.getExprKind(modArr) == ExprKind.ArrayCtor) {
              let c0 = getArrayCtorCount(self.dae, modArr);
              if (dimVal == 1) {
                self.scalarOutVal = c0 as f64;
                return true;
              }
              if (dimVal == 2) {
                let c1: u32 = 0;
                if (c0 > 0) {
                  let e0 = getArrayCtorElement(self.dae, modArr, 0);
                  if (self.dae.getExprKind(e0) == ExprKind.ArrayCtor) c1 = getArrayCtorCount(self.dae, e0);
                }
                self.scalarOutVal = c1 as f64;
                return true;
              }
            }
          }
          let rNameId = self.exprVisitor.resolveVarName(arrNameId);
          let sh = self.exprVisitor.getArrayShapeDim(rNameId, dimVal as u32);
          if (sh == 0 && rNameId != arrNameId) sh = self.exprVisitor.getArrayShapeDim(arrNameId, dimVal as u32);
          if (sh > 0) {
            self.scalarOutVal = sh as f64;
            return true;
          }
          if (!locIsNull(self.currentClassLoc)) {
            let clsDim = self.evalConstantDimInClass(self.currentClassLoc, arrNameId, dimVal, pool, 8);
            if (clsDim >= 0) {
              self.scalarOutVal = clsDim as f64;
              return true;
            }
          }
          if (depth < 6 && self.evalConstPkgDepth < 5 && !locIsNull(self.currentClassLoc)) {
            let cDecl = self.findComponentDeclInClassOrExtends(self.currentClassLoc, arrNameId, pool);
            if (!locIsNull(cDecl)) {
              let cModLoc = locFindDescendant(cDecl, SyntaxType.MODIFICATION);
              let cBindLoc = findBindingExpressionLoc(cModLoc);
              if (!locIsNull(cBindLoc)) {
                let prevErr = self.hasError;
                let prevCode = self.errorCode;
                let prevS = self.errorStartByte;
                let prevE = self.errorEndByte;
                let cbExpr = self.exprVisitor.visitLoc(cBindLoc);
                if (self.hasError && !prevErr) {
                  self.hasError = false;
                  self.errorCode = prevCode;
                  self.errorStartByte = prevS;
                  self.errorEndByte = prevE;
                }
                if (cbExpr != 0xffffffff && self.dae.getExprKind(cbExpr) == ExprKind.ArrayCtor) {
                  let cc0 = getArrayCtorCount(self.dae, cbExpr);
                  if (dimVal == 1) {
                    self.scalarOutVal = cc0 as f64;
                    return true;
                  }
                  if (dimVal == 2) {
                    let cc1: u32 = 0;
                    if (cc0 > 0) {
                      let ce0 = getArrayCtorElement(self.dae, cbExpr, 0);
                      if (self.dae.getExprKind(ce0) == ExprKind.ArrayCtor) cc1 = getArrayCtorCount(self.dae, ce0);
                    }
                    self.scalarOutVal = cc1 as f64;
                    return true;
                  }
                }
              }
            }
          }
        }
        return false;
      }
      if (argc == 1) {
        let a0 = self.dae.getExprLeft(exprId);
        if (!self.evalConstScalar(a0, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let v = self.scalarOutVal;
        if (poolMatchesSimple(pool, fnId, "integer")) { self.scalarOutVal = Math.floor(v); return true; }
        if (poolMatchesSimple(pool, fnId, "Integer")) { self.scalarOutVal = v; return true; }
        if (poolMatchesSimple(pool, fnId, "/*Real*/") || poolMatchesSimple(pool, fnId, "Real")) { self.scalarOutVal = v; return true; }
        if (poolMatchesSimple(pool, fnId, "abs")) { self.scalarOutVal = Math.abs(v); return true; }
        if (poolMatchesSimple(pool, fnId, "floor")) { self.scalarOutVal = Math.floor(v); return true; }
        if (poolMatchesSimple(pool, fnId, "ceil")) { self.scalarOutVal = Math.ceil(v); return true; }
        let tailFnId = getPathLastPart(pool, fnId);
        if (poolMatchesSimple(pool, fnId, "numberOfSymmetricBaseSystems") || poolMatchesSimple(pool, tailFnId, "numberOfSymmetricBaseSystems")) {
          self.scalarOutVal = evalNumberOfSymmetricBaseSystems(v as i32) as f64;
          return true;
        }
        return false;
      }
      let tailFnIdMulti = getPathLastPart(pool, fnId);
      if ((argc == 2 || argc == 3) && (poolMatchesSimple(pool, fnId, "realFFTsamplePoints") || poolMatchesSimple(pool, tailFnIdMulti, "realFFTsamplePoints"))) {
        if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 0), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let fMax = self.scalarOutVal;
        if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 1), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let fRes = self.scalarOutVal;
        let fFactor: f64 = 5.0;
        if (argc == 3) {
          if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 2), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
          fFactor = self.scalarOutVal;
        }
        if (fRes > 0.0 && fMax > fRes && fFactor >= 1.0) {
          let ns1: i64 = 2 * (Math.ceil((fMax * fFactor) / fRes) as i64);
          let ns: i64 = (ns1 % 2) == 0 ? ns1 : ns1 + 1;
          while (ns <= 1048576) {
            let rem: i64 = ns;
            while (rem % 2 == 0) rem /= 2;
            while (rem % 3 == 0) rem /= 3;
            while (rem % 5 == 0) rem /= 5;
            if (rem <= 1) {
              self.scalarOutVal = ns as f64;
              return true;
            }
            ns += 2;
          }
        }
        return false;
      }
      if (argc == 2) {
        if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 0), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let lVal = self.scalarOutVal;
        if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 1), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let rVal = self.scalarOutVal;
        if (poolMatchesSimple(pool, fnId, "min")) { self.scalarOutVal = lVal < rVal ? lVal : rVal; return true; }
        if (poolMatchesSimple(pool, fnId, "max")) { self.scalarOutVal = lVal > rVal ? lVal : rVal; return true; }
        if (rVal != 0.0) {
          if (poolMatchesSimple(pool, fnId, "mod")) { self.scalarOutVal = lVal - Math.floor(lVal / rVal) * rVal; return true; }
          if (poolMatchesSimple(pool, fnId, "rem")) { self.scalarOutVal = lVal - Math.trunc(lVal / rVal) * rVal; return true; }
          if (poolMatchesSimple(pool, fnId, "div")) { self.scalarOutVal = Math.trunc(lVal / rVal); return true; }
        }
        return false;
      }
      return false;
    }
    if (k == ExprKind.Negate) {
      if (self.evalConstScalar(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) {
        self.scalarOutVal = -self.scalarOutVal;
        return true;
      }
      return false;
    }
    if (k == ExprKind.Unary) {
      let op = self.dae.getExprData1(exprId);
      if (op == UnaryOp.Negate) {
        if (self.evalConstScalar(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) {
          self.scalarOutVal = -self.scalarOutVal;
          return true;
        }
      }
      return false;
    }
    if (k == ExprKind.Binary) {
      let op = self.dae.getExprData1(exprId);
      if (!self.evalConstScalar(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
      let lVal = self.scalarOutVal;
      if (!self.evalConstScalar(self.dae.getExprRight(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
      let rVal = self.scalarOutVal;
      if (op == BinOp.Add) { self.scalarOutVal = lVal + rVal; return true; }
      if (op == BinOp.Sub) { self.scalarOutVal = lVal - rVal; return true; }
      if (op == BinOp.Mul) { self.scalarOutVal = lVal * rVal; return true; }
      if (op == BinOp.Div) {
        if (rVal != 0.0) { self.scalarOutVal = lVal / rVal; return true; }
        return false;
      }
      if (op == BinOp.Pow) { self.scalarOutVal = Math.pow(lVal, rVal); return true; }
      return false;
    }
    return false;
  }

export function ke_evalConstString(self: ModelicaFlattener, exprId: u32, depth: i32 = 0, markFinal: boolean = false, constOnly: boolean = false, noMutableRealParams: boolean = false) : u32 {
    if (exprId >= self.dae.exprCount || depth > 30) return 0xffffffff;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.StringLiteral) {
      return self.dae.getExprData1(exprId);
    }
    if (k == ExprKind.IfElse) {
      let c = self.evalCondExpr(self.dae.getExprData1(exprId), depth + 1, markFinal, constOnly, noMutableRealParams);
      if (c == 1) return self.evalConstString(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams);
      if (c == 0) return self.evalConstString(self.dae.getExprRight(exprId), depth + 1, markFinal, constOnly, noMutableRealParams);
      return 0xffffffff;
    }
    if (k == ExprKind.Name) {
      let nameId = self.dae.getExprData1(exprId);
      let resolvedNameId = self.exprVisitor.resolveVarName(nameId);
      let varIdx = self.dae.lookupVariableByName(resolvedNameId);
      if (varIdx < 0) varIdx = self.dae.lookupVariableByName(nameId);
      if (varIdx < 0 && self.scopeStackPtr != 0) {
        let pfx = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
        if (pfx != 0) {
          let pool = self.dae.getStringPool();
          varIdx = self.dae.lookupVariableByName(self.exprVisitor.resolveVarName(pool.concatIds(pfx, nameId)));
        }
      }
      if (constOnly && varIdx >= 0) {
        let vVarCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32).variability;
        if (vVarCheck != Variability.Constant) return 0xffffffff;
      }
      if (noMutableRealParams && isOmcNewInst() && varIdx >= 0) {
        let vaCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        if (vaCheck.variability == Variability.Parameter && !vaCheck.hasFlag(FLAG_VAR_EVALUATE)) {
          return 0xffffffff;
        }
      }
      if (self.scopeStackPtr != 0) {
        let ss = changetype<ScopeStack>(self.scopeStackPtr);
        let modVal = ss.lookup(nameId);
        if (modVal != 0xffffffff && modVal != exprId) {
          let res = self.evalConstString(modVal, depth + 1, markFinal, constOnly, noMutableRealParams);
          if (res != 0xffffffff) return res;
        }
      }
      if (varIdx >= 0) {
        let varAcc = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        let vVar = varAcc.variability;
        if (varAcc.varType == (VarType.String as i32) && (vVar == Variability.Constant || (!constOnly && vVar == Variability.Parameter))) {
          let bExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff && bExpr != exprId) {
            let res = self.evalConstString(bExpr, depth + 1, markFinal, constOnly, noMutableRealParams);
            if (res != 0xffffffff) {
              if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
              return res;
            }
          } else if (bExpr == 0xffffffff) {
            let sExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Start as u32);
            if (sExpr != 0xffffffff && sExpr != exprId) {
              let res = self.evalConstString(sExpr, depth + 1, markFinal, constOnly, noMutableRealParams);
              if (res != 0xffffffff) {
                if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
                return res;
              }
            }
          }
        }
      }
      return 0xffffffff;
    }
    return 0xffffffff;
  }

export function ke_evalCondExpr(self: ModelicaFlattener, exprId: u32, depth: i32 = 0, markFinal: boolean = true, constOnly: boolean = false, noMutableRealParams: boolean = false, fromDaeBinding: boolean = false) : i32 {
    if (exprId >= self.dae.exprCount || depth > 30) return 2;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.BoolLiteral) {
      return self.dae.getExprData1(exprId) != 0 ? 1 : 0;
    }
    if (k == ExprKind.Call) {
      if (constOnly) return 2;
      let fnId = self.dae.getExprData1(exprId);
      let pool = self.dae.getStringPool();
      if (poolMatchesSimple(pool, fnId, "noEvent") && self.dae.getExprRight(exprId) == 1) {
        return self.evalCondExpr(self.dae.getExprLeft(exprId), depth + 1, markFinal, true, noMutableRealParams, fromDaeBinding);
      }
      return 2;
    }
    if (k == ExprKind.Name) {
      let nameId = self.dae.getExprData1(exprId);
      let varIdx: i32 = -1;
      if (fromDaeBinding) {
        varIdx = self.dae.lookupVariableByName(nameId);
        if (varIdx < 0) {
          let resolvedNameId = self.exprVisitor.resolveVarName(nameId);
          if (resolvedNameId != nameId) varIdx = self.dae.lookupVariableByName(resolvedNameId);
        }
      } else {
        let resolvedNameId = self.exprVisitor.resolveVarName(nameId);
        varIdx = self.dae.lookupVariableByName(resolvedNameId);
        if (varIdx < 0) varIdx = self.dae.lookupVariableByName(nameId);
        if (varIdx < 0 && self.scopeStackPtr != 0) {
          let pfx = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
          if (pfx != 0) {
            let pool = self.dae.getStringPool();
            varIdx = self.dae.lookupVariableByName(self.exprVisitor.resolveVarName(pool.concatIds(pfx, nameId)));
          }
        }
      }
      if (constOnly && varIdx >= 0) {
        let vVarCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32).variability;
        if (vVarCheck != Variability.Constant) return 2;
      }
      if (noMutableRealParams && isOmcNewInst() && varIdx >= 0) {
        let vaCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        if (vaCheck.variability == Variability.Parameter && !vaCheck.hasFlag(FLAG_VAR_EVALUATE)) {
          return 2;
        }
      }
      if (!fromDaeBinding && self.scopeStackPtr != 0) {
        let ss = changetype<ScopeStack>(self.scopeStackPtr);
        let modVal = ss.lookup(nameId);
        if (modVal != 0xffffffff && modVal != exprId) {
          let res = self.evalCondExpr(modVal, depth + 1, markFinal, constOnly, noMutableRealParams, true);
          if (res != 2) return res;
        }
      }
      if (varIdx >= 0) {
        let varAcc = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        let vVar = varAcc.variability;
        if (vVar == Variability.Constant || (!constOnly && vVar == Variability.Parameter)) {
          let bExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff && bExpr != exprId) {
            let res = self.evalCondExpr(bExpr, depth + 1, markFinal, constOnly, noMutableRealParams, true);
            if (res != 2) {
              if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
              return res;
            }
          }
          let vt = varAcc.varType;
          if (bExpr == 0xffffffff && vt == VarType.Boolean) {
            let fixedExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Fixed as u32);
            if (fixedExpr != 0xffffffff && self.dae.getExprKind(fixedExpr) == ExprKind.BoolLiteral && self.dae.getExprData1(fixedExpr) == 0) {
              return 2;
            }
            if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
            return varAcc.startValue != 0.0 ? 1 : 0;
          }
        }
      } else {
        let pool = self.dae.getStringPool();
        if (!constOnly) {
          let derBExpr = self.lookupDerivedClassParamBinding(nameId, pool);
          if (derBExpr != 0xffffffff && derBExpr != exprId) {
            let res = self.evalCondExpr(derBExpr, depth + 1, markFinal, constOnly, noMutableRealParams, true);
            if (res != 2) return res;
          }
        }
        if (!locIsNull(self.currentClassLoc)) {
          let pkgVal = self.evalConstantInPackageHierarchy(self.currentClassLoc, nameId, pool, depth + 1);
          if (pkgVal >= 0) return pkgVal > 0 ? 1 : 0;
        }
      }
      return 2;
    }
    if (k == ExprKind.Unary) {
      let op = self.dae.getExprData1(exprId);
      if (op == UnaryOp.Not) {
        let sub = self.evalCondExpr(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (sub == 0) return 1;
        if (sub == 1) return 0;
        return 2;
      }
    }
    if (k == ExprKind.Binary) {
      let op = self.dae.getExprData1(exprId);
      let left = self.dae.getExprLeft(exprId);
      let right = self.dae.getExprRight(exprId);
      if (op == BinOp.And) {
        let l = self.evalCondExpr(left, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (l == 0) {
          if (markFinal && isOmcNewInst()) {
            self.evalCondExpr(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
          }
          return 0;
        }
        let r = self.evalCondExpr(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (r == 0) return 0;
        if (l == 1 && r == 1) return 1;
        return 2;
      }
      if (op == BinOp.Or) {
        let l = self.evalCondExpr(left, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (l == 1) {
          if (markFinal && isOmcNewInst()) {
            self.evalCondExpr(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
          }
          return 1;
        }
        let r = self.evalCondExpr(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (r == 1) return 1;
        if (l == 0 && r == 0) return 0;
        return 2;
      }
      if (self.evalConstScalar(left, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) {
        let lVal = self.scalarOutVal;
        if (self.evalConstScalar(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) {
          let rVal = self.scalarOutVal;
          let diff = lVal - rVal;
          if (op == BinOp.Eq) return Math.abs(diff) < 1e-12 ? 1 : 0;
          if (op == BinOp.Neq) return Math.abs(diff) >= 1e-12 ? 1 : 0;
          if (op == BinOp.Lt) return lVal < rVal ? 1 : 0;
          if (op == BinOp.Lte) return lVal <= rVal ? 1 : 0;
          if (op == BinOp.Gt) return lVal > rVal ? 1 : 0;
          if (op == BinOp.Gte) return lVal >= rVal ? 1 : 0;
        }
      } else if (op == BinOp.Eq || op == BinOp.Neq) {
        let lStr = self.evalConstString(left, depth + 1, markFinal, constOnly, noMutableRealParams);
        if (lStr != 0xffffffff) {
          let rStr = self.evalConstString(right, depth + 1, markFinal, constOnly, noMutableRealParams);
          if (rStr != 0xffffffff) {
            return (lStr == rStr) ? (op == BinOp.Eq ? 1 : 0) : (op == BinOp.Eq ? 0 : 1);
          }
        }
      }
      return 2;
    }
    return 2;
  }

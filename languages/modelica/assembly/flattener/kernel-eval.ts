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
import { SourceTextView } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { isActiveUtf16, getLastParsedDim3, getLastParsedDim4 } from "./state";
import { poolMatchesSimple } from "./strings";
import {
  locIsNull,
  locLen,
  locByteLen,
  locBytes,
  locType,
  locFirstChild,
  locNextSibling,
  locFindChild,
  locFindDescendant,
  locIntern,
  locMatches,
  locStartsWith,
} from "./cst";
import { getArrayCtorElement, getArrayCtorCount } from "./arrays";
import {
  findCompositionLoc,
  findComponentDeclInClass,
  findComponentSubscriptsInClass,
  findConstantDeclInClass,
  findFunctionOutputCompDecl,
  findEnclosingClassDefinitionLoc,
  isConnectorClassLoc,
  isRecordClassLoc,
  isTypeClassLoc,
  getExprDimensions,
} from "./cst-lookup";
import { parseArrayDimensionsLoc, evalDimExpr } from "./dimensions";
import {
  findFieldBindingInClassMod,
  findBindingExpressionLoc,
  findClassModificationLoc,
  populateEnvRecursive,
  ModificationEnvironment,
  ScopeStack,
} from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function kv_findParamOrConstDeclInClass(self: ModelicaFlattener, classLoc: u64, compNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u64 {
  if (locIsNull(classLoc) || compNameId == 0 || maxDepth <= 0) return 0;
  let ch = locFirstChild(classLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      if (self.isComponentClauseParamOrConst(ch)) {
        let decl = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
        while (!locIsNull(decl)) {
          if (locType(decl) == SyntaxType.COMPONENT_DECLARATION) {
            let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
            if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
            if (!locIsNull(idLoc) && locIntern(pool, idLoc) == compNameId) {
              return decl;
            }
          }
          decl = locNextSibling(decl);
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
      let found = self.findParamOrConstDeclInClass(ch, compNameId, pool, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function kv_evalConditionLoc(self: ModelicaFlattener, condLoc: u64): i32 {
  if (locIsNull(condLoc)) return 1;
  let exprLoc = locFindDescendant(condLoc, SyntaxType.EXPRESSION);
  if (locIsNull(exprLoc)) {
    let ch = locFirstChild(condLoc);
    while (!locIsNull(ch)) {
      if (!locMatches(ch, "if") && locLen(ch) > 0) {
        exprLoc = ch;
        break;
      }
      ch = locNextSibling(ch);
    }
  }
  if (locIsNull(exprLoc)) return 1;
  let exprId = self.exprVisitor.visitLoc(exprLoc);
  if (exprId == 0xffffffff) return -1;
  let c = self.evalCondExpr(exprId, 0, true, false);
  if (c != 2) return c;
  return self.evalBoolExpr(exprId);
}

export function kv_lookupDerivedClassParamBinding(self: ModelicaFlattener, nameId: u32, pool: ArenaStringPool): u32 {
  if (nameId == 0) return 0xffffffff;
  let unprefixedId = nameId;
  if (self.scopeStackPtr != 0) {
    let ss = changetype<ScopeStack>(self.scopeStackPtr);
    let pfx = ss.currentPrefixPathId;
    if (pfx != 0 && pool.hasPrefix(nameId, pfx)) {
      unprefixedId = pool.getSuffixAfterPrefix(nameId, pfx);
    }
    if (unprefixedId != nameId) {
      let modVal = ss.lookup(unprefixedId);
      if (modVal != 0xffffffff) return modVal;
    }
  }
  let sLen = self.derivedClassLocStackLo.length;
  for (let i: i32 = (sLen as i32) - 1; i >= 0; i--) {
    let lo = self.derivedClassLocStackLo.get(i as u32);
    let hi = self.derivedClassLocStackHi.get(i as u32);
    let dLoc: u64 = ((hi as u64) << 32) | (lo as u64);
    if (locIsNull(dLoc)) continue;
    let decl = findComponentDeclInClass(dLoc, unprefixedId, pool);
    if (locIsNull(decl)) decl = self.findComponentDeclInClassOrExtends(dLoc, unprefixedId, pool, 4);
    if (!locIsNull(decl)) {
      let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
      let bLoc = findBindingExpressionLoc(modLoc);
      if (!locIsNull(bLoc)) {
        let prevClass = self.currentClassLoc;
        let prevErr = self.hasError;
        let prevCode = self.errorCode;
        let prevS = self.errorStartByte;
        let prevE = self.errorEndByte;
        self.currentClassLoc = dLoc;
        let bExpr = self.exprVisitor.visitLoc(bLoc);
        if (self.hasError && !prevErr) {
          self.hasError = false;
          self.errorCode = prevCode;
          self.errorStartByte = prevS;
          self.errorEndByte = prevE;
        }
        self.currentClassLoc = prevClass;
        if (bExpr != 0xffffffff) return bExpr;
      }
    }
  }
  return 0xffffffff;
}

export function kv_evalNumExpr(self: ModelicaFlattener, exprId: u32, depth: i32 = 0): f64 {
  if (exprId == 0xffffffff || depth > 24) return NaN;
  let kind = self.dae.getExprKind(exprId);
  if (kind == ExprKind.RealLiteral) return self.dae.getExprRealValue(exprId);
  if (kind == ExprKind.IntLiteral) return self.dae.getExprData1(exprId) as f64;
  if (kind == ExprKind.BoolLiteral) return self.dae.getExprData1(exprId) != 0 ? 1.0 : 0.0;
  if (kind == ExprKind.Unary) {
    let op = self.dae.getExprData1(exprId) as u16;
    let left = self.dae.getExprLeft(exprId);
    let val = self.evalNumExpr(left, depth + 1);
    if (isNaN(val)) return NaN;
    if (op == (UnaryOp.Negate as u16)) return -val;
  }
  if (kind == ExprKind.Binary) {
    let op = self.dae.getExprData1(exprId) as u16;
    let left = self.dae.getExprLeft(exprId);
    let right = self.dae.getExprRight(exprId);
    let v1 = self.evalNumExpr(left, depth + 1);
    let v2 = self.evalNumExpr(right, depth + 1);
    if (isNaN(v1) || isNaN(v2)) return NaN;
    if (op == (BinOp.Add as u16)) return v1 + v2;
    if (op == (BinOp.Sub as u16)) return v1 - v2;
    if (op == (BinOp.Mul as u16)) return v1 * v2;
    if (op == (BinOp.Div as u16)) return v2 != 0.0 ? v1 / v2 : NaN;
  }
  if (kind == ExprKind.Name) {
    let nameId = self.dae.getExprData1(exprId) as u32;
    let pool = self.dae.getStringPool();
    if (self.scopeStackPtr != 0) {
      let modOverride = changetype<ScopeStack>(self.scopeStackPtr).lookup(nameId);
      if (modOverride != 0xffffffff && modOverride != exprId) {
        let val = self.evalNumExpr(modOverride, depth + 1);
        if (!isNaN(val)) return val;
      }
    }
    let varIdx = self.dae.lookupVariableByName(nameId);
    if (varIdx < 0 && self.scopeStackPtr != 0) {
      let prefixId = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
      if (prefixId != 0) {
        let prefixedId = pool.concatIds(prefixId, nameId);
        varIdx = self.dae.lookupVariableByName(prefixedId);
      }
    }
    if (varIdx >= 0) {
      let bExpr = self.dae.getVarAttrExpr(varIdx, VarAttrKind.Binding as u32);
      if (bExpr != 0xffffffff && bExpr != exprId) {
        let val = self.evalNumExpr(bExpr, depth + 1);
        if (!isNaN(val)) return val;
      }
      return self.dae.getVarStartValue(varIdx);
    }
    let derBExpr = self.lookupDerivedClassParamBinding(nameId, pool);
    if (derBExpr != 0xffffffff && derBExpr != exprId) {
      let val = self.evalNumExpr(derBExpr, depth + 1);
      if (!isNaN(val)) return val;
    }
  }
  return NaN;
}

export function kv_evalBoolExpr(self: ModelicaFlattener, exprId: u32, depth: i32 = 0): i32 {
  if (exprId == 0xffffffff || depth > 24) return -1;
  let kind = self.dae.getExprKind(exprId);
  if (kind == ExprKind.BoolLiteral) {
    return self.dae.getExprData1(exprId) != 0 ? 1 : 0;
  }
  if (kind == ExprKind.IntLiteral) {
    return self.dae.getExprData1(exprId) != 0 ? 1 : 0;
  }
  if (kind == ExprKind.RealLiteral) {
    return self.dae.getExprRealValue(exprId) != 0.0 ? 1 : 0;
  }
  if (kind == ExprKind.Unary) {
    let op = self.dae.getExprData1(exprId) as u16;
    let left = self.dae.getExprLeft(exprId);
    let val = self.evalBoolExpr(left, depth + 1);
    if (val == -1) return -1;
    if (op == (UnaryOp.Not as u16)) {
      return val == 0 ? 1 : 0;
    }
  }
  if (kind == ExprKind.Binary) {
    let op = self.dae.getExprData1(exprId) as u16;
    let left = self.dae.getExprLeft(exprId);
    let right = self.dae.getExprRight(exprId);
    if (op == (BinOp.And as u16)) {
      let v1 = self.evalBoolExpr(left, depth + 1);
      let v2 = self.evalBoolExpr(right, depth + 1);
      if (v1 == 0 || v2 == 0) return 0;
      if (v1 == 1 && v2 == 1) return 1;
      return -1;
    }
    if (op == (BinOp.Or as u16)) {
      let v1 = self.evalBoolExpr(left, depth + 1);
      let v2 = self.evalBoolExpr(right, depth + 1);
      if (v1 == 1 || v2 == 1) return 1;
      if (v1 == 0 && v2 == 0) return 0;
      return -1;
    }
    let n1 = self.evalNumExpr(left, depth + 1);
    let n2 = self.evalNumExpr(right, depth + 1);
    if (!isNaN(n1) && !isNaN(n2)) {
      if (op == (BinOp.Eq as u16)) return n1 == n2 ? 1 : 0;
      if (op == (BinOp.Neq as u16)) return n1 != n2 ? 1 : 0;
      if (op == (BinOp.Lt as u16)) return n1 < n2 ? 1 : 0;
      if (op == (BinOp.Lte as u16)) return n1 <= n2 ? 1 : 0;
      if (op == (BinOp.Gt as u16)) return n1 > n2 ? 1 : 0;
      if (op == (BinOp.Gte as u16)) return n1 >= n2 ? 1 : 0;
    }
    let b1 = self.evalBoolExpr(left, depth + 1);
    let b2 = self.evalBoolExpr(right, depth + 1);
    if (b1 != -1 && b2 != -1) {
      if (op == (BinOp.Eq as u16)) return b1 == b2 ? 1 : 0;
      if (op == (BinOp.Neq as u16)) return b1 != b2 ? 1 : 0;
    }
  }
  if (kind == ExprKind.Name) {
    let nameId = self.dae.getExprData1(exprId) as u32;
    let pool = self.dae.getStringPool();
    if (self.scopeStackPtr != 0) {
      let modOverride = changetype<ScopeStack>(self.scopeStackPtr).lookup(nameId);
      if (modOverride != 0xffffffff && modOverride != exprId) {
        let b = self.evalBoolExpr(modOverride, depth + 1);
        if (b != -1) return b;
      }
    }
    let varIdx = self.dae.lookupVariableByName(nameId);
    if (varIdx < 0 && self.scopeStackPtr != 0) {
      let prefixId = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
      if (prefixId != 0) {
        let prefixedId = pool.concatIds(prefixId, nameId);
        varIdx = self.dae.lookupVariableByName(prefixedId);
      }
    }
    if (varIdx >= 0) {
      let bExpr = self.dae.getVarAttrExpr(varIdx, VarAttrKind.Binding as u32);
      if (bExpr != 0xffffffff && bExpr != exprId) {
        let b = self.evalBoolExpr(bExpr, depth + 1);
        if (b != -1) return b;
      }
      let sExpr = self.dae.getVarAttrExpr(varIdx, VarAttrKind.Start as u32);
      if (sExpr != 0xffffffff && sExpr != exprId) {
        let b = self.evalBoolExpr(sExpr, depth + 1);
        if (b != -1) return b;
      }
      let vt = self.dae.getVarType(varIdx);
      if (bExpr == 0xffffffff && vt == VarType.Boolean) {
        return self.dae.getVarStartValue(varIdx) != 0.0 ? 1 : 0;
      }
    } else {
      let derBExpr = self.lookupDerivedClassParamBinding(nameId, pool);
      if (derBExpr != 0xffffffff && derBExpr != exprId) {
        let b = self.evalBoolExpr(derBExpr, depth + 1);
        if (b != -1) return b;
      }
    }
  }
  return -1;
}

export function kv_evalConstantDimInClass(self: ModelicaFlattener, classLoc: u64, fieldId: u32, dimVal: i32, pool: ArenaStringPool, maxDepth: i32 = 8): i32 {
  if (locIsNull(classLoc) || fieldId == 0 || maxDepth <= 0 || self.evalDimDepth >= 8) return -1;
  self.evalDimDepth++;
  let res: i32 = -1;
  let resolved = self.resolveRecordClassLoc(classLoc, pool);
  let compLoc = findCompositionLoc(resolved);
  if (!locIsNull(compLoc)) {
    let extDim = self.evalConstantDimInCompositionExtends(compLoc, resolved, fieldId, dimVal, pool, maxDepth);
    if (extDim >= 0) res = extDim;
  }
  if (res < 0) {
    let decl = self.findComponentDeclInClassOrExtends(resolved, fieldId, pool, maxDepth);
    if (!locIsNull(decl)) {
      let declOwner = !locIsNull(self.rootProgramLoc) ? findEnclosingClassDefinitionLoc(self.rootProgramLoc, decl) : 0;
      let useOwner = !locIsNull(declOwner) ? declOwner : resolved;
      let declSub = self.findDeclarationSubscripts(decl);
      if (locIsNull(declSub)) {
        declSub = findComponentSubscriptsInClass(resolved, fieldId, pool, self);
      }
      if (!locIsNull(declSub)) {
        let prevClass = self.currentClassLoc;
        self.currentClassLoc = useOwner;
        let dPacked = parseArrayDimensionsLoc(declSub, self.dae, pool, 0, self.scopeStackPtr);
        let d3 = getLastParsedDim3();
        let d4 = getLastParsedDim4();
        self.currentClassLoc = prevClass;
        if (dPacked != 0 && dPacked != 0xffffffffffffffff) {
          let extDim: u32 =
            dimVal == 1 ? ((dPacked >> 32) as u32) :
            (dimVal == 2 ? ((dPacked & 0xffffffff) as u32) :
            (dimVal == 3 ? d3 : (dimVal == 4 ? d4 : 0)));
          if (extDim > 0) res = extDim as i32;
        }
      }
      if (res < 0) {
        let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
        let bLoc = findBindingExpressionLoc(modLoc);
        let dDim = self.evalBindingExprDims(useOwner, bLoc, dimVal, pool);
        if (dDim >= 0) res = dDim;
      }
    }
  }
  self.evalDimDepth--;
  return res;
}

export function kv_evalConstantDimInCompositionExtends(self: ModelicaFlattener, parentLoc: u64, ownerLoc: u64, fieldId: u32, dimVal: i32, pool: ArenaStringPool, maxDepth: i32, walkDepth: i32 = 16): i32 {
  if (locIsNull(parentLoc) || walkDepth <= 0 || maxDepth <= 0) return -1;
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let modLoc = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
      if (!locIsNull(modLoc)) {
        let bLoc = findFieldBindingInClassMod(modLoc, fieldId, pool);
        let modDim = self.evalBindingExprDims(ownerLoc, bLoc, dimVal, pool);
        if (modDim >= 0) return modDim;
      }
      let baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseId = locIntern(pool, baseNameNode);
        let baseLoc = self.findClassLoc(ownerLoc, baseId, pool);
        if (locIsNull(baseLoc)) baseLoc = self.findClassLoc(self.rootProgramLoc, baseId, pool);
        if (!locIsNull(baseLoc) && baseLoc != ownerLoc) {
          let wm = ModificationEnvironment.getWatermark();
          let subEnvPtr = !locIsNull(modLoc) && self.inPopulateEnvDepth == 0 ? ModificationEnvironment.create(0) : 0;
          if (subEnvPtr != 0) {
            let prevClass = self.currentClassLoc;
            self.currentClassLoc = ownerLoc;
            self.inPopulateEnvDepth++;
            populateEnvRecursive(changetype<ModificationEnvironment>(subEnvPtr), modLoc, pool, self.exprVisitor, true);
            self.inPopulateEnvDepth--;
            self.currentClassLoc = prevClass;
            self.scopeStack.push(0, subEnvPtr);
          }
          let subDim = self.evalConstantDimInClass(baseLoc, fieldId, dimVal, pool, maxDepth - 1);
          if (subEnvPtr != 0) self.scopeStack.pop();
          ModificationEnvironment.restoreWatermark(wm);
          if (subDim >= 0) return subDim;
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1) {
      let subDim = self.evalConstantDimInCompositionExtends(ch, ownerLoc, fieldId, dimVal, pool, maxDepth, walkDepth - 1);
      if (subDim >= 0) return subDim;
    }
    ch = locNextSibling(ch);
  }
  return -1;
}

export function kv_resolveComponentBindingDimsInClass(self: ModelicaFlattener, classLoc: u64, fieldId: u32, pool: ArenaStringPool, maxDepth: i32 = 8): u64 {
  if (locIsNull(classLoc) || fieldId == 0 || maxDepth <= 0 || self.evalDimDepth >= 8) return 0;
  self.evalDimDepth++;
  let res: u64 = 0;
  let compLoc = findCompositionLoc(classLoc);
  if (!locIsNull(compLoc)) {
    res = self.resolveBindingDimsInCompositionExtends(compLoc, classLoc, fieldId, pool, maxDepth);
  }
  if (res == 0) {
    let decl = self.findComponentDeclInClassOrExtends(classLoc, fieldId, pool, maxDepth);
    if (!locIsNull(decl)) {
      let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
      let bLoc = findBindingExpressionLoc(modLoc);
      if (!locIsNull(bLoc)) {
        let prevClass = self.currentClassLoc;
        self.currentClassLoc = classLoc;
        let prevErr = self.hasError;
        let exprId = self.exprVisitor.visitLoc(bLoc);
        if (self.hasError && !prevErr) self.hasError = false;
        res = exprId != 0xffffffff ? getExprDimensions(self.dae, exprId, pool, changetype<usize>(self)) : 0;
        self.currentClassLoc = prevClass;
      }
    }
  }
  self.evalDimDepth--;
  return res;
}

export function kv_resolveBindingDimsInCompositionExtends(self: ModelicaFlattener, parentLoc: u64, ownerLoc: u64, fieldId: u32, pool: ArenaStringPool, maxDepth: i32, walkDepth: i32 = 16): u64 {
  if (locIsNull(parentLoc) || walkDepth <= 0 || maxDepth <= 0) return 0;
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let modLoc = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
      let bLoc = findFieldBindingInClassMod(modLoc, fieldId, pool);
      if (!locIsNull(bLoc)) {
        let prevClass = self.currentClassLoc;
        self.currentClassLoc = ownerLoc;
        let prevErr = self.hasError;
        let exprId = self.exprVisitor.visitLoc(bLoc);
        if (self.hasError && !prevErr) self.hasError = false;
        let dims: u64 = exprId != 0xffffffff ? getExprDimensions(self.dae, exprId, pool, changetype<usize>(self)) : 0;
        self.currentClassLoc = prevClass;
        if (dims != 0) return dims;
      }
      let baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseId = locIntern(pool, baseNameNode);
        let baseLoc = self.findClassLoc(ownerLoc, baseId, pool);
        if (locIsNull(baseLoc)) baseLoc = self.findClassLoc(self.rootProgramLoc, baseId, pool);
        if (!locIsNull(baseLoc) && baseLoc != ownerLoc) {
          let subDims = self.resolveComponentBindingDimsInClass(baseLoc, fieldId, pool, maxDepth - 1);
          if (subDims != 0) return subDims;
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1) {
      let subDims = self.resolveBindingDimsInCompositionExtends(ch, ownerLoc, fieldId, pool, maxDepth, walkDepth - 1);
      if (subDims != 0) return subDims;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function kv_evalConstantInPackageHierarchy(self: ModelicaFlattener, pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32 = 0): i32 {
  if (locIsNull(pkgLoc) || constNameId == 0 || depth > 12 || self.evalConstPkgDepth >= 12 || self.evalDimDepth >= 8) return -1;
  self.evalConstPkgDepth++;
  let prevRootPkg = self.evalConstRootPkgLoc;
  let prevActiveName = self.evalConstActiveNameId;
  if (locIsNull(self.evalConstRootPkgLoc)) {
    self.evalConstRootPkgLoc = pkgLoc;
  }
  self.evalConstActiveNameId = constNameId;

  let result: i32 = -1;
  let origPkgLoc = pkgLoc;
  let resolvedPkg = self.resolveRecordClassLoc(pkgLoc, pool);
  let shortEnvPtr: u32 = 0;
  let shortWm: u32 = 0;
  if (!locIsNull(resolvedPkg) && resolvedPkg != origPkgLoc) {
    let shortSpec = self.findShortClassSpecifier(origPkgLoc);
    let shortMod = !locIsNull(shortSpec) ? findClassModificationLoc(shortSpec) : 0;
    if (!locIsNull(shortMod)) {
      let shortBindLoc = findFieldBindingInClassMod(shortMod, constNameId, pool);
      if (!locIsNull(shortBindLoc)) {
        let prevClass = self.currentClassLoc;
        let encPkg = !locIsNull(self.rootProgramLoc) ? findEnclosingClassDefinitionLoc(self.rootProgramLoc, origPkgLoc) : 0;
        if (!locIsNull(encPkg)) self.currentClassLoc = encPkg;
        let prevErr = self.hasError;
        let prevCode = self.errorCode;
        let prevS = self.errorStartByte;
        let prevE = self.errorEndByte;
        let bExpr = self.exprVisitor.visitLoc(shortBindLoc);
        if (self.hasError && !prevErr) {
          self.hasError = false;
          self.errorCode = prevCode;
          self.errorStartByte = prevS;
          self.errorEndByte = prevE;
        }
        let okEval = bExpr != 0xffffffff && self.evalConstScalar(bExpr, depth + 1, true);
        self.currentClassLoc = prevClass;
        if (okEval) {
          result = Math.floor(self.scalarOutVal + 1e-9) as i32;
        }
      }
    }
    if (result < 0 && !locIsNull(shortMod) && self.inPopulateEnvDepth == 0) {
      shortWm = ModificationEnvironment.getWatermark();
      shortEnvPtr = ModificationEnvironment.create(0);
      let prevClass = self.currentClassLoc;
      let encPkg = !locIsNull(self.rootProgramLoc) ? findEnclosingClassDefinitionLoc(self.rootProgramLoc, origPkgLoc) : 0;
      if (!locIsNull(encPkg)) self.currentClassLoc = encPkg;
      self.inPopulateEnvDepth++;
      populateEnvRecursive(changetype<ModificationEnvironment>(shortEnvPtr), shortMod, pool, self.exprVisitor, true);
      self.inPopulateEnvDepth--;
      self.currentClassLoc = prevClass;
      self.scopeStack.push(0, shortEnvPtr);
    }
    pkgLoc = resolvedPkg;
  }
  if (result < 0) {
    let decl = findComponentDeclInClass(pkgLoc, constNameId, pool);
    if (!locIsNull(decl)) {
      let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
      let bLoc = findBindingExpressionLoc(modLoc);
      if (!locIsNull(bLoc)) {
        let prevClass = self.currentClassLoc;
        self.currentClassLoc = pkgLoc;
        let prevErr = self.hasError;
        let prevCode = self.errorCode;
        let prevS = self.errorStartByte;
        let prevE = self.errorEndByte;
        let bExpr = self.exprVisitor.visitLoc(bLoc);
        if (self.hasError && !prevErr) {
          self.hasError = false;
          self.errorCode = prevCode;
          self.errorStartByte = prevS;
          self.errorEndByte = prevE;
        }
        let okEval = bExpr != 0xffffffff && self.evalConstScalar(bExpr, depth + 1, true);
        self.currentClassLoc = prevClass;
        if (okEval) {
          result = Math.floor(self.scalarOutVal + 1e-9) as i32;
        }
      }
    }
  }
  if (result < 0) {
    let compLoc = findCompositionLoc(pkgLoc);
    if (!locIsNull(compLoc)) {
      let extVal = self.evalConstantInCompositionExtends(compLoc, pkgLoc, constNameId, pool, depth + 1);
      if (extVal >= 0) result = extVal;
    }
  }
  if (shortEnvPtr != 0) {
    self.scopeStack.pop();
    ModificationEnvironment.restoreWatermark(shortWm);
  }
  self.evalConstActiveNameId = prevActiveName;
  self.evalConstRootPkgLoc = prevRootPkg;
  self.evalConstPkgDepth--;
  return result;
}

export function kv_evalConstantInCompositionExtends(self: ModelicaFlattener, parentLoc: u64, pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32, walkDepth: i32 = 16): i32 {
  if (locIsNull(parentLoc) || walkDepth <= 0 || depth > 12 || self.evalConstPkgDepth >= 12 || self.evalDimDepth >= 8) return -1;
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let classMod = findClassModificationLoc(ch);
      if (!locIsNull(classMod)) {
        let bLoc = findFieldBindingInClassMod(classMod, constNameId, pool);
        if (!locIsNull(bLoc)) {
          let prevClass = self.currentClassLoc;
          self.currentClassLoc = pkgLoc;
          let prevErr = self.hasError;
          let prevCode = self.errorCode;
          let prevS = self.errorStartByte;
          let prevE = self.errorEndByte;
          let bExpr = self.exprVisitor.visitLoc(bLoc);
          if (self.hasError && !prevErr) {
            self.hasError = false;
            self.errorCode = prevCode;
            self.errorStartByte = prevS;
            self.errorEndByte = prevE;
          }
          let okEval = bExpr != 0xffffffff && self.evalConstScalar(bExpr, depth + 1, true);
          self.currentClassLoc = prevClass;
          if (okEval) {
            return Math.floor(self.scalarOutVal + 1e-9) as i32;
          }
        }
      }
      let baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseId = locIntern(pool, baseNameNode);
        let parentBaseId = pool.hasDot(baseId) ? pool.getParentPrefix(baseId) : 0;
        if (parentBaseId != 0 && poolMatchesSimple(pool, parentBaseId, "Icons")) {
          ch = locNextSibling(ch);
          continue;
        }
        let baseLoc = self.findClassLoc(pkgLoc, baseId, pool);
        if (locIsNull(baseLoc)) baseLoc = self.findClassLoc(self.rootProgramLoc, baseId, pool);
        if (!locIsNull(baseLoc) && baseLoc != pkgLoc) {
          let wm = ModificationEnvironment.getWatermark();
          let subEnvPtr = !locIsNull(classMod) && self.inPopulateEnvDepth == 0 ? ModificationEnvironment.create(0) : 0;
          if (subEnvPtr != 0) {
            let prevClass = self.currentClassLoc;
            self.currentClassLoc = pkgLoc;
            self.inPopulateEnvDepth++;
            populateEnvRecursive(changetype<ModificationEnvironment>(subEnvPtr), classMod, pool, self.exprVisitor, true);
            self.inPopulateEnvDepth--;
            self.currentClassLoc = prevClass;
            self.scopeStack.push(0, subEnvPtr);
          }
          let subVal = self.evalConstantInPackageHierarchy(baseLoc, constNameId, pool, depth + 1);
          if (subEnvPtr != 0) self.scopeStack.pop();
          ModificationEnvironment.restoreWatermark(wm);
          if (subVal >= 0) return subVal;
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1) {
      let subVal = self.evalConstantInCompositionExtends(ch, pkgLoc, constNameId, pool, depth, walkDepth - 1);
      if (subVal >= 0) return subVal;
    }
    ch = locNextSibling(ch);
  }
  return -1;
}

export function kv_resolvePackageConstantExprId(self: ModelicaFlattener, pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32 = 0): u32 {
  if (locIsNull(pkgLoc) || constNameId == 0 || depth > 12 || self.evalConstPkgDepth >= 12) return 0xffffffff;
  self.evalConstPkgDepth++;
  let result: u32 = 0xffffffff;
  let origPkgLoc = pkgLoc;
  let resolvedPkg = self.resolveRecordClassLoc(pkgLoc, pool);
  let shortEnvPtr: u32 = 0;
  let shortWm: u32 = 0;
  if (!locIsNull(resolvedPkg) && resolvedPkg != origPkgLoc) {
    let shortSpec = self.findShortClassSpecifier(origPkgLoc);
    let shortMod = !locIsNull(shortSpec) ? findClassModificationLoc(shortSpec) : 0;
    if (!locIsNull(shortMod)) {
      let shortBindLoc = findFieldBindingInClassMod(shortMod, constNameId, pool);
      if (!locIsNull(shortBindLoc)) {
        let prevClass = self.currentClassLoc;
        let encPkg = !locIsNull(self.rootProgramLoc) ? findEnclosingClassDefinitionLoc(self.rootProgramLoc, origPkgLoc) : 0;
        if (!locIsNull(encPkg)) self.currentClassLoc = encPkg;
        let prevErr = self.hasError;
        let prevCode = self.errorCode;
        let prevS = self.errorStartByte;
        let prevE = self.errorEndByte;
        let bExpr = self.exprVisitor.visitLoc(shortBindLoc);
        if (self.hasError && !prevErr) {
          self.hasError = false;
          self.errorCode = prevCode;
          self.errorStartByte = prevS;
          self.errorEndByte = prevE;
        }
        self.currentClassLoc = prevClass;
        if (bExpr != 0xffffffff) result = bExpr;
      }
    }
    if (result == 0xffffffff && !locIsNull(shortMod) && self.inPopulateEnvDepth == 0) {
      shortWm = ModificationEnvironment.getWatermark();
      shortEnvPtr = ModificationEnvironment.create(0);
      let prevClass = self.currentClassLoc;
      let encPkg = !locIsNull(self.rootProgramLoc) ? findEnclosingClassDefinitionLoc(self.rootProgramLoc, origPkgLoc) : 0;
      if (!locIsNull(encPkg)) self.currentClassLoc = encPkg;
      self.inPopulateEnvDepth++;
      populateEnvRecursive(changetype<ModificationEnvironment>(shortEnvPtr), shortMod, pool, self.exprVisitor, true);
      self.inPopulateEnvDepth--;
      self.currentClassLoc = prevClass;
      self.scopeStack.push(0, shortEnvPtr);
    }
    pkgLoc = resolvedPkg;
  }
  if (result == 0xffffffff) {
    let cDecl = findConstantDeclInClass(pkgLoc, constNameId, pool);
    if (!locIsNull(cDecl)) {
      let cMod = locFindDescendant(cDecl, SyntaxType.MODIFICATION);
      let bLoc = findBindingExpressionLoc(cMod);
      if (!locIsNull(bLoc)) {
        let prevClass = self.currentClassLoc;
        self.currentClassLoc = pkgLoc;
        let prevErr = self.hasError;
        let prevCode = self.errorCode;
        let prevS = self.errorStartByte;
        let prevE = self.errorEndByte;
        let bExpr = self.exprVisitor.visitLoc(bLoc);
        if (self.hasError && !prevErr) {
          self.hasError = false;
          self.errorCode = prevCode;
          self.errorStartByte = prevS;
          self.errorEndByte = prevE;
        }
        self.currentClassLoc = prevClass;
        if (bExpr != 0xffffffff) result = bExpr;
      }
    }
  }
  if (result == 0xffffffff) {
    let compLoc = findCompositionLoc(pkgLoc);
    if (!locIsNull(compLoc)) {
      result = self.resolvePackageConstantInCompositionExtends(compLoc, pkgLoc, constNameId, pool, depth + 1);
    }
  }
  if (shortEnvPtr != 0) {
    self.scopeStack.pop();
    ModificationEnvironment.restoreWatermark(shortWm);
  }
  self.evalConstPkgDepth--;
  return result;
}

export function kv_resolvePackageConstantInCompositionExtends(self: ModelicaFlattener, parentLoc: u64, pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32, walkDepth: i32 = 16): u32 {
  if (locIsNull(parentLoc) || walkDepth <= 0 || depth > 12 || self.evalConstPkgDepth >= 12) return 0xffffffff;
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let classMod = findClassModificationLoc(ch);
      if (!locIsNull(classMod)) {
        let bLoc = findFieldBindingInClassMod(classMod, constNameId, pool);
        if (!locIsNull(bLoc)) {
          let prevClass = self.currentClassLoc;
          self.currentClassLoc = pkgLoc;
          let prevErr = self.hasError;
          let prevCode = self.errorCode;
          let prevS = self.errorStartByte;
          let prevE = self.errorEndByte;
          let bExpr = self.exprVisitor.visitLoc(bLoc);
          if (self.hasError && !prevErr) {
            self.hasError = false;
            self.errorCode = prevCode;
            self.errorStartByte = prevS;
            self.errorEndByte = prevE;
          }
          self.currentClassLoc = prevClass;
          if (bExpr != 0xffffffff) return bExpr;
        }
      }
      let baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseId = locIntern(pool, baseNameNode);
        let parentBaseId = pool.hasDot(baseId) ? pool.getParentPrefix(baseId) : 0;
        if (parentBaseId != 0 && poolMatchesSimple(pool, parentBaseId, "Icons")) {
          ch = locNextSibling(ch);
          continue;
        }
        let baseLoc = self.findClassLoc(pkgLoc, baseId, pool);
        if (locIsNull(baseLoc)) baseLoc = self.findClassLoc(self.rootProgramLoc, baseId, pool);
        if (!locIsNull(baseLoc) && baseLoc != pkgLoc) {
          let wm = ModificationEnvironment.getWatermark();
          let subEnvPtr = !locIsNull(classMod) && self.inPopulateEnvDepth == 0 ? ModificationEnvironment.create(0) : 0;
          if (subEnvPtr != 0) {
            let prevClass = self.currentClassLoc;
            self.currentClassLoc = pkgLoc;
            self.inPopulateEnvDepth++;
            populateEnvRecursive(changetype<ModificationEnvironment>(subEnvPtr), classMod, pool, self.exprVisitor, true);
            self.inPopulateEnvDepth--;
            self.currentClassLoc = prevClass;
            self.scopeStack.push(0, subEnvPtr);
          }
          let subExpr = self.resolvePackageConstantExprId(baseLoc, constNameId, pool, depth + 1);
          if (subEnvPtr != 0) self.scopeStack.pop();
          ModificationEnvironment.restoreWatermark(wm);
          if (subExpr != 0xffffffff) return subExpr;
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1) {
      let subExpr = self.resolvePackageConstantInCompositionExtends(ch, pkgLoc, constNameId, pool, depth, walkDepth - 1);
      if (subExpr != 0xffffffff) return subExpr;
    }
    ch = locNextSibling(ch);
  }
  return 0xffffffff;
}

export function kv_findConstantDeclInCompositionOrExtends(self: ModelicaFlattener, parentLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32): u64 {
  if (locIsNull(parentLoc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseNameId = locIntern(pool, baseNameNode);
        let baseClassLoc = self.findClassLoc(parentLoc, baseNameId, pool);
        if (locIsNull(baseClassLoc)) {
          baseClassLoc = self.findClassLoc(self.rootProgramLoc, baseNameId, pool);
        }
        if (!locIsNull(baseClassLoc)) {
          let found = self.findConstantDeclInClassOrExtends(baseClassLoc, fieldNameId, pool, maxDepth - 1);
          if (!locIsNull(found)) return found;
        }
      }
    } else if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let decl = findConstantDeclInClass(ch, fieldNameId, pool);
      if (!locIsNull(decl)) return decl;
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
      let found = self.findConstantDeclInCompositionOrExtends(ch, fieldNameId, pool, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function kv_findTypeArraySubscriptsInParent(self: ModelicaFlattener, parentLoc: u64, ownerClsLoc: u64, pool: ArenaStringPool, depth: i32): u64 {
  if (locIsNull(parentLoc) || depth <= 0) return 0;
  let ch = locFirstChild(parentLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.EXTENDS_CLAUSE) {
      let baseTs = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseTs)) baseTs = locFindDescendant(ch, SyntaxType.NAME);
      if (!locIsNull(baseTs) &&
          !locMatches(baseTs, "Real") && !locMatches(baseTs, "Integer") &&
          !locMatches(baseTs, "Boolean") && !locMatches(baseTs, "String")) {
        let baseId = locIntern(pool, baseTs);
        let baseCls = self.findClassLoc(ownerClsLoc, baseId, pool);
        if (locIsNull(baseCls)) baseCls = self.findClassLoc(self.rootProgramLoc, baseId, pool);
        if (!locIsNull(baseCls) && baseCls != ownerClsLoc) {
          let sub = self.findTypeArraySubscriptsLoc(baseCls, pool, depth - 1);
          if (!locIsNull(sub)) return sub;
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION &&
               t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.ANNOTATION_CLAUSE) {
      let sub = self.findTypeArraySubscriptsInParent(ch, ownerClsLoc, pool, depth);
      if (!locIsNull(sub)) return sub;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function kv_findTypeArraySubscriptsLoc(self: ModelicaFlattener, typeClsLoc: u64, pool: ArenaStringPool, depth: i32 = 6): u64 {
  if (locIsNull(typeClsLoc) || depth <= 0) return 0;
  let shortSpec = self.findShortClassSpecifier(typeClsLoc);
  if (!locIsNull(shortSpec)) {
    let sub = locFindDescendant(shortSpec, SyntaxType.ARRAY_SUBSCRIPTS);
    if (!locIsNull(sub)) return sub;
    let baseTs = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
    if (!locIsNull(baseTs) &&
        !locMatches(baseTs, "Real") && !locMatches(baseTs, "Integer") &&
        !locMatches(baseTs, "Boolean") && !locMatches(baseTs, "String")) {
      let baseId = locIntern(pool, baseTs);
      let baseCls = self.findClassLoc(typeClsLoc, baseId, pool);
      if (locIsNull(baseCls)) baseCls = self.findClassLoc(self.rootProgramLoc, baseId, pool);
      if (!locIsNull(baseCls) && baseCls != typeClsLoc) {
        return self.findTypeArraySubscriptsLoc(baseCls, pool, depth - 1);
      }
    }
    return 0;
  }
  if (isTypeClassLoc(typeClsLoc) && !isRecordClassLoc(typeClsLoc) && !isConnectorClassLoc(typeClsLoc)) {
    let compLoc = findCompositionLoc(typeClsLoc);
    if (!locIsNull(compLoc)) {
      return self.findTypeArraySubscriptsInParent(compLoc, typeClsLoc, pool, depth);
    }
  }
  return 0;
}

export function kv_resolveFunctionOutputDim(self: ModelicaFlattener, fnClassLoc: u64, declSubLoc: u64, callExprId: u32, pool: ArenaStringPool): u64 {
  if (locIsNull(fnClassLoc) || locIsNull(declSubLoc) || callExprId >= self.dae.exprCount || self.evalDimDepth >= 8) return 0;
  self.evalDimDepth++;
  let argCount = self.dae.getExprRight(callExprId);
  let fnEnvPtr = ModificationEnvironment.create(0);
  let fnEnv = changetype<ModificationEnvironment>(fnEnvPtr);

  self.bindFunctionInputs(fnClassLoc, 0, argCount, callExprId, fnEnv, pool);

  let prevCls = self.currentClassLoc;
  self.currentClassLoc = fnClassLoc;
  self.scopeStack.push(0, fnEnvPtr, 0, 1);
  let dims = parseArrayDimensionsLoc(declSubLoc, self.dae, pool, 0, self.scopeStackPtr as usize);
  self.scopeStack.pop();
  self.currentClassLoc = prevCls;
  self.evalDimDepth--;

  if (dims != 0 && dims != 0xffffffffffffffff) {
    return dims;
  }
  return 0;
}

export function kv_resolveFunctionOutputDimsFromBinding(self: ModelicaFlattener, fnClassLoc: u64, outDeclLoc: u64, callExprId: u32, pool: ArenaStringPool): u64 {
  if (locIsNull(fnClassLoc) || locIsNull(outDeclLoc) || callExprId >= self.dae.exprCount || self.evalDimDepth >= 8) return 0;
  self.evalDimDepth++;
  let modLoc = locFindChild(outDeclLoc, SyntaxType.MODIFICATION);
  if (locIsNull(modLoc)) modLoc = locFindDescendant(outDeclLoc, SyntaxType.MODIFICATION);
  if (locIsNull(modLoc)) { self.evalDimDepth--; return 0; }
  let modExprLoc = locFindChild(modLoc, SyntaxType.MODIFICATION_EXPRESSION);
  if (locIsNull(modExprLoc)) modExprLoc = locFindDescendant(modLoc, SyntaxType.MODIFICATION_EXPRESSION);
  if (locIsNull(modExprLoc)) { self.evalDimDepth--; return 0; }
  let exprLoc = locFindChild(modExprLoc, SyntaxType.EXPRESSION);
  if (locIsNull(exprLoc)) exprLoc = modExprLoc;

  let argCount = self.dae.getExprRight(callExprId);
  let fnEnvPtr = ModificationEnvironment.create(0);
  let fnEnv = changetype<ModificationEnvironment>(fnEnvPtr);
  self.bindFunctionInputs(fnClassLoc, 0, argCount, callExprId, fnEnv, pool);
  let prevCls = self.currentClassLoc;
  self.currentClassLoc = fnClassLoc;
  self.scopeStack.push(0, fnEnvPtr, 0, 1);
  let valId = self.exprVisitor.visitLoc(exprLoc);
  let dims: u64 = 0;
  if (valId != 0xffffffff) {
    if (self.dae.getExprKind(valId) == ExprKind.IfElse) {
      let condId = self.dae.getExprData1(valId);
      let condVal = self.evalCondExpr(condId);
      if (condVal == 1) {
        dims = getExprDimensions(self.dae, self.dae.getExprLeft(valId), pool, changetype<usize>(self));
      } else if (condVal == 0) {
        dims = getExprDimensions(self.dae, self.dae.getExprRight(valId), pool, changetype<usize>(self));
      }
    }
    if (dims == 0) {
      dims = getExprDimensions(self.dae, valId, pool, changetype<usize>(self));
    }
  }
  self.scopeStack.pop();
  self.currentClassLoc = prevCls;
  self.evalDimDepth--;
  return dims;
}

export function kv_bindFunctionInputInts(self: ModelicaFlattener, loc: u64, inIdx: u32, argVals: Array<i32>, fnEnv: ModificationEnvironment, pool: ArenaStringPool, maxDepth: i32 = 120): u32 {
  if (locIsNull(loc) || maxDepth <= 0 || (inIdx as i32) >= argVals.length) return inIdx;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch) && (inIdx as i32) < argVals.length) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let isInput = false;
      let tpLoc = locFindDescendant(ch, SyntaxType.TYPE_PREFIX);
      if (!locIsNull(tpLoc)) {
        if (locMatches(tpLoc, "input") || !locIsNull(locFindDescendant(tpLoc, SyntaxType.TOKEN_INPUT))) isInput = true;
      }
      if (!isInput && (locStartsWith(ch, "input") || !locIsNull(locFindDescendant(ch, SyntaxType.TOKEN_INPUT)))) isInput = true;
      if (isInput) {
        let listLoc = locFindDescendant(ch, SyntaxType.COMPONENT_LIST);
        let target = !locIsNull(listLoc) ? locFirstChild(listLoc) : locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
        while (!locIsNull(target) && (inIdx as i32) < argVals.length) {
          let tt = locType(target);
          if (tt == SyntaxType.COMPONENT_DECLARATION || tt == SyntaxType.COMPONENT_DECLARATION1) {
            let idLoc = locFindDescendant(target, SyntaxType.IDENTIFIER);
            if (locIsNull(idLoc)) idLoc = locFindDescendant(target, SyntaxType.TOKEN_IDENTIFIER_ALT);
            let inIdentId = !locIsNull(idLoc) ? locIntern(pool, idLoc) : 0;
            if (inIdentId != 0) {
              fnEnv.bind(inIdentId, self.dae.addIntLiteral(argVals[inIdx as i32]), false, false);
              inIdx++;
            }
          }
          target = locNextSibling(target);
        }
      }
    } else if (t != SyntaxType.CLASS_DEFINITION) {
      inIdx = self.bindFunctionInputInts(ch, inIdx, argVals, fnEnv, pool, maxDepth - 1);
    }
    ch = locNextSibling(ch);
  }
  return inIdx;
}

export function kv_evalUserIntFunction(self: ModelicaFlattener, fnNameId: u32, argVals: Array<i32>, pool: ArenaStringPool, depth: i32 = 0): i32 {
  if (depth >= 8) return -1;
  let fnLoc = self.findClassLoc(self.currentClassLoc, fnNameId, pool);
  if (locIsNull(fnLoc)) fnLoc = self.findClassLoc(self.rootProgramLoc, fnNameId, pool);
  if (locIsNull(fnLoc)) return -1;

  let outDecl = findFunctionOutputCompDecl(fnLoc, pool);
  if (locIsNull(outDecl)) return -1;
  let outIdLoc = locFindDescendant(outDecl, SyntaxType.IDENTIFIER);
  if (locIsNull(outIdLoc)) outIdLoc = locFindDescendant(outDecl, SyntaxType.TOKEN_IDENTIFIER_ALT);
  let outVarNameId = !locIsNull(outIdLoc) ? locIntern(pool, outIdLoc) : 0;
  if (outVarNameId == 0) return -1;

  let fnEnvPtr = ModificationEnvironment.create(0);
  let fnEnv = changetype<ModificationEnvironment>(fnEnvPtr);
  self.bindFunctionInputInts(fnLoc, 0, argVals, fnEnv, pool);
  self.scopeStack.push(0, fnEnvPtr, 0, 1);

  let algSec = locFindDescendant(fnLoc, SyntaxType.ALGORITHM_SECTION);
  if (!locIsNull(algSec)) {
    let start = self.stmtItems.length;
    self.collectStmtItems(algSec);
    let end = self.stmtItems.length;
    for (let i = start; i < end; i += 2) {
      let it = self.stmtItemAt(i);
      let asgLoc: u64 = locType(it) == SyntaxType.ASSIGNMENT_STATEMENT ? it : locFindDescendant(it, SyntaxType.ASSIGNMENT_STATEMENT);
      if (!locIsNull(asgLoc)) {
        let asgStart = self.stmtItems.length;
        self.collectStmtItems(asgLoc);
        let asgEnd = self.stmtItems.length;
        let targetLoc: u64 = 0;
        let valueLoc: u64 = 0;
        let seenAssign = false;
        for (let j = asgStart; j < asgEnd; j += 2) {
          let item = self.stmtItemAt(j);
          let tt = locType(item);
          if (locMatches(item, ":=")) seenAssign = true;
          else if (!seenAssign && tt == SyntaxType.COMPONENT_REFERENCE) targetLoc = item;
          else if (seenAssign && valueLoc == 0) valueLoc = item;
        }
        self.stmtItems.length = asgStart;
        if (targetLoc != 0 && valueLoc != 0) {
          let tBaseLoc = locFindDescendant(targetLoc, SyntaxType.IDENTIFIER);
          if (locIsNull(tBaseLoc)) tBaseLoc = locFindDescendant(targetLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
          let tBaseNameId = !locIsNull(tBaseLoc) ? locIntern(pool, tBaseLoc) : 0;
          if (tBaseNameId != 0) {
            let vText = SourceTextView.at(locBytes(valueLoc), locByteLen(valueLoc), isActiveUtf16());
            let vRes = evalDimExpr(self.dae, pool, vText, 0, vText.charCount, 0, self.scopeStackPtr as usize);
            if (vRes >= 0) {
              fnEnv.bind(tBaseNameId, self.dae.addIntLiteral(vRes), false, false);
            }
          }
        }
      }
    }
    self.stmtItems.length = start;
  }

  let outExpr = self.scopeStack.lookup(outVarNameId);
  self.scopeStack.pop();
  if (outExpr != 0xffffffff && self.dae.getExprKind(outExpr) == ExprKind.IntLiteral) {
    return self.dae.getExprData1(outExpr) as i32;
  }
  return -1;
}

export function kv_exprDependsOnContinuous(self: ModelicaFlattener, exprId: u32, pool: ArenaStringPool, depth: i32 = 0): boolean {
  if (exprId >= self.dae.exprCount || depth > 30) return false;
  let k = self.dae.getExprKind(exprId);
  if (k == ExprKind.IntLiteral || k == ExprKind.RealLiteral || k == ExprKind.BoolLiteral || k == ExprKind.StringLiteral || k == ExprKind.EnumLiteral) {
    return false;
  }
  if (k == ExprKind.Name) {
    let nameId = self.dae.getExprData1(exprId);
    if (pool.isTime(nameId)) return true;
    let vIdx = self.dae.lookupVariableByName(nameId);
    if (vIdx >= 0) {
      let v = VarAccessor.at(self.dae.getVarData(), vIdx as u32).variability;
      if (v == (Variability.Continuous as i32) || v == (Variability.Discrete as i32)) {
        return true;
      }
    }
    return false;
  }
  if (k == ExprKind.Unary || k == ExprKind.Negate) {
    return self.exprDependsOnContinuous(self.dae.getExprLeft(exprId), pool, depth + 1);
  }
  if (k == ExprKind.Der || k == ExprKind.Pre) {
    return self.exprDependsOnContinuous(self.dae.getExprData1(exprId), pool, depth + 1);
  }
  if (k == ExprKind.IfElse) {
    return self.exprDependsOnContinuous(self.dae.getExprData1(exprId), pool, depth + 1) ||
           self.exprDependsOnContinuous(self.dae.getExprLeft(exprId), pool, depth + 1) ||
           self.exprDependsOnContinuous(self.dae.getExprRight(exprId), pool, depth + 1);
  }
  if (k == ExprKind.Binary) {
    return self.exprDependsOnContinuous(self.dae.getExprLeft(exprId), pool, depth + 1) ||
           self.exprDependsOnContinuous(self.dae.getExprRight(exprId), pool, depth + 1);
  }
  if (k == ExprKind.Call) {
    let argCount = self.dae.getExprRight(exprId);
    for (let i: u32 = 0; i < argCount; i++) {
      let argId = self.dae.getCallArgExprId(exprId, i);
      if (self.exprDependsOnContinuous(argId, pool, depth + 1)) return true;
    }
    return false;
  }
  if (k == ExprKind.ArrayCtor) {
    let count = getArrayCtorCount(self.dae, exprId);
    for (let i: u32 = 0; i < count; i++) {
      let elemId = getArrayCtorElement(self.dae, exprId, i);
      if (self.exprDependsOnContinuous(elemId, pool, depth + 1)) return true;
    }
    return false;
  }
  return false;
}

export function kv_exprContainsNameRef(self: ModelicaFlattener, exprId: u32, depth: i32 = 0): boolean {
  if (exprId == 0xffffffff || exprId >= self.dae.exprCount || depth > 30) return false;
  let k = self.dae.getExprKind(exprId);
  if (k == ExprKind.Name) return true;
  if (k == ExprKind.IntLiteral || k == ExprKind.RealLiteral || k == ExprKind.BoolLiteral || k == ExprKind.StringLiteral || k == ExprKind.EnumLiteral) {
    return false;
  }
  if (k == ExprKind.Unary || k == ExprKind.Negate) {
    return self.exprContainsNameRef(self.dae.getExprLeft(exprId), depth + 1);
  }
  if (k == ExprKind.Der || k == ExprKind.Pre) {
    return self.exprContainsNameRef(self.dae.getExprData1(exprId), depth + 1);
  }
  if (k == ExprKind.Binary) {
    return self.exprContainsNameRef(self.dae.getExprLeft(exprId), depth + 1) ||
           self.exprContainsNameRef(self.dae.getExprRight(exprId), depth + 1);
  }
  if (k == ExprKind.IfElse) {
    return self.exprContainsNameRef(self.dae.getExprData1(exprId), depth + 1) ||
           self.exprContainsNameRef(self.dae.getExprLeft(exprId), depth + 1) ||
           self.exprContainsNameRef(self.dae.getExprRight(exprId), depth + 1);
  }
  if (k == ExprKind.Range) {
    let stepId = self.dae.getExprLeft(exprId);
    let endId = self.dae.getExprRight(exprId);
    return self.exprContainsNameRef(self.dae.getExprData1(exprId), depth + 1) ||
           (stepId != 0xffffffff && self.exprContainsNameRef(stepId, depth + 1)) ||
           (endId != 0xffffffff && self.exprContainsNameRef(endId, depth + 1));
  }
  if (k == ExprKind.Subscript) {
    if (self.exprContainsNameRef(self.dae.getExprData1(exprId), depth + 1)) return true;
    let subCount = self.dae.getExprRight(exprId);
    for (let i: u32 = 0; i < subCount; i++) {
      let subId = i == 0 ? self.dae.getExprLeft(exprId) : self.dae.getExprLeft(exprId + i);
      if (self.exprContainsNameRef(subId, depth + 1)) return true;
    }
    return false;
  }
  if (k == ExprKind.Call) {
    let argCount = self.dae.getExprRight(exprId);
    for (let i: u32 = 0; i < argCount; i++) {
      let argId = self.dae.getCallArgExprId(exprId, i);
      if (self.exprContainsNameRef(argId, depth + 1)) return true;
    }
    return false;
  }
  if (k == ExprKind.ArrayCtor) {
    let count = getArrayCtorCount(self.dae, exprId);
    for (let i: u32 = 0; i < count; i++) {
      let elemId = getArrayCtorElement(self.dae, exprId, i);
      if (self.exprContainsNameRef(elemId, depth + 1)) return true;
    }
    return false;
  }
  if (k == ExprKind.Tuple) {
    return self.exprContainsNameRef(self.dae.getExprLeft(exprId), depth + 1);
  }
  return false;
}

export function kv_exprContainsTime(self: ModelicaFlattener, exprId: u32, pool: ArenaStringPool, depth: i32 = 0): boolean {
  if (exprId >= self.dae.exprCount || depth > 30) return false;
  let k = self.dae.getExprKind(exprId);
  if (k == ExprKind.IntLiteral || k == ExprKind.RealLiteral || k == ExprKind.BoolLiteral || k == ExprKind.StringLiteral || k == ExprKind.EnumLiteral) {
    return false;
  }
  if (k == ExprKind.Name) {
    return pool.isTime(self.dae.getExprData1(exprId));
  }
  if (k == ExprKind.Unary) {
    return self.exprContainsTime(self.dae.getExprLeft(exprId), pool, depth + 1);
  }
  if (k == ExprKind.Binary) {
    return self.exprContainsTime(self.dae.getExprLeft(exprId), pool, depth + 1) ||
           self.exprContainsTime(self.dae.getExprRight(exprId), pool, depth + 1);
  }
  if (k == ExprKind.Call) {
    let argCount = self.dae.getExprRight(exprId);
    for (let i: u32 = 0; i < argCount; i++) {
      let argId = self.dae.getCallArgExprId(exprId, i);
      if (self.exprContainsTime(argId, pool, depth + 1)) return true;
    }
    return false;
  }
  if (k == ExprKind.ArrayCtor) {
    let count = getArrayCtorCount(self.dae, exprId);
    for (let i: u32 = 0; i < count; i++) {
      let elemId = getArrayCtorElement(self.dae, exprId, i);
      if (self.exprContainsTime(elemId, pool, depth + 1)) return true;
    }
    return false;
  }
  return false;
}

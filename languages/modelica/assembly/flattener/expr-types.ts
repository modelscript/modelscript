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
  locOffset,
  locIsNull,
  locType,
  locLen,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locNextNonEmptySibling,
  locFindDescendant,
  locIntern,
  locMatches,
  locChildCount,
} from "./cst";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  stripTrailingSubscriptsId,
  getPathLastPart,
  stripPathPrefix,
} from "./strings";
import {
  getArrayCtorElement,
  getArrayCtorCount,
  getArrayCtorRank,
  addArrayCtorFromChunked,
} from "./arrays";
import {
  findEnclosingClassDefinitionLoc,
  findConstantBindingLocInPackage,
  findFunctionOutputCompClause,
  isPackageClassLoc,
} from "./cst-lookup";
import { ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";
import { WasmExprVisitor } from "./expr-visitor";

export function et_isRealExpr(self: WasmExprVisitor, exprId: u32, depth: i32 = 0): boolean {
  if (depth > 32 || exprId >= self.dae.exprCount) return false;
  let kind = self.dae.getExprKind(exprId);
  if (kind == ExprKind.RealLiteral || kind == ExprKind.Der) return true;
  if (kind == ExprKind.Name) {
    let rawNameId = self.dae.getExprData1(exprId);
    let pool = self.dae.getStringPool();
    if (poolMatchesSimple(pool, rawNameId, "time")) return true;
    let nameId = self.resolveVarName(rawNameId);
    if (poolMatchesSimple(pool, nameId, "time")) return true;
    let v = self.dae.lookupVariableByName(nameId);
    if (v >= 0) return self.dae.getVarType(v as u32) == (VarType.Real as i32);
  }
  if (kind == ExprKind.Binary) {
    let op = self.dae.getExprData1(exprId) as u16;
    if (op == (BinOp.Div as u16) || op == (BinOp.ElemDiv as u16) ||
        op == (BinOp.Pow as u16) || op == (BinOp.ElemPow as u16)) return true;
    let left = self.dae.getExprLeft(exprId);
    let right = self.dae.getExprRight(exprId);
    return self.isRealExpr(left, depth + 1) || self.isRealExpr(right, depth + 1);
  }
  if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
    return self.isRealExpr(self.dae.getExprLeft(exprId), depth + 1);
  }
  if (kind == ExprKind.ArrayCtor) {
    let count = self.dae.getExprData1(exprId);
    if (count > 0) {
      return self.isRealExpr(getArrayCtorElement(self.dae, exprId, 0), depth + 1);
    }
  }
  if (kind == ExprKind.Comprehension) {
    return self.isRealExpr(self.dae.getExprLeft(exprId), depth + 1);
  }
  if (kind == ExprKind.Subscript) {
    return self.isRealArrayName(self.dae.getExprData1(exprId));
  }
  if (kind == ExprKind.IfElse) {
    return self.isRealExpr(self.dae.getExprLeft(exprId), depth + 1) || self.isRealExpr(self.dae.getExprRight(exprId), depth + 1);
  }
  if (kind == ExprKind.Call) {
    if (self.inferComplexTypeId(exprId, depth + 1) != 0) return false;
    let fnId = self.dae.getExprData1(exprId);
    let pool = self.dae.getStringPool();
    if (poolMatchesSimple(pool, fnId, "sin") || poolMatchesSimple(pool, fnId, "cos") ||
        poolMatchesSimple(pool, fnId, "tan") || poolMatchesSimple(pool, fnId, "asin") ||
        poolMatchesSimple(pool, fnId, "acos") || poolMatchesSimple(pool, fnId, "atan") ||
        poolMatchesSimple(pool, fnId, "atan2") || poolMatchesSimple(pool, fnId, "sinh") ||
        poolMatchesSimple(pool, fnId, "cosh") || poolMatchesSimple(pool, fnId, "tanh") ||
        poolMatchesSimple(pool, fnId, "exp") || poolMatchesSimple(pool, fnId, "log") ||
        poolMatchesSimple(pool, fnId, "log10") || poolMatchesSimple(pool, fnId, "sqrt") ||
        poolMatchesSimple(pool, fnId, "zeros") || poolMatchesSimple(pool, fnId, "/*Real*/") ||
        poolMatchesSimple(pool, fnId, "Real") || poolMatchesSimple(pool, fnId, "delay") ||
        poolMatchesSimple(pool, fnId, "semiLinear")) {
      return true;
    }
    if (poolMatchesSimple(pool, fnId, "smooth")) {
      if (self.dae.getExprRight(exprId) >= 2) {
        return self.isRealExpr(self.dae.getExprLeft(exprId + 1), depth + 1);
      }
      return false;
    }
    if (poolMatchesSimple(pool, fnId, "previous") || poolMatchesSimple(pool, fnId, "hold") ||
        poolMatchesSimple(pool, fnId, "noEvent") || poolMatchesSimple(pool, fnId, "noClock") ||
        poolMatchesSimple(pool, fnId, "sample") || poolMatchesSimple(pool, fnId, "homotopy") ||
        poolMatchesSimple(pool, fnId, "subSample") || poolMatchesSimple(pool, fnId, "superSample") ||
        poolMatchesSimple(pool, fnId, "shiftSample") || poolMatchesSimple(pool, fnId, "backSample")) {
      if (self.dae.getExprRight(exprId) > 0) {
        return self.isRealExpr(self.dae.getExprLeft(exprId), depth + 1);
      }
      return false;
    }
    if (poolMatchesSimple(pool, fnId, "abs") || poolMatchesSimple(pool, fnId, "min") ||
        poolMatchesSimple(pool, fnId, "max") || poolMatchesSimple(pool, fnId, "div") ||
        poolMatchesSimple(pool, fnId, "mod") || poolMatchesSimple(pool, fnId, "rem") ||
        poolMatchesSimple(pool, fnId, "pre")) {
      let argCount = self.dae.getExprRight(exprId);
      if (argCount > 0) {
        if (self.isRealExpr(self.dae.getExprLeft(exprId), depth + 1)) return true;
        for (let i: u32 = 1; i < argCount; i++) {
          if (self.isRealExpr(self.dae.getExprLeft(exprId + i), depth + 1)) return true;
        }
        return false;
      }
    }
    if (poolMatchesSimple(pool, fnId, "integer") || poolMatchesSimple(pool, fnId, "Integer") ||
        poolMatchesSimple(pool, fnId, "sign") || poolMatchesSimple(pool, fnId, "size") ||
        poolMatchesSimple(pool, fnId, "ndims") || poolMatchesSimple(pool, fnId, "cardinality") ||
        poolMatchesSimple(pool, fnId, "edge") || poolMatchesSimple(pool, fnId, "change") ||
        poolMatchesSimple(pool, fnId, "initial") || poolMatchesSimple(pool, fnId, "terminal") ||
        poolMatchesSimple(pool, fnId, "String") || poolMatchesSimple(pool, fnId, "Boolean") ||
        poolMatchesSimple(pool, fnId, "assert") || poolMatchesSimple(pool, fnId, "reinit") ||
        poolMatchesSimple(pool, fnId, "terminate") || poolMatchesSimple(pool, fnId, "fill") ||
        poolMatchesSimple(pool, fnId, "ones") || poolMatchesSimple(pool, fnId, "cat") ||
        poolMatchesSimple(pool, fnId, "sum") || poolMatchesSimple(pool, fnId, "product") ||
        poolMatchesSimple(pool, fnId, "transpose") || poolMatchesSimple(pool, fnId, "cross") ||
        poolMatchesSimple(pool, fnId, "skew") || poolMatchesSimple(pool, fnId, "identity") ||
        poolMatchesSimple(pool, fnId, "diagonal") || poolMatchesSimple(pool, fnId, "linspace") ||
        poolMatchesSimple(pool, fnId, "vector") || poolMatchesSimple(pool, fnId, "matrix") ||
        poolMatchesSimple(pool, fnId, "scalar") || poolMatchesSimple(pool, fnId, "inStream") ||
        poolMatchesSimple(pool, fnId, "actualStream") ||
        poolMatchesSimple(pool, fnId, "spatialDistribution")) {
      return false;
    }
    if (self.flattenerPtr != 0) {
      let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
      let fnLoc = fl.findClassLoc(fl.currentClassLoc, fnId, pool);
      if (locIsNull(fnLoc)) fnLoc = fl.findClassLoc(fl.rootProgramLoc, fnId, pool);
      if (!locIsNull(fnLoc)) {
        let outClause = findFunctionOutputCompClause(fnLoc);
        if (!locIsNull(outClause)) {
          let ts = locFindDescendant(outClause, SyntaxType.TYPE_SPECIFIER);
          if (!locIsNull(ts) && locMatches(ts, "Real")) return true;
        }
      }
    }
  }
  return false;
}

/** True when `nameExprId` is a Name whose scalar or first array element is Real-typed. */
export function et_isRealArrayName(self: WasmExprVisitor, nameExprId: u32): boolean {
  if (nameExprId >= self.dae.exprCount) return false;
  if (self.dae.getExprKind(nameExprId) != ExprKind.Name) return false;
  let pool = self.dae.getStringPool();
  let nameId = self.resolveVarName(self.dae.getExprData1(nameExprId));
  let v = self.dae.lookupVariableByName(nameId);
  if (v < 0) v = self.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, 1));
  if (v < 0) v = self.dae.lookupVariableByName(concatArrayIndex2D(pool, nameId, 1, 1));
  if (v < 0) return false;
  return self.dae.getVarType(v as u32) == (VarType.Real as i32);
}

/** Subscript expressions that the scalar-element path can evaluate on its own. */
export function et_isConstIndexExpr(self: WasmExprVisitor, exprId: u32): boolean {
  if (exprId >= self.dae.exprCount) return false;
  let k = self.dae.getExprKind(exprId);
  if (k == ExprKind.IntLiteral || k == ExprKind.Colon || k == ExprKind.BoolLiteral || k == ExprKind.EnumLiteral) {
    return true;
  }
  if (k == ExprKind.ArrayCtor) {
    let count = self.dae.getExprData1(exprId);
    for (let i: u32 = 0; i < count; i++) {
      if (!self.isConstIndexExpr(getArrayCtorElement(self.dae, exprId, i))) return false;
    }
    return true;
  }
  return false;
}

/**
 * Lowers `base[s1, ..., sn]` to an `ExprKind.Subscript` node when at least one
 * subscript is not a compile-time constant (e.g. a `for`-statement iterator).
 * Only a trailing subscript group is supported (`a.b[i]`, not `a[i].b`).
 * Returns 0xffffffff when the scalar-element path should handle the reference.
 */
export function et_tryLowerSymbolicRef(self: WasmExprVisitor, refLoc: u64, subLoc: u64, pool: ArenaStringPool): u32 {
  if (locOffset(subLoc) + locLen(subLoc) != locOffset(refLoc) + locLen(refLoc)) return 0xffffffff;
  let baseId = self.symbolicRefBaseName(refLoc, subLoc, pool, 0);
  if (baseId == 0 || baseId == 0xffffffff) return 0xffffffff;
  let prefixId = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
  let fullBaseId = prefixId != 0 ? pool.concatIds(prefixId, baseId) : baseId;
  fullBaseId = self.resolveVarName(fullBaseId);
  if (prefixId != 0 && !self.nameExistsAsVarOrArray(fullBaseId)) {
    let unprefixed = self.resolveVarName(baseId);
    if (self.nameExistsAsVarOrArray(unprefixed)) {
      fullBaseId = unprefixed;
    } else if (pool.hasDot(unprefixed) && self.flattenerPtr != 0) {
      let pkgId = pool.getParentPrefix(unprefixed);
      let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
      if (
        !locIsNull(fl.findClassLoc(fl.currentClassLoc, pkgId, pool)) ||
        !locIsNull(fl.findClassLoc(fl.rootProgramLoc, pkgId, pool)) ||
        pool.hasPrefix(unprefixed, internStaticString(pool, "Modelica")) ||
        pool.hasPrefix(unprefixed, internStaticString(pool, "ModelicaServices"))
      ) {
        fullBaseId = unprefixed;
      }
    }
  }

  let subStart = self.tempBuffer.length;
  self.collectSymbolicSubscripts(subLoc, fullBaseId, subStart);
  let subCount = self.tempBuffer.length - subStart;
  let symbolic = false;
  for (let i: u32 = 0; i < subCount; i++) {
    let sid = self.tempBuffer.get(subStart + i);
    if (sid == 0xffffffff) {
      self.tempBuffer.length = subStart;
      return 0xffffffff;
    }
    if (!self.isConstIndexExpr(sid)) symbolic = true;
  }
  if (subCount == 0) {
    self.tempBuffer.length = subStart;
    return 0xffffffff;
  }
  if (!self.nameExistsAsVarOrArray(fullBaseId) && self.flattenerPtr != 0) {
    let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
    let lookupNameId = baseId;
    let aliased = fl.resolveImportAlias(fl.currentClassLoc, lookupNameId, pool);
    if (aliased != 0) lookupNameId = aliased;
    let pkgLoc: u64 = 0;
    let constId: u32 = lookupNameId;
    if (pool.hasDot(lookupNameId)) {
      let pkgId = pool.getParentPrefix(lookupNameId);
      constId = getPathLastPart(pool, lookupNameId);
      pkgLoc = fl.findClassLoc(fl.currentClassLoc, pkgId, pool);
      if (locIsNull(pkgLoc)) pkgLoc = fl.findClassLoc(fl.rootProgramLoc, pkgId, pool);
    } else {
      let encPkg = fl.currentClassLoc;
      while (!locIsNull(encPkg)) {
        encPkg = findEnclosingClassDefinitionLoc(fl.rootProgramLoc, encPkg);
        if (!locIsNull(encPkg) && isPackageClassLoc(encPkg)) {
          if (!locIsNull(findConstantBindingLocInPackage(encPkg, constId, pool))) {
            pkgLoc = encPkg;
            break;
          }
        }
      }
    }
    if (!locIsNull(pkgLoc) && isPackageClassLoc(pkgLoc)) {
      let bindLoc = findConstantBindingLocInPackage(pkgLoc, constId, pool);
      if (!locIsNull(bindLoc)) {
        let prevClassLoc = fl.currentClassLoc;
        let prevScope = self.scopeStackPtr;
        let prevFlScope = fl.scopeStackPtr;
        fl.currentClassLoc = pkgLoc;
        self.scopeStackPtr = 0;
        fl.scopeStackPtr = 0;
        let constExprId = self.visitLoc(bindLoc);
        fl.currentClassLoc = prevClassLoc;
        self.scopeStackPtr = prevScope;
        fl.scopeStackPtr = prevFlScope;
        if (constExprId != 0xffffffff && self.dae.getExprKind(constExprId) == ExprKind.ArrayCtor) {
          if (getArrayCtorRank(self.dae, constExprId) == subCount + 1 && getArrayCtorCount(self.dae, constExprId) == 1) {
            constExprId = getArrayCtorElement(self.dae, constExprId, 0);
          }
          let remStart: u32 = 0;
          while (remStart < subCount && constExprId != 0xffffffff && self.dae.getExprKind(constExprId) == ExprKind.ArrayCtor) {
            let sId = self.tempBuffer.get(subStart + remStart);
            let sk = self.dae.getExprKind(sId);
            if (sk != ExprKind.IntLiteral && sk != ExprKind.EnumLiteral) break;
            let idx = self.dae.getExprData1(sId) as i32;
            let cnt = getArrayCtorCount(self.dae, constExprId) as i32;
            if (idx < 1 || idx > cnt) break;
            constExprId = getArrayCtorElement(self.dae, constExprId, (idx - 1) as u32);
            remStart++;
          }
          if (constExprId != 0xffffffff) {
            if (remStart == subCount) {
              self.tempBuffer.length = subStart;
              return constExprId;
            }
            if (symbolic) {
              let firstPkg = self.dae.addExpression(ExprKind.Subscript, constExprId, self.tempBuffer.get(subStart + remStart), subCount - remStart);
              for (let i: u32 = remStart + 1; i < subCount; i++) {
                self.dae.addExpression(ExprKind.Tuple, 0, self.tempBuffer.get(subStart + i), 0);
              }
              self.tempBuffer.length = subStart;
              return firstPkg;
            }
          }
        }
      }
    }
  }
  if (!symbolic) {
    self.tempBuffer.length = subStart;
    return 0xffffffff;
  }
  let baseExpr = self.dae.addExpression(ExprKind.Name, fullBaseId);
  let first = self.dae.addExpression(ExprKind.Subscript, baseExpr, self.tempBuffer.get(subStart), subCount);
  for (let i: u32 = 1; i < subCount; i++) {
    self.dae.addExpression(ExprKind.Tuple, 0, self.tempBuffer.get(subStart + i), 0);
  }
  self.tempBuffer.length = subStart;
  return first;
}

/**
 * Dotted name of `refLoc` excluding its trailing subscript group `targetSubLoc`.
 * Returns 0xffffffff when another (non-trailing) subscript group is present.
 */
export function et_symbolicRefBaseName(self: WasmExprVisitor, nodeLoc: u64, targetSubLoc: u64, pool: ArenaStringPool, acc: u32): u32 {
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let ct = locType(ch);
    if (ct == SyntaxType.ARRAY_SUBSCRIPTS) {
      if (ch != targetSubLoc && locLen(ch) > 0) return 0xffffffff;
    } else if (ct == SyntaxType.IDENTIFIER || ct == SyntaxType.TOKEN_IDENTIFIER_ALT) {
      let partId = locIntern(pool, ch);
      acc = acc == 0 ? partId : pool.concatIds(acc, partId);
    } else if (locChildCount(ch) > 0) {
      acc = self.symbolicRefBaseName(ch, targetSubLoc, pool, acc);
      if (acc == 0xffffffff) return acc;
    }
    ch = locNextSibling(ch);
  }
  return acc;
}

export function et_nameExistsAsVarOrArray(self: WasmExprVisitor, nameId: u32): boolean {
  if (self.dae.lookupVariableByName(nameId) >= 0) return true;
  if (self.flattenerPtr != 0 && changetype<ModelicaFlattener>(self.flattenerPtr).hasArrayShape(nameId)) return true;
  let pool = self.dae.getStringPool();
  if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, 1)) >= 0) return true;
  return self.dae.lookupVariableByName(concatArrayIndex2D(pool, nameId, 1, 1)) >= 0;
}

export function et_exprContainsDer(self: WasmExprVisitor, eid: u32, depth: i32 = 0): boolean {
  if (eid >= self.dae.exprCount || depth > 24) return false;
  let k = self.dae.getExprKind(eid);
  let pool = self.dae.getStringPool();
  if (k == ExprKind.Der) return true;
  if (k == ExprKind.Call) {
    if (poolMatchesSimple(pool, self.dae.getExprData1(eid), "der")) return true;
    let argc = self.dae.getExprRight(eid);
    for (let i: u32 = 0; i < argc; i++) {
      if (self.exprContainsDer(self.dae.getCallArgExprId(eid, i), depth + 1)) return true;
    }
    return false;
  }
  if (k == ExprKind.Unary || k == ExprKind.Negate || k == ExprKind.Pre) {
    return self.exprContainsDer(k == ExprKind.Pre ? self.dae.getExprData1(eid) : self.dae.getExprLeft(eid), depth + 1);
  }
  if (k == ExprKind.Binary || k == ExprKind.IfElse) {
    if (k == ExprKind.IfElse && self.exprContainsDer(self.dae.getExprData1(eid), depth + 1)) return true;
    return self.exprContainsDer(self.dae.getExprLeft(eid), depth + 1) ||
      self.exprContainsDer(self.dae.getExprRight(eid), depth + 1);
  }
  if (k == ExprKind.ArrayCtor) {
    let cnt = getArrayCtorCount(self.dae, eid);
    for (let i: u32 = 0; i < cnt; i++) {
      if (self.exprContainsDer(getArrayCtorElement(self.dae, eid, i), depth + 1)) return true;
    }
    return false;
  }
  if (k == ExprKind.Subscript) {
    if (self.exprContainsDer(self.dae.getExprData1(eid), depth + 1)) return true;
    let sc = self.dae.getExprRight(eid);
    for (let i: u32 = 0; i < sc; i++) {
      let si = i == 0 ? self.dae.getExprLeft(eid) : self.dae.getExprLeft(eid + i);
      if (self.exprContainsDer(si, depth + 1)) return true;
    }
    return false;
  }
  return false;
}

export function et_lookupVarIdxFlexible(self: WasmExprVisitor, nameId: u32): i32 {
  let resolved = self.resolveVarName(nameId);
  let v = self.dae.lookupVariableByName(resolved);
  if (v >= 0) return v;
  v = self.dae.lookupVariableByName(nameId);
  if (v >= 0) return v;
  if (self.scopeStackPtr != 0) {
    let pfx = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
    if (pfx != 0) {
      let pool = self.dae.getStringPool();
      v = self.dae.lookupVariableByName(self.resolveVarName(pool.concatIds(pfx, nameId)));
    }
  }
  return v;
}

export function et_tryResolveConstEnumExpr(self: WasmExprVisitor, sid: u32): u32 {
  if (sid >= self.dae.exprCount || self.dae.getExprKind(sid) != ExprKind.Name) return 0xffffffff;
  let curV = self.lookupVarIdxFlexible(self.dae.getExprData1(sid));
  let resolvedEnum: u32 = 0xffffffff;
  for (let hops: i32 = 0; hops < 6 && curV >= 0; hops++) {
    let va = VarAccessor.at(self.dae.getVarData(), curV as u32);
    if (va.varType != VarType.Enumeration) break;
    if (va.variability != Variability.Constant && va.variability != Variability.Parameter) break;
    let bExpr = self.dae.getVarAttrExpr(curV as u32, VarAttrKind.Binding as u32);
    if (bExpr == 0xffffffff || bExpr >= self.dae.exprCount) break;
    let bk = self.dae.getExprKind(bExpr);
    if (bk == ExprKind.EnumLiteral) {
      resolvedEnum = bExpr;
      break;
    }
    if (bk == ExprKind.Name) {
      let nextV = self.lookupVarIdxFlexible(self.dae.getExprData1(bExpr));
      if (nextV < 0 || nextV == curV) break;
      curV = nextV;
      continue;
    }
    break;
  }
  if (resolvedEnum != 0xffffffff && isOmcNewInst()) {
    let markV = self.lookupVarIdxFlexible(self.dae.getExprData1(sid));
    for (let hops: i32 = 0; hops < 6 && markV >= 0; hops++) {
      let va = VarAccessor.at(self.dae.getVarData(), markV as u32);
      if (va.variability == Variability.Parameter) {
        va.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
      }
      let bExpr = self.dae.getVarAttrExpr(markV as u32, VarAttrKind.Binding as u32);
      if (bExpr == 0xffffffff || bExpr >= self.dae.exprCount || self.dae.getExprKind(bExpr) != ExprKind.Name) break;
      let nextV = self.lookupVarIdxFlexible(self.dae.getExprData1(bExpr));
      if (nextV < 0 || nextV == markV) break;
      markV = nextV;
    }
  }
  return resolvedEnum;
}

export function et_collectSymbolicSubscripts(self: WasmExprVisitor, nodeLoc: u64, baseNameId: u32, subStart: u32): void {
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    if (locType(ch) == SyntaxType.SUBSCRIPT) {
      let onlyCh = locFirstNonEmptyChild(ch);
      if (locMatches(ch, ":") || (!locIsNull(onlyCh) && locMatches(onlyCh, ":") && locIsNull(locNextNonEmptySibling(onlyCh)))) {
        self.tempBuffer.push(self.dae.addExpression(ExprKind.Colon, 0, 0xffffffff, 0xffffffff));
      } else {
        let dimIdx = self.tempBuffer.length - subStart + 1;
        let prevEnd = self.currentDimEnd;
        self.currentDimEnd = self.getArrayShapeDim(baseNameId, dimIdx) as i32;
        let sid = self.visitLoc(ch);
        self.currentDimEnd = prevEnd;
        if (!self.isConstIndexExpr(sid)) {
          let enumSid = self.tryResolveConstEnumExpr(sid);
          if (enumSid != 0xffffffff) {
            sid = enumSid;
          } else {
            let cVal = self.evalConstIntArg(sid);
            if (cVal > 0) sid = self.dae.addIntLiteral(cVal);
          }
        }
        self.tempBuffer.push(sid);
      }
    } else if (locChildCount(ch) > 0) {
      self.collectSymbolicSubscripts(ch, baseNameId, subStart);
    }
    ch = locNextSibling(ch);
  }
}

export function et_castToReal(self: WasmExprVisitor, exprId: u32): u32 {
  if (exprId >= self.dae.exprCount) return exprId;
  let kind = self.dae.getExprKind(exprId);
  if (kind == ExprKind.IntLiteral) {
    let val = self.dae.getExprData1(exprId) as i32;
    return self.dae.addRealLiteral(val as f64);
  }
  if (kind == ExprKind.ArrayCtor) {
    let count = self.dae.getExprData1(exprId);
    if (count == 0) return exprId;
    let start = self.tempBuffer.length;
    for (let i: u32 = 0; i < count; i++) {
      self.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < count; i++) {
      self.tempBuffer.set(start + i, self.castToReal(getArrayCtorElement(self.dae, exprId, i)));
    }
    let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, start, count);
    self.tempBuffer.length = start;
    return res;
  }
  if (kind == ExprKind.IfElse) {
    let cond = self.dae.getExprData1(exprId);
    let thenExpr = self.castToReal(self.dae.getExprLeft(exprId));
    let elseExpr = self.castToReal(self.dae.getExprRight(exprId));
    return self.dae.addIfElse(cond, thenExpr, elseExpr);
  }
  return exprId;
}

export function et_isIntExpr(self: WasmExprVisitor, exprId: u32): boolean {
  if (exprId >= self.dae.exprCount) return false;
  let kind = self.dae.getExprKind(exprId);
  if (kind == ExprKind.IntLiteral) return true;
  if (kind == ExprKind.Name) {
    let rawNameId = self.dae.getExprData1(exprId);
    let nameId = self.resolveVarName(rawNameId);
    let v = self.dae.lookupVariableByName(nameId);
    if (v >= 0) return self.dae.getVarType(v as u32) == (VarType.Integer as i32);
    let lv = self.getLoopVar(rawNameId);
    if (lv != 0xffffffff && self.dae.getExprKind(lv) == ExprKind.Name) return true;
    return false;
  }
  if (kind == ExprKind.Call) {
    let fnNameId = self.dae.getExprData1(exprId);
    let pool = self.dae.getStringPool();
    if (
      poolMatchesSimple(pool, fnNameId, "integer") ||
      poolMatchesSimple(pool, fnNameId, "Integer") ||
      poolMatchesSimple(pool, fnNameId, "sign") ||
      poolMatchesSimple(pool, fnNameId, "size") ||
      poolMatchesSimple(pool, fnNameId, "ndims") ||
      poolMatchesSimple(pool, fnNameId, "cardinality") ||
      poolMatchesSimple(pool, fnNameId, "div")
    ) {
      return true;
    }
    if (poolMatchesSimple(pool, fnNameId, "noEvent") && self.dae.getExprRight(exprId) == 1) {
      let a0 = self.dae.getExprLeft(exprId);
      return a0 != 0xffffffff && self.isIntExpr(a0);
    }
    if (
      poolMatchesSimple(pool, fnNameId, "pre") ||
      poolMatchesSimple(pool, fnNameId, "previous") ||
      poolMatchesSimple(pool, fnNameId, "hold") ||
      poolMatchesSimple(pool, fnNameId, "noClock") ||
      poolMatchesSimple(pool, fnNameId, "sample") ||
      poolMatchesSimple(pool, fnNameId, "subSample") ||
      poolMatchesSimple(pool, fnNameId, "superSample") ||
      poolMatchesSimple(pool, fnNameId, "shiftSample") ||
      poolMatchesSimple(pool, fnNameId, "backSample")
    ) {
      let a0 = self.dae.getExprLeft(exprId);
      return a0 != 0xffffffff && self.isIntExpr(a0);
    }
    if (self.flattenerPtr != 0) {
      let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
      let fnLoc = fl.findClassLoc(fl.currentClassLoc, fnNameId, pool);
      if (locIsNull(fnLoc)) fnLoc = fl.findClassLoc(fl.rootProgramLoc, fnNameId, pool);
      if (!locIsNull(fnLoc)) {
        let outClause = findFunctionOutputCompClause(fnLoc);
        if (!locIsNull(outClause)) {
          let ts = locFindDescendant(outClause, SyntaxType.TYPE_SPECIFIER);
          if (!locIsNull(ts) && locMatches(ts, "Integer")) return true;
        }
      }
    }
    return false;
  }
  if (kind == ExprKind.Unary || kind == ExprKind.Negate || kind == ExprKind.Pre) {
    return self.isIntExpr(self.dae.getExprLeft(exprId));
  }
  if (kind == ExprKind.Binary) {
    let op = self.dae.getExprData1(exprId) as u16;
    if (op == (BinOp.Add as u16) || op == (BinOp.Sub as u16) || op == (BinOp.Mul as u16) ||
        op == (BinOp.ElemAdd as u16) || op == (BinOp.ElemSub as u16) || op == (BinOp.ElemMul as u16)) {
      return self.isIntExpr(self.dae.getExprLeft(exprId)) && self.isIntExpr(self.dae.getExprRight(exprId));
    }
    return false;
  }
  if (kind == ExprKind.IfElse) {
    return self.isIntExpr(self.dae.getExprLeft(exprId)) && self.isIntExpr(self.dae.getExprRight(exprId));
  }
  return false;
}

export function et_wrapRealCast(self: WasmExprVisitor, exprId: u32): u32 {
  if (exprId >= self.dae.exprCount || self.isRealExpr(exprId)) return exprId;
  if (self.dae.getExprKind(exprId) == ExprKind.ArrayCtor) {
    let count = self.dae.getExprData1(exprId);
    if (count == 0) return exprId;
    let start = self.tempBuffer.length;
    for (let i: u32 = 0; i < count; i++) self.tempBuffer.push(0);
    let anyChanged = false;
    for (let i: u32 = 0; i < count; i++) {
      let origElem = getArrayCtorElement(self.dae, exprId, i);
      let wrappedElem = self.wrapRealCast(origElem);
      if (wrappedElem != origElem) anyChanged = true;
      self.tempBuffer.set(start + i, wrappedElem);
    }
    if (!anyChanged) {
      self.tempBuffer.length = start;
      return exprId;
    }
    let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, start, count);
    self.tempBuffer.length = start;
    return res;
  }
  let castExpr = self.castToReal(exprId);
  if (castExpr != exprId) return castExpr;
  if (self.isIntExpr(exprId)) {
    let castId = internStaticString(self.dae.getStringPool(), "/*Real*/");
    return self.dae.addExpression(ExprKind.Call, castId, exprId, 1);
  }
  return exprId;
}

export function et_castToInt(self: WasmExprVisitor, exprId: u32): u32 {
  if (exprId >= self.dae.exprCount) return exprId;
  let kind = self.dae.getExprKind(exprId);
  if (kind == ExprKind.RealLiteral) {
    let val = self.dae.getExprRealValue(exprId);
    if (Math.floor(val) == val) {
      return self.dae.addIntLiteral(val as i32);
    }
    return exprId;
  }
  if (kind == ExprKind.ArrayCtor) {
    let count = self.dae.getExprData1(exprId);
    if (count == 0) return exprId;
    let start = self.tempBuffer.length;
    for (let i: u32 = 0; i < count; i++) {
      self.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < count; i++) {
      self.tempBuffer.set(start + i, self.castToInt(getArrayCtorElement(self.dae, exprId, i)));
    }
    let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, start, count);
    self.tempBuffer.length = start;
    return res;
  }
  if (kind == ExprKind.IfElse) {
    let cond = self.dae.getExprData1(exprId);
    let thenExpr = self.castToInt(self.dae.getExprLeft(exprId));
    let elseExpr = self.castToInt(self.dae.getExprRight(exprId));
    return self.dae.addIfElse(cond, thenExpr, elseExpr);
  }
  return exprId;
}

export function et_tryEvalConstInt(self: WasmExprVisitor, exprId: u32, depth: i32 = 0): i64 {
  if (exprId >= self.dae.exprCount || depth > 20) return 0x7fffffffffffffff;
  let k = self.dae.getExprKind(exprId);
  if (k == ExprKind.IntLiteral) {
    return (self.dae.getExprData1(exprId) as i32) as i64;
  }
  if (k == ExprKind.Name) {
    let rawNameId = self.dae.getExprData1(exprId);
    if (self.scopeStackPtr != 0) {
      let modVal = changetype<ScopeStack>(self.scopeStackPtr).lookup(rawNameId);
      if (modVal != 0xffffffff && modVal != exprId) {
        let mVal = self.tryEvalConstInt(modVal, depth + 1);
        if (mVal != 0x7fffffffffffffff) return mVal;
      }
    }
    let nameId = self.resolveVarName(rawNameId);
    let vIdx = self.dae.lookupVariableByName(nameId);
    if (vIdx >= 0) {
      let va = VarAccessor.at(self.dae.getVarData(), vIdx as u32);
      let vVar = va.variability;
      if ((vVar == Variability.Parameter || vVar == Variability.Constant) && va.varType == (VarType.Integer as i32)) {
        let bExpr = self.dae.getVarAttrExpr(vIdx as u32, VarAttrKind.Binding as u32);
        if (bExpr != 0xffffffff) {
          let bVal = self.tryEvalConstInt(bExpr, depth + 1);
          if (bVal != 0x7fffffffffffffff) return bVal;
          if (self.flattenerPtr != 0) {
            let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
            if (fl.evalConstScalar(bExpr, depth + 1, false, false, false, true)) {
              let sv = fl.scalarOutVal;
              if (isFinite<f64>(sv) && sv >= -2147483648.0 && sv <= 2147483647.0) {
                return Math.floor(sv + (sv >= 0.0 ? 1e-9 : -1e-9)) as i64;
              }
            }
          }
          return 0x7fffffffffffffff;
        }
        return (va.startValue as i32) as i64;
      }
    }
    if (self.flattenerPtr != 0) {
      let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
      if (fl.evalConstScalar(exprId, depth + 1)) {
        let sv = fl.scalarOutVal;
        if (isFinite<f64>(sv) && sv >= -2147483648.0 && sv <= 2147483647.0) {
          return Math.floor(sv + (sv >= 0.0 ? 1e-9 : -1e-9)) as i64;
        }
      }
    }
    return 0x7fffffffffffffff;
  }
  if (k == ExprKind.Negate) {
    let v = self.tryEvalConstInt(self.dae.getExprLeft(exprId), depth + 1);
    return v != 0x7fffffffffffffff ? -v : 0x7fffffffffffffff;
  }
  if (k == ExprKind.Unary) {
    let op = self.dae.getExprData1(exprId) as u16;
    if (op == (UnaryOp.Negate as u16)) {
      let v = self.tryEvalConstInt(self.dae.getExprLeft(exprId), depth + 1);
      return v != 0x7fffffffffffffff ? -v : 0x7fffffffffffffff;
    }
    return 0x7fffffffffffffff;
  }
  if (k == ExprKind.Binary) {
    let op = self.dae.getExprData1(exprId) as u16;
    if (op == (BinOp.Add as u16) || op == (BinOp.Sub as u16) || op == (BinOp.Mul as u16)) {
      let v0 = self.tryEvalConstInt(self.dae.getExprLeft(exprId), depth + 1);
      let v1 = self.tryEvalConstInt(self.dae.getExprRight(exprId), depth + 1);
      if (v0 != 0x7fffffffffffffff && v1 != 0x7fffffffffffffff) {
        if (op == (BinOp.Add as u16)) return v0 + v1;
        if (op == (BinOp.Sub as u16)) return v0 - v1;
        return v0 * v1;
      }
    }
    return 0x7fffffffffffffff;
  }
  if (k == ExprKind.Call) {
    let pool = self.dae.getStringPool();
    let fnId = self.dae.getExprData1(exprId);
    let argCount = self.dae.getExprRight(exprId);
    if (argCount == 2 && (poolMatchesSimple(pool, fnId, "min") || poolMatchesSimple(pool, fnId, "max"))) {
      let v0 = self.tryEvalConstInt(self.dae.getCallArgExprId(exprId, 0), depth + 1);
      let v1 = self.tryEvalConstInt(self.dae.getCallArgExprId(exprId, 1), depth + 1);
      if (v0 != 0x7fffffffffffffff && v1 != 0x7fffffffffffffff) {
        return poolMatchesSimple(pool, fnId, "min") ? (v0 < v1 ? v0 : v1) : (v0 > v1 ? v0 : v1);
      }
    }
  }
  if (self.flattenerPtr != 0) {
    let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
    if (fl.evalConstScalar(exprId, depth + 1)) {
      let sv = fl.scalarOutVal;
      if (isFinite<f64>(sv) && sv >= -2147483648.0 && sv <= 2147483647.0) {
        return Math.floor(sv + (sv >= 0.0 ? 1e-9 : -1e-9)) as i64;
      }
    }
  }
  return 0x7fffffffffffffff;
}

export function et_evalConstIntArg(self: WasmExprVisitor, exprId: u32): i32 {
  let v = self.tryEvalConstInt(exprId, 0);
  if (v == 0x7fffffffffffffff || v < 0) return -1;
  return v as i32;
}

export function et_areExprsEqual(self: WasmExprVisitor, id1: u32, id2: u32): boolean {
  if (id1 == id2) return true;
  if (id1 >= self.dae.exprCount || id2 >= self.dae.exprCount) return false;
  let k1 = self.dae.getExprKind(id1);
  let k2 = self.dae.getExprKind(id2);
  if (k1 != k2) {
    if ((k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral) &&
        (k2 == ExprKind.RealLiteral || k2 == ExprKind.IntLiteral)) {
      let v1 = k1 == ExprKind.RealLiteral ? self.dae.getExprRealValue(id1) : ((self.dae.getExprData1(id1) as i32) as f64);
      let v2 = k2 == ExprKind.RealLiteral ? self.dae.getExprRealValue(id2) : ((self.dae.getExprData1(id2) as i32) as f64);
      return v1 == v2;
    }
    return false;
  }
  if (k1 == ExprKind.IntLiteral || k1 == ExprKind.BoolLiteral) {
    return self.dae.getExprData1(id1) == self.dae.getExprData1(id2);
  }
  if (k1 == ExprKind.RealLiteral) {
    return self.dae.getExprRealValue(id1) == self.dae.getExprRealValue(id2);
  }
  if (k1 == ExprKind.Name || k1 == ExprKind.StringLiteral) {
    return self.dae.getExprData1(id1) == self.dae.getExprData1(id2);
  }
  if (k1 == ExprKind.Unary || k1 == ExprKind.Negate || k1 == ExprKind.Der || k1 == ExprKind.Pre) {
    return self.dae.getExprData1(id1) == self.dae.getExprData1(id2) &&
      self.areExprsEqual(self.dae.getExprLeft(id1), self.dae.getExprLeft(id2));
  }
  if (k1 == ExprKind.Binary) {
    let op1 = self.dae.getExprData1(id1);
    let op2 = self.dae.getExprData1(id2);
    if (op1 != op2) return false;
    let l1 = self.dae.getExprLeft(id1);
    let r1 = self.dae.getExprRight(id1);
    let l2 = self.dae.getExprLeft(id2);
    let r2 = self.dae.getExprRight(id2);
    if (self.areExprsEqual(l1, l2) && self.areExprsEqual(r1, r2)) return true;
    if (op1 == (BinOp.Add as u32) || op1 == (BinOp.Mul as u32) ||
        op1 == (BinOp.ElemAdd as u32) || op1 == (BinOp.ElemMul as u32)) {
      return self.areExprsEqual(l1, r2) && self.areExprsEqual(r1, l2);
    }
    return false;
  }
  if (k1 == ExprKind.Call) {
    if (self.dae.getExprData1(id1) != self.dae.getExprData1(id2)) return false;
    let cnt1 = self.dae.getExprRight(id1);
    let cnt2 = self.dae.getExprRight(id2);
    if (cnt1 != cnt2) return false;
    for (let i: u32 = 0; i < cnt1; i++) {
      let a1 = i == 0 ? self.dae.getExprLeft(id1) : self.dae.getExprLeft(id1 + i);
      let a2 = i == 0 ? self.dae.getExprLeft(id2) : self.dae.getExprLeft(id2 + i);
      if (!self.areExprsEqual(a1, a2)) return false;
    }
    return true;
  }
  return false;
}

export function et_isComplexTypeIdInPool(self: WasmExprVisitor, typeId: u32): boolean {
  if (typeId == 0 || self.flattenerPtr == 0) return false;
  return changetype<ModelicaFlattener>(self.flattenerPtr).isComplexTypeId(typeId);
}

export function et_inferComplexTypeId(self: WasmExprVisitor, exprId: u32, depth: i32 = 0): u32 {
  if (depth > 16 || exprId >= self.dae.exprCount || self.flattenerPtr == 0) return 0;
  let flattener = changetype<ModelicaFlattener>(self.flattenerPtr);
  let pool = self.dae.getStringPool();
  let kind = self.dae.getExprKind(exprId);
  if (kind == ExprKind.Name) {
    let rawId = self.dae.getExprData1(exprId);
    let nameId = self.resolveVarName(rawId);
    if (flattener.componentTypesPtr != 0) {
      if (flattener.componentTypes.has(nameId)) {
        let tid = flattener.componentTypes.get(nameId) as u32;
        if (flattener.isComplexTypeId(tid)) return tid;
      }
      if (flattener.componentTypes.has(rawId)) {
        let tid = flattener.componentTypes.get(rawId) as u32;
        if (flattener.isComplexTypeId(tid)) return tid;
      }
      let baseId = stripTrailingSubscriptsId(pool, nameId);
      if (baseId != nameId && flattener.componentTypes.has(baseId)) {
        let tid = flattener.componentTypes.get(baseId) as u32;
        if (flattener.isComplexTypeId(tid)) return tid;
      }
    }
    if (!locIsNull(flattener.currentClassLoc)) {
      let cTid = flattener.resolveDottedComplexTypeId(flattener.currentClassLoc, rawId, pool);
      if (cTid != 0) return cTid;
      if (self.scopeStackPtr != 0) {
        let curPfx = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
        if (curPfx != 0) {
          let strippedRaw = stripPathPrefix(pool, rawId, curPfx);
          if (strippedRaw != 0) {
            cTid = flattener.resolveDottedComplexTypeId(flattener.currentClassLoc, strippedRaw, pool);
            if (cTid != 0) return cTid;
          }
          if (nameId != rawId) {
            let strippedName = stripPathPrefix(pool, nameId, curPfx);
            if (strippedName != 0) {
              cTid = flattener.resolveDottedComplexTypeId(flattener.currentClassLoc, strippedName, pool);
              if (cTid != 0) return cTid;
            }
          }
        }
      }
    }
    return 0;
  }
  if (kind == ExprKind.Subscript) {
    return self.inferComplexTypeId(self.dae.getExprData1(exprId), depth + 1);
  }
  if (kind == ExprKind.IfElse) {
    let tCT = self.inferComplexTypeId(self.dae.getExprLeft(exprId), depth + 1);
    if (tCT != 0) return tCT;
    return self.inferComplexTypeId(self.dae.getExprRight(exprId), depth + 1);
  }
  if (kind == ExprKind.Call) {
    let fnId = self.dae.getExprData1(exprId);
    if (
      poolMatchesSimple(pool, fnId, "Complex") ||
      poolMatchesSimple(pool, fnId, "fromReal") ||
      poolMatchesSimple(pool, fnId, "multiply") ||
      poolMatchesSimple(pool, fnId, "subtract") ||
      poolMatchesSimple(pool, fnId, "negate") ||
      poolMatchesSimple(pool, fnId, "integerPower") ||
      poolMatchesSimple(pool, fnId, "'+'") ||
      poolMatchesSimple(pool, fnId, "'-'") ||
      poolMatchesSimple(pool, fnId, "'*'") ||
      poolMatchesSimple(pool, fnId, "'/'") ||
      poolMatchesSimple(pool, fnId, "'^'") ||
      poolMatchesSimple(pool, fnId, "conj") ||
      poolMatchesSimple(pool, fnId, "fromPolar")
    ) {
      return internStaticString(pool, "Complex");
    }
    if ((poolMatchesSimple(pool, fnId, "exp") || poolMatchesSimple(pool, fnId, "sqrt")) && self.dae.getExprRight(exprId) >= 1) {
      let a0 = self.dae.getCallArgExprId(exprId, 0);
      if (self.inferComplexTypeId(a0, depth + 1) != 0) {
        return internStaticString(pool, "Complex");
      }
    }
  }
  return 0;
}

export function et_wrapComplexFromReal(self: WasmExprVisitor, exprId: u32): u32 {
  let pool = self.dae.getStringPool();
  let k = self.dae.getExprKind(exprId);
  let realVal = self.isRealExpr(exprId) ? exprId : self.castToReal(exprId);
  let zeroLit = self.dae.addRealLiteral(0.0);
  let fnId = (k == ExprKind.RealLiteral || k == ExprKind.IntLiteral)
    ? internStaticString(pool, "Complex")
    : internStaticString(pool, "Complex.'constructor'.fromReal");
  let callId = self.dae.addExpression(ExprKind.Call, fnId, realVal, 2);
  self.dae.addExpression(ExprKind.Tuple, 0, zeroLit, 0);
  return callId;
}

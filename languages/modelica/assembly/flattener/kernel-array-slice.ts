// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { ExprKind } from "../dae";
import { ArenaStringPool } from "../string_pool";
import { poolMatchesSimple, concatArrayIndex1D, concatArrayIndex2D } from "./strings";
import { getArrayCtorElement, getArrayCtorCount, addArrayCtorFromChunked } from "./arrays";
import { ModificationEnvironment } from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function ki_trySliceArrayExpr1D(self: ModelicaFlattener, exprId: u32, i: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
  if (exprId == 0xffffffff) return 0xffffffff;
  let ek = self.dae.getExprKind(exprId);
  if (ek == ExprKind.ArrayCtor) {
    let ctorCount = getArrayCtorCount(self.dae, exprId);
    if (i >= 1 && i <= ctorCount) {
      return getArrayCtorElement(self.dae, exprId, i - 1);
    }
    return 0xffffffff;
  }
  if (ek == ExprKind.Name) {
    let nId = self.dae.getExprData1(exprId);
    let targetId = nId;
    let d1 = self.getArrayShapeDim(targetId, 1);
    let d2 = self.getArrayShapeDim(targetId, 2);
    if (d1 == 0 && prefixPathId != 0 && !pool.hasDot(nId)) {
      let pId = pool.concatIds(prefixPathId, nId);
      d1 = self.getArrayShapeDim(pId, 1);
      d2 = self.getArrayShapeDim(pId, 2);
      if (d1 > 0) targetId = pId;
    }
    if (d1 == 0) {
      if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, targetId, 1, 1)) >= 0) {
        d1 = 1;
        d2 = 1;
        while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, targetId, 1, d2 + 1)) >= 0) d2++;
      } else if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, targetId, 1)) >= 0) {
        d1 = 1;
      } else if (prefixPathId != 0 && !pool.hasDot(nId)) {
        let pId = pool.concatIds(prefixPathId, nId);
        if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, pId, 1, 1)) >= 0) {
          targetId = pId;
          d1 = 1;
          d2 = 1;
          while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, pId, 1, d2 + 1)) >= 0) d2++;
        } else if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, pId, 1)) >= 0) {
          targetId = pId;
          d1 = 1;
        }
      }
    }
    if (d1 > 0) {
      if (d2 > 0) {
        let rowStart = self.tempBuffer.length;
        for (let j: u32 = 1; j <= d2; j++) {
          let elemNameId = concatArrayIndex2D(pool, targetId, i, j);
          self.tempBuffer.push(self.dae.addExpression(ExprKind.Name, elemNameId));
        }
        let rowCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, d2);
        self.tempBuffer.length = rowStart;
        return rowCtor;
      }
      let elemNameId = concatArrayIndex1D(pool, targetId, i);
      return self.dae.addExpression(ExprKind.Name, elemNameId);
    }
    return 0xffffffff;
  }
  if (ek == ExprKind.Unary) {
    let op = self.dae.getExprData1(exprId) as u16;
    let inner = self.dae.getExprLeft(exprId);
    let sliced = self.trySliceArrayExpr1D(inner, i, prefixPathId, pool);
    if (sliced != 0xffffffff) {
      return self.exprVisitor.lowerUnary(op, sliced);
    }
    return 0xffffffff;
  }
  if (ek == ExprKind.Binary) {
    let op = self.dae.getExprData1(exprId) as u16;
    let left = self.dae.getExprLeft(exprId);
    let right = self.dae.getExprRight(exprId);
    let sl = self.trySliceArrayExpr1D(left, i, prefixPathId, pool);
    let sr = self.trySliceArrayExpr1D(right, i, prefixPathId, pool);
    if (sl != 0xffffffff || sr != 0xffffffff) {
      return self.exprVisitor.lowerBinary(op, sl != 0xffffffff ? sl : left, sr != 0xffffffff ? sr : right);
    }
    return 0xffffffff;
  }
  if (ek == ExprKind.Call) {
    let fnNameId = self.dae.getExprData1(exprId);
    let argCount = self.dae.getExprRight(exprId);
    if (poolMatchesSimple(pool, fnNameId, "fill") && argCount == 2) {
      return self.dae.getCallArgExprId(exprId, 0);
    }
    if (poolMatchesSimple(pool, fnNameId, "zeros") && argCount == 1) {
      return self.dae.addIntLiteral(0);
    }
    if (poolMatchesSimple(pool, fnNameId, "ones") && argCount == 1) {
      return self.dae.addIntLiteral(1);
    }
    if (argCount >= 1 && (
        poolMatchesSimple(pool, fnNameId, "sin") || poolMatchesSimple(pool, fnNameId, "cos") ||
        poolMatchesSimple(pool, fnNameId, "tan") || poolMatchesSimple(pool, fnNameId, "asin") ||
        poolMatchesSimple(pool, fnNameId, "acos") || poolMatchesSimple(pool, fnNameId, "atan") ||
        poolMatchesSimple(pool, fnNameId, "atan2") || poolMatchesSimple(pool, fnNameId, "sinh") ||
        poolMatchesSimple(pool, fnNameId, "cosh") || poolMatchesSimple(pool, fnNameId, "tanh") ||
        poolMatchesSimple(pool, fnNameId, "exp") || poolMatchesSimple(pool, fnNameId, "log") ||
        poolMatchesSimple(pool, fnNameId, "log10") || poolMatchesSimple(pool, fnNameId, "sqrt") ||
        poolMatchesSimple(pool, fnNameId, "abs") || poolMatchesSimple(pool, fnNameId, "sign") ||
        poolMatchesSimple(pool, fnNameId, "floor") || poolMatchesSimple(pool, fnNameId, "ceil") ||
        poolMatchesSimple(pool, fnNameId, "div") || poolMatchesSimple(pool, fnNameId, "mod") ||
        poolMatchesSimple(pool, fnNameId, "rem"))) {
      let anySliced = false;
      let aStart = self.exprVisitor.tempBuffer.length;
      for (let a: u32 = 0; a < argCount; a++) {
        let argExpr = self.dae.getCallArgExprId(exprId, a);
        let sa = self.trySliceArrayExpr1D(argExpr, i, prefixPathId, pool);
        if (sa != 0xffffffff) {
          anySliced = true;
          self.exprVisitor.tempBuffer.push(sa);
        } else {
          self.exprVisitor.tempBuffer.push(argExpr);
        }
      }
      if (anySliced) {
        let callId = self.exprVisitor.lowerFunctionCall(fnNameId, aStart, argCount);
        self.exprVisitor.tempBuffer.length = aStart;
        return callId;
      }
      self.exprVisitor.tempBuffer.length = aStart;
    }
  }
  return 0xffffffff;
}

export function ki_trySliceArrayExpr2D(self: ModelicaFlattener, exprId: u32, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
  if (exprId == 0xffffffff) return 0xffffffff;
  let ek = self.dae.getExprKind(exprId);
  if (ek == ExprKind.ArrayCtor) {
    let rowCount = getArrayCtorCount(self.dae, exprId);
    if (i >= 1 && i <= rowCount) {
      let rowElem = getArrayCtorElement(self.dae, exprId, i - 1);
      if (rowElem != 0xffffffff && self.dae.getExprKind(rowElem) == ExprKind.ArrayCtor) {
        let colCount = getArrayCtorCount(self.dae, rowElem);
        if (j >= 1 && j <= colCount) {
          return getArrayCtorElement(self.dae, rowElem, j - 1);
        }
      } else if (dim2 == 1 && j == 1) {
        return rowElem;
      }
    }
    return 0xffffffff;
  }
  if (ek == ExprKind.Name) {
    let nId = self.dae.getExprData1(exprId);
    let targetId = nId;
    let d1 = self.getArrayShapeDim(targetId, 1);
    if (d1 == 0 && prefixPathId != 0 && !pool.hasDot(nId)) {
      let pId = pool.concatIds(prefixPathId, nId);
      d1 = self.getArrayShapeDim(pId, 1);
      if (d1 > 0) targetId = pId;
    }
    if (d1 == 0) {
      if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, targetId, 1, 1)) >= 0) {
        d1 = 1;
      } else if (prefixPathId != 0 && !pool.hasDot(nId)) {
        let pId = pool.concatIds(prefixPathId, nId);
        if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, pId, 1, 1)) >= 0) {
          targetId = pId;
          d1 = 1;
        }
      }
    }
    if (d1 > 0) {
      let elemNameId = concatArrayIndex2D(pool, targetId, i, j);
      return self.dae.addExpression(ExprKind.Name, elemNameId);
    }
    return 0xffffffff;
  }
  if (ek == ExprKind.Unary) {
    let op = self.dae.getExprData1(exprId) as u16;
    let inner = self.dae.getExprLeft(exprId);
    let sliced = self.trySliceArrayExpr2D(inner, i, j, dim2, prefixPathId, pool);
    if (sliced != 0xffffffff) {
      return self.exprVisitor.lowerUnary(op, sliced);
    }
    return 0xffffffff;
  }
  if (ek == ExprKind.Binary) {
    let op = self.dae.getExprData1(exprId) as u16;
    let left = self.dae.getExprLeft(exprId);
    let right = self.dae.getExprRight(exprId);
    let sl = self.trySliceArrayExpr2D(left, i, j, dim2, prefixPathId, pool);
    let sr = self.trySliceArrayExpr2D(right, i, j, dim2, prefixPathId, pool);
    if (sl != 0xffffffff || sr != 0xffffffff) {
      return self.exprVisitor.lowerBinary(op, sl != 0xffffffff ? sl : left, sr != 0xffffffff ? sr : right);
    }
    return 0xffffffff;
  }
  if (ek == ExprKind.Call) {
    let fnNameId = self.dae.getExprData1(exprId);
    let argCount = self.dae.getExprRight(exprId);
    if (poolMatchesSimple(pool, fnNameId, "fill") && argCount == 3) {
      return self.dae.getCallArgExprId(exprId, 0);
    }
    if (poolMatchesSimple(pool, fnNameId, "zeros") && argCount == 2) {
      return self.dae.addIntLiteral(0);
    }
    if (poolMatchesSimple(pool, fnNameId, "ones") && argCount == 2) {
      return self.dae.addIntLiteral(1);
    }
    if (argCount >= 1 && (
        poolMatchesSimple(pool, fnNameId, "sin") || poolMatchesSimple(pool, fnNameId, "cos") ||
        poolMatchesSimple(pool, fnNameId, "tan") || poolMatchesSimple(pool, fnNameId, "asin") ||
        poolMatchesSimple(pool, fnNameId, "acos") || poolMatchesSimple(pool, fnNameId, "atan") ||
        poolMatchesSimple(pool, fnNameId, "atan2") || poolMatchesSimple(pool, fnNameId, "sinh") ||
        poolMatchesSimple(pool, fnNameId, "cosh") || poolMatchesSimple(pool, fnNameId, "tanh") ||
        poolMatchesSimple(pool, fnNameId, "exp") || poolMatchesSimple(pool, fnNameId, "log") ||
        poolMatchesSimple(pool, fnNameId, "log10") || poolMatchesSimple(pool, fnNameId, "sqrt") ||
        poolMatchesSimple(pool, fnNameId, "abs") || poolMatchesSimple(pool, fnNameId, "sign") ||
        poolMatchesSimple(pool, fnNameId, "floor") || poolMatchesSimple(pool, fnNameId, "ceil") ||
        poolMatchesSimple(pool, fnNameId, "div") || poolMatchesSimple(pool, fnNameId, "mod") ||
        poolMatchesSimple(pool, fnNameId, "rem"))) {
      let anySliced = false;
      let aStart = self.exprVisitor.tempBuffer.length;
      for (let a: u32 = 0; a < argCount; a++) {
        let argExpr = self.dae.getCallArgExprId(exprId, a);
        let sa = self.trySliceArrayExpr2D(argExpr, i, j, dim2, prefixPathId, pool);
        if (sa != 0xffffffff) {
          anySliced = true;
          self.exprVisitor.tempBuffer.push(sa);
        } else {
          self.exprVisitor.tempBuffer.push(argExpr);
        }
      }
      if (anySliced) {
        let callId = self.exprVisitor.lowerFunctionCall(fnNameId, aStart, argCount);
        self.exprVisitor.tempBuffer.length = aStart;
        return callId;
      }
      self.exprVisitor.tempBuffer.length = aStart;
    }
  }
  return 0xffffffff;
}

export function ki_sliceEnvForArrayElem(self: ModelicaFlattener, subEnvPtr: u32, is2D: boolean, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
  if (subEnvPtr == 0) return 0;
  let subEnvObj = changetype<ModificationEnvironment>(subEnvPtr);
  let parentSliced = subEnvObj.parentEnvPtr != 0
    ? self.sliceEnvForArrayElem(subEnvObj.parentEnvPtr, is2D, i, j, dim2, prefixPathId, pool)
    : 0;
  let elemEnvPtr: u32 = parentSliced != subEnvObj.parentEnvPtr ? ModificationEnvironment.create(parentSliced) : 0;

  for (let m: u32 = 0; m < subEnvObj.count; m++) {
    let entry = subEnvObj.getEntry(m);
    let eKeyHash = entry.keyHash;
    let eValExprId = entry.valExprId;
    let eChildEnvPtr = entry.childEnvPtr;
    let eRedeclHash = entry.redeclareTypeHash;
    let eIsFinal = entry.isFinal;
    let eIsEach = entry.isEach;
    let eIsRedeclare = entry.isRedeclare;

    let boundVal = eValExprId;
    let boundEach = eIsEach;
    let changed = false;
    if (!eIsEach && eValExprId != 0xffffffff) {
      let sv = is2D
        ? self.trySliceArrayExpr2D(eValExprId, i, j, dim2, prefixPathId, pool)
        : self.trySliceArrayExpr1D(eValExprId, i, prefixPathId, pool);
      if (sv != 0xffffffff) {
        boundVal = sv;
        boundEach = false;
        changed = true;
      }
    }
    let boundChild = eChildEnvPtr;
    if (!eIsEach && eChildEnvPtr != 0) {
      let sc = self.sliceEnvForArrayElem(eChildEnvPtr, is2D, i, j, dim2, prefixPathId, pool);
      if (sc != eChildEnvPtr) {
        boundChild = sc;
        changed = true;
      }
    }

    if (changed && elemEnvPtr == 0) {
      elemEnvPtr = ModificationEnvironment.create(parentSliced);
      let elemEnvObj = changetype<ModificationEnvironment>(elemEnvPtr);
      for (let prev: u32 = 0; prev < m; prev++) {
        let pe = subEnvObj.getEntry(prev);
        if (pe.valExprId != 0xffffffff) {
          elemEnvObj.bind(pe.keyHash, pe.valExprId, pe.isFinal, pe.isEach);
        }
        if (pe.childEnvPtr != 0) {
          elemEnvObj.bindNested(pe.keyHash, pe.childEnvPtr, pe.isFinal, pe.isEach);
        }
        if (pe.isRedeclare) {
          elemEnvObj.bindRedeclare(pe.keyHash, pe.redeclareTypeHash, pe.valExprId, pe.isFinal, pe.isEach);
        }
      }
    }

    if (elemEnvPtr != 0) {
      let elemEnvObj = changetype<ModificationEnvironment>(elemEnvPtr);
      if (boundVal != 0xffffffff) {
        elemEnvObj.bind(eKeyHash, boundVal, eIsFinal, boundEach);
      }
      if (boundChild != 0) {
        elemEnvObj.bindNested(eKeyHash, boundChild, eIsFinal, eIsEach);
      }
      if (eIsRedeclare) {
        elemEnvObj.bindRedeclare(eKeyHash, eRedeclHash, boundVal, eIsFinal, boundEach);
      }
    }
  }

  return elemEnvPtr != 0 ? elemEnvPtr : subEnvPtr;
}

export function ki_sliceEnvForArrayElem1D(self: ModelicaFlattener, subEnvPtr: u32, i: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
  return self.sliceEnvForArrayElem(subEnvPtr, false, i, 1, 0, prefixPathId, pool);
}

export function ki_sliceEnvForArrayElem2D(self: ModelicaFlattener, subEnvPtr: u32, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
  return self.sliceEnvForArrayElem(subEnvPtr, true, i, j, dim2, prefixPathId, pool);
}

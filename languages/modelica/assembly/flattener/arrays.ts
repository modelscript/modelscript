// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { DaeBuilder, ExprKind, UnaryOp, VarType, Variability, VarAccessor, EXPR_STRIDE, EXPR_DATA1 } from "../dae";
import { ChunkedUint32Array } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { getActiveFlattenerPtr } from "./state";
import { locIsNull, locType, locFirstChild, locNextSibling, locFindDescendant, locIntern } from "./cst";
import { concatArrayIndex1D, concatArrayIndex2D, concatArrayIndex3D, internPoolSlice, internStaticString, poolMatchesSimple } from "./strings";
import { ModelicaFlattener } from "./kernel";

@inline
export function getArrayCtorElement(dae: DaeBuilder, ctorId: u32, k: u32): u32 {
  return k == 0 ? dae.getExprLeft(ctorId) : dae.getExprLeft(ctorId + k);
}

@inline
export function getArrayCtorCount(dae: DaeBuilder, ctorId: u32): u32 {
  return dae.getExprData1(ctorId);
}

@inline
export function isRank2ArrayCtor(dae: DaeBuilder, id: u32): bool {
  if (id == 0xffffffff || id >= dae.exprCount) return false;
  if (dae.getExprKind(id) != ExprKind.ArrayCtor) return false;
  let count = dae.getExprData1(id);
  if (count == 0) return false;
  let first = getArrayCtorElement(dae, id, 0);
  return dae.getExprKind(first) == ExprKind.ArrayCtor;
}

@inline
export function isRank1ArrayCtor(dae: DaeBuilder, id: u32): bool {
  if (id == 0xffffffff || id >= dae.exprCount) return false;
  if (dae.getExprKind(id) != ExprKind.ArrayCtor) return false;
  let count = dae.getExprData1(id);
  if (count == 0) return true;
  let first = getArrayCtorElement(dae, id, 0);
  return dae.getExprKind(first) != ExprKind.ArrayCtor;
}

@inline
export function sliceAttrCallExpr(dae: DaeBuilder, attrExprId: u32, isRealAttr: boolean): u32 {
  let fnNameId = dae.getExprData1(attrExprId);
  let argCount = dae.getExprRight(attrExprId);
  let pool = dae.getStringPool();
  if (argCount >= 2 && fnNameId == internStaticString(pool, "fill")) {
    let val = dae.getCallArgExprId(attrExprId, 0);
    if (isRealAttr && val != 0xffffffff && dae.getExprKind(val) == (ExprKind.IntLiteral as i32)) {
      return dae.addRealLiteral((dae.getExprData().get(val * EXPR_STRIDE + EXPR_DATA1) as i32) as f64);
    }
    return val;
  }
  if (argCount >= 1 && fnNameId == internStaticString(pool, "ones")) {
    return isRealAttr ? dae.addRealLiteral(1.0) : dae.addIntLiteral(1);
  }
  if (argCount >= 1 && fnNameId == internStaticString(pool, "zeros")) {
    return isRealAttr ? dae.addRealLiteral(0.0) : dae.addIntLiteral(0);
  }
  return attrExprId;
}

@inline
export function sliceAttrExpr1D(dae: DaeBuilder, attrExprId: u32, index: u32, isRealAttr: boolean = false): u32 {
  if (attrExprId == 0xffffffff || attrExprId >= dae.exprCount) return 0xffffffff;
  let k = dae.getExprKind(attrExprId);
  if (k == ExprKind.ArrayCtor) {
    let count = getArrayCtorCount(dae, attrExprId);
    if (index < count) {
      return getArrayCtorElement(dae, attrExprId, index);
    }
  } else if (k == ExprKind.Call) {
    return sliceAttrCallExpr(dae, attrExprId, isRealAttr);
  } else if (k == ExprKind.Name) {
    let nameId = dae.getExprData1(attrExprId);
    let pool = dae.getStringPool();
    let elemNameId = concatArrayIndex1D(pool, nameId, index + 1);
    if (dae.lookupVariableByName(elemNameId) >= 0) {
      return dae.addExpression(ExprKind.Name, elemNameId);
    }
    let arrVarIdx = dae.lookupVariableByName(nameId);
    if (arrVarIdx >= 0 && dae.getVarShapeDim(arrVarIdx as u32, 0) > 0) {
      return dae.addExpression(ExprKind.Subscript, attrExprId, dae.addIntLiteral((index + 1) as i32), 1);
    }
  }
  return attrExprId;
}

@inline
export function sliceAttrExpr2D(dae: DaeBuilder, attrExprId: u32, rowIndex: u32, colIndex: u32, isRealAttr: boolean = false): u32 {
  if (attrExprId == 0xffffffff || attrExprId >= dae.exprCount) return 0xffffffff;
  let k = dae.getExprKind(attrExprId);
  if (k == ExprKind.ArrayCtor) {
    let rowCount = getArrayCtorCount(dae, attrExprId);
    if (rowIndex < rowCount) {
      let rowExpr = getArrayCtorElement(dae, attrExprId, rowIndex);
      if (rowExpr != 0xffffffff && dae.getExprKind(rowExpr) == ExprKind.ArrayCtor) {
        let colCount = getArrayCtorCount(dae, rowExpr);
        if (colIndex < colCount) {
          return getArrayCtorElement(dae, rowExpr, colIndex);
        }
      }
    }
  } else if (k == ExprKind.Call) {
    return sliceAttrCallExpr(dae, attrExprId, isRealAttr);
  } else if (k == ExprKind.Name) {
    let nameId = dae.getExprData1(attrExprId);
    let pool = dae.getStringPool();
    let elemNameId = concatArrayIndex2D(pool, nameId, rowIndex + 1, colIndex + 1);
    if (dae.lookupVariableByName(elemNameId) >= 0) {
      return dae.addExpression(ExprKind.Name, elemNameId);
    }
    let arrVarIdx = dae.lookupVariableByName(nameId);
    if (arrVarIdx >= 0 && dae.getVarShapeDim(arrVarIdx as u32, 0) > 0) {
      let rLit = dae.addIntLiteral((rowIndex + 1) as i32);
      let cLit = dae.addIntLiteral((colIndex + 1) as i32);
      let subId = dae.addExpression(ExprKind.Subscript, attrExprId, rLit, 2);
      dae.addExpression(ExprKind.Tuple, 0, cLit, 0);
      return subId;
    }
  }
  return attrExprId;
}

@inline
export function sliceAttrExpr3D(dae: DaeBuilder, attrExprId: u32, i: u32, j: u32, k: u32, isRealAttr: boolean = false): u32 {
  if (attrExprId == 0xffffffff || attrExprId >= dae.exprCount) return 0xffffffff;
  let ek = dae.getExprKind(attrExprId);
  if (ek == ExprKind.ArrayCtor) {
    let d1Count = getArrayCtorCount(dae, attrExprId);
    if (i < d1Count) {
      let d2Expr = getArrayCtorElement(dae, attrExprId, i);
      if (d2Expr != 0xffffffff && dae.getExprKind(d2Expr) == ExprKind.ArrayCtor) {
        let d2Count = getArrayCtorCount(dae, d2Expr);
        if (j < d2Count) {
          let d3Expr = getArrayCtorElement(dae, d2Expr, j);
          if (d3Expr != 0xffffffff && dae.getExprKind(d3Expr) == ExprKind.ArrayCtor) {
            let d3Count = getArrayCtorCount(dae, d3Expr);
            if (k < d3Count) {
              return getArrayCtorElement(dae, d3Expr, k);
            }
          }
        }
      }
    }
  } else if (ek == ExprKind.Call) {
    return sliceAttrCallExpr(dae, attrExprId, isRealAttr);
  }
  return attrExprId;
}

export function collectAllArrayCtorLeaves(dae: DaeBuilder, ctorId: u32, out: ChunkedUint32Array): void {
  let count = dae.getExprData1(ctorId);
  for (let i: u32 = 0; i < count; i++) {
    let elem = getArrayCtorElement(dae, ctorId, i);
    if (dae.getExprKind(elem) == ExprKind.ArrayCtor) {
      collectAllArrayCtorLeaves(dae, elem, out);
    } else {
      out.push(elem);
    }
  }
}

export function addArrayCtorFromChunked(dae: DaeBuilder, elements: ChunkedUint32Array, startIdx: u32, count: u32): u32 {
  if (count == 0) return dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0xffffffff);
  let firstElem = elements.get(startIdx);
  let ctorId = dae.addExpression(ExprKind.ArrayCtor, count, firstElem, 0xffffffff);
  for (let i: u32 = 1; i < count; i++) {
    let elem = elements.get(startIdx + i);
    dae.addExpression(ExprKind.Tuple, 0, elem, 0);
  }
  return ctorId;
}

export function addArrayCtorFromStatic(dae: DaeBuilder, elements: StaticArray<u32>): u32 {
  let count = elements.length;
  if (count == 0) return dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0xffffffff);
  let firstElem = unchecked(elements[0]);
  let ctorId = dae.addExpression(ExprKind.ArrayCtor, count as u32, firstElem, 0xffffffff);
  for (let i: i32 = 1; i < count; i++) {
    let elem = unchecked(elements[i]);
    dae.addExpression(ExprKind.Tuple, 0, elem, 0);
  }
  return ctorId;
}

export function expandColonToArrayCtor(dae: DaeBuilder, exprId: u32, tempBuffer: ChunkedUint32Array): u32 {
  if (exprId >= dae.exprCount) return 0xffffffff;
  let kind = dae.getExprKind(exprId);
  if (kind != ExprKind.Range) return 0xffffffff;

  let startId = dae.getExprData1(exprId);
  let stepId = dae.getExprLeft(exprId);
  let stopId = dae.getExprRight(exprId);

  let kStart = dae.getExprKind(startId);
  let kStop = dae.getExprKind(stopId);
  let isEnum = kStart == ExprKind.EnumLiteral && kStop == ExprKind.EnumLiteral;

  let startVal: f64 = 0.0;
  if (kStart == ExprKind.IntLiteral) startVal = (dae.getExprData1(startId) as i32) as f64;
  else if (kStart == ExprKind.RealLiteral) startVal = dae.getExprRealValue(startId);
  else if (kStart == ExprKind.EnumLiteral) startVal = (dae.getExprData1(startId) as i32) as f64;
  else return 0xffffffff;

  let stepVal: f64 = 1.0;
  if (stepId != 0xffffffff) {
    let kStep = dae.getExprKind(stepId);
    if (kStep == ExprKind.IntLiteral) stepVal = (dae.getExprData1(stepId) as i32) as f64;
    else if (kStep == ExprKind.RealLiteral) stepVal = dae.getExprRealValue(stepId);
    else return 0xffffffff;
  }

  let stopVal: f64 = 0.0;
  if (kStop == ExprKind.IntLiteral) stopVal = (dae.getExprData1(stopId) as i32) as f64;
  else if (kStop == ExprKind.RealLiteral) stopVal = dae.getExprRealValue(stopId);
  else if (kStop == ExprKind.EnumLiteral) stopVal = (dae.getExprData1(stopId) as i32) as f64;
  else return 0xffffffff;

  if (stepVal == 0.0) return 0xffffffff;

  let pool = dae.getStringPool();
  let enumListLoc: u64 = 0;
  let enumTypeId: u32 = 0;
  if (isEnum) {
    let startPathId = dae.getExprLeft(startId);
    if (startPathId != 0 && pool.hasDot(startPathId)) {
      enumTypeId = pool.getParentPrefix(startPathId);
    }
    if (enumTypeId != 0 && getActiveFlattenerPtr() != 0) {
      let fl = changetype<ModelicaFlattener>(getActiveFlattenerPtr());
      let enumLoc = fl.findClassLoc(fl.currentClassLoc, enumTypeId, pool);
      if (locIsNull(enumLoc)) enumLoc = fl.findClassLoc(fl.rootProgramLoc, enumTypeId, pool);
      if (!locIsNull(enumLoc)) {
        enumListLoc = locFindDescendant(enumLoc, SyntaxType.ENUM_LIST);
      }
    }
  }

  let isReal = !isEnum && ((kStart == ExprKind.RealLiteral) || (kStop == ExprKind.RealLiteral) ||
               (stepId != 0xffffffff && dae.getExprKind(stepId) == ExprKind.RealLiteral) ||
               (Math.floor(startVal) != startVal) || (Math.floor(stepVal) != stepVal) || (Math.floor(stopVal) != stopVal));

  let elemStart = tempBuffer.length;
  if ((stepVal > 0.0 && startVal <= stopVal + 1e-9) || (stepVal < 0.0 && startVal >= stopVal - 1e-9)) {
    let nSteps = Math.floor((stopVal - startVal) / stepVal + 1e-9) as i32;
    if (nSteps >= 0) {
      if (nSteps > 10000) return 0xffffffff;
      for (let k: i32 = 0; k <= nSteps; k++) {
        let elemId: u32;
        if (isEnum) {
          let ord = (startVal as i32) + k * (stepVal as i32);
          let fullPathId: u32 = k == 0 ? dae.getExprLeft(startId) : (k == nSteps ? dae.getExprLeft(stopId) : 0);
          if (!locIsNull(enumListLoc)) {
            let stk = new Array<u64>();
            stk.push(enumListLoc);
            let curOrd: i32 = 0;
            let litId: u32 = 0;
            while (stk.length > 0 && litId == 0) {
              let cur = stk.pop();
              if (locType(cur) == SyntaxType.ENUMERATION_LITERAL) {
                curOrd++;
                if (curOrd == ord) {
                  let idLoc = locFindDescendant(cur, SyntaxType.IDENTIFIER);
                  if (locIsNull(idLoc)) idLoc = locFindDescendant(cur, SyntaxType.TOKEN_IDENTIFIER_ALT);
                  if (!locIsNull(idLoc)) litId = locIntern(pool, idLoc);
                  break;
                }
                continue;
              }
              let sibs = new Array<u64>();
              let ch = locFirstChild(cur);
              while (!locIsNull(ch)) {
                sibs.push(ch);
                ch = locNextSibling(ch);
              }
              for (let si = sibs.length - 1; si >= 0; si--) stk.push(unchecked(sibs[si]));
            }
            if (litId != 0) {
              let refId = enumTypeId != 0 ? pool.concatIds(enumTypeId, litId) : litId;
              fullPathId = refId;
              if (getActiveFlattenerPtr() != 0) {
                let enumVal = changetype<ModelicaFlattener>(getActiveFlattenerPtr()).lookupEnumLiteral(refId);
                if (enumVal != 0) fullPathId = (enumVal & 0xffffffff) as u32;
              }
            }
          }
          elemId = dae.addExpression(ExprKind.EnumLiteral, ord as u32, fullPathId);
        } else if (isReal) {
          let v = startVal + (k as f64) * stepVal;
          elemId = dae.addRealLiteral(v);
        } else {
          let iVal = (startVal as i32) + k * (stepVal as i32);
          elemId = dae.addIntLiteral(iVal);
        }
        tempBuffer.push(elemId);
      }
    }
  }
  let elemCount = tempBuffer.length - elemStart;
  if (elemCount == 0) {
    tempBuffer.length = elemStart;
    return dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0xffffffff);
  }
  let ctorId = addArrayCtorFromChunked(dae, tempBuffer, elemStart, elemCount);
  tempBuffer.length = elemStart;
  return ctorId;
}

export function resolveVarToArrayCtor(dae: DaeBuilder, pool: ArenaStringPool, exprId: u32, tempBuffer: ChunkedUint32Array, allowRecordPrefix: boolean = false): u32 {
  if (exprId >= dae.exprCount) return exprId;
  let kind = dae.getExprKind(exprId);
  if (kind == ExprKind.Name) {
    let nameId = dae.getExprData1(exprId);
    if (dae.lookupVariableByName(nameId) == -1) {
      let flPtrDirect = getActiveFlattenerPtr();
      let allowRec = allowRecordPrefix || (flPtrDirect != 0 && changetype<ModelicaFlattener>(flPtrDirect).hasArrayShape(nameId));
      let test1 = concatArrayIndex1D(pool, nameId, 1);
      let hasTest1 = dae.lookupVariableByName(test1) >= 0 ||
        (allowRec && flPtrDirect != 0 && changetype<ModelicaFlattener>(flPtrDirect).isRecordPrefix(test1));
      if (hasTest1) {
        let count: u32 = 1;
        while (true) {
          let next1 = concatArrayIndex1D(pool, nameId, count + 1);
          if (dae.lookupVariableByName(next1) >= 0 ||
              (allowRec && flPtrDirect != 0 && changetype<ModelicaFlattener>(flPtrDirect).isRecordPrefix(next1))) {
            count++;
          } else {
            break;
          }
        }
        let bStart = tempBuffer.length;
        for (let i: u32 = 1; i <= count; i++) {
          let elemNameId = concatArrayIndex1D(pool, nameId, i);
          let elemExpr = dae.addExpression(ExprKind.Name, elemNameId);
          tempBuffer.push(elemExpr);
        }
        let ctorId = addArrayCtorFromChunked(dae, tempBuffer, bStart, count);
        tempBuffer.length = bStart;
        return ctorId;
      }

      let test2 = concatArrayIndex2D(pool, nameId, 1, 1);
      let hasTest2 = dae.lookupVariableByName(test2) >= 0 ||
        (allowRec && flPtrDirect != 0 && changetype<ModelicaFlattener>(flPtrDirect).isRecordPrefix(test2));
      if (hasTest2) {
        let dim1: u32 = 1;
        while (true) {
          let nextRow = concatArrayIndex2D(pool, nameId, dim1 + 1, 1);
          if (dae.lookupVariableByName(nextRow) >= 0 ||
              (allowRec && flPtrDirect != 0 && changetype<ModelicaFlattener>(flPtrDirect).isRecordPrefix(nextRow))) {
            dim1++;
          } else {
            break;
          }
        }
        let dim2: u32 = 1;
        while (true) {
          let nextCol = concatArrayIndex2D(pool, nameId, 1, dim2 + 1);
          if (dae.lookupVariableByName(nextCol) >= 0 ||
              (allowRec && flPtrDirect != 0 && changetype<ModelicaFlattener>(flPtrDirect).isRecordPrefix(nextCol))) {
            dim2++;
          } else {
            break;
          }
        }
        let matStart = tempBuffer.length;
        for (let i: u32 = 1; i <= dim1; i++) {
          let rowStart = tempBuffer.length;
          for (let j: u32 = 1; j <= dim2; j++) {
            let elemNameId = concatArrayIndex2D(pool, nameId, i, j);
            let elemExpr = dae.addExpression(ExprKind.Name, elemNameId);
            tempBuffer.push(elemExpr);
          }
          let rowCtorId = addArrayCtorFromChunked(dae, tempBuffer, rowStart, dim2);
          tempBuffer.length = rowStart;
          tempBuffer.push(rowCtorId);
        }
        let ctorId = addArrayCtorFromChunked(dae, tempBuffer, matStart, dim1);
        tempBuffer.length = matStart;
        return ctorId;
      }

      let test3 = concatArrayIndex3D(pool, nameId, 1, 1, 1);
      if (dae.lookupVariableByName(test3) >= 0) {
        let dim1: u32 = 1;
        while (dae.lookupVariableByName(concatArrayIndex3D(pool, nameId, dim1 + 1, 1, 1)) >= 0) {
          dim1++;
        }
        let dim2: u32 = 1;
        while (dae.lookupVariableByName(concatArrayIndex3D(pool, nameId, 1, dim2 + 1, 1)) >= 0) {
          dim2++;
        }
        let dim3: u32 = 1;
        while (dae.lookupVariableByName(concatArrayIndex3D(pool, nameId, 1, 1, dim3 + 1)) >= 0) {
          dim3++;
        }
        let tStart = tempBuffer.length;
        for (let i: u32 = 1; i <= dim1; i++) {
          let mStart = tempBuffer.length;
          for (let j: u32 = 1; j <= dim2; j++) {
            let rStart = tempBuffer.length;
            for (let k: u32 = 1; k <= dim3; k++) {
              let elemNameId = concatArrayIndex3D(pool, nameId, i, j, k);
              let elemExpr = dae.addExpression(ExprKind.Name, elemNameId);
              tempBuffer.push(elemExpr);
            }
            let rCtorId = addArrayCtorFromChunked(dae, tempBuffer, rStart, dim3);
            tempBuffer.length = rStart;
            tempBuffer.push(rCtorId);
          }
          let mCtorId = addArrayCtorFromChunked(dae, tempBuffer, mStart, dim2);
          tempBuffer.length = mStart;
          tempBuffer.push(mCtorId);
        }
        let ctorId = addArrayCtorFromChunked(dae, tempBuffer, tStart, dim1);
        tempBuffer.length = tStart;
        return ctorId;
      }

      if (pool.hasDot(nameId)) {
        let len = pool.stringLengths.get(nameId);
        let off = pool.stringOffsets.get(nameId);
        for (let dotIdx: i32 = (len as i32) - 1; dotIdx > 0; dotIdx--) {
          if (pool.charBuffer.get(off + (dotIdx as u32)) != 46) continue;
          let prefixId = internPoolSlice(pool, off, dotIdx as u32);
          let suffixId = internPoolSlice(pool, off + (dotIdx as u32) + 1, len - (dotIdx as u32) - 1);
          if (prefixId == 0 || suffixId == 0) continue;
          let flPtrArr = getActiveFlattenerPtr();
          let probe1 = pool.concatIds(concatArrayIndex1D(pool, prefixId, 1), suffixId);
          let hasProbe1 = dae.lookupVariableByName(probe1) >= 0 ||
            dae.lookupVariableByName(concatArrayIndex1D(pool, probe1, 1)) >= 0 ||
            dae.lookupVariableByName(concatArrayIndex2D(pool, probe1, 1, 1)) >= 0 ||
            (flPtrArr != 0 &&
              (changetype<ModelicaFlattener>(flPtrArr).isRecordPrefix(probe1) ||
                changetype<ModelicaFlattener>(flPtrArr).hasArrayShape(probe1)));
          if (hasProbe1) {
            let count: u32 = 1;
            while (true) {
              let probeNext = pool.concatIds(concatArrayIndex1D(pool, prefixId, count + 1), suffixId);
              if (dae.lookupVariableByName(probeNext) >= 0 ||
                  dae.lookupVariableByName(concatArrayIndex1D(pool, probeNext, 1)) >= 0 ||
                  dae.lookupVariableByName(concatArrayIndex2D(pool, probeNext, 1, 1)) >= 0 ||
                  (flPtrArr != 0 &&
                    (changetype<ModelicaFlattener>(flPtrArr).isRecordPrefix(probeNext) ||
                      changetype<ModelicaFlattener>(flPtrArr).hasArrayShape(probeNext)))) {
                count++;
              } else {
                break;
              }
            }
            let bStart = tempBuffer.length;
            for (let i: u32 = 1; i <= count; i++) {
              let elemNameId = pool.concatIds(concatArrayIndex1D(pool, prefixId, i), suffixId);
              let elemExpr = dae.addExpression(ExprKind.Name, elemNameId);
              if (!allowRecordPrefix) {
                elemExpr = resolveVarToArrayCtor(dae, pool, elemExpr, tempBuffer, false);
              }
              tempBuffer.push(elemExpr);
            }
            let ctorId = addArrayCtorFromChunked(dae, tempBuffer, bStart, count);
            tempBuffer.length = bStart;
            return ctorId;
          }
          let probe2 = pool.concatIds(concatArrayIndex2D(pool, prefixId, 1, 1), suffixId);
          let hasProbe2 = dae.lookupVariableByName(probe2) >= 0 ||
            dae.lookupVariableByName(concatArrayIndex1D(pool, probe2, 1)) >= 0 ||
            dae.lookupVariableByName(concatArrayIndex2D(pool, probe2, 1, 1)) >= 0 ||
            (flPtrArr != 0 &&
              (changetype<ModelicaFlattener>(flPtrArr).isRecordPrefix(probe2) ||
                changetype<ModelicaFlattener>(flPtrArr).hasArrayShape(probe2)));
          if (hasProbe2) {
            let dim1: u32 = 1;
            while (true) {
              let pRow = pool.concatIds(concatArrayIndex2D(pool, prefixId, dim1 + 1, 1), suffixId);
              if (dae.lookupVariableByName(pRow) >= 0 ||
                  dae.lookupVariableByName(concatArrayIndex1D(pool, pRow, 1)) >= 0 ||
                  dae.lookupVariableByName(concatArrayIndex2D(pool, pRow, 1, 1)) >= 0 ||
                  (flPtrArr != 0 &&
                    (changetype<ModelicaFlattener>(flPtrArr).isRecordPrefix(pRow) ||
                      changetype<ModelicaFlattener>(flPtrArr).hasArrayShape(pRow)))) {
                dim1++;
              } else {
                break;
              }
            }
            let dim2: u32 = 1;
            while (true) {
              let pCol = pool.concatIds(concatArrayIndex2D(pool, prefixId, 1, dim2 + 1), suffixId);
              if (dae.lookupVariableByName(pCol) >= 0 ||
                  dae.lookupVariableByName(concatArrayIndex1D(pool, pCol, 1)) >= 0 ||
                  dae.lookupVariableByName(concatArrayIndex2D(pool, pCol, 1, 1)) >= 0 ||
                  (flPtrArr != 0 &&
                    (changetype<ModelicaFlattener>(flPtrArr).isRecordPrefix(pCol) ||
                      changetype<ModelicaFlattener>(flPtrArr).hasArrayShape(pCol)))) {
                dim2++;
              } else {
                break;
              }
            }
            let matStart = tempBuffer.length;
            for (let i: u32 = 1; i <= dim1; i++) {
              let rowStart = tempBuffer.length;
              for (let j: u32 = 1; j <= dim2; j++) {
                let elemNameId = pool.concatIds(concatArrayIndex2D(pool, prefixId, i, j), suffixId);
                let elemExpr = dae.addExpression(ExprKind.Name, elemNameId);
                if (!allowRecordPrefix) {
                  elemExpr = resolveVarToArrayCtor(dae, pool, elemExpr, tempBuffer, false);
                }
                tempBuffer.push(elemExpr);
              }
              let rowCtorId = addArrayCtorFromChunked(dae, tempBuffer, rowStart, dim2);
              tempBuffer.length = rowStart;
              tempBuffer.push(rowCtorId);
            }
            let ctorId = addArrayCtorFromChunked(dae, tempBuffer, matStart, dim1);
            tempBuffer.length = matStart;
            return ctorId;
          }
        }
      }
    }
  } else if (kind == ExprKind.Range) {
    let expId = expandColonToArrayCtor(dae, exprId, tempBuffer);
    if (expId != 0xffffffff) return expId;
  } else if (kind == ExprKind.Der) {
    let argId = dae.getExprData1(exprId);
    let resolvedArg = resolveVarToArrayCtor(dae, pool, argId, tempBuffer);
    if (dae.getExprKind(resolvedArg) == ExprKind.ArrayCtor) {
      let mapped = mapDerOverArrayCtor(dae, resolvedArg, tempBuffer);
      if (mapped != 0xffffffff) return mapped;
    }
  } else if (kind == ExprKind.Unary) {
    let op = dae.getExprData1(exprId);
    let argId = dae.getExprLeft(exprId);
    let resolvedArg = resolveVarToArrayCtor(dae, pool, argId, tempBuffer);
    if (dae.getExprKind(resolvedArg) == ExprKind.ArrayCtor) {
      let count = dae.getExprData1(resolvedArg);
      if (count > 0) {
        let start = tempBuffer.length;
        for (let i: u32 = 0; i < count; i++) tempBuffer.push(0);
        for (let i: u32 = 0; i < count; i++) {
          let elem = getArrayCtorElement(dae, resolvedArg, i);
          let uExpr = dae.addExpression(ExprKind.Unary, op, elem);
          let sub = resolveVarToArrayCtor(dae, pool, uExpr, tempBuffer);
          tempBuffer.set(start + i, sub);
        }
        let res = addArrayCtorFromChunked(dae, tempBuffer, start, count);
        tempBuffer.length = start;
        return res;
      }
    }
  } else if (kind == ExprKind.Negate) {
    let argId = dae.getExprLeft(exprId);
    let resolvedArg = resolveVarToArrayCtor(dae, pool, argId, tempBuffer);
    if (dae.getExprKind(resolvedArg) == ExprKind.ArrayCtor) {
      let count = dae.getExprData1(resolvedArg);
      if (count > 0) {
        let start = tempBuffer.length;
        for (let i: u32 = 0; i < count; i++) tempBuffer.push(0);
        for (let i: u32 = 0; i < count; i++) {
          let elem = getArrayCtorElement(dae, resolvedArg, i);
          let nExpr = dae.addExpression(ExprKind.Negate, 0, elem);
          let sub = resolveVarToArrayCtor(dae, pool, nExpr, tempBuffer);
          tempBuffer.set(start + i, sub);
        }
        let res = addArrayCtorFromChunked(dae, tempBuffer, start, count);
        tempBuffer.length = start;
        return res;
      }
    }
  } else if (kind == ExprKind.Call) {
    let fnId = dae.getExprData1(exprId);
    let argCount = dae.getExprRight(exprId);
    let flattenerPtr = getActiveFlattenerPtr();
    if ((poolMatchesSimple(pool, fnId, "zeros") || poolMatchesSimple(pool, fnId, "ones")) && argCount >= 1 && argCount <= 2 && flattenerPtr != 0) {
      let isOnes = poolMatchesSimple(pool, fnId, "ones");
      let d1Val = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(dae.getExprLeft(exprId));
      if (d1Val >= 0 && d1Val <= 256) {
        let d1 = d1Val as u32;
        let lit = dae.addIntLiteral(isOnes ? 1 : 0);
        if (argCount == 1) {
          let s = tempBuffer.length;
          for (let i: u32 = 0; i < d1; i++) tempBuffer.push(lit);
          let ctorId = addArrayCtorFromChunked(dae, tempBuffer, s, d1);
          tempBuffer.length = s;
          return ctorId;
        } else {
          let d2Val = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(dae.getCallArgExprId(exprId, 1));
          if (d2Val >= 0 && d2Val <= 256) {
            let d2 = d2Val as u32;
            let s = tempBuffer.length;
            for (let j: u32 = 0; j < d2; j++) tempBuffer.push(lit);
            let rowCtor = addArrayCtorFromChunked(dae, tempBuffer, s, d2);
            tempBuffer.length = s;
            for (let i: u32 = 0; i < d1; i++) tempBuffer.push(rowCtor);
            let matCtor = d1 == 0 ? dae.addExpression(ExprKind.ArrayCtor, 0, rowCtor, 0xffffffff) : addArrayCtorFromChunked(dae, tempBuffer, s, d1);
            tempBuffer.length = s;
            return matCtor;
          }
        }
      }
    } else if (poolMatchesSimple(pool, fnId, "fill") && argCount >= 2 && argCount <= 3 && flattenerPtr != 0) {
      let valId = dae.getExprLeft(exprId);
      let d1Val = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(dae.getCallArgExprId(exprId, 1));
      if (d1Val >= 0 && d1Val <= 256) {
        let d1 = d1Val as u32;
        if (argCount == 2) {
          let s = tempBuffer.length;
          for (let i: u32 = 0; i < d1; i++) tempBuffer.push(valId);
          let ctorId = addArrayCtorFromChunked(dae, tempBuffer, s, d1);
          tempBuffer.length = s;
          return ctorId;
        } else {
          let d2Val = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(dae.getCallArgExprId(exprId, 2));
          if (d2Val >= 0 && d2Val <= 256) {
            let d2 = d2Val as u32;
            let s = tempBuffer.length;
            for (let j: u32 = 0; j < d2; j++) tempBuffer.push(valId);
            let rowCtor = addArrayCtorFromChunked(dae, tempBuffer, s, d2);
            tempBuffer.length = s;
            for (let i: u32 = 0; i < d1; i++) tempBuffer.push(rowCtor);
            let matCtor = d1 == 0 ? dae.addExpression(ExprKind.ArrayCtor, 0, rowCtor, 0xffffffff) : addArrayCtorFromChunked(dae, tempBuffer, s, d1);
            tempBuffer.length = s;
            return matCtor;
          }
        }
      }
    } else if (poolMatchesSimple(pool, fnId, "identity") && argCount == 1 && flattenerPtr != 0) {
      let nVal = changetype<ModelicaFlattener>(flattenerPtr).evalConstIntArg(dae.getExprLeft(exprId));
      if (nVal > 0 && nVal <= 256) {
        let n = nVal as u32;
        let zeroLit = dae.addRealLiteral(0.0);
        let oneLit = dae.addRealLiteral(1.0);
        let matStart = tempBuffer.length;
        for (let i: u32 = 0; i < n; i++) tempBuffer.push(0);
        for (let i: u32 = 0; i < n; i++) {
          let rowStart = tempBuffer.length;
          for (let j: u32 = 0; j < n; j++) tempBuffer.push(i == j ? oneLit : zeroLit);
          let rowCtor = addArrayCtorFromChunked(dae, tempBuffer, rowStart, n);
          tempBuffer.length = rowStart;
          tempBuffer.set(matStart + i, rowCtor);
        }
        let matCtor = addArrayCtorFromChunked(dae, tempBuffer, matStart, n);
        tempBuffer.length = matStart;
        return matCtor;
      }
    } else if (poolMatchesSimple(pool, fnId, "transpose") && argCount == 1) {
      let resolvedArg = resolveVarToArrayCtor(dae, pool, dae.getExprLeft(exprId), tempBuffer);
      if (dae.getExprKind(resolvedArg) == ExprKind.ArrayCtor) {
        let rows = dae.getExprData1(resolvedArg);
        if (rows > 0) {
          let row0 = getArrayCtorElement(dae, resolvedArg, 0);
          if (dae.getExprKind(row0) == ExprKind.ArrayCtor) {
            let cols = dae.getExprData1(row0);
            if (cols > 0) {
              let matStart = tempBuffer.length;
              for (let c: u32 = 0; c < cols; c++) tempBuffer.push(0);
              for (let c: u32 = 0; c < cols; c++) {
                let rowStart = tempBuffer.length;
                for (let r: u32 = 0; r < rows; r++) {
                  let srcRow = getArrayCtorElement(dae, resolvedArg, r);
                  tempBuffer.push(getArrayCtorElement(dae, srcRow, c));
                }
                let newRow = addArrayCtorFromChunked(dae, tempBuffer, rowStart, rows);
                tempBuffer.length = rowStart;
                tempBuffer.set(matStart + c, newRow);
              }
              let tCtor = addArrayCtorFromChunked(dae, tempBuffer, matStart, cols);
              tempBuffer.length = matStart;
              return tCtor;
            }
          }
        }
      }
    } else if ((poolMatchesSimple(pool, fnId, "previous") || poolMatchesSimple(pool, fnId, "pre") ||
                poolMatchesSimple(pool, fnId, "hold") || poolMatchesSimple(pool, fnId, "noEvent") ||
                poolMatchesSimple(pool, fnId, "interval") || poolMatchesSimple(pool, fnId, "noClock")) && argCount == 1) {
      let resolvedArg = resolveVarToArrayCtor(dae, pool, dae.getExprLeft(exprId), tempBuffer);
      if (dae.getExprKind(resolvedArg) == ExprKind.ArrayCtor) {
        let n = getArrayCtorCount(dae, resolvedArg);
        let start = tempBuffer.length;
        for (let i: u32 = 0; i < n; i++) {
          let elemArg = getArrayCtorElement(dae, resolvedArg, i);
          tempBuffer.push(dae.addExpression(ExprKind.Call, fnId, elemArg, 1));
        }
        let resCtor = addArrayCtorFromChunked(dae, tempBuffer, start, n);
        tempBuffer.length = start;
        return resCtor;
      }
    } else if (poolMatchesSimple(pool, fnId, "cat") && argCount >= 2 && flattenerPtr != 0) {
      let a0 = dae.getExprLeft(exprId);
      if (dae.getExprKind(a0) == ExprKind.IntLiteral) {
        let catDim = dae.getExprData1(a0);
        let ev = changetype<ModelicaFlattener>(flattenerPtr).exprVisitor;
        let aStart = ev.tempBuffer.length;
        for (let a: u32 = 1; a < argCount; a++) {
          ev.tempBuffer.push(dae.getCallArgExprId(exprId, a));
        }
        let catRes = ev.catArrays(catDim, aStart, argCount - 1);
        ev.tempBuffer.length = aStart;
        if (catRes != 0xffffffff) return catRes;
      }
    }
  } else if (kind == ExprKind.Binary && getActiveFlattenerPtr() != 0) {
    let op = dae.getExprData1(exprId) as u16;
    let left = dae.getExprLeft(exprId);
    let right = dae.getExprRight(exprId);
    let resL = resolveVarToArrayCtor(dae, pool, left, tempBuffer);
    let resR = resolveVarToArrayCtor(dae, pool, right, tempBuffer);
    if ((resL != left || resR != right) &&
        (dae.getExprKind(resL) == ExprKind.ArrayCtor || dae.getExprKind(resR) == ExprKind.ArrayCtor)) {
      return changetype<ModelicaFlattener>(getActiveFlattenerPtr()).exprVisitor.lowerBinary(op, resL, resR);
    }
  }
  return exprId;
}

export function mapDerOverArrayCtor(dae: DaeBuilder, ctorId: u32, tempBuffer: ChunkedUint32Array): u32 {
  let count = getArrayCtorCount(dae, ctorId);
  if (count == 0) return ctorId;
  let start = tempBuffer.length;
  for (let i: u32 = 0; i < count; i++) {
    tempBuffer.push(0);
  }
  for (let i: u32 = 0; i < count; i++) {
    let el = getArrayCtorElement(dae, ctorId, i);
    let elKind = dae.getExprKind(el);
    if (elKind == ExprKind.ArrayCtor) {
      let sub = mapDerOverArrayCtor(dae, el, tempBuffer);
      if (sub == 0xffffffff) {
        tempBuffer.length = start;
        return 0xffffffff;
      }
      tempBuffer.set(start + i, sub);
    } else if (elKind == ExprKind.Name) {
      let varIdx = dae.lookupVariableByName(dae.getExprData1(el));
      if (varIdx >= 0) {
        let vari = VarAccessor.at(dae.getVarData(), varIdx as u32).variability;
        if (vari == Variability.Constant || vari == Variability.Parameter || vari == Variability.Discrete) {
          tempBuffer.length = start;
          return 0xffffffff;
        }
      }
      tempBuffer.set(start + i, dae.addDer(el));
    } else {
      tempBuffer.length = start;
      return 0xffffffff;
    }
  }
  let res = addArrayCtorFromChunked(dae, tempBuffer, start, count);
  tempBuffer.length = start;
  return res;
}

export function getArrayCtorRank(dae: DaeBuilder, exprId: u32): u32 {
  let rank: u32 = 0;
  let cur = exprId;
  while (cur != 0xffffffff && dae.getExprKind(cur) == ExprKind.ArrayCtor && rank < 8) {
    rank++;
    if (getArrayCtorCount(dae, cur) == 0) break;
    cur = getArrayCtorElement(dae, cur, 0);
  }
  return rank;
}

export function evalNumberOfSymmetricBaseSystems(m: i32): i32 {
  if (m <= 2 || (m & 1) != 0) return 1;
  let n: i32 = 1;
  while (m > 2 && (m & 1) == 0) {
    n *= 2;
    m = m >> 1;
  }
  return n;
}

export function evalSymmetricOrientation(m: i32): StaticArray<f64> {
  let res = new StaticArray<f64>(m);
  let pi: f64 = 3.141592653589793;
  if ((m & 1) == 0) {
    if (m == 2) {
      res[0] = 0.0;
      res[1] = pi / 2.0;
    } else {
      let halfM = m >> 1;
      let half = evalSymmetricOrientation(halfM);
      let shift = pi / (m as f64);
      for (let i: i32 = 0; i < halfM; i++) {
        res[i] = half[i];
        res[halfM + i] = half[i] - shift;
      }
    }
  } else {
    let step = (2.0 * pi) / (m as f64);
    for (let k: i32 = 0; k < m; k++) {
      res[k] = (k as f64) * step;
    }
  }
  return res;
}

export function evalSymmetricOrientationMatrix(m: i32): StaticArray<f64> {
  let oM = new StaticArray<f64>(m * m);
  let nBase = evalNumberOfSymmetricBaseSystems(m);
  let mBase = m / nBase;
  let o = evalSymmetricOrientation(m);
  if (mBase == 2) {
    oM[0] = o[0];
    oM[1] = o[1];
    oM[m] = -o[0];
    oM[m + 1] = -o[1];
  } else {
    for (let j: i32 = 1; j <= mBase; j++) {
      let rowOff = (j - 1) * m;
      let fj = j as f64;
      for (let c: i32 = 0; c < mBase; c++) {
        oM[rowOff + c] = fj * o[c];
      }
    }
  }
  for (let i: i32 = 1; i < nBase; i++) {
    let baseShift = o[i * mBase];
    let diagOff = i * mBase;
    for (let k: i32 = 0; k < mBase; k++) {
      let dstRow = (diagOff + k) * m + diagOff;
      let srcRow = k * m;
      for (let c: i32 = 0; c < mBase; c++) {
        oM[dstRow + c] = oM[srcRow + c] + baseShift;
      }
    }
  }
  return oM;
}



export function collectVectorElements(dae: DaeBuilder, exprId: u32, buf: ChunkedUint32Array, hasMultiDim: boolean): boolean {
  if (dae.getExprKind(exprId) != ExprKind.ArrayCtor) {
    buf.push(exprId);
    return true;
  }
  let count = dae.getExprData1(exprId);
  if (count == 0) return true;
  if (count > 1) {
    if (hasMultiDim) return false;
    hasMultiDim = true;
  }
  for (let i: u32 = 0; i < count; i++) {
    if (!collectVectorElements(dae, getArrayCtorElement(dae, exprId, i), buf, hasMultiDim)) {
      return false;
    }
  }
  return true;
}

export function tryExpandPartialSubscript(dae: DaeBuilder, pool: ArenaStringPool, fullBaseId: u32, buf: ChunkedUint32Array): u32 {
  if (fullBaseId >= pool.stringCount) return 0xffffffff;
  let len = pool.getLength(fullBaseId);
  if (len <= 2) return 0xffffffff;
  let off = pool.getOffset(fullBaseId);
  if (pool.charBuffer.get(off + len - 1) != 93 /* ']' */) return 0xffffffff;

  let probe1 = concatArrayIndex1D(pool, fullBaseId, 1);
  if (dae.lookupVariableByName(probe1) >= 0) {
    let start = buf.length;
    let idx: u32 = 1;
    while (true) {
      let elemNameId = idx == 1 ? probe1 : concatArrayIndex1D(pool, fullBaseId, idx);
      if (dae.lookupVariableByName(elemNameId) < 0) break;
      buf.push(dae.addExpression(ExprKind.Name, elemNameId));
      idx++;
    }
    let count = buf.length - start;
    let ctorId = addArrayCtorFromChunked(dae, buf, start, count);
    buf.length = start;
    return ctorId;
  }

  let probe11 = concatArrayIndex2D(pool, fullBaseId, 1, 1);
  if (dae.lookupVariableByName(probe11) >= 0) {
    let outerStart = buf.length;
    let i: u32 = 1;
    while (true) {
      let p1 = i == 1 ? probe11 : concatArrayIndex2D(pool, fullBaseId, i, 1);
      if (dae.lookupVariableByName(p1) < 0) break;
      let innerStart = buf.length;
      let j: u32 = 1;
      while (true) {
        let elemNameId = j == 1 ? p1 : concatArrayIndex2D(pool, fullBaseId, i, j);
        if (dae.lookupVariableByName(elemNameId) < 0) break;
        buf.push(dae.addExpression(ExprKind.Name, elemNameId));
        j++;
      }
      let innerCount = buf.length - innerStart;
      let rowCtorId = addArrayCtorFromChunked(dae, buf, innerStart, innerCount);
      buf.length = innerStart;
      buf.push(rowCtorId);
      i++;
    }
    let outerCount = buf.length - outerStart;
    let outerCtorId = addArrayCtorFromChunked(dae, buf, outerStart, outerCount);
    buf.length = outerStart;
    return outerCtorId;
  }

  return 0xffffffff;
}


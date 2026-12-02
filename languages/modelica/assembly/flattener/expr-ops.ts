// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { ExprKind, BinOp, UnaryOp } from "../dae";
import { isOmcNewInst } from "./state";
import { internStaticString } from "./strings";
import {
  getArrayCtorElement,
  getArrayCtorCount,
  isRank2ArrayCtor,
  addArrayCtorFromChunked,
  resolveVarToArrayCtor,
} from "./arrays";
import { getExprDimensions } from "./cst-lookup";
import { ModelicaFlattener } from "./kernel";
import { WasmExprVisitor } from "./expr-visitor";

export function eo_matrixPower(self: WasmExprVisitor, left: u32, powVal: i64): u32 {
  let N = self.dae.getExprData1(left);
  if (N == 0) return left;
  let firstRow = getArrayCtorElement(self.dae, left, 0);
  let M = self.dae.getExprData1(firstRow);
  if (N != M) return 0xffffffff;

  if (powVal == 0) {
    let rowsStart = self.tempBuffer.length;
    for (let i: u32 = 0; i < N; i++) {
      self.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < N; i++) {
      let colsStart = self.tempBuffer.length;
      for (let j: u32 = 0; j < N; j++) {
        self.tempBuffer.push(self.dae.addRealLiteral(i == j ? 1.0 : 0.0));
      }
      let rowId = addArrayCtorFromChunked(self.dae, self.tempBuffer, colsStart, N);
      self.tempBuffer.length = colsStart;
      self.tempBuffer.set(rowsStart + i, rowId);
    }
    let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowsStart, N);
    self.tempBuffer.length = rowsStart;
    return res;
  }
  if (powVal == 1) {
    return left;
  }
  if (powVal == 2) {
    return self.matrixMul(left, left);
  }
  let cur = left;
  for (let p: i64 = 2; p <= powVal; p++) {
    cur = self.matrixMul(cur, left);
  }
  return cur;
}

export function eo_matrixMul(self: WasmExprVisitor, left: u32, right: u32): u32 {
  let N = self.dae.getExprData1(left);
  if (N == 0) return self.dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0xffffffff);
  let firstL = getArrayCtorElement(self.dae, left, 0);
  let K = self.dae.getExprData1(firstL);
  let rRows = self.dae.getExprData1(right);
  if (K != rRows) return 0xffffffff;
  let M: u32 = 0;
  if (rRows == 0) {
    let protoR = self.dae.getExprLeft(right);
    if (protoR != 0xffffffff && self.dae.getExprKind(protoR) == ExprKind.ArrayCtor) {
      M = self.dae.getExprData1(protoR);
    } else {
      return 0xffffffff;
    }
  } else {
    let firstR = getArrayCtorElement(self.dae, right, 0);
    M = self.dae.getExprData1(firstR);
  }

  let resRowsStart = self.tempBuffer.length;
  for (let i: u32 = 0; i < N; i++) {
    self.tempBuffer.push(0);
  }
  for (let i: u32 = 0; i < N; i++) {
    let lRowI = getArrayCtorElement(self.dae, left, i);
    let rowColsStart = self.tempBuffer.length;
    for (let j: u32 = 0; j < M; j++) {
      self.tempBuffer.push(0);
    }
    for (let j: u32 = 0; j < M; j++) {
      let sumExpr: u32 = 0xffffffff;
      for (let k: u32 = 0; k < K; k++) {
        let a_ik = getArrayCtorElement(self.dae, lRowI, k);
        let rRowK = getArrayCtorElement(self.dae, right, k);
        let b_kj = getArrayCtorElement(self.dae, rRowK, j);
        let term = self.lowerBinary(BinOp.Mul as u16, a_ik, b_kj);
        if (sumExpr == 0xffffffff) {
          sumExpr = term;
        } else {
          sumExpr = self.lowerBinary(BinOp.Add as u16, sumExpr, term);
        }
      }
      self.tempBuffer.set(rowColsStart + j, sumExpr != 0xffffffff ? sumExpr : self.dae.addRealLiteral(0.0));
    }
    let rowId = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowColsStart, M);
    self.tempBuffer.length = rowColsStart;
    self.tempBuffer.set(resRowsStart + i, rowId);
  }
  let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, resRowsStart, N);
  self.tempBuffer.length = resRowsStart;
  return res;
}

export function eo_matrixVectorMul(self: WasmExprVisitor, left: u32, right: u32): u32 {
  let N = self.dae.getExprData1(left);
  let firstL = getArrayCtorElement(self.dae, left, 0);
  let K = self.dae.getExprData1(firstL);
  let rLen = self.dae.getExprData1(right);
  if (K != rLen || N == 0) return 0xffffffff;

  let resStart = self.tempBuffer.length;
  for (let i: u32 = 0; i < N; i++) {
    self.tempBuffer.push(0);
  }
  for (let i: u32 = 0; i < N; i++) {
    let lRowI = getArrayCtorElement(self.dae, left, i);
    let sumExpr: u32 = 0xffffffff;
    for (let k: u32 = 0; k < K; k++) {
      let a_ik = getArrayCtorElement(self.dae, lRowI, k);
      let b_k = getArrayCtorElement(self.dae, right, k);
      let term = self.lowerBinary(BinOp.Mul as u16, a_ik, b_k);
      if (sumExpr == 0xffffffff) {
        sumExpr = term;
      } else {
        sumExpr = self.lowerBinary(BinOp.Add as u16, sumExpr, term);
      }
    }
    self.tempBuffer.set(resStart + i, sumExpr != 0xffffffff ? sumExpr : self.dae.addRealLiteral(0.0));
  }
  let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, N);
  self.tempBuffer.length = resStart;
  return res;
}

export function eo_vectorMatrixMul(self: WasmExprVisitor, left: u32, right: u32): u32 {
  let K = self.dae.getExprData1(left);
  let rRows = self.dae.getExprData1(right);
  if (K != rRows || K == 0) return 0xffffffff;
  let firstR = getArrayCtorElement(self.dae, right, 0);
  let M = self.dae.getExprData1(firstR);

  let resStart = self.tempBuffer.length;
  for (let j: u32 = 0; j < M; j++) {
    self.tempBuffer.push(0);
  }
  for (let j: u32 = 0; j < M; j++) {
    let sumExpr: u32 = 0xffffffff;
    for (let k: u32 = 0; k < K; k++) {
      let a_k = getArrayCtorElement(self.dae, left, k);
      let rRowK = getArrayCtorElement(self.dae, right, k);
      let b_kj = getArrayCtorElement(self.dae, rRowK, j);
      let term = self.lowerBinary(BinOp.Mul as u16, a_k, b_kj);
      if (sumExpr == 0xffffffff) {
        sumExpr = term;
      } else {
        sumExpr = self.lowerBinary(BinOp.Add as u16, sumExpr, term);
      }
    }
    self.tempBuffer.set(resStart + j, sumExpr != 0xffffffff ? sumExpr : self.dae.addRealLiteral(0.0));
  }
  let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, M);
  self.tempBuffer.length = resStart;
  return res;
}

export function eo_vectorDotMul(self: WasmExprVisitor, left: u32, right: u32): u32 {
  let K = self.dae.getExprData1(left);
  let rLen = self.dae.getExprData1(right);
  if (K != rLen) return 0xffffffff;

  let sumExpr: u32 = 0xffffffff;
  for (let k: u32 = 0; k < K; k++) {
    let a_k = getArrayCtorElement(self.dae, left, k);
    let b_k = getArrayCtorElement(self.dae, right, k);
    let term = self.lowerBinary(BinOp.Mul as u16, a_k, b_k);
    if (sumExpr == 0xffffffff) {
      sumExpr = term;
    } else {
      sumExpr = self.lowerBinary(BinOp.Add as u16, sumExpr, term);
    }
  }
  return sumExpr != 0xffffffff ? sumExpr : self.dae.addRealLiteral(0.0);
}

export function eo_lowerBinary(self: WasmExprVisitor, op: u16, left: u32, right: u32): u32 {
  let baseOp = op;
  if (op == (BinOp.ElemAdd as u16)) baseOp = BinOp.Add as u16;
  else if (op == (BinOp.ElemSub as u16)) baseOp = BinOp.Sub as u16;
  else if (op == (BinOp.ElemMul as u16)) baseOp = BinOp.Mul as u16;
  else if (op == (BinOp.ElemDiv as u16)) baseOp = BinOp.Div as u16;
  else if (op == (BinOp.ElemPow as u16)) baseOp = BinOp.Pow as u16;

  let origLeft = left;
  let origRight = right;
  let leftKind = self.dae.getExprKind(left);
  if (leftKind == ExprKind.Name || leftKind == ExprKind.Der || leftKind == ExprKind.Unary || leftKind == ExprKind.Negate) {
    left = resolveVarToArrayCtor(self.dae, self.dae.getStringPool(), left, self.tempBuffer);
  }
  let rightKind = self.dae.getExprKind(right);
  if (rightKind == ExprKind.Name || rightKind == ExprKind.Der || rightKind == ExprKind.Unary || rightKind == ExprKind.Negate) {
    right = resolveVarToArrayCtor(self.dae, self.dae.getStringPool(), right, self.tempBuffer);
  }

  let kLeft = self.dae.getExprKind(left);
  let kRight = self.dae.getExprKind(right);

  if (op == (BinOp.Mul as u16) && (kLeft == ExprKind.Name || kRight == ExprKind.Name)) {
    let lNd: u32 = 0; let lD1: u32 = 0; let lD2: u32 = 0;
    if (kLeft == ExprKind.Name) {
      let ln = self.dae.getExprData1(left);
      if (self.hasArrayShape(ln)) {
        lNd = self.getArrayNDims(ln);
        lD1 = self.getArrayShapeDim(ln, 1);
        lD2 = lNd >= 2 ? self.getArrayShapeDim(ln, 2) : 0;
      }
    } else if (kLeft == ExprKind.ArrayCtor) {
      lD1 = getArrayCtorCount(self.dae, left);
      if (isRank2ArrayCtor(self.dae, left)) {
        lNd = 2;
        lD2 = lD1 > 0 ? getArrayCtorCount(self.dae, getArrayCtorElement(self.dae, left, 0)) : 0;
      } else {
        lNd = 1;
      }
    }
    let rNd: u32 = 0; let rD1: u32 = 0; let rD2: u32 = 0;
    if (kRight == ExprKind.Name) {
      let rn = self.dae.getExprData1(right);
      if (self.hasArrayShape(rn)) {
        rNd = self.getArrayNDims(rn);
        rD1 = self.getArrayShapeDim(rn, 1);
        rD2 = rNd >= 2 ? self.getArrayShapeDim(rn, 2) : 0;
      }
    } else if (kRight == ExprKind.ArrayCtor) {
      rD1 = getArrayCtorCount(self.dae, right);
      if (isRank2ArrayCtor(self.dae, right)) {
        rNd = 2;
        rD2 = rD1 > 0 ? getArrayCtorCount(self.dae, getArrayCtorElement(self.dae, right, 0)) : 0;
      } else {
        rNd = 1;
      }
    }
    if (lNd > 0 && rNd > 0 && (lD1 == 0 || (lNd >= 2 && lD2 == 0) || rD1 == 0 || (rNd >= 2 && rD2 == 0))) {
      if (lNd == 2 && rNd == 2 && lD2 == rD1) {
        if (lD1 == 0 || rD2 == 0) {
          return addArrayCtorFromChunked(self.dae, self.tempBuffer, self.tempBuffer.length, 0);
        }
        let matStart = self.tempBuffer.length;
        for (let i: u32 = 0; i < lD1; i++) {
          let rowStart = self.tempBuffer.length;
          for (let j: u32 = 0; j < rD2; j++) {
            self.tempBuffer.push(self.dae.addRealLiteral(0.0));
          }
          let rowCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, rD2);
          self.tempBuffer.length = rowStart;
          self.tempBuffer.push(rowCtor);
        }
        let resCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, lD1);
        self.tempBuffer.length = matStart;
        return resCtor;
      }
      if (lNd == 2 && rNd == 1 && lD2 == rD1) {
        if (lD1 == 0) {
          return addArrayCtorFromChunked(self.dae, self.tempBuffer, self.tempBuffer.length, 0);
        }
        let vecStart = self.tempBuffer.length;
        for (let i: u32 = 0; i < lD1; i++) {
          self.tempBuffer.push(self.dae.addRealLiteral(0.0));
        }
        let resVec = addArrayCtorFromChunked(self.dae, self.tempBuffer, vecStart, lD1);
        self.tempBuffer.length = vecStart;
        return resVec;
      }
      if (lNd == 1 && rNd == 1 && lD1 == 0 && rD1 == 0) {
        return self.dae.addRealLiteral(0.0);
      }
    }
  }

  if ((baseOp == (BinOp.And as u16) || baseOp == (BinOp.Or as u16)) && kLeft != ExprKind.ArrayCtor && kRight != ExprKind.ArrayCtor) {
    return self.dae.addBinaryExpr(baseOp, left, right);
  }

  // Matrix power: M ^ n (Modelica MLS §7.6)
  if (op == (BinOp.Pow as u16) && isRank2ArrayCtor(self.dae, left)) {
    let powVal: i64 = -1;
    if (kRight == ExprKind.IntLiteral) {
      powVal = <i64>self.dae.getExprData1(right);
    } else if (kRight == ExprKind.RealLiteral) {
      let rv = self.dae.getExprRealValue(right);
      if (rv == Math.floor(rv)) {
        powVal = <i64>rv;
      }
    }
    if (powVal >= 0) {
      return self.matrixPower(left, powVal);
    }
  }

  // Matrix / Vector multiplication: A * B (Modelica MLS §7.6)
  if (op == (BinOp.Mul as u16)) {
    let lIsM = isRank2ArrayCtor(self.dae, left);
    let lIsV = !lIsM && (kLeft == ExprKind.ArrayCtor);
    let rIsM = isRank2ArrayCtor(self.dae, right);
    let rIsV = !rIsM && (kRight == ExprKind.ArrayCtor);

    // Recognize empty 2D ArrayCtor(0, protoRow) as a rank-2 matrix (e.g. ones(0, 3))
    if (lIsV && self.dae.getExprData1(left) == 0) {
      let lp = self.dae.getExprLeft(left);
      if (lp != 0xffffffff && self.dae.getExprKind(lp) == ExprKind.ArrayCtor) {
        lIsM = true;
        lIsV = false;
      }
    }
    if (rIsV && self.dae.getExprData1(right) == 0) {
      let rp = self.dae.getExprLeft(right);
      if (rp != 0xffffffff && self.dae.getExprKind(rp) == ExprKind.ArrayCtor) {
        rIsM = true;
        rIsV = false;
      } else if (rightKind == ExprKind.Name) {
        let rNameId = self.dae.getExprData1(origRight);
        if (self.hasArrayShape(rNameId) && self.getArrayNDims(rNameId) == 2 && self.getArrayShapeDim(rNameId, 1) == 0) {
          let rCols = self.getArrayShapeDim(rNameId, 2);
          if (lIsV && self.dae.getExprData1(left) == 0) {
            // [0] * [0, M] -> 1D vector of M zeros (ArrayVectorMatrixMul5)
            let zStart = self.tempBuffer.length;
            let zLit = self.dae.addRealLiteral(0.0);
            for (let j: u32 = 0; j < rCols; j++) self.tempBuffer.push(zLit);
            let zRes = addArrayCtorFromChunked(self.dae, self.tempBuffer, zStart, rCols);
            self.tempBuffer.length = zStart;
            return zRes;
          }
        }
      }
    }

    if (lIsM && rIsM) {
      return self.matrixMul(left, right);
    } else if (lIsM && rIsV) {
      return self.matrixVectorMul(left, right);
    } else if (lIsV && rIsM) {
      return self.vectorMatrixMul(left, right);
    } else if (lIsV && rIsV) {
      if (isOmcNewInst() && self.flattenerPtr != 0 && changetype<ModelicaFlattener>(self.flattenerPtr).isOmcCompatibility && leftKind == ExprKind.Name && rightKind == ExprKind.Name) {
        let lCTVec = self.inferComplexTypeId(origLeft);
        let rCTVec = self.inferComplexTypeId(origRight);
        if (lCTVec != 0 || rCTVec != 0) {
          let spPool = self.dae.getStringPool();
          let opTypeVec = lCTVec != 0 ? lCTVec : rCTVec;
          let spFnId = spPool.concatIds(opTypeVec, internStaticString(spPool, "'*'.scalarProduct"));
          let spCall = self.dae.addExpression(ExprKind.Call, spFnId, origLeft, 2);
          self.dae.addExpression(ExprKind.Tuple, 0, origRight, 0);
          return spCall;
        }
      }
      return self.vectorDotMul(left, right);
    }
    if ((lIsV || lIsM) && kRight != ExprKind.ArrayCtor) {
      let rDims = getExprDimensions(self.dae, right, self.dae.getStringPool(), self.flattenerPtr);
      if (rDims != 0) {
        return self.dae.addBinaryExpr(baseOp, left, right);
      }
    } else if ((rIsV || rIsM) && kLeft != ExprKind.ArrayCtor) {
      let lDims = getExprDimensions(self.dae, left, self.dae.getStringPool(), self.flattenerPtr);
      if (lDims != 0) {
        return self.dae.addBinaryExpr(baseOp, left, right);
      }
    }
  }

  // Vector broadcasting: ArrayCtor with ArrayCtor or scalar with ArrayCtor
  if (kLeft == ExprKind.ArrayCtor && kRight == ExprKind.ArrayCtor) {
    let countLeft = self.dae.getExprData1(left);
    let countRight = self.dae.getExprData1(right);
    if (countLeft == 0 && countRight == 0) {
      if (op == (BinOp.Mul as u16)) {
        return self.dae.addRealLiteral(0.0);
      }
      return left;
    }
    if (countLeft == countRight && countLeft > 0) {
      let start = self.tempBuffer.length;
      for (let i: u32 = 0; i < countLeft; i++) {
        self.tempBuffer.push(0);
      }
      for (let i: u32 = 0; i < countLeft; i++) {
        self.tempBuffer.set(start + i, self.lowerBinary(op, getArrayCtorElement(self.dae, left, i), getArrayCtorElement(self.dae, right, i)));
      }
      let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, start, countLeft);
      self.tempBuffer.length = start;
      return res;
    }
  } else if (kLeft == ExprKind.ArrayCtor && kRight != ExprKind.ArrayCtor) {
    if (kRight == ExprKind.Call || kRight == ExprKind.Name || kRight == ExprKind.Binary || kRight == ExprKind.Unary || kRight == ExprKind.Negate || kRight == ExprKind.IfElse) {
      if (getExprDimensions(self.dae, right, self.dae.getStringPool(), self.flattenerPtr) != 0) {
        return self.dae.addBinaryExpr(baseOp, left, right);
      }
    }
    let countLeft = self.dae.getExprData1(left);
    if (countLeft > 0) {
      let start = self.tempBuffer.length;
      for (let i: u32 = 0; i < countLeft; i++) {
        self.tempBuffer.push(0);
      }
      for (let i: u32 = 0; i < countLeft; i++) {
        self.tempBuffer.set(start + i, self.lowerBinary(op, getArrayCtorElement(self.dae, left, i), right));
      }
      let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, start, countLeft);
      self.tempBuffer.length = start;
      return res;
    }
  } else if (kLeft != ExprKind.ArrayCtor && kRight == ExprKind.ArrayCtor) {
    if (kLeft == ExprKind.Call || kLeft == ExprKind.Name || kLeft == ExprKind.Binary || kLeft == ExprKind.Unary || kLeft == ExprKind.Negate || kLeft == ExprKind.IfElse) {
      if (getExprDimensions(self.dae, left, self.dae.getStringPool(), self.flattenerPtr) != 0) {
        return self.dae.addBinaryExpr(baseOp, left, right);
      }
    }
    let countRight = self.dae.getExprData1(right);
    if (countRight > 0) {
      let start = self.tempBuffer.length;
      for (let i: u32 = 0; i < countRight; i++) {
        self.tempBuffer.push(0);
      }
      for (let i: u32 = 0; i < countRight; i++) {
        self.tempBuffer.set(start + i, self.lowerBinary(op, left, getArrayCtorElement(self.dae, right, i)));
      }
      let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, start, countRight);
      self.tempBuffer.length = start;
      return res;
    }
  }

  if (
    isOmcNewInst() &&
    self.flattenerPtr != 0 &&
    changetype<ModelicaFlattener>(self.flattenerPtr).isOmcCompatibility &&
    kLeft != ExprKind.ArrayCtor &&
    kRight != ExprKind.ArrayCtor &&
    (baseOp == (BinOp.Add as u16) || baseOp == (BinOp.Sub as u16) || baseOp == (BinOp.Mul as u16) || baseOp == (BinOp.Div as u16) || baseOp == (BinOp.Pow as u16))
  ) {
    let lCT = self.inferComplexTypeId(left);
    let rCT = self.inferComplexTypeId(right);
    if (lCT != 0 || rCT != 0) {
      let cPool = self.dae.getStringPool();
      let opType = lCT != 0 ? lCT : rCT;
      if (baseOp == (BinOp.Pow as u16)) {
        let powSuffix = (!self.isRealExpr(right) && rCT == 0)
          ? internStaticString(cPool, "'^'.integerPower")
          : internStaticString(cPool, "'^'");
        let fnId = cPool.concatIds(opType, powSuffix);
        let callId = self.dae.addExpression(ExprKind.Call, fnId, left, 2);
        self.dae.addExpression(ExprKind.Tuple, 0, right, 0);
        return callId;
      }
      let argL = lCT != 0 ? left : self.wrapComplexFromReal(left);
      let argR = rCT != 0 ? right : self.wrapComplexFromReal(right);
      if (baseOp == (BinOp.Mul as u16)) {
        let negSuffixId = internStaticString(cPool, "'-'.negate");
        let negOpFnId = cPool.concatIds(opType, negSuffixId);
        let negBaseFnId = internStaticString(cPool, "Complex.'-'.negate");
        let lFnId = self.dae.getExprKind(argL) == ExprKind.Call ? self.dae.getExprData1(argL) : 0;
        let rFnId = self.dae.getExprKind(argR) == ExprKind.Call ? self.dae.getExprData1(argR) : 0;
        let lIsNeg = lFnId != 0 && self.dae.getExprRight(argL) == 1 && (lFnId == negOpFnId || lFnId == negBaseFnId || (lCT != 0 && lFnId == cPool.concatIds(lCT, negSuffixId)));
        let rIsNeg = rFnId != 0 && self.dae.getExprRight(argR) == 1 && (rFnId == negOpFnId || rFnId == negBaseFnId || (rCT != 0 && rFnId == cPool.concatIds(rCT, negSuffixId)));
        if (lIsNeg || rIsNeg) {
          let innerL = lIsNeg ? self.dae.getExprLeft(argL) : argL;
          let innerR = rIsNeg ? self.dae.getExprLeft(argR) : argR;
          let mulFnId = cPool.concatIds(opType, internStaticString(cPool, "'*'.multiply"));
          let mulCall = self.dae.addExpression(ExprKind.Call, mulFnId, innerL, 2);
          self.dae.addExpression(ExprKind.Tuple, 0, innerR, 0);
          if (lIsNeg && rIsNeg) {
            return mulCall;
          }
          return self.dae.addExpression(ExprKind.Call, negOpFnId, mulCall, 1);
        }
      }
      let opSuffixStr = "";
      if (baseOp == (BinOp.Add as u16)) opSuffixStr = "'+'";
      else if (baseOp == (BinOp.Sub as u16)) opSuffixStr = "'-'.subtract";
      else if (baseOp == (BinOp.Mul as u16)) opSuffixStr = "'*'.multiply";
      else opSuffixStr = "'/'";
      let fnId = cPool.concatIds(opType, internStaticString(cPool, opSuffixStr));
      let callId = self.dae.addExpression(ExprKind.Call, fnId, argL, 2);
      self.dae.addExpression(ExprKind.Tuple, 0, argR, 0);
      return callId;
    }
  }

  // In Modelica MLS §3.4, division and power are always Real operations!
  if (baseOp == (BinOp.Div as u16) || baseOp == (BinOp.Pow as u16)) {
    if (baseOp == (BinOp.Pow as u16) && kLeft == ExprKind.Binary && (self.dae.getExprData1(left) as u16) == (BinOp.Pow as u16)) {
      return 0xffffffff;
    }
    if (!self.isRealExpr(left)) {
      left = self.wrapRealCast(left);
      kLeft = self.dae.getExprKind(left);
    }
    if (!self.isRealExpr(right)) {
      right = self.wrapRealCast(right);
      kRight = self.dae.getExprKind(right);
    }
  } else {
    // General Integer -> Real promotion
    if (self.isRealExpr(left) && !self.isRealExpr(right)) {
      right = self.wrapRealCast(right);
      kRight = self.dae.getExprKind(right);
    } else if (!self.isRealExpr(left) && self.isRealExpr(right)) {
      left = self.wrapRealCast(left);
      kLeft = self.dae.getExprKind(left);
    }
  }

  // Constant folding
  if (kLeft == ExprKind.RealLiteral && kRight == ExprKind.RealLiteral) {
    let v1 = self.dae.getExprRealValue(left);
    let v2 = self.dae.getExprRealValue(right);
    if (baseOp == (BinOp.Add as u16)) return self.dae.addRealLiteral(v1 + v2);
    if (baseOp == (BinOp.Sub as u16)) return self.dae.addRealLiteral(v1 - v2);
    if (baseOp == (BinOp.Mul as u16)) return self.dae.addRealLiteral(v1 * v2);
    if (baseOp == (BinOp.Div as u16)) {
      if (v2 != 0.0) return self.dae.addRealLiteral(v1 / v2);
    }
    if (baseOp == (BinOp.Pow as u16)) {
      if (v1 < 0.0 && Math.floor(v2) != v2) return 0xffffffff;
      return self.dae.addRealLiteral(Math.pow(v1, v2));
    }
    if (baseOp == (BinOp.Lt as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 < v2 ? 1 : 0);
    if (baseOp == (BinOp.Lte as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 <= v2 ? 1 : 0);
    if (baseOp == (BinOp.Gt as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 > v2 ? 1 : 0);
    if (baseOp == (BinOp.Gte as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 >= v2 ? 1 : 0);
    if (baseOp == (BinOp.Eq as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 == v2 ? 1 : 0);
    if (baseOp == (BinOp.Neq as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 != v2 ? 1 : 0);
  } else if (kLeft == ExprKind.IntLiteral && kRight == ExprKind.IntLiteral) {
    let v1 = self.dae.getExprData1(left) as i32;
    let v2 = self.dae.getExprData1(right) as i32;
    if (baseOp == (BinOp.Add as u16)) return self.dae.addIntLiteral(v1 + v2);
    if (baseOp == (BinOp.Sub as u16)) return self.dae.addIntLiteral(v1 - v2);
    if (baseOp == (BinOp.Mul as u16)) return self.dae.addIntLiteral(v1 * v2);
    if (baseOp == (BinOp.Div as u16)) {
      if (v2 != 0) return self.dae.addRealLiteral((v1 as f64) / (v2 as f64));
    }
    if (baseOp == (BinOp.Pow as u16)) {
      let f1 = v1 as f64;
      let f2 = v2 as f64;
      if (f1 < 0.0 && Math.floor(f2) != f2) return 0xffffffff;
      return self.dae.addRealLiteral(Math.pow(f1, f2));
    }
    if (baseOp == (BinOp.Lt as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 < v2 ? 1 : 0);
    if (baseOp == (BinOp.Lte as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 <= v2 ? 1 : 0);
    if (baseOp == (BinOp.Gt as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 > v2 ? 1 : 0);
    if (baseOp == (BinOp.Gte as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 >= v2 ? 1 : 0);
    if (baseOp == (BinOp.Eq as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 == v2 ? 1 : 0);
    if (baseOp == (BinOp.Neq as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 != v2 ? 1 : 0);
  } else if (kLeft == ExprKind.BoolLiteral && kRight == ExprKind.BoolLiteral) {
    let v1 = self.dae.getExprData1(left) != 0;
    let v2 = self.dae.getExprData1(right) != 0;
    if (baseOp == (BinOp.And as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, (v1 && v2) ? 1 : 0);
    if (baseOp == (BinOp.Or as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, (v1 || v2) ? 1 : 0);
    if (baseOp == (BinOp.Eq as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 == v2 ? 1 : 0);
    if (baseOp == (BinOp.Neq as u16)) return self.dae.addExpression(ExprKind.BoolLiteral, v1 != v2 ? 1 : 0);
  }

  // Algebraic zero & unit identities for scalar operands
  if (kLeft == ExprKind.RealLiteral && kRight != ExprKind.ArrayCtor) {
    let v1 = self.dae.getExprRealValue(left);
    if (v1 == 0.0) {
      if (baseOp == (BinOp.Add as u16)) return right;
      if (baseOp == (BinOp.Mul as u16)) return left;
    } else if (v1 == 1.0) {
      if (baseOp == (BinOp.Mul as u16)) return right;
    } else if (v1 == -1.0) {
      if (baseOp == (BinOp.Mul as u16)) return self.lowerUnary(UnaryOp.Negate as u16, right);
    }
  }
  if (kRight == ExprKind.RealLiteral && kLeft != ExprKind.ArrayCtor) {
    let v2 = self.dae.getExprRealValue(right);
    if (v2 == 0.0) {
      if (baseOp == (BinOp.Add as u16) || baseOp == (BinOp.Sub as u16)) return left;
      if (baseOp == (BinOp.Mul as u16)) return right;
    } else if (v2 == 1.0) {
      if (baseOp == (BinOp.Mul as u16) || baseOp == (BinOp.Div as u16)) return left;
    } else if (v2 == -1.0) {
      if (baseOp == (BinOp.Mul as u16) || baseOp == (BinOp.Div as u16)) return self.lowerUnary(UnaryOp.Negate as u16, left);
    }
  }
  if (kLeft == ExprKind.IntLiteral && kRight != ExprKind.ArrayCtor) {
    let iv1 = self.dae.getExprData1(left) as i32;
    if (iv1 == 1 && baseOp == (BinOp.Mul as u16)) return right;
    if (iv1 == -1 && baseOp == (BinOp.Mul as u16)) return self.lowerUnary(UnaryOp.Negate as u16, right);
  }
  if (kRight == ExprKind.IntLiteral && kLeft != ExprKind.ArrayCtor) {
    let iv2 = self.dae.getExprData1(right) as i32;
    if (iv2 == 1 && baseOp == (BinOp.Mul as u16)) return left;
    if (iv2 == -1 && baseOp == (BinOp.Mul as u16)) return self.lowerUnary(UnaryOp.Negate as u16, left);
  }

  // Fold associative numeric constants across multiplication: (c1 * x) * c2 or c1 * (c2 * x)
  if (baseOp == (BinOp.Mul as u16)) {
    let isLeftNum = kLeft == ExprKind.RealLiteral || kLeft == ExprKind.IntLiteral;
    let isRightNum = kRight == ExprKind.RealLiteral || kRight == ExprKind.IntLiteral;
    if (isRightNum && kLeft == ExprKind.Binary && (self.dae.getExprData1(left) as u16) == (BinOp.Mul as u16)) {
      let la = self.dae.getExprLeft(left);
      let lb = self.dae.getExprRight(left);
      let laK = self.dae.getExprKind(la);
      let lbK = self.dae.getExprKind(lb);
      if ((kRight == ExprKind.RealLiteral && (laK == ExprKind.RealLiteral || laK == ExprKind.IntLiteral)) ||
          (laK == ExprKind.RealLiteral && isRightNum)) {
        let c = self.lowerBinary(BinOp.Mul as u16, la, right);
        return self.lowerBinary(BinOp.Mul as u16, c, lb);
      }
      if ((kRight == ExprKind.RealLiteral && (lbK == ExprKind.RealLiteral || lbK == ExprKind.IntLiteral)) ||
          (lbK == ExprKind.RealLiteral && isRightNum)) {
        let c = self.lowerBinary(BinOp.Mul as u16, lb, right);
        return self.lowerBinary(BinOp.Mul as u16, c, la);
      }
    } else if (isLeftNum && kRight == ExprKind.Binary && (self.dae.getExprData1(right) as u16) == (BinOp.Mul as u16)) {
      let ra = self.dae.getExprLeft(right);
      let rb = self.dae.getExprRight(right);
      let raK = self.dae.getExprKind(ra);
      let rbK = self.dae.getExprKind(rb);
      if ((kLeft == ExprKind.RealLiteral && (raK == ExprKind.RealLiteral || raK == ExprKind.IntLiteral)) ||
          (raK == ExprKind.RealLiteral && isLeftNum)) {
        let c = self.lowerBinary(BinOp.Mul as u16, left, ra);
        return self.lowerBinary(BinOp.Mul as u16, c, rb);
      }
      if ((kLeft == ExprKind.RealLiteral && (rbK == ExprKind.RealLiteral || rbK == ExprKind.IntLiteral)) ||
          (rbK == ExprKind.RealLiteral && isLeftNum)) {
        let c = self.lowerBinary(BinOp.Mul as u16, left, rb);
        return self.lowerBinary(BinOp.Mul as u16, c, ra);
      }
    }
  }

  return self.dae.addBinaryExpr(baseOp, left, right);
}

export function eo_lowerUnary(self: WasmExprVisitor, op: u16, operand: u32): u32 {
  let k = self.dae.getExprKind(operand);
  if (op == (UnaryOp.Negate as u16)) {
    if (k == ExprKind.Negate) {
      return self.dae.getExprLeft(operand);
    }
    if (k == ExprKind.Unary && (self.dae.getExprData1(operand) as u16) == (UnaryOp.Negate as u16)) {
      return self.dae.getExprLeft(operand);
    }
  }
  if (k == ExprKind.RealLiteral && op == (UnaryOp.Negate as u16)) {
    let val = self.dae.getExprRealValue(operand);
    return self.dae.addRealLiteral(-val);
  }
  if (k == ExprKind.IntLiteral && op == (UnaryOp.Negate as u16)) {
    let val = self.dae.getExprData1(operand) as i32;
    return self.dae.addIntLiteral(-val);
  }
  if (k == ExprKind.BoolLiteral && op == (UnaryOp.Not as u16)) {
    let val = self.dae.getExprData1(operand) != 0;
    return self.dae.addExpression(ExprKind.BoolLiteral, val ? 0 : 1);
  }
  if (k == ExprKind.Name) {
    operand = resolveVarToArrayCtor(self.dae, self.dae.getStringPool(), operand, self.tempBuffer);
    k = self.dae.getExprKind(operand);
  }
  if (k == ExprKind.ArrayCtor && op == (UnaryOp.Negate as u16)) {
    let count = self.dae.getExprData1(operand);
    if (count > 0) {
      let start = self.tempBuffer.length;
      for (let i: u32 = 0; i < count; i++) {
        self.tempBuffer.push(0);
      }
      for (let i: u32 = 0; i < count; i++) {
        self.tempBuffer.set(start + i, self.lowerUnary(op, getArrayCtorElement(self.dae, operand, i)));
      }
      let res = addArrayCtorFromChunked(self.dae, self.tempBuffer, start, count);
      self.tempBuffer.length = start;
      return res;
    }
  }
  if (
    op == (UnaryOp.Negate as u16) &&
    isOmcNewInst() &&
    self.flattenerPtr != 0 &&
    changetype<ModelicaFlattener>(self.flattenerPtr).isOmcCompatibility
  ) {
    let cType = self.inferComplexTypeId(operand);
    if (cType != 0) {
      let uPool = self.dae.getStringPool();
      let fnId = uPool.concatIds(cType, internStaticString(uPool, "'-'.negate"));
      return self.dae.addExpression(ExprKind.Call, fnId, operand, 1);
    }
  }
  if (op == (UnaryOp.Negate as u16) && k == ExprKind.Binary) {
    let binOp = self.dae.getExprData1(operand) as u32;
    if (binOp == (BinOp.Mul as u32)) {
      let a = self.dae.getExprLeft(operand);
      let b = self.dae.getExprRight(operand);
      let negA = self.lowerUnary(UnaryOp.Negate as u16, a);
      return self.lowerBinary(BinOp.Mul as u16, negA, b);
    }
    if (binOp == (BinOp.Div as u32)) {
      let a = self.dae.getExprLeft(operand);
      let b = self.dae.getExprRight(operand);
      let negA = self.lowerUnary(UnaryOp.Negate as u16, a);
      return self.lowerBinary(BinOp.Div as u16, negA, b);
    }
  }
  return self.dae.addExpression(ExprKind.Unary, op as u32, operand);
}

export function eo_catArrays(self: WasmExprVisitor, catDim: u32, argsStart: u32, numArrs: u32): u32 {
  let pool = self.dae.getStringPool();
  let arrsStart = self.scratchBuffer.length;
  for (let i: u32 = 0; i < numArrs; i++) {
    let aid = self.tempBuffer.get(argsStart + i);
    aid = resolveVarToArrayCtor(self.dae, pool, aid, self.scratchBuffer);
    self.scratchBuffer.push(aid);
  }
  let resultId = self.catRecursive(catDim, arrsStart, numArrs);
  self.scratchBuffer.length = arrsStart;
  return resultId;
}

export function eo_catRecursive(self: WasmExprVisitor, dim: u32, arrsStart: u32, numArrs: u32): u32 {
  if (numArrs == 0) return 0xffffffff;
  if (numArrs == 1 && dim > 1) {
    return self.scratchBuffer.get(arrsStart);
  }
  if (dim == 1) {
    let resStart = self.tempBuffer.length;
    for (let i: u32 = 0; i < numArrs; i++) {
      let aid = self.scratchBuffer.get(arrsStart + i);
      if (self.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
        let count = self.dae.getExprData1(aid);
        for (let c: u32 = 0; c < count; c++) {
          self.tempBuffer.push(getArrayCtorElement(self.dae, aid, c));
        }
      } else {
        self.tempBuffer.push(aid);
      }
    }
    let totalCount = self.tempBuffer.length - resStart;
    let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, totalCount);
    self.tempBuffer.length = resStart;
    return ctorId;
  }

  let firstArr = self.scratchBuffer.get(arrsStart);
  if (self.dae.getExprKind(firstArr) != ExprKind.ArrayCtor) return 0xffffffff;
  let outerLen = self.dae.getExprData1(firstArr);
  for (let i: u32 = 1; i < numArrs; i++) {
    let aid = self.scratchBuffer.get(arrsStart + i);
    if (self.dae.getExprKind(aid) != ExprKind.ArrayCtor) return 0xffffffff;
    if (self.dae.getExprData1(aid) != outerLen) return 0xffffffff;
  }

  let resStart = self.tempBuffer.length;
  for (let i: u32 = 0; i < outerLen; i++) {
    let sliceStart = self.scratchBuffer.length;
    for (let a: u32 = 0; a < numArrs; a++) {
      let aid = self.scratchBuffer.get(arrsStart + a);
      let subElem = getArrayCtorElement(self.dae, aid, i);
      self.scratchBuffer.push(subElem);
    }
    let subCtorId = self.catRecursive(dim - 1, sliceStart, numArrs);
    self.scratchBuffer.length = sliceStart;
    if (subCtorId == 0xffffffff) {
      self.tempBuffer.length = resStart;
      return 0xffffffff;
    }
    self.tempBuffer.push(subCtorId);
  }
  let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, outerLen);
  self.tempBuffer.length = resStart;
  return ctorId;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  ExprKind,
  BinOp,
  UnaryOp,
} from "../dae";
import { ArenaStringPool } from "../string_pool";
import { isOmcNewInst } from "./state";
import { locIsNull, locFindMatchingDescendant } from "./cst";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  getPathLastPart,
} from "./strings";
import {
  getArrayCtorElement,
  addArrayCtorFromChunked,
  resolveVarToArrayCtor,
  evalNumberOfSymmetricBaseSystems,
  evalSymmetricOrientation,
  evalSymmetricOrientationMatrix,
  collectVectorElements,
} from "./arrays";
import { ModelicaFlattener } from "./kernel";
import { WasmExprVisitor } from "./expr-visitor";

export function ec_lowerArrayBuiltinCall(self: WasmExprVisitor, pool: ArenaStringPool, fnNameId: u32, argStart: u32, argCount: u32): u32 {
  // --- 4. Structural Array Enquiry & Construction Builtins (MLS §10.3) ---
  // Handles `size(A, [dim])` and `ndims(A)` by inspecting nested `ArrayCtor` nodes or registered variable shapes.
  if (poolMatchesSimple(pool, fnNameId, "size") && argCount >= 1) {
    let arrId = self.tempBuffer.get(argStart);
    let dim: u32 = 1;
    let hasDimArg = false;
    if (argCount >= 2) {
      let dimArg = self.tempBuffer.get(argStart + 1);
      if (self.dae.getExprKind(dimArg) == ExprKind.IntLiteral) {
        dim = self.dae.getExprData1(dimArg);
        hasDimArg = true;
      }
    }
    if (hasDimArg) {
      if (self.dae.getExprKind(arrId) == ExprKind.ArrayCtor) {
        if (dim == 1) {
          return self.dae.addIntLiteral(self.dae.getExprData1(arrId) as i32);
        } else if (dim == 2) {
          let firstElem = getArrayCtorElement(self.dae, arrId, 0);
          if (self.dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
            return self.dae.addIntLiteral(self.dae.getExprData1(firstElem) as i32);
          }
        } else if (dim == 3) {
          let firstElem = getArrayCtorElement(self.dae, arrId, 0);
          if (self.dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
            let subElem = getArrayCtorElement(self.dae, firstElem, 0);
            if (self.dae.getExprKind(subElem) == ExprKind.ArrayCtor) {
              return self.dae.addIntLiteral(self.dae.getExprData1(subElem) as i32);
            }
          }
        }
      } else if (self.dae.getExprKind(arrId) == ExprKind.Name) {
        let nameId = self.resolveVarName(self.dae.getExprData1(arrId));
        if (self.hasArrayShape(nameId)) {
          let n = self.getArrayNDims(nameId);
          if (dim <= n) {
            let s = self.getArrayShapeDim(nameId, dim);
            return self.dae.addIntLiteral(s as i32);
          }
        }
        let s = self.getArrayShapeDim(nameId, dim);
        if (s == 0) {
          let vIdx = self.dae.lookupVariableByName(nameId);
          if (vIdx >= 0) {
            s = self.dae.getVarShapeDim(vIdx as u32, dim - 1) as u32;
          } else {
            let test1 = concatArrayIndex1D(pool, nameId, 1);
            if (self.dae.lookupVariableByName(test1) >= 0) {
              if (dim == 1) {
                let count: u32 = 1;
                while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, count + 1)) >= 0) {
                  count++;
                }
                s = count;
              }
            }
          }
        }
        if (s > 0) return self.dae.addIntLiteral(s as i32);
        if (self.flattenerPtr != 0) {
          let flSize = changetype<ModelicaFlattener>(self.flattenerPtr);
          if (!locIsNull(flSize.currentClassLoc)) {
            let rawNameId = self.dae.getExprData1(arrId);
            let clsDim = flSize.evalConstantDimInClass(flSize.currentClassLoc, rawNameId, dim as i32, pool);
            if (clsDim < 0 && nameId != rawNameId) {
              clsDim = flSize.evalConstantDimInClass(flSize.currentClassLoc, nameId, dim as i32, pool);
            }
            if (clsDim >= 0) return self.dae.addIntLiteral(clsDim);
          }
        }
      }
    } else {
      // size(A) without dim returns Integer[:] vector with all dimensions
      let d1: u32 = 0;
      let d2: u32 = 0;
      let d3: u32 = 0;
      if (self.dae.getExprKind(arrId) == ExprKind.ArrayCtor) {
        d1 = self.dae.getExprData1(arrId);
        if (d1 > 0) {
          let e0 = getArrayCtorElement(self.dae, arrId, 0);
          if (self.dae.getExprKind(e0) == ExprKind.ArrayCtor) {
            d2 = self.dae.getExprData1(e0);
            if (d2 > 0) {
              let e00 = getArrayCtorElement(self.dae, e0, 0);
              if (self.dae.getExprKind(e00) == ExprKind.ArrayCtor) {
                d3 = self.dae.getExprData1(e00);
              }
            }
          }
        }
      } else if (self.dae.getExprKind(arrId) == ExprKind.Name) {
        let nameId = self.resolveVarName(self.dae.getExprData1(arrId));
        d1 = self.getArrayShapeDim(nameId, 1);
        d2 = self.getArrayShapeDim(nameId, 2);
        d3 = self.getArrayShapeDim(nameId, 3);
        if (d1 == 0) {
          let vIdx = self.dae.lookupVariableByName(nameId);
          if (vIdx >= 0) {
            d1 = self.dae.getVarShapeDim(vIdx as u32, 0) as u32;
            d2 = self.dae.getVarShapeDim(vIdx as u32, 1) as u32;
          } else {
            let test1 = concatArrayIndex1D(pool, nameId, 1);
            if (self.dae.lookupVariableByName(test1) >= 0) {
              let count: u32 = 1;
              while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, count + 1)) >= 0) {
                count++;
              }
              d1 = count;
            }
          }
        }
      }
      if (d1 > 0) {
        let sStart = self.tempBuffer.length;
        self.tempBuffer.push(self.dae.addIntLiteral(d1 as i32));
        let totalDims: u32 = 1;
        if (d2 > 0) {
          self.tempBuffer.push(self.dae.addIntLiteral(d2 as i32));
          totalDims = 2;
          if (d3 > 0) {
            self.tempBuffer.push(self.dae.addIntLiteral(d3 as i32));
            totalDims = 3;
          }
        }
        let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, sStart, totalDims);
        self.tempBuffer.length = sStart;
        return ctorId;
      }
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "ndims") && argCount == 1) {
    let arrId = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(arrId) == ExprKind.ArrayCtor) {
      let firstElem = getArrayCtorElement(self.dae, arrId, 0);
      if (self.dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
        let subElem = getArrayCtorElement(self.dae, firstElem, 0);
        if (self.dae.getExprKind(subElem) == ExprKind.ArrayCtor) {
          return self.dae.addIntLiteral(3);
        }
        return self.dae.addIntLiteral(2);
      }
      return self.dae.addIntLiteral(1);
    } else if (self.dae.getExprKind(arrId) == ExprKind.Name) {
      let nameId = self.resolveVarName(self.dae.getExprData1(arrId));
      let nd = self.getArrayNDims(nameId);
      if (nd > 0) return self.dae.addIntLiteral(nd as i32);
    }
  }

  // --- 4b. Constant Array Generators (`zeros`, `ones`, `fill`, `identity`, `linspace`) ---
  // Materializes 1D, 2D, and 3D nested `ArrayCtor` trees directly in linear memory.
  if (poolMatchesSimple(pool, fnNameId, "zeros") && argCount >= 1) {
    let a0 = self.tempBuffer.get(argStart);
    let d1Val = self.evalConstIntArg(a0);
    if (d1Val >= 0 && d1Val <= 65536) {
      let d1 = d1Val as u32;
      if (argCount == 1) {
        let zStart = self.tempBuffer.length;
        let zeroLit = self.dae.addIntLiteral(0);
        for (let i: u32 = 0; i < d1; i++) self.tempBuffer.push(zeroLit);
        let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, zStart, d1);
        self.tempBuffer.length = zStart;
        return ctorId;
      } else if (argCount == 2) {
        let a1 = self.tempBuffer.get(argStart + 1);
        let d2Val = self.evalConstIntArg(a1);
        if (d2Val >= 0 && (d1 as u64) * (d2Val as u64) <= 65536) {
          let d2 = d2Val as u32;
          let zStart = self.tempBuffer.length;
          let zeroLit = self.dae.addIntLiteral(0);
          for (let j: u32 = 0; j < d2; j++) self.tempBuffer.push(zeroLit);
          let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, zStart, d2);
          self.tempBuffer.length = zStart;
          for (let i: u32 = 0; i < d1; i++) self.tempBuffer.push(rowCtorId);
          let matCtorId = d1 == 0 ? self.dae.addExpression(ExprKind.ArrayCtor, 0, rowCtorId, 0xffffffff) : addArrayCtorFromChunked(self.dae, self.tempBuffer, zStart, d1);
          self.tempBuffer.length = zStart;
          return matCtorId;
        }
      } else if (argCount == 3) {
        let a1 = self.tempBuffer.get(argStart + 1);
        let a2 = self.tempBuffer.get(argStart + 2);
        let d2Val = self.evalConstIntArg(a1);
        let d3Val = self.evalConstIntArg(a2);
        if (d2Val >= 0 && d3Val >= 0 && (d1 as u64) * (d2Val as u64) * (d3Val as u64) <= 65536) {
          let d2 = d2Val as u32;
          let d3 = d3Val as u32;
          let zStart = self.tempBuffer.length;
          let zeroLit = self.dae.addIntLiteral(0);
          for (let k: u32 = 0; k < d3; k++) self.tempBuffer.push(zeroLit);
          let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, zStart, d3);
          self.tempBuffer.length = zStart;
          for (let j: u32 = 0; j < d2; j++) self.tempBuffer.push(rowCtorId);
          let matCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, zStart, d2);
          self.tempBuffer.length = zStart;
          for (let i: u32 = 0; i < d1; i++) self.tempBuffer.push(matCtorId);
          let cubeCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, zStart, d1);
          self.tempBuffer.length = zStart;
          return cubeCtorId;
        }
      }
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "ones") && argCount >= 1) {
    let a0 = self.tempBuffer.get(argStart);
    let d1Val = self.evalConstIntArg(a0);
    if (d1Val >= 0 && d1Val <= 65536) {
      let d1 = d1Val as u32;
      let oneLit = self.dae.addIntLiteral(1);
      if (argCount == 1) {
        let oStart = self.tempBuffer.length;
        for (let i: u32 = 0; i < d1; i++) self.tempBuffer.push(oneLit);
        let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, oStart, d1);
        self.tempBuffer.length = oStart;
        return ctorId;
      } else if (argCount == 2) {
        let a1 = self.tempBuffer.get(argStart + 1);
        let d2Val = self.evalConstIntArg(a1);
        if (d2Val >= 0 && (d1 as u64) * (d2Val as u64) <= 65536) {
          let d2 = d2Val as u32;
          let oStart = self.tempBuffer.length;
          for (let j: u32 = 0; j < d2; j++) self.tempBuffer.push(oneLit);
          let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, oStart, d2);
          self.tempBuffer.length = oStart;
          for (let i: u32 = 0; i < d1; i++) self.tempBuffer.push(rowCtorId);
          let matCtorId = d1 == 0 ? self.dae.addExpression(ExprKind.ArrayCtor, 0, rowCtorId, 0xffffffff) : addArrayCtorFromChunked(self.dae, self.tempBuffer, oStart, d1);
          self.tempBuffer.length = oStart;
          return matCtorId;
        }
      }
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "fill") && argCount >= 2 && argCount <= 9) {
    let valId = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(valId) == ExprKind.Name) {
      valId = resolveVarToArrayCtor(self.dae, pool, valId, self.tempBuffer);
    }
    let nDims: u32 = argCount - 1;
    let dimsStart = self.tempBuffer.length;
    let prod: u64 = 1;
    let dimsValid = true;
    for (let k: u32 = 0; k < nDims; k++) {
      let a = self.tempBuffer.get(argStart + 1 + k);
      let dVal = self.evalConstIntArg(a);
      if (dVal < 0) {
        dimsValid = false;
        break;
      }
      let dU = dVal as u32;
      if (dU > 0) {
        prod *= (dU as u64);
        if (prod > 65536) {
          dimsValid = false;
          break;
        }
      }
      self.tempBuffer.push(dU);
    }
    if (dimsValid) {
      let curElem = valId;
      for (let k: i32 = (nDims as i32) - 1; k >= 0; k--) {
        let dim = self.tempBuffer.get(dimsStart + (k as u32));
        if (dim == 0) {
          curElem = self.dae.addExpression(ExprKind.ArrayCtor, 0, curElem, 0xffffffff);
        } else {
          let fStart = self.tempBuffer.length;
          for (let i: u32 = 0; i < dim; i++) self.tempBuffer.push(curElem);
          curElem = addArrayCtorFromChunked(self.dae, self.tempBuffer, fStart, dim);
          self.tempBuffer.length = fStart;
        }
      }
      self.tempBuffer.length = dimsStart;
      return curElem;
    }
    self.tempBuffer.length = dimsStart;
  }

  if (poolMatchesSimple(pool, fnNameId, "identity") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    let nVal = self.evalConstIntArg(a0);
    if (nVal >= 0 && nVal <= 256) {
      let n = nVal as u32;
      let matStart = self.tempBuffer.length;
      let zeroLit = self.dae.addIntLiteral(0);
      let oneLit = self.dae.addIntLiteral(1);
      for (let i: u32 = 0; i < n; i++) {
        let rowStart = self.tempBuffer.length;
        for (let j: u32 = 0; j < n; j++) {
          self.tempBuffer.push(i == j ? oneLit : zeroLit);
        }
        let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, n);
        self.tempBuffer.length = rowStart;
        self.tempBuffer.push(rowCtorId);
      }
      let matCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, n);
      self.tempBuffer.length = matStart;
      return matCtorId;
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "linspace") && argCount == 3) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    let a2 = self.tempBuffer.get(argStart + 2);
    let nVal = self.evalConstIntArg(a2);
    if (nVal >= 1 && nVal <= 65536) {
      let n = nVal as u32;
      let x1 = self.castToReal(a0);
      let x2 = self.castToReal(a1);
      let k0 = self.dae.getExprKind(x1);
      let k1 = self.dae.getExprKind(x2);
      if (k0 == ExprKind.RealLiteral && k1 == ExprKind.RealLiteral) {
        let v1 = self.dae.getExprRealValue(x1);
        let v2 = self.dae.getExprRealValue(x2);
        if (n == 1) {
          let lStart = self.tempBuffer.length;
          self.tempBuffer.push(self.dae.addRealLiteral(v1));
          let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, lStart, 1);
          self.tempBuffer.length = lStart;
          return ctorId;
        } else {
          let step = (v2 - v1) / ((n - 1) as f64);
          let lStart = self.tempBuffer.length;
          for (let i: u32 = 0; i < n; i++) {
            self.tempBuffer.push(self.dae.addRealLiteral(v1 + (i as f64) * step));
          }
          let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, lStart, n);
          self.tempBuffer.length = lStart;
          return ctorId;
        }
      } else {
        if (n == 1) {
          let lStart = self.tempBuffer.length;
          self.tempBuffer.push(x1);
          let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, lStart, 1);
          self.tempBuffer.length = lStart;
          return ctorId;
        } else {
          let isZeroStart = k0 == ExprKind.RealLiteral && self.dae.getExprRealValue(x1) == 0.0;
          let span = isZeroStart ? x2 : self.lowerBinary(BinOp.Sub as u16, x2, x1);
          let lStart = self.tempBuffer.length;
          for (let i: u32 = 0; i < n; i++) {
            let elemId: u32;
            if (i == 0) {
              elemId = x1;
            } else if (i == n - 1) {
              elemId = x2;
            } else {
              let frac = self.dae.addRealLiteral((i as f64) / ((n - 1) as f64));
              let scaled = self.lowerBinary(BinOp.Mul as u16, span, frac);
              elemId = isZeroStart ? scaled : self.lowerBinary(BinOp.Add as u16, x1, scaled);
            }
            self.tempBuffer.push(elemId);
          }
          let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, lStart, n);
          self.tempBuffer.length = lStart;
          return ctorId;
        }
      }
    }
  }

  // --- 4c. Array Reshaping, Linear Algebra & Concatenation (`scalar`, `vector`, `matrix`, `cross`, `skew`, `cat`, `array`) ---
  if (poolMatchesSimple(pool, fnNameId, "scalar") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    let a0Arr = a0;
    if (self.dae.getExprKind(a0Arr) == ExprKind.Name) {
      a0Arr = resolveVarToArrayCtor(self.dae, pool, a0Arr, self.tempBuffer);
    }
    if (self.dae.getExprKind(a0Arr) != ExprKind.ArrayCtor) return 0xffffffff;
    while (self.dae.getExprKind(a0Arr) == ExprKind.ArrayCtor) {
      if (self.dae.getExprData1(a0Arr) != 1) return 0xffffffff;
      a0Arr = getArrayCtorElement(self.dae, a0Arr, 0);
    }
    return a0Arr;
  }

  if (poolMatchesSimple(pool, fnNameId, "vector") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    let a0Arr = a0;
    if (self.dae.getExprKind(a0Arr) == ExprKind.Name) {
      a0Arr = resolveVarToArrayCtor(self.dae, pool, a0Arr, self.tempBuffer);
    }
    if (self.dae.getExprKind(a0Arr) == ExprKind.ArrayCtor) {
      let vecStart = self.tempBuffer.length;
      if (collectVectorElements(self.dae, a0Arr, self.tempBuffer, false)) {
        let vecCount = self.tempBuffer.length - vecStart;
        let vecCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, vecStart, vecCount);
        self.tempBuffer.length = vecStart;
        return vecCtorId;
      }
      self.tempBuffer.length = vecStart;
      return 0xffffffff;
    }
    // Scalar argument: vector(1) -> {1}
    let vecStart = self.tempBuffer.length;
    self.tempBuffer.push(a0);
    let vecCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, vecStart, 1);
    self.tempBuffer.length = vecStart;
    return vecCtorId;
  }

  if (poolMatchesSimple(pool, fnNameId, "pure") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.Call) {
      return a0;
    }
    return 0xffffffff;
  }

  if (poolMatchesSimple(pool, fnNameId, "promote") && argCount == 2) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    if (self.dae.getExprKind(a0) == ExprKind.Name) {
      a0 = resolveVarToArrayCtor(self.dae, pool, a0, self.tempBuffer);
    }
    let targetRank: i32 = -1;
    if (self.dae.getExprKind(a1) == ExprKind.IntLiteral) {
      targetRank = self.dae.getExprData1(a1) as i32;
    }
    if (targetRank >= 0) {
      let curRank: i32 = 0;
      let probe = a0;
      while (self.dae.getExprKind(probe) == ExprKind.ArrayCtor) {
        curRank++;
        if (self.dae.getExprData1(probe) == 0) break;
        probe = getArrayCtorElement(self.dae, probe, 0);
      }
      let res = a0;
      while (curRank < targetRank) {
        let pStart = self.tempBuffer.length;
        self.tempBuffer.push(res);
        res = addArrayCtorFromChunked(self.dae, self.tempBuffer, pStart, 1);
        self.tempBuffer.length = pStart;
        curRank++;
      }
      return res;
    }
    return 0xffffffff;
  }

  if (
    (poolMatchesSimple(pool, fnNameId, "der") || poolMatchesSimple(pool, fnNameId, "edge")) &&
    argCount == 1
  ) {
    let a0 = self.tempBuffer.get(argStart);
    let a0Arr = a0;
    if (self.dae.getExprKind(a0Arr) == ExprKind.Name) {
      a0Arr = resolveVarToArrayCtor(self.dae, pool, a0Arr, self.tempBuffer);
    }
    if (self.dae.getExprKind(a0Arr) == ExprKind.ArrayCtor) {
      let isDer = poolMatchesSimple(pool, fnNameId, "der");
      let n = self.dae.getExprData1(a0Arr);
      let outStart = self.tempBuffer.length;
      for (let i: u32 = 0; i < n; i++) {
        let el = getArrayCtorElement(self.dae, a0Arr, i);
        let ek = self.dae.getExprKind(el);
        if (ek == ExprKind.ArrayCtor) {
          let m = self.dae.getExprData1(el);
          let rowStart = self.tempBuffer.length;
          for (let j: u32 = 0; j < m; j++) {
            let subEl = getArrayCtorElement(self.dae, el, j);
            let sek = self.dae.getExprKind(subEl);
            if (isDer && (sek == ExprKind.IntLiteral || sek == ExprKind.RealLiteral)) {
              self.tempBuffer.push(self.dae.addRealLiteral(0.0));
            } else {
              self.tempBuffer.push(self.dae.addCall(fnNameId as i32, subEl, 1));
            }
          }
          let rowCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, m);
          self.tempBuffer.length = rowStart;
          self.tempBuffer.push(rowCtor);
        } else if (isDer && (ek == ExprKind.IntLiteral || ek == ExprKind.RealLiteral)) {
          self.tempBuffer.push(self.dae.addRealLiteral(0.0));
        } else {
          self.tempBuffer.push(self.dae.addCall(fnNameId as i32, el, 1));
        }
      }
      let resCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, outStart, n);
      self.tempBuffer.length = outStart;
      return resCtor;
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "symmetric") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.Name) {
      a0 = resolveVarToArrayCtor(self.dae, pool, a0, self.tempBuffer);
    }
    if (self.dae.getExprKind(a0) == ExprKind.ArrayCtor) {
      let n = self.dae.getExprData1(a0);
      if (n > 0) {
        let row0 = getArrayCtorElement(self.dae, a0, 0);
        if (self.dae.getExprKind(row0) == ExprKind.ArrayCtor && self.dae.getExprData1(row0) == n) {
          let valid = true;
          for (let i: u32 = 1; i < n; i++) {
            let r = getArrayCtorElement(self.dae, a0, i);
            if (self.dae.getExprKind(r) != ExprKind.ArrayCtor || self.dae.getExprData1(r) != n) {
              valid = false;
              break;
            }
          }
          if (valid) {
            let outerStart = self.tempBuffer.length;
            for (let i: u32 = 0; i < n; i++) {
              let rowI = getArrayCtorElement(self.dae, a0, i);
              let innerStart = self.tempBuffer.length;
              for (let j: u32 = 0; j < n; j++) {
                if (i <= j) {
                  self.tempBuffer.push(getArrayCtorElement(self.dae, rowI, j));
                } else {
                  let rowJ = getArrayCtorElement(self.dae, a0, j);
                  self.tempBuffer.push(getArrayCtorElement(self.dae, rowJ, i));
                }
              }
              let newRowId = addArrayCtorFromChunked(self.dae, self.tempBuffer, innerStart, n);
              self.tempBuffer.length = innerStart;
              self.tempBuffer.push(newRowId);
            }
            let matId = addArrayCtorFromChunked(self.dae, self.tempBuffer, outerStart, n);
            self.tempBuffer.length = outerStart;
            return matId;
          }
        }
      }
    }
    return 0xffffffff;
  }

  if (poolMatchesSimple(pool, fnNameId, "outerProduct") && argCount == 2) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    if (self.dae.getExprKind(a0) == ExprKind.Name) {
      a0 = resolveVarToArrayCtor(self.dae, pool, a0, self.tempBuffer);
    }
    if (self.dae.getExprKind(a1) == ExprKind.Name) {
      a1 = resolveVarToArrayCtor(self.dae, pool, a1, self.tempBuffer);
    }
    if (self.dae.getExprKind(a0) == ExprKind.ArrayCtor && self.dae.getExprKind(a1) == ExprKind.ArrayCtor) {
      let m = self.dae.getExprData1(a0);
      let n = self.dae.getExprData1(a1);
      let outerStart = self.tempBuffer.length;
      for (let i: u32 = 0; i < m; i++) {
        let ui = getArrayCtorElement(self.dae, a0, i);
        let innerStart = self.tempBuffer.length;
        for (let j: u32 = 0; j < n; j++) {
          let vj = getArrayCtorElement(self.dae, a1, j);
          let prod = self.lowerBinary(BinOp.Mul as u16, ui, vj);
          self.tempBuffer.push(prod);
        }
        let rowId = addArrayCtorFromChunked(self.dae, self.tempBuffer, innerStart, n);
        self.tempBuffer.length = innerStart;
        self.tempBuffer.push(rowId);
      }
      let matId = addArrayCtorFromChunked(self.dae, self.tempBuffer, outerStart, m);
      self.tempBuffer.length = outerStart;
      return matId;
    }
    return 0xffffffff;
  }

  if (poolMatchesSimple(pool, fnNameId, "transpose") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.Name) {
      a0 = resolveVarToArrayCtor(self.dae, pool, a0, self.tempBuffer);
    }
    if (self.dae.getExprKind(a0) == ExprKind.ArrayCtor) {
      let rows = self.dae.getExprData1(a0);
      if (rows > 0) {
        let row0 = getArrayCtorElement(self.dae, a0, 0);
        if (self.dae.getExprKind(row0) == ExprKind.ArrayCtor) {
          let cols = self.dae.getExprData1(row0);
          if (cols > 0) {
            let valid = true;
            for (let i: u32 = 1; i < rows; i++) {
              let r = getArrayCtorElement(self.dae, a0, i);
              if (self.dae.getExprKind(r) != ExprKind.ArrayCtor || self.dae.getExprData1(r) != cols) {
                valid = false;
                break;
              }
            }
            if (valid) {
              let outerStart = self.tempBuffer.length;
              for (let j: u32 = 0; j < cols; j++) {
                let innerStart = self.tempBuffer.length;
                for (let i: u32 = 0; i < rows; i++) {
                  let rowI = getArrayCtorElement(self.dae, a0, i);
                  self.tempBuffer.push(getArrayCtorElement(self.dae, rowI, j));
                }
                let newRow = addArrayCtorFromChunked(self.dae, self.tempBuffer, innerStart, rows);
                self.tempBuffer.length = innerStart;
                self.tempBuffer.push(newRow);
              }
              let matId = addArrayCtorFromChunked(self.dae, self.tempBuffer, outerStart, cols);
              self.tempBuffer.length = outerStart;
              return matId;
            }
          }
        }
      }
    }
    return 0xffffffff;
  }

  if (poolMatchesSimple(pool, fnNameId, "diagonal") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.Name) {
      a0 = resolveVarToArrayCtor(self.dae, pool, a0, self.tempBuffer);
    }
    if (self.dae.getExprKind(a0) == ExprKind.ArrayCtor) {
      let n = self.dae.getExprData1(a0);
      if (n > 0) {
        let firstElem = getArrayCtorElement(self.dae, a0, 0);
        let isReal = self.isRealExpr(firstElem);
        let zeroExpr = isReal ? self.dae.addRealLiteral(0.0) : self.dae.addIntLiteral(0);
        let outerStart = self.tempBuffer.length;
        for (let i: u32 = 0; i < n; i++) {
          let innerStart = self.tempBuffer.length;
          for (let j: u32 = 0; j < n; j++) {
            self.tempBuffer.push(i == j ? getArrayCtorElement(self.dae, a0, i) : zeroExpr);
          }
          let rowId = addArrayCtorFromChunked(self.dae, self.tempBuffer, innerStart, n);
          self.tempBuffer.length = innerStart;
          self.tempBuffer.push(rowId);
        }
        let matId = addArrayCtorFromChunked(self.dae, self.tempBuffer, outerStart, n);
        self.tempBuffer.length = outerStart;
        return matId;
      }
    }
    return 0xffffffff;
  }

  if (poolMatchesSimple(pool, fnNameId, "matrix") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    let a0Arr = a0;
    if (self.dae.getExprKind(a0Arr) == ExprKind.Name) {
      a0Arr = resolveVarToArrayCtor(self.dae, pool, a0Arr, self.tempBuffer);
    }
    if (self.dae.getExprKind(a0Arr) == ExprKind.ArrayCtor) {
      let count = self.dae.getExprData1(a0Arr);
      if (count > 0) {
        let firstElem = getArrayCtorElement(self.dae, a0Arr, 0);
        if (self.dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
          let subCount = self.dae.getExprData1(firstElem);
          if (subCount > 0) {
            let subFirst = getArrayCtorElement(self.dae, firstElem, 0);
            if (self.dae.getExprKind(subFirst) == ExprKind.ArrayCtor) {
              if (self.dae.getExprData1(subFirst) == 1) {
                let matStart = self.tempBuffer.length;
                for (let i: u32 = 0; i < count; i++) {
                  let rowExpr = getArrayCtorElement(self.dae, a0Arr, i);
                  let rCount = self.dae.getExprData1(rowExpr);
                  let rStart = self.tempBuffer.length;
                  for (let j: u32 = 0; j < rCount; j++) {
                    let cellExpr = getArrayCtorElement(self.dae, rowExpr, j);
                    self.tempBuffer.push(getArrayCtorElement(self.dae, cellExpr, 0));
                  }
                  let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, rStart, rCount);
                  self.tempBuffer.length = rStart;
                  self.tempBuffer.push(rowCtorId);
                }
                let matCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, count);
                self.tempBuffer.length = matStart;
                return matCtorId;
              }
              return 0xffffffff;
            }
          }
          return a0Arr;
        }
        let matStart = self.tempBuffer.length;
        for (let i: u32 = 0; i < count; i++) {
          let elem = getArrayCtorElement(self.dae, a0Arr, i);
          let rowStart = self.tempBuffer.length;
          self.tempBuffer.push(elem);
          let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, 1);
          self.tempBuffer.length = rowStart;
          self.tempBuffer.push(rowCtorId);
        }
        let matCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, count);
        self.tempBuffer.length = matStart;
        return matCtorId;
      }
    } else {
      // Scalar to 1x1 matrix {{a0}}
      let rowStart = self.tempBuffer.length;
      self.tempBuffer.push(a0);
      let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, 1);
      self.tempBuffer.length = rowStart;
      self.tempBuffer.push(rowCtorId);
      let matCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, 1);
      self.tempBuffer.length = rowStart;
      return matCtorId;
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "cross") && argCount == 2) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    if (self.dae.getExprKind(a0) == ExprKind.Name) a0 = resolveVarToArrayCtor(self.dae, pool, a0, self.tempBuffer);
    if (self.dae.getExprKind(a1) == ExprKind.Name) a1 = resolveVarToArrayCtor(self.dae, pool, a1, self.tempBuffer);
    if (self.dae.getExprKind(a0) == ExprKind.ArrayCtor && self.dae.getExprKind(a1) == ExprKind.ArrayCtor) {
      if (self.dae.getExprData1(a0) == 3 && self.dae.getExprData1(a1) == 3) {
        let x0 = getArrayCtorElement(self.dae, a0, 0);
        let x1 = getArrayCtorElement(self.dae, a0, 1);
        let x2 = getArrayCtorElement(self.dae, a0, 2);
        let y0 = getArrayCtorElement(self.dae, a1, 0);
        let y1 = getArrayCtorElement(self.dae, a1, 1);
        let y2 = getArrayCtorElement(self.dae, a1, 2);
        if (!self.isRealExpr(x0)) x0 = self.wrapRealCast(x0);
        if (!self.isRealExpr(x1)) x1 = self.wrapRealCast(x1);
        if (!self.isRealExpr(x2)) x2 = self.wrapRealCast(x2);
        if (!self.isRealExpr(y0)) y0 = self.wrapRealCast(y0);
        if (!self.isRealExpr(y1)) y1 = self.wrapRealCast(y1);
        if (!self.isRealExpr(y2)) y2 = self.wrapRealCast(y2);
        let z0 = self.lowerBinary(BinOp.Sub as u16, self.lowerBinary(BinOp.Mul as u16, x1, y2), self.lowerBinary(BinOp.Mul as u16, x2, y1));
        let z1 = self.lowerBinary(BinOp.Sub as u16, self.lowerBinary(BinOp.Mul as u16, x2, y0), self.lowerBinary(BinOp.Mul as u16, x0, y2));
        let z2 = self.lowerBinary(BinOp.Sub as u16, self.lowerBinary(BinOp.Mul as u16, x0, y1), self.lowerBinary(BinOp.Mul as u16, x1, y0));
        let cStart = self.tempBuffer.length;
        self.tempBuffer.push(z0);
        self.tempBuffer.push(z1);
        self.tempBuffer.push(z2);
        let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, cStart, 3);
        self.tempBuffer.length = cStart;
        return ctorId;
      }
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "delay") && (argCount == 2 || argCount == 3)) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    let a2 = argCount == 3 ? self.tempBuffer.get(argStart + 2) : a1;
    if (!self.isRealExpr(a0)) a0 = self.wrapRealCast(a0);
    if (!self.isRealExpr(a1)) a1 = self.wrapRealCast(a1);
    if (!self.isRealExpr(a2)) a2 = self.wrapRealCast(a2);
    if (self.dae.getExprKind(a1) == ExprKind.RealLiteral && self.dae.getExprRealValue(a1) == 0.0) {
      return a0;
    }
    let callId = self.dae.addExpression(ExprKind.Call, fnNameId, a0, 3);
    self.dae.addExpression(ExprKind.Tuple, 0, a1, 0);
    self.dae.addExpression(ExprKind.Tuple, 0, a2, 0);
    return callId;
  }

  if (poolMatchesSimple(pool, fnNameId, "Clock") && argCount == 2 && self.flattenerPtr != 0) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    if (self.isIntExpr(a1) && self.dae.getExprKind(a1) != ExprKind.IntLiteral) {
      let flattener = changetype<ModelicaFlattener>(self.flattenerPtr);
      if (flattener.evalConstScalar(a1, 0, true, false)) {
        a1 = self.dae.addIntLiteral(Math.round(flattener.scalarOutVal) as i32);
        let callId = self.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
        self.dae.addExpression(ExprKind.Tuple, 0, a1, 0);
        return callId;
      }
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "Clock") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.isIntExpr(a0)) {
      let oneInt = self.dae.addIntLiteral(1);
      let callId = self.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
      self.dae.addExpression(ExprKind.Tuple, 0, oneInt, 0);
      return callId;
    }
    let a0Kind = self.dae.getExprKind(a0);
    let isBoolArg = a0Kind == ExprKind.BoolLiteral;
    if (!isBoolArg && a0Kind == ExprKind.Binary) {
      let op = self.dae.getExprData1(a0) as u16;
      isBoolArg = op == (BinOp.Lt as u16) || op == (BinOp.Lte as u16) ||
                  op == (BinOp.Gt as u16) || op == (BinOp.Gte as u16) ||
                  op == (BinOp.Eq as u16) || op == (BinOp.Neq as u16) ||
                  op == (BinOp.And as u16) || op == (BinOp.Or as u16);
    } else if (!isBoolArg && a0Kind == ExprKind.Name) {
      let v = self.dae.lookupVariableByName(self.resolveVarName(self.dae.getExprData1(a0)));
      if (v >= 0 && self.dae.getVarType(v as u32) == (VarType.Boolean as i32)) isBoolArg = true;
    }
    if (isBoolArg) {
      let zeroReal = self.dae.addRealLiteral(0.0);
      let callId = self.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
      self.dae.addExpression(ExprKind.Tuple, 0, zeroReal, 0);
      return callId;
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "backSample") && argCount == 2) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    let oneInt = self.dae.addIntLiteral(1);
    let callId = self.dae.addExpression(ExprKind.Call, fnNameId, a0, 3);
    self.dae.addExpression(ExprKind.Tuple, 0, a1, 0);
    self.dae.addExpression(ExprKind.Tuple, 0, oneInt, 0);
    return callId;
  }

  if (poolMatchesSimple(pool, fnNameId, "sample") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    let clockId = internStaticString(pool, "Clock");
    let clockCall = self.dae.addExpression(ExprKind.Call, clockId, 0xffffffff, 0);
    let callId = self.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
    self.dae.addExpression(ExprKind.Tuple, 0, clockCall, 0);
    return callId;
  }

  if (poolMatchesSimple(pool, fnNameId, "shiftSample") && argCount == 2) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    let oneInt = self.dae.addIntLiteral(1);
    let callId = self.dae.addExpression(ExprKind.Call, fnNameId, a0, 3);
    self.dae.addExpression(ExprKind.Tuple, 0, a1, 0);
    self.dae.addExpression(ExprKind.Tuple, 0, oneInt, 0);
    return callId;
  }

  if ((poolMatchesSimple(pool, fnNameId, "subSample") || poolMatchesSimple(pool, fnNameId, "superSample")) && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    let zeroInt = self.dae.addIntLiteral(0);
    let callId = self.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
    self.dae.addExpression(ExprKind.Tuple, 0, zeroInt, 0);
    return callId;
  }

  if (self.flattenerPtr != 0 && pool.hasDot(fnNameId)) {
    let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
    let fnLoc = fl.findClassLoc(fl.currentClassLoc, fnNameId, pool);
    if (locIsNull(fnLoc)) fnLoc = fl.findClassLoc(fl.rootProgramLoc, fnNameId, pool);
    if (
      !locIsNull(fnLoc) &&
      !locIsNull(locFindMatchingDescendant(fnLoc, "external")) &&
      !locIsNull(locFindMatchingDescendant(fnLoc, "\"builtin\""))
    ) {
      let shortFnId = getPathLastPart(pool, fnNameId);
      let callId = self.dae.addExpression(ExprKind.Call, shortFnId, argCount > 0 ? self.tempBuffer.get(argStart) : 0xffffffff, argCount);
      for (let i: u32 = 1; i < argCount; i++) {
        self.dae.addExpression(ExprKind.Tuple, 0, self.tempBuffer.get(argStart + i), 0);
      }
      return callId;
    }
  }

  if (
    argCount == 1 &&
    self.flattenerPtr != 0 &&
    (poolMatchesSimple(pool, fnNameId, "Connections.isRoot") ||
      poolMatchesSimple(pool, fnNameId, "isRoot") ||
      poolMatchesSimple(pool, fnNameId, "Connections.rooted") ||
      poolMatchesSimple(pool, fnNameId, "rooted"))
  ) {
    let flOc = changetype<ModelicaFlattener>(self.flattenerPtr);
    let a0Oc = self.tempBuffer.get(argStart);
    let qNameId = flOc.resolveOverconstrainedArgName(a0Oc);
    if (qNameId != 0) {
      flOc.ocQueriedRoots.push(qNameId);
      flOc.ocQueriedRootCount++;
    }
    return self.dae.addExpression(ExprKind.Call, fnNameId, a0Oc, 1);
  }

  if (
    isOmcNewInst() &&
    self.flattenerPtr != 0 &&
    changetype<ModelicaFlattener>(self.flattenerPtr).isOmcCompatibility &&
    (argCount == 1 || argCount == 2) &&
    poolMatchesSimple(pool, fnNameId, "Complex")
  ) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = argCount >= 2 ? self.tempBuffer.get(argStart + 1) : self.dae.addRealLiteral(0.0);
    let k0 = self.dae.getExprKind(a0);
    let k1 = self.dae.getExprKind(a1);
    let r0 = self.isRealExpr(a0) ? a0 : self.castToReal(a0);
    let r1 = self.isRealExpr(a1) ? a1 : self.castToReal(a1);
    let isLitPair =
      (k0 == ExprKind.IntLiteral || k0 == ExprKind.RealLiteral) &&
      (k1 == ExprKind.IntLiteral || k1 == ExprKind.RealLiteral);
    if (isLitPair) {
      let complexId = internStaticString(pool, "Complex");
      let callId = self.dae.addExpression(ExprKind.Call, complexId, r0, 2);
      self.dae.addExpression(ExprKind.Tuple, 0, r1, 0);
      return callId;
    }
    let fromRealId = internStaticString(pool, "Complex.'constructor'.fromReal");
    let callId = self.dae.addExpression(ExprKind.Call, fromRealId, r0, 2);
    self.dae.addExpression(ExprKind.Tuple, 0, r1, 0);
    return callId;
  }

  if (argCount == 1 && self.flattenerPtr != 0) {
    let tailSymId = getPathLastPart(pool, fnNameId);
    let isSymOri = poolMatchesSimple(pool, tailSymId, "symmetricOrientation");
    let isSymMat = poolMatchesSimple(pool, tailSymId, "symmetricOrientationMatrix");
    let isSymTrans = poolMatchesSimple(pool, tailSymId, "symmetricTransformationMatrix");
    if (isSymOri || isSymMat || isSymTrans) {
      let flSym = changetype<ModelicaFlattener>(self.flattenerPtr);
      let symFnLoc = flSym.findClassLoc(flSym.currentClassLoc, fnNameId, pool);
      if (locIsNull(symFnLoc)) symFnLoc = flSym.findClassLoc(flSym.rootProgramLoc, fnNameId, pool);
      let symCheckId = !locIsNull(symFnLoc) ? flSym.getCanonicalClassName(symFnLoc, pool) : 0;
      if (symCheckId == 0) symCheckId = fnNameId;
      if (pool.hasPrefix(symCheckId, internStaticString(pool, "Modelica.Electrical.Polyphase.Functions."))) {
        let a0Sym = self.tempBuffer.get(argStart);
        if (flSym.evalConstScalar(a0Sym, 0, true)) {
          let mVal = Math.round(flSym.scalarOutVal) as i32;
          if (mVal >= 1 && mVal <= 64 && Math.abs(flSym.scalarOutVal - (mVal as f64)) < 1e-9) {
            if (isSymOri) {
              let oVec = evalSymmetricOrientation(mVal);
              let vecStart = self.tempBuffer.length;
              for (let ii: i32 = 0; ii < mVal; ii++) {
                self.tempBuffer.push(self.dae.addRealLiteral(oVec[ii]));
              }
              let ctorVec = addArrayCtorFromChunked(self.dae, self.tempBuffer, vecStart, mVal as u32);
              self.tempBuffer.length = vecStart;
              return ctorVec;
            } else if (isSymMat) {
              let oMat = evalSymmetricOrientationMatrix(mVal);
              let matStart = self.tempBuffer.length;
              for (let ii: i32 = 0; ii < mVal; ii++) {
                let rowStart = self.tempBuffer.length;
                let rOff = ii * mVal;
                for (let jj: i32 = 0; jj < mVal; jj++) {
                  self.tempBuffer.push(self.dae.addRealLiteral(oMat[rOff + jj]));
                }
                let rowCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, mVal as u32);
                self.tempBuffer.length = rowStart;
                self.tempBuffer.push(rowCtor);
              }
              let matCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, mVal as u32);
              self.tempBuffer.length = matStart;
              return matCtor;
            } else {
              let oMat = evalSymmetricOrientationMatrix(mVal);
              let nBase = evalNumberOfSymmetricBaseSystems(mVal);
              let mBase = mVal / nBase;
              let factor = (nBase as f64) / (mVal as f64);
              let complexId = internStaticString(pool, "Complex");
              let matStart = self.tempBuffer.length;
              for (let ii: i32 = 0; ii < mVal; ii++) {
                let rowStart = self.tempBuffer.length;
                let rOff = ii * mVal;
                let blkI = ii / mBase;
                for (let jj: i32 = 0; jj < mVal; jj++) {
                  let blkJ = jj / mBase;
                  let re: f64 = 0.0;
                  let im: f64 = 0.0;
                  if (blkI == blkJ) {
                    let ang = oMat[rOff + jj];
                    re = factor * Math.cos(ang);
                    im = factor * Math.sin(ang);
                    if (re == 0.0) re = 0.0;
                    if (im == 0.0) im = 0.0;
                  }
                  let reLit = self.dae.addRealLiteral(re);
                  let imLit = self.dae.addRealLiteral(im);
                  let cCall = self.dae.addExpression(ExprKind.Call, complexId, reLit, 2);
                  self.dae.addExpression(ExprKind.Tuple, 0, imLit, 0);
                  self.tempBuffer.push(cCall);
                }
                let rowCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, mVal as u32);
                self.tempBuffer.length = rowStart;
                self.tempBuffer.push(rowCtor);
              }
              let matCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, mVal as u32);
              self.tempBuffer.length = matStart;
              return matCtor;
            }
          }
        }
      }
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "skew") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.Name) a0 = resolveVarToArrayCtor(self.dae, pool, a0, self.tempBuffer);
    if (self.dae.getExprKind(a0) == ExprKind.ArrayCtor && self.dae.getExprData1(a0) == 3) {
      let x0 = getArrayCtorElement(self.dae, a0, 0);
      let x1 = getArrayCtorElement(self.dae, a0, 1);
      let x2 = getArrayCtorElement(self.dae, a0, 2);
      let zeroLit = self.dae.addRealLiteral(0.0);
      let negX0 = self.lowerUnary(UnaryOp.Negate as u16, x0);
      let negX1 = self.lowerUnary(UnaryOp.Negate as u16, x1);
      let negX2 = self.lowerUnary(UnaryOp.Negate as u16, x2);
      let r0Start = self.tempBuffer.length;
      self.tempBuffer.push(zeroLit);
      self.tempBuffer.push(negX2);
      self.tempBuffer.push(x1);
      let r0 = addArrayCtorFromChunked(self.dae, self.tempBuffer, r0Start, 3);
      self.tempBuffer.length = r0Start;
      self.tempBuffer.push(x2);
      self.tempBuffer.push(zeroLit);
      self.tempBuffer.push(negX0);
      let r1 = addArrayCtorFromChunked(self.dae, self.tempBuffer, r0Start, 3);
      self.tempBuffer.length = r0Start;
      self.tempBuffer.push(negX1);
      self.tempBuffer.push(x0);
      self.tempBuffer.push(zeroLit);
      let r2 = addArrayCtorFromChunked(self.dae, self.tempBuffer, r0Start, 3);
      self.tempBuffer.length = r0Start;

      let matStart = self.tempBuffer.length;
      self.tempBuffer.push(r0);
      self.tempBuffer.push(r1);
      self.tempBuffer.push(r2);
      let matCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, 3);
      self.tempBuffer.length = matStart;
      return matCtorId;
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "cat") && argCount >= 2) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.IntLiteral) {
      let catDim = self.dae.getExprData1(a0);
      let catCtorId = self.catArrays(catDim, argStart + 1, argCount - 1);
      if (catCtorId != 0xffffffff) {
        return catCtorId;
      }
    }
  }

  if (poolMatchesSimple(pool, fnNameId, "array")) {
    let hasReal = false;
    let hasInt = false;
    let allNumeric = true;
    for (let i: u32 = 0; i < argCount; i++) {
      let aid = self.tempBuffer.get(argStart + i);
      let k = self.dae.getExprKind(aid);
      if (k == ExprKind.RealLiteral || (isOmcNewInst() && self.isRealExpr(aid))) {
        hasReal = true;
      } else if (k == ExprKind.IntLiteral) {
        hasInt = true;
      } else {
        allNumeric = false;
      }
    }
    if (hasReal && hasInt && argCount > 0) {
      let shouldPromote =
        isOmcNewInst() ||
        (allNumeric &&
          self.dae.getExprKind(self.tempBuffer.get(argStart)) == ExprKind.IntLiteral &&
          self.dae.getExprKind(self.tempBuffer.get(argStart + argCount - 1)) == ExprKind.RealLiteral);
      if (shouldPromote) {
        for (let i: u32 = 0; i < argCount; i++) {
          let aid = self.tempBuffer.get(argStart + i);
          if (self.dae.getExprKind(aid) == ExprKind.IntLiteral) {
            self.tempBuffer.set(argStart + i, self.castToReal(aid));
          }
        }
      }
    }
    return addArrayCtorFromChunked(self.dae, self.tempBuffer, argStart, argCount);
  }

  // Unwrap `noEvent(expr)` only when `expr` is a compile-time constant/parameter expression.
  if (poolMatchesSimple(pool, fnNameId, "noEvent") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.flattenerPtr != 0) {
      let flattener = changetype<ModelicaFlattener>(self.flattenerPtr);
      if (flattener.evalCondExpr(a0, 0, false, true) != 2 || flattener.evalConstScalar(a0, 0, false, true)) {
        return a0;
      }
    } else {
      let k0 = self.dae.getExprKind(a0);
      if (k0 == ExprKind.BoolLiteral || k0 == ExprKind.IntLiteral || k0 == ExprKind.RealLiteral) {
        return a0;
      }
    }
  }
  return 0xfffffffe;
}

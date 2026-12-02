// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  DaeBuilder,
  ExprKind,
  BinOp,
  UnaryOp,
  Variability,
  EXPR_STRIDE,
  EXPR_KIND,
  EXPR_DATA1,
  EXPR_LEFT,
  EXPR_RIGHT,
  VAR_STRIDE,
  VAR_NAME,
  VAR_VARIABILITY,
  VAR_FLAGS,
  FLAG_VAR_STATE,
} from "../dae/builder";
import { BuiltinMathFunc } from "../dae/cas";
import { ChunkedInt32Array } from "../core/array";

/**
 * Checks if an expression evaluates structurally to zero literal.
 */
@inline
export function isZeroExpr(exprId: u32, dae: DaeBuilder): boolean {
  if (exprId == 0xffffffff) return false;
  let offset = exprId * EXPR_STRIDE;
  let kind = dae.getExprData().get(offset + EXPR_KIND);
  if (kind == ExprKind.IntLiteral) {
    return (dae.getExprData().get(offset + EXPR_DATA1) as i32) == 0;
  }
  if (kind == ExprKind.RealLiteral) {
    let lo = (dae.getExprData().get(offset + EXPR_DATA1) as u64) & 0xffffffff;
    let hi = (dae.getExprData().get(offset + EXPR_LEFT) as u64) & 0xffffffff;
    let bits = (hi << 32) | lo;
    let val = f64.reinterpret_i64(bits as i64);
    return val == 0.0;
  }
  return false;
}

/**
 * Checks if an expression evaluates structurally to one literal.
 */
@inline
export function isOneExpr(exprId: u32, dae: DaeBuilder): boolean {
  if (exprId == 0xffffffff) return false;
  let offset = exprId * EXPR_STRIDE;
  let kind = dae.getExprData().get(offset + EXPR_KIND);
  if (kind == ExprKind.IntLiteral) {
    return (dae.getExprData().get(offset + EXPR_DATA1) as i32) == 1;
  }
  if (kind == ExprKind.RealLiteral) {
    let lo = (dae.getExprData().get(offset + EXPR_DATA1) as u64) & 0xffffffff;
    let hi = (dae.getExprData().get(offset + EXPR_LEFT) as u64) & 0xffffffff;
    let bits = (hi << 32) | lo;
    let val = f64.reinterpret_i64(bits as i64);
    return val == 1.0;
  }
  return false;
}

/**
 * Checks if an expression contains a derivative operator (recursing across all AST nodes).
 */
export function containsDerivative(exprId: u32, dae: DaeBuilder): boolean {
  if (exprId == 0xffffffff || exprId >= dae.exprCount) return false;

  let offset = exprId * EXPR_STRIDE;
  let kind = dae.getExprData().get(offset + EXPR_KIND);
  if (kind == ExprKind.Der) return true;

  if (kind == ExprKind.Binary || kind == ExprKind.Range) {
    let data1 = dae.getExprData().get(offset + EXPR_DATA1) as u32;
    let left = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    let right = dae.getExprData().get(offset + EXPR_RIGHT) as u32;
    if (kind == ExprKind.Range && data1 != 0xffffffff && containsDerivative(data1, dae)) return true;
    if (left != 0xffffffff && containsDerivative(left, dae)) return true;
    if (right != 0xffffffff && containsDerivative(right, dae)) return true;
    return false;
  }

  if (kind == ExprKind.IfElse) {
    let cond = dae.getExprData().get(offset + EXPR_DATA1) as u32;
    let thenBranch = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    let elseBranch = dae.getExprData().get(offset + EXPR_RIGHT) as u32;
    if (cond != 0xffffffff && containsDerivative(cond, dae)) return true;
    if (thenBranch != 0xffffffff && containsDerivative(thenBranch, dae)) return true;
    if (elseBranch != 0xffffffff && containsDerivative(elseBranch, dae)) return true;
    return false;
  }

  if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
    let left = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    return left != 0xffffffff && containsDerivative(left, dae);
  }

  if (kind == ExprKind.Pre) {
    let data1 = dae.getExprData().get(offset + EXPR_DATA1) as u32;
    let left = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    if (data1 != 0xffffffff && data1 < dae.exprCount && containsDerivative(data1, dae)) return true;
    if (left != 0xffffffff && left < dae.exprCount && containsDerivative(left, dae)) return true;
    return false;
  }

  if (kind == ExprKind.Subscript || kind == ExprKind.Call || kind == ExprKind.ArrayCtor || kind == ExprKind.Tuple) {
    if (kind == ExprKind.Subscript) {
      let baseExpr = dae.getExprData().get(offset + EXPR_DATA1) as u32;
      if (baseExpr != 0xffffffff && containsDerivative(baseExpr, dae)) return true;
    }
    let rightVal = u32(dae.getExprData().get(offset + EXPR_RIGHT));
    let data1Val = u32(dae.getExprData().get(offset + EXPR_DATA1));
    let count: u32 =
      kind == ExprKind.Call || kind == ExprKind.Subscript
        ? rightVal
        : rightVal > 0 && rightVal != 0xffffffff
          ? rightVal
          : data1Val;
    let first: u32 = u32(dae.getExprData().get(offset + EXPR_LEFT));
    if (count > 0 && count != 0xffffffff && first != 0xffffffff) {
      if (containsDerivative(first, dae)) return true;
      for (let j: u32 = 1; j < count; j++) {
        let slotIdx = exprId + j;
        if (slotIdx < dae.exprCount) {
          let slotOffset = slotIdx * EXPR_STRIDE;
          let slotKind = dae.getExprData().get(slotOffset + EXPR_KIND);
          let argExpr = slotKind == ExprKind.Tuple
            ? (dae.getExprData().get(slotOffset + EXPR_LEFT) as u32)
            : first + j;
          if (argExpr != 0xffffffff && containsDerivative(argExpr, dae)) return true;
        }
      }
    }
    return false;
  }

  return false;
}

/**
 * Resolves the AST expression ID for the `idx`-th argument of a multi-argument function call in the DAE arena.
 */
@inline
function getCallSubArgPantelides(dae: DaeBuilder, callExprId: u32, _firstArg: u32, idx: u32): u32 {
  return dae.getCallArgExprId(callExprId, idx);
}

/**
 * Symbolic Differentiator for expressions in the DAE Builder.
 * Differentiates an expression tree with respect to continuous time t.
 */
export function differentiateExpr(exprId: u32, dae: DaeBuilder, stateVars: ChunkedInt32Array): u32 {
  if (exprId == 0xffffffff || exprId >= dae.exprCount) return 0xffffffff;

  let offset = exprId * EXPR_STRIDE;
  let kind = dae.getExprData().get(offset + EXPR_KIND);

  // Constants & Literals -> d/dt (c) = 0.0
  if (
    kind == ExprKind.IntLiteral ||
    kind == ExprKind.RealLiteral ||
    kind == ExprKind.BoolLiteral ||
    kind == ExprKind.StringLiteral ||
    kind == ExprKind.EnumLiteral
  ) {
    return dae.addRealLiteral(0.0);
  }

  // Variable Reference
  if (kind == ExprKind.Name) {
    let rawId: u32 = u32(dae.getExprData().get(offset + EXPR_DATA1));
    if (dae.getStringPool().isTime(rawId as i32)) {
      return dae.addRealLiteral(1.0);
    }
    let resolvedVarId: i32 = dae.resolveExprVarId(rawId);
    if (resolvedVarId >= 0 && (resolvedVarId as u32) < dae.varCount) {
      let varId = resolvedVarId as u32;
      let varNameId = dae.getVarData().get(varId * VAR_STRIDE + VAR_NAME) as i32;
      if (dae.getStringPool().isTime(varNameId)) {
        return dae.addRealLiteral(1.0);
      }
      let variability = dae.getVarData().get(varId * VAR_STRIDE + VAR_VARIABILITY);
      if (
        variability == Variability.Parameter ||
        variability == Variability.Constant ||
        variability == Variability.Discrete
      ) {
        return dae.addRealLiteral(0.0);
      }
      if (stateVars.length > 0) {
        let flags = dae.getVarData().get(varId * VAR_STRIDE + VAR_FLAGS);
        let isState = (flags & FLAG_VAR_STATE) != 0;
        if (!isState) {
          for (let s: u32 = 0; s < stateVars.length; s++) {
            let sv = stateVars.get(s);
            if (sv == (varId as i32) || sv == (rawId as i32)) {
              isState = true;
              break;
            }
          }
        }
        if (!isState) {
          return dae.addRealLiteral(0.0);
        }
      }
      return dae.addExpression(ExprKind.Der, exprId);
    }
    if (stateVars.length > 0) {
      let isState = false;
      for (let s: u32 = 0; s < stateVars.length; s++) {
        if (stateVars.get(s) == (rawId as i32)) {
          isState = true;
          break;
        }
      }
      if (!isState) {
        return dae.addRealLiteral(0.0);
      }
    }
    return dae.addExpression(ExprKind.Der, exprId);
  }

  // Subscript: d/dt(x[i]) -> der(x[i]) (or 0.0 if base is parameter/constant/discrete)
  if (kind == ExprKind.Subscript) {
    let baseExpr = dae.getExprData().get(offset + EXPR_DATA1) as u32;
    if (baseExpr != 0xffffffff && baseExpr < dae.exprCount) {
      let bOff = baseExpr * EXPR_STRIDE;
      if (dae.getExprData().get(bOff + EXPR_KIND) == ExprKind.Name) {
        let rawId = dae.getExprData().get(bOff + EXPR_DATA1) as u32;
        let resolvedVarId: i32 = dae.resolveExprVarId(rawId);
        if (resolvedVarId >= 0 && (resolvedVarId as u32) < dae.varCount) {
          let variability = dae.getVarData().get((resolvedVarId as u32) * VAR_STRIDE + VAR_VARIABILITY);
          if (
            variability == Variability.Parameter ||
            variability == Variability.Constant ||
            variability == Variability.Discrete
          ) {
            return dae.addRealLiteral(0.0);
          }
        }
      }
    }
    return dae.addExpression(ExprKind.Der, exprId);
  }

  // Pre operator: discrete history has zero time derivative
  if (kind == ExprKind.Pre) {
    return dae.addRealLiteral(0.0);
  }

  // Derivative: der(x) -> der(der(x))
  if (kind == ExprKind.Der) {
    return dae.addExpression(ExprKind.Der, exprId);
  }

  // Unary Negation: d(-u) = -(du)
  if (kind == ExprKind.Negate) {
    let left = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    let dLeft = differentiateExpr(left, dae, stateVars);
    if (isZeroExpr(dLeft, dae)) return dLeft;
    return dae.addExpression(ExprKind.Negate, 0, dLeft);
  }

  if (kind == ExprKind.Unary) {
    let op = dae.getExprData().get(offset + EXPR_DATA1);
    let left = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    let dLeft = differentiateExpr(left, dae, stateVars);
    if (op == UnaryOp.Negate) {
      if (isZeroExpr(dLeft, dae)) return dLeft;
      return dae.addExpression(ExprKind.Negate, 0, dLeft);
    }
    return dae.addRealLiteral(0.0);
  }

  // Conditional Expression: d(if c then u else v) = if c then du else dv
  if (kind == ExprKind.IfElse) {
    let cond = dae.getExprData().get(offset + EXPR_DATA1) as u32;
    let thenBranch = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    let elseBranch = dae.getExprData().get(offset + EXPR_RIGHT) as u32;
    let dThen = differentiateExpr(thenBranch, dae, stateVars);
    let dElse = differentiateExpr(elseBranch, dae, stateVars);
    return dae.addExpression(ExprKind.IfElse, cond, dThen, dElse);
  }

  // Elementary Function Call: Chain Rule d(f(u))/dt = f'(u) * du/dt
  if (kind == ExprKind.Call) {
    let rawFuncId = dae.getExprData().get(offset + EXPR_DATA1);
    let funcId = dae.resolveBuiltinMathFunc(rawFuncId);
    let arg = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    let argCount = dae.getExprData().get(offset + EXPR_RIGHT) as u32;
    if (arg == 0xffffffff || argCount == 0) return dae.addRealLiteral(0.0);

    if (funcId == BuiltinMathFunc.NoEvent || funcId == BuiltinMathFunc.Homotopy) {
      return differentiateExpr(arg, dae, stateVars);
    }
    if (funcId == BuiltinMathFunc.Smooth && argCount >= 2) {
      let exprArg = getCallSubArgPantelides(dae, exprId, arg, 1);
      return differentiateExpr(exprArg, dae, stateVars);
    }
    if (funcId == BuiltinMathFunc.SemiLinear && argCount >= 3) {
      let xArg = arg;
      let kPos = getCallSubArgPantelides(dae, exprId, arg, 1);
      let kNeg = getCallSubArgPantelides(dae, exprId, arg, 2);
      let dx = differentiateExpr(xArg, dae, stateVars);
      let dkPos = differentiateExpr(kPos, dae, stateVars);
      let dkNeg = differentiateExpr(kNeg, dae, stateVars);
      let posBranch = dae.addExpression(
        ExprKind.Binary,
        BinOp.Add,
        dae.addExpression(ExprKind.Binary, BinOp.Mul, kPos as i32, dx as i32) as i32,
        dae.addExpression(ExprKind.Binary, BinOp.Mul, xArg as i32, dkPos as i32) as i32,
      );
      let negBranch = dae.addExpression(
        ExprKind.Binary,
        BinOp.Add,
        dae.addExpression(ExprKind.Binary, BinOp.Mul, kNeg as i32, dx as i32) as i32,
        dae.addExpression(ExprKind.Binary, BinOp.Mul, xArg as i32, dkNeg as i32) as i32,
      );
      let cond = dae.addExpression(ExprKind.Binary, BinOp.Gte, xArg as i32, dae.addRealLiteral(0.0) as i32);
      return dae.addExpression(ExprKind.IfElse, cond as i32, posBranch as i32, negBranch as i32);
    }
    if ((funcId == BuiltinMathFunc.Min || funcId == BuiltinMathFunc.Max) && argCount >= 2) {
      let arg2 = getCallSubArgPantelides(dae, exprId, arg, 1);
      let dArg1 = differentiateExpr(arg, dae, stateVars);
      let dArg2 = differentiateExpr(arg2, dae, stateVars);
      let cmpOp = funcId == BuiltinMathFunc.Min ? BinOp.Lte : BinOp.Gte;
      let cond = dae.addExpression(ExprKind.Binary, cmpOp, arg as i32, arg2 as i32);
      return dae.addExpression(ExprKind.IfElse, cond as i32, dArg1 as i32, dArg2 as i32);
    }
    if (funcId == BuiltinMathFunc.Atan2 && argCount >= 2) {
      let xArg = getCallSubArgPantelides(dae, exprId, arg, 1);
      let dy = differentiateExpr(arg, dae, stateVars);
      let dx = differentiateExpr(xArg, dae, stateVars);
      if (isZeroExpr(dy, dae) && isZeroExpr(dx, dae)) return dae.addRealLiteral(0.0);
      let xDy = dae.addExpression(ExprKind.Binary, BinOp.Mul, xArg as i32, dy as i32);
      let yDx = dae.addExpression(ExprKind.Binary, BinOp.Mul, arg as i32, dx as i32);
      let num = dae.addExpression(ExprKind.Binary, BinOp.Sub, xDy as i32, yDx as i32);
      let x2 = dae.addExpression(ExprKind.Binary, BinOp.Mul, xArg as i32, xArg as i32);
      let y2 = dae.addExpression(ExprKind.Binary, BinOp.Mul, arg as i32, arg as i32);
      let den = dae.addExpression(ExprKind.Binary, BinOp.Add, x2 as i32, y2 as i32);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, num as i32, den as i32);
    }
    if (funcId == BuiltinMathFunc.Pow && argCount >= 2) {
      let arg2 = getCallSubArgPantelides(dae, exprId, arg, 1);
      let powExpr = dae.addExpression(ExprKind.Binary, BinOp.Pow, arg as i32, arg2 as i32);
      return differentiateExpr(powExpr, dae, stateVars);
    }
    if (funcId == BuiltinMathFunc.Fmod || funcId == BuiltinMathFunc.Mod) {
      return differentiateExpr(arg, dae, stateVars);
    }
    if (funcId == BuiltinMathFunc.Sign || funcId == BuiltinMathFunc.Floor || funcId == BuiltinMathFunc.Ceil) {
      return dae.addRealLiteral(0.0);
    }

    let dArg = differentiateExpr(arg, dae, stateVars);
    if (isZeroExpr(dArg, dae)) return dae.addRealLiteral(0.0);

    if (funcId == BuiltinMathFunc.Sin) {
      let cosU = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Cos, arg as i32, 1);
      return dae.addExpression(ExprKind.Binary, BinOp.Mul, cosU as i32, dArg as i32);
    }
    if (funcId == BuiltinMathFunc.Cos) {
      let sinU = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Sin, arg as i32, 1);
      let negSinU = dae.addExpression(ExprKind.Negate, 0, sinU as i32);
      return dae.addExpression(ExprKind.Binary, BinOp.Mul, negSinU as i32, dArg as i32);
    }
    if (funcId == BuiltinMathFunc.Tan) {
      let cosU = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Cos, arg as i32, 1);
      let two = dae.addIntLiteral(2);
      let cos2U = dae.addExpression(ExprKind.Binary, BinOp.Pow, cosU as i32, two as i32);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, dArg as i32, cos2U as i32);
    }
    if (funcId == BuiltinMathFunc.Exp) {
      return dae.addExpression(ExprKind.Binary, BinOp.Mul, exprId as i32, dArg as i32);
    }
    if (funcId == BuiltinMathFunc.Log) {
      return dae.addExpression(ExprKind.Binary, BinOp.Div, dArg as i32, arg as i32);
    }
    if (funcId == BuiltinMathFunc.Log10) {
      let ln10 = dae.addRealLiteral(Math.LN10);
      let denom = dae.addExpression(ExprKind.Binary, BinOp.Mul, arg as i32, ln10 as i32);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, dArg as i32, denom as i32);
    }
    if (funcId == BuiltinMathFunc.Sqrt) {
      let two = dae.addRealLiteral(2.0);
      let denom = dae.addExpression(ExprKind.Binary, BinOp.Mul, two as i32, exprId as i32);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, dArg as i32, denom as i32);
    }
    if (funcId == BuiltinMathFunc.Sinh) {
      let coshU = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Cosh, arg as i32, 1);
      return dae.addExpression(ExprKind.Binary, BinOp.Mul, coshU as i32, dArg as i32);
    }
    if (funcId == BuiltinMathFunc.Cosh) {
      let sinhU = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Sinh, arg as i32, 1);
      return dae.addExpression(ExprKind.Binary, BinOp.Mul, sinhU as i32, dArg as i32);
    }
    if (funcId == BuiltinMathFunc.Tanh) {
      let coshU = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Cosh, arg as i32, 1);
      let two = dae.addIntLiteral(2);
      let cosh2U = dae.addExpression(ExprKind.Binary, BinOp.Pow, coshU as i32, two as i32);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, dArg as i32, cosh2U as i32);
    }
    if (funcId == BuiltinMathFunc.Asin) {
      let one = dae.addRealLiteral(1.0);
      let two = dae.addIntLiteral(2);
      let u2 = dae.addExpression(ExprKind.Binary, BinOp.Pow, arg as i32, two as i32);
      let oneMinusU2 = dae.addExpression(ExprKind.Binary, BinOp.Sub, one as i32, u2 as i32);
      let denom = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Sqrt, oneMinusU2 as i32, 1);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, dArg as i32, denom as i32);
    }
    if (funcId == BuiltinMathFunc.Acos) {
      let one = dae.addRealLiteral(1.0);
      let two = dae.addIntLiteral(2);
      let u2 = dae.addExpression(ExprKind.Binary, BinOp.Pow, arg as i32, two as i32);
      let oneMinusU2 = dae.addExpression(ExprKind.Binary, BinOp.Sub, one as i32, u2 as i32);
      let denom = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Sqrt, oneMinusU2 as i32, 1);
      let negDArg = dae.addExpression(ExprKind.Negate, 0, dArg as i32);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, negDArg as i32, denom as i32);
    }
    if (funcId == BuiltinMathFunc.Atan) {
      let one = dae.addRealLiteral(1.0);
      let two = dae.addIntLiteral(2);
      let u2 = dae.addExpression(ExprKind.Binary, BinOp.Pow, arg as i32, two as i32);
      let denom = dae.addExpression(ExprKind.Binary, BinOp.Add, one as i32, u2 as i32);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, dArg as i32, denom as i32);
    }
    if (funcId == BuiltinMathFunc.Abs) {
      let cond = dae.addExpression(ExprKind.Binary, BinOp.Gte, arg as i32, dae.addRealLiteral(0.0) as i32);
      let negDu = dae.addExpression(ExprKind.Negate, 0, dArg as i32);
      return dae.addExpression(ExprKind.IfElse, cond as i32, dArg as i32, negDu as i32);
    }
    return dae.addRealLiteral(0.0);
  }

  // Binary Expression
  if (kind == ExprKind.Binary) {
    let op = dae.getExprData().get(offset + EXPR_DATA1);
    let left = dae.getExprData().get(offset + EXPR_LEFT) as u32;
    let right = dae.getExprData().get(offset + EXPR_RIGHT) as u32;

    let dLeft = differentiateExpr(left, dae, stateVars);
    let dRight = differentiateExpr(right, dae, stateVars);

    let leftZero = isZeroExpr(dLeft, dae);
    let rightZero = isZeroExpr(dRight, dae);

    // Sum / Difference Rules
    if (op == BinOp.Add || op == BinOp.ElemAdd) {
      if (leftZero && rightZero) return dLeft;
      if (leftZero) return dRight;
      if (rightZero) return dLeft;
      return dae.addExpression(ExprKind.Binary, op, dLeft, dRight);
    }

    if (op == BinOp.Sub || op == BinOp.ElemSub) {
      if (leftZero && rightZero) return dLeft;
      if (leftZero) return dae.addExpression(ExprKind.Negate, 0, dRight);
      if (rightZero) return dLeft;
      return dae.addExpression(ExprKind.Binary, op, dLeft, dRight);
    }

    // Product Rule: d(u*v) = du*v + u*dv
    if (op == BinOp.Mul || op == BinOp.ElemMul) {
      if (leftZero && rightZero) return dae.addRealLiteral(0.0);
      if (leftZero) return dae.addExpression(ExprKind.Binary, op, left, dRight);
      if (rightZero) return dae.addExpression(ExprKind.Binary, op, dLeft, right);
      let t1 = dae.addExpression(ExprKind.Binary, op, dLeft, right);
      let t2 = dae.addExpression(ExprKind.Binary, op, left, dRight);
      return dae.addExpression(ExprKind.Binary, BinOp.Add, t1, t2);
    }

    // Quotient Rule: d(u/v) = (du*v - u*dv) / v^2
    if (op == BinOp.Div || op == BinOp.ElemDiv) {
      if (leftZero && rightZero) return dae.addRealLiteral(0.0);
      if (rightZero) {
        // d(u / c) = du / c
        return dae.addExpression(ExprKind.Binary, op, dLeft, right);
      }
      if (leftZero) {
        // d(c / v) = -c * dv / v^2
        let two = dae.addIntLiteral(2);
        let den = dae.addExpression(ExprKind.Binary, BinOp.Pow, right, two);
        let num = dae.addExpression(ExprKind.Binary, BinOp.Mul, left, dRight);
        let quot = dae.addExpression(ExprKind.Binary, BinOp.Div, num, den);
        return dae.addExpression(ExprKind.Negate, 0, quot);
      }
      let t1 = dae.addExpression(ExprKind.Binary, BinOp.Mul, dLeft, right);
      let t2 = dae.addExpression(ExprKind.Binary, BinOp.Mul, left, dRight);
      let num = dae.addExpression(ExprKind.Binary, BinOp.Sub, t1, t2);
      let two = dae.addIntLiteral(2);
      let den = dae.addExpression(ExprKind.Binary, BinOp.Pow, right, two);
      return dae.addExpression(ExprKind.Binary, BinOp.Div, num, den);
    }

    // Power Rule: d(u^v)
    if (op == BinOp.Pow || op == BinOp.ElemPow) {
      if (leftZero && rightZero) return dae.addRealLiteral(0.0);
      if (rightZero) {
        let one = dae.addIntLiteral(1);
        let nMinus1 = dae.addExpression(ExprKind.Binary, BinOp.Sub, right, one);
        let uPowNminus1 = dae.addExpression(ExprKind.Binary, BinOp.Pow, left, nMinus1);
        let term1 = dae.addExpression(ExprKind.Binary, BinOp.Mul, right, uPowNminus1);
        return dae.addExpression(ExprKind.Binary, BinOp.Mul, term1, dLeft);
      }
      if (leftZero) {
        // d(a^v) = a^v * ln(a) * dv
        let lnA = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Log, left as i32, 1);
        let aPowV = dae.addExpression(ExprKind.Binary, op, left, right);
        let term1 = dae.addExpression(ExprKind.Binary, BinOp.Mul, aPowV, lnA);
        return dae.addExpression(ExprKind.Binary, BinOp.Mul, term1, dRight);
      }
      // General case: d(u^v) = u^v * (dv * ln(u) + v * du / u)
      let lnU = dae.addExpression(ExprKind.Call, BuiltinMathFunc.Log, left as i32, 1);
      let t1 = dae.addExpression(ExprKind.Binary, BinOp.Mul, dRight, lnU);
      let vDu = dae.addExpression(ExprKind.Binary, BinOp.Mul, right, dLeft);
      let t2 = dae.addExpression(ExprKind.Binary, BinOp.Div, vDu, left);
      let sum = dae.addExpression(ExprKind.Binary, BinOp.Add, t1, t2);
      let uPowV = dae.addExpression(ExprKind.Binary, op, left, right);
      return dae.addExpression(ExprKind.Binary, BinOp.Mul, uPowV, sum);
    }

    return dae.addRealLiteral(0.0);
  }

  return dae.addRealLiteral(0.0);
}

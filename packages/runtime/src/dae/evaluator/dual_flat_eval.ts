// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-allocation forward-mode automatic differentiation evaluator using a flat `Float64Array` stack.
 */

import { getArenaRuntimeState } from "../arena_runtime_state.js";
import { BinOp, type DAEBuilder, ExprKind, UnaryOp } from "../wasm_dae.js";
import {
  evalTable1DValue,
  evalTimeTableTmax,
  evalTimeTableTmin,
  evalTimeTableValue,
  getOrCreateCachedTable,
} from "../wasm_table.js";
import { collectArgIds, inspectTimeTableArg } from "./dual.js";
import { evaluateArenaRuntime, resolveSubscriptNameRuntime } from "./runtime_eval.js";

/**
 * Zero-allocation forward-mode automatic differentiation evaluator.
 * Evaluates an arena expression and its exact derivative with respect to a single seeded variable (seedStringId).
 * Base variable values are read directly from `valuesByStringId: Float64Array`.
 * Writes (val, dot) directly into `stack[sp]` and `stack[sp + 1]` without any heap allocations.
 *
 * @param arena DAEBuilder arena containing expression AST nodes
 * @param exprId Expression node ID
 * @param valuesByStringId Dense array mapping variable name StringId -> current real value
 * @param seedStringId StringId of the variable with derivative 1.0 (all other variables have dot=0.0)
 * @param stack Reusable scratch Float64Array stack for evaluation
 * @param sp Current stack pointer offset (must have at least 16 slots available from sp)
 * @param preValuesByStringId Optional discrete pre-event value snapshot indexed by `arena.interner` ID
 * @returns true on successful evaluation, false on division by zero or invalid expression
 */
export function evaluateArenaDualFlat(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  seedStringId: number,
  stack: Float64Array,
  sp: number = 0,
  preValuesByStringId?: Float64Array,
): boolean {
  if (exprId < 0) return false;

  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.RealLiteral:
      stack[sp] = arena.getExprRealValue(exprId);
      stack[sp + 1] = 0.0;
      return true;

    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.EnumLiteral:
      stack[sp] = arena.getExprData1(exprId);
      stack[sp + 1] = 0.0;
      return true;

    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      stack[sp] = valuesByStringId[nameId] ?? 0.0;
      stack[sp + 1] = nameId === seedStringId ? 1.0 : 0.0;
      return true;
    }

    case ExprKind.Subscript: {
      const subName = resolveSubscriptNameRuntime(arena, exprId, valuesByStringId, preValuesByStringId);
      if (subName) {
        const subNameId = arena.interner.intern(subName);
        stack[sp] = valuesByStringId[subNameId] ?? 0.0;
        stack[sp + 1] = subNameId === seedStringId ? 1.0 : 0.0;
        return true;
      }
      return false;
    }

    case ExprKind.Pre: {
      const argId = arena.getExprData1(exprId);
      const snapshotEnv =
        preValuesByStringId ??
        (getArenaRuntimeState(arena).preValuesByStringId as Float64Array | undefined) ??
        valuesByStringId;
      stack[sp] = evaluateArenaRuntime(arena, argId, snapshotEnv, snapshotEnv);
      stack[sp + 1] = 0.0;
      return true;
    }

    case ExprKind.Der: {
      const argId = arena.getExprData1(exprId);
      let innerName: string | null = null;
      if (arena.getExprKind(argId) === ExprKind.Name) {
        innerName = arena.interner.resolve(arena.getExprData1(argId)) ?? null;
      } else if (arena.getExprKind(argId) === ExprKind.Subscript) {
        innerName = resolveSubscriptNameRuntime(arena, argId, valuesByStringId, preValuesByStringId);
      }
      if (innerName) {
        const derNameId = arena.interner.intern(`der(${innerName})`);
        stack[sp] = valuesByStringId[derNameId] ?? 0.0;
        stack[sp + 1] = derNameId === seedStringId ? 1.0 : 0.0;
        return true;
      }
      return false;
    }

    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId) as UnaryOp;
      if (
        !evaluateArenaDualFlat(
          arena,
          arena.getExprLeft(exprId),
          valuesByStringId,
          seedStringId,
          stack,
          sp,
          preValuesByStringId,
        )
      ) {
        return false;
      }
      switch (op) {
        case UnaryOp.Negate:
          stack[sp] = -stack[sp]!;
          stack[sp + 1] = -stack[sp + 1]!;
          return true;
        case UnaryOp.Not:
          stack[sp] = stack[sp] === 0 ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
        default:
          return true;
      }
    }

    case ExprKind.Negate: {
      if (
        !evaluateArenaDualFlat(
          arena,
          arena.getExprLeft(exprId),
          valuesByStringId,
          seedStringId,
          stack,
          sp,
          preValuesByStringId,
        )
      ) {
        return false;
      }
      stack[sp] = -stack[sp]!;
      stack[sp + 1] = -stack[sp + 1]!;
      return true;
    }

    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId) as BinOp;
      if (
        !evaluateArenaDualFlat(
          arena,
          arena.getExprLeft(exprId),
          valuesByStringId,
          seedStringId,
          stack,
          sp,
          preValuesByStringId,
        )
      ) {
        return false;
      }
      if (
        !evaluateArenaDualFlat(
          arena,
          arena.getExprRight(exprId),
          valuesByStringId,
          seedStringId,
          stack,
          sp + 2,
          preValuesByStringId,
        )
      ) {
        return false;
      }

      const lVal = stack[sp]!;
      const lDot = stack[sp + 1]!;
      const rVal = stack[sp + 2]!;
      const rDot = stack[sp + 3]!;

      if ((op === BinOp.Mul || op === BinOp.ElemMul) && ((lVal === 0 && lDot === 0) || (rVal === 0 && rDot === 0))) {
        stack[sp] = 0.0;
        stack[sp + 1] = 0.0;
        return true;
      }

      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          stack[sp] = lVal + rVal;
          stack[sp + 1] = lDot + rDot;
          return true;
        case BinOp.Sub:
        case BinOp.ElemSub:
          stack[sp] = lVal - rVal;
          stack[sp + 1] = lDot - rDot;
          return true;
        case BinOp.Mul:
        case BinOp.ElemMul:
          stack[sp] = lVal * rVal;
          stack[sp + 1] = lVal * rDot + lDot * rVal;
          return true;
        case BinOp.Div:
        case BinOp.ElemDiv:
          if (rVal === 0) return false;
          stack[sp] = lVal / rVal;
          stack[sp + 1] = (lDot * rVal - lVal * rDot) / (rVal * rVal);
          return true;
        case BinOp.Pow:
        case BinOp.ElemPow: {
          if (rDot === 0) {
            const v = lVal ** rVal;
            stack[sp] = v;
            stack[sp + 1] = rVal * lVal ** (rVal - 1) * lDot;
          } else {
            const v = lVal ** rVal;
            stack[sp] = v;
            stack[sp + 1] = v * (rDot * Math.log(lVal) + (rVal * lDot) / lVal);
          }
          return true;
        }
        case BinOp.Lt:
          stack[sp] = lVal < rVal ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
        case BinOp.Lte:
          stack[sp] = lVal <= rVal ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
        case BinOp.Gt:
          stack[sp] = lVal > rVal ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
        case BinOp.Gte:
          stack[sp] = lVal >= rVal ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
        case BinOp.Eq:
          stack[sp] = lVal === rVal ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
        case BinOp.Neq:
          stack[sp] = lVal !== rVal ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
        case BinOp.And:
          stack[sp] = lVal !== 0 && rVal !== 0 ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
        case BinOp.Or:
          stack[sp] = lVal !== 0 || rVal !== 0 ? 1 : 0;
          stack[sp + 1] = 0.0;
          return true;
      }
      return false;
    }

    case ExprKind.IfElse: {
      if (
        !evaluateArenaDualFlat(
          arena,
          arena.getExprData1(exprId),
          valuesByStringId,
          seedStringId,
          stack,
          sp,
          preValuesByStringId,
        )
      ) {
        return false;
      }
      const targetExprId = stack[sp] !== 0 ? arena.getExprLeft(exprId) : arena.getExprRight(exprId);
      return evaluateArenaDualFlat(arena, targetExprId, valuesByStringId, seedStringId, stack, sp, preValuesByStringId);
    }

    case ExprKind.Call: {
      const funcNameId = arena.getExprData1(exprId);
      const rawFuncName = arena.interner.resolve(funcNameId) ?? "";
      const funcName = rawFuncName.replace(/^(Modelica\.)?Math\./, "");
      const argCount = arena.getExprRight(exprId);
      const firstArgId = arena.getExprLeft(exprId);

      if (funcName === "initial") {
        stack[sp] = getArenaRuntimeState(arena).isInitialPhase ? 1.0 : 0.0;
        stack[sp + 1] = 0.0;
        return true;
      }
      if (funcName === "terminal") {
        const termId = arena.interner.intern("$terminal");
        stack[sp] = getArenaRuntimeState(arena).isTerminalPhase || valuesByStringId[termId] === 1 ? 1.0 : 0.0;
        stack[sp + 1] = 0.0;
        return true;
      }
      if (funcName === "pre") {
        if (argCount > 0) {
          const snapshotEnv =
            preValuesByStringId ??
            (getArenaRuntimeState(arena).preValuesByStringId as Float64Array | undefined) ??
            valuesByStringId;
          stack[sp] = evaluateArenaRuntime(arena, firstArgId, snapshotEnv, snapshotEnv);
        } else {
          stack[sp] = 0.0;
        }
        stack[sp + 1] = 0.0;
        return true;
      }
      if (
        funcName === "noEvent" ||
        funcName === "/*Real*/" ||
        funcName === "/*Integer*/" ||
        funcName === "/*Boolean*/"
      ) {
        if (argCount > 0) {
          return evaluateArenaDualFlat(
            arena,
            firstArgId,
            valuesByStringId,
            seedStringId,
            stack,
            sp,
            preValuesByStringId,
          );
        }
        stack[sp] = 0.0;
        stack[sp + 1] = 0.0;
        return true;
      }
      if (funcName === "homotopy") {
        if (argCount >= 2 && typeof arena.homotopyLambda === "number" && arena.homotopyLambda < 1.0) {
          const lambda = Math.max(0, Math.min(1, arena.homotopyLambda));
          if (
            !evaluateArenaDualFlat(arena, firstArgId, valuesByStringId, seedStringId, stack, sp, preValuesByStringId)
          ) {
            return false;
          }
          const secondArgId = arena.getExprLeft(exprId + 1);
          if (
            !evaluateArenaDualFlat(
              arena,
              secondArgId,
              valuesByStringId,
              seedStringId,
              stack,
              sp + 2,
              preValuesByStringId,
            )
          ) {
            return false;
          }
          stack[sp] = lambda * stack[sp]! + (1.0 - lambda) * stack[sp + 2]!;
          stack[sp + 1] = lambda * stack[sp + 1]! + (1.0 - lambda) * stack[sp + 3]!;
          return true;
        }
        if (argCount > 0) {
          return evaluateArenaDualFlat(
            arena,
            firstArgId,
            valuesByStringId,
            seedStringId,
            stack,
            sp,
            preValuesByStringId,
          );
        }
        stack[sp] = 0.0;
        stack[sp + 1] = 0.0;
        return true;
      }
      if (funcName === "smooth") {
        if (argCount > 1) {
          const secondArgId = arena.getExprLeft(exprId + 1);
          return evaluateArenaDualFlat(
            arena,
            secondArgId,
            valuesByStringId,
            seedStringId,
            stack,
            sp,
            preValuesByStringId,
          );
        }
        if (argCount > 0) {
          return evaluateArenaDualFlat(
            arena,
            firstArgId,
            valuesByStringId,
            seedStringId,
            stack,
            sp,
            preValuesByStringId,
          );
        }
        stack[sp] = 0.0;
        stack[sp + 1] = 0.0;
        return true;
      }
      if (funcName === "semiLinear" && argCount >= 3) {
        if (
          !evaluateArenaDualFlat(arena, firstArgId, valuesByStringId, seedStringId, stack, sp, preValuesByStringId) ||
          !evaluateArenaDualFlat(
            arena,
            arena.getExprLeft(exprId + 1),
            valuesByStringId,
            seedStringId,
            stack,
            sp + 2,
            preValuesByStringId,
          ) ||
          !evaluateArenaDualFlat(
            arena,
            arena.getExprLeft(exprId + 2),
            valuesByStringId,
            seedStringId,
            stack,
            sp + 4,
            preValuesByStringId,
          )
        ) {
          return false;
        }
        const xVal = stack[sp]!;
        const xDot = stack[sp + 1]!;
        if (xVal >= 0) {
          const kPosVal = stack[sp + 2]!;
          const kPosDot = stack[sp + 3]!;
          stack[sp] = kPosVal * xVal;
          stack[sp + 1] = kPosVal * xDot + kPosDot * xVal;
        } else {
          const kNegVal = stack[sp + 4]!;
          const kNegDot = stack[sp + 5]!;
          stack[sp] = kNegVal * xVal;
          stack[sp + 1] = kNegVal * xDot + kNegDot * xVal;
        }
        return true;
      }

      if (argCount === 1) {
        if (funcName === "der") {
          let innerName: string | null = null;
          if (arena.getExprKind(firstArgId) === ExprKind.Name) {
            innerName = arena.interner.resolve(arena.getExprData1(firstArgId)) ?? null;
          } else if (arena.getExprKind(firstArgId) === ExprKind.Subscript) {
            innerName = resolveSubscriptNameRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
          }
          if (innerName) {
            const derNameId = arena.interner.intern(`der(${innerName})`);
            stack[sp] = valuesByStringId[derNameId] ?? 0.0;
            stack[sp + 1] = derNameId === seedStringId ? 1.0 : 0.0;
            return true;
          }
          return false;
        }
        if (!evaluateArenaDualFlat(arena, firstArgId, valuesByStringId, seedStringId, stack, sp, preValuesByStringId)) {
          return false;
        }
        const v = stack[sp]!;
        const d = stack[sp + 1]!;
        switch (funcName) {
          case "sin":
            stack[sp] = Math.sin(v);
            stack[sp + 1] = Math.cos(v) * d;
            return true;
          case "cos":
            stack[sp] = Math.cos(v);
            stack[sp + 1] = -Math.sin(v) * d;
            return true;
          case "tan": {
            const cos = Math.cos(v);
            stack[sp] = Math.tan(v);
            stack[sp + 1] = d / (cos * cos);
            return true;
          }
          case "exp": {
            const expV = Math.exp(v);
            stack[sp] = expV;
            stack[sp + 1] = expV * d;
            return true;
          }
          case "log":
            stack[sp] = Math.log(v);
            stack[sp + 1] = d / v;
            return true;
          case "log10":
            stack[sp] = Math.log10(v);
            stack[sp + 1] = d / (v * Math.LN10);
            return true;
          case "sqrt": {
            const sqrtV = Math.sqrt(v);
            stack[sp] = sqrtV;
            stack[sp + 1] = d / (2 * sqrtV);
            return true;
          }
          case "abs":
            stack[sp] = Math.abs(v);
            stack[sp + 1] = v > 0 ? d : v < 0 ? -d : 0;
            return true;
          case "asin":
            stack[sp] = Math.asin(v);
            stack[sp + 1] = d / Math.sqrt(1 - v * v);
            return true;
          case "acos":
            stack[sp] = Math.acos(v);
            stack[sp + 1] = -d / Math.sqrt(1 - v * v);
            return true;
          case "atan":
            stack[sp] = Math.atan(v);
            stack[sp + 1] = d / (1 + v * v);
            return true;
          case "sinh":
            stack[sp] = Math.sinh(v);
            stack[sp + 1] = Math.cosh(v) * d;
            return true;
          case "cosh":
            stack[sp] = Math.cosh(v);
            stack[sp + 1] = Math.sinh(v) * d;
            return true;
          case "tanh": {
            const cosh = Math.cosh(v);
            stack[sp] = Math.tanh(v);
            stack[sp + 1] = d / (cosh * cosh);
            return true;
          }
          case "sign":
            stack[sp] = Math.sign(v);
            stack[sp + 1] = 0.0;
            return true;
          case "ceil":
            stack[sp] = Math.ceil(v);
            stack[sp + 1] = 0.0;
            return true;
          case "floor":
          case "integer":
            stack[sp] = Math.floor(v);
            stack[sp + 1] = 0.0;
            return true;
          case "round":
            stack[sp] = Math.round(v);
            stack[sp + 1] = 0.0;
            return true;
          case "Real":
          case "Integer":
          case "Boolean":
          case "max":
          case "min":
            return true;
        }
      }

      if (argCount === 2) {
        if (!evaluateArenaDualFlat(arena, firstArgId, valuesByStringId, seedStringId, stack, sp, preValuesByStringId)) {
          return false;
        }
        const secondArgId = arena.getExprLeft(exprId + 1);
        if (
          !evaluateArenaDualFlat(arena, secondArgId, valuesByStringId, seedStringId, stack, sp + 2, preValuesByStringId)
        ) {
          return false;
        }
        const aVal = stack[sp]!;
        const aDot = stack[sp + 1]!;
        const bVal = stack[sp + 2]!;
        const bDot = stack[sp + 3]!;

        switch (funcName) {
          case "atan2": {
            const denom = aVal * aVal + bVal * bVal;
            stack[sp] = Math.atan2(aVal, bVal);
            stack[sp + 1] = (aDot * bVal - aVal * bDot) / denom;
            return true;
          }
          case "max":
          case "$OMC$PositiveMax":
            stack[sp] = Math.max(aVal, bVal);
            stack[sp + 1] = aVal >= bVal ? aDot : bDot;
            return true;
          case "min":
            stack[sp] = Math.min(aVal, bVal);
            stack[sp + 1] = aVal <= bVal ? aDot : bDot;
            return true;
          case "pow": {
            if (bDot === 0) {
              const v = aVal ** bVal;
              stack[sp] = v;
              stack[sp + 1] = bVal * aVal ** (bVal - 1) * aDot;
            } else {
              const v = aVal ** bVal;
              stack[sp] = v;
              stack[sp + 1] = v * (bDot * Math.log(aVal) + (bVal * aDot) / aVal);
            }
            return true;
          }
          case "mod": {
            if (bVal === 0) return false;
            const q = Math.floor(aVal / bVal);
            stack[sp] = aVal - q * bVal;
            stack[sp + 1] = aDot - q * bDot;
            return true;
          }
          case "rem": {
            if (bVal === 0) return false;
            const q = Math.trunc(aVal / bVal);
            stack[sp] = aVal - q * bVal;
            stack[sp + 1] = aDot - q * bDot;
            return true;
          }
          case "div": {
            if (bVal === 0) return false;
            stack[sp] = Math.trunc(aVal / bVal);
            stack[sp + 1] = 0.0;
            return true;
          }
        }
      }

      if (
        funcName.includes("getTimeTableValue") ||
        funcName.includes("CombiTimeTable_getValue") ||
        funcName.includes("getTable1DValue") ||
        funcName.includes("CombiTable1D_getValue")
      ) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const icol =
          argIds.length > 1 ? evaluateArenaRuntime(arena, argIds[1]!, valuesByStringId, preValuesByStringId) : 1;
        let u = 0;
        let uDot = 0;
        if (argIds.length > 2) {
          if (
            evaluateArenaDualFlat(arena, argIds[2]!, valuesByStringId, seedStringId, stack, sp, preValuesByStringId)
          ) {
            u = stack[sp]!;
            uDot = stack[sp + 1]!;
          } else {
            u = evaluateArenaRuntime(arena, argIds[2]!, valuesByStringId, preValuesByStringId);
          }
        }
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        const is1D = funcName.includes("getTable1DValue") || funcName.includes("CombiTable1D_getValue");
        const { isAlreadyScaled, isAlreadyShifted } = inspectTimeTableArg(arena, argIds[2], funcName, cached);
        const evalFn = (val: number) =>
          is1D
            ? evalTable1DValue(cached, icol, val)
            : evalTimeTableValue(cached, icol, val, isAlreadyScaled, isAlreadyShifted);
        stack[sp] = evalFn(u);
        stack[sp + 1] = uDot !== 0 ? ((evalFn(u + 1e-7) - evalFn(u - 1e-7)) / 2e-7) * uDot : 0.0;
        return true;
      }

      if (funcName.includes("getTimeTableTmin")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        stack[sp] = evalTimeTableTmin(cached);
        stack[sp + 1] = 0.0;
        return true;
      }

      if (funcName.includes("getTimeTableTmax")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        stack[sp] = evalTimeTableTmax(cached);
        stack[sp + 1] = 0.0;
        return true;
      }

      if (funcName.includes("getNextTimeEvent")) {
        stack[sp] = 1e100;
        stack[sp + 1] = 0.0;
        return true;
      }

      return false;
    }
  }

  return false;
}

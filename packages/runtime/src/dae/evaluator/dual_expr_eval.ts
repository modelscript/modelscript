// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Forward-mode automatic differentiation evaluator using `Dual` objects over `DAEBuilder` arenas.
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
import { collectArgIds, Dual, inspectTimeTableArg } from "./dual.js";
import { evaluateArenaRuntime } from "./runtime_eval.js";

function resolveSubscriptNameDual(
  arena: DAEBuilder,
  exprId: number,
  dualVarsByStringId: Map<number, Dual> | (Dual | undefined)[],
  preValuesByStringId?: Float64Array | Map<number, number>,
): string | null {
  const baseId = arena.getExprData1(exprId);
  const firstIndexId = arena.getExprLeft(exprId);
  const rawCount = arena.getExprRight(exprId);
  const indexCount =
    rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstIndexId >= 0 && firstIndexId !== 0xffffffff ? 1 : 0;
  if (arena.getExprKind(baseId) === ExprKind.Name && indexCount >= 1) {
    const baseName = arena.interner.resolve(arena.getExprData1(baseId));
    if (!baseName) return null;
    const indices: number[] = [];
    for (let i = 0; i < indexCount; i++) {
      const idxExprId = i === 0 ? firstIndexId : arena.getExprLeft(exprId + i);
      const idxDual = evaluateArenaDualExpression(arena, idxExprId, dualVarsByStringId, preValuesByStringId);
      if (idxDual === null || !Number.isFinite(idxDual.val)) return null;
      indices.push(Math.round(idxDual.val));
    }
    return `${baseName}[${indices.join(",")}]`;
  }
  return null;
}

/**
 * Expression evaluator using dual numbers for forward-mode automatic differentiation.
 */
export function evaluateArenaDualExpression(
  arena: DAEBuilder,
  exprId: number,
  dualVarsByStringId: Map<number, Dual> | (Dual | undefined)[],
  preValuesByStringId?: Float64Array | Map<number, number>,
): Dual | null {
  if (exprId < 0) return null;

  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.RealLiteral:
      return Dual.constant(arena.getExprRealValue(exprId));

    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.EnumLiteral:
      return Dual.constant(arena.getExprData1(exprId));

    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      if (Array.isArray(dualVarsByStringId)) {
        return dualVarsByStringId[nameId] ?? null;
      } else {
        return dualVarsByStringId.get(nameId) ?? null;
      }
    }

    case ExprKind.Subscript: {
      const subName = resolveSubscriptNameDual(arena, exprId, dualVarsByStringId, preValuesByStringId);
      if (subName) {
        const subNameId = arena.interner.intern(subName);
        if (Array.isArray(dualVarsByStringId)) {
          return dualVarsByStringId[subNameId] ?? null;
        } else {
          return dualVarsByStringId.get(subNameId) ?? null;
        }
      }
      return null;
    }

    case ExprKind.Pre: {
      const argId = arena.getExprData1(exprId);
      const preEnv = preValuesByStringId ?? getArenaRuntimeState(arena).preValuesByStringId;
      if (preEnv instanceof Float64Array) {
        return Dual.constant(evaluateArenaRuntime(arena, argId, preEnv, preEnv));
      }
      const preMap = preEnv as unknown as { get?: (k: number) => number | undefined } | undefined;
      if (preMap && typeof preMap.get === "function") {
        if (arena.getExprKind(argId) === ExprKind.Name) {
          const v = preMap.get(arena.getExprData1(argId));
          if (typeof v === "number") return Dual.constant(v);
        } else if (arena.getExprKind(argId) === ExprKind.Subscript) {
          const subName = resolveSubscriptNameDual(arena, argId, dualVarsByStringId, preValuesByStringId);
          if (subName) {
            const v = preMap.get(arena.interner.intern(subName));
            if (typeof v === "number") return Dual.constant(v);
          }
        }
      }
      const cur = evaluateArenaDualExpression(arena, argId, dualVarsByStringId, preValuesByStringId);
      return cur !== null ? Dual.constant(cur.val) : null;
    }

    case ExprKind.Der: {
      const argId = arena.getExprData1(exprId);
      let innerName: string | null = null;
      if (arena.getExprKind(argId) === ExprKind.Name) {
        innerName = arena.interner.resolve(arena.getExprData1(argId)) ?? null;
      } else if (arena.getExprKind(argId) === ExprKind.Subscript) {
        innerName = resolveSubscriptNameDual(arena, argId, dualVarsByStringId, preValuesByStringId);
      }
      if (innerName) {
        const derNameId = arena.interner.intern(`der(${innerName})`);
        if (Array.isArray(dualVarsByStringId)) {
          return dualVarsByStringId[derNameId] ?? null;
        } else {
          return dualVarsByStringId.get(derNameId) ?? null;
        }
      }
      return null;
    }

    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId) as UnaryOp;
      const operand = evaluateArenaDualExpression(
        arena,
        arena.getExprLeft(exprId),
        dualVarsByStringId,
        preValuesByStringId,
      );
      if (operand === null) return null;
      switch (op) {
        case UnaryOp.Negate:
          return operand.neg();
        case UnaryOp.Not:
          return Dual.constant(operand.val === 0 ? 1 : 0);
        default:
          return operand;
      }
    }

    case ExprKind.Negate: {
      const operand = evaluateArenaDualExpression(
        arena,
        arena.getExprLeft(exprId),
        dualVarsByStringId,
        preValuesByStringId,
      );
      return operand ? operand.neg() : null;
    }

    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId) as BinOp;
      const left = evaluateArenaDualExpression(
        arena,
        arena.getExprLeft(exprId),
        dualVarsByStringId,
        preValuesByStringId,
      );
      const right = evaluateArenaDualExpression(
        arena,
        arena.getExprRight(exprId),
        dualVarsByStringId,
        preValuesByStringId,
      );

      if (
        (op === BinOp.Mul || op === BinOp.ElemMul) &&
        ((left !== null && left.val === 0 && left.dot === 0) || (right !== null && right.val === 0 && right.dot === 0))
      ) {
        return Dual.constant(0);
      }

      if (left === null || right === null) return null;

      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return left.add(right);
        case BinOp.Sub:
        case BinOp.ElemSub:
          return left.sub(right);
        case BinOp.Mul:
        case BinOp.ElemMul:
          return left.mul(right);
        case BinOp.Div:
        case BinOp.ElemDiv:
          return right.val !== 0 ? left.div(right) : null;
        case BinOp.Pow:
        case BinOp.ElemPow:
          return left.pow(right);
        case BinOp.Lt:
          return Dual.constant(left.val < right.val ? 1 : 0);
        case BinOp.Lte:
          return Dual.constant(left.val <= right.val ? 1 : 0);
        case BinOp.Gt:
          return Dual.constant(left.val > right.val ? 1 : 0);
        case BinOp.Gte:
          return Dual.constant(left.val >= right.val ? 1 : 0);
        case BinOp.Eq:
          return Dual.constant(left.val === right.val ? 1 : 0);
        case BinOp.Neq:
          return Dual.constant(left.val !== right.val ? 1 : 0);
        case BinOp.And:
          return Dual.constant(left.val !== 0 && right.val !== 0 ? 1 : 0);
        case BinOp.Or:
          return Dual.constant(left.val !== 0 || right.val !== 0 ? 1 : 0);
      }
      return null;
    }

    case ExprKind.IfElse: {
      const cond = evaluateArenaDualExpression(
        arena,
        arena.getExprData1(exprId),
        dualVarsByStringId,
        preValuesByStringId,
      );
      if (cond === null) return null;
      if (cond.val !== 0) {
        return evaluateArenaDualExpression(arena, arena.getExprLeft(exprId), dualVarsByStringId, preValuesByStringId);
      } else {
        return evaluateArenaDualExpression(arena, arena.getExprRight(exprId), dualVarsByStringId, preValuesByStringId);
      }
    }

    case ExprKind.Call: {
      const funcNameId = arena.getExprData1(exprId);
      const rawFuncName = arena.interner.resolve(funcNameId) ?? "";
      const funcName = rawFuncName.replace(/^(Modelica\.)?Math\./, "");
      const argCount = arena.getExprRight(exprId);
      const firstArgId = arena.getExprLeft(exprId);

      if (funcName === "initial") {
        return Dual.constant(getArenaRuntimeState(arena).isInitialPhase ? 1 : 0);
      }
      if (funcName === "terminal") {
        if (getArenaRuntimeState(arena).isTerminalPhase) return Dual.constant(1);
        const termId = arena.interner.intern("$terminal");
        const termDual = Array.isArray(dualVarsByStringId)
          ? dualVarsByStringId[termId]
          : dualVarsByStringId.get(termId);
        return Dual.constant(termDual?.val === 1 ? 1 : 0);
      }
      if (funcName === "pre") {
        if (argCount <= 0) return Dual.constant(0);
        const preEnv = preValuesByStringId ?? getArenaRuntimeState(arena).preValuesByStringId;
        if (preEnv instanceof Float64Array) {
          return Dual.constant(evaluateArenaRuntime(arena, firstArgId, preEnv, preEnv));
        }
        const cur = evaluateArenaDualExpression(arena, firstArgId, dualVarsByStringId, preValuesByStringId);
        return cur !== null ? Dual.constant(cur.val) : null;
      }
      if (
        funcName === "noEvent" ||
        funcName === "/*Real*/" ||
        funcName === "/*Integer*/" ||
        funcName === "/*Boolean*/"
      ) {
        return argCount > 0
          ? evaluateArenaDualExpression(arena, firstArgId, dualVarsByStringId, preValuesByStringId)
          : Dual.constant(0);
      }
      if (funcName === "homotopy") {
        if (argCount >= 2 && typeof arena.homotopyLambda === "number" && arena.homotopyLambda < 1.0) {
          const lambda = Math.max(0, Math.min(1, arena.homotopyLambda));
          const actualDual = evaluateArenaDualExpression(arena, firstArgId, dualVarsByStringId, preValuesByStringId);
          const secondArgId = arena.getExprLeft(exprId + 1);
          const simplifiedDual = evaluateArenaDualExpression(
            arena,
            secondArgId,
            dualVarsByStringId,
            preValuesByStringId,
          );
          if (actualDual === null || simplifiedDual === null) return null;
          return actualDual.mul(Dual.constant(lambda)).add(simplifiedDual.mul(Dual.constant(1.0 - lambda)));
        }
        return argCount > 0
          ? evaluateArenaDualExpression(arena, firstArgId, dualVarsByStringId, preValuesByStringId)
          : Dual.constant(0);
      }
      if (funcName === "smooth") {
        if (argCount > 1) {
          const secondArgId = arena.getExprLeft(exprId + 1);
          return evaluateArenaDualExpression(arena, secondArgId, dualVarsByStringId, preValuesByStringId);
        }
        return argCount > 0
          ? evaluateArenaDualExpression(arena, firstArgId, dualVarsByStringId, preValuesByStringId)
          : Dual.constant(0);
      }
      if (funcName === "semiLinear" && argCount >= 3) {
        const x = evaluateArenaDualExpression(arena, firstArgId, dualVarsByStringId, preValuesByStringId);
        const kPos = evaluateArenaDualExpression(
          arena,
          arena.getExprLeft(exprId + 1),
          dualVarsByStringId,
          preValuesByStringId,
        );
        const kNeg = evaluateArenaDualExpression(
          arena,
          arena.getExprLeft(exprId + 2),
          dualVarsByStringId,
          preValuesByStringId,
        );
        if (x === null || kPos === null || kNeg === null) return null;
        return x.val >= 0 ? kPos.mul(x) : kNeg.mul(x);
      }

      if (argCount === 1) {
        if (funcName === "der") {
          let innerName: string | null = null;
          if (arena.getExprKind(firstArgId) === ExprKind.Name) {
            innerName = arena.interner.resolve(arena.getExprData1(firstArgId)) ?? null;
          } else if (arena.getExprKind(firstArgId) === ExprKind.Subscript) {
            innerName = resolveSubscriptNameDual(arena, firstArgId, dualVarsByStringId, preValuesByStringId);
          }
          if (innerName) {
            const derNameId = arena.interner.intern(`der(${innerName})`);
            return Array.isArray(dualVarsByStringId)
              ? (dualVarsByStringId[derNameId] ?? null)
              : (dualVarsByStringId.get(derNameId) ?? null);
          }
          return null;
        }
        const arg = evaluateArenaDualExpression(arena, firstArgId, dualVarsByStringId, preValuesByStringId);
        if (arg === null) return null;
        switch (funcName) {
          case "sin":
            return Dual.sin(arg);
          case "cos":
            return Dual.cos(arg);
          case "tan":
            return Dual.tan(arg);
          case "asin":
            return Dual.asin(arg);
          case "acos":
            return Dual.acos(arg);
          case "atan":
            return Dual.atan(arg);
          case "sinh":
            return Dual.sinh(arg);
          case "cosh":
            return Dual.cosh(arg);
          case "tanh":
            return Dual.tanh(arg);
          case "exp":
            return Dual.exp(arg);
          case "log":
            return Dual.log(arg);
          case "log10":
            return Dual.log10(arg);
          case "sqrt":
            return Dual.sqrt(arg);
          case "abs":
            return Dual.abs(arg);
          case "sign":
            return Dual.sign(arg);
          case "ceil":
            return Dual.ceil(arg);
          case "floor":
          case "integer":
            return Dual.floor(arg);
          case "round":
            return Dual.constant(Math.round(arg.val));
          case "Real":
          case "Integer":
          case "Boolean":
          case "max":
          case "min":
            return arg;
        }
      }

      if (argCount === 2) {
        const arg0 = evaluateArenaDualExpression(arena, firstArgId, dualVarsByStringId, preValuesByStringId);
        const secondArgId = arena.getExprLeft(exprId + 1);
        const arg1 = evaluateArenaDualExpression(arena, secondArgId, dualVarsByStringId, preValuesByStringId);
        if (arg0 === null || arg1 === null) return null;
        switch (funcName) {
          case "atan2":
            return Dual.atan2(arg0, arg1);
          case "max":
          case "$OMC$PositiveMax":
            return Dual.max(arg0, arg1);
          case "min":
            return Dual.min(arg0, arg1);
          case "pow":
            return arg0.pow(arg1);
          case "mod": {
            if (arg1.val === 0) return null;
            const q = Math.floor(arg0.val / arg1.val);
            return new Dual(arg0.val - q * arg1.val, arg0.dot - q * arg1.dot);
          }
          case "rem": {
            if (arg1.val === 0) return null;
            const q = Math.trunc(arg0.val / arg1.val);
            return new Dual(arg0.val - q * arg1.val, arg0.dot - q * arg1.dot);
          }
          case "div": {
            if (arg1.val === 0) return null;
            return Dual.constant(Math.trunc(arg0.val / arg1.val));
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
        const icolDual =
          argIds.length > 1
            ? evaluateArenaDualExpression(arena, argIds[1]!, dualVarsByStringId, preValuesByStringId)
            : null;
        const uDual =
          argIds.length > 2
            ? evaluateArenaDualExpression(arena, argIds[2]!, dualVarsByStringId, preValuesByStringId)
            : null;
        const icol = icolDual ? icolDual.val : 1;
        const u = uDual ? uDual.val : 0;
        const uDot = uDual ? uDual.dot : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        const is1D = funcName.includes("getTable1DValue") || funcName.includes("CombiTable1D_getValue");
        const { isAlreadyScaled, isAlreadyShifted } = inspectTimeTableArg(arena, argIds[2], funcName, cached);
        const evalFn = (val: number) =>
          is1D
            ? evalTable1DValue(cached, icol, val)
            : evalTimeTableValue(cached, icol, val, isAlreadyScaled, isAlreadyShifted);
        const fVal = evalFn(u);
        const fDot = uDot !== 0 ? ((evalFn(u + 1e-7) - evalFn(u - 1e-7)) / 2e-7) * uDot : 0;
        return new Dual(fVal, fDot);
      }

      if (funcName.includes("getTimeTableTmin")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        return Dual.constant(evalTimeTableTmin(cached));
      }

      if (funcName.includes("getTimeTableTmax")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        return Dual.constant(evalTimeTableTmax(cached));
      }

      if (funcName.includes("getNextTimeEvent")) {
        return Dual.constant(1e100);
      }

      return null;
    }
  }

  return null;
}

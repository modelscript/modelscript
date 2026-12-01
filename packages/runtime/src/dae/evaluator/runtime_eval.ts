// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-garbage runtime evaluator for numerical simulation loops over `DAEBuilder` arenas.
 */

import { evaluateMslCFunction, isMslCFunction } from "../../util/msl_ffi.js";
import { getArenaRuntimeState } from "../arena_runtime_state.js";
import { defaultUnboxedExternalFunctions } from "../polyglot_inliner.js";
import { BinOp, type DAEBuilder, ExprKind, UnaryOp } from "../wasm_dae.js";
import { evaluateArenaFunctionCall, executeArenaFunction } from "../wasm_statement_executor.js";
import {
  evalTable1DValue,
  evalTimeTableTmax,
  evalTimeTableTmin,
  evalTimeTableValue,
  getOrCreateCachedTable,
} from "../wasm_table.js";
import { collectArgIds, inspectTimeTableArg, readNumericLookup } from "./dual.js";
import { getSequenceElements } from "./value_types.js";

export function resolveSubscriptNameRuntime(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): string | null {
  const baseId = arena.getExprData1(exprId);
  const firstIndexId = arena.getExprLeft(exprId);
  const rawCount = arena.getExprRight(exprId);
  const indexCount =
    rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstIndexId >= 0 && firstIndexId !== 0xffffffff ? 1 : 0;
  if (arena.getExprKind(baseId) === ExprKind.Name && indexCount >= 1) {
    const baseName = arena.interner.resolve(arena.getExprData1(baseId));
    if (!baseName) return null;
    if (indexCount === 1) {
      const idx = Math.round(evaluateArenaRuntime(arena, firstIndexId, valuesByStringId, preValuesByStringId));
      return `${baseName}[${idx}]`;
    }
    const indexIds = collectArgIds(arena, exprId, firstIndexId, indexCount);
    const indices = indexIds.map((id) =>
      Math.round(evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId)),
    );
    return `${baseName}[${indices.join(",")}]`;
  }
  return null;
}

/**
 * Highly optimized, zero-garbage runtime evaluator for numerical simulation loops.
 * Evaluates a `DAEBuilder` arena expression tree (`exprId`) directly to a 64-bit float (`number`)
 * using a dense, flat `Float64Array` (`valuesByStringId`) indexed by interned string IDs.
 *
 * Key runtime behaviors:
 * - **Literals & Variables:** O(1) lookup of `ExprKind.Name` and `ExprKind.Der` via interned string IDs.
 * - **Synchronous / Discrete `pre()`:** Evaluates sub-expressions against `preValuesByStringId` snapshot.
 * - **Hybrid Event Intrinsics:** Supports `edge()`, `change()`, periodic `sample(start, interval)`,
 *   `initial()`, `terminal()`, `delay()` (with binary-searched linear interpolation over history buffers),
 *   and `homotopy(actual, simplified)` continuation blending.
 * - **Math & Table Builtins:** Fast-paths unary/binary `Modelica.Math` intrinsics, array reductions,
 *   and `CombiTimeTable` 1D/time-table interpolation.
 *
 * @param arena Backing `DAEBuilder` containing the flat expression arena.
 * @param exprId Root expression index in `arena.exprData`.
 * @param valuesByStringId Current state/algebraic/parameter values indexed by `arena.interner` ID.
 * @param preValuesByStringId Optional discrete pre-event value snapshot indexed by `arena.interner` ID.
 * @returns Evaluated numeric value (`1` / `0` for booleans).
 */
export function evaluateArenaRuntime(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): number {
  if (exprId < 0) return 0;

  const kind = arena.getExprKind(exprId);

  switch (kind) {
    // 1. Scalar Literals
    case ExprKind.RealLiteral:
      return arena.getExprRealValue(exprId);

    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.EnumLiteral:
      return arena.getExprData1(exprId);

    case ExprKind.StringLiteral:
      return 0;

    // 2. Variable & State Derivative Lookups (O(1) via interned string ID)
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      return valuesByStringId[nameId] ?? 0;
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
        return valuesByStringId[derNameId] ?? 0;
      }
      return 0;
    }

    // 3. Discrete Pre-Value Snapshot (`pre(x)`)
    case ExprKind.Pre: {
      const argId = arena.getExprData1(exprId);
      const snapshotEnv = preValuesByStringId ?? valuesByStringId;
      return evaluateArenaRuntime(arena, argId, snapshotEnv, snapshotEnv);
    }

    // 4. Unary & Binary Arithmetic / Relational / Logical Operators
    case ExprKind.Negate: {
      return -evaluateArenaRuntime(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
    }

    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId) as UnaryOp;
      const operand = evaluateArenaRuntime(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
      if (op === UnaryOp.Negate) return -operand;
      if (op === UnaryOp.Not) return operand === 0 ? 1 : 0;
      return operand;
    }

    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId) as BinOp;
      const left = evaluateArenaRuntime(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
      const right = evaluateArenaRuntime(arena, arena.getExprRight(exprId), valuesByStringId, preValuesByStringId);

      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return left + right;
        case BinOp.Sub:
        case BinOp.ElemSub:
          return left - right;
        case BinOp.Mul:
        case BinOp.ElemMul:
          return left * right;
        case BinOp.Div:
        case BinOp.ElemDiv:
          return left / right;
        case BinOp.Pow:
        case BinOp.ElemPow:
          return Math.pow(left, right);
        case BinOp.Lt:
          return left < right ? 1 : 0;
        case BinOp.Lte:
          return left <= right ? 1 : 0;
        case BinOp.Gt:
          return left > right ? 1 : 0;
        case BinOp.Gte:
          return left >= right ? 1 : 0;
        case BinOp.Eq:
          return left === right ? 1 : 0;
        case BinOp.Neq:
          return left !== right ? 1 : 0;
        case BinOp.And:
          return left !== 0 && right !== 0 ? 1 : 0;
        case BinOp.Or:
          return left !== 0 || right !== 0 ? 1 : 0;
      }
      return 0;
    }

    // 5. Conditional Branching (`if cond then a else b`)
    case ExprKind.IfElse: {
      const cond = evaluateArenaRuntime(arena, arena.getExprData1(exprId), valuesByStringId, preValuesByStringId);
      if (cond !== 0) {
        return evaluateArenaRuntime(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
      } else {
        return evaluateArenaRuntime(arena, arena.getExprRight(exprId), valuesByStringId, preValuesByStringId);
      }
    }

    // 6. Dynamic Subscript Resolution (`x[i]` / `x[i,j]` resolved via scalarized interned name, or `fn(...)[k]` output indexing)
    case ExprKind.Subscript: {
      const baseId = arena.getExprData1(exprId);
      if (baseId >= 0 && arena.getExprKind(baseId) === ExprKind.Call) {
        const firstVal = evaluateArenaRuntime(arena, baseId, valuesByStringId, preValuesByStringId);
        const idxExprId = arena.getExprLeft(exprId);
        const idx =
          idxExprId >= 0
            ? Math.round(evaluateArenaRuntime(arena, idxExprId, valuesByStringId, preValuesByStringId))
            : 1;
        if (idx <= 1) return firstVal;
        const rootArena = arena.parentDae ?? arena;
        const lastOuts = (getArenaRuntimeState(arena).lastFunctionOutputs ??
          getArenaRuntimeState(rootArena).lastFunctionOutputs) as number[] | undefined;
        if (Array.isArray(lastOuts) && idx - 1 < lastOuts.length) {
          return lastOuts[idx - 1] ?? firstVal;
        }
        return firstVal;
      }
      const subName = resolveSubscriptNameRuntime(arena, exprId, valuesByStringId, preValuesByStringId);
      if (subName) {
        const subscriptedNameId = arena.interner.intern(subName);
        return valuesByStringId[subscriptedNameId] ?? 0;
      }
      return 0;
    }

    // 7. Aggregate / Range / Tuple Fallbacks in Scalar Context
    case ExprKind.ArrayCtor: {
      const count = arena.getExprData1(exprId);
      const firstElem = arena.getExprLeft(exprId);
      if (count > 0) {
        return evaluateArenaRuntime(arena, firstElem, valuesByStringId, preValuesByStringId);
      }
      return 0;
    }

    case ExprKind.Range: {
      const startId = arena.getExprData1(exprId);
      return evaluateArenaRuntime(arena, startId, valuesByStringId, preValuesByStringId);
    }

    case ExprKind.Tuple: {
      const firstElem = arena.getExprLeft(exprId);
      if (firstElem < 0 || firstElem === 0xffffffff) return 0;
      return evaluateArenaRuntime(arena, firstElem, valuesByStringId, preValuesByStringId);
    }

    case ExprKind.Colon:
    case ExprKind.Comprehension:
      return 0;

    case ExprKind.TensorSlice: {
      const base = arena.getExprData1(exprId);
      return evaluateArenaRuntime(arena, base, valuesByStringId, preValuesByStringId);
    }
    case ExprKind.TensorBroadcast:
    case ExprKind.TensorMap: {
      const op = arena.getExprLeft(exprId);
      return evaluateArenaRuntime(arena, op, valuesByStringId, preValuesByStringId);
    }
    case ExprKind.TensorMatMul: {
      const left = arena.getExprLeft(exprId);
      const right = arena.getExprRight(exprId);
      return (
        evaluateArenaRuntime(arena, left, valuesByStringId, preValuesByStringId) *
        evaluateArenaRuntime(arena, right, valuesByStringId, preValuesByStringId)
      );
    }
    case ExprKind.TensorReduce: {
      const op = arena.getExprLeft(exprId);
      return evaluateArenaRuntime(arena, op, valuesByStringId, preValuesByStringId);
    }

    // 8. Intrinsic & Built-in Function Calls
    case ExprKind.Call: {
      const funcNameId = arena.getExprData1(exprId);
      const rawFuncName = arena.interner.resolve(funcNameId) ?? "";
      const funcName = rawFuncName.replace(/^(Modelica\.)?Math\./, "");
      const argCount = arena.getExprRight(exprId);
      const firstArgId = arena.getExprLeft(exprId);

      // 8.0 Unboxed Polyglot External FFI fast path (zero per-call JS boxing)
      const unboxedId =
        defaultUnboxedExternalFunctions.getId(rawFuncName) >= 0
          ? defaultUnboxedExternalFunctions.getId(rawFuncName)
          : defaultUnboxedExternalFunctions.getId(funcName);
      if (unboxedId >= 0) {
        if (argCount === 1) {
          const a0 = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
          return defaultUnboxedExternalFunctions.invokeScalar1(unboxedId, a0);
        }
        if (argCount === 2) {
          const a0 = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
          const a1 = evaluateArenaRuntime(arena, arena.getExprLeft(exprId + 1), valuesByStringId, preValuesByStringId);
          return defaultUnboxedExternalFunctions.invokeScalar2(unboxedId, a0, a1);
        }
        const evalArgs: number[] = [];
        for (let i = 0; i < argCount; i++) {
          const argExprId = i === 0 ? firstArgId : arena.getExprLeft(exprId + i);
          evalArgs.push(evaluateArenaRuntime(arena, argExprId, valuesByStringId, preValuesByStringId));
        }
        return defaultUnboxedExternalFunctions.invokeScalarN(unboxedId, evalArgs);
      }

      // 8a. Synchronous Event, Clock, Delay, and Homotopy Intrinsics
      switch (funcName) {
        case "pre": {
          if (argCount > 0) {
            const snapshotEnv = preValuesByStringId ?? valuesByStringId;
            return evaluateArenaRuntime(arena, firstArgId, snapshotEnv, snapshotEnv);
          }
          return 0;
        }
        case "edge": {
          // Rising edge detector: true when current boolean is true (`!== 0`) and previous was false (`=== 0`).
          if (argCount > 0 && preValuesByStringId) {
            const curr = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const prev = evaluateArenaRuntime(arena, firstArgId, preValuesByStringId, preValuesByStringId);
            return curr !== 0 && prev === 0 ? 1 : 0;
          }
          return 0;
        }
        case "change": {
          // Value change detector: true whenever current scalar value differs from its pre-event snapshot.
          if (argCount > 0 && preValuesByStringId) {
            const curr = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const prev = evaluateArenaRuntime(arena, firstArgId, preValuesByStringId, preValuesByStringId);
            return curr !== prev ? 1 : 0;
          }
          return 0;
        }
        case "sample": {
          // Periodic sample trigger at `t = start + k * interval` within numerical tolerance.
          if (argCount >= 2) {
            const start = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const secondArgId = arena.getExprLeft(exprId + 1);
            const interval = evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
            if (interval > 0) {
              const timeId = arena.interner.intern("time");
              const t = valuesByStringId[timeId] ?? 0;
              if (t >= start - 1e-7) {
                const k = Math.round((t - start) / interval);
                if (k >= 0 && Math.abs(t - (start + k * interval)) <= Math.max(1e-7, 1e-9 * Math.abs(t))) {
                  return 1;
                }
              }
            }
          }
          return 0;
        }
        case "initial":
          return getArenaRuntimeState(arena).isInitialPhase ? 1 : 0;
        case "terminal": {
          if (getArenaRuntimeState(arena).isTerminalPhase) return 1;
          const internable = arena as DAEBuilder & { intern?: (s: string) => number };
          const termId =
            typeof internable.intern === "function"
              ? internable.intern("$terminal")
              : arena.interner.intern("$terminal");
          const termVal = readNumericLookup(valuesByStringId, termId);
          return termVal === 1 ? 1 : 0;
        }
        case "delay": {
          // Continuous transport delay `delay(expr, delayTime[, delayMax])`: records `(t, currVal)` samples per `exprId`
          // and performs binary search + linear interpolation at `queryTime = t - delayTime`.
          if (argCount >= 2) {
            const currVal = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const secondArgId = arena.getExprLeft(exprId + 1);
            const delayTime = evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
            const delayMax =
              argCount >= 3
                ? evaluateArenaRuntime(arena, arena.getExprLeft(exprId + 2), valuesByStringId, preValuesByStringId)
                : delayTime;
            if (delayTime <= 0) return currVal;
            const timeId = arena.interner.intern("time");
            const currentTime = valuesByStringId[timeId] ?? 0;
            let delayMap = getArenaRuntimeState(arena).delayHistory as
              Map<number, { t: number[]; v: number[] }> | undefined;
            if (!delayMap) {
              delayMap = new Map();
              getArenaRuntimeState(arena).delayHistory = delayMap;
            }
            let buf = delayMap.get(exprId);
            if (!buf) {
              buf = { t: [currentTime], v: [currVal] };
              delayMap.set(exprId, buf);
              return currVal;
            }
            const lastIdx = buf.t.length - 1;
            if (lastIdx >= 0 && Math.abs(currentTime - buf.t[lastIdx]!) <= 1e-12) {
              buf.v[lastIdx] = currVal;
            } else if (lastIdx >= 0 && currentTime < buf.t[lastIdx]! - 1e-12) {
              while (buf.t.length > 0 && buf.t[buf.t.length - 1]! >= currentTime - 1e-12) {
                buf.t.pop();
                buf.v.pop();
              }
              buf.t.push(currentTime);
              buf.v.push(currVal);
            } else {
              buf.t.push(currentTime);
              buf.v.push(currVal);
            }
            if (buf.t.length > 4096) {
              const cutoff = currentTime - Math.max(delayMax, delayTime) - 1.0;
              let pruneIdx = 0;
              while (pruneIdx < buf.t.length - 2 && buf.t[pruneIdx + 1]! < cutoff) {
                pruneIdx++;
              }
              if (pruneIdx > 0) {
                buf.t.splice(0, pruneIdx);
                buf.v.splice(0, pruneIdx);
              }
            }
            const queryTime = currentTime - delayTime;
            if (queryTime <= buf.t[0]!) {
              return buf.v[0]!;
            }
            if (queryTime >= buf.t[buf.t.length - 1]!) {
              return buf.v[buf.v.length - 1]!;
            }
            let lo = 0;
            let hi = buf.t.length - 1;
            while (lo < hi - 1) {
              const mid = (lo + hi) >> 1;
              if (buf.t[mid]! <= queryTime) lo = mid;
              else hi = mid;
            }
            const t0 = buf.t[lo]!;
            const t1 = buf.t[hi]!;
            const v0 = buf.v[lo]!;
            const v1 = buf.v[hi]!;
            if (Math.abs(t1 - t0) < 1e-15) return v1;
            return v0 + ((queryTime - t0) / (t1 - t0)) * (v1 - v0);
          }
          return argCount > 0 ? evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId) : 0;
        }
        case "noEvent":
        case "/*Real*/":
        case "/*Integer*/":
        case "/*Boolean*/":
          return argCount > 0 ? evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId) : 0;
        case "smooth":
          if (argCount > 1) {
            const secondArgId = arena.getExprLeft(exprId + 1);
            return evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
          }
          return argCount > 0 ? evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId) : 0;
        case "homotopy": {
          // Homotopy continuation blending: `lambda * actual + (1 - lambda) * simplified`.
          if (argCount >= 2 && typeof arena.homotopyLambda === "number" && arena.homotopyLambda < 1.0) {
            const lambda = Math.max(0, Math.min(1, arena.homotopyLambda));
            const actualVal = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const secondArgId = arena.getExprLeft(exprId + 1);
            const simplifiedVal = evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
            return lambda * actualVal + (1.0 - lambda) * simplifiedVal;
          }
          return argCount > 0 ? evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId) : 0;
        }
        case "semiLinear": {
          if (argCount >= 3) {
            const x = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const kPos = evaluateArenaRuntime(
              arena,
              arena.getExprLeft(exprId + 1),
              valuesByStringId,
              preValuesByStringId,
            );
            const kNeg = evaluateArenaRuntime(
              arena,
              arena.getExprLeft(exprId + 2),
              valuesByStringId,
              preValuesByStringId,
            );
            return x >= 0 ? kPos * x : kNeg * x;
          }
          return 0;
        }
        case "activeState":
        case "ticksInState":
        case "timeInState": {
          const readVar = (id: number): number | undefined => readNumericLookup(valuesByStringId, id);
          if (argCount >= 1 && firstArgId >= 0) {
            const argName = arena.interner.resolve(arena.getExprData1(firstArgId)) ?? "";
            const key1 = arena.interner.intern(`$${funcName}(${argName})`);
            const val1 = readVar(key1);
            if (val1 !== undefined && val1 !== 0) return val1;
            const key2 = arena.interner.intern(`${funcName}(${argName})`);
            const val2 = readVar(key2);
            if (val2 !== undefined && val2 !== 0) return val2;
            return val1 ?? 0;
          }
          const bareKey = arena.interner.intern(`$${funcName}`);
          return readVar(bareKey) ?? 0;
        }
      }

      // 8b. Single-Argument Mathematical Intrinsics
      if (argCount === 1) {
        const arg = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
        switch (funcName) {
          case "sin":
            return Math.sin(arg);
          case "cos":
            return Math.cos(arg);
          case "tan":
            return Math.tan(arg);
          case "asin":
            return Math.asin(arg);
          case "acos":
            return Math.acos(arg);
          case "atan":
            return Math.atan(arg);
          case "sinh":
            return Math.sinh(arg);
          case "cosh":
            return Math.cosh(arg);
          case "tanh":
            return Math.tanh(arg);
          case "exp":
            return Math.exp(arg);
          case "log":
            return Math.log(arg);
          case "log10":
            return Math.log10(arg);
          case "sqrt":
            return Math.sqrt(arg);
          case "abs":
            return Math.abs(arg);
          case "sign":
            return Math.sign(arg);
          case "ceil":
            return Math.ceil(arg);
          case "floor":
          case "integer":
            return Math.floor(arg);
          case "round":
            return Math.round(arg);
          case "Real":
          case "Integer":
          case "Boolean":
          case "max":
          case "min":
            return arg;
          case "der": {
            let varName: string | null = null;
            if (arena.getExprKind(firstArgId) === ExprKind.Name) {
              varName = arena.interner.resolve(arena.getExprData1(firstArgId)) ?? null;
            } else if (arena.getExprKind(firstArgId) === ExprKind.Subscript) {
              varName = resolveSubscriptNameRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            }
            if (varName) {
              const derNameId = arena.interner.intern(`der(${varName})`);
              return valuesByStringId[derNameId] ?? 0;
            }
            return 0;
          }
        }
      }

      // 8c. Two-Argument Mathematical & Division Intrinsics
      if (argCount === 2) {
        const arg0 = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
        const secondArgId = arena.getExprLeft(exprId + 1);
        const arg1 = evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
        switch (funcName) {
          case "atan2":
            return Math.atan2(arg0, arg1);
          case "max":
          case "$OMC$PositiveMax":
            return Math.max(arg0, arg1);
          case "min":
            return Math.min(arg0, arg1);
          case "mod":
            return arg1 !== 0 ? arg0 - Math.floor(arg0 / arg1) * arg1 : 0;
          case "rem":
            return arg1 !== 0 ? arg0 - Math.trunc(arg0 / arg1) * arg1 : 0;
          case "div":
            return arg1 !== 0 ? Math.trunc(arg0 / arg1) : 0;
          case "pow":
            return Math.pow(arg0, arg1);
          case "cross":
            return 0;
        }
      }

      // 8d. Variadic Array Reductions & External CombiTimeTable Lookups
      if (funcName === "max" || funcName === "min") {
        if (argCount > 0) {
          const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
          let result = evaluateArenaRuntime(arena, argIds[0] as number, valuesByStringId, preValuesByStringId);
          for (let a = 1; a < argCount; a++) {
            const val = evaluateArenaRuntime(arena, argIds[a] as number, valuesByStringId, preValuesByStringId);
            result = funcName === "max" ? Math.max(result, val) : Math.min(result, val);
          }
          return result;
        }
      }

      if (funcName === "cat" && argCount > 1) {
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        let result = 0;
        for (let a = 1; a < argIds.length; a++) {
          result += evaluateArenaRuntime(arena, argIds[a] as number, valuesByStringId, preValuesByStringId);
        }
        return result;
      }

      if (funcName === "fill" && argCount > 0) {
        return evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
      }

      if (funcName === "zeros") return 0;
      if (funcName === "ones") return 1;
      if (funcName === "identity" || funcName === "diagonal") return 0;
      if (funcName === "size" || funcName === "ndims") return 0;

      if ((funcName === "transpose" || funcName === "symmetric") && argCount > 0) {
        return evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
      }

      if ((funcName === "sum" || funcName === "product") && argCount > 0) {
        if (argCount === 1) {
          return evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
        }
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        let result = funcName === "product" ? 1 : 0;
        for (const id of argIds) {
          const val = evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId);
          result = funcName === "product" ? result * val : result + val;
        }
        return result;
      }

      if (funcName.includes("getTable1DValue") || funcName.includes("CombiTable1D_getValue")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const icol =
          argIds.length > 1 ? evaluateArenaRuntime(arena, argIds[1]!, valuesByStringId, preValuesByStringId) : 1;
        const u =
          argIds.length > 2 ? evaluateArenaRuntime(arena, argIds[2]!, valuesByStringId, preValuesByStringId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        return evalTable1DValue(cached, icol, u);
      }

      if (funcName.includes("getTimeTableValue") || funcName.includes("CombiTimeTable_getValue")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const icol =
          argIds.length > 1 ? evaluateArenaRuntime(arena, argIds[1]!, valuesByStringId, preValuesByStringId) : 1;
        const timeIn =
          argIds.length > 2 ? evaluateArenaRuntime(arena, argIds[2]!, valuesByStringId, preValuesByStringId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        const { isAlreadyScaled, isAlreadyShifted } = inspectTimeTableArg(arena, argIds[2], funcName, cached);
        return evalTimeTableValue(cached, icol, timeIn, isAlreadyScaled, isAlreadyShifted);
      }

      if (funcName.includes("getTimeTableTmin")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        return evalTimeTableTmin(cached);
      }

      if (funcName.includes("getTimeTableTmax")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        return evalTimeTableTmax(cached);
      }

      if (funcName.includes("getNextTimeEvent")) {
        return 1e100;
      }

      // 8d-2. Modelica.Math.BooleanVectors reductions (andTrue, anyTrue, oneTrue, firstTrueIndex, allTrue, countTrue)
      if (
        rawFuncName.includes("BooleanVectors.") ||
        funcName === "andTrue" ||
        funcName === "anyTrue" ||
        funcName === "oneTrue" ||
        funcName === "firstTrueIndex"
      ) {
        const bvShort = rawFuncName.includes(".") ? rawFuncName.slice(rawFuncName.lastIndexOf(".") + 1) : funcName;
        if (
          (bvShort === "andTrue" ||
            bvShort === "allTrue" ||
            bvShort === "anyTrue" ||
            bvShort === "oneTrue" ||
            bvShort === "firstTrueIndex" ||
            bvShort === "countTrue") &&
          argCount >= 1
        ) {
          const vals: number[] = [];
          const argKind = arena.getExprKind(firstArgId);
          if (argKind === ExprKind.ArrayCtor) {
            const count = arena.getExprData1(firstArgId);
            const firstElem = arena.getExprLeft(firstArgId);
            const elemIds = getSequenceElements(arena, firstArgId, count, firstElem);
            for (const eid of elemIds) {
              vals.push(evaluateArenaRuntime(arena, eid, valuesByStringId, preValuesByStringId));
            }
          } else if (argKind === ExprKind.Name) {
            const vName = arena.interner.resolve(arena.getExprData1(firstArgId)) ?? "";
            const vIdx = arena.getVarIdxByName(vName);
            const dims = vIdx !== -1 ? arena.getVarShape?.(vIdx) : undefined;
            if (dims && dims.length === 1 && dims[0]! > 0) {
              for (let k = 1; k <= dims[0]!; k++) {
                const elemId = arena.interner.intern(`${vName}[${k}]`);
                vals.push(valuesByStringId[elemId] ?? 0);
              }
            } else {
              for (let k = 1; k <= 1024; k++) {
                const elemName = `${vName}[${k}]`;
                if (arena.getVarIdxByName(elemName) === -1) break;
                const elemId = arena.interner.intern(elemName);
                vals.push(valuesByStringId[elemId] ?? 0);
              }
            }
          }
          if (bvShort === "andTrue" || bvShort === "allTrue") {
            return vals.every((v) => v !== 0) ? 1 : 0;
          }
          if (bvShort === "anyTrue") {
            return vals.some((v) => v !== 0) ? 1 : 0;
          }
          if (bvShort === "oneTrue") {
            let countTrue = 0;
            for (const v of vals) if (v !== 0) countTrue++;
            return countTrue === 1 ? 1 : 0;
          }
          if (bvShort === "countTrue") {
            let countTrue = 0;
            for (const v of vals) if (v !== 0) countTrue++;
            return countTrue;
          }
          if (bvShort === "firstTrueIndex") {
            for (let k = 0; k < vals.length; k++) {
              if (vals[k] !== 0) return k + 1;
            }
            return 0;
          }
        }
      }

      // 8e. Fallback to external MSL C FFI or user-defined functions in `arena.functions`
      const cleanName = rawFuncName.replace(/^\.+/, "");
      const shortName = cleanName.includes(".") ? cleanName.slice(cleanName.lastIndexOf(".") + 1) : cleanName;
      if (isMslCFunction(cleanName) || isMslCFunction(shortName)) {
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const argVals = argIds.map((id) => {
          if (arena.getExprKind(id) === ExprKind.StringLiteral) {
            return arena.interner.resolve(arena.getExprData1(id)) ?? "";
          }
          return evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId);
        });
        const cRes = evaluateMslCFunction(isMslCFunction(cleanName) ? cleanName : shortName, argVals);
        if (typeof cRes === "number") return cRes;
        if (typeof cRes === "boolean") return cRes ? 1 : 0;
      }

      const rootArena = arena.parentDae;
      const fnArena =
        arena.functions?.get(funcNameId) ??
        arena.getFunction?.(funcNameId) ??
        arena.getFunction?.(rawFuncName) ??
        arena.getFunction?.(cleanName) ??
        arena.getFunction?.(funcName) ??
        arena.getFunction?.(shortName) ??
        rootArena?.functions?.get(funcNameId) ??
        rootArena?.getFunction?.(funcNameId) ??
        rootArena?.getFunction?.(rawFuncName) ??
        rootArena?.getFunction?.(cleanName) ??
        rootArena?.getFunction?.(funcName) ??
        rootArena?.getFunction?.(shortName);
      if (fnArena) {
        if (!fnArena.parentDae) {
          fnArena.parentDae = rootArena ?? arena;
        }
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const argVals = argIds.map((id) => evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId));
        const parentLookup = (calledId: number, calledArgs: number[]): number | null => {
          const calledName =
            fnArena.interner.resolve(calledId) ??
            arena.interner.resolve(calledId) ??
            rootArena?.interner.resolve(calledId) ??
            "";
          const calledClean = calledName.replace(/^\.+/, "");
          const calledShort = calledClean.includes(".")
            ? calledClean.slice(calledClean.lastIndexOf(".") + 1)
            : calledClean;
          const subArena =
            fnArena.functions?.get(calledId) ??
            fnArena.getFunction?.(calledId) ??
            fnArena.getFunction?.(calledName) ??
            fnArena.getFunction?.(calledClean) ??
            arena.functions?.get(calledId) ??
            arena.getFunction?.(calledName) ??
            arena.getFunction?.(calledClean) ??
            arena.getFunction?.(calledShort) ??
            rootArena?.functions?.get(calledId) ??
            rootArena?.getFunction?.(calledName) ??
            rootArena?.getFunction?.(calledClean) ??
            rootArena?.getFunction?.(calledShort);
          if (subArena) {
            if (!subArena.parentDae) {
              subArena.parentDae = rootArena ?? arena;
            }
            return executeArenaFunction(subArena, calledArgs, parentLookup);
          }
          return null;
        };
        if (!fnArena.externalDecl) {
          const res = executeArenaFunction(fnArena, argVals, parentLookup);
          const fnOutputs = getArenaRuntimeState(fnArena).lastOutputs;
          if (Array.isArray(fnOutputs)) {
            getArenaRuntimeState(arena).lastFunctionOutputs = fnOutputs;
          }
          if (res !== null && Number.isFinite(res)) return res;
        }
        const cevalRes = evaluateArenaFunctionCall(rootArena ?? arena, funcNameId, argVals);
        if (typeof cevalRes === "number") return cevalRes;
        if (typeof cevalRes === "boolean") return cevalRes ? 1 : 0;
      }

      return 0;
    }
  }

  return 0;
}

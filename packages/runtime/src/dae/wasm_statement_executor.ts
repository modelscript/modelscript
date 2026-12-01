// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable @typescript-eslint/no-implied-eval */

/**
 * Procedural algorithm statement execution module.
 * Executes Modelica algorithm sections (`for`, `while`, `assignment`, `if`, `when`, `return`, `break`)
 * using the DAEBuilder AST and dense environment vectors.
 */

import type { QueryDB, SymbolId } from "../runtime.js";
import { evaluateMslCFunction, isMslCFunction } from "../util/msl_ffi.js";
import { getArenaRuntimeState } from "./arena_runtime_state.js";
import { DAEBuilder, ExprKind, StmtKind, VarType, type DaeDiagnosticRange } from "./wasm_dae.js";
import {
  evalRawSubscriptIndex,
  evaluateArenaExpression,
  evaluateArenaRuntime,
  isArenaObject,
  splitTopLevelIndices,
  type ArenaValue,
} from "./wasm_evaluator.js";

interface RecordArrayWithFields extends Array<ArenaValue> {
  __fields?: Map<string, ArenaValue>;
}

interface DiagnosticError extends Error {
  range?: DaeDiagnosticRange | undefined;
  code?: number | undefined;
  paramName?: string | undefined;
}

function getArrayFields(val: ArenaValue): Map<string, ArenaValue> | null {
  if (!Array.isArray(val)) return null;
  const fields = (val as RecordArrayWithFields).__fields;
  return fields instanceof Map ? fields : null;
}

/** Debugger hook interface for step-through simulation inspection. */
export interface StatementExecutionDebugger {
  /** Called on each arena algorithm statement execution. */
  onArenaStatement?(arena: DAEBuilder, stmtIdx: number, values: Float64Array): Promise<void> | void;
  /** Called on each simulation step. */
  onStep?(time: number, env: Float64Array): void;
}

/** Sentinel thrown when a `return` statement is executed. */
export const ArenaReturnSignal: Error & { readonly __brand: "ArenaReturnSignal" } = Object.freeze(
  Object.assign(new Error("ArenaReturnSignal"), { __brand: "ArenaReturnSignal" as const }),
);
export type ArenaReturnSignal = typeof ArenaReturnSignal;

/** Sentinel thrown when a `break` statement is executed. */
export const ArenaBreakSignal: Error & { readonly __brand: "ArenaBreakSignal" } = Object.freeze(
  Object.assign(new Error("ArenaBreakSignal"), { __brand: "ArenaBreakSignal" as const }),
);
export type ArenaBreakSignal = typeof ArenaBreakSignal;

const MAX_WHILE_ITERATIONS = 100_000;
const MAX_FOR_ITERATIONS = 1_000_000;
const MAX_CALL_DEPTH = 256;
const MAX_TOTAL_STEPS = 10_000_000;
const MAX_ARRAY_SUBSCRIPT_INDEX = 100_000;

interface ExecutionStepBudget {
  steps: number;
}

let currentCallDepth = 0;
let activeSyncStepBudget: ExecutionStepBudget | null = null;

function consumeSyncStepBudget(amount = 1): void {
  if (activeSyncStepBudget) {
    activeSyncStepBudget.steps += amount;
    if (activeSyncStepBudget.steps > MAX_TOTAL_STEPS) {
      throw new Error(`Maximum cumulative execution step budget (${MAX_TOTAL_STEPS}) exceeded.`);
    }
  }
}

function consumeAsyncStepBudget(budget: ExecutionStepBudget, amount = 1): void {
  budget.steps += amount;
  if (budget.steps > MAX_TOTAL_STEPS) {
    throw new Error(`Maximum cumulative execution step budget (${MAX_TOTAL_STEPS}) exceeded.`);
  }
}

function assertValidArraySubscriptIndex(targetIdx: number): void {
  if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx > MAX_ARRAY_SUBSCRIPT_INDEX) {
    throw new Error(
      `Array subscript index ${targetIdx + 1} is out of bounds (must be between 1 and ${MAX_ARRAY_SUBSCRIPT_INDEX + 1}).`,
    );
  }
}

/**
 * Calculate the index of the statement following the statement at `idx`,
 * including any nested child statements (e.g. for `For`, `While`, `If`, `When`).
 */
export function skipArenaStatement(arena: DAEBuilder, idx: number): number {
  const kind = arena.getStmtKind(idx);
  switch (kind) {
    case StmtKind.Assignment:
    case StmtKind.Return:
    case StmtKind.Break:
    case StmtKind.ProcedureCall:
      return idx + 1;

    case StmtKind.ComplexAssignment: {
      const numTargets = arena.getStmtData1(idx);
      return idx + 1 + numTargets;
    }

    case StmtKind.For: {
      const bodyCount = arena.getStmtRight(idx);
      let next = idx + 1;
      for (let s = 0; s < bodyCount; s++) {
        next = skipArenaStatement(arena, next);
      }
      return next;
    }

    case StmtKind.While: {
      const bodyCount = arena.getStmtLeft(idx);
      let next = idx + 1;
      for (let s = 0; s < bodyCount; s++) {
        next = skipArenaStatement(arena, next);
      }
      return next;
    }

    case StmtKind.If: {
      const thenCount = arena.getStmtLeft(idx);
      const branchCount = arena.getStmtRight(idx);
      let next = idx + 1;
      for (let s = 0; s < thenCount; s++) {
        next = skipArenaStatement(arena, next);
      }
      for (let b = 0; b < branchCount; b++) {
        const branchStmtCount = arena.getStmtLeft(next);
        next++; // skip StmtKind.Block marker
        for (let s = 0; s < branchStmtCount; s++) {
          next = skipArenaStatement(arena, next);
        }
      }
      return next;
    }

    case StmtKind.When: {
      const bodyCount = arena.getStmtLeft(idx);
      const elseWhenCount = arena.getStmtRight(idx);
      let next = idx + 1;
      for (let s = 0; s < bodyCount; s++) {
        next = skipArenaStatement(arena, next);
      }
      for (let b = 0; b < elseWhenCount; b++) {
        const branchStmtCount = arena.getStmtLeft(next);
        next++; // skip StmtKind.Block marker
        for (let s = 0; s < branchStmtCount; s++) {
          next = skipArenaStatement(arena, next);
        }
      }
      return next;
    }

    case StmtKind.Block: {
      const stmtCount = arena.getStmtLeft(idx);
      let next = idx + 1;
      for (let s = 0; s < stmtCount; s++) {
        next = skipArenaStatement(arena, next);
      }
      return next;
    }

    default:
      return idx + 1;
  }
}

/**
 * Calculate the number of arena statement slots spanned by `stmtCount` logical statements starting at `startIdx`.
 */
export function countArenaStatementSlots(arena: DAEBuilder, startIdx: number, stmtCount: number): number {
  let next = startIdx;
  for (let s = 0; s < stmtCount; s++) {
    next = skipArenaStatement(arena, next);
  }
  return next - startIdx;
}

/**
 * Assign a scalar numeric value to an arena target expression (`ExprKind.Name` or `ExprKind.Subscript`).
 */
function assignArenaTargetRuntime(
  arena: DAEBuilder,
  targetExprId: number,
  value: number,
  valuesByStringId: Float64Array,
): string | null {
  if (targetExprId < 0) return null;
  const targetKind = arena.getExprKind(targetExprId);
  if (targetKind === ExprKind.Name) {
    const nameId = arena.getExprData1(targetExprId);
    if (nameId >= 0 && nameId < valuesByStringId.length) {
      valuesByStringId[nameId] = value;
    }
    return arena.interner.resolve(nameId) ?? null;
  }
  if (targetKind === ExprKind.Subscript) {
    let currentExprId = targetExprId;
    const indices: number[] = [];
    let valid = true;
    while (currentExprId >= 0 && arena.getExprKind(currentExprId) === ExprKind.Subscript) {
      const firstIdx = arena.getExprLeft(currentExprId);
      const idxCount = arena.getExprRight(currentExprId);
      if (idxCount <= 0 || firstIdx < 0) {
        valid = false;
        break;
      }
      const chunk: number[] = [];
      for (let k = 0; k < idxCount; k++) {
        const slotIdx = currentExprId + k;
        const subExprId =
          k === 0
            ? firstIdx
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : firstIdx + k;
        const idxVal = Math.round(evaluateArenaRuntime(arena, subExprId, valuesByStringId));
        if (!Number.isFinite(idxVal)) {
          valid = false;
          break;
        }
        chunk.push(idxVal);
      }
      if (!valid) break;
      indices.unshift(...chunk);
      currentExprId = arena.getExprData1(currentExprId);
    }
    if (valid && currentExprId >= 0 && arena.getExprKind(currentExprId) === ExprKind.Name) {
      const baseName = arena.interner.resolve(arena.getExprData1(currentExprId));
      if (baseName && indices.length > 0) {
        const elemName = `${baseName}[${indices.join(",")}]`;
        const elemNameId = arena.interner.intern(elemName);
        if (elemNameId >= 0 && elemNameId < valuesByStringId.length) {
          valuesByStringId[elemNameId] = value;
        }
        const arrayEnv = arena._runtimeArrayEnv as Map<string, ArenaValue> | undefined;
        if (arrayEnv) {
          const currentArr = arrayEnv.get(baseName) ?? [];
          arrayEnv.set(baseName, updateNestedArray(currentArr, indices, value));
        }
        return elemName;
      }
    }
  }
  return null;
}

function lookupFunctionArenaRuntime(arena: DAEBuilder, funcNameId: number, funcName: string): DAEBuilder | undefined {
  const cleanName = funcName.replace(/^\.+/, "");
  const shortName = cleanName.includes(".") ? cleanName.slice(cleanName.lastIndexOf(".") + 1) : cleanName;
  const rootArena = arena.parentDae;
  const fn =
    arena.functions?.get(funcNameId) ??
    arena.getFunction?.(funcNameId) ??
    arena.getFunction?.(funcName) ??
    arena.getFunction?.(cleanName) ??
    arena.getFunction?.(shortName) ??
    rootArena?.functions?.get(funcNameId) ??
    rootArena?.getFunction?.(funcNameId) ??
    rootArena?.getFunction?.(funcName) ??
    rootArena?.getFunction?.(cleanName) ??
    rootArena?.getFunction?.(shortName);
  if (fn && !fn.parentDae) {
    fn.parentDae = rootArena ?? arena;
  }
  return fn;
}

function isPureScalarWasmExpr(arena: DAEBuilder, exprId: number, depth = 0): boolean {
  if (exprId < 0 || depth > 32) return false;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.RealLiteral || kind === ExprKind.IntLiteral || kind === ExprKind.BoolLiteral) {
    return true;
  }
  if (kind === ExprKind.Name) {
    const nameStr = arena.interner.resolve(arena.getExprData1(exprId));
    return Boolean(nameStr && arena.getVarIdxByName(nameStr) >= 0);
  }
  if (kind === ExprKind.Negate || kind === ExprKind.Unary) {
    return isPureScalarWasmExpr(arena, arena.getExprLeft(exprId), depth + 1);
  }
  if (kind === ExprKind.Binary) {
    return (
      isPureScalarWasmExpr(arena, arena.getExprLeft(exprId), depth + 1) &&
      isPureScalarWasmExpr(arena, arena.getExprRight(exprId), depth + 1)
    );
  }
  return false;
}

/**
 * Execute a range of statements from the DAEBuilder.
 * Uses the compiled AssemblyScript `dae_executeStatements` fast path for pure scalar assignment blocks.
 */
export function executeArenaStatements(
  arena: DAEBuilder,
  startStmtIdx: number,
  stmtCount: number,
  valuesByStringId: Float64Array,
  functionLookup?: (nameId: number, args: number[]) => number | null,
): void {
  const isRootExecution = activeSyncStepBudget === null;
  if (isRootExecution) {
    activeSyncStepBudget = { steps: 0 };
  }
  try {
    const varCount = arena.varCount;
    if (!functionLookup && stmtCount > 0 && varCount > 0 && valuesByStringId.length > 0) {
      const w = arena.exports;
      const daePtr = arena.ptr;
      if (
        w &&
        daePtr &&
        typeof w.dae_executeStatements === "function" &&
        typeof w.alloc === "function" &&
        typeof w.free === "function"
      ) {
        let allPureScalarAssigns = true;
        for (let s = startStmtIdx; s < startStmtIdx + stmtCount; s++) {
          if (arena.getStmtKind(s) !== StmtKind.Assignment) {
            allPureScalarAssigns = false;
            break;
          }
          const targetExprId = arena.getStmtData1(s);
          const sourceExprId = arena.getStmtLeft(s);
          if (
            targetExprId < 0 ||
            arena.getExprKind(targetExprId) !== ExprKind.Name ||
            !isPureScalarWasmExpr(arena, targetExprId) ||
            !isPureScalarWasmExpr(arena, sourceExprId)
          ) {
            allPureScalarAssigns = false;
            break;
          }
        }
        if (allPureScalarAssigns) {
          consumeSyncStepBudget(stmtCount);
          const valPtr = w.alloc(varCount * 8);
          try {
            const denseView = new Float64Array(w.memory.buffer, valPtr, varCount);
            for (let v = 0; v < varCount; v++) {
              const nid = arena.getVarNameId(v);
              denseView[v] = nid >= 0 && nid < valuesByStringId.length ? valuesByStringId[nid]! : 0;
            }
            w.dae_executeStatements(daePtr, startStmtIdx >>> 0, stmtCount >>> 0, valPtr);
            const outView = new Float64Array(w.memory.buffer, valPtr, varCount);
            for (let v = 0; v < varCount; v++) {
              const nid = arena.getVarNameId(v);
              if (nid >= 0 && nid < valuesByStringId.length) {
                valuesByStringId[nid] = outView[v]!;
              }
            }
            return;
          } finally {
            w.free(valPtr);
          }
        }
      }
    }

    let i = startStmtIdx;
    const endIdx = startStmtIdx + stmtCount;

    while (i < endIdx) {
      consumeSyncStepBudget(1);
      const kind = arena.getStmtKind(i);
      const data1 = arena.getStmtData1(i);
      const left = arena.getStmtLeft(i);
      const right = arena.getStmtRight(i);

      let nextIdx = i + 1;

      switch (kind) {
        case StmtKind.Assignment: {
          const targetExprId = data1;
          const sourceExprId = left;
          const value = evaluateArenaRuntime(arena, sourceExprId, valuesByStringId);
          assignArenaTargetRuntime(arena, targetExprId, value, valuesByStringId);
          break;
        }

        case StmtKind.For: {
          const indexNameId = data1;
          const rangeExprId = left;
          const bodyStmtCount = right;
          const bodySlots = countArenaStatementSlots(arena, i + 1, bodyStmtCount);
          nextIdx = i + 1 + bodySlots;

          executeArenaForStatement(arena, indexNameId, rangeExprId, i + 1, bodySlots, valuesByStringId, functionLookup);
          break;
        }

        case StmtKind.While: {
          const condExprId = data1;
          const bodyStmtCount = left;
          const bodySlots = countArenaStatementSlots(arena, i + 1, bodyStmtCount);
          nextIdx = i + 1 + bodySlots;

          executeArenaWhileStatement(arena, condExprId, i + 1, bodySlots, valuesByStringId, functionLookup);
          break;
        }

        case StmtKind.If: {
          const condExprId = data1;
          const thenStmtCount = left;
          const branchCount = right;

          const blockStartIdx = i + 1;
          const thenSlots = countArenaStatementSlots(arena, blockStartIdx, thenStmtCount);
          nextIdx = blockStartIdx + thenSlots;

          const condVal = evaluateArenaRuntime(arena, condExprId, valuesByStringId);
          let executed = false;

          if (condVal !== 0) {
            executeArenaStatements(arena, blockStartIdx, thenSlots, valuesByStringId, functionLookup);
            executed = true;
          }

          for (let b = 0; b < branchCount; b++) {
            const branchStmtIdx = nextIdx;
            const branchKind = arena.getStmtKind(branchStmtIdx);
            const branchCondExprId = arena.getStmtData1(branchStmtIdx);
            const branchStmtCount = arena.getStmtLeft(branchStmtIdx);
            const branchSlots = countArenaStatementSlots(arena, branchStmtIdx + 1, branchStmtCount);

            nextIdx = branchStmtIdx + 1 + branchSlots;

            if (!executed && branchKind === StmtKind.Block) {
              if (branchCondExprId === -1) {
                executeArenaStatements(arena, branchStmtIdx + 1, branchSlots, valuesByStringId, functionLookup);
                executed = true;
              } else {
                const elseIfCondVal = evaluateArenaRuntime(arena, branchCondExprId, valuesByStringId);
                if (elseIfCondVal !== 0) {
                  executeArenaStatements(arena, branchStmtIdx + 1, branchSlots, valuesByStringId, functionLookup);
                  executed = true;
                }
              }
            }
          }
          break;
        }

        case StmtKind.When: {
          const condExprId = data1;
          const bodyStmtCount = left;
          const elseWhenCount = right;

          const blockStartIdx = i + 1;
          const bodySlots = countArenaStatementSlots(arena, blockStartIdx, bodyStmtCount);
          nextIdx = blockStartIdx + bodySlots;

          let whenActive: Map<number, boolean> | undefined = getArenaRuntimeState(arena).stmtWhenActive;
          if (!whenActive) {
            whenActive = new Map<number, boolean>();
            getArenaRuntimeState(arena).stmtWhenActive = whenActive;
          }
          const isInit = Boolean(getArenaRuntimeState(arena).isInitialPhase);

          const condVal = evaluateArenaRuntime(arena, condExprId, valuesByStringId);
          const condNow = condVal !== 0;
          const wasActive = whenActive.get(i) ?? false;
          whenActive.set(i, condNow);
          let executed = false;

          if (condNow && (!wasActive || isInit)) {
            executeArenaStatements(arena, blockStartIdx, bodySlots, valuesByStringId, functionLookup);
            executed = true;
          }

          for (let b = 0; b < elseWhenCount; b++) {
            const branchStmtIdx = nextIdx;
            const branchCondExprId = arena.getStmtData1(branchStmtIdx);
            const branchStmtCount = arena.getStmtLeft(branchStmtIdx);
            const branchSlots = countArenaStatementSlots(arena, branchStmtIdx + 1, branchStmtCount);

            nextIdx = branchStmtIdx + 1 + branchSlots;

            const elseWhenCondVal = evaluateArenaRuntime(arena, branchCondExprId, valuesByStringId);
            const branchCondNow = elseWhenCondVal !== 0;
            const branchWasActive = whenActive.get(branchStmtIdx) ?? false;
            whenActive.set(branchStmtIdx, branchCondNow);

            if (!executed && branchCondNow && (!branchWasActive || isInit)) {
              executeArenaStatements(arena, branchStmtIdx + 1, branchSlots, valuesByStringId, functionLookup);
              executed = true;
            }
          }
          break;
        }

        case StmtKind.Return:
          throw ArenaReturnSignal;

        case StmtKind.Break:
          throw ArenaBreakSignal;

        case StmtKind.ProcedureCall: {
          const callExprId = data1;
          if (arena.getExprKind(callExprId) === ExprKind.Call) {
            const funcNameId = arena.getExprData1(callExprId);
            const firstArg = arena.getExprLeft(callExprId);
            const numArgs = arena.getExprRight(callExprId);
            const funcName = arena.interner.resolve(funcNameId);

            if (funcName === "reinit" && numArgs >= 2) {
              const valExprId = arena.getExprLeft(callExprId + 1);
              const newVal = evaluateArenaRuntime(arena, valExprId, valuesByStringId);
              const assignedName = assignArenaTargetRuntime(arena, firstArg, newVal, valuesByStringId);
              if (assignedName) {
                let pending: Map<string, number> | undefined = getArenaRuntimeState(arena).pendingReinits;
                if (!pending) {
                  pending = new Map<string, number>();
                  getArenaRuntimeState(arena).pendingReinits = pending;
                }
                pending.set(assignedName, newVal);
              }
            } else if (funcName === "terminate") {
              getArenaRuntimeState(arena).terminateRequested = true;
            } else if (funcName === "assert" || funcName === "print") {
              // consume built-in
            } else {
              const argValues: number[] = [];
              if (numArgs > 0) {
                argValues.push(evaluateArenaRuntime(arena, firstArg, valuesByStringId));
                for (let a = 1; a < numArgs; a++) {
                  const tupleExprId = callExprId + a;
                  const argExprId = arena.getExprLeft(tupleExprId);
                  argValues.push(evaluateArenaRuntime(arena, argExprId, valuesByStringId));
                }
              }
              if (functionLookup) {
                functionLookup(funcNameId, argValues);
              } else {
                const fnArena = lookupFunctionArenaRuntime(arena, funcNameId, funcName);
                if (fnArena) {
                  executeArenaFunction(fnArena, argValues);
                }
              }
            }
          }
          break;
        }

        case StmtKind.ComplexAssignment: {
          const numTargets = data1;
          const sourceExprId = left;
          nextIdx += numTargets;

          if (numTargets === 1) {
            const targetBlockIdx = i + 1;
            const targetExprId = arena.getStmtData1(targetBlockIdx);
            const value = evaluateArenaRuntime(arena, sourceExprId, valuesByStringId);
            assignArenaTargetRuntime(arena, targetExprId, value, valuesByStringId);
          } else if (arena.getExprKind(sourceExprId) === ExprKind.Call) {
            const funcNameId = arena.getExprData1(sourceExprId);
            const funcName = arena.interner.resolve(funcNameId);
            const firstArg = arena.getExprLeft(sourceExprId);
            const numArgs = arena.getExprRight(sourceExprId);

            const argValues: number[] = [];
            if (numArgs > 0) {
              argValues.push(evaluateArenaRuntime(arena, firstArg, valuesByStringId));
              for (let a = 1; a < numArgs; a++) {
                const tupleExprId = sourceExprId + a;
                const argExprId = arena.getExprLeft(tupleExprId);
                argValues.push(evaluateArenaRuntime(arena, argExprId, valuesByStringId));
              }
            }

            let outputValues: number[] | null = null;
            const fnArena = lookupFunctionArenaRuntime(arena, funcNameId, funcName);
            if (fnArena && !fnArena.externalDecl) {
              const firstRes = executeArenaFunction(fnArena, argValues, functionLookup);
              const lastOuts = fnArena._lastOutputs;
              if (Array.isArray(lastOuts) && lastOuts.length > 0) {
                outputValues = lastOuts;
              } else if (firstRes !== null) {
                outputValues = [firstRes];
              }
            } else if (functionLookup) {
              const result = functionLookup(funcNameId, argValues);
              const lastOuts =
                (fnArena ? (getArenaRuntimeState(fnArena).lastOutputs as number[] | undefined) : undefined) ??
                (getArenaRuntimeState(arena).lastFunctionOutputs as number[] | undefined);
              if (Array.isArray(lastOuts) && lastOuts.length > 0) {
                outputValues = lastOuts;
              } else if (result !== null) {
                outputValues = [result];
              }
            }

            if (outputValues && numTargets > 0) {
              for (let k = 0; k < numTargets && k < outputValues.length; k++) {
                const targetBlockIdx = i + 1 + k;
                const targetExprId = arena.getStmtData1(targetBlockIdx);
                const outVal = outputValues[k];
                if (outVal !== undefined) {
                  assignArenaTargetRuntime(arena, targetExprId, outVal, valuesByStringId);
                }
              }
            }
          } else if (
            arena.getExprKind(sourceExprId) === ExprKind.Tuple ||
            arena.getExprKind(sourceExprId) === ExprKind.ArrayCtor
          ) {
            const count = arena.getExprData1(sourceExprId);
            const firstElem = arena.getExprLeft(sourceExprId);
            const elemVals: number[] = [];
            for (let k = 0; k < count; k++) {
              const elemExprId = k === 0 ? firstElem : arena.getExprLeft(sourceExprId + k);
              elemVals.push(evaluateArenaRuntime(arena, elemExprId, valuesByStringId));
            }
            for (let k = 0; k < numTargets && k < elemVals.length; k++) {
              const targetBlockIdx = i + 1 + k;
              const targetExprId = arena.getStmtData1(targetBlockIdx);
              assignArenaTargetRuntime(arena, targetExprId, elemVals[k]!, valuesByStringId);
            }
          }
          break;
        }

        case StmtKind.Block:
          break;
      }

      i = nextIdx;
    }
  } finally {
    if (isRootExecution) {
      activeSyncStepBudget = null;
    }
  }
}

function executeArenaForStatement(
  arena: DAEBuilder,
  indexNameId: number,
  rangeExprId: number,
  bodyStartIdx: number,
  bodyStmtCount: number,
  valuesByStringId: Float64Array,
  functionLookup?: (nameId: number, args: number[]) => number | null,
): void {
  let startVal: number;
  let stepVal: number;
  let endVal: number;

  if (arena.getExprKind(rangeExprId) === ExprKind.Range) {
    const startId = arena.getExprData1(rangeExprId);
    const stepId = arena.getExprLeft(rangeExprId);
    const stopId = arena.getExprRight(rangeExprId);

    startVal = evaluateArenaRuntime(arena, startId, valuesByStringId);
    endVal = evaluateArenaRuntime(arena, stopId, valuesByStringId);
    if (stepId !== -1 && stepId !== 0xffffffff) {
      stepVal = evaluateArenaRuntime(arena, stepId, valuesByStringId);
    } else {
      stepVal = 1;
    }
  } else {
    const val = evaluateArenaRuntime(arena, rangeExprId, valuesByStringId);
    startVal = val;
    endVal = val;
    stepVal = 1;
  }

  if (stepVal === 0) return;

  const previousValue = valuesByStringId[indexNameId] ?? 0;
  let iterCount = 0;

  try {
    if (stepVal > 0) {
      for (let v = startVal; v <= endVal + 1e-10; v += stepVal) {
        if (++iterCount > MAX_FOR_ITERATIONS) break;
        consumeSyncStepBudget(1);
        valuesByStringId[indexNameId] = Math.round(v * 1e10) / 1e10;
        try {
          executeArenaStatements(arena, bodyStartIdx, bodyStmtCount, valuesByStringId, functionLookup);
        } catch (e) {
          if (e === ArenaBreakSignal) break;
          throw e;
        }
      }
    } else {
      for (let v = startVal; v >= endVal - 1e-10; v += stepVal) {
        if (++iterCount > MAX_FOR_ITERATIONS) break;
        consumeSyncStepBudget(1);
        valuesByStringId[indexNameId] = Math.round(v * 1e10) / 1e10;
        try {
          executeArenaStatements(arena, bodyStartIdx, bodyStmtCount, valuesByStringId, functionLookup);
        } catch (e) {
          if (e === ArenaBreakSignal) break;
          throw e;
        }
      }
    }
  } finally {
    valuesByStringId[indexNameId] = previousValue;
  }
}

function executeArenaWhileStatement(
  arena: DAEBuilder,
  condExprId: number,
  bodyStartIdx: number,
  bodyStmtCount: number,
  valuesByStringId: Float64Array,
  functionLookup?: (nameId: number, args: number[]) => number | null,
): void {
  let iterCount = 0;

  while (true) {
    if (++iterCount > MAX_WHILE_ITERATIONS) break;
    consumeSyncStepBudget(1);

    const condVal = evaluateArenaRuntime(arena, condExprId, valuesByStringId);
    if (condVal === 0) break;

    try {
      executeArenaStatements(arena, bodyStartIdx, bodyStmtCount, valuesByStringId, functionLookup);
    } catch (e) {
      if (e === ArenaBreakSignal) break;
      throw e;
    }
  }
}

/**
 * Execute a user-defined Modelica function DAE using its native arena.
 */
export function executeArenaFunction(
  funcArena: DAEBuilder,
  argValues: number[],
  parentLookup?: (nameId: number, args: number[]) => number | null,
): number | null {
  if (++currentCallDepth > MAX_CALL_DEPTH) {
    currentCallDepth--;
    throw new Error(`Maximum call depth (${MAX_CALL_DEPTH}) exceeded in function.`);
  }

  try {
    const valuesByStringId = new Float64Array(Math.max(funcArena.interner.size + 64, 256));

    const outputIds: number[] = [];
    let argIndex = 0;

    for (let i = 0; i < funcArena.varCount; i++) {
      if (funcArena.isVarRemoved(i)) continue;

      const causality = funcArena.getVarCausality(i);
      const nameId = funcArena.getVarNameId(i);
      const startExprId = funcArena.getVarExpression(i) as number | undefined;

      if (causality === 1 /* Input */) {
        if (argIndex < argValues.length) {
          valuesByStringId[nameId] = argValues[argIndex] ?? 0;
        } else if (typeof startExprId === "number" && startExprId !== -1) {
          valuesByStringId[nameId] = evaluateArenaRuntime(funcArena, startExprId, valuesByStringId);
        }
        argIndex++;
      } else if (causality === 2 /* Output */) {
        outputIds.push(nameId);
        if (typeof startExprId === "number" && startExprId !== -1) {
          valuesByStringId[nameId] = evaluateArenaRuntime(funcArena, startExprId, valuesByStringId);
        }
      } else {
        if (typeof startExprId === "number" && startExprId !== -1) {
          valuesByStringId[nameId] = evaluateArenaRuntime(funcArena, startExprId, valuesByStringId);
        }
      }
    }

    for (const section of funcArena.algorithmSections) {
      try {
        executeArenaStatements(funcArena, section.start, section.count, valuesByStringId, parentLookup);
      } catch (e) {
        if (e === ArenaReturnSignal) break;
        throw e;
      }
    }

    const outputs = outputIds.map((id) => valuesByStringId[id] ?? 0);
    const funcState = getArenaRuntimeState(funcArena);
    funcState.lastOutputs = outputs;
    funcState.lastFunctionOutputs = outputs;
    const rootArena = funcArena.parentDae;
    if (rootArena) {
      getArenaRuntimeState(rootArena).lastFunctionOutputs = outputs;
    }

    if (outputIds.length > 0) {
      return outputs[0] ?? null;
    }

    return null;
  } finally {
    currentCallDepth--;
  }
}

export async function executeArenaStatementsAsync(
  arena: DAEBuilder,
  startStmtIdx: number,
  stmtCount: number,
  valuesByStringId: Float64Array,
  functionLookup?: (nameId: number, args: number[]) => number | null,
  debuggerHook?: StatementExecutionDebugger,
  stepBudget: ExecutionStepBudget = { steps: 0 },
): Promise<void> {
  let i = startStmtIdx;
  const endIdx = startStmtIdx + stmtCount;

  while (i < endIdx) {
    consumeAsyncStepBudget(stepBudget, 1);
    if (debuggerHook?.onArenaStatement) {
      await debuggerHook.onArenaStatement(arena, i, valuesByStringId);
    }

    const kind = arena.getStmtKind(i);
    const data1 = arena.getStmtData1(i);
    const left = arena.getStmtLeft(i);
    const right = arena.getStmtRight(i);

    let nextIdx = i + 1;

    switch (kind) {
      case StmtKind.Assignment: {
        const targetExprId = data1;
        const sourceExprId = left;
        const value = evaluateArenaRuntime(arena, sourceExprId, valuesByStringId);
        assignArenaTargetRuntime(arena, targetExprId, value, valuesByStringId);
        break;
      }

      case StmtKind.For: {
        const indexNameId = data1;
        const rangeExprId = left;
        const bodyStmtCount = right;
        const bodySlots = countArenaStatementSlots(arena, i + 1, bodyStmtCount);
        nextIdx = i + 1 + bodySlots;

        await executeArenaForStatementAsync(
          arena,
          indexNameId,
          rangeExprId,
          i + 1,
          bodySlots,
          valuesByStringId,
          functionLookup,
          debuggerHook,
          stepBudget,
        );
        break;
      }

      case StmtKind.While: {
        const condExprId = data1;
        const bodyStmtCount = left;
        const bodySlots = countArenaStatementSlots(arena, i + 1, bodyStmtCount);
        nextIdx = i + 1 + bodySlots;

        await executeArenaWhileStatementAsync(
          arena,
          condExprId,
          i + 1,
          bodySlots,
          valuesByStringId,
          functionLookup,
          debuggerHook,
          stepBudget,
        );
        break;
      }

      case StmtKind.If: {
        const condExprId = data1;
        const thenStmtCount = left;
        const branchCount = right;

        const blockStartIdx = i + 1;
        const thenSlots = countArenaStatementSlots(arena, blockStartIdx, thenStmtCount);
        nextIdx = blockStartIdx + thenSlots;

        const condVal = evaluateArenaRuntime(arena, condExprId, valuesByStringId);
        let executed = false;

        if (condVal !== 0) {
          await executeArenaStatementsAsync(
            arena,
            blockStartIdx,
            thenSlots,
            valuesByStringId,
            functionLookup,
            debuggerHook,
            stepBudget,
          );
          executed = true;
        }

        for (let b = 0; b < branchCount; b++) {
          const branchStmtIdx = nextIdx;
          const branchKind = arena.getStmtKind(branchStmtIdx);
          const branchCondExprId = arena.getStmtData1(branchStmtIdx);
          const branchStmtCount = arena.getStmtLeft(branchStmtIdx);
          const branchSlots = countArenaStatementSlots(arena, branchStmtIdx + 1, branchStmtCount);

          nextIdx = branchStmtIdx + 1 + branchSlots;

          if (!executed && branchKind === StmtKind.Block) {
            if (branchCondExprId === -1) {
              await executeArenaStatementsAsync(
                arena,
                branchStmtIdx + 1,
                branchSlots,
                valuesByStringId,
                functionLookup,
                debuggerHook,
                stepBudget,
              );
              executed = true;
            } else {
              const elseIfCondVal = evaluateArenaRuntime(arena, branchCondExprId, valuesByStringId);
              if (elseIfCondVal !== 0) {
                await executeArenaStatementsAsync(
                  arena,
                  branchStmtIdx + 1,
                  branchSlots,
                  valuesByStringId,
                  functionLookup,
                  debuggerHook,
                  stepBudget,
                );
                executed = true;
              }
            }
          }
        }
        break;
      }

      case StmtKind.When: {
        const condExprId = data1;
        const bodyStmtCount = left;
        const elseWhenCount = right;

        const blockStartIdx = i + 1;
        const bodySlots = countArenaStatementSlots(arena, blockStartIdx, bodyStmtCount);
        nextIdx = blockStartIdx + bodySlots;

        let whenActive: Map<number, boolean> | undefined = getArenaRuntimeState(arena).stmtWhenActive;
        if (!whenActive) {
          whenActive = new Map<number, boolean>();
          getArenaRuntimeState(arena).stmtWhenActive = whenActive;
        }
        const isInit = Boolean(getArenaRuntimeState(arena).isInitialPhase);

        const condVal = evaluateArenaRuntime(arena, condExprId, valuesByStringId);
        const condNow = condVal !== 0;
        const wasActive = whenActive.get(i) ?? false;
        whenActive.set(i, condNow);
        let executed = false;

        if (condNow && (!wasActive || isInit)) {
          await executeArenaStatementsAsync(
            arena,
            blockStartIdx,
            bodySlots,
            valuesByStringId,
            functionLookup,
            debuggerHook,
            stepBudget,
          );
          executed = true;
        }

        for (let b = 0; b < elseWhenCount; b++) {
          const branchStmtIdx = nextIdx;
          const branchCondExprId = arena.getStmtData1(branchStmtIdx);
          const branchStmtCount = arena.getStmtLeft(branchStmtIdx);
          const branchSlots = countArenaStatementSlots(arena, branchStmtIdx + 1, branchStmtCount);

          nextIdx = branchStmtIdx + 1 + branchSlots;

          const elseWhenCondVal = evaluateArenaRuntime(arena, branchCondExprId, valuesByStringId);
          const branchCondNow = elseWhenCondVal !== 0;
          const branchWasActive = whenActive.get(branchStmtIdx) ?? false;
          whenActive.set(branchStmtIdx, branchCondNow);

          if (!executed && branchCondNow && (!branchWasActive || isInit)) {
            await executeArenaStatementsAsync(
              arena,
              branchStmtIdx + 1,
              branchSlots,
              valuesByStringId,
              functionLookup,
              debuggerHook,
              stepBudget,
            );
            executed = true;
          }
        }
        break;
      }

      case StmtKind.Return:
        throw ArenaReturnSignal;

      case StmtKind.Break:
        throw ArenaBreakSignal;

      case StmtKind.ProcedureCall: {
        const callExprId = data1;
        if (arena.getExprKind(callExprId) === ExprKind.Call) {
          const funcNameId = arena.getExprData1(callExprId);
          const firstArg = arena.getExprLeft(callExprId);
          const numArgs = arena.getExprRight(callExprId);
          const funcName = arena.interner.resolve(funcNameId);

          if (funcName === "reinit" && numArgs >= 2) {
            const valExprId = arena.getExprLeft(callExprId + 1);
            const newVal = evaluateArenaRuntime(arena, valExprId, valuesByStringId);
            const assignedName = assignArenaTargetRuntime(arena, firstArg, newVal, valuesByStringId);
            if (assignedName) {
              let pending: Map<string, number> | undefined = getArenaRuntimeState(arena).pendingReinits;
              if (!pending) {
                pending = new Map<string, number>();
                getArenaRuntimeState(arena).pendingReinits = pending;
              }
              pending.set(assignedName, newVal);
            }
          } else if (funcName === "terminate") {
            getArenaRuntimeState(arena).terminateRequested = true;
          } else if (funcName === "assert" || funcName === "print") {
            // consume built-in
          } else {
            const argValues: number[] = [];
            if (numArgs > 0) {
              argValues.push(evaluateArenaRuntime(arena, firstArg, valuesByStringId));
              for (let a = 1; a < numArgs; a++) {
                const tupleExprId = callExprId + a;
                const argExprId = arena.getExprLeft(tupleExprId);
                argValues.push(evaluateArenaRuntime(arena, argExprId, valuesByStringId));
              }
            }
            if (functionLookup) {
              functionLookup(funcNameId, argValues);
            } else {
              const fnArena = lookupFunctionArenaRuntime(arena, funcNameId, funcName);
              if (fnArena) {
                await executeArenaFunctionAsync(fnArena, argValues, undefined, debuggerHook, stepBudget);
              }
            }
          }
        }
        break;
      }

      case StmtKind.ComplexAssignment: {
        const numTargets = data1;
        const sourceExprId = left;
        nextIdx += numTargets;

        if (numTargets === 1) {
          const targetBlockIdx = i + 1;
          const targetExprId = arena.getStmtData1(targetBlockIdx);
          const value = evaluateArenaRuntime(arena, sourceExprId, valuesByStringId);
          assignArenaTargetRuntime(arena, targetExprId, value, valuesByStringId);
        } else if (arena.getExprKind(sourceExprId) === ExprKind.Call) {
          const funcNameId = arena.getExprData1(sourceExprId);
          const funcName = arena.interner.resolve(funcNameId);
          const firstArg = arena.getExprLeft(sourceExprId);
          const numArgs = arena.getExprRight(sourceExprId);

          const argValues: number[] = [];
          if (numArgs > 0) {
            argValues.push(evaluateArenaRuntime(arena, firstArg, valuesByStringId));
            for (let a = 1; a < numArgs; a++) {
              const tupleExprId = sourceExprId + a;
              const argExprId = arena.getExprLeft(tupleExprId);
              argValues.push(evaluateArenaRuntime(arena, argExprId, valuesByStringId));
            }
          }

          let outputValues: number[] | null = null;
          const fnArena = lookupFunctionArenaRuntime(arena, funcNameId, funcName);
          if (fnArena && !fnArena.externalDecl) {
            const firstRes = await executeArenaFunctionAsync(
              fnArena,
              argValues,
              functionLookup,
              debuggerHook,
              stepBudget,
            );
            const lastOuts = fnArena._lastOutputs;
            if (Array.isArray(lastOuts) && lastOuts.length > 0) {
              outputValues = lastOuts;
            } else if (firstRes !== null) {
              outputValues = [firstRes];
            }
          } else if (functionLookup) {
            const result = functionLookup(funcNameId, argValues);
            const lastOuts =
              (fnArena ? (getArenaRuntimeState(fnArena).lastOutputs as number[] | undefined) : undefined) ??
              (getArenaRuntimeState(arena).lastFunctionOutputs as number[] | undefined);
            if (Array.isArray(lastOuts) && lastOuts.length > 0) {
              outputValues = lastOuts;
            } else if (result !== null) {
              outputValues = [result];
            }
          }

          if (outputValues && numTargets > 0) {
            for (let k = 0; k < numTargets && k < outputValues.length; k++) {
              const targetBlockIdx = i + 1 + k;
              const targetExprId = arena.getStmtData1(targetBlockIdx);
              const outVal = outputValues[k];
              if (outVal !== undefined) {
                assignArenaTargetRuntime(arena, targetExprId, outVal, valuesByStringId);
              }
            }
          }
        } else if (
          arena.getExprKind(sourceExprId) === ExprKind.Tuple ||
          arena.getExprKind(sourceExprId) === ExprKind.ArrayCtor
        ) {
          const count = arena.getExprData1(sourceExprId);
          const firstElem = arena.getExprLeft(sourceExprId);
          const elemVals: number[] = [];
          for (let k = 0; k < count; k++) {
            const elemExprId = k === 0 ? firstElem : arena.getExprLeft(sourceExprId + k);
            elemVals.push(evaluateArenaRuntime(arena, elemExprId, valuesByStringId));
          }
          for (let k = 0; k < numTargets && k < elemVals.length; k++) {
            const targetBlockIdx = i + 1 + k;
            const targetExprId = arena.getStmtData1(targetBlockIdx);
            assignArenaTargetRuntime(arena, targetExprId, elemVals[k]!, valuesByStringId);
          }
        }
        break;
      }

      case StmtKind.Block:
        break;
    }

    i = nextIdx;
  }
}

async function executeArenaForStatementAsync(
  arena: DAEBuilder,
  indexNameId: number,
  rangeExprId: number,
  bodyStartIdx: number,
  bodyStmtCount: number,
  valuesByStringId: Float64Array,
  functionLookup?: (nameId: number, args: number[]) => number | null,
  debuggerHook?: StatementExecutionDebugger,
  stepBudget: ExecutionStepBudget = { steps: 0 },
): Promise<void> {
  let startVal: number;
  let stepVal: number;
  let endVal: number;

  if (arena.getExprKind(rangeExprId) === ExprKind.Range) {
    const startId = arena.getExprData1(rangeExprId);
    const stepId = arena.getExprLeft(rangeExprId);
    const stopId = arena.getExprRight(rangeExprId);

    startVal = evaluateArenaRuntime(arena, startId, valuesByStringId);
    endVal = evaluateArenaRuntime(arena, stopId, valuesByStringId);
    if (stepId !== -1 && stepId !== 0xffffffff) {
      stepVal = evaluateArenaRuntime(arena, stepId, valuesByStringId);
    } else {
      stepVal = 1;
    }
  } else {
    const val = evaluateArenaRuntime(arena, rangeExprId, valuesByStringId);
    startVal = val;
    endVal = val;
    stepVal = 1;
  }

  if (stepVal === 0) return;

  const previousValue = valuesByStringId[indexNameId] ?? 0;
  let iterCount = 0;

  try {
    if (stepVal > 0) {
      for (let v = startVal; v <= endVal + 1e-10; v += stepVal) {
        if (++iterCount > MAX_FOR_ITERATIONS) break;
        consumeAsyncStepBudget(stepBudget, 1);
        valuesByStringId[indexNameId] = Math.round(v * 1e10) / 1e10;
        try {
          await executeArenaStatementsAsync(
            arena,
            bodyStartIdx,
            bodyStmtCount,
            valuesByStringId,
            functionLookup,
            debuggerHook,
            stepBudget,
          );
        } catch (e) {
          if (e === ArenaBreakSignal) break;
          throw e;
        }
      }
    } else {
      for (let v = startVal; v >= endVal - 1e-10; v += stepVal) {
        if (++iterCount > MAX_FOR_ITERATIONS) break;
        consumeAsyncStepBudget(stepBudget, 1);
        valuesByStringId[indexNameId] = Math.round(v * 1e10) / 1e10;
        try {
          await executeArenaStatementsAsync(
            arena,
            bodyStartIdx,
            bodyStmtCount,
            valuesByStringId,
            functionLookup,
            debuggerHook,
            stepBudget,
          );
        } catch (e) {
          if (e === ArenaBreakSignal) break;
          throw e;
        }
      }
    }
  } finally {
    valuesByStringId[indexNameId] = previousValue;
  }
}

async function executeArenaWhileStatementAsync(
  arena: DAEBuilder,
  condExprId: number,
  bodyStartIdx: number,
  bodyStmtCount: number,
  valuesByStringId: Float64Array,
  functionLookup?: (nameId: number, args: number[]) => number | null,
  debuggerHook?: StatementExecutionDebugger,
  stepBudget: ExecutionStepBudget = { steps: 0 },
): Promise<void> {
  let iterCount = 0;

  while (true) {
    if (++iterCount > MAX_WHILE_ITERATIONS) break;
    consumeAsyncStepBudget(stepBudget, 1);

    const condVal = evaluateArenaRuntime(arena, condExprId, valuesByStringId);
    if (condVal === 0) break;

    try {
      await executeArenaStatementsAsync(
        arena,
        bodyStartIdx,
        bodyStmtCount,
        valuesByStringId,
        functionLookup,
        debuggerHook,
        stepBudget,
      );
    } catch (e) {
      if (e === ArenaBreakSignal) break;
      throw e;
    }
  }
}

export async function executeArenaFunctionAsync(
  funcArena: DAEBuilder,
  argValues: number[],
  parentLookup?: (nameId: number, args: number[]) => number | null,
  debuggerHook?: StatementExecutionDebugger,
  stepBudget: ExecutionStepBudget = { steps: 0 },
): Promise<number | null> {
  if (++currentCallDepth > MAX_CALL_DEPTH) {
    currentCallDepth--;
    throw new Error(`Maximum call depth (${MAX_CALL_DEPTH}) exceeded in function.`);
  }

  try {
    const valuesByStringId = new Float64Array(Math.max(funcArena.interner.size + 64, 256));

    const outputIds: number[] = [];
    let argIndex = 0;

    for (let i = 0; i < funcArena.varCount; i++) {
      if (funcArena.isVarRemoved(i)) continue;

      const causality = funcArena.getVarCausality(i);
      const nameId = funcArena.getVarNameId(i);
      const startExprId = funcArena.getVarExpression(i) as number | undefined;

      if (causality === 1 /* Input */) {
        if (argIndex < argValues.length) {
          valuesByStringId[nameId] = argValues[argIndex] ?? 0;
        } else if (typeof startExprId === "number" && startExprId !== -1) {
          valuesByStringId[nameId] = evaluateArenaRuntime(funcArena, startExprId, valuesByStringId);
        }
        argIndex++;
      } else if (causality === 2 /* Output */) {
        outputIds.push(nameId);
        if (typeof startExprId === "number" && startExprId !== -1) {
          valuesByStringId[nameId] = evaluateArenaRuntime(funcArena, startExprId, valuesByStringId);
        }
      } else {
        if (typeof startExprId === "number" && startExprId !== -1) {
          valuesByStringId[nameId] = evaluateArenaRuntime(funcArena, startExprId, valuesByStringId);
        }
      }
    }

    for (const section of funcArena.algorithmSections) {
      try {
        await executeArenaStatementsAsync(
          funcArena,
          section.start,
          section.count,
          valuesByStringId,
          parentLookup,
          debuggerHook,
          stepBudget,
        );
      } catch (e) {
        if (e === ArenaReturnSignal) break;
        throw e;
      }
    }

    const outputs = outputIds.map((id) => valuesByStringId[id] ?? 0);
    funcArena._lastOutputs = outputs;

    if (outputIds.length > 0) {
      return outputs[0] ?? null;
    }

    return null;
  } finally {
    currentCallDepth--;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Compile-Time Statement Execution (CEval)
// ─────────────────────────────────────────────────────────────────────────────

const ArenaCEvalReturnSignal = Object.assign(new Error("ArenaCEvalReturnSignal"), {
  __brand: "ArenaCEvalReturnSignal" as const,
});
const ArenaCEvalBreakSignal = Object.assign(new Error("ArenaCEvalBreakSignal"), {
  __brand: "ArenaCEvalBreakSignal" as const,
});

function getSequenceElementsLocal(dae: DAEBuilder, baseExprId: number, count: number, firstElement: number): number[] {
  if (count === 0) return [];
  const elements = [firstElement];
  for (let i = 1; i < count; i++) {
    const tupleId = baseExprId + i;
    elements.push(dae.getExprLeft(tupleId));
  }
  return elements;
}

function createDefaultArray(dims: number[], defaultScalar: ArenaValue = 0.0): ArenaValue {
  if (dims.length === 0) return defaultScalar;
  const MAX_ARRAY_DIM = 1_000_000;
  const rawLen = dims[0]! > 0 ? dims[0]! : 0;
  const len = Math.min(rawLen, MAX_ARRAY_DIM);
  const result: ArenaValue[] = [];
  for (let k = 0; k < len; k++) {
    result.push(dims.length === 1 ? defaultScalar : createDefaultArray(dims.slice(1), defaultScalar));
  }
  return result;
}

function updateNestedArray(arr: ArenaValue, indices: ArenaValue[], value: ArenaValue): ArenaValue {
  if (indices.length === 0) return value;
  const head = indices[0];
  const tail = indices.slice(1);
  const currentArr = Array.isArray(arr) ? [...arr] : [];

  if (tail.length === 0) {
    if (head === ":") {
      return Array.isArray(value) ? [...value] : value;
    } else if (Array.isArray(head)) {
      for (let k = 0; k < head.length; k++) {
        const targetIdx = (head[k]! as number) - 1;
        assertValidArraySubscriptIndex(targetIdx);
        while (currentArr.length <= targetIdx) currentArr.push(0);
        currentArr[targetIdx] = Array.isArray(value) ? value[k]! : value;
      }
      return currentArr;
    } else if (typeof head === "number" && Number.isInteger(head)) {
      const targetIdx = head - 1;
      assertValidArraySubscriptIndex(targetIdx);
      while (currentArr.length <= targetIdx) currentArr.push(0);
      currentArr[targetIdx] = value;
      return currentArr;
    }
    return arr;
  }

  // tail.length > 0
  if (head === ":") {
    const len = Array.isArray(value) ? value.length : currentArr.length;
    if (len > MAX_ARRAY_SUBSCRIPT_INDEX + 1) {
      throw new Error(`Array slice length ${len} exceeds maximum allowed size (${MAX_ARRAY_SUBSCRIPT_INDEX + 1}).`);
    }
    while (currentArr.length < len) currentArr.push([]);
    for (let k = 0; k < len; k++) {
      const elemVal = Array.isArray(value) ? value[k]! : value;
      currentArr[k] = updateNestedArray(currentArr[k] ?? [], tail, elemVal);
    }
    return currentArr;
  } else if (Array.isArray(head)) {
    for (let k = 0; k < head.length; k++) {
      const targetIdx = (head[k] as number) - 1;
      assertValidArraySubscriptIndex(targetIdx);
      while (currentArr.length <= targetIdx) currentArr.push([]);
      const elemVal = Array.isArray(value) ? value[k]! : value;
      currentArr[targetIdx] = updateNestedArray(currentArr[targetIdx] ?? [], tail, elemVal);
    }
    return currentArr;
  } else if (typeof head === "number" && Number.isInteger(head)) {
    const targetIdx = head - 1;
    assertValidArraySubscriptIndex(targetIdx);
    while (currentArr.length <= targetIdx) currentArr.push(tail.length > 0 ? [] : 0);
    currentArr[targetIdx] = updateNestedArray(currentArr[targetIdx] ?? [], tail, value);
    return currentArr;
  }

  return arr;
}

/**
 * Execute statements in a compile-time context.
 */
export function executeArenaCEvalStatements(
  arena: DAEBuilder,
  startStmtIdx: number,
  stmtCount: number,
  env: Map<string, ArenaValue>,
  functionLookup?: (funcNameId: number, args: ArenaValue[]) => ArenaValue | null,
  db?: QueryDB,
  scopeId?: SymbolId,
): void {
  const isRootExecution = activeSyncStepBudget === null;
  if (isRootExecution) {
    activeSyncStepBudget = { steps: 0 };
  }
  try {
    let i = startStmtIdx;
    const endIdx = startStmtIdx + stmtCount;

    while (i < endIdx) {
      consumeSyncStepBudget(1);
      const kind = arena.getStmtKind(i);
      const data1 = arena.getStmtData1(i);
      const left = arena.getStmtLeft(i);
      const right = arena.getStmtRight(i);

      let nextIdx = i + 1;

      switch (kind) {
        case StmtKind.Assignment: {
          const targetExprId = data1;
          const sourceExprId = left;
          const value = evaluateArenaExpression(
            arena,
            sourceExprId,
            env,
            db,
            scopeId,
            undefined,
            false,
            functionLookup,
          );
          if (value === null) break;

          const targetKind = arena.getExprKind(targetExprId);
          if (targetKind === ExprKind.Name) {
            const name = arena.interner.resolve(arena.getExprData1(targetExprId));
            if (name) {
              const match = name.match(/^([^[\]]+)\[(.*)\]$/);
              if (match && match[1] && match[2]) {
                const baseName = match[1];
                const rawIndices = splitTopLevelIndices(match[2]);
                const subscripts: (number | string | number[])[] = [];
                let ok = true;
                for (const rawIdx of rawIndices) {
                  if (rawIdx === ":") {
                    subscripts.push(":");
                  } else if (env.has(rawIdx)) {
                    const ev = env.get(rawIdx);
                    if (typeof ev === "number") subscripts.push(ev);
                    else if (ev === ":") subscripts.push(":");
                    else if (Array.isArray(ev) && ev.every((x) => typeof x === "number"))
                      subscripts.push(ev as number[]);
                    else {
                      ok = false;
                      break;
                    }
                  } else {
                    const idxNum = evalRawSubscriptIndex(rawIdx, env, db, arena);
                    if (idxNum !== undefined) {
                      subscripts.push(idxNum);
                    } else {
                      ok = false;
                      break;
                    }
                  }
                }
                if (ok) {
                  const currentArr = env.get(baseName) ?? [];
                  const updatedArr = updateNestedArray(currentArr, subscripts, value);
                  env.set(baseName, updatedArr);
                  if (subscripts.every((s) => typeof s === "number")) {
                    env.set(`${baseName}[${subscripts.join(",")}]`, value);
                  }
                }
              } else {
                env.set(name, value);
                if (isArenaObject(value)) {
                  const setObjFields = (pfx: string, obj: ArenaValue): void => {
                    if (isArenaObject(obj)) {
                      for (const [fk, fv] of obj.fields.entries()) {
                        env.set(`${pfx}.${fk}`, fv);
                        setObjFields(`${pfx}.${fk}`, fv);
                      }
                    }
                  };
                  setObjFields(name, value);
                } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
                  for (const [fk, fv] of Object.entries(value as Record<string, ArenaValue>)) {
                    env.set(`${name}.${fk}`, fv);
                  }
                } else {
                  const valueFields = getArrayFields(value);
                  if (valueFields) {
                    for (const [fk, fv] of valueFields.entries()) {
                      env.set(`${name}.${fk}`, fv);
                    }
                  } else if (Array.isArray(value) && !name.includes(".")) {
                    const prefixDot = `${name}.`;
                    const existingFieldKeys: string[] = [];
                    for (const k of env.keys()) {
                      if (k.startsWith(prefixDot)) existingFieldKeys.push(k);
                    }
                    if (existingFieldKeys.length === value.length) {
                      for (let fIdx = 0; fIdx < existingFieldKeys.length; fIdx++) {
                        env.set(existingFieldKeys[fIdx]!, value[fIdx]!);
                      }
                    } else {
                      for (const k of existingFieldKeys) env.delete(k);
                      const vIdx = arena.getVarIdxByName(name);
                      let customType = vIdx >= 0 ? arena.getVarCustomType(vIdx) : undefined;
                      if (!customType && arena.getExprKind(sourceExprId) === ExprKind.Call) {
                        const calledName = arena.interner.resolve(arena.getExprData1(sourceExprId));
                        if (calledName) customType = calledName;
                      }
                      const ctorArena = customType
                        ? lookupRecordConstructorArena(arena, customType, arena.parentDae)
                        : undefined;
                      if (ctorArena) {
                        let fIdx = 0;
                        for (let vi = 0; vi < ctorArena.varCount; vi++) {
                          if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
                            if (fIdx < value.length) {
                              env.set(`${name}.${ctorArena.getVarName(vi)}`, value[fIdx]!);
                            }
                            fIdx++;
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          } else if (targetKind === ExprKind.Subscript) {
            let currentExprId = targetExprId;
            const subscripts: (number | string | number[])[] = [];
            let ok = true;
            while (arena.getExprKind(currentExprId) === ExprKind.Subscript) {
              const idxCount = arena.getExprRight(currentExprId);
              const firstIdx = arena.getExprLeft(currentExprId);
              const idxIds = getSequenceElementsLocal(arena, currentExprId, idxCount, firstIdx);
              const currentSubscripts: (number | string | number[])[] = [];
              for (const id of idxIds) {
                const k = arena.getExprKind(id);
                if (k === ExprKind.Name && arena.interner.resolve(arena.getExprData1(id)) === ":") {
                  currentSubscripts.push(":");
                  continue;
                }
                const val = evaluateArenaExpression(arena, id, env, db, scopeId, undefined, false, functionLookup);
                if (typeof val === "number") {
                  currentSubscripts.push(val);
                } else if (val === ":") {
                  currentSubscripts.push(":");
                } else if (Array.isArray(val) && val.every((x) => typeof x === "number")) {
                  currentSubscripts.push(val as number[]);
                } else {
                  ok = false;
                  break;
                }
              }
              subscripts.unshift(...currentSubscripts);
              if (!ok) break;
              currentExprId = arena.getExprData1(currentExprId);
            }
            if (!ok) break;
            if (arena.getExprKind(currentExprId) === ExprKind.Name) {
              const baseName = arena.interner.resolve(arena.getExprData1(currentExprId));
              if (baseName) {
                const currentArr = env.get(baseName) ?? [];
                const updatedArr = updateNestedArray(currentArr, subscripts, value);
                env.set(baseName, updatedArr);
                if (subscripts.every((s) => typeof s === "number")) {
                  env.set(`${baseName}[${subscripts.join(",")}]`, value);
                }
              }
            }
          }
          break;
        }

        case StmtKind.For: {
          const indexNameId = data1;
          const rangeExprId = left;
          const bodyStmtCount = right;
          const bodySlots = countArenaStatementSlots(arena, i + 1, bodyStmtCount);
          nextIdx = i + 1 + bodySlots;

          const indexName = arena.interner.resolve(indexNameId);
          if (!indexName) break;

          const rangeVal = evaluateArenaExpression(
            arena,
            rangeExprId,
            env,
            db,
            scopeId,
            undefined,
            false,
            functionLookup,
          );
          if (!Array.isArray(rangeVal)) break;

          const previousValue = env.get(indexName);
          let iterCount = 0;

          try {
            for (const v of rangeVal) {
              if (++iterCount > MAX_FOR_ITERATIONS) break;
              consumeSyncStepBudget(1);
              env.set(indexName, v);
              try {
                executeArenaCEvalStatements(arena, i + 1, bodySlots, env, functionLookup, db, scopeId);
              } catch (e) {
                if (e === ArenaCEvalBreakSignal) break;
                throw e;
              }
            }
          } finally {
            if (previousValue !== undefined) {
              env.set(indexName, previousValue);
            } else {
              env.delete(indexName);
            }
          }
          break;
        }

        case StmtKind.While: {
          const condExprId = data1;
          const bodyStmtCount = left;
          const bodySlots = countArenaStatementSlots(arena, i + 1, bodyStmtCount);
          nextIdx = i + 1 + bodySlots;

          let iterCount = 0;
          while (true) {
            if (++iterCount > MAX_WHILE_ITERATIONS) {
              const range = arena.stmtRanges?.get(i);
              const err: DiagnosticError = new Error(
                `The loop iteration limit (--evalLoopLimit=${MAX_WHILE_ITERATIONS}) was exceeded during evaluation.`,
              );
              err.range = range;
              throw err;
            }
            consumeSyncStepBudget(1);
            const condVal = evaluateArenaExpression(
              arena,
              condExprId,
              env,
              db,
              scopeId,
              undefined,
              false,
              functionLookup,
            );
            if (condVal !== true) break;
            try {
              executeArenaCEvalStatements(arena, i + 1, bodySlots, env, functionLookup, db, scopeId);
            } catch (e) {
              if (e === ArenaCEvalBreakSignal) break;
              throw e;
            }
          }
          break;
        }

        case StmtKind.If: {
          const condExprId = data1;
          const thenStmtCount = left;
          const branchCount = right;

          const blockStartIdx = i + 1;
          const thenSlots = countArenaStatementSlots(arena, blockStartIdx, thenStmtCount);
          nextIdx = blockStartIdx + thenSlots;

          const condVal = evaluateArenaExpression(
            arena,
            condExprId,
            env,
            db,
            scopeId,
            undefined,
            false,
            functionLookup,
          );
          let executed = false;

          if (condVal === true) {
            executeArenaCEvalStatements(arena, blockStartIdx, thenSlots, env, functionLookup, db, scopeId);
            executed = true;
          }

          for (let b = 0; b < branchCount; b++) {
            const branchStmtIdx = nextIdx;
            const branchKind = arena.getStmtKind(branchStmtIdx);
            const branchCondExprId = arena.getStmtData1(branchStmtIdx);
            const branchStmtCount = arena.getStmtLeft(branchStmtIdx);
            const branchSlots = countArenaStatementSlots(arena, branchStmtIdx + 1, branchStmtCount);

            nextIdx = branchStmtIdx + 1 + branchSlots;

            if (!executed && branchKind === StmtKind.Block) {
              if (branchCondExprId === -1) {
                executeArenaCEvalStatements(arena, branchStmtIdx + 1, branchSlots, env, functionLookup, db, scopeId);
                executed = true;
              } else {
                const elseIfCondVal = evaluateArenaExpression(
                  arena,
                  branchCondExprId,
                  env,
                  db,
                  scopeId,
                  undefined,
                  false,
                  functionLookup,
                );
                if (elseIfCondVal === true) {
                  executeArenaCEvalStatements(arena, branchStmtIdx + 1, branchSlots, env, functionLookup, db, scopeId);
                  executed = true;
                }
              }
            }
          }
          break;
        }

        case StmtKind.When: {
          const condExprId = data1;
          const bodyStmtCount = left;
          const elseWhenCount = right;

          const blockStartIdx = i + 1;
          const bodySlots = countArenaStatementSlots(arena, blockStartIdx, bodyStmtCount);
          nextIdx = blockStartIdx + bodySlots;

          let whenActive: Map<number, boolean> | undefined = getArenaRuntimeState(arena).stmtWhenActive;
          if (!whenActive) {
            whenActive = new Map<number, boolean>();
            getArenaRuntimeState(arena).stmtWhenActive = whenActive;
          }
          const isInit = Boolean(getArenaRuntimeState(arena).isInitialPhase);

          const condVal = evaluateArenaExpression(
            arena,
            condExprId,
            env,
            db,
            scopeId,
            undefined,
            false,
            functionLookup,
          );
          const condNow = condVal === true || (typeof condVal === "number" && condVal !== 0);
          const wasActive = whenActive.get(i) ?? false;
          whenActive.set(i, condNow);
          let executed = false;

          if (condNow && (!wasActive || isInit)) {
            executeArenaCEvalStatements(arena, blockStartIdx, bodySlots, env, functionLookup, db, scopeId);
            executed = true;
          }

          for (let b = 0; b < elseWhenCount; b++) {
            const branchStmtIdx = nextIdx;
            const branchCondExprId = arena.getStmtData1(branchStmtIdx);
            const branchStmtCount = arena.getStmtLeft(branchStmtIdx);
            const branchSlots = countArenaStatementSlots(arena, branchStmtIdx + 1, branchStmtCount);

            nextIdx = branchStmtIdx + 1 + branchSlots;

            const elseWhenCondVal = evaluateArenaExpression(
              arena,
              branchCondExprId,
              env,
              db,
              scopeId,
              undefined,
              false,
              functionLookup,
            );
            const branchCondNow =
              elseWhenCondVal === true || (typeof elseWhenCondVal === "number" && elseWhenCondVal !== 0);
            const branchWasActive = whenActive.get(branchStmtIdx) ?? false;
            whenActive.set(branchStmtIdx, branchCondNow);

            if (!executed && branchCondNow && (!branchWasActive || isInit)) {
              executeArenaCEvalStatements(arena, branchStmtIdx + 1, branchSlots, env, functionLookup, db, scopeId);
              executed = true;
            }
          }
          break;
        }

        case StmtKind.Return:
          throw ArenaCEvalReturnSignal;

        case StmtKind.Break:
          throw ArenaCEvalBreakSignal;

        case StmtKind.ProcedureCall: {
          const callExprId = data1;
          if (arena.getExprKind(callExprId) === ExprKind.Call) {
            const funcNameId = arena.getExprData1(callExprId);
            const firstArg = arena.getExprLeft(callExprId);
            const numArgs = arena.getExprRight(callExprId);
            const funcName = arena.interner.resolve(funcNameId);

            const argIds = getSequenceElementsLocal(arena, callExprId, numArgs, firstArg);
            const argValues: (ArenaValue | null)[] = [];
            for (const aid of argIds) {
              const val = evaluateArenaExpression(arena, aid, env, db, scopeId, undefined, false, functionLookup);
              argValues.push(val);
            }

            if (funcName === "assert") {
              const cond = argValues[0];
              const isFalsy = cond === 0 || cond === false;
              const level = argValues[2];
              if (isFalsy && level !== 1) {
                const msg = typeof argValues[1] === "string" ? argValues[1] : argValues[1] ? String(argValues[1]) : "";
                const range = arena.stmtRanges?.get(i);
                const err: DiagnosticError = new Error(`assert triggered: ${msg}`);
                err.range = range;
                throw err;
              }
            } else if (functionLookup) {
              functionLookup(funcNameId, argValues as ArenaValue[]);
            }
          }
          break;
        }

        case StmtKind.ComplexAssignment: {
          const numTargets = data1;
          const sourceExprId = left;
          nextIdx += numTargets;

          if (numTargets === 1) {
            const targetBlockIdx = i + 1;
            const targetExprId = arena.getStmtData1(targetBlockIdx);
            const value = evaluateArenaExpression(
              arena,
              sourceExprId,
              env,
              db,
              scopeId,
              undefined,
              false,
              functionLookup,
            );
            if (value !== null && arena.getExprKind(targetExprId) === ExprKind.Name) {
              const name = arena.interner.resolve(arena.getExprData1(targetExprId));
              if (name) env.set(name, value);
            }
          } else if (arena.getExprKind(sourceExprId) === ExprKind.Call) {
            const funcNameId = arena.getExprData1(sourceExprId);
            const firstArg = arena.getExprLeft(sourceExprId);
            const numArgs = arena.getExprRight(sourceExprId);

            const argValues: ArenaValue[] = [];
            if (numArgs > 0) {
              const firstArgVal = evaluateArenaExpression(
                arena,
                firstArg,
                env,
                db,
                scopeId,
                undefined,
                false,
                functionLookup,
              );
              if (firstArgVal !== null) argValues.push(firstArgVal);
              for (let a = 1; a < numArgs; a++) {
                const tupleExprId = sourceExprId + a;
                const argExprId = arena.getExprLeft(tupleExprId);
                const val = evaluateArenaExpression(
                  arena,
                  argExprId,
                  env,
                  db,
                  scopeId,
                  undefined,
                  false,
                  functionLookup,
                );
                if (val !== null) argValues.push(val);
              }
            }

            const result = functionLookup ? functionLookup(funcNameId, argValues) : null;
            if (Array.isArray(result) && numTargets > 0) {
              for (let t = 0; t < numTargets; t++) {
                const targetBlockIdx = i + 1 + t;
                const targetExprId = arena.getStmtData1(targetBlockIdx);
                if (arena.getExprKind(targetExprId) === ExprKind.Name) {
                  const name = arena.interner.resolve(arena.getExprData1(targetExprId));
                  if (name && t < result.length) {
                    const val = result[t];
                    if (val !== undefined && val !== null) {
                      env.set(name, val);
                    } else {
                      env.delete(name);
                    }
                  }
                }
              }
            } else if (result === null && numTargets > 0) {
              for (let t = 0; t < numTargets; t++) {
                const targetBlockIdx = i + 1 + t;
                const targetExprId = arena.getStmtData1(targetBlockIdx);
                if (arena.getExprKind(targetExprId) === ExprKind.Name) {
                  const name = arena.interner.resolve(arena.getExprData1(targetExprId));
                  if (name && name !== "_") {
                    env.delete(name);
                  }
                }
              }
            }
          }
          break;
        }
        case StmtKind.Block:
          break;
      }

      i = nextIdx;
    }
  } finally {
    if (isRootExecution) {
      activeSyncStepBudget = null;
    }
  }
}

/** Collect all variable names referenced in an arena expression. */
function collectExprVarNames(arena: DAEBuilder, exprId: number, names: Set<string>): void {
  if (exprId < 0) return;
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      const str = arena.interner.resolve(nameId);
      if (str) names.add(str);
      break;
    }
    case ExprKind.Unary:
    case ExprKind.Negate: {
      collectExprVarNames(arena, arena.getExprLeft(exprId), names);
      break;
    }
    case ExprKind.Der:
    case ExprKind.Pre: {
      collectExprVarNames(arena, arena.getExprData1(exprId), names);
      break;
    }
    case ExprKind.Binary: {
      collectExprVarNames(arena, arena.getExprLeft(exprId), names);
      collectExprVarNames(arena, arena.getExprRight(exprId), names);
      break;
    }
    case ExprKind.Call: {
      const count = arena.getExprRight(exprId);
      if (count > 0) {
        collectExprVarNames(arena, arena.getExprLeft(exprId), names);
        for (let i = 1; i < count; i++) {
          collectExprVarNames(arena, arena.getExprLeft(exprId + i), names);
        }
      }
      break;
    }
    case ExprKind.IfElse: {
      collectExprVarNames(arena, arena.getExprData1(exprId), names);
      collectExprVarNames(arena, arena.getExprLeft(exprId), names);
      collectExprVarNames(arena, arena.getExprRight(exprId), names);
      break;
    }
    case ExprKind.ArrayCtor:
    case ExprKind.Tuple: {
      const count = arena.getExprData1(exprId);
      if (count > 0) {
        collectExprVarNames(arena, arena.getExprLeft(exprId), names);
        for (let i = 1; i < count; i++) {
          collectExprVarNames(arena, arena.getExprLeft(exprId + i), names);
        }
      }
      break;
    }
    case ExprKind.Subscript: {
      collectExprVarNames(arena, arena.getExprData1(exprId), names);
      const subCount = arena.getExprRight(exprId);
      if (subCount > 0) {
        collectExprVarNames(arena, arena.getExprLeft(exprId), names);
        for (let i = 1; i < subCount; i++) {
          collectExprVarNames(arena, arena.getExprLeft(exprId + i), names);
        }
      }
      break;
    }
  }
}

/**
 * Look up the synthesized record constructor DAEBuilder for a given record type name
 * or function name across the current function arena and parent/caller DAE arenas.
 */
export function lookupRecordConstructorArena(
  arena: DAEBuilder,
  typeOrFnName: string,
  callerDae?: DAEBuilder,
  visited = new Set<string>(),
): DAEBuilder | undefined {
  let start = 0;
  while (start < typeOrFnName.length && typeOrFnName.charCodeAt(start) === 46 /* '.' */) {
    start++;
  }
  let cleanName = typeOrFnName.slice(start);
  const constructorSuffix = ".'constructor'.";
  const cIdx = cleanName.indexOf(constructorSuffix);
  if (cIdx !== -1) {
    cleanName = cleanName.slice(0, cIdx);
  }
  if (!cleanName || visited.has(cleanName)) return undefined;
  visited.add(cleanName);

  const leafName = cleanName.includes(".") ? cleanName.split(".").pop()! : cleanName;
  const searchDaes: DAEBuilder[] = [];
  const addDae = (d: DAEBuilder | undefined) => {
    if (d && !searchDaes.includes(d)) searchDaes.push(d);
  };
  addDae(arena);
  addDae(callerDae);
  addDae(arena.parentDae);
  addDae(callerDae?.parentDae);

  const arenaName = (arena.name || "").replace(/^\.+/, "");
  const pkgPrefix = arenaName.includes(".") ? arenaName.slice(0, arenaName.lastIndexOf(".")) : undefined;

  const exactCandidates = [cleanName];
  if (pkgPrefix) {
    exactCandidates.push(`${pkgPrefix}.${cleanName}`);
    if (leafName !== cleanName) exactCandidates.push(`${pkgPrefix}.${leafName}`);
  }
  if (leafName !== cleanName) exactCandidates.push(leafName);

  const checkCandidateFn = (fn: DAEBuilder | undefined): DAEBuilder | undefined => {
    if (!fn) return undefined;
    if (fn.description?.includes("record constructor")) return fn;
    for (let vi = 0; vi < fn.varCount; vi++) {
      if (!fn.isVarRemoved(vi) && fn.getVarCausality(vi) === 2 /* Output */) {
        const outCustom = fn.getVarCustomType(vi);
        if (outCustom) {
          const resolved = lookupRecordConstructorArena(fn, outCustom, callerDae ?? arena, visited);
          if (resolved) return resolved;
        }
      }
    }
    return undefined;
  };

  for (const cand of exactCandidates) {
    for (const sDae of searchDaes) {
      const found = checkCandidateFn(sDae.getFunction(cand));
      if (found) return found;
    }
  }

  if (pkgPrefix) {
    for (const sDae of searchDaes) {
      for (const fn of sDae.functions.values()) {
        if (!fn.description?.includes("record constructor")) continue;
        const fName = (fn.name || "").replace(/^\.+/, "");
        if (
          fName === `${pkgPrefix}.${leafName}` ||
          (fName.startsWith(`${pkgPrefix}.`) && fName.endsWith(`.${leafName}`))
        ) {
          return fn;
        }
      }
    }
  }

  for (const sDae of searchDaes) {
    for (const fn of sDae.functions.values()) {
      if (!fn.description?.includes("record constructor")) continue;
      const fName = (fn.name || "").replace(/^\.+/, "");
      if (
        fName === cleanName ||
        fName === leafName ||
        (cleanName.includes(".") && fName.endsWith(`.${cleanName}`)) ||
        fName.endsWith(`.${leafName}`)
      ) {
        return fn;
      }
    }
  }

  for (const sDae of searchDaes) {
    for (const fn of sDae.functions.values()) {
      if (fn.description?.includes("record constructor")) continue;
      const fName = (fn.name || "").replace(/^\.+/, "");
      if (fName === cleanName || (cleanName.includes(".") && fName.endsWith(`.${cleanName}`))) {
        const found = checkCandidateFn(fn);
        if (found) return found;
      }
    }
  }

  return undefined;
}

/**
 * Evaluate a user-defined function inside the compile-time context.
 */
export function evaluateArenaFunctionCall(
  dae: DAEBuilder,
  funcNameId: number,
  argValues: ArenaValue[],
  db?: QueryDB,
  scopeId?: SymbolId,
): ArenaValue | null {
  const rawFuncName = dae.interner.resolve(funcNameId) ?? "";
  const funcName = rawFuncName.replace(/^\.+/, "");
  if (isMslCFunction(funcName)) {
    return evaluateMslCFunction(funcName, argValues);
  }

  const baseFn = funcName.replace(/^Modelica\.Math\./, "");
  const BUILTIN_MATH: Record<string, (...args: number[]) => number> = {
    sqrt: Math.sqrt,
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    asin: Math.asin,
    acos: Math.acos,
    atan: Math.atan,
    atan2: Math.atan2,
    sinh: Math.sinh,
    cosh: Math.cosh,
    tanh: Math.tanh,
    exp: Math.exp,
    log: Math.log,
    log10: Math.log10,
    ceil: Math.ceil,
    floor: Math.floor,
    abs: Math.abs,
    sign: Math.sign,
  };
  if (BUILTIN_MATH[baseFn] && argValues.every((a) => typeof a === "number")) {
    return BUILTIN_MATH[baseFn]!(...(argValues as number[]));
  }

  let funcArena = dae.functions.get(funcNameId) ?? dae.getFunction(funcNameId) ?? dae.getFunction(funcName);
  if (!funcArena && dae.parentDae) {
    funcArena =
      dae.parentDae.functions.get(funcNameId) ??
      dae.parentDae.getFunction(funcNameId) ??
      dae.parentDae.getFunction(funcName);
  }
  if (!funcArena) return null;

  if (
    funcName.includes(".'constructor'.") &&
    funcArena.algorithmSections.length === 0 &&
    !funcArena.recordVarFieldExprs?.size
  ) {
    return null;
  }

  const simpleFnName = (funcArena.name || funcName).replace(/^\.+/, "");
  if (++currentCallDepth > MAX_CALL_DEPTH) {
    currentCallDepth--;
    const err: DiagnosticError = new Error(
      `The recursion limit (--evalRecursionLimit=${MAX_CALL_DEPTH}) was exceeded during evaluation of ${simpleFnName}.`,
    );
    err.range = funcArena.fnRange;
    throw err;
  }

  try {
    const env = new Map<string, ArenaValue>();
    const lastDot = funcName.lastIndexOf(".");
    const instancePrefix = lastDot > 0 ? funcName.slice(0, lastDot) : undefined;

    const functionLookup = (fid: number, args: ArenaValue[]) => {
      const rawCalledName = funcArena.interner.resolve(fid);
      if (!rawCalledName) return null;
      const calledName = rawCalledName.replace(/^\.+/, "");
      const candidates = [calledName, rawCalledName];
      if (instancePrefix && !rawCalledName.startsWith(".")) {
        candidates.push(`${instancePrefix}.${calledName}`);
      }
      const searchDaes: DAEBuilder[] = [funcArena, dae];
      if (dae.parentDae) searchDaes.push(dae.parentDae);
      for (const cand of candidates) {
        for (const sDae of searchDaes) {
          const found = sDae.getFunction(cand);
          if (found) {
            return evaluateArenaFunctionCall(sDae, sDae.interner.intern(cand), args, db, scopeId);
          }
        }
      }
      return evaluateArenaFunctionCall(dae, dae.interner.intern(calledName), args, db, scopeId);
    };

    const outputs: string[] = [];
    const flatArgs: ArenaValue[] = [];
    let flatArgIndex = 0;

    let expectedInputsCount = 0;
    for (let i = 0; i < funcArena.varCount; i++) {
      if (!funcArena.isVarRemoved(i) && funcArena.getVarCausality(i) === 1 /* Input */) {
        expectedInputsCount++;
      }
    }

    let allScalarInputs = true;
    for (let i = 0; i < funcArena.varCount; i++) {
      if (funcArena.isVarRemoved(i)) continue;
      if (funcArena.getVarCausality(i) === 1 /* Input */) {
        const s = funcArena.getVarShape(i);
        const se = funcArena.getVarShapeExprs(i);
        if ((s && s.length > 0) || (se && se.length > 0)) {
          allScalarInputs = false;
          break;
        }
        if (funcArena.getVarName(i).includes("[")) {
          allScalarInputs = false;
          break;
        }
      }
    }

    let hasVectorizedArgs = false;
    let vectorizedShape: number[] | null = null;
    if (allScalarInputs && argValues.length === expectedInputsCount) {
      let inIdx = 0;
      for (let i = 0; i < funcArena.varCount; i++) {
        if (funcArena.isVarRemoved(i) || funcArena.getVarCausality(i) !== 1 /* Input */) continue;
        const expectedShape = funcArena.getVarShape(i);
        const isScalarRecordInput = Boolean(funcArena.getVarCustomType(i)) && expectedShape.length === 0;
        if (!isScalarRecordInput) {
          const arg = argValues[inIdx];
          const argShape: number[] = [];
          let curr: unknown = arg;
          while (Array.isArray(curr)) {
            argShape.push(curr.length);
            curr = curr[0];
          }
          if (argShape.length > expectedShape.length) {
            const extraDims = argShape.slice(0, argShape.length - expectedShape.length);
            if (!vectorizedShape || extraDims.length > vectorizedShape.length) {
              vectorizedShape = extraDims;
            }
            hasVectorizedArgs = true;
          }
        }
        inIdx++;
      }
    }

    if (!hasVectorizedArgs && argValues.length === expectedInputsCount) {
      let inIdx = 0;
      for (let i = 0; i < funcArena.varCount; i++) {
        if (funcArena.isVarRemoved(i) || funcArena.getVarCausality(i) !== 1 /* Input */) continue;
        const expectedShape = funcArena.getVarShape(i);
        const expectedShapeExprs = funcArena.getVarShapeExprs(i);
        const expectedRank = Math.max(expectedShape.length, expectedShapeExprs?.length ?? 0);
        const isScalarRecordInput = Boolean(funcArena.getVarCustomType(i)) && expectedRank === 0;
        if (!isScalarRecordInput) {
          const arg = argValues[inIdx];
          const argShape: number[] = [];
          let curr: unknown = arg;
          while (Array.isArray(curr)) {
            argShape.push(curr.length);
            curr = curr[0];
          }
          if (expectedRank !== argShape.length) {
            return null;
          }
          for (let d = 0; d < expectedShape.length; d++) {
            if (expectedShape[d] !== -1 && expectedShape[d] !== argShape[d]) {
              return null;
            }
          }
        }
        inIdx++;
      }
    }

    if (hasVectorizedArgs && vectorizedShape && vectorizedShape.length > 0) {
      const evalVectorized = (currentPrefixIndices: number[], dimIndex: number): ArenaValue => {
        if (dimIndex === vectorizedShape!.length) {
          let argIdx = 0;
          const sliceArgs: ArenaValue[] = [];
          for (let i = 0; i < funcArena.varCount; i++) {
            if (funcArena.isVarRemoved(i) || funcArena.getVarCausality(i) !== 1) continue;
            const expectedShape = funcArena.getVarShape(i);
            let val = argValues[argIdx]!;
            const argShape: number[] = [];
            let curr: unknown = val;
            while (Array.isArray(curr)) {
              argShape.push(curr.length);
              curr = curr[0];
            }
            if (argShape.length > expectedShape.length) {
              for (const idx of currentPrefixIndices) {
                if (Array.isArray(val)) {
                  val = val[idx]!;
                }
              }
            }
            sliceArgs.push(val);
            argIdx++;
          }
          return evaluateArenaFunctionCall(dae, funcNameId, sliceArgs, db, scopeId) as ArenaValue;
        }

        const count = vectorizedShape![dimIndex]!;
        const res: ArenaValue[] = [];
        for (let k = 0; k < count; k++) {
          res.push(evalVectorized([...currentPrefixIndices, k], dimIndex + 1));
        }
        return res;
      };

      return evalVectorized([], 0);
    }

    let inputIndex = 0;
    let hasScalarizedInputs = false;
    for (let i = 0; i < funcArena.varCount; i++) {
      if (
        !funcArena.isVarRemoved(i) &&
        funcArena.getVarCausality(i) === 1 /* Input */ &&
        funcArena.getVarName(i).includes("[")
      ) {
        hasScalarizedInputs = true;
        break;
      }
    }
    const unprovidedInputs: {
      name: string;
      varIdx: number;
      exprId: number;
      defaultVal: ArenaValue;
      deps: Set<string>;
    }[] = [];
    const deferredNonInputs: {
      name: string;
      startExprId: number;
      varCtorArena: DAEBuilder | undefined;
    }[] = [];

    for (let i = 0; i < funcArena.varCount; i++) {
      if (funcArena.isVarRemoved(i)) continue;

      const causality = funcArena.getVarCausality(i);
      const name = funcArena.getVarName(i);
      const startExprId = funcArena.getVarExpression(i) as number | undefined;

      let defaultVal: ArenaValue = 0;
      const shape = funcArena.getVarShape(i);
      const shapeExprs = funcArena.getVarShapeExprs(i);
      const type = funcArena.getVarType(i);
      const defaultScalar: ArenaValue = type === VarType.Boolean ? false : type === VarType.String ? "" : 0.0;
      if (shapeExprs && shapeExprs.length > 0) {
        const concreteShape: number[] = [];
        for (let sIdx = 0; sIdx < shapeExprs.length; sIdx++) {
          const sId = shapeExprs[sIdx]!;
          const dimVal = evaluateArenaExpression(funcArena, sId, env, db, scopeId, undefined, false, functionLookup);
          if (typeof dimVal === "number" && dimVal > 0) {
            concreteShape.push(dimVal);
          } else if (shape && shape[sIdx]! > 0) {
            concreteShape.push(shape[sIdx]!);
          } else {
            concreteShape.push(-1);
          }
        }
        if (concreteShape.length > 0 && concreteShape.every((d) => d > 0)) {
          defaultVal = createDefaultArray(concreteShape, defaultScalar);
        } else {
          defaultVal = [];
        }
      } else if (shape && shape.length > 0) {
        if (shape.every((d) => d > 0)) {
          defaultVal = createDefaultArray(shape, defaultScalar);
        } else {
          defaultVal = [];
        }
      } else {
        defaultVal = defaultScalar;
      }

      if (causality === 1 /* Input */) {
        let val: ArenaValue | undefined;
        if (argValues.length === expectedInputsCount || !hasScalarizedInputs) {
          val = inputIndex < argValues.length ? argValues[inputIndex++] : undefined;
        } else {
          if (flatArgs.length === 0) {
            const flattenArg = (val2: ArenaValue): void => {
              if (Array.isArray(val2)) val2.forEach(flattenArg);
              else flatArgs.push(val2);
            };
            argValues.forEach(flattenArg);
          }
          if (flatArgIndex < flatArgs.length) {
            val = flatArgs[flatArgIndex++];
          }
        }

        const initRecordFields = (prefix: string, customType: string, depth = 0): ArenaValue[] | null => {
          if (depth > 8) return null;
          const ctorArena = lookupRecordConstructorArena(funcArena, customType, dae);
          if (!ctorArena) return null;
          const recFields: ArenaValue[] = [];
          for (let vi = 0; vi < ctorArena.varCount; vi++) {
            if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
              const fName = ctorArena.getVarName(vi);
              const fFull = `${prefix}.${fName}`;
              const fType = ctorArena.getVarType(vi);
              const fCustom = ctorArena.getVarCustomType(vi);
              const fShape = ctorArena.getVarShape(vi);
              let fDefault: ArenaValue = fType === VarType.Boolean ? false : fType === VarType.String ? "" : 0.0;
              if (fCustom && (!fShape || fShape.length === 0)) {
                const nested = initRecordFields(fFull, fCustom, depth + 1);
                if (nested) fDefault = nested;
              }
              const fExprId = ctorArena.getVarExpression(vi) as number | undefined;
              if (typeof fExprId === "number" && fExprId !== -1) {
                const fEval = evaluateArenaExpression(
                  ctorArena,
                  fExprId,
                  env,
                  db,
                  scopeId,
                  undefined,
                  false,
                  functionLookup,
                  dae,
                  instancePrefix,
                );
                if (fEval !== null && fEval !== undefined) {
                  fDefault = fEval;
                }
              }
              env.set(fFull, fDefault);
              recFields.push(fDefault);
            }
          }
          return recFields.length > 0 ? recFields : null;
        };

        const populateRecordVal = (pfx: string, recVal: ArenaValue): void => {
          if (isArenaObject(recVal)) {
            for (const [fk, fv] of recVal.fields.entries()) {
              const fullKey = `${pfx}.${fk}`;
              env.set(fullKey, fv);
              populateRecordVal(fullKey, fv);
            }
          } else if (recVal !== null && typeof recVal === "object" && !Array.isArray(recVal)) {
            for (const [fk, fv] of Object.entries(recVal as Record<string, ArenaValue>)) {
              const fullKey = `${pfx}.${fk}`;
              env.set(fullKey, fv);
              populateRecordVal(fullKey, fv);
            }
          } else {
            const recFields = getArrayFields(recVal);
            if (recFields) {
              for (const [fk, fv] of recFields.entries()) {
                env.set(`${pfx}.${fk}`, fv);
              }
            }
          }
        };

        if (val !== undefined) {
          env.set(name, val);
          const customType = funcArena.getVarCustomType(i);
          if (
            isArenaObject(val) ||
            (val !== null && typeof val === "object" && !Array.isArray(val)) ||
            getArrayFields(val) !== null
          ) {
            populateRecordVal(name, val);
          } else if (Array.isArray(val) && customType && (!shape || shape.length === 0)) {
            const ctorArena = lookupRecordConstructorArena(funcArena, customType, dae);
            if (ctorArena) {
              let fIdx = 0;
              for (let vi = 0; vi < ctorArena.varCount; vi++) {
                if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
                  if (fIdx < val.length) {
                    env.set(`${name}.${ctorArena.getVarName(vi)}`, val[fIdx]!);
                  }
                  fIdx++;
                }
              }
            }
          }
        } else if (typeof startExprId === "number" && startExprId !== -1) {
          const deps = new Set<string>();
          collectExprVarNames(funcArena, startExprId, deps);
          unprovidedInputs.push({ name, varIdx: i, exprId: startExprId, defaultVal, deps });
        } else {
          const customType = funcArena.getVarCustomType(i);
          if (customType && (!shape || shape.length === 0) && (!shapeExprs || shapeExprs.length === 0)) {
            const recFields = initRecordFields(name, customType);
            if (recFields) defaultVal = recFields;
          }
          env.set(name, defaultVal);
        }
      } else {
        if (causality === 2 /* Output */) outputs.push(name);
        const varCustomType = funcArena.getVarCustomType(i);
        const varCtorArena =
          varCustomType && (!shape || shape.length === 0) && (!shapeExprs || shapeExprs.length === 0)
            ? lookupRecordConstructorArena(funcArena, varCustomType, dae)
            : undefined;
        if (varCtorArena && varCustomType) {
          const initRec = (prefix: string, cType: string, depth = 0): ArenaValue[] | null => {
            if (depth > 8) return null;
            const cArena = lookupRecordConstructorArena(funcArena, cType, dae);
            if (!cArena) return null;
            const recFields: ArenaValue[] = [];
            for (let vi = 0; vi < cArena.varCount; vi++) {
              if (!cArena.isVarRemoved(vi) && cArena.getVarCausality(vi) === 1 /* Input */) {
                const fName = cArena.getVarName(vi);
                const fFull = `${prefix}.${fName}`;
                const fType = cArena.getVarType(vi);
                const fCustom = cArena.getVarCustomType(vi);
                const fShape = cArena.getVarShape(vi);
                let fDefault: ArenaValue = fType === VarType.Boolean ? false : fType === VarType.String ? "" : 0.0;
                if (fCustom && (!fShape || fShape.length === 0)) {
                  const nested = initRec(fFull, fCustom, depth + 1);
                  if (nested) fDefault = nested;
                }
                const fExprId = cArena.getVarExpression(vi) as number | undefined;
                if (typeof fExprId === "number" && fExprId !== -1) {
                  const fEval = evaluateArenaExpression(
                    cArena,
                    fExprId,
                    env,
                    db,
                    scopeId,
                    undefined,
                    false,
                    functionLookup,
                    dae,
                    instancePrefix,
                  );
                  if (fEval !== null && fEval !== undefined) {
                    fDefault = fEval;
                  }
                }
                env.set(fFull, fDefault);
                recFields.push(fDefault);
              }
            }
            return recFields.length > 0 ? recFields : null;
          };
          const recFields = initRec(name, varCustomType);
          if (recFields) {
            defaultVal = recFields;
          }
        }
        if (typeof startExprId === "number" && startExprId !== -1) {
          const isSelfCall =
            funcArena.getExprKind(startExprId) === ExprKind.Call &&
            funcArena.interner.resolve(funcArena.getExprData1(startExprId)) === funcName;
          const evaluatedVal = isSelfCall
            ? null
            : evaluateArenaExpression(
                funcArena,
                startExprId,
                env,
                db,
                scopeId,
                undefined,
                false,
                functionLookup,
                dae,
                instancePrefix,
              );
          if (evaluatedVal !== null && evaluatedVal !== undefined) {
            env.set(name, evaluatedVal);
            if (Array.isArray(evaluatedVal)) {
              let ctorArena = varCtorArena;
              if (!ctorArena && funcArena.getExprKind(startExprId) === ExprKind.Call) {
                const calledId = funcArena.getExprData1(startExprId);
                const calledName = funcArena.interner.resolve(calledId);
                if (calledName) {
                  ctorArena = lookupRecordConstructorArena(funcArena, calledName, dae);
                }
              }
              if (ctorArena) {
                let fIdx = 0;
                for (let vi = 0; vi < ctorArena.varCount; vi++) {
                  if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
                    if (fIdx < evaluatedVal.length) {
                      env.set(`${name}.${ctorArena.getVarName(vi)}`, evaluatedVal[fIdx]!);
                    }
                    fIdx++;
                  }
                }
              }
            }
          } else if (isSelfCall) {
            env.set(name, defaultVal);
          } else if (unprovidedInputs.length > 0) {
            deferredNonInputs.push({ name, startExprId, varCtorArena });
          }
        } else {
          if (
            causality === 2 /* Output */ &&
            funcArena.stmtCount === 0 &&
            !funcArena.externalDecl &&
            !funcArena.description?.includes("record constructor") &&
            !funcArena.recordVarFieldExprs?.has(name)
          ) {
            return null;
          }
          env.set(name, defaultVal);
        }
      }
    }

    if (unprovidedInputs.length > 0) {
      const unprovidedMap = new Map<
        string,
        { varIdx: number; exprId: number; defaultVal: ArenaValue; deps: Set<string> }
      >();
      for (const item of unprovidedInputs) {
        unprovidedMap.set(item.name, item);
      }

      const visiting = new Set<string>();
      const visited = new Set<string>();

      const resolveInput = (inputName: string) => {
        if (visited.has(inputName) || env.has(inputName)) return;
        if (visiting.has(inputName)) {
          const err: DiagnosticError = new Error(`The default value of ${inputName} causes a cyclic dependency.`);
          err.code = 4009;
          err.paramName = inputName;
          throw err;
        }
        visiting.add(inputName);

        const info = unprovidedMap.get(inputName);
        if (info) {
          for (const dep of info.deps) {
            if (dep !== inputName && unprovidedMap.has(dep)) {
              resolveInput(dep);
            }
          }
          const val =
            evaluateArenaExpression(
              funcArena,
              info.exprId,
              env,
              db,
              scopeId,
              undefined,
              false,
              functionLookup,
              dae,
              instancePrefix,
            ) ?? info.defaultVal;
          env.set(inputName, val);
          const customType = funcArena.getVarCustomType(info.varIdx);
          const shape = funcArena.getVarShape(info.varIdx);
          if (isArenaObject(val)) {
            const setObj = (pfx: string, o: ArenaValue): void => {
              if (isArenaObject(o)) {
                for (const [fk, fv] of o.fields.entries()) {
                  env.set(`${pfx}.${fk}`, fv);
                  setObj(`${pfx}.${fk}`, fv);
                }
              }
            };
            setObj(inputName, val);
          } else if (val !== null && typeof val === "object" && !Array.isArray(val)) {
            for (const [fk, fv] of Object.entries(val as Record<string, ArenaValue>)) {
              env.set(`${inputName}.${fk}`, fv);
            }
          } else {
            const valFields = getArrayFields(val);
            if (valFields) {
              for (const [fk, fv] of valFields.entries()) {
                env.set(`${inputName}.${fk}`, fv);
              }
            } else if (Array.isArray(val) && customType && (!shape || shape.length === 0)) {
              const ctorArena = lookupRecordConstructorArena(funcArena, customType, dae);
              if (ctorArena) {
                let fIdx = 0;
                for (let vi = 0; vi < ctorArena.varCount; vi++) {
                  if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
                    if (fIdx < val.length) {
                      env.set(`${inputName}.${ctorArena.getVarName(vi)}`, val[fIdx]!);
                    }
                    fIdx++;
                  }
                }
              }
            }
          }
        }
        visiting.delete(inputName);
        visited.add(inputName);
      };

      for (const item of unprovidedInputs) {
        resolveInput(item.name);
      }

      for (const def of deferredNonInputs) {
        const evaluatedVal = evaluateArenaExpression(
          funcArena,
          def.startExprId,
          env,
          db,
          scopeId,
          undefined,
          false,
          functionLookup,
          dae,
          instancePrefix,
        );
        if (evaluatedVal !== null && evaluatedVal !== undefined) {
          env.set(def.name, evaluatedVal);
          if (Array.isArray(evaluatedVal) && def.varCtorArena) {
            let fIdx = 0;
            for (let vi = 0; vi < def.varCtorArena.varCount; vi++) {
              if (!def.varCtorArena.isVarRemoved(vi) && def.varCtorArena.getVarCausality(vi) === 1 /* Input */) {
                if (fIdx < evaluatedVal.length) {
                  env.set(`${def.name}.${def.varCtorArena.getVarName(vi)}`, evaluatedVal[fIdx]!);
                }
                fIdx++;
              }
            }
          }
        }
      }
    }

    for (const section of funcArena.algorithmSections) {
      try {
        executeArenaCEvalStatements(funcArena, section.start, section.count, env, functionLookup, db, scopeId);
      } catch (e) {
        if (e === ArenaCEvalReturnSignal || e === ArenaCEvalBreakSignal) break;
        throw e;
      }
    }

    if (funcArena.algorithmSections.length === 0 && funcArena.externalDecl) {
      const splitTopLevelCommas = (s: string): string[] => {
        const res: string[] = [];
        let depth = 0;
        let cur = "";
        for (let i = 0; i < s.length; i++) {
          const ch = s[i]!;
          if (ch === "(" || ch === "[" || ch === "{") depth++;
          else if (ch === ")" || ch === "]" || ch === "}") depth--;
          if (ch === "," && depth === 0) {
            res.push(cur.trim());
            cur = "";
          } else {
            cur += ch;
          }
        }
        if (cur.trim()) res.push(cur.trim());
        return res;
      };

      const extDecl = funcArena.externalDecl.trim();
      const extMatch = extDecl.match(/^(?:external(?:\s+"[^"]+")?\s+)?(?:(\w+)\s*=\s*)?(\w+)\s*\((.*)\)\s*;?$/);
      if (extMatch) {
        const [, outName, cFuncName, argList] = extMatch;
        const cArgNames = argList ? splitTopLevelCommas(argList) : [];
        const extInclude = funcArena.externalInclude ?? "";

        const C_MATH: Record<string, (...args: number[]) => number> = {
          sin: Math.sin,
          cos: Math.cos,
          tan: Math.tan,
          asin: Math.asin,
          acos: Math.acos,
          atan: Math.atan,
          atan2: Math.atan2,
          sinh: Math.sinh,
          cosh: Math.cosh,
          tanh: Math.tanh,
          exp: Math.exp,
          log: Math.log,
          log10: Math.log10,
          sqrt: Math.sqrt,
          ceil: Math.ceil,
          floor: Math.floor,
          fabs: Math.abs,
          abs: Math.abs,
          pow: Math.pow,
          fmod: (a: number, b: number) => a % b,
        };

        if (cFuncName && C_MATH[cFuncName]) {
          const fn = C_MATH[cFuncName]!;
          const resolvedArgs = cArgNames.map((argName) => {
            const v = env.get(argName);
            return typeof v === "number" ? v : 0;
          });
          const cResult = fn(...resolvedArgs);
          if (outName) env.set(outName, cResult);
        } else if (cFuncName && isMslCFunction(cFuncName)) {
          const resolvedArgs = cArgNames.map((argName) => env.get(argName));
          const cResult = evaluateMslCFunction(cFuncName, resolvedArgs);
          if (outName && cResult !== null) env.set(outName, cResult as ArenaValue);
        } else if (cFuncName === "dgetrf" && cArgNames.length >= 6) {
          const luName = cArgNames[2]!;
          const pivotsName = cArgNames[4]!;
          const infoName = cArgNames[5]!;
          const luIn = env.get(luName);
          const firstRow = Array.isArray(luIn) ? luIn[0] : undefined;
          if (Array.isArray(luIn) && luIn.length > 0 && Array.isArray(firstRow)) {
            const M = luIn.length;
            const N = firstRow.length;
            const K = Math.min(M, N);
            const lu: number[][] = luIn.map((row) => [...(row as number[])]);
            const pivots = new Array(K).fill(0);
            let info = 0;
            for (let j = 0; j < K; j++) {
              let jp = j;
              let maxVal = Math.abs(lu[j]![j]!);
              for (let i = j + 1; i < M; i++) {
                const v = Math.abs(lu[i]![j]!);
                if (v > maxVal) {
                  maxVal = v;
                  jp = i;
                }
              }
              pivots[j] = jp + 1;
              if (lu[jp]![j]! !== 0) {
                if (jp !== j) {
                  const tmp = lu[j]!;
                  lu[j] = lu[jp]!;
                  lu[jp] = tmp;
                }
                for (let i = j + 1; i < M; i++) {
                  lu[i]![j]! /= lu[j]![j]!;
                }
              } else if (info === 0) {
                info = j + 1;
              }
              for (let i = j + 1; i < M; i++) {
                for (let k = j + 1; k < N; k++) {
                  lu[i]![k]! -= lu[i]![j]! * lu[j]![k]!;
                }
              }
            }
            env.set(luName, lu);
            env.set(pivotsName, pivots);
            env.set(infoName, info);
          } else {
            return null;
          }
        } else if (cFuncName === "dgetri" && cArgNames.length >= 4) {
          const invName = cArgNames[1]!;
          const pivotsName = cArgNames[3]!;
          const infoName = cArgNames[6];
          const invIn = env.get(invName);
          const pivots = env.get(pivotsName);
          if (Array.isArray(invIn) && invIn.length > 0 && Array.isArray(invIn[0]) && Array.isArray(pivots)) {
            const N = invIn.length;
            const inv: number[][] = invIn.map((row) => [...(row as number[])]);
            let info = 0;
            for (let j = 0; j < N; j++) {
              if (inv[j]![j] === 0) {
                info = j + 1;
                break;
              }
              inv[j]![j] = 1.0 / inv[j]![j]!;
              const ajj = -inv[j]![j]!;
              for (let k = 0; k < j; k++) {
                const temp = inv[k]![j]!;
                for (let i = 0; i < k; i++) {
                  inv[i]![j]! += temp * inv[i]![k]!;
                }
                inv[k]![j]! *= inv[k]![k]!;
              }
              for (let i = 0; i < j; i++) {
                inv[i]![j]! *= ajj;
              }
            }
            if (info === 0) {
              const work = new Array(N).fill(0.0);
              for (let j = N - 2; j >= 0; j--) {
                for (let i = j + 1; i < N; i++) {
                  work[i] = inv[i]![j]!;
                  inv[i]![j] = 0.0;
                }
                for (let k = j + 1; k < N; k++) {
                  for (let i = 0; i < N; i++) {
                    inv[i]![j]! -= inv[i]![k]! * work[k]!;
                  }
                }
              }
              for (let j = N - 2; j >= 0; j--) {
                const jp = Number(pivots[j] ?? j + 1) - 1;
                if (jp !== j && jp >= 0 && jp < N) {
                  for (let i = 0; i < N; i++) {
                    const tmp = inv[i]![j]!;
                    inv[i]![j] = inv[i]![jp]!;
                    inv[i]![jp] = tmp;
                  }
                }
              }
            }
            env.set(invName, inv);
            if (infoName) env.set(infoName, info);
          } else {
            return null;
          }
        } else if (cFuncName && extInclude) {
          const macroRe = new RegExp(`#define\\s+${cFuncName}\\s*\\(([^)]*)\\)\\s*([^\\r\\n]+)`);
          const macroMatch = extInclude.match(macroRe);
          if (macroMatch && outName) {
            const macroParams = macroMatch[1]!
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            let exprStr = macroMatch[2]!
              .replace(/\(\s*(?:modelica_integer|modelica_real|double|int|long)\s*\)/g, "")
              .trim();
            for (let pIdx = 0; pIdx < macroParams.length; pIdx++) {
              const pName = macroParams[pIdx]!;
              const actualArg = cArgNames[pIdx];
              const argVal = actualArg ? env.get(actualArg) : undefined;
              if (typeof argVal !== "number") return null;
              exprStr = exprStr.replace(new RegExp(`\\b${pName}\\b`, "g"), String(argVal));
            }
            if (/^[0-9.+\-*/()\s]+$/.test(exprStr)) {
              const resVal = Function(`"use strict"; return (${exprStr});`)();
              if (typeof resVal === "number" && !Number.isNaN(resVal)) {
                const outIdx = funcArena.getVarIdxByName(outName);
                const isIntOut = outIdx >= 0 && funcArena.getVarType(outIdx) === VarType.Integer;
                env.set(outName, isIntOut ? Math.trunc(resVal) : resVal);
              } else {
                return null;
              }
            } else {
              return null;
            }
          } else {
            const voidFnRe = new RegExp(`void\\s+${cFuncName}\\s*\\(([^)]*)\\)\\s*\\{([\\s\\S]*?)\\}`);
            const voidMatch = extInclude.match(voidFnRe);
            if (voidMatch) {
              const rawDecls = splitTopLevelCommas(voidMatch[1]!);
              const formalToActual = new Map<string, string>();
              for (let pIdx = 0; pIdx < rawDecls.length; pIdx++) {
                const decl = rawDecls[pIdx]!.trim()
                  .replace(/\[[^\][]*\]$/, "")
                  .trimEnd();
                const idMatch = decl.match(/\b([a-zA-Z_]\w*)$/);
                if (idMatch && cArgNames[pIdx]) {
                  formalToActual.set(idMatch[1]!, cArgNames[pIdx]!);
                }
              }
              const body = voidMatch[2]!;
              let assignedAny = false;
              const stmts = body.split(";");
              for (const stmt of stmts) {
                const trimmedStmt = stmt.trim();
                if (!trimmedStmt) continue;
                const eqIdx = trimmedStmt.indexOf("=");
                if (eqIdx === -1) continue;
                const lhs = trimmedStmt.slice(0, eqIdx).trim();
                const lhsMatch = /^([a-zA-Z_]\w*)\s*\[\s*(\d+)\s*\]$/.exec(lhs);
                if (!lhsMatch) continue;
                const formalArr = lhsMatch[1]!;
                const idx = Number(lhsMatch[2]!);
                let rhs = trimmedStmt.slice(eqIdx + 1).trim();
                const actualArrName = formalToActual.get(formalArr) ?? formalArr;
                const arrVal = env.get(actualArrName);
                if (!Array.isArray(arrVal)) return null;
                for (const [fName, aName] of formalToActual.entries()) {
                  const v = env.get(aName);
                  if (typeof v === "number") {
                    rhs = rhs.replace(new RegExp(`\\b${fName}\\b`, "g"), String(v));
                  }
                }
                if (/^[0-9.+\-*/()\s]+$/.test(rhs)) {
                  const val = Function(`"use strict"; return (${rhs});`)();
                  if (typeof val === "number" && !Number.isNaN(val)) {
                    arrVal[idx] = val;
                    assignedAny = true;
                  }
                }
              }
              if (!assignedAny) return null;
            } else {
              return null;
            }
          }
        } else {
          return null;
        }
      } else {
        return null;
      }
    }

    // Evaluate record output field expressions if present on funcArena
    if (funcArena.recordVarFieldExprs) {
      for (const [varName, fieldMap] of funcArena.recordVarFieldExprs.entries()) {
        for (const [fieldName, fieldExprId] of fieldMap.entries()) {
          const fieldVal = evaluateArenaExpression(
            funcArena,
            fieldExprId,
            env,
            db,
            scopeId,
            undefined,
            false,
            functionLookup,
            dae,
            instancePrefix,
          );
          if (fieldVal !== null && fieldVal !== undefined) {
            env.set(`${varName}.${fieldName}`, fieldVal);
          }
        }
      }
    }

    if (
      funcArena.description?.includes("record constructor") &&
      funcArena.algorithmSections.length === 0 &&
      outputs.length === 1 &&
      outputs[0] === "res"
    ) {
      const ctorVals: ArenaValue[] = [];
      for (let i = 0; i < funcArena.varCount; i++) {
        if (!funcArena.isVarRemoved(i) && funcArena.getVarCausality(i) === 1 /* Input */) {
          ctorVals.push(env.get(funcArena.getVarName(i)) ?? 0);
        }
      }
      return ctorVals;
    }

    const resolveOutput = (outName: string): ArenaValue | null => {
      const fieldPrefix = `${outName}.`;
      const recordFields: [string, ArenaValue][] = [];
      const fieldMap = new Map<string, ArenaValue>();
      for (const [key, val] of env.entries()) {
        if (key.startsWith(fieldPrefix)) {
          recordFields.push([key, val]);
          fieldMap.set(key.slice(fieldPrefix.length), val);
        }
      }
      if (recordFields.length > 0) {
        const arr = recordFields.map(([_, v]) => v) as ArenaValue[];
        Object.defineProperty(arr, "__fields", { value: fieldMap, enumerable: false });
        return arr as ArenaValue;
      }
      return env.get(outName) ?? null;
    };

    if (outputs.length === 1) {
      return resolveOutput(outputs[0]!);
    } else if (outputs.length > 1) {
      return outputs.map(resolveOutput) as ArenaValue;
    }

    return null;
  } catch (e: unknown) {
    if (e instanceof RangeError) {
      const err: DiagnosticError = new Error(
        `The recursion limit (--evalRecursionLimit=${MAX_CALL_DEPTH}) was exceeded during evaluation of ${simpleFnName}.`,
      );
      err.range = funcArena.fnRange;
      throw err;
    }
    throw e;
  } finally {
    currentCallDepth--;
  }
}

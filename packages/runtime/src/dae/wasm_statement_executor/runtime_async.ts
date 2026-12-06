// SPDX-License-Identifier: AGPL-3.0-or-later

import { getArenaRuntimeState } from "../arena_runtime_state.js";
import { DAEBuilder, ExprKind, StmtKind } from "../wasm_dae.js";
import {
  canUseScalarFastPath,
  evaluateArenaArgValue,
  evaluateArenaRuntime,
  evaluateWhenConditionRuntime,
  type ArenaValue,
} from "../wasm_evaluator.js";
import { evaluateArenaFunctionCall } from "./ceval_function_call.js";
import {
  ArenaBreakSignal,
  ArenaReturnSignal,
  assignArenaTargetRuntime,
  assignArenaValueTargetRuntime,
  collectCallArgIdsRuntime,
  consumeAsyncStepBudget,
  countArenaStatementSlots,
  enterCallDepth,
  type ExecutionStepBudget,
  exitCallDepth,
  lookupFunctionArenaRuntime,
  MAX_CALL_DEPTH,
  MAX_FOR_ITERATIONS,
  MAX_WHILE_ITERATIONS,
  type StatementExecutionDebugger,
} from "./shared.js";

/**
 * Asynchronously executes a range of algorithm statements in `arena`, invoking optional debugger hooks.
 */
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

        const condNow = evaluateWhenConditionRuntime(arena, condExprId, valuesByStringId);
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

          const branchCondNow = evaluateWhenConditionRuntime(arena, branchCondExprId, valuesByStringId);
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
          const funcName = arena.interner.resolve(funcNameId) ?? "";
          const argIds = collectCallArgIdsRuntime(arena, sourceExprId);

          let outputValues: ArenaValue[] | null = null;
          const fnArena = lookupFunctionArenaRuntime(arena, funcNameId, funcName);
          if (fnArena && canUseScalarFastPath(arena, fnArena, argIds)) {
            const argValues = argIds.map((id) => evaluateArenaRuntime(arena, id, valuesByStringId));
            const firstRes = await executeArenaFunctionAsync(
              fnArena,
              argValues,
              functionLookup,
              debuggerHook,
              stepBudget,
            );
            const lastOuts = getArenaRuntimeState(fnArena).lastOutputs;
            if (Array.isArray(lastOuts) && lastOuts.length > 0) {
              outputValues = lastOuts as ArenaValue[];
            } else if (firstRes !== null) {
              outputValues = [firstRes];
            }
          } else if (fnArena) {
            const richArgs = argIds.map((id) => evaluateArenaArgValue(arena, id, valuesByStringId));
            const cevalRes = evaluateArenaFunctionCall(arena.parentDae ?? arena, funcNameId, richArgs);
            if (Array.isArray(cevalRes)) {
              outputValues = cevalRes;
            } else if (cevalRes !== null) {
              outputValues = [cevalRes];
            }
          } else if (functionLookup) {
            const argValues = argIds.map((id) => evaluateArenaRuntime(arena, id, valuesByStringId));
            const result = functionLookup(funcNameId, argValues);
            const lastOuts = getArenaRuntimeState(arena).lastFunctionOutputs as number[] | undefined;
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
                assignArenaValueTargetRuntime(arena, targetExprId, outVal, valuesByStringId);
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

/**
 * Asynchronously executes a user-defined Modelica function DAE using its native arena.
 */
export async function executeArenaFunctionAsync(
  funcArena: DAEBuilder,
  argValues: number[],
  parentLookup?: (nameId: number, args: number[]) => number | null,
  debuggerHook?: StatementExecutionDebugger,
  stepBudget: ExecutionStepBudget = { steps: 0 },
): Promise<number | null> {
  enterCallDepth(() => new Error(`Maximum call depth (${MAX_CALL_DEPTH}) exceeded in function.`));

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
    exitCallDepth();
  }
}

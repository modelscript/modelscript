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
  consumeSyncStepBudget,
  countArenaStatementSlots,
  enterCallDepth,
  enterSyncRootExecution,
  exitCallDepth,
  exitSyncRootExecution,
  isPureScalarWasmExpr,
  lookupFunctionArenaRuntime,
  MAX_CALL_DEPTH,
  MAX_FOR_ITERATIONS,
  MAX_WHILE_ITERATIONS,
} from "./shared.js";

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
  const isRootExecution = enterSyncRootExecution();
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

          const condNow = evaluateWhenConditionRuntime(arena, condExprId, valuesByStringId);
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

            const branchCondNow = evaluateWhenConditionRuntime(arena, branchCondExprId, valuesByStringId);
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
            const funcName = arena.interner.resolve(funcNameId) ?? "";
            const argIds = collectCallArgIdsRuntime(arena, sourceExprId);

            let outputValues: ArenaValue[] | null = null;
            const fnArena = lookupFunctionArenaRuntime(arena, funcNameId, funcName);
            if (fnArena && canUseScalarFastPath(arena, fnArena, argIds)) {
              const argValues = argIds.map((id) => evaluateArenaRuntime(arena, id, valuesByStringId));
              const firstRes = executeArenaFunction(fnArena, argValues, functionLookup);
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
  } finally {
    exitSyncRootExecution(isRootExecution);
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
    exitCallDepth();
  }
}

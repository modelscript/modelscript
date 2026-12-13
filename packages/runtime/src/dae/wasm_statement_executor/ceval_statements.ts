// SPDX-License-Identifier: AGPL-3.0-or-later

import type { QueryDB, SymbolId } from "../../runtime.js";
import { getArenaRuntimeState } from "../arena_runtime_state.js";
import { DAEBuilder, ExprKind, StmtKind } from "../wasm_dae.js";
import {
  evalRawSubscriptIndex,
  evaluateArenaExpression,
  isArenaObject,
  splitTopLevelIndices,
  type ArenaValue,
} from "../wasm_evaluator.js";
import { lookupRecordConstructorArena } from "./ceval_function_call.js";
import {
  ArenaCEvalBreakSignal,
  ArenaCEvalReturnSignal,
  consumeSyncStepBudget,
  countArenaStatementSlots,
  enterSyncRootExecution,
  exitSyncRootExecution,
  getArrayFields,
  getSequenceElementsLocal,
  MAX_FOR_ITERATIONS,
  MAX_WHILE_ITERATIONS,
  updateNestedArray,
  type DiagnosticError,
} from "./shared.js";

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
  const isRootExecution = enterSyncRootExecution();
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
          if (value === null) {
            if (arena.getExprKind(targetExprId) === ExprKind.Name) {
              const name = arena.interner.resolve(arena.getExprData1(targetExprId));
              if (name && name !== "_") {
                const baseName = name.includes("[") ? name.slice(0, name.indexOf("[")) : name;
                env.delete(baseName);
                const prefixDot = `${baseName}.`;
                for (const k of Array.from(env.keys())) {
                  if (k.startsWith(prefixDot)) env.delete(k);
                }
              }
            }
            break;
          }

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
                    else if (Array.isArray(ev) && ev.every((x) => typeof x === "number")) {
                      subscripts.push(ev as number[]);
                    } else {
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

          if (condVal === true || (typeof condVal === "number" && condVal !== 0)) {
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
                if (elseIfCondVal === true || (typeof elseIfCondVal === "number" && elseIfCondVal !== 0)) {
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
    exitSyncRootExecution(isRootExecution);
  }
}

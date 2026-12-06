// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, ExprKind, StmtKind, type DaeDiagnosticRange } from "../wasm_dae.js";
import { arenaValueToScalar, evaluateArenaRuntime, isArenaObject, type ArenaValue } from "../wasm_evaluator.js";

/**
 * Array value extended with optional record field metadata map.
 */
export interface RecordArrayWithFields extends Array<ArenaValue> {
  __fields?: Map<string, ArenaValue>;
}

/**
 * Error extended with optional Modelica diagnostic range, code, and parameter name.
 */
export interface DiagnosticError extends Error {
  range?: DaeDiagnosticRange | undefined;
  code?: number | undefined;
  paramName?: string | undefined;
}

/**
 * Extracts hidden `__fields` map from an array-backed record value, if present.
 */
export function getArrayFields(val: ArenaValue): Map<string, ArenaValue> | null {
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

/** Sentinel thrown when a `return` statement is executed during compile-time evaluation. */
export const ArenaCEvalReturnSignal = Object.assign(new Error("ArenaCEvalReturnSignal"), {
  __brand: "ArenaCEvalReturnSignal" as const,
});

/** Sentinel thrown when a `break` statement is executed during compile-time evaluation. */
export const ArenaCEvalBreakSignal = Object.assign(new Error("ArenaCEvalBreakSignal"), {
  __brand: "ArenaCEvalBreakSignal" as const,
});

export const MAX_WHILE_ITERATIONS = 100_000;
export const MAX_FOR_ITERATIONS = 1_000_000;
export const MAX_CALL_DEPTH = 256;
export const MAX_TOTAL_STEPS = 10_000_000;
export const MAX_ARRAY_SUBSCRIPT_INDEX = 100_000;

/**
 * Mutable cumulative step counter guarding against infinite recursion or loops.
 */
export interface ExecutionStepBudget {
  steps: number;
}

let currentCallDepth = 0;
let activeSyncStepBudget: ExecutionStepBudget | null = null;

export function enterSyncRootExecution(): boolean {
  const isRoot = activeSyncStepBudget === null;
  if (isRoot) {
    activeSyncStepBudget = { steps: 0 };
  }
  return isRoot;
}

export function exitSyncRootExecution(isRoot: boolean): void {
  if (isRoot) {
    activeSyncStepBudget = null;
  }
}

export function enterCallDepth(onLimitExceeded: () => Error): void {
  if (++currentCallDepth > MAX_CALL_DEPTH) {
    currentCallDepth--;
    throw onLimitExceeded();
  }
}

export function exitCallDepth(): void {
  currentCallDepth--;
}

export function consumeSyncStepBudget(amount = 1): void {
  if (activeSyncStepBudget) {
    activeSyncStepBudget.steps += amount;
    if (activeSyncStepBudget.steps > MAX_TOTAL_STEPS) {
      throw new Error(`Maximum cumulative execution step budget (${MAX_TOTAL_STEPS}) exceeded.`);
    }
  }
}

export function consumeAsyncStepBudget(budget: ExecutionStepBudget, amount = 1): void {
  budget.steps += amount;
  if (budget.steps > MAX_TOTAL_STEPS) {
    throw new Error(`Maximum cumulative execution step budget (${MAX_TOTAL_STEPS}) exceeded.`);
  }
}

export function assertValidArraySubscriptIndex(targetIdx: number): void {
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
        next++;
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
        next++;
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
 * Collects contiguous sequence expression IDs starting from `firstElement` and `baseExprId + 1 .. count - 1`.
 */
export function getSequenceElementsLocal(
  dae: DAEBuilder,
  baseExprId: number,
  count: number,
  firstElement: number,
): number[] {
  if (count === 0) return [];
  const elements = [firstElement];
  for (let i = 1; i < count; i++) {
    const tupleId = baseExprId + i;
    elements.push(dae.getExprLeft(tupleId));
  }
  return elements;
}

/**
 * Allocates a nested JS array filled with `defaultScalar` matching `dims`.
 */
export function createDefaultArray(dims: number[], defaultScalar: ArenaValue = 0.0): ArenaValue {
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

/**
 * Returns a copy of `arr` with the element or slice addressed by `indices` replaced with `value`.
 */
export function updateNestedArray(arr: ArenaValue, indices: ArenaValue[], value: ArenaValue): ArenaValue {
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
 * Assign a scalar numeric value to an arena target expression (`ExprKind.Name` or `ExprKind.Subscript`).
 */
export function assignArenaTargetRuntime(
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

/**
 * Assign an `ArenaValue` (scalar, boolean, nested array, or record object) to an arena target expression.
 */
export function assignArenaValueTargetRuntime(
  arena: DAEBuilder,
  targetExprId: number,
  value: ArenaValue,
  valuesByStringId: Float64Array,
): void {
  if (targetExprId < 0) return;
  if (typeof value === "number" || typeof value === "boolean") {
    assignArenaTargetRuntime(arena, targetExprId, typeof value === "boolean" ? (value ? 1 : 0) : value, valuesByStringId);
    return;
  }
  const targetKind = arena.getExprKind(targetExprId);
  if (targetKind === ExprKind.Name) {
    const baseName = arena.interner.resolve(arena.getExprData1(targetExprId));
    if (!baseName) return;
    const assignRec = (prefix: string, v: ArenaValue): void => {
      if (typeof v === "number" || typeof v === "boolean") {
        const nid = arena.interner.intern(prefix);
        if (nid >= 0 && nid < valuesByStringId.length) {
          valuesByStringId[nid] = typeof v === "boolean" ? (v ? 1 : 0) : v;
        }
        return;
      }
      if (isArenaObject(v)) {
        for (const [fk, fv] of v.fields.entries()) {
          assignRec(`${prefix}.${fk}`, fv);
        }
        return;
      }
      if (Array.isArray(v)) {
        const fields = getArrayFields(v);
        if (fields) {
          for (const [fk, fv] of fields.entries()) {
            assignRec(`${prefix}.${fk}`, fv);
          }
          return;
        }
        const writeArr = (arr: ArenaValue[], idxs: number[]): void => {
          for (let k = 0; k < arr.length; k++) {
            const el = arr[k]!;
            const nextIdxs = [...idxs, k + 1];
            if (Array.isArray(el) && !getArrayFields(el)) {
              writeArr(el, nextIdxs);
            } else {
              assignRec(`${prefix}[${nextIdxs.join(",")}]`, el);
            }
          }
        };
        writeArr(v, []);
      }
    };
    assignRec(baseName, value);
    return;
  }
  assignArenaTargetRuntime(arena, targetExprId, arenaValueToScalar(value), valuesByStringId);
}

/** Collect call argument expression IDs from a `Call` expression node. */
export function collectCallArgIdsRuntime(arena: DAEBuilder, callExprId: number): number[] {
  const firstArg = arena.getExprLeft(callExprId);
  const numArgs = arena.getExprRight(callExprId);
  const argIds: number[] = [];
  if (numArgs > 0) {
    argIds.push(firstArg);
    for (let a = 1; a < numArgs; a++) {
      argIds.push(arena.getExprLeft(callExprId + a));
    }
  }
  return argIds;
}

/**
 * Resolves a Modelica function arena across local and parent DAE builders.
 */
export function lookupFunctionArenaRuntime(
  arena: DAEBuilder,
  funcNameId: number,
  funcName: string,
): DAEBuilder | undefined {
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

/**
 * Returns true if `exprId` is a pure scalar expression eligible for WASM `dae_executeStatements`.
 */
export function isPureScalarWasmExpr(arena: DAEBuilder, exprId: number, depth = 0): boolean {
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

/** Collect all variable names referenced in an arena expression. */
export function collectExprVarNames(arena: DAEBuilder, exprId: number, names: Set<string>): void {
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

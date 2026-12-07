// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  DAEBuilder,
  EqKind,
  ExprKind,
  StmtKind,
  UnaryOp,
  VarType,
  Variability,
  evaluateArenaExpression,
  executeArenaStatements,
  getArenaRuntimeState,
  type ArenaExecutionBlock,
  type ArenaStateMachine,
} from "@modelscript/runtime";
import { evaluateArenaRuntime, evaluateWhenConditionRuntime } from "@modelscript/runtime/wasm_evaluator.js";
import {
  isClockedWhenCondition,
  isSynchronousSampleCall,
  solveDiscretePreLoopEqs,
  type ArenaClockedRuntime,
} from "./arena-clocked-runtime.js";
import type { ArenaDigitalRuntime } from "./arena-digital-runtime.js";
import type {
  ArenaAssertion,
  ArenaEventIndicator,
  ArenaStateMachineRuntime,
  ArenaWhenAction,
  ArenaWhenClause,
} from "./simulation.js";

export interface ArenaHybridEventsHost {
  arena: DAEBuilder;
  whenClauses: ArenaWhenClause[];
  eventIndicators: ArenaEventIndicator[];
  stateMachineRuntimes: ArenaStateMachineRuntime[];
  preValuesByStringId: Float64Array;
  sampleNextTimeByIdx: Map<number, number>;
  clockedRuntime?: ArenaClockedRuntime | null | undefined;
  digitalRuntime?: ArenaDigitalRuntime | null | undefined;
  getBlockEvalCount(): number;
  bumpDiscreteEventEpoch(): void;
  evaluateBlocks(valuesByStringId: Float64Array): void;
  evaluateDerivativeEquations(valuesByStringId: Float64Array): void;
  executeStateMachines(valuesByStringId: Float64Array): void;
  stepFmuSubsystemsIfAny(valuesByStringId: Float64Array, currentTime: number, stepSize: number): void;
}

const hostPreBufferMirrorsMap = new WeakMap<ArenaHybridEventsHost, Float64Array[]>();

/** Registers an active `preValuesByStringId` buffer reference so stale closure mirrors stay synced. */
export function registerPreBufferMirror(host: ArenaHybridEventsHost, buf?: Float64Array): void {
  const target = buf ?? host.preValuesByStringId;
  if (!target || target.length === 0) return;
  let list = hostPreBufferMirrorsMap.get(host);
  if (!list) {
    hostPreBufferMirrorsMap.set(host, [target]);
  } else if (!list.includes(target)) {
    list.push(target);
  }
}

/** Copies the live `host.preValuesByStringId` into any earlier buffer references captured by compiled blocks. */
export function syncPreBufferMirrors(host: ArenaHybridEventsHost): void {
  const cur = host.preValuesByStringId;
  if (!cur || cur.length === 0) return;
  const list = hostPreBufferMirrorsMap.get(host);
  if (!list) {
    hostPreBufferMirrorsMap.set(host, [cur]);
    return;
  }
  if (!list.includes(cur)) list.push(cur);
  for (let i = 0; i < list.length; i++) {
    const m = list[i]!;
    if (m === cur) continue;
    const len = Math.min(m.length, cur.length);
    m.set(len === cur.length ? cur : cur.subarray(0, len));
  }
}

const hostSuppressSampleMap = new WeakMap<ArenaHybridEventsHost, boolean>();

interface NonClockedSampleStep {
  lhsNameId: number;
  exprId: number;
  hasDirectSample: boolean;
}

const hostSamplePlanMap = new WeakMap<ArenaHybridEventsHost, NonClockedSampleStep[]>();

function exprHasDirectNonClockedSample(arena: DAEBuilder, exprId: number, seen = new Set<number>()): boolean {
  if (exprId < 0 || seen.has(exprId)) return false;
  seen.add(exprId);
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Call) {
    const fn = stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(exprId)));
    if (fn === "pre") return false;
    if (fn === "sample" && !isSynchronousSampleCall(arena, exprId)) return true;
    const argc = arena.getExprRight(exprId);
    const first = arena.getExprLeft(exprId);
    for (let a = 0; a < argc; a++) {
      if (exprHasDirectNonClockedSample(arena, a === 0 ? first : arena.getExprLeft(exprId + a), seen)) return true;
    }
    return false;
  }
  if (k === ExprKind.Binary) {
    return (
      exprHasDirectNonClockedSample(arena, arena.getExprLeft(exprId), seen) ||
      exprHasDirectNonClockedSample(arena, arena.getExprRight(exprId), seen)
    );
  }
  if (k === ExprKind.Unary || k === ExprKind.Negate) {
    return exprHasDirectNonClockedSample(arena, arena.getExprLeft(exprId), seen);
  }
  if (k === ExprKind.IfElse) {
    return (
      exprHasDirectNonClockedSample(arena, arena.getExprData1(exprId), seen) ||
      exprHasDirectNonClockedSample(arena, arena.getExprLeft(exprId), seen) ||
      exprHasDirectNonClockedSample(arena, arena.getExprRight(exprId), seen)
    );
  }
  return false;
}

function exprDependsOnSet(
  arena: DAEBuilder,
  exprId: number,
  targetIds: Set<number>,
  seen = new Set<number>(),
): boolean {
  if (exprId < 0 || seen.has(exprId)) return false;
  seen.add(exprId);
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Name) {
    return targetIds.has(arena.getExprData1(exprId));
  }
  if (k === ExprKind.Call) {
    const fn = stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(exprId)));
    if (fn === "pre") return false;
    const argc = arena.getExprRight(exprId);
    const first = arena.getExprLeft(exprId);
    for (let a = 0; a < argc; a++) {
      if (exprDependsOnSet(arena, a === 0 ? first : arena.getExprLeft(exprId + a), targetIds, seen)) return true;
    }
    return false;
  }
  if (k === ExprKind.Binary) {
    return (
      exprDependsOnSet(arena, arena.getExprLeft(exprId), targetIds, seen) ||
      exprDependsOnSet(arena, arena.getExprRight(exprId), targetIds, seen)
    );
  }
  if (k === ExprKind.Unary || k === ExprKind.Negate) {
    return exprDependsOnSet(arena, arena.getExprLeft(exprId), targetIds, seen);
  }
  if (k === ExprKind.IfElse) {
    return (
      exprDependsOnSet(arena, arena.getExprData1(exprId), targetIds, seen) ||
      exprDependsOnSet(arena, arena.getExprLeft(exprId), targetIds, seen) ||
      exprDependsOnSet(arena, arena.getExprRight(exprId), targetIds, seen)
    );
  }
  return false;
}

function evalExprWithSuppressedSample(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): number {
  if (exprId < 0) return 0;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Call) {
    const fn = stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(exprId)));
    if (fn === "sample" && !isSynchronousSampleCall(arena, exprId)) return 0;
  } else if (k === ExprKind.Unary) {
    const op = arena.getExprData1(exprId) as UnaryOp;
    if (op === UnaryOp.Not) {
      return evalExprWithSuppressedSample(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId) === 0
        ? 1
        : 0;
    }
  } else if (k === ExprKind.Negate) {
    return -evalExprWithSuppressedSample(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
  } else if (k === ExprKind.Binary) {
    const op = arena.getExprData1(exprId) as BinOp;
    if (op === BinOp.And) {
      return evalExprWithSuppressedSample(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId) !==
        0 &&
        evalExprWithSuppressedSample(arena, arena.getExprRight(exprId), valuesByStringId, preValuesByStringId) !== 0
        ? 1
        : 0;
    }
    if (op === BinOp.Or) {
      return evalExprWithSuppressedSample(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId) !==
        0 ||
        evalExprWithSuppressedSample(arena, arena.getExprRight(exprId), valuesByStringId, preValuesByStringId) !== 0
        ? 1
        : 0;
    }
  } else if (k === ExprKind.IfElse) {
    const cond =
      evalExprWithSuppressedSample(arena, arena.getExprData1(exprId), valuesByStringId, preValuesByStringId) !== 0;
    return evalExprWithSuppressedSample(
      arena,
      cond ? arena.getExprLeft(exprId) : arena.getExprRight(exprId),
      valuesByStringId,
      preValuesByStringId,
    );
  }
  return evaluateArenaRuntime(arena, exprId, valuesByStringId, preValuesByStringId);
}

function getNonClockedSamplePlan(host: ArenaHybridEventsHost): NonClockedSampleStep[] {
  const cached = hostSamplePlanMap.get(host);
  if (cached) return cached;
  const execBlocks = (host as { executionBlocks?: ArenaExecutionBlock[] }).executionBlocks;
  if (!execBlocks || execBlocks.length === 0) {
    hostSamplePlanMap.set(host, []);
    return [];
  }
  const steps: NonClockedSampleStep[] = [];
  const dirty = new Set<number>();
  for (const blk of execBlocks) {
    if (blk.type !== "single") continue;
    const lhsNameId = host.arena.getVarNameId(blk.varIdx);
    if (lhsNameId < 0) continue;
    if (exprHasDirectNonClockedSample(host.arena, blk.exprId)) {
      dirty.add(lhsNameId);
      steps.push({ lhsNameId, exprId: blk.exprId, hasDirectSample: true });
    } else if (dirty.size > 0 && exprDependsOnSet(host.arena, blk.exprId, dirty)) {
      dirty.add(lhsNameId);
      steps.push({ lhsNameId, exprId: blk.exprId, hasDirectSample: false });
    }
  }
  hostSamplePlanMap.set(host, steps);
  return steps;
}

/** Sets whether non-clocked `sample(start, interval)` triggers should settle to `false` outside active event iterations. */
export function setHostSampleSuppressed(host: ArenaHybridEventsHost, suppressed: boolean): void {
  hostSuppressSampleMap.set(host, suppressed);
}

/**
 * Evaluates continuous equation blocks and restores/propagates clocked `hold(...)`
 * targets and dependent scalar blocks whenever WASM flat bytecode zeros hold outputs.
 */
export function evaluateArenaBlocks(host: ArenaHybridEventsHost, valuesByStringId: Float64Array): void {
  syncPreBufferMirrors(host);
  host.evaluateBlocks(valuesByStringId);
  if (hostSuppressSampleMap.get(host)) {
    const plan = getNonClockedSamplePlan(host);
    if (plan.length > 0) {
      let anyDirectChanged = false;
      const pre = host.preValuesByStringId;
      for (let i = 0; i < plan.length; i++) {
        const s = plan[i]!;
        if (s.hasDirectSample) {
          const v = evalExprWithSuppressedSample(host.arena, s.exprId, valuesByStringId, pre);
          if (valuesByStringId[s.lhsNameId] !== v) {
            valuesByStringId[s.lhsNameId] = v;
            anyDirectChanged = true;
          }
        } else if (anyDirectChanged) {
          valuesByStringId[s.lhsNameId] = evaluateArenaRuntime(host.arena, s.exprId, valuesByStringId, pre);
        }
      }
    }
  }
  host.clockedRuntime?.syncHoldTargetsAndDependents(valuesByStringId, host.preValuesByStringId);
}

// ─────────────────────────────────────────────────────────────────────────
// When-Clause Extraction
// ─────────────────────────────────────────────────────────────────────────

/**
 * Extracts all `EqKind.When` equations and their `elsewhen` branches from the DAE arena
 * side-table into an array of `ArenaWhenClause`.
 */
export function extractArenaWhenClauses(arena: DAEBuilder): ArenaWhenClause[] {
  const whenClauses: ArenaWhenClause[] = [];
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.getEqKind(eqIdx) !== EqKind.When) continue;

    // Read compound metadata from the side-table
    const meta = arena.getWhenEquationMeta(eqIdx);
    if (!meta) continue;
    if (isClockedWhenCondition(arena, meta.conditionExprId)) continue;

    // Main when-clause
    const actions = extractWhenActionsFromMeta(arena, meta.bodyEquations);
    if (actions.length > 0) {
      whenClauses.push({
        conditionExprId: meta.conditionExprId,
        actions,
        wasActive: false,
        groupId: eqIdx,
      } as ArenaWhenClause);
    }

    // Else-when clauses
    for (const ew of meta.elseWhenClauses) {
      const ewActions = extractWhenActionsFromMeta(arena, ew.bodyEquations);
      if (ewActions.length > 0) {
        whenClauses.push({
          conditionExprId: ew.conditionExprId,
          actions: ewActions,
          wasActive: false,
          groupId: eqIdx,
        } as ArenaWhenClause);
      }
    }
  }
  return whenClauses;
}

/**
 * Converts the body equations of a `when` or `elsewhen` clause into executable
 * discrete `reinit(var, expr)` and `assign` actions.
 */
function extractWhenActionsFromMeta(
  arena: DAEBuilder,
  bodyEquations: { kind: EqKind; lhsExprId: number; rhsExprId: number }[],
): ArenaWhenAction[] {
  const actions: ArenaWhenAction[] = [];
  for (const body of bodyEquations) {
    if (body.kind === EqKind.FunctionCall) {
      // Function call — check for reinit(var, expr), terminate(msg), or assert(cond, msg)
      const callExprId = body.lhsExprId;
      if (arena.getExprKind(callExprId) === ExprKind.Call) {
        const funcNameId = arena.getExprData1(callExprId);
        const funcName = arena.interner.resolve(funcNameId);
        if (funcName === "reinit") {
          const argCount = arena.getExprRight(callExprId);
          if (argCount >= 2) {
            const firstArgId = arena.getExprLeft(callExprId);
            // Second arg stored in the Tuple at callExprId+1
            const secondArgId = arena.getExprLeft(callExprId + 1);
            if (arena.getExprKind(firstArgId) === ExprKind.Name) {
              const targetNameId = arena.getExprData1(firstArgId);
              actions.push({ type: "reinit", targetNameId, exprId: secondArgId });
            }
          }
        } else if (funcName === "terminate" || funcName === "assert") {
          actions.push({
            type: "assign",
            targetNameId: -1,
            exprId: callExprId,
            callType: funcName,
          } as ArenaWhenAction);
        }
      }
    } else if (body.kind === EqKind.Simple) {
      // Regular assignment: lhs = rhs
      const lhs = body.lhsExprId;
      const rhs = body.rhsExprId;
      // Check if RHS is a reinit() call
      if (arena.getExprKind(rhs) === ExprKind.Call) {
        const funcNameId = arena.getExprData1(rhs);
        const funcName = arena.interner.resolve(funcNameId);
        if (funcName === "reinit" && arena.getExprKind(lhs) === ExprKind.Name) {
          const targetNameId = arena.getExprData1(lhs);
          // reinit stored as simple eq: lhs=target, rhs=reinit(target, newValue)
          // The actual new value is the second argument of the call
          const argCount = arena.getExprRight(rhs);
          if (argCount >= 2) {
            const valueExprId = arena.getExprLeft(rhs + 1); // second arg in Tuple at rhs+1
            actions.push({ type: "reinit", targetNameId, exprId: valueExprId });
          }
          continue;
        }
      }
      if (arena.getExprKind(lhs) === ExprKind.Name) {
        const targetNameId = arena.getExprData1(lhs);
        actions.push({ type: "assign", targetNameId, exprId: rhs });
      }
    }
  }
  return actions;
}

// ─────────────────────────────────────────────────────────────────────────
// Assertion Extraction & Runtime Checking
// ─────────────────────────────────────────────────────────────────────────

/**
 * Scans the DAE arena for `assert(condition, message [, level])` function-call equations
 * and returns extracted `ArenaAssertion` entries for runtime verification.
 */
export function extractArenaAssertions(arena: DAEBuilder): ArenaAssertion[] {
  const assertions: ArenaAssertion[] = [];
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.getEqKind(eqIdx) !== EqKind.FunctionCall) continue;

    // FunctionCall equations store the call ExprId in lhs
    const callExprId = arena.getEqLhs(eqIdx);
    if (arena.getExprKind(callExprId) !== ExprKind.Call) continue;

    const funcNameId = arena.getExprData1(callExprId);
    const funcName = arena.interner.resolve(funcNameId);
    if (funcName !== "assert") continue;

    // assert(condition, message [, level]): arg0=cond, arg1=msg, arg2=level
    const argCount = arena.getExprRight(callExprId);
    const firstArg = arena.getExprLeft(callExprId); // condition ExprId
    const secondArg = argCount >= 2 ? arena.getExprLeft(callExprId + 1) : -1; // message ExprId
    const thirdArg = argCount >= 3 ? arena.getExprLeft(callExprId + 2) : -1; // level ExprId

    let level: "warning" | "error" | undefined = "error";
    let levelExprId: number | undefined;
    if (thirdArg !== -1) {
      const k3 = arena.getExprKind(thirdArg);
      if (k3 === ExprKind.EnumLiteral) {
        const enumPath = arena.interner.resolve(arena.getExprLeft(thirdArg));
        const ordinal = arena.getExprData1(thirdArg);
        level = enumPath?.endsWith(".warning") || ordinal === 1 ? "warning" : "error";
      } else if (k3 === ExprKind.Name) {
        const litName = arena.interner.resolve(arena.getExprData1(thirdArg));
        if (litName === "AssertionLevel.warning" || litName === "warning") {
          level = "warning";
        } else if (litName === "AssertionLevel.error" || litName === "error") {
          level = "error";
        } else {
          level = undefined;
          levelExprId = thirdArg;
        }
      } else {
        level = undefined;
        levelExprId = thirdArg;
      }
    }

    assertions.push({
      conditionExprId: firstArg,
      messageExprId: secondArg,
      level,
      levelExprId,
    });
  }
  return assertions;
}

/**
 * Formats a Modelica assertion message expression (supporting StringLiteral,
 * string `+` concatenation, and `String(...)` calls).
 */
export function formatArenaAssertionMessage(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  depth = 0,
): string {
  if (exprId < 0 || depth > 16) return "";
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.StringLiteral) {
    return arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
  }
  if (kind === ExprKind.Binary && arena.getExprData1(exprId) === BinOp.Add) {
    const l = formatArenaAssertionMessage(arena, arena.getExprLeft(exprId), valuesByStringId, depth + 1);
    const r = formatArenaAssertionMessage(arena, arena.getExprRight(exprId), valuesByStringId, depth + 1);
    return `${l}${r}`;
  }
  if (kind === ExprKind.Call) {
    const fn = arena.interner.resolve(arena.getExprData1(exprId));
    const argc = arena.getExprRight(exprId);
    if (fn === "String" && argc >= 1) {
      const arg0 = arena.getExprLeft(exprId);
      if (arena.getExprKind(arg0) === ExprKind.StringLiteral) {
        return arena.interner.resolve(arena.getExprData1(arg0)) ?? "";
      }
      return String(evaluateArenaRuntime(arena, arg0, valuesByStringId));
    }
  }
  return String(evaluateArenaRuntime(arena, exprId, valuesByStringId));
}

/**
 * Evaluates all extracted Modelica `assert(condition, message [, level])` clauses at time `t`
 * and throws an error for AssertionLevel.error (or warns once for AssertionLevel.warning).
 */
export function checkArenaAssertions(
  arena: DAEBuilder,
  assertions: ArenaAssertion[],
  warnedAssertions: WeakSet<ArenaAssertion>,
  valuesByStringId: Float64Array,
  t: number,
): void {
  for (const assertion of assertions) {
    const condVal = evaluateArenaRuntime(arena, assertion.conditionExprId, valuesByStringId);
    if (condVal === 0) {
      let level = assertion.level;
      if (!level && assertion.levelExprId !== undefined) {
        const lv = evaluateArenaRuntime(arena, assertion.levelExprId, valuesByStringId);
        level = lv === 1 ? "warning" : "error";
      }
      const detail =
        assertion.messageExprId !== -1
          ? formatArenaAssertionMessage(arena, assertion.messageExprId, valuesByStringId)
          : "";
      if (level === "warning") {
        if (!warnedAssertions.has(assertion)) {
          warnedAssertions.add(assertion);
          console.warn(detail ? `Assertion warning at t=${t}: ${detail}` : `Assertion warning at t=${t}`);
        }
        continue;
      }
      const msg = detail ? `Assertion failed at t=${t}: ${detail}` : `Assertion failed at t=${t}`;
      throw new Error(msg);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Event Indicator Extraction
// ─────────────────────────────────────────────────────────────────────────

/**
 * Structural equality comparison for DAE arena expressions.
 */
export function areArenaExprsEqual(arena: DAEBuilder, id1: number, id2: number): boolean {
  if (id1 === id2) return true;
  if (id1 < 0 || id2 < 0) return false;
  const k1 = arena.getExprKind(id1);
  const k2 = arena.getExprKind(id2);
  if (k1 !== k2) return false;
  if (arena.getExprData1(id1) !== arena.getExprData1(id2)) return false;
  switch (k1) {
    case ExprKind.RealLiteral:
    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.StringLiteral:
    case ExprKind.Name:
      return true;
    case ExprKind.Unary:
    case ExprKind.Negate:
      return areArenaExprsEqual(arena, arena.getExprLeft(id1), arena.getExprLeft(id2));
    case ExprKind.Binary:
    case ExprKind.IfElse:
      return (
        areArenaExprsEqual(arena, arena.getExprLeft(id1), arena.getExprLeft(id2)) &&
        areArenaExprsEqual(arena, arena.getExprRight(id1), arena.getExprRight(id2))
      );
    case ExprKind.Call: {
      const left1 = arena.getExprLeft(id1);
      const left2 = arena.getExprLeft(id2);
      const right1 = arena.getExprRight(id1);
      const right2 = arena.getExprRight(id2);
      if (right1 !== right2) return false;
      for (let a = 0; a < right1; a++) {
        const arg1 = a === 0 ? left1 : arena.getExprLeft(id1 + a);
        const arg2 = a === 0 ? left2 : arena.getExprLeft(id2 + a);
        if (!areArenaExprsEqual(arena, arg1, arg2)) return false;
      }
      return true;
    }
    default:
      return false;
  }
}

interface EventIndicatorMeta {
  strictOp?: BinOp | undefined;
  inverted?: boolean | undefined;
  isBidirectional?: boolean | undefined;
}

const indicatorMetaMap = new WeakMap<ArenaEventIndicator, EventIndicatorMeta>();
const hostLatchedSignsMap = new WeakMap<ArenaHybridEventsHost, Int8Array>();
const hostPendingCrossDirMap = new WeakMap<ArenaHybridEventsHost, Int8Array>();

function signForRelationAtBoundary(raw: number, strictOp?: BinOp): 1 | -1 {
  if (strictOp === BinOp.Lt) return raw < 0 ? -1 : 1;
  if (strictOp === BinOp.Lte) return raw <= 0 ? -1 : 1;
  if (strictOp === BinOp.Gt) return raw > 0 ? 1 : -1;
  if (strictOp === BinOp.Gte) return raw >= 0 ? 1 : -1;
  return raw >= 0 ? 1 : -1;
}
const arenaDiscreteVarsCache = new WeakMap<DAEBuilder, number[]>();

const HYSTERESIS_EPS = 2e-9;

function stripModelicaMathPrefix(fnName: string): string {
  return fnName.replace(/^(Modelica\.(Math|ComplexMath)\.|Math\.)/, "");
}

function unwrapFloorOrCeil(arena: DAEBuilder, exprId: number): { kind: "floor" | "ceil"; argId: number } | null {
  if (exprId < 0 || arena.getExprKind(exprId) !== ExprKind.Call) return null;
  const argc = arena.getExprRight(exprId);
  if (argc < 1) return null;
  const cleanFn = stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(exprId)));
  if (cleanFn === "integer" || cleanFn === "floor") {
    return { kind: "floor", argId: arena.getExprLeft(exprId) };
  }
  if (cleanFn === "ceil") {
    return { kind: "ceil", argId: arena.getExprLeft(exprId) };
  }
  return null;
}

function buildDiscreteDefMap(arena: DAEBuilder): {
  boolVarNameIds: Set<number>;
  discreteDefMap: Map<number, number>;
} {
  const boolVarNameIds = new Set<number>();
  const discreteVarNameIds = new Set<number>();
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v)) continue;
    const vt = arena.getVarType(v);
    const vr = arena.getVarVariability(v);
    const nameId = arena.getVarNameId(v);
    if (vt === VarType.Boolean) {
      boolVarNameIds.add(nameId);
      discreteVarNameIds.add(nameId);
    } else if (vt === VarType.Integer || vr === Variability.Discrete) {
      discreteVarNameIds.add(nameId);
    }
  }
  const discreteDefMap = new Map<number, number>();
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
    if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
    const lhsId = arena.getEqLhs(eqIdx);
    const rhsId = arena.getEqRhs(eqIdx);
    if (arena.getExprKind(lhsId) === ExprKind.Name) {
      const nameId = arena.getExprData1(lhsId);
      if (discreteVarNameIds.has(nameId) && !discreteDefMap.has(nameId)) {
        discreteDefMap.set(nameId, rhsId);
      }
    }
  }
  return { boolVarNameIds, discreteDefMap };
}

/**
 * Collects name IDs for all discrete, Boolean, Integer, and `pre(...)`-referenced variables
 * whose values must converge across fixed-point event iterations.
 */
export function collectDiscreteEventVarIds(arena: DAEBuilder): number[] {
  const cached = arenaDiscreteVarsCache.get(arena);
  if (cached) return cached;

  const idSet = new Set<number>();
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v)) continue;
    const vt = arena.getVarType(v);
    const vr = arena.getVarVariability(v);
    if (vt === VarType.Boolean || vt === VarType.Integer || vt === VarType.Enumeration || vr === Variability.Discrete) {
      idSet.add(arena.getVarNameId(v));
    }
  }

  const scanForPre = (exprId: number, visited: Set<number>): void => {
    if (exprId < 0 || visited.has(exprId)) return;
    visited.add(exprId);
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Pre) {
      const inner = arena.getExprData1(exprId);
      if (inner >= 0) {
        if (arena.getExprKind(inner) === ExprKind.Name) {
          idSet.add(arena.getExprData1(inner));
        }
        scanForPre(inner, visited);
      }
    } else if (kind === ExprKind.Call) {
      const fnName = stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(exprId)));
      const argc = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      if (fnName === "pre" && argc >= 1 && arena.getExprKind(firstArg) === ExprKind.Name) {
        idSet.add(arena.getExprData1(firstArg));
      }
      for (let a = 0; a < argc; a++) {
        scanForPre(a === 0 ? firstArg : arena.getExprLeft(exprId + a), visited);
      }
    } else if (kind === ExprKind.Binary) {
      scanForPre(arena.getExprLeft(exprId), visited);
      scanForPre(arena.getExprRight(exprId), visited);
    } else if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
      scanForPre(arena.getExprLeft(exprId), visited);
    } else if (kind === ExprKind.IfElse) {
      scanForPre(arena.getExprData1(exprId), visited);
      scanForPre(arena.getExprLeft(exprId), visited);
      scanForPre(arena.getExprRight(exprId), visited);
    }
  };

  const visitedExprs = new Set<number>();
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx)) continue;
    scanForPre(arena.getEqLhs(eqIdx), visitedExprs);
    scanForPre(arena.getEqRhs(eqIdx), visitedExprs);
  }
  for (const sec of arena.algorithmSections) {
    const endIdx = sec.start + sec.count;
    for (let s = sec.start; s < endIdx; s++) {
      const sk = arena.getStmtKind(s);
      const sd1 = arena.getStmtData1(s);
      const sLeft = arena.getStmtLeft(s);
      const sRight = arena.getStmtRight(s);
      scanForPre(sd1, visitedExprs);
      scanForPre(sLeft, visitedExprs);
      scanForPre(sRight, visitedExprs);
      if (sk === StmtKind.Assignment && sd1 >= 0 && arena.getExprKind(sd1) === ExprKind.Name) {
        idSet.add(arena.getExprData1(sd1));
      }
    }
  }
  const result = Array.from(idSet);
  arenaDiscreteVarsCache.set(arena, result);
  return result;
}

function anyDiscreteVarChanged(
  valuesByStringId: Float64Array,
  preValuesByStringId: Float64Array,
  discreteVarIds: number[],
): boolean {
  for (let i = 0; i < discreteVarIds.length; i++) {
    const id = discreteVarIds[i]!;
    if (id < 0 || id >= valuesByStringId.length || id >= preValuesByStringId.length) continue;
    const curr = valuesByStringId[id]!;
    const prev = preValuesByStringId[id]!;
    if (curr !== prev && !(Number.isNaN(curr) && Number.isNaN(prev))) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether an expression references time or any continuous/discrete state/algebraic variable.
 * If false, the expression is composed purely of constants and parameters and cannot cross zero.
 */
export function exprHasContinuousVars(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0) return false;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Name) {
    const name = arena.interner.resolve(arena.getExprData1(exprId));
    if (name === "time") return true;
    const vIdx = arena.getVarIdxByName(name);
    if (vIdx >= 0) {
      const v = arena.getVarVariability(vIdx);
      if (v !== Variability.Parameter && v !== Variability.Constant) return true;
    }
    return false;
  }
  if (kind === ExprKind.Binary) {
    return (
      exprHasContinuousVars(arena, arena.getExprLeft(exprId)) ||
      exprHasContinuousVars(arena, arena.getExprRight(exprId))
    );
  }
  if (kind === ExprKind.Negate || kind === ExprKind.Unary) {
    return exprHasContinuousVars(arena, arena.getExprLeft(exprId));
  }
  if (kind === ExprKind.IfElse) {
    return (
      exprHasContinuousVars(arena, arena.getExprData1(exprId)) ||
      exprHasContinuousVars(arena, arena.getExprLeft(exprId)) ||
      exprHasContinuousVars(arena, arena.getExprRight(exprId))
    );
  }
  if (kind === ExprKind.Call) {
    const fnName = arena.interner.resolve(arena.getExprData1(exprId));
    const cleanFn = stripModelicaMathPrefix(fnName);
    if (cleanFn === "pre" || cleanFn === "initial" || cleanFn === "terminal") return false;
    if (cleanFn === "sample" && !isSynchronousSampleCall(arena, exprId)) return true;
    const argc = arena.getExprRight(exprId);
    const firstArg = arena.getExprLeft(exprId);
    for (let a = 0; a < argc; a++) {
      const argId = a === 0 ? firstArg : arena.getExprLeft(exprId + a);
      if (exprHasContinuousVars(arena, argId)) return true;
    }
    return false;
  }
  return false;
}

/**
 * Checks whether an event indicator is a time event `time - T_const` with a constant threshold
 * that lies strictly outside the simulation interval [startTime, stopTime].
 */
export function isInactiveTimeEvent(arena: DAEBuilder, parameters: Map<string, number>, exprId: number): boolean {
  const kind = arena.getExprKind(exprId);
  if (kind !== ExprKind.Binary) return false;
  const op = arena.getExprData1(exprId);
  if (op !== BinOp.Sub) return false;
  const leftId = arena.getExprLeft(exprId);
  const rightId = arena.getExprRight(exprId);
  let timeSide = 0;
  if (arena.getExprKind(leftId) === ExprKind.Name && arena.interner.resolve(arena.getExprData1(leftId)) === "time") {
    timeSide = 1;
  } else if (
    arena.getExprKind(rightId) === ExprKind.Name &&
    arena.interner.resolve(arena.getExprData1(rightId)) === "time"
  ) {
    timeSide = 2;
  }
  if (timeSide === 0) return false;
  const constSideId = timeSide === 1 ? rightId : leftId;
  if (exprHasContinuousVars(arena, constSideId)) return false;

  const constVal = evaluateArenaExpression(arena, constSideId, parameters);
  if (typeof constVal !== "number" || !isFinite(constVal)) return false;

  const startTime = arena.experiment.startTime ?? 0;
  const stopTime = arena.experiment.stopTime ?? 10;
  if (constVal < startTime - 1e-6 || constVal > stopTime + 1e-6) {
    return true;
  }
  return false;
}

export interface CollectedEventIndicator {
  exprId: number;
  direction: -1 | 0 | 1;
  strictOp?: BinOp | undefined;
  inverted?: boolean | undefined;
}

/**
 * Recursively collect continuous zero-crossing indicators from a condition expression.
 *
 * Handles relational expressions (Lt, Lte, Gt, Gte, Eq, Neq) by creating `lhs - rhs`
 * synthetic subtraction expressions with appropriate crossing directions.
 * Converts discontinuous `integer(u)`/`floor(u)`/`ceil(u)` comparisons into smooth threshold
 * crossings (`u - (rhs + 1)`, etc.) so solvers isolate periodic step events cleanly.
 * Decomposes logical expressions (And, Or, Not) and discrete variable chains so that every
 * continuous boundary participating in a compound condition is registered as a zero-crossing indicator.
 */
export function collectArenaEventIndicators(
  arena: DAEBuilder,
  condExprId: number,
  inverted = false,
  discreteDefMap?: Map<number, number>,
  visitedNames?: Set<number>,
): CollectedEventIndicator[] {
  const kind = arena.getExprKind(condExprId);
  if (kind === ExprKind.Call) {
    const fnName = arena.interner.resolve(arena.getExprData1(condExprId));
    const cleanFn = stripModelicaMathPrefix(fnName);
    if (
      cleanFn === "noEvent" ||
      cleanFn === "smooth" ||
      cleanFn === "pre" ||
      cleanFn === "initial" ||
      cleanFn === "terminal"
    ) {
      return [];
    }
    const argc = arena.getExprRight(condExprId);
    const firstArg = arena.getExprLeft(condExprId);
    if (cleanFn === "edge" && argc >= 1) {
      return collectArenaEventIndicators(arena, firstArg, inverted, discreteDefMap, visitedNames);
    }
    if (cleanFn === "change" && argc >= 1) {
      const inner = collectArenaEventIndicators(arena, firstArg, inverted, discreteDefMap, visitedNames);
      for (const item of inner) item.direction = 0;
      return inner;
    }
  }
  if (kind === ExprKind.IfElse) {
    const cId = arena.getExprData1(condExprId);
    const tId = arena.getExprLeft(condExprId);
    const eId = arena.getExprRight(condExprId);
    return [
      ...collectArenaEventIndicators(arena, cId, inverted, discreteDefMap, visitedNames),
      ...collectArenaEventIndicators(arena, tId, inverted, discreteDefMap, visitedNames),
      ...collectArenaEventIndicators(arena, eId, inverted, discreteDefMap, visitedNames),
    ];
  }
  if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(condExprId) as BinOp;
    if (op === BinOp.And || op === BinOp.Or) {
      const lhsId = arena.getExprLeft(condExprId);
      const rhsId = arena.getExprRight(condExprId);
      return [
        ...collectArenaEventIndicators(arena, lhsId, inverted, discreteDefMap, visitedNames),
        ...collectArenaEventIndicators(arena, rhsId, inverted, discreteDefMap, visitedNames),
      ];
    }
    if (
      op === BinOp.Lt ||
      op === BinOp.Lte ||
      op === BinOp.Gt ||
      op === BinOp.Gte ||
      op === BinOp.Eq ||
      op === BinOp.Neq
    ) {
      const lhsId = arena.getExprLeft(condExprId);
      const rhsId = arena.getExprRight(condExprId);

      // Rewrite discontinuous step `integer(u)` / `floor(u)` / `ceil(u)` comparisons into smooth boundaries
      const leftStep = unwrapFloorOrCeil(arena, lhsId);
      const rightStep = unwrapFloorOrCeil(arena, rhsId);
      if ((leftStep && !rightStep) || (!leftStep && rightStep)) {
        const stepInfo = (leftStep ?? rightStep)!;
        const otherId = leftStep ? rhsId : lhsId;
        // Normalize as `step(u) <normOp> other`
        let normOp = op;
        if (rightStep) {
          if (op === BinOp.Lt) normOp = BinOp.Gt;
          else if (op === BinOp.Lte) normOp = BinOp.Gte;
          else if (op === BinOp.Gt) normOp = BinOp.Lt;
          else if (op === BinOp.Gte) normOp = BinOp.Lte;
        }
        if (normOp === BinOp.Lt || normOp === BinOp.Lte || normOp === BinOp.Gt || normOp === BinOp.Gte) {
          let boundId = otherId;
          let effOp: BinOp = normOp;
          if (stepInfo.kind === "floor") {
            if (normOp === BinOp.Gt || normOp === BinOp.Lte) {
              boundId = arena.addBinaryExpr(BinOp.Add, otherId, arena.addRealLiteral(1));
              effOp = normOp === BinOp.Gt ? BinOp.Gte : BinOp.Lt;
            }
          } else {
            // ceil(u) > k <=> u > k; ceil(u) >= k <=> u > k - 1; ceil(u) < k <=> u <= k - 1; ceil(u) <= k <=> u <= k
            if (normOp === BinOp.Gte || normOp === BinOp.Lt) {
              boundId = arena.addBinaryExpr(BinOp.Sub, otherId, arena.addRealLiteral(1));
              effOp = normOp === BinOp.Gte ? BinOp.Gt : BinOp.Lte;
            }
          }
          const smoothExprId = arena.addBinaryExpr(BinOp.Sub, stepInfo.argId, boundId);
          const dir: -1 | 0 | 1 = effOp === BinOp.Lt || effOp === BinOp.Lte ? (inverted ? 1 : -1) : inverted ? -1 : 1;
          return [{ exprId: smoothExprId, direction: dir, strictOp: effOp, inverted }];
        }
      }

      const exprId = arena.addBinaryExpr(BinOp.Sub, lhsId, rhsId);
      let direction: -1 | 0 | 1 = 0;
      if (op === BinOp.Lt || op === BinOp.Lte) {
        direction = inverted ? 1 : -1;
      } else if (op === BinOp.Gt || op === BinOp.Gte) {
        direction = inverted ? -1 : 1;
      }
      return [{ exprId, direction, strictOp: op, inverted }];
    }
  } else if (kind === ExprKind.Unary) {
    const op = arena.getExprData1(condExprId) as UnaryOp;
    if (op === UnaryOp.Not) {
      const argId = arena.getExprLeft(condExprId);
      return collectArenaEventIndicators(arena, argId, !inverted, discreteDefMap, visitedNames);
    }
  }
  if (kind === ExprKind.ArrayCtor) {
    const count = arena.getExprData1(condExprId);
    const redirect = arena.getExprRight(condExprId);
    const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : condExprId;
    const out: CollectedEventIndicator[] = [];
    for (let a = 0; a < count; a++) {
      const elemId = a === 0 ? arena.getExprLeft(condExprId) : arena.getExprLeft(baseId + a);
      out.push(...collectArenaEventIndicators(arena, elemId, inverted, discreteDefMap, visitedNames));
    }
    return out;
  }
  if (kind === ExprKind.Name) {
    if (discreteDefMap) {
      const nameId = arena.getExprData1(condExprId);
      const seen = visitedNames ?? new Set<number>();
      if (!seen.has(nameId)) {
        const rhsExprId = discreteDefMap.get(nameId);
        if (rhsExprId !== undefined) {
          seen.add(nameId);
          const res = collectArenaEventIndicators(arena, rhsExprId, inverted, discreteDefMap, seen);
          seen.delete(nameId);
          return res;
        }
      }
    }
    return [];
  }
  if (kind === ExprKind.IntLiteral || kind === ExprKind.RealLiteral) {
    return [];
  }
  return [{ exprId: condExprId, direction: 0 }];
}

function countAlgoStmtSlots(arena: DAEBuilder, startIdx: number, count: number): number {
  let slots = 0;
  let idx = startIdx;
  for (let k = 0; k < count; k++) {
    const sk = arena.getStmtKind(idx);
    if (sk === StmtKind.For || sk === StmtKind.While) {
      const bCount = sk === StmtKind.For ? arena.getStmtRight(idx) : arena.getStmtLeft(idx);
      const bSlots = countAlgoStmtSlots(arena, idx + 1, bCount);
      slots += 1 + bSlots;
      idx += 1 + bSlots;
    } else if (sk === StmtKind.If || sk === StmtKind.When) {
      const thenSlots = countAlgoStmtSlots(arena, idx + 1, arena.getStmtLeft(idx));
      const branches = arena.getStmtRight(idx);
      let bTotal = 0;
      let bIdx = idx + 1 + thenSlots;
      for (let b = 0; b < branches; b++) {
        const bSlots = countAlgoStmtSlots(arena, bIdx + 1, arena.getStmtLeft(bIdx));
        bTotal += 1 + bSlots;
        bIdx += 1 + bSlots;
      }
      slots += 1 + thenSlots + bTotal;
      idx += 1 + thenSlots + bTotal;
    } else if (sk === StmtKind.ComplexAssignment) {
      const nTargets = Math.max(0, arena.getStmtData1(idx));
      slots += 1 + nTargets;
      idx += 1 + nTargets;
    } else {
      slots += 1;
      idx += 1;
    }
  }
  return slots;
}

function executeStandaloneAlgoRange(
  arena: DAEBuilder,
  startIdx: number,
  slotCount: number,
  valuesByStringId: Float64Array,
  pre: Float64Array,
): void {
  let i = startIdx;
  const endIdx = startIdx + slotCount;
  while (i < endIdx) {
    const sk = arena.getStmtKind(i);
    const data1 = arena.getStmtData1(i);
    const left = arena.getStmtLeft(i);
    const right = arena.getStmtRight(i);
    let nextIdx = i + 1;
    if (sk === StmtKind.When) {
      const thenSlots = countAlgoStmtSlots(arena, i + 1, left);
      let whenActive = getArenaRuntimeState(arena).stmtWhenActive;
      if (!whenActive) {
        whenActive = new Map<number, boolean>();
        getArenaRuntimeState(arena).stmtWhenActive = whenActive;
      }
      const isInit = Boolean(getArenaRuntimeState(arena).isInitialPhase);
      const condNow = evaluateWhenConditionRuntime(arena, data1, valuesByStringId, pre);
      const wasActive = whenActive.get(i) ?? false;
      whenActive.set(i, condNow);
      let executed = false;
      if (condNow && (!isInit ? !wasActive : exprHasInitialCall(arena, data1))) {
        executeStandaloneAlgoRange(arena, i + 1, thenSlots, valuesByStringId, pre);
        executed = true;
      }
      let cursor = i + 1 + thenSlots;
      for (let b = 0; b < right; b++) {
        const bCond = arena.getStmtData1(cursor);
        const bSlots = countAlgoStmtSlots(arena, cursor + 1, arena.getStmtLeft(cursor));
        const bNow = evaluateWhenConditionRuntime(arena, bCond, valuesByStringId, pre);
        const bWas = whenActive.get(cursor) ?? false;
        whenActive.set(cursor, bNow);
        if (!executed && bNow && (!isInit ? !bWas : exprHasInitialCall(arena, bCond))) {
          executeStandaloneAlgoRange(arena, cursor + 1, bSlots, valuesByStringId, pre);
          executed = true;
        }
        cursor += 1 + bSlots;
      }
      nextIdx = cursor;
    } else if (sk === StmtKind.If) {
      const thenSlots = countAlgoStmtSlots(arena, i + 1, left);
      let cursor = i + 1 + thenSlots;
      let executed = false;
      if (evaluateArenaRuntime(arena, data1, valuesByStringId, pre) !== 0) {
        executeStandaloneAlgoRange(arena, i + 1, thenSlots, valuesByStringId, pre);
        executed = true;
      }
      for (let b = 0; b < right; b++) {
        const bKind = arena.getStmtKind(cursor);
        const bCond = arena.getStmtData1(cursor);
        const bSlots = countAlgoStmtSlots(arena, cursor + 1, arena.getStmtLeft(cursor));
        if (!executed && bKind === StmtKind.Block) {
          if (bCond === -1 || evaluateArenaRuntime(arena, bCond, valuesByStringId, pre) !== 0) {
            executeStandaloneAlgoRange(arena, cursor + 1, bSlots, valuesByStringId, pre);
            executed = true;
          }
        }
        cursor += 1 + bSlots;
      }
      nextIdx = cursor;
    } else if (sk === StmtKind.ComplexAssignment) {
      const slots = 1 + Math.max(0, data1);
      executeArenaStatements(arena, i, slots, valuesByStringId);
      nextIdx = i + slots;
    } else if (sk === StmtKind.Assignment) {
      if (
        left >= 0 &&
        arena.getExprKind(left) === ExprKind.ArrayCtor &&
        data1 >= 0 &&
        arena.getExprKind(data1) === ExprKind.Name
      ) {
        const baseName = arena.interner.resolve(arena.getExprData1(data1));
        const count = arena.getExprData1(left);
        const redirect = arena.getExprRight(left);
        const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : left;
        for (let a = 0; a < count; a++) {
          const elemId = a === 0 ? arena.getExprLeft(left) : arena.getExprLeft(baseId + a);
          const v = evaluateArenaRuntime(arena, elemId, valuesByStringId, pre);
          const elemNid = arena.interner.intern(`${baseName}[${a + 1}]`);
          if (elemNid >= 0 && elemNid < valuesByStringId.length) valuesByStringId[elemNid] = v;
        }
      } else if (
        data1 >= 0 &&
        arena.getExprKind(data1) === ExprKind.Name &&
        arena.lookupVariable(arena.getExprData1(data1)) >= 0
      ) {
        valuesByStringId[arena.getExprData1(data1)] = evaluateArenaRuntime(arena, left, valuesByStringId, pre);
      } else {
        executeArenaStatements(arena, i, 1, valuesByStringId);
      }
    } else if (sk === StmtKind.For || sk === StmtKind.While) {
      const bSlots = countAlgoStmtSlots(arena, i + 1, sk === StmtKind.For ? right : left);
      executeArenaStatements(arena, i, 1 + bSlots, valuesByStringId);
      nextIdx = i + 1 + bSlots;
    } else {
      executeArenaStatements(arena, i, 1, valuesByStringId);
    }
    i = nextIdx;
  }
}

export function executeStandaloneAlgoSections(
  arena: DAEBuilder,
  valuesByStringId: Float64Array,
  pre: Float64Array,
): void {
  for (const sec of arena.algorithmSections) {
    if (sec.count > 0) {
      executeStandaloneAlgoRange(arena, sec.start, sec.count, valuesByStringId, pre);
    }
  }
}

/**
 * Checks whether any standalone algorithm section contains a `ComplexAssignment` statement.
 */
export function hasComplexAssignmentInAlgorithmSections(arena: DAEBuilder): boolean {
  for (const sec of arena.algorithmSections) {
    if (sec.count <= 0) continue;
    const end = sec.start + sec.count;
    for (let i = sec.start; i < end; i++) {
      if (arena.getStmtKind(i) === StmtKind.ComplexAssignment) return true;
    }
  }
  return false;
}

/**
 * Restores start values of variables assigned by `ComplexAssignment` target slots
 * (e.g. `TimeTable.last` which has `start = 1` and gets zeroed if unsupported digital runtime ran).
 */
export function restoreComplexAssignmentTargetsStartValues(arena: DAEBuilder, valuesByStringId: Float64Array): void {
  const targetNameIds = new Set<number>();
  for (const sec of arena.algorithmSections) {
    if (sec.count <= 0) continue;
    const end = sec.start + sec.count;
    for (let i = sec.start; i < end; i++) {
      if (arena.getStmtKind(i) === StmtKind.ComplexAssignment) {
        const nTargets = Math.max(0, arena.getStmtData1(i));
        for (let k = 1; k <= nTargets && i + k < end; k++) {
          const tExpr = arena.getStmtData1(i + k);
          if (tExpr >= 0 && arena.getExprKind(tExpr) === ExprKind.Name) {
            targetNameIds.add(arena.getExprData1(tExpr));
          }
        }
        i += nTargets;
      }
    }
  }
  if (targetNameIds.size === 0) return;
  for (let v = 0; v < arena.varCount; v++) {
    const nameId = arena.getVarNameId(v);
    if (targetNameIds.has(nameId)) {
      valuesByStringId[nameId] = arena.getVarStartValue(v);
    }
  }
}

/**
 * Collects all continuous zero-crossing event indicators from `when` conditions,
 * `if` equations, and `if-then-else` expressions (excluding sub-expressions wrapped in `noEvent()`).
 */
export function extractArenaEventIndicators(
  arena: DAEBuilder,
  whenClauses: ArenaWhenClause[],
  parameters: Map<string, number>,
  clockedRuntime?: ArenaClockedRuntime | null,
): ArenaEventIndicator[] {
  const { boolVarNameIds, discreteDefMap } = buildDiscreteDefMap(arena);
  const eventIndicators: ArenaEventIndicator[] = [];

  const registerIndicator = (ind: CollectedEventIndicator, clauseIdx?: number, forceBidirectional = false): void => {
    if (!exprHasContinuousVars(arena, ind.exprId)) return;
    if (isInactiveTimeEvent(arena, parameters, ind.exprId)) return;
    const desiredDir: -1 | 0 | 1 = forceBidirectional ? 0 : ind.direction;

    let existing = eventIndicators.find((e) => {
      if (!areArenaExprsEqual(arena, e.exprId, ind.exprId)) return false;
      if (e.direction === desiredDir) return true;
      // Widen directional indicator to bidirectional when a Boolean/If-equation also depends on it
      if (desiredDir === 0 || e.direction === 0) return true;
      return false;
    });

    if (!existing) {
      existing = { exprId: ind.exprId, prevValue: 0, direction: desiredDir, clauseIndices: [] };
      eventIndicators.push(existing);
      indicatorMetaMap.set(existing, {
        strictOp: ind.strictOp,
        inverted: ind.inverted,
        isBidirectional: desiredDir === 0,
      });
    } else {
      if (desiredDir === 0 && existing.direction !== 0) {
        existing.direction = 0;
      }
      const prevMeta = indicatorMetaMap.get(existing);
      indicatorMetaMap.set(existing, {
        strictOp: prevMeta?.strictOp ?? ind.strictOp,
        inverted: prevMeta?.inverted ?? ind.inverted,
        isBidirectional: (prevMeta?.isBidirectional ?? false) || desiredDir === 0,
      });
    }

    if (clauseIdx !== undefined) {
      const clauseIndices: number[] = existing.clauseIndices ?? (existing.clauseIndices = []);
      if (!clauseIndices.includes(clauseIdx)) {
        clauseIndices.push(clauseIdx);
      }
    }
  };

  for (let cIdx = 0; cIdx < whenClauses.length; cIdx++) {
    const clause = whenClauses[cIdx]!;
    const indicators = collectArenaEventIndicators(arena, clause.conditionExprId, false, discreteDefMap);
    for (const ind of indicators) {
      registerIndicator(ind, cIdx, false);
    }
  }

  const addIfIndicator = (condId: number, forceBidirectional = false): void => {
    if (condId < 0) return;
    for (const ind of collectArenaEventIndicators(arena, condId, false, discreteDefMap)) {
      registerIndicator(ind, undefined, forceBidirectional);
    }
  };

  const scanIfElseExpr = (exprId: number): void => {
    if (exprId < 0) return;
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Call) {
      const fnName = arena.interner.resolve(arena.getExprData1(exprId));
      const cleanFn = stripModelicaMathPrefix(fnName);
      if (cleanFn === "noEvent" || cleanFn === "smooth") return;
      if (cleanFn === "sample" && !isSynchronousSampleCall(arena, exprId)) {
        addIfIndicator(exprId, false);
      }
      const argc = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        scanIfElseExpr(a === 0 ? firstArg : arena.getExprLeft(exprId + a));
      }
      return;
    }
    if (kind === ExprKind.IfElse) {
      addIfIndicator(arena.getExprData1(exprId), false);
      scanIfElseExpr(arena.getExprLeft(exprId));
      scanIfElseExpr(arena.getExprRight(exprId));
      return;
    }
    if (kind === ExprKind.Binary) {
      scanIfElseExpr(arena.getExprLeft(exprId));
      scanIfElseExpr(arena.getExprRight(exprId));
    } else if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
      scanIfElseExpr(arena.getExprLeft(exprId));
    }
  };

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
    const eqKind = arena.getEqKind(eqIdx);
    if (eqKind === EqKind.Simple) {
      const lhsId = arena.getEqLhs(eqIdx);
      const rhsId = arena.getEqRhs(eqIdx);
      scanIfElseExpr(lhsId);
      scanIfElseExpr(rhsId);
      if (arena.getExprKind(lhsId) === ExprKind.Name && boolVarNameIds.has(arena.getExprData1(lhsId))) {
        addIfIndicator(rhsId, true);
      }
    } else if (eqKind === EqKind.If) {
      const scanIfBranch = (node: unknown): void => {
        if (!node || typeof node !== "object") return;
        const n = node as {
          kind?: number | undefined;
          conditionExprId?: number | undefined;
          lhsExprId?: number | undefined;
          thenEquations?: unknown[] | undefined;
          elseIfClauses?: { conditionExprId?: number | undefined; bodyEquations?: unknown[] | undefined }[] | undefined;
          elseEquations?: unknown[] | undefined;
          branches?: { conditionExprId?: number | undefined }[] | undefined;
        };
        const condId =
          typeof n.conditionExprId === "number" && n.conditionExprId >= 0
            ? n.conditionExprId
            : n.kind === EqKind.If && typeof n.lhsExprId === "number" && n.lhsExprId >= 0
              ? n.lhsExprId
              : -1;
        if (condId >= 0) {
          addIfIndicator(condId, true);
        }
        if (n.elseIfClauses) {
          for (const ec of n.elseIfClauses) {
            if (typeof ec.conditionExprId === "number" && ec.conditionExprId >= 0) {
              addIfIndicator(ec.conditionExprId, true);
            }
            if (ec.bodyEquations) {
              for (const sub of ec.bodyEquations) scanIfBranch(sub);
            }
          }
        }
        if (n.thenEquations) {
          for (const sub of n.thenEquations) scanIfBranch(sub);
        }
        if (n.elseEquations) {
          for (const sub of n.elseEquations) scanIfBranch(sub);
        }
        if (n.branches) {
          for (const branch of n.branches) {
            if (typeof branch.conditionExprId === "number" && branch.conditionExprId >= 0) {
              addIfIndicator(branch.conditionExprId, true);
            }
          }
        }
      };
      scanIfBranch(arena.getIfEquationMeta?.(eqIdx));
    }
  }
  if (clockedRuntime?.hasClocks) {
    for (const p of clockedRuntime.eventClockPartitions) {
      if (p.condExprId !== undefined) {
        addIfIndicator(p.condExprId, false);
      }
    }
  } else if (arena.algorithmSections.length > 0) {
    const scanAlgoWhenStmts = (startIdx: number, slotCount: number): void => {
      let i = startIdx;
      const endIdx = startIdx + slotCount;
      while (i < endIdx) {
        const sk = arena.getStmtKind(i);
        const data1 = arena.getStmtData1(i);
        const left = arena.getStmtLeft(i);
        const right = arena.getStmtRight(i);
        if (sk === StmtKind.For || sk === StmtKind.While) {
          const bSlots = countAlgoStmtSlots(arena, i + 1, sk === StmtKind.For ? right : left);
          scanAlgoWhenStmts(i + 1, bSlots);
          i += 1 + bSlots;
        } else if (sk === StmtKind.If || sk === StmtKind.When) {
          if (sk === StmtKind.When && data1 >= 0) {
            addIfIndicator(data1, false);
          }
          const thenSlots = countAlgoStmtSlots(arena, i + 1, left);
          scanAlgoWhenStmts(i + 1, thenSlots);
          let bIdx = i + 1 + thenSlots;
          for (let b = 0; b < right; b++) {
            if (sk === StmtKind.When) {
              const bCond = arena.getStmtData1(bIdx);
              if (bCond >= 0) addIfIndicator(bCond, false);
            }
            const bSlots = countAlgoStmtSlots(arena, bIdx + 1, arena.getStmtLeft(bIdx));
            scanAlgoWhenStmts(bIdx + 1, bSlots);
            bIdx += 1 + bSlots;
          }
          i = bIdx;
        } else if (sk === StmtKind.ComplexAssignment) {
          i += 1 + Math.max(0, data1);
        } else {
          i += 1;
        }
      }
    };
    for (const sec of arena.algorithmSections) {
      if (sec.count > 0) scanAlgoWhenStmts(sec.start, sec.count);
    }
  }
  return eventIndicators;
}

// ─────────────────────────────────────────────────────────────────────────
// State Machine Extraction & Execution (Modelica 3.3 §17)
//
// Transition semantics:
//   immediate=true  → fires at the CURRENT event instant when condition becomes true
//   immediate=false → fires at the NEXT event instant after condition was true (deferred)
//
// synchronize=true → transition only fires when ALL sub-state machines
//                    of the source state have reached a final state
// ─────────────────────────────────────────────────────────────────────────

/**
 * Initializes runtime state-machine hierarchies from the Modelica 3.3
 * synchronous state machines registered in the DAE arena.
 */
export function extractArenaStateMachines(arena: DAEBuilder): ArenaStateMachineRuntime[] {
  const runtimes: ArenaStateMachineRuntime[] = [];
  for (const sm of arena.stateMachines) {
    runtimes.push(buildStateMachineRuntime(sm));
  }
  return runtimes;
}

/** Recursively build a runtime for a state machine and any nested sub-state machines. */
export function buildStateMachineRuntime(sm: ArenaStateMachine): ArenaStateMachineRuntime {
  const stateOrdinals = new Map<string, number>();
  for (let i = 0; i < sm.states.length; i++) {
    const state = sm.states[i];
    if (state) stateOrdinals.set(state.name, i);
  }

  // Recursively build children for each state that has sub-state machines
  const children: ArenaStateMachineRuntime[] = [];
  for (const state of sm.states) {
    if (state.stateMachines) {
      for (const childSm of state.stateMachines) {
        children.push(buildStateMachineRuntime(childSm));
      }
    }
  }

  return {
    def: sm,
    activeState: sm.initialState,
    previousState: sm.initialState,
    ticksInState: 0,
    timeInState: 0,
    deferredConditions: new Array(sm.transitions.length).fill(false),
    stateOrdinals,
    children,
  };
}

/**
 * Executes one tick of all top-level synchronous state machine runtimes.
 * Returns the updated `prevStateMachineTime`.
 */
export function executeArenaStateMachines(
  arena: DAEBuilder,
  stateMachineRuntimes: ArenaStateMachineRuntime[],
  valuesByStringId: Float64Array,
  preValuesByStringId: Float64Array,
  prevStateMachineTime: number,
): number {
  if (stateMachineRuntimes.length === 0) return prevStateMachineTime;
  const timeId = arena.interner.intern("time");
  const t = valuesByStringId[timeId] ?? 0;
  const dt = prevStateMachineTime >= 0 ? Math.max(0, t - prevStateMachineTime) : 0;

  for (const rt of stateMachineRuntimes) {
    executeSingleStateMachine(arena, rt, valuesByStringId, preValuesByStringId, dt);
  }
  return t;
}

/**
 * Evaluates priority-ordered transitions, active-state equations, nested sub-automata,
 * and Modelica 3.3 state machine intrinsics (`activeState`, `ticksInState`, `timeInState`, `previousState`)
 * for a single state machine runtime.
 */
function executeSingleStateMachine(
  arena: DAEBuilder,
  rt: ArenaStateMachineRuntime,
  valuesByStringId: Float64Array,
  preValuesByStringId: Float64Array,
  dt: number,
): void {
  // ── Phase 1: Evaluate transitions from the current active state (priority-ordered) ──
  let transitioned = false;
  for (let ti = 0; ti < rt.def.transitions.length; ti++) {
    const tr = rt.def.transitions[ti];
    if (!tr) continue;
    if (tr.fromState !== rt.activeState) continue;

    const condVal = evaluateArenaRuntime(arena, tr.conditionExprId, valuesByStringId, preValuesByStringId);
    const condTrue = condVal !== 0;

    // Synchronize guard: if synchronize=true, only fire when all child state
    // machines in the current state have reached a final state (no outgoing transitions)
    if (condTrue && tr.synchronize && rt.children.length > 0) {
      const allFinal = rt.children.every((child) => {
        // A child SM is in a "final" state when no transitions can fire from its active state
        return !child.def.transitions.some((ct) => ct.fromState === child.activeState);
      });
      if (!allFinal) continue; // Not ready — skip this transition
    }

    let shouldFire: boolean;
    if (tr.immediate) {
      // Immediate: fires at the current event instant
      shouldFire = condTrue;
    } else {
      // Deferred: fires only if the condition was true at the *previous* event instant
      shouldFire = rt.deferredConditions[ti] ?? false;
    }

    // Update deferred condition tracking for next iteration
    rt.deferredConditions[ti] = condTrue;

    if (shouldFire) {
      // Transition fires
      rt.previousState = rt.activeState;
      rt.activeState = tr.toState;
      rt.ticksInState = 0;
      rt.timeInState = 0;

      // Apply reset: initialize variables of the destination state
      if (tr.reset) {
        const destState = rt.def.states.find((s) => s.name === tr.toState);
        if (destState) {
          for (const v of destState.variables) {
            valuesByStringId[v.nameId] = v.startValue;
          }
          // Also reset child state machines within the destination state
          if (destState.stateMachines) {
            for (const childSm of destState.stateMachines) {
              const childRt = rt.children.find((c) => c.def.name === childSm.name);
              if (childRt) {
                childRt.activeState = childSm.initialState;
                childRt.previousState = childSm.initialState;
                childRt.ticksInState = 0;
                childRt.timeInState = 0;
                childRt.deferredConditions.fill(false);
              }
            }
          }
        }
      }

      transitioned = true;
      break; // Only one transition per tick (highest priority wins)
    }
  }

  if (!transitioned) {
    rt.ticksInState++;
    rt.timeInState += dt;
  }

  // ── Phase 2: Activate equations for the current state ──
  const activeStateDef = rt.def.states.find((s) => s.name === rt.activeState);
  if (activeStateDef) {
    for (const eq of activeStateDef.equations) {
      const val = evaluateArenaRuntime(arena, eq.exprId, valuesByStringId, preValuesByStringId);
      if (eq.isDerivative) {
        // For derivative equations: write to der(varName)
        const varName = arena.interner.resolve(eq.targetNameId);
        const derNameId = arena.interner.intern(`der(${varName})`);
        valuesByStringId[derNameId] = isFinite(val) ? val : 0;
      } else {
        valuesByStringId[eq.targetNameId] = isFinite(val) ? val : 0;
      }
    }
  }

  // ── Phase 3: Recursively execute child state machines of the active state ──
  if (activeStateDef?.stateMachines) {
    for (const childSm of activeStateDef.stateMachines) {
      const childRt = rt.children.find((c) => c.def.name === childSm.name);
      if (childRt) {
        executeSingleStateMachine(arena, childRt, valuesByStringId, preValuesByStringId, dt);
      }
    }
  }

  // ── Phase 4: Expose state machine intrinsics ──
  // activeState(sm) → ordinal of current active state (0-indexed)
  const activeStateIntrinsicId = arena.interner.intern(`$activeState(${rt.def.name})`);
  valuesByStringId[activeStateIntrinsicId] = rt.stateOrdinals.get(rt.activeState) ?? 0;

  // ticksInState(sm) → integer tick count
  const ticksIntrinsicId = arena.interner.intern(`$ticksInState(${rt.def.name})`);
  valuesByStringId[ticksIntrinsicId] = rt.ticksInState;

  // timeInState(sm) → real-valued time spent in current state
  const timeInStateId = arena.interner.intern(`$timeInState(${rt.def.name})`);
  valuesByStringId[timeInStateId] = rt.timeInState;

  // previousState(sm) → ordinal of previously active state
  const prevStateId = arena.interner.intern(`$previousState(${rt.def.name})`);
  valuesByStringId[prevStateId] = rt.stateOrdinals.get(rt.previousState) ?? 0;

  // Per-state boolean activeState(stateName) and scoped counters
  for (const state of rt.def.states) {
    const isAct = state.name === rt.activeState ? 1 : 0;
    valuesByStringId[arena.interner.intern(`$activeState(${state.name})`)] = isAct;
    valuesByStringId[arena.interner.intern(`$ticksInState(${state.name})`)] = isAct ? rt.ticksInState : 0;
    valuesByStringId[arena.interner.intern(`$timeInState(${state.name})`)] = isAct ? rt.timeInState : 0;
    if (rt.def.name) {
      valuesByStringId[arena.interner.intern(`$activeState(${rt.def.name}.${state.name})`)] = isAct;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// When-Clause Event Handling & Zero-Crossing Bridges
// ─────────────────────────────────────────────────────────────────────────

const sampleDefMapCache = new WeakMap<DAEBuilder, { eqCount: number; varCount: number; map: Map<number, number> }>();

function getCachedDiscreteDefMap(arena: DAEBuilder): Map<number, number> {
  const cached = sampleDefMapCache.get(arena);
  if (cached && cached.eqCount === arena.eqCount && cached.varCount === arena.varCount) {
    return cached.map;
  }
  const { discreteDefMap } = buildDiscreteDefMap(arena);
  sampleDefMapCache.set(arena, { eqCount: arena.eqCount, varCount: arena.varCount, map: discreteDefMap });
  return discreteDefMap;
}

/** Checks whether an expression tree (following discrete variable aliases) contains a non-clocked `sample(...)` call. */
export function exprHasSampleCall(
  arena: DAEBuilder,
  exprId: number,
  discreteDefMap?: Map<number, number>,
  visitedNames?: Set<number>,
): boolean {
  if (exprId < 0) return false;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Name) {
    const nameId = arena.getExprData1(exprId);
    const defMap = discreteDefMap ?? getCachedDiscreteDefMap(arena);
    const rhsId = defMap.get(nameId);
    if (rhsId !== undefined) {
      const seen = visitedNames ?? new Set<number>();
      if (seen.has(nameId)) return false;
      seen.add(nameId);
      const res = exprHasSampleCall(arena, rhsId, defMap, seen);
      seen.delete(nameId);
      return res;
    }
    return false;
  }
  if (k === ExprKind.Call) {
    const fn = arena.interner.resolve(arena.getExprData1(exprId));
    if (fn === "sample" && !isSynchronousSampleCall(arena, exprId)) return true;
    const argc = arena.getExprRight(exprId);
    const first = arena.getExprLeft(exprId);
    for (let a = 0; a < argc; a++) {
      if (exprHasSampleCall(arena, a === 0 ? first : arena.getExprLeft(exprId + a), discreteDefMap, visitedNames)) {
        return true;
      }
    }
    return false;
  }
  if (k === ExprKind.Binary) {
    return (
      exprHasSampleCall(arena, arena.getExprLeft(exprId), discreteDefMap, visitedNames) ||
      exprHasSampleCall(arena, arena.getExprRight(exprId), discreteDefMap, visitedNames)
    );
  }
  if (k === ExprKind.Unary || k === ExprKind.Negate) {
    return exprHasSampleCall(arena, arena.getExprLeft(exprId), discreteDefMap, visitedNames);
  }
  if (k === ExprKind.IfElse) {
    return (
      exprHasSampleCall(arena, arena.getExprData1(exprId), discreteDefMap, visitedNames) ||
      exprHasSampleCall(arena, arena.getExprLeft(exprId), discreteDefMap, visitedNames) ||
      exprHasSampleCall(arena, arena.getExprRight(exprId), discreteDefMap, visitedNames)
    );
  }
  return false;
}

function exprHasInitialCall(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0) return false;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Call) {
    const fnName = stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(exprId)));
    if (fnName === "initial") return true;
    const argc = arena.getExprRight(exprId);
    const firstArg = arena.getExprLeft(exprId);
    for (let a = 0; a < argc; a++) {
      if (exprHasInitialCall(arena, a === 0 ? firstArg : arena.getExprLeft(exprId + a))) return true;
    }
    return false;
  }
  if (k === ExprKind.ArrayCtor) {
    const count = arena.getExprData1(exprId);
    const redirect = arena.getExprRight(exprId);
    const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : exprId;
    for (let a = 0; a < count; a++) {
      if (exprHasInitialCall(arena, a === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(baseId + a))) return true;
    }
    return false;
  }
  if (k === ExprKind.Binary) {
    return (
      exprHasInitialCall(arena, arena.getExprLeft(exprId)) || exprHasInitialCall(arena, arena.getExprRight(exprId))
    );
  }
  if (k === ExprKind.Unary || k === ExprKind.Negate) {
    return exprHasInitialCall(arena, arena.getExprLeft(exprId));
  }
  if (k === ExprKind.IfElse) {
    return (
      exprHasInitialCall(arena, arena.getExprData1(exprId)) ||
      exprHasInitialCall(arena, arena.getExprLeft(exprId)) ||
      exprHasInitialCall(arena, arena.getExprRight(exprId))
    );
  }
  return false;
}

function ensurePreBuffer(host: ArenaHybridEventsHost, valuesByStringId: Float64Array): Float64Array {
  registerPreBufferMirror(host);
  const minNeeded = Math.max(valuesByStringId.length, host.arena?.interner?.size ?? 0, 1);
  if (!host.preValuesByStringId || host.preValuesByStringId.length < minNeeded) {
    const next = new Float64Array(minNeeded);
    if (host.preValuesByStringId) {
      next.set(host.preValuesByStringId);
    }
    host.preValuesByStringId = next;
    registerPreBufferMirror(host, next);
  }
  return host.preValuesByStringId;
}

function writePreBuffer(pre: Float64Array, valuesByStringId: Float64Array, host?: ArenaHybridEventsHost): void {
  if (pre.length >= valuesByStringId.length) {
    pre.set(valuesByStringId);
  } else {
    pre.set(valuesByStringId.subarray(0, pre.length));
  }
  if (host) syncPreBufferMirrors(host);
}

/**
 * Runs bounded fixed-point discrete event iteration at simulation initialization (`t = startTime`)
 * with `initial() = true`, settling `pre()` equations (e.g. `PartialFriction` modes) and
 * `when initial()` clauses before leaving the initialization phase.
 */
export function runInitialArenaEventIteration(
  host: ArenaHybridEventsHost,
  valuesByStringId: Float64Array,
  setInitialPhase: (active: boolean) => void,
): void {
  const pre = ensurePreBuffer(host, valuesByStringId);
  host.digitalRuntime?.populateTables(valuesByStringId);
  writePreBuffer(pre, valuesByStringId, host);
  const discreteVarIds = collectDiscreteEventVarIds(host.arena);
  const runStandaloneAlgo =
    !host.digitalRuntime && !host.clockedRuntime?.hasClocks && host.arena.algorithmSections.length > 0;
  const skipRedundantDigitalAlgo =
    runStandaloneAlgo &&
    (host.stateMachineRuntimes?.length ?? 0) === 0 &&
    hasComplexAssignmentInAlgorithmSections(host.arena);

  setHostSampleSuppressed(host, false);
  setInitialPhase(true);
  try {
    for (const clause of host.whenClauses) {
      clause.wasActive = false;
    }
    for (let iter = 0; iter < 20; iter++) {
      evaluateArenaBlocks(host, valuesByStringId);
      if (runStandaloneAlgo) {
        executeStandaloneAlgoSections(host.arena, valuesByStringId, pre);
      }
      host.evaluateDerivativeEquations(valuesByStringId);
      if (!skipRedundantDigitalAlgo) {
        host.executeStateMachines(valuesByStringId);
      }

      let anyInitWhenFired = false;
      const firedGroups = new Set<number>();
      for (const clause of host.whenClauses) {
        if (!exprHasInitialCall(host.arena, clause.conditionExprId)) continue;
        const groupId = clause.groupId;
        if (groupId !== undefined && firedGroups.has(groupId)) continue;
        const condVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
        if (condVal !== 0 && !clause.wasActive) {
          anyInitWhenFired = true;
          if (groupId !== undefined) firedGroups.add(groupId);
          for (const action of clause.actions) {
            if (action.targetNameId < 0) continue;
            const val = evaluateArenaRuntime(host.arena, action.exprId, valuesByStringId, pre);
            valuesByStringId[action.targetNameId] = val;
          }
          clause.wasActive = true;
        }
      }
      if (anyInitWhenFired) {
        evaluateArenaBlocks(host, valuesByStringId);
        if (runStandaloneAlgo) {
          executeStandaloneAlgoSections(host.arena, valuesByStringId, pre);
        }
        host.evaluateDerivativeEquations(valuesByStringId);
      }

      const discreteChanged = anyDiscreteVarChanged(valuesByStringId, pre, discreteVarIds);
      writePreBuffer(pre, valuesByStringId, host);
      if (!anyInitWhenFired && !discreteChanged) {
        break;
      }
      host.bumpDiscreteEventEpoch();
    }
  } finally {
    setInitialPhase(false);
    setHostSampleSuppressed(host, true);
  }

  // Re-evaluate once with `initial() = false` so variables containing `initial()` terms
  // (e.g. `startForward` / `startBackward` in PartialFriction) settle to their post-init values
  // while retaining initialized `pre()` modes before snapshot capture.
  evaluateArenaBlocks(host, valuesByStringId);
  if (runStandaloneAlgo) {
    executeStandaloneAlgoSections(host.arena, valuesByStringId, pre);
    evaluateArenaBlocks(host, valuesByStringId);
  }
  host.evaluateDerivativeEquations(valuesByStringId);
  writePreBuffer(pre, valuesByStringId, host);

  for (const clause of host.whenClauses) {
    const condVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
    clause.wasActive = condVal !== 0;
  }

  // If the model contains synchronous clocked partitions, run the initial t = startTime
  // clock initialization & tick so start-time snapshot guards (`installStartTimeSnapshotGuard`)
  // capture consistent post-tick-0 discrete/pre values rather than stale pre-init guesses.
  if (host.clockedRuntime?.hasClocks) {
    const execBlocks = (host as { executionBlocks?: ArenaExecutionBlock[] }).executionBlocks;
    if (execBlocks) host.clockedRuntime.registerExecutionBlocks(execBlocks);
    const timeId = host.arena.interner.intern("time");
    const startTime = timeId >= 0 && timeId < valuesByStringId.length ? (valuesByStringId[timeId] ?? 0) : 0;
    host.clockedRuntime.initialize(valuesByStringId, pre, startTime);
    evaluateArenaBlocks(host, valuesByStringId);
    solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
    host.evaluateDerivativeEquations(valuesByStringId);
    writePreBuffer(pre, valuesByStringId, host);
    for (const clause of host.whenClauses) {
      const condVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
      clause.wasActive = condVal !== 0;
    }
    host.clockedRuntime.executeAtStart(startTime, valuesByStringId, pre, {
      evaluateBlocks: (env) => {
        evaluateArenaBlocks(host, env);
        solveDiscretePreLoopEqs(host.arena, env, pre);
      },
      evaluateDerivativeEquations: (env) => host.evaluateDerivativeEquations(env),
      processWhenClauses: () => processArenaWhenClauses(host, valuesByStringId),
      bumpDiscreteEventEpoch: () => host.bumpDiscreteEventEpoch(),
    });
    writePreBuffer(pre, valuesByStringId, host);
    for (const clause of host.whenClauses) {
      const condVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
      clause.wasActive = condVal !== 0;
    }
  }

  if (host.digitalRuntime) {
    const timeId = host.arena.interner.intern("time");
    const startTime = timeId >= 0 && timeId < valuesByStringId.length ? (valuesByStringId[timeId] ?? 0) : 0;
    host.digitalRuntime.initialize(startTime, valuesByStringId, pre);
    evaluateArenaBlocks(host, valuesByStringId);
    solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
    host.evaluateDerivativeEquations(valuesByStringId);
    writePreBuffer(pre, valuesByStringId, host);
    for (const clause of host.whenClauses) {
      const condVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
      clause.wasActive = condVal !== 0;
    }
    for (let dIter = 0; dIter < 12; dIter++) {
      const snapBefore = new Float64Array(valuesByStringId);
      const dChanged = host.digitalRuntime.stepAtEventTime(startTime, valuesByStringId, pre, {
        evaluateBlocks: (env) => evaluateArenaBlocks(host, env),
        processWhenClauses: () => processArenaWhenClauses(host, valuesByStringId),
        bumpDiscreteEventEpoch: () => host.bumpDiscreteEventEpoch(),
      });
      evaluateArenaBlocks(host, valuesByStringId);
      const changed = anyDiscreteVarChanged(valuesByStringId, snapBefore, discreteVarIds);
      writePreBuffer(pre, valuesByStringId, host);
      if (!dChanged && !changed) break;
    }
  }
}

/**
 * Processes discrete `when` and `elsewhen` clauses using rising-edge detection
 * (`isActive && !clause.wasActive`) with bounded fixed-point event iteration.
 */
export function processArenaWhenClauses(host: ArenaHybridEventsHost, valuesByStringId: Float64Array): void {
  const discreteVarIds = collectDiscreteEventVarIds(host.arena);
  const pre = ensurePreBuffer(host, valuesByStringId);
  const hasWhen = host.whenClauses.length > 0;
  if (!hasWhen && discreteVarIds.length === 0) return;

  let totalChanged = false;
  const firedGroups = new Set<number>();
  const discreteDefMap = hasWhen ? getCachedDiscreteDefMap(host.arena) : undefined;
  const firedSampleClauses = new Set<ArenaWhenClause>();
  for (let iter = 0; iter < 15; iter++) {
    let anyFired = false;
    if (hasWhen) {
      for (const clause of host.whenClauses) {
        const groupId = clause.groupId;
        const condVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
        const isActive = condVal !== 0;

        if (groupId !== undefined && firedGroups.has(groupId)) {
          clause.wasActive = isActive;
          continue;
        }

        // Rising edge detection
        if (isActive && !clause.wasActive) {
          anyFired = true;
          totalChanged = true;
          if (groupId !== undefined) firedGroups.add(groupId);
          for (const action of clause.actions) {
            if (action.targetNameId < 0) continue;
            const val = evaluateArenaRuntime(host.arena, action.exprId, valuesByStringId, pre);
            valuesByStringId[action.targetNameId] = val;
          }
          if (exprHasSampleCall(host.arena, clause.conditionExprId, discreteDefMap)) {
            firedSampleClauses.add(clause);
          }
          const postCondVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
          clause.wasActive = postCondVal !== 0;
        } else {
          clause.wasActive = isActive;
        }
      }
    }
    if (anyFired) {
      host.bumpDiscreteEventEpoch();
      evaluateArenaBlocks(host, valuesByStringId);
      solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
    }
    const discreteChanged = anyDiscreteVarChanged(valuesByStringId, pre, discreteVarIds);
    if (!anyFired && !discreteChanged) break;
    totalChanged = true;
    writePreBuffer(pre, valuesByStringId, host);
    if (!anyFired) {
      host.bumpDiscreteEventEpoch();
      evaluateArenaBlocks(host, valuesByStringId);
      solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
    }
  }
  for (const clause of firedSampleClauses) {
    clause.wasActive = false;
  }
  if (totalChanged) {
    writePreBuffer(pre, valuesByStringId, host);
  }
}

/**
 * Constructs scalar zero-crossing indicator callbacks $g_i(t, y)$ for all extracted
 * relational and `sample(start, interval)` event indicators with relation hysteresis
 * side-biasing so boundary zeros at `t0` or after crossings do not chatter or miss edges.
 */
interface HostEnvSyncCache {
  t: number;
  y: Float64Array;
  gen: number;
}

const hostEnvSyncCacheMap = new WeakMap<ArenaHybridEventsHost, HostEnvSyncCache>();

function getHostEnvSyncCache(host: ArenaHybridEventsHost, n: number): HostEnvSyncCache {
  let cache = hostEnvSyncCacheMap.get(host);
  if (!cache || cache.y.length !== n) {
    cache = { t: NaN, y: new Float64Array(n), gen: -1 };
    cache.y.fill(NaN);
    hostEnvSyncCacheMap.set(host, cache);
  }
  return cache;
}

/** Records that `host`'s `valuesByStringId` is currently synced to continuous state `(t, y)` at the current `getBlockEvalCount()`. */
export function markArenaEnvEvaluated(host: ArenaHybridEventsHost, t: number, y: ArrayLike<number>): void {
  const n = y.length;
  const cache = getHostEnvSyncCache(host, n);
  cache.t = t;
  cache.gen = host.getBlockEvalCount();
  for (let i = 0; i < n; i++) {
    cache.y[i] = y[i] ?? 0;
  }
}

export function isArenaEnvSynced(host: ArenaHybridEventsHost, t: number, y: ArrayLike<number>): boolean {
  const cache = hostEnvSyncCacheMap.get(host);
  if (!cache || cache.y.length !== y.length) return false;
  if (t !== cache.t || cache.gen !== host.getBlockEvalCount()) return false;
  for (let i = 0; i < y.length; i++) {
    if ((y[i] ?? 0) !== cache.y[i]) return false;
  }
  return true;
}

/** Clears the cached `(t, y)` evaluation state when resetting adaptive solver attempts. */
export function invalidateArenaEnvSyncCache(host: ArenaHybridEventsHost): void {
  const cache = hostEnvSyncCacheMap.get(host);
  if (cache) {
    cache.t = NaN;
    cache.gen = -1;
    cache.y.fill(NaN);
  }
}

interface HalfPeriodModParts {
  condExprId: number;
  inElseBranch: boolean;
  argExprId: number;
  periodExprId: number;
  halfExprId: number;
  negated: boolean;
}

function matchHalfPeriodModExpr(
  arena: DAEBuilder,
  exprId: number,
): Omit<HalfPeriodModParts, "condExprId" | "inElseBranch"> | null {
  if (exprId < 0 || arena.getExprKind(exprId) !== ExprKind.Binary) return null;
  if (arena.getExprData1(exprId) !== BinOp.Sub) return null;
  const l = arena.getExprLeft(exprId);
  const r = arena.getExprRight(exprId);
  const isModCall = (id: number): boolean =>
    id >= 0 &&
    arena.getExprKind(id) === ExprKind.Call &&
    stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(id))) === "mod" &&
    arena.getExprRight(id) >= 2;
  if (isModCall(l)) {
    return {
      argExprId: arena.getExprLeft(l),
      periodExprId: arena.getExprLeft(l + 1),
      halfExprId: r,
      negated: false,
    };
  }
  if (isModCall(r)) {
    return {
      argExprId: arena.getExprLeft(r),
      periodExprId: arena.getExprLeft(r + 1),
      halfExprId: l,
      negated: true,
    };
  }
  return null;
}

function extractHalfPeriodModParts(arena: DAEBuilder, exprId: number): HalfPeriodModParts | null {
  const direct = matchHalfPeriodModExpr(arena, exprId);
  if (direct) {
    return { ...direct, condExprId: -1, inElseBranch: false };
  }
  if (exprId >= 0 && arena.getExprKind(exprId) === ExprKind.IfElse) {
    const condExprId = arena.getExprData1(exprId);
    const thenMatch = matchHalfPeriodModExpr(arena, arena.getExprLeft(exprId));
    if (thenMatch) {
      return { ...thenMatch, condExprId, inElseBranch: false };
    }
    const elseMatch = matchHalfPeriodModExpr(arena, arena.getExprRight(exprId));
    if (elseMatch) {
      return { ...elseMatch, condExprId, inElseBranch: true };
    }
  }
  return null;
}

export function buildArenaEventFunctions(
  host: ArenaHybridEventsHost,
  valuesByStringId: Float64Array,
  stateStringIds: number[],
  timeId: number,
): ((t: number, y: number[]) => number)[] {
  const hasScheduledClocks =
    Boolean(host.clockedRuntime?.hasClocks) &&
    (host.clockedRuntime!.partitions.some((p) => p.scheduleKind === "periodic") ||
      Boolean(host.clockedRuntime!.hasTimeTables));
  const hasDigitalScheduled = Boolean(host.digitalRuntime?.hasDigitalEvents);
  if (host.eventIndicators.length === 0 && !hasScheduledClocks && !hasDigitalScheduled) return [];
  const n = stateStringIds.length;
  const syncCache = getHostEnvSyncCache(host, n);
  syncCache.t = NaN;
  syncCache.gen = -1;
  syncCache.y.fill(NaN);

  const latchedSigns = new Int8Array(host.eventIndicators.length);
  hostLatchedSignsMap.set(host, latchedSigns);
  const pendingCrossDir = new Int8Array(host.eventIndicators.length);
  hostPendingCrossDirMap.set(host, pendingCrossDir);

  const syncEnv = (t: number, y: number[]): void => {
    let same = t === syncCache.t && syncCache.gen === host.getBlockEvalCount();
    if (same) {
      for (let i = 0; i < n; i++) {
        if ((y[i] ?? 0) !== syncCache.y[i]) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      syncCache.t = t;
      valuesByStringId[timeId] = t;
      for (let i = 0; i < n; i++) {
        const v = y[i] ?? 0;
        syncCache.y[i] = v;
        valuesByStringId[stateStringIds[i] ?? -1] = v;
      }
      evaluateArenaBlocks(host, valuesByStringId);
      host.evaluateDerivativeEquations(valuesByStringId);
      syncCache.gen = host.getBlockEvalCount();
    }
  };

  host.sampleNextTimeByIdx.clear();
  const fns = host.eventIndicators.map((ei, eiIdx) => {
    const kind = host.arena.getExprKind(ei.exprId);
    const isSampleCall =
      kind === ExprKind.Call &&
      host.arena.interner.resolve(host.arena.getExprData1(ei.exprId)) === "sample" &&
      host.arena.getExprRight(ei.exprId) >= 2;
    const sampleStartExprId = isSampleCall ? host.arena.getExprLeft(ei.exprId) : -1;
    const sampleIntervalExprId = isSampleCall ? host.arena.getExprLeft(ei.exprId + 1) : -1;
    const meta = indicatorMetaMap.get(ei);
    const halfPeriodMod = isSampleCall ? null : extractHalfPeriodModParts(host.arena, ei.exprId);

    return (t: number, y: number[]): number => {
      syncEnv(t, y);
      if (isSampleCall) {
        const start = evaluateArenaRuntime(host.arena, sampleStartExprId, valuesByStringId);
        const interval = evaluateArenaRuntime(host.arena, sampleIntervalExprId, valuesByStringId);
        if (interval <= 0) return -1;
        let nextSample = host.sampleNextTimeByIdx.get(eiIdx);
        if (nextSample === undefined) {
          if (t < start - 1e-9) {
            nextSample = start;
          } else if (Math.abs(t - start) <= 1e-9) {
            nextSample = start + interval;
          } else {
            nextSample = start + Math.ceil((t - start - 1e-9) / interval) * interval;
          }
          host.sampleNextTimeByIdx.set(eiIdx, nextSample);
        }
        const sampleVal = t - nextSample;
        if (sampleVal >= 0) pendingCrossDir[eiIdx] = 1;
        return sampleVal;
      }
      let raw: number;
      let usedSmoothMod = false;
      if (halfPeriodMod) {
        const branchActive =
          halfPeriodMod.condExprId < 0 ||
          (evaluateArenaRuntime(host.arena, halfPeriodMod.condExprId, valuesByStringId, host.preValuesByStringId) !==
            0) !==
            halfPeriodMod.inElseBranch;
        if (branchActive) {
          const periodVal = evaluateArenaRuntime(
            host.arena,
            halfPeriodMod.periodExprId,
            valuesByStringId,
            host.preValuesByStringId,
          );
          const halfVal = evaluateArenaRuntime(
            host.arena,
            halfPeriodMod.halfExprId,
            valuesByStringId,
            host.preValuesByStringId,
          );
          if (periodVal > 0 && Math.abs(halfVal - 0.5 * periodVal) <= 1e-6 * periodVal) {
            const argVal = evaluateArenaRuntime(
              host.arena,
              halfPeriodMod.argExprId,
              valuesByStringId,
              host.preValuesByStringId,
            );
            raw = (halfPeriodMod.negated ? 1 : -1) * Math.sin((2 * Math.PI * argVal) / periodVal);
            usedSmoothMod = true;
          } else {
            raw = NaN;
          }
        } else {
          raw = NaN;
        }
      } else {
        raw = NaN;
      }
      if (!usedSmoothMod) {
        raw = evaluateArenaRuntime(host.arena, ei.exprId, valuesByStringId, host.preValuesByStringId);
      }
      if (!Number.isFinite(raw)) return raw;
      let sign = latchedSigns[eiIdx] ?? 0;
      if (sign === 0) {
        if (Math.abs(raw) > 1e-8) {
          sign = raw > 0 ? 1 : -1;
        } else {
          sign = signForRelationAtBoundary(raw, meta?.strictOp);
        }
        latchedSigns[eiIdx] = sign;
      }
      const val = raw + sign * HYSTERESIS_EPS;
      if ((sign > 0 && val <= 0) || (sign < 0 && val >= 0)) {
        pendingCrossDir[eiIdx] = val > 0 ? 1 : val < 0 ? -1 : (-sign as 1 | -1);
      }
      return val;
    };
  });
  if (hasScheduledClocks) {
    const clocked = host.clockedRuntime!;
    fns.push((t: number, _y: number[]): number => clocked.evalScheduledClockIndicator(t));
  }
  if (hasDigitalScheduled && host.digitalRuntime) {
    const digital = host.digitalRuntime;
    fns.push((t: number, _y: number[]): number => digital.evalScheduledIndicator(t));
  }
  return fns;
}

/**
 * Constructs the event-handling callback invoked by adaptive solvers when a zero-crossing
 * root is located, executing state machines, `when`-clause `reinit`/assignment actions,
 * bounded `pre()` fixed-point event iteration, and hysteresis latch updates.
 */
interface IndicatorRelRef {
  eiIdx: number;
  leftId: number;
  rightId: number;
}

interface CrossingBoolRule {
  lhsNameId: number;
  rhsExprId: number;
  eiIndices: number[];
}

function exprUsesPre(arena: DAEBuilder, exprId: number, visited = new Set<number>()): boolean {
  if (exprId < 0 || visited.has(exprId)) return false;
  visited.add(exprId);
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Pre) return true;
  if (k === ExprKind.Call) {
    const fn = stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(exprId)));
    if (fn === "pre") return true;
    const argc = arena.getExprRight(exprId);
    const first = arena.getExprLeft(exprId);
    for (let a = 0; a < argc; a++) {
      if (exprUsesPre(arena, a === 0 ? first : arena.getExprLeft(exprId + a), visited)) return true;
    }
    return false;
  }
  if (k === ExprKind.Binary) {
    return (
      exprUsesPre(arena, arena.getExprLeft(exprId), visited) || exprUsesPre(arena, arena.getExprRight(exprId), visited)
    );
  }
  if (k === ExprKind.Unary || k === ExprKind.Negate) {
    return exprUsesPre(arena, arena.getExprLeft(exprId), visited);
  }
  if (k === ExprKind.IfElse) {
    return (
      exprUsesPre(arena, arena.getExprData1(exprId), visited) ||
      exprUsesPre(arena, arena.getExprLeft(exprId), visited) ||
      exprUsesPre(arena, arena.getExprRight(exprId), visited)
    );
  }
  return false;
}

function collectIndicatorRelRefs(arena: DAEBuilder, indicators: ArenaEventIndicator[]): IndicatorRelRef[] {
  const refs: IndicatorRelRef[] = [];
  for (let i = 0; i < indicators.length; i++) {
    const ei = indicators[i]!;
    if (arena.getExprKind(ei.exprId) === ExprKind.Binary && arena.getExprData1(ei.exprId) === BinOp.Sub) {
      refs.push({
        eiIdx: i,
        leftId: arena.getExprLeft(ei.exprId),
        rightId: arena.getExprRight(ei.exprId),
      });
    }
  }
  return refs;
}

function buildCrossingBoolPlan(
  arena: DAEBuilder,
  boolVarNameIds: Set<number>,
  discreteDefMap: Map<number, number>,
  relRefs: IndicatorRelRef[],
): {
  directRules: CrossingBoolRule[];
  downstreamRules: Array<{ lhsNameId: number; rhsExprId: number; deps: number[] }>;
} {
  if (relRefs.length === 0 || boolVarNameIds.size === 0) {
    return { directRules: [], downstreamRules: [] };
  }
  const directRules: CrossingBoolRule[] = [];
  const directSet = new Set<number>();
  const nonPreCandidates: Array<{ lhsNameId: number; rhsExprId: number; deps: number[] }> = [];

  const scanExpr = (exprId: number, eiOut: Set<number>, depsOut: Set<number>, seen = new Set<number>()): void => {
    if (exprId < 0 || seen.has(exprId)) return;
    seen.add(exprId);
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Name) {
      depsOut.add(arena.getExprData1(exprId));
      return;
    }
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(exprId) as BinOp;
      const lhs = arena.getExprLeft(exprId);
      const rhs = arena.getExprRight(exprId);
      if (op === BinOp.Lt || op === BinOp.Lte || op === BinOp.Gt || op === BinOp.Gte) {
        for (const r of relRefs) {
          if (
            (areArenaExprsEqual(arena, lhs, r.leftId) && areArenaExprsEqual(arena, rhs, r.rightId)) ||
            (areArenaExprsEqual(arena, lhs, r.rightId) && areArenaExprsEqual(arena, rhs, r.leftId))
          ) {
            eiOut.add(r.eiIdx);
          }
        }
      }
      scanExpr(lhs, eiOut, depsOut, seen);
      scanExpr(rhs, eiOut, depsOut, seen);
      return;
    }
    if (k === ExprKind.Unary || k === ExprKind.Negate) {
      scanExpr(arena.getExprLeft(exprId), eiOut, depsOut, seen);
    } else if (k === ExprKind.IfElse) {
      scanExpr(arena.getExprData1(exprId), eiOut, depsOut, seen);
      scanExpr(arena.getExprLeft(exprId), eiOut, depsOut, seen);
      scanExpr(arena.getExprRight(exprId), eiOut, depsOut, seen);
    } else if (k === ExprKind.Call) {
      const fn = stripModelicaMathPrefix(arena.interner.resolve(arena.getExprData1(exprId)));
      if (fn === "pre") return;
      const argc = arena.getExprRight(exprId);
      const first = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        scanExpr(a === 0 ? first : arena.getExprLeft(exprId + a), eiOut, depsOut, seen);
      }
    }
  };

  for (const nameId of boolVarNameIds) {
    const rhsId = discreteDefMap.get(nameId);
    if (rhsId === undefined) continue;
    const eiOut = new Set<number>();
    const depsOut = new Set<number>();
    scanExpr(rhsId, eiOut, depsOut);
    if (eiOut.size > 0) {
      directRules.push({ lhsNameId: nameId, rhsExprId: rhsId, eiIndices: Array.from(eiOut) });
      directSet.add(nameId);
    } else if (!exprUsesPre(arena, rhsId) && depsOut.size > 0) {
      nonPreCandidates.push({ lhsNameId: nameId, rhsExprId: rhsId, deps: Array.from(depsOut) });
    }
  }

  const tracked = new Set<number>(directSet);
  const downstreamRules: Array<{ lhsNameId: number; rhsExprId: number; deps: number[] }> = [];
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of nonPreCandidates) {
      if (tracked.has(c.lhsNameId)) continue;
      if (c.deps.some((d) => tracked.has(d))) {
        tracked.add(c.lhsNameId);
        downstreamRules.push(c);
        grew = true;
      }
    }
  }
  return { directRules, downstreamRules };
}

export function buildArenaEventCallback(
  host: ArenaHybridEventsHost,
  valuesByStringId: Float64Array,
  stateStringIds: number[],
  timeId: number,
  onEventCompleted?: (t: number) => void,
): (t: number, y: number[], eventIdx: number, dir: 1 | -1) => number[] {
  const n = stateStringIds.length;
  const stateIdSet = new Set<number>(stateStringIds);
  const discreteVarIds = collectDiscreteEventVarIds(host.arena);
  const { boolVarNameIds, discreteDefMap } = buildDiscreteDefMap(host.arena);
  const relRefs = collectIndicatorRelRefs(host.arena, host.eventIndicators);
  const crossingBoolPlan = buildCrossingBoolPlan(host.arena, boolVarNameIds, discreteDefMap, relRefs);

  return (t: number, y: number[], eventIdx: number, dir: 1 | -1): number[] => {
    const pre = ensurePreBuffer(host, valuesByStringId);
    const pendingCrossDir = hostPendingCrossDirMap.get(host);
    const latchedSigns = hostLatchedSignsMap.get(host);
    const entryPreDirect = new Float64Array(crossingBoolPlan.directRules.length);
    for (let i = 0; i < crossingBoolPlan.directRules.length; i++) {
      const lid = crossingBoolPlan.directRules[i]!.lhsNameId;
      entryPreDirect[i] = lid >= 0 && lid < pre.length ? pre[lid]! : 0;
    }

    // Write state at event time and restore pre-event values for discrete variables so
    // initial `pre(...)` references during event iteration see pre-event values rather
    // than intermediate integrator trial values.
    valuesByStringId[timeId] = t;
    for (let i = 0; i < n; i++) {
      valuesByStringId[stateStringIds[i] ?? -1] = y[i] ?? 0;
    }
    let discreteRestored = false;
    for (let i = 0; i < discreteVarIds.length; i++) {
      const dId = discreteVarIds[i]!;
      if (dId >= 0 && dId < valuesByStringId.length && dId < pre.length && !stateIdSet.has(dId)) {
        const pv = pre[dId]!;
        if (valuesByStringId[dId] !== pv) {
          valuesByStringId[dId] = pv;
          discreteRestored = true;
        }
      }
    }

    // Evaluate continuous blocks once at (t, y) to detect any simultaneous event crossings
    // whose root sits within 1e-5 of tEvent (and will be latched past zero by the solver).
    if (discreteRestored || !isArenaEnvSynced(host, t, y)) {
      evaluateArenaBlocks(host, valuesByStringId);
    }
    const simultaneousDirs = new Int8Array(host.eventIndicators.length);
    for (let eiIdx = 0; eiIdx < host.eventIndicators.length; eiIdx++) {
      if (eiIdx === eventIdx) {
        simultaneousDirs[eiIdx] = dir;
        continue;
      }
      const pDir = pendingCrossDir?.[eiIdx] ?? 0;
      if (pDir === 0) continue;
      const ei = host.eventIndicators[eiIdx]!;
      if (
        host.arena.getExprKind(ei.exprId) === ExprKind.Call &&
        host.arena.interner.resolve(host.arena.getExprData1(ei.exprId)) === "sample"
      ) {
        const nextSample = host.sampleNextTimeByIdx.get(eiIdx);
        if (nextSample !== undefined && Math.abs(t - nextSample) < 1e-6) {
          simultaneousDirs[eiIdx] = pDir;
        }
        continue;
      }
      const rawSim = evaluateArenaRuntime(host.arena, ei.exprId, valuesByStringId, pre);
      if (Number.isFinite(rawSim) && Math.abs(rawSim) < 1e-5) {
        simultaneousDirs[eiIdx] = pDir;
      }
    }

    // Discrete event limit handling:
    // Resolve relational atomic conditions at the zero-crossing boundary (|lhs - rhs| <= 1e-7,
    // or <= 1e-5 when matching an actively crossing indicator) using the crossing direction,
    // including `integer`/`floor`/`ceil` and discrete aliases.
    const triggeredClauseSet = new Set<number>();
    let hasTriggeredContinuousWhen = false;
    const triggeredEi =
      eventIdx >= 0 && eventIdx < host.eventIndicators.length ? host.eventIndicators[eventIdx] : undefined;
    for (let eiIdx = 0; eiIdx < host.eventIndicators.length; eiIdx++) {
      if ((simultaneousDirs[eiIdx] ?? 0) === 0) continue;
      const cIndices = host.eventIndicators[eiIdx]?.clauseIndices;
      if (cIndices && cIndices.length > 0) {
        hasTriggeredContinuousWhen = true;
        for (const cIdx of cIndices) {
          triggeredClauseSet.add(cIdx);
        }
      }
    }

    const resolveActiveRelDir = (leftExprId: number, rightExprId: number): { matched: boolean; crossDir: 1 | -1 } => {
      for (const r of relRefs) {
        const sDir = simultaneousDirs[r.eiIdx] ?? 0;
        if (sDir === 0) continue;
        if (
          areArenaExprsEqual(host.arena, leftExprId, r.leftId) &&
          areArenaExprsEqual(host.arena, rightExprId, r.rightId)
        ) {
          return { matched: true, crossDir: sDir as 1 | -1 };
        }
        if (
          areArenaExprsEqual(host.arena, leftExprId, r.rightId) &&
          areArenaExprsEqual(host.arena, rightExprId, r.leftId)
        ) {
          return { matched: true, crossDir: -sDir as 1 | -1 };
        }
      }
      return { matched: false, crossDir: dir };
    };

    const evalExprWithActiveCrossings = (exprId: number, seenNames?: Set<number>): number => {
      if (exprId < 0) return 0;
      const kind = host.arena.getExprKind(exprId);
      if (kind === ExprKind.Unary) {
        const op = host.arena.getExprData1(exprId) as UnaryOp;
        if (op === UnaryOp.Not) {
          return evalExprWithActiveCrossings(host.arena.getExprLeft(exprId), seenNames) === 0 ? 1 : 0;
        }
      }
      if (kind === ExprKind.IfElse) {
        const c = evalExprWithActiveCrossings(host.arena.getExprData1(exprId), seenNames);
        return evalExprWithActiveCrossings(
          c !== 0 ? host.arena.getExprLeft(exprId) : host.arena.getExprRight(exprId),
          seenNames,
        );
      }
      if (kind === ExprKind.Binary) {
        const op = host.arena.getExprData1(exprId) as BinOp;
        if (op === BinOp.And) {
          return evalExprWithActiveCrossings(host.arena.getExprLeft(exprId), seenNames) !== 0 &&
            evalExprWithActiveCrossings(host.arena.getExprRight(exprId), seenNames) !== 0
            ? 1
            : 0;
        }
        if (op === BinOp.Or) {
          return evalExprWithActiveCrossings(host.arena.getExprLeft(exprId), seenNames) !== 0 ||
            evalExprWithActiveCrossings(host.arena.getExprRight(exprId), seenNames) !== 0
            ? 1
            : 0;
        }
        if (
          op === BinOp.Lt ||
          op === BinOp.Lte ||
          op === BinOp.Gt ||
          op === BinOp.Gte ||
          op === BinOp.Eq ||
          op === BinOp.Neq
        ) {
          const leftExprId = host.arena.getExprLeft(exprId);
          const rightExprId = host.arena.getExprRight(exprId);
          const lhsVal = evaluateArenaRuntime(host.arena, leftExprId, valuesByStringId, pre);
          const rhsVal = evaluateArenaRuntime(host.arena, rightExprId, valuesByStringId, pre);
          const diff = lhsVal - rhsVal;
          const relMatch = resolveActiveRelDir(leftExprId, rightExprId);
          const boundTol = relMatch.matched ? 1e-5 : 1e-7;
          if (Math.abs(diff) <= boundTol) {
            const effDiff = relMatch.crossDir < 0 ? -1e-10 : 1e-10;
            if (op === BinOp.Lt || op === BinOp.Lte) return effDiff < 0 ? 1 : 0;
            if (op === BinOp.Gt || op === BinOp.Gte) return effDiff > 0 ? 1 : 0;
            if (op === BinOp.Eq) return 1;
            if (op === BinOp.Neq) return 0;
          }
          return evaluateArenaRuntime(host.arena, exprId, valuesByStringId, pre) !== 0 ? 1 : 0;
        }
      }
      return evaluateArenaRuntime(host.arena, exprId, valuesByStringId, pre);
    };

    const applyCrossingBoolOverrides = (): void => {
      if (crossingBoolPlan.directRules.length === 0) return;
      const overridden = new Set<number>();
      for (const rule of crossingBoolPlan.directRules) {
        if (!rule.eiIndices.some((idx) => (simultaneousDirs[idx] ?? 0) !== 0)) continue;
        const nextVal = evalExprWithActiveCrossings(rule.rhsExprId) !== 0 ? 1 : 0;
        if (valuesByStringId[rule.lhsNameId] !== nextVal) {
          valuesByStringId[rule.lhsNameId] = nextVal;
          overridden.add(rule.lhsNameId);
        }
      }
      if (overridden.size === 0 || crossingBoolPlan.downstreamRules.length === 0) return;
      for (let sweep = 0; sweep < 4; sweep++) {
        let progressed = false;
        for (const ds of crossingBoolPlan.downstreamRules) {
          if (!ds.deps.some((d) => overridden.has(d))) continue;
          const nextVal = evaluateArenaRuntime(host.arena, ds.rhsExprId, valuesByStringId, pre) !== 0 ? 1 : 0;
          if (valuesByStringId[ds.lhsNameId] !== nextVal || !overridden.has(ds.lhsNameId)) {
            if (valuesByStringId[ds.lhsNameId] !== nextVal) {
              valuesByStringId[ds.lhsNameId] = nextVal;
              progressed = true;
            }
            overridden.add(ds.lhsNameId);
          }
        }
        if (!progressed) break;
      }
    };

    const evalConditionAtEventRoot = (condExprId: number, seenNames?: Set<number>): number => {
      if (condExprId < 0) return 0;
      const kind = host.arena.getExprKind(condExprId);
      if (kind === ExprKind.Unary) {
        const op = host.arena.getExprData1(condExprId) as UnaryOp;
        if (op === UnaryOp.Not) {
          return evalConditionAtEventRoot(host.arena.getExprLeft(condExprId), seenNames) === 0 ? 1 : 0;
        }
      }
      if (kind === ExprKind.Name) {
        const curVal = evaluateArenaRuntime(host.arena, condExprId, valuesByStringId, pre);
        if (curVal !== 0) return 1;
        const nameId = host.arena.getExprData1(condExprId);
        const seen = seenNames ?? new Set<number>();
        if (!seen.has(nameId)) {
          const rhsExprId = discreteDefMap.get(nameId);
          if (rhsExprId !== undefined) {
            seen.add(nameId);
            const resolved = evalConditionAtEventRoot(rhsExprId, seen);
            seen.delete(nameId);
            return resolved;
          }
        }
        return 0;
      }
      if (kind === ExprKind.Binary) {
        const op = host.arena.getExprData1(condExprId) as BinOp;
        if (op === BinOp.And) {
          return evalConditionAtEventRoot(host.arena.getExprLeft(condExprId), seenNames) !== 0 &&
            evalConditionAtEventRoot(host.arena.getExprRight(condExprId), seenNames) !== 0
            ? 1
            : 0;
        }
        if (op === BinOp.Or) {
          return evalConditionAtEventRoot(host.arena.getExprLeft(condExprId), seenNames) !== 0 ||
            evalConditionAtEventRoot(host.arena.getExprRight(condExprId), seenNames) !== 0
            ? 1
            : 0;
        }
        if (
          op === BinOp.Lt ||
          op === BinOp.Lte ||
          op === BinOp.Gt ||
          op === BinOp.Gte ||
          op === BinOp.Eq ||
          op === BinOp.Neq
        ) {
          const leftExprId = host.arena.getExprLeft(condExprId);
          const rightExprId = host.arena.getExprRight(condExprId);
          const leftStep = unwrapFloorOrCeil(host.arena, leftExprId);
          const rightStep = unwrapFloorOrCeil(host.arena, rightExprId);
          if ((leftStep && !rightStep) || (!leftStep && rightStep)) {
            const stepInfo = (leftStep ?? rightStep)!;
            const otherId = leftStep ? rightExprId : leftExprId;
            let normOp = op;
            if (rightStep) {
              if (op === BinOp.Lt) normOp = BinOp.Gt;
              else if (op === BinOp.Lte) normOp = BinOp.Gte;
              else if (op === BinOp.Gt) normOp = BinOp.Lt;
              else if (op === BinOp.Gte) normOp = BinOp.Lte;
            }
            const uVal = evaluateArenaRuntime(host.arena, stepInfo.argId, valuesByStringId, pre);
            const kVal = evaluateArenaRuntime(host.arena, otherId, valuesByStringId, pre);
            let boundary = kVal;
            if (stepInfo.kind === "floor" && (normOp === BinOp.Gt || normOp === BinOp.Lte)) {
              boundary = kVal + 1;
            } else if (stepInfo.kind === "ceil" && (normOp === BinOp.Gte || normOp === BinOp.Lt)) {
              boundary = kVal - 1;
            }
            if (Math.abs(uVal - boundary) <= 1e-7) {
              const effDiff = dir < 0 ? -1e-10 : 1e-10;
              if (normOp === BinOp.Lt || normOp === BinOp.Lte) return effDiff < 0 ? 1 : 0;
              if (normOp === BinOp.Gt || normOp === BinOp.Gte) return effDiff > 0 ? 1 : 0;
            }
          }
          const lhsVal = evaluateArenaRuntime(host.arena, leftExprId, valuesByStringId, pre);
          const rhsVal = evaluateArenaRuntime(host.arena, rightExprId, valuesByStringId, pre);
          const diff = lhsVal - rhsVal;
          const relMatch = resolveActiveRelDir(leftExprId, rightExprId);
          const boundTol = relMatch.matched ? 1e-5 : 1e-7;
          if (Math.abs(diff) <= boundTol) {
            const effDiff = relMatch.crossDir < 0 ? -1e-10 : 1e-10;
            if (op === BinOp.Lt || op === BinOp.Lte) return effDiff < 0 ? 1 : 0;
            if (op === BinOp.Gt || op === BinOp.Gte) return effDiff > 0 ? 1 : 0;
            if (op === BinOp.Eq) return 1;
            if (op === BinOp.Neq) return 0;
          }
          return evaluateArenaRuntime(host.arena, condExprId, valuesByStringId, pre) !== 0 ? 1 : 0;
        }
      }
      if (kind === ExprKind.Call) {
        const fnName = stripModelicaMathPrefix(host.arena.interner.resolve(host.arena.getExprData1(condExprId)));
        if (fnName === "sample") {
          if (triggeredEi && areArenaExprsEqual(host.arena, condExprId, triggeredEi.exprId)) {
            return 1;
          }
          for (let eiIdx = 0; eiIdx < host.eventIndicators.length; eiIdx++) {
            if ((simultaneousDirs[eiIdx] ?? 0) !== 0) {
              const sEi = host.eventIndicators[eiIdx]!;
              if (areArenaExprsEqual(host.arena, condExprId, sEi.exprId)) return 1;
            }
          }
          if (host.arena.getExprRight(condExprId) >= 2) {
            const sStart = evaluateArenaRuntime(host.arena, host.arena.getExprLeft(condExprId), valuesByStringId);
            const sInt = evaluateArenaRuntime(host.arena, host.arena.getExprLeft(condExprId + 1), valuesByStringId);
            if (sInt > 0 && t >= sStart - 1e-7) {
              const k = Math.round((t - sStart) / sInt);
              if (k >= 0 && Math.abs(t - (sStart + k * sInt)) <= 1e-6) {
                return 1;
              }
            }
          }
        }
      }
      return evaluateArenaRuntime(host.arena, condExprId, valuesByStringId, pre) !== 0 ? 1 : 0;
    };

    // Reset wasActive flags for sample()-based clauses and one-directional when-clause
    // indicators (direction !== 0), which only invoke eventCb on the activating crossing
    // (false -> true) and never on the deactivating crossing (true -> false).
    // Bidirectional continuous relational when-clauses (direction === 0, e.g. Timer triggers)
    // stay latched if already active.
    for (const cIdx of triggeredClauseSet) {
      const clause = host.whenClauses[cIdx];
      if (!clause) continue;
      if (exprHasSampleCall(host.arena, clause.conditionExprId, discreteDefMap)) {
        clause.wasActive = false;
        continue;
      }
      const hasMatchingDirectionalCrossing = host.eventIndicators.some(
        (ei, eiIdx) =>
          ei.direction !== 0 && simultaneousDirs[eiIdx] === ei.direction && Boolean(ei.clauseIndices?.includes(cIdx)),
      );
      if (hasMatchingDirectionalCrossing) {
        clause.wasActive = false;
      }
    }

    const modifiedByWhen = new Set<number>();
    let firstWhenPass = true;
    const runContinuousWhenClauses = (): boolean => {
      let totalWhenFired = false;
      const firedGroups = new Set<number>();
      for (let iter = 0; iter < 10; iter++) {
        if (iter > 0) {
          writePreBuffer(pre, valuesByStringId, host);
        }
        let anyFired = false;
        for (let cIdx = 0; cIdx < host.whenClauses.length; cIdx++) {
          const clause = host.whenClauses[cIdx]!;
          const groupId = clause.groupId;
          let condVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
          if (firstWhenPass && iter === 0 && condVal === 0 && triggeredClauseSet.has(cIdx)) {
            condVal = evalConditionAtEventRoot(clause.conditionExprId);
          }
          const isActive = condVal !== 0;

          if (groupId !== undefined && firedGroups.has(groupId)) {
            clause.wasActive = isActive;
            continue;
          }

          if (isActive && !clause.wasActive) {
            anyFired = true;
            totalWhenFired = true;
            if (groupId !== undefined) firedGroups.add(groupId);
            for (const action of clause.actions) {
              if (action.targetNameId < 0) continue;
              const val = evaluateArenaRuntime(host.arena, action.exprId, valuesByStringId, pre);
              valuesByStringId[action.targetNameId] = val;
              modifiedByWhen.add(action.targetNameId);
            }
            let postCondVal = evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre);
            if (
              firstWhenPass &&
              iter === 0 &&
              postCondVal === 0 &&
              triggeredClauseSet.has(cIdx) &&
              !clause.actions.some((a) => a.type === "reinit")
            ) {
              postCondVal = evalConditionAtEventRoot(clause.conditionExprId);
            }
            clause.wasActive = postCondVal !== 0;
          } else {
            clause.wasActive = isActive;
          }
        }
        if (!anyFired) break;
        host.bumpDiscreteEventEpoch();
        evaluateArenaBlocks(host, valuesByStringId);
        applyCrossingBoolOverrides();
        solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
      }
      firstWhenPass = false;
      return totalWhenFired;
    };

    // Bounded fixed-point event iteration across continuous blocks, state machines,
    // when clauses, and pre() discrete variables before resuming time integration.
    const hasTriggeredSample = simultaneousDirs.some((d, idx) => {
      if (d === 0) return false;
      const ei = host.eventIndicators[idx];
      return (
        ei !== undefined &&
        host.arena.getExprKind(ei.exprId) === ExprKind.Call &&
        host.arena.interner.resolve(host.arena.getExprData1(ei.exprId)) === "sample"
      );
    });
    const runStandaloneAlgo =
      !host.digitalRuntime && !host.clockedRuntime?.hasClocks && host.arena.algorithmSections.length > 0;
    const skipRedundantDigitalAlgo =
      runStandaloneAlgo &&
      (host.stateMachineRuntimes?.length ?? 0) === 0 &&
      hasComplexAssignmentInAlgorithmSections(host.arena);
    const isClockedOnly =
      Boolean(host.clockedRuntime?.hasClocks) &&
      host.clockedRuntime!.eventClockPartitions.length === 0 &&
      host.whenClauses.length === 0 &&
      host.stateMachineRuntimes.length === 0 &&
      !host.digitalRuntime &&
      !runStandaloneAlgo &&
      crossingBoolPlan.directRules.length === 0 &&
      !hasTriggeredSample;
    let didClockedFastBreak = false;
    if (hasTriggeredSample) {
      setHostSampleSuppressed(host, false);
    }
    try {
      for (let evIter = 0; evIter < 20; evIter++) {
        if (evIter > 0 || hasTriggeredSample) {
          evaluateArenaBlocks(host, valuesByStringId);
        }
        applyCrossingBoolOverrides();
        solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
        if (runStandaloneAlgo) {
          executeStandaloneAlgoSections(host.arena, valuesByStringId, pre);
        }
        host.evaluateDerivativeEquations(valuesByStringId);
        if (!skipRedundantDigitalAlgo) {
          host.executeStateMachines(valuesByStringId);
        }
        if (evIter === 0 && (host.stateMachineRuntimes?.length ?? 0) > 0) {
          host.bumpDiscreteEventEpoch();
        }

        let anyWhenFired = false;
        if (evIter === 0 && host.clockedRuntime?.hasClocks) {
          const hasPendingContinuousWhen =
            hasTriggeredContinuousWhen ||
            host.whenClauses.some(
              (c) => !c.wasActive && evaluateArenaRuntime(host.arena, c.conditionExprId, valuesByStringId, pre) !== 0,
            );
          if (hasPendingContinuousWhen) {
            if (runContinuousWhenClauses()) anyWhenFired = true;
            evaluateArenaBlocks(host, valuesByStringId);
            applyCrossingBoolOverrides();
            solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
            host.evaluateDerivativeEquations(valuesByStringId);
          }
          const triggeredIndicatorExprId =
            !hasTriggeredContinuousWhen && eventIdx >= 0 ? (host.eventIndicators[eventIdx]?.exprId ?? -1) : -1;
          const simultaneousTriggers: { exprId: number; dir: 1 | -1 }[] = [];
          for (let eiIdx = 0; eiIdx < simultaneousDirs.length; eiIdx++) {
            if (eiIdx === eventIdx) continue;
            const sDir = simultaneousDirs[eiIdx] ?? 0;
            if (sDir === 0) continue;
            const sExprId = host.eventIndicators[eiIdx]?.exprId ?? -1;
            if (sExprId >= 0) {
              simultaneousTriggers.push({ exprId: sExprId, dir: sDir as 1 | -1 });
            }
          }
          host.clockedRuntime.stepAtEventTime(
            t,
            valuesByStringId,
            host.preValuesByStringId,
            {
              evaluateBlocks: (env) => {
                evaluateArenaBlocks(host, env);
                if (env === valuesByStringId) applyCrossingBoolOverrides();
                solveDiscretePreLoopEqs(host.arena, env, host.preValuesByStringId ?? pre);
              },
              evaluateDerivativeEquations: (env) => host.evaluateDerivativeEquations(env),
              processWhenClauses: () => runContinuousWhenClauses(),
              bumpDiscreteEventEpoch: () => host.bumpDiscreteEventEpoch(),
            },
            hasTriggeredContinuousWhen ? -1 : eventIdx,
            dir,
            true,
            triggeredIndicatorExprId,
            simultaneousTriggers.length > 0 ? simultaneousTriggers : undefined,
          );
        } else {
          anyWhenFired = runContinuousWhenClauses();
        }

        if (anyWhenFired || runStandaloneAlgo) {
          evaluateArenaBlocks(host, valuesByStringId);
          applyCrossingBoolOverrides();
          solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
          if (runStandaloneAlgo) {
            executeStandaloneAlgoSections(host.arena, valuesByStringId, pre);
          }
          host.evaluateDerivativeEquations(valuesByStringId);
        }

        let digitalChanged = false;
        if (host.digitalRuntime) {
          digitalChanged = host.digitalRuntime.stepAtEventTime(t, valuesByStringId, pre, {
            evaluateBlocks: (env) => {
              evaluateArenaBlocks(host, env);
              if (env === valuesByStringId) applyCrossingBoolOverrides();
            },
            processWhenClauses: () => {
              runContinuousWhenClauses();
            },
            bumpDiscreteEventEpoch: () => host.bumpDiscreteEventEpoch(),
          });
        }

        const discreteChanged = anyDiscreteVarChanged(valuesByStringId, pre, discreteVarIds);
        writePreBuffer(pre, valuesByStringId, host);
        if (evIter === 0 && isClockedOnly) {
          didClockedFastBreak = true;
          break;
        }
        if (!anyWhenFired && !discreteChanged && !digitalChanged) {
          break;
        }
        host.bumpDiscreteEventEpoch();
      }
    } finally {
      setHostSampleSuppressed(host, true);
    }

    host.stepFmuSubsystemsIfAny(valuesByStringId, t, 0);

    // Read back state: only overwrite continuous states that were explicitly modified by when-actions;
    // restore unmodified states to their exact event-time values `y[i]`.
    const yAfter = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const sid = stateStringIds[i] ?? -1;
      if (sid >= 0 && modifiedByWhen.has(sid)) {
        yAfter[i] = valuesByStringId[sid] ?? 0;
      } else {
        yAfter[i] = y[i] ?? 0;
        if (sid >= 0) valuesByStringId[sid] = yAfter[i]!;
      }
    }

    // Restore pre-event values for untriggered non-pre relational booleans so transient mid-iteration
    // values do not poison `guardSubEpsBooleanRelations` when simultaneous resets settle to 0 == 0.
    for (let i = 0; i < crossingBoolPlan.directRules.length; i++) {
      const rule = crossingBoolPlan.directRules[i]!;
      if (rule.eiIndices.some((idx) => (simultaneousDirs[idx] ?? 0) !== 0)) continue;
      const lid = rule.lhsNameId;
      if (lid >= 0 && lid < pre.length && !exprUsesPre(host.arena, rule.rhsExprId)) {
        pre[lid] = entryPreDirect[i]!;
      }
    }

    if (!didClockedFastBreak) {
      evaluateArenaBlocks(host, valuesByStringId);
      applyCrossingBoolOverrides();
      solveDiscretePreLoopEqs(host.arena, valuesByStringId, pre);
      host.evaluateDerivativeEquations(valuesByStringId);
      writePreBuffer(pre, valuesByStringId, host);
    }

    // Update hysteresis latches so all triggered/simultaneous indicators sit firmly on their post-crossing
    // side (or reflect discrete resets such as `SawTooth` / `reinit`) without chattering.
    for (let eiIdx = 0; eiIdx < host.eventIndicators.length; eiIdx++) {
      const ei = host.eventIndicators[eiIdx]!;
      const crossDir = simultaneousDirs[eiIdx] ?? 0;
      if (
        host.arena.getExprKind(ei.exprId) === ExprKind.Call &&
        host.arena.interner.resolve(host.arena.getExprData1(ei.exprId)) === "sample" &&
        host.arena.getExprRight(ei.exprId) >= 2
      ) {
        const start = evaluateArenaRuntime(host.arena, host.arena.getExprLeft(ei.exprId), valuesByStringId);
        const interval = evaluateArenaRuntime(host.arena, host.arena.getExprLeft(ei.exprId + 1), valuesByStringId);
        if (interval > 0) {
          const curNext = host.sampleNextTimeByIdx.get(eiIdx);
          if (crossDir !== 0 || (curNext !== undefined && t >= curNext - 1e-6)) {
            let allowAdvance = crossDir !== 0 || curNext === undefined || t >= curNext - 1e-9;
            if (!allowAdvance && ei.clauseIndices && ei.clauseIndices.length > 0) {
              allowAdvance = ei.clauseIndices.some((ci) => {
                const clause = host.whenClauses[ci];
                if (!clause) return false;
                if (clause.wasActive) return true;
                return evaluateArenaRuntime(host.arena, clause.conditionExprId, valuesByStringId, pre) !== 0;
              });
            }
            if (allowAdvance) {
              const nextSample = start + (Math.floor((t - start + 1e-6) / interval) + 1) * interval;
              host.sampleNextTimeByIdx.set(eiIdx, nextSample);
            }
          }
        }
        continue;
      }
      if (latchedSigns && eiIdx < latchedSigns.length) {
        const rawAfter = evaluateArenaRuntime(host.arena, ei.exprId, valuesByStringId, pre);
        if (Number.isFinite(rawAfter)) {
          if (crossDir !== 0) {
            const crossesPastHyst = crossDir > 0 ? rawAfter + HYSTERESIS_EPS > 0 : rawAfter - HYSTERESIS_EPS < 0;
            latchedSigns[eiIdx] = crossesPastHyst ? (crossDir as 1 | -1) : rawAfter > 0 ? 1 : -1;
          } else if (Math.abs(rawAfter) > 1e-6) {
            latchedSigns[eiIdx] = rawAfter > 0 ? 1 : -1;
          } else {
            const strictOp = indicatorMetaMap.get(ei)?.strictOp;
            if (strictOp === BinOp.Lt || strictOp === BinOp.Lte || strictOp === BinOp.Gt || strictOp === BinOp.Gte) {
              latchedSigns[eiIdx] = signForRelationAtBoundary(rawAfter, strictOp);
            }
          }
        }
      }
    }

    pendingCrossDir?.fill(0);
    markArenaEnvEvaluated(host, t, yAfter);
    onEventCompleted?.(t);

    return yAfter;
  };
}

/**
 * Checks numerical variables against interval bounds, min/max attributes, and domain singularities.
 */
export function checkArenaIntervalSafetyBarriers(
  arena: DAEBuilder,
  intervalIssues: string[],
  valuesByStringId: Float64Array,
  stateStringIds: number[],
  currentTime: number,
): void {
  // Check state variables for NaN/Infinity
  for (const sid of stateStringIds) {
    const val = valuesByStringId[sid] ?? 0;
    if (!Number.isFinite(val)) {
      const name = arena.interner.resolve(sid) ?? `var_${sid}`;
      intervalIssues.push(
        `Numerical singularity at t=${currentTime.toFixed(4)}s: variable '${name}' is ${isNaN(val) ? "NaN" : "Infinity"}`,
      );
    }
  }

  // Check variable min/max attribute bounds
  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const minExpr = arena.getVarAttrExprId(i, "min");
    const maxExpr = arena.getVarAttrExprId(i, "max");
    if (minExpr === undefined && maxExpr === undefined) continue;

    const nameId = arena.getVarNameId(i);
    const val = valuesByStringId[nameId];
    if (val === undefined || !Number.isFinite(val)) continue;

    let minVal = -Infinity;
    let maxVal = Infinity;
    if (minExpr !== undefined) {
      minVal = evaluateArenaRuntime(arena, minExpr, valuesByStringId);
    }
    if (maxExpr !== undefined) {
      maxVal = evaluateArenaRuntime(arena, maxExpr, valuesByStringId);
    }

    if (typeof arena.exports?.dae_checkVarBounds === "function") {
      const mask = arena.exports.dae_checkVarBounds(i, val, val, minVal, maxVal);
      const MIN_BOUND_VIOLATION = 1 << 8;
      const MAX_BOUND_VIOLATION = 1 << 9;
      if ((mask & MIN_BOUND_VIOLATION) !== 0) {
        const varName = arena.getVarName(i);
        intervalIssues.push(
          `Variable '${varName}' breached minimum bound ${minVal} (value=${val.toFixed(4)}) at t=${currentTime.toFixed(4)}s`,
        );
      }
      if ((mask & MAX_BOUND_VIOLATION) !== 0) {
        const varName = arena.getVarName(i);
        intervalIssues.push(
          `Variable '${varName}' breached maximum bound ${maxVal} (value=${val.toFixed(4)}) at t=${currentTime.toFixed(4)}s`,
        );
      }
    } else {
      if (minVal > -Infinity && val < minVal) {
        const varName = arena.getVarName(i);
        intervalIssues.push(
          `Variable '${varName}' breached minimum bound ${minVal} (value=${val.toFixed(4)}) at t=${currentTime.toFixed(4)}s`,
        );
      }
      if (maxVal < Infinity && val > maxVal) {
        const varName = arena.getVarName(i);
        intervalIssues.push(
          `Variable '${varName}' breached maximum bound ${maxVal} (value=${val.toFixed(4)}) at t=${currentTime.toFixed(4)}s`,
        );
      }
    }
  }
}

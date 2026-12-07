// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  StmtKind,
  UnaryOp,
  VarAttrKind,
  VarType,
  Variability,
  evalTimeTableNextEvent,
  evalTimeTableValue,
  evaluateArenaExpression,
  getOrCreateCachedTable,
  getTableTimeEventInstants,
  isolateSymbolicallyArena,
  type ArenaExecutionBlock,
  type CachedTable1D,
} from "@modelscript/runtime";
import { evaluateArenaRuntime } from "@modelscript/runtime/wasm_evaluator.js";
import { luFactorFlat, luSolveFlat } from "@modelscript/runtime/wasm_gaussian.js";
import { executeArenaStatements } from "@modelscript/runtime/wasm_statement_executor.js";

// ─────────────────────────────────────────────────────────────────────────
// Public Helpers & Predicates
// ─────────────────────────────────────────────────────────────────────────

const CLOCKED_CALL_NAMES = new Set([
  "Clock",
  "hold",
  "previous",
  "subSample",
  "superSample",
  "shiftSample",
  "backSample",
  "firstTick",
  "interval",
  "noClock",
]);

/** Returns the interned slot name used in `valuesByStringId` for a continuous `hold(...)` expression. */
export function getClockedHoldSlotName(exprId: number): string {
  return `$clocked_hold_${exprId}`;
}

/** Resolves a variable index by nameId, following `DAEBuilder` alias chains to the root variable. */
export function resolveRootVarIdx(arena: DAEBuilder, nameId: number): number {
  const arenaAny = arena as unknown as {
    getAlias?: (v: number) => number;
    lookupVariable: (id: number) => number | undefined;
  };
  let vIdx = arena.lookupVariable(nameId);
  if (vIdx < 0) return -1;
  if (typeof arenaAny.getAlias === "function") {
    for (let hop = 0; hop < 64 && arena.isVarRemoved(vIdx); hop++) {
      const targetId = arenaAny.getAlias(vIdx);
      if (!targetId) break;
      const nextIdx = arena.lookupVariable(targetId);
      if (nextIdx === undefined || nextIdx < 0 || nextIdx === vIdx) break;
      vIdx = nextIdx;
    }
  }
  return vIdx;
}

interface DiscretePreEq {
  lhsNameId: number;
  rhsExprId: number;
  hasPre: boolean;
}

interface DiscretePreLoopPlan {
  eqs: DiscretePreEq[];
  preAliasSyncs: Array<{ nameId: number; rootId: number; negated: boolean }>;
}

const arenaDiscretePreEqsCache = new WeakMap<DAEBuilder, DiscretePreLoopPlan>();

function collectDiscretePreLoopEqs(arena: DAEBuilder): DiscretePreLoopPlan {
  const cached = arenaDiscretePreEqsCache.get(arena);
  if (cached) return cached;

  const CLOCKED_FNS = new Set([
    "sample",
    "hold",
    "previous",
    "subSample",
    "superSample",
    "shiftSample",
    "backSample",
    "Clock",
    "interval",
    "firstTick",
    "noClock",
  ]);

  const arenaAny = arena as unknown as {
    getAlias?: (v: number) => number;
    isAliasNegated?: (v: number) => boolean;
    lookupVariable: (id: number) => number | undefined;
  };
  const removedAliasByNameId = new Map<number, number>();
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v)) {
      removedAliasByNameId.set(arena.getVarNameId(v), v);
    }
  }
  const preAliasMap = new Map<number, { nameId: number; rootId: number; negated: boolean }>();
  const recordPreAlias = (argExprId: number) => {
    if (argExprId < 0 || arena.getExprKind(argExprId) !== ExprKind.Name) return;
    const rawId = arena.getExprData1(argExprId);
    if (preAliasMap.has(rawId) || typeof arenaAny.getAlias !== "function") return;
    const remV = removedAliasByNameId.get(rawId);
    let cur = remV !== undefined ? remV : arena.lookupVariable(rawId);
    if (cur === undefined || cur < 0) return;
    if (!arena.isVarRemoved(cur)) {
      const rootId = arena.getVarNameId(cur);
      if (rootId !== rawId) {
        preAliasMap.set(rawId, { nameId: rawId, rootId, negated: false });
      }
      return;
    }
    let targetId = arenaAny.getAlias(cur);
    let negated = typeof arenaAny.isAliasNegated === "function" ? arenaAny.isAliasNegated(cur) : false;
    for (let hop = 0; targetId && hop < 64; hop++) {
      const nvRem = removedAliasByNameId.get(targetId);
      const nv = nvRem !== undefined ? nvRem : arena.lookupVariable(targetId);
      if (nv === undefined || nv < 0) {
        targetId = 0;
        break;
      }
      if (!arena.isVarRemoved(nv)) {
        targetId = arena.getVarNameId(nv);
        break;
      }
      const nxt = arenaAny.getAlias(nv);
      if (!nxt || nxt === targetId) break;
      if (typeof arenaAny.isAliasNegated === "function" && arenaAny.isAliasNegated(nv)) {
        negated = !negated;
      }
      targetId = nxt;
    }
    if (targetId && targetId !== rawId) {
      preAliasMap.set(rawId, { nameId: rawId, rootId: targetId, negated });
    }
  };

  const inspectExpr = (exprId: number): { hasPre: boolean; hasClocked: boolean; names: number[] } => {
    let hasPre = false;
    let hasClocked = false;
    const names: number[] = [];
    const seen = new Set<number>();
    const walk = (id: number) => {
      if (id < 0 || seen.has(id)) return;
      seen.add(id);
      const k = arena.getExprKind(id);
      if (k === ExprKind.Name) {
        names.push(arena.getExprData1(id));
        return;
      }
      if (k === ExprKind.Pre) {
        hasPre = true;
        recordPreAlias(arena.getExprData1(id));
        walk(arena.getExprData1(id));
        return;
      }
      if (k === ExprKind.Call) {
        const fn = arena.interner.resolve(arena.getExprData1(id));
        const argc = arena.getExprRight(id);
        const fst = arena.getExprLeft(id);
        if (fn === "pre") {
          hasPre = true;
          if (argc >= 1) recordPreAlias(fst);
        }
        if (CLOCKED_FNS.has(fn)) hasClocked = true;
        for (let a = 0; a < argc; a++) walk(a === 0 ? fst : arena.getExprLeft(id + a));
        return;
      }
      if (k === ExprKind.Binary) {
        walk(arena.getExprLeft(id));
        walk(arena.getExprRight(id));
      } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
        walk(arena.getExprLeft(id));
      } else if (k === ExprKind.IfElse) {
        walk(arena.getExprData1(id));
        walk(arena.getExprLeft(id));
        walk(arena.getExprRight(id));
      }
    };
    walk(exprId);
    return { hasPre, hasClocked, names };
  };

  const candidates: Array<DiscretePreEq & { deps: number[] }> = [];
  const seedIds = new Set<number>();
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
    if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
    const lhs = arena.getEqLhs(eqIdx);
    const rhs = arena.getEqRhs(eqIdx);
    if (lhs < 0 || rhs < 0 || arena.getExprKind(lhs) !== ExprKind.Name) continue;
    const lhsNameId = arena.getExprData1(lhs);
    const vIdx = arena.getVarIdxByName(arena.interner.resolve(lhsNameId));
    if (vIdx < 0) continue;
    const vt = arena.getVarType(vIdx);
    const vr = arena.getVarVariability(vIdx);
    if (vt !== VarType.Boolean && vt !== VarType.Integer && vr !== Variability.Discrete) continue;
    const info = inspectExpr(rhs);
    if (info.hasClocked) continue;
    candidates.push({ lhsNameId, rhsExprId: rhs, hasPre: info.hasPre, deps: info.names });
    if (info.hasPre) {
      seedIds.add(lhsNameId);
    }
  }

  if (seedIds.size === 0 && preAliasMap.size === 0) {
    const emptyPlan: DiscretePreLoopPlan = { eqs: [], preAliasSyncs: [] };
    arenaDiscretePreEqsCache.set(arena, emptyPlan);
    return emptyPlan;
  }

  // Forward closure from `pre(...)`-assigned discrete variables across Boolean/Discrete simple eqs
  const tracked = new Set<number>(seedIds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of candidates) {
      if (tracked.has(c.lhsNameId)) continue;
      if (c.deps.some((d) => tracked.has(d))) {
        tracked.add(c.lhsNameId);
        grew = true;
      }
    }
  }

  const out: DiscretePreEq[] = [];
  for (const c of candidates) {
    if (c.hasPre) out.push({ lhsNameId: c.lhsNameId, rhsExprId: c.rhsExprId, hasPre: true });
  }
  for (const c of candidates) {
    if (!c.hasPre && tracked.has(c.lhsNameId)) {
      out.push({ lhsNameId: c.lhsNameId, rhsExprId: c.rhsExprId, hasPre: false });
    }
  }
  const plan: DiscretePreLoopPlan = {
    eqs: out,
    preAliasSyncs: Array.from(preAliasMap.values()),
  };
  arenaDiscretePreEqsCache.set(arena, plan);
  return plan;
}

/**
 * Settles continuous discrete/Boolean algebraic equations coupled through `pre(...)` (e.g. SR flip-flops
 * in `LogicalClock`) after discrete or clocked state updates, and mirrors surviving root values onto any
 * removed `pre(...)`-referenced aliases.
 */
export function solveDiscretePreLoopEqs(
  arena: DAEBuilder,
  valuesByStringId: Float64Array,
  preValuesByStringId: Float64Array,
): void {
  const { eqs, preAliasSyncs } = collectDiscretePreLoopEqs(arena);
  if (eqs.length === 0 && preAliasSyncs.length === 0) return;
  for (let sweep = 0; sweep < 4; sweep++) {
    let changed = false;
    for (let i = 0; i < eqs.length; i++) {
      const eq = eqs[i]!;
      const next = evaluateArenaRuntime(arena, eq.rhsExprId, valuesByStringId, preValuesByStringId);
      if (valuesByStringId[eq.lhsNameId] !== next) {
        valuesByStringId[eq.lhsNameId] = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  for (let i = 0; i < preAliasSyncs.length; i++) {
    const s = preAliasSyncs[i]!;
    const rv = valuesByStringId[s.rootId] ?? 0;
    valuesByStringId[s.nameId] = s.negated ? -rv : rv;
  }
}

/**
 * Checks whether an `ExprKind.Call` node is a synchronous `sample(u, clock)` call
 * (as opposed to continuous hybrid `sample(start, interval)`).
 */
export function isSynchronousSampleCall(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0 || arena.getExprKind(exprId) !== ExprKind.Call) return false;
  const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
  if (fnName !== "sample") return false;
  const argc = arena.getExprRight(exprId);
  if (argc <= 1) return true;
  const secondArg = arena.getExprLeft(exprId + 1);
  if (secondArg < 0) return false;
  const k2 = arena.getExprKind(secondArg);
  if (k2 === ExprKind.Call) {
    const fn2 = arena.interner.resolve(arena.getExprData1(secondArg)) ?? "";
    if (
      fn2 === "Clock" ||
      fn2.startsWith("Clock") ||
      fn2 === "subSample" ||
      fn2 === "superSample" ||
      fn2 === "shiftSample" ||
      fn2 === "backSample"
    ) {
      return true;
    }
  } else if (k2 === ExprKind.Name) {
    const vIdx = resolveRootVarIdx(arena, arena.getExprData1(secondArg));
    if (vIdx >= 0 && arena.getVarType(vIdx) === VarType.Clock) return true;
  }
  return false;
}

/**
 * Checks whether a `when` condition expression is a synchronous clock condition
 * (`Clock(...)`, `subSample(...)`, `superSample(...)`, `shiftSample(...)`, `backSample(...)`, or a `Clock` variable).
 */
export function isClockedWhenCondition(arena: DAEBuilder, condExprId: number): boolean {
  if (condExprId < 0) return false;
  const k = arena.getExprKind(condExprId);
  if (k === ExprKind.Name) {
    const vIdx = resolveRootVarIdx(arena, arena.getExprData1(condExprId));
    return vIdx >= 0 && arena.getVarType(vIdx) === VarType.Clock;
  }
  if (k === ExprKind.Call) {
    const fn = arena.interner.resolve(arena.getExprData1(condExprId)) ?? "";
    return fn === "Clock" || fn === "subSample" || fn === "superSample" || fn === "shiftSample" || fn === "backSample";
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────
// Internal Types & Rational Arithmetic
// ─────────────────────────────────────────────────────────────────────────

interface Rational {
  num: number;
  den: number;
}

function gcdInt(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

function makeRational(num: number, den: number): Rational | null {
  if (!Number.isInteger(num) || !Number.isInteger(den) || den === 0) return null;
  if (den < 0) {
    num = -num;
    den = -den;
  }
  const g = gcdInt(num, den);
  return { num: num / g, den: den / g };
}

function mulRational(a: Rational, b: Rational): Rational {
  const num = a.num * b.num;
  const den = a.den * b.den;
  const g = gcdInt(num, den);
  return { num: num / g, den: den / g };
}

function addRational(a: Rational, b: Rational): Rational {
  const num = a.num * b.den + b.num * a.den;
  const den = a.den * b.den;
  const g = gcdInt(num, den);
  return { num: num / g, den: den / g };
}

function subRational(a: Rational, b: Rational): Rational {
  return addRational(a, { num: -b.num, den: b.den });
}

type RateOpKind = "subSample" | "superSample" | "shiftSample" | "backSample";

interface ClockSpec {
  kind: "rational" | "real" | "event" | "inferred" | "solver";
  rationalPeriod?: Rational | undefined;
  period?: number | undefined;
  condExprId?: number | undefined;
  startInterval?: number | undefined;
  solverMethod?: string | undefined;
}

interface DerivationEdge {
  op: RateOpKind;
  srcNode: number;
  dstNode: number;
  arg1: number;
  arg2: number;
  exprId: number;
  arg0ExprId: number;
  /** Target variable nameId if directly assigned `y = backSample(...)`, for start-value lookup. */
  targetVarIdx: number;
}

interface SampleOpRecord {
  exprId: number;
  arg0ExprId: number;
  clockNode: number;
}

interface HoldOpRecord {
  exprId: number;
  arg0ExprId: number;
  arg0Node: number;
  holdSlotId: number;
  targetNameIds: number[];
  initialValue: number;
}

type ClockedEqItem =
  | {
      kind: "simple";
      eqIdx: number;
      lhsExprId: number;
      rhsExprId: number;
      forcedVarIdx: number; // >= 0 for `when`-body assignments
      deps: number[];
      vars: number[];
    }
  | {
      kind: "tuple";
      eqIdx: number;
      targetVarIdxs: number[];
      rhsExprId: number;
      deps: number[];
    }
  | {
      kind: "if";
      eqIdx: number;
      meta: NonNullable<ReturnType<DAEBuilder["getIfEquationMeta"]>>;
      assignedVarIdxs: number[];
      deps: number[];
    }
  | {
      kind: "call";
      eqIdx: number;
      callExprId: number;
      deps: number[];
    };

type PartitionStep =
  | { kind: "assign"; varIdx: number; varNameId: number; exprId: number }
  | { kind: "tuple"; targetNameIds: number[]; rhsExprId: number }
  | { kind: "if"; meta: NonNullable<ReturnType<DAEBuilder["getIfEquationMeta"]>> }
  | { kind: "call"; callExprId: number }
  | {
      kind: "system";
      varIdxs: number[];
      varNameIds: number[];
      resExprs: Array<{ lhs: number; rhs: number } | { implicitStateIdx: number }>;
    };

interface DiscretizedStateInfo {
  stateVarIdx: number;
  stateNameId: number;
  derVarIdx: number;
  derNameId: number;
  startVal: number;
}

export interface ClockPartition {
  id: number;
  /** Schedule type: periodic (rational or real), event-driven, or event-derived (subSample of event clock). */
  scheduleKind: "periodic" | "event" | "eventDerived";
  rationalPeriod?: Rational | undefined;
  rationalOffset?: Rational | undefined;
  period: number;
  offset: number;
  condExprId?: number | undefined;
  startInterval: number;
  parentPartitionId?: number | undefined;
  parentOp?: RateOpKind | undefined;
  parentArg1: number;
  parentArg2: number;
  solverMethod: string;
  varIdxs: number[];
  varNameIds: number[];
  startValues: Float64Array;
  prevValues: Float64Array;
  latestValues: Float64Array;
  discretizedStates: DiscretizedStateInfo[];
  prevDerValues: Float64Array;
  steps: PartitionStep[];
  tickCount: number;
  lastTickTime: number;
  nextTickTime: number;
  currentInterval: number;
  prevCondActive: boolean;
}

export interface ClockedTimeTableBinding {
  tablePrefix: string;
  cached: CachedTable1D;
  colOutputTargetIds: number[][];
  outerBooleanIds: number[];
  outerIntegerIds: number[];
  nextEventIds: number[];
  nextEventScaledIds: number[];
  timeScaledIds: number[];
  threshold: number;
  nextBreakpointTime: number;
}

export interface ClockedRuntimeSnapshot {
  tickCounts: Int32Array;
  lastTickTimes: Float64Array;
  nextTickTimes: Float64Array;
  currentIntervals: Float64Array;
  prevCondActives: Uint8Array;
  prevValues: Float64Array[];
  latestValues: Float64Array[];
  prevDerValues: Float64Array[];
  tableNextBreakpoints?: Float64Array;
}

function exprHasPreOrChange(arena: DAEBuilder, rootExprId: number): boolean {
  if (rootExprId < 0) return false;
  const stack = [rootExprId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id < 0) continue;
    const k = arena.getExprKind(id);
    if (k === ExprKind.Binary) {
      stack.push(arena.getExprLeft(id), arena.getExprRight(id));
    } else if (k === ExprKind.Negate || k === ExprKind.Unary) {
      stack.push(arena.getExprLeft(id));
    } else if (k === ExprKind.IfElse) {
      stack.push(arena.getExprData1(id), arena.getExprLeft(id), arena.getExprRight(id));
    } else if (k === ExprKind.ArrayCtor) {
      const cnt = arena.getExprLeft(id);
      const base = arena.getExprRight(id);
      for (let i = 0; i < cnt; i++) stack.push(base + i);
    } else if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(id));
      if (fn === "pre" || fn === "change" || fn === "edge") return true;
      const argc = arena.getExprRight(id);
      const first = arena.getExprLeft(id);
      for (let a = 0; a < argc; a++) {
        stack.push(a === 0 ? first : arena.getExprLeft(id + a));
      }
    }
  }
  return false;
}

function hasNonClockedPreOrChangeCalls(arena: DAEBuilder, clockedEqIndices: Set<number>): boolean {
  if (arena.algorithmSections.length > 0) return true;
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (clockedEqIndices.has(eqIdx)) continue;
    const kind = arena.getEqKind(eqIdx);
    if (kind === EqKind.Simple) {
      if (exprHasPreOrChange(arena, arena.getEqLhs(eqIdx)) || exprHasPreOrChange(arena, arena.getEqRhs(eqIdx))) {
        return true;
      }
    } else if (kind === EqKind.When) {
      const meta = arena.getWhenEquationMeta(eqIdx);
      if (!meta) return true;
      if (exprHasPreOrChange(arena, meta.conditionExprId)) return true;
      for (const eq of meta.bodyEquations) {
        if (exprHasPreOrChange(arena, eq.lhsExprId) || exprHasPreOrChange(arena, eq.rhsExprId)) return true;
      }
      for (const ew of meta.elseWhenClauses) {
        if (exprHasPreOrChange(arena, ew.conditionExprId)) return true;
        for (const eq of ew.bodyEquations) {
          if (exprHasPreOrChange(arena, eq.lhsExprId) || exprHasPreOrChange(arena, eq.rhsExprId)) return true;
        }
      }
    } else if (kind === EqKind.If) {
      return true;
    }
  }
  return false;
}

export interface ClockedEventHostCallbacks {
  evaluateBlocks(valuesByStringId: Float64Array): void;
  evaluateDerivativeEquations(valuesByStringId: Float64Array): void;
  processWhenClauses(valuesByStringId: Float64Array): unknown;
  bumpDiscreteEventEpoch(): void;
}

// ─────────────────────────────────────────────────────────────────────────
// Union-Find Utility
// ─────────────────────────────────────────────────────────────────────────

class PartitionUnionFind {
  private parent: number[] = [];

  constructor(initialSize: number) {
    for (let i = 0; i < initialSize; i++) {
      this.parent.push(i);
    }
  }

  public alloc(): number {
    const id = this.parent.length;
    this.parent.push(id);
    return id;
  }

  public find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) {
      root = this.parent[root]!;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  public union(a: number, b: number): number {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent[rb] = ra;
    }
    return ra;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// ArenaClockedRuntime
// ─────────────────────────────────────────────────────────────────────────

/**
 * Synchronous Clock Runtime for Modelica 3.3+ / 4.0 `Modelica.Clocked` models.
 *
 * Performs clock-domain partitioning, clock period/factor inference, per-partition
 * Tarjan BLT causalization, and synchronous tick scheduling across both adaptive
 * and fixed-step continuous integrators.
 */
export class ArenaClockedRuntime {
  public readonly arena: DAEBuilder;
  public readonly hasClocks: boolean;
  public readonly clockedVarIndices: Set<number>;
  public readonly clockedEqIndices: Set<number>;
  public readonly discretizedStateVars: Set<number>;
  public readonly discretizedDerVars: Set<number>;
  public readonly holdExprIds: Set<number>;
  public readonly holdSlotByExprId = new Map<number, number>();
  public readonly partitions: ClockPartition[] = [];
  public readonly topoOrder: number[] = [];
  public readonly eventClockPartitions: ClockPartition[] = [];
  public minClockInterval = Infinity;

  private readonly varToPartition = new Map<number, number>();
  private readonly edgeOpByExprId = new Map<
    number,
    { op: RateOpKind; srcPartitionId: number; arg0ExprId: number; defaultStart: number }
  >();
  private readonly sampleOpByExprId = new Map<number, { arg0ExprId: number }>();
  private readonly holdOps: HoldOpRecord[] = [];
  private readonly preInitialEqs: Array<{ nameId: number; exprId: number }> = [];
  private readonly eventCondBoolDefs = new Map<number, number[]>();
  private readonly contStateDerPairs: Array<{ stateNameId: number; derNameId: number }> = [];
  private readonly timeTables: ClockedTimeTableBinding[] = [];
  private readonly preFirstTickAliasZeros = new Map<number, number>();
  private readonly parameters: Map<string, number>;
  private readonly timeId: number;
  private startTime = 0;

  // Scratch pre-tick continuous environment (avoid per-tick Float64Array allocations)
  private preTickContinuousEnv: Float64Array | null = null;
  private preValuesRef: Float64Array | undefined;
  private activeCompPrefix = "";
  private initialDiscreteSnapshot: Array<[number, number]> | null = null;
  private executionBlocksRef: ArenaExecutionBlock[] | null = null;
  private cachedHoldDepBlocks: Array<{ nameId: number; exprId: number }> | null = null;
  private keepToAliasNameIds: Map<number, number[]> | null = null;
  private readonly hasContinuousPreOrChange: boolean;

  private constructor(
    arena: DAEBuilder,
    parameters: Map<string, number>,
    clockedVarIndices: Set<number>,
    clockedEqIndices: Set<number>,
    discretizedStateVars: Set<number>,
    discretizedDerVars: Set<number>,
    holdOps: HoldOpRecord[],
    preInitialEqs: Array<{ nameId: number; exprId: number }>,
    eventCondBoolDefs: Map<number, number[]>,
    timeTables: ClockedTimeTableBinding[],
  ) {
    this.arena = arena;
    this.parameters = parameters;
    this.clockedVarIndices = clockedVarIndices;
    this.clockedEqIndices = clockedEqIndices;
    this.discretizedStateVars = discretizedStateVars;
    this.discretizedDerVars = discretizedDerVars;
    this.holdOps = holdOps;
    this.holdExprIds = new Set(holdOps.map((h) => h.exprId));
    for (const h of holdOps) {
      this.holdSlotByExprId.set(h.exprId, h.holdSlotId);
    }
    this.preInitialEqs = preInitialEqs;
    this.eventCondBoolDefs = eventCondBoolDefs;
    this.timeTables = timeTables;
    this.timeId = arena.interner.intern("time");
    this.hasClocks = clockedVarIndices.size > 0 || clockedEqIndices.size > 0;
    this.hasContinuousPreOrChange = hasNonClockedPreOrChangeCalls(arena, clockedEqIndices);
  }

  /**
   * Analyzes `arena` for synchronous clock constructs, partitions variables and equations
   * into clock domains, resolves inferred clocks and sampling factors, and builds
   * per-partition causal execution blocks. Returns `null` if the model is unclocked.
   */
  public static analyze(
    arena: DAEBuilder,
    parameters: Map<string, number>,
    parameterVars: Set<number>,
    stateVars: Set<number>,
    _derivativeVars: Set<number>,
  ): ArenaClockedRuntime | null {
    if (!hasAnyClockConstruct(arena)) {
      return null;
    }

    const vc = arena.varCount;
    const CONT_NODE = vc;
    const uf = new PartitionUnionFind(vc + 1);
    const mustBeClockedNodes = new Set<number>();
    const clockSpecs = new Map<number, ClockSpec[]>();
    const derivationEdges: DerivationEdge[] = [];
    const sampleOps: SampleOpRecord[] = [];
    const holdOps: HoldOpRecord[] = [];
    const holdOpByExprId = new Map<number, HoldOpRecord>();
    const eventCondBoolDefs = new Map<number, number[]>();
    const addBoolDef = (nameId: number, exprId: number) => {
      let arr = eventCondBoolDefs.get(nameId);
      if (!arr) {
        arr = [];
        eventCondBoolDefs.set(nameId, arr);
      }
      if (!arr.includes(exprId)) arr.push(exprId);
    };
    const samplerOutputVarIdxs = new Set<number>();
    const simpleNameAliases: Array<[number, number]> = [];
    const explicitStartConsumerVarIdxs = new Set<number>();
    const markConsumedName = (exprId: number) => {
      if (exprId >= 0 && arena.getExprKind(exprId) === ExprKind.Name) {
        const vi = resolveRootVarIdx(arena, arena.getExprData1(exprId));
        if (vi >= 0) explicitStartConsumerVarIdxs.add(vi);
      }
    };
    const preInitialEqs: Array<{ nameId: number; exprId: number }> = [];

    const addClockSpec = (node: number, spec: ClockSpec) => {
      let arr = clockSpecs.get(node);
      if (!arr) {
        arr = [];
        clockSpecs.set(node, arr);
      }
      arr.push(spec);
    };

    // Inspect Clock variables for sibling `<prefix>.useSolver` / `<prefix>.solverMethod`
    for (let v = 0; v < vc; v++) {
      if (arena.isVarRemoved(v)) continue;
      if (arena.getVarType(v) === VarType.Clock) {
        mustBeClockedNodes.add(v);
        const vName = arena.getVarName(v);
        const dot = vName.lastIndexOf(".");
        if (dot > 0) {
          const prefix = vName.slice(0, dot);
          const useSolverVal = parameters.get(`${prefix}.useSolver`);
          if (useSolverVal === 1) {
            const smVarIdx = arena.getVarIdxByName(`${prefix}.solverMethod`);
            if (smVarIdx >= 0) {
              const smExpr = arena.getVarExpression(smVarIdx) ?? arena.getVarBindingExpr(smVarIdx);
              if (typeof smExpr === "number" && smExpr >= 0) {
                const smStr = evaluateArenaExpression(arena, smExpr, parameters);
                if (typeof smStr === "string" && smStr.length > 0) {
                  addClockSpec(v, { kind: "solver", solverMethod: smStr });
                }
              }
            }
          }
        }
      }
    }

    // Helper: evaluate scalar parameter expression safely
    const evalConstNum = (exprId: number, fallback: number): number => {
      if (exprId < 0) return fallback;
      const raw = evaluateArenaExpression(arena, exprId, parameters);
      if (typeof raw === "number" && Number.isFinite(raw)) return raw;
      if (typeof raw === "boolean") return raw ? 1 : 0;
      return fallback;
    };

    // Helper: check if expression depends only on parameters/constants
    const isParamOnlyExpr = (exprId: number): boolean => {
      if (exprId < 0) return true;
      const k = arena.getExprKind(exprId);
      if (k === ExprKind.Name) {
        const name = arena.interner.resolve(arena.getExprData1(exprId));
        if (name === "time") return false;
        const vIdx = resolveRootVarIdx(arena, arena.getExprData1(exprId));
        if (vIdx < 0) return true;
        const vari = arena.getVarVariability(vIdx);
        return vari === Variability.Parameter || vari === Variability.Constant || parameterVars.has(vIdx);
      }
      if (k === ExprKind.Der || k === ExprKind.Pre) return false;
      if (k === ExprKind.Unary || k === ExprKind.Negate) return isParamOnlyExpr(arena.getExprLeft(exprId));
      if (k === ExprKind.Binary) {
        return isParamOnlyExpr(arena.getExprLeft(exprId)) && isParamOnlyExpr(arena.getExprRight(exprId));
      }
      if (k === ExprKind.IfElse) {
        return (
          isParamOnlyExpr(arena.getExprData1(exprId)) &&
          isParamOnlyExpr(arena.getExprLeft(exprId)) &&
          isParamOnlyExpr(arena.getExprRight(exprId))
        );
      }
      if (k === ExprKind.Call) {
        const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
        if (CLOCKED_CALL_NAMES.has(fn) || fn === "sample") return false;
        const argc = arena.getExprRight(exprId);
        const first = arena.getExprLeft(exprId);
        for (let a = 0; a < argc; a++) {
          if (!isParamOnlyExpr(a === 0 ? first : arena.getExprLeft(exprId + a))) return false;
        }
        return true;
      }
      return true;
    };

    const clockedCandidateEqs: number[] = [];
    const whenClockNodes = new Map<number, number>();
    const touchesTimeNodes = new Set<number>();
    const exprNodeMap = new Map<number, number>();

    const walkExpr = (exprId: number, enclosingNode: number, isInsideClockedContext: boolean): void => {
      if (exprId < 0) return;
      const k = arena.getExprKind(exprId);
      if (k === ExprKind.Name) {
        const nameId = arena.getExprData1(exprId);
        const name = arena.interner.resolve(nameId);
        if (name === "time") {
          if (!isInsideClockedContext) {
            touchesTimeNodes.add(enclosingNode);
          }
          return;
        }
        const vIdx = resolveRootVarIdx(arena, nameId);
        if (vIdx >= 0 && !parameterVars.has(vIdx)) {
          const vari = arena.getVarVariability(vIdx);
          if (vari !== Variability.Parameter && vari !== Variability.Constant) {
            uf.union(enclosingNode, vIdx);
          }
        }
        return;
      }
      if (k === ExprKind.Der) {
        const inner = arena.getExprData1(exprId);
        walkExpr(inner, enclosingNode, isInsideClockedContext);
        if (arena.getExprKind(inner) === ExprKind.Name) {
          const innerName = arena.interner.resolve(arena.getExprData1(inner));
          if (innerName) {
            const derIdx = arena.getVarIdxByName(`der(${innerName})`);
            if (derIdx >= 0) uf.union(enclosingNode, derIdx);
          }
        }
        return;
      }
      if (k === ExprKind.Pre) {
        uf.union(enclosingNode, CONT_NODE);
        walkExpr(arena.getExprLeft(exprId), CONT_NODE, false);
        return;
      }
      if (k === ExprKind.Negate || k === ExprKind.Unary) {
        walkExpr(arena.getExprLeft(exprId), enclosingNode, isInsideClockedContext);
        return;
      }
      if (k === ExprKind.Binary) {
        walkExpr(arena.getExprLeft(exprId), enclosingNode, isInsideClockedContext);
        walkExpr(arena.getExprRight(exprId), enclosingNode, isInsideClockedContext);
        return;
      }
      if (k === ExprKind.IfElse) {
        walkExpr(arena.getExprData1(exprId), enclosingNode, isInsideClockedContext);
        walkExpr(arena.getExprLeft(exprId), enclosingNode, isInsideClockedContext);
        walkExpr(arena.getExprRight(exprId), enclosingNode, isInsideClockedContext);
        return;
      }
      if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
        const count = arena.getExprData1(exprId);
        const first = arena.getExprLeft(exprId);
        for (let i = 0; i < count; i++) {
          walkExpr(i === 0 ? first : arena.getExprLeft(exprId + i), enclosingNode, isInsideClockedContext);
        }
        return;
      }
      if (k === ExprKind.Subscript) {
        walkExpr(arena.getExprData1(exprId), enclosingNode, isInsideClockedContext);
        const subCount = arena.getExprRight(exprId);
        const firstSub = arena.getExprLeft(exprId);
        for (let i = 0; i < subCount; i++) {
          walkExpr(i === 0 ? firstSub : arena.getExprLeft(exprId + i), enclosingNode, isInsideClockedContext);
        }
        return;
      }
      if (k === ExprKind.Call) {
        const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
        const argc = arena.getExprRight(exprId);
        const firstArg = arena.getExprLeft(exprId);
        const getArg = (idx: number) => (idx === 0 ? firstArg : arena.getExprLeft(exprId + idx));

        if (fn === "hold" && argc >= 1) {
          uf.union(enclosingNode, CONT_NODE);
          const uExpr = getArg(0);
          markConsumedName(uExpr);
          let hRec = holdOpByExprId.get(exprId);
          if (!hRec) {
            const uNode = uf.alloc();
            mustBeClockedNodes.add(uNode);
            const holdSlotId = arena.interner.intern(getClockedHoldSlotName(exprId));
            hRec = {
              exprId,
              arg0ExprId: uExpr,
              arg0Node: uNode,
              holdSlotId,
              targetNameIds: [],
              initialValue: 0,
            };
            holdOpByExprId.set(exprId, hRec);
            holdOps.push(hRec);
          }
          walkExpr(uExpr, hRec.arg0Node, true);
          return;
        }

        if (fn === "sample") {
          if (isSynchronousSampleCall(arena, exprId)) {
            const uExpr = getArg(0);
            walkExpr(uExpr, CONT_NODE, false);
            let clkNode = enclosingNode;
            if (argc >= 2) {
              const clkArg = getArg(1);
              if (arena.getExprKind(clkArg) === ExprKind.Name) {
                const cIdx = resolveRootVarIdx(arena, arena.getExprData1(clkArg));
                if (cIdx >= 0) clkNode = cIdx;
              } else {
                clkNode = uf.alloc();
                walkExpr(clkArg, clkNode, true);
              }
            }
            mustBeClockedNodes.add(clkNode);
            uf.union(enclosingNode, clkNode);
            sampleOps.push({ exprId, arg0ExprId: uExpr, clockNode: clkNode });
            return;
          }
          // Continuous sample(start, interval)
          uf.union(enclosingNode, CONT_NODE);
          for (let a = 0; a < argc; a++) walkExpr(getArg(a), CONT_NODE, false);
          return;
        }

        if (fn === "previous" && argc >= 1) {
          mustBeClockedNodes.add(enclosingNode);
          markConsumedName(getArg(0));
          walkExpr(getArg(0), enclosingNode, true);
          return;
        }

        if (fn === "firstTick" || fn === "interval") {
          mustBeClockedNodes.add(enclosingNode);
          if (argc >= 1) {
            walkExpr(getArg(0), enclosingNode, true);
          }
          return;
        }

        if (fn === "noClock") {
          if (argc >= 1) {
            const uNode = uf.alloc();
            mustBeClockedNodes.add(uNode);
            walkExpr(getArg(0), uNode, true);
          }
          uf.union(enclosingNode, CONT_NODE);
          return;
        }

        if (fn === "subSample" || fn === "superSample" || fn === "shiftSample" || fn === "backSample") {
          mustBeClockedNodes.add(enclosingNode);
          const uExpr = getArg(0);
          if (fn === "backSample") markConsumedName(uExpr);
          let uNode = exprNodeMap.get(uExpr);
          if (uNode === undefined) {
            uNode = uf.alloc();
            exprNodeMap.set(uExpr, uNode);
          }
          mustBeClockedNodes.add(uNode);
          walkExpr(uExpr, uNode, true);
          const a1 = argc >= 2 ? Math.round(evalConstNum(getArg(1), 0)) : 0;
          const a2 =
            argc >= 3 ? Math.round(evalConstNum(getArg(2), 1)) : fn === "shiftSample" || fn === "backSample" ? 1 : 0;
          derivationEdges.push({
            op: fn,
            srcNode: uNode,
            dstNode: enclosingNode,
            arg1: a1,
            arg2: a2,
            exprId,
            arg0ExprId: uExpr,
            targetVarIdx: -1,
          });
          return;
        }

        if (fn === "Clock") {
          mustBeClockedNodes.add(enclosingNode);
          if (argc === 0) {
            addClockSpec(enclosingNode, { kind: "inferred" });
            return;
          }
          const a0 = getArg(0);
          const a0Kind = arena.getExprKind(a0);
          const isClockWrap =
            (a0Kind === ExprKind.Name &&
              (() => {
                const vi = resolveRootVarIdx(arena, arena.getExprData1(a0));
                return vi >= 0 && arena.getVarType(vi) === VarType.Clock;
              })()) ||
            (a0Kind === ExprKind.Call &&
              (() => {
                const fn0 = arena.interner.resolve(arena.getExprData1(a0)) ?? "";
                return CLOCKED_CALL_NAMES.has(fn0);
              })());
          if (isClockWrap) {
            walkExpr(a0, enclosingNode, true);
            if (argc >= 2 && arena.getExprKind(getArg(1)) === ExprKind.StringLiteral) {
              const sm = arena.interner.resolve(arena.getExprData1(getArg(1)));
              if (sm) addClockSpec(enclosingNode, { kind: "solver", solverMethod: sm });
            }
            return;
          }
          const isBoolEvent = isBooleanConditionExpr(arena, a0);
          if (isBoolEvent) {
            const startInt = argc >= 2 ? evalConstNum(getArg(1), 0) : 0;
            addClockSpec(enclosingNode, { kind: "event", condExprId: a0, startInterval: startInt });
            walkExpr(a0, CONT_NODE, false);
            return;
          }
          if (argc >= 2) {
            const num = evalConstNum(a0, 1);
            const den = evalConstNum(getArg(1), 1);
            const rat = makeRational(num, den);
            if (rat) {
              addClockSpec(enclosingNode, { kind: "rational", rationalPeriod: rat, period: rat.num / rat.den });
            } else {
              addClockSpec(enclosingNode, { kind: "real", period: den !== 0 ? num / den : 0.01 });
            }
            return;
          }
          const per = evalConstNum(a0, 0.01);
          addClockSpec(enclosingNode, { kind: "real", period: per });
          return;
        }

        if (fn === "edge" || fn === "change") {
          uf.union(enclosingNode, CONT_NODE);
          for (let a = 0; a < argc; a++) walkExpr(getArg(a), CONT_NODE, false);
          return;
        }

        // Standard function calls
        for (let a = 0; a < argc; a++) {
          walkExpr(getArg(a), enclosingNode, isInsideClockedContext);
        }
      }
    };

    // Walk all equations
    for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
      if (arena.isEqRemoved(eqIdx)) continue;
      const eqKind = arena.getEqKind(eqIdx);

      // Capture `initial equation: pre(x) = val;` for initial preValuesByStringId
      if (arena.isEqInitial(eqIdx) || eqKind === EqKind.InitialSimple) {
        const lhs = arena.getEqLhs(eqIdx);
        const rhs = arena.getEqRhs(eqIdx);
        if (
          lhs >= 0 &&
          arena.getExprKind(lhs) === ExprKind.Call &&
          arena.interner.resolve(arena.getExprData1(lhs)) === "pre" &&
          arena.getExprRight(lhs) >= 1
        ) {
          const inner = arena.getExprLeft(lhs);
          if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
            preInitialEqs.push({ nameId: arena.getExprData1(inner), exprId: rhs });
          }
        }
        continue;
      }

      if (eqKind === EqKind.Simple) {
        const lhs = arena.getEqLhs(eqIdx);
        const rhs = arena.getEqRhs(eqIdx);
        if (lhs === rhs) continue;

        // Track boolean variable definitions for event root expansion (bidirectional for name = name connections)
        if (lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name) {
          const lNid = arena.getExprData1(lhs);
          const vIdx = resolveRootVarIdx(arena, lNid);
          if (vIdx >= 0 && arena.getVarType(vIdx) === VarType.Boolean) {
            addBoolDef(lNid, rhs);
          }
        }
        if (rhs >= 0 && arena.getExprKind(rhs) === ExprKind.Name) {
          const rNid = arena.getExprData1(rhs);
          const rvIdx = resolveRootVarIdx(arena, rNid);
          if (rvIdx >= 0 && arena.getVarType(rvIdx) === VarType.Boolean) {
            addBoolDef(rNid, lhs);
          }
        }

        // Record hold target nameId if simple `y = hold(u)`
        if (
          lhs >= 0 &&
          arena.getExprKind(lhs) === ExprKind.Name &&
          rhs >= 0 &&
          arena.getExprKind(rhs) === ExprKind.Call
        ) {
          const rFn = arena.interner.resolve(arena.getExprData1(rhs));
          if (rFn === "hold") {
            const eqNode = uf.alloc();
            walkExpr(lhs, eqNode, false);
            walkExpr(rhs, eqNode, false);
            const hRec = holdOpByExprId.get(rhs);
            if (hRec) {
              hRec.targetNameIds.push(arena.getExprData1(lhs));
            }
            continue;
          }
        }

        const eqNode = uf.alloc();
        walkExpr(lhs, eqNode, false);
        walkExpr(rhs, eqNode, false);
        clockedCandidateEqs.push(eqIdx);

        // If `lhs = backSample(...)` or similar, record targetVarIdx for start value fallback
        if (lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name) {
          const lIdx = resolveRootVarIdx(arena, arena.getExprData1(lhs));
          if (lIdx >= 0 && rhs >= 0 && arena.getExprKind(rhs) === ExprKind.Name) {
            const rIdx = resolveRootVarIdx(arena, arena.getExprData1(rhs));
            if (rIdx >= 0) simpleNameAliases.push([lIdx, rIdx]);
          }
          for (const edge of derivationEdges) {
            if (edge.exprId === rhs && edge.targetVarIdx < 0) {
              edge.targetVarIdx = lIdx;
            }
          }
          if (rhs >= 0 && arena.getExprKind(rhs) === ExprKind.Call && lIdx >= 0) {
            const rFn = arena.interner.resolve(arena.getExprData1(rhs)) ?? "";
            if (
              (rFn === "sample" && isSynchronousSampleCall(arena, rhs)) ||
              rFn === "shiftSample" ||
              rFn === "subSample" ||
              rFn === "superSample"
            ) {
              samplerOutputVarIdxs.add(lIdx);
            }
          }
        }
      } else if (eqKind === EqKind.When) {
        const meta = arena.getWhenEquationMeta(eqIdx);
        if (!meta) continue;
        if (isClockedWhenCondition(arena, meta.conditionExprId)) {
          let clkNode = uf.alloc();
          if (arena.getExprKind(meta.conditionExprId) === ExprKind.Name) {
            const cIdx = resolveRootVarIdx(arena, arena.getExprData1(meta.conditionExprId));
            if (cIdx >= 0) clkNode = cIdx;
          } else {
            walkExpr(meta.conditionExprId, clkNode, true);
          }
          mustBeClockedNodes.add(clkNode);
          whenClockNodes.set(eqIdx, clkNode);
          for (const bEq of meta.bodyEquations) {
            walkExpr(bEq.lhsExprId, clkNode, true);
            walkExpr(bEq.rhsExprId, clkNode, true);
            if (bEq.lhsExprId >= 0 && arena.getExprKind(bEq.lhsExprId) === ExprKind.Name) {
              const blIdx = resolveRootVarIdx(arena, arena.getExprData1(bEq.lhsExprId));
              for (const edge of derivationEdges) {
                if (edge.exprId === bEq.rhsExprId && edge.targetVarIdx < 0) {
                  edge.targetVarIdx = blIdx;
                }
              }
            }
          }
          clockedCandidateEqs.push(eqIdx);
        } else {
          walkExpr(meta.conditionExprId, CONT_NODE, false);
          for (const bEq of meta.bodyEquations) {
            walkExpr(bEq.lhsExprId, CONT_NODE, false);
            walkExpr(bEq.rhsExprId, CONT_NODE, false);
          }
          for (const ew of meta.elseWhenClauses) {
            walkExpr(ew.conditionExprId, CONT_NODE, false);
            for (const bEq of ew.bodyEquations) {
              walkExpr(bEq.lhsExprId, CONT_NODE, false);
              walkExpr(bEq.rhsExprId, CONT_NODE, false);
            }
          }
        }
      } else if (eqKind === EqKind.If) {
        const meta = arena.getIfEquationMeta?.(eqIdx);
        if (!meta) continue;
        const eqNode = uf.alloc();
        // If condition is parameter-only (e.g. ComputationalDelay's `if shiftCounter < resolution`),
        // only walk the active branch so the dead branch does not create spurious edges!
        if (isParamOnlyExpr(meta.conditionExprId)) {
          let chosenBody = meta.elseEquations ?? [];
          if (evalConstNum(meta.conditionExprId, 0) !== 0) {
            chosenBody = meta.thenEquations;
          } else {
            for (const ec of meta.elseIfClauses) {
              if (evalConstNum(ec.conditionExprId, 0) !== 0) {
                chosenBody = ec.bodyEquations;
                break;
              }
            }
          }
          for (const bEq of chosenBody) {
            walkExpr(bEq.lhsExprId, eqNode, false);
            walkExpr(bEq.rhsExprId, eqNode, false);
          }
        } else {
          walkExpr(meta.conditionExprId, eqNode, false);
          for (const bEq of meta.thenEquations) {
            walkExpr(bEq.lhsExprId, eqNode, false);
            walkExpr(bEq.rhsExprId, eqNode, false);
          }
          for (const ec of meta.elseIfClauses) {
            walkExpr(ec.conditionExprId, eqNode, false);
            for (const bEq of ec.bodyEquations) {
              walkExpr(bEq.lhsExprId, eqNode, false);
              walkExpr(bEq.rhsExprId, eqNode, false);
            }
          }
          for (const bEq of meta.elseEquations ?? []) {
            walkExpr(bEq.lhsExprId, eqNode, false);
            walkExpr(bEq.rhsExprId, eqNode, false);
          }
        }
        clockedCandidateEqs.push(eqIdx);
      } else if (eqKind === EqKind.FunctionCall) {
        const callExpr = arena.getEqLhs(eqIdx);
        const eqNode = uf.alloc();
        walkExpr(callExpr, eqNode, false);
        clockedCandidateEqs.push(eqIdx);
      }
    }

    // Attach inlined Wichmann-Hill PRNG `seedState[k]` components (whose inline-expanded
    // equations reference `seedIn[k]`) to their parent clocked `noise` partition and preserve starts.
    const clockedRootsInit = new Set<number>();
    for (const mn of mustBeClockedNodes) clockedRootsInit.add(uf.find(mn));
    for (let v = 0; v < vc; v++) {
      if (arena.isVarRemoved(v) || parameterVars.has(v)) continue;
      const vName = arena.getVarName(v);
      const ssIdx = vName.lastIndexOf(".seedState[");
      if (ssIdx < 0) continue;
      const compPrefix = vName.slice(0, ssIdx + 1);
      const noiseIdx = arena.getVarIdxByName(`${compPrefix}noise`);
      const yIdx = arena.getVarIdxByName(`${compPrefix}y`);
      const mateIdx = noiseIdx >= 0 ? noiseIdx : yIdx;
      if (mateIdx >= 0 && clockedRootsInit.has(uf.find(mateIdx))) {
        uf.union(v, mateIdx);
        clockedRootsInit.add(uf.find(v));
        mustBeClockedNodes.add(v);
        explicitStartConsumerVarIdxs.add(v);
      }
    }

    // Any node that touched `time` and is NOT `mustBeClocked` is continuous
    const clockedRootsPre = new Set<number>();
    for (const mn of mustBeClockedNodes) {
      clockedRootsPre.add(uf.find(mn));
    }
    const contRootInitial = uf.find(CONT_NODE);
    for (const tn of touchesTimeNodes) {
      const r = uf.find(tn);
      if (r !== contRootInitial && !clockedRootsPre.has(r)) {
        uf.union(CONT_NODE, tn);
      }
    }

    const contRoot = uf.find(CONT_NODE);

    // Collect true clocked roots (excluding CONT_NODE)
    const clockedRoots = new Set<number>();
    for (const mn of mustBeClockedNodes) {
      const r = uf.find(mn);
      if (r !== contRoot) {
        clockedRoots.add(r);
      }
    }

    if (clockedRoots.size === 0) {
      return null;
    }

    // Map each clocked variable & clocked equation to its partition
    const rootToPartitionId = new Map<number, number>();
    const partitionList: ClockPartition[] = [];
    const getOrCreatePartition = (root: number): ClockPartition => {
      let pid = rootToPartitionId.get(root);
      if (pid === undefined) {
        pid = partitionList.length;
        rootToPartitionId.set(root, pid);
        partitionList.push({
          id: pid,
          scheduleKind: "periodic",
          period: NaN,
          offset: 0,
          startInterval: 0,
          parentArg1: 0,
          parentArg2: 1,
          solverMethod: "ExplicitEuler",
          varIdxs: [],
          varNameIds: [],
          startValues: new Float64Array(0),
          prevValues: new Float64Array(0),
          latestValues: new Float64Array(0),
          discretizedStates: [],
          prevDerValues: new Float64Array(0),
          steps: [],
          tickCount: 0,
          lastTickTime: NaN,
          nextTickTime: 0,
          currentInterval: 0,
          prevCondActive: false,
        });
      }
      return partitionList[pid]!;
    };

    const clockedVarIndices = new Set<number>();
    const varToPartitionId = new Map<number, number>();
    for (let v = 0; v < vc; v++) {
      if (arena.isVarRemoved(v) || parameterVars.has(v)) continue;
      const vari = arena.getVarVariability(v);
      if (vari === Variability.Parameter || vari === Variability.Constant) continue;
      const r = uf.find(v);
      if (clockedRoots.has(r)) {
        const part = getOrCreatePartition(r);
        clockedVarIndices.add(v);
        varToPartitionId.set(v, part.id);
        if (arena.getVarType(v) !== VarType.Clock) {
          part.varIdxs.push(v);
          part.varNameIds.push(arena.getVarNameId(v));
        }
      }
    }

    // Identify discretized state/derivative pairs belonging to clocked partitions
    const discretizedStateVars = new Set<number>();
    const discretizedDerVars = new Set<number>();
    for (const sIdx of stateVars) {
      if (clockedVarIndices.has(sIdx)) {
        discretizedStateVars.add(sIdx);
        const sName = arena.getVarName(sIdx);
        const dIdx = arena.getVarIdxByName(`der(${sName})`);
        if (dIdx >= 0) {
          discretizedDerVars.add(dIdx);
          clockedVarIndices.add(dIdx);
          const pid = varToPartitionId.get(sIdx)!;
          varToPartitionId.set(dIdx, pid);
          const part = partitionList[pid]!;
          if (!part.varIdxs.includes(dIdx)) {
            part.varIdxs.push(dIdx);
            part.varNameIds.push(arena.getVarNameId(dIdx));
          }
          part.discretizedStates.push({
            stateVarIdx: sIdx,
            stateNameId: arena.getVarNameId(sIdx),
            derVarIdx: dIdx,
            derNameId: arena.getVarNameId(dIdx),
            startVal: evalVarStartValue(arena, sIdx, parameters),
          });
        }
      }
    }

    // Assign clockSpecs onto partitions
    for (const [node, specs] of clockSpecs) {
      const r = uf.find(node);
      if (!clockedRoots.has(r)) continue;
      const part = getOrCreatePartition(r);
      for (const spec of specs) {
        if (spec.kind === "solver" && spec.solverMethod) {
          part.solverMethod = spec.solverMethod;
        } else if (spec.kind === "rational" && spec.rationalPeriod) {
          part.scheduleKind = "periodic";
          part.rationalPeriod = spec.rationalPeriod;
          part.rationalOffset = { num: 0, den: 1 };
          part.period = spec.rationalPeriod.num / spec.rationalPeriod.den;
          part.offset = 0;
        } else if (spec.kind === "real" && spec.period !== undefined) {
          part.scheduleKind = "periodic";
          part.period = spec.period;
          part.offset = 0;
        } else if (spec.kind === "event" && spec.condExprId !== undefined) {
          part.scheduleKind = "event";
          part.condExprId = spec.condExprId;
          part.startInterval = spec.startInterval ?? 0;
        }
      }
    }

    // Group equations by partition and filter pure clock equations
    const clockedEqIndices = new Set<number>();
    const eqsByPartition = new Map<number, ClockedEqItem[]>();
    const addEqToPart = (pid: number, item: ClockedEqItem) => {
      let arr = eqsByPartition.get(pid);
      if (!arr) {
        arr = [];
        eqsByPartition.set(pid, arr);
      }
      arr.push(item);
    };

    for (const eqIdx of clockedCandidateEqs) {
      const eqKind = arena.getEqKind(eqIdx);
      if (eqKind === EqKind.Simple) {
        const lhs = arena.getEqLhs(eqIdx);
        const rhs = arena.getEqRhs(eqIdx);
        // Check if LHS is a Clock variable -> pure clock equation (doesn't execute data math)
        if (lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name) {
          const lv = resolveRootVarIdx(arena, arena.getExprData1(lhs));
          if (lv >= 0 && arena.getVarType(lv) === VarType.Clock) {
            clockedEqIndices.add(eqIdx);
            continue;
          }
        }
        const partId =
          findExprPartitionId(arena, lhs, varToPartitionId) ?? findExprPartitionId(arena, rhs, varToPartitionId);
        if (partId === undefined) continue;
        clockedEqIndices.add(eqIdx);

        if (
          lhs >= 0 &&
          (arena.getExprKind(lhs) === ExprKind.Tuple ||
            (arena.getExprKind(lhs) === ExprKind.ArrayCtor && rhs >= 0 && arena.getExprKind(rhs) === ExprKind.Call))
        ) {
          const targetVarIdxs = collectLhsVarIndices(arena, lhs);
          const deps = collectClockedIntraDeps(arena, rhs, varToPartitionId, partId);
          addEqToPart(partId, { kind: "tuple", eqIdx, targetVarIdxs, rhsExprId: rhs, deps });
        } else {
          const lDeps = collectClockedIntraDeps(arena, lhs, varToPartitionId, partId);
          const rDeps = collectClockedIntraDeps(arena, rhs, varToPartitionId, partId);
          const vars = Array.from(new Set([...lDeps, ...rDeps]));
          addEqToPart(partId, {
            kind: "simple",
            eqIdx,
            lhsExprId: lhs,
            rhsExprId: rhs,
            forcedVarIdx: -1,
            deps: vars,
            vars,
          });
        }
      } else if (eqKind === EqKind.When) {
        const clkNode = whenClockNodes.get(eqIdx);
        if (clkNode === undefined) continue;
        const partId = rootToPartitionId.get(uf.find(clkNode));
        if (partId === undefined) continue;
        clockedEqIndices.add(eqIdx);
        const meta = arena.getWhenEquationMeta(eqIdx);
        if (!meta) continue;
        for (const bEq of meta.bodyEquations) {
          if (bEq.kind === EqKind.Simple) {
            const forcedVar =
              bEq.lhsExprId >= 0 && arena.getExprKind(bEq.lhsExprId) === ExprKind.Name
                ? resolveRootVarIdx(arena, arena.getExprData1(bEq.lhsExprId))
                : -1;
            const lDeps = collectClockedIntraDeps(arena, bEq.lhsExprId, varToPartitionId, partId);
            const rDeps = collectClockedIntraDeps(arena, bEq.rhsExprId, varToPartitionId, partId);
            const vars = Array.from(new Set([...lDeps, ...rDeps]));
            addEqToPart(partId, {
              kind: "simple",
              eqIdx,
              lhsExprId: bEq.lhsExprId,
              rhsExprId: bEq.rhsExprId,
              forcedVarIdx: forcedVar,
              deps: rDeps,
              vars,
            });
          } else if (bEq.kind === EqKind.FunctionCall) {
            const deps = collectClockedIntraDeps(arena, bEq.lhsExprId, varToPartitionId, partId);
            addEqToPart(partId, { kind: "call", eqIdx, callExprId: bEq.lhsExprId, deps });
          }
        }
      } else if (eqKind === EqKind.If) {
        const meta = arena.getIfEquationMeta?.(eqIdx);
        if (!meta) continue;
        const activeBranches = isParamOnlyExpr(meta.conditionExprId)
          ? (() => {
              if (evalConstNum(meta.conditionExprId, 0) !== 0) return meta.thenEquations;
              for (const ec of meta.elseIfClauses) {
                if (evalConstNum(ec.conditionExprId, 0) !== 0) return ec.bodyEquations;
              }
              return meta.elseEquations ?? [];
            })()
          : [
              ...meta.thenEquations,
              ...meta.elseIfClauses.flatMap((c) => c.bodyEquations),
              ...(meta.elseEquations ?? []),
            ];

        let partId: number | undefined;
        for (const b of activeBranches) {
          partId =
            findExprPartitionId(arena, b.lhsExprId, varToPartitionId) ??
            findExprPartitionId(arena, b.rhsExprId, varToPartitionId);
          if (partId !== undefined) break;
        }
        if (partId === undefined) continue;
        clockedEqIndices.add(eqIdx);

        if (isParamOnlyExpr(meta.conditionExprId)) {
          for (const bEq of activeBranches) {
            const lDeps = collectClockedIntraDeps(arena, bEq.lhsExprId, varToPartitionId, partId);
            const rDeps = collectClockedIntraDeps(arena, bEq.rhsExprId, varToPartitionId, partId);
            const vars = Array.from(new Set([...lDeps, ...rDeps]));
            addEqToPart(partId, {
              kind: "simple",
              eqIdx,
              lhsExprId: bEq.lhsExprId,
              rhsExprId: bEq.rhsExprId,
              forcedVarIdx: -1,
              deps: vars,
              vars,
            });
          }
        } else {
          const assignedSet = new Set<number>();
          const depSet = new Set<number>();
          for (const d of collectClockedIntraDeps(arena, meta.conditionExprId, varToPartitionId, partId)) depSet.add(d);
          for (const ec of meta.elseIfClauses) {
            for (const d of collectClockedIntraDeps(arena, ec.conditionExprId, varToPartitionId, partId)) depSet.add(d);
          }
          for (const bEq of activeBranches) {
            for (const av of collectLhsVarIndices(arena, bEq.lhsExprId)) assignedSet.add(av);
            for (const d of collectClockedIntraDeps(arena, bEq.rhsExprId, varToPartitionId, partId)) depSet.add(d);
          }
          for (const av of assignedSet) depSet.delete(av);
          addEqToPart(partId, {
            kind: "if",
            eqIdx,
            meta,
            assignedVarIdxs: Array.from(assignedSet),
            deps: Array.from(depSet),
          });
        }
      } else if (eqKind === EqKind.FunctionCall) {
        const callExpr = arena.getEqLhs(eqIdx);
        const partId = findExprPartitionId(arena, callExpr, varToPartitionId);
        if (partId === undefined) continue;
        clockedEqIndices.add(eqIdx);
        const deps = collectClockedIntraDeps(arena, callExpr, varToPartitionId, partId);
        addEqToPart(partId, { kind: "call", eqIdx, callExprId: callExpr, deps });
      }
    }

    // Build derivation edges between partition IDs
    const interPartEdges: Array<{
      op: RateOpKind;
      srcPid: number;
      dstPid: number;
      arg1: number;
      arg2: number;
      exprId: number;
      arg0ExprId: number;
      targetVarIdx: number;
    }> = [];
    for (const edge of derivationEdges) {
      // Filter dead flattened `if inferFactor then ... else ...` branch for UpSample / SubSample
      if ((edge.op === "subSample" || edge.op === "superSample") && edge.targetVarIdx >= 0) {
        const tName = arena.getVarName(edge.targetVarIdx);
        const dot = tName.lastIndexOf(".");
        if (dot > 0) {
          const prefix = tName.slice(0, dot);
          const inferVal = parameters.get(`${prefix}.inferFactor`);
          if (inferVal !== undefined) {
            if (inferVal !== 0 && edge.arg1 > 0) continue;
            if (inferVal === 0 && edge.arg1 <= 0) continue;
          }
        }
      }
      const srcPid = rootToPartitionId.get(uf.find(edge.srcNode));
      const dstPid = rootToPartitionId.get(uf.find(edge.dstNode));
      if (srcPid !== undefined && dstPid !== undefined && srcPid !== dstPid) {
        interPartEdges.push({
          op: edge.op,
          srcPid,
          dstPid,
          arg1: edge.arg1,
          arg2: edge.arg2,
          exprId: edge.exprId,
          arg0ExprId: edge.arg0ExprId,
          targetVarIdx: edge.targetVarIdx,
        });
      }
    }

    // Resolve schedules across partitions via fixed-point propagation
    resolvePartitionSchedules(partitionList, interPartEdges);

    const zeroInitVarIdxs = new Set<number>();
    for (const vIdx of samplerOutputVarIdxs) {
      if (!explicitStartConsumerVarIdxs.has(vIdx)) {
        zeroInitVarIdxs.add(vIdx);
      }
    }
    for (const [aIdx, bIdx] of simpleNameAliases) {
      const checkAliasZero = (candIdx: number, otherIdx: number) => {
        if (zeroInitVarIdxs.has(candIdx) || explicitStartConsumerVarIdxs.has(candIdx)) return;
        if (!samplerOutputVarIdxs.has(otherIdx)) return;
        const candStartRef = getVarStartRefName(arena, candIdx);
        if (!candStartRef) return;
        const candName = arena.getVarName(candIdx);
        const candDot = candName.lastIndexOf(".");
        if (candDot <= 0) return;
        const candPrefix = candName.slice(0, candDot + 1);
        if (!candStartRef.startsWith(candPrefix)) {
          zeroInitVarIdxs.add(candIdx);
        }
      };
      checkAliasZero(aIdx, bIdx);
      checkAliasZero(bIdx, aIdx);
    }

    const timeTables = collectClockedTimeTables(arena, parameters, clockedVarIndices);

    // Initialize per-partition start/prev/latest buffers and causal execution steps
    const runtime = new ArenaClockedRuntime(
      arena,
      parameters,
      clockedVarIndices,
      clockedEqIndices,
      discretizedStateVars,
      discretizedDerVars,
      holdOps,
      preInitialEqs,
      eventCondBoolDefs,
      timeTables,
    );

    for (const sIdx of stateVars) {
      if (!discretizedStateVars.has(sIdx)) {
        runtime.contStateDerPairs.push({
          stateNameId: arena.getVarNameId(sIdx),
          derNameId: arena.interner.intern(`der(${arena.getVarName(sIdx)})`),
        });
      }
    }

    for (const part of partitionList) {
      const nVars = part.varIdxs.length;
      part.startValues = new Float64Array(nVars);
      part.prevValues = new Float64Array(nVars);
      part.latestValues = new Float64Array(nVars);
      for (let i = 0; i < nVars; i++) {
        const vIdx = part.varIdxs[i]!;
        const sv = zeroInitVarIdxs.has(vIdx) ? 0 : evalVarStartValue(arena, vIdx, parameters);
        part.startValues[i] = sv;
        part.prevValues[i] = sv;
        part.latestValues[i] = sv;
      }
      // Recover Xorshift64star.initialState(localSeed, globalSeed) warmup if scalarizeArena
      // collapsed the start attribute to raw [localSeed, globalSeed].
      for (let i = 0; i < nVars; i++) {
        const vName = arena.getVarName(part.varIdxs[i]!);
        if (!vName.endsWith(".state64[1]")) continue;
        const prefix = vName.slice(0, vName.length - "state64[1]".length);
        const s2Nid = arena.interner.intern(`${prefix}state64[2]`);
        const j = part.varNameIds.indexOf(s2Nid);
        if (j < 0) continue;
        const localSeed = parameters.get(`${prefix}localSeed`);
        const globalSeed = parameters.get(`${prefix}globalSeed`);
        if (
          localSeed !== undefined &&
          globalSeed !== undefined &&
          part.startValues[i] === localSeed &&
          part.startValues[j] === globalSeed
        ) {
          let lo = Math.trunc(localSeed);
          let hi = Math.trunc(globalSeed);
          if (lo === 0 && hi === 0) {
            lo = 126247697;
            hi = 0;
          }
          for (let w = 0; w < 10; w++) {
            const st = stepXorshift64star(lo, hi);
            lo = st[1];
            hi = st[2];
          }
          part.startValues[i] = lo;
          part.prevValues[i] = lo;
          part.latestValues[i] = lo;
          part.startValues[j] = hi;
          part.prevValues[j] = hi;
          part.latestValues[j] = hi;
        }
      }
      part.prevDerValues = new Float64Array(part.discretizedStates.length);
      part.steps = buildPartitionExecutionPlan(arena, part, eqsByPartition.get(part.id) ?? []);
      runtime.partitions.push(part);
      if (part.scheduleKind === "event") {
        runtime.eventClockPartitions.push(part);
      }
      if (part.scheduleKind === "periodic" && Number.isFinite(part.period) && part.period > 0) {
        runtime.minClockInterval = Math.min(runtime.minClockInterval, part.period);
      }
    }

    for (const [vIdx, pid] of varToPartitionId) {
      runtime.varToPartition.set(vIdx, pid);
    }

    // Track removed sampler output aliases (e.g. `shiftSample1.y` aliased to `hold1.u(start = y_start)`)
    // whose own component has no explicit non-zero start, so pre-first-tick output sampling returns 0.
    for (let v = 0; v < vc; v++) {
      if (!arena.isVarRemoved(v)) continue;
      const vNameId = arena.getVarNameId(v);
      const rIdx = resolveRootVarIdx(arena, vNameId);
      if (rIdx < 0 || rIdx === v || !samplerOutputVarIdxs.has(rIdx)) continue;
      const pid = runtime.varToPartition.get(rIdx);
      if (pid === undefined) continue;
      const vName = arena.getVarName(v);
      const rName = arena.getVarName(rIdx);
      const vDot = vName.lastIndexOf(".");
      const rDot = rName.lastIndexOf(".");
      const vPrefix = vDot > 0 ? vName.slice(0, vDot + 1) : "";
      const rPrefix = rDot > 0 ? rName.slice(0, rDot + 1) : "";
      if (vPrefix === rPrefix) continue;
      const vStartRef = getVarStartRefName(arena, v);
      if (vStartRef && vPrefix && vStartRef.startsWith(vPrefix)) continue;
      if (vPrefix && parameters.has(`${vPrefix}y_start`)) continue;
      runtime.preFirstTickAliasZeros.set(vNameId, pid);
    }

    for (const e of interPartEdges) {
      let defaultStart = 0;
      if (e.arg0ExprId >= 0 && arena.getExprKind(e.arg0ExprId) === ExprKind.Name) {
        const uIdx = resolveRootVarIdx(arena, arena.getExprData1(e.arg0ExprId));
        if (uIdx >= 0) {
          const sv = evalVarStartValue(arena, uIdx, parameters);
          if (sv !== 0 || hasExplicitStartAttr(arena, uIdx)) defaultStart = sv;
        }
      }
      if (defaultStart === 0 && e.targetVarIdx >= 0) {
        defaultStart = evalVarStartValue(arena, e.targetVarIdx, parameters);
      }
      runtime.edgeOpByExprId.set(e.exprId, {
        op: e.op,
        srcPartitionId: e.srcPid,
        arg0ExprId: e.arg0ExprId,
        defaultStart,
      });
    }

    for (const s of sampleOps) {
      runtime.sampleOpByExprId.set(s.exprId, { arg0ExprId: s.arg0ExprId });
    }

    for (const h of holdOps) {
      h.initialValue = resolveHoldInitialValue(arena, h, parameters);
    }

    // Topological sort over partitions along data-signal interPartEdges
    // (exclude pure Clock-type rate edges like subSample(clock, factor), which define
    //  schedules rather than same-tick data dependencies and would create false cycles).
    const inDeg = new Int32Array(partitionList.length);
    const adj = Array.from({ length: partitionList.length }, () => [] as number[]);
    for (const e of interPartEdges) {
      if (e.targetVarIdx >= 0 && arena.getVarType(e.targetVarIdx) === VarType.Clock) {
        continue;
      }
      adj[e.srcPid]!.push(e.dstPid);
      inDeg[e.dstPid]!++;
    }
    const q: number[] = [];
    for (let i = 0; i < partitionList.length; i++) {
      if (inDeg[i] === 0) q.push(i);
    }
    while (q.length > 0) {
      const u = q.shift()!;
      runtime.topoOrder.push(u);
      for (const v of adj[u]!) {
        inDeg[v]!--;
        if (inDeg[v] === 0) q.push(v);
      }
    }
    for (let i = 0; i < partitionList.length; i++) {
      if (!runtime.topoOrder.includes(i)) {
        runtime.topoOrder.push(i);
      }
    }

    // Refine minClockInterval using minimum gap between any distinct offsets/periods
    const offsets: number[] = [];
    for (const p of runtime.partitions) {
      if (p.scheduleKind === "periodic" && Number.isFinite(p.period) && p.period > 0) {
        offsets.push(p.offset);
      }
    }
    for (let i = 0; i < offsets.length; i++) {
      for (let j = i + 1; j < offsets.length; j++) {
        const diff = Math.abs(offsets[i]! - offsets[j]!);
        if (diff > 1e-9) {
          runtime.minClockInterval = Math.min(runtime.minClockInterval, diff);
        }
      }
    }

    return runtime;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Initialization & Snapshot / Restore
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Initializes clocked variables, `hold` slots, and initial clock schedules at `startTime`
   * BEFORE the initial tick at `t = startTime` runs.
   */
  public initialize(valuesByStringId: Float64Array, preValuesByStringId: Float64Array, startTime: number): void {
    this.startTime = startTime;
    this.preValuesRef = preValuesByStringId;

    // Preserve pristine post-initial discrete/Boolean/Integer state on first initialize()
    // so subsequent initializeStartStateAndClocks() retries start from pre-tick-0 state.
    if (this.initialDiscreteSnapshot === null) {
      const snap: Array<[number, number]> = [];
      for (let v = 0; v < this.arena.varCount; v++) {
        if (this.arena.isVarRemoved(v)) continue;
        const vt = this.arena.getVarType(v);
        const vr = this.arena.getVarVariability(v);
        if (vr === Variability.Parameter || vr === Variability.Constant) continue;
        if (vt === VarType.Boolean || vt === VarType.Integer || vr === Variability.Discrete) {
          const nid = this.arena.getVarNameId(v);
          snap.push([nid, valuesByStringId[nid] ?? 0]);
        }
      }
      this.initialDiscreteSnapshot = snap;
    } else {
      for (let i = 0; i < this.initialDiscreteSnapshot.length; i++) {
        const [nid, val] = this.initialDiscreteSnapshot[i]!;
        valuesByStringId[nid] = val;
      }
    }

    // 1. Restore exact start values for all clocked variables and discretized states
    for (const part of this.partitions) {
      part.tickCount = 0;
      part.lastTickTime = NaN;
      part.prevCondActive = false;

      for (let i = 0; i < part.varIdxs.length; i++) {
        const nameId = part.varNameIds[i]!;
        const sv = part.startValues[i]!;
        part.prevValues[i] = sv;
        part.latestValues[i] = sv;
        valuesByStringId[nameId] = sv;
      }
      part.prevDerValues.fill(0);

      if (part.scheduleKind === "periodic") {
        part.currentInterval = Number.isFinite(part.period) && part.period > 0 ? part.period : 0;
        part.nextTickTime = startTime + part.offset;
      } else if (part.scheduleKind === "event") {
        part.currentInterval = part.startInterval;
        part.nextTickTime = Infinity;
      } else {
        part.currentInterval = 0;
        part.nextTickTime = Infinity;
      }
    }

    // 2. Initialize hold slots and hold output targets to initial values (before tick 0)
    for (const h of this.holdOps) {
      valuesByStringId[h.holdSlotId] = h.initialValue;
      for (const tid of h.targetNameIds) {
        valuesByStringId[tid] = h.initialValue;
      }
    }

    // 3. Respect initial `pre(v) = expr` equations (also reset valuesByStringId so `preBufferReady=false` re-init doesn't read stale post-tick-0 state)
    for (const peq of this.preInitialEqs) {
      const val = evaluateArenaRuntime(this.arena, peq.exprId, valuesByStringId, preValuesByStringId);
      const safeVal = Number.isFinite(val) ? val : 0;
      preValuesByStringId[peq.nameId] = safeVal;
      valuesByStringId[peq.nameId] = safeVal;
    }

    // 4. Initialize time-table breakpoints & outputs at startTime
    for (const tbl of this.timeTables) {
      tbl.nextBreakpointTime = evalTimeTableNextEvent(tbl.cached, startTime, false);
    }
    this.syncTimeTablesAtTime(startTime, valuesByStringId, false);
  }

  public get hasTimeTables(): boolean {
    return this.timeTables.length > 0;
  }

  /** Returns all string IDs controlled directly by `timeTables` (`y`, `realToBoolean.y`, `nextTimeEvent`, `timeScaled`). */
  public getTimeTableManagedNameIds(): Set<number> {
    const ids = new Set<number>();
    for (const tbl of this.timeTables) {
      for (const colIds of tbl.colOutputTargetIds) {
        for (const id of colIds) ids.add(id);
      }
      for (const id of tbl.outerBooleanIds) ids.add(id);
      for (const id of tbl.outerIntegerIds) ids.add(id);
      for (const id of tbl.nextEventIds) ids.add(id);
      for (const id of tbl.nextEventScaledIds) ids.add(id);
      for (const id of tbl.timeScaledIds) ids.add(id);
    }
    return ids;
  }

  /** Re-evaluates all managed time-table outputs at time `t` without mutating scheduled breakpoints. */
  public syncTimeTablesForEval(t: number, valuesByStringId: Float64Array): void {
    this.syncTimeTablesAtTime(t, valuesByStringId, false);
  }

  /** Synchronizes `CombiTimeTable`, `BooleanTable`, and `IntegerTable` outputs & `nextTimeEvent` at time `t`. */
  private syncTimeTablesAtTime(t: number, valuesByStringId: Float64Array, advanceBreakpoints: boolean): void {
    if (this.timeTables.length === 0) return;
    for (const tbl of this.timeTables) {
      const nCols = tbl.colOutputTargetIds.length;
      for (let c = 0; c < nCols; c++) {
        const val = evalTimeTableValue(tbl.cached, c + 1, t, false, false);
        const ids = tbl.colOutputTargetIds[c]!;
        for (const id of ids) {
          valuesByStringId[id] = val;
        }
        if (c === 0) {
          if (tbl.outerBooleanIds.length > 0) {
            const bVal = val >= tbl.threshold ? 1 : 0;
            for (const id of tbl.outerBooleanIds) valuesByStringId[id] = bVal;
          }
          if (tbl.outerIntegerIds.length > 0) {
            const iVal = Math.round(val);
            for (const id of tbl.outerIntegerIds) valuesByStringId[id] = iVal;
          }
        }
      }
      if (advanceBreakpoints) {
        while (
          t >= tbl.nextBreakpointTime - 1e-9 &&
          Number.isFinite(tbl.nextBreakpointTime) &&
          tbl.nextBreakpointTime < 1e90
        ) {
          const nextEv = evalTimeTableNextEvent(tbl.cached, Math.max(t, tbl.nextBreakpointTime) + 1e-11, false);
          if (nextEv <= tbl.nextBreakpointTime + 1e-12) break;
          tbl.nextBreakpointTime = nextEv;
        }
      }
      const nextEv = tbl.nextBreakpointTime < 1e90 ? tbl.nextBreakpointTime : 1e100;
      const timeScale = tbl.cached.timeScale || 1.0;
      const nextEvScaled = nextEv < 1e90 ? nextEv / timeScale : 1e100;
      const tScaled = t / timeScale;
      for (const id of tbl.nextEventIds) valuesByStringId[id] = nextEv;
      for (const id of tbl.nextEventScaledIds) valuesByStringId[id] = nextEvScaled;
      for (const id of tbl.timeScaledIds) valuesByStringId[id] = tScaled;
    }
  }

  /** Evaluates continuous-time `hold(expr)` expressions if invoked outside JIT-compiled blocks. */
  public evaluateContinuousExpr(
    exprId: number,
    valuesByStringId: Float64Array,
    preValuesByStringId?: Float64Array,
  ): number {
    if (this.holdOps.length > 0 && this.holdExprIds.has(exprId)) {
      const slotId = this.holdSlotByExprId.get(exprId);
      if (slotId !== undefined) return valuesByStringId[slotId] ?? 0;
    }
    return evaluateArenaRuntime(this.arena, exprId, valuesByStringId, preValuesByStringId);
  }

  /** Captures a deep snapshot of all clocked runtime states for adaptive solver retry. */
  public saveSnapshot(): ClockedRuntimeSnapshot {
    return {
      tickCounts: Int32Array.from(this.partitions, (p) => p.tickCount),
      lastTickTimes: Float64Array.from(this.partitions, (p) => p.lastTickTime),
      nextTickTimes: Float64Array.from(this.partitions, (p) => p.nextTickTime),
      currentIntervals: Float64Array.from(this.partitions, (p) => p.currentInterval),
      prevCondActives: Uint8Array.from(this.partitions, (p) => (p.prevCondActive ? 1 : 0)),
      prevValues: this.partitions.map((p) => new Float64Array(p.prevValues)),
      latestValues: this.partitions.map((p) => new Float64Array(p.latestValues)),
      prevDerValues: this.partitions.map((p) => new Float64Array(p.prevDerValues)),
      tableNextBreakpoints: Float64Array.from(this.timeTables, (tbl) => tbl.nextBreakpointTime),
    };
  }

  /** Restores a previously captured snapshot. */
  public restoreSnapshot(snap: ClockedRuntimeSnapshot): void {
    for (let i = 0; i < this.partitions.length; i++) {
      const p = this.partitions[i]!;
      p.tickCount = snap.tickCounts[i]!;
      p.lastTickTime = snap.lastTickTimes[i]!;
      p.nextTickTime = snap.nextTickTimes[i]!;
      p.currentInterval = snap.currentIntervals[i]!;
      p.prevCondActive = snap.prevCondActives[i] !== 0;
      p.prevValues.set(snap.prevValues[i]!);
      p.latestValues.set(snap.latestValues[i]!);
      p.prevDerValues.set(snap.prevDerValues[i]!);
    }
    if (snap.tableNextBreakpoints) {
      for (let i = 0; i < this.timeTables.length && i < snap.tableNextBreakpoints.length; i++) {
        this.timeTables[i]!.nextBreakpointTime = snap.tableNextBreakpoints[i]!;
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // Scheduling & Event Detection
  // ───────────────────────────────────────────────────────────────────────

  /** Returns the earliest next scheduled periodic/derived clock tick or table breakpoint time, or `Infinity`. */
  public getNextScheduledTickTime(): number {
    let minT = Infinity;
    for (const p of this.partitions) {
      if (p.scheduleKind === "periodic" && Number.isFinite(p.nextTickTime)) {
        if (p.nextTickTime < minT) minT = p.nextTickTime;
      }
    }
    for (const tbl of this.timeTables) {
      if (Number.isFinite(tbl.nextBreakpointTime) && tbl.nextBreakpointTime < 1e90 && tbl.nextBreakpointTime < minT) {
        minT = tbl.nextBreakpointTime;
      }
    }
    return minT;
  }

  /** Returns all distinct scheduled tick and table breakpoint times strictly in `(tStart, tEnd]` sorted ascending. */
  public getScheduledTicksInInterval(tStart: number, tEnd: number): number[] {
    const raw: number[] = [];
    for (const p of this.partitions) {
      if (p.scheduleKind !== "periodic" || !Number.isFinite(p.nextTickTime)) continue;
      let k = p.tickCount;
      let tTick = this.computePeriodicTickTime(p, k);
      while (tTick <= tStart + 1e-11) {
        k++;
        tTick = this.computePeriodicTickTime(p, k);
      }
      while (tTick <= tEnd + 1e-11) {
        raw.push(tTick);
        k++;
        tTick = this.computePeriodicTickTime(p, k);
        if (!Number.isFinite(p.period) || p.period <= 0) break;
      }
    }
    for (const tbl of this.timeTables) {
      const pts = getTableTimeEventInstants(tbl.cached, tStart, tEnd);
      for (const pt of pts) {
        if (pt > tStart + 1e-11 && pt <= tEnd + 1e-11) {
          raw.push(pt);
        }
      }
    }
    if (raw.length === 0) return raw;
    raw.sort((a, b) => a - b);
    const dedup: number[] = [raw[0]!];
    for (let i = 1; i < raw.length; i++) {
      if (raw[i]! - dedup[dedup.length - 1]! > 1e-11) {
        dedup.push(raw[i]!);
      }
    }
    return dedup;
  }

  /**
   * Event indicator function $g(t)$ for adaptive solvers: crosses from negative to positive
   * at `nextTick = getNextScheduledTickTime()`, returning `>= 1e-7` even when `t` lands
   * exactly on `nextTick` so `bisectEvent` never misses an exact grid hit.
   */
  public evalScheduledClockIndicator(t: number): number {
    const nextTick = this.getNextScheduledTickTime();
    if (!Number.isFinite(nextTick)) return -1;
    if (t < nextTick - 1e-12) {
      return t - nextTick;
    }
    return Math.max(t - nextTick, 1e-7);
  }

  /** Records initial EventClock condition flags at `startTime` (preventing spurious tick at `t=0`). */
  public syncInitialEventClockConditions(valuesByStringId: Float64Array, preValuesByStringId: Float64Array): void {
    for (const p of this.eventClockPartitions) {
      if (p.condExprId === undefined) continue;
      const val = evaluateArenaRuntime(this.arena, p.condExprId, valuesByStringId, preValuesByStringId);
      p.prevCondActive = val !== 0;
    }
  }

  private computePeriodicTickTime(p: ClockPartition, tickIdx: number): number {
    if (p.rationalPeriod && p.rationalOffset) {
      const tNum = p.rationalOffset.num * p.rationalPeriod.den + tickIdx * p.rationalPeriod.num * p.rationalOffset.den;
      const tDen = p.rationalOffset.den * p.rationalPeriod.den;
      return this.startTime + tNum / tDen;
    }
    return this.startTime + p.offset + tickIdx * p.period;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Synchronous Tick Execution
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Returns `0` for removed sampler output aliases (e.g. `shiftSample1.y`) whose clock partition
   * has not ticked yet (`tickCount === 0`), preventing consumer `start` values from leaking before tick 0.
   */
  public getPreFirstTickOutputOverride(rawNameId: number, tickCounts?: Int32Array): number | undefined {
    const pid = this.preFirstTickAliasZeros.get(rawNameId);
    if (pid === undefined) return undefined;
    const ticks = tickCounts ? (tickCounts[pid] ?? 0) : (this.partitions[pid]?.tickCount ?? 0);
    return ticks === 0 ? 0 : undefined;
  }

  /**
   * Executes all periodic clocks scheduled at `startTime` and runs the initial
   * synchronous event-iteration loop (so `hold -> change -> when` chains like
   * `AssignClockToTriggerHold` fire cleanly at `t = startTime`), then latches initial
   * EventClock conditions so conditions already `true` at `startTime` do not fire spuriously.
   */
  public get hasHoldOps(): boolean {
    return this.holdOps.length > 0;
  }

  public getHoldTargetNameIds(): number[] {
    const out: number[] = [];
    for (const h of this.holdOps) {
      for (const tid of h.targetNameIds) out.push(tid);
    }
    return out;
  }

  public registerExecutionBlocks(blocks: ArenaExecutionBlock[]): void {
    if (this.executionBlocksRef !== blocks) {
      this.executionBlocksRef = blocks;
      this.cachedHoldDepBlocks = null;
    }
  }

  private addDirtyNameAndAliases(nid: number, dirty: Set<number>): void {
    if (dirty.has(nid)) return;
    dirty.add(nid);
    if (!this.keepToAliasNameIds) {
      this.keepToAliasNameIds = new Map();
      for (let v = 0; v < this.arena.varCount; v++) {
        if (!this.arena.isVarRemoved(v)) continue;
        let keepId = this.arena.getAlias(v);
        if (keepId <= 0) continue;
        for (let hop = 0; hop < 8; hop++) {
          const kn = this.arena.interner.resolve(keepId);
          const kv = kn ? this.arena.getVarIdxByName(kn) : -1;
          if (kv < 0 || !this.arena.isVarRemoved(kv)) break;
          const next = this.arena.getAlias(kv);
          if (next <= 0 || next === keepId) break;
          keepId = next;
        }
        const aliasId = this.arena.getVarNameId(v);
        if (aliasId >= 0) {
          let arr = this.keepToAliasNameIds.get(keepId);
          if (!arr) {
            arr = [];
            this.keepToAliasNameIds.set(keepId, arr);
          }
          arr.push(aliasId);
        }
      }
    }
    const aliases = this.keepToAliasNameIds.get(nid);
    if (aliases) {
      for (const a of aliases) dirty.add(a);
    }
  }

  private exprDependsOnAny(exprId: number, dirty: Set<number>): boolean {
    if (exprId < 0) return false;
    const k = this.arena.getExprKind(exprId);
    if (k === ExprKind.Name) return dirty.has(this.arena.getExprData1(exprId));
    if (k === ExprKind.Pre) return this.exprDependsOnAny(this.arena.getExprData1(exprId), dirty);
    if (k === ExprKind.Der) {
      const inner = this.arena.getExprData1(exprId);
      if (inner >= 0 && this.arena.getExprKind(inner) === ExprKind.Name) {
        const innerName = this.arena.interner.resolve(this.arena.getExprData1(inner));
        if (innerName) {
          return dirty.has(this.arena.interner.intern(`der(${innerName})`));
        }
      }
      return false;
    }
    if (k === ExprKind.Unary || k === ExprKind.Negate) {
      return this.exprDependsOnAny(this.arena.getExprLeft(exprId), dirty);
    }
    if (k === ExprKind.Binary) {
      return (
        this.exprDependsOnAny(this.arena.getExprLeft(exprId), dirty) ||
        this.exprDependsOnAny(this.arena.getExprRight(exprId), dirty)
      );
    }
    if (k === ExprKind.IfElse) {
      return (
        this.exprDependsOnAny(this.arena.getExprData1(exprId), dirty) ||
        this.exprDependsOnAny(this.arena.getExprLeft(exprId), dirty) ||
        this.exprDependsOnAny(this.arena.getExprRight(exprId), dirty)
      );
    }
    if (k === ExprKind.Call) {
      const argc = this.arena.getExprRight(exprId);
      const fst = this.arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        if (this.exprDependsOnAny(a === 0 ? fst : this.arena.getExprLeft(exprId + a), dirty)) return true;
      }
      return false;
    }
    if (k === ExprKind.Subscript) {
      if (this.exprDependsOnAny(this.arena.getExprData1(exprId), dirty)) return true;
      const fst = this.arena.getExprLeft(exprId);
      const rawCnt = this.arena.getExprRight(exprId);
      const argc = rawCnt > 0 && rawCnt !== 0xffffffff ? rawCnt : fst >= 0 && fst !== 0xffffffff ? 1 : 0;
      for (let a = 0; a < argc; a++) {
        if (this.exprDependsOnAny(a === 0 ? fst : this.arena.getExprLeft(exprId + a), dirty)) return true;
      }
      return false;
    }
    if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
      const len = this.arena.getExprData1(exprId);
      const fst = this.arena.getExprLeft(exprId);
      for (let a = 0; a < len; a++) {
        if (this.exprDependsOnAny(a === 0 ? fst : this.arena.getExprLeft(exprId + a), dirty)) return true;
      }
      return false;
    }
    return false;
  }

  private getHoldDependentBlocks(): Array<{ nameId: number; exprId: number }> {
    if (this.cachedHoldDepBlocks) return this.cachedHoldDepBlocks;
    const deps: Array<{ nameId: number; exprId: number }> = [];
    if (!this.executionBlocksRef || this.holdOps.length === 0) {
      this.cachedHoldDepBlocks = deps;
      return deps;
    }
    const dirty = new Set<number>();
    const directHoldTargets = new Set<number>();
    for (const h of this.holdOps) {
      for (const tid of h.targetNameIds) {
        directHoldTargets.add(tid);
        this.addDirtyNameAndAliases(tid, dirty);
      }
    }
    for (const blk of this.executionBlocksRef) {
      if (blk.type !== "single") continue;
      const nid = this.arena.getVarNameId(blk.varIdx);
      if (directHoldTargets.has(nid) || this.holdExprIds.has(blk.exprId)) {
        const slotId = this.holdSlotByExprId.get(blk.exprId);
        if (slotId !== undefined && !directHoldTargets.has(nid)) {
          directHoldTargets.add(nid);
          this.addDirtyNameAndAliases(nid, dirty);
        }
        continue;
      }
      if (this.exprDependsOnAny(blk.exprId, dirty)) {
        deps.push({ nameId: nid, exprId: blk.exprId });
        this.addDirtyNameAndAliases(nid, dirty);
      }
    }
    this.cachedHoldDepBlocks = deps;
    return deps;
  }

  /**
   * Restores any `hold(...)` target variables overwritten to `0` by WASM flat bytecode
   * evaluation (`sim_evalFlatBytecode`) and re-evaluates topologically dependent continuous
   * scalar blocks so downstream algebraics and `der(...)` inputs stay consistent.
   */
  public syncHoldTargetsAndDependents(valuesByStringId: Float64Array, preValuesByStringId?: Float64Array): boolean {
    if (this.holdOps.length === 0) return false;
    let changed = false;
    for (const h of this.holdOps) {
      const heldVal = valuesByStringId[h.holdSlotId] ?? 0;
      for (const tid of h.targetNameIds) {
        if (valuesByStringId[tid] !== heldVal) {
          valuesByStringId[tid] = heldVal;
          changed = true;
        }
      }
    }
    if (!changed) return false;
    const depBlocks = this.getHoldDependentBlocks();
    const pre = preValuesByStringId ?? this.preValuesRef ?? valuesByStringId;
    for (const b of depBlocks) {
      valuesByStringId[b.nameId] = evaluateArenaRuntime(this.arena, b.exprId, valuesByStringId, pre);
    }
    return true;
  }

  public executeAtStart(
    startTime: number,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    callbacks: ClockedEventHostCallbacks,
  ): void {
    this.syncHoldTargetsAndDependents(valuesByStringId, preValuesByStringId);
    this.stepAtEventTime(startTime, valuesByStringId, preValuesByStringId, callbacks, -1, 1, true);
  }

  /**
   * Executes any scheduled periodic clocks due at `t` AND any EventClocks whose condition
   * experienced a rising edge, iterating with continuous `evaluateBlocks` and `processWhenClauses`
   * until all synchronous event-chain reactions (`ClockToBoolean`, `AssignClockToTriggerHold`, etc.)
   * converge.
   *
   * Returns `true` if any clock partition ticked.
   */
  private shouldFireEventDerivedPartition(p: ClockPartition, duePartitionIds: Set<number>): boolean {
    if (p.scheduleKind !== "eventDerived" || p.parentPartitionId === undefined) return false;
    if (!duePartitionIds.has(p.parentPartitionId)) return false;
    const parent = this.partitions[p.parentPartitionId]!;
    // parent.tickCount hasn't incremented yet, so parent.tickCount is the 0-based index of this tick
    if (p.parentOp === "subSample") {
      const factor = Math.max(1, p.parentArg1);
      return parent.tickCount % factor === 0;
    }
    if (p.parentOp === "shiftSample") {
      const den = Math.max(1, p.parentArg2);
      const shiftTicks = Math.floor(Math.max(0, p.parentArg1) / den);
      return parent.tickCount >= shiftTicks;
    }
    return false;
  }

  private evalCallbacksBlocksAndPre(
    callbacks: ClockedEventHostCallbacks,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
  ): void {
    callbacks.evaluateBlocks(valuesByStringId);
    this.syncHoldTargetsAndDependents(valuesByStringId, preValuesByStringId);
    solveDiscretePreLoopEqs(this.arena, valuesByStringId, preValuesByStringId);
    callbacks.evaluateDerivativeEquations(valuesByStringId);
  }

  public stepAtEventTime(
    t: number,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    callbacks: ClockedEventHostCallbacks,
    triggeredEventIdx = -1,
    dir: 1 | -1 = 1,
    allowEventClocks = true,
    triggeredIndicatorExprId = -1,
    simultaneousTriggers?: ReadonlyArray<{ exprId: number; dir: 1 | -1 }>,
  ): boolean {
    this.preValuesRef = preValuesByStringId;
    let anyPartitionTicked = false;

    if (!this.preTickContinuousEnv || this.preTickContinuousEnv.length !== valuesByStringId.length) {
      this.preTickContinuousEnv = new Float64Array(valuesByStringId.length);
    }

    let didProbeNearZero = false;
    for (let iter = 0; iter < 12; iter++) {
      let tableUpdatedOnBreak = false;
      if (iter === 0 && this.timeTables.length > 0) {
        const hadDueTable = this.timeTables.some((tbl) => t >= tbl.nextBreakpointTime - 1e-9);
        this.syncTimeTablesAtTime(t, valuesByStringId, true);
        if (hadDueTable) {
          callbacks.evaluateBlocks(valuesByStringId);
          this.syncHoldTargetsAndDependents(valuesByStringId, preValuesByStringId);
          tableUpdatedOnBreak = true;
        }
      }

      // Snapshot continuous state BEFORE any clocked hold updates in this event iteration
      this.preTickContinuousEnv.set(valuesByStringId);

      const duePartitionIds = new Set<number>();

      // 1. Scheduled periodic partitions (checked on iter 0)
      if (iter === 0) {
        for (const p of this.partitions) {
          if (p.scheduleKind === "periodic" && t >= p.nextTickTime - 1e-9) {
            duePartitionIds.add(p.id);
          }
        }
      }

      // 2. EventClocks (rising edge false -> true); defer near-zero boundary probes until direct cascades settle
      const probeEnvs = new Map<number, Float64Array>();
      const nearZeroCandidates: ClockPartition[] = [];
      if (allowEventClocks) {
        for (const p of this.eventClockPartitions) {
          if (p.condExprId === undefined) continue;
          let condActive = evaluateArenaRuntime(this.arena, p.condExprId, valuesByStringId, preValuesByStringId) !== 0;
          let matchedTriggerDir: 0 | 1 | -1 = 0;
          if (!condActive && iter === 0 && triggeredEventIdx >= 0) {
            matchedTriggerDir = this.findMatchingTriggeredIndicatorDir(
              p.condExprId,
              triggeredIndicatorExprId,
              dir,
              simultaneousTriggers,
            );
            if (matchedTriggerDir !== 0) {
              condActive = this.evalBooleanCondAtEventRoot(
                p.condExprId,
                valuesByStringId,
                preValuesByStringId,
                matchedTriggerDir,
              );
            }
          }
          if (
            !condActive &&
            !p.prevCondActive &&
            !didProbeNearZero &&
            triggeredEventIdx >= 0 &&
            (matchedTriggerDir !== 0 ||
              this.findMatchingTriggeredIndicatorDir(
                p.condExprId,
                triggeredIndicatorExprId,
                dir,
                simultaneousTriggers,
              ) !== 0) &&
            this.condIsNearZeroBoundary(p.condExprId, valuesByStringId, preValuesByStringId, 1e-5)
          ) {
            nearZeroCandidates.push(p);
          }
          if (condActive && !p.prevCondActive) {
            duePartitionIds.add(p.id);
          }
          p.prevCondActive = condActive;
        }
      }

      // 3. Propagate event-derived partitions (e.g. subSample/shiftSample(eventClock, ...))
      for (const pid of this.topoOrder) {
        const p = this.partitions[pid]!;
        if (this.shouldFireEventDerivedPartition(p, duePartitionIds)) {
          duePartitionIds.add(p.id);
        }
      }

      if (duePartitionIds.size === 0 && nearZeroCandidates.length > 0 && !didProbeNearZero) {
        didProbeNearZero = true;
        for (const p of nearZeroCandidates) {
          if (
            p.condExprId !== undefined &&
            this.condIsNearZeroBoundary(p.condExprId, valuesByStringId, preValuesByStringId, 1e-5)
          ) {
            const pEnv = this.probeCondRightOfRoot(p.condExprId, t, valuesByStringId, preValuesByStringId, callbacks);
            if (pEnv) {
              probeEnvs.set(p.id, pEnv);
              duePartitionIds.add(p.id);
              p.prevCondActive = true;
            }
          }
        }
        for (const pid of this.topoOrder) {
          const p = this.partitions[pid]!;
          if (this.shouldFireEventDerivedPartition(p, duePartitionIds)) {
            duePartitionIds.add(p.id);
          }
        }
      }

      if (duePartitionIds.size === 0) {
        if (iter === 0) {
          // Even if no clock ticked, process continuous when-clauses (and propagate any table breakpoint)
          callbacks.processWhenClauses(valuesByStringId);
          if (tableUpdatedOnBreak) {
            callbacks.evaluateBlocks(valuesByStringId);
            this.syncHoldTargetsAndDependents(valuesByStringId, preValuesByStringId);
            callbacks.evaluateDerivativeEquations(valuesByStringId);
            callbacks.bumpDiscreteEventEpoch();
          }
        }
        break;
      }

      anyPartitionTicked = true;

      // 4. Execute all due partitions in topological producer -> consumer order
      const savedPreContEnv: Float64Array | null = this.preTickContinuousEnv;
      for (const pid of this.topoOrder) {
        if (!duePartitionIds.has(pid)) continue;
        const p = this.partitions[pid]!;
        const pProbeEnv = probeEnvs.get(pid);
        if (pProbeEnv) this.preTickContinuousEnv = pProbeEnv;
        try {
          this.executePartitionTick(p, t, valuesByStringId, preValuesByStringId);
        } finally {
          this.preTickContinuousEnv = savedPreContEnv;
        }
      }

      // 5. Update continuous hold slots and target variables
      let holdUpdated = false;
      for (const h of this.holdOps) {
        const pid = this.findHoldSourcePartitionId(h);
        if (pid !== undefined && duePartitionIds.has(pid)) {
          const heldVal = this.evalClockedExpr(
            h.arg0ExprId,
            this.partitions[pid]!,
            valuesByStringId,
            preValuesByStringId,
          );
          valuesByStringId[h.holdSlotId] = heldVal;
          for (const tid of h.targetNameIds) {
            valuesByStringId[tid] = heldVal;
          }
          holdUpdated = true;
        }
      }

      if (holdUpdated) {
        callbacks.bumpDiscreteEventEpoch();
      }

      // 6. Re-evaluate continuous algebraic equations & derivatives with new hold values
      this.evalCallbacksBlocksAndPre(callbacks, valuesByStringId, preValuesByStringId);

      // 7. Process continuous when-clauses (e.g. TriggeredSampler in AssignClockToTriggerHold)
      const when1Res = callbacks.processWhenClauses(valuesByStringId);
      const when1Fired = when1Res === undefined ? true : Boolean(when1Res);
      if (when1Fired) {
        this.evalCallbacksBlocksAndPre(callbacks, valuesByStringId, preValuesByStringId);
      }

      // 8. Commit pre-values and settle continuous pre()/change() feedback (e.g. InputMemory SR flip-flops
      //    in Logical clocks, and resetting change(hold) back to false before next event iteration)
      const commitLen = Math.min(preValuesByStringId.length, valuesByStringId.length);
      let preChanged = false;
      if (this.hasContinuousPreOrChange) {
        for (let i = 0; i < commitLen; i++) {
          const v = valuesByStringId[i]!;
          if (preValuesByStringId[i] !== v) {
            preValuesByStringId[i] = v;
            preChanged = true;
          }
        }
      } else {
        preValuesByStringId.set(
          commitLen === valuesByStringId.length ? valuesByStringId : valuesByStringId.subarray(0, commitLen),
        );
      }
      if ((preChanged && this.hasContinuousPreOrChange) || when1Fired) {
        this.evalCallbacksBlocksAndPre(callbacks, valuesByStringId, preValuesByStringId);
        const when2Res = callbacks.processWhenClauses(valuesByStringId);
        if (when2Res === undefined || Boolean(when2Res)) {
          this.evalCallbacksBlocksAndPre(callbacks, valuesByStringId, preValuesByStringId);
        }
      }
    }

    return anyPartitionTicked;
  }

  private findHoldSourcePartitionId(h: HoldOpRecord): number | undefined {
    const pid = findExprPartitionId(this.arena, h.arg0ExprId, this.varToPartition);
    if (pid !== undefined) return pid;
    return undefined;
  }

  private executePartitionTick(
    p: ClockPartition,
    t: number,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
  ): void {
    // 1. Update interval for non-periodic / event-derived clocks
    if (p.scheduleKind === "event" || p.scheduleKind === "eventDerived") {
      if (p.tickCount > 0 && Number.isFinite(p.lastTickTime)) {
        p.currentInterval = Math.max(0, t - p.lastTickTime);
      } else {
        p.currentInterval = p.startInterval;
      }
    }

    const dt = p.currentInterval;
    const prevTimeInEnv = valuesByStringId[this.timeId] ?? t;
    const prevPreTime = this.preTickContinuousEnv ? (this.preTickContinuousEnv[this.timeId] ?? t) : t;
    const exactEvalTime =
      p.scheduleKind === "periodic" && Number.isFinite(p.nextTickTime)
        ? p.nextTickTime
        : this.preTickContinuousEnv
          ? (this.preTickContinuousEnv[this.timeId] ?? t)
          : t;
    valuesByStringId[this.timeId] = exactEvalTime;
    if (this.preTickContinuousEnv) {
      this.preTickContinuousEnv[this.timeId] = exactEvalTime;
    }

    // 1b. Snapshot prior committed tick values into prevValues before executing this tick
    //     so cross-partition `previous(...)` calls after this tick still observe tick k-1.
    if (p.tickCount > 0) {
      p.prevValues.set(p.latestValues);
    }

    // 2. Load ExplicitEuler discretized continuous states BEFORE algebraic solve
    const isImplicitEuler = p.solverMethod === "ImplicitEuler" || p.solverMethod === "Trapezoidal";
    if (!isImplicitEuler || p.tickCount === 0) {
      for (let i = 0; i < p.discretizedStates.length; i++) {
        const ds = p.discretizedStates[i]!;
        if (p.tickCount === 0) {
          valuesByStringId[ds.stateNameId] = ds.startVal;
        } else {
          const prevX = p.prevValues[p.varIdxs.indexOf(ds.stateVarIdx)] ?? ds.startVal;
          const prevDer = p.prevDerValues[i] ?? 0;
          valuesByStringId[ds.stateNameId] = prevX + prevDer * dt;
        }
      }
    }

    // 3. Execute partition BLT steps
    for (const step of p.steps) {
      if (step.kind === "assign") {
        // If discretized state in ExplicitEuler (or tick 0 ImplicitEuler), skip overwriting state from implicit eq
        if (this.discretizedStateVars.has(step.varIdx) && (!isImplicitEuler || p.tickCount === 0)) {
          continue;
        }
        const elemIdx0 = parseScalarArraySuffix0(this.arena, step.varNameId);
        const lhsName = this.arena.interner.resolve(step.varNameId) ?? "";
        const dotIdx = lhsName.lastIndexOf(".");
        const prevPrefix = this.activeCompPrefix;
        this.activeCompPrefix = dotIdx >= 0 ? lhsName.slice(0, dotIdx + 1) : "";
        let val = 0;
        try {
          val =
            elemIdx0 >= 0 && exprHasVectorResult(this.arena, step.exprId)
              ? this.evalClockedVectorElem(step.exprId, elemIdx0, p, valuesByStringId, preValuesByStringId)
              : this.evalClockedExpr(step.exprId, p, valuesByStringId, preValuesByStringId);
        } finally {
          this.activeCompPrefix = prevPrefix;
        }
        valuesByStringId[step.varNameId] = Number.isFinite(val) ? val : 0;
      } else if (step.kind === "tuple") {
        this.executeTupleCallStep(step.targetNameIds, step.rhsExprId, p, valuesByStringId, preValuesByStringId);
      } else if (step.kind === "if") {
        this.executeIfEqStep(step.meta, p, valuesByStringId, preValuesByStringId);
      } else if (step.kind === "call") {
        this.evalClockedExpr(step.callExprId, p, valuesByStringId, preValuesByStringId);
      } else if (step.kind === "system") {
        this.solveClockedSystemStep(step, p, valuesByStringId, preValuesByStringId, dt, isImplicitEuler);
      }
    }

    // 4. Handle ImplicitEuler discretized state update if not already inside a system block
    if (isImplicitEuler && p.tickCount > 0 && p.discretizedStates.length > 0) {
      // Check if any discretized state wasn't updated via a system block (e.g. decoupled der(x) = f(u)):
      // Fixed-point / Newton iteration on discretized state equations + algebraic steps
      const maxImplicitIters = 12;
      for (let imp = 0; imp < maxImplicitIters; imp++) {
        let maxChange = 0;
        for (let i = 0; i < p.discretizedStates.length; i++) {
          const ds = p.discretizedStates[i]!;
          const prevX = p.prevValues[p.varIdxs.indexOf(ds.stateVarIdx)] ?? ds.startVal;
          const curDer = valuesByStringId[ds.derNameId] ?? 0;
          const nextX =
            p.solverMethod === "Trapezoidal"
              ? prevX + 0.5 * ((p.prevDerValues[i] ?? 0) + curDer) * dt
              : prevX + curDer * dt;
          const oldX = valuesByStringId[ds.stateNameId] ?? 0;
          maxChange = Math.max(maxChange, Math.abs(nextX - oldX));
          valuesByStringId[ds.stateNameId] = nextX;
        }
        if (maxChange < 1e-12 && imp > 0) break;
        for (const step of p.steps) {
          if (step.kind === "assign" && !this.discretizedStateVars.has(step.varIdx)) {
            const val = this.evalClockedExpr(step.exprId, p, valuesByStringId, preValuesByStringId);
            valuesByStringId[step.varNameId] = Number.isFinite(val) ? val : 0;
          } else if (step.kind === "system") {
            this.solveClockedSystemStep(step, p, valuesByStringId, preValuesByStringId, dt, isImplicitEuler);
          }
        }
      }
    }

    // 5. Commit latestValues, prevDerValues, tickCount, nextTickTime
    for (let i = 0; i < p.varNameIds.length; i++) {
      const val = valuesByStringId[p.varNameIds[i]!] ?? 0;
      p.latestValues[i] = val;
    }
    for (let i = 0; i < p.discretizedStates.length; i++) {
      p.prevDerValues[i] = valuesByStringId[p.discretizedStates[i]!.derNameId] ?? 0;
    }
    p.tickCount++;
    p.lastTickTime = exactEvalTime;
    valuesByStringId[this.timeId] = prevTimeInEnv;
    if (this.preTickContinuousEnv) {
      this.preTickContinuousEnv[this.timeId] = prevPreTime;
    }
    if (p.scheduleKind === "periodic") {
      p.nextTickTime = this.computePeriodicTickTime(p, p.tickCount);
    }
  }

  private executeIfEqStep(
    meta: NonNullable<ReturnType<DAEBuilder["getIfEquationMeta"]>>,
    p: ClockPartition,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
  ): void {
    let chosenBody = meta.elseEquations ?? [];
    if (this.evalClockedExpr(meta.conditionExprId, p, valuesByStringId, preValuesByStringId) !== 0) {
      chosenBody = meta.thenEquations;
    } else {
      for (const ec of meta.elseIfClauses) {
        if (this.evalClockedExpr(ec.conditionExprId, p, valuesByStringId, preValuesByStringId) !== 0) {
          chosenBody = ec.bodyEquations;
          break;
        }
      }
    }
    for (const bEq of chosenBody) {
      if (bEq.lhsExprId >= 0 && this.arena.getExprKind(bEq.lhsExprId) === ExprKind.Name) {
        const nameId = this.arena.getExprData1(bEq.lhsExprId);
        const val = this.evalClockedExpr(bEq.rhsExprId, p, valuesByStringId, preValuesByStringId);
        valuesByStringId[nameId] = Number.isFinite(val) ? val : 0;
      }
    }
  }

  private evalContinuousArgFlat(
    exprId: number,
    contEnv: Float64Array,
    preEnv: Float64Array | undefined,
    out: number[],
  ): void {
    if (exprId < 0) {
      out.push(0);
      return;
    }
    const k = this.arena.getExprKind(exprId);
    if (k === ExprKind.Name) {
      if (this.tryPushArrayName(this.arena.getExprData1(exprId), contEnv, out)) return;
      out.push(this.evalContinuousArgExpr(exprId, contEnv, preEnv));
      return;
    }
    if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
      const count = this.arena.getExprData1(exprId);
      const first = this.arena.getExprLeft(exprId);
      for (let i = 0; i < count; i++) {
        this.evalContinuousArgFlat(i === 0 ? first : this.arena.getExprLeft(exprId + i), contEnv, preEnv, out);
      }
      return;
    }
    out.push(this.evalContinuousArgExpr(exprId, contEnv, preEnv));
  }

  private executeTupleCallStep(
    targetNameIds: number[],
    rhsExprId: number,
    p: ClockPartition,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
  ): void {
    if (rhsExprId < 0 || this.arena.getExprKind(rhsExprId) !== ExprKind.Call) return;
    const funcNameId = this.arena.getExprData1(rhsExprId);
    const rawName = this.arena.interner.resolve(funcNameId) ?? "";
    const cleanName = rawName.replace(/^\.+/, "");
    const shortName = cleanName.includes(".") ? cleanName.slice(cleanName.lastIndexOf(".") + 1) : cleanName;
    const argc = this.arena.getExprRight(rhsExprId);
    const firstArg = this.arena.getExprLeft(rhsExprId);

    const fnArena =
      this.arena.functions?.get(funcNameId) ??
      this.arena.getFunction?.(funcNameId) ??
      this.arena.getFunction?.(rawName) ??
      this.arena.getFunction?.(cleanName) ??
      this.arena.getFunction?.(shortName);

    if (!fnArena) {
      if (cleanName === "sample" && argc >= 1) {
        const contEnv = this.preTickContinuousEnv ?? valuesByStringId;
        const flatVals: number[] = [];
        this.evalContinuousArgFlat(firstArg, contEnv, preValuesByStringId ?? this.preValuesRef, flatVals);
        for (let k = 0; k < targetNameIds.length && k < flatVals.length; k++) {
          const tId = targetNameIds[k]!;
          if (tId >= 0) valuesByStringId[tId] = Number.isFinite(flatVals[k]) ? flatVals[k]! : 0;
        }
        return;
      }
      if (
        (cleanName === "subSample" ||
          cleanName === "superSample" ||
          cleanName === "shiftSample" ||
          cleanName === "backSample") &&
        argc >= 1
      ) {
        const edge = this.edgeOpByExprId.get(rhsExprId);
        if (edge && edge.op === "backSample" && this.partitions[edge.srcPartitionId]!.tickCount === 0) {
          for (const tId of targetNameIds) {
            if (tId >= 0) valuesByStringId[tId] = edge.defaultStart;
          }
          return;
        }
        const srcP = edge ? this.partitions[edge.srcPartitionId]! : p;
        const flatVals: number[] = [];
        this.evalClockedArgFlat(
          edge ? edge.arg0ExprId : firstArg,
          srcP,
          valuesByStringId,
          preValuesByStringId,
          flatVals,
        );
        for (let k = 0; k < targetNameIds.length && k < flatVals.length; k++) {
          const tId = targetNameIds[k]!;
          if (tId >= 0) valuesByStringId[tId] = Number.isFinite(flatVals[k]) ? flatVals[k]! : 0;
        }
      }
      return;
    }

    const flatArgs: number[] = [];
    for (let a = 0; a < argc; a++) {
      const argId = a === 0 ? firstArg : this.arena.getExprLeft(rhsExprId + a);
      this.evalClockedArgFlat(argId, p, valuesByStringId, preValuesByStringId, flatArgs);
    }

    const { flatOutputs } = invokeArenaFnWithArrays(fnArena, flatArgs, this.arena, cleanName);
    for (let k = 0; k < targetNameIds.length && k < flatOutputs.length; k++) {
      const tId = targetNameIds[k]!;
      if (tId >= 0) {
        valuesByStringId[tId] = flatOutputs[k] ?? 0;
      }
    }
  }

  private tryPushPreviousArrayName(nameId: number, p: ClockPartition, out: number[]): boolean {
    const elemIdxs = resolveScalarizedArrayVarIdxs(this.arena, nameId);
    if (elemIdxs.length === 0) return false;
    for (const ev of elemIdxs) {
      const nid = this.arena.getVarNameId(ev);
      const localIdx = p.varNameIds.indexOf(nid);
      out.push(
        localIdx >= 0
          ? p.tickCount === 0
            ? p.startValues[localIdx]!
            : p.prevValues[localIdx]!
          : evalVarStartValue(this.arena, ev, this.parameters),
      );
    }
    return true;
  }

  private tryPushArrayName(nameId: number, valuesByStringId: Float64Array, out: number[]): boolean {
    const elemIdxs = resolveScalarizedArrayVarIdxs(this.arena, nameId);
    if (elemIdxs.length === 0) return false;
    for (const ev of elemIdxs) {
      out.push(valuesByStringId[this.arena.getVarNameId(ev)] ?? 0);
    }
    return true;
  }

  private evalClockedArgFlat(
    exprId: number,
    p: ClockPartition,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    out: number[],
  ): void {
    if (exprId < 0) {
      out.push(0);
      return;
    }
    const k = this.arena.getExprKind(exprId);
    if (k === ExprKind.Call && this.arena.interner.resolve(this.arena.getExprData1(exprId)) === "previous") {
      const inner = this.arena.getExprLeft(exprId);
      if (inner >= 0 && this.arena.getExprKind(inner) === ExprKind.ArrayCtor) {
        const count = this.arena.getExprData1(inner);
        const first = this.arena.getExprLeft(inner);
        for (let i = 0; i < count; i++) {
          const elemId = i === 0 ? first : this.arena.getExprLeft(inner + i);
          out.push(this.evalPreviousExpr(elemId, p));
        }
        return;
      }
      if (inner >= 0 && this.arena.getExprKind(inner) === ExprKind.Name) {
        if (this.tryPushPreviousArrayName(this.arena.getExprData1(inner), p, out)) return;
      }
    }
    if (k === ExprKind.Name) {
      if (this.tryPushArrayName(this.arena.getExprData1(exprId), valuesByStringId, out)) return;
    }
    if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
      const count = this.arena.getExprData1(exprId);
      const first = this.arena.getExprLeft(exprId);
      for (let i = 0; i < count; i++) {
        this.evalClockedArgFlat(
          i === 0 ? first : this.arena.getExprLeft(exprId + i),
          p,
          valuesByStringId,
          preValuesByStringId,
          out,
        );
      }
      return;
    }
    out.push(this.evalClockedExpr(exprId, p, valuesByStringId, preValuesByStringId));
  }

  private solveClockedSystemStep(
    step: Extract<PartitionStep, { kind: "system" }>,
    p: ClockPartition,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    _dt: number,
    _isImplicitEuler: boolean,
  ): void {
    const m = step.varNameIds.length;
    if (m === 0) return;
    const x = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      x[i] = valuesByStringId[step.varNameIds[i]!] ?? 0;
    }
    const R = new Float64Array(m);
    const J = new Float64Array(m * m);
    const piv = new Int32Array(m);

    const evalRes = (resVec: Float64Array) => {
      for (let i = 0; i < m; i++) {
        const re = step.resExprs[i]!;
        if ("lhs" in re) {
          const lv = this.evalClockedExpr(re.lhs, p, valuesByStringId, preValuesByStringId);
          const rv = this.evalClockedExpr(re.rhs, p, valuesByStringId, preValuesByStringId);
          resVec[i] = lv - rv;
        } else {
          resVec[i] = 0;
        }
      }
    };

    for (let iter = 0; iter < 20; iter++) {
      for (let i = 0; i < m; i++) valuesByStringId[step.varNameIds[i]!] = x[i]!;
      evalRes(R);
      let maxR = 0;
      for (let i = 0; i < m; i++) maxR = Math.max(maxR, Math.abs(R[i]!));
      if (maxR < 1e-10) break;

      for (let j = 0; j < m; j++) {
        const xj = x[j]!;
        const eps = 1e-8 * Math.max(1.0, Math.abs(xj));
        valuesByStringId[step.varNameIds[j]!] = xj + eps;
        const Rpert = new Float64Array(m);
        evalRes(Rpert);
        valuesByStringId[step.varNameIds[j]!] = xj;
        for (let i = 0; i < m; i++) {
          J[i * m + j] = (Rpert[i]! - R[i]!) / eps;
        }
      }

      const rhsNeg = new Float64Array(m);
      for (let i = 0; i < m; i++) rhsNeg[i] = -R[i]!;
      const fact = luFactorFlat(J, m, piv);
      luSolveFlat(fact, rhsNeg);
      let ok = true;
      for (let i = 0; i < m; i++) {
        if (!Number.isFinite(rhsNeg[i]!)) {
          ok = false;
          break;
        }
      }
      if (!ok) break;
      for (let i = 0; i < m; i++) x[i]! += rhsNeg[i]!;
    }
    for (let i = 0; i < m; i++) {
      valuesByStringId[step.varNameIds[i]!] = Number.isFinite(x[i]!) ? x[i]! : 0;
    }
  }

  /** Evaluates an expression inside clocked partition `p`. */
  public evalClockedExpr(
    exprId: number,
    p: ClockPartition,
    valuesByStringId: Float64Array,
    preValuesByStringId?: Float64Array,
  ): number {
    if (exprId < 0) return 0;
    const k = this.arena.getExprKind(exprId);
    switch (k) {
      case ExprKind.RealLiteral:
        return this.arena.getExprRealValue(exprId);
      case ExprKind.IntLiteral:
      case ExprKind.BoolLiteral:
      case ExprKind.EnumLiteral:
        return this.arena.getExprData1(exprId);
      case ExprKind.StringLiteral:
        return 0;
      case ExprKind.Name: {
        const nid = this.arena.getExprData1(exprId);
        if (this.activeCompPrefix) {
          const nameStr = this.arena.interner.resolve(nid);
          if (nameStr && nameStr.startsWith("seedIn[")) {
            const suffix = nameStr.slice("seedIn".length);
            const mappedNid = this.arena.interner.intern(`${this.activeCompPrefix}seedState${suffix}`);
            const localIdx = p.varNameIds.indexOf(mappedNid);
            if (localIdx >= 0) {
              return p.tickCount === 0 ? p.startValues[localIdx]! : p.prevValues[localIdx]!;
            }
          }
        }
        return valuesByStringId[nid] ?? 0;
      }
      case ExprKind.Der: {
        const inner = this.arena.getExprData1(exprId);
        if (this.arena.getExprKind(inner) === ExprKind.Name) {
          const innerName = this.arena.interner.resolve(this.arena.getExprData1(inner));
          if (innerName) {
            return valuesByStringId[this.arena.interner.intern(`der(${innerName})`)] ?? 0;
          }
        }
        return 0;
      }
      case ExprKind.Negate:
        return -this.evalClockedExpr(this.arena.getExprLeft(exprId), p, valuesByStringId, preValuesByStringId);
      case ExprKind.Unary: {
        const op = this.arena.getExprData1(exprId);
        const v = this.evalClockedExpr(this.arena.getExprLeft(exprId), p, valuesByStringId, preValuesByStringId);
        if (op === UnaryOp.Negate) return -v;
        if (op === UnaryOp.Not) return v === 0 ? 1 : 0;
        return v;
      }
      case ExprKind.Binary: {
        const op = this.arena.getExprData1(exprId) as BinOp;
        const l = this.evalClockedExpr(this.arena.getExprLeft(exprId), p, valuesByStringId, preValuesByStringId);
        const r = this.evalClockedExpr(this.arena.getExprRight(exprId), p, valuesByStringId, preValuesByStringId);
        switch (op) {
          case BinOp.Add:
          case BinOp.ElemAdd:
            return l + r;
          case BinOp.Sub:
          case BinOp.ElemSub:
            return l - r;
          case BinOp.Mul:
          case BinOp.ElemMul:
            return l * r;
          case BinOp.Div:
          case BinOp.ElemDiv:
            return r !== 0 ? l / r : 0;
          case BinOp.Pow:
          case BinOp.ElemPow:
            return Math.pow(l, r);
          case BinOp.And:
            return l !== 0 && r !== 0 ? 1 : 0;
          case BinOp.Or:
            return l !== 0 || r !== 0 ? 1 : 0;
          case BinOp.Lt:
            return l < r ? 1 : 0;
          case BinOp.Lte:
            return l <= r ? 1 : 0;
          case BinOp.Gt:
            return l > r ? 1 : 0;
          case BinOp.Gte:
            return l >= r ? 1 : 0;
          case BinOp.Eq:
            return l === r ? 1 : 0;
          case BinOp.Neq:
            return l !== r ? 1 : 0;
          default:
            return 0;
        }
      }
      case ExprKind.IfElse: {
        const c = this.evalClockedExpr(this.arena.getExprData1(exprId), p, valuesByStringId, preValuesByStringId);
        return c !== 0
          ? this.evalClockedExpr(this.arena.getExprLeft(exprId), p, valuesByStringId, preValuesByStringId)
          : this.evalClockedExpr(this.arena.getExprRight(exprId), p, valuesByStringId, preValuesByStringId);
      }
      case ExprKind.Call: {
        const fnName = this.arena.interner.resolve(this.arena.getExprData1(exprId)) ?? "";
        const argc = this.arena.getExprRight(exprId);
        const firstArg = this.arena.getExprLeft(exprId);

        if (fnName === "previous" && argc >= 1) {
          return this.evalPreviousExpr(firstArg, p);
        }
        if (fnName === "sample") {
          const sRec = this.sampleOpByExprId.get(exprId);
          const uExpr = sRec ? sRec.arg0ExprId : firstArg;
          const contEnv = this.preTickContinuousEnv ?? valuesByStringId;
          return this.evalContinuousArgExpr(uExpr, contEnv, preValuesByStringId ?? this.preValuesRef);
        }
        if (fnName === "subSample" || fnName === "superSample" || fnName === "shiftSample" || fnName === "backSample") {
          const edge = this.edgeOpByExprId.get(exprId);
          if (edge) {
            const srcP = this.partitions[edge.srcPartitionId]!;
            if (edge.op === "backSample" && srcP.tickCount === 0) {
              return edge.defaultStart;
            }
            return this.evalLatestInPartition(edge.arg0ExprId, srcP, valuesByStringId);
          }
          return argc >= 1 ? this.evalClockedExpr(firstArg, p, valuesByStringId, preValuesByStringId) : 0;
        }
        if (fnName === "firstTick") {
          let targetP = p;
          if (argc >= 1) {
            const argPid = findExprPartitionId(this.arena, firstArg, this.varToPartition);
            if (argPid !== undefined) targetP = this.partitions[argPid]!;
          }
          return targetP.tickCount === 0 ? 1 : 0;
        }
        if (fnName === "interval") {
          let targetP = p;
          if (argc >= 1) {
            const argPid = findExprPartitionId(this.arena, firstArg, this.varToPartition);
            if (argPid !== undefined) targetP = this.partitions[argPid]!;
          }
          return targetP.currentInterval;
        }
        if (fnName === "noClock") {
          return argc >= 1 ? this.evalClockedExpr(firstArg, p, valuesByStringId, preValuesByStringId) : 0;
        }
        if (fnName === "Clock") {
          return 1;
        }

        // Standard math / builtins: evaluate children with `evalClockedExpr` if any sub-arg is clocked
        if (exprTreeHasClockedIntrinsic(this.arena, exprId)) {
          const cleanFn = fnName.replace(/^(Modelica\.)?Math\./, "").replace(/^\/\*(.+)\*\/$/, "$1");
          if (argc === 1) {
            const a0 = this.evalClockedExpr(firstArg, p, valuesByStringId, preValuesByStringId);
            switch (cleanFn) {
              case "sin":
                return Math.sin(a0);
              case "cos":
                return Math.cos(a0);
              case "tan":
                return Math.tan(a0);
              case "abs":
                return Math.abs(a0);
              case "sign":
                return Math.sign(a0);
              case "ceil":
                return Math.ceil(a0);
              case "floor":
              case "integer":
                return Math.floor(a0);
              case "round":
                return Math.round(a0);
              case "sqrt":
                return Math.sqrt(a0);
              case "exp":
                return Math.exp(a0);
              case "log":
                return Math.log(a0);
              case "Real":
              case "/*Real*/":
              case "Integer":
              case "/*Integer*/":
              case "Boolean":
              case "/*Boolean*/":
              case "noEvent":
                return a0;
            }
          } else if (argc === 2) {
            const a0 = this.evalClockedExpr(firstArg, p, valuesByStringId, preValuesByStringId);
            const a1 = this.evalClockedExpr(
              this.arena.getExprLeft(exprId + 1),
              p,
              valuesByStringId,
              preValuesByStringId,
            );
            switch (cleanFn) {
              case "max":
                return Math.max(a0, a1);
              case "min":
                return Math.min(a0, a1);
              case "mod":
                return a1 !== 0 ? a0 - Math.floor(a0 / a1) * a1 : 0;
              case "rem":
                return a1 !== 0 ? a0 - Math.trunc(a0 / a1) * a1 : 0;
              case "div":
                return a1 !== 0 ? Math.trunc(a0 / a1) : 0;
              case "pow":
                return Math.pow(a0, a1);
              case "atan2":
                return Math.atan2(a0, a1);
            }
          }
        }
        return evaluateArenaRuntime(this.arena, exprId, valuesByStringId, preValuesByStringId);
      }
      default:
        return evaluateArenaRuntime(this.arena, exprId, valuesByStringId, preValuesByStringId);
    }
  }

  private evalClockedVectorElem(
    exprId: number,
    elemIdx0: number,
    p: ClockPartition,
    valuesByStringId: Float64Array,
    preValuesByStringId?: Float64Array,
  ): number {
    if (exprId < 0) return 0;
    const k = this.arena.getExprKind(exprId);
    if (k === ExprKind.IfElse) {
      const c = this.evalClockedExpr(this.arena.getExprData1(exprId), p, valuesByStringId, preValuesByStringId);
      const branch = c !== 0 ? this.arena.getExprLeft(exprId) : this.arena.getExprRight(exprId);
      return this.evalClockedVectorElem(branch, elemIdx0, p, valuesByStringId, preValuesByStringId);
    }
    const vals: number[] = [];
    const appendFlat = (eId: number) => {
      if (eId < 0) return;
      const ek = this.arena.getExprKind(eId);
      if (ek === ExprKind.ArrayCtor || ek === ExprKind.Tuple) {
        const cnt = this.arena.getExprData1(eId);
        const fst = this.arena.getExprLeft(eId);
        for (let i = 0; i < cnt; i++) appendFlat(i === 0 ? fst : this.arena.getExprLeft(eId + i));
        return;
      }
      if (ek === ExprKind.Call) {
        const fn = this.arena.interner.resolve(this.arena.getExprData1(eId)) ?? "";
        const argc = this.arena.getExprRight(eId);
        const fst = this.arena.getExprLeft(eId);
        if (fn === "cat" && argc >= 2) {
          for (let a = 1; a < argc; a++) {
            appendFlat(this.arena.getExprLeft(eId + a));
          }
          return;
        }
        if (fn === "fill" && argc >= 2) {
          const val = this.evalClockedExpr(fst, p, valuesByStringId, preValuesByStringId);
          const cnt = Math.max(
            0,
            Math.round(this.evalClockedExpr(this.arena.getExprLeft(eId + 1), p, valuesByStringId, preValuesByStringId)),
          );
          for (let i = 0; i < cnt; i++) vals.push(val);
          return;
        }
        if (fn === "previous" && argc >= 1 && fst >= 0 && this.arena.getExprKind(fst) === ExprKind.ArrayCtor) {
          const cnt = this.arena.getExprData1(fst);
          const fElem = this.arena.getExprLeft(fst);
          for (let i = 0; i < cnt; i++) {
            vals.push(this.evalPreviousExpr(i === 0 ? fElem : this.arena.getExprLeft(fst + i), p));
          }
          return;
        }
        if (fn === "previous" && argc >= 1 && fst >= 0 && this.arena.getExprKind(fst) === ExprKind.Name) {
          if (this.tryPushPreviousArrayName(this.arena.getExprData1(fst), p, vals)) return;
        }
      }
      if (ek === ExprKind.Name) {
        if (this.tryPushArrayName(this.arena.getExprData1(eId), valuesByStringId, vals)) return;
      }
      vals.push(this.evalClockedExpr(eId, p, valuesByStringId, preValuesByStringId));
    };
    appendFlat(exprId);
    if (elemIdx0 >= 0 && elemIdx0 < vals.length) return vals[elemIdx0]!;
    return vals.length === 1 ? vals[0]! : 0;
  }

  private evalContinuousArgExpr(exprId: number, contEnv: Float64Array, preEnv?: Float64Array): number {
    if (exprId < 0) return 0;
    if (this.arena.getExprKind(exprId) === ExprKind.Name) {
      const nid = this.arena.getExprData1(exprId);
      if (nid === this.timeId) return contEnv[this.timeId] ?? 0;
      return contEnv[nid] ?? 0;
    }
    return evaluateArenaRuntime(this.arena, exprId, contEnv, preEnv);
  }

  private evalPreviousExpr(exprId: number, p: ClockPartition): number {
    if (exprId < 0) return 0;
    if (this.arena.getExprKind(exprId) === ExprKind.Name) {
      const nid = this.arena.getExprData1(exprId);
      const localIdx = p.varNameIds.indexOf(nid);
      if (localIdx >= 0) {
        return p.tickCount === 0 ? p.startValues[localIdx]! : p.prevValues[localIdx]!;
      }
      const vIdx = resolveRootVarIdx(this.arena, nid);
      return vIdx >= 0 ? evalVarStartValue(this.arena, vIdx, this.parameters) : 0;
    }
    // General expression inside previous(...)
    const snapEnv = new Float64Array(Math.max(this.arena.interner.size + 64, 512));
    for (const [name, val] of this.parameters) {
      snapEnv[this.arena.interner.intern(name)] = val;
    }
    for (let i = 0; i < p.varNameIds.length; i++) {
      snapEnv[p.varNameIds[i]!] = p.tickCount === 0 ? p.startValues[i]! : p.prevValues[i]!;
    }
    return this.evalClockedExpr(exprId, p, snapEnv);
  }

  private evalLatestInPartition(exprId: number, srcP: ClockPartition, valuesByStringId: Float64Array): number {
    if (exprId < 0) return 0;
    if (this.arena.getExprKind(exprId) === ExprKind.Name) {
      const nid = this.arena.getExprData1(exprId);
      const localIdx = srcP.varNameIds.indexOf(nid);
      if (localIdx >= 0) {
        return srcP.latestValues[localIdx]!;
      }
      return valuesByStringId[nid] ?? 0;
    }
    // Build a temporary view where srcP variables have their latestValues
    const prevVals = new Float64Array(srcP.varNameIds.length);
    for (let i = 0; i < srcP.varNameIds.length; i++) {
      prevVals[i] = valuesByStringId[srcP.varNameIds[i]!] ?? 0;
      valuesByStringId[srcP.varNameIds[i]!] = srcP.latestValues[i]!;
    }
    const res = this.evalClockedExpr(exprId, srcP, valuesByStringId);
    for (let i = 0; i < srcP.varNameIds.length; i++) {
      valuesByStringId[srcP.varNameIds[i]!] = prevVals[i]!;
    }
    return res;
  }

  private areClockedExprsEqual(a: number, b: number, depth = 0): boolean {
    if (a === b) return true;
    if (a < 0 || b < 0 || depth > 24) return false;
    const ka = this.arena.getExprKind(a);
    const kb = this.arena.getExprKind(b);
    if (ka !== kb) return false;
    if (
      ka === ExprKind.Name ||
      ka === ExprKind.IntLiteral ||
      ka === ExprKind.EnumLiteral ||
      ka === ExprKind.BoolLiteral
    ) {
      return this.arena.getExprData1(a) === this.arena.getExprData1(b);
    }
    if (ka === ExprKind.RealLiteral) {
      return this.arena.getExprRealValue(a) === this.arena.getExprRealValue(b);
    }
    if (ka === ExprKind.Unary || ka === ExprKind.Negate) {
      return (
        this.arena.getExprData1(a) === this.arena.getExprData1(b) &&
        this.areClockedExprsEqual(this.arena.getExprLeft(a), this.arena.getExprLeft(b), depth + 1)
      );
    }
    if (ka === ExprKind.Binary) {
      return (
        this.arena.getExprData1(a) === this.arena.getExprData1(b) &&
        this.areClockedExprsEqual(this.arena.getExprLeft(a), this.arena.getExprLeft(b), depth + 1) &&
        this.areClockedExprsEqual(this.arena.getExprRight(a), this.arena.getExprRight(b), depth + 1)
      );
    }
    if (ka === ExprKind.IfElse) {
      return (
        this.areClockedExprsEqual(this.arena.getExprData1(a), this.arena.getExprData1(b), depth + 1) &&
        this.areClockedExprsEqual(this.arena.getExprLeft(a), this.arena.getExprLeft(b), depth + 1) &&
        this.areClockedExprsEqual(this.arena.getExprRight(a), this.arena.getExprRight(b), depth + 1)
      );
    }
    if (ka === ExprKind.Call) {
      const argc = this.arena.getExprRight(a);
      if (this.arena.getExprData1(a) !== this.arena.getExprData1(b) || argc !== this.arena.getExprRight(b))
        return false;
      const fa = this.arena.getExprLeft(a);
      const fb = this.arena.getExprLeft(b);
      for (let i = 0; i < argc; i++) {
        const aa = i === 0 ? fa : this.arena.getExprLeft(a + i);
        const ab = i === 0 ? fb : this.arena.getExprLeft(b + i);
        if (!this.areClockedExprsEqual(aa, ab, depth + 1)) return false;
      }
      return true;
    }
    return false;
  }

  private findMatchingTriggeredIndicatorDir(
    condExprId: number,
    triggeredIndicatorExprId: number,
    dir: 1 | -1,
    simultaneousTriggers?: ReadonlyArray<{ exprId: number; dir: 1 | -1 }>,
  ): 0 | 1 | -1 {
    if (this.condMatchesIndicatorRel(condExprId, triggeredIndicatorExprId)) {
      return dir;
    }
    if (simultaneousTriggers) {
      for (const trig of simultaneousTriggers) {
        if (this.condMatchesIndicatorRel(condExprId, trig.exprId)) {
          return trig.dir;
        }
      }
    }
    return 0;
  }

  private condMatchesIndicatorRel(condExprId: number, indicatorExprId: number): boolean {
    if (condExprId < 0 || indicatorExprId < 0) return false;
    if (
      this.arena.getExprKind(indicatorExprId) !== ExprKind.Binary ||
      this.arena.getExprData1(indicatorExprId) !== BinOp.Sub
    ) {
      return this.areClockedExprsEqual(condExprId, indicatorExprId);
    }
    const indL = this.arena.getExprLeft(indicatorExprId);
    const indR = this.arena.getExprRight(indicatorExprId);
    const visited = new Set<number>();
    const check = (eId: number, depth = 0): boolean => {
      if (eId < 0 || depth > 24) return false;
      const k = this.arena.getExprKind(eId);
      if (k === ExprKind.Name) {
        const nid = this.arena.getExprData1(eId);
        if (visited.has(nid)) return false;
        visited.add(nid);
        const defs = this.eventCondBoolDefs.get(nid);
        if (defs) {
          for (const d of defs) if (check(d, depth + 1)) return true;
        }
        return false;
      }
      if (k === ExprKind.Unary) return check(this.arena.getExprLeft(eId), depth + 1);
      if (k === ExprKind.Binary) {
        const op = this.arena.getExprData1(eId) as BinOp;
        const l = this.arena.getExprLeft(eId);
        const r = this.arena.getExprRight(eId);
        if (op === BinOp.And || op === BinOp.Or) {
          return check(l, depth + 1) || check(r, depth + 1);
        }
        if (
          op === BinOp.Lt ||
          op === BinOp.Lte ||
          op === BinOp.Gt ||
          op === BinOp.Gte ||
          op === BinOp.Eq ||
          op === BinOp.Neq
        ) {
          return (
            (this.areClockedExprsEqual(l, indL) && this.areClockedExprsEqual(r, indR)) ||
            (this.areClockedExprsEqual(l, indR) && this.areClockedExprsEqual(r, indL))
          );
        }
      }
      return false;
    };
    return check(condExprId);
  }

  /** Returns true if expanding `exprId` hits a relational comparison within `tol` of zero. */
  private condIsNearZeroBoundary(
    exprId: number,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    tol = 1e-7,
    depth = 0,
    visited = new Set<number>(),
  ): boolean {
    if (exprId < 0 || depth > 16) return false;
    const k = this.arena.getExprKind(exprId);
    if (k === ExprKind.Name) {
      const nid = this.arena.getExprData1(exprId);
      if (visited.has(nid)) return false;
      visited.add(nid);
      const defs = this.eventCondBoolDefs.get(nid);
      if (defs) {
        for (const d of defs) {
          if (this.condIsNearZeroBoundary(d, valuesByStringId, preValuesByStringId, tol, depth + 1, visited))
            return true;
        }
      }
      return false;
    }
    if (k === ExprKind.Unary && this.arena.getExprData1(exprId) === UnaryOp.Not) {
      return this.condIsNearZeroBoundary(
        this.arena.getExprLeft(exprId),
        valuesByStringId,
        preValuesByStringId,
        tol,
        depth + 1,
        visited,
      );
    }
    if (k === ExprKind.Binary) {
      const op = this.arena.getExprData1(exprId) as BinOp;
      const l = this.arena.getExprLeft(exprId);
      const r = this.arena.getExprRight(exprId);
      if (op === BinOp.And || op === BinOp.Or) {
        return (
          this.condIsNearZeroBoundary(l, valuesByStringId, preValuesByStringId, tol, depth + 1, visited) ||
          this.condIsNearZeroBoundary(r, valuesByStringId, preValuesByStringId, tol, depth + 1, visited)
        );
      }
      if (op === BinOp.Lt || op === BinOp.Lte || op === BinOp.Gt || op === BinOp.Gte) {
        const lv = evaluateArenaRuntime(this.arena, l, valuesByStringId, preValuesByStringId);
        const rv = evaluateArenaRuntime(this.arena, r, valuesByStringId, preValuesByStringId);
        return Math.abs(lv - rv) <= tol;
      }
    }
    return false;
  }

  /**
   * Probes `condExprId` in `(t, t + 1e-5]` to distinguish true simultaneous crossings from tangential touches,
   * narrowing the crossing time via bisection so `sample(...)` observes post-crossing values.
   */
  private probeCondRightOfRoot(
    condExprId: number,
    t: number,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    callbacks: ClockedEventHostCallbacks,
  ): Float64Array | null {
    const evalAt = (tProbe: number): { active: boolean; env: Float64Array } => {
      const dt = tProbe - t;
      const probeEnv = new Float64Array(valuesByStringId);
      probeEnv[this.timeId] = tProbe;
      for (const pair of this.contStateDerPairs) {
        probeEnv[pair.stateNameId] =
          (valuesByStringId[pair.stateNameId] ?? 0) + dt * (valuesByStringId[pair.derNameId] ?? 0);
      }
      callbacks.evaluateBlocks(probeEnv);
      this.syncHoldTargetsAndDependents(probeEnv, preValuesByStringId);
      return {
        active: evaluateArenaRuntime(this.arena, condExprId, probeEnv, preValuesByStringId) !== 0,
        env: probeEnv,
      };
    };
    const hiDt = 1e-5;
    let hiRes = evalAt(t + hiDt);
    if (!hiRes.active) return null;
    let lo = t;
    let hi = t + hiDt;
    for (let iter = 0; iter < 20; iter++) {
      const mid = 0.5 * (lo + hi);
      if (hi - lo <= 1e-11) break;
      const midRes = evalAt(mid);
      if (midRes.active) {
        hi = mid;
        hiRes = midRes;
      } else {
        lo = mid;
      }
    }
    return hiRes.env;
  }

  /**
   * Evaluates a Boolean EventClock condition at an exact zero-crossing event root,
   * expanding boolean variable definitions recursively so strict inequalities (`a < b`)
   * within `1e-7` tolerance reflect the crossing direction `dir`.
   */
  private evalBooleanCondAtEventRoot(
    exprId: number,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    dir: 1 | -1,
    depth = 0,
    visited = new Set<number>(),
  ): boolean {
    if (exprId < 0 || depth > 16) return false;
    const k = this.arena.getExprKind(exprId);
    if (k === ExprKind.Name) {
      const nid = this.arena.getExprData1(exprId);
      if ((valuesByStringId[nid] ?? 0) !== 0) return true;
      if (visited.has(nid)) return false;
      visited.add(nid);
      const defExprs = this.eventCondBoolDefs.get(nid);
      if (defExprs) {
        for (const defExpr of defExprs) {
          if (
            this.evalBooleanCondAtEventRoot(defExpr, valuesByStringId, preValuesByStringId, dir, depth + 1, visited)
          ) {
            return true;
          }
        }
      }
      return false;
    }
    if (k === ExprKind.Unary && this.arena.getExprData1(exprId) === UnaryOp.Not) {
      return !this.evalBooleanCondAtEventRoot(
        this.arena.getExprLeft(exprId),
        valuesByStringId,
        preValuesByStringId,
        dir,
        depth + 1,
        visited,
      );
    }
    if (k === ExprKind.Binary) {
      const op = this.arena.getExprData1(exprId) as BinOp;
      const l = this.arena.getExprLeft(exprId);
      const r = this.arena.getExprRight(exprId);
      if (op === BinOp.And) {
        return (
          this.evalBooleanCondAtEventRoot(l, valuesByStringId, preValuesByStringId, dir, depth + 1, visited) &&
          this.evalBooleanCondAtEventRoot(r, valuesByStringId, preValuesByStringId, dir, depth + 1, visited)
        );
      }
      if (op === BinOp.Or) {
        return (
          this.evalBooleanCondAtEventRoot(l, valuesByStringId, preValuesByStringId, dir, depth + 1, visited) ||
          this.evalBooleanCondAtEventRoot(r, valuesByStringId, preValuesByStringId, dir, depth + 1, visited)
        );
      }
      if (op === BinOp.Lt || op === BinOp.Lte || op === BinOp.Gt || op === BinOp.Gte) {
        const lv = evaluateArenaRuntime(this.arena, l, valuesByStringId, preValuesByStringId);
        const rv = evaluateArenaRuntime(this.arena, r, valuesByStringId, preValuesByStringId);
        const diff = lv - rv;
        if (Math.abs(diff) <= 1e-7) {
          const effDiff = dir < 0 ? -1e-10 : 1e-10;
          if (op === BinOp.Lt || op === BinOp.Lte) return effDiff < 0;
          return effDiff > 0;
        }
      }
    }
    return evaluateArenaRuntime(this.arena, exprId, valuesByStringId, preValuesByStringId) !== 0;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Static Analysis & Partition Scheduling Helpers
// ─────────────────────────────────────────────────────────────────────────

function hasAnyClockConstruct(arena: DAEBuilder): boolean {
  for (let v = 0; v < arena.varCount; v++) {
    if (!arena.isVarRemoved(v) && arena.getVarType(v) === VarType.Clock) return true;
  }
  const checkExpr = (exprId: number): boolean => {
    if (exprId < 0) return false;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      if (CLOCKED_CALL_NAMES.has(fn) || isSynchronousSampleCall(arena, exprId)) return true;
      const argc = arena.getExprRight(exprId);
      const first = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        if (checkExpr(a === 0 ? first : arena.getExprLeft(exprId + a))) return true;
      }
      return false;
    }
    if (k === ExprKind.Binary) return checkExpr(arena.getExprLeft(exprId)) || checkExpr(arena.getExprRight(exprId));
    if (k === ExprKind.Negate || k === ExprKind.Unary) return checkExpr(arena.getExprLeft(exprId));
    if (k === ExprKind.IfElse) {
      return (
        checkExpr(arena.getExprData1(exprId)) ||
        checkExpr(arena.getExprLeft(exprId)) ||
        checkExpr(arena.getExprRight(exprId))
      );
    }
    return false;
  };
  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i) || arena.isEqInitial(i)) continue;
    const ek = arena.getEqKind(i);
    if (ek === EqKind.Simple) {
      if (checkExpr(arena.getEqLhs(i)) || checkExpr(arena.getEqRhs(i))) return true;
    } else if (ek === EqKind.When) {
      const meta = arena.getWhenEquationMeta(i);
      if (
        meta &&
        (checkExpr(meta.conditionExprId) ||
          meta.bodyEquations.some((b) => checkExpr(b.lhsExprId) || checkExpr(b.rhsExprId)))
      ) {
        return true;
      }
    } else if (ek === EqKind.If) {
      const meta = arena.getIfEquationMeta?.(i);
      if (
        meta &&
        (checkExpr(meta.conditionExprId) ||
          meta.thenEquations.some((b) => checkExpr(b.lhsExprId) || checkExpr(b.rhsExprId)) ||
          meta.elseEquations?.some((b) => checkExpr(b.lhsExprId) || checkExpr(b.rhsExprId)))
      ) {
        return true;
      }
    }
  }
  return false;
}

function isBooleanConditionExpr(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0) return false;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.BoolLiteral) return true;
  if (k === ExprKind.Name) {
    const vIdx = resolveRootVarIdx(arena, arena.getExprData1(exprId));
    return vIdx >= 0 && arena.getVarType(vIdx) === VarType.Boolean;
  }
  if (k === ExprKind.Unary && arena.getExprData1(exprId) === UnaryOp.Not) return true;
  if (k === ExprKind.Binary) {
    const op = arena.getExprData1(exprId) as BinOp;
    return (
      op === BinOp.And ||
      op === BinOp.Or ||
      op === BinOp.Lt ||
      op === BinOp.Lte ||
      op === BinOp.Gt ||
      op === BinOp.Gte ||
      op === BinOp.Eq ||
      op === BinOp.Neq
    );
  }
  return false;
}

function exprTreeHasClockedIntrinsic(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0) return false;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Name) {
    const nm = arena.interner.resolve(arena.getExprData1(exprId));
    return Boolean(nm && nm.startsWith("seedIn["));
  }
  if (k === ExprKind.Call) {
    const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
    if (CLOCKED_CALL_NAMES.has(fn) || isSynchronousSampleCall(arena, exprId)) return true;
    const argc = arena.getExprRight(exprId);
    const first = arena.getExprLeft(exprId);
    for (let a = 0; a < argc; a++) {
      if (exprTreeHasClockedIntrinsic(arena, a === 0 ? first : arena.getExprLeft(exprId + a))) return true;
    }
    return false;
  }
  if (k === ExprKind.Binary) {
    return (
      exprTreeHasClockedIntrinsic(arena, arena.getExprLeft(exprId)) ||
      exprTreeHasClockedIntrinsic(arena, arena.getExprRight(exprId))
    );
  }
  if (k === ExprKind.Negate || k === ExprKind.Unary) {
    return exprTreeHasClockedIntrinsic(arena, arena.getExprLeft(exprId));
  }
  if (k === ExprKind.IfElse) {
    return (
      exprTreeHasClockedIntrinsic(arena, arena.getExprData1(exprId)) ||
      exprTreeHasClockedIntrinsic(arena, arena.getExprLeft(exprId)) ||
      exprTreeHasClockedIntrinsic(arena, arena.getExprRight(exprId))
    );
  }
  return false;
}

function parseScalarArraySuffix0(arena: DAEBuilder, nameId: number): number {
  const nm = arena.interner.resolve(nameId);
  if (!nm) return -1;
  const m = /\[(\d+)\]$/.exec(nm);
  return m ? parseInt(m[1]!, 10) - 1 : -1;
}

function exprHasVectorResult(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0) return false;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) return true;
  if (k === ExprKind.IfElse) {
    return (
      exprHasVectorResult(arena, arena.getExprLeft(exprId)) || exprHasVectorResult(arena, arena.getExprRight(exprId))
    );
  }
  if (k === ExprKind.Call) {
    const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
    return fn === "cat" || fn === "fill";
  }
  return false;
}

function countStartFnStmtSlots(arena: DAEBuilder, startIdx: number, count: number): number {
  let slots = 0;
  let idx = startIdx;
  for (let k = 0; k < count && idx < arena.stmtCount; k++) {
    const sk = arena.getStmtKind(idx);
    if (sk === StmtKind.For || sk === StmtKind.While) {
      const bCount = sk === StmtKind.For ? arena.getStmtRight(idx) : arena.getStmtLeft(idx);
      const bSlots = countStartFnStmtSlots(arena, idx + 1, bCount);
      slots += 1 + bSlots;
      idx += 1 + bSlots;
    } else if (sk === StmtKind.If || sk === StmtKind.When) {
      const thenCount = arena.getStmtLeft(idx);
      const branches = arena.getStmtRight(idx);
      let step = 1 + countStartFnStmtSlots(arena, idx + 1, thenCount);
      for (let b = 0; b < branches; b++) {
        const bIdx = idx + step;
        const bCount = arena.getStmtLeft(bIdx);
        step += 1 + countStartFnStmtSlots(arena, bIdx + 1, bCount);
      }
      slots += step;
      idx += step;
    } else if (sk === StmtKind.ComplexAssignment) {
      const rVal = arena.getStmtRight(idx);
      const numTargets = rVal >= 0 ? rVal : Math.max(0, arena.getStmtData1(idx));
      slots += 1 + numTargets;
      idx += 1 + numTargets;
    } else if (sk === StmtKind.Block) {
      const bCount = arena.getStmtLeft(idx);
      const bSlots = countStartFnStmtSlots(arena, idx + 1, bCount);
      slots += 1 + bSlots;
      idx += 1 + bSlots;
    } else {
      slots += 1;
      idx += 1;
    }
  }
  return slots;
}

function stepXorshift64star(loIn: number, hiIn: number): [number, number, number] {
  const inv2_64 = 5.42101086242752217004e-20;
  const mask64 = 0xffffffffffffffffn;
  const mask32 = 0xffffffffn;
  const lo = BigInt(Math.trunc(loIn)) & mask32;
  const hi = BigInt(Math.trunc(hiIn)) & mask32;
  let x = (hi << 32n) | lo;
  x ^= x >> 12n;
  x ^= (x << 25n) & mask64;
  x ^= x >> 27n;
  x = (x * 2685821657736338717n) & mask64;
  const y = Number(BigInt.asIntN(64, x)) * inv2_64 + 0.5;
  return [y, Number(BigInt.asIntN(32, x)), Number(BigInt.asIntN(32, x >> 32n))];
}

function evalExternalRandomFunction(fnArena: DAEBuilder, flatArgs: number[], fnNameHint?: string): number[] | null {
  if (Boolean(fnNameHint?.endsWith("Xorshift64star.initialState")) && flatArgs.length >= 2) {
    let lo = Math.trunc(flatArgs[0] ?? 0);
    let hi = Math.trunc(flatArgs[1] ?? 0);
    if (lo === 0 && hi === 0) {
      lo = 126247697;
      hi = 0;
    }
    for (let iter = 0; iter < 10; iter++) {
      const step = stepXorshift64star(lo, hi);
      lo = step[1];
      hi = step[2];
    }
    return [lo, hi];
  }
  if (fnArena.stmtCount > 0) return null;
  const inv2_64 = 5.42101086242752217004e-20;
  const mask64 = 0xffffffffffffffffn;
  const mask32 = 0xffffffffn;
  const isXor64 =
    Boolean(fnNameHint?.endsWith("Xorshift64star.random")) ||
    (fnArena.varCount === 3 &&
      flatArgs.length === 2 &&
      fnArena.getVarName(0) === "stateIn" &&
      fnArena.getVarName(1) === "result" &&
      fnArena.getVarName(2) === "stateOut");
  if (isXor64) {
    return stepXorshift64star(flatArgs[0] ?? 0, flatArgs[1] ?? 0);
  }
  const isXor128 =
    Boolean(fnNameHint?.endsWith("Xorshift128plus.random")) ||
    (fnArena.varCount === 3 &&
      flatArgs.length === 4 &&
      fnArena.getVarName(0) === "stateIn" &&
      fnArena.getVarName(1) === "result" &&
      fnArena.getVarName(2) === "stateOut");
  if (isXor128) {
    let s1 = ((BigInt(Math.trunc(flatArgs[1] ?? 0)) & mask32) << 32n) | (BigInt(Math.trunc(flatArgs[0] ?? 0)) & mask32);
    const s0 =
      ((BigInt(Math.trunc(flatArgs[3] ?? 0)) & mask32) << 32n) | (BigInt(Math.trunc(flatArgs[2] ?? 0)) & mask32);
    const out0 = s0;
    s1 ^= (s1 << 23n) & mask64;
    const out1 = ((s1 ^ s0 ^ (s1 >> 17n) ^ (s0 >> 26n)) + s0) & mask64;
    const y = Number(BigInt.asIntN(64, out1)) * inv2_64 + 0.5;
    return [
      y,
      Number(BigInt.asIntN(32, out0)),
      Number(BigInt.asIntN(32, out0 >> 32n)),
      Number(BigInt.asIntN(32, out1)),
      Number(BigInt.asIntN(32, out1 >> 32n)),
    ];
  }
  return null;
}

function invokeArenaFnWithArrays(
  fnArena: DAEBuilder,
  flatArgs: number[],
  rootArena?: DAEBuilder,
  fnNameHint?: string,
): { flatOutputs: number[]; env: Float64Array } {
  const extOut = evalExternalRandomFunction(fnArena, flatArgs, fnNameHint);
  if (extOut) {
    return { flatOutputs: extOut, env: new Float64Array(0) };
  }
  const fnEnvSize = Math.max(fnArena.interner.size + 64, 512);
  const fnEnv = new Float64Array(fnEnvSize);
  const emptyParams = new Map<string, number>();
  let flatIdx = 0;
  const outputSlotIds: number[] = [];
  for (let vi = 0; vi < fnArena.varCount; vi++) {
    if (fnArena.isVarRemoved(vi)) continue;
    const caus = fnArena.getVarCausality(vi);
    const vName = fnArena.getVarName(vi);
    const shape = fnArena.getVarShape(vi);
    const totalElems = shape.length > 0 ? shape.reduce((acc, d) => acc * d, 1) : 1;
    if (caus === Causality.Input) {
      if (shape.length === 0) {
        fnEnv[fnArena.getVarNameId(vi)] = flatArgs[flatIdx++] ?? 0;
      } else {
        for (let kk = 1; kk <= totalElems; kk++) {
          fnEnv[fnArena.interner.intern(`${vName}[${kk}]`)] = flatArgs[flatIdx++] ?? 0;
        }
      }
    } else if (caus === Causality.Output) {
      if (shape.length === 0) {
        outputSlotIds.push(fnArena.getVarNameId(vi));
      } else {
        for (let kk = 1; kk <= totalElems; kk++) {
          outputSlotIds.push(fnArena.interner.intern(`${vName}[${kk}]`));
        }
      }
    } else if (shape.length === 0) {
      const sv = evalVarStartValue(fnArena, vi, emptyParams);
      if (Number.isFinite(sv) && sv !== 0) {
        fnEnv[fnArena.getVarNameId(vi)] = sv;
      }
    }
  }
  const hasArrayOps = ((): boolean => {
    for (let s = 0; s < fnArena.stmtCount; s++) {
      const k = fnArena.getStmtKind(s);
      if (k === StmtKind.ComplexAssignment) return true;
      if (k === StmtKind.Assignment) {
        const src = fnArena.getStmtLeft(s);
        if (src >= 0 && fnArena.getExprKind(src) === ExprKind.ArrayCtor) return true;
      }
    }
    return false;
  })();
  if (!hasArrayOps) {
    for (const sec of fnArena.algorithmSections) {
      executeArenaStatements(fnArena, sec.start, sec.count, fnEnv);
    }
  } else {
    const evalFlatVals = (eId: number, env: Float64Array, out: number[]) => {
      if (eId < 0) {
        out.push(0);
        return;
      }
      const ek = fnArena.getExprKind(eId);
      if (ek === ExprKind.ArrayCtor || ek === ExprKind.Tuple) {
        const cnt = fnArena.getExprData1(eId);
        const fst = fnArena.getExprLeft(eId);
        for (let i = 0; i < cnt; i++) evalFlatVals(i === 0 ? fst : fnArena.getExprLeft(eId + i), env, out);
        return;
      }
      if (ek === ExprKind.Name) {
        const nid = fnArena.getExprData1(eId);
        const vIdx = fnArena.lookupVariable(nid);
        if (vIdx >= 0 && fnArena.getVarShape(vIdx).length > 0) {
          const vn = fnArena.getVarName(vIdx);
          const tot = fnArena.getVarShape(vIdx).reduce((a, d) => a * d, 1);
          for (let kk = 1; kk <= tot; kk++) {
            out.push(env[fnArena.interner.intern(`${vn}[${kk}]`)] ?? 0);
          }
          return;
        }
      }
      if (ek === ExprKind.Subscript) {
        const base = fnArena.getExprData1(eId);
        if (base >= 0 && fnArena.getExprKind(base) === ExprKind.Name) {
          const bn = fnArena.interner.resolve(fnArena.getExprData1(base));
          const si = Math.round(evaluateArenaRuntime(fnArena, fnArena.getExprLeft(eId), env));
          if (bn) {
            out.push(env[fnArena.interner.intern(`${bn}[${si}]`)] ?? 0);
            return;
          }
        }
      }
      out.push(evaluateArenaRuntime(fnArena, eId, env));
    };
    const assignExprTarget = (targetExprId: number, vals: number[], cursor: { idx: number }, env: Float64Array) => {
      if (targetExprId >= 0 && fnArena.getExprKind(targetExprId) === ExprKind.Name) {
        const nid = fnArena.getExprData1(targetExprId);
        const vIdx = fnArena.lookupVariable(nid);
        if (vIdx >= 0 && fnArena.getVarShape(vIdx).length > 0) {
          const vn = fnArena.getVarName(vIdx);
          const tot = fnArena.getVarShape(vIdx).reduce((a, d) => a * d, 1);
          for (let kk = 1; kk <= tot; kk++) {
            env[fnArena.interner.intern(`${vn}[${kk}]`)] = vals[cursor.idx++] ?? 0;
          }
          return;
        }
        env[nid] = vals[cursor.idx++] ?? 0;
      } else if (targetExprId >= 0 && fnArena.getExprKind(targetExprId) === ExprKind.Subscript) {
        const base = fnArena.getExprData1(targetExprId);
        if (base >= 0 && fnArena.getExprKind(base) === ExprKind.Name) {
          const bn = fnArena.interner.resolve(fnArena.getExprData1(base));
          const si = Math.round(evaluateArenaRuntime(fnArena, fnArena.getExprLeft(targetExprId), env));
          if (bn) env[fnArena.interner.intern(`${bn}[${si}]`)] = vals[cursor.idx++] ?? 0;
        }
      }
    };
    const execBlock = (startIdx: number, count: number, env: Float64Array) => {
      let i = startIdx;
      const end = startIdx + count;
      while (i < end) {
        const sk = fnArena.getStmtKind(i);
        const d1 = fnArena.getStmtData1(i);
        const left = fnArena.getStmtLeft(i);
        const right = fnArena.getStmtRight(i);
        if (sk === StmtKind.Assignment) {
          const vals: number[] = [];
          evalFlatVals(left, env, vals);
          assignExprTarget(d1, vals, { idx: 0 }, env);
          i++;
        } else if (sk === StmtKind.ComplexAssignment) {
          const numTargets = right >= 0 ? right : Math.max(0, d1);
          const outs: number[] = [];
          if (left >= 0 && fnArena.getExprKind(left) === ExprKind.Call) {
            const cNameId = fnArena.getExprData1(left);
            const cName = fnArena.interner.resolve(cNameId) ?? "";
            const subFn =
              fnArena.functions?.get(cNameId) ??
              fnArena.getFunction?.(cNameId) ??
              fnArena.getFunction?.(cName) ??
              rootArena?.functions?.get(cNameId) ??
              rootArena?.getFunction?.(cNameId) ??
              rootArena?.getFunction?.(cName);
            if (subFn) {
              const sArgs: number[] = [];
              const sArgc = fnArena.getExprRight(left);
              const sFirst = fnArena.getExprLeft(left);
              for (let a = 0; a < sArgc; a++) {
                evalFlatVals(a === 0 ? sFirst : fnArena.getExprLeft(left + a), env, sArgs);
              }
              const subRes = invokeArenaFnWithArrays(subFn, sArgs, rootArena, cName);
              outs.push(...subRes.flatOutputs);
            }
          } else {
            evalFlatVals(left, env, outs);
          }
          const cur = { idx: 0 };
          for (let k = 0; k < numTargets; k++) {
            const tExpr = fnArena.getStmtData1(i + 1 + k);
            assignExprTarget(tExpr, outs, cur, env);
          }
          i += 1 + numTargets;
        } else if (sk === StmtKind.For) {
          const bSlots = countStartFnStmtSlots(fnArena, i + 1, right);
          let lo = 1;
          let hi = 0;
          if (left >= 0 && fnArena.getExprKind(left) === ExprKind.Range) {
            lo = Math.round(evaluateArenaRuntime(fnArena, fnArena.getExprData1(left), env));
            hi = Math.round(evaluateArenaRuntime(fnArena, fnArena.getExprRight(left), env));
          }
          for (let iv = lo; iv <= hi; iv++) {
            env[d1] = iv;
            execBlock(i + 1, bSlots, env);
          }
          i += 1 + bSlots;
        } else if (sk === StmtKind.If) {
          const thenSlots = countStartFnStmtSlots(fnArena, i + 1, left);
          let nextI = i + 1 + thenSlots;
          let ran = false;
          if (evaluateArenaRuntime(fnArena, d1, env) !== 0) {
            execBlock(i + 1, thenSlots, env);
            ran = true;
          }
          for (let b = 0; b < right; b++) {
            const bCond = fnArena.getStmtData1(nextI);
            const bCnt = fnArena.getStmtLeft(nextI);
            const bSlots = countStartFnStmtSlots(fnArena, nextI + 1, bCnt);
            if (!ran && (bCond < 0 || evaluateArenaRuntime(fnArena, bCond, env) !== 0)) {
              execBlock(nextI + 1, bSlots, env);
              ran = true;
            }
            nextI += 1 + bSlots;
          }
          i = nextI;
        } else {
          i++;
        }
      }
    };
    for (const sec of fnArena.algorithmSections) {
      const totalSlots = countStartFnStmtSlots(fnArena, sec.start, sec.count);
      execBlock(sec.start, totalSlots, fnEnv);
    }
  }
  return { flatOutputs: outputSlotIds.map((id) => fnEnv[id] ?? 0), env: fnEnv };
}

function evalStartFunctionExpr(arena: DAEBuilder, exprId: number, parameters: Map<string, number>): number | undefined {
  if (exprId < 0) return undefined;
  let callExpr = exprId;
  let subIdx1 = -1;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Subscript) {
    callExpr = arena.getExprData1(exprId);
    const subCnt = arena.getExprRight(exprId);
    if (subCnt === 1) {
      const sVal = evaluateArenaExpression(arena, arena.getExprLeft(exprId), parameters);
      if (typeof sVal === "number" && Number.isFinite(sVal)) subIdx1 = Math.round(sVal);
    }
  }
  if (callExpr < 0 || arena.getExprKind(callExpr) !== ExprKind.Call) return undefined;
  const fnNameId = arena.getExprData1(callExpr);
  const rawName = arena.interner.resolve(fnNameId) ?? "";
  const cleanName = rawName.replace(/^\.+/, "");
  const shortName = cleanName.includes(".") ? cleanName.slice(cleanName.lastIndexOf(".") + 1) : cleanName;
  const fnArena =
    arena.functions?.get(fnNameId) ??
    arena.getFunction?.(fnNameId) ??
    arena.getFunction?.(rawName) ??
    arena.getFunction?.(cleanName) ??
    arena.getFunction?.(shortName);
  if (!fnArena) return undefined;

  const argc = arena.getExprRight(callExpr);
  const firstArg = arena.getExprLeft(callExpr);
  const flatArgs: number[] = [];
  for (let a = 0; a < argc; a++) {
    const argId = a === 0 ? firstArg : arena.getExprLeft(callExpr + a);
    const av = evaluateArenaExpression(arena, argId, parameters);
    flatArgs.push(typeof av === "number" && Number.isFinite(av) ? av : typeof av === "boolean" ? (av ? 1 : 0) : 0);
  }
  const { flatOutputs } = invokeArenaFnWithArrays(fnArena, flatArgs, arena, cleanName);
  if (subIdx1 >= 1 && subIdx1 <= flatOutputs.length) {
    return flatOutputs[subIdx1 - 1];
  }
  return flatOutputs.length > 0 ? flatOutputs[0] : undefined;
}

function getVarStartRefName(arena: DAEBuilder, vIdx: number): string | undefined {
  const startAttrId = arena.getVarAttrExprId(vIdx, "start");
  if (typeof startAttrId === "number" && startAttrId >= 0 && arena.getExprKind(startAttrId) === ExprKind.Name) {
    return arena.interner.resolve(arena.getExprData1(startAttrId)) ?? undefined;
  }
  const wasmStartId = arena.getVarAttrExpr(vIdx, VarAttrKind.Start);
  if (typeof wasmStartId === "number" && wasmStartId > 0 && arena.getExprKind(wasmStartId) === ExprKind.Name) {
    return arena.interner.resolve(arena.getExprData1(wasmStartId)) ?? undefined;
  }
  return undefined;
}

function evalVarStartValue(arena: DAEBuilder, vIdx: number, parameters: Map<string, number>): number {
  const startAttrId = arena.getVarAttrExprId(vIdx, "start");
  if (typeof startAttrId === "number" && startAttrId >= 0) {
    const v = evaluateArenaExpression(arena, startAttrId, parameters);
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    const fnVal = evalStartFunctionExpr(arena, startAttrId, parameters);
    if (fnVal !== undefined && Number.isFinite(fnVal)) return fnVal;
  }
  const wasmStartId = arena.getVarAttrExpr(vIdx, VarAttrKind.Start);
  if (typeof wasmStartId === "number" && wasmStartId > 0) {
    const v = evaluateArenaExpression(arena, wasmStartId, parameters);
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    const fnVal = evalStartFunctionExpr(arena, wasmStartId, parameters);
    if (fnVal !== undefined && Number.isFinite(fnVal)) return fnVal;
  }
  const sv = arena.getVarStartValue(vIdx);
  return Number.isFinite(sv) ? sv : 0;
}

function resolveHoldInitialValue(arena: DAEBuilder, h: HoldOpRecord, parameters: Map<string, number>): number {
  if (arena.getExprKind(h.arg0ExprId) === ExprKind.Name) {
    const uIdx = resolveRootVarIdx(arena, arena.getExprData1(h.arg0ExprId));
    if (uIdx >= 0) {
      const sv = evalVarStartValue(arena, uIdx, parameters);
      if (sv !== 0 || hasExplicitStartAttr(arena, uIdx)) return sv;
    }
  }
  for (const tid of h.targetNameIds) {
    const tIdx = resolveRootVarIdx(arena, tid);
    if (tIdx >= 0) {
      const sv = evalVarStartValue(arena, tIdx, parameters);
      if (sv !== 0 || hasExplicitStartAttr(arena, tIdx)) return sv;
    }
  }
  return 0;
}

function hasExplicitStartAttr(arena: DAEBuilder, vIdx: number): boolean {
  const s1 = arena.getVarAttrExprId(vIdx, "start");
  if (typeof s1 === "number" && s1 >= 0) return true;
  const s2 = arena.getVarAttrExpr(vIdx, VarAttrKind.Start);
  return typeof s2 === "number" && s2 > 0;
}

function findExprPartitionId(
  arena: DAEBuilder,
  exprId: number,
  varToPartitionId: Map<number, number>,
): number | undefined {
  if (exprId < 0) return undefined;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Name) {
    const vIdx = resolveRootVarIdx(arena, arena.getExprData1(exprId));
    return vIdx >= 0 ? varToPartitionId.get(vIdx) : undefined;
  }
  if (k === ExprKind.Der) {
    return findExprPartitionId(arena, arena.getExprData1(exprId), varToPartitionId);
  }
  if (k === ExprKind.Negate || k === ExprKind.Unary) {
    return findExprPartitionId(arena, arena.getExprLeft(exprId), varToPartitionId);
  }
  if (k === ExprKind.Binary) {
    return (
      findExprPartitionId(arena, arena.getExprLeft(exprId), varToPartitionId) ??
      findExprPartitionId(arena, arena.getExprRight(exprId), varToPartitionId)
    );
  }
  if (k === ExprKind.IfElse) {
    return (
      findExprPartitionId(arena, arena.getExprData1(exprId), varToPartitionId) ??
      findExprPartitionId(arena, arena.getExprLeft(exprId), varToPartitionId) ??
      findExprPartitionId(arena, arena.getExprRight(exprId), varToPartitionId)
    );
  }
  if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
    const count = arena.getExprData1(exprId);
    const first = arena.getExprLeft(exprId);
    for (let i = 0; i < count; i++) {
      const found = findExprPartitionId(arena, i === 0 ? first : arena.getExprLeft(exprId + i), varToPartitionId);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (k === ExprKind.Call) {
    const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
    const argc = arena.getExprRight(exprId);
    const first = arena.getExprLeft(exprId);
    if (fn === "hold" || fn === "noClock") return undefined;
    if (fn === "sample") {
      if (argc >= 2) return findExprPartitionId(arena, arena.getExprLeft(exprId + 1), varToPartitionId);
      return undefined;
    }
    if (fn === "subSample" || fn === "superSample" || fn === "shiftSample" || fn === "backSample") {
      // Output belongs to enclosing partition, NOT arg0's partition
      return undefined;
    }
    for (let a = 0; a < argc; a++) {
      const found = findExprPartitionId(arena, a === 0 ? first : arena.getExprLeft(exprId + a), varToPartitionId);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function resolveScalarizedArrayVarIdxs(arena: DAEBuilder, nameId: number): number[] {
  if (resolveRootVarIdx(arena, nameId) >= 0) return [];
  const name = arena.interner.resolve(nameId);
  if (!name) return [];
  const out: number[] = [];
  for (let i = 1; ; i++) {
    const elemId = arena.interner.intern(`${name}[${i}]`);
    const ev = resolveRootVarIdx(arena, elemId);
    if (ev < 0) break;
    out.push(ev);
  }
  if (out.length > 0) return out;
  const prefix = `${name}[`;
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.getVarName(v).startsWith(prefix)) {
      const rootV = resolveRootVarIdx(arena, arena.getVarNameId(v));
      out.push(rootV >= 0 ? rootV : v);
    }
  }
  return out;
}

function collectLhsVarIndices(arena: DAEBuilder, exprId: number): number[] {
  const out: number[] = [];
  const walk = (id: number) => {
    if (id < 0) return;
    const k = arena.getExprKind(id);
    if (k === ExprKind.Name) {
      const nameId = arena.getExprData1(id);
      const v = resolveRootVarIdx(arena, nameId);
      if (v >= 0) {
        out.push(v);
      } else {
        for (const ev of resolveScalarizedArrayVarIdxs(arena, nameId)) out.push(ev);
      }
    } else if (k === ExprKind.Tuple || k === ExprKind.ArrayCtor) {
      const count = arena.getExprData1(id);
      const first = arena.getExprLeft(id);
      for (let i = 0; i < count; i++) walk(i === 0 ? first : arena.getExprLeft(id + i));
    }
  };
  walk(exprId);
  return out;
}

function collectClockedIntraDeps(
  arena: DAEBuilder,
  exprId: number,
  varToPartitionId: Map<number, number>,
  partId: number,
): number[] {
  const deps = new Set<number>();
  const walk = (id: number) => {
    if (id < 0) return;
    const k = arena.getExprKind(id);
    if (k === ExprKind.Name) {
      const v = resolveRootVarIdx(arena, arena.getExprData1(id));
      if (v >= 0 && varToPartitionId.get(v) === partId && arena.getVarType(v) !== VarType.Clock) {
        deps.add(v);
      }
      return;
    }
    if (k === ExprKind.Der) {
      const inner = arena.getExprData1(id);
      if (arena.getExprKind(inner) === ExprKind.Name) {
        const innerName = arena.interner.resolve(arena.getExprData1(inner));
        if (innerName) {
          const derIdx = arena.getVarIdxByName(`der(${innerName})`);
          if (derIdx >= 0 && varToPartitionId.get(derIdx) === partId) {
            deps.add(derIdx);
          }
        }
      }
      return;
    }
    if (k === ExprKind.Negate || k === ExprKind.Unary) {
      walk(arena.getExprLeft(id));
      return;
    }
    if (k === ExprKind.Binary) {
      walk(arena.getExprLeft(id));
      walk(arena.getExprRight(id));
      return;
    }
    if (k === ExprKind.IfElse) {
      walk(arena.getExprData1(id));
      walk(arena.getExprLeft(id));
      walk(arena.getExprRight(id));
      return;
    }
    if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
      const count = arena.getExprData1(id);
      const first = arena.getExprLeft(id);
      for (let i = 0; i < count; i++) walk(i === 0 ? first : arena.getExprLeft(id + i));
      return;
    }
    if (k === ExprKind.Subscript) {
      walk(arena.getExprData1(id));
      const count = arena.getExprRight(id);
      const first = arena.getExprLeft(id);
      for (let i = 0; i < count; i++) walk(i === 0 ? first : arena.getExprLeft(id + i));
      return;
    }
    if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(id)) ?? "";
      if (
        fn === "previous" ||
        fn === "sample" ||
        fn === "hold" ||
        fn === "subSample" ||
        fn === "superSample" ||
        fn === "shiftSample" ||
        fn === "backSample" ||
        fn === "firstTick" ||
        fn === "interval" ||
        fn === "Clock" ||
        fn === "noClock"
      ) {
        return;
      }
      const argc = arena.getExprRight(id);
      const first = arena.getExprLeft(id);
      for (let a = 0; a < argc; a++) walk(a === 0 ? first : arena.getExprLeft(id + a));
    }
  };
  walk(exprId);
  return Array.from(deps);
}

function resolvePartitionSchedules(
  partitions: ClockPartition[],
  edges: Array<{
    op: RateOpKind;
    srcPid: number;
    dstPid: number;
    arg1: number;
    arg2: number;
  }>,
): void {
  const isResolved = (p: ClockPartition): boolean =>
    (p.scheduleKind === "periodic" && Number.isFinite(p.period) && p.period > 0) ||
    p.scheduleKind === "event" ||
    (p.scheduleKind === "eventDerived" && p.parentPartitionId !== undefined);

  for (let pass = 0; pass < partitions.length + 4; pass++) {
    let changed = false;
    for (const e of edges) {
      const src = partitions[e.srcPid]!;
      const dst = partitions[e.dstPid]!;

      // Forward propagation: src resolved -> dst inferred
      if (isResolved(src) && !isResolved(dst)) {
        if ((e.op === "subSample" || e.op === "superSample") && e.arg1 <= 0) {
          continue;
        }
        if (src.scheduleKind === "event" || src.scheduleKind === "eventDerived") {
          if (e.op === "subSample" || e.op === "shiftSample") {
            dst.scheduleKind = "eventDerived";
            dst.parentPartitionId = src.id;
            dst.parentOp = e.op;
            dst.parentArg1 = e.op === "subSample" ? Math.max(1, e.arg1) : Math.max(0, e.arg1);
            dst.parentArg2 = e.arg2;
            changed = true;
          }
        } else if (src.scheduleKind === "periodic" && Number.isFinite(src.period) && src.period > 0) {
          dst.scheduleKind = "periodic";
          const factor = Math.max(1, e.arg1);
          if (e.op === "subSample") {
            if (src.rationalPeriod && src.rationalOffset) {
              dst.rationalPeriod = mulRational(src.rationalPeriod, { num: factor, den: 1 });
              dst.rationalOffset = src.rationalOffset;
              dst.period = dst.rationalPeriod.num / dst.rationalPeriod.den;
              dst.offset = dst.rationalOffset.num / dst.rationalOffset.den;
            } else {
              dst.period = src.period * factor;
              dst.offset = src.offset;
            }
            changed = true;
          } else if (e.op === "superSample") {
            if (src.rationalPeriod && src.rationalOffset) {
              dst.rationalPeriod = mulRational(src.rationalPeriod, { num: 1, den: factor });
              dst.rationalOffset = src.rationalOffset;
              dst.period = dst.rationalPeriod.num / dst.rationalPeriod.den;
              dst.offset = dst.rationalOffset.num / dst.rationalOffset.den;
            } else {
              dst.period = src.period / factor;
              dst.offset = src.offset;
            }
            changed = true;
          } else if (e.op === "shiftSample") {
            const den = Math.max(1, e.arg2);
            const num = Math.max(0, e.arg1);
            if (src.rationalPeriod && src.rationalOffset) {
              const shiftRat = mulRational(src.rationalPeriod, makeRational(num, den)!);
              dst.rationalPeriod = src.rationalPeriod;
              dst.rationalOffset = addRational(src.rationalOffset, shiftRat);
              dst.period = dst.rationalPeriod.num / dst.rationalPeriod.den;
              dst.offset = dst.rationalOffset.num / dst.rationalOffset.den;
            } else {
              dst.period = src.period;
              dst.offset = src.offset + (num / den) * src.period;
            }
            changed = true;
          } else if (e.op === "backSample") {
            const den = Math.max(1, e.arg2);
            const num = Math.max(0, e.arg1);
            if (src.rationalPeriod && src.rationalOffset) {
              const shiftRat = mulRational(src.rationalPeriod, makeRational(num, den)!);
              let offRat = subRational(src.rationalOffset, shiftRat);
              while (offRat.num < 0) {
                offRat = addRational(offRat, src.rationalPeriod);
              }
              dst.rationalPeriod = src.rationalPeriod;
              dst.rationalOffset = offRat;
              dst.period = dst.rationalPeriod.num / dst.rationalPeriod.den;
              dst.offset = dst.rationalOffset.num / dst.rationalOffset.den;
            } else {
              dst.period = src.period;
              let off = src.offset - (num / den) * src.period;
              while (off < -1e-12) off += src.period;
              dst.offset = Math.max(0, off);
            }
            changed = true;
          }
        }
      }

      // Backward propagation: dst resolved -> src inferred
      if (
        !isResolved(src) &&
        isResolved(dst) &&
        dst.scheduleKind === "periodic" &&
        Number.isFinite(dst.period) &&
        dst.period > 0
      ) {
        if ((e.op === "subSample" || e.op === "superSample") && e.arg1 <= 0) {
          continue;
        }
        src.scheduleKind = "periodic";
        const factor = Math.max(1, e.arg1);
        if (e.op === "subSample") {
          if (dst.rationalPeriod && dst.rationalOffset) {
            src.rationalPeriod = mulRational(dst.rationalPeriod, { num: 1, den: factor });
            src.rationalOffset = dst.rationalOffset;
            src.period = src.rationalPeriod.num / src.rationalPeriod.den;
            src.offset = src.rationalOffset.num / src.rationalOffset.den;
          } else {
            src.period = dst.period / factor;
            src.offset = dst.offset;
          }
          changed = true;
        } else if (e.op === "superSample") {
          if (dst.rationalPeriod && dst.rationalOffset) {
            src.rationalPeriod = mulRational(dst.rationalPeriod, { num: factor, den: 1 });
            src.rationalOffset = dst.rationalOffset;
            src.period = src.rationalPeriod.num / src.rationalPeriod.den;
            src.offset = src.rationalOffset.num / src.rationalOffset.den;
          } else {
            src.period = dst.period * factor;
            src.offset = dst.offset;
          }
          changed = true;
        } else if (e.op === "shiftSample") {
          const den = Math.max(1, e.arg2);
          const num = Math.max(0, e.arg1);
          if (dst.rationalPeriod && dst.rationalOffset) {
            const shiftRat = mulRational(dst.rationalPeriod, makeRational(num, den)!);
            let offRat = subRational(dst.rationalOffset, shiftRat);
            while (offRat.num < 0) offRat = addRational(offRat, dst.rationalPeriod);
            src.rationalPeriod = dst.rationalPeriod;
            src.rationalOffset = offRat;
            src.period = src.rationalPeriod.num / src.rationalPeriod.den;
            src.offset = src.rationalOffset.num / src.rationalOffset.den;
          } else {
            src.period = dst.period;
            let off = dst.offset - (num / den) * dst.period;
            while (off < -1e-12) off += dst.period;
            src.offset = Math.max(0, off);
          }
          changed = true;
        } else if (e.op === "backSample") {
          const den = Math.max(1, e.arg2);
          const num = Math.max(0, e.arg1);
          if (dst.rationalPeriod && dst.rationalOffset) {
            const shiftRat = mulRational(dst.rationalPeriod, makeRational(num, den)!);
            src.rationalPeriod = dst.rationalPeriod;
            src.rationalOffset = addRational(dst.rationalOffset, shiftRat);
            src.period = src.rationalPeriod.num / src.rationalPeriod.den;
            src.offset = src.rationalOffset.num / src.rationalOffset.den;
          } else {
            src.period = dst.period;
            src.offset = dst.offset + (num / den) * dst.period;
          }
          changed = true;
        }
      }

      // Infer factor if both resolved and arg1 === 0
      if (isResolved(src) && isResolved(dst) && e.arg1 === 0 && src.period > 0 && dst.period > 0) {
        if (e.op === "subSample") {
          e.arg1 = Math.max(1, Math.round(dst.period / src.period));
        } else if (e.op === "superSample") {
          e.arg1 = Math.max(1, Math.round(src.period / dst.period));
        }
      }
    }
    if (!changed) break;
  }

  // Fallback for any still-unresolved partition (isolated Clock()) -> default 1.0s
  for (const p of partitions) {
    if (!isResolved(p)) {
      p.scheduleKind = "periodic";
      p.period = 1.0;
      p.offset = 0;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Per-Partition Tarjan BLT Causalization
// ─────────────────────────────────────────────────────────────────────────

function buildPartitionExecutionPlan(
  arena: DAEBuilder,
  part: ClockPartition,
  eqItems: ClockedEqItem[],
): PartitionStep[] {
  if (eqItems.length === 0) return [];

  // Discretized differential states are integrated by step 2/step 4 (ExplicitEuler / ImplicitEuler)
  // rather than matched backward as algebraic unknowns of output equations.
  const stateSet = new Set(part.discretizedStates.map((d) => d.stateVarIdx));

  const unknowns = part.varIdxs.filter((v) => !stateSet.has(v));
  const unknownSet = new Set(unknowns);
  const varToEq = new Map<number, number>();
  const eqToVars = new Map<number, number[]>();

  // Step 1: Lock explicit assignments from `when`, `tuple`, and `if` equations
  for (let ei = 0; ei < eqItems.length; ei++) {
    const item = eqItems[ei]!;
    if (item.kind === "tuple") {
      const targets = item.targetVarIdxs.filter((v) => unknownSet.has(v));
      eqToVars.set(ei, targets);
      for (const v of targets) varToEq.set(v, ei);
    } else if (item.kind === "if") {
      const targets = item.assignedVarIdxs.filter((v) => unknownSet.has(v));
      eqToVars.set(ei, targets);
      for (const v of targets) varToEq.set(v, ei);
    } else if (item.kind === "simple" && item.forcedVarIdx >= 0 && unknownSet.has(item.forcedVarIdx)) {
      eqToVars.set(ei, [item.forcedVarIdx]);
      varToEq.set(item.forcedVarIdx, ei);
    }
  }

  // Step 2: Bipartite matching for remaining `simple` equations and remaining unknowns
  const remainingEqs: number[] = [];
  for (let ei = 0; ei < eqItems.length; ei++) {
    if (!eqToVars.has(ei) && eqItems[ei]!.kind === "simple") {
      remainingEqs.push(ei);
    }
  }

  // Greedy pass for `name = expr` where `name` is unmatched and doesn't appear on `rhs`
  for (const ei of remainingEqs) {
    const item = eqItems[ei] as Extract<ClockedEqItem, { kind: "simple" }>;
    if (item.lhsExprId >= 0 && arena.getExprKind(item.lhsExprId) === ExprKind.Name) {
      const lv = resolveRootVarIdx(arena, arena.getExprData1(item.lhsExprId));
      if (lv >= 0 && unknownSet.has(lv) && !varToEq.has(lv)) {
        const rhsDeps = collectClockedIntraDeps(
          arena,
          item.rhsExprId,
          new Map(part.varIdxs.map((v) => [v, part.id])),
          part.id,
        );
        if (!rhsDeps.includes(lv)) {
          eqToVars.set(ei, [lv]);
          varToEq.set(lv, ei);
        }
      }
    }
  }

  // Build full adjacency for augmenting-path matching across all `remainingEqs`
  // so greedy matches can yield via augmenting paths when needed.
  const matchAdj = new Map<number, number[]>();
  for (const ei of remainingEqs) {
    const item = eqItems[ei] as Extract<ClockedEqItem, { kind: "simple" }>;
    matchAdj.set(
      ei,
      item.vars.filter((v) => unknownSet.has(v)),
    );
  }
  const augment = (ei: number, visited: Set<number>): boolean => {
    for (const v of matchAdj.get(ei) ?? []) {
      if (visited.has(v)) continue;
      visited.add(v);
      const prevEi = varToEq.get(v);
      if (prevEi === undefined || (matchAdj.has(prevEi) && augment(prevEi, visited))) {
        varToEq.set(v, ei);
        eqToVars.set(ei, [v]);
        return true;
      }
    }
    return false;
  };
  for (const ei of matchAdj.keys()) {
    if (!eqToVars.has(ei)) {
      augment(ei, new Set());
    }
  }

  // Step 3: Tarjan SCC over eqItems using dependency edges
  const eqCount = eqItems.length;
  const eqDeps: number[][] = Array.from({ length: eqCount }, () => []);
  for (let ei = 0; ei < eqCount; ei++) {
    const item = eqItems[ei]!;
    const assigned = new Set(eqToVars.get(ei) ?? []);
    for (const depVar of item.deps) {
      if (assigned.has(depVar)) continue;
      const producerEi = varToEq.get(depVar);
      if (producerEi !== undefined && producerEi !== ei && !eqDeps[ei]!.includes(producerEi)) {
        eqDeps[ei]!.push(producerEi);
      }
    }
  }

  let index = 0;
  const indices = new Int32Array(eqCount).fill(-1);
  const lowlink = new Int32Array(eqCount).fill(-1);
  const onStack = new Uint8Array(eqCount);
  const stack: number[] = [];
  const sccs: number[][] = [];

  const strongConnect = (v: number) => {
    indices[v] = index;
    lowlink[v] = index;
    index++;
    stack.push(v);
    onStack[v] = 1;

    for (const w of eqDeps[v]!) {
      if (indices[w] === -1) {
        strongConnect(w);
        lowlink[v] = Math.min(lowlink[v]!, lowlink[w]!);
      } else if (onStack[w]) {
        lowlink[v] = Math.min(lowlink[v]!, indices[w]!);
      }
    }

    if (lowlink[v] === indices[v]) {
      const comp: number[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack[w] = 0;
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp);
    }
  };

  for (let ei = 0; ei < eqCount; ei++) {
    if (indices[ei] === -1) strongConnect(ei);
  }

  // Tarjan pushes SCCs in reverse topological order (dependencies FIRST!) -> emit in sccs order
  const steps: PartitionStep[] = [];
  for (const scc of sccs) {
    if (scc.length === 1) {
      const ei = scc[0]!;
      const item = eqItems[ei]!;
      if (item.kind === "tuple") {
        steps.push({
          kind: "tuple",
          targetNameIds: item.targetVarIdxs.map((v) => arena.getVarNameId(v)),
          rhsExprId: item.rhsExprId,
        });
      } else if (item.kind === "if") {
        steps.push({ kind: "if", meta: item.meta });
      } else if (item.kind === "call") {
        steps.push({ kind: "call", callExprId: item.callExprId });
      } else {
        const solvedVars = eqToVars.get(ei) ?? [];
        const targetVar = solvedVars[0] ?? -1;
        if (targetVar >= 0) {
          const targetNameId = arena.getVarNameId(targetVar);
          // Fast direct check: if `lhs` is Name(target) and `rhs` doesn't mention `target`
          let isolatedExprId = -1;
          if (
            item.lhsExprId >= 0 &&
            arena.getExprKind(item.lhsExprId) === ExprKind.Name &&
            resolveRootVarIdx(arena, arena.getExprData1(item.lhsExprId)) === targetVar
          ) {
            const rDeps = collectClockedIntraDeps(
              arena,
              item.rhsExprId,
              new Map(part.varIdxs.map((v) => [v, part.id])),
              part.id,
            );
            if (!rDeps.includes(targetVar)) {
              isolatedExprId = item.rhsExprId;
            }
          }
          if (isolatedExprId < 0) {
            isolatedExprId = isolateClockedEq(arena, item.eqIdx, item.lhsExprId, item.rhsExprId, targetVar);
          }
          if (isolatedExprId >= 0) {
            steps.push({ kind: "assign", varIdx: targetVar, varNameId: targetNameId, exprId: isolatedExprId });
          } else {
            steps.push({
              kind: "system",
              varIdxs: [targetVar],
              varNameIds: [targetNameId],
              resExprs: [{ lhs: item.lhsExprId, rhs: item.rhsExprId }],
            });
          }
        }
      }
    } else {
      // Multi-equation algebraic loop inside partition
      const varIdxs: number[] = [];
      const varNameIds: number[] = [];
      const resExprs: Array<{ lhs: number; rhs: number }> = [];
      for (const ei of scc) {
        const item = eqItems[ei]!;
        if (item.kind === "simple") {
          for (const v of eqToVars.get(ei) ?? []) {
            if (!varIdxs.includes(v)) {
              varIdxs.push(v);
              varNameIds.push(arena.getVarNameId(v));
            }
          }
          resExprs.push({ lhs: item.lhsExprId, rhs: item.rhsExprId });
        }
      }
      if (varIdxs.length > 0 && varIdxs.length === resExprs.length) {
        steps.push({ kind: "system", varIdxs, varNameIds, resExprs });
      }
    }
  }

  return steps;
}

function isolateClockedEq(
  arena: DAEBuilder,
  eqIdx: number,
  lhsExprId: number,
  rhsExprId: number,
  targetVarIdx: number,
): number {
  if (rhsExprId >= 0 && arena.getExprKind(rhsExprId) === ExprKind.Name) {
    if (resolveRootVarIdx(arena, arena.getExprData1(rhsExprId)) === targetVarIdx) {
      return lhsExprId;
    }
  }
  const iso = isolateSymbolicallyArena(arena, eqIdx, targetVarIdx);
  if (iso >= 0) return iso;
  return -1;
}

function addTargetNameAndRoot(arena: DAEBuilder, name: string, out: number[]): void {
  const vIdx = arena.getVarIdxByName(name);
  if (vIdx < 0) return;
  const directId = arena.interner.intern(name);
  if (!out.includes(directId)) out.push(directId);
  const rootIdx = resolveRootVarIdx(arena, directId);
  if (rootIdx >= 0) {
    const rootId = arena.getVarNameId(rootIdx);
    if (!out.includes(rootId)) out.push(rootId);
  }
}

function propagateSimpleAliasTargets(
  arena: DAEBuilder,
  seeds: number[],
  aliasAdj: Map<number, number[]>,
  blockedNameIds: Set<number>,
): void {
  const queue = [...seeds];
  const seen = new Set<number>(seeds);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const neighbors = aliasAdj.get(cur);
    if (!neighbors) continue;
    for (const nextId of neighbors) {
      if (seen.has(nextId) || blockedNameIds.has(nextId)) continue;
      seen.add(nextId);
      seeds.push(nextId);
      const rootIdx = resolveRootVarIdx(arena, nextId);
      if (rootIdx >= 0) {
        const rootId = arena.getVarNameId(rootIdx);
        if (!seeds.includes(rootId) && !blockedNameIds.has(rootId)) {
          seeds.push(rootId);
          seen.add(rootId);
          queue.push(rootId);
        }
      }
      queue.push(nextId);
    }
  }
}

function collectClockedTimeTables(
  arena: DAEBuilder,
  parameters: Map<string, number>,
  clockedVarIndices: Set<number>,
): ClockedTimeTableBinding[] {
  const aliasAdj = new Map<number, number[]>();
  const blockedNameIds = new Set<number>();
  for (const cv of clockedVarIndices) {
    blockedNameIds.add(arena.getVarNameId(cv));
  }
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
    if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
    const lhsId = arena.getEqLhs(eqIdx);
    const rhsId = arena.getEqRhs(eqIdx);
    if (arena.getExprKind(lhsId) !== ExprKind.Name || arena.getExprKind(rhsId) !== ExprKind.Name) continue;
    const lNameId = arena.getExprData1(lhsId);
    const rNameId = arena.getExprData1(rhsId);
    if (lNameId === rNameId || blockedNameIds.has(lNameId) || blockedNameIds.has(rNameId)) continue;
    let lList = aliasAdj.get(lNameId);
    if (!lList) {
      lList = [];
      aliasAdj.set(lNameId, lList);
    }
    lList.push(rNameId);
    let rList = aliasAdj.get(rNameId);
    if (!rList) {
      rList = [];
      aliasAdj.set(rNameId, rList);
    }
    rList.push(lNameId);
  }

  const result: ClockedTimeTableBinding[] = [];
  const seenPrefixes = new Set<string>();
  const vc = arena.varCount;
  for (let v = 0; v < vc; v++) {
    const name = arena.getVarName(v);
    if (!name.endsWith(".tableID")) continue;
    const tablePrefix = name.slice(0, -".tableID".length);
    if (seenPrefixes.has(tablePrefix)) continue;
    seenPrefixes.add(tablePrefix);

    const cached = getOrCreateCachedTable(arena, arena.getVarNameId(v));
    if (!cached || cached.is2D) continue;

    let maxCols = Math.max(1, cached.columns.length);
    while (arena.getVarIdxByName(`${tablePrefix}.y[${maxCols + 1}]`) >= 0) {
      maxCols++;
    }
    const colOutputTargetIds: number[][] = [];
    for (let c = 1; c <= maxCols; c++) {
      const targets: number[] = [];
      addTargetNameAndRoot(arena, `${tablePrefix}.y[${c}]`, targets);
      if (c === 1) addTargetNameAndRoot(arena, `${tablePrefix}.y`, targets);
      if (c === 1) propagateSimpleAliasTargets(arena, targets, aliasAdj, blockedNameIds);
      colOutputTargetIds.push(targets);
    }

    const outerBooleanIds: number[] = [];
    const outerIntegerIds: number[] = [];
    let threshold = 0.5;
    if (tablePrefix.endsWith(".combiTimeTable")) {
      const outerPrefix = tablePrefix.slice(0, -".combiTimeTable".length);
      const thr = parameters.get(`${outerPrefix}.realToBoolean.threshold`);
      if (thr !== undefined && Number.isFinite(thr)) threshold = thr;

      if (arena.getVarIdxByName(`${outerPrefix}.realToBoolean.y`) >= 0) {
        addTargetNameAndRoot(arena, `${outerPrefix}.realToBoolean.y`, outerBooleanIds);
        addTargetNameAndRoot(arena, `${outerPrefix}.y`, outerBooleanIds);
        propagateSimpleAliasTargets(arena, outerBooleanIds, aliasAdj, blockedNameIds);
      }
      if (arena.getVarIdxByName(`${outerPrefix}.realToInteger.y`) >= 0) {
        addTargetNameAndRoot(arena, `${outerPrefix}.realToInteger.y`, outerIntegerIds);
        addTargetNameAndRoot(arena, `${outerPrefix}.y`, outerIntegerIds);
        propagateSimpleAliasTargets(arena, outerIntegerIds, aliasAdj, blockedNameIds);
      }
    }

    const nextEventIds: number[] = [];
    const nextEventScaledIds: number[] = [];
    const timeScaledIds: number[] = [];
    addTargetNameAndRoot(arena, `${tablePrefix}.nextTimeEvent`, nextEventIds);
    addTargetNameAndRoot(arena, `${tablePrefix}.nextTimeEventScaled`, nextEventScaledIds);
    addTargetNameAndRoot(arena, `${tablePrefix}.timeScaled`, timeScaledIds);

    result.push({
      tablePrefix,
      cached,
      colOutputTargetIds,
      outerBooleanIds,
      outerIntegerIds,
      nextEventIds,
      nextEventScaledIds,
      timeScaledIds,
      threshold,
      nextBreakpointTime: 1e100,
    });
  }
  return result;
}

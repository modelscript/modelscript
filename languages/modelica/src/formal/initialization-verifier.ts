// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module formal/initialization-verifier
 *
 * Formal initialization consistency verification (`M7113`, `M7114`) for Modelica models.
 *
 * Combines:
 *   - `DaeIntervalEvaluator` for parameter/attribute evaluation and initial interval seeding
 *   - `Hc4Contractor` (Hull Consistency HC4-Revise) for fast sound nonlinear pruning
 *   - `NlsatSolver` (Cylindrical Algebraic Decomposition) for exact real-arithmetic consistency
 *     certification and minimal conflicting initial-equation core (MUS) extraction
 */

import { type Range, StringWriter } from "@modelscript/dsl/utils";
import { DaeIntervalEvaluator, NlsatSolver } from "@modelscript/formal";
import {
  ArenaDAEPrinter,
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  type ExprNode,
  FLAG_VAR_FIXED,
  Hc4Contractor,
  Interval,
  type NonlinearConstraint,
  UnaryOp,
  Variability,
  VarType,
} from "@modelscript/runtime";
import { type ErrorCodeDef, ModelicaErrorCode } from "../errors.js";
import type { CstNodeLike } from "../flattener/expressions/cst-utils.js";
import type { ModelicaFormalDiagnostic } from "./formal-verifier.js";

/** Origin category of an initialization constraint extracted from a `DAEBuilder` arena. */
export type InitializationConstraintSourceKind =
  "initial_equation" | "initial_assert" | "fixed_start" | "parameter_binding" | "min_max_bound" | "coupled_algebraic";

/** A single tracked initialization constraint with human-readable label and optional source range. */
export interface InitializationConstraintRecord {
  id: number;
  label: string;
  sourceKind: InitializationConstraintSourceKind;
  constraint: NonlinearConstraint;
  range: Range | null;
  eqIdx?: number | undefined;
  varIdx?: number | undefined;
}

/** Result returned by {@link verifyInitializationFormal}. */
export interface InitializationVerificationResult {
  status: "CERTIFIED_CONSISTENT" | "CONFLICT" | "UNKNOWN";
  hasExplicitInitConstraints: boolean;
  witnessPoint?: Map<string, number> | undefined;
  contractedBox: Map<string, Interval>;
  conflictingCore: InitializationConstraintRecord[];
  diagnostics: ModelicaFormalDiagnostic[];
  summary: string;
}

/** Options controlling initialization consistency verification. */
export interface InitializationVerificationOptions {
  /** Emit `M7114` info diagnostic when explicit initialization constraints are certified consistent. Default: true. */
  emitConsistentInfo?: boolean | undefined;
  /** Optional class CST node used to compute line/column diagnostic spans from arena offsets. */
  classCst?: CstNodeLike | null | undefined;
  /** Maximum iterations for `NlsatSolver`. Default: 500. */
  maxNlsatIterations?: number | undefined;
}

function makeInitDiag(
  def: ErrorCodeDef,
  className: string,
  range: Range | null,
  args: string[],
): ModelicaFormalDiagnostic {
  return {
    code: def.code,
    rule: def.rule,
    severity: def.severity,
    message: (def.message as (...a: string[]) => string)(...args),
    range,
    className,
    category: "structural",
  };
}

function printArenaExprText(arena: DAEBuilder, exprId: number): string {
  if (exprId < 0) return "?";
  try {
    const out = new StringWriter();
    const printer = new ArenaDAEPrinter(out, arena, true);
    return printer.printExprToString(exprId);
  } catch {
    return `expr#${exprId}`;
  }
}

/**
 * Computes a source `Range` from byte/character offsets inside `classCst` when available,
 * otherwise returning `fallbackRange`.
 */
export function resolveArenaOffsetRange(
  offsetRange: { startOffset: number; endOffset: number } | undefined,
  classCst: CstNodeLike | null | undefined,
  fallbackRange: Range | null,
): Range | null {
  if (!offsetRange) return fallbackRange;
  const cstText = typeof classCst?.text === "string" ? classCst.text : null;
  const baseStart = classCst?.startIndex ?? classCst?.startOffset ?? 0;
  const basePos = classCst?.startPosition ?? fallbackRange?.startPosition;
  if (!cstText || !basePos) return fallbackRange;

  const relStart = offsetRange.startOffset - baseStart;
  const relEnd = offsetRange.endOffset - baseStart;
  if (relStart < 0 || relEnd < relStart || relEnd > cstText.length) {
    return fallbackRange;
  }

  const advancePos = (text: string, limit: number): { row: number; column: number } => {
    let row = basePos.row;
    let column = basePos.column;
    for (let i = 0; i < limit; i++) {
      if (text.charCodeAt(i) === 10 /* '\n' */) {
        row++;
        column = 0;
      } else {
        column++;
      }
    }
    return { row, column };
  };

  return {
    startIndex: offsetRange.startOffset,
    endIndex: offsetRange.endOffset,
    startPosition: advancePos(cstText, relStart),
    endPosition: advancePos(cstText, relEnd),
  };
}

/**
 * Translates an expression ID in a `DAEBuilder` linear arena into an `Hc4Contractor` /
 * `NlsatSolver` `ExprNode`, returning `null` if an unsupported node kind is encountered.
 */
export function arenaExprToHc4Node(
  arena: DAEBuilder,
  exprId: number,
  options?: { timeValue?: number | undefined; maxDepth?: number | undefined },
  depth = 0,
): ExprNode | null {
  if (exprId < 0 || depth > (options?.maxDepth ?? 48)) return null;
  const kind = arena.getExprKind(exprId);

  switch (kind) {
    case ExprKind.RealLiteral: {
      const val = arena.getExprRealValue(exprId);
      return Number.isFinite(val) ? { kind: "const", value: val } : null;
    }
    case ExprKind.IntLiteral: {
      const val = arena.getExprData1(exprId);
      return Number.isFinite(val) ? { kind: "const", value: val } : null;
    }
    case ExprKind.BoolLiteral: {
      return { kind: "const", value: arena.getExprData1(exprId) !== 0 ? 1 : 0 };
    }
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      const vIdx = arena.lookupVariable(nameId);
      const name = vIdx >= 0 ? arena.getVarName(vIdx) : (arena.interner.resolve(nameId) ?? "");
      if (!name) return null;
      if (name === "time") {
        return { kind: "const", value: options?.timeValue ?? 0 };
      }
      return { kind: "var", name };
    }
    case ExprKind.Der: {
      const inner = arena.getExprData1(exprId);
      if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
        const vIdx = arena.lookupVariable(arena.getExprData1(inner));
        const vName = vIdx >= 0 ? arena.getVarName(vIdx) : (arena.interner.resolve(arena.getExprData1(inner)) ?? "");
        if (vName) return { kind: "var", name: `der(${vName})` };
      }
      return null;
    }
    case ExprKind.Negate: {
      const child = arenaExprToHc4Node(arena, arena.getExprLeft(exprId), options, depth + 1);
      return child ? { kind: "neg", child } : null;
    }
    case ExprKind.Unary: {
      if (arena.getExprData1(exprId) === UnaryOp.Negate) {
        const child = arenaExprToHc4Node(arena, arena.getExprLeft(exprId), options, depth + 1);
        return child ? { kind: "neg", child } : null;
      }
      return null;
    }
    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId);
      const left = arenaExprToHc4Node(arena, arena.getExprLeft(exprId), options, depth + 1);
      const right = arenaExprToHc4Node(arena, arena.getExprRight(exprId), options, depth + 1);
      if (!left || !right) return null;
      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return { kind: "add", left, right };
        case BinOp.Sub:
        case BinOp.ElemSub:
          return { kind: "sub", left, right };
        case BinOp.Mul:
        case BinOp.ElemMul:
          return { kind: "mul", left, right };
        case BinOp.Div:
        case BinOp.ElemDiv:
          return { kind: "div", left, right };
        case BinOp.Pow:
        case BinOp.ElemPow:
          return { kind: "pow", left, right };
        default:
          return null;
      }
    }
    case ExprKind.Call: {
      const fnName = (arena.interner.resolve(arena.getExprData1(exprId)) ?? "").toLowerCase();
      const argc = arena.getExprRight(exprId);
      if (argc <= 0) return null;
      const args: ExprNode[] = [];
      for (let i = 0; i < argc; i++) {
        const argExprId = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
        const argNode = arenaExprToHc4Node(arena, argExprId, options, depth + 1);
        if (!argNode) return null;
        args.push(argNode);
      }
      if (fnName === "sin" && args.length === 1) return { kind: "sin", child: args[0]! };
      if (fnName === "cos" && args.length === 1) return { kind: "cos", child: args[0]! };
      if (fnName === "sqrt" && args.length === 1) return { kind: "sqrt", child: args[0]! };
      if (fnName === "sqr" && args.length === 1) return { kind: "sqr", child: args[0]! };
      if (fnName === "pow" && args.length === 2) return { kind: "pow", left: args[0]!, right: args[1]! };
      if (
        fnName === "abs" ||
        fnName === "exp" ||
        fnName === "log" ||
        fnName === "ln" ||
        fnName === "atan" ||
        fnName === "tanh"
      ) {
        return { kind: "call", fn: fnName, args };
      }
      return null;
    }
    default:
      return null;
  }
}

function collectExprNodeVarNames(node: ExprNode, out: Set<string>): void {
  switch (node.kind) {
    case "var":
      out.add(node.name);
      return;
    case "const":
      return;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      collectExprNodeVarNames(node.child, out);
      return;
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      collectExprNodeVarNames(node.left, out);
      collectExprNodeVarNames(node.right, out);
      return;
    case "call":
      for (const a of node.args) collectExprNodeVarNames(a, out);
      return;
  }
}

function evalExprNodeNumeric(node: ExprNode, assignment: Map<string, number>): number {
  switch (node.kind) {
    case "var":
      return assignment.get(node.name) ?? 0;
    case "const":
      return node.value;
    case "neg":
      return -evalExprNodeNumeric(node.child, assignment);
    case "sqr": {
      const v = evalExprNodeNumeric(node.child, assignment);
      return v * v;
    }
    case "sqrt":
      return Math.sqrt(evalExprNodeNumeric(node.child, assignment));
    case "sin":
      return Math.sin(evalExprNodeNumeric(node.child, assignment));
    case "cos":
      return Math.cos(evalExprNodeNumeric(node.child, assignment));
    case "add":
      return evalExprNodeNumeric(node.left, assignment) + evalExprNodeNumeric(node.right, assignment);
    case "sub":
      return evalExprNodeNumeric(node.left, assignment) - evalExprNodeNumeric(node.right, assignment);
    case "mul":
      return evalExprNodeNumeric(node.left, assignment) * evalExprNodeNumeric(node.right, assignment);
    case "div": {
      const denom = evalExprNodeNumeric(node.right, assignment);
      return denom === 0 ? NaN : evalExprNodeNumeric(node.left, assignment) / denom;
    }
    case "pow":
      return Math.pow(evalExprNodeNumeric(node.left, assignment), evalExprNodeNumeric(node.right, assignment));
    case "call": {
      const fn = node.fn.toLowerCase();
      const a0 = node.args[0] ? evalExprNodeNumeric(node.args[0], assignment) : NaN;
      if (fn === "abs") return Math.abs(a0);
      if (fn === "exp") return Math.exp(a0);
      if (fn === "log" || fn === "ln") return Math.log(a0);
      if (fn === "atan") return Math.atan(a0);
      if (fn === "tanh") return Math.tanh(a0);
      return NaN;
    }
  }
}

function isConstraintSatisfiedAt(c: NonlinearConstraint, assignment: Map<string, number>, eps = 1e-6): boolean {
  const lhs = evalExprNodeNumeric(c.expr, assignment);
  if (!Number.isFinite(lhs)) return false;
  const diff = lhs - c.rhs;
  switch (c.rel) {
    case "==":
      return Math.abs(diff) <= eps;
    case "<=":
      return diff <= eps;
    case "<":
      return diff < -eps;
    case ">=":
      return diff >= -eps;
    case ">":
      return diff > eps;
    case "!=":
      return Math.abs(diff) > eps;
  }
}

function isExplicitFixedTrue(arena: DAEBuilder, varIdx: number): boolean {
  if ((arena.getVarFlags(varIdx) & FLAG_VAR_FIXED) !== 0) return true;
  const fixedExpr = arena.getVarAttr(varIdx, "fixed");
  if (fixedExpr === undefined || fixedExpr < 0) return false;
  const k = arena.getExprKind(fixedExpr);
  if (k === ExprKind.BoolLiteral) return arena.getExprData1(fixedExpr) !== 0;
  if (k === ExprKind.IntLiteral) return arena.getExprData1(fixedExpr) !== 0;
  if (k === ExprKind.RealLiteral) return arena.getExprRealValue(fixedExpr) !== 0;
  return false;
}

function extractAssertRelationalConstraints(
  arena: DAEBuilder,
  exprId: number,
  timeValue: number,
  out: Array<{ constraint: NonlinearConstraint; label: string }>,
): void {
  if (exprId < 0 || arena.getExprKind(exprId) !== ExprKind.Binary) return;
  const op = arena.getExprData1(exprId);
  const leftId = arena.getExprLeft(exprId);
  const rightId = arena.getExprRight(exprId);

  if (op === BinOp.And) {
    extractAssertRelationalConstraints(arena, leftId, timeValue, out);
    extractAssertRelationalConstraints(arena, rightId, timeValue, out);
    return;
  }

  let rel: NonlinearConstraint["rel"] | null = null;
  if (op === BinOp.Eq) rel = "==";
  else if (op === BinOp.Lte) rel = "<=";
  else if (op === BinOp.Lt) rel = "<";
  else if (op === BinOp.Gte) rel = ">=";
  else if (op === BinOp.Gt) rel = ">";
  else if (op === BinOp.Neq) rel = "!=";
  if (!rel) return;

  const lNode = arenaExprToHc4Node(arena, leftId, { timeValue });
  const rNode = arenaExprToHc4Node(arena, rightId, { timeValue });
  if (!lNode || !rNode) return;

  out.push({
    constraint: { expr: { kind: "sub", left: lNode, right: rNode }, rel, rhs: 0 },
    label: printArenaExprText(arena, exprId),
  });
}

function runHc4Fixpoint(
  records: readonly InitializationConstraintRecord[],
  seedBox: Map<string, Interval>,
  maxPasses = 16,
): { feasible: boolean; box: Map<string, Interval> } {
  const box = new Map<string, Interval>();
  for (const [k, iv] of seedBox.entries()) {
    box.set(k, new Interval(iv.lo, iv.hi));
  }

  for (let pass = 0; pass < maxPasses; pass++) {
    const prevSnapshot = new Map<string, [number, number]>();
    for (const [k, iv] of box.entries()) {
      prevSnapshot.set(k, [iv.lo, iv.hi]);
    }

    for (const rec of records) {
      if (!Hc4Contractor.revise(rec.constraint, box)) {
        return { feasible: false, box };
      }
    }

    let changed = false;
    for (const [k, iv] of box.entries()) {
      const prev = prevSnapshot.get(k);
      if (!prev || Math.abs(prev[0] - iv.lo) > 1e-12 || Math.abs(prev[1] - iv.hi) > 1e-12) {
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }

  return { feasible: true, box };
}

function checkRecordsConsistency(
  records: readonly InitializationConstraintRecord[],
  seedBox: Map<string, Interval>,
  maxNlsatIterations: number,
): {
  status: "SAT" | "UNSAT" | "UNKNOWN";
  box: Map<string, Interval>;
  model?: Map<string, number> | undefined;
  conflictingRecordIds?: number[] | undefined;
} {
  const hc4 = runHc4Fixpoint(records, seedBox);
  if (!hc4.feasible) {
    return { status: "UNSAT", box: hc4.box };
  }

  const nlsatPairs: Array<{
    rec: InitializationConstraintRecord;
    nlsat: NonNullable<ReturnType<typeof NlsatSolver.fromNonlinearConstraint>>;
  }> = [];
  let allPolynomial = true;
  const polyVars = new Set<string>();

  for (const rec of records) {
    const parsed = NlsatSolver.fromNonlinearConstraint(rec.id, rec.constraint);
    if (!parsed) {
      allPolynomial = false;
      continue;
    }
    nlsatPairs.push({ rec, nlsat: parsed });
    for (const v of parsed.vars) polyVars.add(v);
  }

  if (nlsatPairs.length > 0 && polyVars.size <= 12 && nlsatPairs.length <= 32) {
    const finiteBounds = new Map<string, { lo: number; hi: number }>();
    for (const vName of polyVars) {
      const iv = hc4.box.get(vName);
      if (iv && (Number.isFinite(iv.lo) || Number.isFinite(iv.hi))) {
        finiteBounds.set(vName, { lo: iv.lo, hi: iv.hi });
      }
    }

    const solver = new NlsatSolver(
      nlsatPairs.map((p) => p.nlsat),
      Array.from(polyVars).sort(),
      finiteBounds,
    );
    const res = solver.solve(maxNlsatIterations);
    if (res.status === "UNSAT") {
      return {
        status: "UNSAT",
        box: hc4.box,
        conflictingRecordIds: res.conflictingConstraintIds,
      };
    }
    if (res.status === "SAT" && res.model && allPolynomial) {
      return {
        status: "SAT",
        box: hc4.box,
        model: res.model,
      };
    }
  }

  // Fallback witness check at contracted box midpoints (handles transcendental or large polynomial cases)
  const midWitness = new Map<string, number>();
  for (const [k, iv] of hc4.box.entries()) {
    if (Number.isFinite(iv.lo) && Number.isFinite(iv.hi)) {
      midWitness.set(k, 0.5 * (iv.lo + iv.hi));
    } else if (Number.isFinite(iv.lo)) {
      midWitness.set(k, iv.lo);
    } else if (Number.isFinite(iv.hi)) {
      midWitness.set(k, iv.hi);
    } else {
      midWitness.set(k, 0);
    }
  }

  if (records.every((r) => isConstraintSatisfiedAt(r.constraint, midWitness, 1e-5))) {
    return { status: "SAT", box: hc4.box, model: midWitness };
  }

  return { status: "UNKNOWN", box: hc4.box };
}

function extractMinimalConflictingCore(
  allRecords: readonly InitializationConstraintRecord[],
  seedBox: Map<string, Interval>,
  hintIds: readonly number[] | undefined,
  maxNlsatIterations: number,
): InitializationConstraintRecord[] {
  // Always keep parameter bindings as background context if needed, but allow shrinking
  // explicit initial equations, fixed starts, and bounds to a 1-minimal core.
  let working = [...allRecords];
  if (hintIds && hintIds.length > 0) {
    const hintSet = new Set(hintIds);
    const hinted = working.filter((r) => hintSet.has(r.id));
    if (hinted.length > 0) {
      const checkHinted = checkRecordsConsistency(hinted, new Map(), maxNlsatIterations);
      if (checkHinted.status === "UNSAT") {
        working = hinted;
      }
    }
  }

  // Greedy deletion minimization (MUS extraction)
  for (let i = working.length - 1; i >= 0; i--) {
    if (working.length <= 1) break;
    const candidate = working.filter((_, idx) => idx !== i);
    const check = checkRecordsConsistency(candidate, seedBox, maxNlsatIterations);
    if (check.status === "UNSAT") {
      working = candidate;
    }
  }

  return working;
}

/**
 * Verifies initialization system consistency (`initial equation`, `start`/`fixed` bindings,
 * parameter bindings, and `min`/`max` bounds) on a flattened `DAEBuilder` arena using
 * `DaeIntervalEvaluator`, `Hc4Contractor`, and `NlsatSolver`.
 *
 * Emits:
 *   - `M7113` (`FORMAL_INITIALIZATION_CONFLICT`) with a minimal conflicting initial-equation core
 *   - `M7114` (`FORMAL_INITIALIZATION_CONSISTENT`) when explicit initialization constraints are certified consistent
 */
export function verifyInitializationFormal(
  arena: DAEBuilder,
  className: string,
  classRange: Range | null = null,
  options: InitializationVerificationOptions = {},
): InitializationVerificationResult {
  const evaluator = new DaeIntervalEvaluator(arena, { checkAttributes: true });
  const classCst = options.classCst ?? null;
  const maxNlsatIterations = options.maxNlsatIterations ?? 500;
  const emitConsistentInfo = options.emitConsistentInfo ?? true;

  let timeValue = 0;
  if (arena.startTimeExprId !== undefined && arena.startTimeExprId >= 0) {
    const tIv = evaluator.evaluateExpr(arena.startTimeExprId).interval;
    if (!tIv.isBottom() && Number.isFinite(tIv.low) && tIv.low === tIv.high) {
      timeValue = tIv.low;
    }
  }

  const records: InitializationConstraintRecord[] = [];
  const seedBox = new Map<string, Interval>();
  const primaryInitVars = new Set<string>();
  let nextId = 1;
  let hasExplicitInitConstraints = false;

  // 1. Collect variable min/max bounds, parameter bindings, and fixed=true start constraints
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v) || arena.isVarVirtual(v)) continue;
    const vType = arena.getVarType(v);
    if (vType !== VarType.Real && vType !== VarType.Integer && vType !== VarType.Boolean) continue;

    const vName = arena.getVarName(v);
    if (!vName || vName.startsWith("$")) continue;

    const varRange = resolveArenaOffsetRange(arena.getVarSourceRange?.(v), classCst, classRange);
    const varb = arena.getVarVariability(v);
    const caus = arena.getVarCausality(v);

    let lo = -Infinity;
    let hi = Infinity;
    const minExpr = arena.getVarAttr(v, "min");
    if (minExpr !== undefined && minExpr >= 0) {
      const mIv = evaluator.evaluateExpr(minExpr).interval;
      if (!mIv.isBottom() && Number.isFinite(mIv.low)) lo = mIv.low;
    }
    const maxExpr = arena.getVarAttr(v, "max");
    if (maxExpr !== undefined && maxExpr >= 0) {
      const mIv = evaluator.evaluateExpr(maxExpr).interval;
      if (!mIv.isBottom() && Number.isFinite(mIv.high)) hi = mIv.high;
    }

    if (Number.isFinite(lo) || Number.isFinite(hi)) {
      seedBox.set(vName, new Interval(lo, hi));
      if (Number.isFinite(lo)) {
        records.push({
          id: nextId++,
          label: `${vName} >= ${lo} (min)`,
          sourceKind: "min_max_bound",
          constraint: { expr: { kind: "var", name: vName }, rel: ">=", rhs: lo },
          range: varRange,
          varIdx: v,
        });
      }
      if (Number.isFinite(hi)) {
        records.push({
          id: nextId++,
          label: `${vName} <= ${hi} (max)`,
          sourceKind: "min_max_bound",
          constraint: { expr: { kind: "var", name: vName }, rel: "<=", rhs: hi },
          range: varRange,
          varIdx: v,
        });
      }
    }

    // Parameter/Constant explicit binding
    if (varb === Variability.Parameter || varb === Variability.Constant) {
      const bindExpr = arena.getVarBindingExpr(v) ?? arena.getVarExpression(v);
      if (bindExpr !== undefined && bindExpr >= 0) {
        const bNode = arenaExprToHc4Node(arena, bindExpr, { timeValue });
        if (bNode) {
          const bLabel = `${vName} = ${printArenaExprText(arena, bindExpr)}`;
          records.push({
            id: nextId++,
            label: bLabel,
            sourceKind: "parameter_binding",
            constraint: {
              expr: { kind: "sub", left: { kind: "var", name: vName }, right: bNode },
              rel: "==",
              rhs: 0,
            },
            range: varRange,
            varIdx: v,
          });
        }
      }
      continue;
    }

    // Fixed start attribute (fixed = true)
    if (caus !== Causality.Input && isExplicitFixedTrue(arena, v)) {
      hasExplicitInitConstraints = true;
      primaryInitVars.add(vName);
      const startExpr = arena.getVarAttr(v, "start");
      if (startExpr !== undefined && startExpr >= 0) {
        const sNode = arenaExprToHc4Node(arena, startExpr, { timeValue });
        if (sNode) {
          records.push({
            id: nextId++,
            label: `${vName}(start=${printArenaExprText(arena, startExpr)}, fixed=true)`,
            sourceKind: "fixed_start",
            constraint: {
              expr: { kind: "sub", left: { kind: "var", name: vName }, right: sNode },
              rel: "==",
              rhs: 0,
            },
            range: varRange,
            varIdx: v,
          });
        }
      } else {
        const sVal = arena.getVarStartValue(v);
        if (Number.isFinite(sVal)) {
          records.push({
            id: nextId++,
            label: `${vName}(start=${sVal}, fixed=true)`,
            sourceKind: "fixed_start",
            constraint: { expr: { kind: "var", name: vName }, rel: "==", rhs: sVal },
            range: varRange,
            varIdx: v,
          });
        }
      }
    }
  }

  // 2. Collect initial equations and initial assert calls
  for (let eq = 0; eq < arena.eqCount; eq++) {
    if (arena.isEqRemoved?.(eq)) continue;
    const ek = arena.getEqKind(eq);
    const isInit = ek === EqKind.InitialSimple || ek === EqKind.InitialFunctionCall || Boolean(arena.isEqInitial?.(eq));
    if (!isInit) continue;

    const eqRange = resolveArenaOffsetRange(arena.getEqSourceRange?.(eq), classCst, classRange);

    if (ek === EqKind.InitialFunctionCall) {
      const callExpr = arena.getEqLhs(eq);
      if (callExpr >= 0 && arena.getExprKind(callExpr) === ExprKind.Call) {
        const fnName = arena.interner.resolve(arena.getExprData1(callExpr));
        if (fnName === "assert" && arena.getExprRight(callExpr) >= 1) {
          hasExplicitInitConstraints = true;
          const extracted: Array<{ constraint: NonlinearConstraint; label: string }> = [];
          extractAssertRelationalConstraints(arena, arena.getExprLeft(callExpr), timeValue, extracted);
          for (const item of extracted) {
            collectExprNodeVarNames(item.constraint.expr, primaryInitVars);
            records.push({
              id: nextId++,
              label: `assert(${item.label})`,
              sourceKind: "initial_assert",
              constraint: item.constraint,
              range: eqRange,
              eqIdx: eq,
            });
          }
        }
      }
      continue;
    }

    if (ek === EqKind.InitialSimple || ek === EqKind.Simple) {
      const lhs = arena.getEqLhs(eq);
      const rhs = arena.getEqRhs(eq);
      const lNode = arenaExprToHc4Node(arena, lhs, { timeValue });
      const rNode = arenaExprToHc4Node(arena, rhs, { timeValue });
      if (!lNode || !rNode) continue;
      hasExplicitInitConstraints = true;
      collectExprNodeVarNames(lNode, primaryInitVars);
      collectExprNodeVarNames(rNode, primaryInitVars);
      records.push({
        id: nextId++,
        label: `${printArenaExprText(arena, lhs)} = ${printArenaExprText(arena, rhs)}`,
        sourceKind: "initial_equation",
        constraint: {
          expr: { kind: "sub", left: lNode, right: rNode },
          rel: "==",
          rhs: 0,
        },
        range: eqRange,
        eqIdx: eq,
      });
    }
  }

  // 3. Include coupled non-initial algebraic Simple equations (without der()) whose variables
  //    already appear in explicit initialization equations, so algebraic+initial conflicts are detected.
  if (hasExplicitInitConstraints && primaryInitVars.size > 0) {
    for (let eq = 0; eq < arena.eqCount; eq++) {
      if (arena.isEqRemoved?.(eq)) continue;
      if (arena.getEqKind(eq) !== EqKind.Simple || arena.isEqInitial?.(eq)) continue;
      const lhs = arena.getEqLhs(eq);
      const rhs = arena.getEqRhs(eq);
      const lNode = arenaExprToHc4Node(arena, lhs, { timeValue });
      const rNode = arenaExprToHc4Node(arena, rhs, { timeValue });
      if (!lNode || !rNode) continue;

      const eqVars = new Set<string>();
      collectExprNodeVarNames(lNode, eqVars);
      collectExprNodeVarNames(rNode, eqVars);
      if (eqVars.size === 0) continue;
      // Skip differential equations unless der(...) itself was explicitly constrained in initial equations
      const hasUncoupledDer = Array.from(eqVars).some((vn) => vn.startsWith("der(") && !primaryInitVars.has(vn));
      if (hasUncoupledDer) continue;

      const allCoupled = Array.from(eqVars).every((vn) => primaryInitVars.has(vn));
      if (!allCoupled) continue;

      const eqRange = resolveArenaOffsetRange(arena.getEqSourceRange?.(eq), classCst, classRange);
      records.push({
        id: nextId++,
        label: `${printArenaExprText(arena, lhs)} = ${printArenaExprText(arena, rhs)}`,
        sourceKind: "coupled_algebraic",
        constraint: {
          expr: { kind: "sub", left: lNode, right: rNode },
          rel: "==",
          rhs: 0,
        },
        range: eqRange,
        eqIdx: eq,
      });
    }
  }

  if (!hasExplicitInitConstraints) {
    return {
      status: "CERTIFIED_CONSISTENT",
      hasExplicitInitConstraints: false,
      contractedBox: seedBox,
      conflictingCore: [],
      diagnostics: [],
      summary: `No explicit initial equations or fixed=true bindings in '${className}'.`,
    };
  }

  const check = checkRecordsConsistency(records, seedBox, maxNlsatIterations);
  const diagnostics: ModelicaFormalDiagnostic[] = [];

  if (check.status === "UNSAT") {
    const core = extractMinimalConflictingCore(records, seedBox, check.conflictingRecordIds, maxNlsatIterations);
    const coreDesc = core.map((c) => c.label).join("; ");
    const diagRange =
      core.find((c) => c.sourceKind === "initial_equation" || c.sourceKind === "initial_assert")?.range ??
      core[0]?.range ??
      classRange;

    diagnostics.push(
      makeInitDiag(ModelicaErrorCode.FORMAL_INITIALIZATION_CONFLICT, className, diagRange, [className, coreDesc]),
    );

    return {
      status: "CONFLICT",
      hasExplicitInitConstraints: true,
      contractedBox: check.box,
      conflictingCore: core,
      diagnostics,
      summary: `UNSAT initialization conflict in '${className}': ${coreDesc}`,
    };
  }

  if (check.status === "SAT") {
    const witnessPreview = check.model
      ? Array.from(check.model.entries())
          .filter(([k]) => primaryInitVars.has(k))
          .slice(0, 4)
          .map(([k, val]) => `${k} = ${Number.isInteger(val) ? val : Number(val.toFixed(6))}`)
          .join(", ") || "feasible point verified"
      : "feasible box verified";

    if (emitConsistentInfo) {
      diagnostics.push(
        makeInitDiag(ModelicaErrorCode.FORMAL_INITIALIZATION_CONSISTENT, className, classRange, [
          className,
          witnessPreview,
        ]),
      );
    }

    return {
      status: "CERTIFIED_CONSISTENT",
      hasExplicitInitConstraints: true,
      witnessPoint: check.model,
      contractedBox: check.box,
      conflictingCore: [],
      diagnostics,
      summary: `SAT initialization certified for '${className}': ${witnessPreview}`,
    };
  }

  return {
    status: "UNKNOWN",
    hasExplicitInitConstraints: true,
    contractedBox: check.box,
    conflictingCore: [],
    diagnostics: [],
    summary: `Initialization consistency inconclusive for '${className}'.`,
  };
}

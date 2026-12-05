// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Hybrid Abstract Interpretation + CHC/CEGAR Refiner.
 *
 * Couples fast Abstract Interpretation (`FixpointSolver` over `ReducedProductState`)
 * with symbolic Constrained Horn Clause / Counterexample-Guided Abstraction Refinement
 * (`ChcLowering`, `SpacerEngine`, `CraigInterpolator`, `DpllTSolver`):
 *   1. Runs fast AI first and skips all `proven_safe` checks.
 *   2. Lowers remaining `potential_bug` alarms into `ChcSystem` and solves via
 *      `SpacerEngine` + `CraigInterpolator` + `DpllTSolver`.
 *   3. Classifies each alarm as:
 *      - `"discharged"` (`proven_safe`) with synthesized inductive invariant and
 *        extracted widening thresholds / trace-partitioning predicates,
 *      - `"witnessed"` (`definite_bug`) with a concrete counterexample trace,
 *      - `"inconclusive"` (`potential_bug`) when budget is exhausted.
 *   4. Feeds extracted numeric widening thresholds and trace-partitioning predicates
 *      back into a second AI pass via `refineWithThresholds(...)`.
 */

import type { ExprNode, NonlinearConstraint } from "@modelscript/runtime";
import type { GenericCFG } from "../abstract_interpretation/cfg.js";
import {
  type EdgeTransferFunction,
  FixpointSolver,
  type InstructionTransferFunction,
  type RTECheckResult,
  type RTEVerdict,
  type VerificationSummary,
} from "../abstract_interpretation/fixpoint_solver.js";
import type { ReducedProductState } from "../abstract_interpretation/reduced_product.js";
import { CraigInterpolator, type LinearConstraint } from "../craig_interpolator.js";
import { DpllTSolver, type SmtProblem } from "../dpll_t_solver.js";
import {
  formatConstraint,
  type InductiveSpec,
  negateConstraint,
  primeConstraint,
  substituteExpr,
  toPrimedVar,
  toUnprimedVar,
} from "../inductive_prover.js";
import {
  type CegarRefinementOptions,
  type CegarRefinementReport,
  type CfgAlarmSpec,
  lowerCfgAlarmToChc,
  runCegarRefinement,
} from "./cfg_cegar_verifier.js";
import { ChcLowering } from "./chc_lowering.js";
import { type SpacerCounterexampleStep, SpacerEngine, type SpacerResult } from "./spacer_engine.js";

export interface AiCfgAlarmSpec extends CfgAlarmSpec {
  readonly instId?: number | undefined;
  readonly verdict?: RTEVerdict | undefined;
}

export interface TracePartitionPredicate {
  readonly id: string;
  readonly expression: string;
  readonly variable?: string | undefined;
  readonly rel: "<=" | ">=" | "<" | ">" | "==" | "!=";
  readonly threshold: number;
  readonly constraint?: NonlinearConstraint | undefined;
  readonly sourceAlarmId?: string | undefined;
}

export interface AiCegarAlarmOutcome {
  readonly alarmId: string;
  readonly instId?: number | undefined;
  readonly status: "discharged" | "witnessed" | "inconclusive";
  readonly verdict: RTEVerdict;
  readonly classification: "green" | "red" | "orange";
  readonly skippedByAi: boolean;
  readonly invariant?: string | undefined;
  readonly invariantConstraints?: NonlinearConstraint[] | undefined;
  readonly counterexample?: Record<string, number> | undefined;
  readonly counterexampleTrace?: SpacerCounterexampleStep[] | undefined;
  readonly extractedThresholds: number[];
  readonly extractedPredicates: TracePartitionPredicate[];
  readonly iterations: number;
  readonly reason?: string | undefined;
}

export interface AiCegarRefinementReport {
  readonly initialSummary?: VerificationSummary | undefined;
  readonly refinedSummary?: VerificationSummary | undefined;
  readonly outcomes: AiCegarAlarmOutcome[];
  readonly refinedChecks: RTECheckResult[];
  readonly dischargedCount: number;
  readonly witnessedCount: number;
  readonly inconclusiveCount: number;
  readonly skippedSafeCount: number;
  readonly extractedThresholds: number[];
  readonly extractedPredicates: TracePartitionPredicate[];
  readonly secondAiPassTriggered: boolean;
}

export interface CfgAiRunSpec {
  readonly cfg: GenericCFG;
  readonly transferFn: InstructionTransferFunction;
  readonly edgeTransferFn?: EdgeTransferFunction | undefined;
  readonly initialState?: ReducedProductState | undefined;
  readonly thresholds?: number[] | undefined;
  readonly maxWideningSteps?: number | undefined;
  /** Optional hook allowing callers to refine transfer/edge functions using discovered predicates. */
  readonly refineWithPredicates?: (
    predicates: readonly TracePartitionPredicate[],
    thresholds: readonly number[],
  ) =>
    | {
        transferFn?: InstructionTransferFunction | undefined;
        edgeTransferFn?: EdgeTransferFunction | undefined;
        initialState?: ReducedProductState | undefined;
      }
    | undefined;
}

export type AlarmSpecBuilder = (
  check: RTECheckResult,
  summary: VerificationSummary,
  cfg: GenericCFG,
) => AiCfgAlarmSpec | null | undefined;

export type AlarmSpecResolver = readonly AiCfgAlarmSpec[] | ReadonlyMap<number, AiCfgAlarmSpec> | AlarmSpecBuilder;

export interface AiCegarRefinerOptions {
  readonly maxCegarIterations?: number | undefined;
  readonly maxFrames?: number | undefined;
  readonly maxWideningSteps?: number | undefined;
  readonly baseThresholds?: readonly number[] | undefined;
}

const DEFAULT_MAX_CEGAR_ITERATIONS = 10;
const DEFAULT_MAX_FRAMES = 15;
const DEFAULT_MAX_WIDENING_STEPS = 20;
const DEFAULT_BASE_THRESHOLDS: readonly number[] = [-1, 0, 1, 10, 100, 1000];
const PREDICATE_NAME = "Inv";

/**
 * Convenience wrapper over `runCegarRefinement` for verifying CFG alarms via CHC/CEGAR.
 */
export function verifyCfgAlarmsViaCegar(
  alarms: CfgAlarmSpec[],
  options?: CegarRefinementOptions,
): CegarRefinementReport {
  return runCegarRefinement(alarms, options);
}

function normalizeVarName(name: string): string {
  if (name.endsWith("'")) {
    return `${name.slice(0, -1)}_prime`;
  }
  return name;
}

function normalizeConstraint(c: NonlinearConstraint): NonlinearConstraint {
  return {
    expr: substituteExpr(c.expr, normalizeVarName),
    rel: c.rel,
    rhs: c.rhs,
  };
}

function buildInductiveSpec(alarm: CfgAlarmSpec, extraInvariants: NonlinearConstraint[] = []): InductiveSpec {
  const vars = alarm.variables.map((v) => toUnprimedVar(normalizeVarName(v)));
  return {
    variables: vars,
    init: alarm.initConstraints.map(normalizeConstraint),
    transition: alarm.transitionConstraints.map(normalizeConstraint),
    invariant: [...alarm.safetyCondition.map(normalizeConstraint), ...extraInvariants.map(normalizeConstraint)],
  };
}

function checkConstraintsSat(
  constraints: NonlinearConstraint[],
  useNlsat = true,
): {
  status: "SAT" | "UNSAT" | "UNKNOWN";
  model: Map<string, number>;
} {
  if (constraints.length === 0) {
    return { status: "SAT", model: new Map() };
  }

  const theoryLits = new Map<number, NonlinearConstraint>();
  const clauses: number[][] = [];
  let litId = 1;
  for (const c of constraints) {
    theoryLits.set(litId, c);
    clauses.push([litId]);
    litId++;
  }

  const problem: SmtProblem = {
    clauses,
    theoryLiterals: theoryLits,
    useNlsat,
  };

  const res = new DpllTSolver(problem).solve();
  if (res.status === "DELTA_SAT") {
    const model = new Map<string, number>();
    if (res.solutionBox) {
      for (const [k, interval] of res.solutionBox.entries()) {
        model.set(k, interval.mid);
      }
    }
    return { status: "SAT", model };
  }
  if (res.status === "UNKNOWN") {
    return { status: "UNKNOWN", model: new Map() };
  }
  return { status: "UNSAT", model: new Map() };
}

function toLinearWithStrictRelaxation(c: NonlinearConstraint): LinearConstraint[] | null {
  const direct = CraigInterpolator.toLinearConstraints(c);
  if (direct) return direct;

  if (c.rel === "<") {
    return CraigInterpolator.toLinearConstraints({
      expr: c.expr,
      rel: "<=",
      rhs: c.rhs - 1e-3,
    });
  }
  if (c.rel === ">") {
    return CraigInterpolator.toLinearConstraints({
      expr: c.expr,
      rel: ">=",
      rhs: c.rhs + 1e-3,
    });
  }
  return null;
}

function buildLinearConstraint(coeffs: Map<string, number>, rhs: number): NonlinearConstraint {
  const terms: ExprNode[] = [];
  for (const [varName, coeff] of coeffs.entries()) {
    const rounded = Math.round(coeff * 1e5) / 1e5;
    if (Math.abs(rounded) < 1e-8) continue;
    if (rounded === 1) {
      terms.push({ kind: "var", name: varName });
    } else if (rounded === -1) {
      terms.push({ kind: "neg", child: { kind: "var", name: varName } });
    } else {
      terms.push({
        kind: "mul",
        left: { kind: "const", value: rounded },
        right: { kind: "var", name: varName },
      });
    }
  }

  let expr: ExprNode = { kind: "const", value: 0 };
  const first = terms[0];
  if (first !== undefined) {
    expr = first;
    for (let i = 1; i < terms.length; i++) {
      const next = terms[i];
      if (!next) continue;
      if (next.kind === "neg") {
        expr = { kind: "sub", left: expr, right: next.child };
      } else {
        expr = { kind: "add", left: expr, right: next };
      }
    }
  }

  return { expr, rel: "<=", rhs };
}

function isLemmaInductive(
  lemma: NonlinearConstraint,
  spec: InductiveSpec,
  existingLemmas: NonlinearConstraint[],
): boolean {
  for (const negInit of negateConstraint(lemma)) {
    const initCheck = checkConstraintsSat([...spec.init, negInit]);
    if (initCheck.status !== "UNSAT") {
      return false;
    }
  }

  const primedLemma = primeConstraint(lemma);
  const premises = [...spec.invariant, ...existingLemmas, lemma, ...spec.transition];
  for (const negStep of negateConstraint(primedLemma)) {
    const stepCheck = checkConstraintsSat([...premises, negStep]);
    if (stepCheck.status !== "UNSAT") {
      return false;
    }
  }

  return true;
}

function synthesizeInductiveRefinements(
  spec: InductiveSpec,
  learnedLemmas: NonlinearConstraint[],
): NonlinearConstraint[] {
  const seenKeys = new Set<string>([...spec.invariant, ...learnedLemmas].map((c) => formatConstraint(c)));
  const discovered: NonlinearConstraint[] = [];

  const linA: LinearConstraint[] = [];
  for (const c of [...spec.init, ...spec.transition]) {
    const parsed = CraigInterpolator.toLinearConstraints(c);
    if (parsed) linA.push(...parsed);
  }

  const allTargets = [...spec.invariant, ...learnedLemmas];
  for (const target of allTargets) {
    const primedNegations = negateConstraint(primeConstraint(target));
    for (const neg of primedNegations) {
      const ctiCheck = checkConstraintsSat([...allTargets, ...spec.transition, neg]);
      if (ctiCheck.status !== "SAT") continue;

      const ctiUnprimed = new Map<string, number>();
      for (const v of spec.variables) {
        const val = ctiCheck.model.get(v);
        if (val !== undefined) {
          ctiUnprimed.set(v, val);
        }
      }

      const candidates: NonlinearConstraint[] = [];
      if (ctiUnprimed.size > 0) {
        candidates.push(...CraigInterpolator.synthesizeInductiveLemmas(spec, ctiUnprimed, target));
      }

      if (linA.length > 0) {
        for (const v of spec.variables) {
          const val = ctiUnprimed.get(v);
          if (val === undefined) continue;
          const primedVar = toPrimedVar(v);
          const linB: LinearConstraint[] = [
            { coeffs: new Map([[primedVar, 1]]), rhs: val },
            { coeffs: new Map([[primedVar, -1]]), rhs: -val },
          ];
          const interp = CraigInterpolator.interpolateLRA(linA, linB);
          if (interp.status === "INTERPOLANT_FOUND" && interp.linearInterpolant) {
            const unprimedCoeffs = new Map<string, number>();
            for (const [k, coeff] of interp.linearInterpolant.coeffs.entries()) {
              unprimedCoeffs.set(toUnprimedVar(k), coeff);
            }
            if (unprimedCoeffs.size > 0) {
              candidates.push(buildLinearConstraint(unprimedCoeffs, interp.linearInterpolant.rhs));
            }
          }
        }
      }

      for (const cand of candidates) {
        const key = formatConstraint(cand);
        if (seenKeys.has(key)) continue;
        if (isLemmaInductive(cand, spec, learnedLemmas)) {
          seenKeys.add(key);
          discovered.push(cand);
        }
      }
    }
  }

  return discovered;
}

function extractCounterexampleRecord(
  steps: SpacerCounterexampleStep[] | undefined,
  variables: string[],
): Record<string, number> {
  const record: Record<string, number> = {};
  if (!steps || steps.length === 0) return record;

  const lastStep = steps[steps.length - 1];
  if (!lastStep) return record;

  for (const [k, val] of lastStep.state.entries()) {
    record[toUnprimedVar(normalizeVarName(k))] = val;
  }

  for (const rawVar of variables) {
    const v = toUnprimedVar(normalizeVarName(rawVar));
    if (record[v] !== undefined) continue;
    for (let idx = steps.length - 2; idx >= 0; idx--) {
      const step = steps[idx];
      if (!step) continue;
      const val = step.state.get(v);
      if (val !== undefined) {
        record[v] = val;
        break;
      }
    }
  }

  return record;
}

function verifyUnrolledTraceSat(
  spec: InductiveSpec,
  depth: number,
): {
  verified: boolean;
  inconclusive: boolean;
  witness: Record<string, number>;
  trace: SpacerCounterexampleStep[];
} {
  const varAtStep = (v: string, step: number): string => `${v}__cegar_${step}`;
  const unrolled: NonlinearConstraint[] = [];

  for (const c of spec.init) {
    unrolled.push({
      expr: substituteExpr(c.expr, (v) => varAtStep(toUnprimedVar(v), 0)),
      rel: c.rel,
      rhs: c.rhs,
    });
  }

  for (let d = 1; d <= depth; d++) {
    const prev = d - 1;
    for (const c of spec.transition) {
      unrolled.push({
        expr: substituteExpr(c.expr, (v) =>
          v.endsWith("_prime") || v.endsWith("'") ? varAtStep(toUnprimedVar(v), d) : varAtStep(toUnprimedVar(v), prev),
        ),
        rel: c.rel,
        rhs: c.rhs,
      });
    }
  }

  let sawUnknown = false;
  for (const safety of spec.invariant) {
    for (const neg of negateConstraint(safety)) {
      const queryAtDepth: NonlinearConstraint = {
        expr: substituteExpr(neg.expr, (v) => varAtStep(toUnprimedVar(v), depth)),
        rel: neg.rel,
        rhs: neg.rhs,
      };
      let check = checkConstraintsSat([...unrolled, queryAtDepth], true);
      if (check.status === "UNSAT") {
        check = checkConstraintsSat([...unrolled, queryAtDepth], false);
      }
      if (check.status === "SAT") {
        const witness: Record<string, number> = {};
        const trace: SpacerCounterexampleStep[] = [];
        for (let s = 0; s <= depth; s++) {
          const stepState = new Map<string, number>();
          for (const v of spec.variables) {
            const val = check.model.get(varAtStep(v, s));
            if (val !== undefined) {
              stepState.set(v, val);
              if (s === depth) {
                witness[v] = val;
              }
            }
          }
          if (stepState.size > 0) {
            trace.push({ step: s, predicate: PREDICATE_NAME, state: stepState });
          }
        }
        return { verified: true, inconclusive: false, witness, trace };
      }
      if (check.status === "UNKNOWN") {
        sawUnknown = true;
      }
    }
  }

  return { verified: false, inconclusive: sawUnknown, witness: {}, trace: [] };
}

function collectDischargedInvariants(
  spec: InductiveSpec,
  spacerResult: SpacerResult,
  learnedLemmas: NonlinearConstraint[],
): { text: string; constraints: NonlinearConstraint[] } {
  const frameInvariants = spacerResult.inductiveInvariants?.get(PREDICATE_NAME) ?? [];
  const collected: NonlinearConstraint[] = [...frameInvariants, ...learnedLemmas];

  if (collected.length === 0 && spec.invariant.length > 0) {
    const linA: LinearConstraint[] = [];
    for (const c of [...spec.invariant, ...spec.transition]) {
      const parsed = toLinearWithStrictRelaxation(c);
      if (parsed) linA.push(...parsed);
    }

    for (const safety of spec.invariant) {
      for (const neg of negateConstraint(primeConstraint(safety))) {
        const linB = toLinearWithStrictRelaxation(neg);
        if (linA.length > 0 && linB && linB.length > 0) {
          const interp = CraigInterpolator.interpolateLRA(linA, linB);
          if (interp.status === "INTERPOLANT_FOUND" && interp.linearInterpolant) {
            const unprimedCoeffs = new Map<string, number>();
            for (const [k, v] of interp.linearInterpolant.coeffs.entries()) {
              unprimedCoeffs.set(toUnprimedVar(k), v);
            }
            if (unprimedCoeffs.size > 0) {
              collected.push(buildLinearConstraint(unprimedCoeffs, interp.linearInterpolant.rhs));
            }
          }
        }
      }
    }
  }

  if (collected.length === 0) {
    collected.push(...spec.invariant);
  }

  const deduped: NonlinearConstraint[] = [];
  const formatted: string[] = [];
  const seen = new Set<string>();
  for (const c of collected) {
    const text = formatConstraint(c);
    if (!seen.has(text)) {
      seen.add(text);
      deduped.push(c);
      formatted.push(text);
    }
  }

  return {
    text: formatted.length > 0 ? formatted.join(" && ") : "true",
    constraints: deduped,
  };
}

function snapNearInteger(val: number): number {
  const nearest = Math.round(val);
  if (Math.abs(val - nearest) < 1e-4) {
    return nearest;
  }
  return Math.round(val * 1e6) / 1e6;
}

function collectExprConstants(node: ExprNode, out: Set<number>): void {
  switch (node.kind) {
    case "const":
      if (Number.isFinite(node.value)) {
        out.add(snapNearInteger(node.value));
      }
      return;
    case "var":
      return;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      collectExprConstants(node.child, out);
      return;
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      collectExprConstants(node.left, out);
      collectExprConstants(node.right, out);
      return;
    case "call":
      for (const arg of node.args) collectExprConstants(arg, out);
      return;
  }
}

function flipComparisonRel(rel: NonlinearConstraint["rel"]): NonlinearConstraint["rel"] {
  switch (rel) {
    case "<=":
      return ">=";
    case ">=":
      return "<=";
    case "<":
      return ">";
    case ">":
      return "<";
    default:
      return rel;
  }
}

function addThresholdNeighborhood(set: Set<number>, val: number): void {
  if (!Number.isFinite(val)) return;
  const snapped = snapNearInteger(val);
  set.add(snapped);
  if (Number.isInteger(snapped)) {
    set.add(snapped - 1);
    set.add(snapped + 1);
  }
}

function findMatchingCheck(
  alarm: AiCfgAlarmSpec,
  checks: readonly RTECheckResult[],
  cfg?: GenericCFG,
): RTECheckResult | undefined {
  if (alarm.instId !== undefined) {
    const byInst = checks.find((c) => c.instId === alarm.instId);
    if (byInst) return byInst;
  }
  if (cfg) {
    for (const block of cfg.blocks.values()) {
      if (block.label === alarm.nodeId || String(block.id) === alarm.nodeId || `bb_${block.id}` === alarm.nodeId) {
        const blockInstIds = new Set(block.instructions.map((i) => i.id));
        const match = checks.find((c) => blockInstIds.has(c.instId));
        if (match) return match;
      }
    }
  }
  return undefined;
}

/**
 * Couples fast Abstract Interpretation (`FixpointSolver`) with CHC/CEGAR
 * (`SpacerEngine`, `CraigInterpolator`, `DpllTSolver`) and iterative threshold feedback.
 */
export class AiCegarRefiner {
  private readonly maxCegarIterations: number;
  private readonly maxFrames: number;
  private readonly maxWideningSteps: number;
  private readonly baseThresholds: readonly number[];

  constructor(options: AiCegarRefinerOptions = {}) {
    this.maxCegarIterations = options.maxCegarIterations ?? DEFAULT_MAX_CEGAR_ITERATIONS;
    this.maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
    this.maxWideningSteps = options.maxWideningSteps ?? DEFAULT_MAX_WIDENING_STEPS;
    this.baseThresholds = options.baseThresholds ?? DEFAULT_BASE_THRESHOLDS;
  }

  /**
   * Extracts numeric widening thresholds (including +/- 1 boundary neighbors) and
   * trace-partitioning predicates from synthesized invariants and Craig interpolants.
   */
  static extractThresholdsAndPredicates(
    constraints: readonly NonlinearConstraint[],
    alarmId?: string,
  ): {
    thresholds: number[];
    predicates: TracePartitionPredicate[];
  } {
    const thresholdSet = new Set<number>();
    const predicates: TracePartitionPredicate[] = [];
    const seenExprs = new Set<string>();

    let predIdx = 0;
    for (const c of constraints) {
      if (Number.isFinite(c.rhs)) {
        addThresholdNeighborhood(thresholdSet, c.rhs);
      }
      collectExprConstants(c.expr, thresholdSet);

      const lin = CraigInterpolator.toLinearConstraints(c);
      if (lin && lin.length > 0) {
        for (const lc of lin) {
          const nonZero = Array.from(lc.coeffs.entries()).filter(([, coeff]) => Math.abs(coeff) > 1e-8);
          if (nonZero.length === 1) {
            const [varName, coeff] = nonZero[0]!;
            const bound = snapNearInteger(lc.rhs / coeff);
            addThresholdNeighborhood(thresholdSet, bound);

            const normalizedRel: "<=" | ">=" | "==" = c.rel === "==" ? "==" : coeff > 0 ? "<=" : ">=";
            const exprText = `${varName} ${normalizedRel} ${bound}`;
            if (!seenExprs.has(exprText)) {
              seenExprs.add(exprText);
              predicates.push({
                id: `${alarmId ?? "interp"}_pred_${predIdx++}`,
                expression: exprText,
                variable: varName,
                rel: normalizedRel,
                threshold: bound,
                constraint: {
                  expr: { kind: "var", name: varName },
                  rel: normalizedRel,
                  rhs: bound,
                },
                ...(alarmId !== undefined ? { sourceAlarmId: alarmId } : {}),
              });
            }
          } else if (nonZero.length > 1) {
            // Preserve multi-variable relational predicate (e.g. i - n <= -1)
            const firstCoeff = Math.abs(nonZero[0]![1]);
            const normRhs = firstCoeff > 1e-8 ? snapNearInteger(lc.rhs / firstCoeff) : lc.rhs;
            addThresholdNeighborhood(thresholdSet, normRhs);
            const exprText = formatConstraint(c);
            if (!seenExprs.has(exprText)) {
              seenExprs.add(exprText);
              predicates.push({
                id: `${alarmId ?? "interp"}_pred_${predIdx++}`,
                expression: exprText,
                rel: c.rel,
                threshold: snapNearInteger(c.rhs),
                constraint: c,
                ...(alarmId !== undefined ? { sourceAlarmId: alarmId } : {}),
              });
            }
          }
        }
      } else {
        const exprText = formatConstraint(c);
        if (!seenExprs.has(exprText)) {
          seenExprs.add(exprText);
          predicates.push({
            id: `${alarmId ?? "interp"}_pred_${predIdx++}`,
            expression: exprText,
            rel: c.rel,
            threshold: snapNearInteger(c.rhs),
            constraint: c,
            ...(alarmId !== undefined ? { sourceAlarmId: alarmId } : {}),
          });
        }
      }
    }

    // Also include single-var non-linear or direct constraints like x > 0
    for (const c of constraints) {
      if (c.expr.kind === "var") {
        const bound = snapNearInteger(c.rhs);
        addThresholdNeighborhood(thresholdSet, bound);
        const exprText = `${c.expr.name} ${c.rel} ${bound}`;
        if (!seenExprs.has(exprText)) {
          seenExprs.add(exprText);
          predicates.push({
            id: `${alarmId ?? "interp"}_pred_${predIdx++}`,
            expression: exprText,
            variable: c.expr.name,
            rel: c.rel,
            threshold: bound,
            constraint: c,
            ...(alarmId !== undefined ? { sourceAlarmId: alarmId } : {}),
          });
        }
      } else if (c.expr.kind === "neg" && c.expr.child.kind === "var") {
        const bound = snapNearInteger(-c.rhs);
        addThresholdNeighborhood(thresholdSet, bound);
        const rel = flipComparisonRel(c.rel);
        const exprText = `${c.expr.child.name} ${rel} ${bound}`;
        if (!seenExprs.has(exprText)) {
          seenExprs.add(exprText);
          predicates.push({
            id: `${alarmId ?? "interp"}_pred_${predIdx++}`,
            expression: exprText,
            variable: c.expr.child.name,
            rel,
            threshold: bound,
            constraint: c,
            ...(alarmId !== undefined ? { sourceAlarmId: alarmId } : {}),
          });
        }
      }
    }

    return {
      thresholds: Array.from(thresholdSet).sort((a, b) => a - b),
      predicates,
    };
  }

  /**
   * Fallback parser extracting numeric widening thresholds and predicates from a
   * formatted invariant string (e.g. `"n <= 25 && i >= 0"`).
   */
  static extractThresholdsAndPredicatesFromInvariantString(
    invariant: string | undefined,
    alarmId?: string,
  ): {
    thresholds: number[];
    predicates: TracePartitionPredicate[];
  } {
    if (!invariant || invariant.trim().length === 0) {
      return { thresholds: [], predicates: [] };
    }
    const thresholdSet = new Set<number>();
    const predicates: TracePartitionPredicate[] = [];
    const parts = invariant
      .split("&&")
      .map((s) => s.trim())
      .filter(Boolean);
    let idx = 0;

    for (const part of parts) {
      const m = part.match(/^([A-Za-z_][A-Za-z0-9_']*)\s*(<=|>=|<|>|==|!=)\s*(-?\d+(?:\.\d+)?)$/);
      if (m) {
        const variable = m[1]!;
        const rel = m[2]! as TracePartitionPredicate["rel"];
        const threshold = snapNearInteger(parseFloat(m[3]!));
        addThresholdNeighborhood(thresholdSet, threshold);
        predicates.push({
          id: `${alarmId ?? "interp"}_str_pred_${idx++}`,
          expression: `${variable} ${rel} ${threshold}`,
          variable,
          rel,
          threshold,
          constraint: {
            expr: { kind: "var", name: variable },
            rel,
            rhs: threshold,
          },
          ...(alarmId !== undefined ? { sourceAlarmId: alarmId } : {}),
        });
      } else {
        const nums = part.match(/-?\d+(?:\.\d+)?/g);
        if (nums) {
          for (const raw of nums) {
            addThresholdNeighborhood(thresholdSet, parseFloat(raw));
          }
        }
      }
    }

    return {
      thresholds: Array.from(thresholdSet).sort((a, b) => a - b),
      predicates,
    };
  }

  /**
   * Verifies a batch of `AiCfgAlarmSpec` alarms, skipping any alarm whose paired
   * `VerificationSummary` check is already `proven_safe`.
   */
  verifyAlarms(
    alarms: readonly AiCfgAlarmSpec[],
    aiSummary?: VerificationSummary,
    cfg?: GenericCFG,
  ): AiCegarRefinementReport {
    const outcomes: AiCegarAlarmOutcome[] = [];
    const allThresholdSet = new Set<number>();
    const allPredicates: TracePartitionPredicate[] = [];
    let dischargedCount = 0;
    let witnessedCount = 0;
    let inconclusiveCount = 0;
    let skippedSafeCount = 0;

    const refinedChecks: RTECheckResult[] = aiSummary ? aiSummary.checks.map((c) => ({ ...c })) : [];

    for (const alarm of alarms) {
      const matchedCheck = aiSummary ? findMatchingCheck(alarm, refinedChecks, cfg) : undefined;
      const effectiveVerdict = matchedCheck?.verdict ?? alarm.verdict;

      if (effectiveVerdict === "proven_safe") {
        skippedSafeCount++;
        dischargedCount++;
        outcomes.push({
          alarmId: alarm.id,
          ...(alarm.instId !== undefined
            ? { instId: alarm.instId }
            : matchedCheck !== undefined
              ? { instId: matchedCheck.instId }
              : {}),
          status: "discharged",
          verdict: "proven_safe",
          classification: "green",
          skippedByAi: true,
          extractedThresholds: [],
          extractedPredicates: [],
          iterations: 0,
          reason: "Proven safe by fast abstract interpretation; skipped CHC/CEGAR.",
        });
        continue;
      }

      if (effectiveVerdict === "definite_bug") {
        witnessedCount++;
        const witness: Record<string, number> = {};
        if (matchedCheck?.witnessValues) {
          for (const [k, raw] of Object.entries(matchedCheck.witnessValues)) {
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) witness[k] = parsed;
          }
        }
        outcomes.push({
          alarmId: alarm.id,
          ...(alarm.instId !== undefined
            ? { instId: alarm.instId }
            : matchedCheck !== undefined
              ? { instId: matchedCheck.instId }
              : {}),
          status: "witnessed",
          verdict: "definite_bug",
          classification: "red",
          skippedByAi: true,
          ...(Object.keys(witness).length > 0 ? { counterexample: witness } : {}),
          extractedThresholds: [],
          extractedPredicates: [],
          iterations: 0,
          reason: "Definite bug already established by fast abstract interpretation.",
        });
        continue;
      }

      const outcome = this.verifySingleAlarm(alarm, matchedCheck?.instId);
      outcomes.push(outcome);

      for (const th of outcome.extractedThresholds) {
        allThresholdSet.add(th);
      }
      allPredicates.push(...outcome.extractedPredicates);

      if (outcome.status === "discharged") {
        dischargedCount++;
      } else if (outcome.status === "witnessed") {
        witnessedCount++;
      } else {
        inconclusiveCount++;
      }

      if (matchedCheck) {
        const idx = refinedChecks.indexOf(matchedCheck);
        if (idx >= 0) {
          refinedChecks[idx] = {
            ...matchedCheck,
            verdict: outcome.verdict,
            description:
              outcome.status === "discharged"
                ? `${matchedCheck.description} [CHC-CEGAR discharged: ${outcome.invariant ?? "safe"}]`
                : outcome.status === "witnessed"
                  ? `${matchedCheck.description} [CHC-CEGAR witnessed]`
                  : matchedCheck.description,
            ...(outcome.counterexample
              ? {
                  witnessValues: Object.fromEntries(
                    Object.entries(outcome.counterexample).map(([k, v]) => [k, String(v)]),
                  ),
                }
              : {}),
          };
        }
      }
    }

    // Count any remaining proven_safe checks from AI summary that had no alarm spec attached
    if (aiSummary) {
      const coveredInstIds = new Set(outcomes.map((o) => o.instId).filter((id): id is number => id !== undefined));
      for (const check of aiSummary.checks) {
        if (check.verdict === "proven_safe" && !coveredInstIds.has(check.instId)) {
          skippedSafeCount++;
        }
      }
    }

    return {
      initialSummary: aiSummary,
      outcomes,
      refinedChecks,
      dischargedCount,
      witnessedCount,
      inconclusiveCount,
      skippedSafeCount,
      extractedThresholds: Array.from(allThresholdSet).sort((a, b) => a - b),
      extractedPredicates: allPredicates,
      secondAiPassTriggered: false,
    };
  }

  /**
   * Runs fast AI on `runSpec` first, skips `proven_safe` alarms, and verifies
   * remaining `potential_bug` alarms via CHC/CEGAR.
   */
  refine(runSpec: CfgAiRunSpec, alarmResolver: AlarmSpecResolver): AiCegarRefinementReport;
  refine(cfg: GenericCFG, summary: VerificationSummary, alarmResolver: AlarmSpecResolver): AiCegarRefinementReport;
  refine(alarms: readonly AiCfgAlarmSpec[], summary?: VerificationSummary): AiCegarRefinementReport;
  refine(
    first: CfgAiRunSpec | GenericCFG | readonly AiCfgAlarmSpec[],
    second?: AlarmSpecResolver | VerificationSummary,
    third?: AlarmSpecResolver,
  ): AiCegarRefinementReport {
    if (Array.isArray(first)) {
      return this.verifyAlarms(first, second as VerificationSummary | undefined);
    }

    if ("blocks" in first && "edges" in first) {
      const cfg = first as GenericCFG;
      const summary = second as VerificationSummary;
      const alarms = this.resolveAlarms(summary, cfg, third!);
      return this.verifyAlarms(alarms, summary, cfg);
    }

    const runSpec = first as CfgAiRunSpec;
    const solver = new FixpointSolver(
      runSpec.cfg,
      runSpec.transferFn,
      runSpec.thresholds ? [...runSpec.thresholds] : [...this.baseThresholds],
      runSpec.maxWideningSteps ?? this.maxWideningSteps,
      runSpec.edgeTransferFn,
    );
    const initialSummary = solver.solve(runSpec.initialState);
    const alarms = this.resolveAlarms(initialSummary, runSpec.cfg, second as AlarmSpecResolver);
    return this.verifyAlarms(alarms, initialSummary, runSpec.cfg);
  }

  /**
   * Executes Pass 1 AI -> CHC/CEGAR on `potential_bug` alarms -> extracts widening
   * thresholds and trace-partitioning predicates from Craig interpolants/invariants ->
   * runs a second AI pass with the refined thresholds/predicates.
   */
  refineWithThresholds(
    runSpec: CfgAiRunSpec,
    alarmResolver: AlarmSpecResolver,
    extraThresholds?: readonly number[],
  ): AiCegarRefinementReport;
  refineWithThresholds(
    alarmSpecs: readonly AiCfgAlarmSpec[],
    runSpec: CfgAiRunSpec,
    extraThresholds?: readonly number[],
  ): AiCegarRefinementReport;
  refineWithThresholds(
    alarmSpecs: readonly AiCfgAlarmSpec[],
    cfg: GenericCFG,
    transferFn: InstructionTransferFunction,
    edgeTransferFn?: EdgeTransferFunction,
    initialState?: ReducedProductState,
  ): AiCegarRefinementReport;
  refineWithThresholds(
    first: CfgAiRunSpec | readonly AiCfgAlarmSpec[],
    second: AlarmSpecResolver | CfgAiRunSpec | GenericCFG,
    third?: readonly number[] | InstructionTransferFunction,
    fourth?: EdgeTransferFunction,
    fifth?: ReducedProductState,
  ): AiCegarRefinementReport {
    let runSpec: CfgAiRunSpec;
    let alarmResolver: AlarmSpecResolver;
    let extraThresholds: readonly number[] = [];

    if (Array.isArray(first)) {
      alarmResolver = first;
      if ("blocks" in second && "edges" in second) {
        runSpec = {
          cfg: second as GenericCFG,
          transferFn: third as InstructionTransferFunction,
          edgeTransferFn: fourth,
          initialState: fifth,
        };
      } else {
        runSpec = second as CfgAiRunSpec;
        extraThresholds = (third as readonly number[] | undefined) ?? [];
      }
    } else {
      runSpec = first as CfgAiRunSpec;
      alarmResolver = second as AlarmSpecResolver;
      extraThresholds = (third as readonly number[] | undefined) ?? [];
    }

    // Pass 1: Fast Abstract Interpretation
    const baseThresh = runSpec.thresholds ? [...runSpec.thresholds] : [...this.baseThresholds];
    const pass1Solver = new FixpointSolver(
      runSpec.cfg,
      runSpec.transferFn,
      baseThresh,
      runSpec.maxWideningSteps ?? this.maxWideningSteps,
      runSpec.edgeTransferFn,
    );
    const initialSummary = pass1Solver.solve(runSpec.initialState);

    // Resolve and verify only non-proven_safe alarms via CHC/CEGAR
    const resolvedAlarms = this.resolveAlarms(initialSummary, runSpec.cfg, alarmResolver);
    const cegarReport = this.verifyAlarms(resolvedAlarms, initialSummary, runSpec.cfg);

    const mergedThresholds = Array.from(
      new Set<number>([...baseThresh, ...extraThresholds, ...cegarReport.extractedThresholds]),
    ).sort((a, b) => a - b);

    // Pass 2: Re-run AI with refined widening thresholds & trace-partitioning predicates
    const hookOverrides = runSpec.refineWithPredicates
      ? runSpec.refineWithPredicates(cegarReport.extractedPredicates, mergedThresholds)
      : undefined;

    const pass2Solver = new FixpointSolver(
      runSpec.cfg,
      hookOverrides?.transferFn ?? runSpec.transferFn,
      mergedThresholds,
      runSpec.maxWideningSteps ?? this.maxWideningSteps,
      hookOverrides?.edgeTransferFn ?? runSpec.edgeTransferFn,
    );
    const refinedSummary = pass2Solver.solve(hookOverrides?.initialState ?? runSpec.initialState);

    // Reconcile Pass 2 AI checks with CEGAR outcomes
    const outcomeByInstId = new Map<number, AiCegarAlarmOutcome>();
    for (const o of cegarReport.outcomes) {
      if (o.instId !== undefined) {
        outcomeByInstId.set(o.instId, o);
      }
    }

    const refinedChecks = refinedSummary.checks.map((c) => {
      if (c.verdict !== "potential_bug") return c;
      const outcome = outcomeByInstId.get(c.instId);
      if (!outcome) return c;
      if (outcome.status === "discharged") {
        return {
          ...c,
          verdict: "proven_safe" as const,
          description: `${c.description} [CHC-CEGAR discharged]`,
        };
      }
      if (outcome.status === "witnessed") {
        return {
          ...c,
          verdict: "definite_bug" as const,
          description: `${c.description} [CHC-CEGAR witnessed]`,
          ...(outcome.counterexample
            ? {
                witnessValues: Object.fromEntries(
                  Object.entries(outcome.counterexample).map(([k, v]) => [k, String(v)]),
                ),
              }
            : {}),
        };
      }
      return c;
    });

    return {
      ...cegarReport,
      initialSummary,
      refinedSummary,
      refinedChecks,
      extractedThresholds: mergedThresholds,
      secondAiPassTriggered: true,
    };
  }

  private resolveAlarms(summary: VerificationSummary, cfg: GenericCFG, resolver: AlarmSpecResolver): AiCfgAlarmSpec[] {
    if (Array.isArray(resolver)) {
      return [...resolver];
    }
    if (resolver instanceof Map) {
      const list: AiCfgAlarmSpec[] = [];
      for (const check of summary.checks) {
        if (check.verdict === "proven_safe") {
          const existing = resolver.get(check.instId);
          if (existing) {
            list.push({ ...existing, instId: check.instId, verdict: "proven_safe" });
          }
          continue;
        }
        const spec = resolver.get(check.instId);
        if (spec) {
          list.push({ ...spec, instId: check.instId, verdict: check.verdict });
        }
      }
      return list;
    }

    const builder = resolver as AlarmSpecBuilder;
    const built: AiCfgAlarmSpec[] = [];
    for (const check of summary.checks) {
      if (check.verdict === "proven_safe") {
        // Fast AI proved safety: skip building/lowering CHC for this check
        continue;
      }
      const spec = builder(check, summary, cfg);
      if (spec) {
        built.push({
          ...spec,
          instId: spec.instId ?? check.instId,
          verdict: spec.verdict ?? check.verdict,
        });
      }
    }
    return built;
  }

  private verifySingleAlarm(alarm: AiCfgAlarmSpec, matchedInstId?: number): AiCegarAlarmOutcome {
    const instId = alarm.instId ?? matchedInstId;

    if (this.maxCegarIterations <= 0 || this.maxFrames <= 0) {
      return {
        alarmId: alarm.id,
        ...(instId !== undefined ? { instId } : {}),
        status: "inconclusive",
        verdict: "potential_bug",
        classification: "orange",
        skippedByAi: false,
        extractedThresholds: [],
        extractedPredicates: [],
        iterations: 0,
        reason: "Verification budget exhausted (maxCegarIterations or maxFrames <= 0).",
      };
    }

    const baseSpec = buildInductiveSpec(alarm);
    const learnedLemmas: NonlinearConstraint[] = [];
    let lastReason = "Verification budget exhausted before convergence.";

    for (let iter = 1; iter <= this.maxCegarIterations; iter++) {
      const currentSpec: InductiveSpec = {
        ...baseSpec,
        invariant: [...baseSpec.invariant, ...learnedLemmas],
      };

      const chc =
        iter === 1 && learnedLemmas.length === 0
          ? lowerCfgAlarmToChc(alarm)
          : ChcLowering.fromInductiveSpec(currentSpec, PREDICATE_NAME);

      const spacer = new SpacerEngine(chc, { maxDepth: this.maxFrames });
      const spacerResult = spacer.check();
      lastReason = spacerResult.summary;

      if (spacerResult.status === "SAFE") {
        const inv = collectDischargedInvariants(baseSpec, spacerResult, learnedLemmas);
        const extracted = AiCegarRefiner.extractThresholdsAndPredicates(inv.constraints, alarm.id);
        return {
          alarmId: alarm.id,
          ...(instId !== undefined ? { instId } : {}),
          status: "discharged",
          verdict: "proven_safe",
          classification: "green",
          skippedByAi: false,
          invariant: inv.text,
          invariantConstraints: inv.constraints,
          extractedThresholds: extracted.thresholds,
          extractedPredicates: extracted.predicates,
          iterations: iter,
          reason: spacerResult.summary,
        };
      }

      if (spacerResult.status === "UNSAFE") {
        const candidateWitness = extractCounterexampleRecord(spacerResult.counterexample, baseSpec.variables);
        if (Object.keys(candidateWitness).length > 0 || baseSpec.variables.length === 0) {
          return {
            alarmId: alarm.id,
            ...(instId !== undefined ? { instId } : {}),
            status: "witnessed",
            verdict: "definite_bug",
            classification: "red",
            skippedByAi: false,
            counterexample: candidateWitness,
            ...(spacerResult.counterexample ? { counterexampleTrace: spacerResult.counterexample } : {}),
            extractedThresholds: [],
            extractedPredicates: [],
            iterations: iter,
            reason: spacerResult.summary,
          };
        }

        const confirmed = verifyUnrolledTraceSat(baseSpec, spacerResult.depth);
        if (confirmed.verified) {
          return {
            alarmId: alarm.id,
            ...(instId !== undefined ? { instId } : {}),
            status: "witnessed",
            verdict: "definite_bug",
            classification: "red",
            skippedByAi: false,
            counterexample: confirmed.witness,
            counterexampleTrace: confirmed.trace,
            extractedThresholds: [],
            extractedPredicates: [],
            iterations: iter,
            reason: spacerResult.summary,
          };
        }
        if (confirmed.inconclusive) {
          return {
            alarmId: alarm.id,
            ...(instId !== undefined ? { instId } : {}),
            status: "inconclusive",
            verdict: "potential_bug",
            classification: "orange",
            skippedByAi: false,
            extractedThresholds: [],
            extractedPredicates: [],
            iterations: iter,
            reason: "Underlying DpllTSolver returned UNKNOWN while validating counterexample.",
          };
        }
      }

      if (iter < this.maxCegarIterations) {
        const newLemmas = synthesizeInductiveRefinements(baseSpec, learnedLemmas);
        if (newLemmas.length === 0) {
          // Fallback to verifyCfgAlarmsViaCegar in case of alternative refinement paths
          const fallbackReport = verifyCfgAlarmsViaCegar([alarm], {
            maxIterations: Math.max(1, this.maxCegarIterations - iter),
            maxFrames: this.maxFrames,
          });
          const fb = fallbackReport.outcomes[0];
          if (fb && fb.status === "discharged") {
            const extracted =
              learnedLemmas.length > 0
                ? AiCegarRefiner.extractThresholdsAndPredicates(learnedLemmas, alarm.id)
                : AiCegarRefiner.extractThresholdsAndPredicatesFromInvariantString(fb.invariant, alarm.id);
            return {
              alarmId: alarm.id,
              ...(instId !== undefined ? { instId } : {}),
              status: "discharged",
              verdict: "proven_safe",
              classification: "green",
              skippedByAi: false,
              invariant: fb.invariant,
              extractedThresholds: extracted.thresholds,
              extractedPredicates: extracted.predicates,
              iterations: iter + fb.iterations,
              reason: fb.reason,
            };
          }
          if (fb && fb.status === "witnessed") {
            return {
              alarmId: alarm.id,
              ...(instId !== undefined ? { instId } : {}),
              status: "witnessed",
              verdict: "definite_bug",
              classification: "red",
              skippedByAi: false,
              counterexample: fb.counterexample,
              extractedThresholds: [],
              extractedPredicates: [],
              iterations: iter + fb.iterations,
              reason: fb.reason,
            };
          }

          return {
            alarmId: alarm.id,
            ...(instId !== undefined ? { instId } : {}),
            status: "inconclusive",
            verdict: "potential_bug",
            classification: "orange",
            skippedByAi: false,
            extractedThresholds: [],
            extractedPredicates: [],
            iterations: iter,
            reason: lastReason,
          };
        }
        learnedLemmas.push(...newLemmas);
      }
    }

    return {
      alarmId: alarm.id,
      ...(instId !== undefined ? { instId } : {}),
      status: "inconclusive",
      verdict: "potential_bug",
      classification: "orange",
      skippedByAi: false,
      extractedThresholds: [],
      extractedPredicates: [],
      iterations: this.maxCegarIterations,
      reason: lastReason,
    };
  }
}

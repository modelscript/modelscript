// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Generic CFG -> CHC CEGAR Verifier (`Orange` -> `Green` / `Red`).
 *
 * Lowers static analysis CFG alarms (division by zero, integer overflow, array out-of-bounds,
 * shift UB, null dereference, assertions) into Constrained Horn Clauses (CHCs) and runs
 * Counterexample-Guided Abstraction Refinement (CEGAR) using `SpacerEngine`,
 * `CraigInterpolator`, and `DpllTSolver`:
 *   - `discharged` (`green`): inductive invariant synthesized / certified.
 *   - `witnessed` (`red`): concrete counterexample assignment extracted and confirmed.
 *   - `inconclusive` (`orange`): verification budget exhausted or solver inconclusive.
 */

import { CraigInterpolator, type LinearConstraint } from "../craig_interpolator.js";
import { DpllTSolver, type SmtProblem } from "../dpll_t_solver.js";
import { type ExprNode, type NonlinearConstraint } from "../hc4_contractor.js";
import {
  formatConstraint,
  type InductiveSpec,
  negateConstraint,
  primeConstraint,
  substituteExpr,
  toPrimedVar,
  toUnprimedVar,
} from "../inductive_prover.js";
import { ChcLowering } from "./chc_lowering.js";
import { ChcSystem } from "./chc_system.js";
import { type SpacerCounterexampleStep, SpacerEngine, type SpacerResult } from "./spacer_engine.js";

export type CfgAlarmKind = "div_by_zero" | "int_overflow" | "array_oob" | "shift_ub" | "null_deref" | "assertion";

export interface CfgAlarmSpec {
  id: string;
  kind: CfgAlarmKind;
  nodeId: string;
  line: number;
  message: string;
  safetyCondition: NonlinearConstraint[];
  variables: string[];
  initConstraints: NonlinearConstraint[];
  transitionConstraints: NonlinearConstraint[];
}

export interface CegarRefinementOutcome {
  status: "discharged" | "witnessed" | "inconclusive";
  classification: "green" | "red" | "orange";
  alarmId: string;
  invariant?: string | undefined;
  counterexample?: Record<string, number> | undefined;
  iterations: number;
  reason?: string | undefined;
}

export interface CegarRefinementReport {
  outcomes: CegarRefinementOutcome[];
  greenCount: number;
  redCount: number;
  orangeCount: number;
}

export interface CegarRefinementOptions {
  maxIterations?: number | undefined;
  maxFrames?: number | undefined;
}

const DEFAULT_MAX_ITERATIONS = 10;
const DEFAULT_MAX_FRAMES = 15;
const PREDICATE_NAME = "Inv";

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

/**
 * Lowers a CFG alarm specification into a canonical Constrained Horn Clause (`ChcSystem`):
 *   1. `Init(x) => Inv(x)`
 *   2. `Inv(x) & T(x, x') => Inv(x')`
 *   3. `Inv(x) & !Safety(x) => false`
 */
export function lowerCfgAlarmToChc(alarm: CfgAlarmSpec): ChcSystem {
  return ChcLowering.fromInductiveSpec(buildInductiveSpec(alarm), PREDICATE_NAME);
}

function checkConstraintsSat(constraints: NonlinearConstraint[]): {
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
    useNlsat: true,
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

function isLemmaInductive(
  lemma: NonlinearConstraint,
  spec: InductiveSpec,
  existingLemmas: NonlinearConstraint[],
): boolean {
  // 1. Initiation: Init(x) & !lemma(x) => UNSAT
  for (const negInit of negateConstraint(lemma)) {
    const initCheck = checkConstraintsSat([...spec.init, negInit]);
    if (initCheck.status !== "UNSAT") {
      return false;
    }
  }

  // 2. Consecution: Inv(x) & lemma(x) & T(x, x') & !lemma(x') => UNSAT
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

      // Also synthesize per-variable Craig interpolants against Init & T to isolate
      // simple auxiliary bounds (e.g. `step >= 1` when `step` stays invariant across loops).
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

  // Fill any variable missing from the last step using the most recent step where it appeared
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
): { verified: boolean; inconclusive: boolean; witness: Record<string, number> } {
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
      const check = checkConstraintsSat([...unrolled, queryAtDepth]);
      if (check.status === "SAT") {
        const witness: Record<string, number> = {};
        for (const v of spec.variables) {
          const val = check.model.get(varAtStep(v, depth));
          if (val !== undefined) {
            witness[v] = val;
          }
        }
        return { verified: true, inconclusive: false, witness };
      }
      if (check.status === "UNKNOWN") {
        sawUnknown = true;
      }
    }
  }

  return { verified: false, inconclusive: sawUnknown, witness: {} };
}

function formatDischargedInvariant(
  spec: InductiveSpec,
  spacerResult: SpacerResult,
  learnedLemmas: NonlinearConstraint[],
): string {
  const frameInvariants = spacerResult.inductiveInvariants?.get(PREDICATE_NAME) ?? [];
  const collected: NonlinearConstraint[] = [...frameInvariants, ...learnedLemmas];

  // If Spacer proved SAFE but its internal LRA interpolator skipped strict inequality hazards,
  // attempt explicit Craig interpolation over the inductive step with relaxed strict bounds.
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

  const formatted: string[] = [];
  const seen = new Set<string>();
  for (const c of collected) {
    const text = formatConstraint(c);
    if (!seen.has(text)) {
      seen.add(text);
      formatted.push(text);
    }
  }

  return formatted.length > 0 ? formatted.join(" && ") : "true";
}

function verifySingleAlarm(alarm: CfgAlarmSpec, maxIterations: number, maxFrames: number): CegarRefinementOutcome {
  if (maxIterations <= 0 || maxFrames <= 0) {
    return {
      status: "inconclusive",
      classification: "orange",
      alarmId: alarm.id,
      iterations: 0,
      reason: "Verification budget exhausted (maxIterations or maxFrames <= 0).",
    };
  }

  const baseSpec = buildInductiveSpec(alarm);
  const learnedLemmas: NonlinearConstraint[] = [];
  let lastReason = "Verification budget exhausted before convergence.";

  for (let iter = 1; iter <= maxIterations; iter++) {
    const currentSpec: InductiveSpec = {
      ...baseSpec,
      invariant: [...baseSpec.invariant, ...learnedLemmas],
    };
    const chc = ChcLowering.fromInductiveSpec(currentSpec, PREDICATE_NAME);
    const spacer = new SpacerEngine(chc, { maxDepth: maxFrames });
    const spacerResult = spacer.check();
    lastReason = spacerResult.summary;

    if (spacerResult.status === "SAFE") {
      return {
        status: "discharged",
        classification: "green",
        alarmId: alarm.id,
        invariant: formatDischargedInvariant(baseSpec, spacerResult, learnedLemmas),
        iterations: iter,
        reason: spacerResult.summary,
      };
    }

    if (spacerResult.status === "UNSAFE") {
      const candidateWitness = extractCounterexampleRecord(spacerResult.counterexample, baseSpec.variables);
      if (Object.keys(candidateWitness).length > 0 || baseSpec.variables.length === 0) {
        return {
          status: "witnessed",
          classification: "red",
          alarmId: alarm.id,
          counterexample: candidateWitness,
          iterations: iter,
          reason: spacerResult.summary,
        };
      }

      // Guard against SpacerEngine treating an underlying DpllTSolver UNKNOWN as SAT with empty model
      const confirmed = verifyUnrolledTraceSat(baseSpec, spacerResult.depth);
      if (confirmed.verified) {
        return {
          status: "witnessed",
          classification: "red",
          alarmId: alarm.id,
          counterexample: confirmed.witness,
          iterations: iter,
          reason: spacerResult.summary,
        };
      }
      if (confirmed.inconclusive) {
        return {
          status: "inconclusive",
          classification: "orange",
          alarmId: alarm.id,
          iterations: iter,
          reason: "Underlying SMT solver returned UNKNOWN while validating counterexample.",
        };
      }
    }

    if (iter < maxIterations) {
      const newLemmas = synthesizeInductiveRefinements(baseSpec, learnedLemmas);
      if (newLemmas.length === 0) {
        return {
          status: "inconclusive",
          classification: "orange",
          alarmId: alarm.id,
          iterations: iter,
          reason: lastReason,
        };
      }
      learnedLemmas.push(...newLemmas);
    } else {
      return {
        status: "inconclusive",
        classification: "orange",
        alarmId: alarm.id,
        iterations: iter,
        reason: lastReason,
      };
    }
  }

  return {
    status: "inconclusive",
    classification: "orange",
    alarmId: alarm.id,
    iterations: maxIterations,
    reason: lastReason,
  };
}

/**
 * Runs CEGAR refinement over a batch of CFG alarms (`Orange` -> `Green` / `Red` / `Orange`).
 */
export function runCegarRefinement(alarms: CfgAlarmSpec[], options?: CegarRefinementOptions): CegarRefinementReport {
  if (alarms.length === 0) {
    return {
      outcomes: [],
      greenCount: 0,
      redCount: 0,
      orangeCount: 0,
    };
  }

  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const maxFrames = options?.maxFrames ?? DEFAULT_MAX_FRAMES;

  const outcomes: CegarRefinementOutcome[] = [];
  let greenCount = 0;
  let redCount = 0;
  let orangeCount = 0;

  for (const alarm of alarms) {
    const outcome = verifySingleAlarm(alarm, maxIterations, maxFrames);
    outcomes.push(outcome);
    if (outcome.classification === "green") {
      greenCount++;
    } else if (outcome.classification === "red") {
      redCount++;
    } else {
      orangeCount++;
    }
  }

  return {
    outcomes,
    greenCount,
    redCount,
    orangeCount,
  };
}

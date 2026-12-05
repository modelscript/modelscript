// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Outward-Rounded Solution Certifier, Robust Feasibility Verifier,
 * and `OptimizationDispatchEnvelope` Exporter.
 *
 * Provides:
 *   1. Solver-independent outward-rounded primal/dual feasibility, complementary slackness,
 *      and KKT / strong-duality gap certification (`|c^T x - b^T y| <= epsilon`) using
 *      `outwardRoundInterval`, `addDown`, `addUp`, `subDown`, `subUp` from `@modelscript/runtime` (`M9524`).
 *   2. `PBox` & `Hc4Contractor` robust feasibility verification over uncertain parameter
 *      intervals / probability boxes (`M9525`).
 *   3. `exportAmplDispatchEnvelope(...)` producing `@modelscript/runtime`'s
 *      `OptimizationDispatchEnvelope` for cross-language co-verification.
 */

import { type DispatchActiveLimit, type OptimizationDispatchEnvelope } from "@modelscript/formal";
import {
  Hc4Contractor,
  Interval,
  PBox,
  ProofManifestGenerator,
  addDown,
  addUp,
  ivAdd,
  ivDiv,
  ivMul,
  ivNeg,
  ivSub,
  outwardRoundInterval,
  pboxAdd,
  pboxDiv,
  pboxMul,
  pboxSub,
  propagatePBox,
  subDown,
  subUp,
} from "@modelscript/runtime";
import { AmplErrorCode, type DiagnosticItem } from "../errors.js";
import { SetEvaluator } from "../instantiator/set-evaluator.js";
import type {
  AmplConstraintDecl,
  AmplData,
  AmplExpr,
  AmplModel,
  AmplSolverResult,
  FlatExpression,
  InstantiatedConstraint,
  InstantiatedProblem,
  InstantiatedVar,
  SetElement,
  SourceRange,
} from "../types.js";
import {
  amplExprToHc4Node,
  evalFlatExprInterval,
  findConstraintSourceRange,
  formatFlatExprSummary,
  rangeToRelatedInfo,
  resolveAmplVarName,
} from "./expr-bridge.js";

// ── Types ──

export interface SolutionCertifierOptions {
  /** Primal/dual feasibility tolerance (default: 1e-6). */
  tolerance?: number | undefined;
  /** Maximum outward-rounded duality/KKT gap epsilon (default: 1e-5). */
  epsilon?: number | undefined;
  /** Require dual multipliers to be present for certification (default: false; checked whenever present). */
  requireDuals?: boolean | undefined;
  /** Optional AMPL model for SourceRange attribution. */
  model?: AmplModel | undefined;
}

export interface KktCertificationReport {
  certified: boolean;
  primalFeasible: boolean;
  dualFeasible: boolean;
  complementarySlacknessOk: boolean;
  dualityGapOk: boolean;
  maxPrimalViolation: number;
  maxDualViolation: number;
  maxComplementarityViolation: number;
  primalObjectiveInterval: [number, number];
  dualObjectiveInterval: [number, number];
  kktGap: number;
  diagnostics: DiagnosticItem[];
}

export interface UncertainParamSpec {
  interval?: { low: number; high: number } | undefined;
  pbox?: PBox | undefined;
  minSatisfactionProb?: number | undefined;
}

export type UncertainParamInput = UncertainParamSpec | { low: number; high: number } | PBox;

export interface RobustConstraintCheck {
  name: string;
  robustlyFeasible: boolean;
  enclosure: [number, number];
  bounds: [number, number];
  worstViolation: number;
  satisfactionProbability: [number, number];
  counterexample?: Record<string, number> | undefined;
  range?: SourceRange | undefined;
}

export interface RobustFeasibilityReport {
  robustlyFeasible: boolean;
  constraintsChecked: number;
  constraints: RobustConstraintCheck[];
  diagnostics: DiagnosticItem[];
}

export interface RobustVerificationOptions {
  model?: AmplModel | undefined;
  data?: AmplData | undefined;
  tolerance?: number | undefined;
  /** Default minimum satisfaction probability when P-Boxes are used (default: 1.0 = worst-case robust). */
  minSatisfactionProb?: number | undefined;
  /** Treat variable uncertainty boxes as additive perturbations around setpoints (default: true). */
  additiveVariablePerturbation?: boolean | undefined;
  /** Maximum bins for PBox propagation (default: 32). */
  maxPBoxBins?: number | undefined;
}

export interface ExportDispatchEnvelopeOptions {
  model?: AmplModel | undefined;
  data?: AmplData | undefined;
  uncertaintyBox?: Record<string, { low: number; high: number }> | undefined;
  uncertainParams?: Record<string, UncertainParamInput> | undefined;
  tolerance?: number | undefined;
  epsilon?: number | undefined;
  activeSlackTolerance?: number | undefined;
  includeAuxVars?: boolean | undefined;
}

// ── Outward-Rounded KKT & Strong Duality Verifier (M9524) ──

function computeNumericGradient(expr: FlatExpression, xVec: number[], variables: InstantiatedVar[]): number[] {
  const n = variables.length;
  const grad = new Array<number>(n).fill(0);
  for (const t of expr.linearTerms) {
    if (t.varId >= 0 && t.varId < n) grad[t.varId] = (grad[t.varId] ?? 0) + t.coeff;
  }
  if (!expr.nonlinearTree && expr.quadraticTerms) {
    for (const qt of expr.quadraticTerms) {
      if (qt.var1Id === qt.var2Id) {
        grad[qt.var1Id] = (grad[qt.var1Id] ?? 0) + 2 * qt.coeff * (xVec[qt.var1Id] ?? 0);
      } else {
        grad[qt.var1Id] = (grad[qt.var1Id] ?? 0) + qt.coeff * (xVec[qt.var2Id] ?? 0);
        grad[qt.var2Id] = (grad[qt.var2Id] ?? 0) + qt.coeff * (xVec[qt.var1Id] ?? 0);
      }
    }
  }
  if (expr.nonlinearTree) {
    const node = amplExprToHc4Node(expr.nonlinearTree);
    if (node) {
      const box = new Map<string, Interval>();
      for (let j = 0; j < n; j++) {
        const xv = xVec[j] ?? 0;
        box.set(variables[j]!.name, new Interval(xv, xv));
      }
      const h = 1e-6;
      for (let j = 0; j < n; j++) {
        const vName = variables[j]!.name;
        const xj = xVec[j] ?? 0;
        box.set(vName, new Interval(xj + h, xj + h));
        const fPlus = Hc4Contractor.evalInterval(node, box).mid;
        box.set(vName, new Interval(xj - h, xj - h));
        const fMinus = Hc4Contractor.evalInterval(node, box).mid;
        box.set(vName, new Interval(xj, xj));
        if (Number.isFinite(fPlus) && Number.isFinite(fMinus)) {
          grad[j] = (grad[j] ?? 0) + (fPlus - fMinus) / (2 * h);
        }
      }
    }
  }
  return grad;
}

/**
 * Performs solver-independent outward-rounded primal/dual feasibility, complementary slackness,
 * and KKT / strong-duality gap (`|c^T x - b^T y| <= epsilon`) verification (`M9524`).
 */
export function certifyAmplSolution(
  problem: InstantiatedProblem,
  result: AmplSolverResult,
  options: SolutionCertifierOptions = {},
): KktCertificationReport {
  const tol = options.tolerance ?? 1e-6;
  const epsilon = options.epsilon ?? 1e-5;
  const requireDuals = options.requireDuals ?? false;
  const model = options.model;

  const diagnostics: DiagnosticItem[] = [];
  const n = problem.variables.length;
  const xVec = new Array<number>(n).fill(0);
  const xBox = new Map<string, Interval>();

  let maxPrimalViolation = 0;
  let primalFeasible = true;

  // 1. Variable bounds & integrality check (outward-rounded)
  for (let j = 0; j < n; j++) {
    const v = problem.variables[j]!;
    const rawVal = result.variables[v.name];
    const xVal = rawVal !== undefined ? rawVal : v.initVal;
    if (!Number.isFinite(xVal)) {
      primalFeasible = false;
      maxPrimalViolation = Infinity;
      diagnostics.push({
        code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
        rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
        severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
        message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
          `variable '${v.name}' has non-finite value ${String(xVal)}`,
        ),
      });
      xVec[j] = 0;
      xBox.set(v.name, new Interval(0, 0));
      continue;
    }

    xVec[j] = xVal;
    xBox.set(v.name, outwardRoundInterval(xVal, xVal));

    if (Number.isFinite(v.lb)) {
      const viol = Math.max(0, subUp(v.lb, xVal));
      if (viol > tol) {
        primalFeasible = false;
        maxPrimalViolation = Math.max(maxPrimalViolation, viol);
        diagnostics.push({
          code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
          rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
          severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
          message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
            `variable '${v.name}'=${xVal} violates lower bound ${v.lb} (violation ${viol})`,
          ),
        });
      }
    }
    if (Number.isFinite(v.ub)) {
      const viol = Math.max(0, subUp(xVal, v.ub));
      if (viol > tol) {
        primalFeasible = false;
        maxPrimalViolation = Math.max(maxPrimalViolation, viol);
        diagnostics.push({
          code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
          rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
          severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
          message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
            `variable '${v.name}'=${xVal} violates upper bound ${v.ub} (violation ${viol})`,
          ),
        });
      }
    }
    if (v.type === "integer" || v.type === "binary") {
      const intViol = Math.abs(xVal - Math.round(xVal));
      if (intViol > tol) {
        primalFeasible = false;
        maxPrimalViolation = Math.max(maxPrimalViolation, intViol);
        diagnostics.push({
          code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
          rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
          severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
          message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
            `integer variable '${v.name}'=${xVal} violates integrality (deviation ${intViol})`,
          ),
        });
      }
    }
  }

  // 2. Outward-rounded primal constraint feasibility
  const activeCons = problem.constraints.filter((c) => !c.dropped);
  const conBodyIntervals = new Map<number, Interval>();

  for (const con of activeCons) {
    const bodyIv = evalFlatExprInterval(con.expr, xBox, problem.variables);
    conBodyIntervals.set(con.id, bodyIv);

    let viol = 0;
    if (Number.isFinite(con.lb)) {
      viol = Math.max(viol, subUp(con.lb, bodyIv.lo));
    }
    if (Number.isFinite(con.ub)) {
      viol = Math.max(viol, subUp(bodyIv.hi, con.ub));
    }
    if (!Number.isFinite(bodyIv.lo) || !Number.isFinite(bodyIv.hi)) {
      viol = Infinity;
    }

    if (viol > tol) {
      primalFeasible = false;
      maxPrimalViolation = Math.max(maxPrimalViolation, viol);
      const range = findConstraintSourceRange(con.name, model);
      diagnostics.push({
        code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
        rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
        severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
        message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
          `primal constraint '${con.name}' body in [${bodyIv.lo}, ${bodyIv.hi}] violates [${con.lb}, ${con.ub}] (violation ${viol})`,
        ),
        range,
      });
    }
  }

  // 3. Outward-rounded primal objective enclosure
  const primalObjIv = evalFlatExprInterval(problem.objective.expr, xBox, problem.variables);
  if (Number.isFinite(result.objectiveValue)) {
    const objMismatch = Math.max(
      0,
      subUp(primalObjIv.lo, result.objectiveValue),
      subUp(result.objectiveValue, primalObjIv.hi),
    );
    if (objMismatch > Math.max(tol, 1e-4 * (1 + Math.abs(result.objectiveValue)))) {
      primalFeasible = false;
      diagnostics.push({
        code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
        rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
        severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
        message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
          `reported objective (${result.objectiveValue}) disagrees with outward-rounded evaluation [${primalObjIv.lo}, ${primalObjIv.hi}]`,
        ),
      });
    }
  }

  // 4. Dual feasibility, complementary slackness, KKT stationarity & strong-duality gap
  const hasDuals =
    (result.duals && Object.keys(result.duals).length > 0) ||
    (result.constraintSuffixes && Object.keys(result.constraintSuffixes).length > 0);

  let dualFeasible = true;
  let complementarySlacknessOk = true;
  let dualityGapOk = true;
  let maxDualViolation = 0;
  let maxComplementarityViolation = 0;
  let dualObjLo = primalObjIv.lo;
  let dualObjHi = primalObjIv.hi;
  let kktGap = Math.max(0, subUp(primalObjIv.hi, primalObjIv.lo));

  if (!hasDuals) {
    if (requireDuals) {
      dualFeasible = false;
      dualityGapOk = false;
      kktGap = Infinity;
      diagnostics.push({
        code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
        rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
        severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
        message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
          "dual multipliers required but absent from solver result",
        ),
      });
    }
  } else {
    const isMax = problem.objective.direction === "maximize";
    const isPureLinear =
      !problem.objective.expr.nonlinearTree &&
      (!problem.objective.expr.quadraticTerms || problem.objective.expr.quadraticTerms.length === 0) &&
      activeCons.every((c) => !c.expr.nonlinearTree && (!c.expr.quadraticTerms || c.expr.quadraticTerms.length === 0));

    const dualVec = activeCons.map((c) => result.duals?.[c.name] ?? result.constraintSuffixes?.[c.name]?.dual ?? 0);

    // 4a. Check constraint dual signs & complementary slackness
    for (let i = 0; i < activeCons.length; i++) {
      const con = activeCons[i]!;
      const pi = dualVec[i]!;
      if (!Number.isFinite(pi)) {
        dualFeasible = false;
        maxDualViolation = Infinity;
        continue;
      }

      const bodyIv = conBodyIntervals.get(con.id)!;
      const hasLb = Number.isFinite(con.lb);
      const hasUb = Number.isFinite(con.ub);
      const slackLb = hasLb ? Math.max(0, bodyIv.mid - con.lb) : Infinity;
      const slackUb = hasUb ? Math.max(0, con.ub - bodyIv.mid) : Infinity;

      const atLb = hasLb && slackLb <= tol * 100;
      const atUb = hasUb && slackUb <= tol * 100;

      // Complementary slackness: |pi * min_slack| <= tol
      if (!atLb && !atUb && Math.abs(pi) > tol) {
        const minSlack = Math.min(slackLb, slackUb);
        const compViol = Math.abs(pi) * (Number.isFinite(minSlack) ? minSlack : 1);
        if (compViol > Math.max(tol, epsilon)) {
          complementarySlacknessOk = false;
          maxComplementarityViolation = Math.max(maxComplementarityViolation, compViol);
          diagnostics.push({
            code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
            rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
            severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
            message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
              `complementary slackness failed for constraint '${con.name}': dual=${pi} while slack=${minSlack}`,
            ),
            range: findConstraintSourceRange(con.name, model),
          });
        }
      }

      // Dual sign for inequality constraints (minimize: pi <= 0 on <=, pi >= 0 on >=; maximize: opposite)
      if (!atLb && atUb) {
        const signViol = isMax ? Math.max(0, -pi) : Math.max(0, pi);
        if (signViol > tol) {
          dualFeasible = false;
          maxDualViolation = Math.max(maxDualViolation, signViol);
          diagnostics.push({
            code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
            rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
            severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
            message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
              `dual multiplier for upper-active constraint '${con.name}' has wrong sign (${pi}) for ${problem.objective.direction}`,
            ),
            range: findConstraintSourceRange(con.name, model),
          });
        }
      } else if (atLb && !atUb) {
        const signViol = isMax ? Math.max(0, pi) : Math.max(0, -pi);
        if (signViol > tol) {
          dualFeasible = false;
          maxDualViolation = Math.max(maxDualViolation, signViol);
          diagnostics.push({
            code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
            rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
            severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
            message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
              `dual multiplier for lower-active constraint '${con.name}' has wrong sign (${pi}) for ${problem.objective.direction}`,
            ),
            range: findConstraintSourceRange(con.name, model),
          });
        }
      }
    }

    // 4b. Outward-rounded Stationarity (grad f(x) - A^T pi = rc) & Dual Feasibility on variables
    const gradF = computeNumericGradient(problem.objective.expr, xVec, problem.variables);
    const conGrads = activeCons.map((c) => computeNumericGradient(c.expr, xVec, problem.variables));

    const rcIntervals: Interval[] = [];
    for (let j = 0; j < n; j++) {
      const v = problem.variables[j]!;
      let rcIv = outwardRoundInterval(gradF[j]!, gradF[j]!);

      for (let i = 0; i < activeCons.length; i++) {
        const aij = conGrads[i]![j]!;
        if (aij === 0) continue;
        const pi = dualVec[i]!;
        const term = ivMul(outwardRoundInterval(aij, aij), outwardRoundInterval(pi, pi));
        rcIv = ivSub(rcIv, term);
      }
      rcIntervals.push(rcIv);

      const xj = xVec[j]!;
      const atVarLb = Number.isFinite(v.lb) && xj <= v.lb + tol * 100;
      const atVarUb = Number.isFinite(v.ub) && xj >= v.ub - tol * 100;

      if (!atVarLb && !atVarUb) {
        // Interior variable: stationarity requires rc_j = 0
        const statViol = rcIv.lo > tol ? rcIv.lo : rcIv.hi < -tol ? -rcIv.hi : 0;
        if (statViol > Math.max(tol, epsilon)) {
          dualFeasible = false;
          maxDualViolation = Math.max(maxDualViolation, statViol);
          diagnostics.push({
            code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
            rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
            severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
            message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
              `KKT stationarity violated at interior variable '${v.name}': reduced cost in [${rcIv.lo}, ${rcIv.hi}]`,
            ),
          });
        }
      } else if (atVarLb && !atVarUb) {
        // At LB: minimize requires rc >= 0, maximize requires rc <= 0
        const viol = isMax ? Math.max(0, rcIv.lo - tol) : Math.max(0, -rcIv.hi - tol);
        if (viol > tol) {
          dualFeasible = false;
          maxDualViolation = Math.max(maxDualViolation, viol);
          diagnostics.push({
            code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
            rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
            severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
            message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
              `dual feasibility violated at lower-bounded variable '${v.name}': reduced cost in [${rcIv.lo}, ${rcIv.hi}]`,
            ),
          });
        }
      } else if (atVarUb && !atVarLb) {
        const viol = isMax ? Math.max(0, -rcIv.hi - tol) : Math.max(0, rcIv.lo - tol);
        if (viol > tol) {
          dualFeasible = false;
          maxDualViolation = Math.max(maxDualViolation, viol);
          diagnostics.push({
            code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
            rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
            severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
            message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
              `dual feasibility violated at upper-bounded variable '${v.name}': reduced cost in [${rcIv.lo}, ${rcIv.hi}]`,
            ),
          });
        }
      }
    }

    // 4c. Outward-rounded Strong Duality Gap |c^T x - b^T y| <= epsilon (exact for LP; Lagrangian for NLP)
    if (isPureLinear) {
      let dLo = problem.objective.expr.constant;
      let dHi = problem.objective.expr.constant;
      const c0 = outwardRoundInterval(problem.objective.expr.constant, problem.objective.expr.constant);
      dLo = c0.lo;
      dHi = c0.hi;

      for (let i = 0; i < activeCons.length; i++) {
        const con = activeCons[i]!;
        const pi = dualVec[i]!;
        if (Math.abs(pi) === 0) continue;

        const hasLb = Number.isFinite(con.lb);
        const hasUb = Number.isFinite(con.ub);
        // Active RHS b_i - con.constant in standard form A x <= b_ub, A x >= b_lb
        let activeRhs: number;
        if (hasLb && hasUb && Math.abs(con.ub - con.lb) <= 1e-12) {
          activeRhs = con.ub - con.expr.constant;
        } else if ((isMax && pi > 0 && hasUb) || (!isMax && pi < 0 && hasUb)) {
          activeRhs = con.ub - con.expr.constant;
        } else if ((isMax && pi < 0 && hasLb) || (!isMax && pi > 0 && hasLb)) {
          activeRhs = con.lb - con.expr.constant;
        } else {
          activeRhs = conBodyIntervals.get(con.id)!.mid - con.expr.constant;
        }

        const contrib = ivMul(outwardRoundInterval(pi, pi), outwardRoundInterval(activeRhs, activeRhs));
        dLo = addDown(dLo, contrib.lo);
        dHi = addUp(dHi, contrib.hi);
      }

      // Include non-zero variable bound dual contributions (rc_j * bound_j)
      for (let j = 0; j < n; j++) {
        const v = problem.variables[j]!;
        const rcIv = rcIntervals[j]!;
        const rcMid = rcIv.mid;
        if (Math.abs(rcMid) <= 1e-12) continue;

        const boundVal = isMax ? (rcMid < 0 ? v.lb : v.ub) : rcMid > 0 ? v.lb : v.ub;

        if (Number.isFinite(boundVal) && boundVal !== 0) {
          const contrib = ivMul(rcIv, outwardRoundInterval(boundVal, boundVal));
          dLo = addDown(dLo, contrib.lo);
          dHi = addUp(dHi, contrib.hi);
        } else if (!Number.isFinite(boundVal) && Math.abs(rcMid) > tol) {
          dLo = -Infinity;
          dHi = Infinity;
        }
      }

      dualObjLo = dLo;
      dualObjHi = dHi;

      if (!Number.isFinite(dLo) || !Number.isFinite(dHi)) {
        kktGap = Infinity;
      } else {
        kktGap = Math.max(0, subUp(primalObjIv.hi, dLo), subUp(dHi, primalObjIv.lo));
      }
    } else {
      // Nonlinear KKT gap: combine primal-dual Lagrangian complementarity + stationarity residuals
      let compGap = 0;
      for (let i = 0; i < activeCons.length; i++) {
        const con = activeCons[i]!;
        const pi = dualVec[i]!;
        const bodyIv = conBodyIntervals.get(con.id)!;
        const sLb = Number.isFinite(con.lb) ? Math.abs(bodyIv.mid - con.lb) : Infinity;
        const sUb = Number.isFinite(con.ub) ? Math.abs(con.ub - bodyIv.mid) : Infinity;
        const activeSlack = Math.min(sLb, sUb);
        if (Number.isFinite(activeSlack)) {
          compGap = addUp(compGap, Math.abs(pi) * activeSlack);
        }
      }
      kktGap = Math.max(compGap, maxDualViolation, maxPrimalViolation);
      dualObjLo = subDown(primalObjIv.lo, kktGap);
      dualObjHi = addUp(primalObjIv.hi, kktGap);
    }

    if (!Number.isFinite(kktGap) || kktGap > epsilon) {
      dualityGapOk = false;
      diagnostics.push({
        code: AmplErrorCode.KKT_CERTIFICATE_FAILED.code,
        rule: AmplErrorCode.KKT_CERTIFICATE_FAILED.rule,
        severity: AmplErrorCode.KKT_CERTIFICATE_FAILED.severity,
        message: AmplErrorCode.KKT_CERTIFICATE_FAILED.message(
          `outward-rounded duality/KKT gap (${kktGap}) exceeds tolerance epsilon (${epsilon}); primal in [${primalObjIv.lo}, ${primalObjIv.hi}], dual in [${dualObjLo}, ${dualObjHi}]`,
        ),
      });
    }
  }

  const certified = primalFeasible && dualFeasible && complementarySlacknessOk && dualityGapOk;

  return {
    certified,
    primalFeasible,
    dualFeasible,
    complementarySlacknessOk,
    dualityGapOk,
    maxPrimalViolation,
    maxDualViolation,
    maxComplementarityViolation,
    primalObjectiveInterval: [primalObjIv.lo, primalObjIv.hi],
    dualObjectiveInterval: [dualObjLo, dualObjHi],
    kktGap,
    diagnostics,
  };
}

// ── PBox & HC4 Robust Feasibility Verifier (M9525) ──

function normalizeUncertainSpec(raw: UncertainParamInput): {
  interval: Interval;
  rawInterval: [number, number];
  pbox: PBox;
  minProb: number;
} {
  if (raw instanceof PBox) {
    const [lo, hi] = raw.support();
    return { interval: new Interval(lo, hi), rawInterval: [lo, hi], pbox: raw, minProb: 1.0 };
  }
  if ("low" in raw && "high" in raw) {
    const iv = outwardRoundInterval(raw.low, raw.high);
    return { interval: iv, rawInterval: [raw.low, raw.high], pbox: PBox.fromInterval(iv.lo, iv.hi), minProb: 1.0 };
  }
  const minProb = raw.minSatisfactionProb ?? 1.0;
  if (raw.pbox) {
    const [lo, hi] = raw.pbox.support();
    return { interval: new Interval(lo, hi), rawInterval: [lo, hi], pbox: raw.pbox, minProb };
  }
  if (raw.interval) {
    const iv = outwardRoundInterval(raw.interval.low, raw.interval.high);
    return {
      interval: iv,
      rawInterval: [raw.interval.low, raw.interval.high],
      pbox: PBox.fromInterval(iv.lo, iv.hi),
      minProb,
    };
  }
  return { interval: new Interval(0, 0), rawInterval: [0, 0], pbox: PBox.fromPoint(0), minProb };
}

function evalAmplExprWithIntervalsAndPBoxes(
  expr: AmplExpr,
  varValues: Record<string, number>,
  paramIntervals: Map<string, Interval>,
  paramPBoxes: Map<string, PBox>,
  setEval: SetEvaluator | undefined,
  env: Map<string, SetElement>,
  maxBins: number,
): { interval: Interval; pbox: PBox } {
  const evalScalarFallback = (e: AmplExpr): number => {
    if (e.kind === "number") return e.value;
    if (setEval) {
      try {
        return setEval.evalScalar(e, env);
      } catch {
        return 0;
      }
    }
    return 0;
  };

  const evalRec = (e: AmplExpr): { interval: Interval; pbox: PBox } => {
    switch (e.kind) {
      case "number": {
        const iv = outwardRoundInterval(e.value, e.value);
        return { interval: iv, pbox: PBox.fromPoint(e.value) };
      }
      case "identifier":
      case "subscript": {
        const fullName = resolveAmplVarName(e) ?? "";
        const baseName = e.kind === "subscript" ? e.name : fullName;

        // Check uncertain parameter by full or base name
        const pIv = paramIntervals.get(fullName) ?? paramIntervals.get(baseName);
        const pPb = paramPBoxes.get(fullName) ?? paramPBoxes.get(baseName);
        if (pIv && pPb) {
          return { interval: pIv, pbox: pPb };
        }

        // Check decision variable
        if (Object.prototype.hasOwnProperty.call(varValues, fullName)) {
          const val = varValues[fullName]!;
          const iv = outwardRoundInterval(val, val);
          return { interval: iv, pbox: PBox.fromPoint(val) };
        }

        // Deterministic parameter via SetEvaluator
        const scalar = evalScalarFallback(e);
        const iv = outwardRoundInterval(scalar, scalar);
        return { interval: iv, pbox: PBox.fromPoint(scalar) };
      }
      case "unary": {
        const inner = evalRec(e.expr);
        if (e.op === "-") {
          return {
            interval: ivNeg(inner.interval),
            pbox: pboxSub(PBox.fromPoint(0), inner.pbox, "independent", maxBins),
          };
        }
        return inner;
      }
      case "binary": {
        const l = evalRec(e.left);
        const r = evalRec(e.right);
        if (e.op === "+") {
          return {
            interval: ivAdd(l.interval, r.interval),
            pbox: pboxAdd(l.pbox, r.pbox, "independent", maxBins),
          };
        }
        if (e.op === "-") {
          return {
            interval: ivSub(l.interval, r.interval),
            pbox: pboxSub(l.pbox, r.pbox, "independent", maxBins),
          };
        }
        if (e.op === "*") {
          return {
            interval: ivMul(l.interval, r.interval),
            pbox: pboxMul(l.pbox, r.pbox, "independent", maxBins),
          };
        }
        if (e.op === "/") {
          return {
            interval: ivDiv(l.interval, r.interval),
            pbox: pboxDiv(l.pbox, r.pbox, "independent", maxBins),
          };
        }
        const hcNode = amplExprToHc4Node(e);
        if (hcNode) {
          const box = new Map<string, Interval>();
          for (const [k, v] of paramIntervals.entries()) box.set(k, v);
          for (const [k, v] of Object.entries(varValues)) box.set(k, outwardRoundInterval(v, v));
          const iv = Hc4Contractor.evalInterval(hcNode, box);
          return { interval: iv, pbox: PBox.fromInterval(iv.lo, iv.hi) };
        }
        return { interval: new Interval(-Infinity, Infinity), pbox: PBox.fromInterval(-Infinity, Infinity) };
      }
      case "reduction": {
        if (e.reduction === "sum" && setEval) {
          const combos = setEval.generateCombinations({ iterators: e.iterators }, env);
          let accIv = new Interval(0, 0);
          let accPb = PBox.fromPoint(0);
          for (const subEnv of combos) {
            const subRes = evalAmplExprWithIntervalsAndPBoxes(
              e.expr,
              varValues,
              paramIntervals,
              paramPBoxes,
              setEval,
              subEnv,
              maxBins,
            );
            accIv = ivAdd(accIv, subRes.interval);
            accPb = pboxAdd(accPb, subRes.pbox, "independent", maxBins);
          }
          return { interval: accIv, pbox: accPb };
        }
        return { interval: new Interval(-Infinity, Infinity), pbox: PBox.fromInterval(-Infinity, Infinity) };
      }
      default: {
        const s = evalScalarFallback(e);
        const iv = outwardRoundInterval(s, s);
        return { interval: iv, pbox: PBox.fromPoint(s) };
      }
    }
  };

  return evalRec(expr);
}

/**
 * Verifies robust feasibility of a candidate solution under uncertain parameter
 * intervals or P-Boxes using `Hc4Contractor` and `PBox` (`M9525`).
 */
export function verifyAmplRobustFeasibility(
  problem: InstantiatedProblem,
  solution: AmplSolverResult | Record<string, number>,
  uncertainParams: Record<string, UncertainParamInput>,
  options: RobustVerificationOptions = {},
): RobustFeasibilityReport {
  const tol = options.tolerance ?? 1e-6;
  const defaultMinProb = options.minSatisfactionProb ?? 1.0;
  const additiveVarPerturb = options.additiveVariablePerturbation ?? true;
  const maxBins = options.maxPBoxBins ?? 32;
  const model = options.model;
  const data = options.data;

  const varValues: Record<string, number> =
    "variables" in solution && typeof solution.variables === "object" && !("id" in solution)
      ? (solution as AmplSolverResult).variables
      : (solution as Record<string, number>);

  const paramSpecs = new Map<
    string,
    { interval: Interval; rawInterval: [number, number]; pbox: PBox; minProb: number }
  >();
  const varSpecs = new Map<
    string,
    { interval: Interval; rawInterval: [number, number]; pbox: PBox; minProb: number }
  >();

  for (const [key, rawSpec] of Object.entries(uncertainParams)) {
    const norm = normalizeUncertainSpec(rawSpec);
    if (model?.params.has(key) || !problem.varNameMap.has(key)) {
      paramSpecs.set(key, norm);
    } else {
      varSpecs.set(key, norm);
    }
  }

  const diagnostics: DiagnosticItem[] = [];
  const checks: RobustConstraintCheck[] = [];

  // Branch A: AST-level uncertain `param` evaluation when `model` is provided and paramSpecs is non-empty
  if (model && paramSpecs.size > 0) {
    const setEval = new SetEvaluator(model, data ?? { sets: new Map(), params: new Map() });
    const paramIntervals = new Map<string, Interval>();
    const paramPBoxes = new Map<string, PBox>();
    let reqMinProb = defaultMinProb;

    for (const [k, sp] of paramSpecs.entries()) {
      paramIntervals.set(k, sp.interval);
      paramPBoxes.set(k, sp.pbox);
      reqMinProb = Math.min(reqMinProb, sp.minProb);
    }

    const evalAstConstraint = (name: string, conDecl: AmplConstraintDecl, env: Map<string, SetElement>): void => {
      const lhsRes = evalAmplExprWithIntervalsAndPBoxes(
        conDecl.lhs,
        varValues,
        paramIntervals,
        paramPBoxes,
        setEval,
        env,
        maxBins,
      );
      const rhsRes = evalAmplExprWithIntervalsAndPBoxes(
        conDecl.rhs,
        varValues,
        paramIntervals,
        paramPBoxes,
        setEval,
        env,
        maxBins,
      );

      // Compute diff = lhs - rhs
      const diffIv = ivSub(lhsRes.interval, rhsRes.interval);
      const diffPb = pboxSub(lhsRes.pbox, rhsRes.pbox, "independent", maxBins);

      let lb = -Infinity;
      let ub = Infinity;
      if (conDecl.operator === "<=") ub = 0;
      else if (conDecl.operator === ">=") lb = 0;
      else if (conDecl.operator === "=" || conDecl.operator === "==") {
        lb = 0;
        ub = 0;
      }

      const worstViol = Math.max(
        0,
        Number.isFinite(lb) ? subUp(lb, diffIv.lo) : 0,
        Number.isFinite(ub) ? subUp(diffIv.hi, ub) : 0,
      );
      const satProb = diffPb.probInRange(
        Number.isFinite(lb) ? lb - tol : -Infinity,
        Number.isFinite(ub) ? ub + tol : Infinity,
      );

      const ok = reqMinProb >= 1.0 - 1e-12 ? worstViol <= tol : satProb[0] >= reqMinProb - 1e-12;
      const range = conDecl.range ?? conDecl.nameRange;

      let counterexample: Record<string, number> | undefined;
      if (!ok) {
        counterexample = {};
        const midMap = new Map<string, Interval>();
        const midPb = new Map<string, PBox>();
        for (const [pName, sp] of paramSpecs.entries()) {
          const mid = 0.5 * (sp.rawInterval[0] + sp.rawInterval[1]);
          midMap.set(pName, new Interval(mid, mid));
          midPb.set(pName, PBox.fromPoint(mid));
        }
        const evalCornerViol = (pName: string, val: number): number => {
          const ivMap = new Map(midMap);
          const pbMap = new Map(midPb);
          ivMap.set(pName, new Interval(val, val));
          pbMap.set(pName, PBox.fromPoint(val));
          const lC = evalAmplExprWithIntervalsAndPBoxes(conDecl.lhs, varValues, ivMap, pbMap, setEval, env, maxBins);
          const rC = evalAmplExprWithIntervalsAndPBoxes(conDecl.rhs, varValues, ivMap, pbMap, setEval, env, maxBins);
          const dC = ivSub(lC.interval, rC.interval);
          return Math.max(0, Number.isFinite(lb) ? lb - dC.lo : 0, Number.isFinite(ub) ? dC.hi - ub : 0);
        };
        for (const [pName, sp] of paramSpecs.entries()) {
          const vLo = evalCornerViol(pName, sp.rawInterval[0]);
          const vHi = evalCornerViol(pName, sp.rawInterval[1]);
          counterexample[pName] = vHi >= vLo ? sp.rawInterval[1] : sp.rawInterval[0];
        }
        diagnostics.push({
          code: AmplErrorCode.ROBUST_INFEASIBILITY.code,
          rule: AmplErrorCode.ROBUST_INFEASIBILITY.rule,
          severity: AmplErrorCode.ROBUST_INFEASIBILITY.severity,
          message: AmplErrorCode.ROBUST_INFEASIBILITY.message(
            name,
            `interval enclosure [${diffIv.lo}, ${diffIv.hi}] violates [${lb}, ${ub}] (worst violation ${worstViol}, P(sat) in [${satProb[0].toFixed(4)}, ${satProb[1].toFixed(4)}])`,
          ),
          range,
        });
      }

      checks.push({
        name,
        robustlyFeasible: ok,
        enclosure: [diffIv.lo, diffIv.hi],
        bounds: [lb, ub],
        worstViolation: worstViol,
        satisfactionProbability: satProb,
        counterexample,
        range,
      });
    };

    for (const [cName, conDecl] of model.constraints.entries()) {
      if (!conDecl.indexing || conDecl.indexing.iterators.length === 0) {
        evalAstConstraint(cName, conDecl, new Map());
      } else {
        const combos = setEval.generateCombinations(conDecl.indexing, new Map());
        for (const env of combos) {
          const idxStr = conDecl.indexing.iterators
            .flatMap((it) => it.variables.map((vn) => String(env.get(vn) ?? "")))
            .join(",");
          evalAstConstraint(`${cName}[${idxStr}]`, conDecl, env);
        }
      }
    }

    return {
      robustlyFeasible: checks.every((c) => c.robustlyFeasible),
      constraintsChecked: checks.length,
      constraints: checks,
      diagnostics,
    };
  }

  // Branch B: Flat InstantiatedProblem variable perturbation / uncertain box evaluation with Hc4Contractor & PBox
  const hc4Box = new Map<string, Interval>();
  const pboxInputs: { varObj: InstantiatedVar; pbox: PBox }[] = [];
  let reqMinProb = defaultMinProb;

  for (const v of problem.variables) {
    const nominal = varValues[v.name] ?? v.initVal;
    const spec = varSpecs.get(v.name) ?? paramSpecs.get(v.name);
    if (spec) {
      reqMinProb = Math.min(reqMinProb, spec.minProb);
      const iv = additiveVarPerturb ? ivAdd(outwardRoundInterval(nominal, nominal), spec.interval) : spec.interval;
      hc4Box.set(v.name, iv);
      const pb = additiveVarPerturb ? pboxAdd(PBox.fromPoint(nominal), spec.pbox, "independent", maxBins) : spec.pbox;
      pboxInputs.push({ varObj: v, pbox: pb });
    } else {
      const iv = outwardRoundInterval(nominal, nominal);
      hc4Box.set(v.name, iv);
      pboxInputs.push({ varObj: v, pbox: PBox.fromPoint(nominal) });
    }
  }

  const activeCons = problem.constraints.filter((c) => !c.dropped);
  for (const con of activeCons) {
    const node = flatExprToHc4NodeCheck(con, problem.variables);
    const bodyIv = node
      ? Hc4Contractor.evalInterval(node, hc4Box)
      : evalFlatExprInterval(con.expr, hc4Box, problem.variables);

    // Propagate non-trivial P-Boxes when constraint references uncertain variables
    const involvedIndices: number[] = [];
    const seenIdx = new Set<number>();
    for (const t of con.expr.linearTerms) {
      if (
        !seenIdx.has(t.varId) &&
        (varSpecs.has(problem.variables[t.varId]?.name ?? "") || paramSpecs.has(problem.variables[t.varId]?.name ?? ""))
      ) {
        seenIdx.add(t.varId);
        involvedIndices.push(t.varId);
      }
    }

    let satProb: [number, number];
    if (involvedIndices.length > 0 && involvedIndices.length <= 3) {
      const subPBoxes = involvedIndices.map((idx) => pboxInputs[idx]!.pbox);
      const propRes = propagatePBox(
        (boxes) => {
          const localBox = new Map(hc4Box);
          for (let k = 0; k < involvedIndices.length; k++) {
            const vName = problem.variables[involvedIndices[k]!]!.name;
            localBox.set(vName, boxes[k]!);
          }
          return [evalFlatExprInterval(con.expr, localBox, problem.variables)];
        },
        subPBoxes,
        { maxBins },
      );
      const outPb = propRes.outputs[0]!;
      satProb = outPb.probInRange(
        Number.isFinite(con.lb) ? con.lb - tol : -Infinity,
        Number.isFinite(con.ub) ? con.ub + tol : Infinity,
      );
    } else {
      const outPb = PBox.fromInterval(bodyIv.lo, bodyIv.hi);
      satProb = outPb.probInRange(
        Number.isFinite(con.lb) ? con.lb - tol : -Infinity,
        Number.isFinite(con.ub) ? con.ub + tol : Infinity,
      );
    }

    const worstViol = Math.max(
      0,
      Number.isFinite(con.lb) ? subUp(con.lb, bodyIv.lo) : 0,
      Number.isFinite(con.ub) ? subUp(bodyIv.hi, con.ub) : 0,
    );
    const ok = reqMinProb >= 1.0 - 1e-12 ? worstViol <= tol : satProb[0] >= reqMinProb - 1e-12;
    const range = findConstraintSourceRange(con.name, model);

    let counterexample: Record<string, number> | undefined;
    if (!ok) {
      counterexample = {};
      const midBox = new Map<string, Interval>();
      for (const [vName, iv] of hc4Box.entries()) {
        const mid = 0.5 * (iv.lo + iv.hi);
        midBox.set(vName, new Interval(mid, mid));
      }
      for (const [vName, iv] of hc4Box.entries()) {
        if (varSpecs.has(vName) || paramSpecs.has(vName)) {
          const testViol = (val: number): number => {
            const localBox = new Map(midBox);
            localBox.set(vName, new Interval(val, val));
            const bIv = node
              ? Hc4Contractor.evalInterval(node, localBox)
              : evalFlatExprInterval(con.expr, localBox, problem.variables);
            return Math.max(
              0,
              Number.isFinite(con.lb) ? con.lb - bIv.lo : 0,
              Number.isFinite(con.ub) ? bIv.hi - con.ub : 0,
            );
          };
          counterexample[vName] = testViol(iv.hi) >= testViol(iv.lo) ? iv.hi : iv.lo;
        }
      }
      diagnostics.push({
        code: AmplErrorCode.ROBUST_INFEASIBILITY.code,
        rule: AmplErrorCode.ROBUST_INFEASIBILITY.rule,
        severity: AmplErrorCode.ROBUST_INFEASIBILITY.severity,
        message: AmplErrorCode.ROBUST_INFEASIBILITY.message(
          con.name,
          `robust interval [${bodyIv.lo}, ${bodyIv.hi}] violates [${con.lb}, ${con.ub}] (worst violation ${worstViol})`,
        ),
        range,
        relatedInformation: [rangeToRelatedInfo(`Constraint '${con.name}'`, range)],
      });
    }

    checks.push({
      name: con.name,
      robustlyFeasible: ok,
      enclosure: [bodyIv.lo, bodyIv.hi],
      bounds: [con.lb, con.ub],
      worstViolation: worstViol,
      satisfactionProbability: satProb,
      counterexample,
      range,
    });
  }

  return {
    robustlyFeasible: checks.every((c) => c.robustlyFeasible),
    constraintsChecked: checks.length,
    constraints: checks,
    diagnostics,
  };
}

function flatExprToHc4NodeCheck(con: InstantiatedConstraint, variables: InstantiatedVar[]) {
  if (!con.expr.nonlinearTree) return null;
  return amplExprToHc4Node(con.expr.nonlinearTree) ?? (variables.length >= 0 ? null : null);
}

// ── Cross-Language OptimizationDispatchEnvelope Exporter ──

/**
 * Exports a verified `@modelscript/runtime` `OptimizationDispatchEnvelope` from an
 * instantiated AMPL problem and solver result, certifying KKT optimality and robust
 * feasibility under uncertainty boxes.
 */
export function exportAmplDispatchEnvelope(
  problem: InstantiatedProblem,
  result: AmplSolverResult,
  options: ExportDispatchEnvelopeOptions = {},
): OptimizationDispatchEnvelope {
  const activeSlackTol = options.activeSlackTolerance ?? 1e-4;
  const includeAux = options.includeAuxVars ?? false;

  const kkt = certifyAmplSolution(problem, result, {
    tolerance: options.tolerance,
    epsilon: options.epsilon,
    model: options.model,
  });

  const setpoints: Record<string, number> = {};
  for (const v of problem.variables) {
    if (!includeAux && v.name.startsWith("_aux_")) continue;
    setpoints[v.name] = result.variables[v.name] ?? v.initVal;
  }

  const uncertaintyBox: Record<string, { low: number; high: number }> = {};
  if (options.uncertaintyBox) {
    for (const [k, b] of Object.entries(options.uncertaintyBox)) {
      uncertaintyBox[k] = { low: b.low, high: b.high };
    }
  } else if (options.uncertainParams) {
    for (const [k, spec] of Object.entries(options.uncertainParams)) {
      const norm = normalizeUncertainSpec(spec);
      uncertaintyBox[k] = { low: norm.interval.lo, high: norm.interval.hi };
    }
  } else {
    for (const vName of Object.keys(setpoints)) {
      uncertaintyBox[vName] = { low: 0, high: 0 };
    }
  }

  const uncertainMap: Record<string, UncertainParamInput> =
    options.uncertainParams ??
    Object.fromEntries(Object.entries(uncertaintyBox).map(([k, b]) => [k, { low: b.low, high: b.high }]));

  const robust =
    Object.keys(uncertainMap).length > 0
      ? verifyAmplRobustFeasibility(problem, result, uncertainMap, {
          model: options.model,
          data: options.data,
          tolerance: options.tolerance,
        })
      : { robustlyFeasible: kkt.primalFeasible, constraintsChecked: 0, constraints: [], diagnostics: [] };

  const activeLimits: DispatchActiveLimit[] = [];
  const xBox = new Map<string, Interval>();
  for (const v of problem.variables) {
    const val = result.variables[v.name] ?? v.initVal;
    xBox.set(v.name, outwardRoundInterval(val, val));
  }

  for (const con of problem.constraints) {
    if (con.dropped) continue;
    if (!includeAux && (con.name.startsWith("_aux_") || con.name.startsWith("_def_"))) continue;

    const bodyIv = evalFlatExprInterval(con.expr, xBox, problem.variables);
    const sLb = Number.isFinite(con.lb) ? bodyIv.lo - con.lb : Infinity;
    const sUb = Number.isFinite(con.ub) ? con.ub - bodyIv.hi : Infinity;
    const minSlack = Math.min(sLb, sUb);

    if (Number.isFinite(minSlack) && minSlack <= activeSlackTol) {
      const relStr =
        Number.isFinite(con.lb) && Number.isFinite(con.ub)
          ? `${con.lb} <= ${formatFlatExprSummary(con.expr, problem.variables)} <= ${con.ub}`
          : Number.isFinite(con.ub)
            ? `${formatFlatExprSummary(con.expr, problem.variables)} <= ${con.ub}`
            : `${formatFlatExprSummary(con.expr, problem.variables)} >= ${con.lb}`;

      activeLimits.push({
        name: con.name,
        expr: relStr,
        slack: Math.abs(minSlack) <= 1e-12 ? 0 : minSlack,
      });
    }
  }

  const isCertifiedOptimal = result.status === "OPTIMAL" && kkt.certified;
  const isRobustlyFeasible = robust.robustlyFeasible;

  const corePayload = {
    sourceLanguage: "ampl" as const,
    modelName: problem.name,
    setpoints,
    uncertaintyBox,
    activeLimits,
    kktGap: kkt.kktGap,
    isCertifiedOptimal,
    isRobustlyFeasible,
  };

  const proofDigest = ProofManifestGenerator.hashContent(JSON.stringify(corePayload));

  return {
    ...corePayload,
    proofDigest,
  };
}

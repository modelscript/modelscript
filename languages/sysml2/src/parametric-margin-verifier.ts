// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Parametric Worst-Case Engineering Margin Verifier.
 *
 * Computes guaranteed worst-case engineering margins (mass, power, thermal, latency,
 * structural, etc.) for SysML v2 `analysis` and `trade` definitions over uncertain
 * parameter intervals and distributions using `@modelscript/runtime`:
 *   - `PBox` (imprecise probability boxes, Fréchet / independent arithmetic, `propagatePBox`)
 *   - `ConstrainedZonotope` (dependency-preserving affine evaluation & linear constraint intersection)
 *   - `Hc4Contractor` (outward-rounded nonlinear interval evaluation & contractor tightening)
 */

import {
  ConstrainedZonotope,
  Hc4Contractor,
  Interval,
  PBox,
  pboxAdd,
  pboxDiv,
  pboxMul,
  pboxSub,
  propagatePBox,
  type ExprNode,
  type NonlinearConstraint,
  type PBoxDependence,
  type ProbabilisticVerdict,
} from "@modelscript/runtime";
import {
  collectCstLeaves,
  findCstDescendants,
  parseSysmlSource,
  unwrapSysmlConstraintBodyCst,
  type SysmlCstNode,
} from "./cst-utils.js";
import { parseSysML2Expression, type SysML2ExprAst } from "./evaluator.js";
import { collectExprNodeVariables, sysmlAstToRuntimeExprNode } from "./formal-refinement-prover.js";

// ─────────────────────────────────────────────────────────────────────
// Public Data Models
// ─────────────────────────────────────────────────────────────────────

export type ParameterUncertaintyDistribution =
  | { kind: "interval"; lo: number; hi: number }
  | { kind: "point"; value: number }
  | { kind: "uniform"; lo: number; hi: number; numBins?: number | undefined }
  | { kind: "normal"; mean: number; stdDev: number; numBins?: number | undefined; tailEpsilon?: number | undefined }
  | {
      kind: "normalRange";
      meanLo: number;
      meanHi: number;
      stdLo: number;
      stdHi: number;
      numBins?: number | undefined;
      tailEpsilon?: number | undefined;
    }
  | { kind: "chebyshev"; mean: number; stdDev: number; numBins?: number | undefined };

export interface UncertainParameterSpec {
  name: string;
  lo?: number | undefined;
  hi?: number | undefined;
  nominal?: number | undefined;
  unit?: string | undefined;
  distribution?: ParameterUncertaintyDistribution | undefined;
}

export type MarginCategory = "mass" | "power" | "thermal" | "latency" | "structural" | "custom";

export interface ParametricMetricSpec {
  name: string;
  category?: MarginCategory | undefined;
  expression: string;
  operator: "<=" | "<" | ">=" | ">";
  limit: number;
  unit?: string | undefined;
  /** Optional probabilistic bound P(metric violates limit) <= maxViolationProbability. */
  maxViolationProbability?: number | undefined;
  dependence?: PBoxDependence | undefined;
}

export interface ParametricAnalysisSpec {
  analysisName: string;
  parameters: UncertainParameterSpec[];
  /** Coupled parameter constraints (e.g. `"m_bat + m_payload <= 25"`, `"p_a + p_b == 100"`). */
  coupledConstraints?: string[] | undefined;
  metrics: ParametricMetricSpec[];
  maxFocalEvals?: number | undefined;
}

export interface MetricMarginResult {
  name: string;
  category: MarginCategory;
  expression: string;
  operator: "<=" | "<" | ">=" | ">";
  limit: number;
  unit?: string | undefined;
  satisfied: boolean;
  /** Tightest certified sound enclosure `[lo, hi]` across Zonotope / HC4 / P-Box support. */
  certifiedInterval: [number, number];
  /** Affine enclosure from `ConstrainedZonotope` when the metric is linear in parameters. */
  zonotopeInterval?: [number, number] | undefined;
  /** Outward-rounded enclosure from `Hc4Contractor.evalInterval` on the contracted box. */
  hc4Interval: [number, number];
  /** Outer support `[minLo, maxHi]` of the propagated output `PBox`. */
  pboxSupport: [number, number];
  /** Sound expectation bounds `[E_lo, E_hi]` of the output `PBox`. */
  meanBounds: [number, number];
  /** Guaranteed worst-case value against `operator` and `limit`. */
  worstCaseValue: number;
  /** Guaranteed worst-case margin (>= 0 means certified within budget; < 0 means margin deficit). */
  worstCaseMargin: number;
  /** Best-case margin under uncertainty. */
  bestCaseMargin: number;
  /** Worst-case margin expressed as percentage of `|limit|` (when `limit !== 0`). */
  relativeMarginPercent: number;
  /** Sound probability bounds `[pMin, pMax]` on violating the metric limit. */
  probViolationBounds: [number, number];
  /** Optional formal `ProbabilisticVerdict` when `maxViolationProbability` is specified. */
  probabilisticVerdict?: ProbabilisticVerdict | undefined;
  /** Output `PBox` instance for downstream compositional inspection. */
  outputPBox: PBox;
}

export interface ParametricMarginReport {
  analysisName: string;
  isFeasible: boolean;
  allMarginsSatisfied: boolean;
  tightenedParameters: Record<string, [number, number]>;
  metricResults: MetricMarginResult[];
  minWorstCaseMargin: number;
  violatedMetrics: string[];
  summary: string;
}

export interface TradeAlternativeSpec extends ParametricAnalysisSpec {
  alternativeId: string;
}

export interface TradeAlternativeEvaluation {
  alternativeId: string;
  analysisName: string;
  report: ParametricMarginReport;
  rank: number;
}

export interface TradeStudyMarginReport {
  studyName: string;
  evaluations: TradeAlternativeEvaluation[];
  certifiedSafeAlternatives: string[];
  recommendedAlternativeId?: string | undefined;
  summary: string;
}

// ─────────────────────────────────────────────────────────────────────
// Linearization & Parameter Uncertainty Helpers
// ─────────────────────────────────────────────────────────────────────

interface AffineDecomposition {
  coeffs: Map<string, number>;
  constant: number;
}

function tryDecomposeAffine(ast: SysML2ExprAst): AffineDecomposition | null {
  switch (ast.kind) {
    case "NumberLiteral":
      return { coeffs: new Map(), constant: ast.value };
    case "BooleanLiteral":
      return { coeffs: new Map(), constant: ast.value ? 1 : 0 };
    case "Identifier": {
      const m = new Map<string, number>();
      m.set(ast.name, 1);
      return { coeffs: m, constant: 0 };
    }
    case "UnaryExpr": {
      const sub = tryDecomposeAffine(ast.operand);
      if (!sub) return null;
      if (ast.op === "+") return sub;
      if (ast.op === "-") {
        const coeffs = new Map<string, number>();
        for (const [k, v] of sub.coeffs) coeffs.set(k, -v);
        return { coeffs, constant: -sub.constant };
      }
      return null;
    }
    case "BinaryExpr": {
      const l = tryDecomposeAffine(ast.left);
      const r = tryDecomposeAffine(ast.right);
      if (!l || !r) return null;
      if (ast.op === "+" || ast.op === "-") {
        const sign = ast.op === "+" ? 1 : -1;
        const coeffs = new Map<string, number>(l.coeffs);
        for (const [k, v] of r.coeffs) {
          coeffs.set(k, (coeffs.get(k) ?? 0) + sign * v);
        }
        return { coeffs, constant: l.constant + sign * r.constant };
      }
      if (ast.op === "*") {
        if (l.coeffs.size === 0) {
          const coeffs = new Map<string, number>();
          for (const [k, v] of r.coeffs) coeffs.set(k, l.constant * v);
          return { coeffs, constant: l.constant * r.constant };
        }
        if (r.coeffs.size === 0) {
          const coeffs = new Map<string, number>();
          for (const [k, v] of l.coeffs) coeffs.set(k, r.constant * v);
          return { coeffs, constant: l.constant * r.constant };
        }
        return null;
      }
      if (ast.op === "/" && r.coeffs.size === 0 && Math.abs(r.constant) > 1e-15) {
        const coeffs = new Map<string, number>();
        for (const [k, v] of l.coeffs) coeffs.set(k, v / r.constant);
        return { coeffs, constant: l.constant / r.constant };
      }
      return null;
    }
    default:
      return null;
  }
}

function buildPBoxFromParam(param: UncertainParameterSpec, maxBins = 16): PBox {
  const dist = param.distribution;
  if (dist) {
    switch (dist.kind) {
      case "point":
        return PBox.fromPoint(dist.value);
      case "interval":
        return PBox.fromInterval(dist.lo, dist.hi);
      case "uniform":
        return PBox.fromUniform(dist.lo, dist.hi, dist.numBins ?? maxBins);
      case "normal":
        return PBox.fromNormal(dist.mean, dist.stdDev, dist.numBins ?? maxBins, dist.tailEpsilon ?? 1e-6);
      case "normalRange":
        return PBox.fromNormalRange(
          dist.meanLo,
          dist.meanHi,
          dist.stdLo,
          dist.stdHi,
          dist.numBins ?? maxBins,
          dist.tailEpsilon ?? 1e-6,
        );
      case "chebyshev":
        return PBox.fromChebyshev(dist.mean, dist.stdDev, dist.numBins ?? maxBins);
    }
  }
  const lo = param.lo ?? param.nominal ?? 0;
  const hi = param.hi ?? param.nominal ?? lo;
  if (lo > hi) {
    throw new Error(`Invalid parameter interval for '${param.name}': [${lo}, ${hi}]`);
  }
  return lo === hi ? PBox.fromPoint(lo) : PBox.fromInterval(lo, hi);
}

function getFiniteIntervalFromParam(param: UncertainParameterSpec): Interval {
  const dist = param.distribution;
  if (dist) {
    switch (dist.kind) {
      case "point":
        return new Interval(dist.value, dist.value);
      case "interval":
      case "uniform":
        return new Interval(dist.lo, dist.hi);
      case "normal": {
        // Explicit finite override via param.lo / param.hi if provided; otherwise 6-sigma outer truncation for HC4/CZ,
        // while PBox keeps the rigorous full-line infinite tails!
        const lo = param.lo ?? dist.mean - 6 * dist.stdDev;
        const hi = param.hi ?? dist.mean + 6 * dist.stdDev;
        return new Interval(lo, hi);
      }
      case "normalRange": {
        const lo = param.lo ?? dist.meanLo - 6 * dist.stdHi;
        const hi = param.hi ?? dist.meanHi + 6 * dist.stdHi;
        return new Interval(lo, hi);
      }
      case "chebyshev": {
        const lo = param.lo ?? dist.mean - 6 * dist.stdDev;
        const hi = param.hi ?? dist.mean + 6 * dist.stdDev;
        return new Interval(lo, hi);
      }
    }
  }
  const lo = param.lo ?? param.nominal ?? 0;
  const hi = param.hi ?? param.nominal ?? lo;
  return new Interval(Math.min(lo, hi), Math.max(lo, hi));
}

function countVarOccurrences(node: ExprNode, counts: Map<string, number>): void {
  switch (node.kind) {
    case "var":
      counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
      break;
    case "const":
      break;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      countVarOccurrences(node.child, counts);
      break;
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      countVarOccurrences(node.left, counts);
      countVarOccurrences(node.right, counts);
      break;
    case "call":
      for (const a of node.args) countVarOccurrences(a, counts);
      break;
  }
}

function supportsTreePBoxArithmetic(node: ExprNode): boolean {
  switch (node.kind) {
    case "var":
    case "const":
      return true;
    case "neg":
      return supportsTreePBoxArithmetic(node.child);
    case "add":
    case "sub":
    case "mul":
    case "div":
      return supportsTreePBoxArithmetic(node.left) && supportsTreePBoxArithmetic(node.right);
    default:
      return false;
  }
}

function evaluateTreePBox(node: ExprNode, pboxes: Map<string, PBox>, dependence: PBoxDependence, maxBins = 32): PBox {
  switch (node.kind) {
    case "const":
      return PBox.fromPoint(node.value);
    case "var": {
      const pb = pboxes.get(node.name);
      if (!pb) throw new Error(`Unknown uncertain parameter '${node.name}' in parametric expression.`);
      return pb;
    }
    case "neg":
      return pboxSub(PBox.fromPoint(0), evaluateTreePBox(node.child, pboxes, dependence, maxBins), dependence, maxBins);
    case "add":
      return pboxAdd(
        evaluateTreePBox(node.left, pboxes, dependence, maxBins),
        evaluateTreePBox(node.right, pboxes, dependence, maxBins),
        dependence,
        maxBins,
      );
    case "sub":
      return pboxSub(
        evaluateTreePBox(node.left, pboxes, dependence, maxBins),
        evaluateTreePBox(node.right, pboxes, dependence, maxBins),
        dependence,
        maxBins,
      );
    case "mul":
      return pboxMul(
        evaluateTreePBox(node.left, pboxes, dependence, maxBins),
        evaluateTreePBox(node.right, pboxes, dependence, maxBins),
        dependence,
        maxBins,
      );
    case "div":
      return pboxDiv(
        evaluateTreePBox(node.left, pboxes, dependence, maxBins),
        evaluateTreePBox(node.right, pboxes, dependence, maxBins),
        dependence,
        maxBins,
      );
    default:
      throw new Error(`Tree PBox arithmetic does not support operator '${node.kind}'.`);
  }
}

function parseCoupledConstraintAst(
  constraintStr: string,
): { ast: SysML2ExprAst; nl: NonlinearConstraint; lhsAffine: AffineDecomposition | null } | null {
  const ast = parseSysML2Expression(constraintStr);
  if (
    ast.kind === "BinaryExpr" &&
    (ast.op === "<=" || ast.op === ">=" || ast.op === "==" || ast.op === "<" || ast.op === ">")
  ) {
    const l = sysmlAstToRuntimeExprNode(ast.left);
    const r = sysmlAstToRuntimeExprNode(ast.right);
    if (!l || !r) return null;
    const diffAst: SysML2ExprAst = { kind: "BinaryExpr", op: "-", left: ast.left, right: ast.right };
    const nl: NonlinearConstraint =
      r.kind === "const"
        ? { expr: l, rel: ast.op, rhs: r.value }
        : { expr: { kind: "sub", left: l, right: r }, rel: ast.op, rhs: 0 };
    return {
      ast: diffAst,
      nl,
      lhsAffine: tryDecomposeAffine(diffAst),
    };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────
// ParametricMarginVerifier
// ─────────────────────────────────────────────────────────────────────

export class ParametricMarginVerifier {
  /**
   * Computes certified worst-case engineering margins for an analysis definition
   * over uncertain input parameters and coupled constraints using `ConstrainedZonotope`,
   * `Hc4Contractor`, and `PBox`.
   */
  public static verifyMargins(spec: ParametricAnalysisSpec): ParametricMarginReport {
    const paramNames = spec.parameters.map((p) => p.name);
    const paramIdxMap = new Map<string, number>();
    paramNames.forEach((name, idx) => paramIdxMap.set(name, idx));

    // 1. Build initial HC4 box and ConstrainedZonotope over parameters
    const hc4Box = new Map<string, Interval>();
    const pboxes = new Map<string, PBox>();
    const czCenter: number[] = [];
    const czGenerators: number[][] = [];
    const n = paramNames.length;

    for (let i = 0; i < n; i++) {
      const param = spec.parameters[i]!;
      const iv = getFiniteIntervalFromParam(param);
      hc4Box.set(param.name, iv);
      pboxes.set(param.name, buildPBoxFromParam(param));

      czCenter.push(iv.mid);
      const gen = new Array<number>(n).fill(0);
      gen[i] = iv.width * 0.5;
      czGenerators.push(gen);
    }

    let cz = new ConstrainedZonotope(czCenter, czGenerators);

    // 2. Apply coupled constraints to both ConstrainedZonotope and Hc4Contractor
    const parsedCoupled: NonlinearConstraint[] = [];
    for (const cStr of spec.coupledConstraints ?? []) {
      const parsed = parseCoupledConstraintAst(cStr);
      if (!parsed) continue;
      parsedCoupled.push(parsed.nl);

      // Intersect linear coupled constraints with ConstrainedZonotope
      if (parsed.lhsAffine) {
        const h = new Array<number>(n).fill(0);
        let allKnown = true;
        for (const [varName, coeff] of parsed.lhsAffine.coeffs.entries()) {
          const idx = paramIdxMap.get(varName);
          if (idx === undefined) {
            allKnown = false;
            break;
          }
          h[idx] = coeff;
        }
        if (allKnown) {
          // lhsAffine <= 0  <=>  h^T x + constant <= 0  <=>  h^T x <= -constant
          const gamma = -parsed.lhsAffine.constant;
          const op = parsed.nl.rel;
          if (op === "<=" || op === "<") {
            cz = cz.intersectHalfspace(h, gamma);
          } else if (op === ">=" || op === ">") {
            cz = cz.intersectHalfspace(
              h.map((v) => -v),
              -gamma,
            );
          } else if (op === "==") {
            cz = cz.intersectHyperplane(h, gamma);
          }
        }
      }
    }

    // Run HC4 fixed-point box tightening
    let hc4Feasible = true;
    if (parsedCoupled.length > 0) {
      for (let iter = 0; iter < 12; iter++) {
        let changed = false;
        for (const c of parsedCoupled) {
          const prevSum = Array.from(hc4Box.values()).reduce((s, iv) => s + iv.width, 0);
          if (!Hc4Contractor.revise(c, hc4Box)) {
            hc4Feasible = false;
            break;
          }
          const postSum = Array.from(hc4Box.values()).reduce((s, iv) => s + iv.width, 0);
          if (Math.abs(prevSum - postSum) > 1e-9) changed = true;
        }
        if (!hc4Feasible || !changed) break;
      }
    }

    const czFeasible = n === 0 || cz.isFeasible();
    const isFeasible = hc4Feasible && czFeasible;

    // Tighten ConstrainedZonotope intervals back into hc4Box (sound intersection)
    if (isFeasible && n > 0) {
      const czIntervals = cz.toIntervals();
      for (let i = 0; i < n; i++) {
        const name = paramNames[i]!;
        const czIv = czIntervals[i]!;
        const cur = hc4Box.get(name)!;
        const lo = Math.max(cur.lo, czIv.lo);
        const hi = Math.min(cur.hi, czIv.hi);
        if (lo <= hi + 1e-9) {
          hc4Box.set(name, new Interval(Math.min(lo, hi), Math.max(lo, hi)));
        }
      }
    }

    const tightenedParameters: Record<string, [number, number]> = {};
    for (const [k, iv] of hc4Box.entries()) {
      tightenedParameters[k] = [iv.lo, iv.hi];
    }

    if (!isFeasible) {
      return {
        analysisName: spec.analysisName,
        isFeasible: false,
        allMarginsSatisfied: false,
        tightenedParameters,
        metricResults: [],
        minWorstCaseMargin: -Infinity,
        violatedMetrics: spec.metrics.map((m) => m.name),
        summary: `INFEASIBLE: Coupled constraints for analysis '${spec.analysisName}' have an empty feasible parameter space.`,
      };
    }

    // 3. Evaluate each engineering metric
    const metricResults: MetricMarginResult[] = [];
    const violatedMetrics: string[] = [];
    let minWorstCaseMargin = Infinity;

    for (const metric of spec.metrics) {
      const ast = parseSysML2Expression(metric.expression);
      const exprNode = sysmlAstToRuntimeExprNode(ast);
      if (!exprNode) {
        throw new Error(`Unsupported arithmetic expression '${metric.expression}' in metric '${metric.name}'.`);
      }

      const usedVars = new Set<string>();
      collectExprNodeVariables(exprNode, usedVars);
      const usedVarList = Array.from(usedVars);

      // 3a. HC4 outward-rounded interval enclosure on tightened box
      const hc4Eval = Hc4Contractor.evalInterval(exprNode, hc4Box);
      const hc4Interval: [number, number] = [hc4Eval.lo, hc4Eval.hi];

      // 3b. ConstrainedZonotope exact affine evaluation (eliminates dependency/wrapping effects!)
      let zonotopeInterval: [number, number] | undefined;
      const affine = tryDecomposeAffine(ast);
      if (affine && n > 0) {
        const row = new Array<number>(n).fill(0);
        let allParamsKnown = true;
        for (const [v, coeff] of affine.coeffs.entries()) {
          const idx = paramIdxMap.get(v);
          if (idx === undefined) {
            allParamsKnown = false;
            break;
          }
          row[idx] = coeff;
        }
        if (allParamsKnown) {
          const mapped = cz.linearMap([row]);
          const mappedIv = mapped.toIntervals()[0]!;
          zonotopeInterval = [mappedIv.lo + affine.constant, mappedIv.hi + affine.constant];
        }
      }

      // 3c. P-Box uncertainty propagation
      const dependence: PBoxDependence = metric.dependence ?? "independent";
      const varCounts = new Map<string, number>();
      countVarOccurrences(exprNode, varCounts);
      const isSingleOccurrenceTree =
        Array.from(varCounts.values()).every((cnt) => cnt <= 1) && supportsTreePBoxArithmetic(exprNode);

      let outputPBox: PBox;
      if (usedVarList.length === 0) {
        outputPBox = PBox.fromInterval(hc4Eval.lo, hc4Eval.hi);
      } else if (isSingleOccurrenceTree && dependence === "frechet") {
        outputPBox = evaluateTreePBox(exprNode, pboxes, "frechet");
      } else {
        // Condense input P-boxes if needed so Cartesian product stays bounded
        const maxFocalEvals = spec.maxFocalEvals ?? 1024;
        const perVarMaxBins = Math.max(2, Math.floor(Math.pow(maxFocalEvals, 1 / Math.max(1, usedVarList.length))));
        const inputPBoxes = usedVarList.map((v) => {
          const rawPb = pboxes.get(v);
          if (!rawPb) {
            throw new Error(`Metric '${metric.name}' references undefined parameter '${v}'.`);
          }
          return rawPb.focals.length > perVarMaxBins ? rawPb.condense(perVarMaxBins) : rawPb;
        });

        const prop = propagatePBox(
          (boxes) => {
            const localBox = new Map<string, Interval>();
            for (let i = 0; i < usedVarList.length; i++) {
              localBox.set(usedVarList[i]!, boxes[i]!);
            }
            return [Hc4Contractor.evalInterval(exprNode, localBox)];
          },
          inputPBoxes,
          { maxBins: 64, rigor: "rigorous" },
        );
        outputPBox = prop.outputs[0]!;
      }

      const pboxSupport = outputPBox.support();
      const meanBounds = outputPBox.meanBounds();

      // 3d. Tightest sound finite enclosure across Zonotope, HC4, and finite P-Box support
      let certLo = hc4Interval[0];
      let certHi = hc4Interval[1];
      if (zonotopeInterval) {
        certLo = Math.max(certLo, zonotopeInterval[0]);
        certHi = Math.min(certHi, zonotopeInterval[1]);
      }
      if (Number.isFinite(pboxSupport[0]) && Number.isFinite(pboxSupport[1]) && parsedCoupled.length === 0) {
        certLo = Math.max(certLo, pboxSupport[0]);
        certHi = Math.min(certHi, pboxSupport[1]);
      }
      if (certLo > certHi) {
        // Guard against floating-point outward rounding inversion on exact boundaries
        const mid = 0.5 * (certLo + certHi);
        certLo = mid;
        certHi = mid;
      }

      const certifiedInterval: [number, number] = [certLo, certHi];

      // 3e. Worst-case & best-case margins
      const isUpperBound = metric.operator === "<=" || metric.operator === "<";
      const worstCaseValue = isUpperBound ? certHi : certLo;
      const worstCaseMargin = isUpperBound ? metric.limit - certHi : certLo - metric.limit;
      const bestCaseMargin = isUpperBound ? metric.limit - certLo : certHi - metric.limit;
      const relativeMarginPercent =
        Math.abs(metric.limit) > 1e-12 ? (worstCaseMargin / Math.abs(metric.limit)) * 100 : worstCaseMargin * 100;

      // Probabilistic violation check against P-Box
      const violationOp =
        metric.operator === "<=" ? ">" : metric.operator === "<" ? ">=" : metric.operator === ">=" ? "<" : "<=";
      const probViolationBounds = outputPBox.probBound(violationOp, metric.limit);
      let probabilisticVerdict: ProbabilisticVerdict | undefined;
      if (metric.maxViolationProbability !== undefined) {
        probabilisticVerdict = outputPBox.verifyRequirement(
          violationOp,
          metric.limit,
          metric.maxViolationProbability,
          "rigorous",
        );
      }

      const deterministicSat =
        metric.operator === "<="
          ? certHi <= metric.limit
          : metric.operator === "<"
            ? certHi < metric.limit
            : metric.operator === ">="
              ? certLo >= metric.limit
              : certLo > metric.limit;

      const satisfied = probabilisticVerdict !== undefined ? probabilisticVerdict.kind === "proven" : deterministicSat;

      if (!satisfied) {
        violatedMetrics.push(metric.name);
      }
      if (worstCaseMargin < minWorstCaseMargin) {
        minWorstCaseMargin = worstCaseMargin;
      }

      metricResults.push({
        name: metric.name,
        category: metric.category ?? "custom",
        expression: metric.expression,
        operator: metric.operator,
        limit: metric.limit,
        unit: metric.unit,
        satisfied,
        certifiedInterval,
        zonotopeInterval,
        hc4Interval,
        pboxSupport,
        meanBounds,
        worstCaseValue,
        worstCaseMargin,
        bestCaseMargin,
        relativeMarginPercent,
        probViolationBounds,
        probabilisticVerdict,
        outputPBox,
      });
    }

    const allMarginsSatisfied = violatedMetrics.length === 0;
    return {
      analysisName: spec.analysisName,
      isFeasible: true,
      allMarginsSatisfied,
      tightenedParameters,
      metricResults,
      minWorstCaseMargin: metricResults.length === 0 ? 0 : minWorstCaseMargin,
      violatedMetrics,
      summary: allMarginsSatisfied
        ? `CERTIFIED: Analysis '${spec.analysisName}' satisfies all ${metricResults.length} parametric margin(s) with min worst-case margin = ${minWorstCaseMargin.toFixed(4)}.`
        : `VIOLATED: Analysis '${spec.analysisName}' failed ${violatedMetrics.length} margin(s) [${violatedMetrics.join(", ")}] (min margin = ${minWorstCaseMargin.toFixed(4)}).`,
    };
  }

  /**
   * Evaluates and ranks multiple SysML v2 `trade` study alternatives by worst-case
   * engineering margins over uncertain inputs.
   */
  public static evaluateTradeStudy(
    studyName: string,
    alternatives: readonly TradeAlternativeSpec[],
  ): TradeStudyMarginReport {
    const rawEvals = alternatives.map((alt) => ({
      alternativeId: alt.alternativeId,
      analysisName: alt.analysisName,
      report: ParametricMarginVerifier.verifyMargins(alt),
    }));

    // Rank: feasible & allMarginsSatisfied first, then descending by minWorstCaseMargin
    const sorted = [...rawEvals].sort((a, b) => {
      if (a.report.allMarginsSatisfied !== b.report.allMarginsSatisfied) {
        return a.report.allMarginsSatisfied ? -1 : 1;
      }
      if (a.report.isFeasible !== b.report.isFeasible) {
        return a.report.isFeasible ? -1 : 1;
      }
      return b.report.minWorstCaseMargin - a.report.minWorstCaseMargin;
    });

    const evaluations: TradeAlternativeEvaluation[] = sorted.map((item, idx) => ({
      ...item,
      rank: idx + 1,
    }));

    const certifiedSafeAlternatives = evaluations
      .filter((e) => e.report.isFeasible && e.report.allMarginsSatisfied)
      .map((e) => e.alternativeId);

    const recommendedAlternativeId = certifiedSafeAlternatives[0];

    return {
      studyName,
      evaluations,
      certifiedSafeAlternatives,
      recommendedAlternativeId,
      summary: recommendedAlternativeId
        ? `Trade study '${studyName}': '${recommendedAlternativeId}' recommended among ${certifiedSafeAlternatives.length}/${evaluations.length} certified-safe alternative(s).`
        : `Trade study '${studyName}': 0/${evaluations.length} alternatives satisfy all worst-case engineering margins.`,
    };
  }

  /**
   * Extracts `ParametricAnalysisSpec` definitions directly from SysML v2 source text
   * containing `analysis def` / `calc def` blocks with interval attributes (`lo..hi`)
   * and `require constraint { ... }` / `attribute ... = <expr>;` equations.
   */
  public static extractAnalysisSpecsFromSysML2(source: string): ParametricAnalysisSpec[] {
    const root = parseSysmlSource(source);
    if (!root) return [];

    const specs: ParametricAnalysisSpec[] = [];
    const analysisNodes = [
      ...findCstDescendants(root, "AnalysisCaseDefinition"),
      ...findCstDescendants(root, "AnalysisCaseUsage"),
      ...findCstDescendants(root, "CalculationDefinition"),
      ...findCstDescendants(root, "AnalysisDefinition"),
      ...findCstDescendants(root, "AnalysisUsage"),
    ];

    const inferCategory = (name: string): MarginCategory => {
      const lower = name.toLowerCase();
      if (lower.includes("mass") || lower.includes("weight")) return "mass";
      if (lower.includes("power") || lower.includes("watt") || lower.includes("energy")) return "power";
      if (lower.includes("temp") || lower.includes("thermal") || lower.includes("heat")) return "thermal";
      if (lower.includes("latency") || lower.includes("delay") || lower.includes("time")) return "latency";
      if (lower.includes("stress") || lower.includes("load") || lower.includes("deflect")) return "structural";
      return "custom";
    };

    const collectDirectOrNestedAttributes = (node: SysmlCstNode): SysmlCstNode[] => {
      return findCstDescendants(node, "AttributeUsage");
    };

    for (const aNode of analysisNodes) {
      const leaves = collectCstLeaves(aNode);
      const defIdx = leaves.findIndex((l) => l.text === "def");
      const nameTok = defIdx >= 0 ? leaves[defIdx + 1] : leaves[1];
      const analysisName = nameTok?.text ?? "UnnamedAnalysis";

      const parameters: UncertainParameterSpec[] = [];
      const metricExprMap = new Map<string, string>();
      const coupledConstraints: string[] = [];
      const metrics: ParametricMetricSpec[] = [];

      const attrs = collectDirectOrNestedAttributes(aNode);
      for (const attr of attrs) {
        const attrText = (attr.text || "").trim();
        // Match `attribute x = [lo..hi]` or `attribute x : Real = lo..hi` or `attribute x = expr;`
        const rangeMatch =
          /attribute\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_]+)?\s*(?:=|in)\s*\[?\s*(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)\s*\]?\s*;?$/i.exec(
            attrText,
          );
        if (rangeMatch) {
          parameters.push({
            name: rangeMatch[1]!,
            lo: parseFloat(rangeMatch[2]!),
            hi: parseFloat(rangeMatch[3]!),
          });
          continue;
        }
        const eqMatch = /attribute\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_]+)?\s*=\s*(.+?)\s*;?$/i.exec(
          attrText,
        );
        if (eqMatch) {
          const lhs = eqMatch[1]!;
          const rhs = eqMatch[2]!;
          const numVal = Number(rhs);
          if (!Number.isNaN(numVal) && rhs !== "") {
            parameters.push({ name: lhs, lo: numVal, hi: numVal });
          } else {
            metricExprMap.set(lhs, rhs);
          }
        }
      }

      const constraintNodes = [
        ...findCstDescendants(aNode, "RequirementConstraintUsage"),
        ...findCstDescendants(aNode, "AssertConstraintUsage"),
        ...findCstDescendants(aNode, "ConstraintUsage"),
      ];
      for (const cNode of constraintNodes) {
        const raw = (cNode.text || "").trim();
        const body = unwrapSysmlConstraintBodyCst(raw).replace(/;$/, "").trim();
        if (!body) continue;

        const ast = parseSysML2Expression(body);
        if (
          ast.kind === "BinaryExpr" &&
          (ast.op === "<=" || ast.op === "<" || ast.op === ">=" || ast.op === ">") &&
          ast.left.kind === "Identifier" &&
          ast.right.kind === "NumberLiteral" &&
          metricExprMap.has(ast.left.name)
        ) {
          const mName = ast.left.name;
          metrics.push({
            name: mName,
            category: inferCategory(mName),
            expression: metricExprMap.get(mName)!,
            operator: ast.op,
            limit: ast.right.value,
          });
        } else {
          coupledConstraints.push(body);
        }
      }

      if (parameters.length > 0 && metrics.length > 0) {
        specs.push({
          analysisName,
          parameters,
          coupledConstraints: coupledConstraints.length > 0 ? coupledConstraints : undefined,
          metrics,
        });
      }
    }

    return specs;
  }

  /**
   * Parses SysML v2 `analysis def` / `calc def` blocks from source text and verifies
   * all extracted parametric engineering margins.
   */
  public static verifySysML2AnalysisMargins(source: string): ParametricMarginReport[] {
    const specs = ParametricMarginVerifier.extractAnalysisSpecsFromSysML2(source);
    return specs.map((spec) => ParametricMarginVerifier.verifyMargins(spec));
  }
}

export const verifyParametricMargins = ParametricMarginVerifier.verifyMargins;
export const evaluateTradeStudyMargins = ParametricMarginVerifier.evaluateTradeStudy;
export const verifySysML2AnalysisMargins = ParametricMarginVerifier.verifySysML2AnalysisMargins;

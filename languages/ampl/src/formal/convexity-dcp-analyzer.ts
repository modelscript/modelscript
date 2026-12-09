// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Disciplined Convex Programming (DCP) & Interval Hessian Analyzer.
 *
 * Implements:
 *   1. DCP Curvature, Monotonicity, and Sign abstract domain
 *      (`Constant`, `Affine`, `Convex`, `Concave`, `Quasiconvex`, `Unknown`)
 *      over `AmplExpr` and `FlatExpression`.
 *   2. Second-order interval automatic differentiation (`IntervalHessian`) with
 *      Gershgorin eigenvalue bounds and Rump-style midpoint-radius Cholesky PSD/NSD
 *      certification for global convexity of NLP / MINLP models (`M9523`).
 */

import {
  Hc4Contractor,
  Interval,
  ivAdd,
  ivDiv,
  ivMul,
  ivNeg,
  ivPowInt,
  ivSub,
  outwardRoundInterval,
} from "@modelscript/runtime";
import { AmplErrorCode, type DiagnosticItem } from "../errors.js";
import type {
  AmplExpr,
  AmplModel,
  FlatExpression,
  InstantiatedProblem,
  InstantiatedVar,
  SourceRange,
} from "../types.js";
import {
  amplExprToHc4Node,
  evalFlatExprInterval,
  findConstraintSourceRange,
  findObjectiveSourceRange,
  resolveAmplVarName,
} from "./expr-bridge.js";

export type DcpCurvature = "Constant" | "Affine" | "Convex" | "Concave" | "Quasiconvex" | "Unknown";
export type DcpMonotonicity = "NonDecreasing" | "NonIncreasing" | "Unknown";
export type DcpSign = "Zero" | "NonNegative" | "NonPositive" | "Unknown";

export interface DcpSummary {
  curvature: DcpCurvature;
  sign: DcpSign;
  interval: Interval;
  method: "dcp" | "interval_hessian" | "dcp+hessian";
  gershgorinMinEig?: number | undefined;
  gershgorinMaxEig?: number | undefined;
  choleskyPsd?: boolean | undefined;
  choleskyNsd?: boolean | undefined;
  reason?: string | undefined;
}

export interface ConvexityCheckEntry {
  target: string;
  kind: "objective" | "constraint";
  dcpCurvature: DcpCurvature;
  certifiedCurvature: DcpCurvature;
  isConvexForProblem: boolean;
  gershgorinEigenBounds?: [number, number] | undefined;
  choleskyPsd?: boolean | undefined;
  choleskyNsd?: boolean | undefined;
  reason?: string | undefined;
  range?: SourceRange | undefined;
}

export interface ConvexityAnalysisOptions {
  /** Tightened or overridden variable bounds [low, high]. */
  varBounds?: Record<string, { low: number; high: number }> | undefined;
  /** Default finite radius used when a variable has infinite bounds during interval Hessian evaluation (default: 100). */
  unboundedFallbackRadius?: number | undefined;
  /** Allow quasiconvex inequality constraints `g(x) <= ub` (whose sublevel sets are convex) (default: false). */
  allowQuasiconvexConstraints?: boolean | undefined;
  /** Tolerance for Gershgorin/Cholesky PSD/NSD checks (default: 1e-10). */
  tolerance?: number | undefined;
}

export interface ConvexityAnalysisResult {
  isGloballyConvex: boolean;
  isContinuousRelaxationConvex: boolean;
  hasIntegerVars: boolean;
  objective: ConvexityCheckEntry;
  constraints: ConvexityCheckEntry[];
  diagnostics: DiagnosticItem[];
}

// ── DCP Abstract Domain Helpers ──

function signFromInterval(iv: Interval): DcpSign {
  if (Number.isNaN(iv.lo) || Number.isNaN(iv.hi)) return "Unknown";
  if (iv.lo === 0 && iv.hi === 0) return "Zero";
  if (iv.lo >= 0) return "NonNegative";
  if (iv.hi <= 0) return "NonPositive";
  return "Unknown";
}

function negateSign(s: DcpSign): DcpSign {
  if (s === "NonNegative") return "NonPositive";
  if (s === "NonPositive") return "NonNegative";
  return s;
}

function negateCurvature(c: DcpCurvature): DcpCurvature {
  if (c === "Convex") return "Concave";
  if (c === "Concave") return "Convex";
  if (c === "Quasiconvex") return "Unknown";
  return c;
}

function addCurvature(a: DcpCurvature, b: DcpCurvature): DcpCurvature {
  if (a === "Constant") return b;
  if (b === "Constant") return a;
  if (a === "Affine") return b === "Quasiconvex" ? "Quasiconvex" : b;
  if (b === "Affine") return a === "Quasiconvex" ? "Quasiconvex" : a;
  if (a === "Convex" && b === "Convex") return "Convex";
  if (a === "Concave" && b === "Concave") return "Concave";
  return "Unknown";
}

function scaleCurvature(c: DcpCurvature, k: number): DcpCurvature {
  if (k === 0) return "Constant";
  return k > 0 ? c : negateCurvature(c);
}

function isConvexOrBetter(c: DcpCurvature): boolean {
  return c === "Constant" || c === "Affine" || c === "Convex";
}

function isConcaveOrBetter(c: DcpCurvature): boolean {
  return c === "Constant" || c === "Affine" || c === "Concave";
}

function isAffineOrConstant(c: DcpCurvature): boolean {
  return c === "Constant" || c === "Affine";
}

/**
 * Composes an outer atom `f(u)` with curvature `atomCurv` and monotonicity `mono`
 * over an inner DCP summary `inner`.
 */
function composeDcp(atomCurv: DcpCurvature, mono: DcpMonotonicity, inner: DcpCurvature): DcpCurvature {
  if (inner === "Constant") return "Constant";
  if (inner === "Affine") return atomCurv;
  if (atomCurv === "Convex") {
    if (mono === "NonDecreasing" && isConvexOrBetter(inner)) return "Convex";
    if (mono === "NonIncreasing" && isConcaveOrBetter(inner)) return "Convex";
    return "Unknown";
  }
  if (atomCurv === "Concave") {
    if (mono === "NonDecreasing" && isConcaveOrBetter(inner)) return "Concave";
    if (mono === "NonIncreasing" && isConvexOrBetter(inner)) return "Concave";
    return "Unknown";
  }
  return "Unknown";
}

/**
 * Evaluates DCP curvature, sign, and interval enclosure of an `AmplExpr`.
 */
export function analyzeAmplExprDcp(
  expr: AmplExpr,
  box: Map<string, Interval>,
): { curvature: DcpCurvature; sign: DcpSign; interval: Interval } {
  switch (expr.kind) {
    case "number": {
      const iv = outwardRoundInterval(expr.value, expr.value);
      return { curvature: "Constant", sign: signFromInterval(iv), interval: iv };
    }
    case "identifier":
    case "subscript": {
      const name = resolveAmplVarName(expr) ?? "";
      const iv = box.get(name) ?? new Interval(-Infinity, Infinity);
      return {
        curvature: iv.lo === iv.hi && Number.isFinite(iv.lo) ? "Constant" : "Affine",
        sign: signFromInterval(iv),
        interval: iv,
      };
    }
    case "unary": {
      const inner = analyzeAmplExprDcp(expr.expr, box);
      if (expr.op === "-") {
        return {
          curvature: negateCurvature(inner.curvature),
          sign: negateSign(inner.sign),
          interval: ivNeg(inner.interval),
        };
      }
      return inner;
    }
    case "binary": {
      const left = analyzeAmplExprDcp(expr.left, box);
      const right = analyzeAmplExprDcp(expr.right, box);

      if (expr.op === "+") {
        return {
          curvature: addCurvature(left.curvature, right.curvature),
          sign: signFromInterval(ivAdd(left.interval, right.interval)),
          interval: ivAdd(left.interval, right.interval),
        };
      }
      if (expr.op === "-") {
        const iv = ivSub(left.interval, right.interval);
        return {
          curvature: addCurvature(left.curvature, negateCurvature(right.curvature)),
          sign: signFromInterval(iv),
          interval: iv,
        };
      }
      if (expr.op === "*") {
        const iv = ivMul(left.interval, right.interval);
        if (left.curvature === "Constant" && left.interval.lo === left.interval.hi) {
          return {
            curvature: scaleCurvature(right.curvature, left.interval.lo),
            sign: signFromInterval(iv),
            interval: iv,
          };
        }
        if (right.curvature === "Constant" && right.interval.lo === right.interval.hi) {
          return {
            curvature: scaleCurvature(left.curvature, right.interval.lo),
            sign: signFromInterval(iv),
            interval: iv,
          };
        }
        // Check identical affine variable product x * x
        const lName = resolveAmplVarName(expr.left);
        const rName = resolveAmplVarName(expr.right);
        if (lName && lName === rName) {
          return { curvature: "Convex", sign: "NonNegative", interval: iv };
        }
        return { curvature: "Unknown", sign: signFromInterval(iv), interval: iv };
      }
      if (expr.op === "/") {
        const iv = ivDiv(left.interval, right.interval);
        if (right.curvature === "Constant" && right.interval.lo === right.interval.hi && right.interval.lo !== 0) {
          return {
            curvature: scaleCurvature(left.curvature, 1 / right.interval.lo),
            sign: signFromInterval(iv),
            interval: iv,
          };
        }
        // Constant >= 0 over positive Concave => Convex (e.g. 1/x for x > 0)
        if (
          left.curvature === "Constant" &&
          left.interval.lo >= 0 &&
          isConcaveOrBetter(right.curvature) &&
          right.interval.lo > 0
        ) {
          return { curvature: "Convex", sign: "NonNegative", interval: iv };
        }
        // Linear-fractional affine / positive affine => Quasiconvex
        if (isAffineOrConstant(left.curvature) && isAffineOrConstant(right.curvature) && right.interval.lo > 0) {
          return { curvature: "Quasiconvex", sign: signFromInterval(iv), interval: iv };
        }
        return { curvature: "Unknown", sign: signFromInterval(iv), interval: iv };
      }
      if (expr.op === "^" || expr.op === "**") {
        const hc4Node = amplExprToHc4Node(expr);
        const iv = hc4Node ? Hc4Contractor.evalInterval(hc4Node, box) : new Interval(-Infinity, Infinity);
        if (right.curvature === "Constant" && right.interval.lo === right.interval.hi) {
          const p = right.interval.lo;
          if (p === 0) return { curvature: "Constant", sign: "NonNegative", interval: new Interval(1, 1) };
          if (p === 1) return left;
          if (p >= 2 && Number.isInteger(p) && p % 2 === 0) {
            if (isAffineOrConstant(left.curvature)) {
              return { curvature: "Convex", sign: "NonNegative", interval: iv };
            }
            if (isConvexOrBetter(left.curvature) && left.sign === "NonNegative") {
              return { curvature: "Convex", sign: "NonNegative", interval: iv };
            }
            if (isConcaveOrBetter(left.curvature) && left.sign === "NonPositive") {
              return { curvature: "Convex", sign: "NonNegative", interval: iv };
            }
          }
          if (p > 1) {
            if (left.interval.lo >= 0 && isConvexOrBetter(left.curvature)) {
              return { curvature: "Convex", sign: "NonNegative", interval: iv };
            }
          }
          if (p > 0 && p < 1) {
            if (left.interval.lo >= 0 && isConcaveOrBetter(left.curvature)) {
              return { curvature: "Concave", sign: "NonNegative", interval: iv };
            }
          }
          if (p < 0) {
            if (left.interval.lo > 0 && isConcaveOrBetter(left.curvature)) {
              return { curvature: "Convex", sign: "NonNegative", interval: iv };
            }
          }
        }
        return { curvature: "Unknown", sign: signFromInterval(iv), interval: iv };
      }
      return { curvature: "Unknown", sign: "Unknown", interval: new Interval(-Infinity, Infinity) };
    }
    case "call": {
      const fn = expr.fn.toLowerCase();
      const argsDcp = expr.args.map((a) => analyzeAmplExprDcp(a, box));
      const hc4Node = amplExprToHc4Node(expr);
      const iv = hc4Node ? Hc4Contractor.evalInterval(hc4Node, box) : new Interval(-Infinity, Infinity);

      const arg0 = argsDcp[0];
      if (!arg0) return { curvature: "Unknown", sign: "Unknown", interval: iv };

      if (fn === "exp") {
        return { curvature: composeDcp("Convex", "NonDecreasing", arg0.curvature), sign: "NonNegative", interval: iv };
      }
      if (fn === "log" || fn === "ln") {
        if (arg0.interval.lo <= 0 && !isAffineOrConstant(arg0.curvature)) {
          return { curvature: "Unknown", sign: signFromInterval(iv), interval: iv };
        }
        return {
          curvature: arg0.interval.hi > 0 ? composeDcp("Concave", "NonDecreasing", arg0.curvature) : "Unknown",
          sign: signFromInterval(iv),
          interval: iv,
        };
      }
      if (fn === "sqrt") {
        return {
          curvature: arg0.interval.lo >= 0 ? composeDcp("Concave", "NonDecreasing", arg0.curvature) : "Unknown",
          sign: "NonNegative",
          interval: iv,
        };
      }
      if (fn === "sqr") {
        if (isAffineOrConstant(arg0.curvature)) {
          return { curvature: "Convex", sign: "NonNegative", interval: iv };
        }
        if (arg0.sign === "NonNegative" && isConvexOrBetter(arg0.curvature)) {
          return { curvature: "Convex", sign: "NonNegative", interval: iv };
        }
        if (arg0.sign === "NonPositive" && isConcaveOrBetter(arg0.curvature)) {
          return { curvature: "Convex", sign: "NonNegative", interval: iv };
        }
        return { curvature: "Unknown", sign: "NonNegative", interval: iv };
      }
      if (fn === "abs") {
        if (isAffineOrConstant(arg0.curvature)) {
          return { curvature: "Convex", sign: "NonNegative", interval: iv };
        }
        if (arg0.sign === "NonNegative" && isConvexOrBetter(arg0.curvature)) {
          return { curvature: "Convex", sign: "NonNegative", interval: iv };
        }
        if (arg0.sign === "NonPositive" && isConcaveOrBetter(arg0.curvature)) {
          return { curvature: "Convex", sign: "NonNegative", interval: iv };
        }
        return { curvature: "Unknown", sign: "NonNegative", interval: iv };
      }
      if (fn === "max") {
        if (argsDcp.every((a) => a.curvature === "Constant"))
          return { curvature: "Constant", sign: signFromInterval(iv), interval: iv };
        if (argsDcp.every((a) => isConvexOrBetter(a.curvature)))
          return { curvature: "Convex", sign: signFromInterval(iv), interval: iv };
        if (argsDcp.every((a) => isConvexOrBetter(a.curvature) || a.curvature === "Quasiconvex")) {
          return { curvature: "Quasiconvex", sign: signFromInterval(iv), interval: iv };
        }
        return { curvature: "Unknown", sign: signFromInterval(iv), interval: iv };
      }
      if (fn === "min") {
        if (argsDcp.every((a) => a.curvature === "Constant"))
          return { curvature: "Constant", sign: signFromInterval(iv), interval: iv };
        if (argsDcp.every((a) => isConcaveOrBetter(a.curvature)))
          return { curvature: "Concave", sign: signFromInterval(iv), interval: iv };
        return { curvature: "Unknown", sign: signFromInterval(iv), interval: iv };
      }
      if (fn === "pow" && expr.args[1]) {
        return analyzeAmplExprDcp({ kind: "binary", op: "^", left: expr.args[0]!, right: expr.args[1] }, box);
      }
      return { curvature: "Unknown", sign: signFromInterval(iv), interval: iv };
    }
    default:
      return { curvature: "Unknown", sign: "Unknown", interval: new Interval(-Infinity, Infinity) };
  }
}

// ── Second-Order Interval Automatic Differentiation (Interval Hessian) ──

interface IntervalJet2 {
  val: Interval;
  grad: Interval[];
  hess: Interval[][]; // n x n symmetric interval matrix
}

function zeroJet2(n: number, c: number): IntervalJet2 {
  const zero = new Interval(0, 0);
  return {
    val: outwardRoundInterval(c, c),
    grad: Array.from({ length: n }, () => zero),
    hess: Array.from({ length: n }, () => Array.from({ length: n }, () => zero)),
  };
}

function varJet2(n: number, idx: number, iv: Interval): IntervalJet2 {
  const zero = new Interval(0, 0);
  const grad = Array.from({ length: n }, (_, i) => (i === idx ? new Interval(1, 1) : zero));
  const hess = Array.from({ length: n }, () => Array.from({ length: n }, () => zero));
  return { val: iv, grad, hess };
}

function addJet2(a: IntervalJet2, b: IntervalJet2): IntervalJet2 {
  const n = a.grad.length;
  return {
    val: ivAdd(a.val, b.val),
    grad: a.grad.map((g, i) => ivAdd(g, b.grad[i]!)),
    hess: Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => ivAdd(a.hess[i]![j]!, b.hess[i]![j]!)),
    ),
  };
}

function subJet2(a: IntervalJet2, b: IntervalJet2): IntervalJet2 {
  const n = a.grad.length;
  return {
    val: ivSub(a.val, b.val),
    grad: a.grad.map((g, i) => ivSub(g, b.grad[i]!)),
    hess: Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => ivSub(a.hess[i]![j]!, b.hess[i]![j]!)),
    ),
  };
}

function negJet2(a: IntervalJet2): IntervalJet2 {
  const n = a.grad.length;
  return {
    val: ivNeg(a.val),
    grad: a.grad.map(ivNeg),
    hess: Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => ivNeg(a.hess[i]![j]!))),
  };
}

function scaleJet2(a: IntervalJet2, k: number): IntervalJet2 {
  const n = a.grad.length;
  const kIv = outwardRoundInterval(k, k);
  return {
    val: ivMul(kIv, a.val),
    grad: a.grad.map((g) => ivMul(kIv, g)),
    hess: Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => ivMul(kIv, a.hess[i]![j]!))),
  };
}

function mulJet2(a: IntervalJet2, b: IntervalJet2): IntervalJet2 {
  const n = a.grad.length;
  const grad = a.grad.map((ag, i) => ivAdd(ivMul(ag, b.val), ivMul(a.val, b.grad[i]!)));
  const hess: Interval[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => {
      const t1 = ivMul(a.hess[i]![j]!, b.val);
      const t2 = ivMul(a.grad[i]!, b.grad[j]!);
      const t3 = ivMul(a.grad[j]!, b.grad[i]!);
      const t4 = ivMul(a.val, b.hess[i]![j]!);
      return ivAdd(ivAdd(t1, t2), ivAdd(t3, t4));
    }),
  );
  return { val: ivMul(a.val, b.val), grad, hess };
}

function composeUnaryJet2(u: IntervalJet2, val: Interval, deriv1: Interval, deriv2: Interval): IntervalJet2 {
  const n = u.grad.length;
  const grad = u.grad.map((g) => ivMul(deriv1, g));
  const hess: Interval[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => {
      const outer = ivMul(deriv2, ivMul(u.grad[i]!, u.grad[j]!));
      const inner = ivMul(deriv1, u.hess[i]![j]!);
      return ivAdd(outer, inner);
    }),
  );
  return { val, grad, hess };
}

function evalAmplExprJet2(expr: AmplExpr, varIndexMap: Map<string, number>, boxVec: Interval[]): IntervalJet2 | null {
  const n = boxVec.length;
  switch (expr.kind) {
    case "number":
      return zeroJet2(n, expr.value);
    case "identifier":
    case "subscript": {
      const name = resolveAmplVarName(expr);
      if (!name) return null;
      const idx = varIndexMap.get(name);
      if (idx === undefined) return null;
      return varJet2(n, idx, boxVec[idx]!);
    }
    case "unary": {
      const inner = evalAmplExprJet2(expr.expr, varIndexMap, boxVec);
      if (!inner) return null;
      return expr.op === "-" ? negJet2(inner) : inner;
    }
    case "binary": {
      const l = evalAmplExprJet2(expr.left, varIndexMap, boxVec);
      const r = evalAmplExprJet2(expr.right, varIndexMap, boxVec);
      if (!l || !r) return null;
      if (expr.op === "+") return addJet2(l, r);
      if (expr.op === "-") return subJet2(l, r);
      if (expr.op === "*") return mulJet2(l, r);
      if (expr.op === "/") {
        if (r.val.lo <= 0 && r.val.hi >= 0) return null;
        // 1 / r: d = -1/r^2, d2 = 2/r^3
        const r2 = ivPowInt(r.val, 2);
        const r3 = ivMul(r2, r.val);
        const invVal = ivDiv(new Interval(1, 1), r.val);
        const d1 = ivNeg(ivDiv(new Interval(1, 1), r2));
        const d2 = ivDiv(new Interval(2, 2), r3);
        return mulJet2(l, composeUnaryJet2(r, invVal, d1, d2));
      }
      if ((expr.op === "^" || expr.op === "**") && expr.right.kind === "number") {
        const p = expr.right.value;
        if (p === 0) return zeroJet2(n, 1);
        if (p === 1) return l;
        if (Number.isInteger(p) && p >= 2) {
          const val = ivPowInt(l.val, p);
          const d1 = ivMul(outwardRoundInterval(p, p), ivPowInt(l.val, p - 1));
          const d2 = ivMul(outwardRoundInterval(p * (p - 1), p * (p - 1)), ivPowInt(l.val, p - 2));
          return composeUnaryJet2(l, val, d1, d2);
        }
        if (l.val.lo > 0) {
          const val = outwardRoundInterval(
            Math.min(Math.pow(l.val.lo, p), Math.pow(l.val.hi, p)),
            Math.max(Math.pow(l.val.lo, p), Math.pow(l.val.hi, p)),
          );
          const pm1 = p - 1;
          const d1Lo = p * Math.pow(l.val.lo, pm1);
          const d1Hi = p * Math.pow(l.val.hi, pm1);
          const d1 = outwardRoundInterval(Math.min(d1Lo, d1Hi), Math.max(d1Lo, d1Hi));
          const pm2 = p - 2;
          const d2Lo = p * (p - 1) * Math.pow(l.val.lo, pm2);
          const d2Hi = p * (p - 1) * Math.pow(l.val.hi, pm2);
          const d2 = outwardRoundInterval(Math.min(d2Lo, d2Hi), Math.max(d2Lo, d2Hi));
          return composeUnaryJet2(l, val, d1, d2);
        }
      }
      return null;
    }
    case "call": {
      const fn = expr.fn.toLowerCase();
      if (!expr.args[0]) return null;
      const u = evalAmplExprJet2(expr.args[0], varIndexMap, boxVec);
      if (!u) return null;
      const node = amplExprToHc4Node(expr);
      const val = node ? Hc4Contractor.evalInterval(node, new Map()) : new Interval(-Infinity, Infinity);
      if (fn === "sqr") {
        const sqVal = ivMul(u.val, u.val);
        return composeUnaryJet2(u, sqVal, ivMul(new Interval(2, 2), u.val), new Interval(2, 2));
      }
      if (fn === "exp") {
        const expIv = outwardRoundInterval(Math.max(0, Math.exp(u.val.lo)), Math.exp(u.val.hi));
        return composeUnaryJet2(u, expIv, expIv, expIv);
      }
      if ((fn === "log" || fn === "ln") && u.val.lo > 0) {
        const logIv = outwardRoundInterval(Math.log(u.val.lo), Math.log(u.val.hi));
        const d1 = ivDiv(new Interval(1, 1), u.val);
        const d2 = ivNeg(ivDiv(new Interval(1, 1), ivMul(u.val, u.val)));
        return composeUnaryJet2(u, logIv, d1, d2);
      }
      if (fn === "sqrt" && u.val.lo > 0) {
        const sq = outwardRoundInterval(Math.sqrt(u.val.lo), Math.sqrt(u.val.hi));
        const d1 = ivDiv(new Interval(0.5, 0.5), sq);
        const d2 = ivNeg(ivDiv(new Interval(0.25, 0.25), ivMul(u.val, sq)));
        return composeUnaryJet2(u, sq, d1, d2);
      }
      if (fn === "sin") {
        const sIv = Hc4Contractor.evalInterval(
          { kind: "sin", child: { kind: "var", name: "_u" } },
          new Map([["_u", u.val]]),
        );
        const cIv = Hc4Contractor.evalInterval(
          { kind: "cos", child: { kind: "var", name: "_u" } },
          new Map([["_u", u.val]]),
        );
        return composeUnaryJet2(u, sIv, cIv, ivNeg(sIv));
      }
      if (fn === "cos") {
        const sIv = Hc4Contractor.evalInterval(
          { kind: "sin", child: { kind: "var", name: "_u" } },
          new Map([["_u", u.val]]),
        );
        const cIv = Hc4Contractor.evalInterval(
          { kind: "cos", child: { kind: "var", name: "_u" } },
          new Map([["_u", u.val]]),
        );
        return composeUnaryJet2(u, cIv, ivNeg(sIv), ivNeg(cIv));
      }
      void val;
      return null;
    }
    default:
      return null;
  }
}

function evalFlatExprJet2(
  expr: FlatExpression,
  variables: InstantiatedVar[],
  varIndexMap: Map<string, number>,
  boxVec: Interval[],
): IntervalJet2 | null {
  const n = variables.length;
  let acc = zeroJet2(n, expr.constant);

  for (const t of expr.linearTerms) {
    if (t.coeff === 0) continue;
    const v = variables[t.varId];
    if (!v) continue;
    const vJet = varJet2(n, t.varId, boxVec[t.varId]!);
    acc = addJet2(acc, scaleJet2(vJet, t.coeff));
  }

  if (expr.nonlinearTree) {
    const nlJet = evalAmplExprJet2(expr.nonlinearTree, varIndexMap, boxVec);
    if (!nlJet) return null;
    acc = addJet2(acc, nlJet);
  } else if (expr.quadraticTerms) {
    for (const qt of expr.quadraticTerms) {
      if (qt.coeff === 0) continue;
      const vJet1 = varJet2(n, qt.var1Id, boxVec[qt.var1Id]!);
      const vJet2 = varJet2(n, qt.var2Id, boxVec[qt.var2Id]!);
      acc = addJet2(acc, scaleJet2(mulJet2(vJet1, vJet2), qt.coeff));
    }
  }

  return acc;
}

/**
 * Checks whether a real symmetric matrix `M` is Positive Semidefinite via Cholesky factorization
 * with tolerance `tol`.
 */
function isRealSymmetricPsd(M: number[][], tol = 1e-10): boolean {
  const n = M.length;
  const L: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = M[i]![j]!;
      for (let k = 0; k < j; k++) {
        sum -= L[i]![k]! * L[j]![k]!;
      }
      if (i === j) {
        if (sum < -tol) return false;
        L[i]![j] = sum > 0 ? Math.sqrt(sum) : 0;
      } else {
        const diag = L[j]![j]!;
        if (diag > 1e-12) {
          L[i]![j] = sum / diag;
        } else if (Math.abs(sum) > tol) {
          return false;
        } else {
          L[i]![j] = 0;
        }
      }
    }
  }
  return true;
}

/**
 * Certifies PSD / NSD of an interval Hessian matrix using BOTH:
 *   1. Interval Gershgorin Circle Theorem (Adjiman et al. 1998)
 *   2. Rump midpoint-radius Weyl Cholesky test (`H_mid - ||R||_inf * I` is PSD)
 */
export function certifyIntervalHessian(
  hess: Interval[][],
  tol = 1e-10,
): {
  gershgorinMinEig: number;
  gershgorinMaxEig: number;
  choleskyPsd: boolean;
  choleskyNsd: boolean;
  isPsd: boolean;
  isNsd: boolean;
} {
  const n = hess.length;
  if (n === 0) {
    return { gershgorinMinEig: 0, gershgorinMaxEig: 0, choleskyPsd: true, choleskyNsd: true, isPsd: true, isNsd: true };
  }

  let gMin = Infinity;
  let gMax = -Infinity;
  let maxRadiusRowSum = 0;
  const Hmid: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));

  for (let i = 0; i < n; i++) {
    const diag = hess[i]![i]!;
    if (!Number.isFinite(diag.lo) || !Number.isFinite(diag.hi)) {
      return {
        gershgorinMinEig: -Infinity,
        gershgorinMaxEig: Infinity,
        choleskyPsd: false,
        choleskyNsd: false,
        isPsd: false,
        isNsd: false,
      };
    }

    let offSum = 0;
    let radSum = 0.5 * (diag.hi - diag.lo);
    Hmid[i]![i] = 0.5 * (diag.lo + diag.hi);

    for (let j = 0; j < n; j++) {
      const hij = hess[i]![j]!;
      if (!Number.isFinite(hij.lo) || !Number.isFinite(hij.hi)) {
        return {
          gershgorinMinEig: -Infinity,
          gershgorinMaxEig: Infinity,
          choleskyPsd: false,
          choleskyNsd: false,
          isPsd: false,
          isNsd: false,
        };
      }
      if (i !== j) {
        offSum += Math.max(Math.abs(hij.lo), Math.abs(hij.hi));
        radSum += 0.5 * (hij.hi - hij.lo);
        Hmid[i]![j] = 0.5 * (hij.lo + hij.hi);
      }
    }

    if (radSum > maxRadiusRowSum) maxRadiusRowSum = radSum;
    gMin = Math.min(gMin, diag.lo - offSum);
    gMax = Math.max(gMax, diag.hi + offSum);
  }

  // Midpoint-radius Weyl shift for guaranteed interval Cholesky PSD / NSD
  const Hpsd = Hmid.map((row, i) => row.map((v, j) => (i === j ? v - maxRadiusRowSum : v)));
  const Hnsd = Hmid.map((row, i) => row.map((v, j) => (i === j ? -v - maxRadiusRowSum : -v)));

  const choleskyPsd = isRealSymmetricPsd(Hpsd, tol);
  const choleskyNsd = isRealSymmetricPsd(Hnsd, tol);

  return {
    gershgorinMinEig: gMin,
    gershgorinMaxEig: gMax,
    choleskyPsd,
    choleskyNsd,
    isPsd: gMin >= -tol || choleskyPsd,
    isNsd: gMax <= tol || choleskyNsd,
  };
}

/**
 * Classifies a `FlatExpression` using DCP rules first, falling back to Interval Hessian
 * Gershgorin + Cholesky certification when DCP returns `Unknown`.
 */
export function classifyFlatExpressionConvexity(
  expr: FlatExpression,
  variables: InstantiatedVar[],
  box: Map<string, Interval>,
  unboundedFallbackRadius = 100,
  tol = 1e-10,
): DcpSummary {
  const linearOnly: FlatExpression = { constant: expr.constant, linearTerms: expr.linearTerms };
  const linIv = evalFlatExprInterval(linearOnly, box, variables);

  // Pure affine / constant expression
  if (!expr.nonlinearTree && (!expr.quadraticTerms || expr.quadraticTerms.length === 0)) {
    const isConst = expr.linearTerms.every((t) => Math.abs(t.coeff) <= 1e-14);
    return {
      curvature: isConst ? "Constant" : "Affine",
      sign: signFromInterval(linIv),
      interval: linIv,
      method: "dcp",
      gershgorinMinEig: 0,
      gershgorinMaxEig: 0,
      choleskyPsd: true,
      choleskyNsd: true,
    };
  }

  // Quadratic-only expression: check DCP or exact constant Hessian
  if (!expr.nonlinearTree && expr.quadraticTerms && expr.quadraticTerms.length > 0) {
    const n = variables.length;
    const hess: Interval[][] = Array.from({ length: n }, () => Array.from({ length: n }, () => new Interval(0, 0)));
    for (const qt of expr.quadraticTerms) {
      if (
        !Number.isInteger(qt.var1Id) ||
        !Number.isInteger(qt.var2Id) ||
        qt.var1Id < 0 ||
        qt.var1Id >= n ||
        qt.var2Id < 0 ||
        qt.var2Id >= n
      ) {
        continue;
      }
      if (qt.var1Id === qt.var2Id) {
        const cur = hess[qt.var1Id]![qt.var1Id]!;
        const v = cur.lo + 2 * qt.coeff;
        hess[qt.var1Id]![qt.var1Id] = new Interval(v, v);
      } else {
        const cur12 = hess[qt.var1Id]![qt.var2Id]!;
        const v = cur12.lo + qt.coeff;
        hess[qt.var1Id]![qt.var2Id] = new Interval(v, v);
        hess[qt.var2Id]![qt.var1Id] = new Interval(v, v);
      }
    }
    const cert = certifyIntervalHessian(hess, tol);
    const fullIv = evalFlatExprInterval(expr, box, variables);
    let curvature: DcpCurvature = "Unknown";
    if (cert.isPsd && cert.isNsd) curvature = "Affine";
    else if (cert.isPsd) curvature = "Convex";
    else if (cert.isNsd) curvature = "Concave";

    return {
      curvature,
      sign: signFromInterval(fullIv),
      interval: fullIv,
      method: "interval_hessian",
      gershgorinMinEig: cert.gershgorinMinEig,
      gershgorinMaxEig: cert.gershgorinMaxEig,
      choleskyPsd: cert.choleskyPsd,
      choleskyNsd: cert.choleskyNsd,
      reason:
        curvature === "Unknown"
          ? `quadratic Hessian is indefinite (Gershgorin eigenvalues in [${cert.gershgorinMinEig.toFixed(4)}, ${cert.gershgorinMaxEig.toFixed(4)}])`
          : undefined,
    };
  }

  // General nonlinear expression: run DCP first
  const nlDcp = expr.nonlinearTree
    ? analyzeAmplExprDcp(expr.nonlinearTree, box)
    : { curvature: "Constant" as DcpCurvature, sign: "Zero" as DcpSign, interval: new Interval(0, 0) };
  const combinedDcp = addCurvature(expr.linearTerms.length > 0 ? "Affine" : "Constant", nlDcp.curvature);
  const fullIv = evalFlatExprInterval(expr, box, variables);

  if (combinedDcp !== "Unknown") {
    return {
      curvature: combinedDcp,
      sign: signFromInterval(fullIv),
      interval: fullIv,
      method: "dcp",
    };
  }

  // Fallback to 2nd-order Interval Hessian AD (Gershgorin + Cholesky)
  const varIndexMap = new Map<string, number>();
  const boxVec: Interval[] = variables.map((v, i) => {
    varIndexMap.set(v.name, i);
    const iv = box.get(v.name) ?? new Interval(v.lb, v.ub);
    const lo = Number.isFinite(iv.lo) ? iv.lo : -unboundedFallbackRadius;
    const hi = Number.isFinite(iv.hi) ? iv.hi : unboundedFallbackRadius;
    return new Interval(lo, hi);
  });

  const jet2 = evalFlatExprJet2(expr, variables, varIndexMap, boxVec);
  if (!jet2) {
    return {
      curvature: "Unknown",
      sign: signFromInterval(fullIv),
      interval: fullIv,
      method: "dcp",
      reason: "expression is non-DCP and non-differentiable / outside smooth interval Hessian domain",
    };
  }

  const cert = certifyIntervalHessian(jet2.hess, tol);
  let hessCurv: DcpCurvature = "Unknown";
  if (cert.isPsd && cert.isNsd) hessCurv = "Affine";
  else if (cert.isPsd) hessCurv = "Convex";
  else if (cert.isNsd) hessCurv = "Concave";

  const hasInfiniteVar = variables.some((v) => {
    const iv = box.get(v.name);
    return !iv || !Number.isFinite(iv.lo) || !Number.isFinite(iv.hi);
  });

  return {
    curvature: hessCurv,
    sign: signFromInterval(fullIv),
    interval: fullIv,
    method: "dcp+hessian",
    gershgorinMinEig: cert.gershgorinMinEig,
    gershgorinMaxEig: cert.gershgorinMaxEig,
    choleskyPsd: cert.choleskyPsd,
    choleskyNsd: cert.choleskyNsd,
    reason:
      hessCurv === "Unknown"
        ? `non-DCP expression with indefinite interval Hessian (Gershgorin [${cert.gershgorinMinEig.toFixed(4)}, ${cert.gershgorinMaxEig.toFixed(4)}])`
        : hasInfiniteVar
          ? `certified ${hessCurv} over bounded box [-${unboundedFallbackRadius}, ${unboundedFallbackRadius}]`
          : undefined,
  };
}

/**
 * Certifies global convexity of an `InstantiatedProblem` (NLP/MINLP) using DCP abstract
 * interpretation and interval Hessian Gershgorin/Cholesky bounds (`M9523`).
 */
export function analyzeAmplConvexity(
  problem: InstantiatedProblem,
  model?: AmplModel | undefined,
  options: ConvexityAnalysisOptions = {},
): ConvexityAnalysisResult {
  const tol = options.tolerance ?? 1e-10;
  const fallbackR = options.unboundedFallbackRadius ?? 100;
  const allowQuasiconvex = options.allowQuasiconvexConstraints ?? false;

  const box = new Map<string, Interval>();
  for (const v of problem.variables) {
    const ov = options.varBounds?.[v.name];
    box.set(v.name, new Interval(ov ? ov.low : v.lb, ov ? ov.high : v.ub));
  }

  const hasIntegerVars = problem.variables.some(
    (v) => v.type === "integer" || v.type === "binary" || v.type === "semiint",
  );

  const diagnostics: DiagnosticItem[] = [];

  // 1. Check Objective
  const objSum = classifyFlatExpressionConvexity(problem.objective.expr, problem.variables, box, fallbackR, tol);
  const objDir = problem.objective.direction;
  const objOk = objDir === "minimize" ? isConvexOrBetter(objSum.curvature) : isConcaveOrBetter(objSum.curvature);
  const objReason = objOk
    ? undefined
    : (objSum.reason ??
      `${objDir} objective has curvature '${objSum.curvature}' (requires ${objDir === "minimize" ? "Convex" : "Concave"})`);

  const objRange = findObjectiveSourceRange(problem.objective.name, model);
  const objectiveEntry: ConvexityCheckEntry = {
    target: problem.objective.name,
    kind: "objective",
    dcpCurvature: objSum.curvature,
    certifiedCurvature: objSum.curvature,
    isConvexForProblem: objOk,
    gershgorinEigenBounds:
      objSum.gershgorinMinEig !== undefined && objSum.gershgorinMaxEig !== undefined
        ? [objSum.gershgorinMinEig, objSum.gershgorinMaxEig]
        : undefined,
    choleskyPsd: objSum.choleskyPsd,
    choleskyNsd: objSum.choleskyNsd,
    reason: objReason,
    range: objRange,
  };

  if (!objOk) {
    diagnostics.push({
      code: AmplErrorCode.NONCONVEX_OBJECTIVE_OR_CONSTRAINT.code,
      rule: AmplErrorCode.NONCONVEX_OBJECTIVE_OR_CONSTRAINT.rule,
      severity: AmplErrorCode.NONCONVEX_OBJECTIVE_OR_CONSTRAINT.severity,
      message: AmplErrorCode.NONCONVEX_OBJECTIVE_OR_CONSTRAINT.message(problem.objective.name, objReason!),
      range: objRange,
    });
  }

  // 2. Check Constraints
  const constraintEntries: ConvexityCheckEntry[] = [];
  for (const con of problem.constraints) {
    if (con.dropped) continue;
    const sum = classifyFlatExpressionConvexity(con.expr, problem.variables, box, fallbackR, tol);

    const hasLb = Number.isFinite(con.lb);
    const hasUb = Number.isFinite(con.ub);
    const isEquality = hasLb && hasUb && Math.abs(con.ub - con.lb) <= 1e-12;

    let conOk = true;
    let conReason: string | undefined;

    if (isEquality) {
      conOk = isAffineOrConstant(sum.curvature);
      if (!conOk) {
        conReason = `nonlinear equality constraint has curvature '${sum.curvature}' (only Affine/Constant equalities define a convex set)`;
      }
    } else if (hasLb && hasUb) {
      conOk = isAffineOrConstant(sum.curvature);
      if (!conOk) {
        conReason = `double-sided constraint has curvature '${sum.curvature}' (requires Affine/Constant)`;
      }
    } else if (hasUb) {
      conOk = isConvexOrBetter(sum.curvature) || (allowQuasiconvex && sum.curvature === "Quasiconvex");
      if (!conOk) {
        conReason =
          sum.reason ?? `upper-bounded constraint (g(x) <= ub) has curvature '${sum.curvature}' (requires Convex)`;
      }
    } else if (hasLb) {
      conOk = isConcaveOrBetter(sum.curvature);
      if (!conOk) {
        conReason =
          sum.reason ?? `lower-bounded constraint (g(x) >= lb) has curvature '${sum.curvature}' (requires Concave)`;
      }
    }

    const conRange = findConstraintSourceRange(con.name, model);
    constraintEntries.push({
      target: con.name,
      kind: "constraint",
      dcpCurvature: sum.curvature,
      certifiedCurvature: sum.curvature,
      isConvexForProblem: conOk,
      gershgorinEigenBounds:
        sum.gershgorinMinEig !== undefined && sum.gershgorinMaxEig !== undefined
          ? [sum.gershgorinMinEig, sum.gershgorinMaxEig]
          : undefined,
      choleskyPsd: sum.choleskyPsd,
      choleskyNsd: sum.choleskyNsd,
      reason: conReason,
      range: conRange,
    });

    if (!conOk) {
      diagnostics.push({
        code: AmplErrorCode.NONCONVEX_OBJECTIVE_OR_CONSTRAINT.code,
        rule: AmplErrorCode.NONCONVEX_OBJECTIVE_OR_CONSTRAINT.rule,
        severity: AmplErrorCode.NONCONVEX_OBJECTIVE_OR_CONSTRAINT.severity,
        message: AmplErrorCode.NONCONVEX_OBJECTIVE_OR_CONSTRAINT.message(con.name, conReason!),
        range: conRange,
      });
    }
  }

  const isContinuousRelaxationConvex = objOk && constraintEntries.every((c) => c.isConvexForProblem);
  const isGloballyConvex = isContinuousRelaxationConvex && !hasIntegerVars;

  return {
    isGloballyConvex,
    isContinuousRelaxationConvex,
    hasIntegerVars,
    objective: objectiveEntry,
    constraints: constraintEntries,
    diagnostics,
  };
}

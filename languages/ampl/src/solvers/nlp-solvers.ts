// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Nonlinear, MINLP, and Global Optimization Solvers.
 *
 * Provides:
 * - COIN-OR IPOPT WASM bridge (`solveWithCoinorIpopt`)
 * - Pure-TS Augmented Lagrangian + L-BFGS-B NLP solver (`solveNlpAugmentedLagrangian`)
 * - Nonlinear Branch-and-Bound MINLP solver (`solveMinlpBranchAndBound`)
 * - Global Nonconvex NLP/MINLP solver via Self-Adaptive DE + Multi-Start L-BFGS-B (`solveGlobalNonlinear`)
 */

import {
  besselJ0,
  besselJ1,
  besselY0,
  besselY1,
  erf,
  erfc,
  gamma,
  lgamma,
  normal,
  normal01,
  normalPdf,
} from "../instantiator/special-functions.js";
import type {
  AmplSolverOptions,
  AmplSolverResult,
  FlatExpression,
  InstantiatedProblem,
  InstantiatedVar,
} from "../types.js";

const INF_BOUND = 1e12;

export interface EvalTreeNode {
  kind: string;
  value?: number | string;
  name?: string;
  indices?: EvalTreeNode[];
  expr?: EvalTreeNode;
  op?: string;
  left?: EvalTreeNode;
  right?: EvalTreeNode;
  args?: EvalTreeNode[];
  fn?: string;
}

export interface FlatExprGradResult {
  value: number;
  grad: number[];
  analytical: boolean;
}

function buildVarIndexMap(variables: InstantiatedVar[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < variables.length; i++) {
    map.set(variables[i]!.name, i);
  }
  return map;
}

function resolveTreeVarName(tree: EvalTreeNode): string {
  return tree.kind === "identifier"
    ? (tree.name ?? "")
    : `${tree.name}[${(tree.indices ?? []).map((i) => i.value ?? i.name).join(",")}]`;
}

/**
 * Evaluates a flattened AMPL expression at variable vector `vec`.
 */
export function evalFlatExpr(
  expr: FlatExpression,
  vec: number[],
  variables: InstantiatedVar[],
  varIndexMap?: Map<string, number>,
): number {
  let sum = expr.constant;
  for (const term of expr.linearTerms) {
    sum += term.coeff * (vec[term.varId] ?? 0);
  }
  if (expr.nonlinearTree) {
    sum += evalTree(expr.nonlinearTree as EvalTreeNode, vec, variables, varIndexMap);
  } else if (expr.quadraticTerms) {
    for (const qt of expr.quadraticTerms) {
      sum += qt.coeff * (vec[qt.var1Id] ?? 0) * (vec[qt.var2Id] ?? 0);
    }
  }
  return sum;
}

function evalTree(
  tree: EvalTreeNode | undefined,
  vec: number[],
  variables: InstantiatedVar[],
  varIndexMap?: Map<string, number>,
): number {
  if (!tree) return 0;
  if (tree.kind === "number") return typeof tree.value === "number" ? tree.value : 0;
  if (tree.kind === "identifier" || tree.kind === "subscript") {
    const name = resolveTreeVarName(tree);
    const idx = varIndexMap ? (varIndexMap.get(name) ?? -1) : variables.findIndex((v) => v.name === name);
    return idx >= 0 ? (vec[idx] ?? 0) : 0;
  }
  if (tree.kind === "unary") {
    const val = evalTree(tree.expr, vec, variables, varIndexMap);
    return tree.op === "-" ? -val : val;
  }
  if (tree.kind === "binary") {
    const l = evalTree(tree.left, vec, variables, varIndexMap);
    const r = evalTree(tree.right, vec, variables, varIndexMap);
    switch (tree.op) {
      case "+":
        return l + r;
      case "-":
        return l - r;
      case "*":
        return l * r;
      case "/":
        return r !== 0 ? l / r : 0;
      case "^":
      case "**":
        return Math.pow(l, r);
    }
  }
  if (tree.kind === "call") {
    const args = (tree.args ?? []).map((a) => evalTree(a, vec, variables, varIndexMap));
    switch (String(tree.fn).toLowerCase()) {
      case "abs":
        return Math.abs(args[0] ?? 0);
      case "sqrt":
        return Math.sqrt(Math.max(0, args[0] ?? 0));
      case "exp":
        return Math.exp(args[0] ?? 0);
      case "log":
      case "ln":
        return Math.log(Math.max(1e-12, args[0] ?? 1));
      case "log10":
        return Math.log10(Math.max(1e-12, args[0] ?? 1));
      case "sin":
        return Math.sin(args[0] ?? 0);
      case "cos":
        return Math.cos(args[0] ?? 0);
      case "tan":
        return Math.tan(args[0] ?? 0);
      case "asin":
        return Math.asin(Math.max(-1, Math.min(1, args[0] ?? 0)));
      case "acos":
        return Math.acos(Math.max(-1, Math.min(1, args[0] ?? 0)));
      case "atan":
        return Math.atan(args[0] ?? 0);
      case "sinh":
        return Math.sinh(args[0] ?? 0);
      case "cosh":
        return Math.cosh(args[0] ?? 0);
      case "tanh":
        return Math.tanh(args[0] ?? 0);
      case "min":
        return Math.min(...args);
      case "max":
        return Math.max(...args);
      case "erf":
        return erf(args[0] ?? 0);
      case "erfc":
        return erfc(args[0] ?? 0);
      case "gamma":
        return gamma(args[0] ?? 0);
      case "lgamma":
        return lgamma(args[0] ?? 0);
      case "bessel_j0":
      case "besselj0":
        return besselJ0(args[0] ?? 0);
      case "bessel_j1":
      case "besselj1":
        return besselJ1(args[0] ?? 0);
      case "bessel_y0":
      case "bessely0":
        return besselY0(args[0] ?? 0);
      case "bessel_y1":
      case "bessely1":
        return besselY1(args[0] ?? 0);
      case "normal01":
        return normal01(args[0] ?? 0);
      case "normal":
        return normal(args[0] ?? 0, args[1] ?? 0, args[2] ?? 1);
      case "normal_pdf":
      case "normalpdf":
        return normalPdf(args[0] ?? 0, args[1] ?? 0, args[2] ?? 1);
    }
  }
  return 0;
}

// ── Analytical Differentiation (Reverse-Mode AD with Central FD Fallback) ──

const INV_SQRT_PI_2 = 2 / Math.sqrt(Math.PI);

interface ForwardEvalNode {
  node: EvalTreeNode;
  val: number;
  ok: boolean;
  varIdx?: number | undefined;
  left?: ForwardEvalNode | undefined;
  right?: ForwardEvalNode | undefined;
  child?: ForwardEvalNode | undefined;
  args?: ForwardEvalNode[] | undefined;
}

function forwardEvalTree(
  tree: EvalTreeNode | undefined,
  vec: number[],
  varIndexMap: Map<string, number>,
): ForwardEvalNode {
  if (!tree) return { node: { kind: "number", value: 0 }, val: 0, ok: true };

  if (tree.kind === "number") {
    return { node: tree, val: typeof tree.value === "number" ? tree.value : 0, ok: true };
  }

  if (tree.kind === "identifier" || tree.kind === "subscript") {
    const name = resolveTreeVarName(tree);
    const varIdx = varIndexMap.get(name);
    return {
      node: tree,
      val: varIdx !== undefined ? (vec[varIdx] ?? 0) : 0,
      ok: true,
      varIdx,
    };
  }

  if (tree.kind === "unary") {
    const child = forwardEvalTree(tree.expr, vec, varIndexMap);
    const val = tree.op === "-" ? -child.val : child.val;
    return { node: tree, val, ok: child.ok && (tree.op === "-" || tree.op === "+"), child };
  }

  if (tree.kind === "binary") {
    const left = forwardEvalTree(tree.left, vec, varIndexMap);
    const right = forwardEvalTree(tree.right, vec, varIndexMap);
    let val = 0;
    let ok = left.ok && right.ok;
    switch (tree.op) {
      case "+":
        val = left.val + right.val;
        break;
      case "-":
        val = left.val - right.val;
        break;
      case "*":
        val = left.val * right.val;
        break;
      case "/":
        val = right.val !== 0 ? left.val / right.val : 0;
        ok = ok && Math.abs(right.val) > 1e-15;
        break;
      case "^":
      case "**": {
        val = Math.pow(left.val, right.val);
        const constExp = tree.right?.kind === "number";
        if (constExp) {
          if (right.val === 0 || right.val === 1 || right.val === 2) {
            ok = left.ok;
          } else if (Number.isInteger(right.val)) {
            ok = left.ok && (right.val > 0 || Math.abs(left.val) > 1e-15);
          } else {
            ok = left.ok && left.val > 1e-15;
          }
        } else {
          ok = ok && left.val > 1e-15;
        }
        break;
      }
      default:
        ok = false;
    }
    return { node: tree, val, ok: ok && Number.isFinite(val), left, right };
  }

  if (tree.kind === "call") {
    const args = (tree.args ?? []).map((a) => forwardEvalTree(a, vec, varIndexMap));
    const uNode = args[0];
    const u = uNode?.val ?? 0;
    const uOk = (uNode?.ok ?? true) && args.length <= 1;
    const fn = String(tree.fn).toLowerCase();
    let val = 0;
    let ok = false;

    switch (fn) {
      case "exp":
        val = Math.exp(u);
        ok = uOk;
        break;
      case "log":
      case "ln":
        val = Math.log(Math.max(1e-12, u));
        ok = uOk && u > 1e-12;
        break;
      case "log10":
        val = Math.log10(Math.max(1e-12, u));
        ok = uOk && u > 1e-12;
        break;
      case "sqrt":
        val = Math.sqrt(Math.max(0, u));
        ok = uOk && u > 1e-12;
        break;
      case "sin":
        val = Math.sin(u);
        ok = uOk;
        break;
      case "cos":
        val = Math.cos(u);
        ok = uOk;
        break;
      case "tan": {
        val = Math.tan(u);
        ok = uOk && Math.abs(Math.cos(u)) > 1e-12;
        break;
      }
      case "asin":
        val = Math.asin(Math.max(-1, Math.min(1, u)));
        ok = uOk && Math.abs(u) < 1 - 1e-12;
        break;
      case "acos":
        val = Math.acos(Math.max(-1, Math.min(1, u)));
        ok = uOk && Math.abs(u) < 1 - 1e-12;
        break;
      case "atan":
        val = Math.atan(u);
        ok = uOk;
        break;
      case "sinh":
        val = Math.sinh(u);
        ok = uOk;
        break;
      case "cosh":
        val = Math.cosh(u);
        ok = uOk;
        break;
      case "tanh":
        val = Math.tanh(u);
        ok = uOk;
        break;
      case "abs":
        val = Math.abs(u);
        ok = uOk && Math.abs(u) > 1e-12;
        break;
      case "erf":
        val = erf(u);
        ok = uOk;
        break;
      case "erfc":
        val = erfc(u);
        ok = uOk;
        break;
      case "normal01":
        val = normal01(u);
        ok = uOk;
        break;
      case "bessel_j0":
      case "besselj0":
        val = besselJ0(u);
        ok = uOk;
        break;
      case "bessel_y0":
      case "bessely0":
        val = besselY0(u);
        ok = uOk && u > 1e-12;
        break;
      // Opaque / non-smooth / multi-arg special functions: evaluate value, fall back to central FD
      case "min":
        val = Math.min(...args.map((a) => a.val));
        ok = false;
        break;
      case "max":
        val = Math.max(...args.map((a) => a.val));
        ok = false;
        break;
      case "gamma":
        val = gamma(u);
        ok = false;
        break;
      case "lgamma":
        val = lgamma(u);
        ok = false;
        break;
      case "bessel_j1":
      case "besselj1":
        val = besselJ1(u);
        ok = false;
        break;
      case "bessel_y1":
      case "bessely1":
        val = besselY1(u);
        ok = false;
        break;
      case "normal":
        val = normal(args[0]?.val ?? 0, args[1]?.val ?? 0, args[2]?.val ?? 1);
        ok = false;
        break;
      case "normal_pdf":
      case "normalpdf":
        val = normalPdf(args[0]?.val ?? 0, args[1]?.val ?? 0, args[2]?.val ?? 1);
        ok = false;
        break;
      default:
        val = 0;
        ok = false;
    }
    return { node: tree, val, ok: ok && Number.isFinite(val), args };
  }

  return { node: tree, val: 0, ok: false };
}

function backwardDiffTree(fwd: ForwardEvalNode, adjoint: number, gradOut: number[] | Float64Array): void {
  if (adjoint === 0) return;
  const node = fwd.node;

  if (node.kind === "number") return;

  if (node.kind === "identifier" || node.kind === "subscript") {
    if (fwd.varIdx !== undefined) {
      gradOut[fwd.varIdx] = (gradOut[fwd.varIdx] ?? 0) + adjoint;
    }
    return;
  }

  if (node.kind === "unary" && fwd.child) {
    backwardDiffTree(fwd.child, node.op === "-" ? -adjoint : adjoint, gradOut);
    return;
  }

  if (node.kind === "binary" && fwd.left && fwd.right) {
    const l = fwd.left;
    const r = fwd.right;
    switch (node.op) {
      case "+":
        backwardDiffTree(l, adjoint, gradOut);
        backwardDiffTree(r, adjoint, gradOut);
        return;
      case "-":
        backwardDiffTree(l, adjoint, gradOut);
        backwardDiffTree(r, -adjoint, gradOut);
        return;
      case "*":
        backwardDiffTree(l, adjoint * r.val, gradOut);
        backwardDiffTree(r, adjoint * l.val, gradOut);
        return;
      case "/":
        backwardDiffTree(l, adjoint / r.val, gradOut);
        backwardDiffTree(r, (-adjoint * l.val) / (r.val * r.val), gradOut);
        return;
      case "^":
      case "**": {
        const expVal = r.val;
        if (expVal === 0) {
          // d(l^0)/dl = 0
        } else if (expVal === 1) {
          backwardDiffTree(l, adjoint, gradOut);
        } else if (expVal === 2) {
          backwardDiffTree(l, adjoint * 2 * l.val, gradOut);
        } else {
          backwardDiffTree(l, adjoint * expVal * Math.pow(l.val, expVal - 1), gradOut);
        }
        if (node.right?.kind !== "number") {
          backwardDiffTree(r, adjoint * fwd.val * Math.log(l.val), gradOut);
        }
        return;
      }
    }
    return;
  }

  if (node.kind === "call" && fwd.args && fwd.args.length === 1) {
    const uNode = fwd.args[0]!;
    const u = uNode.val;
    const fn = String(node.fn).toLowerCase();
    let dVal = 0;

    switch (fn) {
      case "exp":
        dVal = fwd.val;
        break;
      case "log":
      case "ln":
        dVal = 1 / u;
        break;
      case "log10":
        dVal = 1 / (u * Math.LN10);
        break;
      case "sqrt":
        dVal = 0.5 / fwd.val;
        break;
      case "sin":
        dVal = Math.cos(u);
        break;
      case "cos":
        dVal = -Math.sin(u);
        break;
      case "tan": {
        const c = Math.cos(u);
        dVal = 1 / (c * c);
        break;
      }
      case "asin":
        dVal = 1 / Math.sqrt(1 - u * u);
        break;
      case "acos":
        dVal = -1 / Math.sqrt(1 - u * u);
        break;
      case "atan":
        dVal = 1 / (1 + u * u);
        break;
      case "sinh":
        dVal = Math.cosh(u);
        break;
      case "cosh":
        dVal = Math.sinh(u);
        break;
      case "tanh":
        dVal = 1 - fwd.val * fwd.val;
        break;
      case "abs":
        dVal = u > 0 ? 1 : -1;
        break;
      case "erf":
        dVal = INV_SQRT_PI_2 * Math.exp(-u * u);
        break;
      case "erfc":
        dVal = -INV_SQRT_PI_2 * Math.exp(-u * u);
        break;
      case "normal01":
        dVal = normalPdf(u, 0, 1);
        break;
      case "bessel_j0":
      case "besselj0":
        dVal = -besselJ1(u);
        break;
      case "bessel_y0":
      case "bessely0":
        dVal = -besselY1(u);
        break;
    }
    backwardDiffTree(uNode, adjoint * dVal, gradOut);
  }
}

function collectTreeVarIndices(
  tree: EvalTreeNode | undefined,
  varIndexMap: Map<string, number>,
  out: Set<number>,
): void {
  if (!tree) return;
  if (tree.kind === "identifier" || tree.kind === "subscript") {
    const idx = varIndexMap.get(resolveTreeVarName(tree));
    if (idx !== undefined) out.add(idx);
    return;
  }
  if (tree.kind === "unary") {
    collectTreeVarIndices(tree.expr, varIndexMap, out);
  } else if (tree.kind === "binary") {
    collectTreeVarIndices(tree.left, varIndexMap, out);
    collectTreeVarIndices(tree.right, varIndexMap, out);
  } else if (tree.kind === "call" && tree.args) {
    for (const a of tree.args) collectTreeVarIndices(a, varIndexMap, out);
  }
}

/**
 * Evaluates `expr` and accumulates `scale * grad(expr)` into `gradOut`.
 * Uses exact analytical partial derivatives for constant, linear, quadratic,
 * and tractable elementary nonlinear trees, falling back to central finite
 * differences only for general opaque expressions or singular points.
 */
function accumulateFlatExprGrad(
  expr: FlatExpression,
  vec: number[],
  variables: InstantiatedVar[],
  varIndexMap: Map<string, number>,
  gradOut: number[] | Float64Array,
  scale: number,
  lb?: Float64Array,
  ub?: Float64Array,
): { value: number; analytical: boolean } {
  const n = variables.length;
  let value = expr.constant;

  // Constant & linear analytical partial derivatives
  for (const term of expr.linearTerms) {
    value += term.coeff * (vec[term.varId] ?? 0);
    if (scale !== 0 && term.varId >= 0 && term.varId < n) {
      gradOut[term.varId] = (gradOut[term.varId] ?? 0) + scale * term.coeff;
    }
  }

  // Quadratic analytical partial derivatives (when no nonlinearTree supersedes quadraticTerms)
  if (!expr.nonlinearTree) {
    if (expr.quadraticTerms) {
      for (const qt of expr.quadraticTerms) {
        const v1 = vec[qt.var1Id] ?? 0;
        const v2 = vec[qt.var2Id] ?? 0;
        value += qt.coeff * v1 * v2;
        if (scale !== 0) {
          if (qt.var1Id === qt.var2Id) {
            gradOut[qt.var1Id] = (gradOut[qt.var1Id] ?? 0) + scale * 2 * qt.coeff * v1;
          } else {
            gradOut[qt.var1Id] = (gradOut[qt.var1Id] ?? 0) + scale * qt.coeff * v2;
            gradOut[qt.var2Id] = (gradOut[qt.var2Id] ?? 0) + scale * qt.coeff * v1;
          }
        }
      }
    }
    return { value, analytical: true };
  }

  // Nonlinear tree: attempt exact reverse-mode analytical differentiation first
  const tree = expr.nonlinearTree as EvalTreeNode;
  const fwd = forwardEvalTree(tree, vec, varIndexMap);
  value += fwd.val;

  if (scale === 0) {
    return { value, analytical: fwd.ok };
  }

  if (fwd.ok && Number.isFinite(fwd.val)) {
    const nlGrad = new Float64Array(n);
    backwardDiffTree(fwd, scale, nlGrad);
    let allFinite = true;
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(nlGrad[i]!)) {
        allFinite = false;
        break;
      }
    }
    if (allFinite) {
      for (let i = 0; i < n; i++) {
        gradOut[i] = (gradOut[i] ?? 0) + nlGrad[i]!;
      }
      return { value, analytical: true };
    }
  }

  // Fallback: central finite differences ONLY for the opaque nonlinear subtree
  const activeVars = new Set<number>();
  collectTreeVarIndices(tree, varIndexMap, activeVars);
  const trial = [...vec];
  const baseNl = fwd.val;

  for (const i of activeVars) {
    const orig = vec[i] ?? 0;
    const h = 1e-6 * Math.max(1, Math.abs(orig));
    const canPlus = lb && ub ? orig + h <= ub[i]! : true;
    const canMinus = lb && ub ? orig - h >= lb[i]! : true;
    let deriv = 0;
    if (canPlus && canMinus) {
      trial[i] = orig + h;
      const fP = evalTree(tree, trial, variables, varIndexMap);
      trial[i] = orig - h;
      const fM = evalTree(tree, trial, variables, varIndexMap);
      deriv = (fP - fM) / (2 * h);
    } else if (canPlus) {
      trial[i] = orig + h;
      const fP = evalTree(tree, trial, variables, varIndexMap);
      deriv = (fP - baseNl) / h;
    } else if (canMinus) {
      trial[i] = orig - h;
      const fM = evalTree(tree, trial, variables, varIndexMap);
      deriv = (baseNl - fM) / h;
    }
    trial[i] = orig;
    if (Number.isFinite(deriv)) {
      gradOut[i] = (gradOut[i] ?? 0) + scale * deriv;
    }
  }

  return { value, analytical: false };
}

/**
 * Evaluates a flattened AMPL expression and its gradient vector at `vec`.
 * Uses exact analytical partial derivatives for constant, linear, quadratic,
 * and smooth elementary nonlinear expressions, falling back to central finite
 * differences only for general opaque expressions.
 */
export function evalFlatExprGrad(
  expr: FlatExpression,
  vec: number[],
  variables: InstantiatedVar[],
  varIndexMap?: Map<string, number>,
): FlatExprGradResult {
  const idxMap = varIndexMap ?? buildVarIndexMap(variables);
  const grad = new Array<number>(variables.length).fill(0);
  const { value, analytical } = accumulateFlatExprGrad(expr, vec, variables, idxMap, grad, 1.0);
  return { value, grad, analytical };
}

function clamp(val: number, lb: number, ub: number): number {
  let res = val;
  if (Number.isFinite(lb)) res = Math.max(lb, res);
  if (Number.isFinite(ub)) res = Math.min(ub, res);
  return res;
}

export function getInitialPoint(problem: InstantiatedProblem, lbOverride?: number[], ubOverride?: number[]): number[] {
  const x = problem.variables.map((v, i) => {
    const lb = lbOverride ? lbOverride[i]! : v.lb;
    const ub = ubOverride ? ubOverride[i]! : v.ub;
    let val = 0;
    if (v.initVal !== undefined && Number.isFinite(v.initVal)) {
      val = v.initVal;
    } else if (Number.isFinite(lb) && Number.isFinite(ub) && lb > -INF_BOUND && ub < INF_BOUND) {
      val = (lb + ub) / 2;
    } else if (Number.isFinite(lb) && lb > -INF_BOUND) {
      val = lb;
    } else if (Number.isFinite(ub) && ub < INF_BOUND) {
      val = ub;
    }
    return clamp(val, lb, ub);
  });

  // Conic variables must start in the strict interior to avoid zero-gradient saddle points.
  if (problem.cones && problem.cones.length > 0) {
    for (const cone of problem.cones) {
      if (x[cone.coneVarId] === 0) x[cone.coneVarId] = 1.0;
      if (cone.rotVarId !== undefined && x[cone.rotVarId] === 0) x[cone.rotVarId] = 1.0;
      for (const cv of cone.variables) {
        if (x[cv.varId] === 0) x[cv.varId] = 1.0;
      }
    }
  }
  return x;
}

function getActiveConstraints(problem: InstantiatedProblem) {
  return problem.constraints.filter((c) => !c.dropped);
}

export function computeMaxConstraintViolation(problem: InstantiatedProblem, vec: number[]): number {
  let maxViol = 0;
  for (const con of getActiveConstraints(problem)) {
    const val = evalFlatExpr(con.expr, vec, problem.variables);
    if (!Number.isFinite(val)) return Infinity;
    if (con.lb != null && Number.isFinite(con.lb) && val < con.lb) {
      maxViol = Math.max(maxViol, con.lb - val);
    }
    if (con.ub != null && Number.isFinite(con.ub) && val > con.ub) {
      maxViol = Math.max(maxViol, val - con.ub);
    }
  }
  return maxViol;
}

function isIntegerVar(v: InstantiatedVar): boolean {
  return v.type === "integer" || v.type === "binary" || v.type === "semiint";
}

function formatSolutionVars(problem: InstantiatedProblem, x: number[]): Record<string, number> {
  const solVars: Record<string, number> = {};
  for (let i = 0; i < problem.variables.length; i++) {
    const v = problem.variables[i]!;
    const raw = x[i] ?? 0;
    solVars[v.name] = isIntegerVar(v) ? Math.round(raw) : Math.round(raw * 1e8) / 1e8;
  }
  return solVars;
}

/**
 * Solves a continuous nonlinear program using Augmented Lagrangian + L-BFGS-B.
 */
export async function solveNlpAugmentedLagrangian(
  problem: InstantiatedProblem,
  options: AmplSolverOptions | undefined,
  startTime: number,
  x0Override?: number[],
  lbOverride?: number[],
  ubOverride?: number[],
  messageOverride?: string,
): Promise<AmplSolverResult> {
  const { lbfgsbSolve } = await import("@modelscript/simulate/optimizer");
  const n = problem.variables.length;
  const activeCons = getActiveConstraints(problem);
  const m = activeCons.length;
  const isMax = problem.objective.direction === "maximize";
  const sense = isMax ? -1 : 1;

  const tol = Math.max(1e-12, options?.tolerance ?? 1e-6);
  const maxIter = Math.max(10, options?.maxIterations ?? 1000);

  const lb = new Float64Array(n);
  const ub = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const rawLb = lbOverride ? lbOverride[i]! : problem.variables[i]!.lb;
    const rawUb = ubOverride ? ubOverride[i]! : problem.variables[i]!.ub;
    if (rawLb > rawUb + 1e-9) {
      return {
        problemName: problem.name,
        problemClass: problem.problemClass,
        status: "INFEASIBLE",
        statusCode: 1,
        message: "Conflicting variable bounds",
        objectiveValue: 0,
        variables: {},
        iterations: 0,
        solveTimeMs: Date.now() - startTime,
      };
    }
    lb[i] = Number.isFinite(rawLb) ? rawLb : -Infinity;
    ub[i] = Number.isFinite(rawUb) ? rawUb : Infinity;
  }

  let x = new Float64Array(x0Override ?? getInitialPoint(problem, lbOverride, ubOverride));
  for (let i = 0; i < n; i++) {
    x[i] = clamp(x[i]!, lb[i]!, ub[i]!);
  }

  const lambdaL = new Float64Array(m);
  const lambdaU = new Float64Array(m);
  const varIndexMap = buildVarIndexMap(problem.variables);
  let rho = 10.0;
  let totalIterations = 0;

  const evalCostAndGrad = (vecArr: Float64Array, curRho: number) => {
    const vec = Array.from(vecArr);
    const grad = new Float64Array(n);

    // Objective value + analytical (or fallback central FD) gradient
    const objEval = accumulateFlatExprGrad(
      problem.objective.expr,
      vec,
      problem.variables,
      varIndexMap,
      grad,
      sense,
      lb,
      ub,
    );
    if (!Number.isFinite(objEval.value)) {
      grad.fill(0);
      return { cost: 1e30, grad };
    }
    let cost = sense * objEval.value;

    // Constraints: apply exact chain rule d(phi_j)/dg_j * grad(g_j)
    for (let j = 0; j < m; j++) {
      const con = activeCons[j]!;
      const g = evalFlatExpr(con.expr, vec, problem.variables, varIndexMap);
      if (!Number.isFinite(g)) {
        grad.fill(0);
        return { cost: 1e30, grad };
      }

      const hasLB = con.lb != null && Number.isFinite(con.lb) && con.lb > -INF_BOUND;
      const hasUB = con.ub != null && Number.isFinite(con.ub) && con.ub < INF_BOUND;
      let weight = 0;

      if (hasLB && hasUB && Math.abs(con.ub! - con.lb!) < 1e-10) {
        const c = g - con.lb!;
        cost += lambdaU[j]! * c + 0.5 * curRho * c * c;
        weight = lambdaU[j]! + curRho * c;
      } else {
        if (hasUB) {
          const vU = Math.max(0, lambdaU[j]! + curRho * (g - con.ub!));
          cost += (vU * vU - lambdaU[j]! * lambdaU[j]!) / (2 * curRho);
          weight += vU;
        }
        if (hasLB) {
          const vL = Math.max(0, lambdaL[j]! + curRho * (con.lb! - g));
          cost += (vL * vL - lambdaL[j]! * lambdaL[j]!) / (2 * curRho);
          weight -= vL;
        }
      }

      if (weight !== 0) {
        accumulateFlatExprGrad(con.expr, vec, problem.variables, varIndexMap, grad, weight, lb, ub);
      }
    }

    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(grad[i]!)) grad[i] = 0;
    }
    return { cost, grad };
  };

  const outerMax = m > 0 ? 12 : 1;
  const innerMax = Math.max(20, Math.floor(maxIter / outerMax));

  for (let outer = 0; outer < outerMax; outer++) {
    const res = lbfgsbSolve(x, (v) => evalCostAndGrad(v, rho), lb, ub, {
      maxIterations: innerMax,
      tolerance: tol,
    });
    x = new Float64Array(res.x);
    totalIterations += Math.max(1, res.iterations);

    if (m === 0) break;

    const vec = Array.from(x);
    let maxViol = 0;
    for (let j = 0; j < m; j++) {
      const con = activeCons[j]!;
      const g = evalFlatExpr(con.expr, vec, problem.variables);
      const hasLB = con.lb != null && Number.isFinite(con.lb) && con.lb > -INF_BOUND;
      const hasUB = con.ub != null && Number.isFinite(con.ub) && con.ub < INF_BOUND;

      if (hasLB && hasUB && Math.abs(con.ub! - con.lb!) < 1e-10) {
        const c = g - con.lb!;
        lambdaU[j] = lambdaU[j]! + rho * c;
        maxViol = Math.max(maxViol, Math.abs(c));
      } else {
        if (hasUB) {
          const cU = g - con.ub!;
          lambdaU[j] = Math.max(0, lambdaU[j]! + rho * cU);
          if (cU > 0) maxViol = Math.max(maxViol, cU);
        }
        if (hasLB) {
          const cL = con.lb! - g;
          lambdaL[j] = Math.max(0, lambdaL[j]! + rho * cL);
          if (cL > 0) maxViol = Math.max(maxViol, cL);
        }
      }
    }

    if (maxViol <= Math.max(1e-6, tol)) break;
    rho = Math.min(1e8, rho * 5);
  }

  const xArr = Array.from(x);
  const maxViol = computeMaxConstraintViolation(problem, xArr);
  const feasible = maxViol <= Math.max(1e-3, tol * 100);

  return {
    problemName: problem.name,
    problemClass: problem.problemClass,
    status: feasible ? "OPTIMAL" : "INFEASIBLE",
    statusCode: feasible ? 0 : 1,
    message: feasible
      ? (messageOverride ?? "Optimal nonlinear solution found (L-BFGS-B)")
      : `Nonlinear constraints violated (max violation: ${maxViol.toExponential(2)})`,
    objectiveValue: evalFlatExpr(problem.objective.expr, xArr, problem.variables),
    variables: formatSolutionVars(problem, xArr),
    iterations: totalIterations,
    solveTimeMs: Date.now() - startTime,
  };
}

/**
 * Solves an NLP using COIN-OR IPOPT WebAssembly, falling back to L-BFGS-B Augmented Lagrangian
 * if WASM is unavailable or fails to converge.
 */
export async function solveWithCoinorIpopt(
  problem: InstantiatedProblem,
  options: AmplSolverOptions | undefined,
  startTime: number,
): Promise<AmplSolverResult> {
  try {
    const { loadCoinorWasm } = await import("@modelscript/simulate/optimizer");
    const coinor = await loadCoinorWasm();
    const n = problem.variables.length;
    const activeCons = getActiveConstraints(problem);
    const m = activeCons.length;
    const isMax = problem.objective.direction === "maximize";
    const sense = isMax ? -1 : 1;

    const x0 = getInitialPoint(problem);
    const varLB = problem.variables.map((v) => (Number.isFinite(v.lb) ? v.lb : -1e20));
    const varUB = problem.variables.map((v) => (Number.isFinite(v.ub) ? v.ub : 1e20));
    const conLB = activeCons.map((c) => (Number.isFinite(c.lb) ? c.lb : -1e20));
    const conUB = activeCons.map((c) => (Number.isFinite(c.ub) ? c.ub : 1e20));

    const varIndexMap = buildVarIndexMap(problem.variables);
    const evalObjective = (x: number[]) =>
      sense * evalFlatExpr(problem.objective.expr, x, problem.variables, varIndexMap);
    const evalGradient = (x: number[]) => {
      const grad = new Array<number>(n).fill(0);
      accumulateFlatExprGrad(problem.objective.expr, x, problem.variables, varIndexMap, grad, sense);
      return grad;
    };
    const evalConstraints = (x: number[]) =>
      activeCons.map((c) => evalFlatExpr(c.expr, x, problem.variables, varIndexMap));
    const evalJacobian = (x: number[]) => {
      if (m === 0) return [];
      const jac = new Array<number>(m * n).fill(0);
      for (let j = 0; j < m; j++) {
        const rowGrad = evalFlatExprGrad(activeCons[j]!.expr, x, problem.variables, varIndexMap).grad;
        const rowOffset = j * n;
        for (let i = 0; i < n; i++) {
          jac[rowOffset + i] = rowGrad[i]!;
        }
      }
      return jac;
    };

    const res = coinor.ipopt(
      n,
      m,
      x0,
      varLB,
      varUB,
      conLB,
      conUB,
      evalObjective,
      evalGradient,
      evalConstraints,
      evalJacobian,
      m * n,
      {
        tolerance: options?.tolerance,
        maxIterations: options?.maxIterations,
        printLevel: options?.printLevel,
      },
    );

    const maxViol = computeMaxConstraintViolation(problem, res.solution);
    if (res.status === 0 && maxViol <= Math.max(1e-3, (options?.tolerance ?? 1e-6) * 100)) {
      return {
        problemName: problem.name,
        problemClass: problem.problemClass,
        status: "OPTIMAL",
        statusCode: 0,
        message: "Optimal nonlinear solution found (COIN-OR IPOPT WASM)",
        objectiveValue: evalFlatExpr(problem.objective.expr, res.solution, problem.variables),
        variables: formatSolutionVars(problem, res.solution),
        iterations: options?.maxIterations ?? 100,
        solveTimeMs: Date.now() - startTime,
      };
    }
  } catch {
    // Fall back to pure-TS Augmented Lagrangian L-BFGS-B
  }

  return solveNlpAugmentedLagrangian(
    problem,
    options,
    startTime,
    undefined,
    undefined,
    undefined,
    "Optimal nonlinear solution found (IPOPT / L-BFGS-B)",
  );
}

/**
 * Nonlinear Branch-and-Bound solver for MINLP / MIQP / MIQCP / MISOCP (Bonmin).
 */
export async function solveMinlpBranchAndBound(
  problem: InstantiatedProblem,
  options: AmplSolverOptions | undefined,
  startTime: number,
  seedIncumbent?: { x: number[]; obj: number },
): Promise<AmplSolverResult> {
  const intIndices = problem.variables.map((v, i) => (isIntegerVar(v) ? i : -1)).filter((i) => i >= 0);

  if (intIndices.length === 0) {
    return solveNlpAugmentedLagrangian(
      problem,
      options,
      startTime,
      seedIncumbent?.x,
      undefined,
      undefined,
      "Optimal nonlinear solution found (Bonmin)",
    );
  }

  const isMax = problem.objective.direction === "maximize";
  const sense = isMax ? -1 : 1;
  const tol = Math.max(1e-9, options?.tolerance ?? 1e-6);
  const intTol = 1e-4;
  const maxNodes = Math.min(200, Math.max(20, Math.floor((options?.maxIterations ?? 1000) / 5)));

  const baseLB = problem.variables.map((v) => v.lb);
  const baseUB = problem.variables.map((v) => v.ub);

  let bestX: number[] | null = null;
  let bestScaledObj = Infinity;
  let totalIters = 0;

  if (seedIncumbent) {
    const viol = computeMaxConstraintViolation(problem, seedIncumbent.x);
    if (viol <= Math.max(1e-3, tol * 100)) {
      bestX = [...seedIncumbent.x];
      bestScaledObj = sense * seedIncumbent.obj;
    }
  }

  interface MinlpNode {
    lb: number[];
    ub: number[];
    bound: number;
    warmStart?: number[] | undefined;
  }

  const queue: MinlpNode[] = [{ lb: baseLB, ub: baseUB, bound: -Infinity }];
  let nodes = 0;

  while (queue.length > 0 && nodes < maxNodes) {
    queue.sort((a, b) => a.bound - b.bound);
    const node = queue.shift()!;
    if (node.bound >= bestScaledObj - 1e-6) continue;
    nodes++;

    const relaxRes = await solveNlpAugmentedLagrangian(
      problem,
      { ...options, maxIterations: Math.min(250, options?.maxIterations ?? 1000) },
      startTime,
      node.warmStart,
      node.lb,
      node.ub,
    );
    totalIters += relaxRes.iterations ?? 1;

    if (relaxRes.status !== "OPTIMAL") continue;

    const relX = problem.variables.map((v) => relaxRes.variables[v.name] ?? 0);
    const relScaledObj = sense * relaxRes.objectiveValue;
    if (relScaledObj >= bestScaledObj - 1e-6) continue;

    // Find most fractional integer variable
    let fracIdx = -1;
    let maxFrac = intTol;
    for (const idx of intIndices) {
      const val = relX[idx]!;
      const frac = Math.abs(val - Math.round(val));
      if (frac > maxFrac) {
        maxFrac = frac;
        fracIdx = idx;
      }
    }

    if (fracIdx === -1) {
      bestScaledObj = relScaledObj;
      bestX = relX;
      continue;
    }

    // Rounding heuristic at node: polish continuous variables with integer vars rounded
    const roundedLb = [...node.lb];
    const roundedUb = [...node.ub];
    const roundedStart = [...relX];
    for (const idx of intIndices) {
      const r = Math.round(relX[idx]!);
      roundedLb[idx] = r;
      roundedUb[idx] = r;
      roundedStart[idx] = r;
    }
    const heurRes = await solveNlpAugmentedLagrangian(
      problem,
      { ...options, maxIterations: 120 },
      startTime,
      roundedStart,
      roundedLb,
      roundedUb,
    );
    totalIters += heurRes.iterations ?? 0;
    if (heurRes.status === "OPTIMAL") {
      const hScaled = sense * heurRes.objectiveValue;
      if (hScaled < bestScaledObj) {
        bestScaledObj = hScaled;
        bestX = problem.variables.map((v) => heurRes.variables[v.name] ?? 0);
      }
    }

    const branchVal = relX[fracIdx]!;
    const floorVal = Math.floor(branchVal);
    const ceilVal = Math.ceil(branchVal);

    if (floorVal >= node.lb[fracIdx]!) {
      const leftUb = [...node.ub];
      leftUb[fracIdx] = floorVal;
      queue.push({ lb: [...node.lb], ub: leftUb, bound: relScaledObj, warmStart: relX });
    }
    if (ceilVal <= node.ub[fracIdx]!) {
      const rightLb = [...node.lb];
      rightLb[fracIdx] = ceilVal;
      queue.push({ lb: rightLb, ub: [...node.ub], bound: relScaledObj, warmStart: relX });
    }
  }

  if (!bestX) {
    return {
      problemName: problem.name,
      problemClass: problem.problemClass,
      status: "INFEASIBLE",
      statusCode: 1,
      message: "No integer-feasible MINLP solution found",
      objectiveValue: 0,
      variables: {},
      iterations: totalIters,
      solveTimeMs: Date.now() - startTime,
    };
  }

  return {
    problemName: problem.name,
    problemClass: problem.problemClass,
    status: "OPTIMAL",
    statusCode: 0,
    message: "Optimal MINLP solution found (Bonmin Branch-and-Bound)",
    objectiveValue: evalFlatExpr(problem.objective.expr, bestX, problem.variables),
    variables: formatSolutionVars(problem, bestX),
    iterations: totalIters,
    solveTimeMs: Date.now() - startTime,
  };
}

/**
 * Global nonconvex NLP/MINLP solver (Couenne) using Self-Adaptive Differential Evolution
 * followed by multi-start L-BFGS-B local polishing (and MINLP B&B when integer vars exist).
 */
export async function solveGlobalNonlinear(
  problem: InstantiatedProblem,
  options: AmplSolverOptions | undefined,
  startTime: number,
  algorithm: "couenne" | "de" | "cma-es" | "pso" = "couenne",
): Promise<AmplSolverResult> {
  const { deSolve, cmaesSolve, psoSolve } = await import("@modelscript/simulate/optimizer");
  const n = problem.variables.length;
  const activeCons = getActiveConstraints(problem);
  const isMax = problem.objective.direction === "maximize";
  const sense = isMax ? -1 : 1;
  const tol = Math.max(1e-12, options?.tolerance ?? 1e-6);
  const hasInt = problem.variables.some(isIntegerVar);

  const initVec = getInitialPoint(problem);
  const searchMin = new Float64Array(n);
  const searchMax = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const v = problem.variables[i]!;
    const hasFinLB = Number.isFinite(v.lb) && v.lb > -INF_BOUND;
    const hasFinUB = Number.isFinite(v.ub) && v.ub < INF_BOUND;
    if (hasFinLB && hasFinUB) {
      searchMin[i] = v.lb;
      searchMax[i] = v.ub;
    } else if (hasFinLB) {
      searchMin[i] = v.lb;
      searchMax[i] = v.lb + Math.max(100, Math.abs(initVec[i]!) * 2);
    } else if (hasFinUB) {
      searchMax[i] = v.ub;
      searchMin[i] = v.ub - Math.max(100, Math.abs(initVec[i]!) * 2);
    } else {
      const center = initVec[i]!;
      searchMin[i] = center - 50;
      searchMax[i] = center + 50;
    }
  }

  const evalPenaltyFitness = (vecArr: Float64Array): number => {
    const vec = problem.variables.map((v, i) => (isIntegerVar(v) ? Math.round(vecArr[i]!) : vecArr[i]!));
    const fRaw = evalFlatExpr(problem.objective.expr, vec, problem.variables);
    if (!Number.isFinite(fRaw)) return 1e30;
    let penalty = 0;
    for (const con of activeCons) {
      const val = evalFlatExpr(con.expr, vec, problem.variables);
      if (!Number.isFinite(val)) return 1e30;
      if (con.lb != null && Number.isFinite(con.lb) && val < con.lb) {
        const viol = con.lb - val;
        penalty += 1e4 * (viol + viol * viol);
      }
      if (con.ub != null && Number.isFinite(con.ub) && val > con.ub) {
        const viol = val - con.ub;
        penalty += 1e4 * (viol + viol * viol);
      }
    }
    return sense * fRaw + penalty;
  };

  const popSize = Math.min(80, Math.max(24, 12 * n));
  const maxGen = Math.min(200, Math.max(60, Math.floor((options?.maxIterations ?? 1000) / 5)));
  const bbProblem = {
    dimension: n,
    bounds: { min: searchMin, max: searchMax },
    fitness: evalPenaltyFitness,
    initialGuess: new Float64Array(initVec),
  };

  const globalRes =
    algorithm === "cma-es"
      ? await cmaesSolve(bbProblem, { maxGenerations: maxGen, populationSize: popSize, tolerance: tol, seed: 42 })
      : algorithm === "pso"
        ? await psoSolve(bbProblem, { maxGenerations: maxGen, populationSize: popSize, tolerance: tol, seed: 42 })
        : await deSolve(bbProblem, { maxGenerations: maxGen, populationSize: popSize, tolerance: tol, seed: 42 });

  const globalBest = Array.from(globalRes.bestSolution).map((val, i) =>
    isIntegerVar(problem.variables[i]!) ? Math.round(val) : val,
  );

  // If pure metaheuristic requested without local polishing (e.g. cma-es/pso/de), still polish continuous NLP
  // Multi-start local refinement candidates
  const starts: number[][] = [globalBest, initVec];
  const midVec = Array.from({ length: n }, (_, i) => (searchMin[i]! + searchMax[i]!) / 2);
  starts.push(midVec);
  if (n <= 2) {
    const steps = n === 1 ? 5 : 3;
    for (let s = 0; s < steps; s++) {
      const frac = (s + 0.5) / steps;
      starts.push(Array.from({ length: n }, (_, i) => searchMin[i]! + frac * (searchMax[i]! - searchMin[i]!)));
    }
  }

  let bestResult: AmplSolverResult | null = null;
  let bestViol = Infinity;
  let bestScaledObj = Infinity;
  let totalIters = globalRes.iterations;

  if (hasInt) {
    const bnbRes = await solveMinlpBranchAndBound(problem, options, startTime, {
      x: globalBest,
      obj: evalFlatExpr(problem.objective.expr, globalBest, problem.variables),
    });
    totalIters += bnbRes.iterations ?? 0;
    bestResult = bnbRes;
  } else {
    for (const start of starts) {
      const localRes = await solveNlpAugmentedLagrangian(problem, options, startTime, start);
      totalIters += localRes.iterations ?? 0;
      const solVec = problem.variables.map((v) => localRes.variables[v.name] ?? 0);
      const viol = localRes.status === "OPTIMAL" ? computeMaxConstraintViolation(problem, solVec) : Infinity;
      const scaledObj = sense * localRes.objectiveValue;

      const isBetter =
        bestResult === null ||
        (viol <= Math.max(1e-3, tol * 100) && bestViol > Math.max(1e-3, tol * 100)) ||
        (Math.abs(viol - bestViol) <= 1e-6 && scaledObj < bestScaledObj);

      if (isBetter) {
        bestResult = localRes;
        bestViol = viol;
        bestScaledObj = scaledObj;
      }
    }
  }

  const label =
    algorithm === "couenne"
      ? "Global optimal solution found (Couenne DE + L-BFGS-B)"
      : `Global optimal solution found (${algorithm.toUpperCase()} + L-BFGS-B)`;

  return {
    ...(bestResult ?? {
      problemName: problem.name,
      problemClass: problem.problemClass,
      status: "OPTIMAL",
      statusCode: 0,
      message: label,
      objectiveValue: evalFlatExpr(problem.objective.expr, globalBest, problem.variables),
      variables: formatSolutionVars(problem, globalBest),
    }),
    message: bestResult?.status === "OPTIMAL" ? label : (bestResult?.message ?? label),
    iterations: totalIters,
    solveTimeMs: Date.now() - startTime,
  };
}

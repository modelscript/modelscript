// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Solver Bridge: Solves instantiated AMPL problems using WebAssembly COIN-OR solvers
 * (CLP, CBC, IPOPT, Couenne), external solver binaries, or pure-JS fallbacks, with full presolve/postsolve
 * and first-class AMPL suffix attribution (.val, .rc, .dual, .slack, .body, .status).
 */

import { presolveAmplProblem, unrollPostsolve, type PresolveResult } from "../presolve/ampl-presolver.js";
import type {
  AmplSolverOptions,
  AmplSolverResult,
  BasisStatus,
  ConstraintSuffixes,
  InstantiatedProblem,
  VariableSuffixes,
} from "../types.js";
import {
  evalFlatExpr,
  solveGlobalNonlinear,
  solveMinlpBranchAndBound,
  solveNlpAugmentedLagrangian,
  solveWithCoinorIpopt,
} from "./nlp-solvers.js";

export interface CscMatrix {
  values: number[];
  rowIndices: number[];
  colPointers: number[];
}

export interface LpProblemData {
  nVars: number;
  nConstraints: number;
  objCoeffs: number[];
  varLB: number[];
  varUB: number[];
  conLB: number[];
  conUB: number[];
  A: CscMatrix;
  isInteger?: boolean[] | undefined;
}

/**
 * Converts an instantiated linear / mixed-integer linear problem to CSC format.
 */
export function buildLpProblem(problem: InstantiatedProblem): LpProblemData {
  const nVars = problem.variables.length;
  const activeCons = problem.constraints.filter((c) => !c.dropped);
  const nConstraints = activeCons.length;

  const isMaximize = problem.objective.direction === "maximize";
  const objCoeffs: number[] = new Array(nVars).fill(0);
  for (const term of problem.objective.expr.linearTerms) {
    if (term.varId >= 0 && term.varId < nVars) {
      objCoeffs[term.varId] = (objCoeffs[term.varId] ?? 0) + (isMaximize ? -term.coeff : term.coeff);
    }
  }

  const varLB: number[] = problem.variables.map((v) => (Number.isFinite(v.lb) ? v.lb : -1e20));
  const varUB: number[] = problem.variables.map((v) => (Number.isFinite(v.ub) ? v.ub : 1e20));

  const conLB: number[] = activeCons.map((c) => (Number.isFinite(c.lb) ? c.lb - c.expr.constant : -1e20));
  const conUB: number[] = activeCons.map((c) => (Number.isFinite(c.ub) ? c.ub - c.expr.constant : 1e20));

  // Group and merge terms by variable (column) to build strict sorted CSC
  const colEntries: Map<number, number>[] = Array.from({ length: nVars }, () => new Map());
  for (let r = 0; r < nConstraints; r++) {
    const con = activeCons[r]!;
    for (const term of con.expr.linearTerms) {
      if (term.varId >= 0 && term.varId < nVars) {
        const colMap = colEntries[term.varId]!;
        colMap.set(r, (colMap.get(r) ?? 0) + term.coeff);
      }
    }
  }

  const values: number[] = [];
  const rowIndices: number[] = [];
  const colPointers: number[] = [0];

  for (let c = 0; c < nVars; c++) {
    const entries = Array.from(colEntries[c]!.entries())
      .filter(([, val]) => Math.abs(val) > 1e-15)
      .sort((a, b) => a[0] - b[0]);
    for (const [row, val] of entries) {
      values.push(val);
      rowIndices.push(row);
    }
    colPointers.push(values.length);
  }

  const isInteger = problem.variables.map((v) => v.type === "integer" || v.type === "binary" || v.type === "semiint");
  const hasInt = isInteger.some(Boolean);

  return {
    nVars,
    nConstraints,
    objCoeffs,
    varLB,
    varUB,
    conLB,
    conUB,
    A: { values, rowIndices, colPointers },
    isInteger: hasInt ? isInteger : undefined,
  };
}

/**
 * High-level AMPL solver function.
 */
export async function solveAmpl(problem: InstantiatedProblem, options?: AmplSolverOptions): Promise<AmplSolverResult> {
  const startTime = Date.now();

  // Dispatch to native in-memory FFI solvers (Gurobi, MOSEK, HiGHS)
  if (options?.solver === "gurobi" || options?.solver === "mosek") {
    try {
      const { solveWithNativeFfi } = await import("./native-ffi/index.js");
      const nativeRes = await solveWithNativeFfi(problem, options.solver, options);
      return attachSuffixesAndCleanAux(problem, nativeRes);
    } catch {
      // Fall back to built-in pure-TypeScript / WASM solvers
    }
  }

  // Dispatch to HiGHS (prefer native in-memory library, fall back to external binary in Node or WASM/TS in browser)
  if (options?.solver === "highs") {
    const isBrowser = typeof window !== "undefined";
    if (!isBrowser) {
      const { probeNativeSolverLibrary, solveWithNativeFfi } = await import("./native-ffi/index.js");
      const probe = probeNativeSolverLibrary("highs");
      if (probe.available) {
        const nativeRes = await solveWithNativeFfi(problem, "highs", options);
        return attachSuffixesAndCleanAux(problem, nativeRes);
      }
      const { solveWithExternalSolver } = await import("./external-solver.js");
      const extRes = await solveWithExternalSolver(problem, "highs", {
        tolerance: options.tolerance,
        maxIterations: options.maxIterations,
      });
      return attachSuffixesAndCleanAux(problem, extRes);
    }
  }

  // Dispatch to external binary solvers (CPLEX, SCIP)
  if (options?.solver === "cplex" || options?.solver === "scip") {
    const { solveWithExternalSolver } = await import("./external-solver.js");
    const extRes = await solveWithExternalSolver(problem, options.solver, {
      tolerance: options.tolerance,
      maxIterations: options.maxIterations,
    });
    return attachSuffixesAndCleanAux(problem, extRes);
  }

  // Optional standalone AMPL presolve pass
  let presolveRes: PresolveResult | undefined;
  let targetProblem = problem;

  if (options?.presolve) {
    presolveRes = presolveAmplProblem(problem);
    if (presolveRes.infeasible) {
      return {
        problemName: problem.name,
        problemClass: problem.problemClass,
        status: "INFEASIBLE",
        statusCode: 1,
        message: presolveRes.infeasibleMessage ?? "Presolve detected infeasibility",
        objectiveValue: 0,
        variables: {},
        presolveStats: presolveRes.stats,
        solveTimeMs: Date.now() - startTime,
      };
    }
    targetProblem = presolveRes.presolvedProblem;
  }

  const rawResult = await solveCoreProblem(targetProblem, options, startTime);

  if (presolveRes && rawResult.status === "OPTIMAL") {
    // First compute suffixes on the presolved problem so duals/reduced costs are available for postsolve
    const enrichedPresolved = attachSuffixesAndCleanAux(targetProblem, rawResult, true);
    const recovered = unrollPostsolve(presolveRes, enrichedPresolved);

    const fullVars: Record<string, number> = {};
    for (const v of problem.variables) {
      fullVars[v.name] = recovered.primalMap.get(v.name) ?? 0;
    }

    const postResult: AmplSolverResult = {
      ...rawResult,
      problemName: problem.name,
      problemClass: problem.problemClass,
      variables: fullVars,
      presolveStats: presolveRes.stats,
    };

    return attachSuffixesAndCleanAux(problem, postResult, false, recovered.dualMap, recovered.rcMap);
  }

  if (presolveRes) {
    rawResult.presolveStats = presolveRes.stats;
  }

  return attachSuffixesAndCleanAux(problem, rawResult);
}

async function solveCoreProblem(
  problem: InstantiatedProblem,
  options: AmplSolverOptions | undefined,
  startTime: number,
): Promise<AmplSolverResult> {
  const nVars = problem.variables.length;

  // Trivial 0-variable problem (all variables eliminated by presolve)
  if (nVars === 0) {
    return {
      problemName: problem.name,
      problemClass: problem.problemClass,
      status: "OPTIMAL",
      statusCode: 0,
      message: "Solved completely by presolve",
      objectiveValue: problem.objective.expr.constant,
      variables: {},
      iterations: 0,
      solveTimeMs: Date.now() - startTime,
    };
  }

  const isLinear = problem.problemClass === "LP" || problem.problemClass === "MILP";
  const hasInteger = problem.variables.some((v) => v.type === "integer" || v.type === "binary" || v.type === "semiint");
  const requested = options?.solver ?? "auto";
  const effectiveSolver =
    requested === "auto" || requested === "highs"
      ? isLinear
        ? hasInteger || problem.problemClass === "MILP"
          ? "cbc"
          : "clp"
        : hasInteger || problem.problemClass === "MINLP"
          ? "bonmin"
          : "ipopt"
      : requested;

  // Global & metaheuristic nonlinear/MINLP solvers (Couenne, DE, CMA-ES, PSO)
  if (
    !isLinear &&
    (effectiveSolver === "couenne" ||
      effectiveSolver === "de" ||
      effectiveSolver === "cma-es" ||
      effectiveSolver === "pso")
  ) {
    return solveGlobalNonlinear(problem, options, startTime, effectiveSolver);
  }

  // MINLP Branch-and-Bound (Bonmin)
  if (!isLinear && effectiveSolver === "bonmin") {
    return solveMinlpBranchAndBound(problem, options, startTime);
  }

  // Local NLP (IPOPT WASM with L-BFGS-B Augmented Lagrangian fallback)
  if (!isLinear && effectiveSolver === "ipopt") {
    if (hasInteger) {
      return solveMinlpBranchAndBound(problem, options, startTime);
    }
    return solveWithCoinorIpopt(problem, options, startTime);
  }

  // Pure-TS L-BFGS-B Augmented Lagrangian
  if (!isLinear && effectiveSolver === "lbfgsb") {
    return solveNlpAugmentedLagrangian(problem, options, startTime);
  }

  // Fallback for clp/cbc when problem is actually nonlinear
  if (!isLinear && (effectiveSolver === "clp" || effectiveSolver === "cbc")) {
    return hasInteger
      ? solveMinlpBranchAndBound(problem, options, startTime)
      : solveWithCoinorIpopt(problem, options, startTime);
  }

  // Linear / MILP: attempt COIN-OR WASM (CBC for MILP, CLP for LP) first, falling back to pure-JS
  if (isLinear && (effectiveSolver === "clp" || effectiveSolver === "cbc")) {
    const wasmResult = await solveWithCoinorLpWasm(problem, options, startTime, effectiveSolver === "cbc");
    if (wasmResult) {
      return wasmResult;
    }
  }

  // Fallback: Two-Phase Simplex and Branch-and-Bound
  return solvePureJs(problem, options, startTime);
}

/**
 * Attempts to solve a linear or mixed-integer linear problem via COIN-OR WASM (`cbc` / `clp`),
 * returning `null` to trigger pure-TS fallback if WASM fails to load, returns a non-zero status,
 * or produces an unverified / suboptimal iterate.
 */
async function solveWithCoinorLpWasm(
  problem: InstantiatedProblem,
  options: AmplSolverOptions | undefined,
  startTime: number,
  isMilp: boolean,
): Promise<AmplSolverResult | null> {
  const lp = buildLpProblem(problem);
  const useCbc = isMilp || Boolean(lp.isInteger?.some(Boolean));
  try {
    const { loadCoinorWasm } = await import("@modelscript/simulate/optimizer");
    const wasm = await loadCoinorWasm();
    const wasmOpts = {
      tolerance: options?.tolerance,
      maxIterations: options?.maxIterations,
      printLevel: options?.printLevel,
    };
    const res = useCbc ? wasm.cbc(lp, wasmOpts) : wasm.clp(lp, wasmOpts);
    if (!isValidWasmLpResult(lp, res, useCbc, options?.tolerance)) {
      return null;
    }

    const isMaximize = problem.objective.direction === "maximize";
    const solVars: Record<string, number> = {};
    for (let i = 0; i < lp.nVars; i++) {
      const raw = res.solution[i] ?? 0;
      const val = lp.isInteger?.[i] ? Math.round(raw) : raw;
      solVars[problem.variables[i]!.name] = roundClean(val);
    }

    const objectiveValue = (isMaximize ? -res.objectiveValue : res.objectiveValue) + problem.objective.expr.constant;

    return {
      problemName: problem.name,
      problemClass: problem.problemClass,
      status: "OPTIMAL",
      statusCode: 0,
      message: useCbc
        ? "Optimal integer solution found (COIN-OR CBC WASM)"
        : "Optimal solution found (COIN-OR CLP WASM)",
      objectiveValue,
      variables: solVars,
      iterations: res.iterations,
      solveTimeMs: Date.now() - startTime,
    };
  } catch {
    return null;
  }
}

function isValidWasmLpResult(
  lp: LpProblemData,
  res: { status: number; solution: number[]; objectiveValue: number },
  isMilp: boolean,
  tolerance?: number,
): boolean {
  if (res.status !== 0 || !Array.isArray(res.solution) || res.solution.length !== lp.nVars) {
    return false;
  }
  if (!Number.isFinite(res.objectiveValue)) {
    return false;
  }

  const tol = Math.max(1e-6, (tolerance ?? 1e-6) * 10);
  const x = res.solution;

  // 1. Variable bounds and integrality
  for (let j = 0; j < lp.nVars; j++) {
    const v = x[j]!;
    if (!Number.isFinite(v)) return false;
    if (v < lp.varLB[j]! - tol || v > lp.varUB[j]! + tol) return false;
    if (isMilp && lp.isInteger?.[j] && Math.abs(v - Math.round(v)) > Math.min(1e-3, tol)) {
      return false;
    }
  }

  // 2. Constraint bounds (Ax via CSC)
  const ax = new Array<number>(lp.nConstraints).fill(0);
  for (let col = 0; col < lp.nVars; col++) {
    const xVal = x[col]!;
    const start = lp.A.colPointers[col]!;
    const end = lp.A.colPointers[col + 1]!;
    for (let p = start; p < end; p++) {
      ax[lp.A.rowIndices[p]!]! += lp.A.values[p]! * xVal;
    }
  }
  for (let i = 0; i < lp.nConstraints; i++) {
    if (ax[i]! < lp.conLB[i]! - tol || ax[i]! > lp.conUB[i]! + tol) {
      return false;
    }
  }

  // 3. Objective consistency
  let computedObj = 0;
  for (let j = 0; j < lp.nVars; j++) {
    computedObj += lp.objCoeffs[j]! * x[j]!;
  }
  if (Math.abs(computedObj - res.objectiveValue) > Math.max(1e-3, tol * (1 + Math.abs(res.objectiveValue)))) {
    return false;
  }

  // 4. KKT dual-feasibility & complementary slackness check (certifies global LP optimality,
  //    and zero-gap MILP optimality; rejects heuristic feasibility-only iterates)
  return isLpKktOptimal(lp, x, ax, tol);
}

function isLpKktOptimal(lp: LpProblemData, x: number[], ax: number[], tol: number): boolean {
  const n = lp.nVars;
  const m = lp.nConstraints;
  const activeRows: { row: number; atLB: boolean; atUB: boolean }[] = [];

  for (let i = 0; i < m; i++) {
    const hasLB = Number.isFinite(lp.conLB[i]) && lp.conLB[i]! > -1e15;
    const hasUB = Number.isFinite(lp.conUB[i]) && lp.conUB[i]! < 1e15;
    const atLB = hasLB && Math.abs(ax[i]! - lp.conLB[i]!) <= tol;
    const atUB = hasUB && Math.abs(ax[i]! - lp.conUB[i]!) <= tol;
    if (atLB || atUB) {
      activeRows.push({ row: i, atLB, atUB });
    }
  }

  const varBoundState: ("fixed" | "low" | "upp" | "basic")[] = new Array(n);
  const basicCols: number[] = [];
  for (let j = 0; j < n; j++) {
    const hasLB = Number.isFinite(lp.varLB[j]) && lp.varLB[j]! > -1e15;
    const hasUB = Number.isFinite(lp.varUB[j]) && lp.varUB[j]! < 1e15;
    if (hasLB && hasUB && Math.abs(lp.varUB[j]! - lp.varLB[j]!) <= 1e-9) {
      varBoundState[j] = "fixed";
    } else if (hasLB && Math.abs(x[j]! - lp.varLB[j]!) <= tol) {
      varBoundState[j] = "low";
    } else if (hasUB && Math.abs(x[j]! - lp.varUB[j]!) <= tol) {
      varBoundState[j] = "upp";
    } else {
      varBoundState[j] = "basic";
      basicCols.push(j);
    }
  }

  const k = activeRows.length;
  const pi = new Array<number>(k).fill(0);

  if (k > 0 && basicCols.length > 0) {
    const activeRowToIdx = new Map<number, number>();
    for (let r = 0; r < k; r++) activeRowToIdx.set(activeRows[r]!.row, r);

    const aActive: number[][] = Array.from({ length: k }, () => new Array(n).fill(0));
    for (let col = 0; col < n; col++) {
      const start = lp.A.colPointers[col]!;
      const end = lp.A.colPointers[col + 1]!;
      for (let p = start; p < end; p++) {
        const r = activeRowToIdx.get(lp.A.rowIndices[p]!);
        if (r !== undefined) {
          aActive[r]![col] = lp.A.values[p]!;
        }
      }
    }

    const G: number[][] = Array.from({ length: k }, (_, r1) =>
      Array.from({ length: k }, (__, r2) => {
        let dot = r1 === r2 ? 1e-12 : 0;
        for (const col of basicCols) {
          dot += aActive[r1]![col]! * aActive[r2]![col]!;
        }
        return dot;
      }),
    );
    const rhs = Array.from({ length: k }, (_, r) => {
      let sum = 0;
      for (const col of basicCols) {
        sum += aActive[r]![col]! * lp.objCoeffs[col]!;
      }
      return sum;
    });
    const solvedPi = solveDenseLinearSystem(G, rhs);
    for (let r = 0; r < k; r++) {
      const val = solvedPi[r] ?? 0;
      if (!Number.isFinite(val)) return false;
      pi[r] = val;
    }

    // Check dual sign complementarity on inequality constraints
    for (let r = 0; r < k; r++) {
      const ar = activeRows[r]!;
      if (ar.atLB && !ar.atUB && pi[r]! < -tol) return false;
      if (ar.atUB && !ar.atLB && pi[r]! > tol) return false;
    }

    // Check stationarity (basic rc == 0) and reduced-cost dual feasibility
    for (let j = 0; j < n; j++) {
      let sumPiA = 0;
      for (let r = 0; r < k; r++) {
        sumPiA += aActive[r]![j]! * pi[r]!;
      }
      const rc = lp.objCoeffs[j]! - sumPiA;
      const st = varBoundState[j]!;
      if (st === "basic" && Math.abs(rc) > tol) return false;
      if (st === "low" && rc < -tol) return false;
      if (st === "upp" && rc > tol) return false;
    }
    return true;
  }

  // No active rows (or no basic variables): verify with pi = 0
  for (let j = 0; j < n; j++) {
    const rc = lp.objCoeffs[j]!;
    const st = varBoundState[j]!;
    if (st === "basic" && Math.abs(rc) > tol) return false;
    if (st === "low" && rc < -tol) return false;
    if (st === "upp" && rc > tol) return false;
  }
  return true;
}

/**
 * Computes first-class AMPL suffixes (`.val`, `.rc`, `.lb`, `.ub`, `.status`, `.body`, `.dual`, `.slack`)
 * and filters internal `_aux_` reformulation variables/constraints from user-facing dictionaries.
 */
export function attachSuffixesAndCleanAux(
  problem: InstantiatedProblem,
  result: AmplSolverResult,
  keepAux = false,
  precomputedDuals?: Map<string, number>,
  precomputedRcs?: Map<string, number>,
): AmplSolverResult {
  if (result.status !== "OPTIMAL") {
    return result;
  }

  const n = problem.variables.length;
  const m = problem.constraints.length;

  // Primal vector indexed by varId
  const x: number[] = new Array(n).fill(0);
  for (let j = 0; j < n; j++) {
    const v = problem.variables[j]!;
    let val = result.variables[v.name] ?? 0;
    // If defined variable and not yet evaluated, evaluate from definedExpr
    if (v.definedExpr && result.variables[v.name] === undefined) {
      val = evalFlatExpr(v.definedExpr, x, problem.variables);
    }
    x[j] = val;
  }

  // Evaluate constraint bodies, slacks, and binding status
  const bodies: number[] = new Array(m).fill(0);
  const slacks: number[] = new Array(m).fill(0);
  const conStatuses: BasisStatus[] = new Array(m).fill("basic");

  for (let i = 0; i < m; i++) {
    const c = problem.constraints[i]!;
    const body = evalFlatExpr(c.expr, x, problem.variables);
    bodies[i] = body;

    const hasLB = Number.isFinite(c.lb) && c.lb > -1e15;
    const hasUB = Number.isFinite(c.ub) && c.ub < 1e15;

    if (hasLB && hasUB && Math.abs(c.lb - c.ub) < 1e-9) {
      slacks[i] = Math.abs(body - c.lb) < 1e-9 ? 0 : c.ub - body;
      conStatuses[i] = "fixed";
    } else if (hasLB && hasUB) {
      const sL = body - c.lb;
      const sU = c.ub - body;
      slacks[i] = Math.min(sL, sU);
      if (Math.abs(sL) < 1e-4) conStatuses[i] = "low";
      else if (Math.abs(sU) < 1e-4) conStatuses[i] = "upp";
      else conStatuses[i] = "basic";
    } else if (hasUB) {
      slacks[i] = c.ub - body;
      conStatuses[i] = Math.abs(slacks[i]!) < 1e-4 ? "upp" : "basic";
    } else if (hasLB) {
      slacks[i] = body - c.lb;
      conStatuses[i] = Math.abs(slacks[i]!) < 1e-4 ? "low" : "basic";
    } else {
      slacks[i] = Number.POSITIVE_INFINITY;
      conStatuses[i] = "basic";
    }
  }

  // Determine variable basis statuses and objective coefficients
  const varStatuses: BasisStatus[] = new Array(n).fill("basic");
  const objVec: number[] = new Array(n).fill(0);
  for (const t of problem.objective.expr.linearTerms) {
    if (t.varId >= 0 && t.varId < n) {
      objVec[t.varId] = (objVec[t.varId] ?? 0) + t.coeff;
    }
  }

  for (let j = 0; j < n; j++) {
    const v = problem.variables[j]!;
    const val = x[j]!;
    const hasLB = Number.isFinite(v.lb) && v.lb > -1e15;
    const hasUB = Number.isFinite(v.ub) && v.ub < 1e15;
    if (hasLB && hasUB && Math.abs(v.ub - v.lb) < 1e-9) {
      varStatuses[j] = "fixed";
    } else if (hasLB && Math.abs(val - v.lb) < 1e-4) {
      varStatuses[j] = "low";
    } else if (hasUB && Math.abs(val - v.ub) < 1e-4) {
      varStatuses[j] = "upp";
    } else {
      varStatuses[j] = "basic";
    }
  }

  // Compute duals (shadow prices) and reduced costs via KKT basis equations
  const dualVec = new Array<number>(m).fill(0);
  const rcVec = new Array<number>(n).fill(0);

  if (precomputedDuals && precomputedRcs) {
    for (let i = 0; i < m; i++) {
      dualVec[i] = precomputedDuals.get(problem.constraints[i]!.name) ?? 0;
    }
    for (let j = 0; j < n; j++) {
      rcVec[j] = precomputedRcs.get(problem.variables[j]!.name) ?? 0;
    }
  } else {
    solveKktDualsAndReducedCosts(problem, objVec, varStatuses, conStatuses, dualVec, rcVec);
  }

  // Populate user-facing dictionaries
  const cleanVars: Record<string, number> = {};
  const dualsMap: Record<string, number> = {};
  const slacksMap: Record<string, number> = {};
  const rcMap: Record<string, number> = {};
  const varSuffixMap: Record<string, VariableSuffixes> = {};
  const conSuffixMap: Record<string, ConstraintSuffixes> = {};

  for (let j = 0; j < n; j++) {
    const v = problem.variables[j]!;
    if (!keepAux && v.name.startsWith("_aux_")) continue;
    const val = roundClean(x[j]!);
    const rc = roundClean(rcVec[j]!);
    cleanVars[v.name] = val;
    rcMap[v.name] = rc;
    varSuffixMap[v.name] = {
      val,
      rc,
      lb: v.lb,
      ub: v.ub,
      init: v.initVal,
      relax: val,
      status: varStatuses[j]!,
    };
  }

  for (let i = 0; i < m; i++) {
    const c = problem.constraints[i]!;
    if (!keepAux && (c.name.startsWith("_aux_") || c.name.startsWith("_def_"))) continue;
    const body = roundClean(bodies[i]!);
    const dual = roundClean(dualVec[i]!);
    const slack = roundClean(slacks[i]!);
    dualsMap[c.name] = dual;
    slacksMap[c.name] = slack;
    conSuffixMap[c.name] = {
      body,
      dual,
      slack,
      lb: c.lb,
      ub: c.ub,
      status: conStatuses[i]!,
    };
  }

  return {
    ...result,
    variables: cleanVars,
    duals: dualsMap,
    slacks: slacksMap,
    reducedCosts: rcMap,
    variableSuffixes: varSuffixMap,
    constraintSuffixes: conSuffixMap,
  };
}

/**
 * Solves KKT stationarity conditions $\sum_{i \in I} A_{i,j} \pi_i = c_j$ over active constraints $I$
 * and basic variables $B$, then computes $\bar{c}_j = c_j - \sum_{i} A_{i,j} \pi_i$ for all variables.
 */
function solveKktDualsAndReducedCosts(
  problem: InstantiatedProblem,
  objVec: number[],
  varStatuses: BasisStatus[],
  conStatuses: BasisStatus[],
  dualVec: number[],
  rcVec: number[],
): void {
  const n = problem.variables.length;
  const m = problem.constraints.length;

  const activeRows: number[] = [];
  for (let i = 0; i < m; i++) {
    if (conStatuses[i] !== "basic") {
      activeRows.push(i);
    }
  }

  if (activeRows.length === 0) {
    for (let j = 0; j < n; j++) {
      rcVec[j] = varStatuses[j] === "basic" ? 0 : objVec[j]!;
    }
    return;
  }

  // Dense constraint submatrix for active rows: A[rIdx][j]
  const k = activeRows.length;
  const A_active: number[][] = Array.from({ length: k }, () => new Array(n).fill(0));
  for (let r = 0; r < k; r++) {
    const con = problem.constraints[activeRows[r]!]!;
    for (const t of con.expr.linearTerms) {
      if (t.varId >= 0 && t.varId < n) {
        A_active[r]![t.varId] = (A_active[r]![t.varId] ?? 0) + t.coeff;
      }
    }
  }

  // Candidate basic columns: first all strictly interior variables ("basic"),
  // then if fewer than k, supplement with variables that have non-zero entries in A_active.
  const basicCols: number[] = [];
  for (let j = 0; j < n; j++) {
    if (varStatuses[j] === "basic") {
      basicCols.push(j);
    }
  }
  if (basicCols.length < k) {
    for (let j = 0; j < n && basicCols.length < k; j++) {
      if (varStatuses[j] !== "basic") {
        let hasNz = false;
        for (let r = 0; r < k; r++) {
          if (Math.abs(A_active[r]![j]!) > 1e-12) {
            hasNz = true;
            break;
          }
        }
        if (hasNz) basicCols.push(j);
      }
    }
  }

  if (basicCols.length > 0) {
    // Solve normal equations (M * M^T + reg * I) pi = M * c_B where M[r][b] = A_active[r][basicCols[b]]
    const bLen = basicCols.length;
    const G: number[][] = Array.from({ length: k }, (_, r1) =>
      Array.from({ length: k }, (__, r2) => {
        let dot = r1 === r2 ? 1e-12 : 0;
        for (let b = 0; b < bLen; b++) {
          const col = basicCols[b]!;
          dot += A_active[r1]![col]! * A_active[r2]![col]!;
        }
        return dot;
      }),
    );
    const rhs: number[] = Array.from({ length: k }, (_, r) => {
      let sum = 0;
      for (let b = 0; b < bLen; b++) {
        const col = basicCols[b]!;
        sum += A_active[r]![col]! * objVec[col]!;
      }
      return sum;
    });

    const piActive = solveDenseLinearSystem(G, rhs);
    for (let r = 0; r < k; r++) {
      dualVec[activeRows[r]!] = piActive[r] ?? 0;
    }
  }

  // Compute reduced costs: rc_j = c_j - sum_{i} A_{i,j} * pi_i
  for (let j = 0; j < n; j++) {
    if (varStatuses[j] === "basic") {
      rcVec[j] = 0;
      continue;
    }
    let sumPiA = 0;
    for (let r = 0; r < k; r++) {
      sumPiA += A_active[r]![j]! * dualVec[activeRows[r]!]!;
    }
    rcVec[j] = objVec[j]! - sumPiA;
  }
}

function solveDenseLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const aug: number[][] = A.map((row, i) => [...row, b[i]!]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(aug[col]![col]!);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(aug[row]![col]!);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = row;
      }
    }
    if (maxVal < 1e-14) continue;
    if (pivotRow !== col) {
      const tmp = aug[col]!;
      aug[col] = aug[pivotRow]!;
      aug[pivotRow] = tmp;
    }
    const pivot = aug[col]![col]!;
    for (let j = col; j <= n; j++) {
      aug[col]![j] = aug[col]![j]! / pivot;
    }
    for (let row = 0; row < n; row++) {
      if (row !== col) {
        const factor = aug[row]![col]!;
        if (Math.abs(factor) > 1e-15) {
          for (let j = col; j <= n; j++) {
            aug[row]![j] = aug[row]![j]! - factor * aug[col]![j]!;
          }
        }
      }
    }
  }

  return aug.map((row) => row[n]!);
}

function roundClean(val: number): number {
  if (!Number.isFinite(val)) return val;
  if (Math.abs(val) < 1e-11) return 0;
  return Math.round(val * 1e8) / 1e8;
}

/**
 * Self-contained pure-TypeScript Simplex & Branch-and-Bound solver.
 */
async function solvePureJs(
  problem: InstantiatedProblem,
  options: AmplSolverOptions | undefined,
  startTime: number,
): Promise<AmplSolverResult> {
  const lp = buildLpProblem(problem);
  const n = lp.nVars;
  const isMaximize = problem.objective.direction === "maximize";

  if (
    problem.problemClass === "NLP" ||
    problem.problemClass === "MINLP" ||
    problem.problemClass === "QP" ||
    problem.problemClass === "MIQP" ||
    problem.problemClass === "QCP" ||
    problem.problemClass === "MIQCP" ||
    problem.problemClass === "SOCP" ||
    problem.problemClass === "MISOCP"
  ) {
    const hasInt = problem.variables.some((v) => v.type === "integer" || v.type === "binary" || v.type === "semiint");
    return hasInt
      ? solveMinlpBranchAndBound(problem, options, startTime)
      : solveNlpAugmentedLagrangian(problem, options, startTime);
  }

  const lpSolution = solveSimplexTableau(lp);
  if (!lpSolution.optimal) {
    return {
      problemName: problem.name,
      problemClass: problem.problemClass,
      status: "INFEASIBLE",
      statusCode: 1,
      message: "Problem infeasible or unbounded in simplex phase",
      objectiveValue: 0,
      variables: {},
      solveTimeMs: Date.now() - startTime,
    };
  }

  if (lp.isInteger && lp.isInteger.some(Boolean)) {
    const bnbResult = solveBranchAndBound(lp, lpSolution.x);
    const solVars: Record<string, number> = {};
    for (let i = 0; i < n; i++) {
      solVars[problem.variables[i]!.name] = Math.round(bnbResult.x[i]! * 1e8) / 1e8;
    }
    const finalObj = isMaximize
      ? -bnbResult.obj + problem.objective.expr.constant
      : bnbResult.obj + problem.objective.expr.constant;

    return {
      problemName: problem.name,
      problemClass: problem.problemClass,
      status: bnbResult.optimal ? "OPTIMAL" : "INFEASIBLE",
      statusCode: bnbResult.optimal ? 0 : 1,
      message: bnbResult.optimal ? "Optimal integer solution found" : "Infeasible integer problem",
      objectiveValue: finalObj,
      variables: solVars,
      iterations: bnbResult.iterations,
      solveTimeMs: Date.now() - startTime,
    };
  }

  const solVars: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    solVars[problem.variables[i]!.name] = Math.round(lpSolution.x[i]! * 1e8) / 1e8;
  }
  const finalObj = isMaximize
    ? -lpSolution.obj + problem.objective.expr.constant
    : lpSolution.obj + problem.objective.expr.constant;

  return {
    problemName: problem.name,
    problemClass: problem.problemClass,
    status: "OPTIMAL",
    statusCode: 0,
    message: "Optimal solution found",
    objectiveValue: finalObj,
    variables: solVars,
    iterations: lpSolution.iterations,
    solveTimeMs: Date.now() - startTime,
  };
}

interface SimplexResult {
  optimal: boolean;
  x: number[];
  obj: number;
  iterations: number;
}

/**
 * Two-Phase Simplex algorithm with variable lower-bound shifting x_j = shift_j + x'_j.
 */
function solveSimplexTableau(lp: LpProblemData): SimplexResult {
  const n = lp.nVars;
  const m = lp.nConstraints;

  const shift = new Array(n).fill(0);
  const shiftedUB = new Array(n).fill(1e20);

  for (let j = 0; j < n; j++) {
    const lb = lp.varLB[j]!;
    const ub = lp.varUB[j]!;
    if (lb > ub + 1e-9) return { optimal: false, x: [], obj: 0, iterations: 0 };
    if (Number.isFinite(lb) && lb > -1e15) {
      shift[j] = lb;
    }
    if (Number.isFinite(ub) && ub < 1e15) {
      shiftedUB[j] = Math.max(0, ub - shift[j]!);
    }
  }

  const A: number[][] = Array.from({ length: m }, () => new Array(n).fill(0));
  const shiftedConLB = [...lp.conLB];
  const shiftedConUB = [...lp.conUB];

  for (let col = 0; col < n; col++) {
    const start = lp.A.colPointers[col]!;
    const end = lp.A.colPointers[col + 1]!;
    for (let p = start; p < end; p++) {
      const row = lp.A.rowIndices[p]!;
      const val = lp.A.values[p]!;
      A[row]![col] = val;
      if (shift[col] !== 0) {
        if (shiftedConLB[row]! > -1e15) shiftedConLB[row]! -= val * shift[col]!;
        if (shiftedConUB[row]! < 1e15) shiftedConUB[row]! -= val * shift[col]!;
      }
    }
  }

  let objOffset = 0;
  for (let j = 0; j < n; j++) {
    objOffset += lp.objCoeffs[j]! * shift[j]!;
  }

  interface StandardRow {
    coeffs: number[];
    rhs: number;
    kind: "<=" | ">=" | "=";
  }

  const rows: StandardRow[] = [];
  for (let i = 0; i < m; i++) {
    const hasLB = Number.isFinite(shiftedConLB[i]) && shiftedConLB[i]! > -1e15;
    const hasUB = Number.isFinite(shiftedConUB[i]) && shiftedConUB[i]! < 1e15;

    if (hasLB && hasUB && Math.abs(shiftedConLB[i]! - shiftedConUB[i]!) < 1e-9) {
      rows.push({ coeffs: [...A[i]!], rhs: shiftedConUB[i]!, kind: "=" });
    } else {
      if (hasUB) rows.push({ coeffs: [...A[i]!], rhs: shiftedConUB[i]!, kind: "<=" });
      if (hasLB) rows.push({ coeffs: [...A[i]!], rhs: shiftedConLB[i]!, kind: ">=" });
    }
  }

  for (let j = 0; j < n; j++) {
    if (Number.isFinite(shiftedUB[j]) && shiftedUB[j]! < 1e15) {
      const uRow = new Array(n).fill(0);
      uRow[j] = 1;
      rows.push({ coeffs: uRow, rhs: shiftedUB[j]!, kind: "<=" });
    }
  }

  const numRows = rows.length;
  if (numRows === 0) {
    const x = [...shift];
    return { optimal: true, x, obj: objOffset, iterations: 0 };
  }

  let numSlacks = 0;
  let numArtificials = 0;
  for (const r of rows) {
    if (r.kind === "<=") {
      if (r.rhs >= 0) numSlacks++;
      else {
        numSlacks++;
        numArtificials++;
      }
    } else if (r.kind === ">=") {
      if (r.rhs >= 0) {
        numSlacks++;
        numArtificials++;
      } else {
        numSlacks++;
      }
    } else {
      numArtificials++;
    }
  }

  const totalCols = n + numSlacks + numArtificials + 1;
  const tab: number[][] = Array.from({ length: numRows + 2 }, () => new Array(totalCols).fill(0));
  const phase1Row = numRows;
  const phase2Row = numRows + 1;
  const basicVars: number[] = new Array(numRows).fill(-1);

  let curSlack = n;
  let curArt = n + numSlacks;
  const artificialCols: number[] = [];

  for (let i = 0; i < numRows; i++) {
    const r = rows[i]!;
    let mult = 1;
    let rhs = r.rhs;
    if (rhs < 0) {
      mult = -1;
      rhs = -rhs;
    }
    for (let j = 0; j < n; j++) tab[i]![j] = r.coeffs[j]! * mult;
    tab[i]![totalCols - 1] = rhs;

    const effectiveKind = mult === 1 ? r.kind : r.kind === "<=" ? ">=" : r.kind === ">=" ? "<=" : "=";
    if (effectiveKind === "<=") {
      tab[i]![curSlack] = 1;
      basicVars[i] = curSlack++;
    } else if (effectiveKind === ">=") {
      tab[i]![curSlack] = -1;
      curSlack++;
      tab[i]![curArt] = 1;
      basicVars[i] = curArt;
      artificialCols.push(curArt);
      curArt++;
    } else {
      tab[i]![curArt] = 1;
      basicVars[i] = curArt;
      artificialCols.push(curArt);
      curArt++;
    }
  }

  for (const artCol of artificialCols) tab[phase1Row]![artCol] = 1;
  for (let i = 0; i < numRows; i++) {
    if (artificialCols.includes(basicVars[i]!)) {
      const p1 = tab[phase1Row]!;
      const rowI = tab[i]!;
      for (let j = 0; j < totalCols; j++) {
        p1[j] = (p1[j] ?? 0) - (rowI[j] ?? 0);
      }
    }
  }

  function pivot(leaveRow: number, enterCol: number) {
    const p = tab[leaveRow]![enterCol]!;
    const pRow = tab[leaveRow]!;
    for (let j = 0; j < totalCols; j++) pRow[j] = (pRow[j] ?? 0) / p;
    for (let i = 0; i < tab.length; i++) {
      if (i !== leaveRow) {
        const factor = tab[i]![enterCol] ?? 0;
        if (Math.abs(factor) > 1e-12) {
          const target = tab[i]!;
          for (let j = 0; j < totalCols; j++) {
            target[j] = (target[j] ?? 0) - factor * (pRow[j] ?? 0);
          }
        }
      }
    }
    basicVars[leaveRow] = enterCol;
  }

  let totalIters = 0;

  if (artificialCols.length > 0) {
    let p1Iter = 0;
    while (p1Iter++ < 2000) {
      totalIters++;
      let enterCol = -1;
      let minCost = -1e-8;
      for (let j = 0; j < totalCols - 1; j++) {
        if (artificialCols.includes(j)) continue;
        if (tab[phase1Row]![j]! < minCost) {
          minCost = tab[phase1Row]![j]!;
          enterCol = j;
        }
      }
      if (enterCol === -1) break;

      let leaveRow = -1;
      let minRatio = Number.POSITIVE_INFINITY;
      for (let i = 0; i < numRows; i++) {
        const a = tab[i]![enterCol]!;
        if (a > 1e-9) {
          const ratio = tab[i]![totalCols - 1]! / a;
          if (ratio < minRatio) {
            minRatio = ratio;
            leaveRow = i;
          }
        }
      }
      if (leaveRow === -1) break;
      pivot(leaveRow, enterCol);
    }

    const phase1Obj = -tab[phase1Row]![totalCols - 1]!;
    if (phase1Obj > 1e-4) {
      return { optimal: false, x: [], obj: 0, iterations: totalIters };
    }
  }

  for (let j = 0; j < n; j++) tab[phase2Row]![j] = lp.objCoeffs[j]!;
  for (let i = 0; i < numRows; i++) {
    const bVar = basicVars[i]!;
    if (bVar >= 0 && bVar < n) {
      const p2 = tab[phase2Row]!;
      const factor = p2[bVar] ?? 0;
      const rowI = tab[i]!;
      for (let j = 0; j < totalCols; j++) {
        p2[j] = (p2[j] ?? 0) - factor * (rowI[j] ?? 0);
      }
    }
  }

  let p2Iter = 0;
  while (p2Iter++ < 5000) {
    totalIters++;
    let enterCol = -1;
    let minCost = -1e-8;
    for (let j = 0; j < n + numSlacks; j++) {
      if (artificialCols.includes(j)) continue;
      if (tab[phase2Row]![j]! < minCost) {
        minCost = tab[phase2Row]![j]!;
        enterCol = j;
      }
    }
    if (enterCol === -1) break;

    let leaveRow = -1;
    let minRatio = Number.POSITIVE_INFINITY;
    for (let i = 0; i < numRows; i++) {
      const a = tab[i]![enterCol]!;
      if (a > 1e-9) {
        const ratio = tab[i]![totalCols - 1]! / a;
        if (ratio < minRatio) {
          minRatio = ratio;
          leaveRow = i;
        }
      }
    }
    if (leaveRow === -1) break;
    pivot(leaveRow, enterCol);
  }

  const x = [...shift];
  for (let i = 0; i < numRows; i++) {
    const bVar = basicVars[i]!;
    if (bVar >= 0 && bVar < n) {
      x[bVar] = tab[i]![totalCols - 1]! + shift[bVar]!;
    }
  }

  let finalObj = 0;
  for (let j = 0; j < n; j++) finalObj += lp.objCoeffs[j]! * x[j]!;

  return { optimal: true, x, obj: finalObj, iterations: totalIters };
}

/**
 * Branch-and-Bound algorithm for Mixed-Integer Linear Programs.
 */
function solveBranchAndBound(
  lp: LpProblemData,
  initialContinuousX: number[],
): { optimal: boolean; x: number[]; obj: number; iterations: number } {
  const isInteger = lp.isInteger ?? [];
  let bestObj = Number.POSITIVE_INFINITY;
  let bestX = [...initialContinuousX];
  let totalIters = 0;

  interface Node {
    boundsLB: number[];
    boundsUB: number[];
  }

  const stack: Node[] = [{ boundsLB: [...lp.varLB], boundsUB: [...lp.varUB] }];

  while (stack.length > 0 && totalIters < 1000) {
    const node = stack.pop()!;
    totalIters++;

    const subLp: LpProblemData = {
      ...lp,
      varLB: node.boundsLB,
      varUB: node.boundsUB,
    };

    const res = solveSimplexTableau(subLp);
    if (!res.optimal) continue;
    if (res.obj >= bestObj - 1e-6) continue;

    let fractionVar = -1;
    let maxDist = 0;
    for (let j = 0; j < lp.nVars; j++) {
      if (isInteger[j]) {
        const val = res.x[j]!;
        const dist = Math.abs(val - Math.round(val));
        if (dist > 1e-3 && dist > maxDist) {
          maxDist = dist;
          fractionVar = j;
        }
      }
    }

    if (fractionVar === -1) {
      bestObj = res.obj;
      bestX = res.x.map((v, j) => (isInteger[j] ? Math.round(v) : v));
    } else {
      const val = res.x[fractionVar]!;
      const floorVal = Math.floor(val);
      const ceilVal = Math.ceil(val);

      const leftUB = [...node.boundsUB];
      leftUB[fractionVar] = Math.min(node.boundsUB[fractionVar]!, floorVal);
      if (leftUB[fractionVar]! >= node.boundsLB[fractionVar]!) {
        stack.push({ boundsLB: [...node.boundsLB], boundsUB: leftUB });
      }

      const rightLB = [...node.boundsLB];
      rightLB[fractionVar] = Math.max(node.boundsLB[fractionVar]!, ceilVal);
      if (node.boundsUB[fractionVar]! >= rightLB[fractionVar]!) {
        stack.push({ boundsLB: rightLB, boundsUB: [...node.boundsUB] });
      }
    }
  }

  return {
    optimal: Number.isFinite(bestObj),
    x: bestX,
    obj: bestObj,
    iterations: totalIters,
  };
}

/**
 * Nonlinear solver fallback for continuous/MPEC problems (e.g. Rosenbrock, Markowitz portfolio).
 */

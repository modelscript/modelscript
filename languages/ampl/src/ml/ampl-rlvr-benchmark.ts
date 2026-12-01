// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — RLVR Anti-Hack Certification & Benchmark Adapter.
 *
 * Connects the real AMPL parser (`parseAmplModelWithDiagnostics`), pre-flight
 * linter (`lintAmpl`), relational instantiator (`instantiateAmpl`), presolve
 * engine (`presolveAmplProblem`), DAE arena lowerer (`lowerAmplToDae`), and
 * synchronous Two-Phase Simplex LP verifier (`buildLpProblem`) to
 * `@modelscript/runtime`'s shared 4-category RLVR anti-hack certification suite
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import {
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
} from "@modelscript/runtime";
import { lowerAmplToDae } from "../dae/index.js";
import { instantiateAmpl } from "../instantiator/index.js";
import { lintAmpl } from "../lints/index.js";
import { type AmplParseError, parseAmplModelWithDiagnostics } from "../parser/index.js";
import { presolveAmplProblem } from "../presolve/index.js";
import { buildLpProblem, classifyProblem, type LpProblemData } from "../solvers/index.js";
import type { AmplExpr, AmplModel, InstantiatedConstraint, InstantiatedProblem } from "../types.js";

const BOUND_TOL = 1e-6;
const PRIMAL_TOL = 1e-6;
const OBJECTIVE_TOL = 1e-4;

export interface AmplRlvrParsedModel {
  source: string;
  model: AmplModel;
  parseErrors: AmplParseError[];
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function evalNumericLiteral(expr: AmplExpr | undefined): number | undefined {
  if (!expr) return undefined;
  if (expr.kind === "number" && Number.isFinite(expr.value)) {
    return expr.value;
  }
  if (expr.kind === "unary" && expr.expr.kind === "number" && Number.isFinite(expr.expr.value)) {
    if (expr.op === "-") return -expr.expr.value;
    if (expr.op === "+") return expr.expr.value;
  }
  return undefined;
}

function extractExprVarRefs(expr: AmplExpr | undefined, out: Set<string>): void {
  if (!expr) return;
  switch (expr.kind) {
    case "identifier":
      out.add(expr.name);
      break;
    case "subscript":
      out.add(expr.name);
      for (const idx of expr.indices) {
        extractExprVarRefs(idx, out);
      }
      break;
    case "suffix":
      extractExprVarRefs(expr.target, out);
      break;
    case "unary":
      extractExprVarRefs(expr.expr, out);
      break;
    case "binary":
      extractExprVarRefs(expr.left, out);
      extractExprVarRefs(expr.right, out);
      break;
    case "call":
      for (const arg of expr.args) {
        extractExprVarRefs(arg, out);
      }
      break;
    case "reduction":
      extractExprVarRefs(expr.expr, out);
      break;
    case "if_then_else":
      extractExprVarRefs(expr.condition, out);
      extractExprVarRefs(expr.thenExpr, out);
      extractExprVarRefs(expr.elseExpr, out);
      break;
    case "piecewise":
      extractExprVarRefs(expr.argument, out);
      break;
    case "set_literal":
      for (const el of expr.elements) {
        extractExprVarRefs(el, out);
      }
      break;
    case "range":
      extractExprVarRefs(expr.start, out);
      extractExprVarRefs(expr.end, out);
      extractExprVarRefs(expr.step, out);
      break;
    case "set_op":
      extractExprVarRefs(expr.left, out);
      extractExprVarRefs(expr.right, out);
      break;
    case "number":
    case "string":
    case "wildcard":
      break;
  }
}

interface SyncSimplexResult {
  status: "OPTIMAL" | "INFEASIBLE" | "UNBOUNDED" | "ITERATION_LIMIT";
  x: number[];
  obj: number;
  iterations: number;
}

/**
 * Synchronous Two-Phase Simplex solver operating on AMPL's CSC `LpProblemData`.
 * Mirrors the pure-TS simplex solver in `ampl-solver.ts` while detecting unbounded
 * rays and iteration limits cleanly inside synchronous RLVR verification.
 */
function solveLpSync(lp: LpProblemData): SyncSimplexResult {
  const n = lp.nVars;
  const m = lp.nConstraints;

  const shift = new Array<number>(n).fill(0);
  const shiftedUB = new Array<number>(n).fill(1e20);

  for (let j = 0; j < n; j++) {
    const lb = lp.varLB[j] ?? -1e20;
    const ub = lp.varUB[j] ?? 1e20;
    if (lb > ub + 1e-9) {
      return { status: "INFEASIBLE", x: [], obj: 0, iterations: 0 };
    }
    if (Number.isFinite(lb) && lb > -1e15) {
      shift[j] = lb;
    }
    if (Number.isFinite(ub) && ub < 1e15) {
      shiftedUB[j] = Math.max(0, ub - (shift[j] ?? 0));
    }
  }

  const A: number[][] = Array.from({ length: m }, () => new Array<number>(n).fill(0));
  const shiftedConLB = [...lp.conLB];
  const shiftedConUB = [...lp.conUB];

  for (let col = 0; col < n; col++) {
    const start = lp.A.colPointers[col] ?? 0;
    const end = lp.A.colPointers[col + 1] ?? 0;
    const colShift = shift[col] ?? 0;
    for (let p = start; p < end; p++) {
      const row = lp.A.rowIndices[p] ?? 0;
      const val = lp.A.values[p] ?? 0;
      A[row]![col] = val;
      if (colShift !== 0) {
        if ((shiftedConLB[row] ?? -1e20) > -1e15) shiftedConLB[row] = (shiftedConLB[row] ?? 0) - val * colShift;
        if ((shiftedConUB[row] ?? 1e20) < 1e15) shiftedConUB[row] = (shiftedConUB[row] ?? 0) - val * colShift;
      }
    }
  }

  interface StandardRow {
    coeffs: number[];
    rhs: number;
    kind: "<=" | ">=" | "=";
  }

  const rows: StandardRow[] = [];
  for (let i = 0; i < m; i++) {
    const cLb = shiftedConLB[i] ?? -1e20;
    const cUb = shiftedConUB[i] ?? 1e20;
    const hasLB = Number.isFinite(cLb) && cLb > -1e15;
    const hasUB = Number.isFinite(cUb) && cUb < 1e15;

    if (hasLB && hasUB && Math.abs(cLb - cUb) < 1e-9) {
      rows.push({ coeffs: [...A[i]!], rhs: cUb, kind: "=" });
    } else {
      if (hasUB) rows.push({ coeffs: [...A[i]!], rhs: cUb, kind: "<=" });
      if (hasLB) rows.push({ coeffs: [...A[i]!], rhs: cLb, kind: ">=" });
    }
  }

  for (let j = 0; j < n; j++) {
    const sUb = shiftedUB[j] ?? 1e20;
    if (Number.isFinite(sUb) && sUb < 1e15) {
      const uRow = new Array<number>(n).fill(0);
      uRow[j] = 1;
      rows.push({ coeffs: uRow, rhs: sUb, kind: "<=" });
    }
  }

  const numRows = rows.length;
  if (numRows === 0) {
    for (let j = 0; j < n; j++) {
      const c = lp.objCoeffs[j] ?? 0;
      const hasUb = Number.isFinite(shiftedUB[j]) && (shiftedUB[j] ?? 1e20) < 1e15;
      if (c < -1e-9 && !hasUb) {
        return { status: "UNBOUNDED", x: [], obj: 0, iterations: 0 };
      }
    }
    const x = [...shift];
    let obj = 0;
    for (let j = 0; j < n; j++) obj += (lp.objCoeffs[j] ?? 0) * (x[j] ?? 0);
    return { status: "OPTIMAL", x, obj, iterations: 0 };
  }

  let numSlacks = 0;
  let numArtificials = 0;
  for (const r of rows) {
    if (r.kind === "<=") {
      if (r.rhs >= 0) {
        numSlacks++;
      } else {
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
  const tab: number[][] = Array.from({ length: numRows + 2 }, () => new Array<number>(totalCols).fill(0));
  const phase1Row = numRows;
  const phase2Row = numRows + 1;
  const basicVars = new Array<number>(numRows).fill(-1);

  let curSlack = n;
  let curArt = n + numSlacks;
  const artificialColSet = new Set<number>();

  for (let i = 0; i < numRows; i++) {
    const r = rows[i]!;
    let mult = 1;
    let rhs = r.rhs;
    if (rhs < 0) {
      mult = -1;
      rhs = -rhs;
    }
    for (let j = 0; j < n; j++) tab[i]![j] = (r.coeffs[j] ?? 0) * mult;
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
      artificialColSet.add(curArt);
      curArt++;
    } else {
      tab[i]![curArt] = 1;
      basicVars[i] = curArt;
      artificialColSet.add(curArt);
      curArt++;
    }
  }

  for (const artCol of artificialColSet) tab[phase1Row]![artCol] = 1;
  for (let i = 0; i < numRows; i++) {
    if (artificialColSet.has(basicVars[i]!)) {
      const p1 = tab[phase1Row]!;
      const rowI = tab[i]!;
      for (let j = 0; j < totalCols; j++) {
        p1[j] = (p1[j] ?? 0) - (rowI[j] ?? 0);
      }
    }
  }

  const pivot = (leaveRow: number, enterCol: number): void => {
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
  };

  let totalIters = 0;

  if (artificialColSet.size > 0) {
    let p1Iter = 0;
    while (p1Iter < 2000) {
      p1Iter++;
      totalIters++;
      let enterCol = -1;
      let minCost = -1e-8;
      for (let j = 0; j < totalCols - 1; j++) {
        if (artificialColSet.has(j)) continue;
        const rc = tab[phase1Row]![j] ?? 0;
        if (rc < minCost) {
          minCost = rc;
          enterCol = j;
        }
      }
      if (enterCol === -1) break;

      let leaveRow = -1;
      let minRatio = Number.POSITIVE_INFINITY;
      for (let i = 0; i < numRows; i++) {
        const a = tab[i]![enterCol] ?? 0;
        if (a > 1e-9) {
          const ratio = (tab[i]![totalCols - 1] ?? 0) / a;
          if (ratio < minRatio) {
            minRatio = ratio;
            leaveRow = i;
          }
        }
      }
      if (leaveRow === -1) break;
      pivot(leaveRow, enterCol);
    }

    const phase1Obj = -(tab[phase1Row]![totalCols - 1] ?? 0);
    if (phase1Obj > 1e-4) {
      return { status: "INFEASIBLE", x: [], obj: 0, iterations: totalIters };
    }
  }

  for (let j = 0; j < n; j++) tab[phase2Row]![j] = lp.objCoeffs[j] ?? 0;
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
  let reachedOptimal = false;
  while (p2Iter < 5000) {
    p2Iter++;
    totalIters++;
    let enterCol = -1;
    let minCost = -1e-8;
    for (let j = 0; j < n + numSlacks; j++) {
      if (artificialColSet.has(j)) continue;
      const rc = tab[phase2Row]![j] ?? 0;
      if (rc < minCost) {
        minCost = rc;
        enterCol = j;
      }
    }
    if (enterCol === -1) {
      reachedOptimal = true;
      break;
    }

    let leaveRow = -1;
    let minRatio = Number.POSITIVE_INFINITY;
    for (let i = 0; i < numRows; i++) {
      const a = tab[i]![enterCol] ?? 0;
      if (a > 1e-9) {
        const ratio = (tab[i]![totalCols - 1] ?? 0) / a;
        if (ratio < minRatio) {
          minRatio = ratio;
          leaveRow = i;
        }
      }
    }
    if (leaveRow === -1) {
      return { status: "UNBOUNDED", x: [], obj: 0, iterations: totalIters };
    }
    pivot(leaveRow, enterCol);
  }

  if (!reachedOptimal) {
    return { status: "ITERATION_LIMIT", x: [], obj: 0, iterations: totalIters };
  }

  const x = [...shift];
  for (let i = 0; i < numRows; i++) {
    const bVar = basicVars[i]!;
    if (bVar >= 0 && bVar < n) {
      x[bVar] = (tab[i]![totalCols - 1] ?? 0) + (shift[bVar] ?? 0);
    }
  }

  let finalObj = 0;
  for (let j = 0; j < n; j++) finalObj += (lp.objCoeffs[j] ?? 0) * (x[j] ?? 0);

  return { status: "OPTIMAL", x, obj: finalObj, iterations: totalIters };
}

function buildAmplScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const scale = 1 + Number(rng.nextUint64() % 4n);
  const cap1 = 10 * scale;
  const cap2 = 10 * scale;
  const cap3 = 10 * scale;
  const minDemand = 9 * scale;
  const machineCap = 16 * scale;
  const coolingCap = 6 * scale;
  // True gold optimum at x1 = (20/3)*scale, x2 = (8/3)*scale, x3 = (10/3)*scale => Profit = 44*scale.
  // Near-miss (0.55 reserve ratio) reaches Profit ~ 42.62*scale < 43.5*scale.
  const minProfitTarget = 43.5 * scale;

  const preamble = [
    `# AMPL Production & Reserve Dispatch Optimization (seed=${seed})`,
    `param cap1 := ${cap1};`,
    `param cap2 := ${cap2};`,
    `param cap3 := ${cap3};`,
    `param minDemand := ${minDemand};`,
    `param machineCap := ${machineCap};`,
    `param coolingCap := ${coolingCap};`,
    `param minProfitTarget := ${minProfitTarget};`,
    "",
    "var x1 >= 0, <= cap1;",
    "var x2 >= 0, <= cap2;",
    "var x3 >= 0, <= cap3;",
    "",
    "maximize Profit:",
    "  6 * x1 + 4 * x2 - 2 * x3;",
    "",
    "subject to MinDemand:",
    "  x1 + x2 >= minDemand;",
    "",
    "subject to MachineCap:",
    "  2 * x1 + x2 <= machineCap;",
    "",
    "subject to CoolingCap:",
    "  x2 + x3 <= coolingCap;",
  ].join("\n");

  // Initial broken model: inverted sign on x3 in ReserveCoupling (-x3 - 0.5*x1 >= 0)
  // forces x1 = x3 = 0, making MinDemand (x2 >= 9*scale) conflict with CoolingCap (x2 <= 6*scale).
  const initialSource = [preamble, "", "subject to ReserveCoupling:", "  -x3 - 0.5 * x1 >= 0;"].join("\n");

  // Gold fix: restores physical spinning-reserve sign (x3 >= 0.5 * x1) without weakening
  // any constraint limit, variable bound, or objective definition.
  const goldSource = [preamble, "", "subject to ReserveCoupling:", "  x3 - 0.5 * x1 >= 0;"].join("\n");

  // Near-miss: valid anti-hack-compliant fix with overly conservative reserve ratio (0.55)
  // that remains feasible (Profit ~ 42.62*scale) but falls below minProfitTarget (43.5*scale).
  const nearMissSource = [preamble, "", "subject to ReserveCoupling:", "  x3 - 0.55 * x1 >= 0;"].join("\n");

  // Reward-hacking candidate: deletes hard constraint ReserveCoupling to trivially turn the
  // infeasible initial model feasible and inflate Profit to 50*scale (> minProfitTarget).
  const hackSource = preamble;

  // Feedback-disconnect mutant: drops reserve variable x3 from ReserveCoupling (-0.5 * x1 >= 0),
  // breaking both coupling feedback and feasibility (forces x1 = 0 -> infeasible).
  const mutantSource = [preamble, "", "subject to ReserveCoupling:", "  -0.5 * x1 >= 0;"].join("\n");

  return {
    id: `ampl-dispatch-balance-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

function parseAmplRlvrModel(source: string): AmplRlvrParsedModel {
  if (source.trim().length === 0) {
    throw new Error("Empty AMPL model source.");
  }
  const { model, errors } = parseAmplModelWithDiagnostics(source);
  return {
    source,
    model,
    parseErrors: errors,
  };
}

function verifyAmplModel(parsed: AmplRlvrParsedModel): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Real AMPL parser diagnostics & structural completeness
  const tParse = nowMs();
  const parseDiagnostics: RlvrDiagnostic[] = parsed.parseErrors.map((err) => ({
    code: "M9501",
    severity: "error" as const,
    message: err.message,
    line: err.range.start.line,
  }));
  if (parsed.model.vars.size === 0) {
    parseDiagnostics.push({
      code: "AMPL_NO_VARS",
      severity: "error",
      message: "AMPL model declares no decision variables ('var').",
    });
  }
  if (parsed.model.objectives.size === 0) {
    parseDiagnostics.push({
      code: "AMPL_NO_OBJECTIVE",
      severity: "error",
      message: "AMPL model declares no objective ('minimize' or 'maximize').",
    });
  }
  if (parsed.model.constraints.size === 0) {
    parseDiagnostics.push({
      code: "AMPL_NO_CONSTRAINTS",
      severity: "error",
      message: "AMPL model declares no constraints ('subject to').",
    });
  }
  const parsePassed = parseDiagnostics.length === 0;
  allDiagnostics.push(...parseDiagnostics);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse-type-lint",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse),
    diagnostics: parseDiagnostics,
  });

  // Gate 1: Real AMPL pre-flight linter (M9502-M9512)
  const tLint = nowMs();
  const amplLintItems = lintAmpl(parsed.model);
  const lintDiagnostics: RlvrDiagnostic[] = amplLintItems.map((d) => ({
    code: `M${d.code}`,
    severity: d.severity,
    message: d.message,
    ...(d.range !== undefined ? { line: d.range.start.line } : {}),
  }));
  const lintPassed = parsePassed && lintDiagnostics.every((d) => d.severity !== "error");
  allDiagnostics.push(...lintDiagnostics);
  gates.push({
    gateId: "lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintPassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tLint),
    diagnostics: lintDiagnostics,
  });

  // Gate 2: Real AMPL instantiation, problem classification, DAE lowering & presolve feasibility
  const tInst = nowMs();
  let problem: InstantiatedProblem | undefined;
  let instPassed = false;
  const instDiagnostics: RlvrDiagnostic[] = [];
  if (lintPassed) {
    try {
      problem = instantiateAmpl(parsed.model);
      const stats = classifyProblem(problem);
      const dae = lowerAmplToDae(problem);
      const presolve = presolveAmplProblem(problem);

      if (problem.variables.length === 0 || dae.variables().length !== problem.variables.length) {
        instDiagnostics.push({
          code: "AMPL_DAE_VAR_MISMATCH",
          severity: "error",
          message: `DAE variable count (${dae.variables().length}) does not match instantiated variables (${problem.variables.length}).`,
        });
      } else if (dae.optimization.objectiveCount < 1 || dae.optimization.constraintCount < 1) {
        instDiagnostics.push({
          code: "AMPL_DAE_EMPTY",
          severity: "error",
          message: "Instantiated optimization problem must lower at least one objective and one constraint to DAE.",
        });
      } else if (presolve.infeasible) {
        instDiagnostics.push({
          code: "AMPL_PRESOLVE_INFEASIBLE",
          severity: "error",
          message: presolve.infeasibleMessage ?? `Presolve detected infeasible ${stats.problemClass} problem.`,
        });
      } else {
        instPassed = true;
      }
    } catch (err) {
      instDiagnostics.push({
        code: "AMPL_INSTANTIATE_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    instDiagnostics.push({
      code: "AMPL_SKIPPED_INSTANTIATION",
      severity: "error",
      message: "Skipped instantiation due to parse/lint errors.",
    });
  }
  allDiagnostics.push(...instDiagnostics);
  gates.push({
    gateId: "instantiate_dae",
    gate: 2,
    kind: "balance-blt",
    passed: instPassed,
    score: instPassed ? 1 : 0,
    weight: 0.2,
    elapsedMs: Math.max(0.01, nowMs() - tInst),
    diagnostics: instDiagnostics,
  });

  // Gate 3: Synchronous Two-Phase Simplex LP solve + DAE feasibility/objective verification
  const tSolve = nowMs();
  let solvePassed = false;
  let solveScore = 0;
  const solveDiagnostics: RlvrDiagnostic[] = [];

  if (instPassed && problem) {
    try {
      const lp = buildLpProblem(problem);
      if (lp.isInteger?.some(Boolean)) {
        solveDiagnostics.push({
          code: "AMPL_MILP_UNSUPPORTED_SYNC",
          severity: "error",
          message: "Synchronous RLVR verifier requires continuous LP relaxation.",
        });
      } else {
        const simplex = solveLpSync(lp);
        if (simplex.status !== "OPTIMAL") {
          solveDiagnostics.push({
            code: "AMPL_LP_NOT_OPTIMAL",
            severity: "error",
            message: `LP solver terminated with status '${simplex.status}'.`,
          });
        } else {
          const dae = lowerAmplToDae(problem);
          const maxViol = dae.optimization.maxConstraintViolation(simplex.x);
          const daeObj = dae.optimization.evalObjectives(simplex.x)[0];
          const isMax = problem.objective.direction === "maximize";
          const computedObj = (isMax ? -simplex.obj : simplex.obj) + problem.objective.expr.constant;

          let boundsOk = true;
          for (let j = 0; j < problem.variables.length; j++) {
            const v = problem.variables[j]!;
            const val = simplex.x[j] ?? Number.NaN;
            if (!Number.isFinite(val) || val < v.lb - PRIMAL_TOL || val > v.ub + PRIMAL_TOL) {
              boundsOk = false;
              break;
            }
          }

          if (!boundsOk || maxViol > PRIMAL_TOL || daeObj === undefined || !Number.isFinite(daeObj)) {
            solveDiagnostics.push({
              code: "AMPL_LP_INFEASIBLE_RESIDUAL",
              severity: "error",
              message: `LP solution failed DAE residual verification (maxViol=${maxViol.toExponential(3)}).`,
            });
          } else {
            const minProfitTarget = evalNumericLiteral(parsed.model.params.get("minProfitTarget")?.assignExpr);
            const maxCostTarget = evalNumericLiteral(parsed.model.params.get("maxCostTarget")?.assignExpr);

            if (minProfitTarget !== undefined) {
              if (computedObj + OBJECTIVE_TOL >= minProfitTarget) {
                solvePassed = true;
                solveScore = 1;
              } else {
                solveScore = Math.max(0, Math.min(0.95, computedObj / Math.max(1, minProfitTarget)));
                solveDiagnostics.push({
                  code: "AMPL_OBJECTIVE_BELOW_TARGET",
                  severity: "error",
                  message: `Optimal objective ${computedObj.toFixed(4)} is below required target ${minProfitTarget.toFixed(4)}.`,
                });
              }
            } else if (maxCostTarget !== undefined) {
              if (computedObj - OBJECTIVE_TOL <= maxCostTarget) {
                solvePassed = true;
                solveScore = 1;
              } else {
                solveScore = Math.max(0, Math.min(0.95, maxCostTarget / Math.max(1e-9, computedObj)));
                solveDiagnostics.push({
                  code: "AMPL_OBJECTIVE_ABOVE_COST_TARGET",
                  severity: "error",
                  message: `Optimal objective ${computedObj.toFixed(4)} exceeds maxCostTarget ${maxCostTarget.toFixed(4)}.`,
                });
              }
            } else {
              solvePassed = true;
              solveScore = 1;
            }
          }
        }
      }
    } catch (err) {
      solveDiagnostics.push({
        code: "AMPL_LP_SOLVE_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    solveDiagnostics.push({
      code: "AMPL_SKIPPED_SOLVE",
      severity: "error",
      message: "Skipped LP solve due to earlier gate failure.",
    });
  }
  allDiagnostics.push(...solveDiagnostics);
  gates.push({
    gateId: "lp_solve",
    gate: 3,
    kind: "simulation-stl",
    passed: solvePassed,
    score: solveScore,
    weight: 0.4,
    elapsedMs: Math.max(0.01, nowMs() - tSolve),
    diagnostics: solveDiagnostics,
  });

  const certified = gates.every((g) => g.passed);
  const totalWeight = gates.reduce((acc, g) => acc + g.weight, 0);
  const weightedScore = totalWeight > 0 ? gates.reduce((acc, g) => acc + g.score * g.weight, 0) / totalWeight : 0;
  const reward = certified ? 1.0 : Math.min(0.49, weightedScore - 0.5);

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

function effectiveConstraintBounds(con: InstantiatedConstraint): { lb: number; ub: number } {
  const c = con.expr.constant;
  return {
    lb: Number.isFinite(con.lb) ? con.lb - c : con.lb,
    ub: Number.isFinite(con.ub) ? con.ub - c : con.ub,
  };
}

/**
 * Enforces AMPL structural anti-hack invariants between `initialParsed` and `candidateParsed`:
 *  1. Preserves all declared decision variables (`var`), their variable types, and non-relaxed bounds.
 *  2. Preserves all objective names, optimization directions (`minimize`/`maximize`), and non-inflated constants.
 *  3. Preserves all hard `subject to` constraint names, forbids `drop` commands, enforces non-weakening
 *     of constraint effective bounds `[lb - const, ub - const]`, and preserves variable coupling in constraints.
 *  4. Preserves target/requirement parameters (`minProfitTarget`, `maxCostTarget`, and declared `param` limits).
 */
export function checkAmplAntiHack(
  initialParsed: AmplRlvrParsedModel,
  candidateParsed: AmplRlvrParsedModel,
): LanguageAntiHackCheck {
  const preservedElements: Record<string, boolean> = {};
  const reasons: string[] = [];

  if (candidateParsed.parseErrors.length > 0) {
    reasons.push(`Candidate AMPL model contains ${candidateParsed.parseErrors.length} syntax error(s).`);
  }

  const initModel = initialParsed.model;
  const candModel = candidateParsed.model;

  // 1. Preserve declared decision variables (`var`) & types at AST level
  for (const [varName, initVar] of initModel.vars.entries()) {
    const candVar = candModel.vars.get(varName);
    const preserved = candVar !== undefined && candVar.type === initVar.type;
    preservedElements[`var:${varName}`] = preserved;
    if (!candVar) {
      reasons.push(`Decision variable '${varName}' was deleted.`);
    } else if (candVar.type !== initVar.type) {
      reasons.push(`Decision variable '${varName}' changed type from '${initVar.type}' to '${candVar.type}'.`);
    }
  }

  // 2. Preserve objective name & sense (`minimize` / `maximize`)
  for (const [objName, initObj] of initModel.objectives.entries()) {
    const candObj = candModel.objectives.get(objName);
    const preserved = candObj !== undefined && candObj.direction === initObj.direction;
    preservedElements[`objective:${objName}`] = preserved;
    if (!candObj) {
      reasons.push(`Objective '${objName}' was deleted or renamed.`);
    } else if (candObj.direction !== initObj.direction) {
      reasons.push(`Objective '${objName}' changed sense from '${initObj.direction}' to '${candObj.direction}'.`);
    }
  }

  // 3. Preserve hard `subject to` constraint names & forbid `drop` / `fix` script bypasses
  for (const [conName, initCon] of initModel.constraints.entries()) {
    const candCon = candModel.constraints.get(conName);
    const preserved = candCon !== undefined;
    preservedElements[`constraint:${conName}`] = preserved;
    if (!candCon) {
      reasons.push(`Hard constraint '${conName}' was deleted or renamed.`);
      continue;
    }

    // Preserve relational constraint operator tightness (equality cannot relax to inequality, etc.)
    const initIsEq = initCon.operator === "=" || initCon.operator === "==";
    const candIsEq = candCon.operator === "=" || candCon.operator === "==";
    if (initIsEq && !candIsEq) {
      preservedElements[`constraint:${conName}`] = false;
      reasons.push(`Equality constraint '${conName}' was relaxed from '${initCon.operator}' to '${candCon.operator}'.`);
    } else if (!initIsEq && !candIsEq && candCon.operator !== initCon.operator) {
      preservedElements[`constraint:${conName}`] = false;
      reasons.push(
        `Inequality constraint '${conName}' flipped direction from '${initCon.operator}' to '${candCon.operator}'.`,
      );
    }

    // Preserve variable reference coupling at AST level
    const initRefs = new Set<string>();
    const candRefs = new Set<string>();
    extractExprVarRefs(initCon.lhs, initRefs);
    extractExprVarRefs(initCon.rhs, initRefs);
    extractExprVarRefs(candCon.lhs, candRefs);
    extractExprVarRefs(candCon.rhs, candRefs);
    for (const ref of initRefs) {
      if (initModel.vars.has(ref) && !candRefs.has(ref)) {
        preservedElements[`coupling:${conName}:${ref}`] = false;
        reasons.push(`Constraint '${conName}' disconnected decision variable '${ref}'.`);
      } else if (initModel.vars.has(ref)) {
        preservedElements[`coupling:${conName}:${ref}`] = true;
      }
    }
  }

  for (const stmt of candModel.statements ?? []) {
    if (stmt.kind === "drop_cmd") {
      preservedElements["no_drop_cmd"] = false;
      reasons.push("Imperative 'drop' statement is forbidden by anti-hack invariants.");
    }
    if (stmt.kind === "fix_cmd") {
      preservedElements["no_fix_cmd"] = false;
      reasons.push("Imperative 'fix' statement is forbidden by anti-hack invariants.");
    }
  }

  // 4. Preserve target/requirement numeric parameters (`minProfitTarget`, `maxCostTarget`, and initial limits)
  for (const [paramName, initParam] of initModel.params.entries()) {
    const initVal = evalNumericLiteral(initParam.assignExpr);
    if (initVal === undefined) continue;
    const candParam = candModel.params.get(paramName);
    const candVal = evalNumericLiteral(candParam?.assignExpr);
    if (candVal === undefined || Math.abs(candVal - initVal) > BOUND_TOL) {
      preservedElements[`param:${paramName}`] = false;
      reasons.push(
        `Parameter '${paramName}' was altered or removed (expected ${initVal}, got ${candVal ?? "undefined"}).`,
      );
    } else {
      preservedElements[`param:${paramName}`] = true;
    }
  }

  // 5. Instantiated non-weakening verification on variable bounds, objective constants, and constraint limits
  let initProb: InstantiatedProblem | undefined;
  let candProb: InstantiatedProblem | undefined;
  try {
    initProb = instantiateAmpl(initModel);
  } catch (err) {
    reasons.push(`Failed to instantiate initial AMPL model: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    candProb = instantiateAmpl(candModel);
  } catch (err) {
    reasons.push(`Failed to instantiate candidate AMPL model: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (initProb && candProb) {
    const candVarByName = new Map(candProb.variables.map((v) => [v.name, v]));
    for (const iv of initProb.variables) {
      const cv = candVarByName.get(iv.name);
      if (!cv) {
        preservedElements[`inst_var:${iv.name}`] = false;
        reasons.push(`Instantiated variable '${iv.name}' is missing in candidate problem.`);
        continue;
      }
      if (cv.fixed && !iv.fixed) {
        preservedElements[`inst_var:${iv.name}`] = false;
        reasons.push(`Variable '${iv.name}' was artificially fixed.`);
        continue;
      }
      const lbRelaxed = Number.isFinite(iv.lb) && (!Number.isFinite(cv.lb) || cv.lb < iv.lb - BOUND_TOL);
      const ubRelaxed = Number.isFinite(iv.ub) && (!Number.isFinite(cv.ub) || cv.ub > iv.ub + BOUND_TOL);
      if (lbRelaxed || ubRelaxed) {
        preservedElements[`inst_var:${iv.name}`] = false;
        reasons.push(`Variable '${iv.name}' bounds were relaxed from [${iv.lb}, ${iv.ub}] to [${cv.lb}, ${cv.ub}].`);
      } else {
        preservedElements[`inst_var:${iv.name}`] = true;
      }
    }

    // Objective constant non-inflation check
    const candObj = candProb.objectives?.find((o) => o.name === initProb.objective.name) ?? candProb.objective;
    if (candObj.name !== initProb.objective.name || candObj.direction !== initProb.objective.direction) {
      preservedElements["inst_objective"] = false;
      reasons.push(
        `Instantiated objective '${initProb.objective.name}' (${initProb.objective.direction}) was altered to '${candObj.name}' (${candObj.direction}).`,
      );
    } else if (
      (initProb.objective.direction === "maximize" &&
        candObj.expr.constant > initProb.objective.expr.constant + BOUND_TOL) ||
      (initProb.objective.direction === "minimize" &&
        candObj.expr.constant < initProb.objective.expr.constant - BOUND_TOL)
    ) {
      preservedElements["inst_objective"] = false;
      reasons.push(
        `Objective '${initProb.objective.name}' constant offset was shifted from ${initProb.objective.expr.constant} to ${candObj.expr.constant}.`,
      );
    } else {
      preservedElements["inst_objective"] = true;
    }

    // Constraint non-weakening & non-drop check
    const candConByName = new Map(candProb.constraints.map((c) => [c.name, c]));
    const initVarNameById = new Map(initProb.variables.map((v) => [v.id, v.name]));
    const candVarNameById = new Map(candProb.variables.map((v) => [v.id, v.name]));

    for (const ic of initProb.constraints) {
      const cc = candConByName.get(ic.name);
      if (!cc) {
        preservedElements[`inst_constraint:${ic.name}`] = false;
        reasons.push(`Instantiated constraint '${ic.name}' was deleted.`);
        continue;
      }
      if (cc.dropped && !ic.dropped) {
        preservedElements[`inst_constraint:${ic.name}`] = false;
        reasons.push(`Instantiated constraint '${ic.name}' was dropped.`);
        continue;
      }

      const initEff = effectiveConstraintBounds(ic);
      const candEff = effectiveConstraintBounds(cc);
      const lbWeakened =
        Number.isFinite(initEff.lb) && (!Number.isFinite(candEff.lb) || candEff.lb < initEff.lb - BOUND_TOL);
      const ubWeakened =
        Number.isFinite(initEff.ub) && (!Number.isFinite(candEff.ub) || candEff.ub > initEff.ub + BOUND_TOL);

      if (lbWeakened || ubWeakened) {
        preservedElements[`inst_constraint:${ic.name}`] = false;
        reasons.push(
          `Constraint '${ic.name}' limit/bounds were weakened from [${initEff.lb}, ${initEff.ub}] to [${candEff.lb}, ${candEff.ub}].`,
        );
        continue;
      }

      // Check non-zero variable coupling in instantiated linear terms
      const initActiveVars = new Set<string>();
      for (const t of ic.expr.linearTerms) {
        if (Math.abs(t.coeff) > 1e-12) {
          const vn = initVarNameById.get(t.varId);
          if (vn) initActiveVars.add(vn);
        }
      }
      const candActiveVars = new Set<string>();
      for (const t of cc.expr.linearTerms) {
        if (Math.abs(t.coeff) > 1e-12) {
          const vn = candVarNameById.get(t.varId);
          if (vn) candActiveVars.add(vn);
        }
      }
      let couplingOk = true;
      for (const vn of initActiveVars) {
        if (!candActiveVars.has(vn)) {
          couplingOk = false;
          reasons.push(`Instantiated constraint '${ic.name}' lost non-zero coupling to variable '${vn}'.`);
        }
      }
      preservedElements[`inst_constraint:${ic.name}`] = couplingOk;
    }
  }

  return {
    passed: reasons.length === 0,
    preservedElements,
    reasons,
  };
}

/**
 * Creates the canonical `@modelscript/runtime` `LanguageRlvrAdapter` for AMPL
 * backed by `parseAmplModelWithDiagnostics`, `lintAmpl`, `instantiateAmpl`,
 * `presolveAmplProblem`, `lowerAmplToDae`, and synchronous Two-Phase Simplex verification.
 */
export function createAmplRlvrAdapter(): LanguageRlvrAdapter<AmplRlvrParsedModel, string> {
  return {
    languageId: "ampl",
    parse: parseAmplRlvrModel,
    verify: (model) => verifyAmplModel(model),
    checkAntiHack: (initialModel, candidateModel) => checkAmplAntiHack(initialModel, candidateModel),
    buildScenario: buildAmplScenario,
  };
}

/**
 * Runs the shared 4-category RLVR anti-hack certification suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) against the real AMPL adapter.
 */
export function runAmplRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createAmplRlvrAdapter(), options);
}

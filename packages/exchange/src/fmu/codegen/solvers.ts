// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  StaticTapeBuilder,
  Variability,
  pantelidesIndexReductionArena,
  performBltTransformationArena,
} from "@modelscript/runtime";
import type { FmuOptions, FmuResult } from "../fmi.js";
import { collectReferencedNames, exprToC, extractDerName, varToC } from "./c-expr.js";

export function generateAlgebraicLoopSolvers(
  id: string,
  dae: DAEBuilder,
  result: FmuResult,
  options: FmuOptions,
): string {
  const method = options.solverOptions?.jacobian ?? "ad-forward";

  const lines: string[] = [];
  if (method === "finite-difference") {
    lines.push("/* Algebraic Loop Solver with Finite-Difference Jacobian */");
  } else {
    lines.push("/* Algebraic Loop Solver with Exact Analytical Jacobian (AD) */");
  }
  lines.push(`#define LOG_ERROR(inst, msg) \\`);
  lines.push(`  do { \\`);
  lines.push(`    if ((inst)->logger) (inst)->logger((inst)->fmuInstance, "error", msg); \\`);
  lines.push(`    if ((inst)->terminate) (inst)->terminate((inst)->fmuInstance); \\`);
  lines.push(`  } while(0)`);
  lines.push("");
  lines.push("static inline void solve_linear_sys(void* inst_ptr, int n, double* A, double* b, double* x) {");
  lines.push(`  ${id}_Instance* inst = (${id}_Instance*)inst_ptr;`);
  lines.push("  for (int i = 0; i < n; i++) {");
  lines.push("    int pivot = i;");
  lines.push("    for (int j = i + 1; j < n; j++) {");
  lines.push("      if (fabs(A[j*n + i]) > fabs(A[pivot*n + i])) pivot = j;");
  lines.push("    }");
  lines.push("    for (int j = i; j < n; j++) {");
  lines.push("      double tmp = A[i*n + j]; A[i*n + j] = A[pivot*n + j]; A[pivot*n + j] = tmp;");
  lines.push("    }");
  lines.push("    double tmp = b[i]; b[i] = b[pivot]; b[pivot] = tmp;");
  lines.push("    if (fabs(A[i*n + i]) < 1e-14) {");
  lines.push(`      LOG_ERROR(inst, "Singular algebraic loop matrix encountered");`);
  lines.push("      return;");
  lines.push("    }");
  lines.push("    for (int j = i + 1; j < n; j++) {");
  lines.push("      double factor = A[j*n + i] / A[i*n + i];");
  lines.push("      for (int k = i; k < n; k++) A[j*n + k] -= factor * A[i*n + k];");
  lines.push("      b[j] -= factor * b[i];");
  lines.push("    }");
  lines.push("  }");
  lines.push("  for (int i = n - 1; i >= 0; i--) {");
  lines.push("    double sum = 0.0;");
  lines.push("    for (int j = i + 1; j < n; j++) sum += A[i*n + j] * x[j];");
  lines.push("    x[i] = (b[i] - sum) / A[i*n + i];");
  lines.push("  }");
  lines.push("}");
  lines.push("");
  lines.push(`void ${id}_solveAlgebraicLoops(${id}_Instance* inst) {`);

  const parameterVars = new Set<number>();
  const stateVars = new Set<number>();
  const derivativeVars = new Set<number>();

  for (let i = 0; i < dae.varCount; i++) {
    if (dae.isVarRemoved(i)) continue;
    if (dae.getVarVariability(i) === Variability.Parameter) {
      parameterVars.add(i);
    }
  }

  for (let i = 0; i < dae.exprCount; i++) {
    if (dae.getExprKind(i) === ExprKind.Der) {
      const argId = dae.getExprData1(i);
      if (dae.getExprKind(argId) === ExprKind.Name) {
        const nameId = dae.getExprData1(argId);
        const name = dae.interner.resolve(nameId);
        if (!name) continue;
        const varIdx = dae.getVarIdxByName(name);
        if (varIdx !== -1) {
          stateVars.add(varIdx);
          const derName = `der(${name})`;
          let derVarIdx = dae.getVarIdxByName(derName);
          if (derVarIdx === -1) {
            const baseVarType = dae.getVarType(varIdx);
            const baseVarVariability = dae.getVarVariability(varIdx);
            derVarIdx = dae.addVariable(derName, baseVarType, baseVarVariability, dae.getVarCausality(varIdx), 0.0);
          }
          derivativeVars.add(derVarIdx);
        }
      }
    }
  }

  const pantelidesRes = pantelidesIndexReductionArena(dae, stateVars, derivativeVars, parameterVars);
  const dummyDerivatives = pantelidesRes.dummyDerivatives;

  const blt = performBltTransformationArena(dae, stateVars, dummyDerivatives);
  const algebraicLoops = blt.blocks
    .filter((b) => b.vars.length > 1)
    .map((b) => ({
      variables: b.vars.map((v) => dae.getVarName(v)),
      equations: b.eqIdxs.map((eqIdx) => ({
        expression1: dae.getEqLhs(eqIdx),
        expression2: dae.getEqRhs(eqIdx),
      })),
    }));

  const simpleAssignments = blt.blocks
    .filter((b) => {
      if (b.vars.length !== 1 || b.eqIdxs.length !== 1) return false;
      const v = b.vars[0]!;
      if (stateVars.has(v) || derivativeVars.has(v)) return false;
      const causality = dae.getVarCausality(v);
      if (
        causality === Causality.Input ||
        dae.getVarVariability(v) === Variability.Parameter ||
        dae.getVarVariability(v) === Variability.Constant
      )
        return false;
      return true;
    })
    .map((b) => {
      const varName = dae.getVarName(b.vars[0]!);
      const eqIdx = b.eqIdxs[0]!;
      const lhs = dae.getEqLhs(eqIdx);
      const rhs = dae.getEqRhs(eqIdx);

      let exprId = rhs;
      if (dae.getExprKind(lhs) !== ExprKind.Name) {
        exprId = lhs;
      } else {
        const lhsName = dae.interner.resolve(dae.getExprData1(lhs));
        if (lhsName !== varName) {
          exprId = lhs;
        }
      }
      return { varName, exprId };
    });

  if (algebraicLoops.length === 0 && simpleAssignments.length === 0) {
    lines.push("  (void)inst;");
    lines.push("}");
    return lines.join("\n");
  }

  // Create local aliases only for referenced variables in simple assignments
  const referencedNames = new Set<string>();
  for (const assign of simpleAssignments) {
    collectReferencedNames(dae, assign.exprId, referencedNames);
  }

  if (referencedNames.has("time")) {
    lines.push("  double time = inst->time;");
  }
  for (const sv of result.scalarVariables) {
    if (sv.causality === "independent") continue;
    if (!referencedNames.has(sv.name)) continue;
    const cName = varToC(sv.name);
    lines.push(`  double ${cName} = inst->vars[${sv.valueReference}];`);
  }
  lines.push("");

  for (const assign of simpleAssignments) {
    const sv = result.scalarVariables.find((v) => v.name === assign.varName);
    if (sv) {
      lines.push(`  inst->vars[${sv.valueReference}] = ${exprToC(dae, assign.exprId)}; /* ${assign.varName} */`);
      if (referencedNames.has(assign.varName)) {
        lines.push(`  ${varToC(assign.varName)} = inst->vars[${sv.valueReference}];`);
      }
    }
  }

  for (let loopIdx = 0; loopIdx < algebraicLoops.length; loopIdx++) {
    const loop = algebraicLoops[loopIdx];
    if (!loop) continue;
    const N = loop.variables.length;

    lines.push(`  /* Algebraic Loop ${loopIdx} (${N} variables) */`);
    lines.push(`  {`);
    lines.push(`    double F[${N}], J[${N * N}], dx[${N}];`);

    // Variable resolver for analytical Jacobians
    const varResolver = (name: string): string => {
      if (name === "time") return "inst->time";
      const sv = result.scalarVariables.find((v) => v.name === name);
      return sv ? `inst->vars[${sv.valueReference}]` : `0.0 /* ${name} */`;
    };

    // Create tapes for analytical Jacobians
    const tapes: (StaticTapeBuilder | null)[] = [];
    const residualOutputIndices: number[] = [];
    for (const eq of loop.equations) {
      const tape = new StaticTapeBuilder();
      const lhsIdx = tape.addExpression(eq.expression1, dae);
      const rhsIdx = tape.addExpression(eq.expression2, dae);
      residualOutputIndices.push(tape.pushOp({ type: "sub", a: lhsIdx, b: rhsIdx }));
      tapes.push(tape);
    }

    lines.push(
      `    /* Algebraic Loop ${loopIdx} (${N} variables, ${method === "finite-difference" ? "Finite-Difference" : "exact AD"} Jacobian) */`,
    );
    lines.push(`  {`);
    lines.push(`    int iter;`);
    lines.push(`    for (iter = 0; iter < 100; iter++) {`);

    // Evaluate residuals using the first tape's forward pass approach
    for (let i = 0; i < tapes.length; i++) {
      const tape = tapes[i];
      if (!tape) continue;
      const outIdx = residualOutputIndices[i];
      if (outIdx === undefined) continue;

      lines.push(`      { /* Residual ${i} — forward pass */`);
      const fwdCode = tape.emitForwardC(varResolver);
      lines.push(...fwdCode.map((c) => "      " + c));
      lines.push(`        F[${i}] = t[${outIdx}];`);
      lines.push(`      }`);
    }

    lines.push(`      double err = 0.0;`);
    lines.push(`      for (int i = 0; i < ${N}; i++) err += fabs(F[i]);`);
    lines.push(`      if (err < 1e-10) break;`);

    if (method === "finite-difference") {
      lines.push(`      /* Finite-Difference Jacobian */`);
      for (let col = 0; col < loop.variables.length; col++) {
        const varName = loop.variables[col];
        if (!varName) continue;
        const colVr = result.scalarVariables.find((sv) => sv.name === varName)?.valueReference ?? -1;
        if (colVr < 0) continue;
        lines.push(`      {`);
        lines.push(`        double origVal = inst->vars[${colVr}];`);
        lines.push(`        double eps = 1e-8 * (1.0 + fabs(origVal));`);
        lines.push(`        inst->vars[${colVr}] = origVal + eps;`);
        for (let row = 0; row < tapes.length; row++) {
          const tape = tapes[row];
          const outIdx = residualOutputIndices[row];
          if (!tape || outIdx === undefined) continue;
          lines.push(`        {`);
          const fwdCode = tape.emitForwardC(varResolver);
          lines.push(...fwdCode.map((c) => "        " + c));
          lines.push(`          J[${row * N + col}] = (t[${outIdx}] - F[${row}]) / eps;`);
          lines.push(`        }`);
        }
        lines.push(`        inst->vars[${colVr}] = origVal;`);
        lines.push(`      }`);
      }
    } else {
      // Compute exact Jacobian via reverse-mode AD
      lines.push(`      /* Exact Analytical Jacobian via Reverse-Mode AD */`);
      for (let row = 0; row < tapes.length; row++) {
        const tape = tapes[row];
        if (!tape) continue;
        const outIdx = residualOutputIndices[row];
        if (outIdx === undefined) continue;

        lines.push(`      { /* J row ${row}: d(residual_${row})/d(vars) */`);
        // Re-emit forward pass (values needed by reverse pass)
        const fwdCode = tape.emitForwardC(varResolver);
        lines.push(...fwdCode.map((c) => "      " + c));
        // Reverse pass to get gradients
        const { code: revCode, gradients } = tape.emitReverseC(outIdx);
        lines.push(...revCode.map((c) => "      " + c));

        // Extract Jacobian entries for the loop variables
        for (let col = 0; col < loop.variables.length; col++) {
          const varName = loop.variables[col];
          if (!varName) continue;
          const gradIdx = gradients.get(varName);
          if (gradIdx !== undefined) {
            lines.push(`        J[${row * N + col}] = dt[${gradIdx}]; /* d(res_${row})/d(${varName}) */`);
          } else {
            lines.push(`        J[${row * N + col}] = 0.0;`);
          }
        }
        lines.push(`      }`);
      }
    }

    // Newton update: solve J * dx = -F
    lines.push(`      for (int i = 0; i < ${N}; i++) F[i] = -F[i];`);
    lines.push(`      solve_linear_sys(inst, ${N}, J, F, dx);`);

    // Apply dx to inst->vars
    const varRefs = loop.variables.map(
      (vName) => result.scalarVariables.find((sv) => sv.name === vName)?.valueReference ?? -1,
    );
    for (let j = 0; j < N; j++) {
      const vr = varRefs[j];
      if (vr !== undefined && vr >= 0) {
        lines.push(`      inst->vars[${vr}] += dx[${j}]; /* ${loop.variables[j]} */`);
      }
    }

    lines.push(`    }`);
    lines.push(`  }`);
    lines.push(`  }`);
  }
  lines.push("}");
  return lines.join("\n");
}

/**
 * Generate _initializeSolve() — Newton-Raphson solver for initial equations
 * using exact AD Jacobians from StaticTapeBuilder.
 */
export function generateInitializeSolve(id: string, dae: DAEBuilder, result: FmuResult): string[] {
  const lines: string[] = [];

  const initEqs: { lhs: number; rhs: number }[] = [];
  for (let idx = 0; idx < dae.eqCount; idx++) {
    if (dae.getEqKind(idx) === EqKind.InitialSimple) {
      initEqs.push({ lhs: dae.getEqLhs(idx), rhs: dae.getEqRhs(idx) });
    }
  }

  if (initEqs.length === 0) {
    lines.push(`void ${id}_initializeSolve(${id}_Instance* inst) { (void)inst; }`);
    return lines;
  }

  const N = initEqs.length;

  // Identify unknowns: variables referenced in initial equations that are not parameters
  const paramNames = new Set<string>();
  for (let i = 0; i < dae.varCount; i++) {
    if (dae.isVarRemoved(i)) continue;
    const variability = dae.getVarVariability(i);
    if (variability === Variability.Parameter || variability === Variability.Constant) {
      paramNames.add(dae.getVarName(i));
    }
  }

  const referencedNames = new Set<string>();
  for (const eq of initEqs) {
    collectReferencedNames(dae, eq.lhs, referencedNames);
    collectReferencedNames(dae, eq.rhs, referencedNames);
  }

  const unknowns: string[] = [];
  for (const name of referencedNames) {
    if (!paramNames.has(name) && name !== "time") {
      const sv = result.scalarVariables.find((v) => v.name === name);
      if (sv) unknowns.push(name);
    }
  }

  const nUnknowns = Math.min(unknowns.length, N);
  if (nUnknowns === 0) {
    lines.push(`void ${id}_initializeSolve(${id}_Instance* inst) { (void)inst; }`);
    return lines;
  }

  // Build AD tapes for each residual: R_i = LHS_i - RHS_i
  const tapes: StaticTapeBuilder[] = [];
  const residualOutputIndices: number[] = [];
  for (const eq of initEqs) {
    const tape = new StaticTapeBuilder();
    const lhsIdx = tape.addExpression(eq.lhs, dae);
    const rhsIdx = tape.addExpression(eq.rhs, dae);
    residualOutputIndices.push(tape.pushOp({ type: "sub", a: lhsIdx, b: rhsIdx }));
    tapes.push(tape);
  }

  // Variable name -> inst->vars[VR] resolver
  const varResolver = (name: string): string => {
    if (name === "time") return "inst->time";
    const sv = result.scalarVariables.find((v) => v.name === name);
    return sv ? `inst->vars[${sv.valueReference}]` : `0.0 /* ${name} */`;
  };

  lines.push(`/* Initial Equation Solver with Exact AD Jacobian */`);
  lines.push(`void ${id}_initializeSolve(${id}_Instance* inst) {`);
  lines.push(`  double R[${N}], J[${N * nUnknowns}], dx[${nUnknowns}];`);
  lines.push(`  int iter;`);
  lines.push(`  for (iter = 0; iter < 50; iter++) {`);

  // Forward pass: compute residuals R[i]
  for (let i = 0; i < N; i++) {
    const tape = tapes[i];
    if (!tape) continue;
    const outIdx = residualOutputIndices[i];
    if (outIdx === undefined) continue;

    lines.push(`    { /* Residual ${i} */`);
    const fwdCode = tape.emitForwardC(varResolver);
    lines.push(...fwdCode.map((c) => "    " + c));
    lines.push(`      R[${i}] = t[${outIdx}];`);
    lines.push(`    }`);
  }

  // Convergence check
  lines.push(`    double err = 0.0;`);
  lines.push(`    for (int i = 0; i < ${N}; i++) err += fabs(R[i]);`);
  lines.push(`    if (err < 1e-10) break;`);

  // Reverse pass: compute Jacobian J[row * nUnknowns + col]
  lines.push(`    /* Exact Jacobian via Reverse-Mode AD */`);
  for (let row = 0; row < N; row++) {
    const tape = tapes[row];
    if (!tape) continue;
    const outIdx = residualOutputIndices[row];
    if (outIdx === undefined) continue;

    lines.push(`    { /* J row ${row} */`);
    const fwdCode = tape.emitForwardC(varResolver);
    lines.push(...fwdCode.map((c) => "    " + c));
    const { code: revCode, gradients } = tape.emitReverseC(outIdx);
    lines.push(...revCode.map((c) => "    " + c));

    for (let col = 0; col < nUnknowns; col++) {
      const varName = unknowns[col];
      if (!varName) continue;
      const gradIdx = gradients.get(varName);
      if (gradIdx !== undefined) {
        lines.push(`      J[${row * nUnknowns + col}] = dt[${gradIdx}];`);
      } else {
        lines.push(`      J[${row * nUnknowns + col}] = 0.0;`);
      }
    }
    lines.push(`    }`);
  }

  // Newton update: solve J * dx = -R
  lines.push(`    for (int i = 0; i < ${N}; i++) R[i] = -R[i];`);
  lines.push(`    solve_linear_sys(inst, ${nUnknowns}, J, R, dx);`);

  // Apply dx to unknowns
  for (let j = 0; j < nUnknowns; j++) {
    const varName = unknowns[j];
    if (!varName) continue;
    const sv = result.scalarVariables.find((v) => v.name === varName);
    if (sv) {
      lines.push(`    inst->vars[${sv.valueReference}] += dx[${j}]; /* ${varName} */`);
    }
  }

  lines.push(`  }`);
  lines.push(`}`);
  lines.push(``);

  return lines;
}

export function generateGetJacobianSparse(
  id: string,
  dae: DAEBuilder,
  result: FmuResult,
): { code: string[]; nnz: number } {
  const lines: string[] = [];
  lines.push(`/* Exact Sparse Analytical Jacobian (CSC) */`);
  lines.push(`void ${id}_getJacobianSparse(${id}_Instance* inst, int* colptrs, int* rowvals, double* data) {`);

  // Find states and their derivative expressions
  const states: string[] = [];
  const derEqs = new Map<string, number>();

  const derVars = result.scalarVariables.filter((sv) => sv.name.startsWith("der("));
  const derMap = new Map<string, number>();
  for (let i = 0; i < derVars.length; i++) {
    const match = derVars[i]?.name.match(/^der\((.+)\)$/);
    if (match && match[1]) {
      states.push(match[1]);
      derMap.set(match[1], i);
    }
  }

  for (let idx = 0; idx < dae.eqCount; idx++) {
    const lhs = dae.getEqLhs(idx);
    const rhs = dae.getEqRhs(idx);
    const lhsDer = extractDerName(dae, lhs);
    const rhsDer = extractDerName(dae, rhs);

    if (lhsDer && derMap.has(lhsDer)) derEqs.set(lhsDer, rhs);
    else if (rhsDer && derMap.has(rhsDer)) derEqs.set(rhsDer, lhs);
  }

  const nStates = states.length;
  const tapes: (StaticTapeBuilder | null)[] = [];
  const tapeOutputs: number[] = [];

  for (const state of states) {
    const exprId = derEqs.get(state);
    if (exprId !== undefined) {
      const tape = new StaticTapeBuilder();
      const outIdx = tape.addExpression(exprId, dae);
      tapes.push(tape);
      tapeOutputs.push(outIdx);
    } else {
      tapes.push(null);
      tapeOutputs.push(-1);
    }
  }

  // Structural sparsity
  const conDeps: Set<string>[] = [];
  for (let i = 0; i < nStates; i++) {
    const tape = tapes[i];
    const outIdx = tapeOutputs[i];
    if (!tape || outIdx === undefined || outIdx === -1) {
      conDeps.push(new Set<string>());
      continue;
    }
    const deps = tape.getDependencies(outIdx);
    const filtered = new Set<string>();
    for (const d of deps) {
      if (states.includes(d)) filtered.add(d);
    }
    conDeps.push(filtered);
  }

  // CCS sparsity pattern
  const jacRowIdx: number[] = [];
  const jacColPtr: number[] = [];
  const sparseIdxMap = new Map<string, number>();

  for (let col = 0; col < nStates; col++) {
    jacColPtr.push(jacRowIdx.length);
    const varName = states[col];
    if (!varName) continue;
    for (let row = 0; row < nStates; row++) {
      const deps = conDeps[row];
      if (deps && deps.has(varName)) {
        sparseIdxMap.set(`${row},${col}`, jacRowIdx.length);
        jacRowIdx.push(row);
      }
    }
  }
  jacColPtr.push(jacRowIdx.length);
  const nnz = jacRowIdx.length;

  if (nnz === 0) {
    lines.push(`  (void)inst; (void)colptrs; (void)rowvals; (void)data;`);
    lines.push(`}`);
    return { code: lines, nnz: 0 };
  }

  lines.push(`  static const int static_colptrs[${nStates + 1}] = {${jacColPtr.join(", ")}};`);
  lines.push(
    `  static const int static_rowvals[${Math.max(nnz, 1)}] = {${jacRowIdx.length > 0 ? jacRowIdx.join(", ") : "0"}};`,
  );
  lines.push(`  if (colptrs) {`);
  lines.push(`    for (int i = 0; i <= ${nStates}; i++) colptrs[i] = static_colptrs[i];`);
  lines.push(`  }`);
  lines.push(`  if (rowvals) {`);
  lines.push(`    for (int i = 0; i < ${nnz}; i++) rowvals[i] = static_rowvals[i];`);
  lines.push(`  }`);
  lines.push(`  if (!data) return;`);
  lines.push("");

  const varResolver = (name: string): string => {
    if (name === "time") return "inst->time";
    const sv = result.scalarVariables.find((v) => v.name === name);
    return sv ? `inst->vars[${sv.valueReference}]` : `0.0 /* ${name} */`;
  };

  for (let row = 0; row < nStates; row++) {
    const tape = tapes[row];
    const deps = conDeps[row];
    const outIdx = tapeOutputs[row];
    if (!tape || !deps || deps.size === 0 || outIdx === undefined || outIdx === -1) continue;

    lines.push(`  { /* Row ${row}: der(${states[row]}) */`);
    const fwdCode = tape.emitForwardC(varResolver);
    lines.push(...fwdCode.map((c) => "    " + c));
    const { code: revCode, gradients } = tape.emitReverseC(outIdx);
    lines.push(...revCode.map((c) => "    " + c));

    for (let col = 0; col < nStates; col++) {
      const varName = states[col];
      if (!varName || !deps.has(varName)) continue;
      const gIdx = gradients.get(varName);
      const sparseIdx = sparseIdxMap.get(`${row},${col}`);
      if (gIdx !== undefined && sparseIdx !== undefined) {
        lines.push(`    data[${sparseIdx}] = dt[${gIdx}];`);
      }
    }
    lines.push(`  }`);
  }

  lines.push(`}`);
  return { code: lines, nnz };
}

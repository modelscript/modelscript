// SPDX-License-Identifier: AGPL-3.0-or-later

import { StaticTapeBuilder, evaluateTapeForward, evaluateTapeReverse } from "../../autodiff/wasm_tape.js";
import { DAEBuilder } from "../wasm_dae.js";
import {
  evaluateInitJacobianEntry,
  extractVariableBoundsAndNominal,
  safeEvalInitRuntime,
  solveLinearOrTikhonov,
} from "./helpers.js";
import { runNewton } from "./newton_and_fallbacks.js";
import type {
  ArenaInitSolverResult,
  HomotopyMode,
  HomotopyResult,
  HomotopyStrategy,
  VariableBoundsAndNominal,
} from "./types.js";

interface ContinuationOptions {
  initialStep?: number | undefined;
  maxGrowth?: number | undefined;
  dampingFactor?: number | undefined;
  beforeStep?: ((lambda: number) => void) | undefined;
  afterSolve?: (() => void) | undefined;
}

type ResidualFn = (Ri: number, zRow: number, z0Row: number, lambda: number, row: number, z: number[]) => number;
type JacobianFn = (dRdz: number, row: number, col: number, lambda: number) => number;

function evalTapeSystem(
  tapeData: { ops: StaticTapeBuilder; outputIndex: number }[],
  unknownList: string[],
  nSolve: number,
  env: Map<string, number>,
  z: number[],
  z0: number[],
  lambda: number,
  hResidual: ResidualFn,
  hJacobian?: JacobianFn,
): { H: number[]; flatJ: Float64Array; norm: number; finite: boolean } {
  const nUnknowns = unknownList.length;
  for (let i = 0; i < nUnknowns; i++) {
    const name = unknownList[i];
    if (name) env.set(name, z[i] ?? 0);
  }

  const H = new Array(nSolve).fill(0) as number[];
  const flatJ = new Float64Array(hJacobian ? nSolve * nSolve : 0);
  let norm = 0;

  for (let row = 0; row < nSolve; row++) {
    const td = tapeData[row];
    if (!td) continue;
    const t = evaluateTapeForward(td.ops, env);
    const Ri = t[td.outputIndex] ?? 0;
    if (!Number.isFinite(Ri)) {
      return { H, flatJ, norm: NaN, finite: false };
    }
    const zRow = row < nUnknowns ? (z[row] ?? 0) : 0;
    const z0Row = row < nUnknowns ? (z0[row] ?? 0) : 0;
    const hi = hResidual(Ri, zRow, z0Row, lambda, row, z);
    if (!Number.isFinite(hi)) {
      return { H, flatJ, norm: NaN, finite: false };
    }
    H[row] = hi;
    norm += Math.abs(hi);

    if (hJacobian) {
      const grads = evaluateTapeReverse(td.ops, t, td.outputIndex);
      const rowOffset = row * nSolve;
      for (let col = 0; col < nSolve; col++) {
        const varName = unknownList[col];
        if (!varName) continue;
        const dRdz = grads.get(varName) ?? 0;
        const jVal = hJacobian(dRdz, row, col, lambda);
        flatJ[rowOffset + col] = Number.isFinite(jVal) ? jVal : 0;
      }
    }
  }

  return { H, flatJ, norm, finite: Number.isFinite(norm) };
}

function runHomotopyContinuation(
  tapeData: { ops: StaticTapeBuilder; outputIndex: number }[],
  unknownList: string[],
  nSolve: number,
  env: Map<string, number>,
  startValues: Map<string, number>,
  maxSteps: number,
  strategyName: string,
  hResidual: ResidualFn,
  hJacobian: JacobianFn,
  options?: ContinuationOptions,
): HomotopyResult {
  const result: HomotopyResult = {
    values: new Map<string, number>(),
    iterations: 0,
    residualNorm: Infinity,
    converged: false,
    strategy: strategyName,
  };

  const nUnknowns = unknownList.length;
  const z0 = unknownList.map((name) => startValues.get(name) ?? env.get(name) ?? 0);
  const z = [...z0];

  let lambda = 0;
  let lambdaStep = options?.initialStep ?? 0.1;
  const maxGrowth = options?.maxGrowth ?? 1.5;
  const baseDamping = options?.dampingFactor ?? 1.0;
  const maxTotalIter = maxSteps * 25;
  let totalIter = 0;

  const solveAtLambda = (targetLambda: number): boolean => {
    options?.beforeStep?.(targetLambda);
    const maxNewtonIter = 25;

    for (let iter = 0; iter < maxNewtonIter && totalIter < maxTotalIter; iter++) {
      totalIter++;
      result.iterations = totalIter;

      const evalRes = evalTapeSystem(tapeData, unknownList, nSolve, env, z, z0, targetLambda, hResidual, hJacobian);
      if (!evalRes.finite) {
        result.residualNorm = NaN;
        return false;
      }

      result.residualNorm = evalRes.norm;
      if (evalRes.norm < 1e-10) {
        return true;
      }

      const negH = new Float64Array(nSolve);
      for (let i = 0; i < nSolve; i++) negH[i] = -(evalRes.H[i] ?? 0);
      const lin = solveLinearOrTikhonov(evalRes.flatJ, negH, nSolve, 1e-5);
      const dz = lin.solution;

      let maxRelStep = 0;
      for (let i = 0; i < nSolve; i++) {
        const d = dz[i] ?? NaN;
        if (!Number.isFinite(d)) return false;
        const scale = Math.max(1.0, Math.abs(z[i] ?? 0));
        const rel = Math.abs(d) / scale;
        if (rel > maxRelStep) maxRelStep = rel;
      }

      const initAlpha = maxRelStep > 50.0 ? Math.min(baseDamping, 50.0 / maxRelStep) : baseDamping;
      const minAlpha = Math.min(1e-6, initAlpha * 1e-4);
      const zOrig = [...z];
      let accepted = false;
      let alpha = initAlpha;

      while (alpha >= minAlpha) {
        let candFinite = true;
        for (let i = 0; i < nSolve; i++) {
          const nextVal = (zOrig[i] ?? 0) + alpha * (dz[i] ?? 0);
          if (!Number.isFinite(nextVal) || Math.abs(nextVal) > 1e15) {
            candFinite = false;
            break;
          }
          z[i] = nextVal;
        }
        if (candFinite) {
          const trial = evalTapeSystem(tapeData, unknownList, nSolve, env, z, z0, targetLambda, hResidual);
          if (trial.finite && (trial.norm < 1e-10 || trial.norm <= evalRes.norm * (1 - 1e-4 * alpha))) {
            accepted = true;
            break;
          }
        }
        alpha *= 0.5;
      }

      if (!accepted) {
        for (let i = 0; i < nSolve; i++) z[i] = zOrig[i]!;
        return false;
      }
    }

    const finalCheck = evalTapeSystem(tapeData, unknownList, nSolve, env, z, z0, targetLambda, hResidual);
    if (finalCheck.finite) {
      result.residualNorm = finalCheck.norm;
      return finalCheck.norm < 1e-10;
    }
    return false;
  };

  // Ensure lambda = 0 is solved before advancing along the homotopy path
  const zInitSave = [...z];
  if (!solveAtLambda(0)) {
    for (let i = 0; i < nSolve; i++) z[i] = zInitSave[i]!;
  }

  while (lambda < 1.0 - 1e-12 && totalIter < maxTotalIter) {
    let targetLambda = Math.min(lambda + lambdaStep, 1.0);
    if (1.0 - targetLambda < 1e-6) targetLambda = 1.0;

    const zSaved = [...z];
    const convergedAtLambda = solveAtLambda(targetLambda);

    if (convergedAtLambda) {
      lambda = targetLambda;
      lambdaStep = Math.min(lambdaStep * maxGrowth, 0.5);
    } else {
      for (let i = 0; i < nSolve; i++) z[i] = zSaved[i]!;
      options?.beforeStep?.(lambda);
      lambdaStep *= 0.5;
      if (lambdaStep < 1e-6) break;
    }
  }

  options?.afterSolve?.();

  for (let i = 0; i < nUnknowns; i++) {
    const name = unknownList[i];
    if (name) {
      env.set(name, z[i] ?? 0);
      result.values.set(name, z[i] ?? 0);
    }
  }

  let finalTrueNorm = 0;
  let finalFinite = true;
  for (let row = 0; row < nSolve; row++) {
    const td = tapeData[row];
    if (!td) continue;
    const t = evaluateTapeForward(td.ops, env);
    const Ri = t[td.outputIndex] ?? 0;
    if (!Number.isFinite(Ri)) {
      finalFinite = false;
      break;
    }
    finalTrueNorm += Math.abs(Ri);
  }
  result.residualNorm = finalFinite ? finalTrueNorm : NaN;
  result.converged = lambda >= 1.0 - 1e-10 && finalFinite && finalTrueNorm < 1e-6;

  return result;
}

export class ResidualHomotopy implements HomotopyStrategy {
  name = "residual";

  solve(
    tapeData: { ops: StaticTapeBuilder; outputIndex: number }[],
    unknownList: string[],
    nSolve: number,
    env: Map<string, number>,
    startValues: Map<string, number>,
    maxSteps: number,
  ): HomotopyResult {
    return runHomotopyContinuation(
      tapeData,
      unknownList,
      nSolve,
      env,
      startValues,
      maxSteps,
      "residual",
      (Ri, zRow, z0Row, lambda) => lambda * Ri + (1 - lambda) * (zRow - z0Row),
      (dRdz, row, col, lambda) => lambda * dRdz + (row === col ? 1 - lambda : 0),
    );
  }
}

export class FixedPointHomotopy implements HomotopyStrategy {
  name = "fixed-point";

  solve(
    tapeData: { ops: StaticTapeBuilder; outputIndex: number }[],
    unknownList: string[],
    nSolve: number,
    env: Map<string, number>,
    startValues: Map<string, number>,
    maxSteps: number,
  ): HomotopyResult {
    const nUnknowns = unknownList.length;
    const z0 = unknownList.map((name) => startValues.get(name) ?? env.get(name) ?? 0);
    const envCopy = new Map(env);
    for (let i = 0; i < nUnknowns; i++) {
      const name = unknownList[i];
      if (name) envCopy.set(name, z0[i] ?? 0);
    }

    const diagScale = new Float64Array(nSolve);
    for (let row = 0; row < nSolve; row++) {
      diagScale[row] = 1.0;
      const td = tapeData[row];
      if (!td) continue;
      const t = evaluateTapeForward(td.ops, envCopy);
      const grads = evaluateTapeReverse(td.ops, t, td.outputIndex);
      const varName = unknownList[row];
      if (varName) {
        const dDiag = grads.get(varName) ?? 0;
        const sign = dDiag < 0 ? -1.0 : 1.0;
        diagScale[row] = Number.isFinite(dDiag) ? sign * Math.max(Math.abs(dDiag), 1.0) : 1.0;
      }
    }

    return runHomotopyContinuation(
      tapeData,
      unknownList,
      nSolve,
      env,
      startValues,
      maxSteps,
      "fixed-point",
      (Ri, zRow, z0Row, lambda, row) => lambda * Ri + (1 - lambda) * (diagScale[row] ?? 1.0) * (zRow - z0Row),
      (dRdz, row, col, lambda) => lambda * dRdz + (row === col ? (1 - lambda) * (diagScale[row] ?? 1.0) : 0),
      { initialStep: 0.05, maxGrowth: 1.3, dampingFactor: 1.0 },
    );
  }
}

export class SymbolicHomotopy implements HomotopyStrategy {
  name = "symbolic";

  solve(
    tapeData: { ops: StaticTapeBuilder; outputIndex: number }[],
    unknownList: string[],
    nSolve: number,
    env: Map<string, number>,
    startValues: Map<string, number>,
    maxSteps: number,
  ): HomotopyResult {
    const nUnknowns = unknownList.length;
    const z0 = unknownList.map((name) => startValues.get(name) ?? env.get(name) ?? 0);

    const envCopy = new Map(env);
    for (let i = 0; i < nUnknowns; i++) {
      const name = unknownList[i];
      if (name) envCopy.set(name, z0[i] ?? 0);
    }

    const R0 = new Array(nSolve).fill(0) as number[];
    const J0: number[][] = [];
    for (let i = 0; i < nSolve; i++) J0[i] = new Array(nSolve).fill(0) as number[];

    for (let row = 0; row < nSolve; row++) {
      const td = tapeData[row];
      if (!td) continue;
      const t = evaluateTapeForward(td.ops, envCopy);
      R0[row] = t[td.outputIndex] ?? 0;
      const grads = evaluateTapeReverse(td.ops, t, td.outputIndex);
      const jRow = J0[row];
      if (!jRow) continue;
      for (let col = 0; col < nSolve; col++) {
        const varName = unknownList[col];
        if (varName) jRow[col] = grads.get(varName) ?? 0;
      }
    }

    return runHomotopyContinuation(
      tapeData,
      unknownList,
      nSolve,
      env,
      startValues,
      maxSteps,
      "symbolic",
      (Ri, _zRow, _z0Row, lambda, row, z) => {
        let linearR = R0[row] ?? 0;
        const jRow = J0[row];
        if (jRow) {
          for (let col = 0; col < nSolve; col++) {
            linearR += (jRow[col] ?? 0) * ((z[col] ?? 0) - (z0[col] ?? 0));
          }
        }
        return lambda * Ri + (1 - lambda) * linearR;
      },
      (dRdz, row, col, lambda) => {
        const jVal = J0[row]?.[col] ?? 0;
        return lambda * dRdz + (1 - lambda) * jVal;
      },
    );
  }
}

export class ParameterContinuation implements HomotopyStrategy {
  name = "parameter";

  solve(
    tapeData: { ops: StaticTapeBuilder; outputIndex: number }[],
    unknownList: string[],
    nSolve: number,
    env: Map<string, number>,
    startValues: Map<string, number>,
    maxSteps: number,
  ): HomotopyResult {
    const unknownSet = new Set(unknownList);
    const paramNames: string[] = [];
    const paramOriginal = new Map<string, number>();
    const paramStart = new Map<string, number>();
    for (const [name, val] of env) {
      if (!unknownSet.has(name) && name !== "time") {
        paramNames.push(name);
        paramOriginal.set(name, val);
        const startVal = Math.abs(val) > 1.0 ? Math.sign(val) : val;
        paramStart.set(name, startVal);
      }
    }

    return runHomotopyContinuation(
      tapeData,
      unknownList,
      nSolve,
      env,
      startValues,
      maxSteps,
      "parameter",
      (Ri, zRow, z0Row, lambda) => Ri + (1 - lambda) * 1e-2 * (zRow - z0Row),
      (dRdz, row, col, lambda) => dRdz + (row === col ? (1 - lambda) * 1e-2 : 0),
      {
        beforeStep: (lambda: number) => {
          for (const name of paramNames) {
            const p0 = paramStart.get(name) ?? 0;
            const p1 = paramOriginal.get(name) ?? 0;
            env.set(name, (1 - lambda) * p0 + lambda * p1);
          }
        },
        afterSolve: () => {
          for (const [name, val] of paramOriginal) env.set(name, val);
        },
      },
    );
  }
}

const AUTO_STRATEGIES: HomotopyStrategy[] = [
  new ResidualHomotopy(),
  new FixedPointHomotopy(),
  new SymbolicHomotopy(),
  new ParameterContinuation(),
];

export function resolveStrategies(mode: HomotopyMode): HomotopyStrategy[] {
  switch (mode) {
    case "none":
      return [];
    case "residual":
      return [new ResidualHomotopy()];
    case "fixed-point":
      return [new FixedPointHomotopy()];
    case "symbolic":
      return [new SymbolicHomotopy()];
    case "parameter":
      return [new ParameterContinuation()];
    case "auto":
    default:
      return AUTO_STRATEGIES;
  }
}

export function solveWithAutoHomotopy(
  mode: HomotopyMode,
  tapeData: { ops: StaticTapeBuilder; outputIndex: number }[],
  unknownList: string[],
  nSolve: number,
  env: Map<string, number>,
  startValues: Map<string, number>,
  maxSteps: number,
): HomotopyResult {
  const strategies = resolveStrategies(mode);

  for (const strategy of strategies) {
    const envSnapshot = new Map(env);
    const result = strategy.solve(tapeData, unknownList, nSolve, env, startValues, maxSteps);
    if (result.converged) return result;
    for (const [k, v] of envSnapshot) env.set(k, v);
  }

  return {
    values: new Map<string, number>(),
    iterations: 0,
    residualNorm: Infinity,
    converged: false,
    strategy: "none",
  };
}

/**
 * Executes Modelica `homotopy(actual, simplified)` operator continuation directly on the DAE arena
 * from `lambda = 0` (`simplified`) to `lambda = 1` (`actual`) with adaptive step sizing,
 * tangent prediction, exact rollback on step failure, and damped Newton/LM correction.
 */
export function runOperatorHomotopy(
  arena: DAEBuilder,
  result: ArenaInitSolverResult,
  residualExprIds: number[],
  jacobianExprIds: (number | -1)[][],
  sparsityPattern: Set<number>[],
  unknownList: number[],
  nSolve: number,
  tol: number,
  bounds?: VariableBoundsAndNominal[],
): boolean {
  const varBounds = bounds ?? extractVariableBoundsAndNominal(arena, unknownList, result.valuesByStringId);
  const initialSnapshot = new Float64Array(nSolve);
  const savedAtLambda = new Float64Array(nSolve);
  const prevAtLambda = new Float64Array(nSolve);

  const capture = (dst: Float64Array): void => {
    for (let i = 0; i < nSolve; i++) {
      dst[i] = result.valuesByStringId[unknownList[i]!] ?? 0;
    }
  };
  const restore = (src: Float64Array): void => {
    for (let i = 0; i < nSolve; i++) {
      result.valuesByStringId[unknownList[i]!] = src[i] ?? 0;
    }
  };

  capture(initialSnapshot);
  capture(savedAtLambda);

  let lambda = 0.0;
  let prevLambda = 0.0;
  let hasPrev = false;
  let lambdaStep = 0.2;
  const maxTotalSteps = 120;
  let totalSteps = 0;
  const baseIterCount = result.iterations;
  let accumulatedNewtonIters = 0;

  try {
    arena.homotopyLambda = 0.0;
    const okAtZero = runNewton(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      40,
      tol * 10,
      varBounds,
    );
    accumulatedNewtonIters += result.iterations;
    if (!okAtZero) {
      restore(initialSnapshot);
      result.iterations = baseIterCount + accumulatedNewtonIters;
      return false;
    }

    capture(savedAtLambda);
    capture(prevAtLambda);

    while (lambda < 1.0 - 1e-12 && totalSteps < maxTotalSteps) {
      let targetLambda = Math.min(lambda + lambdaStep, 1.0);
      if (1.0 - targetLambda < 1e-6) targetLambda = 1.0;
      arena.homotopyLambda = targetLambda;
      totalSteps++;

      // Linear tangent extrapolation predictor when a previous converged step exists
      if (hasPrev && lambda - prevLambda > 1e-9) {
        const ratio = (targetLambda - lambda) / (lambda - prevLambda);
        let predOk = true;
        for (let i = 0; i < nSolve; i++) {
          const zj = unknownList[i]!;
          const rawPred = (savedAtLambda[i] ?? 0) + ratio * ((savedAtLambda[i] ?? 0) - (prevAtLambda[i] ?? 0));
          const b = varBounds[i];
          const clampedPred = b ? Math.max(b.min, Math.min(b.max, rawPred)) : rawPred;
          if (!Number.isFinite(clampedPred)) {
            predOk = false;
            break;
          }
          result.valuesByStringId[zj] = clampedPred;
        }
        if (predOk) {
          for (let i = 0; i < nSolve; i++) {
            const exprId = residualExprIds[i] ?? -1;
            if (exprId !== -1 && !Number.isFinite(safeEvalInitRuntime(arena, exprId, result.valuesByStringId))) {
              predOk = false;
              break;
            }
          }
        }
        if (!predOk) restore(savedAtLambda);
      }

      const stepTol = targetLambda >= 1.0 - 1e-9 ? tol : tol * 10;
      const convergedAtLambda = runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        25,
        stepTol,
        varBounds,
      );
      accumulatedNewtonIters += result.iterations;

      if (convergedAtLambda) {
        prevAtLambda.set(savedAtLambda);
        prevLambda = lambda;
        hasPrev = true;
        lambda = targetLambda;
        capture(savedAtLambda);
        lambdaStep = Math.min(lambdaStep * 1.5, 0.5);
      } else {
        restore(savedAtLambda);
        lambdaStep *= 0.5;
        if (lambdaStep < 1e-5) break;
      }
    }
  } finally {
    arena.homotopyLambda = undefined;
  }

  if (lambda >= 1.0 - 1e-6) {
    const polished = runNewton(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      15,
      tol,
      varBounds,
    );
    accumulatedNewtonIters += result.iterations;
    result.iterations = baseIterCount + accumulatedNewtonIters;
    if (polished) {
      result.converged = true;
      return true;
    }
  }

  restore(initialSnapshot);
  result.iterations = baseIterCount + accumulatedNewtonIters;
  return false;
}

/**
 * Arena-native fixed-point / residual homotopy continuation `H(z, lambda) = lambda * F(z) + (1 - lambda) * D * (z - z0) = 0`
 * for nonlinear blocks that do not contain explicit `homotopy()` calls when direct Newton fails or blows up.
 * Evaluates directly via `evaluateArenaRuntime` (supporting `if`, `abs`, `semiLinear`, and user functions).
 */
export function runArenaHomotopyFallback(
  arena: DAEBuilder,
  result: ArenaInitSolverResult,
  residualExprIds: number[],
  jacobianExprIds: (number | -1)[][],
  sparsityPattern: Set<number>[],
  unknownList: number[],
  nSolve: number,
  tol: number,
  bounds?: VariableBoundsAndNominal[],
): boolean {
  if (nSolve > 150) return false;
  const homotopyStartMs = Date.now();
  const varBounds = bounds ?? extractVariableBoundsAndNominal(arena, unknownList, result.valuesByStringId);
  const z0 = new Float64Array(nSolve);
  const zSaved = new Float64Array(nSolve);
  const diagScale = new Float64Array(nSolve);

  for (let i = 0; i < nSolve; i++) {
    const val = result.valuesByStringId[unknownList[i]!] ?? 0;
    z0[i] = val;
    zSaved[i] = val;
  }

  const restoreSaved = (src: Float64Array): void => {
    for (let i = 0; i < nSolve; i++) {
      result.valuesByStringId[unknownList[i]!] = src[i] ?? 0;
    }
  };

  // Compute initial diagonal scaling so the artificial fixed-point term matches physical equation scales
  for (let i = 0; i < nSolve; i++) {
    const r0 = safeEvalInitRuntime(arena, residualExprIds[i] ?? -1, result.valuesByStringId);
    if (!Number.isFinite(r0)) {
      return false;
    }
    const jExpr = jacobianExprIds[i]?.[i] ?? -1;
    const dDiag = evaluateInitJacobianEntry(
      arena,
      residualExprIds[i] ?? -1,
      jExpr,
      unknownList[i] ?? -1,
      r0,
      result.valuesByStringId,
    );
    const invNom = 1.0 / Math.max(varBounds[i]?.nominal ?? 1.0, 1e-12);
    const sign = dDiag < 0 ? -1.0 : 1.0;
    diagScale[i] =
      Number.isFinite(dDiag) && Math.abs(dDiag) > 1e-12 ? sign * Math.max(Math.abs(dDiag), invNom) : invNom;
  }

  let lambda = 0.0;
  let lambdaStep = 0.1;
  const maxSteps = 100;
  let stepCount = 0;

  const solveHomotopyAtLambda = (targetLambda: number): boolean => {
    const maxNewtonIter = 20;
    let lmLambda = 1e-4;

    for (let iter = 0; iter < maxNewtonIter; iter++) {
      if (Date.now() - homotopyStartMs > 1200) return false;
      result.iterations++;
      const H = new Float64Array(nSolve);
      const F = new Float64Array(nSolve);
      let hNorm = 0;

      for (let i = 0; i < nSolve; i++) {
        const fVal = safeEvalInitRuntime(arena, residualExprIds[i] ?? -1, result.valuesByStringId);
        if (!Number.isFinite(fVal)) return false;
        F[i] = fVal;
        const zi = result.valuesByStringId[unknownList[i]!] ?? 0;
        const hi = targetLambda * fVal + (1.0 - targetLambda) * (diagScale[i] ?? 1.0) * (zi - (z0[i] ?? 0));
        if (!Number.isFinite(hi)) return false;
        H[i] = hi;
        hNorm += Math.abs(hi);
      }

      if (hNorm < (targetLambda >= 1.0 - 1e-9 ? tol : tol * 10)) {
        return true;
      }

      const flatJ = new Float64Array(nSolve * nSolve);
      for (let i = 0; i < nSolve; i++) {
        const rowOffset = i * nSolve;
        const pattern = sparsityPattern[i] as Set<number>;
        const jRow = jacobianExprIds[i];
        if (jRow) {
          for (const j of pattern) {
            const dVal = evaluateInitJacobianEntry(
              arena,
              residualExprIds[i] ?? -1,
              jRow[j] ?? -1,
              unknownList[j] ?? -1,
              F[i] ?? 0,
              result.valuesByStringId,
            );
            const nom = varBounds[j]?.nominal ?? 1.0;
            const entry = targetLambda * dVal * nom;
            flatJ[rowOffset + j] = Number.isFinite(entry) ? entry : 0;
          }
        }
        const nomI = varBounds[i]?.nominal ?? 1.0;
        flatJ[rowOffset + i] = (flatJ[rowOffset + i] ?? 0) + (1.0 - targetLambda) * (diagScale[i] ?? 1.0) * nomI;
      }

      const negH = new Float64Array(nSolve);
      for (let i = 0; i < nSolve; i++) negH[i] = -(H[i] ?? 0);
      const du = solveLinearOrTikhonov(flatJ, negH, nSolve, lmLambda).solution;

      let maxAbsDu = 0;
      for (let j = 0; j < nSolve; j++) {
        const u = du[j] ?? NaN;
        if (!Number.isFinite(u)) return false;
        if (Math.abs(u) > maxAbsDu) maxAbsDu = Math.abs(u);
      }
      if (maxAbsDu === 0) return false;

      const origZ = new Float64Array(nSolve);
      for (let i = 0; i < nSolve; i++) origZ[i] = result.valuesByStringId[unknownList[i]!] ?? 0;

      const aInit = maxAbsDu > 50.0 ? 50.0 / maxAbsDu : 1.0;
      const minAlpha = Math.min(1e-6, aInit * 1e-4);
      let alpha = aInit;
      let accepted = false;

      while (alpha >= minAlpha) {
        let valid = true;
        for (let i = 0; i < nSolve; i++) {
          const nom = varBounds[i]?.nominal ?? 1.0;
          const rawNext = (origZ[i] ?? 0) + alpha * (du[i] ?? 0) * nom;
          const b = varBounds[i];
          const nextVal = b ? Math.max(b.min, Math.min(b.max, rawNext)) : rawNext;
          if (!Number.isFinite(nextVal)) {
            valid = false;
            break;
          }
          result.valuesByStringId[unknownList[i]!] = nextVal;
        }
        if (valid) {
          let trialNorm = 0;
          for (let i = 0; i < nSolve; i++) {
            const fVal = safeEvalInitRuntime(arena, residualExprIds[i] ?? -1, result.valuesByStringId);
            if (!Number.isFinite(fVal)) {
              valid = false;
              break;
            }
            const zi = result.valuesByStringId[unknownList[i]!] ?? 0;
            const hi = targetLambda * fVal + (1.0 - targetLambda) * (diagScale[i] ?? 1.0) * (zi - (z0[i] ?? 0));
            if (!Number.isFinite(hi)) {
              valid = false;
              break;
            }
            trialNorm += Math.abs(hi);
          }
          if (valid && (trialNorm < tol || trialNorm <= hNorm * (1 - 1e-4 * alpha))) {
            accepted = true;
            lmLambda = Math.max(lmLambda * 0.5, 1e-9);
            break;
          }
        }
        alpha *= 0.5;
      }

      if (!accepted) {
        for (let i = 0; i < nSolve; i++) result.valuesByStringId[unknownList[i]!] = origZ[i] ?? 0;
        lmLambda *= 10.0;
        if (lmLambda > 1e6) return false;
      }
    }
    return false;
  };

  let failedAtOneCount = 0;
  while (lambda < 1.0 - 1e-12 && stepCount < maxSteps) {
    if (Date.now() - homotopyStartMs > 1200) break;
    let targetLambda = Math.min(lambda + lambdaStep, 1.0);
    if (1.0 - targetLambda < 1e-6) targetLambda = 1.0;
    stepCount++;

    const ok = solveHomotopyAtLambda(targetLambda);
    if (ok) {
      lambda = targetLambda;
      for (let i = 0; i < nSolve; i++) zSaved[i] = result.valuesByStringId[unknownList[i]!] ?? 0;
      lambdaStep = Math.min(lambdaStep * 1.4, 0.4);
    } else {
      restoreSaved(zSaved);
      if (targetLambda >= 1.0 - 1e-9) {
        failedAtOneCount++;
        if (failedAtOneCount >= 2 && lambda >= 0.9) break;
      }
      lambdaStep *= 0.5;
      if (lambdaStep < 1e-5) break;
    }
  }

  if (lambda >= 1.0 - 1e-6) {
    if (
      runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        15,
        tol,
        varBounds,
      )
    ) {
      result.converged = true;
      return true;
    }
  }

  restoreSaved(z0);
  return false;
}

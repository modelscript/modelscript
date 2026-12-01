// SPDX-License-Identifier: AGPL-3.0-or-later

import { StaticTapeBuilder, evaluateTapeForward, evaluateTapeReverse } from "../../autodiff/wasm_tape.js";
import { solveLU } from "./helpers.js";
import type { HomotopyMode, HomotopyResult, HomotopyStrategy } from "./types.js";

interface ContinuationOptions {
  initialStep?: number | undefined;
  maxGrowth?: number | undefined;
  dampingFactor?: number | undefined;
  beforeStep?: ((lambda: number) => void) | undefined;
  afterSolve?: (() => void) | undefined;
}

type ResidualFn = (Ri: number, zRow: number, z0Row: number, lambda: number, row: number, z: number[]) => number;
type JacobianFn = (dRdz: number, row: number, col: number, lambda: number) => number;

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
  const damping = options?.dampingFactor ?? 1.0;
  const maxTotalIter = maxSteps * 20;
  let totalIter = 0;

  while (lambda < 1.0 && totalIter < maxTotalIter) {
    const targetLambda = Math.min(lambda + lambdaStep, 1.0);

    options?.beforeStep?.(targetLambda);

    let convergedAtLambda = false;
    const maxNewtonIter = 20;

    for (let iter = 0; iter < maxNewtonIter && totalIter < maxTotalIter; iter++) {
      totalIter++;
      result.iterations = totalIter;

      for (let i = 0; i < nUnknowns; i++) {
        const name = unknownList[i];
        if (name) env.set(name, z[i] ?? 0);
      }

      const H = new Array(nSolve).fill(0) as number[];
      const J: number[][] = [];
      for (let i = 0; i < nSolve; i++) J[i] = new Array(nSolve).fill(0) as number[];

      for (let row = 0; row < nSolve; row++) {
        const td = tapeData[row];
        if (!td) continue;

        const t = evaluateTapeForward(td.ops, env);
        const Ri = t[td.outputIndex] ?? 0;
        const grads = evaluateTapeReverse(td.ops, t, td.outputIndex);

        const zRow = row < nUnknowns ? (z[row] ?? 0) : 0;
        const z0Row = row < nUnknowns ? (z0[row] ?? 0) : 0;
        H[row] = hResidual(Ri, zRow, z0Row, targetLambda, row, z);

        const jRow = J[row];
        if (!jRow) continue;
        for (let col = 0; col < nSolve; col++) {
          const varName = unknownList[col];
          if (!varName) continue;
          const dRdz = grads.get(varName) ?? 0;
          jRow[col] = hJacobian(dRdz, row, col, targetLambda);
        }
      }

      let norm = 0;
      for (let i = 0; i < nSolve; i++) norm += Math.abs(H[i] ?? 0);
      result.residualNorm = norm;

      if (norm < 1e-10) {
        convergedAtLambda = true;
        break;
      }

      const negH = H.map((h) => -(h ?? 0));
      const dz = solveLU(J, negH, nSolve);
      for (let i = 0; i < nSolve; i++) {
        z[i] = (z[i] ?? 0) + damping * (dz[i] ?? 0);
      }
    }

    if (convergedAtLambda) {
      lambda = targetLambda;
      lambdaStep = Math.min(lambdaStep * maxGrowth, 0.5);
    } else {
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
  for (let row = 0; row < nSolve; row++) {
    const td = tapeData[row];
    if (!td) continue;
    const t = evaluateTapeForward(td.ops, env);
    const Ri = t[td.outputIndex] ?? 0;
    finalTrueNorm += Math.abs(Ri);
  }
  result.residualNorm = finalTrueNorm;
  result.converged = lambda >= 1.0 - 1e-10 && Number.isFinite(finalTrueNorm) && finalTrueNorm < 1e-6;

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
        diagScale[row] = sign * Math.max(Math.abs(dDiag), 1.0);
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
      { initialStep: 0.02, maxGrowth: 1.2, dampingFactor: 0.5 },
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

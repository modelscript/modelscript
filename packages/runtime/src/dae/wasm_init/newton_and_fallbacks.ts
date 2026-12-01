// SPDX-License-Identifier: AGPL-3.0-or-later

import { type DomainBox, Interval, solveSBB } from "../../analysis/wasm_interval.js";
import { StaticTapeBuilder, TapeOpKind } from "../../autodiff/wasm_tape.js";
import { luFactorFlat, luSolveFlat } from "../../solvers/wasm_gaussian.js";
import { DAEBuilder } from "../wasm_dae.js";
import {
  evaluateInitJacobianEntry,
  extractVariableBoundsAndNominal,
  getAttrValue,
  safeEvalInitRuntime,
  solveLU,
} from "./helpers.js";
import type { ArenaInitSolverResult, VariableBoundsAndNominal } from "./types.js";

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
  let lambda = 0.0;
  let lambdaStep = 0.25;
  const maxTotalIter = 100;
  let totalIter = 0;

  try {
    arena.homotopyLambda = 0.0;
    let convergedAtLambda = runNewton(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      25,
      tol * 10,
      bounds,
    );

    while (lambda < 1.0 && totalIter < maxTotalIter) {
      const targetLambda = Math.min(lambda + lambdaStep, 1.0);
      arena.homotopyLambda = targetLambda;
      totalIter++;

      convergedAtLambda = runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        20,
        tol,
        bounds,
      );

      if (convergedAtLambda) {
        lambda = targetLambda;
        lambdaStep = Math.min(lambdaStep * 1.5, 0.5);
      } else {
        lambdaStep *= 0.5;
        if (lambdaStep < 1e-4) break;
      }
    }
  } finally {
    arena.homotopyLambda = undefined;
  }

  return lambda >= 1.0 - 1e-6;
}

export function runSbbFallback(
  arena: DAEBuilder,
  result: ArenaInitSolverResult,
  residualExprIds: number[],
  unknownList: number[],
  nSolve: number,
  tol = 1e-4,
): boolean {
  if (nSolve === 0 || nSolve > 8) return false;

  const unknownNames = unknownList.map((id) => arena.interner.resolve(id));
  const box: DomainBox = new Map();

  for (let i = 0; i < nSolve; i++) {
    const nameId = unknownList[i]!;
    const name = unknownNames[i]!;
    const currentVal = result.valuesByStringId[nameId] ?? 0;
    const varIdx = arena.getVarIdxByName(name);
    let min = -1e4;
    let max = 1e4;
    if (varIdx >= 0) {
      const minAttr = getAttrValue(arena, varIdx, "min", result.valuesByStringId);
      const maxAttr = getAttrValue(arena, varIdx, "max", result.valuesByStringId);
      if (minAttr !== undefined && Number.isFinite(minAttr)) min = minAttr;
      if (maxAttr !== undefined && Number.isFinite(maxAttr)) max = maxAttr;
    }
    if (min === -1e4 && max === 1e4) {
      min = currentVal - 1000;
      max = currentVal + 1000;
    }
    box.set(name, new Interval(min, max));
  }

  const objTape = new StaticTapeBuilder(arena.interner);
  let sumSqIdx = -1;
  const constraintTapes: { ops: StaticTapeBuilder; outputIndex: number }[] = [];

  for (let i = 0; i < nSolve; i++) {
    const exprId = residualExprIds[i] ?? -1;
    if (exprId === -1) continue;
    const rIdx = objTape.addExpression(exprId, arena);
    const sqIdx = objTape.pushScalarOp(TapeOpKind.Mul, rIdx, rIdx);
    if (sumSqIdx === -1) {
      sumSqIdx = sqIdx;
    } else {
      sumSqIdx = objTape.pushScalarOp(TapeOpKind.Add, sumSqIdx, sqIdx);
    }

    const cTape = new StaticTapeBuilder(arena.interner);
    const cIdx = cTape.addExpression(exprId, arena);
    constraintTapes.push({ ops: cTape, outputIndex: cIdx });
  }

  if (sumSqIdx === -1) return false;

  const sbbRes = solveSBB({ ops: objTape, outputIndex: sumSqIdx }, constraintTapes, unknownNames, box, {
    absTol: tol,
    maxNodes: 500,
  });

  if (sbbRes.objectiveValue < tol) {
    for (let i = 0; i < nSolve; i++) {
      const name = unknownNames[i]!;
      const nameId = unknownList[i]!;
      const val = sbbRes.solution.get(name);
      if (val !== undefined && isFinite(val)) {
        result.valuesByStringId[nameId] = val;
      }
    }
    return true;
  }

  return false;
}

export function runNewton(
  arena: DAEBuilder,
  result: ArenaInitSolverResult,
  residualExprIds: number[],
  jacobianExprIds: (number | -1)[][],
  sparsityPattern: Set<number>[],
  unknownList: number[],
  nSolve: number,
  maxIter: number,
  tol: number,
  bounds?: VariableBoundsAndNominal[],
): boolean {
  const varBounds = bounds ?? extractVariableBoundsAndNominal(arena, unknownList, result.valuesByStringId);
  let lmLambda = 1e-3;

  for (let iter = 0; iter < maxIter; iter++) {
    result.iterations = iter + 1;

    const R = new Array(nSolve).fill(0) as number[];
    let hasNonFiniteR = false;
    for (let i = 0; i < nSolve; i++) {
      const exprId = residualExprIds[i] ?? -1;
      if (exprId !== -1) {
        const val = safeEvalInitRuntime(arena, exprId, result.valuesByStringId);
        R[i] = val;
        if (!Number.isFinite(val)) {
          hasNonFiniteR = true;
        }
      }
    }

    if (hasNonFiniteR) {
      result.residualNorm = NaN;
      result.converged = false;
      return false;
    }

    let norm = 0;
    for (let i = 0; i < nSolve; i++) norm += Math.abs(R[i] ?? 0);
    result.residualNorm = norm;

    if (norm < tol) {
      result.converged = true;
      return true;
    }

    const flatJ = new Float64Array(nSolve * nSolve);
    for (let i = 0; i < nSolve; i++) {
      const pattern = sparsityPattern[i] as Set<number>;
      const jRow = jacobianExprIds[i];
      const rowOffset = i * nSolve;
      if (jRow) {
        for (const j of pattern) {
          const jExprId = jRow[j] ?? -1;
          const val = evaluateInitJacobianEntry(
            arena,
            residualExprIds[i] ?? -1,
            jExprId,
            unknownList[j] ?? -1,
            R[i] ?? 0,
            result.valuesByStringId,
          );
          const nom = varBounds[j]?.nominal ?? 1.0;
          flatJ[rowOffset + j] = val * nom;
        }
      }
      if (nSolve === 1 && Math.abs(flatJ[rowOffset + i] ?? 0) < 1e-12) {
        flatJ[rowOffset + i] = (flatJ[rowOffset + i] ?? 0) + 1e-8;
      }
    }

    const du = new Float64Array(nSolve);
    for (let i = 0; i < nSolve; i++) {
      du[i] = -(R[i] ?? 0);
    }
    const fact = luFactorFlat(new Float64Array(flatJ), nSolve);
    luSolveFlat(fact, du);

    const dz = new Float64Array(nSolve);
    let dzFinite = true;
    for (let j = 0; j < nSolve; j++) {
      const nom = varBounds[j]?.nominal ?? 1.0;
      const step = (du[j] ?? 0) * nom;
      dz[j] = step;
      if (!Number.isFinite(step)) {
        dzFinite = false;
      }
    }

    const minAlpha = 1e-4;
    const c1 = 1e-4;
    const currentNorm = norm;
    let stepAccepted = false;

    const origZ = new Float64Array(nSolve);
    for (let i = 0; i < nSolve; i++) {
      const zj = unknownList[i] ?? -1;
      origZ[i] = zj !== -1 ? (result.valuesByStringId[zj] ?? 0) : 0;
    }

    const restoreOrigZ = (): void => {
      for (let i = 0; i < nSolve; i++) {
        const zj = unknownList[i] ?? -1;
        if (zj !== -1) {
          result.valuesByStringId[zj] = origZ[i] ?? 0;
        }
      }
    };

    const tryLineSearch = (stepDz: Float64Array): boolean => {
      let a = 1.0;
      while (a >= minAlpha) {
        let valid = true;
        for (let i = 0; i < nSolve; i++) {
          const zj = unknownList[i] ?? -1;
          if (zj !== -1) {
            const rawNext = (origZ[i] ?? 0) + a * (stepDz[i] ?? 0);
            if (!Number.isFinite(rawNext)) {
              valid = false;
              break;
            }
            const b = varBounds[i];
            const clampedNext = b ? Math.max(b.min, Math.min(b.max, rawNext)) : rawNext;
            if (!Number.isFinite(clampedNext)) {
              valid = false;
              break;
            }
            result.valuesByStringId[zj] = clampedNext;
          }
        }

        let trialNorm = 0;
        if (valid) {
          for (let i = 0; i < nSolve; i++) {
            const exprId = residualExprIds[i] ?? -1;
            if (exprId !== -1) {
              const resVal = safeEvalInitRuntime(arena, exprId, result.valuesByStringId);
              if (!Number.isFinite(resVal)) {
                valid = false;
                break;
              }
              trialNorm += Math.abs(resVal);
            }
          }
        }

        if (valid && (trialNorm <= currentNorm * (1 - c1 * a) || trialNorm < tol)) {
          return true;
        }
        a *= 0.5;
      }
      restoreOrigZ();
      return false;
    };

    stepAccepted = dzFinite && tryLineSearch(dz);

    if (!stepAccepted && nSolve > 1) {
      const JTJ = new Float64Array(nSolve * nSolve);
      const JTR = new Float64Array(nSolve);
      for (let k = 0; k < nSolve; k++) {
        const pattern = sparsityPattern[k] as Set<number>;
        const kOffset = k * nSolve;
        const r_k = R[k] ?? 0;
        for (const i of pattern) {
          const J_ki = flatJ[kOffset + i] ?? 0;
          if (J_ki === 0) continue;
          JTR[i] = (JTR[i] ?? 0) + J_ki * r_k;
          const iOffset = i * nSolve;
          for (const j of pattern) {
            JTJ[iOffset + j] = (JTJ[iOffset + j] ?? 0) + J_ki * (flatJ[kOffset + j] ?? 0);
          }
        }
      }

      for (let lmTry = 0; lmTry < 6 && !stepAccepted; lmTry++) {
        const A = new Float64Array(JTJ);
        for (let i = 0; i < nSolve; i++) {
          const diag = JTJ[i * nSolve + i] ?? 0;
          A[i * nSolve + i] = diag + lmLambda * Math.max(diag, 1.0);
        }
        const lmDu = new Float64Array(nSolve);
        for (let i = 0; i < nSolve; i++) lmDu[i] = -JTR[i]!;
        const lmFact = luFactorFlat(A, nSolve);
        luSolveFlat(lmFact, lmDu);

        const lmDz = new Float64Array(nSolve);
        let lmFinite = true;
        for (let j = 0; j < nSolve; j++) {
          const nom = varBounds[j]?.nominal ?? 1.0;
          const step = (lmDu[j] ?? 0) * nom;
          lmDz[j] = step;
          if (!Number.isFinite(step)) {
            lmFinite = false;
          }
        }

        if (lmFinite && tryLineSearch(lmDz)) {
          stepAccepted = true;
          lmLambda = Math.max(lmLambda * 0.2, 1e-9);
        } else {
          lmLambda *= 5.0;
        }
      }
    }

    if (!stepAccepted) {
      restoreOrigZ();
      break;
    }

    if (iter === maxIter - 1) {
      result.converged = false;
    }
  }

  return false;
}

/**
 * Keller's Adaptive Pseudo-Arc-Length Homotopy Continuation.
 */
export function runArcLengthHomotopy(
  arena: DAEBuilder,
  result: ArenaInitSolverResult,
  residualExprIds: number[],
  jacobianExprIds: (number | -1)[][],
  sparsityPattern: Set<number>[],
  unknownList: number[],
  nSolve: number,
  tol: number,
  initialValues: Float64Array,
  bounds?: VariableBoundsAndNominal[],
): boolean {
  const varBounds = bounds ?? extractVariableBoundsAndNominal(arena, unknownList, initialValues);
  const z0 = new Float64Array(nSolve);
  for (let i = 0; i < nSolve; i++) {
    const zj = unknownList[i] as number;
    z0[i] = initialValues[zj] ?? 0;
  }

  const z = new Float64Array(z0);
  let lambda = 0.0;
  let ds = 0.1;
  const dsMin = 1e-5;
  const dsMax = 0.35;
  const maxTotalSteps = 120;

  let v = new Float64Array(nSolve + 1);

  for (let i = 0; i < nSolve; i++) {
    const zj = unknownList[i]!;
    result.valuesByStringId[zj] = z0[i]!;
  }
  const f0 = new Float64Array(nSolve);
  let f0Norm = 0;
  for (let i = 0; i < nSolve; i++) {
    const exprId = residualExprIds[i] ?? -1;
    f0[i] = exprId !== -1 ? safeEvalInitRuntime(arena, exprId, result.valuesByStringId) : 0;
    if (!Number.isFinite(f0[i]!)) {
      return false;
    }
    f0Norm += Math.abs(f0[i]!);
  }

  if (f0Norm < tol) {
    result.converged = true;
    return true;
  }

  const restoreZ0 = (): void => {
    for (let i = 0; i < nSolve; i++) {
      const zj = unknownList[i]!;
      result.valuesByStringId[zj] = z0[i]!;
    }
  };

  for (let i = 0; i < nSolve; i++) {
    v[i] = -f0[i]!;
  }
  v[nSolve] = 1.0;
  let vNorm = 0;
  for (let i = 0; i <= nSolve; i++) vNorm += v[i]! * v[i]!;
  vNorm = Math.sqrt(vNorm);
  if (vNorm > 1e-12) {
    for (let i = 0; i <= nSolve; i++) v[i] = v[i]! / vNorm;
  }

  for (let step = 0; step < maxTotalSteps; step++) {
    result.iterations++;

    const zPred = new Float64Array(nSolve);
    let predFinite = true;
    for (let i = 0; i < nSolve; i++) {
      const val = z[i]! + ds * v[i]!;
      if (!Number.isFinite(val)) {
        predFinite = false;
        break;
      }
      zPred[i] = val;
    }
    const lambdaPred = lambda + ds * v[nSolve]!;
    if (!predFinite || !Number.isFinite(lambdaPred)) {
      ds *= 0.5;
      if (ds < dsMin) break;
      continue;
    }

    const zCurr = new Float64Array(zPred);
    let lambdaCurr = lambdaPred;
    let correctorConverged = false;
    let correctorIters = 0;

    for (let cIter = 0; cIter < 15; cIter++) {
      correctorIters++;
      for (let i = 0; i < nSolve; i++) {
        const zj = unknownList[i]!;
        result.valuesByStringId[zj] = zCurr[i]!;
      }

      const H = new Float64Array(nSolve);
      const F = new Float64Array(nSolve);
      let evalOk = true;
      for (let i = 0; i < nSolve; i++) {
        const exprId = residualExprIds[i] ?? -1;
        const fVal = exprId !== -1 ? safeEvalInitRuntime(arena, exprId, result.valuesByStringId) : 0;
        if (!Number.isFinite(fVal)) {
          evalOk = false;
          break;
        }
        F[i] = fVal;
        H[i] = lambdaCurr * fVal + (1.0 - lambdaCurr) * (zCurr[i]! - z0[i]!);
      }
      if (!evalOk) {
        correctorConverged = false;
        break;
      }

      let N_arc = 0;
      for (let i = 0; i < nSolve; i++) {
        N_arc += v[i]! * (zCurr[i]! - z[i]!);
      }
      N_arc += v[nSolve]! * (lambdaCurr - lambda) - ds;

      let resNorm = Math.abs(N_arc);
      for (let i = 0; i < nSolve; i++) resNorm += Math.abs(H[i]!);
      if (!Number.isFinite(resNorm)) {
        correctorConverged = false;
        break;
      }

      if (resNorm < tol) {
        correctorConverged = true;
        break;
      }

      const augJ: number[][] = [];
      for (let i = 0; i < nSolve; i++) {
        const row = new Array(nSolve + 1).fill(0) as number[];
        row[i] = 1.0 - lambdaCurr;
        const pattern = sparsityPattern[i] as Set<number>;
        const jRow = jacobianExprIds[i];
        if (jRow) {
          for (const j of pattern) {
            const jExprId = jRow[j] ?? -1;
            const dVal = evaluateInitJacobianEntry(
              arena,
              residualExprIds[i] ?? -1,
              jExprId,
              unknownList[j] ?? -1,
              F[i] ?? 0,
              result.valuesByStringId,
            );
            row[j] = (row[j] ?? 0) + lambdaCurr * dVal;
          }
        }
        row[nSolve] = F[i]! - (zCurr[i]! - z0[i]!);
        augJ.push(row);
      }

      const arcRow = new Array(nSolve + 1).fill(0) as number[];
      for (let j = 0; j <= nSolve; j++) {
        arcRow[j] = v[j]!;
      }
      augJ.push(arcRow);

      const rhs = new Array(nSolve + 1).fill(0) as number[];
      for (let i = 0; i < nSolve; i++) rhs[i] = -H[i]!;
      rhs[nSolve] = -N_arc;

      const dSol = solveLU(augJ, rhs, nSolve + 1);
      let dSolFinite = Number.isFinite(dSol[nSolve] ?? NaN);
      for (let i = 0; i < nSolve && dSolFinite; i++) {
        if (!Number.isFinite(dSol[i] ?? NaN) || !Number.isFinite(zCurr[i]! + dSol[i]!)) {
          dSolFinite = false;
        }
      }
      if (!dSolFinite) {
        correctorConverged = false;
        break;
      }

      for (let i = 0; i < nSolve; i++) {
        const raw = zCurr[i]! + dSol[i]!;
        const b = varBounds[i];
        const nextVal = b ? Math.max(b.min, Math.min(b.max, raw)) : raw;
        if (!Number.isFinite(nextVal)) {
          correctorConverged = false;
          break;
        }
        zCurr[i] = nextVal;
      }
      lambdaCurr += dSol[nSolve]!;
    }

    if (correctorConverged) {
      const newV = new Float64Array(nSolve + 1);
      let normSq = 0;
      for (let i = 0; i < nSolve; i++) {
        const dz = zCurr[i]! - z[i]!;
        newV[i] = dz;
        normSq += dz * dz;
      }
      const dLambda = lambdaCurr - lambda;
      newV[nSolve] = dLambda;
      normSq += dLambda * dLambda;

      for (let i = 0; i < nSolve; i++) z[i] = zCurr[i]!;
      lambda = lambdaCurr;

      if (lambda >= 1.0 - 1e-4) {
        for (let i = 0; i < nSolve; i++) {
          const zj = unknownList[i]!;
          result.valuesByStringId[zj] = z[i]!;
        }
        const polished = runNewton(
          arena,
          result,
          residualExprIds,
          jacobianExprIds,
          sparsityPattern,
          unknownList,
          nSolve,
          10,
          tol,
          varBounds,
        );
        if (polished) {
          result.converged = true;
          return true;
        }
      }

      if (normSq > 1e-24) {
        const invNorm = 1.0 / Math.sqrt(normSq);
        for (let i = 0; i <= nSolve; i++) newV[i] = newV[i]! * invNorm;
      } else {
        newV.fill(0);
        newV[nSolve] = 1.0;
      }
      let dot = 0;
      for (let i = 0; i <= nSolve; i++) dot += newV[i]! * v[i]!;
      if (dot < 0) {
        for (let i = 0; i <= nSolve; i++) newV[i] = -newV[i]!;
      }
      v = newV;

      if (correctorIters <= 3) {
        ds = Math.min(ds * 1.3, dsMax);
      } else if (correctorIters > 8) {
        ds = Math.max(ds * 0.7, dsMin);
      }
    } else {
      ds *= 0.5;
      if (ds < dsMin) {
        break;
      }
    }
  }

  restoreZ0();
  return false;
}

/**
 * Switched Evolution Pseudo-Transient Relaxation (SER).
 */
export function runPseudoTransientRelaxation(
  arena: DAEBuilder,
  result: ArenaInitSolverResult,
  residualExprIds: number[],
  jacobianExprIds: (number | -1)[][],
  sparsityPattern: Set<number>[],
  unknownList: number[],
  nSolve: number,
  tol: number,
  bounds: VariableBoundsAndNominal[],
): boolean {
  let deltaTau = 1e-3;
  const maxDeltaTau = 1e4;
  const minDeltaTau = 1e-7;
  const maxSteps = 100;
  const currentZ = new Float64Array(nSolve);

  const initialSnapshot = new Float64Array(nSolve);
  for (let i = 0; i < nSolve; i++) {
    const zj = unknownList[i]!;
    const v = result.valuesByStringId[zj] ?? 0;
    currentZ[i] = v;
    initialSnapshot[i] = v;
  }
  const restoreCurrent = (): void => {
    for (let i = 0; i < nSolve; i++) {
      result.valuesByStringId[unknownList[i]!] = currentZ[i] ?? 0;
    }
  };
  const restoreInitial = (): void => {
    for (let i = 0; i < nSolve; i++) {
      result.valuesByStringId[unknownList[i]!] = initialSnapshot[i] ?? 0;
    }
  };

  for (let step = 0; step < maxSteps; step++) {
    result.iterations++;

    const R = new Array(nSolve).fill(0) as number[];
    let residualFinite = true;
    for (let i = 0; i < nSolve; i++) {
      const exprId = residualExprIds[i] ?? -1;
      const rVal = exprId !== -1 ? safeEvalInitRuntime(arena, exprId, result.valuesByStringId) : 0;
      R[i] = rVal;
      if (!Number.isFinite(rVal)) {
        residualFinite = false;
        break;
      }
    }
    if (!residualFinite) {
      result.residualNorm = NaN;
      restoreInitial();
      return false;
    }

    let norm = 0;
    for (let i = 0; i < nSolve; i++) norm += Math.abs(R[i] ?? 0);
    result.residualNorm = norm;

    if (norm < tol) {
      result.converged = true;
      return true;
    }

    const J: number[][] = [];
    for (let i = 0; i < nSolve; i++) {
      const row = new Array(nSolve).fill(0) as number[];
      const pattern = sparsityPattern[i] as Set<number>;
      const jRow = jacobianExprIds[i];
      if (jRow) {
        for (const j of pattern) {
          const jExprId = jRow[j] ?? -1;
          row[j] = evaluateInitJacobianEntry(
            arena,
            residualExprIds[i] ?? -1,
            jExprId,
            unknownList[j] ?? -1,
            R[i] ?? 0,
            result.valuesByStringId,
          );
        }
      }
      J.push(row);
    }

    const A: number[][] = [];
    for (let i = 0; i < nSolve; i++) {
      const row = new Array(nSolve).fill(0) as number[];
      const cap = bounds[i]?.nominal ?? 1.0;
      for (let j = 0; j < nSolve; j++) {
        row[j] = (J[i]?.[j] ?? 0) + (i === j ? (1.0 / deltaTau) * cap : 0);
      }
      A.push(row);
    }

    const negR = R.map((r) => -r);
    const dz = solveLU(A, negR, nSolve);

    const trialZ = new Float64Array(nSolve);
    let isFiniteStep = true;
    for (let i = 0; i < nSolve; i++) {
      const stepVal = dz[i] ?? NaN;
      if (!Number.isFinite(stepVal)) {
        isFiniteStep = false;
        break;
      }
      const b = bounds[i];
      const raw = (currentZ[i] ?? 0) + stepVal;
      const nextVal = b ? Math.max(b.min, Math.min(b.max, raw)) : raw;
      if (!Number.isFinite(nextVal)) {
        isFiniteStep = false;
        break;
      }
      trialZ[i] = nextVal;
    }

    let trialNorm = 0;
    if (isFiniteStep) {
      for (let i = 0; i < nSolve; i++) {
        result.valuesByStringId[unknownList[i]!] = trialZ[i]!;
      }
      for (let i = 0; i < nSolve; i++) {
        const exprId = residualExprIds[i] ?? -1;
        if (exprId !== -1) {
          const val = safeEvalInitRuntime(arena, exprId, result.valuesByStringId);
          if (!Number.isFinite(val)) {
            isFiniteStep = false;
            break;
          }
          trialNorm += Math.abs(val);
        }
      }
    }

    if (isFiniteStep && trialNorm < norm * 1.05) {
      for (let i = 0; i < nSolve; i++) currentZ[i] = trialZ[i]!;

      const ratio = Math.max(0.5, Math.min(2.5, norm / Math.max(trialNorm, 1e-12)));
      deltaTau = Math.min(deltaTau * ratio, maxDeltaTau);

      if (trialNorm < tol) {
        result.converged = true;
        result.residualNorm = trialNorm;
        return true;
      }
    } else {
      restoreCurrent();
      deltaTau = Math.max(deltaTau * 0.3, minDeltaTau);
      if (deltaTau <= minDeltaTau) {
        break;
      }
    }
  }

  restoreInitial();
  return false;
}

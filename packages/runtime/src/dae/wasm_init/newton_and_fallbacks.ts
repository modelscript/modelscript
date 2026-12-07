// SPDX-License-Identifier: AGPL-3.0-or-later

import { Interval, solveSBB, type DomainBox } from "../../analysis/wasm_interval.js";
import { StaticTapeBuilder, TapeOpKind } from "../../autodiff/wasm_tape.js";
import {
  sparseLuAnalyze,
  sparseLuFactor,
  sparseLuRefactorize,
  sparseLuSolve,
  SparseTripletBuilder,
  type SparseCCSMatrix,
  type SparseLU,
} from "../../solvers/sparse_lu.js";
import { luFactorFlat, luSolveFlat } from "../../solvers/wasm_gaussian.js";
import { DAEBuilder, getDefaultWasmExports } from "../wasm_dae.js";
import {
  evaluateInitJacobianEntry,
  extractVariableBoundsAndNominal,
  getAttrValue,
  safeEvalInitRuntime,
  solveLinearOrTikhonov,
} from "./helpers.js";
import type { ArenaInitSolverResult, VariableBoundsAndNominal } from "./types.js";

const MAX_SCALED_STEP = 50.0;

interface InitSparseJacobian {
  ccsMatrix: SparseCCSMatrix;
  rowCols: Int32Array[];
  rowCcsPos: Int32Array[];
  analysis: SparseLU | null;
}

function buildInitSparseJacobian(sparsityPattern: Set<number>[], nSolve: number): InitSparseJacobian {
  const colCounts = new Int32Array(nSolve);
  let totalNnz = 0;

  for (let i = 0; i < nSolve; i++) {
    const pattern = sparsityPattern[i]!;
    for (const j of pattern) {
      if (j >= 0 && j < nSolve) {
        colCounts[j] = (colCounts[j] ?? 0) + 1;
        totalNnz++;
      }
    }
  }

  const colPtr = new Int32Array(nSolve + 1);
  for (let j = 0; j < nSolve; j++) {
    colPtr[j + 1] = colPtr[j]! + colCounts[j]!;
  }

  const writePtr = new Int32Array(colPtr.subarray(0, nSolve));
  const rowIndices = new Int32Array(totalNnz);
  const rowCols: Int32Array[] = new Array(nSolve);
  const rowCcsPos: Int32Array[] = new Array(nSolve);

  for (let i = 0; i < nSolve; i++) {
    const pattern = sparsityPattern[i]!;
    const cols: number[] = [];
    for (const j of pattern) {
      if (j >= 0 && j < nSolve) cols.push(j);
    }
    const rCols = new Int32Array(cols.length);
    const rPos = new Int32Array(cols.length);

    for (let k = 0; k < cols.length; k++) {
      const j = cols[k]!;
      const pos = writePtr[j]!;
      writePtr[j] = pos + 1;
      rowIndices[pos] = i;
      rCols[k] = j;
      rPos[k] = pos;
    }

    rowCols[i] = rCols;
    rowCcsPos[i] = rPos;
  }

  return {
    ccsMatrix: {
      nRows: nSolve,
      nCols: nSolve,
      colPtr,
      rowIndices,
      values: new Float64Array(totalNnz),
      nnz: totalNnz,
    },
    rowCols,
    rowCcsPos,
    analysis: null,
  };
}

function isSparseStepValid(du: Float64Array, rhs: Float64Array, nSolve: number): boolean {
  let maxRhs = 0;
  for (let i = 0; i < nSolve; i++) {
    const av = Math.abs(rhs[i] ?? 0);
    if (av > maxRhs) maxRhs = av;
  }
  const bound = 1e10 * Math.max(1.0, maxRhs);
  for (let i = 0; i < nSolve; i++) {
    const v = du[i] ?? 0;
    if (!Number.isFinite(v) || Math.abs(v) > bound) {
      return false;
    }
  }
  return true;
}

/**
 * Solves the sparse row-equilibrated Tikhonov / Levenberg-Marquardt normal equations
 * `(J^T J + lambda * max(diag(J^T J), 1)) * du = -J^T r` via sparse LU.
 */
function solveSparseTikhonov(
  sparseJac: InitSparseJacobian,
  R: Float64Array,
  rowScale: Float64Array,
  nSolve: number,
  lambda: number,
  outDu: Float64Array,
): boolean {
  let work = 0;
  for (let k = 0; k < nSolve; k++) {
    const len = sparseJac.rowCols[k]!.length;
    work += len * len;
  }
  if (work > 5_000_000) return false;

  const tb = new SparseTripletBuilder(nSolve, nSolve, Math.max(64, work));
  const jtr = new Float64Array(nSolve);
  const diag = new Float64Array(nSolve);
  const jacVals = sparseJac.ccsMatrix.values;

  for (let k = 0; k < nSolve; k++) {
    const rCols = sparseJac.rowCols[k]!;
    const rPos = sparseJac.rowCcsPos[k]!;
    const rkScaled = (R[k] ?? 0) * (rowScale[k] ?? 1.0);
    const len = rCols.length;
    for (let a = 0; a < len; a++) {
      const i = rCols[a]!;
      const Jki = jacVals[rPos[a]!]!;
      if (Jki === 0) continue;
      jtr[i] = (jtr[i] ?? 0) - Jki * rkScaled;
      diag[i] = (diag[i] ?? 0) + Jki * Jki;
      for (let c = 0; c < len; c++) {
        const j = rCols[c]!;
        const Jkj = jacVals[rPos[c]!]!;
        if (Jkj !== 0) {
          tb.add(i, j, Jki * Jkj);
        }
      }
    }
  }

  for (let i = 0; i < nSolve; i++) {
    tb.add(i, i, lambda * Math.max(diag[i] ?? 0, 1.0));
  }

  const M = tb.toCCS(0);
  const lu = sparseLuFactor(M, { allowPerturbation: false }) ?? sparseLuFactor(M, { allowPerturbation: true });
  if (!lu) return false;
  sparseLuSolve(lu, jtr, outDu);
  return true;
}

function materializeDenseFromSparse(
  sparseJac: InitSparseJacobian,
  rowScale: Float64Array,
  nSolve: number,
): Float64Array {
  const flatJ = new Float64Array(nSolve * nSolve);
  for (let i = 0; i < nSolve; i++) {
    const rs = rowScale[i] ?? 1.0;
    const invRs = rs !== 0 ? 1.0 / rs : 1.0;
    const rCols = sparseJac.rowCols[i]!;
    const rPos = sparseJac.rowCcsPos[i]!;
    const rowOffset = i * nSolve;
    for (let k = 0; k < rCols.length; k++) {
      flatJ[rowOffset + rCols[k]!] = sparseJac.ccsMatrix.values[rPos[k]!]! * invRs;
    }
  }
  return flatJ;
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
    const saved = new Float64Array(nSolve);
    for (let i = 0; i < nSolve; i++) {
      const name = unknownNames[i]!;
      const nameId = unknownList[i]!;
      saved[i] = result.valuesByStringId[nameId] ?? 0;
      const val = sbbRes.solution.get(name);
      if (val !== undefined && isFinite(val)) {
        result.valuesByStringId[nameId] = val;
      }
    }
    // Verify against true arena residuals (`StaticTapeBuilder` can evaluate unsupported calls as 0)
    let trueNorm = 0;
    let finite = true;
    for (let i = 0; i < nSolve; i++) {
      const exprId = residualExprIds[i] ?? -1;
      if (exprId !== -1) {
        const v = safeEvalInitRuntime(arena, exprId, result.valuesByStringId);
        if (!Number.isFinite(v)) {
          finite = false;
          break;
        }
        trueNorm += Math.abs(v);
      }
    }
    if (finite && trueNorm < tol) {
      result.residualNorm = trueNorm;
      return true;
    }
    for (let i = 0; i < nSolve; i++) {
      result.valuesByStringId[unknownList[i]!] = saved[i]!;
    }
  }

  return false;
}

/**
 * Damped Newton-Raphson solver with nominal variable scaling, row equilibration,
 * safe step clamping, Armijo backtracking line search, and Levenberg-Marquardt / Tikhonov
 * singular-Jacobian regularization (for all block sizes `nSolve >= 1`).
 */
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

  // Zero-allocation fast path for 1x1 scalar implicit blocks
  if (nSolve === 1) {
    const zj = unknownList[0] ?? -1;
    const resExprId = residualExprIds[0] ?? -1;
    const jExprId = jacobianExprIds[0]?.[0] ?? -1;
    const b = varBounds[0];
    const nom = b?.nominal ?? 1.0;
    const minB = b ? b.min : -Infinity;
    const maxB = b ? b.max : Infinity;
    let z = zj !== -1 ? (result.valuesByStringId[zj] ?? 0) : 0;

    for (let iter = 0; iter < maxIter; iter++) {
      result.iterations = iter + 1;
      const r = resExprId !== -1 ? safeEvalInitRuntime(arena, resExprId, result.valuesByStringId) : 0;
      if (!Number.isFinite(r)) {
        result.residualNorm = NaN;
        result.converged = false;
        return false;
      }
      const norm = Math.abs(r);
      result.residualNorm = norm;
      if (norm < tol) {
        result.converged = true;
        return true;
      }
      const jVal = evaluateInitJacobianEntry(arena, resExprId, jExprId, zj, r, result.valuesByStringId);
      const jScaled = Number.isFinite(jVal * nom) ? jVal * nom : 0;
      const denom = Math.abs(jScaled) > 1e-13 ? jScaled : jScaled >= 0 ? 1e-4 : -1e-4;
      const du = -r / denom;
      if (!Number.isFinite(du) || du === 0) break;
      const absDu = Math.abs(du);
      const aInit = absDu > MAX_SCALED_STEP ? MAX_SCALED_STEP / absDu : 1.0;
      const minAlpha = Math.min(1e-6, aInit * 1e-4);
      const stepDz = du * nom;
      const tryAlpha1x1 = (alpha: number): boolean => {
        const rawNext = z + alpha * stepDz;
        const clamped = b ? Math.max(minB, Math.min(maxB, rawNext)) : rawNext;
        if (!Number.isFinite(clamped) || clamped === z || zj === -1) return false;
        result.valuesByStringId[zj] = clamped;
        const rTrial = resExprId !== -1 ? safeEvalInitRuntime(arena, resExprId, result.valuesByStringId) : 0;
        if (!Number.isFinite(rTrial)) return false;
        const trialNorm = Math.abs(rTrial);
        if (trialNorm < tol || trialNorm <= norm * (1 - 1e-4 * alpha)) {
          z = clamped;
          return true;
        }
        return false;
      };

      let accepted = aInit < 1.0 && tryAlpha1x1(1.0);
      if (!accepted && jScaled !== 0) {
        let a = aInit;
        while (a >= minAlpha) {
          if (tryAlpha1x1(a)) {
            accepted = true;
            break;
          }
          a *= 0.5;
        }
      }
      if (!accepted) {
        if (zj !== -1) result.valuesByStringId[zj] = z;
        result.converged = false;
        return false;
      }
    }
    const finalR = resExprId !== -1 ? safeEvalInitRuntime(arena, resExprId, result.valuesByStringId) : 0;
    if (Number.isFinite(finalR) && Math.abs(finalR) < tol) {
      result.residualNorm = Math.abs(finalR);
      result.converged = true;
      return true;
    }
    result.converged = false;
    return false;
  }

  let nnz = 0;
  for (let i = 0; i < nSolve; i++) {
    nnz += sparsityPattern[i]?.size ?? 0;
  }
  const useSparse = nSolve >= 48 && nnz > 0 && nnz < nSolve * nSolve * 0.25 && Boolean(getDefaultWasmExports());
  const sparseJac = useSparse ? buildInitSparseJacobian(sparsityPattern, nSolve) : null;
  const scaledNegR = useSparse ? new Float64Array(nSolve) : null;
  const sparseDu = useSparse ? new Float64Array(nSolve) : null;

  let lmLambda = 1e-4;
  let lastStepAccepted = false;
  const newtonStartMs = Date.now();
  const R = new Float64Array(nSolve);
  let flatJ: Float64Array | null = useSparse ? null : new Float64Array(nSolve * nSolve);
  const rowScale = new Float64Array(nSolve);
  const negR = new Float64Array(nSolve);
  const dz = new Float64Array(nSolve);
  const origZ = new Float64Array(nSolve);

  for (let iter = 0; iter < maxIter; iter++) {
    if (iter > 2 && Date.now() - newtonStartMs > 4000) break;
    result.iterations = iter + 1;

    let hasNonFiniteR = false;
    for (let i = 0; i < nSolve; i++) {
      const exprId = residualExprIds[i] ?? -1;
      if (exprId !== -1) {
        const val = safeEvalInitRuntime(arena, exprId, result.valuesByStringId);
        R[i] = val;
        if (!Number.isFinite(val)) {
          hasNonFiniteR = true;
        }
      } else {
        R[i] = 0;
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

    if (sparseJac && scaledNegR && sparseDu) {
      sparseJac.ccsMatrix.values.fill(0);
      for (let i = 0; i < nSolve; i++) {
        const rCols = sparseJac.rowCols[i]!;
        const rPos = sparseJac.rowCcsPos[i]!;
        const jRow = jacobianExprIds[i];
        let rowMax = 0;
        if (jRow) {
          for (let k = 0; k < rCols.length; k++) {
            const j = rCols[k]!;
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
            const scaled = val * nom;
            const safeVal = Number.isFinite(scaled) ? scaled : 0;
            sparseJac.ccsMatrix.values[rPos[k]!] = safeVal;
            const av = Math.abs(safeVal);
            if (av > rowMax) rowMax = av;
          }
        }
        const rs = rowMax > 1e-12 ? 1.0 / rowMax : 1.0;
        rowScale[i] = rs;
        if (rs !== 1.0) {
          for (let k = 0; k < rPos.length; k++) {
            const pos = rPos[k]!;
            sparseJac.ccsMatrix.values[pos] = sparseJac.ccsMatrix.values[pos]! * rs;
          }
        }
      }
    } else if (flatJ) {
      flatJ.fill(0);
      for (let i = 0; i < nSolve; i++) {
        const pattern = sparsityPattern[i] as Set<number>;
        const jRow = jacobianExprIds[i];
        const rowOffset = i * nSolve;
        let rowMax = 0;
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
            const scaled = val * nom;
            const safeVal = Number.isFinite(scaled) ? scaled : 0;
            flatJ[rowOffset + j] = safeVal;
            const av = Math.abs(safeVal);
            if (av > rowMax) rowMax = av;
          }
        }
        rowScale[i] = rowMax > 1e-12 ? 1.0 / rowMax : 1.0;
      }
    }

    let scaledNorm = 0;
    for (let i = 0; i < nSolve; i++) {
      scaledNorm += Math.abs((R[i] ?? 0) * (rowScale[i] ?? 1.0));
    }

    for (let i = 0; i < nSolve; i++) negR[i] = -(R[i] ?? 0);

    let du: Float64Array;
    if (sparseJac && scaledNegR && sparseDu) {
      for (let i = 0; i < nSolve; i++) {
        scaledNegR[i] = negR[i]! * (rowScale[i] ?? 1.0);
      }
      let sparseOk = false;
      try {
        if (sparseJac.analysis) {
          if (sparseLuRefactorize(sparseJac.ccsMatrix, sparseJac.analysis)) {
            sparseLuSolve(sparseJac.analysis, scaledNegR, sparseDu);
            if (isSparseStepValid(sparseDu, scaledNegR, nSolve)) {
              sparseOk = true;
            } else {
              sparseJac.analysis = null;
            }
          } else {
            sparseJac.analysis = null;
          }
        }
        if (!sparseOk) {
          const analyzed = sparseLuAnalyze(sparseJac.ccsMatrix, { allowPerturbation: false });
          if (analyzed) {
            sparseLuSolve(analyzed, scaledNegR, sparseDu);
            if (isSparseStepValid(sparseDu, scaledNegR, nSolve)) {
              sparseJac.analysis = analyzed;
              sparseOk = true;
            }
          }
        }
        if (!sparseOk) {
          sparseOk = solveSparseTikhonov(sparseJac, R, rowScale, nSolve, Math.min(lmLambda, 1e-10), sparseDu);
        }
      } catch {
        sparseOk = false;
      }
      if (sparseOk) {
        du = sparseDu;
      } else if (nSolve <= 256) {
        flatJ ??= materializeDenseFromSparse(sparseJac, rowScale, nSolve);
        du = solveLinearOrTikhonov(flatJ, negR, nSolve, Math.min(lmLambda, 1e-10)).solution;
      } else {
        du = new Float64Array(nSolve);
        du[0] = Number.NaN;
      }
    } else {
      du = solveLinearOrTikhonov(flatJ!, negR, nSolve, Math.min(lmLambda, 1e-10)).solution;
    }

    const scaleStepToDz = (stepDu: Float64Array, outDz: Float64Array): { finite: boolean; maxAbsDu: number } => {
      let maxAbs = 0;
      for (let j = 0; j < nSolve; j++) {
        const uStep = stepDu[j] ?? 0;
        if (!Number.isFinite(uStep)) return { finite: false, maxAbsDu: 0 };
        if (Math.abs(uStep) > maxAbs) maxAbs = Math.abs(uStep);
        const nom = varBounds[j]?.nominal ?? 1.0;
        const step = uStep * nom;
        if (!Number.isFinite(step)) return { finite: false, maxAbsDu: 0 };
        outDz[j] = step;
      }
      return { finite: true, maxAbsDu: maxAbs };
    };

    const { finite: dzFinite, maxAbsDu } = scaleStepToDz(du, dz);

    const c1 = 1e-4;
    let stepAccepted = false;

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

    const tryLineSearch = (stepDz: Float64Array, stepMaxAbsDu: number): boolean => {
      const attemptAlpha = (a: number): boolean => {
        let valid = true;
        let moved = false;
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
            if (clampedNext !== (origZ[i] ?? 0)) moved = true;
            result.valuesByStringId[zj] = clampedNext;
          }
        }

        if (valid && moved) {
          let trialNorm = 0;
          let trialScaledNorm = 0;
          for (let i = 0; i < nSolve; i++) {
            const exprId = residualExprIds[i] ?? -1;
            if (exprId !== -1) {
              const resVal = safeEvalInitRuntime(arena, exprId, result.valuesByStringId);
              if (!Number.isFinite(resVal)) {
                valid = false;
                break;
              }
              const absRes = Math.abs(resVal);
              trialNorm += absRes;
              trialScaledNorm += absRes * (rowScale[i] ?? 1.0);
            }
          }

          if (
            valid &&
            (trialNorm < tol ||
              trialNorm <= norm * (1 - c1 * a) ||
              (trialScaledNorm <= scaledNorm * (1 - c1 * a) && trialNorm <= norm * 1.05))
          ) {
            return true;
          }
        }
        return false;
      };

      const aInit = stepMaxAbsDu > MAX_SCALED_STEP ? MAX_SCALED_STEP / stepMaxAbsDu : 1.0;
      const minAlpha = Math.min(1e-6, aInit * 1e-4);
      if (aInit < 1.0 && attemptAlpha(1.0)) {
        return true;
      }
      let a = aInit;
      while (a >= minAlpha) {
        if (attemptAlpha(a)) return true;
        a *= 0.5;
      }
      restoreOrigZ();
      return false;
    };

    stepAccepted = dzFinite && tryLineSearch(dz, maxAbsDu);

    if (!stepAccepted && sparseJac && scaledNegR && sparseDu && !flatJ) {
      const lmDz = new Float64Array(nSolve);
      let sparseTikhonovFailed = false;
      for (let lmTry = 0; lmTry < 6 && !stepAccepted; lmTry++) {
        let solved = false;
        try {
          solved = solveSparseTikhonov(sparseJac, R, rowScale, nSolve, lmLambda, sparseDu);
        } catch {
          solved = false;
        }
        if (!solved) {
          sparseTikhonovFailed = true;
          break;
        }
        const scaledStep = scaleStepToDz(sparseDu, lmDz);
        if (scaledStep.finite && tryLineSearch(lmDz, scaledStep.maxAbsDu)) {
          stepAccepted = true;
          lmLambda = Math.max(lmLambda * 0.2, 1e-9);
        } else {
          lmLambda = Math.min(lmLambda * 5.0, 1e8);
        }
      }
      if (!stepAccepted && sparseTikhonovFailed && nSolve <= 256) {
        flatJ = materializeDenseFromSparse(sparseJac, rowScale, nSolve);
      }
    }
    if (!stepAccepted) {
      if (!flatJ && sparseJac && nSolve <= 256 && (!scaledNegR || !sparseDu)) {
        flatJ = materializeDenseFromSparse(sparseJac, rowScale, nSolve);
      }
      if (flatJ) {
        // Levenberg-Marquardt / Tikhonov on row-equilibrated Jacobian for any nSolve >= 1
        const JTJ = new Float64Array(nSolve * nSolve);
        const JTR = new Float64Array(nSolve);
        for (let k = 0; k < nSolve; k++) {
          const pattern = sparsityPattern[k] as Set<number>;
          const kOffset = k * nSolve;
          const sk = rowScale[k] ?? 1.0;
          const rkScaled = (R[k] ?? 0) * sk;
          for (const i of pattern) {
            const Jki = (flatJ[kOffset + i] ?? 0) * sk;
            if (Jki === 0) continue;
            JTR[i] = (JTR[i] ?? 0) + Jki * rkScaled;
            const iOffset = i * nSolve;
            for (const j of pattern) {
              const Jkj = (flatJ[kOffset + j] ?? 0) * sk;
              JTJ[iOffset + j] = (JTJ[iOffset + j] ?? 0) + Jki * Jkj;
            }
          }
        }

        const lmDz = new Float64Array(nSolve);
        for (let lmTry = 0; lmTry < 8 && !stepAccepted; lmTry++) {
          const A = new Float64Array(JTJ);
          for (let i = 0; i < nSolve; i++) {
            const diag = JTJ[i * nSolve + i] ?? 0;
            A[i * nSolve + i] = diag + lmLambda * Math.max(diag, 1.0);
          }
          const lmDu = new Float64Array(nSolve);
          for (let i = 0; i < nSolve; i++) lmDu[i] = -JTR[i]!;
          const lmFact = luFactorFlat(A, nSolve);
          luSolveFlat(lmFact, lmDu);

          const scaledStep = scaleStepToDz(lmDu, lmDz);
          if (scaledStep.finite && tryLineSearch(lmDz, scaledStep.maxAbsDu)) {
            stepAccepted = true;
            lmLambda = Math.max(lmLambda * 0.2, 1e-9);
          } else {
            lmLambda = Math.min(lmLambda * 5.0, 1e8);
          }
        }
      }
    }

    lastStepAccepted = stepAccepted;
    if (!stepAccepted) {
      restoreOrigZ();
      break;
    }
  }

  if (lastStepAccepted) {
    let finalNorm = 0;
    let finite = true;
    for (let i = 0; i < nSolve; i++) {
      const exprId = residualExprIds[i] ?? -1;
      if (exprId !== -1) {
        const val = safeEvalInitRuntime(arena, exprId, result.valuesByStringId);
        if (!Number.isFinite(val)) {
          finite = false;
          break;
        }
        finalNorm += Math.abs(val);
      }
    }
    if (finite) {
      result.residualNorm = finalNorm;
      if (finalNorm < tol) {
        result.converged = true;
        return true;
      }
    }
  }

  result.converged = false;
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
  if (nSolve > 150) return false;
  const arcStartMs = Date.now();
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
    if (Date.now() - arcStartMs > 1200) break;
    result.iterations++;

    const zPred = new Float64Array(nSolve);
    let predFinite = true;
    for (let i = 0; i < nSolve; i++) {
      const b = varBounds[i];
      const rawVal = z[i]! + ds * v[i]!;
      if (!Number.isFinite(rawVal)) {
        predFinite = false;
        break;
      }
      zPred[i] = b ? Math.max(b.min, Math.min(b.max, rawVal)) : rawVal;
    }
    const lambdaPred = Math.max(-0.5, Math.min(1.1, lambda + ds * v[nSolve]!));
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

      const augDim = nSolve + 1;
      const augFlat = new Float64Array(augDim * augDim);
      for (let i = 0; i < nSolve; i++) {
        const rOff = i * augDim;
        augFlat[rOff + i] = 1.0 - lambdaCurr;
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
            augFlat[rOff + j] = (augFlat[rOff + j] ?? 0) + lambdaCurr * dVal;
          }
        }
        augFlat[rOff + nSolve] = F[i]! - (zCurr[i]! - z0[i]!);
      }

      const arcOff = nSolve * augDim;
      for (let j = 0; j <= nSolve; j++) {
        augFlat[arcOff + j] = v[j]!;
      }

      const rhs = new Float64Array(augDim);
      for (let i = 0; i < nSolve; i++) rhs[i] = -H[i]!;
      rhs[nSolve] = -N_arc;

      const dSol = solveLinearOrTikhonov(augFlat, rhs, augDim, 1e-6).solution;
      let stepScale = 1.0;
      for (let i = 0; i < nSolve; i++) {
        const dsVal = dSol[i] ?? NaN;
        if (!Number.isFinite(dsVal)) {
          stepScale = 0;
          break;
        }
        const nom = varBounds[i]?.nominal ?? 1.0;
        const maxZStep = MAX_SCALED_STEP * nom;
        if (Math.abs(dsVal) > maxZStep) {
          stepScale = Math.min(stepScale, maxZStep / Math.abs(dsVal));
        }
      }
      const dLamRaw = dSol[nSolve] ?? NaN;
      if (!Number.isFinite(dLamRaw) || stepScale === 0) {
        correctorConverged = false;
        break;
      }
      if (Math.abs(dLamRaw) > 0.35) {
        stepScale = Math.min(stepScale, 0.35 / Math.abs(dLamRaw));
      }

      let stepOk = true;
      for (let i = 0; i < nSolve; i++) {
        const raw = zCurr[i]! + stepScale * dSol[i]!;
        const b = varBounds[i];
        const nextVal = b ? Math.max(b.min, Math.min(b.max, raw)) : raw;
        if (!Number.isFinite(nextVal)) {
          stepOk = false;
          break;
        }
        zCurr[i] = nextVal;
      }
      if (!stepOk) {
        correctorConverged = false;
        break;
      }
      lambdaCurr += stepScale * dLamRaw;
    }

    if (correctorConverged) {
      // If we crossed lambda = 1.0, linearly interpolate back to lambda = 1.0 and polish
      if (lambdaCurr >= 1.0 - 1e-4) {
        if (lambdaCurr > 1.0 + 1e-6 && lambda < 1.0) {
          const frac = (1.0 - lambda) / (lambdaCurr - lambda);
          for (let i = 0; i < nSolve; i++) {
            const zj = unknownList[i]!;
            const interp = z[i]! + frac * (zCurr[i]! - z[i]!);
            const b = varBounds[i];
            result.valuesByStringId[zj] = b ? Math.max(b.min, Math.min(b.max, interp)) : interp;
          }
        } else {
          for (let i = 0; i < nSolve; i++) {
            const zj = unknownList[i]!;
            result.valuesByStringId[zj] = zCurr[i]!;
          }
        }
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
        if (polished) {
          result.converged = true;
          return true;
        }
        if (lambdaCurr > 1.0) {
          // Overshot lambda=1 without polishing cleanly; shrink ds and retry before lambda=1
          ds *= 0.5;
          if (ds < dsMin) break;
          continue;
        }
      }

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
 * Switched Evolution Pseudo-Transient Relaxation (SER) with singular-system SPD fallback.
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
  if (nSolve > 150) return false;
  const ptrStartMs = Date.now();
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
    if (Date.now() - ptrStartMs > 1200) break;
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

    const AFlat = new Float64Array(nSolve * nSolve);
    for (let i = 0; i < nSolve; i++) {
      const rowOffset = i * nSolve;
      const pattern = sparsityPattern[i] as Set<number>;
      const jRow = jacobianExprIds[i];
      if (jRow) {
        for (const j of pattern) {
          const jExprId = jRow[j] ?? -1;
          const v = evaluateInitJacobianEntry(
            arena,
            residualExprIds[i] ?? -1,
            jExprId,
            unknownList[j] ?? -1,
            R[i] ?? 0,
            result.valuesByStringId,
          );
          AFlat[rowOffset + j] = Number.isFinite(v) ? v : 0;
        }
      }
      const cap = bounds[i]?.nominal ?? 1.0;
      AFlat[rowOffset + i] = (AFlat[rowOffset + i] ?? 0) + (1.0 / deltaTau) * cap;
    }

    const negR = new Float64Array(nSolve);
    for (let i = 0; i < nSolve; i++) negR[i] = -(R[i] ?? 0);

    const dz = solveLinearOrTikhonov(AFlat, negR, nSolve, 1.0 / Math.max(deltaTau, 1e-6)).solution;

    let stepScale = 1.0;
    let isFiniteStep = true;
    for (let i = 0; i < nSolve; i++) {
      const stepVal = dz[i] ?? NaN;
      if (!Number.isFinite(stepVal)) {
        isFiniteStep = false;
        break;
      }
      const nom = bounds[i]?.nominal ?? 1.0;
      const maxStep = MAX_SCALED_STEP * nom;
      if (Math.abs(stepVal) > maxStep) {
        stepScale = Math.min(stepScale, maxStep / Math.abs(stepVal));
      }
    }

    const trialZ = new Float64Array(nSolve);
    for (let i = 0; i < nSolve && isFiniteStep; i++) {
      const b = bounds[i];
      const raw = (currentZ[i] ?? 0) + stepScale * (dz[i] ?? 0);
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

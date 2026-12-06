// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Advanced Metabolic Network & QSP Solvers.
 *
 * Implements:
 *   1. Parsimonious Flux Balance Analysis (pFBA)
 *   2. Minimization of Metabolic Adjustment (MOMA) for gene/reaction knockouts
 *   3. Combinatorial Bilevel OptKnock strain design
 *   4. Profile Likelihood Identifiability Analysis (Raue et al., 2009)
 *   5. Batched Virtual Population Ensemble Simulation (P5, P50, P95 & responder rate)
 */

import { solveFluxBalanceAnalysis, type FbaResult } from "./systems-biology.js";

// ─────────────────────────────────────────────────────────────────────────────
// Shared Linear Algebra & ADMM-KKT QP/LP Helpers
// ─────────────────────────────────────────────────────────────────────────────

function choleskyDecompose(A: Float64Array, n: number): Float64Array | null {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = A[i * n + j]!;
      for (let k = 0; k < j; k++) {
        sum -= L[i * n + k]! * L[j * n + k]!;
      }
      if (i === j) {
        if (sum <= 1e-14) return null;
        L[i * n + j] = Math.sqrt(sum);
      } else {
        L[i * n + j] = sum / L[j * n + j]!;
      }
    }
  }
  return L;
}

function choleskySolve(L: Float64Array, b: Float64Array, n: number): Float64Array {
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = b[i]!;
    for (let k = 0; k < i; k++) sum -= L[i * n + k]! * y[k]!;
    y[i] = sum / L[i * n + i]!;
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i]!;
    for (let k = i + 1; k < n; k++) sum -= L[k * n + i]! * x[k]!;
    x[i] = sum / L[i * n + i]!;
  }
  return x;
}

/**
 * Extracts linearly independent rows of [A | b] via Gauss-Jordan RREF
 * and checks algebraic consistency of A * v = b.
 */
function extractIndependentEqualities(
  A: readonly (readonly number[])[],
  b: readonly number[],
  nVars: number,
  tol = 1e-10,
): { consistent: boolean; Aind: number[][]; bind: number[] } {
  const m = A.length;
  if (m === 0) return { consistent: true, Aind: [], bind: [] };

  const aug = A.map((row, i) => [...row, b[i] ?? 0]);
  const origIdx = Array.from({ length: m }, (_, i) => i);
  const indepRows: number[] = [];

  let r = 0;
  for (let c = 0; c < nVars && r < m; c++) {
    let bestRow = r;
    let bestVal = Math.abs(aug[r]![c]!);
    for (let i = r + 1; i < m; i++) {
      const val = Math.abs(aug[i]![c]!);
      if (val > bestVal) {
        bestVal = val;
        bestRow = i;
      }
    }
    if (bestVal <= tol) continue;

    if (bestRow !== r) {
      [aug[r], aug[bestRow]] = [aug[bestRow]!, aug[r]!];
      [origIdx[r], origIdx[bestRow]] = [origIdx[bestRow]!, origIdx[r]!];
    }
    indepRows.push(origIdx[r]!);

    const piv = aug[r]![c]!;
    for (let j = c; j <= nVars; j++) aug[r]![j] = aug[r]![j]! / piv;
    for (let i = 0; i < m; i++) {
      if (i === r) continue;
      const factor = aug[i]![c]!;
      if (Math.abs(factor) <= tol) continue;
      for (let j = c; j <= nVars; j++) {
        aug[i]![j] = aug[i]![j]! - factor * aug[r]![j]!;
      }
    }
    r++;
  }

  for (let i = r; i < m; i++) {
    if (Math.abs(aug[i]![nVars]!) > 1e-6) {
      return { consistent: false, Aind: [], bind: [] };
    }
  }

  return {
    consistent: true,
    Aind: indepRows.map((idx) => [...A[idx]!]),
    bind: indepRows.map((idx) => b[idx] ?? 0),
  };
}

interface BoxQpProblem {
  readonly A: readonly (readonly number[])[];
  readonly b: readonly number[];
  readonly lb: readonly number[];
  readonly ub: readonly number[];
  readonly qDiag: readonly number[];
  readonly vRef: readonly number[] | Float64Array;
  readonly linearCost: readonly number[];
  readonly l1Weight?: readonly number[] | undefined;
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
}

/**
 * Exact Two-Phase Simplex LP solver:
 *   max_v  obj^T v
 *   s.t.   A * v = b,  lb <= v <= ub
 */
function solveExactBoundedLp(
  A_in: readonly (readonly number[])[],
  b_in: readonly number[],
  lb_in: readonly number[],
  ub_in: readonly number[],
  obj_in: readonly number[],
  maxIterations = 2500,
): { feasible: boolean; objectiveValue: number; fluxes: Float64Array } {
  const n = lb_in.length;
  for (let j = 0; j < n; j++) {
    if (lb_in[j]! > ub_in[j]! + 1e-9) {
      return { feasible: false, objectiveValue: -Infinity, fluxes: new Float64Array(n) };
    }
  }

  // Separate fixed variables (ub - lb <= 1e-12) and free variables
  const freeCols: number[] = [];
  const fixedVal = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    if (ub_in[j]! - lb_in[j]! <= 1e-12) {
      fixedVal[j] = 0.5 * (lb_in[j]! + ub_in[j]!);
    } else {
      freeCols.push(j);
    }
  }

  // Shift y_k = v_{freeCols[k]} - lb_{freeCols[k]} in [0, u_k]
  const p = freeCols.length;
  const A_free: number[][] = [];
  const b_shift: number[] = [];
  for (let i = 0; i < A_in.length; i++) {
    let rhs = b_in[i] ?? 0;
    const rowIn = A_in[i]!;
    for (let j = 0; j < n; j++) {
      if (ub_in[j]! - lb_in[j]! <= 1e-12) {
        rhs -= rowIn[j]! * fixedVal[j]!;
      } else {
        rhs -= rowIn[j]! * lb_in[j]!;
      }
    }
    A_free.push(freeCols.map((j) => rowIn[j]!));
    b_shift.push(rhs);
  }

  const eq = extractIndependentEqualities(A_free, b_shift, p);
  if (!eq.consistent) {
    return { feasible: false, objectiveValue: -Infinity, fluxes: new Float64Array(n) };
  }

  const me = eq.Aind.length;
  if (p === 0) {
    let objVal = 0;
    for (let j = 0; j < n; j++) objVal += obj_in[j]! * fixedVal[j]!;
    return { feasible: true, objectiveValue: objVal, fluxes: fixedVal };
  }

  const uBounds = freeCols.map((j) => ub_in[j]! - lb_in[j]!);
  // Rows: me equality rows + p upper-bound slack rows (y_k + s_k = u_k)
  const numRows = me + p;
  const numStruct = p + p; // [y_0..y_{p-1}, s_0..s_{p-1}]
  const numArt = me;
  const numCols = numStruct + numArt;

  const T: number[][] = Array.from({ length: numRows + 1 }, () => new Array<number>(numCols + 1).fill(0));
  const basic = new Array<number>(numRows);

  for (let i = 0; i < me; i++) {
    let rhs = eq.bind[i]!;
    const sign = rhs < 0 ? -1 : 1;
    rhs = Math.abs(rhs);
    for (let k = 0; k < p; k++) T[i]![k] = sign * eq.Aind[i]![k]!;
    const aCol = numStruct + i;
    T[i]![aCol] = 1;
    T[i]![numCols] = rhs;
    basic[i] = aCol;
  }

  for (let k = 0; k < p; k++) {
    const r = me + k;
    T[r]![k] = 1;
    T[r]![p + k] = 1;
    T[r]![numCols] = uBounds[k]!;
    basic[r] = p + k;
  }

  const pivot = (leaveRow: number, enterCol: number): void => {
    const piv = T[leaveRow]![enterCol]!;
    for (let c = 0; c <= numCols; c++) T[leaveRow]![c] = T[leaveRow]![c]! / piv;
    for (let r = 0; r <= numRows; r++) {
      if (r === leaveRow) continue;
      const f = T[r]![enterCol]!;
      if (Math.abs(f) > 1e-15) {
        for (let c = 0; c <= numCols; c++) T[r]![c] = T[r]![c]! - f * T[leaveRow]![c]!;
      }
    }
    basic[leaveRow] = enterCol;
  };

  const runSimplex = (maxCol: number): void => {
    for (let iter = 0; iter < maxIterations; iter++) {
      let enterCol = -1;
      let minRC = -1e-9;
      for (let c = 0; c < maxCol; c++) {
        const rc = T[numRows]![c]!;
        if (rc < minRC) {
          minRC = rc;
          enterCol = c;
        }
      }
      if (enterCol < 0) break;

      let leaveRow = -1;
      let minRatio = Infinity;
      for (let r = 0; r < numRows; r++) {
        const a = T[r]![enterCol]!;
        if (a > 1e-10) {
          const ratio = Math.max(0, T[r]![numCols]!) / a;
          if (ratio < minRatio - 1e-12) {
            minRatio = ratio;
            leaveRow = r;
          }
        }
      }
      if (leaveRow < 0) break;
      pivot(leaveRow, enterCol);
    }
  };

  // Phase I: minimize sum of artificial variables (maximize -sum a_i => row[c] = -sum_i T[i][c])
  if (numArt > 0) {
    for (let i = 0; i < me; i++) {
      for (let c = 0; c < numStruct; c++) T[numRows]![c] = T[numRows]![c]! - T[i]![c]!;
      T[numRows]![numCols] = T[numRows]![numCols]! - T[i]![numCols]!;
    }
    runSimplex(numStruct);
    if (T[numRows]![numCols]! < -1e-6) {
      return { feasible: false, objectiveValue: -Infinity, fluxes: new Float64Array(n) };
    }
    // Pivot out any zero-level artificial variables
    for (let r = 0; r < numRows; r++) {
      if (basic[r]! >= numStruct) {
        let enterCol = -1;
        let maxAbs = 1e-9;
        for (let c = 0; c < numStruct; c++) {
          const v = Math.abs(T[r]![c]!);
          if (v > maxAbs) {
            maxAbs = v;
            enterCol = c;
          }
        }
        if (enterCol >= 0) pivot(r, enterCol);
      }
    }
  }

  // Phase II: maximize sum_k obj[freeCols[k]] * y_k
  for (let c = 0; c <= numCols; c++) T[numRows]![c] = 0;
  for (let k = 0; k < p; k++) T[numRows]![k] = -obj_in[freeCols[k]!]!;
  for (let r = 0; r < numRows; r++) {
    const bCol = basic[r]!;
    if (bCol < p) {
      const f = T[numRows]![bCol]!;
      if (Math.abs(f) > 1e-15) {
        for (let c = 0; c <= numCols; c++) T[numRows]![c] = T[numRows]![c]! - f * T[r]![c]!;
      }
    }
  }
  runSimplex(numStruct);

  const fluxes = new Float64Array(fixedVal);
  for (let k = 0; k < p; k++) fluxes[freeCols[k]!] = lb_in[freeCols[k]!]!;
  for (let r = 0; r < numRows; r++) {
    const bCol = basic[r]!;
    if (bCol < p) {
      const origIdx = freeCols[bCol]!;
      const val = lb_in[origIdx]! + Math.max(0, Math.min(uBounds[bCol]!, T[r]![numCols]!));
      fluxes[origIdx] = val;
    }
  }

  let objVal = 0;
  for (let j = 0; j < n; j++) objVal += obj_in[j]! * fluxes[j]!;
  return { feasible: true, objectiveValue: objVal, fluxes };
}

/**
 * Solves min sum |v_j| s.t. A * v = b, lb <= v <= ub exactly via Two-Phase Simplex splitting.
 */
function solveExactMinL1Lp(
  A: readonly (readonly number[])[],
  b: readonly number[],
  lb: readonly number[],
  ub: readonly number[],
): { feasible: boolean; fluxes: Float64Array } {
  const n = lb.length;
  const A_split: number[][] = A.map(() => []);
  const lbSplit: number[] = [];
  const ubSplit: number[] = [];
  const objSplit: number[] = [];
  const posIdx = new Array<number>(n).fill(-1);
  const negIdx = new Array<number>(n).fill(-1);

  for (let j = 0; j < n; j++) {
    const l = lb[j]!;
    const u = ub[j]!;
    if (l >= 0) {
      posIdx[j] = lbSplit.length;
      lbSplit.push(l);
      ubSplit.push(u);
      objSplit.push(-1);
      for (let i = 0; i < A.length; i++) A_split[i]!.push(A[i]![j]!);
    } else if (u <= 0) {
      negIdx[j] = lbSplit.length;
      lbSplit.push(-u);
      ubSplit.push(-l);
      objSplit.push(-1);
      for (let i = 0; i < A.length; i++) A_split[i]!.push(-A[i]![j]!);
    } else {
      posIdx[j] = lbSplit.length;
      lbSplit.push(0);
      ubSplit.push(u);
      objSplit.push(-1);
      for (let i = 0; i < A.length; i++) A_split[i]!.push(A[i]![j]!);

      negIdx[j] = lbSplit.length;
      lbSplit.push(0);
      ubSplit.push(-l);
      objSplit.push(-1);
      for (let i = 0; i < A.length; i++) A_split[i]!.push(-A[i]![j]!);
    }
  }

  const lp = solveExactBoundedLp(A_split, b, lbSplit, ubSplit, objSplit);
  const fluxes = new Float64Array(n);
  if (!lp.feasible) return { feasible: false, fluxes };
  for (let j = 0; j < n; j++) {
    const vp = posIdx[j]! >= 0 ? lp.fluxes[posIdx[j]!]! : 0;
    const vn = negIdx[j]! >= 0 ? lp.fluxes[negIdx[j]!]! : 0;
    fluxes[j] = vp - vn;
  }
  return { feasible: true, fluxes };
}

interface BoxQpResult {
  readonly feasible: boolean;
  readonly fluxes: Float64Array;
  readonly maxEqResidual: number;
}

/**
 * Solves convex box-constrained QP / L1+L2 / LP problems:
 *   min_v  sum_j [ 0.5*q_j*(v_j - vRef_j)^2 + linearCost_j*v_j + l1Weight_j*|v_j| ]
 *   s.t.   A * v = b,  lb <= v <= ub
 * using ADMM with pre-factored Cholesky KKT projection.
 */
function solveBoxConstrainedQp(prob: BoxQpProblem): BoxQpResult {
  const n = prob.lb.length;
  const maxIter = prob.maxIterations ?? 1200;
  const tol = prob.tolerance ?? 1e-8;

  for (let j = 0; j < n; j++) {
    if (prob.lb[j]! > prob.ub[j]! + 1e-9) {
      return { feasible: false, fluxes: new Float64Array(n), maxEqResidual: Infinity };
    }
  }

  const eq = extractIndependentEqualities(prob.A, prob.b, n);
  if (!eq.consistent) {
    return { feasible: false, fluxes: new Float64Array(n), maxEqResidual: Infinity };
  }

  const A = eq.Aind;
  const b = eq.bind;
  const m = A.length;

  // Choose ADMM penalty rho scaled to problem magnitude
  let maxQ = 0;
  let maxCost = 0;
  for (let j = 0; j < n; j++) {
    maxQ = Math.max(maxQ, Math.abs(prob.qDiag[j]!));
    maxCost = Math.max(maxCost, Math.abs(prob.linearCost[j]!), Math.abs(prob.l1Weight?.[j] ?? 0));
  }
  const rho = Math.max(0.5, Math.min(20.0, maxQ > 0 ? maxQ : Math.max(1.0, maxCost)));

  const dInv = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    dInv[j] = 1.0 / (prob.qDiag[j]! + rho);
  }

  // Factor M = A * D^-1 * A^T once
  let L: Float64Array | null = null;
  if (m > 0) {
    const M = new Float64Array(m * m);
    for (let i = 0; i < m; i++) {
      for (let k = i; k < m; k++) {
        let sum = 0;
        const rowI = A[i]!;
        const rowK = A[k]!;
        for (let j = 0; j < n; j++) {
          sum += rowI[j]! * dInv[j]! * rowK[j]!;
        }
        M[i * m + k] = sum;
        M[k * m + i] = sum;
      }
      M[i * m + i] = M[i * m + i]! + 1e-12;
    }
    L = choleskyDecompose(M, m);
    if (!L) {
      return { feasible: false, fluxes: new Float64Array(n), maxEqResidual: Infinity };
    }
  }

  const v = new Float64Array(n);
  const z = new Float64Array(n);
  const u = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    z[j] = Math.max(prob.lb[j]!, Math.min(prob.ub[j]!, prob.vRef[j]!));
  }

  const g = new Float64Array(n);
  const rhs = new Float64Array(m);
  const alphaRelax = 1.5;

  for (let iter = 0; iter < maxIter; iter++) {
    // 1. v-update: affine equality projection
    for (let j = 0; j < n; j++) {
      g[j] = prob.qDiag[j]! * prob.vRef[j]! - prob.linearCost[j]! + rho * (z[j]! - u[j]!);
    }

    if (m > 0 && L) {
      for (let i = 0; i < m; i++) {
        let s = -b[i]!;
        const row = A[i]!;
        for (let j = 0; j < n; j++) s += row[j]! * dInv[j]! * g[j]!;
        rhs[i] = s;
      }
      const mu = choleskySolve(L, rhs, m);
      for (let j = 0; j < n; j++) {
        let aTmu = 0;
        for (let i = 0; i < m; i++) aTmu += A[i]![j]! * mu[i]!;
        v[j] = dInv[j]! * (g[j]! - aTmu);
      }
    } else {
      for (let j = 0; j < n; j++) v[j] = dInv[j]! * g[j]!;
    }

    // 2. z-update with over-relaxation + soft-thresholding + box clamping
    let primalRes = 0;
    let dualRes = 0;
    for (let j = 0; j < n; j++) {
      const zOld = z[j]!;
      const vHat = alphaRelax * v[j]! + (1 - alphaRelax) * zOld;
      let target = vHat + u[j]!;
      const w1 = prob.l1Weight?.[j] ?? 0;
      if (w1 > 0) {
        const thresh = w1 / rho;
        if (target > thresh) target -= thresh;
        else if (target < -thresh) target += thresh;
        else target = 0;
      }
      const zNew = Math.max(prob.lb[j]!, Math.min(prob.ub[j]!, target));
      z[j] = zNew;
      u[j] = u[j]! + vHat - zNew;

      primalRes = Math.max(primalRes, Math.abs(v[j]! - zNew));
      dualRes = Math.max(dualRes, rho * Math.abs(zNew - zOld));
    }

    if (iter > 20 && primalRes < tol && dualRes < tol) break;
  }

  // Evaluate feasibility using box-clamped z and check S*z = 0
  let maxEqResidual = 0;
  for (let i = 0; i < prob.A.length; i++) {
    let s = -(prob.b[i] ?? 0);
    const row = prob.A[i]!;
    for (let j = 0; j < n; j++) s += row[j]! * z[j]!;
    maxEqResidual = Math.max(maxEqResidual, Math.abs(s));
  }

  return {
    feasible: maxEqResidual < 1e-4,
    fluxes: z,
    maxEqResidual,
  };
}

function scaleStoichiometry(S: readonly (readonly number[])[]): readonly (readonly number[])[] {
  let normSq = 0;
  for (let i = 0; i < S.length; i++) {
    for (let j = 0; j < S[i]!.length; j++) {
      normSq += S[i]![j]! * S[i]![j]!;
    }
  }
  const scale = Math.max(1.0, Math.sqrt(normSq));
  return scale > 1.0 ? S.map((row) => row.map((v) => v / scale)) : S;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Parsimonious Flux Balance Analysis (pFBA)
// ─────────────────────────────────────────────────────────────────────────────

export interface ParsimoniousFbaOptions {
  /** Norm minimized in stage 2: `"l1_l2"` (default, minimum L1 with unique L2 tie-break), `"l1"`, or `"l2"`. */
  readonly norm?: "l1" | "l2" | "l1_l2" | undefined;
  readonly maxFbaIterations?: number | undefined;
  readonly maxStage2Iterations?: number | undefined;
  readonly tolerance?: number | undefined;
}

export interface ParsimoniousFbaResult extends FbaResult {
  /** L1 flux norm sum |v_j| at optimal objective. */
  readonly totalFluxL1: number;
  /** L2 squared flux norm sum v_j^2 at optimal objective. */
  readonly totalFluxL2: number;
}

/**
 * Parsimonious Flux Balance Analysis (pFBA):
 *   Stage 1: Maximizes `objective^T v` via `solveFluxBalanceAnalysis`.
 *   Stage 2: Minimizes total metabolic flux norm (L1/L2) while maintaining optimal objective and S*v = 0.
 */
export function solveParsimoniousFba(
  stoichiometry: readonly (readonly number[])[],
  lowerBounds: readonly number[],
  upperBounds: readonly number[],
  objective: readonly number[],
  opts?: ParsimoniousFbaOptions,
): ParsimoniousFbaResult {
  const n = objective.length;
  const scaledS = scaleStoichiometry(stoichiometry);
  const fbaRes = solveFluxBalanceAnalysis(scaledS, lowerBounds, upperBounds, objective, opts?.maxFbaIterations ?? 2500);

  if (!fbaRes.feasible) {
    return {
      feasible: false,
      objectiveValue: fbaRes.objectiveValue,
      totalFluxL1: 0,
      totalFluxL2: 0,
      fluxes: fbaRes.fluxes,
    };
  }

  // Compute exact LP optimal objective to avoid gradient-ascent residual mismatch in stage 2
  const zerosM = new Array<number>(stoichiometry.length).fill(0);
  const exactLp = solveExactBoundedLp(stoichiometry, zerosM, lowerBounds, upperBounds, objective);
  if (!exactLp.feasible) {
    return {
      feasible: false,
      objectiveValue: fbaRes.objectiveValue,
      totalFluxL1: 0,
      totalFluxL2: 0,
      fluxes: fbaRes.fluxes,
    };
  }
  const zExact = Math.max(fbaRes.objectiveValue * 0.999999, exactLp.objectiveValue);

  const normMode = opts?.norm ?? "l1_l2";
  let fluxes: Float64Array;
  let stage2Feasible = false;

  if (normMode === "l1") {
    const minL1 = solveExactMinL1Lp([...stoichiometry, objective], [...zerosM, zExact], lowerBounds, upperBounds);
    stage2Feasible = minL1.feasible;
    fluxes = minL1.feasible ? minL1.fluxes : exactLp.fluxes;
  } else if (normMode === "l1_l2") {
    const minL1 = solveExactMinL1Lp([...stoichiometry, objective], [...zerosM, zExact], lowerBounds, upperBounds);
    const warmStart = minL1.feasible ? minL1.fluxes : exactLp.fluxes;
    const stage2 = solveBoxConstrainedQp({
      A: [...stoichiometry, objective],
      b: [...zerosM, zExact],
      lb: lowerBounds,
      ub: upperBounds,
      qDiag: new Array<number>(n).fill(1e-4),
      vRef: warmStart,
      linearCost: new Array<number>(n).fill(0),
      l1Weight: new Array<number>(n).fill(1.0),
      maxIterations: opts?.maxStage2Iterations ?? 1500,
      tolerance: opts?.tolerance ?? 1e-8,
    });
    stage2Feasible = stage2.feasible || minL1.feasible;
    fluxes = stage2.feasible ? stage2.fluxes : warmStart;
  } else {
    const stage2 = solveBoxConstrainedQp({
      A: [...stoichiometry, objective],
      b: [...zerosM, zExact],
      lb: lowerBounds,
      ub: upperBounds,
      qDiag: new Array<number>(n).fill(1.0),
      vRef: new Array<number>(n).fill(0),
      linearCost: new Array<number>(n).fill(0),
      maxIterations: opts?.maxStage2Iterations ?? 1500,
      tolerance: opts?.tolerance ?? 1e-8,
    });
    stage2Feasible = stage2.feasible;
    fluxes = stage2.feasible ? stage2.fluxes : exactLp.fluxes;
  }

  let obj = 0;
  let l1 = 0;
  let l2 = 0;
  for (let j = 0; j < n; j++) {
    const vj = fluxes[j]!;
    obj += objective[j]! * vj;
    l1 += Math.abs(vj);
    l2 += vj * vj;
  }

  return {
    feasible: stage2Feasible || exactLp.feasible,
    objectiveValue: obj,
    totalFluxL1: l1,
    totalFluxL2: l2,
    fluxes,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Minimization of Metabolic Adjustment (MOMA)
// ─────────────────────────────────────────────────────────────────────────────

export interface MomaOptions {
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
}

export interface MomaResult {
  readonly feasible: boolean;
  readonly fluxes: Float64Array;
  /** Squared Euclidean flux distance ||v - v_wt||_2^2. */
  readonly distanceSquared: number;
  /** Euclidean flux distance ||v - v_wt||_2. */
  readonly l2Distance: number;
}

/**
 * Minimization of Metabolic Adjustment (MOMA) knockout solver:
 *   min_v  ||v - v_wt||_2^2
 *   s.t.   S * v = 0,  lb <= v <= ub,  v[k] = 0 for k in knockoutIndices.
 */
export function solveMoma(
  stoichiometry: readonly (readonly number[])[],
  lowerBounds: readonly number[],
  upperBounds: readonly number[],
  wildTypeFluxes: readonly number[] | Float64Array,
  knockoutIndices: readonly number[],
  opts?: MomaOptions,
): MomaResult {
  const n = lowerBounds.length;
  if (upperBounds.length !== n || wildTypeFluxes.length !== n) {
    throw new Error("lowerBounds, upperBounds, and wildTypeFluxes must have equal length.");
  }

  const lb = [...lowerBounds];
  const ub = [...upperBounds];
  for (const k of knockoutIndices) {
    if (k < 0 || k >= n) throw new Error(`Knockout index ${k} out of bounds [0, ${n}).`);
    lb[k] = 0;
    ub[k] = 0;
  }

  const qp = solveBoxConstrainedQp({
    A: stoichiometry,
    b: new Array<number>(stoichiometry.length).fill(0),
    lb,
    ub,
    qDiag: new Array<number>(n).fill(1.0),
    vRef: Array.from(wildTypeFluxes),
    linearCost: new Array<number>(n).fill(0),
    maxIterations: opts?.maxIterations ?? 1500,
    tolerance: opts?.tolerance ?? 1e-8,
  });

  let distSq = 0;
  for (let j = 0; j < n; j++) {
    const d = qp.fluxes[j]! - wildTypeFluxes[j]!;
    distSq += d * d;
  }

  return {
    feasible: qp.feasible,
    fluxes: qp.fluxes,
    distanceSquared: distSq,
    l2Distance: Math.sqrt(distSq),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Combinatorial Bilevel OptKnock Strain Design
// ─────────────────────────────────────────────────────────────────────────────

export interface OptKnockOptions {
  /** Minimum required biomass flux for a knockout mutant to be considered viable (default: 1e-4). */
  readonly minBiomass?: number | undefined;
  /** Maximum number of knockout combinations to evaluate (default: 4000). */
  readonly maxEvaluations?: number | undefined;
}

export interface OptKnockResult {
  readonly feasible: boolean;
  readonly knockouts: number[];
  readonly targetFlux: number;
  readonly biomassFlux: number;
  readonly wildTypeTargetFlux: number;
  readonly wildTypeBiomassFlux: number;
  readonly fluxes: Float64Array;
  readonly evaluatedCombinations: number;
}

function solveBilevelInnerOptKnock(
  S: readonly (readonly number[])[],
  lbBase: readonly number[],
  ubBase: readonly number[],
  biomassIdx: number,
  targetIdx: number,
  knockouts: readonly number[],
): { viable: boolean; biomassFlux: number; targetFlux: number; fluxes: Float64Array } {
  const n = lbBase.length;
  const lb = [...lbBase];
  const ub = [...ubBase];
  for (const k of knockouts) {
    lb[k] = 0;
    ub[k] = 0;
  }

  const objBio = new Array<number>(n).fill(0);
  objBio[biomassIdx] = 1;
  const zerosB = new Array<number>(S.length).fill(0);

  const bioRes = solveExactBoundedLp(S, zerosB, lb, ub, objBio);
  if (!bioRes.feasible) {
    return { viable: false, biomassFlux: 0, targetFlux: 0, fluxes: bioRes.fluxes };
  }

  const muMax = bioRes.fluxes[biomassIdx]!;

  // Tie-break at optimal biomass: maximize targetIdx subject to v[biomassIdx] = muMax
  const rowBio = new Array<number>(n).fill(0);
  rowBio[biomassIdx] = 1;
  const objTgt = new Array<number>(n).fill(0);
  objTgt[targetIdx] = 1;

  const tgtRes = solveExactBoundedLp([...S, rowBio], [...zerosB, muMax], lb, ub, objTgt);
  const finalFluxes = tgtRes.feasible ? tgtRes.fluxes : bioRes.fluxes;
  return {
    viable: true,
    biomassFlux: finalFluxes[biomassIdx]!,
    targetFlux: finalFluxes[targetIdx]!,
    fluxes: finalFluxes,
  };
}

/**
 * Combinatorial Bilevel OptKnock solver:
 * Finds up to `maxKnockouts` reaction knockouts from `candidateIndices` that maximize
 * `v[targetIdx]` while the inner cell maximizes growth `v[biomassIdx]`.
 */
export function solveOptKnock(
  stoichiometry: readonly (readonly number[])[],
  lowerBounds: readonly number[],
  upperBounds: readonly number[],
  biomassIdx: number,
  targetIdx: number,
  maxKnockouts: number,
  candidateIndices: readonly number[],
  opts?: OptKnockOptions,
): OptKnockResult {
  const n = lowerBounds.length;
  if (biomassIdx < 0 || biomassIdx >= n || targetIdx < 0 || targetIdx >= n) {
    throw new Error("biomassIdx and targetIdx must be valid reaction indices.");
  }
  const minBiomass = opts?.minBiomass ?? 1e-4;
  const maxEvals = opts?.maxEvaluations ?? 4000;

  const wt = solveBilevelInnerOptKnock(stoichiometry, lowerBounds, upperBounds, biomassIdx, targetIdx, []);
  let evaluated = 1;

  let bestKnockouts: number[] = [];
  let bestTarget = wt.viable ? wt.targetFlux : -Infinity;
  let bestBiomass = wt.viable ? wt.biomassFlux : 0;
  let bestFluxes = wt.fluxes;
  let anyViable = wt.viable;

  const filteredCandidates = candidateIndices.filter(
    (idx) => idx >= 0 && idx < n && idx !== biomassIdx && idx !== targetIdx,
  );

  // Enumerate subsets of size 1..maxKnockouts in BFS order so fewer knockouts win ties
  const current: number[] = [];
  const enumerate = (kTarget: number, startPos: number): void => {
    if (evaluated >= maxEvals) return;
    if (current.length === kTarget) {
      evaluated++;
      const res = solveBilevelInnerOptKnock(stoichiometry, lowerBounds, upperBounds, biomassIdx, targetIdx, current);
      if (res.viable && res.biomassFlux >= minBiomass) {
        anyViable = true;
        if (
          res.targetFlux > bestTarget + 1e-6 ||
          (Math.abs(res.targetFlux - bestTarget) <= 1e-6 && current.length < bestKnockouts.length)
        ) {
          bestTarget = res.targetFlux;
          bestBiomass = res.biomassFlux;
          bestKnockouts = [...current];
          bestFluxes = res.fluxes;
        }
      }
      return;
    }

    for (let i = startPos; i < filteredCandidates.length; i++) {
      if (evaluated >= maxEvals) break;
      current.push(filteredCandidates[i]!);
      enumerate(kTarget, i + 1);
      current.pop();
    }
  };

  for (let k = 1; k <= maxKnockouts && evaluated < maxEvals; k++) {
    enumerate(k, 0);
  }

  return {
    feasible: anyViable,
    knockouts: bestKnockouts,
    targetFlux: anyViable ? bestTarget : 0,
    biomassFlux: anyViable ? bestBiomass : 0,
    wildTypeTargetFlux: wt.targetFlux,
    wildTypeBiomassFlux: wt.biomassFlux,
    fluxes: bestFluxes,
    evaluatedCombinations: evaluated,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Profile Likelihood Identifiability Analysis
// ─────────────────────────────────────────────────────────────────────────────

export type ProfileIdentifiabilityClass = "identifiable" | "practically_unidentifiable" | "structurally_unidentifiable";

export interface ProfileLikelihoodOptions {
  /** Number of grid steps on each side of the MLE (default: 15 -> 31 total points). */
  readonly numGridPoints?: number | undefined;
  /** Relative scan half-width around MLE when bounds are omitted (default: 0.6). */
  readonly stepFraction?: number | undefined;
  /** Optional parameter bounds `[min, max]` per parameter. */
  readonly bounds?: readonly (readonly [number, number])[] | undefined;
  /** Confidence level in (0, 1) for chi-square(1) threshold (default: 0.95 -> 3.84146). */
  readonly confidenceLevel?: number | undefined;
  /** Explicit chi-square(1) threshold (overrides `confidenceLevel` if provided). */
  readonly thresholdDeltaChi2?: number | undefined;
  /** Flatness threshold on max(deltaChi2) to flag structural unidentifiability (default: 1e-3). */
  readonly flatTolerance?: number | undefined;
  /** Whether to re-optimize nuisance parameters at each fixed grid value (default: true). */
  readonly reoptimize?: boolean | undefined;
  /** Maximum inner optimizer iterations per grid point (default: 80). */
  readonly maxOptIterations?: number | undefined;
}

export interface ParameterProfile {
  readonly paramName: string;
  readonly mle: number;
  readonly grid: Float64Array;
  readonly nll: Float64Array;
  readonly deltaChi2: Float64Array;
  readonly classification: ProfileIdentifiabilityClass;
  readonly ciLower: number;
  readonly ciUpper: number;
  readonly maxDeltaChi2: number;
}

export interface ProfileLikelihoodResult {
  readonly paramNames: readonly string[];
  readonly mleNll: number;
  readonly thresholdDeltaChi2: number;
  readonly profiles: Record<string, ParameterProfile>;
}

function erfinvApprox(y: number): number {
  const a = 0.147;
  const ln = Math.log(1 - y * y);
  const t = 2 / (Math.PI * a) + ln / 2;
  const s = Math.sign(y);
  return s * Math.sqrt(Math.sqrt(t * t - ln / a) - t);
}

function chi2Quantile1Dof(confidenceLevel: number): number {
  if (Math.abs(confidenceLevel - 0.95) < 1e-12) return 3.841458820694124;
  if (Math.abs(confidenceLevel - 0.99) < 1e-12) return 6.634896601021215;
  if (Math.abs(confidenceLevel - 0.9) < 1e-12) return 2.705543454095404;
  const z = Math.SQRT2 * erfinvApprox(confidenceLevel);
  return z * z;
}

/**
 * Damped BFGS optimizer for nuisance parameters theta_{-fixedIdx} minimizing `evalNll`.
 */
function optimizeNuisanceParams(
  thetaFull: number[],
  fixedIdx: number,
  fixedVal: number,
  safeEval: (vec: readonly number[]) => number,
  bounds?: readonly (readonly [number, number])[],
  maxIter = 80,
): { theta: number[]; nll: number } {
  const p = thetaFull.length;
  const freeIndices: number[] = [];
  for (let j = 0; j < p; j++) if (j !== fixedIdx) freeIndices.push(j);

  const cur = [...thetaFull];
  cur[fixedIdx] = fixedVal;
  let fCur = safeEval(cur);

  if (freeIndices.length === 0) {
    return { theta: cur, nll: fCur };
  }

  const d = freeIndices.length;
  const clampFree = (vec: number[]): void => {
    vec[fixedIdx] = fixedVal;
    if (!bounds) return;
    for (const j of freeIndices) {
      const b = bounds[j];
      if (b) vec[j] = Math.max(b[0], Math.min(b[1], vec[j]!));
    }
  };
  clampFree(cur);
  fCur = safeEval(cur);

  const grad = (vec: readonly number[]): Float64Array => {
    const g = new Float64Array(d);
    const eps = 1e-6;
    for (let k = 0; k < d; k++) {
      const j = freeIndices[k]!;
      const h = eps * Math.max(1e-2, Math.abs(vec[j]!));
      const vp = [...vec];
      const vm = [...vec];
      vp[j] = vec[j]! + h;
      vm[j] = vec[j]! - h;
      const fp = safeEval(vp);
      const fm = safeEval(vm);
      if (Number.isFinite(fp) && Number.isFinite(fm)) {
        g[k] = (fp - fm) / (2 * h);
      } else if (Number.isFinite(fp)) {
        g[k] = (fp - fCur) / h;
      } else if (Number.isFinite(fm)) {
        g[k] = (fCur - fm) / h;
      } else {
        g[k] = 0;
      }
    }
    return g;
  };

  // Inverse Hessian approximation H (d x d), diagonally scaled by parameter magnitude
  const H = new Float64Array(d * d);
  const resetDiagH = (): void => {
    H.fill(0);
    for (let k = 0; k < d; k++) {
      const scale = Math.max(0.1, Math.abs(cur[freeIndices[k]!]!));
      H[k * d + k] = scale * scale;
    }
  };
  resetDiagH();

  let gCur = grad(cur);

  for (let iter = 0; iter < maxIter; iter++) {
    let gNorm = 0;
    for (let k = 0; k < d; k++) gNorm = Math.max(gNorm, Math.abs(gCur[k]!));
    if (gNorm < 1e-7) break;

    const tryLineSearch = (dir: Float64Array): { accepted: boolean; nextVec: number[]; fNext: number } => {
      // Cap initial step so no free coordinate jumps more than 50% of its scale in one trial
      let maxRelMove = 0;
      for (let k = 0; k < d; k++) {
        const j = freeIndices[k]!;
        const scale = Math.max(0.2, Math.abs(cur[j]!));
        maxRelMove = Math.max(maxRelMove, Math.abs(dir[k]!) / scale);
      }
      let step = maxRelMove > 0.5 ? 0.5 / maxRelMove : 1.0;
      for (let ls = 0; ls < 35; ls++) {
        const cand = [...cur];
        for (let k = 0; k < d; k++) {
          const j = freeIndices[k]!;
          cand[j] = cur[j]! + step * dir[k]!;
        }
        clampFree(cand);
        const fc = safeEval(cand);
        if (fc < fCur - 1e-14) {
          return { accepted: true, nextVec: cand, fNext: fc };
        }
        step *= 0.5;
      }
      return { accepted: false, nextVec: cur, fNext: fCur };
    };

    // Direction dir = -H * gCur
    const dir = new Float64Array(d);
    let slope = 0;
    for (let a = 0; a < d; a++) {
      let s = 0;
      for (let b = 0; b < d; b++) s -= H[a * d + b]! * gCur[b]!;
      dir[a] = s;
      slope += s * gCur[a]!;
    }
    if (slope >= 0) {
      resetDiagH();
      for (let k = 0; k < d; k++) dir[k] = -H[k * d + k]! * gCur[k]!;
    }

    let lsRes = tryLineSearch(dir);
    if (!lsRes.accepted) {
      resetDiagH();
      for (let k = 0; k < d; k++) dir[k] = -H[k * d + k]! * gCur[k]!;
      lsRes = tryLineSearch(dir);
    }
    if (!lsRes.accepted) {
      for (let k = 0; k < d; k++) dir[k] = -gCur[k]!;
      lsRes = tryLineSearch(dir);
    }
    if (!lsRes.accepted) break;

    const { nextVec, fNext } = lsRes;

    const gNext = grad(nextVec);
    const s = new Float64Array(d);
    const y = new Float64Array(d);
    let sy = 0;
    for (let k = 0; k < d; k++) {
      const j = freeIndices[k]!;
      s[k] = nextVec[j]! - cur[j]!;
      y[k] = gNext[k]! - gCur[k]!;
      sy += s[k]! * y[k]!;
    }

    if (sy > 1e-12) {
      // BFGS inverse Hessian update
      const Hy = new Float64Array(d);
      let yHy = 0;
      for (let a = 0; a < d; a++) {
        let sum = 0;
        for (let b = 0; b < d; b++) sum += H[a * d + b]! * y[b]!;
        Hy[a] = sum;
        yHy += y[a]! * sum;
      }
      const invSy = 1.0 / sy;
      const coeff = (sy + yHy) * invSy * invSy;
      for (let a = 0; a < d; a++) {
        for (let b = 0; b < d; b++) {
          H[a * d + b] = H[a * d + b]! + coeff * s[a]! * s[b]! - invSy * (Hy[a]! * s[b]! + s[a]! * Hy[b]!);
        }
      }
    }

    for (let j = 0; j < p; j++) cur[j] = nextVec[j]!;
    fCur = fNext;
    gCur = gNext;
  }

  return { theta: cur, nll: fCur };
}

/**
 * Computes Profile Likelihood curves (Raue et al., 2009) around the MLE `theta` by scanning
 * each parameter across a grid while re-optimizing nuisance parameters, classifying each
 * parameter as `"identifiable"`, `"practically_unidentifiable"`, or `"structurally_unidentifiable"`.
 */
export function computeProfileLikelihood(
  paramNames: readonly string[],
  theta: readonly number[] | Readonly<Record<string, number>>,
  evalNll: (thetaVec: readonly number[]) => number,
  opts?: ProfileLikelihoodOptions,
): ProfileLikelihoodResult {
  const p = paramNames.length;
  if (p === 0) throw new Error("paramNames must not be empty.");

  const thetaMle: number[] = Array.isArray(theta)
    ? [...theta]
    : paramNames.map((name) => {
        const val = (theta as Readonly<Record<string, number>>)[name];
        if (val === undefined) throw new Error(`Missing parameter '${name}' in theta.`);
        return val;
      });
  if (thetaMle.length !== p) {
    throw new Error(`theta length (${thetaMle.length}) does not match paramNames (${p}).`);
  }

  const safeEval = (vec: readonly number[]): number => {
    try {
      const val = evalNll(vec);
      return Number.isFinite(val) ? val : 1e30;
    } catch {
      return 1e30;
    }
  };

  const mleNll = safeEval(thetaMle);
  const nSide = Math.max(2, opts?.numGridPoints ?? 15);
  const totalPts = 2 * nSide + 1;
  const stepFrac = opts?.stepFraction ?? 0.6;
  const thresholdDeltaChi2 = opts?.thresholdDeltaChi2 ?? chi2Quantile1Dof(opts?.confidenceLevel ?? 0.95);
  const flatTol = opts?.flatTolerance ?? 1e-3;
  const reoptimize = opts?.reoptimize ?? true;
  const maxOptIter = opts?.maxOptIterations ?? 120;

  const profiles: Record<string, ParameterProfile> = {};

  for (let i = 0; i < p; i++) {
    const mle = thetaMle[i]!;
    const bound = opts?.bounds?.[i];
    const span = stepFrac * Math.max(0.5, Math.abs(mle));
    const minVal = bound ? bound[0] : mle - span;
    const maxVal = bound ? bound[1] : mle + span;

    const grid = new Float64Array(totalPts);
    const nllArr = new Float64Array(totalPts);
    const deltaChi2 = new Float64Array(totalPts);

    // Center point = MLE
    grid[nSide] = mle;
    nllArr[nSide] = mleNll;
    deltaChi2[nSide] = 0;

    // March right from MLE -> maxVal with continuation warm-start
    let warmRight = [...thetaMle];
    for (let s = 1; s <= nSide; s++) {
      const val = mle + (s / nSide) * (maxVal - mle);
      const idx = nSide + s;
      grid[idx] = val;
      if (reoptimize) {
        const res = optimizeNuisanceParams(warmRight, i, val, safeEval, opts?.bounds, maxOptIter);
        warmRight = res.theta;
        nllArr[idx] = res.nll;
      } else {
        const vec = [...thetaMle];
        vec[i] = val;
        nllArr[idx] = safeEval(vec);
      }
      deltaChi2[idx] = Math.max(0, 2 * (nllArr[idx]! - mleNll));
    }

    // March left from MLE -> minVal with continuation warm-start
    let warmLeft = [...thetaMle];
    for (let s = 1; s <= nSide; s++) {
      const val = mle - (s / nSide) * (mle - minVal);
      const idx = nSide - s;
      grid[idx] = val;
      if (reoptimize) {
        const res = optimizeNuisanceParams(warmLeft, i, val, safeEval, opts?.bounds, maxOptIter);
        warmLeft = res.theta;
        nllArr[idx] = res.nll;
      } else {
        const vec = [...thetaMle];
        vec[i] = val;
        nllArr[idx] = safeEval(vec);
      }
      deltaChi2[idx] = Math.max(0, 2 * (nllArr[idx]! - mleNll));
    }

    let leftMax = 0;
    let rightMax = 0;
    let ciLower = -Infinity;
    let ciUpper = Infinity;

    for (let s = 1; s <= nSide; s++) {
      const lIdx = nSide - s;
      const prevLIdx = nSide - s + 1;
      const dL = deltaChi2[lIdx]!;
      const dPrevL = deltaChi2[prevLIdx]!;
      if (dL > leftMax) leftMax = dL;
      if (!Number.isFinite(ciLower) && dL >= thresholdDeltaChi2 && dPrevL < thresholdDeltaChi2) {
        const frac = (thresholdDeltaChi2 - dPrevL) / Math.max(1e-12, dL - dPrevL);
        ciLower = grid[prevLIdx]! + frac * (grid[lIdx]! - grid[prevLIdx]!);
      }

      const rIdx = nSide + s;
      const prevRIdx = nSide + s - 1;
      const dR = deltaChi2[rIdx]!;
      const dPrevR = deltaChi2[prevRIdx]!;
      if (dR > rightMax) rightMax = dR;
      if (!Number.isFinite(ciUpper) && dR >= thresholdDeltaChi2 && dPrevR < thresholdDeltaChi2) {
        const frac = (thresholdDeltaChi2 - dPrevR) / Math.max(1e-12, dR - dPrevR);
        ciUpper = grid[prevRIdx]! + frac * (grid[rIdx]! - grid[prevRIdx]!);
      }
    }

    const maxDeltaChi2 = Math.max(leftMax, rightMax);
    let classification: ProfileIdentifiabilityClass;
    if (maxDeltaChi2 <= flatTol) {
      classification = "structurally_unidentifiable";
    } else if (leftMax >= thresholdDeltaChi2 && rightMax >= thresholdDeltaChi2) {
      classification = "identifiable";
    } else {
      classification = "practically_unidentifiable";
    }

    profiles[paramNames[i]!] = {
      paramName: paramNames[i]!,
      mle,
      grid,
      nll: nllArr,
      deltaChi2,
      classification,
      ciLower,
      ciUpper,
      maxDeltaChi2,
    };
  }

  return {
    paramNames: [...paramNames],
    mleNll,
    thresholdDeltaChi2,
    profiles,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Batched Virtual Population (VPop) Ensemble Runner
// ─────────────────────────────────────────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-15, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function linearQuantile(sorted: Float64Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0]!;
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

export interface VirtualPatientParamDist {
  readonly name: string;
  readonly distribution?: "normal" | "logNormal" | "uniform" | undefined;
  /** Mean (normal), median (logNormal), or lower bound (uniform). */
  readonly mean: number;
  /** Std dev (normal), log-space sigma (logNormal), or upper bound fallback (uniform). */
  readonly std?: number | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
}

export interface VirtualPopulationConfig {
  readonly numPatients?: number | undefined;
  readonly times: readonly number[];
  readonly parameters?: readonly VirtualPatientParamDist[] | undefined;
  readonly patientParams?: readonly (Readonly<Record<string, number>> | readonly number[])[] | undefined;
  readonly simulatePatient: (
    params: Readonly<Record<string, number>>,
    times: readonly number[],
    patientIndex: number,
    rng: () => number,
  ) => readonly number[] | Readonly<Record<string, readonly number[]>>;
  readonly isResponder?: (
    trajectory: Readonly<Record<string, readonly number[]>>,
    params: Readonly<Record<string, number>>,
    times: readonly number[],
  ) => boolean;
  readonly responderCriteria?:
    | {
        readonly observable?: string | undefined;
        readonly timeIndex?: number | undefined;
        readonly operator?: ">=" | ">" | "<=" | "<" | undefined;
        readonly threshold: number;
      }
    | undefined;
  readonly seed?: number | undefined;
}

export interface VirtualPopulationSummaryCurves {
  readonly p5: Float64Array;
  readonly p50: Float64Array;
  readonly p95: Float64Array;
  readonly mean: Float64Array;
  readonly std: Float64Array;
}

export interface VirtualPopulationResult {
  readonly numPatients: number;
  readonly times: Float64Array;
  readonly observables: Record<string, VirtualPopulationSummaryCurves>;
  /** P5 trajectory of the primary observable. */
  readonly p5: Float64Array;
  /** P50 (median) trajectory of the primary observable. */
  readonly p50: Float64Array;
  /** P95 trajectory of the primary observable. */
  readonly p95: Float64Array;
  readonly responderCount: number;
  readonly responderRate: number;
  readonly responderFlags: boolean[];
  readonly patientParams: Readonly<Record<string, number>>[];
}

/**
 * Runs a batched virtual population (VPop) / stochastic trajectory ensemble, computing
 * P5, P50, P95 summary curves across all timepoints and the cohort responder rate.
 */
export function runBatchedVirtualPopulation(config: VirtualPopulationConfig): VirtualPopulationResult {
  const timesArr = [...config.times];
  const times = Float64Array.from(timesArr);
  const nT = times.length;
  if (nT === 0) throw new Error("VirtualPopulationConfig.times must not be empty.");

  const rng = mulberry32(config.seed ?? 42);
  const nPatients = config.patientParams?.length ?? config.numPatients ?? 100;
  if (nPatients <= 0) throw new Error("Number of virtual patients must be positive.");

  const patientParamRecords: Readonly<Record<string, number>>[] = [];
  for (let i = 0; i < nPatients; i++) {
    if (config.patientParams) {
      const entry = config.patientParams[i]!;
      if (Array.isArray(entry)) {
        const rec: Record<string, number> = {};
        const defs = config.parameters ?? [];
        for (let j = 0; j < entry.length; j++) {
          rec[defs[j]?.name ?? `p${j}`] = entry[j]!;
        }
        patientParamRecords.push(rec);
      } else {
        patientParamRecords.push(entry as Readonly<Record<string, number>>);
      }
    } else {
      const rec: Record<string, number> = {};
      for (const spec of config.parameters ?? []) {
        const dist = spec.distribution ?? "normal";
        const std = spec.std ?? 0;
        let val: number;
        if (dist === "logNormal") {
          val = spec.mean * Math.exp(std * sampleStandardNormal(rng));
        } else if (dist === "uniform") {
          const lo = spec.min ?? spec.mean;
          const hi = spec.max ?? spec.mean + std;
          val = lo + (hi - lo) * rng();
        } else {
          val = spec.mean + std * sampleStandardNormal(rng);
        }
        if (spec.min !== undefined) val = Math.max(spec.min, val);
        if (spec.max !== undefined) val = Math.min(spec.max, val);
        rec[spec.name] = val;
      }
      patientParamRecords.push(rec);
    }
  }

  const trajectories: Record<string, Float64Array[]> = {};
  let primaryObs: string | null = null;
  const responderFlags = new Array<boolean>(nPatients).fill(false);
  let responderCount = 0;

  for (let i = 0; i < nPatients; i++) {
    const pRec = patientParamRecords[i]!;
    const rawOut = config.simulatePatient(pRec, timesArr, i, rng);
    const outRec: Readonly<Record<string, readonly number[]>> =
      Array.isArray(rawOut) || rawOut instanceof Float64Array
        ? { outcome: rawOut as readonly number[] }
        : (rawOut as Readonly<Record<string, readonly number[]>>);

    const obsNames = Object.keys(outRec);
    if (obsNames.length === 0) {
      throw new Error(`simulatePatient returned empty observable map for patient ${i}.`);
    }
    if (primaryObs === null) primaryObs = obsNames[0]!;

    for (const obs of obsNames) {
      const arr = outRec[obs]!;
      if (arr.length !== nT) {
        throw new Error(`Trajectory length (${arr.length}) for observable '${obs}' does not match times (${nT}).`);
      }
      let list = trajectories[obs];
      if (!list) {
        list = [];
        trajectories[obs] = list;
      }
      list.push(Float64Array.from(arr));
    }

    let isResp = false;
    if (config.isResponder) {
      isResp = config.isResponder(outRec, pRec, timesArr);
    } else if (config.responderCriteria) {
      const crit = config.responderCriteria;
      const obsKey = crit.observable ?? primaryObs;
      const series = outRec[obsKey]!;
      const tIdx = crit.timeIndex ?? nT - 1;
      const val = series[tIdx]!;
      const op = crit.operator ?? ">=";
      if (op === ">=") isResp = val >= crit.threshold;
      else if (op === ">") isResp = val > crit.threshold;
      else if (op === "<=") isResp = val <= crit.threshold;
      else isResp = val < crit.threshold;
    }

    responderFlags[i] = isResp;
    if (isResp) responderCount++;
  }

  const observables: Record<string, VirtualPopulationSummaryCurves> = {};
  const scratch = new Float64Array(nPatients);

  for (const [obs, rows] of Object.entries(trajectories)) {
    const p5 = new Float64Array(nT);
    const p50 = new Float64Array(nT);
    const p95 = new Float64Array(nT);
    const mean = new Float64Array(nT);
    const std = new Float64Array(nT);

    for (let t = 0; t < nT; t++) {
      let sum = 0;
      for (let i = 0; i < nPatients; i++) {
        const v = rows[i]![t]!;
        scratch[i] = v;
        sum += v;
      }
      const m = sum / nPatients;
      mean[t] = m;
      let varSum = 0;
      for (let i = 0; i < nPatients; i++) {
        const d = scratch[i]! - m;
        varSum += d * d;
      }
      std[t] = Math.sqrt(varSum / Math.max(1, nPatients - 1));
      scratch.sort();
      p5[t] = linearQuantile(scratch, 0.05);
      p50[t] = linearQuantile(scratch, 0.5);
      p95[t] = linearQuantile(scratch, 0.95);
    }

    observables[obs] = { p5, p50, p95, mean, std };
  }

  const primaryCurves = observables[primaryObs!]!;

  return {
    numPatients: nPatients,
    times,
    observables,
    p5: primaryCurves.p5,
    p50: primaryCurves.p50,
    p95: primaryCurves.p95,
    responderCount,
    responderRate: responderCount / nPatients,
    responderFlags,
    patientParams: patientParamRecords,
  };
}

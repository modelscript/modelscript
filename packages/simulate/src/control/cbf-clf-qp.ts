// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Control Barrier Function (CBF) / Control Lyapunov Function (CLF) QP Safety Filter.
 *
 * Solves the minimum-deviation safety-critical quadratic program at each control step:
 *   min_u  0.5 * ||u - u_nom||^2
 *   s.t.   Lg_h(x) * u >= -Lf_h(x) - alpha * h(x)   (for each barrier constraint i)
 *          u_min <= u <= u_max
 *
 * Uses projected dual-ascent / Hildreth's QP algorithm for deterministic real-time execution.
 */

export interface CbfConstraint {
  /** Barrier value h(x) (safe set is h(x) >= 0). */
  readonly h: number;
  /** Lie derivative L_f h(x). */
  readonly Lf_h: number;
  /** Lie derivative row vector L_g h(x) (length = uDim). */
  readonly Lg_h: readonly number[];
  /** Class-K decay rate alpha > 0. */
  readonly alpha: number;
}

export interface CbfQpResult {
  readonly uSafe: Float64Array;
  readonly feasible: boolean;
  readonly activeConstraints: number[];
  readonly deviationNorm: number;
  readonly iterations: number;
}

/**
 * Computes the minimum-norm safe control input `uSafe` satisfying all CBF inequalities
 * and box bounds `uMin <= u <= uMax` jointly via Hildreth's dual coordinate-ascent QP solver.
 */
export function solveCbfClfQp(
  uNom: readonly number[],
  barriers: readonly CbfConstraint[],
  opts?: {
    uMin?: readonly number[] | undefined;
    uMax?: readonly number[] | undefined;
    maxIterations?: number | undefined;
    tol?: number | undefined;
  },
): CbfQpResult {
  const m = uNom.length;
  const k = barriers.length;
  const maxIter = opts?.maxIterations ?? 400;
  const tol = opts?.tol ?? 1e-9;

  const clampU = (u: Float64Array): void => {
    for (let j = 0; j < m; j++) {
      const lo = opts?.uMin?.[j];
      const hi = opts?.uMax?.[j];
      if (lo !== undefined && Number.isFinite(lo) && u[j]! < lo) u[j] = lo;
      if (hi !== undefined && Number.isFinite(hi) && u[j]! > hi) u[j] = hi;
    }
  };

  const checkBoxFeasible = (u: Float64Array): boolean => {
    for (let j = 0; j < m; j++) {
      const val = u[j]!;
      if (!Number.isFinite(val)) return false;
      const lo = opts?.uMin?.[j];
      const hi = opts?.uMax?.[j];
      if (lo !== undefined && Number.isFinite(lo) && val < lo - 1e-6) return false;
      if (hi !== undefined && Number.isFinite(hi) && val > hi + 1e-6) return false;
      if (lo !== undefined && hi !== undefined && Number.isFinite(lo) && Number.isFinite(hi) && lo > hi + 1e-9) {
        return false;
      }
    }
    return true;
  };

  const uSafe = Float64Array.from(uNom);
  clampU(uSafe);
  if (k === 0) {
    let dev2 = 0;
    for (let j = 0; j < m; j++) {
      const diff = uSafe[j]! - uNom[j]!;
      dev2 += diff * diff;
    }
    return {
      uSafe,
      feasible: checkBoxFeasible(uSafe),
      activeConstraints: [],
      deviationNorm: Math.sqrt(dev2),
      iterations: 0,
    };
  }

  // Collect finite box-bound constraints to solve jointly in A * u <= b
  const boxRows: Array<{ j: number; sign: number; bound: number }> = [];
  for (let j = 0; j < m; j++) {
    const hi = opts?.uMax?.[j];
    if (hi !== undefined && Number.isFinite(hi)) {
      boxRows.push({ j, sign: 1, bound: hi });
    }
    const lo = opts?.uMin?.[j];
    if (lo !== undefined && Number.isFinite(lo)) {
      boxRows.push({ j, sign: -1, bound: -lo });
    }
  }

  const totalRows = k + boxRows.length;

  // Rewrite all constraints in standard form A * u <= b:
  //   rows 0..k-1:       -Lg_h * u <= Lf_h + alpha * h
  //   rows k..total-1:   +u_j <= uMax_j  and  -u_j <= -uMin_j
  const A = new Float64Array(totalRows * m);
  const b = new Float64Array(totalRows);
  for (let i = 0; i < k; i++) {
    const c = barriers[i]!;
    for (let j = 0; j < m; j++) A[i * m + j] = -(c.Lg_h[j] ?? 0);
    b[i] = c.Lf_h + c.alpha * c.h;
  }
  for (let bi = 0; bi < boxRows.length; bi++) {
    const rowIdx = k + bi;
    const br = boxRows[bi]!;
    A[rowIdx * m + br.j] = br.sign;
    b[rowIdx] = br.bound;
  }

  // Dual matrix P = A * A^T (totalRows x totalRows) and d = b - A * uNom
  const P = new Float64Array(totalRows * totalRows);
  const d = new Float64Array(totalRows);
  for (let i = 0; i < totalRows; i++) {
    let au = 0;
    for (let j = 0; j < m; j++) au += A[i * m + j]! * uNom[j]!;
    d[i] = b[i]! - au;
    for (let r = 0; r < totalRows; r++) {
      let dot = 0;
      for (let j = 0; j < m; j++) dot += A[i * m + j]! * A[r * m + j]!;
      P[i * totalRows + r] = dot;
    }
  }

  const lambda = new Float64Array(totalRows);
  let iter = 0;
  for (; iter < maxIter; iter++) {
    let maxDelta = 0;
    for (let i = 0; i < totalRows; i++) {
      const pii = P[i * totalRows + i]!;
      if (pii <= 1e-14) continue;
      let sum = d[i]!;
      for (let r = 0; r < totalRows; r++) {
        if (r !== i) sum += P[i * totalRows + r]! * lambda[r]!;
      }
      const nextLam = Math.min(1e9, Math.max(0, -sum / pii));
      const diff = Math.abs(nextLam - lambda[i]!);
      if (diff > maxDelta) maxDelta = diff;
      lambda[i] = nextLam;
    }
    if (maxDelta < tol) break;
  }

  // Recover primal u* = uNom - A^T * lambda
  for (let j = 0; j < m; j++) {
    let corr = 0;
    for (let i = 0; i < totalRows; i++) corr += A[i * m + j]! * lambda[i]!;
    uSafe[j] = uNom[j]! - corr;
  }
  // Floating-point cleanup only; box constraints were solved jointly in the dual QP
  clampU(uSafe);

  // Verify exact feasibility across all barrier constraints and box bounds
  let feasible = checkBoxFeasible(uSafe);
  const activeConstraints: number[] = [];
  for (let i = 0; i < totalRows; i++) {
    let lhs = 0;
    for (let j = 0; j < m; j++) lhs += A[i * m + j]! * uSafe[j]!;
    if (!Number.isFinite(lhs) || lhs > b[i]! + 1e-5) {
      feasible = false;
    }
    if (i < k && lambda[i]! > 1e-8) {
      activeConstraints.push(i);
    }
  }

  let dev2 = 0;
  for (let j = 0; j < m; j++) {
    const diff = uSafe[j]! - uNom[j]!;
    dev2 += diff * diff;
  }

  return {
    uSafe,
    feasible,
    activeConstraints,
    deviationNorm: Math.sqrt(dev2),
    iterations: iter,
  };
}

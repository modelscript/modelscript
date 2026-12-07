// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cellml — Stiff Implicit ODE Integrators & Nonlinear Algebraic Loop Solver.
 *
 * Provides:
 * - Dense linear system solver (partial-pivoting Gaussian elimination)
 * - Damped Newton-Raphson nonlinear system solver with finite-difference Jacobian
 * - L-stable 2-stage TR-BDF2 implicit Runge-Kutta stepper (gamma = 2 - sqrt(2))
 * - A/L-stable Backward Euler (BDF-1) implicit stepper
 */

export interface NonlinearSolveOptions {
  readonly maxIter?: number | undefined;
  readonly tol?: number | undefined;
}

export interface NonlinearSolveResult {
  readonly x: number[];
  readonly converged: boolean;
  readonly iterations: number;
}

/**
 * Solves `A * x = b` for a square dense matrix `A` using partial-pivoting Gaussian elimination.
 */
export function solveDenseLinearSystem(A: readonly (readonly number[])[], b: readonly number[]): number[] {
  const n = b.length;
  if (n === 0) return [];

  const M: number[][] = A.map((row, i) => [...row, b[i] ?? 0]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotVal = Math.abs(M[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const cand = Math.abs(M[r]![col]!);
      if (cand > pivotVal) {
        pivotVal = cand;
        pivotRow = r;
      }
    }

    if (pivotRow !== col) {
      const tmp = M[col]!;
      M[col] = M[pivotRow]!;
      M[pivotRow] = tmp;
    }

    const diag = M[col]![col]!;
    if (Math.abs(diag) < 1e-14) {
      // Regularize near-singular pivot for robust damped Newton steps
      M[col]![col] = diag >= 0 ? 1e-12 : -1e-12;
    }

    const invDiag = 1.0 / M[col]![col]!;
    for (let r = col + 1; r < n; r++) {
      const factor = M[r]![col]! * invDiag;
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r]![c] = M[r]![c]! - factor * M[col]![c]!;
      }
    }
  }

  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = M[i]![n]!;
    for (let j = i + 1; j < n; j++) {
      sum -= M[i]![j]! * x[j]!;
    }
    x[i] = sum / M[i]![i]!;
  }
  return x;
}

function normInf(v: readonly number[]): number {
  let max = 0;
  for (let i = 0; i < v.length; i++) {
    const a = Math.abs(v[i]!);
    if (!Number.isFinite(a)) return Infinity;
    if (a > max) max = a;
  }
  return max;
}

/**
 * Solves `residual(x) = 0` via damped Newton-Raphson with finite-difference Jacobian.
 */
export function solveNonlinearSystem(
  residual: (x: number[]) => number[],
  x0: readonly number[],
  opts?: NonlinearSolveOptions,
): NonlinearSolveResult {
  const n = x0.length;
  if (n === 0) return { x: [], converged: true, iterations: 0 };

  const maxIter = opts?.maxIter ?? 30;
  const tol = opts?.tol ?? 1e-9;

  let x = [...x0];
  let r = residual(x);
  let rNorm = normInf(r);

  if (rNorm <= tol) {
    return { x, converged: true, iterations: 0 };
  }

  for (let iter = 1; iter <= maxIter; iter++) {
    const J: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    for (let j = 0; j < n; j++) {
      const h = 1e-7 * Math.max(1.0, Math.abs(x[j]!));
      const xPert = [...x];
      xPert[j] = x[j]! + h;
      const rPert = residual(xPert);
      for (let i = 0; i < n; i++) {
        J[i]![j] = (rPert[i]! - r[i]!) / h;
      }
    }

    const negR = r.map((v) => -v);
    const delta = solveDenseLinearSystem(J, negR);

    // Backtracking line search
    let alpha = 1.0;
    let accepted = false;
    for (let ls = 0; ls < 8; ls++) {
      const candX = x.map((xi, idx) => xi + alpha * delta[idx]!);
      const candR = residual(candX);
      const candNorm = normInf(candR);
      if (candNorm < rNorm || candNorm <= tol) {
        x = candX;
        r = candR;
        rNorm = candNorm;
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }

    if (!accepted) {
      x = x.map((xi, idx) => xi + 0.1 * delta[idx]!);
      r = residual(x);
      rNorm = normInf(r);
    }

    if (rNorm <= tol || normInf(delta) * alpha <= tol * 1e-2) {
      return { x, converged: rNorm <= Math.max(tol, 1e-6), iterations: iter };
    }
  }

  return { x, converged: rNorm <= Math.max(tol, 1e-6), iterations: maxIter };
}

/**
 * Advances `y` from `t` to `t + dt` using A/L-stable Backward Euler (BDF-1):
 *   y_{n+1} - dt * f(y_{n+1}, t + dt) - y_n = 0
 */
export function stepBackwardEuler(
  y: readonly number[],
  t: number,
  dt: number,
  rhs: (y: number[], time: number) => number[],
  opts?: NonlinearSolveOptions,
): number[] {
  if (y.length === 0) return [];
  const tNext = t + dt;
  const f0 = rhs([...y], t);
  const guess = y.map((yi, i) => yi + dt * (f0[i] ?? 0));

  const res = solveNonlinearSystem(
    (yNext) => {
      const fNext = rhs(yNext, tNext);
      return yNext.map((val, i) => val - y[i]! - dt * (fNext[i] ?? 0));
    },
    guess,
    opts,
  );
  return res.x;
}

const TRBDF2_GAMMA = 2.0 - Math.SQRT2;

/**
 * Advances `y` from `t` to `t + dt` using the L-stable 2-stage TR-BDF2 implicit method:
 *   Stage 1 (Trapezoidal to t + gamma*dt):
 *     y_g - y_n - (gamma*dt/2) * (f(y_n, t) + f(y_g, t + gamma*dt)) = 0
 *   Stage 2 (BDF2 to t + dt):
 *     y_{n+1} - c1*y_g + c2*y_n - d*dt * f(y_{n+1}, t + dt) = 0
 */
export function stepTrBdf2(
  y: readonly number[],
  t: number,
  dt: number,
  rhs: (y: number[], time: number) => number[],
  opts?: NonlinearSolveOptions,
): number[] {
  const n = y.length;
  if (n === 0) return [];

  const gamma = TRBDF2_GAMMA;
  const tGamma = t + gamma * dt;
  const tNext = t + dt;
  const fN = rhs([...y], t);

  // Stage 1: Trapezoidal rule on [t, t + gamma * dt]
  const halfGammaDt = 0.5 * gamma * dt;
  const guessGamma = y.map((yi, i) => yi + gamma * dt * (fN[i] ?? 0));
  const stage1 = solveNonlinearSystem(
    (yGamma) => {
      const fG = rhs(yGamma, tGamma);
      return yGamma.map((val, i) => val - y[i]! - halfGammaDt * ((fN[i] ?? 0) + (fG[i] ?? 0)));
    },
    guessGamma,
    opts,
  );

  // Stage 2: BDF2 across (t, t + gamma*dt, t + dt)
  const w = (1.0 - gamma) / (2.0 - gamma);
  const c1 = 1.0 / (gamma * (2.0 - gamma));
  const c2 = ((1.0 - gamma) * (1.0 - gamma)) / (gamma * (2.0 - gamma));
  const yGamma = stage1.x;

  const guessNext = yGamma.map((yg, i) => yg + (1.0 - gamma) * dt * (fN[i] ?? 0));
  const stage2 = solveNonlinearSystem(
    (yNext) => {
      const fNext = rhs(yNext, tNext);
      return yNext.map((val, i) => val - c1 * yGamma[i]! + c2 * y[i]! - w * dt * (fNext[i] ?? 0));
    },
    guessNext,
    opts,
  );

  return stage2.x;
}

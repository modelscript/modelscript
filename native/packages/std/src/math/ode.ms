// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation ODE solvers: RK4, adaptive Dormand-Prince RK45 (DOPRI5),
// and L-stable stiff implicit Shampine-Reichelt Rosenbrock-23 (MATLAB ode23s).
// All functions are `@effects(no_alloc)` and bare-metal safe.
import { abs, isNaN, max, min, pow, sqrt } from "@modelscript/std/core/math";

// Dormand-Prince 5(4) Butcher tableau coefficients (Hairer, Norsett, Wanner Vol. I, Table 5.2).
const C2: f64 = 1.0 / 5.0;
const C3: f64 = 3.0 / 10.0;
const C4: f64 = 4.0 / 5.0;
const C5: f64 = 8.0 / 9.0;

const A21: f64 = 1.0 / 5.0;

const A31: f64 = 3.0 / 40.0;
const A32: f64 = 9.0 / 40.0;

const A41: f64 = 44.0 / 45.0;
const A42: f64 = -56.0 / 15.0;
const A43: f64 = 32.0 / 9.0;

const A51: f64 = 19372.0 / 6561.0;
const A52: f64 = -25360.0 / 2187.0;
const A53: f64 = 64448.0 / 6561.0;
const A54: f64 = -212.0 / 729.0;

const A61: f64 = 9017.0 / 3168.0;
const A62: f64 = -355.0 / 33.0;
const A63: f64 = 46732.0 / 5247.0;
const A64: f64 = 49.0 / 176.0;
const A65: f64 = -5103.0 / 18656.0;

// 5th-order solution weights (b2 = b7 = 0).
const B1: f64 = 35.0 / 384.0;
const B3: f64 = 500.0 / 1113.0;
const B4: f64 = 125.0 / 192.0;
const B5: f64 = -2187.0 / 6784.0;
const B6: f64 = 11.0 / 84.0;

// Embedded error weights e_i = b_i - b*_i (e2 = 0).
const E1: f64 = 71.0 / 57600.0;
const E3: f64 = -71.0 / 16695.0;
const E4: f64 = 71.0 / 1920.0;
const E5: f64 = -17253.0 / 339200.0;
const E6: f64 = 22.0 / 525.0;
const E7: f64 = -1.0 / 40.0;

const SAFETY: f64 = 0.9;
const MIN_SCALE: f64 = 0.2;
const MAX_SCALE: f64 = 5.0;

// Shampine-Reichelt 3-stage L-stable Rosenbrock 2(3) constants (MATLAB ode23s).
// d = 1 / (2 + sqrt(2)), e32 = 6 + sqrt(2).
const ROS_D: f64 = 1.0 / (2.0 + 1.4142135623730951);
const ROS_E32: f64 = 6.0 + 1.4142135623730951;
const SQRT_F64_EPS: f64 = 1.4901161193847656e-8; // sqrt(2.220446049250313e-16)

export struct OdeStepResult {
  tNext: f64;
  dtNext: f64;
  errNorm: f64;
  accepted: bool;
}

export struct OdeIntegrateResult {
  tEnd: f64;
  steps: i32;
  rejected: i32;
  converged: bool;
}

// Classical 4th-order Runge-Kutta step.
// `scratch` must have length >= 5 * n (`k1, k2, k3, k4, yTmp`).
// Aliasing `yOut == y` is safe.
export function rk4Step(
  f: (f64, f64*, f64*) => void,
  t: f64,
  dt: f64,
  y: f64*,
  yOut: f64*,
  scratch: f64*,
  n: isize
): void {
  if (n <= 0) return;
  let k1 = &scratch[0];
  let k2 = &scratch[n];
  let k3 = &scratch[2 * n];
  let k4 = &scratch[3 * n];
  let yTmp = &scratch[4 * n];
  let halfDt = 0.5 * dt;

  unsafe {
    f(t, y, k1);
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + halfDt * k1[i];
    }
    f(t + halfDt, yTmp, k2);
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + halfDt * k2[i];
    }
    f(t + halfDt, yTmp, k3);
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * k3[i];
    }
    f(t + dt, yTmp, k4);
    let sixthDt = dt / 6.0;
    for (let i: isize = 0; i < n; i += 1) {
      yOut[i] = y[i] + sixthDt * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]);
    }
  }
}

// Adaptive Dormand-Prince RK45 (5(4) embedded) single step.
// `scratch` must have length >= 8 * n (`k1..k7, yTmp`).
// Writes `yOut` only when `accepted` is true, so aliasing `yOut == y` is safe.
export function rk45Step(
  f: (f64, f64*, f64*) => void,
  t: f64,
  dt: f64,
  y: f64*,
  yOut: f64*,
  scratch: f64*,
  n: isize,
  rtol: f64,
  atol: f64
): OdeStepResult {
  if (n <= 0) {
    return OdeStepResult { tNext: t, dtNext: dt, errNorm: 0.0, accepted: false };
  }
  let k1 = &scratch[0];
  let k2 = &scratch[n];
  let k3 = &scratch[2 * n];
  let k4 = &scratch[3 * n];
  let k5 = &scratch[4 * n];
  let k6 = &scratch[5 * n];
  let k7 = &scratch[6 * n];
  let yTmp = &scratch[7 * n];

  unsafe {
    // Stage 1
    f(t, y, k1);

    // Stage 2
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (A21 * k1[i]);
    }
    f(t + C2 * dt, yTmp, k2);

    // Stage 3
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (A31 * k1[i] + A32 * k2[i]);
    }
    f(t + C3 * dt, yTmp, k3);

    // Stage 4
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (A41 * k1[i] + A42 * k2[i] + A43 * k3[i]);
    }
    f(t + C4 * dt, yTmp, k4);

    // Stage 5
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (A51 * k1[i] + A52 * k2[i] + A53 * k3[i] + A54 * k4[i]);
    }
    f(t + C5 * dt, yTmp, k5);

    // Stage 6
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (A61 * k1[i] + A62 * k2[i] + A63 * k3[i] + A64 * k4[i] + A65 * k5[i]);
    }
    f(t + dt, yTmp, k6);

    // 5th-order candidate stored in yTmp; stage 7 evaluated there for embedded error estimate.
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (B1 * k1[i] + B3 * k3[i] + B4 * k4[i] + B5 * k5[i] + B6 * k6[i]);
    }
    f(t + dt, yTmp, k7);

    // RMS error norm with mixed relative/absolute tolerance.
    let errSumSq = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let err = dt * (E1 * k1[i] + E3 * k3[i] + E4 * k4[i] + E5 * k5[i] + E6 * k6[i] + E7 * k7[i]);
      let scale = atol + rtol * max(abs(y[i]), abs(yTmp[i]));
      let ratio = err / scale;
      errSumSq += ratio * ratio;
    }
    let errNorm = sqrt(errSumSq / (n as f64));
    let inf = 1.0 / 0.0;
    let valid = !isNaN(errNorm) && errNorm < inf;
    let accepted = valid && errNorm <= 1.0;

    let factor = MIN_SCALE;
    if (valid) {
      if (errNorm == 0.0) {
        factor = MAX_SCALE;
      } else {
        let raw = SAFETY * pow(errNorm, -0.2);
        factor = min(MAX_SCALE, max(MIN_SCALE, raw));
      }
    }

    if (accepted) {
      for (let i: isize = 0; i < n; i += 1) {
        yOut[i] = yTmp[i];
      }
      return OdeStepResult { tNext: t + dt, dtNext: dt * factor, errNorm: errNorm, accepted: true };
    }
    return OdeStepResult { tNext: t, dtNext: dt * factor, errNorm: errNorm, accepted: false };
  }
}

// In-place adaptive Dormand-Prince RK45 integrator from `t0` to `tEnd`.
// Clamps the final step to hit `tEnd` exactly. `scratch` must have length >= 8 * n.
export function rk45Integrate(
  f: (f64, f64*, f64*) => void,
  t0: f64,
  tEnd: f64,
  dtInit: f64,
  y: f64*,
  scratch: f64*,
  n: isize,
  rtol: f64,
  atol: f64,
  maxSteps: i32
): OdeIntegrateResult {
  if (n <= 0 || maxSteps <= 0) {
    return OdeIntegrateResult { tEnd: t0, steps: 0, rejected: 0, converged: false };
  }
  if (t0 == tEnd) {
    return OdeIntegrateResult { tEnd: t0, steps: 0, rejected: 0, converged: true };
  }

  let dir: f64 = 1.0 if tEnd > t0 else -1.0;
  let t = t0;
  let dt = abs(dtInit);
  if (isNaN(dt) || dt <= 0.0) {
    dt = abs(tEnd - t0) * 0.01;
  }

  let steps: i32 = 0;
  let rejected: i32 = 0;
  let totalIters: i32 = 0;

  while (totalIters < maxSteps) {
    let remaining = abs(tEnd - t);
    let isFinal = dt >= remaining;
    let stepDt = (tEnd - t) if isFinal else (dir * dt);

    let res = rk45Step(f, t, stepDt, y, y, scratch, n, rtol, atol);
    totalIters += 1;

    if (res.accepted) {
      steps += 1;
      if (isFinal) {
        return OdeIntegrateResult { tEnd: tEnd, steps: steps, rejected: rejected, converged: true };
      }
      t = res.tNext;
      dt = abs(res.dtNext);
      if (isNaN(dt) || dt <= 0.0) {
        return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
      }
    } else {
      rejected += 1;
      dt = abs(res.dtNext);
      if (isNaN(dt) || dt <= 1e-15 * max(1.0, abs(t))) {
        return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
      }
    }
  }
  return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
}

function isFiniteOde(x: f64): bool {
  let inf = 1.0 / 0.0;
  return !isNaN(x) && abs(x) < inf;
}

// Factors row-major `n x n` matrix `a` in place into P * A = L * U with partial pivoting.
// Stores row permutation indices in `piv` as `f64` (exact for n < 2^53).
function luFactorInPlace(a: f64*, piv: f64*, n: isize): bool {
  unsafe {
    let maxA = 0.0;
    let total = n * n;
    for (let idx: isize = 0; idx < total; idx += 1) {
      let v = abs(a[idx]);
      if (!isFiniteOde(v)) return false;
      if (v > maxA) maxA = v;
    }
    if (maxA == 0.0) return false;
    let singTol = 1e-15 * maxA;

    for (let k: isize = 0; k < n; k += 1) {
      let pRow = k;
      let pivAbs = abs(a[k * n + k]);
      for (let r: isize = k + 1; r < n; r += 1) {
        let cand = abs(a[r * n + k]);
        if (cand > pivAbs) {
          pivAbs = cand;
          pRow = r;
        }
      }
      if (!isFiniteOde(pivAbs) || pivAbs <= singTol) return false;
      piv[k] = pRow as f64;

      if (pRow != k) {
        let rowK = k * n;
        let rowP = pRow * n;
        for (let c: isize = 0; c < n; c += 1) {
          let tmp = a[rowK + c];
          a[rowK + c] = a[rowP + c];
          a[rowP + c] = tmp;
        }
      }

      let rowK = k * n;
      let diag = a[rowK + k];
      for (let r: isize = k + 1; r < n; r += 1) {
        let rowR = r * n;
        let factor = a[rowR + k] / diag;
        a[rowR + k] = factor;
        for (let c: isize = k + 1; c < n; c += 1) {
          a[rowR + c] = a[rowR + c] - factor * a[rowK + c];
        }
      }
    }
  }
  return true;
}

// Solves A * x = rhs using the factorization produced by `luFactorInPlace`.
// Does not mutate `lu`, `piv`, or `rhs`. Aliasing `xOut == rhs` is safe.
function luBackSub(lu: f64*, piv: f64*, rhs: f64*, xOut: f64*, n: isize): void {
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      xOut[i] = rhs[i];
    }
    for (let k: isize = 0; k < n; k += 1) {
      let pRow = piv[k] as isize;
      if (pRow != k) {
        let tmp = xOut[k];
        xOut[k] = xOut[pRow];
        xOut[pRow] = tmp;
      }
    }
    for (let i: isize = 1; i < n; i += 1) {
      let rowI = i * n;
      let sum = xOut[i];
      for (let c: isize = 0; c < i; c += 1) {
        sum -= lu[rowI + c] * xOut[c];
      }
      xOut[i] = sum;
    }
    let i = n;
    while (i > 0) {
      i -= 1;
      let rowI = i * n;
      let sum = xOut[i];
      for (let c: isize = i + 1; c < n; c += 1) {
        sum -= lu[rowI + c] * xOut[c];
      }
      xOut[i] = sum / lu[rowI + i];
    }
  }
}

// L-stable stiff implicit Shampine-Reichelt Rosenbrock-23 (MATLAB ode23s) single step.
// Estimates df/dy and df/dt via scaled forward differences, forms W = I - d * dt * J,
// LU-factors W once, and back-substitutes for all 3 stages.
// `scratch` must have length >= n * n + 9 * n:
//   [f0(n), ft(n), yTmp(n), fTmp(n), k1(n), k2(n), k3(n), rhs(n), piv(n), W(n*n)].
// Writes `yOut` only when `accepted` is true, so aliasing `yOut == y` is safe.
export function rosenbrock23Step(
  f: (f64, f64*, f64*) => void,
  t: f64,
  dt: f64,
  y: f64*,
  yOut: f64*,
  scratch: f64*,
  n: isize,
  rtol: f64,
  atol: f64
): OdeStepResult {
  let inf = 1.0 / 0.0;
  if (n <= 0 || !isFiniteOde(t) || !isFiniteOde(dt) || dt == 0.0) {
    return OdeStepResult { tNext: t, dtNext: dt, errNorm: inf, accepted: false };
  }

  let f0 = &scratch[0];
  let ft = &scratch[n];
  let yTmp = &scratch[2 * n];
  let fTmp = &scratch[3 * n];
  let k1 = &scratch[4 * n];
  let k2 = &scratch[5 * n];
  let k3 = &scratch[6 * n];
  let rhs = &scratch[7 * n];
  let piv = &scratch[8 * n];
  let w = &scratch[9 * n];

  unsafe {
    // Evaluate f(t, y) and copy y into yTmp for finite-difference perturbations.
    f(t, y, f0);
    for (let i: isize = 0; i < n; i += 1) {
      if (!isFiniteOde(y[i]) || !isFiniteOde(f0[i])) {
        return OdeStepResult { tNext: t, dtNext: dt * MIN_SCALE, errNorm: inf, accepted: false };
      }
      yTmp[i] = y[i];
    }

    // Numerical time derivative ft = df/dt via forward difference.
    let dtEps = SQRT_F64_EPS * max(1.0, abs(t));
    f(t + dtEps, y, fTmp);
    for (let i: isize = 0; i < n; i += 1) {
      let dfdt = (fTmp[i] - f0[i]) / dtEps;
      if (!isFiniteOde(dfdt)) {
        return OdeStepResult { tNext: t, dtNext: dt * MIN_SCALE, errNorm: inf, accepted: false };
      }
      ft[i] = dfdt;
    }

    // Build W = I - d * dt * J where J[:, j] = (f(t, y + eps_j * e_j) - f0) / eps_j.
    let total = n * n;
    for (let idx: isize = 0; idx < total; idx += 1) {
      w[idx] = 0.0;
    }
    for (let i: isize = 0; i < n; i += 1) {
      w[i * n + i] = 1.0;
    }
    let dH = ROS_D * dt;
    for (let j: isize = 0; j < n; j += 1) {
      let yj = y[j];
      let yEps = SQRT_F64_EPS * max(1.0, abs(yj));
      yTmp[j] = yj + yEps;
      f(t, yTmp, fTmp);
      yTmp[j] = yj;
      for (let i: isize = 0; i < n; i += 1) {
        let jVal = (fTmp[i] - f0[i]) / yEps;
        if (!isFiniteOde(jVal)) {
          return OdeStepResult { tNext: t, dtNext: dt * MIN_SCALE, errNorm: inf, accepted: false };
        }
        w[i * n + j] = w[i * n + j] - dH * jVal;
      }
    }

    // Factor W once and reuse LU factors across all 3 stages.
    if (!luFactorInPlace(w, piv, n)) {
      return OdeStepResult { tNext: t, dtNext: dt * MIN_SCALE, errNorm: inf, accepted: false };
    }

    // Stage 1: W * k1 = f0 + dt * d * ft
    for (let i: isize = 0; i < n; i += 1) {
      rhs[i] = f0[i] + dH * ft[i];
    }
    luBackSub(w, piv, rhs, k1, n);

    // Stage 2: F1 = f(t + 0.5*dt, y + 0.5*dt*k1), k2 = k1 + W^-1 * (F1 - k1)
    let halfDt = 0.5 * dt;
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + halfDt * k1[i];
    }
    f(t + halfDt, yTmp, fTmp);
    for (let i: isize = 0; i < n; i += 1) {
      rhs[i] = fTmp[i] - k1[i];
    }
    luBackSub(w, piv, rhs, k2, n);
    for (let i: isize = 0; i < n; i += 1) {
      k2[i] = k1[i] + k2[i];
      yTmp[i] = y[i] + dt * k2[i]; // 2nd-order candidate y_new
    }

    // Stage 3: F2 = f(t + dt, y_new) (stored temporarily in k3),
    // W * k3 = F2 - e32 * (k2 - F1) - 2 * (k1 - f0) + dt * d * ft
    f(t + dt, yTmp, k3);
    for (let i: isize = 0; i < n; i += 1) {
      rhs[i] = k3[i] - ROS_E32 * (k2[i] - fTmp[i]) - 2.0 * (k1[i] - f0[i]) + dH * ft[i];
    }
    luBackSub(w, piv, rhs, k3, n);

    // Embedded 3rd-order error estimate: err = (dt / 6) * (k1 - 2 * k2 + k3).
    let sixthDt = dt / 6.0;
    let errSumSq = 0.0;
    let stateFinite = true;
    for (let i: isize = 0; i < n; i += 1) {
      if (!isFiniteOde(yTmp[i]) || !isFiniteOde(k1[i]) || !isFiniteOde(k2[i]) || !isFiniteOde(k3[i])) {
        stateFinite = false;
        break;
      }
      let err = sixthDt * (k1[i] - 2.0 * k2[i] + k3[i]);
      let scale = atol + rtol * max(abs(y[i]), abs(yTmp[i]));
      let ratio = err / scale;
      errSumSq += ratio * ratio;
    }

    let errNorm = sqrt(errSumSq / (n as f64));
    let valid = stateFinite && isFiniteOde(errNorm);
    let accepted = valid && errNorm <= 1.0;

    let factor = MIN_SCALE;
    if (valid) {
      if (errNorm == 0.0) {
        factor = MAX_SCALE;
      } else {
        let raw = SAFETY * pow(errNorm, -1.0 / 3.0);
        factor = min(MAX_SCALE, max(MIN_SCALE, raw));
      }
    }

    if (accepted) {
      for (let i: isize = 0; i < n; i += 1) {
        yOut[i] = yTmp[i];
      }
      return OdeStepResult { tNext: t + dt, dtNext: dt * factor, errNorm: errNorm, accepted: true };
    }
    return OdeStepResult { tNext: t, dtNext: dt * factor, errNorm: errNorm, accepted: false };
  }
}

// In-place adaptive L-stable stiff Rosenbrock-23 (ode23s) integrator from `t0` to `tEnd`.
// Supports forward and backward integration and clamps the final step to hit `tEnd` exactly.
// `scratch` must have length >= n * n + 9 * n.
export function rosenbrock23Integrate(
  f: (f64, f64*, f64*) => void,
  t0: f64,
  tEnd: f64,
  dtInit: f64,
  y: f64*,
  scratch: f64*,
  n: isize,
  rtol: f64,
  atol: f64,
  maxSteps: i32
): OdeIntegrateResult {
  if (
    n <= 0 ||
    maxSteps <= 0 ||
    !isFiniteOde(t0) ||
    !isFiniteOde(tEnd) ||
    !isFiniteOde(rtol) ||
    !isFiniteOde(atol) ||
    rtol < 0.0 ||
    atol < 0.0 ||
    (rtol == 0.0 && atol == 0.0)
  ) {
    return OdeIntegrateResult { tEnd: t0, steps: 0, rejected: 0, converged: false };
  }
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      if (!isFiniteOde(y[i])) {
        return OdeIntegrateResult { tEnd: t0, steps: 0, rejected: 0, converged: false };
      }
    }
  }
  if (t0 == tEnd) {
    return OdeIntegrateResult { tEnd: t0, steps: 0, rejected: 0, converged: true };
  }

  let dir: f64 = 1.0 if tEnd > t0 else -1.0;
  let t = t0;
  let dt = abs(dtInit);
  if (!isFiniteOde(dt) || dt <= 0.0) {
    dt = abs(tEnd - t0) * 0.01;
  }

  let steps: i32 = 0;
  let rejected: i32 = 0;
  let totalIters: i32 = 0;

  while (totalIters < maxSteps) {
    let remaining = abs(tEnd - t);
    let isFinal = dt >= remaining;
    let stepDt = (tEnd - t) if isFinal else (dir * dt);

    let res = rosenbrock23Step(f, t, stepDt, y, y, scratch, n, rtol, atol);
    totalIters += 1;

    if (res.accepted) {
      steps += 1;
      if (isFinal) {
        return OdeIntegrateResult { tEnd: tEnd, steps: steps, rejected: rejected, converged: true };
      }
      t = res.tNext;
      dt = abs(res.dtNext);
      if (!isFiniteOde(dt) || dt <= 0.0) {
        return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
      }
    } else {
      rejected += 1;
      dt = abs(res.dtNext);
      if (!isFiniteOde(dt) || dt <= 1e-15 * max(1.0, abs(t))) {
        return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
      }
    }
  }
  return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
}

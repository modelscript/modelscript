// SPDX-License-Identifier: AGPL-3.0-or-later
// Extended zero-allocation ODE solvers (`@modelscript/std/math/ode-ext`):
//   - Tsitouras 5(4) explicit 7-stage Runge-Kutta (`tsit5Step`, `tsit5Integrate`)
//   - L-stable 2-stage Alexander SDIRK2 implicit stiff solver (`sdirk2Step`, `sdirk2Integrate`)
// All functions are `@effects(no_alloc)` and bare-metal safe.
import { abs, isNaN, max, min, pow, sqrt } from "@modelscript/std/core/math";
import { OdeIntegrateResult, OdeStepResult } from "./ode";

// Tsitouras (2011) 5(4) Butcher tableau coefficients.
// Exact order 1-5 on b, order 1-4 on bhat = b - e (residuals < 1e-15).
const TSIT_C2: f64 = 0.161;
const TSIT_C3: f64 = 0.327;
const TSIT_C4: f64 = 0.9;
const TSIT_C5: f64 = 0.9800255409045097;

const TSIT_A21: f64 = 0.161;

const TSIT_A31: f64 = -0.008480655492356989;
const TSIT_A32: f64 = 0.335480655492357;

const TSIT_A41: f64 = 2.8971530571054935;
const TSIT_A42: f64 = -6.359448489975075;
const TSIT_A43: f64 = 4.3622954328695815;

const TSIT_A51: f64 = 5.325864828439257;
const TSIT_A52: f64 = -11.748883564062828;
const TSIT_A53: f64 = 7.4955393428898365;
const TSIT_A54: f64 = -0.09249506636175525;

const TSIT_A61: f64 = 5.86145544294642;
const TSIT_A62: f64 = -12.92096931784711;
const TSIT_A63: f64 = 8.159367898576159;
const TSIT_A64: f64 = -0.071584973281401;
const TSIT_A65: f64 = -0.028269050394068383;

// 5th-order weights (b7 = 0).
const TSIT_B1: f64 = 0.09646076681806523;
const TSIT_B2: f64 = 0.01;
const TSIT_B3: f64 = 0.4798896504144996;
const TSIT_B4: f64 = 1.379008574103742;
const TSIT_B5: f64 = -3.290069515436081;
const TSIT_B6: f64 = 2.324710524099774;

// Embedded error weights e_i = b_i - bhat_i.
const TSIT_E1: f64 = 0.001780011052226;
const TSIT_E2: f64 = 0.000816434459657;
const TSIT_E3: f64 = -0.007880878010262;
const TSIT_E4: f64 = 0.144711007173263;
const TSIT_E5: f64 = -0.582357165452555;
const TSIT_E6: f64 = 0.458082105929187;
const TSIT_E7: f64 = -1.0 / 66.0;

// L-stable 2-stage Alexander SDIRK2 constant: gamma = 1 - sqrt(2)/2.
const SDIRK2_GAMMA: f64 = 1.0 - 1.4142135623730951 * 0.5;
const SDIRK2_OM_GAMMA: f64 = 1.0 - SDIRK2_GAMMA;
const SDIRK2_ERR_COEFF: f64 = 0.5 - SDIRK2_GAMMA;

const SAFETY: f64 = 0.9;
const MIN_SCALE: f64 = 0.2;
const MAX_SCALE: f64 = 5.0;
const SQRT_F64_EPS: f64 = 1.4901161193847656e-8;
const SDIRK2_MAX_NEWTON: i32 = 12;
const SDIRK2_MAX_DAMP: i32 = 4;

function isFiniteOdeExt(x: f64): bool {
  let inf = 1.0 / 0.0;
  return !isNaN(x) && abs(x) < inf;
}

// Tsitouras 5(4) explicit adaptive single step.
// `scratch` must have length >= 8 * n (`k1..k7, yTmp`).
// Writes `yOut` only when `accepted` is true, so aliasing `yOut == y` is safe.
export function tsit5Step(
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
  if (n <= 0 || !isFiniteOdeExt(t) || !isFiniteOdeExt(dt) || dt == 0.0) {
    return OdeStepResult { tNext: t, dtNext: dt, errNorm: inf, accepted: false };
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
      yTmp[i] = y[i] + dt * (TSIT_A21 * k1[i]);
    }
    f(t + TSIT_C2 * dt, yTmp, k2);

    // Stage 3
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (TSIT_A31 * k1[i] + TSIT_A32 * k2[i]);
    }
    f(t + TSIT_C3 * dt, yTmp, k3);

    // Stage 4
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (TSIT_A41 * k1[i] + TSIT_A42 * k2[i] + TSIT_A43 * k3[i]);
    }
    f(t + TSIT_C4 * dt, yTmp, k4);

    // Stage 5
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (TSIT_A51 * k1[i] + TSIT_A52 * k2[i] + TSIT_A53 * k3[i] + TSIT_A54 * k4[i]);
    }
    f(t + TSIT_C5 * dt, yTmp, k5);

    // Stage 6
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (
        TSIT_A61 * k1[i] +
        TSIT_A62 * k2[i] +
        TSIT_A63 * k3[i] +
        TSIT_A64 * k4[i] +
        TSIT_A65 * k5[i]
      );
    }
    f(t + dt, yTmp, k6);

    // 5th-order candidate stored in yTmp; stage 7 evaluated there (FSAL error estimator).
    for (let i: isize = 0; i < n; i += 1) {
      yTmp[i] = y[i] + dt * (
        TSIT_B1 * k1[i] +
        TSIT_B2 * k2[i] +
        TSIT_B3 * k3[i] +
        TSIT_B4 * k4[i] +
        TSIT_B5 * k5[i] +
        TSIT_B6 * k6[i]
      );
    }
    f(t + dt, yTmp, k7);

    let errSumSq = 0.0;
    let stateFinite = true;
    for (let i: isize = 0; i < n; i += 1) {
      if (!isFiniteOdeExt(yTmp[i]) || !isFiniteOdeExt(k7[i])) {
        stateFinite = false;
        break;
      }
      let err = dt * (
        TSIT_E1 * k1[i] +
        TSIT_E2 * k2[i] +
        TSIT_E3 * k3[i] +
        TSIT_E4 * k4[i] +
        TSIT_E5 * k5[i] +
        TSIT_E6 * k6[i] +
        TSIT_E7 * k7[i]
      );
      let scale = atol + rtol * max(abs(y[i]), abs(yTmp[i]));
      if (scale <= 0.0) {
        stateFinite = false;
        break;
      }
      let ratio = err / scale;
      errSumSq += ratio * ratio;
    }

    let errNorm = sqrt(errSumSq / (n as f64));
    let valid = stateFinite && isFiniteOdeExt(errNorm);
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

// In-place adaptive Tsitouras 5(4) integrator from `t0` to `tEnd` with PI step-size control.
// Clamps the final step to hit `tEnd` exactly. `scratch` must have length >= 8 * n.
export function tsit5Integrate(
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
    !isFiniteOdeExt(t0) ||
    !isFiniteOdeExt(tEnd) ||
    !isFiniteOdeExt(rtol) ||
    !isFiniteOdeExt(atol) ||
    rtol < 0.0 ||
    atol < 0.0 ||
    (rtol == 0.0 && atol == 0.0)
  ) {
    return OdeIntegrateResult { tEnd: t0, steps: 0, rejected: 0, converged: false };
  }
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      if (!isFiniteOdeExt(y[i])) {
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
  if (!isFiniteOdeExt(dt) || dt <= 0.0) {
    dt = abs(tEnd - t0) * 0.01;
  }

  let steps: i32 = 0;
  let rejected: i32 = 0;
  let totalIters: i32 = 0;
  let prevErr: f64 = 1.0;
  let prevRejected = false;

  while (totalIters < maxSteps) {
    let remaining = abs(tEnd - t);
    let isFinal = dt >= remaining;
    let stepDt = (tEnd - t) if isFinal else (dir * dt);

    let res = tsit5Step(f, t, stepDt, y, y, scratch, n, rtol, atol);
    totalIters += 1;

    if (res.accepted) {
      steps += 1;
      if (isFinal) {
        return OdeIntegrateResult { tEnd: tEnd, steps: steps, rejected: rejected, converged: true };
      }
      t = res.tNext;
      // PI controller: beta1 = 0.7/5 = 0.14, beta2 = 0.4/5 = 0.08.
      let factor = MAX_SCALE;
      if (res.errNorm > 0.0) {
        let eCur = max(res.errNorm, 1e-12);
        let ePrev = max(prevErr, 1e-12);
        let raw = SAFETY * pow(eCur, -0.14) * pow(ePrev, 0.08);
        factor = min(MAX_SCALE, max(MIN_SCALE, raw));
        if (prevRejected && factor > 1.0) factor = 1.0;
        prevErr = eCur;
      } else {
        prevErr = 1.0;
      }
      dt = dt * factor;
      prevRejected = false;
      if (!isFiniteOdeExt(dt) || dt <= 0.0) {
        return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
      }
    } else {
      rejected += 1;
      prevRejected = true;
      dt = abs(res.dtNext);
      if (!isFiniteOdeExt(dt) || dt <= 1e-15 * max(1.0, abs(t))) {
        return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
      }
    }
  }
  return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
}

// Factors row-major `n x n` matrix `a` in place into P * A = L * U with partial pivoting.
function luFactorExt(a: f64*, piv: f64*, n: isize): bool {
  unsafe {
    let maxA = 0.0;
    let total = n * n;
    for (let idx: isize = 0; idx < total; idx += 1) {
      let v = abs(a[idx]);
      if (!isFiniteOdeExt(v)) return false;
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
      if (!isFiniteOdeExt(pivAbs) || pivAbs <= singTol) return false;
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
          a[rowR + c] -= factor * a[rowK + c];
        }
      }
    }
  }
  return true;
}

function luBackSubExt(lu: f64*, piv: f64*, rhs: f64*, xOut: f64*, n: isize): void {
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

// Builds and LU-factors `W = I - gamma * dt * J(tEval, yEval)`.
function buildSdirk2Matrix(
  f: (f64, f64*, f64*) => void,
  tEval: f64,
  yEval: f64*,
  fEval: f64*,
  gH: f64,
  yTmp: f64*,
  fTmp: f64*,
  w: f64*,
  piv: f64*,
  n: isize
): bool {
  unsafe {
    let total = n * n;
    for (let idx: isize = 0; idx < total; idx += 1) {
      w[idx] = 0.0;
    }
    for (let i: isize = 0; i < n; i += 1) {
      w[i * n + i] = 1.0;
      yTmp[i] = yEval[i];
    }
    for (let j: isize = 0; j < n; j += 1) {
      let yj = yEval[j];
      let yEps = SQRT_F64_EPS * max(1.0, abs(yj));
      yTmp[j] = yj + yEps;
      f(tEval, yTmp, fTmp);
      yTmp[j] = yj;
      for (let i: isize = 0; i < n; i += 1) {
        let jVal = (fTmp[i] - fEval[i]) / yEps;
        if (!isFiniteOdeExt(jVal)) return false;
        w[i * n + j] -= gH * jVal;
      }
    }
  }
  return luFactorExt(w, piv, n);
}

// Solves `k - f(tStage, yBase + gH * k) = 0` via damped modified Newton iterations.
function solveSdirk2Stage(
  f: (f64, f64*, f64*) => void,
  tStage: f64,
  yBase: f64*,
  gH: f64,
  dt: f64,
  k: f64*,
  yTmp: f64*,
  fTmp: f64*,
  res: f64*,
  delta: f64*,
  w: f64*,
  piv: f64*,
  n: isize,
  rtol: f64,
  atol: f64,
  maxIters: i32
): bool {
  let absDt = abs(dt);
  let invSqrtN = 1.0 / sqrt(n as f64);

  unsafe {
    for (let iter: i32 = 0; iter < maxIters; iter += 1) {
      for (let i: isize = 0; i < n; i += 1) {
        yTmp[i] = yBase[i] + gH * k[i];
      }
      f(tStage, yTmp, fTmp);

      let resSumSq = 0.0;
      for (let i: isize = 0; i < n; i += 1) {
        if (!isFiniteOdeExt(fTmp[i])) return false;
        let r = k[i] - fTmp[i];
        res[i] = r;
        let scale = atol + rtol * max(abs(yBase[i]), abs(yTmp[i]));
        if (scale <= 0.0) return false;
        let ratio = (absDt * r) / scale;
        resSumSq += ratio * ratio;
      }
      let resNorm = sqrt(resSumSq) * invSqrtN;
      if (!isFiniteOdeExt(resNorm)) return false;
      if (resNorm <= 0.1) return true;

      luBackSubExt(w, piv, res, delta, n);
      let stepSumSq = 0.0;
      for (let i: isize = 0; i < n; i += 1) {
        if (!isFiniteOdeExt(delta[i])) return false;
        let scale = atol + rtol * max(abs(yBase[i]), abs(yTmp[i]));
        let ratio = (absDt * delta[i]) / scale;
        stepSumSq += ratio * ratio;
      }
      let stepNorm = sqrt(stepSumSq) * invSqrtN;
      if (isFiniteOdeExt(stepNorm) && stepNorm <= 0.1) {
        for (let i: isize = 0; i < n; i += 1) {
          k[i] -= delta[i];
        }
        return true;
      }

      // Damped update backtracking up to SDIRK2_MAX_DAMP times.
      let alpha = 1.0;
      let improved = false;
      for (let d: i32 = 0; d < SDIRK2_MAX_DAMP; d += 1) {
        for (let i: isize = 0; i < n; i += 1) {
          res[i] = k[i] - alpha * delta[i];
          yTmp[i] = yBase[i] + gH * res[i];
        }
        f(tStage, yTmp, fTmp);
        let trialSq = 0.0;
        let finite = true;
        for (let i: isize = 0; i < n; i += 1) {
          if (!isFiniteOdeExt(fTmp[i])) {
            finite = false;
            break;
          }
          let r = res[i] - fTmp[i];
          let scale = atol + rtol * max(abs(yBase[i]), abs(yTmp[i]));
          let ratio = (absDt * r) / scale;
          trialSq += ratio * ratio;
        }
        if (finite) {
          let trialNorm = sqrt(trialSq) * invSqrtN;
          if (isFiniteOdeExt(trialNorm) && (trialNorm <= 0.1 || trialNorm < resNorm)) {
            for (let i: isize = 0; i < n; i += 1) {
              k[i] = res[i];
            }
            if (trialNorm <= 0.1) return true;
            improved = true;
            break;
          }
        }
        alpha *= 0.5;
      }
      if (!improved) return false;
    }
  }
  return false;
}

// L-stable 2-stage Alexander SDIRK2 stiff implicit step.
// `scratch` must have length >= n * n + 8 * n:
//   [k1(n), k2(n), yTmp(n), fTmp(n), res(n), delta(n), piv(n), f0_or_yBase(n), W(n*n)].
// Writes `yOut` only when `accepted` is true, so aliasing `yOut == y` is safe.
export function sdirk2Step(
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
  if (n <= 0 || !isFiniteOdeExt(t) || !isFiniteOdeExt(dt) || dt == 0.0) {
    return OdeStepResult { tNext: t, dtNext: dt, errNorm: inf, accepted: false };
  }

  let k1 = &scratch[0];
  let k2 = &scratch[n];
  let yTmp = &scratch[2 * n];
  let fTmp = &scratch[3 * n];
  let res = &scratch[4 * n];
  let delta = &scratch[5 * n];
  let piv = &scratch[6 * n];
  let aux = &scratch[7 * n]; // f0 during Jacobian setup, then yBase for stage 2
  let w = &scratch[8 * n];

  unsafe {
    f(t, y, aux);
    for (let i: isize = 0; i < n; i += 1) {
      if (!isFiniteOdeExt(y[i]) || !isFiniteOdeExt(aux[i])) {
        return OdeStepResult { tNext: t, dtNext: dt * MIN_SCALE, errNorm: inf, accepted: false };
      }
      k1[i] = aux[i];
    }

    let gH = SDIRK2_GAMMA * dt;
    if (!buildSdirk2Matrix(f, t, y, aux, gH, yTmp, fTmp, w, piv, n)) {
      return OdeStepResult { tNext: t, dtNext: dt * MIN_SCALE, errNorm: inf, accepted: false };
    }

    // Stage 1: k1 = f(t + gamma*dt, y + gamma*dt*k1).
    if (!solveSdirk2Stage(f, t + gH, y, gH, dt, k1, yTmp, fTmp, res, delta, w, piv, n, rtol, atol, SDIRK2_MAX_NEWTON)) {
      return OdeStepResult { tNext: t, dtNext: dt * 0.5, errNorm: inf, accepted: false };
    }

    // Prepare stage 2 base state: yBase = y + (1 - gamma) * dt * k1.
    let omGH = SDIRK2_OM_GAMMA * dt;
    for (let i: isize = 0; i < n; i += 1) {
      aux[i] = y[i] + omGH * k1[i];
      k2[i] = k1[i];
    }

    // Stage 2: k2 = f(t + dt, yBase + gamma*dt*k2), reusing LU factors of W.
    if (!solveSdirk2Stage(f, t + dt, aux, gH, dt, k2, yTmp, fTmp, res, delta, w, piv, n, rtol, atol, SDIRK2_MAX_NEWTON)) {
      // Refresh Jacobian once at stage 2 guess and retry.
      for (let i: isize = 0; i < n; i += 1) {
        res[i] = aux[i] + gH * k2[i];
      }
      f(t + dt, res, delta);
      if (!buildSdirk2Matrix(f, t + dt, res, delta, gH, yTmp, fTmp, w, piv, n)) {
        return OdeStepResult { tNext: t, dtNext: dt * 0.5, errNorm: inf, accepted: false };
      }
      if (!solveSdirk2Stage(f, t + dt, aux, gH, dt, k2, yTmp, fTmp, res, delta, w, piv, n, rtol, atol, 8)) {
        return OdeStepResult { tNext: t, dtNext: dt * 0.5, errNorm: inf, accepted: false };
      }
    }

    // 2nd-order candidate and embedded error estimate: err = dt * (0.5 - gamma) * (k1 - k2).
    let errSumSq = 0.0;
    let stateFinite = true;
    for (let i: isize = 0; i < n; i += 1) {
      let yNew = aux[i] + gH * k2[i];
      if (!isFiniteOdeExt(yNew) || !isFiniteOdeExt(k1[i]) || !isFiniteOdeExt(k2[i])) {
        stateFinite = false;
        break;
      }
      yTmp[i] = yNew;
      let err = dt * SDIRK2_ERR_COEFF * (k1[i] - k2[i]);
      let scale = atol + rtol * max(abs(y[i]), abs(yNew));
      if (scale <= 0.0) {
        stateFinite = false;
        break;
      }
      let ratio = err / scale;
      errSumSq += ratio * ratio;
    }

    let errNorm = sqrt(errSumSq / (n as f64));
    let valid = stateFinite && isFiniteOdeExt(errNorm);
    let accepted = valid && errNorm <= 1.0;

    let factor = MIN_SCALE;
    if (valid) {
      if (errNorm == 0.0) {
        factor = MAX_SCALE;
      } else {
        let raw = SAFETY * pow(errNorm, -0.5);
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

// In-place adaptive L-stable Alexander SDIRK2 integrator from `t0` to `tEnd`.
// Clamps the final step to hit `tEnd` exactly. `scratch` must have length >= n * n + 8 * n.
export function sdirk2Integrate(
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
    !isFiniteOdeExt(t0) ||
    !isFiniteOdeExt(tEnd) ||
    !isFiniteOdeExt(rtol) ||
    !isFiniteOdeExt(atol) ||
    rtol < 0.0 ||
    atol < 0.0 ||
    (rtol == 0.0 && atol == 0.0)
  ) {
    return OdeIntegrateResult { tEnd: t0, steps: 0, rejected: 0, converged: false };
  }
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      if (!isFiniteOdeExt(y[i])) {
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
  if (!isFiniteOdeExt(dt) || dt <= 0.0) {
    dt = abs(tEnd - t0) * 0.01;
  }

  let steps: i32 = 0;
  let rejected: i32 = 0;
  let totalIters: i32 = 0;

  while (totalIters < maxSteps) {
    let remaining = abs(tEnd - t);
    let isFinal = dt >= remaining;
    let stepDt = (tEnd - t) if isFinal else (dir * dt);

    let res = sdirk2Step(f, t, stepDt, y, y, scratch, n, rtol, atol);
    totalIters += 1;

    if (res.accepted) {
      steps += 1;
      if (isFinal) {
        return OdeIntegrateResult { tEnd: tEnd, steps: steps, rejected: rejected, converged: true };
      }
      t = res.tNext;
      dt = abs(res.dtNext);
      if (!isFiniteOdeExt(dt) || dt <= 0.0) {
        return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
      }
    } else {
      rejected += 1;
      dt = abs(res.dtNext);
      if (!isFiniteOdeExt(dt) || dt <= 1e-15 * max(1.0, abs(t))) {
        return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
      }
    }
  }
  return OdeIntegrateResult { tEnd: t, steps: steps, rejected: rejected, converged: false };
}

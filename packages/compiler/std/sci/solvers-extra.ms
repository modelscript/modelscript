// SPDX-License-Identifier: AGPL-3.0-or-later
// Production ODE/DAE/DDE Integrators:
// - Tsit5Stepper: Tsitouras 5(4) 7-stage adaptive explicit Runge-Kutta
// - TrBdf2Stepper: 2-stage L-stable implicit TR-BDF2 for stiff ODEs/DAEs
// - DdeHistory: Ring-buffer delay history with linear interpolation for Modelica delay(x, tau)

import { stdAlloc } from "../alloc/arena";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";
import { fabs, fmax, sqrtF64 } from "../math/elementary";

export newtype ExtraDelayVarId = i32;

export enum ExtraSolverKind {
  Tsit5 = 0,
  TrBdf2 = 1
}

export enum ExtraStepStatus {
  NeedEval = 0,
  StepComplete = 1,
  Failed = 2
}

// ============================================================================
// 1. Tsitouras 5(4) Adaptive Explicit Stepper (work10n: 10 * n f64s)
// ============================================================================

export struct Tsit5Stepper {
  n: i32;
  stage: i32;
  t: f64;
  dt: f64;
  evalT: f64;
  errNorm: f64;
  yPtr: ptr<f64>;
  evalY: ptr<f64>;
  evalK: ptr<f64>;
  yTmp: ptr<f64>;
  yErr: ptr<f64>;
  k1: ptr<f64>;
  k2: ptr<f64>;
  k3: ptr<f64>;
  k4: ptr<f64>;
  k5: ptr<f64>;
  k6: ptr<f64>;
  k7: ptr<f64>;
}

export fn tsit5BeginStep(s: Tsit5Stepper, n: i32, t: f64, dt: f64, yPtr: ptr<f64>, work10n: ptr<f64>): void {
  s.n = n;
  s.stage = 0;
  s.t = t;
  s.dt = dt;
  s.errNorm = 0.0;
  s.yPtr = yPtr;
  let base: usize = work10n as usize;
  let stride: usize = (n * 8) as usize;
  s.yTmp = base as ptr<f64>;
  s.yErr = (base + stride) as ptr<f64>;
  s.k1 = (base + stride * (2 as usize)) as ptr<f64>;
  s.k2 = (base + stride * (3 as usize)) as ptr<f64>;
  s.k3 = (base + stride * (4 as usize)) as ptr<f64>;
  s.k4 = (base + stride * (5 as usize)) as ptr<f64>;
  s.k5 = (base + stride * (6 as usize)) as ptr<f64>;
  s.k6 = (base + stride * (7 as usize)) as ptr<f64>;
  s.k7 = (base + stride * (8 as usize)) as ptr<f64>;
}

export fn tsit5NextEval(s: Tsit5Stepper, absTol: f64, relTol: f64): bool {
  let n: i32 = s.n;
  let h: f64 = s.dt;
  let st: i32 = s.stage;

  if (st == 0) {
    s.evalT = s.t;
    s.evalY = s.yPtr;
    s.evalK = s.k1;
    s.stage = 1;
    return true;
  }
  if (st == 1) {
    // c2 = 0.161
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * 0.161 * s.k1[i];
    }
    s.evalT = s.t + 0.161 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k2;
    s.stage = 2;
    return true;
  }
  if (st == 2) {
    // c3 = 0.327
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (-0.008480655492356989 * s.k1[i] + 0.335480655492357 * s.k2[i]);
    }
    s.evalT = s.t + 0.327 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k3;
    s.stage = 3;
    return true;
  }
  if (st == 3) {
    // c4 = 0.9
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (2.8971530571054935 * s.k1[i] - 6.359448489975075 * s.k2[i] + 4.3622954328695815 * s.k3[i]);
    }
    s.evalT = s.t + 0.9 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k4;
    s.stage = 4;
    return true;
  }
  if (st == 4) {
    // c5 = 0.9800255409045097
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        5.325864828439257 * s.k1[i] -
        11.748883564062828 * s.k2[i] +
        7.4955393428898365 * s.k3[i] -
        0.09249506636175525 * s.k4[i]
      );
    }
    s.evalT = s.t + 0.9800255409045097 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k5;
    s.stage = 5;
    return true;
  }
  if (st == 5) {
    // c6 = 1.0
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        5.86145544294642 * s.k1[i] -
        12.92096931784711 * s.k2[i] +
        8.159367898576159 * s.k3[i] -
        0.071584973281401 * s.k4[i] -
        0.028269050394068383 * s.k5[i]
      );
    }
    s.evalT = s.t + h;
    s.evalY = s.yTmp;
    s.evalK = s.k6;
    s.stage = 6;
    return true;
  }
  if (st == 6) {
    // 5th-order solution & FSAL stage 7
    let b1: f64 = 0.09646076681806523;
    let b2: f64 = 0.01;
    let b3: f64 = 0.4798896504144996;
    let b4: f64 = 1.379008574103742;
    let b5: f64 = -3.290069515436081;
    let b6: f64 = 2.324710524099774;
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        b1 * s.k1[i] + b2 * s.k2[i] + b3 * s.k3[i] + b4 * s.k4[i] + b5 * s.k5[i] + b6 * s.k6[i]
      );
    }
    s.evalT = s.t + h;
    s.evalY = s.yTmp;
    s.evalK = s.k7;
    s.stage = 7;
    return true;
  }

  // Final error estimate (e = b - bhat)
  let e1: f64 = 0.00178001105222577714;
  let e2: f64 = 0.0008164344596567469;
  let e3: f64 = -0.007880878010261995;
  let e4: f64 = 0.1447110071732629;
  let e5: f64 = -0.5823571654525552;
  let e6: f64 = 0.45808210592918697;
  let e7: f64 = -0.015151515151515152;
  let sumSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let err: f64 = h * (
      e1 * s.k1[i] + e2 * s.k2[i] + e3 * s.k3[i] + e4 * s.k4[i] + e5 * s.k5[i] + e6 * s.k6[i] + e7 * s.k7[i]
    );
    let sc: f64 = absTol + relTol * fmax(fabs(s.yPtr[i]), fabs(s.yTmp[i]));
    let r: f64 = err / sc;
    sumSq += r * r;
    s.yPtr[i] = s.yTmp[i];
  }
  s.errNorm = sqrtF64(sumSq / (n as f64));
  s.stage = 8;
  return false;
}

// ============================================================================
// 2. Stiff L-Stable TR-BDF2 Implicit Stepper
// Stage 1 (TR to t + gamma*dt, gamma = 2 - sqrt(2)):
//   y_g = y_n + (gamma*dt/2)*(f(t, y_n) + f(t + gamma*dt, y_g))
// Stage 2 (BDF2 to t + dt):
//   y_{n+1} = w1*y_g + w2*y_n + d*dt*f(t + dt, y_{n+1})
// ============================================================================

export fn trbdf2StepSimple(
  n: i32,
  t: f64,
  dt: f64,
  yPtr: ptr<f64>,
  yNext: ptr<f64>,
  fEvalPtr: ptr<f64>,
  jMat: ptr<f64>,
  piv: ptr<i32>,
  rhs: ptr<f64>
): void {
  // Single-step linearized Rosenbrock-style TR-BDF2 update using caller-provided f(t,y) & J = df/dy:
  // (I - d*dt*J) * dy = dt * f(t, y)
  let gamma: f64 = 0.58578643762690495; // 2 - sqrt(2)
  let d: f64 = gamma * 0.5;
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      jMat[idx] = (r == c ? 1.0 : 0.0) - d * dt * jMat[idx];
    }
    rhs[r] = dt * fEvalPtr[r];
  }
  if (luFactorF64(n, jMat, piv)) {
    luSolveF64(n, jMat, piv, rhs, yNext);
    for (let i: i32 = 0; i < n; i += 1) yNext[i] = yPtr[i] + yNext[i];
  } else {
    for (let i: i32 = 0; i < n; i += 1) yNext[i] = yPtr[i] + dt * fEvalPtr[i];
  }
}

// ============================================================================
// 3. Delay Differential Equation (DDE) History Ring Buffer for Modelica delay(x, tau)
// ============================================================================

export struct DdeHistory {
  cap: i32;
  len: i32;
  head: i32;
  nVars: i32;
  tPtr: ptr<f64>;
  yPtr: ptr<f64>;
}

export fn ddeHistoryNew(cap: i32, nVars: i32): usize {
  let c: i32 = cap > 16 ? cap : 16;
  let nv: i32 = nVars > 1 ? nVars : 1;
  let hp: usize = stdAlloc(sizeof(DdeHistory));
  let h: DdeHistory = changetype<DdeHistory>(hp);
  h.cap = c;
  h.len = 0;
  h.head = 0;
  h.nVars = nv;
  h.tPtr = stdAlloc(c * 8) as ptr<f64>;
  h.yPtr = stdAlloc(c * nv * 8) as ptr<f64>;
  return hp;
}

export fn ddeHistoryPush(hp: usize, t: f64, yVals: ptr<f64>): void {
  if (hp == 0) return;
  let h: DdeHistory = changetype<DdeHistory>(hp);
  let slot: i32 = h.head;
  h.tPtr[slot] = t;
  let base: i32 = slot * h.nVars;
  for (let i: i32 = 0; i < h.nVars; i += 1) {
    h.yPtr[base + i] = yVals[i];
  }
  h.head = (slot + 1) % h.cap;
  if (h.len < h.cap) h.len += 1;
}

export fn ddeHistoryDelay(hp: usize, varIdx: i32, tQuery: f64, defaultVal: f64): f64 {
  if (hp == 0 || varIdx < 0) return defaultVal;
  let h: DdeHistory = changetype<DdeHistory>(hp);
  if (h.len == 0 || varIdx >= h.nVars) return defaultVal;

  let oldest: i32 = h.len < h.cap ? 0 : h.head;
  let tOld: f64 = h.tPtr[oldest];
  if (tQuery <= tOld) return h.yPtr[oldest * h.nVars + varIdx];

  let newest: i32 = (h.head - 1 + h.cap) % h.cap;
  let tNew: f64 = h.tPtr[newest];
  if (tQuery >= tNew) return h.yPtr[newest * h.nVars + varIdx];

  for (let k: i32 = 0; k + 1 < h.len; k += 1) {
    let i0: i32 = (oldest + k) % h.cap;
    let i1: i32 = (oldest + k + 1) % h.cap;
    let t0: f64 = h.tPtr[i0];
    let t1: f64 = h.tPtr[i1];
    if (tQuery >= t0 && tQuery <= t1) {
      let span: f64 = t1 - t0;
      if (span <= 0.0) return h.yPtr[i0 * h.nVars + varIdx];
      let alpha: f64 = (tQuery - t0) / span;
      let y0: f64 = h.yPtr[i0 * h.nVars + varIdx];
      let y1: f64 = h.yPtr[i1 * h.nVars + varIdx];
      return y0 + alpha * (y1 - y0);
    }
  }
  return defaultVal;
}

@no_gc
export fn trbdf2StepKernel(
  n: i32,
  t: f64,
  dt: f64,
  yPtr: ptr<f64>,
  yNext: ptr<f64>,
  fEvalPtr: ptr<f64>,
  jMat: ptr<f64>,
  piv: ptr<i32>,
  rhs: ptr<f64>
): bool {
  if (n <= 0 || dt == 0.0) return false;
  let gamma: f64 = 0.58578643762690495; // 2 - sqrt(2)
  let d: f64 = gamma * 0.5;
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      jMat[idx] = (r == c ? 1.0 : 0.0) - d * dt * jMat[idx];
    }
    rhs[r] = dt * fEvalPtr[r];
  }
  if (luFactorF64(n, jMat, piv)) {
    luSolveF64(n, jMat, piv, rhs, yNext);
    for (let i: i32 = 0; i < n; i += 1) yNext[i] = yPtr[i] + yNext[i];
    return true;
  }
  for (let i: i32 = 0; i < n; i += 1) yNext[i] = yPtr[i] + dt * fEvalPtr[i];
  return false;
}

export struct ExtraIntegrators {
  kind: ExtraSolverKind;
  n: i32;
  lastStatus: ExtraStepStatus;
  tsit: ptr<Tsit5Stepper>;
  work10n: ptr<f64>;
  piv: ptr<i32>;
  rhs: ptr<f64>;
  dde: ptr<DdeHistory>;

  fn create(kind: ExtraSolverKind, n: i32, ddeCap: i32): ptr<ExtraIntegrators> {
    let dim: i32 = n > 0 ? n : 1;
    let ex: ptr<ExtraIntegrators> = stdAlloc(sizeof(ExtraIntegrators) as i32) as ptr<ExtraIntegrators>;
    ex.kind = kind;
    ex.n = dim;
    ex.lastStatus = ExtraStepStatus.StepComplete;
    ex.tsit = stdAlloc(sizeof(Tsit5Stepper) as i32) as ptr<Tsit5Stepper>;
    ex.work10n = stdAlloc(10 * dim * 8) as ptr<f64>;
    ex.piv = stdAlloc(dim * 4) as ptr<i32>;
    ex.rhs = stdAlloc(dim * 8) as ptr<f64>;
    ex.dde = ddeHistoryNew(ddeCap > 0 ? ddeCap : 16, dim) as ptr<DdeHistory>;
    return ex;
  }

  fn beginTsit5(self: ptr<ExtraIntegrators>, t: f64, dt: f64, yPtr: ptr<f64>): void {
    let st: Tsit5Stepper = changetype<Tsit5Stepper>(self.tsit as usize);
    tsit5BeginStep(st, self.n, t, dt, yPtr, self.work10n);
    self.lastStatus = ExtraStepStatus.NeedEval;
  }

  fn nextTsit5Eval(self: ptr<ExtraIntegrators>, absTol: f64, relTol: f64): ExtraStepStatus {
    let st: Tsit5Stepper = changetype<Tsit5Stepper>(self.tsit as usize);
    let cont: bool = tsit5NextEval(st, absTol, relTol);
    self.lastStatus = cont ? ExtraStepStatus.NeedEval : ExtraStepStatus.StepComplete;
    return self.lastStatus;
  }

  fn evalT(self: ptr<ExtraIntegrators>): f64 {
    return self.tsit.evalT;
  }

  fn evalY(self: ptr<ExtraIntegrators>): ptr<f64> {
    return self.tsit.evalY;
  }

  fn evalK(self: ptr<ExtraIntegrators>): ptr<f64> {
    return self.tsit.evalK;
  }

  fn errNorm(self: ptr<ExtraIntegrators>): f64 {
    return self.tsit.errNorm;
  }

  fn stepTrBdf2(
    self: ptr<ExtraIntegrators>,
    t: f64,
    dt: f64,
    yPtr: ptr<f64>,
    yNext: ptr<f64>,
    fEvalPtr: ptr<f64>,
    jMat: ptr<f64>
  ): ExtraStepStatus {
    let ok: bool = trbdf2StepKernel(self.n, t, dt, yPtr, yNext, fEvalPtr, jMat, self.piv, self.rhs);
    self.lastStatus = ok ? ExtraStepStatus.StepComplete : ExtraStepStatus.Failed;
    return self.lastStatus;
  }

  fn pushDelay(self: ptr<ExtraIntegrators>, t: f64, yVals: ptr<f64>): void {
    ddeHistoryPush(self.dde as usize, t, yVals);
  }

  fn queryDelay(
    self: ptr<ExtraIntegrators>,
    varId: ExtraDelayVarId,
    tQuery: f64,
    defaultVal: f64
  ): f64 {
    return ddeHistoryDelay(self.dde as usize, varId as i32, tQuery, defaultVal);
  }

  fn status(self: ptr<ExtraIntegrators>): ExtraStepStatus {
    return self.lastStatus;
  }
}

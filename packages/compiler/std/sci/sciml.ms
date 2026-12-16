// SPDX-License-Identifier: AGPL-3.0-or-later
// Scientific Machine Learning (SciML): Hessian-Vector Products (PINNs),
// Neural ODE Checkpointed Adjoints, and 1D Fourier Neural Operator (FNO) Spectral Layers.

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { dotF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import { cosF64, MATH_TWO_PI, sinF64 } from "../math/elementary";
import { tgInputCount } from "../tensor/tensor-graph";
import { tfGrad, tfScan, tfScanGrad } from "../tensor/transform";

export enum SciMlStatus {
  Ok = 0,
  InvalidInput = 1,
  SingularSystem = 2,
  FftFailed = 3
}

export enum AdjointMode {
  FullTape = 0,
  Checkpointed = 1
}

export struct SciMlSolver {
  adjointMode: AdjointMode;
  ckptStride: i32;
  lastStatus: SciMlStatus;

  fn create(mode: AdjointMode, ckptStride: i32): ptr<SciMlSolver> {
    let s: ptr<SciMlSolver> = stdAlloc(sizeof(SciMlSolver) as i32) as ptr<SciMlSolver>;
    s.adjointMode = mode;
    s.ckptStride = ckptStride > 0 ? ckptStride : 8;
    s.lastStatus = SciMlStatus.Ok;
    return s;
  }

  fn hvp(
    self: ptr<SciMlSolver>,
    tgPtr: usize,
    xPtr: ptr<f64>,
    vPtr: ptr<f64>,
    outHvpPtr: ptr<f64>
  ): SciMlStatus {
    let rc: i32 = tfHvp(tgPtr, xPtr, vPtr, outHvpPtr);
    self.lastStatus = rc == 0 ? SciMlStatus.Ok : SciMlStatus.InvalidInput;
    return self.lastStatus;
  }

  fn forwardOde(
    self: ptr<SciMlSolver>,
    stepTgPtr: usize,
    y0: f64,
    controls: ptr<f64>,
    steps: i32,
    outTraj: ptr<f64>
  ): f64 {
    self.lastStatus = SciMlStatus.Ok;
    return neuralOdeForward(stepTgPtr, y0, controls, steps, outTraj);
  }

  fn adjointOde(
    self: ptr<SciMlSolver>,
    stepTgPtr: usize,
    y0: f64,
    controls: ptr<f64>,
    steps: i32,
    dLossDYFinal: f64,
    outDY0: ptr<f64>,
    outDControls: ptr<f64>
  ): SciMlStatus {
    let ok: bool = true;
    match (self.adjointMode) {
      FullTape => {
        neuralOdeAdjoint(stepTgPtr, y0, controls, steps, dLossDYFinal, outDY0, outDControls);
      },
      Checkpointed => {
        ok = neuralOdeCheckpointAdjoint(
          stepTgPtr, y0, controls, steps, self.ckptStride, dLossDYFinal, outDY0, outDControls
        );
      }
    }
    self.lastStatus = ok ? SciMlStatus.Ok : SciMlStatus.InvalidInput;
    return self.lastStatus;
  }

  fn fnoFilter1D(
    self: ptr<SciMlSolver>,
    n: i32,
    modes: i32,
    x: ptr<f64>,
    wRe: ptr<f64>,
    wIm: ptr<f64>,
    outY: ptr<f64>,
    workRe: ptr<f64>,
    workIm: ptr<f64>
  ): SciMlStatus {
    let ok: bool = fnoSpectralFilter1d(n, modes, x, wRe, wIm, outY, workRe, workIm);
    self.lastStatus = ok ? SciMlStatus.Ok : SciMlStatus.FftFailed;
    return self.lastStatus;
  }

  fn stiffAdjointStep(
    self: ptr<SciMlSolver>,
    n: i32,
    h: f64,
    fJac: ptr<f64>,
    dLossDYNext: ptr<f64>,
    outDLossDY: ptr<f64>
  ): SciMlStatus {
    if (n <= 0) {
      self.lastStatus = SciMlStatus.InvalidInput;
      return self.lastStatus;
    }
    let ok: bool = stiffNeuralOdeStepAdjoint(n, h, fJac, dLossDYNext, outDLossDY);
    self.lastStatus = ok ? SciMlStatus.Ok : SciMlStatus.SingularSystem;
    return self.lastStatus;
  }

  fn combineUdeRhs(
    self: ptr<SciMlSolver>,
    n: i32,
    fPhys: ptr<f64>,
    fNeural: ptr<f64>,
    neuralScale: f64,
    outDy: ptr<f64>
  ): void {
    udeCombineRhs(n, fPhys, fNeural, neuralScale, outDy);
  }

  fn evalDeepONet(
    self: ptr<SciMlSolver>,
    branchOut: ptr<f64>,
    trunkOut: ptr<f64>,
    p: i32,
    bias: f64
  ): f64 {
    return deeponetEval(branchOut, trunkOut, p, bias);
  }

  fn gradDeepONet(
    self: ptr<SciMlSolver>,
    branchOut: ptr<f64>,
    trunkOut: ptr<f64>,
    p: i32,
    dLossDG: f64,
    outDBranch: ptr<f64>,
    outDTrunk: ptr<f64>
  ): void {
    deeponetGrad(branchOut, trunkOut, p, dLossDG, outDBranch, outDTrunk);
  }

  fn status(self: ptr<SciMlSolver>): SciMlStatus {
    return self.lastStatus;
  }
}

// ============================================================================
// Hessian-Vector Product H(x) * v over TensorGraph (for PINNs & 2nd-order opt)
// ============================================================================

export fn tfHvp(
  tgPtr: usize,
  xPtr: ptr<f64>,
  vPtr: ptr<f64>,
  outHvpPtr: ptr<f64>
): i32 {
  if (tgPtr == 0) return -1;
  let n: i32 = tgInputCount(tgPtr);
  if (n <= 0) return -1;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let eps: f64 = 1.0e-5;
  let xPert: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let gPlus: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let gMinus: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;

  for (let i: i32 = 0; i < n; i += 1) xPert[i] = xPtr[i] + eps * vPtr[i];
  if (tfGrad(tgPtr, xPert, gPlus) != 0) { stdArenaReset(mark); return -1; }

  for (let i: i32 = 0; i < n; i += 1) xPert[i] = xPtr[i] - eps * vPtr[i];
  if (tfGrad(tgPtr, xPert, gMinus) != 0) { stdArenaReset(mark); return -1; }

  let inv2Eps: f64 = 0.5 / eps;
  for (let i: i32 = 0; i < n; i += 1) {
    outHvpPtr[i] = (gPlus[i] - gMinus[i]) * inv2Eps;
  }
  stdArenaReset(mark);
  return 0;
}

// ============================================================================
// Neural ODE / UDE Checkpointed Trajectory & Adjoint (via tfScan / tfScanGrad)
// `stepTgPtr` represents y_{t+1} = y_t + dt * f_theta(y_t, u_t) with inputs [y_t, u_t].
// ============================================================================

export fn neuralOdeForward(
  stepTgPtr: usize,
  y0: f64,
  controls: ptr<f64>,
  steps: i32,
  outTraj: ptr<f64>
): f64 {
  return tfScan(stepTgPtr, y0, controls, steps, outTraj);
}

export fn neuralOdeAdjoint(
  stepTgPtr: usize,
  y0: f64,
  controls: ptr<f64>,
  steps: i32,
  dLossDYFinal: f64,
  outDY0: ptr<f64>,
  outDControls: ptr<f64>
): void {
  tfScanGrad(stepTgPtr, y0, controls, steps, dLossDYFinal, outDY0, outDControls);
}

// ============================================================================
// 1D Fourier Neural Operator (FNO) Spectral Convolution Layer
// Performs: IFFT( R_k * FFT(x)_k ) for k in [0..modes-1], zeroing higher modes.
// `wRe`, `wIm` have length `modes`; `workRe`, `workIm` have length `n` (power of 2).
// ============================================================================

@no_gc
function scimlBitReverse(idx: i32, n: i32): i32 {
  let rev: i32 = 0;
  let x: i32 = idx;
  let m: i32 = n;
  while (m > 1) {
    rev = (rev << 1) | (x & 1);
    x = x >> 1;
    m = m >> 1;
  }
  return rev;
}

@no_gc
function scimlFftRadix2F64(n: i32, re: ptr<f64>, im: ptr<f64>, inverse: bool): bool {
  if (n <= 0 || (n & (n - 1)) != 0) return false;
  for (let i: i32 = 0; i < n; i += 1) {
    let j: i32 = scimlBitReverse(i, n);
    if (i < j && i >= 0 && j >= 0) {
      let tr: f64 = re[i];
      let ti: f64 = im[i];
      re[i] = re[j];
      im[i] = im[j];
      re[j] = tr;
      im[j] = ti;
    }
  }
  let sign: f64 = inverse ? 1.0 : -1.0;
  let len: i32 = 2;
  while (len <= n) {
    let half: i32 = len >> 1;
    let theta: f64 = sign * MATH_TWO_PI / (len as f64);
    let wStepRe: f64 = cosF64(theta);
    let wStepIm: f64 = sinF64(theta);
    let i: i32 = 0;
    while (i < n) {
      let wRe: f64 = 1.0;
      let wIm: f64 = 0.0;
      for (let k: i32 = 0; k < half; k += 1) {
        let uIdx: i32 = i + k;
        let vIdx: i32 = uIdx + half;
        let vr: f64 = re[vIdx] * wRe - im[vIdx] * wIm;
        let vi: f64 = re[vIdx] * wIm + im[vIdx] * wRe;
        re[vIdx] = re[uIdx] - vr;
        im[vIdx] = im[uIdx] - vi;
        re[uIdx] = re[uIdx] + vr;
        im[uIdx] = im[uIdx] + vi;
        let nextWRe: f64 = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
      i += len;
    }
    len = len << 1;
  }
  if (inverse) {
    let invN: f64 = 1.0 / (n as f64);
    for (let i: i32 = 0; i < n; i += 1) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
  return true;
}

@no_gc
export fn fnoSpectralFilter1d(
  n: i32,
  modes: i32,
  x: ptr<f64>,
  wRe: ptr<f64>,
  wIm: ptr<f64>,
  outY: ptr<f64>,
  workRe: ptr<f64>,
  workIm: ptr<f64>
): bool {
  if (modes <= 0 || modes > n) return false;
  for (let i: i32 = 0; i < n; i += 1) {
    workRe[i] = x[i];
    workIm[i] = 0.0;
  }
  if (!scimlFftRadix2F64(n, workRe, workIm, false)) return false;

  for (let k: i32 = 0; k < n; k += 1) {
    if (k < modes) {
      let xr: f64 = workRe[k];
      let xi: f64 = workIm[k];
      let wr: f64 = wRe[k];
      let wi: f64 = wIm[k];
      workRe[k] = xr * wr - xi * wi;
      workIm[k] = xr * wi + xi * wr;
    } else {
      workRe[k] = 0.0;
      workIm[k] = 0.0;
    }
  }
  if (!scimlFftRadix2F64(n, workRe, workIm, true)) return false;
  for (let i: i32 = 0; i < n; i += 1) outY[i] = workRe[i];
  return true;
}

// ============================================================================
// Checkpointed Neural ODE Adjoint (O(N / stride) memory, sqrt(N) recompute)
// ============================================================================

export fn neuralOdeCheckpointAdjoint(
  stepTgPtr: usize,
  y0: f64,
  controls: ptr<f64>,
  steps: i32,
  ckptStride: i32,
  dLossDYFinal: f64,
  outDY0: ptr<f64>,
  outDControls: ptr<f64>
): bool {
  if (stepTgPtr == 0 || steps <= 0 || ckptStride <= 0) return false;
  stdArenaInit(32);
  let mark: usize = stdArenaMark();

  let nCkpt: i32 = (steps + ckptStride - 1) / ckptStride;
  let ckpts: ptr<f64> = stdAlloc((nCkpt + 1) * 8) as ptr<f64>;
  let tmpTraj: ptr<f64> = stdAlloc(ckptStride * 8) as ptr<f64>;

  // Forward pass saving only coarse checkpoints every `ckptStride` steps
  let yCur: f64 = y0;
  ckpts[0] = y0;
  let cIdx: i32 = 0;
  let s: i32 = 0;
  while (s < steps) {
    let segLen: i32 = steps - s;
    if (segLen > ckptStride) segLen = ckptStride;
    let segCtrl: ptr<f64> = ((controls as usize) + ((s * 8) as usize)) as ptr<f64>;
    yCur = tfScan(stepTgPtr, yCur, segCtrl, segLen, tmpTraj);
    cIdx += 1;
    ckpts[cIdx] = yCur;
    s += segLen;
  }

  // Backward pass replaying each checkpointed segment in reverse
  let adjY: f64 = dLossDYFinal;
  let segEnd: i32 = steps;
  while (cIdx > 0) {
    cIdx -= 1;
    let segStart: i32 = cIdx * ckptStride;
    let segLen: i32 = segEnd - segStart;
    let segDY: ptr<f64> = stdAlloc(8) as ptr<f64>;
    tfScanGrad(
      stepTgPtr,
      ckpts[cIdx],
      ((controls as usize) + ((segStart * 8) as usize)) as ptr<f64>,
      segLen,
      adjY,
      segDY,
      ((outDControls as usize) + ((segStart * 8) as usize)) as ptr<f64>
    );
    adjY = segDY[0];
    segEnd = segStart;
  }

  outDY0[0] = adjY;
  stdArenaReset(mark);
  return true;
}

// ============================================================================
// Stiff Neural ODE Implicit Adjoint Step: solves (I - h * J^T) * lam_k = lam_{k+1}
// `fJac` is row-major n x n Jacobian df/dy at (t_{k+1}, y_{k+1}).
// ============================================================================

export fn stiffNeuralOdeStepAdjoint(
  n: i32,
  h: f64,
  fJac: ptr<f64>,
  dLossDYNext: ptr<f64>,
  outDLossDY: ptr<f64>
): bool {
  if (n <= 0) return false;
  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let mat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let piv: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;

  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let idVal: f64 = i == j ? 1.0 : 0.0;
      mat[i * n + j] = idVal - h * fJac[j * n + i]; // I - h * J^T
    }
  }
  if (!luFactorF64(n, mat, piv)) {
    stdArenaReset(mark);
    return false;
  }
  luSolveF64(n, mat, piv, dLossDYNext, outDLossDY);
  stdArenaReset(mark);
  return true;
}

// ============================================================================
// Universal Differential Equation (UDE) RHS Combiner
// ============================================================================

@no_gc
export fn udeCombineRhs(
  n: i32,
  fPhys: ptr<f64>,
  fNeural: ptr<f64>,
  neuralScale: f64,
  outDy: ptr<f64>
): void {
  for (let i: i32 = 0; i < n; i += 1) {
    outDy[i] = fPhys[i] + neuralScale * fNeural[i];
  }
}

// ============================================================================
// DeepONet (Deep Operator Network): G(u)(y) = dot(branch(u), trunk(y)) + bias
// ============================================================================

@no_gc
export fn deeponetEval(branchOut: ptr<f64>, trunkOut: ptr<f64>, p: i32, bias: f64): f64 {
  return dotF64(p, branchOut, trunkOut) + bias;
}

@no_gc
export fn deeponetGrad(
  branchOut: ptr<f64>,
  trunkOut: ptr<f64>,
  p: i32,
  dLossDG: f64,
  outDBranch: ptr<f64>,
  outDTrunk: ptr<f64>
): void {
  for (let k: i32 = 0; k < p; k += 1) {
    outDBranch[k] = dLossDG * trunkOut[k];
    outDTrunk[k] = dLossDG * branchOut[k];
  }
}

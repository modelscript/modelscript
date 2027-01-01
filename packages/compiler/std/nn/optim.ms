// SPDX-License-Identifier: AGPL-3.0-or-later
// Neural network optimizers (SGD w/ momentum, AdamW) & learning-rate schedulers (f32).

import { stdAlloc } from "../alloc/arena";
import { cosF64, MATH_PI, powF64, sqrtF32 } from "../math/elementary";

export struct ParamViewF32 {
  data: ptr<f32>;
  grad: ptr<f32>;
  len: i32;
  namePtr: usize;
  nameLen: i32;
}

export struct ParamListF32 {
  items: ptr<usize>;
  count: i32;
  cap: i32;
}

export function paramListNew(cap: i32): ParamListF32 {
  let c: i32 = cap if cap > 0 else 16;
  let lp: usize = stdAlloc(sizeof(ParamListF32));
  let list: ParamListF32 = lp as ParamListF32;
  list.items = stdAlloc(c * 8) as ptr<usize>;
  list.count = 0;
  list.cap = c;
  return list;
}

export function paramListPush(list: ParamListF32, data: ptr<f32>, grad: ptr<f32>, len: i32, namePtr: usize, nameLen: i32): void {
  if (list.count >= list.cap) {
    let newCap: i32 = list.cap * 2;
    let newItems: ptr<usize> = stdAlloc(newCap * 8) as ptr<usize>;
    for (let i: i32 = 0; i < list.count; i += 1) newItems[i] = list.items[i];
    list.items = newItems;
    list.cap = newCap;
  }
  let vp: usize = stdAlloc(sizeof(ParamViewF32));
  let v: ParamViewF32 = vp as ParamViewF32;
  v.data = data;
  v.grad = grad;
  v.len = len;
  v.namePtr = namePtr;
  v.nameLen = nameLen;
  list.items[list.count] = vp;
  list.count += 1;
}

export function paramListZeroGrad(list: ParamListF32): void {
  for (let i: i32 = 0; i < list.count; i += 1) {
    let v: ParamViewF32 = list.items[i] as ParamViewF32;
    if ((v.grad as usize) != 0) zeroGradF32(v.grad, v.len);
  }
}

export struct SgdConfig {
  lr: f32;
  momentum: f32;
  weightDecay: f32;
}

export function sgdStepF32(
  params: ptr<f32>,
  grads: ptr<f32>,
  velocity: ptr<f32>,
  len: i32,
  lr: f32,
  momentum: f32,
  weightDecay: f32
): void {
  let hasVel: bool = (velocity as usize) != 0 && momentum != (0.0f32);
  for (let i: i32 = 0; i < len; i += 1) {
    let g: f32 = grads[i] + weightDecay * params[i];
    if (hasVel) {
      let v: f32 = momentum * velocity[i] + g;
      velocity[i] = v;
      params[i] = params[i] - lr * v;
    } else {
      params[i] = params[i] - lr * g;
    }
  }
}

export function adamWStepF32(
  params: ptr<f32>,
  grads: ptr<f32>,
  mBuf: ptr<f32>,
  vBuf: ptr<f32>,
  len: i32,
  stepNum: i32,
  lr: f32,
  beta1: f32,
  beta2: f32,
  eps: f32,
  weightDecay: f32
): void {
  let t: f64 = (stepNum if stepNum > 0 else 1) as f64;
  let bc1: f32 = (1.0 - powF64(beta1 as f64, t)) as f32;
  let bc2: f32 = (1.0 - powF64(beta2 as f64, t)) as f32;
  let oneMinusB1: f32 = (1.0f32) - beta1;
  let oneMinusB2: f32 = (1.0f32) - beta2;

  for (let i: i32 = 0; i < len; i += 1) {
    let p: f32 = params[i];
    let g: f32 = grads[i];
    if (weightDecay != (0.0f32)) {
      p = p - lr * weightDecay * p;
    }
    let m: f32 = beta1 * mBuf[i] + oneMinusB1 * g;
    let v: f32 = beta2 * vBuf[i] + oneMinusB2 * g * g;
    mBuf[i] = m;
    vBuf[i] = v;
    let mHat: f32 = m / bc1;
    let vHat: f32 = v / bc2;
    params[i] = p - lr * mHat / (sqrtF32(vHat) + eps);
  }
}

export function clipGradNormF32(grads: ptr<f32>, len: i32, maxNorm: f32): f32 {
  let normSq: f32 = 0.0f32;
  for (let i: i32 = 0; i < len; i += 1) {
    let g: f32 = grads[i];
    normSq = normSq + g * g;
  }
  let norm: f32 = sqrtF32(normSq);
  if (norm > maxNorm && norm > (0.0f32)) {
    let scale: f32 = maxNorm / norm;
    for (let i: i32 = 0; i < len; i += 1) {
      grads[i] = grads[i] * scale;
    }
  }
  return norm;
}

export function zeroGradF32(grads: ptr<f32>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    grads[i] = 0.0f32;
  }
}

export function cosineAnnealingLr(step: i32, totalSteps: i32, lrMax: f32, lrMin: f32): f32 {
  if (totalSteps <= 0) return lrMax;
  let s: i32 = 0 if step < 0 else (totalSteps if step > totalSteps else step);
  let ratio: f64 = (s as f64) / (totalSteps as f64);
  return lrMin + ((0.5 * (1.0 + cosF64(MATH_PI * ratio))) as f32) * (lrMax - lrMin);
}

export function warmupCosineLr(step: i32, warmupSteps: i32, totalSteps: i32, lrMax: f32, lrMin: f32): f32 {
  if (warmupSteps > 0 && step < warmupSteps) {
    return lrMax * ((step + 1) as f32) / (warmupSteps as f32);
  }
  return cosineAnnealingLr(step - warmupSteps, totalSteps - warmupSteps, lrMax, lrMin);
}

// ============================================================================
// Decoupled Stateful Optimizers over ParamListF32
// ============================================================================

export struct AdamW {
  lr: f32;
  beta1: f32;
  beta2: f32;
  eps: f32;
  weightDecay: f32;
  stepNum: i32;
  numParams: i32;
  mBufs: ptr<usize>;
  vBufs: ptr<usize>;
}

export function adamWNew(params: ParamListF32, lr: f32, beta1: f32, beta2: f32, eps: f32, weightDecay: f32): AdamW {
  let op: usize = stdAlloc(sizeof(AdamW));
  let opt: AdamW = op as AdamW;
  opt.lr = lr;
  opt.beta1 = beta1;
  opt.beta2 = beta2;
  opt.eps = eps;
  opt.weightDecay = weightDecay;
  opt.stepNum = 0;
  opt.numParams = params.count;
  let cap: i32 = params.count if params.count > 0 else 1;
  opt.mBufs = stdAlloc(cap * 8) as ptr<usize>;
  opt.vBufs = stdAlloc(cap * 8) as ptr<usize>;
  for (let i: i32 = 0; i < params.count; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    let m: ptr<f32> = stdAlloc((pv.len if pv.len > 0 else 1) * 4) as ptr<f32>;
    let v: ptr<f32> = stdAlloc((pv.len if pv.len > 0 else 1) * 4) as ptr<f32>;
    zeroGradF32(m, pv.len);
    zeroGradF32(v, pv.len);
    opt.mBufs[i] = m as usize;
    opt.vBufs[i] = v as usize;
  }
  return opt;
}

export function adamWStepParams(opt: AdamW, params: ParamListF32): void {
  opt.stepNum += 1;
  let n: i32 = params.count if params.count < opt.numParams else opt.numParams;
  for (let i: i32 = 0; i < n; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    let wd: f32 = opt.weightDecay if pv.len > 1 else 0.0f32;
    adamWStepF32(
      pv.data,
      pv.grad,
      opt.mBufs[i] as ptr<f32>,
      opt.vBufs[i] as ptr<f32>,
      pv.len,
      opt.stepNum,
      opt.lr,
      opt.beta1,
      opt.beta2,
      opt.eps,
      wd
    );
  }
}

export struct SgdMomentum {
  lr: f32;
  momentum: f32;
  weightDecay: f32;
  numParams: i32;
  velBufs: ptr<usize>;
}

export function sgdMomentumNew(params: ParamListF32, lr: f32, momentum: f32, weightDecay: f32): SgdMomentum {
  let op: usize = stdAlloc(sizeof(SgdMomentum));
  let opt: SgdMomentum = op as SgdMomentum;
  opt.lr = lr;
  opt.momentum = momentum;
  opt.weightDecay = weightDecay;
  opt.numParams = params.count;
  let cap: i32 = params.count if params.count > 0 else 1;
  opt.velBufs = stdAlloc(cap * 8) as ptr<usize>;
  for (let i: i32 = 0; i < params.count; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    let vb: ptr<f32> = stdAlloc((pv.len if pv.len > 0 else 1) * 4) as ptr<f32>;
    zeroGradF32(vb, pv.len);
    opt.velBufs[i] = vb as usize;
  }
  return opt;
}

export function sgdMomentumStepParams(opt: SgdMomentum, params: ParamListF32): void {
  let n: i32 = params.count if params.count < opt.numParams else opt.numParams;
  for (let i: i32 = 0; i < n; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    sgdStepF32(pv.data, pv.grad, opt.velBufs[i] as ptr<f32>, pv.len, opt.lr, opt.momentum, opt.weightDecay);
  }
}

export function clipGradNormParams(params: ParamListF32, maxNorm: f32): f32 {
  let normSq: f32 = 0.0f32;
  for (let i: i32 = 0; i < params.count; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    for (let j: i32 = 0; j < pv.len; j += 1) {
      let g: f32 = pv.grad[j];
      normSq = normSq + g * g;
    }
  }
  let norm: f32 = sqrtF32(normSq);
  if (norm > maxNorm && norm > (0.0f32)) {
    let scale: f32 = maxNorm / norm;
    for (let i: i32 = 0; i < params.count; i += 1) {
      let pv: ParamViewF32 = params.items[i] as ParamViewF32;
      for (let j: i32 = 0; j < pv.len; j += 1) {
        pv.grad[j] = pv.grad[j] * scale;
      }
    }
  }
  return norm;
}

export struct GradScaler {
  scale: f32;
  growthFactor: f32;
  backoffFactor: f32;
  growthInterval: i32;
  goodSteps: i32;
}

export function gradScalerNew(initScale: f32): GradScaler {
  let sp: usize = stdAlloc(sizeof(GradScaler));
  let s: GradScaler = sp as GradScaler;
  s.scale = initScale if initScale > (0.0f32) else 1024.0f32;
  s.growthFactor = 2.0f32;
  s.backoffFactor = 0.5f32;
  s.growthInterval = 2000;
  s.goodSteps = 0;
  return s;
}

export function gradScalerUnscaleAndCheck(scaler: GradScaler, params: ParamListF32): bool {
  let inv: f32 = (1.0f32) / scaler.scale;
  let allFinite: bool = true;
  for (let i: i32 = 0; i < params.count; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    for (let j: i32 = 0; j < pv.len; j += 1) {
      let g: f32 = pv.grad[j] * inv;
      pv.grad[j] = g;
      if (g != g) allFinite = false;
    }
  }
  if (!allFinite) {
    scaler.scale = scaler.scale * scaler.backoffFactor;
    scaler.goodSteps = 0;
    return false;
  }
  scaler.goodSteps += 1;
  if (scaler.goodSteps >= scaler.growthInterval) {
    scaler.scale = scaler.scale * scaler.growthFactor;
    scaler.goodSteps = 0;
  }
  return true;
}

// ============================================================================
// Lion & Muon Optimizers over ParamListF32
// ============================================================================

export struct Lion {
  lr: f32;
  beta1: f32;
  beta2: f32;
  weightDecay: f32;
  numParams: i32;
  mBufs: ptr<usize>;
}

export function lionNew(params: ParamListF32, lr: f32, beta1: f32, beta2: f32, weightDecay: f32): Lion {
  let lp: usize = stdAlloc(sizeof(Lion));
  let opt: Lion = lp as Lion;
  opt.lr = lr;
  opt.beta1 = beta1;
  opt.beta2 = beta2;
  opt.weightDecay = weightDecay;
  opt.numParams = params.count;
  let cap: i32 = params.count if params.count > 0 else 1;
  opt.mBufs = stdAlloc(cap * 8) as ptr<usize>;
  for (let i: i32 = 0; i < params.count; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    let m: ptr<f32> = stdAlloc((pv.len if pv.len > 0 else 1) * 4) as ptr<f32>;
    zeroGradF32(m, pv.len);
    opt.mBufs[i] = m as usize;
  }
  return opt;
}

export function lionStepParams(opt: Lion, params: ParamListF32): void {
  let n: i32 = params.count if params.count < opt.numParams else opt.numParams;
  let oneMinusB1: f32 = (1.0f32) - opt.beta1;
  let oneMinusB2: f32 = (1.0f32) - opt.beta2;
  for (let i: i32 = 0; i < n; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    let m: ptr<f32> = opt.mBufs[i] as ptr<f32>;
    let wd: f32 = opt.weightDecay if pv.len > 1 else 0.0f32;
    for (let j: i32 = 0; j < pv.len; j += 1) {
      let g: f32 = pv.grad[j];
      let p: f32 = pv.data[j];
      if (wd != (0.0f32)) p = p - opt.lr * wd * p;
      let c: f32 = opt.beta1 * m[j] + oneMinusB1 * g;
      let s: f32 = 1.0f32 if c > (0.0f32) else (-1.0f32 if c < (0.0f32) else 0.0f32);
      pv.data[j] = p - opt.lr * s;
      m[j] = opt.beta2 * m[j] + oneMinusB2 * g;
    }
  }
}

export struct Muon {
  lr: f32;
  momentum: f32;
  weightDecay: f32;
  nsSteps: i32;
  numParams: i32;
  velBufs: ptr<usize>;
  rows: ptr<i32>;
  cols: ptr<i32>;
}

export function muonNew(
  params: ParamListF32,
  lr: f32,
  momentum: f32,
  weightDecay: f32,
  nsSteps: i32
): Muon {
  let mp: usize = stdAlloc(sizeof(Muon));
  let opt: Muon = mp as Muon;
  opt.lr = lr;
  opt.momentum = momentum;
  opt.weightDecay = weightDecay;
  opt.nsSteps = nsSteps if nsSteps > 0 else 5;
  opt.numParams = params.count;
  let cap: i32 = params.count if params.count > 0 else 1;
  opt.velBufs = stdAlloc(cap * 8) as ptr<usize>;
  opt.rows = stdAlloc(cap * 4) as ptr<i32>;
  opt.cols = stdAlloc(cap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < params.count; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    let vb: ptr<f32> = stdAlloc((pv.len if pv.len > 0 else 1) * 4) as ptr<f32>;
    zeroGradF32(vb, pv.len);
    opt.velBufs[i] = vb as usize;
    opt.rows[i] = 1;
    opt.cols[i] = pv.len;
  }
  return opt;
}

export function muonSetParamShape(opt: Muon, idx: i32, rows: i32, cols: i32): void {
  if (idx >= 0 && idx < opt.numParams) {
    opt.rows[idx] = rows;
    opt.cols[idx] = cols;
  }
}

function newtonSchulz5(g: ptr<f32>, rows: i32, cols: i32, steps: i32): void {
  let total: i32 = rows * cols;
  let x: ptr<f32> = stdAlloc(total * 4) as ptr<f32>;
  let normSq: f32 = 0.0f32;
  for (let i: i32 = 0; i < total; i += 1) normSq = normSq + g[i] * g[i];
  let norm: f32 = sqrtF32(normSq) + 1.0e-7f32;
  let inv: f32 = (1.0f32) / norm;
  for (let i: i32 = 0; i < total; i += 1) x[i] = g[i] * inv;

  let a: f32 = 3.4445f32;
  let b: f32 = -4.7750f32;
  let c: f32 = 2.0315f32;

  let gram: ptr<f32> = stdAlloc(rows * rows * 4) as ptr<f32>;
  let gram2: ptr<f32> = stdAlloc(rows * rows * 4) as ptr<f32>;
  let nextX: ptr<f32> = stdAlloc(total * 4) as ptr<f32>;

  for (let st: i32 = 0; st < steps; st += 1) {
    // gram = X * X^T (rows x rows)
    for (let i: i32 = 0; i < rows; i += 1) {
      for (let j: i32 = 0; j < rows; j += 1) {
        let acc: f32 = 0.0f32;
        for (let k: i32 = 0; k < cols; k += 1) acc = acc + x[i * cols + k] * x[j * cols + k];
        gram[i * rows + j] = acc;
      }
    }
    // gram2 = gram * gram
    for (let i: i32 = 0; i < rows; i += 1) {
      for (let j: i32 = 0; j < rows; j += 1) {
        let acc: f32 = 0.0f32;
        for (let k: i32 = 0; k < rows; k += 1) acc = acc + gram[i * rows + k] * gram[k * rows + j];
        gram2[i * rows + j] = acc;
      }
    }
    // nextX = (a*I + b*gram + c*gram2) * X
    for (let i: i32 = 0; i < rows; i += 1) {
      for (let j: i32 = 0; j < cols; j += 1) {
        let acc: f32 = a * x[i * cols + j];
        for (let k: i32 = 0; k < rows; k += 1) {
          let coeff: f32 = b * gram[i * rows + k] + c * gram2[i * rows + k];
          acc = acc + coeff * x[k * cols + j];
        }
        nextX[i * cols + j] = acc;
      }
    }
    for (let i: i32 = 0; i < total; i += 1) x[i] = nextX[i];
  }
  for (let i: i32 = 0; i < total; i += 1) g[i] = x[i];
}

export function muonStepParams(opt: Muon, params: ParamListF32): void {
  let n: i32 = params.count if params.count < opt.numParams else opt.numParams;
  for (let i: i32 = 0; i < n; i += 1) {
    let pv: ParamViewF32 = params.items[i] as ParamViewF32;
    let vel: ptr<f32> = opt.velBufs[i] as ptr<f32>;
    let rows: i32 = opt.rows[i];
    let cols: i32 = opt.cols[i];
    let wd: f32 = opt.weightDecay if pv.len > 1 else 0.0f32;
    if (rows > 1 && cols > 1 && rows * cols == pv.len) {
      let upd: ptr<f32> = stdAlloc(pv.len * 4) as ptr<f32>;
      for (let j: i32 = 0; j < pv.len; j += 1) {
        let g: f32 = pv.grad[j];
        let v: f32 = opt.momentum * vel[j] + g;
        vel[j] = v;
        upd[j] = g + opt.momentum * v;
      }
      newtonSchulz5(upd, rows, cols, opt.nsSteps);
      for (let j: i32 = 0; j < pv.len; j += 1) {
        let p: f32 = pv.data[j];
        if (wd != (0.0f32)) p = p - opt.lr * wd * p;
        pv.data[j] = p - opt.lr * upd[j];
      }
    } else {
      sgdStepF32(pv.data, pv.grad, vel, pv.len, opt.lr, opt.momentum, wd);
    }
  }
}

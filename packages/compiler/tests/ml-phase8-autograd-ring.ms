// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 8 Integration Test (M8.1-M8.3):
//   - Tensor-level reverse-mode autograd (`agBackward`) verified via finite differences
//   - 2-layer MLP training loop with AdamW over AgVar parameters (>5x MSE drop)
//   - Ring-AllReduce (`ringAllReduceSumF32`) exact parity vs `allReduceSumF32` (non-multiple & multiple)

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { allReduceSumF32, ringAllReduceSumF32 } from "../std/gpu/collective";
import { AdamW, adamWNew, adamWStepParams, ParamListF32, paramListNew, paramListPush, paramListZeroGrad } from "../std/nn/optim";
import {
  agAdd,
  agBackward,
  agMatMul,
  agMseLoss,
  agRelu,
  agRmsNorm,
  AgTape,
  agTapeClear,
  agTapeNew,
  AgVar,
  agVarNew,
  agZeroGrad,
} from "../std/tensor/autograd";

function absF32(x: f32): f32 {
  return -x if x < (0.0f32) else x;
}

function evalComposed(x: AgVar, gamma: AgVar, w: AgVar, b: AgVar, target: AgVar): f32 {
  let tape: AgTape = agTapeNew(16);
  let xn: AgVar = agRmsNorm(tape, x, gamma, 1.0e-5f32);
  let h: AgVar = agRelu(tape, xn);
  let y: AgVar = agAdd(tape, agMatMul(tape, h, w), b);
  let loss: AgVar = agMseLoss(tape, y, target);
  return loss.data[0];
}

function testFiniteDiffAutograd(): i32 {
  let xd: ptr<f32> = stdAlloc(2 * 3 * 4) as ptr<f32>;
  xd[0] = 0.5f32; xd[1] = -0.3f32; xd[2] = 0.8f32;
  xd[3] = -0.7f32; xd[4] = 0.9f32; xd[5] = 0.2f32;

  let gd: ptr<f32> = stdAlloc(3 * 4) as ptr<f32>;
  gd[0] = 1.1f32; gd[1] = 0.9f32; gd[2] = 1.0f32;

  let wd: ptr<f32> = stdAlloc(3 * 2 * 4) as ptr<f32>;
  wd[0] = 0.4f32; wd[1] = -0.2f32;
  wd[2] = 0.3f32; wd[3] = 0.5f32;
  wd[4] = -0.1f32; wd[5] = 0.6f32;

  let bd: ptr<f32> = stdAlloc(2 * 4) as ptr<f32>;
  bd[0] = 0.1f32; bd[1] = -0.2f32;

  let td: ptr<f32> = stdAlloc(2 * 2 * 4) as ptr<f32>;
  td[0] = 0.5f32; td[1] = -0.4f32;
  td[2] = 0.2f32; td[3] = 0.9f32;

  let x: AgVar = agVarNew(xd, 2, 3, true);
  let gamma: AgVar = agVarNew(gd, 1, 3, true);
  let w: AgVar = agVarNew(wd, 3, 2, true);
  let b: AgVar = agVarNew(bd, 1, 2, true);
  let target: AgVar = agVarNew(td, 2, 2, false);

  let tape: AgTape = agTapeNew(16);
  let xn: AgVar = agRmsNorm(tape, x, gamma, 1.0e-5f32);
  let h: AgVar = agRelu(tape, xn);
  let y: AgVar = agAdd(tape, agMatMul(tape, h, w), b);
  let loss: AgVar = agMseLoss(tape, y, target);
  agBackward(tape, loss);

  let eps: f32 = 1.0e-3f32;
  for (let i: i32 = 0; i < w.len; i += 1) {
    let orig: f32 = wd[i];
    wd[i] = orig + eps;
    let lp: f32 = evalComposed(x, gamma, w, b, target);
    wd[i] = orig - eps;
    let lm: f32 = evalComposed(x, gamma, w, b, target);
    wd[i] = orig;
    let numG: f32 = (lp - lm) / (2.0f32 * eps);
    if (absF32(numG - w.grad[i]) > 5.0e-3f32) return 101;
  }
  for (let i: i32 = 0; i < b.len; i += 1) {
    let orig: f32 = bd[i];
    bd[i] = orig + eps;
    let lp: f32 = evalComposed(x, gamma, w, b, target);
    bd[i] = orig - eps;
    let lm: f32 = evalComposed(x, gamma, w, b, target);
    bd[i] = orig;
    let numG: f32 = (lp - lm) / (2.0f32 * eps);
    if (absF32(numG - b.grad[i]) > 5.0e-3f32) return 102;
  }
  for (let i: i32 = 0; i < gamma.len; i += 1) {
    let orig: f32 = gd[i];
    gd[i] = orig + eps;
    let lp: f32 = evalComposed(x, gamma, w, b, target);
    gd[i] = orig - eps;
    let lm: f32 = evalComposed(x, gamma, w, b, target);
    gd[i] = orig;
    let numG: f32 = (lp - lm) / (2.0f32 * eps);
    if (absF32(numG - gamma.grad[i]) > 5.0e-3f32) return 103;
  }
  return 0;
}

function testMlpTraining(): i32 {
  let xd: ptr<f32> = stdAlloc(4 * 2 * 4) as ptr<f32>;
  xd[0] = 0.0f32; xd[1] = 0.0f32;
  xd[2] = 0.0f32; xd[3] = 1.0f32;
  xd[4] = 1.0f32; xd[5] = 0.0f32;
  xd[6] = 1.0f32; xd[7] = 1.0f32;

  let td: ptr<f32> = stdAlloc(4 * 1 * 4) as ptr<f32>;
  td[0] = 0.0f32; td[1] = 1.0f32; td[2] = 1.0f32; td[3] = 2.0f32;

  let w1d: ptr<f32> = stdAlloc(2 * 4 * 4) as ptr<f32>;
  for (let i: i32 = 0; i < 8; i += 1) w1d[i] = (((i % 5) - 2) as f32) * 0.25f32;
  let b1d: ptr<f32> = stdAlloc(4 * 4) as ptr<f32>;
  for (let i: i32 = 0; i < 4; i += 1) b1d[i] = 0.05f32;
  let w2d: ptr<f32> = stdAlloc(4 * 1 * 4) as ptr<f32>;
  for (let i: i32 = 0; i < 4; i += 1) w2d[i] = 0.3f32 - (i as f32) * 0.1f32;
  let b2d: ptr<f32> = stdAlloc(1 * 4) as ptr<f32>;
  b2d[0] = 0.0f32;

  let x: AgVar = agVarNew(xd, 4, 2, false);
  let target: AgVar = agVarNew(td, 4, 1, false);
  let w1: AgVar = agVarNew(w1d, 2, 4, true);
  let b1: AgVar = agVarNew(b1d, 1, 4, true);
  let w2: AgVar = agVarNew(w2d, 4, 1, true);
  let b2: AgVar = agVarNew(b2d, 1, 1, true);

  let params: ParamListF32 = paramListNew(4);
  paramListPush(params, w1.data, w1.grad, w1.len, "w1" as usize, 2);
  paramListPush(params, b1.data, b1.grad, b1.len, "b1" as usize, 2);
  paramListPush(params, w2.data, w2.grad, w2.len, "w2" as usize, 2);
  paramListPush(params, b2.data, b2.grad, b2.len, "b2" as usize, 2);
  let opt: AdamW = adamWNew(params, 0.08f32, 0.9f32, 0.999f32, 1.0e-8f32, 0.0f32);
  let tape: AgTape = agTapeNew(32);

  let firstLoss: f32 = 0.0f32;
  let lastLoss: f32 = 0.0f32;
  for (let step: i32 = 0; step < 30; step += 1) {
    agTapeClear(tape);
    paramListZeroGrad(params);
    let h: AgVar = agRelu(tape, agAdd(tape, agMatMul(tape, x, w1), b1));
    let pred: AgVar = agAdd(tape, agMatMul(tape, h, w2), b2);
    let loss: AgVar = agMseLoss(tape, pred, target);
    if (step == 0) firstLoss = loss.data[0];
    lastLoss = loss.data[0];
    agBackward(tape, loss);
    adamWStepParams(opt, params);
  }
  if (!(lastLoss * 5.0f32 < firstLoss)) return 201;
  return 0;
}

function testRingAllReduce(): i32 {
  // Non-multiple: worldSize = 4, count = 10
  let w1: i32 = 4;
  let c1: i32 = 10;
  let refBuf: ptr<f32> = stdAlloc(w1 * c1 * 4) as ptr<f32>;
  let ringBuf: ptr<f32> = stdAlloc(w1 * c1 * 4) as ptr<f32>;
  for (let r: i32 = 0; r < w1; r += 1) {
    for (let i: i32 = 0; i < c1; i += 1) {
      let v: f32 = ((r + 1) * 100 + i) as f32;
      refBuf[r * c1 + i] = v;
      ringBuf[r * c1 + i] = v;
    }
  }
  allReduceSumF32(refBuf, w1, c1);
  ringAllReduceSumF32(ringBuf, w1, c1);
  for (let idx: i32 = 0; idx < w1 * c1; idx += 1) {
    if (absF32(refBuf[idx] - ringBuf[idx]) > 1.0e-4f32) return 301;
  }

  // Exact multiple: worldSize = 8, count = 16
  let w2: i32 = 8;
  let c2: i32 = 16;
  let refBuf2: ptr<f32> = stdAlloc(w2 * c2 * 4) as ptr<f32>;
  let ringBuf2: ptr<f32> = stdAlloc(w2 * c2 * 4) as ptr<f32>;
  for (let r: i32 = 0; r < w2; r += 1) {
    for (let i: i32 = 0; i < c2; i += 1) {
      let v: f32 = ((r + 1) * 7 + i * 3) as f32;
      refBuf2[r * c2 + i] = v;
      ringBuf2[r * c2 + i] = v;
    }
  }
  allReduceSumF32(refBuf2, w2, c2);
  ringAllReduceSumF32(ringBuf2, w2, c2);
  for (let idx: i32 = 0; idx < w2 * c2; idx += 1) {
    if (absF32(refBuf2[idx] - ringBuf2[idx]) > 1.0e-4f32) return 302;
  }
  return 0;
}

export function main(): i32 {
  stdArenaInit(64);
  let r: i32 = 0;
  r = testFiniteDiffAutograd(); if (r != 0) return r;
  r = testMlpTraining(); if (r != 0) return r;
  r = testRingAllReduce(); if (r != 0) return r;
  return 0;
}

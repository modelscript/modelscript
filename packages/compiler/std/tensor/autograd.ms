// SPDX-License-Identifier: AGPL-3.0-or-later
// Tensor-Level Reverse-Mode Autograd Tape (L3, zero stage0 deps).
// Supports exact VJPs for add (with bias broadcast), sub, mul, matmul, relu,
// sum, mean, mseLoss, and rmsNorm.

import { stdAlloc } from "../alloc/arena";
import { rsqrtF32 } from "../math/elementary";

export const AG_ADD: i32 = 1;
export const AG_SUB: i32 = 2;
export const AG_MUL: i32 = 3;
export const AG_MATMUL: i32 = 4;
export const AG_RELU: i32 = 5;
export const AG_SUM: i32 = 6;
export const AG_MEAN: i32 = 7;
export const AG_MSE: i32 = 8;
export const AG_RMSNORM: i32 = 9;

export struct AgVar {
  data: ptr<f32>;
  grad: ptr<f32>;
  rows: i32;
  cols: i32;
  len: i32;
  requiresGrad: bool;
}

export struct AgTapeEntry {
  op: i32;
  outVar: usize;
  in0: usize;
  in1: usize;
  auxF32: f32;
}

export struct AgTape {
  entries: ptr<usize>;
  count: i32;
  cap: i32;
}

export function agZeroBuf(buf: ptr<f32>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) buf[i] = 0.0f32;
}

export function agZeroGrad(v: AgVar): void {
  if ((v.grad as usize) != 0) agZeroBuf(v.grad, v.len);
}

export function agTapeNew(cap: i32): AgTape {
  let c: i32 = cap if cap > 0 else 64;
  let tp: usize = stdAlloc(sizeof(AgTape));
  let t: AgTape = tp as AgTape;
  t.entries = stdAlloc(c * 8) as ptr<usize>;
  t.count = 0;
  t.cap = c;
  return t;
}

export function agTapeClear(tape: AgTape): void {
  tape.count = 0;
}

function agTapePush(tape: AgTape, op: i32, outVar: usize, in0: usize, in1: usize, auxF32: f32): void {
  if (tape.count >= tape.cap) {
    let newCap: i32 = tape.cap * 2;
    let next: ptr<usize> = stdAlloc(newCap * 8) as ptr<usize>;
    for (let i: i32 = 0; i < tape.count; i += 1) next[i] = tape.entries[i];
    tape.entries = next;
    tape.cap = newCap;
  }
  let ep: usize = stdAlloc(sizeof(AgTapeEntry));
  let e: AgTapeEntry = ep as AgTapeEntry;
  e.op = op;
  e.outVar = outVar;
  e.in0 = in0;
  e.in1 = in1;
  e.auxF32 = auxF32;
  tape.entries[tape.count] = ep;
  tape.count += 1;
}

export function agVarNew(data: ptr<f32>, rows: i32, cols: i32, requiresGrad: bool): AgVar {
  let len: i32 = rows * cols;
  let vp: usize = stdAlloc(sizeof(AgVar));
  let v: AgVar = vp as AgVar;
  v.data = data;
  let grad: ptr<f32> = stdAlloc((len if len > 0 else 1) * 4) as ptr<f32>;
  agZeroBuf(grad, len);
  v.grad = grad;
  v.rows = rows;
  v.cols = cols;
  v.len = len;
  v.requiresGrad = requiresGrad;
  return v;
}

function agVarAlloc(rows: i32, cols: i32, requiresGrad: bool): AgVar {
  let len: i32 = rows * cols;
  let data: ptr<f32> = stdAlloc((len if len > 0 else 1) * 4) as ptr<f32>;
  agZeroBuf(data, len);
  return agVarNew(data, rows, cols, requiresGrad);
}

export function agAdd(tape: AgTape, a: AgVar, b: AgVar): AgVar {
  let req: bool = a.requiresGrad || b.requiresGrad;
  let out: AgVar = agVarAlloc(a.rows, a.cols, req);
  if (b.rows == 1 && b.cols == a.cols && a.rows > 1) {
    for (let r: i32 = 0; r < a.rows; r += 1) {
      let off: i32 = r * a.cols;
      for (let c: i32 = 0; c < a.cols; c += 1) {
        out.data[off + c] = a.data[off + c] + b.data[c];
      }
    }
  } else {
    for (let i: i32 = 0; i < a.len; i += 1) out.data[i] = a.data[i] + b.data[i];
  }
  if (req) agTapePush(tape, AG_ADD, out as usize, a as usize, b as usize, 0.0f32);
  return out;
}

export function agSub(tape: AgTape, a: AgVar, b: AgVar): AgVar {
  let req: bool = a.requiresGrad || b.requiresGrad;
  let out: AgVar = agVarAlloc(a.rows, a.cols, req);
  for (let i: i32 = 0; i < a.len; i += 1) out.data[i] = a.data[i] - b.data[i];
  if (req) agTapePush(tape, AG_SUB, out as usize, a as usize, b as usize, 0.0f32);
  return out;
}

export function agMul(tape: AgTape, a: AgVar, b: AgVar): AgVar {
  let req: bool = a.requiresGrad || b.requiresGrad;
  let out: AgVar = agVarAlloc(a.rows, a.cols, req);
  for (let i: i32 = 0; i < a.len; i += 1) out.data[i] = a.data[i] * b.data[i];
  if (req) agTapePush(tape, AG_MUL, out as usize, a as usize, b as usize, 0.0f32);
  return out;
}

export function agMatMul(tape: AgTape, a: AgVar, b: AgVar): AgVar {
  let m: i32 = a.rows;
  let k: i32 = a.cols;
  let n: i32 = b.cols;
  let req: bool = a.requiresGrad || b.requiresGrad;
  let out: AgVar = agVarAlloc(m, n, req);
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    let cRow: i32 = i * n;
    for (let j: i32 = 0; j < n; j += 1) {
      let acc: f32 = 0.0f32;
      for (let p: i32 = 0; p < k; p += 1) acc = acc + a.data[aRow + p] * b.data[p * n + j];
      out.data[cRow + j] = acc;
    }
  }
  if (req) agTapePush(tape, AG_MATMUL, out as usize, a as usize, b as usize, 0.0f32);
  return out;
}

export function agRelu(tape: AgTape, a: AgVar): AgVar {
  let out: AgVar = agVarAlloc(a.rows, a.cols, a.requiresGrad);
  for (let i: i32 = 0; i < a.len; i += 1) {
    let v: f32 = a.data[i];
    out.data[i] = v if v > (0.0f32) else 0.0f32;
  }
  if (a.requiresGrad) agTapePush(tape, AG_RELU, out as usize, a as usize, 0, 0.0f32);
  return out;
}

export function agSum(tape: AgTape, a: AgVar): AgVar {
  let out: AgVar = agVarAlloc(1, 1, a.requiresGrad);
  let s: f32 = 0.0f32;
  for (let i: i32 = 0; i < a.len; i += 1) s = s + a.data[i];
  out.data[0] = s;
  if (a.requiresGrad) agTapePush(tape, AG_SUM, out as usize, a as usize, 0, 0.0f32);
  return out;
}

export function agMean(tape: AgTape, a: AgVar): AgVar {
  let out: AgVar = agVarAlloc(1, 1, a.requiresGrad);
  let s: f32 = 0.0f32;
  for (let i: i32 = 0; i < a.len; i += 1) s = s + a.data[i];
  out.data[0] = s / (a.len as f32);
  if (a.requiresGrad) agTapePush(tape, AG_MEAN, out as usize, a as usize, 0, 0.0f32);
  return out;
}

export function agMseLoss(tape: AgTape, pred: AgVar, target: AgVar): AgVar {
  let req: bool = pred.requiresGrad || target.requiresGrad;
  let out: AgVar = agVarAlloc(1, 1, req);
  let s: f32 = 0.0f32;
  for (let i: i32 = 0; i < pred.len; i += 1) {
    let d: f32 = pred.data[i] - target.data[i];
    s = s + d * d;
  }
  out.data[0] = s / (pred.len as f32);
  if (req) agTapePush(tape, AG_MSE, out as usize, pred as usize, target as usize, 0.0f32);
  return out;
}

export function agRmsNorm(tape: AgTape, x: AgVar, weight: AgVar, eps: f32): AgVar {
  let m: i32 = x.rows;
  let d: i32 = x.cols;
  let req: bool = x.requiresGrad || weight.requiresGrad;
  let out: AgVar = agVarAlloc(m, d, req);
  let invD: f32 = (1.0f32) / (d as f32);
  for (let r: i32 = 0; r < m; r += 1) {
    let off: i32 = r * d;
    let ss: f32 = 0.0f32;
    for (let j: i32 = 0; j < d; j += 1) {
      let xv: f32 = x.data[off + j];
      ss = ss + xv * xv;
    }
    let scale: f32 = rsqrtF32(ss * invD + eps);
    for (let j: i32 = 0; j < d; j += 1) {
      out.data[off + j] = x.data[off + j] * scale * weight.data[j];
    }
  }
  if (req) agTapePush(tape, AG_RMSNORM, out as usize, x as usize, weight as usize, eps);
  return out;
}

export function agBackward(tape: AgTape, loss: AgVar): void {
  if (loss.len == 1) loss.grad[0] = 1.0f32;
  for (let idx: i32 = tape.count - 1; idx >= 0; idx -= 1) {
    let e: AgTapeEntry = tape.entries[idx] as AgTapeEntry;
    let out: AgVar = e.outVar as AgVar;
    let op: i32 = e.op;
    if (op == AG_ADD) {
      let a: AgVar = e.in0 as AgVar;
      let b: AgVar = e.in1 as AgVar;
      if (a.requiresGrad) {
        for (let i: i32 = 0; i < a.len; i += 1) a.grad[i] = a.grad[i] + out.grad[i];
      }
      if (b.requiresGrad) {
        if (b.rows == 1 && b.cols == out.cols && out.rows > 1) {
          for (let r: i32 = 0; r < out.rows; r += 1) {
            let off: i32 = r * out.cols;
            for (let c: i32 = 0; c < out.cols; c += 1) {
              b.grad[c] = b.grad[c] + out.grad[off + c];
            }
          }
        } else {
          for (let i: i32 = 0; i < b.len; i += 1) b.grad[i] = b.grad[i] + out.grad[i];
        }
      }
    } else if (op == AG_SUB) {
      let a: AgVar = e.in0 as AgVar;
      let b: AgVar = e.in1 as AgVar;
      if (a.requiresGrad) {
        for (let i: i32 = 0; i < a.len; i += 1) a.grad[i] = a.grad[i] + out.grad[i];
      }
      if (b.requiresGrad) {
        for (let i: i32 = 0; i < b.len; i += 1) b.grad[i] = b.grad[i] - out.grad[i];
      }
    } else if (op == AG_MUL) {
      let a: AgVar = e.in0 as AgVar;
      let b: AgVar = e.in1 as AgVar;
      if (a.requiresGrad) {
        for (let i: i32 = 0; i < a.len; i += 1) a.grad[i] = a.grad[i] + out.grad[i] * b.data[i];
      }
      if (b.requiresGrad) {
        for (let i: i32 = 0; i < b.len; i += 1) b.grad[i] = b.grad[i] + out.grad[i] * a.data[i];
      }
    } else if (op == AG_MATMUL) {
      let a: AgVar = e.in0 as AgVar;
      let b: AgVar = e.in1 as AgVar;
      let m: i32 = a.rows;
      let k: i32 = a.cols;
      let n: i32 = b.cols;
      if (a.requiresGrad) {
        for (let i: i32 = 0; i < m; i += 1) {
          for (let p: i32 = 0; p < k; p += 1) {
            let acc: f32 = 0.0f32;
            for (let j: i32 = 0; j < n; j += 1) acc = acc + out.grad[i * n + j] * b.data[p * n + j];
            a.grad[i * k + p] = a.grad[i * k + p] + acc;
          }
        }
      }
      if (b.requiresGrad) {
        for (let p: i32 = 0; p < k; p += 1) {
          for (let j: i32 = 0; j < n; j += 1) {
            let acc: f32 = 0.0f32;
            for (let i: i32 = 0; i < m; i += 1) acc = acc + a.data[i * k + p] * out.grad[i * n + j];
            b.grad[p * n + j] = b.grad[p * n + j] + acc;
          }
        }
      }
    } else if (op == AG_RELU) {
      let a: AgVar = e.in0 as AgVar;
      if (a.requiresGrad) {
        for (let i: i32 = 0; i < a.len; i += 1) {
          if (a.data[i] > (0.0f32)) a.grad[i] = a.grad[i] + out.grad[i];
        }
      }
    } else if (op == AG_SUM) {
      let a: AgVar = e.in0 as AgVar;
      if (a.requiresGrad) {
        let g: f32 = out.grad[0];
        for (let i: i32 = 0; i < a.len; i += 1) a.grad[i] = a.grad[i] + g;
      }
    } else if (op == AG_MEAN) {
      let a: AgVar = e.in0 as AgVar;
      if (a.requiresGrad) {
        let g: f32 = out.grad[0] / (a.len as f32);
        for (let i: i32 = 0; i < a.len; i += 1) a.grad[i] = a.grad[i] + g;
      }
    } else if (op == AG_MSE) {
      let pred: AgVar = e.in0 as AgVar;
      let target: AgVar = e.in1 as AgVar;
      let scale: f32 = (2.0f32 * out.grad[0]) / (pred.len as f32);
      for (let i: i32 = 0; i < pred.len; i += 1) {
        let g: f32 = scale * (pred.data[i] - target.data[i]);
        if (pred.requiresGrad) pred.grad[i] = pred.grad[i] + g;
        if (target.requiresGrad) target.grad[i] = target.grad[i] - g;
      }
    } else if (op == AG_RMSNORM) {
      let x: AgVar = e.in0 as AgVar;
      let w: AgVar = e.in1 as AgVar;
      let eps: f32 = e.auxF32;
      let m: i32 = x.rows;
      let d: i32 = x.cols;
      let invD: f32 = (1.0f32) / (d as f32);
      for (let r: i32 = 0; r < m; r += 1) {
        let off: i32 = r * d;
        let ss: f32 = 0.0f32;
        for (let j: i32 = 0; j < d; j += 1) {
          let xv: f32 = x.data[off + j];
          ss = ss + xv * xv;
        }
        let sc: f32 = rsqrtF32(ss * invD + eps);
        let dot: f32 = 0.0f32;
        for (let j: i32 = 0; j < d; j += 1) {
          let dy: f32 = out.grad[off + j];
          let xv: f32 = x.data[off + j];
          if (w.requiresGrad) w.grad[j] = w.grad[j] + dy * xv * sc;
          dot = dot + dy * w.data[j] * xv;
        }
        if (x.requiresGrad) {
          let coeff: f32 = sc * sc * invD * dot;
          for (let j: i32 = 0; j < d; j += 1) {
            let dy: f32 = out.grad[off + j];
            let xv: f32 = x.data[off + j];
            x.grad[off + j] = x.grad[off + j] + sc * (dy * w.data[j] - xv * coeff);
          }
        }
      }
    }
  }
}

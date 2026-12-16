// SPDX-License-Identifier: AGPL-3.0-or-later
// Reverse-Mode AD Wengert Tape & Sparse Hessian Distance-2 / Star Coloring.
// Ported from packages/runtime/src/autodiff/{wasm_tape,sparse_hessian_coloring}.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { cosF64, expF64, fabs, logF64, powF64, sinF64, sqrtF64, tanF64 } from "./elementary";

export newtype TapeNodeId = i32;

export enum TapeOp {
  Const = 0,
  Var = 1,
  Add = 2,
  Sub = 3,
  Mul = 4,
  Div = 5,
  Pow = 6,
  Neg = 7,
  Sin = 8,
  Cos = 9,
  Tan = 10,
  Exp = 11,
  Log = 12,
  Sqrt = 13,
  VecVar = 14,
  VecConst = 15,
  VecAdd = 16,
  VecSub = 17,
  VecMul = 18,
  VecNeg = 19,
  VecSubscript = 20,
  Nop = 21
}

export struct AdTape {
  length: i32;
  capacity: i32;
  kinds: ptr<i32>;
  data1: ptr<i32>;
  data2: ptr<i32>;
  data3: ptr<i32>;
  vals: ptr<f64>;
  hashBuckets: ptr<i32>;
  hashCap: i32;
  valScratch: ptr<f64>;

  export fn create(initCap: i32): ptr<AdTape> {
    let cap: i32 = initCap > 16 ? initCap : 64;
    let hCap: i32 = 128;
    while (hCap < cap * 2) hCap = hCap << 1;

    let t: ptr<AdTape> = stdAlloc(sizeof(AdTape) as i32) as ptr<AdTape>;
    t.length = 0;
    t.capacity = cap;
    t.kinds = stdAlloc(cap * 4) as ptr<i32>;
    t.data1 = stdAlloc(cap * 4) as ptr<i32>;
    t.data2 = stdAlloc(cap * 4) as ptr<i32>;
    t.data3 = stdAlloc(cap * 4) as ptr<i32>;
    t.vals = stdAlloc(cap * 8) as ptr<f64>;
    t.hashBuckets = stdAlloc(hCap * 4) as ptr<i32>;
    t.hashCap = hCap;
    t.valScratch = stdAlloc(8) as ptr<f64>;
    for (let i: i32 = 0; i < hCap; i += 1) {
      t.hashBuckets[i] = -1;
    }
    return t;
  }

  export fn reset(self: ptr<AdTape>): void {
    self.length = 0;
    for (let i: i32 = 0; i < self.hashCap; i += 1) {
      self.hashBuckets[i] = -1;
    }
  }

  export fn nodeCount(self: ptr<AdTape>): i32 {
    return self.length;
  }

  fn hashKey(self: ptr<AdTape>, op: i32, d1: i32, d2: i32, d3: i32, val: f64): i32 {
    self.valScratch[0] = val;
    let bits: u64 = load<u64>(self.valScratch as usize);
    let lo: u32 = (bits & (0xffffffff as u64)) as u32;
    let hi: u32 = ((bits >> 32) & (0xffffffff as u64)) as u32;
    let h: u32 = 2166136261 as u32;
    h = (h ^ (op as u32)) * (16777619 as u32);
    h = (h ^ (d1 as u32)) * (16777619 as u32);
    h = (h ^ (d2 as u32)) * (16777619 as u32);
    h = (h ^ (d3 as u32)) * (16777619 as u32);
    h = (h ^ lo) * (16777619 as u32);
    h = (h ^ hi) * (16777619 as u32);
    return (h as i32) & 0x7fffffff;
  }

  fn f64BitsEq(self: ptr<AdTape>, a: f64, b: f64): bool {
    self.valScratch[0] = a;
    let ba: u64 = load<u64>(self.valScratch as usize);
    self.valScratch[0] = b;
    let bb: u64 = load<u64>(self.valScratch as usize);
    return ba == bb;
  }

  fn ensureCapacity(self: ptr<AdTape>, extra: i32): void {
    let need: i32 = self.length + extra;
    if (need <= self.capacity) return;
    let nc: i32 = self.capacity * 2;
    while (nc < need) nc = nc * 2;

    let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nd1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nd2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nd3: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;

    for (let i: i32 = 0; i < self.length; i += 1) {
      nk[i] = self.kinds[i];
      nd1[i] = self.data1[i];
      nd2[i] = self.data2[i];
      nd3[i] = self.data3[i];
      nv[i] = self.vals[i];
    }
    self.kinds = nk;
    self.data1 = nd1;
    self.data2 = nd2;
    self.data3 = nd3;
    self.vals = nv;
    self.capacity = nc;
  }

  fn rehash(self: ptr<AdTape>, newHCap: i32): void {
    let nb: ptr<i32> = stdAlloc(newHCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < newHCap; i += 1) nb[i] = -1;
    let mask: i32 = newHCap - 1;
    for (let idx: i32 = 0; idx < self.length; idx += 1) {
      let op: i32 = self.kinds[idx];
      if (op == (TapeOp.Nop as i32) || op >= (TapeOp.VecVar as i32)) continue;
      let h: i32 = self.hashKey(op, self.data1[idx], self.data2[idx], self.data3[idx], self.vals[idx]);
      let slot: i32 = h & mask;
      while (nb[slot] >= 0) slot = (slot + 1) & mask;
      nb[slot] = idx;
    }
    self.hashBuckets = nb;
    self.hashCap = newHCap;
  }

  export fn pushScalar(self: ptr<AdTape>, op: TapeOp, d1: i32, d2: i32, d3: i32, val: f64): i32 {
    let opInt: i32 = op as i32;
    let storeVal: f64 = op == TapeOp.Const ? val : 0.0;
    let h: i32 = self.hashKey(opInt, d1, d2, d3, storeVal);
    let mask: i32 = self.hashCap - 1;
    let slot: i32 = h & mask;
    while (true) {
      let existing: i32 = self.hashBuckets[slot];
      if (existing < 0) break;
      if (
        self.kinds[existing] == opInt &&
        self.data1[existing] == d1 &&
        self.data2[existing] == d2 &&
        self.data3[existing] == d3 &&
        self.f64BitsEq(self.vals[existing], storeVal)
      ) {
        return existing;
      }
      slot = (slot + 1) & mask;
    }

    if ((self.length + 1) * 10 >= self.hashCap * 7) {
      self.rehash(self.hashCap * 2);
      mask = self.hashCap - 1;
      slot = h & mask;
      while (self.hashBuckets[slot] >= 0) slot = (slot + 1) & mask;
    }

    self.ensureCapacity(1);
    let idx: i32 = self.length;
    self.kinds[idx] = opInt;
    self.data1[idx] = d1;
    self.data2[idx] = d2;
    self.data3[idx] = d3;
    self.vals[idx] = storeVal;
    self.length = idx + 1;
    self.hashBuckets[slot] = idx;
    return idx;
  }

  export fn pushConst(self: ptr<AdTape>, val: f64): i32 {
    return self.pushScalar(TapeOp.Const, 0, 0, 0, val);
  }

  export fn pushVar(self: ptr<AdTape>, varIdx: i32): i32 {
    return self.pushScalar(TapeOp.Var, varIdx, 0, 0, 0.0);
  }

  export fn pushAdd(self: ptr<AdTape>, a: i32, b: i32): i32 {
    return self.pushScalar(TapeOp.Add, a, b, 0, 0.0);
  }

  export fn pushSub(self: ptr<AdTape>, a: i32, b: i32): i32 {
    return self.pushScalar(TapeOp.Sub, a, b, 0, 0.0);
  }

  export fn pushMul(self: ptr<AdTape>, a: i32, b: i32): i32 {
    return self.pushScalar(TapeOp.Mul, a, b, 0, 0.0);
  }

  export fn pushDiv(self: ptr<AdTape>, a: i32, b: i32): i32 {
    return self.pushScalar(TapeOp.Div, a, b, 0, 0.0);
  }

  export fn pushPow(self: ptr<AdTape>, a: i32, b: i32): i32 {
    return self.pushScalar(TapeOp.Pow, a, b, 0, 0.0);
  }

  export fn pushNeg(self: ptr<AdTape>, a: i32): i32 {
    return self.pushScalar(TapeOp.Neg, a, 0, 0, 0.0);
  }

  export fn pushSin(self: ptr<AdTape>, a: i32): i32 {
    return self.pushScalar(TapeOp.Sin, a, 0, 0, 0.0);
  }

  export fn pushCos(self: ptr<AdTape>, a: i32): i32 {
    return self.pushScalar(TapeOp.Cos, a, 0, 0, 0.0);
  }

  export fn pushTan(self: ptr<AdTape>, a: i32): i32 {
    return self.pushScalar(TapeOp.Tan, a, 0, 0, 0.0);
  }

  export fn pushExp(self: ptr<AdTape>, a: i32): i32 {
    return self.pushScalar(TapeOp.Exp, a, 0, 0, 0.0);
  }

  export fn pushLog(self: ptr<AdTape>, a: i32): i32 {
    return self.pushScalar(TapeOp.Log, a, 0, 0, 0.0);
  }

  export fn pushSqrt(self: ptr<AdTape>, a: i32): i32 {
    return self.pushScalar(TapeOp.Sqrt, a, 0, 0, 0.0);
  }

  export fn pushVecOp(self: ptr<AdTape>, op: TapeOp, size: i32, d1: i32, d3: i32, vecVals: ptr<f64>): i32 {
    let sz: i32 = size > 0 ? size : 1;
    self.ensureCapacity(sz);
    let idx: i32 = self.length;
    self.kinds[idx] = op as i32;
    self.data1[idx] = d1;
    self.data2[idx] = sz;
    self.data3[idx] = d3;
    self.vals[idx] = 0.0;
    if (op == TapeOp.VecConst && (vecVals as usize) != 0) {
      for (let k: i32 = 0; k < sz; k += 1) {
        self.vals[idx + k] = vecVals[k];
      }
    }
    for (let k: i32 = 1; k < sz; k += 1) {
      self.kinds[idx + k] = TapeOp.Nop as i32;
      self.data1[idx + k] = 0;
      self.data2[idx + k] = 0;
      self.data3[idx + k] = 0;
      if (op != TapeOp.VecConst) self.vals[idx + k] = 0.0;
    }
    self.length = idx + sz;
    return idx;
  }

  export fn evalForward(self: ptr<AdTape>, varVals: ptr<f64>, numVars: i32, tBuf: ptr<f64>): f64 {
    return adTapeEvalForward(self, varVals, numVars, tBuf);
  }

  export fn evalReverse(
    self: ptr<AdTape>,
    tBuf: ptr<f64>,
    dtBuf: ptr<f64>,
    outputIdx: i32,
    outGrads: ptr<f64>,
    numVars: i32
  ): void {
    adTapeEvalReverse(self, tBuf, dtBuf, outputIdx, outGrads, numVars);
  }

  export fn evalForwardDirectional(
    self: ptr<AdTape>,
    tBuf: ptr<f64>,
    dotTBuf: ptr<f64>,
    varTangents: ptr<f64>,
    numVars: i32
  ): void {
    adTapeEvalForwardDirectional(self, tBuf, dotTBuf, varTangents, numVars);
  }

  // Second-order forward-over-reverse sweep computing exact H(x) * v into `outHvp[0..numVars-1]`.
  export fn evalReverseDirectional(
    self: ptr<AdTape>,
    tBuf: ptr<f64>,
    dotTBuf: ptr<f64>,
    dtBuf: ptr<f64>,
    dotDtBuf: ptr<f64>,
    outputIdx: i32,
    outHvp: ptr<f64>,
    numVars: i32
  ): void {
    adTapeEvalReverseDirectional(self, tBuf, dotTBuf, dtBuf, dotDtBuf, outputIdx, outHvp, numVars);
  }
}

@no_gc
export fn adTapeEvalForward(tape: ptr<AdTape>, varVals: ptr<f64>, numVars: i32, tBuf: ptr<f64>): f64 {
  let len: i32 = tape.length;
  for (let i: i32 = 0; i < len; i += 1) {
    let op: TapeOp = tape.kinds[i] as TapeOp;
    let a: i32 = tape.data1[i];
    let b: i32 = tape.data2[i];
    let c: i32 = tape.data3[i];
    match (op) {
      Const => { tBuf[i] = tape.vals[i]; },
      Var => { tBuf[i] = (a >= 0 && a < numVars) ? varVals[a] : 0.0; },
      Add => { tBuf[i] = tBuf[a] + tBuf[b]; },
      Sub => { tBuf[i] = tBuf[a] - tBuf[b]; },
      Mul => { tBuf[i] = tBuf[a] * tBuf[b]; },
      Div => { tBuf[i] = tBuf[a] / tBuf[b]; },
      Pow => { tBuf[i] = powF64(tBuf[a], tBuf[b]); },
      Neg => { tBuf[i] = -tBuf[a]; },
      Sin => { tBuf[i] = sinF64(tBuf[a]); },
      Cos => { tBuf[i] = cosF64(tBuf[a]); },
      Tan => { tBuf[i] = tanF64(tBuf[a]); },
      Exp => { tBuf[i] = expF64(tBuf[a]); },
      Log => { tBuf[i] = logF64(tBuf[a]); },
      Sqrt => { tBuf[i] = sqrtF64(tBuf[a]); },
      VecVar => {
        for (let k: i32 = 0; k < b; k += 1) {
          let vid: i32 = a + k;
          tBuf[i + k] = (vid >= 0 && vid < numVars) ? varVals[vid] : 0.0;
        }
      },
      VecConst => {
        for (let k: i32 = 0; k < b; k += 1) tBuf[i + k] = tape.vals[i + k];
      },
      VecAdd => {
        for (let k: i32 = 0; k < b; k += 1) tBuf[i + k] = tBuf[a + k] + tBuf[c + k];
      },
      VecSub => {
        for (let k: i32 = 0; k < b; k += 1) tBuf[i + k] = tBuf[a + k] - tBuf[c + k];
      },
      VecMul => {
        for (let k: i32 = 0; k < b; k += 1) tBuf[i + k] = tBuf[a + k] * tBuf[c + k];
      },
      VecNeg => {
        for (let k: i32 = 0; k < b; k += 1) tBuf[i + k] = -tBuf[a + k];
      },
      VecSubscript => { tBuf[i] = tBuf[a + c]; },
      Nop => {},
      _ => {}
    }
  }
  return len > 0 ? tBuf[len - 1] : 0.0;
}

@no_gc
export fn adTapeEvalReverse(
  tape: ptr<AdTape>,
  tBuf: ptr<f64>,
  dtBuf: ptr<f64>,
  outputIdx: i32,
  outGrads: ptr<f64>,
  numVars: i32
): void {
  let len: i32 = tape.length;
  if (outputIdx < 0 || outputIdx >= len) return;
  for (let i: i32 = 0; i < len; i += 1) dtBuf[i] = 0.0;
  for (let j: i32 = 0; j < numVars; j += 1) outGrads[j] = 0.0;
  dtBuf[outputIdx] = 1.0;

  let i: i32 = len - 1;
  while (i >= 0) {
    let dti: f64 = dtBuf[i];
    if (dti != 0.0) {
      let op: TapeOp = tape.kinds[i] as TapeOp;
      let a: i32 = tape.data1[i];
      let b: i32 = tape.data2[i];
      let c: i32 = tape.data3[i];
      match (op) {
        Var => {
          if (a >= 0 && a < numVars) outGrads[a] = outGrads[a] + dti;
        },
        Add => {
          dtBuf[a] = dtBuf[a] + dti;
          dtBuf[b] = dtBuf[b] + dti;
        },
        Sub => {
          dtBuf[a] = dtBuf[a] + dti;
          dtBuf[b] = dtBuf[b] - dti;
        },
        Mul => {
          dtBuf[a] = dtBuf[a] + dti * tBuf[b];
          dtBuf[b] = dtBuf[b] + dti * tBuf[a];
        },
        Div => {
          let tb: f64 = tBuf[b];
          dtBuf[a] = dtBuf[a] + dti / tb;
          dtBuf[b] = dtBuf[b] - (dti * tBuf[a]) / (tb * tb);
        },
        Pow => {
          let base: f64 = tBuf[a];
          let ex: f64 = tBuf[b];
          dtBuf[a] = dtBuf[a] + dti * ex * powF64(base, ex - 1.0);
          if (base > 0.0) {
            dtBuf[b] = dtBuf[b] + dti * tBuf[i] * logF64(base);
          }
        },
        Neg => {
          dtBuf[a] = dtBuf[a] - dti;
        },
        Sin => {
          dtBuf[a] = dtBuf[a] + dti * cosF64(tBuf[a]);
        },
        Cos => {
          dtBuf[a] = dtBuf[a] - dti * sinF64(tBuf[a]);
        },
        Tan => {
          let ti: f64 = tBuf[i];
          dtBuf[a] = dtBuf[a] + dti * (1.0 + ti * ti);
        },
        Exp => {
          dtBuf[a] = dtBuf[a] + dti * tBuf[i];
        },
        Log => {
          dtBuf[a] = dtBuf[a] + dti / tBuf[a];
        },
        Sqrt => {
          dtBuf[a] = dtBuf[a] + dti / (2.0 * tBuf[i]);
        },
        VecVar => {
          for (let k: i32 = 0; k < b; k += 1) {
            let vid: i32 = a + k;
            if (vid >= 0 && vid < numVars) outGrads[vid] = outGrads[vid] + dtBuf[i + k];
          }
        },
        VecAdd => {
          for (let k: i32 = 0; k < b; k += 1) {
            let dk: f64 = dtBuf[i + k];
            dtBuf[a + k] = dtBuf[a + k] + dk;
            dtBuf[c + k] = dtBuf[c + k] + dk;
          }
        },
        VecSub => {
          for (let k: i32 = 0; k < b; k += 1) {
            let dk: f64 = dtBuf[i + k];
            dtBuf[a + k] = dtBuf[a + k] + dk;
            dtBuf[c + k] = dtBuf[c + k] - dk;
          }
        },
        VecMul => {
          for (let k: i32 = 0; k < b; k += 1) {
            let dk: f64 = dtBuf[i + k];
            dtBuf[a + k] = dtBuf[a + k] + dk * tBuf[c + k];
            dtBuf[c + k] = dtBuf[c + k] + dk * tBuf[a + k];
          }
        },
        VecNeg => {
          for (let k: i32 = 0; k < b; k += 1) {
            dtBuf[a + k] = dtBuf[a + k] - dtBuf[i + k];
          }
        },
        VecSubscript => {
          dtBuf[a + c] = dtBuf[a + c] + dti;
        },
        _ => {}
      }
    } else {
      let op: TapeOp = tape.kinds[i] as TapeOp;
      let a: i32 = tape.data1[i];
      let b: i32 = tape.data2[i];
      let c: i32 = tape.data3[i];
      if (op == TapeOp.VecVar) {
        for (let k: i32 = 0; k < b; k += 1) {
          let vid: i32 = a + k;
          if (vid >= 0 && vid < numVars) outGrads[vid] = outGrads[vid] + dtBuf[i + k];
        }
      } else if (op == TapeOp.VecAdd) {
        for (let k: i32 = 0; k < b; k += 1) {
          let dk: f64 = dtBuf[i + k];
          dtBuf[a + k] = dtBuf[a + k] + dk;
          dtBuf[c + k] = dtBuf[c + k] + dk;
        }
      } else if (op == TapeOp.VecSub) {
        for (let k: i32 = 0; k < b; k += 1) {
          let dk: f64 = dtBuf[i + k];
          dtBuf[a + k] = dtBuf[a + k] + dk;
          dtBuf[c + k] = dtBuf[c + k] - dk;
        }
      } else if (op == TapeOp.VecMul) {
        for (let k: i32 = 0; k < b; k += 1) {
          let dk: f64 = dtBuf[i + k];
          dtBuf[a + k] = dtBuf[a + k] + dk * tBuf[c + k];
          dtBuf[c + k] = dtBuf[c + k] + dk * tBuf[a + k];
        }
      } else if (op == TapeOp.VecNeg) {
        for (let k: i32 = 0; k < b; k += 1) {
          dtBuf[a + k] = dtBuf[a + k] - dtBuf[i + k];
        }
      }
    }
    i -= 1;
  }
}

@no_gc
export fn adTapeEvalForwardDirectional(
  tape: ptr<AdTape>,
  tBuf: ptr<f64>,
  dotTBuf: ptr<f64>,
  varTangents: ptr<f64>,
  numVars: i32
): void {
  let len: i32 = tape.length;
  for (let i: i32 = 0; i < len; i += 1) {
    let op: TapeOp = tape.kinds[i] as TapeOp;
    let a: i32 = tape.data1[i];
    let b: i32 = tape.data2[i];
    match (op) {
      Const => { dotTBuf[i] = 0.0; },
      Var => { dotTBuf[i] = (a >= 0 && a < numVars) ? varTangents[a] : 0.0; },
      Add => { dotTBuf[i] = dotTBuf[a] + dotTBuf[b]; },
      Sub => { dotTBuf[i] = dotTBuf[a] - dotTBuf[b]; },
      Mul => { dotTBuf[i] = dotTBuf[a] * tBuf[b] + tBuf[a] * dotTBuf[b]; },
      Div => {
        let tb: f64 = tBuf[b];
        dotTBuf[i] = (dotTBuf[a] * tb - tBuf[a] * dotTBuf[b]) / (tb * tb);
      },
      Pow => {
        let ta: f64 = tBuf[a];
        let tb: f64 = tBuf[b];
        let ti: f64 = tBuf[i];
        let termB: f64 = dotTBuf[b] != 0.0 && ta > 0.0 ? dotTBuf[b] * logF64(ta) : 0.0;
        let termA: f64 = ta != 0.0 ? tb * dotTBuf[a] / ta : 0.0;
        dotTBuf[i] = ti * (termB + termA);
      },
      Neg => { dotTBuf[i] = -dotTBuf[a]; },
      Sin => { dotTBuf[i] = dotTBuf[a] * cosF64(tBuf[a]); },
      Cos => { dotTBuf[i] = -dotTBuf[a] * sinF64(tBuf[a]); },
      Tan => { dotTBuf[i] = dotTBuf[a] * (1.0 + tBuf[i] * tBuf[i]); },
      Exp => { dotTBuf[i] = dotTBuf[a] * tBuf[i]; },
      Log => { dotTBuf[i] = dotTBuf[a] / tBuf[a]; },
      Sqrt => { dotTBuf[i] = dotTBuf[a] / (2.0 * tBuf[i]); },
      _ => { dotTBuf[i] = 0.0; }
    }
  }
}

@no_gc
export fn adTapeEvalReverseDirectional(
  tape: ptr<AdTape>,
  tBuf: ptr<f64>,
  dotTBuf: ptr<f64>,
  dtBuf: ptr<f64>,
  dotDtBuf: ptr<f64>,
  outputIdx: i32,
  outHvp: ptr<f64>,
  numVars: i32
): void {
  let len: i32 = tape.length;
  if (outputIdx < 0 || outputIdx >= len) return;
  for (let i: i32 = 0; i < len; i += 1) {
    dtBuf[i] = 0.0;
    dotDtBuf[i] = 0.0;
  }
  for (let j: i32 = 0; j < numVars; j += 1) outHvp[j] = 0.0;
  dtBuf[outputIdx] = 1.0;

  let i: i32 = len - 1;
  while (i >= 0) {
    let dti: f64 = dtBuf[i];
    let ddti: f64 = dotDtBuf[i];
    if (dti != 0.0 || ddti != 0.0) {
      let op: TapeOp = tape.kinds[i] as TapeOp;
      let a: i32 = tape.data1[i];
      let b: i32 = tape.data2[i];
      match (op) {
        Var => {
          if (a >= 0 && a < numVars) outHvp[a] = outHvp[a] + ddti;
        },
        Add => {
          dtBuf[a] = dtBuf[a] + dti;
          dtBuf[b] = dtBuf[b] + dti;
          dotDtBuf[a] = dotDtBuf[a] + ddti;
          dotDtBuf[b] = dotDtBuf[b] + ddti;
        },
        Sub => {
          dtBuf[a] = dtBuf[a] + dti;
          dtBuf[b] = dtBuf[b] - dti;
          dotDtBuf[a] = dotDtBuf[a] + ddti;
          dotDtBuf[b] = dotDtBuf[b] - ddti;
        },
        Mul => {
          dtBuf[a] = dtBuf[a] + dti * tBuf[b];
          dtBuf[b] = dtBuf[b] + dti * tBuf[a];
          dotDtBuf[a] = dotDtBuf[a] + ddti * tBuf[b] + dti * dotTBuf[b];
          dotDtBuf[b] = dotDtBuf[b] + ddti * tBuf[a] + dti * dotTBuf[a];
        },
        Div => {
          let ta: f64 = tBuf[a];
          let tb: f64 = tBuf[b];
          let tb2: f64 = tb * tb;
          let tb3: f64 = tb2 * tb;
          dtBuf[a] = dtBuf[a] + dti / tb;
          dtBuf[b] = dtBuf[b] - (dti * ta) / tb2;
          dotDtBuf[a] = dotDtBuf[a] + ddti / tb - (dti * dotTBuf[b]) / tb2;
          dotDtBuf[b] = dotDtBuf[b] - ((ddti * ta + dti * dotTBuf[a]) / tb2 - (2.0 * ta * dti * dotTBuf[b]) / tb3);
        },
        Pow => {
          let ta: f64 = tBuf[a];
          let tb: f64 = tBuf[b];
          let ti: f64 = tBuf[i];
          let dta: f64 = dotTBuf[a];
          let dtb: f64 = dotTBuf[b];
          let dtiDot: f64 = dotTBuf[i];
          dtBuf[a] = dtBuf[a] + dti * tb * powF64(ta, tb - 1.0);
          dotDtBuf[a] = dotDtBuf[a] + ddti * tb * ti / ta +
            dti * (dtb * ti / ta + tb * dtiDot / ta - tb * ti * dta / (ta * ta));
          if (ta > 0.0) {
            let lta: f64 = logF64(ta);
            dtBuf[b] = dtBuf[b] + dti * ti * lta;
            dotDtBuf[b] = dotDtBuf[b] + ddti * ti * lta + dti * (dtiDot * lta + ti * dta / ta);
          }
        },
        Neg => {
          dtBuf[a] = dtBuf[a] - dti;
          dotDtBuf[a] = dotDtBuf[a] - ddti;
        },
        Sin => {
          let ca: f64 = cosF64(tBuf[a]);
          let sa: f64 = sinF64(tBuf[a]);
          dtBuf[a] = dtBuf[a] + dti * ca;
          dotDtBuf[a] = dotDtBuf[a] + ddti * ca - dti * dotTBuf[a] * sa;
        },
        Cos => {
          let ca: f64 = cosF64(tBuf[a]);
          let sa: f64 = sinF64(tBuf[a]);
          dtBuf[a] = dtBuf[a] - dti * sa;
          dotDtBuf[a] = dotDtBuf[a] - (ddti * sa + dti * dotTBuf[a] * ca);
        },
        Tan => {
          let ti: f64 = tBuf[i];
          let sec2: f64 = 1.0 + ti * ti;
          dtBuf[a] = dtBuf[a] + dti * sec2;
          dotDtBuf[a] = dotDtBuf[a] + ddti * sec2 + dti * 2.0 * ti * dotTBuf[i];
        },
        Exp => {
          let ti: f64 = tBuf[i];
          dtBuf[a] = dtBuf[a] + dti * ti;
          dotDtBuf[a] = dotDtBuf[a] + ddti * ti + dti * dotTBuf[i];
        },
        Log => {
          let ta: f64 = tBuf[a];
          dtBuf[a] = dtBuf[a] + dti / ta;
          dotDtBuf[a] = dotDtBuf[a] + ddti / ta - (dti * dotTBuf[a]) / (ta * ta);
        },
        Sqrt => {
          let ti: f64 = tBuf[i];
          dtBuf[a] = dtBuf[a] + dti / (2.0 * ti);
          dotDtBuf[a] = dotDtBuf[a] + ddti / (2.0 * ti) - (dti * dotTBuf[i]) / (2.0 * ti * ti);
        },
        _ => {}
      }
    }
    i -= 1;
  }
}

export struct SparseCcsMatrix {
  nRows: i32;
  nCols: i32;
  nnz: i32;
  colPtr: ptr<i32>;
  rowIdx: ptr<i32>;
  values: ptr<f64>;
}

export struct HessianColoring {
  n: i32;
  numColors: i32;
  nnz: i32;
  colorOf: ptr<i32>;
  colPtr: ptr<i32>;
  rowIdx: ptr<i32>;

  export fn compute(
    n: i32,
    edgeU: ptr<i32>,
    edgeV: ptr<i32>,
    edgeCount: i32,
    pool: ptr<ScratchPool>
  ): ptr<HessianColoring> {
    let hc: ptr<HessianColoring> = stdAlloc(sizeof(HessianColoring) as i32) as ptr<HessianColoring>;
    hc.n = n;
    hc.numColors = 0;
    hc.nnz = 0;
    hc.colorOf = stdAlloc((n > 0 ? n : 1) * 4) as ptr<i32>;
    hc.colPtr = stdAlloc((n + 1) * 4) as ptr<i32>;
    if (n <= 0) {
      hc.colPtr[0] = 0;
      hc.rowIdx = stdAlloc(4) as ptr<i32>;
      return hc;
    }

    let ownPool: bool = (pool as usize) == 0;
    let p: ptr<ScratchPool> = ownPool ? scratchPoolNew(4096) : pool;

    with (scratchScope(p)) {
      // Count upper-bound entries per vertex (diagonal + symmetric edges)
      let degRaw: ptr<i32> = p.allocI32(n);
      for (let i: i32 = 0; i < n; i += 1) degRaw[i] = 1;
      for (let e: i32 = 0; e < edgeCount; e += 1) {
        let u: i32 = edgeU[e];
        let v: i32 = edgeV[e];
        if (u >= 0 && u < n && v >= 0 && v < n && u != v) {
          degRaw[u] = degRaw[u] + 1;
          degRaw[v] = degRaw[v] + 1;
        }
      }

      let rawOff: ptr<i32> = p.allocI32(n + 1);
      rawOff[0] = 0;
      for (let i: i32 = 0; i < n; i += 1) {
        rawOff[i + 1] = rawOff[i] + degRaw[i];
      }
      let totalRaw: i32 = rawOff[n];
      let rawAdj: ptr<i32> = p.allocI32(totalRaw);
      let cursor: ptr<i32> = p.allocI32(n);
      for (let i: i32 = 0; i < n; i += 1) {
        cursor[i] = rawOff[i];
        rawAdj[cursor[i]] = i; // always include diagonal
        cursor[i] = cursor[i] + 1;
      }
      for (let e: i32 = 0; e < edgeCount; e += 1) {
        let u: i32 = edgeU[e];
        let v: i32 = edgeV[e];
        if (u >= 0 && u < n && v >= 0 && v < n && u != v) {
          rawAdj[cursor[u]] = v;
          cursor[u] = cursor[u] + 1;
          rawAdj[cursor[v]] = u;
          cursor[v] = cursor[v] + 1;
        }
      }

      // Sort & deduplicate each vertex's adjacency list into temporary CSR/CSC
      let tmpRowIdx: ptr<i32> = p.allocI32(totalRaw);
      let nnz: i32 = 0;
      for (let v: i32 = 0; v < n; v += 1) {
        hc.colPtr[v] = nnz;
        let s: i32 = rawOff[v];
        let e: i32 = rawOff[v + 1];
        // Insertion sort small neighbor list [s..e)
        for (let a: i32 = s + 1; a < e; a += 1) {
          let key: i32 = rawAdj[a];
          let b: i32 = a - 1;
          while (b >= s && rawAdj[b] > key) {
            rawAdj[b + 1] = rawAdj[b];
            b -= 1;
          }
          rawAdj[b + 1] = key;
        }
        let prev: i32 = -1;
        for (let a: i32 = s; a < e; a += 1) {
          let val: i32 = rawAdj[a];
          if (val != prev) {
            tmpRowIdx[nnz] = val;
            nnz += 1;
            prev = val;
          }
        }
      }
      hc.colPtr[n] = nnz;
      hc.nnz = nnz;
      hc.rowIdx = stdAlloc((nnz > 0 ? nnz : 1) * 4) as ptr<i32>;
      for (let k: i32 = 0; k < nnz; k += 1) hc.rowIdx[k] = tmpRowIdx[k];

      // Order vertices by descending degree (Largest-First heuristic)
      let orderArr: ptr<i32> = p.allocI32(n);
      for (let i: i32 = 0; i < n; i += 1) orderArr[i] = i;
      for (let i: i32 = 1; i < n; i += 1) {
        let v: i32 = orderArr[i];
        let degV: i32 = hc.colPtr[v + 1] - hc.colPtr[v];
        let j: i32 = i - 1;
        while (j >= 0) {
          let u: i32 = orderArr[j];
          let degU: i32 = hc.colPtr[u + 1] - hc.colPtr[u];
          if (degU >= degV) break;
          orderArr[j + 1] = u;
          j -= 1;
        }
        orderArr[j + 1] = v;
      }

      let forbidden: ptr<i32> = p.allocI32(n);
      for (let i: i32 = 0; i < n; i += 1) {
        hc.colorOf[i] = -1;
        forbidden[i] = -1;
      }

      let numColors: i32 = 0;
      for (let idx: i32 = 0; idx < n; idx += 1) {
        let v: i32 = orderArr[idx];
        let vs: i32 = hc.colPtr[v];
        let ve: i32 = hc.colPtr[v + 1];
        for (let k1: i32 = vs; k1 < ve; k1 += 1) {
          let u: i32 = hc.rowIdx[k1];
          if (u != v && hc.colorOf[u] >= 0) forbidden[hc.colorOf[u]] = v;
          let us: i32 = hc.colPtr[u];
          let ue: i32 = hc.colPtr[u + 1];
          for (let k2: i32 = us; k2 < ue; k2 += 1) {
            let w: i32 = hc.rowIdx[k2];
            if (w != v && hc.colorOf[w] >= 0) forbidden[hc.colorOf[w]] = v;
          }
        }
        let c: i32 = 0;
        while (c < n && forbidden[c] == v) c += 1;
        hc.colorOf[v] = c;
        if (c + 1 > numColors) numColors = c + 1;
      }
      hc.numColors = numColors;
    }

    if (ownPool) p.dispose();
    return hc;
  }

  export fn colorCount(self: ptr<HessianColoring>): i32 {
    return self.numColors;
  }

  export fn getColor(self: ptr<HessianColoring>, v: i32): i32 {
    if (v < 0 || v >= self.n) return -1;
    return self.colorOf[v];
  }

  // Decompresses `compressedCols[c * n + i]` into symmetrized CCS `outValues[0..nnz-1]`.
  export fn decompressIntoCcs(self: ptr<HessianColoring>, compressedCols: ptr<f64>, outValues: ptr<f64>): void {
    hessianDecompressCcs(self, compressedCols, outValues);
  }

  // Exact sparse Hessian recovery in `numColors` forward-over-reverse AD sweeps.
  export fn evalSparseHessianAd(
    self: ptr<HessianColoring>,
    tape: ptr<AdTape>,
    outputIdx: i32,
    x: ptr<f64>,
    numVars: i32,
    outCcsValues: ptr<f64>,
    pool: ptr<ScratchPool>
  ): i32 {
    let n: i32 = self.n;
    let tapeLen: i32 = tape.length;
    if (n <= 0 || tapeLen <= 0 || outputIdx < 0 || outputIdx >= tapeLen) return 0;

    let ownPool: bool = (pool as usize) == 0;
    let p: ptr<ScratchPool> = ownPool ? scratchPoolNew(8192) : pool;
    let numColors: i32 = self.numColors;

    with (scratchScope(p)) {
      let tBuf: ptr<f64> = p.allocF64(tapeLen);
      let dotTBuf: ptr<f64> = p.allocF64(tapeLen);
      let dtBuf: ptr<f64> = p.allocF64(tapeLen);
      let dotDtBuf: ptr<f64> = p.allocF64(tapeLen);
      let tangents: ptr<f64> = p.allocF64(numVars > n ? numVars : n);
      let hvpOut: ptr<f64> = p.allocF64(numVars > n ? numVars : n);
      let compressed: ptr<f64> = p.allocF64(numColors * n);

      tape.evalForward(x, numVars, tBuf);

      for (let c: i32 = 0; c < numColors; c += 1) {
        for (let j: i32 = 0; j < numVars; j += 1) tangents[j] = 0.0;
        for (let j: i32 = 0; j < n; j += 1) {
          if (self.colorOf[j] == c) tangents[j] = 1.0;
        }
        tape.evalForwardDirectional(tBuf, dotTBuf, tangents, numVars);
        tape.evalReverseDirectional(tBuf, dotTBuf, dtBuf, dotDtBuf, outputIdx, hvpOut, numVars);
        for (let i: i32 = 0; i < n; i += 1) {
          compressed[c * n + i] = hvpOut[i];
        }
      }
      self.decompressIntoCcs(compressed, outCcsValues);
    }

    if (ownPool) p.dispose();
    return numColors;
  }

  // Central-difference compressed sparse Hessian recovery in `2 * numColors` gradient evaluations.
  export fn evalSparseHessianFd(
    self: ptr<HessianColoring>,
    tape: ptr<AdTape>,
    outputIdx: i32,
    x: ptr<f64>,
    numVars: i32,
    eps: f64,
    outCcsValues: ptr<f64>,
    pool: ptr<ScratchPool>
  ): i32 {
    let n: i32 = self.n;
    let tapeLen: i32 = tape.length;
    if (n <= 0 || tapeLen <= 0 || outputIdx < 0 || outputIdx >= tapeLen) return 0;

    let ownPool: bool = (pool as usize) == 0;
    let p: ptr<ScratchPool> = ownPool ? scratchPoolNew(8192) : pool;
    let numColors: i32 = self.numColors;
    let inv2Eps: f64 = 0.5 / eps;

    with (scratchScope(p)) {
      let tBuf: ptr<f64> = p.allocF64(tapeLen);
      let dtBuf: ptr<f64> = p.allocF64(tapeLen);
      let xPert: ptr<f64> = p.allocF64(numVars > n ? numVars : n);
      let gPlus: ptr<f64> = p.allocF64(numVars > n ? numVars : n);
      let gMinus: ptr<f64> = p.allocF64(numVars > n ? numVars : n);
      let compressed: ptr<f64> = p.allocF64(numColors * n);

      for (let c: i32 = 0; c < numColors; c += 1) {
        for (let j: i32 = 0; j < numVars; j += 1) {
          xPert[j] = (j < n && self.colorOf[j] == c) ? (x[j] + eps) : x[j];
        }
        tape.evalForward(xPert, numVars, tBuf);
        tape.evalReverse(tBuf, dtBuf, outputIdx, gPlus, numVars);

        for (let j: i32 = 0; j < numVars; j += 1) {
          xPert[j] = (j < n && self.colorOf[j] == c) ? (x[j] - eps) : x[j];
        }
        tape.evalForward(xPert, numVars, tBuf);
        tape.evalReverse(tBuf, dtBuf, outputIdx, gMinus, numVars);

        for (let i: i32 = 0; i < n; i += 1) {
          compressed[c * n + i] = (gPlus[i] - gMinus[i]) * inv2Eps;
        }
      }
      self.decompressIntoCcs(compressed, outCcsValues);
    }

    if (ownPool) p.dispose();
    return 2 * numColors;
  }
}

@no_gc
export fn hessianDecompressCcs(hc: ptr<HessianColoring>, compressedCols: ptr<f64>, outValues: ptr<f64>): void {
  let n: i32 = hc.n;
  for (let j: i32 = 0; j < n; j += 1) {
    let cj: i32 = hc.colorOf[j];
    let s: i32 = hc.colPtr[j];
    let e: i32 = hc.colPtr[j + 1];
    for (let p: i32 = s; p < e; p += 1) {
      let i: i32 = hc.rowIdx[p];
      let ci: i32 = hc.colorOf[i];
      let hij: f64 = compressedCols[cj * n + i];
      let hji: f64 = compressedCols[ci * n + j];
      outValues[p] = 0.5 * (hij + hji);
    }
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness & performance benchmark suite for SSA + register allocation + optimizer passes.
// Compiles cleanly on x86_64 ELF64 (SSA & --no-ssa), WASM32, and C99 (-O3).

import { alloc, arenaInit } from "../stage0/arena";

// 1. Integer hot loop + high register pressure (10 live i64 accumulators)
function benchInt(iters: i32): i64 {
  let r0: i64 = 17;
  let r1: i64 = 31;
  let r2: i64 = 53;
  let r3: i64 = 79;
  let r4: i64 = 101;
  let r5: i64 = 131;
  let r6: i64 = 163;
  let r7: i64 = 197;
  let r8: i64 = 223;
  let r9: i64 = 251;
  let i: i32 = 0;
  while (i < iters) {
    let step: i64 = i as i64;
    r0 = (r0 + r1 + 3) & 0x3fffffff;
    r1 = (r1 ^ r2) + (step & 255);
    r2 = (r2 * 5 + r3) & 0x3fffffff;
    r3 = (r3 + r4 - (r0 >> 3)) & 0x3fffffff;
    r4 = (r4 ^ (r5 + 11)) & 0x3fffffff;
    r5 = (r5 + r6 + 7) & 0x3fffffff;
    r6 = (r6 * 3 + r7) & 0x3fffffff;
    r7 = (r7 + r8 - (r4 >> 2)) & 0x3fffffff;
    r8 = (r8 ^ r9) + 13;
    r9 = (r9 + r0 + (step & 63)) & 0x3fffffff;
    i += 1;
  }
  return (r0 + r1 + r2 + r3 + r4 + r5 + r6 + r7 + r8 + r9) & 0x3fffffff;
}

// 2. f64 AXPY & dot-product (XMM regalloc, FMA/E-graph, LICM, SSE2 vectorization)
function benchF64Vec(n: i32, reps: i32): i64 {
  let a: ptr<f64> = alloc(n * 8) as ptr<f64>;
  let b: ptr<f64> = alloc(n * 8) as ptr<f64>;
  let c: ptr<f64> = alloc(n * 8) as ptr<f64>;

  for (let i: i32 = 0; i < n; i += 1) {
    a[i] = ((i & 15) as f64) * 0.25 + 0.5;
    b[i] = ((i & 7) as f64) * 0.125 + 1.0;
    c[i] = 0.0;
  }

  let total: f64 = 0.0;
  let mask: i32 = n - 1;
  for (let r: i32 = 0; r < reps; r += 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      c[i] = a[i] * 1.5 + b[i];
    }
    let dot: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      dot = dot + a[i] * b[i];
    }
    total = total + dot;

    // Data-dependent dyadic update prevents hoisting across reps without FP drift
    let idx: i32 = r & mask;
    let cv: i32 = c[idx] as i32;
    a[idx] = ((cv & 7) as f64) * 0.25 + 0.5;
    b[idx] = (((cv + r) & 7) as f64) * 0.125 + 1.0;
  }

  let tail: i64 = (c[n - 1] * 8.0) as i64;
  return ((total * 32.0) as i64) + tail;
}

// 3. Call-heavy recursion (leaf/non-leaf prologues & multi-arg ABI passing)
function fib(n: i32): i32 {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}

function tak(x: i32, y: i32, z: i32): i32 {
  if (y >= x) return z;
  return tak(tak(x - 1, y, z), tak(y - 1, z, x), tak(z - 1, x, y));
}

function benchCalls(fibN: i32, takReps: i32): i64 {
  let f: i64 = fib(fibN) as i64;
  let tSum: i64 = 0;
  for (let r: i32 = 0; r < takReps; r += 1) {
    tSum = tSum + (tak(18, 12, 6 + (r & 1)) as i64);
  }
  return f + tSum;
}

// 4. Algebraic / GVN / LICM stencil (repeated invariant subexpressions & redundant loads)
function benchStencil(n: i32, reps: i32): i64 {
  let bufA: ptr<f64> = alloc(n * 8) as ptr<f64>;
  let bufB: ptr<f64> = alloc(n * 8) as ptr<f64>;

  for (let i: i32 = 0; i < n; i += 1) {
    let v: f64 = ((i & 31) as f64) * 0.5 + 1.0;
    bufA[i] = v;
    bufB[i] = v;
  }

  let k1: f64 = 1.5;
  let k2: f64 = 1.0;
  let k3: f64 = 4.0;
  let acc: f64 = 0.0;

  for (let r: i32 = 0; r < reps; r += 1) {
    let src: ptr<f64> = bufA if (r & 1) == 0 else bufB;
    let dst: ptr<f64> = bufB if (r & 1) == 0 else bufA;
    for (let i: i32 = 1; i < n - 1; i += 1) {
      // Loop-invariant expressions (LICM) + algebraic identities (c0 == 1.0, c1 - c1 == 0.0)
      let c0: f64 = (k1 * 0.5 + k2 * 0.25) * 1.0 + 0.0;
      let c1: f64 = (k1 * 0.5 + k2 * 0.25) * 0.5;
      let c2: f64 = k3 * 0.125 + (k1 * 0.5 + k2 * 0.25) * 0.25;

      // Redundant neighbor loads & duplicate subexpressions (GVN)
      let left: f64 = src[i - 1];
      let center: f64 = src[i];
      let right: f64 = src[i + 1];
      let s1: f64 = (left + right) * 0.25 + center * 0.5;
      let s2: f64 = (src[i - 1] + src[i + 1]) * 0.25 + src[i] * 0.5;
      let nextVal: f64 = (s1 + s2) * 0.5 * c0 + (c1 - c1) + center * 0.0;
      dst[i] = nextVal + c2 - c2;
    }
    acc = acc + dst[n / 2] + dst[1] + dst[n - 2];
  }

  // Quantize to integer micro-units for deterministic cross-target check
  return (acc * 1024.0) as i64;
}

export function main(): i32 {
  arenaInit(32);

  let cInt: i64 = benchInt(6000000);
  if (cInt != 495331837) return 1;

  let cVec: i64 = benchF64Vec(2048, 3000);
  if (cVec != 525027509) return 2;

  let cCall: i64 = benchCalls(33, 50);
  if (cCall != 3524953) return 3;

  let cSten: i64 = benchStencil(1024, 2500);
  if (cSten != 67120640) return 4;

  return 42;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end Phase 3 verification:
//   - M3.1: Single-source @kernel(16, 16) synthesized host CPU launcher `<name>__launch_cpu`
//   - M3.2: @autodiff `foo__value_and_grad`, `@custom_vjp(bwd)` analytical backward hook, `@checkpoint`
//   - M3.3: Portable TileF32 (tileLoad2D, tileMmaF32, tileStore2D, tiledGemmViaTileF32) vs simdGemmF32
//   - M3.4: @fuse algebraic fusion + @autotune + AutotuneCache lookup/record/select

import { alloc } from "../stage0/arena";
import { simdGemmF32 } from "../std/math/simd";
import {
  tiledGemmViaTileF32,
  TileF32,
  tileLoad2DF32,
  tileMmaF32,
  tileNewF32,
  tileReduceRowMaxF32,
  tileReduceRowSumF32,
  tileStore2DF32,
} from "../std/gpu/tile";
import {
  AutotuneCache,
  autotuneCacheNew,
  autotuneLookup,
  autotuneRecord,
  autotuneSelectTile,
} from "../std/gpu/autotune";

function absDiffF32(a: f32, b: f32): f32 {
  let d: f32 = a - b;
  return -d if d < (0.0f32) else d;
}

function absDiffF64(a: f64, b: f64): f64 {
  let d: f64 = a - b;
  return -d if d < 0.0 else d;
}

// M3.1: Single-source @kernel(16, 16) — compiled to both GPU and host CPU launcher
@kernel(16, 16)
export function bump_grid(out: ptr<i32>): void {
  out[0] = out[0] + 1;
}

// M3.2: @autodiff + @checkpoint -> synthesizes quadLoss__jvp, quadLoss__vjp, quadLoss__value_and_grad
@autodiff
@checkpoint
function quadLoss(x: f64, y: f64): f64 {
  return x * x + 3.0 * x * y + 2.0 * y * y;
}

// M3.2: @custom_vjp analytical backward wrapper
function customSquareBwd(x: f64, outGrad: ptr<f64>): f64 {
  outGrad[0] = 2.0 * x;
  return x * x;
}

@custom_vjp(customSquareBwd)
function customSquare(x: f64): f64 {
  return x * x;
}

// M3.4: @fuse + @autotune annotated ML kernel
@fuse
@autotune(tile in [16, 32])
function fusedAffine(x: f32, w: f32, b: f32): f32 {
  return (x * 1.0f32 + 0.0f32) * w + b + 0.0f32;
}

export function main(): i32 {
  // 1. M3.1: Call synthesized bump_grid__launch_cpu(gridX=3, gridY=4, out) -> 12 iterations
  let counter: ptr<i32> = alloc(4) as ptr<i32>;
  counter[0] = 0;
  bump_grid__launch_cpu(3, 4, counter);
  if (counter[0] != 12) return 1;

  // 2. M3.2: quadLoss__value_and_grad at (x=2, y=5):
  //    val = 4 + 30 + 50 = 84; d/dx = 2x + 3y = 19; d/dy = 3x + 4y = 26
  let gradQ: ptr<f64> = alloc(16) as ptr<f64>;
  let valQ: f64 = quadLoss__value_and_grad(2.0, 5.0, gradQ);
  if (absDiffF64(valQ, 84.0) > 1.0e-10) return 2;
  if (absDiffF64(gradQ[0], 19.0) > 1.0e-10) return 3;
  if (absDiffF64(gradQ[1], 26.0) > 1.0e-10) return 4;

  // 3. M3.2: @custom_vjp(customSquareBwd) -> customSquare__vjp & customSquare__value_and_grad
  let gradS: ptr<f64> = alloc(8) as ptr<f64>;
  let valS: f64 = customSquare__value_and_grad(7.0, gradS);
  if (absDiffF64(valS, 49.0) > 1.0e-10 || absDiffF64(gradS[0], 14.0) > 1.0e-10) return 5;

  // 4. M3.3: TileF32 MMA & tiledGemmViaTileF32 parity vs simdGemmF32
  let m: i32 = 6;
  let k: i32 = 5;
  let n: i32 = 7;
  let a: ptr<f32> = alloc(m * k * 4) as ptr<f32>;
  let b: ptr<f32> = alloc(k * n * 4) as ptr<f32>;
  let cRef: ptr<f32> = alloc(m * n * 4) as ptr<f32>;
  let cTile: ptr<f32> = alloc(m * n * 4) as ptr<f32>;
  for (let i: i32 = 0; i < m * k; i += 1) a[i] = ((i % 7) - 3) as f32 * 0.5f32;
  for (let i: i32 = 0; i < k * n; i += 1) b[i] = ((i % 5) - 2) as f32 * 0.25f32;
  simdGemmF32(a, b, cRef, m, n, k);
  tiledGemmViaTileF32(a, b, cTile, m, n, k, 4, 4, 4);
  for (let i: i32 = 0; i < m * n; i += 1) {
    if (absDiffF32(cRef[i], cTile[i]) > (1.0e-4f32)) return 6;
  }

  let t: TileF32 = tileNewF32(2, 3);
  tileLoad2DF32(t, a, m, k, 0, 0);
  let rowMax: ptr<f32> = alloc(8) as ptr<f32>;
  let rowSum: ptr<f32> = alloc(8) as ptr<f32>;
  tileReduceRowMaxF32(t, rowMax);
  tileReduceRowSumF32(t, rowSum);
  if (rowMax[0] < (-1.5f32) || rowSum[0] > 10.0f32) return 7;
  let tmpOut: ptr<f32> = alloc(24) as ptr<f32>;
  tileStore2DF32(t, tmpOut, 2, 3, 0, 0);
  if (absDiffF32(tmpOut[0], a[0]) > (1.0e-6f32)) return 8;

  // 5. M3.4: @fuse affine + AutotuneCache
  if (absDiffF32(fusedAffine(3.0f32, 4.0f32, 5.0f32), 17.0f32) > (1.0e-5f32)) return 9;
  let cache: AutotuneCache = autotuneCacheNew(16);
  let t1: i32 = autotuneSelectTile(cache, 1, 128, 128, 128);
  if (t1 != 32) return 10;
  autotuneRecord(cache, 1, 128, 128, 128, 64, 1000i64);
  if (autotuneLookup(cache, 1, 128, 128, 128) != 32) return 11; // kept better cost=0 entry
  let t2: i32 = autotuneSelectTile(cache, 2, 512, 512, 512);
  if (t2 != 64) return 12;

  return 0;
}

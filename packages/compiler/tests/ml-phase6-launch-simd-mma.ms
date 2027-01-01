// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 Integration Test (M6.1-M6.3):
//   - Single-source `launch myKernel[gx, gy](...args);` syntax lowered to outlined CPU launcher
//   - Hardware matrix-core `mma_f32(a, b, acc)` intrinsic & `tileMmaIntrinsicF32`
//   - Fat-binary target constants & `DeviceStream` workgroup dispatch stats

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { deviceCpu } from "../std/gpu/device";
import {
  DeviceStream,
  streamDispatchStats,
  streamNew,
  streamRecordDispatch,
  streamSync,
  TARGET_AMDGPU,
  TARGET_INTEL_XE,
  TARGET_SPIRV,
  TARGET_WASM,
  TARGET_WGSL,
} from "../std/gpu/stream";
import {
  TileF32,
  tileMmaIntrinsicF32,
  tileNewF32,
} from "../std/gpu/tile";

function absF32(x: f32): f32 {
  return -x if x < (0.0f32) else x;
}

@kernel(16, 16)
export function accum_grid(buf: ptr<f32>, val: f32): void {
  buf[0] = buf[0] + val;
}

function testLaunchSyntax(): i32 {
  let buf: ptr<f32> = stdAlloc(16) as ptr<f32>;
  buf[0] = 0.0f32;
  launch accum_grid[4, 2](buf, 1.5f32);
  // 4 * 2 = 8 invocations * 1.5 = 12.0
  if (absF32(buf[0] - 12.0f32) > 1.0e-5f32) return 101;
  launch accum_grid[3](buf, 2.0f32);
  // + 3 * 1 * 2.0 = 18.0
  if (absF32(buf[0] - 18.0f32) > 1.0e-5f32) return 102;
  return 0;
}

function testMmaIntrinsic(): i32 {
  let r: f32 = mma_f32(3.0f32, 4.0f32, 2.5f32);
  if (absF32(r - 14.5f32) > 1.0e-5f32) return 201;

  let a: TileF32 = tileNewF32(2, 3);
  let b: TileF32 = tileNewF32(3, 2);
  let c: TileF32 = tileNewF32(2, 2);
  for (let i: i32 = 0; i < 6; i += 1) {
    a.data[i] = (i + 1) as f32;
    b.data[i] = (i + 1) as f32;
  }
  tileMmaIntrinsicF32(a, b, c);
  // [1 2 3; 4 5 6] @ [1 2; 3 4; 5 6] = [22 28; 49 64]
  if (absF32(c.data[0] - 22.0f32) > 1.0e-4f32) return 202;
  if (absF32(c.data[1] - 28.0f32) > 1.0e-4f32) return 203;
  if (absF32(c.data[2] - 49.0f32) > 1.0e-4f32) return 204;
  if (absF32(c.data[3] - 64.0f32) > 1.0e-4f32) return 205;
  return 0;
}

function testStreamDispatchStats(): i32 {
  if (TARGET_WASM != 0 || TARGET_WGSL != 1 || TARGET_SPIRV != 2 || TARGET_AMDGPU != 3 || TARGET_INTEL_XE != 4) {
    return 301;
  }
  let s: DeviceStream = streamNew(deviceCpu());
  streamRecordDispatch(s, 4, 2, 1);
  streamRecordDispatch(s, 2, 3, 2);
  if (streamDispatchStats(s) != 20i64) return 302;
  if (s.pendingOps != 2) return 303;
  streamSync(s);
  if (s.pendingOps != 0 || s.completedOps != 2) return 304;
  return 0;
}

export function main(): i32 {
  stdArenaInit(64);
  let r: i32 = 0;
  r = testLaunchSyntax(); if (r != 0) return r;
  r = testMmaIntrinsic(); if (r != 0) return r;
  r = testStreamDispatchStats(); if (r != 0) return r;
  return 0;
}

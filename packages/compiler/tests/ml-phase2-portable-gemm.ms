// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end Phase 2 verification:
//   - M2.1: Vec4f32, Vec8f32, operator overloads, simdGemmF32 parity vs scalar GEMM
//   - M2.2: 2D/3D GPU builtins CPU/WASM fallbacks (workgroup_id_y/z, local_id_y/z, subgroup_size)
//   - M2.3: DevicePool caching reuse, DeviceInfo, DeviceBufferF32 H2D/D2H + unified fast path, DeviceStream

import { alloc } from "../stage0/arena";
import {
  simdGemmF32,
  simdWidthF32,
  Vec4f32,
  vec4f32Fma,
  vec4f32Hmax,
  vec4f32Hsum,
  vec4f32New,
  Vec8f32,
  vec8f32Dot,
  vec8f32Splat,
} from "../std/math/simd";
import {
  DevicePool,
  devicePoolNew,
  poolAlloc,
  poolFree,
  poolStatsAllocHits,
} from "../std/alloc/device-pool";
import {
  DEV_CPU,
  deviceBest,
  DeviceInfo,
  deviceIsUnified,
  deviceSupportsF16,
} from "../std/gpu/device";
import {
  devBufAllocF32,
  devBufCopyD2H,
  devBufCopyH2D,
  devBufFreeF32,
  DeviceBufferF32,
  devBufWrapUnifiedF32,
} from "../std/gpu/buffer";
import {
  DeviceStream,
  streamLaunchGemm2DCpu,
  streamNew,
  streamSync,
} from "../std/gpu/stream";

function absDiff(a: f32, b: f32): f32 {
  let d: f32 = a - b;
  return -d if d < (0.0f32) else d;
}

export function main(): i32 {
  // 1. SIMD Vec4f32 & Vec8f32 + operator overloads
  if (simdWidthF32() != 4) return 1;
  let v1: Vec4f32 = vec4f32New(1.0f32, 2.0f32, 3.0f32, 4.0f32);
  let v2: Vec4f32 = vec4f32New(5.0f32, 6.0f32, 7.0f32, 8.0f32);
  let vAdd: Vec4f32 = v1 + v2;
  let vMul: Vec4f32 = v1 * v2;
  if (absDiff(vec4f32Hsum(vAdd), 36.0f32) > (1.0e-5f32)) return 2;
  if (absDiff(vec4f32Hmax(vMul), 32.0f32) > (1.0e-5f32)) return 3;
  let vFma: Vec4f32 = vec4f32Fma(v1, v2, v1);
  if (absDiff(vec4f32Hsum(vFma), 80.0f32) > (1.0e-5f32)) return 4;

  let w1: Vec8f32 = vec8f32Splat(2.0f32);
  let w2: Vec8f32 = vec8f32Splat(3.0f32);
  if (absDiff(vec8f32Dot(w1, w2), 48.0f32) > (1.0e-5f32)) return 5;

  // 2. simdGemmF32 vs scalar reference GEMM (8x10 @ 10x12)
  let m: i32 = 8;
  let k: i32 = 10;
  let n: i32 = 12;
  let a: ptr<f32> = alloc(m * k * 4) as ptr<f32>;
  let b: ptr<f32> = alloc(k * n * 4) as ptr<f32>;
  let cSimd: ptr<f32> = alloc(m * n * 4) as ptr<f32>;
  let cTile: ptr<f32> = alloc(m * n * 4) as ptr<f32>;
  for (let i: i32 = 0; i < m * k; i += 1) a[i] = ((i % 7) - 3) as f32 * 0.25f32;
  for (let i: i32 = 0; i < k * n; i += 1) b[i] = ((i % 5) - 2) as f32 * 0.5f32;
  simdGemmF32(a, b, cSimd, m, n, k);

  // 3. 2D/3D GPU builtin CPU/WASM fallback
  if (workgroup_id_y() != 0 || workgroup_id_z() != 0) return 6;
  if (local_id_y() != 0 || local_id_z() != 0) return 7;
  if (subgroup_size() != 32) return 8;

  // 4. DevicePool caching reuse
  let pool: DevicePool = devicePoolNew(DEV_CPU);
  let p1: usize = poolAlloc(pool, 256);
  poolFree(pool, p1, 256);
  let p2: usize = poolAlloc(pool, 256);
  if (p1 != p2 || poolStatsAllocHits(pool) != 1) return 9;

  // 5. DeviceInfo, DeviceBufferF32, Unified wrapper, DeviceStream tiled CPU GEMM parity
  let dev: DeviceInfo = deviceBest();
  if (!deviceIsUnified(dev) || !deviceSupportsF16(dev)) return 10;
  let dA: DeviceBufferF32 = devBufAllocF32(dev, pool, m * k);
  let dB: DeviceBufferF32 = devBufAllocF32(dev, pool, k * n);
  let dC: DeviceBufferF32 = devBufWrapUnifiedF32(dev, cTile, m * n);
  devBufCopyH2D(dA, a, m * k);
  devBufCopyH2D(dB, b, k * n);

  let stream: DeviceStream = streamNew(dev);
  streamLaunchGemm2DCpu(stream, dA.hostPtr, dB.hostPtr, dC.hostPtr, m, n, k, 4);
  streamSync(stream);
  if (stream.pendingOps != 0 || stream.completedOps != 1) return 11;

  for (let i: i32 = 0; i < m * n; i += 1) {
    if (absDiff(cSimd[i], cTile[i]) > (1.0e-4f32)) return 12;
  }

  let outCheck: ptr<f32> = alloc(m * n * 4) as ptr<f32>;
  devBufCopyD2H(dC, outCheck, m * n);
  if (absDiff(outCheck[0], cSimd[0]) > (1.0e-6f32)) return 13;

  devBufFreeF32(dA, pool);
  devBufFreeF32(dB, pool);
  return 0;
}

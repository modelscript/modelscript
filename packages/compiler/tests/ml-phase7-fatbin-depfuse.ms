// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7 Integration Test (M7.1-M7.3):
//   - Dependence-safe @fuse (rejects loop-carried stencil `a[i - 1]` from naive fusion)
//   - AutotuneCache disk persistence (`autotuneCacheSaveFile` / `autotuneCacheLoadFile`)
//   - Pure-.ms `MSF1` fat binary parsing (`fatBinaryParse` / `fatBinaryFindSection`)
//   - Live host device probe (`deviceProbeHost`)

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  AutotuneCache,
  autotuneCacheLoadFile,
  autotuneCacheNew,
  autotuneCacheSaveFile,
  autotuneLookup,
  autotuneRecord,
} from "../std/gpu/autotune";
import { DEV_CPU, DEV_VULKAN, DeviceInfo, deviceProbeHost } from "../std/gpu/device";
import {
  FATBIN_MAGIC,
  FatBinary,
  fatBinaryFindSection,
  fatBinaryParse,
  FatBinarySection,
  TARGET_SPIRV,
  TARGET_WASM,
  TARGET_WGSL,
} from "../std/gpu/stream";

function absF32(x: f32): f32 {
  return -x if x < (0.0f32) else x;
}

// Loop 2 reads `a[i - 1]` — MUST NOT be fused into loop 1, wait: even more critically,
// if loop 1 writes `a[i]` and loop 2 reads `a[i + 1]`, fusing breaks the result!
@fuse
function stencilForward(a: ptr<f32>, b: ptr<f32>, n: i32): f32 {
  for (let i: i32 = 0; i < n; i += 1) {
    a[i] = (i as f32) + 1.0f32;
  }
  for (let i: i32 = 0; i < n; i += 1) {
    if (i + 1 < n) b[i] = a[i] + a[i + 1];
    else b[i] = a[i];
  }
  let s: f32 = 0.0f32;
  for (let i: i32 = 0; i < n; i += 1) {
    s = s + b[i];
  }
  return s;
}

function testDepSafeFuse(): i32 {
  let n: i32 = 8;
  let a: ptr<f32> = stdAlloc(n * 4) as ptr<f32>;
  let b: ptr<f32> = stdAlloc(n * 4) as ptr<f32>;
  for (let i: i32 = 0; i < n; i += 1) {
    a[i] = 999.0f32;
    b[i] = 0.0f32;
  }
  // Expected: a = [1,2,3,4,5,6,7,8]
  // b = [3,5,7,9,11,13,15,8] -> sum = 71
  // If naively fused, `a[i+1]` would read `999.0`!
  let s: f32 = stencilForward(a, b, n);
  if (absF32(s - 71.0f32) > 1.0e-4f32) return 101;
  return 0;
}

function testAutotuneDiskIo(): i32 {
  let pathPtr: usize = "dist/tmp_ml_phase7_autotune.atn" as usize;
  let pathLen: i32 = 31;
  let c: AutotuneCache = autotuneCacheNew(8);
  autotuneRecord(c, 2, 256, 256, 256, 32, 420i64);
  autotuneRecord(c, 1, 64, 64, 64, 16, 150i64);
  if (autotuneCacheSaveFile(c, pathPtr, pathLen) != 0) return 201;
  let loaded: AutotuneCache = autotuneCacheLoadFile(pathPtr, pathLen);
  if (loaded.count != 2) return 202;
  if (autotuneLookup(loaded, 2, 256, 256, 256) != 32) return 203;
  if (autotuneLookup(loaded, 1, 64, 64, 64) != 16) return 204;
  return 0;
}

function writeU32Le(buf: ptr<u8>, off: i32, v: i32): void {
  buf[off] = (v & 255) as u8;
  buf[off + 1] = ((v >> 8) & 255) as u8;
  buf[off + 2] = ((v >> 16) & 255) as u8;
  buf[off + 3] = ((v >> 24) & 255) as u8;
}

function testFatBinaryParseAndProbe(): i32 {
  let dev: DeviceInfo = deviceProbeHost();
  if (dev.kind != DEV_CPU && dev.kind != DEV_VULKAN) return 301;

  // Build synthetic MSF1 with WASM, WGSL, SPIR-V sections
  let buf: ptr<u8> = stdAlloc(128) as ptr<u8>;
  writeU32Le(buf, 0, FATBIN_MAGIC);
  writeU32Le(buf, 4, 3);
  writeU32Le(buf, 8, TARGET_WASM);  writeU32Le(buf, 12, 44); writeU32Le(buf, 16, 8);
  writeU32Le(buf, 20, TARGET_WGSL);  writeU32Le(buf, 24, 52); writeU32Le(buf, 28, 12);
  writeU32Le(buf, 32, TARGET_SPIRV); writeU32Le(buf, 36, 64); writeU32Le(buf, 40, 16);

  let fb: FatBinary = fatBinaryParse(buf, 80);
  if (fb.sectionCount != 3) return 302;
  let sp: usize = fatBinaryFindSection(fb, TARGET_WGSL);
  if (sp == 0) return 303;
  let sec: FatBinarySection = sp as FatBinarySection;
  if (sec.offset != 52 || sec.byteLen != 12) return 304;
  return 0;
}

export function main(): i32 {
  stdArenaInit(64);
  let r: i32 = 0;
  r = testDepSafeFuse(); if (r != 0) return r;
  r = testAutotuneDiskIo(); if (r != 0) return r;
  r = testFatBinaryParseAndProbe(); if (r != 0) return r;
  return 0;
}

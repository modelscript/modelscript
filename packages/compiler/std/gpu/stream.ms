// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable execution Stream / CommandQueue & CPU 2D Grid Launcher (L3, zero stage0 deps).

import { stdAlloc } from "../alloc/arena";
import { DeviceInfo } from "./device";

export const TARGET_WASM: i32 = 0;
export const TARGET_WGSL: i32 = 1;
export const TARGET_SPIRV: i32 = 2;
export const TARGET_AMDGPU: i32 = 3;
export const TARGET_INTEL_XE: i32 = 4;

export const FATBIN_MAGIC: i32 = 0x3146534D; // "MSF1" little-endian

export struct FatBinarySection {
  target: i32;
  offset: i32;
  byteLen: i32;
}

export struct FatBinary {
  basePtr: ptr<u8>;
  totalLen: i32;
  sectionCount: i32;
  sections: ptr<usize>;
}

function readU32LeFb(buf: ptr<u8>, off: i32): i32 {
  return (buf[off] as i32) |
    ((buf[off + 1] as i32) << 8) |
    ((buf[off + 2] as i32) << 16) |
    ((buf[off + 3] as i32) << 24);
}

export function fatBinaryParse(buf: ptr<u8>, len: i32): FatBinary {
  let fp: usize = stdAlloc(sizeof(FatBinary));
  let fb: FatBinary = fp as FatBinary;
  fb.basePtr = buf;
  fb.totalLen = len;
  fb.sectionCount = 0;
  fb.sections = 0 as ptr<usize>;
  if (len < 8 || readU32LeFb(buf, 0) != FATBIN_MAGIC) return fb;
  let cnt: i32 = readU32LeFb(buf, 4);
  if (cnt <= 0 || cnt > 64 || 8 + cnt * 12 > len) return fb;
  let secs: ptr<usize> = stdAlloc(cnt * 8) as ptr<usize>;
  let off: i32 = 8;
  for (let i: i32 = 0; i < cnt; i += 1) {
    let sp: usize = stdAlloc(sizeof(FatBinarySection));
    let s: FatBinarySection = sp as FatBinarySection;
    s.target = readU32LeFb(buf, off);
    s.offset = readU32LeFb(buf, off + 4);
    s.byteLen = readU32LeFb(buf, off + 8);
    secs[i] = sp;
    off += 12;
  }
  fb.sectionCount = cnt;
  fb.sections = secs;
  return fb;
}

export function fatBinaryFindSection(fb: FatBinary, target: i32): usize {
  for (let i: i32 = 0; i < fb.sectionCount; i += 1) {
    let s: FatBinarySection = fb.sections[i] as FatBinarySection;
    if (s.target == target) return fb.sections[i];
  }
  return 0;
}

export struct DeviceStream {
  device: DeviceInfo;
  id: i32;
  pendingOps: i32;
  completedOps: i32;
  totalWorkgroups: i64;
  activeTarget: i32;
}

let gNextStreamId: i32 = 1;

export function streamNew(dev: DeviceInfo): DeviceStream {
  let sp: usize = stdAlloc(sizeof(DeviceStream));
  let s: DeviceStream = sp as DeviceStream;
  s.device = dev;
  s.id = gNextStreamId;
  gNextStreamId += 1;
  s.pendingOps = 0;
  s.completedOps = 0;
  s.totalWorkgroups = 0i64;
  s.activeTarget = TARGET_WASM;
  return s;
}

export function streamRecordDispatch(s: DeviceStream, gx: i32, gy: i32, gz: i32): void {
  let wgX: i64 = (gx if gx > 0 else 1) as i64;
  let wgY: i64 = (gy if gy > 0 else 1) as i64;
  let wgZ: i64 = (gz if gz > 0 else 1) as i64;
  s.totalWorkgroups = s.totalWorkgroups + wgX * wgY * wgZ;
  streamEnqueue(s);
}

export function streamDispatchStats(s: DeviceStream): i64 {
  return s.totalWorkgroups;
}

export function streamEnqueue(s: DeviceStream): void {
  s.pendingOps += 1;
}

export function streamSync(s: DeviceStream): void {
  s.completedOps += s.pendingOps;
  s.pendingOps = 0;
}

// Portable CPU fallback grid launcher for 2D tiled GEMM: C[M, N] = A[M, K] @ B[K, N]
export function streamLaunchGemm2DCpu(
  s: DeviceStream,
  a: ptr<f32>,
  b: ptr<f32>,
  c: ptr<f32>,
  m: i32,
  n: i32,
  k: i32,
  tileSize: i32
): void {
  let ts: i32 = tileSize if tileSize > 0 else 16;
  for (let i: i32 = 0; i < m * n; i += 1) c[i] = 0.0f32;
  for (let ty: i32 = 0; ty < m; ty += ts) {
    let yEnd: i32 = (ty + ts) if (ty + ts) < m else m;
    for (let tx: i32 = 0; tx < n; tx += ts) {
      let xEnd: i32 = (tx + ts) if (tx + ts) < n else n;
      for (let tk: i32 = 0; tk < k; tk += ts) {
        let kEnd: i32 = (tk + ts) if (tk + ts) < k else k;
        for (let i: i32 = ty; i < yEnd; i += 1) {
          for (let p: i32 = tk; p < kEnd; p += 1) {
            let av: f32 = a[i * k + p];
            let bOff: i32 = p * n;
            let cOff: i32 = i * n;
            for (let j: i32 = tx; j < xEnd; j += 1) {
              c[cOff + j] = c[cOff + j] + av * b[bOff + j];
            }
          }
        }
      }
    }
  }
  streamEnqueue(s);
}

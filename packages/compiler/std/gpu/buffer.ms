// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable DeviceBufferF32 with caching DevicePool allocation & unified-memory fast path (L3).

import { stdAlloc } from "../alloc/arena";
import { DevicePool, poolAlloc, poolFree } from "../alloc/device-pool";
import { DEV_CPU, DeviceInfo } from "./device";

export struct DeviceBufferF32 {
  device: DeviceInfo;
  hostPtr: ptr<f32>;
  deviceHandle: usize;
  len: i32;
  byteLen: i32;
  isUnified: bool;
}

export function devBufAllocF32(dev: DeviceInfo, pool: DevicePool, len: i32): DeviceBufferF32 {
  let n: i32 = len if len > 0 else 1;
  let bytes: i32 = n * 4;
  let mem: usize = poolAlloc(pool, bytes);
  let bp: usize = stdAlloc(sizeof(DeviceBufferF32));
  let b: DeviceBufferF32 = bp as DeviceBufferF32;
  b.device = dev;
  b.hostPtr = mem as ptr<f32>;
  b.deviceHandle = mem;
  b.len = n;
  b.byteLen = bytes;
  b.isUnified = dev.unifiedMemory || dev.kind == DEV_CPU;
  return b;
}

export function devBufFreeF32(buf: DeviceBufferF32, pool: DevicePool): void {
  if ((buf.hostPtr as usize) != 0) {
    poolFree(pool, buf.hostPtr as usize, buf.byteLen);
  }
}

export function devBufCopyH2D(buf: DeviceBufferF32, src: ptr<f32>, len: i32): void {
  let n: i32 = len if len < buf.len else buf.len;
  // Zero-copy fast path when unified memory already points at src
  if (buf.isUnified && (buf.hostPtr as usize) == (src as usize)) return;
  for (let i: i32 = 0; i < n; i += 1) {
    buf.hostPtr[i] = src[i];
  }
}

export function devBufCopyD2H(buf: DeviceBufferF32, dst: ptr<f32>, len: i32): void {
  let n: i32 = len if len < buf.len else buf.len;
  if (buf.isUnified && (buf.hostPtr as usize) == (dst as usize)) return;
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = buf.hostPtr[i];
  }
}

export function devBufWrapUnifiedF32(dev: DeviceInfo, ptrData: ptr<f32>, len: i32): DeviceBufferF32 {
  let bp: usize = stdAlloc(sizeof(DeviceBufferF32));
  let b: DeviceBufferF32 = bp as DeviceBufferF32;
  b.device = dev;
  b.hostPtr = ptrData;
  b.deviceHandle = ptrData as usize;
  b.len = len;
  b.byteLen = len * 4;
  b.isUnified = true;
  return b;
}

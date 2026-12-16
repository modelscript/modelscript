// SPDX-License-Identifier: AGPL-3.0-or-later
// Display Scanout Adapters for CompositorServer (LFB/VBE & VirtIO-GPU).
// Zero-allocation hot paths compatible with CompositorScanoutArgs / callIndirect1.

import { KERR_INVAL, KERR_OK, memCopy } from "../sys/core/types";
import { virtioGpuPresent } from "../sys/drv/virtio_gpu";

struct ScanoutCallArgs {
  ctxPtr: usize;
  dstPtr: usize;
  width: i32;
  height: i32;
  strideBytes: i32;
  frameSeq: i32;
}

export struct ScanoutLfbTarget {
  lfbPtr: usize;
  lfbStrideBytes: i32;
  isBgra: i32;
  framesFlushed: i64;
}

export struct ScanoutVirtioGpuTarget {
  gpuPtr: usize;
  fbDstPtr: usize;
  framesFlushed: i64;
}

@no_alloc
export fn presentScanoutLfbInit(
  tPtr: usize,
  lfbPtr: usize,
  lfbStrideBytes: i32,
  isBgra: i32
): i32 {
  if (tPtr == 0 || lfbPtr == 0 || lfbStrideBytes <= 0) return KERR_INVAL;
  let t: ScanoutLfbTarget = changetype<ScanoutLfbTarget>(tPtr);
  t.lfbPtr = lfbPtr;
  t.lfbStrideBytes = lfbStrideBytes;
  t.isBgra = isBgra != 0 ? 1 : 0;
  t.framesFlushed = 0 as i64;
  return KERR_OK;
}

@no_alloc
export fn presentScanoutLfbCallback(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let sa: ScanoutCallArgs = changetype<ScanoutCallArgs>(argsPtr);
  if (sa.ctxPtr == 0 || sa.dstPtr == 0 || sa.width <= 0 || sa.height <= 0) return KERR_INVAL;
  let t: ScanoutLfbTarget = changetype<ScanoutLfbTarget>(sa.ctxPtr);
  if (t.lfbPtr == 0 || t.lfbStrideBytes <= 0) return KERR_INVAL;

  for (let y: i32 = 0; y < sa.height; y++) {
    let srcRow: usize = sa.dstPtr + ((y * sa.strideBytes) as usize);
    let dstRow: usize = t.lfbPtr + ((y * t.lfbStrideBytes) as usize);
    for (let x: i32 = 0; x < sa.width; x++) {
      let off: usize = (x * 4) as usize;
      let px: i32 = load<i32>(srcRow + off);
      if (t.isBgra != 0) {
        let r: i32 = px & 255;
        let b: i32 = (px >> 16) & 255;
        let ga: i32 = px & -16711936; // 0xFF00FF00
        px = ga | (r << 16) | b;
      }
      volatileStore<i32>(dstRow + off, px);
    }
  }
  ioBarrier();
  t.framesFlushed = t.framesFlushed + (1 as i64);
  return KERR_OK;
}

@no_alloc
export fn presentScanoutVirtioGpuInit(
  tPtr: usize,
  gpuPtr: usize,
  fbDstPtr: usize
): i32 {
  if (tPtr == 0 || gpuPtr == 0) return KERR_INVAL;
  let t: ScanoutVirtioGpuTarget = changetype<ScanoutVirtioGpuTarget>(tPtr);
  t.gpuPtr = gpuPtr;
  t.fbDstPtr = fbDstPtr;
  t.framesFlushed = 0 as i64;
  return KERR_OK;
}

@no_alloc
export fn presentScanoutVirtioGpuCallback(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let sa: ScanoutCallArgs = changetype<ScanoutCallArgs>(argsPtr);
  if (sa.ctxPtr == 0 || sa.dstPtr == 0 || sa.width <= 0 || sa.height <= 0) return KERR_INVAL;
  let t: ScanoutVirtioGpuTarget = changetype<ScanoutVirtioGpuTarget>(sa.ctxPtr);
  if (t.gpuPtr == 0) return KERR_INVAL;

  if (t.fbDstPtr != 0 && t.fbDstPtr != sa.dstPtr) {
    memCopy(t.fbDstPtr, sa.dstPtr, sa.strideBytes * sa.height);
  }
  let rc: i32 = virtioGpuPresent(t.gpuPtr, sa.width, sa.height);
  if (rc != 0) return rc;
  t.framesFlushed = t.framesFlushed + (1 as i64);
  return KERR_OK;
}

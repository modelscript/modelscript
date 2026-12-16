// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-Metal Scanout Targets (VBE LFB, UEFI GOP LFB, VirtIO-GPU 2D/3D) for std/gfx.

import { stdAlloc } from "../alloc/arena";
import { vbeInit } from "../sys/drv/vbe_fb";
import {
  VIRTIO_GPU_FORMAT_B8G8R8X8_UNORM,
  VirtioGpuDevice,
  virtioGpuAttachBacking,
  virtioGpuCreateResource2d,
  virtioGpuPresent,
  virtioGpuSetScanout,
} from "../sys/drv/virtio_gpu";
import { gfxSoftBlitToLfb } from "./backend_soft";
import { GfxDevice } from "./rhi";

export const GFX_SCANOUT_VBE: i32 = 1;
export const GFX_SCANOUT_GOP: i32 = 2;
export const GFX_SCANOUT_VIRTIO_GPU: i32 = 3;

export struct GfxBaremetalTarget {
  kind: i32;
  fbPtr: usize;
  fbStridePixels: i32;
  isBgra: i32;
  gpuPtr: usize;
  width: i32;
  height: i32;
}

export function gfxBaremetalCreateGopTarget(
  fbPtr: usize,
  stridePixels: i32,
  width: i32,
  height: i32
): usize {
  if (fbPtr == 0 || width <= 0 || height <= 0) return 0;
  let stride: i32 = stridePixels > 0 ? stridePixels : width;
  let tPtr: usize = stdAlloc(sizeof(GfxBaremetalTarget));
  let t: GfxBaremetalTarget = changetype<GfxBaremetalTarget>(tPtr);
  t.kind = GFX_SCANOUT_GOP;
  t.fbPtr = fbPtr;
  t.fbStridePixels = stride;
  t.isBgra = 1;
  t.gpuPtr = 0;
  t.width = width;
  t.height = height;
  return tPtr;
}

export function gfxBaremetalCreateVbeTarget(
  pml4: usize,
  ecamBase: usize,
  width: i32,
  height: i32
): usize {
  if (width <= 0 || height <= 0) return 0;
  let fbPtr: usize = vbeInit(pml4, ecamBase, width, height);
  if (fbPtr == 0) return 0;
  let tPtr: usize = stdAlloc(sizeof(GfxBaremetalTarget));
  let t: GfxBaremetalTarget = changetype<GfxBaremetalTarget>(tPtr);
  t.kind = GFX_SCANOUT_VBE;
  t.fbPtr = fbPtr;
  t.fbStridePixels = width;
  t.isBgra = 1;
  t.gpuPtr = 0;
  t.width = width;
  t.height = height;
  return tPtr;
}

export function gfxBaremetalCreateVirtioTarget(
  gpuPtr: usize,
  fbPhys: usize,
  width: i32,
  height: i32
): usize {
  if (gpuPtr == 0 || fbPhys == 0 || width <= 0 || height <= 0) return 0;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  if (g.fbPhys != fbPhys) {
    let resId: i32 = g.resourceId > 0 ? g.resourceId : 1;
    if (virtioGpuCreateResource2d(gpuPtr, resId, VIRTIO_GPU_FORMAT_B8G8R8X8_UNORM, width, height) != 0) {
      return 0;
    }
    if (virtioGpuAttachBacking(gpuPtr, resId, fbPhys as i64, width * height * 4) != 0) {
      return 0;
    }
    if (virtioGpuSetScanout(gpuPtr, 0, resId, width, height) != 0) {
      return 0;
    }
  }
  let tPtr: usize = stdAlloc(sizeof(GfxBaremetalTarget));
  let t: GfxBaremetalTarget = changetype<GfxBaremetalTarget>(tPtr);
  t.kind = GFX_SCANOUT_VIRTIO_GPU;
  t.fbPtr = fbPhys;
  t.fbStridePixels = width;
  t.isBgra = 1;
  t.gpuPtr = gpuPtr;
  t.width = width;
  t.height = height;
  return tPtr;
}

export function gfxBaremetalPresent(targetPtr: usize, devPtr: usize): i32 {
  if (targetPtr == 0 || devPtr == 0) return -1;
  let t: GfxBaremetalTarget = changetype<GfxBaremetalTarget>(targetPtr);
  if (t.fbPtr == 0) return -1;
  gfxSoftBlitToLfb(devPtr, t.fbPtr, t.fbStridePixels, t.isBgra);
  if (t.kind == GFX_SCANOUT_VIRTIO_GPU) {
    if (t.gpuPtr == 0) return -1;
    return virtioGpuPresent(t.gpuPtr, t.width, t.height);
  }
  return 0;
}

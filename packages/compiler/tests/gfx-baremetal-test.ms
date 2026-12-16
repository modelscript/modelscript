// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-Metal Graphics Compilation & Smoke Test (x86_64-baremetal compatible).
// Exercises std/gfx/{math,rhi,backend_soft,gfx2d,gfx3d,backend_virtio} + std/sys/drv/virtio_gpu.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { mat4New, mat4RotateY, packRgba8Bytes } from "../std/gfx/math";
import { GFX_BACKEND_SOFT, gfxCreateDevice } from "../std/gfx/rhi";
import { gfxSoftCountNonBgPixels, gfxSoftSubmit } from "../std/gfx/backend_soft";
import { gfx2dBegin, gfx2dCreate, gfx2dEncoder, gfx2dFillRect, gfx2dFlush } from "../std/gfx/gfx2d";
import {
  gfx3dBegin,
  gfx3dCreate,
  gfx3dCreateCubeMesh,
  gfx3dDrawMesh,
  gfx3dEncoder,
  gfx3dEnd,
  gfx3dSetCamera,
} from "../std/gfx/gfx3d";
import {
  gfxBaremetalCreateGopTarget,
  gfxBaremetalPresent,
} from "../std/gfx/backend_virtio";
import { virtioGpuProbePci } from "../std/sys/drv/virtio_gpu";
import {
  VN_CMD_ENUMERATE_PHYSICAL_DEVICES,
  vnDecodeReplyHeader,
  vnDecoderInit,
  vnDecoderRemaining,
  vnEncodeCmdDraw,
  vnEncodeCreateBuffer,
  vnEncodeCreateDevice,
  vnEncodeCreateInstance,
  vnEncodeEnumeratePhysicalDevices,
  vnEncodeQueueSubmit,
  vnEncodeRingCreate,
  vnEncodeRingNotify,
  vnEncodeSetReplyCommandStream,
  vnEncoderBytes,
  vnEncoderCmdCount,
  vnEncoderCreate,
  vnEncoderData,
  vnReadU64,
  vnRingInit,
  vnRingTail,
  vnRingWrite,
} from "../std/sys/drv/virtio_gpu_venus";

export fn baremetalGfxSmoke(fbPtr: usize, w: i32, h: i32): i32 {
  stdArenaInit(32);

  let dev: usize = gfxCreateDevice(GFX_BACKEND_SOFT, w, h);
  if (dev == 0) return 1;

  let bg: i32 = packRgba8Bytes(12, 18, 32, 255);
  let g2d: usize = gfx2dCreate(dev, 8);
  gfx2dBegin(g2d, bg);
  gfx2dFillRect(g2d, 4.0 as f32, 4.0 as f32, 24.0 as f32, 16.0 as f32, 0.9 as f32, 0.3 as f32, 0.1 as f32, 1.0 as f32);
  gfx2dFlush(g2d);
  gfxSoftSubmit(dev, gfx2dEncoder(g2d));
  if (gfxSoftCountNonBgPixels(dev, bg) < 100) return 2;

  let g3d: usize = gfx3dCreate(dev);
  gfx3dSetCamera(g3d, 0.0 as f32, 1.0 as f32, 3.0 as f32, 0.0 as f32, 0.0 as f32, 0.0 as f32, 50.0 as f32, 0.1 as f32, 20.0 as f32);
  let cube: usize = gfx3dCreateCubeMesh(g3d, 1.0 as f32, 0.2 as f32, 0.7 as f32, 0.95 as f32);
  let model: usize = mat4New();
  mat4RotateY(model, 0.4 as f32);
  gfx3dBegin(g3d, bg);
  gfx3dDrawMesh(g3d, cube, model);
  gfx3dEnd(g3d);
  gfxSoftSubmit(dev, gfx3dEncoder(g3d));
  if (gfxSoftCountNonBgPixels(dev, bg) < 100) return 3;

  if (fbPtr != 0) {
    let target: usize = gfxBaremetalCreateGopTarget(fbPtr, w, w, h);
    if (gfxBaremetalPresent(target, dev) != 0) return 4;
  }

  let _gpuSlot: i32 = virtioGpuProbePci();
  if (_gpuSlot < -1) return 5;

  let vnEnc: usize = vnEncoderCreate(1024);
  if (vnEnc == 0) return 6;
  vnEncodeSetReplyCommandStream(vnEnc, 1, 0 as i64, 4096 as i64);
  vnEncodeCreateInstance(vnEnc, 1 as i64, "msx" as usize, 3, (1 << 22) | (3 << 12));
  vnEncodeEnumeratePhysicalDevices(vnEnc, 1 as i64);
  vnEncodeRingCreate(vnEnc, 1 as i64, 2, 4096 as i64);
  vnEncodeRingNotify(vnEnc, 1 as i64);
  vnEncodeCreateDevice(vnEnc, 100 as i64, 200 as i64, 0);
  vnEncodeCreateBuffer(vnEnc, 200 as i64, 300 as i64, 4096 as i64, 0x80);
  vnEncodeCmdDraw(vnEnc, 400 as i64, 3, 1, 0, 0);
  vnEncodeQueueSubmit(vnEnc, 500 as i64, 400 as i64, 600 as i64);
  if (vnEncoderBytes(vnEnc) != 244 || vnEncoderCmdCount(vnEnc) != 9) return 7;

  let replyBuf: usize = stdAlloc(16);
  if (replyBuf == 0) return 8;
  store<i32>(replyBuf + (0 as usize), VN_CMD_ENUMERATE_PHYSICAL_DEVICES);
  store<i32>(replyBuf + (4 as usize), 0);
  store<i64>(replyBuf + (8 as usize), 0x123456789ABCDEF0 as i64);

  let vnDec: usize = vnDecoderInit(replyBuf, 16);
  if (vnDec == 0) return 9;
  let hdrOut: usize = stdAlloc(8);
  if (hdrOut == 0) return 10;
  if (vnDecodeReplyHeader(vnDec, hdrOut, hdrOut + (4 as usize)) != 0) return 11;
  let replyCmdType: i32 = load<i32>(hdrOut);
  let replyResult: i32 = load<i32>(hdrOut + (4 as usize));
  let physId: i64 = vnReadU64(vnDec);
  if (
    replyCmdType != VN_CMD_ENUMERATE_PHYSICAL_DEVICES ||
    replyResult != 0 ||
    physId != (0x123456789ABCDEF0 as i64) ||
    vnDecoderRemaining(vnDec) != 0
  ) {
    return 12;
  }
  if (vnDecodeReplyHeader(vnDec, hdrOut, hdrOut + (4 as usize)) != -1) return 13;

  let shmBuf: usize = stdAlloc(512);
  if (shmBuf == 0) return 14;
  let ring: usize = vnRingInit(shmBuf, 512, 1 as i64, 2);
  if (ring == 0) return 15;
  let written: i32 = vnRingWrite(ring, vnEncoderData(vnEnc), vnEncoderBytes(vnEnc));
  if (written != vnEncoderBytes(vnEnc) || vnRingTail(ring) != vnEncoderBytes(vnEnc)) return 16;

  return 0;
}

export fn main(): i32 {
  let lfb: usize = stdAlloc(64 * 64 * 4);
  return baremetalGfxSmoke(lfb, 64, 64);
}

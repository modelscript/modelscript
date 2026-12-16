// SPDX-License-Identifier: AGPL-3.0-or-later
// Dual-target (WebAssembly + Bare-Metal x86-64 Multiboot1) Graphics Kernel Test.
// Exercises std/gfx/{math,rhi,backend_soft,gfx2d,gfx3d,backend_virtio} + VirtIO-GPU PCI probe in QEMU & WASM.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { serialInit, serialWrite } from "../std/sys/rtos/x86_mmio";
import { mat4New, mat4RotateY, packRgba8Bytes } from "../std/gfx/math";
import {
  GFX_BACKEND_SOFT,
  GFX_FMT_RGBA8,
  gfxCreateDevice,
  gfxCreateTexture,
  gfxWriteTexture,
} from "../std/gfx/rhi";
import { gfxSoftCountNonBgPixels, gfxSoftSubmit } from "../std/gfx/backend_soft";
import {
  gfx2dBegin,
  gfx2dCreate,
  gfx2dDrawText,
  gfx2dDrawTexturedRect,
  gfx2dEncoder,
  gfx2dFillRect,
  gfx2dFlush,
} from "../std/gfx/gfx2d";
import {
  gfx3dBegin,
  gfx3dCreate,
  gfx3dCreateCubeMesh,
  gfx3dDrawMesh,
  gfx3dEncoder,
  gfx3dEnd,
  gfx3dSetCamera,
  gfx3dSetLightDir,
} from "../std/gfx/gfx3d";
import {
  gfxBaremetalCreateGopTarget,
  gfxBaremetalCreateVirtioTarget,
  gfxBaremetalPresent,
} from "../std/gfx/backend_virtio";
import {
  VIRTIO_GPU_BLOB_FLAG_USE_MAPPABLE,
  VIRTIO_GPU_BLOB_MEM_GUEST,
  VIRTIO_GPU_CAPSET_VENUS,
  virtioGpuCreate3dContext,
  virtioGpuCreateBlob,
  virtioGpuCtxAttachResource,
  virtioGpuGetCapsetInfo,
  virtioGpuInit,
  virtioGpuProbePci,
} from "../std/sys/drv/virtio_gpu";
import {
  VN_CMD_ENUMERATE_PHYSICAL_DEVICES,
  VN_CMD_SET_REPLY_COMMAND_STREAM,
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
import { pmmAllocContiguous, pmmInit } from "../std/sys/mp/vmm";
import { PciDev, mmioRead8, mmioRead32, mmioWrite8, mmioWrite16, mmioWrite32, mmioWrite64, pciEnableAndMapBar, pciFindDevice, pciRead8, pciRead32 } from "../std/sys/drv/pci";

export fn kernelMain(): i32 {
  serialInit();
  stdArenaInit(64);

  let bg: i32 = packRgba8Bytes(15, 23, 42, 255);
  let dev: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 64, 64);
  if (dev == 0) return 1;

  // 1. 2D Pipeline: filled rect + 2x2 RGBA8 textured rect + 5x7 text
  let g2d: usize = gfx2dCreate(dev, 64);
  if (g2d == 0) return 2;

  let tex: i32 = gfxCreateTexture(dev, 2, 2, GFX_FMT_RGBA8);
  if (tex <= 0) return 3;
  let texBuf: usize = stdAlloc(16);
  store<i32>(texBuf + 0, packRgba8Bytes(255, 64, 64, 255));
  store<i32>(texBuf + 4, packRgba8Bytes(64, 255, 64, 255));
  store<i32>(texBuf + 8, packRgba8Bytes(64, 64, 255, 255));
  store<i32>(texBuf + 12, packRgba8Bytes(255, 255, 64, 255));
  gfxWriteTexture(dev, tex, texBuf, 16);

  gfx2dBegin(g2d, bg);
  gfx2dFillRect(
    g2d,
    4.0 as f32,
    4.0 as f32,
    24.0 as f32,
    18.0 as f32,
    0.95 as f32,
    0.35 as f32,
    0.15 as f32,
    1.0 as f32
  );
  gfx2dDrawTexturedRect(
    g2d,
    tex,
    34.0 as f32,
    6.0 as f32,
    18.0 as f32,
    18.0 as f32,
    0.0 as f32,
    0.0 as f32,
    1.0 as f32,
    1.0 as f32,
    1.0 as f32,
    1.0 as f32,
    1.0 as f32,
    1.0 as f32
  );
  gfx2dDrawText(
    g2d,
    "GFX" as usize,
    3,
    6.0 as f32,
    40.0 as f32,
    1.0 as f32,
    1.0 as f32,
    1.0 as f32,
    1.0 as f32,
    1.0 as f32
  );
  gfx2dFlush(g2d);
  gfxSoftSubmit(dev, gfx2dEncoder(g2d));
  if (gfxSoftCountNonBgPixels(dev, bg) <= 100) return 4;
  serialWrite("GFX-QEMU-2D OK\n" as usize, 15);

  // 2. 3D Pipeline: camera + directional light + rotated cube mesh
  let g3d: usize = gfx3dCreate(dev);
  if (g3d == 0) return 5;
  gfx3dSetCamera(
    g3d,
    0.0 as f32,
    0.8 as f32,
    2.6 as f32,
    0.0 as f32,
    0.0 as f32,
    0.0 as f32,
    55.0 as f32,
    0.1 as f32,
    20.0 as f32
  );
  gfx3dSetLightDir(g3d, 0.5 as f32, 0.8 as f32, 0.6 as f32, 0.25 as f32);
  let cube: usize = gfx3dCreateCubeMesh(g3d, 1.2 as f32, 0.2 as f32, 0.75 as f32, 0.95 as f32);
  let model: usize = mat4New();
  mat4RotateY(model, 0.5 as f32);

  gfx3dBegin(g3d, bg);
  gfx3dDrawMesh(g3d, cube, model);
  gfx3dEnd(g3d);
  gfxSoftSubmit(dev, gfx3dEncoder(g3d));
  if (gfxSoftCountNonBgPixels(dev, bg) <= 100) return 6;
  serialWrite("GFX-QEMU-3D OK\n" as usize, 15);

  // 3. Linear Framebuffer GOP scanout + VirtIO-GPU PCI probe
  let lfb: usize = stdAlloc(64 * 64 * 4);
  if (lfb == 0) return 7;
  let target: usize = gfxBaremetalCreateGopTarget(lfb, 64, 64, 64);
  if (target == 0) return 8;
  if (gfxBaremetalPresent(target, dev) != 0) return 9;

  let hasNonZero: i32 = 0;
  for (let i: i32 = 0; i < 64 * 64; i += 1) {
    if (load<i32>(lfb + ((i * 4) as usize)) != 0) {
      hasNonZero = 1;
      break;
    }
  }
  if (hasNonZero == 0) return 10;

  let gpuSlot: i32 = virtioGpuProbePci();
  if (gpuSlot < -1) return 11;
  serialWrite("GFX-QEMU-LFB OK\n" as usize, 16);

  if (gpuSlot >= 0) {
    pmmInit(0x00800000 as usize, 1024);
    let pml4: usize = readCr3() as usize;
    let queueMem8k: usize = pmmAllocContiguous(2);
    if (queueMem8k == 0) return 12;

    let pciDev: usize = stdAlloc(sizeof(PciDev));
    if (pciFindDevice(0 as usize, 0x1AF4, 0x1050, pciDev) != 1) return 13;
    let pd: PciDev = changetype<PciDev>(pciDev);

    let commonCfg: usize = 0;
    let notifyBase: usize = 0;
    let notifyMult: i32 = 0;
    let capPtr: i32 = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, 0x34) & 0xFC;
    let guard: i32 = 0;
    while (capPtr != 0 && guard < 48) {
      let capId: i32 = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, capPtr);
      if (capId == 0x09) {
        let cfgType: i32 = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 3);
        let barIdx: i32 = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 4);
        let barOff: i32 = pciRead32(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 8);
        if (cfgType == 1 && commonCfg == 0) {
          let barBase: usize = pciEnableAndMapBar(pml4, pciDev, barIdx, 0);
          if (barBase != 0) commonCfg = barBase + (barOff as usize);
        } else if (cfgType == 2 && notifyBase == 0) {
          let barBaseN: usize = pciEnableAndMapBar(pml4, pciDev, barIdx, 0);
          if (barBaseN != 0) {
            notifyBase = barBaseN + (barOff as usize);
            notifyMult = pciRead32(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 16);
          }
        }
      }
      capPtr = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 1) & 0xFC;
      guard += 1;
    }
    if (commonCfg == 0 || notifyBase == 0) return 14;

    // Reset -> ACKNOWLEDGE | DRIVER -> VIRTIO_GPU_F_{VIRGL,RESOURCE_BLOB,CONTEXT_INIT} | VIRTIO_F_VERSION_1 -> FEATURES_OK
    mmioWrite8(commonCfg + (0x14 as usize), 0);
    let st: i32 = 3;
    mmioWrite8(commonCfg + (0x14 as usize), st);
    mmioWrite32(commonCfg + (0x00 as usize), 0);
    let devFeat0: i32 = mmioRead32(commonCfg + (0x04 as usize));
    mmioWrite32(commonCfg + (0x08 as usize), 0);
    mmioWrite32(commonCfg + (0x0C as usize), devFeat0 & 0x19);
    mmioWrite32(commonCfg + (0x08 as usize), 1);
    mmioWrite32(commonCfg + (0x0C as usize), 1);
    st = st | 8;
    mmioWrite8(commonCfg + (0x14 as usize), st);
    if ((mmioRead8(commonCfg + (0x14 as usize)) & 8) == 0) return 15;

    // Select queue 0 (controlq) and read 16-bit queue_size via aligned 32-bit MMIO at +0x18
    mmioWrite16(commonCfg + (0x16 as usize), 0);
    let qWord: i32 = mmioRead32(commonCfg + (0x18 as usize));
    let qMax: i32 = qWord & 0xFFFF;
    if (qMax < 4) return 16;
    let qsz: i32 = qMax <= 64 ? qMax : 64;
    mmioWrite32(commonCfg + (0x18 as usize), (qWord & ~0xFFFF) | qsz);

    let descPtr: usize = queueMem8k;
    let availPtr: usize = queueMem8k + (1024 as usize);
    let usedPtr: usize = queueMem8k + (4096 as usize);
    mmioWrite64(commonCfg + (0x20 as usize), descPtr as i64);
    mmioWrite64(commonCfg + (0x28 as usize), availPtr as i64);
    mmioWrite64(commonCfg + (0x30 as usize), usedPtr as i64);

    let qNotifyOff: i32 = (mmioRead32(commonCfg + (0x1C as usize)) >> 16) & 0xFFFF;
    let notifyAddr: usize = notifyBase + ((qNotifyOff * notifyMult) as usize);
    mmioWrite32(commonCfg + (0x1C as usize), 1);
    mmioWrite8(commonCfg + (0x14 as usize), st | 4);

    let gpuPtr: usize = virtioGpuInit(notifyAddr, descPtr, availPtr, usedPtr, qsz, 64, 64);
    if (gpuPtr == 0) return 17;
    let virtioTarget: usize = gfxBaremetalCreateVirtioTarget(gpuPtr, lfb, 64, 64);
    if (virtioTarget == 0) return 18;
    let presentRc: i32 = gfxBaremetalPresent(virtioTarget, dev);
    if (presentRc != 0) return 19;
    serialWrite("GFX-QEMU-VIRTIO-GPU OK\n" as usize, 23);

    let capInfoBuf: usize = stdAlloc(12);
    let capIdPtr: usize = capInfoBuf + (0 as usize);
    let capVerPtr: usize = capInfoBuf + (4 as usize);
    let capSizePtr: usize = capInfoBuf + (8 as usize);
    let capRc: i32 = virtioGpuGetCapsetInfo(
      gpuPtr,
      0,
      capIdPtr,
      capVerPtr,
      capSizePtr
    );
    if (capRc == -2) return 20;
    let hasVirglCtx: i32 = 0;
    if (capRc == 0) {
      let capId: i32 = load<i32>(capIdPtr);
      let ctxRc: i32 = virtioGpuCreate3dContext(gpuPtr, 1, capId);
      if (ctxRc == 0) {
        hasVirglCtx = 1;
        serialWrite("GFX-QEMU-VIRGL-CTX OK\n" as usize, 22);
      }
    }
    let _venusCapId: i32 = VIRTIO_GPU_CAPSET_VENUS;
    if (_venusCapId != 4) return 21;

    let vnEnc: usize = vnEncoderCreate(1024);
    if (vnEnc == 0) return 22;
    vnEncodeSetReplyCommandStream(vnEnc, 1, 0 as i64, 4096 as i64);
    vnEncodeCreateInstance(vnEnc, 1 as i64, "msx" as usize, 3, (1 << 22) | (3 << 12));
    vnEncodeEnumeratePhysicalDevices(vnEnc, 1 as i64);
    vnEncodeRingCreate(vnEnc, 1 as i64, 2, 4096 as i64);
    vnEncodeRingNotify(vnEnc, 1 as i64);
    vnEncodeCreateDevice(vnEnc, 100 as i64, 200 as i64, 0);
    vnEncodeCreateBuffer(vnEnc, 200 as i64, 300 as i64, 4096 as i64, 0x80);
    vnEncodeCmdDraw(vnEnc, 400 as i64, 3, 1, 0, 0);
    vnEncodeQueueSubmit(vnEnc, 500 as i64, 400 as i64, 600 as i64);
    if (
      vnEncoderBytes(vnEnc) != 244 ||
      vnEncoderCmdCount(vnEnc) != 9 ||
      load<i32>(vnEncoderData(vnEnc)) != VN_CMD_SET_REPLY_COMMAND_STREAM
    ) {
      return 23;
    }

    if (hasVirglCtx == 1) {
      let ringPhys: usize = pmmAllocContiguous(1);
      if (ringPhys == 0) return 30;
      let blobRc: i32 = virtioGpuCreateBlob(
        gpuPtr,
        2,
        1,
        VIRTIO_GPU_BLOB_MEM_GUEST,
        VIRTIO_GPU_BLOB_FLAG_USE_MAPPABLE,
        0 as i64,
        4096 as i64,
        ringPhys as i64,
        4096
      );
      let attachRc: i32 = virtioGpuCtxAttachResource(gpuPtr, 1, 2);
      let ring: usize = vnRingInit(ringPhys, 4096, 1 as i64, 2);
      if (ring == 0) return 31;
      let written: i32 = vnRingWrite(ring, vnEncoderData(vnEnc), vnEncoderBytes(vnEnc));
      if (written != vnEncoderBytes(vnEnc) || vnRingTail(ring) != vnEncoderBytes(vnEnc)) return 32;
      if (blobRc == 0 && attachRc == 0) {
        serialWrite("GFX-QEMU-VENUS-RING OK\n" as usize, 23);
      }
    }

    let replyBuf: usize = stdAlloc(16);
    if (replyBuf == 0) return 24;
    store<i32>(replyBuf + (0 as usize), VN_CMD_ENUMERATE_PHYSICAL_DEVICES);
    store<i32>(replyBuf + (4 as usize), 0);
    store<i64>(replyBuf + (8 as usize), 0x123456789ABCDEF0 as i64);

    let vnDec: usize = vnDecoderInit(replyBuf, 16);
    if (vnDec == 0) return 25;
    let hdrOut: usize = stdAlloc(8);
    if (hdrOut == 0) return 26;
    if (vnDecodeReplyHeader(vnDec, hdrOut, hdrOut + (4 as usize)) != 0) return 27;
    let replyCmdType: i32 = load<i32>(hdrOut);
    let replyResult: i32 = load<i32>(hdrOut + (4 as usize));
    let physId: i64 = vnReadU64(vnDec);
    if (
      replyCmdType != VN_CMD_ENUMERATE_PHYSICAL_DEVICES ||
      replyResult != 0 ||
      physId != (0x123456789ABCDEF0 as i64) ||
      vnDecoderRemaining(vnDec) != 0
    ) {
      return 28;
    }
    if (vnDecodeReplyHeader(vnDec, hdrOut, hdrOut + (4 as usize)) != -1) return 29;
    serialWrite("GFX-QEMU-VENUS OK\n" as usize, 18);
  }

  serialWrite("GFX-QEMU-ALL OK\n" as usize, 16);
  return 0;
}

export fn main(): i32 {
  return kernelMain();
}

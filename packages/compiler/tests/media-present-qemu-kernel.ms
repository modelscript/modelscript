// SPDX-License-Identifier: AGPL-3.0-or-later
// Dual-target (WebAssembly + Bare-Metal x86-64 Multiboot1) Multimedia & Presentation Kernel Test.
// Exercises MediaGraph + VirtIO-Sound + QOI + MediaTimelineFence + PresentScene/Compositor
// + RHI Textured Composition + LFB Scanout + VirtIO-Input + PresentInputRouter in live QEMU.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { KERR_OK, memZero } from "../std/platform/sys/core/types";
import { serialInit, serialWrite } from "../std/platform/sys/rtos/x86_mmio";
import { CAP_READ, CAP_WRITE } from "../std/platform/sys/cap/rights";
import { Notification, notifInit, notifTryPoll } from "../std/platform/sys/micro/ipc";
import {
  MEDIA_KIND_AUDIO,
  MEDIA_KIND_VIDEO,
  PIX_FMT_RGBA8,
} from "../std/platform/media/format";
import {
  MediaBufferPool,
  mediaPoolAcquireProduce,
  mediaPoolAttachSlot,
  mediaPoolCommitProduce,
  mediaPoolInitAt,
  mediaPoolRequiredBytes,
} from "../std/platform/media/pool";
import {
  MEDIA_NODE_PRODUCER,
  MEDIA_NODE_SINK,
  MEDIA_NODE_TRANSFORM,
  MEDIA_OP_AUDIO_CONST,
  MediaGraph,
  mediaGraphAddCallbackNode,
  mediaGraphAddNode,
  mediaGraphConnect,
  mediaGraphInitAt,
  mediaGraphRequiredBytes,
  mediaGraphTick,
} from "../std/platform/media/graph";
import {
  mediaNodeResampleCallback,
  mediaNodeVirtioSndSinkCallback,
  mediaQoiDecode,
  mediaQoiEncode,
} from "../std/platform/media/codecs";
import {
  MediaTimelineFence,
  mediaTimelineArmWait,
  mediaTimelineBindNotif,
  mediaTimelineInit,
  mediaTimelineIsReached,
  mediaTimelineSignal,
} from "../std/platform/media/sync";
import {
  VIRTIO_SND_PCM_FMT_FLOAT,
  VirtioSndDev,
  virtioSndAttachSimSink,
  virtioSndHandleIrq,
  virtioSndInitAt,
  virtioSndRingBytes,
  virtioSndSimProcess,
  virtioSndSimSetup,
} from "../std/platform/sys/drv/virtio_snd";
import {
  PresentScene,
  SCENE_NODE_OPAQUE,
  SCENE_NODE_VISIBLE,
  presentSceneBindSurface,
  presentSceneCreateNode,
  presentSceneCreateSurface,
  presentSceneInitAt,
  presentSceneRequiredBytes,
  presentSceneSetFlags,
  presentSceneSetLayout,
} from "../std/platform/present/scene";
import {
  PresentCompositor,
  presentCompositorCommitSurface,
  presentCompositorComposeGfx,
  presentCompositorInit,
} from "../std/platform/present/compositor";
import {
  ScanoutLfbTarget,
  presentScanoutLfbCallback,
  presentScanoutLfbInit,
} from "../std/platform/present/scanout";
import { CompositorScanoutArgs } from "../std/platform/sys/servers/compositor_server";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_POINTER_DOWN,
  PresentInputEvent,
  PresentInputRouter,
  presentInputRegisterRoute,
  presentInputRouteEvent,
  presentInputRouterInitAt,
  presentInputRouterRequiredBytes,
} from "../std/platform/present/input";
import {
  VIRTIO_ABS_X,
  VIRTIO_ABS_Y,
  VIRTIO_BTN_LEFT,
  VIRTIO_EV_ABS,
  VIRTIO_EV_KEY,
  VirtioInputDev,
  virtioInputInitAt,
  virtioInputPollPresentEvent,
  virtioInputRingBytes,
  virtioInputSimPushRaw,
  virtioInputSimSetup,
} from "../std/platform/sys/drv/virtio_input";
import { GFX_BACKEND_SOFT, gfxBindColorTarget, gfxCreateDevice } from "../std/platform/gfx/rhi";
import { gfx2dCreate, gfx2dEncoder } from "../std/platform/gfx/gfx2d";
import { gfxSoftSubmit } from "../std/platform/gfx/backend_soft";

export function kernelMain(): i32 {
  serialInit();
  stdArenaInit(128);

  // 1. MediaGraph + Resampler + VirtIO-Sound MMIO v2 + QOI + MediaTimelineFence
  let sndMmio: usize = stdAlloc(512);
  virtioSndSimSetup(sndMmio, 8);
  let sndDevPtr: usize = stdAlloc(sizeof(VirtioSndDev));
  if (virtioSndInitAt(sndDevPtr, sndMmio, stdAlloc(virtioSndRingBytes(8)), 8, 48000, 2, VIRTIO_SND_PCM_FMT_FLOAT) != KERR_OK) {
    return 1;
  }
  let sndSink: usize = stdAlloc(64);
  memZero(sndSink, 64);
  virtioSndAttachSimSink(sndDevPtr, sndSink, 64);

  let gPtr: usize = stdAlloc(sizeof(MediaGraph));
  mediaGraphInitAt(gPtr, stdAlloc(mediaGraphRequiredBytes(4, 4)), 4, 4);
  let p0: usize = stdAlloc(sizeof(MediaBufferPool));
  let p1: usize = stdAlloc(sizeof(MediaBufferPool));
  mediaPoolInitAt(p0, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_AUDIO);
  mediaPoolInitAt(p1, stdAlloc(mediaPoolRequiredBytes(1)), 1, 32, MEDIA_KIND_AUDIO);
  mediaPoolAttachSlot(p0, 0, stdAlloc(16), 16, 0);
  mediaPoolAttachSlot(p1, 0, stdAlloc(32), 32, 1);

  let nSrc: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_PRODUCER, MEDIA_OP_AUDIO_CONST, 0, 2.0, 0usize);
  let nRes: i32 = mediaGraphAddCallbackNode(gPtr, MEDIA_NODE_TRANSFORM, fnAddr(mediaNodeResampleCallback), 0, 0.0, 0usize);
  let nSnd: i32 = mediaGraphAddCallbackNode(gPtr, MEDIA_NODE_SINK, fnAddr(mediaNodeVirtioSndSinkCallback), 0, 0.0, sndDevPtr);
  mediaGraphConnect(gPtr, nSrc, nRes, p0, CAP_READ | CAP_WRITE, CAP_READ);
  mediaGraphConnect(gPtr, nRes, nSnd, p1, CAP_READ | CAP_WRITE, CAP_READ);

  if (mediaGraphTick(gPtr, 1000i64) != KERR_OK) return 2;
  if (virtioSndSimProcess(sndDevPtr) != 1) return 3;
  if (virtioSndHandleIrq(sndDevPtr, 0usize) != 1) return 4;
  for (let i: i32 = 0; i < 8; i++) {
    let s: f32 = load<f32>(sndSink + ((i * 4) as usize));
    if (s < (1.99f32) || s > (2.01f32)) return 5;
  }

  let fencePtr: usize = stdAlloc(sizeof(MediaTimelineFence));
  let fenceNotif: usize = stdAlloc(sizeof(Notification));
  notifInit(fenceNotif);
  mediaTimelineInit(fencePtr, 0i64);
  mediaTimelineBindNotif(fencePtr, fenceNotif, 1i64);
  mediaTimelineArmWait(fencePtr, 0usize, 5i64);
  if (mediaTimelineSignal(fencePtr, 0usize, 5i64) != KERR_OK) return 6;
  if (mediaTimelineIsReached(fencePtr, 5i64) != 1) return 7;
  if (notifTryPoll(fenceNotif, 1i64) != (1i64)) return 8;

  // QOI 4x4 round-trip
  let qSrc: usize = stdAlloc(64);
  let qDec: usize = stdAlloc(64);
  let qEnc: usize = stdAlloc(256);
  for (let i: i32 = 0; i < 16; i++) store<i32>(qSrc + ((i * 4) as usize), 0xFF224466 as i32);
  let encBytes: i32 = mediaQoiEncode(qSrc, 4, 4, qEnc, 256);
  if (encBytes <= 22) return 9;
  let qwPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let qhPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  if (mediaQoiDecode(qEnc, encBytes, qDec, 64, qwPtr, qhPtr) != 64) return 10;
  if (load<i32>(qDec) != (0xFF224466 as i32)) return 11;
  serialWrite("MEDIA-QEMU-GRAPH OK\n" as usize, 20);

  // 2. Retained Scene + RHI Zero-Copy Textured Composition + LFB BGRA Scanout
  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  presentSceneInitAt(scPtr, stdAlloc(presentSceneRequiredBytes(8, 4)), 8, 4);
  let tokA: i64 = 101i64;
  let tokB: i64 = 202i64;
  let sidA: i32 = presentSceneCreateSurface(scPtr, 8, 8, 32, PIX_FMT_RGBA8, tokA);
  let sidB: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tokB);
  let nidA: i32 = presentSceneCreateNode(scPtr, 0, tokA);
  let nidB: i32 = presentSceneCreateNode(scPtr, 0, tokB);
  presentSceneBindSurface(scPtr, nidA, sidA, tokA);
  presentSceneBindSurface(scPtr, nidB, sidB, tokB);
  presentSceneSetLayout(scPtr, nidA, tokA, 0, 0, 8, 8, 1, 255);
  presentSceneSetFlags(scPtr, nidA, tokA, SCENE_NODE_VISIBLE | SCENE_NODE_OPAQUE);
  presentSceneSetLayout(scPtr, nidB, tokB, 2, 2, 4, 4, 2, 255);
  presentSceneSetFlags(scPtr, nidB, tokB, SCENE_NODE_VISIBLE | SCENE_NODE_OPAQUE);

  let poolA: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufA: usize = stdAlloc(8 * 8 * 4);
  mediaPoolInitAt(poolA, stdAlloc(mediaPoolRequiredBytes(1)), 1, 256, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolA, 0, bufA, 256, 1);
  let sA: i32 = mediaPoolAcquireProduce(poolA);
  for (let i: i32 = 0; i < 64; i++) store<i32>(bufA + ((i * 4) as usize), 0xFF0000FF as i32); // RGBA Red
  mediaPoolCommitProduce(poolA, sA, 100i64, 1, 1);

  let poolB: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufB: usize = stdAlloc(4 * 4 * 4);
  mediaPoolInitAt(poolB, stdAlloc(mediaPoolRequiredBytes(1)), 1, 64, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolB, 0, bufB, 64, 2);
  let sB: i32 = mediaPoolAcquireProduce(poolB);
  for (let i: i32 = 0; i < 16; i++) store<i32>(bufB + ((i * 4) as usize), 0xFF00FF00 as i32); // RGBA Green
  mediaPoolCommitProduce(poolB, sB, 100i64, 1, 1);

  let dstFb: usize = stdAlloc(8 * 8 * 4);
  let compPtr: usize = stdAlloc(sizeof(PresentCompositor));
  presentCompositorInit(compPtr, scPtr, 0usize, dstFb, 8, 8, 32, 0xFF000000 as i32, 0usize);
  presentCompositorCommitSurface(compPtr, sidA, tokA, poolA, sA, 0usize);
  presentCompositorCommitSurface(compPtr, sidB, tokB, poolB, sB, 0usize);

  let devPtr: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 8, 8);
  gfxBindColorTarget(devPtr, dstFb, 8, 8);
  let g2d: usize = gfx2dCreate(devPtr, 16);
  if (presentCompositorComposeGfx(compPtr, devPtr, g2d, 16666667i64) != 1) return 12;
  gfxSoftSubmit(devPtr, gfx2dEncoder(g2d));
  if (load<i32>(dstFb) != (0xFF0000FF as i32)) return 13;
  if (load<i32>(dstFb + (((3 * 8 + 3) * 4) as usize)) != (0xFF00FF00 as i32)) return 14;

  // Flush RGBA8 framebuffer through LFB scanout adapter (isBgra=1 -> Red 0xFF0000FF becomes 0xFFFF0000)
  let lfbMem: usize = stdAlloc(8 * 8 * 4);
  let lfbTgt: usize = stdAlloc(sizeof(ScanoutLfbTarget));
  presentScanoutLfbInit(lfbTgt, lfbMem, 32, 1);
  let saPtr: usize = stdAlloc(sizeof(CompositorScanoutArgs));
  let sa: CompositorScanoutArgs = (saPtr as CompositorScanoutArgs);
  sa.ctxPtr = lfbTgt;
  sa.dstPtr = dstFb;
  sa.width = 8;
  sa.height = 8;
  sa.strideBytes = 32;
  sa.frameSeq = 1;
  if (presentScanoutLfbCallback(saPtr) != KERR_OK) return 15;
  if (load<i32>(lfbMem) != (0xFFFF0000 as i32)) return 16;
  serialWrite("MEDIA-QEMU-COMPOSITOR OK\n" as usize, 25);

  // 3. VirtIO-Input MMIO v2 -> PresentInputRouter hit-test & focus-isolated routing
  let inMmio: usize = stdAlloc(512);
  virtioInputSimSetup(inMmio, 16);
  let inDev: usize = stdAlloc(sizeof(VirtioInputDev));
  if (virtioInputInitAt(inDev, inMmio, stdAlloc(virtioInputRingBytes(16)), 16) != KERR_OK) return 17;

  let rtrPtr: usize = stdAlloc(sizeof(PresentInputRouter));
  presentInputRouterInitAt(rtrPtr, stdAlloc(presentInputRouterRequiredBytes(4)), 4);
  let epA: usize = 0x1000 as usize;
  let epB: usize = 0x2000 as usize;
  presentInputRegisterRoute(rtrPtr, tokA, epA);
  presentInputRegisterRoute(rtrPtr, tokB, epB);

  virtioInputSimPushRaw(inDev, VIRTIO_EV_ABS, VIRTIO_ABS_X, 3);
  virtioInputSimPushRaw(inDev, VIRTIO_EV_ABS, VIRTIO_ABS_Y, 3);
  virtioInputSimPushRaw(inDev, VIRTIO_EV_KEY, VIRTIO_BTN_LEFT, 1);

  let evPtr: usize = stdAlloc(sizeof(PresentInputEvent));
  let ev: PresentInputEvent = (evPtr as PresentInputEvent);
  if (virtioInputPollPresentEvent(inDev, evPtr, 5000i64) != 1) return 18;
  if (ev.kind != INPUT_EV_POINTER_DOWN) return 19;

  let outNid: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outTok: ptr<i64> = stdAlloc(8) as ptr<i64>;
  let outLx: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outLy: ptr<i32> = stdAlloc(4) as ptr<i32>;
  if (presentInputRouteEvent(rtrPtr, scPtr, evPtr, outNid, outTok, outLx, outLy) != epB) return 20;
  if (outLx[0] != 1 || outLy[0] != 1) return 21;

  virtioInputSimPushRaw(inDev, VIRTIO_EV_KEY, 65, 1);
  if (virtioInputPollPresentEvent(inDev, evPtr, 6000i64) != 1) return 22;
  if (ev.kind != INPUT_EV_KEY_DOWN) return 23;
  if (presentInputRouteEvent(rtrPtr, scPtr, evPtr, outNid, outTok, outLx, outLy) != epB) return 24;
  serialWrite("MEDIA-QEMU-INPUT OK\n" as usize, 20);

  serialWrite("MEDIA-QEMU-ALL OK\n" as usize, 18);
  return 0;
}

export function main(): i32 {
  return kernelMain();
}

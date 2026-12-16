// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive Verification Suite for Capability-Based Zero-Copy Multimedia & Presentation Architecture.
// Covers:
//   Layer 1: std/media/{format,clock,pool,graph} (Sysmem negotiation, vsync clock, 1-to-2 zero-copy fan-out, DAG + attenuation)
//   Layer 2: std/present/{scene,compositor} + std/gfx/rhi (view-token KERR_PERM, Z-order alpha blend, damage skip, RHI VMO/pool target)
//   Layer 3: std/sys/servers/{media_server,compositor_server} (CSpace attenuation, zero-copy VMO commit, release Notification fences)

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_AGAIN,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_OK,
  KERR_PERM,
  MM_READ,
  MM_WRITE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import { ArchHal } from "../std/sys/arch/hal";
import { WasmSimHalState, provideWasmSimHal } from "../std/sys/arch/wasm_sim";
import {
  CAP_ALL,
  CAP_DERIVE,
  CAP_MAP,
  CAP_READ,
  CAP_SEND,
  CAP_WRITE,
} from "../std/sys/cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_IORING,
  CAP_OBJ_NOTIFICATION,
  CAP_OBJ_VMO,
  capObjAlloc,
} from "../std/sys/cap/objects";
import {
  IORING_OP_COMP_COMPOSE,
  IORING_OP_MEDIA_RELEASE,
  IORING_OP_MEDIA_SUBMIT,
  IoCqe,
  IoSqe,
  ioRingInitAt,
  ioRingPopCqe,
  ioRingPushSqe,
  ioRingRequiredBytes,
} from "../std/sys/io/io_uring";
import {
  CSpace,
  CapSlot,
  cspaceInitAt,
  cspaceLookup,
  cspaceMint,
  cspaceRequiredBytes,
} from "../std/sys/cap/cspace";
import { vmoCreate, vmoDestroy, vmoPhysAt, vmoRead, vmoWrite } from "../std/sys/mm/vmo";
import { microThreadSpawn } from "../std/sys/micro/sched";
import {
  Endpoint,
  IpcMessage,
  Notification,
  ipcCall,
  ipcEndpointInit,
  ipcRecv,
  notifInit,
  notifTryPoll,
} from "../std/sys/micro/ipc";
import {
  KernelConfig,
  MEM_KIND_RAM,
  kernelConfigAddRegion,
  kernelConfigDefaultBufferAt,
  kernelConfigRequiredBytes,
} from "../std/sys/config/config";
import { registryResolve } from "../std/sys/config/registry";
import { MicroKernel, kernelGetLastBooted, provideMicroKernel } from "../std/sys/config/boot";

import {
  AUD_FMT_F32,
  AUD_FMT_S16,
  MEDIA_KIND_AUDIO,
  MEDIA_KIND_VIDEO,
  MediaConstraints,
  MediaFormat,
  PIX_FMT_BGRA8,
  PIX_FMT_RGBA8,
  mediaConstraintsNegotiate,
  mediaFmtBit,
  mediaFormatTotalBytes,
} from "../std/media/format";
import {
  MediaClock,
  mediaClockAdvance,
  mediaClockInit,
  mediaClockNextVsync,
  mediaClockSetRate,
  mediaClockStepFrame,
} from "../std/media/clock";
import {
  MediaBufferPool,
  MediaBufferSlot,
  SLOT_FREE,
  mediaPoolAcquireConsume,
  mediaPoolAcquireProduce,
  mediaPoolAttachSlot,
  mediaPoolCommitProduce,
  mediaPoolInitAt,
  mediaPoolReleaseConsume,
  mediaPoolRequiredBytes,
  mediaPoolSlotPtr,
} from "../std/media/pool";
import {
  MEDIA_NODE_MIXER,
  MEDIA_NODE_PRODUCER,
  MEDIA_NODE_SINK,
  MEDIA_NODE_TRANSFORM,
  MEDIA_OP_AUDIO_CONST,
  MEDIA_OP_AUDIO_GAIN,
  MEDIA_OP_AUDIO_MIX,
  MEDIA_OP_NONE,
  MEDIA_OP_NV12_TO_RGBA8,
  MEDIA_OP_RGBA8_TO_NV12,
  MEDIA_OP_VIDEO_COPY,
  MEDIA_OP_VIDEO_FILL,
  MediaGraph,
  MediaNode,
  MediaNodeCallArgs,
  mediaGraphAddCallbackNode,
  mediaGraphAddNode,
  mediaGraphCompile,
  mediaGraphConnect,
  mediaGraphEdgePtr,
  mediaGraphInitAt,
  mediaGraphRequiredBytes,
  mediaGraphTick,
} from "../std/media/graph";
import {
  PresentScene,
  SCENE_NODE_OPAQUE,
  SCENE_NODE_VISIBLE,
  presentSceneAttachView,
  presentSceneBindSurface,
  presentSceneCreateNode,
  presentSceneCreateSurface,
  presentSceneInitAt,
  presentSceneRequiredBytes,
  presentSceneSetFlags,
  presentSceneSetLayout,
  presentSceneWorldPos,
} from "../std/present/scene";
import {
  PresentCompositor,
  presentCompositorCommitSurface,
  presentCompositorComposeFrame,
  presentCompositorComposeGfx,
  presentCompositorImportSurfaceTexture,
  presentCompositorInit,
} from "../std/present/compositor";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_POINTER_DOWN,
  INPUT_EV_POINTER_MOVE,
  PresentInputEvent,
  PresentInputRouter,
  presentInputHitTest,
  presentInputRegisterRoute,
  presentInputRouteEvent,
  presentInputRouterInitAt,
  presentInputRouterRequiredBytes,
} from "../std/present/input";
import {
  GFX_BACKEND_SOFT,
  GFX_BUF_VERTEX,
  GfxTexture,
  gfxBindColorTarget,
  gfxCreateDevice,
  gfxDeviceGetTexture,
  gfxImportExternalBuffer,
} from "../std/gfx/rhi";
import { gfx2dBegin, gfx2dCreate, gfx2dEncoder, gfx2dFillRect, gfx2dFlush } from "../std/gfx/gfx2d";
import { gfxSoftSubmit } from "../std/gfx/backend_soft";
import {
  MEDIA_SVC_ATTACH_VMO,
  MEDIA_SVC_DERIVE_CONSUMER,
  MEDIA_SVC_RELEASE_SLOT,
  MEDIA_SVC_STATS,
  MEDIA_SVC_SUBMIT_SLOT,
  mediaServerHandleIpcOnce,
  mediaServerInitAt,
  mediaServerProcessIoRing,
  mediaServerRegister,
  mediaServerRequiredBytes,
  mediaServerSetIoRing,
} from "../std/sys/servers/media_server";
import {
  COMP_SVC_COMMIT_VMO,
  COMP_SVC_COMPOSE,
  COMP_SVC_CREATE_SURFACE,
  COMP_SVC_REGISTER_INPUT,
  COMP_SVC_SET_LAYOUT,
  COMP_SVC_STATS,
  CompositorScanoutArgs,
  compositorServerDispatchInput,
  compositorServerHandleIpcOnce,
  compositorServerInitAt,
  compositorServerPoolSlotsRequiredBytes,
  compositorServerPoolsRequiredBytes,
  compositorServerProcessIoRing,
  compositorServerRegister,
  compositorServerRequiredBytes,
  compositorServerSetInputRouter,
  compositorServerSetIoRing,
  compositorServerSetScanout,
} from "../std/sys/servers/compositor_server";
import {
  VIRTIO_ABS_X,
  VIRTIO_ABS_Y,
  VIRTIO_BTN_LEFT,
  VIRTIO_EV_ABS,
  VIRTIO_EV_KEY,
  VIRTIO_EV_SYN,
  VirtioInputDev,
  virtioInputInitAt,
  virtioInputPollPresentEvent,
  virtioInputRingBytes,
  virtioInputSimPushRaw,
  virtioInputSimSetup,
} from "../std/sys/drv/virtio_input";
import {
  VIRTIO_SND_PCM_FMT_FLOAT,
  VirtioSndDev,
  virtioSndAttachSimSink,
  virtioSndHandleIrq,
  virtioSndInitAt,
  virtioSndRingBytes,
  virtioSndSetIrqNotif,
  virtioSndSimProcess,
  virtioSndSimSetup,
} from "../std/sys/drv/virtio_snd";
import {
  ScanoutLfbTarget,
  presentScanoutLfbCallback,
  presentScanoutLfbInit,
} from "../std/present/scanout";
import {
  mediaAdpcmDecode,
  mediaAdpcmEncode,
  mediaAudioRemixF32,
  mediaDeltaVideoDecode,
  mediaDeltaVideoEncode,
  mediaNodeResampleCallback,
  mediaNodeVirtioSndSinkCallback,
  mediaQoiDecode,
  mediaQoiEncode,
  mediaWavParseHeader,
  mediaWavWriteHeader,
} from "../std/media/codecs";
import {
  MediaTimelineFence,
  mediaTimelineArmWait,
  mediaTimelineBindGpuHandle,
  mediaTimelineBindNotif,
  mediaTimelineInit,
  mediaTimelineIsReached,
  mediaTimelineSignal,
  mediaTimelineValue,
} from "../std/media/sync";

function klog(msg: ptr<u8>, len: i32): void {
  host_print(msg as usize, len);
  let nl: usize = stdAlloc(4);
  store<u8>(nl, 10 as u8);
  host_print(nl, 1);
}

fn failStep(code: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 70 as u8);  // 'F'
  store<u8>(buf + 1, 65 as u8);  // 'A'
  store<u8>(buf + 2, 73 as u8);  // 'I'
  store<u8>(buf + 3, 76 as u8);  // 'L'
  store<u8>(buf + 4, 32 as u8);  // ' '
  let d2: i32 = (code / 100) % 10;
  let d1: i32 = (code / 10) % 10;
  let d0: i32 = code % 10;
  store<u8>(buf + 5, (48 + d2) as u8);
  store<u8>(buf + 6, (48 + d1) as u8);
  store<u8>(buf + 7, (48 + d0) as u8);
  store<u8>(buf + 8, 10 as u8);
  host_print(buf, 9);
  return code;
}

@Provide
fn provideMediaKernelConfig(): KernelConfig {
  let cfgBytes: i32 = kernelConfigRequiredBytes(4, 2);
  let cfgMem: usize = stdAlloc(cfgBytes);
  let cfgPtr: usize = kernelConfigDefaultBufferAt(cfgMem, 4, 2);
  let cfg: KernelConfig = changetype<KernelConfig>(cfgPtr);

  let ramBytes: usize = 512 * 1024;
  let ramBase: usize = alignUpPage(stdAlloc((ramBytes as i32) + 4096));
  kernelConfigAddRegion(cfgPtr, ramBase, ramBytes, MEM_KIND_RAM, MM_READ | MM_WRITE);

  cfg.sched.smpCores = 1;
  cfg.sched.maxThreads = 16;
  cfg.caps.maxObjects = 128;
  cfg.caps.maxCdtNodes = 256;
  cfg.caps.defaultCSpaceSlots = 32;
  cfg.ioRing.defaultSqPow2 = 8;
  cfg.ioRing.defaultCqPow2 = 8;
  cfg.ioRing.maxRegBufs = 4;
  return cfg;
}

@Provide
fn provideMediaBootKernel(cfg: KernelConfig, hal: ArchHal): MicroKernel {
  return provideMicroKernel(cfg, hal);
}

// --- Test 1: Format negotiation & Vsync clock ---
function testLayer1FormatAndClock(): i32 {
  let caPtr: usize = stdAlloc(sizeof(MediaConstraints));
  let cbPtr: usize = stdAlloc(sizeof(MediaConstraints));
  let fmtPtr: usize = stdAlloc(sizeof(MediaFormat));
  let ca: MediaConstraints = changetype<MediaConstraints>(caPtr);
  let cb: MediaConstraints = changetype<MediaConstraints>(cbPtr);
  let fmt: MediaFormat = changetype<MediaFormat>(fmtPtr);

  ca.kind = MEDIA_KIND_VIDEO;
  ca.fmtMask = mediaFmtBit(PIX_FMT_RGBA8) | mediaFmtBit(PIX_FMT_BGRA8);
  ca.minWidth = 640; ca.maxWidth = 1920;
  ca.minHeight = 480; ca.maxHeight = 1080;
  ca.alignBytes = 16;

  cb.kind = MEDIA_KIND_VIDEO;
  cb.fmtMask = mediaFmtBit(PIX_FMT_BGRA8);
  cb.minWidth = 1280; cb.maxWidth = 3840;
  cb.minHeight = 720; cb.maxHeight = 2160;
  cb.alignBytes = 64;

  if (mediaConstraintsNegotiate(caPtr, cbPtr, fmtPtr) != KERR_OK) return failStep(101);
  if (fmt.pixelOrAudioFmt != PIX_FMT_BGRA8) return failStep(102);
  if (fmt.width != 1280 || fmt.height != 720 || fmt.alignBytes != 64) return failStep(103);
  if (fmt.strideBytes != 5120 || mediaFormatTotalBytes(fmtPtr) != 5120 * 720) return failStep(104);

  // Incompatible constraints must fail
  cb.fmtMask = mediaFmtBit(PIX_FMT_RGBA8);
  ca.fmtMask = mediaFmtBit(PIX_FMT_BGRA8);
  if (mediaConstraintsNegotiate(caPtr, cbPtr, fmtPtr) != KERR_INVAL) return failStep(105);

  // Audio negotiation check
  ca.kind = MEDIA_KIND_AUDIO;
  ca.fmtMask = mediaFmtBit(AUD_FMT_F32);
  ca.minSampleRate = 44100; ca.maxSampleRate = 48000;
  ca.channels = 2;
  cb.kind = MEDIA_KIND_AUDIO;
  cb.fmtMask = mediaFmtBit(AUD_FMT_F32) | mediaFmtBit(AUD_FMT_S16);
  cb.minSampleRate = 48000; cb.maxSampleRate = 96000;
  cb.channels = 2;
  if (mediaConstraintsNegotiate(caPtr, cbPtr, fmtPtr) != KERR_OK) return failStep(106);
  if (fmt.sampleRate != 48000 || fmt.channels != 2) return failStep(107);

  // Vsync clock check
  let clkPtr: usize = stdAlloc(sizeof(MediaClock));
  if (mediaClockInit(clkPtr, 1000000 as i64, 16666667 as i64) != KERR_OK) return failStep(108);
  let clk: MediaClock = changetype<MediaClock>(clkPtr);
  if (mediaClockNextVsync(clkPtr) != (1000000 + 16666667) as i64) return failStep(109);
  mediaClockAdvance(clkPtr, 5000000 as i64);
  if (clk.nowNs != (6000000 as i64)) return failStep(110);
  mediaClockSetRate(clkPtr, 2, 1);
  mediaClockAdvance(clkPtr, 1000000 as i64);
  if (clk.nowNs != (8000000 as i64)) return failStep(111);
  if (mediaClockStepFrame(clkPtr) != (1 as i64)) return failStep(112);

  klog("LAYER 1 FORMAT+CLOCK OK" as ptr<u8>, 23);
  return 0;
}

// --- Test 2: Zero-copy pool & 1-to-2 fan-out fence discipline ---
function testLayer1PoolAndFanout(): i32 {
  let poolPtr: usize = stdAlloc(sizeof(MediaBufferPool));
  let slotsMem: usize = stdAlloc(mediaPoolRequiredBytes(1));
  if (mediaPoolInitAt(poolPtr, slotsMem, 1, 64, MEDIA_KIND_VIDEO) == 0) return failStep(201);

  let buf0: usize = stdAlloc(64);
  if (mediaPoolAttachSlot(poolPtr, 0, buf0, 64, 10) != KERR_OK) return failStep(202);

  let s0: i32 = mediaPoolAcquireProduce(poolPtr);
  if (s0 != 0) return failStep(203);
  store<i32>(buf0, 0x11223344);

  // Commit with 2 fan-out consumers
  if (mediaPoolCommitProduce(poolPtr, s0, 500 as i64, 2, 1) != KERR_OK) return failStep(204);

  // Producer cannot acquire another slot while this single slot is in flight
  if (mediaPoolAcquireProduce(poolPtr) != KERR_NOSPC) return failStep(205);

  // Both consumers get the exact same zero-copy pointer
  let c0Ptr: usize = mediaPoolAcquireConsume(poolPtr, s0);
  let c1Ptr: usize = mediaPoolAcquireConsume(poolPtr, s0);
  if (c0Ptr != buf0 || c1Ptr != buf0 || load<i32>(c1Ptr) != 0x11223344) return failStep(206);

  // First release must NOT free the slot (returns 0)
  if (mediaPoolReleaseConsume(poolPtr, s0) != 0) return failStep(207);
  if (mediaPoolAcquireProduce(poolPtr) != KERR_NOSPC) return failStep(208);

  // Second release frees the slot (returns 1)
  if (mediaPoolReleaseConsume(poolPtr, s0) != 1) return failStep(209);
  if (changetype<MediaBufferSlot>(mediaPoolSlotPtr(poolPtr, s0)).state != SLOT_FREE) {
    return failStep(210);
  }
  if (mediaPoolAcquireProduce(poolPtr) != 0) return failStep(211);

  klog("LAYER 1 POOL+FANOUT OK" as ptr<u8>, 22);
  return 0;
}

// --- Test 3: Graph DAG, cycle rejection, attenuation, audio mix + video copy ---
function testLayer1Graph(): i32 {
  let gBytes: i32 = mediaGraphRequiredBytes(8, 8);
  let gPtr: usize = stdAlloc(sizeof(MediaGraph));
  if (mediaGraphInitAt(gPtr, stdAlloc(gBytes), 8, 8) == 0) return failStep(301);

  // Audio pools (4 f32 samples = 16 bytes, 2 slots each)
  let pA: usize = stdAlloc(sizeof(MediaBufferPool));
  let pB: usize = stdAlloc(sizeof(MediaBufferPool));
  let pG: usize = stdAlloc(sizeof(MediaBufferPool));
  let pM: usize = stdAlloc(sizeof(MediaBufferPool));
  mediaPoolInitAt(pA, stdAlloc(mediaPoolRequiredBytes(2)), 2, 16, MEDIA_KIND_AUDIO);
  mediaPoolInitAt(pB, stdAlloc(mediaPoolRequiredBytes(2)), 2, 16, MEDIA_KIND_AUDIO);
  mediaPoolInitAt(pG, stdAlloc(mediaPoolRequiredBytes(2)), 2, 16, MEDIA_KIND_AUDIO);
  mediaPoolInitAt(pM, stdAlloc(mediaPoolRequiredBytes(2)), 2, 16, MEDIA_KIND_AUDIO);
  for (let i: i32 = 0; i < 2; i++) {
    mediaPoolAttachSlot(pA, i, stdAlloc(16), 16, i);
    mediaPoolAttachSlot(pB, i, stdAlloc(16), 16, i);
    mediaPoolAttachSlot(pG, i, stdAlloc(16), 16, i);
    mediaPoolAttachSlot(pM, i, stdAlloc(16), 16, i);
  }

  let nSrc0: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_PRODUCER, MEDIA_OP_AUDIO_CONST, 0, 2.0, 0 as usize);
  let nSrc1: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_PRODUCER, MEDIA_OP_AUDIO_CONST, 0, 3.0, 0 as usize);
  let nGain: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_TRANSFORM, MEDIA_OP_AUDIO_GAIN, 0, 0.5, 0 as usize);
  let nMix: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_MIXER, MEDIA_OP_AUDIO_MIX, 0, 1.0, 0 as usize);
  let sinkOut: usize = stdAlloc(16);
  let nSink: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_SINK, MEDIA_OP_NONE, 16, 0.0, sinkOut);

  // Rights non-amplification & consumer write-denial check
  if (mediaGraphConnect(gPtr, nSrc0, nGain, pA, CAP_READ | CAP_WRITE, CAP_READ | CAP_WRITE) != KERR_PERM) {
    return failStep(302);
  }
  if (mediaGraphConnect(gPtr, nSrc0, nGain, pA, CAP_READ, CAP_READ | CAP_MAP) != KERR_PERM) {
    return failStep(303);
  }

  // Connect valid attenuated edges:
  // src0 (2.0) -> gain (x0.5 = 1.0) -> mix (+ src1 3.0 = 4.0) -> sink
  if (mediaGraphConnect(gPtr, nSrc0, nGain, pA, CAP_READ | CAP_WRITE, CAP_READ) < 0) return failStep(304);
  if (mediaGraphConnect(gPtr, nGain, nMix, pG, CAP_READ | CAP_WRITE, CAP_READ) < 0) return failStep(305);
  if (mediaGraphConnect(gPtr, nSrc1, nMix, pB, CAP_READ | CAP_WRITE, CAP_READ) < 0) return failStep(306);
  if (mediaGraphConnect(gPtr, nMix, nSink, pM, CAP_READ | CAP_WRITE, CAP_READ) < 0) return failStep(307);

  if (mediaGraphCompile(gPtr) != KERR_OK) return failStep(308);
  if (mediaGraphTick(gPtr, 1000 as i64) != KERR_OK) return failStep(309);
  for (let i: i32 = 0; i < 4; i++) {
    let val: f32 = load<f32>(sinkOut + ((i * 4) as usize));
    if (val < (3.99 as f32) || val > (4.01 as f32)) return failStep(310);
  }

  // Video fill -> copy -> sink verification
  let gVidPtr: usize = stdAlloc(sizeof(MediaGraph));
  mediaGraphInitAt(gVidPtr, stdAlloc(mediaGraphRequiredBytes(4, 4)), 4, 4);
  let pV0: usize = stdAlloc(sizeof(MediaBufferPool));
  let pV1: usize = stdAlloc(sizeof(MediaBufferPool));
  mediaPoolInitAt(pV0, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_VIDEO);
  mediaPoolInitAt(pV1, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(pV0, 0, stdAlloc(16), 16, 0);
  mediaPoolAttachSlot(pV1, 0, stdAlloc(16), 16, 1);

  let vFill: i32 = mediaGraphAddNode(gVidPtr, MEDIA_NODE_PRODUCER, MEDIA_OP_VIDEO_FILL, 0xFF00AA55 as i32, 0.0, 0 as usize);
  let vCopy: i32 = mediaGraphAddNode(gVidPtr, MEDIA_NODE_TRANSFORM, MEDIA_OP_VIDEO_COPY, 0, 0.0, 0 as usize);
  let vOut: usize = stdAlloc(16);
  let vSink: i32 = mediaGraphAddNode(gVidPtr, MEDIA_NODE_SINK, MEDIA_OP_NONE, 16, 0.0, vOut);
  mediaGraphConnect(gVidPtr, vFill, vCopy, pV0, CAP_READ | CAP_WRITE, CAP_READ);
  mediaGraphConnect(gVidPtr, vCopy, vSink, pV1, CAP_READ | CAP_WRITE, CAP_READ);
  if (mediaGraphTick(gVidPtr, 2000 as i64) != KERR_OK) return failStep(311);
  if (load<i32>(vOut) != (0xFF00AA55 as i32)) return failStep(312);

  // Cycle rejection check on a separate cyclic graph
  let gCycPtr: usize = stdAlloc(sizeof(MediaGraph));
  mediaGraphInitAt(gCycPtr, stdAlloc(mediaGraphRequiredBytes(4, 4)), 4, 4);
  let c0: i32 = mediaGraphAddNode(gCycPtr, MEDIA_NODE_TRANSFORM, MEDIA_OP_NONE, 0, 0.0, 0 as usize);
  let c1: i32 = mediaGraphAddNode(gCycPtr, MEDIA_NODE_TRANSFORM, MEDIA_OP_NONE, 0, 0.0, 0 as usize);
  mediaGraphConnect(gCycPtr, c0, c1, pV0, CAP_READ | CAP_WRITE, CAP_READ);
  mediaGraphConnect(gCycPtr, c1, c0, pV1, CAP_READ | CAP_WRITE, CAP_READ);
  if (mediaGraphCompile(gCycPtr) != KERR_INVAL) return failStep(313);

  klog("LAYER 1 GRAPH OK" as ptr<u8>, 16);
  return 0;
}

// --- Test 4: Layer 2 Scene Graph + Compositor + RHI Zero-Copy Bridge ---
function testLayer2SceneAndCompositor(): i32 {
  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  let scMem: usize = stdAlloc(presentSceneRequiredBytes(8, 4));
  if (presentSceneInitAt(scPtr, scMem, 8, 4) == 0) return failStep(401);

  let tokA: i64 = 101 as i64;
  let tokB: i64 = 202 as i64;
  let sidA: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tokA);
  let sidB: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tokB);
  let nidA: i32 = presentSceneCreateNode(scPtr, 0, tokA);
  let nidB: i32 = presentSceneCreateNode(scPtr, 0, tokB);
  if (sidA < 0 || sidB < 0 || nidA < 0 || nidB < 0) return failStep(402);

  // Capability/token isolation: tokB cannot mutate tokA's node or bind tokA's surface
  if (presentSceneSetLayout(scPtr, nidA, tokB, 0, 0, 4, 4, 1, 255) != KERR_PERM) {
    return failStep(403);
  }
  if (presentSceneBindSurface(scPtr, nidA, sidA, tokB) != KERR_PERM) return failStep(404);

  if (presentSceneBindSurface(scPtr, nidA, sidA, tokA) != KERR_OK) return failStep(405);
  if (presentSceneBindSurface(scPtr, nidB, sidB, tokB) != KERR_OK) return failStep(406);
  if (presentSceneSetLayout(scPtr, nidA, tokA, 0, 0, 4, 4, 1, 255) != KERR_OK) return failStep(407);
  if (presentSceneSetFlags(scPtr, nidA, tokA, SCENE_NODE_VISIBLE | SCENE_NODE_OPAQUE) != KERR_OK) {
    return failStep(408);
  }
  if (presentSceneSetLayout(scPtr, nidB, tokB, 1, 1, 2, 2, 2, 255) != KERR_OK) return failStep(409);

  // Pool A uses RHI gfxBindColorTarget + gfx2d to render directly into slot 0 zero-copy!
  let poolA: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufA: usize = stdAlloc(64);
  mediaPoolInitAt(poolA, stdAlloc(mediaPoolRequiredBytes(1)), 1, 64, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolA, 0, bufA, 64, 1);

  let sA: i32 = mediaPoolAcquireProduce(poolA);
  let devPtr: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 4, 4);
  if (gfxBindColorTarget(devPtr, bufA, 4, 4) != 0) return failStep(410);
  if (gfxImportExternalBuffer(devPtr, GFX_BUF_VERTEX, bufA, 64) <= 0) return failStep(411);
  let g2d: usize = gfx2dCreate(devPtr, 4);
  // Clear to opaque red: R=255, G=0, B=0, A=255 -> 0xFF0000FF
  gfx2dBegin(g2d, 0xFF0000FF as i32);
  gfx2dFillRect(g2d, 0.0 as f32, 0.0 as f32, 4.0 as f32, 4.0 as f32, 1.0 as f32, 0.0 as f32, 0.0 as f32, 1.0 as f32);
  gfx2dFlush(g2d);
  gfxSoftSubmit(devPtr, gfx2dEncoder(g2d));
  mediaPoolCommitProduce(poolA, sA, 100 as i64, 1, 1);

  // Pool B has semi-transparent green (A=128, G=255 -> 0x8000FF00)
  let poolB: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufB: usize = stdAlloc(64);
  mediaPoolInitAt(poolB, stdAlloc(mediaPoolRequiredBytes(1)), 1, 64, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolB, 0, bufB, 64, 2);
  let sB: i32 = mediaPoolAcquireProduce(poolB);
  for (let i: i32 = 0; i < 16; i++) {
    store<i32>(bufB + ((i * 4) as usize), 0x8000FF00 as i32);
  }
  mediaPoolCommitProduce(poolB, sB, 100 as i64, 1, 1);

  let dstFb: usize = stdAlloc(64);
  let clkPtr: usize = stdAlloc(sizeof(MediaClock));
  mediaClockInit(clkPtr, 0 as i64, 16666667 as i64);
  let compPtr: usize = stdAlloc(sizeof(PresentCompositor));
  if (presentCompositorInit(compPtr, scPtr, clkPtr, dstFb, 4, 4, 16, 0xFF000000 as i32, 0 as usize) != KERR_OK) {
    return failStep(412);
  }

  if (presentCompositorCommitSurface(compPtr, sidA, tokA, poolA, sA, 0 as usize) != KERR_OK) return failStep(413);
  if (presentCompositorCommitSurface(compPtr, sidB, tokB, poolB, sB, 0 as usize) != KERR_OK) return failStep(414);

  if (presentCompositorComposeFrame(compPtr, 16666667 as i64) != 1) return failStep(415);

  // Pixel (0,0) is only surface A (opaque red: R=255, G=0, B=0, A=255)
  let px00: i32 = load<i32>(dstFb);
  if ((px00 & 255) < 250 || ((px00 >> 8) & 255) > 5) return failStep(416);

  // Pixel (1,1) is surface B (50% green) alpha-blended over surface A (red) -> R ~ 127, G ~ 128
  let px11: i32 = load<i32>(dstFb + ((5 * 4) as usize));
  let r11: i32 = px11 & 255;
  let g11: i32 = (px11 >> 8) & 255;
  if (r11 < 110 || r11 > 145 || g11 < 110 || g11 > 145) return failStep(417);

  // Clean frame with no new damage must skip composition
  if (presentCompositorComposeFrame(compPtr, 33333334 as i64) != 0) return failStep(418);
  let comp: PresentCompositor = changetype<PresentCompositor>(compPtr);
  if (comp.framesComposed != (1 as i64) || comp.framesSkipped != (1 as i64)) return failStep(419);

  klog("LAYER 2 SCENE+COMPOSITOR OK" as ptr<u8>, 28);
  return 0;
}

// --- Test 5: Layer 3 Microkernel Capability Servers (media_server + compositor_server) ---
function testLayer3Servers(mk: MicroKernel): i32 {
  let schedPtr: usize = mk.schedPtr;
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let regPtr: usize = mk.registryPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  let csMed: usize = stdAlloc(sizeof(CSpace));
  let csComp: usize = stdAlloc(sizeof(CSpace));
  let csAppA: usize = stdAlloc(sizeof(CSpace));
  let csAppB: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csMed, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csComp, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csAppA, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csAppB, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);

  let tMed: i32 = microThreadSpawn(schedPtr, 0, 22, 0 as usize, csMed);
  let tComp: i32 = microThreadSpawn(schedPtr, 0, 24, 0 as usize, csComp);
  let tAppA: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csAppA);
  let tAppB: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csAppB);
  if (tMed < 0 || tComp < 0 || tAppA < 0 || tAppB < 0) return failStep(501);

  let medEpPtr: usize = stdAlloc(sizeof(Endpoint));
  let compEpPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(medEpPtr);
  ipcEndpointInit(compEpPtr);
  let medEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, medEpPtr, 0 as i64, 0 as i64);
  let compEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, compEpPtr, 0 as i64, 0 as i64);
  let medEpCap: i32 = cspaceMint(csMed, CAP_OBJ_ENDPOINT, medEpId, CAP_ALL, 1 as i64);
  let compEpCap: i32 = cspaceMint(csComp, CAP_OBJ_ENDPOINT, compEpId, CAP_ALL, 2 as i64);

  // Contiguous VMOs for display, media pool slot, and two isolated client surfaces
  let dispVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let medVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let appAVmo0: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let appAVmo1: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let appBVmo0: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  if (dispVmo == 0 || medVmo == 0 || appAVmo0 == 0 || appAVmo1 == 0 || appBVmo0 == 0) {
    return failStep(502);
  }

  let dispVmoId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, dispVmo, 0 as i64, 0 as i64);
  let medVmoId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, medVmo, 0 as i64, 0 as i64);
  let appAVmo0Id: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, appAVmo0, 0 as i64, 0 as i64);
  let appAVmo1Id: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, appAVmo1, 0 as i64, 0 as i64);
  let appBVmo0Id: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, appBVmo0, 0 as i64, 0 as i64);

  let dispVmoCap: i32 = cspaceMint(csComp, CAP_OBJ_VMO, dispVmoId, CAP_READ | CAP_WRITE, 0 as i64);
  let appAMedCap: i32 = cspaceMint(csAppA, CAP_OBJ_VMO, medVmoId, CAP_READ | CAP_WRITE | CAP_DERIVE | CAP_MAP, 0 as i64);
  let appACap0: i32 = cspaceMint(csAppA, CAP_OBJ_VMO, appAVmo0Id, CAP_ALL, 0 as i64);
  let appACap1: i32 = cspaceMint(csAppA, CAP_OBJ_VMO, appAVmo1Id, CAP_ALL, 0 as i64);
  let appBCap0: i32 = cspaceMint(csAppB, CAP_OBJ_VMO, appBVmo0Id, CAP_ALL, 0 as i64);

  // Release Notifications for fence verification
  let notifMedPtr: usize = stdAlloc(sizeof(Notification));
  let notifAppAPtr: usize = stdAlloc(sizeof(Notification));
  notifInit(notifMedPtr);
  notifInit(notifAppAPtr);
  let notifMedId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_NOTIFICATION, notifMedPtr, 0 as i64, 0 as i64);
  let notifAppAId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_NOTIFICATION, notifAppAPtr, 0 as i64, 0 as i64);
  let notifMedCap: i32 = cspaceMint(csAppA, CAP_OBJ_NOTIFICATION, notifMedId, CAP_ALL, 0 as i64);
  let notifAppACap: i32 = cspaceMint(csAppA, CAP_OBJ_NOTIFICATION, notifAppAId, CAP_ALL, 0 as i64);

  // Initialize & register media_server
  let medSrvPtr: usize = stdAlloc(mediaServerRequiredBytes());
  let medPoolPtr: usize = stdAlloc(sizeof(MediaBufferPool));
  let medPoolSlots: usize = stdAlloc(mediaPoolRequiredBytes(4));
  if (mediaServerInitAt(
    medSrvPtr, csMed, objTblPtr, medEpCap, medPoolPtr, medPoolSlots, 4, 64, MEDIA_KIND_VIDEO, 0 as usize
  ) != KERR_OK) return failStep(503);
  if (mediaServerRegister(medSrvPtr, regPtr) < 0) return failStep(504);

  // Initialize & register compositor_server (4x4 RGBA8 display in dispVmo)
  let compSrvPtr: usize = stdAlloc(compositorServerRequiredBytes());
  let compScenePtr: usize = stdAlloc(sizeof(PresentScene));
  let compSceneMem: usize = stdAlloc(presentSceneRequiredBytes(16, 8));
  let compCtxPtr: usize = stdAlloc(sizeof(PresentCompositor));
  let compPoolsPtr: usize = stdAlloc(compositorServerPoolsRequiredBytes());
  let compSlotsPtr: usize = stdAlloc(compositorServerPoolSlotsRequiredBytes());
  if (compositorServerInitAt(
    compSrvPtr, csComp, objTblPtr, schedPtr, compEpCap, dispVmoCap,
    4, 4, 16, 0xFF000000 as i32,
    compScenePtr, compSceneMem, 16, 8, compCtxPtr, compPoolsPtr, compSlotsPtr
  ) != KERR_OK) return failStep(505);
  if (compositorServerRegister(compSrvPtr, regPtr) < 0) return failStep(506);

  if (registryResolve(regPtr, "media" as usize, 5) == 0) return failStep(507);
  if (registryResolve(regPtr, "compositor" as usize, 10) == 0) return failStep(508);

  let reqPtr: usize = stdAlloc(sizeof(IpcMessage));
  let repPtr: usize = stdAlloc(sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  let rep: IpcMessage = changetype<IpcMessage>(repPtr);

  // A) media_server: attach VMO slot 0 with release notification, submit, derive attenuated consumer cap, release
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = MEDIA_SVC_ATTACH_VMO;
  req.w1 = 0 as i64;
  req.w2 = 64 as i64;
  req.capCount = 2;
  req.cap0 = appAMedCap;
  req.rights0 = CAP_READ | CAP_WRITE;
  req.cap1 = notifMedCap;
  req.rights1 = CAP_ALL;
  if (ipcCall(schedPtr, medEpPtr, tAppA, reqPtr, repPtr, 1 as i64) != 1) return failStep(509);
  if (mediaServerHandleIpcOnce(medSrvPtr, schedPtr, tMed) != KERR_OK) return failStep(510);
  if (rep.w0 != (KERR_OK as i64)) return failStep(511);

  // Derive consumer cap -> verify CAP_WRITE is stripped!
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = MEDIA_SVC_DERIVE_CONSUMER;
  req.w1 = 77 as i64;
  req.capCount = 1;
  req.cap0 = appAMedCap;
  req.rights0 = CAP_READ | CAP_MAP | CAP_DERIVE;
  if (ipcCall(schedPtr, medEpPtr, tAppA, reqPtr, repPtr, 1 as i64) != 1) return failStep(512);
  if (mediaServerHandleIpcOnce(medSrvPtr, schedPtr, tMed) != KERR_OK) return failStep(513);
  if (rep.w0 != (KERR_OK as i64) || rep.w1 < (0 as i64)) return failStep(514);
  let consCap: i32 = rep.w1 as i32;
  let consSlotPtr: usize = stdAlloc(sizeof(CapSlot));
  if (cspaceLookup(csAppA, consCap, CAP_READ | CAP_MAP, consSlotPtr) != KERR_OK) return failStep(515);
  let consSlot: CapSlot = changetype<CapSlot>(consSlotPtr);
  if ((consSlot.rights & CAP_WRITE) != 0) return failStep(516);

  // Submit slot 0 with 1 consumer, then release -> release Notification signaled!
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = MEDIA_SVC_SUBMIT_SLOT;
  req.w1 = 0 as i64;
  req.w2 = 12345 as i64;
  req.w3 = 1 as i64;
  if (ipcCall(schedPtr, medEpPtr, tAppA, reqPtr, repPtr, 1 as i64) != 1) return failStep(517);
  if (mediaServerHandleIpcOnce(medSrvPtr, schedPtr, tMed) != KERR_OK) return failStep(518);

  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = MEDIA_SVC_RELEASE_SLOT;
  req.w1 = 0 as i64;
  if (ipcCall(schedPtr, medEpPtr, tAppA, reqPtr, repPtr, 1 as i64) != 1) return failStep(519);
  if (mediaServerHandleIpcOnce(medSrvPtr, schedPtr, tMed) != KERR_OK) return failStep(520);
  if (notifTryPoll(notifMedPtr, 1 as i64) != (1 as i64)) return failStep(521);

  // B) compositor_server: App A (badge=1001) & App B (badge=1002) create surfaces and commit VMOs zero-copy
  let badgeA: i64 = 1001 as i64;
  let badgeB: i64 = 1002 as i64;

  // App A creates surface
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_CREATE_SURFACE;
  req.w1 = 4 as i64; req.w2 = 4 as i64; req.w3 = 16 as i64; req.w4 = PIX_FMT_RGBA8 as i64;
  if (ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA) != 1) return failStep(522);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(523);
  if (rep.w0 != (KERR_OK as i64)) return failStep(524);
  let sidA: i64 = rep.w1;
  let nidA: i64 = rep.w2;

  // App B creates surface
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_CREATE_SURFACE;
  req.w1 = 2 as i64; req.w2 = 2 as i64; req.w3 = 8 as i64; req.w4 = PIX_FMT_RGBA8 as i64;
  if (ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, badgeB) != 1) return failStep(525);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(526);
  let sidB: i64 = rep.w1;
  let nidB: i64 = rep.w2;

  // Cross-client isolation: App B cannot modify App A's node layout!
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SET_LAYOUT;
  req.w1 = nidA;
  req.w4 = ((4 as i64) << 32) | (4 as i64);
  if (ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, badgeB) != 1) return failStep(527);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_PERM) return failStep(528);
  if (rep.w0 != (KERR_PERM as i64)) return failStep(529);

  // Set valid layouts: App A opaque background (z=1), App B opaque foreground at (1,1) (z=2)
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SET_LAYOUT;
  req.w1 = nidA; req.w2 = 0 as i64; req.w3 = 0 as i64;
  req.w4 = ((4 as i64) << 32) | (4 as i64);
  req.w5 = ((1 as i64) << 32) | ((1 as i64) << 16) | (255 as i64);
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(530);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SET_LAYOUT;
  req.w1 = nidB; req.w2 = 1 as i64; req.w3 = 1 as i64;
  req.w4 = ((2 as i64) << 32) | (2 as i64);
  req.w5 = ((2 as i64) << 32) | ((1 as i64) << 16) | (255 as i64);
  ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, badgeB);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(531);

  // Populate App A buffer 0 (blue: 0xFFFF0000), App A buffer 1 (red: 0xFF0000FF), App B buffer 0 (white: 0xFFFFFFFF)
  let tmpPix: usize = stdAlloc(64);
  for (let i: i32 = 0; i < 16; i++) store<i32>(tmpPix + ((i * 4) as usize), 0xFFFF0000 as i32);
  vmoWrite(appAVmo0, 0 as usize, tmpPix, 64);
  for (let i: i32 = 0; i < 16; i++) store<i32>(tmpPix + ((i * 4) as usize), 0xFF0000FF as i32);
  vmoWrite(appAVmo1, 0 as usize, tmpPix, 64);
  for (let i: i32 = 0; i < 4; i++) store<i32>(tmpPix + ((i * 4) as usize), 0xFFFFFFFF as i32);
  vmoWrite(appBVmo0, 0 as usize, tmpPix, 16);

  // App A commits buffer 0 with release Notification, then commits buffer 1 -> buffer 0 Notification must fire!
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_COMMIT_VMO;
  req.w1 = sidA; req.w2 = 64 as i64; req.w3 = 1000 as i64;
  req.capCount = 2;
  req.cap0 = appACap0; req.rights0 = CAP_READ;
  req.cap1 = notifAppACap; req.rights1 = CAP_ALL;
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(532);
  if (notifTryPoll(notifAppAPtr, 1 as i64) != (0 as i64)) return failStep(533);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_COMMIT_VMO;
  req.w1 = sidA; req.w2 = 64 as i64; req.w3 = 2000 as i64;
  req.capCount = 1;
  req.cap0 = appACap1; req.rights0 = CAP_READ;
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(534);
  if (notifTryPoll(notifAppAPtr, 1 as i64) != (1 as i64)) return failStep(535);

  // App B commits buffer 0
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_COMMIT_VMO;
  req.w1 = sidB; req.w2 = 16 as i64; req.w3 = 2000 as i64;
  req.capCount = 1;
  req.cap0 = appBCap0; req.rights0 = CAP_READ;
  ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, badgeB);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(536);

  // Compose into display VMO and read back pixels
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_COMPOSE;
  req.w1 = 16666667 as i64;
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(537);
  if (rep.w1 != (1 as i64)) return failStep(538);

  let readDisp: usize = stdAlloc(64);
  vmoRead(dispVmo, 0 as usize, readDisp, 64);
  // Pixel (0,0) = App A buffer 1 (red: 0xFF0000FF)
  if (load<i32>(readDisp) != (0xFF0000FF as i32)) return failStep(539);
  // Pixel (1,1) = App B buffer 0 (white: 0xFFFFFFFF)
  if (load<i32>(readDisp + ((5 * 4) as usize)) != (0xFFFFFFFF as i32)) return failStep(540);

  // Stats check
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_STATS;
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(541);
  if (rep.w1 != (1 as i64)) return failStep(542);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = MEDIA_SVC_STATS;
  ipcCall(schedPtr, medEpPtr, tAppA, reqPtr, repPtr, 1 as i64);
  if (mediaServerHandleIpcOnce(medSrvPtr, schedPtr, tMed) != KERR_OK) return failStep(543);
  if (rep.w2 != (1 as i64) || rep.w3 != (1 as i64)) return failStep(544);

  vmoDestroy(slabPtr, pmmPtr, dispVmo);
  vmoDestroy(slabPtr, pmmPtr, medVmo);
  vmoDestroy(slabPtr, pmmPtr, appAVmo0);
  vmoDestroy(slabPtr, pmmPtr, appAVmo1);
  vmoDestroy(slabPtr, pmmPtr, appBVmo0);

  klog("LAYER 3 SERVERS OK" as ptr<u8>, 18);
  return 0;
}

// --- Test 6: Wave 2 Callback Graph Nodes & RGBA8 <-> NV12 Color Conversion ---
function customBiasTransform(argsPtr: usize): i32 {
  let a: MediaNodeCallArgs = changetype<MediaNodeCallArgs>(argsPtr);
  let n: MediaNode = changetype<MediaNode>(a.nodePtr);
  let bias: f32 = n.paramF64 as f32;
  let count: i32 = (a.in0Bytes < a.outBytes ? a.in0Bytes : a.outBytes) >> 2;
  for (let i: i32 = 0; i < count; i++) {
    let off: usize = (i * 4) as usize;
    store<f32>(a.outPtr + off, load<f32>(a.in0Ptr + off) + bias);
  }
  return KERR_OK;
}

function testWave2CallbackAndNv12(): i32 {
  // 1) Custom callIndirect1 callback node: 2.5 -> (+1.5) = 4.0
  let gPtr: usize = stdAlloc(sizeof(MediaGraph));
  mediaGraphInitAt(gPtr, stdAlloc(mediaGraphRequiredBytes(4, 4)), 4, 4);

  let p0: usize = stdAlloc(sizeof(MediaBufferPool));
  let p1: usize = stdAlloc(sizeof(MediaBufferPool));
  mediaPoolInitAt(p0, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_AUDIO);
  mediaPoolInitAt(p1, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_AUDIO);
  mediaPoolAttachSlot(p0, 0, stdAlloc(16), 16, 0);
  mediaPoolAttachSlot(p1, 0, stdAlloc(16), 16, 1);

  let nSrc: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_PRODUCER, MEDIA_OP_AUDIO_CONST, 0, 2.5, 0 as usize);
  let nCb: i32 = mediaGraphAddCallbackNode(gPtr, MEDIA_NODE_TRANSFORM, fnAddr(customBiasTransform), 0, 1.5, 0 as usize);
  let cbOut: usize = stdAlloc(16);
  let nSink: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_SINK, MEDIA_OP_NONE, 16, 0.0, cbOut);
  if (nCb < 0) return failStep(601);
  mediaGraphConnect(gPtr, nSrc, nCb, p0, CAP_READ | CAP_WRITE, CAP_READ);
  mediaGraphConnect(gPtr, nCb, nSink, p1, CAP_READ | CAP_WRITE, CAP_READ);
  if (mediaGraphTick(gPtr, 100 as i64) != KERR_OK) return failStep(602);
  let cbVal: f32 = load<f32>(cbOut);
  if (cbVal < (3.99 as f32) || cbVal > (4.01 as f32)) return failStep(603);

  // 2) RGBA8 -> NV12 -> RGBA8 round-trip on 2x2 image (pure green 0xFF00FF00)
  let gVid: usize = stdAlloc(sizeof(MediaGraph));
  mediaGraphInitAt(gVid, stdAlloc(mediaGraphRequiredBytes(4, 4)), 4, 4);
  let pv0: usize = stdAlloc(sizeof(MediaBufferPool));
  let pv1: usize = stdAlloc(sizeof(MediaBufferPool));
  let pv2: usize = stdAlloc(sizeof(MediaBufferPool));
  mediaPoolInitAt(pv0, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_VIDEO);
  mediaPoolInitAt(pv1, stdAlloc(mediaPoolRequiredBytes(1)), 1, 6, MEDIA_KIND_VIDEO);
  mediaPoolInitAt(pv2, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(pv0, 0, stdAlloc(16), 16, 0);
  mediaPoolAttachSlot(pv1, 0, stdAlloc(8), 6, 1);
  mediaPoolAttachSlot(pv2, 0, stdAlloc(16), 16, 2);

  let wh: i32 = (2 << 16) | 2;
  let nvFill: i32 = mediaGraphAddNode(gVid, MEDIA_NODE_PRODUCER, MEDIA_OP_VIDEO_FILL, 0xFF00FF00 as i32, 0.0, 0 as usize);
  let toNv12: i32 = mediaGraphAddNode(gVid, MEDIA_NODE_TRANSFORM, MEDIA_OP_RGBA8_TO_NV12, wh, 0.0, 0 as usize);
  let toRgba: i32 = mediaGraphAddNode(gVid, MEDIA_NODE_TRANSFORM, MEDIA_OP_NV12_TO_RGBA8, wh, 0.0, 0 as usize);
  let rgbaOut: usize = stdAlloc(16);
  let nvSink: i32 = mediaGraphAddNode(gVid, MEDIA_NODE_SINK, MEDIA_OP_NONE, 16, 0.0, rgbaOut);
  mediaGraphConnect(gVid, nvFill, toNv12, pv0, CAP_READ | CAP_WRITE, CAP_READ);
  mediaGraphConnect(gVid, toNv12, toRgba, pv1, CAP_READ | CAP_WRITE, CAP_READ);
  mediaGraphConnect(gVid, toRgba, nvSink, pv2, CAP_READ | CAP_WRITE, CAP_READ);
  if (mediaGraphTick(gVid, 200 as i64) != KERR_OK) return failStep(604);

  let outPx: i32 = load<i32>(rgbaOut);
  let rOut: i32 = outPx & 255;
  let gOut: i32 = (outPx >> 8) & 255;
  let bOut: i32 = (outPx >> 16) & 255;
  if (rOut > 10 || gOut < 240 || bOut > 10) return failStep(605);

  klog("WAVE 2 CALLBACK+NV12 OK" as ptr<u8>, 23);
  return 0;
}

// --- Test 7: Wave 2 View Attachment Hierarchy, Input Hit-Testing/Routing, & Zero-Copy Texture Import ---
function testWave2ViewInputAndTex(): i32 {
  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  let scMem: usize = stdAlloc(presentSceneRequiredBytes(8, 4));
  presentSceneInitAt(scPtr, scMem, 8, 4);

  let tokParent: i64 = 11 as i64;
  let tokChild: i64 = 22 as i64;
  let tokIntruder: i64 = 99 as i64;

  let sidP: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tokParent);
  let sidC: i32 = presentSceneCreateSurface(scPtr, 2, 2, 8, PIX_FMT_RGBA8, tokChild);
  let nidP: i32 = presentSceneCreateNode(scPtr, 0, tokParent);
  let nidC: i32 = presentSceneCreateNode(scPtr, 0, tokChild);

  presentSceneBindSurface(scPtr, nidP, sidP, tokParent);
  presentSceneBindSurface(scPtr, nidC, sidC, tokChild);
  presentSceneSetLayout(scPtr, nidP, tokParent, 1, 1, 4, 4, 1, 255);
  presentSceneSetFlags(scPtr, nidP, tokParent, SCENE_NODE_VISIBLE | SCENE_NODE_OPAQUE);
  presentSceneSetLayout(scPtr, nidC, tokChild, 1, 1, 2, 2, 2, 255);
  presentSceneSetFlags(scPtr, nidC, tokChild, SCENE_NODE_VISIBLE | SCENE_NODE_OPAQUE);

  // Intruder cannot attach child view; matching parent & child tokens succeed
  if (presentSceneAttachView(scPtr, nidP, tokIntruder, nidC, tokChild) != KERR_PERM) return failStep(701);
  if (presentSceneAttachView(scPtr, nidP, tokParent, nidC, tokChild) != KERR_OK) return failStep(702);

  // World position of child = parent(1,1) + child(1,1) = (2,2)
  let wxPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let wyPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  if (presentSceneWorldPos(scPtr, nidC, wxPtr, wyPtr) != KERR_OK) return failStep(703);
  if (wxPtr[0] != 2 || wyPtr[0] != 2) return failStep(704);

  // Compose into 6x6 framebuffer and verify hierarchical child offset at (2,2)
  let poolP: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufP: usize = stdAlloc(64);
  mediaPoolInitAt(poolP, stdAlloc(mediaPoolRequiredBytes(1)), 1, 64, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolP, 0, bufP, 64, 1);
  let sP: i32 = mediaPoolAcquireProduce(poolP);
  for (let i: i32 = 0; i < 16; i++) store<i32>(bufP + ((i * 4) as usize), 0xFF0000AA as i32);
  mediaPoolCommitProduce(poolP, sP, 100 as i64, 1, 1);

  let poolC: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufC: usize = stdAlloc(16);
  mediaPoolInitAt(poolC, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolC, 0, bufC, 16, 2);
  let sC: i32 = mediaPoolAcquireProduce(poolC);
  for (let i: i32 = 0; i < 4; i++) store<i32>(bufC + ((i * 4) as usize), 0xFF00FF00 as i32);
  mediaPoolCommitProduce(poolC, sC, 100 as i64, 1, 1);

  let dstFb: usize = stdAlloc(6 * 6 * 4);
  let compPtr: usize = stdAlloc(sizeof(PresentCompositor));
  presentCompositorInit(compPtr, scPtr, 0 as usize, dstFb, 6, 6, 24, 0xFF000000 as i32, 0 as usize);
  presentCompositorCommitSurface(compPtr, sidP, tokParent, poolP, sP, 0 as usize);
  presentCompositorCommitSurface(compPtr, sidC, tokChild, poolC, sC, 0 as usize);
  if (presentCompositorComposeFrame(compPtr, 100 as i64) != 1) return failStep(705);
  if (load<i32>(dstFb + (((1 * 6 + 1) * 4) as usize)) != (0xFF0000AA as i32)) return failStep(706);
  if (load<i32>(dstFb + (((2 * 6 + 2) * 4) as usize)) != (0xFF00FF00 as i32)) return failStep(707);

  // Zero-copy RHI texture import from latched surface
  let devPtr: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 6, 6);
  let texId: i32 = presentCompositorImportSurfaceTexture(compPtr, devPtr, sidC);
  if (texId <= 0) return failStep(708);
  let texPtr: usize = gfxDeviceGetTexture(devPtr, texId);
  if (texPtr == 0 || changetype<GfxTexture>(texPtr).dataPtr != bufC) return failStep(709);

  // Input hit-testing & focus-isolated routing
  let rtrPtr: usize = stdAlloc(sizeof(PresentInputRouter));
  presentInputRouterInitAt(rtrPtr, stdAlloc(presentInputRouterRequiredBytes(4)), 4);
  let epP: usize = stdAlloc(sizeof(Endpoint));
  let epC: usize = stdAlloc(sizeof(Endpoint));
  presentInputRegisterRoute(rtrPtr, tokParent, epP);
  presentInputRegisterRoute(rtrPtr, tokChild, epC);

  let lxPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let lyPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outNid: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outTok: ptr<i64> = stdAlloc(8) as ptr<i64>;

  // Hit at (3,3) -> child view (at 2,2..4,4) with local (1,1)
  if (presentInputHitTest(scPtr, 3, 3, lxPtr, lyPtr) != nidC) return failStep(710);
  if (lxPtr[0] != 1 || lyPtr[0] != 1) return failStep(711);

  let evPtr: usize = stdAlloc(sizeof(PresentInputEvent));
  let ev: PresentInputEvent = changetype<PresentInputEvent>(evPtr);
  // Pointer down on child sets focus to child
  ev.kind = INPUT_EV_POINTER_DOWN; ev.x = 2; ev.y = 2; ev.keyOrBtn = 1;
  if (presentInputRouteEvent(rtrPtr, scPtr, evPtr, outNid, outTok, lxPtr, lyPtr) != epC) return failStep(712);
  if (outNid[0] != nidC || outTok[0] != tokChild) return failStep(713);

  // Pointer move over parent (1,1) routes to parent WITHOUT changing keyboard focus
  ev.kind = INPUT_EV_POINTER_MOVE; ev.x = 1; ev.y = 1;
  if (presentInputRouteEvent(rtrPtr, scPtr, evPtr, outNid, outTok, lxPtr, lyPtr) != epP) return failStep(714);

  // Key down still routes strictly to focused child endpoint!
  ev.kind = INPUT_EV_KEY_DOWN; ev.keyOrBtn = 65;
  if (presentInputRouteEvent(rtrPtr, scPtr, evPtr, outNid, outTok, lxPtr, lyPtr) != epC) return failStep(715);
  if (outTok[0] != tokChild) return failStep(716);

  klog("WAVE 2 VIEW+INPUT+TEX OK" as ptr<u8>, 24);
  return 0;
}

// --- Test 8: Wave 2 io_uring Batched Media/Compositor Data Plane & Scanout Callback ---
fn testScanoutHook(argsPtr: usize): i32 {
  let sa: CompositorScanoutArgs = changetype<CompositorScanoutArgs>(argsPtr);
  if (sa.ctxPtr == 0 || sa.dstPtr == 0) return KERR_INVAL;
  // Copy first pixel and frameSeq into ctxPtr[0..8] to prove live scanout delivery
  store<i32>(sa.ctxPtr, load<i32>(sa.dstPtr));
  store<i32>(sa.ctxPtr + (4 as usize), sa.frameSeq);
  return KERR_OK;
}

function testWave2IoRingAndScanout(mk: MicroKernel): i32 {
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  let csSrv: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csSrv, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPoolPtr);

  let epPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(epPtr);
  let epId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, epPtr, 0 as i64, 0 as i64);
  let epCap: i32 = cspaceMint(csSrv, CAP_OBJ_ENDPOINT, epId, CAP_ALL, 1 as i64);

  let ringMedPtr: usize = ioRingInitAt(stdAlloc(ioRingRequiredBytes(8, 8, 2)), 8, 8, 2);
  let ringCompPtr: usize = ioRingInitAt(stdAlloc(ioRingRequiredBytes(8, 8, 2)), 8, 8, 2);
  let ringMedId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_IORING, ringMedPtr, 0 as i64, 0 as i64);
  let ringCompId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_IORING, ringCompPtr, 0 as i64, 0 as i64);
  let ringMedCap: i32 = cspaceMint(csSrv, CAP_OBJ_IORING, ringMedId, CAP_READ | CAP_WRITE, 0 as i64);
  let ringCompCap: i32 = cspaceMint(csSrv, CAP_OBJ_IORING, ringCompId, CAP_READ | CAP_WRITE, 0 as i64);

  // MediaServer + IoRing batched submit & release
  let medSrvPtr: usize = stdAlloc(mediaServerRequiredBytes());
  let medPoolPtr: usize = stdAlloc(sizeof(MediaBufferPool));
  mediaServerInitAt(
    medSrvPtr, csSrv, objTblPtr, epCap, medPoolPtr, stdAlloc(mediaPoolRequiredBytes(2)), 2, 64, MEDIA_KIND_VIDEO, 0 as usize
  );
  mediaPoolAttachSlot(medPoolPtr, 0, stdAlloc(64), 64, 1);
  if (mediaServerSetIoRing(medSrvPtr, ringMedCap) != KERR_OK) return failStep(801);

  let sqePtr: usize = stdAlloc(sizeof(IoSqe));
  let cqePtr: usize = stdAlloc(sizeof(IoCqe));
  let sqe: IoSqe = changetype<IoSqe>(sqePtr);
  let cqe: IoCqe = changetype<IoCqe>(cqePtr);

  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_MEDIA_SUBMIT;
  sqe.bufIdx = 0;
  sqe.offset = 7777 as i64;
  sqe.len = 1;
  sqe.userData = 1001 as i64;
  ioRingPushSqe(ringMedPtr, sqePtr);

  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_MEDIA_RELEASE;
  sqe.bufIdx = 0;
  sqe.userData = 1002 as i64;
  ioRingPushSqe(ringMedPtr, sqePtr);

  if (mediaServerProcessIoRing(medSrvPtr, mk.schedPtr, 5000 as i64) != 2) return failStep(802);
  if (!ioRingPopCqe(ringMedPtr, cqePtr) || cqe.res != (KERR_OK as i64)) return failStep(803);
  if (!ioRingPopCqe(ringMedPtr, cqePtr) || cqe.res != (1 as i64)) return failStep(804);

  // CompositorServer + IoRing compose + scanout callback
  let dispVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let dispId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, dispVmo, 0 as i64, 0 as i64);
  let dispCap: i32 = cspaceMint(csSrv, CAP_OBJ_VMO, dispId, CAP_READ | CAP_WRITE, 0 as i64);

  let compSrvPtr: usize = stdAlloc(compositorServerRequiredBytes());
  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  let compPtr: usize = stdAlloc(sizeof(PresentCompositor));
  compositorServerInitAt(
    compSrvPtr, csSrv, objTblPtr, mk.schedPtr, epCap, dispCap, 4, 4, 16, 0xFF123456 as i32,
    scPtr, stdAlloc(presentSceneRequiredBytes(8, 4)), 8, 4,
    compPtr, stdAlloc(compositorServerPoolsRequiredBytes()), stdAlloc(compositorServerPoolSlotsRequiredBytes())
  );
  if (compositorServerSetIoRing(compSrvPtr, ringCompCap) != KERR_OK) return failStep(805);

  let scanoutCtx: usize = stdAlloc(16);
  memZero(scanoutCtx, 16);
  if (compositorServerSetScanout(compSrvPtr, fnAddr(testScanoutHook), scanoutCtx) != KERR_OK) return failStep(806);

  // Create a damaged region on scene so IORING_OP_COMP_COMPOSE composes & triggers scanout
  let tok: i64 = 55 as i64;
  let sid: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tok);
  let nid: i32 = presentSceneCreateNode(scPtr, 0, tok);
  presentSceneBindSurface(scPtr, nid, sid, tok);
  presentSceneSetLayout(scPtr, nid, tok, 0, 0, 4, 4, 1, 255);

  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_COMP_COMPOSE;
  sqe.offset = 16666667 as i64;
  sqe.userData = 2001 as i64;
  ioRingPushSqe(ringCompPtr, sqePtr);

  if (compositorServerProcessIoRing(compSrvPtr, mk.schedPtr, 16666667 as i64) != 1) return failStep(807);
  if (!ioRingPopCqe(ringCompPtr, cqePtr) || cqe.res != (1 as i64)) return failStep(808);
  if (load<i32>(scanoutCtx) != (0xFF123456 as i32) || load<i32>(scanoutCtx + (4 as usize)) != 1) {
    return failStep(809);
  }

  vmoDestroy(slabPtr, pmmPtr, dispVmo);
  klog("WAVE 2 IOURING+SCANOUT OK" as ptr<u8>, 25);
  return 0;
}

// --- Test 9: Wave 3 VirtIO-Sound MMIO v2 + Resampler + Audio Graph Sink ---
function testWave3VirtioSndAndGraph(mk: MicroKernel): i32 {
  let mmioBase: usize = stdAlloc(512);
  virtioSndSimSetup(mmioBase, 8);

  let devPtr: usize = stdAlloc(sizeof(VirtioSndDev));
  let ringMem: usize = stdAlloc(virtioSndRingBytes(8));
  if (virtioSndInitAt(devPtr, mmioBase, ringMem, 8, 48000, 2, VIRTIO_SND_PCM_FMT_FLOAT) != KERR_OK) {
    return failStep(901);
  }

  let simSink: usize = stdAlloc(64);
  memZero(simSink, 64);
  if (virtioSndAttachSimSink(devPtr, simSink, 64) != KERR_OK) return failStep(902);

  let irqNotif: usize = stdAlloc(sizeof(Notification));
  notifInit(irqNotif);
  virtioSndSetIrqNotif(devPtr, irqNotif, 2 as i64);

  // Build MediaGraph: AUDIO_CONST(2.0, 4 samples) -> Resample(4 -> 8 samples) -> VirtIO-Snd Sink
  let gPtr: usize = stdAlloc(sizeof(MediaGraph));
  mediaGraphInitAt(gPtr, stdAlloc(mediaGraphRequiredBytes(4, 4)), 4, 4);

  let p0: usize = stdAlloc(sizeof(MediaBufferPool));
  let p1: usize = stdAlloc(sizeof(MediaBufferPool));
  mediaPoolInitAt(p0, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_AUDIO);
  mediaPoolInitAt(p1, stdAlloc(mediaPoolRequiredBytes(1)), 1, 32, MEDIA_KIND_AUDIO);
  mediaPoolAttachSlot(p0, 0, stdAlloc(16), 16, 0);
  mediaPoolAttachSlot(p1, 0, stdAlloc(32), 32, 1);

  let nSrc: i32 = mediaGraphAddNode(gPtr, MEDIA_NODE_PRODUCER, MEDIA_OP_AUDIO_CONST, 0, 2.0, 0 as usize);
  let nRes: i32 = mediaGraphAddCallbackNode(gPtr, MEDIA_NODE_TRANSFORM, fnAddr(mediaNodeResampleCallback), 0, 0.0, 0 as usize);
  let nSnd: i32 = mediaGraphAddCallbackNode(gPtr, MEDIA_NODE_SINK, fnAddr(mediaNodeVirtioSndSinkCallback), 0, 0.0, devPtr);
  if (nRes < 0 || nSnd < 0) return failStep(903);

  mediaGraphConnect(gPtr, nSrc, nRes, p0, CAP_READ | CAP_WRITE, CAP_READ);
  mediaGraphConnect(gPtr, nRes, nSnd, p1, CAP_READ | CAP_WRITE, CAP_READ);

  if (mediaGraphTick(gPtr, 10000 as i64) != KERR_OK) return failStep(904);
  if (virtioSndSimProcess(devPtr) != 1) return failStep(905);
  if (virtioSndHandleIrq(devPtr, mk.schedPtr) != 1) return failStep(906);

  // Verify 8 resampled f32 samples == 2.0 landed in simSink and Notification bit 2 fired
  for (let i: i32 = 0; i < 8; i++) {
    let s: f32 = load<f32>(simSink + ((i * 4) as usize));
    if (s < (1.99 as f32) || s > (2.01 as f32)) return failStep(907);
  }
  if (notifTryPoll(irqNotif, 4 as i64) != (4 as i64)) return failStep(908);
  let dev: VirtioSndDev = changetype<VirtioSndDev>(devPtr);
  if (dev.bytesPlayed != (32 as i64) || dev.completedCount != (1 as i64)) return failStep(909);

  klog("WAVE 3 VIRTIO-SND+GRAPH OK" as ptr<u8>, 26);
  return 0;
}

// --- Test 10: Wave 3 QOI/WAV Codecs & LFB RGBA->BGRA Display Scanout ---
function testWave3CodecsAndScanout(mk: MicroKernel): i32 {
  // 1) QOI lossless RGBA8 encode + decode round-trip (4x4 mixed runs + RGB/RGBA diffs)
  let srcImg: usize = stdAlloc(64);
  let decImg: usize = stdAlloc(64);
  let qoiBuf: usize = stdAlloc(256);
  for (let i: i32 = 0; i < 16; i++) {
    let px: i32 = (i < 6)
      ? (0xFF112233 as i32)
      : ((i < 12) ? (0xFF445566 as i32) : (0x80AABBCC as i32));
    store<i32>(srcImg + ((i * 4) as usize), px);
  }
  let encLen: i32 = mediaQoiEncode(srcImg, 4, 4, qoiBuf, 256);
  if (encLen <= 22) return failStep(930);

  let outW: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outH: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let decLen: i32 = mediaQoiDecode(qoiBuf, encLen, decImg, 64, outW, outH);
  if (decLen != 64 || outW[0] != 4 || outH[0] != 4) return failStep(931);
  for (let i: i32 = 0; i < 16; i++) {
    if (load<i32>(decImg + ((i * 4) as usize)) != load<i32>(srcImg + ((i * 4) as usize))) {
      return failStep(932);
    }
  }

  // 2) WAV RIFF/WAVE header round-trip
  let wavHdr: usize = stdAlloc(64);
  if (mediaWavWriteHeader(wavHdr, 64, 48000, 2, 1, 1024) != 44) return failStep(933);
  let wSr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let wCh: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let wFmt: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let wBytes: ptr<i32> = stdAlloc(4) as ptr<i32>;
  if (mediaWavParseHeader(wavHdr, 44, wSr, wCh, wFmt, wBytes) != 44) return failStep(934);
  if (wSr[0] != 48000 || wCh[0] != 2 || wFmt[0] != AUD_FMT_F32 || wBytes[0] != 1024) {
    return failStep(935);
  }

  // 3) LFB scanout adapter wired to CompositorServer (RGBA8 -> BGRA8 swap)
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  let csSrv: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csSrv, stdAlloc(cspaceRequiredBytes(8)), 8, objTblPtr, cdtPoolPtr);
  let epPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(epPtr);
  let epId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, epPtr, 0 as i64, 0 as i64);
  let epCap: i32 = cspaceMint(csSrv, CAP_OBJ_ENDPOINT, epId, CAP_ALL, 1 as i64);

  let dispVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let dispId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, dispVmo, 0 as i64, 0 as i64);
  let dispCap: i32 = cspaceMint(csSrv, CAP_OBJ_VMO, dispId, CAP_READ | CAP_WRITE, 0 as i64);

  let ringPtr: usize = ioRingInitAt(stdAlloc(ioRingRequiredBytes(4, 4, 1)), 4, 4, 1);
  let ringId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_IORING, ringPtr, 0 as i64, 0 as i64);
  let ringCap: i32 = cspaceMint(csSrv, CAP_OBJ_IORING, ringId, CAP_READ | CAP_WRITE, 0 as i64);

  // Clear RGBA8 = 0xFF332211 (R=0x11, G=0x22, B=0x33, A=0xFF) -> BGRA8 = 0xFF112233
  let compSrvPtr: usize = stdAlloc(compositorServerRequiredBytes());
  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  let compPtr: usize = stdAlloc(sizeof(PresentCompositor));
  compositorServerInitAt(
    compSrvPtr, csSrv, objTblPtr, mk.schedPtr, epCap, dispCap, 4, 4, 16, 0xFF332211 as i32,
    scPtr, stdAlloc(presentSceneRequiredBytes(8, 4)), 8, 4,
    compPtr, stdAlloc(compositorServerPoolsRequiredBytes()), stdAlloc(compositorServerPoolSlotsRequiredBytes())
  );
  compositorServerSetIoRing(compSrvPtr, ringCap);

  let lfbMem: usize = stdAlloc(64);
  let lfbTargetPtr: usize = stdAlloc(sizeof(ScanoutLfbTarget));
  presentScanoutLfbInit(lfbTargetPtr, lfbMem, 16, 1);
  compositorServerSetScanout(compSrvPtr, fnAddr(presentScanoutLfbCallback), lfbTargetPtr);

  let tok: i64 = 77 as i64;
  let sid: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tok);
  let nid: i32 = presentSceneCreateNode(scPtr, 0, tok);
  presentSceneBindSurface(scPtr, nid, sid, tok);
  presentSceneSetLayout(scPtr, nid, tok, 0, 0, 4, 4, 1, 255);

  let sqePtr: usize = stdAlloc(sizeof(IoSqe));
  let cqePtr: usize = stdAlloc(sizeof(IoCqe));
  let sqe: IoSqe = changetype<IoSqe>(sqePtr);
  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_COMP_COMPOSE;
  sqe.offset = 33333334 as i64;
  sqe.userData = 3001 as i64;
  ioRingPushSqe(ringPtr, sqePtr);

  if (compositorServerProcessIoRing(compSrvPtr, mk.schedPtr, 33333334 as i64) != 1) return failStep(936);
  if (!ioRingPopCqe(ringPtr, cqePtr)) return failStep(937);
  if (load<i32>(lfbMem) != (0xFF112233 as i32)) return failStep(938);
  if (changetype<ScanoutLfbTarget>(lfbTargetPtr).framesFlushed != (1 as i64)) return failStep(939);

  vmoDestroy(slabPtr, pmmPtr, dispVmo);
  klog("WAVE 3 CODECS+SCANOUT OK" as ptr<u8>, 25);
  return 0;
}

// --- Test 11: Wave 4 GPU/RHI Textured Composition Path ---
function testWave4GfxCompositor(): i32 {
  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  presentSceneInitAt(scPtr, stdAlloc(presentSceneRequiredBytes(8, 4)), 8, 4);

  let tokA: i64 = 10 as i64;
  let tokB: i64 = 20 as i64;
  let sidA: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tokA);
  let sidB: i32 = presentSceneCreateSurface(scPtr, 2, 2, 8, PIX_FMT_RGBA8, tokB);
  let nidA: i32 = presentSceneCreateNode(scPtr, 0, tokA);
  let nidB: i32 = presentSceneCreateNode(scPtr, 0, tokB);
  presentSceneBindSurface(scPtr, nidA, sidA, tokA);
  presentSceneBindSurface(scPtr, nidB, sidB, tokB);
  presentSceneSetLayout(scPtr, nidA, tokA, 0, 0, 4, 4, 1, 255);
  presentSceneSetLayout(scPtr, nidB, tokB, 1, 1, 2, 2, 2, 255);

  let poolA: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufA0: usize = stdAlloc(64);
  let bufA1: usize = stdAlloc(64);
  mediaPoolInitAt(poolA, stdAlloc(mediaPoolRequiredBytes(2)), 2, 64, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolA, 0, bufA0, 64, 1);
  mediaPoolAttachSlot(poolA, 1, bufA1, 64, 2);
  let sA0: i32 = mediaPoolAcquireProduce(poolA);
  for (let i: i32 = 0; i < 16; i++) store<i32>(bufA0 + ((i * 4) as usize), 0xFF0000FF as i32); // Red
  mediaPoolCommitProduce(poolA, sA0, 100 as i64, 1, 1);

  let poolB: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufB: usize = stdAlloc(16);
  mediaPoolInitAt(poolB, stdAlloc(mediaPoolRequiredBytes(1)), 1, 16, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolB, 0, bufB, 16, 3);
  let sB: i32 = mediaPoolAcquireProduce(poolB);
  for (let i: i32 = 0; i < 4; i++) store<i32>(bufB + ((i * 4) as usize), 0xFF00FF00 as i32); // Green
  mediaPoolCommitProduce(poolB, sB, 100 as i64, 1, 1);

  let dstFb: usize = stdAlloc(64);
  let compPtr: usize = stdAlloc(sizeof(PresentCompositor));
  presentCompositorInit(compPtr, scPtr, 0 as usize, dstFb, 4, 4, 16, 0xFF000000 as i32, 0 as usize);
  presentCompositorCommitSurface(compPtr, sidA, tokA, poolA, sA0, 0 as usize);
  presentCompositorCommitSurface(compPtr, sidB, tokB, poolB, sB, 0 as usize);

  let devPtr: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 4, 4);
  if (gfxBindColorTarget(devPtr, dstFb, 4, 4) != 0) return failStep(951);
  let g2d: usize = gfx2dCreate(devPtr, 16);

  if (presentCompositorComposeGfx(compPtr, devPtr, g2d, 1000 as i64) != 1) return failStep(952);
  gfxSoftSubmit(devPtr, gfx2dEncoder(g2d));
  if (load<i32>(dstFb) != (0xFF0000FF as i32)) return failStep(953);
  if (load<i32>(dstFb + ((5 * 4) as usize)) != (0xFF00FF00 as i32)) return failStep(954);

  // Swap surface A to slot 1 (blue: 0xFFFF0000) -> texture ID must be reused in place!
  let texId0: i32 = presentCompositorImportSurfaceTexture(compPtr, devPtr, sidA);
  let sA1: i32 = mediaPoolAcquireProduce(poolA);
  for (let i: i32 = 0; i < 16; i++) store<i32>(bufA1 + ((i * 4) as usize), 0xFFFF0000 as i32);
  mediaPoolCommitProduce(poolA, sA1, 200 as i64, 1, 1);
  presentCompositorCommitSurface(compPtr, sidA, tokA, poolA, sA1, 0 as usize);
  let texId1: i32 = presentCompositorImportSurfaceTexture(compPtr, devPtr, sidA);
  if (texId0 <= 0 || texId1 != texId0) return failStep(955);

  if (presentCompositorComposeGfx(compPtr, devPtr, g2d, 2000 as i64) != 1) return failStep(956);
  gfxSoftSubmit(devPtr, gfx2dEncoder(g2d));
  if (load<i32>(dstFb) != (0xFFFF0000 as i32)) return failStep(957);

  klog("WAVE 4 GFX-COMPOSITOR OK" as ptr<u8>, 24);
  return 0;
}

// --- Test 12: Wave 4 VirtIO-Input MMIO v2 -> CompositorServer Capability Input Routing ---
function testWave4VirtioInputRouting(mk: MicroKernel): i32 {
  let schedPtr: usize = mk.schedPtr;
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  let csComp: usize = stdAlloc(sizeof(CSpace));
  let csAppA: usize = stdAlloc(sizeof(CSpace));
  let csAppB: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csComp, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csAppA, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csAppB, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);

  let tComp: i32 = microThreadSpawn(schedPtr, 0, 24, 0 as usize, csComp);
  let tAppA: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csAppA);
  let tAppB: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csAppB);
  if (tComp < 0 || tAppA < 0 || tAppB < 0) return failStep(970);

  let compEpPtr: usize = stdAlloc(sizeof(Endpoint));
  let inEpAPtr: usize = stdAlloc(sizeof(Endpoint));
  let inEpBPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(compEpPtr);
  ipcEndpointInit(inEpAPtr);
  ipcEndpointInit(inEpBPtr);

  let compEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, compEpPtr, 0 as i64, 0 as i64);
  let inEpAId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, inEpAPtr, 0 as i64, 0 as i64);
  let inEpBId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, inEpBPtr, 0 as i64, 0 as i64);

  let compEpCap: i32 = cspaceMint(csComp, CAP_OBJ_ENDPOINT, compEpId, CAP_ALL, 1 as i64);
  let inEpACap: i32 = cspaceMint(csAppA, CAP_OBJ_ENDPOINT, inEpAId, CAP_ALL, 0 as i64);
  let inEpBCap: i32 = cspaceMint(csAppB, CAP_OBJ_ENDPOINT, inEpBId, CAP_ALL, 0 as i64);

  let dispVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let dispId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, dispVmo, 0 as i64, 0 as i64);
  let dispCap: i32 = cspaceMint(csComp, CAP_OBJ_VMO, dispId, CAP_READ | CAP_WRITE, 0 as i64);

  let compSrvPtr: usize = stdAlloc(compositorServerRequiredBytes());
  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  let compPtr: usize = stdAlloc(sizeof(PresentCompositor));
  compositorServerInitAt(
    compSrvPtr, csComp, objTblPtr, schedPtr, compEpCap, dispCap, 8, 8, 32, 0xFF000000 as i32,
    scPtr, stdAlloc(presentSceneRequiredBytes(8, 4)), 8, 4,
    compPtr, stdAlloc(compositorServerPoolsRequiredBytes()), stdAlloc(compositorServerPoolSlotsRequiredBytes())
  );

  let rtrPtr: usize = stdAlloc(sizeof(PresentInputRouter));
  presentInputRouterInitAt(rtrPtr, stdAlloc(presentInputRouterRequiredBytes(8)), 8);
  if (compositorServerSetInputRouter(compSrvPtr, rtrPtr) != KERR_OK) return failStep(971);

  let badgeA: i64 = 1001 as i64;
  let badgeB: i64 = 1002 as i64;
  let reqPtr: usize = stdAlloc(sizeof(IpcMessage));
  let repPtr: usize = stdAlloc(sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  let rep: IpcMessage = changetype<IpcMessage>(repPtr);

  // Create surfaces & nodes for App A (0,0 8x8 z=1) and App B (2,2 4x4 z=2)
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_CREATE_SURFACE; req.w1 = 8 as i64; req.w2 = 8 as i64; req.w3 = 32 as i64;
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA);
  compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp);
  let nidA: i64 = rep.w2;

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_CREATE_SURFACE; req.w1 = 4 as i64; req.w2 = 4 as i64; req.w3 = 16 as i64;
  ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, badgeB);
  compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp);
  let nidB: i64 = rep.w2;

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SET_LAYOUT; req.w1 = nidA; req.w4 = ((8 as i64) << 32) | (8 as i64);
  req.w5 = ((1 as i64) << 32) | (255 as i64);
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA);
  compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SET_LAYOUT; req.w1 = nidB; req.w2 = 2 as i64; req.w3 = 2 as i64;
  req.w4 = ((4 as i64) << 32) | (4 as i64); req.w5 = ((2 as i64) << 32) | (255 as i64);
  ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, badgeB);
  compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp);

  // Register both input Endpoints via COMP_SVC_REGISTER_INPUT
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_REGISTER_INPUT;
  req.capCount = 1; req.cap0 = inEpACap; req.rights0 = CAP_SEND;
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, badgeA);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(972);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_REGISTER_INPUT;
  req.capCount = 1; req.cap0 = inEpBCap; req.rights0 = CAP_SEND;
  ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, badgeB);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(973);

  // Boot simulated VirtIO-Input MMIO v2 device
  let inMmio: usize = stdAlloc(512);
  virtioInputSimSetup(inMmio, 16);
  let inDevPtr: usize = stdAlloc(sizeof(VirtioInputDev));
  if (virtioInputInitAt(inDevPtr, inMmio, stdAlloc(virtioInputRingBytes(16)), 16) != KERR_OK) {
    return failStep(974);
  }

  // Clients post async ipcRecv listeners on their private input Endpoints
  let rxEvAPtr: usize = stdAlloc(sizeof(IpcMessage));
  let rxEvBPtr: usize = stdAlloc(sizeof(IpcMessage));
  let rxEvA: IpcMessage = changetype<IpcMessage>(rxEvAPtr);
  let rxEvB: IpcMessage = changetype<IpcMessage>(rxEvBPtr);
  memZero(rxEvAPtr, sizeof(IpcMessage));
  memZero(rxEvBPtr, sizeof(IpcMessage));
  if (ipcRecv(schedPtr, inEpAPtr, tAppA, rxEvAPtr) != 1) return failStep(975);
  if (ipcRecv(schedPtr, inEpBPtr, tAppB, rxEvBPtr) != 1) return failStep(976);

  // Hardware injects pointer click at (3,3) -> hits App B (2,2..6,6) at local (1,1) and gives App B focus
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_ABS, VIRTIO_ABS_X, 3);
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_ABS, VIRTIO_ABS_Y, 3);
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_KEY, VIRTIO_BTN_LEFT, 1);

  let evPtr: usize = stdAlloc(sizeof(PresentInputEvent));
  if (virtioInputPollPresentEvent(inDevPtr, evPtr, 5000 as i64) != 1) return failStep(977);
  if (compositorServerDispatchInput(compSrvPtr, schedPtr, tComp, evPtr) != KERR_OK) return failStep(978);
  if (rxEvB.w0 != (INPUT_EV_POINTER_DOWN as i64) || rxEvB.w1 != (1 as i64) || rxEvB.w2 != (1 as i64)) {
    return failStep(979);
  }
  if (rxEvB.badge != badgeB || rxEvA.w0 != (0 as i64)) return failStep(980);

  // Re-arm App B listener and inject keyboard key 65 -> routes exclusively to App B
  memZero(rxEvBPtr, sizeof(IpcMessage));
  if (ipcRecv(schedPtr, inEpBPtr, tAppB, rxEvBPtr) != 1) return failStep(981);
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_KEY, 65, 1);
  if (virtioInputPollPresentEvent(inDevPtr, evPtr, 6000 as i64) != 1) return failStep(982);
  if (compositorServerDispatchInput(compSrvPtr, schedPtr, tComp, evPtr) != KERR_OK) return failStep(983);
  if (rxEvB.w0 != (INPUT_EV_KEY_DOWN as i64) || rxEvB.w3 != (65 as i64) || rxEvA.w0 != (0 as i64)) {
    return failStep(984);
  }

  vmoDestroy(slabPtr, pmmPtr, dispVmo);
  klog("WAVE 4 VIRTIO-INPUT OK" as ptr<u8>, 23);
  return 0;
}

// --- Test 13: Wave 5 Timeline Fence + Audio Remix + IMA-ADPCM + Delta Video ---
function testWave5SyncAndCodecs(mk: MicroKernel): i32 {
  // 1) Monotonic MediaTimelineFence + GPU handle + Notification arm/signal
  let fencePtr: usize = stdAlloc(sizeof(MediaTimelineFence));
  let notifPtr: usize = stdAlloc(sizeof(Notification));
  notifInit(notifPtr);
  mediaTimelineInit(fencePtr, 10 as i64);
  mediaTimelineBindNotif(fencePtr, notifPtr, 2 as i64);
  mediaTimelineBindGpuHandle(fencePtr, 4242 as i64);
  // Regression must be rejected
  if (mediaTimelineSignal(fencePtr, mk.schedPtr, 5 as i64) != KERR_INVAL) return failStep(851);
  mediaTimelineArmWait(fencePtr, mk.schedPtr, 20 as i64);
  if (mediaTimelineSignal(fencePtr, mk.schedPtr, 15 as i64) != KERR_OK) return failStep(852);
  if (mediaTimelineIsReached(fencePtr, 20 as i64) != 0) return failStep(853);
  if (notifTryPoll(notifPtr, 2 as i64) != (0 as i64)) return failStep(854);
  if (mediaTimelineSignal(fencePtr, mk.schedPtr, 20 as i64) != KERR_OK) return failStep(855);
  if (mediaTimelineValue(fencePtr) != (20 as i64)) return failStep(856);
  if (notifTryPoll(notifPtr, 2 as i64) != (2 as i64)) return failStep(857);

  // 2) Multi-channel F32 remix (mono -> stereo -> mono)
  let monoIn: usize = stdAlloc(16);
  let stereoOut: usize = stdAlloc(32);
  let monoBack: usize = stdAlloc(16);
  for (let i: i32 = 0; i < 4; i++) {
    store<f32>(monoIn + ((i * 4) as usize), (i + 1) as f32);
  }
  if (mediaAudioRemixF32(monoIn, 4, 1, stereoOut, 2) != 4) return failStep(858);
  if (mediaAudioRemixF32(stereoOut, 4, 2, monoBack, 1) != 4) return failStep(859);
  for (let i: i32 = 0; i < 4; i++) {
    let diff: f32 = load<f32>(monoBack + ((i * 4) as usize)) - ((i + 1) as f32);
    if (diff < (-0.01 as f32) || diff > (0.01 as f32)) return failStep(860);
  }

  // 3) IMA-ADPCM 4-bit audio encode + decode (15 S16 ramp samples -> 11 bytes -> close reconstruction)
  let pcmIn: usize = stdAlloc(32);
  let adpcmBuf: usize = stdAlloc(32);
  let pcmOut: usize = stdAlloc(32);
  for (let i: i32 = 0; i < 15; i++) {
    let v: i32 = i * 400;
    store<u8>(pcmIn + ((i * 2) as usize), (v & 255) as u8);
    store<u8>(pcmIn + ((i * 2 + 1) as usize), ((v >> 8) & 255) as u8);
  }
  let adpBytes: i32 = mediaAdpcmEncode(pcmIn, 15, adpcmBuf, 32);
  if (adpBytes != 11) return failStep(861);
  if (mediaAdpcmDecode(adpcmBuf, adpBytes, pcmOut, 15) != 15) return failStep(862);
  let s14Lo: i32 = load<u8>(pcmOut + (28 as usize)) as i32;
  let s14Hi: i32 = load<u8>(pcmOut + (29 as usize)) as i32;
  let s14: i32 = s14Lo | (s14Hi << 8);
  if (s14 < 5000 || s14 > 6200) return failStep(863);

  // 4) XOR-RLE delta video encode + bit-exact decode (16 pixels, only 3 changed)
  let prevFr: usize = stdAlloc(64);
  let curFr: usize = stdAlloc(64);
  let deltaBuf: usize = stdAlloc(128);
  let reconFr: usize = stdAlloc(64);
  for (let i: i32 = 0; i < 16; i++) {
    let basePx: i32 = 0xFF102030 as i32;
    store<i32>(prevFr + ((i * 4) as usize), basePx);
    store<i32>(curFr + ((i * 4) as usize), (i >= 5 && i <= 7) ? (0xFFAA5500 as i32) : basePx);
  }
  let dLen: i32 = mediaDeltaVideoEncode(prevFr, curFr, 16, deltaBuf, 128);
  if (dLen <= 0 || dLen >= 64) return failStep(864);
  if (mediaDeltaVideoDecode(prevFr, deltaBuf, dLen, reconFr, 16) != 64) return failStep(865);
  for (let i: i32 = 0; i < 16; i++) {
    if (load<i32>(reconFr + ((i * 4) as usize)) != load<i32>(curFr + ((i * 4) as usize))) {
      return failStep(866);
    }
  }

  klog("WAVE 5 SYNC+CODECS OK" as ptr<u8>, 21);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(128);
  diBootAll();

  let mkPtr: usize = kernelGetLastBooted();
  if (mkPtr == 0) return failStep(1);
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);

  let rc: i32 = testLayer1FormatAndClock();
  if (rc != 0) return rc;

  rc = testLayer1PoolAndFanout();
  if (rc != 0) return rc;

  rc = testLayer1Graph();
  if (rc != 0) return rc;

  rc = testLayer2SceneAndCompositor();
  if (rc != 0) return rc;

  rc = testLayer3Servers(mk);
  if (rc != 0) return rc;

  rc = testWave2CallbackAndNv12();
  if (rc != 0) return rc;

  rc = testWave2ViewInputAndTex();
  if (rc != 0) return rc;

  rc = testWave2IoRingAndScanout(mk);
  if (rc != 0) return rc;

  rc = testWave3VirtioSndAndGraph(mk);
  if (rc != 0) return rc;

  rc = testWave3CodecsAndScanout(mk);
  if (rc != 0) return rc;

  rc = testWave4GfxCompositor();
  if (rc != 0) return rc;

  rc = testWave4VirtioInputRouting(mk);
  if (rc != 0) return rc;

  rc = testWave5SyncAndCodecs(mk);
  if (rc != 0) return rc;

  klog("MEDIA-PRESENT-TEST OK" as ptr<u8>, 21);
  return 0;
}

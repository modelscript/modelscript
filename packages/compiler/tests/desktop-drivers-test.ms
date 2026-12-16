// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive Verification Suite for Desktop Shell Protocols (Track A),
// Intel HD Audio Physical Driver (Track B), and Intel Display/Xe-LPG GPU Drivers (Track C).

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_INVAL,
  KERR_OK,
  KERR_PERM,
  MM_READ,
  MM_WRITE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import { ArchHal } from "../std/sys/arch/hal";
import { provideWasmSimHal } from "../std/sys/arch/wasm_sim";
import {
  CAP_ALL,
  CAP_MAP,
  CAP_READ,
  CAP_WRITE,
} from "../std/sys/cap/rights";
import {
  CAP_OBJ_NOTIFICATION,
  CAP_OBJ_VMO,
  capObjAlloc,
} from "../std/sys/cap/objects";
import {
  CSpace,
  CapSlot,
  cspaceInitAt,
  cspaceLookup,
  cspaceMint,
  cspaceRequiredBytes,
} from "../std/sys/cap/cspace";
import { vmoCreate, vmoDestroy, vmoPhysAt, vmoRead, vmoWrite } from "../std/sys/mm/vmo";
import { Notification, notifInit, notifTryPoll } from "../std/sys/micro/ipc";
import {
  KernelConfig,
  MEM_KIND_RAM,
  kernelConfigAddRegion,
  kernelConfigDefaultBufferAt,
  kernelConfigRequiredBytes,
} from "../std/sys/config/config";
import { MicroKernel, kernelGetLastBooted, provideMicroKernel } from "../std/sys/config/boot";

import { MEDIA_KIND_VIDEO, PIX_FMT_RGBA8 } from "../std/media/format";
import { MediaClock, mediaClockInit } from "../std/media/clock";
import {
  MediaBufferPool,
  mediaPoolAcquireProduce,
  mediaPoolAttachSlot,
  mediaPoolCommitProduce,
  mediaPoolInitAt,
  mediaPoolRequiredBytes,
} from "../std/media/pool";
import {
  MEDIA_NODE_PRODUCER,
  MEDIA_NODE_SINK,
  MEDIA_OP_NONE,
  MediaGraph,
  mediaGraphAddCallbackNode,
  mediaGraphAddNode,
  mediaGraphConnect,
  mediaGraphInitAt,
  mediaGraphRequiredBytes,
  mediaGraphTick,
} from "../std/media/graph";
import {
  MediaTimelineFence,
  mediaTimelineArmWait,
  mediaTimelineBindNotif,
  mediaTimelineInit,
  mediaTimelineValue,
} from "../std/media/sync";
import {
  PresentNode,
  PresentScene,
  presentSceneBindSurface,
  presentSceneCreateNode,
  presentSceneCreateSurface,
  presentSceneInitAt,
  presentSceneNodePtr,
  presentSceneRequiredBytes,
  presentSceneSetLayout,
} from "../std/present/scene";
import {
  PresentCompositor,
  presentCompositorCommitSurface,
  presentCompositorComposeFrame,
  presentCompositorInit,
} from "../std/present/compositor";
import {
  SHELL_ANCHOR_TOP,
  SHELL_STATE_ACTIVATED,
  SHELL_STATE_MAXIMIZED,
  ShellManager,
  ShellSurface,
  shellAckConfigure,
  shellActivate,
  shellConfigure,
  shellCreateLayer,
  shellCreatePopup,
  shellCreateToplevel,
  shellManagerInitAt,
  shellManagerRequiredBytes,
  shellStartInteractiveMove,
  shellSurfacePtr,
} from "../std/present/shell";
import {
  PresentOutput,
  PresentOutputManager,
  presentOutputAdd,
  presentOutputFindAt,
  presentOutputLogicalToPhysical,
  presentOutputMgrInitAt,
  presentOutputMgrRequiredBytes,
  presentOutputPtr,
  presentOutputSetCursor,
} from "../std/present/output";
import {
  DataDeviceManager,
  MIME_TEXT_PLAIN,
  MIME_TEXT_UTF8,
  dataDeviceDrop,
  dataDeviceInit,
  dataDevicePaste,
  dataDeviceSetSelection,
  dataDeviceStartDrag,
} from "../std/present/data_device";
import {
  KEY_A,
  KEY_LEFTSHIFT,
  KeymapState,
  keymapInit,
  keymapTranslateUtf8,
  keymapUpdateModifier,
} from "../std/present/keymap";
import {
  PresentCaptureSource,
  presentCaptureGraphProducerCallback,
  presentCaptureInit,
  presentCaptureReadFrame,
} from "../std/present/capture";
import {
  HdaDev,
  hdaAttachBdlVmo,
  hdaHandleIrq,
  hdaInitAt,
  hdaRequiredBytes,
  hdaSetIrqNotif,
  hdaSimSetup,
  hdaSimTriggerIoc,
  hdaStartStream,
  hdaStopStream,
} from "../std/sys/drv/hda";
import {
  IntelDispDev,
  intelDispAtomicFlip,
  intelDispHandleVblankIrq,
  intelDispInitAt,
  intelDispScanoutCallback,
  intelDispSimSetup,
  intelDispSimTriggerVblank,
} from "../std/sys/drv/intel_disp";
import {
  IntelXeDev,
  intelXeEmitBatch,
  intelXeInitAt,
  intelXeMapVmoPpgtt,
  intelXeRequiredBytes,
  intelXeSimExecuteRing,
  intelXeSimSetup,
} from "../std/sys/drv/intel_xe_drv";
import { CompositorScanoutArgs } from "../std/sys/servers/compositor_server";

function klog(msg: ptr<u8>, len: i32): void {
  host_print(msg as usize, len);
  let nl: usize = stdAlloc(4);
  store<u8>(nl, 10 as u8);
  host_print(nl, 1);
}

fn failStep(code: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 70 as u8);
  store<u8>(buf + 1, 65 as u8);
  store<u8>(buf + 2, 73 as u8);
  store<u8>(buf + 3, 76 as u8);
  store<u8>(buf + 4, 32 as u8);
  store<u8>(buf + 5, (48 + ((code / 100) % 10)) as u8);
  store<u8>(buf + 6, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 7, (48 + (code % 10)) as u8);
  store<u8>(buf + 8, 10 as u8);
  host_print(buf, 9);
  return code;
}

@Provide
fn provideDesktopKernelConfig(): KernelConfig {
  let cfgBytes: i32 = kernelConfigRequiredBytes(4, 2);
  let cfgMem: usize = stdAlloc(cfgBytes);
  let cfgPtr: usize = kernelConfigDefaultBufferAt(cfgMem, 4, 2);
  let cfg: KernelConfig = changetype<KernelConfig>(cfgPtr);

  let ramBytes: usize = 512 * 1024;
  let ramBase: usize = alignUpPage(stdAlloc((ramBytes as i32) + 4096));
  kernelConfigAddRegion(cfgPtr, ramBase, ramBytes, MEM_KIND_RAM, MM_READ | MM_WRITE);

  cfg.sched.smpCores = 1;
  cfg.sched.maxThreads = 8;
  cfg.caps.maxObjects = 64;
  cfg.caps.maxCdtNodes = 128;
  cfg.caps.defaultCSpaceSlots = 24;
  cfg.ioRing.defaultSqPow2 = 8;
  cfg.ioRing.defaultCqPow2 = 8;
  cfg.ioRing.maxRegBufs = 4;
  return cfg;
}

@Provide
fn provideDesktopBootKernel(cfg: KernelConfig, hal: ArchHal): MicroKernel {
  return provideMicroKernel(cfg, hal);
}

// --- Track A: Shell + Output + DataDevice + Keymap + Capture ---
function testTrackAShellProtocols(mk: MicroKernel): i32 {
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  presentSceneInitAt(scPtr, stdAlloc(presentSceneRequiredBytes(12, 8)), 12, 8);
  let tokA: i64 = 101 as i64;
  let tokB: i64 = 202 as i64;

  let sidA: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tokA);
  let sidB: i32 = presentSceneCreateSurface(scPtr, 4, 4, 16, PIX_FMT_RGBA8, tokB);
  let sidP: i32 = presentSceneCreateSurface(scPtr, 2, 2, 8, PIX_FMT_RGBA8, tokA);
  let sidL: i32 = presentSceneCreateSurface(scPtr, 8, 1, 32, PIX_FMT_RGBA8, tokA);
  let nidA: i32 = presentSceneCreateNode(scPtr, 0, tokA);
  let nidB: i32 = presentSceneCreateNode(scPtr, 0, tokB);
  let nidP: i32 = presentSceneCreateNode(scPtr, 0, tokA);
  let nidL: i32 = presentSceneCreateNode(scPtr, 0, tokA);
  presentSceneBindSurface(scPtr, nidA, sidA, tokA);
  presentSceneBindSurface(scPtr, nidB, sidB, tokB);
  presentSceneBindSurface(scPtr, nidP, sidP, tokA);
  presentSceneBindSurface(scPtr, nidL, sidL, tokA);

  // 1) Shell: toplevel configure/ack, interactive move serial check, popup, layer, activation
  let mgrPtr: usize = stdAlloc(sizeof(ShellManager));
  shellManagerInitAt(mgrPtr, stdAlloc(shellManagerRequiredBytes(8)), 8, scPtr);
  let shA: i32 = shellCreateToplevel(mgrPtr, nidA, sidA, tokA);
  let shB: i32 = shellCreateToplevel(mgrPtr, nidB, sidB, tokB);
  let shPop: i32 = shellCreatePopup(mgrPtr, shA, nidP, sidP, 55, tokA);
  let shLay: i32 = shellCreateLayer(mgrPtr, nidL, sidL, SHELL_ANCHOR_TOP, 32, tokA);
  if (shA < 0 || shB < 0 || shPop < 0 || shLay < 0) return failStep(101);

  let ser: i32 = shellConfigure(mgrPtr, shA, 4, 4, SHELL_STATE_MAXIMIZED);
  if (ser <= 0) return failStep(102);
  if (shellAckConfigure(mgrPtr, shA, tokB, ser) != KERR_PERM) return failStep(103);
  if (shellAckConfigure(mgrPtr, shA, tokA, ser) != KERR_OK) return failStep(104);
  if (changetype<PresentNode>(presentSceneNodePtr(scPtr, nidA)).width != 4) return failStep(105);

  if (shellStartInteractiveMove(mgrPtr, shA, tokA, 99, 77) != KERR_PERM) return failStep(106);
  if (shellStartInteractiveMove(mgrPtr, shA, tokA, 77, 77) != KERR_OK) return failStep(107);
  if (shellActivate(mgrPtr, shB) != KERR_OK) return failStep(108);
  if ((changetype<ShellSurface>(shellSurfacePtr(mgrPtr, shB)).stateFlags & SHELL_STATE_ACTIVATED) == 0) {
    return failStep(109);
  }

  // 2) Multi-output topology, 1.5x fractional HiDPI scaling, hardware cursor
  let omPtr: usize = stdAlloc(sizeof(PresentOutputManager));
  presentOutputMgrInitAt(omPtr, stdAlloc(presentOutputMgrRequiredBytes(4)), 4);
  let out0: i32 = presentOutputAdd(omPtr, 0, 0, 1920, 1080, 60000, 3, 2, 0 as usize, 0 as usize);
  let out1: i32 = presentOutputAdd(omPtr, 1920, 0, 2560, 1440, 120000, 2, 1, 0 as usize, 0 as usize);
  if (out0 != 0 || out1 != 1) return failStep(110);
  if (presentOutputLogicalToPhysical(presentOutputPtr(omPtr, out0), 100) != 150) return failStep(111);
  if (presentOutputFindAt(omPtr, 2000, 100) != out1) return failStep(112);
  presentOutputSetCursor(presentOutputPtr(omPtr, out0), sidP, 12, 34, 1);
  if (changetype<PresentOutput>(presentOutputPtr(omPtr, out0)).cursorX != 12) return failStep(113);

  // 3) Capability-gated Clipboard & Drag-and-Drop
  let csSrv: usize = stdAlloc(sizeof(CSpace));
  let csCliA: usize = stdAlloc(sizeof(CSpace));
  let csCliB: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csSrv, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csCliA, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csCliB, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPoolPtr);

  let clipVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let clipId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, clipVmo, 0 as i64, 0 as i64);
  let srvClipCap: i32 = cspaceMint(csSrv, CAP_OBJ_VMO, clipId, CAP_ALL, 0 as i64);
  let msgBuf: usize = stdAlloc(16);
  store<i32>(msgBuf, 0x434C4950); // "CLIP"
  vmoWrite(clipVmo, 0 as usize, msgBuf, 4);

  let ddPtr: usize = stdAlloc(sizeof(DataDeviceManager));
  dataDeviceInit(ddPtr, csSrv);
  // Non-focused tokB cannot overwrite selection
  if (dataDeviceSetSelection(ddPtr, tokB, tokA, srvClipCap, MIME_TEXT_UTF8, 4, 1) != KERR_PERM) {
    return failStep(114);
  }
  if (dataDeviceSetSelection(ddPtr, tokA, tokA, srvClipCap, MIME_TEXT_UTF8 | MIME_TEXT_PLAIN, 4, 1) != KERR_OK) {
    return failStep(115);
  }

  let outLen: ptr<i32> = stdAlloc(4) as ptr<i32>;
  // Non-focused tokA cannot paste when tokB now has focus; focused tokB gets read-only derived VMO
  if (dataDevicePaste(ddPtr, tokA, tokB, csCliA, MIME_TEXT_UTF8, outLen) != KERR_PERM) return failStep(116);
  let pastedCap: i32 = dataDevicePaste(ddPtr, tokB, tokB, csCliB, MIME_TEXT_UTF8, outLen);
  if (pastedCap < 0 || outLen[0] != 4) return failStep(117);
  let slotChk: usize = stdAlloc(sizeof(CapSlot));
  if (cspaceLookup(csCliB, pastedCap, CAP_READ | CAP_MAP, slotChk) != KERR_OK) return failStep(118);
  if ((changetype<CapSlot>(slotChk).rights & CAP_WRITE) != 0) return failStep(119);

  // Drag-and-drop with input serial proof
  if (dataDeviceStartDrag(ddPtr, tokA, 99, 77, srvClipCap, MIME_TEXT_PLAIN, 4, nidP) != KERR_PERM) {
    return failStep(120);
  }
  if (dataDeviceStartDrag(ddPtr, tokA, 77, 77, srvClipCap, MIME_TEXT_PLAIN, 4, nidP) != KERR_OK) {
    return failStep(121);
  }
  let dropCap: i32 = dataDeviceDrop(ddPtr, tokB, csCliB, MIME_TEXT_PLAIN, outLen);
  if (dropCap < 0 || outLen[0] != 4) return failStep(122);

  // 4) Keymap modifier + UTF-8 translation ('Shift' + 'A' -> 'A')
  let ksPtr: usize = stdAlloc(sizeof(KeymapState));
  keymapInit(ksPtr, 400000000 as i64, 30000000 as i64);
  keymapUpdateModifier(ksPtr, KEY_LEFTSHIFT, 1);
  let utfOut: usize = stdAlloc(8);
  if (keymapTranslateUtf8(ksPtr, KEY_A, utfOut, 8) != 1 || load<u8>(utfOut) != (65 as u8)) {
    return failStep(123);
  }
  keymapUpdateModifier(ksPtr, KEY_LEFTSHIFT, 0);
  if (keymapTranslateUtf8(ksPtr, KEY_A, utfOut, 8) != 1 || load<u8>(utfOut) != (97 as u8)) {
    return failStep(124);
  }

  // 5) Capability-gated Capture source -> MediaGraph pipeline
  let poolA: usize = stdAlloc(sizeof(MediaBufferPool));
  let bufA: usize = stdAlloc(64);
  mediaPoolInitAt(poolA, stdAlloc(mediaPoolRequiredBytes(1)), 1, 64, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(poolA, 0, bufA, 64, 1);
  let sA: i32 = mediaPoolAcquireProduce(poolA);
  for (let i: i32 = 0; i < 16; i++) store<i32>(bufA + ((i * 4) as usize), 0xFF55AA77 as i32);
  mediaPoolCommitProduce(poolA, sA, 100 as i64, 1, 1);

  let dstFb: usize = stdAlloc(64);
  let compPtr: usize = stdAlloc(sizeof(PresentCompositor));
  presentCompositorInit(compPtr, scPtr, 0 as usize, dstFb, 4, 4, 16, 0xFF000000 as i32, 0 as usize);
  presentCompositorCommitSurface(compPtr, sidA, tokA, poolA, sA, 0 as usize);
  presentCompositorComposeFrame(compPtr, 100 as i64);

  let capSrcPtr: usize = stdAlloc(sizeof(PresentCaptureSource));
  presentCaptureInit(capSrcPtr, compPtr, scPtr, sidA, tokA);
  let capBuf: usize = stdAlloc(64);
  if (presentCaptureReadFrame(capSrcPtr, tokB, capBuf, 64) != KERR_PERM) return failStep(125);

  let cgPtr: usize = stdAlloc(sizeof(MediaGraph));
  mediaGraphInitAt(cgPtr, stdAlloc(mediaGraphRequiredBytes(2, 2)), 2, 2);
  let pCap: usize = stdAlloc(sizeof(MediaBufferPool));
  mediaPoolInitAt(pCap, stdAlloc(mediaPoolRequiredBytes(1)), 1, 64, MEDIA_KIND_VIDEO);
  mediaPoolAttachSlot(pCap, 0, stdAlloc(64), 64, 2);
  let nCapProd: i32 = mediaGraphAddCallbackNode(
    cgPtr, MEDIA_NODE_PRODUCER, fnAddr(presentCaptureGraphProducerCallback), 0, 0.0, capSrcPtr
  );
  let nCapSink: i32 = mediaGraphAddNode(cgPtr, MEDIA_NODE_SINK, MEDIA_OP_NONE, 64, 0.0, capBuf);
  mediaGraphConnect(cgPtr, nCapProd, nCapSink, pCap, CAP_READ | CAP_WRITE, CAP_READ);
  if (mediaGraphTick(cgPtr, 200 as i64) != KERR_OK) return failStep(126);
  if (load<i32>(capBuf) != (0xFF55AA77 as i32)) return failStep(127);

  vmoDestroy(slabPtr, pmmPtr, clipVmo);
  klog("TRACK A SHELL+OUTPUT+DATA+KEYMAP+CAPTURE OK" as ptr<u8>, 43);
  return 0;
}

// --- Track B: Intel HD Audio Physical Driver ---
function testTrackBHdaAudio(mk: MicroKernel): i32 {
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  let hdaMmio: usize = stdAlloc(1024);
  hdaSimSetup(hdaMmio);

  let hdaDevPtr: usize = stdAlloc(sizeof(HdaDev));
  let hdaDmaMem: usize = stdAlloc(hdaRequiredBytes(4));
  if (hdaInitAt(hdaDevPtr, hdaMmio, hdaDmaMem, 4, 48000, 2) != KERR_OK) return failStep(201);

  let hdaDev: HdaDev = changetype<HdaDev>(hdaDevPtr);
  if ((hdaDev.codecMask & 1) == 0) return failStep(202);

  let pcmVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, true);
  if (pcmVmo == 0) return failStep(203);
  let pcmPhys: usize = vmoPhysAt(pcmVmo, 0);

  if (hdaAttachBdlVmo(hdaDevPtr, 0, pcmPhys, 2048, 1) != KERR_OK) return failStep(204);
  if (hdaAttachBdlVmo(hdaDevPtr, 1, pcmPhys + (2048 as usize), 2048, 1) != KERR_OK) return failStep(205);

  let hdaNotif: usize = stdAlloc(sizeof(Notification));
  notifInit(hdaNotif);
  hdaSetIrqNotif(hdaDevPtr, hdaNotif, 8 as i64);

  if (hdaStartStream(hdaDevPtr, 4096, 1) != KERR_OK) return failStep(206);
  if (hdaDev.running != 1) return failStep(207);

  hdaSimTriggerIoc(hdaDevPtr, 2048);
  if (hdaHandleIrq(hdaDevPtr, mk.schedPtr) != 1) return failStep(208);
  if (notifTryPoll(hdaNotif, 8 as i64) != (8 as i64)) return failStep(209);
  if (hdaDev.framesCompleted != (1 as i64)) return failStep(210);

  hdaStopStream(hdaDevPtr);
  if (hdaDev.running != 0) return failStep(211);

  vmoDestroy(slabPtr, pmmPtr, pcmVmo);
  klog("TRACK B HDA AUDIO OK" as ptr<u8>, 20);
  return 0;
}

// --- Track C: Intel Display Engine + Xe-LPG GPU Driver ---
function testTrackCIntelDisplayAndXe(mk: MicroKernel): i32 {
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  // 1) Intel Display Engine: Pipe A / Plane 1A Atomic Flip + VBLANK IRQ -> MediaClock + Notification
  let dispMmio: usize = stdAlloc(1024);
  intelDispSimSetup(dispMmio, 64, 64);

  let clkPtr: usize = stdAlloc(sizeof(MediaClock));
  mediaClockInit(clkPtr, 0 as i64, 16666667 as i64);
  let vbNotif: usize = stdAlloc(sizeof(Notification));
  notifInit(vbNotif);

  let dispDevPtr: usize = stdAlloc(sizeof(IntelDispDev));
  if (intelDispInitAt(dispDevPtr, dispMmio, 64, 64, 256, clkPtr, vbNotif, 4 as i64, 1) != KERR_OK) {
    return failStep(301);
  }

  let surfVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, true);
  if (surfVmo == 0) return failStep(302);
  let surfPhys: usize = vmoPhysAt(surfVmo, 0);

  let saPtr: usize = stdAlloc(sizeof(CompositorScanoutArgs));
  let sa: CompositorScanoutArgs = changetype<CompositorScanoutArgs>(saPtr);
  sa.ctxPtr = dispDevPtr;
  sa.dstPtr = surfPhys;
  sa.width = 64;
  sa.height = 64;
  sa.strideBytes = 256;
  sa.frameSeq = 1;
  if (intelDispScanoutCallback(saPtr) != KERR_OK) return failStep(303);

  let dispDev: IntelDispDev = changetype<IntelDispDev>(dispDevPtr);
  if (dispDev.pendingSurfPhys != (surfPhys as i64)) return failStep(304);

  intelDispSimTriggerVblank(dispDevPtr);
  if (intelDispHandleVblankIrq(dispDevPtr, mk.schedPtr) != 1) return failStep(305);
  if (dispDev.activeSurfPhys != (surfPhys as i64) || dispDev.flipsCompleted != (1 as i64)) {
    return failStep(306);
  }
  if (changetype<MediaClock>(clkPtr).frameSeq != (1 as i64)) return failStep(307);
  if (notifTryPoll(vbNotif, 4 as i64) != (4 as i64)) return failStep(308);

  // 2) Intel Xe-LPG GPU: PPGTT VMO mapping + MI_BATCH_BUFFER_START + MediaTimelineFence signal
  let xeMmio: usize = stdAlloc(512);
  intelXeSimSetup(xeMmio);
  let xeDevPtr: usize = stdAlloc(sizeof(IntelXeDev));
  if (intelXeInitAt(xeDevPtr, xeMmio, stdAlloc(intelXeRequiredBytes(4096, 16)), 4096, 16, 1) != KERR_OK) {
    return failStep(309);
  }

  let batchVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, true);
  let batchPhys: usize = vmoPhysAt(batchVmo, 0);
  if (intelXeMapVmoPpgtt(xeDevPtr, 0, surfPhys, 1) != KERR_OK) return failStep(310);
  if (intelXeMapVmoPpgtt(xeDevPtr, 1, batchPhys, 0) != KERR_OK) return failStep(311);

  let fencePtr: usize = stdAlloc(sizeof(MediaTimelineFence));
  let xeNotif: usize = stdAlloc(sizeof(Notification));
  notifInit(xeNotif);
  mediaTimelineInit(fencePtr, 0 as i64);
  mediaTimelineBindNotif(fencePtr, xeNotif, 16 as i64);
  mediaTimelineArmWait(fencePtr, mk.schedPtr, 100 as i64);

  if (intelXeEmitBatch(xeDevPtr, batchPhys, fencePtr, 100 as i64) != KERR_OK) return failStep(312);
  if (intelXeSimExecuteRing(xeDevPtr, mk.schedPtr, fencePtr, 100 as i64) != 1) return failStep(313);
  if (mediaTimelineValue(fencePtr) != (100 as i64)) return failStep(314);
  if (notifTryPoll(xeNotif, 16 as i64) != (16 as i64)) return failStep(315);

  vmoDestroy(slabPtr, pmmPtr, surfVmo);
  vmoDestroy(slabPtr, pmmPtr, batchVmo);
  klog("TRACK C INTEL-DISP+XE OK" as ptr<u8>, 24);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(128);
  diBootAll();

  let mkPtr: usize = kernelGetLastBooted();
  if (mkPtr == 0) return failStep(1);
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);

  let rc: i32 = testTrackAShellProtocols(mk);
  if (rc != 0) return rc;

  rc = testTrackBHdaAudio(mk);
  if (rc != 0) return rc;

  rc = testTrackCIntelDisplayAndXe(mk);
  if (rc != 0) return rc;

  klog("DESKTOP-DRIVERS-TEST OK" as ptr<u8>, 23);
  return 0;
}

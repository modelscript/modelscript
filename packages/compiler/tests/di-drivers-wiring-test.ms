// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage 307 Verification Suite: Boot-Time DI Graph, Driver Backend Interfaces,
// and End-to-End Server Wiring (Track A Shell + HDA / VirtIO-Snd / IntelDisp / Xe-LPG / VirtIO-Input).

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_OK,
  MM_READ,
  MM_WRITE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import { ArchHal } from "../std/sys/arch/hal";
import { provideWasmSimHal } from "../std/sys/arch/wasm_sim";
import {
  CAP_ALL,
  CAP_READ,
  CAP_SEND,
  CAP_WRITE,
} from "../std/sys/cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_NOTIFICATION,
  CAP_OBJ_VMO,
  capObjAlloc,
} from "../std/sys/cap/objects";
import {
  CSpace,
  cspaceInitAt,
  cspaceMint,
  cspaceRequiredBytes,
} from "../std/sys/cap/cspace";
import { vmoCreate, vmoPhysAt, vmoWrite } from "../std/sys/mm/vmo";
import {
  Endpoint,
  IpcMessage,
  Notification,
  ipcCall,
  ipcEndpointInit,
  notifInit,
  notifTryPoll,
} from "../std/sys/micro/ipc";
import { microThreadSpawn } from "../std/sys/micro/sched";
import {
  KernelConfig,
  MEM_KIND_RAM,
  kernelConfigAddRegion,
  kernelConfigDefaultBufferAt,
  kernelConfigRequiredBytes,
} from "../std/sys/config/config";
import { MicroKernel, kernelGetLastBooted, provideMicroKernel } from "../std/sys/config/boot";

import { diDestroyCount, diGetCached, diGetDestroyLifo, diResolve, diResolveAll } from "../std/runtime/di";
import { MEDIA_KIND_AUDIO, MEDIA_KIND_VIDEO, PIX_FMT_RGBA8 } from "../std/media/format";
import { MediaClock, mediaClockInit } from "../std/media/clock";
import { MediaBufferPool, mediaPoolRequiredBytes } from "../std/media/pool";
import { MediaTimelineFence, mediaTimelineInit, mediaTimelineValue } from "../std/media/sync";
import { PresentScene, presentSceneNodePtr, presentSceneRequiredBytes, PresentNode } from "../std/present/scene";
import { PresentCompositor } from "../std/present/compositor";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_POINTER_DOWN,
  PresentInputRouter,
  presentInputRouterInitAt,
  presentInputRouterRequiredBytes,
} from "../std/present/input";
import { ScanoutLfbTarget, presentScanoutLfbInit } from "../std/present/scanout";
import {
  SHELL_STATE_ACTIVATED,
  ShellManager,
  ShellSurface,
  shellManagerInitAt,
  shellManagerRequiredBytes,
  shellSurfacePtr,
} from "../std/present/shell";
import {
  PresentOutputManager,
  presentOutputAdd,
  presentOutputMgrInitAt,
  presentOutputMgrRequiredBytes,
} from "../std/present/output";
import { DataDeviceManager, dataDeviceInit } from "../std/present/data_device";
import { KeymapState, KEY_LEFTSHIFT, MOD_SHIFT, keymapInit } from "../std/present/keymap";
import { PresentCaptureSource, presentCaptureInit } from "../std/present/capture";

import {
  HdaDev,
  hdaInitAt,
  hdaRequiredBytes,
  hdaSetIrqNotif,
  hdaSimSetup,
  hdaSimTriggerIoc,
} from "../std/sys/drv/hda";
import {
  VirtioSndDev,
  virtioSndAttachSimSink,
  virtioSndInitAt,
  virtioSndRingBytes,
  virtioSndSetIrqNotif,
  virtioSndSimProcess,
  virtioSndSimSetup,
} from "../std/sys/drv/virtio_snd";
import {
  IntelDispDev,
  intelDispInitAt,
  intelDispSimSetup,
  intelDispSimTriggerVblank,
} from "../std/sys/drv/intel_disp";
import {
  IntelXeDev,
  intelXeInitAt,
  intelXeRequiredBytes,
  intelXeSimSetup,
} from "../std/sys/drv/intel_xe_drv";
import {
  VIRTIO_ABS_X,
  VIRTIO_ABS_Y,
  VIRTIO_BTN_LEFT,
  VIRTIO_EV_ABS,
  VIRTIO_EV_KEY,
  VIRTIO_EV_SYN,
  VirtioInputDev,
  virtioInputInitAt,
  virtioInputRingBytes,
  virtioInputSimPushRaw,
  virtioInputSimSetup,
} from "../std/sys/drv/virtio_input";
import {
  AUDIO_DRV_HDA,
  AUDIO_DRV_VIRTIO_SND,
  AudioBackend,
  DISP_DRV_INTEL,
  DISP_DRV_LFB,
  DisplayBackend,
  GPU_DRV_INTEL_XE,
  GpuBackend,
  INPUT_DRV_VIRTIO,
  InputBackend,
  audioBackendBindHda,
  audioBackendBindVirtioSnd,
  displayBackendBindIntelDisp,
  displayBackendBindLfb,
  displayBackendHandleVblankIrq,
  gpuBackendBindIntelXe,
  gpuBackendEmitBatch,
  gpuBackendExecSim,
  gpuBackendMapVmo,
  inputBackendBindVirtioInput,
} from "../std/sys/drv/backends";
import {
  COMP_SVC_COMMIT_VMO,
  COMP_SVC_COMPOSE,
  COMP_SVC_CREATE_SURFACE,
  COMP_SVC_POLL_INPUT,
  COMP_SVC_REGISTER_INPUT,
  COMP_SVC_SET_LAYOUT,
  COMP_SVC_SHELL_ACK_CONFIGURE,
  COMP_SVC_SHELL_CONFIGURE,
  COMP_SVC_SHELL_CREATE_TOPLEVEL,
  CompositorServer,
  compositorServerHandleIpcOnce,
  compositorServerInitAt,
  compositorServerPoolSlotsRequiredBytes,
  compositorServerPoolsRequiredBytes,
  compositorServerRequiredBytes,
} from "../std/sys/servers/compositor_server";
import {
  MediaServer,
  mediaServerHandleAudioIrq,
  mediaServerInitAt,
  mediaServerPumpAudio,
  mediaServerRequiredBytes,
  mediaServerSetAudioBackend,
} from "../std/sys/servers/media_server";
import {
  DI_DESTROY_AUDIO_HDA,
  DI_DESTROY_AUDIO_VIRTIO,
  DI_DESTROY_CAPTURE_SRC,
  DI_DESTROY_COMP_SRV,
  DI_DESTROY_DATA_DEVICE,
  DI_DESTROY_DISP_INTEL,
  DI_DESTROY_DISP_LFB,
  DI_DESTROY_GPU_XE,
  DI_DESTROY_INPUT_VIRTIO,
  DI_DESTROY_KEYMAP,
  DI_DESTROY_MEDIA_SRV,
  DI_DESTROY_OUTPUT_MGR,
  DI_DESTROY_SHELL_MGR,
  DI_TYPE_AUDIO_BACKEND,
  DI_TYPE_AUDIO_HDA,
  DI_TYPE_AUDIO_VIRTIO,
  DI_TYPE_CAPTURE_SRC,
  DI_TYPE_COMPOSITOR_SRV,
  DI_TYPE_DATA_DEVICE,
  DI_TYPE_DISPLAY_BACKEND,
  DI_TYPE_DISP_INTEL,
  DI_TYPE_DISP_LFB,
  DI_TYPE_GPU_BACKEND,
  DI_TYPE_GPU_INTEL_XE,
  DI_TYPE_INPUT_BACKEND,
  DI_TYPE_INPUT_VIRTIO,
  DI_TYPE_KEYMAP,
  DI_TYPE_MEDIA_SRV,
  DI_TYPE_OUTPUT_MGR,
  DI_TYPE_SHELL_MGR,
  desktopDiAddServerDependencies,
  desktopDiCreate,
  desktopDiRegisterSingleton,
  desktopDiVerifyAndWire,
} from "../std/sys/servers/desktop_di";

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
fn provideDiTestKernelConfig(): KernelConfig {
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
  cfg.caps.defaultCSpaceSlots = 32;
  cfg.ioRing.defaultSqPow2 = 8;
  cfg.ioRing.defaultCqPow2 = 8;
  cfg.ioRing.maxRegBufs = 4;
  return cfg;
}

@Provide
fn provideDiTestArchHal(): ArchHal {
  return provideWasmSimHal();
}

@Module
export fn diBootAll(): void {
  let hal: ArchHal = provideDiTestArchHal();
  let cfg: KernelConfig = provideDiTestKernelConfig();
  let _mk: MicroKernel = provideMicroKernel(cfg, hal);
}

export fn main(): i32 {
  stdArenaInit(128);
  diBootAll();

  let mkPtr: usize = kernelGetLastBooted();
  if (mkPtr == 0) return failStep(1);
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);
  let schedPtr: usize = mk.schedPtr;
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  // 1) Set up server & client CSpaces, threads, Endpoints, display VMO
  let csSrv: usize = stdAlloc(sizeof(CSpace));
  let csApp: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csSrv, stdAlloc(cspaceRequiredBytes(32)), 32, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csApp, stdAlloc(cspaceRequiredBytes(32)), 32, objTblPtr, cdtPoolPtr);

  let tComp: i32 = microThreadSpawn(schedPtr, 0, 24, 0 as usize, csSrv);
  let tMed: i32 = microThreadSpawn(schedPtr, 0, 22, 0 as usize, csSrv);
  let tApp: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csApp);
  if (tComp < 0 || tMed < 0 || tApp < 0) return failStep(2);

  let compEpPtr: usize = stdAlloc(sizeof(Endpoint));
  let medEpPtr: usize = stdAlloc(sizeof(Endpoint));
  let appInEpPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(compEpPtr);
  ipcEndpointInit(medEpPtr);
  ipcEndpointInit(appInEpPtr);

  let compEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, compEpPtr, 0 as i64, 0 as i64);
  let medEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, medEpPtr, 0 as i64, 0 as i64);
  let appInEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, appInEpPtr, 0 as i64, 0 as i64);

  let compEpCap: i32 = cspaceMint(csSrv, CAP_OBJ_ENDPOINT, compEpId, CAP_ALL, 0 as i64);
  let medEpCap: i32 = cspaceMint(csSrv, CAP_OBJ_ENDPOINT, medEpId, CAP_ALL, 0 as i64);
  let appInEpCap: i32 = cspaceMint(csApp, CAP_OBJ_ENDPOINT, appInEpId, CAP_ALL, 0 as i64);

  let dispVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let dispVmoId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, dispVmo, 0 as i64, 0 as i64);
  let dispVmoCap: i32 = cspaceMint(csSrv, CAP_OBJ_VMO, dispVmoId, CAP_READ | CAP_WRITE, 0 as i64);

  // 2) Instantiate CompositorServer + MediaServer
  let compSrvPtr: usize = stdAlloc(compositorServerRequiredBytes());
  let scenePtr: usize = stdAlloc(sizeof(PresentScene));
  let compCtxPtr: usize = stdAlloc(sizeof(PresentCompositor));
  if (compositorServerInitAt(
    compSrvPtr, csSrv, objTblPtr, schedPtr, compEpCap, dispVmoCap,
    4, 4, 16, 0xFF000000 as i32,
    scenePtr, stdAlloc(presentSceneRequiredBytes(8, 4)), 8, 4,
    compCtxPtr, stdAlloc(compositorServerPoolsRequiredBytes()), stdAlloc(compositorServerPoolSlotsRequiredBytes())
  ) != KERR_OK) return failStep(3);

  let rtrPtr: usize = stdAlloc(sizeof(PresentInputRouter));
  presentInputRouterInitAt(rtrPtr, stdAlloc(presentInputRouterRequiredBytes(8)), 8);

  let medSrvPtr: usize = stdAlloc(mediaServerRequiredBytes());
  let medPoolPtr: usize = stdAlloc(sizeof(MediaBufferPool));
  if (mediaServerInitAt(
    medSrvPtr, csSrv, objTblPtr, medEpCap, medPoolPtr, stdAlloc(mediaPoolRequiredBytes(4)),
    4, 2048, MEDIA_KIND_AUDIO, 0 as usize
  ) != KERR_OK) return failStep(4);

  // 3) Instantiate concrete drivers & wrap in uniform Backends
  // Audio 1: Intel HDA
  let hdaMmio: usize = stdAlloc(1024);
  hdaSimSetup(hdaMmio);
  let hdaDevPtr: usize = stdAlloc(sizeof(HdaDev));
  if (hdaInitAt(hdaDevPtr, hdaMmio, stdAlloc(hdaRequiredBytes(4)), 4, 48000, 2) != KERR_OK) return failStep(5);
  let hdaNotif: usize = stdAlloc(sizeof(Notification));
  notifInit(hdaNotif);
  hdaSetIrqNotif(hdaDevPtr, hdaNotif, 2 as i64);
  let hdaBackendPtr: usize = stdAlloc(sizeof(AudioBackend));
  if (audioBackendBindHda(hdaBackendPtr, hdaDevPtr) != KERR_OK) return failStep(6);

  // Audio 2: VirtIO-Snd
  let vsndMmio: usize = stdAlloc(512);
  virtioSndSimSetup(vsndMmio, 8);
  let vsndDevPtr: usize = stdAlloc(sizeof(VirtioSndDev));
  if (virtioSndInitAt(vsndDevPtr, vsndMmio, stdAlloc(virtioSndRingBytes(8)), 8, 48000, 2, 0) != KERR_OK) return failStep(7);
  let vsndSink: usize = stdAlloc(2048);
  virtioSndAttachSimSink(vsndDevPtr, vsndSink, 2048);
  let vsndNotif: usize = stdAlloc(sizeof(Notification));
  notifInit(vsndNotif);
  virtioSndSetIrqNotif(vsndDevPtr, vsndNotif, 2 as i64);
  let vsndBackendPtr: usize = stdAlloc(sizeof(AudioBackend));
  if (audioBackendBindVirtioSnd(vsndBackendPtr, vsndDevPtr) != KERR_OK) return failStep(8);

  // Display 1: Intel Display Engine + VBLANK Notification
  let dispMmio: usize = stdAlloc(1024);
  intelDispSimSetup(dispMmio, 4, 4);
  let dispClkPtr: usize = stdAlloc(sizeof(MediaClock));
  mediaClockInit(dispClkPtr, 0 as i64, 16666667 as i64);
  let vbNotif: usize = stdAlloc(sizeof(Notification));
  notifInit(vbNotif);
  let intelDispPtr: usize = stdAlloc(sizeof(IntelDispDev));
  if (intelDispInitAt(intelDispPtr, dispMmio, 4, 4, 16, dispClkPtr, vbNotif, 8 as i64, 1) != KERR_OK) return failStep(9);
  let intelDispBackendPtr: usize = stdAlloc(sizeof(DisplayBackend));
  if (displayBackendBindIntelDisp(intelDispBackendPtr, intelDispPtr) != KERR_OK) return failStep(10);

  // Display 2: Software LFB fallback
  let lfbBuf: usize = stdAlloc(64);
  let lfbTargetPtr: usize = stdAlloc(sizeof(ScanoutLfbTarget));
  presentScanoutLfbInit(lfbTargetPtr, lfbBuf, 16, 0);
  let lfbBackendPtr: usize = stdAlloc(sizeof(DisplayBackend));
  if (displayBackendBindLfb(lfbBackendPtr, lfbTargetPtr) != KERR_OK) return failStep(11);

  // GPU: Intel Xe-LPG
  let xeMmio: usize = stdAlloc(512);
  intelXeSimSetup(xeMmio);
  let xeDevPtr: usize = stdAlloc(sizeof(IntelXeDev));
  if (intelXeInitAt(xeDevPtr, xeMmio, stdAlloc(intelXeRequiredBytes(4096, 16)), 4096, 16, 1) != KERR_OK) return failStep(12);
  let xeBackendPtr: usize = stdAlloc(sizeof(GpuBackend));
  if (gpuBackendBindIntelXe(xeBackendPtr, xeDevPtr) != KERR_OK) return failStep(13);

  // Input: VirtIO-Input
  let inMmio: usize = stdAlloc(512);
  virtioInputSimSetup(inMmio, 16);
  let inDevPtr: usize = stdAlloc(sizeof(VirtioInputDev));
  if (virtioInputInitAt(inDevPtr, inMmio, stdAlloc(virtioInputRingBytes(16)), 16) != KERR_OK) return failStep(14);
  let inBackendPtr: usize = stdAlloc(sizeof(InputBackend));
  if (inputBackendBindVirtioInput(inBackendPtr, inDevPtr) != KERR_OK) return failStep(15);

  // Track A Shell & Presentation Managers
  let shellMgrPtr: usize = stdAlloc(sizeof(ShellManager));
  shellManagerInitAt(shellMgrPtr, stdAlloc(shellManagerRequiredBytes(8)), 8, scenePtr);
  let outMgrPtr: usize = stdAlloc(sizeof(PresentOutputManager));
  presentOutputMgrInitAt(outMgrPtr, stdAlloc(presentOutputMgrRequiredBytes(4)), 4);
  presentOutputAdd(outMgrPtr, 0, 0, 1920, 1080, 60000, 1, 1, 0 as usize, 0 as usize);
  let dataDevPtr: usize = stdAlloc(sizeof(DataDeviceManager));
  dataDeviceInit(dataDevPtr, csSrv);
  let keymapPtr: usize = stdAlloc(sizeof(KeymapState));
  keymapInit(keymapPtr, 400000000 as i64, 40000000 as i64);
  let capSrcPtr: usize = stdAlloc(sizeof(PresentCaptureSource));
  presentCaptureInit(capSrcPtr, compCtxPtr, scenePtr, -1, 777 as i64);

  // 4) Build & verify Boot-Time DI Graph (`std/runtime/di.ms` + `desktop_di.ms`)
  let diPtr: usize = desktopDiCreate();
  if (diPtr == 0) return failStep(20);

  desktopDiRegisterSingleton(diPtr, DI_TYPE_AUDIO_HDA, "hda" as usize, 3, 1, 1, DI_DESTROY_AUDIO_HDA, hdaBackendPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_AUDIO_VIRTIO, "virtio-snd" as usize, 10, 0, 2, DI_DESTROY_AUDIO_VIRTIO, vsndBackendPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_DISP_INTEL, "intel-disp" as usize, 10, 1, 3, DI_DESTROY_DISP_INTEL, intelDispBackendPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_DISP_LFB, "lfb" as usize, 3, 0, 4, DI_DESTROY_DISP_LFB, lfbBackendPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_GPU_INTEL_XE, "intel-xe" as usize, 8, 1, 5, DI_DESTROY_GPU_XE, xeBackendPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_INPUT_VIRTIO, "virtio-in" as usize, 9, 1, 6, DI_DESTROY_INPUT_VIRTIO, inBackendPtr);

  desktopDiRegisterSingleton(diPtr, DI_TYPE_SHELL_MGR, 0 as usize, 0, 1, 7, DI_DESTROY_SHELL_MGR, shellMgrPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_OUTPUT_MGR, 0 as usize, 0, 1, 8, DI_DESTROY_OUTPUT_MGR, outMgrPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_DATA_DEVICE, 0 as usize, 0, 1, 9, DI_DESTROY_DATA_DEVICE, dataDevPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_KEYMAP, 0 as usize, 0, 1, 10, DI_DESTROY_KEYMAP, keymapPtr);
  desktopDiRegisterSingleton(diPtr, DI_TYPE_CAPTURE_SRC, 0 as usize, 0, 1, 11, DI_DESTROY_CAPTURE_SRC, capSrcPtr);

  let compProvId: i32 = desktopDiRegisterSingleton(diPtr, DI_TYPE_COMPOSITOR_SRV, 0 as usize, 0, 1, 12, DI_DESTROY_COMP_SRV, compSrvPtr);
  let medProvId: i32 = desktopDiRegisterSingleton(diPtr, DI_TYPE_MEDIA_SRV, 0 as usize, 0, 1, 13, DI_DESTROY_MEDIA_SRV, medSrvPtr);
  if (compProvId < 0 || medProvId < 0) return failStep(21);

  if (!desktopDiAddServerDependencies(diPtr, compProvId, medProvId, "hda" as usize, 3, "intel-disp" as usize, 10)) {
    return failStep(22);
  }

  // Verify multi-bean subtype discovery via diResolveAll
  let multiIdsPtr: usize = stdAlloc(64);
  let audioCount: i32 = diResolveAll(diPtr, DI_TYPE_AUDIO_BACKEND, multiIdsPtr as ptr<i32>, 8);
  let dispCount: i32 = diResolveAll(diPtr, DI_TYPE_DISPLAY_BACKEND, multiIdsPtr as ptr<i32>, 8);
  if (audioCount != 2 || dispCount != 2) return failStep(23);

  // Verify acyclic DI graph (Tarjan SCC) and wire into CompositorServer & MediaServer
  if (desktopDiVerifyAndWire(diPtr, "hda" as usize, 3, "intel-disp" as usize, 10) != KERR_OK) {
    return failStep(24);
  }
  klog("DI GRAPH + BACKEND DISCOVERY OK" as ptr<u8>, 31);

  // Also set CompositorServer input router so COMP_SVC_POLL_INPUT routes events to app node
  let compSrv: CompositorServer = changetype<CompositorServer>(compSrvPtr);
  compSrv.inputRouterPtr = rtrPtr;

  // 5) Exercise CompositorServer IPC: surface + shell create/configure/ack + VMO commit + compose -> IntelDisp scanout + input poll
  let reqPtr: usize = stdAlloc(sizeof(IpcMessage));
  let repPtr: usize = stdAlloc(sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  let rep: IpcMessage = changetype<IpcMessage>(repPtr);
  let badge: i64 = 777 as i64;

  // Create surface & node
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_CREATE_SURFACE;
  req.w1 = 4 as i64; req.w2 = 4 as i64; req.w3 = 16 as i64; req.w4 = PIX_FMT_RGBA8 as i64;
  if (ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge) != 1) return failStep(30);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(31);
  let sid: i64 = rep.w1;
  let nid: i64 = rep.w2;

  // Set initial node layout at (0,0) 4x4 z=1 opaque
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SET_LAYOUT;
  req.w1 = nid;
  req.w4 = ((4 as i64) << 32) | (4 as i64);
  req.w5 = ((1 as i64) << 32) | ((1 as i64) << 16) | (255 as i64);
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(32);

  // Register app input route
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_REGISTER_INPUT;
  req.capCount = 1; req.cap0 = appInEpCap; req.rights0 = CAP_SEND;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(33);

  // Track A Shell IPC: Create Toplevel -> Configure -> AckConfigure
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SHELL_CREATE_TOPLEVEL;
  req.w1 = nid; req.w2 = sid;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(34);
  let shId: i64 = rep.w1;
  if (shId < (0 as i64)) return failStep(35);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SHELL_CONFIGURE;
  req.w1 = shId; req.w2 = 4 as i64; req.w3 = 4 as i64; req.w4 = SHELL_STATE_ACTIVATED as i64;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(36);
  let cfgSerial: i64 = rep.w1;
  if (cfgSerial <= (0 as i64)) return failStep(37);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_SHELL_ACK_CONFIGURE;
  req.w1 = shId; req.w2 = cfgSerial;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(38);
  let shPtr: usize = shellSurfacePtr(shellMgrPtr, shId as i32);
  if (shPtr == 0 || changetype<ShellSurface>(shPtr).ackedSerial != (cfgSerial as i32)) return failStep(39);

  // App commits VMO zero-copy & composes -> triggers IntelDisp scanout via DisplayBackend!
  let appVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  if (appVmo == 0) return failStep(39);
  let appVmoId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, appVmo, 0 as i64, 0 as i64);
  let appVmoCap: i32 = cspaceMint(csApp, CAP_OBJ_VMO, appVmoId, CAP_ALL, 0 as i64);
  let tmpPix: usize = stdAlloc(64);
  for (let p: i32 = 0; p < 16; p++) {
    store<i32>(tmpPix + ((p * 4) as usize), 0xFF112233 as i32);
  }
  vmoWrite(appVmo, 0 as usize, tmpPix, 64 as usize);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_COMMIT_VMO;
  req.w1 = sid; req.w2 = 64 as i64; req.w3 = 100 as i64;
  req.capCount = 1; req.cap0 = appVmoCap; req.rights0 = CAP_READ;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(40);

  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_COMPOSE;
  req.w1 = 200 as i64;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(41);

  let intelDispDev: IntelDispDev = changetype<IntelDispDev>(intelDispPtr);
  let dispPhys: usize = vmoPhysAt(dispVmo, 0);
  if (intelDispDev.pendingSurfPhys != (dispPhys as i64)) return failStep(42);
  intelDispSimTriggerVblank(intelDispPtr);
  if (displayBackendHandleVblankIrq(intelDispBackendPtr, schedPtr) != 1) return failStep(43);
  if (intelDispDev.flipsCompleted != (1 as i64) || notifTryPoll(vbNotif, 8 as i64) != (8 as i64)) {
    return failStep(44);
  }

  // Push pointer click (sets focus to nid) + KEY_LEFTSHIFT -> poll through COMP_SVC_POLL_INPUT
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_ABS, VIRTIO_ABS_X, 2);
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_ABS, VIRTIO_ABS_Y, 2);
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_SYN, 0, 0);
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_KEY, VIRTIO_BTN_LEFT, 1);
  virtioInputSimPushRaw(inDevPtr, VIRTIO_EV_KEY, KEY_LEFTSHIFT, 1);

  // Poll pointer move
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_POLL_INPUT; req.w1 = 1000 as i64;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(45);

  // Poll pointer click -> focuses node
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_POLL_INPUT; req.w1 = 1010 as i64;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(46);
  if (rep.w1 != (INPUT_EV_POINTER_DOWN as i64) || rep.w3 != nid) return failStep(47);

  // Poll KEY_LEFTSHIFT -> KeymapState updates MOD_SHIFT & routes to focused node
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_POLL_INPUT; req.w1 = 1020 as i64;
  ipcCall(schedPtr, compEpPtr, tApp, reqPtr, repPtr, badge);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(48);
  if (rep.w1 != (INPUT_EV_KEY_DOWN as i64) || rep.w2 != (KEY_LEFTSHIFT as i64) || rep.w3 != nid) {
    return failStep(49);
  }
  if ((changetype<KeymapState>(keymapPtr).mods & MOD_SHIFT) == 0) return failStep(50);
  klog("COMPOSITOR+SHELL+INPUT+DISP WIRING OK" as ptr<u8>, 37);

  // 6) Exercise MediaServer AudioBackend (HDA -> dynamic swap to VirtIO-Snd) & GpuBackend (Intel Xe)
  let pcmVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let pcmPhys: usize = vmoPhysAt(pcmVmo, 0);
  store<i32>(pcmPhys, 0x12345678 as i32);

  // Pump via DI-wired HDA AudioBackend
  if (mediaServerPumpAudio(medSrvPtr, pcmPhys, 2048, 0, 1) != KERR_OK) return failStep(60);
  if (changetype<HdaDev>(hdaDevPtr).running != 1) return failStep(61);
  hdaSimTriggerIoc(hdaDevPtr, 2048);
  if (mediaServerHandleAudioIrq(medSrvPtr, schedPtr) != 1) return failStep(62);
  if (notifTryPoll(hdaNotif, 2 as i64) != (2 as i64)) return failStep(63);

  // Hot-swap AudioBackend by DI qualifier ("virtio-snd") & pump identically through MediaServer!
  let vsProv: i32 = diResolve(diPtr, DI_TYPE_AUDIO_BACKEND, "virtio-snd" as usize, 10);
  if (vsProv < 0) return failStep(64);
  let vsResolved: usize = diGetCached(diPtr, vsProv);
  if (vsResolved != vsndBackendPtr) return failStep(65);
  if (mediaServerSetAudioBackend(medSrvPtr, vsResolved) != KERR_OK) return failStep(66);

  if (mediaServerPumpAudio(medSrvPtr, pcmPhys, 1024, 0, 1) != KERR_OK) return failStep(67);
  if (virtioSndSimProcess(vsndDevPtr) != 1) return failStep(68);
  if (mediaServerHandleAudioIrq(medSrvPtr, schedPtr) != 1) return failStep(69);
  if (notifTryPoll(vsndNotif, 4 as i64) != (4 as i64)) return failStep(70);
  if (load<i32>(vsndSink) != (0x12345678 as i32)) return failStep(71);

  // GpuBackend (Intel Xe) PPGTT + batch submit + timeline completion
  let fencePtr: usize = stdAlloc(sizeof(MediaTimelineFence));
  mediaTimelineInit(fencePtr, 0 as i64);
  if (gpuBackendMapVmo(xeBackendPtr, 0, vmoPhysAt(appVmo, 0), 1) != KERR_OK) return failStep(72);
  if (gpuBackendEmitBatch(xeBackendPtr, pcmPhys, fencePtr, 55 as i64) != KERR_OK) return failStep(73);
  if (gpuBackendExecSim(xeBackendPtr, schedPtr, fencePtr, 55 as i64) != 1) return failStep(74);
  if (mediaTimelineValue(fencePtr) != (55 as i64)) return failStep(75);
  klog("MEDIA+HDA+VIRTIOSND+XE WIRING OK" as ptr<u8>, 32);

  // 7) Verify DI LIFO teardown order (servers destroyed before drivers)
  let dCount: i32 = diDestroyCount(diPtr);
  if (dCount < 2) return failStep(80);
  if (diGetDestroyLifo(diPtr, 0) != DI_DESTROY_MEDIA_SRV) return failStep(81);
  if (diGetDestroyLifo(diPtr, 1) != DI_DESTROY_COMP_SRV) return failStep(82);

  klog("DI-DRIVERS-WIRING-TEST OK" as ptr<u8>, 25);
  return 0;
}

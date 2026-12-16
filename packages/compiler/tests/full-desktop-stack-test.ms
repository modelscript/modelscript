// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage 311 Comprehensive Test Suite covering all 4 Desktop/Driver/Media Tracks:
// - Track 1: VirtIO-PCI Modern Transport capability parsing + simulated ECAM reset/ack
// - Track 2: CompositorServer Clipboard/Output IPC opcodes + TextInput/Gesture/PointerLock/HDR/A11y protocols
// - Track 3: HW Video Codec Bitstream Parser + GPU Decode Submit + SPIR-V/Xe EU Kernel + EDID/Backlight + PS/2 & USB HID
// - Track 4: Runnable Reference Desktop Shell (wallpaper, decorated windows, 5x7 font glyphs, media blit, cursor)

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { KERR_OK, MM_READ, MM_WRITE, alignUpPage, memZero } from "../std/sys/core/types";
import { ArchHal } from "../std/sys/arch/hal";
import { provideWasmSimHal } from "../std/sys/arch/wasm_sim";
import { CAP_ALL, CAP_MAP, CAP_READ, CAP_WRITE } from "../std/sys/cap/rights";
import { CAP_OBJ_ENDPOINT, CAP_OBJ_VMO, capObjAlloc } from "../std/sys/cap/objects";
import { CSpace, CapSlot, cspaceInitAt, cspaceLookup, cspaceMint, cspaceRequiredBytes } from "../std/sys/cap/cspace";
import { vmoCreate, vmoPhysAt, vmoWrite } from "../std/sys/mm/vmo";
import { Endpoint, IpcMessage, ipcCall, ipcEndpointInit } from "../std/sys/micro/ipc";
import { microThreadSpawn } from "../std/sys/micro/sched";
import {
  KernelConfig,
  MEM_KIND_RAM,
  kernelConfigAddRegion,
  kernelConfigDefaultBufferAt,
  kernelConfigRequiredBytes,
} from "../std/sys/config/config";
import { MicroKernel, kernelGetLastBooted, provideMicroKernel } from "../std/sys/config/boot";

import { PciDev, pciFindDevice } from "../std/sys/drv/pci";
import { HdaDev, hdaRequiredBytes, hdaSimSetup } from "../std/sys/drv/hda";
import { AudioBackend } from "../std/sys/drv/backends";
import {
  PCI_DEV_VIRTIO_GPU,
  PCI_VENDOR_VIRTIO,
  PciDiscoveryReport,
  pciDiProbeAndRegister,
  pciDiSimPopulateEcam,
} from "../std/sys/drv/pci_di_bus";
import {
  VirtioPciTransport,
  virtioPciModernResetAndAck,
  virtioPciProbeModern,
} from "../std/sys/drv/virtio_pci";
import {
  IntelXeDev,
  intelXeInitAt,
  intelXeRequiredBytes,
  intelXeSimExecuteRing,
  intelXeSimSetup,
} from "../std/sys/drv/intel_xe_drv";
import { GpuBackend, gpuBackendBindIntelXe } from "../std/sys/drv/backends";
import { SPIRV_MAGIC, spirvEmitMinimalCompute, xeEuEmitFillKernel } from "../std/sys/drv/intel_xe_shader";
import {
  EdidInfo,
  INTEL_BLC_PWM_DATA,
  IntelDispDev,
  intelDispBuildSimEdid,
  intelDispInitAt,
  intelDispParseEdid,
  intelDispSetBacklight,
  intelDispSimSetup,
} from "../std/sys/drv/intel_disp";
import {
  HidPs2State,
  hidPs2Init,
  hidPs2PollPresentEvent,
  hidPs2PushPs2Scancode,
  hidPs2PushUsbBootKbdReport,
  hidPs2PushUsbBootMouseReport,
  hidPs2QueueBytes,
} from "../std/sys/drv/hid_ps2";

import {
  CODEC_AV1,
  CODEC_H264,
  HwCodecFrameInfo,
  hwCodecParseBitstream,
  hwCodecSubmitDecode,
} from "../std/media/hw_codec";
import { MediaTimelineFence, mediaTimelineInit, mediaTimelineValue } from "../std/media/sync";
import {
  DataDeviceManager,
  MIME_TEXT_UTF8,
  dataDeviceInit,
} from "../std/present/data_device";
import {
  PresentOutputManager,
  presentOutputAdd,
  presentOutputMgrInitAt,
  presentOutputMgrRequiredBytes,
} from "../std/present/output";
import { PresentScene, presentSceneRequiredBytes } from "../std/present/scene";
import { PresentCompositor } from "../std/present/compositor";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_KEY_UP,
  INPUT_EV_POINTER_DOWN,
  INPUT_EV_POINTER_MOVE,
  PresentInputEvent,
} from "../std/present/input";
import {
  A11Y_ROLE_BUTTON,
  A11Y_ROLE_WINDOW,
  A11yTree,
  GestureState,
  PointerLockState,
  TextInputState,
  a11yAddNode,
  a11yHitTest,
  a11ySetFocus,
  a11yTreeInitAt,
  a11yTreeRequiredBytes,
  colorConvertBufferHdrToRgba8,
  gestureInit,
  gestureTouchDown,
  gestureTouchMove,
  gestureTouchUp,
  pointerLockAccumRel,
  pointerLockAcquire,
  pointerLockInit,
  pointerLockRelease,
  textInputCommit,
  textInputInit,
  textInputSetPreedit,
} from "../std/present/protocols";
import {
  COMP_SVC_DATA_PASTE,
  COMP_SVC_DATA_SET_SELECTION,
  COMP_SVC_OUTPUT_QUERY,
  CompositorServer,
  compositorServerHandleIpcOnce,
  compositorServerInitAt,
  compositorServerPoolSlotsRequiredBytes,
  compositorServerPoolsRequiredBytes,
  compositorServerRequiredBytes,
  compositorServerSetDataDevice,
  compositorServerSetOutputMgr,
} from "../std/sys/servers/compositor_server";
import {
  DesktopShell,
  desktopAddWindow,
  desktopInit,
  desktopRenderFrame,
  desktopWindowsRequiredBytes,
} from "../std/present/desktop_shell";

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
fn provideFullStackKernelConfig(): KernelConfig {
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
fn provideFullStackHal(): ArchHal {
  return provideWasmSimHal();
}

@Module
export fn bootFullStackKernel(): void {
  let hal: ArchHal = provideFullStackHal();
  let cfg: KernelConfig = provideFullStackKernelConfig();
  let _mk: MicroKernel = provideMicroKernel(cfg, hal);
}

// --- Track 1: VirtIO-PCI Modern Transport & MSI ---
function testTrack1VirtioPciModern(): i32 {
  let simEcam: usize = stdAlloc(1048576);
  let simHdaMmio: usize = stdAlloc(1024 + 128);
  simHdaMmio = (simHdaMmio + (127 as usize)) & (~(127 as usize));
  hdaSimSetup(simHdaMmio);
  pciDiSimPopulateEcam(simEcam, simHdaMmio);

  let repPtr: usize = stdAlloc(sizeof(PciDiscoveryReport));
  let hdaDevPtr: usize = stdAlloc(sizeof(HdaDev));
  let hdaDmaPtr: usize = stdAlloc(hdaRequiredBytes(4) + 256);
  let hdaBackendPtr: usize = stdAlloc(sizeof(AudioBackend));
  if (pciDiProbeAndRegister(0 as usize, simEcam, repPtr, hdaDevPtr, hdaDmaPtr, hdaBackendPtr) != KERR_OK) {
    return failStep(101);
  }
  let rep: PciDiscoveryReport = changetype<PciDiscoveryReport>(repPtr);
  if (rep.hdaMsiEnabled != 1 || rep.virtioGpuModernMask != 30 || rep.virtioInputModernMask != 30) {
    return failStep(102);
  }

  // Test virtioPciModernResetAndAck against a real backing BAR in memory
  let simBar: usize = stdAlloc(16384);
  memZero(simBar, 16384);
  // Point simulated Dev 2 BAR0 at simBar
  let pdPtr: usize = stdAlloc(sizeof(PciDev));
  if (pciFindDevice(simEcam, PCI_VENDOR_VIRTIO, PCI_DEV_VIRTIO_GPU, pdPtr) != 1) return failStep(103);
  store<i32>(simEcam + ((2 << 15) as usize) + (0x10 as usize), (simBar as i64) as i32);
  let trPtr: usize = stdAlloc(sizeof(VirtioPciTransport));
  if (virtioPciProbeModern(pdPtr, trPtr) != KERR_OK) return failStep(104);
  if (virtioPciModernResetAndAck(trPtr) != KERR_OK) return failStep(105);
  let stVal: i32 = load<u8>(changetype<VirtioPciTransport>(trPtr).commonCfgPtr + (0x14 as usize)) as i32;
  if (stVal != 15) return failStep(106);

  klog("TRACK1-VIRTIO-PCI-MODERN OK" as ptr<u8>, 27);
  return 0;
}

// --- Track 2: Clipboard/Output Server IPC + TextInput/Gestures/PointerLock/HDR/A11y ---
function testTrack2ProtocolsAndIpc(mk: MicroKernel): i32 {
  let schedPtr: usize = mk.schedPtr;
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  let csSrv: usize = stdAlloc(sizeof(CSpace));
  let csAppA: usize = stdAlloc(sizeof(CSpace));
  let csAppB: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csSrv, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csAppA, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csAppB, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);

  let tComp: i32 = microThreadSpawn(schedPtr, 0, 24, 0 as usize, csSrv);
  let tAppA: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csAppA);
  let tAppB: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csAppB);
  if (tComp < 0 || tAppA < 0 || tAppB < 0) return failStep(201);

  let compEpPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(compEpPtr);
  let compEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, compEpPtr, 0 as i64, 0 as i64);
  let compEpCap: i32 = cspaceMint(csSrv, CAP_OBJ_ENDPOINT, compEpId, CAP_ALL, 0 as i64);

  let dispVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let dispId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, dispVmo, 0 as i64, 0 as i64);
  let dispCap: i32 = cspaceMint(csSrv, CAP_OBJ_VMO, dispId, CAP_READ | CAP_WRITE, 0 as i64);

  let compSrvPtr: usize = stdAlloc(compositorServerRequiredBytes());
  let scPtr: usize = stdAlloc(sizeof(PresentScene));
  let compCtxPtr: usize = stdAlloc(sizeof(PresentCompositor));
  if (compositorServerInitAt(
    compSrvPtr, csSrv, objTblPtr, schedPtr, compEpCap, dispCap, 4, 4, 16, 0xFF000000 as i32,
    scPtr, stdAlloc(presentSceneRequiredBytes(8, 4)), 8, 4,
    compCtxPtr, stdAlloc(compositorServerPoolsRequiredBytes()), stdAlloc(compositorServerPoolSlotsRequiredBytes())
  ) != KERR_OK) return failStep(202);

  let ddPtr: usize = stdAlloc(sizeof(DataDeviceManager));
  dataDeviceInit(ddPtr, csSrv);
  compositorServerSetDataDevice(compSrvPtr, ddPtr);

  let outMgrPtr: usize = stdAlloc(sizeof(PresentOutputManager));
  presentOutputMgrInitAt(outMgrPtr, stdAlloc(presentOutputMgrRequiredBytes(4)), 4);
  presentOutputAdd(outMgrPtr, 0, 0, 2560, 1440, 120000, 5, 4, 0 as usize, 0 as usize);
  compositorServerSetOutputMgr(compSrvPtr, outMgrPtr);

  let clipVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, true, false);
  let clipTxt: usize = stdAlloc(16);
  store<i32>(clipTxt, 0x4D535821 as i32); // "MSX!"
  vmoWrite(clipVmo, 0 as usize, clipTxt, 4 as usize);
  let clipId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, clipVmo, 0 as i64, 0 as i64);
  let clipCapA: i32 = cspaceMint(csAppA, CAP_OBJ_VMO, clipId, CAP_ALL, 0 as i64);

  let reqPtr: usize = stdAlloc(sizeof(IpcMessage));
  let repPtr: usize = stdAlloc(sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  let rep: IpcMessage = changetype<IpcMessage>(repPtr);

  // Set clipboard selection via COMP_SVC_DATA_SET_SELECTION
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_DATA_SET_SELECTION;
  req.w1 = MIME_TEXT_UTF8 as i64; req.w2 = 4 as i64; req.w3 = 7 as i64;
  req.capCount = 1; req.cap0 = clipCapA; req.rights0 = CAP_READ | CAP_MAP | CAP_DERIVE;
  ipcCall(schedPtr, compEpPtr, tAppA, reqPtr, repPtr, 1001 as i64);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(203);

  // Paste into AppB via COMP_SVC_DATA_PASTE (attenuated read-only cap!)
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_DATA_PASTE;
  req.w1 = MIME_TEXT_UTF8 as i64;
  ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, 1002 as i64);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(204);
  if (rep.w1 < (0 as i64) || rep.w2 != (4 as i64)) return failStep(205);
  let slotChk: usize = stdAlloc(sizeof(CapSlot));
  if (cspaceLookup(csAppB, rep.w1 as i32, CAP_READ | CAP_MAP, slotChk) != KERR_OK) return failStep(206);
  if ((changetype<CapSlot>(slotChk).rights & CAP_WRITE) != 0) return failStep(207);

  // Query multi-output mode & fractional scale via COMP_SVC_OUTPUT_QUERY
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = COMP_SVC_OUTPUT_QUERY;
  req.w1 = 0 as i64;
  ipcCall(schedPtr, compEpPtr, tAppB, reqPtr, repPtr, 1002 as i64);
  if (compositorServerHandleIpcOnce(compSrvPtr, schedPtr, tComp) != KERR_OK) return failStep(208);
  let ow: i32 = (rep.w1 >> 32) as i32;
  let oh: i32 = (rep.w1 & (0xFFFFFFFF as i64)) as i32;
  if (ow != 2560 || oh != 1440 || rep.w2 != (120000 as i64)) return failStep(209);

  // IME / TextInput preedit + commit
  let tiPtr: usize = stdAlloc(sizeof(TextInputState));
  textInputInit(tiPtr);
  textInputSetPreedit(tiPtr, "nihongo" as usize, 7, 7);
  let outIme: usize = stdAlloc(32);
  if (textInputCommit(tiPtr, outIme, 32) != 7 || load<u8>(outIme) != (110 as u8)) return failStep(210);

  // Multi-touch Gesture pinch 2.0x + Pointer Lock relative accumulation
  let gsPtr: usize = stdAlloc(sizeof(GestureState));
  gestureInit(gsPtr);
  gestureTouchDown(gsPtr, 0, 100, 100);
  gestureTouchDown(gsPtr, 1, 150, 100); // span = 50
  gestureTouchMove(gsPtr, 1, 200, 100); // span = 100 -> 2.0x = 131072
  if (changetype<GestureState>(gsPtr).pinchScaleFp16 != 131072) return failStep(211);
  gestureTouchUp(gsPtr, 1);

  let plPtr: usize = stdAlloc(sizeof(PointerLockState));
  pointerLockInit(plPtr);
  pointerLockAcquire(plPtr, 1002 as i64);
  pointerLockAccumRel(plPtr, 12, -8);
  if (changetype<PointerLockState>(plPtr).accumDx != 12 || changetype<PointerLockState>(plPtr).accumDy != -8) {
    return failStep(212);
  }
  pointerLockRelease(plPtr);

  // HDR F32 -> RGBA8 tone-mapping
  let hdrSrc: usize = stdAlloc(16);
  let sdrDst: usize = stdAlloc(4);
  store<f32>(hdrSrc + (0 as usize), 400.0 as f32);
  store<f32>(hdrSrc + (4 as usize), 80.0 as f32);
  store<f32>(hdrSrc + (8 as usize), 0.0 as f32);
  store<f32>(hdrSrc + (12 as usize), 1.0 as f32);
  if (colorConvertBufferHdrToRgba8(hdrSrc, sdrDst, 1, 1000.0 as f32) != KERR_OK) return failStep(213);
  let rTone: i32 = load<u8>(sdrDst + (0 as usize)) as i32;
  let bTone: i32 = load<u8>(sdrDst + (2 as usize)) as i32;
  let aTone: i32 = load<u8>(sdrDst + (3 as usize)) as i32;
  if (rTone < 200 || bTone != 0 || aTone != 255) return failStep(214);

  // Accessibility Tree
  let a11yPtr: usize = stdAlloc(sizeof(A11yTree));
  a11yTreeInitAt(a11yPtr, stdAlloc(a11yTreeRequiredBytes(8)), 8);
  let wId: i32 = a11yAddNode(a11yPtr, A11Y_ROLE_WINDOW, -1, 0, 0, 400, 300, 111);
  let btnId: i32 = a11yAddNode(a11yPtr, A11Y_ROLE_BUTTON, wId, 20, 40, 80, 30, 222);
  if (a11yHitTest(a11yPtr, 30, 50) != btnId) return failStep(215);
  if (a11ySetFocus(a11yPtr, btnId) != KERR_OK) return failStep(216);

  klog("TRACK2-PROTOCOLS-IPC OK" as ptr<u8>, 23);
  return 0;
}

// --- Track 3: HW Video Codec, SPIR-V/Xe EU Kernel, EDID/Backlight, & PS/2+USB HID ---
function testTrack3CodecShaderEdidHid(mk: MicroKernel): i32 {
  // 1) HW Codec Bitstream parsing (H.264 Annex-B IDR + AV1 OBU) + Intel Xe submission
  let h264Buf: usize = stdAlloc(16);
  store<u8>(h264Buf + (0 as usize), 0 as u8);
  store<u8>(h264Buf + (1 as usize), 0 as u8);
  store<u8>(h264Buf + (2 as usize), 0 as u8);
  store<u8>(h264Buf + (3 as usize), 1 as u8);
  store<u8>(h264Buf + (4 as usize), 0x65 as u8); // IDR NAL type 5
  let ciPtr: usize = stdAlloc(sizeof(HwCodecFrameInfo));
  if (hwCodecParseBitstream(h264Buf, 8, CODEC_H264, ciPtr) != KERR_OK) return failStep(301);
  let ci: HwCodecFrameInfo = changetype<HwCodecFrameInfo>(ciPtr);
  if (ci.isKeyframe != 1 || ci.nalOrObuType != 5) return failStep(302);

  let av1Buf: usize = stdAlloc(8);
  store<u8>(av1Buf, (6 << 3) as u8); // OBU_FRAME
  if (hwCodecParseBitstream(av1Buf, 4, CODEC_AV1, ciPtr) != KERR_OK) return failStep(303);
  if (ci.isKeyframe != 1 || ci.nalOrObuType != 6) return failStep(304);

  // SPIR-V + Xe EU Fill Kernel + IntelXeDev execution
  let spvBuf: usize = stdAlloc(128);
  if (spirvEmitMinimalCompute(spvBuf, 16) != 16 || load<i32>(spvBuf) != SPIRV_MAGIC) return failStep(305);
  let euBuf: usize = stdAlloc(64);
  if (xeEuEmitFillKernel(euBuf, 64, 0xFF336699 as i32) != 48) return failStep(306);

  let xeMmio: usize = stdAlloc(512);
  intelXeSimSetup(xeMmio);
  let xeDevPtr: usize = stdAlloc(sizeof(IntelXeDev));
  intelXeInitAt(xeDevPtr, xeMmio, stdAlloc(intelXeRequiredBytes(4096, 16)), 4096, 16, 1);
  let xeBackendPtr: usize = stdAlloc(sizeof(GpuBackend));
  gpuBackendBindIntelXe(xeBackendPtr, xeDevPtr);

  let fencePtr: usize = stdAlloc(sizeof(MediaTimelineFence));
  mediaTimelineInit(fencePtr, 0 as i64);
  let frameDst: usize = stdAlloc(4096);
  if (hwCodecSubmitDecode(xeBackendPtr, euBuf, frameDst, fencePtr, 88 as i64) != KERR_OK) return failStep(307);
  if (intelXeSimExecuteRing(xeDevPtr, mk.schedPtr, fencePtr, 88 as i64) != 1) return failStep(308);
  if (mediaTimelineValue(fencePtr) != (88 as i64)) return failStep(309);

  // 2) EDID 1.4 parse + Display Backlight PWM
  let edidBuf: usize = stdAlloc(128);
  intelDispBuildSimEdid(edidBuf, 2560, 1440);
  let edInfoPtr: usize = stdAlloc(sizeof(EdidInfo));
  if (intelDispParseEdid(edidBuf, edInfoPtr) != KERR_OK) return failStep(310);
  let edInfo: EdidInfo = changetype<EdidInfo>(edInfoPtr);
  if (edInfo.valid != 1 || edInfo.checksumOk != 1 || edInfo.width != 2560 || edInfo.height != 1440) {
    return failStep(311);
  }
  let dispMmio: usize = stdAlloc(1024);
  intelDispSimSetup(dispMmio, 64, 64);
  let dispDevPtr: usize = stdAlloc(sizeof(IntelDispDev));
  intelDispInitAt(dispDevPtr, dispMmio, 64, 64, 256, 0 as usize, 0 as usize, 0 as i64, 1);
  if (intelDispSetBacklight(dispDevPtr, 50) != KERR_OK) return failStep(312);

  // 3) PS/2 & USB HID Boot Keyboard/Mouse Ring
  let hidPtr: usize = stdAlloc(sizeof(HidPs2State));
  hidPs2Init(hidPtr, stdAlloc(hidPs2QueueBytes()), 640, 480);
  hidPs2PushPs2Scancode(hidPtr, 0x1E); // Set-1 make 'A'
  hidPs2PushPs2Scancode(hidPtr, 0x9E); // Set-1 break 'A'
  let usbKbd: usize = stdAlloc(8);
  memZero(usbKbd, 8);
  store<u8>(usbKbd + (2 as usize), 4 as u8); // USB HID 'A' -> evdev 30
  hidPs2PushUsbBootKbdReport(hidPtr, usbKbd);
  let usbMouse: usize = stdAlloc(4);
  store<u8>(usbMouse + (0 as usize), 1 as u8);  // left button down
  store<u8>(usbMouse + (1 as usize), 10 as u8); // dx = +10
  store<u8>(usbMouse + (2 as usize), 246 as u8); // dy = -10
  hidPs2PushUsbBootMouseReport(hidPtr, usbMouse);

  let evPtr: usize = stdAlloc(sizeof(PresentInputEvent));
  let ev: PresentInputEvent = changetype<PresentInputEvent>(evPtr);
  if (hidPs2PollPresentEvent(hidPtr, evPtr, 1 as i64) != 1 || ev.kind != INPUT_EV_KEY_DOWN) return failStep(313);
  if (hidPs2PollPresentEvent(hidPtr, evPtr, 2 as i64) != 1 || ev.kind != INPUT_EV_KEY_UP) return failStep(314);
  if (hidPs2PollPresentEvent(hidPtr, evPtr, 3 as i64) != 1 || ev.keyOrBtn != 30) return failStep(315);
  if (hidPs2PollPresentEvent(hidPtr, evPtr, 4 as i64) != 1 || ev.kind != INPUT_EV_POINTER_MOVE || ev.x != 330 || ev.y != 230) {
    return failStep(316);
  }
  if (hidPs2PollPresentEvent(hidPtr, evPtr, 5 as i64) != 1 || ev.kind != INPUT_EV_POINTER_DOWN) return failStep(317);

  klog("TRACK3-CODEC-SHADER-EDID-HID OK" as ptr<u8>, 31);
  return 0;
}

// --- Track 4: Runnable Reference Desktop Shell ---
function testTrack4DesktopShell(): i32 {
  let w: i32 = 64;
  let h: i32 = 48;
  let stride: i32 = w * 4;
  let fb: usize = stdAlloc(stride * h);
  let dsPtr: usize = stdAlloc(sizeof(DesktopShell));
  if (desktopInit(dsPtr, stdAlloc(desktopWindowsRequiredBytes(4)), 4, fb, w, h, stride) != KERR_OK) {
    return failStep(401);
  }
  desktopAddWindow(dsPtr, 4, 4, 24, 20, "EDIT" as usize, 4, 0xFF202028 as i32, 0, 0);
  desktopAddWindow(dsPtr, 18, 8, 40, 26, "VIDEO" as usize, 5, 0xFF101820 as i32, 1, 1);

  let mediaPx: usize = stdAlloc(16 * 10 * 4);
  for (let i: i32 = 0; i < 160; i++) {
    store<i32>(mediaPx + ((i * 4) as usize), 0xFF22DD44 as i32);
  }
  if (desktopRenderFrame(dsPtr, mediaPx, 16, 10) != KERR_OK) return failStep(402);

  // Verify wallpaper top-left (0,0), active media client pixel (22, 22), taskbar (1, h-2), & frame counter
  if (load<i32>(fb) == 0) return failStep(403);
  let activeMediaPx: i32 = load<i32>(fb + (((22 * stride) + (22 * 4)) as usize));
  if (activeMediaPx != (0xFF22DD44 as i32)) return failStep(404);
  let taskbarPx: i32 = load<i32>(fb + ((((h - 2) * stride) + 4) as usize));
  if (taskbarPx != (0xFF181A24 as i32)) return failStep(405);
  if (changetype<DesktopShell>(dsPtr).framesRendered != (1 as i64)) return failStep(406);

  klog("TRACK4-DESKTOP-SHELL OK" as ptr<u8>, 23);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(256);
  bootFullStackKernel();
  let mkPtr: usize = kernelGetLastBooted();
  if (mkPtr == 0) return failStep(1);
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);

  let rc: i32 = testTrack1VirtioPciModern();
  if (rc != 0) return rc;
  rc = testTrack2ProtocolsAndIpc(mk);
  if (rc != 0) return rc;
  rc = testTrack3CodecShaderEdidHid(mk);
  if (rc != 0) return rc;
  rc = testTrack4DesktopShell();
  if (rc != 0) return rc;

  klog("FULL-DESKTOP-STACK-TEST OK" as ptr<u8>, 26);
  return 0;
}

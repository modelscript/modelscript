// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Allocation Uniform Driver Backend Interfaces (AudioBackend, DisplayBackend, GpuBackend, InputBackend).
// Binds physical/VirtIO drivers via fnAddr/callIndirect1 with inline scratch packets (zero stdAlloc in hot paths).

import { KERR_INVAL, KERR_NOTSUP, KERR_OK, memZero } from "../core/types";
import { hdaAttachBdlVmo, hdaHandleIrq, hdaStartStream, hdaStopStream } from "./hda";
import { virtioSndHandleIrq, virtioSndSubmitPcm } from "./virtio_snd";
import { intelDispHandleVblankIrq, intelDispScanoutCallback } from "./intel_disp";
import { intelXeEmitBatch, intelXeMapVmoPpgtt, intelXeSimExecuteRing } from "./intel_xe_drv";
import { virtioInputPollPresentEvent } from "./virtio_input";
import { presentScanoutLfbCallback, presentScanoutVirtioGpuCallback } from "../../present/scanout";

export const AUDIO_DRV_HDA: i32 = 1;
export const AUDIO_DRV_VIRTIO_SND: i32 = 2;

export const DISP_DRV_INTEL: i32 = 1;
export const DISP_DRV_VIRTIO_GPU: i32 = 2;
export const DISP_DRV_LFB: i32 = 3;

export const GPU_DRV_INTEL_XE: i32 = 1;

export const INPUT_DRV_VIRTIO: i32 = 1;

export struct AudioSubmitArgs {
  devPtr: usize;
  dmaPhys: usize;
  byteLen: i32;
  slotIdx: i32;
  isLast: i32;
  _pad0: i32;
}

export struct AudioIrqArgs {
  devPtr: usize;
  schedPtr: usize;
}

export struct AudioStopArgs {
  devPtr: usize;
}

export struct AudioBackend {
  driverKind: i32;
  _pad0: i32;
  devPtr: usize;
  submitFn: usize;
  irqFn: usize;
  stopFn: usize;
  submitsCount: i64;
  irqsHandled: i64;
  // Inline AudioSubmitArgs packet
  subArgDevPtr: usize;
  subArgDmaPhys: usize;
  subArgByteLen: i32;
  subArgSlotIdx: i32;
  subArgIsLast: i32;
  _subPad0: i32;
  // Inline AudioIrqArgs packet
  irqArgDevPtr: usize;
  irqArgSchedPtr: usize;
  // Inline AudioStopArgs packet
  stopArgDevPtr: usize;
}

export struct DispIrqArgs {
  devPtr: usize;
  schedPtr: usize;
}

export struct DisplayBackend {
  driverKind: i32;
  _pad0: i32;
  devPtr: usize;
  scanoutFn: usize;
  vblankIrqFn: usize;
  flipsCount: i64;
  vblanksHandled: i64;
  // Inline DispIrqArgs packet
  irqArgDevPtr: usize;
  irqArgSchedPtr: usize;
}

export struct GpuMapArgs {
  devPtr: usize;
  physAddr: usize;
  gpuVaPageIdx: i32;
  writable: i32;
}

export struct GpuBatchArgs {
  devPtr: usize;
  batchPhys: usize;
  timelineFencePtr: usize;
  signalVal: i64;
}

export struct GpuExecArgs {
  devPtr: usize;
  schedPtr: usize;
  timelineFencePtr: usize;
  signalVal: i64;
}

export struct GpuBackend {
  driverKind: i32;
  _pad0: i32;
  devPtr: usize;
  mapVmoFn: usize;
  emitBatchFn: usize;
  execSimFn: usize;
  batchesSubmitted: i64;
  // Inline GpuMapArgs packet
  mapArgDevPtr: usize;
  mapArgPhysAddr: usize;
  mapArgVaPageIdx: i32;
  mapArgWritable: i32;
  // Inline GpuBatchArgs packet
  batchArgDevPtr: usize;
  batchArgBatchPhys: usize;
  batchArgFencePtr: usize;
  batchArgSignalVal: i64;
  // Inline GpuExecArgs packet
  execArgDevPtr: usize;
  execArgSchedPtr: usize;
  execArgFencePtr: usize;
  execArgSignalVal: i64;
}

export struct InputPollArgs {
  devPtr: usize;
  outEvPtr: usize;
  nowNs: i64;
}

export struct InputBackend {
  driverKind: i32;
  _pad0: i32;
  devPtr: usize;
  pollFn: usize;
  eventsPolled: i64;
  // Inline InputPollArgs packet
  pollArgDevPtr: usize;
  pollArgOutEvPtr: usize;
  pollArgNowNs: i64;
}

// ---------------------------------------------------------------------------
// AudioBackend adapters & dispatchers
// ---------------------------------------------------------------------------

@no_alloc
function hdaSubmitAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: AudioSubmitArgs = changetype<AudioSubmitArgs>(argsPtr);
  let rc: i32 = hdaAttachBdlVmo(a.devPtr, a.slotIdx, a.dmaPhys, a.byteLen, 1);
  if (rc != KERR_OK) return rc;
  if (a.isLast != 0) {
    return hdaStartStream(a.devPtr, (a.slotIdx + 1) * a.byteLen, a.slotIdx);
  }
  return KERR_OK;
}

@no_alloc
function hdaIrqAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: AudioIrqArgs = changetype<AudioIrqArgs>(argsPtr);
  return hdaHandleIrq(a.devPtr, a.schedPtr);
}

@no_alloc
function hdaStopAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: AudioStopArgs = changetype<AudioStopArgs>(argsPtr);
  return hdaStopStream(a.devPtr);
}

@no_alloc
function virtioSndSubmitAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: AudioSubmitArgs = changetype<AudioSubmitArgs>(argsPtr);
  return virtioSndSubmitPcm(a.devPtr, 0, a.dmaPhys, a.byteLen, a.slotIdx as i64);
}

@no_alloc
function virtioSndIrqAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: AudioIrqArgs = changetype<AudioIrqArgs>(argsPtr);
  return virtioSndHandleIrq(a.devPtr, a.schedPtr);
}

@no_alloc
export fn audioBackendBindHda(backendPtr: usize, hdaDevPtr: usize): i32 {
  if (backendPtr == 0 || hdaDevPtr == 0) return KERR_INVAL;
  memZero(backendPtr, sizeof(AudioBackend));
  let b: AudioBackend = changetype<AudioBackend>(backendPtr);
  b.driverKind = AUDIO_DRV_HDA;
  b.devPtr = hdaDevPtr;
  b.submitFn = fnAddr(hdaSubmitAdapter);
  b.irqFn = fnAddr(hdaIrqAdapter);
  b.stopFn = fnAddr(hdaStopAdapter);
  return KERR_OK;
}

@no_alloc
export fn audioBackendBindVirtioSnd(backendPtr: usize, vsndDevPtr: usize): i32 {
  if (backendPtr == 0 || vsndDevPtr == 0) return KERR_INVAL;
  memZero(backendPtr, sizeof(AudioBackend));
  let b: AudioBackend = changetype<AudioBackend>(backendPtr);
  b.driverKind = AUDIO_DRV_VIRTIO_SND;
  b.devPtr = vsndDevPtr;
  b.submitFn = fnAddr(virtioSndSubmitAdapter);
  b.irqFn = fnAddr(virtioSndIrqAdapter);
  b.stopFn = 0 as usize;
  return KERR_OK;
}

@no_alloc
export fn audioBackendSubmit(
  backendPtr: usize,
  dmaPhys: usize,
  byteLen: i32,
  slotIdx: i32,
  isLast: i32
): i32 {
  if (backendPtr == 0) return KERR_INVAL;
  let b: AudioBackend = changetype<AudioBackend>(backendPtr);
  if (b.submitFn == 0 || b.devPtr == 0) return KERR_NOTSUP;
  b.subArgDevPtr = b.devPtr;
  b.subArgDmaPhys = dmaPhys;
  b.subArgByteLen = byteLen;
  b.subArgSlotIdx = slotIdx;
  b.subArgIsLast = isLast;
  let rc: i32 = callIndirect1(b.submitFn, (&b.subArgDevPtr) as usize);
  if (rc == KERR_OK) {
    b.submitsCount = b.submitsCount + (1 as i64);
  }
  return rc;
}

@no_alloc
export fn audioBackendHandleIrq(backendPtr: usize, schedPtr: usize): i32 {
  if (backendPtr == 0) return KERR_INVAL;
  let b: AudioBackend = changetype<AudioBackend>(backendPtr);
  if (b.irqFn == 0 || b.devPtr == 0) return KERR_NOTSUP;
  b.irqArgDevPtr = b.devPtr;
  b.irqArgSchedPtr = schedPtr;
  let rc: i32 = callIndirect1(b.irqFn, (&b.irqArgDevPtr) as usize);
  if (rc > 0) {
    b.irqsHandled = b.irqsHandled + (1 as i64);
  }
  return rc;
}

@no_alloc
export fn audioBackendStop(backendPtr: usize): i32 {
  if (backendPtr == 0) return KERR_INVAL;
  let b: AudioBackend = changetype<AudioBackend>(backendPtr);
  if (b.devPtr == 0) return KERR_INVAL;
  if (b.stopFn == 0) return KERR_OK;
  b.stopArgDevPtr = b.devPtr;
  return callIndirect1(b.stopFn, (&b.stopArgDevPtr) as usize);
}

// ---------------------------------------------------------------------------
// DisplayBackend adapters & dispatchers
// ---------------------------------------------------------------------------

@no_alloc
function intelDispIrqAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: DispIrqArgs = changetype<DispIrqArgs>(argsPtr);
  return intelDispHandleVblankIrq(a.devPtr, a.schedPtr);
}

@no_alloc
export fn displayBackendBindIntelDisp(backendPtr: usize, dispDevPtr: usize): i32 {
  if (backendPtr == 0 || dispDevPtr == 0) return KERR_INVAL;
  memZero(backendPtr, sizeof(DisplayBackend));
  let b: DisplayBackend = changetype<DisplayBackend>(backendPtr);
  b.driverKind = DISP_DRV_INTEL;
  b.devPtr = dispDevPtr;
  b.scanoutFn = fnAddr(intelDispScanoutCallback);
  b.vblankIrqFn = fnAddr(intelDispIrqAdapter);
  return KERR_OK;
}

@no_alloc
export fn displayBackendBindVirtioGpu(backendPtr: usize, targetPtr: usize): i32 {
  if (backendPtr == 0 || targetPtr == 0) return KERR_INVAL;
  memZero(backendPtr, sizeof(DisplayBackend));
  let b: DisplayBackend = changetype<DisplayBackend>(backendPtr);
  b.driverKind = DISP_DRV_VIRTIO_GPU;
  b.devPtr = targetPtr;
  b.scanoutFn = fnAddr(presentScanoutVirtioGpuCallback);
  b.vblankIrqFn = 0 as usize;
  return KERR_OK;
}

@no_alloc
export fn displayBackendBindLfb(backendPtr: usize, targetPtr: usize): i32 {
  if (backendPtr == 0 || targetPtr == 0) return KERR_INVAL;
  memZero(backendPtr, sizeof(DisplayBackend));
  let b: DisplayBackend = changetype<DisplayBackend>(backendPtr);
  b.driverKind = DISP_DRV_LFB;
  b.devPtr = targetPtr;
  b.scanoutFn = fnAddr(presentScanoutLfbCallback);
  b.vblankIrqFn = 0 as usize;
  return KERR_OK;
}

@no_alloc
export fn displayBackendHandleVblankIrq(backendPtr: usize, schedPtr: usize): i32 {
  if (backendPtr == 0) return KERR_INVAL;
  let b: DisplayBackend = changetype<DisplayBackend>(backendPtr);
  if (b.devPtr == 0) return KERR_INVAL;
  if (b.vblankIrqFn == 0) return 0;
  b.irqArgDevPtr = b.devPtr;
  b.irqArgSchedPtr = schedPtr;
  let rc: i32 = callIndirect1(b.vblankIrqFn, (&b.irqArgDevPtr) as usize);
  if (rc > 0) {
    b.vblanksHandled = b.vblanksHandled + (1 as i64);
  }
  return rc;
}

// ---------------------------------------------------------------------------
// GpuBackend adapters & dispatchers
// ---------------------------------------------------------------------------

@no_alloc
function intelXeMapAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: GpuMapArgs = changetype<GpuMapArgs>(argsPtr);
  return intelXeMapVmoPpgtt(a.devPtr, a.gpuVaPageIdx, a.physAddr, a.writable);
}

@no_alloc
function intelXeEmitAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: GpuBatchArgs = changetype<GpuBatchArgs>(argsPtr);
  return intelXeEmitBatch(a.devPtr, a.batchPhys, a.timelineFencePtr, a.signalVal);
}

@no_alloc
function intelXeExecAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: GpuExecArgs = changetype<GpuExecArgs>(argsPtr);
  return intelXeSimExecuteRing(a.devPtr, a.schedPtr, a.timelineFencePtr, a.signalVal);
}

@no_alloc
export fn gpuBackendBindIntelXe(backendPtr: usize, xeDevPtr: usize): i32 {
  if (backendPtr == 0 || xeDevPtr == 0) return KERR_INVAL;
  memZero(backendPtr, sizeof(GpuBackend));
  let b: GpuBackend = changetype<GpuBackend>(backendPtr);
  b.driverKind = GPU_DRV_INTEL_XE;
  b.devPtr = xeDevPtr;
  b.mapVmoFn = fnAddr(intelXeMapAdapter);
  b.emitBatchFn = fnAddr(intelXeEmitAdapter);
  b.execSimFn = fnAddr(intelXeExecAdapter);
  return KERR_OK;
}

@no_alloc
export fn gpuBackendMapVmo(
  backendPtr: usize,
  gpuVaPageIdx: i32,
  physAddr: usize,
  writable: i32
): i32 {
  if (backendPtr == 0) return KERR_INVAL;
  let b: GpuBackend = changetype<GpuBackend>(backendPtr);
  if (b.mapVmoFn == 0 || b.devPtr == 0) return KERR_NOTSUP;
  b.mapArgDevPtr = b.devPtr;
  b.mapArgPhysAddr = physAddr;
  b.mapArgVaPageIdx = gpuVaPageIdx;
  b.mapArgWritable = writable;
  return callIndirect1(b.mapVmoFn, (&b.mapArgDevPtr) as usize);
}

@no_alloc
export fn gpuBackendEmitBatch(
  backendPtr: usize,
  batchPhys: usize,
  timelineFencePtr: usize,
  signalVal: i64
): i32 {
  if (backendPtr == 0) return KERR_INVAL;
  let b: GpuBackend = changetype<GpuBackend>(backendPtr);
  if (b.emitBatchFn == 0 || b.devPtr == 0) return KERR_NOTSUP;
  b.batchArgDevPtr = b.devPtr;
  b.batchArgBatchPhys = batchPhys;
  b.batchArgFencePtr = timelineFencePtr;
  b.batchArgSignalVal = signalVal;
  let rc: i32 = callIndirect1(b.emitBatchFn, (&b.batchArgDevPtr) as usize);
  if (rc == KERR_OK) {
    b.batchesSubmitted = b.batchesSubmitted + (1 as i64);
  }
  return rc;
}

@no_alloc
export fn gpuBackendExecSim(
  backendPtr: usize,
  schedPtr: usize,
  timelineFencePtr: usize,
  signalVal: i64
): i32 {
  if (backendPtr == 0) return KERR_INVAL;
  let b: GpuBackend = changetype<GpuBackend>(backendPtr);
  if (b.execSimFn == 0 || b.devPtr == 0) return KERR_NOTSUP;
  b.execArgDevPtr = b.devPtr;
  b.execArgSchedPtr = schedPtr;
  b.execArgFencePtr = timelineFencePtr;
  b.execArgSignalVal = signalVal;
  return callIndirect1(b.execSimFn, (&b.execArgDevPtr) as usize);
}

// ---------------------------------------------------------------------------
// InputBackend adapters & dispatchers
// ---------------------------------------------------------------------------

@no_alloc
function virtioInputPollAdapter(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: InputPollArgs = changetype<InputPollArgs>(argsPtr);
  return virtioInputPollPresentEvent(a.devPtr, a.outEvPtr, a.nowNs);
}

@no_alloc
export fn inputBackendBindVirtioInput(backendPtr: usize, vinDevPtr: usize): i32 {
  if (backendPtr == 0 || vinDevPtr == 0) return KERR_INVAL;
  memZero(backendPtr, sizeof(InputBackend));
  let b: InputBackend = changetype<InputBackend>(backendPtr);
  b.driverKind = INPUT_DRV_VIRTIO;
  b.devPtr = vinDevPtr;
  b.pollFn = fnAddr(virtioInputPollAdapter);
  return KERR_OK;
}

@no_alloc
export fn inputBackendPollEvent(
  backendPtr: usize,
  outEvPtr: usize,
  nowNs: i64
): i32 {
  if (backendPtr == 0 || outEvPtr == 0) return KERR_INVAL;
  let b: InputBackend = changetype<InputBackend>(backendPtr);
  if (b.pollFn == 0 || b.devPtr == 0) return KERR_NOTSUP;
  b.pollArgDevPtr = b.devPtr;
  b.pollArgOutEvPtr = outEvPtr;
  b.pollArgNowNs = nowNs;
  let rc: i32 = callIndirect1(b.pollFn, (&b.pollArgDevPtr) as usize);
  if (rc > 0) {
    b.eventsPolled = b.eventsPolled + (1 as i64);
  }
  return rc;
}

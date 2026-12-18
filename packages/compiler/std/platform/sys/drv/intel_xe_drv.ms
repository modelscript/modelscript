// SPDX-License-Identifier: AGPL-3.0-or-later
// Intel Xe-LPG Bare-Metal Command Streamer & PPGTT VMO Mapper Driver.
// Maps contiguous/VMO pages into GPU PPGTT and submits MI_BATCH_BUFFER_START + timeline fence writes.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../core/types";
import { mediaTimelineSignal } from "../../media/sync";

export const MI_NOOP: i32 = 0;
export const MI_BATCH_BUFFER_END: i32 = 0x05000000;
export const MI_STORE_DATA_IMM: i32 = 0x10400002;
export const MI_BATCH_BUFFER_START: i32 = 0x18800001;

export const INTEL_RING_TAIL: usize = 0x30 as usize;
export const INTEL_RING_HEAD: usize = 0x34 as usize;
export const INTEL_RING_START: usize = 0x38 as usize;
export const INTEL_RING_CTL: usize = 0x3C as usize;

export const INTEL_PTE_PRESENT: i64 = 1;
export const INTEL_PTE_RW: i64 = 2;

export struct IntelXeDev {
  mmioBase: usize;
  ringBase: usize;
  ppgttPtr: usize;
  ringBytes: i32;
  ringTail: i32;
  ringHead: i32;
  ppgttPages: i32;
  simMode: i32;
  _pad0: i32;
  batchesSubmitted: i64;
  batchesCompleted: i64;
}

@no_alloc
function xeWrite32(addr: usize, val: i32): void {
  volatileStore<i32>(addr, val);
  ioBarrier();
}

export function intelXeRequiredBytes(ringBytes: i32, ppgttPages: i32): i32 {
  let rb: i32 = ringBytes if ringBytes > 0 else 4096;
  let pp: i32 = ppgttPages if ppgttPages > 0 else 64;
  return rb + pp * 8;
}

@no_alloc
export function intelXeSimSetup(mmioBase: usize): void {
  if (mmioBase == 0) return;
  memZero(mmioBase, 256);
}

@no_alloc
export function intelXeInitAt(
  devPtr: usize,
  mmioBase: usize,
  memPtr: usize,
  ringBytes: i32,
  ppgttPages: i32,
  simMode: i32
): i32 {
  if (devPtr == 0 || mmioBase == 0 || memPtr == 0 || ringBytes < 64 || ppgttPages <= 0) {
    return KERR_INVAL;
  }
  memZero(memPtr, intelXeRequiredBytes(ringBytes, ppgttPages));

  let ringBase: usize = memPtr;
  let ppgttPtr: usize = memPtr + (ringBytes as usize);

  xeWrite32(mmioBase + INTEL_RING_HEAD, 0);
  xeWrite32(mmioBase + INTEL_RING_TAIL, 0);
  xeWrite32(mmioBase + INTEL_RING_START, (ringBase as i64) as i32);
  xeWrite32(mmioBase + INTEL_RING_CTL, ((ringBytes - 4096) & 0x1FF000) | 1);

  memZero(devPtr, sizeof(IntelXeDev));
  let d: IntelXeDev = (devPtr as IntelXeDev);
  d.mmioBase = mmioBase;
  d.ringBase = ringBase;
  d.ppgttPtr = ppgttPtr;
  d.ringBytes = ringBytes;
  d.ringTail = 0;
  d.ringHead = 0;
  d.ppgttPages = ppgttPages;
  d.simMode = 1 if simMode != 0 else 0;
  return KERR_OK;
}

@no_alloc
export function intelXeMapVmoPpgtt(
  devPtr: usize,
  gpuVaPageIdx: i32,
  physAddr: usize,
  writable: i32
): i32 {
  if (devPtr == 0 || physAddr == 0 || gpuVaPageIdx < 0) return KERR_INVAL;
  let d: IntelXeDev = (devPtr as IntelXeDev);
  if (gpuVaPageIdx >= d.ppgttPages || d.ppgttPtr == 0) return KERR_INVAL;

  let pte: i64 = ((physAddr as i64) & (-4096i64)) | INTEL_PTE_PRESENT;
  if (writable != 0) pte = pte | INTEL_PTE_RW;
  store<i64>(d.ppgttPtr + ((gpuVaPageIdx * 8) as usize), pte);
  return KERR_OK;
}

@no_alloc
function emitRingDword(d: IntelXeDev, dword: i32): i32 {
  let nextTail: i32 = (d.ringTail + 4) % d.ringBytes;
  if (nextTail == d.ringHead) return KERR_NOSPC;
  volatileStore<i32>(d.ringBase + (d.ringTail as usize), dword);
  d.ringTail = nextTail;
  return KERR_OK;
}

@no_alloc
export function intelXeEmitBatch(
  devPtr: usize,
  batchPhys: usize,
  timelineFencePtr: usize,
  signalVal: i64
): i32 {
  if (devPtr == 0 || batchPhys == 0) return KERR_INVAL;
  let d: IntelXeDev = (devPtr as IntelXeDev);

  let b64: i64 = batchPhys as i64;
  if (emitRingDword(d, MI_BATCH_BUFFER_START) != KERR_OK) return KERR_NOSPC;
  if (emitRingDword(d, (b64 & (0xFFFFFFFF as i64)) as i32) != KERR_OK) return KERR_NOSPC;
  if (emitRingDword(d, ((b64 >> 32) & (0xFFFFFFFF as i64)) as i32) != KERR_OK) return KERR_NOSPC;

  if (timelineFencePtr != 0) {
    let f64: i64 = timelineFencePtr as i64;
    if (emitRingDword(d, MI_STORE_DATA_IMM) != KERR_OK) return KERR_NOSPC;
    if (emitRingDword(d, (f64 & (0xFFFFFFFF as i64)) as i32) != KERR_OK) return KERR_NOSPC;
    if (emitRingDword(d, ((f64 >> 32) & (0xFFFFFFFF as i64)) as i32) != KERR_OK) return KERR_NOSPC;
    if (emitRingDword(d, (signalVal & (0xFFFFFFFF as i64)) as i32) != KERR_OK) return KERR_NOSPC;
    if (emitRingDword(d, ((signalVal >> 32) & (0xFFFFFFFF as i64)) as i32) != KERR_OK) return KERR_NOSPC;
  } else {
    if (emitRingDword(d, MI_NOOP) != KERR_OK) return KERR_NOSPC;
  }

  xeWrite32(d.mmioBase + INTEL_RING_TAIL, d.ringTail);
  d.batchesSubmitted = d.batchesSubmitted + (1i64);
  return KERR_OK;
}

@no_alloc
export function intelXeSimExecuteRing(
  devPtr: usize,
  schedPtr: usize,
  timelineFencePtr: usize,
  signalVal: i64
): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: IntelXeDev = (devPtr as IntelXeDev);
  if (d.ringHead == d.ringTail) return 0;

  d.ringHead = d.ringTail;
  xeWrite32(d.mmioBase + INTEL_RING_HEAD, d.ringHead);
  d.batchesCompleted = d.batchesCompleted + (1i64);

  if (timelineFencePtr != 0) {
    mediaTimelineSignal(timelineFencePtr, schedPtr, signalVal);
  }
  return 1;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Intel Display Engine (Pipe A / Plane 1A Atomic Page-Flip + VBLANK IRQ -> MediaClock) Driver.
// Zero-allocation: programs BAR0 MMIO (or compact simulated MMIO) directly to contiguous DMA VMO pages.

import { KERR_INVAL, KERR_OK, memZero } from "../core/types";
import { notifSignal } from "../micro/ipc";
import { mediaClockStepFrame } from "../../media/clock";

struct DispScanoutArgs {
  ctxPtr: usize;
  dstPtr: usize;
  width: i32;
  height: i32;
  strideBytes: i32;
  frameSeq: i32;
}

export const INTEL_PIPE_A_CONF: usize = 0x70008 as usize;
export const INTEL_PLANE_CTL_1_A: usize = 0x70180 as usize;
export const INTEL_PLANE_STRIDE_1_A: usize = 0x70188 as usize;
export const INTEL_PLANE_SIZE_1_A: usize = 0x70190 as usize;
export const INTEL_PLANE_SURF_1_A: usize = 0x7019C as usize;
export const INTEL_DE_PIPE_A_IMR: usize = 0x44404 as usize;
export const INTEL_DE_PIPE_A_IIR: usize = 0x44408 as usize;
export const INTEL_DE_PIPE_A_IER: usize = 0x4440C as usize;
export const INTEL_BLC_PWM_DATA: usize = 0xC8254 as usize;
export const INTEL_VBLANK_BIT: i32 = 1;

export struct EdidInfo {
  valid: i32;
  width: i32;
  height: i32;
  checksumOk: i32;
}

export struct IntelDispDev {
  mmioBase: usize;
  width: i32;
  height: i32;
  strideBytes: i32;
  simMode: i32;
  activeSurfPhys: i64;
  pendingSurfPhys: i64;
  vblankNotifPtr: usize;
  vblankBit: i64;
  clockPtr: usize;
  flipsCompleted: i64;
  vblanksHandled: i64;
}

@no_alloc
function regOff(simMode: i32, hwReg: usize): usize {
  if (simMode == 0) return hwReg;
  if (hwReg == INTEL_PIPE_A_CONF) return 0x100 as usize;
  if (hwReg == INTEL_PLANE_CTL_1_A) return 0x110 as usize;
  if (hwReg == INTEL_PLANE_STRIDE_1_A) return 0x118 as usize;
  if (hwReg == INTEL_PLANE_SIZE_1_A) return 0x120 as usize;
  if (hwReg == INTEL_PLANE_SURF_1_A) return 0x12C as usize;
  if (hwReg == INTEL_DE_PIPE_A_IMR) return 0x204 as usize;
  if (hwReg == INTEL_DE_PIPE_A_IIR) return 0x208 as usize;
  if (hwReg == INTEL_DE_PIPE_A_IER) return 0x20C as usize;
  return 0 as usize;
}

@no_alloc
function dispRead32(mmioBase: usize, simMode: i32, hwReg: usize): i32 {
  ioBarrier();
  return volatileLoad<i32>(mmioBase + regOff(simMode, hwReg));
}

@no_alloc
function dispWrite32(mmioBase: usize, simMode: i32, hwReg: usize, val: i32): void {
  volatileStore<i32>(mmioBase + regOff(simMode, hwReg), val);
  ioBarrier();
}

@no_alloc
export fn intelDispSimSetup(mmioBase: usize, width: i32, height: i32): void {
  if (mmioBase == 0) return;
  memZero(mmioBase, 1024);
  dispWrite32(mmioBase, 1, INTEL_PIPE_A_CONF, (1 << 31) | (1 << 30));
  let packedSize: i32 = (((height - 1) & 0xFFFF) << 16) | ((width - 1) & 0xFFFF);
  dispWrite32(mmioBase, 1, INTEL_PLANE_SIZE_1_A, packedSize);
}

@no_alloc
export fn intelDispInitAt(
  devPtr: usize,
  mmioBase: usize,
  width: i32,
  height: i32,
  strideBytes: i32,
  clockPtr: usize,
  vblankNotifPtr: usize,
  vblankBit: i64,
  simMode: i32
): i32 {
  if (devPtr == 0 || mmioBase == 0 || width <= 0 || height <= 0 || strideBytes <= 0) {
    return KERR_INVAL;
  }

  // Enable Pipe A plane 1A (RGBA8888 + enable bit 31) and unmask VBLANK
  let packedSize: i32 = (((height - 1) & 0xFFFF) << 16) | ((width - 1) & 0xFFFF);
  dispWrite32(mmioBase, simMode, INTEL_PLANE_SIZE_1_A, packedSize);
  dispWrite32(mmioBase, simMode, INTEL_PLANE_STRIDE_1_A, strideBytes >> 6);
  dispWrite32(mmioBase, simMode, INTEL_PLANE_CTL_1_A, (1 << 31) | (4 << 24));
  dispWrite32(mmioBase, simMode, INTEL_DE_PIPE_A_IER, INTEL_VBLANK_BIT);
  dispWrite32(mmioBase, simMode, INTEL_DE_PIPE_A_IMR, 0);

  memZero(devPtr, sizeof(IntelDispDev));
  let d: IntelDispDev = changetype<IntelDispDev>(devPtr);
  d.mmioBase = mmioBase;
  d.width = width;
  d.height = height;
  d.strideBytes = strideBytes;
  d.simMode = simMode != 0 ? 1 : 0;
  d.vblankNotifPtr = vblankNotifPtr;
  d.vblankBit = vblankBit != (0 as i64) ? vblankBit : (1 as i64);
  d.clockPtr = clockPtr;
  return KERR_OK;
}

@no_alloc
export fn intelDispAtomicFlip(
  devPtr: usize,
  surfDmaPhys: usize,
  strideBytes: i32
): i32 {
  if (devPtr == 0 || surfDmaPhys == 0) return KERR_INVAL;
  let d: IntelDispDev = changetype<IntelDispDev>(devPtr);
  let stride: i32 = strideBytes > 0 ? strideBytes : d.strideBytes;
  dispWrite32(d.mmioBase, d.simMode, INTEL_PLANE_STRIDE_1_A, stride >> 6);
  // Writing PLANE_SURF arms the double-buffered hardware flip on next VBLANK
  dispWrite32(d.mmioBase, d.simMode, INTEL_PLANE_SURF_1_A, (surfDmaPhys as i64) as i32);
  d.pendingSurfPhys = surfDmaPhys as i64;
  return KERR_OK;
}

@no_alloc
export fn intelDispSimTriggerVblank(devPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: IntelDispDev = changetype<IntelDispDev>(devPtr);
  let iir: i32 = dispRead32(d.mmioBase, d.simMode, INTEL_DE_PIPE_A_IIR);
  dispWrite32(d.mmioBase, d.simMode, INTEL_DE_PIPE_A_IIR, iir | INTEL_VBLANK_BIT);
  return KERR_OK;
}

@no_alloc
export fn intelDispHandleVblankIrq(devPtr: usize, schedPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: IntelDispDev = changetype<IntelDispDev>(devPtr);
  let iir: i32 = dispRead32(d.mmioBase, d.simMode, INTEL_DE_PIPE_A_IIR);
  if ((iir & INTEL_VBLANK_BIT) == 0) return 0;

  dispWrite32(d.mmioBase, d.simMode, INTEL_DE_PIPE_A_IIR, 0);
  if (d.pendingSurfPhys != (0 as i64)) {
    d.activeSurfPhys = d.pendingSurfPhys;
    d.pendingSurfPhys = 0 as i64;
    d.flipsCompleted = d.flipsCompleted + (1 as i64);
  }
  d.vblanksHandled = d.vblanksHandled + (1 as i64);

  if (d.clockPtr != 0) {
    mediaClockStepFrame(d.clockPtr);
  }
  if (d.vblankNotifPtr != 0) {
    notifSignal(schedPtr, d.vblankNotifPtr, d.vblankBit);
  }
  return 1;
}

@no_alloc
export fn intelDispScanoutCallback(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let sa: DispScanoutArgs = changetype<DispScanoutArgs>(argsPtr);
  if (sa.ctxPtr == 0 || sa.dstPtr == 0) return KERR_INVAL;
  return intelDispAtomicFlip(sa.ctxPtr, sa.dstPtr, sa.strideBytes);
}

@no_alloc
export fn intelDispBuildSimEdid(edidPtr: usize, width: i32, height: i32): void {
  if (edidPtr == 0) return;
  memZero(edidPtr, 128);
  // VESA EDID 1.4 8-byte header: 00 FF FF FF FF FF FF 00
  store<u8>(edidPtr + (0 as usize), 0x00 as u8);
  for (let i: i32 = 1; i <= 6; i++) {
    store<u8>(edidPtr + (i as usize), 0xFF as u8);
  }
  store<u8>(edidPtr + (7 as usize), 0x00 as u8);
  store<u8>(edidPtr + (18 as usize), 1 as u8); // Version 1
  store<u8>(edidPtr + (19 as usize), 4 as u8); // Revision 4

  // Detailed Timing Descriptor #0 at offset 54
  store<u8>(edidPtr + (54 as usize), 0x01 as u8);
  store<u8>(edidPtr + (55 as usize), 0x1D as u8);
  store<u8>(edidPtr + (56 as usize), (width & 0xFF) as u8);
  store<u8>(edidPtr + (58 as usize), (((width >> 8) & 0x0F) << 4) as u8);
  store<u8>(edidPtr + (59 as usize), (height & 0xFF) as u8);
  store<u8>(edidPtr + (61 as usize), (((height >> 8) & 0x0F) << 4) as u8);

  let sum: i32 = 0;
  for (let j: i32 = 0; j < 127; j++) {
    sum = sum + (load<u8>(edidPtr + (j as usize)) as i32);
  }
  store<u8>(edidPtr + (127 as usize), ((256 - (sum & 0xFF)) & 0xFF) as u8);
}

@no_alloc
export fn intelDispParseEdid(edidPtr: usize, outInfoPtr: usize): i32 {
  if (edidPtr == 0 || outInfoPtr == 0) return KERR_INVAL;
  memZero(outInfoPtr, sizeof(EdidInfo));
  let info: EdidInfo = changetype<EdidInfo>(outInfoPtr);

  if ((load<u8>(edidPtr + (0 as usize)) as i32) != 0x00 || (load<u8>(edidPtr + (7 as usize)) as i32) != 0x00) {
    return KERR_INVAL;
  }
  for (let i: i32 = 1; i <= 6; i++) {
    if ((load<u8>(edidPtr + (i as usize)) as i32) != 0xFF) return KERR_INVAL;
  }

  let sum: i32 = 0;
  for (let j: i32 = 0; j < 128; j++) {
    sum = sum + (load<u8>(edidPtr + (j as usize)) as i32);
  }
  info.checksumOk = (sum & 0xFF) == 0 ? 1 : 0;
  if (info.checksumOk == 0) return KERR_INVAL;

  let wLo: i32 = load<u8>(edidPtr + (56 as usize)) as i32;
  let wHi: i32 = (load<u8>(edidPtr + (58 as usize)) as i32) >> 4;
  let hLo: i32 = load<u8>(edidPtr + (59 as usize)) as i32;
  let hHi: i32 = (load<u8>(edidPtr + (61 as usize)) as i32) >> 4;
  info.width = wLo | (wHi << 8);
  info.height = hLo | (hHi << 8);
  info.valid = (info.width > 0 && info.height > 0) ? 1 : 0;
  return info.valid != 0 ? KERR_OK : KERR_INVAL;
}

@no_alloc
export fn intelDispSetBacklight(devPtr: usize, levelPct: i32): i32 {
  if (devPtr == 0 || levelPct < 0 || levelPct > 100) return KERR_INVAL;
  let d: IntelDispDev = changetype<IntelDispDev>(devPtr);
  let duty: i32 = (levelPct * 4095) / 100;
  dispWrite32(d.mmioBase, d.simMode, INTEL_BLC_PWM_DATA, duty);
  return KERR_OK;
}

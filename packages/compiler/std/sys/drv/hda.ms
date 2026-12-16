// SPDX-License-Identifier: AGPL-3.0-or-later
// Intel High Definition Audio (HDA, PCI Class 0x04:0x03) Physical Driver.
// Zero-allocation DMA Buffer Descriptor List (BDL) referencing VMO physical pages + IRQ Notification.

import { KERR_INVAL, KERR_NOENT, KERR_OK, memZero } from "../core/types";
import { notifSignal } from "../micro/ipc";

// Intel HDA Controller Register Offsets (BAR0 MMIO)
export const HDA_REG_GCAP: usize = 0x00 as usize;
export const HDA_REG_GCTL: usize = 0x08 as usize;
export const HDA_REG_STATESTS: usize = 0x0E as usize;
export const HDA_REG_INTCTL: usize = 0x20 as usize;
export const HDA_REG_INTSTS: usize = 0x24 as usize;
export const HDA_REG_CORBLBASE: usize = 0x40 as usize;
export const HDA_REG_CORBCTL: usize = 0x4C as usize;
export const HDA_REG_RIRBLBASE: usize = 0x50 as usize;
export const HDA_REG_RIRBCTL: usize = 0x5C as usize;

// Output Stream Descriptor 0 starts after 4 Input Streams (0x80 + 4 * 0x20 = 0x100)
export const HDA_OUT_SD0_BASE: usize = 0x100 as usize;
export const HDA_SD_CTL: usize = 0x00 as usize;
export const HDA_SD_STS: usize = 0x03 as usize;
export const HDA_SD_LPIB: usize = 0x04 as usize;
export const HDA_SD_CBL: usize = 0x08 as usize;
export const HDA_SD_LVI: usize = 0x0C as usize;
export const HDA_SD_FMT: usize = 0x12 as usize;
export const HDA_SD_BDPL: usize = 0x18 as usize;
export const HDA_SD_BDPU: usize = 0x1C as usize;

export const HDA_GCTL_CRST: i32 = 1;
export const HDA_SD_CTL_RUN: i32 = 2;
export const HDA_SD_CTL_IOCE: i32 = 4;
export const HDA_SD_STS_BCIS: i32 = 4;

// Hardware 16-byte BDL Entry (8-byte phys addr, 4-byte length, 4-byte IOC)
export struct HdaBdlEntry {
  addr: i64;
  length: i32;
  ioc: i32;
}

export struct HdaDev {
  mmioBase: usize;
  outStreamBase: usize;
  bdlPtr: usize;
  corbPtr: usize;
  rirbPtr: usize;
  bdlEntries: i32;
  codecMask: i32;
  sampleRate: i32;
  channels: i32;
  streamFmt: i32;
  running: i32;
  simMode: i32;
  irqNotifPtr: usize;
  irqBit: i64;
  framesCompleted: i64;
}

@no_alloc
function mmioRead8(addr: usize): i32 {
  ioBarrier();
  return volatileLoad<u8>(addr) as i32;
}

@no_alloc
function mmioRead16(addr: usize): i32 {
  ioBarrier();
  return (volatileLoad<u8>(addr) as i32) | ((volatileLoad<u8>(addr + (1 as usize)) as i32) << 8);
}

@no_alloc
function mmioRead32(addr: usize): i32 {
  ioBarrier();
  return volatileLoad<i32>(addr);
}

@no_alloc
function mmioWrite8(addr: usize, val: i32): void {
  volatileStore<u8>(addr, (val & 255) as u8);
  ioBarrier();
}

@no_alloc
function mmioWrite16(addr: usize, val: i32): void {
  volatileStore<u8>(addr, (val & 255) as u8);
  volatileStore<u8>(addr + (1 as usize), ((val >> 8) & 255) as u8);
  ioBarrier();
}

@no_alloc
function mmioWrite32(addr: usize, val: i32): void {
  volatileStore<i32>(addr, val);
  ioBarrier();
}

export fn hdaRequiredBytes(bdlEntries: i32): i32 {
  let n: i32 = bdlEntries > 0 ? bdlEntries : 16;
  // 128-byte aligned BDL + 1KB CORB + 2KB RIRB
  return n * (sizeof(HdaBdlEntry) as i32) + 1024 + 2048;
}

@no_alloc
export fn hdaSimSetup(mmioBase: usize): void {
  if (mmioBase == 0) return;
  memZero(mmioBase, 512);
  // GCAP: 4 OSS, 4 ISS -> 0x4401, STATESTS codec #0 present (1)
  mmioWrite16(mmioBase + HDA_REG_GCAP, 0x4401);
  mmioWrite32(mmioBase + HDA_REG_GCTL, HDA_GCTL_CRST);
  mmioWrite16(mmioBase + HDA_REG_STATESTS, 0x0001);
}

function encodeHdaFmt(sampleRate: i32, channels: i32): i32 {
  // Base 48kHz (bit 14 = 0), 16-bit (bits 6:4 = 1), channels - 1 (bits 3:0)
  let base44: i32 = sampleRate == 44100 ? (1 << 14) : 0;
  let chBits: i32 = (channels > 0 ? (channels - 1) : 1) & 0x0F;
  return base44 | (1 << 4) | chBits;
}

@no_alloc
export fn hdaInitAt(
  devPtr: usize,
  mmioBase: usize,
  dmaMemPtr: usize,
  bdlEntries: i32,
  sampleRate: i32,
  channels: i32
): i32 {
  if (devPtr == 0 || mmioBase == 0 || dmaMemPtr == 0 || bdlEntries <= 0) return KERR_INVAL;

  let gcap: i32 = mmioRead16(mmioBase + HDA_REG_GCAP);
  if (gcap == 0) return KERR_NOENT;

  let issCount: i32 = (gcap >> 8) & 0x0F;
  let outStreamBase: usize = mmioBase + (0x80 as usize) + ((issCount * 0x20) as usize);

  // Bring controller out of reset and spin-wait for CRST + STATESTS codec discovery (per HDA spec)
  let gctl: i32 = mmioRead32(mmioBase + HDA_REG_GCTL);
  if ((gctl & HDA_GCTL_CRST) == 0) {
    mmioWrite32(mmioBase + HDA_REG_GCTL, gctl | HDA_GCTL_CRST);
  }
  for (let crstSpin: i32 = 0; crstSpin < 65536; crstSpin++) {
    if ((mmioRead32(mmioBase + HDA_REG_GCTL) & HDA_GCTL_CRST) != 0) break;
  }
  let codecMask: i32 = mmioRead16(mmioBase + HDA_REG_STATESTS);
  for (let statSpin: i32 = 0; statSpin < 4096 && codecMask == 0; statSpin++) {
    codecMask = mmioRead16(mmioBase + HDA_REG_STATESTS);
  }

  let bdlBytes: i32 = bdlEntries * (sizeof(HdaBdlEntry) as i32);
  memZero(dmaMemPtr, hdaRequiredBytes(bdlEntries));
  let bdlPtr: usize = dmaMemPtr;
  let corbPtr: usize = bdlPtr + (bdlBytes as usize);
  let rirbPtr: usize = corbPtr + (1024 as usize);

  mmioWrite32(mmioBase + HDA_REG_CORBLBASE, (corbPtr as i64) as i32);
  mmioWrite32(mmioBase + HDA_REG_RIRBLBASE, (rirbPtr as i64) as i32);
  mmioWrite8(mmioBase + HDA_REG_CORBCTL, 2);
  mmioWrite8(mmioBase + HDA_REG_RIRBCTL, 2);
  mmioWrite32(mmioBase + HDA_REG_INTCTL, (1 << 31) | (1 << 30) | (1 << issCount));

  memZero(devPtr, sizeof(HdaDev));
  let d: HdaDev = changetype<HdaDev>(devPtr);
  d.mmioBase = mmioBase;
  d.outStreamBase = outStreamBase;
  d.bdlPtr = bdlPtr;
  d.corbPtr = corbPtr;
  d.rirbPtr = rirbPtr;
  d.bdlEntries = bdlEntries;
  d.codecMask = codecMask;
  d.sampleRate = sampleRate > 0 ? sampleRate : 48000;
  d.channels = channels > 0 ? channels : 2;
  d.streamFmt = encodeHdaFmt(d.sampleRate, d.channels);
  d.running = 0;
  d.simMode = 1;
  return KERR_OK;
}

@no_alloc
export fn hdaAttachBdlVmo(
  devPtr: usize,
  entryIdx: i32,
  dmaPhys: usize,
  byteLen: i32,
  ioc: i32
): i32 {
  if (devPtr == 0 || dmaPhys == 0 || byteLen <= 0 || entryIdx < 0) return KERR_INVAL;
  let d: HdaDev = changetype<HdaDev>(devPtr);
  if (entryIdx >= d.bdlEntries || d.bdlPtr == 0) return KERR_INVAL;
  let ep: usize = d.bdlPtr + ((entryIdx * (sizeof(HdaBdlEntry) as i32)) as usize);
  let e: HdaBdlEntry = changetype<HdaBdlEntry>(ep);
  e.addr = dmaPhys as i64;
  e.length = byteLen;
  e.ioc = ioc != 0 ? 1 : 0;
  return KERR_OK;
}

@no_alloc
export fn hdaSetIrqNotif(devPtr: usize, notifPtr: usize, irqBit: i64): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: HdaDev = changetype<HdaDev>(devPtr);
  d.irqNotifPtr = notifPtr;
  d.irqBit = irqBit != (0 as i64) ? irqBit : (1 as i64);
  return KERR_OK;
}

@no_alloc
export fn hdaStartStream(devPtr: usize, totalBytes: i32, lastValidIdx: i32): i32 {
  if (devPtr == 0 || totalBytes <= 0 || lastValidIdx < 0) return KERR_INVAL;
  let d: HdaDev = changetype<HdaDev>(devPtr);
  if (lastValidIdx >= d.bdlEntries) return KERR_INVAL;
  let sd: usize = d.outStreamBase;

  let bdl64: i64 = d.bdlPtr as i64;
  mmioWrite32(sd + HDA_SD_BDPL, (bdl64 & (0xFFFFFFFF as i64)) as i32);
  mmioWrite32(sd + HDA_SD_BDPU, ((bdl64 >> 32) & (0xFFFFFFFF as i64)) as i32);
  mmioWrite32(sd + HDA_SD_CBL, totalBytes);
  mmioWrite16(sd + HDA_SD_LVI, lastValidIdx);
  mmioWrite16(sd + HDA_SD_FMT, d.streamFmt);
  mmioWrite8(sd + HDA_SD_CTL, HDA_SD_CTL_RUN | HDA_SD_CTL_IOCE);
  d.running = 1;
  return KERR_OK;
}

@no_alloc
export fn hdaStopStream(devPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: HdaDev = changetype<HdaDev>(devPtr);
  mmioWrite8(d.outStreamBase + HDA_SD_CTL, 0);
  d.running = 0;
  return KERR_OK;
}

@no_alloc
export fn hdaSimTriggerIoc(devPtr: usize, lpibBytes: i32): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: HdaDev = changetype<HdaDev>(devPtr);
  mmioWrite32(d.outStreamBase + HDA_SD_LPIB, lpibBytes);
  mmioWrite8(d.outStreamBase + HDA_SD_STS, HDA_SD_STS_BCIS);
  let gcap: i32 = mmioRead16(d.mmioBase + HDA_REG_GCAP);
  let issCount: i32 = (gcap >> 8) & 0x0F;
  mmioWrite32(d.mmioBase + HDA_REG_INTSTS, (1 << 31) | (1 << issCount));
  return KERR_OK;
}

@no_alloc
export fn hdaHandleIrq(devPtr: usize, schedPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: HdaDev = changetype<HdaDev>(devPtr);
  let sts: i32 = mmioRead8(d.outStreamBase + HDA_SD_STS);
  if ((sts & HDA_SD_STS_BCIS) == 0) return 0;

  // Clear BCIS status (RW1C) & INTSTS
  mmioWrite8(d.outStreamBase + HDA_SD_STS, HDA_SD_STS_BCIS);
  mmioWrite32(d.mmioBase + HDA_REG_INTSTS, 0);

  d.framesCompleted = d.framesCompleted + (1 as i64);
  if (d.irqNotifPtr != 0) {
    notifSignal(schedPtr, d.irqNotifPtr, d.irqBit);
  }
  return 1;
}

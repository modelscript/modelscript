// SPDX-License-Identifier: AGPL-3.0-or-later
// Arch-neutral Modern VirtIO-Sound MMIO v2 Driver (PCM TX split virtqueue + simulated sink).
// Uses MMIO volatile loads/stores only (no x86 inb/outb), zero stdAlloc.

import {
  KERR_AGAIN,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_OK,
  memCopy,
  memZero,
} from "../core/types";
import { notifSignal } from "../micro/ipc";
import {
  VIRTQ_DESC_F_WRITE,
  VIRTIO_MMIO_DEVICE_FEATURES,
  VIRTIO_MMIO_DEVICE_ID,
  VIRTIO_MMIO_DRIVER_FEATURES,
  VIRTIO_MMIO_INTERRUPT_ACK,
  VIRTIO_MMIO_INTERRUPT_STATUS,
  VIRTIO_MMIO_INT_VRING,
  VIRTIO_MMIO_MAGIC,
  VIRTIO_MMIO_MAGIC_VALUE,
  VIRTIO_MMIO_QUEUE_AVAIL_HIGH,
  VIRTIO_MMIO_QUEUE_AVAIL_LOW,
  VIRTIO_MMIO_QUEUE_DESC_HIGH,
  VIRTIO_MMIO_QUEUE_DESC_LOW,
  VIRTIO_MMIO_QUEUE_NOTIFY,
  VIRTIO_MMIO_QUEUE_NUM,
  VIRTIO_MMIO_QUEUE_NUM_MAX,
  VIRTIO_MMIO_QUEUE_READY,
  VIRTIO_MMIO_QUEUE_SEL,
  VIRTIO_MMIO_QUEUE_USED_HIGH,
  VIRTIO_MMIO_QUEUE_USED_LOW,
  VIRTIO_MMIO_STATUS,
  VIRTIO_MMIO_VENDOR_ID,
  VIRTIO_MMIO_VERSION,
  VIRTIO_MMIO_VERSION_V2,
  VIRTIO_STATUS_ACKNOWLEDGE,
  VIRTIO_STATUS_DRIVER,
  VIRTIO_STATUS_DRIVER_OK,
  VIRTIO_STATUS_FAILED,
  VIRTIO_STATUS_FEATURES_OK,
} from "./virtio_mmio";

export const VIRTIO_DEV_SND: i32 = 25;
export const VIRTIO_SND_QUEUE_TX: i32 = 2;
export const VIRTIO_SND_PCM_FMT_S16: i32 = 5;
export const VIRTIO_SND_PCM_FMT_FLOAT: i32 = 17;
export const VIRTIO_SND_HDR_BYTES: i32 = 8;

export struct VirtioSndSlot {
  streamId: i32;
  active: i32;
  bufPhys: i64;
  bufLen: i32;
  status: i32;
  userData: i64;
}

export struct VirtioSndDev {
  mmioBase: usize;
  queueSize: i32;
  sampleRate: i32;
  channels: i32;
  pcmFmt: i32;
  txDescPtr: usize;
  txAvailPtr: usize;
  txUsedPtr: usize;
  txSlotsPtr: usize;
  txNextDescIdx: i32;
  txLastUsedIdx: i32;
  txSimAvailIdx: i32;
  inFlightTx: i32;
  simSinkPtr: usize;
  simSinkBytes: i32;
  simWritePos: i32;
  _pad0: i32;
  irqNotifPtr: usize;
  irqBit: i64;
  bytesPlayed: i64;
  completedCount: i64;
}

@no_alloc
function mmioRead32(addr: usize): i32 {
  ioBarrier();
  return volatileLoad<i32>(addr);
}

@no_alloc
function mmioWrite32(addr: usize, val: i32): void {
  volatileStore<i32>(addr, val);
  ioBarrier();
}

@no_alloc
function mmioWriteAddr64(lowReg: usize, highReg: usize, addr: usize): void {
  let a64: i64 = addr as i64;
  let lo: i32 = (a64 & (0xFFFFFFFF as i64)) as i32;
  let hi: i32 = ((a64 >> 32) & (0xFFFFFFFF as i64)) as i32;
  mmioWrite32(lowReg, lo);
  mmioWrite32(highReg, hi);
}

@no_alloc
function vringReadU16(addr: usize): i32 {
  return (volatileLoad<u8>(addr) as i32) | ((volatileLoad<u8>(addr + (1 as usize)) as i32) << 8);
}

@no_alloc
function vringWriteU16(addr: usize, val: i32): void {
  volatileStore<u8>(addr, (val & 0xFF) as u8);
  volatileStore<u8>(addr + (1 as usize), ((val >> 8) & 0xFF) as u8);
}

@no_alloc
function alignUp64(v: i32): i32 {
  return (v + 63) & ~63;
}

@no_alloc
function writeVirtqDesc(
  descPtr: usize,
  slot: i32,
  addr: i64,
  len: i32,
  flags: i32,
  next: i32
): void {
  let dPtr: usize = descPtr + ((slot * 16) as usize);
  volatileStore<i64>(dPtr + (0 as usize), addr);
  volatileStore<i32>(dPtr + (8 as usize), len);
  vringWriteU16(dPtr + (12 as usize), flags);
  vringWriteU16(dPtr + (14 as usize), next);
}

export fn virtioSndRingBytes(qSize: i32): i32 {
  let qsz: i32 = qSize > 0 ? qSize : 16;
  let descBytes: i32 = alignUp64(qsz * 16);
  let availBytes: i32 = alignUp64(6 + qsz * 2);
  let usedBytes: i32 = alignUp64(6 + qsz * 8);
  let slotsBytes: i32 = qsz * (sizeof(VirtioSndSlot) as i32);
  return descBytes + availBytes + usedBytes + slotsBytes;
}

@no_alloc
export fn virtioSndSimSetup(mmioBase: usize, qSize: i32): void {
  if (mmioBase == 0) return;
  memZero(mmioBase, 512);
  mmioWrite32(mmioBase + VIRTIO_MMIO_MAGIC_VALUE, VIRTIO_MMIO_MAGIC);
  mmioWrite32(mmioBase + VIRTIO_MMIO_VERSION, VIRTIO_MMIO_VERSION_V2);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DEVICE_ID, VIRTIO_DEV_SND);
  mmioWrite32(mmioBase + VIRTIO_MMIO_VENDOR_ID, 0x554D4551);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DEVICE_FEATURES, 0);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX, qSize > 0 ? qSize : 16);
  ioBarrier();
}

@no_alloc
export fn virtioSndInitAt(
  devPtr: usize,
  mmioBase: usize,
  ringMem: usize,
  qSize: i32,
  sampleRate: i32,
  channels: i32,
  pcmFmt: i32
): i32 {
  if (devPtr == 0 || mmioBase == 0 || ringMem == 0) return KERR_INVAL;
  if (mmioRead32(mmioBase + VIRTIO_MMIO_MAGIC_VALUE) != VIRTIO_MMIO_MAGIC) return KERR_NOENT;
  if (mmioRead32(mmioBase + VIRTIO_MMIO_VERSION) != VIRTIO_MMIO_VERSION_V2) return KERR_NOENT;
  if (mmioRead32(mmioBase + VIRTIO_MMIO_DEVICE_ID) != VIRTIO_DEV_SND) return KERR_NOENT;

  let qsz: i32 = qSize > 0 ? qSize : 16;
  let maxQ: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX);
  if (maxQ <= 0) return KERR_INVAL;
  if (qsz > maxQ) qsz = maxQ;

  // VirtIO MMIO v2 reset & feature handshake
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, 0);
  let st: i32 = VIRTIO_STATUS_ACKNOWLEDGE | VIRTIO_STATUS_DRIVER;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES, 0);
  st = st | VIRTIO_STATUS_FEATURES_OK;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);
  if ((mmioRead32(mmioBase + VIRTIO_MMIO_STATUS) & VIRTIO_STATUS_FEATURES_OK) == 0) {
    mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, VIRTIO_STATUS_FAILED);
    return KERR_INVAL;
  }

  let descBytes: i32 = alignUp64(qsz * 16);
  let availBytes: i32 = alignUp64(6 + qsz * 2);
  let usedBytes: i32 = alignUp64(6 + qsz * 8);
  memZero(ringMem, virtioSndRingBytes(qsz));

  let descPtr: usize = ringMem;
  let availPtr: usize = descPtr + (descBytes as usize);
  let usedPtr: usize = availPtr + (availBytes as usize);
  let slotsPtr: usize = usedPtr + (usedBytes as usize);

  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_SEL, VIRTIO_SND_QUEUE_TX);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM, qsz);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_DESC_LOW, mmioBase + VIRTIO_MMIO_QUEUE_DESC_HIGH, descPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_LOW, mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_HIGH, availPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_USED_LOW, mmioBase + VIRTIO_MMIO_QUEUE_USED_HIGH, usedPtr);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_READY, 1);

  st = st | VIRTIO_STATUS_DRIVER_OK;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);

  memZero(devPtr, sizeof(VirtioSndDev));
  let d: VirtioSndDev = changetype<VirtioSndDev>(devPtr);
  d.mmioBase = mmioBase;
  d.queueSize = qsz;
  d.sampleRate = sampleRate > 0 ? sampleRate : 48000;
  d.channels = channels > 0 ? channels : 2;
  d.pcmFmt = pcmFmt > 0 ? pcmFmt : VIRTIO_SND_PCM_FMT_FLOAT;
  d.txDescPtr = descPtr;
  d.txAvailPtr = availPtr;
  d.txUsedPtr = usedPtr;
  d.txSlotsPtr = slotsPtr;
  return KERR_OK;
}

@no_alloc
export fn virtioSndAttachSimSink(devPtr: usize, sinkPtr: usize, sinkBytes: i32): i32 {
  if (devPtr == 0 || sinkPtr == 0 || sinkBytes <= 0) return KERR_INVAL;
  let d: VirtioSndDev = changetype<VirtioSndDev>(devPtr);
  d.simSinkPtr = sinkPtr;
  d.simSinkBytes = sinkBytes;
  d.simWritePos = 0;
  return KERR_OK;
}

@no_alloc
export fn virtioSndSetIrqNotif(devPtr: usize, notifPtr: usize, irqBit: i64): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: VirtioSndDev = changetype<VirtioSndDev>(devPtr);
  d.irqNotifPtr = notifPtr;
  d.irqBit = irqBit;
  return KERR_OK;
}

@no_alloc
export fn virtioSndSubmitPcm(
  devPtr: usize,
  streamId: i32,
  pcmPhys: usize,
  byteLen: i32,
  userData: i64
): i32 {
  if (devPtr == 0 || pcmPhys == 0 || byteLen <= 0) return KERR_INVAL;
  let d: VirtioSndDev = changetype<VirtioSndDev>(devPtr);
  if (d.queueSize <= 0 || d.inFlightTx >= d.queueSize) return KERR_NOSPC;

  let slotIdx: i32 = d.txNextDescIdx;
  d.txNextDescIdx = (slotIdx + 1) % d.queueSize;

  let sp: usize = d.txSlotsPtr + ((slotIdx * (sizeof(VirtioSndSlot) as i32)) as usize);
  let s: VirtioSndSlot = changetype<VirtioSndSlot>(sp);
  if (s.active != 0) return KERR_NOSPC;

  s.streamId = streamId;
  s.active = 1;
  s.bufPhys = pcmPhys as i64;
  s.bufLen = byteLen;
  s.status = 0;
  s.userData = userData;

  writeVirtqDesc(d.txDescPtr, slotIdx, pcmPhys as i64, byteLen, 0, 0);

  let availIdx: i32 = vringReadU16(d.txAvailPtr + (2 as usize));
  let ringSlot: i32 = availIdx % d.queueSize;
  vringWriteU16(d.txAvailPtr + ((4 + ringSlot * 2) as usize), slotIdx);
  ioBarrier();
  vringWriteU16(d.txAvailPtr + (2 as usize), availIdx + 1);
  d.inFlightTx = d.inFlightTx + 1;

  mmioWrite32(d.mmioBase + VIRTIO_MMIO_QUEUE_NOTIFY, VIRTIO_SND_QUEUE_TX);
  return KERR_OK;
}

@no_alloc
export fn virtioSndSimProcess(devPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: VirtioSndDev = changetype<VirtioSndDev>(devPtr);
  if (d.txAvailPtr == 0 || d.txUsedPtr == 0) return KERR_INVAL;

  let availIdx: i32 = vringReadU16(d.txAvailPtr + (2 as usize));
  let processed: i32 = 0;

  while (d.txSimAvailIdx != availIdx) {
    let ringSlot: i32 = d.txSimAvailIdx % d.queueSize;
    let descIdx: i32 = vringReadU16(d.txAvailPtr + ((4 + ringSlot * 2) as usize));
    d.txSimAvailIdx = d.txSimAvailIdx + 1;

    let sp: usize = d.txSlotsPtr + ((descIdx * (sizeof(VirtioSndSlot) as i32)) as usize);
    let s: VirtioSndSlot = changetype<VirtioSndSlot>(sp);
    let len: i32 = s.bufLen;
    if (d.simSinkPtr != 0 && d.simSinkBytes > 0 && s.bufPhys != (0 as i64) && len > 0) {
      let availSpace: i32 = d.simSinkBytes - d.simWritePos;
      if (len <= availSpace) {
        memCopy(d.simSinkPtr + (d.simWritePos as usize), s.bufPhys as usize, len);
        d.simWritePos = d.simWritePos + len;
      } else {
        // Wrap around ring-style simulated sink
        let part1: i32 = availSpace > 0 ? availSpace : 0;
        if (part1 > 0) {
          memCopy(d.simSinkPtr + (d.simWritePos as usize), s.bufPhys as usize, part1);
        }
        let rem: i32 = len - part1;
        let part2: i32 = rem <= d.simSinkBytes ? rem : d.simSinkBytes;
        if (part2 > 0) {
          memCopy(d.simSinkPtr, (s.bufPhys as usize) + (part1 as usize), part2);
        }
        d.simWritePos = part2;
      }
      d.bytesPlayed = d.bytesPlayed + (len as i64);
    }

    let usedIdx: i32 = vringReadU16(d.txUsedPtr + (2 as usize));
    let uRing: i32 = usedIdx % d.queueSize;
    let elemPtr: usize = d.txUsedPtr + ((4 + uRing * 8) as usize);
    volatileStore<i32>(elemPtr, descIdx);
    volatileStore<i32>(elemPtr + (4 as usize), len);
    ioBarrier();
    vringWriteU16(d.txUsedPtr + (2 as usize), usedIdx + 1);
    processed += 1;
  }

  if (processed > 0) {
    let curIst: i32 = mmioRead32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS);
    mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS, curIst | VIRTIO_MMIO_INT_VRING);
  }
  return processed;
}

@no_alloc
export fn virtioSndHandleIrq(devPtr: usize, schedPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: VirtioSndDev = changetype<VirtioSndDev>(devPtr);

  let ist: i32 = mmioRead32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS);
  if ((ist & VIRTIO_MMIO_INT_VRING) != 0) {
    mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_ACK, VIRTIO_MMIO_INT_VRING);
    if ((mmioRead32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS) & VIRTIO_MMIO_INT_VRING) != 0) {
      mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS, ist & ~VIRTIO_MMIO_INT_VRING);
    }
  }

  let usedIdx: i32 = vringReadU16(d.txUsedPtr + (2 as usize));
  let done: i32 = 0;

  while (d.txLastUsedIdx != usedIdx) {
    let uRing: i32 = d.txLastUsedIdx % d.queueSize;
    let elemPtr: usize = d.txUsedPtr + ((4 + uRing * 8) as usize);
    let descIdx: i32 = volatileLoad<i32>(elemPtr);
    d.txLastUsedIdx = d.txLastUsedIdx + 1;

    if (descIdx >= 0 && descIdx < d.queueSize) {
      let sp: usize = d.txSlotsPtr + ((descIdx * (sizeof(VirtioSndSlot) as i32)) as usize);
      let s: VirtioSndSlot = changetype<VirtioSndSlot>(sp);
      s.active = 0;
    }
    if (d.inFlightTx > 0) d.inFlightTx = d.inFlightTx - 1;
    d.completedCount = d.completedCount + (1 as i64);
    done += 1;
  }

  if (done > 0 && d.irqNotifPtr != 0) {
    let mask: i64 = (1 as i64) << ((d.irqBit as i32) & 31);
    notifSignal(schedPtr, d.irqNotifPtr, mask);
  }
  return done;
}

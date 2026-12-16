// SPDX-License-Identifier: AGPL-3.0-or-later
// Arch-neutral Modern VirtIO-Input MMIO v2 Driver (eventq RX split virtqueue -> PresentInputEvent).
// Uses MMIO volatile loads/stores only (no x86 inb/outb), zero stdAlloc.

import {
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_OK,
  memZero,
} from "../core/types";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_KEY_UP,
  INPUT_EV_POINTER_DOWN,
  INPUT_EV_POINTER_MOVE,
  INPUT_EV_POINTER_UP,
  PresentInputEvent,
} from "../../present/input";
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

export const VIRTIO_DEV_INPUT: i32 = 18;
export const VIRTIO_INPUT_QUEUE_EVENT: i32 = 0;

export const VIRTIO_EV_SYN: i32 = 0;
export const VIRTIO_EV_KEY: i32 = 1;
export const VIRTIO_EV_ABS: i32 = 3;

export const VIRTIO_ABS_X: i32 = 0;
export const VIRTIO_ABS_Y: i32 = 1;
export const VIRTIO_BTN_LEFT: i32 = 272;

// Matches 8-byte virtio_input_event wire format: type (low 16), code (high 16), value (32)
export struct VirtioInputRawEvent {
  typeCode: i32;
  value: i32;
}

export struct VirtioInputDev {
  mmioBase: usize;
  queueSize: i32;
  evDescPtr: usize;
  evAvailPtr: usize;
  evUsedPtr: usize;
  evBufsPtr: usize;
  lastUsedIdx: i32;
  simUsedIdx: i32;
  curX: i32;
  curY: i32;
  eventsPolled: i64;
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

export fn virtioInputRingBytes(qSize: i32): i32 {
  let qsz: i32 = qSize > 0 ? qSize : 16;
  let descBytes: i32 = alignUp64(qsz * 16);
  let availBytes: i32 = alignUp64(6 + qsz * 2);
  let usedBytes: i32 = alignUp64(6 + qsz * 8);
  let bufsBytes: i32 = qsz * (sizeof(VirtioInputRawEvent) as i32);
  return descBytes + availBytes + usedBytes + bufsBytes;
}

@no_alloc
export fn virtioInputSimSetup(mmioBase: usize, qSize: i32): void {
  if (mmioBase == 0) return;
  memZero(mmioBase, 512);
  mmioWrite32(mmioBase + VIRTIO_MMIO_MAGIC_VALUE, VIRTIO_MMIO_MAGIC);
  mmioWrite32(mmioBase + VIRTIO_MMIO_VERSION, VIRTIO_MMIO_VERSION_V2);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DEVICE_ID, VIRTIO_DEV_INPUT);
  mmioWrite32(mmioBase + VIRTIO_MMIO_VENDOR_ID, 0x554D4551);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DEVICE_FEATURES, 0);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX, qSize > 0 ? qSize : 16);
  ioBarrier();
}

@no_alloc
export fn virtioInputInitAt(
  devPtr: usize,
  mmioBase: usize,
  ringMem: usize,
  qSize: i32
): i32 {
  if (devPtr == 0 || mmioBase == 0 || ringMem == 0) return KERR_INVAL;
  if (mmioRead32(mmioBase + VIRTIO_MMIO_MAGIC_VALUE) != VIRTIO_MMIO_MAGIC) return KERR_NOENT;
  if (mmioRead32(mmioBase + VIRTIO_MMIO_VERSION) != VIRTIO_MMIO_VERSION_V2) return KERR_NOENT;
  if (mmioRead32(mmioBase + VIRTIO_MMIO_DEVICE_ID) != VIRTIO_DEV_INPUT) return KERR_NOENT;

  let qsz: i32 = qSize > 0 ? qSize : 16;
  let maxQ: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX);
  if (maxQ <= 0) return KERR_INVAL;
  if (qsz > maxQ) qsz = maxQ;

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
  memZero(ringMem, virtioInputRingBytes(qsz));

  let descPtr: usize = ringMem;
  let availPtr: usize = descPtr + (descBytes as usize);
  let usedPtr: usize = availPtr + (availBytes as usize);
  let bufsPtr: usize = usedPtr + (usedBytes as usize);

  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_SEL, VIRTIO_INPUT_QUEUE_EVENT);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM, qsz);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_DESC_LOW, mmioBase + VIRTIO_MMIO_QUEUE_DESC_HIGH, descPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_LOW, mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_HIGH, availPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_USED_LOW, mmioBase + VIRTIO_MMIO_QUEUE_USED_HIGH, usedPtr);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_READY, 1);

  st = st | VIRTIO_STATUS_DRIVER_OK;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);

  // Pre-post all qsz RX descriptors to eventq
  for (let i: i32 = 0; i < qsz; i++) {
    let evAddr: usize = bufsPtr + ((i * (sizeof(VirtioInputRawEvent) as i32)) as usize);
    writeVirtqDesc(descPtr, i, evAddr as i64, 8, VIRTQ_DESC_F_WRITE, 0);
    vringWriteU16(availPtr + ((4 + i * 2) as usize), i);
  }
  ioBarrier();
  vringWriteU16(availPtr + (2 as usize), qsz);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NOTIFY, VIRTIO_INPUT_QUEUE_EVENT);

  memZero(devPtr, sizeof(VirtioInputDev));
  let d: VirtioInputDev = changetype<VirtioInputDev>(devPtr);
  d.mmioBase = mmioBase;
  d.queueSize = qsz;
  d.evDescPtr = descPtr;
  d.evAvailPtr = availPtr;
  d.evUsedPtr = usedPtr;
  d.evBufsPtr = bufsPtr;
  return KERR_OK;
}

@no_alloc
export fn virtioInputSimPushRaw(
  devPtr: usize,
  evType: i32,
  code: i32,
  value: i32
): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: VirtioInputDev = changetype<VirtioInputDev>(devPtr);
  if (d.queueSize <= 0 || d.evBufsPtr == 0 || d.evUsedPtr == 0) return KERR_INVAL;

  if (d.simUsedIdx - d.lastUsedIdx >= d.queueSize) return KERR_NOSPC;
  let slotIdx: i32 = d.simUsedIdx % d.queueSize;
  let rawPtr: usize = d.evBufsPtr + ((slotIdx * (sizeof(VirtioInputRawEvent) as i32)) as usize);
  let raw: VirtioInputRawEvent = changetype<VirtioInputRawEvent>(rawPtr);
  raw.typeCode = (evType & 0xFFFF) | ((code & 0xFFFF) << 16);
  raw.value = value;

  let uRing: i32 = d.simUsedIdx % d.queueSize;
  let elemPtr: usize = d.evUsedPtr + ((4 + uRing * 8) as usize);
  volatileStore<i32>(elemPtr, slotIdx);
  volatileStore<i32>(elemPtr + (4 as usize), 8);
  ioBarrier();
  d.simUsedIdx = d.simUsedIdx + 1;
  vringWriteU16(d.evUsedPtr + (2 as usize), d.simUsedIdx);

  let curIst: i32 = mmioRead32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS);
  mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS, curIst | VIRTIO_MMIO_INT_VRING);
  return KERR_OK;
}

@no_alloc
export fn virtioInputPollPresentEvent(
  devPtr: usize,
  outEvPtr: usize,
  nowNs: i64
): i32 {
  if (devPtr == 0 || outEvPtr == 0) return KERR_INVAL;
  let d: VirtioInputDev = changetype<VirtioInputDev>(devPtr);
  let usedIdx: i32 = vringReadU16(d.evUsedPtr + (2 as usize));
  if (d.lastUsedIdx == usedIdx) return 0;

  let out: PresentInputEvent = changetype<PresentInputEvent>(outEvPtr);
  let moved: bool = false;

  while (d.lastUsedIdx != usedIdx) {
    let uRing: i32 = d.lastUsedIdx % d.queueSize;
    let elemPtr: usize = d.evUsedPtr + ((4 + uRing * 8) as usize);
    let descIdx: i32 = volatileLoad<i32>(elemPtr);
    d.lastUsedIdx = d.lastUsedIdx + 1;

    if (descIdx < 0 || descIdx >= d.queueSize) continue;
    let rawPtr: usize = d.evBufsPtr + ((descIdx * (sizeof(VirtioInputRawEvent) as i32)) as usize);
    let raw: VirtioInputRawEvent = changetype<VirtioInputRawEvent>(rawPtr);
    let evType: i32 = raw.typeCode & 0xFFFF;
    let code: i32 = (raw.typeCode >> 16) & 0xFFFF;
    let val: i32 = raw.value;

    // Recycle descriptor back into avail ring
    let availIdx: i32 = vringReadU16(d.evAvailPtr + (2 as usize));
    vringWriteU16(d.evAvailPtr + ((4 + (availIdx % d.queueSize) * 2) as usize), descIdx);
    ioBarrier();
    vringWriteU16(d.evAvailPtr + (2 as usize), availIdx + 1);

    if (evType == VIRTIO_EV_ABS) {
      if (code == VIRTIO_ABS_X) {
        d.curX = val;
        moved = true;
      } else if (code == VIRTIO_ABS_Y) {
        d.curY = val;
        moved = true;
      }
    } else if (evType == VIRTIO_EV_KEY) {
      if (code >= VIRTIO_BTN_LEFT && code < VIRTIO_BTN_LEFT + 8) {
        out.kind = val != 0 ? INPUT_EV_POINTER_DOWN : INPUT_EV_POINTER_UP;
      } else {
        out.kind = val != 0 ? INPUT_EV_KEY_DOWN : INPUT_EV_KEY_UP;
      }
      out.x = d.curX;
      out.y = d.curY;
      out.keyOrBtn = code;
      out.timestampNs = nowNs;
      d.eventsPolled = d.eventsPolled + (1 as i64);
      mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_ACK, VIRTIO_MMIO_INT_VRING);
      return 1;
    } else if (evType == VIRTIO_EV_SYN && moved) {
      out.kind = INPUT_EV_POINTER_MOVE;
      out.x = d.curX;
      out.y = d.curY;
      out.keyOrBtn = 0;
      out.timestampNs = nowNs;
      d.eventsPolled = d.eventsPolled + (1 as i64);
      mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_ACK, VIRTIO_MMIO_INT_VRING);
      return 1;
    }
  }

  if (moved) {
    out.kind = INPUT_EV_POINTER_MOVE;
    out.x = d.curX;
    out.y = d.curY;
    out.keyOrBtn = 0;
    out.timestampNs = nowNs;
    d.eventsPolled = d.eventsPolled + (1 as i64);
    mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_ACK, VIRTIO_MMIO_INT_VRING);
    return 1;
  }

  return 0;
}

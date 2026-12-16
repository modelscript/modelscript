// SPDX-License-Identifier: AGPL-3.0-or-later
// Arch-neutral Modern VirtIO MMIO v2 Block Driver (non-blocking split virtqueue + IoRing IRQ).
// Uses MMIO volatile loads/stores only (no x86 inb/outb) and supports optional wasm_sim backing.
import {
  KERR_AGAIN,
  KERR_INVAL,
  KERR_IO,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_NOTSUP,
  KERR_OK,
  memCopy,
  memZero,
} from "../core/types";
import { IORING_OP_BLK_READ, IORING_OP_BLK_WRITE, ioRingComplete } from "../io/io_uring";

const ORDER_RELEASE: i32 = 2;

export const VIRTIO_MMIO_MAGIC: i32 = 0x74726976;
export const VIRTIO_MMIO_VERSION_V2: i32 = 2;

// Modern VirtIO MMIO v2 Register Offsets
export const VIRTIO_MMIO_MAGIC_VALUE: usize = 0x00 as usize;
export const VIRTIO_MMIO_VERSION: usize = 0x04 as usize;
export const VIRTIO_MMIO_DEVICE_ID: usize = 0x08 as usize;
export const VIRTIO_MMIO_VENDOR_ID: usize = 0x0C as usize;
export const VIRTIO_MMIO_DEVICE_FEATURES: usize = 0x10 as usize;
export const VIRTIO_MMIO_DEVICE_FEATURES_SEL: usize = 0x14 as usize;
export const VIRTIO_MMIO_DRIVER_FEATURES: usize = 0x20 as usize;
export const VIRTIO_MMIO_DRIVER_FEATURES_SEL: usize = 0x24 as usize;
export const VIRTIO_MMIO_QUEUE_SEL: usize = 0x30 as usize;
export const VIRTIO_MMIO_QUEUE_NUM_MAX: usize = 0x34 as usize;
export const VIRTIO_MMIO_QUEUE_NUM: usize = 0x38 as usize;
export const VIRTIO_MMIO_QUEUE_READY: usize = 0x44 as usize;
export const VIRTIO_MMIO_QUEUE_NOTIFY: usize = 0x50 as usize;
export const VIRTIO_MMIO_INTERRUPT_STATUS: usize = 0x60 as usize;
export const VIRTIO_MMIO_INTERRUPT_ACK: usize = 0x64 as usize;
export const VIRTIO_MMIO_STATUS: usize = 0x70 as usize;
export const VIRTIO_MMIO_QUEUE_DESC_LOW: usize = 0x80 as usize;
export const VIRTIO_MMIO_QUEUE_DESC_HIGH: usize = 0x84 as usize;
export const VIRTIO_MMIO_QUEUE_AVAIL_LOW: usize = 0x90 as usize;
export const VIRTIO_MMIO_QUEUE_AVAIL_HIGH: usize = 0x94 as usize;
export const VIRTIO_MMIO_QUEUE_USED_LOW: usize = 0xA0 as usize;
export const VIRTIO_MMIO_QUEUE_USED_HIGH: usize = 0xA4 as usize;
export const VIRTIO_MMIO_CONFIG_GENERATION: usize = 0xFC as usize;
export const VIRTIO_MMIO_CONFIG: usize = 0x100 as usize;

// Device Status Bits
export const VIRTIO_STATUS_ACKNOWLEDGE: i32 = 1;
export const VIRTIO_STATUS_DRIVER: i32 = 2;
export const VIRTIO_STATUS_DRIVER_OK: i32 = 4;
export const VIRTIO_STATUS_FEATURES_OK: i32 = 8;
export const VIRTIO_STATUS_FAILED: i32 = 128;

// Device IDs
export const VIRTIO_DEV_NET: i32 = 1;
export const VIRTIO_DEV_BLK: i32 = 2;

// Split Virtqueue Descriptor Flags
export const VIRTQ_DESC_F_NEXT: i32 = 1;
export const VIRTQ_DESC_F_WRITE: i32 = 2;

// VirtIO MMIO Interrupt Status Bits
export const VIRTIO_MMIO_INT_VRING: i32 = 1;
export const VIRTIO_MMIO_INT_CONFIG: i32 = 2;

// VirtIO-Blk Request Types & Status
export const VIRTIO_BLK_T_IN: i32 = 0;
export const VIRTIO_BLK_T_OUT: i32 = 1;
export const VIRTIO_BLK_S_OK: u8 = 0 as u8;
export const VIRTIO_BLK_S_IOERR: u8 = 1 as u8;

const VIRTIO_BLK_SECTOR_BYTES: i64 = 512;

// Per-request header + metadata slot (32 bytes)
// First 16 bytes match `struct virtio_blk_req` header; byte 28 is status byte.
export struct VirtioBlkReqSlot {
  reqType: i32;
  reserved: i32;
  sector: i64;
  userData: i64;
  len: i32;
  status: u8;
  isWrite: u8;
  active: u8;
  _pad0: u8;
}

export struct VirtioMmioDev {
  mmioBase: usize;
  deviceId: i32;
  queueSize: i32;
  descPtr: usize;
  availPtr: usize;
  usedPtr: usize;
  reqSlotsPtr: usize;
  nextDescIdx: i32;
  lastUsedIdx: i32;
  irqNotifPtr: usize;
  irqBit: i32;
  inFlightUserData: i64;
  inFlightCount: i32;
  simBackingPtr: usize;
  simBackingBytes: i32;
  simAvailIdx: i32;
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

export function virtioMmioRingBytes(queueSize: i32): i32 {
  let qsz: i32 = queueSize > 0 ? queueSize : 16;
  let descBytes: i32 = alignUp64(qsz * 16);
  let availBytes: i32 = alignUp64(6 + qsz * 2);
  let usedBytes: i32 = alignUp64(6 + qsz * 8);
  let slotsBytes: i32 = qsz * sizeof(VirtioBlkReqSlot);
  return descBytes + availBytes + usedBytes + slotsBytes;
}

// Helper for wasm_sim environments to populate simulated VirtIO MMIO v2 registers.
@no_alloc
export function virtioMmioSimSetup(mmioBase: usize, deviceId: i32, queueNumMax: i32): void {
  if (mmioBase == 0) return;
  memZero(mmioBase, 512);
  mmioWrite32(mmioBase + VIRTIO_MMIO_MAGIC_VALUE, VIRTIO_MMIO_MAGIC);
  mmioWrite32(mmioBase + VIRTIO_MMIO_VERSION, VIRTIO_MMIO_VERSION_V2);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DEVICE_ID, deviceId);
  mmioWrite32(mmioBase + VIRTIO_MMIO_VENDOR_ID, 0x554D4551);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX, queueNumMax > 0 ? queueNumMax : 64);
}

@no_alloc
export function virtioMmioAttachSimBacking(
  devPtr: usize,
  backingPtr: usize,
  backingBytes: i32
): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: VirtioMmioDev = changetype<VirtioMmioDev>(devPtr);
  d.simBackingPtr = backingPtr;
  d.simBackingBytes = backingBytes;
  return KERR_OK;
}

@no_alloc
export function virtioMmioInit(
  devPtr: usize,
  mmioBase: usize,
  ringMem: usize,
  queueSize: i32,
  irqNotifPtr: usize,
  irqBit: i32
): i32 {
  if (devPtr == 0 || mmioBase == 0 || ringMem == 0 || queueSize <= 0) {
    return KERR_INVAL;
  }

  let magic: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_MAGIC_VALUE);
  if (magic != VIRTIO_MMIO_MAGIC) {
    return KERR_NOENT;
  }
  let version: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_VERSION);
  if (version != VIRTIO_MMIO_VERSION_V2) {
    return KERR_NOTSUP;
  }
  let deviceId: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_DEVICE_ID);
  if (deviceId == 0) {
    return KERR_NOENT;
  }

  // Reset device
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, 0);
  // Acknowledge & Driver
  let st: i32 = VIRTIO_STATUS_ACKNOWLEDGE | VIRTIO_STATUS_DRIVER;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);

  // Negotiate VIRTIO_F_VERSION_1 (bit 32 -> word 1 bit 0)
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES_SEL, 0);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES, 0);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES_SEL, 1);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES, 1);

  st = st | VIRTIO_STATUS_FEATURES_OK;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);
  let readSt: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_STATUS);
  if ((readSt & VIRTIO_STATUS_FEATURES_OK) == 0) {
    mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, VIRTIO_STATUS_FAILED);
    return KERR_NOTSUP;
  }

  // Configure Queue 0
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_SEL, 0);
  let qMax: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX);
  if (qMax <= 0) {
    mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, VIRTIO_STATUS_FAILED);
    return KERR_NOENT;
  }
  let qsz: i32 = queueSize <= qMax ? queueSize : qMax;
  if (qsz < 3) {
    mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, VIRTIO_STATUS_FAILED);
    return KERR_INVAL;
  }

  let ringBytes: i32 = virtioMmioRingBytes(qsz);
  memZero(ringMem, ringBytes);

  let descBytes: i32 = alignUp64(qsz * 16);
  let availBytes: i32 = alignUp64(6 + qsz * 2);
  let usedBytes: i32 = alignUp64(6 + qsz * 8);

  let descPtr: usize = ringMem;
  let availPtr: usize = ringMem + (descBytes as usize);
  let usedPtr: usize = availPtr + (availBytes as usize);
  let reqSlotsPtr: usize = usedPtr + (usedBytes as usize);

  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM, qsz);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_DESC_LOW, mmioBase + VIRTIO_MMIO_QUEUE_DESC_HIGH, descPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_LOW, mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_HIGH, availPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_USED_LOW, mmioBase + VIRTIO_MMIO_QUEUE_USED_HIGH, usedPtr);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_READY, 1);

  st = st | VIRTIO_STATUS_DRIVER_OK;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);

  let d: VirtioMmioDev = changetype<VirtioMmioDev>(devPtr);
  d.mmioBase = mmioBase;
  d.deviceId = deviceId;
  d.queueSize = qsz;
  d.descPtr = descPtr;
  d.availPtr = availPtr;
  d.usedPtr = usedPtr;
  d.reqSlotsPtr = reqSlotsPtr;
  d.nextDescIdx = 0;
  d.lastUsedIdx = 0;
  d.irqNotifPtr = irqNotifPtr;
  d.irqBit = irqBit & 31;
  d.inFlightUserData = 0 as i64;
  d.inFlightCount = 0;
  d.simBackingPtr = 0 as usize;
  d.simBackingBytes = 0;
  d.simAvailIdx = 0;
  return KERR_OK;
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

// Execute pending avail-ring requests against simBackingPtr (wasm_sim virtual device).
@no_alloc
export function virtioMmioSimProcess(devPtr: usize): i32 {
  if (devPtr == 0) return 0;
  let d: VirtioMmioDev = changetype<VirtioMmioDev>(devPtr);
  if (d.simBackingPtr == 0 || d.descPtr == 0 || d.availPtr == 0 || d.usedPtr == 0) {
    return 0;
  }

  let qsz: i32 = d.queueSize > 0 ? d.queueSize : 1;
  let availIdx: i32 = vringReadU16(d.availPtr + (2 as usize));
  let processed: i32 = 0;

  while (d.simAvailIdx != availIdx) {
    let availSlot: i32 = d.simAvailIdx % qsz;
    let headId: i32 = vringReadU16(d.availPtr + ((4 + availSlot * 2) as usize));

    let d0: usize = d.descPtr + ((headId * 16) as usize);
    let hdrAddr: usize = volatileLoad<i64>(d0 + (0 as usize)) as usize;
    let flags0: i32 = vringReadU16(d0 + (12 as usize));
    let id1: i32 = vringReadU16(d0 + (14 as usize));

    let reqType: i32 = volatileLoad<i32>(hdrAddr + (0 as usize));
    let sector: i64 = volatileLoad<i64>(hdrAddr + (8 as usize));

    let statusByte: u8 = VIRTIO_BLK_S_IOERR;
    let dataWritten: i32 = 1;

    if ((flags0 & VIRTQ_DESC_F_NEXT) != 0) {
      let d1: usize = d.descPtr + ((id1 * 16) as usize);
      let dataAddr: usize = volatileLoad<i64>(d1 + (0 as usize)) as usize;
      let dataLen: i32 = volatileLoad<i32>(d1 + (8 as usize));
      let flags1: i32 = vringReadU16(d1 + (12 as usize));
      let id2: i32 = vringReadU16(d1 + (14 as usize));

      let byteOff: i64 = sector * VIRTIO_BLK_SECTOR_BYTES;
      let inBounds: bool = byteOff >= (0 as i64) && dataLen >= 0 && dataAddr != 0;
      if (inBounds && d.simBackingBytes > 0) {
        if (byteOff + (dataLen as i64) > (d.simBackingBytes as i64)) {
          inBounds = false;
        }
      }

      if (inBounds) {
        let backingAddr: usize = d.simBackingPtr + (byteOff as usize);
        if (reqType == VIRTIO_BLK_T_OUT) {
          memCopy(backingAddr, dataAddr, dataLen);
          statusByte = VIRTIO_BLK_S_OK;
          dataWritten = 1;
        } else {
          memCopy(dataAddr, backingAddr, dataLen);
          statusByte = VIRTIO_BLK_S_OK;
          dataWritten = dataLen + 1;
        }
      }

      if ((flags1 & VIRTQ_DESC_F_NEXT) != 0) {
        let d2: usize = d.descPtr + ((id2 * 16) as usize);
        let statusAddr: usize = volatileLoad<i64>(d2 + (0 as usize)) as usize;
        if (statusAddr != 0) {
          volatileStore<u8>(statusAddr, statusByte);
        }
      }
    }

    let usedIdx: i32 = vringReadU16(d.usedPtr + (2 as usize));
    let usedSlot: i32 = usedIdx % qsz;
    let usedElemPtr: usize = d.usedPtr + ((4 + usedSlot * 8) as usize);
    volatileStore<i32>(usedElemPtr + (0 as usize), headId);
    volatileStore<i32>(usedElemPtr + (4 as usize), dataWritten);
    ioBarrier();
    vringWriteU16(d.usedPtr + (2 as usize), (usedIdx + 1) & 0xFFFF);

    d.simAvailIdx = (d.simAvailIdx + 1) & 0xFFFF;
    processed += 1;
  }

  if (processed > 0) {
    let curIsr: i32 = mmioRead32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS);
    mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS, curIsr | VIRTIO_MMIO_INT_VRING);
    if (d.irqNotifPtr != 0) {
      let bitMask: i32 = 1 << (d.irqBit & 31);
      atomicOr<i32>(d.irqNotifPtr, bitMask, ORDER_RELEASE);
      atomicNotify(d.irqNotifPtr, 1);
    }
  }
  return processed;
}

// Non-blocking asynchronous block read/write submit (no spin-loop).
@no_alloc
export function virtioMmioSubmitBlk(
  devPtr: usize,
  isWrite: i32,
  sector: i64,
  bufPhys: usize,
  len: i32,
  userData: i64
): i32 {
  if (devPtr == 0 || bufPhys == 0 || len <= 0) return KERR_INVAL;
  let d: VirtioMmioDev = changetype<VirtioMmioDev>(devPtr);
  if (d.mmioBase == 0 || d.descPtr == 0 || d.availPtr == 0 || d.reqSlotsPtr == 0) {
    return KERR_INVAL;
  }
  let qsz: i32 = d.queueSize;
  if (qsz < 3) return KERR_INVAL;
  if (d.inFlightCount * 3 + 3 > qsz) {
    return KERR_AGAIN;
  }

  let s0: i32 = d.nextDescIdx % qsz;
  let s1: i32 = (s0 + 1) % qsz;
  let s2: i32 = (s0 + 2) % qsz;

  let slotAddr: usize = d.reqSlotsPtr + ((s0 * sizeof(VirtioBlkReqSlot)) as usize);
  let slot: VirtioBlkReqSlot = changetype<VirtioBlkReqSlot>(slotAddr);
  if (slot.active != (0 as u8)) {
    return KERR_AGAIN;
  }

  slot.reqType = isWrite != 0 ? VIRTIO_BLK_T_OUT : VIRTIO_BLK_T_IN;
  slot.reserved = 0;
  slot.sector = sector;
  slot.userData = userData;
  slot.len = len;
  slot.status = 0xFF as u8;
  slot.isWrite = (isWrite != 0 ? 1 : 0) as u8;
  slot.active = 1 as u8;
  slot._pad0 = 0 as u8;

  let statusAddr: usize = slotAddr + (28 as usize);
  let dataFlags: i32 = isWrite != 0
    ? VIRTQ_DESC_F_NEXT
    : (VIRTQ_DESC_F_WRITE | VIRTQ_DESC_F_NEXT);

  writeVirtqDesc(d.descPtr, s0, slotAddr as i64, 16, VIRTQ_DESC_F_NEXT, s1);
  writeVirtqDesc(d.descPtr, s1, bufPhys as i64, len, dataFlags, s2);
  writeVirtqDesc(d.descPtr, s2, statusAddr as i64, 1, VIRTQ_DESC_F_WRITE, 0);

  let availIdx: i32 = vringReadU16(d.availPtr + (2 as usize));
  let availRingSlot: i32 = availIdx % qsz;
  vringWriteU16(d.availPtr + ((4 + availRingSlot * 2) as usize), s0);
  ioBarrier();
  vringWriteU16(d.availPtr + (2 as usize), (availIdx + 1) & 0xFFFF);
  ioBarrier();

  d.nextDescIdx = (s0 + 3) % qsz;
  d.inFlightUserData = userData;
  d.inFlightCount = d.inFlightCount + 1;

  mmioWrite32(d.mmioBase + VIRTIO_MMIO_QUEUE_NOTIFY, 0);

  if (d.simBackingPtr != 0) {
    virtioMmioSimProcess(devPtr);
  }
  return KERR_OK;
}

// Interrupt handler: acknowledges MMIO interrupt, drains used ring, pushes CQEs into IoRing.
@isr_safe
export function virtioMmioHandleIrq(devPtr: usize, ioRingPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: VirtioMmioDev = changetype<VirtioMmioDev>(devPtr);
  if (d.mmioBase == 0 || d.usedPtr == 0 || d.reqSlotsPtr == 0) return KERR_INVAL;

  let isr: i32 = mmioRead32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS);
  if (isr != 0) {
    mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_ACK, isr);
  }

  let qsz: i32 = d.queueSize > 0 ? d.queueSize : 1;
  let usedIdx: i32 = vringReadU16(d.usedPtr + (2 as usize));
  let completed: i32 = 0;

  while (d.lastUsedIdx != usedIdx) {
    let usedSlot: i32 = d.lastUsedIdx % qsz;
    let usedElemPtr: usize = d.usedPtr + ((4 + usedSlot * 8) as usize);
    let headId: i32 = volatileLoad<i32>(usedElemPtr + (0 as usize));
    let usedLen: i32 = volatileLoad<i32>(usedElemPtr + (4 as usize));
    ioBarrier();

    let slotIdx: i32 = (headId >= 0 ? headId : 0) % qsz;
    let slotAddr: usize = d.reqSlotsPtr + ((slotIdx * sizeof(VirtioBlkReqSlot)) as usize);
    let slot: VirtioBlkReqSlot = changetype<VirtioBlkReqSlot>(slotAddr);

    let ud: i64 = d.inFlightUserData;
    let reqLen: i32 = usedLen;
    let isWrite: i32 = 0;
    let statusByte: u8 = VIRTIO_BLK_S_OK;

    if (slot.active != (0 as u8)) {
      ud = slot.userData;
      reqLen = slot.len;
      isWrite = slot.isWrite as i32;
      statusByte = volatileLoad<u8>(slotAddr + (28 as usize));
      slot.active = 0 as u8;
    }

    let res: i64 = statusByte == VIRTIO_BLK_S_OK ? (reqLen as i64) : (KERR_IO as i64);
    let opcode: i32 = isWrite != 0 ? IORING_OP_BLK_WRITE : IORING_OP_BLK_READ;

    if (ioRingPtr != 0) {
      ioRingComplete(ioRingPtr, ud, res, 0, opcode);
    }

    if (d.inFlightCount > 0) {
      d.inFlightCount = d.inFlightCount - 1;
    }
    d.lastUsedIdx = (d.lastUsedIdx + 1) & 0xFFFF;
    completed += 1;
  }

  return completed;
}

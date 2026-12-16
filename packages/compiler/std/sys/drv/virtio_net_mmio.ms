// SPDX-License-Identifier: AGPL-3.0-or-later
// Arch-neutral Modern VirtIO-Net MMIO v2 Async Driver (RX/TX split virtqueues + IoRing IRQ).
// Uses MMIO volatile loads/stores only (no x86 inb/outb), zero stdAlloc, and optional wasm_sim loopback.
import {
  KERR_AGAIN,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOTSUP,
  KERR_OK,
  memCopy,
  memZero,
} from "../core/types";
import { IORING_OP_NET_RX, IORING_OP_NET_TX, ioRingComplete } from "../io/io_uring";
import {
  VIRTQ_DESC_F_NEXT,
  VIRTQ_DESC_F_WRITE,
  VIRTIO_DEV_NET,
  VIRTIO_MMIO_CONFIG,
  VIRTIO_MMIO_DEVICE_FEATURES,
  VIRTIO_MMIO_DEVICE_FEATURES_SEL,
  VIRTIO_MMIO_DEVICE_ID,
  VIRTIO_MMIO_DRIVER_FEATURES,
  VIRTIO_MMIO_DRIVER_FEATURES_SEL,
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

const ORDER_RELEASE: i32 = 2;

export const VIRTIO_NET_QUEUE_RX: i32 = 0;
export const VIRTIO_NET_QUEUE_TX: i32 = 1;
export const VIRTIO_NET_HDR_SIZE: i32 = 12;
export const VIRTIO_NET_F_MAC: i32 = 1 << 5;

// Per-request 12-byte virtio_net_hdr + tracking metadata (40 bytes)
export struct VirtioNetSlot {
  hdr0: i64;
  hdr1: i32;
  active: u8;
  isTx: u8;
  _pad0: u8;
  _pad1: u8;
  userData: i64;
  bufPhys: i64;
  bufLen: i32;
  hdrBytes: i32;
}

export struct VirtioNetMmioDev {
  mmioBase: usize;
  deviceId: i32;
  queueSize: i32;
  hdrBytes: i32;
  simLoopback: i32;
  // Queue 0: RX
  rxDescPtr: usize;
  rxAvailPtr: usize;
  rxUsedPtr: usize;
  rxSlotsPtr: usize;
  rxNextDescIdx: i32;
  rxLastUsedIdx: i32;
  rxSimAvailIdx: i32;
  inFlightRx: i32;
  // Queue 1: TX
  txDescPtr: usize;
  txAvailPtr: usize;
  txUsedPtr: usize;
  txSlotsPtr: usize;
  txNextDescIdx: i32;
  txLastUsedIdx: i32;
  txSimAvailIdx: i32;
  inFlightTx: i32;
  // Optional IRQ notification & device MAC
  irqNotifPtr: usize;
  irqBit: i64;
  mac0: u8;
  mac1: u8;
  mac2: u8;
  mac3: u8;
  mac4: u8;
  mac5: u8;
  _macPad0: u8;
  _macPad1: u8;
  // Optional wasm_sim ring pointers
  simRxRing: usize;
  simTxRing: usize;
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

@no_alloc
function signalIrqNotif(d: VirtioNetMmioDev): void {
  if (d.irqNotifPtr != 0) {
    let bitMask: i32 = 1 << ((d.irqBit as i32) & 31);
    atomicOr<i32>(d.irqNotifPtr, bitMask, ORDER_RELEASE);
    atomicNotify(d.irqNotifPtr, 1);
  }
}

export function virtioNetMmioQueueBytes(queueSize: i32): i32 {
  let qsz: i32 = queueSize > 0 ? queueSize : 16;
  let descBytes: i32 = alignUp64(qsz * 16);
  let availBytes: i32 = alignUp64(6 + qsz * 2);
  let usedBytes: i32 = alignUp64(6 + qsz * 8);
  let slotsBytes: i32 = qsz * sizeof(VirtioNetSlot);
  return descBytes + availBytes + usedBytes + slotsBytes;
}

// Helper for wasm_sim environments to populate simulated VirtIO-Net MMIO v2 registers.
@no_alloc
export function virtioNetMmioSimSetup(mmioBase: usize, queueSize: i32): void {
  if (mmioBase == 0) return;
  memZero(mmioBase, 512);
  mmioWrite32(mmioBase + VIRTIO_MMIO_MAGIC_VALUE, VIRTIO_MMIO_MAGIC);
  mmioWrite32(mmioBase + VIRTIO_MMIO_VERSION, VIRTIO_MMIO_VERSION_V2);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DEVICE_ID, VIRTIO_DEV_NET);
  mmioWrite32(mmioBase + VIRTIO_MMIO_VENDOR_ID, 0x554D4551);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DEVICE_FEATURES, VIRTIO_NET_F_MAC);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX, queueSize > 0 ? queueSize : 64);

  // Default locally-administered MAC 02:00:00:00:00:01 + link-up status
  volatileStore<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (0 as usize), 0x02 as u8);
  volatileStore<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (1 as usize), 0x00 as u8);
  volatileStore<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (2 as usize), 0x00 as u8);
  volatileStore<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (3 as usize), 0x00 as u8);
  volatileStore<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (4 as usize), 0x00 as u8);
  volatileStore<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (5 as usize), 0x01 as u8);
  vringWriteU16(mmioBase + VIRTIO_MMIO_CONFIG + (6 as usize), 1);
  ioBarrier();
}

@no_alloc
export function virtioNetMmioSetHdrBytes(devPtr: usize, hdrBytes: i32): i32 {
  if (devPtr == 0) return KERR_INVAL;
  if (hdrBytes != 0 && hdrBytes != VIRTIO_NET_HDR_SIZE) return KERR_INVAL;
  changetype<VirtioNetMmioDev>(devPtr).hdrBytes = hdrBytes;
  return KERR_OK;
}

@no_alloc
export function virtioNetMmioSetSimLoopback(devPtr: usize, enabled: i32): i32 {
  if (devPtr == 0) return KERR_INVAL;
  changetype<VirtioNetMmioDev>(devPtr).simLoopback = enabled != 0 ? 1 : 0;
  return KERR_OK;
}

@no_alloc
export function virtioNetMmioGetMac(devPtr: usize, outMacPtr: usize): i32 {
  if (devPtr == 0 || outMacPtr == 0) return KERR_INVAL;
  let d: VirtioNetMmioDev = changetype<VirtioNetMmioDev>(devPtr);
  store<u8>(outMacPtr + (0 as usize), d.mac0);
  store<u8>(outMacPtr + (1 as usize), d.mac1);
  store<u8>(outMacPtr + (2 as usize), d.mac2);
  store<u8>(outMacPtr + (3 as usize), d.mac3);
  store<u8>(outMacPtr + (4 as usize), d.mac4);
  store<u8>(outMacPtr + (5 as usize), d.mac5);
  return KERR_OK;
}

@no_alloc
export function virtioNetMmioInit(
  devPtr: usize,
  mmioBase: usize,
  rxRingMem: usize,
  txRingMem: usize,
  queueSize: i32,
  irqNotifPtr: usize,
  irqBit: i64
): i32 {
  if (devPtr == 0 || mmioBase == 0 || rxRingMem == 0 || txRingMem == 0 || queueSize <= 0) {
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
  if (deviceId != VIRTIO_DEV_NET) {
    return KERR_NOTSUP;
  }

  // Reset device and begin status handshake
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, 0);
  let st: i32 = VIRTIO_STATUS_ACKNOWLEDGE | VIRTIO_STATUS_DRIVER;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);

  // Negotiate VIRTIO_NET_F_MAC (if advertised) + VIRTIO_F_VERSION_1 (bit 32)
  mmioWrite32(mmioBase + VIRTIO_MMIO_DEVICE_FEATURES_SEL, 0);
  let devFeat0: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_DEVICE_FEATURES);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES_SEL, 0);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES, devFeat0 & VIRTIO_NET_F_MAC);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES_SEL, 1);
  mmioWrite32(mmioBase + VIRTIO_MMIO_DRIVER_FEATURES, 1);

  st = st | VIRTIO_STATUS_FEATURES_OK;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);
  let readSt: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_STATUS);
  if ((readSt & VIRTIO_STATUS_FEATURES_OK) == 0) {
    mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, VIRTIO_STATUS_FAILED);
    return KERR_NOTSUP;
  }

  // Query max queue size for RX (0) and TX (1)
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_SEL, VIRTIO_NET_QUEUE_RX);
  let qMaxRx: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX);
  if (qMaxRx <= 0) {
    mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, VIRTIO_STATUS_FAILED);
    return KERR_NOENT;
  }

  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_SEL, VIRTIO_NET_QUEUE_TX);
  let qMaxTx: i32 = mmioRead32(mmioBase + VIRTIO_MMIO_QUEUE_NUM_MAX);
  if (qMaxTx <= 0) {
    mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, VIRTIO_STATUS_FAILED);
    return KERR_NOENT;
  }

  let qsz: i32 = queueSize;
  if (qMaxRx < qsz) qsz = qMaxRx;
  if (qMaxTx < qsz) qsz = qMaxTx;
  if (qsz < 2) {
    mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, VIRTIO_STATUS_FAILED);
    return KERR_INVAL;
  }

  let ringBytes: i32 = virtioNetMmioQueueBytes(qsz);
  memZero(rxRingMem, ringBytes);
  memZero(txRingMem, ringBytes);

  let descBytes: i32 = alignUp64(qsz * 16);
  let availBytes: i32 = alignUp64(6 + qsz * 2);
  let usedBytes: i32 = alignUp64(6 + qsz * 8);

  let rxDescPtr: usize = rxRingMem;
  let rxAvailPtr: usize = rxDescPtr + (descBytes as usize);
  let rxUsedPtr: usize = rxAvailPtr + (availBytes as usize);
  let rxSlotsPtr: usize = rxUsedPtr + (usedBytes as usize);

  let txDescPtr: usize = txRingMem;
  let txAvailPtr: usize = txDescPtr + (descBytes as usize);
  let txUsedPtr: usize = txAvailPtr + (availBytes as usize);
  let txSlotsPtr: usize = txUsedPtr + (usedBytes as usize);

  // Program Queue 0 (RX)
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_SEL, VIRTIO_NET_QUEUE_RX);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM, qsz);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_DESC_LOW, mmioBase + VIRTIO_MMIO_QUEUE_DESC_HIGH, rxDescPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_LOW, mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_HIGH, rxAvailPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_USED_LOW, mmioBase + VIRTIO_MMIO_QUEUE_USED_HIGH, rxUsedPtr);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_READY, 1);

  // Program Queue 1 (TX)
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_SEL, VIRTIO_NET_QUEUE_TX);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_NUM, qsz);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_DESC_LOW, mmioBase + VIRTIO_MMIO_QUEUE_DESC_HIGH, txDescPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_LOW, mmioBase + VIRTIO_MMIO_QUEUE_AVAIL_HIGH, txAvailPtr);
  mmioWriteAddr64(mmioBase + VIRTIO_MMIO_QUEUE_USED_LOW, mmioBase + VIRTIO_MMIO_QUEUE_USED_HIGH, txUsedPtr);
  mmioWrite32(mmioBase + VIRTIO_MMIO_QUEUE_READY, 1);

  st = st | VIRTIO_STATUS_DRIVER_OK;
  mmioWrite32(mmioBase + VIRTIO_MMIO_STATUS, st);

  memZero(devPtr, sizeof(VirtioNetMmioDev));
  let d: VirtioNetMmioDev = changetype<VirtioNetMmioDev>(devPtr);
  d.mmioBase = mmioBase;
  d.deviceId = deviceId;
  d.queueSize = qsz;
  d.hdrBytes = VIRTIO_NET_HDR_SIZE;
  d.simLoopback = 0;

  d.rxDescPtr = rxDescPtr;
  d.rxAvailPtr = rxAvailPtr;
  d.rxUsedPtr = rxUsedPtr;
  d.rxSlotsPtr = rxSlotsPtr;
  d.rxNextDescIdx = 0;
  d.rxLastUsedIdx = 0;
  d.rxSimAvailIdx = 0;
  d.inFlightRx = 0;

  d.txDescPtr = txDescPtr;
  d.txAvailPtr = txAvailPtr;
  d.txUsedPtr = txUsedPtr;
  d.txSlotsPtr = txSlotsPtr;
  d.txNextDescIdx = 0;
  d.txLastUsedIdx = 0;
  d.txSimAvailIdx = 0;
  d.inFlightTx = 0;

  d.irqNotifPtr = irqNotifPtr;
  d.irqBit = irqBit;
  d.mac0 = volatileLoad<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (0 as usize));
  d.mac1 = volatileLoad<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (1 as usize));
  d.mac2 = volatileLoad<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (2 as usize));
  d.mac3 = volatileLoad<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (3 as usize));
  d.mac4 = volatileLoad<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (4 as usize));
  d.mac5 = volatileLoad<u8>(mmioBase + VIRTIO_MMIO_CONFIG + (5 as usize));
  d.simRxRing = rxRingMem;
  d.simTxRing = txRingMem;

  return KERR_OK;
}

// Move pending TX descriptor frames into waiting RX descriptor buffers (wasm_sim loopback),
// advance both used rings, and assert VIRTIO_MMIO_INT_VRING + optional notification.
@no_alloc
export function virtioNetMmioSimLoopback(devPtr: usize): i32 {
  if (devPtr == 0) return 0;
  let d: VirtioNetMmioDev = changetype<VirtioNetMmioDev>(devPtr);
  if (
    d.mmioBase == 0 ||
    d.rxDescPtr == 0 ||
    d.rxAvailPtr == 0 ||
    d.rxUsedPtr == 0 ||
    d.txDescPtr == 0 ||
    d.txAvailPtr == 0 ||
    d.txUsedPtr == 0
  ) {
    return 0;
  }

  let qsz: i32 = d.queueSize > 0 ? d.queueSize : 1;
  let txAvailIdx: i32 = vringReadU16(d.txAvailPtr + (2 as usize));
  let rxAvailIdx: i32 = vringReadU16(d.rxAvailPtr + (2 as usize));
  let moved: i32 = 0;

  while (d.txSimAvailIdx != txAvailIdx && d.rxSimAvailIdx != rxAvailIdx) {
    let txAvailSlot: i32 = d.txSimAvailIdx % qsz;
    let txHeadId: i32 = vringReadU16(d.txAvailPtr + ((4 + txAvailSlot * 2) as usize));

    let rxAvailSlot: i32 = d.rxSimAvailIdx % qsz;
    let rxHeadId: i32 = vringReadU16(d.rxAvailPtr + ((4 + rxAvailSlot * 2) as usize));

    // Extract TX frame address & length (skipping optional virtio_net_hdr descriptor)
    let td0: usize = d.txDescPtr + ((txHeadId * 16) as usize);
    let tAddr0: usize = volatileLoad<i64>(td0 + (0 as usize)) as usize;
    let tLen0: i32 = volatileLoad<i32>(td0 + (8 as usize));
    let tFlags0: i32 = vringReadU16(td0 + (12 as usize));
    let tNext0: i32 = vringReadU16(td0 + (14 as usize));

    let txFrameAddr: usize = tAddr0;
    let txFrameLen: i32 = tLen0;
    let txUsedLen: i32 = tLen0;

    if ((tFlags0 & VIRTQ_DESC_F_NEXT) != 0) {
      let td1: usize = d.txDescPtr + ((tNext0 * 16) as usize);
      txFrameAddr = volatileLoad<i64>(td1 + (0 as usize)) as usize;
      txFrameLen = volatileLoad<i32>(td1 + (8 as usize));
      txUsedLen = tLen0 + txFrameLen;
    }

    // Copy frame into waiting RX buffer (zeroing optional RX virtio_net_hdr descriptor)
    let rd0: usize = d.rxDescPtr + ((rxHeadId * 16) as usize);
    let rAddr0: usize = volatileLoad<i64>(rd0 + (0 as usize)) as usize;
    let rLen0: i32 = volatileLoad<i32>(rd0 + (8 as usize));
    let rFlags0: i32 = vringReadU16(rd0 + (12 as usize));
    let rNext0: i32 = vringReadU16(rd0 + (14 as usize));

    let rxBufAddr: usize = rAddr0;
    let rxBufCap: i32 = rLen0;
    let rxHdrBytes: i32 = 0;

    if ((rFlags0 & VIRTQ_DESC_F_NEXT) != 0) {
      if (rAddr0 != 0 && rLen0 > 0) {
        memZero(rAddr0, rLen0);
      }
      rxHdrBytes = rLen0;
      let rd1: usize = d.rxDescPtr + ((rNext0 * 16) as usize);
      rxBufAddr = volatileLoad<i64>(rd1 + (0 as usize)) as usize;
      rxBufCap = volatileLoad<i32>(rd1 + (8 as usize));
    }

    let copyLen: i32 = 0;
    if (txFrameAddr != 0 && rxBufAddr != 0 && txFrameLen > 0 && rxBufCap > 0) {
      copyLen = txFrameLen <= rxBufCap ? txFrameLen : rxBufCap;
      memCopy(rxBufAddr, txFrameAddr, copyLen);
    }

    // Advance TX used ring
    let txUsedIdx: i32 = vringReadU16(d.txUsedPtr + (2 as usize));
    let txUsedSlot: i32 = txUsedIdx % qsz;
    let txUsedElem: usize = d.txUsedPtr + ((4 + txUsedSlot * 8) as usize);
    volatileStore<i32>(txUsedElem + (0 as usize), txHeadId);
    volatileStore<i32>(txUsedElem + (4 as usize), txUsedLen);
    ioBarrier();
    vringWriteU16(d.txUsedPtr + (2 as usize), (txUsedIdx + 1) & 0xFFFF);

    // Advance RX used ring
    let rxUsedIdx: i32 = vringReadU16(d.rxUsedPtr + (2 as usize));
    let rxUsedSlot: i32 = rxUsedIdx % qsz;
    let rxUsedElem: usize = d.rxUsedPtr + ((4 + rxUsedSlot * 8) as usize);
    volatileStore<i32>(rxUsedElem + (0 as usize), rxHeadId);
    volatileStore<i32>(rxUsedElem + (4 as usize), rxHdrBytes + copyLen);
    ioBarrier();
    vringWriteU16(d.rxUsedPtr + (2 as usize), (rxUsedIdx + 1) & 0xFFFF);

    d.txSimAvailIdx = (d.txSimAvailIdx + 1) & 0xFFFF;
    d.rxSimAvailIdx = (d.rxSimAvailIdx + 1) & 0xFFFF;
    moved += 1;
  }

  if (moved > 0) {
    let curIsr: i32 = mmioRead32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS);
    mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS, curIsr | VIRTIO_MMIO_INT_VRING);
    signalIrqNotif(d);
  }

  return moved;
}

// Non-blocking asynchronous TX submit (Queue 1).
@no_alloc
export function virtioNetMmioSubmitTx(
  devPtr: usize,
  framePhys: usize,
  len: i32,
  userData: i64
): i32 {
  if (devPtr == 0 || framePhys == 0 || len <= 0) return KERR_INVAL;
  let d: VirtioNetMmioDev = changetype<VirtioNetMmioDev>(devPtr);
  if (d.mmioBase == 0 || d.txDescPtr == 0 || d.txAvailPtr == 0 || d.txSlotsPtr == 0) {
    return KERR_INVAL;
  }

  let qsz: i32 = d.queueSize;
  let hdrBytes: i32 = d.hdrBytes > 0 ? VIRTIO_NET_HDR_SIZE : 0;
  let descsPerReq: i32 = hdrBytes > 0 ? 2 : 1;
  if (qsz < descsPerReq) return KERR_INVAL;
  if (d.inFlightTx * descsPerReq + descsPerReq > qsz) {
    return KERR_AGAIN;
  }

  let s0: i32 = d.txNextDescIdx % qsz;
  let slotAddr: usize = d.txSlotsPtr + ((s0 * sizeof(VirtioNetSlot)) as usize);
  let slot: VirtioNetSlot = changetype<VirtioNetSlot>(slotAddr);
  if (slot.active != (0 as u8)) {
    return KERR_AGAIN;
  }

  slot.hdr0 = 0 as i64;
  slot.hdr1 = 0;
  slot.active = 1 as u8;
  slot.isTx = 1 as u8;
  slot._pad0 = 0 as u8;
  slot._pad1 = 0 as u8;
  slot.userData = userData;
  slot.bufPhys = framePhys as i64;
  slot.bufLen = len;
  slot.hdrBytes = hdrBytes;

  if (hdrBytes > 0) {
    let s1: i32 = (s0 + 1) % qsz;
    writeVirtqDesc(d.txDescPtr, s0, slotAddr as i64, hdrBytes, VIRTQ_DESC_F_NEXT, s1);
    writeVirtqDesc(d.txDescPtr, s1, framePhys as i64, len, 0, 0);
  } else {
    writeVirtqDesc(d.txDescPtr, s0, framePhys as i64, len, 0, 0);
  }

  let availIdx: i32 = vringReadU16(d.txAvailPtr + (2 as usize));
  let availRingSlot: i32 = availIdx % qsz;
  vringWriteU16(d.txAvailPtr + ((4 + availRingSlot * 2) as usize), s0);
  ioBarrier();
  vringWriteU16(d.txAvailPtr + (2 as usize), (availIdx + 1) & 0xFFFF);
  ioBarrier();

  d.txNextDescIdx = (s0 + descsPerReq) % qsz;
  d.inFlightTx = d.inFlightTx + 1;

  mmioWrite32(d.mmioBase + VIRTIO_MMIO_QUEUE_NOTIFY, VIRTIO_NET_QUEUE_TX);

  if (d.simLoopback != 0) {
    virtioNetMmioSimLoopback(devPtr);
  }
  return KERR_OK;
}

// Non-blocking asynchronous RX buffer post (Queue 0).
@no_alloc
export function virtioNetMmioSubmitRx(
  devPtr: usize,
  bufPhys: usize,
  cap: i32,
  userData: i64
): i32 {
  if (devPtr == 0 || bufPhys == 0 || cap <= 0) return KERR_INVAL;
  let d: VirtioNetMmioDev = changetype<VirtioNetMmioDev>(devPtr);
  if (d.mmioBase == 0 || d.rxDescPtr == 0 || d.rxAvailPtr == 0 || d.rxSlotsPtr == 0) {
    return KERR_INVAL;
  }

  let qsz: i32 = d.queueSize;
  let hdrBytes: i32 = d.hdrBytes > 0 ? VIRTIO_NET_HDR_SIZE : 0;
  let descsPerReq: i32 = hdrBytes > 0 ? 2 : 1;
  if (qsz < descsPerReq) return KERR_INVAL;
  if (d.inFlightRx * descsPerReq + descsPerReq > qsz) {
    return KERR_AGAIN;
  }

  let s0: i32 = d.rxNextDescIdx % qsz;
  let slotAddr: usize = d.rxSlotsPtr + ((s0 * sizeof(VirtioNetSlot)) as usize);
  let slot: VirtioNetSlot = changetype<VirtioNetSlot>(slotAddr);
  if (slot.active != (0 as u8)) {
    return KERR_AGAIN;
  }

  slot.hdr0 = 0 as i64;
  slot.hdr1 = 0;
  slot.active = 1 as u8;
  slot.isTx = 0 as u8;
  slot._pad0 = 0 as u8;
  slot._pad1 = 0 as u8;
  slot.userData = userData;
  slot.bufPhys = bufPhys as i64;
  slot.bufLen = cap;
  slot.hdrBytes = hdrBytes;

  if (hdrBytes > 0) {
    let s1: i32 = (s0 + 1) % qsz;
    writeVirtqDesc(
      d.rxDescPtr,
      s0,
      slotAddr as i64,
      hdrBytes,
      VIRTQ_DESC_F_WRITE | VIRTQ_DESC_F_NEXT,
      s1
    );
    writeVirtqDesc(d.rxDescPtr, s1, bufPhys as i64, cap, VIRTQ_DESC_F_WRITE, 0);
  } else {
    writeVirtqDesc(d.rxDescPtr, s0, bufPhys as i64, cap, VIRTQ_DESC_F_WRITE, 0);
  }

  let availIdx: i32 = vringReadU16(d.rxAvailPtr + (2 as usize));
  let availRingSlot: i32 = availIdx % qsz;
  vringWriteU16(d.rxAvailPtr + ((4 + availRingSlot * 2) as usize), s0);
  ioBarrier();
  vringWriteU16(d.rxAvailPtr + (2 as usize), (availIdx + 1) & 0xFFFF);
  ioBarrier();

  d.rxNextDescIdx = (s0 + descsPerReq) % qsz;
  d.inFlightRx = d.inFlightRx + 1;

  mmioWrite32(d.mmioBase + VIRTIO_MMIO_QUEUE_NOTIFY, VIRTIO_NET_QUEUE_RX);

  if (d.simLoopback != 0) {
    virtioNetMmioSimLoopback(devPtr);
  }
  return KERR_OK;
}

// Interrupt handler: acknowledges MMIO interrupt, drains TX & RX used rings, pushes CQEs into IoRing.
@isr_safe
export function virtioNetMmioHandleIrq(devPtr: usize, ioRingPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: VirtioNetMmioDev = changetype<VirtioNetMmioDev>(devPtr);
  if (d.mmioBase == 0 || d.rxUsedPtr == 0 || d.txUsedPtr == 0) return KERR_INVAL;

  let isr: i32 = mmioRead32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_STATUS);
  if (isr != 0) {
    mmioWrite32(d.mmioBase + VIRTIO_MMIO_INTERRUPT_ACK, isr);
  }

  let qsz: i32 = d.queueSize > 0 ? d.queueSize : 1;
  let completed: i32 = 0;

  // 1. Drain TX used ring -> IORING_OP_NET_TX CQEs
  let txUsedIdx: i32 = vringReadU16(d.txUsedPtr + (2 as usize));
  while (d.txLastUsedIdx != txUsedIdx) {
    let usedSlot: i32 = d.txLastUsedIdx % qsz;
    let usedElemPtr: usize = d.txUsedPtr + ((4 + usedSlot * 8) as usize);
    let headId: i32 = volatileLoad<i32>(usedElemPtr + (0 as usize));
    let usedLen: i32 = volatileLoad<i32>(usedElemPtr + (4 as usize));
    ioBarrier();

    let slotIdx: i32 = (headId >= 0 ? headId : 0) % qsz;
    let slotAddr: usize = d.txSlotsPtr + ((slotIdx * sizeof(VirtioNetSlot)) as usize);
    let slot: VirtioNetSlot = changetype<VirtioNetSlot>(slotAddr);

    let ud: i64 = 0 as i64;
    let frameLen: i32 = usedLen;
    if (slot.active != (0 as u8)) {
      ud = slot.userData;
      frameLen = slot.bufLen;
      slot.active = 0 as u8;
    }

    if (ioRingPtr != 0) {
      ioRingComplete(ioRingPtr, ud, frameLen as i64, 0, IORING_OP_NET_TX);
    }

    if (d.inFlightTx > 0) {
      d.inFlightTx = d.inFlightTx - 1;
    }
    d.txLastUsedIdx = (d.txLastUsedIdx + 1) & 0xFFFF;
    completed += 1;
  }

  // 2. Drain RX used ring -> IORING_OP_NET_RX CQEs
  let rxUsedIdx: i32 = vringReadU16(d.rxUsedPtr + (2 as usize));
  while (d.rxLastUsedIdx != rxUsedIdx) {
    let usedSlot: i32 = d.rxLastUsedIdx % qsz;
    let usedElemPtr: usize = d.rxUsedPtr + ((4 + usedSlot * 8) as usize);
    let headId: i32 = volatileLoad<i32>(usedElemPtr + (0 as usize));
    let usedLen: i32 = volatileLoad<i32>(usedElemPtr + (4 as usize));
    ioBarrier();

    let slotIdx: i32 = (headId >= 0 ? headId : 0) % qsz;
    let slotAddr: usize = d.rxSlotsPtr + ((slotIdx * sizeof(VirtioNetSlot)) as usize);
    let slot: VirtioNetSlot = changetype<VirtioNetSlot>(slotAddr);

    let ud: i64 = 0 as i64;
    let payloadLen: i32 = usedLen - d.hdrBytes;
    if (slot.active != (0 as u8)) {
      ud = slot.userData;
      payloadLen = usedLen - slot.hdrBytes;
      if (payloadLen > slot.bufLen) payloadLen = slot.bufLen;
      slot.active = 0 as u8;
    }
    if (payloadLen < 0) payloadLen = 0;

    if (ioRingPtr != 0) {
      ioRingComplete(ioRingPtr, ud, payloadLen as i64, 0, IORING_OP_NET_RX);
    }

    if (d.inFlightRx > 0) {
      d.inFlightRx = d.inFlightRx - 1;
    }
    d.rxLastUsedIdx = (d.rxLastUsedIdx + 1) & 0xFFFF;
    completed += 1;
  }

  return completed;
}

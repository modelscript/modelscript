// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-Metal VirtIO-GPU PCI (0x1AF4:0x1050) & MMIO v2 (device_id=16) Driver (2D scanout & 3D virgl submit).

import { stdAlloc } from "../../alloc/arena";
import {
  PciDev,
  mmioRead8,
  mmioRead16,
  mmioRead32,
  mmioWrite8,
  mmioWrite16,
  mmioWrite32,
  mmioWrite64,
  pciEnableAndMapBar,
  pciFindDevice,
  pciRead8,
  pciRead32,
} from "./pci";
import {
  VirtqRing,
  virtioPciFindDevice,
  virtqInit,
  virtqNotify,
  virtqPushChain3,
} from "./virtio";

// PCI & MMIO Device Identification
export const VIRTIO_GPU_PCI_VENDOR: i32 = 0x1AF4;
export const VIRTIO_GPU_PCI_DEVICE_ID: i32 = 0x1050; // 0x1040 + 16
export const VIRTIO_GPU_MMIO_DEVICE_ID: i32 = 16;

// VirtIO-GPU Control Commands (2D, Cursor, 3D/Virgl)
export const VIRTIO_GPU_CMD_GET_DISPLAY_INFO: i32 = 0x0100;
export const VIRTIO_GPU_CMD_RESOURCE_CREATE_2D: i32 = 0x0101;
export const VIRTIO_GPU_CMD_RESOURCE_UNREF: i32 = 0x0102;
export const VIRTIO_GPU_CMD_SET_SCANOUT: i32 = 0x0103;
export const VIRTIO_GPU_CMD_RESOURCE_FLUSH: i32 = 0x0104;
export const VIRTIO_GPU_CMD_TRANSFER_TO_HOST_2D: i32 = 0x0105;
export const VIRTIO_GPU_CMD_RESOURCE_ATTACH_BACKING: i32 = 0x0106;
export const VIRTIO_GPU_CMD_RESOURCE_DETACH_BACKING: i32 = 0x0107;
export const VIRTIO_GPU_CMD_GET_CAPSET_INFO: i32 = 0x0108;
export const VIRTIO_GPU_CMD_RESOURCE_CREATE_BLOB: i32 = 0x010C;
export const VIRTIO_GPU_CMD_CTX_CREATE: i32 = 0x0200;
export const VIRTIO_GPU_CMD_CTX_DESTROY: i32 = 0x0201;
export const VIRTIO_GPU_CMD_CTX_ATTACH_RESOURCE: i32 = 0x0202;
export const VIRTIO_GPU_CMD_RESOURCE_CREATE_3D: i32 = 0x0204;
export const VIRTIO_GPU_CMD_SUBMIT_3D: i32 = 0x0207;

// VirtIO-GPU Blob Resource Memory & Flag Constants
export const VIRTIO_GPU_BLOB_MEM_GUEST: i32 = 1;
export const VIRTIO_GPU_BLOB_MEM_HOST3D: i32 = 2;
export const VIRTIO_GPU_BLOB_FLAG_USE_MAPPABLE: i32 = 1;
export const VIRTIO_GPU_BLOB_FLAG_USE_SHAREABLE: i32 = 2;

// VirtIO-GPU Responses
export const VIRTIO_GPU_RESP_OK_NODATA: i32 = 0x1100;
export const VIRTIO_GPU_RESP_OK_DISPLAY_INFO: i32 = 0x1101;
export const VIRTIO_GPU_RESP_OK_CAPSET_INFO: i32 = 0x1102;

// VirtIO-GPU 3D Capset IDs
export const VIRTIO_GPU_CAPSET_VIRGL: i32 = 1;
export const VIRTIO_GPU_CAPSET_VIRGL2: i32 = 2;
export const VIRTIO_GPU_CAPSET_VENUS: i32 = 4;

// VirtIO-GPU Pixel Formats
export const VIRTIO_GPU_FORMAT_B8G8R8A8_UNORM: i32 = 1;
export const VIRTIO_GPU_FORMAT_B8G8R8X8_UNORM: i32 = 2;
export const VIRTIO_GPU_FORMAT_R8G8B8A8_UNORM: i32 = 67;

// VirtIO Transport Status & Capability Constants
const VIRTIO_STATUS_ACKNOWLEDGE: i32 = 1;
const VIRTIO_STATUS_DRIVER: i32 = 2;
const VIRTIO_STATUS_DRIVER_OK: i32 = 4;
const VIRTIO_STATUS_FEATURES_OK: i32 = 8;
const VIRTIO_STATUS_FAILED: i32 = 128;

const VIRTIO_PCI_CAP_COMMON_CFG: i32 = 1;
const VIRTIO_PCI_CAP_NOTIFY_CFG: i32 = 2;

const VIRTIO_MMIO_MAGIC: i32 = 0x74726976;
const VIRTIO_MMIO_VERSION_V2: i32 = 2;

export struct VirtioGpuDevice {
  pciSlot: i32;
  notifyAddr: usize;
  ctrlRingPtr: usize;
  reqBuf: usize;
  respBuf: usize;
  width: i32;
  height: i32;
  resourceId: i32;
  fbPhys: usize;
  ctxId: i32;
  ready: i32;
  lastUsed: i32;
}

function virtioGpuZeroBytes(ptr: usize, bytes: i32): void {
  for (let i: i32 = 0; i < bytes; i++) {
    volatileStore<u8>(ptr + (i as usize), 0 as u8);
  }
}

function virtioGpuWriteDesc(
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
  volatileStore<u8>(dPtr + (12 as usize), (flags & 0xFF) as u8);
  volatileStore<u8>(dPtr + (13 as usize), ((flags >> 8) & 0xFF) as u8);
  volatileStore<u8>(dPtr + (14 as usize), (next & 0xFF) as u8);
  volatileStore<u8>(dPtr + (15 as usize), ((next >> 8) & 0xFF) as u8);
}

function virtioGpuPushChain2(
  ringPtr: usize,
  addr0: i64,
  len0: i32,
  flags0: i32,
  addr1: i64,
  len1: i32,
  flags1: i32
): i32 {
  let r: VirtqRing = changetype<VirtqRing>(ringPtr);
  let qsz: i32 = r.queueSize > 0 ? r.queueSize : 1;
  let idx: i32 = r.nextIdx;
  let s0: i32 = idx % qsz;
  let s1: i32 = (idx + 1) % qsz;

  virtioGpuWriteDesc(r.descPtr, s0, addr0, len0, flags0 | 1, s1);
  virtioGpuWriteDesc(r.descPtr, s1, addr1, len1, flags1 & ~1, 0);

  let availIdx: i32 =
    (volatileLoad<u8>(r.availPtr + (2 as usize)) as i32) |
    ((volatileLoad<u8>(r.availPtr + (3 as usize)) as i32) << 8);
  let availRingSlot: i32 = availIdx % qsz;
  let availSlot: usize = r.availPtr + ((4 + availRingSlot * 2) as usize);
  volatileStore<u8>(availSlot + (0 as usize), (s0 & 0xFF) as u8);
  volatileStore<u8>(availSlot + (1 as usize), ((s0 >> 8) & 0xFF) as u8);
  ioBarrier();

  let newAvailIdx: i32 = (availIdx + 1) & 0xFFFF;
  volatileStore<u8>(r.availPtr + (2 as usize), (newAvailIdx & 0xFF) as u8);
  volatileStore<u8>(r.availPtr + (3 as usize), ((newAvailIdx >> 8) & 0xFF) as u8);
  r.nextIdx = idx + 2;
  ioBarrier();
  return s0;
}

function virtioGpuPollUsed(gpuPtr: usize): i32 {
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  let r: VirtqRing = changetype<VirtqRing>(g.ctrlRingPtr);
  let usedPtr: usize = r.usedPtr;
  let done: i32 = 0;
  for (let spin: i32 = 0; spin < 10000000; spin++) {
    let usedIdx: i32 =
      (volatileLoad<u8>(usedPtr + (2 as usize)) as i32) |
      ((volatileLoad<u8>(usedPtr + (3 as usize)) as i32) << 8);
    if (usedIdx != g.lastUsed) {
      done = 1;
      break;
    }
    ioBarrier();
  }
  if (done == 0) return -2;
  g.lastUsed = (g.lastUsed + 1) & 0xFFFF;
  ioBarrier();
  return volatileLoad<i32>(g.respBuf);
}

// Scan legacy PCI bus 0 for modern VirtIO-GPU (vendor 0x1AF4, device 0x1050).
export function virtioGpuProbePci(): i32 {
  return virtioPciFindDevice(VIRTIO_GPU_PCI_DEVICE_ID);
}

// Probe a VirtIO MMIO v2 slot for VirtIO-GPU (device_id == 16).
export function virtioGpuProbeMmio(mmioBase: usize): i32 {
  if (mmioBase == 0) return 0;
  if (mmioRead32(mmioBase + (0x00 as usize)) != VIRTIO_MMIO_MAGIC) return 0;
  if (mmioRead32(mmioBase + (0x04 as usize)) != VIRTIO_MMIO_VERSION_V2) return 0;
  if (mmioRead32(mmioBase + (0x08 as usize)) != VIRTIO_GPU_MMIO_DEVICE_ID) return 0;
  return 1;
}

export function virtioGpuInit(
  notifyAddr: usize,
  descPtr: usize,
  availPtr: usize,
  usedPtr: usize,
  queueSize: i32,
  width: i32,
  height: i32
): usize {
  if (descPtr == 0 || availPtr == 0 || usedPtr == 0 || queueSize <= 0) {
    return 0;
  }

  let ringPtr: usize = stdAlloc(sizeof(VirtqRing));
  virtqInit(ringPtr, descPtr, availPtr, usedPtr, queueSize);

  let reqBuf: usize = stdAlloc(4096);
  let respBuf: usize = stdAlloc(512);
  virtioGpuZeroBytes(reqBuf, 256);
  virtioGpuZeroBytes(respBuf, 512);

  let gpuPtr: usize = stdAlloc(sizeof(VirtioGpuDevice));
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  g.pciSlot = -1;
  g.notifyAddr = notifyAddr;
  g.ctrlRingPtr = ringPtr;
  g.reqBuf = reqBuf;
  g.respBuf = respBuf;
  g.width = width > 0 ? width : 640;
  g.height = height > 0 ? height : 480;
  g.resourceId = 1;
  g.fbPhys = 0;
  g.ctxId = 0;
  g.ready = 1;
  g.lastUsed = 0;
  return gpuPtr;
}

// Initialize modern VirtIO-GPU PCI device (0x1AF4:0x1050) via PCI capabilities.
// `queueMem8k` must provide at least 8192 bytes (4KB-aligned) for controlq rings.
export function virtioGpuInitPci(
  pml4: usize,
  ecamBase: usize,
  queueMem8k: usize,
  width: i32,
  height: i32
): usize {
  if (queueMem8k == 0) return 0;
  let pciDev: usize = stdAlloc(sizeof(PciDev));
  if (pciFindDevice(ecamBase, VIRTIO_GPU_PCI_VENDOR, VIRTIO_GPU_PCI_DEVICE_ID, pciDev) != 1) {
    return 0;
  }
  let pd: PciDev = changetype<PciDev>(pciDev);

  let commonCfg: usize = 0;
  let notifyBase: usize = 0;
  let notifyMult: i32 = 0;

  let capPtr: i32 = pciRead8(ecamBase, pd.bus, pd.dev, pd.func, 0x34) & 0xFC;
  let guard: i32 = 0;
  while (capPtr != 0 && guard < 48) {
    let capId: i32 = pciRead8(ecamBase, pd.bus, pd.dev, pd.func, capPtr);
    if (capId == 0x09) {
      let cfgType: i32 = pciRead8(ecamBase, pd.bus, pd.dev, pd.func, capPtr + 3);
      let barIdx: i32 = pciRead8(ecamBase, pd.bus, pd.dev, pd.func, capPtr + 4);
      let barOff: i32 = pciRead32(ecamBase, pd.bus, pd.dev, pd.func, capPtr + 8);
      if (cfgType == VIRTIO_PCI_CAP_COMMON_CFG && commonCfg == 0) {
        let barBase: usize = pciEnableAndMapBar(pml4, pciDev, barIdx, 0);
        if (barBase != 0) commonCfg = barBase + (barOff as usize);
      } else if (cfgType == VIRTIO_PCI_CAP_NOTIFY_CFG && notifyBase == 0) {
        let barBaseN: usize = pciEnableAndMapBar(pml4, pciDev, barIdx, 0);
        if (barBaseN != 0) {
          notifyBase = barBaseN + (barOff as usize);
          notifyMult = pciRead32(ecamBase, pd.bus, pd.dev, pd.func, capPtr + 16);
        }
      }
    }
    capPtr = pciRead8(ecamBase, pd.bus, pd.dev, pd.func, capPtr + 1) & 0xFC;
    guard += 1;
  }
  if (commonCfg == 0 || notifyBase == 0) return 0;

  // Reset -> ACKNOWLEDGE | DRIVER -> negotiate VIRTIO_F_VERSION_1 -> FEATURES_OK
  mmioWrite8(commonCfg + (0x14 as usize), 0);
  let st: i32 = VIRTIO_STATUS_ACKNOWLEDGE | VIRTIO_STATUS_DRIVER;
  mmioWrite8(commonCfg + (0x14 as usize), st);

  mmioWrite32(commonCfg + (0x08 as usize), 0);
  mmioWrite32(commonCfg + (0x0C as usize), 0);
  mmioWrite32(commonCfg + (0x08 as usize), 1);
  mmioWrite32(commonCfg + (0x0C as usize), 1);

  st = st | VIRTIO_STATUS_FEATURES_OK;
  mmioWrite8(commonCfg + (0x14 as usize), st);
  if ((mmioRead8(commonCfg + (0x14 as usize)) & VIRTIO_STATUS_FEATURES_OK) == 0) {
    mmioWrite8(commonCfg + (0x14 as usize), VIRTIO_STATUS_FAILED);
    return 0;
  }

  // Configure Queue 0 (controlq)
  mmioWrite16(commonCfg + (0x16 as usize), 0);
  let qMax: i32 = mmioRead16(commonCfg + (0x18 as usize));
  if (qMax < 4) {
    mmioWrite8(commonCfg + (0x14 as usize), VIRTIO_STATUS_FAILED);
    return 0;
  }
  let qsz: i32 = qMax <= 64 ? qMax : 64;
  mmioWrite16(commonCfg + (0x18 as usize), qsz);

  virtioGpuZeroBytes(queueMem8k, 8192);
  let descPtr: usize = queueMem8k;
  let availPtr: usize = queueMem8k + (1024 as usize);
  let usedPtr: usize = queueMem8k + (4096 as usize);

  mmioWrite64(commonCfg + (0x20 as usize), descPtr as i64);
  mmioWrite64(commonCfg + (0x28 as usize), availPtr as i64);
  mmioWrite64(commonCfg + (0x30 as usize), usedPtr as i64);

  let qNotifyOff: i32 = mmioRead16(commonCfg + (0x1E as usize));
  let notifyAddr: usize = notifyBase + ((qNotifyOff * notifyMult) as usize);

  mmioWrite16(commonCfg + (0x1C as usize), 1);
  st = st | VIRTIO_STATUS_DRIVER_OK;
  mmioWrite8(commonCfg + (0x14 as usize), st);

  let gpuPtr: usize = virtioGpuInit(notifyAddr, descPtr, availPtr, usedPtr, qsz, width, height);
  if (gpuPtr != 0) {
    let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
    g.pciSlot = pd.dev;
  }
  return gpuPtr;
}

// Initialize VirtIO-GPU MMIO v2 device (device_id == 16).
// `queueMem8k` must provide at least 8192 bytes (4KB-aligned) for controlq rings.
export function virtioGpuInitMmio(
  mmioBase: usize,
  queueMem8k: usize,
  width: i32,
  height: i32
): usize {
  if (virtioGpuProbeMmio(mmioBase) != 1 || queueMem8k == 0) return 0;

  mmioWrite32(mmioBase + (0x70 as usize), 0);
  let st: i32 = VIRTIO_STATUS_ACKNOWLEDGE | VIRTIO_STATUS_DRIVER;
  mmioWrite32(mmioBase + (0x70 as usize), st);

  mmioWrite32(mmioBase + (0x24 as usize), 0);
  mmioWrite32(mmioBase + (0x20 as usize), 0);
  mmioWrite32(mmioBase + (0x24 as usize), 1);
  mmioWrite32(mmioBase + (0x20 as usize), 1);

  st = st | VIRTIO_STATUS_FEATURES_OK;
  mmioWrite32(mmioBase + (0x70 as usize), st);
  if ((mmioRead32(mmioBase + (0x70 as usize)) & VIRTIO_STATUS_FEATURES_OK) == 0) {
    mmioWrite32(mmioBase + (0x70 as usize), VIRTIO_STATUS_FAILED);
    return 0;
  }

  mmioWrite32(mmioBase + (0x30 as usize), 0);
  let qMax: i32 = mmioRead32(mmioBase + (0x34 as usize));
  if (qMax < 4) {
    mmioWrite32(mmioBase + (0x70 as usize), VIRTIO_STATUS_FAILED);
    return 0;
  }
  let qsz: i32 = qMax <= 64 ? qMax : 64;
  mmioWrite32(mmioBase + (0x38 as usize), qsz);

  virtioGpuZeroBytes(queueMem8k, 8192);
  let descPtr: usize = queueMem8k;
  let availPtr: usize = queueMem8k + (1024 as usize);
  let usedPtr: usize = queueMem8k + (4096 as usize);

  mmioWrite32(mmioBase + (0x80 as usize), ((descPtr as i64) & (0xFFFFFFFF as i64)) as i32);
  mmioWrite32(mmioBase + (0x84 as usize), (((descPtr as i64) >> 32) & (0xFFFFFFFF as i64)) as i32);
  mmioWrite32(mmioBase + (0x90 as usize), ((availPtr as i64) & (0xFFFFFFFF as i64)) as i32);
  mmioWrite32(mmioBase + (0x94 as usize), (((availPtr as i64) >> 32) & (0xFFFFFFFF as i64)) as i32);
  mmioWrite32(mmioBase + (0xA0 as usize), ((usedPtr as i64) & (0xFFFFFFFF as i64)) as i32);
  mmioWrite32(mmioBase + (0xA4 as usize), (((usedPtr as i64) >> 32) & (0xFFFFFFFF as i64)) as i32);
  mmioWrite32(mmioBase + (0x44 as usize), 1);

  st = st | VIRTIO_STATUS_DRIVER_OK;
  mmioWrite32(mmioBase + (0x70 as usize), st);

  return virtioGpuInit(mmioBase + (0x50 as usize), descPtr, availPtr, usedPtr, qsz, width, height);
}

export function virtioGpuWriteCtrlHdr(
  buf: usize,
  cmdType: i32,
  flags: i32,
  fenceId: i64,
  ctxId: i32
): void {
  if (buf == 0) return;
  volatileStore<i32>(buf + (0 as usize), cmdType);
  volatileStore<i32>(buf + (4 as usize), flags);
  volatileStore<i64>(buf + (8 as usize), fenceId);
  volatileStore<i32>(buf + (16 as usize), ctxId);
  volatileStore<i32>(buf + (20 as usize), 0);
}

export function virtioGpuSendCmd(gpuPtr: usize, reqLen: i32, respLen: i32): i32 {
  if (gpuPtr == 0 || reqLen <= 0 || respLen <= 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  if (g.ctrlRingPtr == 0 || g.reqBuf == 0 || g.respBuf == 0) return -1;

  virtioGpuZeroBytes(g.respBuf, respLen);
  ioBarrier();

  virtioGpuPushChain2(
    g.ctrlRingPtr,
    g.reqBuf as i64,
    reqLen,
    0,
    g.respBuf as i64,
    respLen,
    2
  );

  if (g.notifyAddr != 0) {
    virtqNotify(g.notifyAddr, 0);
  }
  return virtioGpuPollUsed(gpuPtr);
}

function virtioGpuExpectOk(resp: i32): i32 {
  if (resp == VIRTIO_GPU_RESP_OK_NODATA) return 0;
  return resp < 0 ? resp : -3;
}

export function virtioGpuGetDisplayInfo(
  gpuPtr: usize,
  outWidthPtr: usize,
  outHeightPtr: usize
): i32 {
  if (gpuPtr == 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_GET_DISPLAY_INFO, 0, 0 as i64, 0);
  let resp: i32 = virtioGpuSendCmd(gpuPtr, 24, 408);
  if (resp != VIRTIO_GPU_RESP_OK_DISPLAY_INFO) {
    return resp < 0 ? resp : -3;
  }
  let w: i32 = volatileLoad<i32>(g.respBuf + (32 as usize));
  let h: i32 = volatileLoad<i32>(g.respBuf + (36 as usize));
  if (outWidthPtr != 0) store<i32>(outWidthPtr, w);
  if (outHeightPtr != 0) store<i32>(outHeightPtr, h);
  return 0;
}

export function virtioGpuCreateResource2d(
  gpuPtr: usize,
  resId: i32,
  format: i32,
  width: i32,
  height: i32
): i32 {
  if (gpuPtr == 0 || resId <= 0 || width <= 0 || height <= 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  g.resourceId = resId;
  g.width = width;
  g.height = height;

  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_RESOURCE_CREATE_2D, 0, 0 as i64, 0);
  volatileStore<i32>(g.reqBuf + (24 as usize), resId);
  volatileStore<i32>(g.reqBuf + (28 as usize), format);
  volatileStore<i32>(g.reqBuf + (32 as usize), width);
  volatileStore<i32>(g.reqBuf + (36 as usize), height);

  return virtioGpuExpectOk(virtioGpuSendCmd(gpuPtr, 40, 24));
}

export function virtioGpuAttachBacking(
  gpuPtr: usize,
  resId: i32,
  fbPhys: i64,
  byteSize: i32
): i32 {
  if (gpuPtr == 0 || resId <= 0 || fbPhys == (0 as i64) || byteSize <= 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  g.resourceId = resId;
  g.fbPhys = fbPhys as usize;

  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_RESOURCE_ATTACH_BACKING, 0, 0 as i64, 0);
  volatileStore<i32>(g.reqBuf + (24 as usize), resId);
  volatileStore<i32>(g.reqBuf + (28 as usize), 1);
  volatileStore<i64>(g.reqBuf + (32 as usize), fbPhys);
  volatileStore<i32>(g.reqBuf + (40 as usize), byteSize);
  volatileStore<i32>(g.reqBuf + (44 as usize), 0);

  return virtioGpuExpectOk(virtioGpuSendCmd(gpuPtr, 48, 24));
}

export function virtioGpuSetScanout(
  gpuPtr: usize,
  scanoutId: i32,
  resId: i32,
  width: i32,
  height: i32
): i32 {
  if (gpuPtr == 0 || scanoutId < 0 || width <= 0 || height <= 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);

  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_SET_SCANOUT, 0, 0 as i64, 0);
  volatileStore<i32>(g.reqBuf + (24 as usize), 0);
  volatileStore<i32>(g.reqBuf + (28 as usize), 0);
  volatileStore<i32>(g.reqBuf + (32 as usize), width);
  volatileStore<i32>(g.reqBuf + (36 as usize), height);
  volatileStore<i32>(g.reqBuf + (40 as usize), scanoutId);
  volatileStore<i32>(g.reqBuf + (44 as usize), resId);

  return virtioGpuExpectOk(virtioGpuSendCmd(gpuPtr, 48, 24));
}

export function virtioGpuPresent(gpuPtr: usize, width: i32, height: i32): i32 {
  if (gpuPtr == 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  let w: i32 = width > 0 ? width : g.width;
  let h: i32 = height > 0 ? height : g.height;
  let resId: i32 = g.resourceId > 0 ? g.resourceId : 1;

  // 1. TRANSFER_TO_HOST_2D (56 bytes)
  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_TRANSFER_TO_HOST_2D, 0, 0 as i64, 0);
  volatileStore<i32>(g.reqBuf + (24 as usize), 0);
  volatileStore<i32>(g.reqBuf + (28 as usize), 0);
  volatileStore<i32>(g.reqBuf + (32 as usize), w);
  volatileStore<i32>(g.reqBuf + (36 as usize), h);
  volatileStore<i64>(g.reqBuf + (40 as usize), 0 as i64);
  volatileStore<i32>(g.reqBuf + (48 as usize), resId);
  volatileStore<i32>(g.reqBuf + (52 as usize), 0);

  let r1: i32 = virtioGpuExpectOk(virtioGpuSendCmd(gpuPtr, 56, 24));
  if (r1 != 0) return r1;

  // 2. RESOURCE_FLUSH (48 bytes)
  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_RESOURCE_FLUSH, 0, 0 as i64, 0);
  volatileStore<i32>(g.reqBuf + (24 as usize), 0);
  volatileStore<i32>(g.reqBuf + (28 as usize), 0);
  volatileStore<i32>(g.reqBuf + (32 as usize), w);
  volatileStore<i32>(g.reqBuf + (36 as usize), h);
  volatileStore<i32>(g.reqBuf + (40 as usize), resId);
  volatileStore<i32>(g.reqBuf + (44 as usize), 0);

  return virtioGpuExpectOk(virtioGpuSendCmd(gpuPtr, 48, 24));
}

export function virtioGpuCreate3dContext(gpuPtr: usize, ctxId: i32, capsetId: i32): i32 {
  if (gpuPtr == 0 || ctxId <= 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  g.ctxId = ctxId;

  virtioGpuZeroBytes(g.reqBuf, 96);
  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_CTX_CREATE, 0, 0 as i64, ctxId);
  volatileStore<i32>(g.reqBuf + (24 as usize), 0);
  volatileStore<i32>(g.reqBuf + (28 as usize), capsetId);

  return virtioGpuExpectOk(virtioGpuSendCmd(gpuPtr, 96, 24));
}

export function virtioGpuSubmit3d(
  gpuPtr: usize,
  ctxId: i32,
  cmdPtr: usize,
  cmdBytes: i32
): i32 {
  if (gpuPtr == 0 || ctxId <= 0 || cmdPtr == 0 || cmdBytes <= 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  if (g.ctrlRingPtr == 0 || g.reqBuf == 0 || g.respBuf == 0) return -1;

  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_SUBMIT_3D, 0, 0 as i64, ctxId);
  volatileStore<i32>(g.reqBuf + (24 as usize), cmdBytes);
  volatileStore<i32>(g.reqBuf + (28 as usize), 0);

  virtioGpuZeroBytes(g.respBuf, 24);
  ioBarrier();

  virtqPushChain3(
    g.ctrlRingPtr,
    g.reqBuf as i64,
    32,
    1,
    cmdPtr as i64,
    cmdBytes,
    1,
    g.respBuf as i64,
    24,
    2
  );

  if (g.notifyAddr != 0) {
    virtqNotify(g.notifyAddr, 0);
  }
  return virtioGpuExpectOk(virtioGpuPollUsed(gpuPtr));
}

export function virtioGpuGetCapsetInfo(
  gpuPtr: usize,
  capsetIndex: i32,
  outCapsetIdPtr: usize,
  outMaxVersionPtr: usize,
  outMaxSizePtr: usize
): i32 {
  if (gpuPtr == 0 || capsetIndex < 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_GET_CAPSET_INFO, 0, 0 as i64, 0);
  volatileStore<i32>(g.reqBuf + (24 as usize), capsetIndex);
  volatileStore<i32>(g.reqBuf + (28 as usize), 0);

  let resp: i32 = virtioGpuSendCmd(gpuPtr, 32, 40);
  if (resp != VIRTIO_GPU_RESP_OK_CAPSET_INFO) {
    if (resp < 0) return resp;
    return resp > 0 ? -resp : -3;
  }

  let capsetId: i32 = volatileLoad<i32>(g.respBuf + (24 as usize));
  let maxVersion: i32 = volatileLoad<i32>(g.respBuf + (28 as usize));
  let maxSize: i32 = volatileLoad<i32>(g.respBuf + (32 as usize));
  if (outCapsetIdPtr != 0) store<i32>(outCapsetIdPtr, capsetId);
  if (outMaxVersionPtr != 0) store<i32>(outMaxVersionPtr, maxVersion);
  if (outMaxSizePtr != 0) store<i32>(outMaxSizePtr, maxSize);
  return 0;
}

export function virtioGpuCtxAttachResource(gpuPtr: usize, ctxId: i32, resId: i32): i32 {
  if (gpuPtr == 0 || ctxId <= 0 || resId <= 0) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_CTX_ATTACH_RESOURCE, 0, 0 as i64, ctxId);
  volatileStore<i32>(g.reqBuf + (24 as usize), resId);
  volatileStore<i32>(g.reqBuf + (28 as usize), 0);
  return virtioGpuExpectOk(virtioGpuSendCmd(gpuPtr, 32, 24));
}

export function virtioGpuCreateBlob(
  gpuPtr: usize,
  resId: i32,
  ctxId: i32,
  blobMem: i32,
  blobFlags: i32,
  blobId: i64,
  sizeBytes: i64,
  memPhys: i64,
  memLen: i32
): i32 {
  if (gpuPtr == 0 || resId <= 0 || sizeBytes <= (0 as i64)) return -1;
  let g: VirtioGpuDevice = changetype<VirtioGpuDevice>(gpuPtr);
  let nrEntries: i32 = (memPhys != (0 as i64) && memLen > 0) ? 1 : 0;
  let reqLen: i32 = nrEntries != 0 ? 72 : 56;
  virtioGpuZeroBytes(g.reqBuf, reqLen);
  virtioGpuWriteCtrlHdr(g.reqBuf, VIRTIO_GPU_CMD_RESOURCE_CREATE_BLOB, 0, 0 as i64, ctxId);
  volatileStore<i32>(g.reqBuf + (24 as usize), resId);
  volatileStore<i32>(g.reqBuf + (28 as usize), blobMem);
  volatileStore<i32>(g.reqBuf + (32 as usize), blobFlags);
  volatileStore<i32>(g.reqBuf + (36 as usize), nrEntries);
  volatileStore<i64>(g.reqBuf + (40 as usize), blobId);
  volatileStore<i64>(g.reqBuf + (48 as usize), sizeBytes);
  if (nrEntries != 0) {
    volatileStore<i64>(g.reqBuf + (56 as usize), memPhys);
    volatileStore<i32>(g.reqBuf + (64 as usize), memLen);
    volatileStore<i32>(g.reqBuf + (68 as usize), 0);
  }
  return virtioGpuExpectOk(virtioGpuSendCmd(gpuPtr, reqLen, 24));
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// VirtIO-GPU Venus (capset_id = 4) Wire Command-Stream Encoder on top of VirtIO-GPU 3D.

import { stdAlloc } from "../../alloc/arena";
import { virtioGpuSubmit3d } from "./virtio_gpu";

// Mesa Venus protocol VkCommandTypeEXT ordinals
export const VN_CMD_CREATE_INSTANCE: i32 = 0;
export const VN_CMD_DESTROY_INSTANCE: i32 = 1;
export const VN_CMD_ENUMERATE_PHYSICAL_DEVICES: i32 = 2;
export const VN_CMD_CREATE_DEVICE: i32 = 10;
export const VN_CMD_DESTROY_DEVICE: i32 = 11;
export const VN_CMD_QUEUE_SUBMIT: i32 = 14;
export const VN_CMD_CREATE_BUFFER: i32 = 34;
export const VN_CMD_DESTROY_BUFFER: i32 = 35;
export const VN_CMD_CMD_DRAW: i32 = 104;
export const VN_CMD_SET_REPLY_COMMAND_STREAM: i32 = 224;
export const VN_CMD_SEEK_REPLY_COMMAND_STREAM: i32 = 225;
export const VN_CMD_EXECUTE_COMMAND_STREAMS: i32 = 226;
export const VN_CMD_RING_CREATE: i32 = 227;
export const VN_CMD_RING_DESTROY: i32 = 228;
export const VN_CMD_RING_NOTIFY: i32 = 229;

export struct VirtioGpuVenusEncoder {
  buf: usize;
  len: i32;
  cap: i32;
  cmdCount: i32;
}

function vnEnsureCap(enc: VirtioGpuVenusEncoder, extra: i32): i32 {
  if (extra <= 0) return 1;
  let needed: i32 = enc.len + extra;
  if (needed <= enc.cap && enc.buf != 0) return 1;
  let newCap: i32 = enc.cap > 0 ? enc.cap : 256;
  while (newCap < needed) {
    newCap = newCap * 2;
  }
  let newBuf: usize = stdAlloc(newCap);
  if (newBuf == 0) return 0;
  for (let i: i32 = 0; i < enc.len; i++) {
    store<u8>(newBuf + (i as usize), load<u8>(enc.buf + (i as usize)));
  }
  enc.buf = newBuf;
  enc.cap = newCap;
  return 1;
}

export function vnEncoderCreate(capBytes: i32): usize {
  let cap: i32 = capBytes > 0 ? ((capBytes + 3) & ~3) : 1024;
  let buf: usize = stdAlloc(cap);
  if (buf == 0) return 0;
  let encPtr: usize = stdAlloc(sizeof(VirtioGpuVenusEncoder));
  if (encPtr == 0) return 0;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.buf = buf;
  enc.len = 0;
  enc.cap = cap;
  enc.cmdCount = 0;
  return encPtr;
}

export function vnEncoderReset(encPtr: usize): void {
  if (encPtr == 0) return;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.len = 0;
  enc.cmdCount = 0;
}

export function vnEncoderBytes(encPtr: usize): i32 {
  if (encPtr == 0) return 0;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  return enc.len;
}

export function vnEncoderData(encPtr: usize): usize {
  if (encPtr == 0) return 0;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  return enc.buf;
}

export function vnEncoderCmdCount(encPtr: usize): i32 {
  if (encPtr == 0) return 0;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  return enc.cmdCount;
}

export function vnWriteU32(encPtr: usize, v: i32): void {
  if (encPtr == 0) return;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  if (vnEnsureCap(enc, 4) == 0) return;
  store<i32>(enc.buf + (enc.len as usize), v);
  enc.len = enc.len + 4;
}

export function vnWriteU64(encPtr: usize, v: i64): void {
  if (encPtr == 0) return;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  if (vnEnsureCap(enc, 8) == 0) return;
  store<i64>(enc.buf + (enc.len as usize), v);
  enc.len = enc.len + 8;
}

export function vnWriteString(encPtr: usize, sPtr: usize, sLen: i32): void {
  if (encPtr == 0) return;
  let n: i32 = (sPtr != 0 && sLen > 0) ? sLen : 0;
  let padded: i32 = (n + 3) & ~3;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  if (vnEnsureCap(enc, 4 + padded) == 0) return;
  store<i32>(enc.buf + (enc.len as usize), n);
  enc.len = enc.len + 4;
  for (let i: i32 = 0; i < n; i++) {
    store<u8>(enc.buf + ((enc.len + i) as usize), load<u8>(sPtr + (i as usize)));
  }
  for (let j: i32 = n; j < padded; j++) {
    store<u8>(enc.buf + ((enc.len + j) as usize), 0 as u8);
  }
  enc.len = enc.len + padded;
}

export function vnEncodeSetReplyCommandStream(
  encPtr: usize,
  resId: i32,
  offset: i64,
  size: i64
): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_SET_REPLY_COMMAND_STREAM);
  vnWriteU32(encPtr, 0);
  vnWriteU32(encPtr, resId);
  vnWriteU64(encPtr, offset);
  vnWriteU64(encPtr, size);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export function vnEncodeCreateInstance(
  encPtr: usize,
  instanceId: i64,
  appNamePtr: usize,
  appNameLen: i32,
  apiVersion: i32
): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_CREATE_INSTANCE);
  vnWriteU32(encPtr, 0);
  vnWriteU64(encPtr, instanceId);
  vnWriteU32(encPtr, apiVersion);
  vnWriteString(encPtr, appNamePtr, appNameLen);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export function vnEncodeEnumeratePhysicalDevices(encPtr: usize, instanceId: i64): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_ENUMERATE_PHYSICAL_DEVICES);
  vnWriteU32(encPtr, 0);
  vnWriteU64(encPtr, instanceId);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export function vnEncodeRingCreate(
  encPtr: usize,
  ringId: i64,
  resId: i32,
  ringSize: i64
): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_RING_CREATE);
  vnWriteU32(encPtr, 0);
  vnWriteU64(encPtr, ringId);
  vnWriteU32(encPtr, resId);
  vnWriteU64(encPtr, ringSize);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export function vnEncodeRingNotify(encPtr: usize, ringId: i64): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_RING_NOTIFY);
  vnWriteU32(encPtr, 0);
  vnWriteU64(encPtr, ringId);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export function vnEncodeCreateDevice(
  encPtr: usize,
  physDevId: i64,
  deviceId: i64,
  queueFamilyIndex: i32
): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_CREATE_DEVICE);
  vnWriteU32(encPtr, 0);
  vnWriteU64(encPtr, physDevId);
  vnWriteU64(encPtr, deviceId);
  vnWriteU32(encPtr, queueFamilyIndex);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export function vnEncodeCreateBuffer(
  encPtr: usize,
  deviceId: i64,
  bufferId: i64,
  sizeBytes: i64,
  usage: i32
): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_CREATE_BUFFER);
  vnWriteU32(encPtr, 0);
  vnWriteU64(encPtr, deviceId);
  vnWriteU64(encPtr, bufferId);
  vnWriteU64(encPtr, sizeBytes);
  vnWriteU32(encPtr, usage);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export function vnEncodeCmdDraw(
  encPtr: usize,
  cmdBufId: i64,
  vertexCount: i32,
  instanceCount: i32,
  firstVertex: i32,
  firstInstance: i32
): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_CMD_DRAW);
  vnWriteU32(encPtr, 0);
  vnWriteU64(encPtr, cmdBufId);
  vnWriteU32(encPtr, vertexCount);
  vnWriteU32(encPtr, instanceCount);
  vnWriteU32(encPtr, firstVertex);
  vnWriteU32(encPtr, firstInstance);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export function vnEncodeQueueSubmit(
  encPtr: usize,
  queueId: i64,
  cmdBufId: i64,
  fenceId: i64
): void {
  if (encPtr == 0) return;
  vnWriteU32(encPtr, VN_CMD_QUEUE_SUBMIT);
  vnWriteU32(encPtr, 0);
  vnWriteU64(encPtr, queueId);
  vnWriteU64(encPtr, cmdBufId);
  vnWriteU64(encPtr, fenceId);
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  enc.cmdCount = enc.cmdCount + 1;
}

export struct VirtioGpuVenusDecoder {
  buf: usize;
  len: i32;
  pos: i32;
}

export function vnDecoderInit(bufPtr: usize, byteLen: i32): usize {
  if (bufPtr == 0 || byteLen < 0) return 0;
  let decPtr: usize = stdAlloc(sizeof(VirtioGpuVenusDecoder));
  if (decPtr == 0) return 0;
  let dec: VirtioGpuVenusDecoder = changetype<VirtioGpuVenusDecoder>(decPtr);
  dec.buf = bufPtr;
  dec.len = byteLen;
  dec.pos = 0;
  return decPtr;
}

export function vnDecoderRemaining(decPtr: usize): i32 {
  if (decPtr == 0) return 0;
  let dec: VirtioGpuVenusDecoder = changetype<VirtioGpuVenusDecoder>(decPtr);
  let rem: i32 = dec.len - dec.pos;
  return rem > 0 ? rem : 0;
}

export function vnReadU32(decPtr: usize): i32 {
  if (decPtr == 0) return 0;
  let dec: VirtioGpuVenusDecoder = changetype<VirtioGpuVenusDecoder>(decPtr);
  if (dec.buf == 0 || (dec.len - dec.pos) < 4) return 0;
  let v: i32 = load<i32>(dec.buf + (dec.pos as usize));
  dec.pos = dec.pos + 4;
  return v;
}

export function vnReadU64(decPtr: usize): i64 {
  if (decPtr == 0) return 0 as i64;
  let dec: VirtioGpuVenusDecoder = changetype<VirtioGpuVenusDecoder>(decPtr);
  if (dec.buf == 0 || (dec.len - dec.pos) < 8) return 0 as i64;
  let v: i64 = load<i64>(dec.buf + (dec.pos as usize));
  dec.pos = dec.pos + 8;
  return v;
}

export function vnDecodeReplyHeader(
  decPtr: usize,
  outCmdTypePtr: usize,
  outResultPtr: usize
): i32 {
  if (decPtr == 0) return -1;
  let dec: VirtioGpuVenusDecoder = changetype<VirtioGpuVenusDecoder>(decPtr);
  if (dec.buf == 0 || (dec.len - dec.pos) < 8) return -1;
  let cmdType: i32 = vnReadU32(decPtr);
  let res: i32 = vnReadU32(decPtr);
  if (outCmdTypePtr != 0) {
    store<i32>(outCmdTypePtr, cmdType);
  }
  if (outResultPtr != 0) {
    store<i32>(outResultPtr, res);
  }
  return 0;
}

export function vnSubmitEncoder(gpuPtr: usize, ctxId: i32, encPtr: usize): i32 {
  if (gpuPtr == 0 || ctxId <= 0 || encPtr == 0) return -1;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  if (enc.buf == 0 || enc.len <= 0) return -1;
  return virtioGpuSubmit3d(gpuPtr, ctxId, enc.buf, enc.len);
}

export struct VirtioGpuVenusRing {
  ringId: i64;
  resId: i32;
  shmPtr: usize;
  bufOffset: i32;
  bufSize: i32;
  headOffset: i32;
  tailOffset: i32;
  statusOffset: i32;
  extraOffset: i32;
  curTail: i32;
}

export function vnRingInit(shmPtr: usize, shmBytes: i32, ringId: i64, resId: i32): usize {
  if (shmPtr == 0 || shmBytes < 128 || resId <= 0) return 0;
  let ringPtr: usize = stdAlloc(sizeof(VirtioGpuVenusRing));
  if (ringPtr == 0) return 0;
  let r: VirtioGpuVenusRing = changetype<VirtioGpuVenusRing>(ringPtr);
  r.ringId = ringId;
  r.resId = resId;
  r.shmPtr = shmPtr;
  r.headOffset = 0;
  r.tailOffset = 4;
  r.statusOffset = 8;
  r.extraOffset = 12;
  r.bufOffset = 64;
  r.bufSize = (shmBytes - 64) & ~3;
  r.curTail = 0;

  for (let i: i32 = 0; i < 64; i += 4) {
    volatileStore<i32>(shmPtr + (i as usize), 0);
  }
  ioBarrier();
  return ringPtr;
}

export function vnRingHead(ringPtr: usize): i32 {
  if (ringPtr == 0) return 0;
  let r: VirtioGpuVenusRing = changetype<VirtioGpuVenusRing>(ringPtr);
  if (r.shmPtr == 0) return 0;
  ioBarrier();
  return volatileLoad<i32>(r.shmPtr + (r.headOffset as usize));
}

export function vnRingTail(ringPtr: usize): i32 {
  if (ringPtr == 0) return 0;
  let r: VirtioGpuVenusRing = changetype<VirtioGpuVenusRing>(ringPtr);
  return r.curTail;
}

export function vnRingStatus(ringPtr: usize): i32 {
  if (ringPtr == 0) return 0;
  let r: VirtioGpuVenusRing = changetype<VirtioGpuVenusRing>(ringPtr);
  if (r.shmPtr == 0) return 0;
  ioBarrier();
  return volatileLoad<i32>(r.shmPtr + (r.statusOffset as usize));
}

export function vnRingWrite(ringPtr: usize, dataPtr: usize, byteLen: i32): i32 {
  if (ringPtr == 0 || dataPtr == 0 || byteLen <= 0) return -1;
  let r: VirtioGpuVenusRing = changetype<VirtioGpuVenusRing>(ringPtr);
  if (r.shmPtr == 0 || r.bufSize <= 0 || byteLen > r.bufSize) return -1;
  let alignedLen: i32 = (byteLen + 3) & ~3;
  if (alignedLen > r.bufSize) return -1;

  for (let i: i32 = 0; i < alignedLen; i += 1) {
    let dstOff: i32 = r.bufOffset + ((r.curTail + i) % r.bufSize);
    let b: u8 = i < byteLen ? load<u8>(dataPtr + (i as usize)) : (0 as u8);
    volatileStore<u8>(r.shmPtr + (dstOff as usize), b);
  }
  r.curTail = r.curTail + alignedLen;
  ioBarrier();
  volatileStore<i32>(r.shmPtr + (r.tailOffset as usize), r.curTail);
  ioBarrier();
  return alignedLen;
}

export function vnRingSubmitAndNotify(
  gpuPtr: usize,
  ctxId: i32,
  ringPtr: usize,
  encPtr: usize
): i32 {
  if (gpuPtr == 0 || ctxId <= 0 || ringPtr == 0 || encPtr == 0) return -1;
  let enc: VirtioGpuVenusEncoder = changetype<VirtioGpuVenusEncoder>(encPtr);
  if (enc.buf == 0 || enc.len <= 0) return -1;
  if (vnRingWrite(ringPtr, enc.buf, enc.len) <= 0) return -1;

  let r: VirtioGpuVenusRing = changetype<VirtioGpuVenusRing>(ringPtr);
  let notifyEnc: usize = vnEncoderCreate(32);
  if (notifyEnc == 0) return -1;
  vnEncodeRingNotify(notifyEnc, r.ringId);
  return vnSubmitEncoder(gpuPtr, ctxId, notifyEnc);
}

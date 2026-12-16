// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-contained growable byte/text buffer for std/ modules (zero src/ coupling).
import { allocBytes } from "../alloc/allocator";
import { stdAlloc } from "../alloc/arena";

export struct StdBuf {
  data: ptr<u8>;
  len: i32;
  cap: i32;
  allocPtr: usize;
}

function bufAllocBytes(allocPtr: usize, bytes: i32): usize {
  if (allocPtr != 0) return allocBytes(allocPtr, bytes);
  return stdAlloc(bytes);
}

export fn stdBufNew(cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 16;
  let bPtr: usize = bufAllocBytes(0, sizeof(StdBuf));
  if (bPtr == 0) return 0;
  let dPtr: usize = bufAllocBytes(0, c);
  if (dPtr == 0) return 0;
  let b: StdBuf = changetype<StdBuf>(bPtr);
  b.data = dPtr as ptr<u8>;
  b.len = 0;
  b.cap = c;
  b.allocPtr = 0;
  return bPtr;
}

export fn stdBufByte(bPtr: usize, v: i32): void {
  if (bPtr == 0) return;
  let b: StdBuf = changetype<StdBuf>(bPtr);
  if (b.len + 1 > b.cap) {
    let nc: i32 = b.cap > 0 ? b.cap * 2 : 16;
    let ndPtr: usize = bufAllocBytes(b.allocPtr, nc);
    let nd: ptr<u8> = ndPtr as ptr<u8>;
    for (let i: i32 = 0; i < b.len; i += 1) nd[i] = b.data[i];
    b.data = nd;
    b.cap = nc;
  }
  b.data[b.len] = (v & 255) as u8;
  b.len += 1;
}

export fn stdBufLen(bPtr: usize): i32 {
  return bPtr != 0 ? changetype<StdBuf>(bPtr).len : 0;
}

export fn stdBufStr(bPtr: usize, s: ptr<u8>): void {
  if (bPtr == 0 || (s as usize) == 0) return;
  let i: i32 = 0;
  while (true) {
    let ch: i32 = load<u8>((s as usize) + (i as usize)) as i32;
    if (ch == 0) break;
    stdBufByte(bPtr, ch);
    i += 1;
  }
}

export fn stdBufI32(bPtr: usize, v: i32): void {
  if (bPtr == 0) return;
  if (v == 0) {
    stdBufByte(bPtr, 48);
    return;
  }
  let n: i64 = v as i64;
  if (n < 0) {
    stdBufByte(bPtr, 45);
    n = -n;
  }
  let tmp: ptr<u8> = stdAlloc(16) as ptr<u8>;
  let k: i32 = 0;
  while (n > 0) {
    store<u8>((tmp as usize) + (k as usize), (48 + ((n % 10) as i32)) as u8);
    k += 1;
    n = n / 10;
  }
  while (k > 0) {
    k -= 1;
    stdBufByte(bPtr, load<u8>((tmp as usize) + (k as usize)) as i32);
  }
}

export fn stdBufU32(bPtr: usize, v: i32): void {
  stdBufByte(bPtr, v & 255);
  stdBufByte(bPtr, (v >> 8) & 255);
  stdBufByte(bPtr, (v >> 16) & 255);
  stdBufByte(bPtr, (v >> 24) & 255);
}

export fn stdBufPatch32(bPtr: usize, offset: i32, v: i32): void {
  if (bPtr == 0) return;
  let b: StdBuf = changetype<StdBuf>(bPtr);
  if (offset < 0 || offset + 4 > b.len) return;
  b.data[offset] = (v & 255) as u8;
  b.data[offset + 1] = ((v >> 8) & 255) as u8;
  b.data[offset + 2] = ((v >> 16) & 255) as u8;
  b.data[offset + 3] = ((v >> 24) & 255) as u8;
}

export fn stdBufReset(bPtr: usize): void {
  if (bPtr != 0) changetype<StdBuf>(bPtr).len = 0;
}

export fn stdBufDataPtr(bPtr: usize): usize {
  return bPtr != 0 ? (changetype<StdBuf>(bPtr).data as usize) : 0;
}

export fn stdBufSlice(bPtr: usize, ptr: usize, len: i32): void {
  if (bPtr == 0 || ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    stdBufByte(bPtr, load<u8>(ptr + (i as usize)) as i32);
  }
}

export struct DiagEntry {
  code: i32;
  startByte: i32;
  endByte: i32;
  msgOff: i32;
  msgLen: i32;
}

export struct DiagBuf {
  count: i32;
  cap: i32;
  entriesPtr: ptr<DiagEntry>;
  textBufPtr: usize;
  allocPtr: usize;
}

export fn diagBufNew(allocPtr: usize, initCap: i32): usize {
  let c: i32 = initCap > 16 ? initCap : 16;
  let dp: usize = bufAllocBytes(allocPtr, sizeof(DiagBuf));
  let d: DiagBuf = changetype<DiagBuf>(dp);
  d.count = 0;
  d.cap = c;
  d.allocPtr = allocPtr;
  d.entriesPtr = bufAllocBytes(allocPtr, c * sizeof(DiagEntry)) as ptr<DiagEntry>;
  d.textBufPtr = stdBufNew(1024);
  return dp;
}

export fn diagBufReset(dp: usize): void {
  if (dp == 0) return;
  let d: DiagBuf = changetype<DiagBuf>(dp);
  d.count = 0;
  stdBufReset(d.textBufPtr);
}

export fn diagBufEmit(dp: usize, code: i32, startByte: i32, endByte: i32, msgPtr: usize, msgLen: i32): i32 {
  if (dp == 0) return -1;
  let d: DiagBuf = changetype<DiagBuf>(dp);
  if (d.count >= d.cap) {
    let nc: i32 = d.cap * 2;
    let ne: ptr<DiagEntry> = bufAllocBytes(d.allocPtr, nc * sizeof(DiagEntry)) as ptr<DiagEntry>;
    memory.copy(ne as usize, d.entriesPtr as usize, d.count * sizeof(DiagEntry));
    d.entriesPtr = ne;
    d.cap = nc;
  }
  let off: i32 = stdBufLen(d.textBufPtr);
  stdBufSlice(d.textBufPtr, msgPtr, msgLen);
  let idx: i32 = d.count;
  let e: DiagEntry = changetype<DiagEntry>((d.entriesPtr as usize) + ((idx * sizeof(DiagEntry)) as usize));
  e.code = code;
  e.startByte = startByte;
  e.endByte = endByte;
  e.msgOff = off;
  e.msgLen = msgLen > 0 ? msgLen : 0;
  d.count = idx + 1;
  return idx;
}

export fn diagBufCount(dp: usize): i32 {
  return dp != 0 ? changetype<DiagBuf>(dp).count : 0;
}

export fn diagBufCode(dp: usize, idx: i32): i32 {
  if (dp == 0 || idx < 0) return 0;
  let d: DiagBuf = changetype<DiagBuf>(dp);
  if (idx >= d.count) return 0;
  return changetype<DiagEntry>((d.entriesPtr as usize) + ((idx * sizeof(DiagEntry)) as usize)).code;
}

export fn diagBufStart(dp: usize, idx: i32): i32 {
  if (dp == 0 || idx < 0) return 0;
  let d: DiagBuf = changetype<DiagBuf>(dp);
  if (idx >= d.count) return 0;
  return changetype<DiagEntry>((d.entriesPtr as usize) + ((idx * sizeof(DiagEntry)) as usize)).startByte;
}

export fn diagBufEnd(dp: usize, idx: i32): i32 {
  if (dp == 0 || idx < 0) return 0;
  let d: DiagBuf = changetype<DiagBuf>(dp);
  if (idx >= d.count) return 0;
  return changetype<DiagEntry>((d.entriesPtr as usize) + ((idx * sizeof(DiagEntry)) as usize)).endByte;
}

export fn diagBufMsgPtr(dp: usize, idx: i32): usize {
  if (dp == 0 || idx < 0) return 0;
  let d: DiagBuf = changetype<DiagBuf>(dp);
  if (idx >= d.count) return 0;
  let off: i32 = changetype<DiagEntry>((d.entriesPtr as usize) + ((idx * sizeof(DiagEntry)) as usize)).msgOff;
  return stdBufDataPtr(d.textBufPtr) + (off as usize);
}

export fn diagBufMsgLen(dp: usize, idx: i32): i32 {
  if (dp == 0 || idx < 0) return 0;
  let d: DiagBuf = changetype<DiagBuf>(dp);
  if (idx >= d.count) return 0;
  return changetype<DiagEntry>((d.entriesPtr as usize) + ((idx * sizeof(DiagEntry)) as usize)).msgLen;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-contained growable byte/text buffer for std/ modules (zero src/ coupling).
import { Allocator, allocBytes } from "../alloc/allocator";
import { stdAlloc } from "../alloc/arena";

export struct StdBuf {
  data: ptr<u8>;
  len: i32;
  cap: i32;
  allocPtr: Allocator;
}

function bufAllocBytes(a: Allocator, bytes: i32): usize {
  if ((a as usize) != 0) return allocBytes(a, bytes);
  return stdAlloc(bytes);
}

export function stdBufNew(cap: i32): StdBuf {
  let c: i32 = cap if cap > 0 else 16;
  let b: StdBuf = bufAllocBytes(0 as Allocator, sizeof(StdBuf)) as StdBuf;
  if ((b as usize) == 0) return 0 as StdBuf;
  let d: ptr<u8> = bufAllocBytes(0 as Allocator, c) as ptr<u8>;
  if ((d as usize) == 0) return 0 as StdBuf;
  b.data = d;
  b.len = 0;
  b.cap = c;
  b.allocPtr = 0 as Allocator;
  return b;
}

export function stdBufByte(b: StdBuf, v: i32): void {
  if ((b as usize) == 0) return;
  if (b.len + 1 > b.cap) {
    let nc: i32 = b.cap * 2 if b.cap > 0 else 16;
    let nd: ptr<u8> = bufAllocBytes(b.allocPtr, nc) as ptr<u8>;
    for (i in 0..b.len) nd[i] = b.data[i];
    b.data = nd;
    b.cap = nc;
  }
  b.data[b.len] = (v & 255) as u8;
  b.len += 1;
}

export function stdBufLen(b: StdBuf): i32 {
  if ((b as usize) == 0) return 0;
  return b.len;
}

export function stdBufStr(b: StdBuf, s: ptr<u8>): void {
  if ((b as usize) == 0 || (s as usize) == 0) return;
  let i: i32 = 0;
  while (s[i] != 0) {
    stdBufByte(b, s[i] as i32);
    i += 1;
  }
}

export function stdBufI32(b: StdBuf, v: i32): void {
  if ((b as usize) == 0) return;
  if (v == 0) {
    stdBufByte(b, 48);
    return;
  }
  let n: i64 = v as i64;
  if (n < 0) {
    stdBufByte(b, 45);
    n = -n;
  }
  let tmp: ptr<u8> = stdAlloc(16) as ptr<u8>;
  let k: i32 = 0;
  while (n > 0) {
    tmp[k] = (48 + ((n % 10) as i32)) as u8;
    k += 1;
    n = n / 10;
  }
  while (k > 0) {
    k -= 1;
    stdBufByte(b, tmp[k] as i32);
  }
}

export function stdBufU32(b: StdBuf, v: i32): void {
  stdBufByte(b, v & 255);
  stdBufByte(b, (v >> 8) & 255);
  stdBufByte(b, (v >> 16) & 255);
  stdBufByte(b, (v >> 24) & 255);
}

export function stdBufPatch32(b: StdBuf, offset: i32, v: i32): void {
  if ((b as usize) == 0) return;
  if (offset < 0 || offset + 4 > b.len) return;
  b.data[offset] = (v & 255) as u8;
  b.data[offset + 1] = ((v >> 8) & 255) as u8;
  b.data[offset + 2] = ((v >> 16) & 255) as u8;
  b.data[offset + 3] = ((v >> 24) & 255) as u8;
}

export function stdBufReset(b: StdBuf): void {
  if ((b as usize) != 0) b.len = 0;
}

export function stdBufDataPtr(b: StdBuf): usize {
  let sb: StdBuf = b as StdBuf;
  return (sb.data as usize) if (sb as usize) != 0 else 0;
}

export function stdBufSlice(b: StdBuf, p: ptr<u8>, len: i32): void {
  if ((b as usize) == 0 || (p as usize) == 0 || len <= 0) return;
  for (i in 0..len) {
    stdBufByte(b, p[i] as i32);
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
  textBufPtr: StdBuf;
  allocPtr: Allocator;
}

function diagEntryAt(d: DiagBuf, idx: i32): DiagEntry {
  return ((d.entriesPtr as usize) + ((idx * sizeof(DiagEntry)) as usize)) as DiagEntry;
}

export function diagBufNew(a: Allocator, initCap: i32): DiagBuf {
  let c: i32 = initCap if initCap > 16 else 16;
  let d: DiagBuf = bufAllocBytes(a, sizeof(DiagBuf)) as DiagBuf;
  d.count = 0;
  d.cap = c;
  d.allocPtr = a;
  d.entriesPtr = bufAllocBytes(a, c * sizeof(DiagEntry)) as ptr<DiagEntry>;
  d.textBufPtr = stdBufNew(1024);
  return d;
}

export function diagBufReset(d: DiagBuf): void {
  if ((d as usize) == 0) return;
  d.count = 0;
  stdBufReset(d.textBufPtr);
}

export function diagBufEmit(d: DiagBuf, code: i32, startByte: i32, endByte: i32, msgPtr: usize, msgLen: i32): i32 {
  if ((d as usize) == 0) return -1;
  if (d.count >= d.cap) {
    let nc: i32 = d.cap * 2;
    let ne: ptr<DiagEntry> = bufAllocBytes(d.allocPtr, nc * sizeof(DiagEntry)) as ptr<DiagEntry>;
    memory.copy(ne as usize, d.entriesPtr as usize, d.count * sizeof(DiagEntry));
    d.entriesPtr = ne;
    d.cap = nc;
  }
  let off: i32 = stdBufLen(d.textBufPtr);
  stdBufSlice(d.textBufPtr, msgPtr as ptr<u8>, msgLen);
  let idx: i32 = d.count;
  let e: DiagEntry = diagEntryAt(d, idx);
  e.code = code;
  e.startByte = startByte;
  e.endByte = endByte;
  e.msgOff = off;
  e.msgLen = msgLen if msgLen > 0 else 0;
  d.count = idx + 1;
  return idx;
}

export function diagBufCount(d: DiagBuf): i32 {
  if ((d as usize) == 0) return 0;
  return d.count;
}

export function diagBufCode(d: DiagBuf, idx: i32): i32 {
  if ((d as usize) == 0 || idx < 0 || idx >= d.count) return 0;
  return diagEntryAt(d, idx).code;
}

export function diagBufStart(d: DiagBuf, idx: i32): i32 {
  if ((d as usize) == 0 || idx < 0 || idx >= d.count) return 0;
  return diagEntryAt(d, idx).startByte;
}

export function diagBufEnd(d: DiagBuf, idx: i32): i32 {
  if ((d as usize) == 0 || idx < 0 || idx >= d.count) return 0;
  return diagEntryAt(d, idx).endByte;
}

export function diagBufMsgPtr(d: DiagBuf, idx: i32): usize {
  if ((d as usize) == 0 || idx < 0 || idx >= d.count) return 0;
  let off: i32 = diagEntryAt(d, idx).msgOff;
  return stdBufDataPtr(d.textBufPtr) + (off as usize);
}

export function diagBufMsgLen(d: DiagBuf, idx: i32): i32 {
  if ((d as usize) == 0 || idx < 0 || idx >= d.count) return 0;
  return diagEntryAt(d, idx).msgLen;
}

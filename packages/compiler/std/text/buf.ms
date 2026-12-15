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

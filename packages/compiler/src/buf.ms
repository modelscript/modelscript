// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared growable byte/text buffer for Tier-1 backends and DSL emitters.
import { alloc } from "../stage0/arena";
import { allocBytes } from "../std/alloc/allocator";

export struct Buf {
  data: ptr<u8>;
  len: i32;
  cap: i32;
  allocPtr: usize;
}

function bufAllocBytes(allocPtr: usize, bytes: i32): usize {
  if (allocPtr != 0) return allocBytes(allocPtr, bytes);
  return alloc(bytes);
}

export fn bufNewWithAlloc(allocPtr: usize, cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 16;
  let bPtr: usize = bufAllocBytes(allocPtr, sizeof(Buf));
  if (bPtr == 0) return 0;
  let dPtr: usize = bufAllocBytes(allocPtr, c);
  if (dPtr == 0) return 0;
  let b: Buf = changetype<Buf>(bPtr);
  b.data = dPtr as ptr<u8>;
  b.len = 0;
  b.cap = c;
  b.allocPtr = allocPtr;
  return bPtr;
}

export fn bufNew(cap: i32): usize {
  return bufNewWithAlloc(0, cap);
}

export fn bufByte(bPtr: usize, v: i32): void {
  if (bPtr == 0) return;
  let b: Buf = changetype<Buf>(bPtr);
  if (b.len + 1 > b.cap) {
    let nc: i32 = b.cap > 0 ? b.cap * 2 : 16;
    let ndPtr: usize = bufAllocBytes(b.allocPtr, nc);
    if (ndPtr == 0) return;
    let nd: ptr<u8> = ndPtr as ptr<u8>;
    for (let i: i32 = 0; i < b.len; i++) {
      nd[i] = b.data[i];
    }
    b.data = nd;
    b.cap = nc;
  }
  b.data[b.len] = v as u8;
  b.len += 1;
}

export fn bufBytes(bPtr: usize, ptr: ptr<u8>, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    bufByte(bPtr, ptr[i] as i32);
  }
}

export fn bufStr(bPtr: usize, s: ptr<u8>): void {
  let i: i32 = 0;
  while (s[i] != 0) {
    let ch: i32 = s[i] as i32;
    if (ch == 92 && s[i + 1] != 0) {
      let nxt: i32 = s[i + 1] as i32;
      if (nxt == 110) { bufByte(bPtr, 10); i += 2; continue; }
      if (nxt == 34) { bufByte(bPtr, 34); i += 2; continue; }
    }
    bufByte(bPtr, ch);
    i += 1;
  }
}

export fn bufI32(bPtr: usize, v: i32): void {
  if (v == 0) {
    bufByte(bPtr, 48);
    return;
  }
  if (v < 0) {
    bufByte(bPtr, 45);
    if (v == -2147483648) {
      bufStr(bPtr, "2147483648");
      return;
    }
    v = -v;
  }
  let tmpPtr: usize = bufAllocBytes(changetype<Buf>(bPtr).allocPtr, 16);
  if (tmpPtr == 0) return;
  let tmp: ptr<u8> = tmpPtr as ptr<u8>;
  let n: i32 = 0;
  while (v > 0) {
    tmp[n] = (48 + (v % 10)) as u8;
    v = v / 10;
    n += 1;
  }
  while (n > 0) {
    n -= 1;
    bufByte(bPtr, tmp[n] as i32);
  }
}

export fn bufLen(bPtr: usize): i32 {
  return changetype<Buf>(bPtr).len;
}

export fn bufU16(bPtr: usize, v: i32): void {
  bufByte(bPtr, v & 255);
  bufByte(bPtr, (v >> 8) & 255);
}

export fn bufU32(bPtr: usize, v: i32): void {
  bufByte(bPtr, v & 255);
  bufByte(bPtr, (v >> 8) & 255);
  bufByte(bPtr, (v >> 16) & 255);
  bufByte(bPtr, (v >> 24) & 255);
}

export fn bufU64(bPtr: usize, lo: i32, hi: i32): void {
  bufU32(bPtr, lo);
  bufU32(bPtr, hi);
}

export fn bufPatch32(bPtr: usize, off: i32, val: i32): void {
  let d: ptr<u8> = changetype<Buf>(bPtr).data;
  d[off] = (val & 255) as u8;
  d[off + 1] = ((val >> 8) & 255) as u8;
  d[off + 2] = ((val >> 16) & 255) as u8;
  d[off + 3] = ((val >> 24) & 255) as u8;
}

export fn bufRead32(bPtr: usize, off: i32): i32 {
  let d: ptr<u8> = changetype<Buf>(bPtr).data;
  return (
    (d[off] as i32) |
    ((d[off + 1] as i32) << 8) |
    ((d[off + 2] as i32) << 16) |
    ((d[off + 3] as i32) << 24)
  );
}

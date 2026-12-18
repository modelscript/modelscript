// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared growable byte/text buffer for Tier-1 backends and DSL emitters.
import { alloc } from "../stage0/arena";
import { Allocator, allocBytes } from "../std/alloc/allocator";

export struct Buf {
  data: ptr<u8>;
  len: i32;
  cap: i32;
  allocPtr: Allocator;
}

function bufAllocBytes(a: Allocator, bytes: i32): ptr<u8> {
  if ((a as usize) != 0) return allocBytes(a, bytes) as ptr<u8>;
  return alloc(bytes) as ptr<u8>;
}

export function bufNewWithAlloc(a: Allocator, cap: i32): Buf {
  let c: i32 = cap if cap > 0 else 16;
  let b: Buf = bufAllocBytes(a, sizeof(Buf)) as Buf;
  if ((b as usize) == 0) return 0 as Buf;
  let d: ptr<u8> = bufAllocBytes(a, c);
  if ((d as usize) == 0) return 0 as Buf;
  b.data = d;
  b.len = 0;
  b.cap = c;
  b.allocPtr = a;
  return b;
}

export function bufNew(cap: i32): Buf {
  return bufNewWithAlloc(0 as Allocator, cap);
}

export function bufByte(b: Buf, v: i32): void {
  if ((b as usize) == 0) return;
  if (b.len + 1 > b.cap) {
    let nc: i32 = b.cap * 2 if b.cap > 0 else 16;
    let nd: ptr<u8> = bufAllocBytes(b.allocPtr, nc);
    if ((nd as usize) == 0) return;
    for (i in 0..b.len) {
      nd[i] = b.data[i];
    }
    b.data = nd;
    b.cap = nc;
  }
  b.data[b.len] = v as u8;
  b.len += 1;
}

export function bufBytes(b: Buf, p: ptr<u8>, len: i32): void {
  for (i in 0..len) {
    bufByte(b, p[i] as i32);
  }
}

export function bufStr(b: Buf, s: ptr<u8>): void {
  let i: i32 = 0;
  while (s[i] != 0) {
    let ch: i32 = s[i] as i32;
    if (ch == 92 && s[i + 1] != 0) {
      let nxt: i32 = s[i + 1] as i32;
      if (nxt == 110) { bufByte(b, 10); i += 2; continue; }
      if (nxt == 34) { bufByte(b, 34); i += 2; continue; }
    }
    bufByte(b, ch);
    i += 1;
  }
}

export function bufI32(b: Buf, v: i32): void {
  if (v == 0) {
    bufByte(b, 48);
    return;
  }
  if (v < 0) {
    bufByte(b, 45);
    if (v == -2147483648) {
      bufStr(b, "2147483648");
      return;
    }
    v = -v;
  }
  let tmp: ptr<u8> = bufAllocBytes(b.allocPtr, 16);
  if ((tmp as usize) == 0) return;
  let n: i32 = 0;
  while (v > 0) {
    tmp[n] = (48 + (v % 10)) as u8;
    v = v / 10;
    n += 1;
  }
  while (n > 0) {
    n -= 1;
    bufByte(b, tmp[n] as i32);
  }
}

export function bufLen(b: Buf): i32 {
  return changetype<Buf>(b).len;
}

export function bufU16(b: Buf, v: i32): void {
  bufByte(b, v & 255);
  bufByte(b, (v >> 8) & 255);
}

export function bufU32(b: Buf, v: i32): void {
  bufByte(b, v & 255);
  bufByte(b, (v >> 8) & 255);
  bufByte(b, (v >> 16) & 255);
  bufByte(b, (v >> 24) & 255);
}

export function bufU64(b: Buf, lo: i32, hi: i32): void {
  bufU32(b, lo);
  bufU32(b, hi);
}

export function bufPatch32(b: Buf, off: i32, val: i32): void {
  let d: ptr<u8> = b.data;
  d[off] = (val & 255) as u8;
  d[off + 1] = ((val >> 8) & 255) as u8;
  d[off + 2] = ((val >> 16) & 255) as u8;
  d[off + 3] = ((val >> 24) & 255) as u8;
}

export function bufRead32(b: Buf, off: i32): i32 {
  let d: ptr<u8> = b.data;
  return (
    (d[off] as i32) |
    ((d[off + 1] as i32) << 8) |
    ((d[off + 2] as i32) << 16) |
    ((d[off + 3] as i32) << 24)
  );
}

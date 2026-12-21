// SPDX-License-Identifier: AGPL-3.0-or-later
// Byte-safe memory and C-string primitives. Lengths are `usize`; comparison results are `i32`.
// Word-at-a-time fast paths are used only when every pointer is 8-byte aligned (unaligned / Device-memory safe).

// Copies `len` bytes. The ranges must not overlap (use `moveBytes` when they might).
export function copyBytes(dst: usize, src: usize, len: usize): void {
  if (dst == 0 || src == 0 || len == 0) return;
  let i: usize = 0;
  unsafe {
    if (((dst | src) & 7usize) == 0usize) {
      let wd = dst as u64*;
      let ws = src as u64*;
      let words = len >> 3;
      for (let w: usize = 0; w < words; w++) {
        wd[w] = ws[w];
      }
      i = words << 3;
    }
    let d = dst as u8*;
    let s = src as u8*;
    while (i < len) {
      d[i] = s[i];
      i += 1;
    }
  }
}

// Copies `len` bytes; correct when the ranges overlap.
export function moveBytes(dst: usize, src: usize, len: usize): void {
  if (dst == 0 || src == 0 || len == 0 || dst == src) return;
  unsafe {
    let d = dst as u8*;
    let s = src as u8*;
    if (dst < src) {
      let i: usize = 0;
      while (i < len) {
        d[i] = s[i];
        i += 1;
      }
    } else {
      let i = len;
      while (i > 0) {
        i -= 1;
        d[i] = s[i];
      }
    }
  }
}

export function fillBytes(dst: usize, value: u8, len: usize): void {
  if (dst == 0 || len == 0) return;
  unsafe {
    let d = dst as u8*;
    let i: usize = 0;
    while (i < len) {
      d[i] = value;
      i += 1;
    }
  }
}

export function zeroBytes(dst: usize, len: usize): void {
  if (dst == 0 || len == 0) return;
  let i: usize = 0;
  unsafe {
    if ((dst & 7usize) == 0usize) {
      let wd = dst as u64*;
      let words = len >> 3;
      for (let w: usize = 0; w < words; w++) {
        wd[w] = 0 as u64;
      }
      i = words << 3;
    }
    let d = dst as u8*;
    while (i < len) {
      d[i] = 0u8;
      i += 1;
    }
  }
}

export function bytesEqual(a: usize, b: usize, len: usize): bool {
  if (len == 0) return true;
  if (a == 0 || b == 0) return false;
  let i: usize = 0;
  unsafe {
    if (((a | b) & 7usize) == 0usize) {
      let wa = a as u64*;
      let wb = b as u64*;
      let words = len >> 3;
      for (let w: usize = 0; w < words; w++) {
        if (wa[w] != wb[w]) return false;
      }
      i = words << 3;
    }
    let ba = a as u8*;
    let bb = b as u8*;
    while (i < len) {
      if (ba[i] != bb[i]) return false;
      i += 1;
    }
  }
  return true;
}

export function bytesSliceEqual(aPtr: usize, aLen: usize, bPtr: usize, bLen: usize): bool {
  if (aLen != bLen) return false;
  return bytesEqual(aPtr, bPtr, aLen);
}

// Rounds `n` up to a multiple of `align` (returns `n` when `align <= 1` or on overflow).
export function alignUpUsize(n: usize, align: usize): usize {
  ensure result >= n;
  if (align <= 1) return n;
  let rem = n % align;
  if (rem == 0) return n;
  let add = align - rem;
  let out = n + add;
  if (out < n) return n;
  return out;
}

// Returns `true` iff `[start, end)` is a valid half-open range within `[0, len]`.
export function isValidSliceRange(len: isize, start: isize, end: isize): bool {
  require len >= 0;
  return start >= 0 && start <= end && end <= len;
}

// Lexicographic comparison: negative, zero or positive.
export function compareBytes(a: usize, aLen: usize, b: usize, bLen: usize): i32 {
  ensure result >= -1 && result <= 1;
  let n = aLen if aLen < bLen else bLen;
  unsafe {
    let pa = a as u8*;
    let pb = b as u8*;
    let i: usize = 0;
    while (i < n) {
      if (pa[i] != pb[i]) return -1 if pa[i] < pb[i] else 1;
      i += 1;
    }
  }
  if (aLen < bLen) return -1;
  if (aLen > bLen) return 1;
  return 0;
}

// Index of the first `value` in the range, or -1.
export function findByte(ptr: usize, len: usize, value: u8): isize {
  unsafe {
    let p = ptr as u8*;
    let i: usize = 0;
    while (i < len) {
      if (p[i] == value) return i as isize;
      i += 1;
    }
  }
  return -1;
}

export function swapBytes(a: usize, b: usize, len: usize): void {
  unsafe {
    let pa = a as u8*;
    let pb = b as u8*;
    let i: usize = 0;
    while (i < len) {
      let t = pa[i];
      pa[i] = pb[i];
      pb[i] = t;
      i += 1;
    }
  }
}

export function cStringLength(p: usize): usize {
  if (p == 0) return 0;
  let n: usize = 0;
  unsafe {
    let s = p as u8*;
    while (s[n] != 0u8) n += 1;
  }
  return n;
}

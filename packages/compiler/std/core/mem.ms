// SPDX-License-Identifier: AGPL-3.0-or-later
// Core byte-safe memory and C-string primitives (unaligned / AArch64 Device-memory safe).

@no_gc @no_alloc
export function copyBytes(dst: usize, src: usize, len: i32): void {
  if (dst == 0 || src == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

@no_gc @no_alloc
export function copyBytesOverlapSafe(dst: usize, src: usize, len: i32): void {
  if (dst == 0 || src == 0 || len <= 0 || dst == src) return;
  if (dst < src) {
    for (let i: i32 = 0; i < len; i++) {
      store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
    }
  } else {
    let i: i32 = len - 1;
    while (i >= 0) {
      store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
      i -= 1;
    }
  }
}

@no_gc @no_alloc
export function zeroBytes(dst: usize, len: i32): void {
  if (dst == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), 0u8);
  }
}

@no_gc @no_alloc
export function bytesEq(a: usize, b: usize, len: i32): bool {
  if (len <= 0) return true;
  if (a == 0 || b == 0) return false;
  let i: i32 = 0;
  if (((a | b) & (7usize)) == (0usize)) {
    while (i + 8 <= len) {
      if (load<u64>(a + (i as usize)) != load<u64>(b + (i as usize))) return false;
      i += 8;
    }
  }
  while (i < len) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
    i += 1;
  }
  return true;
}

@no_gc @no_alloc
export function bytesSliceEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  return bytesEq(aPtr, bPtr, aLen);
}

@no_gc @no_alloc
export function cstrLen(p: usize): i32 {
  if (p == 0) return 0;
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

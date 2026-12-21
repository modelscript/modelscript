// SPDX-License-Identifier: AGPL-3.0-or-later
// Constant-time primitives and volatile secret-zeroization helpers (`@modelscript/std/crypto/subtle`).

// Branchless constant-time u32 selection: returns `a` if `cond != 0`, else `b`.
export function ctSelectU32(cond: u32, a: u32, b: u32): u32 {
  let nz: u32 = (1 as u32) if cond != (0 as u32) else (0 as u32);
  let mask: u32 = (0 as u32) - nz;
  return (mask & a) | ((~mask) & b);
}

// Volatile memory scrub to prevent dead-store elimination of cryptographic secrets.
export function memZeroize(ptr: u8*, len: isize): void {
  if ((ptr as usize) == 0 || len <= 0) return;
  let i: isize = 0;
  while (i < len) {
    unsafe {
      volatileStore<u8>(ptr + i, 0 as u8);
    }
    i += 1;
  }
}

// Volatile-safe zeroization barrier so dead-store elimination cannot erase secret wiping.
export function secureZeroBytes(dst: usize, len: usize): void {
  if (dst == 0 || len == 0) return;
  let ptr: u8* = 0 as u8*;
  unsafe {
    ptr = dst as u8*;
  }
  memZeroize(ptr, len as isize);
}

// Constant-time byte comparison over `len` bytes.
export function constantTimeEqual(a: u8*, b: u8*, len: isize): bool {
  if (len < 0) return false;
  if (len == 0) return true;
  if ((a as usize) == 0 || (b as usize) == 0) return false;
  let diff: i32 = 0;
  unsafe {
    for (let i: isize = 0; i < len; i += 1) {
      diff = diff | ((a[i] ^ b[i]) as i32);
    }
  }
  return diff == 0;
}

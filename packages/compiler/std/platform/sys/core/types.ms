// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-neutral, strongly typed kernel primitives:
//   - Nominal newtypes for Physical/Virtual/User addresses, Capability handles, Rights, & Badges
//   - Standard KError codes and zero-cost KResult<T> / ByteSlice helpers
//   - W^X memory protection flags & alignment helpers

export newtype PhysAddr = usize;
export newtype VirtAddr = usize;
export newtype UserAddr = usize;
export newtype CapHandle = i32;
export newtype Rights = i32;
export newtype Badge = i64;

export const PAGE_SIZE: usize = 4096usize;
export const PAGE_SHIFT: usize = 12usize;

// Standard Kernel Error Codes (POSIX-aligned negative values, 0 = OK)
export const KERR_OK: i32 = 0;
export const KERR_PERM: i32 = -1;
export const KERR_NOENT: i32 = -2;
export const KERR_IO: i32 = -5;
export const KERR_BADCAP: i32 = -9;
export const KERR_AGAIN: i32 = -11;
export const KERR_NOMEM: i32 = -12;
export const KERR_FAULT: i32 = -14;
export const KERR_BUSY: i32 = -16;
export const KERR_EXIST: i32 = -17;
export const KERR_INVAL: i32 = -22;
export const KERR_NOSPC: i32 = -28;
export const KERR_NOSYS: i32 = -38;
export const KERR_NOTSUP: i32 = -95;
export const KERR_TIMEDOUT: i32 = -110;
export const KERR_CANCELED: i32 = -125;
export const KERR_REVOKED: i32 = -128;

// Invalid / Null Capability Handle Sentinel
export const CAP_HANDLE_INVALID: i32 = -1;

// Architecture-neutral Page Mapping Permission Flags (W^X enforced)
export const MM_NONE: i32 = 0;
export const MM_READ: i32 = 1;
export const MM_WRITE: i32 = 2;
export const MM_EXEC: i32 = 4;
export const MM_USER: i32 = 8;
export const MM_MMIO: i32 = 16;
export const MM_COW: i32 = 32;

// Enforce Write XOR Execute (W^X): a page cannot be simultaneously writable and executable.
export function mmFlagsValidWx(flags: i32): bool {
  return (flags & (MM_WRITE | MM_EXEC)) != (MM_WRITE | MM_EXEC);
}

export function alignDownPage(addr: usize): usize {
  let mask: i64 = -4096i64;
  return ((addr as i64) & mask) as usize;
}

export function alignUpPage(addr: usize): usize {
  let addMask: i64 = (PAGE_SIZE as i64) - (1i64);
  let downMask: i64 = -4096i64;
  return (((addr as i64) + addMask) & downMask) as usize;
}

export function isPageAligned(addr: usize): bool {
  return ((addr as i64) & ((PAGE_SIZE as i64) - (1i64))) == (0i64);
}

export function isPowerOfTwoI32(v: i32): bool {
  return v > 0 && (v & (v - 1)) == 0;
}

export struct KResI32 {
  ok: bool;
  val: i32;
  err: i32;

  isOk(): bool {
    return this.ok;
  }

  isErr(): bool {
    return !this.ok;
  }

  unwrapOr(fallback: i32): i32 {
    return this.val if this.ok else fallback;
  }

  errCode(): i32 {
    return KERR_OK if this.ok else this.err;
  }
}

export struct KResUsize {
  ok: bool;
  val: usize;
  err: i32;

  isOk(): bool {
    return this.ok;
  }

  isErr(): bool {
    return !this.ok;
  }

  unwrapOr(fallback: usize): usize {
    return this.val if this.ok else fallback;
  }

  errCode(): i32 {
    return KERR_OK if this.ok else this.err;
  }
}

export function kOkI32(v: i32): KResI32 {
  return KResI32 { ok: true, val: v, err: KERR_OK };
}

export function kErrI32(code: i32): KResI32 {
  return KResI32 { ok: false, val: 0, err: code };
}

export function kOkUsize(v: usize): KResUsize {
  return KResUsize { ok: true, val: v, err: KERR_OK };
}

export function kErrUsize(code: i32): KResUsize {
  return KResUsize { ok: false, val: 0usize, err: code };
}

export struct ByteSlice {
  ptr: usize;
  len: i32;

  isEmpty(): bool {
    return this.ptr == 0 || this.len <= 0;
  }

  getU8(idx: i32, fallback: u8): u8 {
    if (this.ptr == 0 || idx < 0 || idx >= this.len) return fallback;
    return load<u8>(this.ptr + (idx as usize));
  }

  setU8(idx: i32, val: u8): bool {
    if (this.ptr == 0 || idx < 0 || idx >= this.len) return false;
    store<u8>(this.ptr + (idx as usize), val);
    return true;
  }
}

export function byteSlice(ptr: usize, len: i32): ByteSlice {
  return ByteSlice { ptr: ptr, len: len if len > 0 else 0 };
}

// Zero-allocation slice helpers for Ring-0 hot paths (no struct allocation)
@unsafe
export function memZero(dst: usize, bytes: i32): void {
  if (dst == 0 || bytes <= 0) return;
  let i: i32 = 0;
  let one: usize = 1usize;
  if (((one << (31usize)) << (1usize)) != (0usize)) {
    while (i + 8 <= bytes) {
      store<i64>(dst + (i as usize), 0i64);
      i += 8;
    }
  }
  while (i + 4 <= bytes) {
    store<i32>(dst + (i as usize), 0);
    i += 4;
  }
  while (i < bytes) {
    store<u8>(dst + (i as usize), 0u8);
    i += 1;
  }
}

@unsafe
export function memCopy(dst: usize, src: usize, bytes: i32): void {
  if (dst == 0 || src == 0 || bytes <= 0) return;
  let i: i32 = 0;
  let one: usize = 1usize;
  if (((one << (31usize)) << (1usize)) != (0usize)) {
    while (i + 8 <= bytes) {
      store<i64>(dst + (i as usize), load<i64>(src + (i as usize)));
      i += 8;
    }
  }
  while (i + 4 <= bytes) {
    store<i32>(dst + (i as usize), load<i32>(src + (i as usize)));
    i += 4;
  }
  while (i < bytes) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
    i += 1;
  }
}

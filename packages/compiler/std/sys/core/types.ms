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

export const PAGE_SIZE: usize = 4096 as usize;
export const PAGE_SHIFT: usize = 12 as usize;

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
export fn mmFlagsValidWx(flags: i32): bool {
  return (flags & (MM_WRITE | MM_EXEC)) != (MM_WRITE | MM_EXEC);
}

export fn alignDownPage(addr: usize): usize {
  let mask: i64 = -4096 as i64;
  return ((addr as i64) & mask) as usize;
}

export fn alignUpPage(addr: usize): usize {
  let addMask: i64 = (PAGE_SIZE as i64) - (1 as i64);
  let downMask: i64 = -4096 as i64;
  return (((addr as i64) + addMask) & downMask) as usize;
}

export fn isPageAligned(addr: usize): bool {
  return ((addr as i64) & ((PAGE_SIZE as i64) - (1 as i64))) == (0 as i64);
}

export fn isPowerOfTwoI32(v: i32): bool {
  return v > 0 && (v & (v - 1)) == 0;
}

export struct KResI32 {
  ok: bool;
  val: i32;
  err: i32;

  fn isOk(self: KResI32): bool {
    return self.ok;
  }

  fn isErr(self: KResI32): bool {
    return !self.ok;
  }

  fn unwrapOr(self: KResI32, fallback: i32): i32 {
    return self.ok ? self.val : fallback;
  }

  fn errCode(self: KResI32): i32 {
    return self.ok ? KERR_OK : self.err;
  }
}

export struct KResUsize {
  ok: bool;
  val: usize;
  err: i32;

  fn isOk(self: KResUsize): bool {
    return self.ok;
  }

  fn isErr(self: KResUsize): bool {
    return !self.ok;
  }

  fn unwrapOr(self: KResUsize, fallback: usize): usize {
    return self.ok ? self.val : fallback;
  }

  fn errCode(self: KResUsize): i32 {
    return self.ok ? KERR_OK : self.err;
  }
}

export fn kOkI32(v: i32): KResI32 {
  return KResI32 { ok: true, val: v, err: KERR_OK };
}

export fn kErrI32(code: i32): KResI32 {
  return KResI32 { ok: false, val: 0, err: code };
}

export fn kOkUsize(v: usize): KResUsize {
  return KResUsize { ok: true, val: v, err: KERR_OK };
}

export fn kErrUsize(code: i32): KResUsize {
  return KResUsize { ok: false, val: 0 as usize, err: code };
}

export struct ByteSlice {
  ptr: usize;
  len: i32;

  fn isEmpty(self: ByteSlice): bool {
    return self.ptr == 0 || self.len <= 0;
  }

  fn getU8(self: ByteSlice, idx: i32, fallback: u8): u8 {
    if (self.ptr == 0 || idx < 0 || idx >= self.len) return fallback;
    return load<u8>(self.ptr + (idx as usize));
  }

  fn setU8(self: ByteSlice, idx: i32, val: u8): bool {
    if (self.ptr == 0 || idx < 0 || idx >= self.len) return false;
    store<u8>(self.ptr + (idx as usize), val);
    return true;
  }
}

export fn byteSlice(ptr: usize, len: i32): ByteSlice {
  return ByteSlice { ptr: ptr, len: len > 0 ? len : 0 };
}

// Zero-allocation slice helpers for Ring-0 hot paths (no struct allocation)
@unsafe
export fn memZero(dst: usize, bytes: i32): void {
  if (dst == 0 || bytes <= 0) return;
  let i: i32 = 0;
  let one: usize = 1 as usize;
  if (((one << (31 as usize)) << (1 as usize)) != (0 as usize)) {
    while (i + 8 <= bytes) {
      store<i64>(dst + (i as usize), 0 as i64);
      i += 8;
    }
  }
  while (i + 4 <= bytes) {
    store<i32>(dst + (i as usize), 0);
    i += 4;
  }
  while (i < bytes) {
    store<u8>(dst + (i as usize), 0 as u8);
    i += 1;
  }
}

@unsafe
export fn memCopy(dst: usize, src: usize, bytes: i32): void {
  if (dst == 0 || src == 0 || bytes <= 0) return;
  let i: i32 = 0;
  let one: usize = 1 as usize;
  if (((one << (31 as usize)) << (1 as usize)) != (0 as usize)) {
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

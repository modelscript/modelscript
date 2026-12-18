// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal / freestanding MMIO register read/write helpers with ioBarrier().

@no_gc @no_alloc
export function mmioRead8(addr: usize): i32 {
  ioBarrier();
  return volatileLoad<u8>(addr) as i32;
}

@no_gc @no_alloc
export function mmioRead16(addr: usize): i32 {
  ioBarrier();
  return (volatileLoad<u8>(addr) as i32) | ((volatileLoad<u8>(addr + 1) as i32) << 8);
}

@no_gc @no_alloc
export function mmioRead32(addr: usize): i32 {
  ioBarrier();
  return volatileLoad<i32>(addr);
}

@no_gc @no_alloc
export function mmioRead64(addr: usize): i64 {
  ioBarrier();
  return volatileLoad<i64>(addr);
}

@no_gc @no_alloc
export function mmioWrite8(addr: usize, val: i32): void {
  volatileStore<u8>(addr, val as u8);
  ioBarrier();
}

@no_gc @no_alloc
export function mmioWrite16(addr: usize, val: i32): void {
  volatileStore<u8>(addr, (val & 0xFF) as u8);
  volatileStore<u8>(addr + 1, ((val >> 8) & 0xFF) as u8);
  ioBarrier();
}

@no_gc @no_alloc
export function mmioWrite32(addr: usize, val: i32): void {
  volatileStore<i32>(addr, val);
  ioBarrier();
}

@no_gc @no_alloc
export function mmioWrite64(addr: usize, val: i64): void {
  volatileStore<i64>(addr, val);
  ioBarrier();
}

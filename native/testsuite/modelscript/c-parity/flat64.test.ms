// SPDX-License-Identifier: AGPL-3.0-or-later

@external("libc", "malloc")
declare function cMalloc(size: usize): u8*;

@external("libc", "free")
declare function cFree(ptr: u8*): void;

@external("libc", "snprintf")
declare function cSnprintf(buf: u8*, size: usize, fmt: readonly u8*, ...): i32;

@repr(C)
struct Node64 {
  tag: i32;
  next: Node64*;
}

export function test_flat64(): i32 {
  // On linear32 targets (WASM / default), skip flat64 host-pointer checks.
  if (sizeof(usize) != 8) return 0;

  if (offsetof(Node64, next) != 8) return 3;
  if (sizeof(Node64) != 16) return 4;

  unsafe {
    // Allocate directly from host libc malloc (64-bit address outside __ms_mem).
    let raw = cMalloc(64 as usize);
    if (sizeof(raw) != 8) return 1;
    if (alignof(raw) != 8) return 2;
    if (raw == (0 as u8*)) return 5;
    let addr = raw as u64;
    if (addr <= 0xffffffffu64) return 6;

    // Struct write & read through 64-bit host pointer.
    let n = raw as Node64*;
    n.tag = 123;
    n.next = n;
    if (n.tag != 123) return 7;
    if ((n.next as u64) != addr) return 8;

    // Array indexing through 64-bit host pointer.
    let words = (raw + 16) as i32*;
    words[0] = 10;
    words[1] = 20;
    atomicStore(words, 100);
    if (atomicLoad(words) != 100) return 9;
    let prev = atomicAdd(words, 5);
    if (prev != 100 || atomicLoad(words) != 105) return 10;

    // Variadic C snprintf writing directly into native malloc buffer.
    let buf = (raw + 32) as u8*;
    let written = cSnprintf(buf, 32 as usize, "%s=%d", "hi", 7);
    if (written != 4) return 11;
    if (buf[0] != 104u8 || buf[1] != 105u8 || buf[2] != 61u8 || buf[3] != 55u8 || buf[4] != 0u8) return 12;

    cFree(raw);
  }
  return 0;
}

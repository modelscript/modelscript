// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI PAL capability: cryptographically secure random bytes (adds the `random_get` host import).

@external("wasi_snapshot_preview1", "random_get")
@alloc(NoRetain)
declare function wasiRandomGet(bufPtr: usize, len: i32): i32;

// Fills `[ptr, ptr+len)` with random bytes. Returns 0 or `-errno`.
export function fillRandomBytes(ptr: usize, len: usize): i32 {
  unsafe {
    return -wasiRandomGet(ptr, len as i32);
  }
}

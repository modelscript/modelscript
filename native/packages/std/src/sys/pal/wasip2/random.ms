// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 2 PAL capability: cryptographically secure random bytes (`wasi:random/random@0.2.0`).

@external("wasi:random/random@0.2.0", "get-random-bytes")
declare function wasip2GetRandomBytes(len: i64, outResult: usize): void;

export function fillRandomBytes(ptr: usize, len: usize): i32 {
  if (len == 0) return 0;
  unsafe {
    let rec = __stackAlloc(16);
    wasip2GetRandomBytes(len as i64, rec);
    let srcPtr = (rec as u32*)[0] as usize;
    let srcLen = ((rec + 4) as u32*)[0] as usize;
    let n = srcLen if srcLen < len else len;
    let src = srcPtr as u8*;
    let dst = ptr as u8*;
    let i: usize = 0;
    while (i < n) {
      dst[i] = src[i];
      i += 1;
    }
  }
  return 0;
}

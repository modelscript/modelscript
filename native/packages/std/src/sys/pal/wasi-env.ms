// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI PAL capability: environment variables (adds `environ_sizes_get` / `environ_get` host imports).
import { SCRATCH_SIZES } from "@modelscript/std/sys/pal";

@external("wasi_snapshot_preview1", "environ_sizes_get")
@alloc(NoRetain)
declare function wasiEnvironSizesGet(countPtr: usize, sizePtr: usize): i32;

@external("wasi_snapshot_preview1", "environ_get")
@alloc(NoRetain)
declare function wasiEnvironGet(environPtr: usize, bufPtr: usize): i32;

let gEnvironmentBuffer: usize = 0;
let gEnvironmentCapacity: usize = 0;

function reserveEnvironmentBuffer(bytes: usize): usize {
  if (bytes <= gEnvironmentCapacity) return gEnvironmentBuffer;
  let pages = ((bytes + 65535) >> 16) as i32;
  let previous = memory.grow(pages);
  if (previous < 0) return 0;
  gEnvironmentBuffer = (previous as usize) << 16;
  gEnvironmentCapacity = (pages as usize) << 16;
  return gEnvironmentBuffer;
}

export function countEnvironmentEntries(): i32 {
  unsafe {
    let sizesAddr = __stackAlloc(8);
    let sizes = sizesAddr as i32*;
    if (wasiEnvironSizesGet(sizesAddr, sizesAddr + 4) != 0) return 0;
    return sizes[0];
  }
}

// Copies entry `index` (`KEY=VALUE`) into `outPtr`, NUL-terminated when it fits.
// Returns the bytes copied (excluding the terminator), or -1 when the index is out of range.
export function copyEnvironmentEntry(index: i32, outPtr: usize, maxLen: usize): i32 {
  let count: i32 = 0;
  let bufSize: i32 = 0;
  unsafe {
    let sizesAddr = __stackAlloc(8);
    let sizes = sizesAddr as i32*;
    if (wasiEnvironSizesGet(sizesAddr, sizesAddr + 4) != 0) return -1;
    count = sizes[0];
    bufSize = sizes[1];
  }
  if (index < 0 || index >= count) return -1;
  let tableBytes = (count as usize) * 4;
  let base = reserveEnvironmentBuffer(tableBytes + (bufSize as usize) + 8);
  if (base == 0) return -1;
  unsafe {
    if (wasiEnvironGet(base, base + tableBytes) != 0) return -1;
    let src = ((base as i32*)[index]) as usize as u8*;
    let dst = outPtr as u8*;
    let n: usize = 0;
    while (n < maxLen && src[n] != 0u8) {
      dst[n] = src[n];
      n += 1;
    }
    if (n < maxLen) dst[n] = 0u8;
    return n as i32;
  }
}

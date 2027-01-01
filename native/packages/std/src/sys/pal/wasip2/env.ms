// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 2 PAL capability: environment variables (`wasi:cli/environment@0.2.0`).

@external("wasi:cli/environment@0.2.0", "get-environment")
declare function wasip2EnvGetEnvironment(outResult: usize): void;

export function countEnvironmentEntries(): i32 {
  unsafe {
    let rec = __stackAlloc(16);
    wasip2EnvGetEnvironment(rec);
    return ((rec + 4) as u32*)[0] as i32;
  }
}

export function copyEnvironmentEntry(index: i32, outPtr: usize, maxLen: usize): i32 {
  if (index < 0 || maxLen == 0) return -1;
  unsafe {
    let rec = __stackAlloc(16);
    wasip2EnvGetEnvironment(rec);
    let listPtr = (rec as u32*)[0] as usize;
    let count = ((rec + 4) as u32*)[0] as i32;
    if (listPtr == 0 || index >= count) return -1;
    // Canonical ABI `list<tuple<string, string>>`: 16-byte entries (kPtr, kLen, vPtr, vLen).
    let entry = (listPtr + (index as usize) * 16) as u32*;
    let kPtr = entry[0] as usize;
    let kLen = entry[1] as usize;
    let vPtr = entry[2] as usize;
    let vLen = entry[3] as usize;
    let dst = outPtr as u8*;
    let pos: usize = 0;
    let ks = kPtr as u8*;
    let i: usize = 0;
    while (i < kLen && pos < maxLen) {
      dst[pos] = ks[i];
      pos += 1;
      i += 1;
    }
    if (pos < maxLen) {
      dst[pos] = '=' as u8;
      pos += 1;
    }
    let vs = vPtr as u8*;
    let j: usize = 0;
    while (j < vLen && pos < maxLen) {
      dst[pos] = vs[j];
      pos += 1;
      j += 1;
    }
    if (pos < maxLen) dst[pos] = 0u8;
    return pos as i32;
  }
}

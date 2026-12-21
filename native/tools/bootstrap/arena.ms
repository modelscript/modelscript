// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal Stage-0 bump allocator and host ABI (AssemblyScript & ModelScript compatible).

@external("env", "host_print")
export declare function host_print(ptr: usize, len: i32): void;

@external("env", "host_eprint")
export declare function host_eprint(ptr: usize, len: i32): void;

@external("env", "host_read_file")
export declare function host_read_file(pathPtr: usize, pathLen: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "host_write_file")
export declare function host_write_file(pathPtr: usize, pathLen: i32, dataPtr: usize, dataLen: i32): i32;

@external("env", "host_arg_count")
export declare function host_arg_count(): i32;

@external("env", "host_arg_get")
export declare function host_arg_get(index: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "host_exit")
export declare function host_exit(code: i32): void;

let arenaBase: usize = 0;
let arenaOffset: usize = 0;
let arenaLimit: usize = 0;

function oomAbort(): void {
  host_exit(1);
}

export function arenaInit(pages: i32): void {
  if (arenaBase != 0) return;
  let prevPages = memory.grow(pages);
  if (prevPages < 0) oomAbort();
  arenaBase = (prevPages as usize) << 16;
  arenaOffset = arenaBase;
  arenaLimit = arenaBase + ((pages as usize) << 16);
}

function allocSlow(bytes: i32): usize {
  if (arenaBase == 0) arenaInit(32);
  let aligned: usize = (arenaOffset + 7) & ~7;
  if (bytes <= 0) return aligned;
  let next: usize = aligned + (bytes as usize);
  if (next < aligned) oomAbort();
  if (next > arenaLimit) {
    let neededBytes: usize = next - arenaLimit;
    let extraPages: i32 = (neededBytes >> 16) as i32;
    if ((neededBytes & 65535) != 0) extraPages += 1;
    let minPages: i32 = (bytes >> 16) + 1;
    if (extraPages < minPages) extraPages = minPages;
    if (extraPages < 16) extraPages = 16;
    let prev = memory.grow(extraPages);
    if (prev < 0) oomAbort();
    let grownBase: usize = (prev as usize) << 16;
    let grownEnd: usize = grownBase + ((extraPages as usize) << 16);
    if (grownBase == arenaLimit) {
      arenaLimit = grownEnd;
    } else {
      aligned = grownBase;
      next = aligned + (bytes as usize);
      arenaLimit = grownEnd;
    }
  }
  arenaOffset = next;
  let p: usize = aligned;
  while (p < next) {
    store<u8>(p, 0);
    p += 1;
  }
  return aligned;
}

export function s0Alloc(bytes: i32): usize {
  let aligned: usize = (arenaOffset + 7) & ~7;
  let next: usize = aligned + (bytes as usize);
  if (arenaBase != 0 && bytes > 0 && next >= aligned && next <= arenaLimit) {
    arenaOffset = next;
    let p: usize = aligned;
    while (p + 8 <= next) {
      store<u64>(p, 0 as u64);
      p += 8;
    }
    while (p < next) {
      store<u8>(p, 0);
      p += 1;
    }
    return aligned;
  }
  return allocSlow(bytes);
}

export function sliceEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  let i = 0;
  while (i + 8 <= aLen) {
    if (load<u64>(aPtr + (i as usize)) != load<u64>(bPtr + (i as usize))) return false;
    i += 8;
  }
  while (i < aLen) {
    if (load<u8>(aPtr + (i as usize)) != load<u8>(bPtr + (i as usize))) return false;
    i += 1;
  }
  return true;
}

export function printI32(val: i32): void {
  let buf = s0Alloc(16);
  let pos = 15;
  let neg = false;
  let n = val;
  if (n == 0) {
    store<u8>(buf + 15, 48);
    host_print(buf + 15, 1);
    return;
  }
  if (n < 0) {
    neg = true;
    n = -n;
  }
  while (n > 0) {
    store<u8>(buf + (pos as usize), (48 + (n % 10)) as u8);
    pos -= 1;
    n = n / 10;
  }
  if (neg) {
    store<u8>(buf + (pos as usize), 45);
    pos -= 1;
  }
  let start = pos + 1;
  host_print(buf + (start as usize), 16 - start);
}

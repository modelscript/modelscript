// SPDX-License-Identifier: AGPL-3.0-or-later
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

export function arenaInit(pages: i32): void {
  if (arenaBase != 0) return;
  let prevPages = memory.grow(pages);
  arenaBase = (prevPages as usize) << 16;
  arenaOffset = arenaBase;
  arenaLimit = arenaBase + ((pages as usize) << 16);
}

export function alloc(bytes: i32): usize {
  if (arenaBase == 0) {
    arenaInit(32); // 2 MB initial arena
  }
  // 8-byte align
  let aligned = (arenaOffset + 7) & ~7;
  let next = aligned + (bytes as usize);
  if (next > arenaLimit) {
    let neededBytes = next - arenaLimit;
    let extraPages = ((neededBytes + 65535) >> 16) as i32;
    if (extraPages < 16) extraPages = 16;
    let prev = memory.grow(extraPages);
    if (prev < 0) {
      host_exit(1);
    }
    arenaLimit = arenaLimit + ((extraPages as usize) << 16);
  }
  arenaOffset = next;
  // Zero-initialize allocated block
  let p = aligned;
  while (p < next) {
    store<u8>(p, 0);
    p += 1;
  }
  return aligned;
}

export function sliceEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  let i = 0;
  while (i < aLen) {
    if (load<u8>(aPtr + (i as usize)) != load<u8>(bPtr + (i as usize))) {
      return false;
    }
    i += 1;
  }
  return true;
}

export function printI32(val: i32): void {
  let buf = alloc(16);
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
    let digit = n % 10;
    store<u8>(buf + (pos as usize), (48 + digit) as u8);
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

export function printChar(ch: i32): void {
  let buf = alloc(1);
  store<u8>(buf, ch as u8);
  host_print(buf, 1);
}

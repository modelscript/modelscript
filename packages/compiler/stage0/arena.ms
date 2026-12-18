// SPDX-License-Identifier: AGPL-3.0-or-later
@external("env", "host_print")
export declare function host_print(ptr: usize, len: i32): void;

@external("env", "host_eprint")
export declare function host_eprint(ptr: usize, len: i32): void;

@external("env", "host_read_file")
export declare function host_read_file(pathPtr: usize, pathLen: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "host_write_file")
export declare function host_write_file(pathPtr: usize, pathLen: i32, dataPtr: usize, dataLen: i32): i32;

@external("env", "host_list_dir")
export declare function host_list_dir(pathPtr: usize, pathLen: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "host_exec")
export declare function host_exec(cmdPtr: usize, cmdLen: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "host_arg_count")
export declare function host_arg_count(): i32;

@external("env", "host_arg_get")
export declare function host_arg_get(index: i32, outPtr: usize, maxLen: i32): i32;

@external("env", "host_exit")
export declare function host_exit(code: i32): void;

let arenaBase: usize = 0;
let arenaChunkBase: usize = 0;
let arenaOffset: usize = 0;
let arenaLimit: usize = 0;
let arenaFreeChunk: usize = 0;
let arenaUsedBytes: usize = 0;
let arenaPeakUsedBytes: usize = 0;
let arenaAllocCalls: i32 = 0;
let scratchBase: usize = 0;
let scratchChunkBase: usize = 0;
let scratchOffset: usize = 0;
let scratchLimit: usize = 0;
let scratchFreeChunk: usize = 0;
let scratchUsedBytes: usize = 0;
let scratchPeakUsedBytes: usize = 0;
let oomMsgBuf: usize = 0;

@unsafe
function oomAbort(): void {
  if (oomMsgBuf != 0) {
    // "error: out of WASM linear memory\n" (33 bytes)
    store<u8>(oomMsgBuf + 0, 101); store<u8>(oomMsgBuf + 1, 114); store<u8>(oomMsgBuf + 2, 114);
    store<u8>(oomMsgBuf + 3, 111); store<u8>(oomMsgBuf + 4, 114); store<u8>(oomMsgBuf + 5, 58);
    store<u8>(oomMsgBuf + 6, 32); store<u8>(oomMsgBuf + 7, 111); store<u8>(oomMsgBuf + 8, 117);
    store<u8>(oomMsgBuf + 9, 116); store<u8>(oomMsgBuf + 10, 32); store<u8>(oomMsgBuf + 11, 111);
    store<u8>(oomMsgBuf + 12, 102); store<u8>(oomMsgBuf + 13, 32); store<u8>(oomMsgBuf + 14, 87);
    store<u8>(oomMsgBuf + 15, 65); store<u8>(oomMsgBuf + 16, 83); store<u8>(oomMsgBuf + 17, 77);
    store<u8>(oomMsgBuf + 18, 32); store<u8>(oomMsgBuf + 19, 108); store<u8>(oomMsgBuf + 20, 105);
    store<u8>(oomMsgBuf + 21, 110); store<u8>(oomMsgBuf + 22, 101); store<u8>(oomMsgBuf + 23, 97);
    store<u8>(oomMsgBuf + 24, 114); store<u8>(oomMsgBuf + 25, 32); store<u8>(oomMsgBuf + 26, 109);
    store<u8>(oomMsgBuf + 27, 101); store<u8>(oomMsgBuf + 28, 109); store<u8>(oomMsgBuf + 29, 111);
    store<u8>(oomMsgBuf + 30, 114); store<u8>(oomMsgBuf + 31, 121); store<u8>(oomMsgBuf + 32, 10);
    host_eprint(oomMsgBuf, 33);
  }
  host_exit(1);
}

@unsafe
function scratchInit(): void {
  if (scratchBase != 0) return;
  let prevPages = memory.grow(16);
  if (prevPages < 0) {
    oomAbort();
  }
  scratchBase = (prevPages as usize) << 16;
  store<usize>(scratchBase, 0);
  store<usize>(scratchBase + 8, 0);
  store<usize>(scratchBase + 16, 0);
  scratchChunkBase = scratchBase;
  scratchOffset = scratchBase + 24;
  if (oomMsgBuf == 0) {
    oomMsgBuf = scratchOffset;
    scratchOffset += 64;
  }
  scratchLimit = scratchBase + ((16 as usize) << 16);
}

@unsafe
export function scratchMark(): usize {
  if (scratchBase == 0) {
    scratchInit();
  }
  return scratchOffset;
}

@unsafe
export function scratchAlloc(bytes: i32): usize {
  if (scratchBase == 0) {
    scratchInit();
  }
  // 8-byte align
  let aligned = (scratchOffset + 7) & ~7;
  if (bytes <= 0) return aligned;
  let next = aligned + (bytes as usize);
  if (next < aligned) oomAbort();
  if (next > scratchLimit) {
    let reused: usize = 0;
    let prevFree: usize = 0;
    let fc: usize = scratchFreeChunk;
    while (fc != 0) {
      let fcLimit = load<usize>(fc + 8);
      if (fc + 24 + (bytes as usize) <= fcLimit) {
        let nextFree = load<usize>(fc);
        if (prevFree == 0) scratchFreeChunk = nextFree;
        else store<usize>(prevFree, nextFree);
        reused = fc;
        break;
      }
      prevFree = fc;
      fc = load<usize>(fc);
    }
    if (reused != 0) {
      let fcLimit = load<usize>(reused + 8);
      store<usize>(reused, scratchChunkBase);
      store<usize>(reused + 8, scratchLimit);
      store<usize>(reused + 16, scratchOffset);
      scratchChunkBase = reused;
      aligned = reused + 24;
      next = aligned + (bytes as usize);
      scratchLimit = fcLimit;
    } else {
      let neededBytes = next - scratchLimit;
      let extraPages = (neededBytes >> 16) as i32;
      if ((neededBytes & 65535) != 0) extraPages += 1;
      let minPages = ((bytes + 24) >> 16) + 1;
      if (extraPages < minPages) extraPages = minPages;
      if (extraPages < 4) extraPages = 4;
      let prev = memory.grow(extraPages);
      if (prev < 0) {
        oomAbort();
      }
      let grownBase = (prev as usize) << 16;
      let grownEnd = grownBase + ((extraPages as usize) << 16);
      if (grownEnd == 0) grownEnd = (~7) as usize;
      else if (grownEnd < grownBase) oomAbort();
      if (grownBase == scratchLimit) {
        scratchLimit = grownEnd;
      } else {
        store<usize>(grownBase, scratchChunkBase);
        store<usize>(grownBase + 8, scratchLimit);
        store<usize>(grownBase + 16, scratchOffset);
        scratchChunkBase = grownBase;
        aligned = grownBase + 24;
        next = aligned + (bytes as usize);
        scratchLimit = grownEnd;
      }
    }
  }
  scratchOffset = next;
  scratchUsedBytes += (bytes as usize);
  if (scratchUsedBytes > scratchPeakUsedBytes) {
    scratchPeakUsedBytes = scratchUsedBytes;
  }
  // Zero-initialize allocated block
  let p = aligned;
  while (p < next) {
    store<u8>(p, 0);
    p += 1;
  }
  return aligned;
}

@unsafe
export function scratchReset(mark: usize): void {
  if (scratchBase == 0) return;
  let curBase = scratchChunkBase;
  let curLimit = scratchLimit;
  let curOff = scratchOffset;
  while (curBase != 0) {
    if (mark >= curBase + 24 && mark <= curOff) {
      let reclaimed: usize = curOff - mark;
      if (reclaimed <= scratchUsedBytes) scratchUsedBytes -= reclaimed;
      else scratchUsedBytes = 0;
      scratchChunkBase = curBase;
      scratchLimit = curLimit;
      scratchOffset = mark;
      return;
    }
    let chunkUsed: usize = curOff - (curBase + 24);
    if (chunkUsed <= scratchUsedBytes) scratchUsedBytes -= chunkUsed;
    else scratchUsedBytes = 0;
    let prevBase = load<usize>(curBase);
    let prevLimit = load<usize>(curBase + 8);
    let prevOff = load<usize>(curBase + 16);
    store<usize>(curBase, scratchFreeChunk);
    store<usize>(curBase + 8, curLimit);
    scratchFreeChunk = curBase;
    curBase = prevBase;
    curLimit = prevLimit;
    curOff = prevOff;
  }
}

@unsafe
export function arenaInit(pages: i32): void {
  if (arenaBase != 0) return;
  let prevPages = memory.grow(pages);
  if (prevPages < 0) {
    oomAbort();
  }
  arenaBase = (prevPages as usize) << 16;
  store<usize>(arenaBase, 0);
  store<usize>(arenaBase + 8, 0);
  store<usize>(arenaBase + 16, 0);
  arenaChunkBase = arenaBase;
  arenaOffset = arenaBase + 24;
  if (oomMsgBuf == 0) {
    oomMsgBuf = arenaOffset;
    arenaOffset += 64;
  }
  arenaLimit = arenaBase + ((pages as usize) << 16);
}

export function arenaMark(): usize {
  return arenaOffset;
}

export function arenaCurrentBytes(): usize {
  return arenaUsedBytes;
}

export function arenaPeakBytes(): usize {
  return arenaPeakUsedBytes;
}

export function arenaAllocCount(): i32 {
  return arenaAllocCalls;
}

export function scratchPeakBytes(): usize {
  return scratchPeakUsedBytes;
}

@unsafe
export function arenaReset(mark: usize): void {
  if (arenaBase == 0) return;
  let curBase = arenaChunkBase;
  let curLimit = arenaLimit;
  let curOff = arenaOffset;
  while (curBase != 0) {
    if (mark >= curBase + 24 && mark <= curOff) {
      let reclaimed: usize = curOff - mark;
      if (reclaimed <= arenaUsedBytes) arenaUsedBytes -= reclaimed;
      else arenaUsedBytes = 0;
      arenaChunkBase = curBase;
      arenaLimit = curLimit;
      arenaOffset = mark;
      return;
    }
    let chunkUsed: usize = curOff - (curBase + 24);
    if (chunkUsed <= arenaUsedBytes) arenaUsedBytes -= chunkUsed;
    else arenaUsedBytes = 0;
    let prevBase = load<usize>(curBase);
    let prevLimit = load<usize>(curBase + 8);
    let prevOff = load<usize>(curBase + 16);
    store<usize>(curBase, arenaFreeChunk);
    store<usize>(curBase + 8, curLimit);
    arenaFreeChunk = curBase;
    curBase = prevBase;
    curLimit = prevLimit;
    curOff = prevOff;
  }
}

@unsafe
function allocSlow(bytes: i32): usize {
  if (arenaBase == 0) {
    arenaInit(32); // 2 MB initial arena
  }
  // 8-byte align
  let aligned = (arenaOffset + 7) & ~7;
  if (bytes <= 0) return aligned;
  let next = aligned + (bytes as usize);
  if (next < aligned) oomAbort();
  if (next > arenaLimit) {
    let reused: usize = 0;
    let prevFree: usize = 0;
    let fc: usize = arenaFreeChunk;
    while (fc != 0) {
      let fcLimit = load<usize>(fc + 8);
      if (fc + 24 + (bytes as usize) <= fcLimit) {
        let nextFree = load<usize>(fc);
        if (prevFree == 0) arenaFreeChunk = nextFree;
        else store<usize>(prevFree, nextFree);
        reused = fc;
        break;
      }
      prevFree = fc;
      fc = load<usize>(fc);
    }
    if (reused != 0) {
      let fcLimit = load<usize>(reused + 8);
      store<usize>(reused, arenaChunkBase);
      store<usize>(reused + 8, arenaLimit);
      store<usize>(reused + 16, arenaOffset);
      arenaChunkBase = reused;
      aligned = reused + 24;
      next = aligned + (bytes as usize);
      arenaLimit = fcLimit;
    } else {
      let neededBytes = next - arenaLimit;
      let extraPages = (neededBytes >> 16) as i32;
      if ((neededBytes & 65535) != 0) extraPages += 1;
      let minPages = ((bytes + 24) >> 16) + 1;
      if (extraPages < minPages) extraPages = minPages;
      if (extraPages < 16) extraPages = 16;
      let prev = memory.grow(extraPages);
      if (prev < 0) {
        oomAbort();
      }
      let grownBase = (prev as usize) << 16;
      let grownEnd = grownBase + ((extraPages as usize) << 16);
      if (grownEnd == 0) grownEnd = (~7) as usize;
      else if (grownEnd < grownBase) oomAbort();
      if (grownBase == arenaLimit) {
        arenaLimit = grownEnd;
      } else {
        store<usize>(grownBase, arenaChunkBase);
        store<usize>(grownBase + 8, arenaLimit);
        store<usize>(grownBase + 16, arenaOffset);
        arenaChunkBase = grownBase;
        aligned = grownBase + 24;
        next = aligned + (bytes as usize);
        arenaLimit = grownEnd;
      }
    }
  }
  arenaOffset = next;
  arenaAllocCalls += 1;
  arenaUsedBytes += (bytes as usize);
  if (arenaUsedBytes > arenaPeakUsedBytes) {
    arenaPeakUsedBytes = arenaUsedBytes;
  }
  // Zero-initialize allocated block
  let p = aligned;
  while (p < next) {
    store<u8>(p, 0);
    p += 1;
  }
  return aligned;
}

@unsafe
export function alloc(bytes: i32): usize {
  let aligned: usize = (arenaOffset + 7) & ~7;
  let next: usize = aligned + (bytes as usize);
  let ok: i32 = ((arenaBase != 0) as i32) & ((bytes > 0) as i32) & ((next >= aligned) as i32) & ((next <= arenaLimit) as i32);
  if (ok != 0) {
    arenaOffset = next;
    arenaAllocCalls += 1;
    let used: usize = arenaUsedBytes + (bytes as usize);
    arenaUsedBytes = used;
    let gt: usize = (used > arenaPeakUsedBytes) as usize;
    arenaPeakUsedBytes = arenaPeakUsedBytes ^ ((arenaPeakUsedBytes ^ used) & ((0 as usize) - gt));
    let p: usize = aligned;
    while (p < next) {
      store<u64>(p, 0 as u64);
      p += 8;
    }
    return aligned;
  }
  return allocSlow(bytes);
}

@unsafe
export function sliceEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  let i = 0;
  while (i + 8 <= aLen) {
    if (load<u64>(aPtr + (i as usize)) != load<u64>(bPtr + (i as usize))) {
      return false;
    }
    i += 8;
  }
  while (i < aLen) {
    if (load<u8>(aPtr + (i as usize)) != load<u8>(bPtr + (i as usize))) {
      return false;
    }
    i += 1;
  }
  return true;
}

@unsafe
export function printI32(val: i32): void {
  let m = scratchMark();
  let buf = scratchAlloc(16);
  if (val == -2147483648) {
    store<u8>(buf, 45);
    store<u8>(buf + 1, 50);
    store<u8>(buf + 2, 49);
    store<u8>(buf + 3, 52);
    store<u8>(buf + 4, 55);
    store<u8>(buf + 5, 52);
    store<u8>(buf + 6, 56);
    store<u8>(buf + 7, 51);
    store<u8>(buf + 8, 54);
    store<u8>(buf + 9, 52);
    store<u8>(buf + 10, 56);
    host_print(buf, 11);
    scratchReset(m);
    return;
  }
  let pos = 15;
  let neg = false;
  let n = val;
  if (n == 0) {
    store<u8>(buf + 15, 48);
    host_print(buf + 15, 1);
    scratchReset(m);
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
  scratchReset(m);
}

@unsafe
export function printChar(ch: i32): void {
  let m = scratchMark();
  let buf = scratchAlloc(1);
  store<u8>(buf, ch as u8);
  host_print(buf, 1);
  scratchReset(m);
}

export struct ThreadArena {
  base: usize;
  offset: usize;
  limit: usize;
  coreId: i32;
  _pad0: i32;
  _pad1: i64;
  _pad2: i64;
  _pad3: i64;
}

@unsafe
export function arenaInitThread(slotPtr: usize, basePtr: usize, byteCap: i32, coreId: i32): void {
  let ta = changetype<ThreadArena>(slotPtr);
  ta.base = basePtr;
  ta.offset = basePtr;
  ta.limit = basePtr + (byteCap as usize);
  ta.coreId = coreId;
  ta._pad0 = 0;
  ta._pad1 = 0;
  ta._pad2 = 0;
  ta._pad3 = 0;
}

@unsafe
export function arenaMarkThread(slotPtr: usize): usize {
  return changetype<ThreadArena>(slotPtr).offset;
}

@unsafe
export function arenaResetThread(slotPtr: usize, mark: usize): void {
  let ta = changetype<ThreadArena>(slotPtr);
  if (mark >= ta.base && mark <= ta.offset) {
    ta.offset = mark;
  }
}

@unsafe
export function arenaAllocThread(slotPtr: usize, bytes: i32): usize {
  let ta = changetype<ThreadArena>(slotPtr);
  let aligned = (ta.offset + 7) & ~7;
  let next = aligned + (bytes as usize);
  if (next < aligned || next > ta.limit) {
    oomAbort();
  }
  ta.offset = next;
  let p = aligned;
  while (p < next) {
    store<u8>(p, 0);
    p += 1;
  }
  return aligned;
}

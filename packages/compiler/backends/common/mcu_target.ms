// SPDX-License-Identifier: AGPL-3.0-or-later
// Embedded MCU target memory-map descriptors & CLI flag parsers.
import { alloc, sliceEq } from "../../stage0/arena";

export struct McuTarget {
  flashBase: i32;
  flashSize: i32;
  ramBase: i32;
  ramSize: i32;
  stackTop: i32;
  globalsBase: i32;
  globalsSize: i32;
  heapBase: i32;
  irqCount: i32;
  isFlashXip: i32;
}

@unsafe
export function parseHexOrDecI32(ptr: usize, len: i32): i32 {
  if (len <= 0) return 0;
  let i: i32 = 0;
  let neg: i32 = 0;
  if (load<u8>(ptr) == 45) {
    neg = 1;
    i = 1;
  }
  let val: i32 = 0;
  if (i + 2 <= len && load<u8>(ptr + (i as usize)) == 48 && (load<u8>(ptr + ((i + 1) as usize)) == 120 || load<u8>(ptr + ((i + 1) as usize)) == 88)) {
    i += 2;
    while (i < len) {
      let c: i32 = load<u8>(ptr + (i as usize)) as i32;
      let d: i32 = 0;
      if (c >= 48 && c <= 57) d = c - 48;
      else if (c >= 97 && c <= 102) d = 10 + (c - 97);
      else if (c >= 65 && c <= 70) d = 10 + (c - 65);
      else break;
      val = (val << 4) | d;
      i += 1;
    }
  } else {
    while (i < len) {
      let c: i32 = load<u8>(ptr + (i as usize)) as i32;
      if (c < 48 || c > 57) break;
      val = val * 10 + (c - 48);
      i += 1;
    }
  }
  return neg != 0 ? -val : val;
}

@unsafe
export function hasPrefix(buf: usize, len: i32, pat: ptr<u8>, patLen: i32): bool {
  if (len < patLen) return false;
  for (let i: i32 = 0; i < patLen; i++) {
    if (load<u8>(buf + (i as usize)) != pat[i]) return false;
  }
  return true;
}

export function mcuTargetNewThumbDefault(): usize {
  let ptr: usize = alloc(sizeof(McuTarget));
  let t: McuTarget = changetype<McuTarget>(ptr);
  t.flashBase = 0x00000000;
  t.flashSize = 0x00040000; // 256 KB
  t.ramBase = 0x20000000;
  t.ramSize = 0x00008000;   // 32 KB
  t.stackTop = 0x20008000;
  t.globalsBase = 0x20000100;
  t.globalsSize = 0x00000300;
  t.heapBase = 0x20000400;
  t.irqCount = 64;          // 16 core + 48 external NVIC IRQs
  t.isFlashXip = 1;
  return ptr;
}

export function mcuTargetNewRv32Default(isElf: i32): usize {
  let ptr: usize = alloc(sizeof(McuTarget));
  let t: McuTarget = changetype<McuTarget>(ptr);
  t.flashBase = isElf != 0 ? (0x80000000 as i32) : 0x00000000;
  t.flashSize = 0x00100000;
  t.ramBase = isElf != 0 ? (0x80000000 as i32) : 0x20000000;
  t.ramSize = 0x00100000;
  t.stackTop = isElf != 0 ? (0x80100000 as i32) : 0x20010000;
  t.globalsBase = t.ramBase + 0x0100;
  t.globalsSize = 0x00000F00;
  t.heapBase = t.ramBase + 0x1000;
  t.irqCount = 32;
  t.isFlashXip = 0;
  return ptr;
}

export function mcuTargetApplyPreset(tPtr: usize, namePtr: usize, nameLen: i32): bool {
  let t: McuTarget = changetype<McuTarget>(tPtr);
  if ((nameLen == 5 && sliceEq(namePtr, nameLen, "ra4m1" as ptr<u8> as usize, 5)) ||
      (nameLen == 6 && sliceEq(namePtr, nameLen, "uno-r4" as ptr<u8> as usize, 6))) {
    t.flashBase = 0x00004000;
    t.flashSize = 0x0003C000;
    t.ramBase = 0x20000000;
    t.ramSize = 0x00008000;
    t.stackTop = 0x20008000;
    t.globalsBase = 0x20000100;
    t.globalsSize = 0x00000300;
    t.heapBase = 0x20000400;
    t.irqCount = 48;
    t.isFlashXip = 1;
    return true;
  }
  if (nameLen == 7 && sliceEq(namePtr, nameLen, "stm32f4" as ptr<u8> as usize, 7)) {
    t.flashBase = 0x08000000;
    t.flashSize = 0x00100000;
    t.ramBase = 0x20000000;
    t.ramSize = 0x00020000; // 128 KB SRAM
    t.stackTop = 0x20020000;
    t.globalsBase = 0x20000100;
    t.globalsSize = 0x00000F00;
    t.heapBase = 0x20001000;
    t.irqCount = 98; // 16 core + 82 NVIC IRQs
    t.isFlashXip = 1;
    return true;
  }
  if (nameLen == 10 && sliceEq(namePtr, nameLen, "mps2-an386" as ptr<u8> as usize, 10)) {
    t.flashBase = 0x00000000;
    t.flashSize = 0x00400000;
    t.ramBase = 0x20000000;
    t.ramSize = 0x00008000;
    t.stackTop = 0x20008000;
    t.globalsBase = 0x20000100;
    t.globalsSize = 0x00000300;
    t.heapBase = 0x20000400;
    t.irqCount = 64;
    t.isFlashXip = 1;
    return true;
  }
  if (nameLen == 11 && sliceEq(namePtr, nameLen, "rp2350-rv32" as ptr<u8> as usize, 11)) {
    t.flashBase = 0x10000000;
    t.flashSize = 0x00400000;
    t.ramBase = 0x20000000;
    t.ramSize = 0x00082000;
    t.stackTop = 0x20080000;
    t.globalsBase = 0x20000100;
    t.globalsSize = 0x00000F00;
    t.heapBase = 0x20001000;
    t.irqCount = 64;
    t.isFlashXip = 1;
    return true;
  }
  if (nameLen == 7 && sliceEq(namePtr, nameLen, "esp32c3" as ptr<u8> as usize, 7)) {
    t.flashBase = 0x42000000;
    t.flashSize = 0x00400000;
    t.ramBase = 0x3FC80000;
    t.ramSize = 0x00060000;
    t.stackTop = 0x3FCE0000;
    t.globalsBase = 0x3FC80100;
    t.globalsSize = 0x00000F00;
    t.heapBase = 0x3FC81000;
    t.irqCount = 64;
    t.isFlashXip = 1;
    return true;
  }
  return false;
}

export function mcuTargetParseFlag(tPtr: usize, argBuf: usize, al: i32): bool {
  let t: McuTarget = changetype<McuTarget>(tPtr);
  if (hasPrefix(argBuf, al, "--target=" as ptr<u8>, 9)) {
    return mcuTargetApplyPreset(tPtr, argBuf + 9, al - 9);
  }
  if (hasPrefix(argBuf, al, "--flash-base=" as ptr<u8>, 13)) {
    t.flashBase = parseHexOrDecI32(argBuf + 13, al - 13);
    t.isFlashXip = 1;
    return true;
  }
  if (hasPrefix(argBuf, al, "--ram-base=" as ptr<u8>, 11)) {
    t.ramBase = parseHexOrDecI32(argBuf + 11, al - 11);
    t.stackTop = t.ramBase + t.ramSize;
    t.globalsBase = t.ramBase + 0x0100;
    t.heapBase = t.globalsBase + t.globalsSize;
    return true;
  }
  if (hasPrefix(argBuf, al, "--ram-size=" as ptr<u8>, 11)) {
    t.ramSize = parseHexOrDecI32(argBuf + 11, al - 11);
    t.stackTop = t.ramBase + t.ramSize;
    return true;
  }
  if (hasPrefix(argBuf, al, "--globals-size=" as ptr<u8>, 15)) {
    t.globalsSize = parseHexOrDecI32(argBuf + 15, al - 15);
    t.heapBase = t.globalsBase + t.globalsSize;
    return true;
  }
  if (hasPrefix(argBuf, al, "--irq-count=" as ptr<u8>, 12)) {
    let n: i32 = parseHexOrDecI32(argBuf + 12, al - 12);
    if (n >= 16 && n <= 128) t.irqCount = n;
    return true;
  }
  return false;
}

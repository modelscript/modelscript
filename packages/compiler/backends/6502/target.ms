// SPDX-License-Identifier: AGPL-3.0-or-later
// 6502 target memory-map presets & CLI flag parser (6502-sim, C64, NES, ROM).
import { alloc, sliceEq } from "../../stage0/arena";
import { hasPrefix, parseHexOrDecI32 } from "../common/mcu_target";

export const MOS_PRESET_SIM: i32 = 0;
export const MOS_PRESET_C64: i32 = 1;
export const MOS_PRESET_NES: i32 = 2;
export const MOS_PRESET_ROM: i32 = 3;

export struct Mos6502Target {
  preset: i32;
  org: i32;         // Load / origin address of emitted code
  ramBase: i32;
  ramSize: i32;
  stackTop: i32;
  heapBase: i32;    // If 0, placed immediately after code+data
  zpBase: i32;      // Start of 42-byte Zero-Page ABI block
  ioPutcAddr: i32;  // MMIO putc address (sim/rom) or KERNAL CHROUT (c64)
  ioExitAddr: i32;  // MMIO exit address (sim)
  romSize: i32;     // For ROM / NES PRG-ROM padding (e.g. 32768)
  mirrorV: i32;     // NES iNES flags6 bit 0: 0 = horizontal, 1 = vertical
}

export function mos6502TargetNewDefault(): usize {
  let ptr: usize = alloc(sizeof(Mos6502Target));
  let t: Mos6502Target = changetype<Mos6502Target>(ptr);
  t.preset = MOS_PRESET_SIM;
  t.org = 0x0200;
  t.ramBase = 0x0200;
  t.ramSize = 0xDE00;
  t.stackTop = 0xDF00;
  t.heapBase = 0; // auto after image
  t.zpBase = 0x20;
  t.ioPutcAddr = 0xFFF0;
  t.ioExitAddr = 0xFFF1;
  t.romSize = 0;
  t.mirrorV = 0;
  return ptr;
}

export function mos6502TargetApplyPreset(tPtr: usize, namePtr: usize, nameLen: i32): bool {
  let t: Mos6502Target = changetype<Mos6502Target>(tPtr);
  if (nameLen == 8 && sliceEq(namePtr, nameLen, "6502-sim" as ptr<u8> as usize, 8)) {
    t.preset = MOS_PRESET_SIM;
    t.org = 0x0200;
    t.ramBase = 0x0200;
    t.ramSize = 0xDE00;
    t.stackTop = 0xDF00;
    t.heapBase = 0;
    t.zpBase = 0x20;
    t.ioPutcAddr = 0xFFF0;
    t.ioExitAddr = 0xFFF1;
    t.romSize = 0;
    return true;
  }
  if (nameLen == 3 && sliceEq(namePtr, nameLen, "c64" as ptr<u8> as usize, 3)) {
    t.preset = MOS_PRESET_C64;
    t.org = 0x0801; // BASIC start + SYS stub
    t.ramBase = 0x0801;
    t.ramSize = 0xC7FF;
    t.stackTop = 0xCF00;
    t.heapBase = 0;
    t.zpBase = 0x22; // safe BASIC/KERNAL ZP range ($22..$4B)
    t.ioPutcAddr = 0xFFD2; // KERNAL CHROUT
    t.ioExitAddr = 0;
    t.romSize = 0;
    return true;
  }
  if (nameLen == 3 && sliceEq(namePtr, nameLen, "nes" as ptr<u8> as usize, 3)) {
    t.preset = MOS_PRESET_NES;
    t.org = 0x8000;
    t.ramBase = 0x0200;
    t.ramSize = 0x0600;
    t.stackTop = 0x0800;
    t.heapBase = 0x0300;
    t.zpBase = 0x10;
    t.ioPutcAddr = 0x4018; // optional test MMIO
    t.ioExitAddr = 0x4019;
    t.romSize = 32768;
    return true;
  }
  if (nameLen == 8 && sliceEq(namePtr, nameLen, "6502-rom" as ptr<u8> as usize, 8)) {
    t.preset = MOS_PRESET_ROM;
    t.org = 0x8000;
    t.ramBase = 0x0200;
    t.ramSize = 0x3E00;
    t.stackTop = 0x4000;
    t.heapBase = 0x0200;
    t.zpBase = 0x20;
    t.ioPutcAddr = 0x5000;
    t.ioExitAddr = 0x5001;
    t.romSize = 32768;
    return true;
  }
  return false;
}

export function mos6502TargetParseFlag(tPtr: usize, argBuf: usize, al: i32): bool {
  let t: Mos6502Target = changetype<Mos6502Target>(tPtr);
  if (hasPrefix(argBuf, al, "--target=" as ptr<u8>, 9)) {
    return mos6502TargetApplyPreset(tPtr, argBuf + 9, al - 9);
  }
  if (hasPrefix(argBuf, al, "--org=" as ptr<u8>, 6)) {
    t.org = parseHexOrDecI32(argBuf + 6, al - 6) & 0xFFFF;
    return true;
  }
  if (hasPrefix(argBuf, al, "--zp-base=" as ptr<u8>, 10)) {
    t.zpBase = parseHexOrDecI32(argBuf + 10, al - 10) & 0xFF;
    return true;
  }
  if (hasPrefix(argBuf, al, "--stack-top=" as ptr<u8>, 12)) {
    t.stackTop = parseHexOrDecI32(argBuf + 12, al - 12) & 0xFFFF;
    return true;
  }
  if (hasPrefix(argBuf, al, "--heap-base=" as ptr<u8>, 12)) {
    t.heapBase = parseHexOrDecI32(argBuf + 12, al - 12) & 0xFFFF;
    return true;
  }
  if (hasPrefix(argBuf, al, "--putc-addr=" as ptr<u8>, 12)) {
    t.ioPutcAddr = parseHexOrDecI32(argBuf + 12, al - 12) & 0xFFFF;
    return true;
  }
  if (hasPrefix(argBuf, al, "--exit-addr=" as ptr<u8>, 12)) {
    t.ioExitAddr = parseHexOrDecI32(argBuf + 12, al - 12) & 0xFFFF;
    return true;
  }
  if (hasPrefix(argBuf, al, "--mirror=v" as ptr<u8>, 10)) {
    t.mirrorV = 1;
    return true;
  }
  if (hasPrefix(argBuf, al, "--mirror=h" as ptr<u8>, 10)) {
    t.mirrorV = 0;
    return true;
  }
  return false;
}

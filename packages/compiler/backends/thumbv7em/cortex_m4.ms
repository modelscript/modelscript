// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal ARM Cortex-M4F (ARMv7E-M Thumb-2) ELF32 target (EM_ARM = 40, vaddr = 0x00000000).
// Compatible with QEMU `mps2-an386` (`-kernel`), Renesas RA4M1 (Arduino Uno R4), and STM32F4.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf, bufLen } from "../../src/buf";
import { verifyRtosConstraints, verifyStaticStackAndPins } from "../../src/passes/verify-requires";
import { emitElf32WithDebug } from "../common/elf";
import { McuTarget, mcuTargetApplyPreset, mcuTargetNewThumbDefault, mcuTargetParseFlag } from "../common/mcu_target";
import {
  createThumbState,
  emitThumbFunctions,
  emitThumbGlobalInits,
  emitTMovImm32,
  newTBuf,
  patchThumbFixups,
  prepareThumbProgram,
  tLen,
  tPatch16,
  TState,
  tU16,
  tU32,
  tU32Word,
} from "./codegen";

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  // Default: "firmware_m4.elf" (15 bytes)
  store<u8>(outPath + 0, 102);  store<u8>(outPath + 1, 105);  store<u8>(outPath + 2, 114);
  store<u8>(outPath + 3, 109);  store<u8>(outPath + 4, 119);  store<u8>(outPath + 5, 97);
  store<u8>(outPath + 6, 114);  store<u8>(outPath + 7, 101);  store<u8>(outPath + 8, 95);
  store<u8>(outPath + 9, 109);  store<u8>(outPath + 10, 52);  store<u8>(outPath + 11, 46);
  store<u8>(outPath + 12, 101); store<u8>(outPath + 13, 108); store<u8>(outPath + 14, 102);
  let outLen: i32 = 15;
  let isRa4m1: i32 = 0;
  let noVerify: i32 = 0;
  let emitBin: i32 = 0;
  let tPtr: usize = mcuTargetNewThumbDefault();
  let flag: usize = alloc(64);
  let ai: i32 = 1;
  while (ai < argc) {
    let fl: i32 = host_arg_get(ai, flag, 64);
    if (fl == 2 && load<u8>(flag) == 45 && load<u8>(flag + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (fl == 7 && sliceEq(flag, fl, "--ra4m1", 7)) {
      isRa4m1 = 1;
      emitBin = 1;
      mcuTargetApplyPreset(tPtr, "ra4m1" as ptr<u8> as usize, 5);
    } else if (fl == 5 && sliceEq(flag, fl, "--bin", 5)) {
      emitBin = 1;
    } else if (fl == 11 && sliceEq(flag, fl, "--no-verify", 11)) {
      noVerify = 1;
    } else {
      mcuTargetParseFlag(tPtr, flag, fl);
    }
    ai += 1;
  }

  let tgt: McuTarget = changetype<McuTarget>(tPtr);
  let flashBase: i32 = tgt.flashBase;
  let progPtr: usize = prepareThumbProgram(inPath, inLen);
  if (progPtr == 0) return 1;
  if (isRa4m1 != 0 && noVerify == 0) {
    if (verifyRtosConstraints(progPtr) > 0 || verifyStaticStackAndPins(progPtr, 4096) > 0) {
      return 1;
    }
  }
  let code: usize = newTBuf(65536);

  // Cortex-M4 Vector Table (16 core + external NVIC IRQs = tgt.irqCount vectors)
  // [0]: Initial MSP = tgt.stackTop
  tU32Word(code, tgt.stackTop);
  // [1..irqCount-1]: Reset_Handler, fault/SysTick, and NVIC IRQs (patched after function emit)
  for (let vi: i32 = 1; vi < tgt.irqCount; vi++) tU32Word(code, 0);

  // Default_Handler: wfi; b -2
  let defaultOff: i32 = tLen(code);
  tU16(code, 0xBF30); // wfi
  tU16(code, 0xE7FD); // b.n -2

  // Reset_Handler (Thumb):
  let resetOff: i32 = tLen(code);
  // Clear PSP = 0 so initial PendSV entry from MSP does not touch uninitialized PSP
  tU16(code, 0x2000); // movs r0, #0
  tU32(code, 0xF380, 0x8809); // msr psp, r0
  // Enable CP10/CP11 FPU in SCB->CPACR (0xE000ED88 |= 0x00F00000)
  emitTMovImm32(code, 0, 0xE000ED88 as i32);
  tU16(code, 0x6801); // ldr r1, [r0]
  emitTMovImm32(code, 2, 0x00F00000);
  tU16(code, 0x4311); // orrs r1, r2
  tU16(code, 0x6001); // str r1, [r0]
  tU32(code, 0xF3BF, 0x8F4F); // dsb sy
  tU32(code, 0xF3BF, 0x8F6F); // isb sy

  if (flashBase != 0) {
    // Relocate SCB->VTOR (0xE000ED08) = flashBase
    emitTMovImm32(code, 0, 0xE000ED08 as i32);
    emitTMovImm32(code, 1, flashBase);
    tU16(code, 0x6001); // str r1, [r0]
    tU32(code, 0xF3BF, 0x8F4F); // dsb sy
    tU32(code, 0xF3BF, 0x8F6F); // isb sy
  }

  // Zero SRAM globals (tgt.globalsBase .. tgt.globalsBase + tgt.globalsSize)
  emitTMovImm32(code, 0, tgt.globalsBase);
  emitTMovImm32(code, 1, tgt.globalsBase + tgt.globalsSize);
  tU16(code, 0x2200); // movs r2, #0
  tU16(code, 0x6002); // str r2, [r0]
  tU16(code, 0x3004); // adds r0, #4
  tU16(code, 0x4288); // cmp r0, r1
  tU16(code, 0xD3FB); // blo -10

  // Init bump pointer at tgt.ramBase = tgt.heapBase
  emitTMovImm32(code, 0, tgt.ramBase);
  emitTMovImm32(code, 1, tgt.heapBase);
  tU16(code, 0x6001); // [tgt.ramBase] = tgt.heapBase

  let stPtr: usize = createThumbState(progPtr, code);
  let st: TState = changetype<TState>(stPtr);
  emitThumbGlobalInits(st);

  // Call main()
  let startCallPatch: i32 = tLen(code);
  tU32(code, 0xF000, 0xD000); // bl main

  // Halt cleanly after main returns
  tU16(code, 0xBF30); // wfi
  tU16(code, 0xE7FD); // b.n -2

  let mainIdx: i32 = emitThumbFunctions(progPtr, st);

  // Patch vector table entries (flashBase + offset | 1 for Thumb mode)
  let resetThumb: i32 = (flashBase + resetOff) | 1;
  let defThumb: i32 = (flashBase + defaultOff) | 1;
  tPatch16(code, 4, resetThumb & 0xFFFF);
  tPatch16(code, 6, (resetThumb >> 16) & 0xFFFF);
  for (let vi: i32 = 2; vi < tgt.irqCount; vi++) {
    let vecThumb: i32 = defThumb;
    if (vi < 128) {
      let irqFn: i32 = load<i32>(st.irqFnIndices + ((vi * 4) as usize));
      if (irqFn >= 0) {
        let irqOff: i32 = load<i32>(st.fnOffsets + ((irqFn * 4) as usize));
        vecThumb = (flashBase + irqOff) | 1;
      }
    }
    tPatch16(code, vi * 4, vecThumb & 0xFFFF);
    tPatch16(code, vi * 4 + 2, (vecThumb >> 16) & 0xFFFF);
  }

  patchThumbFixups(code, st, startCallPatch, mainIdx, flashBase, tgt.ramBase, tgt.globalsBase);

  let codeLen: i32 = tLen(code);
  if (emitBin != 0) {
    host_write_file(outPath, outLen, changetype<Buf>(code).data as usize, codeLen);
    return 0;
  }
  let elf: usize = emitElf32WithDebug(
    code,
    2,              // ET_EXEC
    40,             // EM_ARM
    resetThumb,     // e_entry (flashBase + Reset_Handler | 1)
    flashBase,      // p_vaddr = p_paddr (Flash base)
    0x1000,         // file offset
    codeLen,
    5,              // PF_R | PF_X
    progPtr,
    st.fnOffsets,
    1,              // isThumb
    inPath,
    inLen
  );
  host_write_file(outPath, outLen, changetype<Buf>(elf).data as usize, bufLen(elf));
  return 0;
}

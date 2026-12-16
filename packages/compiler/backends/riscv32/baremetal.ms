// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal RISC-V 32-bit (RV32IM) flat binary target for MCUs (RP2350, ESP32-C3/C6, CH32V).
// Sets SP=0x20010000 (SRAM top), initializes PC-relative bump heap, calls `main()`, then loops (`wfi`).
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf } from "../../src/buf";
import { McuTarget, mcuTargetNewRv32Default, mcuTargetParseFlag } from "../common/mcu_target";
import {
  addRFixup,
  createRiscv32State,
  emitRiscv32Functions,
  newRBuf,
  patchRiscv32CallsAndStrings,
  prepareRv32ProgramMode,
  rByte,
  RFixup,
  rLen,
  rPatchAuipcAddi,
  rPatchJ,
  RState,
  rU32,
} from "./codegen";

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  // Default: "firmware.bin" (12 bytes)
  store<u8>(outPath + 0, 102); store<u8>(outPath + 1, 105); store<u8>(outPath + 2, 114);
  store<u8>(outPath + 3, 109); store<u8>(outPath + 4, 119); store<u8>(outPath + 5, 97);
  store<u8>(outPath + 6, 114); store<u8>(outPath + 7, 101); store<u8>(outPath + 8, 46);
  store<u8>(outPath + 9, 98);  store<u8>(outPath + 10, 105); store<u8>(outPath + 11, 110);
  let outLen: i32 = 12;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let tPtr: usize = mcuTargetNewRv32Default(0);
  let argBuf: usize = alloc(512);
  let ai: i32 = 1;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (al == 15 && sliceEq(argBuf, al, "--strict-memory" as usize, 15)) {
      strictMem = true;
    } else if (al == 13 && sliceEq(argBuf, al, "--safe-memory" as usize, 13)) {
      safeMem = true;
      strictMem = true;
    } else if (al == 21 && sliceEq(argBuf, al, "--strict-memory=sound" as usize, 21)) {
      safeMem = true;
      strictMem = true;
    } else {
      mcuTargetParseFlag(tPtr, argBuf, al);
    }
    ai += 1;
  }

  let tgt: McuTarget = changetype<McuTarget>(tPtr);
  let progPtr: usize = prepareRv32ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;
  let b: usize = newRBuf(65536);

  // _start at offset 0: park secondary harts (mhartid != 0) polling 16B mailbox at (stackTop - 0x1000)
  // Mailbox layout: [0]=entryPc (non-zero wakes), [4]=sp, [8]=arg0
  let mbAddr: i32 = tgt.stackTop - 0x1000;
  let mbUpper: i32 = (mbAddr + 0x800) >> 12;
  let mbLower: i32 = mbAddr - (mbUpper << 12);
  rU32(b, 0xF14022F3 as i32); // csrr t0, mhartid
  rU32(b, 0x02028263);        // beqz t0, +36 (Hart 0 continues below)
  rU32(b, (mbUpper << 12) | (7 << 7) | 0x37); // lui t2, mbUpper
  rU32(b, ((mbLower & 0xFFF) << 20) | (7 << 15) | (7 << 7) | 0x13); // addi t2, t2, mbLower
  rU32(b, 0x0330000F);        // fence iorw, iorw (mailbox poll loop)
  rU32(b, 0x0003A303);        // lw t1, 0(t2)
  rU32(b, 0xFE030CE3 as i32); // beqz t1, -8
  rU32(b, 0x0043A103);        // lw sp, 4(t2)
  rU32(b, 0x0083A503);        // lw a0, 8(t2)
  rU32(b, 0x00030067);        // jalr zero, t1, 0

  // Hart 0: set SP = tgt.stackTop (lui + addi)
  let spUpper: i32 = (tgt.stackTop + 0x800) >> 12;
  let spLower: i32 = tgt.stackTop - (spUpper << 12);
  rU32(b, (spUpper << 12) | (2 << 7) | 0x37); // lui sp, spUpper
  if (spLower != 0) {
    rU32(b, ((spLower & 0xFFF) << 20) | (2 << 15) | (0 << 12) | (2 << 7) | 0x13); // addi sp, sp, spLower
  }
  let heapAuipcPatch: i32 = -1;
  let bumpAuipcPatch: i32 = -1;
  if (tgt.isFlashXip != 0) {
    // Flash-XIP MCU: zero SRAM globals [globalsBase .. globalsBase + globalsSize), init bump ptr in SRAM
    let gbUpper: i32 = (tgt.globalsBase + 0x800) >> 12;
    let gbLower: i32 = tgt.globalsBase - (gbUpper << 12);
    rU32(b, (gbUpper << 12) | (5 << 7) | 0x37); // lui t0, gbUpper
    rU32(b, ((gbLower & 0xFFF) << 20) | (5 << 15) | (5 << 7) | 0x13); // addi t0, t0, gbLower
    let geAddr: i32 = tgt.globalsBase + tgt.globalsSize;
    let geUpper: i32 = (geAddr + 0x800) >> 12;
    let geLower: i32 = geAddr - (geUpper << 12);
    rU32(b, (geUpper << 12) | (6 << 7) | 0x37); // lui t1, geUpper
    rU32(b, ((geLower & 0xFFF) << 20) | (6 << 15) | (6 << 7) | 0x13); // addi t1, t1, geLower
    // loop: sw zero, 0(t0); addi t0, t0, 4; bltu t0, t1, -8
    rU32(b, (0 << 20) | (5 << 15) | (2 << 12) | 0x23); // sw zero, 0(t0)
    rU32(b, (4 << 20) | (5 << 15) | (5 << 7) | 0x13); // addi t0, t0, 4
    rU32(b, 0xFE62ECE3 as i32); // bltu t0, t1, -8
  } else {
    // RAM-loaded flat binary: PC-relative __bm_heap & __bm_bump
    heapAuipcPatch = rLen(b);
    rU32(b, 0x00000297);
    rU32(b, 0x00028293);
    bumpAuipcPatch = rLen(b);
    rU32(b, 0x00000317);
    rU32(b, 0x00030313);
    rU32(b, 0x00532023); // sw t0, 0(t1)
  }
  // Optional mtvec setup (patched if @interrupt handler exists, else nop)
  let mtvecPatch: i32 = rLen(b);
  rU32(b, 0x00000297); // auipc t0, 0
  rU32(b, 0x00028293); // addi t0, t0, 0
  rU32(b, 0x30529073); // csrw mtvec, t0
  // jal ra, main
  let startCallPatch: i32 = rLen(b);
  rU32(b, 0x000000EF);
  // wfi; j -4
  rU32(b, 0x10500073);
  rU32(b, 0xFFDFF06F);

  let stPtr: usize = createRiscv32State(progPtr, b);
  let st: RState = changetype<RState>(stPtr);
  if (bumpAuipcPatch >= 0) {
    st.bumpFixups = addRFixup(st.bumpFixups, bumpAuipcPatch, 0);
  }

  let mainIdx: i32 = emitRiscv32Functions(progPtr, st);
  if (st.trapFnIdx >= 0) {
    let trapOff: i32 = load<i32>(st.fnOffsets + ((st.trapFnIdx * 4) as usize));
    rPatchAuipcAddi(b, mtvecPatch, trapOff);
  } else {
    let bData: usize = changetype<Buf>(b).data as usize;
    store<i32>(bData + ((mtvecPatch + 8) as usize), 0x00000013); // nop
  }
  patchRiscv32CallsAndStrings(b, st, startCallPatch, mainIdx);

  if (tgt.isFlashXip == 0) {
    while ((rLen(b) & 3) != 0) rByte(b, 0);
    let bumpOff: i32 = rLen(b);
    rU32(b, 0);
    let heapOff: i32 = rLen(b);

    rPatchAuipcAddi(b, heapAuipcPatch, heapOff);
    let bf: usize = st.bumpFixups;
    while (bf != 0) {
      let fx: RFixup = changetype<RFixup>(bf);
      rPatchAuipcAddi(b, fx.patchOffset, bumpOff);
      bf = fx.next;
    }
  }

  host_write_file(outPath, outLen, changetype<Buf>(b).data as usize, rLen(b));
  return 0;
}

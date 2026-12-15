// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal RISC-V 32-bit (RV32IM) ELF32 target (EM_RISCV = 243, PT_LOAD at 0x80000000).
// Loadable directly by qemu-system-riscv32 -kernel, OpenOCD, and probe-rs.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf, bufLen } from "../../src/buf";
import { emitElf32WithDebug } from "../common/elf";
import {
  addRFixup,
  createRiscv32State,
  emitRiscv32Functions,
  patchRiscv32CallsAndStrings,
  prepareRv32ProgramMode,
  RFixup,
  rLen,
  rPatchAuipcAddi,
  RState,
} from "./codegen";

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  // Default: "firmware.elf" (12 bytes)
  store<u8>(outPath + 0, 102); store<u8>(outPath + 1, 105); store<u8>(outPath + 2, 114);
  store<u8>(outPath + 3, 109); store<u8>(outPath + 4, 119); store<u8>(outPath + 5, 97);
  store<u8>(outPath + 6, 114); store<u8>(outPath + 7, 101); store<u8>(outPath + 8, 46);
  store<u8>(outPath + 9, 101); store<u8>(outPath + 10, 108); store<u8>(outPath + 11, 102);
  let outLen: i32 = 12;
  let strictMem: bool = false;
  let safeMem: bool = false;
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
    }
    ai += 1;
  }

  let progPtr: usize = prepareRv32ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;
  let code: usize = newRBuf(65536);

  // _start at 0x80000000: lui sp, 0x80100 (SP = 0x80100000)
  rU32(code, 0x80100137);
  let heapAuipcPatch: i32 = rLen(code);
  rU32(code, 0x00000297);
  rU32(code, 0x00028293);
  let bumpAuipcPatch: i32 = rLen(code);
  rU32(code, 0x00000317);
  rU32(code, 0x00030313);
  rU32(code, 0x00532023);
  let startCallPatch: i32 = rLen(code);
  rU32(code, 0x000000EF);
  rU32(code, 0x10500073); // wfi
  rU32(code, 0xFFDFF06F); // j -4

  let stPtr: usize = createRiscv32State(progPtr, code);
  let st: RState = changetype<RState>(stPtr);
  st.bumpFixups = addRFixup(st.bumpFixups, bumpAuipcPatch, 0);

  let mainIdx: i32 = emitRiscv32Functions(progPtr, st);
  patchRiscv32CallsAndStrings(code, st, startCallPatch, mainIdx);

  while ((rLen(code) & 3) != 0) rByte(code, 0);
  let bumpOff: i32 = rLen(code);
  rU32(code, 0);
  let heapOff: i32 = rLen(code);

  rPatchAuipcAddi(code, heapAuipcPatch, heapOff);
  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: RFixup = changetype<RFixup>(bf);
    rPatchAuipcAddi(code, fx.patchOffset, bumpOff);
    bf = fx.next;
  }

  let codeLen: i32 = rLen(code);
  let fileAlignOff: i32 = 0x100;
  let vaddr: i32 = 0x80000000 as i32;
  let elf: usize = emitElf32WithDebug(
    code,
    2,
    243,
    vaddr,
    vaddr,
    fileAlignOff,
    codeLen + 65536,
    7,
    progPtr,
    st.fnOffsets,
    0,
    inPath,
    inLen
  );

  host_write_file(outPath, outLen, changetype<Buf>(elf).data as usize, bufLen(elf));
  return 0;
}

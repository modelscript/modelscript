// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux AArch64 ELF64 executable target (`--target=aarch64-linux`, EM_AARCH64 = 183).
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf } from "../../src/buf";
import { emitElf64SingleLoad } from "../common/elf";
import {
  addAFixup,
  AFixup,
  aByte,
  aLen,
  aPatchAdr21,
  AState,
  aU32,
  aU64,
  createAArch64State,
  emitAArch64Functions,
  newABuf,
  patchAArch64CallsAndStrings,
  prepareA64ProgramMode,
} from "./codegen";

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  let defOut: ptr<u8> = "a.out" as ptr<u8>;
  for (let i: i32 = 0; i < 5; i++) store<u8>(outPath + i, defOut[i]);
  let outLen: i32 = 5;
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

  let progPtr: usize = prepareA64ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;
  let code: usize = newABuf(65536);

  // _start: init bump heap, call main(), then Linux sys_exit (x8 = 93, svc #0)
  let heapAdrPatch: i32 = aLen(code);
  aU32(code, 0x10000000); // adr x0, __heap
  let bumpAdrPatch: i32 = aLen(code);
  aU32(code, 0x10000001); // adr x1, __bump
  aU32(code, 0xF9000020); // str x0, [x1]
  let startCallPatch: i32 = aLen(code);
  aU32(code, 0x94000000); // bl main
  aU32(code, 0xD2800BA8); // mov x8, #93 (sys_exit)
  aU32(code, 0xD4000001); // svc #0

  let stPtr: usize = createAArch64State(progPtr, code);
  let st: AState = changetype<AState>(stPtr);
  st.bumpFixups = addAFixup(st.bumpFixups, bumpAdrPatch, 0);

  let mainIdx: i32 = emitAArch64Functions(progPtr, st);
  patchAArch64CallsAndStrings(code, st, startCallPatch, mainIdx);

  while ((aLen(code) & 7) != 0) aByte(code, 0);
  let bumpOff: i32 = aLen(code);
  aU64(code, 0, 0);
  let heapOff: i32 = aLen(code);

  aPatchAdr21(code, heapAdrPatch, heapOff);
  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: AFixup = changetype<AFixup>(bf);
    aPatchAdr21(code, fx.patchOffset, bumpOff);
    bf = fx.next;
  }

  let codeLen: i32 = aLen(code);
  let elf: usize = emitElf64SingleLoad(code, 2, 183, 0, 0, 0, 0x401000, 0x401000, 0x1000, codeLen + 0x100000, 7);
  host_write_file(outPath, outLen, changetype<Buf>(elf).data as usize, aLen(elf));
  return 0;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// UEFI AArch64 PE32+ EFI Application target (ARM64, Machine = 0xAA64, Subsystem = 10).
// Entry point receives (x0 = ImageHandle, x1 = SystemTable) per AAPCS64.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf } from "../../src/buf";
import { emitUefiPe32Plus } from "../common/pe";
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
  // Default: "BOOTAA64.EFI" (12 bytes)
  store<u8>(outPath + 0, 66);  store<u8>(outPath + 1, 79);  store<u8>(outPath + 2, 79);
  store<u8>(outPath + 3, 84);  store<u8>(outPath + 4, 65);  store<u8>(outPath + 5, 65);
  store<u8>(outPath + 6, 54);  store<u8>(outPath + 7, 52);  store<u8>(outPath + 8, 46);
  store<u8>(outPath + 9, 69);  store<u8>(outPath + 10, 70); store<u8>(outPath + 11, 73);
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

  let progPtr: usize = prepareA64ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;
  let textBuf: usize = newABuf(65536);

  // efi_main(x0 = ImageHandle, x1 = SystemTable) at .text RVA 0x1000
  aU32(textBuf, 0xA9BF7BFD); // stp x29, x30, [sp, #-16]!
  aU32(textBuf, 0x910003FD); // mov x29, sp
  let heapAdrPatch: i32 = aLen(textBuf);
  aU32(textBuf, 0x10000009); // adr x9, __uefi_heap
  let bumpAdrPatch: i32 = aLen(textBuf);
  aU32(textBuf, 0x1000000A); // adr x10, __uefi_bump
  aU32(textBuf, 0xF9000149); // str x9, [x10]
  // x0 & x1 still hold ImageHandle & SystemTable!
  let startCallPatch: i32 = aLen(textBuf);
  aU32(textBuf, 0x94000000); // bl main
  aU32(textBuf, 0xA8C17BFD); // ldp x29, x30, [sp], #16
  aU32(textBuf, 0xD65F03C0); // ret

  let stPtr: usize = createAArch64State(progPtr, textBuf);
  let st: AState = changetype<AState>(stPtr);
  st.bumpFixups = addAFixup(st.bumpFixups, bumpAdrPatch, 0);

  let mainIdx: i32 = emitAArch64Functions(progPtr, st);
  patchAArch64CallsAndStrings(textBuf, st, startCallPatch, mainIdx);

  while ((aLen(textBuf) & 7) != 0) aByte(textBuf, 0);
  let bumpOff: i32 = aLen(textBuf);
  aU64(textBuf, 0, 0);
  let heapOff: i32 = aLen(textBuf);

  aPatchAdr21(textBuf, heapAdrPatch, heapOff);
  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: AFixup = changetype<AFixup>(bf);
    aPatchAdr21(textBuf, fx.patchOffset, bumpOff);
    bf = fx.next;
  }

  let pe: usize = emitUefiPe32Plus(textBuf, 0xAA64);
  host_write_file(outPath, outLen, changetype<Buf>(pe).data as usize, aLen(pe));
  return 0;
}

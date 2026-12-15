// SPDX-License-Identifier: AGPL-3.0-or-later
// UEFI x86-64 PE32+ EFI Application target (64-bit Long Mode, Subsystem = 10, zero DLL imports).
// Entry point receives (rcx = ImageHandle, rdx = SystemTable) per Microsoft x64 ABI.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf, bufLen } from "../../src/buf";
import { emitUefiPe32Plus } from "../common/pe";
import {
  ABI_WIN64,
  addFixup,
  createX64State,
  emitX64Functions,
  Fixup,
  newXBuf,
  patchX64CallsAndStrings,
  prepareX64ProgramMode,
  xByte,
  xLen,
  xPatch32,
  XState,
  xU64,
} from "./codegen";

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  // Default: "BOOTX64.EFI" (11 bytes)
  store<u8>(outPath + 0, 66);  store<u8>(outPath + 1, 79);  store<u8>(outPath + 2, 79);
  store<u8>(outPath + 3, 84);  store<u8>(outPath + 4, 88);  store<u8>(outPath + 5, 54);
  store<u8>(outPath + 6, 52);  store<u8>(outPath + 7, 46);  store<u8>(outPath + 8, 69);
  store<u8>(outPath + 9, 70);  store<u8>(outPath + 10, 73);
  let outLen: i32 = 11;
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

  let progPtr: usize = prepareX64ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;
  let textBuf: usize = newXBuf(65536);

  // efi_main(rcx = ImageHandle, rdx = SystemTable) at .text RVA 0x1000
  // Reserve 32B shadow space + 8B alignment (rsp is 16n+8 on entry -> 16n after sub 40)
  xByte(textBuf, 0x48); xByte(textBuf, 0x83); xByte(textBuf, 0xec); xByte(textBuf, 0x28); // sub rsp, 40
  xByte(textBuf, 0x48); xByte(textBuf, 0x8d); xByte(textBuf, 0x05); // lea rax, [rip + __uefi_heap]
  let heapLeaPatch: i32 = xLen(textBuf); xU32(textBuf, 0);
  xByte(textBuf, 0x48); xByte(textBuf, 0x89); xByte(textBuf, 0x05); // mov [rip + __uefi_bump], rax
  let startBumpPatch: i32 = xLen(textBuf); xU32(textBuf, 0);
  // rcx & rdx still hold ImageHandle & SystemTable!
  xByte(textBuf, 0xe8); // call main(ImageHandle, SystemTable)
  let startCallPatch: i32 = xLen(textBuf); xU32(textBuf, 0);
  xByte(textBuf, 0x48); xByte(textBuf, 0x83); xByte(textBuf, 0xc4); xByte(textBuf, 0x28); // add rsp, 40
  xByte(textBuf, 0xc3); // ret (returns EFI_STATUS in rax)

  let stPtr: usize = createX64State(progPtr, textBuf);
  let st: XState = changetype<XState>(stPtr);
  st.abi = ABI_WIN64;
  st.bumpFixups = addFixup(st.bumpFixups, startBumpPatch, 0);

  let mainWasmIdx: i32 = emitX64Functions(progPtr, st);
  patchX64CallsAndStrings(textBuf, st, startCallPatch, mainWasmIdx);

  while ((xLen(textBuf) & 7) != 0) xByte(textBuf, 0);
  let bumpOff: i32 = xLen(textBuf); xU64(textBuf, 0, 0);
  let heapOff: i32 = xLen(textBuf);

  xPatch32(textBuf, heapLeaPatch, heapOff - (heapLeaPatch + 4));
  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: Fixup = changetype<Fixup>(bf);
    xPatch32(textBuf, fx.patchOffset, bumpOff - (fx.patchOffset + 4));
    bf = fx.next;
  }

  let pe: usize = emitUefiPe32Plus(textBuf, 0x8664);
  host_write_file(outPath, outLen, changetype<Buf>(pe).data as usize, bufLen(pe));
  return 0;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 flat binary target (freestanding, zero OS / zero libc).
// Entry at offset 0 initializes RIP-relative bump heap, calls `main()`, then halts (`cli; hlt`).
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf } from "../../src/buf";
import {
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
  xU32,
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
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 98); store<u8>(outPath + 5, 105); store<u8>(outPath + 6, 110);
  let outLen: i32 = 7;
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
  let b: usize = newXBuf(65536);

  // _start at offset 0: lea rax, [rip + __bm_heap]; mov [rip + __bm_bump], rax; call main; cli; hlt; jmp -2
  xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x05); // lea rax, [rip + rel32(__bm_heap)]
  let heapLeaPatch: i32 = xLen(b); xU32(b, 0);
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x05); // mov [rip + rel32(__bm_bump)], rax
  let startBumpPatch: i32 = xLen(b); xU32(b, 0);
  xByte(b, 0xe8); // call main
  let startCallPatch: i32 = xLen(b); xU32(b, 0);
  xByte(b, 0xfa); // cli
  xByte(b, 0xf4); // hlt
  xByte(b, 0xeb); xByte(b, 0xfd); // jmp -3 (back to hlt)

  let stPtr: usize = createX64State(progPtr, b);
  let st: XState = changetype<XState>(stPtr);
  st.targetMode = 3;
  st.bumpFixups = addFixup(st.bumpFixups, startBumpPatch, 0);

  let mainWasmIdx: i32 = emitX64Functions(progPtr, st);
  patchX64CallsAndStrings(b, st, startCallPatch, mainWasmIdx);

  while ((xLen(b) & 7) != 0) xByte(b, 0);
  let bumpOff: i32 = xLen(b); xU64(b, 0, 0);
  let heapOff: i32 = xLen(b);

  xPatch32(b, heapLeaPatch, heapOff - (heapLeaPatch + 4));
  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: Fixup = changetype<Fixup>(bf);
    xPatch32(b, fx.patchOffset, bumpOff - (fx.patchOffset + 4));
    bf = fx.next;
  }

  host_write_file(outPath, outLen, changetype<Buf>(b).data as usize, xLen(b));
  return 0;
}

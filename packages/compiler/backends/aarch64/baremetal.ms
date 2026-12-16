// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal AArch64 flat binary target (`kernel8.img` for Raspberry Pi 3/4/5 & Jetson).
// Parks secondary cores, sets SP=0x80000, initializes bump heap, calls `main()`, then halts (`wfe`).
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
  addAFixup,
  AFixup,
  aByte,
  aLen,
  aPatchAdr21,
  aPatchB26,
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
  // Default: "kernel8.img" (11 bytes)
  store<u8>(outPath + 0, 107); store<u8>(outPath + 1, 101); store<u8>(outPath + 2, 114);
  store<u8>(outPath + 3, 110); store<u8>(outPath + 4, 101); store<u8>(outPath + 5, 108);
  store<u8>(outPath + 6, 56);  store<u8>(outPath + 7, 46);  store<u8>(outPath + 8, 105);
  store<u8>(outPath + 9, 109); store<u8>(outPath + 10, 103);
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

  let progPtr: usize = prepareA64ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;
  let b: usize = newABuf(65536);

  // _start at offset 0: park secondary cores (MPIDR_EL1 & 3 != 0)
  aU32(b, 0xD53800A0); // mrs x0, mpidr_el1
  aU32(b, 0x92400400); // and x0, x0, #3
  aU32(b, 0xB4000060); // cbz x0, +12 (primary core)
  aU32(b, 0xD503205F); // wfe
  aU32(b, 0x17FFFFFF); // b -4

  // Init PC-relative 256KB stack + bump heap (works on both raspi3b@0x80000 and virt@0x40200000)
  let heapAdrPatch: i32 = aLen(b);
  aU32(b, 0x10000000); // adr x0, __bm_heap_base (16-byte aligned image end)
  aU32(b, 0x91410000); // add x0, x0, #0x40, lsl #12 (+256KB -> stack top & bump heap start)
  aU32(b, 0x9100001F); // mov sp, x0 (stack grows down into [heapOff .. heapOff+0x40000))
  let bumpAdrPatch: i32 = aLen(b);
  aU32(b, 0x10000001); // adr x1, __bm_bump
  aU32(b, 0xF9000020); // str x0, [x1] (bump heap grows up from heapOff+0x40000)

  // Call main()
  let startCallPatch: i32 = aLen(b);
  aU32(b, 0x94000000); // bl main
  aU32(b, 0xD503205F); // wfe
  aU32(b, 0x17FFFFFF); // b -4

  let stPtr: usize = createAArch64State(progPtr, b);
  let st: AState = changetype<AState>(stPtr);
  st.bumpFixups = addAFixup(st.bumpFixups, bumpAdrPatch, 0);

  let mainIdx: i32 = emitAArch64Functions(progPtr, st);
  patchAArch64CallsAndStrings(b, st, startCallPatch, mainIdx);

  while ((aLen(b) & 7) != 0) aByte(b, 0);
  let bumpOff: i32 = aLen(b);
  aU64(b, 0, 0);
  while ((aLen(b) & 15) != 0) aByte(b, 0);
  let heapOff: i32 = aLen(b);

  aPatchAdr21(b, heapAdrPatch, heapOff);
  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: AFixup = changetype<AFixup>(bf);
    aPatchAdr21(b, fx.patchOffset, bumpOff);
    bf = fx.next;
  }

  host_write_file(outPath, outLen, changetype<Buf>(b).data as usize, aLen(b));
  return 0;
}

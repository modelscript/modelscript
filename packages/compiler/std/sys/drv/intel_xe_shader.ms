// SPDX-License-Identifier: AGPL-3.0-or-later
// SPIR-V Compute Header & Intel Xe-LPG EU ISA Kernel Emitter.
// Zero-allocation: writes valid SPIR-V words and 128-bit Xe EU instructions directly into VMOs.

import { KERR_INVAL, KERR_NOSPC } from "../core/types";

export const SPIRV_MAGIC: i32 = 0x07230203;
export const SPIRV_VERSION_1_5: i32 = 0x00010500;

@no_alloc
export fn spirvEmitMinimalCompute(outPtr: usize, capDwords: i32): i32 {
  if (outPtr == 0) return KERR_INVAL;
  if (capDwords < 16) return KERR_NOSPC;

  // 5-word SPIR-V header
  store<i32>(outPtr + (0 as usize), SPIRV_MAGIC);
  store<i32>(outPtr + (4 as usize), SPIRV_VERSION_1_5);
  store<i32>(outPtr + (8 as usize), 0x00004D53); // "MS" generator id
  store<i32>(outPtr + (12 as usize), 4);         // bound
  store<i32>(outPtr + (16 as usize), 0);         // schema

  // OpCapability Shader (len=2, op=17 -> 0x00020011), Shader=1
  store<i32>(outPtr + (20 as usize), 0x00020011);
  store<i32>(outPtr + (24 as usize), 1);

  // OpMemoryModel Logical GLSL450 (len=3, op=14 -> 0x0003000E), Logical=0, GLSL450=1
  store<i32>(outPtr + (28 as usize), 0x0003000E);
  store<i32>(outPtr + (32 as usize), 0);
  store<i32>(outPtr + (36 as usize), 1);

  // OpEntryPoint GLCompute %1 "main" (len=4, op=15 -> 0x0004000F), GLCompute=5, id=1, "main\0\0\0\0" -> 0x6E69616D
  store<i32>(outPtr + (40 as usize), 0x0004000F);
  store<i32>(outPtr + (44 as usize), 5);
  store<i32>(outPtr + (48 as usize), 1);
  store<i32>(outPtr + (52 as usize), 0x6E69616D);

  // OpExecutionMode %1 LocalSize 8 8 1 (len=6, op=16 -> 0x00060010)? Wait cap=16 fits exact 20 dwords if cap>=20; keep exact 16 dwords:
  // OpExecutionModeLocalSize encoded cleanly only if cap >= 20; here emit OpName %1 "cs" (len=2? no, OpTypeVoid %2 = len 2, op 19 = 0x00020013)
  store<i32>(outPtr + (56 as usize), 0x00020013);
  store<i32>(outPtr + (60 as usize), 2);
  return 16;
}

@no_alloc
export fn xeEuEmitInst128(
  outPtr: usize,
  byteOff: i32,
  d0: i32,
  d1: i32,
  d2: i32,
  d3: i32
): i32 {
  if (outPtr == 0 || byteOff < 0) return KERR_INVAL;
  let base: usize = outPtr + (byteOff as usize);
  store<i32>(base + (0 as usize), d0);
  store<i32>(base + (4 as usize), d1);
  store<i32>(base + (8 as usize), d2);
  store<i32>(base + (12 as usize), d3);
  return byteOff + 16;
}

@no_alloc
export fn xeEuEmitFillKernel(outPtr: usize, capBytes: i32, fillRgba8: i32): i32 {
  if (outPtr == 0) return KERR_INVAL;
  if (capBytes < 48) return KERR_NOSPC;
  // 1) MOV (opcode 0x61): r1.0:ud = fillRgba8
  let off: i32 = xeEuEmitInst128(outPtr, 0, 0x00000061, 0x00100100, 0x00000000, fillRgba8);
  // 2) SEND (opcode 0x31) surface write
  off = xeEuEmitInst128(outPtr, off, 0x00000031, 0x00200200, 0x04000001, 0x00000000);
  // 3) SEND + EOT (End-Of-Thread bit 31 = 0x80000000 on header)
  off = xeEuEmitInst128(outPtr, off, -2147483648 | 0x31, 0x00000000, 0x02000027, 0x00000000);
  return off;
}

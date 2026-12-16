// SPDX-License-Identifier: AGPL-3.0-or-later
// SPIR-V Word-Stream Decoder -> Intel Xe-LPG 128-bit EU ISA Compiler Pass.
// Zero-allocation: lowers SPIR-V compute instructions directly into GPU command VMOs.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../core/types";
import { SPIRV_MAGIC, xeEuEmitInst128 } from "./intel_xe_shader";

export const SPV_OP_CONSTANT: i32 = 43;
export const SPV_OP_STORE: i32 = 62;
export const SPV_OP_IADD: i32 = 128;
export const SPV_OP_FADD: i32 = 129;
export const SPV_OP_FMUL: i32 = 133;
export const SPV_OP_RETURN: i32 = 253;

export const XE_EU_MOV: i32 = 0x61;
export const XE_EU_ADD: i32 = 0x40;
export const XE_EU_MUL: i32 = 0x41;
export const XE_EU_SEND: i32 = 0x31;

export struct SpirvXeCompileStats {
  validMagic: i32;
  spvInstructions: i32;
  xeInstCount: i32;
  xeBytesEmitted: i32;
}

@no_alloc
export fn spirvCompileToXeEu(
  spvPtr: usize,
  spvDwords: i32,
  outXePtr: usize,
  outCapBytes: i32,
  outStatsPtr: usize
): i32 {
  if (spvPtr == 0 || outXePtr == 0 || spvDwords < 5 || outCapBytes < 16) {
    return KERR_INVAL;
  }
  if (outStatsPtr != 0) memZero(outStatsPtr, sizeof(SpirvXeCompileStats));

  let magic: i32 = load<i32>(spvPtr);
  if (magic != SPIRV_MAGIC) return KERR_INVAL;

  let idx: i32 = 5; // Skip 5-word SPIR-V header
  let xeOff: i32 = 0;
  let spvCnt: i32 = 0;
  let xeCnt: i32 = 0;
  let hasEot: i32 = 0;

  while (idx < spvDwords) {
    let hdr: i32 = load<i32>(spvPtr + ((idx * 4) as usize));
    let wordCount: i32 = (hdr >> 16) & 0xFFFF;
    let op: i32 = hdr & 0xFFFF;
    if (wordCount <= 0 || idx + wordCount > spvDwords) return KERR_INVAL;

    spvCnt = spvCnt + 1;

    if (op == SPV_OP_CONSTANT && wordCount >= 4) {
      let resId: i32 = load<i32>(spvPtr + (((idx + 2) * 4) as usize));
      let immVal: i32 = load<i32>(spvPtr + (((idx + 3) * 4) as usize));
      if (xeOff + 16 > outCapBytes) return KERR_NOSPC;
      xeOff = xeEuEmitInst128(outXePtr, xeOff, XE_EU_MOV, (resId & 0xFF) << 16, 0, immVal);
      xeCnt = xeCnt + 1;
    } else if ((op == SPV_OP_IADD || op == SPV_OP_FADD) && wordCount >= 5) {
      let resId: i32 = load<i32>(spvPtr + (((idx + 2) * 4) as usize));
      let opA: i32 = load<i32>(spvPtr + (((idx + 3) * 4) as usize));
      let opB: i32 = load<i32>(spvPtr + (((idx + 4) * 4) as usize));
      if (xeOff + 16 > outCapBytes) return KERR_NOSPC;
      xeOff = xeEuEmitInst128(outXePtr, xeOff, XE_EU_ADD, (resId & 0xFF) << 16, opA & 0xFF, opB & 0xFF);
      xeCnt = xeCnt + 1;
    } else if (op == SPV_OP_FMUL && wordCount >= 5) {
      let resId: i32 = load<i32>(spvPtr + (((idx + 2) * 4) as usize));
      let opA: i32 = load<i32>(spvPtr + (((idx + 3) * 4) as usize));
      let opB: i32 = load<i32>(spvPtr + (((idx + 4) * 4) as usize));
      if (xeOff + 16 > outCapBytes) return KERR_NOSPC;
      xeOff = xeEuEmitInst128(outXePtr, xeOff, XE_EU_MUL, (resId & 0xFF) << 16, opA & 0xFF, opB & 0xFF);
      xeCnt = xeCnt + 1;
    } else if (op == SPV_OP_STORE && wordCount >= 3) {
      let dstPtrId: i32 = load<i32>(spvPtr + (((idx + 1) * 4) as usize));
      let srcObjId: i32 = load<i32>(spvPtr + (((idx + 2) * 4) as usize));
      if (xeOff + 16 > outCapBytes) return KERR_NOSPC;
      xeOff = xeEuEmitInst128(outXePtr, xeOff, XE_EU_SEND, (dstPtrId & 0xFF) << 16, 0x04000001, srcObjId & 0xFF);
      xeCnt = xeCnt + 1;
    } else if (op == SPV_OP_RETURN) {
      if (xeOff + 16 > outCapBytes) return KERR_NOSPC;
      xeOff = xeEuEmitInst128(outXePtr, xeOff, -2147483648 | XE_EU_SEND, 0, 0x02000027, 0);
      xeCnt = xeCnt + 1;
      hasEot = 1;
    }

    idx = idx + wordCount;
  }

  if (hasEot == 0) {
    if (xeOff + 16 > outCapBytes) return KERR_NOSPC;
    xeOff = xeEuEmitInst128(outXePtr, xeOff, -2147483648 | XE_EU_SEND, 0, 0x02000027, 0);
    xeCnt = xeCnt + 1;
  }

  if (outStatsPtr != 0) {
    let st: SpirvXeCompileStats = changetype<SpirvXeCompileStats>(outStatsPtr);
    st.validMagic = 1;
    st.spvInstructions = spvCnt;
    st.xeInstCount = xeCnt;
    st.xeBytesEmitted = xeOff;
  }
  return xeOff;
}

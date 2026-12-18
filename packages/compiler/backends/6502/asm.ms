// SPDX-License-Identifier: AGPL-3.0-or-later
// NMOS 6502 instruction encoder, fixup system, and Zero-Page ABI macros.
import { alloc } from "../../stage0/arena";
import { Buf, bufByte, bufNew } from "../../src/buf";

// Zero-Page ABI offsets (relative to zpBase, 42 bytes total: zpBase+0x00 .. zpBase+0x29)
export const ZP_OFF_SP: i32 = 0x00;    // 2 bytes: software stack pointer
export const ZP_OFF_FP: i32 = 0x02;    // 2 bytes: software frame pointer
export const ZP_OFF_HP: i32 = 0x04;    // 2 bytes: heap bump pointer
export const ZP_OFF_R0: i32 = 0x06;    // 4 bytes: primary 32-bit accumulator / return value
export const ZP_OFF_R1: i32 = 0x0A;    // 4 bytes: secondary 32-bit operand
export const ZP_OFF_R2: i32 = 0x0E;    // 4 bytes: scratch / arg
export const ZP_OFF_R3: i32 = 0x12;    // 4 bytes: scratch / arg
export const ZP_OFF_TMP0: i32 = 0x16;  // 4 bytes: runtime helper scratch 0
export const ZP_OFF_TMP1: i32 = 0x1A;  // 4 bytes: runtime helper scratch 1
export const ZP_OFF_PTR0: i32 = 0x1E;  // 2 bytes: indirect pointer 0
export const ZP_OFF_PTR1: i32 = 0x20;  // 2 bytes: indirect pointer 1
export const ZP_OFF_R0H: i32 = 0x22;   // 4 bytes: upper 32 bits of 64-bit R0
export const ZP_OFF_R1H: i32 = 0x26;   // 4 bytes: upper 32 bits of 64-bit R1

// Branch opcodes
export const BR_BPL: i32 = 0x10;
export const BR_BMI: i32 = 0x30;
export const BR_BVC: i32 = 0x50;
export const BR_BVS: i32 = 0x70;
export const BR_BCC: i32 = 0x90;
export const BR_BCS: i32 = 0xB0;
export const BR_BNE: i32 = 0xD0;
export const BR_BEQ: i32 = 0xF0;

export struct MosFixup {
  patchOffset: i32;
  targetIdx: i32;
  addend: i32;
  ptr: usize;
  len: i32;
  kind: i32; // 0 = abs16, 1 = rel8, 2 = lo8, 3 = hi8
  next: usize;
}

export function newMBuf(cap: i32): usize {
  return bufNew(cap);
}

export function mLen(b: Buf): i32 {
  return changetype<Buf>(b).len;
}

export function mByte(b: Buf, v: i32): void {
  bufByte(b, v & 0xFF);
}

export function mU16(b: Buf, v: i32): void {
  bufByte(b, v & 0xFF);
  bufByte(b, (v >> 8) & 0xFF);
}

export function mPatchByte(b: Buf, off: i32, v: i32): void {
  let buf: Buf = b as Buf;
  store<u8>(buf.data + (off as usize), (v & 0xFF) as u8);
}

export function mPatchU16(b: Buf, off: i32, v: i32): void {
  let buf: Buf = b as Buf;
  store<u8>(buf.data + (off as usize), (v & 0xFF) as u8);
  store<u8>(buf.data + ((off + 1) as usize), ((v >> 8) & 0xFF) as u8);
}

export function mPatchRel8(b: Buf, off: i32, targetOff: i32): void {
  let rel: i32 = targetOff - (off + 1);
  mPatchByte(b, off, rel & 0xFF);
}

export function addMFixup(head: usize, patchOffset: i32, targetIdx: i32, addend: i32, kind: i32): usize {
  let ptr: usize = alloc(sizeof(MosFixup));
  let fx: MosFixup = ptr as MosFixup;
  fx.patchOffset = patchOffset;
  fx.targetIdx = targetIdx;
  fx.addend = addend;
  fx.ptr = 0;
  fx.len = 0;
  fx.kind = kind;
  fx.next = head;
  return ptr;
}

export function addMStrFixup(head: usize, patchOffset: i32, strPtr: usize, strLen: i32, kind: i32): usize {
  let ptr: usize = alloc(sizeof(MosFixup));
  let fx: MosFixup = ptr as MosFixup;
  fx.patchOffset = patchOffset;
  fx.targetIdx = 0;
  fx.addend = 0;
  fx.ptr = strPtr;
  fx.len = strLen;
  fx.kind = kind;
  fx.next = head;
  return ptr;
}

// ============================================================================
// NMOS 6502 Instruction Encoders
// ============================================================================

export function op1(b: Buf, opc: i32): void { mByte(b, opc); }
export function op2(b: Buf, opc: i32, arg: i32): void { mByte(b, opc); mByte(b, arg); }
export function op3(b: Buf, opc: i32, addr: i32): void { mByte(b, opc); mU16(b, addr); }

// Implied
export function mNop(b: Buf): void { op1(b, 0xEA); }
export function mBrk(b: Buf): void { op1(b, 0x00); }
export function mRts(b: Buf): void { op1(b, 0x60); }
export function mRti(b: Buf): void { op1(b, 0x40); }
export function mClc(b: Buf): void { op1(b, 0x18); }
export function mSec(b: Buf): void { op1(b, 0x38); }
export function mCli(b: Buf): void { op1(b, 0x58); }
export function mSei(b: Buf): void { op1(b, 0x78); }
export function mClv(b: Buf): void { op1(b, 0xB8); }
export function mCld(b: Buf): void { op1(b, 0xD8); }
export function mPha(b: Buf): void { op1(b, 0x48); }
export function mPla(b: Buf): void { op1(b, 0x68); }
export function mPhp(b: Buf): void { op1(b, 0x08); }
export function mPlp(b: Buf): void { op1(b, 0x28); }
export function mTax(b: Buf): void { op1(b, 0xAA); }
export function mTxa(b: Buf): void { op1(b, 0x8A); }
export function mTay(b: Buf): void { op1(b, 0xA8); }
export function mTya(b: Buf): void { op1(b, 0x98); }
export function mTsx(b: Buf): void { op1(b, 0xBA); }
export function mTxs(b: Buf): void { op1(b, 0x9A); }
export function mInx(b: Buf): void { op1(b, 0xE8); }
export function mDex(b: Buf): void { op1(b, 0xCA); }
export function mIny(b: Buf): void { op1(b, 0xC8); }
export function mDey(b: Buf): void { op1(b, 0x88); }
export function mAslA(b: Buf): void { op1(b, 0x0A); }
export function mLsrA(b: Buf): void { op1(b, 0x4A); }
export function mRolA(b: Buf): void { op1(b, 0x2A); }
export function mRorA(b: Buf): void { op1(b, 0x6A); }

// Load / Store
export function mLdaImm(b: Buf, v: i32): void { op2(b, 0xA9, v); }
export function mLdaZp(b: Buf, zp: i32): void { op2(b, 0xA5, zp); }
export function mLdaZpX(b: Buf, zp: i32): void { op2(b, 0xB5, zp); }
export function mLdaAbs(b: Buf, addr: i32): void { op3(b, 0xAD, addr); }
export function mLdaAbsX(b: Buf, addr: i32): void { op3(b, 0xBD, addr); }
export function mLdaAbsY(b: Buf, addr: i32): void { op3(b, 0xB9, addr); }
export function mLdaIndY(b: Buf, zp: i32): void { op2(b, 0xB1, zp); }
export function mLdaIndX(b: Buf, zp: i32): void { op2(b, 0xA1, zp); }

export function mLdxImm(b: Buf, v: i32): void { op2(b, 0xA2, v); }
export function mLdxZp(b: Buf, zp: i32): void { op2(b, 0xA6, zp); }
export function mLdxAbs(b: Buf, addr: i32): void { op3(b, 0xAE, addr); }

export function mLdyImm(b: Buf, v: i32): void { op2(b, 0xA0, v); }
export function mLdyZp(b: Buf, zp: i32): void { op2(b, 0xA4, zp); }
export function mLdyAbs(b: Buf, addr: i32): void { op3(b, 0xAC, addr); }

export function mStaZp(b: Buf, zp: i32): void { op2(b, 0x85, zp); }
export function mStaZpX(b: Buf, zp: i32): void { op2(b, 0x95, zp); }
export function mStaAbs(b: Buf, addr: i32): void { op3(b, 0x8D, addr); }
export function mStaAbsX(b: Buf, addr: i32): void { op3(b, 0x9D, addr); }
export function mStaAbsY(b: Buf, addr: i32): void { op3(b, 0x99, addr); }
export function mStaIndY(b: Buf, zp: i32): void { op2(b, 0x91, zp); }
export function mStaIndX(b: Buf, zp: i32): void { op2(b, 0x81, zp); }

export function mStxZp(b: Buf, zp: i32): void { op2(b, 0x86, zp); }
export function mStxAbs(b: Buf, addr: i32): void { op3(b, 0x8E, addr); }
export function mStyZp(b: Buf, zp: i32): void { op2(b, 0x84, zp); }
export function mStyAbs(b: Buf, addr: i32): void { op3(b, 0x8C, addr); }

// Arithmetic / Logic
export function mAdcImm(b: Buf, v: i32): void { op2(b, 0x69, v); }
export function mAdcZp(b: Buf, zp: i32): void { op2(b, 0x65, zp); }
export function mAdcAbs(b: Buf, addr: i32): void { op3(b, 0x6D, addr); }
export function mSbcImm(b: Buf, v: i32): void { op2(b, 0xE9, v); }
export function mSbcZp(b: Buf, zp: i32): void { op2(b, 0xE5, zp); }
export function mSbcAbs(b: Buf, addr: i32): void { op3(b, 0xED, addr); }

export function mAndImm(b: Buf, v: i32): void { op2(b, 0x29, v); }
export function mAndZp(b: Buf, zp: i32): void { op2(b, 0x25, zp); }
export function mOraImm(b: Buf, v: i32): void { op2(b, 0x09, v); }
export function mOraZp(b: Buf, zp: i32): void { op2(b, 0x05, zp); }
export function mEorImm(b: Buf, v: i32): void { op2(b, 0x49, v); }
export function mEorZp(b: Buf, zp: i32): void { op2(b, 0x45, zp); }

export function mCmpImm(b: Buf, v: i32): void { op2(b, 0xC9, v); }
export function mCmpZp(b: Buf, zp: i32): void { op2(b, 0xC5, zp); }
export function mCpxImm(b: Buf, v: i32): void { op2(b, 0xE0, v); }
export function mCpyImm(b: Buf, v: i32): void { op2(b, 0xC0, v); }

export function mIncZp(b: Buf, zp: i32): void { op2(b, 0xE6, zp); }
export function mDecZp(b: Buf, zp: i32): void { op2(b, 0xC6, zp); }
export function mIncAbs(b: Buf, addr: i32): void { op3(b, 0xEE, addr); }
export function mDecAbs(b: Buf, addr: i32): void { op3(b, 0xCE, addr); }
export function mAslZp(b: Buf, zp: i32): void { op2(b, 0x06, zp); }
export function mLsrZp(b: Buf, zp: i32): void { op2(b, 0x46, zp); }
export function mRolZp(b: Buf, zp: i32): void { op2(b, 0x26, zp); }
export function mRorZp(b: Buf, zp: i32): void { op2(b, 0x66, zp); }

// Jumps & Branches
export function mJmpAbs(b: Buf, addr: i32): i32 {
  mByte(b, 0x4C);
  let p: i32 = mLen(b);
  mU16(b, addr);
  return p;
}

export function mJmpInd(b: Buf, addr: i32): void { op3(b, 0x6C, addr); }

export function mJsrAbs(b: Buf, addr: i32): i32 {
  mByte(b, 0x20);
  let p: i32 = mLen(b);
  mU16(b, addr);
  return p;
}

export function mBranch(b: Buf, opc: i32, rel: i32): i32 {
  mByte(b, opc);
  let p: i32 = mLen(b);
  mByte(b, rel);
  return p;
}

// Long conditional branch: inverted Bcc +3; JMP target (returns JMP 16-bit operand offset)
export function mLongBranch(b: Buf, bccOpc: i32, targetAddr: i32): i32 {
  let invOpc: i32 = bccOpc ^ 0x20;
  mByte(b, invOpc);
  mByte(b, 3); // skip JMP abs (3 bytes)
  return mJmpAbs(b, targetAddr);
}

// ============================================================================
// Zero-Page ABI Composite Macros (clobbers A, preserves X unless noted)
// ============================================================================

export function mMovImm8(b: Buf, zp: i32, v: i32): void {
  mLdaImm(b, v & 0xFF);
  mStaZp(b, zp);
}

export function mMovImm16(b: Buf, zp: i32, v: i32): void {
  mLdaImm(b, v & 0xFF);
  mStaZp(b, zp);
  mLdaImm(b, (v >> 8) & 0xFF);
  mStaZp(b, zp + 1);
}

export function mMovImm32(b: Buf, zp: i32, v: i32): void {
  let b0: i32 = v & 0xFF;
  let b1: i32 = (v >> 8) & 0xFF;
  let b2: i32 = (v >> 16) & 0xFF;
  let b3: i32 = (v >> 24) & 0xFF;
  mLdaImm(b, b0); mStaZp(b, zp);
  if (b1 != b0) mLdaImm(b, b1);
  mStaZp(b, zp + 1);
  if (b2 != b1) mLdaImm(b, b2);
  mStaZp(b, zp + 2);
  if (b3 != b2) mLdaImm(b, b3);
  mStaZp(b, zp + 3);
}

export function mMovZp16(b: Buf, dst: i32, src: i32): void {
  if (dst == src) return;
  mLdaZp(b, src); mStaZp(b, dst);
  mLdaZp(b, src + 1); mStaZp(b, dst + 1);
}

export function mMovZp32(b: Buf, dst: i32, src: i32): void {
  if (dst == src) return;
  for (let i: i32 = 0; i < 4; i++) {
    mLdaZp(b, src + i);
    mStaZp(b, dst + i);
  }
}

export function mAddZp16Imm(b: Buf, zp: i32, imm: i32): void {
  if ((imm & 0xFFFF) == 0) return;
  if (imm == 1) {
    mIncZp(b, zp);
    let skip: i32 = mBranch(b, BR_BNE, 0);
    mIncZp(b, zp + 1);
    mPatchRel8(b, skip, mLen(b));
    return;
  }
  mClc(b);
  mLdaZp(b, zp);
  mAdcImm(b, imm & 0xFF);
  mStaZp(b, zp);
  mLdaZp(b, zp + 1);
  mAdcImm(b, (imm >> 8) & 0xFF);
  mStaZp(b, zp + 1);
}

export function mSubZp16Imm(b: Buf, zp: i32, imm: i32): void {
  if ((imm & 0xFFFF) == 0) return;
  mSec(b);
  mLdaZp(b, zp);
  mSbcImm(b, imm & 0xFF);
  mStaZp(b, zp);
  mLdaZp(b, zp + 1);
  mSbcImm(b, (imm >> 8) & 0xFF);
  mStaZp(b, zp + 1);
}

// Software stack push/pop (clobbers A, Y)
export function mPush16(b: Buf, spZp: i32, srcZp: i32): void {
  mSubZp16Imm(b, spZp, 2);
  mLdyImm(b, 0);
  mLdaZp(b, srcZp);
  mStaIndY(b, spZp);
  mIny(b);
  mLdaZp(b, srcZp + 1);
  mStaIndY(b, spZp);
}

export function mPop16(b: Buf, spZp: i32, dstZp: i32): void {
  mLdyImm(b, 0);
  mLdaIndY(b, spZp);
  mStaZp(b, dstZp);
  mIny(b);
  mLdaIndY(b, spZp);
  mStaZp(b, dstZp + 1);
  mAddZp16Imm(b, spZp, 2);
}

export function mPush32(b: Buf, spZp: i32, srcZp: i32): void {
  mSubZp16Imm(b, spZp, 4);
  mLdyImm(b, 0);
  mLdaZp(b, srcZp); mStaIndY(b, spZp);
  mIny(b);
  mLdaZp(b, srcZp + 1); mStaIndY(b, spZp);
  mIny(b);
  mLdaZp(b, srcZp + 2); mStaIndY(b, spZp);
  mIny(b);
  mLdaZp(b, srcZp + 3); mStaIndY(b, spZp);
}

export function mPop32(b: Buf, spZp: i32, dstZp: i32): void {
  mLdyImm(b, 0);
  mLdaIndY(b, spZp); mStaZp(b, dstZp);
  mIny(b);
  mLdaIndY(b, spZp); mStaZp(b, dstZp + 1);
  mIny(b);
  mLdaIndY(b, spZp); mStaZp(b, dstZp + 2);
  mIny(b);
  mLdaIndY(b, spZp); mStaZp(b, dstZp + 3);
  mAddZp16Imm(b, spZp, 4);
}

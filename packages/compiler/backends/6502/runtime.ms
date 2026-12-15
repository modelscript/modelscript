// SPDX-License-Identifier: AGPL-3.0-or-later
// On-demand 6502 runtime library (32/64-bit ALU, bump alloc, host_print, host_exit).
import {
  BR_BCC,
  BR_BCS,
  BR_BEQ,
  BR_BMI,
  BR_BNE,
  BR_BPL,
  BR_BVC,
  mAdcImm,
  mAdcZp,
  mAddZp16Imm,
  mAndImm,
  mAslA,
  mAslZp,
  mBranch,
  mClc,
  mCmpImm,
  mCmpZp,
  mDex,
  mEorImm,
  mEorZp,
  mIny,
  mJmpAbs,
  mJsrAbs,
  mLdaImm,
  mLdaIndY,
  mLdaZp,
  mLdxImm,
  mLdyImm,
  mLdyZp,
  mLen,
  mLsrA,
  mLsrZp,
  mMovImm32,
  mMovZp32,
  mOraImm,
  mOraZp,
  mPatchRel8,
  mPha,
  mPla,
  mRolZp,
  mRorZp,
  mRts,
  mSbcImm,
  mSbcZp,
  mSec,
  mStaAbs,
  mStaIndY,
  mStaZp,
  mStyZp,
  mTax,
  mTay,
  mTxa,
  mTya,
  ZP_OFF_HP,
  ZP_OFF_PTR0,
  ZP_OFF_R0,
  ZP_OFF_R0H,
  ZP_OFF_R1,
  ZP_OFF_R1H,
  ZP_OFF_R2,
  ZP_OFF_TMP0,
  ZP_OFF_TMP1,
} from "./asm";
import { MOS_PRESET_C64, Mos6502Target } from "./target";

export struct MosRuntime {
  zpBase: i32;
  org: i32;
  // Offsets (relative to buffer start) of runtime routines; -1 if not emitted
  offAdd32: i32;
  offSub32: i32;
  offNeg32: i32;
  offMul32: i32;
  offUdivMod32: i32;
  offUdiv32: i32;
  offUmod32: i32;
  offSdiv32: i32;
  offSmod32: i32;
  offShl32: i32;
  offShr32U: i32;
  offShr32S: i32;
  offEq32: i32;
  offNeq32: i32;
  offLt32S: i32;
  offLt32U: i32;
  offAlloc: i32;
  offPrint: i32;
  offExit: i32;
  offAdd64: i32;
  offSub64: i32;
  offNeg64: i32;
  offEq64: i32;
}

function emitClearZp4(b: usize, zp: i32): void {
  mLdaImm(b, 0);
  mStaZp(b, zp);
  mStaZp(b, zp + 1);
  mStaZp(b, zp + 2);
  mStaZp(b, zp + 3);
}

function emitNegZp4(b: usize, zp: i32): void {
  mSec(b);
  for (let i: i32 = 0; i < 4; i++) {
    mLdaImm(b, 0);
    mSbcZp(b, zp + i);
    mStaZp(b, zp + i);
  }
}

export function emitMosRuntime(b: usize, tgt: Mos6502Target, rt: MosRuntime): void {
  let zp: i32 = tgt.zpBase;
  let r0: i32 = zp + ZP_OFF_R0;
  let r1: i32 = zp + ZP_OFF_R1;
  let r2: i32 = zp + ZP_OFF_R2;
  let t0: i32 = zp + ZP_OFF_TMP0;
  let t1: i32 = zp + ZP_OFF_TMP1;
  let ptr0: i32 = zp + ZP_OFF_PTR0;
  let hp: i32 = zp + ZP_OFF_HP;
  let r0h: i32 = zp + ZP_OFF_R0H;
  let r1h: i32 = zp + ZP_OFF_R1H;
  rt.zpBase = zp;
  rt.org = tgt.org;

  // 1. rt_add32: R0 = R1 + R0
  rt.offAdd32 = mLen(b);
  mClc(b);
  for (let i: i32 = 0; i < 4; i++) {
    mLdaZp(b, r1 + i);
    mAdcZp(b, r0 + i);
    mStaZp(b, r0 + i);
  }
  mRts(b);

  // 2. rt_sub32: R0 = R1 - R0
  rt.offSub32 = mLen(b);
  mSec(b);
  for (let i: i32 = 0; i < 4; i++) {
    mLdaZp(b, r1 + i);
    mSbcZp(b, r0 + i);
    mStaZp(b, r0 + i);
  }
  mRts(b);

  // 3. rt_neg32: R0 = -R0
  rt.offNeg32 = mLen(b);
  emitNegZp4(b, r0);
  mRts(b);

  // 4. rt_mul32: R0 = R1 * R0 (lower 32 bits)
  rt.offMul32 = mLen(b);
  mMovZp32(b, t0, r0);
  emitClearZp4(b, r0);
  mLdxImm(b, 32);
  let mulLoop: i32 = mLen(b);
  mLsrZp(b, t0 + 3);
  mRorZp(b, t0 + 2);
  mRorZp(b, t0 + 1);
  mRorZp(b, t0 + 0);
  let mulSkipAdd: i32 = mBranch(b, BR_BCC, 0);
  mClc(b);
  for (let i: i32 = 0; i < 4; i++) {
    mLdaZp(b, r0 + i);
    mAdcZp(b, r1 + i);
    mStaZp(b, r0 + i);
  }
  mPatchRel8(b, mulSkipAdd, mLen(b));
  mAslZp(b, r1 + 0);
  mRolZp(b, r1 + 1);
  mRolZp(b, r1 + 2);
  mRolZp(b, r1 + 3);
  mDex(b);
  let mulBack: i32 = mBranch(b, BR_BNE, 0);
  mPatchRel8(b, mulBack, mulLoop);
  mRts(b);

  // 5. rt_udivmod32: R1 / R0 -> quotient in R1, remainder in TMP0
  rt.offUdivMod32 = mLen(b);
  mMovZp32(b, t1, r0);
  emitClearZp4(b, t0);
  // Check div-by-zero
  mLdaZp(b, t1 + 0);
  mOraZp(b, t1 + 1);
  mOraZp(b, t1 + 2);
  mOraZp(b, t1 + 3);
  let divZeroSkip: i32 = mBranch(b, BR_BNE, 0);
  emitClearZp4(b, r1);
  mRts(b);
  mPatchRel8(b, divZeroSkip, mLen(b));
  mLdxImm(b, 32);
  let divLoop: i32 = mLen(b);
  mAslZp(b, r1 + 0);
  mRolZp(b, r1 + 1);
  mRolZp(b, r1 + 2);
  mRolZp(b, r1 + 3);
  mRolZp(b, t0 + 0);
  mRolZp(b, t0 + 1);
  mRolZp(b, t0 + 2);
  mRolZp(b, t0 + 3);
  mSec(b);
  mLdaZp(b, t0 + 0); mSbcZp(b, t1 + 0); mTay(b);
  mLdaZp(b, t0 + 1); mSbcZp(b, t1 + 1); mPha(b);
  mLdaZp(b, t0 + 2); mSbcZp(b, t1 + 2); mPha(b);
  mLdaZp(b, t0 + 3); mSbcZp(b, t1 + 3);
  let divNoSub: i32 = mBranch(b, BR_BCC, 0);
  mStaZp(b, t0 + 3);
  mPla(b); mStaZp(b, t0 + 2);
  mPla(b); mStaZp(b, t0 + 1);
  mStyZp(b, t0 + 0);
  // Set bit 0 of R1 (currently 0 from ASL)
  mLdaZp(b, r1 + 0);
  mOraImm(b, 1);
  mStaZp(b, r1 + 0);
  let divNext: i32 = mBranch(b, BR_BNE, 0); // always taken since bit 0 is 1
  mPatchRel8(b, divNoSub, mLen(b));
  mPla(b);
  mPla(b);
  mPatchRel8(b, divNext, mLen(b));
  mDex(b);
  let divBack: i32 = mBranch(b, BR_BNE, 0);
  mPatchRel8(b, divBack, divLoop);
  mRts(b);

  // 6. rt_udiv32: R0 = R1 / R0 (unsigned)
  rt.offUdiv32 = mLen(b);
  mJsrAbs(b, tgt.org + rt.offUdivMod32);
  mMovZp32(b, r0, r1);
  mRts(b);

  // 7. rt_umod32: R0 = R1 % R0 (unsigned)
  rt.offUmod32 = mLen(b);
  mJsrAbs(b, tgt.org + rt.offUdivMod32);
  mMovZp32(b, r0, t0);
  mRts(b);

  // 8. rt_sdiv32: R0 = R1 / R0 (signed)
  rt.offSdiv32 = mLen(b);
  mLdaZp(b, r1 + 3);
  mEorZp(b, r0 + 3);
  mStaZp(b, r2 + 0); // bit 7 = result sign
  mLdaZp(b, r1 + 3);
  let sdivPos1: i32 = mBranch(b, BR_BPL, 0);
  emitNegZp4(b, r1);
  mPatchRel8(b, sdivPos1, mLen(b));
  mLdaZp(b, r0 + 3);
  let sdivPos2: i32 = mBranch(b, BR_BPL, 0);
  emitNegZp4(b, r0);
  mPatchRel8(b, sdivPos2, mLen(b));
  mJsrAbs(b, tgt.org + rt.offUdivMod32);
  mMovZp32(b, r0, r1);
  mLdaZp(b, r2 + 0);
  let sdivDone: i32 = mBranch(b, BR_BPL, 0);
  emitNegZp4(b, r0);
  mPatchRel8(b, sdivDone, mLen(b));
  mRts(b);

  // 9. rt_smod32: R0 = R1 % R0 (signed, sign of dividend R1)
  rt.offSmod32 = mLen(b);
  mLdaZp(b, r1 + 3);
  mStaZp(b, r2 + 0);
  let smodPos1: i32 = mBranch(b, BR_BPL, 0);
  emitNegZp4(b, r1);
  mPatchRel8(b, smodPos1, mLen(b));
  mLdaZp(b, r0 + 3);
  let smodPos2: i32 = mBranch(b, BR_BPL, 0);
  emitNegZp4(b, r0);
  mPatchRel8(b, smodPos2, mLen(b));
  mJsrAbs(b, tgt.org + rt.offUdivMod32);
  mMovZp32(b, r0, t0);
  mLdaZp(b, r2 + 0);
  let smodDone: i32 = mBranch(b, BR_BPL, 0);
  emitNegZp4(b, r0);
  mPatchRel8(b, smodDone, mLen(b));
  mRts(b);

  // 10. rt_shl32: R0 = R1 << (R0 & 31)
  rt.offShl32 = mLen(b);
  mLdaZp(b, r0 + 0);
  mAndImm(b, 31);
  mTax(b);
  mMovZp32(b, r0, r1);
  mTxa(b);
  let shlDone: i32 = mBranch(b, BR_BEQ, 0);
  let shlLoop: i32 = mLen(b);
  mAslZp(b, r0 + 0);
  mRolZp(b, r0 + 1);
  mRolZp(b, r0 + 2);
  mRolZp(b, r0 + 3);
  mDex(b);
  let shlBack: i32 = mBranch(b, BR_BNE, 0);
  mPatchRel8(b, shlBack, shlLoop);
  mPatchRel8(b, shlDone, mLen(b));
  mRts(b);

  // 11. rt_shr32_u: R0 = (u32)R1 >> (R0 & 31)
  rt.offShr32U = mLen(b);
  mLdaZp(b, r0 + 0);
  mAndImm(b, 31);
  mTax(b);
  mMovZp32(b, r0, r1);
  mTxa(b);
  let shruDone: i32 = mBranch(b, BR_BEQ, 0);
  let shruLoop: i32 = mLen(b);
  mLsrZp(b, r0 + 3);
  mRorZp(b, r0 + 2);
  mRorZp(b, r0 + 1);
  mRorZp(b, r0 + 0);
  mDex(b);
  let shruBack: i32 = mBranch(b, BR_BNE, 0);
  mPatchRel8(b, shruBack, shruLoop);
  mPatchRel8(b, shruDone, mLen(b));
  mRts(b);

  // 12. rt_shr32_s: R0 = (i32)R1 >> (R0 & 31)
  rt.offShr32S = mLen(b);
  mLdaZp(b, r0 + 0);
  mAndImm(b, 31);
  mTax(b);
  mMovZp32(b, r0, r1);
  mTxa(b);
  let shrsDone: i32 = mBranch(b, BR_BEQ, 0);
  let shrsLoop: i32 = mLen(b);
  mLdaZp(b, r0 + 3);
  mAslA(b); // sign bit -> Carry
  mRorZp(b, r0 + 3);
  mRorZp(b, r0 + 2);
  mRorZp(b, r0 + 1);
  mRorZp(b, r0 + 0);
  mDex(b);
  let shrsBack: i32 = mBranch(b, BR_BNE, 0);
  mPatchRel8(b, shrsBack, shrsLoop);
  mPatchRel8(b, shrsDone, mLen(b));
  mRts(b);

  // 13. rt_eq32: R0 = (R1 == R0) ? 1 : 0
  rt.offEq32 = mLen(b);
  let eqFails: i32 = 0;
  mLdaZp(b, r1 + 0); mCmpZp(b, r0 + 0); let eq0: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 1); mCmpZp(b, r0 + 1); let eq1: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 2); mCmpZp(b, r0 + 2); let eq2: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 3); mCmpZp(b, r0 + 3); let eq3: i32 = mBranch(b, BR_BNE, 0);
  mMovImm32(b, r0, 1);
  mRts(b);
  let eqFalseOff: i32 = mLen(b);
  mPatchRel8(b, eq0, eqFalseOff);
  mPatchRel8(b, eq1, eqFalseOff);
  mPatchRel8(b, eq2, eqFalseOff);
  mPatchRel8(b, eq3, eqFalseOff);
  emitClearZp4(b, r0);
  mRts(b);

  // 14. rt_neq32: R0 = (R1 != R0) ? 1 : 0
  rt.offNeq32 = mLen(b);
  mLdaZp(b, r1 + 0); mCmpZp(b, r0 + 0); let neq0: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 1); mCmpZp(b, r0 + 1); let neq1: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 2); mCmpZp(b, r0 + 2); let neq2: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 3); mCmpZp(b, r0 + 3); let neq3: i32 = mBranch(b, BR_BNE, 0);
  emitClearZp4(b, r0);
  mRts(b);
  let neqTrueOff: i32 = mLen(b);
  mPatchRel8(b, neq0, neqTrueOff);
  mPatchRel8(b, neq1, neqTrueOff);
  mPatchRel8(b, neq2, neqTrueOff);
  mPatchRel8(b, neq3, neqTrueOff);
  mMovImm32(b, r0, 1);
  mRts(b);

  // 15. rt_lt32_s: R0 = ((i32)R1 < (i32)R0) ? 1 : 0
  rt.offLt32S = mLen(b);
  mSec(b);
  mLdaZp(b, r1 + 0); mSbcZp(b, r0 + 0);
  mLdaZp(b, r1 + 1); mSbcZp(b, r0 + 1);
  mLdaZp(b, r1 + 2); mSbcZp(b, r0 + 2);
  mLdaZp(b, r1 + 3); mSbcZp(b, r0 + 3);
  let ltsNoV: i32 = mBranch(b, BR_BVC, 0);
  mEorImm(b, 0x80);
  mPatchRel8(b, ltsNoV, mLen(b));
  let ltsTrue: i32 = mBranch(b, BR_BMI, 0);
  emitClearZp4(b, r0);
  mRts(b);
  mPatchRel8(b, ltsTrue, mLen(b));
  mMovImm32(b, r0, 1);
  mRts(b);

  // 16. rt_lt32_u: R0 = ((u32)R1 < (u32)R0) ? 1 : 0
  rt.offLt32U = mLen(b);
  mSec(b);
  mLdaZp(b, r1 + 0); mSbcZp(b, r0 + 0);
  mLdaZp(b, r1 + 1); mSbcZp(b, r0 + 1);
  mLdaZp(b, r1 + 2); mSbcZp(b, r0 + 2);
  mLdaZp(b, r1 + 3); mSbcZp(b, r0 + 3);
  let ltuTrue: i32 = mBranch(b, BR_BCC, 0);
  emitClearZp4(b, r0);
  mRts(b);
  mPatchRel8(b, ltuTrue, mLen(b));
  mMovImm32(b, r0, 1);
  mRts(b);

  // 17. rt_alloc: R0 = bump_alloc(R0.w0), zeroes allocated bytes
  rt.offAlloc = mLen(b);
  // Ensure size >= 1
  mLdaZp(b, r0 + 0);
  mOraZp(b, r0 + 1);
  let allocNonZero: i32 = mBranch(b, BR_BNE, 0);
  mLdaImm(b, 2);
  mStaZp(b, r0 + 0);
  mPatchRel8(b, allocNonZero, mLen(b));
  // Align size up to 2 bytes
  mLdaZp(b, r0 + 0);
  mClc(b);
  mAdcImm(b, 1);
  mAndImm(b, 0xFE);
  mStaZp(b, t0 + 0);
  mLdaZp(b, r0 + 1);
  mAdcImm(b, 0);
  mStaZp(b, t0 + 1);
  // Save old HP into R0 (16-bit) and PTR0 (for zeroing)
  mLdaZp(b, hp + 0); mStaZp(b, r0 + 0); mStaZp(b, ptr0 + 0);
  mLdaZp(b, hp + 1); mStaZp(b, r0 + 1); mStaZp(b, ptr0 + 1);
  mLdaImm(b, 0); mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
  // HP += size (TMP0)
  mClc(b);
  mLdaZp(b, hp + 0); mAdcZp(b, t0 + 0); mStaZp(b, hp + 0);
  mLdaZp(b, hp + 1); mAdcZp(b, t0 + 1); mStaZp(b, hp + 1);
  // Zero [PTR0 .. PTR0 + TMP0)
  let zeroLoop: i32 = mLen(b);
  mLdaZp(b, t0 + 0);
  mOraZp(b, t0 + 1);
  let zeroDone: i32 = mBranch(b, BR_BEQ, 0);
  mLdyImm(b, 0);
  mLdaImm(b, 0);
  mStaIndY(b, ptr0);
  mAddZp16Imm(b, ptr0, 1);
  // Decrement TMP0
  mSec(b);
  mLdaZp(b, t0 + 0); mSbcImm(b, 1); mStaZp(b, t0 + 0);
  mLdaZp(b, t0 + 1); mSbcImm(b, 0); mStaZp(b, t0 + 1);
  mJmpAbs(b, tgt.org + zeroLoop);
  mPatchRel8(b, zeroDone, mLen(b));
  mRts(b);

  // 18. rt_print: host_print(ptr=R1.w0, len=R0.w0)
  rt.offPrint = mLen(b);
  mLdaZp(b, r1 + 0); mStaZp(b, ptr0 + 0);
  mLdaZp(b, r1 + 1); mStaZp(b, ptr0 + 1);
  mMovZp32(b, t0, r0);
  let printLoop: i32 = mLen(b);
  mLdaZp(b, t0 + 0);
  mOraZp(b, t0 + 1);
  let printDone: i32 = mBranch(b, BR_BEQ, 0);
  mLdyImm(b, 0);
  mLdaIndY(b, ptr0);
  if (tgt.preset == MOS_PRESET_C64) {
    mJsrAbs(b, tgt.ioPutcAddr); // KERNAL CHROUT $FFD2
  } else {
    mStaAbs(b, tgt.ioPutcAddr);
  }
  mAddZp16Imm(b, ptr0, 1);
  mSec(b);
  mLdaZp(b, t0 + 0); mSbcImm(b, 1); mStaZp(b, t0 + 0);
  mLdaZp(b, t0 + 1); mSbcImm(b, 0); mStaZp(b, t0 + 1);
  mJmpAbs(b, tgt.org + printLoop);
  mPatchRel8(b, printDone, mLen(b));
  mRts(b);

  // 19. rt_exit: host_exit(code=R0.b0)
  rt.offExit = mLen(b);
  if (tgt.ioExitAddr != 0) {
    mLdaZp(b, r0 + 0);
    mStaAbs(b, tgt.ioExitAddr);
  }
  let haltOff: i32 = mLen(b);
  mJmpAbs(b, tgt.org + haltOff);

  // 20. 64-bit helpers (R0:R0H and R1:R1H)
  rt.offAdd64 = mLen(b);
  mClc(b);
  for (let i: i32 = 0; i < 4; i++) { mLdaZp(b, r1 + i); mAdcZp(b, r0 + i); mStaZp(b, r0 + i); }
  for (let i: i32 = 0; i < 4; i++) { mLdaZp(b, r1h + i); mAdcZp(b, r0h + i); mStaZp(b, r0h + i); }
  mRts(b);

  rt.offSub64 = mLen(b);
  mSec(b);
  for (let i: i32 = 0; i < 4; i++) { mLdaZp(b, r1 + i); mSbcZp(b, r0 + i); mStaZp(b, r0 + i); }
  for (let i: i32 = 0; i < 4; i++) { mLdaZp(b, r1h + i); mSbcZp(b, r0h + i); mStaZp(b, r0h + i); }
  mRts(b);

  rt.offNeg64 = mLen(b);
  mSec(b);
  for (let i: i32 = 0; i < 4; i++) { mLdaImm(b, 0); mSbcZp(b, r0 + i); mStaZp(b, r0 + i); }
  for (let i: i32 = 0; i < 4; i++) { mLdaImm(b, 0); mSbcZp(b, r0h + i); mStaZp(b, r0h + i); }
  mRts(b);

  rt.offEq64 = mLen(b);
  let eq64Branches: usize = 0; // we'll patch 8 branches cleanly
  mLdaZp(b, r1 + 0); mCmpZp(b, r0 + 0); let e0: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 1); mCmpZp(b, r0 + 1); let e1: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 2); mCmpZp(b, r0 + 2); let e2: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1 + 3); mCmpZp(b, r0 + 3); let e3: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1h + 0); mCmpZp(b, r0h + 0); let e4: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1h + 1); mCmpZp(b, r0h + 1); let e5: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1h + 2); mCmpZp(b, r0h + 2); let e6: i32 = mBranch(b, BR_BNE, 0);
  mLdaZp(b, r1h + 3); mCmpZp(b, r0h + 3); let e7: i32 = mBranch(b, BR_BNE, 0);
  mMovImm32(b, r0, 1);
  mRts(b);
  let eq64False: i32 = mLen(b);
  mPatchRel8(b, e0, eq64False); mPatchRel8(b, e1, eq64False);
  mPatchRel8(b, e2, eq64False); mPatchRel8(b, e3, eq64False);
  mPatchRel8(b, e4, eq64False); mPatchRel8(b, e5, eq64False);
  mPatchRel8(b, e6, eq64False); mPatchRel8(b, e7, eq64False);
  emitClearZp4(b, r0);
  mRts(b);
}


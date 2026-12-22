// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker 1E regression tests: vectorizer gating, INT_MIN guard, fast-math & -0.0,
// C23 wrapping i32x4 / true FMA / vector builtins, and WASM SIMD VEC_HADD.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CheckError, checkErrorCode } from "../../src/check/diag";
import { emitC23Mir } from "../../src/emit/c23-mir";
import { MirFunc, MirModule } from "../../src/ir/mir";
import { MirBuilder } from "../../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../../src/ir/mir-cfg";
import {
  BUILTIN_F32X4_MIN,
  BUILTIN_F32X4_SQRT,
  BUILTIN_I32X4_ABS,
  BUILTIN_I32X4_ADD,
  BUILTIN_I32X4_MIN_S,
  BUILTIN_I32X4_NEG,
} from "../../src/ir/types";
import {
  CC_DEFAULT,
  CC_KERNEL,
  EFF_ALL,
  FP_FAST,
  LINK_EXPORT,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_BUILTIN,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FMUL,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_VEC_OP,
  packInstFlags,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F32X4,
  TY_MIR_F64,
  TY_MIR_F64X2,
  TY_MIR_I32,
  TY_MIR_I32X4,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VEC_ADD,
  VEC_FMA,
  VEC_HADD,
  VEC_MUL,
  VEC_SPLAT,
  VEC_SUB,
} from "../../src/ir/mir-types";
import { verifyMir } from "../../src/ir/mir-verify";
import { isFastMath, optimizeMir, setFastMath } from "../../src/passes/mir-opt/mir-opt";
import { mirRunVectorize } from "../../src/passes/mir-opt/mir-vectorize";

function countOp(fn: MirFunc, op: i32): i32 {
  let c = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == op) c += 1;
        ii = fn.instNext[ii];
      }
    }
  }
  return c;
}

function bufContains(buf: ByteBuffer, needle: u8*): bool {
  let nLen = 0;
  unsafe { while (needle[nLen] != (0 as u8)) nLen += 1; }
  let hLen = buf.len as i32;
  if (nLen <= 0 || hLen < nLen) return false;
  let hay = buf.data as u8*;
  for (let i = 0; i <= hLen - nLen; i += 1) {
    let ok = true;
    for (let j = 0; j < nLen; j += 1) {
      unsafe { if (hay[i + j] != needle[j]) { ok = false; break; } }
    }
    if (ok) return true;
  }
  return false;
}

function buildI32AddFunc(mod: MirModule, id: i32, cc: i32): MirFunc {
  let fn = new MirFunc(id, "add_i32" as usize, 7, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, cc, EFF_ALL);
  if (cc == CC_KERNEL) { fn.wgSizeX = 64; fn.wgSizeY = 1; fn.wgSizeZ = 1; }
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pA = b.addFuncParam(TY_MIR_PTR_U8);
  let pB = b.addFuncParam(TY_MIR_PTR_U8);
  let pO = b.addFuncParam(TY_MIR_PTR_U8);
  let pN = b.addFuncParam(TY_MIR_I32);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let exit = b.addBlock(reg);
  b.positionAtBlock(pre);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let pa = fn.argCount;
  fn.pushArg(z);
  b.setTermJmp(pre, hdr, pa, 1);
  let iv = b.addBlockParam(hdr, TY_MIR_I32);
  b.positionAtBlock(hdr);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, pN);
  b.setTermBr(hdr, cond, body, 0, 0, exit, 0, 0);
  b.positionAtBlock(body);
  let aa = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pA, iv);
  let ab = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pB, iv);
  let ao = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pO, iv);
  let va = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, aa);
  let vb = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, ab);
  let vs = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, va, vb);
  b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ao, vs);
  let ivNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, o);
  let ba = fn.argCount;
  fn.pushArg(ivNext);
  b.setTermJmp(body, hdr, ba, 1);
  b.positionAtBlock(exit);
  b.setTermRet(exit, -1);
  mirAnalyzeFunc(fn);
  return fn;
}

function buildFpDotFunc(mod: MirModule, id: i32, elemTy: i32, addFlags: i32): MirFunc {
  let elemSz = 8 if elemTy == TY_MIR_F64 else 4;
  let fn = new MirFunc(id, "dot_fp" as usize, 6, TY_MIR_VOID, elemTy, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pX = b.addFuncParam(TY_MIR_PTR_U8);
  let pY = b.addFuncParam(TY_MIR_PTR_U8);
  let pN = b.addFuncParam(TY_MIR_I32);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let exit = b.addBlock(reg);
  b.positionAtBlock(pre);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let zf = b.appendInst0(MIR_OP_CONST_FLOAT, elemTy, 0, 0, 0 as i64, 0);
  let pa = fn.argCount;
  fn.pushArg(z);
  fn.pushArg(zf);
  b.setTermJmp(pre, hdr, pa, 2);
  let iv = b.addBlockParam(hdr, TY_MIR_I32);
  let acc = b.addBlockParam(hdr, elemTy);
  b.positionAtBlock(hdr);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, pN);
  b.setTermBr(hdr, cond, body, 0, 0, exit, 0, 0);
  b.positionAtBlock(body);
  let ax = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSz, 0 as i64, 0, pX, iv);
  let ay = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSz, 0 as i64, 0, pY, iv);
  let lx = b.appendInst1(MIR_OP_LOAD, elemTy, 0, 0, 0 as i64, 0, ax);
  let ly = b.appendInst1(MIR_OP_LOAD, elemTy, 0, 0, 0 as i64, 0, ay);
  let prod = b.appendInst2(MIR_OP_FMUL, elemTy, 0, 0, 0 as i64, 0, lx, ly);
  let accNext = b.appendInst2(MIR_OP_FADD, elemTy, addFlags, 0, 0 as i64, 0, acc, prod);
  let ivNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, o);
  let ba = fn.argCount;
  fn.pushArg(ivNext);
  fn.pushArg(accNext);
  b.setTermJmp(body, hdr, ba, 2);
  b.positionAtBlock(exit);
  b.setTermRet(exit, acc);
  mirAnalyzeFunc(fn);
  return fn;
}

function hasNegZeroSplat(fn: MirFunc): bool {
  let negZeroBits: i64 = ((-9223372036854775807 as i64) - (1 as i64));
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_VEC_OP && fn.instExtra[ii] == VEC_SPLAT) {
          let av = fn.argPool[fn.instArgStart[ii]];
          let di = fn.valDefInst[av];
          if (di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_FLOAT && fn.instImm64[di] == negZeroBits) {
            return true;
          }
        }
        ii = fn.instNext[ii];
      }
    }
  }
  return false;
}

export function test_cc_kernel_never_vectorized(): i32 {
  let mod = new MirModule();
  let kfn = buildI32AddFunc(mod, 0, CC_KERNEL);
  if (mirRunVectorize(mod, kfn) != 0) return 1;
  if (countOp(kfn, MIR_OP_VEC_OP) != 0) return 2;

  let err = new ByteBuffer(256);
  if (optimizeMir(mod, 2, true, err) != 0) return 3;
  if (countOp(kfn, MIR_OP_VEC_OP) != 0) return 4;
  return 0;
}

export function test_fp_reduce_strict_vs_fast_math(): i32 {
  setFastMath(false);
  if (isFastMath()) return 1;

  // 1. Default strict mode must NOT vectorize FP reductions.
  let mStrict = new MirModule();
  let fStrict64 = buildFpDotFunc(mStrict, 0, TY_MIR_F64, 0);
  if (mirRunVectorize(mStrict, fStrict64) != 0) return 2;
  if (countOp(fStrict64, MIR_OP_VEC_OP) != 0) return 3;

  let fStrict32 = buildFpDotFunc(mStrict, 1, TY_MIR_F32, 0);
  if (mirRunVectorize(mStrict, fStrict32) != 0) return 4;

  // 2. Global setFastMath(true) enables vectorization and initializes lanes with -0.0.
  setFastMath(true);
  if (!isFastMath()) { setFastMath(false); return 5; }
  let mFast = new MirModule();
  let fFast64 = buildFpDotFunc(mFast, 0, TY_MIR_F64, 0);
  if (mirRunVectorize(mFast, fFast64) != 1) { setFastMath(false); return 6; }
  if (!hasNegZeroSplat(fFast64)) { setFastMath(false); return 7; }
  let fFast32 = buildFpDotFunc(mFast, 1, TY_MIR_F32, 0);
  if (mirRunVectorize(mFast, fFast32) != 1) { setFastMath(false); return 8; }
  if (!hasNegZeroSplat(fFast32)) { setFastMath(false); return 9; }
  let err = new ByteBuffer(256);
  if (verifyMir(mFast, err) != 0) { setFastMath(false); return 10; }
  setFastMath(false);

  // 3. Per-instruction FP_FAST flag enables vectorization even when global fastMath == false.
  let mAttr = new MirModule();
  let fpFastFlags = packInstFlags(0, FP_FAST, 0, 0, 0, 0, 0);
  let fAttr = buildFpDotFunc(mAttr, 0, TY_MIR_F64, fpFastFlags);
  if (mirRunVectorize(mAttr, fAttr) != 1) return 11;
  if (!hasNegZeroSplat(fAttr)) return 12;
  if (verifyMir(mAttr, err) != 0) return 13;
  return 0;
}

export function test_int_reduce_always_vectorized(): i32 {
  setFastMath(false);
  let mod = new MirModule();
  let fn = new MirFunc(0, "sum_i32" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pX = b.addFuncParam(TY_MIR_PTR_U8);
  let pN = b.addFuncParam(TY_MIR_I32);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let exit = b.addBlock(reg);
  b.positionAtBlock(pre);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let pa = fn.argCount;
  fn.pushArg(z);
  fn.pushArg(z);
  b.setTermJmp(pre, hdr, pa, 2);
  let iv = b.addBlockParam(hdr, TY_MIR_I32);
  let acc = b.addBlockParam(hdr, TY_MIR_I32);
  b.positionAtBlock(hdr);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, pN);
  b.setTermBr(hdr, cond, body, 0, 0, exit, 0, 0);
  b.positionAtBlock(body);
  let ax = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pX, iv);
  let lx = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, ax);
  let accNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, acc, lx);
  let ivNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, o);
  let ba = fn.argCount;
  fn.pushArg(ivNext);
  fn.pushArg(accNext);
  b.setTermJmp(body, hdr, ba, 2);
  b.positionAtBlock(exit);
  b.setTermRet(exit, acc);
  mirAnalyzeFunc(fn);

  if (mirRunVectorize(mod, fn) != 1) return 1;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 2;
  return 0;
}

export function test_vec_hdr_int_min_guard(): i32 {
  let mod = new MirModule();
  let fn = buildI32AddFunc(mod, 0, CC_DEFAULT);
  if (mirRunVectorize(mod, fn) != 1) return 1;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 2;

  // Verify a block (vecHdr) guards ivVec < boundVal (SLT) AND (boundVal - ivVec) >=u vf (UGE).
  let foundGuard = false;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let sawSlt = false;
    let sawSub = false;
    let sawUge = false;
    let sawAnd = false;
    unsafe {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let ex = fn.instExtra[ii];
        if (op == MIR_OP_ICMP && ex == MIR_CC_SLT) sawSlt = true;
        if (op == MIR_OP_SUB) sawSub = true;
        if (op == MIR_OP_ICMP && ex == MIR_CC_UGE) sawUge = true;
        if (op == MIR_OP_AND) sawAnd = true;
        ii = fn.instNext[ii];
      }
    }
    if (sawSlt && sawSub && sawUge && sawAnd) foundGuard = true;
  }
  if (!foundGuard) return 3;
  return 0;
}

export function test_c23_emit_wrapping_fma_and_no_scalar_loops(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "simd_ops" as usize, 8, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let iv = b.addFuncParam(TY_MIR_I32X4);
  let ib = b.addFuncParam(TY_MIR_I32X4);
  let fv = b.addFuncParam(TY_MIR_F32X4);
  let fb = b.addFuncParam(TY_MIR_F32X4);
  let fc = b.addFuncParam(TY_MIR_F32X4);
  let dv = b.addFuncParam(TY_MIR_F64X2);
  let db = b.addFuncParam(TY_MIR_F64X2);
  let dc = b.addFuncParam(TY_MIR_F64X2);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let blk = b.addBlock(reg);
  b.positionAtBlock(blk);
  let ia = b.appendInst2(MIR_OP_VEC_OP, TY_MIR_I32X4, 0, VEC_ADD, 0 as i64, 0, iv, ib);
  let isub = b.appendInst2(MIR_OP_VEC_OP, TY_MIR_I32X4, 0, VEC_SUB, 0 as i64, 0, ia, ib);
  let imul = b.appendInst2(MIR_OP_VEC_OP, TY_MIR_I32X4, 0, VEC_MUL, 0 as i64, 0, isub, ib);
  let badd = b.appendInst2(MIR_OP_BUILTIN, TY_MIR_I32X4, 0, BUILTIN_I32X4_ADD, 0 as i64, 0, imul, ib);
  let bneg = b.appendInst1(MIR_OP_BUILTIN, TY_MIR_I32X4, 0, BUILTIN_I32X4_NEG, 0 as i64, 0, badd);
  let bminI = b.appendInst2(MIR_OP_BUILTIN, TY_MIR_I32X4, 0, BUILTIN_I32X4_MIN_S, 0 as i64, 0, bneg, ib);
  let babsI = b.appendInst1(MIR_OP_BUILTIN, TY_MIR_I32X4, 0, BUILTIN_I32X4_ABS, 0 as i64, 0, bminI);
  let _ffma = b.appendInst3(MIR_OP_VEC_OP, TY_MIR_F32X4, 0, VEC_FMA, 0 as i64, 0, fv, fb, fc);
  let _dfma = b.appendInst3(MIR_OP_VEC_OP, TY_MIR_F64X2, 0, VEC_FMA, 0 as i64, 0, dv, db, dc);
  let _fmin = b.appendInst2(MIR_OP_BUILTIN, TY_MIR_F32X4, 0, BUILTIN_F32X4_MIN, 0 as i64, 0, fv, fb);
  let _fsqrt = b.appendInst1(MIR_OP_BUILTIN, TY_MIR_F32X4, 0, BUILTIN_F32X4_SQRT, 0 as i64, 0, fv);
  let hsum = b.appendInst1(MIR_OP_VEC_OP, TY_MIR_I32, 0, VEC_HADD, 0 as i64, 0, babsI);
  b.setTermRet(blk, hsum);
  mirAnalyzeFunc(fn);

  let out = emitC23Mir(mod);
  if (!bufContains(out, "ms_i32x4_add(" as u8*)) return 1;
  if (!bufContains(out, "ms_i32x4_sub(" as u8*)) return 2;
  if (!bufContains(out, "ms_i32x4_mul(" as u8*)) return 3;
  if (!bufContains(out, "ms_i32x4_neg(" as u8*)) return 4;
  if (!bufContains(out, "ms_i32x4_min_s(" as u8*)) return 5;
  if (!bufContains(out, "ms_i32x4_abs(" as u8*)) return 6;
  if (!bufContains(out, "ms_f32x4_fma(" as u8*)) return 7;
  if (!bufContains(out, "ms_f64x2_fma(" as u8*)) return 8;
  if (!bufContains(out, "ms_f32x4_min(" as u8*)) return 9;
  if (!bufContains(out, "ms_f32x4_sqrt(" as u8*)) return 10;
  if (bufContains(out, "for (int __l = 0; __l < 4; __l++)" as u8*)) return 11;
  if (bufContains(out, "for (int __l = 0; __l < 2; __l++)" as u8*)) return 12;
  return 0;
}

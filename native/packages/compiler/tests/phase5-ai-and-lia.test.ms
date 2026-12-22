// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 5 Round 2 Unit Tests:
//   - Congruence (CRT meet, arithmetic, shifts) & KnownBits (carry-ripple add, shifts, range)
//   - Fluctuat-style FloatError domain (finite tracking, rounding error, NaN/Inf on div0/neg-sqrt)
//   - ExactLraSimplex & LIA Diophantine/Gomory/Branch-and-Bound solver + integer Farkas cert
//   - SSA MIR Abstract Interpreter (ReducedProduct + FloatError + widening/narrowing + branch refinement)
//   - Content-hashed ProofCache memoization
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../src/ir/mir";
import { f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../src/ir/mir-cfg";
import {
  CC_DEFAULT,
  EFF_ALL,
  LINK_EXPORT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FDIV,
  MIR_OP_FMUL,
  MIR_OP_ICMP,
  MIR_OP_SDIV,
  MIR_OP_SHL,
  OVF_WRAP,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VF_FINITE,
  VF_NONZERO,
  VF_NOTRAP,
} from "../src/ir/mir-types";
import {
  congAdd,
  congConst,
  congContains,
  congMake,
  congMeet,
  congMul,
  feAdd,
  feConst,
  feDiv,
  feIsDefinitelyFinite,
  feMaxAbsError,
  feMul,
  feRange,
  feSqrt,
  kbAdd,
  kbAnd,
  kbConst,
  kbIsNonZero,
  kbMake,
  kbOr,
  kbRangeUnsigned,
  kbShlConst,
  kbTop,
  rpAdd,
  rpRange,
} from "../src/verify/ai-domains";
import { verifyLraIntFarkasCert } from "../src/verify/cert";
import {
  EXACT_LRA_SAT,
  EXACT_LRA_UNSAT,
  ExactLraSimplex,
} from "../src/verify/exact-lra";
import { LRA_OP_EQ, LRA_OP_GE, LRA_OP_LE } from "../src/verify/lra";
import {
  CACHE_DISPROVED,
  CACHE_MISS,
  CACHE_PROVED,
  ProofCache,
} from "../src/verify/proof-cache";
import { mirRunAbstractInterp } from "../src/passes/mir-opt/mir-abstract-interp";

export function test_known_bits_and_congruence_domains(): i32 {
  // Congruence CRT meet: x ≡ 1 (mod 2) ∧ x ≡ 2 (mod 3) => x ≡ 5 (mod 6)
  let c1 = congMake(2 as i64, 1 as i64);
  let c2 = congMake(3 as i64, 2 as i64);
  let cm = congMeet(c1, c2);
  if (cm.isBot || cm.stride != (6 as i64) || cm.offset != (5 as i64)) return 1;
  if (!congContains(cm, 11 as i64) || congContains(cm, 10 as i64)) return 2;

  // Disjoint congruences: x ≡ 0 (mod 2) ∧ x ≡ 1 (mod 2) => bottom
  let cEven = congMake(2 as i64, 0 as i64);
  if (!congMeet(cEven, c1).isBot) return 3;

  // Arithmetic: (4Z + 2) + (6Z + 3) = 2Z + 1; (4Z + 2) * 3 = 12Z + 6
  let cs = congAdd(congMake(4 as i64, 2 as i64), congMake(6 as i64, 3 as i64));
  if (cs.stride != (2 as i64) || cs.offset != (1 as i64)) return 4;
  let cp = congMul(congMake(4 as i64, 2 as i64), congConst(3 as i64));
  if (cp.stride != (12 as i64) || cp.offset != (6 as i64)) return 5;

  // KnownBits: even + 1 has LSB == 1 -> guaranteed nonzero!
  let kbEven = kbMake(1 as u64, 0 as u64, 32);
  let kbOdd = kbAdd(kbEven, kbConst(1 as u64, 32));
  if ((kbOdd.ones & (1 as u64)) == (0 as u64) || !kbIsNonZero(kbOdd)) return 6;

  // Shift left by 3 guarantees low 3 bits are 0
  let kbSh = kbShlConst(kbTop(32), 3);
  if ((kbSh.zeros & (7 as u64)) != (7 as u64)) return 7;

  // Bitwise AND / OR + range leading zeros
  let kbR = kbRangeUnsigned(16 as u64, 23 as u64, 32);
  if ((kbR.ones & (16 as u64)) == (0 as u64)) return 8;
  let kbA = kbAnd(kbR, kbConst(0x1f as u64, 32));
  let kbO = kbOr(kbA, kbConst(1 as u64, 32));
  if (!kbIsNonZero(kbO)) return 9;

  // ReducedProduct no-overflow check vs overflow check
  unsafe {
    let noOvf = alloc(4 as usize) as i32*;
    let rSmall = rpAdd(rpRange(0 as i64, 100 as i64, 32, true), rpRange(0 as i64, 50 as i64, 32, true), OVF_WRAP, noOvf);
    if (noOvf[0] != 1 || rSmall.lo != (0 as i64) || rSmall.hi != (150 as i64)) return 10;
    let rBig = rpAdd(rpRange(0 as i64, 2000000000 as i64, 32, true), rpRange(0 as i64, 1000000000 as i64, 32, true), OVF_WRAP, noOvf);
    if (noOvf[0] != 0 || rBig.isBot) return 11;
  }

  return 0;
}

export function test_float_error_domain(): i32 {
  let a = feConst(1.5, false);
  let b = feConst(2.25, false);
  let s = feAdd(a, b);
  let p = feMul(s, b);
  if (!feIsDefinitelyFinite(p)) return 1;
  if (feMaxAbsError(p) <= 0.0 || feMaxAbsError(p) > 1.0e-12) return 2;

  // Safe division away from zero -> definitely finite
  let denom = feRange(2.0, 4.0, false);
  let qOk = feDiv(p, denom);
  if (!feIsDefinitelyFinite(qOk)) return 3;

  // Division spanning zero -> mayBeNaN & mayBeInf
  let denomZ = feRange(-1.0, 1.0, false);
  let qBad = feDiv(a, denomZ);
  if (!qBad.mayBeNaN || !qBad.mayBeInf || feIsDefinitelyFinite(qBad)) return 4;

  // Sqrt of negative-possible interval -> mayBeNaN
  let negIv = feRange(-2.0, 4.0, false);
  let sqBad = feSqrt(negIv);
  if (!sqBad.mayBeNaN) return 5;
  let sqOk = feSqrt(feRange(4.0, 9.0, false));
  if (!feIsDefinitelyFinite(sqOk) || sqOk.realLo < 1.99 || sqOk.realHi > 3.01) return 6;

  return 0;
}

export function test_exact_lra_and_lia_gomory_bb(): i32 {
  // 1. Continuous LRA contradiction: x >= 2, y >= 3, 2x + 3y <= 12 -> UNSAT + exact Farkas cert
  let s1 = new ExactLraSimplex();
  s1.internVar("x");
  s1.internVar("y");
  unsafe {
    let cs = alloc(16 as usize) as i64*;
    cs[0] = 1 as i64; cs[1] = 0 as i64;
    if (!s1.addConstraintInt(cs, 2, LRA_OP_GE, 2 as i64)) return 1;
    cs[0] = 0 as i64; cs[1] = 1 as i64;
    if (!s1.addConstraintInt(cs, 2, LRA_OP_GE, 3 as i64)) return 2;
    cs[0] = 2 as i64; cs[1] = 3 as i64;
    if (!s1.addConstraintInt(cs, 2, LRA_OP_LE, 12 as i64)) return 3;
    if (s1.check(64) != EXACT_LRA_UNSAT) return 4;
    let cert = s1.extractLraCert();
    if (cert == null || !verifyLraIntFarkasCert(cert)) return 5;

    // 2. Integer-only contradiction: 2*x + 2*y == 3 (SAT over Q, UNSAT over Z via Diophantine GCD)
    let s2 = new ExactLraSimplex();
    s2.internVar("x");
    s2.internVar("y");
    cs[0] = 2 as i64; cs[1] = 2 as i64;
    s2.addConstraintInt(cs, 2, LRA_OP_EQ, 3 as i64);
    if (s2.solveLia(32) != EXACT_LRA_UNSAT) return 6;

    // 3. Satisfiable integer system: 2*x + 3*y == 7, x >= 0, y >= 0 (solution x=2, y=1)
    let s3 = new ExactLraSimplex();
    s3.internVar("x");
    s3.internVar("y");
    cs[0] = 1 as i64; cs[1] = 0 as i64;
    if (!s3.addConstraintInt(cs, 2, LRA_OP_GE, 0 as i64)) return 7;
    cs[0] = 0 as i64; cs[1] = 1 as i64;
    if (!s3.addConstraintInt(cs, 2, LRA_OP_GE, 0 as i64)) return 8;
    cs[0] = 2 as i64; cs[1] = 3 as i64;
    if (!s3.addConstraintInt(cs, 2, LRA_OP_EQ, 7 as i64)) return 9;
    if (s3.solveLia(64) != EXACT_LRA_SAT) return 10;
  }

  return 0;
}

export function test_mir_abstract_interp_exact_machine_semantics(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "ai_fn" as usize, 5, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pX = b.addFuncParam(TY_MIR_I32);
  let r = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(r);
  let hdr = b.addBlock(r);
  let body = b.addBlock(r);
  let exit = b.addBlock(r);

  // Entry: pre jumps to loop header with iv=0; loop runs while iv < 10.
  b.positionAtBlock(pre);
  let c0 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let c1 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let c2 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
  let c10 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 10 as i64, 0);
  let f1 = b.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(1.5), 0);
  let f2 = b.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.5), 0);
  let f0 = b.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(0.0), 0);
  let fSum = b.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, f1, f2);
  let fBad = b.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, fSum, f0);
  let sh = b.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, pX, c2);
  let pa = fn.argCount;
  fn.pushArg(c0);
  b.setTermJmp(pre, hdr, pa, 1);

  let iv = b.addBlockParam(hdr, TY_MIR_I32);
  b.positionAtBlock(hdr);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, c10);
  b.setTermBr(hdr, cond, body, 0, 0, exit, 0, 0);

  b.positionAtBlock(body);
  let denom = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, c1);
  let q = b.appendInst2(MIR_OP_SDIV, TY_MIR_I32, 0, 0, 0 as i64, 0, c10, denom);
  let ivNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, c1);
  let ba = fn.argCount;
  fn.pushArg(ivNext);
  b.setTermJmp(body, hdr, ba, 1);

  b.positionAtBlock(exit);
  b.setTermRet(exit, iv);
  mirAnalyzeFunc(fn);

  let ai = mirRunAbstractInterp(mod, fn, true);
  unsafe {
    // Shift left by 2 guarantees congruence 0 mod 4.
    if (ai.rpValid[sh] == (0 as u8) || ai.rpCongStride[sh] != (4 as i64) || ai.rpCongOff[sh] != (0 as i64)) return 1;
    // iv + 1 inside body (where iv in [0, 9]) is in [1, 10] -> proved nonzero divisor!
    if (ai.provedNonZeroDivs < 1) return 2;
    if ((fn.valFlags[denom] & VF_NONZERO) == 0 || (fn.valFlags[q] & VF_NOTRAP) == 0) return 3;
    // f1 + f2 is definitely finite; fSum / 0.0 must be flagged mayBeNaN/mayBeInf!
    if (ai.feValid[fSum] == (0 as u8) || ai.feMayBeNaN[fSum] != (0 as u8) || (fn.valFlags[fSum] & VF_FINITE) == 0) return 4;
    if (ai.feValid[fBad] == (0 as u8) || ai.feMayBeNaN[fBad] == (0 as u8) || (fn.valFlags[fBad] & VF_FINITE) != 0) return 5;
  }
  if (fBad < 0) return 6;
  return 0;
}

export function test_proof_cache_memoization(): i32 {
  let pc = new ProofCache();
  if (pc.lookup("query:a<b=>a<=b") != CACHE_MISS) return 1;
  pc.store("query:a<b=>a<=b", CACHE_PROVED);
  pc.store("query:x==0=>x>0", CACHE_DISPROVED);
  if (pc.lookup("query:a<b=>a<=b") != CACHE_PROVED) return 2;
  if (pc.lookup("query:x==0=>x>0") != CACHE_DISPROVED) return 3;
  if (pc.hits != 2 || pc.misses != 1 || pc.entries != 2) return 4;
  pc.reset();
  if (pc.lookup("query:a<b=>a<=b") != CACHE_MISS) return 5;
  return 0;
}

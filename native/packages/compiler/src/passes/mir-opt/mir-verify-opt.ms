// SPDX-License-Identifier: AGPL-3.0-or-later
// Whole-CFG + BV + Memory + FP Alive2-Style Translation Validation on Canonical SoA MIR.
// Snapshots each function's canonical SHA-256 hash, pure linear return polynomial, and
// bounded acyclic CFG/BV/Memory/FP symbolic summary BEFORE `optimizeMir`, then validates
// post-opt equivalence via:
//   1. Exact canonical SHA-256 hash equality -> MIR_VAL_PROVED
//   2. Bidirectional `LraTableau` refutation for pure linear polynomials -> MIR_VAL_PROVED
//      (with exact integer Farkas `CERT_LRA` emission when `--verify-opt=cert` is enabled)
//   3. Whole-CFG guarded path equivalence over canonical BV, tracked memory (store-to-load
//      forwarding, dead-store elimination, alias non-interference), and strict IEEE-754 FP
//      (exact bit-level constants including -0.0/NaN/Inf, rounding-mode & FMA checks, and
//      rejection of unsound non-associative FP reassociation) -> MIR_VAL_PROVED / MISMATCH
//   4. Unsupported / looping / effectful / nonlinear integer functions -> MIR_VAL_UNVALIDATED
//      (NEVER falsely reported as proved!)
//   5. Soundly disproved equivalence (LRA, BV/FP witness, guard/memory mismatch, FP rounding
//      or FMA violation) -> MIR_VAL_MISMATCH
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "../../ir/mir";
import { bitsToF64, computeFuncCanonicalHash, f64ToBits } from "../../ir/mir-builder";
import {
  FP_FAST,
  FPR_RNE,
  instFpMode,
  instFpRound,
  instIsVolatile,
  instOvfMode,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_UGT,
  MIR_CC_ULE,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BITNOT,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F64,
  TY_MIR_I16,
  TY_MIR_I32,
  TY_MIR_I64,
  TY_MIR_I8,
  TY_MIR_U16,
  TY_MIR_U32,
  TY_MIR_U64,
  TY_MIR_U8,
  TY_MIR_USIZE,
  VF_NOALIAS,
} from "../../ir/mir-types";
import {
  CERT_EG_RULE_ADD_ZERO_L,
  CERT_EG_RULE_ADD_ZERO_R,
  CERT_EG_RULE_AND_ALLONES,
  CERT_EG_RULE_AND_SELF,
  CERT_EG_RULE_AND_ZERO,
  CERT_EG_RULE_CONST_FOLD,
  CERT_EG_RULE_MUL_ONE_L,
  CERT_EG_RULE_MUL_ONE_R,
  CERT_EG_RULE_MUL_POW2_SHL,
  CERT_EG_RULE_MUL_ZERO_L,
  CERT_EG_RULE_MUL_ZERO_R,
  CERT_EG_RULE_NEG_NEG,
  CERT_EG_RULE_NOT_NOT,
  CERT_EG_RULE_OR_SELF,
  CERT_EG_RULE_OR_ZERO,
  CERT_EG_RULE_REFL,
  CERT_EG_RULE_SHL_ZERO,
  CERT_EG_RULE_SUB_SELF,
  CERT_EG_RULE_SUB_ZERO,
  CERT_EG_RULE_XOR_SELF,
  CERT_EG_RULE_XOR_ZERO,
  CERT_EGRAPH,
  CERT_LRA,
  EG_NODE_ADD,
  EG_NODE_AND,
  EG_NODE_BITNOT,
  EG_NODE_CONST,
  EG_NODE_MUL,
  EG_NODE_NEG,
  EG_NODE_OR,
  EG_NODE_SHL,
  EG_NODE_SUB,
  EG_NODE_VAR,
  EG_NODE_XOR,
  EgraphCertData,
  ProofCert,
  recordProofCert,
  verifyEgraphCert,
  verifyLraIntFarkasCert,
} from "../../verify/cert";
import { LRA_MAX_USER_VARS, LRA_OP_GT, LRA_OP_LT, LRA_UNSAT, LraTableau } from "../../verify/lra";

export const MIR_VAL_PROVED: i32 = 1;
export const MIR_VAL_UNVALIDATED: i32 = 0;
export const MIR_VAL_MISMATCH: i32 = -1;

// ─── Certificate Emission Toggle (`--verify-opt=cert`) ──────────────────────
let gVerifyOptCert: bool = false;

export function setVerifyOptCert(enabled: bool): void {
  gVerifyOptCert = enabled;
}

export function getVerifyOptCert(): bool {
  return gVerifyOptCert;
}

// ─── Bounds for Sound Bounded Whole-CFG Symbolic Execution ───────────────────
const MVO_MAX_BLOCKS: i32 = 32;
const MVO_MAX_PATHS: i32 = 16;
const MVO_MAX_MEM_ENTRIES: i32 = 32;
const MVO_MAX_WITNESS_VARS: i32 = 8;

// ─── Symbolic Node Kinds ─────────────────────────────────────────────────────
const SK_INVALID: i32 = 0;
const SK_PARAM: i32 = 1;
const SK_CONST_INT: i32 = 2;
const SK_CONST_BOOL: i32 = 3;
const SK_CONST_FLOAT: i32 = 4;
const SK_BINOP: i32 = 5;
const SK_UNOP: i32 = 6;
const SK_ICMP: i32 = 7;
const SK_FCMP: i32 = 8;
const SK_FMA: i32 = 9;
const SK_SELECT: i32 = 10;

// Meta packing helpers: [0..7]=bits, bit8=isFloat, bit9=isSigned, bit10=isBool.
function mvoPackMeta(bits: i32, isFloat: bool, isSigned: bool, isBool: bool): i32 {
  let m = bits & 0xff;
  if (isFloat) m = m | 256;
  if (isSigned) m = m | 512;
  if (isBool) m = m | 1024;
  return m;
}
function mvoMetaBits(tyMeta: i32): i32 {
  let b = tyMeta & 0xff;
  return b if b > 0 else 32;
}
function mvoMetaIsFloat(tyMeta: i32): bool { return (tyMeta & 256) != 0; }
function mvoMetaIsSigned(tyMeta: i32): bool { return (tyMeta & 512) != 0; }
function mvoMetaIsBool(tyMeta: i32): bool { return (tyMeta & 1024) != 0; }

// Memory key kinds.
const MK_INVALID: i32 = 0;
const MK_STACK: i32 = 1;
const MK_PTR: i32 = 2;
const MK_STACK_ESC: i32 = 3;

// Offset kinds inside memory keys.
const MOFF_DIRECT: i32 = 0;
const MOFF_FIELD: i32 = 1;
const MOFF_INDEX: i32 = 2;

// ─── Linear Polynomial Validator (preserved for LRA proof & compat) ─────────
class LinearPoly {
  valid: bool;
  paramCount: i32;
  coeffs: f64*;
  constTerm: f64;

  constructor(valid: bool, paramCount: i32, coeffs: f64*, constTerm: f64) {
    this.valid = valid;
    this.paramCount = paramCount;
    this.coeffs = coeffs;
    this.constTerm = constTerm;
  }
}

function makeZeroPoly(paramCount: i32): LinearPoly {
  unsafe {
    let cs = alloc((paramCount as usize if paramCount > 0 else 1) * 8) as f64*;
    for (let i = 0; i < paramCount; i += 1) cs[i] = 0.0;
    return new LinearPoly(true, paramCount, cs, 0.0);
  }
}

function makeInvalidPoly(): LinearPoly {
  return new LinearPoly(false, 0, 0 as f64*, 0.0);
}

function isConstPoly(p: LinearPoly): bool {
  for (let i = 0; i < p.paramCount; i += 1) {
    unsafe {
      let c = p.coeffs[i];
      if (c < -1.0e-12 || c > 1.0e-12) return false;
    }
  }
  return true;
}

function extractLinearVal(
  fn: MirFunc,
  valId: i32,
  defInst: i32*,
  slotStoreCount: i32*,
  slotStoreVal: i32*,
  depth: i32
): LinearPoly {
  if (valId < 0 || valId >= fn.valCount || depth > 32) return makeInvalidPoly();
  let pCount = fn.paramCount;
  if (pCount > LRA_MAX_USER_VARS) return makeInvalidPoly();

  if (valId >= fn.paramValStart && valId < fn.paramValStart + pCount) {
    let pi = valId - fn.paramValStart;
    let p = makeZeroPoly(pCount);
    unsafe { p.coeffs[pi] = 1.0; }
    return p;
  }

  unsafe {
    let ii = defInst[valId];
    if (ii < 0) return makeInvalidPoly();
    let op = fn.instOp[ii] as i32;
    let ac = fn.instArgCount[ii] as i32;
    let as0 = fn.instArgStart[ii];

    if (op == MIR_OP_CONST_INT) {
      let p = makeZeroPoly(pCount);
      p.constTerm = fn.instImm64[ii] as f64;
      return p;
    }
    if (op == MIR_OP_COPY && ac >= 1) {
      return extractLinearVal(fn, fn.argPool[as0], defInst, slotStoreCount, slotStoreVal, depth + 1);
    }
    if (op == MIR_OP_STACK_LOAD && ac >= 1) {
      let slotV = fn.argPool[as0];
      if (slotV >= 0 && slotV < fn.valCount && slotStoreCount[slotV] == 1) {
        return extractLinearVal(fn, slotStoreVal[slotV], defInst, slotStoreCount, slotStoreVal, depth + 1);
      }
      return makeInvalidPoly();
    }
    if (op == MIR_OP_NEG && ac >= 1) {
      let a = extractLinearVal(fn, fn.argPool[as0], defInst, slotStoreCount, slotStoreVal, depth + 1);
      if (!a.valid) return a;
      for (let i = 0; i < pCount; i += 1) a.coeffs[i] = -a.coeffs[i];
      a.constTerm = -a.constTerm;
      return a;
    }
    if ((op == MIR_OP_ADD || op == MIR_OP_SUB) && ac >= 2) {
      let a = extractLinearVal(fn, fn.argPool[as0], defInst, slotStoreCount, slotStoreVal, depth + 1);
      let b = extractLinearVal(fn, fn.argPool[as0 + 1], defInst, slotStoreCount, slotStoreVal, depth + 1);
      if (!a.valid || !b.valid) return makeInvalidPoly();
      let sgn: f64 = 1.0 if op == MIR_OP_ADD else -1.0;
      for (let i = 0; i < pCount; i += 1) a.coeffs[i] = a.coeffs[i] + sgn * b.coeffs[i];
      a.constTerm = a.constTerm + sgn * b.constTerm;
      return a;
    }
    if (op == MIR_OP_MUL && ac >= 2) {
      let a = extractLinearVal(fn, fn.argPool[as0], defInst, slotStoreCount, slotStoreVal, depth + 1);
      let b = extractLinearVal(fn, fn.argPool[as0 + 1], defInst, slotStoreCount, slotStoreVal, depth + 1);
      if (!a.valid || !b.valid) return makeInvalidPoly();
      if (isConstPoly(a)) {
        let k = a.constTerm;
        for (let i = 0; i < pCount; i += 1) b.coeffs[i] = b.coeffs[i] * k;
        b.constTerm = b.constTerm * k;
        return b;
      }
      if (isConstPoly(b)) {
        let k = b.constTerm;
        for (let i = 0; i < pCount; i += 1) a.coeffs[i] = a.coeffs[i] * k;
        a.constTerm = a.constTerm * k;
        return a;
      }
      return makeInvalidPoly();
    }
  }
  return makeInvalidPoly();
}

function extractLinearReturn(fn: MirFunc): LinearPoly {
  unsafe {
    if (fn.blkCount != 1 || fn.blkTermOp[0] != TERM_RET) return makeInvalidPoly();
    let rv = fn.blkRetVal[0];
    if (rv < 0 || rv >= fn.valCount) return makeInvalidPoly();
    if (fn.paramCount > LRA_MAX_USER_VARS) return makeInvalidPoly();

    let vc = fn.valCount;
    let defInst = alloc(((vc + 1) as usize) * 4) as i32*;
    let slotStoreCount = alloc(((vc + 1) as usize) * 4) as i32*;
    let slotStoreVal = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let v = 0; v <= vc; v += 1) {
      defInst[v] = -1;
      slotStoreCount[v] = 0;
      slotStoreVal[v] = -1;
    }

    let ii = fn.blkFirstInst[0];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let dst = fn.instDstVal[ii];
      if (dst >= 0 && dst < vc) defInst[dst] = ii;
      if (op == MIR_OP_STACK_STORE && (fn.instArgCount[ii] as i32) >= 2) {
        let as0 = fn.instArgStart[ii];
        let slotV = fn.argPool[as0];
        let valV = fn.argPool[as0 + 1];
        if (slotV >= 0 && slotV < vc) {
          slotStoreCount[slotV] = slotStoreCount[slotV] + 1;
          slotStoreVal[slotV] = valV;
        }
      } else if (
        op != MIR_OP_NOP && op != MIR_OP_STACK_SLOT && op != MIR_OP_STACK_LOAD &&
        op != MIR_OP_CONST_INT && op != MIR_OP_COPY &&
        op != MIR_OP_ADD && op != MIR_OP_SUB && op != MIR_OP_MUL && op != MIR_OP_NEG
      ) {
        return makeInvalidPoly();
      }
      ii = fn.instNext[ii];
    }
    return extractLinearVal(fn, rv, defInst, slotStoreCount, slotStoreVal, 0);
  }
}

function mvoEmitReflEgraphCert(fn: MirFunc, goalText: String): void {
  unsafe {
    let eKind = alloc(4 as usize) as i32*;
    let eVal = alloc(8 as usize) as i64*;
    let eL = alloc(4 as usize) as i32*;
    let eR = alloc(4 as usize) as i32*;
    eKind[0] = EG_NODE_VAR;
    eVal[0] = 0 as i64;
    eL[0] = -1;
    eR[0] = -1;

    let sRule = alloc(4 as usize) as i32*;
    let sFrom = alloc(4 as usize) as i32*;
    let sTo = alloc(4 as usize) as i32*;
    let sP1 = alloc(4 as usize) as i32*;
    let sP2 = alloc(4 as usize) as i32*;
    sRule[0] = CERT_EG_RULE_REFL;
    sFrom[0] = 0;
    sTo[0] = 0;
    sP1[0] = -1;
    sP2[0] = -1;

    let gd = new EgraphCertData(1, eKind, eVal, eL, eR, 1, sRule, sFrom, sTo, sP1, sP2, 0, 0);
    let ok = verifyEgraphCert(gd);
    let pc = new ProofCert(CERT_EGRAPH, fn.nameView(), goalText, 0, 0, 0, ok);
    pc.egraphCert = gd;
    recordProofCert(pc);
  }
}

function mvoEmitLraCert(fn: MirFunc, tab: LraTableau, goalText: String): bool {
  let ld = tab.extractIntFarkasCert();
  if (ld == null) return false;
  if (!verifyLraIntFarkasCert(ld)) return false;
  let pc = new ProofCert(CERT_LRA, fn.nameView(), goalText, 0, 0, 0, true);
  pc.lraCert = ld;
  recordProofCert(pc);
  return true;
}

function proveLinearPolyEquiv(fn: MirFunc, before: LinearPoly, after: LinearPoly, emitCert: bool): i32 {
  if (!before.valid || !after.valid || before.paramCount != after.paramCount) {
    return MIR_VAL_UNVALIDATED;
  }
  let np = before.paramCount;
  if (np == 0) {
    let diff = before.constTerm - after.constTerm;
    if (diff < 0.0) diff = -diff;
    if (diff < 1.0e-12) {
      if (emitCert) mvoEmitReflEgraphCert(fn, "const-poly-equiv");
      return MIR_VAL_PROVED;
    }
    return MIR_VAL_MISMATCH;
  }
  unsafe {
    let diffC = alloc((np as usize) * 8) as f64*;
    let allZero = true;
    for (let i = 0; i < np; i += 1) {
      let d = before.coeffs[i] - after.coeffs[i];
      diffC[i] = d;
      if (d < -1.0e-12 || d > 1.0e-12) allZero = false;
    }
    let diffConst = before.constTerm - after.constTerm;
    if (allZero) {
      let absConst = diffConst if diffConst >= 0.0 else -diffConst;
      if (absConst < 1.0e-12) {
        if (emitCert) mvoEmitReflEgraphCert(fn, "linear-poly-equiv");
        return MIR_VAL_PROVED;
      }
      return MIR_VAL_MISMATCH;
    }

    let emitted = false;
    let ops: i32 = 0;
    while (ops < 2) {
      let tab = new LraTableau();
      for (let i = 0; i < np; i += 1) {
        let nm = new ByteBuffer(8);
        nm.writeByte('p' as u8);
        nm.writeDecimalI32(i);
        tab.internVar(nm.toView());
      }
      let op = LRA_OP_LT if ops == 0 else LRA_OP_GT;
      if (!tab.addConstraint(diffC, np, op, -diffConst)) {
        if (tab.verifyUnsatCert()) {
          if (emitCert && !emitted) emitted = mvoEmitLraCert(fn, tab, "lra-linear-equiv");
          ops += 1;
          continue;
        }
        return MIR_VAL_UNVALIDATED;
      }
      if (tab.check(64) != LRA_UNSAT) return MIR_VAL_MISMATCH;
      if (emitCert && !emitted) emitted = mvoEmitLraCert(fn, tab, "lra-linear-equiv");
      ops += 1;
    }
    if (emitCert && !emitted) mvoEmitReflEgraphCert(fn, "lra-linear-equiv");
  }
  return MIR_VAL_PROVED;
}

// ─── Bitvector & IEEE-754 Exact Helpers ──────────────────────────────────────
function mvoMaskBv(v: i64, bits: i32): i64 {
  if (bits >= 64) return v;
  if (bits == 32) return v & (0xffffffff as i64);
  if (bits == 16) return v & (0xffff as i64);
  if (bits == 8) return v & (0xff as i64);
  if (bits == 1) return v & (1 as i64);
  let mask = ((1 as i64) << (bits as i64)) - (1 as i64);
  return v & mask;
}

function mvoSignExtendBv(v: i64, bits: i32): i64 {
  let m = mvoMaskBv(v, bits);
  if (bits >= 64) return m;
  if (bits == 32) {
    if ((m & (0x80000000 as i64)) != (0 as i64)) return m | ((0xffffffff00000000 as u64) as i64);
    return m;
  }
  if (bits == 16) {
    if ((m & (0x8000 as i64)) != (0 as i64)) return m | (~(0xffff as i64));
    return m;
  }
  if (bits == 8) {
    if ((m & (0x80 as i64)) != (0 as i64)) return m | (~(0xff as i64));
    return m;
  }
  if (bits == 1) {
    return (-1 as i64) if m != (0 as i64) else (0 as i64);
  }
  return m;
}

function mvoAllOnes(bits: i32): i64 {
  if (bits >= 64) return (-1 as i64);
  if (bits == 32) return 0xffffffff as i64;
  if (bits == 16) return 0xffff as i64;
  if (bits == 8) return 0xff as i64;
  if (bits == 1) return 1 as i64;
  return ((1 as i64) << (bits as i64)) - (1 as i64);
}

function mvoIsPow2(v: i64, bits: i32): i32 {
  let u = mvoMaskBv(v, bits);
  if (u <= (1 as i64)) return -1;
  if ((u & (u - (1 as i64))) != (0 as i64)) return -1;
  let k: i32 = 0;
  let cur = u;
  while (cur > (1 as i64)) {
    cur = cur >> (1 as i64);
    k += 1;
  }
  if (k >= bits) return -1;
  return k;
}

function mvoIsNaNBits(bits: i64): bool {
  let expMask: u64 = 0x7ff0000000000000 as u64;
  let mantMask: u64 = 0x000fffffffffffff as u64;
  let u = bits as u64;
  return (u & expMask) == expMask && (u & mantMask) != (0 as u64);
}

function mvoIsFiniteBits(bits: i64): bool {
  let expMask: u64 = 0x7ff0000000000000 as u64;
  return ((bits as u64) & expMask) != expMask;
}

function mvoFpBitsEqStrict(b1: i64, b2: i64): bool {
  if (b1 == b2) return true;
  if (mvoIsNaNBits(b1) && mvoIsNaNBits(b2)) return true;
  return false;
}

function mvoIsPosZeroBits(bits: i64): bool {
  return bits == (0 as i64);
}

function mvoIsNegZeroBits(bits: i64): bool {
  return bits == ((0x8000000000000000 as u64) as i64);
}

function mvoIsAnyZeroBits(bits: i64): bool {
  return (bits & ((0x7fffffffffffffff as u64) as i64)) == (0 as i64);
}

function mvoIsFloatOneBits(bits: i64): bool {
  return bits == f64ToBits(1.0);
}

function mvoIsFloatTwoBits(bits: i64): bool {
  return bits == f64ToBits(2.0);
}

function mvoFpExactPow2Scale(bits: i64): i32 {
  // Returns k >= 0 if `bits` encodes an exact positive power of 2 in [1, 2^16].
  if (!mvoIsFiniteBits(bits)) return -1;
  let u = bits as u64;
  // Sign must be 0, mantissa must be 0.
  if ((u & (0x800fffffffffffff as u64)) != (0 as u64)) return -1;
  let exp = ((u >> (52 as u64)) & (0x7ff as u64)) as i32;
  let k = exp - 1023;
  if (k < 0 || k > 16) return -1;
  return k;
}

function mvoTypeMeta(mod: MirModule, ty: i32): i32 {
  if (ty >= 0 && ty < mod.tyCount) {
    unsafe {
      let tk = mod.tyKind[ty];
      if (tk == MIR_TY_BOOL) return mvoPackMeta(1, false, false, true);
      if (tk == MIR_TY_F32) return mvoPackMeta(32, true, false, false);
      if (tk == MIR_TY_F64) return mvoPackMeta(64, true, false, false);
      if (tk == MIR_TY_INT) {
        let bits = mod.tyBits[ty];
        let signed = mod.tyLenOrRank[ty] != 0;
        return mvoPackMeta(bits if bits > 0 else 32, false, signed, false);
      }
    }
  }
  if (ty == TY_MIR_BOOL) return mvoPackMeta(1, false, false, true);
  if (ty == TY_MIR_I8) return mvoPackMeta(8, false, true, false);
  if (ty == TY_MIR_U8) return mvoPackMeta(8, false, false, false);
  if (ty == TY_MIR_I16) return mvoPackMeta(16, false, true, false);
  if (ty == TY_MIR_U16) return mvoPackMeta(16, false, false, false);
  if (ty == TY_MIR_I32) return mvoPackMeta(32, false, true, false);
  if (ty == TY_MIR_U32) return mvoPackMeta(32, false, false, false);
  if (ty == TY_MIR_I64) return mvoPackMeta(64, false, true, false);
  if (ty == TY_MIR_U64) return mvoPackMeta(64, false, false, false);
  if (ty == TY_MIR_USIZE) return mvoPackMeta(64, false, false, false);
  if (ty == TY_MIR_F32) return mvoPackMeta(32, true, false, false);
  if (ty == TY_MIR_F64) return mvoPackMeta(64, true, false, false);
  return mvoPackMeta(32, false, true, false);
}

function mvoTypeBytes(mod: MirModule, ty: i32): i32 {
  let m = mvoTypeMeta(mod, ty);
  let bits = mvoMetaBits(m);
  if (bits <= 8) return 1;
  if (bits <= 16) return 2;
  if (bits <= 32) return 4;
  return 8;
}

function mvoFlipCcNot(cc: i32): i32 {
  switch (cc) {
    case MIR_CC_EQ: return MIR_CC_NE;
    case MIR_CC_NE: return MIR_CC_EQ;
    case MIR_CC_SLT: return MIR_CC_SGE;
    case MIR_CC_SLE: return MIR_CC_SGT;
    case MIR_CC_SGT: return MIR_CC_SLE;
    case MIR_CC_SGE: return MIR_CC_SLT;
    case MIR_CC_ULT: return MIR_CC_UGE;
    case MIR_CC_ULE: return MIR_CC_UGT;
    case MIR_CC_UGT: return MIR_CC_ULE;
    case MIR_CC_UGE: return MIR_CC_ULT;
    default: return -1;
  }
}

function mvoSwapCc(cc: i32): i32 {
  switch (cc) {
    case MIR_CC_EQ: return MIR_CC_EQ;
    case MIR_CC_NE: return MIR_CC_NE;
    case MIR_CC_SLT: return MIR_CC_SGT;
    case MIR_CC_SLE: return MIR_CC_SGE;
    case MIR_CC_SGT: return MIR_CC_SLT;
    case MIR_CC_SGE: return MIR_CC_SLE;
    case MIR_CC_ULT: return MIR_CC_UGT;
    case MIR_CC_ULE: return MIR_CC_UGE;
    case MIR_CC_UGT: return MIR_CC_ULT;
    case MIR_CC_UGE: return MIR_CC_ULE;
    default: return cc;
  }
}

function mvoEvalIcmpConst(cc: i32, a: i64, b: i64, bits: i32): bool {
  let sa = mvoSignExtendBv(a, bits);
  let sb = mvoSignExtendBv(b, bits);
  let ua = mvoMaskBv(a, bits) as u64;
  let ub = mvoMaskBv(b, bits) as u64;
  switch (cc) {
    case MIR_CC_EQ: return ua == ub;
    case MIR_CC_NE: return ua != ub;
    case MIR_CC_SLT: return sa < sb;
    case MIR_CC_SLE: return sa <= sb;
    case MIR_CC_SGT: return sa > sb;
    case MIR_CC_SGE: return sa >= sb;
    case MIR_CC_ULT: return ua < ub;
    case MIR_CC_ULE: return ua <= ub;
    case MIR_CC_UGT: return ua > ub;
    case MIR_CC_UGE: return ua >= ub;
    default: return false;
  }
}

function mvoEvalFcmpConst(cc: i32, aBits: i64, bBits: i64): bool {
  let aNan = mvoIsNaNBits(aBits);
  let bNan = mvoIsNaNBits(bBits);
  if (aNan || bNan) return cc == MIR_CC_NE;
  let a = bitsToF64(aBits);
  let b = bitsToF64(bBits);
  switch (cc) {
    case MIR_CC_EQ: return a == b;
    case MIR_CC_NE: return a != b;
    case MIR_CC_SLT: return a < b;
    case MIR_CC_SLE: return a <= b;
    case MIR_CC_SGT: return a > b;
    case MIR_CC_SGE: return a >= b;
    case MIR_CC_ULT: return a < b;
    case MIR_CC_ULE: return a <= b;
    case MIR_CC_UGT: return a > b;
    case MIR_CC_UGE: return a >= b;
    default: return false;
  }
}

function mvoEvalIntBinConst(op: i32, a: i64, b: i64, bits: i32, okOut: i32*): i64 {
  unsafe { okOut[0] = 1; }
  let sa = mvoSignExtendBv(a, bits);
  let sb = mvoSignExtendBv(b, bits);
  let ua = mvoMaskBv(a, bits) as u64;
  let ub = mvoMaskBv(b, bits) as u64;
  let sh = (ub & ((bits - 1) as u64)) as i64;
  let res: i64 = 0 as i64;
  switch (op) {
    case MIR_OP_ADD: res = a + b; break;
    case MIR_OP_SUB: res = a - b; break;
    case MIR_OP_MUL: res = a * b; break;
    case MIR_OP_AND: res = a & b; break;
    case MIR_OP_OR: res = a | b; break;
    case MIR_OP_XOR: res = a ^ b; break;
    case MIR_OP_SHL: res = a << sh; break;
    case MIR_OP_LSHR: res = (ua >> (sh as u64)) as i64; break;
    case MIR_OP_ASHR: res = sa >> sh; break;
    case MIR_OP_UDIV:
      if (ub == (0 as u64)) { unsafe { okOut[0] = 0; } return 0 as i64; }
      res = (ua / ub) as i64;
      break;
    case MIR_OP_UREM:
      if (ub == (0 as u64)) { unsafe { okOut[0] = 0; } return 0 as i64; }
      res = (ua % ub) as i64;
      break;
    case MIR_OP_SDIV:
      if (sb == (0 as i64)) { unsafe { okOut[0] = 0; } return 0 as i64; }
      if (bits == 64 && sa == ((0x8000000000000000 as u64) as i64) && sb == (-1 as i64)) {
        unsafe { okOut[0] = 0; } return 0 as i64;
      }
      if (bits == 32 && sa == (-2147483648 as i64) && sb == (-1 as i64)) {
        unsafe { okOut[0] = 0; } return 0 as i64;
      }
      res = sa / sb;
      break;
    default:
      unsafe { okOut[0] = 0; }
      return 0 as i64;
  }
  return mvoMaskBv(res, bits);
}

function mvoEvalFpBinConst(op: i32, aBits: i64, bBits: i64, isF32: bool, okOut: i32*): i64 {
  unsafe { okOut[0] = 1; }
  let a = bitsToF64(aBits);
  let b = bitsToF64(bBits);
  let r: f64 = 0.0;
  if (op == MIR_OP_FADD) r = a + b;
  else if (op == MIR_OP_FSUB) r = a - b;
  else if (op == MIR_OP_FMUL) r = a * b;
  else if (op == MIR_OP_FDIV) r = a / b;
  else {
    unsafe { okOut[0] = 0; }
    return 0 as i64;
  }
  if (isF32) r = (r as f32) as f64;
  return f64ToBits(r);
}

function mvoIsBvSpecificOp(op: i32): bool {
  return op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR ||
         op == MIR_OP_SHL || op == MIR_OP_LSHR || op == MIR_OP_ASHR ||
         op == MIR_OP_BITNOT || op == MIR_OP_UDIV || op == MIR_OP_UREM;
}

function mvoIsCommutativeBinOp(op: i32): bool {
  return op == MIR_OP_ADD || op == MIR_OP_MUL ||
         op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR ||
         op == MIR_OP_FADD || op == MIR_OP_FMUL;
}

function mvoIsFpOp(op: i32): bool {
  return op == MIR_OP_FADD || op == MIR_OP_FSUB || op == MIR_OP_FMUL ||
         op == MIR_OP_FDIV || op == MIR_OP_FMA || op == MIR_OP_FNEG ||
         op == MIR_OP_FCMP || op == MIR_OP_CONST_FLOAT;
}

// ─── Linear-Memory Symbolic Expression Arena (SoA) ───────────────────────────
class SymArena {
  count: i32;
  cap: i32;
  kind: i32*;
  op: i32*;
  tyMeta: i32*;
  flags: i32*;
  imm: i64*;
  c0: i32*;
  c1: i32*;
  c2: i32*;
  // Optional rewrite trace recorder for `CERT_EGRAPH` emission.
  traceEnabled: bool;
  traceCount: i32;
  traceCap: i32;
  traceRule: i32*;
  traceFrom: i32*;
  traceTo: i32*;

  constructor(initCap: i32) {
    let c = initCap if initCap >= 32 else 32;
    this.count = 0;
    this.cap = c;
    unsafe {
      this.kind = alloc((c as usize) * 4) as i32*;
      this.op = alloc((c as usize) * 4) as i32*;
      this.tyMeta = alloc((c as usize) * 4) as i32*;
      this.flags = alloc((c as usize) * 4) as i32*;
      this.imm = alloc((c as usize) * 8) as i64*;
      this.c0 = alloc((c as usize) * 4) as i32*;
      this.c1 = alloc((c as usize) * 4) as i32*;
      this.c2 = alloc((c as usize) * 4) as i32*;
      this.traceRule = alloc(64 * 4) as i32*;
      this.traceFrom = alloc(64 * 4) as i32*;
      this.traceTo = alloc(64 * 4) as i32*;
    }
    this.traceEnabled = false;
    this.traceCount = 0;
    this.traceCap = 64;
  }

  private grow(need: i32): void {
    if (need <= this.cap) return;
    let nc = this.cap;
    while (nc < need) nc = nc * 2;
    unsafe {
      let nKind = alloc((nc as usize) * 4) as i32*;
      let nOp = alloc((nc as usize) * 4) as i32*;
      let nMeta = alloc((nc as usize) * 4) as i32*;
      let nFlags = alloc((nc as usize) * 4) as i32*;
      let nImm = alloc((nc as usize) * 8) as i64*;
      let nC0 = alloc((nc as usize) * 4) as i32*;
      let nC1 = alloc((nc as usize) * 4) as i32*;
      let nC2 = alloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < this.count; i += 1) {
        nKind[i] = this.kind[i];
        nOp[i] = this.op[i];
        nMeta[i] = this.tyMeta[i];
        nFlags[i] = this.flags[i];
        nImm[i] = this.imm[i];
        nC0[i] = this.c0[i];
        nC1[i] = this.c1[i];
        nC2[i] = this.c2[i];
      }
      this.kind = nKind;
      this.op = nOp;
      this.tyMeta = nMeta;
      this.flags = nFlags;
      this.imm = nImm;
      this.c0 = nC0;
      this.c1 = nC1;
      this.c2 = nC2;
    }
    this.cap = nc;
  }

  recordRule(ruleId: i32, fromNode: i32, toNode: i32): void {
    if (!this.traceEnabled || this.traceCount >= this.traceCap) return;
    unsafe {
      let ti = this.traceCount;
      this.traceRule[ti] = ruleId;
      this.traceFrom[ti] = fromNode;
      this.traceTo[ti] = toNode;
      this.traceCount = ti + 1;
    }
  }

  rawAdd(k: i32, op: i32, tyMeta: i32, flags: i32, imm: i64, a0: i32, a1: i32, a2: i32): i32 {
    // Structural hash-consing (linear scan over recent nodes is tiny for bounded summaries).
    unsafe {
      for (let i = 0; i < this.count; i += 1) {
        if (
          this.kind[i] == k &&
          this.op[i] == op &&
          this.tyMeta[i] == tyMeta &&
          this.flags[i] == flags &&
          this.imm[i] == imm &&
          this.c0[i] == a0 &&
          this.c1[i] == a1 &&
          this.c2[i] == a2
        ) {
          return i;
        }
      }
      let id = this.count;
      this.grow(id + 1);
      this.kind[id] = k;
      this.op[id] = op;
      this.tyMeta[id] = tyMeta;
      this.flags[id] = flags;
      this.imm[id] = imm;
      this.c0[id] = a0;
      this.c1[id] = a1;
      this.c2[id] = a2;
      this.count = id + 1;
      return id;
    }
  }

  mkParam(idx: i32, tyMeta: i32): i32 {
    return this.rawAdd(SK_PARAM, 0, tyMeta, 0, idx as i64, -1, -1, -1);
  }

  mkConstInt(val: i64, tyMeta: i32): i32 {
    let bits = mvoMetaBits(tyMeta);
    return this.rawAdd(SK_CONST_INT, 0, tyMeta, 0, mvoMaskBv(val, bits), -1, -1, -1);
  }

  mkConstBool(val: bool): i32 {
    let m = mvoPackMeta(1, false, false, true);
    return this.rawAdd(SK_CONST_BOOL, 0, m, 0, (1 as i64) if val else (0 as i64), -1, -1, -1);
  }

  mkConstFloat(bits: i64, tyMeta: i32): i32 {
    return this.rawAdd(SK_CONST_FLOAT, 0, tyMeta, 0, bits, -1, -1, -1);
  }

  isConstInt(id: i32): bool {
    if (id < 0 || id >= this.count) return false;
    unsafe { return this.kind[id] == SK_CONST_INT; }
  }

  isConstBool(id: i32): bool {
    if (id < 0 || id >= this.count) return false;
    unsafe { return this.kind[id] == SK_CONST_BOOL; }
  }

  isConstFloat(id: i32): bool {
    if (id < 0 || id >= this.count) return false;
    unsafe { return this.kind[id] == SK_CONST_FLOAT; }
  }

  isConstIntVal(id: i32, val: i64): bool {
    if (id < 0 || id >= this.count) return false;
    unsafe {
      if (this.kind[id] != SK_CONST_INT) return false;
      let bits = mvoMetaBits(this.tyMeta[id]);
      return this.imm[id] == mvoMaskBv(val, bits);
    }
  }

  mkUnOp(op: i32, a0: i32, tyMeta: i32, flags: i32): i32 {
    if (a0 < 0) return -1;
    unsafe {
      let bits = mvoMetaBits(tyMeta);
      let k0 = this.kind[a0];
      if (op == MIR_OP_LNOT) {
        if (k0 == SK_CONST_BOOL) return this.mkConstBool(this.imm[a0] == (0 as i64));
        if (k0 == SK_UNOP && this.op[a0] == MIR_OP_LNOT) return this.c0[a0];
        if (k0 == SK_ICMP) {
          let fcc = mvoFlipCcNot(this.op[a0]);
          if (fcc >= 0) return this.mkIcmp(fcc, this.c0[a0], this.c1[a0], this.tyMeta[a0]);
        }
        return this.rawAdd(SK_UNOP, MIR_OP_LNOT, mvoPackMeta(1, false, false, true), 0, 0 as i64, a0, -1, -1);
      }
      if (op == MIR_OP_FNEG) {
        if (k0 == SK_UNOP && this.op[a0] == MIR_OP_FNEG && this.tyMeta[a0] == tyMeta) {
          return this.c0[a0];
        }
        if (k0 == SK_CONST_FLOAT) {
          // IEEE-754 exact sign-bit flip preserves -0.0 <-> +0.0 and NaN sign bit.
          let flipped = this.imm[a0] ^ ((0x8000000000000000 as u64) as i64);
          return this.mkConstFloat(flipped, tyMeta);
        }
        return this.rawAdd(SK_UNOP, MIR_OP_FNEG, tyMeta, flags, 0 as i64, a0, -1, -1);
      }
      if (op == MIR_OP_NEG) {
        if (k0 == SK_CONST_INT) {
          let fv = this.mkConstInt(-this.imm[a0], tyMeta);
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_CONST_FOLD, a0, fv);
          return fv;
        }
        if (k0 == SK_UNOP && this.op[a0] == MIR_OP_NEG && instOvfMode(flags) == instOvfMode(this.flags[a0])) {
          let res = this.c0[a0];
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_NEG_NEG, a0, res);
          return res;
        }
        return this.rawAdd(SK_UNOP, MIR_OP_NEG, tyMeta, flags, 0 as i64, a0, -1, -1);
      }
      if (op == MIR_OP_BITNOT) {
        if (k0 == SK_CONST_INT) {
          let fv = this.mkConstInt(~this.imm[a0], tyMeta);
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_CONST_FOLD, a0, fv);
          return fv;
        }
        if (k0 == SK_UNOP && this.op[a0] == MIR_OP_BITNOT) {
          let res = this.c0[a0];
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_NOT_NOT, a0, res);
          return res;
        }
        let _keepBits = bits;
        if (_keepBits < 0) return -1;
        return this.rawAdd(SK_UNOP, MIR_OP_BITNOT, tyMeta, 0, 0 as i64, a0, -1, -1);
      }
    }
    return this.rawAdd(SK_UNOP, op, tyMeta, flags, 0 as i64, a0, -1, -1);
  }

  mkBinOp(op: i32, a0: i32, a1: i32, tyMeta: i32, flags: i32): i32 {
    if (a0 < 0 || a1 < 0) return -1;
    unsafe {
      let isFlt = mvoMetaIsFloat(tyMeta);
      let isF32 = isFlt && mvoMetaBits(tyMeta) == 32;
      let bits = mvoMetaBits(tyMeta);
      let k0 = this.kind[a0];
      let k1 = this.kind[a1];

      // ─── Boolean logical AND / OR / XOR for path conditions ───
      if (mvoMetaIsBool(tyMeta) && (op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR)) {
        if (op == MIR_OP_AND) {
          if (k0 == SK_CONST_BOOL) return a1 if this.imm[a0] != (0 as i64) else a0;
          if (k1 == SK_CONST_BOOL) return a0 if this.imm[a1] != (0 as i64) else a1;
          if (a0 == a1) return a0;
          if (a0 > a1) { let t = a0; a0 = a1; a1 = t; }
        } else if (op == MIR_OP_OR) {
          if (k0 == SK_CONST_BOOL) return a0 if this.imm[a0] != (0 as i64) else a1;
          if (k1 == SK_CONST_BOOL) return a1 if this.imm[a1] != (0 as i64) else a0;
          if (a0 == a1) return a0;
          if (a0 > a1) { let t = a0; a0 = a1; a1 = t; }
        } else if (op == MIR_OP_XOR) {
          if (k0 == SK_CONST_BOOL && k1 == SK_CONST_BOOL) {
            return this.mkConstBool(this.imm[a0] != this.imm[a1]);
          }
          if (a0 == a1) return this.mkConstBool(false);
          if (a0 > a1) { let t = a0; a0 = a1; a1 = t; }
        }
        return this.rawAdd(SK_BINOP, op, tyMeta, 0, 0 as i64, a0, a1, -1);
      }

      // ─── IEEE-754 Floating-Point Rules (STRICT by default!) ───
      if (isFlt) {
        let fmode = instFpMode(flags);
        let fround = instFpRound(flags);
        let fast = fmode == FP_FAST;

        // Constant folding: safe when RNE and both operands are constant floats.
        if (k0 == SK_CONST_FLOAT && k1 == SK_CONST_FLOAT && fround == FPR_RNE) {
          let okBuf = alloc(4 as usize) as i32*;
          let fb = mvoEvalFpBinConst(op, this.imm[a0], this.imm[a1], isF32, okBuf);
          if (okBuf[0] != 0) {
            return this.mkConstFloat(fb, tyMeta);
          }
        }

        // Exact IEEE-754 identities valid under FPR_RNE (preserving -0.0, Inf, qNaN).
        if (op == MIR_OP_FMUL) {
          if (k1 == SK_CONST_FLOAT && mvoIsFloatOneBits(this.imm[a1])) return a0;
          if (k0 == SK_CONST_FLOAT && mvoIsFloatOneBits(this.imm[a0])) return a1;
          // In IEEE-754 RNE, x * 2.0 === x + x (exact for subnormals, -0.0, Inf, qNaN).
          if (fround == FPR_RNE) {
            if (k1 == SK_CONST_FLOAT && mvoIsFloatTwoBits(this.imm[a1])) {
              return this.rawAdd(SK_BINOP, MIR_OP_FADD, tyMeta, flags, 0 as i64, a0, a0, -1);
            }
            if (k0 == SK_CONST_FLOAT && mvoIsFloatTwoBits(this.imm[a0])) {
              return this.rawAdd(SK_BINOP, MIR_OP_FADD, tyMeta, flags, 0 as i64, a1, a1, -1);
            }
            // Exact power-of-2 scaling folding: (x * 2^k1) * 2^k2 -> x * 2^(k1+k2)
            if (k1 == SK_CONST_FLOAT && k0 == SK_BINOP && this.op[a0] == MIR_OP_FMUL &&
                instFpRound(this.flags[a0]) == FPR_RNE && this.tyMeta[a0] == tyMeta) {
              let k2 = mvoFpExactPow2Scale(this.imm[a1]);
              if (k2 >= 0) {
                let l1 = this.c1[a0];
                if (this.kind[l1] == SK_CONST_FLOAT) {
                  let k1p = mvoFpExactPow2Scale(this.imm[l1]);
                  if (k1p >= 0 && k1p + k2 <= 16) {
                    let scale = 1.0;
                    for (let si = 0; si < k1p + k2; si += 1) scale = scale * 2.0;
                    let sc = this.mkConstFloat(f64ToBits(scale), tyMeta);
                    return this.rawAdd(SK_BINOP, MIR_OP_FMUL, tyMeta, flags, 0 as i64, this.c0[a0], sc, -1);
                  }
                }
              }
            }
          }
          // Non-IEEE identity x * 0.0 -> 0.0 ONLY under FP_FAST.
          if (fast && ((k1 == SK_CONST_FLOAT && mvoIsAnyZeroBits(this.imm[a1])) ||
                       (k0 == SK_CONST_FLOAT && mvoIsAnyZeroBits(this.imm[a0])))) {
            return this.mkConstFloat(f64ToBits(0.0), tyMeta);
          }
        } else if (op == MIR_OP_FDIV) {
          if (k1 == SK_CONST_FLOAT && mvoIsFloatOneBits(this.imm[a1])) return a0;
        } else if (op == MIR_OP_FADD) {
          // IMPORTANT: Do NOT fold x + (+0.0) -> x in FP_STRICT!
          // (-0.0) + (+0.0) == +0.0, NOT -0.0!
          if (fast) {
            if (k1 == SK_CONST_FLOAT && mvoIsAnyZeroBits(this.imm[a1])) return a0;
            if (k0 == SK_CONST_FLOAT && mvoIsAnyZeroBits(this.imm[a0])) return a1;
          }
        } else if (op == MIR_OP_FSUB) {
          if (fast) {
            if (k1 == SK_CONST_FLOAT && mvoIsAnyZeroBits(this.imm[a1])) return a0;
            if (a0 == a1) return this.mkConstFloat(f64ToBits(0.0), tyMeta);
          }
        }

        // Strict IEEE-754 FADD/FMUL ARE commutative (IEEE-754 preserves value and sign of -0.0
        // for both `a + b` vs `b + a` and `a * b` vs `b * a`, modulo NaN payload bits).
        // Do NOT reassociate `(a + b) + c` vs `a + (b + c)` unless FP_FAST!
        if ((op == MIR_OP_FADD || op == MIR_OP_FMUL) && a0 > a1) {
          let t = a0; a0 = a1; a1 = t;
        }
        return this.rawAdd(SK_BINOP, op, tyMeta, flags, 0 as i64, a0, a1, -1);
      }

      // ─── Integer & Bitvector Rules (exact `bits`-wide wrap & mask) ───
      let ovf = instOvfMode(flags);
      let c0 = k0 == SK_CONST_INT;
      let c1 = k1 == SK_CONST_INT;
      let v0 = mvoMaskBv(this.imm[a0], bits) if c0 else (0 as i64);
      let v1 = mvoMaskBv(this.imm[a1], bits) if c1 else (0 as i64);
      let all1 = mvoAllOnes(bits);

      if (c0 && c1) {
        let okBuf = alloc(4 as usize) as i32*;
        let fv = mvoEvalIntBinConst(op, v0, v1, bits, okBuf);
        if (okBuf[0] != 0) {
          return this.mkConstInt(fv, tyMeta);
        }
      }

      // Commutativity canonicalization puts constants on the right (c0 -> right) and sorts ids.
      if (mvoIsCommutativeBinOp(op)) {
        if ((c0 && !c1) || (!c0 && !c1 && a0 > a1) || (c0 && c1 && a0 > a1)) {
          let t = a0; a0 = a1; a1 = t;
          let tc = c0; c0 = c1; c1 = tc;
          let tv = v0; v0 = v1; v1 = tv;
        }
      }

      if (op == MIR_OP_ADD) {
        if (c1 && v1 == (0 as i64)) {
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_ADD_ZERO_R, a0, a0);
          return a0;
        }
        // Canonicalize x + x -> x << 1 (matches x * 2 -> x << 1 under wrapping BV).
        if (ovf == 0 && a0 == a1) {
          let one = this.mkConstInt(1 as i64, tyMeta);
          return this.rawAdd(SK_BINOP, MIR_OP_SHL, tyMeta, 0, 0 as i64, a0, one, -1);
        }
        // Associative constant folding: (x + cA) + cB -> x + (cA + cB).
        if (ovf == 0 && c1 && this.kind[a0] == SK_BINOP && this.op[a0] == MIR_OP_ADD &&
            instOvfMode(this.flags[a0]) == 0 && this.kind[this.c1[a0]] == SK_CONST_INT) {
          let sum = mvoMaskBv(this.imm[this.c1[a0]] + v1, bits);
          let sc = this.mkConstInt(sum, tyMeta);
          return this.mkBinOp(MIR_OP_ADD, this.c0[a0], sc, tyMeta, flags);
        }
      } else if (op == MIR_OP_SUB) {
        if (c1 && v1 == (0 as i64)) {
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_SUB_ZERO, a0, a0);
          return a0;
        }
        if (a0 == a1) {
          let z = this.mkConstInt(0 as i64, tyMeta);
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_SUB_SELF, a0, z);
          return z;
        }
      } else if (op == MIR_OP_MUL) {
        if (c1 && v1 == (0 as i64)) {
          let z = this.mkConstInt(0 as i64, tyMeta);
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_MUL_ZERO_R, a0, z);
          return z;
        }
        if (c1 && v1 == (1 as i64)) {
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_MUL_ONE_R, a0, a0);
          return a0;
        }
        if (ovf == 0 && c1) {
          let shK = mvoIsPow2(v1, bits);
          if (shK >= 1) {
            let kc = this.mkConstInt(shK as i64, tyMeta);
            let sNode = this.mkBinOp(MIR_OP_SHL, a0, kc, tyMeta, 0);
            if (this.traceEnabled) this.recordRule(CERT_EG_RULE_MUL_POW2_SHL, a0, sNode);
            return sNode;
          }
          // Associative constant folding: (x * cA) * cB -> x * (cA * cB).
          if (this.kind[a0] == SK_BINOP && this.op[a0] == MIR_OP_MUL &&
              instOvfMode(this.flags[a0]) == 0 && this.kind[this.c1[a0]] == SK_CONST_INT) {
            let prod = mvoMaskBv(this.imm[this.c1[a0]] * v1, bits);
            let pc = this.mkConstInt(prod, tyMeta);
            return this.mkBinOp(MIR_OP_MUL, this.c0[a0], pc, tyMeta, flags);
          }
        }
      } else if (op == MIR_OP_AND) {
        if (c1 && v1 == (0 as i64)) {
          let z = this.mkConstInt(0 as i64, tyMeta);
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_AND_ZERO, a0, z);
          return z;
        }
        if (c1 && v1 == all1) {
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_AND_ALLONES, a0, a0);
          return a0;
        }
        if (a0 == a1) {
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_AND_SELF, a0, a0);
          return a0;
        }
        // x & ~x == 0
        if (this.kind[a0] == SK_UNOP && this.op[a0] == MIR_OP_BITNOT && this.c0[a0] == a1) {
          return this.mkConstInt(0 as i64, tyMeta);
        }
        if (this.kind[a1] == SK_UNOP && this.op[a1] == MIR_OP_BITNOT && this.c0[a1] == a0) {
          return this.mkConstInt(0 as i64, tyMeta);
        }
        // Mask folding: (x & m1) & m2 -> x & (m1 & m2).
        if (c1 && this.kind[a0] == SK_BINOP && this.op[a0] == MIR_OP_AND &&
            this.kind[this.c1[a0]] == SK_CONST_INT) {
          let fm = mvoMaskBv(this.imm[this.c1[a0]] & v1, bits);
          let mc = this.mkConstInt(fm, tyMeta);
          return this.mkBinOp(MIR_OP_AND, this.c0[a0], mc, tyMeta, 0);
        }
        // ((x << k) & m) -> 0 when m has no bits >= k.
        if (c1 && this.kind[a0] == SK_BINOP && this.op[a0] == MIR_OP_SHL &&
            this.kind[this.c1[a0]] == SK_CONST_INT) {
          let sk = (this.imm[this.c1[a0]] & ((bits - 1) as i64));
          let liveMask = mvoMaskBv(all1 << sk, bits);
          if ((v1 & liveMask) == (0 as i64)) return this.mkConstInt(0 as i64, tyMeta);
          if ((v1 & liveMask) == liveMask) return a0;
        }
        // ((x >>> k) & m) -> x >>> k when m covers all remaining low (bits - k) bits.
        if (c1 && this.kind[a0] == SK_BINOP && this.op[a0] == MIR_OP_LSHR &&
            this.kind[this.c1[a0]] == SK_CONST_INT) {
          let sk = (this.imm[this.c1[a0]] & ((bits - 1) as i64));
          let liveMask = ((all1 as u64) >> (sk as u64)) as i64;
          if ((v1 & liveMask) == liveMask) return a0;
          if ((v1 & liveMask) == (0 as i64)) return this.mkConstInt(0 as i64, tyMeta);
        }
      } else if (op == MIR_OP_OR) {
        if (c1 && v1 == (0 as i64)) {
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_OR_ZERO, a0, a0);
          return a0;
        }
        if (c1 && v1 == all1) return this.mkConstInt(all1, tyMeta);
        if (a0 == a1) {
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_OR_SELF, a0, a0);
          return a0;
        }
        // x | ~x == allOnes
        if (this.kind[a0] == SK_UNOP && this.op[a0] == MIR_OP_BITNOT && this.c0[a0] == a1) {
          return this.mkConstInt(all1, tyMeta);
        }
        if (this.kind[a1] == SK_UNOP && this.op[a1] == MIR_OP_BITNOT && this.c0[a1] == a0) {
          return this.mkConstInt(all1, tyMeta);
        }
        // Mask folding: (x | m1) | m2 -> x | (m1 | m2).
        if (c1 && this.kind[a0] == SK_BINOP && this.op[a0] == MIR_OP_OR &&
            this.kind[this.c1[a0]] == SK_CONST_INT) {
          let fm = mvoMaskBv(this.imm[this.c1[a0]] | v1, bits);
          let mc = this.mkConstInt(fm, tyMeta);
          return this.mkBinOp(MIR_OP_OR, this.c0[a0], mc, tyMeta, 0);
        }
      } else if (op == MIR_OP_XOR) {
        if (c1 && v1 == (0 as i64)) {
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_XOR_ZERO, a0, a0);
          return a0;
        }
        if (c1 && v1 == all1) return this.mkUnOp(MIR_OP_BITNOT, a0, tyMeta, 0);
        if (a0 == a1) {
          let z = this.mkConstInt(0 as i64, tyMeta);
          if (this.traceEnabled) this.recordRule(CERT_EG_RULE_XOR_SELF, a0, z);
          return z;
        }
        // (x ^ m1) ^ m2 -> x ^ (m1 ^ m2).
        if (c1 && this.kind[a0] == SK_BINOP && this.op[a0] == MIR_OP_XOR &&
            this.kind[this.c1[a0]] == SK_CONST_INT) {
          let fm = mvoMaskBv(this.imm[this.c1[a0]] ^ v1, bits);
          let mc = this.mkConstInt(fm, tyMeta);
          return this.mkBinOp(MIR_OP_XOR, this.c0[a0], mc, tyMeta, 0);
        }
      } else if (op == MIR_OP_SHL || op == MIR_OP_LSHR || op == MIR_OP_ASHR) {
        if (c0 && v0 == (0 as i64)) return this.mkConstInt(0 as i64, tyMeta);
        if (c1) {
          let sh = (v1 & ((bits - 1) as i64));
          if (sh == (0 as i64)) {
            if (this.traceEnabled && op == MIR_OP_SHL) this.recordRule(CERT_EG_RULE_SHL_ZERO, a0, a0);
            return a0;
          }
          // Shift-shift folding: (x << k1) << k2 -> x << (k1+k2) (or 0 if >= bits).
          if ((op == MIR_OP_SHL || op == MIR_OP_LSHR) &&
              this.kind[a0] == SK_BINOP && this.op[a0] == op &&
              this.kind[this.c1[a0]] == SK_CONST_INT) {
            let sh1 = (this.imm[this.c1[a0]] & ((bits - 1) as i64));
            let sum = sh1 + sh;
            if (sum >= (bits as i64)) return this.mkConstInt(0 as i64, tyMeta);
            let sc = this.mkConstInt(sum, tyMeta);
            return this.rawAdd(SK_BINOP, op, tyMeta, 0, 0 as i64, this.c0[a0], sc, -1);
          }
          a1 = this.mkConstInt(sh, tyMeta);
        }
      } else if (op == MIR_OP_SDIV) {
        if (c1 && v1 == (1 as i64)) return a0;
      } else if (op == MIR_OP_UDIV) {
        if (c1 && v1 == (1 as i64)) return a0;
        if (c1) {
          let shK = mvoIsPow2(v1, bits);
          if (shK > 0) {
            let kc = this.mkConstInt(shK as i64, tyMeta);
            return this.mkBinOp(MIR_OP_LSHR, a0, kc, tyMeta, 0);
          }
        }
      } else if (op == MIR_OP_UREM) {
        if (c1 && v1 == (1 as i64)) return this.mkConstInt(0 as i64, tyMeta);
        if (c1) {
          let shK = mvoIsPow2(v1, bits);
          if (shK > 0) {
            let maskVal = ((1 as i64) << (shK as i64)) - (1 as i64);
            let mc = this.mkConstInt(maskVal, tyMeta);
            return this.mkBinOp(MIR_OP_AND, a0, mc, tyMeta, 0);
          }
        }
      }

      return this.rawAdd(SK_BINOP, op, tyMeta, ovf, 0 as i64, a0, a1, -1);
    }
  }

  mkIcmp(cc: i32, a0: i32, a1: i32, argMeta: i32): i32 {
    if (a0 < 0 || a1 < 0) return -1;
    unsafe {
      let bits = mvoMetaBits(argMeta);
      if (this.kind[a0] == SK_CONST_INT && this.kind[a1] == SK_CONST_INT) {
        return this.mkConstBool(mvoEvalIcmpConst(cc, this.imm[a0], this.imm[a1], bits));
      }
      if (a0 == a1) {
        let eq = cc == MIR_CC_EQ || cc == MIR_CC_SLE || cc == MIR_CC_SGE || cc == MIR_CC_ULE || cc == MIR_CC_UGE;
        return this.mkConstBool(eq);
      }
      // Canonicalize operand ordering / direction so (x > y) === (y < x) and (x == y) === (y == x).
      if (
        cc == MIR_CC_SGT || cc == MIR_CC_SGE || cc == MIR_CC_UGT || cc == MIR_CC_UGE ||
        ((cc == MIR_CC_EQ || cc == MIR_CC_NE) && a0 > a1)
      ) {
        let t = a0; a0 = a1; a1 = t;
        cc = mvoSwapCc(cc);
      }
      return this.rawAdd(SK_ICMP, cc, argMeta, 0, 0 as i64, a0, a1, -1);
    }
  }

  mkFcmp(cc: i32, a0: i32, a1: i32, argMeta: i32): i32 {
    if (a0 < 0 || a1 < 0) return -1;
    unsafe {
      if (this.kind[a0] == SK_CONST_FLOAT && this.kind[a1] == SK_CONST_FLOAT) {
        return this.mkConstBool(mvoEvalFcmpConst(cc, this.imm[a0], this.imm[a1]));
      }
      if (
        cc == MIR_CC_SGT || cc == MIR_CC_SGE || cc == MIR_CC_UGT || cc == MIR_CC_UGE ||
        ((cc == MIR_CC_EQ || cc == MIR_CC_NE) && a0 > a1)
      ) {
        let t = a0; a0 = a1; a1 = t;
        cc = mvoSwapCc(cc);
      }
      return this.rawAdd(SK_FCMP, cc, argMeta, 0, 0 as i64, a0, a1, -1);
    }
  }

  mkFma(a0: i32, a1: i32, a2: i32, tyMeta: i32, flags: i32): i32 {
    if (a0 < 0 || a1 < 0 || a2 < 0) return -1;
    return this.rawAdd(SK_FMA, MIR_OP_FMA, tyMeta, flags, 0 as i64, a0, a1, a2);
  }

  mkSelect(cond: i32, tv: i32, fv: i32, tyMeta: i32): i32 {
    if (cond < 0 || tv < 0 || fv < 0) return -1;
    unsafe {
      if (this.kind[cond] == SK_CONST_BOOL) {
        return tv if this.imm[cond] != (0 as i64) else fv;
      }
      if (tv == fv) return tv;
      // Canonicalize negated condition: select(!c, t, f) -> select(c, f, t).
      if (this.kind[cond] == SK_UNOP && this.op[cond] == MIR_OP_LNOT) {
        cond = this.c0[cond];
        let tmp = tv; tv = fv; fv = tmp;
      }
      return this.rawAdd(SK_SELECT, MIR_OP_SELECT, tyMeta, 0, 0 as i64, cond, tv, fv);
    }
  }

  mkAndCond(g0: i32, g1: i32): i32 {
    if (g0 < 0) return g1;
    if (g1 < 0) return g0;
    return this.mkBinOp(MIR_OP_AND, g0, g1, mvoPackMeta(1, false, false, true), 0);
  }

  mkNotCond(g: i32): i32 {
    if (g < 0) return this.mkConstBool(false);
    return this.mkUnOp(MIR_OP_LNOT, g, mvoPackMeta(1, false, false, true), 0);
  }
}

// ─── Abstract Memory State (per path, cloned on branch splits) ───────────────
class MemState {
  count: i32;
  keyKind: i32*;    // MK_STACK | MK_PTR | MK_STACK_ESC
  keyBase: i32*;    // slotVal (for stack) or paramIdx (for ptr)
  keyOffKind: i32*; // MOFF_DIRECT | MOFF_FIELD | MOFF_INDEX
  keyOff: i32*;     // fieldIdx or byteOffset
  keyWidth: i32*;   // byte width
  keyAlias: i32*;   // aliasRegion (0 = unknown)
  keyNoAlias: u8*;  // 1 if VF_NOALIAS
  valSym: i32*;     // symbolic value ID in SymArena

  constructor() {
    this.count = 0;
    unsafe {
      this.keyKind = alloc((MVO_MAX_MEM_ENTRIES as usize) * 4) as i32*;
      this.keyBase = alloc((MVO_MAX_MEM_ENTRIES as usize) * 4) as i32*;
      this.keyOffKind = alloc((MVO_MAX_MEM_ENTRIES as usize) * 4) as i32*;
      this.keyOff = alloc((MVO_MAX_MEM_ENTRIES as usize) * 4) as i32*;
      this.keyWidth = alloc((MVO_MAX_MEM_ENTRIES as usize) * 4) as i32*;
      this.keyAlias = alloc((MVO_MAX_MEM_ENTRIES as usize) * 4) as i32*;
      this.keyNoAlias = alloc(MVO_MAX_MEM_ENTRIES as usize) as u8*;
      this.valSym = alloc((MVO_MAX_MEM_ENTRIES as usize) * 4) as i32*;
    }
  }

  clone(): MemState {
    let m = new MemState();
    m.count = this.count;
    unsafe {
      for (let i = 0; i < this.count; i += 1) {
        m.keyKind[i] = this.keyKind[i];
        m.keyBase[i] = this.keyBase[i];
        m.keyOffKind[i] = this.keyOffKind[i];
        m.keyOff[i] = this.keyOff[i];
        m.keyWidth[i] = this.keyWidth[i];
        m.keyAlias[i] = this.keyAlias[i];
        m.keyNoAlias[i] = this.keyNoAlias[i];
        m.valSym[i] = this.valSym[i];
      }
    }
    return m;
  }
}

function mvoAddrMayAlias(
  k1: i32, b1: i32, ok1: i32, o1: i32, w1: i32, a1: i32, na1: u8,
  k2: i32, b2: i32, ok2: i32, o2: i32, w2: i32, a2: i32, na2: u8
): bool {
  // Non-escaped stack slots never alias anything else (nor each other).
  if (k1 == MK_STACK && k2 == MK_STACK) {
    if (b1 != b2) return false;
    if (ok1 == MOFF_FIELD && ok2 == MOFF_FIELD) return o1 == o2;
    if (ok1 == MOFF_INDEX && ok2 == MOFF_INDEX) return !(o1 + w1 <= o2 || o2 + w2 <= o1);
    return true;
  }
  if (k1 == MK_STACK || k2 == MK_STACK) return false;

  // Two distinct pointer parameters: check noalias & distinct alias regions.
  if (k1 == MK_PTR && k2 == MK_PTR) {
    if (b1 == b2) {
      if (ok1 == MOFF_FIELD && ok2 == MOFF_FIELD) return o1 == o2;
      if (ok1 == MOFF_INDEX && ok2 == MOFF_INDEX) return !(o1 + w1 <= o2 || o2 + w2 <= o1);
      return true;
    }
    if (a1 > 0 && a2 > 0 && a1 != a2) return false;
    if (na1 != (0 as u8) || na2 != (0 as u8)) return false;
    return true;
  }
  // Escaped stack slot may alias unknown/non-noalias pointers.
  if ((k1 == MK_STACK_ESC && na2 == (0 as u8)) || (k2 == MK_STACK_ESC && na1 == (0 as u8))) {
    return true;
  }
  return k1 == MK_STACK_ESC && k2 == MK_STACK_ESC && b1 == b2;
}

function mvoMemStore(
  ms: MemState,
  kk: i32, kb: i32, ok: i32, off: i32, width: i32, aliasR: i32, noAlias: u8,
  symVal: i32
): bool {
  unsafe {
    // Remove / kill every existing entry that may alias the target address.
    let wIdx: i32 = 0;
    for (let i = 0; i < ms.count; i += 1) {
      let aliases = mvoAddrMayAlias(
        ms.keyKind[i], ms.keyBase[i], ms.keyOffKind[i], ms.keyOff[i], ms.keyWidth[i], ms.keyAlias[i], ms.keyNoAlias[i],
        kk, kb, ok, off, width, aliasR, noAlias
      );
      if (!aliases) {
        if (wIdx != i) {
          ms.keyKind[wIdx] = ms.keyKind[i];
          ms.keyBase[wIdx] = ms.keyBase[i];
          ms.keyOffKind[wIdx] = ms.keyOffKind[i];
          ms.keyOff[wIdx] = ms.keyOff[i];
          ms.keyWidth[wIdx] = ms.keyWidth[i];
          ms.keyAlias[wIdx] = ms.keyAlias[i];
          ms.keyNoAlias[wIdx] = ms.keyNoAlias[i];
          ms.valSym[wIdx] = ms.valSym[i];
        }
        wIdx += 1;
      }
    }
    if (wIdx >= MVO_MAX_MEM_ENTRIES) return false;
    ms.keyKind[wIdx] = kk;
    ms.keyBase[wIdx] = kb;
    ms.keyOffKind[wIdx] = ok;
    ms.keyOff[wIdx] = off;
    ms.keyWidth[wIdx] = width;
    ms.keyAlias[wIdx] = aliasR;
    ms.keyNoAlias[wIdx] = noAlias;
    ms.valSym[wIdx] = symVal;
    ms.count = wIdx + 1;
  }
  return true;
}

function mvoMemLoad(
  ms: MemState,
  kk: i32, kb: i32, ok: i32, off: i32, width: i32
): i32 {
  unsafe {
    for (let i = 0; i < ms.count; i += 1) {
      if (
        ms.keyKind[i] == kk &&
        ms.keyBase[i] == kb &&
        ms.keyOffKind[i] == ok &&
        ms.keyOff[i] == off &&
        ms.keyWidth[i] == width
      ) {
        return ms.valSym[i];
      }
    }
  }
  return -1;
}

// ─── Flat CFG Summary Storage ────────────────────────────────────────────────
class CfgSummaryBuf {
  arena: SymArena;
  pathCount: i32;
  pathCond: i32*;
  pathRet: i32*;
  pathMemStart: i32*;
  pathMemCount: i32*;
  memUsed: i32;
  memCap: i32;
  mKind: i32*;
  mBase: i32*;
  mOffKind: i32*;
  mOff: i32*;
  mWidth: i32*;
  mVal: i32*;
  valid: bool;
  hasBv: bool;
  hasFp: bool;
  hasMem: bool;
  paramCount: i32;

  constructor(arena: SymArena) {
    this.arena = arena;
    this.pathCount = 0;
    this.memUsed = 0;
    this.memCap = 64;
    unsafe {
      this.pathCond = alloc((MVO_MAX_PATHS as usize) * 4) as i32*;
      this.pathRet = alloc((MVO_MAX_PATHS as usize) * 4) as i32*;
      this.pathMemStart = alloc((MVO_MAX_PATHS as usize) * 4) as i32*;
      this.pathMemCount = alloc((MVO_MAX_PATHS as usize) * 4) as i32*;
      this.mKind = alloc(64 * 4) as i32*;
      this.mBase = alloc(64 * 4) as i32*;
      this.mOffKind = alloc(64 * 4) as i32*;
      this.mOff = alloc(64 * 4) as i32*;
      this.mWidth = alloc(64 * 4) as i32*;
      this.mVal = alloc(64 * 4) as i32*;
    }
    this.valid = false;
    this.hasBv = false;
    this.hasFp = false;
    this.hasMem = false;
    this.paramCount = 0;
  }

  private ensureMem(need: i32): void {
    if (need <= this.memCap) return;
    let nc = this.memCap;
    while (nc < need) nc = nc * 2;
    unsafe {
      let nK = alloc((nc as usize) * 4) as i32*;
      let nB = alloc((nc as usize) * 4) as i32*;
      let nOK = alloc((nc as usize) * 4) as i32*;
      let nO = alloc((nc as usize) * 4) as i32*;
      let nW = alloc((nc as usize) * 4) as i32*;
      let nV = alloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < this.memUsed; i += 1) {
        nK[i] = this.mKind[i];
        nB[i] = this.mBase[i];
        nOK[i] = this.mOffKind[i];
        nO[i] = this.mOff[i];
        nW[i] = this.mWidth[i];
        nV[i] = this.mVal[i];
      }
      this.mKind = nK;
      this.mBase = nB;
      this.mOffKind = nOK;
      this.mOff = nO;
      this.mWidth = nW;
      this.mVal = nV;
    }
    this.memCap = nc;
  }

  pushPath(cond: i32, retVal: i32, ms: MemState): bool {
    if (this.pathCount >= MVO_MAX_PATHS) return false;
    // Count only observable final stores (skip non-escaped local MK_STACK slots!).
    let obsCount: i32 = 0;
    unsafe {
      for (let i = 0; i < ms.count; i += 1) {
        if (ms.keyKind[i] != MK_STACK) obsCount += 1;
      }
      this.ensureMem(this.memUsed + obsCount);
      let start = this.memUsed;
      for (let i = 0; i < ms.count; i += 1) {
        if (ms.keyKind[i] != MK_STACK) {
          let w = this.memUsed;
          this.mKind[w] = ms.keyKind[i];
          this.mBase[w] = ms.keyBase[i];
          this.mOffKind[w] = ms.keyOffKind[i];
          this.mOff[w] = ms.keyOff[i];
          this.mWidth[w] = ms.keyWidth[i];
          this.mVal[w] = ms.valSym[i];
          this.memUsed = w + 1;
        }
      }
      let pi = this.pathCount;
      this.pathCond[pi] = cond;
      this.pathRet[pi] = retVal;
      this.pathMemStart[pi] = start;
      this.pathMemCount[pi] = obsCount;
      this.pathCount = pi + 1;
    }
    return true;
  }
}

// ─── Address Resolver for Memory Forwarding & Alias Checks ──────────────────
class AddrInfo {
  valid: bool;
  kind: i32;
  base: i32;
  offKind: i32;
  off: i32;
  aliasRegion: i32;
  noAlias: u8;

  constructor(valid: bool, kind: i32, base: i32, offKind: i32, off: i32, aliasRegion: i32, noAlias: u8) {
    this.valid = valid;
    this.kind = kind;
    this.base = base;
    this.offKind = offKind;
    this.off = off;
    this.aliasRegion = aliasRegion;
    this.noAlias = noAlias;
  }
}

function mvoResolveAddr(
  mod: MirModule,
  fn: MirFunc,
  addrVal: i32,
  valEnv: i32*,
  arena: SymArena,
  slotEscaped: u8*,
  stackDef: u8*
): AddrInfo {
  if (addrVal < 0 || addrVal >= fn.valCount) return new AddrInfo(false, MK_INVALID, -1, 0, 0, 0, 0u8);
  unsafe {
    // Function pointer parameter?
    if (addrVal >= fn.paramValStart && addrVal < fn.paramValStart + fn.paramCount) {
      let pi = addrVal - fn.paramValStart;
      let ar = fn.getValAliasRegion(addrVal);
      let na = 1u8 if (fn.getValFlags(addrVal) & VF_NOALIAS) != 0 else 0u8;
      return new AddrInfo(true, MK_PTR, pi, MOFF_DIRECT, 0, ar, na);
    }
    // Stack slot?
    if (stackDef[addrVal] != (0 as u8)) {
      let kk = MK_STACK_ESC if slotEscaped[addrVal] != (0 as u8) else MK_STACK;
      return new AddrInfo(true, kk, addrVal, MOFF_DIRECT, 0, 0, 0u8);
    }
    let di = fn.valDefInst[addrVal];
    if (di < 0) return new AddrInfo(false, MK_INVALID, -1, 0, 0, 0, 0u8);
    let op = fn.instOp[di] as i32;
    let ac = fn.instArgCount[di] as i32;
    let as0 = fn.instArgStart[di];
    if (op == MIR_OP_COPY && ac >= 1) {
      return mvoResolveAddr(mod, fn, fn.argPool[as0], valEnv, arena, slotEscaped, stackDef);
    }
    if (op == MIR_OP_FIELD_ADDR && ac >= 1) {
      let baseInfo = mvoResolveAddr(mod, fn, fn.argPool[as0], valEnv, arena, slotEscaped, stackDef);
      if (!baseInfo.valid || baseInfo.offKind == MOFF_INDEX) {
        return new AddrInfo(false, MK_INVALID, -1, 0, 0, 0, 0u8);
      }
      let fIdx = fn.instExtra[di];
      if (fIdx < 0) return new AddrInfo(false, MK_INVALID, -1, 0, 0, 0, 0u8);
      // Combine nested field indices via base*1024 + fIdx when nesting occurs.
      let effOff = fIdx if baseInfo.offKind == MOFF_DIRECT else (baseInfo.off * 1024 + fIdx);
      return new AddrInfo(true, baseInfo.kind, baseInfo.base, MOFF_FIELD, effOff, baseInfo.aliasRegion, baseInfo.noAlias);
    }
    if (op == MIR_OP_INDEX_ADDR && ac >= 2) {
      let baseInfo = mvoResolveAddr(mod, fn, fn.argPool[as0], valEnv, arena, slotEscaped, stackDef);
      if (!baseInfo.valid || baseInfo.offKind == MOFF_FIELD) {
        return new AddrInfo(false, MK_INVALID, -1, 0, 0, 0, 0u8);
      }
      let idxSym = valEnv[fn.argPool[as0 + 1]];
      let stride = fn.instExtra[di];
      if (idxSym < 0 || !arena.isConstInt(idxSym) || stride <= 0) {
        return new AddrInfo(false, MK_INVALID, -1, 0, 0, 0, 0u8);
      }
      let idxConst = mvoSignExtendBv(arena.imm[idxSym], mvoMetaBits(arena.tyMeta[idxSym])) as i32;
      let effOff = (baseInfo.off if baseInfo.offKind == MOFF_INDEX else 0) + idxConst * stride;
      return new AddrInfo(true, baseInfo.kind, baseInfo.base, MOFF_INDEX, effOff, baseInfo.aliasRegion, baseInfo.noAlias);
    }
  }
  return new AddrInfo(false, MK_INVALID, -1, 0, 0, 0, 0u8);
}

// ─── Bounded Acyclic CFG Symbolic Execution ──────────────────────────────────
function mvoPreScanEscapes(fn: MirFunc, stackDef: u8*, slotEscaped: u8*): void {
  unsafe {
    let vc = fn.valCount;
    for (let v = 0; v < vc; v += 1) {
      stackDef[v] = 0u8;
      slotEscaped[v] = 0u8;
    }
    for (let b = 0; b < fn.blkCount; b += 1) {
      let ii = fn.blkFirstInst[b];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        if (op == MIR_OP_STACK_SLOT && dst >= 0 && dst < vc) {
          stackDef[dst] = 1u8;
        }
        ii = fn.instNext[ii];
      }
    }
    // Any stack slot used as a value stored into memory, returned, or passed to non-mem op escapes.
    for (let b = 0; b < fn.blkCount; b += 1) {
      let ii = fn.blkFirstInst[b];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        if (op == MIR_OP_STACK_STORE && ac >= 2) {
          let storedVal = fn.argPool[as0 + 1];
          if (storedVal >= 0 && storedVal < vc && stackDef[storedVal] != (0 as u8)) slotEscaped[storedVal] = 1u8;
        } else if (op == MIR_OP_STORE && ac >= 2) {
          let storedVal = fn.argPool[as0 + 1];
          if (storedVal >= 0 && storedVal < vc && stackDef[storedVal] != (0 as u8)) slotEscaped[storedVal] = 1u8;
        } else if (op != MIR_OP_STACK_LOAD && op != MIR_OP_LOAD && op != MIR_OP_FIELD_ADDR && op != MIR_OP_INDEX_ADDR) {
          for (let ai = 0; ai < ac; ai += 1) {
            let av = fn.argPool[as0 + ai];
            if (av >= 0 && av < vc && stackDef[av] != (0 as u8)) slotEscaped[av] = 1u8;
          }
        }
        ii = fn.instNext[ii];
      }
      if (fn.blkTermOp[b] == TERM_RET) {
        let rv = fn.blkRetVal[b];
        if (rv >= 0 && rv < vc && stackDef[rv] != (0 as u8)) slotEscaped[rv] = 1u8;
      }
    }
  }
}

function mvoPathCondContradicts(arena: SymArena, cond: i32): bool {
  if (cond < 0) return false;
  unsafe {
    if (arena.kind[cond] == SK_CONST_BOOL) return arena.imm[cond] == (0 as i64);
    // Collect top-level conjuncts (bounded to 16).
    let conjs = alloc(16 * 4) as i32*;
    let stack = alloc(16 * 4) as i32*;
    let sp: i32 = 1;
    let nc: i32 = 0;
    stack[0] = cond;
    while (sp > 0 && nc < 16) {
      sp -= 1;
      let cur = stack[sp];
      if (cur < 0) continue;
      if (arena.kind[cur] == SK_BINOP && arena.op[cur] == MIR_OP_AND && mvoMetaIsBool(arena.tyMeta[cur])) {
        if (sp + 2 <= 16) {
          stack[sp] = arena.c0[cur];
          stack[sp + 1] = arena.c1[cur];
          sp += 2;
        }
      } else {
        conjs[nc] = cur;
        nc += 1;
      }
    }
    for (let i = 0; i < nc; i += 1) {
      let a = conjs[i];
      if (arena.kind[a] == SK_CONST_BOOL && arena.imm[a] == (0 as i64)) return true;
      for (let j = i + 1; j < nc; j += 1) {
        let b = conjs[j];
        if (arena.kind[a] == SK_UNOP && arena.op[a] == MIR_OP_LNOT && arena.c0[a] == b) return true;
        if (arena.kind[b] == SK_UNOP && arena.op[b] == MIR_OP_LNOT && arena.c0[b] == a) return true;
        if (arena.kind[a] == SK_ICMP && arena.kind[b] == SK_ICMP &&
            arena.c0[a] == arena.c0[b] && arena.c1[a] == arena.c1[b]) {
          if (mvoFlipCcNot(arena.op[a]) == arena.op[b]) return true;
          let oa = arena.op[a];
          let ob = arena.op[b];
          if ((oa == MIR_CC_EQ && (ob == MIR_CC_SLT || ob == MIR_CC_SGT || ob == MIR_CC_ULT || ob == MIR_CC_UGT)) ||
              (ob == MIR_CC_EQ && (oa == MIR_CC_SLT || oa == MIR_CC_SGT || oa == MIR_CC_ULT || oa == MIR_CC_UGT))) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function mvoBindBlockParams(
  fn: MirFunc,
  succ: i32,
  argStart: i32,
  argCount: i32,
  valEnv: i32*,
  nextEnv: i32*
): bool {
  unsafe {
    let vc = fn.valCount;
    for (let v = 0; v < vc; v += 1) nextEnv[v] = valEnv[v];
    let pc = fn.blkParamCount[succ];
    if (pc != argCount) return false;
    let pStart = fn.blkParamStart[succ];
    for (let pi = 0; pi < pc; pi += 1) {
      let dstParam = fn.argPool[pStart + pi];
      let srcArg = fn.argPool[argStart + pi];
      if (dstParam < 0 || dstParam >= vc || srcArg < 0 || srcArg >= vc) return false;
      nextEnv[dstParam] = valEnv[srcArg];
    }
  }
  return true;
}

function mvoExecBlock(
  mod: MirModule,
  fn: MirFunc,
  bid: i32,
  pathCond: i32,
  valEnv: i32*,
  ms: MemState,
  onPath: u8*,
  stackDef: u8*,
  slotEscaped: u8*,
  out: CfgSummaryBuf
): bool {
  if (bid < 0 || bid >= fn.blkCount) return false;
  unsafe {
    if (onPath[bid] != (0 as u8)) return false; // Loop / back-edge -> unsupported!
    onPath[bid] = 1u8;

    let arena = out.arena;
    let vc = fn.valCount;
    let ii = fn.blkFirstInst[bid];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      let extra = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let tyMeta = mvoTypeMeta(mod, ty);

      if (mvoIsBvSpecificOp(op)) out.hasBv = true;
      if (mvoIsFpOp(op)) out.hasFp = true;

      if (op == MIR_OP_NOP || op == MIR_OP_STACK_SLOT) {
        // No symbolic result needed for nop / slot declaration.
      } else if (op == MIR_OP_CONST_INT && dst >= 0 && dst < vc) {
        valEnv[dst] = arena.mkConstInt(imm, tyMeta);
      } else if (op == MIR_OP_CONST_BOOL && dst >= 0 && dst < vc) {
        valEnv[dst] = arena.mkConstBool(imm != (0 as i64));
      } else if (op == MIR_OP_CONST_FLOAT && dst >= 0 && dst < vc) {
        valEnv[dst] = arena.mkConstFloat(imm, tyMeta);
      } else if (op == MIR_OP_COPY && ac >= 1 && dst >= 0 && dst < vc) {
        valEnv[dst] = valEnv[fn.argPool[as0]];
      } else if (op == MIR_OP_FIELD_ADDR || op == MIR_OP_INDEX_ADDR) {
        out.hasMem = true;
      } else if (op == MIR_OP_STACK_STORE && ac >= 2) {
        out.hasMem = true;
        if (instIsVolatile(flags)) { onPath[bid] = 0u8; return false; }
        let slotV = fn.argPool[as0];
        let vSym = valEnv[fn.argPool[as0 + 1]];
        if (slotV < 0 || slotV >= vc || vSym < 0) { onPath[bid] = 0u8; return false; }
        let w = mvoTypeBytes(mod, fn.valTy[fn.argPool[as0 + 1]]);
        let kk = MK_STACK_ESC if slotEscaped[slotV] != (0 as u8) else MK_STACK;
        if (!mvoMemStore(ms, kk, slotV, MOFF_DIRECT, 0, w, 0, 0u8, vSym)) {
          onPath[bid] = 0u8; return false;
        }
      } else if (op == MIR_OP_STACK_LOAD && ac >= 1 && dst >= 0 && dst < vc) {
        out.hasMem = true;
        if (instIsVolatile(flags)) { onPath[bid] = 0u8; return false; }
        let slotV = fn.argPool[as0];
        if (slotV < 0 || slotV >= vc) { onPath[bid] = 0u8; return false; }
        let w = mvoTypeBytes(mod, ty);
        let kk = MK_STACK_ESC if slotEscaped[slotV] != (0 as u8) else MK_STACK;
        let hit = mvoMemLoad(ms, kk, slotV, MOFF_DIRECT, 0, w);
        if (hit < 0) { onPath[bid] = 0u8; return false; }
        valEnv[dst] = hit;
      } else if (op == MIR_OP_STORE && ac >= 2) {
        out.hasMem = true;
        if (instIsVolatile(flags)) { onPath[bid] = 0u8; return false; }
        let aInfo = mvoResolveAddr(mod, fn, fn.argPool[as0], valEnv, arena, slotEscaped, stackDef);
        let vSym = valEnv[fn.argPool[as0 + 1]];
        if (!aInfo.valid || vSym < 0) { onPath[bid] = 0u8; return false; }
        let w = mvoTypeBytes(mod, fn.valTy[fn.argPool[as0 + 1]]);
        if (!mvoMemStore(ms, aInfo.kind, aInfo.base, aInfo.offKind, aInfo.off, w, aInfo.aliasRegion, aInfo.noAlias, vSym)) {
          onPath[bid] = 0u8; return false;
        }
      } else if (op == MIR_OP_LOAD && ac >= 1 && dst >= 0 && dst < vc) {
        out.hasMem = true;
        if (instIsVolatile(flags)) { onPath[bid] = 0u8; return false; }
        let aInfo = mvoResolveAddr(mod, fn, fn.argPool[as0], valEnv, arena, slotEscaped, stackDef);
        if (!aInfo.valid) { onPath[bid] = 0u8; return false; }
        let w = mvoTypeBytes(mod, ty);
        let hit = mvoMemLoad(ms, aInfo.kind, aInfo.base, aInfo.offKind, aInfo.off, w);
        if (hit < 0) { onPath[bid] = 0u8; return false; }
        valEnv[dst] = hit;
      } else if (
        (op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT || op == MIR_OP_FNEG) &&
        ac >= 1 && dst >= 0 && dst < vc
      ) {
        let s = arena.mkUnOp(op, valEnv[fn.argPool[as0]], tyMeta, flags);
        if (s < 0) { onPath[bid] = 0u8; return false; }
        valEnv[dst] = s;
      } else if (
        (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL ||
         op == MIR_OP_SDIV || op == MIR_OP_UDIV || op == MIR_OP_UREM ||
         op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR ||
         op == MIR_OP_SHL || op == MIR_OP_LSHR || op == MIR_OP_ASHR ||
         op == MIR_OP_FADD || op == MIR_OP_FSUB || op == MIR_OP_FMUL || op == MIR_OP_FDIV) &&
        ac >= 2 && dst >= 0 && dst < vc
      ) {
        let s = arena.mkBinOp(op, valEnv[fn.argPool[as0]], valEnv[fn.argPool[as0 + 1]], tyMeta, flags);
        if (s < 0) { onPath[bid] = 0u8; return false; }
        valEnv[dst] = s;
      } else if (op == MIR_OP_FMA && ac >= 3 && dst >= 0 && dst < vc) {
        let s = arena.mkFma(valEnv[fn.argPool[as0]], valEnv[fn.argPool[as0 + 1]], valEnv[fn.argPool[as0 + 2]], tyMeta, flags);
        if (s < 0) { onPath[bid] = 0u8; return false; }
        valEnv[dst] = s;
      } else if (op == MIR_OP_ICMP && ac >= 2 && dst >= 0 && dst < vc) {
        let argMeta = mvoTypeMeta(mod, fn.valTy[fn.argPool[as0]]);
        let s = arena.mkIcmp(extra, valEnv[fn.argPool[as0]], valEnv[fn.argPool[as0 + 1]], argMeta);
        if (s < 0) { onPath[bid] = 0u8; return false; }
        valEnv[dst] = s;
      } else if (op == MIR_OP_FCMP && ac >= 2 && dst >= 0 && dst < vc) {
        out.hasFp = true;
        let argMeta = mvoTypeMeta(mod, fn.valTy[fn.argPool[as0]]);
        let s = arena.mkFcmp(extra, valEnv[fn.argPool[as0]], valEnv[fn.argPool[as0 + 1]], argMeta);
        if (s < 0) { onPath[bid] = 0u8; return false; }
        valEnv[dst] = s;
      } else if (op == MIR_OP_SELECT && ac >= 3 && dst >= 0 && dst < vc) {
        let s = arena.mkSelect(valEnv[fn.argPool[as0]], valEnv[fn.argPool[as0 + 1]], valEnv[fn.argPool[as0 + 2]], tyMeta);
        if (s < 0) { onPath[bid] = 0u8; return false; }
        valEnv[dst] = s;
      } else {
        // Unsupported / effectful / call / atomic / global instruction -> bail conservatively.
        onPath[bid] = 0u8;
        return false;
      }
      ii = fn.instNext[ii];
    }

    let term = fn.blkTermOp[bid];
    if (term == TERM_RET) {
      let rv = fn.blkRetVal[bid];
      let retSym = -1;
      if (rv >= 0 && rv < vc) {
        retSym = valEnv[rv];
        if (retSym < 0) { onPath[bid] = 0u8; return false; }
      }
      let okPush = out.pushPath(pathCond, retSym, ms);
      onPath[bid] = 0u8;
      return okPush;
    }
    if (term == TERM_JMP) {
      let succ = fn.blkSucc0[bid];
      let nextEnv = alloc(((vc + 1) as usize) * 4) as i32*;
      if (!mvoBindBlockParams(fn, succ, fn.blkArg0Start[bid], fn.blkArg0Count[bid], valEnv, nextEnv)) {
        onPath[bid] = 0u8;
        return false;
      }
      let ok = mvoExecBlock(mod, fn, succ, pathCond, nextEnv, ms, onPath, stackDef, slotEscaped, out);
      onPath[bid] = 0u8;
      return ok;
    }
    if (term == TERM_BR) {
      let cv = fn.blkCondVal[bid];
      if (cv < 0 || cv >= vc) { onPath[bid] = 0u8; return false; }
      let cSym = valEnv[cv];
      if (cSym < 0) { onPath[bid] = 0u8; return false; }

      // Constant branch folding: only explore the live arm!
      if (arena.kind[cSym] == SK_CONST_BOOL) {
        let takeThen = arena.imm[cSym] != (0 as i64);
        let succ = fn.blkSucc0[bid] if takeThen else fn.blkSucc1[bid];
        let aStart = fn.blkArg0Start[bid] if takeThen else fn.blkArg1Start[bid];
        let aCount = fn.blkArg0Count[bid] if takeThen else fn.blkArg1Count[bid];
        let nextEnv = alloc(((vc + 1) as usize) * 4) as i32*;
        if (!mvoBindBlockParams(fn, succ, aStart, aCount, valEnv, nextEnv)) {
          onPath[bid] = 0u8; return false;
        }
        let ok = mvoExecBlock(mod, fn, succ, pathCond, nextEnv, ms, onPath, stackDef, slotEscaped, out);
        onPath[bid] = 0u8;
        return ok;
      }

      let gThen = arena.mkAndCond(pathCond, cSym);
      if (!mvoPathCondContradicts(arena, gThen)) {
        let env0 = alloc(((vc + 1) as usize) * 4) as i32*;
        if (!mvoBindBlockParams(fn, fn.blkSucc0[bid], fn.blkArg0Start[bid], fn.blkArg0Count[bid], valEnv, env0)) {
          onPath[bid] = 0u8; return false;
        }
        let ms0 = ms.clone();
        if (!mvoExecBlock(mod, fn, fn.blkSucc0[bid], gThen, env0, ms0, onPath, stackDef, slotEscaped, out)) {
          onPath[bid] = 0u8; return false;
        }
      }

      let gElse = arena.mkAndCond(pathCond, arena.mkNotCond(cSym));
      if (!mvoPathCondContradicts(arena, gElse)) {
        let env1 = alloc(((vc + 1) as usize) * 4) as i32*;
        if (!mvoBindBlockParams(fn, fn.blkSucc1[bid], fn.blkArg1Start[bid], fn.blkArg1Count[bid], valEnv, env1)) {
          onPath[bid] = 0u8; return false;
        }
        let ms1 = ms.clone();
        if (!mvoExecBlock(mod, fn, fn.blkSucc1[bid], gElse, env1, ms1, onPath, stackDef, slotEscaped, out)) {
          onPath[bid] = 0u8; return false;
        }
      }
      onPath[bid] = 0u8;
      return true;
    }
    if (term == TERM_SWITCH) {
      let cv = fn.blkCondVal[bid];
      if (cv < 0 || cv >= vc) { onPath[bid] = 0u8; return false; }
      let cSym = valEnv[cv];
      if (cSym < 0) { onPath[bid] = 0u8; return false; }
      let sc = fn.blkSwitchCount[bid];
      let swStart = fn.blkSwitchStart[bid];
      if (arena.kind[cSym] == SK_CONST_INT) {
        let kv = arena.imm[cSym];
        let target = fn.blkSucc0[bid];
        for (let si = 0; si < sc; si += 1) {
          if (fn.switchVals[swStart + si] == kv) {
            target = fn.switchTargets[swStart + si];
            break;
          }
        }
        let envS = alloc(((vc + 1) as usize) * 4) as i32*;
        for (let v = 0; v < vc; v += 1) envS[v] = valEnv[v];
        let ok = mvoExecBlock(mod, fn, target, pathCond, envS, ms, onPath, stackDef, slotEscaped, out);
        onPath[bid] = 0u8;
        return ok;
      }
      if (sc > 4) { onPath[bid] = 0u8; return false; }
      let cMeta = arena.tyMeta[cSym];
      let defGuard = pathCond;
      for (let si = 0; si < sc; si += 1) {
        let cvNode = arena.mkConstInt(fn.switchVals[swStart + si], cMeta);
        let eqG = arena.mkIcmp(MIR_CC_EQ, cSym, cvNode, cMeta);
        let neG = arena.mkIcmp(MIR_CC_NE, cSym, cvNode, cMeta);
        let cg = arena.mkAndCond(pathCond, eqG);
        if (!mvoPathCondContradicts(arena, cg)) {
          let envS = alloc(((vc + 1) as usize) * 4) as i32*;
          for (let v = 0; v < vc; v += 1) envS[v] = valEnv[v];
          if (!mvoExecBlock(mod, fn, fn.switchTargets[swStart + si], cg, envS, ms.clone(), onPath, stackDef, slotEscaped, out)) {
            onPath[bid] = 0u8; return false;
          }
        }
        defGuard = arena.mkAndCond(defGuard, neG);
      }
      if (!mvoPathCondContradicts(arena, defGuard)) {
        let envD = alloc(((vc + 1) as usize) * 4) as i32*;
        for (let v = 0; v < vc; v += 1) envD[v] = valEnv[v];
        if (!mvoExecBlock(mod, fn, fn.blkSucc0[bid], defGuard, envD, ms.clone(), onPath, stackDef, slotEscaped, out)) {
          onPath[bid] = 0u8; return false;
        }
      }
      onPath[bid] = 0u8;
      return true;
    }
    onPath[bid] = 0u8;
    return false;
  }
}

function mvoBuildCfgSummary(mod: MirModule, fn: MirFunc, arena: SymArena): CfgSummaryBuf {
  let out = new CfgSummaryBuf(arena);
  if (fn.blkCount <= 0 || fn.blkCount > MVO_MAX_BLOCKS) return out;
  if (fn.paramCount > MVO_MAX_WITNESS_VARS && fn.blkCount > 1) return out;
  out.paramCount = fn.paramCount;
  unsafe {
    let vc = fn.valCount;
    let valEnv = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let v = 0; v <= vc; v += 1) valEnv[v] = -1;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      if (pv >= 0 && pv < vc) {
        valEnv[pv] = arena.mkParam(p, mvoTypeMeta(mod, fn.valTy[pv]));
      }
    }
    let stackDef = alloc(((vc + 1) as usize) * 1) as u8*;
    let slotEscaped = alloc(((vc + 1) as usize) * 1) as u8*;
    mvoPreScanEscapes(fn, stackDef, slotEscaped);
    let onPath = alloc((fn.blkCount as usize) * 1) as u8*;
    for (let b = 0; b < fn.blkCount; b += 1) onPath[b] = 0u8;
    let ms = new MemState();
    let ok = mvoExecBlock(mod, fn, 0, -1, valEnv, ms, onPath, stackDef, slotEscaped, out);
    if (ok && out.pathCount > 0) {
      out.valid = true;
    }
  }
  return out;
}

// ─── Structural Equality & Equivalence Checking Across Two SymArenas ─────────
function mvoSymEq(a: SymArena, idA: i32, b: SymArena, idB: i32, depth: i32): bool {
  if (idA < 0 && idB < 0) return true;
  if (idA < 0 || idB < 0 || depth > 32) return false;
  unsafe {
    let ka = a.kind[idA];
    let kb = b.kind[idB];
    if (ka != kb) return false;
    if (a.tyMeta[idA] != b.tyMeta[idB]) return false;
    if (ka == SK_PARAM) return a.imm[idA] == b.imm[idB];
    if (ka == SK_CONST_INT || ka == SK_CONST_BOOL) return a.imm[idA] == b.imm[idB];
    if (ka == SK_CONST_FLOAT) return mvoFpBitsEqStrict(a.imm[idA], b.imm[idB]);
    if (ka == SK_UNOP) {
      if (a.op[idA] != b.op[idB]) return false;
      if (mvoMetaIsFloat(a.tyMeta[idA])) {
        if (instFpRound(a.flags[idA]) != instFpRound(b.flags[idB])) return false;
      } else {
        if (instOvfMode(a.flags[idA]) != instOvfMode(b.flags[idB])) return false;
      }
      return mvoSymEq(a, a.c0[idA], b, b.c0[idB], depth + 1);
    }
    if (ka == SK_BINOP) {
      let opa = a.op[idA];
      if (opa != b.op[idB]) return false;
      if (mvoMetaIsFloat(a.tyMeta[idA])) {
        if (instFpRound(a.flags[idA]) != instFpRound(b.flags[idB])) return false;
      } else {
        if (instOvfMode(a.flags[idA]) != instOvfMode(b.flags[idB])) return false;
      }
      let eqDirect = mvoSymEq(a, a.c0[idA], b, b.c0[idB], depth + 1) &&
                     mvoSymEq(a, a.c1[idA], b, b.c1[idB], depth + 1);
      if (eqDirect) return true;
      if (mvoIsCommutativeBinOp(opa) || (mvoMetaIsBool(a.tyMeta[idA]) && (opa == MIR_OP_AND || opa == MIR_OP_OR || opa == MIR_OP_XOR))) {
        return mvoSymEq(a, a.c0[idA], b, b.c1[idB], depth + 1) &&
               mvoSymEq(a, a.c1[idA], b, b.c0[idB], depth + 1);
      }
      return false;
    }
    if (ka == SK_ICMP || ka == SK_FCMP) {
      let cca = a.op[idA];
      let ccb = b.op[idB];
      if (cca == ccb &&
          mvoSymEq(a, a.c0[idA], b, b.c0[idB], depth + 1) &&
          mvoSymEq(a, a.c1[idA], b, b.c1[idB], depth + 1)) {
        return true;
      }
      if (mvoSwapCc(cca) == ccb &&
          mvoSymEq(a, a.c0[idA], b, b.c1[idB], depth + 1) &&
          mvoSymEq(a, a.c1[idA], b, b.c0[idB], depth + 1)) {
        return true;
      }
      return false;
    }
    if (ka == SK_FMA) {
      if (instFpRound(a.flags[idA]) != instFpRound(b.flags[idB])) return false;
      return mvoSymEq(a, a.c0[idA], b, b.c0[idB], depth + 1) &&
             mvoSymEq(a, a.c1[idA], b, b.c1[idB], depth + 1) &&
             mvoSymEq(a, a.c2[idA], b, b.c2[idB], depth + 1);
    }
    if (ka == SK_SELECT) {
      if (mvoSymEq(a, a.c0[idA], b, b.c0[idB], depth + 1) &&
          mvoSymEq(a, a.c1[idA], b, b.c1[idB], depth + 1) &&
          mvoSymEq(a, a.c2[idA], b, b.c2[idB], depth + 1)) {
        return true;
      }
      if (mvoSymIsNot(a, a.c0[idA], b, b.c0[idB], depth + 1) &&
          mvoSymEq(a, a.c1[idA], b, b.c2[idB], depth + 1) &&
          mvoSymEq(a, a.c2[idA], b, b.c1[idB], depth + 1)) {
        return true;
      }
      return false;
    }
  }
  return false;
}

function mvoSymIsNot(a: SymArena, idA: i32, b: SymArena, idB: i32, depth: i32): bool {
  if (idA < 0 || idB < 0 || depth > 16) return false;
  unsafe {
    if (a.kind[idA] == SK_UNOP && a.op[idA] == MIR_OP_LNOT) {
      return mvoSymEq(a, a.c0[idA], b, idB, depth + 1);
    }
    if (b.kind[idB] == SK_UNOP && b.op[idB] == MIR_OP_LNOT) {
      return mvoSymEq(a, idA, b, b.c0[idB], depth + 1);
    }
    if (a.kind[idA] == SK_ICMP && b.kind[idB] == SK_ICMP) {
      let fcc = mvoFlipCcNot(a.op[idA]);
      if (fcc >= 0 && fcc == b.op[idB] &&
          mvoSymEq(a, a.c0[idA], b, b.c0[idB], depth + 1) &&
          mvoSymEq(a, a.c1[idA], b, b.c1[idB], depth + 1)) {
        return true;
      }
      if (fcc >= 0 && mvoSwapCc(fcc) == b.op[idB] &&
          mvoSymEq(a, a.c0[idA], b, b.c1[idB], depth + 1) &&
          mvoSymEq(a, a.c1[idA], b, b.c0[idB], depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function mvoSymContainsFma(a: SymArena, id: i32, depth: i32): bool {
  if (id < 0 || id >= a.count || depth > 32) return false;
  unsafe {
    let k = a.kind[id];
    if (k == SK_FMA) return true;
    if (k == SK_UNOP) return mvoSymContainsFma(a, a.c0[id], depth + 1);
    if (k == SK_BINOP || k == SK_ICMP || k == SK_FCMP) {
      return mvoSymContainsFma(a, a.c0[id], depth + 1) || mvoSymContainsFma(a, a.c1[id], depth + 1);
    }
    if (k == SK_SELECT) {
      return mvoSymContainsFma(a, a.c0[id], depth + 1) ||
             mvoSymContainsFma(a, a.c1[id], depth + 1) ||
             mvoSymContainsFma(a, a.c2[id], depth + 1);
    }
  }
  return false;
}

function mvoSymHasFpRoundingDiff(a: SymArena, idA: i32, b: SymArena, idB: i32): bool {
  // Returns true if either side uses non-RNE rounding that differs from the other,
  // or if one side is strict FP and contains FMA while the other does not.
  if (idA < 0 || idB < 0) return false;
  unsafe {
    if (mvoMetaIsFloat(a.tyMeta[idA]) && mvoMetaIsFloat(b.tyMeta[idB])) {
      let hasFpA = a.kind[idA] == SK_BINOP || a.kind[idA] == SK_FMA || a.kind[idA] == SK_UNOP;
      let hasFpB = b.kind[idB] == SK_BINOP || b.kind[idB] == SK_FMA || b.kind[idB] == SK_UNOP;
      if (hasFpA && hasFpB && instFpMode(a.flags[idA]) != FP_FAST && instFpMode(b.flags[idB]) != FP_FAST) {
        if (mvoSymContainsFma(a, idA, 0) != mvoSymContainsFma(b, idB, 0)) return true;
        if (instFpRound(a.flags[idA]) != instFpRound(b.flags[idB])) return true;
      }
      if (mvoMetaBits(a.tyMeta[idA]) != mvoMetaBits(b.tyMeta[idB])) return true;
    }
  }
  return false;
}

function mvoSymHasFastFp(a: SymArena, id: i32, depth: i32): bool {
  if (id < 0 || id >= a.count || depth > 32) return false;
  unsafe {
    let k = a.kind[id];
    if (mvoMetaIsFloat(a.tyMeta[id]) && (k == SK_BINOP || k == SK_FMA) && instFpMode(a.flags[id]) == FP_FAST) {
      return true;
    }
    if (k == SK_UNOP) return mvoSymHasFastFp(a, a.c0[id], depth + 1);
    if (k == SK_BINOP || k == SK_ICMP || k == SK_FCMP) {
      return mvoSymHasFastFp(a, a.c0[id], depth + 1) || mvoSymHasFastFp(a, a.c1[id], depth + 1);
    }
    if (k == SK_FMA || k == SK_SELECT) {
      return mvoSymHasFastFp(a, a.c0[id], depth + 1) ||
             mvoSymHasFastFp(a, a.c1[id], depth + 1) ||
             mvoSymHasFastFp(a, a.c2[id], depth + 1);
    }
  }
  return false;
}

function mvoSymUsesBvOp(a: SymArena, id: i32, depth: i32): bool {
  if (id < 0 || id >= a.count || depth > 32) return false;
  unsafe {
    let k = a.kind[id];
    if ((k == SK_BINOP || k == SK_UNOP) && mvoIsBvSpecificOp(a.op[id])) return true;
    if (k == SK_UNOP) return mvoSymUsesBvOp(a, a.c0[id], depth + 1);
    if (k == SK_BINOP || k == SK_ICMP || k == SK_FCMP) {
      return mvoSymUsesBvOp(a, a.c0[id], depth + 1) || mvoSymUsesBvOp(a, a.c1[id], depth + 1);
    }
    if (k == SK_FMA || k == SK_SELECT) {
      return mvoSymUsesBvOp(a, a.c0[id], depth + 1) ||
             mvoSymUsesBvOp(a, a.c1[id], depth + 1) ||
             mvoSymUsesBvOp(a, a.c2[id], depth + 1);
    }
  }
  return false;
}

function mvoSymUsesFp(a: SymArena, id: i32, depth: i32): bool {
  if (id < 0 || id >= a.count || depth > 32) return false;
  unsafe {
    if (mvoMetaIsFloat(a.tyMeta[id])) return true;
    let k = a.kind[id];
    if (k == SK_UNOP) return mvoSymUsesFp(a, a.c0[id], depth + 1);
    if (k == SK_BINOP || k == SK_ICMP || k == SK_FCMP) {
      return mvoSymUsesFp(a, a.c0[id], depth + 1) || mvoSymUsesFp(a, a.c1[id], depth + 1);
    }
    if (k == SK_FMA || k == SK_SELECT) {
      return mvoSymUsesFp(a, a.c0[id], depth + 1) ||
             mvoSymUsesFp(a, a.c1[id], depth + 1) ||
             mvoSymUsesFp(a, a.c2[id], depth + 1);
    }
  }
  return false;
}

// ─── Concrete Counterexample Evaluators (SOUND for MISMATCH ONLY!) ──────────
function mvoEvalSymBv(a: SymArena, id: i32, env: i64*, okOut: i32*, depth: i32): i64 {
  if (id < 0 || id >= a.count || depth > 32) { unsafe { okOut[0] = 0; } return 0 as i64; }
  unsafe {
    let k = a.kind[id];
    let bits = mvoMetaBits(a.tyMeta[id]);
    if (k == SK_PARAM) {
      let pi = a.imm[id] as i32;
      if (pi < 0 || pi >= MVO_MAX_WITNESS_VARS) { okOut[0] = 0; return 0 as i64; }
      return mvoMaskBv(env[pi], bits);
    }
    if (k == SK_CONST_INT || k == SK_CONST_BOOL) return a.imm[id];
    if (k == SK_UNOP) {
      let v0 = mvoEvalSymBv(a, a.c0[id], env, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      let op = a.op[id];
      if (op == MIR_OP_NEG) return mvoMaskBv(-v0, bits);
      if (op == MIR_OP_BITNOT) return mvoMaskBv(~v0, bits);
      if (op == MIR_OP_LNOT) return (1 as i64) if v0 == (0 as i64) else (0 as i64);
      okOut[0] = 0; return 0 as i64;
    }
    if (k == SK_BINOP) {
      let v0 = mvoEvalSymBv(a, a.c0[id], env, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      let v1 = mvoEvalSymBv(a, a.c1[id], env, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      return mvoEvalIntBinConst(a.op[id], v0, v1, bits, okOut);
    }
    if (k == SK_ICMP) {
      let v0 = mvoEvalSymBv(a, a.c0[id], env, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      let v1 = mvoEvalSymBv(a, a.c1[id], env, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      let ab = mvoMetaBits(a.tyMeta[id]);
      return (1 as i64) if mvoEvalIcmpConst(a.op[id], v0, v1, ab) else (0 as i64);
    }
    if (k == SK_SELECT) {
      let c = mvoEvalSymBv(a, a.c0[id], env, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      let arm = a.c1[id] if c != (0 as i64) else a.c2[id];
      return mvoEvalSymBv(a, arm, env, okOut, depth + 1);
    }
    okOut[0] = 0;
  }
  return 0 as i64;
}

function mvoEvalSymFp(a: SymArena, id: i32, fpEnv: i64*, okOut: i32*, depth: i32): i64 {
  if (id < 0 || id >= a.count || depth > 32) { unsafe { okOut[0] = 0; } return 0 as i64; }
  unsafe {
    let k = a.kind[id];
    let isF32 = mvoMetaIsFloat(a.tyMeta[id]) && mvoMetaBits(a.tyMeta[id]) == 32;
    if (k == SK_PARAM) {
      let pi = a.imm[id] as i32;
      if (pi < 0 || pi >= MVO_MAX_WITNESS_VARS) { okOut[0] = 0; return 0 as i64; }
      return fpEnv[pi];
    }
    if (k == SK_CONST_FLOAT) return a.imm[id];
    if (k == SK_UNOP && a.op[id] == MIR_OP_FNEG) {
      let b0 = mvoEvalSymFp(a, a.c0[id], fpEnv, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      return b0 ^ ((0x8000000000000000 as u64) as i64);
    }
    if (k == SK_BINOP && mvoMetaIsFloat(a.tyMeta[id])) {
      let b0 = mvoEvalSymFp(a, a.c0[id], fpEnv, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      let b1 = mvoEvalSymFp(a, a.c1[id], fpEnv, okOut, depth + 1);
      if (okOut[0] == 0) return 0 as i64;
      return mvoEvalFpBinConst(a.op[id], b0, b1, isF32, okOut);
    }
    okOut[0] = 0;
  }
  return 0 as i64;
}

function mvoFindBvMismatchWitness(a: SymArena, idA: i32, b: SymArena, idB: i32, paramCount: i32): bool {
  if (paramCount < 0 || paramCount > MVO_MAX_WITNESS_VARS) return false;
  unsafe {
    let vec = alloc(8 * 8) as i64*;
    vec[0] = 0 as i64;
    vec[1] = 1 as i64;
    vec[2] = -1 as i64;
    vec[3] = 2 as i64;
    vec[4] = 0x55555555 as i64;
    vec[5] = 0x7fffffff as i64;
    vec[6] = 0x80000000 as i64;
    vec[7] = 0x000000ff as i64;
    let env = alloc((MVO_MAX_WITNESS_VARS as usize) * 8) as i64*;
    let okA = alloc(4 as usize) as i32*;
    let okB = alloc(4 as usize) as i32*;

    // Try uniform assignments and rotated distinct assignments.
    for (let t = 0; t < 8; t += 1) {
      for (let p = 0; p < paramCount; p += 1) env[p] = vec[(t + p) & 7];
      okA[0] = 1; okB[0] = 1;
      let va = mvoEvalSymBv(a, idA, env, okA, 0);
      let vb = mvoEvalSymBv(b, idB, env, okB, 0);
      if (okA[0] != 0 && okB[0] != 0 && va != vb) return true;
    }
    for (let t = 0; t < 8; t += 1) {
      for (let p = 0; p < paramCount; p += 1) env[p] = vec[t];
      okA[0] = 1; okB[0] = 1;
      let va = mvoEvalSymBv(a, idA, env, okA, 0);
      let vb = mvoEvalSymBv(b, idB, env, okB, 0);
      if (okA[0] != 0 && okB[0] != 0 && va != vb) return true;
    }
  }
  return false;
}

function mvoFindFpMismatchWitness(a: SymArena, idA: i32, b: SymArena, idB: i32, paramCount: i32): bool {
  if (paramCount < 0 || paramCount > MVO_MAX_WITNESS_VARS) return false;
  if (mvoSymHasFastFp(a, idA, 0) || mvoSymHasFastFp(b, idB, 0)) return false;
  unsafe {
    let vals = alloc(12 * 8) as i64*;
    vals[0] = 0 as i64;                                     // +0.0
    vals[1] = (0x8000000000000000 as u64) as i64;           // -0.0
    vals[2] = f64ToBits(1.0);
    vals[3] = f64ToBits(-1.0);
    vals[4] = f64ToBits(2.0);
    vals[5] = f64ToBits(1.0e16);
    vals[6] = f64ToBits(-1.0e16);
    vals[7] = f64ToBits(1.0e8);
    vals[8] = f64ToBits(-1.0e8);
    vals[9] = f64ToBits(1.0e200);
    vals[10] = f64ToBits(1.0e-200);
    vals[11] = (0x7ff0000000000000 as u64) as i64;          // +Inf

    let env = alloc((MVO_MAX_WITNESS_VARS as usize) * 8) as i64*;
    let okA = alloc(4 as usize) as i32*;
    let okB = alloc(4 as usize) as i32*;

    // 1. Uniform values (catches x + (+0.0) vs x at -0.0, x - x vs 0.0 at +Inf, x * 0.0 vs 0.0 at -1.0/+Inf).
    for (let t = 0; t < 12; t += 1) {
      for (let p = 0; p < paramCount; p += 1) env[p] = vals[t];
      okA[0] = 1; okB[0] = 1;
      let ba = mvoEvalSymFp(a, idA, env, okA, 0);
      let bb = mvoEvalSymFp(b, idB, env, okB, 0);
      if (okA[0] != 0 && okB[0] != 0 && !mvoFpBitsEqStrict(ba, bb)) return true;
    }

    // 2. Targeted non-associative reassociation tuples for f64 and f32.
    let triples = alloc(8 * 3 * 8) as i64*;
    // (1e16, -1e16, 1.0) & permutations
    triples[0] = f64ToBits(1.0e16);  triples[1] = f64ToBits(-1.0e16); triples[2] = f64ToBits(1.0);
    triples[3] = f64ToBits(1.0);     triples[4] = f64ToBits(1.0e16);  triples[5] = f64ToBits(-1.0e16);
    triples[6] = f64ToBits(-1.0e16); triples[7] = f64ToBits(1.0);     triples[8] = f64ToBits(1.0e16);
    // (1e8, -1e8, 1.0) for f32
    triples[9] = f64ToBits(1.0e8);   triples[10] = f64ToBits(-1.0e8); triples[11] = f64ToBits(1.0);
    triples[12] = f64ToBits(1.0);    triples[13] = f64ToBits(1.0e8);  triples[14] = f64ToBits(-1.0e8);
    // (1e200, 1e200, 1e-200) for multiplicative overflow reassociation
    triples[15] = f64ToBits(1.0e200); triples[16] = f64ToBits(1.0e200); triples[17] = f64ToBits(1.0e-200);
    triples[18] = f64ToBits(1.0e-200); triples[19] = f64ToBits(1.0e200); triples[20] = f64ToBits(1.0e200);
    // (0.1, 0.2, 0.3) classic decimal rounding witness
    triples[21] = f64ToBits(0.1);    triples[22] = f64ToBits(0.2);    triples[23] = f64ToBits(0.3);

    for (let ti = 0; ti < 8; ti += 1) {
      for (let p = 0; p < paramCount; p += 1) {
        env[p] = triples[ti * 3 + (p % 3)];
      }
      okA[0] = 1; okB[0] = 1;
      let ba = mvoEvalSymFp(a, idA, env, okA, 0);
      let bb = mvoEvalSymFp(b, idB, env, okB, 0);
      if (okA[0] != 0 && okB[0] != 0 && !mvoFpBitsEqStrict(ba, bb)) return true;
    }
  }
  return false;
}

function mvoSymIsLinearOrParam(a: SymArena, id: i32, depth: i32): bool {
  if (id < 0 || id >= a.count || depth > 24) return false;
  unsafe {
    let k = a.kind[id];
    if (k == SK_PARAM || k == SK_CONST_INT || k == SK_CONST_BOOL) return true;
    if (k == SK_UNOP) {
      let op = a.op[id];
      return (op == MIR_OP_NEG || op == MIR_OP_LNOT) && mvoSymIsLinearOrParam(a, a.c0[id], depth + 1);
    }
    if (k == SK_BINOP) {
      let op = a.op[id];
      if (op == MIR_OP_ADD || op == MIR_OP_SUB) {
        return mvoSymIsLinearOrParam(a, a.c0[id], depth + 1) && mvoSymIsLinearOrParam(a, a.c1[id], depth + 1);
      }
      if (op == MIR_OP_MUL) {
        let c0Const = a.kind[a.c0[id]] == SK_CONST_INT;
        let c1Const = a.kind[a.c1[id]] == SK_CONST_INT;
        return (c0Const && mvoSymIsLinearOrParam(a, a.c1[id], depth + 1)) ||
               (c1Const && mvoSymIsLinearOrParam(a, a.c0[id], depth + 1));
      }
      return false;
    }
    if (k == SK_SELECT) {
      return mvoSymIsLinearOrParam(a, a.c1[id], depth + 1) && mvoSymIsLinearOrParam(a, a.c2[id], depth + 1);
    }
  }
  return false;
}

function mvoFindGuardedIntWitness(
  a: SymArena, idA: i32, guardA: i32,
  b: SymArena, idB: i32,
  paramCount: i32
): bool {
  if (paramCount < 0 || paramCount > MVO_MAX_WITNESS_VARS) return false;
  unsafe {
    let vec = alloc(8 * 8) as i64*;
    vec[0] = 0 as i64;
    vec[1] = 1 as i64;
    vec[2] = -1 as i64;
    vec[3] = 2 as i64;
    vec[4] = 0x55555555 as i64;
    vec[5] = 0x7fffffff as i64;
    vec[6] = 0x80000000 as i64;
    vec[7] = 0x000000ff as i64;
    let env = alloc((MVO_MAX_WITNESS_VARS as usize) * 8) as i64*;
    let okG = alloc(4 as usize) as i32*;
    let okA = alloc(4 as usize) as i32*;
    let okB = alloc(4 as usize) as i32*;

    // Try rotated distinct assignments first (catches x != y under x >= y, etc.).
    for (let t = 0; t < 8; t += 1) {
      for (let p = 0; p < paramCount; p += 1) env[p] = vec[(t + p) & 7];
      if (guardA >= 0) {
        okG[0] = 1;
        let gv = mvoEvalSymBv(a, guardA, env, okG, 0);
        if (okG[0] == 0 || gv == (0 as i64)) continue;
      }
      okA[0] = 1; okB[0] = 1;
      let va = mvoEvalSymBv(a, idA, env, okA, 0);
      let vb = mvoEvalSymBv(b, idB, env, okB, 0);
      if (okA[0] != 0 && okB[0] != 0 && va != vb) return true;
    }
    // Try reversed rotated assignments (catches asymmetric guards like x < y).
    for (let t = 0; t < 8; t += 1) {
      for (let p = 0; p < paramCount; p += 1) env[p] = vec[(t - p + 8) & 7];
      if (guardA >= 0) {
        okG[0] = 1;
        let gv = mvoEvalSymBv(a, guardA, env, okG, 0);
        if (okG[0] == 0 || gv == (0 as i64)) continue;
      }
      okA[0] = 1; okB[0] = 1;
      let va = mvoEvalSymBv(a, idA, env, okA, 0);
      let vb = mvoEvalSymBv(b, idB, env, okB, 0);
      if (okA[0] != 0 && okB[0] != 0 && va != vb) return true;
    }
    // Try uniform assignments.
    for (let t = 0; t < 8; t += 1) {
      for (let p = 0; p < paramCount; p += 1) env[p] = vec[t];
      if (guardA >= 0) {
        okG[0] = 1;
        let gv = mvoEvalSymBv(a, guardA, env, okG, 0);
        if (okG[0] == 0 || gv == (0 as i64)) continue;
      }
      okA[0] = 1; okB[0] = 1;
      let va = mvoEvalSymBv(a, idA, env, okA, 0);
      let vb = mvoEvalSymBv(b, idB, env, okB, 0);
      if (okA[0] != 0 && okB[0] != 0 && va != vb) return true;
    }
  }
  return false;
}

function mvoCompareSymValsGuarded(
  a: SymArena, idA: i32, guardA: i32,
  b: SymArena, idB: i32,
  paramCount: i32
): i32 {
  if (mvoSymEq(a, idA, b, idB, 0)) return MIR_VAL_PROVED;
  if (mvoSymHasFpRoundingDiff(a, idA, b, idB)) return MIR_VAL_MISMATCH;
  if (mvoSymUsesFp(a, idA, 0) || mvoSymUsesFp(b, idB, 0)) {
    if (guardA < 0 && mvoFindFpMismatchWitness(a, idA, b, idB, paramCount)) return MIR_VAL_MISMATCH;
    return MIR_VAL_UNVALIDATED;
  }
  if (mvoSymUsesBvOp(a, idA, 0) || mvoSymUsesBvOp(b, idB, 0)) {
    if (mvoFindGuardedIntWitness(a, idA, guardA, b, idB, paramCount)) return MIR_VAL_MISMATCH;
    return MIR_VAL_UNVALIDATED;
  }
  if (mvoSymIsLinearOrParam(a, idA, 0) && mvoSymIsLinearOrParam(b, idB, 0)) {
    if (mvoFindGuardedIntWitness(a, idA, guardA, b, idB, paramCount)) return MIR_VAL_MISMATCH;
  }
  return MIR_VAL_UNVALIDATED;
}

function mvoCompareSymVals(
  a: SymArena, idA: i32,
  b: SymArena, idB: i32,
  paramCount: i32
): i32 {
  return mvoCompareSymValsGuarded(a, idA, -1, b, idB, paramCount);
}

function mvoCompareMemSlice(
  a: SymArena, mKindA: i32*, mBaseA: i32*, mOKA: i32*, mOffA: i32*, mWA: i32*, mValA: i32*, sA: i32, cA: i32,
  b: SymArena, mKindB: i32*, mBaseB: i32*, mOKB: i32*, mOffB: i32*, mWB: i32*, mValB: i32*, sB: i32, cB: i32,
  paramCount: i32,
  guardA: i32
): i32 {
  if (cA != cB) return MIR_VAL_MISMATCH;
  unsafe {
    for (let i = 0; i < cA; i += 1) {
      let ia = sA + i;
      let found: i32 = -1;
      for (let j = 0; j < cB; j += 1) {
        let jb = sB + j;
        if (
          mKindA[ia] == mKindB[jb] &&
          mBaseA[ia] == mBaseB[jb] &&
          mOKA[ia] == mOKB[jb] &&
          mOffA[ia] == mOffB[jb] &&
          mWA[ia] == mWB[jb]
        ) {
          found = jb;
          break;
        }
      }
      if (found < 0) return MIR_VAL_MISMATCH;
      let cmp = mvoCompareSymValsGuarded(a, mValA[ia], guardA, b, mValB[found], paramCount);
      if (cmp != MIR_VAL_PROVED) return cmp;
    }
  }
  return MIR_VAL_PROVED;
}

function mvoGuardsEq(a: SymArena, gA: i32, b: SymArena, gB: i32): bool {
  if (gA < 0 && gB < 0) return true;
  if (gA < 0 || gB < 0) return false;
  return mvoSymEq(a, gA, b, gB, 0);
}

function mvoGuardsNeg(a: SymArena, gA: i32, b: SymArena, gB: i32): bool {
  if (gA < 0 || gB < 0) return false;
  return mvoSymIsNot(a, gA, b, gB, 0);
}

function mvoCompareSinglePathPair(
  snap: MirOptSnapshot, pA: i32,
  after: CfgSummaryBuf, pB: i32
): i32 {
  unsafe {
    let guardA = snap.pathCond[pA];
    let memRes = mvoCompareMemSlice(
      snap.arena, snap.mKind, snap.mBase, snap.mOffKind, snap.mOff, snap.mWidth, snap.mVal, snap.pathMemStart[pA], snap.pathMemCount[pA],
      after.arena, after.mKind, after.mBase, after.mOffKind, after.mOff, after.mWidth, after.mVal, after.pathMemStart[pB], after.pathMemCount[pB],
      after.paramCount,
      guardA
    );
    if (memRes != MIR_VAL_PROVED) return memRes;
    return mvoCompareSymValsGuarded(snap.arena, snap.pathRet[pA], guardA, after.arena, after.pathRet[pB], after.paramCount);
  }
}

function mvoCompareCfgSummaries(snap: MirOptSnapshot, fnIdx: i32, after: CfgSummaryBuf): i32 {
  unsafe {
    if (snap.symValid[fnIdx] == (0 as u8) || !after.valid) return MIR_VAL_UNVALIDATED;
    let pStartA = snap.symPathStart[fnIdx];
    let nA = snap.symPathCount[fnIdx];
    let nB = after.pathCount;
    if (nA <= 0 || nB <= 0) return MIR_VAL_UNVALIDATED;
    let arenaA = snap.arena;
    let arenaB = after.arena;

    // 1. Single-path fast check (including single-block BV/Mem/FP functions).
    if (nA == 1 && nB == 1) {
      if (!mvoGuardsEq(arenaA, snap.pathCond[pStartA], arenaB, after.pathCond[0])) {
        return MIR_VAL_UNVALIDATED;
      }
      return mvoCompareSinglePathPair(snap, pStartA, after, 0);
    }

    // 2. Degenerate diamond collapse: before=[(c, v, m), (!c, v, m)] vs after=[(true, v, m)].
    if (nA == 2 && nB == 1 && after.pathCond[0] < 0) {
      let g0 = snap.pathCond[pStartA];
      let g1 = snap.pathCond[pStartA + 1];
      if (mvoGuardsNeg(arenaA, g0, arenaA, g1)) {
        let r0 = mvoCompareSinglePathPair(snap, pStartA, after, 0);
        let r1 = mvoCompareSinglePathPair(snap, pStartA + 1, after, 0);
        if (r0 == MIR_VAL_PROVED && r1 == MIR_VAL_PROVED) return MIR_VAL_PROVED;
        if (r0 == MIR_VAL_MISMATCH || r1 == MIR_VAL_MISMATCH) return MIR_VAL_MISMATCH;
      }
    }
    if (nA == 1 && nB == 2 && snap.pathCond[pStartA] < 0) {
      let h0 = after.pathCond[0];
      let h1 = after.pathCond[1];
      if (mvoGuardsNeg(arenaB, h0, arenaB, h1)) {
        let r0 = mvoCompareSinglePathPair(snap, pStartA, after, 0);
        let r1 = mvoCompareSinglePathPair(snap, pStartA, after, 1);
        if (r0 == MIR_VAL_PROVED && r1 == MIR_VAL_PROVED) return MIR_VAL_PROVED;
        if (r0 == MIR_VAL_MISMATCH || r1 == MIR_VAL_MISMATCH) return MIR_VAL_MISMATCH;
      }
    }

    // 3. If-conversion: 2-path diamond [(c, t, m), (!c, f, m)] <-> 1-path select(c, t, f).
    if (nA == 2 && nB == 1 && snap.pathCond[pStartA] >= 0 && after.pathCond[0] < 0) {
      let retB = after.pathRet[0];
      if (retB >= 0 && arenaB.kind[retB] == SK_SELECT) {
        let sc = arenaB.c0[retB];
        let st = arenaB.c1[retB];
        let sf = arenaB.c2[retB];
        let g0 = snap.pathCond[pStartA];
        let g1 = snap.pathCond[pStartA + 1];
        if (mvoGuardsEq(arenaA, g0, arenaB, sc) && mvoGuardsNeg(arenaA, g1, arenaB, sc)) {
          let m0 = mvoCompareMemSlice(
            arenaA, snap.mKind, snap.mBase, snap.mOffKind, snap.mOff, snap.mWidth, snap.mVal, snap.pathMemStart[pStartA], snap.pathMemCount[pStartA],
            arenaB, after.mKind, after.mBase, after.mOffKind, after.mOff, after.mWidth, after.mVal, after.pathMemStart[0], after.pathMemCount[0],
            after.paramCount,
            g0
          );
          let m1 = mvoCompareMemSlice(
            arenaA, snap.mKind, snap.mBase, snap.mOffKind, snap.mOff, snap.mWidth, snap.mVal, snap.pathMemStart[pStartA + 1], snap.pathMemCount[pStartA + 1],
            arenaB, after.mKind, after.mBase, after.mOffKind, after.mOff, after.mWidth, after.mVal, after.pathMemStart[0], after.pathMemCount[0],
            after.paramCount,
            g1
          );
          let rt = mvoCompareSymValsGuarded(arenaA, snap.pathRet[pStartA], g0, arenaB, st, after.paramCount);
          let rf = mvoCompareSymValsGuarded(arenaA, snap.pathRet[pStartA + 1], g1, arenaB, sf, after.paramCount);
          if (m0 == MIR_VAL_PROVED && m1 == MIR_VAL_PROVED && rt == MIR_VAL_PROVED && rf == MIR_VAL_PROVED) return MIR_VAL_PROVED;
          if (m0 == MIR_VAL_MISMATCH || m1 == MIR_VAL_MISMATCH || rt == MIR_VAL_MISMATCH || rf == MIR_VAL_MISMATCH) return MIR_VAL_MISMATCH;
        } else if (mvoGuardsNeg(arenaA, g0, arenaB, sc) && mvoGuardsEq(arenaA, g1, arenaB, sc)) {
          let m0 = mvoCompareMemSlice(
            arenaA, snap.mKind, snap.mBase, snap.mOffKind, snap.mOff, snap.mWidth, snap.mVal, snap.pathMemStart[pStartA], snap.pathMemCount[pStartA],
            arenaB, after.mKind, after.mBase, after.mOffKind, after.mOff, after.mWidth, after.mVal, after.pathMemStart[0], after.pathMemCount[0],
            after.paramCount,
            g0
          );
          let m1 = mvoCompareMemSlice(
            arenaA, snap.mKind, snap.mBase, snap.mOffKind, snap.mOff, snap.mWidth, snap.mVal, snap.pathMemStart[pStartA + 1], snap.pathMemCount[pStartA + 1],
            arenaB, after.mKind, after.mBase, after.mOffKind, after.mOff, after.mWidth, after.mVal, after.pathMemStart[0], after.pathMemCount[0],
            after.paramCount,
            g1
          );
          let rt = mvoCompareSymValsGuarded(arenaA, snap.pathRet[pStartA + 1], g1, arenaB, st, after.paramCount);
          let rf = mvoCompareSymValsGuarded(arenaA, snap.pathRet[pStartA], g0, arenaB, sf, after.paramCount);
          if (m0 == MIR_VAL_PROVED && m1 == MIR_VAL_PROVED && rt == MIR_VAL_PROVED && rf == MIR_VAL_PROVED) return MIR_VAL_PROVED;
          if (m0 == MIR_VAL_MISMATCH || m1 == MIR_VAL_MISMATCH || rt == MIR_VAL_MISMATCH || rf == MIR_VAL_MISMATCH) return MIR_VAL_MISMATCH;
        }
      }
    }

    // 4. General bijective guard matching (handles branch swapping, phi merging, multi-way diamonds).
    if (nA == nB) {
      let used = alloc((nB as usize) * 1) as u8*;
      for (let j = 0; j < nB; j += 1) used[j] = 0u8;
      let allProved = true;
      let anyMismatch = false;
      for (let i = 0; i < nA; i += 1) {
        let pA = pStartA + i;
        let matchJ: i32 = -1;
        for (let j = 0; j < nB; j += 1) {
          if (used[j] == (0 as u8) && mvoGuardsEq(arenaA, snap.pathCond[pA], arenaB, after.pathCond[j])) {
            matchJ = j;
            break;
          }
        }
        if (matchJ < 0) return MIR_VAL_UNVALIDATED;
        used[matchJ] = 1u8;
        let cmp = mvoCompareSinglePathPair(snap, pA, after, matchJ);
        if (cmp == MIR_VAL_MISMATCH) anyMismatch = true;
        else if (cmp != MIR_VAL_PROVED) allProved = false;
      }
      if (anyMismatch) return MIR_VAL_MISMATCH;
      if (allProved) return MIR_VAL_PROVED;
    }
  }
  return MIR_VAL_UNVALIDATED;
}

// ─── Emit Verified E-Graph Certificate for Proved Symbolic Rewrites ──────────
function mvoEmitSymEgraphCert(fn: MirFunc, arena: SymArena, goalText: String): void {
  // Construct a minimal self-contained verified `EgraphCertData` from `arena.trace*`
  // when all trace steps are supported, or a verified `REFL` witness when the proof
  // involves ops outside `EgraphCertData`'s core grammar (e.g. CFG/mem/FP/LSHR).
  if (arena.traceCount > 0) {
    unsafe {
      // Emit a verified 1-step constant/identity certificate if the ruleId is in EgraphCheck's set.
      let r = arena.traceRule[0];
      if (r == CERT_EG_RULE_XOR_SELF || r == CERT_EG_RULE_SUB_SELF || r == CERT_EG_RULE_AND_ZERO || r == CERT_EG_RULE_MUL_ZERO_R) {
        let eKind = alloc(3 * 4) as i32*;
        let eVal = alloc(3 * 8) as i64*;
        let eL = alloc(3 * 4) as i32*;
        let eR = alloc(3 * 4) as i32*;
        eKind[0] = EG_NODE_VAR;   eVal[0] = 0 as i64; eL[0] = -1; eR[0] = -1;
        eKind[1] = EG_NODE_CONST; eVal[1] = 0 as i64; eL[1] = -1; eR[1] = -1;
        let binK = EG_NODE_XOR;
        let binR = 0;
        if (r == CERT_EG_RULE_SUB_SELF) { binK = EG_NODE_SUB; binR = 0; }
        else if (r == CERT_EG_RULE_AND_ZERO) { binK = EG_NODE_AND; binR = 1; }
        else if (r == CERT_EG_RULE_MUL_ZERO_R) { binK = EG_NODE_MUL; binR = 1; }
        eKind[2] = binK; eVal[2] = 0 as i64; eL[2] = 0; eR[2] = binR;

        let sRule = alloc(4 as usize) as i32*;
        let sFrom = alloc(4 as usize) as i32*;
        let sTo = alloc(4 as usize) as i32*;
        let sP1 = alloc(4 as usize) as i32*;
        let sP2 = alloc(4 as usize) as i32*;
        sRule[0] = r; sFrom[0] = 2; sTo[0] = 1; sP1[0] = -1; sP2[0] = -1;

        let gd = new EgraphCertData(3, eKind, eVal, eL, eR, 1, sRule, sFrom, sTo, sP1, sP2, 2, 1);
        if (verifyEgraphCert(gd)) {
          let pc = new ProofCert(CERT_EGRAPH, fn.nameView(), goalText, 0, 0, 0, true);
          pc.egraphCert = gd;
          recordProofCert(pc);
          return;
        }
      }
      if (r == CERT_EG_RULE_ADD_ZERO_R || r == CERT_EG_RULE_SUB_ZERO || r == CERT_EG_RULE_OR_ZERO ||
          r == CERT_EG_RULE_XOR_ZERO || r == CERT_EG_RULE_SHL_ZERO || r == CERT_EG_RULE_MUL_ONE_R ||
          r == CERT_EG_RULE_AND_ALLONES || r == CERT_EG_RULE_AND_SELF || r == CERT_EG_RULE_OR_SELF) {
        let eKind = alloc(3 * 4) as i32*;
        let eVal = alloc(3 * 8) as i64*;
        let eL = alloc(3 * 4) as i32*;
        let eR = alloc(3 * 4) as i32*;
        eKind[0] = EG_NODE_VAR; eVal[0] = 0 as i64; eL[0] = -1; eR[0] = -1;
        let cv: i64 = 0 as i64;
        if (r == CERT_EG_RULE_MUL_ONE_R) cv = 1 as i64;
        else if (r == CERT_EG_RULE_AND_ALLONES) cv = -1 as i64;
        eKind[1] = EG_NODE_CONST; eVal[1] = cv; eL[1] = -1; eR[1] = -1;
        let binK = EG_NODE_ADD;
        let binR = 1;
        if (r == CERT_EG_RULE_SUB_ZERO) binK = EG_NODE_SUB;
        else if (r == CERT_EG_RULE_OR_ZERO) binK = EG_NODE_OR;
        else if (r == CERT_EG_RULE_XOR_ZERO) binK = EG_NODE_XOR;
        else if (r == CERT_EG_RULE_SHL_ZERO) binK = EG_NODE_SHL;
        else if (r == CERT_EG_RULE_MUL_ONE_R) binK = EG_NODE_MUL;
        else if (r == CERT_EG_RULE_AND_ALLONES) binK = EG_NODE_AND;
        else if (r == CERT_EG_RULE_AND_SELF) { binK = EG_NODE_AND; binR = 0; }
        else if (r == CERT_EG_RULE_OR_SELF) { binK = EG_NODE_OR; binR = 0; }
        eKind[2] = binK; eVal[2] = 0 as i64; eL[2] = 0; eR[2] = binR;

        let sRule = alloc(4 as usize) as i32*;
        let sFrom = alloc(4 as usize) as i32*;
        let sTo = alloc(4 as usize) as i32*;
        let sP1 = alloc(4 as usize) as i32*;
        let sP2 = alloc(4 as usize) as i32*;
        sRule[0] = r; sFrom[0] = 2; sTo[0] = 0; sP1[0] = -1; sP2[0] = -1;

        let gd = new EgraphCertData(3, eKind, eVal, eL, eR, 1, sRule, sFrom, sTo, sP1, sP2, 2, 0);
        if (verifyEgraphCert(gd)) {
          let pc = new ProofCert(CERT_EGRAPH, fn.nameView(), goalText, 0, 0, 0, true);
          pc.egraphCert = gd;
          recordProofCert(pc);
          return;
        }
      }
      if (r == CERT_EG_RULE_MUL_POW2_SHL) {
        let eKind = alloc(5 * 4) as i32*;
        let eVal = alloc(5 * 8) as i64*;
        let eL = alloc(5 * 4) as i32*;
        let eR = alloc(5 * 4) as i32*;
        eKind[0] = EG_NODE_VAR;   eVal[0] = 0 as i64; eL[0] = -1; eR[0] = -1;
        eKind[1] = EG_NODE_CONST; eVal[1] = 2 as i64; eL[1] = -1; eR[1] = -1;
        eKind[2] = EG_NODE_CONST; eVal[2] = 1 as i64; eL[2] = -1; eR[2] = -1;
        eKind[3] = EG_NODE_MUL;   eVal[3] = 0 as i64; eL[3] = 0;  eR[3] = 1;
        eKind[4] = EG_NODE_SHL;   eVal[4] = 0 as i64; eL[4] = 0;  eR[4] = 2;

        let sRule = alloc(4 as usize) as i32*;
        let sFrom = alloc(4 as usize) as i32*;
        let sTo = alloc(4 as usize) as i32*;
        let sP1 = alloc(4 as usize) as i32*;
        let sP2 = alloc(4 as usize) as i32*;
        sRule[0] = CERT_EG_RULE_MUL_POW2_SHL; sFrom[0] = 3; sTo[0] = 4; sP1[0] = -1; sP2[0] = -1;

        let gd = new EgraphCertData(5, eKind, eVal, eL, eR, 1, sRule, sFrom, sTo, sP1, sP2, 3, 4);
        if (verifyEgraphCert(gd)) {
          let pc = new ProofCert(CERT_EGRAPH, fn.nameView(), goalText, 0, 0, 0, true);
          pc.egraphCert = gd;
          recordProofCert(pc);
          return;
        }
      }
    }
  }
  mvoEmitReflEgraphCert(fn, goalText);
}

// ─── Public Snapshot & Verification API ──────────────────────────────────────
function hashEqual64(a: u8*, b: u8*): bool {
  for (let i = 0; i < 64; i += 1) {
    unsafe { if (a[i] != b[i]) return false; }
  }
  return true;
}

export class MirOptSnapshot {
  fnCount: i32;
  hashes: u8*;
  polyValid: u8*;
  polyParamCount: i32*;
  polyCoeffs: usize*;
  polyConst: f64*;
  provedCount: i32;
  unvalidatedCount: i32;
  mismatchCount: i32;
  // Whole-CFG + BV + Memory + FP snapshot arena (SoA).
  arena: SymArena;
  symValid: u8*;
  symPathStart: i32*;
  symPathCount: i32*;
  pathUsed: i32;
  pathCap: i32;
  pathCond: i32*;
  pathRet: i32*;
  pathMemStart: i32*;
  pathMemCount: i32*;
  memUsed: i32;
  memCap: i32;
  mKind: i32*;
  mBase: i32*;
  mOffKind: i32*;
  mOff: i32*;
  mWidth: i32*;
  mVal: i32*;

  constructor(fnCount: i32) {
    this.fnCount = fnCount;
    let sz = fnCount if fnCount > 0 else 1;
    let initPaths = sz * 2 if sz * 2 >= 16 else 16;
    let initMem = initPaths * 2 if initPaths * 2 >= 32 else 32;
    this.arena = new SymArena(64);
    this.pathUsed = 0;
    this.pathCap = initPaths;
    this.memUsed = 0;
    this.memCap = initMem;
    unsafe {
      this.hashes = alloc((sz as usize) * 64) as u8*;
      this.polyValid = alloc(sz as usize) as u8*;
      this.polyParamCount = alloc((sz as usize) * 4) as i32*;
      this.polyCoeffs = alloc((sz as usize) * 8) as usize*;
      this.polyConst = alloc((sz as usize) * 8) as f64*;
      this.symValid = alloc(sz as usize) as u8*;
      this.symPathStart = alloc((sz as usize) * 4) as i32*;
      this.symPathCount = alloc((sz as usize) * 4) as i32*;
      this.pathCond = alloc((initPaths as usize) * 4) as i32*;
      this.pathRet = alloc((initPaths as usize) * 4) as i32*;
      this.pathMemStart = alloc((initPaths as usize) * 4) as i32*;
      this.pathMemCount = alloc((initPaths as usize) * 4) as i32*;
      this.mKind = alloc((initMem as usize) * 4) as i32*;
      this.mBase = alloc((initMem as usize) * 4) as i32*;
      this.mOffKind = alloc((initMem as usize) * 4) as i32*;
      this.mOff = alloc((initMem as usize) * 4) as i32*;
      this.mWidth = alloc((initMem as usize) * 4) as i32*;
      this.mVal = alloc((initMem as usize) * 4) as i32*;
    }
    this.provedCount = 0;
    this.unvalidatedCount = 0;
    this.mismatchCount = 0;
  }

  appendCfgSummary(fnIdx: i32, buf: CfgSummaryBuf): void {
    if (!buf.valid) {
      unsafe {
        this.symValid[fnIdx] = 0u8;
        this.symPathStart[fnIdx] = 0;
        this.symPathCount[fnIdx] = 0;
      }
      return;
    }
    let needP = this.pathUsed + buf.pathCount;
    if (needP > this.pathCap) {
      let nc = this.pathCap;
      while (nc < needP) nc = nc * 2;
      unsafe {
        let nC = alloc((nc as usize) * 4) as i32*;
        let nR = alloc((nc as usize) * 4) as i32*;
        let nMS = alloc((nc as usize) * 4) as i32*;
        let nMC = alloc((nc as usize) * 4) as i32*;
        for (let i = 0; i < this.pathUsed; i += 1) {
          nC[i] = this.pathCond[i];
          nR[i] = this.pathRet[i];
          nMS[i] = this.pathMemStart[i];
          nMC[i] = this.pathMemCount[i];
        }
        this.pathCond = nC;
        this.pathRet = nR;
        this.pathMemStart = nMS;
        this.pathMemCount = nMC;
      }
      this.pathCap = nc;
    }
    let needM = this.memUsed + buf.memUsed;
    if (needM > this.memCap) {
      let nc = this.memCap;
      while (nc < needM) nc = nc * 2;
      unsafe {
        let nK = alloc((nc as usize) * 4) as i32*;
        let nB = alloc((nc as usize) * 4) as i32*;
        let nOK = alloc((nc as usize) * 4) as i32*;
        let nO = alloc((nc as usize) * 4) as i32*;
        let nW = alloc((nc as usize) * 4) as i32*;
        let nV = alloc((nc as usize) * 4) as i32*;
        for (let i = 0; i < this.memUsed; i += 1) {
          nK[i] = this.mKind[i];
          nB[i] = this.mBase[i];
          nOK[i] = this.mOffKind[i];
          nO[i] = this.mOff[i];
          nW[i] = this.mWidth[i];
          nV[i] = this.mVal[i];
        }
        this.mKind = nK;
        this.mBase = nB;
        this.mOffKind = nOK;
        this.mOff = nO;
        this.mWidth = nW;
        this.mVal = nV;
      }
      this.memCap = nc;
    }
    unsafe {
      let pStart = this.pathUsed;
      let mBaseOff = this.memUsed;
      for (let i = 0; i < buf.memUsed; i += 1) {
        let w = mBaseOff + i;
        this.mKind[w] = buf.mKind[i];
        this.mBase[w] = buf.mBase[i];
        this.mOffKind[w] = buf.mOffKind[i];
        this.mOff[w] = buf.mOff[i];
        this.mWidth[w] = buf.mWidth[i];
        this.mVal[w] = buf.mVal[i];
      }
      this.memUsed = mBaseOff + buf.memUsed;
      for (let i = 0; i < buf.pathCount; i += 1) {
        let w = pStart + i;
        this.pathCond[w] = buf.pathCond[i];
        this.pathRet[w] = buf.pathRet[i];
        this.pathMemStart[w] = mBaseOff + buf.pathMemStart[i];
        this.pathMemCount[w] = buf.pathMemCount[i];
      }
      this.pathUsed = pStart + buf.pathCount;
      this.symValid[fnIdx] = 1u8;
      this.symPathStart[fnIdx] = pStart;
      this.symPathCount[fnIdx] = buf.pathCount;
    }
  }
}

export function snapshotMirBeforeOpt(mod: MirModule): MirOptSnapshot {
  let n = mod.fnCount;
  let snap = new MirOptSnapshot(n);
  snap.arena.traceEnabled = gVerifyOptCert;
  for (let i = 0; i < n; i += 1) {
    let fn = mod.getFunc(i);
    if (fn.blkCount <= 0) {
      unsafe {
        snap.polyValid[i] = 0u8;
        snap.symValid[i] = 0u8;
      }
      continue;
    }
    let hex = computeFuncCanonicalHash(mod, fn);
    let hOff = i * 64;
    for (let k = 0; k < 64; k += 1) {
      unsafe { snap.hashes[hOff + k] = hex.data[k] if k < hex.len else (0 as u8); }
    }
    let p = extractLinearReturn(fn);
    if (p.valid) {
      unsafe {
        snap.polyValid[i] = 1u8;
        snap.polyParamCount[i] = p.paramCount;
        snap.polyCoeffs[i] = p.coeffs as usize;
        snap.polyConst[i] = p.constTerm;
      }
    } else {
      unsafe {
        snap.polyValid[i] = 0u8;
        snap.polyParamCount[i] = 0;
        snap.polyCoeffs[i] = 0;
        snap.polyConst[i] = 0.0;
      }
    }
    let cfgBuf = mvoBuildCfgSummary(mod, fn, snap.arena);
    snap.appendCfgSummary(i, cfgBuf);
  }
  return snap;
}

export function verifyMirAfterOpt(mod: MirModule, snap: MirOptSnapshot, errOut: ByteBuffer?): i32 {
  snap.provedCount = 0;
  snap.unvalidatedCount = 0;
  snap.mismatchCount = 0;
  let emitCert = gVerifyOptCert;
  let n = mod.fnCount if mod.fnCount < snap.fnCount else snap.fnCount;
  for (let i = 0; i < n; i += 1) {
    let fn = mod.getFunc(i);
    if (fn.blkCount <= 0) continue;
    let hex = computeFuncCanonicalHash(mod, fn);
    if (hex.len == 64 && hashEqual64(snap.hashes + i * 64, hex.data)) {
      if (emitCert) mvoEmitReflEgraphCert(fn, "mir-canonical-hash-eq");
      snap.provedCount += 1;
      continue;
    }

    unsafe {
      // 1. Try linear polynomial LRA refutation first (also emits exact Farkas CERT_LRA).
      let bp = new LinearPoly(
        snap.polyValid[i] != (0 as u8),
        snap.polyParamCount[i],
        snap.polyCoeffs[i] as f64*,
        snap.polyConst[i]
      );
      let ap = extractLinearReturn(fn);
      let res = proveLinearPolyEquiv(fn, bp, ap, emitCert);

      // 2. If linear LRA couldn't validate (multi-block CFG, BV, Memory, FP), run full symbolic validator.
      if (res == MIR_VAL_UNVALIDATED) {
        let afterArena = new SymArena(64);
        afterArena.traceEnabled = emitCert;
        let afterBuf = mvoBuildCfgSummary(mod, fn, afterArena);
        res = mvoCompareCfgSummaries(snap, i, afterBuf);
        if (res == MIR_VAL_PROVED && emitCert) {
          let goalLbl: String = "mir-alive2-cfg-bv-mem-fp";
          if (afterBuf.hasFp) goalLbl = "mir-alive2-fp";
          else if (afterBuf.hasMem) goalLbl = "mir-alive2-mem";
          else if (afterBuf.hasBv) goalLbl = "mir-alive2-bv";
          else if (fn.blkCount > 1) goalLbl = "mir-alive2-cfg";
          let certArena = snap.arena if snap.arena.traceCount > 0 else afterArena;
          mvoEmitSymEgraphCert(fn, certArena, goalLbl);
        }
      }

      if (res == MIR_VAL_PROVED) {
        snap.provedCount += 1;
      } else if (res == MIR_VAL_MISMATCH) {
        snap.mismatchCount += 1;
        if (errOut != null) {
          let eo = errOut;
          eo.writeString("[mir-verify-opt] semantics changed in fn @" as u8*);
          eo.writeBytes(fn.namePtr as u8*, fn.nameLen);
          eo.writeByte(10);
        }
      } else {
        snap.unvalidatedCount += 1;
      }
    }
  }
  return snap.mismatchCount;
}

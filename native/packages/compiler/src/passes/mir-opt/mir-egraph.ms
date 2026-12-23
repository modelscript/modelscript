// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-Memory Equality Saturation E-Graph MIR Optimizer.
// Runs intra-block equality saturation using `@modelscript/std/graph/rewrite`
// with Pool-1 scratch allocation, strict safety guards (IEEE-754, OVF_TRAP,
// signed div/rem, IF_VOLATILE, IF_CONST_TIME, SEC_SECRET), target-aware cost
// extraction, and optional rewrite-trace recording for Wave 4D CERT_EGRAPH.
import {
  EG_ADD,
  EG_AND,
  EG_ASHR,
  EG_BITNOT,
  EG_CONST,
  EG_FADD,
  EG_FDIV,
  EG_FMA,
  EG_FMUL,
  EG_FNEG,
  EG_FSUB,
  EG_LSHR,
  EG_MUL,
  EG_NEG,
  EG_OR,
  EG_SDIV,
  EG_SHL,
  EG_SREM,
  EG_SUB,
  EG_UDIV,
  EG_UREM,
  EG_VAR,
  EG_XOR,
  EGraph,
  egraphAddTagged,
  egraphClassFindConstTagged,
  egraphClassHasConstTagged,
  egraphFind,
  egraphHashNode64,
  egraphNewScratch,
  egraphRebuild,
  egraphReset,
  egraphUnion,
} from "@modelscript/std/graph/rewrite";
import { alloc, scratchAllocPool, scratchMark, scratchMarkPool, scratchReset, scratchResetPool } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { bitsToF64, f64ToBits } from "../../ir/mir-builder";
import {
  IF_CONST_TIME,
  instIsVolatile,
  instOvfMode,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BITNOT,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FDIV,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  OVF_TRAP,
} from "../../ir/mir-types";
import { mirComputeSecretTaint, mirInitValMap, mirReplaceAllUses, mirUnlinkInst } from "./mir-opt-util";

// ─── Target Cost Models ──────────────────────────────────────────────────────
export const EGRAPH_COST_X64: i32 = 0;
export const EGRAPH_COST_WASM: i32 = 1;
export const EGRAPH_COST_C23: i32 = 2;
export const EGRAPH_COST_WGSL: i32 = 3;

// ─── Saturation Budgets ──────────────────────────────────────────────────────
const EGRAPH_MAX_NODES: i32 = 1024;
const EGRAPH_MAX_ITERS: i32 = 4;
const EGRAPH_COST_INF: i32 = 1000000;

// ─── Rewrite Rule IDs (Wave 4D Lean 4 CERT_EGRAPH trace vocabulary) ──────────
export const EG_RULE_NONE: i32 = 0;
export const EG_RULE_ADD_ZERO_R: i32 = 1;
export const EG_RULE_ADD_ZERO_L: i32 = 2;
export const EG_RULE_SUB_ZERO: i32 = 3;
export const EG_RULE_SUB_SELF: i32 = 4;
export const EG_RULE_MUL_ONE_R: i32 = 5;
export const EG_RULE_MUL_ONE_L: i32 = 6;
export const EG_RULE_MUL_ZERO_R: i32 = 7;
export const EG_RULE_MUL_ZERO_L: i32 = 8;
export const EG_RULE_DIV_ONE: i32 = 9;
export const EG_RULE_AND_ZERO: i32 = 10;
export const EG_RULE_OR_ZERO: i32 = 11;
export const EG_RULE_XOR_ZERO: i32 = 12;
export const EG_RULE_XOR_SELF: i32 = 13;
export const EG_RULE_AND_SELF: i32 = 14;
export const EG_RULE_OR_SELF: i32 = 15;
export const EG_RULE_SHL_ZERO: i32 = 16;
export const EG_RULE_SHR_ZERO: i32 = 17;
export const EG_RULE_AND_ALLONES: i32 = 18;
export const EG_RULE_MUL_POW2_SHL: i32 = 19;
export const EG_RULE_MUL_TWO_ADD: i32 = 20;
export const EG_RULE_UDIV_POW2_LSHR: i32 = 21;
export const EG_RULE_UREM_POW2_AND: i32 = 22;
export const EG_RULE_CONST_FOLD: i32 = 23;
export const EG_RULE_COMM_CANON: i32 = 24;
export const EG_RULE_ASSOC_ADD: i32 = 25;
export const EG_RULE_ASSOC_MUL: i32 = 26;
export const EG_RULE_NEG_NEG: i32 = 27;
export const EG_RULE_NOT_NOT: i32 = 28;
export const EG_RULE_FMA_FUSE: i32 = 29;
export const EG_RULE_FADD_ZERO: i32 = 30;
export const EG_RULE_FSUB_ZERO: i32 = 31;
export const EG_RULE_FMUL_ONE: i32 = 32;
export const EG_RULE_FDIV_ONE: i32 = 33;
export const EG_RULE_FSUB_SELF: i32 = 34;
export const EG_RULE_FMUL_ZERO: i32 = 35;
export const EG_RULE_UREM_ONE: i32 = 36;

// ─── Trace Buffer API (Wave 4D CERT_EGRAPH Foundation) ───────────────────────
export const EGRAPH_TRACE_MAX: i32 = 4096;

let gEgraphCostTarget: i32 = EGRAPH_COST_WASM;
let gEgraphTraceEnabled: bool = false;
let gEgraphTraceCount: i32 = 0;
let gEgraphTraceRules: i32* = 0 as i32*;
let gEgraphTraceBefore: u64* = 0 as u64*;
let gEgraphTraceAfter: u64* = 0 as u64*;
let gEgraphRewriteCount: i32 = 0;

export function setEgraphCostTarget(target: i32): void {
  if (target >= EGRAPH_COST_X64 && target <= EGRAPH_COST_WGSL) {
    gEgraphCostTarget = target;
  }
}

export function getEgraphCostTarget(): i32 {
  return gEgraphCostTarget;
}

export function setEgraphTrace(enabled: bool): void {
  gEgraphTraceEnabled = enabled;
}

export function isEgraphTrace(): bool {
  return gEgraphTraceEnabled;
}

export function clearEgraphTrace(): void {
  gEgraphTraceCount = 0;
}

export function getEgraphTraceCount(): i32 {
  return gEgraphTraceCount;
}

export function getEgraphTraceRuleId(idx: i32): i32 {
  if (idx < 0 || idx >= gEgraphTraceCount || (gEgraphTraceRules as usize) == 0) return EG_RULE_NONE;
  unsafe {
    return gEgraphTraceRules[idx];
  }
}

export function getEgraphTraceBeforeHash(idx: i32): u64 {
  if (idx < 0 || idx >= gEgraphTraceCount || (gEgraphTraceBefore as usize) == 0) return 0u64;
  unsafe {
    return gEgraphTraceBefore[idx];
  }
}

export function getEgraphTraceAfterHash(idx: i32): u64 {
  if (idx < 0 || idx >= gEgraphTraceCount || (gEgraphTraceAfter as usize) == 0) return 0u64;
  unsafe {
    return gEgraphTraceAfter[idx];
  }
}

export function getEgraphRewriteCount(): i32 {
  return gEgraphRewriteCount;
}

function recordTrace(ruleId: i32, beforeHash: u64, afterHash: u64): void {
  if (!gEgraphTraceEnabled || gEgraphTraceCount >= EGRAPH_TRACE_MAX) return;
  if ((gEgraphTraceRules as usize) == 0) {
    unsafe { gEgraphTraceRules = alloc((EGRAPH_TRACE_MAX as usize) * 4) as i32*;
    gEgraphTraceBefore = alloc((EGRAPH_TRACE_MAX as usize) * 8) as u64*;
    gEgraphTraceAfter = alloc((EGRAPH_TRACE_MAX as usize) * 8) as u64*; }
  }
  let idx = gEgraphTraceCount;
  unsafe {
    gEgraphTraceRules[idx] = ruleId;
    gEgraphTraceBefore[idx] = beforeHash;
    gEgraphTraceAfter[idx] = afterHash;
  }
  gEgraphTraceCount = idx + 1;
}

// ─── Opcode & Type Helpers ───────────────────────────────────────────────────
function mirOpToEgOp(op: i32): i32 {
  switch (op) {
    case MIR_OP_ADD: return EG_ADD;
    case MIR_OP_SUB: return EG_SUB;
    case MIR_OP_MUL: return EG_MUL;
    case MIR_OP_SDIV: return EG_SDIV;
    case MIR_OP_UDIV: return EG_UDIV;
    case MIR_OP_SREM: return EG_SREM;
    case MIR_OP_UREM: return EG_UREM;
    case MIR_OP_AND: return EG_AND;
    case MIR_OP_OR: return EG_OR;
    case MIR_OP_XOR: return EG_XOR;
    case MIR_OP_SHL: return EG_SHL;
    case MIR_OP_ASHR: return EG_ASHR;
    case MIR_OP_LSHR: return EG_LSHR;
    case MIR_OP_NEG: return EG_NEG;
    case MIR_OP_BITNOT: return EG_BITNOT;
    case MIR_OP_FADD: return EG_FADD;
    case MIR_OP_FSUB: return EG_FSUB;
    case MIR_OP_FMUL: return EG_FMUL;
    case MIR_OP_FDIV: return EG_FDIV;
    case MIR_OP_FNEG: return EG_FNEG;
    case MIR_OP_FMA: return EG_FMA;
    default: return 0;
  }
}

function egOpToMirOp(op: i32): i32 {
  switch (op) {
    case EG_ADD: return MIR_OP_ADD;
    case EG_SUB: return MIR_OP_SUB;
    case EG_MUL: return MIR_OP_MUL;
    case EG_SDIV: return MIR_OP_SDIV;
    case EG_UDIV: return MIR_OP_UDIV;
    case EG_SREM: return MIR_OP_SREM;
    case EG_UREM: return MIR_OP_UREM;
    case EG_AND: return MIR_OP_AND;
    case EG_OR: return MIR_OP_OR;
    case EG_XOR: return MIR_OP_XOR;
    case EG_SHL: return MIR_OP_SHL;
    case EG_ASHR: return MIR_OP_ASHR;
    case EG_LSHR: return MIR_OP_LSHR;
    case EG_NEG: return MIR_OP_NEG;
    case EG_BITNOT: return MIR_OP_BITNOT;
    case EG_FADD: return MIR_OP_FADD;
    case EG_FSUB: return MIR_OP_FSUB;
    case EG_FMUL: return MIR_OP_FMUL;
    case EG_FDIV: return MIR_OP_FDIV;
    case EG_FNEG: return MIR_OP_FNEG;
    case EG_FMA: return MIR_OP_FMA;
    default: return -1;
  }
}

function egOpArity(op: i32): i32 {
  if (op == EG_VAR || op == EG_CONST) return 0;
  if (op == EG_NEG || op == EG_BITNOT || op == EG_FNEG) return 1;
  if (op == EG_FMA) return 3;
  return 2;
}

export function egraphOpCost(op: i32, target: i32): i32 {
  if (op == EG_VAR || op == EG_CONST) return 0;
  if (op == EG_ADD || op == EG_SUB || op == EG_AND || op == EG_OR || op == EG_XOR) return 1;
  if (op == EG_NEG || op == EG_BITNOT || op == EG_FNEG) return 1;
  // SHL/ASHR/LSHR cost 2 so x * 2 -> x + x (cost 1) wins over x << 1 (cost 2),
  // while x * 2^k (k >= 2) -> x << k (cost 2) still beats mul (cost 3..4).
  if (op == EG_SHL || op == EG_ASHR || op == EG_LSHR) return 2;
  if (op == EG_MUL) {
    if (target == EGRAPH_COST_X64 || target == EGRAPH_COST_C23) return 4;
    return 3;
  }
  if (op == EG_SDIV || op == EG_SREM) {
    if (target == EGRAPH_COST_WASM) return 8;
    if (target == EGRAPH_COST_C23) return 10;
    return 12;
  }
  if (op == EG_UDIV || op == EG_UREM) {
    if (target == EGRAPH_COST_WASM || target == EGRAPH_COST_C23) return 8;
    return 10;
  }
  if (op == EG_FADD || op == EG_FSUB) {
    if (target == EGRAPH_COST_WGSL) return 1;
    if (target == EGRAPH_COST_X64) return 3;
    return 2;
  }
  if (op == EG_FMUL) {
    if (target == EGRAPH_COST_WGSL) return 1;
    if (target == EGRAPH_COST_X64) return 4;
    return 3;
  }
  if (op == EG_FDIV) {
    if (target == EGRAPH_COST_WGSL) return 6;
    if (target == EGRAPH_COST_X64) return 10;
    return 8;
  }
  if (op == EG_FMA) {
    if (target == EGRAPH_COST_WGSL) return 1;
    if (target == EGRAPH_COST_X64 || target == EGRAPH_COST_C23) return 4;
    return 5; // WASM lacks native FMA: equal to FMUL(3)+FADD(2), won't fuse unnecessarily
  }
  return 2;
}

function egMaskIntBits(v: i64, bits: i32, signed: bool): i64 {
  if (bits >= 64) return v;
  if (bits == 1) return v & (1 as i64);
  if (bits == 8) {
    let b = v & (0xff as i64);
    if (signed && (b & (0x80 as i64)) != (0 as i64)) return b | (~(0xff as i64));
    return b;
  }
  if (bits == 16) {
    let h = v & (0xffff as i64);
    if (signed && (h & (0x8000 as i64)) != (0 as i64)) return h | (~(0xffff as i64));
    return h;
  }
  let w = v & (0xffffffff as i64);
  if (signed && (w & (0x80000000 as i64)) != (0 as i64)) return w | ((0xffffffff00000000 as u64) as i64);
  return w;
}

function egIsAllOnes(v: i64, bits: i32): bool {
  if (bits >= 64) return v == (-1 as i64);
  if (bits == 1) return (v & (1 as i64)) == (1 as i64);
  if (bits == 8) return (v & (0xff as i64)) == (0xff as i64);
  if (bits == 16) return (v & (0xffff as i64)) == (0xffff as i64);
  return (v & (0xffffffff as i64)) == (0xffffffff as i64);
}

function egPosPow2Log(v: i64, maxBits: i32): i32 {
  if (v <= (1 as i64)) return -1;
  if ((v & (v - (1 as i64))) != (0 as i64)) return -1;
  let k = 0;
  let cur = v;
  while (cur > (1 as i64)) {
    cur = cur >> (1 as i64);
    k += 1;
  }
  if (k >= maxBits) return -1;
  return k;
}

function egIsFiniteBits(bits: i64): bool {
  let expMask: u64 = 0x7ff0000000000000 as u64;
  return ((bits as u64) & expMask) != expMask;
}

function egIsScalarInt(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { if (mod.tyKind[ty] != MIR_TY_INT) return false;
  let bits = mod.tyBits[ty];
  return bits == 8 || bits == 16 || bits == 32 || bits == 64; }
}

function egIsScalarFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty];
  return k == MIR_TY_F32 || k == MIR_TY_F64; }
}

function egIsEligibleTy(mod: MirModule, ty: i32): bool {
  return egIsScalarInt(mod, ty) || egIsScalarFloat(mod, ty);
}

function egIsFloatZeroBits(bits: i64): bool {
  return (bits & ((0x7fffffffffffffff as u64) as i64)) == (0 as i64);
}

function egIsFloatOneBits(bits: i64): bool {
  return bits == f64ToBits(1.0);
}

function unionWithTrace(eg: EGraph, a: i32, b: i32, ruleId: i32, hBefore: u64, hAfter: u64): i32 {
  if (a < 0 || b < 0) return 0;
  let u = egraphUnion(eg, a, b);
  if (u != 0) {
    recordTrace(ruleId, hBefore, hAfter);
  }
  return u;
}

// Searches for a child node in e-class `cid` with opcode `targetOp` and tag `ty`.
function findNodeInClassByOp(eg: EGraph, cid: i32, targetOp: i32, ty: i32): i32 {
  let r = egraphFind(eg, cid);
  if (r < 0) return -1;
  let cnt = eg.nodeCount;
  unsafe {
    let nOp = eg.nodeOp;
    let nClass = eg.nodeClass;
    let nFlags = eg.nodeFlags;
    for (let i = 0; i < cnt; i += 1) {
      if (nOp[i] == targetOp && nFlags[i] == ty && egraphFind(eg, nClass[i]) == r) {
        return i;
      }
    }
  }
  return -1;
}

// Evaluates constant binary integer ops exactly for `bits` / `signed`.
function evalConstIntBin(op: i32, v0: i64, v1: i64, bits: i32, signed: bool, outVal: i64*): bool {
  let sv0 = egMaskIntBits(v0, bits, true);
  let sv1 = egMaskIntBits(v1, bits, true);
  let uv0 = egMaskIntBits(v0, bits, false) as u64;
  let uv1 = egMaskIntBits(v1, bits, false) as u64;
  let res: i64 = 0 as i64;
  switch (op) {
    case EG_ADD: res = sv0 + sv1; break;
    case EG_SUB: res = sv0 - sv1; break;
    case EG_MUL: res = sv0 * sv1; break;
    case EG_SDIV:
      if (sv1 == (0 as i64)) return false;
      if (bits == 64 && sv0 == ((0x8000000000000000 as u64) as i64) && sv1 == (-1 as i64)) return false;
      if (bits == 32 && sv0 == (-2147483648 as i64) && sv1 == (-1 as i64)) return false;
      res = sv0 / sv1;
      break;
    case EG_UDIV:
      if (uv1 == (0 as u64)) return false;
      res = (uv0 / uv1) as i64;
      break;
    case EG_SREM:
      if (sv1 == (0 as i64)) return false;
      if (bits == 64 && sv0 == ((0x8000000000000000 as u64) as i64) && sv1 == (-1 as i64)) return false;
      if (bits == 32 && sv0 == (-2147483648 as i64) && sv1 == (-1 as i64)) return false;
      res = sv0 % sv1;
      break;
    case EG_UREM:
      if (uv1 == (0 as u64)) return false;
      res = (uv0 % uv1) as i64;
      break;
    case EG_AND: res = v0 & v1; break;
    case EG_OR: res = v0 | v1; break;
    case EG_XOR: res = v0 ^ v1; break;
    case EG_SHL: res = v0 << (v1 & ((bits - 1) as i64)); break;
    case EG_ASHR: res = sv0 >> (v1 & ((bits - 1) as i64)); break;
    case EG_LSHR: res = (uv0 >> ((v1 & ((bits - 1) as i64)) as u64)) as i64; break;
    default: return false;
  }
  unsafe {
    outVal[0] = egMaskIntBits(res, bits, signed);
  }
  return true;
}

function evalConstFloatBin(op: i32, b0: i64, b1: i64, isF32: bool, outBits: i64*): bool {
  if (!egIsFiniteBits(b0) || !egIsFiniteBits(b1)) return false;
  let fa = bitsToF64(b0);
  let fb = bitsToF64(b1);
  if (op == EG_FDIV && fb == 0.0) return false;
  let res: f64 = 0.0;
  if (op == EG_FADD) res = fa + fb;
  else if (op == EG_FSUB) res = fa - fb;
  else if (op == EG_FMUL) res = fa * fb;
  else if (op == EG_FDIV) res = fa / fb;
  else return false;
  if (isF32) res = (res as f32) as f64;
  let rb = f64ToBits(res);
  if (!egIsFiniteBits(rb)) return false;
  unsafe {
    outBits[0] = rb;
  }
  return true;
}

// Runs bounded equality saturation on the block e-graph.
@alloc(ManualScratch)
function saturateBlockEgraph(mod: MirModule, eg: EGraph, fastMath: bool): i32 {
  let totalUnions = 0;
  let iters = 0;
  unsafe { let tmpBuf = scratchAllocPool(1, 24) as i64*;
  let oneF64Bits = f64ToBits(1.0);
  let zeroF64Bits = f64ToBits(0.0);

  while (iters < EGRAPH_MAX_ITERS) {
    let changed = 0;
    let cnt = eg.nodeCount;
    for (let i = 0; i < cnt; i += 1) {
      let op = 0;
      let c0 = -1;
      let c1 = -1;
      let c2 = -1;
      let ty = 0;
      let ec = -1;
      let imm: i64 = 0 as i64;
      unsafe {
        op = eg.nodeOp[i];
        c0 = eg.nodeC0[i];
        c1 = eg.nodeC1[i];
        c2 = eg.nodeC2[i];
        ty = eg.nodeFlags[i];
        ec = egraphFind(eg, eg.nodeClass[i]);
        imm = eg.nodeImm[i];
      }
      if (op == EG_VAR || op == EG_CONST || ec < 0) continue;
      let hBefore = egraphHashNode64(op, c0, c1, c2, imm, ty);
      let isInt = egIsScalarInt(mod, ty);
      let isFlt = egIsScalarFloat(mod, ty);
      let canAdd = eg.nodeCount < (eg.maxNodes - 8);

      if (isInt) {
        let bits = mod.tyBits[ty];
        let signed = mod.tyLenOrRank[ty] != 0;
        let r0 = egraphFind(eg, c0);
        let r1 = egraphFind(eg, c1);

        // Unary integer rules
        if (op == EG_NEG) {
          let innerIdx = findNodeInClassByOp(eg, r0, EG_NEG, ty);
          if (innerIdx >= 0) {
            let x = -1;
            unsafe { x = eg.nodeC0[innerIdx]; }
            changed += unionWithTrace(eg, ec, x, EG_RULE_NEG_NEG, hBefore, egraphHashNode64(EG_VAR, x, -1, -1, 0 as i64, ty));
          }
          if (canAdd) {
            let hasC0 = egraphClassFindConstTagged(eg, r0, ty, tmpBuf);
            if (hasC0) {
              let v0: i64 = 0 as i64;
              unsafe { v0 = tmpBuf[0]; }
              let fv = egMaskIntBits(-v0, bits, signed);
              let fc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, fv, ty);
              changed += unionWithTrace(eg, ec, fc, EG_RULE_CONST_FOLD, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, fv, ty));
            }
          }
          continue;
        }
        if (op == EG_BITNOT) {
          let innerIdx = findNodeInClassByOp(eg, r0, EG_BITNOT, ty);
          if (innerIdx >= 0) {
            let x = -1;
            unsafe { x = eg.nodeC0[innerIdx]; }
            changed += unionWithTrace(eg, ec, x, EG_RULE_NOT_NOT, hBefore, egraphHashNode64(EG_VAR, x, -1, -1, 0 as i64, ty));
          }
          if (canAdd) {
            let hasC0 = egraphClassFindConstTagged(eg, r0, ty, tmpBuf);
            if (hasC0) {
              let v0: i64 = 0 as i64;
              unsafe { v0 = tmpBuf[0]; }
              let fv = egMaskIntBits(~v0, bits, signed);
              let fc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, fv, ty);
              changed += unionWithTrace(eg, ec, fc, EG_RULE_CONST_FOLD, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, fv, ty));
            }
          }
          continue;
        }

        // Binary integer constant lookup
        let hasC0 = false;
        let hasC1 = false;
        let v0: i64 = 0 as i64;
        let v1: i64 = 0 as i64;
        let tmp1 = ((tmpBuf as usize) + 8) as i64*;
        let tmp2 = ((tmpBuf as usize) + 16) as i64*;
        unsafe {
          hasC0 = egraphClassFindConstTagged(eg, r0, ty, tmpBuf);
          if (hasC0) v0 = tmpBuf[0];
          hasC1 = egraphClassFindConstTagged(eg, r1, ty, tmp1);
          if (hasC1) v1 = tmp1[0];
        }

        // Constant folding
        if (hasC0 && hasC1 && canAdd) {
          let okFold = false;
          unsafe {
            okFold = evalConstIntBin(op, v0, v1, bits, signed, tmp2);
          }
          if (okFold) {
            let fval: i64 = 0 as i64;
            unsafe { fval = tmp2[0]; }
            let fc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, fval, ty);
            changed += unionWithTrace(eg, ec, fc, EG_RULE_CONST_FOLD, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, fval, ty));
          }
        }

        // Commutativity canonicalization (strict r0 > r1 direction prevents cycles bloat)
        if (
          canAdd &&
          (op == EG_ADD || op == EG_MUL || op == EG_AND || op == EG_OR || op == EG_XOR) &&
          r0 >= 0 && r1 >= 0 && r0 > r1
        ) {
          let sw = egraphAddTagged(eg, op, r1, r0, -1, 0 as i64, ty);
          changed += unionWithTrace(eg, ec, sw, EG_RULE_COMM_CANON, hBefore, egraphHashNode64(op, r1, r0, -1, 0 as i64, ty));
        }

        if (op == EG_ADD) {
          if (egraphClassHasConstTagged(eg, r1, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_ADD_ZERO_R, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
          if (egraphClassHasConstTagged(eg, r0, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r1, EG_RULE_ADD_ZERO_L, hBefore, egraphHashNode64(EG_VAR, r1, -1, -1, 0 as i64, ty));
          }
          // Associative constant grouping: (x + c1) + c2 -> x + (c1 + c2)
          if (canAdd && hasC1) {
            let innerAdd = findNodeInClassByOp(eg, r0, EG_ADD, ty);
            if (innerAdd >= 0) {
              let ia0 = -1;
              let ia1 = -1;
              unsafe { ia0 = eg.nodeC0[innerAdd]; ia1 = eg.nodeC1[innerAdd]; }
              let ia1IsC = egraphClassFindConstTagged(eg, ia1, ty, tmpBuf);
              if (ia1IsC) {
                let cv1: i64 = 0 as i64;
                unsafe { cv1 = tmpBuf[0]; }
                let sum = egMaskIntBits(cv1 + v1, bits, signed);
                let sc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, sum, ty);
                let re = egraphAddTagged(eg, EG_ADD, ia0, sc, -1, 0 as i64, ty);
                changed += unionWithTrace(eg, ec, re, EG_RULE_ASSOC_ADD, hBefore, egraphHashNode64(EG_ADD, ia0, sc, -1, 0 as i64, ty));
              } else {
                let ia0IsC = egraphClassFindConstTagged(eg, ia0, ty, tmpBuf);
                if (ia0IsC) {
                  let cv1: i64 = 0 as i64;
                  unsafe { cv1 = tmpBuf[0]; }
                  let sum = egMaskIntBits(cv1 + v1, bits, signed);
                  let sc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, sum, ty);
                  let re = egraphAddTagged(eg, EG_ADD, ia1, sc, -1, 0 as i64, ty);
                  changed += unionWithTrace(eg, ec, re, EG_RULE_ASSOC_ADD, hBefore, egraphHashNode64(EG_ADD, ia1, sc, -1, 0 as i64, ty));
                }
              }
            }
          }
        } else if (op == EG_SUB) {
          if (egraphClassHasConstTagged(eg, r1, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_SUB_ZERO, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
          if (r0 >= 0 && r0 == r1 && canAdd) {
            let zc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, 0 as i64, ty);
            changed += unionWithTrace(eg, ec, zc, EG_RULE_SUB_SELF, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, 0 as i64, ty));
          }
        } else if (op == EG_MUL) {
          if (egraphClassHasConstTagged(eg, r1, 1 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_MUL_ONE_R, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
          if (egraphClassHasConstTagged(eg, r0, 1 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r1, EG_RULE_MUL_ONE_L, hBefore, egraphHashNode64(EG_VAR, r1, -1, -1, 0 as i64, ty));
          }
          if (egraphClassHasConstTagged(eg, r1, 0 as i64, ty) && canAdd) {
            let zc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, 0 as i64, ty);
            changed += unionWithTrace(eg, ec, zc, EG_RULE_MUL_ZERO_R, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, 0 as i64, ty));
          }
          if (egraphClassHasConstTagged(eg, r0, 0 as i64, ty) && canAdd) {
            let zc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, 0 as i64, ty);
            changed += unionWithTrace(eg, ec, zc, EG_RULE_MUL_ZERO_L, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, 0 as i64, ty));
          }
          // Strength reduction: x * 2^k -> x << k, and x * 2 -> x + x (exact wrapping int)
          if (canAdd && hasC1) {
            let k = egPosPow2Log(egMaskIntBits(v1, bits, false), bits);
            if (k == 1) {
              let addX = egraphAddTagged(eg, EG_ADD, r0, r0, -1, 0 as i64, ty);
              changed += unionWithTrace(eg, ec, addX, EG_RULE_MUL_TWO_ADD, hBefore, egraphHashNode64(EG_ADD, r0, r0, -1, 0 as i64, ty));
            } else if (k >= 2) {
              let kc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, k as i64, ty);
              let shlN = egraphAddTagged(eg, EG_SHL, r0, kc, -1, 0 as i64, ty);
              changed += unionWithTrace(eg, ec, shlN, EG_RULE_MUL_POW2_SHL, hBefore, egraphHashNode64(EG_SHL, r0, kc, -1, 0 as i64, ty));
            }
            // Associative constant grouping: (x * c1) * c2 -> x * (c1 * c2)
            let innerMul = findNodeInClassByOp(eg, r0, EG_MUL, ty);
            if (innerMul >= 0) {
              let im0 = -1;
              let im1 = -1;
              unsafe { im0 = eg.nodeC0[innerMul]; im1 = eg.nodeC1[innerMul]; }
              let im1IsC = egraphClassFindConstTagged(eg, im1, ty, tmpBuf);
              if (im1IsC) {
                let cv1: i64 = 0 as i64;
                unsafe { cv1 = tmpBuf[0]; }
                let prod = egMaskIntBits(cv1 * v1, bits, signed);
                let pc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, prod, ty);
                let re = egraphAddTagged(eg, EG_MUL, im0, pc, -1, 0 as i64, ty);
                changed += unionWithTrace(eg, ec, re, EG_RULE_ASSOC_MUL, hBefore, egraphHashNode64(EG_MUL, im0, pc, -1, 0 as i64, ty));
              }
            }
          }
          if (canAdd && hasC0) {
            let k = egPosPow2Log(egMaskIntBits(v0, bits, false), bits);
            if (k == 1) {
              let addX = egraphAddTagged(eg, EG_ADD, r1, r1, -1, 0 as i64, ty);
              changed += unionWithTrace(eg, ec, addX, EG_RULE_MUL_TWO_ADD, hBefore, egraphHashNode64(EG_ADD, r1, r1, -1, 0 as i64, ty));
            } else if (k >= 2) {
              let kc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, k as i64, ty);
              let shlN = egraphAddTagged(eg, EG_SHL, r1, kc, -1, 0 as i64, ty);
              changed += unionWithTrace(eg, ec, shlN, EG_RULE_MUL_POW2_SHL, hBefore, egraphHashNode64(EG_SHL, r1, kc, -1, 0 as i64, ty));
            }
          }
        } else if (op == EG_SDIV) {
          // Exact for all signed ints (including INT_MIN / 1). NEVER shift signed div!
          if (egraphClassHasConstTagged(eg, r1, 1 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_DIV_ONE, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
        } else if (op == EG_UDIV) {
          if (egraphClassHasConstTagged(eg, r1, 1 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_DIV_ONE, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          } else if (canAdd && hasC1) {
            let k = egPosPow2Log(egMaskIntBits(v1, bits, false), bits);
            if (k > 0) {
              let kc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, k as i64, ty);
              let lshrN = egraphAddTagged(eg, EG_LSHR, r0, kc, -1, 0 as i64, ty);
              changed += unionWithTrace(eg, ec, lshrN, EG_RULE_UDIV_POW2_LSHR, hBefore, egraphHashNode64(EG_LSHR, r0, kc, -1, 0 as i64, ty));
            }
          }
        } else if (op == EG_UREM) {
          if (canAdd && hasC1) {
            let uval = egMaskIntBits(v1, bits, false);
            if (uval == (1 as i64)) {
              let zc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, 0 as i64, ty);
              changed += unionWithTrace(eg, ec, zc, EG_RULE_UREM_ONE, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, 0 as i64, ty));
            } else {
              let k = egPosPow2Log(uval, bits);
              if (k > 0) {
                let maskVal = ((1 as i64) << (k as i64)) - (1 as i64);
                let mc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, maskVal, ty);
                let andN = egraphAddTagged(eg, EG_AND, r0, mc, -1, 0 as i64, ty);
                changed += unionWithTrace(eg, ec, andN, EG_RULE_UREM_POW2_AND, hBefore, egraphHashNode64(EG_AND, r0, mc, -1, 0 as i64, ty));
              }
            }
          }
        } else if (op == EG_AND) {
          if ((egraphClassHasConstTagged(eg, r1, 0 as i64, ty) || egraphClassHasConstTagged(eg, r0, 0 as i64, ty)) && canAdd) {
            let zc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, 0 as i64, ty);
            changed += unionWithTrace(eg, ec, zc, EG_RULE_AND_ZERO, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, 0 as i64, ty));
          }
          if (hasC1 && egIsAllOnes(v1, bits)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_AND_ALLONES, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
          if (hasC0 && egIsAllOnes(v0, bits)) {
            changed += unionWithTrace(eg, ec, r1, EG_RULE_AND_ALLONES, hBefore, egraphHashNode64(EG_VAR, r1, -1, -1, 0 as i64, ty));
          }
          if (r0 >= 0 && r0 == r1) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_AND_SELF, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
        } else if (op == EG_OR) {
          if (egraphClassHasConstTagged(eg, r1, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_OR_ZERO, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
          if (egraphClassHasConstTagged(eg, r0, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r1, EG_RULE_OR_ZERO, hBefore, egraphHashNode64(EG_VAR, r1, -1, -1, 0 as i64, ty));
          }
          if (r0 >= 0 && r0 == r1) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_OR_SELF, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
        } else if (op == EG_XOR) {
          if (egraphClassHasConstTagged(eg, r1, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_XOR_ZERO, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
          if (egraphClassHasConstTagged(eg, r0, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r1, EG_RULE_XOR_ZERO, hBefore, egraphHashNode64(EG_VAR, r1, -1, -1, 0 as i64, ty));
          }
          if (r0 >= 0 && r0 == r1 && canAdd) {
            let zc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, 0 as i64, ty);
            changed += unionWithTrace(eg, ec, zc, EG_RULE_XOR_SELF, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, 0 as i64, ty));
          }
        } else if (op == EG_SHL) {
          if (egraphClassHasConstTagged(eg, r1, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_SHL_ZERO, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
        } else if (op == EG_ASHR || op == EG_LSHR) {
          if (egraphClassHasConstTagged(eg, r1, 0 as i64, ty)) {
            changed += unionWithTrace(eg, ec, r0, EG_RULE_SHR_ZERO, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
          }
        }
      } else if (isFlt) {
        let isF32 = mod.tyKind[ty] == MIR_TY_F32;
        let r0 = egraphFind(eg, c0);
        let r1 = egraphFind(eg, c1);

        // Double negation is exact in IEEE-754 (flips sign bit twice).
        if (op == EG_FNEG) {
          let innerIdx = findNodeInClassByOp(eg, r0, EG_FNEG, ty);
          if (innerIdx >= 0) {
            let x = -1;
            unsafe { x = eg.nodeC0[innerIdx]; }
            changed += unionWithTrace(eg, ec, x, EG_RULE_NEG_NEG, hBefore, egraphHashNode64(EG_VAR, x, -1, -1, 0 as i64, ty));
          }
          continue;
        }

        let hasC0 = false;
        let hasC1 = false;
        let b0: i64 = 0 as i64;
        let b1: i64 = 0 as i64;
        let ftmp1 = ((tmpBuf as usize) + 8) as i64*;
        let ftmp2 = ((tmpBuf as usize) + 16) as i64*;
        unsafe {
          hasC0 = egraphClassFindConstTagged(eg, r0, ty, tmpBuf);
          if (hasC0) b0 = tmpBuf[0];
          hasC1 = egraphClassFindConstTagged(eg, r1, ty, ftmp1);
          if (hasC1) b1 = ftmp1[0];
        }

        // Exact finite constant folding is always IEEE-754 sound.
        if (hasC0 && hasC1 && canAdd) {
          let okFold = false;
          unsafe {
            okFold = evalConstFloatBin(op, b0, b1, isF32, ftmp2);
          }
          if (okFold) {
            let fb: i64 = 0 as i64;
            unsafe { fb = ftmp2[0]; }
            let fc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, fb, ty);
            changed += unionWithTrace(eg, ec, fc, EG_RULE_CONST_FOLD, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, fb, ty));
          }
        }

        // Non-IEEE FP identities and FMA fusion require --fast-math!
        if (fastMath) {
          if (op == EG_FADD) {
            if (hasC1 && egIsFloatZeroBits(b1)) {
              changed += unionWithTrace(eg, ec, r0, EG_RULE_FADD_ZERO, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
            }
            if (hasC0 && egIsFloatZeroBits(b0)) {
              changed += unionWithTrace(eg, ec, r1, EG_RULE_FADD_ZERO, hBefore, egraphHashNode64(EG_VAR, r1, -1, -1, 0 as i64, ty));
            }
            if (canAdd) {
              let mulL = findNodeInClassByOp(eg, r0, EG_FMUL, ty);
              if (mulL >= 0) {
                let ma = -1;
                let mb = -1;
                unsafe { ma = eg.nodeC0[mulL]; mb = eg.nodeC1[mulL]; }
                let fmaN = egraphAddTagged(eg, EG_FMA, ma, mb, r1, 0 as i64, ty);
                changed += unionWithTrace(eg, ec, fmaN, EG_RULE_FMA_FUSE, hBefore, egraphHashNode64(EG_FMA, ma, mb, r1, 0 as i64, ty));
              }
              let mulR = findNodeInClassByOp(eg, r1, EG_FMUL, ty);
              if (mulR >= 0) {
                let ma = -1;
                let mb = -1;
                unsafe { ma = eg.nodeC0[mulR]; mb = eg.nodeC1[mulR]; }
                let fmaN = egraphAddTagged(eg, EG_FMA, ma, mb, r0, 0 as i64, ty);
                changed += unionWithTrace(eg, ec, fmaN, EG_RULE_FMA_FUSE, hBefore, egraphHashNode64(EG_FMA, ma, mb, r0, 0 as i64, ty));
              }
            }
          } else if (op == EG_FSUB) {
            if (hasC1 && egIsFloatZeroBits(b1)) {
              changed += unionWithTrace(eg, ec, r0, EG_RULE_FSUB_ZERO, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
            }
            if (r0 >= 0 && r0 == r1 && canAdd) {
              let zc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, zeroF64Bits, ty);
              changed += unionWithTrace(eg, ec, zc, EG_RULE_FSUB_SELF, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, zeroF64Bits, ty));
            }
          } else if (op == EG_FMUL) {
            if (hasC1 && egIsFloatOneBits(b1)) {
              changed += unionWithTrace(eg, ec, r0, EG_RULE_FMUL_ONE, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
            }
            if (hasC0 && egIsFloatOneBits(b0)) {
              changed += unionWithTrace(eg, ec, r1, EG_RULE_FMUL_ONE, hBefore, egraphHashNode64(EG_VAR, r1, -1, -1, 0 as i64, ty));
            }
            if (((hasC1 && egIsFloatZeroBits(b1)) || (hasC0 && egIsFloatZeroBits(b0))) && canAdd) {
              let zc = egraphAddTagged(eg, EG_CONST, -1, -1, -1, zeroF64Bits, ty);
              changed += unionWithTrace(eg, ec, zc, EG_RULE_FMUL_ZERO, hBefore, egraphHashNode64(EG_CONST, -1, -1, -1, zeroF64Bits, ty));
            }
          } else if (op == EG_FDIV) {
            if (hasC1 && egIsFloatOneBits(b1)) {
              changed += unionWithTrace(eg, ec, r0, EG_RULE_FDIV_ONE, hBefore, egraphHashNode64(EG_VAR, r0, -1, -1, 0 as i64, ty));
            }
          }
        }
        let _keepOne = oneF64Bits;
        if (_keepOne == (12345 as i64)) return 0;
      }
    }
    changed += egraphRebuild(eg);
    totalUnions += changed;
    iters += 1;
    if (changed == 0) break;
  } }
  return totalUnions;
}

// Emits a fresh MIR_OP_CONST_INT / MIR_OP_CONST_FLOAT immediately before `beforeInst` in `bid`.
function insertConstBefore(fn: MirFunc, bid: i32, beforeInst: i32, ty: i32, isFloat: bool, imm: i64): i32 {
  let cIdx = fn.instCount;
  fn.ensureInstCap(cIdx + 1);
  fn.instCount = cIdx + 1;

  let cVal = fn.valCount;
  fn.ensureValCap(cVal + 1);
  fn.valCount = cVal + 1;

  unsafe {
    fn.valTy[cVal] = ty;
    fn.valDefInst[cVal] = cIdx;
    fn.valDefBlock[cVal] = bid;
    fn.valIsParam[cVal] = 0u8;
    if (fn.hasValMeta != 0) {
      fn.valAliasRegion[cVal] = 0;
      fn.valAddrSpace[cVal] = 0u8;
      fn.valUniformity[cVal] = 0u8;
      fn.valSecLabel[cVal] = 0u8;
      fn.valFlags[cVal] = 0;
    }

    fn.instOp[cIdx] = (MIR_OP_CONST_FLOAT if isFloat else MIR_OP_CONST_INT) as u16;
    fn.instFlags[cIdx] = 0 as u16;
    fn.instTy[cIdx] = ty;
    fn.instDstVal[cIdx] = cVal;
    fn.instArgStart[cIdx] = 0;
    fn.instArgCount[cIdx] = 0 as u16;
    fn.instExtra[cIdx] = 0;
    fn.setInstLocId(cIdx, fn.getInstLocId(beforeInst));
    fn.instImm64[cIdx] = imm;
    fn.instBlockId[cIdx] = bid;

    let prev = fn.instPrev[beforeInst];
    fn.instPrev[cIdx] = prev;
    fn.instNext[cIdx] = beforeInst;
    if (prev >= 0) fn.instNext[prev] = cIdx;
    else fn.blkFirstInst[bid] = cIdx;
    fn.instPrev[beforeInst] = cIdx;
    fn.blkInstCount[bid] += 1;
  }
  return cVal;
}

// Resolves an e-class operand to an existing dominating SSA value (or materializes a const).
function materializeOperand(
  mod: MirModule,
  fn: MirFunc,
  eg: EGraph,
  bid: i32,
  beforeInst: i32,
  cid: i32,
  wantTy: i32,
  availVal: i32*,
  classConstIdx: i32*,
  allowAllocConst: bool
): i32 {
  let r = egraphFind(eg, cid);
  if (r < 0 || r >= eg.classCount) return -1;
  let av = -1;
  unsafe {
    av = availVal[r];
  }
  if (av >= 0 && av < fn.valCount) {
    unsafe {
      if (mod.typeEquals(fn.valTy[av], wantTy)) return av;
    }
  }
  if (!allowAllocConst) return -1;
  let cNodeIdx = -1;
  unsafe {
    cNodeIdx = classConstIdx[r];
  }
  if (cNodeIdx < 0) return -1;
  let cTy = 0;
  let cImm: i64 = 0 as i64;
  unsafe {
    cTy = eg.nodeFlags[cNodeIdx];
    cImm = eg.nodeImm[cNodeIdx];
  }
  if (!mod.typeEquals(cTy, wantTy)) return -1;
  let isFlt = egIsScalarFloat(mod, wantTy);
  let nv = insertConstBefore(fn, bid, beforeInst, wantTy, isFlt, cImm);
  unsafe {
    availVal[r] = nv;
  }
  return nv;
}

function canMaterializeOperand(
  mod: MirModule,
  fn: MirFunc,
  eg: EGraph,
  cid: i32,
  wantTy: i32,
  availVal: i32*,
  classConstIdx: i32*
): bool {
  let r = egraphFind(eg, cid);
  if (r < 0 || r >= eg.classCount) return false;
  let av = -1;
  let cNodeIdx = -1;
  unsafe {
    av = availVal[r];
    cNodeIdx = classConstIdx[r];
  }
  unsafe { if (av >= 0 && av < fn.valCount && mod.typeEquals(fn.valTy[av], wantTy)) return true; }
  if (cNodeIdx >= 0) {
    let cTy = 0;
    unsafe { cTy = eg.nodeFlags[cNodeIdx]; }
    if (mod.typeEquals(cTy, wantTy)) return true;
  }
  return false;
}

@alloc(ManualScratch)
function runEgraphOnBlock(
  mod: MirModule,
  fn: MirFunc,
  eg: EGraph,
  bid: i32,
  fastMath: bool,
  target: i32,
  sec: u8*,
  origVc: i32,
  valToClass: i32*,
  origValCost: i32*,
  valMap: i32*,
  valMapLen: i32
): i32 {
  // Quick scan: skip trivial blocks with fewer than 2 eligible instructions.
  let eligible = 0;
  unsafe { let ii = fn.blkFirstInst[bid];
  while (ii >= 0) {
    let op = 0;
    let flags = 0;
    let ty = 0;
    let dst = -1;
    unsafe {
      op = fn.instOp[ii] as i32;
      flags = fn.instFlags[ii] as i32;
      ty = fn.instTy[ii];
      dst = fn.instDstVal[ii];
    }
    if (
      dst >= 0 &&
      dst < origVc &&
      sec[dst] == 0u8 &&
      !instIsVolatile(flags) &&
      (flags & IF_CONST_TIME) == 0 &&
      egIsEligibleTy(mod, ty) &&
      !(instOvfMode(flags) == OVF_TRAP && (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL))
    ) {
      let egOp = mirOpToEgOp(op);
      if (egOp > 0) eligible += 1;
    }
    unsafe {
      ii = fn.instNext[ii];
    }
  }
  if (eligible == 0) return 0;

  egraphReset(eg);

  // Reset per-block lookup table lazily (only clear entries we touch or all origVc).
  unsafe {
    for (let v = 0; v < origVc; v += 1) {
      valToClass[v] = -1;
      origValCost[v] = 0;
    }
  }

  // Step 1: Intern eligible instructions in program order and record original DAG costs.
  let interned = 0;
  let origInstCnt = fn.instCount;
  ii = fn.blkFirstInst[bid];
  while (ii >= 0) {
    let op = 0;
    let flags = 0;
    let ty = 0;
    let dst = -1;
    let ac = 0;
    let as0 = 0;
    let imm: i64 = 0 as i64;
    unsafe {
      op = fn.instOp[ii] as i32;
      flags = fn.instFlags[ii] as i32;
      ty = fn.instTy[ii];
      dst = fn.instDstVal[ii];
      ac = fn.instArgCount[ii] as i32;
      as0 = fn.instArgStart[ii];
      imm = fn.instImm64[ii];
    }
    if (
      dst >= 0 &&
      dst < origVc &&
      sec[dst] == 0u8 &&
      !instIsVolatile(flags) &&
      (flags & IF_CONST_TIME) == 0 &&
      egIsEligibleTy(mod, ty)
    ) {
      if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT) {
        let cImm = imm;
        if (op == MIR_OP_CONST_INT && egIsScalarInt(mod, ty)) {
          cImm = egMaskIntBits(imm, mod.tyBits[ty], mod.tyLenOrRank[ty] != 0);
        }
        let cid = egraphAddTagged(eg, EG_CONST, -1, -1, -1, cImm, ty);
        if (cid >= 0) {
          unsafe {
            valToClass[dst] = cid;
            origValCost[dst] = 0;
          }
        }
      } else {
        let egOp = mirOpToEgOp(op);
        let isTrap = instOvfMode(flags) == OVF_TRAP && (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL);
        if (egOp > 0 && !isTrap) {
          let arity = egOpArity(egOp);
          if (ac == arity) {
            let c0 = -1;
            let c1 = -1;
            let c2 = -1;
            let oc = egraphOpCost(egOp, target);
            let okArgs = true;
            for (let ai = 0; ai < arity; ai += 1) {
              let av = 0;
              unsafe { av = fn.argPool[as0 + ai]; }
              if (av < 0 || av >= origVc || sec[av] != 0u8 || !mod.typeEquals(fn.valTy[av], ty)) {
                okArgs = false;
                break;
              }
              let childCid = -1;
              unsafe { childCid = valToClass[av]; }
              if (childCid < 0) {
                childCid = egraphAddTagged(eg, EG_VAR, -1, -1, -1, av as i64, ty);
                if (childCid < 0) {
                  okArgs = false;
                  break;
                }
                unsafe {
                  valToClass[av] = childCid;
                  origValCost[av] = 0;
                }
              }
              unsafe { oc += origValCost[av]; }
              if (ai == 0) c0 = childCid;
              else if (ai == 1) c1 = childCid;
              else c2 = childCid;
            }
            if (okArgs) {
              let cid = egraphAddTagged(eg, egOp, c0, c1, c2, 0 as i64, ty);
              if (cid >= 0) {
                unsafe {
                  valToClass[dst] = cid;
                  origValCost[dst] = oc;
                }
                interned += 1;
              }
            }
          }
        }
      }
    }
    unsafe {
      ii = fn.instNext[ii];
    }
  }
  if (interned == 0) return 0;

  // Step 2: Bounded equality saturation.
  let unions = saturateBlockEgraph(mod, eg, fastMath);
  if (unions == 0) return 0;

  // Step 3: Iterative Bellman-Ford minimum-cost extraction (cycle-safe!).
  let cc = eg.classCount;
  let nc = eg.nodeCount;
  let bestCost = scratchAllocPool(1, (cc as usize) * 4) as i32*;
  let bestNode = scratchAllocPool(1, (cc as usize) * 4) as i32*;
  let classConstIdx = scratchAllocPool(1, (cc as usize) * 4) as i32*;
  let availVal = scratchAllocPool(1, (cc as usize) * 4) as i32*;

  unsafe {
    for (let c = 0; c < cc; c += 1) {
      bestCost[c] = EGRAPH_COST_INF;
      bestNode[c] = -1;
      classConstIdx[c] = -1;
      availVal[c] = -1;
    }
    for (let i = 0; i < nc; i += 1) {
      let r = egraphFind(eg, eg.nodeClass[i]);
      if (r < 0) continue;
      let op = eg.nodeOp[i];
      if (op == EG_CONST) {
        bestCost[r] = 0;
        bestNode[r] = i;
        if (classConstIdx[r] < 0) classConstIdx[r] = i;
      } else if (op == EG_VAR) {
        bestCost[r] = 0;
        bestNode[r] = i;
        let varV = eg.nodeImm[i] as i32;
        if (varV >= 0 && varV < origVc && availVal[r] < 0) {
          availVal[r] = varV;
        }
      }
    }
  }

  let relax = 0;
  while (relax < 12) {
    relax += 1;
    let improved = false;
    for (let i = 0; i < nc; i += 1) {
      let op = 0;
      let c0 = -1;
      let c1 = -1;
      let c2 = -1;
      let r = -1;
      unsafe {
        op = eg.nodeOp[i];
        if (op == EG_VAR || op == EG_CONST) continue;
        r = egraphFind(eg, eg.nodeClass[i]);
        c0 = egraphFind(eg, eg.nodeC0[i]);
        c1 = egraphFind(eg, eg.nodeC1[i]);
        c2 = egraphFind(eg, eg.nodeC2[i]);
      }
      if (r < 0) continue;
      let arity = egOpArity(op);
      let cost = egraphOpCost(op, target);
      let ok = true;
      unsafe {
        if (arity >= 1) {
          if (c0 < 0 || bestCost[c0] >= EGRAPH_COST_INF) ok = false;
          else cost += bestCost[c0];
        }
        if (ok && arity >= 2) {
          if (c1 < 0 || bestCost[c1] >= EGRAPH_COST_INF) ok = false;
          else cost += bestCost[c1];
        }
        if (ok && arity >= 3) {
          if (c2 < 0 || bestCost[c2] >= EGRAPH_COST_INF) ok = false;
          else cost += bestCost[c2];
        }
        if (ok && cost < bestCost[r]) {
          bestCost[r] = cost;
          bestNode[r] = i;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }

  // Step 4: Walk block instructions in program order and apply strictly-cheaper rewrites.
  let rewrites = 0;
  ii = fn.blkFirstInst[bid];
  while (ii >= 0 && ii < origInstCnt) {
    let nxt = -1;
    let op = 0;
    let flags = 0;
    let ty = 0;
    let dst = -1;
    let ac = 0;
    let as0 = 0;
    unsafe {
      nxt = fn.instNext[ii];
      op = fn.instOp[ii] as i32;
      flags = fn.instFlags[ii] as i32;
      ty = fn.instTy[ii];
      dst = fn.instDstVal[ii];
      ac = fn.instArgCount[ii] as i32;
      as0 = fn.instArgStart[ii];
    }
    if (
      dst < 0 ||
      dst >= origVc ||
      sec[dst] != 0u8 ||
      instIsVolatile(flags) ||
      (flags & IF_CONST_TIME) != 0 ||
      !egIsEligibleTy(mod, ty)
    ) {
      ii = nxt;
      continue;
    }

    let rawCid = -1;
    unsafe { rawCid = valToClass[dst]; }
    if (rawCid < 0) {
      ii = nxt;
      continue;
    }
    let ec = egraphFind(eg, rawCid);
    if (ec < 0) {
      ii = nxt;
      continue;
    }

    // Constants already have cost 0; just mark `dst` as available for its class.
    if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT) {
      unsafe {
        if (availVal[ec] < 0) availVal[ec] = dst;
      }
      ii = nxt;
      continue;
    }

    let egOp = mirOpToEgOp(op);
    if (egOp <= 0) {
      ii = nxt;
      continue;
    }

    // 4a. Reuse an already-available strictly-dominating SSA value in the same e-class!
    let existing = -1;
    unsafe { existing = availVal[ec]; }
    if (existing >= 0 && existing != dst && existing < origVc && mod.typeEquals(fn.valTy[existing], ty)) {
      if (dst < valMapLen) {
        unsafe { valMap[dst] = existing; }
        mirUnlinkInst(fn, ii);
        rewrites += 1;
        ii = nxt;
        continue;
      }
    }

    // 4b. Fold to constant if the e-class contains a constant of the exact same type.
    let cNodeIdx = -1;
    let oCost = 0;
    let bCost = 0;
    let bNodeIdx = -1;
    unsafe {
      cNodeIdx = classConstIdx[ec];
      oCost = origValCost[dst];
      bCost = bestCost[ec];
      bNodeIdx = bestNode[ec];
    }
    if (cNodeIdx >= 0 && bCost < oCost) {
      let cTy = 0;
      let cImm: i64 = 0 as i64;
      unsafe {
        cTy = eg.nodeFlags[cNodeIdx];
        cImm = eg.nodeImm[cNodeIdx];
      }
      if (mod.typeEquals(cTy, ty)) {
        let isFlt = egIsScalarFloat(mod, ty);
        unsafe {
          fn.instOp[ii] = (MIR_OP_CONST_FLOAT if isFlt else MIR_OP_CONST_INT) as u16;
          fn.instArgCount[ii] = 0 as u16;
          fn.instExtra[ii] = 0;
          fn.instImm64[ii] = cImm;
          if (availVal[ec] < 0) availVal[ec] = dst;
        }
        rewrites += 1;
        ii = nxt;
        continue;
      }
    }

    // 4c. Replace with a strictly cheaper single instruction (e.g., mul->shl, mul2->add, udiv->lshr, urem->and, fadd+fmul->fma).
    if (bNodeIdx >= 0 && bCost < oCost) {
      let nOp = 0;
      let nc0 = -1;
      let nc1 = -1;
      let nc2 = -1;
      let nTy = 0;
      unsafe {
        nOp = eg.nodeOp[bNodeIdx];
        nc0 = egraphFind(eg, eg.nodeC0[bNodeIdx]);
        nc1 = egraphFind(eg, eg.nodeC1[bNodeIdx]);
        nc2 = egraphFind(eg, eg.nodeC2[bNodeIdx]);
        nTy = eg.nodeFlags[bNodeIdx];
      }
      let newMirOp = egOpToMirOp(nOp);
      let newArity = egOpArity(nOp);
      if (newMirOp >= 0 && newArity >= 1 && newArity <= 3 && mod.typeEquals(nTy, ty)) {
        let okMat = true;
        if (newArity >= 1 && !canMaterializeOperand(mod, fn, eg, nc0, ty, availVal, classConstIdx)) okMat = false;
        if (okMat && newArity >= 2 && !canMaterializeOperand(mod, fn, eg, nc1, ty, availVal, classConstIdx)) okMat = false;
        if (okMat && newArity >= 3 && !canMaterializeOperand(mod, fn, eg, nc2, ty, availVal, classConstIdx)) okMat = false;
        if (okMat) {
          let v0 = materializeOperand(mod, fn, eg, bid, ii, nc0, ty, availVal, classConstIdx, true);
          let v1 = materializeOperand(mod, fn, eg, bid, ii, nc1, ty, availVal, classConstIdx, true) if newArity >= 2 else -1;
          let v2 = materializeOperand(mod, fn, eg, bid, ii, nc2, ty, availVal, classConstIdx, true) if newArity >= 3 else -1;
          if (v0 >= 0 && (newArity < 2 || v1 >= 0) && (newArity < 3 || v2 >= 0)) {
            if (newArity <= ac) {
              unsafe {
                fn.instOp[ii] = newMirOp as u16;
                fn.instArgCount[ii] = newArity as u16;
                fn.instExtra[ii] = 0;
                fn.argPool[as0] = v0;
                if (newArity >= 2) fn.argPool[as0 + 1] = v1;
                if (newArity >= 3) fn.argPool[as0 + 2] = v2;
                if (availVal[ec] < 0) availVal[ec] = dst;
              }
              rewrites += 1;
              ii = nxt;
              continue;
            } else {
              let newArgStart = fn.argCount;
              fn.pushArg(v0);
              if (newArity >= 2) fn.pushArg(v1);
              if (newArity >= 3) fn.pushArg(v2);
              unsafe {
                fn.instOp[ii] = newMirOp as u16;
                fn.instArgStart[ii] = newArgStart;
                fn.instArgCount[ii] = newArity as u16;
                fn.instExtra[ii] = 0;
                if (availVal[ec] < 0) availVal[ec] = dst;
              }
              rewrites += 1;
              ii = nxt;
              continue;
            }
          }
        }
      }
    }

    // No rewrite applied: record `dst` as available for its e-class.
    unsafe {
      if (availVal[ec] < 0) availVal[ec] = dst;
    }
    ii = nxt;
  }

  return rewrites; }
}

@alloc(ManualScratch)
export function mirRunEgraph(mod: MirModule, fn: MirFunc, fastMath: bool): i32 {
  if (fn.blkCount <= 0 || fn.valCount <= 0 || fn.usePool1) return 0;
  let pool0Save = scratchMark();
  let pool1Save = scratchMarkPool(1);

  let origVc = fn.valCount;
  let sec = mirComputeSecretTaint(fn);
  let valMap = mirInitValMap(origVc);
  let eg = egraphNewScratch(1, EGRAPH_MAX_NODES);
  unsafe { let valToClass = scratchAllocPool(1, (origVc as usize) * 4) as i32*;
  let origValCost = scratchAllocPool(1, (origVc as usize) * 4) as i32*;
  let target = gEgraphCostTarget;

  let totalRewrites = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let blkPool1 = scratchMarkPool(1);
    totalRewrites += runEgraphOnBlock(
      mod,
      fn,
      eg,
      bi,
      fastMath,
      target,
      sec,
      origVc,
      valToClass,
      origValCost,
      valMap,
      origVc
    );
    scratchResetPool(1, blkPool1);
  }

  if (totalRewrites > 0) {
    // If fresh constants grew fn.valCount, extend valMap with identity entries before mirReplaceAllUses.
    if (fn.valCount > origVc) {
      let curVc = fn.valCount;
      let bigMap = scratchAllocPool(1, ((curVc + 1) as usize) * 4) as i32*;
      unsafe {
        for (let i = 0; i < origVc; i += 1) bigMap[i] = valMap[i];
        for (let i = origVc; i <= curVc; i += 1) bigMap[i] = i;
      }
      mirReplaceAllUses(fn, bigMap);
    } else {
      mirReplaceAllUses(fn, valMap);
    }
    gEgraphRewriteCount += totalRewrites;
  }

  scratchResetPool(1, pool1Save);
  scratchReset(pool0Save);
  return totalRewrites; }
}

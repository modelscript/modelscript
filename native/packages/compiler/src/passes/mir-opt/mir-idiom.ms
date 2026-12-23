// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Idiom Recognition Pass (`mir-idiom.ms`):
//   1. Rotate fusion: `(x << k) | (x >>> (W - k))` (and disjoint `+`, variable
//      and masked variable forms) -> `MIR_OP_BUILTIN` (`BUILTIN_ROTL32/64`,
//      `BUILTIN_ROTR32/64`), preserving `IF_CONST_TIME`.
//   2. Kernighan popcnt loop: `while (v != 0) { v = v & (v - 1); c += 1; }`
//      -> `c_init + BUILTIN_POPCNT32/64(v_init)`.
//   3. Count-trailing-zeros loop: `while (v != 0 && (v & 1) == 0) { v >>>= 1; c += 1; }`
//      -> `c_init + select(v_init != 0, BUILTIN_CTZ32/64(v_init), 0)`.
//   4. Byte-fill loop: `for (i = 0; i < n; i++) ptr[i] = val_u8;`
//      -> guarded `MIR_OP_MEM_FILL(ptr, val, n)`.
// Zero generics, zero closures; Stage-0 bootstrap compatible.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import {
  BUILTIN_CTZ32,
  BUILTIN_CTZ64,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
} from "../../ir/types";
import {
  CAST_BITCAST,
  CAST_PTRTOINT,
  CAST_TRUNC,
  CAST_ZEXT,
  IF_CONST_TIME,
  instIsVolatile,
  instOvfMode,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_ULE,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_BUILTIN,
  MIR_OP_CAST,
  MIR_OP_CONST_INT,
  MIR_OP_COPY,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MUL,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_SHL,
  MIR_OP_STACK_SLOT,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_PTR,
  OVF_WRAP,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TY_MIR_BOOL,
  TY_MIR_I32,
  TY_MIR_VOID,
} from "../../ir/mir-types";
import { mirInitValMap, mirReplaceAllUses } from "./mir-opt-util";

function isInt32Or64Ty(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe {
    return mod.tyKind[ty] == MIR_TY_INT && (mod.tyBits[ty] == 32 || mod.tyBits[ty] == 64);
  }
}

function isInt8Ty(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe {
    return mod.tyKind[ty] == MIR_TY_INT && mod.tyBits[ty] == 8;
  }
}

function intBits(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 32;
  unsafe {
    return mod.tyBits[ty];
  }
}

function followCopies(fn: MirFunc, v: i32): i32 {
  let cur = v;
  let steps = 0;
  while (steps < 16 && cur >= 0 && cur < fn.valCount) {
    unsafe {
      let di = fn.valDefInst[cur];
      if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_COPY || (fn.instArgCount[di] as i32) < 1) break;
      let nxt = fn.argPool[fn.instArgStart[di]];
      if (nxt == cur) break;
      cur = nxt;
    }
    steps += 1;
  }
  return cur;
}

function peelConstCast(fn: MirFunc, v: i32): i32 {
  let cur = v;
  let steps = 0;
  while (steps < 16 && cur >= 0 && cur < fn.valCount) {
    unsafe {
      let di = fn.valDefInst[cur];
      if (di < 0) break;
      let op = fn.instOp[di] as i32;
      if (op == MIR_OP_COPY && (fn.instArgCount[di] as i32) >= 1) {
        let nxt = fn.argPool[fn.instArgStart[di]];
        if (nxt == cur) break;
        cur = nxt;
      } else if (op == MIR_OP_CAST && (fn.instArgCount[di] as i32) >= 1) {
        let ex = fn.instExtra[di];
        if (ex != 0 && ex != 1 && ex != 2) break; // CAST_BITCAST=0, CAST_SEXT=1, CAST_ZEXT=2
        let nxt = fn.argPool[fn.instArgStart[di]];
        if (nxt == cur) break;
        cur = nxt;
      } else {
        break;
      }
    }
    steps += 1;
  }
  return cur;
}

function isConstIntVal(fn: MirFunc, v: i32): bool {
  let cv = peelConstCast(fn, v);
  if (cv < 0 || cv >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[cv];
    return di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT;
  }
}

function getConstIntVal(fn: MirFunc, v: i32): i64 {
  let cv = peelConstCast(fn, v);
  unsafe {
    return fn.instImm64[fn.valDefInst[cv]];
  }
}

function isConstEqMasked(fn: MirFunc, v: i32, expected: i64, bits: i32): bool {
  if (!isConstIntVal(fn, v)) return false;
  let val = getConstIntVal(fn, v);
  if (bits == 32) {
    return ((val as i32) == (expected as i32));
  }
  return val == expected;
}

function getBlockParamPos(fn: MirFunc, blk: i32, v: i32): i32 {
  unsafe {
    let ps = fn.blkParamStart[blk];
    let pc = fn.blkParamCount[blk];
    for (let k = 0; k < pc; k += 1) {
      if (fn.argPool[ps + k] == v) return k;
    }
  }
  return -1;
}

function getEdgeArg(fn: MirFunc, src: i32, dst: i32, idx: i32): i32 {
  unsafe {
    let term = fn.blkTermOp[src];
    if (term == TERM_JMP && fn.blkSucc0[src] == dst) {
      if (idx >= 0 && idx < fn.blkArg0Count[src]) return fn.argPool[fn.blkArg0Start[src] + idx];
      return -1;
    }
    if (term == TERM_BR) {
      if (fn.blkSucc0[src] == dst && idx >= 0 && idx < fn.blkArg0Count[src]) {
        return fn.argPool[fn.blkArg0Start[src] + idx];
      }
      if (fn.blkSucc1[src] == dst && idx >= 0 && idx < fn.blkArg1Count[src]) {
        return fn.argPool[fn.blkArg1Start[src] + idx];
      }
    }
  }
  return -1;
}

function getEdgeArgCount(fn: MirFunc, src: i32, dst: i32): i32 {
  unsafe {
    let term = fn.blkTermOp[src];
    if (term == TERM_JMP && fn.blkSucc0[src] == dst) return fn.blkArg0Count[src];
    if (term == TERM_BR) {
      if (fn.blkSucc0[src] == dst) return fn.blkArg0Count[src];
      if (fn.blkSucc1[src] == dst) return fn.blkArg1Count[src];
    }
  }
  return 0;
}

function getEdgeArgStart(fn: MirFunc, src: i32, dst: i32): i32 {
  unsafe {
    let term = fn.blkTermOp[src];
    if (term == TERM_JMP && fn.blkSucc0[src] == dst) return fn.blkArg0Start[src];
    if (term == TERM_BR) {
      if (fn.blkSucc0[src] == dst) return fn.blkArg0Start[src];
      if (fn.blkSucc1[src] == dst) return fn.blkArg1Start[src];
    }
  }
  return 0;
}

function emitCastIfNeeded(mod: MirModule, bld: MirBuilder, v: i32, srcTy: i32, dstTy: i32): i32 {
  if (mod.typeEquals(srcTy, dstTy)) return v;
  let sb = intBits(mod, srcTy);
  let db = intBits(mod, dstTy);
  if (sb < db) return bld.appendInst1(MIR_OP_CAST, dstTy, 0, CAST_ZEXT, 0 as i64, 0, v);
  if (sb > db) return bld.appendInst1(MIR_OP_CAST, dstTy, 0, CAST_TRUNC, 0 as i64, 0, v);
  return bld.appendInst1(MIR_OP_CAST, dstTy, 0, CAST_BITCAST, 0 as i64, 0, v);
}

// Match `v == AND(n, mask)` or `v == AND(mask, n)` and return `n`, or -1.
function matchMaskByWidth(fn: MirFunc, v: i32, mask: i64, bits: i32): i32 {
  let cv = followCopies(fn, v);
  if (cv < 0 || cv >= fn.valCount) return -1;
  unsafe {
    let di = fn.valDefInst[cv];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_AND || (fn.instArgCount[di] as i32) < 2) return -1;
    let as0 = fn.instArgStart[di];
    let a = fn.argPool[as0];
    let b = fn.argPool[as0 + 1];
    if (isConstEqMasked(fn, b, mask, bits)) return followCopies(fn, a);
    if (isConstEqMasked(fn, a, mask, bits)) return followCopies(fn, b);
  }
  return -1;
}

// Match `v == SUB(W or 0, n)` (OVF_WRAP) and return `n`, or -1.
function matchSubFromWidthOrZero(fn: MirFunc, v: i32, width: i64, allowZero: bool, bits: i32): i32 {
  let cv = followCopies(fn, v);
  if (cv < 0 || cv >= fn.valCount) return -1;
  unsafe {
    let di = fn.valDefInst[cv];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_SUB || (fn.instArgCount[di] as i32) < 2) return -1;
    if (instOvfMode(fn.instFlags[di] as i32) != OVF_WRAP) return -1;
    let as0 = fn.instArgStart[di];
    let a = fn.argPool[as0];
    let b = fn.argPool[as0 + 1];
    if (isConstEqMasked(fn, a, width, bits)) return followCopies(fn, b);
    if (allowZero && isConstEqMasked(fn, a, 0 as i64, bits)) return followCopies(fn, b);
  }
  return -1;
}

// ─── 1. Rotate Fusion (O(N) single pass) ────────────────────────────────────
function tryFuseRotatePair(
  mod: MirModule,
  fn: MirFunc,
  ii: i32,
  ia: i32,
  ib: i32,
  isAdd: bool,
  dstTy: i32,
  bits: i32
): bool {
  unsafe {
    if ((fn.instOp[ia] as i32) != MIR_OP_SHL || (fn.instOp[ib] as i32) != MIR_OP_LSHR) return false;
    if ((fn.instArgCount[ia] as i32) < 2 || (fn.instArgCount[ib] as i32) < 2) return false;
    if (fn.instTy[ia] != dstTy || fn.instTy[ib] != dstTy) return false;
    let sa = fn.instArgStart[ia];
    let sb = fn.instArgStart[ib];
    let x0 = fn.argPool[sa];
    let x1 = fn.argPool[sb];
    if (followCopies(fn, x0) != followCopies(fn, x1)) return false;
    let s1 = fn.argPool[sa + 1];
    let s2 = fn.argPool[sb + 1];
    let xVal = x0;
    let w64 = bits as i64;
    let mask = (bits - 1) as i64;
    let ctFlag = ((fn.instFlags[ii] as i32) | (fn.instFlags[ia] as i32) | (fn.instFlags[ib] as i32)) & IF_CONST_TIME;

    // Case A: constant rotate `(x << k) | (x >>> (W - k))` or disjoint `+`, 0 < k < W.
    if (isConstIntVal(fn, s1) && isConstIntVal(fn, s2)) {
      let k1 = getConstIntVal(fn, s1);
      let k2 = getConstIntVal(fn, s2);
      if (k1 > (0 as i64) && k1 < w64 && k2 > (0 as i64) && k2 < w64 && k1 + k2 == w64) {
        let rotOp = BUILTIN_ROTL32 if bits == 32 else BUILTIN_ROTL64;
        let as0 = fn.instArgStart[ii];
        fn.instOp[ii] = MIR_OP_BUILTIN as u16;
        fn.instExtra[ii] = rotOp;
        fn.instFlags[ii] = ctFlag as u16;
        fn.instImm64[ii] = 0 as i64;
        fn.argPool[as0] = xVal;
        fn.argPool[as0 + 1] = s1;
        return true;
      }
      return false;
    }

    // Variable rotates are only safe for OR (for ADD, shift amount 0 gives x + x != x).
    if (isAdd) return false;

    // Case B: unmasked variable rotate `(x << n) | (x >>> (W - n))` or `(x << (W - n)) | (x >>> n)`.
    let s1f = followCopies(fn, s1);
    let s2f = followCopies(fn, s2);
    let sub2 = matchSubFromWidthOrZero(fn, s2f, w64, false, bits);
    if (sub2 >= 0 && sub2 == s1f && mod.typeEquals(fn.valTy[s1f], dstTy)) {
      let rotOp = BUILTIN_ROTL32 if bits == 32 else BUILTIN_ROTL64;
      let as0 = fn.instArgStart[ii];
      fn.instOp[ii] = MIR_OP_BUILTIN as u16;
      fn.instExtra[ii] = rotOp;
      fn.instFlags[ii] = ctFlag as u16;
      fn.instImm64[ii] = 0 as i64;
      fn.argPool[as0] = xVal;
      fn.argPool[as0 + 1] = s1f;
      return true;
    }
    let sub1 = matchSubFromWidthOrZero(fn, s1f, w64, false, bits);
    if (sub1 >= 0 && sub1 == s2f && mod.typeEquals(fn.valTy[s2f], dstTy)) {
      let rotOp = BUILTIN_ROTR32 if bits == 32 else BUILTIN_ROTR64;
      let as0 = fn.instArgStart[ii];
      fn.instOp[ii] = MIR_OP_BUILTIN as u16;
      fn.instExtra[ii] = rotOp;
      fn.instFlags[ii] = ctFlag as u16;
      fn.instImm64[ii] = 0 as i64;
      fn.argPool[as0] = xVal;
      fn.argPool[as0 + 1] = s2f;
      return true;
    }

    // Case C: masked variable rotate `(x << (n & (W-1))) | (x >>> ((W - n) & (W-1)))` (or `(0 - n)`).
    let m1 = matchMaskByWidth(fn, s1f, mask, bits);
    let m2 = matchMaskByWidth(fn, s2f, mask, bits);
    if (m1 >= 0 && m2 >= 0) {
      let m2Sub = matchSubFromWidthOrZero(fn, m2, w64, true, bits);
      if (m2Sub >= 0 && m2Sub == m1 && mod.typeEquals(fn.valTy[m1], dstTy)) {
        let rotOp = BUILTIN_ROTL32 if bits == 32 else BUILTIN_ROTL64;
        let as0 = fn.instArgStart[ii];
        fn.instOp[ii] = MIR_OP_BUILTIN as u16;
        fn.instExtra[ii] = rotOp;
        fn.instFlags[ii] = ctFlag as u16;
        fn.instImm64[ii] = 0 as i64;
        fn.argPool[as0] = xVal;
        fn.argPool[as0 + 1] = m1;
        return true;
      }
      let m1Sub = matchSubFromWidthOrZero(fn, m1, w64, true, bits);
      if (m1Sub >= 0 && m1Sub == m2 && mod.typeEquals(fn.valTy[m2], dstTy)) {
        let rotOp = BUILTIN_ROTR32 if bits == 32 else BUILTIN_ROTR64;
        let as0 = fn.instArgStart[ii];
        fn.instOp[ii] = MIR_OP_BUILTIN as u16;
        fn.instExtra[ii] = rotOp;
        fn.instFlags[ii] = ctFlag as u16;
        fn.instImm64[ii] = 0 as i64;
        fn.argPool[as0] = xVal;
        fn.argPool[as0 + 1] = m2;
        return true;
      }
    }
  }
  return false;
}

function runRotateFusion(mod: MirModule, fn: MirFunc): i32 {
  let fused = 0;
  for (let ri = 0; ri < fn.rpoCount; ri += 1) {
    unsafe {
      let bi = fn.rpo[ri];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let isAdd = op == MIR_OP_ADD && instOvfMode(fn.instFlags[ii] as i32) == OVF_WRAP;
        if ((op == MIR_OP_OR || isAdd) && (fn.instArgCount[ii] as i32) == 2) {
          let dstTy = fn.instTy[ii];
          if (isInt32Or64Ty(mod, dstTy)) {
            let bits = intBits(mod, dstTy);
            let as0 = fn.instArgStart[ii];
            let a = followCopies(fn, fn.argPool[as0]);
            let b = followCopies(fn, fn.argPool[as0 + 1]);
            if (a >= 0 && a < fn.valCount && b >= 0 && b < fn.valCount) {
              let ia = fn.valDefInst[a];
              let ib = fn.valDefInst[b];
              if (ia >= 0 && ib >= 0) {
                if (
                  tryFuseRotatePair(mod, fn, ii, ia, ib, isAdd, dstTy, bits) ||
                  tryFuseRotatePair(mod, fn, ii, ib, ia, isAdd, dstTy, bits)
                ) {
                  fused += 1;
                }
              }
            }
          }
        }
        ii = fn.instNext[ii];
      }
    }
  }
  return fused;
}

// ─── Loop Pattern Helpers ───────────────────────────────────────────────────

function isValDefinedInLoop(fn: MirFunc, inLoop: u8*, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let db = fn.valDefBlock[v];
    return db >= 0 && db < fn.blkCount && inLoop[db] != 0u8;
  }
}

// Check if `val` is used outside `inLoop` (optionally ignoring edge args from loop blocks to exitBlk).
function hasUseOutsideLoop(fn: MirFunc, inLoop: u8*, exitBlk: i32, ignoreExitArgs: bool, val: i32): bool {
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      if (inLoop[bi] != 0u8) {
        if (!ignoreExitArgs) {
          let term = fn.blkTermOp[bi];
          if (term == TERM_JMP && fn.blkSucc0[bi] == exitBlk) {
            let s = fn.blkArg0Start[bi];
            let c = fn.blkArg0Count[bi];
            for (let k = 0; k < c; k += 1) {
              if (fn.argPool[s + k] == val) return true;
            }
          } else if (term == TERM_BR) {
            if (fn.blkSucc0[bi] == exitBlk) {
              let s = fn.blkArg0Start[bi];
              let c = fn.blkArg0Count[bi];
              for (let k = 0; k < c; k += 1) {
                if (fn.argPool[s + k] == val) return true;
              }
            }
            if (fn.blkSucc1[bi] == exitBlk) {
              let s = fn.blkArg1Start[bi];
              let c = fn.blkArg1Count[bi];
              for (let k = 0; k < c; k += 1) {
                if (fn.argPool[s + k] == val) return true;
              }
            }
          }
        }
        continue;
      }
      if (fn.rpoPos[bi] < 0) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        for (let ai = 0; ai < ac; ai += 1) {
          if (fn.argPool[as0 + ai] == val) return true;
        }
        ii = fn.instNext[ii];
      }
      let term = fn.blkTermOp[bi];
      if ((term == TERM_BR || term == TERM_SWITCH) && fn.blkCondVal[bi] == val) return true;
      if (term == TERM_RET && fn.blkRetVal[bi] == val) return true;
      let a0c = fn.blkArg0Count[bi];
      let a0s = fn.blkArg0Start[bi];
      for (let i = 0; i < a0c; i += 1) {
        if (fn.argPool[a0s + i] == val) return true;
      }
      let a1c = fn.blkArg1Count[bi];
      let a1s = fn.blkArg1Start[bi];
      for (let i = 0; i < a1c; i += 1) {
        if (fn.argPool[a1s + i] == val) return true;
      }
    }
  }
  return false;
}

// Check whether `exitBlk` has only predecessors inside `inLoop`.
function exitHasOnlyLoopPreds(fn: MirFunc, inLoop: u8*, exitBlk: i32): bool {
  unsafe {
    let ps = fn.blkPredStart[exitBlk];
    let pc = fn.blkPredCount[exitBlk];
    for (let pi = 0; pi < pc; pi += 1) {
      let p = fn.preds[ps + pi];
      if (p < 0 || p >= fn.blkCount || inLoop[p] == 0u8) return false;
    }
    return pc > 0;
  }
}

// Match `res == v & (v - 1)` or `(v - 1) & v` or `v & (v + -1)` (OVF_WRAP).
function matchClearLowestBit(fn: MirFunc, resVal: i32, v: i32, bits: i32): bool {
  let r = followCopies(fn, resVal);
  if (r < 0 || r >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[r];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_AND || (fn.instArgCount[di] as i32) != 2) return false;
    let as0 = fn.instArgStart[di];
    let a = followCopies(fn, fn.argPool[as0]);
    let b = followCopies(fn, fn.argPool[as0 + 1]);
    let other = -1;
    if (a == v) other = b;
    else if (b == v) other = a;
    else return false;
    if (other < 0 || other >= fn.valCount) return false;
    let od = fn.valDefInst[other];
    if (od < 0 || (fn.instArgCount[od] as i32) != 2) return false;
    let oop = fn.instOp[od] as i32;
    if (instOvfMode(fn.instFlags[od] as i32) != OVF_WRAP) return false;
    let os0 = fn.instArgStart[od];
    let oa = followCopies(fn, fn.argPool[os0]);
    let ob = followCopies(fn, fn.argPool[os0 + 1]);
    if (oop == MIR_OP_SUB) {
      return oa == v && isConstEqMasked(fn, ob, 1 as i64, bits);
    }
    if (oop == MIR_OP_ADD) {
      if (oa == v && isConstEqMasked(fn, ob, -1 as i64, bits)) return true;
      if (ob == v && isConstEqMasked(fn, oa, -1 as i64, bits)) return true;
    }
  }
  return false;
}

// Match `res == c + 1` or `1 + c` or `c - (-1)` (OVF_WRAP).
function matchIncByOne(fn: MirFunc, resVal: i32, c: i32, bits: i32): bool {
  let r = followCopies(fn, resVal);
  if (r < 0 || r >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[r];
    if (di < 0 || (fn.instArgCount[di] as i32) != 2) return false;
    let op = fn.instOp[di] as i32;
    if (instOvfMode(fn.instFlags[di] as i32) != OVF_WRAP) return false;
    let as0 = fn.instArgStart[di];
    let a = followCopies(fn, fn.argPool[as0]);
    let b = followCopies(fn, fn.argPool[as0 + 1]);
    if (op == MIR_OP_ADD) {
      if (a == c && isConstEqMasked(fn, b, 1 as i64, bits)) return true;
      if (b == c && isConstEqMasked(fn, a, 1 as i64, bits)) return true;
    } else if (op == MIR_OP_SUB) {
      if (a == c && isConstEqMasked(fn, b, -1 as i64, bits)) return true;
    }
  }
  return false;
}

// Match `res == v >>> 1` (MIR_OP_LSHR).
function matchLshrByOne(fn: MirFunc, resVal: i32, v: i32, bits: i32): bool {
  let r = followCopies(fn, resVal);
  if (r < 0 || r >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[r];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_LSHR || (fn.instArgCount[di] as i32) != 2) return false;
    let as0 = fn.instArgStart[di];
    let a = followCopies(fn, fn.argPool[as0]);
    let b = fn.argPool[as0 + 1];
    return a == v && isConstEqMasked(fn, b, 1 as i64, bits);
  }
}

// Match `cond` as `v != 0` (returns 1) or `v == 0` (returns 2), else 0.
function matchCmpZero(fn: MirFunc, condVal: i32, v: i32, bits: i32): i32 {
  let c = followCopies(fn, condVal);
  if (c < 0 || c >= fn.valCount) return 0;
  unsafe {
    let di = fn.valDefInst[c];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_ICMP || (fn.instArgCount[di] as i32) != 2) return 0;
    let cc = fn.instExtra[di];
    if (cc != MIR_CC_NE && cc != MIR_CC_EQ) return 0;
    let as0 = fn.instArgStart[di];
    let a = followCopies(fn, fn.argPool[as0]);
    let b = followCopies(fn, fn.argPool[as0 + 1]);
    let matched = (a == v && isConstEqMasked(fn, b, 0 as i64, bits)) ||
                  (b == v && isConstEqMasked(fn, a, 0 as i64, bits));
    if (!matched) return 0;
    return 1 if cc == MIR_CC_NE else 2;
  }
}

// Match `cond` as `(v & 1) == 0` (returns 1) or `(v & 1) != 0` (returns 2), else 0.
function matchBit0Zero(fn: MirFunc, condVal: i32, v: i32, bits: i32): i32 {
  let c = followCopies(fn, condVal);
  if (c < 0 || c >= fn.valCount) return 0;
  unsafe {
    let di = fn.valDefInst[c];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_ICMP || (fn.instArgCount[di] as i32) != 2) return 0;
    let cc = fn.instExtra[di];
    if (cc != MIR_CC_EQ && cc != MIR_CC_NE) return 0;
    let as0 = fn.instArgStart[di];
    let a = followCopies(fn, fn.argPool[as0]);
    let b = followCopies(fn, fn.argPool[as0 + 1]);
    let masked = -1;
    if (isConstEqMasked(fn, b, 0 as i64, bits)) masked = a;
    else if (isConstEqMasked(fn, a, 0 as i64, bits)) masked = b;
    else return 0;
    if (masked < 0 || masked >= fn.valCount) return 0;
    let md = fn.valDefInst[masked];
    if (md < 0 || (fn.instOp[md] as i32) != MIR_OP_AND || (fn.instArgCount[md] as i32) != 2) return 0;
    let ms0 = fn.instArgStart[md];
    let ma = followCopies(fn, fn.argPool[ms0]);
    let mb = followCopies(fn, fn.argPool[ms0 + 1]);
    let ok = (ma == v && isConstEqMasked(fn, mb, 1 as i64, bits)) ||
             (mb == v && isConstEqMasked(fn, ma, 1 as i64, bits));
    if (!ok) return 0;
    return 1 if cc == MIR_CC_EQ else 2;
  }
}

// Match `cond` as `v != 0 && (v & 1) == 0` (returns 1 for true-enters-loop), else 0.
function matchCtzCombinedCond(fn: MirFunc, condVal: i32, v: i32, bits: i32): i32 {
  let c = followCopies(fn, condVal);
  if (c < 0 || c >= fn.valCount) return 0;
  unsafe {
    let di = fn.valDefInst[c];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_AND || (fn.instArgCount[di] as i32) != 2) return 0;
    let as0 = fn.instArgStart[di];
    let a = fn.argPool[as0];
    let b = fn.argPool[as0 + 1];
    if (matchCmpZero(fn, a, v, bits) == 1 && matchBit0Zero(fn, b, v, bits) == 1) return 1;
    if (matchCmpZero(fn, b, v, bits) == 1 && matchBit0Zero(fn, a, v, bits) == 1) return 1;
  }
  return 0;
}

function isPureArithLoopBlock(fn: MirFunc, blk: i32): bool {
  unsafe {
    let ii = fn.blkFirstInst[blk];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      if (instIsVolatile(flags)) return false;
      if (
        op != MIR_OP_ADD &&
        op != MIR_OP_SUB &&
        op != MIR_OP_AND &&
        op != MIR_OP_LSHR &&
        op != MIR_OP_ICMP &&
        op != MIR_OP_CONST_INT &&
        op != MIR_OP_COPY
      ) {
        return false;
      }
      if ((op == MIR_OP_ADD || op == MIR_OP_SUB) && instOvfMode(flags) != OVF_WRAP) {
        return false;
      }
      ii = fn.instNext[ii];
    }
  }
  return true;
}

function collectSimpleLoop(fn: MirFunc, hdr: i32, inLoop: u8*, outInfo: i32*): bool {
  // outInfo: [0]=pre, [1]=latch, [2]=body (-1 if self-loop), [3]=exitBlk, [4]=exitIsThen (1 if succ0==exit)
  let nb = fn.blkCount;
  unsafe {
    if (fn.rpoPos[hdr] < 0) return false;
    if (fn.blkTermOp[hdr] != TERM_BR) return false;
    let ps = fn.blkPredStart[hdr];
    let pc = fn.blkPredCount[hdr];
    let pre = -1;
    let preCount = 0;
    let latch = -1;
    let latchCount = 0;
    for (let pi = 0; pi < pc; pi += 1) {
      let p = fn.preds[ps + pi];
      if (mirDominates(fn, hdr, p)) {
        latch = p;
        latchCount += 1;
      } else {
        pre = p;
        preCount += 1;
      }
    }
    if (latchCount != 1 || preCount != 1 || pre < 0 || latch < 0) return false;
    if (fn.blkTermOp[pre] != TERM_JMP || fn.blkSucc0[pre] != hdr) return false;

    for (let i = 0; i < nb; i += 1) inLoop[i] = 0u8;
    inLoop[hdr] = 1u8;

    let s0 = fn.blkSucc0[hdr];
    let s1 = fn.blkSucc1[hdr];
    if (latch == hdr) {
      let exitBlk = -1;
      let exitIsThen = 0;
      if (s0 == hdr && s1 != hdr && s1 >= 0 && s1 < nb) {
        exitBlk = s1;
        exitIsThen = 0;
      } else if (s1 == hdr && s0 != hdr && s0 >= 0 && s0 < nb) {
        exitBlk = s0;
        exitIsThen = 1;
      } else {
        return false;
      }
      outInfo[0] = pre;
      outInfo[1] = latch;
      outInfo[2] = -1;
      outInfo[3] = exitBlk;
      outInfo[4] = exitIsThen;
      return true;
    }

    // 2-block loop: hdr -> body -> hdr
    if (fn.blkTermOp[latch] != TERM_JMP || fn.blkSucc0[latch] != hdr) return false;
    if (fn.blkParamCount[latch] != 0) return false;
    if (fn.blkPredCount[latch] != 1 || fn.preds[fn.blkPredStart[latch]] != hdr) return false;
    let exitBlk = -1;
    let exitIsThen = 0;
    if (s0 == latch && s1 != latch && s1 != hdr && s1 >= 0 && s1 < nb) {
      exitBlk = s1;
      exitIsThen = 0;
    } else if (s1 == latch && s0 != latch && s0 != hdr && s0 >= 0 && s0 < nb) {
      exitBlk = s0;
      exitIsThen = 1;
    } else {
      return false;
    }
    inLoop[latch] = 1u8;
    outInfo[0] = pre;
    outInfo[1] = latch;
    outInfo[2] = latch;
    outInfo[3] = exitBlk;
    outInfo[4] = exitIsThen;
    return true;
  }
}

// ─── 2. Kernighan Popcnt Loop Recognition ───────────────────────────────────
function tryPopcntLoop(mod: MirModule, fn: MirFunc, hdr: i32, inLoop: u8*, info: i32*): bool {
  unsafe {
    let pre = info[0];
    let latch = info[1];
    let body = info[2];
    let exitBlk = info[3];
    let exitIsThen = info[4];
    let hpCnt = fn.blkParamCount[hdr];
    if (hpCnt != 2) return false;
    if (getEdgeArgCount(fn, pre, hdr) != hpCnt || getEdgeArgCount(fn, latch, hdr) != hpCnt) return false;
    if (!isPureArithLoopBlock(fn, hdr)) return false;
    if (body >= 0 && !isPureArithLoopBlock(fn, body)) return false;

    let p0 = fn.argPool[fn.blkParamStart[hdr]];
    let p1 = fn.argPool[fn.blkParamStart[hdr] + 1];
    if (p0 < 0 || p0 >= fn.valCount || p1 < 0 || p1 >= fn.valCount) return false;
    let ty0 = fn.valTy[p0];
    let ty1 = fn.valTy[p1];
    if (!isInt32Or64Ty(mod, ty0) || !isInt32Or64Ty(mod, ty1)) return false;

    let cond = fn.blkCondVal[hdr];
    let vIdx = -1;
    let cIdx = -1;
    let vVal = -1;
    let cVal = -1;
    let b0 = intBits(mod, ty0);
    let b1 = intBits(mod, ty1);

    let m0 = matchCmpZero(fn, cond, p0, b0);
    if ((m0 == 1 && exitIsThen == 0) || (m0 == 2 && exitIsThen == 1)) {
      vIdx = 0; cIdx = 1; vVal = p0; cVal = p1;
    } else {
      let m1 = matchCmpZero(fn, cond, p1, b1);
      if ((m1 == 1 && exitIsThen == 0) || (m1 == 2 && exitIsThen == 1)) {
        vIdx = 1; cIdx = 0; vVal = p1; cVal = p0;
      } else {
        return false;
      }
    }

    let vTy = fn.valTy[vVal];
    let cTy = fn.valTy[cVal];
    let vBits = intBits(mod, vTy);
    let cBits = intBits(mod, cTy);

    let vNext = getEdgeArg(fn, latch, hdr, vIdx);
    let cNext = getEdgeArg(fn, latch, hdr, cIdx);
    if (!matchClearLowestBit(fn, vNext, vVal, vBits)) return false;
    if (!matchIncByOne(fn, cNext, cVal, cBits)) return false;

    // Require v has no direct uses outside the loop.
    let exitOnlyLoop = exitHasOnlyLoopPreds(fn, inLoop, exitBlk);
    if (hasUseOutsideLoop(fn, inLoop, exitBlk, false, vVal)) {
      // Allow if only used as an edge arg to exitBlk (where v == 0).
      if (hasUseOutsideLoop(fn, inLoop, exitBlk, true, vVal)) return false;
    }
    if (!exitOnlyLoop && hasUseOutsideLoop(fn, inLoop, exitBlk, true, cVal)) return false;

    // Reject if any other loop-defined instruction escapes.
    let eArgStart = getEdgeArgStart(fn, hdr, exitBlk);
    let eArgCount = getEdgeArgCount(fn, hdr, exitBlk);
    let exitParamCount = fn.blkParamCount[exitBlk];
    if (eArgCount != exitParamCount) return false;
    for (let k = 0; k < eArgCount; k += 1) {
      let ev = followCopies(fn, fn.argPool[eArgStart + k]);
      if (ev != cVal && ev != vVal && isValDefinedInLoop(fn, inLoop, ev)) return false;
    }
    let chkBlk = hdr;
    while (chkBlk >= 0) {
      let ii = fn.blkFirstInst[chkBlk];
      while (ii >= 0) {
        let d = fn.instDstVal[ii];
        if (d >= 0 && hasUseOutsideLoop(fn, inLoop, exitBlk, false, d)) return false;
        ii = fn.instNext[ii];
      }
      if (chkBlk == body) break;
      chkBlk = body;
    }

    let vInit = getEdgeArg(fn, pre, hdr, vIdx);
    let cInit = getEdgeArg(fn, pre, hdr, cIdx);
    if (vInit < 0 || cInit < 0) return false;

    let bld = new MirBuilder(mod, fn);
    bld.positionAtBlock(pre);
    let popOp = BUILTIN_POPCNT32 if vBits == 32 else BUILTIN_POPCNT64;
    let popV = bld.appendInst1(MIR_OP_BUILTIN, vTy, 0, popOp, 0 as i64, 0, vInit);
    let popCast = emitCastIfNeeded(mod, bld, popV, vTy, cTy);
    let cExit = bld.appendInst2(MIR_OP_ADD, cTy, OVF_WRAP, 0, 0 as i64, 0, cInit, popCast);
    let zeroV = -1;

    let newArgStart = fn.argCount;
    for (let k = 0; k < eArgCount; k += 1) {
      let ev = followCopies(fn, fn.argPool[eArgStart + k]);
      if (ev == cVal) fn.pushArg(cExit);
      else if (ev == vVal) {
        if (zeroV < 0) zeroV = bld.appendInst0(MIR_OP_CONST_INT, vTy, 0, 0, 0 as i64, 0);
        fn.pushArg(zeroV);
      } else {
        fn.pushArg(fn.argPool[eArgStart + k]);
      }
    }
    bld.setTermJmp(pre, exitBlk, newArgStart, eArgCount);

    if (exitOnlyLoop) {
      let valMap = mirInitValMap(fn.valCount);
      valMap[cVal] = cExit;
      if (hasUseOutsideLoop(fn, inLoop, exitBlk, true, vVal)) {
        if (zeroV < 0) zeroV = bld.appendInst0(MIR_OP_CONST_INT, vTy, 0, 0, 0 as i64, 0);
        valMap[vVal] = zeroV;
      }
      mirReplaceAllUses(fn, valMap);
    }
    return true;
  }
}

// ─── 3. Count-Trailing-Zeros (ctz) Loop Recognition ─────────────────────────
@alloc(ManualScratch)
function tryCtzLoop(mod: MirModule, fn: MirFunc, hdr: i32, inLoop: u8*): bool {
  let nb = fn.blkCount;
  unsafe {
    if (fn.rpoPos[hdr] < 0) return false;
    if (fn.blkTermOp[hdr] != TERM_BR) return false;
    let hpCnt = fn.blkParamCount[hdr];
    if (hpCnt != 2) return false;

    let ps = fn.blkPredStart[hdr];
    let pc = fn.blkPredCount[hdr];
    let pre = -1;
    let preCount = 0;
    let latch = -1;
    let latchCount = 0;
    for (let pi = 0; pi < pc; pi += 1) {
      let p = fn.preds[ps + pi];
      if (mirDominates(fn, hdr, p)) {
        latch = p;
        latchCount += 1;
      } else {
        pre = p;
        preCount += 1;
      }
    }
    if (latchCount != 1 || preCount != 1 || pre < 0 || latch < 0) return false;
    if (fn.blkTermOp[pre] != TERM_JMP || fn.blkSucc0[pre] != hdr) return false;
    if (getEdgeArgCount(fn, pre, hdr) != hpCnt || getEdgeArgCount(fn, latch, hdr) != hpCnt) return false;

    let p0 = fn.argPool[fn.blkParamStart[hdr]];
    let p1 = fn.argPool[fn.blkParamStart[hdr] + 1];
    if (p0 < 0 || p0 >= fn.valCount || p1 < 0 || p1 >= fn.valCount) return false;
    let ty0 = fn.valTy[p0];
    let ty1 = fn.valTy[p1];
    if (!isInt32Or64Ty(mod, ty0) || !isInt32Or64Ty(mod, ty1)) return false;

    for (let i = 0; i < nb; i += 1) inLoop[i] = 0u8;
    inLoop[hdr] = 1u8;

    let exitBlk = -1;
    let checkBlk = -1;
    let bodyBlk = -1;
    let vIdx = -1;
    let cIdx = -1;
    let vVal = -1;
    let cVal = -1;
    let hs0 = fn.blkSucc0[hdr];
    let hs1 = fn.blkSucc1[hdr];
    let hCond = fn.blkCondVal[hdr];

    // Shape 1: 3-block short-circuit `hdr -> check -> body -> hdr`, both `hdr` and `check` -> `exit`.
    if (latch != hdr && fn.blkTermOp[latch] == TERM_JMP && fn.blkSucc0[latch] == hdr && fn.blkParamCount[latch] == 0) {
      let candCheck = -1;
      let candExit = -1;
      let candIsThen = 0;
      if (hs0 >= 0 && hs0 < nb && fn.blkTermOp[hs0] == TERM_BR && fn.blkParamCount[hs0] == 0 &&
          fn.blkPredCount[hs0] == 1 && fn.preds[fn.blkPredStart[hs0]] == hdr) {
        if (fn.blkSucc0[hs0] == latch && fn.blkSucc1[hs0] == hs1) {
          candCheck = hs0; candExit = hs1; candIsThen = 0;
        } else if (fn.blkSucc1[hs0] == latch && fn.blkSucc0[hs0] == hs1) {
          candCheck = hs0; candExit = hs1; candIsThen = 0;
        }
      } else if (hs1 >= 0 && hs1 < nb && fn.blkTermOp[hs1] == TERM_BR && fn.blkParamCount[hs1] == 0 &&
                 fn.blkPredCount[hs1] == 1 && fn.preds[fn.blkPredStart[hs1]] == hdr) {
        if (fn.blkSucc0[hs1] == latch && fn.blkSucc1[hs1] == hs0) {
          candCheck = hs1; candExit = hs0; candIsThen = 1;
        } else if (fn.blkSucc1[hs1] == latch && fn.blkSucc0[hs1] == hs0) {
          candCheck = hs1; candExit = hs0; candIsThen = 1;
        }
      }

      if (candCheck >= 0 && candExit >= 0 && candExit != hdr && candExit != candCheck && candExit != latch &&
          fn.blkPredCount[latch] == 1 && fn.preds[fn.blkPredStart[latch]] == candCheck) {
        let chkExitIsThen = 1 if fn.blkSucc0[candCheck] == candExit else 0;
        let chkCond = fn.blkCondVal[candCheck];
        let b0 = intBits(mod, ty0);
        let b1 = intBits(mod, ty1);
        let z0 = matchCmpZero(fn, hCond, p0, b0);
        let bit0 = matchBit0Zero(fn, chkCond, p0, b0);
        if (((z0 == 1 && candIsThen == 0) || (z0 == 2 && candIsThen == 1)) &&
            ((bit0 == 1 && chkExitIsThen == 0) || (bit0 == 2 && chkExitIsThen == 1))) {
          vIdx = 0; cIdx = 1; vVal = p0; cVal = p1;
        } else {
          let z1 = matchCmpZero(fn, hCond, p1, b1);
          let bit1 = matchBit0Zero(fn, chkCond, p1, b1);
          if (((z1 == 1 && candIsThen == 0) || (z1 == 2 && candIsThen == 1)) &&
              ((bit1 == 1 && chkExitIsThen == 0) || (bit1 == 2 && chkExitIsThen == 1))) {
            vIdx = 1; cIdx = 0; vVal = p1; cVal = p0;
          }
        }
        if (vIdx >= 0) {
          // Ensure hdr and check pass identical exit args.
          let hES = getEdgeArgStart(fn, hdr, candExit);
          let hEC = getEdgeArgCount(fn, hdr, candExit);
          let cES = getEdgeArgStart(fn, candCheck, candExit);
          let cEC = getEdgeArgCount(fn, candCheck, candExit);
          if (hEC != cEC || hEC != fn.blkParamCount[candExit]) return false;
          for (let k = 0; k < hEC; k += 1) {
            if (followCopies(fn, fn.argPool[hES + k]) != followCopies(fn, fn.argPool[cES + k])) return false;
          }
          checkBlk = candCheck;
          bodyBlk = latch;
          exitBlk = candExit;
          inLoop[checkBlk] = 1u8;
          inLoop[bodyBlk] = 1u8;
        }
      }
    }

    // Shape 2: 2-block or 1-block combined condition `(v != 0) & ((v & 1) == 0)`.
    if (vIdx < 0) {
      let info = scratchAlloc(20 as usize) as i32*;
      let okSimple = collectSimpleLoop(fn, hdr, inLoop, info);
      let exitIsThen = info[4];
      if (!okSimple || exitIsThen != 0) return false;
      let b0 = intBits(mod, ty0);
      let b1 = intBits(mod, ty1);
      if (matchCtzCombinedCond(fn, hCond, p0, b0) == 1) {
        vIdx = 0; cIdx = 1; vVal = p0; cVal = p1;
      } else if (matchCtzCombinedCond(fn, hCond, p1, b1) == 1) {
        vIdx = 1; cIdx = 0; vVal = p1; cVal = p0;
      } else {
        return false;
      }
      bodyBlk = info[2];
      exitBlk = info[3];
    }

    if (!isPureArithLoopBlock(fn, hdr)) return false;
    if (checkBlk >= 0 && !isPureArithLoopBlock(fn, checkBlk)) return false;
    if (bodyBlk >= 0 && !isPureArithLoopBlock(fn, bodyBlk)) return false;

    let vTy = fn.valTy[vVal];
    let cTy = fn.valTy[cVal];
    let vBits = intBits(mod, vTy);
    let cBits = intBits(mod, cTy);
    let vNext = getEdgeArg(fn, latch, hdr, vIdx);
    let cNext = getEdgeArg(fn, latch, hdr, cIdx);
    if (!matchLshrByOne(fn, vNext, vVal, vBits)) return false;
    if (!matchIncByOne(fn, cNext, cVal, cBits)) return false;

    // Require v is dead on exit.
    if (hasUseOutsideLoop(fn, inLoop, exitBlk, false, vVal)) return false;
    let exitOnlyLoop = exitHasOnlyLoopPreds(fn, inLoop, exitBlk);
    if (!exitOnlyLoop && hasUseOutsideLoop(fn, inLoop, exitBlk, true, cVal)) return false;

    let eArgStart = getEdgeArgStart(fn, hdr, exitBlk);
    let eArgCount = getEdgeArgCount(fn, hdr, exitBlk);
    if (eArgCount != fn.blkParamCount[exitBlk]) return false;
    for (let k = 0; k < eArgCount; k += 1) {
      let ev = followCopies(fn, fn.argPool[eArgStart + k]);
      if (ev != cVal && isValDefinedInLoop(fn, inLoop, ev)) return false;
    }

    // Ensure no internal instruction escapes.
    let i0 = fn.blkFirstInst[hdr];
    while (i0 >= 0) {
      let d = fn.instDstVal[i0];
      if (d >= 0 && hasUseOutsideLoop(fn, inLoop, exitBlk, false, d)) return false;
      i0 = fn.instNext[i0];
    }
    if (checkBlk >= 0) {
      let i1 = fn.blkFirstInst[checkBlk];
      while (i1 >= 0) {
        let d = fn.instDstVal[i1];
        if (d >= 0 && hasUseOutsideLoop(fn, inLoop, exitBlk, false, d)) return false;
        i1 = fn.instNext[i1];
      }
    }
    if (bodyBlk >= 0) {
      let i2 = fn.blkFirstInst[bodyBlk];
      while (i2 >= 0) {
        let d = fn.instDstVal[i2];
        if (d >= 0 && hasUseOutsideLoop(fn, inLoop, exitBlk, false, d)) return false;
        i2 = fn.instNext[i2];
      }
    }

    let vInit = getEdgeArg(fn, pre, hdr, vIdx);
    let cInit = getEdgeArg(fn, pre, hdr, cIdx);
    if (vInit < 0 || cInit < 0) return false;

    let bld = new MirBuilder(mod, fn);
    bld.positionAtBlock(pre);
    let zeroV = bld.appendInst0(MIR_OP_CONST_INT, vTy, 0, 0, 0 as i64, 0);
    let isNz = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, 0, vInit, zeroV);
    let ctzOp = BUILTIN_CTZ32 if vBits == 32 else BUILTIN_CTZ64;
    let ctzV = bld.appendInst1(MIR_OP_BUILTIN, vTy, 0, ctzOp, 0 as i64, 0, vInit);
    let ctzCast = emitCastIfNeeded(mod, bld, ctzV, vTy, cTy);
    let zeroC = bld.appendInst0(MIR_OP_CONST_INT, cTy, 0, 0, 0 as i64, 0) if cTy != vTy else zeroV;
    let delta = bld.appendInst3(MIR_OP_SELECT, cTy, 0, 0, 0 as i64, 0, isNz, ctzCast, zeroC);
    let cExit = bld.appendInst2(MIR_OP_ADD, cTy, OVF_WRAP, 0, 0 as i64, 0, cInit, delta);

    let newArgStart = fn.argCount;
    for (let k = 0; k < eArgCount; k += 1) {
      let ev = followCopies(fn, fn.argPool[eArgStart + k]);
      if (ev == cVal) fn.pushArg(cExit);
      else fn.pushArg(fn.argPool[eArgStart + k]);
    }
    bld.setTermJmp(pre, exitBlk, newArgStart, eArgCount);

    if (exitOnlyLoop) {
      let valMap = mirInitValMap(fn.valCount);
      valMap[cVal] = cExit;
      mirReplaceAllUses(fn, valMap);
    }
    return true;
  }
}

// ─── 4. Byte Mem-Fill Loop Recognition ──────────────────────────────────────
function tryMemFillLoop(mod: MirModule, fn: MirFunc, hdr: i32, inLoop: u8*, info: i32*): bool {
  unsafe {
    let pre = info[0];
    let latch = info[1];
    let body = info[2];
    let exitBlk = info[3];
    let exitIsThen = info[4];
    if (exitIsThen != 0) return false;
    if (fn.blkParamCount[hdr] != 1) return false;
    if (getEdgeArgCount(fn, pre, hdr) != 1 || getEdgeArgCount(fn, latch, hdr) != 1) return false;

    let iv = fn.argPool[fn.blkParamStart[hdr]];
    let ivTy = fn.valTy[iv];
    if (!isInt32Or64Ty(mod, ivTy)) return false;
    let ivBits = intBits(mod, ivTy);
    if (ivBits != 32) return false; // `mem.fill` length is i32 in MIR interpreter.

    let iInit = getEdgeArg(fn, pre, hdr, 0);
    if (!isConstEqMasked(fn, iInit, 0 as i64, ivBits)) return false;
    let iNext = getEdgeArg(fn, latch, hdr, 0);
    if (!matchIncByOne(fn, iNext, iv, ivBits)) return false;

    // Header condition must be `iv <s n` or `iv <u n` with loop-invariant `n`.
    let cond = followCopies(fn, fn.blkCondVal[hdr]);
    if (cond < 0 || cond >= fn.valCount) return false;
    let ci = fn.valDefInst[cond];
    if (ci < 0 || (fn.instOp[ci] as i32) != MIR_OP_ICMP || (fn.instArgCount[ci] as i32) != 2) return false;
    let cc = fn.instExtra[ci];
    if (cc != MIR_CC_SLT && cc != MIR_CC_ULT) return false;
    let cLhs = followCopies(fn, fn.argPool[fn.instArgStart[ci]]);
    let cRhs = followCopies(fn, fn.argPool[fn.instArgStart[ci] + 1]);
    if (cLhs != iv) return false;
    if (isValDefinedInLoop(fn, inLoop, cRhs)) return false;
    if (!mod.typeEquals(fn.valTy[cRhs], ivTy)) return false;
    let nVal = cRhs;

    // Check instructions in hdr (and body): only pure ops + EXACTLY ONE byte store `ptr[iv] = val_u8`.
    let storeCount = 0;
    let ptrVal = -1;
    let fillVal = -1;
    let chkBlk = hdr;
    while (chkBlk >= 0) {
      let ii = fn.blkFirstInst[chkBlk];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let flags = fn.instFlags[ii] as i32;
        if (instIsVolatile(flags)) return false;
        if (op == MIR_OP_STORE) {
          if (storeCount > 0) return false;
          if ((fn.instArgCount[ii] as i32) != 2) return false;
          let addr = followCopies(fn, fn.argPool[fn.instArgStart[ii]]);
          let sv = followCopies(fn, fn.argPool[fn.instArgStart[ii] + 1]);
          if (addr < 0 || addr >= fn.valCount || sv < 0 || sv >= fn.valCount) return false;
          if (!isInt8Ty(mod, fn.valTy[sv])) return false;
          if (isValDefinedInLoop(fn, inLoop, sv)) return false;
          let ai = fn.valDefInst[addr];
          if (ai < 0 || (fn.instOp[ai] as i32) != MIR_OP_INDEX_ADDR || (fn.instArgCount[ai] as i32) != 2) return false;
          let stride = fn.instExtra[ai];
          if (stride != 1) return false;
          let base = followCopies(fn, fn.argPool[fn.instArgStart[ai]]);
          let idx = followCopies(fn, fn.argPool[fn.instArgStart[ai] + 1]);
          if (idx != iv || isValDefinedInLoop(fn, inLoop, base)) return false;
          if (base < 0 || base >= fn.valCount || mod.tyKind[fn.valTy[base]] != MIR_TY_PTR) return false;
          ptrVal = base;
          fillVal = sv;
          storeCount = 1;
        } else if (
          op != MIR_OP_ADD &&
          op != MIR_OP_SUB &&
          op != MIR_OP_ICMP &&
          op != MIR_OP_INDEX_ADDR &&
          op != MIR_OP_CONST_INT &&
          op != MIR_OP_COPY
        ) {
          return false;
        } else if ((op == MIR_OP_ADD || op == MIR_OP_SUB) && instOvfMode(flags) != OVF_WRAP) {
          return false;
        }
        let d = fn.instDstVal[ii];
        if (d >= 0 && hasUseOutsideLoop(fn, inLoop, exitBlk, false, d)) return false;
        ii = fn.instNext[ii];
      }
      if (chkBlk == body) break;
      chkBlk = body;
    }
    if (storeCount != 1 || ptrVal < 0 || fillVal < 0) return false;

    // Require `iv` is dead on exit (no outside uses or exit block params referencing it).
    if (hasUseOutsideLoop(fn, inLoop, exitBlk, false, iv)) return false;
    let eArgStart = getEdgeArgStart(fn, hdr, exitBlk);
    let eArgCount = getEdgeArgCount(fn, hdr, exitBlk);
    if (eArgCount != fn.blkParamCount[exitBlk]) return false;
    for (let k = 0; k < eArgCount; k += 1) {
      let ev = followCopies(fn, fn.argPool[eArgStart + k]);
      if (isValDefinedInLoop(fn, inLoop, ev)) return false;
    }

    // For ULT, guard against lengths > INT32_MAX since `mem.fill` takes signed i32 length in interp.
    if (cc == MIR_CC_ULT && (!isConstIntVal(fn, nVal) || (getConstIntVal(fn, nVal) as i32) <= 0)) {
      return false;
    }

    let bld = new MirBuilder(mod, fn);
    let hdrReg = fn.blkRegionId[hdr];
    let fillBlk = bld.addBlock(hdrReg);

    // Emit guard in `pre`: if (0 < n) goto fillBlk else goto exitBlk(exitArgs).
    bld.positionAtBlock(pre);
    let zeroV = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, 0 as i64, 0);
    let guard = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, zeroV, nVal);
    bld.setTermBr(pre, guard, fillBlk, 0, 0, exitBlk, eArgStart, eArgCount);

    // Emit `mem.fill(ptr, fillVal, n)` in `fillBlk` -> exitBlk(exitArgs).
    bld.positionAtBlock(fillBlk);
    bld.appendInst3(MIR_OP_MEM_FILL, TY_MIR_VOID, 0, 0, 0 as i64, 0, ptrVal, fillVal, nVal);
    bld.setTermJmp(fillBlk, exitBlk, eArgStart, eArgCount);
    return true;
  }
}

// ─── 5. Element Mem-Copy Loop Recognition (Wave 1B) ─────────────────────────
function scalarByteSize(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 0;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_BOOL) return 1;
    if (k == MIR_TY_F32) return 4;
    if (k == MIR_TY_F64) return 8;
    if (k == MIR_TY_INT) {
      let b = mod.tyBits[ty];
      if (b == 8 || b == 16 || b == 32 || b == 64) return b >> 3;
    }
  }
  return 0;
}

function areStaticDisjointCopyBases(fn: MirFunc, a: i32, b: i32): bool {
  if (a == b) return true;
  if (a < 0 || a >= fn.valCount || b < 0 || b >= fn.valCount) return false;
  unsafe {
    let da = fn.valDefInst[a];
    let db = fn.valDefInst[b];
    if (da < 0 || db < 0) return false;
    let oa = fn.instOp[da] as i32;
    let ob = fn.instOp[db] as i32;
    if (oa == MIR_OP_STACK_SLOT && ob == MIR_OP_STACK_SLOT) return da != db;
    if (oa == MIR_OP_STACK_SLOT && ob == MIR_OP_STR_ADDR) return true;
    if (oa == MIR_OP_STR_ADDR && ob == MIR_OP_STACK_SLOT) return true;
  }
  return false;
}

function tryMemCopyLoop(mod: MirModule, fn: MirFunc, hdr: i32, inLoop: u8*, info: i32*): bool {
  unsafe {
    let pre = info[0];
    let latch = info[1];
    let body = info[2];
    let exitBlk = info[3];
    let exitIsThen = info[4];
    if (exitIsThen != 0) return false;
    if (fn.blkParamCount[hdr] != 1) return false;
    if (getEdgeArgCount(fn, pre, hdr) != 1 || getEdgeArgCount(fn, latch, hdr) != 1) return false;

    let iv = fn.argPool[fn.blkParamStart[hdr]];
    let ivTy = fn.valTy[iv];
    if (!isInt32Or64Ty(mod, ivTy)) return false;
    let ivBits = intBits(mod, ivTy);
    if (ivBits != 32) return false; // `mem.copy` length is i32 in MIR interpreter / WASM.

    let iInit = getEdgeArg(fn, pre, hdr, 0);
    if (!isConstEqMasked(fn, iInit, 0 as i64, ivBits)) return false;
    let iNext = getEdgeArg(fn, latch, hdr, 0);
    if (!matchIncByOne(fn, iNext, iv, ivBits)) return false;

    let cond = followCopies(fn, fn.blkCondVal[hdr]);
    if (cond < 0 || cond >= fn.valCount) return false;
    let ci = fn.valDefInst[cond];
    if (ci < 0 || (fn.instOp[ci] as i32) != MIR_OP_ICMP || (fn.instArgCount[ci] as i32) != 2) return false;
    let cc = fn.instExtra[ci];
    if (cc != MIR_CC_SLT && cc != MIR_CC_ULT) return false;
    let cLhs = followCopies(fn, fn.argPool[fn.instArgStart[ci]]);
    let cRhs = followCopies(fn, fn.argPool[fn.instArgStart[ci] + 1]);
    if (cLhs != iv || isValDefinedInLoop(fn, inLoop, cRhs)) return false;
    if (!mod.typeEquals(fn.valTy[cRhs], ivTy)) return false;
    let nVal = cRhs;

    // Require EXACTLY ONE non-volatile load and ONE non-volatile store with store after load.
    let loadCount = 0;
    let storeCount = 0;
    let loadSeq = -1;
    let storeSeq = -1;
    let loadDst = -1;
    let srcBase = -1;
    let dstBase = -1;
    let elemSz = 0;
    let seq = 0;
    let chkBlk = hdr;
    while (chkBlk >= 0) {
      let ii = fn.blkFirstInst[chkBlk];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let flags = fn.instFlags[ii] as i32;
        if (instIsVolatile(flags)) return false;
        if (op == MIR_OP_LOAD) {
          if (loadCount > 0 || (fn.instArgCount[ii] as i32) != 1) return false;
          let addr = followCopies(fn, fn.argPool[fn.instArgStart[ii]]);
          let ld = fn.instDstVal[ii];
          if (addr < 0 || addr >= fn.valCount || ld < 0 || ld >= fn.valCount) return false;
          let ai = fn.valDefInst[addr];
          if (ai < 0 || (fn.instOp[ai] as i32) != MIR_OP_INDEX_ADDR || (fn.instArgCount[ai] as i32) != 2) return false;
          let stride = fn.instExtra[ai];
          if (stride != 1 && stride != 2 && stride != 4 && stride != 8) return false;
          if (scalarByteSize(mod, fn.instTy[ii]) != stride) return false;
          let base = followCopies(fn, fn.argPool[fn.instArgStart[ai]]);
          let idx = followCopies(fn, fn.argPool[fn.instArgStart[ai] + 1]);
          if (idx != iv || isValDefinedInLoop(fn, inLoop, base)) return false;
          if (base < 0 || base >= fn.valCount || mod.tyKind[fn.valTy[base]] != MIR_TY_PTR) return false;
          srcBase = base;
          loadDst = ld;
          elemSz = stride;
          loadSeq = seq;
          loadCount = 1;
        } else if (op == MIR_OP_STORE) {
          if (storeCount > 0 || (fn.instArgCount[ii] as i32) != 2) return false;
          let addr = followCopies(fn, fn.argPool[fn.instArgStart[ii]]);
          let sv = followCopies(fn, fn.argPool[fn.instArgStart[ii] + 1]);
          if (addr < 0 || addr >= fn.valCount || sv < 0 || sv >= fn.valCount) return false;
          if (loadCount != 1 || sv != loadDst) return false;
          let ai = fn.valDefInst[addr];
          if (ai < 0 || (fn.instOp[ai] as i32) != MIR_OP_INDEX_ADDR || (fn.instArgCount[ai] as i32) != 2) return false;
          let stride = fn.instExtra[ai];
          if (stride != elemSz) return false;
          let base = followCopies(fn, fn.argPool[fn.instArgStart[ai]]);
          let idx = followCopies(fn, fn.argPool[fn.instArgStart[ai] + 1]);
          if (idx != iv || isValDefinedInLoop(fn, inLoop, base)) return false;
          if (base < 0 || base >= fn.valCount || mod.tyKind[fn.valTy[base]] != MIR_TY_PTR) return false;
          dstBase = base;
          storeSeq = seq;
          storeCount = 1;
        } else if (
          op != MIR_OP_ADD &&
          op != MIR_OP_SUB &&
          op != MIR_OP_ICMP &&
          op != MIR_OP_INDEX_ADDR &&
          op != MIR_OP_CONST_INT &&
          op != MIR_OP_COPY
        ) {
          return false;
        } else if ((op == MIR_OP_ADD || op == MIR_OP_SUB) && instOvfMode(flags) != OVF_WRAP) {
          return false;
        }
        let d = fn.instDstVal[ii];
        if (d >= 0 && hasUseOutsideLoop(fn, inLoop, exitBlk, false, d)) return false;
        seq += 1;
        ii = fn.instNext[ii];
      }
      if (chkBlk == body) break;
      chkBlk = body;
    }
    if (loadCount != 1 || storeCount != 1 || loadSeq >= storeSeq) return false;
    if (srcBase < 0 || dstBase < 0 || elemSz <= 0) return false;

    if (hasUseOutsideLoop(fn, inLoop, exitBlk, false, iv)) return false;
    let eArgStart = getEdgeArgStart(fn, hdr, exitBlk);
    let eArgCount = getEdgeArgCount(fn, hdr, exitBlk);
    if (eArgCount != fn.blkParamCount[exitBlk]) return false;
    for (let k = 0; k < eArgCount; k += 1) {
      let ev = followCopies(fn, fn.argPool[eArgStart + k]);
      if (isValDefinedInLoop(fn, inLoop, ev)) return false;
    }

    // For ULT, require positive signed i32 bound (or <= maxElems) so `byteLen` fits signed i32.
    let maxElems = 2147483647 / elemSz;
    if (cc == MIR_CC_ULT) {
      if (!isConstIntVal(fn, nVal)) return false;
      let nc = getConstIntVal(fn, nVal) as i32;
      if (nc <= 0 || nc > maxElems) return false;
    } else if (elemSz > 1 && isConstIntVal(fn, nVal)) {
      let nc = getConstIntVal(fn, nVal) as i32;
      if (nc > maxElems) return false;
    }

    let isDisjoint = areStaticDisjointCopyBases(fn, dstBase, srcBase);
    let bld = new MirBuilder(mod, fn);
    let hdrReg = fn.blkRegionId[hdr];
    let copyBlk = bld.addBlock(hdrReg);
    let checkBlk = -1;
    if (!isDisjoint) checkBlk = bld.addBlock(hdrReg);

    // Emit count guard in `pre`.
    bld.positionAtBlock(pre);
    let zeroV = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, 0 as i64, 0);
    let countOk = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, zeroV, nVal);
    if (elemSz > 1 && cc == MIR_CC_SLT && !isConstIntVal(fn, nVal)) {
      let maxV = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, maxElems as i64, 0);
      let notOvf = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, nVal, maxV);
      countOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, countOk, notOvf);
    }

    if (isDisjoint) {
      bld.setTermBr(pre, countOk, copyBlk, 0, 0, exitBlk, eArgStart, eArgCount);
      bld.positionAtBlock(copyBlk);
      let byteLen = nVal;
      if (elemSz > 1) {
        let szV = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, elemSz as i64, 0);
        byteLen = bld.appendInst2(MIR_OP_MUL, ivTy, 0, 0, 0 as i64, 0, nVal, szV);
      }
      bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, 0, dstBase, srcBase, byteLen);
      bld.setTermJmp(copyBlk, exitBlk, eArgStart, eArgCount);
      return true;
    }

    // Runtime overlap guard: forward scalar copy matches memmove iff `dst <=u src || (dst - src) >=u byteLen`.
    bld.setTermBr(pre, countOk, checkBlk, 0, 0, exitBlk, eArgStart, eArgCount);

    bld.positionAtBlock(checkBlk);
    let byteLen = nVal;
    if (elemSz > 1) {
      let szV = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, elemSz as i64, 0);
      byteLen = bld.appendInst2(MIR_OP_MUL, ivTy, 0, 0, 0 as i64, 0, nVal, szV);
    }
    let dstInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, dstBase);
    let srcInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, srcBase);
    let leSafe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, dstInt, srcInt);
    let diff = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, dstInt, srcInt);
    let geSafe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, 0, diff, byteLen);
    let safe = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, 0, leSafe, geSafe);
    let hArgStart = fn.argCount;
    fn.pushArg(iInit);
    bld.setTermBr(checkBlk, safe, copyBlk, 0, 0, hdr, hArgStart, 1);

    bld.positionAtBlock(copyBlk);
    bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, 0, dstBase, srcBase, byteLen);
    bld.setTermJmp(copyBlk, exitBlk, eArgStart, eArgCount);
    return true;
  }
}

@alloc(ManualScratch)
export function mirRunIdiom(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  let changed = 0;

  // 1. Rotate fusion (O(N) single pass, safe even on large functions).
  changed += runRotateFusion(mod, fn);

  // Skip loop idiom scans on very large functions.
  if (fn.instCount > 4096) return changed;

  let scMark = scratchMark();
  let nb = fn.blkCount;
  let inLoopCap = nb + 1;
  unsafe {
    let inLoop = scratchAlloc(inLoopCap as usize) as u8*;
    let info = scratchAlloc(20 as usize) as i32*;
    let loopChanged = 0;

    for (let h = 0; h < nb; h += 1) {
      if (fn.blkCount >= inLoopCap) {
        inLoopCap = fn.blkCount + 16;
        inLoop = scratchAlloc(inLoopCap as usize) as u8*;
      }
      if (fn.rpoPos[h] < 0) continue;
      if (tryCtzLoop(mod, fn, h, inLoop)) {
        loopChanged += 1;
        mirAnalyzeFunc(fn);
        continue;
      }
      if (!collectSimpleLoop(fn, h, inLoop, info)) continue;
      if (tryPopcntLoop(mod, fn, h, inLoop, info)) {
        loopChanged += 1;
        mirAnalyzeFunc(fn);
        continue;
      }
      if (tryMemFillLoop(mod, fn, h, inLoop, info)) {
        loopChanged += 1;
        mirAnalyzeFunc(fn);
        continue;
      }
      if (tryMemCopyLoop(mod, fn, h, inLoop, info)) {
        loopChanged += 1;
        mirAnalyzeFunc(fn);
        continue;
      }
    }
    changed += loopChanged;
  }
  scratchReset(scMark);
  return changed;
}

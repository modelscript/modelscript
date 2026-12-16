// SPDX-License-Identifier: AGPL-3.0-or-later
// SSA Middle-End Optimizer: SCCP/Const-Fold, Dominator GVN & Ownership MemOpt,
// E-Graph Equality Saturation (FMA & algebraic rewrites), LICM, SSE2 Loop Vectorizer, and DCE.
import { scratchAlloc as alloc } from "../../stage0/arena";
import {
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
  isPtrType,
} from "../../stage0/checker";
import { stdArenaMark, stdArenaReset } from "../../std/alloc/arena";
import {
  EG_ADD,
  EG_CONST,
  EG_MUL,
  EG_SUB,
  EG_VAR,
  EGraph,
  ENode,
  egraphAdd,
  egraphFind,
  egraphNew,
  egraphRebuild,
  egraphSaturate,
  egraphUnion,
} from "../../std/graph/rewrite";
import {
  CC_EQ,
  CC_GE,
  CC_GT,
  CC_LE,
  CC_LT,
  CC_NE,
  IF_DEAD,
  IF_NOALIAS,
  IF_NOTRAP,
  OP_ADD,
  OP_AND,
  OP_ASHR,
  OP_BLK_PARAM,
  OP_CALL,
  OP_CMP,
  OP_CONST_F64,
  OP_CONST_I64,
  OP_COPY,
  OP_FADD,
  OP_FCMP,
  OP_FDIV,
  OP_FMA,
  OP_FMUL,
  OP_FNEG,
  OP_FSUB,
  OP_FTOI,
  OP_ITOF,
  OP_LOAD,
  OP_LOAD_GLOBAL,
  OP_LNOT,
  OP_MUL,
  OP_NEG,
  OP_NOP,
  OP_NOT,
  OP_OR,
  OP_PARAM,
  OP_SDIV,
  OP_SELECT,
  OP_SEXT,
  OP_SHL,
  OP_SREM,
  OP_STORE,
  OP_STORE_GLOBAL,
  OP_STR_ADDR,
  OP_SUB,
  OP_VEC_ADD,
  OP_VEC_FMA,
  OP_VEC_HADD,
  OP_VEC_LOAD,
  OP_VEC_MUL,
  OP_VEC_SPLAT,
  OP_VEC_STORE,
  OP_VEC_SUB,
  OP_XOR,
  SsaBlock,
  SsaFunc,
  SsaInst,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  VF_CONST,
  VF_NOALIAS,
  VF_NOTRAP,
  VF_VEC2,
  VF_VEC4,
  ssaAddBlock,
  ssaAddBlockParam,
  ssaAddInst,
  ssaAllocCallArgs,
  ssaAllocJmpArgs,
  ssaAppendExistingInst,
  ssaBlockPtr,
  ssaComputeDomTree,
  ssaComputeLoops,
  ssaComputeRpoAndPreds,
  ssaDominates,
  ssaInstPtr,
  ssaRemoveInst,
  ssaSetTermBr,
  ssaSetTermJmp,
  ssaSetTermRet,
} from "./ssa-ir";

// ============================================================================
// Common Helpers
// ============================================================================

const LAT_UNDEF: i32 = 0;
const LAT_CONST: i32 = 1;
const LAT_OVERDEF: i32 = 2;

let ssaTargetVecLanes: i32 = 2;

export function ssaSetTargetVecLanes(lanes: i32): void {
  ssaTargetVecLanes = (lanes == 4) ? 4 : 2;
}

struct ValMap {
  repPtr: ptr<i32>;
  cap: i32;
}

@unsafe
function i64BitsToF64(scratch8: usize, bits: i64): f64 {
  store<i64>(scratch8, bits);
  return load<f64>(scratch8);
}

@unsafe
function f64ToI64Bits(scratch8: usize, val: f64): i64 {
  store<f64>(scratch8, val);
  return load<i64>(scratch8);
}

@unsafe
function isFloatTy(ty: i32): bool {
  return ty == TY_F64 || ty == TY_F32;
}

@unsafe
function isIntTy(ty: i32): bool {
  return (
    ty == TY_I32 ||
    ty == TY_I64 ||
    ty == TY_U32 ||
    ty == TY_U64 ||
    ty == TY_USIZE ||
    ty == TY_I8 ||
    ty == TY_U8 ||
    ty == TY_I16 ||
    ty == TY_U16 ||
    ty == TY_BOOL
  );
}

@unsafe
function newValMap(initCap: i32): usize {
  let cap: i32 = initCap < 64 ? 64 : initCap;
  let vmPtr: usize = alloc(sizeof(ValMap));
  let vm: ValMap = changetype<ValMap>(vmPtr);
  vm.cap = cap;
  vm.repPtr = alloc(cap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < cap; i++) vm.repPtr[i] = -1;
  return vmPtr;
}

@unsafe
function ensureValMapCap(vmPtr: usize, need: i32): void {
  let vm: ValMap = changetype<ValMap>(vmPtr);
  if (need <= vm.cap) return;
  let newCap: i32 = vm.cap * 2;
  while (newCap < need) newCap *= 2;
  let np: ptr<i32> = alloc(newCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < vm.cap; i++) np[i] = vm.repPtr[i];
  for (let i: i32 = vm.cap; i < newCap; i++) np[i] = -1;
  vm.repPtr = np;
  vm.cap = newCap;
}

@unsafe
function resolveVal(vmPtr: usize, v: i32): i32 {
  let vm: ValMap = changetype<ValMap>(vmPtr);
  if (v < 0 || v >= vm.cap) return v;
  let cur: i32 = v;
  let steps: i32 = 0;
  while (cur >= 0 && cur < vm.cap && steps < vm.cap) {
    let p: i32 = vm.repPtr[cur];
    if (p < 0 || p == cur) break;
    cur = p;
    steps += 1;
  }
  let root: i32 = cur;
  cur = v;
  steps = 0;
  while (cur >= 0 && cur < vm.cap && steps < vm.cap) {
    let p: i32 = vm.repPtr[cur];
    if (p < 0 || p == root) break;
    vm.repPtr[cur] = root;
    cur = p;
    steps += 1;
  }
  return root;
}

@unsafe
function setValReplace(vmPtr: usize, fromVal: i32, toVal: i32): void {
  if (fromVal < 0 || toVal < 0) return;
  let maxIdx: i32 = fromVal > toVal ? fromVal + 1 : toVal + 1;
  ensureValMapCap(vmPtr, maxIdx);
  let rTo: i32 = resolveVal(vmPtr, toVal);
  if (rTo == fromVal) return;
  let vm: ValMap = changetype<ValMap>(vmPtr);
  vm.repPtr[fromVal] = rTo;
}

@unsafe
function rewriteBlockUses(f: SsaFunc, bi: i32, vmPtr: usize): void {
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
  let instId: i32 = blk.firstInst;
  while (instId >= 0) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
    let nxt: i32 = inst.nextInst;
    if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
      if (inst.op == OP_CALL) {
        let start: i32 = inst.arg0;
        let cnt: i32 = inst.arg1;
        for (let k: i32 = 0; k < cnt; k++) {
          f.callArgsPtr[start + k] = resolveVal(vmPtr, f.callArgsPtr[start + k]);
        }
      } else {
        if (inst.arg0 >= 0) inst.arg0 = resolveVal(vmPtr, inst.arg0);
        if (inst.arg1 >= 0) inst.arg1 = resolveVal(vmPtr, inst.arg1);
        if (inst.arg2 >= 0) inst.arg2 = resolveVal(vmPtr, inst.arg2);
      }
    }
    instId = nxt;
  }
  if (blk.termOp == TERM_BR && blk.condVal >= 0) {
    blk.condVal = resolveVal(vmPtr, blk.condVal);
  }
  if (blk.termOp == TERM_RET && blk.retVal >= 0) {
    blk.retVal = resolveVal(vmPtr, blk.retVal);
  }
  for (let k: i32 = 0; k < blk.jmpArg0Count; k++) {
    f.jmpArgsPtr[blk.jmpArg0Start + k] = resolveVal(vmPtr, f.jmpArgsPtr[blk.jmpArg0Start + k]);
  }
  for (let k: i32 = 0; k < blk.jmpArg1Count; k++) {
    f.jmpArgsPtr[blk.jmpArg1Start + k] = resolveVal(vmPtr, f.jmpArgsPtr[blk.jmpArg1Start + k]);
  }
}

@unsafe
function rewriteAllUses(f: SsaFunc, vmPtr: usize): void {
  for (let bi: i32 = 0; bi < f.blockCount; bi++) {
    rewriteBlockUses(f, bi, vmPtr);
  }
}

@unsafe
function computeUseCounts(f: SsaFunc): ptr<i32> {
  let cnt: ptr<i32> = alloc((f.valCount > 0 ? f.valCount : 1) * 4) as ptr<i32>;
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let instId: i32 = blk.firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        if (inst.op == OP_CALL) {
          for (let k: i32 = 0; k < inst.arg1; k++) {
            let av: i32 = f.callArgsPtr[inst.arg0 + k];
            if (av >= 0 && av < f.valCount) cnt[av] += 1;
          }
        } else {
          if (inst.arg0 >= 0 && inst.arg0 < f.valCount) cnt[inst.arg0] += 1;
          if (inst.arg1 >= 0 && inst.arg1 < f.valCount) cnt[inst.arg1] += 1;
          if (inst.arg2 >= 0 && inst.arg2 < f.valCount) cnt[inst.arg2] += 1;
        }
      }
      instId = inst.nextInst;
    }
    if (blk.termOp == TERM_BR && blk.condVal >= 0 && blk.condVal < f.valCount) {
      cnt[blk.condVal] += 1;
    }
    if (blk.termOp == TERM_RET && blk.retVal >= 0 && blk.retVal < f.valCount) {
      cnt[blk.retVal] += 1;
    }
    for (let k: i32 = 0; k < blk.jmpArg0Count; k++) {
      let av: i32 = f.jmpArgsPtr[blk.jmpArg0Start + k];
      if (av >= 0 && av < f.valCount) cnt[av] += 1;
    }
    for (let k: i32 = 0; k < blk.jmpArg1Count; k++) {
      let av: i32 = f.jmpArgsPtr[blk.jmpArg1Start + k];
      if (av >= 0 && av < f.valCount) cnt[av] += 1;
    }
  }
  return cnt;
}

@unsafe
function ensureCfgAnalysis(fnPtr: usize): void {
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;
  if (f.rpoCount <= 0) {
    ssaComputeRpoAndPreds(fnPtr);
    ssaComputeDomTree(fnPtr);
    ssaComputeLoops(fnPtr);
  }
}

// ============================================================================
// Pass 1: SCCP / Constant Folding, Branch Simplification & Algebraic Identities
// ============================================================================

@unsafe
function maskIntByType(val: i64, ty: i32): i64 {
  if (ty == TY_BOOL) return val != (0 as i64) ? (1 as i64) : (0 as i64);
  if (ty == TY_I8) return (val << (56 as i64)) >> (56 as i64);
  if (ty == TY_U8) return val & (255 as i64);
  if (ty == TY_I16) return (val << (48 as i64)) >> (48 as i64);
  if (ty == TY_U16) return val & (65535 as i64);
  if (ty == TY_I32) return (val as i32) as i64;
  if (ty == TY_U32) {
    let mask32: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
    return val & mask32;
  }
  return val;
}

@unsafe
function evalCmpI64(cc: i32, a: i64, b: i64, is64: bool): i64 {
  if (is64) {
    if (cc == CC_EQ) return a == b ? (1 as i64) : (0 as i64);
    if (cc == CC_NE) return a != b ? (1 as i64) : (0 as i64);
    if (cc == CC_LT) return a < b ? (1 as i64) : (0 as i64);
    if (cc == CC_LE) return a <= b ? (1 as i64) : (0 as i64);
    if (cc == CC_GT) return a > b ? (1 as i64) : (0 as i64);
    if (cc == CC_GE) return a >= b ? (1 as i64) : (0 as i64);
    return 0 as i64;
  }
  let a32: i32 = a as i32;
  let b32: i32 = b as i32;
  if (cc == CC_EQ) return a32 == b32 ? (1 as i64) : (0 as i64);
  if (cc == CC_NE) return a32 != b32 ? (1 as i64) : (0 as i64);
  if (cc == CC_LT) return a32 < b32 ? (1 as i64) : (0 as i64);
  if (cc == CC_LE) return a32 <= b32 ? (1 as i64) : (0 as i64);
  if (cc == CC_GT) return a32 > b32 ? (1 as i64) : (0 as i64);
  if (cc == CC_GE) return a32 >= b32 ? (1 as i64) : (0 as i64);
  return 0 as i64;
}

@unsafe
function evalCmpF64(cc: i32, a: f64, b: f64): i64 {
  if (cc == CC_EQ) return a == b ? (1 as i64) : (0 as i64);
  if (cc == CC_NE) return a != b ? (1 as i64) : (0 as i64);
  if (cc == CC_LT) return a < b ? (1 as i64) : (0 as i64);
  if (cc == CC_LE) return a <= b ? (1 as i64) : (0 as i64);
  if (cc == CC_GT) return a > b ? (1 as i64) : (0 as i64);
  if (cc == CC_GE) return a >= b ? (1 as i64) : (0 as i64);
  return 0 as i64;
}

@unsafe
function meetSccpValue(
  latPtr: ptr<i32>,
  cValPtr: ptr<i64>,
  dst: i32,
  srcLat: i32,
  srcConst: i64
): bool {
  if (srcLat == LAT_UNDEF) return false;
  let curLat: i32 = latPtr[dst];
  if (curLat == LAT_OVERDEF) return false;
  if (srcLat == LAT_OVERDEF) {
    latPtr[dst] = LAT_OVERDEF;
    return true;
  }
  if (curLat == LAT_UNDEF) {
    latPtr[dst] = LAT_CONST;
    cValPtr[dst] = srcConst;
    return true;
  }
  if (cValPtr[dst] != srcConst) {
    latPtr[dst] = LAT_OVERDEF;
    return true;
  }
  return false;
}

@unsafe
function propagateEdgeArgs(
  f: SsaFunc,
  targetBlkId: i32,
  argStart: i32,
  argCount: i32,
  blkExec: ptr<i32>,
  latPtr: ptr<i32>,
  cValPtr: ptr<i64>
): bool {
  if (targetBlkId < 0 || targetBlkId >= f.blockCount) return false;
  let changed: bool = false;
  if (blkExec[targetBlkId] == 0) {
    blkExec[targetBlkId] = 1;
    changed = true;
  }
  let tBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, targetBlkId));
  let cnt: i32 = argCount < tBlk.paramCount ? argCount : tBlk.paramCount;
  for (let k: i32 = 0; k < cnt; k++) {
    let argVal: i32 = f.jmpArgsPtr[argStart + k];
    let pVal: i32 = f.blockParamsPtr[tBlk.paramStart + k];
    if (argVal >= 0 && pVal >= 0) {
      if (meetSccpValue(latPtr, cValPtr, pVal, latPtr[argVal], cValPtr[argVal])) {
        changed = true;
      }
    }
  }
  return changed;
}

@unsafe
function posPow2Shift(c: i64): i32 {
  if (c <= (1 as i64)) return -1;
  if ((c & (c - (1 as i64))) != (0 as i64)) return -1;
  let k: i32 = 0;
  let v: i64 = c;
  while (v > (1 as i64) && k < 63) {
    v = v >> (1 as i64);
    k += 1;
  }
  return k;
}

@unsafe
function isValProvenNonNegByDom(
  f: SsaFunc,
  bId: i32,
  v: i32,
  vmPtr: usize,
  latPtr: ptr<i32>,
  cValPtr: ptr<i64>
): bool {
  let cur: i32 = bId;
  let steps: i32 = 0;
  while (cur > 0 && steps < f.blockCount) {
    steps += 1;
    let curBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, cur));
    let p: i32 = f.idomPtr[cur];
    if (p < 0 || p == cur) break;
    if (curBlk.predCount == 1) {
      let pBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, p));
      if (pBlk.termOp == TERM_BR && pBlk.condVal >= 0 && pBlk.succ0 != pBlk.succ1) {
        let cDef: i32 = f.valDefInstPtr[pBlk.condVal];
        if (cDef >= 0) {
          let cmp: SsaInst = changetype<SsaInst>(ssaInstPtr(f, cDef));
          if (cmp.op == OP_CMP && (cmp.flags & IF_DEAD) == 0) {
            let ca0: i32 = resolveVal(vmPtr, cmp.arg0);
            let ca1: i32 = resolveVal(vmPtr, cmp.arg1);
            let isTrueBranch: bool = cur == pBlk.succ0;
            let cc: i32 = cmp.aux;
            if (ca0 == v && ca1 >= 0 && ca1 < f.valCount && latPtr[ca1] == LAT_CONST) {
              let c: i64 = cValPtr[ca1];
              if (isTrueBranch) {
                if ((cc == CC_EQ || cc == CC_GE) && c >= (0 as i64)) return true;
                if (cc == CC_GT && c >= (-1 as i64)) return true;
              } else {
                if ((cc == CC_NE || cc == CC_LT) && c >= (0 as i64)) return true;
                if (cc == CC_LE && c >= (-1 as i64)) return true;
              }
            } else if (ca1 == v && ca0 >= 0 && ca0 < f.valCount && latPtr[ca0] == LAT_CONST) {
              let c: i64 = cValPtr[ca0];
              if (isTrueBranch) {
                if ((cc == CC_EQ || cc == CC_LE) && c >= (0 as i64)) return true;
                if (cc == CC_LT && c >= (-1 as i64)) return true;
              } else {
                if ((cc == CC_NE || cc == CC_GT) && c >= (0 as i64)) return true;
                if (cc == CC_GE && c >= (-1 as i64)) return true;
              }
            }
          }
        }
      }
    }
    cur = p;
  }
  return false;
}

@unsafe
function setInstConst(f: SsaFunc, instId: i32, isF: bool, bits: i64): void {
  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
  let dst: i32 = inst.dstVal;
  inst.op = isF ? OP_CONST_F64 : OP_CONST_I64;
  inst.arg0 = -1;
  inst.arg1 = -1;
  inst.arg2 = -1;
  inst.imm64 = bits;
  inst.aux = 0;
  inst.flags = IF_PURE;
  if (dst >= 0) {
    f.valFlagsPtr[dst] = f.valFlagsPtr[dst] | VF_CONST;
    f.valConstPtr[dst] = bits;
  }
}

@unsafe
function sccpEvalInst(
  f: SsaFunc,
  inst: SsaInst,
  latPtr: ptr<i32>,
  cValPtr: ptr<i64>,
  scratch8: usize
): bool {
  let op: i32 = inst.op;
  let dst: i32 = inst.dstVal;
  if (dst < 0 || op == OP_NOP || (inst.flags & IF_DEAD) != 0) return false;

  if (op == OP_CONST_I64 || op == OP_CONST_F64) {
    return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, inst.imm64);
  }
  if (op == OP_BLK_PARAM) return false;

  if (
    op == OP_PARAM ||
    op == OP_STR_ADDR ||
    op == OP_LOAD ||
    op == OP_LOAD_GLOBAL ||
    op == OP_CALL ||
    op == OP_VEC_LOAD
  ) {
    return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
  }

  let a0: i32 = inst.arg0;
  let a1: i32 = inst.arg1;
  let a2: i32 = inst.arg2;
  let l0: i32 = a0 >= 0 ? latPtr[a0] : LAT_OVERDEF;
  let l1: i32 = a1 >= 0 ? latPtr[a1] : LAT_OVERDEF;
  let l2: i32 = a2 >= 0 ? latPtr[a2] : LAT_OVERDEF;
  let v0: i64 = a0 >= 0 ? cValPtr[a0] : (0 as i64);
  let v1: i64 = a1 >= 0 ? cValPtr[a1] : (0 as i64);
  let v2: i64 = a2 >= 0 ? cValPtr[a2] : (0 as i64);

  if (op == OP_COPY) {
    if (l0 == LAT_UNDEF) return false;
    if (l0 == LAT_OVERDEF) return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
    let res: i64 = isFloatTy(inst.ty) ? v0 : maskIntByType(v0, inst.ty);
    return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, res);
  }

  if (op == OP_SELECT) {
    if (a1 >= 0 && a1 == a2 && l1 != LAT_UNDEF) {
      return meetSccpValue(latPtr, cValPtr, dst, l1, v1);
    }
    if (l0 == LAT_UNDEF) return false;
    if (l0 == LAT_CONST) {
      let chosenLat: i32 = v0 != (0 as i64) ? l1 : l2;
      let chosenVal: i64 = v0 != (0 as i64) ? v1 : v2;
      return meetSccpValue(latPtr, cValPtr, dst, chosenLat, chosenVal);
    }
    if (l1 == LAT_OVERDEF || l2 == LAT_OVERDEF) {
      return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
    }
    if (l1 == LAT_CONST && l2 == LAT_CONST) {
      if (v1 == v2) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, v1);
      return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
    }
    return false;
  }

  // Unary ops
  if (op == OP_NEG || op == OP_NOT || op == OP_LNOT || op == OP_FNEG || op == OP_ITOF || op == OP_FTOI || op == OP_SEXT) {
    if (l0 == LAT_UNDEF) return false;
    if (l0 == LAT_OVERDEF) return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);

    if (op == OP_NEG) {
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType((0 as i64) - v0, inst.ty));
    }
    if (op == OP_NOT) {
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(~v0, inst.ty));
    }
    if (op == OP_LNOT) {
      let b: i64 = v0 == (0 as i64) ? (1 as i64) : (0 as i64);
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, b);
    }
    if (op == OP_FNEG) {
      let fv: f64 = -i64BitsToF64(scratch8, v0);
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, f64ToI64Bits(scratch8, fv));
    }
    if (op == OP_SEXT) {
      let sv: i64 = maskIntByType(v0, inst.aux);
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(sv, inst.ty));
    }
    if (op == OP_ITOF) {
      let srcTy: i32 = inst.aux;
      let fv: f64 = 0.0;
      if (srcTy == TY_I32 || srcTy == TY_I16 || srcTy == TY_I8) {
        fv = (maskIntByType(v0, srcTy) as i32) as f64;
      } else if (srcTy == TY_U32 || srcTy == TY_U16 || srcTy == TY_U8 || srcTy == TY_BOOL) {
        fv = maskIntByType(v0, srcTy) as f64;
      } else if (srcTy == TY_U64 || srcTy == TY_USIZE) {
        fv = (v0 as u64) as f64;
      } else {
        fv = v0 as f64;
      }
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, f64ToI64Bits(scratch8, fv));
    }
    if (op == OP_FTOI) {
      let fv: f64 = i64BitsToF64(scratch8, v0);
      // Avoid trapping on NaN or out-of-range conversions
      if (fv != fv) return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
      if (inst.ty == TY_I32 || inst.ty == TY_U32 || inst.ty == TY_I16 || inst.ty == TY_U16 || inst.ty == TY_I8 || inst.ty == TY_U8) {
        if (fv < -2147483648.0 || fv > 2147483647.0) {
          return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
        }
      } else {
        if (fv < -9223372036854774784.0 || fv > 9223372036854774784.0) {
          return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
        }
      }
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(fv as i64, inst.ty));
    }
  }

  // Binary ops: handle absorbing zero/identity cases when one side is OVERDEF, else standard SCCP
  if (
    (op >= OP_ADD && op <= OP_ASHR) ||
    (op >= OP_FADD && op <= OP_FDIV) ||
    op == OP_CMP ||
    op == OP_FCMP
  ) {
    // Absorbing constants when other side is non-undef
    if (op == OP_MUL || op == OP_AND) {
      if ((l0 == LAT_CONST && v0 == (0 as i64) && l1 != LAT_UNDEF) || (l1 == LAT_CONST && v1 == (0 as i64) && l0 != LAT_UNDEF)) {
        return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, 0 as i64);
      }
    }
    if (op == OP_FMUL && inst.ty == TY_F64) {
      let zBits: i64 = f64ToI64Bits(scratch8, 0.0);
      if ((l0 == LAT_CONST && v0 == zBits && l1 != LAT_UNDEF) || (l1 == LAT_CONST && v1 == zBits && l0 != LAT_UNDEF)) {
        return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, zBits);
      }
    }
    if (l0 == LAT_UNDEF || l1 == LAT_UNDEF) return false;
    if (l0 == LAT_OVERDEF || l1 == LAT_OVERDEF) {
      return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
    }

    if (op == OP_ADD) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(v0 + v1, inst.ty));
    if (op == OP_SUB) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(v0 - v1, inst.ty));
    if (op == OP_MUL) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(v0 * v1, inst.ty));
    if (op == OP_AND) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(v0 & v1, inst.ty));
    if (op == OP_OR) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(v0 | v1, inst.ty));
    if (op == OP_XOR) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(v0 ^ v1, inst.ty));

    if (op == OP_SDIV || op == OP_SREM) {
      let minI64: i64 = (1 as i64) << (63 as i64);
      if (inst.ty == TY_I32) {
        let a32: i32 = v0 as i32;
        let b32: i32 = v1 as i32;
        if (b32 == 0 || (a32 == -2147483648 && b32 == -1)) {
          return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
        }
        let r32: i32 = op == OP_SDIV ? (a32 / b32) : (a32 % b32);
        return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, r32 as i64);
      }
      if (v1 == (0 as i64) || (v0 == minI64 && v1 == (-1 as i64))) {
        return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
      }
      let r64: i64 = op == OP_SDIV ? (v0 / v1) : (v0 % v1);
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(r64, inst.ty));
    }

    if (op == OP_SHL) {
      if (inst.ty == TY_I32 || inst.ty == TY_U32) {
        let r: i32 = (v0 as i32) << ((v1 as i32) & 31);
        return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(r as i64, inst.ty));
      }
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(v0 << (v1 & (63 as i64)), inst.ty));
    }
    if (op == OP_ASHR) {
      if (inst.ty == TY_I32 || inst.ty == TY_U32) {
        let r: i32 = (v0 as i32) >> ((v1 as i32) & 31);
        return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(r as i64, inst.ty));
      }
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, maskIntByType(v0 >> (v1 & (63 as i64)), inst.ty));
    }

    if (op == OP_CMP) {
      return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, evalCmpI64(inst.aux, v0, v1, inst.imm64 != (0 as i64)));
    }

    let fa: f64 = i64BitsToF64(scratch8, v0);
    let fb: f64 = i64BitsToF64(scratch8, v1);
    if (op == OP_FADD) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, f64ToI64Bits(scratch8, fa + fb));
    if (op == OP_FSUB) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, f64ToI64Bits(scratch8, fa - fb));
    if (op == OP_FMUL) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, f64ToI64Bits(scratch8, fa * fb));
    if (op == OP_FDIV) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, f64ToI64Bits(scratch8, fa / fb));
    if (op == OP_FCMP) return meetSccpValue(latPtr, cValPtr, dst, LAT_CONST, evalCmpF64(inst.aux, fa, fb));
  }

  return meetSccpValue(latPtr, cValPtr, dst, LAT_OVERDEF, 0 as i64);
}

@unsafe
function isFiniteF64Bits(scratch8: usize, bits: i64): bool {
  let fv: f64 = i64BitsToF64(scratch8, bits);
  return fv == fv && (fv - fv) == 0.0;
}

@unsafe
function isSameF64CancelTerm(
  f: SsaFunc,
  latPtr: ptr<i32>,
  cValPtr: ptr<i64>,
  vCount: i32,
  scratch8: usize,
  termVal: i32,
  cVal: i32,
  cOk: bool,
  cBits: i64
): bool {
  if (termVal < 0 || cVal < 0) return false;
  if (termVal == cVal) {
    if (cOk) return isFiniteF64Bits(scratch8, cBits);
    return true;
  }
  if (!cOk || !isFiniteF64Bits(scratch8, cBits)) return false;
  let tOk: bool = (termVal < vCount && latPtr[termVal] == LAT_CONST) || ((f.valFlagsPtr[termVal] & VF_CONST) != 0);
  if (!tOk) return false;
  let tBits: i64 = (termVal < vCount && latPtr[termVal] == LAT_CONST) ? cValPtr[termVal] : f.valConstPtr[termVal];
  return tBits == cBits;
}

@unsafe
export function ssaConstFoldAndSimplify(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;
  ensureCfgAnalysis(fnPtr);

  let scratch8: usize = alloc(8);
  let zeroF64Bits: i64 = f64ToI64Bits(scratch8, 0.0);
  let oneF64Bits: i64 = f64ToI64Bits(scratch8, 1.0);
  let cfgChanged: bool = false;

  for (let round: i32 = 0; round < 3; round++) {
    let vCount: i32 = f.valCount > 0 ? f.valCount : 1;
    let latPtr: ptr<i32> = alloc(vCount * 4) as ptr<i32>;
    let cValPtr: ptr<i64> = alloc(vCount * 8) as ptr<i64>;
    let blkExec: ptr<i32> = alloc(f.blockCount * 4) as ptr<i32>;

    for (let v: i32 = 0; v < f.valCount; v++) {
      if ((f.valFlagsPtr[v] & VF_CONST) != 0) {
        latPtr[v] = LAT_CONST;
        cValPtr[v] = f.valConstPtr[v];
      } else {
        latPtr[v] = LAT_UNDEF;
        cValPtr[v] = 0 as i64;
      }
    }

    // Entry block parameters (if any) cannot be assumed constant
    let blk0: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, 0));
    for (let k: i32 = 0; k < blk0.paramCount; k++) {
      let pv: i32 = f.blockParamsPtr[blk0.paramStart + k];
      if (pv >= 0 && pv < f.valCount) latPtr[pv] = LAT_OVERDEF;
    }

    blkExec[0] = 1;
    let sccpChanged: bool = true;
    let iters: i32 = 0;
    while (sccpChanged && iters < 64) {
      sccpChanged = false;
      iters += 1;
      for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
        let bId: i32 = f.rpoPtr[ri];
        if (blkExec[bId] == 0) continue;
        let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
        let instId: i32 = blk.firstInst;
        while (instId >= 0) {
          let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
          if (sccpEvalInst(f, inst, latPtr, cValPtr, scratch8)) {
            sccpChanged = true;
          }
          instId = inst.nextInst;
        }
        if (blk.termOp == TERM_JMP) {
          if (propagateEdgeArgs(f, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count, blkExec, latPtr, cValPtr)) {
            sccpChanged = true;
          }
        } else if (blk.termOp == TERM_BR) {
          let cv: i32 = blk.condVal;
          let cLat: i32 = cv >= 0 && cv < f.valCount ? latPtr[cv] : LAT_OVERDEF;
          if (cLat == LAT_CONST) {
            if (cValPtr[cv] != (0 as i64)) {
              if (propagateEdgeArgs(f, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count, blkExec, latPtr, cValPtr)) {
                sccpChanged = true;
              }
            } else {
              if (propagateEdgeArgs(f, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count, blkExec, latPtr, cValPtr)) {
                sccpChanged = true;
              }
            }
          } else if (cLat == LAT_OVERDEF) {
            if (propagateEdgeArgs(f, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count, blkExec, latPtr, cValPtr)) {
              sccpChanged = true;
            }
            if (propagateEdgeArgs(f, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count, blkExec, latPtr, cValPtr)) {
              sccpChanged = true;
            }
          }
        }
      }
    }

    let vmPtr: usize = newValMap(f.valCount + 64);
    let anySimplify: bool = false;

    // Simplify constant-condition branches and materialize constant block params
    for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
      let bId: i32 = f.rpoPtr[ri];
      if (blkExec[bId] == 0) continue;
      let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));

      if (bId != 0) {
        for (let k: i32 = 0; k < blk.paramCount; k++) {
          let pv: i32 = f.blockParamsPtr[blk.paramStart + k];
          if (pv >= 0 && pv < vCount && latPtr[pv] == LAT_CONST && (f.valFlagsPtr[pv] & VF_CONST) == 0) {
            f.valFlagsPtr[pv] = f.valFlagsPtr[pv] | VF_CONST;
            f.valConstPtr[pv] = cValPtr[pv];
            let pTy: i32 = f.valTypePtr[pv];
            let cOp: i32 = isFloatTy(pTy) ? OP_CONST_F64 : OP_CONST_I64;
            let insBefore: i32 = blk.firstInst;
            while (insBefore >= 0) {
              let biInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, insBefore));
              if (biInst.op != OP_PARAM && biInst.op != OP_BLK_PARAM) break;
              insBefore = biInst.nextInst;
            }
            let cInstId: i32 = ssaInsertBefore(f, bId, insBefore, cOp, pTy, -1, -1, -1, cValPtr[pv], 0, true);
            let cValId: i32 = changetype<SsaInst>(ssaInstPtr(f, cInstId)).dstVal;
            setValReplace(vmPtr, pv, cValId);
            anySimplify = true;
          }
        }
      }

      blk = changetype<SsaBlock>(ssaBlockPtr(f, bId));
      if (blk.termOp == TERM_BR && blk.condVal >= 0 && blk.condVal < vCount) {
        let cv: i32 = blk.condVal;
        if (latPtr[cv] == LAT_CONST) {
          if (cValPtr[cv] != (0 as i64)) {
            ssaSetTermJmp(f, bId, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
          } else {
            ssaSetTermJmp(f, bId, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
          }
          cfgChanged = true;
          anySimplify = true;
        }
      }
    }

    // Materialize folded constants and apply algebraic identities + strength reduction
    for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
      let bId: i32 = f.rpoPtr[ri];
      if (blkExec[bId] == 0) continue;
      let instId: i32 = changetype<SsaBlock>(ssaBlockPtr(f, bId)).firstInst;
      while (instId >= 0) {
        let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
        let nxt: i32 = inst.nextInst;
        let op: i32 = inst.op;
        if (op == OP_NOP || (inst.flags & IF_DEAD) != 0 || op == OP_BLK_PARAM || op == OP_PARAM) {
          instId = nxt;
          continue;
        }

        if (op == OP_CALL) {
          for (let k: i32 = 0; k < inst.arg1; k++) {
            f.callArgsPtr[inst.arg0 + k] = resolveVal(vmPtr, f.callArgsPtr[inst.arg0 + k]);
          }
          instId = nxt;
          continue;
        }

        if (inst.arg0 >= 0) inst.arg0 = resolveVal(vmPtr, inst.arg0);
        if (inst.arg1 >= 0) inst.arg1 = resolveVal(vmPtr, inst.arg1);
        if (inst.arg2 >= 0) inst.arg2 = resolveVal(vmPtr, inst.arg2);

        let dst: i32 = inst.dstVal;
        if (dst >= 0 && dst < vCount && latPtr[dst] == LAT_CONST && op != OP_CONST_I64 && op != OP_CONST_F64) {
          setInstConst(f, instId, isFloatTy(inst.ty), cValPtr[dst]);
          anySimplify = true;
          instId = nxt;
          continue;
        }

        let a0: i32 = inst.arg0;
        let a1: i32 = inst.arg1;
        let a2: i32 = inst.arg2;
        let c0Ok: bool = a0 >= 0 && ((a0 < vCount && latPtr[a0] == LAT_CONST) || (f.valFlagsPtr[a0] & VF_CONST) != 0);
        let c1Ok: bool = a1 >= 0 && ((a1 < vCount && latPtr[a1] == LAT_CONST) || (f.valFlagsPtr[a1] & VF_CONST) != 0);
        let c0Val: i64 = c0Ok ? (a0 < vCount && latPtr[a0] == LAT_CONST ? cValPtr[a0] : f.valConstPtr[a0]) : (0 as i64);
        let c1Val: i64 = c1Ok ? (a1 < vCount && latPtr[a1] == LAT_CONST ? cValPtr[a1] : f.valConstPtr[a1]) : (0 as i64);

        if (op == OP_COPY && dst >= 0 && a0 >= 0) {
          let srcTy: i32 = f.valTypePtr[a0];
          if (srcTy == inst.ty || (isPtrType(srcTy) && isPtrType(inst.ty))) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          }
          instId = nxt;
          continue;
        }

        if (op == OP_SELECT && dst >= 0) {
          if (c0Ok) {
            setValReplace(vmPtr, dst, c0Val != (0 as i64) ? a1 : a2);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (a1 >= 0 && a1 == a2) {
            setValReplace(vmPtr, dst, a1);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          }
          instId = nxt;
          continue;
        }

        if (op == OP_ADD && dst >= 0) {
          if (c1Ok && c1Val == (0 as i64)) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (c0Ok && c0Val == (0 as i64)) {
            setValReplace(vmPtr, dst, a1);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          }
        } else if (op == OP_SUB && dst >= 0) {
          if (c1Ok && c1Val == (0 as i64)) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (a0 >= 0 && a0 == a1) {
            setInstConst(f, instId, false, 0 as i64);
            anySimplify = true;
          }
        } else if (op == OP_MUL && dst >= 0) {
          if (c1Ok && c1Val == (1 as i64)) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (c0Ok && c0Val == (1 as i64)) {
            setValReplace(vmPtr, dst, a1);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if ((c1Ok && c1Val == (0 as i64)) || (c0Ok && c0Val == (0 as i64))) {
            setInstConst(f, instId, false, 0 as i64);
            anySimplify = true;
          } else if (c1Ok) {
            let sh: i32 = posPow2Shift(c1Val);
            if (sh > 0 && (inst.ty != TY_I32 || sh < 31)) {
              let shInst: i32 = ssaInsertBefore(f, bId, instId, OP_CONST_I64, inst.ty, -1, -1, -1, sh as i64, 0, true);
              let shVal: i32 = changetype<SsaInst>(ssaInstPtr(f, shInst)).dstVal;
              let curI: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
              curI.op = OP_SHL;
              curI.arg1 = shVal;
              anySimplify = true;
            }
          } else if (c0Ok) {
            let sh: i32 = posPow2Shift(c0Val);
            if (sh > 0 && (inst.ty != TY_I32 || sh < 31)) {
              let shInst: i32 = ssaInsertBefore(f, bId, instId, OP_CONST_I64, inst.ty, -1, -1, -1, sh as i64, 0, true);
              let shVal: i32 = changetype<SsaInst>(ssaInstPtr(f, shInst)).dstVal;
              let curI: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
              curI.op = OP_SHL;
              curI.arg0 = a1;
              curI.arg1 = shVal;
              anySimplify = true;
            }
          }
        } else if (op == OP_XOR && dst >= 0) {
          if (a0 >= 0 && a0 == a1) {
            setInstConst(f, instId, false, 0 as i64);
            anySimplify = true;
          } else if (c1Ok && c1Val == (0 as i64)) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (c0Ok && c0Val == (0 as i64)) {
            setValReplace(vmPtr, dst, a1);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          }
        } else if (op == OP_AND && dst >= 0) {
          if ((c1Ok && c1Val == (0 as i64)) || (c0Ok && c0Val == (0 as i64))) {
            setInstConst(f, instId, false, 0 as i64);
            anySimplify = true;
          } else if (a0 >= 0 && a0 == a1) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          }
        } else if (op == OP_OR && dst >= 0) {
          if (c1Ok && c1Val == (0 as i64)) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (c0Ok && c0Val == (0 as i64)) {
            setValReplace(vmPtr, dst, a1);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (a0 >= 0 && a0 == a1) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          }
        } else if ((op == OP_SHL || op == OP_ASHR) && dst >= 0) {
          if (c1Ok && c1Val == (0 as i64)) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          }
        } else if (op == OP_SDIV && dst >= 0) {
          if (c1Ok && c1Val == (1 as i64)) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (c1Ok && a0 >= 0) {
            let sh: i32 = posPow2Shift(c1Val);
            if (sh > 0 && (inst.ty != TY_I32 || sh < 31)) {
              if (
                inst.ty == TY_U32 ||
                inst.ty == TY_U64 ||
                inst.ty == TY_USIZE ||
                (f.valFlagsPtr[a0] & VF_NOTRAP) != 0 ||
                isValProvenNonNegByDom(f, bId, a0, vmPtr, latPtr, cValPtr)
              ) {
                let shInst: i32 = ssaInsertBefore(f, bId, instId, OP_CONST_I64, inst.ty, -1, -1, -1, sh as i64, 0, true);
                let shVal: i32 = changetype<SsaInst>(ssaInstPtr(f, shInst)).dstVal;
                let curI: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
                curI.op = OP_ASHR;
                curI.arg1 = shVal;
                anySimplify = true;
              }
            }
          }
        } else if (op == OP_FMUL && inst.ty == TY_F64 && dst >= 0) {
          if (c1Ok && c1Val == oneF64Bits) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (c0Ok && c0Val == oneF64Bits) {
            setValReplace(vmPtr, dst, a1);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if ((c1Ok && c1Val == zeroF64Bits) || (c0Ok && c0Val == zeroF64Bits)) {
            setInstConst(f, instId, true, zeroF64Bits);
            anySimplify = true;
          }
        } else if (op == OP_FADD && inst.ty == TY_F64 && dst >= 0) {
          if (c1Ok && c1Val == zeroF64Bits) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (c0Ok && c0Val == zeroF64Bits) {
            setValReplace(vmPtr, dst, a1);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (a0 >= 0 && a1 >= 0) {
            let simplified: bool = false;
            let d0: i32 = f.valDefInstPtr[a0];
            if (d0 >= 0) {
              let subI: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d0));
              if (subI.op == OP_FSUB && (subI.flags & IF_DEAD) == 0 && subI.ty == TY_F64) {
                let sa0: i32 = resolveVal(vmPtr, subI.arg0);
                let sa1: i32 = resolveVal(vmPtr, subI.arg1);
                if (sa0 >= 0 && isSameF64CancelTerm(f, latPtr, cValPtr, vCount, scratch8, sa1, a1, c1Ok, c1Val)) {
                  setValReplace(vmPtr, dst, sa0);
                  ssaRemoveInst(f, instId);
                  anySimplify = true;
                  simplified = true;
                }
              }
            }
            if (!simplified) {
              let d1: i32 = f.valDefInstPtr[a1];
              if (d1 >= 0) {
                let subI: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d1));
                if (subI.op == OP_FSUB && (subI.flags & IF_DEAD) == 0 && subI.ty == TY_F64) {
                  let sa0: i32 = resolveVal(vmPtr, subI.arg0);
                  let sa1: i32 = resolveVal(vmPtr, subI.arg1);
                  if (sa0 >= 0 && isSameF64CancelTerm(f, latPtr, cValPtr, vCount, scratch8, sa1, a0, c0Ok, c0Val)) {
                    setValReplace(vmPtr, dst, sa0);
                    ssaRemoveInst(f, instId);
                    anySimplify = true;
                  }
                }
              }
            }
          }
        } else if (op == OP_FSUB && inst.ty == TY_F64 && dst >= 0) {
          if (c1Ok && c1Val == zeroF64Bits) {
            setValReplace(vmPtr, dst, a0);
            ssaRemoveInst(f, instId);
            anySimplify = true;
          } else if (a0 >= 0 && a0 == a1) {
            setInstConst(f, instId, true, zeroF64Bits);
            anySimplify = true;
          } else if (a0 >= 0 && a1 >= 0) {
            let d0: i32 = f.valDefInstPtr[a0];
            if (d0 >= 0) {
              let addI: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d0));
              if (addI.op == OP_FADD && (addI.flags & IF_DEAD) == 0 && addI.ty == TY_F64) {
                let aa0: i32 = resolveVal(vmPtr, addI.arg0);
                let aa1: i32 = resolveVal(vmPtr, addI.arg1);
                if (aa0 >= 0 && isSameF64CancelTerm(f, latPtr, cValPtr, vCount, scratch8, aa1, a1, c1Ok, c1Val)) {
                  setValReplace(vmPtr, dst, aa0);
                  ssaRemoveInst(f, instId);
                  anySimplify = true;
                } else if (aa1 >= 0 && isSameF64CancelTerm(f, latPtr, cValPtr, vCount, scratch8, aa0, a1, c1Ok, c1Val)) {
                  setValReplace(vmPtr, dst, aa1);
                  ssaRemoveInst(f, instId);
                  anySimplify = true;
                }
              }
            }
          }
        }

        instId = nxt;
      }
    }

    rewriteAllUses(f, vmPtr);
    if (cfgChanged) {
      ssaComputeRpoAndPreds(fnPtr);
      ssaComputeDomTree(fnPtr);
      ssaComputeLoops(fnPtr);
      cfgChanged = false;
    }
    if (!anySimplify) break;
  }
}

// ============================================================================
// Pass 2: Dominator-Tree GVN & Ownership-Aware Load/Store Optimization
// ============================================================================

struct GvnEntry {
  op: i32;
  ty: i32;
  arg0: i32;
  arg1: i32;
  arg2: i32;
  imm64: i64;
  aux: i32;
  dstVal: i32;
}

struct MemEntry {
  baseVal: i32;
  idxVal: i32;
  imm64: i64;
  aux: i32;
  aliasRegion: i32;
  isNoAlias: i32;
  ty: i32;
  valId: i32;
}

struct GvnCtx {
  fPtr: usize;
  vmPtr: usize;
  gvnBuf: usize;
  gvnCount: i32;
  gvnCap: i32;
  memBuf: usize;
  memCount: i32;
  memCap: i32;
  domFirstChild: ptr<i32>;
  domNextSib: ptr<i32>;
}

@unsafe
function isGvnPureOp(op: i32): bool {
  if (op == OP_CONST_I64 || op == OP_CONST_F64 || op == OP_COPY) return true;
  if (op >= OP_ADD && op <= OP_LNOT) return true;
  if (op >= OP_FADD && op <= OP_SEXT) return true;
  if (op >= OP_VEC_ADD && op <= OP_VEC_HADD) return true;
  return false;
}

@unsafe
function isCommutativePureOp(op: i32): bool {
  return (
    op == OP_ADD ||
    op == OP_MUL ||
    op == OP_AND ||
    op == OP_OR ||
    op == OP_XOR ||
    op == OP_FADD ||
    op == OP_FMUL ||
    op == OP_VEC_ADD ||
    op == OP_VEC_MUL
  );
}

@unsafe
function flipCc(cc: i32): i32 {
  if (cc == CC_LT) return CC_GT;
  if (cc == CC_LE) return CC_GE;
  if (cc == CC_GT) return CC_LT;
  if (cc == CC_GE) return CC_LE;
  return cc;
}

@unsafe
function lookupGvn(ctx: GvnCtx, op: i32, ty: i32, a0: i32, a1: i32, a2: i32, imm64: i64, aux: i32): i32 {
  for (let i: i32 = ctx.gvnCount - 1; i >= 0; i--) {
    let e: GvnEntry = changetype<GvnEntry>(ctx.gvnBuf + ((i * sizeof(GvnEntry)) as usize));
    if (
      e.op == op &&
      e.ty == ty &&
      e.arg0 == a0 &&
      e.arg1 == a1 &&
      e.arg2 == a2 &&
      e.imm64 == imm64 &&
      e.aux == aux
    ) {
      return e.dstVal;
    }
  }
  return -1;
}

@unsafe
function pushGvn(ctx: GvnCtx, op: i32, ty: i32, a0: i32, a1: i32, a2: i32, imm64: i64, aux: i32, dstVal: i32): void {
  if (ctx.gvnCount >= ctx.gvnCap) {
    let newCap: i32 = ctx.gvnCap * 2;
    let nb: usize = alloc(newCap * sizeof(GvnEntry));
    for (let i: i32 = 0; i < ctx.gvnCount; i++) {
      let src: GvnEntry = changetype<GvnEntry>(ctx.gvnBuf + ((i * sizeof(GvnEntry)) as usize));
      let dst: GvnEntry = changetype<GvnEntry>(nb + ((i * sizeof(GvnEntry)) as usize));
      dst.op = src.op;
      dst.ty = src.ty;
      dst.arg0 = src.arg0;
      dst.arg1 = src.arg1;
      dst.arg2 = src.arg2;
      dst.imm64 = src.imm64;
      dst.aux = src.aux;
      dst.dstVal = src.dstVal;
    }
    ctx.gvnBuf = nb;
    ctx.gvnCap = newCap;
  }
  let e: GvnEntry = changetype<GvnEntry>(ctx.gvnBuf + ((ctx.gvnCount * sizeof(GvnEntry)) as usize));
  e.op = op;
  e.ty = ty;
  e.arg0 = a0;
  e.arg1 = a1;
  e.arg2 = a2;
  e.imm64 = imm64;
  e.aux = aux;
  e.dstVal = dstVal;
  ctx.gvnCount += 1;
}

@unsafe
function findMemEntry(ctx: GvnCtx, baseVal: i32, idxVal: i32, imm64: i64, aux: i32, ty: i32): i32 {
  let f: SsaFunc = changetype<SsaFunc>(ctx.fPtr);
  for (let i: i32 = ctx.memCount - 1; i >= 0; i--) {
    let m: MemEntry = changetype<MemEntry>(ctx.memBuf + ((i * sizeof(MemEntry)) as usize));
    if (
      m.baseVal == baseVal &&
      m.idxVal == idxVal &&
      m.imm64 == imm64 &&
      m.aux == aux &&
      m.ty == ty &&
      m.valId >= 0 &&
      f.valTypePtr[m.valId] == ty
    ) {
      return m.valId;
    }
  }
  return -1;
}

@unsafe
function pushMemEntry(
  ctx: GvnCtx,
  baseVal: i32,
  idxVal: i32,
  imm64: i64,
  aux: i32,
  aliasRegion: i32,
  isNoAlias: i32,
  ty: i32,
  valId: i32
): void {
  if (ctx.memCount >= ctx.memCap) {
    let newCap: i32 = ctx.memCap * 2;
    let nb: usize = alloc(newCap * sizeof(MemEntry));
    for (let i: i32 = 0; i < ctx.memCount; i++) {
      let src: MemEntry = changetype<MemEntry>(ctx.memBuf + ((i * sizeof(MemEntry)) as usize));
      let dst: MemEntry = changetype<MemEntry>(nb + ((i * sizeof(MemEntry)) as usize));
      dst.baseVal = src.baseVal;
      dst.idxVal = src.idxVal;
      dst.imm64 = src.imm64;
      dst.aux = src.aux;
      dst.aliasRegion = src.aliasRegion;
      dst.isNoAlias = src.isNoAlias;
      dst.ty = src.ty;
      dst.valId = src.valId;
    }
    ctx.memBuf = nb;
    ctx.memCap = newCap;
  }
  let m: MemEntry = changetype<MemEntry>(ctx.memBuf + ((ctx.memCount * sizeof(MemEntry)) as usize));
  m.baseVal = baseVal;
  m.idxVal = idxVal;
  m.imm64 = imm64;
  m.aux = aux;
  m.aliasRegion = aliasRegion;
  m.isNoAlias = isNoAlias;
  m.ty = ty;
  m.valId = valId;
  ctx.memCount += 1;
}

@unsafe
function invalidateMemByRegion(ctx: GvnCtx, reg: i32, isNoAlias: i32): void {
  if (reg == 0 || isNoAlias == 0) {
    ctx.memCount = 0;
    return;
  }
  let w: i32 = 0;
  for (let i: i32 = 0; i < ctx.memCount; i++) {
    let src: MemEntry = changetype<MemEntry>(ctx.memBuf + ((i * sizeof(MemEntry)) as usize));
    if (src.aliasRegion != 0 && src.aliasRegion != reg && src.isNoAlias != 0) {
      if (w != i) {
        let dst: MemEntry = changetype<MemEntry>(ctx.memBuf + ((w * sizeof(MemEntry)) as usize));
        dst.baseVal = src.baseVal;
        dst.idxVal = src.idxVal;
        dst.imm64 = src.imm64;
        dst.aux = src.aux;
        dst.aliasRegion = src.aliasRegion;
        dst.isNoAlias = src.isNoAlias;
        dst.ty = src.ty;
        dst.valId = src.valId;
      }
      w += 1;
    }
  }
  ctx.memCount = w;
}

@unsafe
function snapshotMem(ctx: GvnCtx): usize {
  if (ctx.memCount <= 0) return 0;
  let snap: usize = alloc(ctx.memCount * sizeof(MemEntry));
  for (let i: i32 = 0; i < ctx.memCount; i++) {
    let src: MemEntry = changetype<MemEntry>(ctx.memBuf + ((i * sizeof(MemEntry)) as usize));
    let dst: MemEntry = changetype<MemEntry>(snap + ((i * sizeof(MemEntry)) as usize));
    dst.baseVal = src.baseVal;
    dst.idxVal = src.idxVal;
    dst.imm64 = src.imm64;
    dst.aux = src.aux;
    dst.aliasRegion = src.aliasRegion;
    dst.isNoAlias = src.isNoAlias;
    dst.ty = src.ty;
    dst.valId = src.valId;
  }
  return snap;
}

@unsafe
function restoreMem(ctx: GvnCtx, snap: usize, cnt: i32): void {
  ctx.memCount = cnt;
  if (cnt <= 0 || snap == 0) return;
  for (let i: i32 = 0; i < cnt; i++) {
    let src: MemEntry = changetype<MemEntry>(snap + ((i * sizeof(MemEntry)) as usize));
    let dst: MemEntry = changetype<MemEntry>(ctx.memBuf + ((i * sizeof(MemEntry)) as usize));
    dst.baseVal = src.baseVal;
    dst.idxVal = src.idxVal;
    dst.imm64 = src.imm64;
    dst.aux = src.aux;
    dst.aliasRegion = src.aliasRegion;
    dst.isNoAlias = src.isNoAlias;
    dst.ty = src.ty;
    dst.valId = src.valId;
  }
}

@unsafe
function gvnWalkBlock(ctx: GvnCtx, bId: i32): void {
  let f: SsaFunc = changetype<SsaFunc>(ctx.fPtr);
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));

  let savedGvnCount: i32 = ctx.gvnCount;
  // Inherit memory state only across single-predecessor direct edges
  let canInheritMem: bool = bId == 0 || (blk.predCount == 1 && f.predsPtr[blk.predStart] == blk.idom);
  if (!canInheritMem) {
    ctx.memCount = 0;
  }

  let instId: i32 = blk.firstInst;
  while (instId >= 0) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
    let nxt: i32 = inst.nextInst;
    let op: i32 = inst.op;

    if (op == OP_NOP || (inst.flags & IF_DEAD) != 0) {
      instId = nxt;
      continue;
    }

    if (op == OP_CALL) {
      for (let k: i32 = 0; k < inst.arg1; k++) {
        f.callArgsPtr[inst.arg0 + k] = resolveVal(ctx.vmPtr, f.callArgsPtr[inst.arg0 + k]);
      }
      ctx.memCount = 0;
      instId = nxt;
      continue;
    }

    if (inst.arg0 >= 0) inst.arg0 = resolveVal(ctx.vmPtr, inst.arg0);
    if (inst.arg1 >= 0) inst.arg1 = resolveVal(ctx.vmPtr, inst.arg1);
    if (inst.arg2 >= 0) inst.arg2 = resolveVal(ctx.vmPtr, inst.arg2);

    if (op == OP_STORE_GLOBAL) {
      // Globals do not alias IF_NOALIAS non-zero regions
      invalidateMemByRegion(ctx, -1, 1);
      instId = nxt;
      continue;
    }

    if (op == OP_LOAD) {
      let baseV: i32 = inst.arg0;
      let idxV: i32 = inst.arg1;
      let hitVal: i32 = findMemEntry(ctx, baseV, idxV, inst.imm64, inst.aux, inst.ty);
      if (hitVal >= 0 && inst.dstVal >= 0) {
        setValReplace(ctx.vmPtr, inst.dstVal, hitVal);
        ssaRemoveInst(f, instId);
      } else if (inst.dstVal >= 0) {
        let isNoA: i32 = (inst.flags & IF_NOALIAS) != 0 ? 1 : 0;
        pushMemEntry(ctx, baseV, idxV, inst.imm64, inst.aux, inst.aliasRegion, isNoA, inst.ty, inst.dstVal);
      }
      instId = nxt;
      continue;
    }

    if (op == OP_STORE) {
      let baseV: i32 = inst.arg0;
      let idxV: i32 = inst.arg1;
      let storedV: i32 = inst.arg2;
      let isNoA: i32 = (inst.flags & IF_NOALIAS) != 0 ? 1 : 0;
      invalidateMemByRegion(ctx, inst.aliasRegion, isNoA);
      if (storedV >= 0) {
        pushMemEntry(ctx, baseV, idxV, inst.imm64, inst.aux, inst.aliasRegion, isNoA, inst.ty, storedV);
      }
      instId = nxt;
      continue;
    }

    if (op == OP_VEC_STORE) {
      let isNoA: i32 = (inst.flags & IF_NOALIAS) != 0 ? 1 : 0;
      invalidateMemByRegion(ctx, inst.aliasRegion, isNoA);
      instId = nxt;
      continue;
    }

    if (inst.dstVal >= 0 && isGvnPureOp(op)) {
      let a0: i32 = inst.arg0;
      let a1: i32 = inst.arg1;
      let a2: i32 = inst.arg2;
      let aux: i32 = inst.aux;

      if (isCommutativePureOp(op) && a0 >= 0 && a1 >= 0 && a1 < a0) {
        let tmp: i32 = a0;
        a0 = a1;
        a1 = tmp;
        inst.arg0 = a0;
        inst.arg1 = a1;
      } else if ((op == OP_CMP || op == OP_FCMP) && a0 >= 0 && a1 >= 0 && a1 < a0) {
        let tmp: i32 = a0;
        a0 = a1;
        a1 = tmp;
        aux = flipCc(aux);
        inst.arg0 = a0;
        inst.arg1 = a1;
        inst.aux = aux;
      } else if (op == OP_FMA && a0 >= 0 && a1 >= 0 && a1 < a0) {
        let tmp: i32 = a0;
        a0 = a1;
        a1 = tmp;
        inst.arg0 = a0;
        inst.arg1 = a1;
      }

      let hit: i32 = lookupGvn(ctx, op, inst.ty, a0, a1, a2, inst.imm64, aux);
      if (hit >= 0) {
        setValReplace(ctx.vmPtr, inst.dstVal, hit);
        ssaRemoveInst(f, instId);
      } else {
        pushGvn(ctx, op, inst.ty, a0, a1, a2, inst.imm64, aux, inst.dstVal);
      }
    }

    instId = nxt;
  }

  // Recurse to dominator-tree children with scoped GVN and memory snapshots
  let savedMemCnt: i32 = ctx.memCount;
  let savedMemSnap: usize = snapshotMem(ctx);

  let child: i32 = ctx.domFirstChild[bId];
  while (child >= 0) {
    restoreMem(ctx, savedMemSnap, savedMemCnt);
    gvnWalkBlock(ctx, child);
    child = ctx.domNextSib[child];
  }

  ctx.gvnCount = savedGvnCount;
  restoreMem(ctx, savedMemSnap, savedMemCnt);
}

@unsafe
export function ssaGvnAndMemOpt(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;
  ensureCfgAnalysis(fnPtr);

  let n: i32 = f.blockCount;
  let firstChild: ptr<i32> = alloc(n * 4) as ptr<i32>;
  let nextSib: ptr<i32> = alloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i++) {
    firstChild[i] = -1;
    nextSib[i] = -1;
  }
  for (let i: i32 = 1; i < n; i++) {
    if (f.rpoPosPtr[i] >= 0) {
      let idom: i32 = f.idomPtr[i];
      if (idom >= 0 && idom < n && idom != i) {
        nextSib[i] = firstChild[idom];
        firstChild[idom] = i;
      }
    }
  }

  let ctxPtr: usize = alloc(sizeof(GvnCtx));
  let ctx: GvnCtx = changetype<GvnCtx>(ctxPtr);
  ctx.fPtr = fnPtr;
  ctx.vmPtr = newValMap(f.valCount + 64);
  ctx.gvnCap = 256;
  ctx.gvnCount = 0;
  ctx.gvnBuf = alloc(ctx.gvnCap * sizeof(GvnEntry));
  ctx.memCap = 64;
  ctx.memCount = 0;
  ctx.memBuf = alloc(ctx.memCap * sizeof(MemEntry));
  ctx.domFirstChild = firstChild;
  ctx.domNextSib = nextSib;

  gvnWalkBlock(ctx, 0);
  rewriteAllUses(f, ctx.vmPtr);
}

// ============================================================================
// Pass 3: E-Graph Equality Saturation & FMA Fusion
// ============================================================================

@unsafe
function internValInEgraph(
  f: SsaFunc,
  egPtr: usize,
  v: i32,
  valToEc: ptr<i32>,
  valToEcCap: i32
): i32 {
  if (v < 0 || v >= valToEcCap) return -1;
  if (valToEc[v] >= 0) return egraphFind(egPtr, valToEc[v]);
  let eg: EGraph = changetype<EGraph>(egPtr);
  if (eg.nodeCount >= 460) return -1;
  let ec: i32 = -1;
  if ((f.valFlagsPtr[v] & VF_CONST) != 0 && !isFloatTy(f.valTypePtr[v])) {
    let imm: i64 = f.valConstPtr[v];
    if (imm == ((imm as i32) as i64)) {
      ec = egraphAdd(egPtr, EG_CONST, -1, -1, imm as i32);
    }
  }
  if (ec < 0) {
    ec = egraphAdd(egPtr, EG_VAR, -1, -1, v);
  }
  valToEc[v] = ec;
  return ec;
}

@unsafe
function findVarInEclass(f: SsaFunc, egPtr: usize, cid: i32, ty: i32, definedOk: ptr<i32>, cap: i32, excludeVal: i32): i32 {
  let eg: EGraph = changetype<EGraph>(egPtr);
  let r: i32 = egraphFind(egPtr, cid);
  for (let i: i32 = 0; i < eg.nodeCount; i++) {
    let n: ENode = changetype<ENode>(eg.nodesPtr + ((i * sizeof(ENode)) as usize));
    if (n.op == EG_VAR && egraphFind(egPtr, n.eclass) == r) {
      let v: i32 = n.imm;
      if (v >= 0 && v < cap && v != excludeVal && definedOk[v] != 0 && f.valTypePtr[v] == ty) {
        return v;
      }
    }
  }
  return -1;
}

@unsafe
function findConstInEclass(egPtr: usize, cid: i32, outVal: ptr<i32>): bool {
  let eg: EGraph = changetype<EGraph>(egPtr);
  let r: i32 = egraphFind(egPtr, cid);
  for (let i: i32 = 0; i < eg.nodeCount; i++) {
    let n: ENode = changetype<ENode>(eg.nodesPtr + ((i * sizeof(ENode)) as usize));
    if (n.op == EG_CONST && egraphFind(egPtr, n.eclass) == r) {
      outVal[0] = n.imm;
      return true;
    }
  }
  return false;
}

@unsafe
function matchMulFactorPair(
  f: SsaFunc,
  m1: SsaInst,
  m2: SsaInst,
  outA: ptr<i32>,
  outB: ptr<i32>,
  outC: ptr<i32>
): bool {
  let a0: i32 = m1.arg0;
  let a1: i32 = m1.arg1;
  let b0: i32 = m2.arg0;
  let b1: i32 = m2.arg1;
  if (a0 < 0 || a1 < 0 || b0 < 0 || b1 < 0) return false;
  if (a1 == b1) { outA[0] = a0; outB[0] = b0; outC[0] = a1; return true; }
  if (a1 == b0) { outA[0] = a0; outB[0] = b1; outC[0] = a1; return true; }
  if (a0 == b1) { outA[0] = a1; outB[0] = b0; outC[0] = a0; return true; }
  if (a0 == b0) { outA[0] = a1; outB[0] = b1; outC[0] = a0; return true; }
  return false;
}

@unsafe
export function ssaEgraphOpt(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;
  ensureCfgAnalysis(fnPtr);

  let useCount: ptr<i32> = computeUseCounts(f);
  let origValCount: i32 = f.valCount;
  let vmPtr: usize = newValMap(origValCount + 64);

  // Track values available before each block (dominated by entry/preds via RPO)
  let definedOk: ptr<i32> = alloc((origValCount > 0 ? origValCount : 1) * 4) as ptr<i32>;
  for (let v: i32 = 0; v < origValCount; v++) {
    let defId: i32 = f.valDefInstPtr[v];
    if (defId < 0) definedOk[v] = 1;
  }

  let outConst: ptr<i32> = alloc(4) as ptr<i32>;
  let outA: ptr<i32> = alloc(4) as ptr<i32>;
  let outB: ptr<i32> = alloc(4) as ptr<i32>;
  let outC: ptr<i32> = alloc(4) as ptr<i32>;
  let valToEc: ptr<i32> = alloc((origValCount > 0 ? origValCount : 1) * 4) as ptr<i32>;

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));

    // Mark values defined outside this block that dominate this block as available
    // (For safety, mark all values defined in strict dominators of bId)
    for (let v: i32 = 0; v < origValCount; v++) {
      let defId: i32 = f.valDefInstPtr[v];
      if (defId >= 0) {
        let defBlk: i32 = changetype<SsaInst>(ssaInstPtr(f, defId)).blockId;
        if (defBlk >= 0 && defBlk != bId && ssaDominates(fnPtr, defBlk, bId)) {
          definedOk[v] = 1;
        } else {
          definedOk[v] = 0;
        }
      }
    }

    // Step A: Build e-graph for integer ADD/SUB/MUL expressions in this block
    let egMark: usize = stdArenaMark();
    let egPtr: usize = egraphNew();
    for (let v: i32 = 0; v < origValCount; v++) valToEc[v] = -1;

    let instId: i32 = blk.firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0 && inst.op != OP_CALL) {
        if (inst.arg0 >= 0) inst.arg0 = resolveVal(vmPtr, inst.arg0);
        if (inst.arg1 >= 0) inst.arg1 = resolveVal(vmPtr, inst.arg1);
        if (inst.arg2 >= 0) inst.arg2 = resolveVal(vmPtr, inst.arg2);
        let dst: i32 = inst.dstVal;
        if (dst >= 0 && dst < origValCount) {
          if (inst.op == OP_ADD || inst.op == OP_SUB || inst.op == OP_MUL) {
            let e0: i32 = internValInEgraph(f, egPtr, inst.arg0, valToEc, origValCount);
            let e1: i32 = internValInEgraph(f, egPtr, inst.arg1, valToEc, origValCount);
            if (e0 >= 0 && e1 >= 0 && changetype<EGraph>(egPtr).nodeCount < 460) {
              let egOp: i32 = inst.op == OP_ADD ? EG_ADD : (inst.op == OP_SUB ? EG_SUB : EG_MUL);
              valToEc[dst] = egraphAdd(egPtr, egOp, e0, e1, 0);
            }
          } else if (inst.op == OP_CONST_I64 && inst.imm64 == ((inst.imm64 as i32) as i64)) {
            if (changetype<EGraph>(egPtr).nodeCount < 460) {
              valToEc[dst] = egraphAdd(egPtr, EG_CONST, -1, -1, inst.imm64 as i32);
            }
          }
        }
      }
      instId = inst.nextInst;
    }

    // Saturate standard algebraic identities in e-graph
    egraphSaturate(egPtr, 4);

    // Saturate (a + b) - b -> a and a * c + b * c -> (a + b) * c
    let eg: EGraph = changetype<EGraph>(egPtr);
    for (let satIter: i32 = 0; satIter < 2; satIter++) {
      let satChanged: i32 = 0;
      let curNodes: i32 = eg.nodeCount;
      for (let ni: i32 = 0; ni < curNodes; ni++) {
        let n: ENode = changetype<ENode>(eg.nodesPtr + ((ni * sizeof(ENode)) as usize));
        let ec: i32 = egraphFind(egPtr, n.eclass);
        if (n.op == EG_SUB) {
          let rL: i32 = egraphFind(egPtr, n.c0);
          let rR: i32 = egraphFind(egPtr, n.c1);
          for (let mi: i32 = 0; mi < curNodes; mi++) {
            let m: ENode = changetype<ENode>(eg.nodesPtr + ((mi * sizeof(ENode)) as usize));
            if (m.op == EG_ADD && egraphFind(egPtr, m.eclass) == rL) {
              if (egraphFind(egPtr, m.c1) == rR) {
                satChanged += egraphUnion(egPtr, ec, m.c0);
              } else if (egraphFind(egPtr, m.c0) == rR) {
                satChanged += egraphUnion(egPtr, ec, m.c1);
              }
            }
          }
        } else if (n.op == EG_ADD && eg.nodeCount < 470) {
          let rL: i32 = egraphFind(egPtr, n.c0);
          let rR: i32 = egraphFind(egPtr, n.c1);
          for (let i1: i32 = 0; i1 < curNodes; i1++) {
            let m1: ENode = changetype<ENode>(eg.nodesPtr + ((i1 * sizeof(ENode)) as usize));
            if (m1.op != EG_MUL || egraphFind(egPtr, m1.eclass) != rL) continue;
            for (let i2: i32 = 0; i2 < curNodes; i2++) {
              let m2: ENode = changetype<ENode>(eg.nodesPtr + ((i2 * sizeof(ENode)) as usize));
              if (m2.op != EG_MUL || egraphFind(egPtr, m2.eclass) != rR) continue;
              let l0: i32 = egraphFind(egPtr, m1.c0);
              let l1: i32 = egraphFind(egPtr, m1.c1);
              let r0: i32 = egraphFind(egPtr, m2.c0);
              let r1: i32 = egraphFind(egPtr, m2.c1);
              let aEc: i32 = -1;
              let bEc: i32 = -1;
              let cEc: i32 = -1;
              if (l1 == r1) { aEc = l0; bEc = r0; cEc = l1; }
              else if (l1 == r0) { aEc = l0; bEc = r1; cEc = l1; }
              else if (l0 == r1) { aEc = l1; bEc = r0; cEc = l0; }
              else if (l0 == r0) { aEc = l1; bEc = r1; cEc = l0; }
              if (cEc >= 0 && eg.nodeCount < 480) {
                let sEc: i32 = egraphAdd(egPtr, EG_ADD, aEc, bEc, 0);
                let fEc: i32 = egraphAdd(egPtr, EG_MUL, sEc, cEc, 0);
                satChanged += egraphUnion(egPtr, ec, fEc);
              }
            }
          }
        }
      }
      egraphRebuild(egPtr);
      if (satChanged == 0) break;
    }

    // Step B: Extract e-graph rewrites & perform FMA fusion in block order
    instId = changetype<SsaBlock>(ssaBlockPtr(f, bId)).firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      let nxt: i32 = inst.nextInst;
      let op: i32 = inst.op;

      if (op == OP_NOP || (inst.flags & IF_DEAD) != 0) {
        instId = nxt;
        continue;
      }

      if (op == OP_CALL) {
        for (let k: i32 = 0; k < inst.arg1; k++) {
          f.callArgsPtr[inst.arg0 + k] = resolveVal(vmPtr, f.callArgsPtr[inst.arg0 + k]);
        }
        instId = nxt;
        continue;
      }

      if (inst.arg0 >= 0) inst.arg0 = resolveVal(vmPtr, inst.arg0);
      if (inst.arg1 >= 0) inst.arg1 = resolveVal(vmPtr, inst.arg1);
      if (inst.arg2 >= 0) inst.arg2 = resolveVal(vmPtr, inst.arg2);

      let dst: i32 = inst.dstVal;
      if (dst >= 0 && dst < origValCount && (op == OP_ADD || op == OP_SUB || op == OP_MUL) && valToEc[dst] >= 0) {
        let ec: i32 = valToEc[dst];
        let repV: i32 = findVarInEclass(f, egPtr, ec, inst.ty, definedOk, origValCount, dst);
        if (repV >= 0) {
          setValReplace(vmPtr, dst, repV);
          ssaRemoveInst(f, instId);
          instId = nxt;
          continue;
        }
        if (findConstInEclass(egPtr, ec, outConst)) {
          setInstConst(f, instId, false, outConst[0] as i64);
          definedOk[dst] = 1;
          instId = nxt;
          continue;
        }

        // Factor a * c + b * c -> (a + b) * c when both multiplications are single-use
        if (op == OP_ADD && inst.arg0 >= 0 && inst.arg1 >= 0 && inst.arg0 < origValCount && inst.arg1 < origValCount) {
          let d0: i32 = f.valDefInstPtr[inst.arg0];
          let d1: i32 = f.valDefInstPtr[inst.arg1];
          if (d0 >= 0 && d1 >= 0 && d0 != d1 && useCount[inst.arg0] == 1 && useCount[inst.arg1] == 1) {
            let m1: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d0));
            let m2: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d1));
            if (
              m1.op == OP_MUL &&
              m2.op == OP_MUL &&
              m1.ty == inst.ty &&
              m2.ty == inst.ty &&
              (m1.flags & IF_DEAD) == 0 &&
              (m2.flags & IF_DEAD) == 0
            ) {
              if (matchMulFactorPair(f, m1, m2, outA, outB, outC)) {
                let fa: i32 = resolveVal(vmPtr, outA[0]);
                let fb: i32 = resolveVal(vmPtr, outB[0]);
                let fc: i32 = resolveVal(vmPtr, outC[0]);
                if (
                  fa >= 0 &&
                  fb >= 0 &&
                  fc >= 0 &&
                  fa < origValCount &&
                  fb < origValCount &&
                  fc < origValCount &&
                  definedOk[fa] != 0 &&
                  definedOk[fb] != 0 &&
                  definedOk[fc] != 0
                ) {
                  let origA0: i32 = inst.arg0;
                  let origA1: i32 = inst.arg1;
                  let addId: i32 = ssaInsertBefore(f, bId, instId, OP_ADD, inst.ty, fa, fb, -1, 0 as i64, 0, true);
                  let addDst: i32 = changetype<SsaInst>(ssaInstPtr(f, addId)).dstVal;
                  let curI: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
                  curI.op = OP_MUL;
                  curI.arg0 = addDst;
                  curI.arg1 = fc;
                  useCount[origA0] = 0;
                  useCount[origA1] = 0;
                  ssaRemoveInst(f, d0);
                  ssaRemoveInst(f, d1);
                  definedOk[dst] = 1;
                  instId = nxt;
                  continue;
                }
              }
            }
          }
        }
      }

      // FMA fusion: OP_FADD(OP_FMUL(a, b), c) or OP_FADD(c, OP_FMUL(a, b)) -> OP_FMA(a, b, c)
      if (op == OP_FADD && inst.ty == TY_F64) {
        let a0: i32 = inst.arg0;
        let a1: i32 = inst.arg1;
        let fused: bool = false;
        if (a0 >= 0 && a0 < origValCount && useCount[a0] == 1) {
          let d0: i32 = f.valDefInstPtr[a0];
          if (d0 >= 0) {
            let mInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d0));
            if (mInst.op == OP_FMUL && mInst.ty == TY_F64 && (mInst.flags & IF_DEAD) == 0) {
              let ma: i32 = resolveVal(vmPtr, mInst.arg0);
              let mb: i32 = resolveVal(vmPtr, mInst.arg1);
              inst.op = OP_FMA;
              inst.arg0 = ma;
              inst.arg1 = mb;
              inst.arg2 = a1;
              useCount[a0] = 0;
              ssaRemoveInst(f, d0);
              fused = true;
            }
          }
        }
        if (!fused && a1 >= 0 && a1 < origValCount && useCount[a1] == 1) {
          let d1: i32 = f.valDefInstPtr[a1];
          if (d1 >= 0) {
            let mInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d1));
            if (mInst.op == OP_FMUL && mInst.ty == TY_F64 && (mInst.flags & IF_DEAD) == 0) {
              let ma: i32 = resolveVal(vmPtr, mInst.arg0);
              let mb: i32 = resolveVal(vmPtr, mInst.arg1);
              inst.op = OP_FMA;
              inst.arg0 = ma;
              inst.arg1 = mb;
              inst.arg2 = a0;
              useCount[a1] = 0;
              ssaRemoveInst(f, d1);
            }
          }
        }
      }

      if (dst >= 0 && dst < origValCount) {
        definedOk[dst] = 1;
      }
      instId = nxt;
    }
    stdArenaReset(egMark);
  }

  rewriteAllUses(f, vmPtr);
}

// ============================================================================
// Pass 3.5: Address Canonicalization & Alias Region Folding
// ============================================================================

@unsafe
function isAddrPreservingCopy(dstTy: i32, srcTy: i32): bool {
  if (dstTy == srcTy) return true;
  let dstWide: bool = isPtrType(dstTy) || dstTy == TY_USIZE || dstTy == TY_I64 || dstTy == TY_U64;
  if (!dstWide) return false;
  return (
    isPtrType(srcTy) ||
    srcTy == TY_USIZE ||
    srcTy == TY_I64 ||
    srcTy == TY_U64 ||
    srcTy == TY_U32 ||
    srcTy == TY_U16 ||
    srcTy == TY_U8 ||
    srcTy == TY_BOOL ||
    srcTy == TY_I32
  );
}

@unsafe
function isUnsignedOrIndexSext(srcTy: i32): bool {
  return (
    srcTy == TY_U8 ||
    srcTy == TY_U16 ||
    srcTy == TY_U32 ||
    srcTy == TY_USIZE ||
    srcTy == TY_BOOL ||
    isPtrType(srcTy)
  );
}

@unsafe
function peelAddrWrappers(f: SsaFunc, v: i32): i32 {
  let cur: i32 = v;
  for (let step: i32 = 0; step < 16; step++) {
    if (cur < 0 || cur >= f.valCount) return cur;
    let d: i32 = f.valDefInstPtr[cur];
    if (d < 0) return cur;
    let di: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d));
    if ((di.flags & IF_DEAD) != 0) return cur;
    if (di.op == OP_COPY && di.arg0 >= 0 && di.arg0 < f.valCount) {
      if (isAddrPreservingCopy(di.ty, f.valTypePtr[di.arg0])) {
        cur = di.arg0;
        continue;
      }
      return cur;
    }
    if (di.op == OP_SEXT && di.arg0 >= 0 && di.arg0 < f.valCount) {
      let srcTy: i32 = di.aux != 0 ? di.aux : f.valTypePtr[di.arg0];
      if (isUnsignedOrIndexSext(srcTy)) {
        cur = di.arg0;
        continue;
      }
      return cur;
    }
    return cur;
  }
  return cur;
}

@unsafe
function isConstI64AddrVal(f: SsaFunc, v: i32): bool {
  if (v < 0 || v >= f.valCount) return false;
  if ((f.valFlagsPtr[v] & VF_CONST) != 0 && !isFloatTy(f.valTypePtr[v])) return true;
  let d: i32 = f.valDefInstPtr[v];
  if (d >= 0) {
    let di: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d));
    if (di.op == OP_CONST_I64 && (di.flags & IF_DEAD) == 0) return true;
  }
  return false;
}

@unsafe
function getConstI64AddrVal(f: SsaFunc, v: i32): i64 {
  if ((f.valFlagsPtr[v] & VF_CONST) != 0) return f.valConstPtr[v];
  let d: i32 = f.valDefInstPtr[v];
  if (d >= 0) {
    return changetype<SsaInst>(ssaInstPtr(f, d)).imm64;
  }
  return 0 as i64;
}

@unsafe
function tryFoldAddAddr(f: SsaFunc, inst: SsaInst, rawBase: i32, rawOffset: i32): bool {
  let base: i32 = peelAddrWrappers(f, rawBase);
  let off: i32 = peelAddrWrappers(f, rawOffset);
  if (base < 0 || base >= f.valCount || off < 0 || off >= f.valCount) return false;

  if (isConstI64AddrVal(f, off)) {
    let c: i64 = getConstI64AddrVal(f, off);
    let newDisp: i64 = inst.imm64 + c;
    let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
    let maxI32: i64 = ((1 as i64) << (31 as i64)) - (1 as i64);
    if (newDisp >= minI32 && newDisp <= maxI32) {
      inst.arg0 = base;
      inst.imm64 = newDisp;
      return true;
    }
    return false;
  }

  let od: i32 = f.valDefInstPtr[off];
  if (od < 0) return false;
  let oi: SsaInst = changetype<SsaInst>(ssaInstPtr(f, od));
  if ((oi.flags & IF_DEAD) != 0) return false;

  if (oi.op == OP_SHL && oi.arg0 >= 0 && oi.arg1 >= 0 && isConstI64AddrVal(f, oi.arg1)) {
    let k: i64 = getConstI64AddrVal(f, oi.arg1);
    if (k >= (0 as i64) && k <= (3 as i64)) {
      let scale: i32 = 1 << (k as i32);
      inst.arg0 = base;
      inst.arg1 = peelAddrWrappers(f, oi.arg0);
      inst.aux = (scale << 16) | (inst.aux & 65535);
      return true;
    }
  }

  if (oi.op == OP_MUL && oi.arg0 >= 0 && oi.arg1 >= 0) {
    let idx: i32 = -1;
    let sc: i64 = 0 as i64;
    if (isConstI64AddrVal(f, oi.arg1)) {
      idx = oi.arg0;
      sc = getConstI64AddrVal(f, oi.arg1);
    } else if (isConstI64AddrVal(f, oi.arg0)) {
      idx = oi.arg1;
      sc = getConstI64AddrVal(f, oi.arg0);
    }
    if (idx >= 0 && (sc == (1 as i64) || sc == (2 as i64) || sc == (4 as i64) || sc == (8 as i64))) {
      let scale: i32 = sc as i32;
      inst.arg0 = base;
      inst.arg1 = peelAddrWrappers(f, idx);
      inst.aux = (scale << 16) | (inst.aux & 65535);
      return true;
    }
  }

  return false;
}

@unsafe
function peelIdxWrappers(f: SsaFunc, v: i32): i32 {
  let cur: i32 = v;
  for (let step: i32 = 0; step < 16; step++) {
    if (cur < 0 || cur >= f.valCount) return cur;
    let d: i32 = f.valDefInstPtr[cur];
    if (d < 0) return cur;
    let di: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d));
    if ((di.flags & IF_DEAD) != 0) return cur;
    if (di.op == OP_COPY && di.arg0 >= 0 && di.arg0 < f.valCount) {
      let srcTy: i32 = f.valTypePtr[di.arg0];
      if (di.ty == srcTy || isAddrPreservingCopy(di.ty, srcTy)) {
        cur = di.arg0;
        continue;
      }
      return cur;
    }
    if (di.op == OP_SEXT && di.arg0 >= 0 && di.arg0 < f.valCount) {
      let srcTy: i32 = di.aux != 0 ? di.aux : f.valTypePtr[di.arg0];
      if (srcTy == TY_I32 || isUnsignedOrIndexSext(srcTy)) {
        cur = di.arg0;
        continue;
      }
      return cur;
    }
    return cur;
  }
  return cur;
}

@unsafe
function tryFoldIdxDisp(f: SsaFunc, inst: SsaInst): bool {
  if (inst.arg1 < 0) return false;
  let scale: i32 = (inst.aux >> 16) & 65535;
  if (scale < 1 || scale > 8) return false;

  let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
  let maxI32: i64 = ((1 as i64) << (31 as i64)) - (1 as i64);
  let anyFolded: bool = false;

  for (let round: i32 = 0; round < 4; round++) {
    let idxPeeled: i32 = peelIdxWrappers(f, inst.arg1);
    if (idxPeeled < 0 || idxPeeled >= f.valCount) break;
    let d1: i32 = f.valDefInstPtr[idxPeeled];
    if (d1 < 0) break;
    let di: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d1));
    if ((di.flags & IF_DEAD) != 0) break;
    if (di.op != OP_ADD && di.op != OP_SUB) break;
    if (di.ty != TY_I32 && di.ty != TY_I64 && di.ty != TY_USIZE && di.ty != TY_U64) break;

    let iv: i32 = -1;
    let c: i64 = 0 as i64;
    let matched: bool = false;
    if (di.op == OP_ADD) {
      if (di.arg0 >= 0 && di.arg1 >= 0 && isConstI64AddrVal(f, di.arg1)) {
        iv = di.arg0;
        c = getConstI64AddrVal(f, di.arg1);
        matched = true;
      } else if (di.arg0 >= 0 && di.arg1 >= 0 && isConstI64AddrVal(f, di.arg0)) {
        iv = di.arg1;
        c = getConstI64AddrVal(f, di.arg0);
        matched = true;
      }
    } else if (di.op == OP_SUB) {
      if (di.arg0 >= 0 && di.arg1 >= 0 && isConstI64AddrVal(f, di.arg1)) {
        iv = di.arg0;
        let raw: i64 = getConstI64AddrVal(f, di.arg1);
        c = di.ty == TY_I32 ? -((raw as i32) as i64) : -raw;
        matched = true;
      }
    }
    if (!matched || iv < 0 || iv >= f.valCount) break;
    if (di.op == OP_ADD && di.ty == TY_I32) {
      c = (c as i32) as i64;
    }
    if (c < minI32 || c > maxI32) break;
    let newDisp: i64 = inst.imm64 + c * (scale as i64);
    if (newDisp < minI32 || newDisp > maxI32) break;

    inst.arg1 = iv;
    inst.imm64 = newDisp;
    anyFolded = true;
  }

  return anyFolded;
}

@unsafe
function disjointAliasPtrs(f: SsaFunc, a: i32, b: i32): bool {
  let pa: i32 = peelAddrWrappers(f, a);
  let pb: i32 = peelAddrWrappers(f, b);
  if (pa < 0 || pb < 0 || pa >= f.valCount || pb >= f.valCount || pa == pb) return false;
  let ra: i32 = f.valAliasRegionPtr[pa];
  let rb: i32 = f.valAliasRegionPtr[pb];
  if (ra > 0 && rb > 0 && ra != rb) return true;
  if ((f.valFlagsPtr[pa] & VF_NOALIAS) != 0 && (f.valFlagsPtr[pb] & VF_NOALIAS) != 0) return true;
  return false;
}

@unsafe
function findIncomingArgFromPred(f: SsaFunc, predId: i32, targetBlk: i32, paramIdx: i32): i32 {
  if (predId < 0 || predId >= f.blockCount) return -1;
  let pBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, predId));
  if (pBlk.termOp == TERM_JMP && pBlk.succ0 == targetBlk) {
    if (paramIdx >= 0 && paramIdx < pBlk.jmpArg0Count) {
      return f.jmpArgsPtr[pBlk.jmpArg0Start + paramIdx];
    }
  } else if (pBlk.termOp == TERM_BR) {
    if (pBlk.succ0 == targetBlk && pBlk.succ1 != targetBlk && paramIdx >= 0 && paramIdx < pBlk.jmpArg0Count) {
      return f.jmpArgsPtr[pBlk.jmpArg0Start + paramIdx];
    }
    if (pBlk.succ1 == targetBlk && pBlk.succ0 != targetBlk && paramIdx >= 0 && paramIdx < pBlk.jmpArg1Count) {
      return f.jmpArgsPtr[pBlk.jmpArg1Start + paramIdx];
    }
  }
  return -1;
}

@unsafe
function matchDiamondMerge(
  f: SsaFunc,
  bId: i32,
  outBrBlk: ptr<i32>,
  outCond: ptr<i32>,
  outTArg: ptr<i32>,
  outFArg: ptr<i32>,
  outParamVal: ptr<i32>
): bool {
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
  if (blk.predCount != 2 || blk.paramCount != 1) return false;
  let p0: i32 = f.predsPtr[blk.predStart];
  let p1: i32 = f.predsPtr[blk.predStart + 1];
  if (p0 < 0 || p1 < 0 || p0 == p1) return false;
  let p0Blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, p0));
  let p1Blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, p1));
  if (p0Blk.predCount != 1 || p1Blk.predCount != 1) return false;
  if (p0Blk.termOp != TERM_JMP || p0Blk.succ0 != bId) return false;
  if (p1Blk.termOp != TERM_JMP || p1Blk.succ0 != bId) return false;
  let br0: i32 = f.predsPtr[p0Blk.predStart];
  let br1: i32 = f.predsPtr[p1Blk.predStart];
  if (br0 < 0 || br0 != br1) return false;
  let brBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, br0));
  if (brBlk.termOp != TERM_BR || brBlk.condVal < 0) return false;
  if (!((brBlk.succ0 == p0 && brBlk.succ1 == p1) || (brBlk.succ0 == p1 && brBlk.succ1 == p0))) {
    return false;
  }
  let tArg: i32 = findIncomingArgFromPred(f, brBlk.succ0, bId, 0);
  let fArg: i32 = findIncomingArgFromPred(f, brBlk.succ1, bId, 0);
  if (tArg < 0 || fArg < 0) return false;
  outBrBlk[0] = br0;
  outCond[0] = brBlk.condVal;
  outTArg[0] = tArg;
  outFArg[0] = fArg;
  outParamVal[0] = f.blockParamsPtr[blk.paramStart];
  return true;
}

@unsafe
function propagateComplementarySelectAliases(fnPtr: usize, f: SsaFunc): bool {
  let changed: bool = false;
  let maxReg: i32 = 90000;
  for (let v: i32 = 0; v < f.valCount; v++) {
    if (f.valAliasRegionPtr[v] > maxReg) maxReg = f.valAliasRegionPtr[v];
  }
  for (let ii: i32 = 0; ii < f.instCount; ii++) {
    let ins: SsaInst = changetype<SsaInst>(ssaInstPtr(f, ii));
    if (ins.aliasRegion > maxReg) maxReg = ins.aliasRegion;
  }
  let nextFreshReg: i32 = maxReg + 1;

  // Case 1: Two OP_BLK_PARAMs in the same block with complementary (bufA, bufB) / (bufB, bufA)
  for (let bi: i32 = 0; bi < f.blockCount; bi++) {
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
    if (blk.predCount != 2 || blk.paramCount < 2) continue;
    let p0: i32 = f.predsPtr[blk.predStart];
    let p1: i32 = f.predsPtr[blk.predStart + 1];
    if (p0 < 0 || p1 < 0 || p0 == p1) continue;

    for (let i: i32 = 0; i < blk.paramCount; i++) {
      let vi: i32 = f.blockParamsPtr[blk.paramStart + i];
      let a0: i32 = findIncomingArgFromPred(f, p0, bi, i);
      let a1: i32 = findIncomingArgFromPred(f, p1, bi, i);
      if (vi < 0 || a0 < 0 || a1 < 0) continue;

      for (let j: i32 = i + 1; j < blk.paramCount; j++) {
        let vj: i32 = f.blockParamsPtr[blk.paramStart + j];
        if (vj < 0) continue;
        let ri: i32 = f.valAliasRegionPtr[vi];
        let rj: i32 = f.valAliasRegionPtr[vj];
        if (ri > 0 && rj > 0 && ri != rj) continue;

        let b0: i32 = findIncomingArgFromPred(f, p0, bi, j);
        let b1: i32 = findIncomingArgFromPred(f, p1, bi, j);
        if (b0 < 0 || b1 < 0) continue;

        if (peelAddrWrappers(f, a0) == peelAddrWrappers(f, b1) && peelAddrWrappers(f, a1) == peelAddrWrappers(f, b0)) {
          if (disjointAliasPtrs(f, a0, a1)) {
            f.valAliasRegionPtr[vi] = nextFreshReg;
            nextFreshReg += 1;
            f.valFlagsPtr[vi] = f.valFlagsPtr[vi] | VF_NOALIAS | VF_NOTRAP;
            f.valAliasRegionPtr[vj] = nextFreshReg;
            nextFreshReg += 1;
            f.valFlagsPtr[vj] = f.valFlagsPtr[vj] | VF_NOALIAS | VF_NOTRAP;
            changed = true;
          }
        }
      }
    }
  }

  // Case 2: Two ternary/branch diamond merges testing the same condVal with complementary args
  let nBlk: i32 = f.blockCount;
  let dBr: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  let dCond: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  let dT: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  let dF: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  let dParam: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  let dOk: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;

  let oBr: ptr<i32> = alloc(4) as ptr<i32>;
  let oCond: ptr<i32> = alloc(4) as ptr<i32>;
  let oT: ptr<i32> = alloc(4) as ptr<i32>;
  let oF: ptr<i32> = alloc(4) as ptr<i32>;
  let oParam: ptr<i32> = alloc(4) as ptr<i32>;

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    if (matchDiamondMerge(f, bId, oBr, oCond, oT, oF, oParam)) {
      dOk[bId] = 1;
      dBr[bId] = oBr[0];
      dCond[bId] = oCond[0];
      dT[bId] = oT[0];
      dF[bId] = oF[0];
      dParam[bId] = oParam[0];
    }
  }

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let b1: i32 = f.rpoPtr[ri];
    if (dOk[b1] == 0) continue;
    let v1: i32 = dParam[b1];
    for (let rj: i32 = ri + 1; rj < f.rpoCount; rj++) {
      let b2: i32 = f.rpoPtr[rj];
      if (dOk[b2] == 0 || dCond[b1] != dCond[b2]) continue;
      let v2: i32 = dParam[b2];
      let r1: i32 = f.valAliasRegionPtr[v1];
      let r2: i32 = f.valAliasRegionPtr[v2];
      if (r1 > 0 && r2 > 0 && r1 != r2) continue;
      if (!(ssaDominates(fnPtr, dBr[b1], dBr[b2]) || ssaDominates(fnPtr, dBr[b2], dBr[b1]))) continue;

      if (peelAddrWrappers(f, dT[b1]) == peelAddrWrappers(f, dF[b2]) && peelAddrWrappers(f, dF[b1]) == peelAddrWrappers(f, dT[b2])) {
        if (disjointAliasPtrs(f, dT[b1], dF[b1])) {
          f.valAliasRegionPtr[v1] = nextFreshReg;
          nextFreshReg += 1;
          f.valFlagsPtr[v1] = f.valFlagsPtr[v1] | VF_NOALIAS | VF_NOTRAP;
          f.valAliasRegionPtr[v2] = nextFreshReg;
          nextFreshReg += 1;
          f.valFlagsPtr[v2] = f.valFlagsPtr[v2] | VF_NOALIAS | VF_NOTRAP;
          changed = true;
        }
      }
    }
  }

  return changed;
}

@unsafe
function foldAddressingImpl(fnPtr: usize): bool {
  if (fnPtr == 0) return false;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return false;
  ensureCfgAnalysis(fnPtr);

  let changed: bool = propagateComplementarySelectAliases(fnPtr, f);
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bi: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
    let instId: i32 = blk.firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      let nxt: i32 = inst.nextInst;
      let op: i32 = inst.op;

      if (op == OP_COPY && (inst.flags & IF_DEAD) == 0 && inst.dstVal >= 0 && inst.arg0 >= 0 && inst.arg0 < f.valCount) {
        if (isAddrPreservingCopy(inst.ty, f.valTypePtr[inst.arg0])) {
          let srcReg: i32 = f.valAliasRegionPtr[inst.arg0];
          if (srcReg > 0 && f.valAliasRegionPtr[inst.dstVal] == 0) {
            f.valAliasRegionPtr[inst.dstVal] = srcReg;
            f.valFlagsPtr[inst.dstVal] = f.valFlagsPtr[inst.dstVal] | (f.valFlagsPtr[inst.arg0] & (VF_NOALIAS | VF_NOTRAP));
            changed = true;
          }
        }
      }

      if ((op == OP_LOAD || op == OP_STORE) && (inst.flags & IF_DEAD) == 0) {
        for (let round: i32 = 0; round < 4; round++) {
          if (inst.arg0 < 0 || inst.arg0 >= f.valCount) break;
          let peeled0: i32 = peelAddrWrappers(f, inst.arg0);
          if (peeled0 != inst.arg0) {
            inst.arg0 = peeled0;
            changed = true;
          }
          if (inst.arg1 >= 0) break;

          let d0: i32 = f.valDefInstPtr[inst.arg0];
          if (d0 < 0) break;
          let addInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d0));
          if (addInst.op != OP_ADD || (addInst.flags & IF_DEAD) != 0) break;

          let b0: i32 = addInst.arg0;
          let b1: i32 = addInst.arg1;
          let p0: i32 = peelAddrWrappers(f, b0);
          let p1: i32 = peelAddrWrappers(f, b1);
          let hasReg0: bool = p0 >= 0 && p0 < f.valCount && f.valAliasRegionPtr[p0] > 0;
          let hasReg1: bool = p1 >= 0 && p1 < f.valCount && f.valAliasRegionPtr[p1] > 0;
          let isPtr0: bool = p0 >= 0 && p0 < f.valCount && isPtrType(f.valTypePtr[p0]);
          let isPtr1: bool = p1 >= 0 && p1 < f.valCount && isPtrType(f.valTypePtr[p1]);

          let folded: bool = false;
          if ((hasReg0 && !hasReg1) || (!hasReg0 && !hasReg1 && isPtr0 && !isPtr1)) {
            folded = tryFoldAddAddr(f, inst, b0, b1);
            if (!folded) folded = tryFoldAddAddr(f, inst, b1, b0);
          } else if ((hasReg1 && !hasReg0) || (!hasReg0 && !hasReg1 && isPtr1 && !isPtr0)) {
            folded = tryFoldAddAddr(f, inst, b1, b0);
            if (!folded) folded = tryFoldAddAddr(f, inst, b0, b1);
          } else {
            folded = tryFoldAddAddr(f, inst, b0, b1);
            if (!folded) folded = tryFoldAddAddr(f, inst, b1, b0);
          }
          if (!folded) break;
          changed = true;
        }

        if (inst.arg1 >= 0 && tryFoldIdxDisp(f, inst)) {
          changed = true;
        }

        if (inst.arg0 >= 0 && inst.arg0 < f.valCount) {
          let reg: i32 = f.valAliasRegionPtr[inst.arg0];
          if (reg > 0) {
            inst.aliasRegion = reg;
            inst.flags = inst.flags | IF_NOALIAS | IF_NOTRAP;
          }
        }
      }

      instId = nxt;
    }
  }

  return changed;
}

@unsafe
export function ssaFoldAddressing(fnPtr: usize): void {
  foldAddressingImpl(fnPtr);
}

// ============================================================================
// Pass 4: Loop-Invariant Code Motion (LICM)
// ============================================================================

@unsafe
function collectNaturalLoop(f: SsaFunc, fnPtr: usize, h: i32, inLoop: ptr<i32>, work: ptr<i32>): bool {
  let n: i32 = f.blockCount;
  for (let i: i32 = 0; i < n; i++) inLoop[i] = 0;
  let hBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, h));
  let wp: i32 = 0;
  let hasBackedge: bool = false;

  for (let pi: i32 = 0; pi < hBlk.predCount; pi++) {
    let u: i32 = f.predsPtr[hBlk.predStart + pi];
    if (ssaDominates(fnPtr, h, u)) {
      hasBackedge = true;
      if (inLoop[u] == 0) {
        inLoop[u] = 1;
        work[wp] = u;
        wp += 1;
      }
    }
  }
  if (!hasBackedge) return false;
  inLoop[h] = 1;
  while (wp > 0) {
    wp -= 1;
    let cur: i32 = work[wp];
    if (cur == h) continue;
    let cBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, cur));
    for (let pi: i32 = 0; pi < cBlk.predCount; pi++) {
      let p: i32 = f.predsPtr[cBlk.predStart + pi];
      if (inLoop[p] == 0 && f.rpoPosPtr[p] >= 0) {
        inLoop[p] = 1;
        work[wp] = p;
        wp += 1;
      }
    }
  }
  return true;
}

@unsafe
function findUniquePreheader(f: SsaFunc, h: i32, inLoop: ptr<i32>): i32 {
  let hBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, h));
  let pre: i32 = -1;
  for (let pi: i32 = 0; pi < hBlk.predCount; pi++) {
    let p: i32 = f.predsPtr[hBlk.predStart + pi];
    if (inLoop[p] == 0) {
      if (pre >= 0) return -1;
      pre = p;
    }
  }
  if (pre < 0 || f.rpoPosPtr[pre] < 0) return -1;
  let pBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, pre));
  if (pBlk.termOp != TERM_JMP || pBlk.succ0 != h) return -1;
  return pre;
}

@unsafe
function isLicmHoistablePureOp(op: i32): bool {
  if (op == OP_CONST_F64 || op == OP_STR_ADDR || op == OP_COPY) return true;
  if (op == OP_ADD || op == OP_SUB || op == OP_MUL) return true;
  if (op >= OP_AND && op <= OP_LNOT) return true;
  if (op >= OP_FADD && op <= OP_FNEG) return true;
  if (op == OP_CMP || op == OP_FCMP || op == OP_SELECT || op == OP_ITOF || op == OP_SEXT) return true;
  if (op >= OP_VEC_ADD && op <= OP_VEC_HADD) return true;
  return false;
}

@unsafe
export function ssaLicm(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;
  ensureCfgAnalysis(fnPtr);

  let n: i32 = f.blockCount;
  let inLoop: ptr<i32> = alloc(n * 4) as ptr<i32>;
  let work: ptr<i32> = alloc(n * 4) as ptr<i32>;

  let maxReg: i32 = 16;
  for (let i: i32 = 0; i < f.instCount; i++) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, i));
    if (inst.aliasRegion > maxReg) maxReg = inst.aliasRegion;
  }
  let writtenReg: ptr<i32> = alloc((maxReg + 1) * 4) as ptr<i32>;
  let valInLoop: ptr<i32> = alloc((f.valCount > 0 ? f.valCount : 1) * 4) as ptr<i32>;

  // Inner loops first (reverse RPO visits inner loop headers before outer headers)
  for (let hi: i32 = f.rpoCount - 1; hi >= 0; hi--) {
    let h: i32 = f.rpoPtr[hi];
    let hBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, h));
    if (hBlk.loopDepth <= 0 || hBlk.loopHeaderId < 0) continue;
    if (!collectNaturalLoop(f, fnPtr, h, inLoop, work)) continue;

    let preheader: i32 = findUniquePreheader(f, h, inLoop);
    if (preheader < 0) continue;

    for (let r: i32 = 0; r <= maxReg; r++) writtenReg[r] = 0;
    for (let v: i32 = 0; v < f.valCount; v++) valInLoop[v] = 0;

    let hasUnknownWrite: bool = false;
    let hasCallInLoop: bool = false;
    for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
      let bId: i32 = f.rpoPtr[ri];
      if (inLoop[bId] == 0) continue;
      let instId: i32 = changetype<SsaBlock>(ssaBlockPtr(f, bId)).firstInst;
      while (instId >= 0) {
        let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
        if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
          if (inst.dstVal >= 0 && inst.dstVal < f.valCount) {
            valInLoop[inst.dstVal] = 1;
          }
          if (inst.op == OP_CALL) {
            hasUnknownWrite = true;
            hasCallInLoop = true;
          } else if (inst.op == OP_STORE_GLOBAL) {
            hasUnknownWrite = true;
          } else if (inst.op == OP_STORE || inst.op == OP_VEC_STORE) {
            if (inst.aliasRegion > 0 && (inst.flags & IF_NOALIAS) != 0) {
              writtenReg[inst.aliasRegion] = 1;
            } else {
              hasUnknownWrite = true;
            }
          }
        }
        instId = inst.nextInst;
      }
    }

    let changed: bool = true;
    let iters: i32 = 0;
    while (changed && iters < 32) {
      changed = false;
      iters += 1;
      for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
        let bId: i32 = f.rpoPtr[ri];
        if (inLoop[bId] == 0) continue;
        let instId: i32 = changetype<SsaBlock>(ssaBlockPtr(f, bId)).firstInst;
        while (instId >= 0) {
          let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
          let nxt: i32 = inst.nextInst;
          let op: i32 = inst.op;

          if (op == OP_NOP || (inst.flags & IF_DEAD) != 0 || op == OP_BLK_PARAM || op == OP_PARAM) {
            instId = nxt;
            continue;
          }

          let canHoist: bool = isLicmHoistablePureOp(op);
          if (canHoist && (op == OP_CONST_F64 || op == OP_VEC_SPLAT) && hasCallInLoop) {
            canHoist = false;
          }
          if (!canHoist && op == OP_LOAD) {
            if (
              !hasUnknownWrite &&
              inst.aliasRegion > 0 &&
              inst.aliasRegion <= maxReg &&
              (inst.flags & IF_NOTRAP) != 0 &&
              writtenReg[inst.aliasRegion] == 0
            ) {
              canHoist = true;
            }
          }

          if (canHoist && inst.dstVal >= 0) {
            let a0: i32 = inst.arg0;
            let a1: i32 = inst.arg1;
            let a2: i32 = inst.arg2;
            let inv0: bool = a0 < 0 || valInLoop[a0] == 0;
            let inv1: bool = a1 < 0 || valInLoop[a1] == 0;
            let inv2: bool = a2 < 0 || valInLoop[a2] == 0;
            if (inv0 && inv1 && inv2) {
              let dst: i32 = inst.dstVal;
              ssaAppendExistingInst(f, preheader, instId);
              if (dst >= 0 && dst < f.valCount) valInLoop[dst] = 0;
              changed = true;
            }
          }

          instId = nxt;
        }
      }
    }
  }
}

// ============================================================================
// Pass 5: 2-Wide SSE2 Loop Vectorizer (Counted f64 Loops + Scalar Tail)
// ============================================================================

@unsafe
function isIntIndVarTy(ty: i32): bool {
  return ty == TY_I32 || ty == TY_I64 || ty == TY_U32 || ty == TY_U64 || ty == TY_USIZE;
}

@unsafe
function isIvIndexVal(f: SsaFunc, v: i32, ivVal: i32): bool {
  let cur: i32 = v;
  for (let step: i32 = 0; step < 8; step++) {
    if (cur == ivVal) return true;
    if (cur < 0 || cur >= f.valCount) return false;
    let d: i32 = f.valDefInstPtr[cur];
    if (d < 0) return false;
    let di: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d));
    if ((di.flags & IF_DEAD) != 0) return false;
    if (di.op == OP_COPY && di.arg0 >= 0) {
      if (isAddrPreservingCopy(di.ty, f.valTypePtr[di.arg0])) {
        cur = di.arg0;
        continue;
      }
      return false;
    }
    if (di.op == OP_SEXT && di.arg0 >= 0) {
      cur = di.arg0;
      continue;
    }
    return false;
  }
  return cur == ivVal;
}

@unsafe
function findConstOne(f: SsaFunc, v: i32): bool {
  if (v < 0 || v >= f.valCount) return false;
  if ((f.valFlagsPtr[v] & VF_CONST) == 0) return false;
  return f.valConstPtr[v] == (1 as i64);
}

@unsafe
function tryMatchStepOne(f: SsaFunc, nextVal: i32, expectedBase: i32): bool {
  if (nextVal < 0 || nextVal >= f.valCount) return false;
  let d: i32 = f.valDefInstPtr[nextVal];
  if (d < 0) return false;
  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d));
  if (inst.op != OP_ADD || (inst.flags & IF_DEAD) != 0) return false;
  if (inst.arg0 == expectedBase && findConstOne(f, inst.arg1)) return true;
  if (inst.arg1 == expectedBase && findConstOne(f, inst.arg0)) return true;
  return false;
}

@unsafe
function getOrCreateSplat(
  f: SsaFunc,
  vecPre: i32,
  scalarVal: i32,
  splatMap: ptr<i32>,
  origValCount: i32
): i32 {
  if (scalarVal < 0) return -1;
  if (scalarVal < origValCount && splatMap[scalarVal] >= 0) {
    return splatMap[scalarVal];
  }
  let spId: i32 = ssaAddInst(f, vecPre, OP_VEC_SPLAT, TY_F64, scalarVal, -1, -1, 0 as i64, 0, true);
  let spDst: i32 = changetype<SsaInst>(ssaInstPtr(f, spId)).dstVal;
  let vecFlag: i32 = ssaTargetVecLanes == 4 ? VF_VEC4 : VF_VEC2;
  f.valFlagsPtr[spDst] = f.valFlagsPtr[spDst] | vecFlag;
  if (scalarVal < origValCount) splatMap[scalarVal] = spDst;
  return spDst;
}

@unsafe
function emitVecBodyChunk(
  f: SsaFunc,
  body: i32,
  vecBody: i32,
  vecLimitBlk: i32,
  vecIv: i32,
  ivBackRaw: i32,
  latch: i32,
  origValCount: i32,
  curVecMap: ptr<i32>,
  otherVecMap: ptr<i32>,
  splatMap: ptr<i32>,
  zeroVecVal: i32,
  dispOff: i64
): void {
  let vecFlag: i32 = ssaTargetVecLanes == 4 ? VF_VEC4 : VF_VEC2;
  let bInstId: i32 = changetype<SsaBlock>(ssaBlockPtr(f, body)).firstInst;
  while (bInstId >= 0) {
    let bi: SsaInst = changetype<SsaInst>(ssaInstPtr(f, bInstId));
    let op: i32 = bi.op;
    let nxt: i32 = bi.nextInst;
    let biFlags: i32 = bi.flags;
    let biDst: i32 = bi.dstVal;
    let biArg0: i32 = bi.arg0;
    let biArg1: i32 = bi.arg1;
    let biArg2: i32 = bi.arg2;
    let biImm: i64 = bi.imm64;
    let biAux: i32 = bi.aux;
    let biReg: i32 = bi.aliasRegion;
    if (op == OP_NOP || (biFlags & IF_DEAD) != 0) {
      bInstId = nxt;
      continue;
    }
    if (bInstId == f.valDefInstPtr[ivBackRaw]) {
      bInstId = nxt;
      continue;
    }

    if (op == OP_CONST_F64) {
      if (dispOff == (0 as i64)) {
        let cCopyId: i32 = ssaAddInst(f, vecLimitBlk, OP_CONST_F64, TY_F64, -1, -1, -1, biImm, 0, true);
        let cCopyVal: i32 = changetype<SsaInst>(ssaInstPtr(f, cCopyId)).dstVal;
        let sp: i32 = getOrCreateSplat(f, vecLimitBlk, cCopyVal, splatMap, origValCount);
        curVecMap[biDst] = sp;
        if ((otherVecMap as usize) != 0) otherVecMap[biDst] = sp;
      }
    } else if (op == OP_LOAD) {
      let vlId: i32 = ssaAddInst(f, vecBody, OP_VEC_LOAD, TY_F64, biArg0, vecIv, -1, biImm + dispOff, biAux, true);
      let vlInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, vlId));
      vlInst.aliasRegion = biReg;
      vlInst.flags = vlInst.flags | (biFlags & (IF_NOALIAS | IF_NOTRAP));
      let vlDst: i32 = vlInst.dstVal;
      f.valFlagsPtr[vlDst] = f.valFlagsPtr[vlDst] | vecFlag;
      curVecMap[biDst] = vlDst;
    } else if (op == OP_STORE) {
      let sv: i32 = biArg2;
      let vv: i32 = sv < origValCount && curVecMap[sv] >= 0 ? curVecMap[sv] : getOrCreateSplat(f, vecLimitBlk, sv, splatMap, origValCount);
      let vsId: i32 = ssaAddInst(f, vecBody, OP_VEC_STORE, TY_F64, biArg0, vecIv, vv, biImm + dispOff, biAux, false);
      let vsInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, vsId));
      vsInst.aliasRegion = biReg;
      vsInst.flags = vsInst.flags | (biFlags & (IF_NOALIAS | IF_NOTRAP));
    } else if (op == OP_COPY) {
      if (bi.ty == TY_F64) {
        let sv: i32 = biArg0;
        curVecMap[biDst] = sv < origValCount && curVecMap[sv] >= 0 ? curVecMap[sv] : getOrCreateSplat(f, vecLimitBlk, sv, splatMap, origValCount);
      }
    } else if (op == OP_FNEG) {
      let sv: i32 = biArg0;
      let vv: i32 = sv < origValCount && curVecMap[sv] >= 0 ? curVecMap[sv] : getOrCreateSplat(f, vecLimitBlk, sv, splatMap, origValCount);
      let vnId: i32 = ssaAddInst(f, vecBody, OP_VEC_SUB, TY_F64, zeroVecVal, vv, -1, 0 as i64, 0, true);
      let vnDst: i32 = changetype<SsaInst>(ssaInstPtr(f, vnId)).dstVal;
      f.valFlagsPtr[vnDst] = f.valFlagsPtr[vnDst] | vecFlag;
      curVecMap[biDst] = vnDst;
    } else if (op == OP_FADD || op == OP_FSUB || op == OP_FMUL || op == OP_FMA) {
      let s0: i32 = biArg0;
      let s1: i32 = biArg1;
      let v0: i32 = s0 < origValCount && curVecMap[s0] >= 0 ? curVecMap[s0] : getOrCreateSplat(f, vecLimitBlk, s0, splatMap, origValCount);
      let v1: i32 = s1 < origValCount && curVecMap[s1] >= 0 ? curVecMap[s1] : getOrCreateSplat(f, vecLimitBlk, s1, splatMap, origValCount);
      let vOp: i32 = op == OP_FADD ? OP_VEC_ADD : (op == OP_FSUB ? OP_VEC_SUB : (op == OP_FMUL ? OP_VEC_MUL : OP_VEC_FMA));
      let v2: i32 = -1;
      if (op == OP_FMA) {
        let s2: i32 = biArg2;
        v2 = s2 < origValCount && curVecMap[s2] >= 0 ? curVecMap[s2] : getOrCreateSplat(f, vecLimitBlk, s2, splatMap, origValCount);
      }
      let vrId: i32 = ssaAddInst(f, vecBody, vOp, TY_F64, v0, v1, v2, 0 as i64, 0, true);
      let vrDst: i32 = changetype<SsaInst>(ssaInstPtr(f, vrId)).dstVal;
      f.valFlagsPtr[vrDst] = f.valFlagsPtr[vrDst] | vecFlag;
      curVecMap[biDst] = vrDst;
    }

    bInstId = nxt;
  }
}

@unsafe
function markRealLiveEdge(
  f: SsaFunc,
  targetBlk: i32,
  argStart: i32,
  argCount: i32,
  live: ptr<i32>
): bool {
  if (targetBlk < 0 || targetBlk >= f.blockCount) return false;
  let tBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, targetBlk));
  let cnt: i32 = argCount < tBlk.paramCount ? argCount : tBlk.paramCount;
  let changed: bool = false;
  for (let k: i32 = 0; k < cnt; k++) {
    let pv: i32 = f.blockParamsPtr[tBlk.paramStart + k];
    if (pv >= 0 && pv < f.valCount && live[pv] != 0) {
      let av: i32 = f.jmpArgsPtr[argStart + k];
      if (av >= 0 && av < f.valCount && live[av] == 0) {
        live[av] = 1;
        changed = true;
      }
    }
  }
  return changed;
}

@unsafe
function computeRealLiveVals(f: SsaFunc): ptr<i32> {
  let nVals: i32 = f.valCount > 0 ? f.valCount : 1;
  let live: ptr<i32> = alloc(nVals * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nVals; i++) live[i] = 0;

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let instId: i32 = blk.firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      let op: i32 = inst.op;
      if (op != OP_NOP && (inst.flags & IF_DEAD) == 0 && op != OP_COPY && op != OP_PARAM && op != OP_BLK_PARAM) {
        if (op == OP_CALL) {
          for (let k: i32 = 0; k < inst.arg1; k++) {
            let av: i32 = f.callArgsPtr[inst.arg0 + k];
            if (av >= 0 && av < f.valCount) live[av] = 1;
          }
        } else {
          if (inst.arg0 >= 0 && inst.arg0 < f.valCount) live[inst.arg0] = 1;
          if (inst.arg1 >= 0 && inst.arg1 < f.valCount) live[inst.arg1] = 1;
          if (inst.arg2 >= 0 && inst.arg2 < f.valCount) live[inst.arg2] = 1;
        }
      }
      instId = inst.nextInst;
    }
    if (blk.termOp == TERM_BR && blk.condVal >= 0 && blk.condVal < f.valCount) {
      live[blk.condVal] = 1;
    }
    if (blk.termOp == TERM_RET && blk.retVal >= 0 && blk.retVal < f.valCount) {
      live[blk.retVal] = 1;
    }
  }

  let changed: bool = true;
  let iters: i32 = 0;
  while (changed && iters < 64) {
    changed = false;
    iters += 1;
    for (let ri: i32 = f.rpoCount - 1; ri >= 0; ri--) {
      let bId: i32 = f.rpoPtr[ri];
      let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
      let instId: i32 = blk.lastInst;
      while (instId >= 0) {
        let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
        if (inst.op == OP_COPY && (inst.flags & IF_DEAD) == 0 && inst.dstVal >= 0 && inst.dstVal < f.valCount) {
          if (live[inst.dstVal] != 0 && inst.arg0 >= 0 && inst.arg0 < f.valCount && live[inst.arg0] == 0) {
            live[inst.arg0] = 1;
            changed = true;
          }
        }
        instId = inst.prevInst;
      }
      if (blk.termOp == TERM_JMP) {
        if (markRealLiveEdge(f, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count, live)) changed = true;
      } else if (blk.termOp == TERM_BR) {
        if (markRealLiveEdge(f, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count, live)) changed = true;
        if (markRealLiveEdge(f, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count, live)) changed = true;
      }
    }
  }
  return live;
}

@unsafe
function countValUsesInBlock(f: SsaFunc, bId: i32, v: i32, includeExitJmp1: bool): i32 {
  let c: i32 = 0;
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
  let instId: i32 = blk.firstInst;
  while (instId >= 0) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
    if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
      if (inst.op == OP_CALL) {
        for (let k: i32 = 0; k < inst.arg1; k++) {
          if (f.callArgsPtr[inst.arg0 + k] == v) c += 1;
        }
      } else {
        if (inst.arg0 == v) c += 1;
        if (inst.arg1 == v) c += 1;
        if (inst.arg2 == v) c += 1;
      }
    }
    instId = inst.nextInst;
  }
  if (blk.termOp == TERM_BR && blk.condVal == v) c += 1;
  if (blk.termOp == TERM_RET && blk.retVal == v) c += 1;
  for (let k: i32 = 0; k < blk.jmpArg0Count; k++) {
    if (f.jmpArgsPtr[blk.jmpArg0Start + k] == v) c += 1;
  }
  if (includeExitJmp1) {
    for (let k: i32 = 0; k < blk.jmpArg1Count; k++) {
      if (f.jmpArgsPtr[blk.jmpArg1Start + k] == v) c += 1;
    }
  }
  return c;
}

@unsafe
function tryVectorizeLoop(fnPtr: usize, h: i32, inLoop: ptr<i32>, work: ptr<i32>): bool {
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (!collectNaturalLoop(f, fnPtr, h, inLoop, work)) return false;

  let pre: i32 = findUniquePreheader(f, h, inLoop);
  if (pre < 0) return false;

  let hBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, h));
  if (hBlk.termOp != TERM_BR) return false;

  // Identify loop body B and exit E
  let body: i32 = hBlk.succ0;
  let exitBlk: i32 = hBlk.succ1;
  if (body < 0 || exitBlk < 0 || body >= f.blockCount || exitBlk >= f.blockCount) return false;
  if (inLoop[body] == 0 || inLoop[exitBlk] != 0) return false;
  if (body == h) return false;

  // Count blocks in natural loop; accept {H, B} (while) or {H, B, L} (for)
  let loopBlkCount: i32 = 0;
  for (let i: i32 = 0; i < f.blockCount; i++) {
    if (inLoop[i] != 0) loopBlkCount += 1;
  }

  let latch: i32 = -1;
  let bBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, body));
  if (bBlk.termOp != TERM_JMP) return false;
  if (bBlk.succ0 == h && loopBlkCount == 2) {
    latch = body;
  } else if (bBlk.succ0 >= 0 && bBlk.succ0 != h && inLoop[bBlk.succ0] != 0 && loopBlkCount == 3) {
    latch = bBlk.succ0;
    let lBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, latch));
    if (lBlk.predCount != 1 || lBlk.termOp != TERM_JMP || lBlk.succ0 != h) return false;
  } else {
    return false;
  }

  // Verify H has only pure condition check and no side effects
  let condVal: i32 = hBlk.condVal;
  if (condVal < 0 || condVal >= f.valCount) return false;
  let cmpDef: i32 = f.valDefInstPtr[condVal];
  if (cmpDef < 0) return false;
  let cmpInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, cmpDef));
  if (cmpInst.op != OP_CMP || cmpInst.blockId != h) return false;

  let hInstId: i32 = hBlk.firstInst;
  while (hInstId >= 0) {
    let hi: SsaInst = changetype<SsaInst>(ssaInstPtr(f, hInstId));
    if (hi.op != OP_NOP && (hi.flags & IF_DEAD) == 0 && hi.op != OP_BLK_PARAM) {
      if (hi.op != OP_CMP && hi.op != OP_CONST_I64 && hi.op != OP_COPY) return false;
    }
    hInstId = hi.nextInst;
  }

  let ivVal: i32 = -1;
  let boundVal: i32 = -1;
  if (cmpInst.aux == CC_LT) {
    ivVal = cmpInst.arg0;
    boundVal = cmpInst.arg1;
  } else if (cmpInst.aux == CC_GT) {
    ivVal = cmpInst.arg1;
    boundVal = cmpInst.arg0;
  } else {
    return false;
  }
  if (ivVal < 0 || boundVal < 0) return false;

  // boundVal must be defined outside the loop
  let bndDef: i32 = f.valDefInstPtr[boundVal];
  if (bndDef >= 0) {
    let bndBlk: i32 = changetype<SsaInst>(ssaInstPtr(f, bndDef)).blockId;
    if (bndBlk >= 0 && inLoop[bndBlk] != 0) return false;
  }

  // ivVal must be a block parameter of H
  let paramCount: i32 = hBlk.paramCount;
  if (paramCount <= 0) return false;
  let ivParamIdx: i32 = -1;
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (f.blockParamsPtr[hBlk.paramStart + pi] == ivVal) {
      ivParamIdx = pi;
      break;
    }
  }
  if (ivParamIdx < 0) return false;
  let ivTy: i32 = f.valTypePtr[ivVal];
  if (!isIntIndVarTy(ivTy)) return false;

  // Verify latch jumps back with matching paramCount
  let lBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, latch));
  if (lBlk.jmpArg0Count != paramCount) return false;

  // In 3-block for loop, verify latch only computes iv_next = iv + 1 and passes through other params
  let lParamToBArg: ptr<i32> = alloc((lBlk.paramCount > 0 ? lBlk.paramCount : 1) * 4) as ptr<i32>;
  if (latch != body) {
    if (bBlk.jmpArg0Count != lBlk.paramCount) return false;
    for (let k: i32 = 0; k < lBlk.paramCount; k++) {
      lParamToBArg[k] = f.jmpArgsPtr[bBlk.jmpArg0Start + k];
    }
    let liId: i32 = lBlk.firstInst;
    while (liId >= 0) {
      let li: SsaInst = changetype<SsaInst>(ssaInstPtr(f, liId));
      if (li.op != OP_NOP && (li.flags & IF_DEAD) == 0 && li.op != OP_BLK_PARAM) {
        if (li.op != OP_ADD && li.op != OP_CONST_I64 && li.op != OP_COPY) return false;
      }
      liId = li.nextInst;
    }
  }

  // Classify every H parameter: induction var (0), pass-through (1), or f64 sum reduction (2)
  let pKind: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  let redInstId: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  let redTermVal: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  let redIsFma: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    pKind[pi] = -1;
    redInstId[pi] = -1;
    redTermVal[pi] = -1;
    redIsFma[pi] = 0;
  }

  // Map backedge value for each H param (tracing through L if latch != body)
  let backValInBody: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    let lv: i32 = f.jmpArgsPtr[lBlk.jmpArg0Start + pi];
    if (latch == body) {
      backValInBody[pi] = lv;
    } else {
      // Trace L's param back to B's jmpArg0
      let lDef: i32 = f.valDefInstPtr[lv];
      if (lDef >= 0 && changetype<SsaInst>(ssaInstPtr(f, lDef)).blockId == latch) {
        let lInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, lDef));
        if (lInst.op == OP_BLK_PARAM && lInst.aux >= 0 && lInst.aux < lBlk.paramCount) {
          backValInBody[pi] = lParamToBArg[lInst.aux];
        } else {
          backValInBody[pi] = lv;
        }
      } else {
        backValInBody[pi] = lv;
      }
    }
  }

  // Verify iv step == +1 (in latch or hoisted/GVN'd into body)
  let ivBackRaw: i32 = f.jmpArgsPtr[lBlk.jmpArg0Start + ivParamIdx];
  let ivStepBase: i32 = ivVal;
  let useCnt: ptr<i32> = computeUseCounts(f);
  if (latch != body) {
    let d: i32 = f.valDefInstPtr[ivBackRaw];
    if (d < 0) return false;
    let stInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, d));
    if (stInst.op == OP_BLK_PARAM && stInst.blockId == latch && stInst.aux >= 0 && stInst.aux < lBlk.paramCount) {
      let bodyStepVal: i32 = lParamToBArg[stInst.aux];
      if (!tryMatchStepOne(f, bodyStepVal, ivVal)) return false;
      if (useCnt[bodyStepVal] != 1) return false;
      ivBackRaw = bodyStepVal;
    } else if (stInst.blockId == body && stInst.op == OP_ADD) {
      if (!tryMatchStepOne(f, ivBackRaw, ivVal)) return false;
      if (useCnt[ivBackRaw] != 1) return false;
    } else {
      if (stInst.blockId != latch || stInst.op != OP_ADD) return false;
      let candBase: i32 = findConstOne(f, stInst.arg1) ? stInst.arg0 : (findConstOne(f, stInst.arg0) ? stInst.arg1 : -1);
      if (candBase < 0) return false;
      if (candBase != ivVal) {
        let cDef: i32 = f.valDefInstPtr[candBase];
        if (cDef < 0) return false;
        let cpInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, cDef));
        if (cpInst.blockId != latch || cpInst.op != OP_BLK_PARAM) return false;
        if (lParamToBArg[cpInst.aux] != ivVal) return false;
      }
      ivStepBase = candBase;
    }
  } else {
    if (!tryMatchStepOne(f, ivBackRaw, ivStepBase)) return false;
  }
  pKind[ivParamIdx] = 0;

  // Check remaining H parameters
  let realLive: ptr<i32> = computeRealLiveVals(f);
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (pi == ivParamIdx) continue;
    let pv: i32 = f.blockParamsPtr[hBlk.paramStart + pi];
    let bv: i32 = backValInBody[pi];
    if (bv == pv || realLive[pv] == 0) {
      pKind[pi] = 1;
      continue;
    }
    if (f.valTypePtr[pv] != TY_F64) return false;
    let bd: i32 = f.valDefInstPtr[bv];
    if (bd < 0) return false;
    let rInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, bd));
    if (rInst.blockId != body || rInst.ty != TY_F64) return false;
    if (rInst.op == OP_FADD) {
      if (rInst.arg0 == pv && rInst.arg1 != pv) {
        pKind[pi] = 2;
        redInstId[pi] = bd;
        redTermVal[pi] = rInst.arg1;
      } else if (rInst.arg1 == pv && rInst.arg0 != pv) {
        pKind[pi] = 2;
        redInstId[pi] = bd;
        redTermVal[pi] = rInst.arg0;
      } else {
        return false;
      }
    } else if (rInst.op == OP_FMA && rInst.arg2 == pv && rInst.arg0 != pv && rInst.arg1 != pv) {
      pKind[pi] = 2;
      redInstId[pi] = bd;
      redIsFma[pi] = 1;
    } else {
      return false;
    }
  }

  // Ensure reduction params are used only once inside the loop (in redInstId[pi]) and nowhere else in {H, B, L}
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (pKind[pi] == 2) {
      let pv: i32 = f.blockParamsPtr[hBlk.paramStart + pi];
      let inLoopUses: i32 = countValUsesInBlock(f, h, pv, false) + countValUsesInBlock(f, body, pv, true);
      if (latch != body) inLoopUses += countValUsesInBlock(f, latch, pv, true);
      if (inLoopUses != 1) return false;
      if (useCnt[backValInBody[pi]] != 1) return false;
    }
  }

  // Validate all instructions in body B and collect load/store aliasRegions
  let loadRegs: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let storeRegs: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let loadRegCnt: i32 = 0;
  let storeRegCnt: i32 = 0;
  let hasMemOp: bool = false;
  let hasFmaNeedZero: bool = false;
  let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
  let maxI32: i64 = ((1 as i64) << (31 as i64)) - (1 as i64);

  let isVec4: bool = ssaTargetVecLanes == 4;
  let vecFlag: i32 = isVec4 ? VF_VEC4 : VF_VEC2;
  let chunk1Disp: i64 = isVec4 ? (32 as i64) : (16 as i64);

  let bInstId: i32 = bBlk.firstInst;
  while (bInstId >= 0) {
    let bi: SsaInst = changetype<SsaInst>(ssaInstPtr(f, bInstId));
    let op: i32 = bi.op;
    if (op == OP_NOP || (bi.flags & IF_DEAD) != 0) {
      bInstId = bi.nextInst;
      continue;
    }
    if (op == OP_CALL || op == OP_LOAD_GLOBAL || op == OP_STORE_GLOBAL || op == OP_FDIV || op == OP_SDIV || op == OP_SREM) {
      return false;
    }
    if (op >= OP_VEC_LOAD && op <= OP_VEC_HADD) return false;

    if (op == OP_LOAD || op == OP_STORE) {
      if (bi.ty != TY_F64) return false;
      if ((bi.aux >> 16) != 8) return false;
      if (op == OP_STORE) {
        if (bi.imm64 != (0 as i64)) return false;
      } else {
        if (bi.imm64 < minI32 || bi.imm64 + chunk1Disp > maxI32) return false;
      }
      if (!isIvIndexVal(f, bi.arg1, ivVal)) return false;
      if (bi.aliasRegion <= 0) return false;
      // Base pointer must be defined outside the loop
      let baseDef: i32 = bi.arg0 >= 0 ? f.valDefInstPtr[bi.arg0] : -1;
      if (baseDef >= 0) {
        let baseBlk: i32 = changetype<SsaInst>(ssaInstPtr(f, baseDef)).blockId;
        if (baseBlk >= 0 && inLoop[baseBlk] != 0) return false;
      }
      hasMemOp = true;
      if (op == OP_LOAD) {
        if (loadRegCnt < 64) { loadRegs[loadRegCnt] = bi.aliasRegion; loadRegCnt += 1; }
        else return false;
      } else {
        if (storeRegCnt < 64) { storeRegs[storeRegCnt] = bi.aliasRegion; storeRegCnt += 1; }
        else return false;
      }
      bInstId = bi.nextInst;
      continue;
    }

    // Check scalar iv increment (in body or latch)
    if (bInstId == f.valDefInstPtr[ivBackRaw]) {
      bInstId = bi.nextInst;
      continue;
    }

    if (op == OP_CONST_I64 || op == OP_CONST_F64) {
      bInstId = bi.nextInst;
      continue;
    }

    if (op == OP_FNEG) {
      hasFmaNeedZero = true;
      if (bi.ty != TY_F64) return false;
      bInstId = bi.nextInst;
      continue;
    }

    if (op == OP_FADD || op == OP_FSUB || op == OP_FMUL || op == OP_FMA) {
      if (bi.ty != TY_F64) return false;
      bInstId = bi.nextInst;
      continue;
    }

    if (op == OP_COPY) {
      if (bi.ty == TY_F64 || isIvIndexVal(f, bi.dstVal, ivVal)) {
        bInstId = bi.nextInst;
        continue;
      }
      return false;
    }

    if (op == OP_SEXT) {
      if (isIvIndexVal(f, bi.dstVal, ivVal)) {
        bInstId = bi.nextInst;
        continue;
      }
      return false;
    }

    return false;
  }

  if (!hasMemOp) return false;

  // Alias soundness check: no aliasRegion may appear in both loadRegs and storeRegs
  for (let si: i32 = 0; si < storeRegCnt; si++) {
    for (let li: i32 = 0; li < loadRegCnt; li++) {
      if (storeRegs[si] == loadRegs[li]) return false;
    }
  }

  // Check if any instruction in body escapes outside {B, L}
  bInstId = bBlk.firstInst;
  while (bInstId >= 0) {
    let bi: SsaInst = changetype<SsaInst>(ssaInstPtr(f, bInstId));
    if (bi.op != OP_NOP && (bi.flags & IF_DEAD) == 0 && bi.dstVal >= 0) {
      // Check uses in H exit args or other blocks
      for (let k: i32 = 0; k < hBlk.jmpArg1Count; k++) {
        if (f.jmpArgsPtr[hBlk.jmpArg1Start + k] == bi.dstVal) return false;
      }
    }
    bInstId = bi.nextInst;
  }

  // Check preheader's original jmpArgs to H
  let pBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, pre));
  if (pBlk.jmpArg0Count != paramCount) return false;
  let origPreArgStart: i32 = pBlk.jmpArg0Start;
  let origPreArgCount: i32 = pBlk.jmpArg0Count;

  // Allocate mapping tables before creating vector blocks
  let origValCount: i32 = f.valCount;
  let vecValMap0: ptr<i32> = alloc((origValCount + 64) * 4) as ptr<i32>;
  let vecValMap1: ptr<i32> = alloc((origValCount + 64) * 4) as ptr<i32>;
  let splatMap: ptr<i32> = alloc((origValCount + 64) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < origValCount + 64; i++) {
    vecValMap0[i] = -1;
    vecValMap1[i] = -1;
    splatMap[i] = -1;
  }

  let redCount: i32 = 0;
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (pKind[pi] == 2) redCount += 1;
  }
  let vecParamCount: i32 = paramCount + redCount;

  // Create CFG blocks for 2x-unrolled 2-wide vectorized loop (4 f64 elements/iter)
  let vecPre: i32 = ssaAddBlock(f);
  let vecLimitBlk: i32 = ssaAddBlock(f);
  let vecHdr: i32 = ssaAddBlock(f);
  let vecBody: i32 = ssaAddBlock(f);
  let vecExit: i32 = ssaAddBlock(f);

  // Redirect pre -> vecPre
  ssaSetTermJmp(f, pre, vecPre, 0, 0);

  // vecPre: check initIv < boundVal; if false jump straight to scalar H
  let initIv: i32 = f.jmpArgsPtr[origPreArgStart + ivParamIdx];
  let is64Cmp: i64 = cmpInst.imm64;
  let c0Inst: i32 = ssaAddInst(f, vecPre, OP_CMP, TY_BOOL, initIv, boundVal, -1, is64Cmp, CC_LT, true);
  let c0Val: i32 = changetype<SsaInst>(ssaInstPtr(f, c0Inst)).dstVal;
  ssaSetTermBr(f, vecPre, c0Val, vecLimitBlk, 0, 0, h, origPreArgStart, origPreArgCount);

  // vecLimitBlk: safe boundVal - 3 (or boundVal - 7 for 4-wide)
  let limSubAmt: i64 = isVec4 ? (7 as i64) : (3 as i64);
  let threeVInst: i32 = ssaAddInst(f, vecLimitBlk, OP_CONST_I64, ivTy, -1, -1, -1, limSubAmt, 0, true);
  let threeV: i32 = changetype<SsaInst>(ssaInstPtr(f, threeVInst)).dstVal;
  let limInst: i32 = ssaAddInst(f, vecLimitBlk, OP_SUB, ivTy, boundVal, threeV, -1, 0 as i64, 0, true);
  let vecLimitVal: i32 = changetype<SsaInst>(ssaInstPtr(f, limInst)).dstVal;

  let scratch8: usize = alloc(8);
  let zeroFInst: i32 = ssaAddInst(f, vecLimitBlk, OP_CONST_F64, TY_F64, -1, -1, -1, f64ToI64Bits(scratch8, 0.0), 0, true);
  let zeroFVal: i32 = changetype<SsaInst>(ssaInstPtr(f, zeroFInst)).dstVal;
  let zeroVecVal: i32 = -1;
  if (hasFmaNeedZero) {
    zeroVecVal = getOrCreateSplat(f, vecLimitBlk, zeroFVal, splatMap, origValCount);
  }

  // Create block params on vecHdr and vecExit (including 2nd accumulator for each reduction)
  let vecHdrParams: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  let vecExitParams: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  let vecHdrAcc1: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  let vecExitAcc1: ptr<i32> = alloc(paramCount * 4) as ptr<i32>;
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    vecHdrAcc1[pi] = -1;
    vecExitAcc1[pi] = -1;
  }

  let limJa: i32 = ssaAllocJmpArgs(f, vecParamCount);
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    let origParam: i32 = f.blockParamsPtr[changetype<SsaBlock>(ssaBlockPtr(f, h)).paramStart + pi];
    if (pKind[pi] == 0) {
      vecHdrParams[pi] = ssaAddBlockParam(f, vecHdr, ivTy);
      vecExitParams[pi] = ssaAddBlockParam(f, vecExit, ivTy);
      f.jmpArgsPtr[limJa + pi] = initIv;
      vecValMap0[origParam] = vecHdrParams[pi];
      vecValMap1[origParam] = vecHdrParams[pi];
    } else if (pKind[pi] == 2) {
      vecHdrParams[pi] = ssaAddBlockParam(f, vecHdr, TY_F64);
      f.valFlagsPtr[vecHdrParams[pi]] = f.valFlagsPtr[vecHdrParams[pi]] | vecFlag;
      vecExitParams[pi] = ssaAddBlockParam(f, vecExit, TY_F64);
      f.valFlagsPtr[vecExitParams[pi]] = f.valFlagsPtr[vecExitParams[pi]] | vecFlag;
      let zRedId: i32 = ssaAddInst(f, vecLimitBlk, OP_VEC_SPLAT, TY_F64, zeroFVal, -1, -1, 0 as i64, 0, true);
      let zRedVal: i32 = changetype<SsaInst>(ssaInstPtr(f, zRedId)).dstVal;
      f.valFlagsPtr[zRedVal] = f.valFlagsPtr[zRedVal] | vecFlag;
      f.jmpArgsPtr[limJa + pi] = zRedVal;
      vecValMap0[origParam] = vecHdrParams[pi];
    } else {
      let pTy: i32 = f.valTypePtr[origParam];
      vecHdrParams[pi] = ssaAddBlockParam(f, vecHdr, pTy);
      vecExitParams[pi] = ssaAddBlockParam(f, vecExit, pTy);
      f.jmpArgsPtr[limJa + pi] = f.jmpArgsPtr[origPreArgStart + pi];
      vecValMap0[origParam] = vecHdrParams[pi];
      vecValMap1[origParam] = vecHdrParams[pi];
    }
  }
  let rSlot: i32 = paramCount;
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (pKind[pi] == 2) {
      let origParam: i32 = f.blockParamsPtr[changetype<SsaBlock>(ssaBlockPtr(f, h)).paramStart + pi];
      vecHdrAcc1[pi] = ssaAddBlockParam(f, vecHdr, TY_F64);
      f.valFlagsPtr[vecHdrAcc1[pi]] = f.valFlagsPtr[vecHdrAcc1[pi]] | vecFlag;
      vecExitAcc1[pi] = ssaAddBlockParam(f, vecExit, TY_F64);
      f.valFlagsPtr[vecExitAcc1[pi]] = f.valFlagsPtr[vecExitAcc1[pi]] | vecFlag;
      let zRedId1: i32 = ssaAddInst(f, vecLimitBlk, OP_VEC_SPLAT, TY_F64, zeroFVal, -1, -1, 0 as i64, 0, true);
      let zRedVal1: i32 = changetype<SsaInst>(ssaInstPtr(f, zRedId1)).dstVal;
      f.valFlagsPtr[zRedVal1] = f.valFlagsPtr[zRedVal1] | vecFlag;
      f.jmpArgsPtr[limJa + rSlot] = zRedVal1;
      vecValMap1[origParam] = vecHdrAcc1[pi];
      rSlot += 1;
    }
  }
  ssaSetTermJmp(f, vecLimitBlk, vecHdr, limJa, vecParamCount);

  // vecHdr: vCond = (vecIv < vecLimitVal)
  let vecIv: i32 = vecHdrParams[ivParamIdx];
  let vCondInst: i32 = ssaAddInst(f, vecHdr, OP_CMP, TY_BOOL, vecIv, vecLimitVal, -1, is64Cmp, CC_LT, true);
  let vCondVal: i32 = changetype<SsaInst>(ssaInstPtr(f, vCondInst)).dstVal;
  let vExitJa: i32 = ssaAllocJmpArgs(f, vecParamCount);
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    f.jmpArgsPtr[vExitJa + pi] = vecHdrParams[pi];
  }
  rSlot = paramCount;
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (pKind[pi] == 2) {
      f.jmpArgsPtr[vExitJa + rSlot] = vecHdrAcc1[pi];
      rSlot += 1;
    }
  }
  ssaSetTermBr(f, vecHdr, vCondVal, vecBody, 0, 0, vecExit, vExitJa, vecParamCount);

  // Emit 2x-unrolled vector body: chunk 0 at disp + 0, chunk 1 at disp + 16 (or + 32 for 4-wide)
  emitVecBodyChunk(f, body, vecBody, vecLimitBlk, vecIv, ivBackRaw, latch, origValCount, vecValMap0, vecValMap1, splatMap, zeroVecVal, 0 as i64);
  emitVecBodyChunk(f, body, vecBody, vecLimitBlk, vecIv, ivBackRaw, latch, origValCount, vecValMap1, 0 as ptr<i32>, splatMap, zeroVecVal, chunk1Disp);

  // Step vecIv by 4 (or 8 for 4-wide) and jump back to vecHdr
  let stepAmt: i64 = isVec4 ? (8 as i64) : (4 as i64);
  let fourId: i32 = ssaAddInst(f, vecBody, OP_CONST_I64, ivTy, -1, -1, -1, stepAmt, 0, true);
  let fourVal: i32 = changetype<SsaInst>(ssaInstPtr(f, fourId)).dstVal;
  let vecIvNextId: i32 = ssaAddInst(f, vecBody, OP_ADD, ivTy, vecIv, fourVal, -1, 0 as i64, 0, true);
  let vecIvNextVal: i32 = changetype<SsaInst>(ssaInstPtr(f, vecIvNextId)).dstVal;

  let vBackJa: i32 = ssaAllocJmpArgs(f, vecParamCount);
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (pKind[pi] == 0) {
      f.jmpArgsPtr[vBackJa + pi] = vecIvNextVal;
    } else if (pKind[pi] == 2) {
      let bv: i32 = backValInBody[pi];
      f.jmpArgsPtr[vBackJa + pi] = vecValMap0[bv];
    } else {
      f.jmpArgsPtr[vBackJa + pi] = vecHdrParams[pi];
    }
  }
  rSlot = paramCount;
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (pKind[pi] == 2) {
      let bv: i32 = backValInBody[pi];
      f.jmpArgsPtr[vBackJa + rSlot] = vecValMap1[bv];
      rSlot += 1;
    }
  }
  ssaSetTermJmp(f, vecBody, vecHdr, vBackJa, vecParamCount);

  // vecExit: merge paired accumulators via OP_VEC_ADD + OP_VEC_HADD and jump to scalar remainder H
  let remJa: i32 = ssaAllocJmpArgs(f, paramCount);
  for (let pi: i32 = 0; pi < paramCount; pi++) {
    if (pKind[pi] == 2) {
      let initAcc: i32 = f.jmpArgsPtr[origPreArgStart + pi];
      let combId: i32 = ssaAddInst(f, vecExit, OP_VEC_ADD, TY_F64, vecExitParams[pi], vecExitAcc1[pi], -1, 0 as i64, 0, true);
      let combVal: i32 = changetype<SsaInst>(ssaInstPtr(f, combId)).dstVal;
      f.valFlagsPtr[combVal] = f.valFlagsPtr[combVal] | vecFlag;
      let haddId: i32 = ssaAddInst(f, vecExit, OP_VEC_HADD, TY_F64, combVal, -1, -1, 0 as i64, 0, true);
      let haddVal: i32 = changetype<SsaInst>(ssaInstPtr(f, haddId)).dstVal;
      let sumId: i32 = ssaAddInst(f, vecExit, OP_FADD, TY_F64, initAcc, haddVal, -1, 0 as i64, 0, true);
      f.jmpArgsPtr[remJa + pi] = changetype<SsaInst>(ssaInstPtr(f, sumId)).dstVal;
    } else {
      f.jmpArgsPtr[remJa + pi] = vecExitParams[pi];
    }
  }
  ssaSetTermJmp(f, vecExit, h, remJa, paramCount);

  return true;
}

@unsafe
export function ssaVectorizeLoops(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;
  ensureCfgAnalysis(fnPtr);

  let origBlockCount: i32 = f.blockCount;
  let processed: ptr<i32> = alloc(origBlockCount * 4) as ptr<i32>;

  let candHeaders: ptr<i32> = alloc(origBlockCount * 4) as ptr<i32>;
  let candCount: i32 = 0;
  for (let ri: i32 = f.rpoCount - 1; ri >= 0; ri--) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    if (blk.loopDepth > 0 && blk.loopHeaderId >= 0) {
      candHeaders[candCount] = bId;
      candCount += 1;
    }
  }

  for (let ci: i32 = 0; ci < candCount; ci++) {
    let h: i32 = candHeaders[ci];
    if (h < 0 || h >= origBlockCount || processed[h] != 0) continue;
    processed[h] = 1;

    let n: i32 = f.blockCount;
    let inLoop: ptr<i32> = alloc(n * 4) as ptr<i32>;
    let work: ptr<i32> = alloc(n * 4) as ptr<i32>;
    if (tryVectorizeLoop(fnPtr, h, inLoop, work)) {
      ssaComputeRpoAndPreds(fnPtr);
      ssaComputeDomTree(fnPtr);
      ssaComputeLoops(fnPtr);
    }
  }
}

// ============================================================================
// Pass 5.5: Loop Inversion (while -> guard + bottom-tested do-while)
// ============================================================================

@unsafe
function isPureInvertibleHeaderOp(op: i32): bool {
  return (
    op == OP_CONST_I64 ||
    op == OP_CONST_F64 ||
    op == OP_COPY ||
    op == OP_CMP ||
    op == OP_FCMP ||
    op == OP_ADD ||
    op == OP_SUB ||
    op == OP_MUL ||
    op == OP_AND ||
    op == OP_OR ||
    op == OP_XOR ||
    op == OP_SHL ||
    op == OP_ASHR ||
    op == OP_NEG ||
    op == OP_NOT ||
    op == OP_LNOT ||
    op == OP_FADD ||
    op == OP_FSUB ||
    op == OP_FMUL ||
    op == OP_FNEG ||
    op == OP_SELECT ||
    op == OP_SEXT ||
    op == OP_ITOF
  );
}

@unsafe
function isInValList(v: i32, list: ptr<i32>, count: i32): bool {
  if (v < 0) return false;
  for (let i: i32 = 0; i < count; i++) {
    if (list[i] == v) return true;
  }
  return false;
}

@unsafe
function mapInvertVal(v: i32, vMap: ptr<i32>, origValCount: i32): i32 {
  if (v < 0 || v >= origValCount) return v;
  return vMap[v];
}

@unsafe
function cloneHeaderInstForInvert(
  f: SsaFunc,
  targetBlk: i32,
  hi: SsaInst,
  vMap: ptr<i32>,
  origValCount: i32
): void {
  let hasDst: bool = hi.dstVal >= 0;
  let a0: i32 = mapInvertVal(hi.arg0, vMap, origValCount);
  let a1: i32 = mapInvertVal(hi.arg1, vMap, origValCount);
  let a2: i32 = mapInvertVal(hi.arg2, vMap, origValCount);
  let newId: i32 = ssaAddInst(f, targetBlk, hi.op, hi.ty, a0, a1, a2, hi.imm64, hi.aux, hasDst);
  let newInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, newId));
  newInst.aliasRegion = hi.aliasRegion;
  newInst.flags = hi.flags;
  if (hasDst && newInst.dstVal >= 0 && hi.dstVal < origValCount) {
    let nd: i32 = newInst.dstVal;
    f.valTypePtr[nd] = f.valTypePtr[hi.dstVal];
    f.valFlagsPtr[nd] = f.valFlagsPtr[hi.dstVal];
    if ((f.valFlagsPtr[hi.dstVal] & VF_CONST) != 0) {
      f.valConstPtr[nd] = f.valConstPtr[hi.dstVal];
    }
    vMap[hi.dstVal] = nd;
  }
}

@unsafe
function blockUsesSsaVal(f: SsaFunc, bi: i32, valId: i32): bool {
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
  let iid: i32 = blk.firstInst;
  while (iid >= 0) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
    if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
      if (inst.op == OP_CALL) {
        for (let c: i32 = 0; c < inst.arg1; c++) {
          if (f.callArgsPtr[inst.arg0 + c] == valId) return true;
        }
      } else {
        if (inst.arg0 == valId || inst.arg1 == valId || inst.arg2 == valId) return true;
      }
    }
    iid = inst.nextInst;
  }
  if (blk.termOp == TERM_BR && blk.condVal == valId) return true;
  if (blk.termOp == TERM_RET && blk.retVal == valId) return true;
  for (let c: i32 = 0; c < blk.jmpArg0Count; c++) {
    if (f.jmpArgsPtr[blk.jmpArg0Start + c] == valId) return true;
  }
  for (let c: i32 = 0; c < blk.jmpArg1Count; c++) {
    if (f.jmpArgsPtr[blk.jmpArg1Start + c] == valId) return true;
  }
  return false;
}

@unsafe
function tryInvertLoop(fnPtr: usize, h: i32, inLoop: ptr<i32>, work: ptr<i32>): bool {
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (!collectNaturalLoop(f, fnPtr, h, inLoop, work)) return false;

  let pre: i32 = findUniquePreheader(f, h, inLoop);
  if (pre < 0) return false;

  let hBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, h));
  if (hBlk.predCount != 2) return false;
  if (hBlk.termOp != TERM_BR || hBlk.condVal < 0 || hBlk.condVal >= f.valCount) return false;
  if (hBlk.succ0 < 0 || hBlk.succ0 >= f.blockCount || hBlk.succ1 < 0 || hBlk.succ1 >= f.blockCount) return false;

  let bodyOnTrue: bool = false;
  if (inLoop[hBlk.succ0] != 0 && inLoop[hBlk.succ1] == 0) {
    bodyOnTrue = true;
  } else if (inLoop[hBlk.succ1] != 0 && inLoop[hBlk.succ0] == 0) {
    bodyOnTrue = false;
  } else {
    return false;
  }
  let body: i32 = bodyOnTrue ? hBlk.succ0 : hBlk.succ1;
  let exitBlk: i32 = bodyOnTrue ? hBlk.succ1 : hBlk.succ0;
  if (body == h) return false;

  let latch: i32 = -1;
  for (let pi: i32 = 0; pi < hBlk.predCount; pi++) {
    let p: i32 = f.predsPtr[hBlk.predStart + pi];
    if (inLoop[p] != 0) {
      if (latch >= 0) return false;
      latch = p;
    }
  }
  if (latch < 0 || latch == h) return false;

  let pBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, pre));
  let lBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, latch));
  if (pBlk.termOp != TERM_JMP || pBlk.succ0 != h) return false;
  if (lBlk.termOp != TERM_JMP || lBlk.succ0 != h) return false;

  let paramCount: i32 = hBlk.paramCount;
  if (pBlk.jmpArg0Count != paramCount || lBlk.jmpArg0Count != paramCount) return false;

  let hDsts: ptr<i32> = alloc(32) as ptr<i32>;
  let hInstCount: i32 = 0;
  let hInstId: i32 = hBlk.firstInst;
  while (hInstId >= 0) {
    let hi: SsaInst = changetype<SsaInst>(ssaInstPtr(f, hInstId));
    if (hi.op != OP_NOP && (hi.flags & IF_DEAD) == 0 && hi.op != OP_BLK_PARAM) {
      if (hInstCount >= 8) return false;
      if (!isPureInvertibleHeaderOp(hi.op)) return false;
      if (hi.dstVal >= 0) {
        hDsts[hInstCount] = hi.dstVal;
        hInstCount += 1;
      }
    }
    hInstId = hi.nextInst;
  }

  let bodyArgStart: i32 = bodyOnTrue ? hBlk.jmpArg0Start : hBlk.jmpArg1Start;
  let bodyArgCount: i32 = bodyOnTrue ? hBlk.jmpArg0Count : hBlk.jmpArg1Count;
  let exitArgStart: i32 = bodyOnTrue ? hBlk.jmpArg1Start : hBlk.jmpArg0Start;
  let exitArgCount: i32 = bodyOnTrue ? hBlk.jmpArg1Count : hBlk.jmpArg0Count;

  // Ensure none of h's non-param dstVals are used outside h (except h's condVal and exitArgs)
  if (hInstCount > 0) {
    for (let k: i32 = 0; k < bodyArgCount; k++) {
      if (isInValList(f.jmpArgsPtr[bodyArgStart + k], hDsts, hInstCount)) return false;
    }
    for (let bi: i32 = 0; bi < f.blockCount; bi++) {
      if (bi == h) continue;
      let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
      let iid: i32 = blk.firstInst;
      while (iid >= 0) {
        let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
        if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
          if (inst.op == OP_CALL) {
            for (let k: i32 = 0; k < inst.arg1; k++) {
              if (isInValList(f.callArgsPtr[inst.arg0 + k], hDsts, hInstCount)) return false;
            }
          } else {
            if (isInValList(inst.arg0, hDsts, hInstCount)) return false;
            if (isInValList(inst.arg1, hDsts, hInstCount)) return false;
            if (isInValList(inst.arg2, hDsts, hInstCount)) return false;
          }
        }
        iid = inst.nextInst;
      }
      if (blk.termOp == TERM_BR && isInValList(blk.condVal, hDsts, hInstCount)) return false;
      if (blk.termOp == TERM_RET && isInValList(blk.retVal, hDsts, hInstCount)) return false;
      for (let k: i32 = 0; k < blk.jmpArg0Count; k++) {
        if (isInValList(f.jmpArgsPtr[blk.jmpArg0Start + k], hDsts, hInstCount)) return false;
      }
      for (let k: i32 = 0; k < blk.jmpArg1Count; k++) {
        if (isInValList(f.jmpArgsPtr[blk.jmpArg1Start + k], hDsts, hInstCount)) return false;
      }
    }
  }

  let origValCount: i32 = f.valCount;
  let extraExitCap: i32 = paramCount > 0 ? paramCount : 1;
  let extraExitSrc: ptr<i32> = alloc(extraExitCap * 4) as ptr<i32>;
  let extraExitCount: i32 = 0;

  if (paramCount > 0) {
    let eBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, exitBlk));
    let needsExitParam: ptr<i32> = alloc(extraExitCap * 4) as ptr<i32>;
    // Pass 1: validate all outside uses before mutating any IR.
    for (let k: i32 = 0; k < paramCount; k++) {
      let hp: i32 = f.blockParamsPtr[hBlk.paramStart + k];
      if (hp < 0 || hp >= origValCount) continue;
      for (let bi: i32 = 0; bi < f.blockCount; bi++) {
        if (inLoop[bi] != 0) continue;
        if (!blockUsesSsaVal(f, bi, hp)) continue;
        if (ssaDominates(fnPtr, exitBlk, bi)) {
          if (eBlk.predCount != 1) return false;
          needsExitParam[k] = 1;
        } else if (!ssaDominates(fnPtr, body, bi)) {
          // Reachable from multiple exits: neither h nor exitBlk dominates bi after inversion.
          return false;
        }
      }
    }
    // Pass 2: add exitBlk block params and rewrite only exitBlk-dominated uses.
    for (let k: i32 = 0; k < paramCount; k++) {
      if (needsExitParam[k] == 0) continue;
      let hp: i32 = f.blockParamsPtr[hBlk.paramStart + k];
      let ep: i32 = ssaAddBlockParam(f, exitBlk, f.valTypePtr[hp]);
      f.valFlagsPtr[ep] = f.valFlagsPtr[hp];
      for (let bi: i32 = 0; bi < f.blockCount; bi++) {
        if (inLoop[bi] != 0 || !ssaDominates(fnPtr, exitBlk, bi)) continue;
        let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
        let iid: i32 = blk.firstInst;
        while (iid >= 0) {
          let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
          if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
            if (inst.op == OP_CALL) {
              for (let c: i32 = 0; c < inst.arg1; c++) {
                if (f.callArgsPtr[inst.arg0 + c] == hp) f.callArgsPtr[inst.arg0 + c] = ep;
              }
            } else {
              if (inst.arg0 == hp) inst.arg0 = ep;
              if (inst.arg1 == hp) inst.arg1 = ep;
              if (inst.arg2 == hp) inst.arg2 = ep;
            }
          }
          iid = inst.nextInst;
        }
        if (blk.termOp == TERM_BR && blk.condVal == hp) blk.condVal = ep;
        if (blk.termOp == TERM_RET && blk.retVal == hp) blk.retVal = ep;
        for (let c: i32 = 0; c < blk.jmpArg0Count; c++) {
          if (f.jmpArgsPtr[blk.jmpArg0Start + c] == hp) f.jmpArgsPtr[blk.jmpArg0Start + c] = ep;
        }
        for (let c: i32 = 0; c < blk.jmpArg1Count; c++) {
          if (f.jmpArgsPtr[blk.jmpArg1Start + c] == hp) f.jmpArgsPtr[blk.jmpArg1Start + c] = ep;
        }
      }
      extraExitSrc[extraExitCount] = hp;
      extraExitCount += 1;
    }
  }

  let mapCap: i32 = f.valCount > 0 ? f.valCount : 1;
  let gMap: ptr<i32> = alloc(mapCap * 4) as ptr<i32>;
  let lMap: ptr<i32> = alloc(mapCap * 4) as ptr<i32>;
  for (let v: i32 = 0; v < origValCount; v++) {
    gMap[v] = v;
    lMap[v] = v;
  }

  let pCap: i32 = paramCount > 0 ? paramCount : 1;
  let initArgs: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  let backArgs: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  for (let k: i32 = 0; k < paramCount; k++) {
    let hp: i32 = f.blockParamsPtr[hBlk.paramStart + k];
    initArgs[k] = f.jmpArgsPtr[pBlk.jmpArg0Start + k];
    backArgs[k] = f.jmpArgsPtr[lBlk.jmpArg0Start + k];
    if (hp >= 0 && hp < origValCount) {
      gMap[hp] = initArgs[k];
      lMap[hp] = backArgs[k];
    }
  }

  let origCondVal: i32 = hBlk.condVal;
  let guard: i32 = ssaAddBlock(f);
  ssaSetTermJmp(f, pre, guard, 0, 0);

  hInstId = changetype<SsaBlock>(ssaBlockPtr(f, h)).firstInst;
  while (hInstId >= 0) {
    let hi: SsaInst = changetype<SsaInst>(ssaInstPtr(f, hInstId));
    let nxt: i32 = hi.nextInst;
    if (hi.op != OP_NOP && (hi.flags & IF_DEAD) == 0 && hi.op != OP_BLK_PARAM) {
      cloneHeaderInstForInvert(f, guard, hi, gMap, origValCount);
      cloneHeaderInstForInvert(f, latch, hi, lMap, origValCount);
      ssaRemoveInst(f, hInstId);
    }
    hInstId = nxt;
  }

  let gCond: i32 = mapInvertVal(origCondVal, gMap, origValCount);
  let hInitJa: i32 = ssaAllocJmpArgs(f, paramCount);
  for (let k: i32 = 0; k < paramCount; k++) {
    f.jmpArgsPtr[hInitJa + k] = initArgs[k];
  }
  let totalExitArgs: i32 = exitArgCount + extraExitCount;
  let gExitJa: i32 = ssaAllocJmpArgs(f, totalExitArgs);
  for (let k: i32 = 0; k < exitArgCount; k++) {
    f.jmpArgsPtr[gExitJa + k] = mapInvertVal(f.jmpArgsPtr[exitArgStart + k], gMap, origValCount);
  }
  for (let k: i32 = 0; k < extraExitCount; k++) {
    f.jmpArgsPtr[gExitJa + exitArgCount + k] = mapInvertVal(extraExitSrc[k], gMap, origValCount);
  }
  if (bodyOnTrue) {
    ssaSetTermBr(f, guard, gCond, h, hInitJa, paramCount, exitBlk, gExitJa, totalExitArgs);
  } else {
    ssaSetTermBr(f, guard, gCond, exitBlk, gExitJa, totalExitArgs, h, hInitJa, paramCount);
  }

  let lCond: i32 = mapInvertVal(origCondVal, lMap, origValCount);
  let hBackJa: i32 = ssaAllocJmpArgs(f, paramCount);
  for (let k: i32 = 0; k < paramCount; k++) {
    f.jmpArgsPtr[hBackJa + k] = backArgs[k];
  }
  let lExitJa: i32 = ssaAllocJmpArgs(f, totalExitArgs);
  for (let k: i32 = 0; k < exitArgCount; k++) {
    f.jmpArgsPtr[lExitJa + k] = mapInvertVal(f.jmpArgsPtr[exitArgStart + k], lMap, origValCount);
  }
  for (let k: i32 = 0; k < extraExitCount; k++) {
    f.jmpArgsPtr[lExitJa + exitArgCount + k] = mapInvertVal(extraExitSrc[k], lMap, origValCount);
  }
  if (bodyOnTrue) {
    ssaSetTermBr(f, latch, lCond, h, hBackJa, paramCount, exitBlk, lExitJa, totalExitArgs);
  } else {
    ssaSetTermBr(f, latch, lCond, exitBlk, lExitJa, totalExitArgs, h, hBackJa, paramCount);
  }

  ssaSetTermJmp(f, h, body, bodyArgStart, bodyArgCount);
  return true;
}

@unsafe
export function ssaInvertLoops(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;
  ensureCfgAnalysis(fnPtr);

  let origBlockCount: i32 = f.blockCount;
  let processed: ptr<i32> = alloc(origBlockCount * 4) as ptr<i32>;
  let candHeaders: ptr<i32> = alloc(origBlockCount * 4) as ptr<i32>;
  let candCount: i32 = 0;
  for (let ri: i32 = f.rpoCount - 1; ri >= 0; ri--) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    if (blk.loopDepth > 0 && blk.loopHeaderId >= 0) {
      candHeaders[candCount] = bId;
      candCount += 1;
    }
  }

  for (let ci: i32 = 0; ci < candCount; ci++) {
    let h: i32 = candHeaders[ci];
    if (h < 0 || h >= origBlockCount || processed[h] != 0) continue;
    processed[h] = 1;

    let n: i32 = f.blockCount;
    let inLoop: ptr<i32> = alloc(n * 4) as ptr<i32>;
    let work: ptr<i32> = alloc(n * 4) as ptr<i32>;
    if (tryInvertLoop(fnPtr, h, inLoop, work)) {
      ssaComputeRpoAndPreds(fnPtr);
      ssaComputeDomTree(fnPtr);
      ssaComputeLoops(fnPtr);
    }
  }
}

// ============================================================================
// Pass 6: Dead Code Elimination (DCE)
// ============================================================================

@unsafe
function markValLive(
  f: SsaFunc,
  v: i32,
  valLive: ptr<i32>,
  instLive: ptr<i32>,
  work: ptr<i32>,
  wpPtr: ptr<i32>
): void {
  if (v < 0 || v >= f.valCount) return;
  if (valLive[v] != 0) return;
  valLive[v] = 1;
  let defId: i32 = f.valDefInstPtr[v];
  if (defId >= 0 && defId < f.instCount && instLive[defId] == 0) {
    instLive[defId] = 1;
    let wp: i32 = wpPtr[0];
    work[wp] = defId;
    wpPtr[0] = wp + 1;
  }
}

@unsafe
export function ssaDce(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;
  ssaComputeRpoAndPreds(fnPtr);

  let vCap: i32 = f.valCount > 0 ? f.valCount : 1;
  let iCap: i32 = f.instCount > 0 ? f.instCount : 1;
  let valLive: ptr<i32> = alloc(vCap * 4) as ptr<i32>;
  let instLive: ptr<i32> = alloc(iCap * 4) as ptr<i32>;
  let work: ptr<i32> = alloc(iCap * 4) as ptr<i32>;
  let wpPtr: ptr<i32> = alloc(4) as ptr<i32>;
  wpPtr[0] = 0;

  // Seed live roots from reachable blocks
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let instId: i32 = blk.firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      let op: i32 = inst.op;
      if (op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        if (
          op == OP_STORE ||
          op == OP_STORE_GLOBAL ||
          op == OP_VEC_STORE ||
          op == OP_CALL ||
          op == OP_PARAM ||
          op == OP_BLK_PARAM
        ) {
          if (instLive[instId] == 0) {
            instLive[instId] = 1;
            let wp: i32 = wpPtr[0];
            work[wp] = instId;
            wpPtr[0] = wp + 1;
          }
        }
      }
      instId = inst.nextInst;
    }

    if (blk.termOp == TERM_BR && blk.condVal >= 0) {
      markValLive(f, blk.condVal, valLive, instLive, work, wpPtr);
    }
    if (blk.termOp == TERM_RET && blk.retVal >= 0) {
      markValLive(f, blk.retVal, valLive, instLive, work, wpPtr);
    }
    for (let k: i32 = 0; k < blk.jmpArg0Count; k++) {
      markValLive(f, f.jmpArgsPtr[blk.jmpArg0Start + k], valLive, instLive, work, wpPtr);
    }
    for (let k: i32 = 0; k < blk.jmpArg1Count; k++) {
      markValLive(f, f.jmpArgsPtr[blk.jmpArg1Start + k], valLive, instLive, work, wpPtr);
    }
  }

  // Backward propagation through valDefInstPtr
  while (wpPtr[0] > 0) {
    let wp: i32 = wpPtr[0] - 1;
    wpPtr[0] = wp;
    let instId: i32 = work[wp];
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
    if (inst.op == OP_CALL) {
      for (let k: i32 = 0; k < inst.arg1; k++) {
        markValLive(f, f.callArgsPtr[inst.arg0 + k], valLive, instLive, work, wpPtr);
      }
    } else {
      if (inst.arg0 >= 0) markValLive(f, inst.arg0, valLive, instLive, work, wpPtr);
      if (inst.arg1 >= 0) markValLive(f, inst.arg1, valLive, instLive, work, wpPtr);
      if (inst.arg2 >= 0) markValLive(f, inst.arg2, valLive, instLive, work, wpPtr);
    }
  }

  // Remove dead instructions across all blocks (preserving OP_PARAM / OP_BLK_PARAM)
  for (let bi: i32 = 0; bi < f.blockCount; bi++) {
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
    let instId: i32 = blk.firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      let nxt: i32 = inst.nextInst;
      let op: i32 = inst.op;
      if (op != OP_NOP && (inst.flags & IF_DEAD) == 0 && op != OP_PARAM && op != OP_BLK_PARAM) {
        if (instLive[instId] == 0) {
          ssaRemoveInst(f, instId);
        }
      }
      instId = nxt;
    }
  }

  ssaComputeRpoAndPreds(fnPtr);
  ssaComputeDomTree(fnPtr);
  ssaComputeLoops(fnPtr);
}

// ============================================================================
// Pass 6.5: Constant Sinking (avoid spanning OP_CALL for XMM constants/splats)
// ============================================================================

@unsafe
function moveInstBefore(f: SsaFunc, targetBlkId: i32, beforeInstId: i32, instId: i32): void {
  if (beforeInstId == instId) return;
  if (beforeInstId < 0) {
    ssaAppendExistingInst(f, targetBlkId, instId);
    return;
  }
  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
  if (inst.blockId >= 0) {
    let oldBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, inst.blockId));
    let p: i32 = inst.prevInst;
    let n: i32 = inst.nextInst;
    if (p >= 0) changetype<SsaInst>(ssaInstPtr(f, p)).nextInst = n;
    else oldBlk.firstInst = n;
    if (n >= 0) changetype<SsaInst>(ssaInstPtr(f, n)).prevInst = p;
    else oldBlk.lastInst = p;
  }
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, targetBlkId));
  let bInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, beforeInstId));
  let prevId: i32 = bInst.prevInst;
  inst.blockId = targetBlkId;
  inst.prevInst = prevId;
  inst.nextInst = beforeInstId;
  bInst.prevInst = instId;
  if (prevId >= 0) {
    changetype<SsaInst>(ssaInstPtr(f, prevId)).nextInst = instId;
  } else {
    blk.firstInst = instId;
  }
}

@unsafe
function sinkIntersectDom(f: SsaFunc, b1: i32, b2: i32): i32 {
  let f1: i32 = b1;
  let f2: i32 = b2;
  let steps: i32 = 0;
  let maxSteps: i32 = f.blockCount * 2 + 4;
  while (f1 != f2 && steps < maxSteps) {
    while (f.rpoPosPtr[f1] > f.rpoPosPtr[f2] && steps < maxSteps) {
      f1 = f.idomPtr[f1];
      if (f1 < 0) return 0;
      steps += 1;
    }
    while (f.rpoPosPtr[f2] > f.rpoPosPtr[f1] && steps < maxSteps) {
      f2 = f.idomPtr[f2];
      if (f2 < 0) return 0;
      steps += 1;
    }
  }
  return f1;
}

@unsafe
function instUsesVal(f: SsaFunc, si: SsaInst, v: i32): bool {
  if (si.op == OP_CALL) {
    for (let k: i32 = 0; k < si.arg1; k++) {
      if (f.callArgsPtr[si.arg0 + k] == v) return true;
    }
    return false;
  }
  return si.arg0 == v || si.arg1 == v || si.arg2 == v;
}

@unsafe
function recordSinkUse(
  f: SsaFunc,
  bId: i32,
  v: i32,
  vCount: i32,
  valToCand: ptr<i32>,
  candLcd: ptr<i32>
): void {
  if (v < 0 || v >= vCount) return;
  let ci: i32 = valToCand[v];
  if (ci < 0) return;
  let cur: i32 = candLcd[ci];
  candLcd[ci] = cur < 0 ? bId : sinkIntersectDom(f, cur, bId);
}

@unsafe
function sinkOneOpKind(fnPtr: usize, f: SsaFunc, targetOp: i32): void {
  let vCount: i32 = f.valCount;
  if (vCount <= 0 || f.instCount <= 0) return;

  let candIds: ptr<i32> = alloc(f.instCount * 4) as ptr<i32>;
  let valToCand: ptr<i32> = alloc(vCount * 4) as ptr<i32>;
  for (let i: i32 = 0; i < vCount; i++) valToCand[i] = -1;

  let candCnt: i32 = 0;
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let instId: i32 = changetype<SsaBlock>(ssaBlockPtr(f, bId)).firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      if (inst.op == targetOp && (inst.flags & IF_DEAD) == 0 && inst.dstVal >= 0 && inst.dstVal < vCount) {
        valToCand[inst.dstVal] = candCnt;
        candIds[candCnt] = instId;
        candCnt += 1;
      }
      instId = inst.nextInst;
    }
  }
  if (candCnt == 0) return;

  let candLcd: ptr<i32> = alloc(candCnt * 4) as ptr<i32>;
  for (let i: i32 = 0; i < candCnt; i++) candLcd[i] = -1;

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let instId: i32 = blk.firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        if (inst.op == OP_CALL) {
          for (let k: i32 = 0; k < inst.arg1; k++) {
            recordSinkUse(f, bId, f.callArgsPtr[inst.arg0 + k], vCount, valToCand, candLcd);
          }
        } else {
          recordSinkUse(f, bId, inst.arg0, vCount, valToCand, candLcd);
          recordSinkUse(f, bId, inst.arg1, vCount, valToCand, candLcd);
          recordSinkUse(f, bId, inst.arg2, vCount, valToCand, candLcd);
        }
      }
      instId = inst.nextInst;
    }
    if (blk.termOp == TERM_BR) {
      recordSinkUse(f, bId, blk.condVal, vCount, valToCand, candLcd);
    } else if (blk.termOp == TERM_RET) {
      recordSinkUse(f, bId, blk.retVal, vCount, valToCand, candLcd);
    }
    if (blk.termOp == TERM_JMP || blk.termOp == TERM_BR) {
      for (let k: i32 = 0; k < blk.jmpArg0Count; k++) {
        recordSinkUse(f, bId, f.jmpArgsPtr[blk.jmpArg0Start + k], vCount, valToCand, candLcd);
      }
      for (let k: i32 = 0; k < blk.jmpArg1Count; k++) {
        recordSinkUse(f, bId, f.jmpArgsPtr[blk.jmpArg1Start + k], vCount, valToCand, candLcd);
      }
    }
  }

  for (let ci: i32 = 0; ci < candCnt; ci++) {
    let instId: i32 = candIds[ci];
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
    if (inst.op != targetOp || (inst.flags & IF_DEAD) != 0) continue;
    let v: i32 = inst.dstVal;
    let defBlk: i32 = inst.blockId;
    let lcdBlk: i32 = candLcd[ci];
    if (defBlk < 0 || lcdBlk < 0 || f.rpoPosPtr[defBlk] < 0) continue;
    if (!ssaDominates(fnPtr, defBlk, lcdBlk)) continue;

    let defDepth: i32 = f.loopDepthPtr[defBlk];
    let steps: i32 = 0;
    while (lcdBlk != defBlk && lcdBlk > 0 && f.loopDepthPtr[lcdBlk] > defDepth && steps < f.blockCount) {
      let p: i32 = f.idomPtr[lcdBlk];
      if (p < 0 || p == lcdBlk) break;
      lcdBlk = p;
      steps += 1;
    }

    let targetBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, lcdBlk));
    let scanId: i32 = (lcdBlk == defBlk) ? inst.nextInst : targetBlk.firstInst;
    let firstUseInst: i32 = -1;
    while (scanId >= 0) {
      let si: SsaInst = changetype<SsaInst>(ssaInstPtr(f, scanId));
      if (si.op != OP_NOP && (si.flags & IF_DEAD) == 0 && si.op != OP_PARAM && si.op != OP_BLK_PARAM) {
        if (instUsesVal(f, si, v)) {
          firstUseInst = scanId;
          break;
        }
      }
      scanId = si.nextInst;
    }

    if (firstUseInst >= 0) {
      if (!(lcdBlk == defBlk && inst.nextInst == firstUseInst)) {
        moveInstBefore(f, lcdBlk, firstUseInst, instId);
      }
    } else {
      if (!(lcdBlk == defBlk && inst.nextInst < 0)) {
        ssaAppendExistingInst(f, lcdBlk, instId);
      }
    }
  }
}

@unsafe
export function ssaSinkConstants(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0 || f.instCount <= 0) return;

  ssaComputeRpoAndPreds(fnPtr);
  ssaComputeDomTree(fnPtr);
  ssaComputeLoops(fnPtr);

  // Sink OP_VEC_SPLAT first so its OP_CONST_F64 operand sees the updated use position
  sinkOneOpKind(fnPtr, f, OP_VEC_SPLAT);
  sinkOneOpKind(fnPtr, f, OP_CONST_F64);
}

// ============================================================================
// Pass 0: Tail-Recursion-to-Loop & Associative Accumulator Recursion
// ============================================================================

@unsafe
function isTailRecPureMidOp(op: i32): bool {
  return ssaIsPureOp(op) && op != OP_SDIV && op != OP_SREM && op != OP_FTOI;
}

@unsafe
function classifyTailRecBlock(
  f: SsaFunc,
  bId: i32,
  useCnt: ptr<i32>,
  useCntLen: i32,
  outCallId: ptr<i32>,
  outAddId: ptr<i32>,
  outOtherVal: ptr<i32>
): i32 {
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
  if (blk.termOp != TERM_RET) return 0;

  let lastId: i32 = blk.lastInst;
  while (lastId >= 0) {
    let li: SsaInst = changetype<SsaInst>(ssaInstPtr(f, lastId));
    if (li.op != OP_NOP && (li.flags & IF_DEAD) == 0) break;
    lastId = li.prevInst;
  }
  if (lastId < 0) return 0;

  let lastInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, lastId));
  if (lastInst.op == OP_CALL && lastInst.aux == f.fnIdx && lastInst.arg1 == f.paramCount) {
    if (blk.retVal == lastInst.dstVal || (f.retType == TY_VOID && blk.retVal < 0)) {
      outCallId[0] = lastId;
      return 1;
    }
    return 0;
  }

  if (f.retType != TY_I32 && f.retType != TY_I64) return 0;
  if (blk.retVal < 0 || lastInst.dstVal != blk.retVal) return 0;
  if (lastInst.op != OP_ADD || lastInst.ty != f.retType) return 0;

  let a0: i32 = lastInst.arg0;
  let a1: i32 = lastInst.arg1;
  if (a0 < 0 || a1 < 0 || a0 == a1) return 0;

  let d0: i32 = f.valDefInstPtr[a0];
  let d1: i32 = f.valDefInstPtr[a1];
  let callId: i32 = -1;
  let otherVal: i32 = -1;
  let cur: i32 = lastInst.prevInst;
  while (cur >= 0) {
    let ci: SsaInst = changetype<SsaInst>(ssaInstPtr(f, cur));
    if (ci.op != OP_NOP && (ci.flags & IF_DEAD) == 0) {
      if (cur == d0 && ci.op == OP_CALL && ci.aux == f.fnIdx && ci.arg1 == f.paramCount && ci.dstVal == a0) {
        callId = cur;
        otherVal = a1;
        break;
      }
      if (cur == d1 && ci.op == OP_CALL && ci.aux == f.fnIdx && ci.arg1 == f.paramCount && ci.dstVal == a1) {
        callId = cur;
        otherVal = a0;
        break;
      }
      if (!isTailRecPureMidOp(ci.op)) return 0;
    }
    cur = ci.prevInst;
  }
  if (callId < 0 || otherVal < 0) return 0;

  let callDst: i32 = changetype<SsaInst>(ssaInstPtr(f, callId)).dstVal;
  if (callDst < 0 || callDst >= useCntLen || useCnt[callDst] != 1) return 0;
  if (lastInst.dstVal < 0 || lastInst.dstVal >= useCntLen || useCnt[lastInst.dstVal] != 1) return 0;
  if (f.valTypePtr[callDst] != f.retType || f.valTypePtr[otherVal] != f.retType) return 0;

  outCallId[0] = callId;
  outAddId[0] = lastId;
  outOtherVal[0] = otherVal;
  return 2;
}

@unsafe
export function ssaTailRecToLoop(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0 || f.fnIdx < 0 || f.paramCount < 0) return;

  let blk0: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, 0));
  if (blk0.paramCount != 0) return;

  let pCap: i32 = f.paramCount > 0 ? f.paramCount : 1;
  let paramVals: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  let paramTypes: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < f.paramCount; i++) {
    paramVals[i] = -1;
    paramTypes[i] = TY_I64;
  }

  let seenNonParam: bool = false;
  let instId: i32 = blk0.firstInst;
  while (instId >= 0) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
    if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
      if (inst.op == OP_PARAM) {
        if (seenNonParam) return;
        if (inst.aux >= 0 && inst.aux < f.paramCount && inst.dstVal >= 0) {
          paramVals[inst.aux] = inst.dstVal;
          paramTypes[inst.aux] = inst.ty;
        }
      } else {
        seenNonParam = true;
      }
    }
    instId = inst.nextInst;
  }
  for (let i: i32 = 0; i < f.paramCount; i++) {
    if (paramVals[i] < 0) return;
  }

  ssaComputeRpoAndPreds(fnPtr);
  if (changetype<SsaBlock>(ssaBlockPtr(f, 0)).predCount != 0) return;

  let useCntLen: i32 = f.valCount > 0 ? f.valCount : 1;
  let useCnt: ptr<i32> = computeUseCounts(f);
  let outCallId: ptr<i32> = alloc(4) as ptr<i32>;
  let outAddId: ptr<i32> = alloc(4) as ptr<i32>;
  let outOtherVal: ptr<i32> = alloc(4) as ptr<i32>;

  let hasAny: bool = false;
  let hasCaseB: bool = false;
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let k: i32 = classifyTailRecBlock(f, bId, useCnt, useCntLen, outCallId, outAddId, outOtherVal);
    if (k == 1) {
      hasAny = true;
    } else if (k == 2) {
      hasAny = true;
      hasCaseB = true;
    }
  }
  if (!hasAny) return;

  // Split entry block 0 right after OP_PARAMs into loopHdr
  let loopHdr: i32 = ssaAddBlock(f);
  let hdrParams: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < f.paramCount; i++) {
    hdrParams[i] = ssaAddBlockParam(f, loopHdr, paramTypes[i]);
  }
  let accParam: i32 = hasCaseB ? ssaAddBlockParam(f, loopHdr, f.retType) : -1;

  // Move all non-OP_PARAM instructions and terminator from block 0 into loopHdr
  let curId: i32 = changetype<SsaBlock>(ssaBlockPtr(f, 0)).firstInst;
  while (curId >= 0) {
    let curInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, curId));
    let nxtId: i32 = curInst.nextInst;
    if (curInst.op != OP_PARAM) {
      ssaAppendExistingInst(f, loopHdr, curId);
    }
    curId = nxtId;
  }

  let hdrBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, loopHdr));
  let b0: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, 0));
  hdrBlk.termOp = b0.termOp;
  hdrBlk.succ0 = b0.succ0;
  hdrBlk.succ1 = b0.succ1;
  hdrBlk.condVal = b0.condVal;
  hdrBlk.retVal = b0.retVal;
  hdrBlk.jmpArg0Start = b0.jmpArg0Start;
  hdrBlk.jmpArg0Count = b0.jmpArg0Count;
  hdrBlk.jmpArg1Start = b0.jmpArg1Start;
  hdrBlk.jmpArg1Count = b0.jmpArg1Count;

  // Rewrite all uses of OP_PARAM values in blocks 1..blockCount-1 to loopHdr OP_BLK_PARAMs
  if (f.paramCount > 0) {
    let vmPtr: usize = newValMap(f.valCount + 16);
    for (let i: i32 = 0; i < f.paramCount; i++) {
      setValReplace(vmPtr, paramVals[i], hdrParams[i]);
    }
    for (let bi: i32 = 1; bi < f.blockCount; bi++) {
      rewriteBlockUses(f, bi, vmPtr);
    }
  }

  // Terminate entry block 0 with TERM_JMP loopHdr(param0, ..., [0])
  let totalHdrParams: i32 = f.paramCount + (hasCaseB ? 1 : 0);
  let zeroAccVal: i32 = -1;
  if (hasCaseB) {
    let zId: i32 = ssaAddInst(f, 0, OP_CONST_I64, f.retType, -1, -1, -1, 0 as i64, 0, true);
    zeroAccVal = changetype<SsaInst>(ssaInstPtr(f, zId)).dstVal;
  }
  let entryJa: i32 = ssaAllocJmpArgs(f, totalHdrParams);
  for (let i: i32 = 0; i < f.paramCount; i++) {
    f.jmpArgsPtr[entryJa + i] = paramVals[i];
  }
  if (hasCaseB) {
    f.jmpArgsPtr[entryJa + f.paramCount] = zeroAccVal;
  }
  ssaSetTermJmp(f, 0, loopHdr, entryJa, totalHdrParams);

  // Refresh RPO so loopHdr is visited and rewrite all reachable TERM_RET blocks
  ssaComputeRpoAndPreds(fnPtr);
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    if (bId == 0) continue;
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    if (blk.termOp != TERM_RET) continue;

    let kind: i32 = classifyTailRecBlock(f, bId, useCnt, useCntLen, outCallId, outAddId, outOtherVal);
    if (kind == 1) {
      let callId: i32 = outCallId[0];
      let ja: i32 = ssaAllocJmpArgs(f, totalHdrParams);
      let callInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, callId));
      let cStart: i32 = callInst.arg0;
      for (let k: i32 = 0; k < f.paramCount; k++) {
        f.jmpArgsPtr[ja + k] = f.callArgsPtr[cStart + k];
      }
      if (hasCaseB) {
        f.jmpArgsPtr[ja + f.paramCount] = accParam;
      }
      ssaSetTermJmp(f, bId, loopHdr, ja, totalHdrParams);
      ssaRemoveInst(f, callId);
    } else if (kind == 2) {
      let callId: i32 = outCallId[0];
      let addId: i32 = outAddId[0];
      let otherVal: i32 = outOtherVal[0];
      let ja: i32 = ssaAllocJmpArgs(f, totalHdrParams);
      let callInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, callId));
      let cStart: i32 = callInst.arg0;
      for (let k: i32 = 0; k < f.paramCount; k++) {
        f.jmpArgsPtr[ja + k] = f.callArgsPtr[cStart + k];
      }
      let accNextId: i32 = ssaAddInst(f, bId, OP_ADD, f.retType, accParam, otherVal, -1, 0 as i64, 0, true);
      let accNextVal: i32 = changetype<SsaInst>(ssaInstPtr(f, accNextId)).dstVal;
      f.jmpArgsPtr[ja + f.paramCount] = accNextVal;
      ssaSetTermJmp(f, bId, loopHdr, ja, totalHdrParams);
      ssaRemoveInst(f, addId);
      ssaRemoveInst(f, callId);
    } else if (hasCaseB) {
      let baseVal: i32 = blk.retVal;
      if (baseVal >= 0) {
        let retSumId: i32 = ssaAddInst(f, bId, OP_ADD, f.retType, accParam, baseVal, -1, 0 as i64, 0, true);
        let retSumVal: i32 = changetype<SsaInst>(ssaInstPtr(f, retSumId)).dstVal;
        ssaSetTermRet(f, bId, retSumVal);
      }
    }
  }

  ssaComputeRpoAndPreds(fnPtr);
  ssaComputeDomTree(fnPtr);
  ssaComputeLoops(fnPtr);
}

// ============================================================================
// Pass 0.5: Bounded Recursive Self-Inlining
// ============================================================================

@unsafe
function copyBytesInline(dst: usize, src: usize, bytes: i32): void {
  let i: i32 = 0;
  while (i + 8 <= bytes) {
    store<i64>(dst + (i as usize), load<i64>(src + (i as usize)));
    i += 8;
  }
  while (i < bytes) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
    i += 1;
  }
}

@unsafe
function mapSnapVal(valMap: ptr<i32>, snapValCount: i32, oldVal: i32): i32 {
  if (oldVal < 0 || oldVal >= snapValCount) return oldVal;
  let nv: i32 = valMap[oldVal];
  return nv >= 0 ? nv : oldVal;
}

@unsafe
export function ssaSelfInline(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0 || f.fnIdx < 0 || f.paramCount < 0) return;
  if (f.instCount > 48 || f.blockCount > 10) return;

  ssaComputeRpoAndPreds(fnPtr);
  let initSelfCalls: i32 = 0;
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let instId: i32 = changetype<SsaBlock>(ssaBlockPtr(f, bId)).firstInst;
    while (instId >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
      if (
        inst.op == OP_CALL &&
        (inst.flags & IF_DEAD) == 0 &&
        inst.aux == f.fnIdx &&
        inst.arg1 == f.paramCount
      ) {
        initSelfCalls += 1;
      }
      instId = inst.nextInst;
    }
  }
  if (initSelfCalls == 0) return;

  let maxRounds: i32 = initSelfCalls > 1 ? 1 : 2;
  let maxInsts: i32 = 120;
  let maxBlocks: i32 = 32;

  let pCap: i32 = f.paramCount > 0 ? f.paramCount : 1;
  let snapParamVals: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  let callArgs: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  let callIds: ptr<i32> = alloc(16) as ptr<i32>;

  for (let round: i32 = 0; round < maxRounds; round++) {
    if (f.instCount > maxInsts || f.blockCount > maxBlocks) break;

    let blk0: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, 0));
    if (blk0.paramCount != 0) break;

    for (let i: i32 = 0; i < f.paramCount; i++) snapParamVals[i] = -1;
    let seenNonParam: bool = false;
    let paramsOk: bool = true;
    let pScan: i32 = blk0.firstInst;
    while (pScan >= 0) {
      let pi: SsaInst = changetype<SsaInst>(ssaInstPtr(f, pScan));
      if (pi.op != OP_NOP && (pi.flags & IF_DEAD) == 0) {
        if (pi.op == OP_PARAM) {
          if (seenNonParam) { paramsOk = false; break; }
          if (pi.aux >= 0 && pi.aux < f.paramCount && pi.dstVal >= 0) {
            snapParamVals[pi.aux] = pi.dstVal;
          }
        } else {
          seenNonParam = true;
        }
      }
      pScan = pi.nextInst;
    }
    if (!paramsOk) break;
    for (let i: i32 = 0; i < f.paramCount; i++) {
      if (snapParamVals[i] < 0) { paramsOk = false; break; }
    }
    if (!paramsOk) break;

    ssaComputeRpoAndPreds(fnPtr);
    let callCnt: i32 = 0;
    for (let ri: i32 = 0; ri < f.rpoCount && callCnt < 4; ri++) {
      let bId: i32 = f.rpoPtr[ri];
      let instId: i32 = changetype<SsaBlock>(ssaBlockPtr(f, bId)).firstInst;
      while (instId >= 0 && callCnt < 4) {
        let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
        if (
          inst.op == OP_CALL &&
          (inst.flags & IF_DEAD) == 0 &&
          inst.aux == f.fnIdx &&
          inst.arg1 == f.paramCount
        ) {
          callIds[callCnt] = instId;
          callCnt += 1;
        }
        instId = inst.nextInst;
      }
    }
    if (callCnt == 0) break;

    // Take an immutable snapshot of f at the start of the round
    let snapBlockCount: i32 = f.blockCount;
    let snapInstCount: i32 = f.instCount;
    let snapValCount: i32 = f.valCount;
    let snapRpoCount: i32 = f.rpoCount;

    let snapBlocksPtr: usize = alloc(snapBlockCount * sizeof(SsaBlock));
    copyBytesInline(snapBlocksPtr, f.blocksPtr, snapBlockCount * sizeof(SsaBlock));

    let snapInstsPtr: usize = alloc((snapInstCount > 0 ? snapInstCount : 1) * sizeof(SsaInst));
    if (snapInstCount > 0) copyBytesInline(snapInstsPtr, f.instsPtr, snapInstCount * sizeof(SsaInst));

    let snapCallArgCount: i32 = f.callArgCount;
    let snapCallArgs: ptr<i32> = alloc((snapCallArgCount > 0 ? snapCallArgCount : 1) * 4) as ptr<i32>;
    if (snapCallArgCount > 0) copyBytesInline(snapCallArgs as usize, f.callArgsPtr as usize, snapCallArgCount * 4);

    let snapJmpArgCount: i32 = f.jmpArgCount;
    let snapJmpArgs: ptr<i32> = alloc((snapJmpArgCount > 0 ? snapJmpArgCount : 1) * 4) as ptr<i32>;
    if (snapJmpArgCount > 0) copyBytesInline(snapJmpArgs as usize, f.jmpArgsPtr as usize, snapJmpArgCount * 4);

    let snapBlkParamCount: i32 = f.blockParamCount;
    let snapBlkParams: ptr<i32> = alloc((snapBlkParamCount > 0 ? snapBlkParamCount : 1) * 4) as ptr<i32>;
    if (snapBlkParamCount > 0) copyBytesInline(snapBlkParams as usize, f.blockParamsPtr as usize, snapBlkParamCount * 4);

    let svCap: i32 = snapValCount > 0 ? snapValCount : 1;
    let snapValType: ptr<i32> = alloc(svCap * 4) as ptr<i32>;
    let snapValFlags: ptr<i32> = alloc(svCap * 4) as ptr<i32>;
    let snapValAlias: ptr<i32> = alloc(svCap * 4) as ptr<i32>;
    let snapValConst: ptr<i64> = alloc(svCap * 8) as ptr<i64>;
    if (snapValCount > 0) {
      copyBytesInline(snapValType as usize, f.valTypePtr as usize, snapValCount * 4);
      copyBytesInline(snapValFlags as usize, f.valFlagsPtr as usize, snapValCount * 4);
      copyBytesInline(snapValAlias as usize, f.valAliasRegionPtr as usize, snapValCount * 4);
      copyBytesInline(snapValConst as usize, f.valConstPtr as usize, snapValCount * 8);
    }

    let snapRpo: ptr<i32> = alloc((snapRpoCount > 0 ? snapRpoCount : 1) * 4) as ptr<i32>;
    if (snapRpoCount > 0) copyBytesInline(snapRpo as usize, f.rpoPtr as usize, snapRpoCount * 4);

    let blkMap: ptr<i32> = alloc(snapBlockCount * 4) as ptr<i32>;
    let valMap: ptr<i32> = alloc(svCap * 4) as ptr<i32>;

    for (let ci: i32 = 0; ci < callCnt; ci++) {
      if (f.instCount > maxInsts || f.blockCount > maxBlocks) break;

      let callId: i32 = callIds[ci];
      let cInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, callId));
      if (cInst.op != OP_CALL || (cInst.flags & IF_DEAD) != 0 || cInst.blockId < 0) continue;

      let callBlk: i32 = cInst.blockId;
      let origDst: i32 = cInst.dstVal;
      let hasRetVal: bool = f.retType != TY_VOID && cInst.ty != TY_VOID && origDst >= 0;
      let retTy: i32 = hasRetVal ? f.valTypePtr[origDst] : TY_I64;
      for (let k: i32 = 0; k < f.paramCount; k++) {
        callArgs[k] = f.callArgsPtr[cInst.arg0 + k];
      }

      // Split callBlk at callId: move trailing instructions + terminator to postBlk
      let postBlk: i32 = ssaAddBlock(f);
      let retParam: i32 = hasRetVal ? ssaAddBlockParam(f, postBlk, retTy) : -1;

      let moveId: i32 = changetype<SsaInst>(ssaInstPtr(f, callId)).nextInst;
      while (moveId >= 0) {
        let nxtMove: i32 = changetype<SsaInst>(ssaInstPtr(f, moveId)).nextInst;
        ssaAppendExistingInst(f, postBlk, moveId);
        moveId = nxtMove;
      }

      let cBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, callBlk));
      let pBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, postBlk));
      pBlk.termOp = cBlk.termOp;
      pBlk.succ0 = cBlk.succ0;
      pBlk.succ1 = cBlk.succ1;
      pBlk.condVal = cBlk.condVal;
      pBlk.retVal = cBlk.retVal;
      pBlk.jmpArg0Start = cBlk.jmpArg0Start;
      pBlk.jmpArg0Count = cBlk.jmpArg0Count;
      pBlk.jmpArg1Start = cBlk.jmpArg1Start;
      pBlk.jmpArg1Count = cBlk.jmpArg1Count;

      ssaRemoveInst(f, callId);

      if (hasRetVal && retParam >= 0) {
        let vmPtr: usize = newValMap(f.valCount + 16);
        setValReplace(vmPtr, origDst, retParam);
        rewriteAllUses(f, vmPtr);
      }

      // Initialize block & value maps from snapshot
      for (let i: i32 = 0; i < snapBlockCount; i++) blkMap[i] = -1;
      for (let i: i32 = 0; i < snapValCount; i++) valMap[i] = -1;
      for (let k: i32 = 0; k < f.paramCount; k++) {
        valMap[snapParamVals[k]] = callArgs[k];
      }

      // Pass A: create cloned blocks and their OP_BLK_PARAMs in RPO order
      for (let ri: i32 = 0; ri < snapRpoCount; ri++) {
        let ob: i32 = snapRpo[ri];
        let nb: i32 = ssaAddBlock(f);
        blkMap[ob] = nb;
        let sBlk: SsaBlock = changetype<SsaBlock>(snapBlocksPtr + ((ob * sizeof(SsaBlock)) as usize));
        for (let k: i32 = 0; k < sBlk.paramCount; k++) {
          let oldPv: i32 = snapBlkParams[sBlk.paramStart + k];
          let npv: i32 = ssaAddBlockParam(f, nb, snapValType[oldPv]);
          f.valAliasRegionPtr[npv] = snapValAlias[oldPv];
          f.valFlagsPtr[npv] = snapValFlags[oldPv];
          if ((snapValFlags[oldPv] & VF_CONST) != 0) {
            f.valConstPtr[npv] = snapValConst[oldPv];
          }
          valMap[oldPv] = npv;
        }
      }

      // Connect callBlk -> cloned entry block (blkMap[0])
      ssaSetTermJmp(f, callBlk, blkMap[0], 0, 0);

      // Pass B: clone instructions in RPO order
      for (let ri: i32 = 0; ri < snapRpoCount; ri++) {
        let ob: i32 = snapRpo[ri];
        let nb: i32 = blkMap[ob];
        let sBlk: SsaBlock = changetype<SsaBlock>(snapBlocksPtr + ((ob * sizeof(SsaBlock)) as usize));
        let sid: i32 = sBlk.firstInst;
        while (sid >= 0) {
          let si: SsaInst = changetype<SsaInst>(snapInstsPtr + ((sid * sizeof(SsaInst)) as usize));
          let nxt: i32 = si.nextInst;
          if (si.op != OP_NOP && (si.flags & IF_DEAD) == 0 && si.op != OP_PARAM && si.op != OP_BLK_PARAM) {
            let hasDst: bool = si.dstVal >= 0;
            let newId: i32 = -1;
            if (si.op == OP_CALL) {
              let naStart: i32 = ssaAllocCallArgs(f, si.arg1);
              for (let k: i32 = 0; k < si.arg1; k++) {
                f.callArgsPtr[naStart + k] = mapSnapVal(valMap, snapValCount, snapCallArgs[si.arg0 + k]);
              }
              newId = ssaAddInst(f, nb, OP_CALL, si.ty, naStart, si.arg1, -1, si.imm64, si.aux, hasDst);
            } else {
              let a0: i32 = mapSnapVal(valMap, snapValCount, si.arg0);
              let a1: i32 = mapSnapVal(valMap, snapValCount, si.arg1);
              let a2: i32 = mapSnapVal(valMap, snapValCount, si.arg2);
              newId = ssaAddInst(f, nb, si.op, si.ty, a0, a1, a2, si.imm64, si.aux, hasDst);
            }
            let newInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, newId));
            newInst.aliasRegion = si.aliasRegion;
            newInst.flags = si.flags;
            if (hasDst && newInst.dstVal >= 0) {
              let nd: i32 = newInst.dstVal;
              f.valTypePtr[nd] = snapValType[si.dstVal];
              f.valAliasRegionPtr[nd] = snapValAlias[si.dstVal];
              f.valFlagsPtr[nd] = snapValFlags[si.dstVal];
              if ((snapValFlags[si.dstVal] & VF_CONST) != 0) {
                f.valConstPtr[nd] = snapValConst[si.dstVal];
              }
              valMap[si.dstVal] = nd;
            }
          }
          sid = nxt;
        }
      }

      // Pass C: clone terminators in RPO order (TERM_RET -> TERM_JMP postBlk)
      for (let ri: i32 = 0; ri < snapRpoCount; ri++) {
        let ob: i32 = snapRpo[ri];
        let nb: i32 = blkMap[ob];
        let sBlk: SsaBlock = changetype<SsaBlock>(snapBlocksPtr + ((ob * sizeof(SsaBlock)) as usize));
        if (sBlk.termOp == TERM_RET) {
          if (hasRetVal && retParam >= 0) {
            let rv: i32 = mapSnapVal(valMap, snapValCount, sBlk.retVal);
            let ja: i32 = ssaAllocJmpArgs(f, 1);
            f.jmpArgsPtr[ja] = rv;
            ssaSetTermJmp(f, nb, postBlk, ja, 1);
          } else {
            ssaSetTermJmp(f, nb, postBlk, 0, 0);
          }
        } else if (sBlk.termOp == TERM_JMP) {
          let t0: i32 = (sBlk.succ0 >= 0 && sBlk.succ0 < snapBlockCount) ? blkMap[sBlk.succ0] : -1;
          let c0: i32 = sBlk.jmpArg0Count;
          let ja0: i32 = ssaAllocJmpArgs(f, c0);
          for (let k: i32 = 0; k < c0; k++) {
            f.jmpArgsPtr[ja0 + k] = mapSnapVal(valMap, snapValCount, snapJmpArgs[sBlk.jmpArg0Start + k]);
          }
          ssaSetTermJmp(f, nb, t0, ja0, c0);
        } else if (sBlk.termOp == TERM_BR) {
          let cond: i32 = mapSnapVal(valMap, snapValCount, sBlk.condVal);
          let t0: i32 = (sBlk.succ0 >= 0 && sBlk.succ0 < snapBlockCount) ? blkMap[sBlk.succ0] : -1;
          let c0: i32 = sBlk.jmpArg0Count;
          let ja0: i32 = ssaAllocJmpArgs(f, c0);
          for (let k: i32 = 0; k < c0; k++) {
            f.jmpArgsPtr[ja0 + k] = mapSnapVal(valMap, snapValCount, snapJmpArgs[sBlk.jmpArg0Start + k]);
          }
          let t1: i32 = (sBlk.succ1 >= 0 && sBlk.succ1 < snapBlockCount) ? blkMap[sBlk.succ1] : -1;
          let c1: i32 = sBlk.jmpArg1Count;
          let ja1: i32 = ssaAllocJmpArgs(f, c1);
          for (let k: i32 = 0; k < c1; k++) {
            f.jmpArgsPtr[ja1 + k] = mapSnapVal(valMap, snapValCount, snapJmpArgs[sBlk.jmpArg1Start + k]);
          }
          ssaSetTermBr(f, nb, cond, t0, ja0, c0, t1, ja1, c1);
        } else {
          changetype<SsaBlock>(ssaBlockPtr(f, nb)).termOp = sBlk.termOp;
        }
      }
    }

    ssaComputeRpoAndPreds(fnPtr);
    ssaComputeDomTree(fnPtr);
    ssaComputeLoops(fnPtr);
    ssaConstFoldAndSimplify(fnPtr);
    ssaDce(fnPtr);
  }
}

// ============================================================================
// Pass 0.6: Cross-Function Callee Inlining (Bounded)
// ============================================================================

@unsafe
function inlineCallFromTemplate(fnPtr: usize, callId: i32, tplPtr: usize): bool {
  if (fnPtr == 0 || tplPtr == 0 || fnPtr == tplPtr) return false;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  let tpl: SsaFunc = changetype<SsaFunc>(tplPtr);
  if (tpl.blockCount <= 0 || tpl.paramCount < 0) return false;
  if (tpl.rpoCount <= 0) ssaComputeRpoAndPreds(tplPtr);
  if (tpl.rpoCount <= 0 || tpl.rpoPtr[0] != 0) return false;

  let cInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, callId));
  if (cInst.op != OP_CALL || (cInst.flags & IF_DEAD) != 0 || cInst.blockId < 0) return false;
  if (cInst.arg1 != tpl.paramCount) return false;

  let tplBlk0: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(tpl, 0));
  if (tplBlk0.paramCount != 0) return false;

  let pCap: i32 = tpl.paramCount > 0 ? tpl.paramCount : 1;
  let tplParamVals: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < tpl.paramCount; i++) tplParamVals[i] = -1;

  let seenNonParam: bool = false;
  let pScan: i32 = tplBlk0.firstInst;
  while (pScan >= 0) {
    let pi: SsaInst = changetype<SsaInst>(ssaInstPtr(tpl, pScan));
    if (pi.op != OP_NOP && (pi.flags & IF_DEAD) == 0) {
      if (pi.op == OP_PARAM) {
        if (seenNonParam) return false;
        if (pi.aux >= 0 && pi.aux < tpl.paramCount && pi.dstVal >= 0) {
          tplParamVals[pi.aux] = pi.dstVal;
        }
      } else {
        seenNonParam = true;
      }
    }
    pScan = pi.nextInst;
  }
  for (let i: i32 = 0; i < tpl.paramCount; i++) {
    if (tplParamVals[i] < 0) return false;
  }

  let callBlk: i32 = cInst.blockId;
  let origDst: i32 = cInst.dstVal;
  let hasRetVal: bool = tpl.retType != TY_VOID && cInst.ty != TY_VOID && origDst >= 0;
  let retTy: i32 = hasRetVal ? f.valTypePtr[origDst] : TY_I64;

  let callArgs: ptr<i32> = alloc(pCap * 4) as ptr<i32>;
  for (let k: i32 = 0; k < tpl.paramCount; k++) {
    callArgs[k] = f.callArgsPtr[cInst.arg0 + k];
  }

  // Split callBlk at callId: move trailing instructions + terminator to postBlk
  let postBlk: i32 = ssaAddBlock(f);
  let retParam: i32 = hasRetVal ? ssaAddBlockParam(f, postBlk, retTy) : -1;

  let moveId: i32 = changetype<SsaInst>(ssaInstPtr(f, callId)).nextInst;
  while (moveId >= 0) {
    let nxtMove: i32 = changetype<SsaInst>(ssaInstPtr(f, moveId)).nextInst;
    ssaAppendExistingInst(f, postBlk, moveId);
    moveId = nxtMove;
  }

  let cBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, callBlk));
  let pBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, postBlk));
  pBlk.termOp = cBlk.termOp;
  pBlk.succ0 = cBlk.succ0;
  pBlk.succ1 = cBlk.succ1;
  pBlk.condVal = cBlk.condVal;
  pBlk.retVal = cBlk.retVal;
  pBlk.jmpArg0Start = cBlk.jmpArg0Start;
  pBlk.jmpArg0Count = cBlk.jmpArg0Count;
  pBlk.jmpArg1Start = cBlk.jmpArg1Start;
  pBlk.jmpArg1Count = cBlk.jmpArg1Count;

  ssaRemoveInst(f, callId);

  if (hasRetVal && retParam >= 0) {
    let vmPtr: usize = newValMap(f.valCount + 16);
    setValReplace(vmPtr, origDst, retParam);
    rewriteAllUses(f, vmPtr);
  }

  let tplBlockCount: i32 = tpl.blockCount;
  let tplValCount: i32 = tpl.valCount;
  let tvCap: i32 = tplValCount > 0 ? tplValCount : 1;
  let blkMap: ptr<i32> = alloc(tplBlockCount * 4) as ptr<i32>;
  let valMap: ptr<i32> = alloc(tvCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < tplBlockCount; i++) blkMap[i] = -1;
  for (let i: i32 = 0; i < tplValCount; i++) valMap[i] = -1;
  for (let k: i32 = 0; k < tpl.paramCount; k++) {
    valMap[tplParamVals[k]] = callArgs[k];
  }

  // Pass A: create cloned blocks and their OP_BLK_PARAMs in RPO order
  for (let ri: i32 = 0; ri < tpl.rpoCount; ri++) {
    let ob: i32 = tpl.rpoPtr[ri];
    let nb: i32 = ssaAddBlock(f);
    blkMap[ob] = nb;
    let tBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(tpl, ob));
    for (let k: i32 = 0; k < tBlk.paramCount; k++) {
      let oldPv: i32 = tpl.blockParamsPtr[tBlk.paramStart + k];
      let npv: i32 = ssaAddBlockParam(f, nb, tpl.valTypePtr[oldPv]);
      f.valAliasRegionPtr[npv] = tpl.valAliasRegionPtr[oldPv];
      f.valFlagsPtr[npv] = tpl.valFlagsPtr[oldPv];
      if ((tpl.valFlagsPtr[oldPv] & VF_CONST) != 0) {
        f.valConstPtr[npv] = tpl.valConstPtr[oldPv];
      }
      valMap[oldPv] = npv;
    }
  }

  // Connect callBlk -> cloned entry block (blkMap[0])
  ssaSetTermJmp(f, callBlk, blkMap[0], 0, 0);

  // Pass B: clone instructions in RPO order
  for (let ri: i32 = 0; ri < tpl.rpoCount; ri++) {
    let ob: i32 = tpl.rpoPtr[ri];
    let nb: i32 = blkMap[ob];
    let tBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(tpl, ob));
    let sid: i32 = tBlk.firstInst;
    while (sid >= 0) {
      let si: SsaInst = changetype<SsaInst>(ssaInstPtr(tpl, sid));
      let nxt: i32 = si.nextInst;
      if (si.op != OP_NOP && (si.flags & IF_DEAD) == 0 && si.op != OP_PARAM && si.op != OP_BLK_PARAM) {
        let hasDst: bool = si.dstVal >= 0;
        let newId: i32 = -1;
        if (si.op == OP_CALL) {
          let naStart: i32 = ssaAllocCallArgs(f, si.arg1);
          for (let k: i32 = 0; k < si.arg1; k++) {
            f.callArgsPtr[naStart + k] = mapSnapVal(valMap, tplValCount, tpl.callArgsPtr[si.arg0 + k]);
          }
          newId = ssaAddInst(f, nb, OP_CALL, si.ty, naStart, si.arg1, -1, si.imm64, si.aux, hasDst);
        } else {
          let a0: i32 = mapSnapVal(valMap, tplValCount, si.arg0);
          let a1: i32 = mapSnapVal(valMap, tplValCount, si.arg1);
          let a2: i32 = mapSnapVal(valMap, tplValCount, si.arg2);
          newId = ssaAddInst(f, nb, si.op, si.ty, a0, a1, a2, si.imm64, si.aux, hasDst);
        }
        let newInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, newId));
        newInst.aliasRegion = si.aliasRegion;
        newInst.flags = si.flags;
        if (hasDst && newInst.dstVal >= 0) {
          let nd: i32 = newInst.dstVal;
          f.valTypePtr[nd] = tpl.valTypePtr[si.dstVal];
          f.valAliasRegionPtr[nd] = tpl.valAliasRegionPtr[si.dstVal];
          f.valFlagsPtr[nd] = tpl.valFlagsPtr[si.dstVal];
          if ((tpl.valFlagsPtr[si.dstVal] & VF_CONST) != 0) {
            f.valConstPtr[nd] = tpl.valConstPtr[si.dstVal];
          }
          valMap[si.dstVal] = nd;
        }
      }
      sid = nxt;
    }
  }

  // Pass C: clone terminators in RPO order (TERM_RET -> TERM_JMP postBlk)
  for (let ri: i32 = 0; ri < tpl.rpoCount; ri++) {
    let ob: i32 = tpl.rpoPtr[ri];
    let nb: i32 = blkMap[ob];
    let tBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(tpl, ob));
    if (tBlk.termOp == TERM_RET) {
      if (hasRetVal && retParam >= 0) {
        let rv: i32 = mapSnapVal(valMap, tplValCount, tBlk.retVal);
        let ja: i32 = ssaAllocJmpArgs(f, 1);
        f.jmpArgsPtr[ja] = rv;
        ssaSetTermJmp(f, nb, postBlk, ja, 1);
      } else {
        ssaSetTermJmp(f, nb, postBlk, 0, 0);
      }
    } else if (tBlk.termOp == TERM_JMP) {
      let t0: i32 = (tBlk.succ0 >= 0 && tBlk.succ0 < tplBlockCount) ? blkMap[tBlk.succ0] : -1;
      let c0: i32 = tBlk.jmpArg0Count;
      let ja0: i32 = ssaAllocJmpArgs(f, c0);
      for (let k: i32 = 0; k < c0; k++) {
        f.jmpArgsPtr[ja0 + k] = mapSnapVal(valMap, tplValCount, tpl.jmpArgsPtr[tBlk.jmpArg0Start + k]);
      }
      ssaSetTermJmp(f, nb, t0, ja0, c0);
    } else if (tBlk.termOp == TERM_BR) {
      let cond: i32 = mapSnapVal(valMap, tplValCount, tBlk.condVal);
      let t0: i32 = (tBlk.succ0 >= 0 && tBlk.succ0 < tplBlockCount) ? blkMap[tBlk.succ0] : -1;
      let c0: i32 = tBlk.jmpArg0Count;
      let ja0: i32 = ssaAllocJmpArgs(f, c0);
      for (let k: i32 = 0; k < c0; k++) {
        f.jmpArgsPtr[ja0 + k] = mapSnapVal(valMap, tplValCount, tpl.jmpArgsPtr[tBlk.jmpArg0Start + k]);
      }
      let t1: i32 = (tBlk.succ1 >= 0 && tBlk.succ1 < tplBlockCount) ? blkMap[tBlk.succ1] : -1;
      let c1: i32 = tBlk.jmpArg1Count;
      let ja1: i32 = ssaAllocJmpArgs(f, c1);
      for (let k: i32 = 0; k < c1; k++) {
        f.jmpArgsPtr[ja1 + k] = mapSnapVal(valMap, tplValCount, tpl.jmpArgsPtr[tBlk.jmpArg1Start + k]);
      }
      ssaSetTermBr(f, nb, cond, t0, ja0, c0, t1, ja1, c1);
    } else {
      changetype<SsaBlock>(ssaBlockPtr(f, nb)).termOp = tBlk.termOp;
    }
  }

  return true;
}

@unsafe
export function ssaInlineCallees(
  fnPtr: usize,
  calleeMapPtr: usize,
  calleeMapLen: i32,
  inlineBudget: i32,
): void {
  if (fnPtr == 0 || calleeMapPtr == 0 || calleeMapLen <= 0 || inlineBudget <= 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;

  let maxCallerInsts: i32 = f.instCount <= 260 ? 380 : (f.instCount + 180);
  let maxCallerBlocks: i32 = f.blockCount <= 48 ? 64 : (f.blockCount + 36);
  let isLargeCaller: bool = f.instCount > 260 || f.blockCount > 48;

  let calleeMap: ptr<usize> = calleeMapPtr as ptr<usize>;
  let inlinedCount: i32 = 0;

  for (let round: i32 = 0; round < 2; round++) {
    if (inlinedCount >= inlineBudget || f.instCount > maxCallerInsts || f.blockCount > maxCallerBlocks) break;
    if (round == 0) {
      ssaComputeRpoAndPreds(fnPtr);
      ssaComputeDomTree(fnPtr);
      ssaComputeLoops(fnPtr);
    }

    let maxCalls: i32 = 32;
    let callIds: ptr<i32> = alloc(maxCalls * 4) as ptr<i32>;
    let callTpls: ptr<usize> = alloc(maxCalls * 8) as ptr<usize>;
    let callCnt: i32 = 0;

    for (let pass: i32 = 0; pass < 2 && callCnt < maxCalls; pass++) {
      if (pass == 1 && (round == 1 || isLargeCaller)) break;
      for (let ri: i32 = 0; ri < f.rpoCount && callCnt < maxCalls; ri++) {
        let bId: i32 = f.rpoPtr[ri];
        let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
        if (pass == 0 && blk.loopDepth <= 0) continue;
        if (pass == 1 && blk.loopDepth > 0) continue;
        let instId: i32 = blk.firstInst;
        while (instId >= 0 && callCnt < maxCalls) {
          let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
          if (inst.op == OP_CALL && (inst.flags & IF_DEAD) == 0) {
            let cid: i32 = inst.aux;
            if (cid >= 0 && cid < calleeMapLen && cid != f.fnIdx) {
              let tplPtr: usize = calleeMap[cid];
              if (tplPtr != 0 && tplPtr != fnPtr) {
                let tpl: SsaFunc = changetype<SsaFunc>(tplPtr);
                if (
                  tpl.blockCount > 0 &&
                  tpl.blockCount <= 6 &&
                  tpl.instCount <= 40 &&
                  inst.arg1 == tpl.paramCount &&
                  tpl.rpoCount > 0
                ) {
                  let isSelfRec: bool = false;
                  for (let tri: i32 = 0; tri < tpl.rpoCount && !isSelfRec; tri++) {
                    let tbId: i32 = tpl.rpoPtr[tri];
                    let tInstId: i32 = changetype<SsaBlock>(ssaBlockPtr(tpl, tbId)).firstInst;
                    while (tInstId >= 0) {
                      let tInst: SsaInst = changetype<SsaInst>(ssaInstPtr(tpl, tInstId));
                      if (tInst.op == OP_CALL && (tInst.flags & IF_DEAD) == 0 && (tInst.aux == cid || tInst.aux == f.fnIdx)) {
                        isSelfRec = true;
                        break;
                      }
                      tInstId = tInst.nextInst;
                    }
                  }
                  if (!isSelfRec) {
                    callIds[callCnt] = instId;
                    callTpls[callCnt] = tplPtr;
                    callCnt += 1;
                  }
                }
              }
            }
          }
          instId = inst.nextInst;
        }
      }
    }

    if (callCnt == 0) break;

    let roundInlined: i32 = 0;
    for (let ci: i32 = 0; ci < callCnt; ci++) {
      if (inlinedCount >= inlineBudget || f.instCount > maxCallerInsts || f.blockCount > maxCallerBlocks) break;
      if (inlineCallFromTemplate(fnPtr, callIds[ci], callTpls[ci])) {
        inlinedCount += 1;
        roundInlined += 1;
      }
    }

    if (roundInlined > 0) {
      if (round == 0) {
        ssaComputeRpoAndPreds(fnPtr);
        ssaComputeDomTree(fnPtr);
        ssaComputeLoops(fnPtr);
      }
    } else {
      break;
    }
  }
}

// ============================================================================
// Optimizer Pipeline Entry Point
// ============================================================================

@unsafe
export function ssaRunOptPasses(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;

  ssaTailRecToLoop(fnPtr);
  if (f.fnIdx >= 0 && f.instCount <= 48 && f.blockCount <= 10) {
    ssaSelfInline(fnPtr);
  }
  ssaComputeRpoAndPreds(fnPtr);
  ssaComputeDomTree(fnPtr);
  ssaComputeLoops(fnPtr);

  ssaConstFoldAndSimplify(fnPtr);
  ssaGvnAndMemOpt(fnPtr);
  ssaEgraphOpt(fnPtr);
  ssaConstFoldAndSimplify(fnPtr);
  ssaFoldAddressing(fnPtr);
  ssaLicm(fnPtr);
  ssaDce(fnPtr);
  ssaFoldAddressing(fnPtr);
  ssaVectorizeLoops(fnPtr);
  ssaInvertLoops(fnPtr);
  ssaDce(fnPtr);
  ssaSinkConstants(fnPtr);
}

@unsafe
export function ssaRunScalarOptPasses(fnPtr: usize): void {
  if (fnPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  if (f.blockCount <= 0) return;

  ssaTailRecToLoop(fnPtr);
  if (f.fnIdx >= 0 && f.instCount <= 48 && f.blockCount <= 10) {
    ssaSelfInline(fnPtr);
  }
  ssaComputeRpoAndPreds(fnPtr);
  ssaComputeDomTree(fnPtr);
  ssaComputeLoops(fnPtr);

  ssaConstFoldAndSimplify(fnPtr);
  ssaGvnAndMemOpt(fnPtr);
  ssaFoldAddressing(fnPtr);
  ssaLicm(fnPtr);
  ssaDce(fnPtr);
  ssaSinkConstants(fnPtr);
}

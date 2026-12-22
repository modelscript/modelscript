// SPDX-License-Identifier: AGPL-3.0-or-later
// SSA MIR Abstract Interpreter with Exact Machine Semantics (`mir-abstract-interp.ms`).
// Combines ReducedProduct (IntInterval x KnownBits x Congruence) with Fluctuat-style
// FloatError (real interval + rounding error + NaN/Inf flags) over MIR RPO CFG:
//   - Widening with thresholds on back-edges + narrowing passes for tight loop bounds
//   - Path-sensitive branch refinement on ICMP terminators (including stack.slot locals)
//   - Exact overflow-mode (OVF_WRAP vs OVF_TRAP/EXACT) & div/rem trap analysis
//   - Optional annotation of proved VF_NONZERO, VF_NOTRAP, VF_FINITE flags on MirFunc
// Zero generics; Stage-0 bootstrap compatible.
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  CAST_FPEXT,
  CAST_FPTOSI,
  CAST_FPTOUI,
  CAST_FPTRUNC,
  CAST_SEXT,
  CAST_SITOFP,
  CAST_TRUNC,
  CAST_UITOFP,
  CAST_ZEXT,
  instOvfMode,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BITNOT,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FDIV,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_GHOST_ASSERT,
  MIR_OP_ICMP,
  MIR_OP_LNOT,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_OR,
  MIR_OP_PROVED_GUARD,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  TERM_BR,
  VF_FINITE,
  VF_NONZERO,
  VF_NOTRAP,
} from "../../ir/mir-types";
import {
  feAdd,
  feBot,
  feConst,
  feDiv,
  feIsDefinitelyFinite,
  feJoin,
  feMaxAbsError,
  feMul,
  feNeg,
  feRange,
  feSub,
  feTop,
  feWiden,
  FloatError,
  ReducedProduct,
  rpAdd,
  rpAnd,
  rpAshr,
  rpBot,
  rpConst,
  rpContains,
  rpDiv,
  rpEquals,
  rpEvalCmp,
  rpJoin,
  rpLshr,
  rpMul,
  rpNarrow,
  rpNeg,
  rpNot,
  rpOr,
  rpRange,
  rpReduce,
  rpRefineCmp,
  rpRem,
  rpSext,
  rpShl,
  rpSub,
  rpTop,
  rpTrunc,
  rpWiden,
  rpXor,
  rpZext,
} from "../../verify/ai-domains";

function bitsToF64(bits: i64): f64 {
  unsafe { let buf = alloc(8 as usize) as i64*;
  buf[0] = bits;
  let fp = buf as f64*;
  return fp[0]; }
}

function intTypeWidth(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 32;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return 1;
  if (k == MIR_TY_INT) return mod.tyBits[ty] if mod.tyBits[ty] > 0 else 32; }
  return 32;
}

function intTypeSigned(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return true;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return false;
  if (k == MIR_TY_INT) return mod.tyLenOrRank[ty] != 0; }
  return true;
}

function isIntOrBoolTy(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty];
  return k == MIR_TY_INT || k == MIR_TY_BOOL; }
}

function isFloatTy(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty];
  return k == MIR_TY_F32 || k == MIR_TY_F64; }
}

function isStackSlotVal(fn: MirFunc, v: i32): bool {
  unsafe { let di = fn.valDefInst[v];
  return di >= 0 && (fn.instOp[di] as i32) == MIR_OP_STACK_SLOT; }
}

export class MirAiResult {
  valCount: i32;
  provedNonZeroDivs: i32;
  provedNoOverflowOps: i32;
  provedFiniteFloats: i32;
  provedGuards: i32;
  reducedTightenings: i32;
  rpLo: i64*;
  rpHi: i64*;
  rpValid: u8*;
  rpKbZeros: u64*;
  rpKbOnes: u64*;
  rpCongStride: i64*;
  rpCongOff: i64*;
  feRealLo: f64*;
  feRealHi: f64*;
  feErrHi: f64*;
  feMayBeNaN: u8*;
  feMayBeInf: u8*;
  feValid: u8*;

  constructor(valCount: i32) {
    this.valCount = valCount;
    let sz = valCount if valCount > 0 else 1;
    let u = sz as usize;
    this.provedNonZeroDivs = 0;
    this.provedNoOverflowOps = 0;
    this.provedFiniteFloats = 0;
    this.provedGuards = 0;
    this.reducedTightenings = 0;
    unsafe { this.rpLo = alloc(u * 8) as i64*; }
    unsafe { this.rpHi = alloc(u * 8) as i64*; }
    unsafe { this.rpValid = alloc(u) as u8*; }
    unsafe { this.rpKbZeros = alloc(u * 8) as u64*; }
    unsafe { this.rpKbOnes = alloc(u * 8) as u64*; }
    unsafe { this.rpCongStride = alloc(u * 8) as i64*; }
    unsafe { this.rpCongOff = alloc(u * 8) as i64*; }
    unsafe { this.feRealLo = alloc(u * 8) as f64*; }
    unsafe { this.feRealHi = alloc(u * 8) as f64*; }
    unsafe { this.feErrHi = alloc(u * 8) as f64*; }
    unsafe { this.feMayBeNaN = alloc(u) as u8*; }
    unsafe { this.feMayBeInf = alloc(u) as u8*; }
    unsafe { this.feValid = alloc(u) as u8*; }
    for (let i = 0; i < sz; i += 1) {
      unsafe { this.rpLo[i] = 0 as i64; }
      unsafe { this.rpHi[i] = 0 as i64; }
      unsafe { this.rpValid[i] = 0 as u8; }
      unsafe { this.rpKbZeros[i] = 0 as u64; }
      unsafe { this.rpKbOnes[i] = 0 as u64; }
      unsafe { this.rpCongStride[i] = 1 as i64; }
      unsafe { this.rpCongOff[i] = 0 as i64; }
      unsafe { this.feRealLo[i] = 0.0; }
      unsafe { this.feRealHi[i] = 0.0; }
      unsafe { this.feErrHi[i] = 0.0; }
      unsafe { this.feMayBeNaN[i] = 1 as u8; }
      unsafe { this.feMayBeInf[i] = 1 as u8; }
      unsafe { this.feValid[i] = 0 as u8; }
    }
  }
}

function rpLoad(arr: usize*, idx: i32): ReducedProduct {
  unsafe { return arr[idx] as ReducedProduct; }
}

function rpStore(arr: usize*, idx: i32, v: ReducedProduct): void {
  unsafe { arr[idx] = v as usize; }
}

function feLoad(arr: usize*, idx: i32): FloatError {
  unsafe { return arr[idx] as FloatError; }
}

function feStore(arr: usize*, idx: i32, v: FloatError): void {
  unsafe { arr[idx] = v as usize; }
}

export function mirRunAbstractInterp(mod: MirModule, fn: MirFunc, annotateFlags: bool): MirAiResult {
  let vc = fn.valCount;
  let nb = fn.blkCount;
  let res = new MirAiResult(vc);
  if (vc <= 0 || nb <= 0) return res;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  unsafe { let rpoPos = alloc(((nb + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= nb; i += 1) rpoPos[i] = -1;
  for (let ri = 0; ri < fn.rpoCount; ri += 1) rpoPos[fn.rpo[ri]] = ri;

  // Per-block incoming abstract state (values indexed 0..vc-1; stack slots share value indices).
  let blkReach = alloc((nb as usize)) as u8*;
  let blkVisits = alloc((nb as usize) * 4) as i32*;
  let blkInRp = alloc((nb as usize) * 8) as usize*;
  let blkInFe = alloc((nb as usize) * 8) as usize*;
  for (let bi = 0; bi < nb; bi += 1) {
    blkReach[bi] = 0 as u8;
    blkVisits[bi] = 0;
    let rpa = alloc((vc as usize) * 8) as usize*;
    let fea = alloc((vc as usize) * 8) as usize*;
    for (let v = 0; v < vc; v += 1) {
      let ty = fn.valTy[v];
      let w = intTypeWidth(mod, ty);
      let sgn = intTypeSigned(mod, ty);
      rpStore(rpa, v, rpBot(w, sgn));
      feStore(fea, v, feBot(mod.tyKind[ty] == MIR_TY_F32));
    }
    blkInRp[bi] = rpa as usize;
    blkInFe[bi] = fea as usize;
  }

  // Entry block starts at TOP for all values (params unknown).
  blkReach[0] = 1 as u8;
  let entryRp = blkInRp[0] as usize*;
  let entryFe = blkInFe[0] as usize*;
  for (let v = 0; v < vc; v += 1) {
    let ty = fn.valTy[v];
    let isSlot = isStackSlotVal(fn, v);
    if (isIntOrBoolTy(mod, ty) || isSlot) {
      rpStore(entryRp, v, rpTop(intTypeWidth(mod, ty) if !isSlot else 32, intTypeSigned(mod, ty) if !isSlot else true));
    }
    if (isFloatTy(mod, ty) || isSlot) {
      feStore(entryFe, v, feTop(mod.tyKind[ty] == MIR_TY_F32));
    }
  }

  let curRp = alloc((vc as usize) * 8) as usize*;
  let curFe = alloc((vc as usize) * 8) as usize*;
  let valFromSlot = alloc((vc as usize) * 4) as i32*;
  let outFlag = alloc(4 as usize) as i32*;

  // Run widening fixpoint phase (mode=0), then 2 narrowing passes (mode=1).
  let phase = 0;
  while (phase < 2) {
    let maxIter = (nb * 4 + 8) if phase == 0 else 2;
    let iter = 0;
    let changed = true;
    while (changed && iter < maxIter) {
      changed = false;
      iter += 1;

      if (phase == 1) {
        res.provedNonZeroDivs = 0;
        res.provedNoOverflowOps = 0;
        res.provedFiniteFloats = 0;
        res.provedGuards = 0;
        res.reducedTightenings = 0;
      }

      for (let ri = 0; ri < fn.rpoCount; ri += 1) {
        let bi = fn.rpo[ri];
        if (blkReach[bi] == (0 as u8)) continue;
        blkVisits[bi] = blkVisits[bi] + 1;

        let inRp = blkInRp[bi] as usize*;
        let inFe = blkInFe[bi] as usize*;
        for (let v = 0; v < vc; v += 1) {
          curRp[v] = inRp[v];
          curFe[v] = inFe[v];
          valFromSlot[v] = -1;
        }

        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          let ac = fn.instArgCount[ii] as i32;
          let as0 = fn.instArgStart[ii];
          let dst = fn.instDstVal[ii];
          let flags = fn.instFlags[ii] as i32;
          let ovfMode = instOvfMode(flags);
          let ty = fn.instTy[ii];

          if (op == MIR_OP_STACK_STORE && ac >= 2) {
            let slotV = fn.argPool[as0];
            let valV = fn.argPool[as0 + 1];
            if (slotV >= 0 && slotV < vc && valV >= 0 && valV < vc) {
              curRp[slotV] = curRp[valV];
              curFe[slotV] = curFe[valV];
            }
          } else if (op == MIR_OP_STACK_LOAD && ac >= 1 && dst >= 0 && dst < vc) {
            let slotV = fn.argPool[as0];
            if (slotV >= 0 && slotV < vc) {
              curRp[dst] = curRp[slotV];
              curFe[dst] = curFe[slotV];
              valFromSlot[dst] = slotV;
            }
          } else if (op == MIR_OP_CONST_INT && dst >= 0 && dst < vc) {
            rpStore(curRp, dst, rpConst(fn.instImm64[ii], intTypeWidth(mod, ty), intTypeSigned(mod, ty)));
          } else if (op == MIR_OP_CONST_BOOL && dst >= 0 && dst < vc) {
            let bv: i64 = (1 as i64) if fn.instImm64[ii] != (0 as i64) else (0 as i64);
            rpStore(curRp, dst, rpConst(bv, 1, false));
          } else if (op == MIR_OP_CONST_FLOAT && dst >= 0 && dst < vc) {
            let fv = bitsToF64(fn.instImm64[ii]);
            feStore(curFe, dst, feConst(fv, mod.tyKind[ty] == MIR_TY_F32));
          } else if (op == MIR_OP_COPY && ac >= 1 && dst >= 0 && dst < vc) {
            let src = fn.argPool[as0];
            if (src >= 0 && src < vc) {
              curRp[dst] = curRp[src];
              curFe[dst] = curFe[src];
              valFromSlot[dst] = valFromSlot[src];
            }
          } else if ((op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) && ac >= 3 && dst >= 0 && dst < vc) {
            let cv = fn.argPool[as0];
            let tv = fn.argPool[as0 + 1];
            let fv = fn.argPool[as0 + 2];
            if (cv >= 0 && cv < vc && tv >= 0 && tv < vc && fv >= 0 && fv < vc) {
              let cr = rpLoad(curRp, cv);
              if (!cr.isBot && cr.lo == (1 as i64) && cr.hi == (1 as i64)) {
                curRp[dst] = curRp[tv]; curFe[dst] = curFe[tv];
              } else if (!cr.isBot && cr.lo == (0 as i64) && cr.hi == (0 as i64)) {
                curRp[dst] = curRp[fv]; curFe[dst] = curFe[fv];
              } else {
                rpStore(curRp, dst, rpJoin(rpLoad(curRp, tv), rpLoad(curRp, fv)));
                feStore(curFe, dst, feJoin(feLoad(curFe, tv), feLoad(curFe, fv)));
              }
            }
          } else if (op == MIR_OP_CAST && ac >= 1 && dst >= 0 && dst < vc) {
            let src = fn.argPool[as0];
            let ck = fn.instExtra[ii];
            if (src >= 0 && src < vc) {
              if (ck == CAST_SEXT || ck == CAST_ZEXT || ck == CAST_TRUNC) {
                let sr = rpLoad(curRp, src);
                let dw = intTypeWidth(mod, ty);
                let ds = intTypeSigned(mod, ty);
                if (sr.isBot) rpStore(curRp, dst, rpBot(dw, ds));
                else if (ck == CAST_ZEXT) rpStore(curRp, dst, rpZext(sr, dw, ds));
                else if (ck == CAST_SEXT) rpStore(curRp, dst, rpSext(sr, dw, ds));
                else rpStore(curRp, dst, rpTrunc(sr, dw, ds));
              } else if (ck == CAST_SITOFP || ck == CAST_UITOFP) {
                let sr = rpLoad(curRp, src);
                let isF32 = mod.tyKind[ty] == MIR_TY_F32;
                if (sr.isBot) feStore(curFe, dst, feBot(isF32));
                else feStore(curFe, dst, feRange(sr.lo as f64, sr.hi as f64, isF32));
              } else if (ck == CAST_FPEXT || ck == CAST_FPTRUNC) {
                let sf = feLoad(curFe, src);
                feStore(curFe, dst, new FloatError(sf.realLo, sf.realHi, sf.errLo, sf.errHi, sf.mayBeNaN, sf.mayBeInf, sf.isBot, ck == CAST_FPTRUNC));
              } else if (ck == CAST_FPTOSI || ck == CAST_FPTOUI) {
                let sf = feLoad(curFe, src);
                let dw = intTypeWidth(mod, ty);
                let ds = intTypeSigned(mod, ty);
                if (feIsDefinitelyFinite(sf)) {
                  rpStore(curRp, dst, rpRange((sf.realLo + sf.errLo) as i64, (sf.realHi + sf.errHi) as i64, dw, ds));
                } else {
                  rpStore(curRp, dst, rpTop(dw, ds));
                }
              }
            }
          } else if (op == MIR_OP_NEG && ac >= 1 && dst >= 0 && dst < vc) {
            let a = rpLoad(curRp, fn.argPool[as0]);
            outFlag[0] = 0;
            rpStore(curRp, dst, rpNeg(a, ovfMode, outFlag));
            if (outFlag[0] != 0) {
              if (phase == 1) res.provedNoOverflowOps += 1;
              if (annotateFlags) fn.orValFlags(dst, VF_NOTRAP);
            }
          } else if (op == MIR_OP_BITNOT && ac >= 1 && dst >= 0 && dst < vc) {
            rpStore(curRp, dst, rpNot(rpLoad(curRp, fn.argPool[as0])));
          } else if (op == MIR_OP_LNOT && ac >= 1 && dst >= 0 && dst < vc) {
            let a = rpLoad(curRp, fn.argPool[as0]);
            if (a.isBot) rpStore(curRp, dst, rpBot(1, false));
            else if (a.lo == (0 as i64) && a.hi == (0 as i64)) rpStore(curRp, dst, rpConst(1 as i64, 1, false));
            else if (!rpContains(a, 0 as i64)) rpStore(curRp, dst, rpConst(0 as i64, 1, false));
            else rpStore(curRp, dst, rpRange(0 as i64, 1 as i64, 1, false));
          } else if ((op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) && ac >= 2 && dst >= 0 && dst < vc) {
            let a = rpLoad(curRp, fn.argPool[as0]);
            let b = rpLoad(curRp, fn.argPool[as0 + 1]);
            outFlag[0] = 0;
            let r = rpAdd(a, b, ovfMode, outFlag) if op == MIR_OP_ADD else (
              rpSub(a, b, ovfMode, outFlag) if op == MIR_OP_SUB else rpMul(a, b, ovfMode, outFlag)
            );
            rpStore(curRp, dst, r);
            if (outFlag[0] != 0) {
              if (phase == 1) res.provedNoOverflowOps += 1;
              if (annotateFlags) fn.orValFlags(dst, VF_NOTRAP);
            }
          } else if ((op == MIR_OP_SDIV || op == MIR_OP_UDIV || op == MIR_OP_SREM || op == MIR_OP_UREM) && ac >= 2 && dst >= 0 && dst < vc) {
            let a = rpLoad(curRp, fn.argPool[as0]);
            let b = rpLoad(curRp, fn.argPool[as0 + 1]);
            let isSigned = op == MIR_OP_SDIV || op == MIR_OP_SREM;
            let isDiv = op == MIR_OP_SDIV || op == MIR_OP_UDIV;
            outFlag[0] = 0;
            let r = rpDiv(a, b, isSigned, outFlag) if isDiv else rpRem(a, b, isSigned, outFlag);
            rpStore(curRp, dst, r);
            if (outFlag[0] != 0) {
              if (phase == 1) res.provedNonZeroDivs += 1;
              if (annotateFlags) {
                fn.orValFlags(dst, VF_NOTRAP);
                let bv = fn.argPool[as0 + 1];
                if (bv >= 0 && bv < vc) fn.orValFlags(bv, VF_NONZERO);
              }
            }
          } else if (op == MIR_OP_AND && ac >= 2 && dst >= 0 && dst < vc) {
            let rr = rpReduce(rpAnd(rpLoad(curRp, fn.argPool[as0]), rpLoad(curRp, fn.argPool[as0 + 1])));
            rpStore(curRp, dst, rr);
            if (phase == 1 && !rr.isBot && (rr.kb.zeros != (0 as u64) || rr.kb.ones != (0 as u64))) res.reducedTightenings += 1;
          } else if (op == MIR_OP_OR && ac >= 2 && dst >= 0 && dst < vc) {
            let rr = rpReduce(rpOr(rpLoad(curRp, fn.argPool[as0]), rpLoad(curRp, fn.argPool[as0 + 1])));
            rpStore(curRp, dst, rr);
            if (phase == 1 && !rr.isBot && (rr.kb.zeros != (0 as u64) || rr.kb.ones != (0 as u64))) res.reducedTightenings += 1;
          } else if (op == MIR_OP_XOR && ac >= 2 && dst >= 0 && dst < vc) {
            let rr = rpReduce(rpXor(rpLoad(curRp, fn.argPool[as0]), rpLoad(curRp, fn.argPool[as0 + 1])));
            rpStore(curRp, dst, rr);
            if (phase == 1 && !rr.isBot && (rr.kb.zeros != (0 as u64) || rr.kb.ones != (0 as u64))) res.reducedTightenings += 1;
          } else if (op == MIR_OP_SHL && ac >= 2 && dst >= 0 && dst < vc) {
            let rr = rpReduce(rpShl(rpLoad(curRp, fn.argPool[as0]), rpLoad(curRp, fn.argPool[as0 + 1])));
            rpStore(curRp, dst, rr);
            if (phase == 1 && !rr.isBot && rr.cong.stride > (1 as i64)) res.reducedTightenings += 1;
          } else if (op == MIR_OP_LSHR && ac >= 2 && dst >= 0 && dst < vc) {
            let rr = rpReduce(rpLshr(rpLoad(curRp, fn.argPool[as0]), rpLoad(curRp, fn.argPool[as0 + 1])));
            rpStore(curRp, dst, rr);
            if (phase == 1 && !rr.isBot && (rr.kb.zeros != (0 as u64) || rr.kb.ones != (0 as u64))) res.reducedTightenings += 1;
          } else if (op == MIR_OP_ASHR && ac >= 2 && dst >= 0 && dst < vc) {
            let rr = rpReduce(rpAshr(rpLoad(curRp, fn.argPool[as0]), rpLoad(curRp, fn.argPool[as0 + 1])));
            rpStore(curRp, dst, rr);
            if (phase == 1 && !rr.isBot && (rr.kb.zeros != (0 as u64) || rr.kb.ones != (0 as u64))) res.reducedTightenings += 1;
          } else if (op == MIR_OP_ICMP && ac >= 2 && dst >= 0 && dst < vc) {
            let r = rpEvalCmp(fn.instExtra[ii], rpLoad(curRp, fn.argPool[as0]), rpLoad(curRp, fn.argPool[as0 + 1]));
            rpStore(curRp, dst, r);
          } else if (op == MIR_OP_FNEG && ac >= 1 && dst >= 0 && dst < vc) {
            let rf = feNeg(feLoad(curFe, fn.argPool[as0]));
            feStore(curFe, dst, rf);
            if (feIsDefinitelyFinite(rf)) {
              if (phase == 1) res.provedFiniteFloats += 1;
              if (annotateFlags) fn.orValFlags(dst, VF_FINITE);
            }
          } else if ((op == MIR_OP_FADD || op == MIR_OP_FSUB || op == MIR_OP_FMUL || op == MIR_OP_FDIV) && ac >= 2 && dst >= 0 && dst < vc) {
            let a = feLoad(curFe, fn.argPool[as0]);
            let b = feLoad(curFe, fn.argPool[as0 + 1]);
            let rf = feAdd(a, b) if op == MIR_OP_FADD else (
              feSub(a, b) if op == MIR_OP_FSUB else (
                feMul(a, b) if op == MIR_OP_FMUL else feDiv(a, b)
              )
            );
            feStore(curFe, dst, rf);
            if (feIsDefinitelyFinite(rf)) {
              if (phase == 1) res.provedFiniteFloats += 1;
              if (annotateFlags) fn.orValFlags(dst, VF_FINITE);
            }
          } else if ((op == MIR_OP_PROVED_GUARD || op == MIR_OP_GHOST_ASSERT) && ac >= 1) {
            let cv = fn.argPool[as0];
            if (cv >= 0 && cv < vc) {
              let cr = rpLoad(curRp, cv);
              if (!cr.isBot && cr.lo == (1 as i64) && cr.hi == (1 as i64)) {
                if (phase == 1) res.provedGuards += 1;
                if (annotateFlags) fn.orValFlags(cv, VF_NONZERO);
              }
            }
          } else if (dst >= 0 && dst < vc) {
            // Conservative fallback for loads, calls, atomics, etc.
            if (isIntOrBoolTy(mod, ty)) {
              rpStore(curRp, dst, rpTop(intTypeWidth(mod, ty), intTypeSigned(mod, ty)));
            } else if (isFloatTy(mod, ty)) {
              feStore(curFe, dst, feTop(mod.tyKind[ty] == MIR_TY_F32));
            }
          }

          // Record final per-value summary during narrowing pass.
          if (phase == 1 && dst >= 0 && dst < vc) {
            if (isIntOrBoolTy(mod, ty)) {
              let r = rpLoad(curRp, dst);
              if (!r.isBot) {
                res.rpValid[dst] = 1 as u8;
                res.rpLo[dst] = r.lo;
                res.rpHi[dst] = r.hi;
                res.rpKbZeros[dst] = r.kb.zeros;
                res.rpKbOnes[dst] = r.kb.ones;
                res.rpCongStride[dst] = r.cong.stride;
                res.rpCongOff[dst] = r.cong.offset;
              }
            } else if (isFloatTy(mod, ty)) {
              let rf = feLoad(curFe, dst);
              if (!rf.isBot) {
                res.feValid[dst] = 1 as u8;
                res.feRealLo[dst] = rf.realLo;
                res.feRealHi[dst] = rf.realHi;
                res.feErrHi[dst] = feMaxAbsError(rf);
                res.feMayBeNaN[dst] = (1 if rf.mayBeNaN else 0) as u8;
                res.feMayBeInf[dst] = (1 if rf.mayBeInf else 0) as u8;
              }
            }
          }
          ii = fn.instNext[ii];
        }

        // Propagate state to successors with branch refinement on TERM_BR + ICMP.
        let top = fn.blkTermOp[bi];
        let brCc = -1;
        let brLhs = -1;
        let brRhs = -1;
        if (top == TERM_BR) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) {
            let ci = fn.valDefInst[cv];
            if (ci >= 0 && (fn.instOp[ci] as i32) == MIR_OP_ICMP && (fn.instArgCount[ci] as i32) >= 2) {
              brCc = fn.instExtra[ci];
              brLhs = fn.argPool[fn.instArgStart[ci]];
              brRhs = fn.argPool[fn.instArgStart[ci] + 1];
            }
          }
        }

        for (let edge = 0; edge < 2; edge += 1) {
          let succ = fn.blkSucc0[bi] if edge == 0 else fn.blkSucc1[bi];
          if (succ < 0 || succ >= nb) continue;
          if (edge == 1 && top != TERM_BR) continue;

          let sRp = blkInRp[succ] as usize*;
          let sFe = blkInFe[succ] as usize*;
          let isBack = rpoPos[succ] >= 0 && rpoPos[succ] <= ri;
          let doWiden = phase == 0 && isBack && blkVisits[succ] >= 2;
          let firstReach = blkReach[succ] == (0 as u8);
          if (firstReach) {
            blkReach[succ] = 1 as u8;
            changed = true;
          }

          // Edge-local refinement for ICMP condition.
          let refL = -1;
          let refR = -1;
          let refLVal = rpTop(32, true);
          let refRVal = rpTop(32, true);
          if (brCc >= 0 && brLhs >= 0 && brRhs >= 0 && brLhs < vc && brRhs < vc) {
            let rf = rpRefineCmp(brCc, rpLoad(curRp, brLhs), rpLoad(curRp, brRhs), edge == 0);
            if (rf.a.isBot || rf.b.isBot) continue; // Infeasible edge!
            refL = brLhs; refLVal = rf.a;
            refR = brRhs; refRVal = rf.b;
          }

          let eArgStart = fn.blkArg0Start[bi] if edge == 0 else fn.blkArg1Start[bi];
          let eArgCount = fn.blkArg0Count[bi] if edge == 0 else fn.blkArg1Count[bi];
          let sParamStart = fn.blkParamStart[succ];
          let sParamCount = fn.blkParamCount[succ];

          for (let v = 0; v < vc; v += 1) {
            let ty = fn.valTy[v];
            let isSlot = isStackSlotVal(fn, v);
            let srcRp = curRp[v] as ReducedProduct;
            if (v == refL || (refL >= 0 && valFromSlot[refL] == v)) srcRp = refLVal;
            else if (v == refR || (refR >= 0 && valFromSlot[refR] == v)) srcRp = refRVal;

            if (isIntOrBoolTy(mod, ty) || isSlot) {
              let oldV = rpLoad(sRp, v);
              let nextV = srcRp if firstReach else (
                rpWiden(oldV, srcRp) if doWiden else (
                  rpNarrow(oldV, srcRp) if phase == 1 else rpJoin(oldV, srcRp)
                )
              );
              if (!rpEquals(oldV, nextV)) {
                rpStore(sRp, v, nextV);
                changed = true;
              }
            }
            if (isFloatTy(mod, ty) || isSlot) {
              let srcFe = feLoad(curFe, v);
              let oldF = feLoad(sFe, v);
              let nextF = srcFe if firstReach else (
                feWiden(oldF, srcFe) if doWiden else feJoin(oldF, srcFe)
              );
              if (
                oldF.isBot != nextF.isBot || oldF.realLo != nextF.realLo ||
                oldF.realHi != nextF.realHi || oldF.mayBeNaN != nextF.mayBeNaN ||
                oldF.mayBeInf != nextF.mayBeInf
              ) {
                feStore(sFe, v, nextF);
                changed = true;
              }
            }
          }

          // Merge edge block arguments into successor block parameters.
          let pCnt = eArgCount if eArgCount < sParamCount else sParamCount;
          for (let k = 0; k < pCnt; k += 1) {
            let av = fn.argPool[eArgStart + k];
            let pv = fn.argPool[sParamStart + k];
            if (av < 0 || av >= vc || pv < 0 || pv >= vc) continue;
            let pty = fn.valTy[pv];
            if (isIntOrBoolTy(mod, pty)) {
              let oldV = rpLoad(sRp, pv);
              let srcV = refLVal if av == refL else (refRVal if av == refR else rpLoad(curRp, av));
              let nextV = srcV if firstReach else (
                rpWiden(oldV, srcV) if doWiden else (
                  rpNarrow(oldV, srcV) if phase == 1 else rpJoin(oldV, srcV)
                )
              );
              if (!rpEquals(oldV, nextV)) {
                rpStore(sRp, pv, nextV);
                changed = true;
              }
            } else if (isFloatTy(mod, pty)) {
              let oldF = feLoad(sFe, pv);
              let srcF = feLoad(curFe, av);
              let nextF = srcF if firstReach else (
                feWiden(oldF, srcF) if doWiden else feJoin(oldF, srcF)
              );
              if (
                oldF.isBot != nextF.isBot || oldF.realLo != nextF.realLo ||
                oldF.realHi != nextF.realHi || oldF.mayBeNaN != nextF.mayBeNaN ||
                oldF.mayBeInf != nextF.mayBeInf
              ) {
                feStore(sFe, pv, nextF);
                changed = true;
              }
            }
          }
        }
      }
    }
    phase += 1;
  } }

  return res;
}

export function mirApplyReducedProductTightening(r: ReducedProduct): ReducedProduct {
  return rpReduce(r);
}

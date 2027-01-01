// SPDX-License-Identifier: AGPL-3.0-or-later
// SSA MIR Abstract Interpreter with Exact Machine Semantics (`mir-abstract-interp.ms`).
// Combines ReducedProduct (IntInterval x KnownBits x Congruence) with Fluctuat-style
// FloatError (real interval + rounding error + NaN/Inf flags) over MIR RPO CFG:
//   - Widening with thresholds on back-edges + narrowing passes for tight loop bounds
//   - Path-sensitive branch refinement on ICMP terminators (including stack.slot locals)
//   - Exact overflow-mode (OVF_WRAP vs OVF_TRAP/EXACT) & div/rem trap analysis
//   - Optional annotation of proved VF_NONZERO, VF_NOTRAP, VF_FINITE flags on MirFunc
// Zero generics; Stage-0 bootstrap compatible.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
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
  LINK_EXPORT,
  LINK_IMPORT,
  LINK_INTERNAL,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FDIV,
  MIR_OP_FMUL,
  MIR_OP_FN_ADDR,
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
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  TERM_BR,
  TERM_RET,
  VF_FINITE,
  VF_NOALIAS,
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
  let m = scratchMark();
  let out = 0.0;
  unsafe { let buf = scratchAlloc(8 as usize) as i64*;
  buf[0] = bits;
  let fp = buf as f64*;
  out = fp[0]; }
  scratchReset(m);
  return out;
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

// Module-level interprocedural integer interval cache (populated by mirRunInterprocAttrProp).
let gIpaIntvOff: i32* = 0 as i32*;
let gIpaIntvOffLen: i32 = 0;
let gIpaIntvLo: i64* = 0 as i64*;
let gIpaIntvHi: i64* = 0 as i64*;
let gIpaIntvValid: u8* = 0 as u8*;

// Module-level interprocedural return-value interval & non-zero cache (indexed by fn.id).
let gIpaRetLen: i32 = 0;
let gIpaRetLo: i64* = 0 as i64*;
let gIpaRetHi: i64* = 0 as i64*;
let gIpaRetValid: u8* = 0 as u8*;
let gIpaRetNonZero: u8* = 0 as u8*;

export function mirClearInterprocIntervals(): void {
  gIpaIntvOff = 0 as i32*;
  gIpaIntvOffLen = 0;
  gIpaIntvLo = 0 as i64*;
  gIpaIntvHi = 0 as i64*;
  gIpaIntvValid = 0 as u8*;
  gIpaRetLen = 0;
  gIpaRetLo = 0 as i64*;
  gIpaRetHi = 0 as i64*;
  gIpaRetValid = 0 as u8*;
  gIpaRetNonZero = 0 as u8*;
}

function normalizeConstForIntType(raw: i64, width: i32, isSigned: bool): i64 {
  if (width <= 0 || width >= 64) return raw;
  if (width == 1) return (1 as i64) if (raw != (0 as i64)) else (0 as i64);
  let mask: u64 = ((1 as u64) << (width as u64)) - (1 as u64);
  let masked: u64 = (raw as u64) & mask;
  if (!isSigned) return masked as i64;
  let sh = 64 - width;
  return ((masked as i64) << (sh as i64)) >> (sh as i64);
}

export function mirRunAbstractInterp(mod: MirModule, fn: MirFunc, annotateFlags: bool): MirAiResult {
  let vc = fn.valCount;
  let nb = fn.blkCount;
  let res = new MirAiResult(vc);
  if (vc <= 0 || nb <= 0) return res;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  let scMark = scratchMark();

  unsafe { let rpoPos = scratchAlloc(((nb + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= nb; i += 1) rpoPos[i] = -1;
  for (let ri = 0; ri < fn.rpoCount; ri += 1) rpoPos[fn.rpo[ri]] = ri;

  // Detect whether any value requires float-domain tracking.
  let hasFloat = false;
  for (let v = 0; v < vc; v += 1) {
    if (isFloatTy(mod, fn.valTy[v]) || isStackSlotVal(fn, v)) {
      hasFloat = true;
      break;
    }
  }

  // Allocate one bottom element per value once and reuse across all blocks.
  let valBotRp = scratchAlloc((vc as usize) * 8) as usize*;
  let valBotFe = scratchAlloc((vc as usize) * 8) as usize* if hasFloat else (0 as usize*);
  for (let v = 0; v < vc; v += 1) {
    let ty = fn.valTy[v];
    rpStore(valBotRp, v, rpBot(intTypeWidth(mod, ty), intTypeSigned(mod, ty)));
    if (hasFloat) feStore(valBotFe, v, feBot(mod.tyKind[ty] == MIR_TY_F32));
  }

  // Per-block incoming abstract state (values indexed 0..vc-1; stack slots share value indices).
  let blkReach = scratchAlloc(nb as usize) as u8*;
  let blkVisits = scratchAlloc((nb as usize) * 4) as i32*;
  let blkInRp = scratchAlloc((nb as usize) * 8) as usize*;
  let blkInFe = scratchAlloc((nb as usize) * 8) as usize* if hasFloat else (0 as usize*);
  for (let bi = 0; bi < nb; bi += 1) {
    blkReach[bi] = 0 as u8;
    blkVisits[bi] = 0;
    let rpa = scratchAlloc((vc as usize) * 8) as usize*;
    for (let v = 0; v < vc; v += 1) rpa[v] = valBotRp[v];
    blkInRp[bi] = rpa as usize;
    if (hasFloat) {
      let fea = scratchAlloc((vc as usize) * 8) as usize*;
      for (let v = 0; v < vc; v += 1) fea[v] = valBotFe[v];
      blkInFe[bi] = fea as usize;
    }
  }

  // Entry block starts at TOP for all values (params unknown).
  blkReach[0] = 1 as u8;
  let entryRp = blkInRp[0] as usize*;
  let entryFe = blkInFe[0] as usize* if hasFloat else (0 as usize*);
  for (let v = 0; v < vc; v += 1) {
    let ty = fn.valTy[v];
    let isSlot = isStackSlotVal(fn, v);
    if (isIntOrBoolTy(mod, ty) || isSlot) {
      rpStore(entryRp, v, rpTop(intTypeWidth(mod, ty) if !isSlot else 32, intTypeSigned(mod, ty) if !isSlot else true));
    }
    if (hasFloat && (isFloatTy(mod, ty) || isSlot)) {
      feStore(entryFe, v, feTop(mod.tyKind[ty] == MIR_TY_F32));
    }
  }
  // Seed entry parameter intervals from whole-program interprocedural propagation (Wave 4B).
  if (fn.id >= 0 && fn.id < gIpaIntvOffLen && (gIpaIntvOff as usize) != 0) {
    let baseOff = gIpaIntvOff[fn.id];
    if (baseOff >= 0) {
      let entryParamMatch = fn.blkParamCount[0] == fn.paramCount;
      let eps = fn.blkParamStart[0];
      for (let p = 0; p < fn.paramCount; p += 1) {
        let slot = baseOff + p;
        if (gIpaIntvValid[slot] == 0u8) continue;
        let pv = fn.paramValStart + p;
        if (pv >= 0 && pv < vc && isIntOrBoolTy(mod, fn.valTy[pv])) {
          let ty = fn.valTy[pv];
          let seeded = rpRange(gIpaIntvLo[slot], gIpaIntvHi[slot], intTypeWidth(mod, ty), intTypeSigned(mod, ty));
          rpStore(entryRp, pv, seeded);
          if (entryParamMatch) {
            let epv = fn.argPool[eps + p];
            if (epv >= 0 && epv < vc && epv != pv && isIntOrBoolTy(mod, fn.valTy[epv])) {
              rpStore(entryRp, epv, seeded);
            }
          }
        }
      }
    }
  }

  let curRp = scratchAlloc((vc as usize) * 8) as usize*;
  let curFe = scratchAlloc((vc as usize) * 8) as usize* if hasFloat else (0 as usize*);
  let valFromSlot = scratchAlloc((vc as usize) * 4) as i32*;
  let outFlag = scratchAlloc(4 as usize) as i32*;

  // Run widening fixpoint phase (mode=0), then 2 narrowing passes (mode=1).
  let phase = 0;
  while (phase < 2) {
    let maxIter = nb * 4 + 8;
    if (maxIter > 32) maxIter = 32;
    if (phase != 0) maxIter = 2;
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
        let inFe = blkInFe[bi] as usize* if hasFloat else (0 as usize*);
        for (let v = 0; v < vc; v += 1) {
          curRp[v] = inRp[v];
          if (hasFloat) curFe[v] = inFe[v];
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
              if (hasFloat) curFe[slotV] = curFe[valV];
            }
          } else if (op == MIR_OP_STACK_LOAD && ac >= 1 && dst >= 0 && dst < vc) {
            let slotV = fn.argPool[as0];
            if (slotV >= 0 && slotV < vc) {
              curRp[dst] = curRp[slotV];
              if (hasFloat) curFe[dst] = curFe[slotV];
              valFromSlot[dst] = slotV;
            }
          } else if (op == MIR_OP_CONST_INT && dst >= 0 && dst < vc) {
            rpStore(curRp, dst, rpConst(fn.instImm64[ii], intTypeWidth(mod, ty), intTypeSigned(mod, ty)));
          } else if (op == MIR_OP_CONST_BOOL && dst >= 0 && dst < vc) {
            let bv: i64 = (1 as i64) if fn.instImm64[ii] != (0 as i64) else (0 as i64);
            rpStore(curRp, dst, rpConst(bv, 1, false));
          } else if (op == MIR_OP_CONST_FLOAT && dst >= 0 && dst < vc) {
            if (hasFloat) {
              let fv = bitsToF64(fn.instImm64[ii]);
              feStore(curFe, dst, feConst(fv, mod.tyKind[ty] == MIR_TY_F32));
            }
          } else if (op == MIR_OP_COPY && ac >= 1 && dst >= 0 && dst < vc) {
            let src = fn.argPool[as0];
            if (src >= 0 && src < vc) {
              curRp[dst] = curRp[src];
              if (hasFloat) curFe[dst] = curFe[src];
              valFromSlot[dst] = valFromSlot[src];
            }
          } else if ((op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) && ac >= 3 && dst >= 0 && dst < vc) {
            let cv = fn.argPool[as0];
            let tv = fn.argPool[as0 + 1];
            let fv = fn.argPool[as0 + 2];
            if (cv >= 0 && cv < vc && tv >= 0 && tv < vc && fv >= 0 && fv < vc) {
              let cr = rpLoad(curRp, cv);
              if (!cr.isBot && cr.lo == (1 as i64) && cr.hi == (1 as i64)) {
                curRp[dst] = curRp[tv]; if (hasFloat) curFe[dst] = curFe[tv];
              } else if (!cr.isBot && cr.lo == (0 as i64) && cr.hi == (0 as i64)) {
                curRp[dst] = curRp[fv]; if (hasFloat) curFe[dst] = curFe[fv];
              } else {
                rpStore(curRp, dst, rpJoin(rpLoad(curRp, tv), rpLoad(curRp, fv)));
                if (hasFloat) feStore(curFe, dst, feJoin(feLoad(curFe, tv), feLoad(curFe, fv)));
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
          } else if (op == MIR_OP_CALL && dst >= 0 && dst < vc && isIntOrBoolTy(mod, ty)) {
            let calleeId = fn.instExtra[ii];
            if (calleeId >= 0 && calleeId < gIpaRetLen && (gIpaRetValid as usize) != 0 && gIpaRetValid[calleeId] != 0u8) {
              rpStore(curRp, dst, rpRange(gIpaRetLo[calleeId], gIpaRetHi[calleeId], intTypeWidth(mod, ty), intTypeSigned(mod, ty)));
            } else {
              rpStore(curRp, dst, rpTop(intTypeWidth(mod, ty), intTypeSigned(mod, ty)));
            }
          } else if (op == MIR_OP_BUILTIN) {
            // Builtins (e.g. inline asm, atomics) may mutate any pointer/slot passed as an argument.
            for (let ai = 0; ai < ac; ai += 1) {
              let av = fn.argPool[as0 + ai];
              if (av >= 0 && av < vc) {
                rpStore(curRp, av, rpTop(64, true));
                if (hasFloat) feStore(curFe, av, feTop(false));
              }
            }
            if (dst >= 0 && dst < vc) {
              if (isIntOrBoolTy(mod, ty)) {
                rpStore(curRp, dst, rpTop(intTypeWidth(mod, ty), intTypeSigned(mod, ty)));
              } else if (isFloatTy(mod, ty)) {
                feStore(curFe, dst, feTop(mod.tyKind[ty] == MIR_TY_F32));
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
          let sFe = blkInFe[succ] as usize* if hasFloat else (0 as usize*);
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
              let oldRaw = sRp[v];
              let srcRaw = srcRp as usize;
              if (firstReach || oldRaw != srcRaw) {
                if (firstReach) {
                  sRp[v] = srcRaw;
                } else {
                  let oldV = oldRaw as ReducedProduct;
                  let nextV = rpWiden(oldV, srcRp) if doWiden else (
                    rpNarrow(oldV, srcRp) if phase == 1 else rpJoin(oldV, srcRp)
                  );
                  if (!rpEquals(oldV, nextV)) {
                    rpStore(sRp, v, nextV);
                    changed = true;
                  }
                }
              }
            }
            if (hasFloat && (isFloatTy(mod, ty) || isSlot)) {
              let oldFRaw = sFe[v];
              let srcFRaw = curFe[v];
              if (firstReach || oldFRaw != srcFRaw) {
                if (firstReach) {
                  sFe[v] = srcFRaw;
                } else {
                  let srcFe = srcFRaw as FloatError;
                  let oldF = oldFRaw as FloatError;
                  let nextF = feWiden(oldF, srcFe) if doWiden else feJoin(oldF, srcFe);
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
              let oldRaw = sRp[pv];
              let srcV = refLVal if av == refL else (refRVal if av == refR else rpLoad(curRp, av));
              let srcRaw = srcV as usize;
              if (firstReach || oldRaw != srcRaw) {
                if (firstReach) {
                  sRp[pv] = srcRaw;
                } else {
                  let oldV = oldRaw as ReducedProduct;
                  let nextV = rpWiden(oldV, srcV) if doWiden else (
                    rpNarrow(oldV, srcV) if phase == 1 else rpJoin(oldV, srcV)
                  );
                  if (!rpEquals(oldV, nextV)) {
                    rpStore(sRp, pv, nextV);
                    changed = true;
                  }
                }
              }
            } else if (hasFloat && isFloatTy(mod, pty)) {
              let oldFRaw = sFe[pv];
              let srcFRaw = curFe[av];
              if (firstReach || oldFRaw != srcFRaw) {
                if (firstReach) {
                  sFe[pv] = srcFRaw;
                } else {
                  let oldF = oldFRaw as FloatError;
                  let srcF = srcFRaw as FloatError;
                  let nextF = feWiden(oldF, srcF) if doWiden else feJoin(oldF, srcF);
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
      }
    }
    phase += 1;
  } }

  scratchReset(scMark);
  return res;
}

export function mirApplyReducedProductTightening(r: ReducedProduct): ReducedProduct {
  return rpReduce(r);
}

// Interprocedural argument attribute propagation (`VF_NONZERO`, `VF_NOALIAS`).
// Scans all functions in `mod` for `MIR_OP_FN_ADDR` (marking address-taken),
// intersects callsite argument flags for every `LINK_INTERNAL`, non-address-taken
// function with >= 1 direct `MIR_OP_CALL` callsite, and ORs surviving flags onto
// the callee's entry parameter values. Returns the count of newly annotated params.
export function mirRunInterprocAttrProp(mod: MirModule, skipMask: u8*, skipCount: i32): i32 {
  mirClearInterprocIntervals();
  let fnCount = mod.fnCount;
  if (fnCount <= 0) return 0;

  // Fast skip: if no unskipped internal function has parameters or integer return values, return immediately.
  let hasTarget = false;
  unsafe {
    for (let fi = 0; fi < fnCount; fi += 1) {
      let f = mod.getFunc(fi);
      if (f.linkage == LINK_INTERNAL && f.blkCount > 0) {
        if (isIntOrBoolTy(mod, f.retTy)) {
          hasTarget = true;
          break;
        }
        if ((skipMask as usize) == 0 || fi >= skipCount || skipMask[fi] == 0u8) {
          if (f.paramCount > 0) {
            hasTarget = true;
            break;
          }
        }
      }
    }
  }
  if (!hasTarget) return 0;

  let scMark = scratchMark();
  let annotated = 0;
  let attrMask = VF_NONZERO | VF_NOALIAS;

  unsafe {
    let maxFnId = -1;
    for (let fi = 0; fi < fnCount; fi += 1) {
      let f = mod.getFunc(fi);
      if (f.id > maxFnId) maxFnId = f.id;
    }
    if (maxFnId < 0 || maxFnId > 65536) {
      scratchReset(scMark);
      return 0;
    }
    let idToIdx = scratchAlloc(((maxFnId + 1) as usize) * 4) as i32*;
    for (let k = 0; k <= maxFnId; k += 1) idToIdx[k] = -1;
    for (let fi = 0; fi < fnCount; fi += 1) {
      let f = mod.getFunc(fi);
      if (f.id >= 0 && f.id <= maxFnId) idToIdx[f.id] = fi;
    }

    let addrTaken = scratchAlloc(fnCount as usize) as u8*;
    let seenCall = scratchAlloc(fnCount as usize) as u8*;
    let fnParamFlags = scratchAlloc((fnCount as usize) * 8) as usize*;
    let fnParamLo = scratchAlloc((fnCount as usize) * 8) as usize*;
    let fnParamHi = scratchAlloc((fnCount as usize) * 8) as usize*;
    let fnParamState = scratchAlloc((fnCount as usize) * 8) as usize*; // 0=unseen, 1=bounded, 2=top
    let totalParams = 0;

    for (let fi = 0; fi < fnCount; fi += 1) {
      addrTaken[fi] = 0u8;
      seenCall[fi] = 0u8;
      let fn = mod.getFunc(fi);
      let pc = fn.paramCount;
      if (pc > 0) {
        totalParams += pc;
        let pf = scratchAlloc((pc as usize) * 4) as i32*;
        let pLo = scratchAlloc((pc as usize) * 8) as i64*;
        let pHi = scratchAlloc((pc as usize) * 8) as i64*;
        let pSt = scratchAlloc(pc as usize) as u8*;
        for (let p = 0; p < pc; p += 1) {
          pf[p] = attrMask;
          pLo[p] = 0 as i64;
          pHi[p] = 0 as i64;
          pSt[p] = 0u8;
        }
        fnParamFlags[fi] = pf as usize;
        fnParamLo[fi] = pLo as usize;
        fnParamHi[fi] = pHi as usize;
        fnParamState[fi] = pSt as usize;
      } else {
        fnParamFlags[fi] = 0 as usize;
        fnParamLo[fi] = 0 as usize;
        fnParamHi[fi] = 0 as usize;
        fnParamState[fi] = 0 as usize;
      }
    }

    // Pass 1: mark address-taken functions and intersect direct callsite flags / join constant intervals.
    for (let ci = 0; ci < fnCount; ci += 1) {
      let caller = mod.getFunc(ci);
      let vc = caller.valCount;
      for (let bi = 0; bi < caller.blkCount; bi += 1) {
        let ii = caller.blkFirstInst[bi];
        while (ii >= 0) {
          let op = caller.instOp[ii] as i32;
          if (op == MIR_OP_FN_ADDR) {
            let tgtId = caller.instImm64[ii] as i32;
            let tgt = idToIdx[tgtId] if (tgtId >= 0 && tgtId <= maxFnId) else -1;
            if (tgt >= 0 && tgt < fnCount) addrTaken[tgt] = 1u8;
          } else if (op == MIR_OP_CALL) {
            let calleeId = caller.instExtra[ii];
            let calleeIdx = idToIdx[calleeId] if (calleeId >= 0 && calleeId <= maxFnId) else -1;
            if (calleeIdx >= 0 && calleeIdx < fnCount) {
              let callee = mod.getFunc(calleeIdx);
              let pc = callee.paramCount;
              let pfPtr = fnParamFlags[calleeIdx];
              if (pc > 0 && pfPtr != (0 as usize)) {
                let pf = pfPtr as i32*;
                let pLo = fnParamLo[calleeIdx] as i64*;
                let pHi = fnParamHi[calleeIdx] as i64*;
                let pSt = fnParamState[calleeIdx] as u8*;
                let ac = caller.instArgCount[ii] as i32;
                let as0 = caller.instArgStart[ii];
                if (ac != pc) {
                  for (let p = 0; p < pc; p += 1) {
                    pf[p] = 0;
                    pSt[p] = 2u8;
                  }
                } else {
                  for (let p = 0; p < pc; p += 1) {
                    let af = 0;
                    let av = caller.argPool[as0 + p];
                    let hasConst = false;
                    let cRaw: i64 = 0 as i64;
                    if (av >= 0 && av < vc) {
                      af = caller.getValFlags(av) & attrMask;
                      let cur = av;
                      let steps = 0;
                      while (steps < 8 && cur >= 0 && cur < vc) {
                        let di = caller.valDefInst[cur];
                        if (di < 0) break;
                        let dop = caller.instOp[di] as i32;
                        if (dop == MIR_OP_COPY && (caller.instArgCount[di] as i32) >= 1) {
                          let nxt = caller.argPool[caller.instArgStart[di]];
                          if (nxt == cur) break;
                          cur = nxt;
                          steps += 1;
                          continue;
                        }
                        if (dop == MIR_OP_CONST_INT) {
                          hasConst = true;
                          cRaw = caller.instImm64[di];
                          if (cRaw != (0 as i64)) af = af | VF_NONZERO;
                        }
                        if (dop == MIR_OP_STACK_SLOT || dop == MIR_OP_STR_ADDR) {
                          af = af | VF_NOALIAS;
                        }
                        break;
                      }
                    }
                    pf[p] = pf[p] & af;
                    if (pSt[p] != 2u8) {
                      let pv = callee.paramValStart + p;
                      if (hasConst && pv >= 0 && pv < callee.valCount && isIntOrBoolTy(mod, callee.valTy[pv])) {
                        let pTy = callee.valTy[pv];
                        let norm = normalizeConstForIntType(cRaw, intTypeWidth(mod, pTy), intTypeSigned(mod, pTy));
                        if (pSt[p] == 0u8) {
                          pLo[p] = norm;
                          pHi[p] = norm;
                          pSt[p] = 1u8;
                        } else {
                          if (norm < pLo[p]) pLo[p] = norm;
                          if (norm > pHi[p]) pHi[p] = norm;
                        }
                      } else {
                        pSt[p] = 2u8;
                      }
                    }
                  }
                }
              }
              seenCall[calleeIdx] = 1u8;
            }
          }
          ii = caller.instNext[ii];
        }
      }
    }

    // Pass 2: propagate surviving flags & joined integer intervals onto internal non-address-taken callees.
    let intvNeeded = 0;
    for (let fi = 0; fi < fnCount; fi += 1) {
      if (addrTaken[fi] != 0u8 || seenCall[fi] == 0u8) continue;
      let fn = mod.getFunc(fi);
      if (fn.linkage != LINK_INTERNAL || fn.blkCount <= 0 || fn.paramCount <= 0) continue;
      let pSt = fnParamState[fi] as u8*;
      let anyB = false;
      for (let p = 0; p < fn.paramCount; p += 1) {
        if (pSt[p] == 1u8) { anyB = true; break; }
      }
      if (anyB) intvNeeded += fn.paramCount;
    }
    if (intvNeeded > 0) {
      let offLen = maxFnId + 1;
      let offArr = alloc((offLen as usize) * 4) as i32*;
      for (let k = 0; k < offLen; k += 1) offArr[k] = -1;
      let loArr = alloc((intvNeeded as usize) * 8) as i64*;
      let hiArr = alloc((intvNeeded as usize) * 8) as i64*;
      let vArr = alloc(intvNeeded as usize) as u8*;
      let curOff = 0;
      for (let fi = 0; fi < fnCount; fi += 1) {
        if (addrTaken[fi] != 0u8 || seenCall[fi] == 0u8) continue;
        let fn = mod.getFunc(fi);
        if (fn.linkage != LINK_INTERNAL || fn.blkCount <= 0 || fn.paramCount <= 0) continue;
        let pSt = fnParamState[fi] as u8*;
        let pLo = fnParamLo[fi] as i64*;
        let pHi = fnParamHi[fi] as i64*;
        let anyB = false;
        for (let p = 0; p < fn.paramCount; p += 1) {
          if (pSt[p] == 1u8) { anyB = true; break; }
        }
        if (!anyB) continue;
        if (fn.id >= 0 && fn.id < offLen) offArr[fn.id] = curOff;
        for (let p = 0; p < fn.paramCount; p += 1) {
          if (pSt[p] == 1u8) {
            loArr[curOff + p] = pLo[p];
            hiArr[curOff + p] = pHi[p];
            vArr[curOff + p] = 1u8;
          } else {
            loArr[curOff + p] = 0 as i64;
            hiArr[curOff + p] = 0 as i64;
            vArr[curOff + p] = 0u8;
          }
        }
        curOff += fn.paramCount;
      }
      gIpaIntvOff = offArr;
      gIpaIntvOffLen = offLen;
      gIpaIntvLo = loArr;
      gIpaIntvHi = hiArr;
      gIpaIntvValid = vArr;
    }

    for (let fi = 0; fi < fnCount; fi += 1) {
      if (addrTaken[fi] != 0u8 || seenCall[fi] == 0u8) continue;
      let fn = mod.getFunc(fi);
      if (fn.linkage != LINK_INTERNAL || fn.blkCount <= 0) continue;
      let pc = fn.paramCount;
      let pfPtr = fnParamFlags[fi];
      if (pc <= 0 || pfPtr == (0 as usize)) continue;
      let pf = pfPtr as i32*;
      let pLo = fnParamLo[fi] as i64*;
      let pHi = fnParamHi[fi] as i64*;
      let pSt = fnParamState[fi] as u8*;
      let entryParamMatch = fn.blkParamCount[0] == pc;
      let eps = fn.blkParamStart[0];
      for (let p = 0; p < pc; p += 1) {
        let f = pf[p] & attrMask;
        if (pSt[p] == 1u8 && (pLo[p] > (0 as i64) || pHi[p] < (0 as i64))) {
          f = f | VF_NONZERO;
        }
        if (f == 0) continue;
        let pv = fn.paramValStart + p;
        if (pv >= 0 && pv < fn.valCount) {
          let oldF = fn.getValFlags(pv);
          if ((oldF | f) != oldF) {
            fn.orValFlags(pv, f);
            annotated += 1;
          }
        }
        if (entryParamMatch) {
          let epv = fn.argPool[eps + p];
          if (epv >= 0 && epv < fn.valCount && epv != pv) {
            fn.orValFlags(epv, f);
          }
        }
      }
    }

    // Pass 3: compute return-value interval & VF_NONZERO summaries for LINK_INTERNAL functions
    // whose TERM_RET operands are all constants (following MIR_OP_COPY, normalized to fn.retTy)
    // or known VF_NONZERO values, then annotate direct MIR_OP_CALL dst values.
    let retLen = maxFnId + 1;
    let retLoArr = alloc((retLen as usize) * 8) as i64*;
    let retHiArr = alloc((retLen as usize) * 8) as i64*;
    let retValArr = alloc(retLen as usize) as u8*;
    let retNzArr = alloc(retLen as usize) as u8*;
    let anyRetSummary = false;
    for (let k = 0; k < retLen; k += 1) {
      retLoArr[k] = 0 as i64;
      retHiArr[k] = 0 as i64;
      retValArr[k] = 0u8;
      retNzArr[k] = 0u8;
    }

    for (let fi = 0; fi < fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      if (fn.linkage != LINK_INTERNAL || fn.blkCount <= 0 || fn.id < 0 || fn.id >= retLen) continue;
      if (!isIntOrBoolTy(mod, fn.retTy)) continue;
      let rW = intTypeWidth(mod, fn.retTy);
      let rS = intTypeSigned(mod, fn.retTy);
      let retState: i32 = 0; // 0=unseen, 1=bounded, 2=top
      let rLo: i64 = 0 as i64;
      let rHi: i64 = 0 as i64;
      let rNz = true;
      let sawRet = false;
      let vc = fn.valCount;
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        if (fn.blkTermOp[bi] != TERM_RET) continue;
        sawRet = true;
        let rv = fn.blkRetVal[bi];
        if (rv < 0 || rv >= vc) {
          retState = 2;
          rNz = false;
          break;
        }
        let cur = rv;
        let steps = 0;
        let origNz = (fn.getValFlags(rv) & VF_NONZERO) != 0;
        let foundConst = false;
        let cRaw: i64 = 0 as i64;
        while (steps < 8 && cur >= 0 && cur < vc) {
          if ((fn.getValFlags(cur) & VF_NONZERO) != 0) origNz = true;
          let di = fn.valDefInst[cur];
          if (di < 0) break;
          let dop = fn.instOp[di] as i32;
          if (dop == MIR_OP_COPY && (fn.instArgCount[di] as i32) >= 1) {
            let nxt = fn.argPool[fn.instArgStart[di]];
            if (nxt == cur) break;
            cur = nxt;
            steps += 1;
            continue;
          }
          if (dop == MIR_OP_CONST_INT) {
            foundConst = true;
            cRaw = fn.instImm64[di];
          }
          break;
        }
        if (foundConst) {
          let norm = normalizeConstForIntType(cRaw, rW, rS);
          if (retState == 0) {
            rLo = norm;
            rHi = norm;
            retState = 1;
          } else if (retState == 1) {
            if (norm < rLo) rLo = norm;
            if (norm > rHi) rHi = norm;
          }
          if (norm == (0 as i64)) rNz = false;
        } else {
          retState = 2;
          if (!origNz) rNz = false;
        }
      }
      if (!sawRet) continue;
      if (retState == 1) {
        retLoArr[fn.id] = rLo;
        retHiArr[fn.id] = rHi;
        retValArr[fn.id] = 1u8;
        if (rLo > (0 as i64) || rHi < (0 as i64)) rNz = true;
        anyRetSummary = true;
      }
      if (rNz) {
        retNzArr[fn.id] = 1u8;
        anyRetSummary = true;
      }
    }

    if (anyRetSummary) {
      gIpaRetLen = retLen;
      gIpaRetLo = retLoArr;
      gIpaRetHi = retHiArr;
      gIpaRetValid = retValArr;
      gIpaRetNonZero = retNzArr;

      for (let ci = 0; ci < fnCount; ci += 1) {
        if ((skipMask as usize) != 0 && ci < skipCount && skipMask[ci] != 0u8) continue;
        let caller = mod.getFunc(ci);
        let vc = caller.valCount;
        for (let bi = 0; bi < caller.blkCount; bi += 1) {
          let ii = caller.blkFirstInst[bi];
          while (ii >= 0) {
            if ((caller.instOp[ii] as i32) == MIR_OP_CALL) {
              let calleeId = caller.instExtra[ii];
              let dst = caller.instDstVal[ii];
              if (calleeId >= 0 && calleeId < retLen && dst >= 0 && dst < vc) {
                let nz = retNzArr[calleeId] != 0u8;
                if (!nz && retValArr[calleeId] != 0u8 && (retLoArr[calleeId] > (0 as i64) || retHiArr[calleeId] < (0 as i64))) {
                  nz = true;
                }
                if (nz) {
                  let oldF = caller.getValFlags(dst);
                  if ((oldF & VF_NONZERO) == 0) {
                    caller.orValFlags(dst, VF_NONZERO);
                    annotated += 1;
                  }
                }
              }
            }
            ii = caller.instNext[ii];
          }
        }
      }
    }
  }

  scratchReset(scMark);
  return annotated;
}

function findBytesSubstr(hay: usize, hLen: i32, needle: usize, nLen: i32): i32 {
  if (nLen <= 0 || hLen < nLen) return -1;
  unsafe {
    let hp = hay as u8*;
    let np = needle as u8*;
    let lim = hLen - nLen;
    for (let i = 0; i <= lim; i += 1) {
      let ok = true;
      for (let j = 0; j < nLen; j += 1) {
        if (hp[i + j] != np[j]) { ok = false; break; }
      }
      if (ok) return i;
    }
  }
  return -1;
}

function bytesHasPrefixAt(hay: usize, hLen: i32, pfx: usize, pLen: i32): bool {
  if (hLen < pLen) return false;
  unsafe {
    let hp = hay as u8*;
    let pp = pfx as u8*;
    for (let i = 0; i < pLen; i += 1) {
      if (hp[i] != pp[i]) return false;
    }
  }
  return true;
}

function bytesHasSuffixAt(hay: usize, hLen: i32, sfx: usize, sLen: i32): bool {
  if (hLen < sLen) return false;
  let off = hLen - sLen;
  unsafe {
    let hp = hay as u8*;
    let sp = sfx as u8*;
    for (let i = 0; i < sLen; i += 1) {
      if (hp[off + i] != sp[i]) return false;
    }
  }
  return true;
}

// Checks whether `candName` matches `<traitPrefix>__vfn_<Impl>_<methodSuffix>` (with non-empty `<Impl>`).
function matchesTraitVfn(
  candPtr: usize,
  candLen: i32,
  traitPtr: usize,
  traitLen: i32,
  methodPtr: usize,
  methodLen: i32
): bool {
  // Minimum length: traitLen + 6 ("__vfn_") + 1 (Impl) + 1 ("_") + methodLen
  if (candLen < traitLen + 8 + methodLen) return false;
  if (!bytesHasPrefixAt(candPtr, candLen, traitPtr, traitLen)) return false;
  unsafe {
    let cp = candPtr as u8*;
    let vfnTag = "__vfn_" as u8*;
    for (let i = 0; i < 6; i += 1) {
      if (cp[traitLen + i] != vfnTag[i]) return false;
    }
    let mOff = candLen - methodLen;
    if (cp[mOff - 1] != (95 as u8)) return false; // '_'
    let mp = methodPtr as u8*;
    for (let j = 0; j < methodLen; j += 1) {
      if (cp[mOff + j] != mp[j]) return false;
    }
  }
  return true;
}

// Checks whether `candName` starts with `<traitPrefix>__vtab_`.
function matchesTraitVtab(candPtr: usize, candLen: i32, traitPtr: usize, traitLen: i32): bool {
  if (candLen < traitLen + 8) return false;
  if (!bytesHasPrefixAt(candPtr, candLen, traitPtr, traitLen)) return false;
  unsafe {
    let cp = candPtr as u8*;
    let vtTag = "__vtab_" as u8*;
    for (let i = 0; i < 7; i += 1) {
      if (cp[traitLen + i] != vtTag[i]) return false;
    }
  }
  return true;
}

// Whole-program monomorphic interface devirtualization.
// For each dispatcher `T__vdisp_<m>(__fp, __data, args...)`:
//   - Requires strictly one concrete `T__vfn_<Impl>_<m>` in `mod` (non-import, blkCount > 0)
//   - Requires at most one `T__vtab_*` function in `mod`
//   - Requires NO `MIR_OP_FN_ADDR` referencing any other `T__vfn_*_<m>` function
//   - Requires exact signature match (`vfn.paramCount == disp.paramCount - 1`, matching retTy and param types)
// Rewrites direct `call T__vdisp_<m>(slot, self, args...)` -> `call T__vfn_<Impl>_<m>(self, args...)`.
export function mirRunDevirt(mod: MirModule): i32 {
  let fnCount = mod.fnCount;
  if (fnCount <= 0) return 0;

  // Quick check for any `__vdisp_` function before allocating scratch tables.
  let hasDisp = false;
  let vdispTag = "__vdisp_" as usize;
  for (let fi = 0; fi < fnCount; fi += 1) {
    let fn = mod.getFunc(fi);
    if (findBytesSubstr(fn.namePtr, fn.nameLen, vdispTag, 8) >= 0) {
      hasDisp = true;
      break;
    }
  }
  if (!hasDisp) return 0;

  let scMark = scratchMark();
  let rewritten = 0;
  unsafe {
    let maxFnId = -1;
    for (let fi = 0; fi < fnCount; fi += 1) {
      let f = mod.getFunc(fi);
      if (f.id > maxFnId) maxFnId = f.id;
    }
    if (maxFnId < 0 || maxFnId > 65536) {
      scratchReset(scMark);
      return 0;
    }
    let idToIdx = scratchAlloc(((maxFnId + 1) as usize) * 4) as i32*;
    let dispTarget = scratchAlloc(((maxFnId + 1) as usize) * 4) as i32*;
    let fnAddrTaken = scratchAlloc(fnCount as usize) as u8*;
    for (let k = 0; k <= maxFnId; k += 1) {
      idToIdx[k] = -1;
      dispTarget[k] = -1;
    }
    for (let fi = 0; fi < fnCount; fi += 1) {
      let f = mod.getFunc(fi);
      if (f.id >= 0 && f.id <= maxFnId) idToIdx[f.id] = fi;
      fnAddrTaken[fi] = 0u8;
    }

    // Collect all functions whose address is taken via MIR_OP_FN_ADDR.
    for (let ci = 0; ci < fnCount; ci += 1) {
      let f = mod.getFunc(ci);
      for (let bi = 0; bi < f.blkCount; bi += 1) {
        let ii = f.blkFirstInst[bi];
        while (ii >= 0) {
          if ((f.instOp[ii] as i32) == MIR_OP_FN_ADDR) {
            let tgtId = f.instImm64[ii] as i32;
            if (tgtId >= 0 && tgtId <= maxFnId) {
              let tgtIdx = idToIdx[tgtId];
              if (tgtIdx >= 0 && tgtIdx < fnCount) fnAddrTaken[tgtIdx] = 1u8;
            }
          }
          ii = f.instNext[ii];
        }
      }
    }

    // Identify monomorphic dispatchers.
    let anyTarget = false;
    for (let di = 0; di < fnCount; di += 1) {
      let disp = mod.getFunc(di);
      if (disp.id < 0 || disp.id > maxFnId) continue;
      if (disp.linkage == LINK_EXPORT) continue;
      let pos = findBytesSubstr(disp.namePtr, disp.nameLen, vdispTag, 8);
      if (pos <= 0) continue;
      let traitPtr = disp.namePtr;
      let traitLen = pos;
      let methodOff = pos + 8;
      let methodLen = disp.nameLen - methodOff;
      if (methodLen <= 0 || disp.paramCount < 2) continue;
      let methodPtr = disp.namePtr + (methodOff as usize);

      // Must have at most one `T__vtab_*` function in the entire module.
      let vtabCount = 0;
      for (let vi = 0; vi < fnCount; vi += 1) {
        let vf = mod.getFunc(vi);
        if (matchesTraitVtab(vf.namePtr, vf.nameLen, traitPtr, traitLen)) {
          vtabCount += 1;
          if (vtabCount > 1) break;
        }
      }
      if (vtabCount > 1) continue;

      // Must have strictly one matching `T__vfn_<Impl>_<m>` in the entire module.
      let matchIdx = -1;
      let matchCount = 0;
      for (let vi = 0; vi < fnCount; vi += 1) {
        let vf = mod.getFunc(vi);
        if (matchesTraitVfn(vf.namePtr, vf.nameLen, traitPtr, traitLen, methodPtr, methodLen)) {
          matchIdx = vi;
          matchCount += 1;
          if (matchCount > 1) break;
        }
      }
      if (matchCount != 1 || matchIdx < 0) continue;

      let vfn = mod.getFunc(matchIdx);
      if (vfn.blkCount <= 0 || vfn.linkage == LINK_IMPORT) continue;
      if (vfn.paramCount != disp.paramCount - 1) continue;
      if (!mod.typeEquals(vfn.retTy, disp.retTy)) continue;

      // Verify parameter types match (vfn param p == disp param p+1).
      let sigOk = true;
      for (let p = 0; p < vfn.paramCount; p += 1) {
        let vp = vfn.paramValStart + p;
        let dp = disp.paramValStart + p + 1;
        if (vp < 0 || vp >= vfn.valCount || dp < 0 || dp >= disp.valCount) {
          sigOk = false;
          break;
        }
        if (!mod.typeEquals(vfn.valTy[vp], disp.valTy[dp])) {
          sigOk = false;
          break;
        }
      }
      if (!sigOk) continue;

      // Double-check no OTHER address-taken function matches this trait+method.
      let badAddr = false;
      for (let vi = 0; vi < fnCount; vi += 1) {
        if (vi == matchIdx || fnAddrTaken[vi] == 0u8) continue;
        let vf = mod.getFunc(vi);
        if (matchesTraitVfn(vf.namePtr, vf.nameLen, traitPtr, traitLen, methodPtr, methodLen)) {
          badAddr = true;
          break;
        }
      }
      if (badAddr) continue;

      dispTarget[disp.id] = matchIdx;
      anyTarget = true;
    }

    if (anyTarget) {
      for (let ci = 0; ci < fnCount; ci += 1) {
        let caller = mod.getFunc(ci);
        for (let bi = 0; bi < caller.blkCount; bi += 1) {
          let ii = caller.blkFirstInst[bi];
          while (ii >= 0) {
            if ((caller.instOp[ii] as i32) == MIR_OP_CALL) {
              let calleeId = caller.instExtra[ii];
              if (calleeId >= 0 && calleeId <= maxFnId) {
                let vfnIdx = dispTarget[calleeId];
                if (vfnIdx >= 0) {
                  let vfn = mod.getFunc(vfnIdx);
                  let ac = caller.instArgCount[ii] as i32;
                  if (ac == vfn.paramCount + 1 && (vfn.effectMask & ~caller.effectMask) == 0) {
                    let as0 = caller.instArgStart[ii];
                    let newArgStart = caller.argCount;
                    for (let a = 1; a < ac; a += 1) {
                      let av = caller.argPool[as0 + a];
                      caller.pushArg(av);
                    }
                    caller.instExtra[ii] = vfn.id;
                    caller.instArgStart[ii] = newArgStart;
                    caller.instArgCount[ii] = (ac - 1) as u16;
                    rewritten += 1;
                  }
                }
              }
            }
            ii = caller.instNext[ii];
          }
        }
      }
    }
  }
  scratchReset(scMark);
  return rewritten;
}

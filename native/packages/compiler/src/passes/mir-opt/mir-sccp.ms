// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR SCCP, Algebraic Simplification, Strength Reduction & Constant Branch Folding.
// Preserves exact integer bitwidths, OVF_TRAP safety, NaN/Inf float semantics,
// and SEC_SECRET / IF_CONST_TIME constant-time security invariants.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { bitsToF64, f64ToBits } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  CAST_FPEXT,
  CAST_FPTRUNC,
  CAST_SEXT,
  CAST_SITOFP,
  CAST_TRUNC,
  CAST_UITOFP,
  CAST_ZEXT,
  IF_CONST_TIME,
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
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_LNOT,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_GCREF,
  MIR_TY_INT,
  OVF_TRAP,
  TERM_BR,
  TERM_JMP,
  TY_MIR_BOOL,
  TY_MIR_I32,
  VF_LINEAR,
} from "../../ir/mir-types";
import { mirComputeAllBlockUseCounts, mirComputeSecretTaint, mirInitValMap, mirReplaceAllUses, mirUnlinkInst } from "./mir-opt-util";

function maskIntBits(v: i64, bits: i32, signed: bool): i64 {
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

function posPow2Log(v: i64, maxBits: i32): i32 {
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

function evalIcmp(cc: i32, a: i64, b: i64, bits: i32): i64 {
  let sa = maskIntBits(a, bits, true);
  let sb = maskIntBits(b, bits, true);
  let ua = maskIntBits(a, bits, false) as u64;
  let ub = maskIntBits(b, bits, false) as u64;
  let res = false;
  switch (cc) {
    case MIR_CC_EQ: res = ua == ub; break;
    case MIR_CC_NE: res = ua != ub; break;
    case MIR_CC_SLT: res = sa < sb; break;
    case MIR_CC_SLE: res = sa <= sb; break;
    case MIR_CC_SGT: res = sa > sb; break;
    case MIR_CC_SGE: res = sa >= sb; break;
    case MIR_CC_ULT: res = ua < ub; break;
    case MIR_CC_ULE: res = ua <= ub; break;
    case MIR_CC_UGT: res = ua > ub; break;
    case MIR_CC_UGE: res = ua >= ub; break;
    default: break;
  }
  return (1 if res else 0) as i64;
}

function isFiniteBits(bits: i64): bool {
  let expMask: u64 = 0x7ff0000000000000 as u64;
  return ((bits as u64) & expMask) != expMask;
}

function rewriteToConstInt(fn: MirFunc, ii: i32, ty: i32, val: i64): void {
  unsafe { fn.instOp[ii] = (MIR_OP_CONST_BOOL if ty == TY_MIR_BOOL else MIR_OP_CONST_INT) as u16;
  fn.instArgCount[ii] = 0 as u16;
  fn.instExtra[ii] = 0;
  fn.instImm64[ii] = val; }
}

function rewriteToConstFloat(fn: MirFunc, ii: i32, bits: i64): void {
  unsafe { fn.instOp[ii] = MIR_OP_CONST_FLOAT as u16;
  fn.instArgCount[ii] = 0 as u16;
  fn.instExtra[ii] = 0;
  fn.instImm64[ii] = bits; }
}

@alloc(ManualScratch)
export function mirRunSccp(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0 || fn.valCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  let scMark = scratchMark();
  let vc = fn.valCount;
  unsafe { let constKind = scratchAlloc(vc as usize) as u8*; // 0=unknown, 1=int/bool/null, 2=floatBits
  let constVal = scratchAlloc((vc as usize) * 8) as i64*;
  let sec = mirComputeSecretTaint(fn);
  let valMap = mirInitValMap(vc);

  let totalChanges = 0;
  let pass = 0;
  while (pass < 4) {
    pass += 1;
    let changed = 0;
    for (let v = 0; v < vc; v += 1) {
      constKind[v] = 0u8;
      constVal[v] = 0 as i64;
    }

    for (let ri = 0; ri < fn.rpoCount; ri += 1) {
      let bi = fn.rpo[ri];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let nxt = fn.instNext[ii];
        let op = fn.instOp[ii] as i32;
        let flags = fn.instFlags[ii] as i32;
        let ty = fn.instTy[ii];
        let dst = fn.instDstVal[ii];
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];

        if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_BOOL || (op == MIR_OP_CONST_NULL && (ty < 0 || ty >= mod.tyCount || mod.tyKind[ty] != MIR_TY_GCREF))) {
          if (dst >= 0 && dst < vc && sec[dst] == 0u8) {
            constKind[dst] = 1u8;
            constVal[dst] = fn.instImm64[ii];
          }
          ii = nxt;
          continue;
        }
        if (op == MIR_OP_CONST_FLOAT) {
          if (dst >= 0 && dst < vc && sec[dst] == 0u8) {
            constKind[dst] = 2u8;
            constVal[dst] = fn.instImm64[ii];
          }
          ii = nxt;
          continue;
        }

        if (dst < 0 || dst >= vc || (flags & IF_CONST_TIME) != 0 || sec[dst] != 0u8) {
          ii = nxt;
          continue;
        }

        // Copy propagation
        if (op == MIR_OP_COPY && ac == 1) {
          let a0 = fn.argPool[as0];
          if (a0 >= 0 && a0 < vc && mod.typeEquals(fn.valTy[a0], ty)) {
            valMap[dst] = a0;
            if (constKind[a0] != 0u8) {
              constKind[dst] = constKind[a0];
              constVal[dst] = constVal[a0];
            }
            mirUnlinkInst(fn, ii);
            changed += 1;
            ii = nxt;
            continue;
          }
        }

        // Select / Select.ct with known non-secret condition
        if ((op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) && ac == 3) {
          let c = fn.argPool[as0];
          let tv = fn.argPool[as0 + 1];
          let fv = fn.argPool[as0 + 2];
          if (c >= 0 && c < vc && sec[c] == 0u8 && constKind[c] == 1u8) {
            let pick = tv if constVal[c] != (0 as i64) else fv;
            if (pick >= 0 && pick < vc && mod.typeEquals(fn.valTy[pick], ty)) {
              valMap[dst] = pick;
              mirUnlinkInst(fn, ii);
              changed += 1;
              ii = nxt;
              continue;
            }
          }
        }

        // Integer unary folding
        if ((op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT) && ac == 1) {
          let a0 = fn.argPool[as0];
          if (a0 >= 0 && a0 < vc && constKind[a0] == 1u8) {
            let v = constVal[a0];
            let bits = mod.tyBits[ty] if ty >= 0 && ty < mod.tyCount else 32;
            let signed = mod.tyLenOrRank[ty] != 0;
            let out: i64 = 0 as i64;
            if (op == MIR_OP_NEG) out = maskIntBits(-v, bits, signed);
            else if (op == MIR_OP_BITNOT) out = maskIntBits(~v, bits, signed);
            else out = (1 if v == (0 as i64) else 0) as i64;
            rewriteToConstInt(fn, ii, ty, out);
            constKind[dst] = 1u8;
            constVal[dst] = out;
            changed += 1;
            ii = nxt;
            continue;
          }
        }

        // Float neg folding
        if (op == MIR_OP_FNEG && ac == 1) {
          let a0 = fn.argPool[as0];
          if (a0 >= 0 && a0 < vc && constKind[a0] == 2u8) {
            let flipped = constVal[a0] ^ ((0x8000000000000000 as u64) as i64);
            rewriteToConstFloat(fn, ii, flipped);
            constKind[dst] = 2u8;
            constVal[dst] = flipped;
            changed += 1;
            ii = nxt;
            continue;
          }
        }

        // Constant cast folding
        if (op == MIR_OP_CAST && ac == 1) {
          let a0 = fn.argPool[as0];
          let ck = fn.instExtra[ii];
          if (a0 >= 0 && a0 < vc && constKind[a0] == 1u8) {
            let sTy = fn.valTy[a0];
            let sBits = mod.tyBits[sTy];
            let dBits = mod.tyBits[ty];
            let dKind = mod.tyKind[ty];
            if (dKind == MIR_TY_INT && (ck == CAST_SEXT || ck == CAST_ZEXT || ck == CAST_TRUNC)) {
              let sv = maskIntBits(constVal[a0], sBits, ck == CAST_SEXT);
              let out = maskIntBits(sv, dBits, mod.tyLenOrRank[ty] != 0);
              rewriteToConstInt(fn, ii, ty, out);
              constKind[dst] = 1u8;
              constVal[dst] = out;
              changed += 1;
              ii = nxt;
              continue;
            }
            if (dKind == MIR_TY_INT && mod.tyKind[sTy] == MIR_TY_INT && ck == CAST_BITCAST && sBits == dBits) {
              let out = maskIntBits(constVal[a0], dBits, mod.tyLenOrRank[ty] != 0);
              rewriteToConstInt(fn, ii, ty, out);
              constKind[dst] = 1u8;
              constVal[dst] = out;
              changed += 1;
              ii = nxt;
              continue;
            }
            if ((dKind == MIR_TY_F64 || dKind == MIR_TY_F32) && (ck == CAST_SITOFP || ck == CAST_UITOFP)) {
              let fval: f64 = 0.0;
              if (ck == CAST_SITOFP) fval = maskIntBits(constVal[a0], sBits, true) as f64;
              else fval = (maskIntBits(constVal[a0], sBits, false) as u64) as f64;
              let fb = f64ToBits(fval);
              rewriteToConstFloat(fn, ii, fb);
              constKind[dst] = 2u8;
              constVal[dst] = fb;
              changed += 1;
              ii = nxt;
              continue;
            }
          } else if (a0 >= 0 && a0 < vc && constKind[a0] == 2u8 && (ck == CAST_FPEXT || ck == CAST_FPTRUNC)) {
            let fb = constVal[a0];
            if (ck == CAST_FPTRUNC) fb = f64ToBits((bitsToF64(fb) as f32) as f64);
            rewriteToConstFloat(fn, ii, fb);
            constKind[dst] = 2u8;
            constVal[dst] = fb;
            changed += 1;
            ii = nxt;
            continue;
          }
        }

        // Integer compare folding
        if (op == MIR_OP_ICMP && ac == 2) {
          let a0 = fn.argPool[as0];
          let a1 = fn.argPool[as0 + 1];
          if (a0 >= 0 && a0 < vc && a1 >= 0 && a1 < vc && constKind[a0] == 1u8 && constKind[a1] == 1u8) {
            let bits = mod.tyBits[fn.valTy[a0]];
            if (bits <= 0) bits = 32;
            let out = evalIcmp(fn.instExtra[ii], constVal[a0], constVal[a1], bits);
            rewriteToConstInt(fn, ii, TY_MIR_BOOL, out);
            constKind[dst] = 1u8;
            constVal[dst] = out;
            changed += 1;
            ii = nxt;
            continue;
          }
        }

        // Float compare folding (finite only)
        if (op == MIR_OP_FCMP && ac == 2) {
          let a0 = fn.argPool[as0];
          let a1 = fn.argPool[as0 + 1];
          if (a0 >= 0 && a0 < vc && a1 >= 0 && a1 < vc && constKind[a0] == 2u8 && constKind[a1] == 2u8) {
            if (isFiniteBits(constVal[a0]) && isFiniteBits(constVal[a1])) {
              let fa = bitsToF64(constVal[a0]);
              let fb = bitsToF64(constVal[a1]);
              let cc = fn.instExtra[ii];
              let res = false;
              switch (cc) {
                case MIR_CC_EQ: res = fa == fb; break;
                case MIR_CC_NE: res = fa != fb; break;
                case MIR_CC_SLT: case MIR_CC_ULT: res = fa < fb; break;
                case MIR_CC_SLE: case MIR_CC_ULE: res = fa <= fb; break;
                case MIR_CC_SGT: case MIR_CC_UGT: res = fa > fb; break;
                case MIR_CC_SGE: case MIR_CC_UGE: res = fa >= fb; break;
                default: break;
              }
              let out: i64 = (1 if res else 0) as i64;
              rewriteToConstInt(fn, ii, TY_MIR_BOOL, out);
              constKind[dst] = 1u8;
              constVal[dst] = out;
              changed += 1;
              ii = nxt;
              continue;
            }
          }
        }

        // Float binary folding (finite inputs & finite result)
        if ((op == MIR_OP_FADD || op == MIR_OP_FSUB || op == MIR_OP_FMUL || op == MIR_OP_FDIV) && ac == 2) {
          let a0 = fn.argPool[as0];
          let a1 = fn.argPool[as0 + 1];
          if (a0 >= 0 && a0 < vc && a1 >= 0 && a1 < vc && constKind[a0] == 2u8 && constKind[a1] == 2u8) {
            if (isFiniteBits(constVal[a0]) && isFiniteBits(constVal[a1])) {
              let fa = bitsToF64(constVal[a0]);
              let fb = bitsToF64(constVal[a1]);
              if (op != MIR_OP_FDIV || fb != 0.0) {
                let res: f64 = 0.0;
                if (op == MIR_OP_FADD) res = fa + fb;
                else if (op == MIR_OP_FSUB) res = fa - fb;
                else if (op == MIR_OP_FMUL) res = fa * fb;
                else res = fa / fb;
                if (mod.tyKind[ty] == MIR_TY_F32) res = (res as f32) as f64;
                let rb = f64ToBits(res);
                if (isFiniteBits(rb)) {
                  rewriteToConstFloat(fn, ii, rb);
                  constKind[dst] = 2u8;
                  constVal[dst] = rb;
                  changed += 1;
                  ii = nxt;
                  continue;
                }
              }
            }
          }
        }

        // Integer binary constant folding + algebraic identities + strength reduction
        if (op >= MIR_OP_ADD && op <= MIR_OP_LSHR && ac == 2) {
          let a0 = fn.argPool[as0];
          let a1 = fn.argPool[as0 + 1];
          let bits = mod.tyBits[ty];
          if (bits <= 0) bits = 32;
          let signed = mod.tyLenOrRank[ty] != 0;
          let isTrapOvf = instOvfMode(flags) == OVF_TRAP && (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL);
          let c0 = a0 >= 0 && a0 < vc && constKind[a0] == 1u8;
          let c1 = a1 >= 0 && a1 < vc && constKind[a1] == 1u8;
          let v0 = constVal[a0] if c0 else (0 as i64);
          let v1 = constVal[a1] if c1 else (0 as i64);

          if (c0 && c1 && !isTrapOvf) {
            let sv0 = maskIntBits(v0, bits, true);
            let sv1 = maskIntBits(v1, bits, true);
            let uv0 = maskIntBits(v0, bits, false) as u64;
            let uv1 = maskIntBits(v1, bits, false) as u64;
            let ok = true;
            let out: i64 = 0 as i64;
            switch (op) {
              case MIR_OP_ADD: out = sv0 + sv1; break;
              case MIR_OP_SUB: out = sv0 - sv1; break;
              case MIR_OP_MUL: out = sv0 * sv1; break;
              case MIR_OP_SDIV:
                if (sv1 == (0 as i64) || (bits == 64 && sv0 == ((0x8000000000000000 as u64) as i64) && sv1 == (-1 as i64)) || (bits == 32 && sv0 == (-2147483648 as i64) && sv1 == (-1 as i64))) ok = false;
                else out = sv0 / sv1;
                break;
              case MIR_OP_UDIV:
                if (uv1 == (0 as u64)) ok = false;
                else out = (uv0 / uv1) as i64;
                break;
              case MIR_OP_SREM:
                if (sv1 == (0 as i64) || (bits == 64 && sv0 == ((0x8000000000000000 as u64) as i64) && sv1 == (-1 as i64)) || (bits == 32 && sv0 == (-2147483648 as i64) && sv1 == (-1 as i64))) ok = false;
                else out = sv0 % sv1;
                break;
              case MIR_OP_UREM:
                if (uv1 == (0 as u64)) ok = false;
                else out = (uv0 % uv1) as i64;
                break;
              case MIR_OP_AND: out = v0 & v1; break;
              case MIR_OP_OR: out = v0 | v1; break;
              case MIR_OP_XOR: out = v0 ^ v1; break;
              case MIR_OP_SHL: out = v0 << (v1 & ((bits - 1) as i64)); break;
              case MIR_OP_ASHR: out = sv0 >> (v1 & ((bits - 1) as i64)); break;
              case MIR_OP_LSHR: out = (uv0 >> ((v1 & ((bits - 1) as i64)) as u64)) as i64; break;
              default: ok = false; break;
            }
            if (ok) {
              out = maskIntBits(out, bits, signed);
              rewriteToConstInt(fn, ii, ty, out);
              constKind[dst] = 1u8;
              constVal[dst] = out;
              changed += 1;
              ii = nxt;
              continue;
            }
          }

          // Algebraic identities (non-trap only for add/sub/mul)
          if (!isTrapOvf) {
            if (op == MIR_OP_ADD && c1 && v1 == (0 as i64)) { valMap[dst] = a0; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
            if (op == MIR_OP_ADD && c0 && v0 == (0 as i64)) { valMap[dst] = a1; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
            if (op == MIR_OP_SUB && c1 && v1 == (0 as i64)) { valMap[dst] = a0; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
            if (op == MIR_OP_SUB && a0 == a1) { rewriteToConstInt(fn, ii, ty, 0 as i64); constKind[dst] = 1u8; constVal[dst] = 0 as i64; changed += 1; ii = nxt; continue; }
            if (op == MIR_OP_MUL && c1 && v1 == (1 as i64)) { valMap[dst] = a0; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
            if (op == MIR_OP_MUL && c0 && v0 == (1 as i64)) { valMap[dst] = a1; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
            if (op == MIR_OP_MUL && ((c1 && v1 == (0 as i64)) || (c0 && v0 == (0 as i64)))) {
              rewriteToConstInt(fn, ii, ty, 0 as i64); constKind[dst] = 1u8; constVal[dst] = 0 as i64; changed += 1; ii = nxt; continue;
            }
          }
          if (op == MIR_OP_AND && ((c1 && v1 == (0 as i64)) || (c0 && v0 == (0 as i64)))) {
            rewriteToConstInt(fn, ii, ty, 0 as i64); constKind[dst] = 1u8; constVal[dst] = 0 as i64; changed += 1; ii = nxt; continue;
          }
          if (op == MIR_OP_OR && c1 && v1 == (0 as i64)) { valMap[dst] = a0; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
          if (op == MIR_OP_OR && c0 && v0 == (0 as i64)) { valMap[dst] = a1; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
          if (op == MIR_OP_XOR && c1 && v1 == (0 as i64)) { valMap[dst] = a0; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
          if (op == MIR_OP_XOR && c0 && v0 == (0 as i64)) { valMap[dst] = a1; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
          if (op == MIR_OP_XOR && a0 == a1) { rewriteToConstInt(fn, ii, ty, 0 as i64); constKind[dst] = 1u8; constVal[dst] = 0 as i64; changed += 1; ii = nxt; continue; }
          if ((op == MIR_OP_AND || op == MIR_OP_OR) && a0 == a1) { valMap[dst] = a0; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue; }
          if ((op == MIR_OP_SHL || op == MIR_OP_ASHR || op == MIR_OP_LSHR) && c1 && v1 == (0 as i64)) {
            valMap[dst] = a0; mirUnlinkInst(fn, ii); changed += 1; ii = nxt; continue;
          }
        }
        ii = nxt;
      }

      // Constant branch folding (non-secret condition only)
      if (fn.blkTermOp[bi] == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        if (cv >= 0 && cv < vc && sec[cv] == 0u8 && constKind[cv] == 1u8) {
          let takeThen = constVal[cv] != (0 as i64);
          fn.blkTermOp[bi] = TERM_JMP;
          fn.blkCondVal[bi] = -1;
          if (takeThen) {
            fn.blkSucc1[bi] = -1;
            fn.blkArg1Start[bi] = 0;
            fn.blkArg1Count[bi] = 0;
          } else {
            fn.blkSucc0[bi] = fn.blkSucc1[bi];
            fn.blkArg0Start[bi] = fn.blkArg1Start[bi];
            fn.blkArg0Count[bi] = fn.blkArg1Count[bi];
            fn.blkSucc1[bi] = -1;
            fn.blkArg1Start[bi] = 0;
            fn.blkArg1Count[bi] = 0;
          }
          fn.cfgDirty = 1;
          changed += 1;
        }
      }
    }

    // Apply any replacements BEFORE strength reduction creates fresh cVal >= vc (which would OOB valMap!).
    if (changed > 0) {
      mirReplaceAllUses(fn, valMap);
      if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
    }

    // Strength reduction pass:
    //   x * 2^k -> shl(x, k), udiv(x, 2^k) -> lshr(x, k), urem(x, 2^k) -> and(x, 2^k - 1)
    // First scan to check if any candidate exists, and pre-count multi-use constants so we
    // reuse single-use CONST_INTs in place and grow SoA arrays at most once with exact capacity.
    let origInstCnt = fn.instCount;
    let srCandidates = 0;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0 && ii < origInstCnt) {
        let op = fn.instOp[ii] as i32;
        let flags = fn.instFlags[ii] as i32;
        let ty = fn.instTy[ii];
        let dst = fn.instDstVal[ii];
        let ac = fn.instArgCount[ii] as i32;
        if (
          ac == 2 &&
          dst >= 0 &&
          dst < vc &&
          sec[dst] == 0u8 &&
          (flags & IF_CONST_TIME) == 0 &&
          mod.tyKind[ty] == MIR_TY_INT &&
          (op == MIR_OP_MUL || op == MIR_OP_UDIV || op == MIR_OP_UREM) &&
          !(op == MIR_OP_MUL && instOvfMode(flags) == OVF_TRAP)
        ) {
          let a1 = fn.argPool[fn.instArgStart[ii] + 1];
          if (a1 >= 0 && a1 < vc && constKind[a1] == 1u8 && sec[a1] == 0u8) {
            let bits = mod.tyBits[ty];
            if (bits <= 0) bits = 32;
            if (posPow2Log(maskIntBits(constVal[a1], bits, false), bits) > 0) {
              srCandidates += 1;
            }
          }
        }
        ii = fn.instNext[ii];
      }
    }

    if (srCandidates > 0) {
      let srScMark = scratchMark();
      let uses = mirComputeAllBlockUseCounts(fn);
      let needNewConst = 0;
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0 && ii < origInstCnt) {
          let op = fn.instOp[ii] as i32;
          let flags = fn.instFlags[ii] as i32;
          let ty = fn.instTy[ii];
          let dst = fn.instDstVal[ii];
          let ac = fn.instArgCount[ii] as i32;
          if (
            ac == 2 &&
            dst >= 0 &&
            dst < vc &&
            sec[dst] == 0u8 &&
            (flags & IF_CONST_TIME) == 0 &&
            mod.tyKind[ty] == MIR_TY_INT &&
            (op == MIR_OP_MUL || op == MIR_OP_UDIV || op == MIR_OP_UREM) &&
            !(op == MIR_OP_MUL && instOvfMode(flags) == OVF_TRAP)
          ) {
            let a1 = fn.argPool[fn.instArgStart[ii] + 1];
            if (a1 >= 0 && a1 < vc && constKind[a1] == 1u8 && sec[a1] == 0u8) {
              let bits = mod.tyBits[ty];
              if (bits <= 0) bits = 32;
              if (posPow2Log(maskIntBits(constVal[a1], bits, false), bits) > 0) {
                let defA1 = fn.valDefInst[a1];
                let canReuse =
                  uses[a1] == 1 &&
                  defA1 >= 0 &&
                  (fn.instOp[defA1] as i32) == MIR_OP_CONST_INT &&
                  fn.valTy[a1] == ty &&
                  (fn.getValFlags(a1) & VF_LINEAR) == 0;
                if (!canReuse) needNewConst += 1;
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }
      let freeInsts = scratchAlloc(((needNewConst + 1) as usize) * 4) as i32*;
      let freeInstCnt = 0;
      let freeVals = scratchAlloc(((needNewConst + 1) as usize) * 4) as i32*;
      let freeValCnt = 0;
      if (needNewConst > 0) {
        for (let u = 0; u < origInstCnt && freeInstCnt < needNewConst; u += 1) {
          if (fn.instBlockId[u] < 0) {
            freeInsts[freeInstCnt] = u;
            freeInstCnt += 1;
          }
        }
        if (fn.hasVerifyMeta == 0 && fn.hasUncertMeta == 0) {
          for (let v = 0; v < vc && freeValCnt < needNewConst; v += 1) {
            if (fn.valIsParam[v] == 0u8 && uses[v] == 0) {
              let di = fn.valDefInst[v];
              if (di < 0 || di >= origInstCnt || fn.instBlockId[di] < 0) {
                freeVals[freeValCnt] = v;
                freeValCnt += 1;
              }
            }
          }
        }
        let extraI = needNewConst - freeInstCnt;
        let extraV = needNewConst - freeValCnt;
        if (extraI > 0) fn.ensureInstCapExact(fn.instCount + extraI);
        if (extraV > 0) fn.ensureValCapExact(fn.valCount + extraV);
      }
      let freeInstPos = 0;
      let freeValPos = 0;

      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0 && ii < origInstCnt) {
          let op = fn.instOp[ii] as i32;
          let flags = fn.instFlags[ii] as i32;
          let ty = fn.instTy[ii];
          let dst = fn.instDstVal[ii];
          let ac = fn.instArgCount[ii] as i32;
          if (
            ac == 2 &&
            dst >= 0 &&
            dst < vc &&
            sec[dst] == 0u8 &&
            (flags & IF_CONST_TIME) == 0 &&
            mod.tyKind[ty] == MIR_TY_INT &&
            (op == MIR_OP_MUL || op == MIR_OP_UDIV || op == MIR_OP_UREM) &&
            !(op == MIR_OP_MUL && instOvfMode(flags) == OVF_TRAP)
          ) {
            let a1 = fn.argPool[fn.instArgStart[ii] + 1];
            if (a1 >= 0 && a1 < vc && constKind[a1] == 1u8 && sec[a1] == 0u8) {
              let bits = mod.tyBits[ty];
              if (bits <= 0) bits = 32;
              let k = posPow2Log(maskIntBits(constVal[a1], bits, false), bits);
              if (k > 0) {
                let newOp = MIR_OP_SHL if op == MIR_OP_MUL else (MIR_OP_LSHR if op == MIR_OP_UDIV else MIR_OP_AND);
                let newImm: i64 = (k as i64) if op != MIR_OP_UREM else (((1 as i64) << (k as i64)) - (1 as i64));
                let defA1 = fn.valDefInst[a1];
                if (
                  uses[a1] == 1 &&
                  defA1 >= 0 &&
                  (fn.instOp[defA1] as i32) == MIR_OP_CONST_INT &&
                  fn.valTy[a1] == ty &&
                  (fn.getValFlags(a1) & VF_LINEAR) == 0
                ) {
                  // Exclusive single-use constant: update immediate in-place without growing arrays.
                  fn.instImm64[defA1] = newImm;
                  constVal[a1] = newImm;
                  fn.instOp[ii] = newOp as u16;
                  changed += 1;
                } else {
                  // Shared constant: create fresh constant right before ii in bi (strictly dominates ii),
                  // recycling dead unlinked inst/val slots first to avoid SoA reallocations.
                  let cIdx = 0;
                  if (freeInstPos < freeInstCnt) {
                    cIdx = freeInsts[freeInstPos];
                    freeInstPos += 1;
                    let oldDeadDst = fn.instDstVal[cIdx];
                    if (oldDeadDst >= 0 && oldDeadDst < fn.valCount && fn.valDefInst[oldDeadDst] == cIdx) {
                      fn.valDefInst[oldDeadDst] = -1;
                    }
                  } else {
                    cIdx = fn.instCount;
                    fn.ensureInstCap(cIdx + 1);
                    fn.instCount = cIdx + 1;
                  }
                  let cVal = 0;
                  if (freeValPos < freeValCnt) {
                    cVal = freeVals[freeValPos];
                    freeValPos += 1;
                    valMap[cVal] = cVal;
                    sec[cVal] = 0u8;
                    constKind[cVal] = 1u8;
                    constVal[cVal] = newImm;
                  } else {
                    cVal = fn.valCount;
                    fn.ensureValCap(cVal + 1);
                    fn.valCount = cVal + 1;
                  }
                  fn.valTy[cVal] = ty;
                  fn.valDefInst[cVal] = cIdx;
                  fn.valDefBlock[cVal] = bi;
                  fn.valIsParam[cVal] = 0u8;
                  if (fn.hasValMeta != 0) {
                    fn.valAliasRegion[cVal] = 0;
                    fn.valAddrSpace[cVal] = 0u8;
                    fn.valUniformity[cVal] = 0u8;
                    fn.valSecLabel[cVal] = 0u8;
                    fn.valFlags[cVal] = 0;
                  }

                  fn.instOp[cIdx] = MIR_OP_CONST_INT as u16;
                  fn.instFlags[cIdx] = 0 as u16;
                  fn.instTy[cIdx] = ty;
                  fn.instDstVal[cIdx] = cVal;
                  fn.instArgStart[cIdx] = 0;
                  fn.instArgCount[cIdx] = 0 as u16;
                  fn.instExtra[cIdx] = 0;
                  fn.setInstLocId(cIdx, fn.getInstLocId(ii));
                  fn.instImm64[cIdx] = newImm;
                  fn.instBlockId[cIdx] = bi;
                  let prev = fn.instPrev[ii];
                  fn.instPrev[cIdx] = prev;
                  fn.instNext[cIdx] = ii;
                  if (prev >= 0) fn.instNext[prev] = cIdx;
                  else fn.blkFirstInst[bi] = cIdx;
                  fn.instPrev[ii] = cIdx;
                  fn.blkInstCount[bi] += 1;

                  fn.instOp[ii] = newOp as u16;
                  fn.argPool[fn.instArgStart[ii] + 1] = cVal;
                  changed += 1;
                }
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }
      scratchReset(srScMark);
    }

    if (changed == 0) break;
    totalChanges += changed;
    // Re-enter loop cleanly only if valCount did not outgrow valMap/const arrays
    if (fn.valCount > vc) break;
  }

  scratchReset(scMark);
  let _keep = TY_MIR_I32;
  if (_keep < 0) return 0;
  return totalChanges; }
}

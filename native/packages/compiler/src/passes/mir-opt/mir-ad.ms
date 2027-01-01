// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 — Round 1: Automatic Differentiation on Canonical SoA Structured SSA MIR.
// Zero generics; Stage-0 compatible; no Class* pointer arrays.
// Provides:
//   - Forward-mode JVP (`mirBuildJvpFunc`, `mirBuildJvpWithPrimalFunc`)
//   - Reverse-mode VJP (`mirBuildVjpFunc`) with stack-slotted adjoints
//   - Exact forward-over-reverse HVP (`mirBuildHvpFunc`)
//   - Sparse Jacobian distance-2 column coloring (`mirColorSparseJacobian`)
//   - Sparse Hessian distance-1 vertex coloring (`mirColorSparseHessian`)
//   - O(sqrt(T)) checkpointed scan schedule (`mirCheckpointedScanSchedule`)
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  AS_STACK,
  EFF_ALL,
  LINK_EXPORT,
  LINK_EXTERN_C,
  LINK_IMPORT,
  MIR_CC_SGE,
  MIR_CC_SLE,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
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
  MIR_OP_LOAD,
  MIR_OP_SELECT,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  REG_SEQ,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../../ir/mir-types";
import {
  BUILTIN_F64_ABS,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_SQRT,
} from "../../ir/types";

// ─── Shared Helpers ──────────────────────────────────────────────────────────

function adConstF64(bld: MirBuilder, v: f64): i32 {
  return bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(v), 0);
}

function adZeroF64(bld: MirBuilder): i32 {
  return adConstF64(bld, 0.0);
}

function adOneF64(bld: MirBuilder): i32 {
  return adConstF64(bld, 1.0);
}

function adTwoF64(bld: MirBuilder): i32 {
  return adConstF64(bld, 2.0);
}

function adAdd(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
}

function adSub(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
}

function adMul(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
}

function adDiv(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
}

function adNeg(bld: MirBuilder, a: i32): i32 {
  return bld.appendInst1(MIR_OP_FNEG, TY_MIR_F64, 0, 0, 0 as i64, 0, a);
}

function adSelF64(bld: MirBuilder, cond: i32, tVal: i32, fVal: i32): i32 {
  return bld.appendInst3(MIR_OP_SELECT, TY_MIR_F64, 0, 0, 0 as i64, 0, cond, tVal, fVal);
}

function adFcmp(bld: MirBuilder, cc: i32, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FCMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, a, b);
}

function adAllocF64Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_F64, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 8, 0 as i64, 0);
}

function adLoadSlot(bld: MirBuilder, slot: i32): i32 {
  return bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, slot);
}

function adStoreSlot(bld: MirBuilder, slot: i32, v: i32): void {
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot, v);
}

function adAccumSlot(bld: MirBuilder, slot: i32, delta: i32): void {
  if (slot < 0 || delta < 0) return;
  let cur = adLoadSlot(bld, slot);
  let nxt = adAdd(bld, cur, delta);
  adStoreSlot(bld, slot, nxt);
}

function adStorePtrOffsetF64(bld: MirBuilder, basePtr: i32, byteOff: i32, v: i32): void {
  if (byteOff == 0) {
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, basePtr, v);
  } else {
    let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, addr, v);
  }
}

function adMakeFnSig(mod: MirModule, paramTys: i32*, paramCount: i32, retTy: i32, cc: i32, eff: i32): i32 {
  let start = mod.tyExtraUsed;
  for (let i = 0; i < paramCount; i += 1) {
    unsafe { mod.pushTypeExtra(paramTys[i]); }
  }
  return mod.internFnType(retTy, start, paramCount, cc, eff);
}

function adCountF64Params(fn: MirFunc): i32 {
  let k = 0;
  for (let i = 0; i < fn.paramCount; i += 1) {
    unsafe { if (fn.valTy[fn.paramValStart + i] == TY_MIR_F64) k += 1; }
  }
  return k;
}

function adGetOrZeroTan(bld: MirBuilder, tanMap: i32*, valCount: i32, v: i32): i32 {
  unsafe { if (v >= 0 && v < valCount && tanMap[v] >= 0) return tanMap[v]; }
  return adZeroF64(bld);
}

function adGetOrCopyPrimal(primalMap: i32*, valCount: i32, v: i32): i32 {
  unsafe { if (v >= 0 && v < valCount && primalMap[v] >= 0) return primalMap[v]; }
  return v;
}

function adGetOrZeroPrimal(bld: MirBuilder, primalMap: i32*, valCount: i32, v: i32): i32 {
  unsafe { if (v >= 0 && v < valCount && primalMap[v] >= 0) return primalMap[v]; }
  return adZeroF64(bld);
}

function adEmitCloneInst(
  bld: MirBuilder,
  primalFn: MirFunc,
  ii: i32,
  primalMap: i32*,
  valCount: i32,
  argBuf: i32*
): i32 {
  unsafe { let op = primalFn.instOp[ii] as i32;
  let flags = primalFn.instFlags[ii] as i32;
  let ty = primalFn.instTy[ii];
  let ex = primalFn.instExtra[ii];
  let imm = primalFn.instImm64[ii];
  let locId = primalFn.getInstLocId(ii);
  let ac = primalFn.instArgCount[ii] as i32;
  let as0 = primalFn.instArgStart[ii];
  for (let ai = 0; ai < ac; ai += 1) {
    let av = primalFn.argPool[as0 + ai];
    argBuf[ai] = adGetOrCopyPrimal(primalMap, valCount, av);
  }
  return bld.appendInstN(op, ty, flags, ex, imm, locId, argBuf, ac); }
}

function adIntArrayInit(n: i32, initVal: i32): i32* {
  let sz = (n + 1) if n >= 0 else 1;
  unsafe { let arr = alloc((sz as usize) * 4) as i32*;
  for (let i = 0; i < sz; i += 1) arr[i] = initVal;
  return arr; }
}

function adIsF64Op(primalFn: MirFunc, ii: i32): bool {
  unsafe { return primalFn.instTy[ii] == TY_MIR_F64; }
}

// ─── 1. Forward-Mode JVP ─────────────────────────────────────────────────────

function buildJvpInternal(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32,
  writePrimalPair: bool
): MirFunc {
  if (primalFn.cfgDirty != 0) mirAnalyzeFunc(primalFn);
  let vc = primalFn.valCount;
  let pCount = primalFn.paramCount;
  let fCount = adCountF64Params(primalFn);
  let totalParams = pCount + fCount + (1 if writePrimalPair else 0);
  let retTy = TY_MIR_VOID if writePrimalPair else TY_MIR_F64;

  let paramTys = adIntArrayInit(totalParams, TY_MIR_F64);
  for (let i = 0; i < pCount; i += 1) {
    unsafe { paramTys[i] = primalFn.valTy[primalFn.paramValStart + i]; }
  }
  for (let i = 0; i < fCount; i += 1) {
    unsafe { paramTys[pCount + i] = TY_MIR_F64; }
  }
  if (writePrimalPair) {
    unsafe { paramTys[pCount + fCount] = TY_MIR_PTR_U8; }
  }
  let sigTy = adMakeFnSig(mod, paramTys, totalParams, retTy, primalFn.cc, EFF_ALL);
  let jvpFn = new MirFunc(-1, outNamePtr, outNameLen, sigTy, retTy, LINK_EXPORT, primalFn.cc, EFF_ALL);
  let bld = new MirBuilder(mod, jvpFn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);

  let primalMap = adIntArrayInit(vc, -1);
  let tanMap = adIntArrayInit(vc, -1);
  let blkMap = adIntArrayInit(primalFn.blkCount, -1);
  let blkFloatParamStart = adIntArrayInit(primalFn.blkCount, 0);
  let blkFloatParamCount = adIntArrayInit(primalFn.blkCount, 0);

  // Create blocks first so edge targets exist.
  for (let bi = 0; bi < primalFn.blkCount; bi += 1) {
    let nb = bld.addBlock(rootReg);
    unsafe { blkMap[bi] = nb; }
    unsafe { blkFloatParamStart[bi] = 0; }
    unsafe { blkFloatParamCount[bi] = 0; }
  }

  // Register function parameters contiguously at entry block 0 before block params.
  bld.positionAtBlock(0);
  let outPairPtr = -1;
  let fk = 0;
  for (let i = 0; i < pCount; i += 1) {
    let oldPv = primalFn.paramValStart + i;
    unsafe { let pTy = primalFn.valTy[oldPv];
    let newPv = bld.addFuncParam(pTy);
    primalMap[oldPv] = newPv; }
  }
  for (let i = 0; i < pCount; i += 1) {
    let oldPv = primalFn.paramValStart + i;
    unsafe { let pTy = primalFn.valTy[oldPv];
    if (pTy == TY_MIR_F64) {
      let dv = bld.addFuncParam(TY_MIR_F64);
      tanMap[oldPv] = dv;
      fk += 1;
    } }
  }
  if (writePrimalPair) {
    outPairPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  }
  if (fk < 0) {
    bld.positionAtBlock(0);
  }

  // Add paired block parameters after function params so paramValStart..+paramCount stays contiguous.
  for (let bi = 0; bi < primalFn.blkCount; bi += 1) {
    unsafe { let nb = blkMap[bi];
    let bpc = primalFn.blkParamCount[bi];
    let bps = primalFn.blkParamStart[bi];
    let fpc = 0;
    for (let pi = 0; pi < bpc; pi += 1) {
      let pv = primalFn.argPool[bps + pi];
      let pTy = primalFn.valTy[pv];
      let npv = bld.addBlockParam(nb, pTy);
      primalMap[pv] = npv;
      if (pTy == TY_MIR_F64) {
        let dpv = bld.addBlockParam(nb, TY_MIR_F64);
        tanMap[pv] = dpv;
        fpc += 1;
      }
    }
    blkFloatParamCount[bi] = fpc; }
  }

  let argBuf = adIntArrayInit(32, 0);

  // Lower blocks in RPO order so SSA definitions dominate uses.
  for (let ri = 0; ri < primalFn.rpoCount; ri += 1) {
    unsafe { let bi = primalFn.rpo[ri];
    let nb = blkMap[bi];
    bld.positionAtBlock(nb);

    let ii = primalFn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = primalFn.instOp[ii] as i32;
      let dst = primalFn.instDstVal[ii];
      let ac = primalFn.instArgCount[ii] as i32;
      let as0 = primalFn.instArgStart[ii];
      let ex = primalFn.instExtra[ii];
      if (ac > 32) {
        argBuf = adIntArrayInit(ac, 0);
      }

      if (op == MIR_OP_STACK_SLOT) {
        let pSlot = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) primalMap[dst] = pSlot;
        let sTy = primalFn.instTy[ii];
        if (sTy >= 0 && sTy < mod.tyCount && mod.tyElem[sTy] == TY_MIR_F64 && dst >= 0 && dst < vc) {
          let tSlot = adAllocF64Slot(mod, bld);
          tanMap[dst] = tSlot;
          adStoreSlot(bld, tSlot, adZeroF64(bld));
        }
      } else if (op == MIR_OP_STACK_STORE && ac >= 2) {
        let oldSlot = primalFn.argPool[as0];
        let oldVal = primalFn.argPool[as0 + 1];
        let pSlot = adGetOrCopyPrimal(primalMap, vc, oldSlot);
        let pVal = adGetOrCopyPrimal(primalMap, vc, oldVal);
        bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, pSlot, pVal);
        if (oldSlot >= 0 && oldSlot < vc && tanMap[oldSlot] >= 0 && oldVal >= 0 && oldVal < vc && primalFn.valTy[oldVal] == TY_MIR_F64) {
          let dVal = adGetOrZeroTan(bld, tanMap, vc, oldVal);
          adStoreSlot(bld, tanMap[oldSlot], dVal);
        }
      } else if (op == MIR_OP_STACK_LOAD && ac >= 1) {
        let oldSlot = primalFn.argPool[as0];
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) primalMap[dst] = pVal;
        if (adIsF64Op(primalFn, ii) && dst >= 0 && dst < vc) {
          if (oldSlot >= 0 && oldSlot < vc && tanMap[oldSlot] >= 0) {
            tanMap[dst] = adLoadSlot(bld, tanMap[oldSlot]);
          } else {
            tanMap[dst] = adZeroF64(bld);
          }
        }
      } else if (op == MIR_OP_CONST_FLOAT && adIsF64Op(primalFn, ii)) {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adZeroF64(bld);
        }
      } else if (op == MIR_OP_COPY && adIsF64Op(primalFn, ii) && ac >= 1) {
        let oldA = primalFn.argPool[as0];
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adGetOrZeroTan(bld, tanMap, vc, oldA);
        }
      } else if (op == MIR_OP_FNEG && adIsF64Op(primalFn, ii) && ac >= 1) {
        let oldA = primalFn.argPool[as0];
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adNeg(bld, da);
        }
      } else if (op == MIR_OP_FADD && adIsF64Op(primalFn, ii) && ac >= 2) {
        let oldA = primalFn.argPool[as0];
        let oldB = primalFn.argPool[as0 + 1];
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
        let db = adGetOrZeroTan(bld, tanMap, vc, oldB);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adAdd(bld, da, db);
        }
      } else if (op == MIR_OP_FSUB && adIsF64Op(primalFn, ii) && ac >= 2) {
        let oldA = primalFn.argPool[as0];
        let oldB = primalFn.argPool[as0 + 1];
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
        let db = adGetOrZeroTan(bld, tanMap, vc, oldB);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adSub(bld, da, db);
        }
      } else if (op == MIR_OP_FMUL && adIsF64Op(primalFn, ii) && ac >= 2) {
        let oldA = primalFn.argPool[as0];
        let oldB = primalFn.argPool[as0 + 1];
        let pa = adGetOrCopyPrimal(primalMap, vc, oldA);
        let pb = adGetOrCopyPrimal(primalMap, vc, oldB);
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
        let db = adGetOrZeroTan(bld, tanMap, vc, oldB);
        let t1 = adMul(bld, da, pb);
        let t2 = adMul(bld, pa, db);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adAdd(bld, t1, t2);
        }
      } else if (op == MIR_OP_FDIV && adIsF64Op(primalFn, ii) && ac >= 2) {
        let oldA = primalFn.argPool[as0];
        let oldB = primalFn.argPool[as0 + 1];
        let pa = adGetOrCopyPrimal(primalMap, vc, oldA);
        let pb = adGetOrCopyPrimal(primalMap, vc, oldB);
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
        let db = adGetOrZeroTan(bld, tanMap, vc, oldB);
        let num = adSub(bld, adMul(bld, da, pb), adMul(bld, pa, db));
        let den = adMul(bld, pb, pb);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adDiv(bld, num, den);
        }
      } else if (op == MIR_OP_FMA && adIsF64Op(primalFn, ii) && ac >= 3) {
        let oldA = primalFn.argPool[as0];
        let oldB = primalFn.argPool[as0 + 1];
        let oldC = primalFn.argPool[as0 + 2];
        let pa = adGetOrCopyPrimal(primalMap, vc, oldA);
        let pb = adGetOrCopyPrimal(primalMap, vc, oldB);
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
        let db = adGetOrZeroTan(bld, tanMap, vc, oldB);
        let dc = adGetOrZeroTan(bld, tanMap, vc, oldC);
        let dab = adAdd(bld, adMul(bld, da, pb), adMul(bld, pa, db));
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adAdd(bld, dab, dc);
        }
      } else if (op == MIR_OP_SELECT && adIsF64Op(primalFn, ii) && ac >= 3) {
        let oldC = primalFn.argPool[as0];
        let oldT = primalFn.argPool[as0 + 1];
        let oldF = primalFn.argPool[as0 + 2];
        let pc = adGetOrCopyPrimal(primalMap, vc, oldC);
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let dt = adGetOrZeroTan(bld, tanMap, vc, oldT);
        let df = adGetOrZeroTan(bld, tanMap, vc, oldF);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          tanMap[dst] = adSelF64(bld, pc, dt, df);
        }
      } else if (op == MIR_OP_BUILTIN && adIsF64Op(primalFn, ii)) {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          if (ex == BUILTIN_F64_SQRT && ac >= 1) {
            let da = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0]);
            let twoR = adMul(bld, adTwoF64(bld), pVal);
            tanMap[dst] = adDiv(bld, da, twoR);
          } else if (ex == BUILTIN_F64_ABS && ac >= 1) {
            let oldA = primalFn.argPool[as0];
            let pa = adGetOrCopyPrimal(primalMap, vc, oldA);
            let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
            let cond = adFcmp(bld, MIR_CC_SGE, pa, adZeroF64(bld));
            tanMap[dst] = adSelF64(bld, cond, da, adNeg(bld, da));
          } else if (ex == BUILTIN_F64_MIN && ac >= 2) {
            let oldA = primalFn.argPool[as0];
            let oldB = primalFn.argPool[as0 + 1];
            let pa = adGetOrCopyPrimal(primalMap, vc, oldA);
            let pb = adGetOrCopyPrimal(primalMap, vc, oldB);
            let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
            let db = adGetOrZeroTan(bld, tanMap, vc, oldB);
            let cond = adFcmp(bld, MIR_CC_SLE, pa, pb);
            tanMap[dst] = adSelF64(bld, cond, da, db);
          } else if (ex == BUILTIN_F64_MAX && ac >= 2) {
            let oldA = primalFn.argPool[as0];
            let oldB = primalFn.argPool[as0 + 1];
            let pa = adGetOrCopyPrimal(primalMap, vc, oldA);
            let pb = adGetOrCopyPrimal(primalMap, vc, oldB);
            let da = adGetOrZeroTan(bld, tanMap, vc, oldA);
            let db = adGetOrZeroTan(bld, tanMap, vc, oldB);
            let cond = adFcmp(bld, MIR_CC_SGE, pa, pb);
            tanMap[dst] = adSelF64(bld, cond, da, db);
          } else {
            tanMap[dst] = adZeroF64(bld);
          }
        }
      } else {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          if (adIsF64Op(primalFn, ii)) {
            tanMap[dst] = adZeroF64(bld);
          }
        }
      }
      ii = primalFn.instNext[ii];
    }

    // Terminator cloning with paired (primal, tangent) block arguments.
    let term = primalFn.blkTermOp[bi];
    if (term == TERM_JMP) {
      let s0 = primalFn.blkSucc0[bi];
      let ac0 = primalFn.blkArg0Count[bi];
      let as0 = primalFn.blkArg0Start[bi];
      let jStart = jvpFn.argCount;
      let ec = 0;
      for (let k = 0; k < ac0; k += 1) {
        let av = primalFn.argPool[as0 + k];
        jvpFn.pushArg(adGetOrCopyPrimal(primalMap, vc, av));
        ec += 1;
        if (av >= 0 && av < vc && primalFn.valTy[av] == TY_MIR_F64) {
          jvpFn.pushArg(adGetOrZeroTan(bld, tanMap, vc, av));
          ec += 1;
        }
      }
      bld.setTermJmp(nb, blkMap[s0], jStart, ec);
    } else if (term == TERM_BR) {
      let cond = adGetOrCopyPrimal(primalMap, vc, primalFn.blkCondVal[bi]);
      let s0 = primalFn.blkSucc0[bi];
      let s1 = primalFn.blkSucc1[bi];
      let ac0 = primalFn.blkArg0Count[bi];
      let as0 = primalFn.blkArg0Start[bi];
      let tStart = jvpFn.argCount;
      let ec0 = 0;
      for (let k = 0; k < ac0; k += 1) {
        let av = primalFn.argPool[as0 + k];
        jvpFn.pushArg(adGetOrCopyPrimal(primalMap, vc, av));
        ec0 += 1;
        if (av >= 0 && av < vc && primalFn.valTy[av] == TY_MIR_F64) {
          jvpFn.pushArg(adGetOrZeroTan(bld, tanMap, vc, av));
          ec0 += 1;
        }
      }
      let ac1 = primalFn.blkArg1Count[bi];
      let as1 = primalFn.blkArg1Start[bi];
      let fStart = jvpFn.argCount;
      let ec1 = 0;
      for (let k = 0; k < ac1; k += 1) {
        let av = primalFn.argPool[as1 + k];
        jvpFn.pushArg(adGetOrCopyPrimal(primalMap, vc, av));
        ec1 += 1;
        if (av >= 0 && av < vc && primalFn.valTy[av] == TY_MIR_F64) {
          jvpFn.pushArg(adGetOrZeroTan(bld, tanMap, vc, av));
          ec1 += 1;
        }
      }
      bld.setTermBr(nb, cond, blkMap[s0], tStart, ec0, blkMap[s1], fStart, ec1);
    } else if (term == TERM_SWITCH) {
      let cond = adGetOrCopyPrimal(primalMap, vc, primalFn.blkCondVal[bi]);
      let defBlk = blkMap[primalFn.blkSucc0[bi]];
      let sc = primalFn.blkSwitchCount[bi];
      let ss = primalFn.blkSwitchStart[bi];
      let newSwStart = jvpFn.switchCount;
      for (let ci = 0; ci < sc; ci += 1) {
        jvpFn.pushSwitchCase(primalFn.switchVals[ss + ci], blkMap[primalFn.switchTargets[ss + ci]]);
      }
      bld.setTermSwitch(nb, cond, defBlk, newSwStart, sc);
    } else if (term == TERM_RET) {
      let rv = primalFn.blkRetVal[bi];
      let pRet = adGetOrZeroPrimal(bld, primalMap, vc, rv);
      let dRet = adGetOrZeroTan(bld, tanMap, vc, rv);
      if (writePrimalPair) {
        adStorePtrOffsetF64(bld, outPairPtr, 0, pRet);
        adStorePtrOffsetF64(bld, outPairPtr, 8, dRet);
        bld.setTermRet(nb, -1);
      } else {
        bld.setTermRet(nb, dRet);
      }
    } else {
      bld.setTermUnreachable(nb);
    } }
  }

  // Ensure unreachable blocks have terminators if any existed.
  for (let bi = 0; bi < jvpFn.blkCount; bi += 1) {
    if (!bld.blockIsTerminated(bi)) {
      bld.setTermUnreachable(bi);
    }
  }

  mirAnalyzeFunc(jvpFn);
  computeFuncCanonicalHash(mod, jvpFn);
  mod.addFunc(jvpFn);
  return jvpFn;
}

export function mirBuildJvpFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  return buildJvpInternal(mod, primalFn, outNamePtr, outNameLen, false);
}

export function mirBuildJvpWithPrimalFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  return buildJvpInternal(mod, primalFn, outNamePtr, outNameLen, true);
}

// ─── 2. Reverse-Mode VJP ─────────────────────────────────────────────────────
// Signature: (x_0..x_{P-1}, seed_dy: f64, gradOutPtr: ptr<u8>) -> f64
// Supports single-block and acyclic multi-block CFGs via stack-slotted adjoints
// and per-block visited flags.
export function mirBuildVjpFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  if (primalFn.cfgDirty != 0) mirAnalyzeFunc(primalFn);
  let vc = primalFn.valCount;
  let pCount = primalFn.paramCount;
  let totalParams = pCount + 2; // + seed_dy, gradOutPtr

  let paramTys = adIntArrayInit(totalParams, TY_MIR_F64);
  for (let i = 0; i < pCount; i += 1) {
    unsafe { paramTys[i] = primalFn.valTy[primalFn.paramValStart + i]; }
  }
  unsafe { paramTys[pCount] = TY_MIR_F64; }
  unsafe { paramTys[pCount + 1] = TY_MIR_PTR_U8; }

  let sigTy = adMakeFnSig(mod, paramTys, totalParams, TY_MIR_F64, primalFn.cc, EFF_ALL);
  let vjpFn = new MirFunc(-1, outNamePtr, outNameLen, sigTy, TY_MIR_F64, LINK_EXPORT, primalFn.cc, EFF_ALL);
  let bld = new MirBuilder(mod, vjpFn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  let primalMap = adIntArrayInit(vc, -1);
  let adjSlot = adIntArrayInit(vc, -1);
  let visitedSlots = adIntArrayInit(primalFn.blkCount, -1);
  let blkFwdMap = adIntArrayInit(primalFn.blkCount, -1);

  for (let i = 0; i < pCount; i += 1) {
    let oldPv = primalFn.paramValStart + i;
    unsafe { let pTy = primalFn.valTy[oldPv];
    let newPv = bld.addFuncParam(pTy);
    primalMap[oldPv] = newPv; }
  }
  let seedDy = bld.addFuncParam(TY_MIR_F64);
  let gradOutPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let retSlot = adAllocF64Slot(mod, bld);

  // Pre-allocate adjoint slots for all f64 values in entry block (zero-initialized).
  let zero0 = adZeroF64(bld);
  for (let v = 0; v < vc; v += 1) {
    unsafe { if (primalFn.valTy[v] == TY_MIR_F64) {
      let sl = adAllocF64Slot(mod, bld);
      adjSlot[v] = sl;
      adStoreSlot(bld, sl, zero0);
    } }
  }
  adStoreSlot(bld, retSlot, zero0);

  let multiBlock = primalFn.blkCount > 1;
  let intPtrTy = mod.internPtrType(TY_MIR_BOOL, AS_STACK);
  let zeroI = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_BOOL, 0, 0, 0 as i64, 0);
  let oneI = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_BOOL, 0, 0, 1 as i64, 0);
  if (multiBlock) {
    for (let bi = 0; bi < primalFn.blkCount; bi += 1) {
      let vs = bld.appendInst0(MIR_OP_STACK_SLOT, intPtrTy, 0, 4, 0 as i64, 0);
      unsafe { visitedSlots[bi] = vs; }
      bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, vs, zeroI);
    }
  }

  // Forward pass blocks (single block stays inside entryBlk).
  if (multiBlock) {
    for (let bi = 0; bi < primalFn.blkCount; bi += 1) {
      let fb = bld.addBlock(rootReg);
      unsafe { blkFwdMap[bi] = fb; }
      unsafe { let bpc = primalFn.blkParamCount[bi];
      let bps = primalFn.blkParamStart[bi];
      for (let pi = 0; pi < bpc; pi += 1) {
        let pv = primalFn.argPool[bps + pi];
        primalMap[pv] = bld.addBlockParam(fb, primalFn.valTy[pv]);
      } }
    }
    bld.positionAtBlock(entryBlk);
    unsafe { bld.setTermJmp(entryBlk, blkFwdMap[0], 0, 0); }
  } else {
    unsafe { blkFwdMap[0] = entryBlk; }
  }

  // Create reverse sweep exit block.
  let revStartBlk = bld.addBlock(rootReg);
  let argBuf = adIntArrayInit(32, 0);

  // Record instruction lists per block in execution order for reverse sweep.
  let blockInsts: i32* = adIntArrayInit(primalFn.instCount + 1, -1);
  let blockInstStart = adIntArrayInit(primalFn.blkCount, 0);
  let blockInstCount = adIntArrayInit(primalFn.blkCount, 0);
  let totalRec = 0;

  for (let ri = 0; ri < primalFn.rpoCount; ri += 1) {
    unsafe { let bi = primalFn.rpo[ri];
    let fb = blkFwdMap[bi];
    bld.positionAtBlock(fb);
    if (multiBlock) {
      bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, visitedSlots[bi], oneI);
    }
    blockInstStart[bi] = totalRec;
    let cnt = 0;
    let ii = primalFn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = primalFn.instArgCount[ii] as i32;
      if (ac > 32) argBuf = adIntArrayInit(ac, 0);
      let dst = primalFn.instDstVal[ii];
      let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
      if (dst >= 0 && dst < vc) primalMap[dst] = pVal;
      blockInsts[totalRec + cnt] = ii;
      cnt += 1;
      ii = primalFn.instNext[ii];
    }
    blockInstCount[bi] = cnt;
    totalRec += cnt;

    let term = primalFn.blkTermOp[bi];
    if (term == TERM_JMP) {
      let s0 = primalFn.blkSucc0[bi];
      let ac0 = primalFn.blkArg0Count[bi];
      let as0 = primalFn.blkArg0Start[bi];
      let jStart = vjpFn.argCount;
      for (let k = 0; k < ac0; k += 1) vjpFn.pushArg(adGetOrCopyPrimal(primalMap, vc, primalFn.argPool[as0 + k]));
      bld.setTermJmp(fb, blkFwdMap[s0], jStart, ac0);
    } else if (term == TERM_BR) {
      let cond = adGetOrCopyPrimal(primalMap, vc, primalFn.blkCondVal[bi]);
      let s0 = primalFn.blkSucc0[bi];
      let s1 = primalFn.blkSucc1[bi];
      let ac0 = primalFn.blkArg0Count[bi];
      let as0 = primalFn.blkArg0Start[bi];
      let tStart = vjpFn.argCount;
      for (let k = 0; k < ac0; k += 1) vjpFn.pushArg(adGetOrCopyPrimal(primalMap, vc, primalFn.argPool[as0 + k]));
      let ac1 = primalFn.blkArg1Count[bi];
      let as1 = primalFn.blkArg1Start[bi];
      let fStart = vjpFn.argCount;
      for (let k = 0; k < ac1; k += 1) vjpFn.pushArg(adGetOrCopyPrimal(primalMap, vc, primalFn.argPool[as1 + k]));
      bld.setTermBr(fb, cond, blkFwdMap[s0], tStart, ac0, blkFwdMap[s1], fStart, ac1);
    } else if (term == TERM_RET) {
      let rv = primalFn.blkRetVal[bi];
      if (rv >= 0 && rv < vc) {
        let pRet = adGetOrZeroPrimal(bld, primalMap, vc, rv);
        adStoreSlot(bld, retSlot, pRet);
        if (adjSlot[rv] >= 0) adAccumSlot(bld, adjSlot[rv], seedDy);
      }
      bld.setTermJmp(fb, revStartBlk, 0, 0);
    } else {
      bld.setTermJmp(fb, revStartBlk, 0, 0);
    } }
  }

  // Reverse sweep in reverse RPO order.
  let curRevBlk = revStartBlk;
  bld.positionAtBlock(curRevBlk);

  let rIdx = primalFn.rpoCount - 1;
  while (rIdx >= 0) {
    unsafe { let bi = primalFn.rpo[rIdx];
    let bodyBlk = curRevBlk;
    let nextRevBlk = curRevBlk;
    if (multiBlock) {
      let flag = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_BOOL, 0, 0, 0 as i64, 0, visitedSlots[bi]);
      bodyBlk = bld.addBlock(rootReg);
      nextRevBlk = bld.addBlock(rootReg);
      bld.positionAtBlock(curRevBlk);
      bld.setTermBr(curRevBlk, flag, bodyBlk, 0, 0, nextRevBlk, 0, 0);
      bld.positionAtBlock(bodyBlk);
    }

    // Reverse block parameters not needed for single-block; for DAG edge propagation:
    let cnt = blockInstCount[bi];
    let start = blockInstStart[bi];
    let k = cnt - 1;
    while (k >= 0) {
      let ii = blockInsts[start + k];
      let op = primalFn.instOp[ii] as i32;
      let dst = primalFn.instDstVal[ii];
      let ac = primalFn.instArgCount[ii] as i32;
      let as0 = primalFn.instArgStart[ii];
      let ex = primalFn.instExtra[ii];

      if (dst >= 0 && dst < vc && adjSlot[dst] >= 0 && adIsF64Op(primalFn, ii)) {
        let barD = adLoadSlot(bld, adjSlot[dst]);
        if (op == MIR_OP_COPY && ac >= 1) {
          let a = primalFn.argPool[as0];
          if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], barD);
        } else if (op == MIR_OP_FNEG && ac >= 1) {
          let a = primalFn.argPool[as0];
          if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adNeg(bld, barD));
        } else if (op == MIR_OP_FADD && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], barD);
          if (b >= 0 && b < vc) adAccumSlot(bld, adjSlot[b], barD);
        } else if (op == MIR_OP_FSUB && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], barD);
          if (b >= 0 && b < vc) adAccumSlot(bld, adjSlot[b], adNeg(bld, barD));
        } else if (op == MIR_OP_FMUL && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
          let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
          if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adMul(bld, barD, pb));
          if (b >= 0 && b < vc) adAccumSlot(bld, adjSlot[b], adMul(bld, barD, pa));
        } else if (op == MIR_OP_FDIV && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
          let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
          if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adDiv(bld, barD, pb));
          if (b >= 0 && b < vc) {
            let num = adNeg(bld, adMul(bld, barD, pa));
            let den = adMul(bld, pb, pb);
            adAccumSlot(bld, adjSlot[b], adDiv(bld, num, den));
          }
        } else if (op == MIR_OP_FMA && ac >= 3) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          let c = primalFn.argPool[as0 + 2];
          let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
          let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
          if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adMul(bld, barD, pb));
          if (b >= 0 && b < vc) adAccumSlot(bld, adjSlot[b], adMul(bld, barD, pa));
          if (c >= 0 && c < vc) adAccumSlot(bld, adjSlot[c], barD);
        } else if (op == MIR_OP_SELECT && ac >= 3) {
          let cond = adGetOrCopyPrimal(primalMap, vc, primalFn.argPool[as0]);
          let a = primalFn.argPool[as0 + 1];
          let b = primalFn.argPool[as0 + 2];
          let z = adZeroF64(bld);
          if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adSelF64(bld, cond, barD, z));
          if (b >= 0 && b < vc) adAccumSlot(bld, adjSlot[b], adSelF64(bld, cond, z, barD));
        } else if (op == MIR_OP_BUILTIN) {
          if (ex == BUILTIN_F64_SQRT && ac >= 1) {
            let a = primalFn.argPool[as0];
            let pr = adGetOrZeroPrimal(bld, primalMap, vc, dst);
            if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adDiv(bld, barD, adMul(bld, adTwoF64(bld), pr)));
          } else if (ex == BUILTIN_F64_ABS && ac >= 1) {
            let a = primalFn.argPool[as0];
            let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
            let cond = adFcmp(bld, MIR_CC_SGE, pa, adZeroF64(bld));
            if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adSelF64(bld, cond, barD, adNeg(bld, barD)));
          } else if (ex == BUILTIN_F64_MIN && ac >= 2) {
            let a = primalFn.argPool[as0];
            let b = primalFn.argPool[as0 + 1];
            let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
            let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
            let cond = adFcmp(bld, MIR_CC_SLE, pa, pb);
            let z = adZeroF64(bld);
            if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adSelF64(bld, cond, barD, z));
            if (b >= 0 && b < vc) adAccumSlot(bld, adjSlot[b], adSelF64(bld, cond, z, barD));
          } else if (ex == BUILTIN_F64_MAX && ac >= 2) {
            let a = primalFn.argPool[as0];
            let b = primalFn.argPool[as0 + 1];
            let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
            let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
            let cond = adFcmp(bld, MIR_CC_SGE, pa, pb);
            let z = adZeroF64(bld);
            if (a >= 0 && a < vc) adAccumSlot(bld, adjSlot[a], adSelF64(bld, cond, barD, z));
            if (b >= 0 && b < vc) adAccumSlot(bld, adjSlot[b], adSelF64(bld, cond, z, barD));
          }
        }
      }
      k -= 1;
    }

    if (multiBlock) {
      bld.setTermJmp(bodyBlk, nextRevBlk, 0, 0);
      curRevBlk = nextRevBlk;
      bld.positionAtBlock(curRevBlk);
    } }
    rIdx -= 1;
  }

  // Write accumulated gradients for all f64 parameters.
  let outK = 0;
  for (let i = 0; i < pCount; i += 1) {
    let oldPv = primalFn.paramValStart + i;
    unsafe { if (primalFn.valTy[oldPv] == TY_MIR_F64) {
      let gVal = adLoadSlot(bld, adjSlot[oldPv]);
      adStorePtrOffsetF64(bld, gradOutPtr, outK * 8, gVal);
      outK += 1;
    } }
  }
  let primalRes = adLoadSlot(bld, retSlot);
  bld.setTermRet(curRevBlk, primalRes);

  mirAnalyzeFunc(vjpFn);
  computeFuncCanonicalHash(mod, vjpFn);
  mod.addFunc(vjpFn);
  return vjpFn;
}

// ─── 3. Exact Forward-over-Reverse HVP ───────────────────────────────────────
// Signature: (x_0..x_{P-1}, v_0..v_{K-1}, hvpOutPtr: ptr<u8>) -> void
// Computes H(x) * v exactly in a single verified MirFunc by applying forward
// tangent propagation directly over the reverse-mode adjoint graph.
function adAccumDualSlot(
  bld: MirBuilder,
  adjSlot: i32*,
  dAdjSlot: i32*,
  idx: i32,
  val: i32,
  dVal: i32
): void {
  unsafe { if (idx < 0 || adjSlot[idx] < 0) return; }
  unsafe { adAccumSlot(bld, adjSlot[idx], val); }
  unsafe { adAccumSlot(bld, dAdjSlot[idx], dVal); }
}

export function mirBuildHvpFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  if (primalFn.cfgDirty != 0) mirAnalyzeFunc(primalFn);
  let vc = primalFn.valCount;
  let pCount = primalFn.paramCount;
  let fCount = adCountF64Params(primalFn);
  let totalParams = pCount + fCount + 1;

  let paramTys = adIntArrayInit(totalParams, TY_MIR_F64);
  for (let i = 0; i < pCount; i += 1) {
    unsafe { paramTys[i] = primalFn.valTy[primalFn.paramValStart + i]; }
  }
  for (let i = 0; i < fCount; i += 1) {
    unsafe { paramTys[pCount + i] = TY_MIR_F64; }
  }
  unsafe { paramTys[pCount + fCount] = TY_MIR_PTR_U8; }

  let sigTy = adMakeFnSig(mod, paramTys, totalParams, TY_MIR_VOID, primalFn.cc, EFF_ALL);
  let hvpFn = new MirFunc(-1, outNamePtr, outNameLen, sigTy, TY_MIR_VOID, LINK_EXPORT, primalFn.cc, EFF_ALL);
  let bld = new MirBuilder(mod, hvpFn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  let primalMap = adIntArrayInit(vc, -1);
  let tanMap = adIntArrayInit(vc, -1);
  let adjSlot = adIntArrayInit(vc, -1);
  let dAdjSlot = adIntArrayInit(vc, -1);

  for (let i = 0; i < pCount; i += 1) {
    let oldPv = primalFn.paramValStart + i;
    unsafe { primalMap[oldPv] = bld.addFuncParam(primalFn.valTy[oldPv]); }
  }
  for (let i = 0; i < pCount; i += 1) {
    let oldPv = primalFn.paramValStart + i;
    unsafe { if (primalFn.valTy[oldPv] == TY_MIR_F64) {
      tanMap[oldPv] = bld.addFuncParam(TY_MIR_F64);
    } }
  }
  let hvpOutPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let zero0 = adZeroF64(bld);
  for (let v = 0; v < vc; v += 1) {
    unsafe { if (primalFn.valTy[v] == TY_MIR_F64) {
      let s1 = adAllocF64Slot(mod, bld);
      let s2 = adAllocF64Slot(mod, bld);
      adjSlot[v] = s1;
      dAdjSlot[v] = s2;
      adStoreSlot(bld, s1, zero0);
      adStoreSlot(bld, s2, zero0);
    } }
  }

  let argBuf = adIntArrayInit(32, 0);
  let instList = adIntArrayInit(primalFn.instCount + 1, -1);
  let instCnt = 0;
  let retVal = -1;

  // Forward pass: compute primal (p) and directional tangent (dp).
  for (let ri = 0; ri < primalFn.rpoCount; ri += 1) {
    unsafe { let bi = primalFn.rpo[ri];
    let ii = primalFn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = primalFn.instOp[ii] as i32;
      let dst = primalFn.instDstVal[ii];
      let ac = primalFn.instArgCount[ii] as i32;
      let as0 = primalFn.instArgStart[ii];
      let ex = primalFn.instExtra[ii];
      if (ac > 32) argBuf = adIntArrayInit(ac, 0);
      instList[instCnt] = ii;
      instCnt += 1;

      if (op == MIR_OP_CONST_FLOAT && adIsF64Op(primalFn, ii)) {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adZeroF64(bld); }
      } else if (op == MIR_OP_COPY && adIsF64Op(primalFn, ii) && ac >= 1) {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0]); }
      } else if (op == MIR_OP_FNEG && adIsF64Op(primalFn, ii) && ac >= 1) {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adNeg(bld, adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0])); }
      } else if (op == MIR_OP_FADD && adIsF64Op(primalFn, ii) && ac >= 2) {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0]);
        let db = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0 + 1]);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adAdd(bld, da, db); }
      } else if (op == MIR_OP_FSUB && adIsF64Op(primalFn, ii) && ac >= 2) {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0]);
        let db = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0 + 1]);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adSub(bld, da, db); }
      } else if (op == MIR_OP_FMUL && adIsF64Op(primalFn, ii) && ac >= 2) {
        let oa = primalFn.argPool[as0];
        let ob = primalFn.argPool[as0 + 1];
        let pa = adGetOrZeroPrimal(bld, primalMap, vc, oa);
        let pb = adGetOrZeroPrimal(bld, primalMap, vc, ob);
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oa);
        let db = adGetOrZeroTan(bld, tanMap, vc, ob);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adAdd(bld, adMul(bld, da, pb), adMul(bld, pa, db)); }
      } else if (op == MIR_OP_FDIV && adIsF64Op(primalFn, ii) && ac >= 2) {
        let oa = primalFn.argPool[as0];
        let ob = primalFn.argPool[as0 + 1];
        let pa = adGetOrZeroPrimal(bld, primalMap, vc, oa);
        let pb = adGetOrZeroPrimal(bld, primalMap, vc, ob);
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oa);
        let db = adGetOrZeroTan(bld, tanMap, vc, ob);
        let num = adSub(bld, adMul(bld, da, pb), adMul(bld, pa, db));
        let den = adMul(bld, pb, pb);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adDiv(bld, num, den); }
      } else if (op == MIR_OP_FMA && adIsF64Op(primalFn, ii) && ac >= 3) {
        let oa = primalFn.argPool[as0];
        let ob = primalFn.argPool[as0 + 1];
        let oc = primalFn.argPool[as0 + 2];
        let pa = adGetOrZeroPrimal(bld, primalMap, vc, oa);
        let pb = adGetOrZeroPrimal(bld, primalMap, vc, ob);
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let da = adGetOrZeroTan(bld, tanMap, vc, oa);
        let db = adGetOrZeroTan(bld, tanMap, vc, ob);
        let dc = adGetOrZeroTan(bld, tanMap, vc, oc);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adAdd(bld, adAdd(bld, adMul(bld, da, pb), adMul(bld, pa, db)), dc); }
      } else if (op == MIR_OP_SELECT && adIsF64Op(primalFn, ii) && ac >= 3) {
        let pc = adGetOrCopyPrimal(primalMap, vc, primalFn.argPool[as0]);
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        let dt = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0 + 1]);
        let df = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0 + 2]);
        if (dst >= 0 && dst < vc) { primalMap[dst] = pVal; tanMap[dst] = adSelF64(bld, pc, dt, df); }
      } else if (op == MIR_OP_BUILTIN && adIsF64Op(primalFn, ii)) {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          if (ex == BUILTIN_F64_SQRT && ac >= 1) {
            let da = adGetOrZeroTan(bld, tanMap, vc, primalFn.argPool[as0]);
            tanMap[dst] = adDiv(bld, da, adMul(bld, adTwoF64(bld), pVal));
          } else if (ex == BUILTIN_F64_ABS && ac >= 1) {
            let oa = primalFn.argPool[as0];
            let pa = adGetOrZeroPrimal(bld, primalMap, vc, oa);
            let da = adGetOrZeroTan(bld, tanMap, vc, oa);
            tanMap[dst] = adSelF64(bld, adFcmp(bld, MIR_CC_SGE, pa, zero0), da, adNeg(bld, da));
          } else if (ex == BUILTIN_F64_MIN && ac >= 2) {
            let oa = primalFn.argPool[as0];
            let ob = primalFn.argPool[as0 + 1];
            let pa = adGetOrZeroPrimal(bld, primalMap, vc, oa);
            let pb = adGetOrZeroPrimal(bld, primalMap, vc, ob);
            let da = adGetOrZeroTan(bld, tanMap, vc, oa);
            let db = adGetOrZeroTan(bld, tanMap, vc, ob);
            tanMap[dst] = adSelF64(bld, adFcmp(bld, MIR_CC_SLE, pa, pb), da, db);
          } else if (ex == BUILTIN_F64_MAX && ac >= 2) {
            let oa = primalFn.argPool[as0];
            let ob = primalFn.argPool[as0 + 1];
            let pa = adGetOrZeroPrimal(bld, primalMap, vc, oa);
            let pb = adGetOrZeroPrimal(bld, primalMap, vc, ob);
            let da = adGetOrZeroTan(bld, tanMap, vc, oa);
            let db = adGetOrZeroTan(bld, tanMap, vc, ob);
            tanMap[dst] = adSelF64(bld, adFcmp(bld, MIR_CC_SGE, pa, pb), da, db);
          } else {
            tanMap[dst] = zero0;
          }
        }
      } else {
        let pVal = adEmitCloneInst(bld, primalFn, ii, primalMap, vc, argBuf);
        if (dst >= 0 && dst < vc) {
          primalMap[dst] = pVal;
          if (adIsF64Op(primalFn, ii)) tanMap[dst] = zero0;
        }
      }
      ii = primalFn.instNext[ii];
    }
    if (primalFn.blkTermOp[bi] == TERM_RET) {
      retVal = primalFn.blkRetVal[bi];
    } }
  }

  // Seed adjoint at output: bar_y = 1.0, dbar_y = 0.0.
  unsafe { if (retVal >= 0 && retVal < vc && adjSlot[retVal] >= 0) {
    adStoreSlot(bld, adjSlot[retVal], adOneF64(bld));
  } }

  // Reverse-tangent sweep (bar, dbar).
  let k = instCnt - 1;
  while (k >= 0) {
    unsafe { let ii = instList[k];
    let op = primalFn.instOp[ii] as i32;
    let dst = primalFn.instDstVal[ii];
    let ac = primalFn.instArgCount[ii] as i32;
    let as0 = primalFn.instArgStart[ii];
    let ex = primalFn.instExtra[ii];

    if (dst >= 0 && dst < vc && adjSlot[dst] >= 0 && adIsF64Op(primalFn, ii)) {
      let bar = adLoadSlot(bld, adjSlot[dst]);
      let dbar = adLoadSlot(bld, dAdjSlot[dst]);

      if (op == MIR_OP_COPY && ac >= 1) {
        adAccumDualSlot(bld, adjSlot, dAdjSlot, primalFn.argPool[as0], bar, dbar);
      } else if (op == MIR_OP_FNEG && ac >= 1) {
        adAccumDualSlot(bld, adjSlot, dAdjSlot, primalFn.argPool[as0], adNeg(bld, bar), adNeg(bld, dbar));
      } else if (op == MIR_OP_FADD && ac >= 2) {
        adAccumDualSlot(bld, adjSlot, dAdjSlot, primalFn.argPool[as0], bar, dbar);
        adAccumDualSlot(bld, adjSlot, dAdjSlot, primalFn.argPool[as0 + 1], bar, dbar);
      } else if (op == MIR_OP_FSUB && ac >= 2) {
        adAccumDualSlot(bld, adjSlot, dAdjSlot, primalFn.argPool[as0], bar, dbar);
        adAccumDualSlot(bld, adjSlot, dAdjSlot, primalFn.argPool[as0 + 1], adNeg(bld, bar), adNeg(bld, dbar));
      } else if (op == MIR_OP_FMUL && ac >= 2) {
        let a = primalFn.argPool[as0];
        let b = primalFn.argPool[as0 + 1];
        let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
        let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
        let da = adGetOrZeroTan(bld, tanMap, vc, a);
        let db = adGetOrZeroTan(bld, tanMap, vc, b);
        // adj[a] += bar*b, d(adj[a]) += dbar*b + bar*db
        adAccumDualSlot(bld, adjSlot, dAdjSlot, a, adMul(bld, bar, pb), adAdd(bld, adMul(bld, dbar, pb), adMul(bld, bar, db)));
        adAccumDualSlot(bld, adjSlot, dAdjSlot, b, adMul(bld, bar, pa), adAdd(bld, adMul(bld, dbar, pa), adMul(bld, bar, da)));
      } else if (op == MIR_OP_FDIV && ac >= 2) {
        let a = primalFn.argPool[as0];
        let b = primalFn.argPool[as0 + 1];
        let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
        let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
        let da = adGetOrZeroTan(bld, tanMap, vc, a);
        let db = adGetOrZeroTan(bld, tanMap, vc, b);
        let b2 = adMul(bld, pb, pb);
        let adjA = adDiv(bld, bar, pb);
        let dAdjA = adDiv(bld, adSub(bld, adMul(bld, dbar, pb), adMul(bld, bar, db)), b2);
        adAccumDualSlot(bld, adjSlot, dAdjSlot, a, adjA, dAdjA);
        let numB = adNeg(bld, adMul(bld, bar, pa));
        let adjB = adDiv(bld, numB, b2);
        let dNumB = adNeg(bld, adAdd(bld, adMul(bld, dbar, pa), adMul(bld, bar, da)));
        let dB2 = adMul(bld, adTwoF64(bld), adMul(bld, pb, db));
        let dAdjB = adDiv(bld, adSub(bld, adMul(bld, dNumB, b2), adMul(bld, numB, dB2)), adMul(bld, b2, b2));
        adAccumDualSlot(bld, adjSlot, dAdjSlot, b, adjB, dAdjB);
      } else if (op == MIR_OP_FMA && ac >= 3) {
        let a = primalFn.argPool[as0];
        let b = primalFn.argPool[as0 + 1];
        let c = primalFn.argPool[as0 + 2];
        let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
        let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
        let da = adGetOrZeroTan(bld, tanMap, vc, a);
        let db = adGetOrZeroTan(bld, tanMap, vc, b);
        adAccumDualSlot(bld, adjSlot, dAdjSlot, a, adMul(bld, bar, pb), adAdd(bld, adMul(bld, dbar, pb), adMul(bld, bar, db)));
        adAccumDualSlot(bld, adjSlot, dAdjSlot, b, adMul(bld, bar, pa), adAdd(bld, adMul(bld, dbar, pa), adMul(bld, bar, da)));
        adAccumDualSlot(bld, adjSlot, dAdjSlot, c, bar, dbar);
      } else if (op == MIR_OP_SELECT && ac >= 3) {
        let cond = adGetOrCopyPrimal(primalMap, vc, primalFn.argPool[as0]);
        let a = primalFn.argPool[as0 + 1];
        let b = primalFn.argPool[as0 + 2];
        adAccumDualSlot(bld, adjSlot, dAdjSlot, a, adSelF64(bld, cond, bar, zero0), adSelF64(bld, cond, dbar, zero0));
        adAccumDualSlot(bld, adjSlot, dAdjSlot, b, adSelF64(bld, cond, zero0, bar), adSelF64(bld, cond, zero0, dbar));
      } else if (op == MIR_OP_BUILTIN) {
        if (ex == BUILTIN_F64_SQRT && ac >= 1) {
          let a = primalFn.argPool[as0];
          let pr = adGetOrZeroPrimal(bld, primalMap, vc, dst);
          let dr = adGetOrZeroTan(bld, tanMap, vc, dst);
          let twoR = adMul(bld, adTwoF64(bld), pr);
          let dTwoR = adMul(bld, adTwoF64(bld), dr);
          let adjA = adDiv(bld, bar, twoR);
          let dAdjA = adDiv(bld, adSub(bld, adMul(bld, dbar, twoR), adMul(bld, bar, dTwoR)), adMul(bld, twoR, twoR));
          adAccumDualSlot(bld, adjSlot, dAdjSlot, a, adjA, dAdjA);
        } else if (ex == BUILTIN_F64_ABS && ac >= 1) {
          let a = primalFn.argPool[as0];
          let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
          let cond = adFcmp(bld, MIR_CC_SGE, pa, zero0);
          adAccumDualSlot(bld, adjSlot, dAdjSlot, a, adSelF64(bld, cond, bar, adNeg(bld, bar)), adSelF64(bld, cond, dbar, adNeg(bld, dbar)));
        } else if (ex == BUILTIN_F64_MIN && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
          let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
          let cond = adFcmp(bld, MIR_CC_SLE, pa, pb);
          adAccumDualSlot(bld, adjSlot, dAdjSlot, a, adSelF64(bld, cond, bar, zero0), adSelF64(bld, cond, dbar, zero0));
          adAccumDualSlot(bld, adjSlot, dAdjSlot, b, adSelF64(bld, cond, zero0, bar), adSelF64(bld, cond, zero0, dbar));
        } else if (ex == BUILTIN_F64_MAX && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          let pa = adGetOrZeroPrimal(bld, primalMap, vc, a);
          let pb = adGetOrZeroPrimal(bld, primalMap, vc, b);
          let cond = adFcmp(bld, MIR_CC_SGE, pa, pb);
          adAccumDualSlot(bld, adjSlot, dAdjSlot, a, adSelF64(bld, cond, bar, zero0), adSelF64(bld, cond, dbar, zero0));
          adAccumDualSlot(bld, adjSlot, dAdjSlot, b, adSelF64(bld, cond, zero0, bar), adSelF64(bld, cond, zero0, dbar));
        }
      }
    } }
    k -= 1;
  }

  let outK = 0;
  for (let i = 0; i < pCount; i += 1) {
    let oldPv = primalFn.paramValStart + i;
    unsafe { if (primalFn.valTy[oldPv] == TY_MIR_F64) {
      let hv = adLoadSlot(bld, dAdjSlot[oldPv]);
      adStorePtrOffsetF64(bld, hvpOutPtr, outK * 8, hv);
      outK += 1;
    } }
  }
  bld.setTermRet(entryBlk, -1);

  mirAnalyzeFunc(hvpFn);
  computeFuncCanonicalHash(mod, hvpFn);
  mod.addFunc(hvpFn);
  return hvpFn;
}

// ─── 4. Sparse Jacobian / Hessian Graph Coloring & Checkpointed Scan ─────────

// Greedy distance-2 column coloring for sparse CSR Jacobian (nRows x nCols).
// Two columns conflict iff they share a nonzero row. Returns number of colors used.
export function mirColorSparseJacobian(
  rowPtr: i32*,
  colIdx: i32*,
  nRows: i32,
  nCols: i32,
  outColors: i32*
): i32 {
  if (nCols <= 0) return 0;
  for (let c = 0; c < nCols; c += 1) unsafe { outColors[c] = -1; }
  if (nRows <= 0) {
    for (let c = 0; c < nCols; c += 1) unsafe { outColors[c] = 0; }
    return 1;
  }

  // Build transpose adjacency (column -> list of rows) for fast distance-2 lookup.
  unsafe { let nnz = rowPtr[nRows];
  let colCounts = adIntArrayInit(nCols + 1, 0);
  for (let p = 0; p < nnz; p += 1) {
    let c = colIdx[p];
    if (c >= 0 && c < nCols) colCounts[c + 1] += 1;
  }
  let colPtr = adIntArrayInit(nCols + 1, 0);
  for (let c = 0; c < nCols; c += 1) colPtr[c + 1] = colPtr[c] + colCounts[c + 1];
  let colRows = adIntArrayInit(nnz + 1, 0);
  let cursor = adIntArrayInit(nCols + 1, 0);
  for (let c = 0; c < nCols; c += 1) cursor[c] = colPtr[c];
  for (let r = 0; r < nRows; r += 1) {
    let rs = rowPtr[r];
    let re = rowPtr[r + 1];
    for (let p = rs; p < re; p += 1) {
      let c = colIdx[p];
      if (c >= 0 && c < nCols) {
        colRows[cursor[c]] = r;
        cursor[c] += 1;
      }
    }
  }

  let forbidden = adIntArrayInit(nCols + 1, -1);
  let maxColor = -1;
  for (let c = 0; c < nCols; c += 1) {
    let cs = colPtr[c];
    let ce = colPtr[c + 1];
    for (let cp = cs; cp < ce; cp += 1) {
      let r = colRows[cp];
      let rs = rowPtr[r];
      let re = rowPtr[r + 1];
      for (let rp = rs; rp < re; rp += 1) {
        let nb = colIdx[rp];
        if (nb >= 0 && nb < nCols && nb != c && outColors[nb] >= 0) {
          forbidden[outColors[nb]] = c;
        }
      }
    }
    let chosen = 0;
    while (chosen < nCols && forbidden[chosen] == c) {
      chosen += 1;
    }
    outColors[c] = chosen;
    if (chosen > maxColor) maxColor = chosen;
  }
  return maxColor + 1; }
}

// Greedy distance-1 vertex coloring for symmetric sparse CSR Hessian (n x n).
// Returns number of colors used.
export function mirColorSparseHessian(
  rowPtr: i32*,
  colIdx: i32*,
  n: i32,
  outColors: i32*
): i32 {
  if (n <= 0) return 0;
  for (let i = 0; i < n; i += 1) unsafe { outColors[i] = -1; }
  let forbidden = adIntArrayInit(n + 1, -1);
  let maxColor = -1;
  for (let r = 0; r < n; r += 1) {
    unsafe { let rs = rowPtr[r];
    let re = rowPtr[r + 1];
    for (let p = rs; p < re; p += 1) {
      let nb = colIdx[p];
      if (nb >= 0 && nb < n && nb != r && outColors[nb] >= 0) {
        forbidden[outColors[nb]] = r;
      }
    } }
    let chosen = 0;
    unsafe { while (chosen < n && forbidden[chosen] == r) {
      chosen += 1;
    } }
    unsafe { outColors[r] = chosen; }
    if (chosen > maxColor) maxColor = chosen;
  }
  return maxColor + 1;
}

// Computes an O(sqrt(T)) uniform checkpoint schedule over [0, totalSteps).
// If memSlots <= 0, defaults to ceil(sqrt(totalSteps)).
// Returns the number of checkpoint indices written to outCheckpoints.
export function mirCheckpointedScanSchedule(
  totalSteps: i32,
  memSlots: i32,
  outCheckpoints: i32*,
  outMaxCheckpoints: i32
): i32 {
  if (totalSteps <= 0 || outMaxCheckpoints <= 0) return 0;
  let slots = memSlots;
  if (slots <= 0) {
    slots = 1;
    while (slots * slots < totalSteps) slots += 1;
  }
  if (slots > outMaxCheckpoints) slots = outMaxCheckpoints;
  if (slots > totalSteps) slots = totalSteps;
  let stride = (totalSteps + slots - 1) / slots;
  if (stride < 1) stride = 1;
  let count = 0;
  let step = 0;
  while (step < totalSteps && count < slots) {
    unsafe { outCheckpoints[count] = step; }
    count += 1;
    step += stride;
  }
  return count;
}

// Keep unused import warning clean if MIR_OP_CALL is referenced only in docs.
export function mirAdSupportedOp(op: i32): bool {
  return op == MIR_OP_FADD || op == MIR_OP_FSUB || op == MIR_OP_FMUL ||
    op == MIR_OP_FDIV || op == MIR_OP_FMA || op == MIR_OP_FNEG ||
    op == MIR_OP_COPY || op == MIR_OP_SELECT || op == MIR_OP_CONST_FLOAT ||
    op == MIR_OP_BUILTIN || (op == MIR_OP_CALL && false);
}

// Returns true if `fn` is a single-block scalar f64 function safe for HVP lowering.
export function mirFuncIsSafeForHvp(fn: MirFunc): bool {
  return fn.blkCount == 1 && fn.retTy == TY_MIR_F64 && adCountF64Params(fn) >= 1;
}

// Scans `fn` for any `MIR_OP_CALL` targeting a `LINK_IMPORT` or `LINK_EXTERN_C`
// function. Returns the offending callee `MirFunc.id`, or `-1` if none found.
export function mirFuncHasOpaqueExternCall(mod: MirModule, fn: MirFunc): i32 {
  if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) {
    return fn.id;
  }
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_CALL) {
          let calleeId = fn.instExtra[ii];
          if (calleeId >= 0 && calleeId < mod.fnCount) {
            let callee = mod.getFunc(calleeId);
            if (callee.linkage == LINK_IMPORT || callee.linkage == LINK_EXTERN_C) {
              return calleeId;
            }
          }
        }
        ii = fn.instNext[ii];
      }
    }
  }
  return -1;
}

// Emits a direct unary gradient wrapper `(x_0..x_{P-1}) -> f64` over `mirBuildJvpFunc`
// by seeding the first f64 tangent parameter with `1.0` and remaining tangents with `0.0`.
export function mirBuildUnaryGradFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  let jvpFn = mirBuildJvpFunc(mod, primalFn, outNamePtr, outNameLen);
  jvpFn.linkage = 0; // internal helper
  let pCount = primalFn.paramCount;
  let fCount = adCountF64Params(primalFn);
  let paramTys = adIntArrayInit(pCount, TY_MIR_F64);
  for (let i = 0; i < pCount; i += 1) {
    unsafe { paramTys[i] = primalFn.valTy[primalFn.paramValStart + i]; }
  }
  let sigTy = adMakeFnSig(mod, paramTys, pCount, TY_MIR_F64, primalFn.cc, EFF_ALL);
  let gradFn = new MirFunc(-1, outNamePtr, outNameLen, sigTy, TY_MIR_F64, LINK_EXPORT, primalFn.cc, EFF_ALL);
  let bld = new MirBuilder(mod, gradFn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  let callArgs = adIntArrayInit(pCount + fCount, 0);
  for (let i = 0; i < pCount; i += 1) {
    unsafe {
      let pt = primalFn.valTy[primalFn.paramValStart + i];
      callArgs[i] = bld.addFuncParam(pt);
    }
  }
  let one = adOneF64(bld);
  let zero = adZeroF64(bld);
  for (let k = 0; k < fCount; k += 1) {
    unsafe { callArgs[pCount + k] = one if k == 0 else zero; }
  }
  let res = bld.appendInstN(MIR_OP_CALL, TY_MIR_F64, 0, jvpFn.id, 0 as i64, 0, callArgs, pCount + fCount);
  bld.setTermRet(entryBlk, res);

  mirAnalyzeFunc(gradFn);
  computeFuncCanonicalHash(mod, gradFn);
  mod.addFunc(gradFn);
  return gradFn;
}

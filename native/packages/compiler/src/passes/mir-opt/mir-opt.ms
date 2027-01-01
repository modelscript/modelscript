// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical SoA MIR Optimization Pipeline Driver.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  CC_KERNEL,
  MIR_OP_CAST,
  MIR_OP_CONST_INT,
  MIR_OP_COPY,
  mirOpIsIntDivRem,
  TERM_JMP,
  TERM_RET,
  VF_NONZERO,
  VF_NOTRAP,
} from "../../ir/mir-types";
import { verifyMir } from "../../ir/mir-verify";
import { isNativeGcMode, runGcLowerPass } from "./gc-lower";
import { mirClearInterprocIntervals, mirRunAbstractInterp, mirRunDevirt, mirRunInterprocAttrProp } from "./mir-abstract-interp";
import { mirRunFuncDce } from "./mir-dce";
import { mirRunEgraph } from "./mir-egraph";
import { mirRunFusion } from "./mir-fusion";
import { mirRunGvn } from "./mir-gvn";
import { mirRunIdiom } from "./mir-idiom";
import { mirRunIfConvert } from "./mir-ifconv";
import { mirRunInline, mirRunTailRecToLoop } from "./mir-inline";
import { mirRunLicm, mirRunUnroll } from "./mir-licm";
import { mirRunMem2Reg } from "./mir-mem2reg";
import { mirRunSccp } from "./mir-sccp";
import { mirRunScev } from "./mir-scev";
import { mirRunSroa } from "./mir-sroa";
import { isVecFastMath, mirRunVectorize, setVecFastMath } from "./mir-vectorize";

export function setFastMath(enabled: bool): void {
  setVecFastMath(enabled);
}

export function isFastMath(): bool {
  return isVecFastMath();
}

let gEgraphOptEnabled: bool = true;

export function setEgraphOpt(enabled: bool): void {
  gEgraphOptEnabled = enabled;
}

export function isEgraphOpt(): bool {
  return gEgraphOptEnabled;
}

let gMirOptSplicedMask: u8* = 0 as u8*;
let gMirOptSplicedCount: i32 = 0;
let gMirOptSkipPreOpt: bool = false;
let gMirOptSkippedCount: i32 = 0;
let gMirOptRanCount: i32 = 0;

export function setMirOptSplicedMask(mask: u8*, count: i32, preOptimized: bool): void {
  gMirOptSplicedMask = mask;
  gMirOptSplicedCount = count;
  gMirOptSkipPreOpt = preOptimized;
}

export function clearMirOptSplicedMask(): void {
  gMirOptSplicedMask = 0 as u8*;
  gMirOptSplicedCount = 0;
  gMirOptSkipPreOpt = false;
}

export function getMirOptSkippedCount(): i32 {
  return gMirOptSkippedCount;
}

export function getMirOptRanCount(): i32 {
  return gMirOptRanCount;
}

function verifyPass(mod: MirModule, passName: u8*, errOut: ByteBuffer?): bool {
  if (verifyMir(mod, errOut) > 0) {
    if (errOut != null) {
      let eo = errOut;
      eo.writeString("mir-opt failed after pass: " as u8*);
      eo.writeString(passName);
      eo.writeByte(10);
    }
    return false;
  }
  return true;
}

function funcHasUnprovedDynamicDivRem(fn: MirFunc): bool {
  let vc = fn.valCount;
  for (let i = 0; i < fn.instCount; i += 1) {
    unsafe {
      if (!mirOpIsIntDivRem(fn.instOp[i] as i32)) continue;
      if ((fn.instArgCount[i] as i32) < 2) continue;
      let dst = fn.instDstVal[i];
      if (dst >= 0 && dst < vc && (fn.getValFlags(dst) & VF_NOTRAP) != 0) continue;
      let rhs = fn.argPool[fn.instArgStart[i] + 1];
      if (rhs >= 0 && rhs < vc && (fn.getValFlags(rhs) & VF_NONZERO) != 0) continue;
      let cur = rhs;
      let isNonZeroConst = false;
      let steps = 0;
      while (steps < 8 && cur >= 0 && cur < vc) {
        let di = fn.valDefInst[cur];
        if (di < 0) break;
        let dop = fn.instOp[di] as i32;
        if (dop == MIR_OP_CONST_INT) {
          if (fn.instImm64[di] != (0 as i64)) isNonZeroConst = true;
          break;
        }
        if (dop == MIR_OP_COPY && (fn.instArgCount[di] as i32) >= 1) {
          let nxt = fn.argPool[fn.instArgStart[di]];
          if (nxt == cur) break;
          cur = nxt;
        } else if (dop == MIR_OP_CAST && fn.instExtra[di] == 0 && (fn.instArgCount[di] as i32) >= 1) {
          let nxt = fn.argPool[fn.instArgStart[di]];
          if (nxt == cur) break;
          cur = nxt;
        } else {
          break;
        }
        steps += 1;
      }
      if (!isNonZeroConst) return true;
    }
  }
  return false;
}

function collapseSingleBlockRetFunc(fn: MirFunc): void {
  if (fn.blkCount <= 1 || fn.regCount != 1) return;
  unsafe {
    if (fn.blkParamCount[0] != 0) return;
    let foldTgt = -1;
    let foldRetVal = -1;
    if (fn.blkTermOp[0] == TERM_JMP && fn.blkArg0Count[0] == 0) {
      let tgt = fn.blkSucc0[0];
      if (tgt > 0 && tgt < fn.blkCount && fn.blkParamCount[tgt] == 0 &&
          fn.blkFirstInst[tgt] < 0 && fn.blkTermOp[tgt] == TERM_RET) {
        let trv = fn.blkRetVal[tgt];
        if (trv < 0 || (trv < fn.valCount && fn.valDefBlock[trv] == 0)) {
          foldTgt = tgt;
          foldRetVal = trv;
        }
      }
    }
    if (foldTgt < 0 && fn.blkTermOp[0] != TERM_RET) return;
    let ii = fn.blkFirstInst[0];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let k = 0; k < ac; k += 1) {
        let av = fn.argPool[as0 + k];
        if (av < 0 || av >= fn.valCount || fn.valDefBlock[av] != 0) return;
      }
      ii = fn.instNext[ii];
    }
    let rv = foldRetVal if foldTgt >= 0 else fn.blkRetVal[0];
    if (rv >= 0 && (rv >= fn.valCount || fn.valDefBlock[rv] != 0)) return;
    if (foldTgt >= 0) {
      fn.blkTermOp[0] = TERM_RET;
      fn.blkRetVal[0] = foldRetVal;
      fn.blkSucc0[0] = -1;
      fn.blkSucc1[0] = -1;
    }
    fn.blkCount = 1;
    fn.cfgDirty = 1;
  }
  mirAnalyzeFunc(fn);
}

export function optimizeMir(
  mod: MirModule,
  level: i32,
  verifyEachPass: bool,
  errOut: ByteBuffer?
): i32 {
  gMirOptSkippedCount = 0;
  gMirOptRanCount = 0;
  if (level <= 0) {
    if (isNativeGcMode()) {
      let gcRc0 = runGcLowerPass(mod);
      if (gcRc0 < 0) return 1;
      if (verifyEachPass && !verifyPass(mod, "gc-lower" as u8*, errOut)) return 1;
    }
    return 0;
  }

  mirClearInterprocIntervals();
  if (level >= 2) {
    if (!gMirOptSkipPreOpt) {
      mirRunDevirt(mod);
      if (verifyEachPass && !verifyPass(mod, "devirt" as u8*, errOut)) return 1;
    }
    let skipM: u8* = gMirOptSplicedMask if gMirOptSkipPreOpt else (0 as u8*);
    let skipC: i32 = gMirOptSplicedCount if gMirOptSkipPreOpt else 0;
    mirRunInterprocAttrProp(mod, skipM, skipC);
  }

  for (let i = 0; i < mod.fnCount; i += 1) {
    let fn = mod.getFunc(i);
    if (fn.blkCount <= 0) continue;
    unsafe { if (
      gMirOptSkipPreOpt &&
      (gMirOptSplicedMask as usize) != 0 &&
      i >= 0 &&
      i < gMirOptSplicedCount &&
      gMirOptSplicedMask[i] != 0u8
    ) {
      gMirOptSkippedCount += 1;
      continue;
    } }
    gMirOptRanCount += 1;

    mirRunSroa(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "sroa" as u8*, errOut)) return 1;

    mirRunMem2Reg(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "mem2reg" as u8*, errOut)) return 1;

    mirRunSccp(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "sccp" as u8*, errOut)) return 1;

    mirRunGvn(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "gvn" as u8*, errOut)) return 1;

    let didLicm = mirRunLicm(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "licm" as u8*, errOut)) return 1;

    let didTailRec = mirRunTailRecToLoop(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "tailrec" as u8*, errOut)) return 1;

    let didIdiom0 = 0;
    let didScev0 = 0;
    if (level >= 2) {
      didIdiom0 = mirRunIdiom(mod, fn);
      if (didIdiom0 > 0) {
        mirRunSccp(mod, fn);
        collapseSingleBlockRetFunc(fn);
      }
      if (verifyEachPass && !verifyPass(mod, "idiom0" as u8*, errOut)) return 1;
      didScev0 = mirRunScev(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "scev0" as u8*, errOut)) return 1;
    }

    let didInline = 0;
    let didMem2Reg2 = 0;
    if (level >= 2) {
      didInline = mirRunInline(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "inline" as u8*, errOut)) return 1;
      if (didInline > 0) {
        didMem2Reg2 = mirRunMem2Reg(mod, fn);
        if (verifyEachPass && !verifyPass(mod, "mem2reg2" as u8*, errOut)) return 1;
      }
    }

    let didSccp2 = 0;
    let didGvn2 = 0;
    if (didLicm > 0 || didTailRec > 0 || didIdiom0 > 0 || didScev0 > 0 || didInline > 0 || didMem2Reg2 > 0) {
      didSccp2 = mirRunSccp(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "sccp2" as u8*, errOut)) return 1;
      didGvn2 = mirRunGvn(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "gvn2" as u8*, errOut)) return 1;
    }
    let didAiGuards = false;
    if (level >= 2 && fn.blkCount <= 64 && fn.valCount <= 512 && funcHasUnprovedDynamicDivRem(fn)) {
      mirRunAbstractInterp(mod, fn, true);
      didAiGuards = true;
      if (verifyEachPass && !verifyPass(mod, "ai-guards" as u8*, errOut)) return 1;
    }
    if (level >= 2 && (didInline > 0 || didMem2Reg2 > 0 || didSccp2 > 0 || didGvn2 > 0 || didAiGuards)) {
      mirRunIdiom(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "idiom" as u8*, errOut)) return 1;
      mirRunScev(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "scev" as u8*, errOut)) return 1;
    }
    if (level >= 2) {
      mirRunIfConvert(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "ifconv" as u8*, errOut)) return 1;
    }
    if (level >= 2 && fn.cc != CC_KERNEL) {
      mirRunFusion(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "fusion" as u8*, errOut)) return 1;
      mirRunVectorize(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "vectorize" as u8*, errOut)) return 1;
    }
    if (level >= 2 && gEgraphOptEnabled) {
      mirRunEgraph(mod, fn, isFastMath());
      if (verifyEachPass && !verifyPass(mod, "egraph" as u8*, errOut)) return 1;
    }
    if (level >= 2 && fn.cc != CC_KERNEL) {
      mirRunUnroll(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "unroll" as u8*, errOut)) return 1;
    }
    mirRunFuncDce(mod, fn);
    mirAnalyzeFunc(fn);
    fn.canonicalSha256 = "";
    if (verifyEachPass && !verifyPass(mod, "dce" as u8*, errOut)) return 1;
  }

  mirClearInterprocIntervals();
  if (isNativeGcMode()) {
    let gcRc = runGcLowerPass(mod);
    if (gcRc < 0) return 1;
    if (verifyEachPass && !verifyPass(mod, "gc-lower" as u8*, errOut)) return 1;
  }
  return 0;
}

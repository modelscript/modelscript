// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical SoA MIR Optimization Pipeline Driver.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import { CC_KERNEL } from "../../ir/mir-types";
import { verifyMir } from "../../ir/mir-verify";
import { mirRunFuncDce } from "./mir-dce";
import { mirRunEgraph } from "./mir-egraph";
import { mirRunGvn } from "./mir-gvn";
import { mirRunInline, mirRunTailRecToLoop } from "./mir-inline";
import { mirRunLicm, mirRunUnroll } from "./mir-licm";
import { mirRunMem2Reg } from "./mir-mem2reg";
import { mirRunSccp } from "./mir-sccp";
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

export function optimizeMir(
  mod: MirModule,
  level: i32,
  verifyEachPass: bool,
  errOut: ByteBuffer?
): i32 {
  gMirOptSkippedCount = 0;
  gMirOptRanCount = 0;
  if (level <= 0) return 0;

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

    mirRunLicm(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "licm" as u8*, errOut)) return 1;

    mirRunTailRecToLoop(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "tailrec" as u8*, errOut)) return 1;

    if (level >= 2) {
      mirRunInline(mod, fn);
      if (verifyEachPass && !verifyPass(mod, "inline" as u8*, errOut)) return 1;
    }

    mirRunSccp(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "sccp2" as u8*, errOut)) return 1;
    mirRunGvn(mod, fn);
    if (verifyEachPass && !verifyPass(mod, "gvn2" as u8*, errOut)) return 1;
    if (level >= 2 && fn.cc != CC_KERNEL) {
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

  return 0;
}

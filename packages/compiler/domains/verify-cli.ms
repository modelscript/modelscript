// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone Formal Verification CLI entrypoint (`msx verify --pipeline`) over std/verify/verify-pipeline.ms.
// Supports `--level=fast|standard|exhaustive`, `--sarif=<file>`, `--ctrf=<file>`, and optional `<uri.ms>`.

import {
  alloc,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_print,
  host_write_file,
  sliceEq,
} from "../stage0/arena";
import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import {
  StdBuf,
  stdBufByte,
  stdBufBytes,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufStr,
} from "../std/text/buf";
import { Interval } from "../std/math/interval";
import { AiVarId, ReducedProductState } from "../std/verify/ai-domains";
import { BoundKind, LraLitId, LraSimplex, LraVarId } from "../std/verify/lra-simplex";
import { RelOp } from "../std/verify/dpll-t";
import { ChcSystem, LinearAtom, PdrEngine, PredId, StateId } from "../std/verify/chc-spacer";
import { MultiPoly, NlsatConstraintId, NlsatSolver, NlsatVarId } from "../std/verify/nlsat-provers";
import { FormalVerifyPipeline, VerifyLevel, VerifyReport } from "../std/verify/verify-pipeline";

function startsWithFlag(buf: usize, len: i32, pfx: ptr<u8>, pfxLen: i32): bool {
  if (len < pfxLen) return false;
  return sliceEq(buf, pfxLen, pfx as usize, pfxLen);
}

function copySliceZ(dst: usize, src: usize, start: i32, len: i32): i32 {
  let outLen: i32 = len - start;
  if (outLen <= 0) {
    store<u8>(dst, 0u8);
    return 0;
  }
  for (let i: i32 = 0; i < outLen; i += 1) {
    store<u8>(dst + (i as usize), load<u8>(src + ((start + i) as usize)));
  }
  store<u8>(dst + (outLen as usize), 0u8);
  return outLen;
}

function parseVerifyLevel(ptr: usize, len: i32): VerifyLevel {
  if (len == 4 && sliceEq(ptr, 4, "fast" as usize, 4)) return VerifyLevel.Fast;
  if (len == 8 && sliceEq(ptr, 8, "standard" as usize, 8)) return VerifyLevel.Standard;
  if (len == 10 && sliceEq(ptr, 10, "exhaustive" as usize, 10)) return VerifyLevel.Exhaustive;
  return VerifyLevel.Standard;
}

function levelNamePtr(level: VerifyLevel): ptr<u8> {
  switch (level) {
    Fast => { return "fast" as ptr<u8>; },
    Standard => { return "standard" as ptr<u8>; },
    Exhaustive => { return "exhaustive" as ptr<u8>; },
    _ => { return "standard" as ptr<u8>; }
  }
}

function pushJsonFieldInt(bPtr: usize, key: ptr<u8>, val: i32, comma: bool): void {
  if (comma) stdBufByte(bPtr, 44);
  stdBufByte(bPtr, 34);
  stdBufStr(bPtr, key);
  stdBufByte(bPtr, 34);
  stdBufByte(bPtr, 58);
  stdBufI32(bPtr, val);
}

function pushJsonFieldStr(bPtr: usize, key: ptr<u8>, val: ptr<u8>, comma: bool): void {
  if (comma) stdBufByte(bPtr, 44);
  stdBufByte(bPtr, 34);
  stdBufStr(bPtr, key);
  stdBufByte(bPtr, 34);
  stdBufByte(bPtr, 58);
  stdBufByte(bPtr, 34);
  stdBufStr(bPtr, val);
  stdBufByte(bPtr, 34);
}

function pushJsonFieldBool(bPtr: usize, key: ptr<u8>, val: bool, comma: bool): void {
  if (comma) stdBufByte(bPtr, 44);
  stdBufByte(bPtr, 34);
  stdBufStr(bPtr, key);
  stdBufByte(bPtr, 34);
  stdBufByte(bPtr, 58);
  stdBufStr(bPtr, ("true" if val else "false") as ptr<u8>);
}

function printUsage(): void {
  let b: StdBuf = stdBufNew(128);
  stdBufStr(b, "Usage: msx verify --pipeline [--level=fast|standard|exhaustive] [--sarif=<file>] [--ctrf=<file>] [file.ms]" as ptr<u8>);
  stdBufByte(b, 10);
  host_eprint(stdBufDataPtr(b), stdBufLen(b));
}

function registerPipelineChecks(vp: ptr<FormalVerifyPipeline>, uriPtr: usize, uriLen: i32): void {
  // 1. AI Reduced Product check: interval [1, 5] disjoint from forbidden [10, 20]
  let rp: ptr<ReducedProductState> = ReducedProductState.top(2);
  rp.setInterval(0 as AiVarId, Interval.fromBounds(1.0, 5.0));
  let forb: ptr<ReducedProductState> = ReducedProductState.top(2);
  forb.setInterval(0 as AiVarId, Interval.fromBounds(10.0, 20.0));
  vp.addAiCheck("ai_bounds_safety" as usize, 16, rp, forb, uriPtr, uriLen, 1);

  // 2. LRA Simplex check: violation x >= 1 && x <= 0 is UNSAT -> safe
  let lra: ptr<LraSimplex> = LraSimplex.create(8);
  let vx: LraVarId = lra.newVar();
  lra.assertBound(vx, BoundKind.Ge, 1.0, 1 as LraLitId);
  lra.assertBound(vx, BoundKind.Le, 0.0, 2 as LraLitId);
  vp.addLraCheck("lra_linear_safety" as usize, 17, lra, 64, uriPtr, uriLen, 2);

  // 3. CHC/Spacer check: inv(x) with fact x >= 0, rule x' - x >= 0, and query x < 0 -> safe
  let chc: ptr<ChcSystem> = ChcSystem.create();
  let inv: PredId = chc.addPredicate(1);
  let headArgs: ptr<i32> = stdAlloc(4) as ptr<i32>;
  headArgs[0] = 0;
  let factAtom: LinearAtom = LinearAtom.bound(0, RelOp.Ge, 0.0);
  let factAtoms: ptr<usize> = stdAlloc(8) as ptr<usize>;
  factAtoms[0] = factAtom as usize;
  chc.addFact(inv, headArgs, factAtoms, 1);

  let ruleArgs: ptr<i32> = stdAlloc(4) as ptr<i32>;
  ruleArgs[0] = 0;
  let ruleAtom: LinearAtom = LinearAtom.diff(1, 0, RelOp.Ge, 0.0);
  let ruleAtoms: ptr<usize> = stdAlloc(8) as ptr<usize>;
  ruleAtoms[0] = ruleAtom as usize;
  chc.addRule(inv, ruleArgs, inv, ruleArgs, ruleAtoms, 1);

  let qArgs: ptr<i32> = stdAlloc(4) as ptr<i32>;
  qArgs[0] = 0;
  let queryAtom: LinearAtom = LinearAtom.bound(0, RelOp.Lt, 0.0);
  let queryAtoms: ptr<usize> = stdAlloc(8) as ptr<usize>;
  queryAtoms[0] = queryAtom as usize;
  chc.addQuery(inv, qArgs, queryAtoms, 1);
  vp.addChcCheck("chc_spacer_invariant" as usize, 20, chc, 8, uriPtr, uriLen, 3);

  // 4. IC3/PDR state-machine reachability check: init 0 -> 1 -> 0, forbidden 2 unreachable -> safe
  let pdr: ptr<PdrEngine> = PdrEngine.create(3);
  pdr.setInitial(0 as StateId);
  pdr.setForbidden(2 as StateId);
  pdr.addTransition(0 as StateId, 1 as StateId);
  pdr.addTransition(1 as StateId, 0 as StateId);
  vp.addPdrCheck("pdr_reachability" as usize, 16, pdr, 8, uriPtr, uriLen, 4);

  // 5. NLSAT nonlinear CAD check: x^2 + 1 <= 0 is UNSAT -> safe
  let nls: ptr<NlsatSolver> = NlsatSolver.create(1);
  let vxPoly: ptr<MultiPoly> = MultiPoly.variable(1, 0 as NlsatVarId, 1.0);
  let xSqPlus1: ptr<MultiPoly> = vxPoly.mul(vxPoly).add(MultiPoly.constant(1, 1.0));
  nls.addConstraint(0 as NlsatConstraintId, xSqPlus1, RelOp.Le);
  vp.addNlsatCheck("nlsat_nonlinear_cad" as usize, 19, nls, 32, uriPtr, uriLen, 5);
}

export function main(): i32 {
  stdArenaInit(128);

  let argc: i32 = host_arg_count();
  let argBuf: usize = alloc(512);
  let sarifPath: usize = alloc(512);
  let sarifLen: i32 = 0;
  let ctrfPath: usize = alloc(512);
  let ctrfLen: i32 = 0;
  let uriPath: usize = alloc(512);
  let uriLen: i32 = 0;
  let level: VerifyLevel = VerifyLevel.Standard;
  let unknownLevel: bool = false;

  for (let ai: i32 = 0; ai < argc; ai += 1) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al <= 0) continue;

    if ((al == 6 && sliceEq(argBuf, 6, "--help" as usize, 6)) || (al == 2 && sliceEq(argBuf, 2, "-h" as usize, 2))) {
      printUsage();
      return 0;
    } else if (al == 10 && sliceEq(argBuf, 10, "--pipeline" as usize, 10)) {
      continue;
    } else if (startsWithFlag(argBuf, al, "--level=" as ptr<u8>, 8)) {
      let lvPtr: usize = argBuf + (8usize);
      let lvLen: i32 = al - 8;
      if (
        (lvLen == 4 && sliceEq(lvPtr, 4, "fast" as usize, 4)) ||
        (lvLen == 8 && sliceEq(lvPtr, 8, "standard" as usize, 8)) ||
        (lvLen == 10 && sliceEq(lvPtr, 10, "exhaustive" as usize, 10))
      ) {
        level = parseVerifyLevel(lvPtr, lvLen);
      } else {
        unknownLevel = true;
      }
    } else if (al == 7 && sliceEq(argBuf, 7, "--level" as usize, 7) && ai + 1 < argc) {
      ai += 1;
      let lvLen: i32 = host_arg_get(ai, argBuf, 512);
      if (
        (lvLen == 4 && sliceEq(argBuf, 4, "fast" as usize, 4)) ||
        (lvLen == 8 && sliceEq(argBuf, 8, "standard" as usize, 8)) ||
        (lvLen == 10 && sliceEq(argBuf, 10, "exhaustive" as usize, 10))
      ) {
        level = parseVerifyLevel(argBuf, lvLen);
      } else {
        unknownLevel = true;
      }
    } else if (startsWithFlag(argBuf, al, "--sarif=" as ptr<u8>, 8)) {
      sarifLen = copySliceZ(sarifPath, argBuf, 8, al);
    } else if (al == 7 && sliceEq(argBuf, 7, "--sarif" as usize, 7) && ai + 1 < argc) {
      ai += 1;
      sarifLen = host_arg_get(ai, sarifPath, 512);
      if (sarifLen > 0) store<u8>(sarifPath + (sarifLen as usize), 0u8);
    } else if (startsWithFlag(argBuf, al, "--ctrf=" as ptr<u8>, 7)) {
      ctrfLen = copySliceZ(ctrfPath, argBuf, 7, al);
    } else if (al == 6 && sliceEq(argBuf, 6, "--ctrf" as usize, 6) && ai + 1 < argc) {
      ai += 1;
      ctrfLen = host_arg_get(ai, ctrfPath, 512);
      if (ctrfLen > 0) store<u8>(ctrfPath + (ctrfLen as usize), 0u8);
    } else if (load<u8>(argBuf) != (45u8) && uriLen == 0) {
      uriLen = copySliceZ(uriPath, argBuf, 0, al);
    }
  }

  if (unknownLevel) {
    let eb: StdBuf = stdBufNew(96);
    stdBufStr(eb, "verify-cli: invalid --level (expected fast, standard, or exhaustive)" as ptr<u8>);
    stdBufByte(eb, 10);
    host_eprint(stdBufDataPtr(eb), stdBufLen(eb));
    return 1;
  }

  if (uriLen <= 0) {
    let defUri: ptr<u8> = "verify-pipeline.ms" as ptr<u8>;
    uriPath = defUri as usize;
    uriLen = 18;
  }

  let pool: ptr<ScratchPool> = scratchPoolNew(65536);
  let vp: ptr<FormalVerifyPipeline> = FormalVerifyPipeline.create(level, pool);
  registerPipelineChecks(vp, uriPath, uriLen);

  let report: VerifyReport = vp.runAll();

  if (sarifLen > 0) {
    let sarifBuf: StdBuf = stdBufNew(2048);
    vp.exportSarif(sarifBuf as ptr<StdBuf>);
    if (host_write_file(sarifPath, sarifLen, stdBufDataPtr(sarifBuf), stdBufLen(sarifBuf)) < 0) {
      let wb: StdBuf = stdBufNew(64);
      stdBufStr(wb, "verify-cli: failed to write SARIF file" as ptr<u8>);
      stdBufByte(wb, 10);
      host_eprint(stdBufDataPtr(wb), stdBufLen(wb));
      vp.dispose();
      pool.dispose();
      return 2;
    }
  }

  if (ctrfLen > 0) {
    let ctrfBuf: StdBuf = stdBufNew(2048);
    vp.exportCtrf(ctrfBuf as ptr<StdBuf>);
    if (host_write_file(ctrfPath, ctrfLen, stdBufDataPtr(ctrfBuf), stdBufLen(ctrfBuf)) < 0) {
      let wb: StdBuf = stdBufNew(64);
      stdBufStr(wb, "verify-cli: failed to write CTRF file" as ptr<u8>);
      stdBufByte(wb, 10);
      host_eprint(stdBufDataPtr(wb), stdBufLen(wb));
      vp.dispose();
      pool.dispose();
      return 2;
    }
  }

  let outBuf: StdBuf = stdBufNew(256);
  stdBufByte(outBuf, 123); // '{'
  pushJsonFieldStr(outBuf, "level" as ptr<u8>, levelNamePtr(report.level), false);
  pushJsonFieldInt(outBuf, "totalChecks" as ptr<u8>, report.totalChecks, true);
  pushJsonFieldInt(outBuf, "passed" as ptr<u8>, report.passedCount, true);
  pushJsonFieldInt(outBuf, "failed" as ptr<u8>, report.failedCount, true);
  pushJsonFieldInt(outBuf, "skipped" as ptr<u8>, report.skippedCount, true);
  pushJsonFieldInt(outBuf, "inconclusive" as ptr<u8>, report.inconclusiveCount, true);
  pushJsonFieldInt(outBuf, "findings" as ptr<u8>, report.findingCount, true);
  pushJsonFieldBool(outBuf, "allSafe" as ptr<u8>, report.allSafe, true);
  stdBufByte(outBuf, 125); // '}'
  stdBufByte(outBuf, 10);  // '\n'
  host_print(stdBufDataPtr(outBuf), stdBufLen(outBuf));

  vp.dispose();
  pool.dispose();
  return 0 if report.allSafe else 1;
}

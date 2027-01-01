// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Tier-1 compilation pass pipeline for all native/shader backends.
import { stdAlloc, stdArenaMark, stdArenaReset } from "../std/alloc/arena";
import {
  QUERY_DUR_LOW,
  queryBeginCompute,
  queryCheckMemo,
  queryContentKey,
  queryEndCompute,
  queryMemoValPtr,
  queryNew,
  querySetInput,
} from "../std/query/query";
import { checkProgram } from "../stage0/checker";
import { elaborateProgram } from "../stage0/elaborate";
import { loadEntryProgramGlr } from "./loader";
import { arcProgram } from "./passes/arc";
import { autodiffProgram } from "./passes/autodiff";
import { constFoldProgram } from "./passes/const-fold";
import { dceProgram } from "./passes/dce";
import { deviceOutlineProgram } from "./passes/device-outline";
import { egraphOptProgram } from "./passes/egraph-opt";
import { gvnProgram } from "./passes/gvn";
import { inlineProgram } from "./passes/inline";
import { lowerProgramToIr } from "./passes/lower-to-ir";
import { macroExpandProgram } from "./passes/macro-expand";
import { monomorphProgram } from "./passes/monomorph";
import { insertSafeBoundsChecksProgram, verifyOwnershipProgramMode } from "./passes/ownership";
import { asyncLowerProgram } from "./passes/async-lower";
import { parallelLowerProgram } from "./passes/parallel-lower";
import { regallocProgram } from "./passes/regalloc";
import { sroaProgram } from "./passes/sroa";
import { tensorFuseProgram } from "./passes/tensor-fuse";
import { verifyDiProgram } from "./passes/verify-di";
import { genBitcodecProgram, verifyHdlProgram } from "./passes/verify-hdl";
import { verifyOntologyProgram } from "./passes/verify-ontology";
import { verifyParallelDisjointness, verifyRequiresProgram } from "./passes/verify-requires";
import { verifyUnitsProgram } from "./passes/verify-units";

export function runFrontendAndOptPasses(progPtr: usize, strictMem: bool, safeMem: bool, db: usize): i32 {
  elaborateProgram(progPtr);
  if (verifyDiProgram(progPtr) > 0) return 1;
  monomorphProgram(progPtr);
  macroExpandProgram(progPtr);
  deviceOutlineProgram(progPtr);
  genBitcodecProgram(progPtr);
  autodiffProgram(progPtr);
  inlineProgram(progPtr);
  checkProgram(progPtr);
  if (verifyOntologyProgram(progPtr) > 0) return 1;
  if (verifyUnitsProgram(progPtr) > 0) return 1;
  if (verifyHdlProgram(progPtr) > 0) return 1;
  verifyRequiresProgram(progPtr);
  if (parallelLowerProgram(progPtr) > 0) {
    verifyParallelDisjointness(progPtr);
  }
  asyncLowerProgram(progPtr);
  let effStrict: bool = strictMem || safeMem;
  let memErrs: i32 = verifyOwnershipProgramMode(progPtr, effStrict, safeMem, db);
  if (effStrict && memErrs > 0) return 2;
  if (safeMem && memErrs == 0) {
    insertSafeBoundsChecksProgram(progPtr);
  }
  constFoldProgram(progPtr);
  tensorFuseProgram(progPtr);
  egraphOptProgram(progPtr);
  gvnProgram(progPtr);
  sroaProgram(progPtr);
  arcProgram(progPtr);
  dceProgram(progPtr);
  return 0;
}

export function prepareProgramMode(inPath: usize, inLen: i32, strictMem: bool, safeMem: bool): usize {
  let progPtr: usize = loadEntryProgramGlr(inPath, inLen);
  if (runFrontendAndOptPasses(progPtr, strictMem, safeMem, 0) != 0) return 0;
  lowerProgramToIr(progPtr);
  dceProgram(progPtr);
  regallocProgram(progPtr);
  return progPtr;
}

export function prepareProgramStrict(inPath: usize, inLen: i32, strictMem: bool): usize {
  return prepareProgramMode(inPath, inLen, strictMem, false);
}

export function prepareProgram(inPath: usize, inLen: i32): usize {
  return prepareProgramMode(inPath, inLen, false, false);
}

let gPipelineQueryDb: usize = 0;
const PIPE_Q_COMPILE: i32 = 40001;

export function ensurePipelineQueryDb(): usize {
  if (gPipelineQueryDb == 0) {
    gPipelineQueryDb = queryNew(65536);
  }
  return gPipelineQueryDb;
}

export function prepareProgramIncremental(
  inPath: usize,
  inLen: i32,
  srcPtr: usize,
  srcLen: i32,
  strictMem: bool,
  safeMem: bool
): usize {
  let db: usize = ensurePipelineQueryDb();
  let key: i32 = queryContentKey(inPath, inLen);
  if (srcPtr != 0 && srcLen > 0) {
    querySetInput(db, key, srcPtr, srcLen, QUERY_DUR_LOW);
  }
  let hit: i32 = queryCheckMemo(db, PIPE_Q_COMPILE, key);
  if (hit >= 0) {
    return load<usize>(queryMemoValPtr(db, hit));
  }
  let m: i32 = queryBeginCompute(db, PIPE_Q_COMPILE, key);
  let progPtr: usize = prepareProgramMode(inPath, inLen, strictMem, safeMem);
  if (m >= 0) {
    let mark: usize = stdArenaMark();
    let buf: ptr<usize> = stdAlloc(8) as ptr<usize>;
    buf[0] = progPtr;
    queryEndCompute(db, m, buf as usize, 8);
    stdArenaReset(mark);
  }
  return progPtr;
}

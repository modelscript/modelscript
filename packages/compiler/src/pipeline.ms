// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Tier-1 compilation pass pipeline for all native/shader backends.
import { checkProgram } from "../stage0/checker";
import { elaborateProgram } from "../stage0/elaborate";
import { loadEntryProgramGlr } from "./loader";
import { arcProgram } from "./passes/arc";
import { autodiffProgram } from "./passes/autodiff";
import { constFoldProgram } from "./passes/const-fold";
import { dceProgram } from "./passes/dce";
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
import { verifyDiProgram } from "./passes/verify-di";
import { verifyOntologyProgram } from "./passes/verify-ontology";
import { verifyParallelDisjointness, verifyRequiresProgram } from "./passes/verify-requires";

export fn runFrontendAndOptPasses(progPtr: usize, strictMem: bool, safeMem: bool, db: usize): i32 {
  elaborateProgram(progPtr);
  if (verifyDiProgram(progPtr) > 0) return 1;
  monomorphProgram(progPtr);
  macroExpandProgram(progPtr);
  autodiffProgram(progPtr);
  inlineProgram(progPtr);
  checkProgram(progPtr);
  if (verifyOntologyProgram(progPtr) > 0) return 1;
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
  egraphOptProgram(progPtr);
  gvnProgram(progPtr);
  sroaProgram(progPtr);
  arcProgram(progPtr);
  dceProgram(progPtr);
  return 0;
}

export fn prepareProgramMode(inPath: usize, inLen: i32, strictMem: bool, safeMem: bool): usize {
  let progPtr: usize = loadEntryProgramGlr(inPath, inLen);
  if (runFrontendAndOptPasses(progPtr, strictMem, safeMem, 0) != 0) return 0;
  lowerProgramToIr(progPtr);
  dceProgram(progPtr);
  regallocProgram(progPtr);
  return progPtr;
}

export fn prepareProgramStrict(inPath: usize, inLen: i32, strictMem: bool): usize {
  return prepareProgramMode(inPath, inLen, strictMem, false);
}

export fn prepareProgram(inPath: usize, inLen: i32): usize {
  return prepareProgramMode(inPath, inLen, false, false);
}

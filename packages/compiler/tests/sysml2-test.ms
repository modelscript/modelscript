// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-End Parity & Verification Test for packages/compiler/languages/sysml2.

import { alloc, arenaInit, host_eprint, host_print } from "../stage0/arena";
import { CST_ERROR, CstArena, CstNode, cstNodePtr } from "../dsl/linear-cst";
import { StdBuf as Buf, stdBufDataPtr, stdBufLen, stdBufNew, diagBufCode, diagBufCount, diagBufNew } from "../std/text/buf";
import { VerifyLevel } from "../std/formal/verify-pipeline";
import { daeBuilderToModel, daeFormatCsv } from "../std/dae/dae-builder";
import { daeActiveVarCount, daeSolve, daeStructuralSimplify } from "../std/dae/dae-model";
import { daeEmitFmuXml } from "../std/dae/fmu";
import { sysmlGlrCountCstErrors, sysmlGlrParseArena } from "../languages/sysml2/glr-tables";
import { sysmlLoadOrBuildStdlib, sysmlLoadStdlibSource } from "../languages/sysml2/loader";
import {
  sysmlFinalizeTable,
  sysmlIndexArenaInto,
  sysmlIndexProgram,
  sysmlIntern,
  sysmlIsSubtype,
  sysmlLookupInScope,
  sysmlResolveName,
  sysmlSymArena,
  sysmlTableNewSized,
  SysmlTable,
} from "../languages/sysml2/indexer";
import { sysmlComputeSummary, sysmlImpliedSupertypeName, sysmlResolveFeatureChain, SysmlPkgSummary } from "../languages/sysml2/queries";
import { sysmlRunStaticLints } from "../languages/sysml2/lints";
import { sysmlRunExtendedLints } from "../languages/sysml2/lints-extended";
import { sysmlEmitSarifReport, sysmlVerifyContracts } from "../languages/sysml2/verify/contracts";
import { sysmlVerifyActivities, sysmlVerifyDecisionTables, sysmlVerifySafetyChc, sysmlVerifyStateMachines } from "../languages/sysml2/verify/behavior";
import { sysmlAnalyzeFaultTree, sysmlCertifyBarrierMargin, sysmlCheckIntervalMargin, sysmlCheckTrajectoryBounds, sysmlRunDseSweep } from "../languages/sysml2/verify/hybrid";
import { sysmlExportNuXmv, sysmlExportSmtLib } from "../languages/sysml2/verify/exporters";
import { sysmlExtractUnsatCore, sysmlFalsifyRequirements, sysmlSynthesizeBoundaryTests } from "../languages/sysml2/verify/falsification";
import { sysmlRunActionFuml, sysmlStepCoSim } from "../languages/sysml2/verify/cosim";
import { sysmlLowerToDae } from "../languages/sysml2/lower-dae";
import { sysmlToModelicaSource } from "../languages/sysml2/polyglot";
import {
  sysmlExportApiV2Commit,
  sysmlExportApiV2Elements,
  sysmlExportKparManifest,
  sysmlExportKparZip,
  sysmlExportSspManifest,
  sysmlExportSysmlx,
  sysmlExportXmi,
  sysmlImportKparZip,
  sysmlImportSysmlx,
} from "../languages/sysml2/interchange";
import { sysmlEvalAttr, sysmlEvalCalc, sysmlEvalMultiplicity, SysmlEvalVal } from "../languages/sysml2/evaluator";
import { sysmlFormalVerify } from "../languages/sysml2/verify/formal-bridge";
import { sysmlActivityCfa } from "../languages/sysml2/verify/activity-cfa";
import { sysmlProveRefinement, sysmlVerifyStl } from "../languages/sysml2/verify/advanced";
import { sysmlResolveVariations, sysmlExploreEventTrace } from "../languages/sysml2/variations";
import { sysmlSemanticDiff, sysmlTggSync } from "../languages/sysml2/diff";
import { sysmlExportSvg } from "../languages/sysml2/layout-svg";
import { sysmlWbAddPart, sysmlWbConnect, sysmlWbRename, sysmlWbRetype, sysmlWbUpdateAttr } from "../languages/sysml2/writeback";
import { sysmlViewBom, sysmlViewExpose, sysmlViewIcd, sysmlViewRtm } from "../languages/sysml2/views";
import { sysmlSpatialCheck, sysmlSpatialExportGltf, sysmlSpatialExportObj, sysmlSpatialMassProps } from "../languages/sysml2/spatial";
import { sysmlFormatSource } from "../languages/sysml2/formatter";
import { sysmlExportDot, sysmlExportMermaid, sysmlExportPlantUml } from "../languages/sysml2/diagram";
import {
  sysmlLspCodeLenses,
  sysmlLspCompletions,
  sysmlLspDefinitionOffset,
  sysmlLspDiagnostics,
  sysmlLspExtractDiagramJson,
  sysmlLspFormat,
  sysmlLspHover,
  sysmlLspInlayHints,
  sysmlLspReferences,
  sysmlLspRename,
  sysmlLspSemanticTokens,
  sysmlLspSessionMatches,
  sysmlLspWsAddDoc,
  sysmlLspWsDefinition,
  sysmlLspWsFinalize,
  sysmlLspWsReferences,
  sysmlLspWsRename,
  sysmlLspWsReset,
  sysmlLspWsSymbols,
} from "../languages/sysml2/lsp-service";

fn cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

fn fail(msg: ptr<u8>): i32 {
  host_eprint(msg as usize, cstrLen(msg as usize));
  return 1;
}

fn hasDiagCode(diagBufPtr: usize, targetCode: i32): bool {
  let n: i32 = diagBufCount(diagBufPtr);
  for (let i: i32 = 0; i < n; i += 1) {
    if (diagBufCode(diagBufPtr, i) == targetCode) return true;
  }
  return false;
}

@unsafe
fn bufContainsLit(bufPtr: usize, lit: ptr<u8>): bool {
  let dp: usize = stdBufDataPtr(bufPtr);
  let dl: i32 = stdBufLen(bufPtr);
  let lp: usize = lit as usize;
  let ll: i32 = cstrLen(lp);
  if (ll <= 0 || dl < ll) return false;
  for (let i: i32 = 0; i + ll <= dl; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < ll; j += 1) {
      if (load<u8>(dp + ((i + j) as usize)) != load<u8>(lp + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

@unsafe
export fn main(): i32 {
  arenaInit(64);

  // 1. Parse & Index Embedded KerML.sysml + SysML.sysml Stdlib
  let stdBuf: usize = sysmlLoadStdlibSource(0, 0);
  if (stdBufLen(stdBuf) <= 0) return fail("FAIL: could not load KerML.sysml/SysML.sysml\n" as ptr<u8>);
  let stdArena: usize = sysmlGlrParseArena(stdBufDataPtr(stdBuf), stdBufLen(stdBuf));
  if (sysmlGlrCountCstErrors(stdArena) != 0) return fail("FAIL: parse errors in KerML/SysML stdlib\n" as ptr<u8>);
  let stdTblPtr: usize = sysmlIndexProgram(stdArena, 1);
  let stdTbl: SysmlTable = changetype<SysmlTable>(stdTblPtr);
  if (stdTbl.symCount < 100) return fail("FAIL: expected >=100 stdlib symbols\n" as ptr<u8>);

  // 2. Verify O(1) TaxonomyIndex subtyping on KerML ScalarValues + SysML Parts
  let realId: i32 = sysmlResolveName(stdTblPtr, -1, sysmlIntern(stdTblPtr, "Real" as usize, 4));
  let dataValId: i32 = sysmlResolveName(stdTblPtr, -1, sysmlIntern(stdTblPtr, "DataValue" as usize, 9));
  if (realId < 0 || dataValId < 0 || !sysmlIsSubtype(stdTblPtr, realId, dataValId)) {
    return fail("FAIL: TaxonomyIndex Real :> DataValue failed\n" as ptr<u8>);
  }
  let partId: i32 = sysmlResolveName(stdTblPtr, -1, sysmlIntern(stdTblPtr, "Parts::Part" as usize, 11));
  let itemId: i32 = sysmlResolveName(stdTblPtr, -1, sysmlIntern(stdTblPtr, "Items::Item" as usize, 11));
  if (partId < 0 || itemId < 0 || !sysmlIsSubtype(stdTblPtr, partId, itemId)) {
    return fail("FAIL: TaxonomyIndex Part :> Item failed\n" as ptr<u8>);
  }

  // 3. Static Lints (1003, 1004, 2001, 2002, 3002, 3003, 3004, 4001)
  let lintModel: ptr<u8> = "
package badPkg {
  part def lowerDef {
    attribute BadAttr : Real = 5.0 [kg];
    attribute lengthVal : Length = 10.0 [kg];
    attribute dup : Real;
    attribute dup : Real;
    part arr : UndefinedType [5..2];
  }
  part def CycA :> CycB {}
  part def CycB :> CycA {}
  port def FuelPort {}
  port def DataPort {}
  part def Sys {
    port p1 : FuelPort;
    port p2 : DataPort;
    connect p1 to p2;
  }
}
" as ptr<u8>;
  let lintArena: usize = sysmlGlrParseArena(lintModel as usize, cstrLen(lintModel as usize));
  if (sysmlGlrCountCstErrors(lintArena) != 0) {
    let ca: CstArena = changetype<CstArena>(lintArena);
    for (let ei: i32 = 0; ei < ca.nodeCount; ei += 1) {
      let en: CstNode = changetype<CstNode>(cstNodePtr(lintArena, ei));
      if (en.kind == CST_ERROR) {
        host_eprint(ca.srcPtr + (en.start as usize), en.end - en.start);
        host_eprint("\n" as usize, 1);
      }
    }
    return fail("FAIL: lintModel parse error\n" as ptr<u8>);
  }
  let lintTbl: usize = sysmlIndexProgram(lintArena, 2);
  let diagB: usize = diagBufNew(0, 32);
  sysmlRunStaticLints(lintTbl, diagB);
  if (!hasDiagCode(diagB, 1003)) return fail("FAIL: expected 1003 definition-naming\n" as ptr<u8>);
  if (!hasDiagCode(diagB, 1004)) return fail("FAIL: expected 1004 usage-naming\n" as ptr<u8>);
  if (!hasDiagCode(diagB, 1005)) return fail("FAIL: expected 1005 package-naming\n" as ptr<u8>);
  if (!hasDiagCode(diagB, 2001)) return fail("FAIL: expected 2001 duplicate-member\n" as ptr<u8>);
  if (!hasDiagCode(diagB, 2002)) return fail("FAIL: expected 2002 symbol-not-found\n" as ptr<u8>);
  if (!hasDiagCode(diagB, 3002)) return fail("FAIL: expected 3002 incompatible-port-connection\n" as ptr<u8>);
  if (!hasDiagCode(diagB, 3003)) return fail("FAIL: expected 3003 dimensional-mismatch\n" as ptr<u8>);
  if (!hasDiagCode(diagB, 3004)) return fail("FAIL: expected 3004 invalid-multiplicity-bounds\n" as ptr<u8>);
  if (!hasDiagCode(diagB, 4001)) return fail("FAIL: expected 4001 circular-specialization\n" as ptr<u8>);

  // 3b. KerML Normative & Extended Lints (2005, 3001, 3004 redef, 4002, 4004, 4005 disjoint)
  let normModel: ptr<u8> = "
package NormSuite {
  private import MissingPkg::*;
  attribute def BaseT {}
  attribute def OtherT {}
  part def BaseContainer {
    attribute val : BaseT [1..2];
  }
  part def BadSubContainer :> BaseContainer {
    attribute badLit : Real = true;
    attribute val2 : OtherT [0..5] :>> val;
  }
  requirement def ConcreteReq {
    attribute limit : Real = 10.0;
    require constraint { limit <= 20.0; }
  }
  abstract requirement def BadAbsReq :> ConcreteReq {}
  requirement def CirReqA { satisfy CirReqB; }
  requirement def CirReqB { satisfy CirReqA; }
  classifier DisA {}
  classifier DisB disjoint from DisA {}
  classifier BadDisJoint :> DisA, DisB {}
}
" as ptr<u8>;
  let normArena: usize = sysmlGlrParseArena(normModel as usize, cstrLen(normModel as usize));
  if (sysmlGlrCountCstErrors(normArena) != 0) return fail("FAIL: normModel parse error\n" as ptr<u8>);
  let normTbl: usize = sysmlIndexProgram(normArena, 10);
  let normDiag: usize = diagBufNew(0, 32);
  sysmlRunStaticLints(normTbl, normDiag);
  if (!hasDiagCode(normDiag, 2005)) return fail("FAIL: expected 2005 unresolved-import\n" as ptr<u8>);
  if (!hasDiagCode(normDiag, 3001)) return fail("FAIL: expected 3001 type-mismatch/covariance\n" as ptr<u8>);
  if (!hasDiagCode(normDiag, 3004)) return fail("FAIL: expected 3004 redef multiplicity\n" as ptr<u8>);
  if (!hasDiagCode(normDiag, 4002)) return fail("FAIL: expected 4002 circular-satisfaction\n" as ptr<u8>);
  if (!hasDiagCode(normDiag, 4004)) return fail("FAIL: expected 4004 abstract-requirement-violation\n" as ptr<u8>);
  if (!hasDiagCode(normDiag, 4005)) return fail("FAIL: expected 4005 ontological-inconsistency\n" as ptr<u8>);

  // 4. Formal Verification (5001, 5002, 5007, 5008, 5010, 5014, 5015 + SARIF + Hybrid)
  let formalModel: ptr<u8> = "
package FormalSuite {
  part def UAV {
    attribute mass : Real = 120.0;
    assert constraint { mass <= 100.0; }
  }
  requirement def MaxMassReq {
    attribute limit : Real = 50.0;
    require constraint { limit > 60.0; }
  }
  requirement def ConflictReq {
    require constraint { x <= 10.0; }
    require constraint { x >= 20.0; }
  }
  state def ModeSM {
    state Idle;
    state Active;
    transition first Idle if temp >= 10.0 then Active;
    transition first Idle if temp <= 20.0 then Active;
  }
  state def DeadSM {
    state Ready;
    state Run;
    transition first Ready if speed > 5.0 then Run;
  }
  action def DecAct {
    decide branch;
    transition first branch if mode <= 0.0 then branch;
    transition first branch if mode <= 1.0 then branch;
    transition first branch if mode > 10.0 and mode < 5.0 then branch;
  }
}
" as ptr<u8>;
  let fArena: usize = sysmlGlrParseArena(formalModel as usize, cstrLen(formalModel as usize));
  let fTbl: usize = sysmlIndexProgram(fArena, 3);
  let fDiag: usize = diagBufNew(0, 32);
  sysmlVerifyContracts(fTbl, fDiag, VerifyLevel.Standard);
  sysmlVerifyStateMachines(fTbl, fDiag);
  sysmlVerifyActivities(fTbl, fDiag);
  sysmlVerifyDecisionTables(fTbl, fDiag);
  if (!hasDiagCode(fDiag, 5001)) return fail("FAIL: expected 5001 constraint-violated\n" as ptr<u8>);
  if (!hasDiagCode(fDiag, 5002)) return fail("FAIL: expected 5002 requirement-failed\n" as ptr<u8>);
  if (!hasDiagCode(fDiag, 5007)) return fail("FAIL: expected 5007 statemachine-nondeterministic\n" as ptr<u8>);
  if (!hasDiagCode(fDiag, 5008)) return fail("FAIL: expected 5008 statemachine-deadlock\n" as ptr<u8>);
  if (!hasDiagCode(fDiag, 5010)) return fail("FAIL: expected 5010 conflicting-requirements\n" as ptr<u8>);

  let sarifB: usize = sysmlEmitSarifReport(fDiag, "formal.sysml" as usize, 12);
  if (stdBufLen(sarifB) < 100) return fail("FAIL: SARIF report empty\n" as ptr<u8>);

  // Hybrid STL + interval margin + PSD barrier
  let tBuf: ptr<f64> = alloc(24) as ptr<f64>;
  let vBuf: ptr<f64> = alloc(24) as ptr<f64>;
  tBuf[0] = 0.0; tBuf[1] = 0.5; tBuf[2] = 1.0;
  vBuf[0] = 10.0; vBuf[1] = 12.0; vBuf[2] = 14.0;
  let mOut: ptr<f64> = alloc(8) as ptr<f64>;
  if (!sysmlCheckTrajectoryBounds(tBuf, vBuf, 3, 0.0, 20.0, 0.0, 1.0, mOut)) {
    return fail("FAIL: STL trajectory check failed\n" as ptr<u8>);
  }
  if (!sysmlCheckIntervalMargin(2.0, 8.0, 0.0, 10.0, mOut)) {
    return fail("FAIL: interval margin failed\n" as ptr<u8>);
  }
  let mat: ptr<f64> = alloc(32) as ptr<f64>;
  mat[0] = 2.0; mat[1] = 0.0; mat[2] = 0.0; mat[3] = 2.0;
  if (!sysmlCertifyBarrierMargin(mat, 2, 0.5)) {
    return fail("FAIL: PSD barrier check failed\n" as ptr<u8>);
  }

  // 4b. Stream 3 Deep Formal Verification (5005, 5011, 5012, 5013, NlsatSolver, CHC/Spacer 5016, DSE & FaultTree)
  let deepModel: ptr<u8> = "
package DeepVerify {
  action def Callee {
    assume constraint { p > 10.0; }
  }
  action def Caller {
    attribute p : Real = 2.0;
    perform callCallee : Callee;
  }
  action def UnsoundAct {
    first s1 then done;
    step s1;
    step deadSink;
  }
  action def InfLoopAct {
    loop {}
  }
  action def GapAct {
    decide d;
    transition first d if v <= 0.0 then d;
  }
  requirement def NlReq {
    require constraint { x * x <= 4.0; }
    require constraint { x * x >= 9.0; }
  }
  part def DsePart {
    attribute mass : Real = 25.0;
    assert constraint { mass <= 50.0; }
  }
}
" as ptr<u8>;
  let deepArena: usize = sysmlGlrParseArena(deepModel as usize, cstrLen(deepModel as usize));
  if (sysmlGlrCountCstErrors(deepArena) != 0) return fail("FAIL: deepModel parse error\n" as ptr<u8>);
  let deepTbl: usize = sysmlIndexProgram(deepArena, 11);
  let deepDiag: usize = diagBufNew(0, 32);
  sysmlVerifyContracts(deepTbl, deepDiag, VerifyLevel.Exhaustive);
  sysmlVerifyActivities(deepTbl, deepDiag);
  sysmlVerifyDecisionTables(deepTbl, deepDiag);
  if (!hasDiagCode(deepDiag, 5005)) return fail("FAIL: expected 5005 activity-soundness-violation\n" as ptr<u8>);
  if (!hasDiagCode(deepDiag, 5010)) return fail("FAIL: expected 5010 nlsat unsat\n" as ptr<u8>);
  if (!hasDiagCode(deepDiag, 5011)) return fail("FAIL: expected 5011 interprocedural-contract-violation\n" as ptr<u8>);
  if (!hasDiagCode(deepDiag, 5012)) return fail("FAIL: expected 5012 loop-non-terminating\n" as ptr<u8>);
  if (!hasDiagCode(deepDiag, 5013)) return fail("FAIL: expected 5013 decision-table-non-exhaustive\n" as ptr<u8>);

  let chcUnsafe: bool = sysmlVerifySafetyChc(0.0, 1.0, 5.0, deepDiag);
  if (chcUnsafe || !hasDiagCode(deepDiag, 5016)) return fail("FAIL: expected CHC 5016 unsafe verdict\n" as ptr<u8>);
  let safeDiag: usize = diagBufNew(0, 8);
  let chcSafe: bool = sysmlVerifySafetyChc(0.0, 0.0, 5.0, safeDiag);
  if (!chcSafe || hasDiagCode(safeDiag, 5016)) return fail("FAIL: expected CHC safe verdict\n" as ptr<u8>);

  let dseBest: ptr<f64> = alloc(8) as ptr<f64>;
  let feas: i32 = sysmlRunDseSweep(deepTbl, "mass" as usize, 4, 0.0, 100.0, 20, dseBest);
  let faults: i32 = sysmlAnalyzeFaultTree(deepTbl);
  if (feas <= 0 || faults < 0) return fail("FAIL: DSE sweep or fault tree failed\n" as ptr<u8>);

  // 5. DAE Lowering, Solve, FMU XML, & Modelica Polyglot Export
  let physModel: ptr<u8> = "
package Thermal {
  part def Heater {
    doc /* Thermal heater component */
    readonly attribute k : Real = 2.0;
    readonly attribute x : Real = 1.0;
    attribute y : Real = 0.0;
    constraint { y == k * x; }
  }
}
" as ptr<u8>;
  let pArena: usize = sysmlGlrParseArena(physModel as usize, cstrLen(physModel as usize));
  let pTbl: usize = sysmlIndexProgram(pArena, 4);
  let bp: usize = sysmlLowerToDae(pTbl, "Heater" as usize, 6);
  let mPtr: usize = daeBuilderToModel(bp);
  daeStructuralSimplify(mPtr);
  let nVars: i32 = daeActiveVarCount(mPtr);
  let outStates: ptr<f64> = alloc(16 * 64 * 8) as ptr<f64>;
  let rc: i32 = daeSolve(mPtr, 1.0, 10, outStates);
  if (rc < 0) return fail("FAIL: daeSolve failed on Heater\n" as ptr<u8>);
  let fmuB: usize = daeEmitFmuXml(bp, "{sysml-test}" as usize, 12);
  if (stdBufLen(fmuB) < 100) return fail("FAIL: FMU XML empty\n" as ptr<u8>);
  let moB: usize = sysmlToModelicaSource(pTbl);
  if (stdBufLen(moB) < 40) return fail("FAIL: Modelica export empty\n" as ptr<u8>);

  // 6. .sysmlx JSON-LD Roundtrip, SSP, & LSP Services
  let sysmlxB: usize = sysmlExportSysmlx(pTbl);
  if (stdBufLen(sysmlxB) < 50) return fail("FAIL: sysmlx export empty\n" as ptr<u8>);
  let reimportedB: usize = sysmlImportSysmlx(stdBufDataPtr(sysmlxB), stdBufLen(sysmlxB));
  if (stdBufLen(reimportedB) < 20) return fail("FAIL: sysmlx import empty\n" as ptr<u8>);
  let sspB: usize = sysmlExportSspManifest(pTbl);
  if (stdBufLen(sspB) < 50) return fail("FAIL: SSP export empty\n" as ptr<u8>);

  let lspDiag: usize = sysmlLspDiagnostics(physModel as usize, cstrLen(physModel as usize));
  let lspHov: usize = sysmlLspHover(physModel as usize, cstrLen(physModel as usize), 28);
  let lspDia: usize = sysmlLspExtractDiagramJson(physModel as usize, cstrLen(physModel as usize));
  let lspLens: usize = sysmlLspCodeLenses(physModel as usize, cstrLen(physModel as usize));
  let lspFmt: usize = sysmlLspFormat(physModel as usize, cstrLen(physModel as usize));
  if (stdBufLen(lspDiag) < 2 || stdBufLen(lspHov) < 10 || stdBufLen(lspDia) < 20 || stdBufLen(lspLens) < 10 || stdBufLen(lspFmt) < 40) {
    return fail("FAIL: LSP outputs unexpected\n" as ptr<u8>);
  }

  // 7. Track 1-4 Coverage: Multi-Arena Indexer, Extended Lints, XMI/KPAR/Formatter/Diagrams, & SMT-LIB/nuXmv/Falsify/CoSim
  let mA: ptr<u8> = "package PkgA { port def P { out x : Real; } }" as ptr<u8>;
  let mB: ptr<u8> = "package PkgB { part def B { port p1 : P; } }" as ptr<u8>;
  let aA: usize = sysmlGlrParseArena(mA as usize, cstrLen(mA as usize));
  let aB: usize = sysmlGlrParseArena(mB as usize, cstrLen(mB as usize));
  let mTp: usize = sysmlTableNewSized(aA, 256);
  sysmlIndexArenaInto(mTp, aA, 1);
  sysmlIndexArenaInto(mTp, aB, 2);
  sysmlFinalizeTable(mTp);
  let sA: i32 = sysmlResolveName(mTp, -1, sysmlIntern(mTp, "PkgA" as usize, 4));
  let sB: i32 = sysmlResolveName(mTp, -1, sysmlIntern(mTp, "PkgB" as usize, 4));
  if (sA < 0 || sB < 0 || sysmlSymArena(mTp, sA) != aA || sysmlSymArena(mTp, sB) != aB) {
    return fail("FAIL: multi-arena sysmlSymArena mismatch\n" as ptr<u8>);
  }

  let extSrc: ptr<u8> = "
package ExtCheck {
  import PkgA::*;
  part def A1 { attribute badDim = 1.0 [m] + 2.0 [kg]; }
  part def <'S1'> C1;
  part def <'S1'> C2;
}
" as ptr<u8>;
  let extA: usize = sysmlGlrParseArena(extSrc as usize, cstrLen(extSrc as usize));
  let extTp: usize = sysmlIndexProgram(extA, 7);
  let extD: usize = diagBufNew(0, 32);
  sysmlRunExtendedLints(extTp, extD);
  if (!hasDiagCode(extD, 3008) || !hasDiagCode(extD, 2011) || !hasDiagCode(extD, 2012)) {
    return fail("FAIL: expected 3008, 2011, 2012 from sysmlRunExtendedLints\n" as ptr<u8>);
  }

  let xmiB: usize = sysmlExportXmi(pTbl);
  let kparB: usize = sysmlExportKparManifest(pTbl);
  let fmtB: usize = sysmlFormatSource(extSrc as usize, cstrLen(extSrc as usize), 2);
  let merB: usize = sysmlExportMermaid(pTbl);
  let puB: usize = sysmlExportPlantUml(pTbl);
  let dotB: usize = sysmlExportDot(pTbl);
  if (stdBufLen(xmiB) < 80 || stdBufLen(kparB) < 40 || stdBufLen(fmtB) < 40 || stdBufLen(merB) < 20 || stdBufLen(puB) < 20 || stdBufLen(dotB) < 20) {
    return fail("FAIL: XMI/KPAR/Formatter/Diagram export failed\n" as ptr<u8>);
  }

  let falSrc: ptr<u8> = "
package VerifySuite {
  part def Controller {
    attribute x : Real = 1.0;
    require constraint { x <= 5.0; }
    require constraint { x >= 10.0; }
    require constraint { x >= 200.0; }
  }
  action def StepFn {
    in a : Real;
    out y : Real;
    assign y := a + 1.0;
  }
}
" as ptr<u8>;
  let falA: usize = sysmlGlrParseArena(falSrc as usize, cstrLen(falSrc as usize));
  let falTp: usize = sysmlIndexProgram(falA, 8);
  let smtB: usize = sysmlExportSmtLib(falTp);
  let nuxB: usize = sysmlExportNuXmv(falTp);
  let bndB: usize = sysmlSynthesizeBoundaryTests(falTp);
  let coreB: usize = sysmlExtractUnsatCore(falTp);
  let falD: usize = diagBufNew(0, 32);
  let falCnt: i32 = sysmlFalsifyRequirements(falTp, falD);
  let traceB: usize = sysmlStepCoSim(pTbl, 0.0, 0.2, 0.1);
  if (stdBufLen(smtB) < 30 || stdBufLen(nuxB) < 30 || stdBufLen(bndB) < 10 || stdBufLen(coreB) < 15 || falCnt <= 0 || stdBufLen(traceB) < 15) {
    return fail("FAIL: Track 4 exporters/falsify/unsat/cosim check failed\n" as ptr<u8>);
  }

  // 8. SOTA Priorities 1-3: Leading-Dot Floats, Imports/Feature Chains/Implied Supertypes, 7-Base SI Algebra, Normative Lints, & LSP
  let sotaFloatSrc: ptr<u8> = "package FloatCheck { attribute f1 : Real = .6; attribute f2 : Real = .5e-2; }" as ptr<u8>;
  let flA: usize = sysmlGlrParseArena(sotaFloatSrc as usize, cstrLen(sotaFloatSrc as usize));
  if (sysmlGlrCountCstErrors(flA) != 0) return fail("FAIL: leading-dot float parse error\n" as ptr<u8>);

  let impSrc: ptr<u8> = "
package CoreLib {
  package InnerTypes {
    attribute def FuelSpec;
  }
  public import InnerTypes::*;
}
package ConsumerPkg {
  import CoreLib::*;
  part def EngineBase {
    attribute mass : Mass = 100.0 [kg];
  }
  part def Engine :> EngineBase {
    attribute thrust = 2.0 [m/s2];
  }
  part def Vehicle {
    part engine : Engine;
  }
  part vehicle : Vehicle;
}
" as ptr<u8>;
  let impA: usize = sysmlGlrParseArena(impSrc as usize, cstrLen(impSrc as usize));
  if (sysmlGlrCountCstErrors(impA) != 0) return fail("FAIL: impSrc parse error\n" as ptr<u8>);
  let impTp: usize = sysmlIndexProgram(impA, 9);
  let consSym: i32 = sysmlResolveName(impTp, -1, sysmlIntern(impTp, "ConsumerPkg" as usize, 11));
  let fuelSym: i32 = sysmlResolveName(impTp, consSym, sysmlIntern(impTp, "FuelSpec" as usize, 8));
  if (fuelSym < 0) return fail("FAIL: public import re-export resolution failed\n" as ptr<u8>);

  let chainSym: i32 = sysmlResolveFeatureChain(impTp, consSym, "vehicle.engine.mass" as usize, 19);
  if (chainSym < 0) return fail("FAIL: inherited feature chain resolution failed\n" as ptr<u8>);

  let vehSym: i32 = sysmlResolveName(impTp, consSym, sysmlIntern(impTp, "vehicle" as usize, 7));
  let supLenBox: ptr<i32> = alloc(4) as ptr<i32>;
  let supPtr: usize = sysmlImpliedSupertypeName(impTp, vehSym, supLenBox);
  if (supPtr == 0 || supLenBox[0] != 11) return fail("FAIL: implied supertype Parts::Part missing\n" as ptr<u8>);

  // 7-base SI dimensional propagation (valid kinematic identity vs incommensurable expressions & bindings)
  let dimOkSrc: ptr<u8> = "
package DimOk {
  part def Kin {
    attribute v2 = (10.0 [m/s]) ** 2 + 2.0 [m/s2] * 5.0 [m];
  }
}
" as ptr<u8>;
  let dimOkA: usize = sysmlGlrParseArena(dimOkSrc as usize, cstrLen(dimOkSrc as usize));
  let dimOkTp: usize = sysmlIndexProgram(dimOkA, 10);
  let dimOkD: usize = diagBufNew(0, 16);
  sysmlRunExtendedLints(dimOkTp, dimOkD);
  if (hasDiagCode(dimOkD, 3008)) return fail("FAIL: unexpected 3008 on valid kinematic SI formula\n" as ptr<u8>);

  let normBadSrc: ptr<u8> = "
package NormBad {
  attribute def Real;
  port def P1;
  port def P2;
  part def BaseP { part sub [2..4]; }
  part def SubP :> BaseP { part :>> sub [1..6]; }
  part def SelfSpec :> SelfSpec {}
  in part def BadDirDef {}
  attribute def BadAttrDef { part nestedPart; }
  part def Host {
    attribute badKin = (10.0 [m/s]) ** 2 + 5.0 [kg];
    attribute badArea : Area = 2.0 [m] * 3.0 [s];
    part badPart : P1;
    part badMult [5..2];
    port pA : P1;
    port pB : P2;
    connect pA to pB;
  }
}
" as ptr<u8>;
  let normA: usize = sysmlGlrParseArena(normBadSrc as usize, cstrLen(normBadSrc as usize));
  if (sysmlGlrCountCstErrors(normA) != 0) return fail("FAIL: normBadSrc parse error\n" as ptr<u8>);
  let normTp: usize = sysmlIndexProgram(normA, 11);
  let normD: usize = diagBufNew(0, 64);
  sysmlRunExtendedLints(normTp, normD);
  if (
    !hasDiagCode(normD, 3008) ||
    !hasDiagCode(normD, 3012) ||
    !hasDiagCode(normD, 3013) ||
    !hasDiagCode(normD, 3015) ||
    !hasDiagCode(normD, 4012) ||
    !hasDiagCode(normD, 4013) ||
    !hasDiagCode(normD, 4014) ||
    !hasDiagCode(normD, 4015)
  ) {
    return fail("FAIL: missing expected normative/SI diagnostic in Section 8\n" as ptr<u8>);
  }

  // Interactive LSP: dot-completion, type completion, references, rename, & enhanced hover
  let lspCompSrc: ptr<u8> = "package LspDemo { part def Engine { attribute mass : Mass = 5.0 [kg]; } part def Car { part engine : Engine; } part car : Car; ref x = car." as ptr<u8>;
  let dotComp: usize = sysmlLspCompletions(lspCompSrc as usize, cstrLen(lspCompSrc as usize), cstrLen(lspCompSrc as usize));
  if (!bufContainsLit(dotComp, "engine" as ptr<u8>)) return fail("FAIL: LSP dot-completion missing 'engine'\n" as ptr<u8>);

  let colonSrc: ptr<u8> = "package LspDemo { part def Engine { attribute mass : Mass = 5.0 [kg]; } part e : " as ptr<u8>;
  let typComp: usize = sysmlLspCompletions(colonSrc as usize, cstrLen(colonSrc as usize), cstrLen(colonSrc as usize));
  if (!bufContainsLit(typComp, "Engine" as ptr<u8>)) return fail("FAIL: LSP ':' completion missing 'Engine'\n" as ptr<u8>);

  let refSrc: ptr<u8> = "package RefDemo { part def Engine { attribute rpm : Real; } part e : Engine; }" as ptr<u8>;
  let refJson: usize = sysmlLspReferences(refSrc as usize, cstrLen(refSrc as usize), 29);
  let renJson: usize = sysmlLspRename(refSrc as usize, cstrLen(refSrc as usize), 29, "Motor" as usize, 5);
  let engHov: usize = sysmlLspHover(refSrc as usize, cstrLen(refSrc as usize), 68);
  if (!bufContainsLit(refJson, "decl" as ptr<u8>) || !bufContainsLit(refJson, "ref" as ptr<u8>)) {
    return fail("FAIL: LSP references missing decl/ref\n" as ptr<u8>);
  }
  if (!bufContainsLit(renJson, "newText" as ptr<u8>) || !bufContainsLit(renJson, "Motor" as ptr<u8>)) {
    return fail("FAIL: LSP rename missing Motor\n" as ptr<u8>);
  }
  if (!bufContainsLit(engHov, "implies" as ptr<u8>)) {
    return fail("FAIL: LSP hover missing implied supertype\n" as ptr<u8>);
  }

  // 9. Parallel Tracks 1-3: O(1) Imports, Evaluator + Inlay Hints + Cached LSP + .kpar ZIP + API v2, Formal/CFA/Writeback/Views/Spatial
  // 9a. Track 1: O(1) multi-package wildcard, recursive (`::**`), public re-export, & private isolation
  let mImpSrc: ptr<u8> = "
package PrivBase {
  attribute def SecretSpec;
}
package MidLib {
  package Deep {
    part def Sensor;
  }
  private import PrivBase::*;
  public import Deep::*;
}
package OuterConsumer {
  import MidLib::**;
}
" as ptr<u8>;
  let mImpA: usize = sysmlGlrParseArena(mImpSrc as usize, cstrLen(mImpSrc as usize));
  if (sysmlGlrCountCstErrors(mImpA) != 0) return fail("FAIL: mImpSrc parse error\n" as ptr<u8>);
  let mImpTp: usize = sysmlIndexProgram(mImpA, 12);
  let outConsSym: i32 = sysmlResolveName(mImpTp, -1, sysmlIntern(mImpTp, "OuterConsumer" as usize, 13));
  let sensSym: i32 = sysmlLookupInScope(mImpTp, outConsSym, sysmlIntern(mImpTp, "Sensor" as usize, 6));
  let secSym: i32 = sysmlLookupInScope(mImpTp, outConsSym, sysmlIntern(mImpTp, "SecretSpec" as usize, 10));
  if (sensSym < 0 || secSym >= 0) return fail("FAIL: O(1) import recursive/private semantics check failed\n" as ptr<u8>);

  // 9b. Track 2: Evaluator (SI conversion, calc, multiplicity), Inlay Hints, Cached LSP, .kpar ZIP, & API v2
  let evalSrc: ptr<u8> = "
package EvalPkg {
  attribute nWheels : Integer = 4;
  attribute distM : Real = 2.5 [km] + 500.0 [m];
  attribute wheelMult : Part [1..nWheels];
  calc def ForceCalc { in m : Real; in a : Real; return : Real = m * a; }
}
" as ptr<u8>;
  let evalA: usize = sysmlGlrParseArena(evalSrc as usize, cstrLen(evalSrc as usize));
  if (sysmlGlrCountCstErrors(evalA) != 0) return fail("FAIL: evalSrc parse error\n" as ptr<u8>);
  let evalTp: usize = sysmlIndexProgram(evalA, 13);
  let evalPkgSym: i32 = sysmlResolveName(evalTp, -1, sysmlIntern(evalTp, "EvalPkg" as usize, 7));
  let distSym: i32 = sysmlResolveName(evalTp, evalPkgSym, sysmlIntern(evalTp, "distM" as usize, 5));
  let multSym: i32 = sysmlResolveName(evalTp, evalPkgSym, sysmlIntern(evalTp, "wheelMult" as usize, 9));
  let forceSym: i32 = sysmlResolveName(evalTp, evalPkgSym, sysmlIntern(evalTp, "ForceCalc" as usize, 9));

  let evBox: usize = alloc(sizeof(SysmlEvalVal));
  let ev: SysmlEvalVal = changetype<SysmlEvalVal>(evBox);
  if (sysmlEvalAttr(evalTp as ptr<SysmlTable>, distSym, evBox as ptr<SysmlEvalVal>) == 0) {
    return fail("FAIL: sysmlEvalAttr distM failed\n" as ptr<u8>);
  }
  if (ev.val < 2999.9 || ev.val > 3000.1) return fail("FAIL: sysmlEvalAttr SI conversion 2.5km + 500m != 3000\n" as ptr<u8>);

  let loBox: ptr<i32> = alloc(4) as ptr<i32>;
  let hiBox: ptr<i32> = alloc(4) as ptr<i32>;
  if (sysmlEvalMultiplicity(evalTp as ptr<SysmlTable>, multSym, loBox, hiBox) == 0 || loBox[0] != 1 || hiBox[0] != 4) {
    return fail("FAIL: sysmlEvalMultiplicity [1..nWheels] failed\n" as ptr<u8>);
  }

  let calcArgs: ptr<f64> = alloc(16) as ptr<f64>;
  calcArgs[0] = 20.0;
  calcArgs[1] = 9.81;
  if (sysmlEvalCalc(evalTp as ptr<SysmlTable>, forceSym, calcArgs, 2, evBox as ptr<SysmlEvalVal>) == 0 || ev.val < 196.19 || ev.val > 196.21) {
    return fail("FAIL: sysmlEvalCalc ForceCalc failed\n" as ptr<u8>);
  }

  let hintOut: usize = stdBufNew(512);
  let hintCnt: i32 = sysmlLspInlayHints(evalSrc, cstrLen(evalSrc as usize), hintOut as ptr<Buf>);
  if (hintCnt <= 0 || !bufContainsLit(hintOut, "3000 [m]" as ptr<u8>)) {
    return fail("FAIL: sysmlLspInlayHints missing 3000 [m]\n" as ptr<u8>);
  }
  if (sysmlLspSessionMatches(evalSrc as usize, cstrLen(evalSrc as usize)) == 0) {
    return fail("FAIL: sysmlLspSessionMatches did not cache evalSrc\n" as ptr<u8>);
  }

  let zipOut: usize = stdBufNew(2048);
  let zLen: i32 = sysmlExportKparZip(evalSrc, cstrLen(evalSrc as usize), "EvalProj" as ptr<u8>, 8, zipOut as ptr<Buf>);
  let rtSrc: usize = stdBufNew(1024);
  let rtMeta: usize = stdBufNew(512);
  let rtCnt: i32 = sysmlImportKparZip(stdBufDataPtr(zipOut) as ptr<u8>, zLen, rtSrc as ptr<Buf>, rtMeta as ptr<Buf>);
  if (zLen <= 64 || rtCnt <= 0 || !bufContainsLit(rtSrc, "ForceCalc" as ptr<u8>) || !bufContainsLit(rtMeta, "SHA256" as ptr<u8>)) {
    return fail("FAIL: .kpar binary ZIP round-trip failed\n" as ptr<u8>);
  }
  let apiElems: usize = stdBufNew(1024);
  let apiCommit: usize = stdBufNew(1024);
  let nElems: i32 = sysmlExportApiV2Elements(evalTp as ptr<SysmlTable>, apiElems as ptr<Buf>);
  let nCom: i32 = sysmlExportApiV2Commit(evalTp as ptr<SysmlTable>, "proj-9" as ptr<u8>, 6, apiCommit as ptr<Buf>);
  if (nElems <= 0 || nCom <= 0 || !bufContainsLit(apiCommit, "Commit" as ptr<u8>) || !bufContainsLit(apiCommit, "DataVersion" as ptr<u8>)) {
    return fail("FAIL: OMG API v2 export failed\n" as ptr<u8>);
  }

  // 9c. Track 3: Formal Bridge, Activity CFA, Transactional Writeback, Views, & Spatial
  let fbSrc: ptr<u8> = "
package FormalSuite {
  requirement def BudgetReq {
    attribute x : Real;
    assume constraint { x >= 5.0; }
    require constraint { x <= 20.0; }
  }
  requirement def ImpossibleReq {
    attribute y : Real;
    assume constraint { y >= 100.0; }
    require constraint { y <= 10.0; }
  }
}
" as ptr<u8>;
  let fbA: usize = sysmlGlrParseArena(fbSrc as usize, cstrLen(fbSrc as usize));
  let fbTp: usize = sysmlIndexProgram(fbA, 14);
  let fbOut: usize = stdBufNew(1024);
  let fbRc: i32 = sysmlFormalVerify(fbTp as ptr<SysmlTable>, fbOut as ptr<Buf>);
  if (fbRc < 0 || !bufContainsLit(fbOut, "verdicts" as ptr<u8>)) {
    return fail("FAIL: sysmlFormalVerify failed\n" as ptr<u8>);
  }

  let cfaSrc: ptr<u8> = "
package CfaSuite {
  action def MissionPlan {
    in cmd : Real;
    out telemetry : Real;
    first start then runA;
    action runA;
    action deadStep;
    first runA then done;
  }
}
" as ptr<u8>;
  let cfaA: usize = sysmlGlrParseArena(cfaSrc as usize, cstrLen(cfaSrc as usize));
  let cfaTp: usize = sysmlIndexProgram(cfaA, 15);
  let cfaOut: usize = stdBufNew(1024);
  let cfaRc: i32 = sysmlActivityCfa(cfaTp as ptr<SysmlTable>, cfaOut as ptr<Buf>);
  if (cfaRc < 0 || !bufContainsLit(cfaOut, "activities" as ptr<u8>)) {
    return fail("FAIL: sysmlActivityCfa failed\n" as ptr<u8>);
  }

  let wbSrc: ptr<u8> = "
package WbDemo {
  // preserve comment
  part def Chassis {
    attribute mass : Real = 100.0;
    port pIn;
    port pOut;
  }
  part ch : Chassis;
}
" as ptr<u8>;
  let wbOut1: usize = stdBufNew(1024);
  let wbOut2: usize = stdBufNew(1024);
  let wbOut3: usize = stdBufNew(1024);
  let wbOut4: usize = stdBufNew(1024);
  let wbOut5: usize = stdBufNew(1024);
  let r1: i32 = sysmlWbAddPart(wbSrc, cstrLen(wbSrc as usize), "WbDemo" as ptr<u8>, 6, "wheel" as ptr<u8>, 5, "Chassis" as ptr<u8>, 7, wbOut1 as ptr<Buf>);
  let r2: i32 = sysmlWbRename(stdBufDataPtr(wbOut1) as ptr<u8>, stdBufLen(wbOut1), "ch" as ptr<u8>, 2, "frame" as ptr<u8>, 5, wbOut2 as ptr<Buf>);
  let r3: i32 = sysmlWbRetype(stdBufDataPtr(wbOut2) as ptr<u8>, stdBufLen(wbOut2), "mass" as ptr<u8>, 4, "Mass" as ptr<u8>, 4, wbOut3 as ptr<Buf>);
  let r4: i32 = sysmlWbConnect(stdBufDataPtr(wbOut3) as ptr<u8>, stdBufLen(wbOut3), "Chassis" as ptr<u8>, 7, "pOut" as ptr<u8>, 4, "pIn" as ptr<u8>, 3, wbOut4 as ptr<Buf>);
  let r5: i32 = sysmlWbUpdateAttr(stdBufDataPtr(wbOut4) as ptr<u8>, stdBufLen(wbOut4), "mass" as ptr<u8>, 4, "250.0" as ptr<u8>, 5, wbOut5 as ptr<Buf>);
  let wbReA: usize = sysmlGlrParseArena(stdBufDataPtr(wbOut5), stdBufLen(wbOut5));
  if (r1 != 0 || r2 != 0 || r3 != 0 || r4 != 0 || r5 != 0 || !bufContainsLit(wbOut5, "preserve comment" as ptr<u8>) || sysmlGlrCountCstErrors(wbReA) != 0) {
    return fail("FAIL: writeback lossless round-trip failed\n" as ptr<u8>);
  }

  let vwSrc: ptr<u8> = "
package ViewSuite {
  port def PwrPort;
  requirement def MassReq;
  part def Thruster {
    attribute mass : Real = 25.0;
    port pwr : PwrPort;
  }
  part def Stage {
    part engine : Thruster [2];
    port bus : PwrPort;
    connect bus to engine.pwr;
    satisfy MassReq by engine;
  }
}
" as ptr<u8>;
  let vwA: usize = sysmlGlrParseArena(vwSrc as usize, cstrLen(vwSrc as usize));
  let vwTp: usize = sysmlIndexProgram(vwA, 16);
  let bomJson: usize = stdBufNew(512);
  let bomCsv: usize = stdBufNew(512);
  let rtmJson: usize = stdBufNew(512);
  let icdJson: usize = stdBufNew(512);
  sysmlViewBom(vwTp as ptr<SysmlTable>, 0, bomJson as ptr<Buf>);
  sysmlViewBom(vwTp as ptr<SysmlTable>, 1, bomCsv as ptr<Buf>);
  sysmlViewRtm(vwTp as ptr<SysmlTable>, 0, rtmJson as ptr<Buf>);
  sysmlViewIcd(vwTp as ptr<SysmlTable>, 0, icdJson as ptr<Buf>);
  if (!bufContainsLit(bomJson, "Thruster" as ptr<u8>) || !bufContainsLit(bomCsv, "," as ptr<u8>) || !bufContainsLit(rtmJson, "MassReq" as ptr<u8>) || !bufContainsLit(icdJson, "PwrPort" as ptr<u8>)) {
    return fail("FAIL: views BOM/RTM/ICD check failed\n" as ptr<u8>);
  }

  let spSrc: ptr<u8> = "
package SpatialSuite {
  part def Box;
  part def Cylinder;
  part b1 : Box {
    attribute length : Real = 2.0;
    attribute width : Real = 1.0;
    attribute height : Real = 1.0;
    attribute mass : Real = 10.0;
  }
  part b2 : Box {
    attribute length : Real = 2.0;
    attribute width : Real = 1.0;
    attribute height : Real = 1.0;
    attribute tx : Real = 5.0;
    attribute mass : Real = 10.0;
  }
  part c1 : Cylinder {
    attribute radius : Real = 0.5;
    attribute height : Real = 2.0;
    attribute ty : Real = 4.0;
    attribute mass : Real = 5.0;
  }
}
" as ptr<u8>;
  let spA: usize = sysmlGlrParseArena(spSrc as usize, cstrLen(spSrc as usize));
  let spTp: usize = sysmlIndexProgram(spA, 17);
  let spChk: usize = stdBufNew(512);
  let spMass: usize = stdBufNew(512);
  let spObj: usize = stdBufNew(1024);
  let spGltf: usize = stdBufNew(1024);
  let s1: i32 = sysmlSpatialCheck(spTp as ptr<SysmlTable>, spChk as ptr<Buf>);
  let s2: i32 = sysmlSpatialMassProps(spTp as ptr<SysmlTable>, spMass as ptr<Buf>);
  let s3: i32 = sysmlSpatialExportObj(spTp as ptr<SysmlTable>, spObj as ptr<Buf>);
  let s4: i32 = sysmlSpatialExportGltf(spTp as ptr<SysmlTable>, spGltf as ptr<Buf>);
  if (s1 < 0 || s2 < 0 || s3 < 0 || s4 < 0 || !bufContainsLit(spChk, "minClearance" as ptr<u8>) || !bufContainsLit(spMass, "totalMassKg" as ptr<u8>) || !bufContainsLit(spObj, "v " as ptr<u8>) || !bufContainsLit(spGltf, "asset" as ptr<u8>)) {
    return fail("FAIL: spatial CAD/mass/OBJ/glTF check failed\n" as ptr<u8>);
  }

  // 10. Multi-file Workspace LSP & Semantic Tokens, Variations/Diff/TGG/STL/Refinement/SVG, & OMG Conformance
  // 10a. Track 1: Multi-document Workspace Symbols + Semantic Tokens
  sysmlLspWsReset();
  let wsDoc1: ptr<u8> = "package Propulsion { part def Thruster { attribute thrust : Real = 100.0; } }" as ptr<u8>;
  let wsDoc2: ptr<u8> = "package Avionics { part def FlightComputer; }" as ptr<u8>;
  let d0: i32 = sysmlLspWsAddDoc("file:///prop.sysml" as usize, 18, wsDoc1 as usize, cstrLen(wsDoc1 as usize));
  let d1: i32 = sysmlLspWsAddDoc("file:///avio.sysml" as usize, 18, wsDoc2 as usize, cstrLen(wsDoc2 as usize));
  let wsCnt: i32 = sysmlLspWsFinalize();
  let wsSymOut: usize = stdBufNew(512);
  let symMatches: i32 = sysmlLspWsSymbols("flight" as usize, 6, wsSymOut as ptr<Buf>);
  let tokOut: usize = stdBufNew(512);
  let tokCnt: i32 = sysmlLspSemanticTokens(wsDoc1 as usize, cstrLen(wsDoc1 as usize), tokOut as ptr<Buf>);
  if (d0 != 0 || d1 != 1 || wsCnt < 4 || symMatches <= 0 || !bufContainsLit(wsSymOut, "FlightComputer" as ptr<u8>) || tokCnt <= 0) {
    return fail("FAIL: Section 10a workspace symbols / semantic tokens failed\n" as ptr<u8>);
  }

  // 10b. Track 2: Variations, Event Trace, Semantic Diff & TGG Sync, STL, Refinement, & SVG
  let varSrc: ptr<u8> = "
package VarSuite {
  variation part def EngineChoice {
    variant part v6;
    variant part ev;
  }
  state def Mode {
    state Idle;
    state Active;
    state Fault;
    transition first Idle then Active;
  }
}
" as ptr<u8>;
  let varA: usize = sysmlGlrParseArena(varSrc as usize, cstrLen(varSrc as usize));
  let varTp: usize = sysmlIndexProgram(varA, 18);
  let varOut: usize = stdBufNew(512);
  let trOut: usize = stdBufNew(512);
  let nCfg: i32 = sysmlResolveVariations(varTp as ptr<SysmlTable>, varOut as ptr<Buf>);
  let nTr: i32 = sysmlExploreEventTrace(varTp as ptr<SysmlTable>, 8, trOut as ptr<Buf>);
  if (nCfg <= 0 || nTr <= 0 || !bufContainsLit(varOut, "SAT" as ptr<u8>) || !bufContainsLit(trOut, "deadEnds" as ptr<u8>)) {
    return fail("FAIL: Section 10b variations / eventTrace failed\n" as ptr<u8>);
  }

  let modASrc: ptr<u8> = "package Mod { part def Rover { attribute mass : Real = 10.0; } part def OldOnly; }" as ptr<u8>;
  let modBSrc: ptr<u8> = "package Mod { part def Rover { attribute mass : Integer = 10; } part def NewOnly; }" as ptr<u8>;
  let modATp: usize = sysmlIndexProgram(sysmlGlrParseArena(modASrc as usize, cstrLen(modASrc as usize)), 19);
  let modBTp: usize = sysmlIndexProgram(sysmlGlrParseArena(modBSrc as usize, cstrLen(modBSrc as usize)), 20);
  let diffOut: usize = stdBufNew(1024);
  let tggOut: usize = stdBufNew(1024);
  let nDiff: i32 = sysmlSemanticDiff(modATp as ptr<SysmlTable>, modBTp as ptr<SysmlTable>, diffOut as ptr<Buf>);
  let nTgg: i32 = sysmlTggSync(modATp as ptr<SysmlTable>, modBTp as ptr<SysmlTable>, tggOut as ptr<Buf>);
  if (nDiff <= 0 || nTgg <= 0 || !bufContainsLit(diffOut, "OldOnly" as ptr<u8>) || !bufContainsLit(tggOut, "correspondences" as ptr<u8>)) {
    return fail("FAIL: Section 10b diff / tggSync failed\n" as ptr<u8>);
  }

  let advSrc: ptr<u8> = "
package AdvVerify {
  part def Tank {
    attribute x : Real = 10.0;
    requirement def BaseReq {
      attribute v : Real;
      assume constraint { v >= 0.0; }
      require constraint { v <= 50.0; }
    }
    requirement def GoodSub :> BaseReq {
      attribute v : Real;
      assume constraint { v >= 0.0; }
      require constraint { v <= 30.0; }
    }
  }
}
" as ptr<u8>;
  let advTp: usize = sysmlIndexProgram(sysmlGlrParseArena(advSrc as usize, cstrLen(advSrc as usize)), 21);
  let stlOut: usize = stdBufNew(1024);
  let refOut: usize = stdBufNew(1024);
  let svgOut: usize = stdBufNew(2048);
  let nStl: i32 = sysmlVerifyStl(advTp as ptr<SysmlTable>, 1.0, 0.2, stlOut as ptr<Buf>);
  let nRef: i32 = sysmlProveRefinement(advTp as ptr<SysmlTable>, refOut as ptr<Buf>);
  let nSvg: i32 = sysmlExportSvg(advTp as ptr<SysmlTable>, svgOut as ptr<Buf>);
  if (nStl < 0 || nRef <= 0 || nSvg <= 0 || !bufContainsLit(refOut, "REFINES" as ptr<u8>) || !bufContainsLit(svgOut, "<svg" as ptr<u8>)) {
    return fail("FAIL: Section 10b stl / refinement / svg failed\n" as ptr<u8>);
  }

  // 10c. Track 3: Shadowed Specialization, Symbolic Multiplicity, & Subtype Widening Conformance
  let confSrc: ptr<u8> = "
package ConfPkg {
  package OuterQ {
    attribute def mass;
  }
  part def Carrier {
    attribute def Real;
    attribute def Positive :> Real;
    attribute n : Integer = 3;
    attribute symArr : Real [0..n];
    attribute widened : Real = 42;
    attribute mass :> OuterQ::mass;
  }
}
" as ptr<u8>;
  let confTp: usize = sysmlIndexProgram(sysmlGlrParseArena(confSrc as usize, cstrLen(confSrc as usize)), 22);
  let confDiag: usize = diagBufNew(0, 16);
  sysmlRunStaticLints(confTp, confDiag);
  sysmlRunExtendedLints(confTp, confDiag);
  if (hasDiagCode(confDiag, 4001) || hasDiagCode(confDiag, 3004) || hasDiagCode(confDiag, 3001)) {
    return fail("FAIL: Section 10c conformance false-positive regression\n" as ptr<u8>);
  }

  // 11. Cross-File Workspace LSP: definition, references, & rename across multiple files
  sysmlLspWsReset();
  let xfDocA: ptr<u8> = "package PropDef { part def Thruster { attribute isp : Real = 300.0; } }" as ptr<u8>;
  let xfDocB: ptr<u8> = "package StageUse { import PropDef::*; part main : Thruster; }" as ptr<u8>;
  let xfIdx0: i32 = sysmlLspWsAddDoc("file:///docA.sysml" as usize, 18, xfDocA as usize, cstrLen(xfDocA as usize));
  let xfIdx1: i32 = sysmlLspWsAddDoc("file:///docB.sysml" as usize, 18, xfDocB as usize, cstrLen(xfDocB as usize));
  let xfSymCnt: i32 = sysmlLspWsFinalize();
  if (xfIdx0 != 0 || xfIdx1 != 1 || xfSymCnt < 4) {
    return fail("FAIL: Section 11 workspace setup failed\n" as ptr<u8>);
  }
  // Offset 51 in xfDocB points inside `Thruster` in `part main : Thruster;`
  let xfDefOut: usize = stdBufNew(128);
  let xfRefOut: usize = stdBufNew(512);
  let xfRenOut: usize = stdBufNew(512);
  let defOk: i32 = sysmlLspWsDefinition(1, 51, xfDefOut as ptr<Buf>);
  let refCnt: i32 = sysmlLspWsReferences(1, 51, xfRefOut as ptr<Buf>);
  let renCnt: i32 = sysmlLspWsRename(1, 51, "RocketEngine" as usize, 12, xfRenOut as ptr<Buf>);
  if (defOk != 1 || refCnt < 2 || renCnt < 2 || !bufContainsLit(xfRefOut, "decl" as ptr<u8>) || !bufContainsLit(xfRenOut, "RocketEngine" as ptr<u8>)) {
    return fail("FAIL: Section 11 cross-file definition/references/rename failed\n" as ptr<u8>);
  }

  let okMsg: ptr<u8> = "OK sysml2 full compiler, taxonomy, lints, verify, DAE, polyglot, interchange, & LSP passed\n" as ptr<u8>;
  host_print(okMsg as usize, cstrLen(okMsg as usize));
  return 0;
}

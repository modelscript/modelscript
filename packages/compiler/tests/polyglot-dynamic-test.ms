// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-End Runtime Dynamic Polyglot Import, Mutation, Composition, & Simulation Test.

import { arenaInit, host_eprint, host_print, stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { tableLen } from "../std/data/table";
import {
  DAE_KIND_COMPOSED,
  daeActiveVarCount,
  daeCompose,
  daeFindVar,
  daeGetState,
  daeSolve,
  daeStructuralSingularCount,
  daeStructuralSimplify,
} from "../std/dae/dae-model";
import {
  daeBuilderToModel,
  dbExprBin,
  dbExprVar,
  dbFindVar,
  DB_OP_ADD,
} from "../std/dae/dae-builder";
import {
  msComposeFromFile,
  msEq,
  msFinalize,
  msModelDae,
  msModelNew,
  msParam,
  msVar,
} from "../std/dae/ms-model";
import {
  ONTO_KIND_COMPOSED,
  ontoClassify,
  ontoComposeFromResult,
  ontoFindSymbol,
  ontoHasFact,
  ontoIsSubtype,
} from "../std/formal/ontology";
import { msImportFile } from "../std/interop/lang-import";
import {
  LANG_MODELICA,
  LANG_PSCAD,
  LANG_PSSE,
  LANG_SYSML2,
  PolyglotImportResult,
} from "../std/interop/polyglot-types";

fn cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

fn fail(msg: ptr<u8>, len: i32): i32 {
  host_eprint(msg as usize, cstrLen(msg as usize));
  return 1;
}

@unsafe
export fn main(): i32 {
  arenaInit(128);

  // 1. Modelica (.mo): dynamic import + DAE solve + Ontology check
  let moResPtr: usize = msImportFile("tests/sample-plant.mo" as usize, 21, "Plant" as usize, 5);
  let moRes: PolyglotImportResult = changetype<PolyglotImportResult>(moResPtr);
  if (moRes.lang != LANG_MODELICA || moRes.errCount != 0 || moRes.daePtr == 0 || moRes.ontoPtr == 0) {
    return fail("FAIL: Modelica msImportFile failed\n" as ptr<u8>, 34);
  }
  let moModelSym: i32 = ontoFindSymbol(moRes.ontoPtr, "Model" as usize, 5);
  let moTwoPinSym: i32 = ontoFindSymbol(moRes.ontoPtr, "TwoPin" as usize, 6);
  let moPlantSym: i32 = ontoFindSymbol(moRes.ontoPtr, "Plant" as usize, 5);
  if (moPlantSym <= 0 || moTwoPinSym <= 0 || !ontoIsSubtype(moRes.ontoPtr, moPlantSym, moTwoPinSym)) {
    return fail("FAIL: Modelica ontology subtype Plant <: TwoPin\n" as ptr<u8>, 49);
  }
  if (moModelSym <= 0 || !ontoIsSubtype(moRes.ontoPtr, moTwoPinSym, moModelSym)) {
    return fail("FAIL: Modelica ontology subtype TwoPin <: Model\n" as ptr<u8>, 49);
  }

  let moDae: usize = daeBuilderToModel(moRes.daePtr);
  daeStructuralSimplify(moDae);
  if (daeStructuralSingularCount(moDae) != 0) {
    return fail("FAIL: Modelica DAE singular\n" as ptr<u8>, 27);
  }
  let moOut: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  if (daeSolve(moDae, 0.5, 10, moOut) < 0) {
    return fail("FAIL: Modelica daeSolve failed\n" as ptr<u8>, 30);
  }
  let xVid: i32 = daeFindVar(moDae, "x" as usize, 1);
  if (xVid < 0 || daeGetState(moDae, xVid) <= 0.0 || daeGetState(moDae, xVid) >= 1.0) {
    return fail("FAIL: Modelica x trajectory out of range\n" as ptr<u8>, 41);
  }

  // 2. SysML v2 (.sysml): dynamic import + Table + Ontology + DAE solve
  let sysResPtr: usize = msImportFile("tests/sample-system.sysml" as usize, 25, "Airframe" as usize, 8);
  let sysRes: PolyglotImportResult = changetype<PolyglotImportResult>(sysResPtr);
  if (sysRes.lang != LANG_SYSML2 || sysRes.errCount != 0 || sysRes.daePtr == 0 || sysRes.ontoPtr == 0) {
    return fail("FAIL: SysML2 msImportFile failed\n" as ptr<u8>, 32);
  }
  if (tableLen(sysRes.tablePtr) < 3) {
    return fail("FAIL: SysML2 tableLen < 3\n" as ptr<u8>, 25);
  }
  let sysVehSym: i32 = ontoFindSymbol(sysRes.ontoPtr, "Vehicle" as usize, 7);
  let sysAirSym: i32 = ontoFindSymbol(sysRes.ontoPtr, "Airframe" as usize, 8);
  if (sysVehSym <= 0 || sysAirSym <= 0 || !ontoIsSubtype(sysRes.ontoPtr, sysAirSym, sysVehSym)) {
    return fail("FAIL: SysML2 ontology Airframe <: Vehicle\n" as ptr<u8>, 44);
  }
  let sysDae: usize = daeBuilderToModel(sysRes.daePtr);
  daeStructuralSimplify(sysDae);
  let sysOut: ptr<f64> = stdAlloc(32 * 8 * 8) as ptr<f64>;
  if (daeSolve(sysDae, 0.1, 2, sysOut) < 0) {
    return fail("FAIL: SysML2 daeSolve failed\n" as ptr<u8>, 28);
  }
  let accVid: i32 = daeFindVar(sysDae, "accel" as usize, 5);
  if (accVid < 0 || fabs(daeGetState(sysDae, accVid) - 2.0) > 1e-6) {
    return fail("FAIL: SysML2 accel != 2.0\n" as ptr<u8>, 26);
  }

  // 3. PSS/E (.raw + automatic sibling .dyr): dynamic import + DAE + Ontology + Table
  let psseResPtr: usize = msImportFile("tests/sample-3bus.raw" as usize, 21, 0, 0);
  let psseRes: PolyglotImportResult = changetype<PolyglotImportResult>(psseResPtr);
  if (psseRes.lang != LANG_PSSE || psseRes.errCount != 0 || psseRes.daePtr == 0 || psseRes.ontoPtr == 0) {
    return fail("FAIL: PSSE msImportFile failed\n" as ptr<u8>, 30);
  }
  if (tableLen(psseRes.tablePtr) != 3) {
    return fail("FAIL: PSSE tableLen != 3\n" as ptr<u8>, 25);
  }
  // Verify sibling sample-3bus.dyr was auto-loaded: delta_1_1 variable & Exciter/DynamicModel facts exist
  if (dbFindVar(psseRes.daePtr, "delta_1_1" as usize, 9) < 0) {
    return fail("FAIL: PSSE sibling .dyr delta_1_1 missing\n" as ptr<u8>, 42);
  }
  let psseBusSym: i32 = ontoFindSymbol(psseRes.ontoPtr, "Bus" as usize, 3);
  let psseSlackSym: i32 = ontoFindSymbol(psseRes.ontoPtr, "SlackBus" as usize, 8);
  let psseExcSym: i32 = ontoFindSymbol(psseRes.ontoPtr, "Exciter" as usize, 7);
  let psseDynSym: i32 = ontoFindSymbol(psseRes.ontoPtr, "DynamicModel" as usize, 12);
  if (!ontoIsSubtype(psseRes.ontoPtr, psseSlackSym, psseBusSym) || !ontoIsSubtype(psseRes.ontoPtr, psseExcSym, psseDynSym)) {
    return fail("FAIL: PSSE ontology subtypes\n" as ptr<u8>, 29);
  }
  let pConn: i32 = ontoFindSymbol(psseRes.ontoPtr, "connectedTo" as usize, 11);
  let b1Sym: i32 = ontoFindSymbol(psseRes.ontoPtr, "bus_1" as usize, 5);
  let b2Sym: i32 = ontoFindSymbol(psseRes.ontoPtr, "bus_2" as usize, 5);
  if (pConn <= 0 || b1Sym <= 0 || b2Sym <= 0 || !ontoHasFact(psseRes.ontoPtr, pConn, b1Sym, b2Sym, 0)) {
    return fail("FAIL: PSSE connectedTo(bus_1, bus_2) missing\n" as ptr<u8>, 44);
  }
  let psseDae: usize = daeBuilderToModel(psseRes.daePtr);
  daeStructuralSimplify(psseDae);
  if (daeStructuralSingularCount(psseDae) != 0) {
    return fail("FAIL: PSSE DAE singular\n" as ptr<u8>, 23);
  }
  let psseOut: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  if (daeSolve(psseDae, 0.05, 5, psseOut) < 0) {
    return fail("FAIL: PSSE daeSolve failed\n" as ptr<u8>, 26);
  }

  // 4. PSCAD (.pscx): dynamic import + DAE + Ontology + Table
  let pscadResPtr: usize = msImportFile("tests/sample-emt.pscx" as usize, 21, 0, 0);
  let pscadRes: PolyglotImportResult = changetype<PolyglotImportResult>(pscadResPtr);
  if (pscadRes.lang != LANG_PSCAD || pscadRes.errCount != 0 || pscadRes.daePtr == 0 || pscadRes.ontoPtr == 0) {
    return fail("FAIL: PSCAD msImportFile failed\n" as ptr<u8>, 31);
  }
  if (tableLen(pscadRes.tablePtr) <= 0) {
    return fail("FAIL: PSCAD tableLen <= 0\n" as ptr<u8>, 26);
  }
  let pscadCompSym: i32 = ontoFindSymbol(pscadRes.ontoPtr, "ElectricalComponent" as usize, 19);
  let pscadResSym: i32 = ontoFindSymbol(pscadRes.ontoPtr, "Resistor" as usize, 8);
  if (!ontoIsSubtype(pscadRes.ontoPtr, pscadResSym, pscadCompSym)) {
    return fail("FAIL: PSCAD ontology Resistor <: ElectricalComponent\n" as ptr<u8>, 53);
  }
  let pscadDae: usize = daeBuilderToModel(pscadRes.daePtr);
  daeStructuralSimplify(pscadDae);
  if (daeStructuralSingularCount(pscadDae) != 0) {
    return fail("FAIL: PSCAD DAE singular\n" as ptr<u8>, 24);
  }
  let pscadOut: ptr<f64> = stdAlloc(64 * 32 * 8) as ptr<f64>;
  if (daeSolve(pscadDae, 0.01, 5, pscadOut) < 0) {
    return fail("FAIL: PSCAD daeSolve failed\n" as ptr<u8>, 27);
  }

  // 5. Mutation & Cross-Language Composition (MsModel + Modelica + SysML2 + PSS/E + PSCAD)
  let msPtr: usize = msModelNew("PolyglotSystem" as usize, 14);
  if (msComposeFromFile(msPtr, "tests/sample-plant.mo" as usize, 21, "Plant" as usize, 5, "pl" as usize, 2) < 0) {
    return fail("FAIL: msComposeFromFile .mo\n" as ptr<u8>, 28);
  }
  if (msComposeFromFile(msPtr, "tests/sample-system.sysml" as usize, 25, "Airframe" as usize, 8, "af" as usize, 2) < 0) {
    return fail("FAIL: msComposeFromFile .sysml\n" as ptr<u8>, 31);
  }
  let bp: usize = msModelDae(msPtr);
  let extraVar: i32 = msVar(msPtr, "coupled" as usize, 7, 1.0);
  let plX: i32 = dbFindVar(bp, "pl.x" as usize, 4);
  let afAcc: i32 = dbFindVar(bp, "af.accel" as usize, 8);
  if (plX < 0 || afAcc < 0) {
    return fail("FAIL: composed vars missing\n" as ptr<u8>, 28);
  }
  msEq(msPtr, dbExprVar(bp, extraVar), dbExprBin(bp, DB_OP_ADD, dbExprVar(bp, plX), dbExprVar(bp, afAcc)));
  msFinalize(msPtr);
  let msDae: usize = daeBuilderToModel(bp);
  daeStructuralSimplify(msDae);
  let msOut: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  if (daeSolve(msDae, 0.2, 4, msOut) < 0) {
    return fail("FAIL: msComposeFromFile solve failed\n" as ptr<u8>, 37);
  }
  let coupledVid: i32 = daeFindVar(msDae, "coupled" as usize, 7);
  if (coupledVid < 0 || daeGetState(msDae, coupledVid) <= 2.0) {
    return fail("FAIL: coupled trajectory invalid\n" as ptr<u8>, 35);
  }

  let compDae: usize = daeCompose(daeBuilderToModel(moRes.daePtr), daeBuilderToModel(sysRes.daePtr));
  daeStructuralSimplify(compDae);
  if (daeStructuralSingularCount(compDae) != 0 || daeActiveVarCount(compDae) < daeActiveVarCount(moDae)) {
    return fail("FAIL: daeCompose var count\n" as ptr<u8>, 27);
  }
  let compOut: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  if (daeSolve(compDae, 0.2, 4, compOut) < 0) {
    return fail("FAIL: daeCompose solve failed\n" as ptr<u8>, 30);
  }

  // Cross-language Ontology composition across all 4 languages
  let oAll: usize = ontoComposeFromResult(moRes.ontoPtr, sysResPtr);
  oAll = ontoComposeFromResult(oAll, psseResPtr);
  oAll = ontoComposeFromResult(oAll, pscadResPtr);
  ontoClassify(oAll);
  if (!ontoIsSubtype(oAll, ontoFindSymbol(oAll, "Plant" as usize, 5), ontoFindSymbol(oAll, "TwoPin" as usize, 6)) ||
      !ontoIsSubtype(oAll, ontoFindSymbol(oAll, "Airframe" as usize, 8), ontoFindSymbol(oAll, "Vehicle" as usize, 7)) ||
      !ontoIsSubtype(oAll, ontoFindSymbol(oAll, "SlackBus" as usize, 8), ontoFindSymbol(oAll, "Bus" as usize, 3)) ||
      !ontoIsSubtype(oAll, ontoFindSymbol(oAll, "Resistor" as usize, 8), ontoFindSymbol(oAll, "ElectricalComponent" as usize, 19))) {
    return fail("FAIL: cross-language composed ontology check\n" as ptr<u8>, 46);
  }

  host_print("OK polyglot-dynamic\n" as usize, 20);
  return 0;
}

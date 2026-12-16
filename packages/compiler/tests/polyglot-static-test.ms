// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-End Static Polyglot `import` + `.rodata` Zero-Copy + Compile-Time Ontology Test.

import { Plant } from "./sample-plant.mo";
import { HybridOsc } from "./sample-hybrid.mo";
import { Airframe } from "./sample-system.sysml";
import { Grid } from "./sample-3bus.raw";
import { EmtNet } from "./sample-emt.pscx";

import { arenaInit, host_eprint, host_print, stdAlloc } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs } from "../std/math/elementary";
import { SymBlockHeader, symLitEq, symStrEq } from "../dsl/sym";
import { PowerFlowResult, PowerFlowSolver } from "../std/sci/power-systems";
import { powerLowerSymTablesToPowerFlow, powerSolveAcCase } from "../domains/power-lowerer";
import {
  DAE_KIND_COMPOSED,
  DAE_KIND_STATIC,
  daeActiveVarCount,
  daeAssertFailed,
  daeBindStaticProps,
  daeCompose,
  daeDer,
  daeDynamicNew,
  daeEq,
  daeExprAdd,
  daeExprConst,
  daeExprMul,
  daeExprVar,
  daeFindVar,
  daeFromEntity,
  daeFromStaticSym,
  daeGetState,
  daeParam,
  daeSolve,
  daeStructuralSingularCount,
  daeStructuralSimplify,
  daeVar,
  DaeModel,
} from "../std/dae/dae-model";
import {
  ONTO_KIND_COMPOSED,
  ONTO_KIND_STATIC,
  ontoClassify,
  ontoCompose,
  ontoDynamicNew,
  ontoFindSymbol,
  ontoFromEntity,
  ontoHasFact,
  ontoIntern,
  ontoIsSubtype,
  OntologyModel,
  ontoAddSubClass,
} from "../std/formal/ontology";

// Compile-time verified ontology contract against imported models
entity PolyglotContract {
  require {
    consistent();
    subClass(Plant, TwoPin);
    subClass(Airframe, Vehicle);
    subClass(SlackBus, Bus);
    subClass(Resistor, ElectricalComponent);
    hasFact(connectedTo(bus_1, bus_2));
  }
}

fn fail(msg: ptr<u8>, len: i32): i32 {
  host_eprint(msg as usize, len);
  return 1;
}

@unsafe
export fn main(): i32 {
  arenaInit(128);

  // 1. Zero-copy static DAE & Ontology views from .rodata for all 4 imported languages
  let symPtr: usize = __ms_sym_ptr();
  let symCnt: i32 = __ms_sym_count();
  let propPtr: usize = __ms_prop_ptr();
  let propCnt: i32 = __ms_prop_count();
  let sMoDae: usize = daeFromStaticSym(symPtr, symCnt, 0, "Plant" as usize, 5);
  let sSysDae: usize = daeFromStaticSym(symPtr, symCnt, 0, "Airframe" as usize, 8);
  let sPsseDae: usize = daeFromStaticSym(symPtr, symCnt, 0, "Grid" as usize, 4);
  let sPscadDae: usize = daeFromStaticSym(symPtr, symCnt, 0, "EmtNet" as usize, 6);
  if (sMoDae == 0 || sSysDae == 0 || sPsseDae == 0 || sPscadDae == 0) {
    return fail("FAIL: daeFromStaticSym returned 0\n" as ptr<u8>, 33);
  }
  daeBindStaticProps(sMoDae, propPtr, propCnt, 0);
  daeBindStaticProps(sSysDae, propPtr, propCnt, 0);
  daeBindStaticProps(sPsseDae, propPtr, propCnt, 0);
  daeBindStaticProps(sPscadDae, propPtr, propCnt, 0);
  if (changetype<DaeModel>(sMoDae).kind != DAE_KIND_STATIC) {
    return fail("FAIL: expected DAE_KIND_STATIC\n" as ptr<u8>, 32);
  }

  let sMoOnto: usize = ontoFromEntity("Plant" as usize, 5);
  let sSysOnto: usize = ontoFromEntity("Airframe" as usize, 8);
  let sPsseOnto: usize = ontoFromEntity("Grid" as usize, 4);
  let sPscadOnto: usize = ontoFromEntity("EmtNet" as usize, 6);
  if (sMoOnto == 0 || sSysOnto == 0 || sPsseOnto == 0 || sPscadOnto == 0) {
    return fail("FAIL: ontoFromEntity returned 0\n" as ptr<u8>, 31);
  }
  if (changetype<OntologyModel>(sPsseOnto).kind != ONTO_KIND_STATIC) {
    return fail("FAIL: expected ONTO_KIND_STATIC\n" as ptr<u8>, 33);
  }

  // Verify PSS/E sibling .dyr was included in static DAE
  if (daeFindVar(sPsseDae, "delta_1_1" as usize, 9) < 0) {
    return fail("FAIL: static PSSE missing sibling .dyr delta_1_1\n" as ptr<u8>, 49);
  }

  // 2. Simplify & solve static Modelica DAE + compose with dynamic .ms ODE
  let dDyn: usize = daeDynamicNew();
  let zId: i32 = daeVar(dDyn, "z" as usize, 1, 2.0);
  let tauId: i32 = daeParam(dDyn, "tau" as usize, 3, 0.5);
  daeEq(dDyn, daeDer(dDyn, zId), daeExprMul(dDyn, daeExprConst(dDyn, -1.0), daeExprMul(dDyn, daeExprVar(dDyn, tauId), daeExprVar(dDyn, zId))));

  let composedDae: usize = daeCompose(sMoDae, dDyn);
  if (changetype<DaeModel>(composedDae).kind != DAE_KIND_COMPOSED) {
    return fail("FAIL: expected DAE_KIND_COMPOSED\n" as ptr<u8>, 34);
  }
  daeStructuralSimplify(composedDae);
  if (daeStructuralSingularCount(composedDae) != 0 || daeActiveVarCount(composedDae) <= 0) {
    return fail("FAIL: composed static+dynamic DAE singular\n" as ptr<u8>, 45);
  }
  let outBuf: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  if (daeSolve(composedDae, 0.4, 8, outBuf) < 0) {
    return fail("FAIL: composed static+dynamic daeSolve failed\n" as ptr<u8>, 46);
  }
  let zOutId: i32 = daeFindVar(composedDae, "z" as usize, 1);
  if (zOutId < 0 || daeGetState(composedDae, zOutId) <= 0.0 || daeGetState(composedDae, zOutId) >= 2.0) {
    return fail("FAIL: composed z trajectory invalid\n" as ptr<u8>, 38);
  }

  // Solve static SysML2 DAE
  daeStructuralSimplify(sSysDae);
  let sysOut: ptr<f64> = stdAlloc(16 * 8 * 8) as ptr<f64>;
  if (daeSolve(sSysDae, 0.1, 2, sysOut) < 0) {
    return fail("FAIL: static SysML2 daeSolve failed\n" as ptr<u8>, 36);
  }
  let accId: i32 = daeFindVar(sSysDae, "accel" as usize, 5);
  if (accId < 0 || fabs(daeGetState(sSysDae, accId) - 2.0) > 1e-6) {
    return fail("FAIL: static SysML2 accel != 2.0\n" as ptr<u8>, 34);
  }

  // 3. Compose static imported ontologies with a dynamic ontology extension
  let dynOnto: usize = ontoDynamicNew();
  let cMicrogrid: i32 = ontoIntern(dynOnto, "MicrogridBus" as usize, 12);
  let cBus: i32 = ontoIntern(dynOnto, "Bus" as usize, 3);
  ontoAddSubClass(dynOnto, cMicrogrid, cBus);

  let compOnto: usize = ontoCompose(sPsseOnto, dynOnto);
  compOnto = ontoCompose(compOnto, sPscadOnto);
  compOnto = ontoCompose(compOnto, sMoOnto);
  compOnto = ontoCompose(compOnto, sSysOnto);
  if (changetype<OntologyModel>(compOnto).kind != ONTO_KIND_COMPOSED) {
    return fail("FAIL: expected ONTO_KIND_COMPOSED\n" as ptr<u8>, 35);
  }
  ontoClassify(compOnto);

  if (!ontoIsSubtype(compOnto, ontoFindSymbol(compOnto, "SlackBus" as usize, 8), ontoFindSymbol(compOnto, "Bus" as usize, 3)) ||
      !ontoIsSubtype(compOnto, ontoFindSymbol(compOnto, "MicrogridBus" as usize, 12), ontoFindSymbol(compOnto, "Bus" as usize, 3)) ||
      !ontoIsSubtype(compOnto, ontoFindSymbol(compOnto, "Resistor" as usize, 8), ontoFindSymbol(compOnto, "ElectricalComponent" as usize, 19)) ||
      !ontoIsSubtype(compOnto, ontoFindSymbol(compOnto, "Plant" as usize, 5), ontoFindSymbol(compOnto, "TwoPin" as usize, 6)) ||
      !ontoIsSubtype(compOnto, ontoFindSymbol(compOnto, "Airframe" as usize, 8), ontoFindSymbol(compOnto, "Vehicle" as usize, 7))) {
    return fail("FAIL: composed static+dynamic ontology subtypes\n" as ptr<u8>, 50);
  }
  let pConn: i32 = ontoFindSymbol(compOnto, "connectedTo" as usize, 11);
  let b1: i32 = ontoFindSymbol(compOnto, "bus_1" as usize, 5);
  let b2: i32 = ontoFindSymbol(compOnto, "bus_2" as usize, 5);
  if (pConn <= 0 || !ontoHasFact(compOnto, pConn, b1, b2, 0)) {
    return fail("FAIL: static PSSE connectedTo fact missing\n" as ptr<u8>, 43);
  }

  // 4. Static DataTable reification check (`table` SymBlockHeaders + powerLowerSymTablesToPowerFlow)
  let gridTblCnt: i32 = 0;
  let emtTblCnt: i32 = 0;
  let sysTblCnt: i32 = 0;
  for (let i: i32 = 0; i < symCnt; i += 1) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(symPtr + ((i * 24) as usize));
    if (symLitEq(hdr.blkPtr, hdr.blkLen, "table" as usize)) {
      if (symStrEq(hdr.entPtr, hdr.entLen, "Grid" as usize, 4)) gridTblCnt += 1;
      if (symStrEq(hdr.entPtr, hdr.entLen, "EmtNet" as usize, 6)) emtTblCnt += 1;
      if (symStrEq(hdr.entPtr, hdr.entLen, "Airframe" as usize, 8)) sysTblCnt += 1;
    }
  }
  if (gridTblCnt != 2 || emtTblCnt != 1 || sysTblCnt != 1) {
    return fail("FAIL: static table blocks count mismatch\n" as ptr<u8>, 41);
  }
  let pool: ptr<ScratchPool> = scratchPoolNew(2 * 1024 * 1024);
  let pf: ptr<PowerFlowSolver> = powerLowerSymTablesToPowerFlow(pool, symPtr, symCnt, "Grid" as usize, 4, 100.0);
  if ((pf as usize) == 0 || pf.nBuses != 3) {
    return fail("FAIL: powerLowerSymTablesToPowerFlow failed\n" as ptr<u8>, 44);
  }
  let pfRes: PowerFlowResult = powerSolveAcCase(pool, pf, 1.0e-8, 30);
  if (!pfRes.converged) {
    return fail("FAIL: static table AC power flow did not converge\n" as ptr<u8>, 51);
  }

  // 5. Static hybrid/event equation reification (`initial equation`, `when`/`reinit`, `assert`, `if`/`time`)
  let hybDae: usize = daeFromStaticSym(symPtr, symCnt, 0, "HybridOsc" as usize, 9);
  if (hybDae == 0) {
    return fail("FAIL: HybridOsc daeFromStaticSym returned 0\n" as ptr<u8>, 45);
  }
  daeBindStaticProps(hybDae, propPtr, propCnt, 0);
  daeStructuralSimplify(hybDae);
  if (daeStructuralSingularCount(hybDae) != 0) {
    return fail("FAIL: HybridOsc DAE singular\n" as ptr<u8>, 28);
  }
  let hybOut: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  if (daeSolve(hybDae, 0.5, 20, hybOut) < 0) {
    return fail("FAIL: HybridOsc daeSolve failed\n" as ptr<u8>, 31);
  }
  let hxId: i32 = daeFindVar(hybDae, "x" as usize, 1);
  let hyId: i32 = daeFindVar(hybDae, "y" as usize, 1);
  if (hxId < 0 || hyId < 0 || daeAssertFailed(hybDae) != 0) {
    return fail("FAIL: HybridOsc vars or assert failed\n" as ptr<u8>, 38);
  }
  let hxVal: f64 = daeGetState(hybDae, hxId);
  let hyVal: f64 = daeGetState(hybDae, hyId);
  if (hxVal <= 1.2 || hyVal <= hxVal + 0.5) {
    return fail("FAIL: HybridOsc when/reinit or if_else failed\n" as ptr<u8>, 46);
  }

  host_print("OK polyglot-static\n" as usize, 19);
  return 0;
}

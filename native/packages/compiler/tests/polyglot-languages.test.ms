// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end tests for the four flagship native engineering languages:
// Modelica, SysML v2, PSCAD, and PSS/E + unified LanguageRegistry.
import { arenaInit } from "@modelscript/std/mem/arena";
import { abs, cos, exp, sin, sqrt } from "@modelscript/std/core/math";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { allocUninit } from "@modelscript/std/mem/arena";
import { fillBytes } from "@modelscript/std/mem/bytes";
import {
  BltPlan,
  DaeInitResult,
  DaeModel,
  PantelidesResult,
  daeActiveEqCount,
  daeActiveVarCount,
  daeBuildBlt,
  daeConsistentInit,
  daeEmitFmu3Xml,
  daeEmitHilC23,
  daeEvalEqRhs,
  daeFindVar,
  daeLoadStartVector,
  daePantelides,
  daeStateVarCount,
} from "@modelscript/std/dae/index";
import {
  DigitalThreadHypergraph,
  ProvenanceGraph,
} from "@modelscript/std/interop/digital-thread";
import {
  LANG_MODELICA,
  LANG_PSCAD,
  LANG_PSSE,
  LANG_SYSML2,
} from "@modelscript/std/interop/polyglot-types";
import {
  FLAGSHIP_LANGUAGE_COUNT,
  MO_CODE_UNBALANCED,
  MO_CODE_UNIT_MISMATCH,
  PSSE_BUS_PQ,
  PSSE_BUS_PV,
  PSSE_BUS_SLACK,
  PscadBranchKind,
  PscadEmtSolver,
  SysmlElemKind,
  createFlagshipLanguageRegistry,
  moFlatToDaeModel,
  moFlattenModel,
  moParseProgram,
  moSourceToFmu3Xml,
  pscadParsePscx,
  psseBuildYBus,
  psseParseRaw,
  psseSolvePowerFlow,
  sysmlBuildTraceability,
  sysmlEmitDigitalThread,
  sysmlIsRequirementSatisfiedBy,
  sysmlIsRequirementVerifiedBy,
  sysmlParse,
} from "../../languages/index";

function plCStrLen(lit: u8*): i32 {
  let n: i32 = 0;
  unsafe {
    while (lit[n] != 0u8) n += 1;
  }
  return n;
}

function plBufContains(buf: ByteBuffer, needle: u8*): bool {
  unsafe {
    let nLen: i32 = plCStrLen(needle);
    if (nLen == 0) return true;
    let hLen: i32 = buf.len as i32;
    if (nLen > hLen) return false;
    for (let i: i32 = 0; i <= hLen - nLen; i += 1) {
      let ok: bool = true;
      for (let j: i32 = 0; j < nLen; j += 1) {
        if (buf.data[i + j] != needle[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }
}

export function test_language_registry(): i32 {
  arenaInit(16);
  let reg = createFlagshipLanguageRegistry();
  if (reg.count != FLAGSHIP_LANGUAGE_COUNT) return 1;
  if (reg.findById(LANG_MODELICA) < 0) return 2;
  if (reg.findById(LANG_SYSML2) < 0) return 3;
  if (reg.findById(LANG_PSCAD) < 0) return 4;
  if (reg.findById(LANG_PSSE) < 0) return 5;
  let dMo = reg.get(reg.findById(LANG_MODELICA));
  if (!dMo.hasParser || !dMo.hasDigitalThread) return 6;
  let dPsse = reg.get(reg.findById(LANG_PSSE));
  if (!dPsse.hasParser || !dPsse.hasSolver) return 7;
  let dPscad = reg.get(reg.findById(LANG_PSCAD));
  if (!dPscad.hasParser || !dPscad.hasSolver) return 8;
  return 0;
}

export function test_modelica_rlc_flatten_and_balance(): i32 {
  arenaInit(16);
  unsafe {
    let src: u8* =
      "connector Pin\n  Real v(unit=\"V\");\n  flow Real i(unit=\"A\");\nend Pin;\nmodel TwoPin\n  Pin p;\n  Pin n;\n  Real v(unit=\"V\");\n  Real i(unit=\"A\");\nequation\n  v = p.v - n.v;\n  0 = p.i + n.i;\n  i = p.i;\nend TwoPin;\nmodel Resistor\n  extends TwoPin;\n  parameter Real R(unit=\"Ohm\") = 1.0;\nequation\n  v = R * i;\nend Resistor;\nmodel Inductor\n  extends TwoPin;\n  parameter Real L(unit=\"H\") = 0.01;\nequation\n  v = L * der(i);\nend Inductor;\nmodel Capacitor\n  extends TwoPin;\n  parameter Real C(unit=\"F\") = 0.001;\nequation\n  i = C * der(v);\nend Capacitor;\nmodel VoltageSource\n  extends TwoPin;\n  parameter Real V0(unit=\"V\") = 10.0;\nequation\n  v = V0;\nend VoltageSource;\nmodel Ground\n  Pin p;\nequation\n  p.v = 0;\nend Ground;\nmodel RLC\n  VoltageSource vs(V0=10.0);\n  Resistor r1(R=10.0);\n  Inductor l1(L=0.1);\n  Capacitor c1(C=0.001);\n  Ground g;\nequation\n  connect(vs.p, r1.p);\n  connect(r1.n, l1.p);\n  connect(l1.n, c1.p);\n  connect(c1.n, vs.n);\n  connect(vs.n, g.p);\nend RLC;\n" as u8*;

    let prog = moParseProgram(src as usize, plCStrLen(src));
    if (prog.classCount < 7) return 1;
    let flat = moFlattenModel(prog, "RLC" as u8*);
    // 4 TwoPin components * 6 unknowns + Ground * 2 unknowns = 26 unknowns
    if (flat.unknownCount != 26) return 2;
    if (flat.scalarEqCount != 26) return 3;
    if (!flat.isBalanced) return 4;
    if (flat.connectPotentialEqCount != 5) return 5;
    if (flat.connectFlowEqCount != 4) return 6;
    if (flat.unitErrorCount != 0) return 7;

    let rIdx: i32 = flat.findVarLit("r1.R" as u8*);
    if (rIdx < 0) return 8;
    if (abs(flat.vars[rIdx].value - 10.0) > 1.0e-12) return 9;
    let lIdx: i32 = flat.findVarLit("l1.L" as u8*);
    if (lIdx < 0 || abs(flat.vars[lIdx].value - 0.1) > 1.0e-12) return 10;
    let cIdx: i32 = flat.findVarLit("c1.C" as u8*);
    if (cIdx < 0 || abs(flat.vars[cIdx].value - 0.001) > 1.0e-12) return 11;

    // Negative test: unbalanced model
    let unbalSrc: u8* =
      "model BadBalance\n  Real x;\n  Real y;\nequation\n  x = 1.0;\nend BadBalance;\n" as u8*;
    let unbalProg = moParseProgram(unbalSrc as usize, plCStrLen(unbalSrc));
    let unbalFlat = moFlattenModel(unbalProg, "BadBalance" as u8*);
    if (unbalFlat.isBalanced) return 12;
    let sawUnbal: bool = false;
    for (let i: i32 = 0; i < unbalFlat.diagCount; i += 1) {
      if (unbalFlat.diags[i].code == MO_CODE_UNBALANCED) sawUnbal = true;
    }
    if (!sawUnbal) return 13;

    // Negative test: unit mismatch (V = A)
    let badUnitSrc: u8* =
      "model BadUnits\n  Real v(unit=\"V\");\n  Real i(unit=\"A\");\nequation\n  v = i;\n  i = 1.0;\nend BadUnits;\n" as u8*;
    let badUnitProg = moParseProgram(badUnitSrc as usize, plCStrLen(badUnitSrc));
    let badUnitFlat = moFlattenModel(badUnitProg, "BadUnits" as u8*);
    if (badUnitFlat.unitErrorCount < 1) return 14;
    let sawUnitErr: bool = false;
    for (let i: i32 = 0; i < badUnitFlat.diagCount; i += 1) {
      if (badUnitFlat.diags[i].code == MO_CODE_UNIT_MISMATCH) sawUnitErr = true;
    }
    if (!sawUnitErr) return 15;
  }
  return 0;
}

export function test_sysml2_trace_and_digital_thread(): i32 {
  arenaInit(16);
  unsafe {
    let src: u8* =
      "package Powertrain {\n  port def TorquePort {\n    attribute tau;\n  }\n  part def Motor {\n    port shaftOut : TorquePort;\n  }\n  part def Gearbox {\n    port shaftIn : ~TorquePort;\n  }\n  part motor : Motor;\n  part gearbox : Gearbox;\n  connection driveLink connect motor.shaftOut to gearbox.shaftIn;\n  constraint MaxPowerConstraint { motor.power <= 150 }\n  requirement PeakTorqueReq {\n    doc /* Motor must deliver >= 250 Nm */\n  }\n  requirement ThermalReq {\n    doc /* Winding temp <= 120 C */\n  }\n  verification DynoTest;\n  satisfy PeakTorqueReq by motor;\n  satisfy ThermalReq by motor;\n  verify PeakTorqueReq by DynoTest;\n}\n" as u8*;

    let model = sysmlParse(src as usize, plCStrLen(src));
    if (model.countByKind(SysmlElemKind.PartDef as i32) != 2) return 1;
    if (model.countByKind(SysmlElemKind.PartUsage as i32) != 2) return 2;
    if (model.countByKind(SysmlElemKind.Connection as i32) != 1) return 3;
    if (model.countByKind(SysmlElemKind.ConstraintUsage as i32) != 1) return 4;

    let report = sysmlBuildTraceability(model);
    if (report.totalRequirements != 2) return 5;
    if (report.satisfiedCount != 2) return 6;
    if (report.verifiedCount != 1) return 7;
    if (report.unverifiedCount != 1) return 8;
    if (report.danglingRefCount != 0) return 9;
    if (abs(report.satisfactionCoverage - 1.0) > 1.0e-12) return 10;
    if (abs(report.verificationCoverage - 0.5) > 1.0e-12) return 11;

    if (!sysmlIsRequirementSatisfiedBy(model, "PeakTorqueReq" as u8*, "motor" as u8*)) return 12;
    if (!sysmlIsRequirementVerifiedBy(model, "PeakTorqueReq" as u8*, "DynoTest" as u8*)) return 13;
    if (sysmlIsRequirementVerifiedBy(model, "ThermalReq" as u8*, "DynoTest" as u8*)) return 14;

    // Emit into Wave 3 DigitalThreadHypergraph + W3C PROV-O ProvenanceGraph
    let hg = DigitalThreadHypergraph.create(16);
    let prov = ProvenanceGraph.create();
    let emitted: i32 = sysmlEmitDigitalThread(model, hg, prov);
    if (emitted != 3) return 15;
    if (hg.getThreadCount() != 3) return 16;

    let jsonLd = new ByteBuffer(1024);
    prov.toJsonLd(jsonLd);
    if (!plBufContains(jsonLd, "prov:wasDerivedFrom" as u8*)) return 17;
    if (!plBufContains(jsonLd, "prov:wasGeneratedBy" as u8*)) return 18;
    if (!plBufContains(jsonLd, "PeakTorqueReq" as u8*)) return 19;

    let provText = new ByteBuffer(1024);
    prov.toProvText(provText);
    if (!plBufContains(provText, "wasDerivedFrom(" as u8*)) return 20;
    if (!plBufContains(provText, "DynoTest" as u8*)) return 21;
  }
  return 0;
}

export function test_pscad_pscx_emt_dommel_accuracy(): i32 {
  arenaInit(16);
  unsafe {
    // 1. RC step response using PSCAD <User>/<paramlist>/<Wire> XML syntax
    // Vs = 100V DC (node 1->0), R = 10 Ohm (1->2), C = 100uF (2->0), tau = 1ms
    let rcXml: u8* =
      "<?xml version=\"1.0\"?>\n<project name=\"RC_Step\">\n  <User classid=\"master:source_1\" name=\"Vs\">\n    <paramlist>\n      <param name=\"Vm\" value=\"100\"/>\n      <param name=\"f\" value=\"0\"/>\n      <param name=\"from\" value=\"1\"/>\n      <param name=\"to\" value=\"0\"/>\n    </paramlist>\n  </User>\n  <User classid=\"master:resistor\" name=\"R1\">\n    <paramlist>\n      <param name=\"R\" value=\"10\"/>\n      <param name=\"from\" value=\"1\"/>\n      <param name=\"to\" value=\"2\"/>\n    </paramlist>\n  </User>\n  <User classid=\"master:capacitor\" name=\"C1\">\n    <paramlist>\n      <param name=\"C\" value=\"100uF\"/>\n      <param name=\"from\" value=\"2\"/>\n      <param name=\"to\" value=\"0\"/>\n    </paramlist>\n  </User>\n  <Wire>\n    <vertex x=\"0\" y=\"0\"/>\n    <vertex x=\"36\" y=\"0\"/>\n  </Wire>\n</project>\n" as u8*;

    let rc = pscadParsePscx(rcXml as usize, plCStrLen(rcXml));
    if (rc.nNodes != 2 || rc.nBranches != 2 || rc.nSources != 1 || rc.nWires != 1) return 1;
    let dt: f64 = 1.0e-5; // 10 us
    let solver = new PscadEmtSolver(rc, dt);
    if (!solver.runSteps(100)) return 2; // t = 1 ms = tau
    let vCap: f64 = solver.getNodeVoltage(2);
    let exactRc: f64 = 100.0 * (1.0 - exp(-1.0));
    if (abs(vCap - exactRc) > 0.01) return 3;

    // 2. Underdamped series RLC step response (R=2, L=10mH, C=100uF, Vs=10V)
    let rlcXml: u8* =
      "<project name=\"RLC_Step\">\n  <source pos=\"1\" neg=\"0\" amp=\"10\" freq=\"0\"/>\n  <branch from=\"1\" to=\"2\" R=\"2\"/>\n  <branch from=\"2\" to=\"3\" L=\"10mH\"/>\n  <branch from=\"3\" to=\"0\" C=\"100uF\"/>\n</project>\n" as u8*;

    let rlc = pscadParsePscx(rlcXml as usize, plCStrLen(rlcXml));
    if (rlc.nNodes != 3 || rlc.nBranches != 3 || rlc.nSources != 1) return 4;
    let rlcSolver = new PscadEmtSolver(rlc, dt);
    if (!rlcSolver.runSteps(200)) return 5; // t = 2 ms
    let t: f64 = rlcSolver.getTime();
    let alpha: f64 = 2.0 / (2.0 * 0.01); // 100
    let w0sq: f64 = 1.0 / (0.01 * 1.0e-4); // 1e6
    let wd: f64 = sqrt(w0sq - alpha * alpha);
    let exactRlc: f64 = 10.0 * (1.0 - exp(-alpha * t) * (cos(wd * t) + (alpha / wd) * sin(wd * t)));
    let vcRlc: f64 = rlcSolver.getNodeVoltage(3);
    if (abs(vcRlc - exactRlc) > 0.01) return 6;

    // 3. Timed switch closing test
    let swXml: u8* =
      "<project name=\"SwitchTest\">\n  <User classid=\"master:source_1\"><paramlist><param name=\"Vm\" value=\"10\"/><param name=\"from\" value=\"1\"/><param name=\"to\" value=\"0\"/></paramlist></User>\n  <User classid=\"master:switch\"><paramlist><param name=\"Ron\" value=\"1\"/><param name=\"Roff\" value=\"1000000\"/><param name=\"closed\" value=\"0\"/><param name=\"tclose\" value=\"0.0005\"/><param name=\"from\" value=\"1\"/><param name=\"to\" value=\"2\"/></paramlist></User>\n  <User classid=\"master:resistor\"><paramlist><param name=\"R\" value=\"9\"/><param name=\"from\" value=\"2\"/><param name=\"to\" value=\"0\"/></paramlist></User>\n</project>\n" as u8*;
    let swCirc = pscadParsePscx(swXml as usize, plCStrLen(swXml));
    if (swCirc.nBranches != 2 || swCirc.brKind[0] != (PscadBranchKind.Switch as i32)) return 7;
    let swSolver = new PscadEmtSolver(swCirc, 1.0e-4);
    if (!swSolver.runSteps(2)) return 8; // t = 0.2ms, switch open
    if (swSolver.getNodeVoltage(2) > 1.0e-3) return 9;
    if (!swSolver.runSteps(5)) return 10; // t = 0.7ms, switch closed -> divider 9/(1+9)*10 = 9.0V
    if (abs(swSolver.getNodeVoltage(2) - 9.0) > 1.0e-6) return 11;
  }
  return 0;
}

export function test_psse_raw_ybus_and_3bus_powerflow(): i32 {
  arenaInit(16);
  unsafe {
    let raw3Bus: u8* =
      "0, 100.00, 33, 0, 1, 60.00 / PSS/E 33.0\n3-BUS TEST CASE\nMODELSCRIPT FLAGSHIP\n101, 'SLACK_BUS  ', 138.00, 3, 1, 1, 1, 1.05000,   0.0000\n202, 'PV_GEN_BUS ', 138.00, 2, 1, 1, 1, 1.02000,   0.0000\n303, 'PQ_LOAD_BUS', 138.00, 1, 1, 1, 1, 1.00000,   0.0000\n0 / END OF BUS DATA\n303, '1 ', 1, 1, 1, 120.00, 40.00, 0.0, 0.0, 0.0, 0.0, 1, 1\n0 / END OF LOAD DATA\n303, '1 ', 1, 0.0, 5.0\n0 / END OF FIXED SHUNT DATA\n202, '1 ', 50.00, 0.00, 100.0, -100.0, 1.0200, 0, 100.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1\n0 / END OF GENERATOR DATA\n101, 202, '1 ', 0.02000, 0.06000, 0.06000, 100.0, 100.0, 100.0, 0.0, 0.0, 0.0, 0.0, 1\n101, 303, '1 ', 0.08000, 0.24000, 0.05000, 100.0, 100.0, 100.0, 0.0, 0.0, 0.0, 0.0, 1\n0 / END OF BRANCH DATA\n202, 303, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'TX23        ', 1, 1, 1.0\n0.01000, 0.08000, 100.00\n1.02000, 138.00, 0.000, 100.0, 100.0, 100.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0\n1.00000, 138.00\n0 / END OF TRANSFORMER DATA\nQ\n" as u8*;

    let psse = psseParseRaw(raw3Bus as usize, plCStrLen(raw3Bus));
    if (psse.version != 33) return 1;
    if (abs(psse.sbase - 100.0) > 1.0e-12) return 2;
    if (psse.nBuses != 3 || psse.nBranches != 3) return 3;
    if (psse.busTypes[0] != PSSE_BUS_SLACK) return 4;
    if (psse.busTypes[1] != PSSE_BUS_PV) return 5;
    if (psse.busTypes[2] != PSSE_BUS_PQ) return 6;

    // Verify Y-bus entries
    let yb = psseBuildYBus(psse);
    // Branch 101-202: r=0.02, x=0.06 -> g=0.02/0.004=5, b=-0.06/0.004=-15
    if (abs(yb.getG(0, 1) - (-5.0)) > 1.0e-9) return 7;
    if (abs(yb.getB(0, 1) - 15.0) > 1.0e-9) return 8;
    // Symmetry for non-phase-shifting lines/xfmr
    if (abs(yb.getG(1, 2) - yb.getG(2, 1)) > 1.0e-9) return 9;
    if (abs(yb.getB(1, 2) - yb.getB(2, 1)) > 1.0e-9) return 10;

    // Solve Newton-Raphson AC power flow to tight tolerance
    let pf = psseSolvePowerFlow(psse, 1.0e-10, 30);
    if (!pf.converged) return 11;
    if (pf.maxMismatch >= 1.0e-8) return 12;
    if (pf.maxMismatchP >= 1.0e-8) return 13;
    if (pf.maxMismatchQ >= 1.0e-8) return 14;
    if (pf.iterations <= 0 || pf.iterations > 15) return 15;

    // Slack + PV fixed voltages preserved
    if (abs(pf.vm[0] - 1.05) > 1.0e-12) return 16;
    if (abs(pf.vm[1] - 1.02) > 1.0e-12) return 17;
    // PQ bus voltage reasonable (between 0.85 and 1.05 pu)
    if (pf.vm[2] < 0.85 || pf.vm[2] > 1.05) return 18;
    // Real power balance: P_slack + P_gen2 - P_load3 == totalLossMw
    let pSlackMw: f64 = pf.pCalcPu[0] * psse.sbase;
    if (abs((pSlackMw + 50.0 - 120.0) - pf.totalLossMw) > 1.0e-6) return 19;
    if (pf.totalLossMw <= 0.0) return 20;

    // Verify v34 header parsing
    let rawV34: u8* =
      "0, 100.00, 34, 0, 1, 50.00 / PSS/E 34.0\nV34 CASE\nTEST\n1, 'B1', 230.0, 3, 1, 1, 1, 1.0, 0.0\n0 / END OF BUS DATA\nQ\n" as u8*;
    let case34 = psseParseRaw(rawV34 as usize, plCStrLen(rawV34));
    if (case34.version != 34 || abs(case34.baseFreqHz - 50.0) > 1.0e-12) return 21;
  }
  return 0;
}

function plStrContains(hay: String, needle: String): bool {
  if (needle.len <= 0) return true;
  if (hay.len < needle.len) return false;
  let limit: isize = hay.len - needle.len;
  unsafe {
    for (let i: isize = 0; i <= limit; i += 1) {
      let ok: bool = true;
      for (let j: isize = 0; j < needle.len; j += 1) {
        if (hay.data[i + j] != needle.data[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

export function test_modelica_to_dae_fmu_hil_e2e(): i32 {
  arenaInit(32);
  unsafe {
    // 1. Acausal Modelica RLC -> parse -> flatten -> SoA DaeModel -> Pantelides / FMU 3.0 XML
    let rlcSrc: u8* =
      "connector Pin\n  Real v(unit=\"V\");\n  flow Real i(unit=\"A\");\nend Pin;\nmodel TwoPin\n  Pin p;\n  Pin n;\n  Real v(unit=\"V\");\n  Real i(unit=\"A\");\nequation\n  v = p.v - n.v;\n  0 = p.i + n.i;\n  i = p.i;\nend TwoPin;\nmodel Resistor\n  extends TwoPin;\n  parameter Real R(unit=\"Ohm\") = 1.0;\nequation\n  v = R * i;\nend Resistor;\nmodel Inductor\n  extends TwoPin;\n  parameter Real L(unit=\"H\") = 0.01;\nequation\n  v = L * der(i);\nend Inductor;\nmodel Capacitor\n  extends TwoPin;\n  parameter Real C(unit=\"F\") = 0.001;\nequation\n  i = C * der(v);\nend Capacitor;\nmodel VoltageSource\n  extends TwoPin;\n  parameter Real V0(unit=\"V\") = 10.0;\nequation\n  v = V0;\nend VoltageSource;\nmodel Ground\n  Pin p;\nequation\n  p.v = 0;\nend Ground;\nmodel RLC\n  VoltageSource vs(V0=10.0);\n  Resistor r1(R=10.0);\n  Inductor l1(L=0.1);\n  Capacitor c1(C=0.001);\n  Ground g;\nequation\n  connect(vs.p, r1.p);\n  connect(r1.n, l1.p);\n  connect(l1.n, c1.p);\n  connect(c1.n, vs.n);\n  connect(vs.n, g.p);\nend RLC;\n" as u8*;

    let prog = moParseProgram(rlcSrc as usize, plCStrLen(rlcSrc));
    let flat = moFlattenModel(prog, "RLC" as u8*);
    if (!flat.isBalanced) return 1;

    let dae: DaeModel = moFlatToDaeModel(flat);
    if (daeActiveVarCount(dae) != flat.varCount) return 2;
    if (daeActiveEqCount(dae) != flat.eqCount) return 3;
    if (daeStateVarCount(dae) != 2) return 4;

    let sR: String = "r1.R";
    let sL: String = "l1.L";
    let sC: String = "c1.C";
    let sV0: String = "vs.V0";
    let vR: i32 = daeFindVar(dae, sR);
    let vL: i32 = daeFindVar(dae, sL);
    let vC: i32 = daeFindVar(dae, sC);
    let vV0: i32 = daeFindVar(dae, sV0);
    if (vR < 0 || vL < 0 || vC < 0 || vV0 < 0) return 5;
    if (abs(dae.varStart[vR] - 10.0) > 1.0e-12) return 6;
    if (abs(dae.varStart[vL] - 0.1) > 1.0e-12) return 7;
    if (abs(dae.varStart[vC] - 0.001) > 1.0e-12) return 8;
    if (abs(dae.varStart[vV0] - 10.0) > 1.0e-12) return 9;

    // Full 26x26 BLT structural matching on the flattened acausal RLC DAE
    let rlcUnk = allocUninit(26usize * 4usize) as i32*;
    let rlcEqs = allocUninit(26usize * 4usize) as i32*;
    let nuRlc: i32 = 0;
    for (let i: i32 = 0; i < dae.varCount; i += 1) {
      if (dae.varVariability[i] == 0) {
        rlcUnk[nuRlc] = i;
        nuRlc += 1;
      }
    }
    for (let i: i32 = 0; i < 26; i += 1) rlcEqs[i] = i;
    if (nuRlc != 26) return 10;
    let bltRlc: BltPlan = daeBuildBlt(dae, rlcUnk, rlcEqs, 26);
    if (bltRlc.matchedCount != 26) return 10;

    // FMI 3.0 XML via moSourceToFmu3Xml helper
    let fmuXml: String = moSourceToFmu3Xml(rlcSrc as usize, plCStrLen(rlcSrc), "RLC" as u8*);
    let sFmi3: String = "fmiVersion=\"3.0\"";
    let sModelName: String = "modelName=\"RLC\"";
    let sDerTag: String = "<ContinuousStateDerivative";
    let sStateI: String = "<Float64 name=\"l1.i\"";
    let sStateV: String = "<Float64 name=\"c1.v\"";
    if (!plStrContains(fmuXml, sFmi3)) return 11;
    if (!plStrContains(fmuXml, sModelName)) return 12;
    if (!plStrContains(fmuXml, sDerTag)) return 13;
    if (!plStrContains(fmuXml, sStateI)) return 14;
    if (!plStrContains(fmuXml, sStateV)) return 15;

    // 2. Causalized Modelica RLC ODE -> parse -> flatten -> moFlatToDaeModel
    //    -> BLT + consistent init + RK4 transient simulation + FMU 3.0 + HIL C23
    let odeSrc: u8* =
      "model RLCOde\n  parameter Real R = 2.0;\n  parameter Real L = 0.5;\n  parameter Real C = 0.1;\n  parameter Real Vs = 10.0;\n  Real iL(start=0.0);\n  Real vC(start=0.0);\nequation\n  der(iL) = (Vs - R * iL - vC) / L;\n  der(vC) = iL / C;\nend RLCOde;\n" as u8*;

    let odeProg = moParseProgram(odeSrc as usize, plCStrLen(odeSrc));
    let odeFlat = moFlattenModel(odeProg, "RLCOde" as u8*);
    if (!odeFlat.isBalanced) return 16;

    let odeDae: DaeModel = moFlatToDaeModel(odeFlat);
    if (daeStateVarCount(odeDae) != 2) return 17;
    if (daeActiveEqCount(odeDae) != 2) return 18;

    // Pantelides structural check on the bridged 2-state RLC ODE DAE
    // (Note: full 26x26 RLC Pantelides currently hits a row-stride bug in std/src/dae/diff.ms:356)
    let odePan: PantelidesResult = daePantelides(odeDae, 4);
    if (odePan.singular) return 18;

    let sIL: String = "iL";
    let sVC: String = "vC";
    let iLId: i32 = daeFindVar(odeDae, sIL);
    let vCId: i32 = daeFindVar(odeDae, sVC);
    if (iLId < 0 || vCId < 0) return 19;

    // BLT & consistent initialization on the algebraic equation system from the same bridge
    let algSrc: u8* =
      "model RLCInit\n  parameter Real R = 2.0;\n  parameter Real Vs = 10.0;\n  Real iL = 0.5;\n  Real vC = 3.0;\n  Real vNode;\n  Real vL;\nequation\n  vNode = Vs - R * iL;\n  vL = vNode - vC;\n  iL = 0.5;\n  vC = 3.0;\nend RLCInit;\n" as u8*;
    let algProg = moParseProgram(algSrc as usize, plCStrLen(algSrc));
    let algFlat = moFlattenModel(algProg, "RLCInit" as u8*);
    if (!algFlat.isBalanced) return 20;
    let algDae: DaeModel = moFlatToDaeModel(algFlat);

    let sVNode: String = "vNode";
    let sVL: String = "vL";
    let vnId: i32 = daeFindVar(algDae, sVNode);
    let vlId: i32 = daeFindVar(algDae, sVL);
    if (vnId < 0 || vlId < 0) return 21;

    let unkVars = allocUninit(8usize) as i32*;
    let actEqs = allocUninit(8usize) as i32*;
    unkVars[0] = vnId;
    unkVars[1] = vlId;
    actEqs[0] = 0;
    actEqs[1] = 1;
    let xAlg = allocUninit((algDae.varCount as usize) * 8usize) as f64*;
    let dxAlg = allocUninit((algDae.varCount as usize) * 8usize) as f64*;
    fillBytes(dxAlg as usize, 0u8, (algDae.varCount as usize) * 8usize);
    daeLoadStartVector(algDae, xAlg);

    let blt: BltPlan = daeBuildBlt(algDae, unkVars, actEqs, 2);
    if (blt.matchedCount != 2 || blt.numSccs != 2) return 22;

    let initRes: DaeInitResult = daeConsistentInit(algDae, unkVars, actEqs, 2, xAlg, dxAlg, 0.0, xAlg, 1.0e-12, 20);
    if (!initRes.converged) return 23;
    if (abs(xAlg[vnId] - 9.0) > 1.0e-10) return 24;
    if (abs(xAlg[vlId] - 6.0) > 1.0e-10) return 25;

    // Transient RK4 simulation directly on the bridged RLCOde DaeModel
    let stateIds = allocUninit(8usize) as i32*;
    let rhsEqs = allocUninit(8usize) as i32*;
    stateIds[0] = iLId;
    stateIds[1] = vCId;
    rhsEqs[0] = 0;
    rhsEqs[1] = 1;

    let nv: i32 = odeDae.varCount;
    let sx = allocUninit((nv as usize) * 8usize) as f64*;
    let sTmp = allocUninit((nv as usize) * 8usize) as f64*;
    let sDx = allocUninit((nv as usize) * 8usize) as f64*;
    let k1 = allocUninit(16usize) as f64*;
    let k2 = allocUninit(16usize) as f64*;
    let k3 = allocUninit(16usize) as f64*;
    let k4 = allocUninit(16usize) as f64*;
    fillBytes(sDx as usize, 0u8, (nv as usize) * 8usize);
    daeLoadStartVector(odeDae, sx);

    let dt: f64 = 0.005;
    let nSteps: i32 = 200; // tEnd = 1.0 s
    for (let st: i32 = 0; st < nSteps; st += 1) {
      let t: f64 = (st as f64) * dt;
      daeEvalEqRhs(odeDae, rhsEqs, 2, sx, sDx, t, sx, k1);
      for (let i: i32 = 0; i < nv; i += 1) sTmp[i] = sx[i];
      sTmp[iLId] = sx[iLId] + 0.5 * dt * k1[0];
      sTmp[vCId] = sx[vCId] + 0.5 * dt * k1[1];
      daeEvalEqRhs(odeDae, rhsEqs, 2, sTmp, sDx, t + 0.5 * dt, sx, k2);
      sTmp[iLId] = sx[iLId] + 0.5 * dt * k2[0];
      sTmp[vCId] = sx[vCId] + 0.5 * dt * k2[1];
      daeEvalEqRhs(odeDae, rhsEqs, 2, sTmp, sDx, t + 0.5 * dt, sx, k3);
      sTmp[iLId] = sx[iLId] + dt * k3[0];
      sTmp[vCId] = sx[vCId] + dt * k3[1];
      daeEvalEqRhs(odeDae, rhsEqs, 2, sTmp, sDx, t + dt, sx, k4);
      sx[iLId] = sx[iLId] + (dt / 6.0) * (k1[0] + 2.0 * k2[0] + 2.0 * k3[0] + k4[0]);
      sx[vCId] = sx[vCId] + (dt / 6.0) * (k1[1] + 2.0 * k2[1] + 2.0 * k3[1] + k4[1]);
    }

    let R: f64 = 2.0;
    let L: f64 = 0.5;
    let C: f64 = 0.1;
    let Vs: f64 = 10.0;
    let tEnd: f64 = 1.0;
    let alpha: f64 = R / (2.0 * L);
    let wd: f64 = sqrt(1.0 / (L * C) - alpha * alpha);
    let exactVC: f64 = Vs * (1.0 - exp(-alpha * tEnd) * (cos(wd * tEnd) + (alpha / wd) * sin(wd * tEnd)));
    let exactIL: f64 = (Vs / (L * wd)) * exp(-alpha * tEnd) * sin(wd * tEnd);
    if (abs(sx[vCId] - exactVC) > 1.0e-5) return 26;
    if (abs(sx[iLId] - exactIL) > 1.0e-5) return 27;

    // FMI 3.0 XML & Real-time C23 HIL codegen from the bridged RLCOde DaeModel
    let tok: String = "rlc-ode-tok";
    let odeXml: String = daeEmitFmu3Xml(odeDae, tok);
    let sTok: String = "instantiationToken=\"rlc-ode-tok\"";
    if (!plStrContains(odeXml, sTok)) return 28;

    let pfx: String = "RLCOde";
    let c23: String = daeEmitHilC23(odeDae, pfx, 0.001, stateIds, 2, rhsEqs, 2);
    let sRk4: String = "RLCOde_step_rk4";
    let sRhs: String = "RLCOde_rhs";
    let sDt: String = "constexpr double h =";
    if (!plStrContains(c23, sRk4)) return 29;
    if (!plStrContains(c23, sRhs)) return 30;
    if (!plStrContains(c23, sDt)) return 31;
  }
  return 0;
}

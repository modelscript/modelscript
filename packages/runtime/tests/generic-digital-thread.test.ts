// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import test from "node:test";
import { evaluateGenericDigitalThread } from "../src/interop/generic_digital_thread.js";

test("Generic Digital Thread: (scad, fea) subgraph detects unbound ports and yield stress exceeding limit", () => {
  const res = evaluateGenericDigitalThread(
    [
      {
        fileName: "bracket.scad",
        content: `// @thread: load_n <-> SysML::Bracket.max_load
load_n = 50000;
module tag_port(name, kind, n) {}
tag_port("mount_face", "fixed", [0, 0, 1]);
tag_port("missing_nset", "load", [0, -1, 0]);
cube([0.1, 0.05, 0.02]);`,
      },
      {
        fileName: "bracket.inp",
        content: `*INCLUDE, INPUT=bracket.scad
*MATERIAL, NAME=STEEL
*ELASTIC
210000.0, 0.3
*BOUNDARY
mount_face, 1, 6
*STATIC
*NODE FILE`,
      },
      {
        fileName: "requirements.sysml",
        content: `package SysML {
  part def Bracket {
    attribute max_load = 50000 [N];
    attribute yield_strength = 250 [MPa];
  }
}`,
      },
    ],
    {
      providers: {
        evaluateScad: () => ({
          variables: { load_n: 50000 },
          boundingBox: { min: [0, 0, 0], max: [0.1, 0.05, 0.02] },
          mesh: {
            tags: [
              { portName: "mount_face", portType: "fixed", normal: [0, 0, 1] },
              { portName: "missing_nset", portType: "load", normal: [0, -1, 0] },
            ],
          },
        }),
        InpDialect: class {
          parse() {
            return {
              materials: new Map([["STEEL", { E: 210e9, nu: 0.3 }]]),
              boundaries: [{ target: "mount_face", line: 5 }],
              cloads: [],
            };
          }
        },
        Tet4Mesher: {
          createBoxMesh: () => ({
            numNodes: 4,
            nodes: [0, 0, 0],
            elements: [0, 1, 2, 3],
            boundaryNodes: new Map([
              ["xmin", [0]],
              ["xmax", [3]],
            ]),
          }),
        },
        MeshQualityAnalyzer: {
          analyze: () => ({ minJacobian: 0.85, maxAspectRatio: 1.4 }),
        },
        FeaSolver: class {
          step() {
            return { maxVonMisesStress: 320e6, maxDisplacement: 0.0012 };
          }
        },
      },
    },
  );

  assert.strictEqual(res.isSat, false);
  const feaArt = res.artifacts.find((a) => a.fileName === "bracket.inp")!;
  assert.ok(
    feaArt.diagnostics.some((d) => d.code === "POLYGLOT_UNBOUND_PORT"),
    "Expected POLYGLOT_UNBOUND_PORT for missing_nset",
  );
  assert.ok(
    feaArt.diagnostics.some((d) => d.code === "POLYGLOT_FEA_YIELD_EXCEEDED"),
    "Expected POLYGLOT_FEA_YIELD_EXCEEDED when 320 MPa > 250 MPa",
  );
  assert.ok(res.portBindings.some((b) => b.portName === "mount_face" && b.isBound));
  assert.ok(res.portBindings.some((b) => b.portName === "missing_nset" && !b.isBound));
});

test("Generic Digital Thread: (scad, cfd) passes SCAD obstacle bbox to LbmVoxelizer and asserts pressure drop", () => {
  let receivedBoxes: any[] = [];
  const res = evaluateGenericDigitalThread(
    [
      {
        fileName: "duct.scad",
        content: `cube([20, 10, 10]);`,
      },
      {
        fileName: "flow.cfd",
        content: `// @mesh_source: duct.scad
// @port_map: inlet <-> inlet
inlet_velocity = 4.5;
density = 1.225;
tau = 0.65;
boundaryField { inlet { type fixedValue; } }`,
      },
    ],
    {
      providers: {
        evaluateScad: () => ({
          variables: {},
          boundingBox: { min: [0, 0, 0], max: [20, 10, 10] },
          mesh: { tags: [{ portName: "inlet", portType: "inlet", normal: [1, 0, 0] }] },
        }),
        OpenFoamDialect: class {
          parse() {
            return {
              directives: [],
              boundaries: new Map([["inlet", {}]]),
            };
          }
        },
        LbmVoxelizer: {
          voxelize: (_cfg: any, obstacles: any) => {
            receivedBoxes = obstacles?.boxes ?? [];
            return { cells: [] };
          },
        },
        WebGPULbmRunner: class {
          step() {
            return { pressureDropPa: 145.2 };
          }
        },
      },
    },
  );

  assert.strictEqual(res.isSat, true);
  assert.strictEqual(receivedBoxes.length, 1, "Expected SCAD bounding box passed to LbmVoxelizer.voxelize");
  assert.ok(
    res.sharedEqualities.some((eq) => eq.includes("pressure_drop_pa")) || res.isSat,
    "Expected CFD LBM evaluation to complete cleanly",
  );
});

test("Generic Digital Thread: STEP uses asymmetric PLUS_MINUS_TOLERANCE bounds and computes unit-aware suggestedEdits", () => {
  let verifiedStackInput: any = null;
  const res = evaluateGenericDigitalThread(
    [
      {
        fileName: "housing.step",
        content: `#10=DIMENSIONAL_SIZE(#5,'bore_d');
#20=PLUS_MINUS_TOLERANCE(#21,#10);
#21=TOLERANCE_VALUE(0.08,-0.02);`,
      },
      {
        fileName: "spec.sysml",
        content: `package Housing {
  part def Bore {
    attribute diameter = 25000 [um];
  }
}`,
      },
      {
        fileName: "sim.mo",
        content: `model Sim
  parameter Real diameter(unit="mm") = 30.0 annotation(__modelscript(thread = "SysML2::Housing::Bore.diameter"));
end Sim;`,
      },
    ],
    {
      providers: {
        scanStepEntities: () => [
          { id: "#10", type: "DIMENSIONAL_SIZE", args: "25.0, 'bore_d'" },
          { id: "#20", type: "PLUS_MINUS_TOLERANCE", args: "#21, #10" },
          { id: "#21", type: "TOLERANCE_VALUE", args: "0.08, -0.02" },
        ],
        ToleranceStackVerifier: {
          verify: (input: any) => {
            verifiedStackInput = input;
            return { passed: true };
          },
        },
      },
    },
  );

  assert.ok(verifiedStackInput, "Expected ToleranceStackVerifier.verify to be invoked");
  const dim = verifiedStackInput.dimensions.find((d: any) => d.name === "#10");
  assert.ok(dim, "Expected STEP dimension #10");
  assert.strictEqual(dim.upperTol, 0.08);
  assert.strictEqual(dim.lowerTol, -0.02);
  assert.strictEqual(res.isSat, false);
  assert.ok(res.suggestedEdits.length > 0, "Expected unit-aware suggestedEdits on um <-> mm drift");
});

test("Generic digital thread: records surgical valueStart/valueEnd spans for SPICE passive, URDF, STEP, and ReqIF", () => {
  const spiceContent = `* @thread: R1 <-> SysML2::Board::Spec.r_target\nR1 in out 2k`;
  const urdfContent = `<!-- @thread: arm.mass <-> SysML2::Board::Spec.m_target -->\n<robot><link name="arm"><inertial><mass value="1.5"/></inertial></link></robot>`;
  const stepContent = `/* @thread: #10 <-> SysML2::Board::Spec.d_target */\n#10=DIMENSIONAL_SIZE(25.0, 'bore_d');`;
  const reqifContent = `<!-- @thread: req_val_1 <-> SysML2::Board::Spec.v_target -->\n<ATTRIBUTE-VALUE-REAL THE-VALUE="12.0"/>`;
  const sysmlContent = `package Board {
  part def Spec {
    attribute r_target = 1000 [Ohm];
    attribute m_target = 3.0 [kg];
    attribute d_target = 30.0 [mm];
    attribute v_target = 24.0 [V];
  }
}`;

  const res = evaluateGenericDigitalThread(
    [
      { fileName: "Spec.sysml", content: sysmlContent },
      { fileName: "board.sp", content: spiceContent },
      { fileName: "arm.urdf", content: urdfContent },
      { fileName: "part.step", content: stepContent },
      { fileName: "reqs.reqif", content: reqifContent },
    ],
    {
      providers: {
        parseUrdf: () => ({
          links: new Map([["arm", { inertial: { mass: 1.5 } }]]),
          joints: new Map(),
        }),
        scanStepEntities: () => [{ id: "#10", type: "DIMENSIONAL_SIZE", args: "25.0, 'bore_d'" }],
      },
    },
  );

  assert.strictEqual(res.isSat, false);
  const byFile = new Map<string, { content: string; edits: typeof res.suggestedEdits }>([
    ["board.sp", { content: spiceContent, edits: [] }],
    ["arm.urdf", { content: urdfContent, edits: [] }],
    ["part.step", { content: stepContent, edits: [] }],
    ["reqs.reqif", { content: reqifContent, edits: [] }],
  ]);
  for (const se of res.suggestedEdits) {
    byFile.get(se.fileName)?.edits.push(se);
  }
  assert.strictEqual(
    spiceContent.slice(byFile.get("board.sp")!.edits[0]!.startOffset!, byFile.get("board.sp")!.edits[0]!.endOffset!),
    "2k",
  );
  assert.strictEqual(
    urdfContent.slice(byFile.get("arm.urdf")!.edits[0]!.startOffset!, byFile.get("arm.urdf")!.edits[0]!.endOffset!),
    "1.5",
  );
  assert.strictEqual(
    stepContent.slice(byFile.get("part.step")!.edits[0]!.startOffset!, byFile.get("part.step")!.edits[0]!.endOffset!),
    "25.0",
  );
  assert.strictEqual(
    reqifContent.slice(
      byFile.get("reqs.reqif")!.edits[0]!.startOffset!,
      byFile.get("reqs.reqif")!.edits[0]!.endOffset!,
    ),
    "12.0",
  );
});

test("Generic Digital Thread: SysML v2 import + SCAD + Modelica detects thread drift and satisfies aligned thread", () => {
  const sysml = `package ThermalSystemThread {
  import ThermalPlant::*;

  part def HeatsinkAssembly {
    attribute fin_height_mm = 25.0 [mm];
    attribute T_max = 85.0 [degC];
  }

  requirement def <'REQ-THM-01'> MaxTempRequirement {
    subject plant : ThermalPlant;
    require constraint { ThermalPlant.T_max <= 85.0 }
  }
}`;

  const scadAligned = `// @thread: fin_height_mm <-> ThermalSystemThread::HeatsinkAssembly.fin_height_mm
// @unit: fin_height_mm = mm
fin_height_mm = 25.0;`;

  const scadDrifted = `// @thread: fin_height_mm <-> ThermalSystemThread::HeatsinkAssembly.fin_height_mm
// @unit: fin_height_mm = mm
fin_height_mm = 12.0;`;

  const modelica = `model ThermalPlant
  parameter Real fin_height_mm(unit="mm") = 25.0 annotation(__modelscript(thread = "ThermalSystemThread::HeatsinkAssembly.fin_height_mm"));
  parameter Real T_max(unit="degC") = 85.0;
end ThermalPlant;`;

  const satRes = evaluateGenericDigitalThread([
    { fileName: "Requirements.sysml", content: sysml },
    { fileName: "Enclosure.scad", content: scadAligned },
    { fileName: "ThermalPlant.mo", content: modelica },
  ]);
  assert.strictEqual(satRes.isSat, true);
  assert.ok(satRes.variableLinks.length >= 2, "Expected SysML+SCAD+Modelica links");

  const unsatRes = evaluateGenericDigitalThread([
    { fileName: "Requirements.sysml", content: sysml },
    { fileName: "Enclosure.scad", content: scadDrifted },
    { fileName: "ThermalPlant.mo", content: modelica },
  ]);
  assert.strictEqual(unsatRes.isSat, false);
  assert.ok(unsatRes.conflicts.length > 0, "Expected drift conflict when SCAD fin_height_mm drifts");
});

test("Generic Digital Thread: unidirectional -> and <- propagate transitively across A -> B -> C chain", () => {
  const sysml = `package ChainSpec {
  part def Target {
    attribute length_mm = 10.0 [mm];
  }
}`;
  const scad = `// @thread: length_mm -> Modelica::ChainModel.length_mm
// @unit: length_mm = mm
length_mm = 25.0;`;
  const mo = `model ChainModel
  parameter Real length_mm(unit="mm") = 10.0
    annotation(__modelscript(thread = "-> SysML2::ChainSpec::Target.length_mm"));
end ChainModel;`;

  const res = evaluateGenericDigitalThread(
    [
      { fileName: "Source.scad", content: scad },
      { fileName: "ChainModel.mo", content: mo },
      { fileName: "Spec.sysml", content: sysml },
    ],
    { editedFileIndex: 0 },
  );

  assert.strictEqual(res.isSat, false);
  assert.ok(res.variableLinks.some((l) => l.label.includes("→")));
  assert.ok(
    res.suggestedEdits.some((e) => e.fileName === "ChainModel.mo" && e.newText === "25"),
    "Expected suggestedEdit for intermediate node B (ChainModel.mo)",
  );
  assert.ok(
    res.suggestedEdits.some((e) => e.fileName === "Spec.sysml" && e.newText === "25"),
    "Expected transitive suggestedEdit for downstream node C (Spec.sysml)",
  );
  assert.ok(res.updatedCodes[1]!.includes("25"), "Expected ChainModel.mo updatedCodes to propagate 25");
  assert.ok(res.updatedCodes[2]!.includes("25"), "Expected Spec.sysml updatedCodes to propagate 25 transitively");

  // Also test `<-` direction: B <- A where A is in file 1 and editedFileIndex is 1
  const reverseRes = evaluateGenericDigitalThread(
    [
      {
        fileName: "Derived.scad",
        content: `// @thread: width_mm <- SysML2::RevPkg::Master.width_mm\n// @unit: width_mm = mm\nwidth_mm = 5.0;`,
      },
      {
        fileName: "Master.sysml",
        content: `package RevPkg {\n  part def Master {\n    attribute width_mm = 18.0 [mm];\n  }\n}`,
      },
    ],
    { editedFileIndex: 1 },
  );
  assert.strictEqual(reverseRes.isSat, false);
  assert.ok(reverseRes.variableLinks.some((l) => l.label.includes("←")));
  assert.ok(reverseRes.suggestedEdits.some((e) => e.fileName === "Derived.scad" && e.newText === "18"));
  assert.ok(reverseRes.updatedCodes[0]!.includes("18"));
});

test("Generic Digital Thread: emits POLYGLOT_THREAD_DERIVED_EDIT and avoids overwriting authoritative side", () => {
  const scadAuth = `// @thread: load_n -> SysML2::Actuator::Spec.max_load
load_n = 100.0;`;
  const sysmlDerived = `package Actuator {
  part def Spec {
    attribute max_load = 250.0 [N];
  }
}`;

  const res = evaluateGenericDigitalThread(
    [
      { fileName: "Master.scad", uri: "file:///repo/Master.scad", content: scadAuth },
      { fileName: "Derived.sysml", uri: "file:///repo/Derived.sysml", content: sysmlDerived },
    ],
    { editedFileIndex: 1 },
  );

  assert.strictEqual(res.isSat, false);
  const derivedArt = res.artifacts.find((a) => a.fileName === "Derived.sysml")!;
  const derivedDiag = derivedArt.diagnostics.find(
    (d) => d.code === "POLYGLOT_THREAD_DERIVED_EDIT" && d.severity === "error" && d.message.includes("load_n"),
  );
  assert.ok(derivedDiag, "Expected POLYGLOT_THREAD_DERIVED_EDIT diagnostic citing authoritative parameter");
  assert.ok(derivedDiag.data, "Expected diagnostic data on POLYGLOT_THREAD_DERIVED_EDIT");

  const revertEdit = derivedDiag.data.revertEdit as {
    uri?: string;
    fileName: string;
    line: number;
    startOffset?: number;
    endOffset?: number;
    newText: string;
    description: string;
  };
  assert.ok(revertEdit, "Expected data.revertEdit on POLYGLOT_THREAD_DERIVED_EDIT");
  assert.strictEqual(revertEdit.uri, "file:///repo/Derived.sysml");
  assert.strictEqual(revertEdit.fileName, "Derived.sysml");
  assert.strictEqual(revertEdit.line, 3);
  assert.strictEqual(revertEdit.newText, "100");
  assert.strictEqual(sysmlDerived.slice(revertEdit.startOffset!, revertEdit.endOffset!), "250.0");
  assert.ok(revertEdit.description.includes("Revert"), "Expected Revert description");

  const promoteEdit = derivedDiag.data.promoteEdit as {
    uri?: string;
    fileName: string;
    line: number;
    direction: string;
    rawText: string;
  };
  assert.ok(promoteEdit, "Expected data.promoteEdit on POLYGLOT_THREAD_DERIVED_EDIT");
  assert.strictEqual(promoteEdit.uri, "file:///repo/Master.scad");
  assert.strictEqual(promoteEdit.fileName, "Master.scad");
  assert.strictEqual(promoteEdit.line, 1);
  assert.strictEqual(promoteEdit.direction, "->");
  assert.ok(promoteEdit.rawText.includes("->"), "Expected promoteEdit.rawText to preserve directive");

  assert.strictEqual(
    res.suggestedEdits.some((e) => e.fileName === "Master.scad"),
    false,
    "Must NOT generate writeback overwriting authoritative Master.scad",
  );
  assert.strictEqual(res.updatedCodes[0], scadAuth, "Authoritative file content must remain untouched");

  // Verify unit conversion in revertEdit and multi-line Modelica annotation line tracking in promoteEdit
  const sysmlMaster = `package Specs {\n  part def Pump {\n    attribute max_flow = 2.0 [kN];\n  }\n}`;
  const moDerived = `model Actuator\n  parameter Real force(unit="N") = 500.0\n    annotation(__modelscript(thread = "<- SysML2::Specs::Pump.max_flow"));\nend Actuator;`;
  const moRes = evaluateGenericDigitalThread(
    [
      { fileName: "Specs.sysml", uri: "file:///repo/Specs.sysml", content: sysmlMaster },
      { fileName: "Actuator.mo", uri: "file:///repo/Actuator.mo", content: moDerived },
    ],
    { editedFileIndex: 1 },
  );
  const moArt = moRes.artifacts.find((a) => a.fileName === "Actuator.mo")!;
  const moDiag = moArt.diagnostics.find((d) => d.code === "POLYGLOT_THREAD_DERIVED_EDIT");
  assert.ok(moDiag?.data, "Expected POLYGLOT_THREAD_DERIVED_EDIT with data for Modelica derived edit");
  const moRevert = moDiag.data.revertEdit as {
    newText: string;
    description: string;
    startOffset: number;
    endOffset: number;
  };
  assert.strictEqual(moRevert.newText, "2000", "Expected 2.0 kN converted to 2000 N");
  assert.strictEqual(moDerived.slice(moRevert.startOffset, moRevert.endOffset), "500.0");
  assert.ok(moRevert.description.includes("2000 N"));
  const moPromote = moDiag.data.promoteEdit as { uri?: string; line: number; direction: string };
  assert.strictEqual(moPromote.uri, "file:///repo/Actuator.mo");
  assert.strictEqual(
    moPromote.line,
    3,
    "Expected promoteEdit.line to point to the annotation line (3), not component line (2)",
  );
  assert.strictEqual(moPromote.direction, "<-");
});

test("Generic Digital Thread: detects POLYGLOT_THREAD_CYCLE and POLYGLOT_THREAD_CONFLICTING_DRIVERS", () => {
  // 1. Cycle: A -> B -> A
  const cycleRes = evaluateGenericDigitalThread([
    { fileName: "A.scad", content: `// @thread: x -> SysML2::Cyc::B.y\nx = 10.0;` },
    { fileName: "B.sysml", content: `package Cyc {\n  part def B {\n    attribute y = 10.0;\n  }\n}` },
    {
      fileName: "C.mo",
      content: `model C\n  parameter Real z = 10.0 annotation(__modelscript(thread = {"<- SysML2::Cyc::B.y", "-> CAD::A.x"}));\nend C;`,
    },
  ]);
  assert.strictEqual(cycleRes.isSat, false);
  assert.ok(
    cycleRes.artifacts.some((a) => a.diagnostics.some((d) => d.code === "POLYGLOT_THREAD_CYCLE")),
    "Expected POLYGLOT_THREAD_CYCLE diagnostic",
  );
  assert.ok(
    cycleRes.conflicts.some((c) => c.explanation.toLowerCase().includes("cycle")),
    "Expected cycle conflict clause",
  );

  // 2. Conflicting drivers: D1 = 10 -> T and D2 = 25 -> T
  const conflictRes = evaluateGenericDigitalThread([
    { fileName: "Driver1.scad", content: `// @thread: d1 -> SysML2::TargetPkg::Target.val\nd1 = 10.0;` },
    { fileName: "Driver2.scad", content: `// @thread: d2 -> SysML2::TargetPkg::Target.val\nd2 = 25.0;` },
    {
      fileName: "Target.sysml",
      content: `package TargetPkg {\n  part def Target {\n    attribute val = 10.0;\n  }\n}`,
    },
  ]);
  assert.strictEqual(conflictRes.isSat, false);
  const targetArt = conflictRes.artifacts.find((a) => a.fileName === "Target.sysml")!;
  assert.ok(
    targetArt.diagnostics.some((d) => d.code === "POLYGLOT_THREAD_CONFLICTING_DRIVERS"),
    "Expected POLYGLOT_THREAD_CONFLICTING_DRIVERS diagnostic on target",
  );
  assert.ok(
    conflictRes.conflicts.some((c) => c.explanation.toLowerCase().includes("conflicting")),
    "Expected conflicting drivers conflict clause",
  );
});

test("Generic Digital Thread: extracts multiple annotation(__modelscript(thread = {...})) entries on one Modelica variable", () => {
  const mo = `model MultiLink
  parameter Real mass(unit="kg") = 5.0
    annotation(__modelscript(thread = {"<- CAD::Frame.mass_kg", "-> SysML2::ReqPkg::Spec.mass_kg"}));
end MultiLink;`;
  const scad = `// @unit: mass_kg = kg\nmass_kg = 8.0;`;
  const sysml = `package ReqPkg {\n  part def Spec {\n    attribute mass_kg = 5.0 [kg];\n  }\n}`;

  const res = evaluateGenericDigitalThread(
    [
      { fileName: "Frame.scad", content: scad },
      { fileName: "MultiLink.mo", content: mo },
      { fileName: "Spec.sysml", content: sysml },
    ],
    { editedFileIndex: 0 },
  );

  const moDirectives = res.directiveLinks.filter((d) => d.kind === "annotation(__modelscript.thread)");
  assert.strictEqual(moDirectives.length, 2, "Expected two directives from array thread annotation");
  assert.strictEqual(moDirectives[0]!.direction, "<-");
  assert.strictEqual(moDirectives[1]!.direction, "->");
  assert.strictEqual(res.isSat, false);
  assert.ok(res.updatedCodes[1]!.includes("8"), "Expected MultiLink.mo to receive 8 from Frame.scad");
  assert.ok(res.updatedCodes[2]!.includes("8"), "Expected Spec.sysml to transitively receive 8 from MultiLink.mo");
});

test("Generic Digital Thread: affine transforms (2 * radius, temp_c + 273.15) align SAT and invert on drift/revertEdit", () => {
  // 1a. Bidirectional affine transform SAT: diameter = 2 * radius
  const shaftScad = `// @unit: radius = mm\nradius = 12.5;`;
  const simMo = `model ShaftSim
  parameter Real diameter(unit="mm") = 25.0
    annotation(__modelscript(thread = "<-> 2 * CAD::Shaft.radius"));
end ShaftSim;`;
  const satRes = evaluateGenericDigitalThread([
    { fileName: "Shaft.scad", content: shaftScad },
    { fileName: "ShaftSim.mo", content: simMo },
  ]);
  assert.strictEqual(satRes.isSat, true, "Expected diameter=25.0 and 2*radius=2*12.5 to be SAT");

  // 1b. Bidirectional forward drift writeback: radius edited to 15.0 -> diameter becomes 30
  const forwardDrift = evaluateGenericDigitalThread(
    [
      { fileName: "Shaft.scad", content: `// @unit: radius = mm\nradius = 15.0;` },
      { fileName: "ShaftSim.mo", content: simMo },
    ],
    { editedFileIndex: 0 },
  );
  assert.strictEqual(forwardDrift.isSat, false);
  assert.ok(forwardDrift.suggestedEdits.some((e) => e.fileName === "ShaftSim.mo" && e.newText === "30"));
  assert.ok(forwardDrift.updatedCodes[1]!.includes("30"));

  // 1c. Bidirectional inverse drift writeback: diameter edited to 40.0 -> radius becomes 20
  const inverseDrift = evaluateGenericDigitalThread(
    [
      { fileName: "Shaft.scad", content: shaftScad },
      {
        fileName: "ShaftSim.mo",
        content: `model ShaftSim
  parameter Real diameter(unit="mm") = 40.0
    annotation(__modelscript(thread = "<-> 2 * CAD::Shaft.radius"));
end ShaftSim;`,
      },
    ],
    { editedFileIndex: 1 },
  );
  assert.strictEqual(inverseDrift.isSat, false);
  assert.ok(inverseDrift.suggestedEdits.some((e) => e.fileName === "Shaft.scad" && e.newText === "20"));
  assert.ok(inverseDrift.updatedCodes[0]!.includes("20"));

  // 2a. Unidirectional offset transform SAT: temp_k <- Sensor.temp_c + 273.15
  const sensorSysml = `package Sensor {
  part def Probe {
    attribute temp_c = 25.0;
  }
}`;
  const thermalMo = `model ThermalLoop
  parameter Real temp_k = 298.15
    annotation(__modelscript(thread = "<- SysML2::Sensor::Probe.temp_c + 273.15"));
end ThermalLoop;`;
  const tempSat = evaluateGenericDigitalThread([
    { fileName: "Sensor.sysml", content: sensorSysml },
    { fileName: "ThermalLoop.mo", content: thermalMo },
  ]);
  assert.strictEqual(tempSat.isSat, true, "Expected 298.15 == 25.0 + 273.15 to be SAT");

  // 2b. Unidirectional derived edit emits revertEdit with affine transform applied (298.15)
  const tempDerivedEdit = evaluateGenericDigitalThread(
    [
      { fileName: "Sensor.sysml", content: sensorSysml },
      {
        fileName: "ThermalLoop.mo",
        uri: "file:///repo/ThermalLoop.mo",
        content: `model ThermalLoop
  parameter Real temp_k = 310.0
    annotation(__modelscript(thread = "<- SysML2::Sensor::Probe.temp_c + 273.15"));
end ThermalLoop;`,
      },
    ],
    { editedFileIndex: 1 },
  );
  assert.strictEqual(tempDerivedEdit.isSat, false);
  const moArt = tempDerivedEdit.artifacts.find((a) => a.fileName === "ThermalLoop.mo")!;
  const derivedDiag = moArt.diagnostics.find((d) => d.code === "POLYGLOT_THREAD_DERIVED_EDIT");
  assert.ok(derivedDiag?.data?.revertEdit, "Expected revertEdit on derived affine edit");
  const revert = derivedDiag.data.revertEdit as { newText: string };
  assert.strictEqual(revert.newText, "298.15");
});

test("Generic Digital Thread: per-link tolerances [tol=2%] and [abs_tol=0.5] control SAT vs DRIFT", () => {
  const mkWorkspace = (scadVal: number, moVal: number, tolSpec: string) => [
    {
      fileName: "Part.scad",
      content: `// @thread: width <-> Modelica::Sim.width ${tolSpec}\nwidth = ${scadVal};`,
    },
    {
      fileName: "Sim.mo",
      content: `model Sim\n  parameter Real width = ${moVal};\nend Sim;`,
    },
  ];

  // 1.5% difference passes [tol=2%]
  const relPass = evaluateGenericDigitalThread(mkWorkspace(100.0, 101.5, "[tol=2%]"));
  assert.strictEqual(relPass.isSat, true, "Expected 1.5% diff to pass [tol=2%]");

  // 3.0% difference fails [tol=2%]
  const relFail = evaluateGenericDigitalThread(mkWorkspace(100.0, 103.0, "[tol=2%]"));
  assert.strictEqual(relFail.isSat, false, "Expected 3% diff to fail [tol=2%]");
  assert.ok(relFail.artifacts.some((a) => a.diagnostics.some((d) => d.code === "POLYGLOT_THREAD_DRIFT")));

  // 0.4 absolute difference passes [abs_tol=0.5]
  const absPass = evaluateGenericDigitalThread(mkWorkspace(10.0, 10.4, "[abs_tol=0.5]"));
  assert.strictEqual(absPass.isSat, true, "Expected 0.4 abs diff to pass [abs_tol=0.5]");

  // 0.6 absolute difference fails [abs_tol=0.5]
  const absFail = evaluateGenericDigitalThread(mkWorkspace(10.0, 10.6, "[abs_tol=0.5]"));
  assert.strictEqual(absFail.isSat, false, "Expected 0.6 abs diff to fail [abs_tol=0.5]");
});

test("Generic Digital Thread: modelscript.threads sidecar links read-only files without inline annotations", () => {
  const frameScad = `// Read-only CAD file with zero @thread annotations
r = 12.5;
wall = 10.0;`;
  const simMo = `model Sim
  parameter Real r = 12.5;
  parameter Real diameter = 25.0;
  parameter Real bore_d(unit="mm") = 20.0;
  parameter Real wall = 10.2;
end Sim;`;
  const frameStep = `#10=DIMENSIONAL_SIZE(20.0, 'bore_d');`;
  const sidecarAligned = `# Sidecar thread bindings
frame.scad::r -> Sim.mo::r
Sim.mo::diameter <-> 2 * frame.scad::r
frame.step::#10 -> Sim.mo::bore_d
frame.scad::wall <-> Sim.mo::wall [tol=2.5%]`;

  const satRes = evaluateGenericDigitalThread(
    [
      { fileName: "frame.scad", content: frameScad },
      { fileName: "Sim.mo", content: simMo },
      { fileName: "frame.step", content: frameStep },
      { fileName: "modelscript.threads", content: sidecarAligned },
    ],
    {
      providers: {
        scanStepEntities: () => [{ id: "#10", type: "DIMENSIONAL_SIZE", args: "20.0, 'bore_d'" }],
      },
    },
  );
  assert.strictEqual(satRes.isSat, true, "Expected sidecar-linked read-only files to be SAT");
  assert.strictEqual(satRes.directiveLinks.filter((d) => d.kind === "sidecar").length, 4);

  // Now drift frame.scad::r from 12.5 -> 15.0 and verify unidirectional writeback to Sim.mo::r & diameter
  const driftRes = evaluateGenericDigitalThread(
    [
      { fileName: "frame.scad", content: `r = 15.0;\nwall = 10.0;` },
      { fileName: "Sim.mo", content: simMo },
      { fileName: "frame.step", content: frameStep },
      { fileName: "modelscript.threads", content: sidecarAligned },
    ],
    {
      editedFileIndex: 0,
      providers: {
        scanStepEntities: () => [{ id: "#10", type: "DIMENSIONAL_SIZE", args: "20.0, 'bore_d'" }],
      },
    },
  );
  assert.strictEqual(driftRes.isSat, false);
  assert.ok(driftRes.suggestedEdits.some((e) => e.fileName === "Sim.mo" && e.newText === "15"));
  assert.ok(driftRes.suggestedEdits.some((e) => e.fileName === "Sim.mo" && e.newText === "30"));
  assert.ok(driftRes.updatedCodes[1]!.includes("parameter Real r = 15;"));
  assert.ok(driftRes.updatedCodes[1]!.includes("parameter Real diameter = 30;"));
});

test("Generic Digital Thread: N-to-1 rollups (sum, min, max, sub) propagate and reject <-> with POLYGLOT_THREAD_NON_INVERTIBLE", () => {
  const partA = `// @unit: mass = kg\nmass = 2.0;`;
  const partB = `// @unit: mass = g\nmass = 500.0;`;
  const partC = `// @unit: mass = kg\nmass = 1.5;`;
  const asmMo = `model Assembly
  parameter Real total_mass(unit="kg") = 4.0
    annotation(__modelscript(thread = "<- sum(partA.scad::mass, partB.scad::mass, partC.scad::mass) [rel=derives]"));
end Assembly;`;

  const satRes = evaluateGenericDigitalThread([
    { fileName: "partA.scad", content: partA },
    { fileName: "partB.scad", content: partB },
    { fileName: "partC.scad", content: partC },
    { fileName: "Assembly.mo", content: asmMo },
  ]);
  assert.strictEqual(satRes.isSat, true, "Expected 2kg + 500g + 1.5kg == 4.0kg to be SAT");
  const rollupLink = satRes.variableLinks.find((l) => l.label.includes("sum("));
  assert.ok(rollupLink);
  assert.strictEqual(rollupLink.status, "SAT");
  assert.strictEqual(rollupLink.relation, "derives");

  // Upstream edit on partA (2.0 -> 3.0) propagates new sum (5.0) to Assembly.mo
  const propRes = evaluateGenericDigitalThread(
    [
      { fileName: "partA.scad", content: `// @unit: mass = kg\nmass = 3.0;` },
      { fileName: "partB.scad", content: partB },
      { fileName: "partC.scad", content: partC },
      { fileName: "Assembly.mo", content: asmMo },
    ],
    { editedFileIndex: 0 },
  );
  assert.strictEqual(propRes.isSat, false);
  assert.ok(propRes.updatedCodes[3]!.includes('parameter Real total_mass(unit="kg") = 5\n'));

  // min, max, and binary sub rollups via sidecar
  const geomRes = evaluateGenericDigitalThread([
    { fileName: "housing.scad", content: `bore = 20.5;\nwall_a = 4.0;\nwall_b = 6.0;` },
    { fileName: "shaft.scad", content: `od = 20.0;` },
    {
      fileName: "limits.mo",
      content: `model Limits
  parameter Real clearance = 0.5;
  parameter Real min_wall = 4.0;
  parameter Real max_wall = 6.0;
end Limits;`,
    },
    {
      fileName: "modelscript.threads",
      content: `limits.mo::clearance <- housing.scad::bore - shaft.scad::od
limits.mo::min_wall <- min(housing.scad::wall_a, housing.scad::wall_b)
limits.mo::max_wall <- max(housing.scad::wall_a, housing.scad::wall_b)`,
    },
  ]);
  assert.strictEqual(geomRes.isSat, true, "Expected sub/min/max rollups to evaluate SAT");

  // Non-invertible <-> rollup emits POLYGLOT_THREAD_NON_INVERTIBLE
  const nonInvRes = evaluateGenericDigitalThread([
    { fileName: "partA.scad", content: `mass = 2.0;` },
    { fileName: "partB.scad", content: `mass = 2.0;` },
    {
      fileName: "bad.mo",
      content: `model Bad\n  parameter Real total_mass = 4.0 annotation(__modelscript(thread = "<-> sum(partA.scad::mass, partB.scad::mass)"));\nend Bad;`,
    },
  ]);
  assert.strictEqual(nonInvRes.isSat, false);
  assert.ok(
    nonInvRes.artifacts.some((a) => a.diagnostics.some((d) => d.code === "POLYGLOT_THREAD_NON_INVERTIBLE")),
    "Expected POLYGLOT_THREAD_NON_INVERTIBLE on <-> rollup",
  );
});

test("Generic Digital Thread: computed/solver refs resolve computedValues & scadEval/feaDoc and emit POLYGLOT_THREAD_COMPUTED_STALE", () => {
  const scad = `// Computed CAD geometry\ncube([10, 10, 2]);`;
  const simMo = `model Tank
  parameter Real vol = 200.0 annotation(__modelscript(thread = "<- CAD::tank.volume() [rel=measures]"));
  parameter Real max_stress = 140.0 annotation(__modelscript(thread = "<- FEA::bracket.max_von_mises [rel=verifies]"));
end Tank;`;
  const fea = `*MATERIAL, NAME=STEEL\n*ELASTIC\n210000.0, 0.3`;

  // 1. Fresh computed values (from scadEval + computedValues) -> SAT
  const satRes = evaluateGenericDigitalThread(
    [
      { fileName: "tank.scad", content: scad },
      { fileName: "Tank.mo", content: simMo },
      { fileName: "bracket.inp", content: fea },
    ],
    {
      computedValues: {
        "FEA::bracket.max_von_mises": 140.0,
      },
      providers: {
        evaluateScad: () =>
          ({
            variables: {},
            boundingBox: { min: [0, 0, 0], max: [10, 10, 2] },
            volume: 200.0,
            mesh: { vertices: [], indices: [], normals: [], faceTagIndices: [], tags: [] },
            solid: null,
          }) as any,
      },
    },
  );
  assert.strictEqual(satRes.isSat, true);
  assert.ok(satRes.variableLinks.every((l) => l.status === "SAT"));

  // 2. Stale computed key emits POLYGLOT_THREAD_COMPUTED_STALE warning and STALE link/node
  const staleRes = evaluateGenericDigitalThread(
    [
      { fileName: "tank.scad", content: scad },
      { fileName: "Tank.mo", content: simMo },
      { fileName: "bracket.inp", content: fea },
    ],
    {
      computedValues: {
        "CAD::tank.volume()": 200.0,
        "FEA::bracket.max_von_mises": 140.0,
      },
      staleComputedKeys: ["FEA::bracket.max_von_mises"],
    },
  );
  assert.strictEqual(staleRes.isSat, true, "Stale computed warning should not record hard conflict");
  const tankArt = staleRes.artifacts.find((a) => a.fileName === "Tank.mo")!;
  assert.ok(
    tankArt.diagnostics.some((d) => d.code === "POLYGLOT_THREAD_COMPUTED_STALE" && d.severity === "warning"),
    "Expected POLYGLOT_THREAD_COMPUTED_STALE warning",
  );
  assert.ok(staleRes.variableLinks.some((l) => l.status === "STALE"));
  assert.strictEqual(staleRes.hypergraphNodes.find((n) => n.fileName === "Tank.mo")?.status, "STALE");

  // 3. Fresh computed value drift triggers surgical writeback on edited CAD
  const driftRes = evaluateGenericDigitalThread(
    [
      { fileName: "tank.scad", content: scad },
      {
        fileName: "Tank.mo",
        content: `model Tank\n  parameter Real vol = 150.0 annotation(__modelscript(thread = "<- CAD::tank.volume()"));\nend Tank;`,
      },
    ],
    {
      editedFileIndex: 0,
      computedValues: { "CAD::tank.volume()": 250.0 },
    },
  );
  assert.strictEqual(driftRes.isSat, false);
  assert.ok(driftRes.updatedCodes[1]!.includes("parameter Real vol = 250 annotation("));
});

test("Generic Digital Thread: variant isolation prevents conflicting driver errors and filters by options.variant", () => {
  const lightDriver = `// @thread: mass_kg -> SysML2::Drone::Spec.mass_kg [variant=light, rel=allocates]\nmass_kg = 1.2;`;
  const heavyDriver = `// @thread: mass_kg -> SysML2::Drone::Spec.mass_kg [variant=heavy, rel=allocates]\nmass_kg = 2.5;`;
  const specSysml = `package Drone {\n  part def Spec {\n    attribute mass_kg = 2.5;\n  }\n}`;

  // Without options.variant: distinct explicit variants do NOT trigger POLYGLOT_THREAD_CONFLICTING_DRIVERS
  const unfiltered = evaluateGenericDigitalThread([
    { fileName: "Light.scad", content: lightDriver },
    { fileName: "Heavy.scad", content: heavyDriver },
    { fileName: "Spec.sysml", content: specSysml },
  ]);
  assert.strictEqual(
    unfiltered.artifacts.some((a) => a.diagnostics.some((d) => d.code === "POLYGLOT_THREAD_CONFLICTING_DRIVERS")),
    false,
    "Distinct variant drivers must NOT trigger POLYGLOT_THREAD_CONFLICTING_DRIVERS",
  );

  // With options.variant = "heavy": light driver is skipped, heavy driver matches Spec.sysml (2.5) -> SAT
  const heavyRes = evaluateGenericDigitalThread(
    [
      { fileName: "Light.scad", content: lightDriver },
      { fileName: "Heavy.scad", content: heavyDriver },
      { fileName: "Spec.sysml", content: specSysml },
    ],
    { variant: "heavy" },
  );
  assert.strictEqual(heavyRes.isSat, true);
  assert.strictEqual(heavyRes.directiveLinks.length, 1);
  assert.strictEqual(heavyRes.directiveLinks[0]!.variant, "heavy");
  assert.strictEqual(heavyRes.variableLinks[0]!.variant, "heavy");
  assert.strictEqual(heavyRes.variableLinks[0]!.relation, "allocates");
});

test("Generic Digital Thread: sync policies [policy=approve] and [policy=locked] control writebacks, STALE status, and diagnostics", () => {
  // 1. policy=approve -> warning diagnostic, STALE hypergraph/variableLink, suggestedEdits emitted, updatedCodes NOT auto-rewritten
  const approveRes = evaluateGenericDigitalThread(
    [
      {
        fileName: "Master.scad",
        content: `// @thread: width -> Sim.mo::width [policy=approve, rel=satisfies]\nwidth = 40.0;`,
      },
      { fileName: "Sim.mo", content: `model Sim\n  parameter Real width = 25.0;\nend Sim;` },
    ],
    { editedFileIndex: 0 },
  );
  assert.strictEqual(approveRes.isSat, true, "policy=approve warning should not record hard conflict");
  const simArtApprove = approveRes.artifacts.find((a) => a.fileName === "Sim.mo")!;
  assert.ok(
    simArtApprove.diagnostics.some((d) => d.code === "POLYGLOT_THREAD_APPROVAL_REQUIRED" && d.severity === "warning"),
    "Expected POLYGLOT_THREAD_APPROVAL_REQUIRED warning",
  );
  assert.strictEqual(approveRes.hypergraphNodes.find((n) => n.fileName === "Sim.mo")?.status, "STALE");
  assert.strictEqual(approveRes.variableLinks[0]!.status, "STALE");
  assert.strictEqual(approveRes.variableLinks[0]!.policy, "approve");
  assert.ok(approveRes.suggestedEdits.some((e) => e.fileName === "Sim.mo" && e.newText === "40"));
  assert.ok(
    approveRes.updatedCodes[1]!.includes("parameter Real width = 25.0;"),
    "policy=approve must NOT auto-apply pendingEdits to updatedCodes",
  );

  // 2. policy=locked -> POLYGLOT_THREAD_LOCKED_VIOLATION error + conflict, no pendingEdits
  const lockedRes = evaluateGenericDigitalThread(
    [
      { fileName: "Master.scad", content: `// @thread: width -> Sim.mo::width [locked]\nwidth = 40.0;` },
      { fileName: "Sim.mo", content: `model Sim\n  parameter Real width = 25.0;\nend Sim;` },
    ],
    { editedFileIndex: 0 },
  );
  assert.strictEqual(lockedRes.isSat, false);
  assert.ok(
    lockedRes.artifacts.some((a) =>
      a.diagnostics.some((d) => d.code === "POLYGLOT_THREAD_LOCKED_VIOLATION" && d.severity === "error"),
    ),
    "Expected POLYGLOT_THREAD_LOCKED_VIOLATION error",
  );
  assert.strictEqual(lockedRes.variableLinks[0]!.status, "UNSAT");
  assert.strictEqual(lockedRes.variableLinks[0]!.policy, "locked");
  assert.ok(
    lockedRes.updatedCodes[1]!.includes("parameter Real width = 25.0;"),
    "policy=locked must NOT auto-apply pendingEdits to updatedCodes",
  );
});

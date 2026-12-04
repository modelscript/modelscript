// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import test from "node:test";
import { parseDyr, parseRaw, projectPsseToOpenIpsl, psseToModelica } from "../src/index.js";

const SAMPLE_RAW = [
  "0, 100.0, 35, 0, 1, 50.0 / Test 3-bus 50 Hz network",
  "TEST_OPENIPSL_GRID",
  "SYNTHETIC",
  "101, 'GEN_A_400', 400.000, 3, 1, 1, 1, 1.025, 0.0",
  "102, 'LOAD_B_400', 400.000, 1, 1, 1, 1, 1.000, 0.0",
  "202, 'SUB_B_230', 230.000, 1, 1, 1, 1, 1.000, 0.0",
  "0 / END OF BUS DATA, BEGIN LOAD DATA",
  "102, '1 ', 1, 1, 1, 180.0, 45.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0",
  "202, '1 ', 1, 1, 1, 120.0, 30.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0",
  "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
  "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
  "101, '1 ', 300.0, 0.0, 200.0, -150.0, 1.025, 0, 0, 500.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 450.0, 50.0, 1, 1.0",
  "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
  "101, 102, '1 ', 0.0020, 0.0200, 0.0600, 800.0, 850.0, 900.0, 0, 0, 0, 0, 1, 1, 40.0, 1, 1.0",
  "0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA",
  "102, 202, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'TX_400_230', 1, 1, 1.0",
  "0.0008, 0.0150, 100.0",
  "1.000, 400.0, 0.0, 400.0, 440.0, 480.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0",
  "1.000, 230.0",
  "0 / END OF TRANSFORMER DATA",
  "Q",
].join("\n");

const SAMPLE_DYR = [
  "101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /",
  "101 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /",
  "101 'TGOV1'  1  0.05 0.50 1.05 0.10 1.0 3.0 0.0 /",
].join("\n");

test("projectPsseToOpenIpsl emits valid OpenIPSL 3.1.0 full-grid model with signalMap & traceMap", () => {
  const psseCase = parseRaw(SAMPLE_RAW);
  psseCase.dyr = parseDyr(SAMPLE_DYR);

  const proj = projectPsseToOpenIpsl(psseCase, {
    modelName: "TestSyriaSlice",
    scope: "full",
    disturbance: { faultBus: 102, faultStartSec: 0.25, faultClearSec: 0.4, faultSusceptancePu: 4.0 },
  });

  assert.strictEqual(proj.filename, "TestSyriaSlice_OpenIPSL.openipsl.mo");
  assert.deepStrictEqual(proj.requiredLibraries, ["Modelica", "OpenIPSL"]);
  assert.ok(proj.source.includes("inner OpenIPSL.Electrical.SystemBase SysData(S_b = 1.000000e+8, fn = 50);"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Buses.Bus bus_101"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Machines.PSSE.GENROU gen_101_1"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Controls.PSSE.ES.ESST4B exc_101_1"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Controls.PSSE.TG.TGOV1 gov_101_1"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Branches.PwLine line_101_102_1_1"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Branches.PSSE.TwoWindingTransformer xfmr_102_202_1_1"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Events.PwFault fault_1"));
  assert.ok(proj.source.includes("connect(gen_101_1.p, exc_101_1.Gen_terminal);"));
  assert.ok(proj.source.includes("connect(exc_101_1.Bus, bus_101.p);"));
  assert.ok(proj.source.includes("connect(gen_101_1.SPEED, gov_101_1.SPEED);"));
  assert.ok(proj.source.includes('uses(Modelica(version="4.1.0"), OpenIPSL(version="3.1.0"))'));

  // Half-susceptance check on PwLine: b=0.06 -> B=0.03
  assert.ok(proj.source.includes("B = 0.03"));

  // Verify signalMap pairs match native simulator naming
  const busSignal = proj.signalMap.find((s) => s.nativeSignal === "Vm_Bus101_pu");
  assert.ok(busSignal);
  assert.strictEqual(busSignal.modelicaSignal, "bus_101.v");
  const deltaSignal = proj.signalMap.find((s) => s.nativeSignal === "delta_Bus101_deg");
  assert.ok(deltaSignal);
  assert.strictEqual(deltaSignal.modelicaSignal, "gen_101_1.delta");

  // Verify 1-based traceMap line spans point to actual lines
  const lines = proj.source.split("\n");
  const genTrace = proj.traceMap["gen:101:1"];
  assert.ok(genTrace && genTrace.startLine >= 1 && genTrace.endLine >= genTrace.startLine);
  assert.ok(lines[genTrace.startLine - 1]!.includes("GENROU gen_101_1"));
});

test("projectPsseToOpenIpsl supports plant SMIB scope and psseToModelica backwards compatibility", () => {
  const psseCase = parseRaw(SAMPLE_RAW);
  psseCase.dyr = parseDyr(SAMPLE_DYR);

  const plantProj = projectPsseToOpenIpsl(psseCase, { scope: "plant", focusBus: 101 });
  assert.ok(plantProj.source.includes("GENROU gen_101_1"));
  assert.ok(plantProj.source.includes("GENCLS gen_9999_1"));
  assert.ok(plantProj.effectiveCase.buses.size === 2);
  assert.ok(plantProj.signalMap.some((s) => s.nativeSignal === "Vm_Bus101_pu"));

  const analogMo = psseToModelica(psseCase);
  assert.ok(analogMo.includes("Modelica.Electrical.Analog.Basic.Ground"));

  const openipslMo = psseToModelica(psseCase, { target: "openipsl" });
  assert.ok(openipslMo.includes("OpenIPSL.Electrical.SystemBase"));
});

test("projectPsseToOpenIpsl supports GENSAL, SEXS, EXST1, IEEET1, and HYGOV DYR models", () => {
  const psseCase = parseRaw(SAMPLE_RAW);
  psseCase.dyr = parseDyr(
    [
      "101 'GENSAL' 1  6.70 0.028 0.036 4.41 0.0 1.22 0.76 0.297 0.20 0.12 0.186 0.802 /",
      "101 'SEXS'   1  0.10 10.0 100.0 0.10 -5.0 5.0 /",
      "101 'HYGOV'  1  0.05 0.30 5.0 0.05 0.5 0.2 1.0 0.0 1.2 1.2 0.5 0.08 /",
    ].join("\n"),
  );
  const hydroProj = projectPsseToOpenIpsl(psseCase, { modelName: "HydroPlant" });
  assert.ok(hydroProj.source.includes("OpenIPSL.Electrical.Machines.PSSE.GENSAL gen_101_1"));
  assert.ok(hydroProj.source.includes("OpenIPSL.Electrical.Controls.PSSE.ES.SEXS exc_101_1"));
  assert.ok(hydroProj.source.includes("OpenIPSL.Electrical.Controls.PSSE.TG.HYGOV gov_101_1"));
  assert.ok(hydroProj.source.includes("connect(gen_101_1.p, bus_101.p);"));
  assert.ok(hydroProj.source.includes("connect(exc_101_1.EFD, gen_101_1.EFD);"));
  assert.ok(hydroProj.source.includes("connect(gov_101_1.PMECH, gen_101_1.PMECH);"));

  psseCase.dyr = parseDyr(
    [
      "101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /",
      "101 'EXST1'  1  0.02 0.2 -0.2 1.0 1.0 80.0 0.05 8.0 -3.0 0.2 0.1 1.0 /",
    ].join("\n"),
  );
  const exst1Proj = projectPsseToOpenIpsl(psseCase, { modelName: "Exst1Plant" });
  assert.ok(exst1Proj.source.includes("OpenIPSL.Electrical.Controls.PSSE.ES.EXST1 exc_101_1"));

  psseCase.dyr = parseDyr(
    [
      "101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /",
      "101 'IEEET1' 1  0.02 200.0 0.01 4.0 -4.0 0.1 0.55 0.06 1.0 0.0 2.85 0.3 3.8 0.6 /",
    ].join("\n"),
  );
  const ieeeT1Proj = projectPsseToOpenIpsl(psseCase, { modelName: "IeeeT1Plant" });
  assert.ok(ieeeT1Proj.source.includes("OpenIPSL.Electrical.Controls.PSSE.ES.IEEET1 exc_101_1"));
});

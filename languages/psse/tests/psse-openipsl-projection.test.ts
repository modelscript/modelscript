// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  parseDyr,
  parseRaw,
  projectPsseToOpenIpsl,
  psseToModelica,
  serializeDyrCase,
  stripDyrComments,
} from "../src/index.js";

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

test("projectPsseToOpenIpsl projects GENROE, GENSAE, GENTPJ, GENDCO, GENSDO, GENCC, SYNCON, GENEQU, and GENTB1 to 6th/5th-order OpenIPSL machines", () => {
  const cases: Array<[string, string]> = [
    [
      "101 'GENROE' 1 6.5 0.035 1.0 0.05 4.5 1.0 1.8 1.7 0.30 0.55 0.20 0.14 0.09 0.35 /",
      "OpenIPSL.Electrical.Machines.PSSE.GENROE",
    ],
    [
      "101 'GENSAE' 1 5.5 0.040 0.06 3.8 1.0 1.2 0.8 0.30 0.22 0.14 0.08 0.32 /",
      "OpenIPSL.Electrical.Machines.PSSE.GENSAE",
    ],
    [
      "101 'GENTPJ' 1 6.5 0.035 1.0 0.05 4.5 1.0 1.8 1.7 0.30 0.55 0.20 0.14 0.09 0.35 0.05 /",
      "OpenIPSL.Electrical.Machines.PSSE.GENTPJ",
    ],
    [
      "101 'GENDCO' 1 6.5 0.035 1.0 0.05 4.5 1.0 1.8 1.7 0.30 0.55 0.20 0.14 0.09 0.35 0.22 /",
      "OpenIPSL.Electrical.Machines.PSSE.GENROU",
    ],
    [
      "101 'GENCC'  1 6.5 0.035 1.0 0.05 4.5 1.0 1.8 1.7 0.30 0.55 0.20 0.14 0.09 0.35 /",
      "OpenIPSL.Electrical.Machines.PSSE.GENROU",
    ],
    [
      "101 'SYNCON' 1 6.5 0.035 1.0 0.05 4.5 1.0 1.8 1.7 0.30 0.55 0.20 0.14 0.09 0.35 /",
      "OpenIPSL.Electrical.Machines.PSSE.GENROU",
    ],
    [
      "101 'GENTB1' 1 6.5 0.035 1.0 0.05 4.5 1.0 1.8 1.7 0.30 0.55 0.20 0.14 0.09 0.35 0.002 /",
      "OpenIPSL.Electrical.Machines.PSSE.GENROU",
    ],
    [
      "101 'GENSDO' 1 5.5 0.040 0.06 3.8 1.0 1.2 0.8 0.30 0.22 0.14 0.08 0.32 0.24 /",
      "OpenIPSL.Electrical.Machines.PSSE.GENSAL",
    ],
  ];

  for (const [card, expectedClass] of cases) {
    const psseCase = parseRaw(SAMPLE_RAW);
    psseCase.dyr = parseDyr(card);
    const proj = projectPsseToOpenIpsl(psseCase, { modelName: "MultiMachineTest" });
    assert.ok(proj.source.includes(`${expectedClass} gen_101_1`), `Expected ${expectedClass} for card ${card}`);
    if (expectedClass.endsWith("GENTPJ")) {
      assert.ok(proj.source.includes("Kis = 0.05"));
    }
  }
});

test("projectPsseToOpenIpsl supports ESAC1A, ESST1A, ESDC1A, IEEEX1, SCRX, and EXAC1 exciters", () => {
  const excCases: Array<{
    model: string;
    card: string;
    expected: string[];
    absent?: string[];
  }> = [
    {
      model: "ESAC1A",
      card: "101 'ESAC1A' 1 0.04 2.0 10.0 400.0 0.02 6.03 -5.43 0.8 0.03 1.0 0.2 0.48 1.0 5.25 0.03 7.0 0.1 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.ES.ESAC1A exc_101_1",
        "V_AMAX = 6.03",
        "V_RMAX = 6.03",
        "connect(_constMinusInf.y, exc_101_1.VUEL);",
        "connect(_constInf.y, exc_101_1.VOEL);",
        "connect(gen_101_1.p, bus_101.p);",
      ],
    },
    {
      model: "ESST1A",
      card: "101 'ESST1A' 1 1 1 0.02 0.3 -0.3 2.0 10.0 0.08 0.083 300.0 0.1 7.0 -7.0 5.2 -5.2 0.38 1.0 1.0 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.ES.ESST1A exc_101_1",
        "connect(gen_101_1.ETERM, exc_101_1.VT);",
        "connect(_constMinusInf.y, exc_101_1.VUEL2);",
        "connect(_constMinusInf.y, exc_101_1.VUEL3);",
        "connect(_constZero.y, exc_101_1.VUEL);",
        "connect(_constInf.y, exc_101_1.VOEL);",
        "connect(_constZero.y, exc_101_1.VOTHSG2);",
      ],
    },
    {
      model: "ESDC1A",
      card: "101 'ESDC1A' 1 0.04 75.0 0.05 1.0 1.0 3.9 -3.9 0.0 0.5 0.07 1.0 0 2.47 0.035 4.5 0.47 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.ES.ESDC1A exc_101_1",
        "T_F1 = 1",
        "connect(_constMinusInf.y, exc_101_1.VUEL);",
        "connect(_constZero.y, exc_101_1.VOEL);",
      ],
    },
    {
      model: "IEEEX1",
      card: "101 'IEEEX1' 1 0.04 75.0 0.05 1.0 1.0 3.9 -3.9 0.0 0.5 0.07 1.0 0 2.47 0.035 4.5 0.47 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.ES.IEEEX1 exc_101_1",
        "T_F = 1",
        "connect(_constZero.y, exc_101_1.VUEL);",
        "connect(_constZero.y, exc_101_1.VOEL);",
      ],
    },
    {
      model: "SCRX",
      card: "101 'SCRX' 1 0.1 10.0 100.0 0.05 -4.0 5.0 1 0.0 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.ES.SCRX exc_101_1",
        "C_SWITCH = true",
        "r_cr_fd = 0",
        "connect(_constZero.y, exc_101_1.VUEL);",
      ],
    },
    {
      model: "EXAC1",
      card: "101 'EXAC1' 1 0.004 0.004 0.004 400.0 0.02 9.0 -5.43 0.8 0.03 1.0 0.2 0.48 1.0 5.25 0.03 7.0 0.1 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.ES.EXAC1 exc_101_1",
        "V_RMAX = 9",
        "connect(_constZero.y, exc_101_1.VUEL);",
        "connect(_constZero.y, exc_101_1.VOEL);",
      ],
      absent: ["V_AMAX"],
    },
  ];

  for (const tc of excCases) {
    const psseCase = parseRaw(SAMPLE_RAW);
    psseCase.dyr = parseDyr(
      ["101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /", tc.card].join("\n"),
    );
    const proj = projectPsseToOpenIpsl(psseCase, { modelName: `Exc_${tc.model}` });
    assert.strictEqual(proj.unmappedModels.length, 0, `Unexpected unmappedModels for ${tc.model}`);
    for (const s of tc.expected) {
      assert.ok(proj.source.includes(s), `${tc.model}: expected '${s}' in source`);
    }
    for (const s of tc.absent ?? []) {
      assert.ok(!proj.source.includes(s), `${tc.model}: did not expect '${s}' in source`);
    }
  }
});

test("projectPsseToOpenIpsl supports IEEEG1, IEESGO, and GAST turbine-governors", () => {
  const govCases: Array<{ model: string; card: string; expected: string[] }> = [
    {
      model: "IEEEG1",
      card: "101 'IEEEG1' 1 0 1 20.0 0.15 0.0 0.20 0.1 -0.2 1.0 0.0 0.25 0.25 0.0 7.5 0.25 0.0 0.4 0.5 0.0 0.1 0.0 0.0 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.TG.IEEEG1 gov_101_1",
        "P0 = 0.6",
        "connect(gen_101_1.SPEED, gov_101_1.SPEED_HP);",
        "connect(gov_101_1.PMECH_HP, gen_101_1.PMECH);",
      ],
    },
    {
      model: "IEESGO",
      card: "101 'IEESGO' 1 0.1 0.0 0.25 0.3 7.0 0.5 0.3 0.4 0.3 1.05 0.0 20.0 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.TG.IEESGO gov_101_1",
        "K_1 = 20",
        "K_2 = 0.4",
        "K_3 = 0.3",
        "connect(gen_101_1.SPEED, gov_101_1.SPEED);",
        "connect(gen_101_1.PMECH0, gov_101_1.PMECH0);",
        "connect(gov_101_1.PMECH, gen_101_1.PMECH);",
      ],
    },
    {
      model: "GAST",
      card: "101 'GAST' 1 0.05 0.4 0.1 3.0 0.9 2.0 1.0 -0.05 0.1 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.TG.GAST gov_101_1",
        "AT = 0.9",
        "K_T = 2",
        "D_turb = 0.1",
        "connect(gen_101_1.SPEED, gov_101_1.SPEED);",
        "connect(gov_101_1.PMECH, gen_101_1.PMECH);",
      ],
    },
  ];

  for (const tc of govCases) {
    const psseCase = parseRaw(SAMPLE_RAW);
    psseCase.dyr = parseDyr(
      ["101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /", tc.card].join("\n"),
    );
    const proj = projectPsseToOpenIpsl(psseCase, { modelName: `Gov_${tc.model}` });
    assert.strictEqual(proj.unmappedModels.length, 0, `Unexpected unmappedModels for ${tc.model}`);
    for (const s of tc.expected) {
      assert.ok(proj.source.includes(s), `${tc.model}: expected '${s}' in source`);
    }
  }
});

test("projectPsseToOpenIpsl supports IEEEST, PSS2A, PSS2B, STAB2A, STAB3 and wires VOTHSG into exciter", () => {
  const pssCases: Array<{
    model: string;
    excCard: string;
    pssCard: string;
    expected: string[];
    absent: string[];
  }> = [
    {
      model: "IEEEST",
      excCard: "101 'ESST1A' 1 1 1 0.02 0.3 -0.3 2.0 10.0 0.08 0.083 300.0 0.1 7.0 -7.0 5.2 -5.2 0.38 1.0 1.0 /",
      pssCard: "101 'IEEEST' 1 3 0 48.74 4.75 0 0 -85.78 0.046 0.736 1.587 0 0.02 13.89 0.106 0.01 0.1 -0.1 0 0 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.PSS.IEEEST pss_101_1",
        "connect(gen_101_1.PELEC, pss_101_1.V_S);",
        "connect(gen_101_1.ETERM, pss_101_1.V_CT);",
        "connect(pss_101_1.VOTHSG, exc_101_1.VOTHSG);",
        "connect(_constZero.y, exc_101_1.VOTHSG2);",
      ],
      absent: ["connect(_constZero.y, exc_101_1.VOTHSG);"],
    },
    {
      model: "PSS2A",
      excCard: "101 'ESST1A' 1 1 2 0.02 0.3 -0.3 2.0 10.0 0.08 0.083 300.0 0.1 7.0 -7.0 5.2 -5.2 0.38 1.0 1.0 /",
      pssCard: "101 'PSS2A' 1 1 0 3 0 5 1 0 5 0 5 5 5 0.758 1 0.12 0.1 2 0.47 0.07 0.47 0.07 0.1 -0.1 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.PSS.PSS2A pss_101_1",
        "connect(gen_101_1.SPEED, pss_101_1.V_S1);",
        "connect(gen_101_1.PELEC, pss_101_1.V_S2);",
        "connect(pss_101_1.VOTHSG, exc_101_1.VOTHSG2);",
        "connect(_constZero.y, exc_101_1.VOTHSG);",
      ],
      absent: ["connect(_constZero.y, exc_101_1.VOTHSG2);"],
    },
    {
      model: "PSS2B",
      excCard: "101 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /",
      pssCard: "101 'PSS2B' 1 1 0 3 0 5 1 2 2 0 2 0 2 0.156 1 0 0 10 0.25 0.03 0.15 0.015 0 0 0.1 -0.1 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.PSS.PSS2B pss_101_1",
        "connect(gen_101_1.SPEED, pss_101_1.V_S1);",
        "connect(gen_101_1.PELEC, pss_101_1.V_S2);",
        "connect(pss_101_1.VOTHSG, exc_101_1.VOTHSG);",
      ],
      absent: ["connect(_constZero.y, exc_101_1.VOTHSG);"],
    },
    {
      model: "STAB2A",
      excCard: "101 'SCRX' 1 0.25 13.0 61.0 0.05 0.0 4.0 1 0.0 /",
      pssCard: "101 'STAB2A' 1 1.0 4.5 0.0 2.0 0.55 1.0 0.01 0.03 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.PSS.STAB2A pss_101_1",
        "K_4 = 0.55",
        "H_LIM = 0.03",
        "connect(gen_101_1.PELEC, pss_101_1.PELEC);",
        "connect(pss_101_1.VOTHSG, exc_101_1.VOTHSG);",
      ],
      absent: ["connect(_constZero.y, exc_101_1.VOTHSG);"],
    },
    {
      model: "STAB3",
      excCard: "101 'IEEEX1' 1 0.04 75.0 0.05 1.0 1.0 3.9 -3.9 0.0 0.5 0.07 1.0 0 2.47 0.035 4.5 0.47 /",
      pssCard: "101 'STAB3' 1 10.0 5.0 0.25 0.04 0.25 0.04 0.1 /",
      expected: [
        "OpenIPSL.Electrical.Controls.PSSE.PSS.STAB3 pss_101_1",
        "connect(gen_101_1.PELEC, pss_101_1.PELEC);",
        "connect(pss_101_1.VOTHSG, exc_101_1.VOTHSG);",
      ],
      absent: ["connect(_constZero.y, exc_101_1.VOTHSG);"],
    },
  ];

  for (const tc of pssCases) {
    const psseCase = parseRaw(SAMPLE_RAW);
    psseCase.dyr = parseDyr(
      [
        "101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /",
        tc.excCard,
        tc.pssCard,
      ].join("\n"),
    );
    const proj = projectPsseToOpenIpsl(psseCase, { modelName: `Pss_${tc.model}` });
    assert.strictEqual(proj.unmappedModels.length, 0, `Unexpected unmappedModels for ${tc.model}`);
    for (const s of tc.expected) {
      assert.ok(proj.source.includes(s), `${tc.model}: expected '${s}' in source`);
    }
    for (const s of tc.absent) {
      assert.ok(!proj.source.includes(s), `${tc.model}: did not expect '${s}' in source`);
    }
  }
});

test("projectPsseToOpenIpsl projects transformer ANG1, MAG1/MAG2, CW/CZ, and 3-winding star decomposition", () => {
  const raw3w = [
    "0, 100.0, 35, 0, 1, 60.0 / 3W XFMR + Phase Shifter Test",
    "XFMR_TEST",
    "CASE1",
    "101, 'GEN_400', 400.0, 3, 1, 1, 1, 1.02, 0.0",
    "102, 'MID_230', 230.0, 1, 1, 1, 1, 1.00, 0.0",
    "103, 'TER_13',  13.8,  1, 1, 1, 1, 1.00, 0.0",
    "104, 'LOAD_230', 230.0, 1, 1, 1, 1, 1.00, 0.0",
    "0 / END OF BUS DATA, BEGIN LOAD DATA",
    "103, '1 ', 1, 1, 1, 20.0, 5.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0",
    "104, '1 ', 1, 1, 1, 80.0, 20.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0",
    "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
    "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
    "101, '1 ', 100.0, 0.0, 100.0, -100.0, 1.02, 0, 0, 200.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0, 1, 1.0",
    "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
    "0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA",
    // 2-winding phase-shifting transformer with CW=3, CZ=2, CM=1, mag1=0.002, mag2=-0.015, ang1=15 deg
    "102, 104, 0, '1 ', 3, 2, 1, 0.002, -0.015, 2, 'PS_TX', 1, 1, 1.0",
    "0.004, 0.08, 200.0",
    "1.02, 235.0, 15.0, 200.0, 220.0, 240.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0",
    "1.00, 230.0",
    // 3-winding transformer 101-102-103 with delta impedances r12=0.004,x12=0.10, r23=0.006,x23=0.14, r31=0.002,x31=0.12
    "101, 102, 103, '1 ', 1, 1, 1, 0.001, -0.005, 2, 'TX_3W', 1, 1, 1.0",
    "0.004, 0.10, 100.0, 0.006, 0.14, 100.0, 0.002, 0.12, 100.0, 1.0, 0.0",
    "1.01, 400.0, 30.0, 300.0, 330.0, 360.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0",
    "1.00, 230.0, 0.0, 300.0, 330.0, 360.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0",
    "1.00, 13.8, -30.0, 100.0, 110.0, 120.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0",
    "0 / END OF TRANSFORMER DATA",
    "Q",
  ].join("\n");

  const psseCase = parseRaw(raw3w);
  const proj = projectPsseToOpenIpsl(psseCase, { modelName: "ThreeWindingTest" });

  // 2-winding: CW=3, CZ=2, S_n=2e8, G=0.002, B=-0.015, ANG1 = 15*pi/180 = 0.261799
  assert.ok(proj.source.includes("CZ = 2, CW = 3"));
  assert.ok(proj.source.includes("S_n = 2.000000e+8"));
  assert.ok(proj.source.includes("VNOM1 = 235000"));
  assert.ok(proj.source.includes("G = 0.002, B = -0.015"));
  assert.ok(proj.source.includes("ANG1 = 0.261799"));

  // 3-winding: synthetic star bus + 3 TwoWindingTransformer legs + star magnetizing shunt
  // r1 = 0.5*(0.004+0.002-0.006)=0, x1 = 0.5*(0.10+0.12-0.14)=0.04
  // r2 = 0.5*(0.004+0.006-0.002)=0.004, x2 = 0.5*(0.10+0.14-0.12)=0.06
  // r3 = 0.5*(0.006+0.002-0.004)=0.002, x3 = 0.5*(0.14+0.12-0.10)=0.08
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Buses.Bus xfmr_101_102_103_1_2_star"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Branches.PSSE.TwoWindingTransformer xfmr_101_102_103_1_2_w1"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Branches.PSSE.TwoWindingTransformer xfmr_101_102_103_1_2_w2"));
  assert.ok(proj.source.includes("OpenIPSL.Electrical.Branches.PSSE.TwoWindingTransformer xfmr_101_102_103_1_2_w3"));
  assert.ok(proj.source.includes("R = 0, X = 0.04"));
  assert.ok(proj.source.includes("R = 0.004, X = 0.06"));
  assert.ok(proj.source.includes("R = 0.002, X = 0.08"));
  assert.ok(proj.source.includes("ANG1 = 0.523599"));
  assert.ok(proj.source.includes("ANG1 = -0.523599"));
  assert.ok(
    proj.source.includes("OpenIPSL.Electrical.Banks.PSSE.Shunt xfmr_101_102_103_1_2_mag(G = 0.001, B = -0.005)"),
  );
  assert.ok(proj.source.includes("connect(bus_101.p, xfmr_101_102_103_1_2_w1.p);"));
  assert.ok(proj.source.includes("connect(xfmr_101_102_103_1_2_w1.n, xfmr_101_102_103_1_2_star.p);"));
  assert.ok(proj.source.includes("connect(bus_103.p, xfmr_101_102_103_1_2_w3.p);"));
});

test("projectPsseToOpenIpsl supports ZIP Loads.PSSE.Load and constant_z Shunt loadModel modes", () => {
  const rawZip = [
    "0, 100.0, 35, 0, 1, 60.0 / ZIP Load Test",
    "ZIP_TEST",
    "CASE1",
    "101, 'GEN_138', 138.0, 3, 1, 1, 1, 1.02, 0.0",
    "102, 'LOAD_138', 138.0, 1, 1, 1, 1, 1.00, 0.0",
    "0 / END OF BUS DATA, BEGIN LOAD DATA",
    // pl=50, ql=10, ip=30, iq=5, yp=20, yq=8
    "102, '1 ', 1, 1, 1, 50.0, 10.0, 30.0, 5.0, 20.0, 8.0, 1, 1, 0",
    "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
    "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
    "101, '1 ', 100.0, 0.0, 100.0, -100.0, 1.02, 0, 0, 200.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0, 1, 1.0",
    "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
    "101, 102, '1 ', 0.002, 0.02, 0.0, 300.0, 300.0, 300.0, 0, 0, 0, 0, 1, 1, 10.0, 1, 1.0",
    "0 / END OF BRANCH DATA",
    "Q",
  ].join("\n");

  const zipCase = parseRaw(rawZip);

  // Auto-detects non-zero ip/iq/yp/yq -> emits Loads.PSSE.Load with exact S_p, S_i, S_y and a=0, b=0
  const autoZipProj = projectPsseToOpenIpsl(zipCase, { modelName: "AutoZip" });
  assert.ok(autoZipProj.source.includes("OpenIPSL.Electrical.Loads.PSSE.Load load_102_1_1"));
  assert.ok(autoZipProj.source.includes("S_p = Complex(5.000000e+7, 1.000000e+7)"));
  assert.ok(autoZipProj.source.includes("S_i = Complex(3.000000e+7, 5.000000e+6)"));
  assert.ok(autoZipProj.source.includes("S_y = Complex(2.000000e+7, -8.000000e+6)"));
  assert.ok(autoZipProj.source.includes("a = Complex(0.0, 0.0), b = Complex(0.0, 0.0)"));

  // Explicit constant_z overrides non-zero ip/iq/yp/yq -> emits Shunt
  const constZProj = projectPsseToOpenIpsl(zipCase, { modelName: "ForceConstZ", loadModel: "constant_z" });
  assert.ok(constZProj.source.includes("OpenIPSL.Electrical.Banks.PSSE.Shunt load_102_1_1"));
  assert.ok(!constZProj.source.includes("OpenIPSL.Electrical.Loads.PSSE.Load"));

  // Explicit zip forces Loads.PSSE.Load even when ip=iq=yp=yq=0
  const plainCase = parseRaw(SAMPLE_RAW);
  const forcedZipProj = projectPsseToOpenIpsl(plainCase, { modelName: "ForceZip", loadModel: "zip" });
  assert.ok(forcedZipProj.source.includes("OpenIPSL.Electrical.Loads.PSSE.Load load_102_1_1"));
  assert.ok(!forcedZipProj.source.includes("OpenIPSL.Electrical.Banks.PSSE.Shunt load_102_1_1"));
});

test("projectPsseToOpenIpsl populates warnings and unmappedModels for unsupported DYR models including STAB1", () => {
  const psseCase = parseRaw(SAMPLE_RAW);
  psseCase.dyr = parseDyr(
    [
      "101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /",
      "101 'EX2000' 1  0.02 40.0 10.0 2.0 0.05 0.02 6.0 -5.0 /",
      "101 'GGOV1'  1  0.04 1.0 0.05 -0.05 10.0 2.0 0.0 1.0 1.0 0.15 0.5 1.5 0.2 0.1 0.0 0.0 3.0 2.0 0.67 1.0 0.0 0.1 -0.1 /",
      "101 'STAB1'  1  10.0 5.0 0.2 0.04 0.2 0.04 0.1 /",
    ].join("\n"),
  );

  const proj1 = projectPsseToOpenIpsl(psseCase, { modelName: "UnmappedCtrl" });
  assert.strictEqual(proj1.unmappedModels.length, 3);
  assert.ok(
    proj1.unmappedModels.some(
      (u) => u.bus === 101 && u.id === "1" && u.model === "EX2000" && u.fallback === "constant EFD",
    ),
  );
  assert.ok(
    proj1.unmappedModels.some(
      (u) => u.bus === 101 && u.id === "1" && u.model === "GGOV1" && u.fallback === "constant PMECH",
    ),
  );
  assert.ok(
    proj1.unmappedModels.some(
      (u) => u.bus === 101 && u.id === "1" && u.model === "STAB1" && u.fallback.includes("VOTHSG"),
    ),
  );
  assert.ok(proj1.warnings.some((w) => w.includes("STAB1") && w.includes("OpenIPSL 3.1.0")));
  assert.ok(proj1.source.includes("connect(gen_101_1.EFD0, gen_101_1.EFD);"));
  assert.ok(proj1.source.includes("connect(gen_101_1.PMECH0, gen_101_1.PMECH);"));

  // Unmapped generator falls back to GENCLS
  psseCase.dyr = parseDyr("101 'GENTRA' 1  6.0 4.0 1.0 1.8 1.7 0.3 0.14 0.09 0.38 /");
  const proj2 = projectPsseToOpenIpsl(psseCase, { modelName: "UnmappedGen" });
  assert.ok(proj2.source.includes("OpenIPSL.Electrical.Machines.PSSE.GENCLS gen_101_1"));
  assert.ok(proj2.unmappedModels.some((u) => u.bus === 101 && u.model === "GENTRA" && u.fallback === "GENCLS"));
  assert.ok(proj2.warnings.some((w) => w.includes("GENTRA") && w.includes("GENCLS")));
});

test("SyriaGrid400kV multi-file OpenIPSL package: D=2.0 consistency, @thread: traceability, ZSORCE warnings, PFRecord & powerflow_meta.json", () => {
  const examplesPath = path.resolve("../../apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");
  const examples = JSON.parse(fs.readFileSync(examplesPath, "utf-8"));
  const psseEx = examples.find((x: any) => x.slug === "psse");
  assert.ok(psseEx, "SyriaGrid400kV example must exist in language-examples.generated.json");

  const rawCode: string = psseEx.code;
  const dyrCompanion = psseEx.companionFiles.find((c: any) => String(c.filename).endsWith(".dyr"));
  assert.ok(dyrCompanion, "SyriaGrid400kV.dyr companion must exist");
  const dyrAuthoringCode: string = dyrCompanion.code;

  // 1. Authoring .dyr keeps // @thread: annotations, but emitted .dyr strips all // comments for PSS/E DYRE
  assert.ok(dyrAuthoringCode.includes("// @thread: 101.H"), "Authoring .dyr preserves @thread: comments");
  const strippedDyr = stripDyrComments(dyrAuthoringCode);
  assert.ok(!strippedDyr.includes("//"), "stripDyrComments must remove all // lines");
  assert.ok(!strippedDyr.includes("@thread:"), "Emitted .dyr must not contain @thread: comments");

  const parsedDyr = parseDyr(dyrAuthoringCode);
  const serializedDyr = serializeDyrCase(parsedDyr);
  assert.ok(!serializedDyr.includes("//"), "serializeDyrCase default output must not contain // comments");

  // 2. Reconciled GENROU damping D = 2.0 across all 9 units in .dyr and Network.mo
  const syriaGenBuses = [101, 103, 104, 107, 211, 214, 218, 301, 401];
  const genrouRecs = parsedDyr.records.filter((r) => r.model === "GENROU");
  assert.strictEqual(genrouRecs.length, 9);
  for (const busNum of syriaGenBuses) {
    const rec = genrouRecs.find((r) => r.ibus === busNum);
    assert.ok(rec, `Missing GENROU at bus ${busNum}`);
    assert.strictEqual(rec.namedParams["D"], 2.0, `Expected D=2.0 in .dyr at bus ${busNum}`);
  }

  const psseCase = { ...parseRaw(rawCode), dyr: parsedDyr };
  const proj = projectPsseToOpenIpsl(psseCase, {
    modelName: "SyriaGrid400kV",
    scope: "full",
    disturbance: { faultBus: 108, faultStartSec: 0.25, faultClearSec: 0.4 },
    dyrArtifact: "SyriaGrid400kV.dyr",
  });

  // 3. Multi-file package structure
  assert.strictEqual(proj.packageFiles.packageName, "SyriaGrid400kV");
  const files = proj.packageFiles.files;
  assert.ok(files["package.mo"], "package.mo must be emitted");
  assert.ok(files["Network.mo"], "Network.mo must be emitted");
  assert.ok(files["PFRecord.mo"], "PFRecord.mo must be emitted");
  assert.ok(files["PF_00.mo"], "PF_00.mo must be emitted");
  assert.ok(files["Meta/powerflow_meta.json"], "Meta/powerflow_meta.json must be emitted");
  assert.ok(files["Meta/traceability.json"], "Meta/traceability.json must be emitted");

  const networkMo = files["Network.mo"]!;
  const pfRecordMo = files["PFRecord.mo"]!;
  const pf00Mo = files["PF_00.mo"]!;

  // Verify D = 2.0000 on all 9 GENROU units in Network.mo
  for (const busNum of syriaGenBuses) {
    const genDeclMatch = networkMo.match(new RegExp(`GENROU gen_${busNum}_1\\([\\s\\S]*?D = ([0-9.]+)`));
    assert.ok(genDeclMatch, `GENROU gen_${busNum}_1 must exist in Network.mo`);
    assert.strictEqual(Number(genDeclMatch[1]), 2.0, `Expected D=2.0 in Network.mo for gen_${busNum}_1`);
  }

  // 4. Vendor @thread: annotations in Network.mo and Meta/traceability.json
  assert.ok(
    networkMo.includes(
      'annotation(__modelscript(threads = {"101.H <-> SysML2::SyriaReconstructionStudy::SyriaBackboneGrid.deirAliInertiaSec"',
    ),
    "Network.mo must attach vendor __modelscript(threads=...) annotation on traced gen_101_1",
  );
  assert.ok(
    networkMo.includes(
      'annotation(__modelscript(threads = {"211.H <-> SysML2::SyriaReconstructionStudy::SyriaBackboneGrid.baniyasInertiaSec"}));',
    ),
    "Network.mo must attach vendor __modelscript(threads=...) annotation on traced gen_211_1",
  );

  const traceJson = JSON.parse(files["Meta/traceability.json"]!);
  assert.strictEqual(traceJson.artifact, "SyriaGrid400kV.dyr");
  assert.ok(
    traceJson.threads.some(
      (t: any) =>
        t.bus === 101 &&
        t.model === "GENROU" &&
        t.id === "1" &&
        t.parameter === "H" &&
        t.artifact === "SyriaGrid400kV.dyr",
    ),
    "Meta/traceability.json must map 101.H to (artifact, bus, model, id, parameter)",
  );
  assert.ok(
    traceJson.threads.some(
      (t: any) =>
        t.bus === 211 &&
        t.model === "GENROU" &&
        t.id === "1" &&
        t.parameter === "H" &&
        t.artifact === "SyriaGrid400kV.dyr",
    ),
    "Meta/traceability.json must map 211.H to (artifact, bus, model, id, parameter)",
  );

  // 5. ZSORCE != X''d diagnostics & CONL header documentation
  assert.ok(
    proj.warnings.some((w) => w.includes("ZSORCE") && w.includes("101") && w.includes("0.18")),
    "Warnings must flag ZSORCE != X''d on bus 101",
  );
  assert.ok(
    networkMo.includes("OpenIPSL GENROU has no ZSORCE parameter"),
    "Network.mo header must note ZSORCE omission",
  );
  assert.ok(
    networkMo.includes("post-solve CONL constant-admittance snapshot"),
    "Network.mo header must document CONL constant-admittance snapshot",
  );

  // 6. PFRecord binding & preserved OpenIPSL wiring
  assert.ok(
    networkMo.includes('replaceable PF_00 pf constrainedby PFRecord "Active solved power-flow operating point";'),
  );
  assert.ok(networkMo.includes("bus_101(v_0 = pf.bus_101_v_0, angle_0 = pf.bus_101_angle_0)"));
  assert.ok(networkMo.includes("P_0 = pf.gen_101_1_P_0, Q_0 = pf.gen_101_1_Q_0"));
  assert.ok(networkMo.includes("v_0 = pf.gen_101_1_v_0, angle_0 = pf.gen_101_1_angle_0"));
  assert.ok(networkMo.includes("G = pf.load_101_1_1_G, B = pf.load_101_1_1_B"));
  assert.ok(networkMo.includes("connect(gen_101_1.p, exc_101_1.Gen_terminal);"));
  assert.ok(networkMo.includes("connect(exc_101_1.Bus, bus_101.p);"));
  assert.ok(networkMo.includes('uses(Modelica(version="4.1.0"), OpenIPSL(version="3.1.0"))'));
  assert.ok(pfRecordMo.includes("parameter Real bus_101_v_0;"));
  assert.ok(pfRecordMo.includes("parameter Real load_101_1_1_G;"));
  assert.ok(pf00Mo.includes("extends PFRecord("));
  assert.ok(pf00Mo.includes("bus_101_v_0 = 1.025"));

  // 7. Meta/powerflow_meta.json completeness
  const pfMeta = JSON.parse(files["Meta/powerflow_meta.json"]!);
  assert.strictEqual(pfMeta.buses.length, 28);
  assert.strictEqual(pfMeta.buses.find((b: any) => b.busNumber === 101)?.busType, "swing");
  assert.strictEqual(pfMeta.buses.find((b: any) => b.busNumber === 103)?.busType, "PV");
  assert.strictEqual(pfMeta.buses.find((b: any) => b.busNumber === 108)?.busType, "PQ");
  assert.strictEqual(pfMeta.loads.length, 28);
  assert.ok(pfMeta.loads.every((l: any) => typeof l.nominalPMw === "number" && typeof l.nominalQMvar === "number"));
  assert.strictEqual(pfMeta.generators.length, 9);
  assert.ok(pfMeta.generators.every((g: any) => typeof g.qtMvar === "number" && typeof g.qbMvar === "number"));
  const sw109 = pfMeta.switchedShunts.find((s: any) => s.busNumber === 109);
  assert.ok(sw109, "Bus 109 switched shunt must be present in Meta/powerflow_meta.json");
  assert.ok(
    sw109.vswhiPu > sw109.vswloPu && sw109.steps.length > 0,
    "Bus 109 switched shunt bounds and steps must be recorded",
  );
});

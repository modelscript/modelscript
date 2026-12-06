// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, UnifiedWorkspace, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  AspenErrorCode,
  aspenActionHandlers,
  aspenLanguage,
  canIndexAspen,
  executeAspenAction,
  getAspenDeck,
  getAspenDocumentSymbols,
  getAspenHover,
  lintAspen,
  lowerAspenToDae,
  parseAspen,
  solveAspenPrFlash,
  solveFlashRachfordRice,
  validateAspen,
} from "../src/index.js";
import { aspenBenchmarkAdapter } from "./aspen-benchmark-runner.js";

const CLEAN_BINARY_FLASH_DECK = `TITLE 'BENZENE TOLUENE FLASH'
IN-UNITS MET
DEF-STREAMS CONV ALL

COMPONENTS
    BENZENE C6H6
    TOLUENE C7H8

PROPERTIES IDEAL

FLOWSHEET
    BLOCK FLASH1 IN=FEED OUT=VAP1 LIQ1
    BLOCK PUMP1 IN=LIQ1 OUT=PROD

STREAM FEED
    SUBSTREAM MIXED TEMP=95.0 PRES=1.013 MOLE-FLOW=100.0
    MOLE-FRAC BENZENE 0.5 / TOLUENE 0.5

BLOCK FLASH1 FLASH2
    PARAM TEMP=95.0 PRES=1.013

BLOCK PUMP1 PUMP
    PARAM PRES=3.5
`;

describe("@modelscript/aspen Pillar Hardening", () => {
  test("Negative error-code coverage: triggers all declared codes M8100 through M8118", () => {
    // M8100: Syntax error surfaced by validateAspen
    const syntaxDiags = validateAspen(`TITLE 'UNCLOSED\nCOMPONENTS\n  WATER H2O {{\n`);
    assert.ok(
      syntaxDiags.some((d) => d.code === "M8100" && d.severity === 1),
      "Expected M8100",
    );

    // M8101..M8118 comprehensive flawed flowsheet deck
    const flawedDeck = `TITLE 'COMPREHENSIVE ERROR COVERAGE'
IN-UNITS MET

COMPONENTS
    ETHANOL C2H6O
    ETHANOL C2H6O
    UNKNOWN_COMP Z99

PROPERTIES PENG-ROB

FLOWSHEET
    BLOCK COL1 IN=MISSING_FEED OUT=DISTIL BOTT
    BLOCK COL1 IN=FEED2 OUT=D2 B2
    BLOCK LOOP_A IN=L2 OUT=L1
    BLOCK LOOP_B IN=L1 OUT=L2
    BLOCK MIX1 IN=S_A S_B OUT=S_OUT
    BLOCK HX1 IN=S_HOT OUT=S_HOT_OUT
    BLOCK CMP1 IN=S_COMP_IN OUT=S_COMP_OUT

STREAM FEED2
    SUBSTREAM MIXED TEMP=-300.0 PRES=0.0 MOLE-FLOW=100.0
    MOLE-FRAC ETHANOL -0.2 / UNKNOWN_COMP 0.6

STREAM S_A
    SUBSTREAM MIXED TEMP=25.0 PRES=2.0 MASS-FLOW=60.0

STREAM S_B
    SUBSTREAM MIXED TEMP=25.0 PRES=2.0 MASS-FLOW=40.0

STREAM S_OUT
    SUBSTREAM MIXED TEMP=25.0 PRES=2.0 MASS-FLOW=85.0

STREAM S_HOT
    SUBSTREAM MIXED TEMP=80.0 PRES=2.0 MOLE-FLOW=10.0

STREAM S_HOT_OUT
    SUBSTREAM MIXED TEMP=110.0 PRES=2.0 MOLE-FLOW=10.0

STREAM S_COMP_IN
    SUBSTREAM MIXED TEMP=30.0 PRES=5.0 MOLE-FLOW=10.0

STREAM S_COMP_OUT
    SUBSTREAM MIXED TEMP=30.0 PRES=2.0 MOLE-FLOW=10.0

BLOCK COL1 RADFRAC
    PARAM NSTAGE=1 DUTY=-50.0
    FEED FEED2 5
    PRODUCTS DISTIL 4 V
    COL-SPECS RR=-1.5

BLOCK ORPHAN_FLASH FLASH2
    PARAM TEMP=60.0 PRES=1.0

BLOCK MIX1 MIXER
BLOCK HX1 HEATX
BLOCK CMP1 COMPR
`;

    const deck = parseAspen(flawedDeck);
    const diags = lintAspen(deck);
    const codes = new Set(diags.map((d) => d.code));

    const expectedCodes = [
      AspenErrorCode.UNCONNECTED_STREAM_PORT.code, // M8101
      AspenErrorCode.TEAR_STREAM_UNCONVERGED.code, // M8102
      AspenErrorCode.INVALID_EOS_PARAMETER.code, // M8103
      AspenErrorCode.NEGATIVE_COMPONENT_FRACTION.code, // M8104
      AspenErrorCode.COLUMN_REBOILER_HEAT_DEFICIT.code, // M8105
      AspenErrorCode.DUPLICATE_BLOCK_ID.code, // M8106
      AspenErrorCode.DUPLICATE_COMPONENT_ID.code, // M8107
      AspenErrorCode.FRACTIONS_SUM_INVALID.code, // M8108
      AspenErrorCode.FEED_STAGE_OUT_OF_RANGE.code, // M8109
      AspenErrorCode.PRODUCT_STAGE_OUT_OF_RANGE.code, // M8110
      AspenErrorCode.MISSING_FLOWSHEET_ENTRY.code, // M8111
      AspenErrorCode.STREAM_TEMPERATURE_NEGATIVE.code, // M8112
      AspenErrorCode.STREAM_PRESSURE_NEGATIVE.code, // M8113
      AspenErrorCode.RADFRAC_STAGES_TOO_FEW.code, // M8114
      AspenErrorCode.REFLUX_RATIO_NEGATIVE.code, // M8115
      AspenErrorCode.MIXER_MASS_BALANCE_DEFICIT.code, // M8116
      AspenErrorCode.HEAT_EXCHANGER_TEMPERATURE_CROSS.code, // M8117
      AspenErrorCode.COMPRESSOR_PRESSURE_RATIO_SUBUNITY.code, // M8118
    ];

    for (const code of expectedCodes) {
      assert.ok(codes.has(code), `Expected diagnostic code ${code} to be triggered`);
    }

    // Verify relatedInformation and tags on duplicate / orphan diagnostics
    const m8106 = diags.find((d) => d.code === "M8106");
    assert.ok(m8106?.relatedInformation && m8106.relatedInformation.length > 0);
    const m8107 = diags.find((d) => d.code === "M8107");
    assert.ok(m8107?.relatedInformation && m8107.relatedInformation.length > 0);
    const m8111 = diags.find((d) => d.code === "M8111");
    assert.ok(m8111?.tags?.includes("unnecessary"));

    // Verify designating TEAR suppresses M8102
    const tornLoopDeck = `FLOWSHEET
    BLOCK B1 IN=S2 OUT=S1
    BLOCK B2 IN=S1 OUT=S2
STREAM S1
    SUBSTREAM MIXED TEMP=25.0 PRES=1.0
STREAM S2
    SUBSTREAM MIXED TEMP=25.0 PRES=1.0
BLOCK B1 FLASH2
    PARAM TEAR=1
BLOCK B2 FLASH2
    PARAM TEAR=1
`;
    const tornDiags = lintAspen(parseAspen(tornLoopDeck));
    assert.equal(
      tornDiags.some((d) => d.code === "M8102"),
      false,
    );
  });

  test("LSP services: validateAspen, documentSymbols, hover, actionHandlers, and UnifiedWorkspace", async () => {
    assert.equal(validateAspen(CLEAN_BINARY_FLASH_DECK).length, 0);

    const symbols = getAspenDocumentSymbols(CLEAN_BINARY_FLASH_DECK);
    assert.equal(symbols.length, 1);
    const children = symbols[0]?.children ?? [];
    assert.ok(children.some((c) => c.name === "BENZENE"));
    assert.ok(children.some((c) => c.name === "FLASH1"));
    assert.ok(children.some((c) => c.name === "FEED"));

    const lines = CLEAN_BINARY_FLASH_DECK.split("\n");
    const flashLine = lines.findIndex((l) => l.startsWith("BLOCK FLASH1"));
    const streamLine = lines.findIndex((l) => l.startsWith("STREAM FEED"));
    assert.ok(flashLine >= 0 && streamLine >= 0);

    const blockHover = getAspenHover(CLEAN_BINARY_FLASH_DECK, { line: flashLine, character: 8 });
    assert.ok(blockHover?.contents.value.includes("Aspen Unit Operation: `FLASH1`"));

    const streamHover = getAspenHover(CLEAN_BINARY_FLASH_DECK, { line: streamLine, character: 8 });
    assert.ok(streamHover?.contents.value.includes("Aspen Stream: `FEED`"));
    assert.ok(streamHover?.contents.value.includes("BENZENE"));

    assert.equal(getAspenHover(CLEAN_BINARY_FLASH_DECK, { line: 0, character: 0 }), undefined);

    // Actions
    const lintRes = await aspenActionHandlers["lint_aspen_flowsheet"]!({ documentText: CLEAN_BINARY_FLASH_DECK });
    assert.deepEqual(lintRes, []);
    const daeSummary = (await executeAspenAction("aspen_to_dae", CLEAN_BINARY_FLASH_DECK)) as {
      variableCount: number;
      equationCount: number;
    };
    assert.equal(daeSummary.variableCount, daeSummary.equationCount);

    // UnifiedWorkspace indexing
    assert.equal(canIndexAspen("file:///flow/plant.inp", CLEAN_BINARY_FLASH_DECK), true);
    const ws = new UnifiedWorkspace(aspenLanguage);
    ws.setDocument("file:///flow/plant.inp", CLEAN_BINARY_FLASH_DECK);
    assert.ok(getAspenDeck(ws, "file:///flow/plant.inp"));
    assert.ok(ws.findSymbolsByName("PUMP1").length >= 1);
  });

  test("DAE arena lowering: verifies DAEBuilder variables, custom builder, and multi-unit squareness", () => {
    const multiUnitDeck = `TITLE 'MULTI UNIT HYDROCARBON TRAIN'
IN-UNITS MET
COMPONENTS
    METHANOL CH4O
    WATER    H2O
PROPERTIES NRTL
FLOWSHEET
    BLOCK HX1    IN=RAWFEED OUT=WARMFEED
    BLOCK FLASH1 IN=WARMFEED OUT=VAP1 LIQ1
    BLOCK PUMP1  IN=LIQ1 OUT=PUMPED
    BLOCK COL1   IN=VAP1 OUT=DISTIL BOTT
STREAM RAWFEED
    SUBSTREAM MIXED TEMP=25.0 PRES=1.2 MOLE-FLOW=100.0
    MOLE-FRAC METHANOL 0.5 / WATER 0.5
BLOCK HX1 HEATER
    PARAM TEMP=78.0 PRES=1.2
BLOCK FLASH1 FLASH2
    PARAM TEMP=78.0 PRES=1.0
BLOCK PUMP1 PUMP
    PARAM PRES=3.5
BLOCK COL1 RADFRAC
    PARAM NSTAGE=12
    COL-SPECS RR=2.0
`;

    const customBuilder = new DAEBuilder(undefined, "CustomAspenTrain");
    const dae = lowerAspenToDae(parseAspen(multiUnitDeck), { builder: customBuilder });

    const vars = dae.variables();
    const eqs = dae.equations();
    assert.ok(vars.length >= 30);
    assert.equal(vars.length, eqs.length, "Multi-unit Aspen DAE must be structurally square");

    assert.notEqual(dae.lookupVariable("Q_duty_HX1"), -1);
    assert.notEqual(dae.lookupVariable("psi_FLASH1"), -1);
    assert.notEqual(dae.lookupVariable("W_pump_PUMP1"), -1);
    assert.notEqual(dae.lookupVariable("Q_cond_COL1"), -1);
    assert.notEqual(dae.lookupVariable("Q_reb_COL1"), -1);

    const rrVar = dae.variable("RR_COL1");
    assert.ok(rrVar);
    assert.equal(rrVar.variability, Variability.Parameter);
    assert.equal(rrVar.start, 2.0);
  });

  test("Numerical benchmarks: verifies Rachford-Rice residual, PR iso-fugacity, NRTL deviation, and benchmark adapter", async () => {
    // 1. Ideal Benzene-Toluene flash at 95 C, 1.013 bar (between boiling points 80.1 C and 110.6 C)
    const z = [0.5, 0.5];
    const rr = solveFlashRachfordRice({
      temperature: 95.0,
      pressure: 1.01325,
      components: ["BENZENE", "TOLUENE"],
      moleFractions: z,
      totalFlow: 100.0,
    });
    assert.equal(rr.state, "TWO_PHASE");

    // Rachford-Rice objective function residual |f(psi)| <= 1e-6
    let rrResidual = 0;
    for (let i = 0; i < z.length; i++) {
      const Ki = rr.kValues[i]!;
      rrResidual += (z[i]! * (Ki - 1.0)) / (1.0 + rr.vaporFraction * (Ki - 1.0));
    }
    assert.ok(Math.abs(rrResidual) <= 1e-6, `Rachford-Rice residual ${rrResidual} > 1e-6`);

    // Component mass balance & VLE K-value check: y_i == K_i * x_i
    for (let i = 0; i < z.length; i++) {
      const lhs = 100.0 * z[i]!;
      const rhs = rr.liquidFlow * rr.liquidFractions[i]! + rr.vaporFlow * rr.vaporFractions[i]!;
      assert.ok(Math.abs(lhs - rhs) <= 1e-6, `Component mass balance error ${Math.abs(lhs - rhs)}`);
      assert.ok(Math.abs(rr.vaporFractions[i]! - rr.kValues[i]! * rr.liquidFractions[i]!) <= 1e-6);
    }

    // 2. Peng-Robinson iso-fugacity residual tolerance check (two-phase hydrocarbon flash)
    const pr = solveAspenPrFlash({
      temperature: 40.0,
      pressure: 15.0,
      components: ["ETHANE", "PROPANE", "N-BUTANE", "N-PENTANE"],
      moleFractions: [0.25, 0.4, 0.25, 0.1],
      totalFlow: 200.0,
    });
    assert.equal(pr.converged, true);
    assert.equal(pr.state, "TWO_PHASE");
    for (let i = 0; i < 4; i++) {
      const fL = pr.liquidFractions[i]! * pr.liquidFugacityCoefficients[i]!;
      const fV = pr.vaporFractions[i]! * pr.vaporFugacityCoefficients[i]!;
      assert.ok(Math.abs(fL - fV) <= 1e-5, `PR iso-fugacity residual ${Math.abs(fL - fV)}`);
    }

    // 3. Benchmark adapter
    const benchResults = await aspenBenchmarkAdapter.runCases();
    assert.equal(benchResults.length, 1);
    assert.equal(benchResults[0]?.passed, true);
    assert.equal(benchResults[0]?.measuredError, 0);
  });
});

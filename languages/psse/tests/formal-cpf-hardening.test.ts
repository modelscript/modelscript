// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeSmallSignalStability,
  auditProtectionCoordination,
  calibrateDyrParameters,
  lintPsseWorkspace,
  parseDyr,
  parseRaw,
  solveContinuationPowerFlow,
  verifyDiscreteControlChattering,
  verifyHc4StaticTransferFeasibility,
  verifyN1UnslackedIslandBridges,
  verifyParametricVoltageCollapseNlsat,
  verifySeqZeroSequenceGrounding,
  type PmuPlaybackTelemetry,
  type PsseDyrCase,
  type RelaySetting,
} from "../src/index.js";

test("1. verifyDiscreteControlChattering populates DAEBuilder with bus voltages and IfElse/When mode equations", () => {
  const healthyRaw = `0, 100.0, 33, 0, 1, 60.0 /
HEALTHY CONTROLS
CASE
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.00, 0.0 /
2, 'REG  ', 138.0, 1, 1, 1, 1, 1.00, 0.0 /
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 20.0, 5.0, 0, 0, 0, 0, 1, 1, 0 /
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 20.0, 5.0, 100.0, -100.0, 1.00, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0 /
0 / END OF GENERATOR DATA
0 / END OF BRANCH DATA
1, 2, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'OLTC1', 1, 1, 1.0 /
0.002, 0.08, 100.0 /
1.00, 230.0, 0.0, 150.0, 150.0, 150.0, 1, 2, 1.10, 0.90, 1.02, 0.98, 33, 0, 0.0, 0.0, 0.0 /
1.00, 138.0 /
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
2, 1, 0, 1, 1.03, 0.97, 0, 100.0, ' ', 0.0, 2, 10.0 /
0 / END OF SWITCHED SHUNT DATA
Q
`;
  const healthyCase = parseRaw(healthyRaw);
  const healthyDiags = verifyDiscreteControlChattering(healthyCase);
  assert.equal(
    healthyDiags.filter((d) => d.code === "P8006").length,
    0,
    `Expected no P8006 for healthy deadbands, got: ${healthyDiags.map((d) => d.message).join("; ")}`,
  );

  // Inverted OLTC and SwitchedShunt deadbands trigger HybridModeConsistencyVerifier + direct P8006
  const badRaw = healthyRaw.replace("1.02, 0.98, 33", "0.97, 1.03, 33").replace("1.03, 0.97, 0", "0.98, 1.02, 0");
  const badCase = parseRaw(badRaw);
  const badDiags = verifyDiscreteControlChattering(badCase);
  assert.ok(badDiags.some((d) => d.code === "P8006"));
  assert.ok(
    badDiags.some((d) => d.message.includes("non-disjoint guards")),
    "Expected HybridModeConsistencyVerifier to flag non-disjoint mode guards",
  );
});

test("2. solveContinuationPowerFlow (PALC) traces both upper and lower branches past the nose point", () => {
  const twoBusRaw = `0, 100.0, 33, 0, 1, 60.0 /
2-BUS PALC NOSE TEST
LINE 2
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.0000, 0.0000 /
2, 'LOAD ', 230.0, 1, 1, 1, 1, 1.0000, 0.0000 /
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 100.0, 20.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0 /
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 100.0, 20.0, 500.0, -500.0, 1.0000, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 500.0, 0.0 /
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.0, 0.25, 0.0, 500.0, 500.0, 500.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0 /
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / END OF SWITCHED SHUNT DATA
Q
`;
  const twoBusCase = parseRaw(twoBusRaw);
  const cpfFull = solveContinuationPowerFlow(twoBusCase, {
    stepSize: 0.15,
    maxSteps: 60,
    traceLowerBranch: true,
  });

  // Analytical lossless 2-bus nose for E=1, X=0.25, P0=1.0, Q0=0.2:
  // S_max = E^2 / (2*X*(1 + sin(phi))) * cos(phi); phi = atan(0.2) => P_max = 1.6396 pu => lambda_max = 0.6396
  assert.equal(cpfFull.converged, true);
  assert.ok(
    Math.abs(cpfFull.lambdaMax - 0.6396) < 0.03,
    `Expected analytical lambdaMax ~0.6396, got ${cpfFull.lambdaMax}`,
  );
  assert.equal(cpfFull.weakestBus, 2);

  const upperSteps = cpfFull.steps.filter((s) => s.isUpperBranch);
  const lowerSteps = cpfFull.steps.filter((s) => !s.isUpperBranch);
  assert.ok(upperSteps.length >= 3, "Expected multiple upper-branch steps");
  assert.ok(lowerSteps.length >= 2, `Expected genuine lower-branch steps, got ${lowerSteps.length}`);
  // Lower branch must exhibit decreasing voltage and decreasing lambda
  assert.ok(
    lowerSteps[lowerSteps.length - 1]!.minVoltagePu < cpfFull.criticalVoltagePu,
    "Lower branch voltage should decrease below critical nose voltage",
  );
  assert.ok(
    lowerSteps[lowerSteps.length - 1]!.lambda < cpfFull.lambdaMax,
    "Lower branch lambda should decrease below lambdaMax",
  );

  const cpfUpperOnly = solveContinuationPowerFlow(twoBusCase, {
    stepSize: 0.15,
    maxSteps: 60,
    traceLowerBranch: false,
  });
  assert.equal(
    cpfUpperOnly.steps.filter((s) => !s.isUpperBranch).length,
    0,
    "traceLowerBranch=false should stop at the nose point",
  );
});

test("3. small-signal.ts computes true normalized participation factors via left/right eigenvectors", () => {
  // Two decoupled single-bus/two-bus islands with distinct inertias (H1=2.0 vs H2=8.0)
  const twoAreaDecoupledRaw = `0, 100.0, 33, 0, 1, 60.0 /
TWO DECOUPLED ISLANDS MODAL TEST
LINE 2
1, 'GEN_FAST', 230.0, 3, 1, 1, 1, 1.00, 0.0 /
2, 'LOAD_1  ', 230.0, 1, 1, 1, 1, 1.00, 0.0 /
3, 'GEN_SLOW', 230.0, 2, 1, 1, 1, 1.00, 0.0 /
4, 'LOAD_2  ', 230.0, 1, 1, 1, 1, 1.00, 0.0 /
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 60.0, 10.0, 0, 0, 0, 0, 1, 1, 0 /
4, '1 ', 1, 1, 1, 60.0, 10.0, 0, 0, 0, 0, 1, 1, 0 /
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 60.0, 10.0, 200.0, -200.0, 1.00, 0, 100.0, 0.0, 0.25, 0, 0, 1, 1, 100.0, 200.0, 0.0 /
3, '1 ', 60.0, 10.0, 200.0, -200.0, 1.00, 0, 100.0, 0.0, 0.25, 0, 0, 1, 1, 100.0, 200.0, 0.0 /
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01, 0.10, 0.0, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 0.0 /
3, 4, '1 ', 0.01, 0.10, 0.0, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 0.0 /
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
  const dyr = `
1 'GENROU' '1' 6.0 0.05 0.5 0.05 2.0 0.0 1.6 1.5 0.25 0.40 0.18 0.12 0.05 0.2 /
3 'GENROU' '1' 6.0 0.05 0.5 0.05 9.0 0.0 1.6 1.5 0.25 0.40 0.18 0.12 0.05 0.2 /
`;
  const c = parseRaw(twoAreaDecoupledRaw);
  const dyrCase = parseDyr(dyr);
  const modal = analyzeSmallSignalStability(c, { dyr: dyrCase, method: "qr" });
  assert.equal(modal.summary.totalMachines, 2);
  assert.ok(modal.modes.length >= 2);
  for (const mode of modal.modes) {
    const sumTop = mode.participations.reduce((s, p) => s + p.factor, 0);
    assert.ok(sumTop > 0 && sumTop <= 1.0 + 1e-6, `Expected normalized participation sum in (0, 1], got ${sumTop}`);
    for (const part of mode.participations) {
      assert.ok(part.factor >= 0 && part.factor <= 1.0 + 1e-6);
    }
  }
});

test("4. dyr-calibrator.ts resolves multi-unit colon-keyed DYR maps (${gen.i}:${gen.id.trim()})", () => {
  const raw = `0, 100.0, 33, 0, 0, 60.0 /
MULTI UNIT TEST
LINE 2
1, 'BUS 1', 16.5, 3, 1, 1, 1, 1.04, 0.0 /
0 / END OF BUS DATA
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1', 100.0, 30.0, 300.0, -300.0, 1.04, 0, 100.0, 0.0, 0.04, 0.0, 0.0, 1.0, 1, 100.0, 250.0, 10.0 /
1, '2', 100.0, 30.0, 300.0, -300.0, 1.04, 0, 100.0, 0.0, 0.04, 0.0, 0.0, 1.0, 1, 100.0, 250.0, 10.0 /
0 / END OF GENERATOR DATA
Q
`;
  const dyrRaw = `
1 'GENROU' '1' 8.96 0.05 0.60 0.05 3.0 0.0 1.56 1.06 0.296 0.296 0.177 0.13 0.10 0.30 /
1 'GENROU' '2' 8.96 0.05 0.60 0.05 7.5 0.0 1.56 1.06 0.296 0.296 0.177 0.13 0.10 0.30 /
1 'EXST1' '2' 0.0 5.0 -5.0 0.0 0.0 220.0 0.05 4.0 -4.0 0.0 0.0 0.0 /
`;
  const psseCase = parseRaw(raw);
  const parsedDyr = parseDyr(dyrRaw);
  // Build colon-keyed maps matching `${ibus}:${id}` with unit '1' registered under fallback "1"
  const genRec1 = parsedDyr.records[0]!;
  const genRec2 = parsedDyr.records[1]!;
  const excRec2 = parsedDyr.records[2]!;
  const colonDyr: PsseDyrCase = {
    records: parsedDyr.records,
    generatorsByBusId: new Map([
      ["1", genRec1],
      ["1:1", genRec1],
      ["1:2", genRec2],
    ]),
    excitersByBusId: new Map([["1:2", excRec2]]),
    governorsByBusId: new Map(),
    stabilizersByBusId: new Map(),
  };

  const telemetry: PmuPlaybackTelemetry = {
    timeSec: new Float64Array([0, 0.02, 0.04, 0.06]),
    vTerminalPu: new Float64Array([1.04, 1.04, 1.04, 1.04]),
    frequencyHz: new Float64Array([60, 60, 60, 60]),
    pActiveMw: new Float64Array([100, 100, 100, 100]),
    qReactiveMvar: new Float64Array([30, 30, 30, 30]),
  };

  const gen2 = psseCase.generators[1]!;
  const report = calibrateDyrParameters(gen2, colonDyr, telemetry, { maxIterations: 2 });
  const hParam = report.parameters.find((p) => p.name === "H");
  const kaParam = report.parameters.find((p) => p.name === "Ka");
  assert.equal(hParam?.initialValue, 7.5, "Should resolve generator '1:2' with H=7.5 instead of fallback '1' (H=3.0)");
  assert.equal(kaParam?.initialValue, 220.0, "Should resolve exciter '1:2' with Ka=220");
});

test("5. protection-auditor.ts enforces PRC-024 continuous bands [0.90, 1.10] pu (>4s) and [59.5, 60.5] Hz (>180s) scaled by basfrq", () => {
  const raw60 = parseRaw(`0, 100.0, 33, 0, 0, 60.0 /\n60HZ\nCASE\n1, 'B1', 138.0, 3, 1, 1, 1, 1.0, 0.0 /\n0 /\nQ\n`);
  const raw50 = parseRaw(`0, 100.0, 33, 0, 0, 50.0 /\n50HZ\nCASE\n1, 'B1', 138.0, 3, 1, 1, 1, 1.0, 0.0 /\n0 /\nQ\n`);

  const longDelayViolations: RelaySetting[] = [
    { deviceId: "UV_CONT", ansiCode: 27, elementName: "Gen 1", pickupValue: 0.92, timeDelaySec: 10.0 },
    { deviceId: "OV_CONT", ansiCode: 59, elementName: "Gen 1", pickupValue: 1.08, timeDelaySec: 10.0 },
    { deviceId: "UF_CONT", ansiCode: 81, elementName: "Gen 1", pickupValue: 59.7, timeDelaySec: 200.0 },
    { deviceId: "OF_CONT", ansiCode: 81, elementName: "Gen 1", pickupValue: 60.3, timeDelaySec: 200.0 },
  ];
  const rep60Bad = auditProtectionCoordination(raw60, longDelayViolations);
  assert.equal(rep60Bad.summary.violations, 4, "All 4 relays inside continuous band at long delay must violate");

  const longDelayCompliant: RelaySetting[] = [
    { deviceId: "UV_OK", ansiCode: 27, elementName: "Gen 1", pickupValue: 0.88, timeDelaySec: 10.0 },
    { deviceId: "OV_OK", ansiCode: 59, elementName: "Gen 1", pickupValue: 1.12, timeDelaySec: 10.0 },
    { deviceId: "UF_OK", ansiCode: 81, elementName: "Gen 1", pickupValue: 59.4, timeDelaySec: 200.0 },
    { deviceId: "OF_OK", ansiCode: 81, elementName: "Gen 1", pickupValue: 60.6, timeDelaySec: 200.0 },
  ];
  const rep60Ok = auditProtectionCoordination(raw60, longDelayCompliant);
  assert.equal(rep60Ok.summary.violations, 0);
  assert.equal(rep60Ok.overallStatus, "COMPLIANT");

  // 50 Hz scaling: [59.5, 60.5] * (50/60) = [49.583, 50.417] Hz
  const rep50Bad = auditProtectionCoordination(raw50, [
    { deviceId: "UF50_BAD", ansiCode: 81, elementName: "Gen 1", pickupValue: 49.7, timeDelaySec: 200.0 },
  ]);
  assert.equal(rep50Bad.summary.violations, 1);
  const rep50Ok = auditProtectionCoordination(raw50, [
    { deviceId: "UF50_OK", ansiCode: 81, elementName: "Gen 1", pickupValue: 49.4, timeDelaySec: 200.0 },
  ]);
  assert.equal(rep50Ok.summary.violations, 0);
});

test("6. fast-static-checks.ts & lints/workspace.ts handle Math.abs(br.j), per-component bridges, CZ=2/3 + shunts/br.b, CC=1, and DYR URI routing", () => {
  // Two disconnected islands, each with 1 slack bus; Island 1 has bridge 1 -> -2 (negative metered J)
  const twoIslandRaw = `0, 100.0, 33, 0, 1, 60.0 /
TWO ISLAND BRIDGE & SHUNT TEST
CASE
1, 'ISL1_SLK', 230.0, 3, 1, 1, 1, 1.0, 0.0 /
2, 'ISL1_LD ', 230.0, 1, 1, 1, 1, 1.0, 0.0 /
3, 'ISL2_SLK', 230.0, 3, 1, 1, 1, 1.0, 0.0 /
4, 'ISL2_LD ', 230.0, 1, 1, 1, 1, 1.0, 0.0 /
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 40.0, 90.0, 0, 0, 0, 0, 1, 1, 0 /
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 40.0, 0.0, 30.0, -30.0, 1.0, 0, 100.0, 0.0, 0.2, 0, 0, 1, 1, 100.0, 200.0, 0.0 /
3, '1 ',  0.0, 0.0, 10.0, -10.0, 1.0, 0, 100.0, 0.0, 0.2, 0, 0, 1, 1, 100.0, 200.0, 0.0 /
0 / END OF GENERATOR DATA
1, -2, '1 ', 0.01, 0.10, 0.30, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 0.0 /
3,  4, '1 ', 0.01, 0.10, 0.00, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 0.0 /
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
2, 1, 0, 1, 1.03, 0.97, 0, 100.0, ' ', 0.0, 2, 20.0 /
0 / END OF SWITCHED SHUNT DATA
Q
`;
  const c = parseRaw(twoIslandRaw);
  // Both bridges (1-2 and 3-4) isolate non-slack buses in their respective components
  const p8011 = verifyN1UnslackedIslandBridges(c);
  assert.equal(p8011.length, 2, `Expected 2 per-component P8011 bridges, got ${p8011.length}`);

  // Total Q load = 90 Mvar; Gen Qmax = 40 Mvar, switchedShunt = 40 Mvar, br.b = 0.30*100 = 30 Mvar => 110 Mvar > 90/1.25
  const p8014 = verifyHc4StaticTransferFeasibility(c);
  assert.equal(
    p8014.length,
    0,
    `Expected switchedShunt + br.b to satisfy reactive balance in P8014, got: ${p8014.map((d) => d.message).join("; ")}`,
  );

  // Zero-seq with negative metered branch 1 -> -2 connects bus 2 to grounded gen bus 1
  const p8013 = verifySeqZeroSequenceGrounding(c, {
    generators: [],
    branches: [],
    mutuals: [],
    transformers: [],
    shunts: [],
  });
  assert.equal(p8013.length, 0, "Negative br.j should still connect bus 2 to grounded bus 1 in zero-seq");

  // NLSAT check with negative br.j
  const p8017 = verifyParametricVoltageCollapseNlsat(c, 1.1);
  assert.equal(p8017.length, 0, "Bus 2 with negative br.j should resolve incident admittance cleanly");

  // CZ=2 transformer impedance scaling: sbase=100, sbase12=25 => x_sys = 0.25 * (100/25) = 1.0 pu
  // At Vmax=1.1, pMax = 1.21 / 1.0 = 1.21 pu = 121 MVA => 200 MVA load must fail P8014!
  const cz2Raw = `0, 100.0, 33, 0, 1, 60.0 /
CZ2 TEST
CASE
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.0, 0.0 /
2, 'LOAD ', 138.0, 1, 1, 1, 1, 1.0, 0.0 /
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 200.0, 0.0, 0, 0, 0, 0, 1, 1, 0 /
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 200.0, 0.0, 300.0, -300.0, 1.0, 0, 100.0, 0.0, 0.2, 0, 0, 1, 1, 100.0, 300.0, 0.0 /
0 / END OF GENERATOR DATA
0 / END OF BRANCH DATA
1, 2, 0, '1 ', 1, 2, 1, 0.0, 0.0, 2, 'CZ2_XFMR', 1, 1, 1.0 /
0.0, 0.25, 25.0 /
1.0, 230.0, 0.0, 100.0, 100.0, 100.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0, 0, 0 /
1.0, 138.0 /
0 / END OF TRANSFORMER DATA
Q
`;
  const cz2Diags = verifyHc4StaticTransferFeasibility(parseRaw(cz2Raw));
  assert.ok(
    cz2Diags.some((d) => d.code === "P8014"),
    "CZ=2 transformer scaling (x12=0.25 on 25 MVA -> 1.0 pu on 100 MVA) should flag 200 MVA demand as P8014",
  );

  // Workspace routing: CC=1 with grounding impedance is valid; P7001/P8001/P8012/P8015/P8016/P8018 route to dyrUri
  const wsRaw = `0, 100.0, 33, 0, 1, 60.0 /
WS ROUTING TEST
CASE
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.0, 0.0 /
2, 'HEAVY', 230.0, 1, 1, 1, 1, 0.92, -25.0 /
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 180.0, 60.0, 0, 0, 0, 0, 1, 1, 0 /
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 185.0, 60.0, 300.0, -300.0, 1.0, 0, 100.0, 0.0, 0.25, 0, 0, 1, 1, 100.0, 150.0, 0.0 /
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01, 0.30, 0.02, 250.0, 250.0, 250.0, 0, 0, 0, 0, 1, 1, 10.0 /
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
  const wsDyr = `
1 'GENCLS' 1 0.4 1.0 /
99 'GENCLS' 1 4.0 2.0 /
1 'FRQTPAT' 1 60.2 59.8 0.1 0.1 /
1 'FRQTPAT' 2 59.8 60.2 0.1 0.1 /
`;
  const wsSeq = `0, 33 / SEQ
1, '1 ', 0.001, 0.20, 0.001, 0.20, 0.001, 0.08, 0.0, 0.0 /
0 /
0 /
1, 2, '1 ', 0.01, 0.30, 0.0, 0.0, 0.0, 0.0, 0.0 /
0 /
0 /
1, 2, 0, '1 ', 1, 0.01, 0.05, 0.01, 0.10, 0.0, 0.0, 0.0, 0.0 /
0 /
Q
`;
  const rawUri = "file:///ws/case.raw";
  const dyrUri = "file:///ws/case.dyr";
  const seqUri = "file:///ws/case.seq";
  const wsDiags = lintPsseWorkspace(
    new Map([
      [rawUri, wsRaw],
      [dyrUri, wsDyr],
      [seqUri, wsSeq],
    ]),
    rawUri,
    { tier: "formal" },
  );

  // CC=1 with non-zero rg1/xg1 must NOT emit P5008
  assert.equal(
    wsDiags.filter((d) => d.code === "P5008").length,
    0,
    `CC=1 (Yg-Yg) with grounding impedance should not emit P5008`,
  );

  // All .dyr-spanned diagnostics must route to dyrUri (P8015 is deduplicated against P8001 on identical spans)
  for (const code of ["P7001", "P8001", "P8012", "P8016", "P8018"]) {
    const matches = wsDiags.filter((d) => d.code === code);
    assert.ok(matches.length > 0, `Expected diagnostic ${code} to be emitted`);
    for (const d of matches) {
      assert.equal(d.uri, dyrUri, `Expected ${code} to route to ${dyrUri}, got ${d.uri}`);
    }
  }
  assert.equal(wsDiags.filter((d) => d.code === "P8015").length, 0);
});

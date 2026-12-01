// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { calculateOutputResistance, evaluateBufferCurrent, parseIbis, simulateIbisChannel } from "../src/index.js";

const SOLVER_IBIS = `[IBIS Ver] 4.0
[Component] SOLVER_CHIP
[Package]
R_pkg 0.10 0.05 0.15
L_pkg 1.0nH 0.5nH 1.5nH
C_pkg 0.8pF 0.5pF 1.2pF
[Pin]
1 OUT BUF_OUT

[Model] BUF_OUT
Model_type Output
Polarity Non-Inverting
C_comp 1.2pF 0.8pF 1.5pF
[Voltage Range] 1.8V 1.6V 2.0V
[Pulldown]
-1.8 -0.040 -0.030 -0.050
 0.0  0.000  0.000  0.000
 0.3  0.012  0.008  0.015
 1.8  0.036  0.025  0.045
[Pullup]
-1.8  0.040  0.030  0.050
 0.0  0.000  0.000  0.000
 0.3 -0.012 -0.008 -0.015
 1.8 -0.036 -0.025 -0.045
[Ramp]
dV/dt_r 0.9V/50ps 0.7V/60ps 1.0V/40ps
dV/dt_f 0.9V/50ps 0.7V/60ps 1.0V/40ps
R_load 50
[End]
`;

test("IBIS Solver: calculates output resistance and non-linear dynamic currents", () => {
  const deck = parseIbis(SOLVER_IBIS);
  const outModel = deck.models.get("BUF_OUT")!;

  const { rOnLow, rOnHigh } = calculateOutputResistance(outModel);
  assert.ok(rOnLow > 5 && rOnLow < 100, `Expected realistic R_on low: ${rOnLow}`);
  assert.ok(rOnHigh > 5 && rOnHigh < 100, `Expected realistic R_on high: ${rOnHigh}`);

  const currHigh = evaluateBufferCurrent(outModel, 1.5, 1);
  assert.ok(currHigh.iPullup < 0, "Expected negative IBIS table pullup current when sourcing");
  assert.ok(currHigh.iTotal > 0, "Expected positive sourcing current at high state");
  assert.ok(Math.abs(currHigh.iTotal - 0.012) < 1e-6, `Expected 12mA sourcing at 1.5V, got ${currHigh.iTotal}`);

  const currLow = evaluateBufferCurrent(outModel, 0.3, 0);
  assert.ok(currLow.iPulldown > 0, "Expected positive IBIS table pulldown current when sinking");
  assert.ok(currLow.iTotal < 0, "Expected negative sinking current at low state");
  assert.ok(Math.abs(currLow.iTotal + 0.012) < 1e-6, `Expected -12mA sinking at 0.3V, got ${currLow.iTotal}`);
});

test("IBIS Channel Solver: simulates lossy channel eye diagram", () => {
  const deck = parseIbis(SOLVER_IBIS);
  const outModel = deck.models.get("BUF_OUT")!;

  const sim = simulateIbisChannel(outModel, {
    dataRateGbps: 5,
    channelLossDb: 8,
    txTapWeights: [1.0],
  });

  assert.ok(sim.eyeHeightV > 0, "Eye height should be positive");
  assert.ok(sim.eyeWidthPs > 0, "Eye width should be positive");
  assert.ok(sim.worstCaseIsiV >= 0, "Worst case ISI should be non-negative");
  assert.ok(sim.eyeHeightBer1e12V >= 0, "Statistical eye height should be non-negative");
});

test("IBIS Solver: follows ANSI/EIA-656 pullup sourcing and pulldown sinking sign conventions", () => {
  const ansiIbis = `[IBIS Ver] 3.2
[Component] ANSI_CHIP
[Pin]
1 DQ BT_TEST
[Model] BT_TEST
Model_type I/O
C_comp 1.26pF NA NA
[Voltage Range] 3.3V 3.0V 3.6V
[Pulldown]
-0.6 -10.1758mA -10.4442mA -9.7159mA
 0.0   0.0000A    0.0000A    0.0000A
 0.6  11.2414mA  12.3385mA  10.7982mA
 3.3  60.2259mA  65.1614mA  57.7934mA
[Pullup]
-0.6  11.3503mA  12.2736mA  11.2376mA
 0.0   0.0000A    0.0000A    0.0000A
 0.6 -11.3675mA -12.2629mA -11.2503mA
 3.3 -60.6334mA -63.9594mA -60.3499mA
[End]
`;
  const deck = parseIbis(ansiIbis);
  const model = deck.models.get("BT_TEST")!;

  // At V_pin = 2.7 V (Vcc - V_pin = 0.6 V), Pullup table has -11.3675 mA (negative = into pin in IBIS)
  // so evaluateBufferCurrent reports positive sourcing current +11.3675 mA.
  const high = evaluateBufferCurrent(model, 2.7, 1);
  assert.ok(Math.abs(high.iPullup - -0.0113675) < 1e-7);
  assert.ok(high.iTotal > 0, `Expected positive sourcing current, got ${high.iTotal}`);
  assert.ok(Math.abs(high.iTotal - 0.0113675) < 1e-7);

  // At V_pin = 0.6 V, Pulldown table has +11.2414 mA (positive = into pin in IBIS)
  // so evaluateBufferCurrent reports negative sinking current -11.2414 mA.
  const low = evaluateBufferCurrent(model, 0.6, 0);
  assert.ok(Math.abs(low.iPulldown - 0.0112414) < 1e-7);
  assert.ok(low.iTotal < 0, `Expected negative sinking current, got ${low.iTotal}`);
  assert.ok(Math.abs(low.iTotal + 0.0112414) < 1e-7);
});

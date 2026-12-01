// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { parseModflow, parseModflowPackages, solveAquiferBalance, solveGroundwaterFlow } from "../src/index.js";

const SAMPLE_MODFLOW_DECK = `
BEGIN DIS6
  NLAY 2
  NROW 3
  NCOL 3
  DELR 100.0
  DELC 100.0
  TOP 50.0
  BOTM 20.0 0.0
END DIS6
BEGIN NPF6
  K 15.0
  K33 2.0
END NPF6
BEGIN WEL6
  1 2 2 -400.0
END WEL6
BEGIN RIV6
  1 1 2 48.0 200.0 45.0
END RIV6
BEGIN CHD6
  1 1 1 50.0
  1 3 3 42.0
END CHD6
`;

test("MODFLOW Aquifer Solver — computes water balance and drawdown", () => {
  const model = parseModflow(SAMPLE_MODFLOW_DECK);
  const summary = solveAquiferBalance(model);
  assert.strictEqual(summary.totalPumpingRate, 400.0);
  assert.ok(summary.maxDrawdown > 0);
  assert.strictEqual(summary.cellBudgets.length, 18);
});

test("MODFLOW Groundwater Solver — matches USGS MF6 test001a_Tharmonic unconfined harmonic-mean flow", () => {
  const dis = `
BEGIN Dimensions
  NLAY 1
  NROW 1
  NCOL 10
END Dimensions
BEGIN GRIDDATA
  DELR
    CONSTANT 100.0
  DELC
    CONSTANT 1000.0
  TOP LAYERED
    CONSTANT 10.0
  BOTM LAYERED
    CONSTANT -10.0
END GRIDDATA
`;
  const npf = `
BEGIN GRIDDATA
  ICELLTYPE LAYERED
    CONSTANT 1
  K LAYERED
    CONSTANT 10.0
END GRIDDATA
`;
  const chd = `
BEGIN Period 1
  1 1 1 1D1
  1 1 10 0.0
END Period
`;

  const model = parseModflowPackages({ dis, npf, chd }, "flow15");
  const sol = solveGroundwaterFlow(model);

  assert.strictEqual(sol.converged, true);
  assert.ok((sol.maxResidual ?? 1) < 1e-8, `Expected residual < 1e-8, got ${sol.maxResidual}`);
  assert.ok(Math.abs((sol.totalIn ?? 0) - 1663.7834) < 0.01, `Expected IN≈1663.7834, got ${sol.totalIn}`);
  assert.ok(Math.abs((sol.totalOut ?? 0) - 1663.7834) < 0.01, `Expected OUT≈1663.7834, got ${sol.totalOut}`);

  // Official USGS MODFLOW 6 flow15.lst heads
  const expectedHeads = [10.0, 9.15, 8.26, 7.324, 6.334, 5.281, 4.148, 2.916, 1.552, 0.0];
  const actualHeads = sol.heads?.[0]?.[0] ?? [];
  assert.strictEqual(actualHeads.length, 10);
  for (let i = 0; i < 10; i++) {
    assert.ok(
      Math.abs(actualHeads[i]! - expectedHeads[i]!) < 0.001,
      `Cell (1,1,${i + 1}) head ${actualHeads[i]} vs USGS ${expectedHeads[i]}`,
    );
  }
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  executeIntersectAction,
  intersectActionHandlers,
  parseIntersect,
  solveIntersectReservoir,
  type IntersectSimulationResult,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE_DECK = `RUNSPEC
TITLE
  INTERSECT 3D TPFA Field Management Test
/
DIMENS
  4 4 2 /
FIELD
OIL
WATER
GRID
DX
  32*100.0 /
DY
  32*100.0 /
DZ
  32*20.0 /
PORO
  32*0.24 /
PERMX
  32*250.0 /
PERMY
  32*250.0 /
PERMZ
  32*50.0 /
PROPS
PVDO
  1000.0 1.12 1.40
  2500.0 1.18 1.20
  4000.0 1.24 1.05 /
SWOF
  0.20 0.00 0.90 4.0
  0.50 0.25 0.35 1.5
  0.80 0.78 0.00 0.0 /
SOLUTION
PRESSURE
  32*3800.0 /
SWAT
  32*0.20 /
SCHEDULE
WELSPECS
  'PROD1' 'G1' 2 2 7550.0 'OIL' /
  'INJ1'  'G1' 4 4 7550.0 'WATER' /
/
COMPDAT
  'PROD1' 2 2 1 2 'OPEN' 1* 15.0 0.5 /
  'INJ1'  4 4 1 2 'OPEN' 1* 15.0 0.5 /
/
WCONPROD
  'PROD1' 'OPEN' 'ORAT' 3000.0 1* 1* 1* 1500.0 /
/
WCONINJE
  'INJ1' 'WATER' 'OPEN' 'RATE' 1800.0 1* 4500.0 /
/
`;

describe("@modelscript/intersect — 3D TPFA + IxPy Field-Management Solver", () => {
  it("computes 3D TPFA cell pressures/saturations and enforces IxPy MAX_OIL_RATE & MIN_BHP clamping", () => {
    const deckSource = `${BASE_DECK}
MODEL_DEFINITION "TestField" {
  FIELD_MANAGEMENT "RateAndBhp" {
    WELL_CONSTRAINT "PROD1" {
      WELL = "PROD1"
      MIN_BHP = 2200.0
      MAX_OIL_RATE = 1200.0
    }
  }
}
TSTEP
  30.0 30.0 30.0 /
END
`;
    const deck = parseIntersect(deckSource, "test.ixf");
    const baseline = solveIntersectReservoir(deck, { enableFieldManagement: false });
    const controlled = solveIntersectReservoir(deck);

    assert.equal(controlled.cellPressures.length, 32);
    assert.equal(controlled.cellWaterSaturations.length, 32);
    assert.ok(controlled.poreVolume > 0);
    assert.ok(controlled.stoiip > 0);
    assert.equal(controlled.stepsCount, 3);
    assert.ok(controlled.cumulativeOilProduced > 0);
    assert.ok(
      controlled.cumulativeOilProduced < baseline.cumulativeOilProduced,
      "FM MAX_OIL_RATE + MIN_BHP clamping should reduce cumulative oil vs unconstrained baseline",
    );
    assert.ok(controlled.activeConstraintsTriggered.includes("PROD1:MAX_OIL_RATE"));
    const lastWell = controlled.trajectory[controlled.trajectory.length - 1]?.wells.find((w) => w.wellName === "PROD1");
    assert.ok(lastWell);
    assert.ok(lastWell.oilRate <= 1200.0 + 1e-6);
    assert.ok(lastWell.bhp >= 2200.0 - 1e-6);
  });

  it("enforces MIN_BHP floor when drawdown hits elevated IxPy BHP constraint", () => {
    const deckSource = `${BASE_DECK}
START_PYTHON
  w = fm.get_well("PROD1")
  w.set_constraint("MIN_BHP", 3400.0)
END_PYTHON
TSTEP
  30.0 30.0 /
END
`;
    const deck = parseIntersect(deckSource, "bhp_clamp.ixf");
    const res = solveIntersectReservoir(deck);

    assert.ok(res.activeConstraintsTriggered.includes("PROD1:MIN_BHP"));
    const prod = res.trajectory[0]?.wells.find((w) => w.wellName === "PROD1");
    assert.ok(prod);
    assert.ok(prod.bhp >= 3400.0 - 1e-6, `Expected BHP >= 3400, got ${prod.bhp}`);
  });

  it("enforces MAX_GAS_RATE clamping and MAX_WATER_CUT / SHUT triggers", () => {
    // 1. MAX_GAS_RATE clamping
    const gasDeck = parseIntersect(
      `${BASE_DECK}
START_PYTHON
  fm.set_constraint("PROD1", "MAX_GAS_RATE", 400.0)
END_PYTHON
TSTEP
  30.0 30.0 /
END
`,
      "gas_clamp.ixf",
    );
    const gasRes = solveIntersectReservoir(gasDeck);
    assert.ok(gasRes.activeConstraintsTriggered.includes("PROD1:MAX_GAS_RATE"));
    const gasProd = gasRes.trajectory[gasRes.trajectory.length - 1]?.wells.find((w) => w.wellName === "PROD1");
    assert.ok(gasProd && gasProd.gasRate <= 400.0 + 1e-6);

    // 2. MAX_WATER_CUT shut-in trigger (using initial Swat = 0.45 above Swc = 0.20 so water cut > 0.10)
    const wcDeckSource = BASE_DECK.replace("32*0.20 /", "32*0.45 /");
    const wcDeck = parseIntersect(
      `${wcDeckSource}
MODEL_DEFINITION "WcCutTest" {
  FIELD_MANAGEMENT "WcCtrl" {
    WELL_CONSTRAINT "PROD1" {
      WELL = "PROD1"
      MAX_WATER_CUT = 0.10
    }
  }
}
TSTEP
  30.0 30.0 /
END
`,
      "wcut_shut.ixf",
    );
    const wcRes = solveIntersectReservoir(wcDeck);
    assert.ok(wcRes.activeConstraintsTriggered.includes("PROD1:MAX_WATER_CUT"));
    assert.equal(wcRes.cumulativeOilProduced, 0.0);

    // 3. Explicit FM_ACTION SHUT trigger
    const shutDeck = parseIntersect(
      `${BASE_DECK}
MODEL_DEFINITION "ShutTest" {
  FIELD_MANAGEMENT "ShutCtrl" {
    FM_ACTION "ShutProd1" {
      TARGET = "PROD1"
      ACTION = "SHUT"
    }
  }
}
TSTEP
  30.0 /
END
`,
      "shut.ixf",
    );
    const shutRes = solveIntersectReservoir(shutDeck);
    assert.ok(shutRes.activeConstraintsTriggered.includes("PROD1:SHUT"));
    assert.equal(shutRes.cumulativeOilProduced, 0.0);
  });

  it("solves example 01-ixf-field-management/field.ixf and wires LSP/action handlers", async () => {
    const examplePath = path.resolve(__dirname, "../examples/01-ixf-field-management/field.ixf");
    const text = fs.readFileSync(examplePath, "utf-8");

    const lspRes = await executeIntersectAction("intersect_reservoir_solve", text, {
      options: { totalDays: 90.0, stepDays: 30.0 },
    });
    assert.equal(lspRes.cellPressures.length, 6 * 6 * 2);
    assert.equal(lspRes.cellWaterSaturations.length, 6 * 6 * 2);
    assert.equal(lspRes.stepsCount, 3);
    assert.ok(lspRes.activeConstraintsTriggered.length > 0);

    const handlerRes = (await intersectActionHandlers["intersect_reservoir_solve"]?.(
      { documentText: text },
      { options: { totalDays: 60.0, stepDays: 30.0 } },
    )) as IntersectSimulationResult;
    assert.ok(handlerRes);
    assert.equal(handlerRes.stepsCount, 2);
    assert.ok(Array.isArray(handlerRes.activeConstraintsTriggered));
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  executeIntersectAction,
  getIntersectDocumentSymbols,
  getIntersectHover,
  validateIntersect,
} from "../src/index.js";

const LSP_TEST_DECK = `RUNSPEC
TITLE
  Offshore INTERSECT LSP Verification
/
DIMENS
  6 6 2 /
FIELD
OIL
WATER
GRID
DX
  72*100.0 /
DY
  72*100.0 /
DZ
  72*20.0 /
PORO
  72*0.24 /
PERMX
  72*250.0 /
PERMY
  72*250.0 /
PERMZ
  72*50.0 /
PROPS
PVDO
  1000.0 1.12 1.45
  2500.0 1.18 1.25
  4000.0 1.24 1.10 /
SWOF
  0.20 0.00 0.90 4.0
  0.50 0.22 0.35 1.5
  0.80 0.78 0.00 0.0 /
SOLUTION
PRESSURE
  72*3800.0 /
SWAT
  72*0.20 /
SCHEDULE
WELSPECS
  'PROD1' 'G1' 2 2 7550.0 'OIL' /
  'INJ1'  'G1' 5 5 7550.0 'WATER' /
/
COMPDAT
  'PROD1' 2 2 1 2 'OPEN' 1* 15.0 0.5 /
  'INJ1'  5 5 1 2 'OPEN' 1* 15.0 0.5 /
/
WCONPROD
  'PROD1' 'OPEN' 'ORAT' 2200.0 1* 1* 1* 1800.0 /
/
WCONINJE
  'INJ1' 'WATER' 'OPEN' 'RATE' 1800.0 1* 4500.0 /
/
MODEL_DEFINITION "LspField" {
  FIELD_MANAGEMENT "MainFM" {
    WELL_CONSTRAINT "PROD1" {
      WELL = "PROD1"
      MIN_BHP = 2100.0
    }
    START_PYTHON
      w = fm.get_well("PROD1")
      w.set_constraint("MAX_OIL_RATE", 1500.0)
    END_PYTHON
  }
}
TSTEP
  30.0 60.0 /
END
`;

describe("@modelscript/intersect — LSP Diagnostics, Symbols, Hover & Actions", () => {
  it("validateIntersect returns 0 diagnostics on valid deck and M9201/M9203 on flawed decks", () => {
    const clean = validateIntersect(LSP_TEST_DECK, "field.ixf");
    assert.equal(clean.length, 0, JSON.stringify(clean));

    const badConstraint = validateIntersect(
      LSP_TEST_DECK.replace('w.set_constraint("MAX_OIL_RATE", 1500.0)', 'w.set_constraint("MAX_OIL_RATE", -100.0)'),
      "bad_constraint.ixf",
    );
    assert.ok(badConstraint.some((d) => d.code === "M9203" && d.source === "intersect-linter"));

    const undefinedWell = validateIntersect(
      LSP_TEST_DECK.replace('fm.get_well("PROD1")', 'fm.get_well("GHOST_WELL")'),
      "undef_well.ixf",
    );
    assert.ok(undefinedWell.some((d) => d.code === "M9201"));
  });

  it("getIntersectDocumentSymbols returns grid, wells, IXF blocks, and IxPy scripts", () => {
    const symbols = getIntersectDocumentSymbols(LSP_TEST_DECK, "field.ixf");
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.equal(root.name, "LspField");

    const children = root.children ?? [];
    assert.ok(children.some((c) => c.name === "GRID"));
    assert.ok(children.some((c) => c.name === "PROD1"));
    assert.ok(children.some((c) => c.name === "INJ1"));
    assert.ok(children.some((c) => c.name.startsWith("MODEL_DEFINITION")));
    assert.ok(children.some((c) => c.name.startsWith("IxPyBlock")));
  });

  it("getIntersectHover returns rich markdown for wells, IXF blocks, and grid lines", () => {
    const lines = LSP_TEST_DECK.split("\n");

    const prodLine = lines.findIndex((l) => l.includes("'PROD1'"));
    const wellHover = getIntersectHover(LSP_TEST_DECK, { line: prodLine, character: 4 }, "field.ixf");
    assert.ok(wellHover);
    assert.ok(wellHover.contents.value.includes("INTERSECT Well: **PROD1**"));
    assert.ok(wellHover.contents.value.includes("ORAT = 1500"));

    const fmLine = lines.findIndex((l) => l.includes("FIELD_MANAGEMENT"));
    const fmHover = getIntersectHover(LSP_TEST_DECK, { line: fmLine, character: 4 }, "field.ixf");
    assert.ok(fmHover);
    assert.ok(fmHover.contents.value.includes("INTERSECT Field Management & IXF Context"));

    const dimLine = lines.findIndex((l) => l.includes("DIMENS"));
    const gridHover = getIntersectHover(LSP_TEST_DECK, { line: dimLine, character: 2 }, "field.ixf");
    assert.ok(gridHover);
    assert.ok(gridHover.contents.value.includes("INTERSECT Reservoir Grid"));
  });

  it("executeIntersectAction supports lint_intersect, intersect_reservoir_solve, intersect_to_dae, and intersect_to_modelica", async () => {
    const lintRes = await executeIntersectAction("lint_intersect", LSP_TEST_DECK);
    assert.equal(lintRes.length, 0);

    const simRes = await executeIntersectAction("intersect_reservoir_solve", LSP_TEST_DECK, {
      options: { totalDays: 60.0, stepDays: 30.0 },
    });
    assert.equal(simRes.cellPressures.length, 72);
    assert.ok(simRes.cumulativeOilProduced > 0);
    assert.ok(simRes.activeConstraintsTriggered.length > 0);

    const daeRes = await executeIntersectAction("intersect_to_dae", LSP_TEST_DECK);
    assert.ok(daeRes.variableCount > 0);
    assert.ok(daeRes.equationCount > 0);

    const moRes = await executeIntersectAction("intersect_to_modelica", LSP_TEST_DECK, {
      modelName: "LspModelicaProjection",
    });
    assert.ok(moRes.includes("model LspModelicaProjection"));
    assert.ok(moRes.includes("FM_limit_PROD1_ORAT"));
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  executeTNavigatorAction,
  getTNavigatorDocumentSymbols,
  getTNavigatorHover,
  validateTNavigator,
} from "../src/index.js";

const LSP_TEST_DECK = `RUNSPEC
TITLE
  tNavigator LSP Verification Deck
/

DIMENS
  4 4 2 /

FIELD
OIL
WATER

START
  1 'JAN' 2026 /

GRID
DX
  32*125.0 /
DY
  32*125.0 /
DZ
  32*25.0 /
TOPS
  16*7800.0 /
PORO
  32*0.22 /
PERMX
  32*160.0 /
PERMY
  32*160.0 /
PERMZ
  32*32.0 /

ARITHMETIC
  PERMX = PERMX * 1.10 /
/

USER_FUNCTION
  skinFactor(k, rw) = k * 0.05 + rw /
/

PROPS
DENSITY
  52.0 64.0 0.065 /
PVTW
  3900.0 1.024 3.0e-6 0.36 0.0 /
PVDO
  1200.0 1.16 1.42
  3900.0 1.29 0.94 /
SWOF
  0.20 0.00 0.88 4.5
  0.80 0.78 0.00 0.0 /

SOLUTION
PRESSURE
  32*3900.0 /
SWAT
  32*0.22 /

SCHEDULE
WELSPECS
  'PROD1' 'G1' 2 2 7850.0 'OIL' /
/
COMPDAT
  'PROD1' 2 2 1 2 'OPEN' 1* 15.0 0.5 /
/
WCONPROD
  'PROD1' 'OPEN' 'ORAT' 1500.0 1* 1* 1* 1850.0 /
/
TSTEP
  30.0 60.0 90.0 /

UNCERTAINTY
  'poro_mult' 'poro' 'UNIFORM' 0.85 1.15 /
/

HM_OBJECTIVE
  'hm_prod1_wopr' 'PROD1' 'WOPR' 1450.0 1.0 /
/

END
`;

describe("@modelscript/tnavigator — LSP Diagnostics, Symbols, Hover & Actions", () => {
  it("validates clean decks with zero diagnostics and reports M9301-M9306 LSP diagnostics", () => {
    const clean = validateTNavigator(LSP_TEST_DECK);
    assert.equal(clean.length, 0);

    const broken = LSP_TEST_DECK.replace(
      "'poro_mult' 'poro' 'UNIFORM' 0.85 1.15 /",
      "'poro_mult' 'poro' 'NORMAL' 1.5 0.5 1.0 0.0 /",
    )
      .replace("  PERMX = PERMX * 1.10 /", "")
      .replace("'hm_prod1_wopr' 'PROD1' 'WOPR' 1450.0 1.0 /", "'hm_prod1_wopr' 'NO_WELL' 'WOPR' 1450.0 -1.0 /")
      .replace("END", "PYTHON_SCRIPT\nx = 1");

    const diags = validateTNavigator(broken);
    const codes = new Set(diags.map((d) => d.code));
    assert.ok(codes.has("M9301"));
    assert.ok(codes.has("M9302"));
    assert.ok(codes.has("M9303"));
    assert.ok(codes.has("M9304"));
    assert.ok(codes.has("M9305"));
    assert.ok(codes.has("M9306"));

    for (const d of diags) {
      assert.ok(d.range.start.line >= 0);
      assert.ok(d.range.end.line >= d.range.start.line);
      assert.equal(d.source, "tnavigator-linter");
    }
  });

  it("extracts hierarchical document symbols for GRID, PROPS, wells, UQ, HM, user functions, and ARITHMETIC", () => {
    const symbols = getTNavigatorDocumentSymbols(LSP_TEST_DECK);
    assert.equal(symbols.length, 1);

    const root = symbols[0]!;
    assert.equal(root.name, "tNavigator LSP Verification Deck");
    const names = new Set((root.children ?? []).map((c) => c.name));
    assert.ok(names.has("GRID"));
    assert.ok(names.has("PROPS"));
    assert.ok(names.has("PROD1"));
    assert.ok(names.has("poro_mult"));
    assert.ok(names.has("hm_prod1_wopr"));
    assert.ok(names.has("skinFactor"));
    assert.ok(names.has("PERMX"));
  });

  it("provides contextual Markdown hover across UQ, HM, user functions, ARITHMETIC, wells, and grid", () => {
    const lines = LSP_TEST_DECK.split("\n");

    const uqHover = getTNavigatorHover(LSP_TEST_DECK, {
      line: lines.findIndex((l) => l.includes("poro_mult")),
      character: 4,
    });
    assert.ok(uqHover?.contents.value.includes("Uncertainty Parameter"));

    const hmHover = getTNavigatorHover(LSP_TEST_DECK, {
      line: lines.findIndex((l) => l.includes("hm_prod1_wopr")),
      character: 4,
    });
    assert.ok(hmHover?.contents.value.includes("History Matching Objective"));

    const fnHover = getTNavigatorHover(LSP_TEST_DECK, {
      line: lines.findIndex((l) => l.includes("skinFactor")),
      character: 4,
    });
    assert.ok(fnHover?.contents.value.includes("User Function"));

    const arithHover = getTNavigatorHover(LSP_TEST_DECK, {
      line: lines.findIndex((l) => l.includes("PERMX = PERMX")),
      character: 4,
    });
    assert.ok(arithHover?.contents.value.includes("ARITHMETIC"));

    const wellHover = getTNavigatorHover(LSP_TEST_DECK, {
      line: lines.findIndex((l) => l.includes("'PROD1' 'G1'")),
      character: 4,
    });
    assert.ok(wellHover?.contents.value.includes("Well: **PROD1**"));

    const gridHover = getTNavigatorHover(LSP_TEST_DECK, {
      line: lines.findIndex((l) => l.trim() === "DIMENS"),
      character: 0,
    });
    assert.ok(gridHover?.contents.value.includes("Reservoir Grid"));

    const blankHover = getTNavigatorHover(LSP_TEST_DECK, { line: 4, character: 0 });
    assert.equal(blankHover, null);
  });

  it("executes all 4 LSP actions and rejects unknown action names", async () => {
    const lintRes = await executeTNavigatorAction("lint_tnavigator", LSP_TEST_DECK);
    assert.equal(lintRes.filter((d) => d.severity === "error").length, 0);

    const uqRes = await executeTNavigatorAction("tnavigator_uq_solve", LSP_TEST_DECK, {
      options: { samples: 6, seed: 11, days: 90 },
    });
    assert.equal(uqRes.samples, 6);
    assert.ok(uqRes.p50Oil > 0);

    const daeRes = await executeTNavigatorAction("tnavigator_to_dae", LSP_TEST_DECK);
    assert.ok(daeRes.variableCount > 0);
    assert.ok(daeRes.equationCount > 0);

    const moRes = await executeTNavigatorAction("tnavigator_to_modelica", LSP_TEST_DECK, {
      modelName: "LspActionModel",
    });
    assert.ok(moRes.includes("model LspActionModel"));

    await assert.rejects(
      () => executeTNavigatorAction("unknown_tnav_action", LSP_TEST_DECK),
      /Unknown tNavigator action/,
    );
  });
});

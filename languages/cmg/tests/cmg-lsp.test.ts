// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeCmgAction, getCmgDocumentSymbols, getCmgHover, LspSymbolKind, validateCmg } from "../src/index.js";

const SAMPLE_STARS_DECK = `** CMG STARS LSP Test Deck
*RESULTS *SIMULATOR *STARS
*TITLE1 'LSP STARS DualPor'
*INUNIT *SI
*GRID *CART 6 6 3
*DI *CON 30.0
*DJ *CON 30.0
*DK *CON 10.0
*DUALPOR
*DIFRAC *CON 4.0 4.0 2.0
*POR *MATRIX *CON 0.18
*POR *FRACTURE *CON 0.02
*PERMI *CON 250.0
*PERMJ *CON 250.0
*PERMK *CON 45.0
*ROCKCP 2.4e6
*PRES *CON 15000.0
*TEMP *CON 65.0
*SW *CON 0.25
*COMPNAME 'WATER' 'HEAVY_OIL' 'LIGHT_OIL'
*REACTION 'CRACKING'
*REACTANTS 'HEAVY_OIL' 1.0
*PRODUCTS 'LIGHT_OIL' 1.0
*FREQFAC 1.0e5
*EACT 42000.0
*HREACT 180000.0
*WELL 'STEAM_INJ'
*INJECTOR 'STEAM_INJ'
*OPERATE *MAX *STEAM 25.0
*STEAMQUAL 0.85
*TINJW 260.0
*PERF *GEO 'STEAM_INJ'
  2 2 1 2
*WELL 'HOT_PROD'
*PRODUCER 'HOT_PROD'
*OPERATE *MIN *BHP 6000.0
*PERF *GEO 'HOT_PROD'
  5 5 2 3
*DATE 2025 1 1
*DATE 2025 7 1
*STOP
`;

describe("@modelscript/cmg — LSP Validation, Symbols, Hover & Actions", () => {
  it("validates clean and invalid CMG decks via validateCmg", () => {
    const cleanDiags = validateCmg(SAMPLE_STARS_DECK);
    assert.equal(cleanDiags.length, 0);

    const invalidDeck = `*RESULTS *SIMULATOR *STARS
*GRID *CART 0 4 2
*POR *CON 1.2
*PERMI *CON 0.0
*DUALPOR
`;
    const diags = validateCmg(invalidDeck);
    const codes = new Set(diags.map((d) => d.code));
    assert.ok(codes.has("M9401"), "Expected M9401 invalid grid dimensions");
    assert.ok(codes.has("M9402"), "Expected M9402 porosity out of range");
    assert.ok(codes.has("M9403"), "Expected M9403 non-positive permeability");
    assert.ok(codes.has("M9407"), "Expected M9407 missing fracture spacing");
    for (const d of diags) {
      assert.equal(d.severity, 1);
      assert.equal(d.source, "cmg-linter");
    }
  });

  it("extracts hierarchical document symbols via getCmgDocumentSymbols", () => {
    const symbols = getCmgDocumentSymbols(SAMPLE_STARS_DECK);
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.equal(root.name, "LSP STARS DualPor");
    assert.equal(root.kind, LspSymbolKind.Package);

    const children = root.children ?? [];
    const names = children.map((c) => c.name);
    assert.ok(names.includes("GRID"));
    assert.ok(names.includes("WATER"));
    assert.ok(names.includes("HEAVY_OIL"));
    assert.ok(names.includes("CRACKING"));
    assert.ok(names.includes("STEAM_INJ"));
    assert.ok(names.includes("HOT_PROD"));

    const gridSym = children.find((c) => c.name === "GRID");
    assert.ok(gridSym?.detail?.includes("Dual-Porosity"));
  });

  it("returns markdown hover cards for wells and reservoir grid keywords via getCmgHover", () => {
    const lines = SAMPLE_STARS_DECK.split("\n");
    const injLine = lines.findIndex((l) => l.includes("*WELL 'STEAM_INJ'"));
    const gridLine = lines.findIndex((l) => l.includes("*GRID *CART"));

    const wellHover = getCmgHover(SAMPLE_STARS_DECK, { line: injLine, character: 2 });
    assert.ok(wellHover);
    assert.equal(wellHover.contents.kind, "markdown");
    assert.ok(wellHover.contents.value.includes("STEAM_INJ"));
    assert.ok(wellHover.contents.value.includes("INJECTOR"));
    assert.ok(wellHover.contents.value.includes("Steam Quality"));

    const gridHover = getCmgHover(SAMPLE_STARS_DECK, { line: gridLine, character: 2 });
    assert.ok(gridHover);
    assert.ok(gridHover.contents.value.includes("6 x 6 x 3"));
    assert.ok(gridHover.contents.value.includes("Dual-Porosity"));

    const emptyHover = getCmgHover(SAMPLE_STARS_DECK, { line: 0, character: 0 });
    assert.equal(emptyHover, null);
  });

  it("executes lint_cmg, cmg_to_dae, cmg_reservoir_solve, and cmg_to_modelica via executeCmgAction", async () => {
    const lintRes = await executeCmgAction("lint_cmg", SAMPLE_STARS_DECK);
    assert.equal(lintRes.length, 0);

    const daeRes = await executeCmgAction("cmg_to_dae", SAMPLE_STARS_DECK, { modelName: "SagdDae" });
    assert.equal(daeRes.mode, "STARS");
    assert.ok(daeRes.variableCount > 0);
    assert.equal(daeRes.variableCount, daeRes.equationCount);

    const simRes = await executeCmgAction("cmg_reservoir_solve", SAMPLE_STARS_DECK, {
      options: { totalDays: 90, stepDays: 30 },
    });
    assert.equal(simRes.mode, "STARS");
    assert.equal(simRes.dualPorosity, true);
    assert.ok(simRes.stoiip > 0);
    assert.ok(simRes.cumulativeOilProduced > 0);

    const moRes = await executeCmgAction("cmg_to_modelica", SAMPLE_STARS_DECK, { modelName: "SagdMo" });
    assert.ok(moRes.includes("model SagdMo"));
    assert.ok(moRes.includes("der(T_res)"));

    await assert.rejects(() => executeCmgAction("unknown_action", SAMPLE_STARS_DECK), /Unknown CMG action/);
  });
});

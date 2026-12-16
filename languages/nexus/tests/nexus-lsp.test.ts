// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  executeNexusAction,
  getNexusDocumentSymbols,
  getNexusHover,
  LspSymbolKind,
  validateNexus,
} from "../src/index.js";

const VALID_NEXUS_DECK = `! Nexus Coupled Gathering Deck
TITLE Deepwater Nexus LSP Fixture
ENGLISH

GRID 8 8 3
DX CON 150.0
DY CON 150.0
DZ CON 25.0
PORO CON 0.22
KX CON 180.0
KY CON 180.0
KZ CON 30.0
PRESSURE CON 4200.0
SW CON 0.20

WELLSPEC PROD1
  IW JW L RADW SKIN WI
  2  3  1 0.25 0.0  15.0
ENDWELLSPEC

WELLSPEC PROD2
  IW JW L RADW SKIN WI
  6  6  2 0.25 0.1  12.0
ENDWELLSPEC

NODES
  NAME  TYPE      DEPTH PFIXED
  WH1   WELLHEAD  0.0   NA
  WH2   WELLHEAD  0.0   NA
  MAN1  MANIFOLD  0.0   NA
  SEP1  SEPARATOR 0.0   250.0
ENDNODES

CONNS
  NAME  NODEIN NODEOUT DIAM LENGTH ROUGH   CHOKE
  FL1   WH1    MAN1    6.0  1500.0 0.00015 2.0
  FL2   WH2    MAN1    6.0  1800.0 0.00015 2.0
  TRUNK MAN1   SEP1    10.0 4000.0 0.00015 NA
ENDCONNS

WELLHEAD
  WELL  NODE
  PROD1 WH1
  PROD2 WH2
ENDWELLHEAD

TIME 30 60 90 180 365
END
`;

describe("@modelscript/nexus — LSP Diagnostics, Symbols, Hover & Actions", () => {
  it("validateNexus emits zero diagnostics on valid coupled deck and reports M9501-M9510 on invalid decks", () => {
    const clean = validateNexus(VALID_NEXUS_DECK);
    assert.equal(clean.length, 0);

    const flawed = `TITLE Invalid Deck
NX 0
NY 4
NZ 1
PORO 1.5
KX -5.0
WELLSPEC P_BAD
  10 10 1 0.25 0.0
ENDWELLSPEC
NODES
  WH_ORPH WELLHEAD 0.0 NA
ENDNODES
CONNS
  C_BAD WH_ORPH GHOST -2.0 500.0
ENDCONNS
TIME 90 30
`;
    const diags = validateNexus(flawed);
    const codes = new Set(diags.map((d) => String(d.code)));
    assert.ok(codes.has("M9501"));
    assert.ok(codes.has("M9502"));
    assert.ok(codes.has("M9503"));
    assert.ok(codes.has("M9504"));
    assert.ok(codes.has("M9505"));
    assert.ok(codes.has("M9507"));
    assert.ok(codes.has("M9508"));
    assert.ok(codes.has("M9509"));
    for (const d of diags) {
      assert.equal(d.source, "nexus-linter");
      assert.equal(d.severity, 1);
      assert.ok(d.range.start.line >= 0);
      assert.ok(d.range.end.character >= d.range.start.character);
    }
  });

  it("getNexusDocumentSymbols returns hierarchical Package -> Struct/Field/Interface outline", () => {
    const symbols = getNexusDocumentSymbols(VALID_NEXUS_DECK);
    assert.equal(symbols.length, 1);

    const root = symbols[0]!;
    assert.equal(root.name, "Deepwater Nexus LSP Fixture");
    assert.equal(root.kind, LspSymbolKind.Package);
    assert.ok(root.children && root.children.length >= 7);

    const gridSym = root.children!.find((c) => c.name === "NexusGrid" || c.name === "GRID");
    assert.ok(gridSym);
    assert.equal(gridSym!.kind, LspSymbolKind.Struct);

    const prod1Sym = root.children!.find((c) => c.name === "PROD1");
    assert.ok(prod1Sym);
    assert.equal(prod1Sym!.kind, LspSymbolKind.Field);
    assert.ok(prod1Sym!.detail?.includes("WH1"));

    const sepSym = root.children!.find((c) => c.name === "SEP1");
    assert.ok(sepSym);
    assert.equal(sepSym!.kind, LspSymbolKind.Interface);
    assert.ok(sepSym!.detail?.includes("SEPARATOR"));
  });

  it("getNexusHover provides contextual markdown for wells, surface nodes, and grid keywords", () => {
    const lines = VALID_NEXUS_DECK.split(/\r?\n/);

    const wellLine = lines.findIndex((l) => l.includes("WELLSPEC PROD1"));
    const wellHover = getNexusHover(VALID_NEXUS_DECK, { line: wellLine, character: 10 });
    assert.ok(wellHover);
    assert.equal(wellHover!.contents.kind, "markdown");
    assert.ok(wellHover!.contents.value.includes("Nexus Well: **PROD1**"));
    assert.ok(wellHover!.contents.value.includes("`WH1`"));

    const sepLine = lines.findIndex((l) => l.includes("SEP1  SEPARATOR"));
    const sepHover = getNexusHover(VALID_NEXUS_DECK, { line: sepLine, character: 4 });
    assert.ok(sepHover);
    assert.ok(sepHover!.contents.value.includes("Nexus Network Node: **SEP1**"));
    assert.ok(sepHover!.contents.value.includes("Fixed Pressure:** 250"));

    const gridLine = lines.findIndex((l) => l.startsWith("GRID "));
    const gridHover = getNexusHover(VALID_NEXUS_DECK, { line: gridLine, character: 2 });
    assert.ok(gridHover);
    assert.ok(gridHover!.contents.value.includes("Nexus Reservoir Grid"));
    assert.ok(gridHover!.contents.value.includes("8 x 8 x 3"));

    const emptyLine = lines.findIndex((l) => l.trim() === "");
    const emptyHover = getNexusHover(VALID_NEXUS_DECK, { line: emptyLine, character: 0 });
    assert.equal(emptyHover, null);
  });

  it("executeNexusAction runs lint_nexus, nexus_coupled_solve, nexus_to_dae, nexus_to_modelica, and rejects unknown actions", async () => {
    const lintRes = await executeNexusAction("lint_nexus", VALID_NEXUS_DECK);
    assert.deepEqual(lintRes, []);

    const simRes = await executeNexusAction("nexus_coupled_solve", VALID_NEXUS_DECK, {
      options: { totalDays: 120, stepDays: 30 },
    });
    assert.equal(simRes.stepsCount, 4);
    assert.ok(simRes.stoiip > 0);
    assert.ok(simRes.cumulativeOilProduced > 0);
    assert.ok(simRes.maxNodalResidual < 1e-3);

    const daeRes = await executeNexusAction("nexus_to_dae", VALID_NEXUS_DECK, { modelName: "LspDaeTest" });
    assert.equal(daeRes.modelName, "LspDaeTest");
    assert.equal(daeRes.variableCount, daeRes.equationCount);
    assert.ok(daeRes.variableCount >= 15);

    const moRes = await executeNexusAction("nexus_to_modelica", VALID_NEXUS_DECK, { modelName: "LspModelicaTest" });
    assert.ok(moRes.includes("model LspModelicaTest"));
    assert.ok(moRes.includes("end LspModelicaTest;"));

    await assert.rejects(() => executeNexusAction("unknown_nexus_action", VALID_NEXUS_DECK), /Unknown Nexus action/);
  });
});

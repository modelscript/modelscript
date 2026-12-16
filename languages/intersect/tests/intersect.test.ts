// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace, assertSemanticEnvelopeCompliance } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import {
  canIndexIntersect,
  createIntersectTggTransformer,
  executeIntersectAction,
  getIntersectDeck,
  getIntersectDocumentSymbols,
  getIntersectHover,
  indexIntersectDocument,
  intersectActionHandlers,
  intersectLanguage,
  intersectPolyglotConfig,
  intersectTggPlan,
  intersectToModelica,
  lintIntersect,
  lowerIntersectToDae,
  parseIntersect,
  validateIntersect,
} from "../src/index.js";

const VALID_INTERSECT_DECK = `RUNSPEC
TITLE
  Offshore INTERSECT Field Management Study
/

DIMENS
  10 10 3 /

FIELD
OIL
WATER

GRID
DX
  300*100.0 /
DY
  300*100.0 /
DZ
  300*20.0 /
TOPS
  100*7500.0 /
PORO
  300*0.25 /
PERMX
  300*200.0 /
PERMY
  300*200.0 /
PERMZ
  300*50.0 /

PROPS
DENSITY
  50.0 62.4 0.05 /
PVDO
  1000.0 1.10 1.50
  2000.0 1.15 1.30
  3000.0 1.20 1.15 /
SWOF
  0.20 0.00 0.90 5.0
  0.50 0.20 0.35 1.5
  0.80 0.75 0.00 0.0 /

SOLUTION
PRESSURE
  300*3800.0 /

SCHEDULE
WELSPECS
  'PROD1' 'G1' 2 2 7600.0 'OIL' /
  'INJ1'  'G1' 8 8 7600.0 'WATER' /
/

COMPDAT
  'PROD1' 2 2 1 3 'OPEN' 1* 12.0 0.5 /
  'INJ1'  8 8 1 3 'OPEN' 1* 15.0 0.5 /
/

WCONPROD
  'PROD1' 'OPEN' 'ORAT' 2000.0 1* 1* 1* 1800.0 /
/

MODEL_DEFINITION "OffshoreField" {
  RESERVOIR_MODEL "BrentSand" {
    NX = 10
    NY = 10
    NZ = 3
    PORO = 0.25
  }
  FIELD_MANAGEMENT "MainFM" {
    WELL_CONSTRAINT "PROD1" {
      WELL = "PROD1"
      BHP = 1800.0
    }
    START_PYTHON
      w = fm.get_well("PROD1")
      g = fm.get_group("G1")
      w.set_constraint("ORAT", 2200.0)
      fm.set_constraint("INJ1", "BHP", 4200.0)
    END_PYTHON
  }
}

TSTEP
  30.0 60.0 /

END
`;

test("INTERSECT Parser: parses ECLIPSE sections, IXF blocks, and IxPy scripts", () => {
  const deck = parseIntersect(VALID_INTERSECT_DECK, "offshore.ixf");

  assert.equal(deck.format, "ixf");
  assert.equal(deck.isStandaloneIxpy, false);
  assert.equal(deck.eclipse.dimensions.nx, 10);
  assert.ok(deck.eclipse.wells.has("PROD1"));
  assert.ok(deck.eclipse.wells.has("INJ1"));
  assert.ok(deck.groups.has("G1"));

  assert.equal(deck.ixfBlocks.length, 1);
  assert.equal(deck.ixfBlocks[0]?.kind, "MODEL_DEFINITION");
  assert.equal(deck.ixfBlocks[0]?.name, "OffshoreField");
  assert.equal(deck.ixfBlocks[0]?.children.length, 2);

  assert.equal(deck.ixpyScripts.length, 1);
  const script = deck.ixpyScripts[0];
  assert.ok(script);
  assert.ok(script.wellRefs.includes("PROD1"));
  assert.ok(script.wellRefs.includes("INJ1"));
  assert.ok(script.groupRefs.includes("G1"));
  assert.ok(script.constraints.some((c) => c.target === "PROD1" && c.constraintType === "ORAT" && c.value === 2200));
  assert.ok(script.constraints.some((c) => c.target === "PROD1" && c.constraintType === "BHP" && c.value === 1800));
  assert.ok(script.constraints.some((c) => c.target === "INJ1" && c.constraintType === "BHP" && c.value === 4200));
});

test("INTERSECT Linter: clean deck yields 0 diagnostics", () => {
  const deck = parseIntersect(VALID_INTERSECT_DECK, "offshore.ixf");
  const diags = lintIntersect(deck);
  assert.equal(diags.length, 0, JSON.stringify(diags));
});

test("INTERSECT Linter: detects undefined well (M9201) and undefined group (M9202) in IxPy", () => {
  const badDeck = VALID_INTERSECT_DECK.replace(`w = fm.get_well("PROD1")`, `w = fm.get_well("MISSING_WELL")`).replace(
    `g = fm.get_group("G1")`,
    `g = fm.get_group("MISSING_GRP")`,
  );

  const diags = lintIntersect(parseIntersect(badDeck, "bad_refs.ixf"));
  assert.ok(diags.some((d) => d.code === 9201 && d.rule === "ixpy-undefined-well"));
  assert.ok(diags.some((d) => d.code === 9202 && d.rule === "ixpy-undefined-group"));
});

test("INTERSECT Linter: detects negative constraint (M9203) in IxPy and WELL_CONSTRAINT", () => {
  const negIxpy = VALID_INTERSECT_DECK.replace(`w.set_constraint("ORAT", 2200.0)`, `w.set_constraint("ORAT", -500.0)`);
  const diagsIxpy = lintIntersect(parseIntersect(negIxpy, "neg_ixpy.ixf"));
  assert.ok(diagsIxpy.some((d) => d.code === 9203 && d.rule === "ixpy-invalid-constraint"));

  const negIxf = VALID_INTERSECT_DECK.replace(`BHP = 1800.0`, `BHP = -150.0`);
  const diagsIxf = lintIntersect(parseIntersect(negIxf, "neg_ixf.ixf"));
  assert.ok(diagsIxf.some((d) => d.code === 9203 && d.rule === "ixpy-invalid-constraint"));
});

test("INTERSECT Linter: detects empty IXF block (M9204), unclosed Python block (M9205), and conflicting FM_ACTION (M9206)", () => {
  const flawed = `RUNSPEC
OIL
WATER
DIMENS
  5 5 1 /
SCHEDULE
WELSPECS
  'PROD1' 'G1' 1 1 5000.0 'OIL' /
/
MODEL_DEFINITION "EmptyModel" {
}
FIELD_MANAGEMENT "ConflictFM" {
  FM_ACTION "ActOpen" {
    TARGET = "PROD1"
    ACTION = "OPEN"
  }
  FM_ACTION "ActShut" {
    TARGET = "PROD1"
    ACTION = "SHUT"
  }
  START_PYTHON
    w = get_well("PROD1")
}
END
`;
  const diags = lintIntersect(parseIntersect(flawed, "flawed.ixf"));
  assert.ok(diags.some((d) => d.code === 9204 && d.rule === "ixf-empty-block"));
  assert.ok(diags.some((d) => d.code === 9205 && d.rule === "ixpy-syntax-mismatch"));
  assert.ok(diags.some((d) => d.code === 9206 && d.rule === "conflicting-fm-action"));
});

test("INTERSECT Linter: standalone .ixpy snippet skips ECLIPSE checks and validates constraints", () => {
  const cleanPy = `
w = fm.get_well("PROD1")
w.set_constraint("BHP", 1500.0)
`;
  const cleanDeck = parseIntersect(cleanPy, "policy.ixpy");
  assert.equal(cleanDeck.isStandaloneIxpy, true);
  assert.equal(lintIntersect(cleanDeck).length, 0);

  const badPy = `
w = fm.get_well("PROD1")
w.set_constraint("BHP", -200.0)
`;
  const badDiags = lintIntersect(parseIntersect(badPy, "policy.ixpy"));
  assert.ok(badDiags.some((d) => d.code === 9203));
  assert.ok(!badDiags.some((d) => d.code === 8701));
});

test("INTERSECT DAE & Modelica: lowers IxPy constraints into DAEBuilder and projects to Modelica", () => {
  const deck = parseIntersect(VALID_INTERSECT_DECK, "offshore.ixf");
  const dae = lowerIntersectToDae(deck);
  const varNames = new Set(dae.variables().map((v) => v.name));

  assert.ok(varNames.has("P_avg"));
  assert.ok(varNames.has("q_oil_PROD1"));
  assert.ok(varNames.has("FM_limit_PROD1_ORAT"));
  assert.ok(varNames.has("FM_PROD1_ORAT"));
  assert.ok(varNames.has("FM_limit_INJ1_BHP"));
  assert.ok(dae.equations().length > 0);

  const mo = intersectToModelica(deck, "OffshoreIntersect");
  assert.ok(mo.includes("model OffshoreIntersect"));
  assert.ok(mo.includes("FM_limit_PROD1_ORAT = 2200.0000"));
  assert.ok(mo.includes("FM_PROD1_ORAT = FM_limit_PROD1_ORAT;"));
  assert.ok(mo.includes("IxPy Script"));
});

test("INTERSECT LSP: validateIntersect, symbols, hover, and actions", async () => {
  const diags = validateIntersect(VALID_INTERSECT_DECK, "offshore.ixf");
  assert.equal(diags.length, 0, JSON.stringify(diags));

  const badDiags = validateIntersect(
    VALID_INTERSECT_DECK.replace(`w.set_constraint("ORAT", 2200.0)`, `w.set_constraint("ORAT", -1.0)`),
    "offshore.ixf",
  );
  assert.ok(badDiags.some((d) => d.code === "M9203"));

  const symbols = getIntersectDocumentSymbols(VALID_INTERSECT_DECK, "offshore.ixf");
  assert.equal(symbols.length, 1);
  const children = symbols[0]?.children ?? [];
  assert.ok(children.some((c) => c.name === "PROD1"));
  assert.ok(children.some((c) => c.name.startsWith("MODEL_DEFINITION")));
  assert.ok(children.some((c) => c.name.startsWith("IxPyBlock")));

  const lines = VALID_INTERSECT_DECK.split("\n");
  const prodLine = lines.findIndex((l) => l.includes("'PROD1'"));
  const hover = getIntersectHover(VALID_INTERSECT_DECK, { line: prodLine, character: 4 }, "offshore.ixf");
  assert.ok(hover);
  assert.ok(hover.contents.value.includes("INTERSECT Well: **PROD1**"));
  assert.ok(hover.contents.value.includes("ORAT = 2200"));

  const daeSummary = await executeIntersectAction("intersect_to_dae", VALID_INTERSECT_DECK);
  assert.ok(daeSummary.variableCount > 0);
  assert.ok(daeSummary.equationCount > 0);

  const handlerResult = (await intersectActionHandlers["lint_intersect"]?.({
    documentText: VALID_INTERSECT_DECK,
  })) as unknown[];
  assert.equal(handlerResult.length, 0);
});

test("INTERSECT Indexing & Language Definition: workspace indexing, sourceUrl, and TGG plan", () => {
  assert.equal(canIndexIntersect("field.ixf"), true);
  assert.equal(canIndexIntersect("logic.ixpy"), true);
  assert.equal(canIndexIntersect("plain.data", "RUNSPEC\nOIL\nEND"), false);
  assert.equal(canIndexIntersect("hybrid.data", VALID_INTERSECT_DECK), true);

  const ws = new UnifiedWorkspace(intersectLanguage);
  const uri = "file:///offshore.ixf";
  ws.setDocument(uri, VALID_INTERSECT_DECK);
  const parsed = getIntersectDeck(ws, uri);
  assert.ok(parsed);
  assert.equal(parsed.ixpyScripts.length, 1);
  assert.equal(typeof indexIntersectDocument, "function");

  assert.equal(intersectLanguage.name, "intersect");
  const sourcePathSym = Symbol.for("modelscript.sourcePath");
  const sourcePath = (intersectLanguage as unknown as Record<symbol, string>)[sourcePathSym];
  assert.ok(sourcePath?.endsWith("languages/intersect/src/language.ts"));

  assert.ok(intersectTggPlan.rules.length >= 3);
  const transformer = createIntersectTggTransformer();
  assert.ok(transformer);

  assertSemanticEnvelopeCompliance({
    language: "intersect",
    level: "L2",
    config: intersectPolyglotConfig,
    samples: [
      {
        ruleName: "IntersectWellConstraintToEclipseControl",
        sourceLang: "intersect",
        targetLang: "eclipse",
        perturbTargetProp: "bhpLimit",
        makeSource: (i, rand) => ({
          kind: "WellConstraint",
          name: `PROD_${i}`,
          properties: {
            target: `PROD_${i}`,
            bhp: 50.0 + rand() * 300.0,
          },
        }),
      },
      {
        ruleName: "IntersectReservoirToEclipseGrid",
        sourceLang: "intersect",
        targetLang: "eclipse",
        perturbTargetProp: "porosity",
        makeSource: (i, rand) => ({
          kind: "ReservoirModel",
          name: `Res_${i}`,
          properties: {
            name: `Res_${i}`,
            porosity: 0.05 + rand() * 0.3,
          },
        }),
      },
    ],
  });
});

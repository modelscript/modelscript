// SPDX-License-Identifier: AGPL-3.0-or-later

import { assertSemanticEnvelopeCompliance, UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  createTNavigatorTggTransformer,
  executeTNavigatorAction,
  getTNavigatorDeck,
  getTNavigatorDocumentSymbols,
  getTNavigatorHover,
  lintTNavigator,
  lowerTNavigatorToDae,
  parseTNavigator,
  runTNavigatorUncertaintyEnsemble,
  tnavigatorLanguage,
  tnavigatorPolyglotConfig,
  tnavigatorTggPlan,
  tnavigatorToModelica,
  validateTNavigator,
} from "../src/index.js";

const VALID_TNAV_DECK = `RUNSPEC
TITLE
  tNavigator Brent UQ & History Matching Study
/

DIMENS
  6 6 2 /

FIELD
OIL
WATER

START
  1 'JAN' 2026 /

GRID
DX
  72*150.0 /
DY
  72*150.0 /
DZ
  72*25.0 /
TOPS
  36*8000.0 /
PORO
  72*0.22 /
PERMX
  72*150.0 /
PERMY
  72*150.0 /
PERMZ
  72*30.0 /

ARITHMETIC
  PERMX = PERMX * 1.15 /
  PERMY = PERMY * 1.15 /
/

USER_FUNCTION
  calcSkinFactor(k, rw) = k * 0.05 + rw /
/

PROPS
DENSITY
  52.0 64.0 0.065 /

PVTW
  4000.0 1.025 3.0e-6 0.35 0.0 /

PVDO
  1000.0 1.15 1.45
  2500.0 1.22 1.15
  4000.0 1.30 0.95 /

SWOF
  0.20 0.00 0.85 5.0
  0.50 0.22 0.30 1.0
  0.85 0.80 0.00 0.0 /

SOLUTION
PRESSURE
  72*4000.0 /
SWAT
  72*0.22 /

SCHEDULE
WELSPECS
  'PROD1' 'G1' 2 2 8100.0 'OIL' /
  'INJ1'  'G1' 5 5 8100.0 'WATER' /
/

COMPDAT
  'PROD1' 2 2 1 2 'OPEN' 1* 15.0 0.5 /
  'INJ1'  5 5 1 2 'OPEN' 1* 20.0 0.5 /
/

WCONPROD
  'PROD1' 'OPEN' 'ORAT' 2200.0 1* 1* 1* 2000.0 /
/

WCONINJE
  'INJ1' 'WATER' 'OPEN' 'RATE' 2500.0 4500.0 /
/

TSTEP
  30.0 60.0 90.0 /

UNCERTAINTY
  'poro_mult' 'poro' 'UNIFORM' 0.85 1.15 /
  'permx_mult' 'permX' 'NORMAL' 0.60 1.40 1.0 0.15 /
  'permz_mult' 'permZ' 'TRIANGULAR' 0.50 1.50 1.0 /
/

HM_PARAMETER
  'permy_hm' 'permY' 'LOGNORMAL' 0.50 1.80 1.0 0.25 /
/

HM_OBJECTIVE
  'hm_prod1_wopr' 'PROD1' 'WOPR' 1800.0 1.0 /
  'hm_field_fpr'  'FPR'   3600.0 0.5 /
/

PYTHON_SCRIPT
def post_process(sim):
    return sim.get("FOPT", 0.0)
END_PYTHON_SCRIPT

END
`;

describe("@modelscript/tnavigator Parser, Linter, Solver, DAE, LSP, and TGG", () => {
  test("parses ECLIPSE deck plus ARITHMETIC, USER_FUNCTION, UNCERTAINTY, HM_OBJECTIVE, and PYTHON_SCRIPT blocks", () => {
    const deck = parseTNavigator(VALID_TNAV_DECK, "brent_uq.tnav");

    assert.equal(deck.eclipse.title, "tNavigator Brent UQ & History Matching Study");
    assert.equal(deck.eclipse.dimensions.nx, 6);
    assert.equal(deck.eclipse.dimensions.ny, 6);
    assert.equal(deck.eclipse.dimensions.nz, 2);
    assert.equal(deck.eclipse.wells.size, 2);
    assert.ok(deck.eclipse.wells.has("PROD1"));
    assert.ok(deck.eclipse.wells.has("INJ1"));

    assert.equal(deck.arithmeticBlocks.length, 2);
    assert.equal(deck.arithmeticBlocks[0]?.targetArray, "PERMX");
    assert.equal(deck.arithmeticBlocks[0]?.expression, "PERMX * 1.15");

    assert.equal(deck.userFunctions.length, 1);
    assert.equal(deck.userFunctions[0]?.name, "calcSkinFactor");
    assert.deepEqual(deck.userFunctions[0]?.args, ["k", "rw"]);

    assert.equal(deck.uncertaintyParams.length, 4);
    assert.equal(deck.uncertaintyParams[0]?.name, "poro_mult");
    assert.equal(deck.uncertaintyParams[0]?.distribution, "UNIFORM");
    assert.equal(deck.uncertaintyParams[1]?.distribution, "NORMAL");
    assert.equal(deck.uncertaintyParams[1]?.stdDev, 0.15);
    assert.equal(deck.uncertaintyParams[2]?.distribution, "TRIANGULAR");
    assert.equal(deck.uncertaintyParams[2]?.mode, 1.0);
    assert.equal(deck.uncertaintyParams[3]?.name, "permy_hm");
    assert.equal(deck.uncertaintyParams[3]?.distribution, "LOGNORMAL");

    assert.equal(deck.hmObjectives.length, 2);
    assert.equal(deck.hmObjectives[0]?.name, "hm_prod1_wopr");
    assert.equal(deck.hmObjectives[0]?.wellName, "PROD1");
    assert.equal(deck.hmObjectives[0]?.metric, "WOPR");
    assert.equal(deck.hmObjectives[0]?.observedValue, 1800.0);
    assert.equal(deck.hmObjectives[1]?.metric, "FPR");
    assert.equal(deck.hmObjectives[1]?.wellName, undefined);

    assert.equal(deck.workflowScripts.length, 1);
    assert.ok(deck.workflowScripts[0]?.includes("def post_process(sim):"));
  });

  test("lints clean deck with zero errors and detects M9301-M9306 violations", () => {
    const cleanDeck = parseTNavigator(VALID_TNAV_DECK);
    const cleanDiags = lintTNavigator(cleanDeck);
    assert.equal(cleanDiags.filter((d) => d.severity === "error").length, 0);

    const flawedSource = `RUNSPEC
DIMENS
  4 4 2 /
OIL
WATER
GRID
PORO
  32*0.20 /
PERMX
  32*100.0 /
PERMY
  32*100.0 /
PERMZ
  32*20.0 /
ARITHMETIC
/
SCHEDULE
WELSPECS
  'PROD1' 'G1' 2 2 7000.0 'OIL' /
/
UNCERTAINTY
  'bad_bounds' 'poro' 'UNIFORM' 1.5 0.5 /
  'bad_std'    'permX' 'NORMAL' 0.5 1.5 1.0 0.0 /
/
HM_OBJECTIVE
  'bad_wt'   'PROD1' 'WOPR' 1000.0 -2.0 /
  'bad_well' 'GHOST_WELL' 'WBHP' 2500.0 1.0 /
/
PYTHON_SCRIPT
x = 1 + 2
`;

    const flawedDeck = parseTNavigator(flawedSource);
    const diags = lintTNavigator(flawedDeck);
    const codes = new Set(diags.map((d) => d.code));

    assert.ok(codes.has(9301), "Expected M9301 invalid-uncertainty-bounds");
    assert.ok(codes.has(9302), "Expected M9302 invalid-distribution-stddev");
    assert.ok(codes.has(9303), "Expected M9303 negative-hm-weight");
    assert.ok(codes.has(9304), "Expected M9304 undefined-hm-well");
    assert.ok(codes.has(9305), "Expected M9305 empty-arithmetic-block");
    assert.ok(codes.has(9306), "Expected M9306 unclosed-python-workflow");
  });

  test("runs deterministic seeded LHS UQ ensemble and computes P10/P50/P90 & HM RMSE", () => {
    const deck = parseTNavigator(VALID_TNAV_DECK);
    const res1 = runTNavigatorUncertaintyEnsemble(deck, { samples: 8, seed: 1234, days: 120 });
    const res2 = runTNavigatorUncertaintyEnsemble(deck, { samples: 8, seed: 1234, days: 120 });

    assert.equal(res1.samples, 8);
    assert.equal(res1.realizations.length, 8);
    assert.deepEqual(
      res1.realizations.map((r) => r.cumulativeOilProduced),
      res2.realizations.map((r) => r.cumulativeOilProduced),
    );
    assert.ok(res1.p10Oil > 0);
    assert.ok(res1.p10Oil <= res1.p50Oil && res1.p50Oil <= res1.p90Oil);
    assert.ok(res1.p10Recovery <= res1.p50Recovery && res1.p50Recovery <= res1.p90Recovery);
    assert.ok(res1.meanHmRmse >= 0 && Number.isFinite(res1.meanHmRmse));
    assert.ok(res1.bestHmRmse <= res1.meanHmRmse);
  });

  test("lowers tNavigator UQ parameters and HM residuals into DAEBuilder and projects to Modelica", () => {
    const deck = parseTNavigator(VALID_TNAV_DECK);
    const dae = lowerTNavigatorToDae(deck);

    assert.notEqual(dae.lookupVariable("P_avg"), -1);
    assert.notEqual(dae.lookupVariable("UQ_poro_mult"), -1);
    assert.notEqual(dae.lookupVariable("UQ_permx_mult"), -1);
    assert.notEqual(dae.lookupVariable("HM_hm_prod1_wopr"), -1);
    assert.notEqual(dae.lookupVariable("HM_hm_field_fpr"), -1);
    assert.ok(dae.equations().length >= 12);

    const mo = tnavigatorToModelica(deck, "BrentTNavModel");
    assert.ok(mo.includes("model BrentTNavModel"));
    assert.ok(mo.includes("parameter Real UQ_poro_mult"));
    assert.ok(mo.includes("HM_hm_prod1_wopr = 1 * (q_oil_PROD1 - 1800);"));
    assert.ok(mo.includes("end BrentTNavModel;"));
  });

  test("provides LSP diagnostics, document symbols, hover, actions, and UnifiedWorkspace indexing", async () => {
    const cleanDiags = validateTNavigator(VALID_TNAV_DECK);
    assert.equal(cleanDiags.length, 0);

    const badUql = VALID_TNAV_DECK.replace(
      "'poro_mult' 'poro' 'UNIFORM' 0.85 1.15 /",
      "'poro_mult' 'poro' 'UNIFORM' 1.5 0.5 /",
    );
    const badDiags = validateTNavigator(badUql);
    assert.ok(badDiags.some((d) => d.code === "M9301"));

    const symbols = getTNavigatorDocumentSymbols(VALID_TNAV_DECK);
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.ok(root.children?.some((c) => c.name === "poro_mult"));
    assert.ok(root.children?.some((c) => c.name === "hm_prod1_wopr"));
    assert.ok(root.children?.some((c) => c.name === "calcSkinFactor"));

    const uqLine = VALID_TNAV_DECK.split("\n").findIndex((l) => l.includes("poro_mult"));
    assert.ok(uqLine >= 0);
    const hover = getTNavigatorHover(VALID_TNAV_DECK, { line: uqLine, character: 4 });
    assert.ok(hover);
    assert.ok(hover.contents.value.includes("poro_mult"));

    const uqActionRes = await executeTNavigatorAction("tnavigator_uq_solve", VALID_TNAV_DECK, {
      options: { samples: 4, seed: 7, days: 60 },
    });
    assert.equal(uqActionRes.samples, 4);
    assert.ok(uqActionRes.p50Oil > 0);

    const ws = new UnifiedWorkspace(tnavigatorLanguage);
    const uri = "file:///reservoir/brent_uq.tnav";
    ws.setDocument(uri, VALID_TNAV_DECK);
    assert.equal(getTNavigatorDeck(ws, uri)?.uncertaintyParams.length, 4);
    assert.ok(ws.findSymbolsByName("poro_mult").length >= 1);
  });

  test("compiles TGG rules and passes L2 semantic envelope compliance", () => {
    assert.ok(tnavigatorTggPlan.rules.length >= 3);
    const transformer = createTNavigatorTggTransformer();
    assert.ok(transformer);

    assertSemanticEnvelopeCompliance({
      language: "tnavigator",
      level: "L2",
      config: tnavigatorPolyglotConfig,
      samples: [
        {
          ruleName: "TNavigatorWellToModelicaSink",
          sourceLang: "tnavigator",
          targetLang: "modelica",
          perturbTargetProp: "p",
          makeSource: (i, rand) => ({
            kind: "WellSpec",
            name: `PROD_${i}`,
            properties: {
              name: `PROD_${i}`,
              bhpBar: 50.0 + rand() * 300.0,
            },
          }),
        },
        {
          ruleName: "TNavigatorUncertaintyToModelicaParam",
          sourceLang: "tnavigator",
          targetLang: "modelica",
          perturbTargetProp: "start",
          makeSource: (i, rand) => ({
            kind: "UncertaintyParam",
            name: `UQ_${i}`,
            properties: {
              name: `UQ_${i}`,
              nominal: 0.5 + rand() * 1.5,
            },
          }),
        },
        {
          ruleName: "TNavigatorGridToSysmlPart",
          sourceLang: "tnavigator",
          targetLang: "sysml2",
          perturbTargetProp: "porosity",
          makeSource: (i, rand) => ({
            kind: "ReservoirGrid",
            name: `Grid_${i}`,
            properties: {
              name: `Grid_${i}`,
              porosity: 0.05 + rand() * 0.3,
            },
          }),
        },
      ],
    });
  });
});

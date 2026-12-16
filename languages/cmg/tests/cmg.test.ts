// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import {
  CMG_SECTIONS,
  canIndexCmg,
  cmgActionHandlers,
  cmgLanguage,
  cmgTggPlan,
  cmgTggRules,
  cmgToModelica,
  createCmgTggTransformer,
  executeCmgAction,
  getCmgDeck,
  getCmgDocumentSymbols,
  getCmgHover,
  lintCmg,
  lowerCmgToDae,
  parseCmg,
  serializeCmg,
  solveCmgReservoir,
  validateCmg,
} from "../src/index.js";

const VALID_IMEX_DECK = `** CMG IMEX 3D Black-Oil Simulation Deck
*RESULTS *SIMULATOR *IMEX
*TITLE1 'Brent Black-Oil IMEX Field'
*INUNIT *FIELD

*GRID *CART 10 10 3
*DI *CON 150.0
*DJ *CON 150.0
*DK *CON 25.0
*POR *ALL 300*0.22
*PERMI *CON 150.0
*PERMJ *CON 150.0
*PERMK *CON 30.0

*PRES *CON 4000.0
*SW *CON 0.22

*WELL 'PROD1'
*PRODUCER 'PROD1'
*OPERATE *MIN *BHP 2000.0
*PERF *GEO 'PROD1'
  2 3 1 3

*WELL 'INJ1'
*INJECTOR 'INJ1'
*OPERATE *MAX *STW 1200.0
*PERF *GEO 'INJ1'
  8 8 1 3

*DATE 2025 1 1
*DATE 2025 4 1
*DATE 2025 7 1
*DATE 2026 1 1
*STOP
`;

const VALID_GEM_DECK = `** CMG GEM Compositional EOS Reservoir Deck
*TITLE1 'CO2 Flood Compositional GEM'
*INUNIT *SI

*GRID *CART 6 6 2
*DI *CON 50.0
*DJ *CON 50.0
*DK *CON 15.0
*POR *CON 0.18
*PERMI *CON 80.0
*PERMJ *CON 80.0
*PERMK *CON 12.0

*MODEL *PR
*COMPNAME 'CO2' 'C1' 'C4' 'C10'
*ZGLOBAL 0.15 0.35 0.25 0.25
*MW 44.01 16.04 58.12 142.28
*PCRIT 7380.0 4600.0 3800.0 2100.0
*TCRIT 304.2 190.6 425.2 617.7
*AC 0.225 0.011 0.199 0.489

*PRES *CON 22000.0
*SW *CON 0.20

*WELL 'PROD_GEM'
*PRODUCER 'PROD_GEM'
*OPERATE *MIN *BHP 12000.0
*PERF *GEO 'PROD_GEM'
  1 1 1 2

*DATE 2025 1 1
*DATE 2025 6 1
*DATE 2026 1 1
*STOP
`;

const VALID_STARS_DUALPOR_DECK = `** CMG STARS Thermal + Dual-Porosity Fractured Heavy Oil Deck
*TITLE1 'SAGD Fractured Carbonate STARS'
*INUNIT *SI

*GRID *CART 8 8 4
*DI *CON 25.0
*DJ *CON 25.0
*DK *CON 10.0
*DUALPOR
*DIFRAC *CON 4.0 4.0 2.0
*POR *MATRIX *CON 0.18
*POR *FRACTURE *CON 0.02
*PERMI *CON 250.0
*PERMJ *CON 250.0
*PERMK *CON 50.0

*ROCKCP 2.4e6
*PRES *CON 15000.0
*TEMP *CON 65.0
*SW *CON 0.25

*COMPNAME 'WATER' 'HEAVY_OIL' 'LIGHT_OIL' 'GAS'
*REACTION 'CRACKING'
*REACTANTS 'HEAVY_OIL' 1.0
*PRODUCTS 'LIGHT_OIL' 0.6 'GAS' 0.4
*FREQFAC 1.0e5
*EACT 42000.0
*HREACT 180000.0

*WELL 'STEAM_INJ'
*INJECTOR 'STEAM_INJ'
*OPERATE *MAX *STEAM 25.0
*STEAMQUAL 0.85
*TINJW 260.0
*PERF *GEO 'STEAM_INJ'
  2 2 2 3

*WELL 'HOT_PROD'
*PRODUCER 'HOT_PROD'
*OPERATE *MIN *BHP 6000.0
*PERF *GEO 'HOT_PROD'
  6 6 3 4

*DATE 2025 1 1
*DATE 2025 7 1
*DATE 2026 1 1
*STOP
`;

test("CMG Parser: parses IMEX black-oil deck with N*val repeat expansion and comments", () => {
  const deck = parseCmg(VALID_IMEX_DECK, "brent_imex.dat");

  assert.equal(deck.mode, "IMEX");
  assert.equal(deck.units, "FIELD");
  assert.equal(deck.title, "Brent Black-Oil IMEX Field");
  assert.equal(deck.grid.ni, 10);
  assert.equal(deck.grid.nj, 10);
  assert.equal(deck.grid.nk, 3);
  assert.equal(deck.grid.poroArray?.length, 300);
  assert.ok(Math.abs(deck.grid.poro - 0.22) < 1e-6);
  assert.equal(deck.initialPressure, 4000.0);
  assert.equal(deck.wells.size, 2);

  const prod = deck.wells.get("PROD1");
  assert.ok(prod);
  assert.equal(prod.type, "PRODUCER");
  assert.equal(prod.operateMode, "BHP");
  assert.equal(prod.targetValue, 2000.0);
  assert.equal(prod.i, 2);
  assert.equal(prod.j, 3);
  assert.equal(prod.k1, 1);
  assert.equal(prod.k2, 3);

  const inj = deck.wells.get("INJ1");
  assert.ok(inj);
  assert.equal(inj.type, "INJECTOR");
  assert.equal(inj.operateMode, "STW");
  assert.equal(inj.targetValue, 1200.0);
  assert.equal(deck.dates.length, 4);
  assert.equal(deck.dates[0], "2025-01-01");

  // Round-trip serialization
  const roundTrip = parseCmg(serializeCmg(deck));
  assert.equal(roundTrip.mode, "IMEX");
  assert.equal(roundTrip.grid.ni, 10);
  assert.equal(roundTrip.wells.size, 2);
});

test("CMG Parser: infers GEM mode from *MODEL *PR and parses EOS + components", () => {
  const deck = parseCmg(VALID_GEM_DECK, "co2_gem.gem");

  assert.equal(deck.mode, "GEM");
  assert.equal(deck.units, "SI");
  assert.equal(deck.eos, "PR");
  assert.equal(deck.components.length, 4);
  assert.equal(deck.components[0]?.name, "CO2");
  assert.equal(deck.components[0]?.moleFraction, 0.15);
  assert.equal(deck.components[3]?.mw, 142.28);
  assert.equal(lintCmg(deck).length, 0);
});

test("CMG Parser: infers STARS mode and parses dual-porosity + thermal reactions", () => {
  const deck = parseCmg(VALID_STARS_DUALPOR_DECK, "sagd_stars.stars");

  assert.equal(deck.mode, "STARS");
  assert.equal(deck.grid.dualPorosity, true);
  assert.deepEqual(deck.grid.fractureSpacing, { dx: 4.0, dy: 4.0, dz: 2.0 });
  assert.equal(deck.grid.matrixPoro, 0.18);
  assert.equal(deck.grid.fracturePoro, 0.02);
  assert.equal(deck.rockHeatCapacity, 2.4e6);
  assert.equal(deck.initialTemp, 65.0);
  assert.equal(deck.reactions.length, 1);
  assert.equal(deck.reactions[0]?.name, "CRACKING");
  assert.equal(deck.reactions[0]?.reactants["HEAVY_OIL"], 1.0);
  assert.equal(deck.reactions[0]?.products["LIGHT_OIL"], 0.6);

  const steamInj = deck.wells.get("STEAM_INJ");
  assert.ok(steamInj);
  assert.equal(steamInj.operateMode, "STEAM");
  assert.equal(steamInj.steamQuality, 0.85);
  assert.equal(steamInj.injTemp, 260.0);
  assert.equal(lintCmg(deck).length, 0);
});

test("CMG Linter: validates all diagnostic categories M9401 - M9410", () => {
  assert.equal(lintCmg(parseCmg(VALID_IMEX_DECK)).length, 0);

  // M9401: invalid grid dimensions
  const d9401 = lintCmg(parseCmg(`*GRID *CART 0 10 3`));
  assert.ok(d9401.some((d) => d.code === 9401));

  // M9402: porosity out of range
  const d9402 = lintCmg(parseCmg(`*GRID *CART 5 5 1\n*POR *CON 1.05`));
  assert.ok(d9402.some((d) => d.code === 9402));

  // M9403: non-positive permeability
  const d9403 = lintCmg(parseCmg(`*GRID *CART 5 5 1\n*PERMI *CON 0.0\n*PERMJ *CON -5.0`));
  assert.ok(d9403.filter((d) => d.code === 9403).length >= 2);

  // M9404 & M9405: GEM mole fraction sum mismatch and missing EOS
  const dGem = lintCmg(parseCmg(`*RESULTS *SIMULATOR *GEM\n*GRID *CART 4 4 1\n*COMPNAME 'C1' 'C2'\n*ZGLOBAL 0.4 0.4`));
  assert.ok(dGem.some((d) => d.code === 9404));
  assert.ok(dGem.some((d) => d.code === 9405));

  // M9406: STARS non-physical temperature and steam quality out of [0, 1]
  const d9406 = lintCmg(
    parseCmg(
      `*RESULTS *SIMULATOR *STARS\n*GRID *CART 4 4 1\n*TEMP *CON -300.0\n*WELL 'INJ'\n*INJECTOR 'INJ'\n*STEAMQUAL 1.25`,
    ),
  );
  assert.ok(d9406.filter((d) => d.code === 9406).length >= 2);

  // M9407: dual-porosity missing *DIFRAC
  const d9407 = lintCmg(parseCmg(`*GRID *CART 4 4 1\n*DUALPOR\n*POR *CON 0.2`));
  assert.ok(d9407.some((d) => d.code === 9407));

  // M9408: undefined well in *PERF / *OPERATE
  const d9408 = lintCmg(parseCmg(`*GRID *CART 5 5 2\n*OPERATE *MIN *BHP 1000\n*PERF *GEO 'MISSING_W'\n  1 1 1 2`));
  assert.ok(d9408.filter((d) => d.code === 9408).length === 2);

  // M9409: well perforation exceeds grid bounds
  const d9409 = lintCmg(parseCmg(`*GRID *CART 5 5 2\n*WELL 'P1'\n*PRODUCER 'P1'\n*PERF *GEO 'P1'\n  6 2 1 3`));
  assert.ok(d9409.some((d) => d.code === 9409));

  // M9410: STARS reaction missing reactants or products
  const d9410 = lintCmg(
    parseCmg(`*RESULTS *SIMULATOR *STARS\n*GRID *CART 4 4 1\n*REACTION 'BROKEN'\n*REACTANTS 'OIL' 1.0`),
  );
  assert.ok(d9410.some((d) => d.code === 9410));
});

test("CMG Solver: simulates IMEX depletion, GEM EOS flash, and STARS thermal dual-porosity", () => {
  // 1. IMEX
  const imexRes = solveCmgReservoir(parseCmg(VALID_IMEX_DECK));
  assert.equal(imexRes.mode, "IMEX");
  assert.ok(imexRes.poreVolume > 0);
  assert.ok(imexRes.stoiip > 0);
  assert.ok(imexRes.cumulativeOilProduced > 0);
  assert.ok(imexRes.finalPressure < imexRes.initialPressure);

  // 2. GEM compositional
  const gemRes = solveCmgReservoir(parseCmg(VALID_GEM_DECK));
  assert.equal(gemRes.mode, "GEM");
  assert.equal(gemRes.eos, "PR");
  assert.ok(gemRes.finalZFactor !== undefined && gemRes.finalZFactor > 0.1 && gemRes.finalZFactor < 1.5);
  assert.ok(
    gemRes.finalVaporFraction !== undefined && gemRes.finalVaporFraction >= 0 && gemRes.finalVaporFraction <= 1,
  );
  assert.ok(gemRes.componentMoles && (gemRes.componentMoles["CO2"] ?? 0) > 0);

  // 3. STARS thermal + dual-porosity
  const starsRes = solveCmgReservoir(parseCmg(VALID_STARS_DUALPOR_DECK));
  assert.equal(starsRes.mode, "STARS");
  assert.equal(starsRes.dualPorosity, true);
  assert.ok(starsRes.finalTemperature > starsRes.initialTemperature);
  assert.ok(starsRes.finalMatrixPressure !== undefined && starsRes.finalFracturePressure !== undefined);
  assert.ok(starsRes.finalFracturePressure <= starsRes.finalMatrixPressure);
  assert.ok(starsRes.trajectory.some((s) => (s.matrixFractureTransferRate ?? 0) > 0));
});

test("CMG DAE Lowering & Modelica Projection: emits IMEX, STARS T_res, GEM moles, and dual-porosity equations", () => {
  // IMEX DAE
  const imexDae = lowerCmgToDae(parseCmg(VALID_IMEX_DECK));
  const imexVars = imexDae.variables().map((v) => v.name);
  assert.ok(imexVars.includes("P_avg"));
  assert.ok(imexVars.includes("S_w"));
  assert.ok(imexVars.includes("Np"));
  assert.ok(imexVars.includes("Wp"));
  assert.ok(imexVars.includes("Gp"));
  assert.equal(imexDae.variables().length, imexDae.equations().length);

  // GEM DAE (component mole balances)
  const gemDae = lowerCmgToDae(parseCmg(VALID_GEM_DECK));
  const gemVars = gemDae.variables().map((v) => v.name);
  assert.ok(gemVars.includes("M_CO2"));
  assert.ok(gemVars.includes("M_C1"));
  assert.equal(gemDae.variables().length, gemDae.equations().length);

  // STARS + Dual-Porosity DAE (T_res + P_matrix / P_fracture)
  const starsDae = lowerCmgToDae(parseCmg(VALID_STARS_DUALPOR_DECK));
  const starsVars = starsDae.variables().map((v) => v.name);
  assert.ok(starsVars.includes("T_res"));
  assert.ok(starsVars.includes("P_matrix"));
  assert.ok(starsVars.includes("P_fracture"));
  assert.ok(starsVars.includes("q_mf"));
  assert.equal(starsDae.variables().length, starsDae.equations().length);

  // Modelica projection
  const moStars = cmgToModelica(parseCmg(VALID_STARS_DUALPOR_DECK), "SagdModel");
  assert.ok(moStars.includes("model SagdModel"));
  assert.ok(moStars.includes("der(T_res)"));
  assert.ok(moStars.includes("der(P_matrix)"));
  assert.ok(moStars.includes("der(P_fracture)"));
  assert.ok(moStars.includes("end SagdModel;"));

  const moGem = cmgToModelica(parseCmg(VALID_GEM_DECK), "GemModel");
  assert.ok(moGem.includes("der(M_CO2)"));
});

test("CMG Sections, Indexing, LSP, and TGG integration", async () => {
  // Declarative section schemas
  assert.ok(CMG_SECTIONS["*WELL"]);
  assert.ok(CMG_SECTIONS["*PERF"]);
  assert.ok(CMG_SECTIONS["*PRODUCER"]);
  assert.ok(CMG_SECTIONS["*INJECTOR"]);
  assert.ok(CMG_SECTIONS["*COMPNAME"]);
  assert.ok(CMG_SECTIONS["*REACTION"]);

  // Indexing sniffing
  assert.equal(canIndexCmg("model.cmg"), true);
  assert.equal(canIndexCmg("reservoir.dat", VALID_IMEX_DECK), true);
  assert.equal(canIndexCmg("eclipse.dat", "RUNSPEC\nDIMENS\n10 10 3 /\n"), false);

  const ws = new UnifiedWorkspace(cmgLanguage);
  ws.setDocument("file:///sagd.stars", VALID_STARS_DUALPOR_DECK);
  const indexedDeck = getCmgDeck(ws, "file:///sagd.stars");
  assert.ok(indexedDeck);
  assert.equal(indexedDeck.mode, "STARS");
  assert.ok(ws.findSymbolsByName("CmgGrid").length === 1);
  assert.ok(ws.findSymbolsByName("STEAM_INJ").length === 1);

  // LSP
  assert.equal(validateCmg(VALID_IMEX_DECK).length, 0);
  const badDiags = validateCmg(`*GRID *CART 0 5 1`);
  assert.ok(badDiags.some((d) => d.code === "M9401"));

  const symbols = getCmgDocumentSymbols(VALID_STARS_DUALPOR_DECK);
  assert.equal(symbols.length, 1);
  assert.ok((symbols[0]?.children?.length ?? 0) >= 3);

  const prodLineIdx = VALID_IMEX_DECK.split("\n").findIndex((l) => l.includes("*WELL 'PROD1'"));
  const hover = getCmgHover(VALID_IMEX_DECK, { line: prodLineIdx, character: 2 });
  assert.ok(hover?.contents.value.includes("PROD1"));

  const daeSummary = await executeCmgAction("cmg_to_dae", VALID_STARS_DUALPOR_DECK);
  assert.equal(daeSummary.mode, "STARS");
  assert.ok(daeSummary.variableCount > 0);

  const lintActionRes = await cmgActionHandlers["lint_cmg"]?.({ documentText: VALID_GEM_DECK });
  assert.ok(Array.isArray(lintActionRes));
  assert.equal(lintActionRes.length, 0);

  // TGG & Language definition
  assert.equal(cmgLanguage.name, "cmg");
  assert.ok(cmgTggRules.length >= 2);
  assert.ok(cmgTggPlan);
  const tgg = createCmgTggTransformer();
  assert.ok(tgg);
});

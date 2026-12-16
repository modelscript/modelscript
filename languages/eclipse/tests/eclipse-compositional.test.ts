// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  canIndexEclipse,
  eclipseSectionSchemas,
  eclipseTabularConfig,
  parseEclipse,
  serializeEclipse,
} from "../src/index.js";

test("E300 Compositional: parses COMPS, EOS, CNAMES, ZI, and includeGraph", () => {
  const e300Deck = `RUNSPEC
TITLE
  E300 4-Component Gas Condensate Model
/
DIMENS
  10 10 4 /
FIELD
OIL
WATER
GAS
COMPS
  4 /
EOS
  PR3 /

GRID
INCLUDE
  'grid/geom.inc' /

PROPS
CNAMES
  'C1' 'C2' 'C3' 'C7+' /
ZI
  0.65 0.15 0.10 0.10 /
INCLUDE
  'props/eos_params.inc' /

SCHEDULE
END
`;

  const includes: Record<string, string> = {
    "grid/geom.inc": `DX
  400*100.0 /
PORO
  400*0.18 /
INCLUDE
  'grid/nested_perm.inc' /`,
    "grid/nested_perm.inc": `PERMX
  400*75.0 /`,
    "props/eos_params.inc": `DENSITY
  48.0 62.4 0.055 /`,
  };

  const deck = parseEclipse(e300Deck, "condensate.data", (incPath) => includes[incPath]);

  assert.ok(deck.compositional, "Expected deck.compositional to be populated");
  assert.equal(deck.compositional.numComponents, 4);
  assert.equal(deck.compositional.eos, "PR3");
  assert.deepEqual(deck.compositional.components, ["C1", "C2", "C3", "C7+"]);
  assert.deepEqual(deck.compositional.initialComposition, [0.65, 0.15, 0.1, 0.1]);

  assert.deepEqual(deck.includeGraph, ["grid/geom.inc", "grid/nested_perm.inc", "props/eos_params.inc"]);
  assert.equal(deck.grid.poro, 0.18);
  assert.equal(deck.grid.permX, 75.0);

  const roundtrip = parseEclipse(serializeEclipse(deck));
  assert.equal(roundtrip.compositional?.numComponents, 4);
  assert.equal(roundtrip.compositional?.eos, "PR3");
  assert.deepEqual(roundtrip.compositional?.components, ["C1", "C2", "C3", "C7+"]);
  assert.deepEqual(roundtrip.compositional?.initialComposition, [0.65, 0.15, 0.1, 0.1]);
});

test("Fractured Dual-Porosity: parses DUALPORO, DUALPERM, and SIGMA", () => {
  const dualPoroDeck = `RUNSPEC
DIMENS
  8 8 4 /
METRIC
OIL
WATER
DUALPORO
DUALPERM

GRID
DX
  256*50.0 /
PORO
  256*0.08 /
PERMX
  256*500.0 /
SIGMA
  0.025 /

SCHEDULE
END
`;

  const deck = parseEclipse(dualPoroDeck);

  assert.equal(deck.grid.dualPorosity, true);
  assert.equal(deck.grid.dualPermeability, true);
  assert.equal(deck.grid.sigma, 0.025);
  assert.equal(deck.compositional, undefined);
  assert.deepEqual(deck.includeGraph, []);

  const roundtrip = parseEclipse(serializeEclipse(deck));
  assert.equal(roundtrip.grid.dualPorosity, true);
  assert.equal(roundtrip.grid.dualPermeability, true);
  assert.equal(roundtrip.grid.sigma, 0.025);
});

test("Declarative Section Schemas: defines core ECLIPSE keyword tables and tabular config", () => {
  const expectedKeys = ["WELSPECS", "COMPDAT", "WCONPROD", "WCONINJE", "PVDO", "SWOF", "PORO", "PERMX"];
  for (const key of expectedKeys) {
    assert.ok(key in eclipseSectionSchemas, `Expected ${key} in eclipseSectionSchemas`);
  }

  assert.equal(eclipseSectionSchemas.WELSPECS.kind, "positional");
  assert.equal(eclipseSectionSchemas.COMPDAT.kind, "positional");
  assert.equal(eclipseSectionSchemas.WCONPROD.kind, "positional");
  assert.equal(eclipseSectionSchemas.WCONINJE.kind, "positional");
  assert.equal(eclipseSectionSchemas.PVDO.kind, "positional");
  assert.equal(eclipseSectionSchemas.SWOF.kind, "positional");
  assert.equal(eclipseSectionSchemas.PORO.kind, "opaque");
  assert.equal(eclipseSectionSchemas.PERMX.kind, "opaque");

  assert.ok(eclipseTabularConfig.sheets["welspecs"]);
  assert.ok(eclipseTabularConfig.sheets["compdat"]);
  assert.ok(eclipseTabularConfig.sheets["wconprod"]);
  assert.ok(eclipseTabularConfig.sheets["wconinje"]);
  assert.ok(eclipseTabularConfig.sheets["pvdo"]);
  assert.ok(eclipseTabularConfig.sheets["swof"]);
  assert.equal(eclipseTabularConfig.sheets["poro"], undefined);
  assert.equal(eclipseTabularConfig.sheets["permx"], undefined);
});

test("canIndexEclipse: claims ECLIPSE decks and rejects CMG, Nexus, and tNavigator decks", () => {
  // Valid ECLIPSE files
  assert.equal(canIndexEclipse("field.data"), true);
  assert.equal(canIndexEclipse("grid.inc"), true);
  assert.equal(
    canIndexEclipse(
      "field.data",
      `RUNSPEC
DIMENS
  10 10 3 /
OIL
WATER
END`,
    ),
    true,
  );
  assert.equal(
    canIndexEclipse(
      "blackoil.dat",
      `RUNSPEC
DIMENS
  10 10 3 /
WELSPECS
  'P1' 'G1' 1 1 5000.0 'OIL' /
/`,
    ),
    true,
  );

  // CMG IMEX/GEM/STARS decks
  assert.equal(
    canIndexEclipse(
      "cmg_imex.dat",
      `** CMG IMEX Deck
*RESULTS SIMULATOR *IMEX
*INUNIT *FIELD
*GRID *CART 10 10 3`,
    ),
    false,
  );
  assert.equal(canIndexEclipse("cmg_star.data", "*TITLE1 'Steamflood'\n*INUNIT *FIELD"), false);

  // Nexus decks
  assert.equal(
    canIndexEclipse(
      "nexus.dat",
      `! Nexus reservoir model
RUNCONTROL
NODES
CONNS
WELLSPEC`,
    ),
    false,
  );
  assert.equal(canIndexEclipse("nexus.data", "WELLHEAD\nRUNCONTROL"), false);

  // tNavigator-specific decks
  assert.equal(
    canIndexEclipse(
      "tnav_hm.data",
      `RUNSPEC
DIMENS
  10 10 3 /
ARITHMETIC
HM_OBJECTIVE
HM_PARAMETER`,
    ),
    false,
  );
  assert.equal(canIndexEclipse("tnav_uf.dat", "RUNSPEC\nUSER_FUNCTION\nDIMENS 10 10 3 /"), false);
});

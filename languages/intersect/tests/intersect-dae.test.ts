// SPDX-License-Identifier: AGPL-3.0-or-later

import { eliminateArenaAliases, foldArenaConstants, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerIntersectToDae, parseIntersect } from "../src/index.js";

const DAE_TEST_DECK = `RUNSPEC
TITLE
  INTERSECT DAE Lowering Test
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
  32*200.0 /
PERMY
  32*200.0 /
PERMZ
  32*40.0 /
PROPS
PVDO
  1000.0 1.12 1.40
  3500.0 1.24 1.10 /
SWOF
  0.20 0.00 0.90 4.0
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
  'PROD1' 2 2 1 2 'OPEN' 1* 14.0 0.5 /
  'INJ1'  4 4 1 2 'OPEN' 1* 14.0 0.5 /
/
WCONPROD
  'PROD1' 'OPEN' 'ORAT' 2000.0 1* 1* 1* 1800.0 /
/
WCONINJE
  'INJ1' 'WATER' 'OPEN' 'RATE' 1500.0 1* 4200.0 /
/
MODEL_DEFINITION "DaeField" {
  FIELD_MANAGEMENT "MainFM" {
    WELL_CONSTRAINT "PROD1" {
      WELL = "PROD1"
      MIN_BHP = 2100.0
      MAX_OIL_RATE = 1500.0
    }
    FM_ACTION "OpenInj1" {
      TARGET = "INJ1"
      ACTION = "OPEN"
    }
    START_PYTHON
      w = fm.get_well("PROD1")
      w.set_constraint("WATER_CUT", 0.85)
    END_PYTHON
  }
}
TSTEP
  30.0 60.0 /
END
`;

describe("@modelscript/intersect — Linear-Memory DAE Lowering Suite", () => {
  it("lowers reservoir states, well inflow equations, FM constraint parameters, and FM actions", () => {
    const deck = parseIntersect(DAE_TEST_DECK, "dae_test.ixf");
    const dae = lowerIntersectToDae(deck);

    // Base reservoir states + 2 wells (4 vars each) + 3 IxPy/IXF constraints (2 vars each) + 1 FM action (2 vars)
    const continuousVars = dae.variables().filter((v) => v.variability === Variability.Continuous);
    const paramVars = dae.variables().filter((v) => v.variability === Variability.Parameter);

    assert.ok(dae.getVarCount() > 0);
    assert.ok(dae.getEqCount() > 0);
    assert.equal(continuousVars.length, dae.getEqCount());
    assert.equal(paramVars.length, 4);

    // Core reservoir & well variables
    assert.notEqual(dae.lookupVariable("P_avg"), -1);
    assert.notEqual(dae.lookupVariable("S_w"), -1);
    assert.notEqual(dae.lookupVariable("Np"), -1);
    assert.notEqual(dae.lookupVariable("q_oil_PROD1"), -1);
    assert.notEqual(dae.lookupVariable("bhp_INJ1"), -1);

    // FM constraint parameters & continuous limit variables
    assert.notEqual(dae.lookupVariable("FM_limit_PROD1_BHP"), -1);
    assert.notEqual(dae.lookupVariable("FM_PROD1_BHP"), -1);
    assert.notEqual(dae.lookupVariable("FM_limit_PROD1_ORAT"), -1);
    assert.notEqual(dae.lookupVariable("FM_PROD1_ORAT"), -1);
    assert.notEqual(dae.lookupVariable("FM_limit_PROD1_WATER_CUT"), -1);
    assert.notEqual(dae.lookupVariable("FM_PROD1_WATER_CUT"), -1);

    // FM action flag parameter & continuous variable
    assert.notEqual(dae.lookupVariable("FM_action_INJ1_OPEN_flag"), -1);
    assert.notEqual(dae.lookupVariable("FM_action_INJ1_OPEN"), -1);

    const paramIdx = dae.lookupVariable("FM_limit_PROD1_BHP");
    assert.equal(dae.getVarVariability(paramIdx), Variability.Parameter);
  });

  it("supports constant folding and alias elimination on lowered INTERSECT DAE", () => {
    const deck = parseIntersect(DAE_TEST_DECK, "dae_alias.ixf");
    const dae = lowerIntersectToDae(deck, { modelName: "AliasFoldModel" });

    const eqCountBefore = dae.getEqCount();
    foldArenaConstants(dae);
    eliminateArenaAliases(dae);

    const eqCountAfter = dae.getEqCount();
    assert.ok(eqCountAfter <= eqCountBefore);
    const fmVarIdx = dae.lookupVariable("FM_PROD1_BHP");
    const fmParamIdx = dae.lookupVariable("FM_limit_PROD1_BHP");
    assert.ok(
      dae.getAlias(fmVarIdx) !== 0 || dae.getAlias(fmParamIdx) !== 0 || eqCountAfter < eqCountBefore,
      "Expected constant folding or alias elimination to eliminate FM_*/bhp_* trivial equations",
    );
  });
});

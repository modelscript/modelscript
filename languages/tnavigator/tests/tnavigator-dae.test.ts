// SPDX-License-Identifier: AGPL-3.0-or-later

import { Causality, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerTNavigatorToDae, parseTNavigator, tnavigatorToModelica } from "../src/index.js";

const DAE_TEST_DECK = `RUNSPEC
TITLE
  tNavigator DAE Lowering Verification Study
/

DIMENS
  4 4 2 /

FIELD
OIL
WATER
GAS

START
  1 'JAN' 2026 /

GRID
DX
  32*120.0 /
DY
  32*120.0 /
DZ
  32*25.0 /
TOPS
  16*7600.0 /
PORO
  32*0.21 /
PERMX
  32*150.0 /
PERMY
  32*150.0 /
PERMZ
  32*30.0 /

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
  'PROD1' 'G1' 2 2 7650.0 'OIL' /
  'INJ1'  'G1' 4 4 7650.0 'WATER' /
/

COMPDAT
  'PROD1' 2 2 1 2 'OPEN' 1* 15.0 0.5 /
  'INJ1'  4 4 1 2 'OPEN' 1* 20.0 0.5 /
/

WCONPROD
  'PROD1' 'OPEN' 'ORAT' 1800.0 1* 1* 1* 1900.0 /
/

WCONINJE
  'INJ1' 'WATER' 'OPEN' 'RATE' 2200.0 4500.0 /
/

TSTEP
  30.0 60.0 90.0 /

UNCERTAINTY
  'poro_u'  'poro'  'UNIFORM'    0.80 1.20 /
  'permx_u' 'permX' 'NORMAL'     0.60 1.40 1.05 0.15 /
  'permz_u' 'permZ' 'TRIANGULAR' 0.50 1.50 0.95 /
/

HM_PARAMETER
  'permy_h' 'permY' 'LOGNORMAL'  0.50 1.60 1.10 0.20 /
/

HM_OBJECTIVE
  'hm_wopr' 'PROD1' 'WOPR' 1750.0 1.0 /
  'hm_wwpr' 'PROD1' 'WWPR' 120.0  0.8 /
  'hm_wgpr' 'PROD1' 'WGPR' 850.0  0.5 /
  'hm_wbhp' 'PROD1' 'WBHP' 1950.0 1.2 /
  'hm_fopr' 'FOPR'  1750.0 0.6 /
  'hm_fpr'  'FPR'   3500.0 0.4 /
/

END
`;

describe("@modelscript/tnavigator — DAE Arena Lowering & Modelica Projection", () => {
  it("registers UQ input parameters and balanced HM residual equations in DAEBuilder", () => {
    const deck = parseTNavigator(DAE_TEST_DECK, "dae_study.tnav");
    const dae = lowerTNavigatorToDae(deck);

    const vars = dae.variables();
    const uqNames = ["UQ_poro_u", "UQ_permx_u", "UQ_permz_u", "UQ_permy_h"];
    for (const name of uqNames) {
      const idx = dae.lookupVariable(name);
      assert.notEqual(idx, -1, `Expected UQ parameter ${name}`);
      const v = vars[idx]!;
      assert.equal(v.variability, Variability.Parameter);
      assert.equal(v.causality, Causality.Input);
    }

    assert.ok(Math.abs((vars[dae.lookupVariable("UQ_poro_u")]?.start ?? 0) - 1.0) < 1e-9);
    assert.ok(Math.abs((vars[dae.lookupVariable("UQ_permx_u")]?.start ?? 0) - 1.05) < 1e-9);
    assert.ok(Math.abs((vars[dae.lookupVariable("UQ_permz_u")]?.start ?? 0) - 0.95) < 1e-9);
    assert.ok(Math.abs((vars[dae.lookupVariable("UQ_permy_h")]?.start ?? 0) - 1.1) < 1e-9);

    const hmNames = ["HM_hm_wopr", "HM_hm_wwpr", "HM_hm_wgpr", "HM_hm_wbhp", "HM_hm_fopr", "HM_hm_fpr"];
    for (const name of hmNames) {
      const idx = dae.lookupVariable(name);
      assert.notEqual(idx, -1, `Expected HM residual variable ${name}`);
      const v = vars[idx]!;
      assert.equal(v.variability, Variability.Continuous);
      assert.equal(v.causality, Causality.Output);
    }

    const unknowns = vars.filter((v) => v.variability !== Variability.Parameter);
    assert.equal(unknowns.length, dae.getEqCount(), "Continuous unknown count must equal DAE equation count");
    assert.equal(dae.getVarCount(), unknowns.length + uqNames.length);
  });

  it("projects UQ parameters and all HM residual equations to Modelica", () => {
    const deck = parseTNavigator(DAE_TEST_DECK, "dae_study.tnav");
    const mo = tnavigatorToModelica(deck, "DaeProjectionModel");

    assert.ok(mo.includes("model DaeProjectionModel"));
    assert.ok(mo.includes("parameter Real UQ_poro_u(min = 0.8, max = 1.2) = 1"));
    assert.ok(mo.includes("parameter Real UQ_permx_u(min = 0.6, max = 1.4) = 1.05"));
    assert.ok(mo.includes("parameter Real UQ_permz_u(min = 0.5, max = 1.5) = 0.95"));
    assert.ok(mo.includes("Real HM_hm_wopr(start = 0.0)"));
    assert.ok(mo.includes("HM_hm_wopr = 1 * (q_oil_PROD1 - 1750);"));
    assert.ok(mo.includes("HM_hm_wwpr = 0.8 * (q_water_PROD1 - 120);"));
    assert.ok(mo.includes("HM_hm_wgpr = 0.5 * (q_gas_PROD1 - 850);"));
    assert.ok(mo.includes("HM_hm_wbhp = 1.2 * (bhp_PROD1 - 1950);"));
    assert.ok(mo.includes("HM_hm_fopr = 0.6 * (Q_oil_total - 1750);"));
    assert.ok(mo.includes("HM_hm_fpr = 0.4 * (P_avg - 3500);"));
    assert.ok(mo.includes("end DaeProjectionModel;"));

    // Deck without UQ/HM falls back cleanly to base ECLIPSE Modelica projection
    const plainDeck = parseTNavigator(DAE_TEST_DECK.replace(/UNCERTAINTY[\s\S]*?END/, "END"), "plain.tnav");
    const plainMo = tnavigatorToModelica(plainDeck, "PlainModel");
    assert.ok(plainMo.includes("model PlainModel"));
    assert.ok(!plainMo.includes("UQ_"));
    assert.ok(!plainMo.includes("HM_"));
  });
});

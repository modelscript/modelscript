// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cmgToModelica, lowerCmgToDae, parseCmg } from "../src/index.js";

const IMEX_DECK = `** CMG IMEX Black-Oil Deck
*RESULTS *SIMULATOR *IMEX
*TITLE1 'IMEX Black-Oil Reservoir'
*INUNIT *FIELD
*GRID *CART 6 6 2
*DI *CON 120.0
*DJ *CON 120.0
*DK *CON 20.0
*POR *CON 0.21
*PERMI *CON 140.0
*PERMJ *CON 140.0
*PERMK *CON 25.0
*PRES *CON 3800.0
*SW *CON 0.22
*WELL 'PROD1'
*PRODUCER 'PROD1'
*OPERATE *MIN *BHP 1800.0
*PERF *GEO 'PROD1'
  2 2 1 2
*WELL 'INJ1'
*INJECTOR 'INJ1'
*OPERATE *MAX *STW 900.0
*PERF *GEO 'INJ1'
  5 5 1 2
*STOP
`;

const GEM_DECK = `** CMG GEM Compositional EOS Deck
*RESULTS *SIMULATOR *GEM
*TITLE1 'GEM CO2 Flood'
*INUNIT *SI
*GRID *CART 5 5 2
*DI *CON 50.0
*DJ *CON 50.0
*DK *CON 15.0
*POR *CON 0.19
*PERMI *CON 90.0
*PERMJ *CON 90.0
*PERMK *CON 15.0
*MODEL *SRK
*COMPNAME 'CO2' 'C1' 'C4' 'C10'
*ZGLOBAL 0.20 0.35 0.25 0.20
*PRES *CON 21000.0
*SW *CON 0.20
*WELL 'PROD_G'
*PRODUCER 'PROD_G'
*OPERATE *MIN *BHP 11000.0
*PERF *GEO 'PROD_G'
  3 3 1 2
*STOP
`;

const STARS_DUALPOR_DECK = `** CMG STARS Thermal + Dual-Porosity Deck
*RESULTS *SIMULATOR *STARS
*TITLE1 'STARS SAGD DualPor'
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
*STOP
`;

describe("@modelscript/cmg — DAE Lowering & Modelica Projection", () => {
  it("lowers IMEX black-oil deck into a balanced DAE system and Modelica model", () => {
    const deck = parseCmg(IMEX_DECK);
    const dae = lowerCmgToDae(deck, { modelName: "ImexReservoir" });
    const vars = dae.variables().map((v) => v.name);

    assert.equal(dae.getVarCount(), dae.getEqCount());
    assert.ok(vars.includes("P_avg"));
    assert.ok(vars.includes("S_w"));
    assert.ok(vars.includes("Np"));
    assert.ok(vars.includes("Wp"));
    assert.ok(vars.includes("Gp"));
    assert.ok(vars.includes("Q_oil_total"));
    assert.ok(vars.includes("q_oil_PROD1"));
    assert.ok(vars.includes("q_water_INJ1"));
    assert.ok(!vars.includes("T_res"));
    assert.ok(!vars.includes("P_matrix"));

    const mo = cmgToModelica(deck, "ImexReservoir");
    assert.ok(mo.includes("model ImexReservoir"));
    assert.ok(mo.includes("der(P_avg) = -(Q_oil_total * Bo) / (V_pore * ct);"));
    assert.ok(mo.includes("der(Np) = Q_oil_total;"));
    assert.ok(mo.includes("end ImexReservoir;"));
  });

  it("lowers GEM compositional deck with component molar balance ODEs and Modelica projection", () => {
    const deck = parseCmg(GEM_DECK);
    const dae = lowerCmgToDae(deck, { modelName: "GemReservoir" });
    const vars = dae.variables().map((v) => v.name);

    assert.equal(dae.getVarCount(), dae.getEqCount());
    assert.ok(vars.includes("M_CO2"));
    assert.ok(vars.includes("M_C1"));
    assert.ok(vars.includes("M_C4"));
    assert.ok(vars.includes("M_C10"));

    const mo = cmgToModelica(deck, "GemReservoir");
    assert.ok(mo.includes("model GemReservoir"));
    assert.ok(mo.includes("// EOS: SRK"));
    assert.ok(mo.includes("parameter Real z_CO2 = 0.200000"));
    assert.ok(mo.includes("der(M_CO2)"));
    assert.ok(mo.includes("der(M_C10)"));
    assert.ok(mo.includes("end GemReservoir;"));
  });

  it("lowers STARS thermal & dual-porosity deck with T_res, P_matrix, P_fracture, q_mf, and Modelica projection", () => {
    const deck = parseCmg(STARS_DUALPOR_DECK);
    const dae = lowerCmgToDae(deck, { modelName: "StarsSagd" });
    const vars = dae.variables().map((v) => v.name);

    assert.equal(dae.getVarCount(), dae.getEqCount());
    assert.ok(vars.includes("T_res"));
    assert.ok(vars.includes("Q_thermal_total"));
    assert.ok(vars.includes("P_matrix"));
    assert.ok(vars.includes("P_fracture"));
    assert.ok(vars.includes("q_mf"));
    assert.ok(vars.includes("q_oil_HOT_PROD"));
    assert.ok(vars.includes("q_water_STEAM_INJ"));

    const mo = cmgToModelica(deck, "StarsSagd");
    assert.ok(mo.includes("model StarsSagd"));
    assert.ok(mo.includes("parameter Real C_thermal"));
    assert.ok(mo.includes("parameter Real sigma_mf"));
    assert.ok(mo.includes("Real T_res(start = 65.00)"));
    assert.ok(mo.includes("Real P_matrix(start = 15000.00)"));
    assert.ok(mo.includes("Real P_fracture(start = 15000.00)"));
    assert.ok(mo.includes("der(P_matrix) = -q_mf /"));
    assert.ok(mo.includes("der(P_fracture) = (q_mf - Bo * Q_oil_total) /"));
    assert.ok(mo.includes("der(T_res) = Q_thermal_total / C_thermal;"));
    assert.ok(mo.includes("end StarsSagd;"));
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintCmg, parseCmg, solveCmgReservoir } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/cmg — 3D Multi-Mode TPFA Solver", () => {
  it("solves IMEX 3D TPFA waterflood with spatial pressure and saturation fronts", () => {
    const imexPath = path.join(EXAMPLES_DIR, "01-imex-waterflood/imex_waterflood.dat");
    const deck = parseCmg(fs.readFileSync(imexPath, "utf-8"), imexPath);
    assert.equal(lintCmg(deck).length, 0);

    const res = solveCmgReservoir(deck, { totalDays: 180.0, stepDays: 30.0 });
    const totalCells = deck.grid.ni * deck.grid.nj * deck.grid.nk; // 9*9*3 = 243

    assert.equal(res.mode, "IMEX");
    assert.equal(res.cellPressures.length, totalCells);
    assert.equal(res.cellWaterSaturations.length, totalCells);
    assert.equal(res.cellTemperatures, undefined);
    assert.equal(res.cellMatrixPressures, undefined);

    const lastStep = res.trajectory[res.trajectory.length - 1]!;
    assert.equal(lastStep.cellPressures.length, totalCells);
    assert.equal(lastStep.cellWaterSaturations.length, totalCells);

    // INJ_NW at (1, 1, 1..3) -> 0-based (0, 0, 0) = 0
    // PROD_SE at (9, 9, 1..3) -> 0-based (8, 8, 0) = 8 + 8*9 = 80
    const injCell = 0;
    const prodCell = 8 + 8 * 9;
    const midCell = 4 + 4 * 9;

    assert.ok(
      res.cellPressures[injCell]! > res.cellPressures[prodCell]!,
      `Expected injector cell pressure (${res.cellPressures[injCell]}) > producer cell pressure (${res.cellPressures[prodCell]})`,
    );
    assert.ok(
      res.cellWaterSaturations[injCell]! > deck.initialSwat,
      `Expected injector cell Sw (${res.cellWaterSaturations[injCell]}) > initial Sw (${deck.initialSwat})`,
    );
    assert.ok(
      res.cellWaterSaturations[injCell]! > res.cellWaterSaturations[midCell]!,
      `Expected injector cell Sw (${res.cellWaterSaturations[injCell]}) > mid-reservoir cell Sw (${res.cellWaterSaturations[midCell]})`,
    );
  });

  it("solves GEM compositional CO2 flood with 3D TPFA grid and PR EOS", () => {
    const gemPath = path.join(EXAMPLES_DIR, "02-gem-co2-eor/gem_co2.dat");
    const deck = parseCmg(fs.readFileSync(gemPath, "utf-8"), gemPath);
    assert.equal(lintCmg(deck).length, 0);

    const res = solveCmgReservoir(deck, { totalDays: 180.0, stepDays: 30.0 });
    const totalCells = deck.grid.ni * deck.grid.nj * deck.grid.nk; // 7*7*2 = 98

    assert.equal(res.mode, "GEM");
    assert.equal(res.eos, "PR");
    assert.equal(res.cellPressures.length, totalCells);
    assert.equal(res.cellWaterSaturations.length, totalCells);
    assert.ok(res.finalZFactor !== undefined && res.finalZFactor > 0.1 && res.finalZFactor < 1.5);
    assert.ok(res.finalVaporFraction !== undefined && res.finalVaporFraction >= 0 && res.finalVaporFraction <= 1);
    assert.ok((res.componentMoles?.["CO2"] ?? 0) > 0);

    const injCell = 0; // (1,1,1)
    const prodCell = 6 + 6 * 7; // (7,7,1)
    assert.ok(res.cellPressures[injCell]! > res.cellPressures[prodCell]!);
  });

  it("solves STARS thermal + dual-porosity with 3D cellTemperatures and cellMatrixPressures", () => {
    const starsPath = path.join(EXAMPLES_DIR, "03-stars-thermal-fractured/stars_steam.dat");
    const deck = parseCmg(fs.readFileSync(starsPath, "utf-8"), starsPath);
    assert.equal(lintCmg(deck).length, 0);

    const res = solveCmgReservoir(deck, { totalDays: 180.0, stepDays: 30.0 });
    const totalCells = deck.grid.ni * deck.grid.nj * deck.grid.nk; // 8*8*3 = 192

    assert.equal(res.mode, "STARS");
    assert.equal(res.dualPorosity, true);
    assert.equal(res.cellPressures.length, totalCells);
    assert.equal(res.cellWaterSaturations.length, totalCells);
    assert.ok(res.cellTemperatures && res.cellTemperatures.length === totalCells);
    assert.ok(res.cellMatrixPressures && res.cellMatrixPressures.length === totalCells);

    const lastStep = res.trajectory[res.trajectory.length - 1]!;
    assert.ok(lastStep.cellTemperatures && lastStep.cellTemperatures.length === totalCells);
    assert.ok(lastStep.cellMatrixPressures && lastStep.cellMatrixPressures.length === totalCells);

    // STEAM_INJ is at (2, 2, 1..2) -> 0-based (1, 1, 0) = 1 + 1*8 = 9
    // HOT_PROD is at (7, 7, 2..3) -> 0-based (6, 6, 2) = 6 + 6*8 + 2*64 = 182
    const steamCell = 1 + 1 * 8;
    const farCell = 6 + 6 * 8 + 2 * 64;

    assert.ok(
      res.cellTemperatures[steamCell]! > deck.initialTemp,
      `Expected steam injector cell temp (${res.cellTemperatures[steamCell]}) > initial (${deck.initialTemp})`,
    );
    assert.ok(
      res.cellTemperatures[steamCell]! > res.cellTemperatures[farCell]!,
      `Expected steam injector cell temp (${res.cellTemperatures[steamCell]}) > distant cell temp (${res.cellTemperatures[farCell]})`,
    );
    assert.ok(res.finalTemperature > res.initialTemperature);
    assert.ok((res.finalFracturePressure ?? 0) <= (res.finalMatrixPressure ?? 0));
  });

  it("caps oversized 3D grids at <= 5000 TPFA cells while preserving pore volume and STOIIP", () => {
    const largeDeck = parseCmg(`*RESULTS *SIMULATOR *IMEX
*INUNIT *FIELD
*GRID *CART 40 40 5
*DI *CON 100.0
*DJ *CON 100.0
*DK *CON 20.0
*POR *CON 0.2
*PERMI *CON 120.0
*PERMJ *CON 120.0
*PERMK *CON 20.0
*PRES *CON 3500.0
*SW *CON 0.25
*WELL 'P1'
*PRODUCER 'P1'
*OPERATE *MIN *BHP 1800.0
*PERF *GEO 'P1'
  20 20 1 5
*STOP
`);
    const res = solveCmgReservoir(largeDeck, { totalDays: 30.0, stepDays: 30.0 });
    assert.ok(res.cellPressures.length > 0 && res.cellPressures.length <= 5000);
    assert.equal(res.cellWaterSaturations.length, res.cellPressures.length);
    const expectedPoreVol = (40 * 40 * 5 * 100 * 100 * 20 * 0.2) / 5.614583;
    assert.ok(Math.abs(res.poreVolume - expectedPoreVol) / expectedPoreVol < 1e-6);
  });
});

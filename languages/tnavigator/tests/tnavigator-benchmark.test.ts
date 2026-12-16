// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  lintTNavigator,
  lowerTNavigatorToDae,
  parseTNavigator,
  runTNavigatorUncertaintyEnsemble,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/tnavigator — 3D TPFA UQ & Sensitivity Benchmark Suite", () => {
  test("computes ensemble mean 3D spatial fields and parameter sensitivities on 01-uq-ensemble/uq_sector.tnav", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-uq-ensemble/uq_sector.tnav"), "utf-8");
    const deck = parseTNavigator(source, "uq_sector.tnav");
    const diags = lintTNavigator(deck);
    assert.equal(diags.filter((d) => d.severity === "error").length, 0);

    const nCells = deck.eclipse.dimensions.nx * deck.eclipse.dimensions.ny * deck.eclipse.dimensions.nz;
    assert.equal(nCells, 192);

    const t0 = performance.now();
    const res = runTNavigatorUncertaintyEnsemble(deck, { samples: 12, seed: 2026, days: 180 });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.samples, 12);
    assert.equal(res.realizations.length, 12);

    // Every realization captures full 3D TPFA cell fields
    for (const r of res.realizations) {
      assert.equal(r.cellPressures.length, nCells);
      assert.equal(r.cellWaterSaturations.length, nCells);
      for (let c = 0; c < nCells; c++) {
        assert.ok(Number.isFinite(r.cellPressures[c]) && (r.cellPressures[c] ?? 0) > 0);
        assert.ok(
          Number.isFinite(r.cellWaterSaturations[c]) &&
            (r.cellWaterSaturations[c] ?? -1) >= 0 &&
            (r.cellWaterSaturations[c] ?? 2) <= 1,
        );
      }
    }

    // Ensemble mean 3D spatial fields match element-wise average
    assert.equal(res.meanCellPressures.length, nCells);
    assert.equal(res.meanCellWaterSaturations.length, nCells);
    const realizations = res.realizations;
    const count = realizations.length;
    for (let c = 0; c < nCells; c++) {
      let sumP = 0;
      let sumSw = 0;
      for (const r of realizations) {
        sumP += r.cellPressures[c] ?? 0;
        sumSw += r.cellWaterSaturations[c] ?? 0;
      }
      const avgP: number = sumP / count;
      const avgSw: number = sumSw / count;
      assert.ok(Math.abs((res.meanCellPressures[c] ?? 0) - avgP) < 1e-9);
      assert.ok(Math.abs((res.meanCellWaterSaturations[c] ?? 0) - avgSw) < 1e-9);
    }

    // Parameter sensitivities (Pearson correlations in [-1, 1])
    for (const p of deck.uncertaintyParams) {
      const corr = res.parameterSensitivities[p.name];
      assert.ok(typeof corr === "number" && Number.isFinite(corr), `Expected sensitivity for ${p.name}`);
      assert.ok(corr >= -1.0 && corr <= 1.0, `Expected correlation in [-1, 1] for ${p.name}, got ${corr}`);
    }

    assert.ok(res.p10Oil <= res.p50Oil && res.p50Oil <= res.p90Oil);
    assert.ok(elapsedMs < 3000, `Expected 12-sample 3D TPFA UQ benchmark < 3000ms, got ${elapsedMs.toFixed(1)}ms`);
  });

  test("executes 02-history-matching/hm_5spot.tnav ensemble, DAE lowering, and HM objective ranking", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-history-matching/hm_5spot.tnav"), "utf-8");
    const deck = parseTNavigator(source, "hm_5spot.tnav");
    const diags = lintTNavigator(deck);
    assert.equal(diags.filter((d) => d.severity === "error").length, 0);

    const nCells = deck.eclipse.dimensions.nx * deck.eclipse.dimensions.ny * deck.eclipse.dimensions.nz;
    assert.equal(nCells, 162);

    const res = runTNavigatorUncertaintyEnsemble(deck, { samples: 10, seed: 77, days: 180 });
    assert.equal(res.meanCellPressures.length, nCells);
    assert.equal(res.meanCellWaterSaturations.length, nCells);
    assert.ok(res.bestHmRmse <= res.meanHmRmse);
    assert.ok(res.bestSampleIndex >= 0 && res.bestSampleIndex < 10);
    assert.equal(Object.keys(res.parameterSensitivities).length, deck.uncertaintyParams.length);

    const dae = lowerTNavigatorToDae(deck);
    assert.notEqual(dae.lookupVariable("UQ_hm_poro"), -1);
    assert.notEqual(dae.lookupVariable("HM_obj_prod1_wopr"), -1);
    assert.ok(dae.equations().length >= 12);
  });
});

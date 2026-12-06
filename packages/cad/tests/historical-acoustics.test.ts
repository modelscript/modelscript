// SPDX-License-Identifier: AGPL-3.0-or-later

import { summarizeHumanitiesDaeModel } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildHistoricalRoomAcousticsDae,
  buildHistoricalRoomGeometry,
  computeRoomAcousticMetrics,
  computeSolidAcousticGeometry,
  type HistoricalRoomSpec,
} from "../src/historical-acoustics.js";
import { SolidKind } from "../src/types.js";

describe("@modelscript/cad — Historical Acoustics & Room Geometry", () => {
  it("constructs BoxSolid (nave) and CylinderSolid (rotunda) with exact analytical geometry", () => {
    const naveSolid = buildHistoricalRoomGeometry({
      name: "AbbeyNave",
      shape: "nave",
      widthM: 12,
      heightM: 15,
      depthM: 30,
    });
    assert.equal(naveSolid.kind, SolidKind.Box);
    const naveGeom = computeSolidAcousticGeometry(naveSolid);
    assert.equal(naveGeom.volumeM3, 12 * 15 * 30);
    assert.equal(naveGeom.surfaceAreaM2, 2 * (12 * 15 + 12 * 30 + 15 * 30));
    assert.deepEqual(naveGeom.dimensionsM, [12, 15, 30]);

    const rotundaSolid = buildHistoricalRoomGeometry({
      name: "PantheonDrum",
      shape: "rotunda",
      radiusM: 21.65,
      heightM: 21.65,
      segments: 48,
    });
    assert.equal(rotundaSolid.kind, SolidKind.Cylinder);
    const rotundaGeom = computeSolidAcousticGeometry(rotundaSolid);
    const expectedVol = Math.PI * 21.65 * 21.65 * 21.65;
    const expectedArea = 2 * Math.PI * 21.65 * 21.65 + 2 * Math.PI * 21.65 * 21.65;
    assert.ok(Math.abs(rotundaGeom.volumeM3 - expectedVol) < 1e-6);
    assert.ok(Math.abs(rotundaGeom.surfaceAreaM2 - expectedArea) < 1e-6);
  });

  it("computes Sabine RT60, Eyring RT60, Schroeder frequency, and axial modes accurately", () => {
    const spec: HistoricalRoomSpec = {
      name: "StoneChapterHouse",
      shape: "rectangular",
      widthM: 10,
      heightM: 8,
      depthM: 20,
      surfaces: [
        { name: "floor", areaM2: 200, absorptionCoeff: 0.02 },
        { name: "ceiling", areaM2: 200, absorptionCoeff: 0.04 },
        { name: "walls", areaM2: 480, absorptionCoeff: 0.05 },
      ],
      speedOfSoundMPerS: 343,
    };

    const metrics = computeRoomAcousticMetrics(spec);
    assert.equal(metrics.volumeM3, 1600);
    assert.equal(metrics.surfaceAreaM2, 880);

    const expectedA = 200 * 0.02 + 200 * 0.04 + 480 * 0.05; // 4 + 8 + 24 = 36
    assert.ok(Math.abs(metrics.equivalentAbsorptionM2 - expectedA) < 1e-9);

    const expectedSabine = (0.161 * 1600) / 36;
    assert.ok(Math.abs(metrics.sabineRt60S - expectedSabine) < 1e-9);

    const alphaBar = 36 / 880;
    const expectedEyring = (0.161 * 1600) / (-880 * Math.log(1 - alphaBar));
    assert.ok(Math.abs(metrics.eyringRt60S - expectedEyring) < 1e-9);
    assert.ok(metrics.eyringRt60S < metrics.sabineRt60S, "Eyring RT60 must be shorter than Sabine RT60");

    const expectedFs = 2000 * Math.sqrt(expectedSabine / 1600);
    assert.ok(Math.abs(metrics.schroederFrequencyHz - expectedFs) < 1e-9);

    // Longest dimension L = 20m -> f_{1,0,0} = 343 / 40 = 8.575 Hz
    assert.ok(Math.abs((metrics.axialModesHz[0] ?? 0) - 8.575) < 1e-9);
    assert.ok(Math.abs((metrics.axialModesHz[1] ?? 0) - 17.15) < 1e-9);
    assert.ok(Math.abs((metrics.axialModesHz[2] ?? 0) - 25.725) < 1e-9);
  });

  it("lowers Sabine energy decay ODE and optional Helmholtz cavity ODE into DAEBuilder", () => {
    const sabineOnlyDae = buildHistoricalRoomAcousticsDae({
      name: "SabineHall",
      shape: "nave",
      widthM: 12,
      heightM: 14,
      depthM: 28,
      defaultAbsorption: 0.06,
      sourcePowerW: 2.5,
      initialEnergyJ: 0.1,
    });
    const sabineSummary = summarizeHumanitiesDaeModel(sabineOnlyDae);
    assert.equal(sabineSummary.name, "SabineHall");
    assert.equal(sabineSummary.variableCount, 5);
    assert.equal(sabineSummary.equationCount, 1);
    assert.deepEqual(
      sabineSummary.states.map((s) => s.name),
      ["E"],
    );
    assert.deepEqual(
      sabineSummary.parameters.map((p) => p.name),
      ["c", "V", "A", "P_src"],
    );

    const helmholtzDae = buildHistoricalRoomAcousticsDae({
      name: "VitruvianRotunda",
      shape: "rotunda",
      radiusM: 15,
      heightM: 18,
      defaultAbsorption: 0.04,
      helmholtz: {
        neckAreaM2: 0.02,
        neckLengthM: 0.12,
        cavityVolumeM3: 0.08,
        dampingRatio: 0.025,
      },
    });
    const helmholtzSummary = summarizeHumanitiesDaeModel(helmholtzDae);
    assert.equal(helmholtzSummary.name, "VitruvianRotunda");
    assert.equal(helmholtzSummary.variableCount, 12);
    assert.equal(helmholtzSummary.equationCount, 3);
    assert.deepEqual(
      helmholtzSummary.states.map((s) => s.name),
      ["E", "q_cav", "v_cav"],
    );
    assert.ok(helmholtzSummary.parameters.some((p) => p.name === "omega_h" && p.value > 0));
  });
});

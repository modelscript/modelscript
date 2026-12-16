// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseEclipse, solveReservoirDepletion } from "@modelscript/eclipse";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fitScalCurves,
  runEsMdaHistoryMatch,
  runReservoirUqAnalysis,
  tunePengRobinsonEos,
  upscaleDfnToDualPorosity,
} from "../src/modeling/index.js";
import type {
  DfnFracture,
  HistoryObservation,
  PvtComponentInput,
  PvtLabSample,
  ScalMeasurementPoint,
} from "../src/types.js";

const BASE_TEST_DECK_TEXT = `RUNSPEC
TITLE
  Pillar 1 Reservoir Modeling Test Deck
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
  32*0.20 /
PERMX
  32*200.0 /
PERMY
  32*200.0 /
PERMZ
  32*40.0 /
PROPS
PVTW
  3500.0 1.02 3.0e-6 0.45 0.0 /
ROCK
  3500.0 4.0e-6 /
PVTO
  500.0  1.10 1.5 /
  3500.0 1.25 0.9 /
/
SWOF
  0.20 0.00 0.85 2.0 /
  0.40 0.12 0.42 0.8 /
  0.60 0.38 0.12 0.2 /
  0.80 0.72 0.00 0.0 /
/
SOLUTION
PRESSURE
  32*3500.0 /
SWAT
  32*0.20 /
SOIL
  32*0.80 /
SCHEDULE
WELSPECS
  'P1' 'G1' 3 3 7000.0 'OIL' /
  'I1' 'G1' 1 1 7000.0 'WATER' /
/
COMPDAT
  'P1' 3 3 1 2 'OPEN' 2* 0.25 /
  'I1' 1 1 1 2 'OPEN' 2* 0.25 /
/
WCONPROD
  'P1' 'OPEN' 'BHP' 5* 1800.0 /
/
WCONINJE
  'I1' 'WATER' 'OPEN' 'RATE' 600.0 1* 4500.0 /
/
TSTEP
  30 30 30 30 30 30 /
END
`;

describe("Pillar 1 — Core Modeling Ops", () => {
  describe("DFN Dual-Porosity Upscaler (Oda + Kazemi / Gilman-Kazemi / Coats)", () => {
    it("computes Oda crack-tensor permeability anisotropy and Kazemi vs Coats shape factors", () => {
      // North-South vertical fractures (strike = 0 deg, dip = 90 deg) -> conduct along Y and Z, not X
      const nsFractures: DfnFracture[] = [
        {
          id: "F1",
          x: 50,
          y: 50,
          z: 25,
          strikeDeg: 0,
          dipDeg: 90,
          length: 80,
          height: 40,
          apertureMm: 0.6,
        },
        {
          id: "F2",
          x: 150,
          y: 50,
          z: 25,
          strikeDeg: 350,
          dipDeg: 85,
          length: 120,
          height: 40,
          apertureMm: 0.8,
        },
        {
          id: "F3",
          x: 150,
          y: 150,
          z: 25,
          strikeDeg: 10,
          dipDeg: 85,
          length: 120,
          height: 40,
          apertureMm: 0.8,
        },
      ];

      const kazemi = upscaleDfnToDualPorosity(nsFractures, {
        nx: 2,
        ny: 2,
        nz: 1,
        dx: 100,
        dy: 100,
        dz: 50,
        units: "FIELD",
        formulation: "kazemi",
      });

      const gilman = upscaleDfnToDualPorosity(nsFractures, {
        nx: 2,
        ny: 2,
        nz: 1,
        dx: 100,
        dy: 100,
        dz: 50,
        units: "FIELD",
        formulation: "gilman-kazemi",
      });

      const coats = upscaleDfnToDualPorosity(nsFractures, {
        nx: 2,
        ny: 2,
        nz: 1,
        dx: 100,
        dy: 100,
        dz: 50,
        units: "FIELD",
        formulation: "coats",
      });

      assert.equal(kazemi.cells.length, 4);
      assert.ok(kazemi.avgFracturePoro > 0 && kazemi.avgFracturePoro < 0.05);
      // N-S fractures conduct far more strongly in Y & Z than X
      assert.ok(kazemi.avgPermFyMd > kazemi.avgPermFxMd * 10);
      assert.ok(kazemi.avgPermFzMd > kazemi.avgPermFxMd * 10);

      // Coats (8 * sum) = 2 * Kazemi (4 * sum)
      assert.ok(kazemi.avgSigma > 0);
      assert.ok(Math.abs(coats.avgSigma - 2.0 * kazemi.avgSigma) < 1e-9);
      assert.ok(Math.abs(gilman.avgSigma - kazemi.avgSigma) < 1e-9);

      // Circular mean of 0, 350, 10 deg (length-weighted) should be near 0 / 360 deg
      const strikeDistFromNorth = Math.min(kazemi.dominantStrikeDeg, 360 - kazemi.dominantStrikeDeg);
      assert.ok(strikeDistFromNorth < 5.0);

      // Verify ECLIPSE & CMG keyword snippets
      assert.match(kazemi.eclipseSnippet, /DUALPORO/);
      assert.match(kazemi.eclipseSnippet, /SIGMA/);
      assert.match(kazemi.eclipseSnippet, /PORO/);
      assert.match(kazemi.eclipseSnippet, /PERMX/);
      assert.match(kazemi.eclipseSnippet, /PERMY/);
      assert.match(kazemi.eclipseSnippet, /PERMZ/);

      assert.match(kazemi.cmgSnippet, /\*DUALPOR/);
      assert.match(kazemi.cmgSnippet, /\*DIFRAC/);
      assert.match(kazemi.cmgSnippet, /\*POR \*FRACTURE/);
      assert.match(kazemi.cmgSnippet, /\*PERMI/);
      assert.match(kazemi.cmgSnippet, /\*PERMJ/);
      assert.match(kazemi.cmgSnippet, /\*PERMK/);
    });

    it("smoothly distributes cell-spanning fractures and conserves fracture pore volume", () => {
      const longFracture: DfnFracture[] = [
        {
          id: "LONG-EW",
          x: 150,
          y: 50,
          z: 10,
          strikeDeg: 90,
          dipDeg: 90,
          length: 260,
          height: 20,
          apertureMm: 1.0,
        },
      ];

      const res = upscaleDfnToDualPorosity(longFracture, {
        nx: 3,
        ny: 1,
        nz: 1,
        dx: 100,
        dy: 100,
        dz: 20,
        units: "METRIC",
        formulation: "kazemi",
      });

      // Fracture spans all 3 X cells
      assert.ok(res.cells.every((c) => c.fractureCount >= 1));
      assert.ok(res.avgPermFxMd > res.avgPermFyMd * 100);

      // Total fracture pore volume conserved: sum(phi_f * V_cell) == length * height * aperture
      const vCell = 100 * 100 * 20;
      const totalFracVol = res.cells.reduce((acc, c) => acc + c.fracturePoro * vCell, 0);
      const expectedVol = 260 * 20 * 0.001;
      assert.ok(Math.abs(totalFracVol - expectedVol) < 1e-6);
    });
  });

  describe("PVT Peng-Robinson EOS & SCAL Curve Fitting", () => {
    it("tunes PR EOS volume-shift and binary interaction parameters to reduce RMSE", () => {
      const components: PvtComponentInput[] = [
        { name: "C1", moleFraction: 0.42, mw: 16.04, pcBar: 45.99, tcK: 190.56, acentric: 0.011 },
        { name: "CO2", moleFraction: 0.08, mw: 44.01, pcBar: 73.77, tcK: 304.13, acentric: 0.225 },
        { name: "C4", moleFraction: 0.18, mw: 58.12, pcBar: 37.96, tcK: 425.12, acentric: 0.2 },
        { name: "C10", moleFraction: 0.32, mw: 142.28, pcBar: 21.1, tcK: 617.7, acentric: 0.489 },
      ];

      // Lab samples with measured Bo and Z-factor reflecting volume translation & non-ideal interaction
      const labSamples: PvtLabSample[] = [
        { pressureBar: 120, temperatureK: 360, experiment: "DLE", measuredBo: 1.38, measuredZFactor: 0.48 },
        { pressureBar: 180, temperatureK: 360, experiment: "DLE", measuredBo: 1.34, measuredZFactor: 0.68 },
        { pressureBar: 240, temperatureK: 360, experiment: "DLE", measuredBo: 1.31, measuredZFactor: 0.87 },
        { pressureBar: 300, temperatureK: 360, experiment: "CCE", measuredBo: 1.28, measuredZFactor: 1.05 },
      ];

      const res = tunePengRobinsonEos(components, labSamples);

      assert.equal(res.eos, "PR");
      assert.ok(res.iterations > 0);
      assert.ok(res.finalRmse < res.initialRmse, `Expected ${res.finalRmse} < ${res.initialRmse}`);
      assert.equal(res.predictedSamples.length, labSamples.length);

      // Symmetric binary interaction matrix with zero diagonal
      for (let i = 0; i < components.length; i++) {
        assert.equal(res.binaryInteractionMatrix[i]![i], 0);
        for (let j = i + 1; j < components.length; j++) {
          assert.equal(res.binaryInteractionMatrix[i]![j], res.binaryInteractionMatrix[j]![i]);
        }
      }

      assert.match(res.eclipseCompositionalSnippet, /COMPS/);
      assert.match(res.eclipseCompositionalSnippet, /EOS\s+PR/);
      assert.match(res.eclipseCompositionalSnippet, /CNAMES/);
      assert.match(res.eclipseCompositionalSnippet, /ZI/);

      assert.match(res.cmgGemSnippet, /\*MODEL \*PR/);
      assert.match(res.cmgGemSnippet, /\*COMPNAME/);
      assert.match(res.cmgGemSnippet, /\*ZGLOBAL/);
      assert.match(res.cmgGemSnippet, /\*PCRIT/);
      assert.match(res.cmgGemSnippet, /\*TCRIT/);
      assert.match(res.cmgGemSnippet, /\*AC/);
    });

    it("fits monotonic matrix (Corey/LET) and fracture SCAL curves with SWOF/SGOF snippets", () => {
      const matrixPoints: ScalMeasurementPoint[] = [
        { saturation: 0.2, krWaterOrGas: 0.0, krOil: 0.85, pcBar: 2.2 },
        { saturation: 0.32, krWaterOrGas: 0.015, krOil: 0.45, pcBar: 1.2 },
        { saturation: 0.45, krWaterOrGas: 0.09, krOil: 0.16, pcBar: 0.5 },
        { saturation: 0.6, krWaterOrGas: 0.31, krOil: 0.025, pcBar: 0.15 },
        { saturation: 0.75, krWaterOrGas: 0.68, krOil: 0.0, pcBar: 0.0 },
      ];

      const fracturePoints: ScalMeasurementPoint[] = [
        { saturation: 0.05, krWaterOrGas: 0.0, krOil: 0.95, pcBar: 0.03 },
        { saturation: 0.3, krWaterOrGas: 0.22, krOil: 0.65, pcBar: 0.02 },
        { saturation: 0.55, krWaterOrGas: 0.48, krOil: 0.38, pcBar: 0.01 },
        { saturation: 0.8, krWaterOrGas: 0.76, krOil: 0.14, pcBar: 0.005 },
        { saturation: 0.95, krWaterOrGas: 0.95, krOil: 0.0, pcBar: 0.0 },
      ];

      const matrixFit = fitScalCurves(matrixPoints, {
        domain: "matrix",
        system: "oil-water",
        model: "corey",
        tablePoints: 12,
      });

      const matrixLetFit = fitScalCurves(matrixPoints, {
        domain: "matrix",
        system: "oil-water",
        model: "let",
        tablePoints: 12,
      });

      const fractureFit = fitScalCurves(fracturePoints, {
        domain: "fracture",
        system: "oil-water",
        model: "corey",
        tablePoints: 10,
      });

      assert.equal(matrixFit.monotonic, true);
      assert.equal(matrixLetFit.monotonic, true);
      assert.equal(fractureFit.monotonic, true);

      assert.ok(matrixFit.rmse < 0.05);
      assert.ok(matrixLetFit.rmse < 0.05);
      assert.ok(fractureFit.rmse < 0.05);

      // Matrix has higher curvature exponents & capillary entry pressure than fracture
      assert.ok(matrixFit.nw > fractureFit.nw);
      assert.ok(matrixFit.pcEntryBar > fractureFit.pcEntryBar * 5);

      assert.equal(matrixFit.table.length, 12);
      assert.match(matrixFit.eclipseSwofSnippet, /^SWOF/);

      const gasFit = fitScalCurves(matrixPoints, {
        domain: "matrix",
        system: "gas-oil",
        model: "corey",
      });
      assert.equal(gasFit.monotonic, true);
      assert.match(gasFit.eclipseSwofSnippet, /^SGOF/);
    });
  });

  describe("ES-MDA History Matching", () => {
    it("reduces misfit RMSE against synthetic field history deterministically", () => {
      const truthDeck = parseEclipse(BASE_TEST_DECK_TEXT);
      truthDeck.grid.poro = 0.25;
      truthDeck.grid.permX = 340.0;
      truthDeck.grid.permY = 340.0;

      const truthSim = solveReservoirDepletion(truthDeck, { totalDays: 180, stepDays: 30 });
      const observations: HistoryObservation[] = truthSim.trajectory.map((step) => {
        const p1 = step.wells.find((w) => w.wellName === "P1")!;
        return {
          timeDays: step.timeDays,
          wellName: "P1",
          oilRate: p1.oilRate,
          waterCut: p1.waterCut,
          bhp: p1.bhp,
        };
      });

      // Perturbed prior deck (significantly wrong porosity & permeability)
      const priorDeck = parseEclipse(BASE_TEST_DECK_TEXT);
      priorDeck.grid.poro = 0.13;
      priorDeck.grid.permX = 95.0;
      priorDeck.grid.permY = 95.0;

      const hmParams = [
        { name: "poro", target: "poro" as const, priorMean: 0.13, priorStd: 0.05, min: 0.08, max: 0.35 },
        { name: "permX", target: "permX" as const, priorMean: 95.0, priorStd: 90.0, min: 30.0, max: 600.0 },
        { name: "permY", target: "permY" as const, priorMean: 95.0, priorStd: 90.0, min: 30.0, max: 600.0 },
      ];

      const res1 = runEsMdaHistoryMatch(priorDeck, hmParams, observations, {
        ensembleSize: 20,
        iterations: 4,
        seed: 2026,
        totalDays: 180,
        stepDays: 30,
      });

      const res2 = runEsMdaHistoryMatch(priorDeck, hmParams, observations, {
        ensembleSize: 20,
        iterations: 4,
        seed: 2026,
        totalDays: 180,
        stepDays: 30,
      });

      // Base deck was not mutated
      assert.equal(priorDeck.grid.poro, 0.13);
      assert.equal(priorDeck.grid.permX, 95.0);

      // Strict RMSE improvement & parameter bounds
      assert.ok(res1.finalRmse < res1.initialRmse, `Expected ${res1.finalRmse} < ${res1.initialRmse}`);
      assert.ok(res1.improvementPct > 15.0, `Expected improvementPct > 15%, got ${res1.improvementPct}`);
      assert.equal(res1.matchedTrajectory.length, observations.length);

      assert.ok(res1.calibratedParams.poro! >= 0.08 && res1.calibratedParams.poro! <= 0.35);
      assert.ok(res1.calibratedParams.permX! >= 30.0 && res1.calibratedParams.permX! <= 600.0);
      assert.ok(res1.posteriorStd.poro! >= 0);

      // Seeded determinism
      assert.equal(res1.finalRmse, res2.finalRmse);
      assert.deepEqual(res1.calibratedParams, res2.calibratedParams);
    });
  });

  describe("Latin Hypercube UQ & Tornado Sensitivity", () => {
    it("produces SPE-PRMS P10 >= P50 >= P90 profiles and descending Tornado sensitivities", () => {
      const deck = parseEclipse(BASE_TEST_DECK_TEXT);

      const uqParams = [
        {
          name: "Porosity",
          target: "poro" as const,
          distribution: "TRIANGULAR" as const,
          min: 0.12,
          mode: 0.2,
          max: 0.28,
        },
        {
          name: "PermX",
          target: "permX" as const,
          distribution: "LOGNORMAL" as const,
          min: 50,
          mean: 200,
          stdDev: 80,
          max: 500,
        },
        {
          name: "InitialPressure",
          target: "initialPressure" as const,
          distribution: "NORMAL" as const,
          min: 2800,
          mean: 3500,
          stdDev: 250,
          max: 4200,
        },
        {
          name: "WellIndex",
          target: "wellIndex" as const,
          distribution: "UNIFORM" as const,
          min: 2.0,
          max: 12.0,
        },
      ];

      const res = runReservoirUqAnalysis(deck, uqParams, {
        samples: 24,
        seed: 777,
        days: 180,
        stepDays: 30,
      });

      assert.equal(res.samples, 24);
      assert.equal(res.seed, 777);
      assert.equal(res.profile.length, 6);

      // SPE-PRMS exceedance probability convention: P10 (optimistic) >= P50 >= P90 (conservative)
      assert.ok(res.p10CumOil >= res.p50CumOil);
      assert.ok(res.p50CumOil >= res.p90CumOil);
      assert.ok(res.p10Recovery >= res.p50Recovery);
      assert.ok(res.p50Recovery >= res.p90Recovery);
      assert.ok(res.p90CumOil > 0);

      for (const pt of res.profile) {
        assert.ok(pt.p10OilRate >= pt.p50OilRate);
        assert.ok(pt.p50OilRate >= pt.p90OilRate);
        assert.ok(pt.p10CumOil >= pt.p50CumOil);
        assert.ok(pt.p50CumOil >= pt.p90CumOil);
      }

      // Tornado sorted descending by swingOil
      assert.equal(res.tornado.length, 4);
      for (let i = 1; i < res.tornado.length; i++) {
        assert.ok(res.tornado[i - 1]!.swingOil >= res.tornado[i]!.swingOil);
      }
      for (const entry of res.tornado) {
        assert.ok(entry.rankCorrelation >= -1 && entry.rankCorrelation <= 1);
      }

      // Base deck was not mutated
      assert.equal(deck.grid.poro, 0.2);
      assert.equal(deck.grid.permX, 200.0);

      // Reproducible with same seed
      const resRepeat = runReservoirUqAnalysis(deck, uqParams, {
        samples: 24,
        seed: 777,
        days: 180,
        stepDays: 30,
      });
      assert.equal(res.p50CumOil, resRepeat.p50CumOil);
      assert.deepEqual(res.tornado, resRepeat.tornado);
    });
  });
});

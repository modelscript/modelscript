// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EclipseDeck } from "@modelscript/eclipse";
import { parseEclipse } from "@modelscript/eclipse/parser";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  analyzeProductionSurveillance,
  evaluateWorkoverCandidates,
  screenEorStrategies,
} from "../src/surveillance/index.js";
import type { EconomicsAssumptions, ProductionObservationPoint, WorkoverCandidate } from "../src/types.js";

const BASE_DECK_TEXT = `RUNSPEC
TITLE
  Surveillance & Workover Benchmark Reservoir
/
DIMENS
  4 4 3 /
FIELD
OIL
WATER
GAS
GRID
DX
  48*400.0 /
DY
  48*400.0 /
DZ
  48*40.0 /
PORO
  48*0.20 /
PERMX
  48*180.0 /
PERMY
  48*180.0 /
PERMZ
  48*25.0 /
PROPS
PVTW
  3600.0 1.02 3.0e-6 0.45 0.0 /
ROCK
  3600.0 4.0e-6 /
PVDO
  500.0  1.10 1.4
  3600.0 1.25 1.0 /
SWOF
  0.20 0.00 1.00 0.0
  0.35 0.05 0.60 0.0
  0.50 0.20 0.25 0.0
  0.65 0.45 0.08 0.0
  0.80 0.80 0.00 0.0 /
SOLUTION
PRESSURE
  48*3600.0 /
SWAT
  48*0.32 /
SOIL
  48*0.68 /
SCHEDULE
WELSPECS
  'P1' 'G1' 3 3 7000.0 'OIL' /
  'P2' 'G1' 4 4 7000.0 'OIL' /
  'I1' 'G1' 1 1 7000.0 'WATER' /
/
COMPDAT
  'P1' 3 3 1 3 'OPEN' 1 1.5 0.50 /
  'P2' 4 4 1 3 'OPEN' 1 0.8 0.50 /
  'I1' 1 1 1 3 'OPEN' 1 10.0 0.50 /
/
WCONPROD
  'P1' 'OPEN' 'BHP' 4* 1800.0 /
  'P2' 'OPEN' 'BHP' 4* 1800.0 /
/
WCONINJE
  'I1' 'WATER' 'OPEN' 'RATE' 1800.0 1* 4500.0 /
/
TSTEP
  30 30 30 30 30 30 /
END
`;

function makeDualPorosityDeck(): EclipseDeck {
  const deck = parseEclipse(BASE_DECK_TEXT);
  deck.grid.dualPorosity = true;
  deck.grid.sigma = 0.08;
  deck.grid.permZ = 5.0;
  return deck;
}

describe("@modelscript/reservoir Pillar 2 — Surveillance & Optimization", () => {
  test("detects Chan WOR fracture channeling, gas cusping, pressure divergence, and Hall plugging", () => {
    const times = [30, 60, 90, 120, 150, 180];

    const predicted: ProductionObservationPoint[] = [];
    const observed: ProductionObservationPoint[] = [];

    for (const t of times) {
      // P1 predicted steady low WOR, observed steep fracture-channeling WOR ~ (t/30)^2.2
      predicted.push({
        timeDays: t,
        wellName: "P1",
        oilRate: 600,
        waterRate: 30,
        gasRate: 300,
        bhp: 2400,
      });
      const worChannel = 0.05 * Math.pow(t / 30, 2.2);
      const oilP1 = 600 / (1 + worChannel * 0.4);
      observed.push({
        timeDays: t,
        wellName: "P1",
        oilRate: oilP1,
        waterRate: oilP1 * worChannel,
        gasRate: t >= 150 ? oilP1 * 1.4 : oilP1 * 0.5, // GOR spike > 2.5x predicted at late time
        bhp: t >= 150 ? 1750 : 2380, // >15% BHP divergence at late time
      });

      // P2 matrix coning: WOR rises initially then plateaus gently (shallow slope <= 0.7)
      predicted.push({
        timeDays: t,
        wellName: "P2",
        oilRate: 500,
        waterRate: 120,
        gasRate: 250,
        bhp: 2350,
      });
      const worConing = [0.08, 0.22, 0.34, 0.38, 0.4, 0.41][times.indexOf(t)]!;
      observed.push({
        timeDays: t,
        wellName: "P2",
        oilRate: 480,
        waterRate: 480 * worConing,
        gasRate: 240,
        bhp: 2320,
      });

      // I1 injector: BHP climbs and injection drops -> Hall plugging
      predicted.push({
        timeDays: t,
        wellName: "I1",
        oilRate: 0,
        waterRate: 0,
        gasRate: 0,
        bhp: 3800,
        injectionRate: 1000,
      });
      const factor = t / 30;
      observed.push({
        timeDays: t,
        wellName: "I1",
        oilRate: 0,
        waterRate: 0,
        gasRate: 0,
        bhp: 3800 + 320 * (factor - 1),
        injectionRate: 1000 - 80 * (factor - 1),
      });

      // I2 injector: stable injectivity
      predicted.push({
        timeDays: t,
        wellName: "I2",
        oilRate: 0,
        waterRate: 0,
        gasRate: 0,
        bhp: 3700,
        injectionRate: 900,
      });
      observed.push({
        timeDays: t,
        wellName: "I2",
        oilRate: 0,
        waterRate: 0,
        gasRate: 0,
        bhp: 3710,
        injectionRate: 900,
      });
    }

    const report = analyzeProductionSurveillance(predicted, observed);
    assert.equal(report.wellCount, 4);

    const p1Chan = report.chanDiagnostics.find((d) => d.wellName === "P1");
    assert.ok(p1Chan);
    assert.equal(p1Chan.flowRegime, "fracture-channeling");
    assert.ok(p1Chan.worDerivativeSlope > 0.7);

    const p2Chan = report.chanDiagnostics.find((d) => d.wellName === "P2");
    assert.ok(p2Chan);
    assert.equal(p2Chan.flowRegime, "matrix-coning");
    assert.ok(p2Chan.worDerivativeSlope <= 0.7);

    const i1Hall = report.hallDiagnostics.find((d) => d.wellName === "I1");
    assert.ok(i1Hall);
    assert.equal(i1Hall.injectivityTrend, "plugging");
    assert.ok(i1Hall.hallSlope > 3.8);

    const i2Hall = report.hallDiagnostics.find((d) => d.wellName === "I2");
    assert.ok(i2Hall);
    assert.equal(i2Hall.injectivityTrend, "stable");

    const alertKinds = new Set(report.alerts.map((a) => `${a.wellName}:${a.kind}`));
    assert.ok(alertKinds.has("P1:fracture-water-breakthrough"));
    assert.ok(alertKinds.has("P1:gas-cusping"));
    assert.ok(alertKinds.has("P1:pressure-divergence"));
    assert.ok(alertKinds.has("I1:hall-plugging"));
  });

  test("evaluates and ranks workover candidates by NPV (water shutoff, acidizing, reperforation, unprofitable)", () => {
    const baseDeck = parseEclipse(BASE_DECK_TEXT);
    const originalP1CompletionCount = baseDeck.wells.get("P1")?.completions.length;

    const economics: EconomicsAssumptions = {
      oilPriceUsdPerBbl: 75,
      gasPriceUsdPerMscf: 3.0,
      fixedOpexUsdPerYear: 100_000,
      variableWaterOpexUsdPerBbl: 4.0,
      capexUsd: 200_000,
      royaltyFraction: 0.125,
      taxRate: 0.25,
      discountRate: 0.1,
    };

    const candidates: WorkoverCandidate[] = [
      {
        id: "WO-WSO-P1",
        wellName: "P1",
        kind: "water-shutoff",
        targetLayers: [3],
        capexUsd: 90_000,
      },
      {
        id: "WO-ACID-P2",
        wellName: "P2",
        kind: "acidizing",
        skinAfter: -2.0,
        capexUsd: 65_000,
      },
      {
        id: "WO-REPERF-P1",
        wellName: "P1",
        kind: "reperforation",
        capexUsd: 80_000,
      },
      {
        id: "WO-GSO-EXPENSIVE",
        wellName: "P2",
        kind: "gas-shutoff",
        targetLayers: [1],
        capexUsd: 15_000_000,
      },
    ];

    const evals = evaluateWorkoverCandidates(baseDeck, candidates, economics, {
      totalDays: 365,
      stepDays: 30,
    });

    assert.equal(evals.length, 4);
    // Base deck must remain unmutated
    assert.equal(baseDeck.wells.get("P1")?.completions.length, originalP1CompletionCount);

    // Sorted descending by NPV
    for (let i = 0; i < evals.length - 1; i++) {
      assert.ok(evals[i]!.npvUsd >= evals[i + 1]!.npvUsd);
    }

    const wso = evals.find((e) => e.candidateId === "WO-WSO-P1");
    assert.ok(wso);
    assert.ok(wso.waterCutDelta < 0, `Expected water cut drop, got ${wso.waterCutDelta}`);
    assert.ok(wso.incrementalOilBbl > 0, `Expected incremental oil, got ${wso.incrementalOilBbl}`);
    assert.equal(wso.recommended, wso.npvUsd > 0);

    const acid = evals.find((e) => e.candidateId === "WO-ACID-P2");
    assert.ok(acid);
    assert.ok(acid.incrementalOilBbl > 0);
    assert.ok(acid.npvUsd > 0);
    assert.equal(acid.recommended, true);
    assert.ok(Number.isFinite(acid.paybackDays) && acid.paybackDays > 0);

    const expensive = evals.find((e) => e.candidateId === "WO-GSO-EXPENSIVE");
    assert.ok(expensive);
    assert.ok(expensive.npvUsd < 0);
    assert.equal(expensive.recommended, false);
  });

  test("screens EOR strategies including WAG optimization and fracture-bypass tracking", () => {
    const dualDeck = makeDualPorosityDeck();
    const economics: EconomicsAssumptions = {
      oilPriceUsdPerBbl: 75,
      gasPriceUsdPerMscf: 3.0,
      fixedOpexUsdPerYear: 120_000,
      variableWaterOpexUsdPerBbl: 3.0,
      capexUsd: 150_000,
      royaltyFraction: 0.125,
      taxRate: 0.25,
      discountRate: 0.1,
    };

    const results = screenEorStrategies(dualDeck, economics, {
      totalDays: 540,
      stepDays: 30,
      wagRatios: [0.5, 1.0, 2.0],
    });

    assert.equal(results.length, 4);
    const strategies = new Set(results.map((r) => r.strategy));
    assert.deepEqual(strategies, new Set(["waterflood", "miscible-co2", "wag", "thermal-steam"]));

    // Ranks 1..4 sorted by npvUsd descending
    for (let i = 0; i < results.length; i++) {
      assert.equal(results[i]!.rank, i + 1);
      if (i > 0) {
        assert.ok(results[i - 1]!.npvUsd >= results[i]!.npvUsd);
      }
      assert.ok(results[i]!.recoveryFactor > 0 && results[i]!.recoveryFactor <= 1);
      assert.ok(results[i]!.sweepEfficiency > 0 && results[i]!.sweepEfficiency <= 1);
      assert.ok(results[i]!.cumulativeOilBbl > 0);
    }

    const wf = results.find((r) => r.strategy === "waterflood")!;
    const co2 = results.find((r) => r.strategy === "miscible-co2")!;
    const wag = results.find((r) => r.strategy === "wag")!;
    const steam = results.find((r) => r.strategy === "thermal-steam")!;

    assert.ok(wag.wagRatio !== undefined && [0.5, 1.0, 2.0].includes(wag.wagRatio));
    // In dual-porosity light oil, WAG & CO2 improve fracture bypass over pure waterflood and steam
    assert.ok(wag.fractureBypassRatio < wf.fractureBypassRatio);
    assert.ok(wag.fractureBypassRatio < steam.fractureBypassRatio);
    assert.ok(co2.fractureBypassRatio < wf.fractureBypassRatio);
    assert.ok(wag.sweepEfficiency > wf.sweepEfficiency);
  });
});

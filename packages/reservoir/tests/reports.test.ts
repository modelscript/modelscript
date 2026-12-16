// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { verify } from "node:crypto";
import { describe, it } from "node:test";
import {
  computeProbabilisticForecastEconomics,
  generateAnnualRmp,
  generateFdpReport,
  generateSpePrmsReservesAudit,
  verifySpePrmsReservesSignature,
} from "../src/reports/index.js";
import type {
  ArtificialLiftDesign,
  EconomicsAssumptions,
  EorStrategyResult,
  InfillPlacementResult,
  NetworkBottleneckReport,
  ProbabilisticStepPoint,
  SurveillanceReport,
  TornadoSensitivityEntry,
  UpscaledDualPorosityGrid,
} from "../src/types.js";

function buildDeclineProfile(): ProbabilisticStepPoint[] {
  const points: ProbabilisticStepPoint[] = [];
  let p10Cum = 0;
  let p50Cum = 0;
  let p90Cum = 0;

  // 5-year quarterly profile with exponential decline & rising water cut
  for (let day = 0; day <= 1825; day += 91.25) {
    const t = Math.round(day);
    const years = t / 365;
    const p10Rate = 4000 * Math.exp(-0.22 * years);
    const p50Rate = 2800 * Math.exp(-0.3 * years);
    const p90Rate = 1800 * Math.exp(-0.42 * years);
    const wc = Math.min(0.85, 0.05 + 0.14 * years);
    const pres = Math.max(1800, 4200 - 380 * years);

    if (t > 0) {
      p10Cum += p10Rate * 91.25;
      p50Cum += p50Rate * 91.25;
      p90Cum += p90Rate * 91.25;
    }

    points.push({
      timeDays: t,
      p10OilRate: p10Rate,
      p50OilRate: p50Rate,
      p90OilRate: p90Rate,
      p10CumOil: p10Cum,
      p50CumOil: p50Cum,
      p90CumOil: p90Cum,
      p50WaterCut: wc,
      p50Pressure: pres,
    });
  }
  return points;
}

const DEFAULT_ECON: EconomicsAssumptions = {
  oilPriceUsdPerBbl: 75,
  fixedOpexUsdPerYear: 4_500_000,
  variableWaterOpexUsdPerBbl: 2.5,
  capexUsd: 45_000_000,
  royaltyFraction: 0.125,
  taxRate: 0.3,
  discountRate: 0.1,
  economicLimitBpd: 500,
};

describe("Pillar 4 — Auditable Deliverables & Reports", () => {
  it("computes P10/P50/P90 discounted economics with ELR truncation, IRR, and breakeven", () => {
    const profile = buildDeclineProfile();
    const report = computeProbabilisticForecastEconomics(profile, DEFAULT_ECON);

    // P10 >= P50 >= P90 recovery and NPV ordering
    assert.ok(report.p10.recoverableOilBbl > report.p50.recoverableOilBbl);
    assert.ok(report.p50.recoverableOilBbl > report.p90.recoverableOilBbl);
    assert.ok(report.p10.npvUsd > report.p50.npvUsd);
    assert.ok(report.p50.npvUsd > report.p90.npvUsd);

    // P90 hits 500 bpd economic limit before 1825 days: 1800*exp(-0.42*y) = 500 -> y ≈ 3.05 yrs ≈ 1113 days
    assert.ok(report.p90.economicLimitDay < 1825);
    assert.ok(report.p90.economicLimitDay > 950 && report.p90.economicLimitDay < 1250);

    // P10 stays above 500 bpd through day 1825 (4000*exp(-0.22*5) ≈ 1331 bpd)
    assert.equal(report.p10.economicLimitDay, 1825);

    // Year-0 cashflow equals -capexUsd, and discounted cashflow sum matches npvUsd
    assert.equal(report.p50.cashflows[0]?.year, 0);
    assert.equal(report.p50.cashflows[0]?.netCashflowUsd, -DEFAULT_ECON.capexUsd);
    const sumDiscounted = report.p50.cashflows.reduce((acc, c) => acc + c.discountedCashflowUsd, 0);
    assert.ok(Math.abs(sumDiscounted - report.p50.npvUsd) < 1e-4);

    // IRR is positive and finite for profitable cases; breakeven price yields ~0 NPV
    assert.ok(Number.isFinite(report.p50.irr) && report.p50.irr > 0.1);
    assert.ok(report.p50.breakevenOilPriceUsd > 0 && report.p50.breakevenOilPriceUsd < DEFAULT_ECON.oilPriceUsdPerBbl);

    const breakevenCheck = computeProbabilisticForecastEconomics(profile, {
      ...DEFAULT_ECON,
      oilPriceUsdPerBbl: report.p50.breakevenOilPriceUsd,
    });
    assert.ok(Math.abs(breakevenCheck.p50.npvUsd) < 500);
  });

  it("generates SPE-PRMS 1P/2P/3P reserves with monotonicity and verifiable Ed25519 signature", () => {
    const profile = buildDeclineProfile();
    const economicsReport = computeProbabilisticForecastEconomics(profile, DEFAULT_ECON);
    const modelSourceText = [
      "RUNSPEC",
      "TITLE",
      "  VacaMuerta Fractured Carbonate Sector",
      "OIL",
      "WATER",
      "DUALPORO",
    ].join("\n");

    const reserves = generateSpePrmsReservesAudit({
      fieldTitle: "Alpha Fractured Field",
      standard: "SPE-PRMS",
      stoiipBbl: 35_000_000,
      economicsReport,
      modelSourceText,
      seed: 1337,
      historyMatchRmse: 0.042,
    });

    assert.equal(reserves.standard, "SPE-PRMS");
    assert.ok(reserves.proved1PBbl > 0);
    assert.ok(reserves.proved1PBbl <= reserves.provedPlusProbable2PBbl);
    assert.ok(reserves.provedPlusProbable2PBbl <= reserves.provedProbablePossible3PBbl);
    assert.ok(
      Math.abs(reserves.proved1PBbl + reserves.probable2PIncrementalBbl - reserves.provedPlusProbable2PBbl) < 1e-6,
    );
    assert.ok(
      Math.abs(
        reserves.provedPlusProbable2PBbl + reserves.possible3PIncrementalBbl - reserves.provedProbablePossible3PBbl,
      ) < 1e-6,
    );

    // Direct node:crypto verify() check and helper check
    const verifiedDirect = verify(
      null,
      Buffer.from(reserves.provenance.modelHashSha256),
      reserves.provenance.publicKeyPem,
      Buffer.from(reserves.provenance.ed25519SignatureHex, "hex"),
    );
    assert.equal(verifiedDirect, true);
    assert.equal(verifySpePrmsReservesSignature(reserves), true);

    // Tampering with modelHashSha256 invalidates Ed25519 verification
    const tampered = {
      ...reserves,
      provenance: {
        ...reserves.provenance,
        modelHashSha256: reserves.provenance.modelHashSha256.replace(/^./, (c) => (c === "a" ? "b" : "a")),
      },
    };
    assert.equal(verifySpePrmsReservesSignature(tampered), false);
    assert.match(reserves.markdownSummary, /SPE-PRMS Reserves Audit/);
    assert.match(reserves.markdownSummary, /1P \(Proved\)/);
  });

  it("generates executive FDP Markdown & styled HTML covering all subsurface-to-surface disciplines", () => {
    const profile = buildDeclineProfile();
    const economics = computeProbabilisticForecastEconomics(profile, DEFAULT_ECON);
    const reserves = generateSpePrmsReservesAudit({
      fieldTitle: "Alpha Fractured Field",
      stoiipBbl: 35_000_000,
      economicsReport: economics,
      modelSourceText: "DUALPORO\nSIGMAV\n 0.08 /",
    });

    const upscaledGrid: UpscaledDualPorosityGrid = {
      nx: 10,
      ny: 10,
      nz: 4,
      formulation: "kazemi",
      avgFracturePoro: 0.018,
      avgPermFxMd: 145.5,
      avgPermFyMd: 92.3,
      avgPermFzMd: 24.1,
      avgSigma: 0.0825,
      dominantStrikeDeg: 42,
      cells: [],
      eclipseSnippet: "PERMX ...",
      cmgSnippet: "*PERMI ...",
    };

    const infillOptions: InfillPlacementResult[] = [
      {
        wellName: "INFILL-HZ-1",
        kind: "horizontal",
        azimuthDeg: 132,
        fractureIntersectionAngleDeg: 90,
        completedCells: 18,
        incrementalOilBbl: 1_250_000,
        npvUsd: 24_500_000,
        comdatSnippet: "COMPDAT ...",
        rank: 1,
      },
    ];

    const liftDesigns: ArtificialLiftDesign[] = [
      {
        wellName: "PROD-1",
        naturalFlowPossible: false,
        liftOnsetYear: 2,
        recommendedMethod: "esp",
        espDesign: {
          totalDynamicHeadFt: 5400,
          stages: 68,
          hydraulicKw: 112,
          shaftKw: 148,
          pumpIntakePressurePsi: 920,
        },
        vfpprodSnippet: "VFPPROD ...",
      },
    ];

    const bottlenecks: NetworkBottleneckReport = {
      converged: true,
      maxNodalResidual: 0.0021,
      totalOilRateBpd: 4850,
      bottleneckConnections: [
        {
          name: "FLOWLINE-A",
          fromNode: "MANIFOLD-1",
          toNode: "SEP-1",
          pressureDropPsi: 84.2,
          flowRateBpd: 4850,
          utilizationRatio: 0.94,
        },
      ],
      upliftPotentialBpd: 420,
    };

    const eorOptions: EorStrategyResult[] = [
      {
        strategy: "wag",
        wagRatio: 1.0,
        cumulativeOilBbl: 5_400_000,
        recoveryFactor: 0.31,
        sweepEfficiency: 0.68,
        fractureBypassRatio: 0.14,
        capexUsd: 18_000_000,
        npvUsd: 38_000_000,
        rank: 1,
      },
    ];

    const fdp = generateFdpReport({
      fieldTitle: "Alpha Fractured Field",
      upscaledGrid,
      infillOptions,
      liftDesigns,
      bottlenecks,
      eorOptions,
      reserves,
      economics,
    });

    assert.match(fdp.title, /Alpha Fractured Field/);
    assert.equal(fdp.recommendedCapexUsd, DEFAULT_ECON.capexUsd);
    assert.equal(fdp.expectedTwoPNpvUsd, reserves.twoPNpvUsd);
    assert.match(fdp.markdown, /Subsurface & DFN Characterization/);
    assert.match(fdp.markdown, /INFILL-HZ-1/);
    assert.match(fdp.markdown, /FLOWLINE-A/);
    assert.match(fdp.markdown, /CapEx Justification/);
    assert.match(fdp.html, /<!DOCTYPE html>/);
    assert.match(fdp.html, /<style>/);
    assert.match(fdp.html, /P10 \/ P50 \/ P90 Economics/);
  });

  it("prioritizes Q1-Q4 VoI-driven Annual RMP activities from tornado sensitivities and surveillance", () => {
    const sensitivities: TornadoSensitivityEntry[] = [
      {
        parameter: "sigma",
        lowOutcomeOil: 2_400_000,
        baseOutcomeOil: 3_100_000,
        highOutcomeOil: 4_100_000,
        swingOil: 1_700_000,
        rankCorrelation: 0.84,
      },
      {
        parameter: "poro",
        lowOutcomeOil: 2_600_000,
        baseOutcomeOil: 3_100_000,
        highOutcomeOil: 3_750_000,
        swingOil: 1_150_000,
        rankCorrelation: 0.72,
      },
      {
        parameter: "eosGor",
        lowOutcomeOil: 2_850_000,
        baseOutcomeOil: 3_100_000,
        highOutcomeOil: 3_420_000,
        swingOil: 570_000,
        rankCorrelation: 0.51,
      },
      {
        parameter: "initialPressure",
        lowOutcomeOil: 2_950_000,
        baseOutcomeOil: 3_100_000,
        highOutcomeOil: 3_300_000,
        swingOil: 350_000,
        rankCorrelation: 0.4,
      },
    ];

    const surveillance: SurveillanceReport = {
      wellCount: 2,
      chanDiagnostics: [
        {
          wellName: "PROD-2",
          latestWor: 4.8,
          worDerivativeSlope: 1.35,
          flowRegime: "fracture-channeling",
        },
      ],
      hallDiagnostics: [],
      alerts: [
        {
          severity: "critical",
          kind: "fracture-water-breakthrough",
          wellName: "PROD-2",
          timeDays: 420,
          metricValue: 4.8,
          message: "Rapid WOR escalation across fracture corridor",
        },
      ],
    };

    const rmp = generateAnnualRmp({
      year: 2027,
      fieldTitle: "Alpha Fractured Field",
      sensitivities,
      surveillance,
      targetWells: ["PROD-1", "PROD-2"],
    });

    assert.equal(rmp.year, 2027);
    assert.ok(rmp.activities.length >= 4);
    const activityKinds = new Set(rmp.activities.map((a) => a.activity));
    assert.ok(activityKinds.has("PTA-Buildup"));
    assert.ok(activityKinds.has("PLT"));
    assert.ok(activityKinds.has("Tracers"));
    assert.ok(activityKinds.has("PVT-Sampling"));
    assert.ok(activityKinds.has("BHP-Gauge-Survey"));

    // Sorted descending by priorityScore
    for (let i = 1; i < rmp.activities.length; i++) {
      assert.ok(rmp.activities[i - 1]!.priorityScore >= rmp.activities[i]!.priorityScore);
    }

    const expectedBudget = rmp.activities.reduce((acc, a) => acc + a.estimatedCostUsd, 0);
    assert.equal(rmp.totalBudgetUsd, expectedBudget);
    assert.match(rmp.markdown, /Q1–Q4 Value-of-Information Schedule/);
    assert.match(rmp.markdown, /PROD-2/);
  });
});

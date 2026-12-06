// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createReferenceTi64BracketPlan,
  createWorkpieceState,
  distillUmpSurrogate,
  executeUmp,
  optimizeUmpParameters,
  REFERENCE_MATERIALS,
  REFERENCE_TOOLS,
  REFERENCE_UMPS,
  runProcessPlanUq,
  verifyProcessPlanSafety,
} from "../src/index.js";

function makeSampleWorkpiece() {
  return createWorkpieceState({
    id: "wp-analysis-1",
    partNumber: "BRK-300",
    revision: "A",
    geometry: {
      format: "step",
      uri: "cad://bracket.step",
      volumeMm3: 44500,
      massKg: 0.197,
    },
    materialState: {
      materialPackage: REFERENCE_MATERIALS.ti6Al4V.name,
      alloyOrGrade: "Ti-6Al-4V",
      temperatureK: 293.15,
    },
    features: [
      {
        featureId: "bore_main",
        qifCharacteristicId: "QIF-301",
        nominalMm: 16.0,
        tolerancePlusMm: 0.025,
        toleranceMinusMm: 0.025,
        predictedValueMm: 16.1,
      },
    ],
  });
}

describe("@modelscript/manufacturing optimization, UQ, distillation & verification", () => {
  it("computes a non-dominated Pareto front for CNC milling parameters", () => {
    const res = optimizeUmpParameters({
      binding: {
        ump: REFERENCE_UMPS.cnc3AxisMilling,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
      },
      workpiece: makeSampleWorkpiece(),
      fidelity: "L0-dae",
      bounds: [
        { name: "spindleRpm", min: 3000, max: 7500, steps: 4 },
        { name: "feedMmMin", min: 350, max: 900, steps: 4 },
      ],
      objectives: ["cycleTimeSec", "energyKwh", "surfaceRoughnessRaUm"],
    });

    assert.equal(res.evaluatedCount, 16);
    assert.ok(res.paretoFront.length >= 1);
    assert.ok(res.bestByObjective["cycleTimeSec"]);
    assert.ok(res.bestByObjective["energyKwh"]);
    assert.ok(res.bestByObjective["surfaceRoughnessRaUm"]);
    for (const candidate of res.paretoFront) {
      assert.equal(candidate.dominated, false);
      assert.equal(candidate.inSpec, true);
    }
  });

  it("runs deterministic Monte Carlo UQ across the 4-stage bracket process plan", () => {
    const plan = createReferenceTi64BracketPlan("L1-cosim");
    const uq1 = runProcessPlanUq(plan, makeSampleWorkpiece(), {
      samples: 25,
      seed: 1234,
      fidelity: "L1-cosim",
      distributions: [
        { nodeId: "op-10-lpbf", parameter: "laserPowerW", mean: 280, std: 10, min: 250, max: 310 },
        { nodeId: "op-30-finish-cnc", parameter: "feedMmMin", mean: 600, std: 25, min: 500, max: 700 },
      ],
    });
    const uq2 = runProcessPlanUq(plan, makeSampleWorkpiece(), {
      samples: 25,
      seed: 1234,
      fidelity: "L1-cosim",
      distributions: [
        { nodeId: "op-10-lpbf", parameter: "laserPowerW", mean: 280, std: 10, min: 250, max: 310 },
        { nodeId: "op-30-finish-cnc", parameter: "feedMmMin", mean: 600, std: 25, min: 500, max: 700 },
      ],
    });

    assert.deepEqual(uq1, uq2);
    assert.equal(uq1.samples, 25);
    assert.ok(uq1.yieldRate >= 0 && uq1.yieldRate <= 1);
    assert.ok(uq1.kpiMean.energyKwh > 0);
    assert.equal(uq1.featureStats.length, 1);
    assert.ok((uq1.featureStats[0]?.cp ?? 0) > 0);
    assert.ok((uq1.featureStats[0]?.cpk ?? 0) > 0);
  });

  it("distills L1 physics into L3 SurrogateModelWeights with high R^2 and evaluates via L3SurrogateAdapter", () => {
    const binding = {
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
      tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
    };
    const wp = makeSampleWorkpiece();

    const distilled = distillUmpSurrogate({
      binding,
      workpiece: wp,
      sourceFidelity: "L1-cosim",
      bounds: [
        { name: "spindleRpm", min: 3500, max: 6500, steps: 4 },
        { name: "feedMmMin", min: 400, max: 800, steps: 4 },
      ],
      outputs: ["cycleTimeSec", "energyKwh"],
    });

    assert.equal(distilled.sampleCount, 16);
    assert.ok((distilled.metrics["cycleTimeSec"]?.r2 ?? 0) > 0.85);
    assert.ok((distilled.metrics["energyKwh"]?.r2 ?? 0) > 0.85);

    const l3Res = executeUmp({
      stepId: "l3-distilled",
      binding,
      workpiece: wp,
      fidelity: "L3-surrogate",
      parameters: { spindleRpm: 5000, feedMmMin: 600 },
      surrogateWeights: distilled.weights,
    });
    assert.equal(l3Res.fidelityUsed, "L3-surrogate");
    assert.ok((l3Res.uncertaintyBounds?.["energyKwh"]?.mean ?? 0) > 0);
    assert.ok((l3Res.uncertaintyBounds?.["cycleTimeSec"]?.mean ?? 0) > 0);
  });

  it("verifies safety invariants and produces counterexamples when limits are violated", () => {
    const plan = createReferenceTi64BracketPlan("L1-cosim");
    const wp = makeSampleWorkpiece();

    const passReport = verifyProcessPlanSafety(plan, wp, undefined, { fidelity: "L1-cosim" });
    assert.equal(passReport.passed, true);
    assert.ok(passReport.checks.every((c) => c.passed));

    const strictReport = verifyProcessPlanSafety(
      plan,
      wp,
      [
        {
          id: "INV-TIGHT-STRESS",
          description: "Residual stress must remain below 5 MPa",
          metric: "maxResidualStressMpa",
          limit: 5,
        },
      ],
      { fidelity: "L1-cosim" },
    );
    assert.equal(strictReport.passed, false);
    assert.equal(strictReport.checks[0]?.passed, false);
    assert.ok(strictReport.checks[0]?.counterexampleStepId);
    assert.ok((strictReport.safetyMargins["INV-TIGHT-STRESS"] ?? 0) < 0);
  });
});

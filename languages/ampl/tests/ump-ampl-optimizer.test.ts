// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  applyOptimizedParametersToProgram,
  generateToolBatchingMilpAmpl,
  generateUmpProcessOptimizationAmpl,
  instantiateAmpl,
  lintAmpl,
  parseAmplData,
  parseAmplModelWithDiagnostics,
  solveAmpl,
  type AstmE3012UmpLike,
  type MachiningProgramLike,
} from "../src/index.js";

function splitModAndDat(amplText: string): { modText: string; datText: string } {
  const match = /(?:^|\r?\n)\s*data\s*;\s*(?:\r?\n|$)/i.exec(amplText);
  assert.ok(match && match.index !== undefined, "Expected inline `data;` separator in generated AMPL");
  return {
    modText: amplText.slice(0, match.index).trim(),
    datText: amplText.slice(match.index + match[0].length).trim(),
  };
}

function makeSampleUmp(): AstmE3012UmpLike {
  return {
    standard: "ASTM E3012-20",
    programName: "BracketPocketSample",
    format: "gcode",
    material: {
      id: "6061-T6",
      name: "Aluminum 6061-T6",
      densityKgPerM3: 2700,
      specificCuttingEnergyJPerMm3: 1.15,
      embodiedCo2KgPerKg: 8.2,
      rawStockCostUsdPerKg: 6.5,
      taylorC: 420,
      taylorN: 0.35,
    },
    inputs: {
      stockVolumeMm3: 200000,
      stockMassKg: 0.54,
      stockEmbodiedCo2Kg: 4.428,
      electricalEnergyKwh: 0.125,
      coolantVolumeL: 0.24,
      toolCount: 3,
    },
    ppi: {
      segmentCount: 48,
      cutSegmentCount: 36,
      rapidSegmentCount: 8,
      plungeSegmentCount: 4,
      toolIds: [1, 2, 3],
    },
    transformations: {
      peakMrrCm3Min: 42.5,
      avgMrrCm3Min: 28.1,
      peakCuttingPowerKw: 1.85,
      peakCuttingForceN: 245,
      peakSpindleTorqueNm: 1.92,
      estimatedRaUm: 1.45,
      maxToolWearFraction: 0.018,
    },
    outputs: {
      cycleTimeSec: 124.5,
      cuttingTimeSec: 108.0,
      rapidTimeSec: 16.5,
      totalEnergyKwh: 0.125,
      activeCuttingEnergyKwh: 0.065,
      idleAndSpindleEnergyKwh: 0.06,
      scope2Co2Kg: 0.04825,
      swarfVolumeMm3: 48000,
      swarfMassKg: 0.1296,
      finalPartMassKg: 0.4104,
      removedVolumePct: 24.0,
      buyToFlyRatio: 1.316,
      unitCostUsd: 6.85,
      energyCostUsd: 0.02,
      machineCostUsd: 2.94,
      toolWearCostUsd: 0.38,
      materialCostUsd: 3.51,
      coolantCostUsd: 0.0014,
    },
    operations: [
      {
        opLabel: "Face Mill Top",
        toolId: 1,
        toolDiameterMm: 25,
        cycleTimeSec: 32.0,
        cutTimeSec: 28.0,
        energyKwh: 0.042,
        co2Kg: 0.0162,
        removedVolumeMm3: 18000,
        peakCuttingForceN: 210,
        peakSpindleTorqueNm: 1.92,
        toolWearFraction: 0.006,
        surfaceRoughnessRaUm: 1.2,
      },
      {
        opLabel: "Rough Pocket",
        toolId: 2,
        toolDiameterMm: 10,
        cycleTimeSec: 62.5,
        cutTimeSec: 55.0,
        energyKwh: 0.061,
        co2Kg: 0.0235,
        removedVolumeMm3: 28000,
        peakCuttingForceN: 245,
        peakSpindleTorqueNm: 1.45,
        toolWearFraction: 0.012,
        surfaceRoughnessRaUm: 1.8,
      },
      {
        opLabel: "Finish Profile",
        toolId: 3,
        toolDiameterMm: 6,
        cycleTimeSec: 30.0,
        cutTimeSec: 25.0,
        energyKwh: 0.022,
        co2Kg: 0.0085,
        removedVolumeMm3: 2000,
        peakCuttingForceN: 85,
        peakSpindleTorqueNm: 0.41,
        toolWearFraction: 0.003,
        surfaceRoughnessRaUm: 0.8,
      },
    ],
  };
}

function makeSampleProgram(): MachiningProgramLike {
  return {
    name: "MultiToolPart",
    format: "gcode",
    units: "mm",
    stock: { min: [0, 0, -20], max: [100, 80, 0], material: "6061-T6" },
    tools: {
      1: { id: 1, name: "T1 Face", type: "face", diameter: 25, fluteLength: 15 },
      2: { id: 2, name: "T2 Flat Rough", type: "flat", diameter: 10, fluteLength: 25 },
      3: { id: 3, name: "T3 Flat Rough B", type: "flat", diameter: 8, fluteLength: 25 },
      4: { id: 4, name: "T4 Ball Finish", type: "ball", diameter: 6, fluteLength: 20 },
      5: { id: 5, name: "T5 Drill", type: "drill", diameter: 5, fluteLength: 30 },
    },
    segments: [
      { kind: "rapid", start: [0, 0, 10], end: [5, 5, 5], toolId: 1, opLabel: "Facing" },
      {
        kind: "cut",
        start: [5, 5, -1],
        end: [95, 5, -1],
        toolId: 1,
        feedRate: 1200,
        spindleRpm: 4500,
        opLabel: "Facing",
      },
      {
        kind: "cut",
        start: [10, 10, -5],
        end: [50, 10, -5],
        toolId: 2,
        feedRate: 800,
        spindleRpm: 8000,
        opLabel: "Rough Pocket 1",
      },
      {
        kind: "cut",
        start: [15, 30, -5],
        end: [60, 30, -5],
        toolId: 3,
        feedRate: 700,
        spindleRpm: 9000,
        opLabel: "Rough Slot",
      },
      {
        kind: "cut",
        start: [10, 50, -5],
        end: [50, 50, -5],
        toolId: 2,
        feedRate: 800,
        spindleRpm: 8000,
        opLabel: "Rough Pocket 2",
      },
      {
        kind: "cut",
        start: [10, 10, -6],
        end: [50, 10, -6],
        toolId: 4,
        feedRate: 600,
        spindleRpm: 12000,
        opLabel: "Finish Contour",
      },
      {
        kind: "plunge",
        start: [20, 20, 2],
        end: [20, 20, -15],
        toolId: 5,
        feedRate: 250,
        spindleRpm: 3500,
        opLabel: "Drill Holes",
      },
    ],
  };
}

test("generateUmpProcessOptimizationAmpl emits valid, parseable, instantiable AMPL NLP", () => {
  const ump = makeSampleUmp();
  const ampl = generateUmpProcessOptimizationAmpl(ump, {
    costWeight: 2.0,
    co2Weight: 15.0,
    timeWeight: 0.1,
    maxRaUm: 2.5,
    maxPowerKw: 12.0,
    maxWearFraction: 0.5,
  });

  assert.ok(ampl.includes("var S {op in OPS}"));
  assert.ok(ampl.includes("var F {op in OPS}"));
  assert.ok(ampl.includes("subject to MachinePowerLimit"));
  assert.ok(ampl.includes("subject to SurfaceRoughnessLimit"));
  assert.ok(ampl.includes("subject to TaylorToolLifeLimit"));
  assert.ok(ampl.includes("minimize WeightedUmpObjective"));
  assert.ok(ampl.includes("param w_cost default 2.0000;"));
  assert.ok(ampl.includes("param max_ra_um default 2.5000;"));

  const { modText, datText } = splitModAndDat(ampl);
  const { model, errors } = parseAmplModelWithDiagnostics(modText);
  assert.deepStrictEqual(errors, []);
  const data = parseAmplData(datText);

  assert.strictEqual(data.sets.get("OPS")?.length, 3);
  const diags = lintAmpl(model, data);
  const errDiags = diags.filter((d) => d.severity === "error");
  assert.deepStrictEqual(errDiags, []);

  const problem = instantiateAmpl(model, data);
  assert.strictEqual(problem.problemClass, "NLP");
  assert.strictEqual(problem.variables.length, 6); // S[op], F[op] for 3 ops
  assert.strictEqual(problem.constraints.length, 9); // 3 limits x 3 ops
});

test("generateToolBatchingMilpAmpl emits valid MILP that minimizes tool changes and respects precedence", async () => {
  const prog = makeSampleProgram();
  const ampl = generateToolBatchingMilpAmpl(prog);

  assert.ok(ampl.includes("set PRECEDENCE dimen 2;"));
  assert.ok(ampl.includes("minimize TotalToolChanges:"));
  assert.ok(ampl.includes("subject to PrecedenceOrder"));

  const { modText, datText } = splitModAndDat(ampl);
  const { model, errors } = parseAmplModelWithDiagnostics(modText);
  assert.deepStrictEqual(errors, []);
  const data = parseAmplData(datText);

  const diags = lintAmpl(model, data);
  assert.deepStrictEqual(
    diags.filter((d) => d.severity === "error"),
    [],
  );

  const problem = instantiateAmpl(model, data);
  assert.strictEqual(problem.problemClass, "MILP");

  const result = await solveAmpl(problem, { solver: "cbc" });
  assert.strictEqual(result.status, "OPTIMAL");
  // Original order has 6 blocks (T1, T2, T3, T2, T4, T5) => 5 tool changes;
  // Batching Rough Pocket 1 & Rough Pocket 2 (both T2) reduces tool changes to 4!
  assert.ok(result.objectiveValue <= 4.01, `Expected <= 4 tool changes after batching, got ${result.objectiveValue}`);
});

test("applyOptimizedParametersToProgram scales feed/speed per toolId and batches by tool preserving rough->finish->drill order", () => {
  const prog = makeSampleProgram();
  const originalSnapshot = JSON.stringify(prog);

  const updated = applyOptimizedParametersToProgram(prog, {
    1: { feedMultiplier: 1.2, speedMultiplier: 1.1, reorderByTool: true },
    2: { feedMultiplier: 1.5, speedMultiplier: 0.9 },
  });

  // Does not mutate input program
  assert.strictEqual(JSON.stringify(prog), originalSnapshot);

  // Rapid move retains undefined feedRate/spindleRpm
  const firstSeg = updated.segments[0]!;
  assert.strictEqual(firstSeg.kind, "rapid");
  assert.strictEqual(firstSeg.feedRate, undefined);

  // Facing cut scaled by 1.2x feed, 1.1x rpm
  const faceCut = updated.segments.find((s) => s.opLabel === "Facing" && s.kind === "cut")!;
  assert.strictEqual(faceCut.feedRate, 1440);
  assert.strictEqual(faceCut.spindleRpm, 4950);

  // Tool 2 roughing cuts scaled by 1.5x feed, 0.9x rpm and batched contiguously!
  const toolSequence = updated.segments.map((s) => s.toolId);
  // Expect Facing (T1, T1), then Roughing batched (T2, T2, T3), then Finish (T4), then Drill (T5)
  assert.deepStrictEqual(toolSequence, [1, 1, 2, 2, 3, 4, 5]);

  const roughT2 = updated.segments.filter((s) => s.toolId === 2);
  assert.strictEqual(roughT2[0]!.feedRate, 1200);
  assert.strictEqual(roughT2[0]!.spindleRpm, 7200);

  // Verify phase order: Facing -> Rough -> Finish -> Drill
  const labels = updated.segments.map((s) => s.opLabel);
  const idxFace = labels.indexOf("Facing");
  const idxRough = labels.indexOf("Rough Pocket 1");
  const idxFinish = labels.indexOf("Finish Contour");
  const idxDrill = labels.indexOf("Drill Holes");
  assert.ok(idxFace < idxRough && idxRough < idxFinish && idxFinish < idxDrill);
});

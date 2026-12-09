// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  computeMachinedDeviationField,
  generateQifInspectionPlanFromUmp,
  lintQifDocument,
  parseQif,
  type AstmE3012UmpLike,
} from "../src/index.js";

function makeSampleUmp(): AstmE3012UmpLike {
  return {
    standard: "ASTM E3012-20",
    programName: "PocketPlate_01",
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
      stockVolumeMm3: 160000,
      stockMassKg: 0.432,
      stockEmbodiedCo2Kg: 3.5424,
      electricalEnergyKwh: 0.08,
      coolantVolumeL: 0.15,
      toolCount: 2,
    },
    ppi: {
      segmentCount: 24,
      cutSegmentCount: 18,
      rapidSegmentCount: 4,
      plungeSegmentCount: 2,
      toolIds: [1, 2],
    },
    transformations: {
      peakMrrCm3Min: 35.0,
      avgMrrCm3Min: 22.0,
      peakCuttingPowerKw: 1.4,
      peakCuttingForceN: 190,
      peakSpindleTorqueNm: 1.2,
      estimatedRaUm: 1.1,
      maxToolWearFraction: 0.012,
    },
    outputs: {
      cycleTimeSec: 75.0,
      cuttingTimeSec: 65.0,
      rapidTimeSec: 10.0,
      totalEnergyKwh: 0.08,
      activeCuttingEnergyKwh: 0.045,
      idleAndSpindleEnergyKwh: 0.035,
      scope2Co2Kg: 0.03088,
      swarfVolumeMm3: 32000,
      swarfMassKg: 0.0864,
      finalPartMassKg: 0.3456,
      removedVolumePct: 20.0,
      buyToFlyRatio: 1.25,
      unitCostUsd: 4.85,
      energyCostUsd: 0.0128,
      machineCostUsd: 1.77,
      toolWearCostUsd: 0.25,
      materialCostUsd: 2.81,
      coolantCostUsd: 0.001,
    },
    operations: [
      {
        opLabel: "Pocket Finish",
        toolId: 2,
        toolDiameterMm: 6,
        cycleTimeSec: 40,
        cutTimeSec: 35,
        energyKwh: 0.035,
        co2Kg: 0.0135,
        removedVolumeMm3: 4000,
        peakCuttingForceN: 95,
        peakSpindleTorqueNm: 0.55,
        toolWearFraction: 0.005,
        surfaceRoughnessRaUm: 1.1,
      },
    ],
  };
}

test("computeMachinedDeviationField detects gouges, leftovers, marginal, and RMS deviations", () => {
  const nx = 4;
  const ny = 4;
  const stockBounds = {
    min: [0, 0, -20] as const,
    max: [30, 30, 0] as const,
  };

  // Nominal flat pocket floor at Z = -5.0 mm
  const machinedZ = new Float32Array(nx * ny).fill(-5.0);
  // Inject 1 gouge (-5.12 => -0.12 mm), 1 leftover (-4.85 => +0.15 mm), 1 marginal (-4.96 => +0.04 mm)
  machinedZ[0] = -5.12;
  machinedZ[5] = -4.85;
  machinedZ[10] = -4.96;

  const res = computeMachinedDeviationField(machinedZ, nx, ny, stockBounds, () => -5.0, 0.05);

  assert.strictEqual(res.sampleCount, 16);
  assert.strictEqual(res.gougeCount, 1);
  assert.strictEqual(res.leftoverCount, 1);
  assert.ok(Math.abs(res.minDeviationMm - -0.12) < 1e-5);
  assert.ok(Math.abs(res.maxDeviationMm - 0.15) < 1e-5);
  assert.ok(res.rmsDeviationMm > 0.04);
  assert.strictEqual(res.points[0]!.status, "FAIL");
  assert.strictEqual(res.points[5]!.status, "FAIL");
  assert.strictEqual(res.points[10]!.status, "MARGINAL");
  assert.strictEqual(res.points[15]!.status, "PASS");

  // Also test Float32Array nominalZTarget overload
  const nominalArr = new Float32Array(nx * ny).fill(-5.0);
  const resArr = computeMachinedDeviationField(machinedZ, nx, ny, stockBounds, nominalArr, 0.05);
  assert.strictEqual(resArr.gougeCount, 1);
  assert.strictEqual(resArr.leftoverCount, 1);
  assert.strictEqual(resArr.sampleCount, 16);
});

test("generateQifInspectionPlanFromUmp emits valid QIF 3.0 XML, G38.2 probing segments, and GdtOverlay (PASS & FAIL)", () => {
  const ump = makeSampleUmp();
  const nx = 5;
  const ny = 5;
  const stockBounds = {
    min: [0, 0, -20] as const,
    max: [80, 60, 0] as const,
  };

  // Case A: In-tolerance part (PASS)
  const goodZ = new Float32Array(nx * ny).fill(-5.0);
  goodZ[3] = -5.015;
  goodZ[7] = -4.985;
  const goodDev = computeMachinedDeviationField(goodZ, nx, ny, stockBounds, () => -5.0, 0.05);
  const passPlan = generateQifInspectionPlanFromUmp(ump, goodDev, {
    toleranceMm: 0.05,
    partName: "PocketPlate_Pass",
  });

  assert.ok(passPlan.qifXml.includes("<QIFDocument"));
  assert.ok(passPlan.qifXml.includes("<Characteristics>"));
  assert.ok(passPlan.qifXml.includes("<MeasurementsResults>"));
  assert.ok(passPlan.qifXml.includes("<Status>PASS</Status>"));

  const parsedPass = parseQif(passPlan.qifXml);
  assert.strictEqual(parsedPass.header.partName, "PocketPlate_Pass");
  assert.strictEqual(parsedPass.characteristics.length, 4);
  assert.strictEqual(parsedPass.actuals.length, 4);
  assert.ok(parsedPass.actuals.every((a) => a.status === "PASS"));
  assert.deepStrictEqual(lintQifDocument(parsedPass), []);

  // Probing segments contain rapid approach/retract + plunge G38.2 touches
  assert.ok(passPlan.probingSegments.length >= 12);
  assert.strictEqual(passPlan.probingSegments.length % 3, 0);
  assert.ok(passPlan.probingSegments.some((s) => s.kind === "plunge" && s.opLabel.includes("G38.2")));
  assert.ok(passPlan.probingSegments.some((s) => s.kind === "rapid"));

  const passOverlay = passPlan.gdtOverlay as {
    datums: unknown[];
    callouts: Array<{ status: string }>;
    features: Array<{ status: string }>;
    overallStatus: string;
    passedCount: number;
    failedCount: number;
  };
  assert.strictEqual(passOverlay.overallStatus, "PASS");
  assert.strictEqual(passOverlay.failedCount, 0);
  assert.strictEqual(passOverlay.passedCount, passOverlay.features.length);
  assert.ok(passOverlay.datums.length >= 1);
  assert.strictEqual(passOverlay.callouts.length, 4);

  // Case B: Gouged & leftover part (FAIL)
  const badZ = new Float32Array(nx * ny).fill(-5.0);
  badZ[2] = -5.18; // 0.18 mm gouge
  badZ[14] = -4.82; // 0.18 mm leftover
  const badDev = computeMachinedDeviationField(badZ, nx, ny, stockBounds, () => -5.0, 0.05);
  const failPlan = generateQifInspectionPlanFromUmp(ump, badDev, {
    toleranceMm: 0.05,
    partName: "PocketPlate_Fail",
  });

  assert.ok(failPlan.qifXml.includes("<Status>FAIL</Status>"));
  const parsedFail = parseQif(failPlan.qifXml);
  assert.ok(parsedFail.actuals.some((a) => a.status === "FAIL"));
  assert.deepStrictEqual(lintQifDocument(parsedFail), []);

  const failOverlay = failPlan.gdtOverlay as {
    overallStatus: string;
    passedCount: number;
    failedCount: number;
  };
  assert.strictEqual(failOverlay.overallStatus, "FAIL");
  assert.ok(failOverlay.failedCount >= 3);
  assert.strictEqual(failOverlay.passedCount + failOverlay.failedCount, 4);
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseModelScriptYaml } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calibrateManufacturingOverlay,
  createReferenceTi64BracketPlan,
  createWorkpieceState,
  executeUmp,
  generateUnsTagBindings,
  REFERENCE_MATERIALS,
  REFERENCE_TOOLS,
  REFERENCE_UMPS,
  runShadowTwinSync,
} from "../src/index.js";

function makeWorkpiece() {
  return createWorkpieceState({
    id: "wp-twin-1",
    partNumber: "BRK-600",
    revision: "A",
    geometry: { format: "step", uri: "cad://bracket.step", volumeMm3: 44500, massKg: 0.197 },
    materialState: {
      materialPackage: REFERENCE_MATERIALS.ti6Al4V.name,
      alloyOrGrade: "Ti-6Al-4V",
      temperatureK: 293.15,
    },
    features: [
      {
        featureId: "bore_main",
        nominalMm: 16.0,
        tolerancePlusMm: 0.025,
        toleranceMinusMm: 0.025,
      },
    ],
  });
}

describe("@modelscript/manufacturing Shadow Digital Twin, UNS mapping & calibration", () => {
  it("generates ISA-95 UNS tag bindings for all UMP nodes in a process plan", () => {
    const plan = createReferenceTi64BracketPlan();
    const bindings = generateUnsTagBindings(plan, {
      enterprise: "ModelScript Corp",
      site: "Austin Fab",
      area: "MetalAM",
      line: "Line-1",
      cell: "Cell-A",
    });

    assert.ok(bindings.length >= 9);
    assert.ok(
      bindings.some(
        (b) =>
          b.nodeId === "op-10-lpbf" &&
          b.metric === "melt_pool_depth_um" &&
          b.topic === "ModelScript_Corp/Austin_Fab/MetalAM/Line-1/Cell-A/op-10-lpbf/melt_pool_depth_um",
      ),
    );
    assert.ok(
      bindings.some(
        (b) =>
          b.nodeId === "op-30-finish-cnc" &&
          b.metric === "cutting_force_n" &&
          b.topic === "ModelScript_Corp/Austin_Fab/MetalAM/Line-1/Cell-A/op-30-finish-cnc/cutting_force_n",
      ),
    );
  });

  it("detects nominal vs drifted cutting telemetry and recommends interlock on critical drift", () => {
    const req = {
      stepId: "op-30-cnc",
      binding: {
        ump: REFERENCE_UMPS.cnc3AxisMilling,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
      },
      workpiece: makeWorkpiece(),
      fidelity: "L1-cosim" as const,
      parameters: { spindleRpm: 4500, feedMmMin: 600, axialDepthMm: 1.5 },
    };

    const nominalPred = executeUmp(req);
    const nominalSamples = nominalPred.telemetry.map((t) => ({
      timeSec: t.timeSec,
      powerKw: t.powerKw,
      cuttingForceN: t.cuttingForceN,
      temperatureK: t.temperatureK,
    }));

    const okTwin = runShadowTwinSync(req, nominalSamples);
    assert.equal(okTwin.driftDetected, false);
    assert.equal(okTwin.interlockRecommended, false);
    assert.equal(okTwin.alarms.length, 0);

    // Inject 35% tool-wear force & power drift
    const driftedSamples = nominalPred.telemetry.map((t) => ({
      timeSec: t.timeSec,
      powerKw: Number((t.powerKw * 1.35).toFixed(4)),
      cuttingForceN: Number(((t.cuttingForceN ?? 100) * 1.35).toFixed(2)),
      temperatureK: t.temperatureK,
    }));

    const driftTwin = runShadowTwinSync(req, driftedSamples);
    assert.equal(driftTwin.driftDetected, true);
    assert.equal(driftTwin.interlockRecommended, true);
    assert.ok(driftTwin.alarms.some((a) => a.code === "TWIN_INTERLOCK_CRITICAL"));
    assert.ok((driftTwin.meanRelativeResidualByMetric["cuttingForceN"] ?? 0) >= 0.3);
  });

  it("calibrates drifted material parameters and emits a valid overlay modelscript.yaml", () => {
    const wp = makeWorkpiece();
    const req = {
      stepId: "op-30-cnc",
      binding: {
        ump: REFERENCE_UMPS.cnc3AxisMilling,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
      },
      workpiece: wp,
      fidelity: "L0-dae" as const,
      parameters: { spindleRpm: 4500, feedMmMin: 600 },
    };
    const pred = executeUmp(req);
    const drifted = pred.telemetry.map((t) => ({
      timeSec: t.timeSec,
      powerKw: t.powerKw * 1.25,
      cuttingForceN: (t.cuttingForceN ?? 100) * 1.25,
    }));
    const twinReport = runShadowTwinSync(req, drifted);

    const cal = calibrateManufacturingOverlay({
      baseManifest: REFERENCE_MATERIALS.ti6Al4V,
      overlayPackageName: "@myshop/ti-6al-4v-lot-2026",
      overlayVersion: "0.1.0-cal.1",
      twinReport,
      qifMeasurements: [{ featureId: "bore_main", measuredValueMm: 16.018 }],
      workpiece: wp,
    });

    assert.ok(cal.calibratedDeltas.some((d) => d.metric === "machinabilityIndex"));
    const prevIdx = REFERENCE_MATERIALS.ti6Al4V.manufacturing!.envelope!.metrics!["machinabilityIndex"]!;
    const nextIdx = cal.overlayManifest.manufacturing!.envelope!.metrics!["machinabilityIndex"]!;
    assert.ok(nextIdx < prevIdx);

    const reparsed = parseModelScriptYaml(cal.overlayYaml);
    assert.equal(reparsed.name, "@myshop/ti-6al-4v-lot-2026");
    assert.equal(reparsed.dependencies?.[REFERENCE_MATERIALS.ti6Al4V.name], REFERENCE_MATERIALS.ti6Al4V.version);
    assert.equal(reparsed.manufacturing?.kind, "material");
  });
});

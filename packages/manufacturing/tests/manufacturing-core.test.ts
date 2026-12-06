// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  advanceWorkpieceState,
  createWorkpieceState,
  isWorkpieceInSpec,
  REFERENCE_MATERIALS,
  REFERENCE_TOOLS,
  REFERENCE_UMPS,
  validateUmpBinding,
} from "../src/index.js";

describe("@modelscript/manufacturing compatibility validation", () => {
  it("validates compatible CNC milling, LPBF additive, and vacuum heat-treat bindings", () => {
    const cncAl = validateUmpBinding({
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.al7075T6 },
      tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
    });
    assert.equal(cncAl.valid, true);
    assert.equal(cncAl.diagnostics.length, 0);
    assert.equal(cncAl.shaclViolations.length, 0);
    assert.ok(cncAl.projectedAxiomCount > 0);

    const cncTi = validateUmpBinding({
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
      tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
    });
    assert.equal(cncTi.valid, true);

    const lpbfTi = validateUmpBinding({
      ump: REFERENCE_UMPS.lpbfAdditive,
      materials: { powderMaterial: REFERENCE_MATERIALS.ti6Al4V },
      tools: { lpbfMachine: REFERENCE_TOOLS.eosM290Lpbf },
    });
    assert.equal(lpbfTi.valid, true);

    const lpbfIn718 = validateUmpBinding({
      ump: REFERENCE_UMPS.lpbfAdditive,
      materials: { powderMaterial: REFERENCE_MATERIALS.in718 },
      tools: { lpbfMachine: REFERENCE_TOOLS.eosM290Lpbf },
    });
    assert.equal(lpbfIn718.valid, true);

    const htTi = validateUmpBinding({
      ump: REFERENCE_UMPS.vacuumHeatTreat,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
      tools: { furnace: REFERENCE_TOOLS.vacuumFurnace1200c },
    });
    assert.equal(htTi.valid, true);
  });

  it("detects missing required traits (MFG_MISSING_TRAIT)", () => {
    const matMissingTrait = structuredClone(REFERENCE_MATERIALS.al7075T6);
    matMissingTrait.manufacturing!.provides = ["ThermalConductivity"];

    const report = validateUmpBinding({
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: matMissingTrait },
      tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
    });
    assert.equal(report.valid, false);
    assert.ok(report.diagnostics.some((d) => d.code === "MFG_MISSING_TRAIT" && d.slot === "workpieceMaterial"));
  });

  it("detects capability envelope violations (MFG_ENVELOPE_VIOLATION)", () => {
    const lowTempFurnace = structuredClone(REFERENCE_TOOLS.vacuumFurnace1200c);
    lowTempFurnace.manufacturing!.envelope!.maxTempK = 700;

    const report = validateUmpBinding({
      ump: REFERENCE_UMPS.vacuumHeatTreat,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
      tools: { furnace: lowTempFurnace },
    });
    assert.equal(report.valid, false);
    assert.ok(report.diagnostics.some((d) => d.code === "MFG_ENVELOPE_VIOLATION" && d.slot === "furnace"));
  });

  it("detects unqualified materials for a bound tool (MFG_UNQUALIFIED_MATERIAL)", () => {
    const report = validateUmpBinding({
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.in718 },
      tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
    });
    assert.equal(report.valid, false);
    assert.ok(report.diagnostics.some((d) => d.code === "MFG_UNQUALIFIED_MATERIAL"));
  });

  it("detects kind mismatches (MFG_KIND_MISMATCH) and missing slots (MFG_MISSING_SLOT)", () => {
    const mismatch = validateUmpBinding({
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: REFERENCE_TOOLS.haasVf2Carbide10mm },
      tools: {},
    });
    assert.equal(mismatch.valid, false);
    assert.ok(mismatch.diagnostics.some((d) => d.code === "MFG_KIND_MISMATCH" && d.slot === "workpieceMaterial"));
    assert.ok(mismatch.diagnostics.some((d) => d.code === "MFG_MISSING_SLOT" && d.slot === "machineTool"));
  });
});

describe("@modelscript/manufacturing WorkpieceState transitions", () => {
  it("tracks state, genealogy, KPIs, and tolerance spec across LPBF -> Heat Treat -> CNC", () => {
    const initial = createWorkpieceState({
      id: "wp-ti64-001",
      partNumber: "BRK-1042",
      revision: "A",
      geometry: { format: "step", uri: "cad://bracket_as_designed.step", volumeMm3: 42000, massKg: 0.186 },
      materialState: {
        materialPackage: REFERENCE_MATERIALS.ti6Al4V.name,
        alloyOrGrade: "Ti-6Al-4V",
        temperatureK: 293.15,
      },
      features: [
        {
          featureId: "bore_A",
          qifCharacteristicId: "QIF-101",
          nominalMm: 12.0,
          tolerancePlusMm: 0.02,
          toleranceMinusMm: 0.02,
          predictedValueMm: 12.15,
        },
      ],
    });
    assert.equal(isWorkpieceInSpec(initial), false);

    const afterLpbf = advanceWorkpieceState(initial, {
      step: {
        stepId: "op-10-lpbf",
        umpPackage: REFERENCE_UMPS.lpbfAdditive.name,
        umpVersion: REFERENCE_UMPS.lpbfAdditive.version,
        toolPackage: REFERENCE_TOOLS.eosM290Lpbf.name,
        materialPackage: REFERENCE_MATERIALS.ti6Al4V.name,
        timestampIso: "2026-12-05T19:00:00Z",
        fidelity: "L0-dae",
        parameters: { laserPowerW: 280, scanSpeedMmS: 1200 },
      },
      geometry: { format: "step", uri: "cad://bracket_as_built.step", volumeMm3: 44500, massKg: 0.197 },
      materialState: {
        residualStressMpa: 480,
        surfaceRoughnessRaUm: 9.5,
        porosityFraction: 0.002,
      },
      kpiDelta: { cycleTimeSec: 14400, energyKwh: 18.5, co2Kg: 7.4, costUsd: 185, scrapMassKg: 0.02 },
    });

    const afterHt = advanceWorkpieceState(afterLpbf, {
      step: {
        stepId: "op-20-ht",
        umpPackage: REFERENCE_UMPS.vacuumHeatTreat.name,
        umpVersion: REFERENCE_UMPS.vacuumHeatTreat.version,
        toolPackage: REFERENCE_TOOLS.vacuumFurnace1200c.name,
        timestampIso: "2026-12-05T23:00:00Z",
        fidelity: "L0-dae",
        parameters: { soakTempK: 1003, soakTimeMin: 120 },
      },
      materialState: {
        temperatureK: 298.15,
        residualStressMpa: 45,
        phaseFractions: { alpha: 0.92, beta: 0.08 },
      },
      kpiDelta: { cycleTimeSec: 7200, energyKwh: 32.0, co2Kg: 12.8, costUsd: 65 },
    });

    const afterCnc = advanceWorkpieceState(afterHt, {
      step: {
        stepId: "op-30-cnc",
        umpPackage: REFERENCE_UMPS.cnc3AxisMilling.name,
        umpVersion: REFERENCE_UMPS.cnc3AxisMilling.version,
        toolPackage: REFERENCE_TOOLS.haasVf2Carbide10mm.name,
        timestampIso: "2026-12-06T01:30:00Z",
        fidelity: "L1-cosim",
        parameters: { spindleRpm: 4500, feedMmMin: 600 },
      },
      geometry: { format: "step", uri: "cad://bracket_finished.step", volumeMm3: 42000, massKg: 0.186 },
      materialState: {
        surfaceRoughnessRaUm: 0.75,
      },
      features: [
        {
          featureId: "bore_A",
          qifCharacteristicId: "QIF-101",
          nominalMm: 12.0,
          tolerancePlusMm: 0.02,
          toleranceMinusMm: 0.02,
          measuredValueMm: 12.008,
          cpk: 1.67,
        },
      ],
      kpiDelta: {
        cycleTimeSec: 900,
        energyKwh: 1.8,
        co2Kg: 0.72,
        costUsd: 42,
        scrapMassKg: 0.011,
        toolWearFraction: 0.12,
      },
    });

    assert.equal(afterCnc.genealogy.length, 3);
    assert.equal(afterCnc.materialState.residualStressMpa, 45);
    assert.equal(afterCnc.materialState.surfaceRoughnessRaUm, 0.75);
    assert.deepEqual(afterCnc.materialState.phaseFractions, { alpha: 0.92, beta: 0.08 });
    assert.equal(afterCnc.kpis.cycleTimeSec, 22500);
    assert.ok(Math.abs(afterCnc.kpis.energyKwh - 52.3) < 1e-9);
    assert.ok(Math.abs(afterCnc.kpis.costUsd - 292) < 1e-9);
    assert.ok(Math.abs(afterCnc.kpis.toolWearFraction - 0.12) < 1e-9);
    assert.equal(isWorkpieceInSpec(afterCnc), true);
  });
});

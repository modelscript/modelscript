// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createReferenceTi64BracketPlan,
  createWorkpieceState,
  executeProcessPlan,
  executeUmp,
  exportProcessPlanToSsdXml,
  isWorkpieceInSpec,
  REFERENCE_MATERIALS,
  REFERENCE_TOOLS,
  REFERENCE_UMPS,
  UmpExecutionEngine,
  validateProcessPlanGraph,
  type ProcessPlanDefinition,
  type UmpFidelityAdapter,
} from "../src/index.js";

function makeInitialBracketWorkpiece() {
  return createWorkpieceState({
    id: "wp-ti64-bracket-1",
    partNumber: "BRK-200",
    revision: "B",
    geometry: {
      format: "step",
      uri: "cad://ti64_bracket_nominal.step",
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
        qifCharacteristicId: "QIF-201",
        nominalMm: 16.0,
        tolerancePlusMm: 0.025,
        toleranceMinusMm: 0.025,
        predictedValueMm: 16.2,
      },
    ],
  });
}

describe("@modelscript/manufacturing multi-fidelity UMP execution engine", () => {
  it("executes CNC milling, LPBF additive, and vacuum heat treat across all 4 fidelities", () => {
    const wp0 = makeInitialBracketWorkpiece();

    // L0 LPBF builds tensile residual stress & rough as-built surface
    const lpbfL0 = executeUmp({
      stepId: "lpbf-1",
      binding: {
        ump: REFERENCE_UMPS.lpbfAdditive,
        materials: { powderMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { lpbfMachine: REFERENCE_TOOLS.eosM290Lpbf },
      },
      workpiece: wp0,
      fidelity: "L0-dae",
      parameters: { laserPowerW: 280, scanSpeedMmS: 1200, buildVolumeMm3: 44500 },
    });
    assert.equal(lpbfL0.fidelityUsed, "L0-dae");
    assert.ok((lpbfL0.workpieceOut.materialState.residualStressMpa ?? 0) > 200);
    assert.ok((lpbfL0.workpieceOut.materialState.surfaceRoughnessRaUm ?? 0) >= 5);
    assert.equal(lpbfL0.telemetry.length, 5);

    // L1 co-sim CNC refines telemetry to 11 points and models deflection + thermal drift
    const cncL1 = executeUmp({
      stepId: "cnc-1",
      binding: {
        ump: REFERENCE_UMPS.cnc3AxisMilling,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
      },
      workpiece: lpbfL0.workpieceOut,
      fidelity: "L1-cosim",
      parameters: { spindleRpm: 4500, feedMmMin: 600, axialDepthMm: 1.5, volumeToRemoveMm3: 2500 },
    });
    assert.equal(cncL1.fidelityUsed, "L1-cosim");
    assert.equal(cncL1.telemetry.length, 11);
    assert.ok(cncL1.kpiDelta.toolWearFraction > 0);
    assert.ok((cncL1.workpieceOut.materialState.surfaceRoughnessRaUm ?? 99) < 2.0);
    assert.equal(isWorkpieceInSpec(cncL1.workpieceOut), true);

    // L2 continuum emits solver deck
    const htL2 = executeUmp({
      stepId: "ht-1",
      binding: {
        ump: REFERENCE_UMPS.vacuumHeatTreat,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { furnace: REFERENCE_TOOLS.vacuumFurnace1200c },
      },
      workpiece: lpbfL0.workpieceOut,
      fidelity: "L2-continuum",
      parameters: { soakTempK: 1003, soakTimeMin: 120 },
    });
    assert.equal(htL2.fidelityUsed, "L2-continuum");
    assert.ok(htL2.continuumDeck?.includes("*HEADING ModelScript L2 Continuum Deck (heat-treat)"));
    assert.ok(
      (htL2.workpieceOut.materialState.residualStressMpa ?? 999) <
        (lpbfL0.workpieceOut.materialState.residualStressMpa ?? 0),
    );

    // L3 surrogate evaluates custom regression weights + uncertainty bounds
    const cncL3 = executeUmp({
      stepId: "cnc-l3",
      binding: {
        ump: REFERENCE_UMPS.cnc3AxisMilling,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
      },
      workpiece: lpbfL0.workpieceOut,
      fidelity: "L3-surrogate",
      parameters: { spindleRpm: 4500, feedMmMin: 600 },
      surrogateWeights: {
        featureNames: ["spindleRpm", "feedMmMin"],
        weights: { raUm: [-0.0001, 0.002] },
        bias: { raUm: 0.25 },
        residualStd: { raUm: 0.04 },
      },
    });
    assert.equal(cncL3.fidelityUsed, "L3-surrogate");
    assert.ok(cncL3.uncertaintyBounds?.["raUm"]);
    assert.ok(Math.abs(cncL3.uncertaintyBounds["raUm"].mean - 1.0) < 1e-6);
    assert.equal(cncL3.uncertaintyBounds["raUm"].std, 0.04);
  });

  it("rejects incompatible UMP bindings before execution", () => {
    assert.throws(
      () =>
        executeUmp({
          stepId: "bad-cnc",
          binding: {
            ump: REFERENCE_UMPS.cnc3AxisMilling,
            materials: { workpieceMaterial: REFERENCE_MATERIALS.in718 },
            tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
          },
          workpiece: makeInitialBracketWorkpiece(),
          fidelity: "L0-dae",
          parameters: {},
        }),
      /MFG_UNQUALIFIED_MATERIAL/,
    );
  });
});

describe("@modelscript/manufacturing process plan composition & SSP export", () => {
  it("executes the 4-stage reference Ti-6Al-4V bracket plan end-to-end", () => {
    const plan = createReferenceTi64BracketPlan("L1-cosim");
    assert.deepEqual(validateProcessPlanGraph(plan), []);

    const res = executeProcessPlan(plan, makeInitialBracketWorkpiece());
    assert.equal(res.valid, true);
    assert.equal(res.steps.length, 4);
    assert.equal(res.finalWorkpiece.genealogy.length, 3);
    assert.equal(res.reworkCount, 0);
    assert.ok(res.finalWorkpiece.kpis.energyKwh > 0);
    assert.ok(res.finalWorkpiece.kpis.co2Kg > 0);
    assert.ok(res.totalWaste.chipsMassKg > 0);
    assert.ok(res.totalWaste.powderWasteKg > 0);
    assert.ok(res.totalWaste.shieldGasLiters > 0);
    assert.equal(isWorkpieceInSpec(res.finalWorkpiece), true);

    const ssdXml = exportProcessPlanToSsdXml(plan);
    assert.ok(ssdXml.includes("<ssd:SystemStructureDescription"));
    assert.ok(ssdXml.includes('name="op-10-lpbf"'));
    assert.ok(ssdXml.includes('name="op-40-qif-inspect"'));
    assert.ok(
      ssdXml.includes('startElement="op-10-lpbf" startConnector="workpiece_out" endElement="op-20-heat-treat"'),
    );
  });

  it("executes bounded inspection rework loops when initial inspection fails", () => {
    let cncAttempts = 0;
    const mockEngine = new UmpExecutionEngine([
      {
        fidelity: "L0-dae",
        execute(req) {
          cncAttempts += 1;
          const predictedValueMm = cncAttempts === 1 ? 16.09 : 16.005;
          const inSpec = cncAttempts >= 2;
          return {
            workpieceOut: {
              ...req.workpiece,
              features: req.workpiece.features.map((f) => ({ ...f, predictedValueMm, inSpec })),
              genealogy: [
                ...req.workpiece.genealogy,
                {
                  stepId: req.stepId,
                  umpPackage: req.binding.ump.name,
                  umpVersion: req.binding.ump.version,
                  timestampIso: "2026-12-05T00:00:00Z",
                  fidelity: "L0-dae",
                  parameters: req.parameters,
                },
              ],
            },
            kpiDelta: {
              cycleTimeSec: 60,
              energyKwh: 1,
              co2Kg: 0.4,
              costUsd: 10,
              scrapMassKg: 0.01,
              toolWearFraction: 0.01,
            },
            telemetry: [],
            waste: { chipsMassKg: 0.01, powderWasteKg: 0, coolantLiters: 0, shieldGasLiters: 0, co2Kg: 0.4 },
            fidelityUsed: "L0-dae",
            solverNotes: [],
          };
        },
      } satisfies UmpFidelityAdapter,
    ]);

    const reworkPlan: ProcessPlanDefinition = {
      id: "rework-test",
      name: "Rework Test Plan",
      version: "1.0.0",
      entryNodeId: "finish-cnc",
      nodes: [
        {
          id: "finish-cnc",
          kind: "ump",
          binding: {
            ump: REFERENCE_UMPS.cnc3AxisMilling,
            materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
            tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
          },
          next: "inspect",
        },
        {
          id: "inspect",
          kind: "inspect",
          onFailNext: "finish-cnc",
          maxReworkLoops: 2,
        },
      ],
    };

    const res = executeProcessPlan(reworkPlan, makeInitialBracketWorkpiece(), { engine: mockEngine });
    assert.equal(res.valid, true);
    assert.equal(cncAttempts, 2);
    assert.equal(res.reworkCount, 1);
    assert.equal(res.steps.length, 4);
    assert.equal(isWorkpieceInSpec(res.finalWorkpiece), true);
  });
});

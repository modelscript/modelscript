// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyUmpFamily,
  createContinuumDispatchHook,
  createModelicaDaeHook,
  createWorkpieceState,
  executeUmp,
  REFERENCE_MATERIALS,
  REFERENCE_TOOLS,
  REFERENCE_UMPS,
  simulateSweptVolumeRemoval,
  validateUmpBinding,
  type FixtureKeepoutBox,
} from "../src/index.js";

function makeBaseWorkpiece(materialPackage: string, alloyOrGrade: string) {
  return createWorkpieceState({
    id: "wp-adv-1",
    partNumber: "ADV-100",
    revision: "A",
    geometry: {
      format: "step",
      uri: "cad://adv_part.step",
      boundingBoxMm: [80, 60, 40],
      volumeMm3: 192000,
      massKg: 0.54,
    },
    materialState: {
      materialPackage,
      alloyOrGrade,
      temperatureK: 293.15,
    },
    features: [
      {
        featureId: "dim_critical",
        qifCharacteristicId: "QIF-501",
        nominalMm: 20.0,
        tolerancePlusMm: 0.05,
        toleranceMinusMm: 0.05,
      },
    ],
  });
}

describe("@modelscript/manufacturing swept-volume removal & fixture clearance", () => {
  it("computes clamped swept volume, remaining bounding box, and AABB fixture collisions", () => {
    const fixtures: FixtureKeepoutBox[] = [
      { id: "clamp-corner", minMm: [0, 0, 35], maxMm: [10, 10, 48] },
      { id: "clamp-center", minMm: [35, 25, 36], maxMm: [45, 35, 48] },
    ];

    // Default centered path covers [20..60, 15..45, 38..40] expanded by r=5 -> [15..65, 10..50, 38..40]
    const centered = simulateSweptVolumeRemoval({
      stockBoundingBoxMm: [80, 60, 40],
      toolDiameterMm: 10,
      axialDepthMm: 2,
      radialDepthMm: 4,
      pathLengthMm: 600,
      fixtures,
    });
    assert.equal(centered.removedVolumeMm3, 4800);
    assert.equal(centered.remainingBoundingBoxMm[0], 80);
    assert.equal(centered.remainingBoundingBoxMm[1], 60);
    assert.equal(centered.remainingBoundingBoxMm[2], 39);
    assert.deepEqual(centered.collisions, ["Fixture 'clamp-center' interference"]);

    // Explicit tool path expanded by r=5 reaches X=10 -> overlaps clamp-corner if minX <= 15
    const explicitHit = simulateSweptVolumeRemoval({
      stockBoundingBoxMm: [80, 60, 40],
      toolDiameterMm: 10,
      axialDepthMm: 2,
      radialDepthMm: 4,
      pathLengthMm: 50000, // exceeds stock volume 192000 -> clamps to 192000
      toolPathBoundsMm: {
        minMm: [12, 12, 38],
        maxMm: [30, 30, 40],
      },
      fixtures: [{ id: "clamp-corner", minMm: [0, 0, 35], maxMm: [10, 10, 48] }],
    });
    assert.equal(explicitHit.removedVolumeMm3, 192000);
    assert.equal(explicitHit.remainingBoundingBoxMm[2], 0);
    assert.deepEqual(explicitHit.collisions, ["Fixture 'clamp-corner' interference"]);

    // Clear path avoids fixture
    const clear = simulateSweptVolumeRemoval({
      stockBoundingBoxMm: [80, 60, 40],
      toolDiameterMm: 6,
      axialDepthMm: 1,
      radialDepthMm: 3,
      pathLengthMm: 100,
      toolPathBoundsMm: {
        minMm: [25, 25, 39],
        maxMm: [30, 30, 40],
      },
      fixtures: [{ id: "clamp-corner", minMm: [0, 0, 35], maxMm: [10, 10, 48] }],
    });
    assert.equal(clear.removedVolumeMm3, 300);
    assert.deepEqual(clear.collisions, []);
  });

  it("emits fixture collision warnings in L1CosimAdapter when subtractive path intersects fixtures", () => {
    const wp = makeBaseWorkpiece(REFERENCE_MATERIALS.al7075T6.name, "Al 7075-T6");
    const fixtures: FixtureKeepoutBox[] = [{ id: "vise-jaw-center", minMm: [36, 26, 37], maxMm: [44, 34, 46] }];
    const params = {
      spindleRpm: 5000,
      feedMmMin: 600,
      axialDepthMm: 2.0,
      radialDepthMm: 4.0,
      toolDiameterMm: 10,
      volumeToRemoveMm3: 4800,
      fixtures,
    } as unknown as Record<string, number | string | boolean>;

    const res = executeUmp({
      stepId: "l1-fixture-check",
      binding: {
        ump: REFERENCE_UMPS.cnc3AxisMilling,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.al7075T6 },
        tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
      },
      workpiece: wp,
      fidelity: "L1-cosim",
      parameters: params,
    });

    assert.ok(res.solverNotes.some((note) => note.includes("Fixture 'vise-jaw-center' interference")));
    assert.ok((res.workpieceOut.geometry.boundingBoxMm?.[2] ?? 40) < 40);
  });
});

describe("@modelscript/manufacturing nonlinear MLP surrogates & injectable solver hooks", () => {
  it("evaluates multi-layer MLP surrogates (relu, tanh, linear) in L3SurrogateAdapter", () => {
    const wp = makeBaseWorkpiece(REFERENCE_MATERIALS.ti6Al4V.name, "Ti-6Al-4V");
    const binding = {
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
      tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
    };

    // Input x = [2, -1]
    // Layer 1 (relu):
    //   z0 = relu(1*2 + 2*(-1) + 1) = relu(1) = 1
    //   z1 = relu(-1*2 + 0*(-1) + 0) = relu(-2) = 0
    // Layer 2 (tanh):
    //   h0 = tanh(0.5*1 + 1.0*0 + 0) = tanh(0.5)
    // Layer 3 (linear):
    //   y0 = 2.0 * tanh(0.5) + 1.0
    const resNamed = executeUmp({
      stepId: "mlp-named",
      binding,
      workpiece: wp,
      fidelity: "L3-surrogate",
      parameters: { x0: 2, x1: -1 },
      surrogateWeights: {
        featureNames: ["x0", "x1"],
        weights: {},
        bias: {},
        outputNames: ["surfaceRoughnessRaUm"],
        residualStd: { surfaceRoughnessRaUm: 0.02 },
        mlpLayers: [
          {
            weights: [
              [1, 2],
              [-1, 0],
            ],
            bias: [1, 0],
            activation: "relu",
          },
          {
            weights: [[0.5, 1.0]],
            bias: [0],
            activation: "tanh",
          },
          {
            weights: [[2.0]],
            bias: [1.0],
            activation: "linear",
          },
        ],
      },
    });

    const expected = 2.0 * Math.tanh(0.5) + 1.0;
    const raBound = resNamed.uncertaintyBounds?.["surfaceRoughnessRaUm"];
    assert.ok(raBound);
    assert.ok(Math.abs(raBound.mean - expected) < 1e-5);
    assert.equal(raBound.std, 0.02);

    // Fallback naming: bias keys, then y_0/y_1 when no outputNames or bias keys exist
    const resDefaultNames = executeUmp({
      stepId: "mlp-default-names",
      binding,
      workpiece: wp,
      fidelity: "L3-surrogate",
      parameters: { x0: 3 },
      surrogateWeights: {
        featureNames: ["x0"],
        weights: {},
        bias: {},
        mlpLayers: [
          {
            weights: [[2], [-1]],
            bias: [1, 5],
            activation: "relu",
          },
        ],
      },
    });
    assert.equal(resDefaultNames.uncertaintyBounds?.["y_0"]?.mean, 7);
    assert.equal(resDefaultNames.uncertaintyBounds?.["y_1"]?.mean, 2);
  });

  it("invokes daeSolverHook in L0DaeAdapter and continuumRunnerHook in L2ContinuumAdapter", () => {
    const wp = makeBaseWorkpiece(REFERENCE_MATERIALS.ti6Al4V.name, "Ti-6Al-4V");

    const l0Res = executeUmp({
      stepId: "dae-hook-test",
      binding: {
        ump: REFERENCE_UMPS.cnc3AxisMilling,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
      },
      workpiece: wp,
      fidelity: "L0-dae",
      parameters: { spindleRpm: 4500, feedMmMin: 600 },
      daeSolverHook: (req) => ({
        kpiDelta: {
          cycleTimeSec: 123.45,
          energyKwh: 0.99,
          co2Kg: 0.396,
          costUsd: 18.5,
          scrapMassKg: 0.012,
          toolWearFraction: 0.008,
        },
        solverNotes: [`External Modelica DAE hook invoked for ${req.stepId}.`],
      }),
    });
    assert.equal(l0Res.kpiDelta.cycleTimeSec, 123.45);
    assert.equal(l0Res.kpiDelta.energyKwh, 0.99);
    assert.ok(l0Res.solverNotes.some((n) => n.includes("External Modelica DAE hook invoked for dae-hook-test.")));

    let capturedDeck = "";
    const l2Res = executeUmp({
      stepId: "continuum-hook-test",
      binding: {
        ump: REFERENCE_UMPS.lpbfAdditive,
        materials: { powderMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { lpbfMachine: REFERENCE_TOOLS.eosM290Lpbf },
      },
      workpiece: wp,
      fidelity: "L2-continuum",
      parameters: { laserPowerW: 300, scanSpeedMmS: 1100 },
      continuumRunnerHook: (deck) => {
        capturedDeck = deck;
        return {
          residualStressMpa: 612.5,
          maxTemperatureK: 1980.25,
          notes: ["CalculiX L2 thermomechanical run converged in 14 increments."],
        };
      },
    });
    assert.ok(capturedDeck.includes("*HEADING ModelScript L2 Continuum Deck (additive)"));
    assert.equal(l2Res.workpieceOut.materialState.residualStressMpa, 612.5);
    assert.equal(l2Res.workpieceOut.materialState.temperatureK, 1980.25);
    assert.ok(
      l2Res.solverNotes.some((n) => n.includes("CalculiX L2 thermomechanical run converged in 14 increments.")),
    );
  });

  it("supports turnkey createModelicaDaeHook and createContinuumDispatchHook connectors", () => {
    const wp = makeBaseWorkpiece(REFERENCE_MATERIALS.ti6Al4V.name, "Ti-6Al-4V");

    let resolvedRelPath = "";
    let simulatedSourcePath = "";
    let simulatedParams: Record<string, number | string | boolean> = {};

    const daeHook = createModelicaDaeHook({
      sourceResolver: (relPath) => {
        resolvedRelPath = relPath;
        return [
          "model CncMillingL0",
          "  parameter Real spindleRpm = 4500;",
          "  parameter Real feedMmMin(min=10) = 600;",
          "  parameter Real dampingRatio = 0.045;",
          "end CncMillingL0;",
        ].join("\n");
      },
      simulateFn: (sourcePath, params) => {
        simulatedSourcePath = sourcePath;
        simulatedParams = params;
        return {
          cycleTimeSec: 88.5,
          energyKwh: 1.42,
          residualStressMpa: 145.0,
          surfaceRoughnessRaUm: 0.72,
          notes: ["Modelica DAE solver converged in 12 steps."],
        };
      },
    });

    const l0Res = executeUmp({
      stepId: "turnkey-dae-step",
      binding: {
        ump: REFERENCE_UMPS.cnc3AxisMilling,
        materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
      },
      workpiece: wp,
      fidelity: "L0-dae",
      parameters: { spindleRpm: 5200, feedMmMin: 680 },
      daeSolverHook: daeHook,
    });

    assert.equal(resolvedRelPath, "./models/cnc_milling_l0.mo");
    assert.equal(simulatedSourcePath, "./models/cnc_milling_l0.mo");
    assert.equal(simulatedParams["spindleRpm"], 5200);
    assert.equal(simulatedParams["feedMmMin"], 680);
    assert.equal(simulatedParams["dampingRatio"], 0.045);
    assert.equal(l0Res.kpiDelta.cycleTimeSec, 88.5);
    assert.equal(l0Res.kpiDelta.energyKwh, 1.42);
    assert.equal(l0Res.workpieceOut.materialState.residualStressMpa, 145.0);
    assert.equal(l0Res.workpieceOut.materialState.surfaceRoughnessRaUm, 0.72);
    assert.ok(
      l0Res.solverNotes.some((n) => n.includes("Modelica L0 hook parsed 3 parameters from ./models/cnc_milling_l0.mo")),
    );
    assert.ok(l0Res.solverNotes.some((n) => n.includes("Modelica DAE solver converged in 12 steps.")));

    const fallbackHook = createContinuumDispatchHook();
    const l2FallbackRes = executeUmp({
      stepId: "turnkey-l2-fallback",
      binding: {
        ump: REFERENCE_UMPS.lpbfAdditive,
        materials: { powderMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { lpbfMachine: REFERENCE_TOOLS.eosM290Lpbf },
      },
      workpiece: wp,
      fidelity: "L2-continuum",
      parameters: { laserPowerW: 290, scanSpeedMmS: 1150 },
      continuumRunnerHook: fallbackHook,
    });

    const expectedLineCount = (l2FallbackRes.continuumDeck ?? "").split("\n").length;
    assert.ok(
      l2FallbackRes.solverNotes.some(
        (n) => n === `L2 continuum dispatch (fea): deck validated (${expectedLineCount} lines).`,
      ),
    );

    let dispatchedBackend = "";
    const customHook = createContinuumDispatchHook({
      backend: "slurm",
      dispatchFn: (deck, backend, req) => {
        dispatchedBackend = backend;
        assert.ok(deck.includes(`*STEP_ID ${req.stepId}`));
        return {
          residualStressMpa: 530.5,
          maxTemperatureK: 2150.0,
          notes: [`Slurm job finished on ${backend} cluster.`],
        };
      },
    });

    const l2CustomRes = executeUmp({
      stepId: "turnkey-l2-slurm",
      binding: {
        ump: REFERENCE_UMPS.lpbfAdditive,
        materials: { powderMaterial: REFERENCE_MATERIALS.ti6Al4V },
        tools: { lpbfMachine: REFERENCE_TOOLS.eosM290Lpbf },
      },
      workpiece: wp,
      fidelity: "L2-continuum",
      parameters: { laserPowerW: 290, scanSpeedMmS: 1150 },
      continuumRunnerHook: customHook,
    });

    assert.equal(dispatchedBackend, "slurm");
    assert.equal(l2CustomRes.workpieceOut.materialState.residualStressMpa, 530.5);
    assert.equal(l2CustomRes.workpieceOut.materialState.temperatureK, 2150.0);
    assert.ok(l2CustomRes.solverNotes.some((n) => n.includes("Slurm job finished on slurm cluster.")));
  });
});

describe("@modelscript/manufacturing expanded industrial domains", () => {
  it("validates and executes Injection Molding (PEEK 450G + Arburg Allrounder 470)", () => {
    assert.equal(classifyUmpFamily(REFERENCE_UMPS.injectionMolding), "molding");
    const binding = {
      ump: REFERENCE_UMPS.injectionMolding,
      materials: { polymerMaterial: REFERENCE_MATERIALS.peek450g },
      tools: { moldingMachine: REFERENCE_TOOLS.arburgAllrounder470 },
    };

    const report = validateUmpBinding(binding);
    assert.equal(report.valid, true);
    assert.equal(report.diagnostics.length, 0);
    assert.equal(report.shaclViolations.length, 0);

    const wp = makeBaseWorkpiece(REFERENCE_MATERIALS.peek450g.name, "PEEK 450G");
    const res = executeUmp({
      stepId: "mold-1",
      binding,
      workpiece: wp,
      fidelity: "L0-dae",
      parameters: {
        projectedAreaCm2: 50,
        cavityPressureMpa: 70,
        shotVolumeCm3: 30,
        wallThicknessMm: 2.5,
      },
    });

    assert.equal(res.fidelityUsed, "L0-dae");
    assert.ok(res.kpiDelta.cycleTimeSec > 10);
    assert.ok(res.kpiDelta.energyKwh > 0);
    assert.ok(res.kpiDelta.co2Kg > 0);
    assert.ok((res.workpieceOut.materialState.surfaceRoughnessRaUm ?? 0) > 0);
    assert.ok(res.solverNotes.some((n) => n.includes("F_clamp=")));
  });

  it("validates and executes Sheet-Metal Stamping (Al 5052-H32 + Schuler Servo Press 200T)", () => {
    assert.equal(classifyUmpFamily(REFERENCE_UMPS.sheetMetalStamping), "forming");
    const binding = {
      ump: REFERENCE_UMPS.sheetMetalStamping,
      materials: { sheetMaterial: REFERENCE_MATERIALS.al5052H32 },
      tools: { stampingPress: REFERENCE_TOOLS.schulerServoPress200t },
    };

    const report = validateUmpBinding(binding);
    assert.equal(report.valid, true);
    assert.equal(report.diagnostics.length, 0);
    assert.equal(report.shaclViolations.length, 0);

    const wp = makeBaseWorkpiece(REFERENCE_MATERIALS.al5052H32.name, "Al 5052-H32");
    const res = executeUmp({
      stepId: "stamp-1",
      binding,
      workpiece: wp,
      fidelity: "L0-dae",
      parameters: {
        blankAreaMm2: 15000,
        sheetThicknessMm: 2.0,
        bendAngleDeg: 90,
        strokesPerMin: 20,
      },
    });

    assert.equal(res.fidelityUsed, "L0-dae");
    assert.ok(res.kpiDelta.cycleTimeSec > 0);
    assert.ok(res.kpiDelta.energyKwh > 0);
    assert.ok(res.kpiDelta.co2Kg > 0);
    assert.ok((res.workpieceOut.materialState.residualStressMpa ?? 0) > 50);
    assert.ok(res.solverNotes.some((n) => n.includes("tonnage=") && n.includes("springback=")));
  });

  it("validates and executes SMT Reflow Soldering (SAC305 + Heller 1913 Reflow Oven)", () => {
    assert.equal(classifyUmpFamily(REFERENCE_UMPS.smtReflowSoldering), "joining");
    const binding = {
      ump: REFERENCE_UMPS.smtReflowSoldering,
      materials: { solderMaterial: REFERENCE_MATERIALS.sac305SolderPaste },
      tools: { reflowOven: REFERENCE_TOOLS.heller1913ReflowOven },
    };

    const report = validateUmpBinding(binding);
    assert.equal(report.valid, true);
    assert.equal(report.diagnostics.length, 0);
    assert.equal(report.shaclViolations.length, 0);

    const wp = makeBaseWorkpiece(REFERENCE_MATERIALS.sac305SolderPaste.name, "SAC305");
    const res = executeUmp({
      stepId: "reflow-1",
      binding,
      workpiece: wp,
      fidelity: "L0-dae",
      parameters: {
        conveyorSpeedMmMin: 750,
        heatedLengthMm: 3200,
        peakTempK: 518.15,
      },
    });

    assert.equal(res.fidelityUsed, "L0-dae");
    assert.ok(res.kpiDelta.cycleTimeSec > 100);
    assert.ok(res.kpiDelta.energyKwh > 0);
    assert.ok(res.kpiDelta.co2Kg > 0);
    assert.ok(res.waste.shieldGasLiters > 0);
    assert.ok((res.workpieceOut.materialState.porosityFraction ?? 1) < 0.1);
    assert.ok(res.telemetry.some((t) => Math.abs(t.temperatureK - 518.15) < 0.1));
    assert.ok(res.solverNotes.some((n) => n.includes("T_peak=518.15 K") && n.includes("TAL=")));
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { box, compileToStep, cylinder, subtract, translate } from "@modelscript/cad";
import { createReferenceDroneAssemblySpec, type BrownfieldObstacle } from "@modelscript/manufacturing";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runFactoryAction } from "../src/commands/factory.js";

function aabbOverlaps(
  ax: number,
  ay: number,
  aw: number,
  ad: number,
  bx: number,
  by: number,
  bw: number,
  bd: number,
): boolean {
  return (
    ax - aw / 2 < bx + bw / 2 && ax + aw / 2 > bx - bw / 2 && ay - ad / 2 < by + bd / 2 && ay + ad / 2 > by - bd / 2
  );
}

describe("msx factory CLI actions", () => {
  it("runs plan, layout, simulate, optimize, animate, and emulate on the reference assembly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-factory-cmd-"));
    try {
      // 1. plan
      const planOut = await runFactoryAction({ action: "plan", target: "reference", unitsPerYear: 12000 });
      assert.equal(planOut.exitCode, 0);
      assert.ok(planOut.text.includes("Synthesized & specialized factory plan"));
      const planPayload = planOut.payload as {
        assembly: { targetUnitsPerYear: number };
        abstractPlan: { steps: unknown[] };
        specializedPlan: { totalMachines: number; allocations: Array<{ validationValid: boolean }> };
      };
      assert.equal(planPayload.assembly.targetUnitsPerYear, 12000);
      assert.ok(planPayload.abstractPlan.steps.length >= 9);
      assert.ok(planPayload.specializedPlan.totalMachines >= planPayload.abstractPlan.steps.length);
      assert.ok(planPayload.specializedPlan.allocations.every((a) => a.validationValid));

      // 2. layout
      const layoutDir = path.join(tmpDir, "layout-out");
      const layoutOut = await runFactoryAction({ action: "layout", target: "reference", out: layoutDir });
      assert.equal(layoutOut.exitCode, 0);
      assert.ok(layoutOut.text.includes("Factory layout"));
      const layoutPayload = layoutOut.payload as {
        drcValid: boolean;
        writtenFiles: string[];
        layout: { factoryId: string; stations: unknown[]; robots: unknown[]; agvPaths: unknown[] };
      };
      assert.equal(layoutPayload.drcValid, true);
      assert.ok(layoutPayload.layout.stations.length >= 1);
      assert.ok(layoutPayload.layout.robots.length >= 1);
      assert.ok(layoutPayload.layout.agvPaths.length >= 2);
      assert.equal(layoutPayload.writtenFiles.length, 2);
      const usdaPath = path.join(layoutDir, `${layoutPayload.layout.factoryId}.usda`);
      const amlPath = path.join(layoutDir, `${layoutPayload.layout.factoryId}.aml`);
      assert.equal(fs.existsSync(usdaPath), true);
      assert.equal(fs.existsSync(amlPath), true);
      assert.ok(fs.readFileSync(usdaPath, "utf-8").startsWith("#usda 1.0"));
      assert.ok(fs.readFileSync(amlPath, "utf-8").includes("<CAEXFile"));

      // 3. simulate
      const simOut = await runFactoryAction({
        action: "simulate",
        target: "reference",
        fidelity: "L0-dae",
        horizonHours: 8,
      });
      assert.equal(simOut.exitCode, 0);
      assert.ok(simOut.text.includes("Simulated"));
      const simPayload = simOut.payload as {
        simulation: {
          partsStarted: number;
          partsCompleted: number;
          oee: number;
          totalEnergyKwh: number;
          bottleneckStationId: string;
          intralogisticsMetrics?: {
            assemblyMergesCompleted: number;
          };
        };
      };
      assert.ok(simPayload.simulation.partsStarted > 0);
      assert.ok(simPayload.simulation.partsCompleted > 0);
      assert.ok(simPayload.simulation.oee > 0 && simPayload.simulation.oee <= 1);
      assert.ok(simPayload.simulation.totalEnergyKwh > 0);
      assert.ok(simPayload.simulation.bottleneckStationId.length > 0);
      assert.ok((simPayload.simulation.intralogisticsMetrics?.assemblyMergesCompleted ?? 0) > 0);

      // 4. optimize
      const optOut = await runFactoryAction({
        action: "optimize",
        target: "reference",
        horizonHours: 8,
      });
      assert.equal(optOut.exitCode, 0);
      assert.ok(optOut.text.includes("Optimized"));
      const optPayload = optOut.payload as {
        pushBaseline: { controlPolicy: string; meanWip: number };
        conwipEvaluations: Array<{ controlPolicy: string; wipCap: number; meanWip: number }>;
        optimal: { label: string; experiment: { replications: number; mean: number } };
      };
      assert.equal(optPayload.pushBaseline.controlPolicy, "PUSH");
      assert.ok(optPayload.conwipEvaluations.length >= 2);
      assert.ok(optPayload.optimal.experiment.replications >= 3);

      // 5. animate (SimReady prototypes + studio lighting + 6-DOF robot joint timeSamples)
      const animDir = path.join(tmpDir, "anim-out");
      const animOut = await runFactoryAction({
        action: "animate",
        target: "reference",
        horizonHours: 8,
        out: animDir,
      });
      assert.equal(animOut.exitCode, 0);
      assert.ok(animOut.text.includes("Animated"));
      const animPayload = animOut.payload as {
        factoryId: string;
        trackCount: number;
        eventCount: number;
        writtenFile: string;
        animatedUsda: string;
      };
      assert.ok(animPayload.trackCount > 0);
      assert.ok(animPayload.eventCount > 0);
      assert.equal(fs.existsSync(animPayload.writtenFile), true);
      assert.ok(animPayload.writtenFile.endsWith(`${animPayload.factoryId}.animated.usda`));
      assert.ok(animPayload.animatedUsda.includes("xformOp:translate.timeSamples"));
      assert.ok(animPayload.animatedUsda.includes('def DomeLight "StudioDomeLight"'));
      assert.ok(animPayload.animatedUsda.includes('def DistantLight "KeyDistantLight"'));
      assert.ok(animPayload.animatedUsda.includes('def Scope "Prototypes"'));
      assert.ok(animPayload.animatedUsda.includes('def Scope "Stations"'));
      assert.ok(animPayload.animatedUsda.includes('def Xform "Proto_robot_6dof"'));
      assert.ok(animPayload.animatedUsda.includes('def Xform "J1_Waist"'));
      assert.ok(animPayload.animatedUsda.includes("float3 xformOp:rotateXYZ.timeSamples = {"));

      // 6. emulate
      const emuOut = await runFactoryAction({ action: "emulate", target: "reference" });
      assert.equal(emuOut.exitCode, 0);
      assert.ok(emuOut.text.includes("Emulated 5 closed-loop PLC scan cycles"));
      const emuPayload = emuOut.payload as {
        protocol: string;
        cycleCount: number;
        ticks: Array<{ tickIndex: number; simTimeMs: number; outputs: Record<string, unknown> }>;
        finalOutputs: Record<string, unknown>;
      };
      assert.equal(emuPayload.protocol, "MODBUS_TCP");
      assert.equal(emuPayload.cycleCount, 5);
      assert.equal(emuPayload.ticks.length, 5);
      assert.equal(emuPayload.ticks[1]?.outputs["DO.CycleActive"], true);
      assert.equal(emuPayload.ticks[1]?.outputs["DO.RobotLoadCmd"], true);
      assert.equal(emuPayload.ticks[4]?.outputs["DO.AlarmFault"], true);
      assert.equal(emuPayload.finalOutputs["DO.CycleActive"], false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("loads a custom ProductAssemblySpec from a JSON target file", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-factory-json-"));
    try {
      const customSpec = createReferenceDroneAssemblySpec();
      customSpec.assemblyId = "custom-json-drone-fab";
      customSpec.name = "Custom JSON Drone Fab";
      const jsonPath = path.join(tmpDir, "assembly.json");
      fs.writeFileSync(jsonPath, JSON.stringify(customSpec, null, 2), "utf-8");

      const res = await runFactoryAction({ action: "plan", target: jsonPath, unitsPerYear: 25000 });
      assert.equal(res.exitCode, 0);
      const payload = res.payload as {
        assembly: { assemblyId: string; targetUnitsPerYear: number };
      };
      assert.equal(payload.assembly.assemblyId, "custom-json-drone-fab");
      assert.equal(payload.assembly.targetUnitsPerYear, 25000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts B-Rep features from a STEP (.step) target for plan", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-factory-step-"));
    try {
      const plate = box({ width: 60, height: 40, depth: 12, name: "mounting_plate" });
      const bore = translate(cylinder({ radius: 6, height: 16, name: "center_bore" }), [5, 0, 0]);
      const stepText = compileToStep(subtract(plate, bore), "MountingPlate");
      const stepPath = path.join(tmpDir, "mounting-plate.step");
      fs.writeFileSync(stepPath, stepText, "utf-8");

      const planRes = await runFactoryAction({
        action: "plan",
        target: stepPath,
        unitsPerYear: 5000,
      });
      assert.equal(planRes.exitCode, 0);
      assert.ok(planRes.text.includes("Synthesized & specialized factory plan"));
      const payload = planRes.payload as {
        assembly: {
          targetUnitsPerYear: number;
          parts: Array<{ features: Array<{ kind: string }> }>;
        };
        abstractPlan: { steps: Array<{ umpKind: string }> };
        specializedPlan: {
          totalMachines: number;
          allocations: Array<{ validationValid: boolean; toolManifest: { name: string } }>;
        };
      };
      assert.equal(payload.assembly.targetUnitsPerYear, 5000);
      assert.equal(payload.assembly.parts.length, 1);
      assert.ok(payload.assembly.parts[0]?.features.some((f) => f.kind === "bore"));
      assert.ok(payload.abstractPlan.steps.length >= 2);
      assert.ok(payload.specializedPlan.allocations.every((a) => a.validationValid));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("optimizes layout around brownfield obstacles with zero obstacle and DRC violations", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-factory-opt-"));
    try {
      const baseline = await runFactoryAction({ action: "layout", target: "reference" });
      assert.equal(baseline.exitCode, 0);
      const basePayload = baseline.payload as {
        layout: {
          stations: Array<{ positionMm: [number, number, number] }>;
        };
      };
      const firstStation = basePayload.layout.stations[0];
      assert.ok(firstStation);

      const obstacles: BrownfieldObstacle[] = [
        {
          id: "brownfield-col-1",
          kind: "column",
          xMm: firstStation.positionMm[0],
          yMm: firstStation.positionMm[1],
          widthMm: 800,
          depthMm: 800,
        },
      ];
      const obsPath = path.join(tmpDir, "obstacles.json");
      fs.writeFileSync(obsPath, JSON.stringify(obstacles, null, 2), "utf-8");

      const optOut = await runFactoryAction({
        action: "layout",
        target: "reference",
        optimize: true,
        obstacles: obsPath,
      });
      assert.equal(optOut.exitCode, 0);
      assert.ok(optOut.text.includes("opt="));
      const optPayload = optOut.payload as {
        drcValid: boolean;
        optimization: {
          initialScore: number;
          optimizedScore: number;
          improvementPct: number;
          acceptedMoves: number;
          obstacleViolations: number;
          drcViolations: number;
        };
        layout: {
          stations: Array<{
            instanceId: string;
            positionMm: [number, number, number];
            footprint: { widthMm: number; depthMm: number };
          }>;
        };
      };
      assert.equal(optPayload.drcValid, true);
      assert.equal(optPayload.optimization.obstacleViolations, 0);
      assert.equal(optPayload.optimization.drcViolations, 0);
      assert.ok(optPayload.optimization.optimizedScore <= optPayload.optimization.initialScore);

      for (const st of optPayload.layout.stations) {
        const obs = obstacles[0]!;
        assert.equal(
          aabbOverlaps(
            st.positionMm[0],
            st.positionMm[1],
            st.footprint.widthMm,
            st.footprint.depthMm,
            obs.xMm,
            obs.yMm,
            obs.widthMm,
            obs.depthMm,
          ),
          false,
          `Station ${st.instanceId} overlapped brownfield obstacle`,
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exercises live intralogistics during simulate with --transport=agv and --transport=conveyor", async () => {
    const agvRes = await runFactoryAction({
      action: "simulate",
      target: "reference",
      horizonHours: 8,
      transport: "agv",
    });
    assert.equal(agvRes.exitCode, 0);
    assert.ok(agvRes.text.includes("intralogistics("));
    const agvPayload = agvRes.payload as {
      simulation: {
        partsCompleted: number;
        intralogisticsMetrics?: {
          agvTrips: number;
          assemblyMergesCompleted: number;
        };
      };
      intralogisticsMetrics?: {
        agvTrips: number;
        assemblyMergesCompleted: number;
      };
    };
    assert.ok(agvPayload.simulation.partsCompleted > 0);
    assert.ok((agvPayload.intralogisticsMetrics?.agvTrips ?? 0) > 0);
    assert.ok((agvPayload.intralogisticsMetrics?.assemblyMergesCompleted ?? 0) > 0);

    const convRes = await runFactoryAction({
      action: "simulate",
      target: "reference",
      horizonHours: 8,
      transport: "conveyor",
    });
    assert.equal(convRes.exitCode, 0);
    const convPayload = convRes.payload as {
      simulation: { partsCompleted: number };
      intralogisticsMetrics?: {
        conveyorTransfers: number;
        assemblyMergesCompleted: number;
      };
    };
    assert.ok(convPayload.simulation.partsCompleted > 0);
    assert.ok((convPayload.intralogisticsMetrics?.conveyorTransfers ?? 0) > 0);
    assert.ok((convPayload.intralogisticsMetrics?.assemblyMergesCompleted ?? 0) > 0);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { box, compileToStep, cylinder, subtract } from "@modelscript/cad";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import { runWithWorkspaceRoot } from "../src/tools/shared.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

describe("Factory Engineering MCP Tools", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;

  it("factory_design_from_assembly supports reference, STEP/QIF, and SysML/BOM inputs", async () => {
    const refRes = await tools["factory_design_from_assembly"]!.handler({
      assembly: "reference",
      targetUnitsPerYear: 12000,
    });
    assert.ok(!refRes.isError, refRes.content[0]?.text);
    const refData = JSON.parse(refRes.content[0]!.text) as {
      assembly: { assemblyId: string; targetUnitsPerYear: number };
      abstractPlan: { steps: unknown[] };
      specializedPlan: { totalMachines: number; allocations: Array<{ validationValid: boolean }> };
    };
    assert.equal(refData.assembly.assemblyId, "drone-avionics-motor-pod");
    assert.equal(refData.assembly.targetUnitsPerYear, 12000);
    assert.ok(refData.abstractPlan.steps.length >= 9);
    assert.ok(refData.specializedPlan.allocations.every((a) => a.validationValid));

    const stepRes = await tools["factory_design_from_assembly"]!.handler({
      assemblyName: "Ti Bracket Cell",
      stepText: `
ISO-10303-21;
DATA;
#10 = PRODUCT('TI-BRK-1','Bracket','Ti-6Al-4V bracket',(#1));
#20 = CARTESIAN_POINT('o',(0.0,0.0,0.0));
#21 = CARTESIAN_POINT('c',(80.0,60.0,40.0));
#31 = CYLINDRICAL_SURFACE('bore_1',#20,10.0);
ENDSEC;
`,
      qifXml: `
<QIFDocument>
  <Characteristics>
    <CharacteristicDefinition id="QIF-1">
      <Name>Main Bore</Name>
      <NominalValue>20.0</NominalValue>
      <PlusTolerance>0.02</PlusTolerance>
      <MinusTolerance>0.02</MinusTolerance>
    </CharacteristicDefinition>
  </Characteristics>
</QIFDocument>
`,
      targetUnitsPerYear: 6000,
    });
    assert.ok(!stepRes.isError, stepRes.content[0]?.text);
    const stepData = JSON.parse(stepRes.content[0]!.text) as {
      assembly: { parts: Array<{ partNumber: string; materialHint: string }> };
      specializedPlan: { totalMachines: number };
    };
    assert.equal(stepData.assembly.parts[0]?.partNumber, "TI-BRK-1");
    assert.equal(stepData.assembly.parts[0]?.materialHint, "Ti-6Al-4V");
    assert.ok(stepData.specializedPlan.totalMachines >= 1);

    const sysmlRes = await tools["factory_design_from_assembly"]!.handler({
      assemblyName: "SysML Pod",
      sysmlText: `
package Pod {
  part def Housing { attribute partNumber = "HSG-1"; }
  part def Pcb { attribute partNumber = "PCB-1"; }
  part def Assembly {
    part h : Housing;
    part p : Pcb;
    connect h.mount to p.edge;
  }
}
`,
      bomRows: [
        { partNumber: "HSG-1", material: "PEEK 450G", kind: "polymer", annualVolume: 5000 },
        { partNumber: "PCB-1", material: "FR4 / SAC305", kind: "pcb", annualVolume: 5000 },
      ],
    });
    assert.ok(!sysmlRes.isError, sysmlRes.content[0]?.text);
    const sysmlData = JSON.parse(sysmlRes.content[0]!.text) as {
      assembly: { parts: unknown[]; joins: unknown[] };
    };
    assert.equal(sysmlData.assembly.parts.length, 2);
    assert.equal(sysmlData.assembly.joins.length, 1);
  });

  it("factory_place_and_route places cells, routes AGVs, checks DRC, and exports USDA/AML", async () => {
    const res = await tools["factory_place_and_route"]!.handler({
      assembly: "reference",
      exportUsda: true,
      exportAml: true,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      drcValid: boolean;
      drcViolations: unknown[];
      layout: { stations: unknown[]; robots: unknown[]; buffers: unknown[]; agvPaths: unknown[] };
      usda: string;
      aml: string;
    };
    assert.equal(data.drcValid, true);
    assert.equal(data.drcViolations.length, 0);
    assert.ok(data.layout.stations.length >= 1);
    assert.ok(data.layout.robots.length >= 1);
    assert.ok(data.layout.buffers.length >= 1);
    assert.ok(data.layout.agvPaths.length >= 2);
    assert.ok(data.usda.startsWith("#usda 1.0"));
    assert.ok(data.aml.includes("<CAEXFile"));
  });

  it("factory_simulate_hybrid runs DES+UMP simulation under CONWIP policy", async () => {
    const res = await tools["factory_simulate_hybrid"]!.handler({
      assembly: "reference",
      horizonHours: 8,
      controlPolicy: "CONWIP",
      wipCap: 4,
      dispatchRule: "SPT",
      fidelity: "L0-dae",
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      partsStarted: number;
      partsCompleted: number;
      meanWip: number;
      oee: number;
      totalEnergyKwh: number;
      bottleneckStationId: string;
      animationEventCount: number;
    };
    assert.ok(data.partsStarted > 0);
    assert.ok(data.partsCompleted > 0);
    assert.ok(data.meanWip <= 4.0 + 1e-6);
    assert.ok(data.oee > 0 && data.oee <= 1);
    assert.ok(data.totalEnergyKwh > 0);
    assert.ok(data.bottleneckStationId.length > 0);
    assert.ok(data.animationEventCount > 0);
  });

  it("factory_optimize_capacity runs replicated experiments and fits throughput distribution", async () => {
    const res = await tools["factory_optimize_capacity"]!.handler({
      assembly: "reference",
      horizonHours: 8,
      wipCaps: [4, 8],
      capacityMultipliers: [1, 2],
      minReplications: 3,
      maxReplications: 4,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      recommended: {
        label: string;
        experiment: { replications: number; mean: number };
        distribution: { kind: string; mean: number; ksDistance: number };
      };
      distributionSummary: { kind: string; mean: number };
      scenarios: Array<{ controlPolicy: string; label: string }>;
    };
    assert.ok(data.scenarios.some((s) => s.controlPolicy === "PUSH"));
    assert.ok(data.scenarios.some((s) => s.controlPolicy === "CONWIP"));
    assert.ok(data.recommended.experiment.replications >= 3);
    assert.ok(["exponential", "normal", "lognormal", "weibull"].includes(data.recommended.distribution.kind));
    assert.ok(data.distributionSummary.mean > 0);
  });

  it("factory_export_usd_animation compiles animation tracks and exports time-sampled OpenUSD", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "msx-mcp-factory-usd-"));
    try {
      const res = await runWithWorkspaceRoot(tmpRoot, () =>
        tools["factory_export_usd_animation"]!.handler({
          assembly: "reference",
          horizonHours: 8,
          fps: 30,
          outPath: "exports/drone-factory.animated.usda",
        }),
      );
      assert.ok(!res.isError, res.content[0]?.text);
      const data = JSON.parse(res.content[0]!.text) as {
        fps: number;
        trackCount: number;
        eventCount: number;
        writtenPath: string;
        usda: string;
      };
      assert.equal(data.fps, 30);
      assert.ok(data.trackCount > 0);
      assert.ok(data.eventCount > 0);
      assert.equal(fs.existsSync(data.writtenPath), true);
      assert.ok(data.usda.startsWith("#usda 1.0"));
      assert.ok(data.usda.includes("xformOp:translate.timeSamples"));
      assert.ok(data.usda.includes('def DomeLight "StudioDomeLight"'));
      assert.ok(data.usda.includes('def DistantLight "KeyDistantLight"'));
      assert.ok(data.usda.includes('def Scope "Prototypes"'));
      assert.ok(data.usda.includes('def Scope "Stations"'));
      assert.ok(data.usda.includes('def Xform "J1_Waist"'));
      assert.ok(data.usda.includes("float3 xformOp:rotateXYZ.timeSamples = {"));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("factory_design_from_assembly extracts OCCT B-Rep features from AP242 STEP and specializes against expanded catalog", async () => {
    const housing = subtract(
      box({ width: 60, height: 40, depth: 20, name: "GearHousing" }),
      cylinder({ radius: 10, height: 24, name: "BearingBore" }),
    );
    const stepText = compileToStep(housing, "GearHousing", {
      schema: "AP242",
      pmi: {
        datums: [{ label: "A", featureName: "BasePlane", anchor: [0, 0, -10], normal: [0, 0, -1] }],
        tolerances: [
          {
            id: "C_BORE_POS",
            name: "BearingBore_Position",
            characteristic: "POSITION_TOLERANCE",
            zoneValue: 0.02,
            datumRefs: ["A"],
            anchor: [10, 0, 0],
          },
        ],
      },
    });

    const occtRes = await tools["factory_design_from_assembly"]!.handler({
      assemblyName: "GearHousing Cell",
      stepText,
      qifXml: `
<QIFDocument>
  <Characteristics>
    <CharacteristicDefinition id="QIF-BORE-1">
      <Name>Bearing Bore</Name>
      <NominalValue>20.0</NominalValue>
      <PlusTolerance>0.004</PlusTolerance>
      <MinusTolerance>0.004</MinusTolerance>
    </CharacteristicDefinition>
  </Characteristics>
</QIFDocument>
`,
      targetUnitsPerYear: 4000,
    });
    assert.ok(!occtRes.isError, occtRes.content[0]?.text);
    const occtData = JSON.parse(occtRes.content[0]!.text) as {
      brepOcctUsed?: boolean;
      catalogSize: number;
      assembly: {
        parts: Array<{
          tightestToleranceMm: number;
          features: Array<{ kind: string; nominalMm: number; qifCharacteristicId?: string }>;
        }>;
      };
      specializedPlan: { allocations: Array<{ validationValid: boolean; toolManifest: { name: string } }> };
    };
    assert.equal(occtData.brepOcctUsed, true);
    assert.ok(occtData.catalogSize >= 50);
    const bore = occtData.assembly.parts[0]?.features.find((f) => f.kind === "bore");
    assert.ok(bore, "Expected recognized bore feature from AP242 B-Rep");
    assert.equal(bore.nominalMm, 20);
    assert.ok(occtData.assembly.parts[0]!.tightestToleranceMm <= 0.004);
    assert.ok(occtData.specializedPlan.allocations.every((a) => a.validationValid));

    const noOcctRes = await tools["factory_design_from_assembly"]!.handler({
      assemblyName: "GearHousing Fallback",
      stepText,
      useBrepOcct: false,
      targetUnitsPerYear: 4000,
    });
    assert.ok(!noOcctRes.isError, noOcctRes.content[0]?.text);
    const noOcctData = JSON.parse(noOcctRes.content[0]!.text) as { brepOcctUsed?: boolean; catalogSize: number };
    assert.equal(noOcctData.brepOcctUsed, false);
    assert.ok(noOcctData.catalogSize >= 50);
  });

  it("factory_place_and_route optimizes layout and avoids brownfield obstacles", async () => {
    const obstacles = [
      { id: "col-1", kind: "column" as const, xMm: 3500, yMm: 5200, widthMm: 700, depthMm: 700 },
      { id: "util-1", kind: "utility" as const, xMm: 7500, yMm: 5200, widthMm: 900, depthMm: 800 },
    ];
    const res = await tools["factory_place_and_route"]!.handler({
      assembly: "reference",
      targetUnitsPerYear: 1000,
      optimize: true,
      obstacles,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      drcValid: boolean;
      layout: {
        stations: Array<{ positionMm: [number, number, number]; footprint: { widthMm: number; depthMm: number } }>;
      };
      optimization?: {
        initialScore: number;
        optimizedScore: number;
        improvementPct: number;
        acceptedMoves: number;
        obstacleViolations: number;
        drcViolations: number;
      };
    };
    assert.ok(data.optimization, "Expected optimization summary");
    assert.ok(data.optimization.optimizedScore <= data.optimization.initialScore);
    assert.equal(data.optimization.obstacleViolations, 0);
    assert.equal(data.optimization.drcViolations, 0);
    assert.equal(data.drcValid, true);
  });

  it("factory_simulate_hybrid supports DAG intralogistics across conveyor, AGV, and AS/RS modes", async () => {
    const convRes = await tools["factory_simulate_hybrid"]!.handler({
      assembly: "reference",
      horizonHours: 8,
      enableDagIntralogistics: true,
      transport: "conveyor",
    });
    assert.ok(!convRes.isError, convRes.content[0]?.text);
    const convData = JSON.parse(convRes.content[0]!.text) as {
      partsCompleted: number;
      intralogisticsMetrics?: {
        conveyorTransfers: number;
        agvTrips: number;
        asrsOps: number;
        assemblyMergesCompleted: number;
      };
    };
    assert.ok(convData.partsCompleted > 0);
    assert.ok(convData.intralogisticsMetrics);
    assert.ok(convData.intralogisticsMetrics.conveyorTransfers > 0);
    assert.ok(convData.intralogisticsMetrics.assemblyMergesCompleted > 0);

    const agvRes = await tools["factory_simulate_hybrid"]!.handler({
      assembly: "reference",
      horizonHours: 8,
      transport: "agv",
    });
    assert.ok(!agvRes.isError, agvRes.content[0]?.text);
    const agvData = JSON.parse(agvRes.content[0]!.text) as {
      intralogisticsMetrics?: { agvTrips: number };
    };
    assert.ok(agvData.intralogisticsMetrics && agvData.intralogisticsMetrics.agvTrips > 0);

    const asrsRes = await tools["factory_simulate_hybrid"]!.handler({
      assembly: "reference",
      horizonHours: 8,
      transport: "asrs",
    });
    assert.ok(!asrsRes.isError, asrsRes.content[0]?.text);
    const asrsData = JSON.parse(asrsRes.content[0]!.text) as {
      intralogisticsMetrics?: { asrsOps: number };
    };
    assert.ok(asrsData.intralogisticsMetrics && asrsData.intralogisticsMetrics.asrsOps > 0);
  });

  it("factory_export_usd_animation supports richSimReady=false legacy time-sampled USD export", async () => {
    const res = await tools["factory_export_usd_animation"]!.handler({
      assembly: "reference",
      horizonHours: 8,
      fps: 24,
      richSimReady: false,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as { fps: number; usda: string };
    assert.equal(data.fps, 24);
    assert.ok(data.usda.startsWith("#usda 1.0"));
    assert.ok(data.usda.includes("xformOp:translate.timeSamples"));
    assert.equal(data.usda.includes('def DomeLight "StudioDomeLight"'), false);
    assert.equal(data.usda.includes('def Scope "Prototypes"'), false);
  });
});

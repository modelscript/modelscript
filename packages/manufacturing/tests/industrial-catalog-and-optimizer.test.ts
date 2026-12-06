// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { synthesizeAbstractProcessPlan } from "../src/capp/capp-synthesizer.js";
import type { ProductAssemblySpec } from "../src/capp/product-spec.js";
import { specializeProcessPlan } from "../src/capp/specializer.js";
import { validateUmpBinding } from "../src/compatibility.js";
import { optimizeFactoryLayout, type BrownfieldObstacle } from "../src/factory/layout-optimizer.js";
import type { FactoryFloorShell } from "../src/factory/layout-types.js";
import type { FactoryFlowEdge, FactoryStationInput } from "../src/factory/placer.js";
import {
  getExpandedIndustrialCatalog,
  getIndustrialMachineFootprint,
  INDUSTRIAL_CATALOG_SUMMARY,
} from "../src/industrial-catalog.js";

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

describe("@modelscript/manufacturing expanded industrial catalog & layout optimizer", () => {
  it("provides 54+ valid UMP (>=12), material (>=20), and vendor tool (>=24) manifests with footprints", () => {
    const catalog = getExpandedIndustrialCatalog();
    assert.ok(catalog.length >= 54, `Expected >= 54 entries, got ${catalog.length}`);

    const umps = catalog.filter((m) => m.manufacturing?.kind === "ump");
    const materials = catalog.filter((m) => m.manufacturing?.kind === "material");
    const tools = catalog.filter((m) => m.manufacturing?.kind === "tool");

    assert.ok(umps.length >= 12, `Expected >= 12 UMPs, got ${umps.length}`);
    assert.ok(materials.length >= 20, `Expected >= 20 materials, got ${materials.length}`);
    assert.ok(tools.length >= 24, `Expected >= 24 tools, got ${tools.length}`);

    assert.equal(INDUSTRIAL_CATALOG_SUMMARY.umpCount, umps.length);
    assert.equal(INDUSTRIAL_CATALOG_SUMMARY.materialCount, materials.length);
    assert.equal(INDUSTRIAL_CATALOG_SUMMARY.toolCount, tools.length);
    assert.equal(INDUSTRIAL_CATALOG_SUMMARY.totalCount, catalog.length);

    // Ensure unique package names
    const uniqueNames = new Set(catalog.map((m) => m.name));
    assert.equal(uniqueNames.size, catalog.length);

    // Check required 24 industrial machine vendors are represented
    const requiredVendors = [
      "DMG MORI",
      "Mazak",
      "Haas",
      "Makino",
      "Hermle",
      "Okuma",
      "Mitsubishi EDM",
      "Studer",
      "EOS",
      "SLM Solutions",
      "Renishaw",
      "Optomec",
      "IPSEN",
      "Seco/Warwick",
      "Arburg",
      "Engel",
      "Amada",
      "Trumpf",
      "Schuler",
      "Heller",
      "ASMPT",
      "Fuji",
      "KUKA",
      "FANUC",
    ];
    const toolText = tools.map((t) => `${t.name} ${t.description ?? ""}`).join("\n");
    for (const vendor of requiredVendors) {
      assert.ok(toolText.includes(vendor), `Expected vendor '${vendor}' in expanded tool catalog`);
    }

    // Check every tool has envelope, cost metrics, and a valid MachineFootprintSpec
    for (const tool of tools) {
      const env = tool.manufacturing?.envelope;
      assert.ok(env?.workVolumeMm && env.workVolumeMm.length === 3, `Missing workVolumeMm on ${tool.name}`);
      assert.ok((env.toleranceMinMm ?? 0) > 0, `Missing toleranceMinMm on ${tool.name}`);
      assert.ok((env.roughnessMinUm ?? 0) > 0, `Missing roughnessMinUm on ${tool.name}`);
      assert.ok((env.maxPowerKw ?? 0) > 0, `Missing maxPowerKw on ${tool.name}`);
      assert.ok((env.metrics?.["capexUsd"] ?? 0) > 0, `Missing capexUsd on ${tool.name}`);
      assert.ok((env.metrics?.["hourlyRateUsd"] ?? 0) > 0, `Missing hourlyRateUsd on ${tool.name}`);

      const fp = getIndustrialMachineFootprint(tool.name);
      assert.ok(fp.widthMm > 0 && fp.depthMm > 0 && fp.heightMm > 0);
      assert.ok(fp.operatorClearanceMm > 0 && fp.maintenanceClearanceMm > 0);
      assert.ok(fp.powerKw > 0);
    }

    assert.throws(() => getIndustrialMachineFootprint("@mfg-tool/non-existent-machine"));
  });

  it("validates cross-domain bindings across expanded non-reference UMPs, materials, and vendors", () => {
    const catalog = getExpandedIndustrialCatalog();
    const byName = new Map(catalog.map((m) => [m.name, m]));

    const pairs: Array<{
      ump: string;
      matSlot: string;
      mat: string;
      toolSlot: string;
      tool: string;
    }> = [
      {
        ump: "@mfg-process/cnc-5axis-milling",
        matSlot: "workpieceMaterial",
        mat: "@mfg-material/ss-316l",
        toolSlot: "machineTool",
        tool: "@mfg-tool/dmg-mori-dmu50-5axis",
      },
      {
        ump: "@mfg-process/cnc-turning-millturn",
        matSlot: "workpieceMaterial",
        mat: "@mfg-material/steel-4140",
        toolSlot: "turningCenter",
        tool: "@mfg-tool/okuma-multus-u3000",
      },
      {
        ump: "@mfg-process/wire-edm",
        matSlot: "workpieceMaterial",
        mat: "@mfg-material/tool-steel-d2",
        toolSlot: "edmMachine",
        tool: "@mfg-tool/mitsubishi-mv1200r-wedm",
      },
      {
        ump: "@mfg-process/surface-grinding",
        matSlot: "workpieceMaterial",
        mat: "@mfg-material/ss-17-4ph",
        toolSlot: "grinder",
        tool: "@mfg-tool/studer-s33-grinder",
      },
      {
        ump: "@mfg-process/ded-additive",
        matSlot: "feedstockMaterial",
        mat: "@mfg-material/in718",
        toolSlot: "dedMachine",
        tool: "@mfg-tool/optomec-lens-850r-ded",
      },
      {
        ump: "@mfg-process/vacuum-heat-treat",
        matSlot: "workpieceMaterial",
        mat: "@mfg-material/ss-17-4ph",
        toolSlot: "furnace",
        tool: "@mfg-tool/ipsen-titan-h2-furnace",
      },
      {
        ump: "@mfg-process/injection-molding",
        matSlot: "polymerMaterial",
        mat: "@mfg-material/ultem-9085",
        toolSlot: "moldingMachine",
        tool: "@mfg-tool/engel-victory-200-molding",
      },
      {
        ump: "@mfg-process/sheet-metal-stamping",
        matSlot: "sheetMaterial",
        mat: "@mfg-material/al-6061-t6",
        toolSlot: "stampingPress",
        tool: "@mfg-tool/amada-eg-6013-servo-press",
      },
      {
        ump: "@mfg-process/robotic-laser-welding",
        matSlot: "workpieceMaterial",
        mat: "@mfg-material/ss-316l",
        toolSlot: "laserWeldingCell",
        tool: "@mfg-tool/trumpf-trulaser-cell-3000",
      },
      {
        ump: "@mfg-process/robotic-laser-welding",
        matSlot: "workpieceMaterial",
        mat: "@mfg-material/al-6061-t6",
        toolSlot: "laserWeldingCell",
        tool: "@mfg-tool/fanuc-m20id-laser-cell",
      },
    ];

    for (const pair of pairs) {
      const ump = byName.get(pair.ump);
      const mat = byName.get(pair.mat);
      const tool = byName.get(pair.tool);
      assert.ok(ump && mat && tool, `Missing catalog entry for ${pair.ump} / ${pair.mat} / ${pair.tool}`);

      const report = validateUmpBinding({
        ump,
        materials: { [pair.matSlot]: mat },
        tools: { [pair.toolSlot]: tool },
      });
      assert.equal(
        report.valid,
        true,
        `Expected valid binding for ${pair.ump} + ${pair.mat} + ${pair.tool}: ${report.diagnostics.map((d) => d.message).join("; ")}`,
      );
    }
  });

  it("specializeProcessPlan selects non-reference expanded catalog materials and tools", () => {
    const catalog = getExpandedIndustrialCatalog();
    const ss316l = catalog.find((m) => m.name === "@mfg-material/ss-316l");
    const makino = catalog.find((m) => m.name === "@mfg-tool/makino-a51nx-hmc");
    const trumpf = catalog.find((m) => m.name === "@mfg-tool/trumpf-trulaser-cell-3000");
    const fanuc = catalog.find((m) => m.name === "@mfg-tool/fanuc-m20id-laser-cell");
    const ipsen = catalog.find((m) => m.name === "@mfg-tool/ipsen-titan-h2-furnace");
    const slm = catalog.find((m) => m.name === "@mfg-tool/slm-280-twin-lpbf");
    const cnc5Axis = catalog.find((m) => m.name === "@mfg-process/cnc-5axis-milling");
    const laserWeld = catalog.find((m) => m.name === "@mfg-process/robotic-laser-welding");
    const lpbf = catalog.find((m) => m.name === "@mfg-process/lpbf-additive");
    const ht = catalog.find((m) => m.name === "@mfg-process/vacuum-heat-treat");

    assert.ok(ss316l && makino && trumpf && fanuc && ipsen && slm && cnc5Axis && laserWeld && lpbf && ht);

    const spec: ProductAssemblySpec = {
      assemblyId: "ss316l-valve-manifold",
      name: "316L Precision Valve Manifold",
      targetUnitsPerYear: 4000,
      shiftsPerDay: 2,
      operatingDaysPerYear: 250,
      parts: [
        {
          partId: "valve-body",
          partNumber: "VLV-316L-01",
          name: "316L Precision Valve Body",
          materialHint: "316L SS",
          boundingBoxMm: [140, 110, 85],
          volumeMm3: 240000,
          massKg: 1.92,
          annualVolume: 4000,
          features: [
            {
              featureId: "vlv-bore-1",
              kind: "bore",
              nominalMm: 32,
              tolerancePlusMm: 0.003,
              toleranceMinusMm: 0.003,
              targetRoughnessRaUm: 0.25,
            },
          ],
          tightestToleranceMm: 0.003,
          targetRoughnessRaUm: 0.25,
        },
      ],
      joins: [],
    };

    const abstractPlan = synthesizeAbstractProcessPlan(spec);
    const specialized = specializeProcessPlan(abstractPlan, {
      catalogUmps: [cnc5Axis, lpbf, ht, laserWeld],
      catalogMaterials: [ss316l],
      catalogTools: [makino, trumpf, fanuc, ipsen, slm],
      targetOee: 0.85,
    });

    assert.equal(specialized.allocations.length, abstractPlan.steps.length);
    const cncAlloc = specialized.allocations.find((a) => a.umpKind === "cnc");
    assert.ok(cncAlloc);
    assert.equal(cncAlloc.validationValid, true);
    assert.equal(cncAlloc.materialManifest.name, "@mfg-material/ss-316l");
    assert.equal(cncAlloc.toolManifest.name, "@mfg-tool/makino-a51nx-hmc");
    assert.equal(cncAlloc.umpManifest.name, "@mfg-process/cnc-5axis-milling");

    // Also specialize a plan with a welding join against the full expanded catalog tools/materials
    const weldPlan = synthesizeAbstractProcessPlan({
      ...spec,
      joins: [
        {
          joinId: "manifold-cap-weld",
          parentPartId: "valve-body",
          childPartId: "valve-body",
          joinKind: "weld",
        },
      ],
    });
    const fullTools = catalog.filter((m) => m.manufacturing?.kind === "tool");
    const fullMaterials = catalog.filter((m) => m.manufacturing?.kind === "material");
    const specializedFull = specializeProcessPlan(weldPlan, {
      catalogMaterials: fullMaterials,
      catalogTools: fullTools,
    });

    for (const alloc of specializedFull.allocations) {
      assert.equal(alloc.validationValid, true, `Expected valid binding for ${alloc.stepId}`);
    }
    const tightCnc = specializedFull.allocations.find((a) => a.umpKind === "cnc");
    assert.ok(tightCnc);
    assert.ok(
      tightCnc.toolManifest.name !== "@mfg-tool/haas-vf2-carbide-10mm",
      `Expected tighter-tolerance expanded CNC machine instead of Haas VF-2, got ${tightCnc.toolManifest.name}`,
    );
  });

  it("optimizes factory layout to reduce material-handling score with 0 DRC and 0 brownfield obstacle violations", () => {
    const stations: FactoryStationInput[] = [
      {
        stationId: "st-lpbf",
        label: "SLM 280 LPBF",
        umpKind: "lpbf",
        machinePackage: "@mfg-tool/slm-280-twin-lpbf",
        count: 1,
        footprint: getIndustrialMachineFootprint("@mfg-tool/slm-280-twin-lpbf"),
      },
      {
        stationId: "st-ht",
        label: "IPSEN Titan H2",
        umpKind: "heat-treat",
        machinePackage: "@mfg-tool/ipsen-titan-h2-furnace",
        count: 1,
        footprint: getIndustrialMachineFootprint("@mfg-tool/ipsen-titan-h2-furnace"),
      },
      {
        stationId: "st-cnc",
        label: "DMG MORI DMU 50",
        umpKind: "cnc",
        machinePackage: "@mfg-tool/dmg-mori-dmu50-5axis",
        count: 1,
        footprint: getIndustrialMachineFootprint("@mfg-tool/dmg-mori-dmu50-5axis"),
      },
      {
        stationId: "st-weld",
        label: "Trumpf TruLaser Cell",
        umpKind: "joining",
        machinePackage: "@mfg-tool/trumpf-trulaser-cell-3000",
        count: 1,
        footprint: getIndustrialMachineFootprint("@mfg-tool/trumpf-trulaser-cell-3000"),
      },
      {
        stationId: "st-grind",
        label: "Studer S33 Grinder",
        umpKind: "cnc",
        machinePackage: "@mfg-tool/studer-s33-grinder",
        count: 1,
        footprint: getIndustrialMachineFootprint("@mfg-tool/studer-s33-grinder"),
      },
    ];

    // Heavy cross-flow between st-lpbf <-> st-grind and st-cnc <-> st-weld on a 2-row shell
    const flowEdges: FactoryFlowEdge[] = [
      { fromStationId: "st-lpbf", toStationId: "st-ht", partsPerHour: 10 },
      { fromStationId: "st-ht", toStationId: "st-cnc", partsPerHour: 12 },
      { fromStationId: "st-cnc", toStationId: "st-weld", partsPerHour: 35 },
      { fromStationId: "st-weld", toStationId: "st-grind", partsPerHour: 40 },
      { fromStationId: "st-lpbf", toStationId: "st-grind", partsPerHour: 45 },
    ];

    const shell: FactoryFloorShell = {
      widthMm: 16000,
      depthMm: 15000,
      ceilingHeightMm: 7000,
      aisleWidthMm: 2400,
      maxPowerKw: 400,
      loadingDockMm: [400, 1700, 0],
      shippingDockMm: [15600, 13000, 0],
    };

    // Place brownfield columns directly in the path of initial station placement
    const obstacles: BrownfieldObstacle[] = [
      { id: "col-a", kind: "column", xMm: 3500, yMm: 5400, widthMm: 700, depthMm: 700 },
      { id: "col-b", kind: "column", xMm: 8500, yMm: 5400, widthMm: 700, depthMm: 700 },
      { id: "util-1", kind: "utility", xMm: 5500, yMm: 10500, widthMm: 1000, depthMm: 800 },
    ];

    const resultA = optimizeFactoryLayout(stations, flowEdges, shell, {
      iterations: 1600,
      seed: 2026,
      obstacles,
    });
    const resultB = optimizeFactoryLayout(stations, flowEdges, shell, {
      iterations: 1600,
      seed: 2026,
      obstacles,
    });

    // Determinism
    assert.equal(resultA.optimizedScore, resultB.optimizedScore);
    assert.equal(resultA.acceptedMoves, resultB.acceptedMoves);

    // Objective reduction, DRC validity, and obstacle avoidance
    assert.ok(
      resultA.optimizedScore < resultA.initialScore,
      `Expected optimizedScore (${resultA.optimizedScore}) < initialScore (${resultA.initialScore})`,
    );
    assert.ok(resultA.improvementPct > 0);
    assert.equal(resultA.drcViolations, 0);
    assert.equal(resultA.obstacleViolations, 0);
    assert.equal(resultA.optimizedLayout.drcViolations.filter((v) => v.severity === "error").length, 0);

    // Independently verify 0 footprint overlaps against all brownfield obstacles
    for (const obs of obstacles) {
      for (const st of resultA.optimizedLayout.stations) {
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
          `Station ${st.instanceId} overlaps obstacle ${obs.id}`,
        );
      }
      for (const buf of resultA.optimizedLayout.buffers) {
        assert.equal(
          aabbOverlaps(
            buf.positionMm[0],
            buf.positionMm[1],
            buf.widthMm,
            buf.depthMm,
            obs.xMm,
            obs.yMm,
            obs.widthMm,
            obs.depthMm,
          ),
          false,
          `Buffer ${buf.bufferId} overlaps obstacle ${obs.id}`,
        );
      }
    }

    // Also verify optimization improves a clean obstacle-free layout
    const cleanResult = optimizeFactoryLayout(stations, flowEdges, shell, {
      iterations: 1200,
      seed: 77,
    });
    assert.ok(
      cleanResult.optimizedScore <= cleanResult.initialScore,
      `Expected optimizedScore (${cleanResult.optimizedScore}) <= initialScore (${cleanResult.initialScore})`,
    );
    assert.equal(cleanResult.drcViolations, 0);
    assert.equal(cleanResult.obstacleViolations, 0);
  });
});

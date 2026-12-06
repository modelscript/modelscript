// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileFactoryAnimationBundle, type AnimationEventInput } from "../src/factory/animation-track.js";
import type { FactoryFloorShell, PlacedStation } from "../src/factory/layout-types.js";
import {
  placeFactoryCells,
  validateFactoryDrc,
  type FactoryFlowEdge,
  type FactoryStationInput,
} from "../src/factory/placer.js";
import { ROBOT_REACH_MM, ROBOT_URDF_PACKAGE, routeFactoryMaterialHandling } from "../src/factory/router.js";
import { exportFactoryLayoutToAml, exportFactoryLayoutToUsda } from "../src/factory/scene-export.js";

function makeSampleStations(): FactoryStationInput[] {
  // Intentionally provided out of topological flow order (cmm before cnc before lpbf)
  return [
    {
      stationId: "op40-cmm",
      label: "Zeiss Contura CMM",
      umpKind: "CMMInspection",
      machinePackage: "@mfg-tool/zeiss-contura",
      count: 1,
      footprint: {
        widthMm: 1600,
        depthMm: 1400,
        heightMm: 2200,
        operatorClearanceMm: 1000,
        maintenanceClearanceMm: 500,
        powerKw: 6,
        compressedAirLpm: 120,
      },
    },
    {
      stationId: "op30-cnc",
      label: "Haas VF-2TR 5-Axis",
      umpKind: "CNCMilling",
      machinePackage: "@mfg-tool/haas-vf2",
      count: 2,
      footprint: {
        widthMm: 2200,
        depthMm: 1900,
        heightMm: 2600,
        operatorClearanceMm: 1200,
        maintenanceClearanceMm: 600,
        powerKw: 22.4,
        compressedAirLpm: 250,
        urdfAssetUri: "package://mfg_tools/haas_vf2.urdf",
      },
    },
    {
      stationId: "op10-lpbf",
      label: "EOS M290 LPBF",
      umpKind: "LaserPowderBedFusion",
      machinePackage: "@mfg-tool/eos-m290",
      count: 2,
      footprint: {
        widthMm: 2100,
        depthMm: 1800,
        heightMm: 2450,
        operatorClearanceMm: 1100,
        maintenanceClearanceMm: 600,
        powerKw: 8.5,
        exhaustCfm: 400,
        inertGas: true,
      },
    },
    {
      stationId: "op20-ht",
      label: "Vacuum Stress Relief Furnace",
      umpKind: "HeatTreatment",
      machinePackage: "@mfg-tool/vac-furnace-400",
      count: 1,
      footprint: {
        widthMm: 1800,
        depthMm: 1600,
        heightMm: 2300,
        operatorClearanceMm: 1000,
        maintenanceClearanceMm: 600,
        powerKw: 35,
        inertGas: true,
      },
    },
  ];
}

function makeSampleFlows(): FactoryFlowEdge[] {
  return [
    { fromStationId: "op10-lpbf", toStationId: "op20-ht", partsPerHour: 12 },
    { fromStationId: "op20-ht", toStationId: "op30-cnc", partsPerHour: 12 },
    { fromStationId: "op30-cnc", toStationId: "op40-cmm", partsPerHour: 10 },
  ];
}

function segmentIntersectsBox(
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  station: PlacedStation,
): boolean {
  const [sx, sy] = station.positionMm;
  const xMin = sx - station.footprint.widthMm / 2;
  const xMax = sx + station.footprint.widthMm / 2;
  const yMin = sy - station.footprint.depthMm / 2;
  const yMax = sy + station.footprint.depthMm / 2;

  if (Math.abs(p1[1] - p2[1]) < 1e-6) {
    const y = p1[1];
    return y > yMin && y < yMax && Math.max(p1[0], p2[0]) > xMin && Math.min(p1[0], p2[0]) < xMax;
  }
  const x = p1[0];
  return x > xMin && x < xMax && Math.max(p1[1], p2[1]) > yMin && Math.min(p1[1], p2[1]) < yMax;
}

describe("@modelscript/manufacturing Factory Floor Layout, Routing, Export & Animation", () => {
  it("topologically places cells, sizes shell, inserts buffers, and passes DRC with zero violations", () => {
    const stations = makeSampleStations();
    const flows = makeSampleFlows();

    const layout = placeFactoryCells({
      factoryId: "ti64-bracket-fab",
      stations,
      flows,
    });

    assert.equal(layout.factoryId, "ti64-bracket-fab");
    assert.equal(layout.stations.length, 6);
    assert.equal(layout.buffers.length, 3);
    assert.equal(layout.drcViolations.length, 0);

    // Expected topological order: op10-lpbf -> op20-ht -> op30-cnc -> op40-cmm
    const distinctOrder: string[] = [];
    for (const st of layout.stations) {
      if (distinctOrder[distinctOrder.length - 1] !== st.stationId) {
        distinctOrder.push(st.stationId);
      }
    }
    assert.deepEqual(distinctOrder, ["op10-lpbf", "op20-ht", "op30-cnc", "op40-cmm"]);

    // Total installed power = 2*8.5 + 35 + 2*22.4 + 6 = 102.8 kW
    assert.ok(Math.abs(layout.totalPowerKw - 102.8) < 1e-6);
    assert.ok(layout.totalFlowDistanceMm > 0);
    assert.ok(layout.shell.aisleWidthMm >= 1800);
    assert.ok(layout.shell.maxPowerKw >= layout.totalPowerKw);
  });

  it("honors an explicit shell and detects deliberate DRC violations (overlap, power, bounds, aisle)", () => {
    const stations = makeSampleStations();
    const flows = makeSampleFlows();
    const clean = placeFactoryCells({
      factoryId: "drc-test-fab",
      stations,
      flows,
    });

    assert.deepEqual(validateFactoryDrc(clean), []);

    // 1. Deliberate clearance overlap: shift second station onto first station
    const first = clean.stations[0];
    const second = clean.stations[1];
    assert.ok(first && second);
    const overlappedStations: PlacedStation[] = clean.stations.map((s, idx) =>
      idx === 1 ? { ...s, positionMm: [first.positionMm[0] + 500, first.positionMm[1], 0] } : s,
    );
    const overlapViolations = validateFactoryDrc({
      ...clean,
      stations: overlappedStations,
    });
    assert.ok(overlapViolations.some((v) => v.code === "DRC_CLEARANCE_OVERLAP"));

    // 2. Deliberate power exceedance
    const lowPowerShell: FactoryFloorShell = {
      ...clean.shell,
      maxPowerKw: 50,
    };
    const powerViolations = validateFactoryDrc({
      ...clean,
      shell: lowPowerShell,
    });
    assert.ok(powerViolations.some((v) => v.code === "DRC_POWER_EXCEEDED"));

    // 3. Deliberate out-of-bounds station & narrow aisle
    const tightShell: FactoryFloorShell = {
      ...clean.shell,
      widthMm: 4000,
      aisleWidthMm: 1200,
    };
    const tightViolations = validateFactoryDrc({
      ...clean,
      shell: tightShell,
    });
    assert.ok(tightViolations.some((v) => v.code === "DRC_OUT_OF_BOUNDS"));
    assert.ok(tightViolations.some((v) => v.code === "DRC_AISLE_TOO_NARROW"));
  });

  it("clusters stations within 2600 mm robot reach and routes collision-free orthogonal Manhattan AGV paths", () => {
    const stations = makeSampleStations();
    const flows = makeSampleFlows();
    const placed = placeFactoryCells({
      factoryId: "routed-fab",
      stations,
      flows,
    });

    const routed = routeFactoryMaterialHandling(placed, flows);

    assert.equal(routed.drcViolations.length, 0);
    assert.ok(routed.robots.length >= 2);

    // Every station instance must be served by a robot within 2600 mm reach
    const servedSet = new Set<string>();
    for (const robot of routed.robots) {
      assert.equal(robot.urdfPackage, ROBOT_URDF_PACKAGE);
      assert.equal(robot.reachRadiusMm, ROBOT_REACH_MM);
      assert.ok(robot.servedStationIds.length >= 1);

      for (const stId of robot.servedStationIds) {
        servedSet.add(stId);
        const st = routed.stations.find((s) => s.instanceId === stId);
        assert.ok(st);
        const dist = Math.hypot(st.positionMm[0] - robot.positionMm[0], st.positionMm[1] - robot.positionMm[1]);
        assert.ok(dist <= ROBOT_REACH_MM, `Robot ${robot.robotId} exceeds reach (${dist} mm) to ${stId}`);
      }
    }
    assert.equal(servedSet.size, routed.stations.length);

    // Every AGV path must be non-empty, orthogonal Manhattan, and collision-free against station footprints
    assert.ok(routed.agvPaths.length >= 4);
    assert.ok(routed.agvPaths.some((e) => e.fromId === "loading-dock"));
    assert.ok(routed.agvPaths.some((e) => e.toId === "shipping-dock"));

    for (const edge of routed.agvPaths) {
      assert.ok(edge.waypointsMm.length >= 2);
      assert.ok(edge.lengthMm > 0);
      for (let i = 1; i < edge.waypointsMm.length; i++) {
        const a = edge.waypointsMm[i - 1];
        const b = edge.waypointsMm[i];
        assert.ok(a && b);
        const dx = Math.abs(b[0] - a[0]);
        const dy = Math.abs(b[1] - a[1]);
        assert.ok(dx < 1e-6 || dy < 1e-6, `Non-orthogonal AGV segment in ${edge.edgeId}: (${a}) -> (${b})`);
        for (const st of routed.stations) {
          assert.equal(
            segmentIntersectsBox(a, b, st),
            false,
            `AGV edge ${edge.edgeId} intersects station ${st.instanceId}`,
          );
        }
      }
    }
  });

  it("exports valid SimReady OpenUSD (#usda 1.0) and AutomationML CAEX 2.15 XML", () => {
    const flows = makeSampleFlows();
    const routed = routeFactoryMaterialHandling(
      placeFactoryCells({
        factoryId: "export-fab",
        stations: makeSampleStations(),
        flows,
      }),
      flows,
    );

    const usda = exportFactoryLayoutToUsda(routed);
    assert.ok(usda.startsWith("#usda 1.0"));
    assert.ok(usda.includes('def Scope "Looks"'));
    assert.ok(usda.includes('info:id = "UsdPreviewSurface"'));
    assert.ok(usda.includes('def Xform "FloorShell"'));
    assert.ok(usda.includes('def Xform "Stations"'));
    assert.ok(usda.includes('def Xform "Robots"'));
    assert.ok(usda.includes('def Xform "Buffers"'));
    assert.ok(usda.includes('def Xform "AgvCorridors"'));
    assert.ok(usda.includes("op10_lpbf_1"));
    assert.ok(usda.includes("@mfg-tool/fanuc-m20id"));

    const aml = exportFactoryLayoutToAml(routed);
    assert.ok(aml.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
    assert.ok(aml.includes("<CAEXFile "));
    assert.ok(aml.includes('SchemaVersion="2.15"'));
    assert.ok(aml.includes('<InstanceHierarchy Name="FactoryLayout">'));
    for (const st of routed.stations) {
      assert.ok(aml.includes(`<InternalElement Name="${st.instanceId}"`));
    }
    for (const robot of routed.robots) {
      assert.ok(aml.includes(`<InternalElement Name="${robot.robotId}"`));
    }
    for (const buf of routed.buffers) {
      assert.ok(aml.includes(`<InternalElement Name="${buf.bufferId}"`));
    }
    assert.ok(aml.includes("</CAEXFile>"));
  });

  it("compiles discrete events into sorted 3D animation tracks with semantic state colors and yaw", () => {
    const flows = makeSampleFlows();
    const routed = routeFactoryMaterialHandling(
      placeFactoryCells({
        factoryId: "anim-fab",
        stations: makeSampleStations(),
        flows,
      }),
      flows,
    );

    const events: AnimationEventInput[] = [
      // Intentionally out-of-order timestamps for agv-1
      {
        timeSec: 15,
        entityId: "agv-1",
        entityKind: "agv",
        positionMm: [4500, 1700, 0],
        state: "completed",
      },
      {
        timeSec: 0,
        entityId: "agv-1",
        entityKind: "agv",
        positionMm: [400, 1700, 0],
        state: "moving",
      },
      {
        timeSec: 8,
        entityId: "agv-1",
        entityKind: "agv",
        positionMm: [4500, 1700, 0],
        state: "moving",
      },
      {
        timeSec: 2,
        entityId: "wp-brk-001",
        entityKind: "workpiece",
        stationId: "op10-lpbf-1",
        state: "printing",
      },
      {
        timeSec: 32,
        entityId: "wp-brk-001",
        entityKind: "workpiece",
        stationId: "op30-cnc-1",
        state: "machining",
      },
      {
        timeSec: 40,
        entityId: "op30-cnc-1",
        entityKind: "station",
        stationId: "op30-cnc-1",
        state: "fault",
      },
    ];

    const bundle = compileFactoryAnimationBundle(routed, events);
    assert.equal(bundle.factoryId, "anim-fab");
    assert.equal(bundle.durationSec, 40);
    assert.equal(bundle.tracks.length, 3);

    const agvTrack = bundle.tracks.find((t) => t.entityId === "agv-1");
    assert.ok(agvTrack);
    assert.deepEqual(
      agvTrack.keyframes.map((k) => k.timeSec),
      [0, 8, 15],
    );
    assert.equal(agvTrack.keyframes[0]?.colorHex, "#3B82F6");
    assert.equal(agvTrack.keyframes[2]?.colorHex, "#10B981");
    // Moving strictly in +X gives 0 deg yaw
    assert.deepEqual(agvTrack.keyframes[1]?.rotationDeg, [0, 0, 0]);

    const wpTrack = bundle.tracks.find((t) => t.entityId === "wp-brk-001");
    assert.ok(wpTrack);
    const lpbfStation = routed.stations.find((s) => s.instanceId === "op10-lpbf-1");
    assert.ok(lpbfStation);
    assert.deepEqual(wpTrack.keyframes[0]?.positionMm, lpbfStation.positionMm);
    assert.equal(wpTrack.keyframes[0]?.colorHex, "#22C55E");

    const stTrack = bundle.tracks.find((t) => t.entityId === "op30-cnc-1");
    assert.ok(stTrack);
    assert.equal(stTrack.keyframes[0]?.colorHex, "#EF4444");
  });
});

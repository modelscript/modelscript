// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runHybridFactorySimulation, type HybridStationSpec } from "../src/des/hybrid-coordinator.js";
import { AsrsRack } from "../src/des/intralogistics.js";
import { REFERENCE_MATERIALS, REFERENCE_TOOLS, REFERENCE_UMPS } from "../src/reference-catalog.js";

function makeFastCncStation(stationId: string, name: string, volumeMm3 = 4500): HybridStationSpec {
  return {
    stationId,
    name,
    binding: {
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
      tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
    },
    parameters: {
      spindleRpm: 9000,
      feedMmMin: 1800,
      axialDepthMm: 2.0,
      radialDepthMm: 5.0,
      volumeToRemoveMm3: volumeMm3,
    },
    parallelMachines: 1,
  };
}

function makeStampStation(stationId: string, name: string): HybridStationSpec {
  return {
    stationId,
    name,
    binding: {
      ump: REFERENCE_UMPS.sheetMetalStamping,
      materials: { sheetMaterial: REFERENCE_MATERIALS.al5052H32 },
      tools: { stampingPress: REFERENCE_TOOLS.schulerServoPress200t },
    },
    parameters: {
      blankAreaMm2: 15000,
      sheetThicknessMm: 2.0,
      bendAngleDeg: 90,
      strokesPerMin: 20,
    },
    parallelMachines: 1,
  };
}

describe("@modelscript/manufacturing HybridCoordinator DAG assembly & live intralogistics", () => {
  it("synchronizes a multi-branch DAG with 2 upstream lines merging into a final assembly station", () => {
    const stations: HybridStationSpec[] = [
      makeFastCncStation("line-cnc", "Machined Housing Line", 6000),
      makeStampStation("line-stamp", "Stamped Bracket Line"),
      makeFastCncStation("st-assy", "Final Assembly & Trim", 2000),
    ];

    const result = runHybridFactorySimulation({
      factoryId: "dag-y-assembly",
      stations,
      horizonHours: 1,
      interarrivalSec: 40,
      controlPolicy: "PUSH",
      seed: 101,
      edges: [
        { fromStationId: "line-cnc", toStationId: "st-assy", transport: "direct" },
        { fromStationId: "line-stamp", toStationId: "st-assy", transport: "direct" },
      ],
      assemblyMerges: [
        {
          targetStationId: "st-assy",
          requiredUpstreamStationIds: ["line-cnc", "line-stamp"],
        },
      ],
    });

    assert.ok(result.intralogisticsMetrics);
    assert.ok(result.intralogisticsMetrics.assemblyMergesCompleted > 0);
    assert.ok(result.partsCompleted > 0);
    assert.ok(result.partsCompleted <= result.intralogisticsMetrics.assemblyMergesCompleted);

    const cncStats = result.stationStats.find((s) => s.stationId === "line-cnc");
    const stampStats = result.stationStats.find((s) => s.stationId === "line-stamp");
    const assyStats = result.stationStats.find((s) => s.stationId === "st-assy");
    assert.ok(cncStats && cncStats.partsProcessed > 0);
    assert.ok(stampStats && stampStats.partsProcessed > 0);
    assert.ok(assyStats && assyStats.partsProcessed > 0);
    assert.ok(result.animationEvents.some((e) => e.state === "kitting"));
  });

  it("supports diamond fork-join and splitRatio probabilistic routing in DAG mode", () => {
    const splitResult = runHybridFactorySimulation({
      factoryId: "dag-split-ratio",
      stations: [
        makeStampStation("st-entry", "Blanking Press"),
        makeFastCncStation("st-fast", "Cell A", 2000),
        makeFastCncStation("st-alt", "Cell B", 2000),
      ],
      horizonHours: 0.5,
      interarrivalSec: 20,
      seed: 7,
      edges: [
        { fromStationId: "st-entry", toStationId: "st-fast", splitRatio: 0.75 },
        { fromStationId: "st-entry", toStationId: "st-alt", splitRatio: 0.25 },
      ],
    });

    assert.ok(splitResult.partsCompleted > 0);
    const cellA = splitResult.stationStats.find((s) => s.stationId === "st-fast");
    const cellB = splitResult.stationStats.find((s) => s.stationId === "st-alt");
    assert.ok(cellA && cellB);
    assert.ok(cellA.partsProcessed > cellB.partsProcessed);
    assert.ok(cellB.partsProcessed > 0);
  });

  it("models non-accumulating conveyor blocking + retry delay and increases mean lead time", () => {
    const stations: HybridStationSpec[] = [
      makeStampStation("st-press", "High-Speed Stamping"),
      makeFastCncStation("st-trim", "Trimming Cell", 1500),
    ];

    const directResult = runHybridFactorySimulation({
      factoryId: "conv-baseline",
      stations,
      horizonHours: 0.5,
      interarrivalSec: 6,
      seed: 17,
      edges: [{ fromStationId: "st-press", toStationId: "st-trim", transport: "direct" }],
    });

    const blockedConvResult = runHybridFactorySimulation({
      factoryId: "conv-blocked",
      stations,
      horizonHours: 0.5,
      interarrivalSec: 6,
      seed: 17,
      edges: [
        {
          fromStationId: "st-press",
          toStationId: "st-trim",
          transport: "conveyor",
          conveyorId: "conv-main",
        },
      ],
      conveyors: [
        {
          id: "conv-main",
          lengthMm: 6000,
          speedMmSec: 500,
          itemSpacingMm: 6000,
          accumulating: false,
          maxCapacity: 1,
        },
      ],
    });

    assert.ok(blockedConvResult.intralogisticsMetrics);
    assert.ok(blockedConvResult.intralogisticsMetrics.conveyorTransfers > 0);
    assert.ok(blockedConvResult.intralogisticsMetrics.conveyorBlockedEvents > 0);
    assert.ok(blockedConvResult.partsCompleted > 0);
    assert.ok(blockedConvResult.meanLeadTimeSec > directResult.meanLeadTimeSec);
  });

  it("dispatches AGV fleet transfers with travel time, battery recharge, and AGV animation events", () => {
    const stations: HybridStationSpec[] = [
      makeStampStation("st-src", "Source Press"),
      makeFastCncStation("st-dst", "Destination CNC", 2000),
    ];

    const result = runHybridFactorySimulation({
      factoryId: "agv-sim",
      stations,
      horizonHours: 0.5,
      interarrivalSec: 25,
      seed: 55,
      edges: [
        {
          fromStationId: "st-src",
          toStationId: "st-dst",
          transport: "agv",
          distanceMm: 10000,
        },
      ],
      agvFleet: {
        vehicles: [
          {
            id: "agv-1",
            currentNode: "st-src",
            batteryFraction: 0.35,
            busyUntilSec: 0,
            charging: false,
          },
          {
            id: "agv-2",
            currentNode: "CHARGER",
            batteryFraction: 0.35,
            busyUntilSec: 0,
            charging: false,
          },
        ],
        speedMmSec: 1000,
        chargerNode: "CHARGER",
        drainPerMm: 0.00002,
        chargeDurationSec: 90,
      },
    });

    assert.ok(result.intralogisticsMetrics);
    assert.ok(result.intralogisticsMetrics.agvTrips > 0);
    assert.ok(result.intralogisticsMetrics.agvRechargeEvents > 0);
    assert.ok(result.partsCompleted > 0);

    const agvEvents = result.animationEvents.filter((e) => e.entityKind === "agv");
    assert.ok(agvEvents.length > 0);
    assert.ok(agvEvents.some((e) => e.state === "in_transit"));
    assert.ok(agvEvents.some((e) => e.state === "charging"));
  });

  it("integrates AS/RS rack staging via both transport='asrs' edges and bufferStationIds", () => {
    const rack = new AsrsRack({
      id: "unit-rack",
      bays: 2,
      levels: 2,
      craneSpeedMmSec: 1000,
      bayPitchMm: 1000,
      levelPitchMm: 1000,
      handlingSec: 2,
    });
    assert.equal(rack.capacity, 4);
    assert.equal(rack.occupancy, 0);
    const s1 = rack.store("p1", 0);
    assert.equal(s1.stored, true);
    assert.equal(rack.occupancy, 1);
    const r1 = rack.retrieve("p1", s1.readyAtSec);
    assert.equal(r1.retrieved, true);
    assert.equal(rack.occupancy, 0);

    const stations: HybridStationSpec[] = [
      makeStampStation("st-a", "Stage A"),
      makeFastCncStation("st-buf", "AS/RS Buffered CNC", 2000),
      makeFastCncStation("st-c", "Final Finish", 1500),
    ];

    const result = runHybridFactorySimulation({
      factoryId: "asrs-sim",
      stations,
      horizonHours: 0.5,
      interarrivalSec: 30,
      seed: 33,
      edges: [
        { fromStationId: "st-a", toStationId: "st-buf", transport: "asrs" },
        { fromStationId: "st-buf", toStationId: "st-c", transport: "direct" },
      ],
      asrs: {
        config: {
          id: "main-asrs",
          bays: 4,
          levels: 3,
          craneSpeedMmSec: 1200,
          bayPitchMm: 1000,
          levelPitchMm: 800,
          handlingSec: 3,
        },
        bufferStationIds: ["st-buf"],
      },
    });

    assert.ok(result.intralogisticsMetrics);
    assert.ok(result.intralogisticsMetrics.asrsOps >= 2);
    assert.ok(result.partsCompleted > 0);
    assert.ok(result.animationEvents.some((e) => e.state === "asrs_stored"));
    assert.ok(result.animationEvents.some((e) => e.state === "asrs_retrieved"));
  });

  it("preserves exact backward-compatible linear station-chain behavior when edges is omitted", () => {
    const stations: HybridStationSpec[] = [
      makeStampStation("st-1", "Linear Step 1"),
      makeFastCncStation("st-2", "Linear Step 2", 3000),
    ];

    const linearA = runHybridFactorySimulation({
      factoryId: "linear-compat",
      stations,
      horizonHours: 1,
      interarrivalSec: 30,
      controlPolicy: "CONWIP",
      wipCap: 3,
      seed: 123,
    });
    const linearB = runHybridFactorySimulation({
      factoryId: "linear-compat",
      stations,
      horizonHours: 1,
      interarrivalSec: 30,
      controlPolicy: "CONWIP",
      wipCap: 3,
      seed: 123,
    });

    assert.ok(linearA.partsCompleted > 0);
    assert.ok(linearA.meanWip <= 3.0 + 1e-9);
    assert.equal(linearA.partsCompleted, linearB.partsCompleted);
    assert.equal(linearA.meanLeadTimeSec, linearB.meanLeadTimeSec);
    assert.equal(linearA.intralogisticsMetrics?.conveyorTransfers, 0);
    assert.equal(linearA.intralogisticsMetrics?.agvTrips, 0);
    assert.equal(linearA.intralogisticsMetrics?.asrsOps, 0);
    assert.equal(linearA.intralogisticsMetrics?.assemblyMergesCompleted, 0);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lookupChangeoverSec, selectNextJob, type ChangeoverMatrix, type DispatchJob } from "../src/des/dispatching.js";
import { BinaryHeapEventQueue, createSeededRng } from "../src/des/event-queue.js";
import { runHybridFactorySimulation } from "../src/des/hybrid-coordinator.js";
import {
  AgvFleetManager,
  simulateConveyorTransfer,
  type ConveyorConfig,
  type ConveyorState,
} from "../src/des/intralogistics.js";
import { detectWelchWarmupIndex, fitDistribution, runReplicatedExperiment } from "../src/des/statistics.js";
import { WorkforcePool } from "../src/des/workforce.js";
import { REFERENCE_MATERIALS, REFERENCE_TOOLS, REFERENCE_UMPS } from "../src/reference-catalog.js";

describe("@modelscript/manufacturing DES & hybrid simulation", () => {
  it("orders BinaryHeapEventQueue deterministically by (timeSec, id) and seeds Mulberry32", () => {
    const q = new BinaryHeapEventQueue<string>();
    const id1 = q.push(20, "A", "later");
    const id2 = q.push(10, "B", "first-at-10");
    const id3 = q.push(10, "C", "second-at-10");
    const id4 = q.push(5, "D", "earliest");

    assert.equal(q.size, 4);
    assert.equal(q.peek()?.id, id4);

    const popped = [q.pop(), q.pop(), q.pop(), q.pop()];
    assert.deepEqual(
      popped.map((e) => e?.id),
      [id4, id2, id3, id1],
    );
    assert.equal(q.pop(), undefined);
    assert.equal(q.size, 0);

    const rngA = createSeededRng(12345);
    const rngB = createSeededRng(12345);
    const seqA = Array.from({ length: 5 }, () => rngA());
    const seqB = Array.from({ length: 5 }, () => rngB());
    assert.deepEqual(seqA, seqB);
    for (const v of seqA) {
      assert.ok(v >= 0 && v < 1);
    }
  });

  it("simulates conveyor capacity/accumulation and deadlock-free AGV node reservation & charging", () => {
    const nonAccConfig: ConveyorConfig = {
      id: "conv-1",
      lengthMm: 2000,
      speedMmSec: 500,
      itemSpacingMm: 1000,
      accumulating: false,
      maxCapacity: 2,
    };
    let state: ConveyorState = { inTransit: [], blockedCount: 0 };

    const r1 = simulateConveyorTransfer(nonAccConfig, state, "p1", 0);
    assert.equal(r1.accepted, true);
    assert.equal(r1.exitTimeSec, 4);
    state = r1.state;

    // Headway is 2s, so entering at t=1 violates spacing on non-accumulating conveyor
    const r2Blocked = simulateConveyorTransfer(nonAccConfig, state, "p2", 1);
    assert.equal(r2Blocked.accepted, false);
    assert.equal(r2Blocked.state.blockedCount, 1);
    state = r2Blocked.state;

    // Accumulating conveyor accepts p2 at t=1 and queues behind p1's headway
    const accConfig: ConveyorConfig = { ...nonAccConfig, accumulating: true };
    const r2Acc = simulateConveyorTransfer(accConfig, state, "p2", 1);
    assert.equal(r2Acc.accepted, true);
    assert.equal(r2Acc.exitTimeSec, 6);

    // AGV fleet: highest battery selection, node reservation deadlock avoidance, battery recharge
    const fleet = new AgvFleetManager(
      [
        { id: "agv-low", currentNode: "N0", batteryFraction: 0.24, busyUntilSec: 0, charging: false },
        { id: "agv-high", currentNode: "N1", batteryFraction: 0.9, busyUntilSec: 0, charging: false },
      ],
      { chargerNode: "CHARGER", drainPerMm: 0.00001, chargeDurationSec: 300 },
    );

    const d1 = fleet.dispatchTransfer("N1", "N2", 5000, 1000, 0);
    assert.equal(d1.dispatched, true);
    assert.equal(d1.agvId, "agv-high");
    assert.equal(d1.arrivalSec, 5);
    assert.equal(d1.sentToCharger, false);
    assert.equal(fleet.isNodeReserved("N2"), true);

    // Second AGV attempting to route to reserved N2 is blocked
    const d2Blocked = fleet.dispatchTransfer("N0", "N2", 5000, 1000, 1);
    assert.equal(d2Blocked.dispatched, false);

    // Releasing N2 allows agv-low to travel; 6000mm * 0.00001 = 0.06 drain -> 0.18 < 0.2 -> charger
    fleet.releaseNode("N2");
    const d2 = fleet.dispatchTransfer("N0", "N2", 6000, 1000, 2);
    assert.equal(d2.dispatched, true);
    assert.equal(d2.agvId, "agv-low");
    assert.equal(d2.sentToCharger, true);

    // After recharge completes (arrival 8 + 300 = 308), agv-low returns to full charge
    fleet.releaseNode("N2");
    const d3 = fleet.dispatchTransfer("CHARGER", "N3", 1000, 1000, 310);
    assert.equal(d3.dispatched, true);
    assert.equal(d3.sentToCharger, false);
  });

  it("evaluates WorkforcePool shift windows, skill allocation, and utilization", () => {
    const pool = new WorkforcePool([
      { id: "op-cnc", skills: ["cnc", "inspect"], walkSpeedMmSec: 1200, currentStationId: "S1" },
      { id: "op-ht", skills: ["heat-treat"], walkSpeedMmSec: 1000, currentStationId: "S2" },
    ]);

    const shifts = [
      { startHour: 8, endHour: 16 },
      { startHour: 22, endHour: 6 },
    ];
    assert.equal(pool.isShiftActive(9 * 3600, shifts), true);
    assert.equal(pool.isShiftActive(18 * 3600, shifts), false);
    assert.equal(pool.isShiftActive(23 * 3600, shifts), true);
    assert.equal(pool.isShiftActive(3 * 3600, shifts), true);

    const alloc1 = pool.allocateOperator("cnc", "S1", 3000, 0, 60);
    assert.ok(alloc1);
    assert.equal(alloc1.operatorId, "op-cnc");
    assert.equal(alloc1.travelSec, 0);
    assert.equal(alloc1.endSec, 60);

    // op-cnc is busy at t=10
    assert.equal(pool.allocateOperator("cnc", "S1", 3000, 10, 30), null);

    // op-ht walks from S2 to S3 (2000mm / 1000mm/s = 2s travel)
    const alloc2 = pool.allocateOperator("heat-treat", "S3", 2000, 10, 48);
    assert.ok(alloc2);
    assert.equal(alloc2.travelSec, 2);
    assert.equal(alloc2.startSec, 12);
    assert.equal(alloc2.endSec, 60);

    const util = pool.getUtilization(100);
    assert.ok(Math.abs((util["op-cnc"] ?? 0) - 0.6) < 1e-9);
    assert.ok(Math.abs((util["op-ht"] ?? 0) - 0.5) < 1e-9);
  });

  it("selects jobs under FIFO, SPT, EDD, CRITICAL_RATIO and looks up changeovers", () => {
    const jobs: DispatchJob[] = [
      { jobId: "j1", partFamily: "A", arrivalSec: 0, processingSec: 100, dueDateSec: 500, remainingWorkSec: 200 },
      { jobId: "j2", partFamily: "B", arrivalSec: 10, processingSec: 40, dueDateSec: 300, remainingWorkSec: 100 },
      { jobId: "j3", partFamily: "C", arrivalSec: 20, processingSec: 60, dueDateSec: 220, remainingWorkSec: 180 },
    ];

    assert.equal(selectNextJob(jobs, "FIFO", 50)?.jobId, "j1");
    assert.equal(selectNextJob(jobs, "SPT", 50)?.jobId, "j2");
    assert.equal(selectNextJob(jobs, "EDD", 50)?.jobId, "j3");
    assert.equal(selectNextJob(jobs, "CRITICAL_RATIO", 50)?.jobId, "j3");

    const matrix: ChangeoverMatrix = {
      A: { A: 0, B: 45, C: 90 },
      B: { A: 60, B: 0 },
    };
    assert.equal(lookupChangeoverSec(matrix, "A", "B"), 45);
    assert.equal(lookupChangeoverSec(matrix, "A", "A"), 0);
    assert.equal(lookupChangeoverSec(matrix, undefined, "B"), 0);
    assert.equal(lookupChangeoverSec(matrix, "C", "A"), 0);
  });

  it("fits distributions by lowest KS distance, detects Welch warmup, and runs replicated experiments", () => {
    const rng = createSeededRng(777);
    // Box-Muller normal samples around mean=50, std=5
    const normalSamples: number[] = [];
    for (let i = 0; i < 120; i++) {
      const u1 = Math.max(1e-9, rng());
      const u2 = rng();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      normalSamples.push(50 + 5 * z);
    }
    const fittedNormal = fitDistribution(normalSamples);
    assert.ok(fittedNormal.ksDistance < 0.15);
    assert.ok(Math.abs(fittedNormal.mean - 50) < 2.0);

    // Exponential samples with rate=0.1 (mean=10)
    const expSamples: number[] = [];
    for (let i = 0; i < 150; i++) {
      expSamples.push(-10 * Math.log(Math.max(1e-9, 1 - rng())));
    }
    const fittedExp = fitDistribution(expSamples);
    assert.ok(fittedExp.kind === "exponential" || fittedExp.kind === "weibull");
    assert.ok(fittedExp.ksDistance < 0.15);

    const warmupSeries = [
      100, 90, 75, 60, 45, 32, 22, 16, 12, 10.5, 10, 10.1, 9.9, 10, 10.2, 9.8, 10, 10.1, 9.9, 10, 10, 10.1, 9.9, 10, 10,
      10.1, 9.9, 10, 10, 10,
    ];
    const warmupIdx = detectWelchWarmupIndex(warmupSeries, 2);
    assert.ok(warmupIdx >= 5 && warmupIdx <= 18);
    assert.equal(detectWelchWarmupIndex([10, 10, 10, 10, 10, 10]), 0);

    const expResult = runReplicatedExperiment(
      (seed) => {
        const r = createSeededRng(seed);
        return 100 + (r() - 0.5) * 4;
      },
      { minReplications: 5, maxReplications: 30, targetHalfWidthRatio: 0.03, baseSeed: 10 },
    );
    assert.equal(expResult.converged, true);
    assert.ok(expResult.replications >= 5);
    assert.ok(expResult.ci95HalfWidth / expResult.mean <= 0.03);
  });

  it("runs hybrid DES + UMP simulation with tool-wear changeovers, CONWIP vs PUSH WIP cap, and valid OEE", () => {
    const stations = [
      {
        stationId: "st-cnc-rough",
        name: "Roughing CNC",
        binding: {
          ump: REFERENCE_UMPS.cnc3AxisMilling,
          materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
          tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
        },
        parameters: {
          spindleRpm: 7500,
          feedMmMin: 900,
          axialDepthMm: 2.0,
          radialDepthMm: 5.0,
          volumeToRemoveMm3: 18000,
        },
        parallelMachines: 1,
        mtbfHours: 0.5,
        mttrMinutes: 3,
        toolChangeoverSec: 45,
        requiredSkill: "cnc",
      },
      {
        stationId: "st-ht",
        name: "Stress Relief Furnace",
        binding: {
          ump: REFERENCE_UMPS.vacuumHeatTreat,
          materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
          tools: { furnace: REFERENCE_TOOLS.vacuumFurnace1200c },
        },
        parameters: {
          soakTempK: 500,
          soakTimeMin: 5,
          rampRateKMin: 60,
        },
        parallelMachines: 2,
        batchSize: 2,
      },
    ];

    const pushResult = runHybridFactorySimulation({
      factoryId: "fac-push",
      stations,
      horizonHours: 6,
      interarrivalSec: 45,
      controlPolicy: "PUSH",
      dispatchRule: "SPT",
      fidelity: "L0-dae",
      seed: 99,
      operators: [{ id: "op-1", skills: ["cnc"], walkSpeedMmSec: 1200, currentStationId: "st-cnc-rough" }],
      reworkProbability: 0.08,
    });

    const conwipResult = runHybridFactorySimulation({
      factoryId: "fac-conwip",
      stations,
      horizonHours: 6,
      interarrivalSec: 45,
      controlPolicy: "CONWIP",
      wipCap: 4,
      dispatchRule: "FIFO",
      fidelity: "L0-dae",
      seed: 99,
      operators: [{ id: "op-1", skills: ["cnc"], walkSpeedMmSec: 1200, currentStationId: "st-cnc-rough" }],
      reworkProbability: 0.08,
    });

    assert.ok(pushResult.partsCompleted > 0);
    assert.ok(conwipResult.partsCompleted > 0);
    assert.ok(conwipResult.meanWip <= 4.0 + 1e-9);
    assert.ok(conwipResult.meanWip < pushResult.meanWip);

    const cncStats = pushResult.stationStats[0];
    assert.ok(cncStats);
    assert.ok(cncStats.toolChangeovers > 0);
    assert.ok(cncStats.setupFraction > 0);
    assert.ok(cncStats.downFraction > 0);

    assert.ok(pushResult.oee > 0 && pushResult.oee <= 1);
    assert.ok(conwipResult.oee > 0 && conwipResult.oee <= 1);
    assert.ok(pushResult.totalEnergyKwh > 0);
    assert.ok(pushResult.co2PerGoodPartKg > 0);
    assert.ok(pushResult.peakPowerKw > 0);
    assert.ok(pushResult.reworkCount > 0);
    assert.ok(pushResult.bottleneckStationId.length > 0);
    assert.ok(pushResult.animationEvents.length > 0);
  });
});

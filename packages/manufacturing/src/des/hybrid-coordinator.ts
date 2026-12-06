// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity, ModelScriptManifest } from "@modelscript/runtime";
import { UmpExecutionEngine } from "../engine/ump-runner.js";
import type { UmpBinding, WorkpieceState } from "../types.js";
import { createWorkpieceState, isWorkpieceInSpec } from "../workpiece.js";
import { selectNextJob, type ControlPolicy, type DispatchJob, type DispatchRule } from "./dispatching.js";
import { BinaryHeapEventQueue, createSeededRng } from "./event-queue.js";
import {
  AgvFleetManager,
  AsrsRack,
  simulateConveyorTransfer,
  type AgvVehicle,
  type AsrsConfig,
  type ConveyorConfig,
  type ConveyorState,
} from "./intralogistics.js";
import { WorkforcePool, type OperatorProfile, type ShiftWindow } from "./workforce.js";

/** Workstation specification for hybrid continuous-physics + discrete-event factory simulation. */
export interface HybridStationSpec {
  stationId: string;
  name: string;
  binding: UmpBinding;
  parameters?: Record<string, number | string | boolean> | undefined;
  parallelMachines: number;
  batchSize?: number | undefined;
  mtbfHours?: number | undefined;
  mttrMinutes?: number | undefined;
  toolChangeoverSec?: number | undefined;
  requiredSkill?: string | undefined;
}

/** Directed material-flow edge in a hybrid factory DAG with optional intralogistics transport mode. */
export interface HybridFlowEdge {
  fromStationId: string;
  toStationId: string;
  transport?: "direct" | "conveyor" | "agv" | "asrs" | undefined;
  conveyorId?: string | undefined;
  distanceMm?: number | undefined;
  splitRatio?: number | undefined;
}

/** Kitting/assembly merge synchronization barrier requiring one part from each upstream branch. */
export interface HybridAssemblyMerge {
  targetStationId: string;
  requiredUpstreamStationIds: readonly string[];
}

/** Aggregated AGV fleet configuration for hybrid simulation. */
export interface HybridAgvFleetOptions {
  vehicles: readonly AgvVehicle[];
  speedMmSec?: number | undefined;
  chargerNode?: string | undefined;
  drainPerMm?: number | undefined;
  chargeDurationSec?: number | undefined;
}

/** Aggregated AS/RS rack and optional buffer-station staging configuration. */
export interface HybridAsrsOptions {
  config: AsrsConfig;
  bufferStationIds?: readonly string[] | undefined;
}

/** Configuration options for `runHybridFactorySimulation`. */
export interface HybridFactorySimOptions {
  factoryId: string;
  stations: readonly HybridStationSpec[];
  horizonHours: number;
  interarrivalSec: number;
  controlPolicy?: ControlPolicy | undefined;
  wipCap?: number | undefined;
  dispatchRule?: DispatchRule | undefined;
  fidelity?: ManufacturingFidelity | undefined;
  seed?: number | undefined;
  shifts?: readonly ShiftWindow[] | undefined;
  operators?: readonly OperatorProfile[] | undefined;
  reworkProbability?: number | undefined;
  edges?: readonly HybridFlowEdge[] | undefined;
  assemblyMerges?: readonly HybridAssemblyMerge[] | undefined;
  conveyors?: readonly ConveyorConfig[] | undefined;
  agvFleet?: HybridAgvFleetOptions | undefined;
  asrs?: HybridAsrsOptions | undefined;
}

/** Per-station performance, availability, energy, and changeover metrics. */
export interface StationUtilizationStats {
  stationId: string;
  busyFraction: number;
  setupFraction: number;
  downFraction: number;
  partsProcessed: number;
  toolChangeovers: number;
  energyKwh: number;
}

/** Intralogistics and DAG assembly metrics collected during `runHybridFactorySimulation`. */
export interface HybridIntralogisticsMetrics {
  conveyorTransfers: number;
  conveyorBlockedEvents: number;
  agvTrips: number;
  agvRechargeEvents: number;
  asrsOps: number;
  assemblyMergesCompleted: number;
}

/** Timeline animation event emitted during hybrid factory simulation. */
export interface HybridAnimationEvent {
  timeSec: number;
  entityId: string;
  entityKind: "workpiece" | "agv" | "robot" | "station";
  stationId?: string | undefined;
  state: string;
}

/** Aggregated KPI, OEE, sustainability, and bottleneck results from `runHybridFactorySimulation`. */
export interface HybridFactorySimResult {
  factoryId: string;
  horizonSec: number;
  partsStarted: number;
  partsCompleted: number;
  scrapCount: number;
  reworkCount: number;
  throughputPerHour: number;
  meanWip: number;
  meanLeadTimeSec: number;
  availability: number;
  performance: number;
  quality: number;
  oee: number;
  peakPowerKw: number;
  totalEnergyKwh: number;
  co2PerGoodPartKg: number;
  bottleneckStationId: string;
  stationStats: readonly StationUtilizationStats[];
  animationEvents: readonly HybridAnimationEvent[];
  intralogisticsMetrics?: HybridIntralogisticsMetrics | undefined;
}

interface SimPartToken extends DispatchJob {
  rootPartId: string;
  wipWeight: number;
  workpiece: WorkpieceState;
  systemArrivalSec: number;
  stationIndex: number;
  reworkLoops: number;
}

interface MachineRuntime {
  machineId: string;
  busyUntilSec: number;
  toolWear: number;
  cumulativeBusySec: number;
  nextBreakdownAtBusySec: number;
}

interface StationRuntime {
  spec: HybridStationSpec;
  machines: MachineRuntime[];
  queue: SimPartToken[];
  validatedOnce: boolean;
  estimatedCycleSec: number;
  busyTimeSec: number;
  setupTimeSec: number;
  downTimeSec: number;
  partsProcessed: number;
  toolChangeovers: number;
  energyKwh: number;
  co2Kg: number;
}

type DesSimEventPayload =
  | { kind: "ARRIVAL"; partSeq: number }
  | { kind: "STATION_TRY_START"; stationIndex: number }
  | { kind: "BATCH_COMPLETE"; stationIndex: number; machineIndex: number; parts: SimPartToken[] }
  | { kind: "SHIFT_WAKE" }
  | {
      kind: "EDGE_DISPATCH";
      fromStationIndex: number;
      edge: HybridFlowEdge;
      part: SimPartToken;
    }
  | {
      kind: "AGV_ARRIVAL";
      agvId: string;
      fromStationIndex: number;
      edge: HybridFlowEdge;
      part: SimPartToken;
      sentToCharger: boolean;
    }
  | { kind: "AGV_WAKE" }
  | {
      kind: "ASRS_RETRIEVE";
      toStationIndex: number;
      fromStationId: string | undefined;
      part: SimPartToken;
    }
  | {
      kind: "TRANSPORT_ARRIVAL";
      toStationIndex: number;
      fromStationId: string | undefined;
      part: SimPartToken;
      fromAsrs: boolean;
    };

interface MergeBarrierState {
  requiredIds: readonly string[];
  requiredSet: ReadonlySet<string>;
  buffers: Map<string, SimPartToken[]>;
}

interface DagTopology {
  outgoingEdges: HybridFlowEdge[][];
  incomingEdges: HybridFlowEdge[][];
  entryStationIndices: number[];
  isForkStation: boolean[];
  remainingHops: number[];
  mergeBarriers: Map<number, MergeBarrierState>;
}

function buildDagTopology(
  stations: readonly StationRuntime[],
  edges: readonly HybridFlowEdge[],
  assemblyMerges: readonly HybridAssemblyMerge[],
  stationIndexById: ReadonlyMap<string, number>,
): DagTopology {
  const n = stations.length;
  const outgoingEdges: HybridFlowEdge[][] = Array.from({ length: n }, () => []);
  const incomingEdges: HybridFlowEdge[][] = Array.from({ length: n }, () => []);

  for (const edge of edges) {
    const fromIdx = stationIndexById.get(edge.fromStationId);
    const toIdx = stationIndexById.get(edge.toStationId);
    if (fromIdx === undefined) {
      throw new Error(`Unknown fromStationId '${edge.fromStationId}' in HybridFlowEdge.`);
    }
    if (toIdx === undefined) {
      throw new Error(`Unknown toStationId '${edge.toStationId}' in HybridFlowEdge.`);
    }
    outgoingEdges[fromIdx]?.push(edge);
    incomingEdges[toIdx]?.push(edge);
  }

  const entryStationIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if ((incomingEdges[i]?.length ?? 0) === 0) {
      entryStationIndices.push(i);
    }
  }
  if (entryStationIndices.length === 0 && n > 0) {
    entryStationIndices.push(0);
  }

  const mergeBarriers = new Map<number, MergeBarrierState>();
  for (const merge of assemblyMerges) {
    const targetIdx = stationIndexById.get(merge.targetStationId);
    if (targetIdx === undefined) {
      throw new Error(`Unknown targetStationId '${merge.targetStationId}' in HybridAssemblyMerge.`);
    }
    const buffers = new Map<string, SimPartToken[]>();
    for (const reqId of merge.requiredUpstreamStationIds) {
      if (!stationIndexById.has(reqId)) {
        throw new Error(`Unknown requiredUpstreamStationId '${reqId}' in HybridAssemblyMerge.`);
      }
      buffers.set(reqId, []);
    }
    mergeBarriers.set(targetIdx, {
      requiredIds: [...merge.requiredUpstreamStationIds],
      requiredSet: new Set(merge.requiredUpstreamStationIds),
      buffers,
    });
  }

  // Compute reachability from each station for fork-vs-route detection
  const reachableFrom: Set<string>[] = Array.from({ length: n }, () => new Set<string>());
  for (let startIdx = 0; startIdx < n; startIdx++) {
    const visited = new Set<number>([startIdx]);
    const stack: number[] = [startIdx];
    const reachedIds = reachableFrom[startIdx];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === undefined) {
        continue;
      }
      const curStation = stations[cur];
      if (curStation && reachedIds) {
        reachedIds.add(curStation.spec.stationId);
      }
      for (const edge of outgoingEdges[cur] ?? []) {
        const nextIdx = stationIndexById.get(edge.toStationId);
        if (nextIdx !== undefined && !visited.has(nextIdx)) {
          visited.add(nextIdx);
          stack.push(nextIdx);
        }
      }
    }
  }

  const isForkStation: boolean[] = Array.from({ length: n }, () => false);
  for (let i = 0; i < n; i++) {
    const out = outgoingEdges[i] ?? [];
    if (out.length <= 1 || out.some((e) => e.splitRatio !== undefined)) {
      continue;
    }
    for (const merge of assemblyMerges) {
      let maxSingleEdgeReqCount = 0;
      const unionReq = new Set<string>();
      for (const edge of out) {
        const toIdx = stationIndexById.get(edge.toStationId);
        if (toIdx === undefined) {
          continue;
        }
        const reached = reachableFrom[toIdx];
        let count = 0;
        for (const reqId of merge.requiredUpstreamStationIds) {
          if (reached?.has(reqId)) {
            count += 1;
            unionReq.add(reqId);
          }
        }
        if (count > maxSingleEdgeReqCount) {
          maxSingleEdgeReqCount = count;
        }
      }
      if (unionReq.size > maxSingleEdgeReqCount && unionReq.size >= 2) {
        isForkStation[i] = true;
        break;
      }
    }
  }

  // Compute longest remaining hops per station (bounded against cycles)
  const remainingHops: number[] = Array.from({ length: n }, () => 1);
  for (let pass = 0; pass < n; pass++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      const out = outgoingEdges[i] ?? [];
      if (out.length === 0) {
        continue;
      }
      let bestDown = 0;
      for (const edge of out) {
        const toIdx = stationIndexById.get(edge.toStationId);
        if (toIdx !== undefined && toIdx !== i) {
          bestDown = Math.max(bestDown, remainingHops[toIdx] ?? 1);
        }
      }
      const nextHops = Math.min(n, 1 + bestDown);
      if (nextHops > (remainingHops[i] ?? 1)) {
        remainingHops[i] = nextHops;
        changed = true;
      }
    }
    if (!changed) {
      break;
    }
  }

  return {
    outgoingEdges,
    incomingEdges,
    entryStationIndices,
    isForkStation,
    remainingHops,
    mergeBarriers,
  };
}

function pickEdgeBySplitRatio(edges: readonly HybridFlowEdge[], rng: () => number): HybridFlowEdge {
  const firstEdge = edges[0];
  if (!firstEdge) {
    throw new Error("pickEdgeBySplitRatio requires at least one edge.");
  }
  let definedSum = 0;
  let undefinedCount = 0;
  for (const edge of edges) {
    if (edge.splitRatio !== undefined && edge.splitRatio > 0) {
      definedSum += edge.splitRatio;
    } else if (edge.splitRatio === undefined) {
      undefinedCount += 1;
    }
  }
  const remainderWeight = undefinedCount > 0 ? Math.max(0, 1 - definedSum) / undefinedCount : 0;
  const weights = edges.map((e) => (e.splitRatio !== undefined ? Math.max(0, e.splitRatio) : remainderWeight));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (totalWeight <= 0) {
    const idx = Math.floor(rng() * edges.length);
    return edges[idx] ?? firstEdge;
  }
  const threshold = rng() * totalWeight;
  let cumulative = 0;
  for (let i = 0; i < edges.length; i++) {
    cumulative += weights[i] ?? 0;
    if (threshold <= cumulative) {
      return edges[i] ?? firstEdge;
    }
  }
  return edges[edges.length - 1] ?? firstEdge;
}

function firstMaterialManifest(binding: UmpBinding): ModelScriptManifest | undefined {
  return Object.values(binding.materials)[0];
}

function makeInitialWorkpiece(partId: string, firstBinding: UmpBinding): WorkpieceState {
  const mat = firstMaterialManifest(firstBinding);
  return createWorkpieceState({
    id: partId,
    partNumber: "HYBRID-PART",
    revision: "A",
    geometry: {
      format: "step",
      uri: `cad://${partId}.step`,
      volumeMm3: 44500,
      massKg: 0.197,
    },
    materialState: {
      materialPackage: mat?.name ?? "@mfg-material/ti-6al-4v",
      alloyOrGrade: mat?.description ?? "Ti-6Al-4V",
      temperatureK: 293.15,
    },
    features: [
      {
        featureId: "primary_feature",
        qifCharacteristicId: "QIF-101",
        nominalMm: 16.0,
        tolerancePlusMm: 0.05,
        toleranceMinusMm: 0.05,
        predictedValueMm: 16.0,
      },
    ],
  });
}

function clippedOverlap(startSec: number, durationSec: number, horizonSec: number): number {
  if (startSec >= horizonSec || durationSec <= 0) {
    return 0;
  }
  return Math.min(horizonSec, startSec + durationSec) - Math.max(0, startSec);
}

function sampleBreakdownIntervalSec(mtbfHours: number | undefined, rng: () => number): number {
  if (mtbfHours === undefined || mtbfHours <= 0) {
    return Infinity;
  }
  const meanSec = mtbfHours * 3600;
  const u = Math.max(1e-9, 1 - rng());
  return -meanSec * Math.log(u);
}

function findNextShiftStartSec(timeSec: number, shifts: readonly ShiftWindow[], workforce: WorkforcePool): number {
  if (shifts.length === 0 || workforce.isShiftActive(timeSec, shifts)) {
    return timeSec;
  }
  const dayIndex = Math.floor(timeSec / 86400);
  let best = Infinity;
  for (let d = dayIndex; d <= dayIndex + 2; d++) {
    for (const shift of shifts) {
      const candidate = d * 86400 + shift.startHour * 3600;
      if (candidate > timeSec && candidate < best) {
        best = candidate;
      }
    }
  }
  return Number.isFinite(best) ? best : timeSec + 3600;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/**
 * Executes a coupled continuous-physics (UMP) and discrete-event (DES) factory simulation
 * over `options.horizonHours`, modeling multi-station queues, dispatch rules, pull/push WIP
 * control, tool-wear changeovers, MTBF/MTTR breakdowns, shift/operator availability, and rework.
 */
export function runHybridFactorySimulation(options: HybridFactorySimOptions): HybridFactorySimResult {
  if (options.stations.length === 0) {
    throw new Error("runHybridFactorySimulation requires at least one station.");
  }

  const horizonSec = Math.max(1, options.horizonHours * 3600);
  const interarrivalSec = Math.max(0.1, options.interarrivalSec);
  const controlPolicy: ControlPolicy = options.controlPolicy ?? "PUSH";
  const wipCap = Math.max(1, Math.floor(options.wipCap ?? (controlPolicy === "PUSH" ? 1e9 : 4)));
  const dispatchRule: DispatchRule = options.dispatchRule ?? "FIFO";
  const fidelity: ManufacturingFidelity = options.fidelity ?? "L0-dae";
  const rng = createSeededRng(options.seed ?? 42);
  const shifts = options.shifts ?? [];
  const operators = options.operators ?? [];
  const workforce = new WorkforcePool(operators);
  const reworkProbability = clamp01(options.reworkProbability ?? 0);
  const engine = new UmpExecutionEngine();

  const stations: StationRuntime[] = options.stations.map((spec) => {
    const machineCount = Math.max(1, Math.floor(spec.parallelMachines));
    const machines: MachineRuntime[] = [];
    for (let m = 0; m < machineCount; m++) {
      machines.push({
        machineId: `${spec.stationId}-m${m + 1}`,
        busyUntilSec: 0,
        toolWear: 0,
        cumulativeBusySec: 0,
        nextBreakdownAtBusySec: sampleBreakdownIntervalSec(spec.mtbfHours, rng),
      });
    }
    return {
      spec,
      machines,
      queue: [],
      validatedOnce: false,
      estimatedCycleSec: 30,
      busyTimeSec: 0,
      setupTimeSec: 0,
      downTimeSec: 0,
      partsProcessed: 0,
      toolChangeovers: 0,
      energyKwh: 0,
      co2Kg: 0,
    };
  });

  const queue = new BinaryHeapEventQueue<DesSimEventPayload>();
  const animationEvents: HybridAnimationEvent[] = [];
  const powerDeltas: { timeSec: number; deltaKw: number }[] = [];

  const stationIndexById = new Map<string, number>();
  for (let i = 0; i < stations.length; i++) {
    const st = stations[i];
    if (st) {
      stationIndexById.set(st.spec.stationId, i);
    }
  }

  const isDagMode = options.edges !== undefined;
  const dag: DagTopology | null = isDagMode
    ? buildDagTopology(stations, options.edges ?? [], options.assemblyMerges ?? [], stationIndexById)
    : null;
  const outgoingRrCursor: number[] = Array.from({ length: stations.length }, () => 0);
  let entryRrCursor = 0;

  // Intralogistics runtimes
  const conveyorConfigs = new Map<string, ConveyorConfig>();
  const conveyorStates = new Map<string, ConveyorState>();
  for (const conv of options.conveyors ?? []) {
    conveyorConfigs.set(conv.id, conv);
    conveyorStates.set(conv.id, { inTransit: [], blockedCount: 0 });
  }

  const agvSpeedMmSec = Math.max(1e-6, options.agvFleet?.speedMmSec ?? 1000);
  const agvChargerNode = options.agvFleet?.chargerNode ?? "CHARGER";
  let agvFleet: AgvFleetManager | null = options.agvFleet
    ? new AgvFleetManager(options.agvFleet.vehicles, {
        chargerNode: options.agvFleet.chargerNode,
        drainPerMm: options.agvFleet.drainPerMm,
        chargeDurationSec: options.agvFleet.chargeDurationSec,
      })
    : null;
  const agvPendingDispatches: {
    fromStationIndex: number;
    edge: HybridFlowEdge;
    part: SimPartToken;
  }[] = [];
  const scheduledAgvWakeSec = new Set<number>();

  let asrsRack: AsrsRack | null = options.asrs ? new AsrsRack(options.asrs.config) : null;
  const bufferStationIdSet = new Set<string>(options.asrs?.bufferStationIds ?? []);
  const asrsPendingStores: {
    toStationIndex: number;
    fromStationId: string | undefined;
    part: SimPartToken;
  }[] = [];

  let conveyorTransfers = 0;
  let conveyorBlockedEvents = 0;
  let agvTrips = 0;
  let agvRechargeEvents = 0;
  let asrsOps = 0;
  let assemblyMergesCompleted = 0;

  let partsStarted = 0;
  let partsCompleted = 0;
  let scrapCount = 0;
  let reworkCount = 0;
  let totalLeadTimeSec = 0;
  let activeWip = 0;
  let wipAreaSec = 0;
  let lastWipTimeSec = 0;
  let backlogReleases = 0;
  let nextPartSeq = 1;
  let lastShiftWakeScheduledSec = -1;

  const updateWipArea = (nowSec: number): void => {
    const clampedNow = Math.min(horizonSec, nowSec);
    if (clampedNow > lastWipTimeSec) {
      wipAreaSec += activeWip * (clampedNow - lastWipTimeSec);
      lastWipTimeSec = clampedNow;
    }
  };

  const ensureAgvFleet = (): AgvFleetManager => {
    if (!agvFleet) {
      agvFleet = new AgvFleetManager([
        {
          id: "agv-1",
          currentNode: stations[0]?.spec.stationId ?? "N0",
          batteryFraction: 1.0,
          busyUntilSec: 0,
          charging: false,
        },
      ]);
    }
    return agvFleet;
  };

  const ensureAsrsRack = (): AsrsRack => {
    if (!asrsRack) {
      asrsRack = new AsrsRack({
        id: "asrs-default",
        bays: 10,
        levels: 4,
        craneSpeedMmSec: 1500,
        bayPitchMm: 1000,
        levelPitchMm: 800,
        handlingSec: 3,
      });
    }
    return asrsRack;
  };

  const resolveConveyorConfig = (edge: HybridFlowEdge): ConveyorConfig => {
    if (edge.conveyorId) {
      const configured = conveyorConfigs.get(edge.conveyorId);
      if (configured) {
        return configured;
      }
    }
    const firstConfigured = options.conveyors?.[0];
    if (!edge.conveyorId && firstConfigured) {
      return firstConfigured;
    }
    const fallbackId = edge.conveyorId ?? `${edge.fromStationId}->${edge.toStationId}`;
    const existing = conveyorConfigs.get(fallbackId);
    if (existing) {
      return existing;
    }
    const created: ConveyorConfig = {
      id: fallbackId,
      lengthMm: edge.distanceMm ?? 2000,
      speedMmSec: 500,
      itemSpacingMm: 500,
      accumulating: true,
      maxCapacity: 100,
    };
    conveyorConfigs.set(fallbackId, created);
    conveyorStates.set(fallbackId, { inTransit: [], blockedCount: 0 });
    return created;
  };

  const stageIntoAsrs = (
    toStationIndex: number,
    fromStationId: string | undefined,
    part: SimPartToken,
    nowSec: number,
  ): void => {
    const rack = ensureAsrsRack();
    const storeRes = rack.store(part.jobId, nowSec);
    if (storeRes.stored) {
      asrsOps += 1;
      animationEvents.push({
        timeSec: nowSec,
        entityId: part.jobId,
        entityKind: "workpiece",
        stationId: rack.id,
        state: "asrs_stored",
      });
      if (storeRes.readyAtSec <= horizonSec) {
        queue.push(storeRes.readyAtSec, "ASRS_RETRIEVE", {
          kind: "ASRS_RETRIEVE",
          toStationIndex,
          fromStationId,
          part,
        });
      }
      return;
    }
    if (rack.capacity > 0) {
      asrsPendingStores.push({ toStationIndex, fromStationId, part });
    }
  };

  const enqueueAtStation = (stationIndex: number, part: SimPartToken, nowSec: number): void => {
    const targetStation = stations[stationIndex];
    if (!targetStation) {
      return;
    }
    const hops = dag ? (dag.remainingHops[stationIndex] ?? 1) : Math.max(1, stations.length - stationIndex);
    part.stationIndex = stationIndex;
    part.arrivalSec = nowSec;
    part.processingSec = targetStation.estimatedCycleSec;
    part.remainingWorkSec = Math.max(1, hops * targetStation.estimatedCycleSec);
    targetStation.queue.push(part);
    animationEvents.push({
      timeSec: nowSec,
      entityId: part.jobId,
      entityKind: "workpiece",
      stationId: targetStation.spec.stationId,
      state: "queued",
    });
    queue.push(nowSec, "STATION_TRY_START", {
      kind: "STATION_TRY_START",
      stationIndex,
    });
  };

  const deliverPartToStation = (
    toStationIndex: number,
    fromStationId: string | undefined,
    part: SimPartToken,
    nowSec: number,
    fromAsrs: boolean,
  ): void => {
    const targetStation = stations[toStationIndex];
    if (!targetStation) {
      return;
    }

    if (bufferStationIdSet.has(targetStation.spec.stationId) && !fromAsrs) {
      stageIntoAsrs(toStationIndex, fromStationId, part, nowSec);
      return;
    }

    const mergeState = dag?.mergeBarriers.get(toStationIndex);
    if (mergeState && fromStationId !== undefined && mergeState.requiredSet.has(fromStationId)) {
      const branchBuf = mergeState.buffers.get(fromStationId);
      if (branchBuf) {
        branchBuf.push(part);
      }
      animationEvents.push({
        timeSec: nowSec,
        entityId: part.jobId,
        entityKind: "workpiece",
        stationId: targetStation.spec.stationId,
        state: "kitting",
      });

      for (const reqId of mergeState.requiredIds) {
        const buf = mergeState.buffers.get(reqId);
        if (!buf || buf.length === 0) {
          return;
        }
      }

      const kitTokens: SimPartToken[] = [];
      for (const reqId of mergeState.requiredIds) {
        const buf = mergeState.buffers.get(reqId);
        const popped = buf?.shift();
        if (popped) {
          kitTokens.push(popped);
        }
      }
      if (kitTokens.length === 0) {
        return;
      }

      assemblyMergesCompleted += 1;
      const leadToken = kitTokens[0];
      if (!leadToken) {
        return;
      }
      const mergedJobId = `asm-${assemblyMergesCompleted}-${leadToken.rootPartId}`;
      let earliestArrival = leadToken.systemArrivalSec;
      let totalWipWeight = 0;
      for (const kt of kitTokens) {
        if (kt.systemArrivalSec < earliestArrival) {
          earliestArrival = kt.systemArrivalSec;
        }
        totalWipWeight += kt.wipWeight;
      }

      const mergedWorkpiece: WorkpieceState = {
        ...leadToken.workpiece,
        id: mergedJobId,
        genealogy: kitTokens.flatMap((kt) => kt.workpiece.genealogy),
        features: kitTokens.flatMap((kt) => kt.workpiece.features),
      };

      const assembledToken: SimPartToken = {
        jobId: mergedJobId,
        rootPartId: leadToken.rootPartId,
        wipWeight: totalWipWeight,
        partFamily: targetStation.spec.binding.ump.name,
        arrivalSec: nowSec,
        processingSec: targetStation.estimatedCycleSec,
        dueDateSec: leadToken.dueDateSec,
        remainingWorkSec: leadToken.remainingWorkSec,
        workpiece: mergedWorkpiece,
        systemArrivalSec: earliestArrival,
        stationIndex: toStationIndex,
        reworkLoops: 0,
      };
      enqueueAtStation(toStationIndex, assembledToken, nowSec);
      return;
    }

    enqueueAtStation(toStationIndex, part, nowSec);
  };

  const tryDispatchAgv = (
    fromStationIndex: number,
    edge: HybridFlowEdge,
    part: SimPartToken,
    nowSec: number,
  ): boolean => {
    const fleet = ensureAgvFleet();
    const distMm = Math.max(0, edge.distanceMm ?? 5000);
    const dispatchRes = fleet.dispatchTransfer(edge.fromStationId, edge.toStationId, distMm, agvSpeedMmSec, nowSec);

    if (dispatchRes.dispatched && dispatchRes.agvId !== undefined && dispatchRes.arrivalSec !== undefined) {
      agvTrips += 1;
      if (dispatchRes.sentToCharger) {
        agvRechargeEvents += 1;
      }
      animationEvents.push({
        timeSec: nowSec,
        entityId: dispatchRes.agvId,
        entityKind: "agv",
        stationId: edge.toStationId,
        state: "in_transit",
      });
      if (dispatchRes.arrivalSec <= horizonSec) {
        queue.push(dispatchRes.arrivalSec, "AGV_ARRIVAL", {
          kind: "AGV_ARRIVAL",
          agvId: dispatchRes.agvId,
          fromStationIndex,
          edge,
          part,
          sentToCharger: Boolean(dispatchRes.sentToCharger),
        });
      }
      return true;
    }

    agvPendingDispatches.push({ fromStationIndex, edge, part });
    let earliestBusy = Infinity;
    for (const v of fleet.vehicles) {
      if (v.busyUntilSec > nowSec && v.busyUntilSec < earliestBusy) {
        earliestBusy = v.busyUntilSec;
      }
    }
    if (Number.isFinite(earliestBusy) && earliestBusy <= horizonSec && !scheduledAgvWakeSec.has(earliestBusy)) {
      scheduledAgvWakeSec.add(earliestBusy);
      queue.push(earliestBusy, "AGV_WAKE", { kind: "AGV_WAKE" });
    }
    return false;
  };

  const dispatchAlongEdge = (
    fromStationIndex: number,
    edge: HybridFlowEdge,
    part: SimPartToken,
    nowSec: number,
  ): void => {
    const toIdx = stationIndexById.get(edge.toStationId);
    if (toIdx === undefined) {
      return;
    }
    const mode = edge.transport ?? "direct";
    if (mode === "conveyor") {
      const convConfig = resolveConveyorConfig(edge);
      const convState = conveyorStates.get(convConfig.id) ?? { inTransit: [], blockedCount: 0 };
      const res = simulateConveyorTransfer(convConfig, convState, part.jobId, nowSec);
      conveyorStates.set(convConfig.id, res.state);
      if (res.accepted) {
        conveyorTransfers += 1;
        animationEvents.push({
          timeSec: nowSec,
          entityId: part.jobId,
          entityKind: "workpiece",
          stationId: edge.fromStationId,
          state: "in_transit",
        });
        if (res.exitTimeSec <= horizonSec) {
          queue.push(res.exitTimeSec, "TRANSPORT_ARRIVAL", {
            kind: "TRANSPORT_ARRIVAL",
            toStationIndex: toIdx,
            fromStationId: edge.fromStationId,
            part,
            fromAsrs: false,
          });
        }
      } else {
        conveyorBlockedEvents += 1;
        animationEvents.push({
          timeSec: nowSec,
          entityId: part.jobId,
          entityKind: "workpiece",
          stationId: edge.fromStationId,
          state: "conveyor_blocked",
        });
        const headwaySec =
          convConfig.itemSpacingMm > 0 ? convConfig.itemSpacingMm / Math.max(1e-6, convConfig.speedMmSec) : 2;
        const retryDelaySec = Math.max(0.5, Math.min(2, headwaySec));
        const retryAtSec = nowSec + retryDelaySec;
        if (retryAtSec <= horizonSec) {
          queue.push(retryAtSec, "EDGE_DISPATCH", {
            kind: "EDGE_DISPATCH",
            fromStationIndex,
            edge,
            part,
          });
        }
      }
      return;
    }

    if (mode === "agv") {
      tryDispatchAgv(fromStationIndex, edge, part, nowSec);
      return;
    }

    if (mode === "asrs") {
      stageIntoAsrs(toIdx, edge.fromStationId, part, nowSec);
      return;
    }

    // "direct" transport: immediate or distance-based delay
    if (edge.distanceMm !== undefined && edge.distanceMm > 0) {
      const arrivalSec = nowSec + edge.distanceMm / 1000;
      if (arrivalSec <= horizonSec) {
        queue.push(arrivalSec, "TRANSPORT_ARRIVAL", {
          kind: "TRANSPORT_ARRIVAL",
          toStationIndex: toIdx,
          fromStationId: edge.fromStationId,
          part,
          fromAsrs: false,
        });
      }
      return;
    }

    deliverPartToStation(toIdx, edge.fromStationId, part, nowSec, false);
  };

  const canAdmitNewPart = (): boolean => {
    if (controlPolicy === "PUSH") {
      return true;
    }
    if (controlPolicy === "CONWIP") {
      return activeWip < wipCap - 1e-9;
    }
    // KANBAN: cap entry station queue/WIP and total active WIP
    if (activeWip >= wipCap - 1e-9) {
      return false;
    }
    if (dag) {
      for (const entryIdx of dag.entryStationIndices) {
        const entrySt = stations[entryIdx];
        if (entrySt && entrySt.queue.length >= wipCap) {
          return false;
        }
      }
      return true;
    }
    const st0 = stations[0];
    return st0 ? st0.queue.length < wipCap : true;
  };

  const admitPart = (nowSec: number, partSeq: number): void => {
    const partId = `wp-${partSeq}`;
    if (!dag) {
      const st0 = stations[0];
      if (!st0) {
        return;
      }
      const workpiece = makeInitialWorkpiece(partId, st0.spec.binding);
      const totalNominalWork = stations.length * 30;
      const token: SimPartToken = {
        jobId: partId,
        rootPartId: partId,
        wipWeight: 1,
        partFamily: st0.spec.binding.ump.name,
        arrivalSec: nowSec,
        processingSec: st0.estimatedCycleSec,
        dueDateSec: nowSec + Math.max(interarrivalSec * 4, totalNominalWork * 2),
        remainingWorkSec: totalNominalWork,
        workpiece,
        systemArrivalSec: nowSec,
        stationIndex: 0,
        reworkLoops: 0,
      };

      updateWipArea(nowSec);
      activeWip += 1;
      partsStarted += 1;
      if (bufferStationIdSet.has(st0.spec.stationId)) {
        stageIntoAsrs(0, undefined, token, nowSec);
      } else {
        st0.queue.push(token);
        animationEvents.push({
          timeSec: nowSec,
          entityId: partId,
          entityKind: "workpiece",
          stationId: st0.spec.stationId,
          state: "queued",
        });
        queue.push(nowSec, "STATION_TRY_START", { kind: "STATION_TRY_START", stationIndex: 0 });
      }
      return;
    }

    const entryIndices = dag.entryStationIndices;
    if (entryIndices.length === 0) {
      return;
    }

    const shouldForkEntries = entryIndices.length > 1 && dag.mergeBarriers.size > 0;
    const selectedEntries: number[] = shouldForkEntries
      ? entryIndices
      : [entryIndices[entryRrCursor++ % entryIndices.length] ?? 0];

    const branchWeight = 1 / selectedEntries.length;
    updateWipArea(nowSec);
    activeWip += 1;
    partsStarted += 1;

    for (let idx = 0; idx < selectedEntries.length; idx++) {
      const entryIdx = selectedEntries[idx];
      if (entryIdx === undefined) {
        continue;
      }
      const entryStation = stations[entryIdx];
      if (!entryStation) {
        continue;
      }
      const branchJobId = selectedEntries.length === 1 ? partId : `${partId}-${entryStation.spec.stationId}`;
      const workpiece = makeInitialWorkpiece(branchJobId, entryStation.spec.binding);
      const hops = dag.remainingHops[entryIdx] ?? 1;
      const totalNominalWork = hops * 30;
      const token: SimPartToken = {
        jobId: branchJobId,
        rootPartId: partId,
        wipWeight: branchWeight,
        partFamily: entryStation.spec.binding.ump.name,
        arrivalSec: nowSec,
        processingSec: entryStation.estimatedCycleSec,
        dueDateSec: nowSec + Math.max(interarrivalSec * 4, totalNominalWork * 2),
        remainingWorkSec: totalNominalWork,
        workpiece,
        systemArrivalSec: nowSec,
        stationIndex: entryIdx,
        reworkLoops: 0,
      };
      deliverPartToStation(entryIdx, undefined, token, nowSec, false);
    }
  };

  const tryStartStation = (stationIndex: number, nowSec: number): void => {
    if (nowSec >= horizonSec) {
      return;
    }
    const station = stations[stationIndex];
    if (!station || station.queue.length === 0) {
      return;
    }

    const batchSize = Math.max(1, Math.floor(station.spec.batchSize ?? 1));
    if (station.queue.length < batchSize) {
      return;
    }

    if (shifts.length > 0 && !workforce.isShiftActive(nowSec, shifts)) {
      const wakeSec = findNextShiftStartSec(nowSec, shifts, workforce);
      if (wakeSec < horizonSec && wakeSec > lastShiftWakeScheduledSec) {
        lastShiftWakeScheduledSec = wakeSec;
        queue.push(wakeSec, "SHIFT_WAKE", { kind: "SHIFT_WAKE" });
      }
      return;
    }

    // Check Kanban downstream capacity if applicable
    if (controlPolicy === "KANBAN") {
      if (dag) {
        const outEdges = dag.outgoingEdges[stationIndex] ?? [];
        for (const edge of outEdges) {
          const toIdx = stationIndexById.get(edge.toStationId);
          const nextStation = toIdx !== undefined ? stations[toIdx] : undefined;
          if (nextStation && nextStation.queue.length >= wipCap) {
            return;
          }
        }
      } else if (stationIndex + 1 < stations.length) {
        const nextStation = stations[stationIndex + 1];
        if (nextStation && nextStation.queue.length >= wipCap) {
          return;
        }
      }
    }

    for (let mIdx = 0; mIdx < station.machines.length; mIdx++) {
      if (station.queue.length < batchSize) {
        break;
      }
      const machine = station.machines[mIdx];
      if (!machine || machine.busyUntilSec > nowSec) {
        continue;
      }

      // Check operator availability if station requires a skill and operators are configured
      let operatorTravelSec = 0;
      if (station.spec.requiredSkill && operators.length > 0) {
        const hasSkill = operators.some((op) => op.skills.includes(station.spec.requiredSkill ?? ""));
        if (hasSkill) {
          const alloc = workforce.allocateOperator(
            station.spec.requiredSkill,
            station.spec.stationId,
            5000,
            nowSec,
            15,
          );
          if (!alloc) {
            // Retry shortly when operator may become free
            if (nowSec + 15 < horizonSec) {
              queue.push(nowSec + 15, "STATION_TRY_START", {
                kind: "STATION_TRY_START",
                stationIndex,
              });
            }
            break;
          }
          operatorTravelSec = alloc.travelSec;
        }
      }

      const batchParts: SimPartToken[] = [];
      for (let b = 0; b < batchSize; b++) {
        const selected = selectNextJob(station.queue, dispatchRule, nowSec);
        if (!selected) {
          break;
        }
        const removeIdx = station.queue.indexOf(selected);
        if (removeIdx >= 0) {
          station.queue.splice(removeIdx, 1);
        }
        batchParts.push(selected);
      }
      if (batchParts.length === 0) {
        break;
      }

      // Run UMP physics for each part in the batch
      const params: Record<string, number | string | boolean> = {
        ...(station.spec.binding.processParameters ?? {}),
        ...(station.spec.parameters ?? {}),
      };
      let maxBatchCycleSec = 0;
      let batchPowerKw = 0;

      for (const part of batchParts) {
        const result = engine.execute({
          stepId: `${station.spec.stationId}-${part.jobId}-r${part.reworkLoops}`,
          binding: station.spec.binding,
          workpiece: part.workpiece,
          fidelity,
          parameters: params,
          skipValidation: station.validatedOnce,
        });
        station.validatedOnce = true;

        part.workpiece = result.workpieceOut;
        const cycleSec = Math.max(0.1, result.kpiDelta.cycleTimeSec);
        if (cycleSec > maxBatchCycleSec) {
          maxBatchCycleSec = cycleSec;
        }
        station.estimatedCycleSec = cycleSec;
        station.energyKwh += result.kpiDelta.energyKwh;
        station.co2Kg += result.kpiDelta.co2Kg;
        machine.toolWear += result.kpiDelta.toolWearFraction;

        let partPeakKw = 0;
        for (const sample of result.telemetry) {
          if (sample.powerKw > partPeakKw) {
            partPeakKw = sample.powerKw;
          }
        }
        if (partPeakKw > batchPowerKw) {
          batchPowerKw = partPeakKw;
        }
      }

      // Check tool-wear changeover threshold (>= 0.85)
      let toolChangeSec = 0;
      if (machine.toolWear >= 0.85) {
        toolChangeSec = station.spec.toolChangeoverSec ?? 120;
        station.toolChangeovers += 1;
        machine.toolWear = 0;
        animationEvents.push({
          timeSec: nowSec,
          entityId: machine.machineId,
          entityKind: "station",
          stationId: station.spec.stationId,
          state: "tool_changeover",
        });
      }

      const setupSec = operatorTravelSec + toolChangeSec;
      const runStartSec = nowSec + setupSec;
      const runEndSec = runStartSec + maxBatchCycleSec;

      station.setupTimeSec += clippedOverlap(nowSec, setupSec, horizonSec);
      station.busyTimeSec += clippedOverlap(runStartSec, maxBatchCycleSec, horizonSec);
      machine.cumulativeBusySec += maxBatchCycleSec;

      if (batchPowerKw > 0) {
        powerDeltas.push({ timeSec: runStartSec, deltaKw: batchPowerKw });
        powerDeltas.push({ timeSec: runEndSec, deltaKw: -batchPowerKw });
      }

      // Check MTBF / MTTR breakdown
      let repairSec = 0;
      if (machine.cumulativeBusySec >= machine.nextBreakdownAtBusySec) {
        repairSec = (station.spec.mttrMinutes ?? 15) * 60;
        station.downTimeSec += clippedOverlap(runEndSec, repairSec, horizonSec);
        machine.nextBreakdownAtBusySec =
          machine.cumulativeBusySec + sampleBreakdownIntervalSec(station.spec.mtbfHours, rng);
        animationEvents.push({
          timeSec: runEndSec,
          entityId: machine.machineId,
          entityKind: "station",
          stationId: station.spec.stationId,
          state: "down",
        });
      }

      machine.busyUntilSec = runEndSec + repairSec;
      animationEvents.push({
        timeSec: runStartSec,
        entityId: machine.machineId,
        entityKind: "station",
        stationId: station.spec.stationId,
        state: "processing",
      });

      queue.push(runEndSec, "BATCH_COMPLETE", {
        kind: "BATCH_COMPLETE",
        stationIndex,
        machineIndex: mIdx,
        parts: batchParts,
      });
    }
  };

  // Seed initial arrivals over the horizon
  for (let t = 0; t < horizonSec; t += interarrivalSec) {
    queue.push(t, "ARRIVAL", { kind: "ARRIVAL", partSeq: nextPartSeq++ });
  }

  while (queue.size > 0) {
    const ev = queue.pop();
    if (!ev) {
      break;
    }
    if (ev.timeSec > horizonSec) {
      break;
    }

    const nowSec = ev.timeSec;
    const payload = ev.payload;

    if (payload.kind === "ARRIVAL") {
      if (canAdmitNewPart()) {
        admitPart(nowSec, payload.partSeq);
      } else {
        backlogReleases += 1;
      }
    } else if (payload.kind === "SHIFT_WAKE") {
      for (let sIdx = 0; sIdx < stations.length; sIdx++) {
        tryStartStation(sIdx, nowSec);
      }
    } else if (payload.kind === "STATION_TRY_START") {
      tryStartStation(payload.stationIndex, nowSec);
    } else if (payload.kind === "EDGE_DISPATCH") {
      dispatchAlongEdge(payload.fromStationIndex, payload.edge, payload.part, nowSec);
    } else if (payload.kind === "AGV_ARRIVAL") {
      const fleet = ensureAgvFleet();
      fleet.releaseNode(payload.edge.toStationId);
      animationEvents.push({
        timeSec: nowSec,
        entityId: payload.agvId,
        entityKind: "agv",
        stationId: payload.sentToCharger ? agvChargerNode : payload.edge.toStationId,
        state: payload.sentToCharger ? "charging" : "idle",
      });
      const toIdx = stationIndexById.get(payload.edge.toStationId);
      if (toIdx !== undefined) {
        deliverPartToStation(toIdx, payload.edge.fromStationId, payload.part, nowSec, false);
      }
      if (agvPendingDispatches.length > 0) {
        const pending = agvPendingDispatches.splice(0);
        for (const item of pending) {
          tryDispatchAgv(item.fromStationIndex, item.edge, item.part, nowSec);
        }
      }
    } else if (payload.kind === "AGV_WAKE") {
      scheduledAgvWakeSec.delete(nowSec);
      if (agvPendingDispatches.length > 0) {
        const pending = agvPendingDispatches.splice(0);
        for (const item of pending) {
          tryDispatchAgv(item.fromStationIndex, item.edge, item.part, nowSec);
        }
      }
    } else if (payload.kind === "ASRS_RETRIEVE") {
      const rack = ensureAsrsRack();
      const retRes = rack.retrieve(payload.part.jobId, nowSec);
      if (retRes.retrieved) {
        asrsOps += 1;
        animationEvents.push({
          timeSec: nowSec,
          entityId: payload.part.jobId,
          entityKind: "workpiece",
          stationId: rack.id,
          state: "asrs_retrieved",
        });
        if (retRes.readyAtSec <= horizonSec) {
          queue.push(retRes.readyAtSec, "TRANSPORT_ARRIVAL", {
            kind: "TRANSPORT_ARRIVAL",
            toStationIndex: payload.toStationIndex,
            fromStationId: payload.fromStationId,
            part: payload.part,
            fromAsrs: true,
          });
        }
        if (asrsPendingStores.length > 0) {
          const pending = asrsPendingStores.splice(0);
          for (const item of pending) {
            stageIntoAsrs(item.toStationIndex, item.fromStationId, item.part, nowSec);
          }
        }
      }
    } else if (payload.kind === "TRANSPORT_ARRIVAL") {
      deliverPartToStation(payload.toStationIndex, payload.fromStationId, payload.part, nowSec, payload.fromAsrs);
    } else if (payload.kind === "BATCH_COMPLETE") {
      const station = stations[payload.stationIndex];
      if (!station) {
        continue;
      }
      const machine = station.machines[payload.machineIndex];
      station.partsProcessed += payload.parts.length;

      if (machine && machine.busyUntilSec <= nowSec) {
        animationEvents.push({
          timeSec: nowSec,
          entityId: machine.machineId,
          entityKind: "station",
          stationId: station.spec.stationId,
          state: "idle",
        });
      }

      const handleTerminalPart = (part: SimPartToken): void => {
        // Final station: QIF spec + rework probability check
        const failedQuality = !isWorkpieceInSpec(part.workpiece) || rng() < reworkProbability;
        if (failedQuality) {
          if (part.reworkLoops < 1) {
            part.reworkLoops += 1;
            reworkCount += 1;
            part.arrivalSec = nowSec;
            station.queue.push(part);
            animationEvents.push({
              timeSec: nowSec,
              entityId: part.jobId,
              entityKind: "workpiece",
              stationId: station.spec.stationId,
              state: "rework",
            });
          } else {
            updateWipArea(nowSec);
            activeWip = Math.max(0, activeWip - part.wipWeight);
            scrapCount += 1;
            animationEvents.push({
              timeSec: nowSec,
              entityId: part.jobId,
              entityKind: "workpiece",
              stationId: station.spec.stationId,
              state: "scrapped",
            });
            if (backlogReleases > 0 && canAdmitNewPart()) {
              backlogReleases -= 1;
              admitPart(nowSec, nextPartSeq++);
            }
          }
        } else {
          updateWipArea(nowSec);
          activeWip = Math.max(0, activeWip - part.wipWeight);
          partsCompleted += 1;
          totalLeadTimeSec += nowSec - part.systemArrivalSec;
          animationEvents.push({
            timeSec: nowSec,
            entityId: part.jobId,
            entityKind: "workpiece",
            stationId: station.spec.stationId,
            state: "completed",
          });
          if (backlogReleases > 0 && canAdmitNewPart()) {
            backlogReleases -= 1;
            admitPart(nowSec, nextPartSeq++);
          }
        }
      };

      // Advance or finish each part in the batch
      for (const part of payload.parts) {
        if (!dag) {
          if (payload.stationIndex + 1 < stations.length) {
            const nextIdx = payload.stationIndex + 1;
            deliverPartToStation(nextIdx, station.spec.stationId, part, nowSec, false);
          } else {
            handleTerminalPart(part);
          }
          continue;
        }

        const outEdges = dag.outgoingEdges[payload.stationIndex] ?? [];
        if (outEdges.length === 0) {
          handleTerminalPart(part);
        } else if (outEdges.length === 1) {
          const onlyEdge = outEdges[0];
          if (onlyEdge) {
            dispatchAlongEdge(payload.stationIndex, onlyEdge, part, nowSec);
          }
        } else if (outEdges.some((e) => e.splitRatio !== undefined)) {
          const chosen = pickEdgeBySplitRatio(outEdges, rng);
          dispatchAlongEdge(payload.stationIndex, chosen, part, nowSec);
        } else if (dag.isForkStation[payload.stationIndex]) {
          const splitWeight = part.wipWeight / outEdges.length;
          for (let eIdx = 0; eIdx < outEdges.length; eIdx++) {
            const edge = outEdges[eIdx];
            if (!edge) {
              continue;
            }
            const clonedJobId = `${part.jobId}-f${eIdx}`;
            const clonedToken: SimPartToken = {
              ...part,
              jobId: clonedJobId,
              wipWeight: splitWeight,
              workpiece: {
                ...part.workpiece,
                id: clonedJobId,
                genealogy: [...part.workpiece.genealogy],
                features: [...part.workpiece.features],
              },
            };
            dispatchAlongEdge(payload.stationIndex, edge, clonedToken, nowSec);
          }
        } else {
          const rrCursor = outgoingRrCursor[payload.stationIndex] ?? 0;
          const chosen = outEdges[rrCursor % outEdges.length];
          outgoingRrCursor[payload.stationIndex] = rrCursor + 1;
          if (chosen) {
            dispatchAlongEdge(payload.stationIndex, chosen, part, nowSec);
          }
        }
      }

      // Kick current station (and upstream if KANBAN freed a slot)
      tryStartStation(payload.stationIndex, nowSec);
      if (controlPolicy === "KANBAN") {
        if (dag) {
          for (const inEdge of dag.incomingEdges[payload.stationIndex] ?? []) {
            const upIdx = stationIndexById.get(inEdge.fromStationId);
            if (upIdx !== undefined) {
              tryStartStation(upIdx, nowSec);
            }
          }
        } else if (payload.stationIndex > 0) {
          tryStartStation(payload.stationIndex - 1, nowSec);
        }
      }
      // If machine had repair window ending after nowSec, schedule wake at busyUntilSec
      if (machine && machine.busyUntilSec > nowSec && machine.busyUntilSec < horizonSec) {
        queue.push(machine.busyUntilSec, "STATION_TRY_START", {
          kind: "STATION_TRY_START",
          stationIndex: payload.stationIndex,
        });
      }
    }
  }

  updateWipArea(horizonSec);

  // Sweep-line peak power over [0, horizonSec]
  powerDeltas.sort((a, b) => a.timeSec - b.timeSec);
  let currentPowerKw = 0;
  let peakPowerKw = 0;
  for (const pd of powerDeltas) {
    if (pd.timeSec > horizonSec) {
      break;
    }
    currentPowerKw = Math.max(0, currentPowerKw + pd.deltaKw);
    if (currentPowerKw > peakPowerKw) {
      peakPowerKw = currentPowerKw;
    }
  }

  let totalCapacitySec = 0;
  let totalBusySec = 0;
  let totalSetupSec = 0;
  let totalDownSec = 0;
  let totalEnergyKwh = 0;
  let totalCo2Kg = 0;
  let bottleneckStationId = stations[0]?.spec.stationId ?? "";
  let highestLoadRatio = -1;

  const stationStats: StationUtilizationStats[] = stations.map((s) => {
    const capSec = s.machines.length * horizonSec;
    totalCapacitySec += capSec;
    totalBusySec += s.busyTimeSec;
    totalSetupSec += s.setupTimeSec;
    totalDownSec += s.downTimeSec;
    totalEnergyKwh += s.energyKwh;
    totalCo2Kg += s.co2Kg;

    const busyFraction = clamp01(s.busyTimeSec / capSec);
    const setupFraction = clamp01(s.setupTimeSec / capSec);
    const downFraction = clamp01(s.downTimeSec / capSec);
    const loadRatio = (s.busyTimeSec + s.setupTimeSec + s.downTimeSec) / capSec;

    if (loadRatio > highestLoadRatio) {
      highestLoadRatio = loadRatio;
      bottleneckStationId = s.spec.stationId;
    }

    return {
      stationId: s.spec.stationId,
      busyFraction,
      setupFraction,
      downFraction,
      partsProcessed: s.partsProcessed,
      toolChangeovers: s.toolChangeovers,
      energyKwh: s.energyKwh,
    };
  });

  const plannedAvailableSec = Math.max(1e-6, totalCapacitySec - totalDownSec - totalSetupSec);
  const availability = clamp01(plannedAvailableSec / Math.max(1e-6, totalCapacitySec));
  const performance = clamp01(totalBusySec / plannedAvailableSec);
  const totalQualityTrials = partsCompleted + scrapCount + reworkCount;
  const quality = totalQualityTrials > 0 ? clamp01(partsCompleted / totalQualityTrials) : 1;
  const oee = clamp01(availability * performance * quality);

  return {
    factoryId: options.factoryId,
    horizonSec,
    partsStarted,
    partsCompleted,
    scrapCount,
    reworkCount,
    throughputPerHour: partsCompleted / Math.max(1e-6, horizonSec / 3600),
    meanWip: wipAreaSec / horizonSec,
    meanLeadTimeSec: partsCompleted > 0 ? totalLeadTimeSec / partsCompleted : 0,
    availability,
    performance,
    quality,
    oee,
    peakPowerKw,
    totalEnergyKwh,
    co2PerGoodPartKg: partsCompleted > 0 ? totalCo2Kg / partsCompleted : 0,
    bottleneckStationId,
    stationStats,
    animationEvents,
    intralogisticsMetrics: {
      conveyorTransfers,
      conveyorBlockedEvents,
      agvTrips,
      agvRechargeEvents,
      asrsOps,
      assemblyMergesCompleted,
    },
  };
}

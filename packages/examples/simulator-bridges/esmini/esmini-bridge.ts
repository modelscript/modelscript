// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  decodeOsiTrafficUpdate,
  encodeOsiGroundTruth,
  openScenarioResultToOsiTrace,
  type OsiGroundTruth,
  type OsiInterfaceVersion,
  type OsiMovingObject,
  type OsiTraceDocument,
  type OsiTrafficUpdate,
} from "@modelscript/asam-osi";
import { OsmpOsiParticipant, type OsmpStepHandler } from "@modelscript/exchange/cosim";
import type { OpenDriveDocument } from "@modelscript/opendrive";
import {
  evaluateScenarioStl,
  parseOpenScenario,
  simulateScenario,
  type NamedStlSpec,
  type OpenScenarioDocument,
  type ScenarioSimulationResult,
  type ScenarioStlReport,
} from "@modelscript/openscenario";
import { StlMonitor, type StlEvaluationResult, type StlFormula, type TrajectoryTrace } from "@modelscript/runtime";
import fs from "node:fs";

export interface EsminiOsmpConfig {
  readonly simulator: string;
  readonly durationSec: number;
  readonly stepSizeSec: number;
  readonly egoName: string;
  readonly osiVersion: OsiInterfaceVersion;
  readonly osmpSensor: {
    readonly id: string;
    readonly modelName: string;
    readonly detectionRangeM: number;
    readonly ttcBrakeThresholdSec: number;
    readonly emergencyDecelMps2: number;
  };
  readonly stl: {
    readonly minGapM: number;
    readonly minTtcSec: number;
    readonly maxDecelMps2: number;
    readonly maxLatAccelMps2: number;
    readonly frictionMu: number;
  };
}

export interface EsminiOsmpBridgeOptions {
  readonly filename?: string | undefined;
  readonly durationSec?: number | undefined;
  readonly stepSizeSec?: number | undefined;
  readonly egoName?: string | undefined;
  readonly frictionMu?: number | undefined;
  readonly roadNetwork?: OpenDriveDocument | undefined;
  readonly parameterOverrides?: Record<string, number> | undefined;
  readonly osmpOnStep?: OsmpStepHandler | undefined;
  readonly stlSpecs?: NamedStlSpec[] | undefined;
  readonly osmpStlFormula?: StlFormula | undefined;
}

export interface EsminiOsmpBridgeResult {
  readonly document: OpenScenarioDocument;
  readonly simulation: ScenarioSimulationResult;
  readonly osiTrace: OsiTraceDocument;
  readonly trafficUpdates: readonly OsiTrafficUpdate[];
  readonly stlReport: ScenarioStlReport;
  readonly osmpTrace: TrajectoryTrace;
  readonly osmpStlEvaluation: StlEvaluationResult;
}

function loadDefaultEsminiConfig(): EsminiOsmpConfig {
  const raw = fs.readFileSync(new URL("./esmini-osmp-config.json", import.meta.url), "utf8");
  return JSON.parse(raw) as EsminiOsmpConfig;
}

function toOsiTimestamp(timeSec: number): { seconds: number; nanos: number } {
  const seconds = Math.floor(timeSec);
  const nanos = Math.min(999_999_999, Math.max(0, Math.round((timeSec - seconds) * 1e9)));
  return { seconds, nanos };
}

function createDefaultEsminiSensorHandler(cfg: EsminiOsmpConfig): OsmpStepHandler {
  return (gt: OsiGroundTruth, currentTime: number, stepSize: number): OsiTrafficUpdate => {
    const host =
      (gt.hostVehicleId !== undefined ? gt.movingObjects.find((m) => m.id === gt.hostVehicleId) : undefined) ??
      gt.movingObjects[0];

    const updated: OsiMovingObject[] = [];
    if (host) {
      const hx = host.base.position.x;
      const hy = host.base.position.y;
      const hvx = host.base.velocity?.x ?? 0;
      const hvy = host.base.velocity?.y ?? 0;
      const hSpeed = Math.hypot(hvx, hvy);
      const yaw = host.base.orientation.yaw;

      let closestGap = Number.POSITIVE_INFINITY;
      let leadSpeed = hSpeed;
      for (const other of gt.movingObjects) {
        if (other.id === host.id) continue;
        const dx = other.base.position.x - hx;
        const dy = other.base.position.y - hy;
        const along = dx * Math.cos(yaw) + dy * Math.sin(yaw);
        const lateral = Math.abs(-dx * Math.sin(yaw) + dy * Math.cos(yaw));
        if (along > 0 && along <= cfg.osmpSensor.detectionRangeM && lateral < 2.5 && along < closestGap) {
          closestGap = along;
          leadSpeed = Math.hypot(other.base.velocity?.x ?? 0, other.base.velocity?.y ?? 0);
        }
      }

      const relSpeed = hSpeed - leadSpeed;
      const ttc = relSpeed > 0.05 && Number.isFinite(closestGap) ? closestGap / relSpeed : 999.0;
      let cmdAccel = host.base.acceleration?.x ?? 0;
      if (ttc < cfg.osmpSensor.ttcBrakeThresholdSec && closestGap < cfg.osmpSensor.detectionRangeM) {
        cmdAccel = Math.min(cmdAccel, -cfg.osmpSensor.emergencyDecelMps2);
      }

      const nextSpeed = Math.max(0, hSpeed + cmdAccel * stepSize);
      const nextVx = nextSpeed * Math.cos(yaw);
      const nextVy = nextSpeed * Math.sin(yaw);

      updated.push({
        ...host,
        base: {
          ...host.base,
          position: {
            x: hx + hvx * stepSize + 0.5 * cmdAccel * Math.cos(yaw) * stepSize * stepSize,
            y: hy + hvy * stepSize + 0.5 * cmdAccel * Math.sin(yaw) * stepSize * stepSize,
            z: host.base.position.z,
          },
          velocity: {
            x: nextVx,
            y: nextVy,
            z: 0,
          },
          acceleration: {
            x: cmdAccel * Math.cos(yaw),
            y: cmdAccel * Math.sin(yaw),
            z: 0,
          },
        },
      });
    }

    return {
      version: gt.version ?? cfg.osiVersion,
      timestamp: toOsiTimestamp(currentTime + stepSize),
      update: updated,
    };
  };
}

/**
 * End-to-end esmini bridge: parses OpenSCENARIO (`.xosc`), simulates scenario kinematics,
 * projects to ASAM OSI 3.x (`OsiTraceDocument`), steps `OsmpOsiParticipant` across every
 * OSI frame, and evaluates quantitative STL safety specifications (`evaluateScenarioStl` + `StlMonitor`).
 */
export async function runEsminiOsmpBridge(
  xoscSource: string,
  options: EsminiOsmpBridgeOptions = {},
): Promise<EsminiOsmpBridgeResult> {
  const cfg = loadDefaultEsminiConfig();
  const durationSec = options.durationSec ?? cfg.durationSec;
  const stepSizeSec = options.stepSizeSec ?? cfg.stepSizeSec;
  const egoName = options.egoName ?? cfg.egoName;
  const frictionMu = options.frictionMu ?? cfg.stl.frictionMu;

  const document = parseOpenScenario(xoscSource, options.filename ?? "esmini-scenario.xosc", {
    parameterOverrides: options.parameterOverrides,
  });

  const simulation = simulateScenario(document, {
    duration: durationSec,
    stepSize: stepSizeSec,
    frictionMu,
    roadNetwork: options.roadNetwork,
    parameterOverrides: options.parameterOverrides,
  });

  const baseOsiTrace = openScenarioResultToOsiTrace(simulation, {
    version: cfg.osiVersion,
    egoName,
    baseTimestampSec: 0,
  });

  const osmp = new OsmpOsiParticipant({
    id: cfg.osmpSensor.id,
    modelName: cfg.osmpSensor.modelName,
    onStep: options.osmpOnStep ?? createDefaultEsminiSensorHandler(cfg),
  });

  const trafficUpdates: OsiTrafficUpdate[] = [];
  const frameCount = baseOsiTrace.frames.length;
  const osmpTime = new Float64Array(frameCount);
  const osmpEgoSpeed = new Float64Array(frameCount);
  const osmpLeadGap = new Float64Array(frameCount);
  const osmpEgoAccel = new Float64Array(frameCount);

  await osmp.initialize(0, durationSec, stepSizeSec);
  try {
    for (let i = 0; i < frameCount; i++) {
      const frame = baseOsiTrace.frames[i];
      if (!frame) continue;
      const tSec = frame.timestamp ? frame.timestamp.seconds + frame.timestamp.nanos * 1e-9 : i * stepSizeSec;

      const gtBytes = encodeOsiGroundTruth(frame);
      const inPtr = OsmpOsiParticipant.allocateMemory(gtBytes);
      await osmp.setInputs(
        new Map([
          ["OSMPGroundTruthIn.base.lo", inPtr.lo],
          ["OSMPGroundTruthIn.base.hi", inPtr.hi],
          ["OSMPGroundTruthIn.size", inPtr.size],
        ]),
      );
      await osmp.doStep(tSec, stepSizeSec);

      const outputs = await osmp.getOutputs();
      const lo = Number(outputs.get("OSMPTrafficUpdateOut.base.lo") ?? 0);
      const hi = Number(outputs.get("OSMPTrafficUpdateOut.base.hi") ?? 0);
      const size = Number(outputs.get("OSMPTrafficUpdateOut.size") ?? 0);
      const outBytes = OsmpOsiParticipant.readMemory(lo, hi, size) ?? osmp.getTrafficUpdateBytes();
      if (!outBytes || outBytes.byteLength === 0) {
        throw new Error(`esmini OsmpOsiParticipant produced empty output at frame ${i} (t=${tSec}s)`);
      }

      const update = decodeOsiTrafficUpdate(outBytes);
      trafficUpdates.push(update);

      const hostId = frame.hostVehicleId;
      const updatedHost =
        (hostId !== undefined ? update.update.find((m) => m.id === hostId) : undefined) ?? update.update[0];

      const vx = updatedHost?.base.velocity?.x ?? 0;
      const vy = updatedHost?.base.velocity?.y ?? 0;
      const ax = updatedHost?.base.acceleration?.x ?? 0;
      const ay = updatedHost?.base.acceleration?.y ?? 0;
      const hx = updatedHost?.base.position.x ?? 0;
      const hy = updatedHost?.base.position.y ?? 0;

      let minAheadGap = 1000.0;
      for (const mo of frame.movingObjects) {
        if (mo.id === hostId) continue;
        const dx = mo.base.position.x - hx;
        const dy = mo.base.position.y - hy;
        if (dx > 0 && Math.abs(dy) < 2.5) {
          const dist = Math.hypot(dx, dy);
          if (dist < minAheadGap) minAheadGap = dist;
        }
      }

      osmpTime[i] = Math.round(tSec * 1e9) / 1e9;
      osmpEgoSpeed[i] = Math.hypot(vx, vy);
      osmpLeadGap[i] = minAheadGap;
      osmpEgoAccel[i] = Math.hypot(ax, ay) * (ax < 0 ? -1 : 1);
    }
  } finally {
    await osmp.terminate();
  }

  const osiTrace: OsiTraceDocument = {
    ...baseOsiTrace,
    trafficUpdates,
  };

  const stlReport = evaluateScenarioStl(simulation, options.stlSpecs, { frictionMu });

  const osmpTrace: TrajectoryTrace = {
    time: osmpTime,
    signals: {
      osmp_ego_speed: osmpEgoSpeed,
      osmp_lead_gap: osmpLeadGap,
      osmp_ego_accel: osmpEgoAccel,
    },
  };

  const evalDuration = frameCount > 0 ? osmpTime[frameCount - 1]! : durationSec;
  const osmpFormula =
    options.osmpStlFormula ??
    StlMonitor.always(
      [0, evalDuration],
      StlMonitor.and(
        StlMonitor.predicate("osmp_lead_gap", ">=", cfg.stl.minGapM),
        StlMonitor.predicate("osmp_ego_accel", ">=", -cfg.stl.maxDecelMps2),
      ),
    );
  const osmpStlEvaluation = StlMonitor.evaluate(osmpFormula, osmpTrace);

  return {
    document,
    simulation,
    osiTrace,
    trafficUpdates,
    stlReport,
    osmpTrace,
    osmpStlEvaluation,
  };
}

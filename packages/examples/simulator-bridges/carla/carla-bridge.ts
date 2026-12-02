// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  decodeOsiTrafficUpdate,
  encodeOsiGroundTruth,
  type OsiGroundTruth,
  type OsiMovingObject,
  type OsiTraceDocument,
  type OsiTrafficUpdate,
} from "@modelscript/asam-osi";
import {
  Ros2CommandGuard,
  type Ros2SafetyPolicy,
  type Ros2SafetyVerdict,
  type RosbridgeTransportFactory,
} from "@modelscript/exchange";
import { OsmpOsiParticipant, Ros2CosimParticipant, type OsmpStepHandler } from "@modelscript/exchange/cosim";
import {
  encodeCdrOdometry,
  encodeCdrTwist,
  writeMcap,
  yawToQuaternion,
  type McapMessageInput,
} from "@modelscript/mcap";
import fs from "node:fs";

export interface CarlaVehicleInit {
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly z?: number | undefined;
  readonly vx?: number | undefined;
  readonly yaw?: number | undefined;
}

export interface CarlaVehicleState {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly vx: number;
  readonly yaw: number;
}

export interface CarlaAebSettings {
  readonly triggerDistanceM?: number | undefined;
  readonly maxDecelMps2?: number | undefined;
  readonly targetStopDistanceM?: number | undefined;
}

export interface CarlaAebResolvedSettings {
  readonly triggerDistanceM: number;
  readonly maxDecelMps2: number;
  readonly targetStopDistanceM: number;
}

export interface CarlaCosimConfig {
  readonly simulator: string;
  readonly rosbridgeUrl: string;
  readonly stepSizeSec: number;
  readonly durationSec: number;
  readonly egoVehicleId: number;
  readonly leadVehicleId: number;
  readonly initialEgo: CarlaVehicleState;
  readonly initialLead: CarlaVehicleState;
  readonly aeb: CarlaAebResolvedSettings;
  readonly topics: {
    readonly cmdVel: {
      readonly variableName: string;
      readonly topic: string;
      readonly msgType: string;
      readonly fieldPath: string;
    };
    readonly odom: {
      readonly variableName: string;
      readonly topic: string;
      readonly msgType: string;
      readonly fieldPath: string;
    };
  };
  readonly safetyPolicy: Ros2SafetyPolicy;
  readonly mcap: {
    readonly profile: string;
    readonly library: string;
    readonly chunked: boolean;
  };
}

export interface CarlaBridgeOptions {
  readonly rosbridgeUrl?: string | undefined;
  readonly transportFactory?: RosbridgeTransportFactory | undefined;
  readonly stepSizeSec?: number | undefined;
  readonly durationSec?: number | undefined;
  readonly safetyPolicy?: Ros2SafetyPolicy | undefined;
  readonly osmpOnStep?: OsmpStepHandler | undefined;
  readonly initialEgo?: CarlaVehicleInit | undefined;
  readonly initialLead?: CarlaVehicleInit | undefined;
  readonly aeb?: CarlaAebSettings | undefined;
  readonly baseTimestampNs?: bigint | undefined;
  readonly chunkedMcap?: boolean | undefined;
  readonly clampUnsafeCommands?: boolean | undefined;
  readonly overrideCommandVx?: ((tSec: number, stepIndex: number) => number | undefined) | undefined;
}

export interface CarlaBridgeStepSample {
  readonly timeSec: number;
  readonly egoX: number;
  readonly egoVx: number;
  readonly leadX: number;
  readonly leadVx: number;
  readonly gapM: number;
  readonly commandedVx: number;
  readonly ros2OdomVx: number;
  readonly aebActive: boolean;
  readonly clamped: boolean;
}

export interface CarlaBridgeResult {
  readonly mcapBytes: Uint8Array;
  readonly osiTrace: OsiTraceDocument;
  readonly steps: readonly CarlaBridgeStepSample[];
  readonly verdicts: readonly Ros2SafetyVerdict[];
  readonly clampedCount: number;
  readonly minGapM: number;
  readonly aebTriggered: boolean;
}

function loadDefaultCarlaConfig(): CarlaCosimConfig {
  const raw = fs.readFileSync(new URL("./carla-cosim-config.json", import.meta.url), "utf8");
  return JSON.parse(raw) as CarlaCosimConfig;
}

function toOsiTimestamp(timeSec: number): { seconds: number; nanos: number } {
  const seconds = Math.floor(timeSec);
  const nanos = Math.min(999_999_999, Math.max(0, Math.round((timeSec - seconds) * 1e9)));
  return { seconds, nanos };
}

function buildDefaultCarlaAebHandler(egoId: number, leadId: number, aeb: CarlaAebResolvedSettings): OsmpStepHandler {
  return (gt: OsiGroundTruth, currentTime: number, stepSize: number): OsiTrafficUpdate => {
    const ego = gt.movingObjects.find((m) => m.id === egoId) ?? gt.movingObjects[0];
    const lead = gt.movingObjects.find((m) => m.id === leadId);
    const nextTime = currentTime + stepSize;

    const updated: OsiMovingObject[] = [];
    if (ego) {
      const egoVx = ego.base.velocity?.x ?? 0;
      const egoVy = ego.base.velocity?.y ?? 0;
      const gap = lead ? lead.base.position.x - ego.base.position.x : Number.POSITIVE_INFINITY;
      const closingSpeed = lead ? egoVx - (lead.base.velocity?.x ?? 0) : 0;

      let accelX = 0;
      if (gap <= aeb.triggerDistanceM && (closingSpeed > 0 || gap <= aeb.targetStopDistanceM + 2.0)) {
        accelX = -aeb.maxDecelMps2;
      }

      const nextVx = Math.max(0, egoVx + accelX * stepSize);
      const effectiveAccel = (nextVx - egoVx) / Math.max(1e-9, stepSize);
      const nextX = ego.base.position.x + egoVx * stepSize + 0.5 * effectiveAccel * stepSize * stepSize;

      updated.push({
        ...ego,
        base: {
          ...ego.base,
          position: {
            x: nextX,
            y: ego.base.position.y,
            z: ego.base.position.z,
          },
          velocity: {
            x: nextVx,
            y: egoVy,
            z: 0,
          },
          acceleration: {
            x: effectiveAccel,
            y: 0,
            z: 0,
          },
        },
      });
    }

    return {
      version: gt.version ?? { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: toOsiTimestamp(nextTime),
      update: updated,
    };
  };
}

function clampLinearSpeed(vx: number, policy: Ros2SafetyPolicy): { value: number; clamped: boolean } {
  if (policy.maxLinearSpeedMps === undefined || !Number.isFinite(vx)) {
    return { value: vx, clamped: false };
  }
  const limit = policy.maxLinearSpeedMps;
  if (Math.abs(vx) > limit) {
    return { value: Math.sign(vx) * limit, clamped: true };
  }
  return { value: vx, clamped: false };
}

/**
 * Closed-loop CARLA bridge coupling `OsmpOsiParticipant`, `Ros2CosimParticipant`,
 * `Ros2CommandGuard` (`Ros2SafetyPolicy`), and deterministic `@modelscript/mcap` capture.
 */
export async function runCarlaClosedLoopBridge(options: CarlaBridgeOptions = {}): Promise<CarlaBridgeResult> {
  const cfg = loadDefaultCarlaConfig();
  const rosbridgeUrl = options.rosbridgeUrl ?? cfg.rosbridgeUrl;
  const stepSizeSec = options.stepSizeSec ?? cfg.stepSizeSec;
  const durationSec = options.durationSec ?? cfg.durationSec;
  const safetyPolicy: Ros2SafetyPolicy = options.safetyPolicy ?? cfg.safetyPolicy;
  const baseTimestampNs = options.baseTimestampNs ?? 1_700_000_000_000_000_000n;
  const chunkedMcap = options.chunkedMcap ?? cfg.mcap.chunked;

  const aebSettings: CarlaAebResolvedSettings = {
    triggerDistanceM: options.aeb?.triggerDistanceM ?? cfg.aeb.triggerDistanceM,
    maxDecelMps2: options.aeb?.maxDecelMps2 ?? cfg.aeb.maxDecelMps2,
    targetStopDistanceM: options.aeb?.targetStopDistanceM ?? cfg.aeb.targetStopDistanceM,
  };

  let egoX = options.initialEgo?.x ?? cfg.initialEgo.x;
  const egoY = options.initialEgo?.y ?? cfg.initialEgo.y;
  const egoZ = options.initialEgo?.z ?? cfg.initialEgo.z;
  let egoVx = options.initialEgo?.vx ?? cfg.initialEgo.vx;
  const egoYaw = options.initialEgo?.yaw ?? cfg.initialEgo.yaw;

  let leadX = options.initialLead?.x ?? cfg.initialLead.x;
  const leadY = options.initialLead?.y ?? cfg.initialLead.y;
  const leadZ = options.initialLead?.z ?? cfg.initialLead.z;
  const leadVx = options.initialLead?.vx ?? cfg.initialLead.vx;
  const leadYaw = options.initialLead?.yaw ?? cfg.initialLead.yaw;

  const osmp = new OsmpOsiParticipant({
    id: "carla_osmp_aeb",
    modelName: "CarlaOsiAebController",
    onStep: options.osmpOnStep ?? buildDefaultCarlaAebHandler(cfg.egoVehicleId, cfg.leadVehicleId, aebSettings),
  });

  const ros2 = new Ros2CosimParticipant({
    id: "carla_ros2_ego",
    modelName: "CarlaRos2Bridge",
    rosbridgeUrl,
    transportFactory: options.transportFactory,
    inputs: [cfg.topics.cmdVel],
    outputs: [cfg.topics.odom],
    safetyPolicy,
  });

  const guard = new Ros2CommandGuard(safetyPolicy);
  const frames: OsiGroundTruth[] = [];
  const trafficUpdates: OsiTrafficUpdate[] = [];
  const steps: CarlaBridgeStepSample[] = [];
  const verdicts: Ros2SafetyVerdict[] = [];
  const mcapMessages: McapMessageInput[] = [];

  let clampedCount = 0;
  let minGapM = Number.POSITIVE_INFINITY;
  let aebTriggered = false;

  const totalSteps = Math.max(1, Math.round(durationSec / stepSizeSec));

  await osmp.initialize(0, durationSec, stepSizeSec);
  await ros2.initialize(0, durationSec, stepSizeSec);

  try {
    for (let k = 0; k < totalSteps; k++) {
      const t = Math.round(k * stepSizeSec * 1e9) / 1e9;
      const gapM = leadX - egoX;
      if (gapM < minGapM) {
        minGapM = gapM;
      }

      const gt: OsiGroundTruth = {
        version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
        timestamp: toOsiTimestamp(t),
        hostVehicleId: cfg.egoVehicleId,
        lanes: [{ id: -1, isHostVehicleLane: true }],
        stationaryObjects: [],
        movingObjects: [
          {
            id: cfg.egoVehicleId,
            type: "CAR",
            assignedLaneIds: [-1],
            base: {
              dimension: { length: 4.6, width: 1.9, height: 1.5 },
              position: { x: egoX, y: egoY, z: egoZ },
              orientation: { roll: 0, pitch: 0, yaw: egoYaw },
              velocity: { x: egoVx, y: 0, z: 0 },
              acceleration: { x: 0, y: 0, z: 0 },
            },
          },
          {
            id: cfg.leadVehicleId,
            type: "CAR",
            assignedLaneIds: [-1],
            base: {
              dimension: { length: 4.5, width: 1.9, height: 1.5 },
              position: { x: leadX, y: leadY, z: leadZ },
              orientation: { roll: 0, pitch: 0, yaw: leadYaw },
              velocity: { x: leadVx, y: 0, z: 0 },
              acceleration: { x: 0, y: 0, z: 0 },
            },
          },
        ],
      };

      const gtBytes = encodeOsiGroundTruth(gt);
      const inPtr = OsmpOsiParticipant.allocateMemory(gtBytes);
      await osmp.setInputs(
        new Map([
          ["OSMPGroundTruthIn.base.lo", inPtr.lo],
          ["OSMPGroundTruthIn.base.hi", inPtr.hi],
          ["OSMPGroundTruthIn.size", inPtr.size],
        ]),
      );
      await osmp.doStep(t, stepSizeSec);

      const osmpOuts = await osmp.getOutputs();
      const outLo = Number(osmpOuts.get("OSMPTrafficUpdateOut.base.lo") ?? 0);
      const outHi = Number(osmpOuts.get("OSMPTrafficUpdateOut.base.hi") ?? 0);
      const outSize = Number(osmpOuts.get("OSMPTrafficUpdateOut.size") ?? 0);
      const ptrBytes = OsmpOsiParticipant.readMemory(outLo, outHi, outSize);
      const tuBytes = ptrBytes ?? osmp.getTrafficUpdateBytes();
      if (!tuBytes || tuBytes.byteLength === 0) {
        throw new Error(`OSMP participant produced empty TrafficUpdate at t=${t}s`);
      }

      const tu = decodeOsiTrafficUpdate(tuBytes);
      const egoUpdate = tu.update.find((m) => m.id === cfg.egoVehicleId) ?? tu.update[0];
      const osmpNextVx = egoUpdate?.base.velocity?.x ?? egoVx;
      const osmpNextX = egoUpdate?.base.position.x ?? egoX + egoVx * stepSizeSec;
      const osmpAccelX = egoUpdate?.base.acceleration?.x ?? 0;
      const aebActive = osmpAccelX < -0.5 || osmpNextVx < egoVx - 1e-4;
      if (aebActive) {
        aebTriggered = true;
      }

      const overrideVx = options.overrideCommandVx?.(t, k);
      let commandedVx = overrideVx !== undefined ? overrideVx : osmpNextVx;
      const rawVerdict = guard.verifyPublish(cfg.topics.cmdVel.topic, cfg.topics.cmdVel.msgType, {
        linear: { x: commandedVx, y: 0, z: 0 },
        angular: { x: 0, y: 0, z: 0 },
      });
      verdicts.push(rawVerdict);

      let clamped = false;
      if (!rawVerdict.allowed && options.clampUnsafeCommands) {
        const clampedRes = clampLinearSpeed(commandedVx, safetyPolicy);
        commandedVx = clampedRes.value;
        clamped = clampedRes.clamped;
        if (clamped) clampedCount++;
      }

      await ros2.setInputs(new Map([[cfg.topics.cmdVel.variableName, commandedVx]]));
      await ros2.doStep(t, stepSizeSec);
      const ros2Outs = await ros2.getOutputs();
      const ros2OdomRaw = ros2Outs.get(cfg.topics.odom.variableName);
      const ros2OdomVx = typeof ros2OdomRaw === "number" ? ros2OdomRaw : egoVx;

      frames.push(gt);
      trafficUpdates.push(tu);

      const logTime = baseTimestampNs + BigInt(Math.round(t * 1e9));
      const stamp = {
        sec: Math.floor(Number(logTime / 1_000_000_000n)),
        nanosec: Number(logTime % 1_000_000_000n),
      };

      mcapMessages.push({
        channelId: 1,
        sequence: k,
        logTime,
        publishTime: logTime,
        data: encodeCdrTwist({
          linear: { x: commandedVx, y: 0, z: 0 },
          angular: { x: 0, y: 0, z: 0 },
        }),
      });

      mcapMessages.push({
        channelId: 2,
        sequence: k,
        logTime,
        publishTime: logTime,
        data: encodeCdrOdometry({
          header: { stamp, frameId: "map" },
          childFrameId: "ego_vehicle",
          pose: {
            pose: {
              position: { x: egoX, y: egoY, z: egoZ },
              orientation: yawToQuaternion(egoYaw),
            },
            covariance: [],
          },
          twist: {
            twist: {
              linear: { x: egoVx, y: 0, z: 0 },
              angular: { x: 0, y: 0, z: 0 },
            },
            covariance: [],
          },
        }),
      });

      steps.push({
        timeSec: t,
        egoX,
        egoVx,
        leadX,
        leadVx,
        gapM,
        commandedVx,
        ros2OdomVx,
        aebActive,
        clamped,
      });

      egoX = osmpNextX;
      egoVx = clamped ? commandedVx : osmpNextVx;
      leadX += leadVx * stepSizeSec;
    }
  } finally {
    await osmp.terminate();
    await ros2.terminate();
  }

  const mcapBytes = writeMcap(
    {
      header: { profile: cfg.mcap.profile, library: cfg.mcap.library },
      schemas: [
        {
          id: 1,
          name: cfg.topics.cmdVel.msgType,
          encoding: "ros2msg",
          data: "geometry_msgs/Vector3 linear\ngeometry_msgs/Vector3 angular\n",
        },
        {
          id: 2,
          name: cfg.topics.odom.msgType,
          encoding: "ros2msg",
          data: "std_msgs/Header header\nstring child_frame_id\ngeometry_msgs/PoseWithCovariance pose\ngeometry_msgs/TwistWithCovariance twist\n",
        },
      ],
      channels: [
        {
          id: 1,
          schemaId: 1,
          topic: cfg.topics.cmdVel.topic,
          messageEncoding: "cdr",
          metadata: { simulator: "carla", role: "ego_control" },
        },
        {
          id: 2,
          schemaId: 2,
          topic: cfg.topics.odom.topic,
          messageEncoding: "cdr",
          metadata: { simulator: "carla", role: "ego_state" },
        },
      ],
      messages: mcapMessages,
    },
    { chunked: chunkedMcap },
  );

  const osiTrace: OsiTraceDocument = {
    format: "protobuf",
    frames,
    trafficUpdates,
    parseErrors: [],
  };

  return {
    mcapBytes,
    osiTrace,
    steps,
    verdicts,
    clampedCount,
    minGapM: Number.isFinite(minGapM) ? minGapM : 0,
    aebTriggered,
  };
}

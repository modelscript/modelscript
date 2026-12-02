// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  computeSimToRealDiff,
  Ros2CommandGuard,
  type Ros2SafetyPolicy,
  type Ros2SafetyVerdict,
  type RosbridgeTransportFactory,
  type SimToRealDiffResult,
  type TimeSeriesSample,
} from "@modelscript/exchange";
import { Ros2CosimParticipant } from "@modelscript/exchange/cosim";
import {
  encodeCdrOdometry,
  encodeCdrTwist,
  extractTrajectoryTrace,
  parseMcap,
  writeMcap,
  yawToQuaternion,
  type McapDocument,
  type McapMessageInput,
} from "@modelscript/mcap";
import type { TrajectoryTrace } from "@modelscript/runtime";
import fs from "node:fs";

export interface IsaacRos2Config {
  readonly simulator: string;
  readonly rosbridgeUrl: string;
  readonly stepSizeSec: number;
  readonly durationSec: number;
  readonly topics: {
    readonly cmdVel: {
      readonly variableName: string;
      readonly topic: string;
      readonly msgType: string;
      readonly fieldPath: string;
    };
    readonly odomX: {
      readonly variableName: string;
      readonly topic: string;
      readonly msgType: string;
      readonly fieldPath: string;
    };
    readonly odomY: {
      readonly variableName: string;
      readonly topic: string;
      readonly msgType: string;
      readonly fieldPath: string;
    };
    readonly odomVx: {
      readonly variableName: string;
      readonly topic: string;
      readonly msgType: string;
      readonly fieldPath: string;
    };
  };
  readonly safetyPolicy: Ros2SafetyPolicy;
  readonly simToReal: {
    readonly rmseThreshold: number;
  };
  readonly mcap: {
    readonly profile: string;
    readonly library: string;
    readonly chunked: boolean;
    readonly compression: "" | "zlib";
  };
}

export interface IsaacCommandSample {
  readonly linearX: number;
  readonly angularZ?: number | undefined;
}

export interface IsaacSimBridgeOptions {
  readonly rosbridgeUrl?: string | undefined;
  readonly transportFactory?: RosbridgeTransportFactory | undefined;
  readonly stepSizeSec?: number | undefined;
  readonly durationSec?: number | undefined;
  readonly safetyPolicy?: Ros2SafetyPolicy | undefined;
  readonly clampUnsafeCommands?: boolean | undefined;
  readonly commandProfile?: ((tSec: number, stepIndex: number) => IsaacCommandSample) | undefined;
  readonly referenceTrace?: Record<string, readonly TimeSeriesSample[]> | undefined;
  readonly rmseThreshold?: number | undefined;
  readonly baseTimestampNs?: bigint | undefined;
  readonly chunkedMcap?: boolean | undefined;
  readonly compression?: "" | "zlib" | undefined;
}

export interface IsaacStepTelemetry {
  readonly timeSec: number;
  readonly rawLinearX: number;
  readonly commandedVx: number;
  readonly odomX: number;
  readonly odomY: number;
  readonly odomVx: number;
  readonly clamped: boolean;
}

export interface IsaacSimBridgeResult {
  readonly mcapBytes: Uint8Array;
  readonly mcapDocument: McapDocument;
  readonly trajectoryTrace: TrajectoryTrace;
  readonly simToRealDiff: SimToRealDiffResult;
  readonly steps: readonly IsaacStepTelemetry[];
  readonly verdicts: readonly Ros2SafetyVerdict[];
  readonly clampedCount: number;
}

function loadDefaultIsaacConfig(): IsaacRos2Config {
  const raw = fs.readFileSync(new URL("./isaac-ros2-config.json", import.meta.url), "utf8");
  return JSON.parse(raw) as IsaacRos2Config;
}

function defaultIsaacCommandProfile(tSec: number): IsaacCommandSample {
  const ramp = Math.min(1.0, tSec / 0.5);
  return {
    linearX: 1.5 * ramp,
    angularZ: 0.0,
  };
}

function clampToSafetyPolicy(
  sample: IsaacCommandSample,
  policy: Ros2SafetyPolicy,
): { linearX: number; angularZ: number; clamped: boolean } {
  let linearX = sample.linearX;
  let angularZ = sample.angularZ ?? 0;
  let clamped = false;

  if (policy.maxLinearSpeedMps !== undefined && Number.isFinite(linearX)) {
    if (Math.abs(linearX) > policy.maxLinearSpeedMps) {
      linearX = Math.sign(linearX) * policy.maxLinearSpeedMps;
      clamped = true;
    }
  }
  if (policy.maxAngularSpeedRadps !== undefined && Number.isFinite(angularZ)) {
    if (Math.abs(angularZ) > policy.maxAngularSpeedRadps) {
      angularZ = Math.sign(angularZ) * policy.maxAngularSpeedRadps;
      clamped = true;
    }
  }
  return { linearX, angularZ, clamped };
}

function traceSignalsToSeries(
  trace: TrajectoryTrace,
  signalNames: readonly string[],
): Record<string, TimeSeriesSample[]> {
  const out: Record<string, TimeSeriesSample[]> = {};
  for (const name of signalNames) {
    const arr = trace.signals[name];
    if (!arr) continue;
    const samples: TimeSeriesSample[] = [];
    for (let i = 0; i < trace.time.length; i++) {
      const t = trace.time[i];
      const v = arr[i];
      if (t !== undefined && v !== undefined) {
        samples.push({ t, value: v });
      }
    }
    out[name] = samples;
  }
  return out;
}

/**
 * NVIDIA Isaac Sim bridge coupling `Ros2CosimParticipant` and `Ros2CommandGuard`
 * over `/cmd_vel` & `/odom`, capturing telemetry into an `.mcap` recording, extracting
 * a `TrajectoryTrace`, and running `computeSimToRealDiff` against a reference trace.
 */
export async function runIsaacSimBridge(options: IsaacSimBridgeOptions = {}): Promise<IsaacSimBridgeResult> {
  const cfg = loadDefaultIsaacConfig();
  const rosbridgeUrl = options.rosbridgeUrl ?? cfg.rosbridgeUrl;
  const stepSizeSec = options.stepSizeSec ?? cfg.stepSizeSec;
  const durationSec = options.durationSec ?? cfg.durationSec;
  const safetyPolicy: Ros2SafetyPolicy = options.safetyPolicy ?? cfg.safetyPolicy;
  const rmseThreshold = options.rmseThreshold ?? cfg.simToReal.rmseThreshold;
  const baseTimestampNs = options.baseTimestampNs ?? 1_700_000_000_000_000_000n;
  const chunkedMcap = options.chunkedMcap ?? cfg.mcap.chunked;
  const compression = options.compression ?? cfg.mcap.compression;
  const commandProfile = options.commandProfile ?? defaultIsaacCommandProfile;

  const guard = new Ros2CommandGuard(safetyPolicy);
  const ros2 = new Ros2CosimParticipant({
    id: "isaac_sim_ros2",
    modelName: "IsaacSimRos2Robot",
    rosbridgeUrl,
    transportFactory: options.transportFactory,
    inputs: [cfg.topics.cmdVel],
    outputs: [cfg.topics.odomX, cfg.topics.odomY, cfg.topics.odomVx],
    safetyPolicy,
  });

  const totalSteps = Math.max(1, Math.round(durationSec / stepSizeSec));
  const mcapMessages: McapMessageInput[] = [];
  const steps: IsaacStepTelemetry[] = [];
  const verdicts: Ros2SafetyVerdict[] = [];
  const defaultReferenceX: TimeSeriesSample[] = [];
  const defaultReferenceVx: TimeSeriesSample[] = [];

  let clampedCount = 0;
  let refX = 0;

  await ros2.initialize(0, durationSec, stepSizeSec);
  try {
    for (let k = 0; k < totalSteps; k++) {
      const t = Math.round(k * stepSizeSec * 1e9) / 1e9;
      const rawCmd = commandProfile(t, k);
      const rawAngularZ = rawCmd.angularZ ?? 0;

      const verdict = guard.verifyPublish(cfg.topics.cmdVel.topic, cfg.topics.cmdVel.msgType, {
        linear: { x: rawCmd.linearX, y: 0, z: 0 },
        angular: { x: 0, y: 0, z: rawAngularZ },
      });
      verdicts.push(verdict);

      let commandedVx = rawCmd.linearX;
      let commandedWz = rawAngularZ;
      let clamped = false;
      if (!verdict.allowed && options.clampUnsafeCommands) {
        const clampedCmd = clampToSafetyPolicy(rawCmd, safetyPolicy);
        commandedVx = clampedCmd.linearX;
        commandedWz = clampedCmd.angularZ;
        clamped = clampedCmd.clamped;
        if (clamped) clampedCount++;
      }

      await ros2.setInputs(new Map([[cfg.topics.cmdVel.variableName, commandedVx]]));
      await ros2.doStep(t, stepSizeSec);
      const outs = await ros2.getOutputs();

      const odomXRaw = outs.get(cfg.topics.odomX.variableName);
      const odomYRaw = outs.get(cfg.topics.odomY.variableName);
      const odomVxRaw = outs.get(cfg.topics.odomVx.variableName);
      const odomX = typeof odomXRaw === "number" ? odomXRaw : refX;
      const odomY = typeof odomYRaw === "number" ? odomYRaw : 0;
      const odomVx = typeof odomVxRaw === "number" ? odomVxRaw : commandedVx;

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
          angular: { x: 0, y: 0, z: commandedWz },
        }),
      });

      mcapMessages.push({
        channelId: 2,
        sequence: k,
        logTime,
        publishTime: logTime,
        data: encodeCdrOdometry({
          header: { stamp, frameId: "odom" },
          childFrameId: "base_link",
          pose: {
            pose: {
              position: { x: odomX, y: odomY, z: 0 },
              orientation: yawToQuaternion(0),
            },
            covariance: [],
          },
          twist: {
            twist: {
              linear: { x: odomVx, y: 0, z: 0 },
              angular: { x: 0, y: 0, z: commandedWz },
            },
            covariance: [],
          },
        }),
      });

      steps.push({
        timeSec: t,
        rawLinearX: rawCmd.linearX,
        commandedVx,
        odomX,
        odomY,
        odomVx,
        clamped,
      });

      defaultReferenceX.push({ t, value: refX });
      defaultReferenceVx.push({ t, value: commandedVx });
      refX += commandedVx * stepSizeSec;
    }
  } finally {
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
          name: cfg.topics.odomX.msgType,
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
          metadata: { simulator: "isaac-sim", role: "velocity_command" },
        },
        {
          id: 2,
          schemaId: 2,
          topic: cfg.topics.odomX.topic,
          messageEncoding: "cdr",
          metadata: { simulator: "isaac-sim", role: "odometry" },
        },
      ],
      messages: mcapMessages,
    },
    { chunked: chunkedMcap, compression },
  );

  const mcapDocument = parseMcap(mcapBytes);
  const trajectoryTrace = extractTrajectoryTrace(mcapDocument, {
    topics: {
      [cfg.topics.odomX.topic]: "odom",
      [cfg.topics.cmdVel.topic]: "cmd",
    },
    relativeTime: true,
  });

  const referenceTrace = options.referenceTrace ?? {
    "odom.x": defaultReferenceX,
    "odom.vx": defaultReferenceVx,
  };
  const simulatedSeries = traceSignalsToSeries(trajectoryTrace, Object.keys(referenceTrace));
  const simToRealDiff = computeSimToRealDiff(simulatedSeries, referenceTrace, rmseThreshold);

  return {
    mcapBytes,
    mcapDocument,
    trajectoryTrace,
    simToRealDiff,
    steps,
    verdicts,
    clampedCount,
  };
}

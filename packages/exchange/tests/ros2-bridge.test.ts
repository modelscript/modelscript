// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Ros2CosimParticipant } from "../src/cosim/participants/ros2-participant.js";
import { RosbridgeClient } from "../src/ros2/rosbridge-client.js";
import { Ros2CommandGuard } from "../src/ros2/safety-guard.js";
import { computeSimToRealDiff } from "../src/ros2/sim-to-real.js";
import type { RosbridgeTransport } from "../src/ros2/types.js";

function createMockRosbridgeTransport(): {
  transport: RosbridgeTransport;
  sent: Array<Record<string, unknown>>;
  pushIncoming: (msg: Record<string, unknown>) => void;
} {
  let msgCb: ((data: string) => void) | null = null;
  let openCb: (() => void) | null = null;
  let closeCb: ((code?: number, reason?: string) => void) | null = null;
  let readyState = 0;
  const sent: Array<Record<string, unknown>> = [];

  const pushIncoming = (msg: Record<string, unknown>): void => {
    msgCb?.(JSON.stringify(msg));
  };

  const transport: RosbridgeTransport = {
    get readyState() {
      return readyState;
    },
    send(data: string) {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      sent.push(parsed);

      if (parsed["op"] === "call_service") {
        const service = parsed["service"] as string;
        const id = parsed["id"] as string;
        queueMicrotask(() => {
          if (service === "/rosapi/topics") {
            pushIncoming({
              op: "service_response",
              id,
              service,
              result: true,
              values: {
                topics: ["/joint_states", "/cmd_vel"],
                types: ["sensor_msgs/msg/JointState", "geometry_msgs/msg/Twist"],
              },
            });
          } else if (service === "/rosapi/nodes") {
            pushIncoming({
              op: "service_response",
              id,
              service,
              result: true,
              values: { nodes: ["/robot_state_publisher", "/controller_manager"] },
            });
          } else if (service === "/rosapi/services") {
            pushIncoming({
              op: "service_response",
              id,
              service,
              result: true,
              values: {
                services: ["/rosapi/topics", "/navigate_to_pose/_action/send_goal"],
              },
            });
          } else {
            pushIncoming({
              op: "service_response",
              id,
              service,
              result: true,
              values: { ok: true, echo: parsed["args"] ?? {} },
            });
          }
        });
      } else if (parsed["op"] === "send_action_goal") {
        const action = parsed["action"] as string;
        const id = parsed["id"] as string;
        queueMicrotask(() => {
          pushIncoming({
            op: "action_result",
            id,
            action,
            result: true,
            status: 4,
            values: { reached: true },
          });
        });
      } else if (parsed["op"] === "subscribe" && parsed["topic"] === "/joint_states") {
        queueMicrotask(() => {
          pushIncoming({
            op: "publish",
            topic: "/joint_states",
            msg: { name: ["joint_1"], position: [0.42] },
          });
          pushIncoming({
            op: "publish",
            topic: "/joint_states",
            msg: { name: ["joint_1"], position: [0.55] },
          });
        });
      }
    },
    close() {
      readyState = 3;
      closeCb?.(1000, "closed");
    },
    onMessage(cb) {
      msgCb = cb;
    },
    onOpen(cb) {
      openCb = cb;
      queueMicrotask(() => {
        readyState = 1;
        openCb?.();
      });
    },
    onClose(cb) {
      closeCb = cb;
    },
    onError() {},
  };

  return { transport, sent, pushIncoming };
}

describe("ROS 2 rosbridge Client, Command Guard, Co-Sim & Sim-to-Real", () => {
  it("RosbridgeClient connects, introspects, echoes topics, and calls services/actions", async () => {
    const { transport } = createMockRosbridgeTransport();
    const client = new RosbridgeClient({ transportFactory: () => transport });

    await client.connect("ws://localhost:9090");
    assert.strictEqual(client.isConnected(), true);

    const graph = await client.introspect();
    assert.strictEqual(graph.topics.length, 2);
    assert.deepStrictEqual(graph.nodes, ["/robot_state_publisher", "/controller_manager"]);
    assert.deepStrictEqual(graph.actions, ["/navigate_to_pose"]);

    const msgs = await client.echo("/joint_states", { count: 2, timeoutMs: 500 });
    assert.strictEqual(msgs.length, 2);
    assert.deepStrictEqual(msgs[1], { name: ["joint_1"], position: [0.55] });

    const svcRes = await client.callService("/set_mode", { mode: "auto" });
    assert.strictEqual(svcRes.result, true);

    const actRes = await client.sendActionGoal("/navigate_to_pose", "nav2_msgs/action/NavigateToPose", { x: 1 });
    assert.strictEqual(actRes.result, true);

    client.disconnect();
    assert.strictEqual(client.isConnected(), false);
  });

  it("Ros2CommandGuard allows safe commands and rejects limit/NaN/geofence violations", () => {
    const guard = new Ros2CommandGuard({
      maxLinearSpeedMps: 1.0,
      maxAngularSpeedRadps: 1.5,
      geofence: { minX: -2, maxX: 2, minY: -2, maxY: 2, minZ: 0, maxZ: 2.5 },
      blockedTopics: ["/emergency_override"],
      jointLimits: [{ name: "shoulder_pan", lower: -1.57, upper: 1.57, maxVelocity: 2.0, maxEffort: 50 }],
    });

    assert.strictEqual(
      guard.verifyPublish("/cmd_vel", "geometry_msgs/msg/Twist", {
        linear: { x: 0.6, y: 0, z: 0 },
        angular: { x: 0, y: 0, z: 0.5 },
      }).allowed,
      true,
    );

    const overSpeed = guard.verifyPublish("/cmd_vel", "geometry_msgs/msg/Twist", {
      linear: { x: 1.5, y: 0, z: 0 },
      angular: { x: 0, y: 0, z: 0 },
    });
    assert.strictEqual(overSpeed.allowed, false);
    assert.strictEqual(overSpeed.violations[0]!.code, "LINEAR_SPEED_EXCEEDED");

    const nanTwist = guard.verifyPublish("/cmd_vel", "geometry_msgs/msg/Twist", {
      linear: { x: Number.NaN, y: 0, z: 0 },
    });
    assert.strictEqual(nanTwist.allowed, false);
    assert.strictEqual(nanTwist.violations[0]!.code, "NON_FINITE_VALUE");

    const jointViolation = guard.verifyPublish(
      "/arm_controller/joint_trajectory",
      "trajectory_msgs/msg/JointTrajectory",
      {
        joint_names: ["shoulder_pan"],
        points: [{ positions: [2.5], velocities: [3.0], effort: [60] }],
      },
    );
    assert.strictEqual(jointViolation.allowed, false);
    assert.strictEqual(jointViolation.violations.length, 3);

    const fenceViolation = guard.verifyPublish("/goal_pose", "geometry_msgs/msg/PoseStamped", {
      pose: { position: { x: 3.5, y: 0, z: 0.5 } },
    });
    assert.strictEqual(fenceViolation.allowed, false);
    assert.strictEqual(fenceViolation.violations[0]!.code, "GEOFENCE_X");
  });

  it("Ros2CosimParticipant steps safely and blocks unsafe co-sim commands", async () => {
    const { transport, sent, pushIncoming } = createMockRosbridgeTransport();
    const participant = new Ros2CosimParticipant({
      id: "robot_1",
      rosbridgeUrl: "ws://localhost:9090",
      transportFactory: () => transport,
      inputs: [{ variableName: "v_cmd", topic: "/cmd_vel", msgType: "geometry_msgs/msg/Twist", fieldPath: "linear.x" }],
      outputs: [{ variableName: "q_meas", topic: "/odom_q", msgType: "std_msgs/msg/Float64", fieldPath: "data" }],
      safetyPolicy: { maxLinearSpeedMps: 0.8 },
    });

    await participant.initialize(0, 1, 0.01);
    pushIncoming({ op: "publish", topic: "/odom_q", msg: { data: 1.25 } });

    await participant.setInputs(new Map([["v_cmd", 0.5]]));
    await participant.doStep(0, 0.01);
    const outs = await participant.getOutputs();
    assert.strictEqual(outs.get("q_meas"), 1.25);
    assert.ok(sent.some((m) => m["op"] === "publish" && m["topic"] === "/cmd_vel"));

    await participant.setInputs(new Map([["v_cmd", 2.0]]));
    await assert.rejects(() => participant.doStep(0.01, 0.01), /blocked unsafe command/i);

    await participant.terminate();
  });

  it("computeSimToRealDiff aligns timestamps and reports RMSE, bias, and calibration hints", () => {
    const sim = {
      joint_1: [
        { t: 0, value: 0 },
        { t: 0.5, value: 0.5 },
        { t: 1.0, value: 1.0 },
      ],
    };
    const measClose = {
      joint_1: [
        { t: 0.25, value: 0.255 },
        { t: 0.75, value: 0.745 },
      ],
    };
    const passRes = computeSimToRealDiff(sim, measClose, 0.05);
    assert.strictEqual(passRes.passed, true);
    assert.ok(passRes.maxRmse < 0.01);

    const measBiased = {
      joint_1: [
        { t: 0.25, value: 0.55 },
        { t: 0.75, value: 1.05 },
      ],
    };
    const failRes = computeSimToRealDiff(sim, measBiased, 0.05);
    assert.strictEqual(failRes.passed, false);
    assert.ok(failRes.channels[0]!.meanBias > 0.25);
    assert.ok(failRes.channels[0]!.calibrationHints.length > 0);
  });
});

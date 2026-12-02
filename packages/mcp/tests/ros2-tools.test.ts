// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RosbridgeTransport } from "@modelscript/exchange";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import { setRos2TransportFactoryForTests } from "../src/tools/ros2-tools.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

const SAMPLE_URDF = `<?xml version="1.0"?>
<robot name="arm_bot">
  <link name="base_link"/>
  <link name="arm_link"/>
  <joint name="shoulder_pan" type="revolute">
    <parent link="base_link"/>
    <child link="arm_link"/>
    <axis xyz="0 0 1"/>
    <limit lower="-1.57" upper="1.57" effort="25" velocity="2.0"/>
  </joint>
</robot>
`;

function createMockTransportPair() {
  let msgCb: ((data: string) => void) | null = null;
  let readyState = 0;
  const published: Array<{ topic: string; msg: unknown }> = [];

  const pushIncoming = (msg: Record<string, unknown>) => {
    msgCb?.(JSON.stringify(msg));
  };

  const transport: RosbridgeTransport = {
    get readyState() {
      return readyState;
    },
    send(data: string) {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      if (parsed["op"] === "publish") {
        published.push({ topic: parsed["topic"] as string, msg: parsed["msg"] });
      } else if (parsed["op"] === "call_service") {
        const id = parsed["id"] as string;
        const service = parsed["service"] as string;
        queueMicrotask(() => {
          if (service === "/rosapi/topics") {
            pushIncoming({
              op: "service_response",
              id,
              service,
              result: true,
              values: { topics: ["/joint_states"], types: ["sensor_msgs/msg/JointState"] },
            });
          } else if (service === "/rosapi/nodes") {
            pushIncoming({
              op: "service_response",
              id,
              service,
              result: true,
              values: { nodes: ["/arm_controller"] },
            });
          } else if (service === "/rosapi/services") {
            pushIncoming({
              op: "service_response",
              id,
              service,
              result: true,
              values: { services: ["/arm_controller/reset"] },
            });
          } else {
            pushIncoming({
              op: "service_response",
              id,
              service,
              result: true,
              values: { accepted: true },
            });
          }
        });
      } else if (parsed["op"] === "subscribe" && parsed["topic"] === "/joint_states") {
        queueMicrotask(() => {
          pushIncoming({
            op: "publish",
            topic: "/joint_states",
            msg: { name: ["shoulder_pan"], position: [0.35] },
          });
        });
      }
    },
    close() {
      readyState = 3;
    },
    onMessage(cb) {
      msgCb = cb;
    },
    onOpen(cb) {
      queueMicrotask(() => {
        readyState = 1;
        cb();
      });
    },
    onClose() {},
    onError() {},
  };

  return { transport, published };
}

describe("ROS 2 Runtime & Sim-to-Real MCP Tools Suite", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;

  it("full lifecycle: connect with URDF guard, introspect, echo, guard-checked publish, service call, disconnect", async () => {
    const mock = createMockTransportPair();
    setRos2TransportFactoryForTests(() => mock.transport);

    try {
      const connRes = await tools["ros2_connect"]!.handler({
        url: "ws://localhost:9090",
        sessionId: "test_sess",
        urdfSourceOrPath: SAMPLE_URDF,
        maxLinearSpeedMps: 0.8,
      });
      assert.ok(!connRes.isError, connRes.content[0]?.text);
      const connData = JSON.parse(connRes.content[0]!.text);
      assert.strictEqual(connData.connected, true);
      assert.strictEqual(connData.loadedUrdfRobot, "arm_bot");
      assert.strictEqual(connData.guardedJointCount, 1);

      const introRes = await tools["ros2_introspect"]!.handler({ sessionId: "test_sess" });
      assert.ok(!introRes.isError, introRes.content[0]?.text);
      const introData = JSON.parse(introRes.content[0]!.text);
      assert.strictEqual(introData.topics[0].topic, "/joint_states");

      const echoRes = await tools["ros2_topic_echo"]!.handler({
        sessionId: "test_sess",
        topic: "/joint_states",
        count: 1,
        timeoutMs: 500,
      });
      assert.ok(!echoRes.isError, echoRes.content[0]?.text);
      const echoData = JSON.parse(echoRes.content[0]!.text);
      assert.strictEqual(echoData.capturedCount, 1);

      // Unsafe joint angle (3.0 > upper 1.57) must be blocked even in dryRun=false
      const badPub = await tools["ros2_topic_publish"]!.handler({
        sessionId: "test_sess",
        topic: "/arm_controller/joint_trajectory",
        msgType: "trajectory_msgs/msg/JointTrajectory",
        message: { joint_names: ["shoulder_pan"], points: [{ positions: [3.0] }] },
        dryRun: false,
      });
      assert.ok(!badPub.isError);
      const badData = JSON.parse(badPub.content[0]!.text);
      assert.strictEqual(badData.blocked, true);
      assert.strictEqual(badData.published, false);
      assert.strictEqual(badData.verdict.allowed, false);
      assert.strictEqual(mock.published.length, 0);

      // Safe dry-run passes without publishing
      const dryPub = await tools["ros2_topic_publish"]!.handler({
        sessionId: "test_sess",
        topic: "/arm_controller/joint_trajectory",
        msgType: "trajectory_msgs/msg/JointTrajectory",
        message: { joint_names: ["shoulder_pan"], points: [{ positions: [0.5] }] },
      });
      assert.ok(!dryPub.isError);
      assert.strictEqual(JSON.parse(dryPub.content[0]!.text).published, false);
      assert.strictEqual(mock.published.length, 0);

      // Armed safe publish transmits
      const livePub = await tools["ros2_topic_publish"]!.handler({
        sessionId: "test_sess",
        topic: "/arm_controller/joint_trajectory",
        msgType: "trajectory_msgs/msg/JointTrajectory",
        message: { joint_names: ["shoulder_pan"], points: [{ positions: [0.5] }] },
        dryRun: false,
      });
      assert.ok(!livePub.isError);
      assert.strictEqual(JSON.parse(livePub.content[0]!.text).published, true);
      assert.strictEqual(mock.published.length, 1);

      const svcRes = await tools["ros2_service_call"]!.handler({
        sessionId: "test_sess",
        service: "/arm_controller/reset",
        args: {},
      });
      assert.ok(!svcRes.isError);
      assert.strictEqual(JSON.parse(svcRes.content[0]!.text).values.accepted, true);

      const discRes = await tools["ros2_disconnect"]!.handler({ sessionId: "test_sess" });
      assert.ok(!discRes.isError);
      assert.strictEqual(JSON.parse(discRes.content[0]!.text).disconnected, true);
    } finally {
      setRos2TransportFactoryForTests(undefined);
    }
  });

  it("ros2_sim_to_real_diff computes RMSE and calibration hints", async () => {
    const res = await tools["ros2_sim_to_real_diff"]!.handler({
      simulated: {
        shoulder_pan: [
          { t: 0, value: 0 },
          { t: 1, value: 1 },
        ],
      },
      measured: {
        shoulder_pan: [
          { t: 0.2, value: 0.205 },
          { t: 0.8, value: 0.795 },
        ],
      },
      rmseThreshold: 0.05,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text);
    assert.strictEqual(data.passed, true);
    assert.ok(data.maxRmse < 0.01);
  });
});

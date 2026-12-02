// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  computeSimToRealDiff,
  McapReader,
  Ros2CommandGuard,
  RosbridgeClient,
  type Ros2JointLimit,
  type Ros2SafetyPolicy,
  type RosbridgeTransportFactory,
  type TimeSeriesSample,
} from "@modelscript/exchange";
import { parseUrdf } from "@modelscript/urdf";
import fs from "node:fs";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage, resolveSourceOrWorkspaceFile, resolveWorkspacePath } from "./shared.js";

interface Ros2Session {
  readonly sessionId: string;
  readonly url: string;
  readonly client: RosbridgeClient;
  readonly guard: Ros2CommandGuard;
  readonly loadedUrdfRobot?: string | undefined;
}

const ros2Sessions = new Map<string, Ros2Session>();
let testTransportFactory: RosbridgeTransportFactory | undefined;

/**
 * Allows unit tests to inject an in-process mock rosbridge transport factory
 * without opening OS WebSocket ports. Pass `undefined` to restore default WebSocket.
 */
export function setRos2TransportFactoryForTests(factory: RosbridgeTransportFactory | undefined): void {
  testTransportFactory = factory;
}

function extractUrdfJointLimits(urdfSource: string): { robotName: string; limits: Ros2JointLimit[] } {
  const robot = parseUrdf(urdfSource, "ros2-guard.urdf");
  const limits: Ros2JointLimit[] = [];
  for (const joint of robot.joints.values()) {
    if (joint.limits) {
      limits.push({
        name: joint.name,
        lower: joint.limits.lower,
        upper: joint.limits.upper,
        maxVelocity: joint.limits.velocity > 0 ? joint.limits.velocity : undefined,
        maxEffort: joint.limits.effort > 0 ? joint.limits.effort : undefined,
      });
    }
  }
  return { robotName: robot.name, limits };
}

function requireSession(sessionId = "default"): Ros2Session {
  const sess = ros2Sessions.get(sessionId);
  if (!sess || !sess.client.isConnected()) {
    throw new Error(`No active ROS 2 session '${sessionId}'. Call 'ros2_connect' first.`);
  }
  return sess;
}

function parseSeriesInput(
  input: string | Record<string, Array<{ t: number; value: number }>>,
): Record<string, TimeSeriesSample[]> {
  if (typeof input !== "string") {
    return input;
  }
  const trimmed = input.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as Record<string, TimeSeriesSample[]>;
  }
  const resolved = resolveWorkspacePath(trimmed);
  if (resolved.toLowerCase().endsWith(".mcap")) {
    const bytes = fs.readFileSync(resolved);
    const reader = new McapReader(bytes);
    const seriesList = reader.extractAllSeries();
    const out: Record<string, TimeSeriesSample[]> = {};
    for (const s of seriesList) {
      const pts: TimeSeriesSample[] = [];
      for (let i = 0; i < s.timestamps.length; i++) {
        pts.push({ t: s.timestamps[i] ?? 0, value: s.values[i] ?? 0 });
      }
      out[s.topic] = pts;
    }
    return out;
  }
  const rawJson = fs.readFileSync(resolved, "utf-8");
  return JSON.parse(rawJson) as Record<string, TimeSeriesSample[]>;
}

/**
 * Registers live ROS 2 runtime control (via rosbridge v2 WebSocket), URDF-guarded
 * command verification, and sim-to-real trajectory diff MCP tools.
 */
export function registerRos2Tools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "ros2_connect",
    "Connects to a ROS 2 rosbridge v2 WebSocket endpoint and optionally loads a URDF model and speed/geofence safety policy into Ros2CommandGuard.",
    {
      url: z.string().describe("rosbridge WebSocket URL (e.g. ws://localhost:9090)"),
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
      urdfSourceOrPath: z
        .string()
        .optional()
        .describe("Optional URDF XML or workspace-relative .urdf path for joint-limit guarding"),
      maxLinearSpeedMps: z.number().positive().optional().describe("Optional Twist linear speed cap in m/s"),
      maxAngularSpeedRadps: z.number().positive().optional().describe("Optional Twist angular speed cap in rad/s"),
      geofence: z
        .object({
          minX: z.number(),
          maxX: z.number(),
          minY: z.number(),
          maxY: z.number(),
          minZ: z.number().optional(),
          maxZ: z.number().optional(),
        })
        .optional()
        .describe("Optional Cartesian geofence bounds for Pose/Point goals"),
      allowedTopics: z.array(z.string()).optional().describe("Optional topic allowlist"),
      blockedTopics: z.array(z.string()).optional().describe("Optional topic blocklist"),
      timeoutMs: z.number().int().positive().optional().describe("Connection timeout in ms (default: 5000)"),
    },
    withSandbox("ros2_connect", async (args) => {
      try {
        const sessionId = args.sessionId?.trim() || "default";
        const prev = ros2Sessions.get(sessionId);
        if (prev) {
          prev.client.disconnect();
          ros2Sessions.delete(sessionId);
        }

        let jointLimits: Ros2JointLimit[] = [];
        let loadedUrdfRobot: string | undefined;
        if (args.urdfSourceOrPath) {
          const urdfXml = resolveSourceOrWorkspaceFile(args.urdfSourceOrPath);
          const parsed = extractUrdfJointLimits(urdfXml);
          jointLimits = parsed.limits;
          loadedUrdfRobot = parsed.robotName;
        }

        const policy: Ros2SafetyPolicy = {
          jointLimits,
          maxLinearSpeedMps: args.maxLinearSpeedMps,
          maxAngularSpeedRadps: args.maxAngularSpeedRadps,
          geofence: args.geofence,
          allowedTopics: args.allowedTopics,
          blockedTopics: args.blockedTopics,
        };

        const client = new RosbridgeClient({
          transportFactory: testTransportFactory,
          defaultTimeoutMs: args.timeoutMs ?? 5000,
        });
        await client.connect(args.url, args.timeoutMs ?? 5000);

        const guard = new Ros2CommandGuard(policy);
        ros2Sessions.set(sessionId, {
          sessionId,
          url: args.url,
          client,
          guard,
          loadedUrdfRobot,
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  connected: true,
                  sessionId,
                  url: args.url,
                  loadedUrdfRobot,
                  guardedJointCount: jointLimits.length,
                  policy,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ros2_connect error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ros2_disconnect",
    "Disconnects an active ROS 2 rosbridge session.",
    {
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
    },
    withSandbox("ros2_disconnect", async (args) => {
      try {
        const sessionId = args.sessionId?.trim() || "default";
        const sess = ros2Sessions.get(sessionId);
        if (sess) {
          sess.client.disconnect();
          ros2Sessions.delete(sessionId);
        }
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ disconnected: true, sessionId, existed: Boolean(sess) }, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ros2_disconnect error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ros2_introspect",
    "Queries active ROS 2 topics, message types, nodes, services, and action servers via /rosapi.",
    {
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
      timeoutMs: z.number().int().positive().optional().describe("RPC timeout in ms (default: 5000)"),
    },
    withSandbox("ros2_introspect", async (args) => {
      try {
        const sess = requireSession(args.sessionId);
        const snapshot = await sess.client.introspect(args.timeoutMs ?? 5000);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(snapshot, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ros2_introspect error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ros2_topic_echo",
    "Subscribes briefly to a ROS 2 topic and captures up to `count` messages within `timeoutMs`.",
    {
      topic: z.string().describe("ROS 2 topic name (e.g. /joint_states)"),
      type: z.string().optional().describe("Optional ROS 2 message type hint"),
      count: z.number().int().min(1).max(100).optional().describe("Maximum messages to capture (default: 5)"),
      timeoutMs: z.number().int().min(100).max(30000).optional().describe("Capture timeout in ms (default: 3000)"),
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
    },
    withSandbox("ros2_topic_echo", async (args) => {
      try {
        const sess = requireSession(args.sessionId);
        const messages = await sess.client.echo(args.topic, {
          count: args.count ?? 5,
          timeoutMs: args.timeoutMs ?? 3000,
          type: args.type,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  topic: args.topic,
                  capturedCount: messages.length,
                  messages,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ros2_topic_echo error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ros2_topic_publish",
    "Validates an outgoing ROS 2 command against Ros2CommandGuard (URDF joint limits, speed caps, geofence) and publishes it if allowed and `dryRun: false`.",
    {
      topic: z.string().describe("Target ROS 2 topic name"),
      msgType: z.string().describe("ROS 2 message type (e.g. geometry_msgs/msg/Twist)"),
      message: z.record(z.string(), z.unknown()).describe("JSON payload matching the ROS 2 message fields"),
      dryRun: z.boolean().optional().describe("If true (default), only runs safety verification without transmitting"),
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
    },
    withSandbox("ros2_topic_publish", async (args) => {
      try {
        const sess = requireSession(args.sessionId);
        const dryRun = args.dryRun ?? true;
        const verdict = sess.guard.verifyPublish(args.topic, args.msgType, args.message);

        if (!verdict.allowed) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    topic: args.topic,
                    msgType: args.msgType,
                    dryRun,
                    blocked: true,
                    published: false,
                    verdict,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (!dryRun) {
          sess.client.publish(args.topic, args.message, args.msgType);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  topic: args.topic,
                  msgType: args.msgType,
                  dryRun,
                  published: !dryRun,
                  verdict,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ros2_topic_publish error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ros2_service_call",
    "Invokes a ROS 2 service via rosbridge with a bounded timeout.",
    {
      service: z.string().describe("ROS 2 service name (e.g. /controller_manager/list_controllers)"),
      args: z
        .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
        .optional()
        .describe("Service request payload"),
      timeoutMs: z.number().int().positive().optional().describe("Timeout in ms (default: 5000)"),
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
    },
    withSandbox("ros2_service_call", async (args) => {
      try {
        const sess = requireSession(args.sessionId);
        const res = await sess.client.callService(args.service, args.args, args.timeoutMs ?? 5000);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ros2_service_call error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ros2_sim_to_real_diff",
    "Compares simulated ModelScript/URDF time-series against measured ROS 2 telemetry (JSON time-series or workspace .mcap file), reporting per-channel RMSE, bias, correlation, and calibration hints.",
    {
      simulated: z
        .union([z.string(), z.record(z.string(), z.array(z.object({ t: z.number(), value: z.number() })))])
        .describe("Simulated channel map JSON, JSON string, or workspace-relative .json/.mcap path"),
      measured: z
        .union([z.string(), z.record(z.string(), z.array(z.object({ t: z.number(), value: z.number() })))])
        .describe("Measured channel map JSON, JSON string, or workspace-relative .json/.mcap path"),
      rmseThreshold: z.number().positive().optional().describe("Pass/fail RMSE threshold (default: 0.05)"),
    },
    withSandbox("ros2_sim_to_real_diff", async (args) => {
      try {
        const simSeries = parseSeriesInput(args.simulated);
        const measSeries = parseSeriesInput(args.measured);
        const diff = computeSimToRealDiff(simSeries, measSeries, args.rmseThreshold ?? 0.05);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(diff, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ros2_sim_to_real_diff error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );
}

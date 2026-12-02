// SPDX-License-Identifier: AGPL-3.0-or-later

import { computeSimToRealDiff, McapReader, RosbridgeClient, type TimeSeriesSample } from "@modelscript/exchange";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";

const ROS2_ACTIONS = ["inspect", "echo", "sim2real-diff"] as const;

function loadSeriesFile(filePath: string): Record<string, TimeSeriesSample[]> {
  const abs = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Input file not found: ${abs}`);
  }
  if (abs.toLowerCase().endsWith(".mcap")) {
    const reader = new McapReader(fs.readFileSync(abs));
    const series = reader.extractAllSeries();
    const out: Record<string, TimeSeriesSample[]> = {};
    for (const s of series) {
      const pts: TimeSeriesSample[] = [];
      for (let i = 0; i < s.timestamps.length; i++) {
        pts.push({ t: s.timestamps[i]!, value: s.values[i]! });
      }
      out[s.topic] = pts;
    }
    return out;
  }
  return JSON.parse(fs.readFileSync(abs, "utf-8")) as Record<string, TimeSeriesSample[]>;
}

export const Ros2Command: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "ros2 <action> [target]",
  describe: "Inspect live ROS 2 robots via rosbridge, echo topics, and run sim-to-real trajectory diffs",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: inspect | echo | sim2real-diff",
        choices: ROS2_ACTIONS,
        demandOption: true,
      })
      .positional("target", {
        type: "string",
        describe: "Topic name for `echo`",
      })
      .option("url", {
        type: "string",
        default: "ws://localhost:9090",
        describe: "rosbridge v2 WebSocket URL",
      })
      .option("count", {
        type: "number",
        default: 5,
        describe: "Number of messages to capture for `echo`",
      })
      .option("timeout", {
        type: "number",
        default: 3000,
        describe: "Timeout in milliseconds",
      })
      .option("sim", {
        type: "string",
        describe: "Simulated trajectory file (.json or .mcap) for `sim2real-diff`",
      })
      .option("real", {
        type: "string",
        describe: "Measured ROS 2 trajectory file (.json or .mcap) for `sim2real-diff`",
      })
      .option("threshold", {
        type: "number",
        default: 0.05,
        describe: "RMSE pass/fail threshold for `sim2real-diff`",
      })
      .option("json", {
        type: "boolean",
        default: false,
        describe: "Emit machine-readable JSON output",
      });
  },
  handler: async (argv) => {
    const action = String(argv["action"] ?? "");
    const url = String(argv["url"] ?? "ws://localhost:9090");
    const timeoutMs = Number(argv["timeout"] ?? 3000);
    const asJson = Boolean(argv["json"]);

    if (action === "sim2real-diff") {
      const simPath = argv["sim"] ? String(argv["sim"]) : undefined;
      const realPath = argv["real"] ? String(argv["real"]) : undefined;
      if (!simPath || !realPath) {
        console.error("ros2 sim2real-diff requires both --sim <file> and --real <file>.");
        process.exitCode = 1;
        return;
      }
      const threshold = Number(argv["threshold"] ?? 0.05);
      const result = computeSimToRealDiff(loadSeriesFile(simPath), loadSeriesFile(realPath), threshold);
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `Sim-to-Real Diff: ${result.passed ? "PASS" : "FAIL"} (max RMSE: ${result.maxRmse.toFixed(5)}, threshold: ${threshold})`,
        );
        for (const ch of result.channels) {
          console.log(
            `  - ${ch.channel}: rmse=${ch.rmse.toFixed(5)}, maxErr=${ch.maxAbsError.toFixed(5)}, bias=${ch.meanBias.toFixed(5)}, r=${ch.correlation.toFixed(3)} (n=${ch.sampleCount})`,
          );
          for (const hint of ch.calibrationHints) {
            console.log(`      hint: ${hint}`);
          }
        }
      }
      if (!result.passed) process.exitCode = 1;
      return;
    }

    const client = new RosbridgeClient({ defaultTimeoutMs: timeoutMs });
    await client.connect(url, timeoutMs);
    try {
      if (action === "inspect") {
        const snapshot = await client.introspect(timeoutMs);
        if (asJson) {
          console.log(JSON.stringify(snapshot, null, 2));
        } else {
          console.log(`ROS 2 Graph (${url}):`);
          console.log(`  Nodes (${snapshot.nodes.length}): ${snapshot.nodes.join(", ") || "(none)"}`);
          console.log(`  Topics (${snapshot.topics.length}):`);
          for (const t of snapshot.topics) {
            console.log(`    ${t.topic} [${t.type}]`);
          }
          console.log(`  Actions (${snapshot.actions.length}): ${snapshot.actions.join(", ") || "(none)"}`);
        }
      } else if (action === "echo") {
        const topic = argv["target"] ? String(argv["target"]) : undefined;
        if (!topic) {
          console.error("ros2 echo requires a <topic> argument.");
          process.exitCode = 1;
          return;
        }
        const count = Number(argv["count"] ?? 5);
        const messages = await client.echo(topic, { count, timeoutMs });
        console.log(JSON.stringify({ topic, capturedCount: messages.length, messages }, null, 2));
      }
    } finally {
      client.disconnect();
    }
  },
};

// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type CaeAction = "profiles" | "status" | "jobs" | "job" | "sweeps" | "cancel";

interface CaeArgs {
  action?: string | undefined;
  target?: string | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

function handleCommandError(err: unknown): void {
  if (err instanceof ApiError) {
    const codePart = err.code ? ` [${err.code}]` : "";
    console.error(`Error (${err.status}${codePart}): ${err.message}`);
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
}

export const CaeCommand: CommandModule<Record<string, unknown>, CaeArgs> = {
  command: "cae <action> [target]",
  describe: "Inspect CAE compute profiles, cluster status, HPC jobs, and parametric sweeps",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: profiles | status | jobs | job | sweeps | cancel",
        choices: ["profiles", "status", "jobs", "job", "sweeps", "cancel"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "CAE Job ID (for job, cancel)",
      })
      .option("api-url", {
        type: "string",
        describe: "ModelScript API server URL",
      })
      .option("json", {
        type: "boolean",
        describe: "Output result as JSON",
        default: false,
      });
  },
  handler: async (args: ArgumentsCamelCase<CaeArgs>) => {
    const action = (args.action ?? "").toLowerCase() as CaeAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "profiles") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/cae/profiles");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const profiles = data.profiles ?? [];
        if (profiles.length === 0) {
          console.log("No CAE compute profiles found.");
          return;
        }
        console.log(`\nCAE Compute Profiles (${profiles.length}):\n`);
        console.log("ID".padEnd(26) + "CPUS".padEnd(8) + "RAM(GB)".padEnd(10) + "CREDITS/HR".padEnd(12) + "NAME");
        console.log("-".repeat(80));
        for (const p of profiles) {
          const id = p.id.slice(0, 24).padEnd(26);
          const cpus = String(p.cpus).padEnd(8);
          const ramGb = String(Math.round(p.memoryMb / 1024)).padEnd(10);
          const rate = String(p.costCreditsPerHour).padEnd(12);
          console.log(`${id}${cpus}${ramGb}${rate}${p.name}`);
        }
        console.log("");
        return;
      }

      if (action === "status") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/cae/cluster/status");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log("\nCAE Cluster Status:");
        console.log(`  Backend:    ${data.backend} (${data.version ?? "unknown"})`);
        console.log(`  Connected:  ${data.connected ? "yes" : "no"} (${data.latencyMs} ms)`);
        console.log(`  Staging:    ${data.stagingBackend ?? "-"}`);
        console.log(`  Nodes:      ${data.nodesCount}`);
        if (data.partitions && data.partitions.length > 0) {
          console.log(
            `  Partitions: ${data.partitions.map((p) => `${String(p["name"])} [${String(p["state"])}]`).join(", ")}`,
          );
        }
        console.log("");
        return;
      }

      if (action === "jobs") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/cae/user-jobs");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const jobs = data.jobs ?? [];
        if (jobs.length === 0) {
          console.log("No CAE jobs found.");
          return;
        }
        console.log(`\nCAE User Jobs (${jobs.length}):\n`);
        console.log("ID".padEnd(8) + "SOLVER".padEnd(12) + "STATUS".padEnd(12) + "CREDITS".padEnd(10) + "NAME");
        console.log("-".repeat(80));
        for (const j of jobs) {
          const id = String(j.id).padEnd(8);
          const solver = j.solver.slice(0, 10).padEnd(12);
          const status = j.status.slice(0, 10).padEnd(12);
          const credits = j.costCredits.toFixed(2).padEnd(10);
          console.log(`${id}${solver}${status}${credits}${j.name}`);
        }
        console.log("");
        return;
      }

      if (action === "sweeps") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/cae/sweeps");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const sweeps = Array.isArray(data) ? data : [];
        if (sweeps.length === 0) {
          console.log("No CAE parametric sweeps found.");
          return;
        }
        console.log(`\nCAE Parametric Sweeps (${sweeps.length}):\n`);
        console.log(
          "SWEEP ID".padEnd(18) + "SOLVER".padEnd(12) + "STATUS".padEnd(12) + "PROGRESS".padEnd(16) + "TITLE",
        );
        console.log("-".repeat(80));
        for (const s of sweeps) {
          const id = s.sweepId.slice(0, 16).padEnd(18);
          const solver = s.solver.slice(0, 10).padEnd(12);
          const status = s.status.slice(0, 10).padEnd(12);
          const prog = `${s.completedRuns}/${s.totalRuns} (${s.progressPercent}%)`.padEnd(16);
          console.log(`${id}${solver}${status}${prog}${s.title}`);
        }
        console.log("");
        return;
      }

      const jobId = (args.target ?? "").trim();
      if (!jobId) {
        console.error(`Error: Job <id> is required for 'msx cae ${action} <id>'.`);
        process.exitCode = 1;
        return;
      }

      if (action === "job") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/cae/jobs/{id}", {
          params: { id: jobId },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`\nCAE Job #${data.jobId}: ${data.name}`);
        console.log(`  Status:    ${data.status}`);
        console.log(`  Profile:   ${data.profile ?? "-"}`);
        console.log(`  Created:   ${data.createdAt ?? "-"}`);
        console.log(`  Completed: ${data.completedAt ?? "-"}`);
        if (data.usage) {
          console.log(`  CPU Secs:  ${data.usage.cpuSeconds ?? 0}`);
          console.log(`  Peak RAM:  ${data.usage.peakMemoryMb ?? 0} MB`);
          console.log(`  Credits:   ${data.usage.costCredits ?? 0}`);
        }
        console.log("");
        return;
      }

      if (action === "cancel") {
        const data = await apiRequest(apiUrl, "post", "/api/v1/cae/jobs/{id}/cancel", {
          params: { id: jobId },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(
          data.cancelled
            ? `Cancelled CAE job #${jobId}.`
            : `Cancel request acknowledged for CAE job #${jobId} (active runner was not running).`,
        );
        return;
      }

      console.error(`Error: Unknown cae action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err) {
      handleCommandError(err);
    }
  },
};

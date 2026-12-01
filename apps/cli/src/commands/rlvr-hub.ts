// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type RlvrHubAction = "envs" | "info" | "leaderboard";

interface RlvrHubArgs {
  action?: string | undefined;
  env?: string | undefined;
  modality?: string | undefined;
  q?: string | undefined;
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

function parseEnvRef(raw: string | undefined): { org: string; name: string } | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@/, "");
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= cleaned.length - 1) {
    return null;
  }
  const org = cleaned.slice(0, slashIdx).trim();
  const name = cleaned.slice(slashIdx + 1).trim();
  if (!org || !name) return null;
  return { org, name };
}

export const RlvrHubCommand: CommandModule<Record<string, unknown>, RlvrHubArgs> = {
  command: "rlvr-hub <action> [env]",
  describe: "Browse RLVR Hub environments and certified leaderboards",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: envs | info | leaderboard",
        choices: ["envs", "info", "leaderboard"] as const,
      })
      .positional("env", {
        type: "string",
        describe: "Environment identifier (<org/name>) for info and leaderboard",
      })
      .option("modality", {
        type: "string",
        describe: "Filter environments by modality (for envs)",
      })
      .option("q", {
        type: "string",
        describe: "Search query filter (for envs)",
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
  handler: async (args: ArgumentsCamelCase<RlvrHubArgs>) => {
    const action = (args.action ?? "").toLowerCase() as RlvrHubAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "envs") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/rlvr/envs", {
          query: {
            ...(args.modality ? { modality: args.modality.trim() } : {}),
            ...(args.q ? { q: args.q.trim() } : {}),
          },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const envs = data.environments ?? [];
        if (envs.length === 0) {
          console.log("No RLVR environments found.");
          return;
        }
        console.log(`\nRLVR Environments (${data.total}):\n`);
        console.log("ENV ID".padEnd(32) + "MODALITY".padEnd(16) + "BADGE".padEnd(12) + "ENTRIES");
        console.log("-".repeat(72));
        for (const env of envs) {
          const id = env.envId.slice(0, 30).padEnd(32);
          const modality = env.modality.slice(0, 14).padEnd(16);
          const badge = env.ciBadge.padEnd(12);
          console.log(`${id}${modality}${badge}${env.leaderboardCount}`);
        }
        console.log("");
        return;
      }

      const ref = parseEnvRef(args.env);
      if (!ref) {
        console.error(`Error: Environment '<org/name>' is required for 'msx rlvr-hub ${action}'.`);
        process.exitCode = 1;
        return;
      }

      const data = await apiRequest(apiUrl, "get", "/api/v1/rlvr/envs/{org}/{name}", {
        params: { org: ref.org, name: ref.name },
      });

      if (action === "info") {
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const env = data.environment;
        console.log(`\nRLVR Environment: ${env.envId}`);
        console.log(`  Name:          ${env.name} (v${env.version})`);
        if (env.description) {
          console.log(`  Description:   ${env.description}`);
        }
        console.log(`  Modality:      ${env.modality}`);
        console.log(`  Episode Mode:  ${env.episodeMode}`);
        console.log(`  Languages:     ${env.languages.join(", ") || "-"}`);
        console.log(`  CI Badge:      ${env.ciBadge} (${env.passed ? "passed" : "failed"})`);
        console.log(`  Latency:       p50=${env.p50Ms}ms, p95=${env.p95Ms}ms`);
        console.log(`  Procedural:    ${env.procedural}`);
        console.log(`  Sealed Eval:   ${env.sealedEval}`);
        console.log(`  Leaderboard:   ${data.leaderboard.length} entries`);
        console.log("");
        return;
      }

      if (action === "leaderboard") {
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const entries = data.leaderboard ?? [];
        if (entries.length === 0) {
          console.log(`No leaderboard entries for ${data.environment.envId}.`);
          return;
        }
        console.log(`\nLeaderboard for ${data.environment.envId} (${entries.length}):\n`);
        console.log("RANK".padEnd(6) + "MODEL".padEnd(28) + "REWARD".padEnd(10) + "PASS".padEnd(8) + "CERTIFIED");
        console.log("-".repeat(64));
        entries.forEach((entry, idx) => {
          const rank = String(idx + 1).padEnd(6);
          const model = entry.modelId.slice(0, 26).padEnd(28);
          const reward = entry.reward.toFixed(4).padEnd(10);
          const pass = String(entry.hardPass).padEnd(8);
          console.log(`${rank}${model}${reward}${pass}${entry.certified}`);
        });
        console.log("");
        return;
      }

      console.error(`Error: Unknown rlvr-hub action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err: unknown) {
      handleCommandError(err);
    }
  },
};

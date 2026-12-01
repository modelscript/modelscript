// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type RlhfAction = "challenges" | "queue" | "campaigns" | "leaderboard" | "reputation";

interface RlhfArgs {
  action?: string | undefined;
  target?: string | undefined;
  dialect?: string | undefined;
  status?: string | undefined;
  limit?: number | undefined;
  domain?: string | undefined;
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

export const RlhfCommand: CommandModule<Record<string, unknown>, RlhfArgs> = {
  command: "rlhf <action> [target]",
  describe: "Inspect RLHF arena challenges, annotation queue, campaigns, leaderboard, and reputation",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: challenges | queue | campaigns | leaderboard | reputation",
        choices: ["challenges", "queue", "campaigns", "leaderboard", "reputation"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Optional target argument",
      })
      .option("dialect", {
        type: "string",
        describe: "Filter by engineering dialect (for challenges, queue)",
      })
      .option("status", {
        type: "string",
        describe: "Filter challenges by status, e.g. open | resolved (for challenges)",
      })
      .option("limit", {
        type: "number",
        describe: "Maximum number of challenges to return (for challenges)",
      })
      .option("domain", {
        type: "string",
        describe: "Filter leaderboard by domain/dialect (for leaderboard)",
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
  handler: async (args: ArgumentsCamelCase<RlhfArgs>) => {
    const action = (args.action ?? "").toLowerCase() as RlhfAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "challenges") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/rlhf/challenges", {
          query: {
            ...(args.dialect ? { dialect: args.dialect.trim() } : {}),
            ...(args.status ? { status: args.status.trim() } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const challenges = data.challenges ?? [];
        if (challenges.length === 0) {
          console.log("No RLHF challenges found.");
          return;
        }
        console.log(`\nRLHF Challenges (${challenges.length}):\n`);
        console.log("ID".padEnd(8) + "DIALECT".padEnd(14) + "STATUS".padEnd(12) + "VOTES".padEnd(8) + "TITLE");
        console.log("-".repeat(80));
        for (const ch of challenges) {
          const id = String(ch.id).padEnd(8);
          const dialect = ch.dialect.slice(0, 12).padEnd(14);
          const status = ch.status.slice(0, 10).padEnd(12);
          const votes = String(ch.annotationCount ?? 0).padEnd(8);
          console.log(`${id}${dialect}${status}${votes}${ch.title}`);
        }
        console.log("");
        return;
      }

      if (action === "queue") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/rlhf/queue/next", {
          query: args.dialect ? { dialect: args.dialect.trim() } : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        if (!data.challenge) {
          console.log("RLHF annotation queue is empty (0 remaining).");
          return;
        }
        const ch = data.challenge;
        console.log(`\nNext RLHF Queue Challenge #${ch.id} (${data.remainingCount} remaining):`);
        console.log(`  Title:     ${ch.title}`);
        console.log(`  Dialect:   ${ch.dialect}`);
        console.log(`  Type:      ${ch.challengeType}`);
        console.log(`  Status:    ${ch.status} (${ch.consensusStatus})`);
        console.log(`  Options:   ${ch.candidates?.length ?? 0}`);
        if (ch.prompt) {
          console.log(`  Prompt:    ${ch.prompt.slice(0, 120)}`);
        }
        console.log("");
        return;
      }

      if (action === "campaigns") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/rlhf/campaigns");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const campaigns = data.campaigns ?? [];
        if (campaigns.length === 0) {
          console.log("No RLHF campaigns found.");
          return;
        }
        console.log(`\nRLHF Campaigns (${campaigns.length}):\n`);
        console.log("ID".padEnd(6) + "DIALECT".padEnd(14) + "STATUS".padEnd(12) + "PROGRESS".padEnd(18) + "TITLE");
        console.log("-".repeat(80));
        for (const camp of campaigns) {
          const id = String(camp.id).padEnd(6);
          const dialect = camp.dialect.slice(0, 12).padEnd(14);
          const status = camp.status.slice(0, 10).padEnd(12);
          const prog = `${camp.completedAnnotations}/${camp.targetAnnotations} (${camp.progressPct}%)`.padEnd(18);
          console.log(`${id}${dialect}${status}${prog}${camp.title}`);
        }
        console.log("");
        return;
      }

      if (action === "leaderboard") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/rlhf/leaderboard", {
          query: args.domain ? { domain: args.domain.trim() } : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const entries = data.leaderboard ?? [];
        if (entries.length === 0) {
          console.log("No RLHF leaderboard entries found.");
          return;
        }
        console.log(`\nRLHF Leaderboard (${data.domain}, ${entries.length}):\n`);
        console.log(
          "RANK".padEnd(6) +
            "USERNAME".padEnd(20) +
            "DOMAIN".padEnd(14) +
            "TRUST".padEnd(10) +
            "FIXES".padEnd(8) +
            "SCORE",
        );
        console.log("-".repeat(72));
        for (const e of entries) {
          const rank = String(e.rank).padEnd(6);
          const username = `@${e.username}`.slice(0, 18).padEnd(20);
          const domain = e.domain.slice(0, 12).padEnd(14);
          const trust = e.trustScore.toFixed(2).padEnd(10);
          const fixes = String(e.verifiedFixes).padEnd(8);
          console.log(`${rank}${username}${domain}${trust}${fixes}${e.score.toFixed(1)}`);
        }
        console.log("");
        return;
      }

      if (action === "reputation") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/rlhf/reputation/me");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const rep = data.reputation ?? [];
        if (rep.length === 0) {
          console.log("No RLHF annotator reputation records found for your account.");
          return;
        }
        console.log(`\nMy RLHF Reputation (${rep.length}):\n`);
        console.log(
          "DOMAIN".padEnd(16) + "TRUST".padEnd(10) + "ANNOTATIONS".padEnd(14) + "FIXES".padEnd(8) + "HONEYPOT",
        );
        console.log("-".repeat(64));
        for (const r of rep) {
          const domain = r.domain.slice(0, 14).padEnd(16);
          const trust = r.trust_score.toFixed(3).padEnd(10);
          const total = String(r.total_annotations).padEnd(14);
          const fixes = String(r.verified_fixes).padEnd(8);
          const hp = `${r.honeypot_hits}/${r.honeypot_hits + r.honeypot_misses}`;
          console.log(`${domain}${trust}${total}${fixes}${hp}`);
        }
        console.log("");
        return;
      }

      console.error(`Error: Unknown rlhf action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err) {
      handleCommandError(err);
    }
  },
};

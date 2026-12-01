// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type TwinAction = "list" | "create" | "show" | "proposals" | "approve" | "reject";

interface TwinArgs {
  action?: string | undefined;
  target?: string | undefined;
  subtarget?: string | undefined;
  id?: string | undefined;
  twinId?: string | undefined;
  proposalId?: string | undefined;
  limit?: number | undefined;
  serial?: string | undefined;
  name?: string | undefined;
  model?: string | undefined;
  status?: string | undefined;
  notes?: string | undefined;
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

export const TwinCommand: CommandModule<Record<string, unknown>, TwinArgs> = {
  command: "twin <action> [target] [subtarget]",
  describe: "Manage operational digital twins and Physics PR proposals",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: list | create | show | proposals | approve | reject",
        choices: ["list", "create", "show", "proposals", "approve", "reject"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Digital twin ID (for show, proposals, approve, reject)",
      })
      .positional("subtarget", {
        type: "string",
        describe: "Proposal ID (for approve, reject)",
      })
      .option("limit", {
        type: "number",
        describe: "Maximum number of twins to return (for list)",
      })
      .option("serial", {
        type: "string",
        describe: "Hardware instance serial number (for create)",
      })
      .option("name", {
        type: "string",
        describe: "Digital twin display name (for create)",
      })
      .option("model", {
        type: "string",
        describe: "Modelica class path (for create)",
      })
      .option("status", {
        type: "string",
        describe: "Filter proposals by status: open | approved | rejected (for proposals)",
      })
      .option("notes", {
        type: "string",
        describe: "Review notes (for approve, reject)",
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
  handler: async (args: ArgumentsCamelCase<TwinArgs>) => {
    const action = (args.action ?? "").toLowerCase() as TwinAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "list") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/twins", {
          query: args.limit !== undefined ? { limit: String(args.limit) } : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const twins = data.twins ?? [];
        if (twins.length === 0) {
          console.log("No digital twins found.");
          return;
        }
        console.log(`\nDigital Twins (${twins.length}):\n`);
        console.log("ID".padEnd(6) + "NAME".padEnd(24) + "STATUS".padEnd(14) + "HEALTH".padEnd(10) + "MODEL");
        console.log("-".repeat(80));
        for (const t of twins) {
          const id = String(t.id).padEnd(6);
          const name = t.name.slice(0, 22).padEnd(24);
          const status = t.status.padEnd(14);
          const health = String(t.health_score).padEnd(10);
          console.log(`${id}${name}${status}${health}${t.modelica_class}`);
        }
        console.log("");
        return;
      }

      if (action === "create") {
        const serialNumber = args.serial?.trim();
        const name = (args.name ?? args.target)?.trim();
        if (!serialNumber || !name) {
          console.error("Error: --serial and --name are required for 'msx twin create'.");
          process.exitCode = 1;
          return;
        }
        const data = await apiRequest(apiUrl, "post", "/api/v1/twins", {
          body: {
            serialNumber,
            name,
            ...(args.model !== undefined ? { modelicaClass: args.model.trim() } : {}),
          },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`Created digital twin #${data.twin.id} '${data.twin.name}' (${data.twin.modelica_class}).`);
        return;
      }

      const twinId = (args.target ?? args.twinId ?? args.id ?? "").trim();
      if (!twinId) {
        console.error(`Error: Twin <id> is required for 'msx twin ${action}'.`);
        process.exitCode = 1;
        return;
      }

      if (action === "show") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/twins/{id}", {
          params: { id: twinId },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const t = data.twin;
        console.log(`\nDigital Twin #${t.id}: ${t.name}`);
        console.log(`  Modelica Class: ${t.modelica_class}`);
        console.log(`  Status:         ${data.activeSession.status ?? t.status}`);
        console.log(`  Health Score:   ${data.activeSession.healthScore ?? t.health_score}`);
        console.log(`  Samples:        ${data.activeSession.sampleCount}`);
        console.log(`  Proposals:      ${data.proposals.length}`);
        console.log(`  Adaptations:    ${data.recentAdaptations.length}`);
        console.log("");
        return;
      }

      if (action === "proposals") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/twins/{id}/proposals", {
          params: { id: twinId },
          query: args.status !== undefined ? { status: args.status.trim() } : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const proposals = data.proposals ?? [];
        if (proposals.length === 0) {
          console.log(`No proposals found for twin #${twinId}.`);
          return;
        }
        console.log(`\nProposals for Twin #${twinId} (${proposals.length}):\n`);
        console.log("ID".padEnd(8) + "STATUS".padEnd(12) + "ADAPTATION".padEnd(14) + "CREATED");
        console.log("-".repeat(56));
        for (const p of proposals) {
          const id = String(p.id).padEnd(8);
          const status = p.status.padEnd(12);
          const adaptation = String(p.adaptation_id).padEnd(14);
          const created = (p.created_at ?? "").slice(0, 19);
          console.log(`${id}${status}${adaptation}${created}`);
        }
        console.log("");
        return;
      }

      if (action === "approve" || action === "reject") {
        const proposalId = (args.subtarget ?? args.proposalId ?? "").trim();
        if (!proposalId) {
          console.error(`Error: <proposalId> is required for 'msx twin ${action} <twinId> <proposalId>'.`);
          process.exitCode = 1;
          return;
        }
        const reviewBody = args.notes !== undefined ? { notes: args.notes } : undefined;
        const data =
          action === "approve"
            ? await apiRequest(apiUrl, "post", "/api/v1/twins/{id}/proposals/{proposalId}/approve", {
                params: { id: twinId, proposalId },
                body: reviewBody,
              })
            : await apiRequest(apiUrl, "post", "/api/v1/twins/{id}/proposals/{proposalId}/reject", {
                params: { id: twinId, proposalId },
                body: reviewBody,
              });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`Proposal #${proposalId} for twin #${twinId} ${data.status}.`);
        return;
      }

      console.error(`Error: Unknown twin action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err: unknown) {
      handleCommandError(err);
    }
  },
};

// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type OrgAction = "list" | "create" | "show" | "members" | "add-member";

interface OrgArgs {
  action?: string | undefined;
  target?: string | undefined;
  name?: string | undefined;
  description?: string | undefined;
  username?: string | undefined;
  role?: string | undefined;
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

function normalizeSlug(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^@/, "").toLowerCase();
}

export const OrgCommand: CommandModule<Record<string, unknown>, OrgArgs> = {
  command: "org <action> [target]",
  describe: "Manage organizations and organization memberships",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: list | create | show | members | add-member",
        choices: ["list", "create", "show", "members", "add-member"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Organization slug (required for create, show, members, add-member)",
      })
      .option("name", {
        type: "string",
        describe: "Organization display name (for create)",
      })
      .option("description", {
        type: "string",
        describe: "Organization description (for create)",
      })
      .option("username", {
        type: "string",
        describe: "Username of member to add or update (for add-member)",
      })
      .option("role", {
        type: "string",
        describe: "Member role: owner | maintainer | contributor (for add-member)",
        default: "contributor",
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
  handler: async (args: ArgumentsCamelCase<OrgArgs>) => {
    const action = (args.action ?? "").toLowerCase() as OrgAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "list") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/organizations/my");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const orgs = data.organizations ?? [];
        if (orgs.length === 0) {
          console.log("You do not belong to any organizations.");
          return;
        }
        console.log(`\nOrganizations (${orgs.length}):\n`);
        console.log("SLUG".padEnd(24) + "NAME".padEnd(28) + "ROLE".padEnd(16) + "CREATED");
        console.log("-".repeat(80));
        for (const org of orgs) {
          const slug = org.slug.slice(0, 22).padEnd(24);
          const name = org.name.slice(0, 26).padEnd(28);
          const role = (org.role ?? "-").padEnd(16);
          const created = (org.created_at ?? "").slice(0, 10);
          console.log(`${slug}${name}${role}${created}`);
        }
        console.log("");
        return;
      }

      const slug = normalizeSlug(args.target);
      if (!slug) {
        console.error(`Error: Organization <slug> is required for 'msx org ${action}'.`);
        process.exitCode = 1;
        return;
      }

      if (action === "create") {
        const name = args.name?.trim() || slug;
        const data = await apiRequest(apiUrl, "post", "/api/v1/organizations", {
          body: {
            slug,
            name,
            ...(args.description !== undefined ? { description: args.description.trim() } : {}),
          },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const org = data.organization;
        console.log(`Created organization '${org.slug}' (${org.name}).`);
        return;
      }

      if (action === "show") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/organizations/{slug}", {
          params: { slug },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const org = data.organization;
        console.log(`\nOrganization: @${org.slug}`);
        console.log(`  Name:        ${org.name}`);
        if (org.description) {
          console.log(`  Description: ${org.description}`);
        }
        if (org.website) {
          console.log(`  Website:     ${org.website}`);
        }
        if (data.viewerRole) {
          console.log(`  Your Role:   ${data.viewerRole}`);
        }
        console.log(`  Members:     ${data.members.length}`);
        console.log(`  Spaces:      ${data.spaces.length}`);
        console.log(`  Created:     ${org.created_at}\n`);
        return;
      }

      if (action === "members") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/organizations/{slug}/members", {
          params: { slug },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const members = data.members ?? [];
        if (members.length === 0) {
          console.log(`No members found in organization '${slug}'.`);
          return;
        }
        console.log(`\nMembers of @${slug} (${members.length}):\n`);
        console.log("USER ID".padEnd(10) + "USERNAME".padEnd(24) + "ROLE".padEnd(16) + "JOINED");
        console.log("-".repeat(64));
        for (const m of members) {
          const userId = String(m.user_id).padEnd(10);
          const username = (m.username ?? "-").slice(0, 22).padEnd(24);
          const role = m.role.padEnd(16);
          const joined = (m.created_at ?? "").slice(0, 10);
          console.log(`${userId}${username}${role}${joined}`);
        }
        console.log("");
        return;
      }

      if (action === "add-member") {
        const username = args.username?.trim();
        if (!username) {
          console.error("Error: --username is required for 'msx org add-member <slug>'.");
          process.exitCode = 1;
          return;
        }
        const role = (args.role ?? "contributor").trim();
        const data = await apiRequest(apiUrl, "post", "/api/v1/organizations/{slug}/members", {
          params: { slug },
          body: { username, role },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`${data.message} (${username} -> @${slug})`);
        return;
      }

      console.error(`Error: Unknown org action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err: unknown) {
      handleCommandError(err);
    }
  },
};

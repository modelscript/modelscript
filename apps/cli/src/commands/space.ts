// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type SpaceAction = "list" | "my" | "create" | "show" | "issues" | "ecos";

interface SpaceArgs {
  action?: string | undefined;
  target?: string | undefined;
  slug?: string | undefined;
  name?: string | undefined;
  tagline?: string | undefined;
  description?: string | undefined;
  visibility?: string | undefined;
  namespace?: string | undefined;
  domainPreset?: string | undefined;
  defaultBranch?: string | undefined;
  search?: string | undefined;
  limit?: number | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

type SpaceSummary = ApiPaths["/api/v1/spaces"]["get"]["responses"][200]["spaces"][number];
type CreateSpacePayload = ApiPaths["/api/v1/spaces"]["post"]["body"];
type SpaceVisibility = NonNullable<CreateSpacePayload["visibility"]>;

function handleCommandError(err: unknown): void {
  if (err instanceof ApiError) {
    const codePart = err.code ? ` [${err.code}]` : "";
    console.error(`Error (${err.status}${codePart}): ${err.message}`);
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
}

function parseNamespaceSlug(raw: string | undefined): { namespace: string; slug: string } | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@/, "");
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= cleaned.length - 1) {
    return null;
  }
  const namespace = cleaned.slice(0, slashIdx).trim();
  const slug = cleaned.slice(slashIdx + 1).trim();
  if (!namespace || !slug) return null;
  return { namespace, slug };
}

function printSpacesTable(spaces: SpaceSummary[], heading: string): void {
  if (spaces.length === 0) {
    console.log("No spaces found.");
    return;
  }
  console.log(`\n${heading} (${spaces.length}):\n`);
  console.log("SPACE".padEnd(32) + "NAME".padEnd(26) + "VISIBILITY".padEnd(12) + "MEMBERS");
  console.log("-".repeat(78));
  for (const s of spaces) {
    const fqn = `@${s.owner_namespace}/${s.slug}`.slice(0, 30).padEnd(32);
    const name = s.name.slice(0, 24).padEnd(26);
    const vis = s.visibility.padEnd(12);
    console.log(`${fqn}${name}${vis}${s.member_count}`);
  }
  console.log("");
}

export const SpaceCommand: CommandModule<Record<string, unknown>, SpaceArgs> = {
  command: "space <action> [target]",
  describe: "Manage engineering Spaces, issues, and ECO proposals",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: list | my | create | show | issues | ecos",
        choices: ["list", "my", "create", "show", "issues", "ecos"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Space identifier (<namespace/slug>) or slug (for create)",
      })
      .option("slug", {
        type: "string",
        describe: "Space URL slug (for create)",
      })
      .option("name", {
        type: "string",
        describe: "Space display name (for create)",
      })
      .option("tagline", {
        type: "string",
        describe: "Short one-line summary (for create)",
      })
      .option("description", {
        type: "string",
        describe: "Detailed markdown description (for create)",
      })
      .option("visibility", {
        type: "string",
        describe: "Space visibility: public | unlisted (for create)",
      })
      .option("namespace", {
        type: "string",
        describe: "Organization namespace/slug (for create under an org, or filter in list)",
      })
      .option("domain-preset", {
        type: "string",
        describe: "Domain preset identifier (for create or list)",
      })
      .option("default-branch", {
        type: "string",
        describe: "Default Git branch name (for create)",
      })
      .option("search", {
        type: "string",
        describe: "Search filter query (for list)",
      })
      .option("limit", {
        type: "number",
        describe: "Maximum number of spaces to return (for list)",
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
  handler: async (args: ArgumentsCamelCase<SpaceArgs>) => {
    const action = (args.action ?? "").toLowerCase() as SpaceAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "list") {
        const query: NonNullable<ApiPaths["/api/v1/spaces"]["get"]["query"]> = {};
        if (args.namespace) query.namespace = args.namespace.trim().replace(/^@/, "");
        if (args.domainPreset) query.domainPreset = args.domainPreset.trim();
        if (args.search) query.search = args.search.trim();
        if (args.limit !== undefined) query.limit = String(args.limit);
        const data = await apiRequest(apiUrl, "get", "/api/v1/spaces", {
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printSpacesTable(data.spaces ?? [], "Spaces");
        return;
      }

      if (action === "my") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/spaces/my");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printSpacesTable(data.spaces ?? [], "My Spaces");
        return;
      }

      if (action === "create") {
        const parsedTarget = parseNamespaceSlug(args.target);
        const slug = (args.slug ?? parsedTarget?.slug ?? args.target ?? "").trim().toLowerCase();
        if (!slug) {
          console.error("Error: Space slug is required (pass <slug> or --slug).");
          process.exitCode = 1;
          return;
        }

        const name = args.name?.trim() || slug;
        const orgNamespace = (args.namespace ?? parsedTarget?.namespace)?.trim().replace(/^@/, "");
        const payload: CreateSpacePayload = {
          slug,
          name,
          ...(args.tagline !== undefined ? { tagline: args.tagline.trim() } : {}),
          ...(args.description !== undefined ? { description: args.description.trim() } : {}),
          ...(args.visibility !== undefined
            ? { visibility: args.visibility.trim().toLowerCase() as SpaceVisibility }
            : {}),
          ...(args.domainPreset !== undefined ? { domainPreset: args.domainPreset.trim() } : {}),
          ...(args.defaultBranch !== undefined ? { defaultBranch: args.defaultBranch.trim() } : {}),
          ...(orgNamespace
            ? { ownerType: "organization" as const, organizationSlug: orgNamespace }
            : { ownerType: "user" as const }),
        };

        const data = await apiRequest(apiUrl, "post", "/api/v1/spaces", {
          body: payload,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const s = data.space;
        console.log(`Created space '@${s.owner_namespace}/${s.slug}' (${s.name}).`);
        return;
      }

      const ref = parseNamespaceSlug(args.target);
      if (!ref) {
        console.error(`Error: Target '<namespace/slug>' is required for 'msx space ${action}'.`);
        process.exitCode = 1;
        return;
      }
      const spaceParams = { namespace: ref.namespace, slug: ref.slug };

      if (action === "show") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/spaces/{namespace}/{slug}", {
          params: spaceParams,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const s = data.space;
        console.log(`\nSpace: @${s.owner_namespace}/${s.slug}`);
        console.log(`  Name:           ${s.name}`);
        if (s.tagline) console.log(`  Tagline:        ${s.tagline}`);
        if (s.description) console.log(`  Description:    ${s.description}`);
        console.log(`  Visibility:     ${s.visibility}`);
        console.log(`  Preset:         ${s.domain_preset}`);
        console.log(`  Default Branch: ${s.default_branch}`);
        console.log(`  Members:        ${data.members.length}`);
        console.log(`  Open/All Issues:${data.issues.length}`);
        console.log(`  ECOs:           ${data.ecos.length}`);
        console.log("");
        return;
      }

      if (action === "issues") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/spaces/{namespace}/{slug}/issues", {
          params: spaceParams,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const issues = data.issues ?? [];
        if (issues.length === 0) {
          console.log(`No issues found in @${ref.namespace}/${ref.slug}.`);
          return;
        }
        console.log(`\nIssues in @${ref.namespace}/${ref.slug} (${issues.length}):\n`);
        console.log("#".padEnd(6) + "STATUS".padEnd(10) + "SEVERITY".padEnd(18) + "TITLE");
        console.log("-".repeat(78));
        for (const issue of issues) {
          const num = String(issue.issue_number).padEnd(6);
          const status = issue.status.padEnd(10);
          const sev = issue.severity.padEnd(18);
          console.log(`${num}${status}${sev}${issue.title}`);
        }
        console.log("");
        return;
      }

      if (action === "ecos") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/spaces/{namespace}/{slug}/ecos", {
          params: spaceParams,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const ecos = data.ecos ?? [];
        if (ecos.length === 0) {
          console.log(`No ECOs found in @${ref.namespace}/${ref.slug}.`);
          return;
        }
        console.log(`\nECOs in @${ref.namespace}/${ref.slug} (${ecos.length}):\n`);
        console.log("ECO".padEnd(6) + "STATUS".padEnd(12) + "GATE".padEnd(12) + "TITLE");
        console.log("-".repeat(78));
        for (const eco of ecos) {
          const num = String(eco.eco_number).padEnd(6);
          const status = eco.status.padEnd(12);
          const gate = eco.simulation_gate_status.padEnd(12);
          console.log(`${num}${status}${gate}${eco.title}`);
        }
        console.log("");
        return;
      }

      console.error(`Error: Unknown space action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err: unknown) {
      handleCommandError(err);
    }
  },
};

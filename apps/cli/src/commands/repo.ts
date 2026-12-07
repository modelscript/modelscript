// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiFetchJson, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type RepoAction = "popular" | "list" | "link" | "unlink" | "webhooks" | "add-webhook" | "rm-webhook";

interface RepoWebhookRecord {
  id: number | string;
  provider: string;
  events?: string[] | string | undefined;
  tag_pattern?: string | null | undefined;
}

const VALID_WEBHOOK_PROVIDERS = ["github", "gitlab", "local", "custom"] as const;
type WebhookProvider = (typeof VALID_WEBHOOK_PROVIDERS)[number];

interface RepoArgs {
  action?: string | undefined;
  target?: string | undefined;
  subtarget?: string | undefined;
  id?: string | undefined;
  repoId?: string | undefined;
  webhookId?: string | undefined;
  limit?: number | undefined;
  username?: string | undefined;
  provider?: string | undefined;
  externalId?: string | undefined;
  name?: string | undefined;
  branch?: string | undefined;
  description?: string | undefined;
  events?: string | string[] | undefined;
  tagPattern?: string | undefined;
  secret?: string | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

type RepoSummary = ApiPaths["/api/v1/repos"]["get"]["responses"][200]["repos"][number];

function parseWebhookProvider(raw: string | undefined): WebhookProvider | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if ((VALID_WEBHOOK_PROVIDERS as readonly string[]).includes(trimmed)) {
    return trimmed as WebhookProvider;
  }
  throw new Error(`Invalid webhook provider '${trimmed}'. Expected one of: ${VALID_WEBHOOK_PROVIDERS.join(", ")}.`);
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

function formatRepoName(repo: RepoSummary): string {
  if (repo.repo_full_name) return repo.repo_full_name;
  if (repo.namespace && repo.project) return `${repo.namespace}/${repo.project}`;
  return repo.name ?? String(repo.id);
}

function parseEvents(raw: string | string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const parts = (Array.isArray(raw) ? raw : [raw])
    .flatMap((item) => String(item).split(","))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return parts.length > 0 ? parts : undefined;
}

function formatWebhookEvents(events: string[] | string | undefined): string {
  if (!events) return "-";
  if (Array.isArray(events)) return events.join(",");
  try {
    const parsed = JSON.parse(events) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((e) => String(e)).join(",");
    }
  } catch {
    // fall through to raw string
  }
  return String(events);
}

function printReposTable(repos: RepoSummary[], heading: string): void {
  if (repos.length === 0) {
    console.log("No repositories found.");
    return;
  }
  console.log(`\n${heading} (${repos.length}):\n`);
  console.log("ID".padEnd(8) + "PROVIDER".padEnd(12) + "REPOSITORY".padEnd(36) + "OWNER");
  console.log("-".repeat(76));
  for (const r of repos) {
    const id = String(r.id).padEnd(8);
    const provider = (r.provider ?? "-").slice(0, 10).padEnd(12);
    const fullName = formatRepoName(r).slice(0, 34).padEnd(36);
    const owner = r.username ?? "-";
    console.log(`${id}${provider}${fullName}${owner}`);
  }
  console.log("");
}

export const RepoCommand: CommandModule<Record<string, unknown>, RepoArgs> = {
  command: "repo <action> [target] [subtarget]",
  describe: "Manage linked Git repositories and CI/CD webhooks",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: popular | list | link | unlink | webhooks | add-webhook | rm-webhook",
        choices: ["popular", "list", "link", "unlink", "webhooks", "add-webhook", "rm-webhook"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Repository ID (for unlink, webhooks, add-webhook, rm-webhook)",
      })
      .positional("subtarget", {
        type: "string",
        describe: "Webhook ID (for rm-webhook)",
      })
      .option("limit", {
        type: "number",
        describe: "Maximum number of popular repositories to return (for popular)",
      })
      .option("username", {
        type: "string",
        describe: "Filter linked repositories by username (for list)",
      })
      .option("provider", {
        type: "string",
        describe: "Git provider: github | gitlab | local | custom (for link, add-webhook)",
      })
      .option("external-id", {
        type: "string",
        describe: "External provider repository ID (for link)",
      })
      .option("name", {
        type: "string",
        describe: "Full repository name, e.g. owner/repo (for link)",
      })
      .option("branch", {
        type: "string",
        describe: "Default Git branch name (for link)",
      })
      .option("description", {
        type: "string",
        describe: "Repository description (for link)",
      })
      .option("events", {
        type: "string",
        describe: "Comma-separated webhook events, e.g. push,release (for add-webhook)",
      })
      .option("tag-pattern", {
        type: "string",
        describe: "Regex pattern for release tags (for add-webhook)",
      })
      .option("secret", {
        type: "string",
        describe: "Webhook shared secret (for add-webhook)",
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
  handler: async (args: ArgumentsCamelCase<RepoArgs>) => {
    const action = (args.action ?? "").toLowerCase() as RepoAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "popular") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/repos/popular", {
          query: args.limit !== undefined ? { limit: String(args.limit) } : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printReposTable(data.repos ?? [], "Popular Repositories");
        return;
      }

      if (action === "list") {
        const username = args.username?.trim();
        const data = await apiRequest(apiUrl, "get", "/api/v1/repos", {
          query: username ? { username } : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printReposTable(data.repos ?? [], username ? `Repositories for @${username}` : "Linked Repositories");
        return;
      }

      if (action === "link") {
        const provider = args.provider?.trim();
        const externalRepoId = args.externalId?.trim();
        const repoFullName = (args.name ?? args.target)?.trim();

        if (!provider || !externalRepoId || !repoFullName) {
          console.error("Error: --provider, --external-id, and --name are required for 'msx repo link'.");
          process.exitCode = 1;
          return;
        }

        const data = await apiRequest(apiUrl, "post", "/api/v1/repos", {
          body: {
            provider,
            external_repo_id: externalRepoId,
            repo_full_name: repoFullName,
            ...(args.branch !== undefined ? { default_branch: args.branch.trim() } : {}),
            ...(args.description !== undefined ? { description: args.description.trim() } : {}),
          },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`Linked repository '${formatRepoName(data.repo)}' (ID: ${data.repo.id}).`);
        return;
      }

      const repoId = (args.target ?? args.repoId ?? args.id ?? "").trim();
      if (!repoId) {
        console.error(`Error: Repository <id> is required for 'msx repo ${action}'.`);
        process.exitCode = 1;
        return;
      }

      if (action === "unlink") {
        const data = await apiRequest(apiUrl, "delete", "/api/v1/repos/{id}", {
          params: { id: repoId },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`Unlinked repository '${repoId}'.`);
        return;
      }

      if (action === "webhooks") {
        const data = await apiFetchJson<{ webhooks?: RepoWebhookRecord[] }>(
          apiUrl,
          `/api/v1/repos/${encodeURIComponent(repoId)}/webhooks`,
          { method: "GET" },
        );
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const webhooks = data.webhooks ?? [];
        if (webhooks.length === 0) {
          console.log(`No webhooks configured for repository '${repoId}'.`);
          return;
        }
        console.log(`\nWebhooks for repository ${repoId} (${webhooks.length}):\n`);
        console.log("ID".padEnd(8) + "PROVIDER".padEnd(12) + "EVENTS".padEnd(24) + "TAG PATTERN");
        console.log("-".repeat(72));
        for (const wh of webhooks) {
          const id = String(wh.id).padEnd(8);
          const provider = wh.provider.slice(0, 10).padEnd(12);
          const events = formatWebhookEvents(wh.events).slice(0, 22).padEnd(24);
          const tagPattern = wh.tag_pattern ?? "-";
          console.log(`${id}${provider}${events}${tagPattern}`);
        }
        console.log("");
        return;
      }

      if (action === "add-webhook") {
        const provider = parseWebhookProvider(args.provider);
        const events = parseEvents(args.events);
        const data = await apiFetchJson<{ webhook: RepoWebhookRecord }>(
          apiUrl,
          `/api/v1/repos/${encodeURIComponent(repoId)}/webhooks`,
          {
            method: "POST",
            body: JSON.stringify({
              ...(provider !== undefined ? { provider } : {}),
              ...(events !== undefined ? { events } : {}),
              ...(args.tagPattern !== undefined ? { tagPattern: args.tagPattern.trim() } : {}),
              ...(args.secret !== undefined ? { secret: args.secret } : {}),
            }),
          },
        );
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`Created webhook #${data.webhook.id} (${data.webhook.provider}) for repository '${repoId}'.`);
        return;
      }

      if (action === "rm-webhook") {
        const webhookId = (args.subtarget ?? args.webhookId ?? "").trim();
        if (!webhookId) {
          console.error("Error: <webhookId> is required for 'msx repo rm-webhook <repoId> <webhookId>'.");
          process.exitCode = 1;
          return;
        }
        const data = await apiFetchJson<{ message?: string }>(
          apiUrl,
          `/api/v1/repos/${encodeURIComponent(repoId)}/webhooks/${encodeURIComponent(webhookId)}`,
          { method: "DELETE" },
        );
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(data.message ?? `Removed webhook #${webhookId} from repository '${repoId}'.`);
        return;
      }

      console.error(`Error: Unknown repo action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err: unknown) {
      handleCommandError(err);
    }
  },
};

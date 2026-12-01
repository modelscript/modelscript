// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type SocialAction = "explore" | "timeline" | "trending" | "post" | "notifications" | "bookmarks";

interface SocialArgs {
  action?: string | undefined;
  target?: string | undefined;
  query?: string | undefined;
  limit?: number | undefined;
  visibility?: string | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

type SocialPostSummary = ApiPaths["/api/v1/social/explore"]["get"]["responses"][200]["posts"][number];
type PostVisibility = NonNullable<ApiPaths["/api/v1/social/posts"]["post"]["body"]["visibility"]>;

function handleCommandError(err: unknown): void {
  if (err instanceof ApiError) {
    const codePart = err.code ? ` [${err.code}]` : "";
    console.error(`Error (${err.status}${codePart}): ${err.message}`);
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
}

function printPostsList(posts: SocialPostSummary[], heading: string): void {
  if (posts.length === 0) {
    console.log("No posts found.");
    return;
  }
  console.log(`\n${heading} (${posts.length}):\n`);
  for (const p of posts) {
    const author = p.username ? `@${p.username}` : `user#${p.author_id ?? "?"}`;
    const snippet = (p.content ?? "(attachment/empty)").replace(/\s+/g, " ").slice(0, 100);
    const created = (p.created_at ?? "").slice(0, 19);
    console.log(`#${p.id} ${author} (${created})`);
    console.log(`  ${snippet}`);
  }
  console.log("");
}

export const SocialCommand: CommandModule<Record<string, unknown>, SocialArgs> = {
  command: "social <action> [target]",
  describe: "Browse social timelines, trending topics, notifications, bookmarks, and publish posts",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: explore | timeline | trending | post | notifications | bookmarks",
        choices: ["explore", "timeline", "trending", "post", "notifications", "bookmarks"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Post text content (for post) or optional search query (for explore)",
      })
      .option("query", {
        type: "string",
        describe: "Search query filter (for explore)",
      })
      .option("limit", {
        type: "number",
        describe: "Maximum number of posts to return (for explore, timeline)",
      })
      .option("visibility", {
        type: "string",
        describe: "Post visibility: public | unlisted | followers | direct (for post)",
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
  handler: async (args: ArgumentsCamelCase<SocialArgs>) => {
    const action = (args.action ?? "").toLowerCase() as SocialAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "explore") {
        const q = (args.query ?? args.target ?? "").trim();
        const query: NonNullable<ApiPaths["/api/v1/social/explore"]["get"]["query"]> = {};
        if (q) query.q = q;
        if (args.limit !== undefined) query.limit = String(args.limit);
        const data = await apiRequest(apiUrl, "get", "/api/v1/social/explore", {
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printPostsList(data.posts ?? [], q ? `Explore Posts matching '${q}'` : "Explore Posts");
        return;
      }

      if (action === "timeline") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/social/timeline", {
          query: args.limit !== undefined ? { limit: String(args.limit) } : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printPostsList(data.posts ?? [], "Home Timeline");
        return;
      }

      if (action === "trending") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/social/trending");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const topics = data.topics ?? [];
        if (topics.length === 0) {
          console.log("No trending topics found.");
          return;
        }
        console.log(`\nTrending Topics (${topics.length}):\n`);
        console.log("CONCEPT".padEnd(24) + "POSTS".padEnd(10) + "SCORE".padEnd(12) + "DISPLAY NAME");
        console.log("-".repeat(72));
        for (const t of topics) {
          const concept = t.concept.slice(0, 22).padEnd(24);
          const posts = String(t.post_count ?? 0).padEnd(10);
          const score = Number(t.real_score ?? t.current_score ?? 0)
            .toFixed(2)
            .padEnd(12);
          console.log(`${concept}${posts}${score}${t.display_name}`);
        }
        console.log("");
        return;
      }

      if (action === "post") {
        const content = (args.target ?? "").trim();
        if (!content) {
          console.error("Error: Post <content> is required for 'msx social post <content>'.");
          process.exitCode = 1;
          return;
        }
        const data = await apiRequest(apiUrl, "post", "/api/v1/social/posts", {
          body: {
            content,
            ...(args.visibility !== undefined ? { visibility: args.visibility.trim() as PostVisibility } : {}),
          },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(data.post ? `Published post #${data.post.id}.` : "Published post.");
        return;
      }

      if (action === "notifications") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/social/notifications");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const notifications = data.notifications ?? [];
        if (notifications.length === 0) {
          console.log("No notifications.");
          return;
        }
        console.log(`\nNotifications (${notifications.length}, ${data.unreadCount} unread):\n`);
        console.log("ID".padEnd(8) + "READ".padEnd(8) + "TYPE".padEnd(20) + "ACTOR".padEnd(18) + "CREATED");
        console.log("-".repeat(76));
        for (const n of notifications) {
          const id = String(n.id).padEnd(8);
          const read = (n.read ? "yes" : "no").padEnd(8);
          const type = n.type.slice(0, 18).padEnd(20);
          const actor = (n.actor_username ? `@${n.actor_username}` : "-").slice(0, 16).padEnd(18);
          const created = n.created_at.slice(0, 19);
          console.log(`${id}${read}${type}${actor}${created}`);
        }
        console.log("");
        return;
      }

      if (action === "bookmarks") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/social/bookmarks");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printPostsList(data.posts ?? [], "Bookmarked Posts");
        return;
      }

      console.error(`Error: Unknown social action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err) {
      handleCommandError(err);
    }
  },
};

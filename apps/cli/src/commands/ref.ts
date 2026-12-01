// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type RefAction = "search" | "facets" | "resolve" | "library" | "collections";

interface RefArgs {
  action?: string | undefined;
  target?: string | undefined;
  limit?: number | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

type RefAuthor = ApiPaths["/api/v1/references/search"]["get"]["responses"][200]["results"][number]["authors"][number];

function handleCommandError(err: unknown): void {
  if (err instanceof ApiError) {
    const codePart = err.code ? ` [${err.code}]` : "";
    console.error(`Error (${err.status}${codePart}): ${err.message}`);
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
}

function formatAuthors(authors: RefAuthor[] | undefined): string {
  if (!authors || authors.length === 0) return "-";
  if (authors.length === 1) return authors[0]?.name ?? "-";
  return `${authors[0]?.name ?? "Unknown"} et al.`;
}

export const RefCommand: CommandModule<Record<string, unknown>, RefArgs> = {
  command: "ref <action> [target]",
  describe: "Search scholarly references, resolve citation URNs, and inspect reference libraries",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: search | facets | resolve | library | collections",
        choices: ["search", "facets", "resolve", "library", "collections"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Search query (for search) or citation URN/identifier (for resolve)",
      })
      .option("limit", {
        type: "number",
        describe: "Maximum number of search results to return (for search)",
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
  handler: async (args: ArgumentsCamelCase<RefArgs>) => {
    const action = (args.action ?? "").toLowerCase() as RefAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "search") {
        const searchQuery = (args.target ?? "").trim();
        if (!searchQuery) {
          console.error("Error: Search <query> is required for 'msx ref search <query>'.");
          process.exitCode = 1;
          return;
        }
        const query: NonNullable<ApiPaths["/api/v1/references/search"]["get"]["query"]> = { q: searchQuery };
        if (args.limit !== undefined) query.limit = String(args.limit);
        const data = await apiRequest(apiUrl, "get", "/api/v1/references/search", { query });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const results = data.results ?? data.works ?? [];
        if (results.length === 0) {
          console.log("No matching scholarly references found.");
          return;
        }
        console.log(`\nScholarly References (${results.length} of ${data.totalCount}):\n`);
        console.log("YEAR".padEnd(6) + "CITES".padEnd(8) + "AUTHORS".padEnd(24) + "TITLE");
        console.log("-".repeat(84));
        for (const w of results) {
          const year = String(w.publicationYear ?? "-").padEnd(6);
          const cites = String(w.citedByCount ?? 0).padEnd(8);
          const authors = formatAuthors(w.authors).slice(0, 22).padEnd(24);
          console.log(`${year}${cites}${authors}${w.title}`);
          console.log(`      URN: ${w.urn}`);
        }
        console.log("");
        return;
      }

      if (action === "facets") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/references/facets");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log("\nScholarly Catalog Facets:\n");
        console.log(`Top Topics (${data.topics?.length ?? 0}):`);
        for (const t of (data.topics ?? []).slice(0, 10)) {
          console.log(`  - ${t.name} (${t.workCount} works, ${t.totalCitations} citations)`);
        }
        console.log(`\nTop Authors (${data.authors?.length ?? 0}):`);
        for (const a of (data.authors ?? []).slice(0, 10)) {
          console.log(`  - ${a.name} (${a.workCount} works, ${a.totalCitations} citations)`);
        }
        console.log(`\nWork Types (${data.workTypes?.length ?? 0}):`);
        for (const wt of (data.workTypes ?? []).slice(0, 10)) {
          console.log(`  - ${wt.type}: ${wt.count}`);
        }
        console.log("");
        return;
      }

      if (action === "resolve") {
        const urn = (args.target ?? "").trim();
        if (!urn) {
          console.error("Error: Citation <urn> is required for 'msx ref resolve <urn>'.");
          process.exitCode = 1;
          return;
        }
        const data = await apiRequest(apiUrl, "get", "/api/v1/references/resolve", {
          query: { urn },
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const w = data.work;
        console.log(`\nResolved Reference: ${w.title}`);
        console.log(`  URN:       ${w.urn}`);
        console.log(`  Authors:   ${(w.authors ?? []).map((a) => a.name).join(", ") || "-"}`);
        console.log(`  Year:      ${w.publicationYear ?? "-"}`);
        console.log(`  Venue:     ${w.venueName ?? "-"}`);
        console.log(`  Type:      ${w.workType ?? "-"}`);
        console.log(`  DOI:       ${w.doi ?? "-"}`);
        console.log(`  Citations: ${w.citedByCount ?? 0}`);
        console.log("");
        return;
      }

      if (action === "library") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/references/library");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const items = data.items ?? [];
        if (items.length === 0) {
          console.log("Your personal reference library is empty.");
          return;
        }
        console.log(`\nReference Library (${items.length}):\n`);
        console.log("ID".padEnd(8) + "STATUS".padEnd(14) + "COLLECTION".padEnd(18) + "TITLE");
        console.log("-".repeat(80));
        for (const item of items) {
          const id = String(item.id).padEnd(8);
          const status = item.readingStatus.slice(0, 12).padEnd(14);
          const col = (item.collectionName ?? "-").slice(0, 16).padEnd(18);
          console.log(`${id}${status}${col}${item.work.title}`);
        }
        console.log("");
        return;
      }

      if (action === "collections") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/references/collections");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const collections = data.collections ?? [];
        if (collections.length === 0) {
          console.log("No reference collections found.");
          return;
        }
        console.log(`\nReference Collections (${collections.length}):\n`);
        console.log("ID".padEnd(8) + "ITEMS".padEnd(8) + "VISIBILITY".padEnd(12) + "NAME");
        console.log("-".repeat(64));
        for (const col of collections) {
          const id = String(col.id).padEnd(8);
          const count = String(col.itemCount).padEnd(8);
          const vis = (col.isPublic ? "public" : "private").padEnd(12);
          console.log(`${id}${count}${vis}${col.name}`);
        }
        console.log("");
        return;
      }

      console.error(`Error: Unknown ref action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err) {
      handleCommandError(err);
    }
  },
};

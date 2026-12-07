// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Argv, CommandModule } from "yargs";
import { ApiError, apiFetchJson, apiRequest, normalizeApiUrl } from "../util/api-client.js";
import { getToken } from "../util/auth.js";
import { CliError } from "../util/cli-error.js";

export interface SearchArgs {
  query?: string | undefined;
  limit?: number | undefined;
  json?: boolean | undefined;
  kind?: string | undefined;
  taxonomy?: string | undefined;
  trait?: string | undefined;
  material?: string | undefined;
  maxTolerance?: number | undefined;
  target?: string | undefined;
  qualified?: boolean | undefined;
}

export interface RegistryManufacturingSummary {
  kind: string;
  taxonomy?: string[] | undefined;
  provides?: string[] | undefined;
  targets?: string[] | undefined;
  certified?: boolean | undefined;
  toleranceMinMm?: number | undefined;
  roughnessMinUm?: number | undefined;
  maxPowerKw?: number | undefined;
  maxTempK?: number | undefined;
  maxSpindleRpm?: number | undefined;
  qualifiedMaterials?: string[] | undefined;
}

export interface RegistrySearchResult {
  name: string;
  version: string;
  description?: string | undefined;
  author?: string | undefined;
  domains?: string[] | undefined;
  downloads?: number | undefined;
  license?: string | undefined;
  deprecated?: boolean | undefined;
  yanked?: boolean | undefined;
  manufacturing?: RegistryManufacturingSummary | undefined;
}

export interface SearchPackagesResponse {
  query: string;
  source: "libraries" | "npm";
  total: number;
  results: RegistrySearchResult[];
}

export interface SearchRegistryOptions {
  limit?: number | undefined;
  apiUrl?: string | undefined;
  token?: string | null | undefined;
  kind?: string | undefined;
  taxonomy?: string | undefined;
  trait?: string | undefined;
  material?: string | undefined;
  maxToleranceMm?: number | undefined;
  target?: string | undefined;
  qualified?: boolean | undefined;
}

interface RawLibrarySearchItem {
  name: string;
  latestVersion?: string | null | undefined;
  versions?: string[] | undefined;
  description?: string | undefined;
  author?: string | undefined;
  domains?: string[] | undefined;
  totalDownloads?: number | undefined;
  license?: string | undefined;
  isDeprecated?: boolean | undefined;
  isYanked?: boolean | undefined;
  manufacturing?: RegistryManufacturingSummary | undefined;
}

/**
 * Searches the ModelScript Package Registry via `/api/v1/packages`,
 * supporting manufacturing capability filters and falling back to npm search when
 * no manufacturing-specific capability filters are set.
 */
export async function searchRegistryPackages(
  query: string,
  options?: SearchRegistryOptions,
): Promise<SearchPackagesResponse> {
  const apiUrl = normalizeApiUrl(options?.apiUrl);
  const limit = Math.max(1, Math.min(250, Math.floor(options?.limit ?? 20)));
  const token = options?.token !== undefined ? options.token : getToken();

  const hasMfgFilters = Boolean(
    options?.kind ||
    options?.taxonomy ||
    options?.trait ||
    options?.material ||
    options?.maxToleranceMm !== undefined ||
    options?.target ||
    options?.qualified,
  );

  let primaryError: string | undefined;

  // 1. Primary endpoint: GET /api/v1/packages?...
  try {
    let packagesList: RawLibrarySearchItem[] | undefined;
    if (hasMfgFilters) {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (options?.kind) params.set("mfgKind", options.kind);
      if (options?.taxonomy) params.set("taxonomy", options.taxonomy);
      if (options?.trait) params.set("trait", options.trait);
      if (options?.material) params.set("material", options.material);
      if (options?.maxToleranceMm !== undefined) params.set("maxToleranceMm", String(options.maxToleranceMm));
      if (options?.target) params.set("target", options.target);
      if (options?.qualified) params.set("qualified", "true");
      const data = await apiFetchJson<{ packages?: RawLibrarySearchItem[] }>(
        apiUrl,
        `/api/v1/packages?${params.toString()}`,
        { token: token ?? "" },
      );
      packagesList = data.packages;
    } else {
      const data = await apiRequest(apiUrl, "get", "/api/v1/packages", {
        query: { q: query },
        token: token ?? "",
      });
      packagesList = data.packages as RawLibrarySearchItem[] | undefined;
    }

    if (Array.isArray(packagesList)) {
      const mapped: RegistrySearchResult[] = packagesList.slice(0, limit).map((pkg) => ({
        name: pkg.name,
        version: pkg.latestVersion || pkg.versions?.[0] || "0.0.0",
        ...(pkg.description ? { description: pkg.description } : {}),
        ...(pkg.author ? { author: pkg.author } : {}),
        ...(Array.isArray(pkg.domains) && pkg.domains.length > 0 ? { domains: pkg.domains } : {}),
        ...(typeof pkg.totalDownloads === "number" ? { downloads: pkg.totalDownloads } : {}),
        ...(pkg.license ? { license: pkg.license } : {}),
        ...(pkg.isDeprecated ? { deprecated: true } : {}),
        ...(pkg.isYanked ? { yanked: true } : {}),
        ...(pkg.manufacturing ? { manufacturing: pkg.manufacturing } : {}),
      }));
      return {
        query,
        source: "libraries",
        total: packagesList.length,
        results: mapped,
      };
    }
    primaryError = "Unexpected response format from /api/v1/packages";
  } catch (err) {
    if (err instanceof ApiError) {
      primaryError = `HTTP ${err.status} ${err.message}`;
    } else {
      primaryError = err instanceof Error ? err.message : String(err);
    }
  }

  if (hasMfgFilters) {
    throw new Error(`Registry manufacturing search failed: ${primaryError ?? "unknown error"}`);
  }

  // 2. Fallback endpoint: GET /api/v1/npm/-/v1/search?text=...&size=...
  try {
    const data = await apiRequest(apiUrl, "get", "/api/v1/npm/-/v1/search", {
      query: { text: query, size: limit },
      token: token ?? "",
    });
    if (Array.isArray(data.objects)) {
      const mapped: RegistrySearchResult[] = data.objects
        .filter((item) => Boolean(item.package?.name))
        .slice(0, limit)
        .map((item) => ({
          name: item.package.name,
          version: item.package.version || "0.0.0",
          ...(item.package.description ? { description: item.package.description } : {}),
        }));
      return {
        query,
        source: "npm",
        total: typeof data.total === "number" ? data.total : mapped.length,
        results: mapped,
      };
    }
    throw new Error("Fallback search failed (Unexpected response format)");
  } catch (fallbackErr) {
    const fallbackMsg =
      fallbackErr instanceof ApiError
        ? `Fallback search failed (HTTP ${fallbackErr.status} ${fallbackErr.message})`
        : fallbackErr instanceof Error
          ? fallbackErr.message
          : String(fallbackErr);
    throw new Error(`Registry search failed: ${primaryError ?? "unknown error"}; fallback: ${fallbackMsg}`, {
      cause: fallbackErr,
    });
  }
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(0, maxLen - 1))}…`;
}

export const Search: CommandModule<{}, SearchArgs> = {
  command: "search [query]",
  describe: "Search packages in the ModelScript Package Registry",
  builder: (yargs) => {
    return yargs
      .positional("query", {
        description: "Search query (package name, domain, or keyword)",
        type: "string",
        default: "",
      })
      .option("limit", {
        alias: "n",
        description: "Maximum number of results to display",
        type: "number",
        default: 20,
      })
      .option("json", {
        description: "Output results as JSON",
        type: "boolean",
        default: false,
      })
      .option("kind", {
        description: "Filter by manufacturing package kind (ump, material, tool, process-plan)",
        type: "string",
      })
      .option("taxonomy", {
        description: "Filter by manufacturing taxonomy code (e.g. DIN8580:3.2)",
        type: "string",
      })
      .option("trait", {
        description: "Filter by provided manufacturing physical trait",
        type: "string",
      })
      .option("material", {
        description: "Filter by qualified material compatibility",
        type: "string",
      })
      .option("max-tolerance", {
        description: "Filter by minimum achievable tolerance <= value (mm)",
        type: "number",
      })
      .option("target", {
        description: "Filter by supported execution target (gcode, qif, plcopen, aasx, etc.)",
        type: "string",
      })
      .option("qualified", {
        description: "Filter to certified/qualified manufacturing packages",
        type: "boolean",
        default: false,
      }) as unknown as Argv<SearchArgs>;
  },
  handler: async (args) => {
    const query = String(args.query ?? "").trim();
    const hasMfgFilter = Boolean(
      args.kind ||
      args.taxonomy ||
      args.trait ||
      args.material ||
      args.maxTolerance !== undefined ||
      args.target ||
      args.qualified,
    );
    if (!query && !hasMfgFilter) {
      throw new CliError("Error: Search query must not be empty unless a manufacturing filter flag is provided.", {
        exitCode: 1,
        code: "EMPTY_SEARCH_QUERY",
      });
    }

    const limit = typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0 ? args.limit : 20;

    let response: SearchPackagesResponse;
    try {
      response = await searchRegistryPackages(query, {
        limit,
        kind: args.kind,
        taxonomy: args.taxonomy,
        trait: args.trait,
        material: args.material,
        maxToleranceMm: args.maxTolerance,
        target: args.target,
        qualified: args.qualified,
      });
    } catch (err) {
      throw new CliError(`Error: ${err instanceof Error ? err.message : String(err)}`, {
        exitCode: 1,
        code: "SEARCH_FAILED",
        cause: err,
      });
    }

    if (args.json) {
      console.log(JSON.stringify(response, null, 2));
      return;
    }

    if (response.results.length === 0) {
      console.log(`No packages found matching "${query || "(filters)"}".`);
      return;
    }

    const nameWidth = Math.min(40, Math.max(12, ...response.results.map((r) => r.name.length)));
    const verWidth = Math.min(16, Math.max(7, ...response.results.map((r) => r.version.length)));

    console.log(`${"PACKAGE".padEnd(nameWidth)}  ${"VERSION".padEnd(verWidth)}  ${"DESCRIPTION"}`);
    console.log(`${"-".repeat(nameWidth)}  ${"-".repeat(verWidth)}  ${"-".repeat(40)}`);

    for (const pkg of response.results) {
      const tags: string[] = [];
      if (pkg.deprecated) tags.push("[DEPRECATED]");
      if (pkg.yanked) tags.push("[YANKED]");
      if (pkg.manufacturing) {
        tags.push(`[${pkg.manufacturing.kind.toUpperCase()}]`);
        if (pkg.manufacturing.certified) tags.push("[CERTIFIED]");
        if (pkg.manufacturing.targets && pkg.manufacturing.targets.length > 0) {
          tags.push(`targets:${pkg.manufacturing.targets.join(",")}`);
        }
      }
      if (pkg.domains && pkg.domains.length > 0) {
        tags.push(`(${pkg.domains.slice(0, 3).join(", ")})`);
      }
      if (typeof pkg.downloads === "number" && pkg.downloads > 0) {
        tags.push(`${pkg.downloads} dl`);
      }

      const descParts = [pkg.description ? truncate(pkg.description.replace(/\s+/g, " "), 64) : "", ...tags].filter(
        Boolean,
      );
      console.log(
        `${truncate(pkg.name, nameWidth).padEnd(nameWidth)}  ${truncate(pkg.version, verWidth).padEnd(verWidth)}  ${descParts.join(" ")}`,
      );
    }

    console.log(`\nShowing ${response.results.length} of ${response.total} result(s) for "${query || "(filters)"}".`);
  },
};

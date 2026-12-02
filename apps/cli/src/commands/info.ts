// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Argv, CommandModule } from "yargs";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";
import { getToken } from "../util/auth.js";
import { parsePackageSpec, splitPackageName } from "../util/package-spec.js";

export interface InfoArgs {
  package: string;
  json?: boolean | undefined;
  registry?: string | undefined;
}

export interface PackageInfoResult {
  name: string;
  version: string | null;
  versions: string[];
  kind?: string | undefined;
  description?: string | undefined;
  license?: string | undefined;
  author?: string | undefined;
  homepage?: string | undefined;
  downloads?: number | undefined;
  publishedAt?: string | null | undefined;
  sha256?: string | undefined;
  dependencies?: Record<string, string> | undefined;
  isDeprecated?: boolean | undefined;
  deprecationReason?: string | null | undefined;
  isYanked?: boolean | undefined;
  yankReason?: string | null | undefined;
}

/**
 * Fetches package version list and release metadata from the ModelScript Package Registry.
 */
export async function fetchPackageInfo(
  rawSpec: string,
  options?: { apiUrl?: string | undefined; token?: string | null | undefined },
): Promise<PackageInfoResult> {
  const apiUrl = normalizeApiUrl(options?.apiUrl);
  const token = options?.token !== undefined ? options.token : getToken();
  const { name: pkgName, version: requestedVersion } = parsePackageSpec(rawSpec);
  if (!pkgName) {
    throw new Error("Package name is required");
  }

  const parsed = splitPackageName(pkgName);
  const listData = parsed.scope
    ? await apiRequest(apiUrl, "get", "/api/v1/packages/{scope}/{name}", {
        params: { scope: parsed.scope, name: parsed.name },
        token: token ?? "",
      })
    : await apiRequest(apiUrl, "get", "/api/v1/packages/{name}", {
        params: { scope: "", name: parsed.name },
        token: token ?? "",
      });

  const versions = Array.isArray(listData.versions) ? listData.versions : [];
  const targetVersion = requestedVersion || versions[0] || null;
  const releaseEntry = Array.isArray(listData.releases)
    ? listData.releases.find((r) => r.version === targetVersion)
    : undefined;

  let detail: Record<string, unknown> | null = null;
  if (targetVersion) {
    try {
      const rawDetail = parsed.scope
        ? await apiRequest(apiUrl, "get", "/api/v1/packages/{scope}/{name}/{version}", {
            params: { scope: parsed.scope, name: parsed.name, version: targetVersion },
            token: token ?? "",
          })
        : await apiRequest(apiUrl, "get", "/api/v1/packages/{name}/{version}", {
            params: { scope: "", name: parsed.name, version: targetVersion },
            token: token ?? "",
          });
      detail = rawDetail as unknown as Record<string, unknown>;
    } catch (err) {
      if (requestedVersion) {
        throw err;
      }
    }
  }

  return {
    name: listData.name || pkgName,
    version: targetVersion,
    versions,
    kind: typeof detail?.["kind"] === "string" ? detail["kind"] : listData.kind,
    description: typeof detail?.["description"] === "string" ? detail["description"] : undefined,
    license: typeof detail?.["license"] === "string" ? detail["license"] : undefined,
    author: typeof detail?.["author"] === "string" ? detail["author"] : undefined,
    homepage: typeof detail?.["homepage"] === "string" ? detail["homepage"] : undefined,
    downloads: typeof detail?.["downloads"] === "number" ? detail["downloads"] : undefined,
    publishedAt:
      typeof detail?.["publishedAt"] === "string" ? detail["publishedAt"] : (releaseEntry?.publishedAt ?? null),
    sha256: typeof detail?.["sha256"] === "string" ? detail["sha256"] : undefined,
    dependencies:
      detail?.["dependencies"] && typeof detail["dependencies"] === "object"
        ? (detail["dependencies"] as Record<string, string>)
        : undefined,
    isDeprecated: releaseEntry?.isDeprecated ?? false,
    deprecationReason: releaseEntry?.deprecationReason ?? null,
    isYanked: releaseEntry?.isYanked ?? false,
    yankReason: releaseEntry?.yankReason ?? null,
  };
}

export const Info: CommandModule<{}, InfoArgs> = {
  command: "info <package>",
  aliases: ["view", "show"],
  describe: "Show package metadata and available versions from the ModelScript Package Registry",
  builder: (yargs) => {
    return yargs
      .positional("package", {
        demandOption: true,
        description: "Package name or specifier (e.g. '@acme/thermallib' or 'Modelica@4.1.0')",
        type: "string",
      })
      .option("json", {
        description: "Output raw JSON metadata",
        type: "boolean",
        default: false,
      })
      .option("registry", {
        description: "Override registry base URL",
        type: "string",
      }) as unknown as Argv<InfoArgs>;
  },
  handler: async (args) => {
    try {
      const info = await fetchPackageInfo(args.package, { apiUrl: args.registry });
      if (args.json) {
        console.log(JSON.stringify(info, null, 2));
        return;
      }

      const badges: string[] = [];
      if (info.kind) badges.push(info.kind);
      if (info.isDeprecated) badges.push("DEPRECATED");
      if (info.isYanked) badges.push("YANKED");

      console.log(
        `${info.name}${info.version ? `@${info.version}` : ""}${badges.length > 0 ? ` [${badges.join(", ")}]` : ""}`,
      );
      if (info.description) console.log(info.description);
      if (info.license) console.log(`license: ${info.license}`);
      if (info.author) console.log(`author: ${info.author}`);
      if (info.homepage) console.log(`homepage: ${info.homepage}`);
      if (typeof info.downloads === "number") console.log(`downloads: ${info.downloads}`);
      if (info.publishedAt) console.log(`published: ${info.publishedAt}`);
      if (info.sha256) console.log(`sha256: ${info.sha256}`);
      if (info.versions.length > 0) {
        console.log(
          `versions (${info.versions.length}): ${info.versions.slice(0, 10).join(", ")}${info.versions.length > 10 ? ", ..." : ""}`,
        );
      }
      if (info.dependencies && Object.keys(info.dependencies).length > 0) {
        console.log("dependencies:");
        for (const [dep, ver] of Object.entries(info.dependencies)) {
          console.log(`  ${dep}: ${ver}`);
        }
      }
      if (info.isDeprecated && info.deprecationReason) {
        console.log(`deprecation notice: ${info.deprecationReason}`);
      }
      if (info.isYanked && info.yankReason) {
        console.log(`yank notice: ${info.yankReason}`);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        console.error(`Package "${args.package}" not found in registry.`);
      } else {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exitCode = 1;
    }
  },
};

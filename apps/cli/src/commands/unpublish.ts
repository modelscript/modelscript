// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";
import { requireToken } from "../util/auth.js";
import { CliError } from "../util/cli-error.js";
import { parsePackageMo } from "../util/package-mo.js";

interface UnpublishArgs {
  name: string | undefined;
  version: string | undefined;
  path: string | undefined;
}

function splitPackageName(pkgName: string): { scope?: string; name: string } {
  const trimmed = pkgName.trim();
  if (trimmed.startsWith("@")) {
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
      return {
        scope: trimmed.slice(0, slashIdx),
        name: trimmed.slice(slashIdx + 1),
      };
    }
  }
  return { name: trimmed };
}

export const Unpublish: CommandModule<{}, UnpublishArgs> = {
  command: "unpublish [path]",
  describe: "Remove a published library version from the ModelScript Package Registry",
  builder: (yargs) => {
    return yargs
      .version(false)
      .positional("path", {
        description:
          "Path to a library directory (containing package.mo) or a single .mo file to infer name and version from",
        type: "string",
      })
      .option("name", {
        alias: "n",
        description: "Library name (used with --version instead of a path)",
        type: "string",
      })
      .option("version", {
        alias: "v",
        description: "Library version (used with --name instead of a path)",
        type: "string",
      })
      .check((argv) => {
        if (argv.path) return true;
        if (argv.name && argv.version) return true;
        throw new Error("Either a path argument, or --name and --version must be provided");
      });
  },
  handler: async (args) => {
    let name: string | null = args.name ?? null;
    let version: string | null = args.version ?? null;

    // If path is provided, extract name and version from the file/directory
    if (args.path) {
      const targetPath = path.resolve(args.path);

      if (!existsSync(targetPath)) {
        throw new CliError(`Error: Path does not exist: ${targetPath}`, {
          exitCode: 1,
          code: "FILE_NOT_FOUND",
        });
      }

      const stat = statSync(targetPath);

      if (stat.isDirectory()) {
        const { MANIFEST_FILENAME, parseModelScriptYaml } = await import("@modelscript/runtime");
        const yamlPath = path.join(targetPath, MANIFEST_FILENAME);
        const kparMetaPath = path.join(targetPath, ".meta.json");
        const packageMoPath = path.join(targetPath, "package.mo");

        if (existsSync(yamlPath)) {
          const parsed = parseModelScriptYaml(readFileSync(yamlPath, "utf-8"), yamlPath);
          name = parsed.name ?? null;
          version = parsed.version || "0.0.0";
        } else if (existsSync(kparMetaPath)) {
          const parsed = JSON.parse(readFileSync(kparMetaPath, "utf-8"));
          name = parsed.name ?? null;
          version = parsed.version || "0.0.0";
        } else if (existsSync(packageMoPath)) {
          const content = readFileSync(packageMoPath, "utf-8");
          const parsed = parsePackageMo(content);
          if (!parsed.name) {
            throw new CliError(`Error: Could not determine package name from ${packageMoPath}`, {
              exitCode: 1,
              code: "INVALID_PACKAGE",
            });
          }
          name = parsed.name;
          version = parsed.version || "0.0.0";
        } else {
          throw new CliError(
            `Error: Directory must contain a '${MANIFEST_FILENAME}', '.meta.json', or 'package.mo' file: ${targetPath}`,
            { exitCode: 1, code: "INVALID_PACKAGE" },
          );
        }
      } else if (stat.isFile() && targetPath.endsWith(".mo")) {
        const content = readFileSync(targetPath, "utf-8");
        const parsed = parsePackageMo(content);

        if (!parsed.name) {
          throw new CliError(`Error: Could not determine package name from file: ${targetPath}`, {
            exitCode: 1,
            code: "INVALID_PACKAGE",
          });
        }

        name = parsed.name;
        version = parsed.version || "0.0.0";
      } else if (stat.isFile() && targetPath.endsWith(".json")) {
        const parsed = JSON.parse(readFileSync(targetPath, "utf-8"));
        name = parsed.name ?? parsed.idShort ?? null;
        version = parsed.version || "0.0.0";
      } else {
        throw new CliError("Error: Path must be a package directory or manifest/model file", {
          exitCode: 1,
          code: "INVALID_ARGUMENTS",
        });
      }
    }

    if (!name || !version) {
      throw new CliError("Error: Could not determine library name and version", {
        exitCode: 1,
        code: "INVALID_PACKAGE",
      });
    }

    console.log(`Unpublishing ${name}@${version}...`);

    const token = requireToken();

    try {
      const API_URL = normalizeApiUrl();
      const parsedPkg = splitPackageName(name);
      const data = parsedPkg.scope
        ? await apiRequest(API_URL, "delete", "/api/v1/packages/{scope}/{name}/{version}", {
            params: { scope: parsedPkg.scope, name: parsedPkg.name, version },
            token,
          })
        : await apiRequest(API_URL, "delete", "/api/v1/packages/{name}/{version}", {
            params: { scope: "", name: parsedPkg.name, version },
            token,
          });

      console.log(`✅ ${data.message || "Unpublished successfully."}`);
    } catch (e) {
      if (e instanceof ApiError) {
        throw new CliError(`Unpublish failed (${e.status}): ${e.message}`, {
          exitCode: 1,
          code: e.code ?? "API_ERROR",
          cause: e,
        });
      }
      throw new CliError(`Error connecting to registry: ${(e as Error).message}`, {
        exitCode: 1,
        code: "NETWORK_ERROR",
        cause: e,
      });
    }
  },
};

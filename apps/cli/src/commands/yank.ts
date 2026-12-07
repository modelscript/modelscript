// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Argv, CommandModule } from "yargs";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";
import { getToken } from "../util/auth.js";
import { CliError } from "../util/cli-error.js";

export interface YankArgs {
  package: string;
  reason?: string | undefined;
  undo?: boolean | undefined;
  json?: boolean | undefined;
}

function splitPackageName(pkgName: string): { scope?: string; name: string } {
  if (pkgName.startsWith("@")) {
    const slashIdx = pkgName.indexOf("/");
    if (slashIdx > 0 && slashIdx < pkgName.length - 1) {
      return {
        scope: pkgName.slice(0, slashIdx),
        name: pkgName.slice(slashIdx + 1),
      };
    }
  }
  return { name: pkgName };
}

export const Yank: CommandModule<{}, YankArgs> = {
  command: "yank <package> [reason]",
  aliases: ["unyank"],
  describe: "Yank (tombstone) or restore a package release in the registry",
  builder: ((yargs: Argv) => {
    return yargs
      .positional("package", {
        description: "Package identifier and version to yank (e.g. Modelica@4.0.0 or @scope/pkg@1.0.0)",
        type: "string",
      })
      .positional("reason", {
        description: "Yank explanation message (security vulnerability, defect, broken release)",
        type: "string",
      })
      .option("undo", {
        description: "Restore/unyank a previously yanked release",
        type: "boolean",
        default: false,
      })
      .option("json", {
        description: "Output result summary as JSON",
        type: "boolean",
        default: false,
      });
  }) as CommandModule<{}, YankArgs>["builder"],
  handler: async (args) => {
    const raw = args.package.trim();
    let name = raw;
    let version: string | undefined;

    if (raw.startsWith("@")) {
      const lastAt = raw.lastIndexOf("@");
      if (lastAt > 0) {
        name = raw.slice(0, lastAt);
        version = raw.slice(lastAt + 1);
      }
    } else if (raw.includes("@")) {
      const parts = raw.split("@");
      name = parts[0]!;
      version = parts[1];
    }

    if (!version) {
      throw new CliError(`Error: Exact version must be specified (e.g. ${name}@1.0.0).`, {
        exitCode: 1,
        code: "VERSION_REQUIRED",
      });
    }

    const token = getToken();
    if (!token) {
      throw new CliError("Error: Authentication required. Run 'msx login' or set MODELSCRIPT_TOKEN.", {
        exitCode: 1,
        code: "AUTH_REQUIRED",
      });
    }

    const API_URL = normalizeApiUrl();
    const isUndo = Boolean(args.undo || process.argv.includes("unyank"));
    const parsedPkg = splitPackageName(name);
    const action = isUndo ? "unyank" : "yank";

    try {
      if (isUndo) {
        if (parsedPkg.scope) {
          await apiRequest(API_URL, "post", "/api/v1/packages/{scope}/{name}/{version}/unyank", {
            params: { scope: parsedPkg.scope, name: parsedPkg.name, version },
            token,
          });
        } else {
          await apiRequest(API_URL, "post", "/api/v1/packages/{name}/{version}/unyank", {
            params: { scope: "", name: parsedPkg.name, version },
            token,
          });
        }
      } else {
        const reason = args.reason || "This release has been yanked by the maintainer.";
        if (parsedPkg.scope) {
          await apiRequest(API_URL, "post", "/api/v1/packages/{scope}/{name}/{version}/yank", {
            params: { scope: parsedPkg.scope, name: parsedPkg.name, version },
            body: { reason },
            token,
          });
        } else {
          await apiRequest(API_URL, "post", "/api/v1/packages/{name}/{version}/yank", {
            params: { scope: "", name: parsedPkg.name, version },
            body: { reason },
            token,
          });
        }
      }
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw new CliError(`Failed to ${action} ${name}@${version}: ${err.message}`, {
          exitCode: 1,
          code: err.code ?? "API_ERROR",
          cause: err,
        });
      }
      throw err;
    }

    if (args.json) {
      console.log(
        JSON.stringify({ status: "success", package: name, version, isYanked: !isUndo, reason: args.reason }),
      );
    } else {
      if (isUndo) {
        console.log(`\n✅ Restored (unyanked) release ${name}@${version}.\n`);
      } else {
        console.log(
          `\n🛑 Yanked release ${name}@${version}: ${args.reason || "This release has been yanked by the maintainer."}`,
        );
        console.log("Package version is now tombstoned and will be skipped by solvers.\n");
      }
    }
  },
};

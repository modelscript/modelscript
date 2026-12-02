// SPDX-License-Identifier: AGPL-3.0-or-later

import { MANIFEST_FILENAME, PACKAGES_DIR, parseModelScriptYaml, stringifyModelScriptYaml } from "@modelscript/runtime";
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { removeLockfilePackage } from "../util/lockfile.js";
import { parsePackageSpec } from "../util/package-spec.js";

export interface RemoveArgs {
  package: string;
  save?: boolean | undefined;
  dryRun?: boolean | undefined;
}

export interface RemoveWorkspacePackageResult {
  packageName: string;
  removedDirectory: string | null;
  removedFromManifest: boolean;
  removedFromLockfile: boolean;
}

function validateSafePackageName(pkgName: string): void {
  if (!pkgName || pkgName.includes("..") || pkgName.includes("\\") || path.isAbsolute(pkgName)) {
    throw new Error(`Invalid package name: "${pkgName}"`);
  }
  const segments = pkgName.split("/");
  if (segments.length > 2 || segments.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`Invalid package name: "${pkgName}"`);
  }
}

/**
 * Removes an installed package from `.modelscript/packages/`, `modelscript.yaml`, and `modelscript.lock`.
 */
export function removeWorkspacePackage(
  rawPackage: string,
  options?: { cwd?: string | undefined; save?: boolean | undefined; dryRun?: boolean | undefined },
): RemoveWorkspacePackageResult {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const dryRun = Boolean(options?.dryRun);
  const save = options?.save !== false;
  const { name: pkgName } = parsePackageSpec(rawPackage);
  validateSafePackageName(pkgName);

  const packagesRoot = path.resolve(cwd, PACKAGES_DIR);
  const pkgDir = path.resolve(packagesRoot, ...pkgName.split("/"));
  if (!pkgDir.startsWith(packagesRoot + path.sep)) {
    throw new Error(`Refusing to remove path outside ${PACKAGES_DIR}: "${pkgName}"`);
  }

  let removedDirectory: string | null = null;
  if (existsSync(pkgDir)) {
    removedDirectory = path.relative(cwd, pkgDir);
    if (!dryRun) {
      rmSync(pkgDir, { recursive: true, force: true });
      if (pkgName.startsWith("@")) {
        const scopeDir = path.dirname(pkgDir);
        try {
          if (existsSync(scopeDir) && readdirSync(scopeDir).length === 0) {
            rmdirSync(scopeDir);
          }
        } catch {
          // Ignore non-empty or already-removed scope directory
        }
      }
    }
  }

  let removedFromManifest = false;
  const manifestPath = path.join(cwd, MANIFEST_FILENAME);
  if (save && existsSync(manifestPath)) {
    const rawYaml = readFileSync(manifestPath, "utf-8");
    const manifest = parseModelScriptYaml(rawYaml, manifestPath);
    let changed = false;
    if (manifest.dependencies && pkgName in manifest.dependencies) {
      Reflect.deleteProperty(manifest.dependencies, pkgName);
      changed = true;
    }
    if (changed) {
      removedFromManifest = true;
      if (!dryRun) {
        writeFileSync(manifestPath, stringifyModelScriptYaml(manifest), "utf-8");
      }
    }
  }

  let removedFromLockfile = false;
  if (save) {
    if (dryRun) {
      const lockPath = path.join(cwd, "modelscript.lock");
      if (existsSync(lockPath)) {
        try {
          const parsed = JSON.parse(readFileSync(lockPath, "utf-8")) as { packages?: Record<string, unknown> };
          removedFromLockfile = Boolean(parsed.packages && pkgName in parsed.packages);
        } catch {
          removedFromLockfile = false;
        }
      }
    } else {
      removedFromLockfile = removeLockfilePackage(cwd, pkgName);
    }
  }

  return {
    packageName: pkgName,
    removedDirectory,
    removedFromManifest,
    removedFromLockfile,
  };
}

export const Remove: CommandModule<{}, RemoveArgs> = {
  command: "remove <package>",
  aliases: ["uninstall", "rm"],
  describe: "Remove an installed package from .modelscript/packages/, modelscript.yaml, and modelscript.lock",
  builder: (yargs) => {
    return yargs
      .positional("package", {
        demandOption: true,
        description: "Package name to remove (e.g. '@acme/thermallib' or 'Modelica')",
        type: "string",
      })
      .option("save", {
        alias: "s",
        description: "Also remove the package from modelscript.yaml and modelscript.lock",
        type: "boolean",
        default: true,
      })
      .option("dry-run", {
        alias: "d",
        description: "Show what would be removed without modifying the filesystem",
        type: "boolean",
        default: false,
      }) as unknown as Argv<RemoveArgs>;
  },
  handler: async (args) => {
    try {
      const result = removeWorkspacePackage(args.package, {
        save: args.save,
        dryRun: args.dryRun,
      });

      if (!result.removedDirectory && !result.removedFromManifest && !result.removedFromLockfile) {
        console.log(`Package ${result.packageName} is not installed or listed in this workspace.`);
        return;
      }

      const prefix = args.dryRun ? "[dry-run] Would remove" : "✓ Removed";
      if (result.removedDirectory) {
        console.log(`${prefix} ${result.removedDirectory}`);
      }
      if (result.removedFromManifest) {
        console.log(`${prefix} ${result.packageName} from ${MANIFEST_FILENAME}`);
      }
      if (result.removedFromLockfile) {
        console.log(`${prefix} ${result.packageName} from modelscript.lock`);
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  },
};

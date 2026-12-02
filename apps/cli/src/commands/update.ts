// SPDX-License-Identifier: AGPL-3.0-or-later

import { MANIFEST_FILENAME, isRemoteDependency, parseModelScriptYaml } from "@modelscript/runtime";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { parsePackageSpec } from "../util/package-spec.js";
import { Install } from "./install.js";

export interface UpdateArgs {
  package?: string | undefined;
  save?: boolean | undefined;
  dryRun?: boolean | undefined;
  allowYanked?: boolean | undefined;
}

/**
 * Resolves which registry package targets should be updated to their latest compatible versions.
 */
export function resolveUpdateTargets(pkgArg: string | undefined, cwd = process.cwd()): string[] {
  if (pkgArg && pkgArg.trim()) {
    const { name } = parsePackageSpec(pkgArg.trim());
    return name ? [name] : [];
  }

  const manifestPath = path.join(cwd, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    return [];
  }

  const manifest = parseModelScriptYaml(readFileSync(manifestPath, "utf-8"), manifestPath);
  const deps = manifest.dependencies ?? {};
  const targets: string[] = [];
  for (const [depName, depSpec] of Object.entries(deps)) {
    if (isRemoteDependency(depSpec)) continue;
    if (typeof depSpec === "string" && depSpec.startsWith("file:")) continue;
    targets.push(depName);
  }
  return targets;
}

export const Update: CommandModule<{}, UpdateArgs> = {
  command: "update [package]",
  aliases: ["upgrade", "up"],
  describe: "Update one or all workspace dependencies in modelscript.yaml to their latest registry versions",
  builder: (yargs) => {
    return yargs
      .positional("package", {
        description: "Optional package name to update (updates all dependencies if omitted)",
        type: "string",
      })
      .option("save", {
        alias: "s",
        description: "Update version constraints in modelscript.yaml and modelscript.lock",
        type: "boolean",
        default: true,
      })
      .option("dry-run", {
        alias: "d",
        description: "Simulate dependency updates without writing packages or lockfile to disk",
        type: "boolean",
        default: false,
      })
      .option("allow-yanked", {
        description: "Allow updating to yanked package releases",
        type: "boolean",
        default: false,
      }) as unknown as Argv<UpdateArgs>;
  },
  handler: async (args) => {
    const cwd = process.cwd();
    const targets = resolveUpdateTargets(args.package, cwd);
    if (targets.length === 0) {
      console.log(
        args.package
          ? `No valid package specifier provided: "${args.package}"`
          : `No registry dependencies found in ${MANIFEST_FILENAME}.`,
      );
      return;
    }

    for (const target of targets) {
      console.log(`Updating ${target}...`);
      await Install.handler({
        package: target,
        save: args.save !== false,
        dryRun: Boolean(args.dryRun),
        allowYanked: Boolean(args.allowYanked),
      } as Parameters<typeof Install.handler>[0]);
    }
  },
};

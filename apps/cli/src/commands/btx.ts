// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI (`msx btx`) commands for Hierarchical Multi-Quant Branch-Train-MiX (BTX):
 *   - `msx btx inspect <graphOrManifest>`       : Inspect BTX DAG, Seed ABI, diamond deduplication, lazy derivations & memory
 *   - `msx btx check-runnable <manifestPath>`   : Verify a package is a runnable aligned `btx-model` (refuses `btx-expert` / `btx-composite`)
 */

import { parseModelScriptYaml, type BtxQuantProfile } from "@modelscript/runtime";
import {
  assertBtxRunnable,
  BTX_QUANT_PROFILES,
  OFFICIAL_BTX_SEED_TIERS,
  validateBtxHierarchyClosure,
  type BtxPackageNode,
} from "@modelscript/webgpu-slm";
import fs from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";

interface BtxArgs {
  action: string;
  target?: string | undefined;
  quant?: string | undefined;
  json?: boolean | undefined;
}

export const BtxCommand: CommandModule<{}, BtxArgs> = {
  command: "btx <action> [target]",
  describe: "Inspect hierarchical multi-quant BTX dependency graphs, lazy derivations, or check runnability",
  builder: ((y: Argv) =>
    y
      .positional("action", {
        type: "string",
        choices: ["inspect", "check-runnable", "seeds", "quants"],
        demandOption: true,
        description: "Action to perform (inspect | check-runnable | seeds | quants)",
      })
      .positional("target", {
        type: "string",
        description: "Path to modelscript.yaml or resolved BTX graph JSON file",
      })
      .option("quant", {
        type: "string",
        description: "Override target quantization profile for inspection",
      })
      .option("json", {
        type: "boolean",
        default: false,
        description: "Emit machine-readable JSON output",
      })) as unknown as CommandModule<{}, BtxArgs>["builder"],
  handler: async (args) => {
    if (args.action === "seeds") {
      if (args.json) {
        console.log(JSON.stringify(OFFICIAL_BTX_SEED_TIERS, null, 2));
      } else {
        console.log("Official ModelScript BTX Seed Tiers:");
        for (const s of OFFICIAL_BTX_SEED_TIERS) {
          console.log(
            `  - ${s.packageName} (${s.parameterScale}, L=${s.numLayers}, d=${s.hiddenSize}, default=${s.defaultQuantProfile}, target=${s.defaultTarget})`,
          );
        }
      }
      return;
    }

    if (args.action === "quants") {
      if (args.json) {
        console.log(JSON.stringify(BTX_QUANT_PROFILES, null, 2));
      } else {
        console.log("Supported Multi-Quant BTX Profiles:");
        for (const q of Object.values(BTX_QUANT_PROFILES)) {
          console.log(
            `  - ${q.profile.padEnd(16)} ${q.effectiveBitsPerWeight.toFixed(3)} bpw | kernel=${q.kernelFamily.padEnd(10)} | browser=${q.browserSupported} | hpc=${q.hpcSupported}`,
          );
        }
      }
      return;
    }

    if (!args.target) {
      console.error(`[msx btx ${args.action}] Missing target file path.`);
      process.exitCode = 1;
      return;
    }

    const abs = path.resolve(args.target);
    if (!fs.existsSync(abs)) {
      console.error(`[msx btx ${args.action}] File not found: ${abs}`);
      process.exitCode = 1;
      return;
    }

    const rawText = fs.readFileSync(abs, "utf8");

    if (args.action === "check-runnable") {
      const manifest =
        abs.endsWith(".yaml") || abs.endsWith(".yml") ? parseModelScriptYaml(rawText, abs) : JSON.parse(rawText);
      const pkgName = String(manifest?.name ?? path.basename(abs));
      const ml = manifest?.library?.ml ?? manifest?.modelscript?.ml ?? manifest?.ml;
      try {
        assertBtxRunnable(pkgName, ml);
        const out = { runnable: true, packageName: pkgName, kind: ml?.kind ?? "unknown" };
        console.log(args.json ? JSON.stringify(out, null, 2) : `OK: '${pkgName}' is a runnable aligned btx-model.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (args.json) {
          console.log(JSON.stringify({ runnable: false, packageName: pkgName, error: msg }, null, 2));
        } else {
          console.error(msg);
        }
        process.exitCode = 1;
      }
      return;
    }

    // `inspect` supports resolved BTX graph JSON (`{ rootId, nodes }`)
    const parsed = JSON.parse(rawText) as { rootId?: string; nodes?: Record<string, BtxPackageNode> };
    if (!parsed.rootId || !parsed.nodes) {
      console.error("[msx btx inspect] Expected JSON with { rootId, nodes }.");
      process.exitCode = 1;
      return;
    }
    const result = validateBtxHierarchyClosure(parsed.rootId, parsed.nodes, {
      ...(args.quant ? { targetQuantProfile: args.quant as BtxQuantProfile } : {}),
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`BTX Closure: ${result.rootId} (valid=${result.valid}, runnable=${result.runnable})`);
      console.log(`  Base Seed CID:       ${result.baseSeedCid ?? "none"}`);
      console.log(
        `  Resolved Experts:    ${result.resolvedExperts.length} (${result.deduplicatedDiamondIds.length} diamond dedup)`,
      );
      console.log(`  Quant Profiles:      ${result.memoryEstimate.heterogeneousQuantProfiles.join(", ") || "none"}`);
      console.log(`  Lazy Derivations:    ${result.lazyDerivationsNeeded.length}`);
      console.log(
        `  Memory Estimate:     immutable=${(result.memoryEstimate.immutableExpertBytes / 1048576).toFixed(1)} MB, overlay=${(result.memoryEstimate.tunableOverlayBytes / 1048576).toFixed(1)} MB (browser=${result.memoryEstimate.browserCompatible})`,
      );
      for (const d of result.diagnostics) {
        console.log(`  [${d.severity.toUpperCase()} ${d.code}] ${d.nodeId}: ${d.message}`);
      }
    }
    if (!result.valid) {
      process.exitCode = 1;
    }
  },
};

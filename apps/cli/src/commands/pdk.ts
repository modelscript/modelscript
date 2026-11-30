// SPDX-License-Identifier: AGPL-3.0-or-later

import { BUILTIN_PDK_MANIFESTS, FsPdkCache, HttpRangePdkProvider, type PdkManifest } from "@modelscript/eda/pdk";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";

interface PdkArgs {
  action: "list" | "pull" | "cache-status" | "cache-clear";
  pdk: string | undefined;
  track: string | undefined;
  corner: string | undefined;
  mirror: string | undefined;
  manifest: string | undefined;
  cacheDir: string | undefined;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const PdkCommand: CommandModule<{}, PdkArgs> = {
  command: "pdk <action> [pdk]",
  describe: "Manage open-source PDK manifests, lazy streaming cache, and offline track bundles",
  builder: (yargs) =>
    yargs
      .positional("action", {
        demandOption: true,
        choices: ["list", "pull", "cache-status", "cache-clear"] as const,
        description: "PDK management action",
      })
      .positional("pdk", {
        type: "string",
        description: "PDK id (e.g. cleanroom-180, sky130A, gf180mcuD, ihp-sg13g2)",
      })
      .option("track", {
        alias: "t",
        type: "string",
        description: "standard-cell track id (e.g. sky130_fd_sc_hd)",
      })
      .option("corner", {
        alias: "c",
        type: "string",
        description: "PVT corner id (e.g. tt_025C_1v80)",
      })
      .option("mirror", {
        alias: "m",
        type: "string",
        description: "override primary S3 or GitHub Releases mirror base URL",
      })
      .option("manifest", {
        type: "string",
        description: "path to custom pdk-manifest.json",
      })
      .option("cacheDir", {
        alias: "cache-dir",
        type: "string",
        description: "override local PDK cache directory (defaults to ~/.cache/modelscript/pdk)",
      }),
  handler: async (args) => {
    const cache = new FsPdkCache(args.cacheDir);

    if (args.action === "list") {
      console.log("Available ModelScript PDK Packs:");
      for (const m of Object.values(BUILTIN_PDK_MANIFESTS)) {
        const tracks = m.tracks.map((t) => t.id).join(", ");
        console.log(
          `  - ${m.id.padEnd(14)} ${m.name} (${m.nodeNm}nm, ${m.license}) [${formatBytes(m.totalRemoteBytes)}]`,
        );
        console.log(`    Tracks: ${tracks}`);
      }
      return;
    }

    if (args.action === "cache-status") {
      const stats = await cache.stats();
      console.log(`PDK Cache (${cache.cacheDir}): ${stats.cachedChunks} chunks, ${formatBytes(stats.cachedBytes)}`);
      return;
    }

    if (args.action === "cache-clear") {
      await cache.clear();
      console.log(`Cleared PDK cache at ${cache.cacheDir}`);
      return;
    }

    // action === "pull"
    const pdkId = args.pdk ?? "sky130A";
    let manifest: PdkManifest | undefined = BUILTIN_PDK_MANIFESTS[pdkId];
    if (args.manifest) {
      const p = path.resolve(args.manifest);
      manifest = JSON.parse(fs.readFileSync(p, "utf-8")) as PdkManifest;
    }
    if (!manifest) {
      console.error(`Unknown PDK '${pdkId}'. Run 'msx pdk list' to see built-in manifests.`);
      process.exitCode = 1;
      return;
    }
    if (manifest.id === "cleanroom-180") {
      console.log("cleanroom-180 is built-in (0 B download required).");
      return;
    }

    const mirrors = args.mirror
      ? [{ kind: "http" as const, baseUrl: args.mirror, priority: 0 }, ...manifest.mirrors]
      : manifest.mirrors;
    const provider = new HttpRangePdkProvider({ manifest, mirrors, cache });
    const trackId = args.track ?? manifest.tracks[0]?.id ?? "";
    const res = await provider.pinTrackOffline(trackId, args.corner);
    console.log(
      `Pinned ${manifest.id} (track=${trackId}, corner=${args.corner ?? "default"}): ${res.chunks} chunks, ${formatBytes(res.downloadedBytes)} -> ${cache.cacheDir}`,
    );
  },
};

// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildIdeExtension, type ExtensionOptions } from "@modelscript/ide-packager";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

function getFlag(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const targetFlag = getFlag("target") as ExtensionOptions["platformTarget"] | undefined;
const outDirFlag = getFlag("outdir");
const nativeAddonFlag = getFlag("native-addon");
const versionFlag = getFlag("version")?.trim() || undefined;
const bundleAllAssets = argv.includes("--bundle-all");

const outDir = outDirFlag
  ? path.resolve(process.cwd(), outDirFlag)
  : targetFlag
    ? path.resolve(__dirname, "..", "dist", `extension-${targetFlag}`)
    : path.resolve(__dirname, "..", "dist", "extension");

console.log(
  `Building IDE extension (target=${targetFlag ?? "universal"}, mode=${bundleAllAssets ? "full" : "slim"}) into ${outDir}...`,
);
await buildIdeExtension(outDir, {
  platformTarget: targetFlag ?? "universal",
  nativeAddonPath: nativeAddonFlag ? path.resolve(process.cwd(), nativeAddonFlag) : undefined,
  ...(versionFlag ? { version: versionFlag } : {}),
  bundleAllAssets,
});
console.log("IDE extension built successfully!");

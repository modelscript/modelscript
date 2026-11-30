// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Offline PDK Compiler CLI wrapper (`compile-pdk.ts`).
 */

import path from "node:path";
import { compilePdkDirectory, type CompilePdkOptions } from "../../../packages/eda/src/pdk/compiler.js";

function parseCliArgs(argv: string[]): CompilePdkOptions {
  let inputDir = "";
  let outputDir = "";
  let pdkId = "sky130A";
  let version: string | undefined;
  let s3Url: string | undefined;
  let githubUrl: string | undefined;
  let selfCheck = false;
  let singleFile = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--input" && argv[i + 1]) inputDir = argv[++i]!;
    else if (a === "--output" && argv[i + 1]) outputDir = argv[++i]!;
    else if (a === "--pdk" && argv[i + 1]) pdkId = argv[++i]!;
    else if (a === "--version" && argv[i + 1]) version = argv[++i]!;
    else if (a === "--s3-url" && argv[i + 1]) s3Url = argv[++i]!;
    else if (a === "--github-url" && argv[i + 1]) githubUrl = argv[++i]!;
    else if (a === "--self-check") selfCheck = true;
    else if (a === "--single-file") singleFile = true;
  }

  if (!inputDir || !outputDir) {
    throw new Error(
      "Usage: compile-pdk.ts --input <upstream-pdk-dir> --output <out-dir> --pdk <id> [--s3-url <url>] [--github-url <url>] [--self-check] [--single-file]",
    );
  }
  return { inputDir, outputDir, pdkId, version, s3Url, githubUrl, selfCheck, singleFile };
}

const isEntrypoint =
  typeof process !== "undefined" && process.argv[1] && path.resolve(process.argv[1]).endsWith("compile-pdk.ts");
if (isEntrypoint) {
  const opts = parseCliArgs(process.argv.slice(2));
  const man = await compilePdkDirectory(opts);
  console.log(
    `Compiled PDK '${man.id}' (${man.tracks.length} tracks, ${(man.totalRemoteBytes / 1024).toFixed(1)} KB total) -> ${opts.outputDir}`,
  );
}

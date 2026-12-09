#!/usr/bin/env npx tsx
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fetches the official OMG Systems Modeling SysML-v2-Release repository
 * into `.cache/benchmarks/omg-sysml-v2-release/` and copies the normative
 * `sysml.library/` corpus into `languages/sysml2/stdlib/omg/`.
 *
 * Usage:
 *   npx tsx languages/sysml2/scripts/fetch-omg-sysml-release.ts
 *   npx tsx languages/sysml2/scripts/fetch-omg-sysml-release.ts --ref=2026-09.1 --out-dir=.cache/benchmarks/omg-sysml-v2-release --no-copy
 *   npx tsx languages/sysml2/scripts/fetch-omg-sysml-release.ts --tag=2026-09.1 --force
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sysml2Dir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(sysml2Dir, "../..");

const DEFAULT_TAG = "2026-09.1";
const OMG_REPO_URL = "https://github.com/Systems-Modeling/SysML-v2-Release.git";
const DEFAULT_CACHE_DIR = path.join(repoRoot, ".cache", "benchmarks", "omg-sysml-v2-release");
const TARGET_OMG_STDLIB_DIR = path.join(sysml2Dir, "stdlib", "omg");
const META_JSON_PATH = path.join(sysml2Dir, "stdlib", ".meta.json");

interface CliArgs {
  tag: string;
  force: boolean;
  noCopy: boolean;
  cacheDir: string;
}

function parseArgs(argv: string[]): CliArgs {
  let tag = DEFAULT_TAG;
  let force = false;
  let noCopy = false;
  let cacheDir = DEFAULT_CACHE_DIR;

  for (const arg of argv) {
    if (arg.startsWith("--ref=")) {
      tag = arg.slice("--ref=".length).trim() || DEFAULT_TAG;
    } else if (arg.startsWith("--tag=")) {
      tag = arg.slice("--tag=".length).trim() || DEFAULT_TAG;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--no-copy") {
      noCopy = true;
    } else if (arg.startsWith("--out-dir=")) {
      const val = arg.slice("--out-dir=".length).trim();
      if (val) cacheDir = path.resolve(val);
    } else if (arg.startsWith("--cache-dir=")) {
      const val = arg.slice("--cache-dir=".length).trim();
      if (val) cacheDir = path.resolve(val);
    }
  }
  return { tag, force, noCopy, cacheDir };
}

function collectFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function extractTopLevelPackages(sourceText: string): string[] {
  const packages = new Set<string>();
  const re = /(?:^|\n)\s*(?:standard\s+library\s+|library\s+)?package\s+(?:'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sourceText)) !== null) {
    const pkgName = (match[1] ?? match[2] ?? "").trim();
    if (pkgName) packages.add(pkgName);
  }
  return [...packages];
}

function ensureOmgRepoCloned(cacheDir: string, tag: string, force: boolean): void {
  const tagMarkerPath = path.join(cacheDir, ".omg-release-tag");
  const hasExisting =
    fs.existsSync(path.join(cacheDir, "sysml.library")) &&
    fs.existsSync(path.join(cacheDir, "sysml", "src", "examples"));
  const existingTag = fs.existsSync(tagMarkerPath) ? fs.readFileSync(tagMarkerPath, "utf8").trim() : null;

  if (hasExisting && !force && existingTag === tag) {
    console.log(`[omg-fetch] Reusing cached SysML-v2-Release (${tag}) at ${cacheDir}`);
    return;
  }

  if (fs.existsSync(cacheDir)) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(cacheDir), { recursive: true });

  console.log(`[omg-fetch] Cloning ${OMG_REPO_URL} @ ${tag} into ${cacheDir}...`);
  execFileSync("git", ["clone", "--depth", "1", "--branch", tag, "--single-branch", OMG_REPO_URL, cacheDir], {
    stdio: "inherit",
  });
  fs.writeFileSync(tagMarkerPath, `${tag}\n`, "utf8");
}

function copyLibraryFiles(
  cacheDir: string,
  targetDir: string,
): { fileCount: number; packageIndex: Record<string, string> } {
  const sourceLibDir = path.join(cacheDir, "sysml.library");
  if (!fs.existsSync(sourceLibDir)) {
    throw new Error(`sysml.library directory not found at ${sourceLibDir}`);
  }

  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  fs.mkdirSync(targetDir, { recursive: true });

  // Copy root license/readme metadata if present in the repo
  for (const docName of ["LICENSE", "LICENSE.txt", "README.md", "NOTICE"]) {
    const srcDoc = path.join(cacheDir, docName);
    if (fs.existsSync(srcDoc) && fs.statSync(srcDoc).isFile()) {
      fs.copyFileSync(srcDoc, path.join(targetDir, docName));
    }
  }

  const allFiles = collectFilesRecursive(sourceLibDir);
  const libraryFiles = allFiles.filter((f) => {
    const ext = path.extname(f).toLowerCase();
    return ext === ".kerml" || ext === ".sysml";
  });

  const packageIndex: Record<string, string> = {};
  for (const srcFile of libraryFiles) {
    const rel = path.relative(sourceLibDir, srcFile).split(path.sep).join("/");
    const destFile = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.copyFileSync(srcFile, destFile);

    const content = fs.readFileSync(srcFile, "utf8");
    for (const pkg of extractTopLevelPackages(content)) {
      if (!packageIndex[pkg]) {
        packageIndex[pkg] = `omg/${rel}`;
      }
    }
  }

  return { fileCount: libraryFiles.length, packageIndex };
}

function updateMetaJson(tag: string, omgFileCount: number, omgPackageIndex: Record<string, string>): void {
  const existing = fs.existsSync(META_JSON_PATH)
    ? (JSON.parse(fs.readFileSync(META_JSON_PATH, "utf8")) as Record<string, unknown>)
    : {};

  const existingIndex =
    existing["index"] && typeof existing["index"] === "object" ? (existing["index"] as Record<string, string>) : {};

  // Preserve curated KerML.sysml / SysML.sysml mappings first, add OMG packages for any new or full paths
  const mergedIndex: Record<string, string> = { ...existingIndex };
  for (const [pkg, relPath] of Object.entries(omgPackageIndex)) {
    if (!mergedIndex[pkg]) {
      mergedIndex[pkg] = relPath;
    }
  }

  const updated = {
    ...existing,
    omgRelease: {
      repository: OMG_REPO_URL,
      tag,
      fileCount: omgFileCount,
      ingestedAt: new Date().toISOString(),
    },
    index: mergedIndex,
  };

  fs.writeFileSync(META_JSON_PATH, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  ensureOmgRepoCloned(args.cacheDir, args.tag, args.force);

  if (args.noCopy) {
    console.log("[omg-fetch] Skipping copy (--no-copy).");
    return;
  }

  const { fileCount, packageIndex } = copyLibraryFiles(args.cacheDir, TARGET_OMG_STDLIB_DIR);
  updateMetaJson(args.tag, fileCount, packageIndex);
  console.log(
    `[omg-fetch] Copied ${fileCount} OMG library files (.kerml/.sysml) into ${TARGET_OMG_STDLIB_DIR} (${Object.keys(packageIndex).length} packages indexed).`,
  );
}

main();

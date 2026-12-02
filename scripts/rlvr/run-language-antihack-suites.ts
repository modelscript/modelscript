// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { REPO_ROOT } from "../lib/workspaces.js";

export interface DiscoveredRlvrSuite {
  slug: string;
  testFile: string;
  relPath: string;
}

/**
 * Discovers the shared runtime harness test and all per-language
 * `languages/<slug>/tests/*-rlvr-benchmark.test.ts` suites.
 */
export function discoverRlvrAntiHackSuites(langFilter?: readonly string[]): DiscoveredRlvrSuite[] {
  const suites: DiscoveredRlvrSuite[] = [];
  const filterSet = langFilter && langFilter.length > 0 ? new Set(langFilter.map((s) => s.trim())) : null;

  const runtimeTest = path.join(REPO_ROOT, "packages", "runtime", "tests", "language-rlvr-harness.test.ts");
  if (fs.existsSync(runtimeTest) && (!filterSet || filterSet.has("runtime"))) {
    suites.push({
      slug: "runtime",
      testFile: runtimeTest,
      relPath: path.relative(REPO_ROOT, runtimeTest),
    });
  }

  const langsDir = path.join(REPO_ROOT, "languages");
  if (fs.existsSync(langsDir)) {
    const slugs = fs
      .readdirSync(langsDir)
      .filter((entry) => fs.statSync(path.join(langsDir, entry)).isDirectory())
      .sort();

    for (const slug of slugs) {
      if (filterSet && !filterSet.has(slug)) continue;
      const testsDir = path.join(langsDir, slug, "tests");
      if (!fs.existsSync(testsDir)) continue;
      const matches = fs
        .readdirSync(testsDir)
        .filter((f) => f.endsWith("-rlvr-benchmark.test.ts"))
        .sort();
      for (const file of matches) {
        const full = path.join(testsDir, file);
        suites.push({
          slug,
          testFile: full,
          relPath: path.relative(REPO_ROOT, full),
        });
      }
    }
  }

  return suites;
}

function main(): void {
  const args = process.argv.slice(2);
  const isList = args.includes("--list");
  const isJson = args.includes("--json");
  const langArg = args.find((a) => a.startsWith("--lang="));
  const langFilter = langArg
    ? langArg
        .slice("--lang=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const suites = discoverRlvrAntiHackSuites(langFilter);
  if (suites.length === 0) {
    console.error("No RLVR anti-hack benchmark suites matched.");
    process.exit(1);
  }

  if (isList) {
    if (isJson) {
      console.log(JSON.stringify(suites, null, 2));
    } else {
      for (const s of suites) {
        console.log(`${s.slug}: ${s.relPath}`);
      }
    }
    return;
  }

  if (!isJson) {
    console.log(`Running ${suites.length} Anti-Hack RLVR suites (${suites.map((s) => s.slug).join(", ")})...\n`);
  }

  const testPaths = suites.map((s) => s.relPath);
  const res = spawnSync("npx", ["tsx", "--test", ...testPaths], {
    cwd: REPO_ROOT,
    stdio: isJson ? "pipe" : "inherit",
    encoding: "utf-8",
  });

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          suiteCount: suites.length,
          languages: suites.map((s) => s.slug),
          passed: res.status === 0,
          exitCode: res.status ?? 1,
          stdout: res.stdout,
          stderr: res.stderr,
        },
        null,
        2,
      ),
    );
  }

  process.exit(res.status ?? 1);
}

main();

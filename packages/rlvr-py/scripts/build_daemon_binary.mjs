#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Bundle the ModelScript RLVR daemon (`apps/cli/src/main.ts`) into a single
 * self-contained ESM artifact (`packages/rlvr-py/modelscript_rlvr/bin/msx-rlvr-daemon.mjs`)
 * via `esbuild`, and optionally compile a zero-Node native binary via
 * `bun build --compile` for PyPI platform wheels.
 *
 * Usage:
 *   node packages/rlvr-py/scripts/build_daemon_binary.mjs [options]
 *
 * Options:
 *   --entry <path>       Entrypoint TS/JS file (default: apps/cli/src/main.ts)
 *   --out <path>         Output ESM bundle path (default: packages/rlvr-py/modelscript_rlvr/bin/msx-rlvr-daemon.mjs)
 *   --binary-out <path>  Output native binary path for --compile (default: packages/rlvr-py/modelscript_rlvr/bin/msx)
 *   --target <target>    esbuild JS target (default: node22)
 *   --minify             Minify the ESM bundle
 *   --sourcemap          Emit external source map alongside the ESM bundle
 *   --compile            Also invoke `bun build --compile` to emit a single native binary
 *   --dry-run            Validate paths/tooling and print the build plan without writing files
 *   --json               Print machine-readable JSON output
 *   -h, --help           Show help
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PKG_DIR, "..", "..");

const DEFAULT_ENTRY = path.join(REPO_ROOT, "apps", "cli", "src", "main.ts");
const DEFAULT_OUT = path.join(PKG_DIR, "modelscript_rlvr", "bin", "msx-rlvr-daemon.mjs");
const DEFAULT_BINARY_OUT = path.join(
  PKG_DIR,
  "modelscript_rlvr",
  "bin",
  process.platform === "win32" ? "msx.exe" : "msx",
);

// Native / optional binary addons that should remain external to JS bundling
const EXTERNAL_PACKAGES = ["better-sqlite3", "fsevents", "@modelscript/ee"];

function printHelp() {
  console.log(`Usage: node packages/rlvr-py/scripts/build_daemon_binary.mjs [options]

Bundles the ModelScript RLVR daemon into a standalone Node ESM file via esbuild,
and optionally compiles a zero-Node native binary via 'bun build --compile'.

Options:
  --entry <path>       Entrypoint file (default: apps/cli/src/main.ts)
  --out <path>         Output ESM bundle (default: packages/rlvr-py/modelscript_rlvr/bin/msx-rlvr-daemon.mjs)
  --binary-out <path>  Native binary output for --compile (default: packages/rlvr-py/modelscript_rlvr/bin/msx)
  --target <target>    esbuild target (default: node22)
  --minify             Minify bundled JavaScript
  --sourcemap          Generate external sourcemap
  --compile            Compile a self-contained native binary with 'bun build --compile'
  --dry-run            Validate configuration and print build plan without building
  --json               Emit machine-readable JSON summary
  -h, --help           Show this help message`);
}

function parseArgs(argv) {
  const opts = {
    entry: DEFAULT_ENTRY,
    out: DEFAULT_OUT,
    binaryOut: DEFAULT_BINARY_OUT,
    target: "node22",
    minify: false,
    sourcemap: false,
    compile: false,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--compile") {
      opts.compile = true;
    } else if (arg === "--minify") {
      opts.minify = true;
    } else if (arg === "--sourcemap") {
      opts.sourcemap = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--entry") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --entry");
      opts.entry = path.resolve(next);
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --out");
      opts.out = path.resolve(next);
    } else if (arg === "--binary-out") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --binary-out");
      opts.binaryOut = path.resolve(next);
    } else if (arg === "--target") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --target");
      opts.target = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function resolveEsbuildPath() {
  const searchBases = [
    path.join(REPO_ROOT, "apps", "cli", "package.json"),
    path.join(REPO_ROOT, "package.json"),
    import.meta.url,
  ];
  for (const base of searchBases) {
    try {
      const req = createRequire(base);
      return req.resolve("esbuild");
    } catch {
      // Try next resolution root
    }
  }
  return null;
}

function findExecutable(name) {
  const cmd = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(cmd, [name], { encoding: "utf-8" });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim().split(/\r?\n/)[0];
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const entryExists = fs.existsSync(opts.entry);
  const esbuildPath = resolveEsbuildPath();
  const bunPath = findExecutable("bun");

  const plan = {
    mode: opts.dryRun ? "dry-run" : "build",
    repoRoot: REPO_ROOT,
    entry: opts.entry,
    entryExists,
    out: opts.out,
    target: opts.target,
    format: "esm",
    platform: "node",
    minify: opts.minify,
    sourcemap: opts.sourcemap,
    external: EXTERNAL_PACKAGES,
    esbuildResolved: esbuildPath,
    compileNative: opts.compile,
    binaryOut: opts.compile ? opts.binaryOut : null,
    bunResolved: bunPath,
    bunCommand: opts.compile ? ["bun", "build", "--compile", opts.out, "--outfile", opts.binaryOut] : null,
  };

  if (opts.dryRun) {
    if (!entryExists) {
      console.error(`Error: Entrypoint does not exist: ${opts.entry}`);
      process.exit(1);
    }
    if (opts.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log("[build_daemon_binary] Dry-run build plan:");
      console.log(`  entry:     ${plan.entry}`);
      console.log(`  out:       ${plan.out}`);
      console.log(`  target:    ${plan.target} (${plan.platform}/${plan.format})`);
      console.log(`  minify:    ${plan.minify}`);
      console.log(`  sourcemap: ${plan.sourcemap}`);
      console.log(`  esbuild:   ${plan.esbuildResolved ?? "not found"}`);
      console.log(`  compile:   ${plan.compileNative}${plan.compileNative ? ` -> ${plan.binaryOut}` : ""}`);
      console.log(`  bun:       ${plan.bunResolved ?? "not installed"}`);
    }
    return;
  }

  if (!entryExists) {
    throw new Error(`Entrypoint not found: ${opts.entry}`);
  }
  if (!esbuildPath) {
    throw new Error("Could not resolve 'esbuild'. Run 'pnpm install' at the repository root first.");
  }

  const req = createRequire(esbuildPath);
  const esbuild = req(esbuildPath);

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });

  const startMs = Date.now();
  const result = await esbuild.build({
    entryPoints: [opts.entry],
    outfile: opts.out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: opts.target,
    minify: opts.minify,
    sourcemap: opts.sourcemap,
    external: EXTERNAL_PACKAGES,
    banner: {
      js: [
        "#!/usr/bin/env node",
        'import { createRequire as __msxCreateRequire } from "node:module";',
        "const require = __msxCreateRequire(import.meta.url);",
      ].join("\n"),
    },
    metafile: true,
    logLevel: "warning",
  });

  fs.chmodSync(opts.out, 0o755);
  const bundleStat = fs.statSync(opts.out);
  const bundleElapsedMs = Date.now() - startMs;

  let binarySizeBytes = null;
  if (opts.compile) {
    if (!bunPath) {
      throw new Error(
        "--compile requested, but 'bun' was not found on PATH. Install Bun (https://bun.sh) to emit a zero-Node native binary.",
      );
    }
    fs.mkdirSync(path.dirname(opts.binaryOut), { recursive: true });
    const compileRes = spawnSync(bunPath, ["build", "--compile", opts.out, "--outfile", opts.binaryOut], {
      stdio: "inherit",
    });
    if (compileRes.status !== 0) {
      throw new Error(`bun build --compile failed with exit code ${compileRes.status ?? 1}`);
    }
    fs.chmodSync(opts.binaryOut, 0o755);
    binarySizeBytes = fs.statSync(opts.binaryOut).size;
  }

  const summary = {
    ok: true,
    out: opts.out,
    bundleSizeBytes: bundleStat.size,
    elapsedMs: bundleElapsedMs,
    warnings: result.warnings.length,
    binaryOut: opts.compile ? opts.binaryOut : null,
    binarySizeBytes,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    const kb = (summary.bundleSizeBytes / 1024).toFixed(1);
    console.log(`[build_daemon_binary] Bundled ${summary.out} (${kb} KiB in ${summary.elapsedMs} ms)`);
    if (summary.binaryOut && summary.binarySizeBytes !== null) {
      const mb = (summary.binarySizeBytes / (1024 * 1024)).toFixed(2);
      console.log(`[build_daemon_binary] Compiled native binary ${summary.binaryOut} (${mb} MiB)`);
    }
  }
}

main().catch((err) => {
  console.error(`[build_daemon_binary] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

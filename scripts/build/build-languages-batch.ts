#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Batch Language Builder for ModelScript Monorepo.
 *
 * Replaces N separate `tsx` + `buildParser` + `tsc` spawns with:
 *   1. Parallel `build-stdlib.js` pre-steps (for languages that generate stdlib before parser)
 *   2. Single-process in-memory `@modelscript/dsl` `buildParser()` across all dirty languages:
 *      - Default (tables mode): emits `dist/parser.tables.bin` for the shared `modelscript-core.wasm`
 *      - Standalone WASM mode (`--standalone-wasm` / `MS_STANDALONE_WASM=1`): emits `as-gen/` + `dirtyWasmTasks`
 *   3. Parallel `asc` (+ native `wasm-opt` when available) WASM compilation pool (standalone WASM mode)
 *   4. Parallel `build-stdlib.js` post-steps
 *   5. Single-process `tsc -b` TypeScript Project References compilation
 *
 * Usage:
 *   npx tsx scripts/build/build-languages-batch.ts [--parallel=4] [--force] [--standalone-wasm] [--dirs-file=dirs.txt] languages/sbml languages/step ...
 */

import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildParser, type LanguageOptions } from "@modelscript/dsl";
import {
  findNativeWasmOpt,
  getAscOptFlags,
  getWasmOptFlag,
  resolveOptProfile,
} from "./build-language-parser.js";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../..");

interface LangEntry {
  relDir: string;
  absDir: string;
  langName: string;
  languageExportName: string;
  stdlibTiming: "none" | "pre" | "post";
}

interface WasmCompileTask {
  entry: LangEntry;
  currentHash: string;
  parserTs: string;
  outWasm: string;
  cacheDir: string;
  cacheWasm: string;
  cacheHashFile: string;
  bindingsJs: string;
  bindingsDts: string;
  cacheBindingsJs: string;
  cacheBindingsDts: string;
}

function getMaxMtime(targetPath: string): number {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let maxMtime = stat.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const childMtime = getMaxMtime(path.join(targetPath, entry.name));
    if (childMtime > maxMtime) maxMtime = childMtime;
  }
  return maxMtime;
}

function hashPathInto(hash: crypto.Hash, baseDir: string, targetPath: string): void {
  if (!fs.existsSync(targetPath)) return;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) {
    hash.update(path.relative(baseDir, targetPath).replace(/\\/g, "/"));
    hash.update(fs.readFileSync(targetPath));
    return;
  }
  const entries = fs.readdirSync(targetPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    hashPathInto(hash, baseDir, path.join(targetPath, entry.name));
  }
}

function computeInputHash(
  entry: LangEntry,
  optProfile: string,
  forceStandaloneWasm: boolean,
  languagePath: string,
  dslDistPath: string,
  dslCodegenDistPath: string,
  dslTemplatesPath: string,
): string {
  const hash = crypto.createHash("sha256");
  hash.update(entry.langName);
  hash.update(`mode:${forceStandaloneWasm ? "wasm" : "tables"}`);
  hash.update(`opt:${optProfile}`);
  hash.update("runtime:full");
  hash.update(JSON.stringify([]));
  hashPathInto(hash, entry.absDir, languagePath);
  hashPathInto(hash, entry.absDir, dslDistPath);
  hashPathInto(hash, entry.absDir, dslCodegenDistPath);
  hashPathInto(hash, entry.absDir, dslTemplatesPath);
  hashPathInto(hash, entry.absDir, path.join(entry.absDir, "src", "grammar"));
  hashPathInto(hash, entry.absDir, path.join(entry.absDir, "src", "grammar.ts"));
  return hash.digest("hex");
}

function syncBindingsToDist(
  bindingsJs: string,
  bindingsDts: string,
  distBindingsJs: string,
  distBindingsDts: string,
): void {
  if (fs.existsSync(bindingsJs)) {
    fs.mkdirSync(path.dirname(distBindingsJs), { recursive: true });
    fs.copyFileSync(bindingsJs, distBindingsJs);
    if (fs.existsSync(bindingsDts)) {
      fs.copyFileSync(bindingsDts, distBindingsDts);
    }
  }
}

function persistCache(
  cacheDir: string,
  cacheHashFile: string,
  currentHash: string,
  outWasm: string,
  cacheWasm: string,
  bindingsJs: string,
  cacheBindingsJs: string,
  bindingsDts: string,
  cacheBindingsDts: string,
): void {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    if (fs.existsSync(outWasm)) fs.copyFileSync(outWasm, cacheWasm);
    if (fs.existsSync(bindingsJs)) fs.copyFileSync(bindingsJs, cacheBindingsJs);
    if (fs.existsSync(bindingsDts)) fs.copyFileSync(bindingsDts, cacheBindingsDts);
    fs.writeFileSync(cacheHashFile, currentHash, "utf-8");
  } catch {
    // Cache writes are best-effort
  }
}

async function runWorkerPool<T>(
  items: T[],
  concurrency: number,
  workerFn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) break;
        await workerFn(items[idx]!);
      }
    }),
  );
}

function resolveStdlibTiming(absDir: string): "none" | "pre" | "post" {
  const pkgJsonPath = path.join(absDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) return "none";
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8")) as { scripts?: { build?: string } };
    const buildScript = String(pkg.scripts?.build ?? "").trim();
    if (!buildScript.includes("scripts/build-stdlib.js") && !buildScript.includes("build-cleanroom-stdlib.js")) {
      return "none";
    }
    if (
      buildScript.startsWith("node scripts/build-stdlib.js") ||
      buildScript.startsWith("node ../../scripts/build/build-cleanroom-stdlib.js")
    ) {
      return "pre";
    }
    return "post";
  } catch {
    return "none";
  }
}

async function runStdlibStep(entry: LangEntry): Promise<void> {
  const localScriptPath = path.join(entry.absDir, "scripts", "build-stdlib.js");
  const scriptPath = fs.existsSync(localScriptPath)
    ? localScriptPath
    : path.resolve(repoRoot, "scripts", "build", "build-cleanroom-stdlib.js");
  if (!fs.existsSync(scriptPath)) return;
  await execFileAsync(process.execPath, [scriptPath], { cwd: entry.absDir });
}

function isLanguageOptions(val: unknown): val is LanguageOptions {
  return Boolean(val && typeof val === "object" && "rules" in val && "name" in val);
}

async function main(): Promise<void> {
  const startTotal = Date.now();
  const argv = process.argv.slice(2);
  let parallel = Math.max(1, Math.min(typeof os.availableParallelism === "function" ? os.availableParallelism() : 4, 8));
  let forceRebuild = false;
  let forceStandaloneWasm = process.env["MS_STANDALONE_WASM"] === "1";
  let dirsFile: string | null = null;
  const rawDirs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--force") {
      forceRebuild = true;
    } else if (arg === "--standalone-wasm") {
      forceStandaloneWasm = true;
    } else if (arg.startsWith("--parallel=")) {
      const val = parseInt(arg.split("=")[1] ?? "", 10);
      if (Number.isFinite(val) && val > 0) parallel = val;
    } else if (arg === "--parallel" && argv[i + 1]) {
      const val = parseInt(argv[++i]!, 10);
      if (Number.isFinite(val) && val > 0) parallel = val;
    } else if (arg.startsWith("--dirs-file=")) {
      dirsFile = arg.split("=")[1] ?? null;
    } else if (arg === "--dirs-file" && argv[i + 1]) {
      dirsFile = argv[++i] ?? null;
    } else if (!arg.startsWith("-")) {
      rawDirs.push(arg);
    }
  }

  if (dirsFile) {
    const absDirsFile = path.resolve(repoRoot, dirsFile);
    if (fs.existsSync(absDirsFile)) {
      for (const line of fs.readFileSync(absDirsFile, "utf-8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) rawDirs.push(trimmed);
      }
    }
  }

  const uniqueDirs = Array.from(new Set(rawDirs));
  if (uniqueDirs.length === 0) {
    console.log("[batch-build] No language directories specified. Exiting cleanly.");
    return;
  }

  const entries: LangEntry[] = uniqueDirs.map((dirArg) => {
    const absDir = path.resolve(repoRoot, dirArg);
    const relDir = path.relative(repoRoot, absDir).replace(/\\/g, "/");
    const langName = path.basename(absDir);
    const camelName = langName.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
    return {
      relDir,
      absDir,
      langName,
      languageExportName: `${camelName}Language`,
      stdlibTiming: resolveStdlibTiming(absDir),
    };
  });

  const optProfile = resolveOptProfile(process.argv, process.env);
  const nativeWasmOpt = optProfile !== "none" ? findNativeWasmOpt(process.env) : null;
  const wasmOptFlag = getWasmOptFlag(optProfile);
  const isWin = process.platform === "win32";
  const ascPath = path.resolve(repoRoot, "node_modules/.bin", isWin ? "asc.cmd" : "asc");
  const ascExec = fs.existsSync(ascPath) ? ascPath : isWin ? "npx.cmd" : "npx";
  const dslDistPath = path.resolve(repoRoot, "packages/dsl/dist/index.js");
  const dslCodegenDistPath = path.resolve(repoRoot, "packages/dsl/dist/codegen");
  const dslSrcTemplatesPath = path.resolve(repoRoot, "packages/dsl/src/src-gen/runtime-templates.ts");
  const dslTemplatesPath = fs.existsSync(dslSrcTemplatesPath)
    ? dslSrcTemplatesPath
    : path.resolve(repoRoot, "packages/dsl/dist/src-gen/runtime-templates.js");

  console.log(
    `[batch-build] 🚀 Building ${entries.length} language(s) (parallel=${parallel}, mode=${forceStandaloneWasm ? "wasm" : "tables"}, opt=${optProfile}, wasm-opt=${nativeWasmOpt ?? "asc-js"})`,
  );

  // Stage 1: pre-parser stdlib builds
  const preStdlibEntries = entries.filter((e) => e.stdlibTiming === "pre");
  if (preStdlibEntries.length > 0) {
    const t0 = Date.now();
    await runWorkerPool(preStdlibEntries, parallel, runStdlibStep);
    console.log(`[batch-build] ✓ Stage 1: ${preStdlibEntries.length} pre-stdlib script(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }

  // Stage 2: In-process parser generation + cache check + parallel WASM compilation
  const tParserStart = Date.now();
  const dirtyWasmTasks: WasmCompileTask[] = [];
  let cachedCount = 0;
  let tablesBuiltCount = 0;

  for (const entry of entries) {
    const dir = entry.absDir;
    const outWasm = path.join(dir, "dist", "parser.wasm");
    const outTables = path.join(dir, "dist", "parser.tables.bin");
    const targetArtifact = forceStandaloneWasm ? outWasm : outTables;
    const bindingsJs = path.join(dir, "src-gen", "bindings.js");
    const bindingsDts = path.join(dir, "src-gen", "bindings.d.ts");
    const distBindingsJs = path.join(dir, "dist", "src-gen", "bindings.js");
    const distBindingsDts = path.join(dir, "dist", "src-gen", "bindings.d.ts");
    const languagePath = fs.existsSync(path.join(dir, "src", "language.ts"))
      ? path.join(dir, "src", "language.ts")
      : path.join(dir, "language.ts");

    const cacheDir = path.join(dir, ".cache");
    const cacheWasm = path.join(cacheDir, "parser.wasm");
    const cacheTables = path.join(cacheDir, "parser.tables.bin");
    const cacheArtifact = forceStandaloneWasm ? cacheWasm : cacheTables;
    const cacheHashFile = path.join(cacheDir, "parser.hash");
    const cacheBindingsJs = path.join(cacheDir, "bindings.js");
    const cacheBindingsDts = path.join(cacheDir, "bindings.d.ts");

    const currentHash = computeInputHash(
      entry,
      optProfile,
      forceStandaloneWasm,
      languagePath,
      dslDistPath,
      dslCodegenDistPath,
      dslTemplatesPath,
    );

    let upToDate = false;
    if (!forceRebuild) {
      if (fs.existsSync(cacheHashFile) && fs.existsSync(cacheArtifact)) {
        const savedHash = fs.readFileSync(cacheHashFile, "utf-8").trim();
        const cacheStat = fs.statSync(cacheArtifact);
        if (savedHash === currentHash && cacheStat.size > 0) {
          if (!fs.existsSync(targetArtifact) || fs.statSync(targetArtifact).size === 0) {
            fs.mkdirSync(path.dirname(targetArtifact), { recursive: true });
            fs.copyFileSync(cacheArtifact, targetArtifact);
          }
          if (!fs.existsSync(bindingsJs) && fs.existsSync(cacheBindingsJs)) {
            fs.mkdirSync(path.dirname(bindingsJs), { recursive: true });
            fs.copyFileSync(cacheBindingsJs, bindingsJs);
          }
          if (!fs.existsSync(bindingsDts) && fs.existsSync(cacheBindingsDts)) {
            fs.mkdirSync(path.dirname(bindingsDts), { recursive: true });
            fs.copyFileSync(cacheBindingsDts, bindingsDts);
          }
          if (fs.existsSync(bindingsJs)) {
            syncBindingsToDist(bindingsJs, bindingsDts, distBindingsJs, distBindingsDts);
            upToDate = true;
          }
        }
      }

      if (!upToDate) {
        const latestInputTime = Math.max(
          getMaxMtime(languagePath),
          getMaxMtime(dslDistPath),
          getMaxMtime(dslCodegenDistPath),
          getMaxMtime(dslTemplatesPath),
          getMaxMtime(path.join(dir, "src", "grammar")),
          getMaxMtime(path.join(dir, "src", "grammar.ts")),
        );
        if (!fs.existsSync(targetArtifact) && fs.existsSync(cacheArtifact) && fs.existsSync(bindingsJs)) {
          const cacheStat = fs.statSync(cacheArtifact);
          if (cacheStat.size > 0 && cacheStat.mtimeMs > latestInputTime) {
            fs.mkdirSync(path.dirname(targetArtifact), { recursive: true });
            fs.copyFileSync(cacheArtifact, targetArtifact);
            persistCache(
              cacheDir,
              cacheHashFile,
              currentHash,
              targetArtifact,
              cacheArtifact,
              bindingsJs,
              cacheBindingsJs,
              bindingsDts,
              cacheBindingsDts,
            );
            syncBindingsToDist(bindingsJs, bindingsDts, distBindingsJs, distBindingsDts);
            upToDate = true;
          }
        } else if (fs.existsSync(targetArtifact) && fs.existsSync(bindingsJs)) {
          const artStat = fs.statSync(targetArtifact);
          if (artStat.size > 0 && latestInputTime <= artStat.mtimeMs) {
            persistCache(
              cacheDir,
              cacheHashFile,
              currentHash,
              targetArtifact,
              cacheArtifact,
              bindingsJs,
              cacheBindingsJs,
              bindingsDts,
              cacheBindingsDts,
            );
            syncBindingsToDist(bindingsJs, bindingsDts, distBindingsJs, distBindingsDts);
            upToDate = true;
          }
        }
      }
    }

    if (upToDate) {
      cachedCount++;
      continue;
    }

    const mod = (await import(pathToFileURL(languagePath).href)) as Record<string, unknown>;
    const candidate =
      mod[entry.languageExportName] ??
      mod["default"] ??
      Object.values(mod).find((v) => isLanguageOptions(v));
    if (!isLanguageOptions(candidate)) {
      throw new Error(`Could not find Language export '${entry.languageExportName}' in ${languagePath}`);
    }

    const srcGenDir = path.join(dir, "src-gen");
    fs.mkdirSync(srcGenDir, { recursive: true });
    fs.mkdirSync(path.dirname(distBindingsJs), { recursive: true });

    if (!forceStandaloneWasm) {
      const result = buildParser(candidate, { sourcePath: languagePath, emitTablesBlob: true, tablesOnly: true });
      if (!result.tablesBlob) {
        throw new Error(`buildParser did not emit tablesBlob for ${entry.langName}`);
      }

      fs.writeFileSync(bindingsJs, result.javascriptWrapper.js);
      fs.writeFileSync(bindingsDts, result.javascriptWrapper.dts);
      fs.writeFileSync(distBindingsJs, result.javascriptWrapper.js);
      fs.writeFileSync(distBindingsDts, result.javascriptWrapper.dts);

      fs.mkdirSync(path.dirname(outTables), { recursive: true });
      fs.writeFileSync(outTables, result.tablesBlob);
      for (const stale of [outWasm, path.join(dir, "parser.wasm"), cacheWasm]) {
        if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
      }

      const asGenDir = path.join(dir, "as-gen");
      if (result.assemblyScriptFiles && result.assemblyScriptFiles.length > 0) {
        fs.mkdirSync(asGenDir, { recursive: true });
        const keepNames = new Set(result.assemblyScriptFiles.map((f) => f.filename));
        for (const existing of fs.readdirSync(asGenDir)) {
          if (!keepNames.has(existing)) {
            fs.rmSync(path.join(asGenDir, existing), { recursive: true, force: true });
          }
        }
        for (const file of result.assemblyScriptFiles) {
          const filePath = path.join(asGenDir, file.filename);
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, file.content);
        }
      } else if (fs.existsSync(asGenDir)) {
        fs.rmSync(asGenDir, { recursive: true, force: true });
      }

      persistCache(
        cacheDir,
        cacheHashFile,
        currentHash,
        outTables,
        cacheTables,
        bindingsJs,
        cacheBindingsJs,
        bindingsDts,
        cacheBindingsDts,
      );
      tablesBuiltCount++;
    } else {
      const result = buildParser(candidate, { sourcePath: languagePath, patchStaticTables: true });

      const asGenDir = path.join(dir, "as-gen");
      fs.mkdirSync(asGenDir, { recursive: true });
      for (const file of result.assemblyScriptFiles) {
        const filePath = path.join(asGenDir, file.filename);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, file.content);
      }

      fs.writeFileSync(bindingsJs, result.javascriptWrapper.js);
      fs.writeFileSync(bindingsDts, result.javascriptWrapper.dts);
      fs.writeFileSync(distBindingsJs, result.javascriptWrapper.js);
      fs.writeFileSync(distBindingsDts, result.javascriptWrapper.dts);

      if (fs.existsSync(outTables)) fs.rmSync(outTables, { force: true });

      dirtyWasmTasks.push({
        entry,
        currentHash,
        parserTs: path.join(asGenDir, "parser.ts"),
        outWasm,
        cacheDir,
        cacheWasm,
        cacheHashFile,
        bindingsJs,
        bindingsDts,
        cacheBindingsJs,
        cacheBindingsDts,
      });
    }
  }

  const genElapsed = ((Date.now() - tParserStart) / 1000).toFixed(1);
  const stage2aParts = [`${cachedCount} cached`];
  if (tablesBuiltCount > 0) stage2aParts.push(`${tablesBuiltCount} tables built`);
  if (dirtyWasmTasks.length > 0) stage2aParts.push(`${dirtyWasmTasks.length} parser(s) generated`);
  console.log(`[batch-build] ✓ Stage 2a: ${stage2aParts.join(", ")} in-process in ${genElapsed}s`);

  if (dirtyWasmTasks.length > 0) {
    const tWasmStart = Date.now();
    await runWorkerPool(dirtyWasmTasks, parallel, async (task) => {
      const dir = task.entry.absDir;
      fs.mkdirSync(path.dirname(task.outWasm), { recursive: true });
      const baseAscArgs = fs.existsSync(ascPath)
        ? [task.parserTs, "-o", task.outWasm, "--exportRuntime", "--enable", "threads", "--enable", "simd", "--runtime", "stub"]
        : ["asc", task.parserTs, "-o", task.outWasm, "--exportRuntime", "--enable", "threads", "--enable", "simd", "--runtime", "stub"];

      if (nativeWasmOpt && wasmOptFlag) {
        await execFileAsync(ascExec, baseAscArgs, { cwd: dir, shell: isWin });
        const tmpOptWasm = `${task.outWasm}.opt.tmp`;
        try {
          await execFileAsync(nativeWasmOpt, ["--all-features", wasmOptFlag, "-o", tmpOptWasm, task.outWasm], {
            cwd: dir,
            shell: isWin,
          });
          fs.renameSync(tmpOptWasm, task.outWasm);
        } catch {
          if (fs.existsSync(tmpOptWasm)) fs.unlinkSync(tmpOptWasm);
          await execFileAsync(ascExec, [...baseAscArgs, ...getAscOptFlags(optProfile)], { cwd: dir, shell: isWin });
        }
      } else {
        await execFileAsync(ascExec, [...baseAscArgs, ...getAscOptFlags(optProfile)], { cwd: dir, shell: isWin });
      }

      persistCache(
        task.cacheDir,
        task.cacheHashFile,
        task.currentHash,
        task.outWasm,
        task.cacheWasm,
        task.bindingsJs,
        task.cacheBindingsJs,
        task.bindingsDts,
        task.cacheBindingsDts,
      );
    });
    console.log(
      `[batch-build] ✓ Stage 2b: ${dirtyWasmTasks.length} WASM parser(s) compiled in ${((Date.now() - tWasmStart) / 1000).toFixed(1)}s`,
    );
  }

  // Stage 3: post-parser stdlib builds
  const postStdlibEntries = entries.filter((e) => e.stdlibTiming === "post");
  if (postStdlibEntries.length > 0) {
    const t0 = Date.now();
    await runWorkerPool(postStdlibEntries, parallel, runStdlibStep);
    console.log(`[batch-build] ✓ Stage 3: ${postStdlibEntries.length} post-stdlib script(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }

  // Stage 4: Single-process TypeScript Project References compilation
  const tTscStart = Date.now();
  const tscBin = path.resolve(repoRoot, "node_modules/.bin", isWin ? "tsc.cmd" : "tsc");
  const nodeOpts = process.env["NODE_OPTIONS"] || "";
  const tscEnv = nodeOpts.includes("max-old-space-size")
    ? process.env
    : { ...process.env, NODE_OPTIONS: `${nodeOpts} --max-old-space-size=6144`.trim() };

  await new Promise<void>((resolve, reject) => {
    const child = spawn(tscBin, ["-b", ...entries.map((e) => e.relDir)], {
      cwd: repoRoot,
      env: tscEnv,
      shell: isWin,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tsc -b exited with code ${code ?? 1}`));
    });
  });
  console.log(
    `[batch-build] ✓ Stage 4: tsc -b (${entries.length} projects) completed in ${((Date.now() - tTscStart) / 1000).toFixed(1)}s`,
  );

  console.log(`[batch-build] ✅ Batch build complete in ${((Date.now() - startTotal) / 1000).toFixed(1)}s`);
}

main().catch((err) => {
  console.error("[batch-build] Fatal error:", err);
  process.exit(1);
});

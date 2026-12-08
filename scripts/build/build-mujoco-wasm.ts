// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stages ModelScript's MuJoCo WASM build (`mujoco.js` + `mujoco.wasm`) into
 * `apps/docs/docs/public/wasm/mujoco/`:
 *   1. Fast path: checks existing staged files unless `--force` / `--force-source` is set.
 *   2. Release asset path: downloads prebuilt binaries from `https://github.com/modelscript/mujoco`
 *      releases (`MUJOCO_RELEASE_TAG`, default `wasm-v1`) so cold CI skips 4-minute Emscripten builds.
 *   3. Source build fallback: clones `https://github.com/modelscript/mujoco.git` (`MUJOCO_REF`,
 *      default `feat/wasm-release-and-rollout`), bootstraps Emscripten if needed, and builds Release WASM.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const outDir = path.join(repoRoot, "apps", "docs", "docs", "public", "wasm", "mujoco");
const outJs = path.join(outDir, "mujoco.js");
const outWasm = path.join(outDir, "mujoco.wasm");

const args = new Set(process.argv.slice(2));
const forceSource = args.has("--force-source");
const forceBuild = args.has("--force") || forceSource;
const repoUrl = process.env["MUJOCO_REPO_URL"] || "https://github.com/modelscript/mujoco.git";
const requestedRef = process.env["MUJOCO_REF"] || "feat/wasm-release-and-rollout";
const releaseTag = process.env["MUJOCO_RELEASE_TAG"] || "wasm-v1";
const releaseBaseUrl =
  process.env["MUJOCO_RELEASE_BASE_URL"] || `https://github.com/modelscript/mujoco/releases/download/${releaseTag}`;
const customSrcDir = process.env["MUJOCO_SRC_DIR"] ? path.resolve(process.env["MUJOCO_SRC_DIR"]) : null;
// Keep the cloned source/build tree outside the monorepo root so em++'s `tsc`
// invocation (--emit-tsd) does not walk up into root `node_modules/@types` and
// fail on stub `@types/*` packages (TS2688).
const cachedSrcDir = path.join(os.tmpdir(), "modelscript-mujoco-src");
const emsdkDir = path.join(repoRoot, ".cache", "emsdk");

function run(cmd: string, cmdArgs: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): void {
  const res = spawnSync(cmd, cmdArgs, { cwd, env, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`[build-mujoco-wasm] Command failed (${res.status ?? res.signal}): ${cmd} ${cmdArgs.join(" ")}`);
  }
}

function commandExists(bin: string, env: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync("which", [bin], { env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function tryDownloadPrebuiltRelease(): Promise<boolean> {
  if (forceSource || customSrcDir) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    console.log(`[build-mujoco-wasm] Checking prebuilt release assets at ${releaseBaseUrl}...`);
    const [jsRes, wasmRes] = await Promise.all([
      fetch(`${releaseBaseUrl}/mujoco.js`, { signal: controller.signal, redirect: "follow" }),
      fetch(`${releaseBaseUrl}/mujoco.wasm`, { signal: controller.signal, redirect: "follow" }),
    ]);
    if (!jsRes.ok || !wasmRes.ok) {
      console.log(
        `[build-mujoco-wasm] Release assets unavailable (${jsRes.status}/${wasmRes.status}); falling back to source build.`,
      );
      return false;
    }
    const [jsBuf, wasmBuf] = await Promise.all([jsRes.arrayBuffer(), wasmRes.arrayBuffer()]);
    if (wasmBuf.byteLength < 1024 * 1024 || jsBuf.byteLength < 10_000) {
      console.warn("[build-mujoco-wasm] Downloaded release assets look incomplete; falling back to source build.");
      return false;
    }
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outJs, Buffer.from(jsBuf));
    fs.writeFileSync(outWasm, Buffer.from(wasmBuf));
    console.log(
      `[build-mujoco-wasm] Downloaded prebuilt MuJoCo WASM (${(wasmBuf.byteLength / (1024 * 1024)).toFixed(2)} MB) to ${path.relative(repoRoot, outDir)}`,
    );
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function ensureEmscriptenEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const candidates = [
    path.join(os.homedir(), "emsdk", "upstream", "emscripten"),
    path.join(emsdkDir, "upstream", "emscripten"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "emcmake"))) {
      return {
        ...baseEnv,
        PATH: `${dir}:${path.join(path.dirname(dir), "bin")}:${baseEnv["PATH"] ?? ""}`,
      };
    }
  }
  if (commandExists("emcmake", baseEnv)) {
    return baseEnv;
  }

  console.log("[build-mujoco-wasm] emcmake not found; bootstrapping Emscripten SDK in .cache/emsdk...");
  fs.mkdirSync(path.dirname(emsdkDir), { recursive: true });
  if (!fs.existsSync(path.join(emsdkDir, ".git"))) {
    run("git", ["clone", "--depth", "1", "https://github.com/emscripten-core/emsdk.git", emsdkDir], repoRoot, baseEnv);
  }
  const emsdkExe = path.join(emsdkDir, "emsdk");
  run(emsdkExe, ["install", "4.0.1"], emsdkDir, baseEnv);
  run(emsdkExe, ["activate", "4.0.1"], emsdkDir, baseEnv);
  const emBin = path.join(emsdkDir, "upstream", "emscripten");
  return {
    ...baseEnv,
    PATH: `${emBin}:${path.join(emsdkDir, "upstream", "bin")}:${baseEnv["PATH"] ?? ""}`,
  };
}

function ensureMujocoSource(): string {
  if (customSrcDir) {
    if (!fs.existsSync(path.join(customSrcDir, "CMakeLists.txt"))) {
      throw new Error(`[build-mujoco-wasm] MUJOCO_SRC_DIR missing CMakeLists.txt: ${customSrcDir}`);
    }
    return customSrcDir;
  }

  fs.mkdirSync(path.dirname(cachedSrcDir), { recursive: true });
  if (!fs.existsSync(path.join(cachedSrcDir, ".git"))) {
    console.log(`[build-mujoco-wasm] Cloning ${repoUrl} (${requestedRef}) into ${path.relative(repoRoot, cachedSrcDir)}...`);
    const cloneAttempt = spawnSync(
      "git",
      ["clone", "--depth", "1", "--branch", requestedRef, repoUrl, cachedSrcDir],
      { cwd: repoRoot, stdio: "inherit" },
    );
    if (cloneAttempt.status !== 0) {
      console.warn(`[build-mujoco-wasm] Branch '${requestedRef}' unavailable; cloning default branch from ${repoUrl}...`);
      fs.rmSync(cachedSrcDir, { recursive: true, force: true });
      run("git", ["clone", "--depth", "1", repoUrl, cachedSrcDir], repoRoot);
    }
  } else {
    console.log(`[build-mujoco-wasm] Updating cached MuJoCo source at ${path.relative(repoRoot, cachedSrcDir)}...`);
    const fetchAttempt = spawnSync(
      "git",
      ["fetch", "--depth", "1", "origin", requestedRef],
      { cwd: cachedSrcDir, stdio: "inherit" },
    );
    if (fetchAttempt.status === 0) {
      run("git", ["checkout", "FETCH_HEAD"], cachedSrcDir);
    }
  }
  return cachedSrcDir;
}

async function main(): Promise<void> {
  if (!forceBuild && fs.existsSync(outJs) && fs.existsSync(outWasm)) {
    const wasmSizeMb = (fs.statSync(outWasm).size / (1024 * 1024)).toFixed(2);
    console.log(
      `[build-mujoco-wasm] Staged MuJoCo WASM already exists (${wasmSizeMb} MB) at ${path.relative(repoRoot, outDir)}. Pass --force to rebuild.`,
    );
    return;
  }

  if (await tryDownloadPrebuiltRelease()) {
    return;
  }

  const srcDir = ensureMujocoSource();
  let env = ensureEmscriptenEnv(process.env);
  const wasmDir = path.join(srcDir, "wasm");
  if (!fs.existsSync(path.join(wasmDir, "node_modules", ".bin", "tsc"))) {
    console.log("[build-mujoco-wasm] Installing wasm package toolchain (tsc/emscripten deps)...");
    const installCmd = fs.existsSync(path.join(wasmDir, "package-lock.json")) ? ["ci"] : ["install"];
    run("npm", installCmd, wasmDir, env);
  }
  const realTsc = path.join(wasmDir, "node_modules", ".bin", "tsc");
  const shimBinDir = path.join(srcDir, ".tsc-shim-bin");
  const emptyTypeRootsDir = path.join(srcDir, ".empty-type-roots");
  fs.mkdirSync(shimBinDir, { recursive: true });
  fs.mkdirSync(emptyTypeRootsDir, { recursive: true });
  const tscShimPath = path.join(shimBinDir, "tsc");
  fs.writeFileSync(
    tscShimPath,
    `#!/bin/sh\nexec ${JSON.stringify(realTsc)} --typeRoots ${JSON.stringify(emptyTypeRootsDir)} "$@"\n`,
    { mode: 0o755 },
  );
  if (process.platform === "win32") {
    fs.writeFileSync(
      path.join(shimBinDir, "tsc.cmd"),
      `@echo off\r\n"${realTsc}.cmd" --typeRoots "${emptyTypeRootsDir}" %*\r\n`,
    );
  }
  const pathSep = process.platform === "win32" ? ";" : ":";
  env = {
    ...env,
    PATH: `${shimBinDir}${pathSep}${path.join(wasmDir, "node_modules", ".bin")}${pathSep}${env["PATH"] ?? ""}`,
  };
  delete env["NODE_PATH"];
  delete env["INIT_CWD"];

  const buildDir = path.join(srcDir, "build-wasm-release");
  run(
    "emcmake",
    ["cmake", "-S", srcDir, "-B", buildDir, "-DCMAKE_BUILD_TYPE=Release", "-DMUJOCO_WASM_THREADS=OFF"],
    srcDir,
    env,
  );
  const jobs = String(Math.max(2, Math.min(8, os.cpus().length || 4)));
  run("cmake", ["--build", buildDir, "--target", "mujoco_wasm", `-j${jobs}`], srcDir, env);

  const builtJs = path.join(wasmDir, "dist", "mujoco.js");
  const builtWasm = path.join(wasmDir, "dist", "mujoco.wasm");
  if (!fs.existsSync(builtJs) || !fs.existsSync(builtWasm)) {
    throw new Error(`[build-mujoco-wasm] Missing expected WASM outputs in ${path.join(wasmDir, "dist")}`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(builtJs, outJs);
  fs.copyFileSync(builtWasm, outWasm);
  console.log(`[build-mujoco-wasm] Staged mujoco.js and mujoco.wasm in ${path.relative(repoRoot, outDir)}`);
}

await main();

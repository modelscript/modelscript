#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Compiles and runs `packages/std/tests/track2-posix-e2e.ms` via C23 + POSIX target,
// exercising real Linux syscalls (argv, environ, getaddrinfo, posix_spawnp/waitpid,
// readdir, poll, pthread, loopback TCP & HTTP/1.1 GET/POST).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { nativeRoot } from "./run-wasm.mjs";

const compilerWasm = path.join(nativeRoot, "dist", "msc.wasm");
const runWasmScript = path.join(nativeRoot, "tools", "host", "run-wasm.mjs");
const entryRel = "packages/std/tests/track2-posix-e2e.ms";
const tmpRoot = path.join(nativeRoot, "dist", ".posix-e2e-tmp");
const probeDir = path.join(tmpRoot, "files");
const cOutPath = path.join(tmpRoot, "track2_posix_e2e.c");
const binOutPath = path.join(tmpRoot, "track2_posix_e2e");

function pickCCompiler() {
  for (const cc of ["clang", "gcc"]) {
    const probe = spawnSync(cc, ["--version"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) return cc;
  }
  throw new Error("Neither clang nor gcc is available in PATH.");
}

function findUnusedLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

if (!fs.existsSync(compilerWasm)) {
  console.error(`Missing compiler WASM: ${compilerWasm}`);
  process.exit(1);
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
fs.mkdirSync(probeDir, { recursive: true });
fs.writeFileSync(path.join(probeDir, "alpha.txt"), "alpha\n");
fs.writeFileSync(path.join(probeDir, "beta.txt"), "beta\n");

try {
  const port = await findUnusedLoopbackPort();
  if (!port || port <= 0) {
    throw new Error(`Failed to acquire ephemeral loopback port: ${port}`);
  }

  console.log(`[1/3] Compiling ${entryRel} (--emit=c23 --target=posix --shared-memory)...`);
  const relCOut = path.relative(nativeRoot, cOutPath);
  const emitRes = spawnSync(
    process.execPath,
    [runWasmScript, compilerWasm, entryRel, "--emit=c23", "--target=posix", "--shared-memory", "-o", relCOut],
    { cwd: nativeRoot, encoding: "utf8", timeout: 120000, maxBuffer: 32 * 1024 * 1024 },
  );
  if (emitRes.error || emitRes.status !== 0) {
    throw new Error(
      `msc --emit=c23 failed (status=${emitRes.status}):\n${emitRes.stderr || emitRes.stdout || emitRes.error}`,
    );
  }

  const cc = pickCCompiler();
  console.log(`[2/3] Compiling C23 output with ${cc} -std=c23 -O2 -lpthread -lm...`);
  const ccRes = spawnSync(
    cc,
    [
      "-std=c23",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Wno-unused-parameter",
      "-Wno-unused-function",
      "-Wno-unused-variable",
      cOutPath,
      "-lpthread",
      "-lm",
      "-o",
      binOutPath,
    ],
    { cwd: nativeRoot, encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (ccRes.error || ccRes.status !== 0) {
    throw new Error(`${cc} failed (status=${ccRes.status}):\n${ccRes.stderr || ccRes.stdout || ccRes.error}`);
  }

  console.log(`[3/3] Executing native binary (port=${port}, dir=${probeDir})...`);
  const runRes = spawnSync(binOutPath, ["--probe", "hello-posix", probeDir, String(port)], {
    cwd: nativeRoot,
    env: { ...process.env, MS_E2E_ENV: "ok42" },
    encoding: "utf8",
    timeout: 30000,
  });
  if (runRes.stdout) process.stdout.write(runRes.stdout);
  if (runRes.stderr) process.stderr.write(runRes.stderr);
  if (runRes.error) {
    throw new Error(`Native binary failed to run: ${runRes.error.message}`);
  }
  if (runRes.status !== 0) {
    throw new Error(
      `Native binary exited with status ${runRes.status}${runRes.signal ? ` (signal ${runRes.signal})` : ""}`,
    );
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

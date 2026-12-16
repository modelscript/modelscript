// SPDX-License-Identifier: AGPL-3.0-or-later
// Cross-OS cold bootstrap for `@modelscript/compiler` (`npm run bootstrap`).
// Produces `dist/msx.wasm` and the platform `./dist/ms` binary with zero postinstall hacks.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const distDir = path.join(pkgDir, "dist");
const runWasm = path.join(pkgDir, "host", "run-wasm.mjs");
const bootstrapWasm = path.join(distDir, "bootstrap.wasm");
const msxWasm = path.join(distDir, "msx.wasm");
const modelscriptWasm = path.join(distDir, "modelscript.wasm");
const mainMs = path.join(pkgDir, "src", "main.ms");
const mainFullMs = path.join(pkgDir, "src", "main-full.ms");

fs.mkdirSync(distDir, { recursive: true });

if (!fs.existsSync(bootstrapWasm)) {
  console.log("Bootstrapping Tier-0 stage0 -> bootstrap.wasm...");
  execFileSync("node", [path.join(pkgDir, "host", "stage0-prep.mjs")], { cwd: pkgDir, stdio: "inherit" });
  execFileSync("asc", ["dist/stage0/main.ts", "--runtime", "stub", "-O", "-o", "dist/stage1.wasm"], {
    cwd: pkgDir,
    stdio: "inherit",
  });
  execFileSync("node", [runWasm, "dist/stage1.wasm", "stage0/main.ms", "-o", "dist/stage2.wasm"], {
    cwd: pkgDir,
    stdio: "inherit",
  });
  execFileSync("node", [runWasm, "dist/stage2.wasm", "stage0/main.ms", "-o", "dist/stage3.wasm"], {
    cwd: pkgDir,
    stdio: "inherit",
  });
  fs.copyFileSync(path.join(distDir, "stage2.wasm"), bootstrapWasm);
}

console.log("Building unified dist/modelscript.wasm...");
execFileSync("node", [runWasm, bootstrapWasm, mainFullMs, "-o", modelscriptWasm], { cwd: pkgDir, stdio: "inherit" });
fs.copyFileSync(modelscriptWasm, msxWasm);

const outMs = path.join(distDir, "ms");
const outModelscript = path.join(distDir, "modelscript");

if (process.platform === "linux" && process.arch === "x64") {
  const x64Wasm = path.join(distDir, "arch_x86_64.wasm");
  if (!fs.existsSync(x64Wasm)) {
    execFileSync("node", [runWasm, msxWasm, path.join(pkgDir, "backends", "x86_64", "elf64.ms"), "-o", x64Wasm], {
      cwd: pkgDir,
      stdio: "inherit",
    });
  }
  execFileSync("node", [runWasm, x64Wasm, mainFullMs, "-o", outModelscript], { cwd: pkgDir, stdio: "inherit" });
  fs.chmodSync(outModelscript, 0o755);
  fs.copyFileSync(outModelscript, outMs);
  fs.chmodSync(outMs, 0o755);
  console.log(`Bootstrapped unified native Linux x64 binary: ${outModelscript}`);
} else if (process.platform === "linux" && process.arch === "arm64") {
  const armWasm = path.join(distDir, "arch_aarch64_elf64.wasm");
  if (!fs.existsSync(armWasm)) {
    execFileSync("node", [runWasm, msxWasm, path.join(pkgDir, "backends", "aarch64", "elf64.ms"), "-o", armWasm], {
      cwd: pkgDir,
      stdio: "inherit",
    });
  }
  execFileSync("node", [runWasm, armWasm, mainMs, "-o", outMs], { cwd: pkgDir, stdio: "inherit" });
  fs.chmodSync(outMs, 0o755);
  console.log(`Bootstrapped native Linux arm64 binary: ${outMs}`);
} else if (process.platform === "win32" && process.arch === "x64") {
  const peWasm = path.join(distDir, "arch_x86_64_pe64.wasm");
  if (!fs.existsSync(peWasm)) {
    execFileSync("node", [runWasm, msxWasm, path.join(pkgDir, "backends", "x86_64", "pe64.ms"), "-o", peWasm], {
      cwd: pkgDir,
      stdio: "inherit",
    });
  }
  const outExe = path.join(distDir, "ms.exe");
  execFileSync("node", [runWasm, peWasm, mainMs, "-o", outExe], { cwd: pkgDir, stdio: "inherit" });
  console.log(`Bootstrapped native Windows x64 binary: ${outExe}`);
} else {
  // macOS / other platforms: emit a thin WASM runner at dist/ms
  const shim = `#!/usr/bin/env node\nimport { execFileSync } from "node:child_process";\nexecFileSync("node", [${JSON.stringify(runWasm)}, ${JSON.stringify(msxWasm)}, ...process.argv.slice(2)], { stdio: "inherit" });\n`;
  fs.writeFileSync(outMs, shim, { mode: 0o755 });
  console.log(`Bootstrapped WASM launcher (${process.platform}/${process.arch}): ${outMs}`);
}

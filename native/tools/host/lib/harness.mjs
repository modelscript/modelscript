// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared host test & benchmark harness utilities for @modelscript/native.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const nativeRoot = path.resolve(here, "../../..");
export const mscBin = path.join(nativeRoot, "packages/compiler/bin/msc");

export function makeTempDir(prefix) {
  const distDir = path.join(nativeRoot, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  return fs.mkdtempSync(path.join(distDir, `.${prefix}-${process.pid}-`));
}

export function cleanupDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

export function runCommand(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: nativeRoot,
    encoding: "utf8",
    ...opts,
  });
}

export function runMsc(args, opts = {}) {
  const { compilerBin = mscBin, ...spawnOpts } = opts;
  return runCommand(compilerBin, args, spawnOpts);
}

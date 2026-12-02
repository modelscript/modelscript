// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn } from "node:child_process";
import path from "node:path";

const files = process.argv.slice(2);
if (files.length === 0) {
  process.exit(0);
}

const repoRoot = process.cwd();
const eslintBin = path.join(repoRoot, "node_modules", ".bin", process.platform === "win32" ? "eslint.cmd" : "eslint");
const CHUNK_SIZE = 40;
const CONCURRENCY = 4;

/**
 * Derive a workspace grouping key so each ESLint process loads at most one workspace TS project.
 * @param {string} filePath
 * @returns {string}
 */
function getWorkspaceGroup(filePath) {
  const rel = path.relative(repoRoot, path.resolve(repoRoot, filePath)).replace(/\\/g, "/");
  const parts = rel.split("/");
  if ((parts[0] === "languages" || parts[0] === "packages" || parts[0] === "apps") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts[0] === "ee" || parts[0] === "scripts" || parts[0] === "testsuite") {
    return parts[0];
  }
  return "root";
}

/** @type {Map<string, string[]>} */
const groups = new Map();
for (const file of files) {
  const key = getWorkspaceGroup(file);
  let list = groups.get(key);
  if (!list) {
    list = [];
    groups.set(key, list);
  }
  list.push(file);
}

/** @type {string[][]} */
const chunks = [];
for (const [, groupFiles] of groups) {
  for (let i = 0; i < groupFiles.length; i += CHUNK_SIZE) {
    chunks.push(groupFiles.slice(i, i + CHUNK_SIZE));
  }
}

/**
 * Run ESLint on one chunk of files.
 * @param {string[]} chunk
 * @returns {Promise<number>}
 */
function runEslintChunk(chunk) {
  return new Promise((resolve) => {
    const child = spawn(eslintBin, ["--config", "eslint.config.ts", "--no-warn-ignored", ...chunk], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    child.on("error", (err) => {
      console.error(err);
      resolve(1);
    });
    child.on("close", (code) => {
      resolve(code ?? 1);
    });
  });
}

let nextIdx = 0;
let failed = false;

async function worker() {
  while (nextIdx < chunks.length) {
    const idx = nextIdx++;
    const code = await runEslintChunk(chunks[idx]);
    if (code !== 0) {
      failed = true;
    }
  }
}

await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, () => worker()));
process.exit(failed ? 1 : 0);

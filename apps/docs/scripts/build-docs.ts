// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const docsRoot = path.resolve(import.meta.dirname, "..");
const isWin = process.platform === "win32";
const pnpmCmd = isWin ? "pnpm.cmd" : "pnpm";
const publicLspDir = path.join(docsRoot, "docs", "public", "lsp");
const publicEditorDir = path.join(docsRoot, "docs", "public", "assets", "docs-editor");
const publicExamplesDir = path.join(docsRoot, "docs", "public", "data", "examples");
const publicSlmDatasetsDir = path.join(docsRoot, "docs", "public", "assets", "slm-datasets");
const stagedEditorDir = path.join(docsRoot, ".cache", "docs-editor");
const distEditorDir = path.join(docsRoot, "docs", ".vitepress", "dist", "assets", "docs-editor");
const isNxRun = Boolean(process.env.NX_TASK_TARGET_TARGET);

function runCommand(
  label: string,
  cmd: string,
  args: string[],
  envOverrides: Record<string, string> = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: docsRoot,
      stdio: "inherit",
      env: { ...process.env, ...envOverrides },
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`[build-docs] ${label} failed (${signal ? `signal ${signal}` : `exit code ${code}`})`));
      }
    });
  });
}

async function main(): Promise<void> {
  // 1. Generate OG preview images (when not already run by Nx) and clean dev-only public artifacts
  if (!isNxRun) {
    await Promise.all([
      runCommand("gen-og", pnpmCmd, ["exec", "tsx", "scripts/gen-og.ts"]),
      runCommand("gen-blog-og", pnpmCmd, ["exec", "tsx", "scripts/gen-blog-og.ts"]),
    ]);
  }
  fs.rmSync(publicLspDir, { recursive: true, force: true });
  fs.rmSync(publicEditorDir, { recursive: true, force: true });
  fs.rmSync(publicExamplesDir, { recursive: true, force: true });
  fs.rmSync(publicSlmDatasetsDir, { recursive: true, force: true });

  // 2. Validate docs & blog in parallel with building VitePress site (and docs-editor when not already built by Nx)
  const buildTasks: Promise<void>[] = [
    runCommand("check-docs", pnpmCmd, ["exec", "tsx", "scripts/check-docs.ts"]),
    runCommand("check-blog", pnpmCmd, ["exec", "tsx", "scripts/check-blog.ts"]),
    runCommand("vitepress", pnpmCmd, ["exec", "vitepress", "build", "docs"], {
      DOCS_SKIP_BUILD_END: "1",
      NODE_OPTIONS: "--max-old-space-size=8192",
    }),
  ];
  if (!isNxRun || !fs.existsSync(stagedEditorDir)) {
    buildTasks.push(
      runCommand("build:editor", pnpmCmd, ["run", "build:editor"], {
        DOCS_EDITOR_OUT_DIR: stagedEditorDir,
      }),
    );
  }
  await Promise.all(buildTasks);

  // 3. Copy staged editor assets, generate blog RSS/Atom feeds, and stage LSP/WASM assets in parallel
  fs.rmSync(distEditorDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(distEditorDir), { recursive: true });
  fs.cpSync(stagedEditorDir, distEditorDir, { recursive: true });
  await Promise.all([
    runCommand("gen-blog-feeds", pnpmCmd, ["exec", "tsx", "scripts/gen-blog-feeds.ts"]),
    runCommand("stage-lsp-assets", pnpmCmd, ["exec", "tsx", "scripts/stage-lsp-assets.ts", "--dist"]),
  ]);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

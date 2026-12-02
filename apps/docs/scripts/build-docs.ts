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
const stagedEditorDir = path.join(docsRoot, ".cache", `docs-editor-${process.pid}`);
const distEditorDir = path.join(docsRoot, "docs", ".vitepress", "dist", "assets", "docs-editor");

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

function moveOrCopyDir(src: string, dest: string): void {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.cpSync(src, dest, { recursive: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  // 1. Validate docs & blog, generate OG preview images, and clean dev-only public artifacts
  await runCommand("check-docs", pnpmCmd, ["exec", "tsx", "scripts/check-docs.ts"]);
  await runCommand("check-blog", pnpmCmd, ["exec", "tsx", "scripts/check-blog.ts"]);
  await Promise.all([
    runCommand("gen-og", pnpmCmd, ["exec", "tsx", "scripts/gen-og.ts"]),
    runCommand("gen-blog-og", pnpmCmd, ["exec", "tsx", "scripts/gen-blog-og.ts"]),
  ]);
  fs.rmSync(publicLspDir, { recursive: true, force: true });
  fs.rmSync(publicEditorDir, { recursive: true, force: true });
  fs.rmSync(publicExamplesDir, { recursive: true, force: true });
  fs.rmSync(publicSlmDatasetsDir, { recursive: true, force: true });

  try {
    // 2. Build VitePress site and React/Monaco docs-editor bundle in parallel
    await Promise.all([
      runCommand("vitepress", pnpmCmd, ["exec", "vitepress", "build", "docs"], {
        DOCS_SKIP_BUILD_END: "1",
        NODE_OPTIONS: "--max-old-space-size=8192",
      }),
      runCommand("build:editor", pnpmCmd, ["run", "build:editor"], {
        DOCS_EDITOR_OUT_DIR: stagedEditorDir,
      }),
    ]);

    // 3. Generate blog RSS/Atom feeds & social packs, move staged editor assets, and stage LSP/WASM assets
    await runCommand("gen-blog-feeds", pnpmCmd, ["exec", "tsx", "scripts/gen-blog-feeds.ts"]);
    moveOrCopyDir(stagedEditorDir, distEditorDir);
    await runCommand("stage-lsp-assets", pnpmCmd, ["exec", "tsx", "scripts/stage-lsp-assets.ts", "--dist"]);
  } finally {
    fs.rmSync(stagedEditorDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, "..");
const compilerDir = path.resolve(extDir, "..", "..");
const bundleServer = process.argv.includes("--bundle-server");

await esbuild.build({
  entryPoints: [path.join(extDir, "src", "extension.ts")],
  outfile: path.join(extDir, "dist", "extension.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  sourcemap: true,
});

console.log("Built dist/extension.cjs");

if (bundleServer) {
  const serverDir = path.join(extDir, "server");
  const serverHostDir = path.join(serverDir, "host");
  const serverDistDir = path.join(serverDir, "dist");
  fs.mkdirSync(serverHostDir, { recursive: true });
  fs.mkdirSync(serverDistDir, { recursive: true });

  for (const file of ["lsp-stdio.mjs", "lsp-projection.mjs", "query-pool.mjs"]) {
    const src = path.join(compilerDir, "host", file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(serverHostDir, file));
    }
  }

  for (const wasm of ["msx-lsp-tblb.wasm", "msx-lsp.wasm", "dsl_unparser.wasm"]) {
    const src = path.join(compilerDir, "dist", wasm);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(serverDistDir, wasm));
    }
  }

  console.log("Bundled compiler LSP runtime into server/");
}

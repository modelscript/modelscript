// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { runLanguageParserBuild } from "../../scripts/build/build-language-parser.js";

// Ensure formal STL runtime templates referenced by dae/eval.ts exist in as-gen/formal/.
const formalDestDir = path.join(import.meta.dirname, "as-gen/formal");
const formalSrcDir = path.resolve(import.meta.dirname, "../../packages/runtime/src/wasm/formal");
for (const file of ["stl_monitor.ts", "stl_tree.ts"]) {
  const srcPath = path.join(formalSrcDir, file);
  const destPath = path.join(formalDestDir, file);
  if (fs.existsSync(srcPath)) {
    fs.mkdirSync(formalDestDir, { recursive: true });
    fs.copyFileSync(srcPath, destPath);
  }
}

// Stage modularized AssemblyScript flattener submodules into as-gen/flattener/.
const flattenerSrcDir = path.join(import.meta.dirname, "assembly/flattener");
const flattenerDestDir = path.join(import.meta.dirname, "as-gen/flattener");
if (fs.existsSync(flattenerSrcDir)) {
  fs.mkdirSync(flattenerDestDir, { recursive: true });
  const srcFiles = fs.readdirSync(flattenerSrcDir).filter((f) => f.endsWith(".ts"));
  const srcSet = new Set(srcFiles);
  for (const existing of fs.readdirSync(flattenerDestDir)) {
    if (!srcSet.has(existing)) {
      fs.rmSync(path.join(flattenerDestDir, existing), { recursive: true, force: true });
    }
  }
  for (const file of srcFiles) {
    fs.copyFileSync(path.join(flattenerSrcDir, file), path.join(flattenerDestDir, file));
  }
}

runLanguageParserBuild({
  langName: "modelica",
  dir: import.meta.dirname,
  languageModule: "./src/language.js",
  languageExportName: "modelicaLanguage",
  extraWatchFiles: ["assembly/flattener.ts", "assembly/flattener", "assembly/annotation.ts", "src/lints"],
});

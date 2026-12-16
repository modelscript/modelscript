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

// Remove any retired AssemblyScript flattener staging artifacts in as-gen/flattener/.
const retiredFlattenerAsGen = path.join(import.meta.dirname, "as-gen/flattener");
if (fs.existsSync(retiredFlattenerAsGen)) {
  fs.rmSync(retiredFlattenerAsGen, { recursive: true, force: true });
}

// Stage modularized AssemblyScript annotation submodules into as-gen/.
for (const subDirName of ["annotation"]) {
  const subSrcDir = path.join(import.meta.dirname, "assembly", subDirName);
  const subDestDir = path.join(import.meta.dirname, "as-gen", subDirName);
  if (fs.existsSync(subSrcDir)) {
    fs.mkdirSync(subDestDir, { recursive: true });
    const srcFiles = fs.readdirSync(subSrcDir).filter((f) => f.endsWith(".ts"));
    const srcSet = new Set(srcFiles);
    for (const existing of fs.readdirSync(subDestDir)) {
      if (!srcSet.has(existing)) {
        fs.rmSync(path.join(subDestDir, existing), { recursive: true, force: true });
      }
    }
    for (const file of srcFiles) {
      fs.copyFileSync(path.join(subSrcDir, file), path.join(subDestDir, file));
    }
  }
}

runLanguageParserBuild({
  langName: "modelica",
  dir: import.meta.dirname,
  languageModule: "./src/language.js",
  languageExportName: "modelicaLanguage",
  extraWatchFiles: ["assembly/annotation.ts", "assembly/annotation", "src/lints"],
});

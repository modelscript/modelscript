#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Smoke test verifying VS Code extension manifest, grammar, compiled JS, and packaged .vsix archive.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const extRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function assert(cond, msg) {
  if (!cond) throw new Error(`SMOKE FAIL: ${msg}`);
}

// 1. Validate package.json manifest
const pkgPath = path.join(extRoot, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
assert(pkg.name === "modelscript-native", `unexpected pkg.name: ${pkg.name}`);
assert(pkg.main === "./out/extension.js", `unexpected pkg.main: ${pkg.main}`);
assert(pkg.repository && typeof pkg.repository.url === "string", "missing repository metadata");
assert(pkg.license === "AGPL-3.0-or-later", `unexpected license: ${pkg.license}`);
assert(Array.isArray(pkg.keywords) && pkg.keywords.includes("modelscript"), "missing keywords metadata");
assert(pkg.contributes && Array.isArray(pkg.contributes.commands), "missing contributes.commands");
const cmdIds = new Set(pkg.contributes.commands.map((c) => c.command));
assert(cmdIds.has("modelscript.restartLsp"), "missing command modelscript.restartLsp");
assert(cmdIds.has("modelscript.buildCurrentFile"), "missing command modelscript.buildCurrentFile");
assert(cmdIds.has("modelscript.runCurrentTest"), "missing command modelscript.runCurrentTest");
assert(cmdIds.has("modelscript.lintFix"), "missing command modelscript.lintFix");
assert(Array.isArray(pkg.contributes.debuggers), "missing contributes.debuggers");
assert(
  pkg.contributes.debuggers.some((d) => d.type === "modelscript"),
  "missing debugger type 'modelscript'",
);
console.log("PASS [1/4] package.json manifest validated");

// 2. Validate grammar & language configuration JSON
const langCfg = JSON.parse(fs.readFileSync(path.join(extRoot, "language-configuration.json"), "utf8"));
assert(langCfg && typeof langCfg === "object", "invalid language-configuration.json");
const grammarPath = path.join(extRoot, "syntaxes", "modelscript.tmLanguage.json");
const grammar = JSON.parse(fs.readFileSync(grammarPath, "utf8"));
assert(grammar.scopeName === "source.modelscript", `unexpected scopeName: ${grammar.scopeName}`);
console.log("PASS [2/4] grammar and language-configuration JSON validated");

// 3. Validate compiled JS entrypoint
const mainJsPath = path.join(extRoot, "out", "extension.js");
assert(fs.existsSync(mainJsPath), `missing compiled entrypoint: ${mainJsPath}`);
const mainJs = fs.readFileSync(mainJsPath, "utf8");
assert(
  mainJs.includes("activate") && mainJs.includes("deactivate"),
  "extension.js missing activate/deactivate exports",
);
assert(
  mainJs.includes("modelscript.buildCurrentFile"),
  "extension.js missing modelscript.buildCurrentFile registration",
);
assert(mainJs.includes("modelscript.lintFix"), "extension.js missing modelscript.lintFix registration");
assert(mainJs.includes("--dap"), "extension.js missing --dap debugger launch");
assert(mainJs.includes("createFileSystemWatcher"), "extension.js missing file system watcher");
const checkRes = spawnSync(process.execPath, ["--check", mainJsPath], { encoding: "utf8" });
assert(checkRes.status === 0, `node --check failed on extension.js: ${checkRes.stderr}`);
console.log("PASS [3/4] compiled out/extension.js validated");

// 4. Validate packaged .vsix archive structure
const vsixFiles = fs
  .readdirSync(extRoot)
  .filter((f) => f.endsWith(".vsix"))
  .sort();
assert(vsixFiles.length >= 1, `no .vsix archive found in ${extRoot}`);
const vsixPath = path.join(extRoot, vsixFiles[vsixFiles.length - 1]);
const stat = fs.statSync(vsixPath);
assert(stat.size > 1000, `.vsix looks empty/truncated: ${stat.size} bytes`);

const zipListRes = spawnSync(
  "python3",
  ["-c", "import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); print('\\n'.join(z.namelist()))", vsixPath],
  { encoding: "utf8" },
);
assert(zipListRes.status === 0, `failed to inspect .vsix zip archive: ${zipListRes.stderr || zipListRes.error}`);
const entries = new Set((zipListRes.stdout || "").split(/\r?\n/).filter(Boolean));
for (const required of [
  "extension/package.json",
  "extension/out/extension.js",
  "extension/language-configuration.json",
  "extension/syntaxes/modelscript.tmLanguage.json",
]) {
  assert(entries.has(required), `.vsix missing required entry: ${required}`);
}
console.log(`PASS [4/4] packaged ${path.basename(vsixPath)} verified (${entries.size} entries, ${stat.size} bytes)`);
console.log("ALL VSCODE EXTENSION SMOKE TESTS PASSED (4/4)");

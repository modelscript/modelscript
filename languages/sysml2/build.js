// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runLanguageParserBuild } from "../../scripts/build/build-language-parser.js";

runLanguageParserBuild({
  langName: "sysml2",
  dir: import.meta.dirname,
  languageModule: "./src/language.js",
  languageExportName: "sysml2Language",
  extraWatchFiles: ["src/compiler-lints.ts"],
  extraAscFlags: ["--disableWarning", "235"],
});

// KerML & OMG SysML v2 stdlib pre-compiled snapshot check
const kermlPath = path.join(import.meta.dirname, "stdlib", "KerML.sysml");
const sysmlPath = path.join(import.meta.dirname, "stdlib", "SysML.sysml");
const metaPath = path.join(import.meta.dirname, "stdlib", ".meta.json");
const omgDir = path.join(import.meta.dirname, "stdlib", "omg");
const snapshotScript = path.join(import.meta.dirname, "scripts", "generate-kerml-snapshot.ts");
const snapshotTs = path.join(import.meta.dirname, "src-gen", "kerml-snapshot.ts");
const outWasm = path.join(import.meta.dirname, "dist", "parser.tables.bin");
const forceRebuild = process.argv.includes("--force");

function getLatestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return stat.mtimeMs;
  if (!stat.isDirectory()) return 0;
  let latest = stat.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const childMtime = getLatestMtimeMs(path.join(targetPath, entry.name));
    if (childMtime > latest) latest = childMtime;
  }
  return latest;
}

function isSnapshotUpToDate() {
  if (forceRebuild) return false;
  if (!fs.existsSync(snapshotTs)) return false;
  const snapStat = fs.statSync(snapshotTs);
  if (snapStat.size === 0) return false;
  const snapTime = snapStat.mtimeMs;

  if (getLatestMtimeMs(kermlPath) > snapTime) return false;
  if (getLatestMtimeMs(sysmlPath) > snapTime) return false;
  if (getLatestMtimeMs(metaPath) > snapTime) return false;
  if (getLatestMtimeMs(omgDir) > snapTime) return false;
  if (getLatestMtimeMs(snapshotScript) > snapTime) return false;
  if (fs.existsSync(outWasm) && fs.statSync(outWasm).mtimeMs > snapTime) return false;
  return true;
}

if (isSnapshotUpToDate()) {
  console.log("[sysml2] KerML/OMG stdlib snapshot is up to date, skipping snapshot generation.");
} else {
  console.log("[sysml2] Generating KerML/OMG stdlib pre-compiled snapshot...");
  execFileSync("npx", ["tsx", "scripts/generate-kerml-snapshot.ts"], {
    stdio: "inherit",
    cwd: import.meta.dirname,
    shell: process.platform === "win32",
  });
}

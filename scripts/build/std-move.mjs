#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * std-move.mjs — Move std/ modules according to a JSON mapping and rewrite all imports
 * across the repository in one pass (no compatibility stubs).
 *
 * Usage:
 *   node scripts/build/std-move.mjs <mapping.json> [--apply]
 */
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const compilerRoot = path.join(repoRoot, "packages/compiler");
const stdRoot = path.join(compilerRoot, "std");

const mappingArg = process.argv[2];
const apply = process.argv.includes("--apply");
if (!mappingArg) {
  console.error("Usage: node scripts/build/std-move.mjs <mapping.json> [--apply]");
  process.exit(1);
}

const rawMap = JSON.parse(fs.readFileSync(path.resolve(mappingArg), "utf8"));
// Normalize keys/values to absolute paths (both with .ms)
const oldToNewAbs = new Map();
const oldToNewStdRel = [];
for (const [oldRel, newRel] of Object.entries(rawMap)) {
  const oldAbs = path.join(stdRoot, oldRel);
  const newAbs = path.join(stdRoot, newRel);
  if (!fs.existsSync(oldAbs)) {
    console.error(`Missing source file: ${oldAbs}`);
    process.exit(1);
  }
  oldToNewAbs.set(oldAbs, newAbs);
  oldToNewStdRel.push({
    oldNoExt: oldRel.replace(/\.ms$/, ""),
    newNoExt: newRel.replace(/\.ms$/, ""),
  });
}
// Sort longest first to avoid prefix collisions
oldToNewStdRel.sort((a, b) => b.oldNoExt.length - a.oldNoExt.length);

const SKIP_DIRS = new Set(["node_modules", ".git", ".cache", "dist", ".vitepress", "target"]);
const TEXT_EXTS = new Set([".ms", ".mjs", ".ts", ".js", ".json", ".md", ".html"]);

function walkRepo(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkRepo(full, out);
    else if (ent.isFile() && TEXT_EXTS.has(path.extname(ent.name))) out.push(full);
  }
  return out;
}

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

function computeRelSpec(fromFileAbs, toFileAbs, hadMsExt) {
  let rel = toPosix(path.relative(path.dirname(fromFileAbs), toFileAbs));
  if (!rel.startsWith(".")) rel = "./" + rel;
  if (!hadMsExt) rel = rel.replace(/\.ms$/, "");
  return rel;
}

// 1. Rewrite imports in all .ms files (using exact path resolution)
const allFiles = walkRepo(compilerRoot);
// Also scan packages/ and apps/ for any std/ string references
for (const sub of ["packages", "apps", "scripts"]) {
  const subDir = path.join(repoRoot, sub);
  if (sub === "packages") continue; // compilerRoot already walked; check other packages separately
  if (fs.existsSync(subDir)) walkRepo(subDir, allFiles);
}

const IMPORT_RE = /^(\s*import\s+(?:[^"']*?\s+from\s+)?["'])([^"']+)(["'])/gm;

let rewrittenFiles = 0;
let rewrittenImports = 0;

for (const fileAbs of allFiles) {
  const orig = fs.readFileSync(fileAbs, "utf8");
  const isMovedFile = oldToNewAbs.has(fileAbs);
  const newFileAbs = isMovedFile ? oldToNewAbs.get(fileAbs) : fileAbs;
  let updated = orig;
  let count = 0;

  if (fileAbs.endsWith(".ms")) {
    updated = updated.replace(IMPORT_RE, (full, prefix, spec, suffix) => {
      if (!spec.startsWith(".")) return full;
      const hadMsExt = spec.endsWith(".ms");
      const resolvedBase = path.resolve(path.dirname(fileAbs), spec);
      const targetOldAbs = hadMsExt ? resolvedBase : resolvedBase + ".ms";
      const targetNewAbs = oldToNewAbs.get(targetOldAbs) || targetOldAbs;
      if (targetNewAbs === targetOldAbs && !isMovedFile) {
        return full;
      }
      const newSpec = computeRelSpec(newFileAbs, targetNewAbs, hadMsExt);
      if (newSpec === spec) return full;
      count++;
      return prefix + newSpec + suffix;
    });
  } else {
    // .mjs / .ts / .js / .json / .md — rewrite `std/<oldNoExt>` occurrences
    for (const { oldNoExt, newNoExt } of oldToNewStdRel) {
      const re = new RegExp(`std/${oldNoExt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\.ms|["'\`\\s,})]|$)`, "g");
      const next = updated.replace(re, () => {
        count++;
        return `std/${newNoExt}`;
      });
      updated = next;
    }
  }

  if (count > 0 && updated !== orig) {
    rewrittenFiles++;
    rewrittenImports += count;
    if (apply) {
      fs.writeFileSync(fileAbs, updated);
    }
  }
}

// 2. Move files
if (apply) {
  for (const [oldAbs, newAbs] of oldToNewAbs.entries()) {
    fs.mkdirSync(path.dirname(newAbs), { recursive: true });
    fs.renameSync(oldAbs, newAbs);
  }
  // Clean up empty directories under stdRoot
  function removeEmptyDirs(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        const sub = path.join(dir, ent.name);
        removeEmptyDirs(sub);
        if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
      }
    }
  }
  removeEmptyDirs(stdRoot);
}

console.log(`std-move (${apply ? "APPLIED" : "DRY-RUN"}): ${oldToNewAbs.size} files to move, ${rewrittenImports} import(s) across ${rewrittenFiles} file(s)`);

#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * std-inventory.mjs — Generate module, namespace, LOC, and idiom inventory for packages/compiler/std.
 *
 * Usage:
 *   node scripts/lint/std-inventory.mjs [--json|--md]
 */
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const stdRoot = path.join(repoRoot, "packages/compiler/std");

function walkMs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMs(full, out);
    else if (ent.isFile() && ent.name.endsWith(".ms")) out.push(full);
  }
  return out;
}

const files = walkMs(stdRoot).sort();
const byNs = new Map();
const totals = {
  files: 0,
  loc: 0,
  fnCount: 0,
  functionCount: 0,
  structCount: 0,
  enumCount: 0,
  traitCount: 0,
  implCount: 0,
  noGcCount: 0,
  noAllocCount: 0,
  unsafeCount: 0,
};

for (const file of files) {
  const rel = path.relative(stdRoot, file).replace(/\\/g, "/");
  const ns = rel.split("/")[0];
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n").length;

  let entry = byNs.get(ns);
  if (!entry) {
    entry = { ns, files: 0, loc: 0, fn: 0, function: 0 };
    byNs.set(ns, entry);
  }
  entry.files++;
  entry.loc += lines;
  totals.files++;
  totals.loc += lines;

  const fnMatches = text.match(/^(?:export\s+)?fn\s+/gm);
  const funcMatches = text.match(/^(?:export\s+)?function\s+/gm);
  const structMatches = text.match(/^(?:export\s+)?struct\s+/gm);
  const enumMatches = text.match(/^(?:export\s+)?enum\s+/gm);
  const traitMatches = text.match(/^(?:export\s+)?trait\s+/gm);
  const implMatches = text.match(/^\s*impl\s+/gm);
  const noGcMatches = text.match(/@no_gc\b/g);
  const noAllocMatches = text.match(/@no_alloc\b/g);
  const unsafeMatches = text.match(/@unsafe\b/g);

  entry.fn += fnMatches ? fnMatches.length : 0;
  entry.function += funcMatches ? funcMatches.length : 0;

  totals.fnCount += fnMatches ? fnMatches.length : 0;
  totals.functionCount += funcMatches ? funcMatches.length : 0;
  totals.structCount += structMatches ? structMatches.length : 0;
  totals.enumCount += enumMatches ? enumMatches.length : 0;
  totals.traitCount += traitMatches ? traitMatches.length : 0;
  totals.implCount += implMatches ? implMatches.length : 0;
  totals.noGcCount += noGcMatches ? noGcMatches.length : 0;
  totals.noAllocCount += noAllocMatches ? noAllocMatches.length : 0;
  totals.unsafeCount += unsafeMatches ? unsafeMatches.length : 0;
}

const args = new Set(process.argv.slice(2));
const namespaces = [...byNs.values()].sort((a, b) => a.ns.localeCompare(b.ns));

if (args.has("--json")) {
  console.log(JSON.stringify({ totals, namespaces }, null, 2));
} else if (args.has("--md")) {
  console.log(`| Namespace | Files | LOC | \`fn\` | \`function\` |`);
  console.log(`|---|---:|---:|---:|---:|`);
  for (const n of namespaces) {
    console.log(`| \`std/${n.ns}/\` | ${n.files} | ${n.loc} | ${n.fn} | ${n.function} |`);
  }
  console.log(
    `| **Total** | **${totals.files}** | **${totals.loc}** | **${totals.fnCount}** | **${totals.functionCount}** |`,
  );
} else {
  console.log(`std-inventory: ${totals.files} files, ${namespaces.length} namespaces, ${totals.loc} LOC`);
  console.log(
    `  fn: ${totals.fnCount}, function: ${totals.functionCount}, struct: ${totals.structCount}, enum: ${totals.enumCount}, trait: ${totals.traitCount}, impl: ${totals.implCount}`,
  );
  console.log(`  @no_gc: ${totals.noGcCount}, @no_alloc: ${totals.noAllocCount}, @unsafe: ${totals.unsafeCount}`);
}

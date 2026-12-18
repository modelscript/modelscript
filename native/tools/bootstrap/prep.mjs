#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Prepares frozen stage0/*.ms for AssemblyScript (`asc`): copies them to dist/stage0/*.ts,
// rewriting only `fn` -> `function` and `struct` -> `@unmanaged class`.
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..", "..");
const srcDir = path.join(pkgDir, "tools", "bootstrap");
const outDir = path.join(pkgDir, "dist", "tools", "bootstrap");

function toAs(src) {
  return src
    .replace(/(^|\n)([ \t]*(?:export[ \t]+)?(?:declare[ \t]+)?)fn([ \t]+[A-Za-z_])/g, "$1$2function$3")
    .replace(
      /(^|\n)([ \t]*)(?!@unmanaged\b)((?:export[ \t]+)?)(struct[ \t]+[A-Za-z_][A-Za-z0-9_]*)/g,
      (m, nl, indent, exp, st, off, all) => {
        const prevStart = all.lastIndexOf("\n", off - 1);
        const prev = prevStart >= 0 ? all.slice(prevStart + 1, off) : all.slice(0, off);
        if (prev.trim() === "@unmanaged") return m;
        return `${nl}${indent}@unmanaged\n${indent}${exp}class ${st.slice("struct".length).trimStart()}`;
      },
    )
    .replace(/\bsizeof\(([A-Za-z_][A-Za-z0-9_]*)\)/g, "(offsetof<$1>() as i32)");
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
for (const f of fs.readdirSync(srcDir)) {
  if (!f.endsWith(".ms")) continue;
  fs.writeFileSync(path.join(outDir, f.slice(0, -3) + ".ts"), toAs(fs.readFileSync(path.join(srcDir, f), "utf8")));
}
const genSrc = path.join(pkgDir, "packages", "compiler", "gen", "stage0-grammar.ms");
const genOutDir = path.join(pkgDir, "dist", "packages", "compiler", "gen");
fs.mkdirSync(genOutDir, { recursive: true });
fs.writeFileSync(path.join(genOutDir, "stage0-grammar.ts"), toAs(fs.readFileSync(genSrc, "utf8")));

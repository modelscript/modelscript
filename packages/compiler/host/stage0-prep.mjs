#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const srcDir = path.join(pkgDir, "stage0");
const outDir = path.join(pkgDir, "dist", "stage0");

function copyMsAsTs(dir, rel) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const nextRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      copyMsAsTs(full, nextRel);
    } else if (entry.name.endsWith(".ms")) {
      const target = path.join(outDir, nextRel.slice(0, -3) + ".ts");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      let src = fs.readFileSync(full, "utf8");
      // Rewrite standalone `struct Name` / `export struct Name` (not already @unmanaged) to `@unmanaged class`
      src = src.replace(
        /(^|\n)([ \t]*)(?!@unmanaged\b)((?:export[ \t]+)?)(struct[ \t]+[A-Za-z_][A-Za-z0-9_]*)/g,
        (m, nl, indent, exp, st, off, fullStr) => {
          const prevLineStart = fullStr.lastIndexOf("\n", off - 1);
          const prevLine = prevLineStart >= 0 ? fullStr.slice(prevLineStart + 1, off) : fullStr.slice(0, off);
          if (prevLine.trim() === "@unmanaged") return m;
          return `${nl}${indent}@unmanaged\n${indent}${exp}class ${st.slice("struct".length).trimStart()}`;
        },
      );
      fs.writeFileSync(target, src);
    }
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
copyMsAsTs(srcDir, "");

#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Prepares frozen stage0/*.ms for AssemblyScript (`asc`): copies them to dist/stage0/*.ts,
// rewriting only `fn` -> `function` and `struct` -> `@unmanaged class`.
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..", "..");
const srcDir = path.join(pkgDir, "tools", "bootstrap");
const outDir = path.join(pkgDir, "dist", "tools", "bootstrap");

function isIdentChar(ch) {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "$";
}

function rewriteTernaryExpr(inner) {
  let depthParen = 0;
  let depthBrack = 0;
  let depthBrace = 0;
  let ifPos = -1;
  let elsePos = -1;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    const n = inner[i + 1];
    if (c === "/" && n === "/") {
      const nl = inner.indexOf("\n", i + 2);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = inner.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < inner.length) {
        if (inner[i] === "\\") {
          i += 2;
          continue;
        }
        if (inner[i] === c) break;
        i++;
      }
      continue;
    }
    if (c === "(") depthParen++;
    else if (c === ")") depthParen--;
    else if (c === "[") depthBrack++;
    else if (c === "]") depthBrack--;
    else if (c === "{") depthBrace++;
    else if (c === "}") depthBrace--;
    else if (depthParen === 0 && depthBrack === 0 && depthBrace === 0) {
      if (c === ";" || c === ",") return null;
      if (
        ifPos < 0 &&
        c === "i" &&
        inner.startsWith("if", i) &&
        (i === 0 || !isIdentChar(inner[i - 1])) &&
        (i + 2 >= inner.length || !isIdentChar(inner[i + 2]))
      ) {
        ifPos = i;
        i += 1;
      } else if (
        ifPos >= 0 &&
        elsePos < 0 &&
        c === "e" &&
        inner.startsWith("else", i) &&
        (i === 0 || !isIdentChar(inner[i - 1])) &&
        (i + 4 >= inner.length || !isIdentChar(inner[i + 4]))
      ) {
        elsePos = i;
        i += 3;
      }
    }
  }
  if (ifPos > 0 && elsePos > ifPos + 2) {
    const thenPart = rewriteTernaries(inner.slice(0, ifPos)).trim();
    const condPart = rewriteTernaries(inner.slice(ifPos + 2, elsePos)).trim();
    const elsePart = rewriteTernaries(inner.slice(elsePos + 4)).trim();
    if (thenPart && condPart && elsePart) {
      return `${condPart} ? ${thenPart} : ${elsePart}`;
    }
  }
  return null;
}

function rewriteTernaries(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      const nl = src.indexOf("\n", i + 2);
      const end = nl < 0 ? src.length : nl + 1;
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === "/" && n === "*") {
      const close = src.indexOf("*/", i + 2);
      const end = close < 0 ? src.length : close + 2;
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const start = i;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === c) {
          i++;
          break;
        }
        i++;
      }
      out += src.slice(start, i);
      continue;
    }
    if (c === "(") {
      let depth = 1;
      let j = i + 1;
      while (j < src.length && depth > 0) {
        const ch = src[j];
        const nx = src[j + 1];
        if (ch === "/" && nx === "/") {
          const nl = src.indexOf("\n", j + 2);
          j = nl < 0 ? src.length : nl + 1;
          continue;
        }
        if (ch === "/" && nx === "*") {
          const close = src.indexOf("*/", j + 2);
          j = close < 0 ? src.length : close + 2;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          j++;
          while (j < src.length) {
            if (src[j] === "\\") {
              j += 2;
              continue;
            }
            if (src[j] === ch) {
              j++;
              break;
            }
            j++;
          }
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        j++;
      }
      if (depth === 0) {
        const inner = src.slice(i + 1, j - 1);
        const rewritten = rewriteTernaryExpr(inner);
        if (rewritten !== null) {
          out += `(${rewritten})`;
        } else {
          out += `(${rewriteTernaries(inner)})`;
        }
        i = j;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

function toAs(src) {
  return rewriteTernaries(src)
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

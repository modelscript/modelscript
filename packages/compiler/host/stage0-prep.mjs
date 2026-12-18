#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const srcDir = path.join(pkgDir, "stage0");
const outDir = path.join(pkgDir, "dist", "stage0");

// Translate expression-position `if (c) a else b` to `(c ? a : b)` for AssemblyScript (`asc`).
function ifExprToTernary(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  const skipStr = (pos) => {
    const q = src[pos++];
    while (pos < n && src[pos] !== q) {
      if (src[pos] === "\\") pos++;
      pos++;
    }
    return pos + 1;
  };
  const matchParen = (pos) => {
    let d = 0;
    while (pos < n) {
      const ch = src[pos];
      if (ch === '"' || ch === "'") {
        pos = skipStr(pos);
        continue;
      }
      if (ch === "(") d++;
      else if (ch === ")") {
        d--;
        if (d === 0) return pos;
      }
      pos++;
    }
    return -1;
  };
  const isExprPrefix = (pos) => {
    let k = pos - 1;
    while (k >= 0 && (src[k] === " " || src[k] === "\t" || src[k] === "\n")) k--;
    if (k < 0) return false;
    const ch = src[k];
    if ("=(,:+-*/%&|^!~<>?".includes(ch)) return true;
    if (src.slice(Math.max(0, k - 5), k + 1) === "return" && (k < 6 || !/[\w$]/.test(src[k - 6]))) return true;
    if (src.slice(Math.max(0, k - 3), k + 1) === "else" && (k < 4 || !/[\w$]/.test(src[k - 4]))) {
      // Only expression-context `else if (` (i.e. inside an outer if-expr being translated).
      return false;
    }
    return false;
  };
  const findElse = (pos) => {
    let d = 0;
    let nested = 0;
    while (pos < n) {
      const ch = src[pos];
      if (ch === '"' || ch === "'") {
        pos = skipStr(pos);
        continue;
      }
      if (ch === "/" && src[pos + 1] === "/") {
        while (pos < n && src[pos] !== "\n") pos++;
        continue;
      }
      if (ch === "(" || ch === "[") d++;
      else if (ch === ")" || ch === "]") {
        if (d === 0) return -1;
        d--;
      } else if (
        d === 0 &&
        src.slice(pos, pos + 2) === "if" &&
        (pos === 0 || !/[\w$]/.test(src[pos - 1])) &&
        !/[\w$]/.test(src[pos + 2] || "")
      ) {
        nested++;
      } else if (
        d === 0 &&
        src.slice(pos, pos + 4) === "else" &&
        (pos === 0 || !/[\w$]/.test(src[pos - 1])) &&
        !/[\w$]/.test(src[pos + 4] || "")
      ) {
        if (nested === 0) return pos;
        nested--;
        pos += 3;
      }
      pos++;
    }
    return -1;
  };
  const findExprEnd = (pos) => {
    let d = 0;
    let nested = 0;
    while (pos < n) {
      const ch = src[pos];
      if (ch === '"' || ch === "'") {
        pos = skipStr(pos);
        continue;
      }
      if (ch === "/" && src[pos + 1] === "/") return pos;
      if (ch === "(" || ch === "[") d++;
      else if (ch === ")" || ch === "]") {
        if (d === 0) return pos;
        d--;
      } else if (d === 0) {
        if (
          src.slice(pos, pos + 2) === "if" &&
          (pos === 0 || !/[\w$]/.test(src[pos - 1])) &&
          !/[\w$]/.test(src[pos + 2] || "")
        ) {
          nested++;
        } else if (
          src.slice(pos, pos + 4) === "else" &&
          (pos === 0 || !/[\w$]/.test(src[pos - 1])) &&
          !/[\w$]/.test(src[pos + 4] || "")
        ) {
          if (nested === 0) return pos;
          nested--;
          pos += 3;
        } else if (";,}\n".includes(ch)) {
          return pos;
        }
      }
      pos++;
    }
    return pos;
  };
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const e = skipStr(i);
      out += src.slice(i, e);
      i = e;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const e = src.indexOf("\n", i);
      const end = e < 0 ? n : e;
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (src.slice(i, i + 2) === "if" && (i === 0 || !/[\w$]/.test(src[i - 1])) && isExprPrefix(i)) {
      let j = i + 2;
      while (j < n && (src[j] === " " || src[j] === "\t")) j++;
      if (src[j] === "(") {
        const rp = matchParen(j);
        let afterRp = rp + 1;
        while (afterRp < n && /\s/.test(src[afterRp])) afterRp++;
        const el = rp >= 0 && src[afterRp] !== "{" ? findElse(rp + 1) : -1;
        if (el >= 0) {
          const cond = ifExprToTernary(src.slice(j + 1, rp).trim());
          const thenPart = ifExprToTernary(src.slice(rp + 1, el).trim());
          const ee = findExprEnd(el + 4);
          const elsePart = ifExprToTernary(src.slice(el + 4, ee).trim());
          out += `(${cond} ? ${thenPart} : ${elsePart})`;
          i = ee;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

// Translate Python-style `a if c else b` to `(c ? a : b)` for AssemblyScript (`asc`).
function pyCondToTernary(src) {
  const n = src.length;
  const skipStr = (pos) => {
    const q = src[pos++];
    while (pos < n && src[pos] !== q) {
      if (src[pos] === "\\") pos++;
      pos++;
    }
    return pos + 1;
  };
  const isIdChar = (ch) => ch !== undefined && /[\w$]/.test(ch);
  const scanExpr = (pos) => {
    let p = pos;
    let dParen = 0,
      dBrack = 0,
      dBrace = 0;
    let ifPos = -1;
    while (p < n) {
      const ch = src[p];
      if (ch === '"' || ch === "'") {
        p = skipStr(p);
        continue;
      }
      if (ch === "/" && src[p + 1] === "/") {
        while (p < n && src[p] !== "\n") p++;
        continue;
      }
      if (ch === "(") dParen++;
      else if (ch === ")") {
        if (dParen === 0 && dBrack === 0 && dBrace === 0) break;
        dParen--;
      } else if (ch === "[") dBrack++;
      else if (ch === "]") {
        if (dParen === 0 && dBrack === 0 && dBrace === 0) break;
        dBrack--;
      } else if (ch === "{") {
        if (dParen === 0 && dBrack === 0 && dBrace === 0) return null;
        dBrace++;
      } else if (ch === "}") {
        if (dParen === 0 && dBrack === 0 && dBrace === 0) break;
        dBrace--;
      } else if (dParen === 0 && dBrack === 0 && dBrace === 0) {
        if (ch === ";" || ch === ",") break;
        if (ifPos < 0 && src.slice(p, p + 2) === "if" && !isIdChar(src[p - 1]) && !isIdChar(src[p + 2])) {
          ifPos = p;
          p += 2;
          continue;
        }
      }
      p++;
    }
    if (ifPos < 0 || !src.slice(pos, ifPos).trim()) return null;
    // Find matching `else` at depth 0
    let q = ifPos + 2;
    let dp = 0,
      db = 0,
      dc = 0,
      nested = 0,
      elsePos = -1;
    while (q < n) {
      const ch = src[q];
      if (ch === '"' || ch === "'") {
        q = skipStr(q);
        continue;
      }
      if (ch === "/" && src[q + 1] === "/") {
        while (q < n && src[q] !== "\n") q++;
        continue;
      }
      if (ch === "(") dp++;
      else if (ch === ")") {
        if (dp === 0 && db === 0 && dc === 0) break;
        dp--;
      } else if (ch === "[") db++;
      else if (ch === "]") {
        if (dp === 0 && db === 0 && dc === 0) break;
        db--;
      } else if (ch === "{") {
        if (dp === 0 && db === 0 && dc === 0) break;
        dc++;
      } else if (ch === "}") {
        if (dp === 0 && db === 0 && dc === 0) break;
        dc--;
      } else if (dp === 0 && db === 0 && dc === 0) {
        if (ch === ";" || ch === ",") break;
        if (src.slice(q, q + 2) === "if" && !isIdChar(src[q - 1]) && !isIdChar(src[q + 2])) {
          nested++;
          q += 2;
          continue;
        }
        if (src.slice(q, q + 4) === "else" && !isIdChar(src[q - 1]) && !isIdChar(src[q + 4])) {
          if (nested === 0) {
            elsePos = q;
            break;
          }
          nested--;
          q += 4;
          continue;
        }
      }
      q++;
    }
    if (elsePos < 0) return null;
    // Find end of elsePart
    let r = elsePos + 4;
    dp = 0;
    db = 0;
    dc = 0;
    while (r < n) {
      const ch = src[r];
      if (ch === '"' || ch === "'") {
        r = skipStr(r);
        continue;
      }
      if (ch === "/" && src[r + 1] === "/") {
        while (r < n && src[r] !== "\n") r++;
        continue;
      }
      if (ch === "(") dp++;
      else if (ch === ")") {
        if (dp === 0 && db === 0 && dc === 0) break;
        dp--;
      } else if (ch === "[") db++;
      else if (ch === "]") {
        if (dp === 0 && db === 0 && dc === 0) break;
        db--;
      } else if (ch === "{") {
        if (dp === 0 && db === 0 && dc === 0) break;
        dc++;
      } else if (ch === "}") {
        if (dp === 0 && db === 0 && dc === 0) break;
        dc--;
      } else if (dp === 0 && db === 0 && dc === 0 && (ch === ";" || ch === ",")) break;
      r++;
    }
    const thenStr = pyCondToTernary(src.slice(pos, ifPos).trim());
    const condStr = pyCondToTernary(src.slice(ifPos + 2, elsePos).trim());
    const elseStr = pyCondToTernary(src.slice(elsePos + 4, r).trim());
    return { end: r, text: `(${condStr} ? ${thenStr} : ${elseStr})` };
  };

  let out = "";
  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const e = skipStr(i);
      out += src.slice(i, e);
      i = e;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const e = src.indexOf("\n", i);
      const end = e < 0 ? n : e;
      out += src.slice(i, end);
      i = end;
      continue;
    }
    let startExpr = -1;
    if (ch === "=" && src[i + 1] !== "=" && src[i + 1] !== ">" && !["=", "!", "<", ">"].includes(src[i - 1])) {
      out += ch;
      i++;
      startExpr = i;
    } else if (ch === "," || ch === "(" || ch === "?") {
      out += ch;
      i++;
      startExpr = i;
    } else if (src.slice(i, i + 6) === "return" && !isIdChar(src[i - 1]) && !isIdChar(src[i + 6])) {
      out += "return";
      i += 6;
      startExpr = i;
    }
    if (startExpr >= 0) {
      let ws = startExpr;
      while (ws < n && (src[ws] === " " || src[ws] === "\t" || src[ws] === "\n")) ws++;
      const res = scanExpr(ws);
      if (res) {
        out += src.slice(startExpr, ws) + res.text;
        i = res.end;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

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
      // Rewrite `fn name(` (and `export/declare fn`) to `function name(` for AssemblyScript
      src = src.replace(/(^|\n)([ \t]*(?:export[ \t]+)?(?:declare[ \t]+)?)fn([ \t]+[A-Za-z_])/g, "$1$2function$3");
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
      src = ifExprToTernary(src);
      src = pyCondToTernary(src);
      fs.writeFileSync(target, src);
    }
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
copyMsAsTs(srcDir, "");

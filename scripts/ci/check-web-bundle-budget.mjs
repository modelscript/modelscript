#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");

const DIST_DIR = path.resolve(REPO_ROOT, process.argv[2] || "apps/web/dist");
const INDEX_HTML_PATH = path.join(DIST_DIR, "index.html");
const MAX_ENTRY_GZIP_BYTES = 500 * 1024;
const FORBIDDEN_ENTRY_CHUNKS = ["vendor-cad", "vendor-mermaid", "vendor-compiler", "vendor-charts", "constants"];

function isIdentChar(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "$";
}

/**
 * Extracts static ES module import/re-export specifiers from a JS file without
 * matching string literals, comments, or dynamic `import(...)` expressions.
 */
function extractStaticEsImports(source) {
  const specifiers = [];
  const len = source.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  const templateBraceStack = [];

  const skipWhitespaceAndComments = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
      } else if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") i++;
      } else if (ch === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
        i += 2;
      } else {
        break;
      }
    }
  };

  const readStringLiteral = () => {
    const quote = source[i];
    if (quote !== '"' && quote !== "'") return null;
    i++;
    let value = "";
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        if (i + 1 < len) {
          value += source[i + 1];
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === quote) {
        i++;
        return value;
      }
      value += ch;
      i++;
    }
    return value;
  };

  const skipTemplateBody = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i++;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        i += 2;
        templateBraceStack.push(braceDepth);
        braceDepth++;
        return;
      }
      i++;
    }
  };

  const matchKeywordAt = (pos, kw) => {
    if (!source.startsWith(kw, pos)) return false;
    const prev = pos > 0 ? source[pos - 1] : "";
    const next = pos + kw.length < len ? source[pos + kw.length] : "";
    return (!prev || !isIdentChar(prev)) && (!next || !isIdentChar(next));
  };

  while (i < len) {
    const ch = source[i];

    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      readStringLiteral();
      continue;
    }
    if (ch === "`") {
      i++;
      skipTemplateBody();
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        i++;
        skipTemplateBody();
        continue;
      }
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i++;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0) {
      if (matchKeywordAt(i, "import")) {
        i += 6;
        skipWhitespaceAndComments();
        if (source[i] === "(" || source[i] === ".") {
          continue;
        }
        if (source[i] === '"' || source[i] === "'") {
          const spec = readStringLiteral();
          if (spec) specifiers.push(spec);
          continue;
        }
        let clauseBraceDepth = 0;
        while (i < len) {
          const c = source[i];
          if (c === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) {
            skipWhitespaceAndComments();
            continue;
          }
          if (c === '"' || c === "'") {
            readStringLiteral();
            continue;
          }
          if (c === "{") {
            clauseBraceDepth++;
            i++;
            continue;
          }
          if (c === "}") {
            clauseBraceDepth = Math.max(0, clauseBraceDepth - 1);
            i++;
            continue;
          }
          if (c === ";" || (c === "\n" && clauseBraceDepth === 0)) {
            break;
          }
          if (clauseBraceDepth === 0 && matchKeywordAt(i, "from")) {
            i += 4;
            skipWhitespaceAndComments();
            const spec = readStringLiteral();
            if (spec) specifiers.push(spec);
            break;
          }
          i++;
        }
        continue;
      }

      if (matchKeywordAt(i, "export")) {
        i += 6;
        skipWhitespaceAndComments();
        if (source[i] === "{" || source[i] === "*") {
          let clauseBraceDepth = 0;
          while (i < len) {
            const c = source[i];
            if (c === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) {
              skipWhitespaceAndComments();
              continue;
            }
            if (c === '"' || c === "'") {
              readStringLiteral();
              continue;
            }
            if (c === "{") {
              clauseBraceDepth++;
              i++;
              continue;
            }
            if (c === "}") {
              clauseBraceDepth = Math.max(0, clauseBraceDepth - 1);
              i++;
              continue;
            }
            if (c === ";" || (c === "\n" && clauseBraceDepth === 0)) {
              break;
            }
            if (clauseBraceDepth === 0 && matchKeywordAt(i, "from")) {
              i += 4;
              skipWhitespaceAndComments();
              const spec = readStringLiteral();
              if (spec) specifiers.push(spec);
              break;
            }
            i++;
          }
        }
        continue;
      }
    }

    i++;
  }

  return specifiers;
}

function parseEntryAssetsFromHtml(html) {
  const entryScripts = [];
  const modulePreloads = [];

  for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = match[1] || "";
    if (!/\btype\s*=\s*["']module["']/i.test(attrs)) continue;
    const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (srcMatch?.[1]) {
      entryScripts.push(srcMatch[1]);
    }
  }

  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = match[1] || "";
    if (!/\brel\s*=\s*["']modulepreload["']/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (hrefMatch?.[1]) {
      modulePreloads.push(hrefMatch[1]);
    }
  }

  return { entryScripts, modulePreloads };
}

function resolveDistAssetPath(fromFile, specifier) {
  const clean = specifier.split(/[?#]/)[0] || "";
  if (!clean) return null;
  if (clean.startsWith("/")) {
    return path.resolve(DIST_DIR, clean.slice(1));
  }
  if (clean.startsWith("./") || clean.startsWith("../")) {
    return path.resolve(path.dirname(fromFile), clean);
  }
  return null;
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

function matchesForbiddenChunk(filePath) {
  const base = path.basename(filePath);
  for (const forbidden of FORBIDDEN_ENTRY_CHUNKS) {
    if (base === `${forbidden}.js` || base.startsWith(`${forbidden}-`)) {
      return forbidden;
    }
  }
  return null;
}

/**
 * Traverses the static ES module import graph starting from `seedFiles` and
 * returns chunk size metrics sorted descending by gzipped size.
 */
function collectStaticGraph(seedFiles) {
  const queue = [...seedFiles];
  const visited = new Set();
  const chunks = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    if (!current.startsWith(DIST_DIR + path.sep)) continue;
    if (!fs.existsSync(current) || !fs.statSync(current).isFile()) {
      console.error(`[bundle-budget] Missing static chunk on disk: ${path.relative(DIST_DIR, current)}`);
      process.exit(1);
    }
    visited.add(current);

    const raw = fs.readFileSync(current);
    const gzipped = gzipSync(raw, { level: 9 });
    chunks.push({
      relPath: path.relative(DIST_DIR, current).replace(/\\/g, "/"),
      absPath: current,
      rawBytes: raw.length,
      gzipBytes: gzipped.length,
    });

    const source = raw.toString("utf-8");
    for (const spec of extractStaticEsImports(source)) {
      const target = resolveDistAssetPath(current, spec);
      if (target && !visited.has(target)) {
        queue.push(target);
      }
    }
  }

  chunks.sort((a, b) => b.gzipBytes - a.gzipBytes);
  return chunks;
}

function findBuiltRouteChunk(prefix) {
  const assetsDir = path.join(DIST_DIR, "assets");
  if (!fs.existsSync(assetsDir)) return null;
  const match = fs
    .readdirSync(assetsDir)
    .filter((name) => name.startsWith(`${prefix}-`) && name.endsWith(".js"))
    .sort()[0];
  return match ? path.join(assetsDir, match) : null;
}

function reportRouteStaticGraph(routePath, chunkPrefix, entrySeedFiles, entryVisitedSet) {
  const routeEntry = findBuiltRouteChunk(chunkPrefix);
  if (!routeEntry) {
    console.log(`\n[bundle-budget] Route ${routePath}: ${chunkPrefix}-*.js not found under dist/assets.`);
    return;
  }

  const routeOnlyChunks = collectStaticGraph([routeEntry]).filter((c) => !entryVisitedSet.has(c.absPath));
  const coldLoadChunks = collectStaticGraph([...entrySeedFiles, routeEntry]);

  const routeOnlyRaw = routeOnlyChunks.reduce((sum, c) => sum + c.rawBytes, 0);
  const routeOnlyGzip = routeOnlyChunks.reduce((sum, c) => sum + c.gzipBytes, 0);
  const coldLoadRaw = coldLoadChunks.reduce((sum, c) => sum + c.rawBytes, 0);
  const coldLoadGzip = coldLoadChunks.reduce((sum, c) => sum + c.gzipBytes, 0);

  console.log(`\n[bundle-budget] Route ${routePath} (${path.relative(DIST_DIR, routeEntry).replace(/\\/g, "/")}):`);
  console.log(
    `  Route-only static graph (${routeOnlyChunks.length} chunks): raw=${formatKb(routeOnlyRaw)}, gzip=${formatKb(routeOnlyGzip)}`,
  );
  console.log(
    `  Total cold-load static graph (${coldLoadChunks.length} chunks): raw=${formatKb(coldLoadRaw)}, gzip=${formatKb(coldLoadGzip)}`,
  );
  for (const chunk of routeOnlyChunks.slice(0, 10)) {
    console.log(
      `    - ${chunk.relPath.padEnd(44)} raw=${formatKb(chunk.rawBytes).padStart(10)}  gzip=${formatKb(chunk.gzipBytes).padStart(10)}`,
    );
  }
  if (routeOnlyChunks.length > 10) {
    console.log(`    ... and ${routeOnlyChunks.length - 10} more route chunks`);
  }
}

function main() {
  if (!fs.existsSync(INDEX_HTML_PATH)) {
    console.error(`[bundle-budget] Missing built HTML entry: ${INDEX_HTML_PATH}`);
    process.exit(1);
  }

  const html = fs.readFileSync(INDEX_HTML_PATH, "utf-8");
  const { entryScripts, modulePreloads } = parseEntryAssetsFromHtml(html);

  if (entryScripts.length === 0) {
    console.error(`[bundle-budget] No <script type="module" src="..."> entry found in ${INDEX_HTML_PATH}`);
    process.exit(1);
  }

  const entrySeedFiles = [];
  for (const assetUrl of [...entryScripts, ...modulePreloads]) {
    const resolved = resolveDistAssetPath(INDEX_HTML_PATH, assetUrl);
    if (resolved) entrySeedFiles.push(resolved);
  }

  const entries = collectStaticGraph(entrySeedFiles);
  const entryVisitedSet = new Set(entries.map((e) => e.absPath));

  let totalRaw = 0;
  let totalGzip = 0;
  const forbiddenHits = [];

  console.log(
    `\n[bundle-budget] Static entry JS graph (${entries.length} chunks) from ${path.relative(REPO_ROOT, INDEX_HTML_PATH)}:`,
  );
  for (const entry of entries) {
    totalRaw += entry.rawBytes;
    totalGzip += entry.gzipBytes;
    const hit = matchesForbiddenChunk(entry.absPath);
    if (hit) {
      forbiddenHits.push({ chunk: entry.relPath, forbidden: hit });
    }
    console.log(
      `  - ${entry.relPath.padEnd(44)} raw=${formatKb(entry.rawBytes).padStart(10)}  gzip=${formatKb(entry.gzipBytes).padStart(10)}`,
    );
  }
  console.log(
    `[bundle-budget] TOTAL static entry JS: raw=${formatKb(totalRaw)}, gzip=${formatKb(totalGzip)} (budget <= ${formatKb(MAX_ENTRY_GZIP_BYTES)})`,
  );

  reportRouteStaticGraph("/editor", "ModelScriptEditorPage", entrySeedFiles, entryVisitedSet);
  reportRouteStaticGraph("/embed/editor", "EmbedModelScriptEditorPage", entrySeedFiles, entryVisitedSet);

  let failed = false;
  if (forbiddenHits.length > 0) {
    failed = true;
    for (const { chunk, forbidden } of forbiddenHits) {
      console.error(
        `[bundle-budget] FAIL: Forbidden lazy chunk '${forbidden}' leaked into static entry graph: ${chunk}`,
      );
    }
  }

  if (totalGzip > MAX_ENTRY_GZIP_BYTES) {
    failed = true;
    console.error(
      `[bundle-budget] FAIL: Total static entry JS gzip (${formatKb(totalGzip)}) exceeds budget (${formatKb(MAX_ENTRY_GZIP_BYTES)})`,
    );
  }

  if (failed) {
    process.exit(1);
  }

  console.log("\n[bundle-budget] PASS: Entry JS gzip budget and lazy-chunk isolation checks passed.");
}

main();

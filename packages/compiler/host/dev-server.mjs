#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight local dev server for `msx dev` (Monaco + WASM LSP Web Worker + Real DSL Compiler Playground).
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const uiDir = path.join(pkgDir, "host", "dev-ui");
const distDir = path.join(pkgDir, "dist");
const monacoDir = path.resolve(pkgDir, "../../node_modules/monaco-editor/min/vs");

let port = 4173;
for (const a of process.argv.slice(2)) {
  if (a.startsWith("--port=")) port = parseInt(a.slice(7), 10) || 4173;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".ms": "text/plain; charset=utf-8",
  ".msx": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

function listMsFiles() {
  const out = [];
  const walk = (relDir, depth) => {
    const dir = path.join(pkgDir, relDir);
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory() && depth < 2) {
        walk(`${relDir}/${ent.name}`, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".ms")) {
        out.push(`${relDir}/${ent.name}`);
      }
    }
  };
  for (const sub of ["stage0", "dsl", "src", "std"]) {
    walk(sub, 0);
  }
  return out;
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/api/pkg-files") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(listMsFiles()));
    return;
  }

  let filePath = null;
  if (urlPath === "/" || urlPath === "/index.html") {
    filePath = path.join(uiDir, "index.html");
  } else if (urlPath === "/msx-demo.html") {
    filePath = path.join(uiDir, "msx-demo.html");
  } else if (urlPath === "/lsp-worker.js") {
    filePath = path.join(uiDir, "lsp-worker.js");
  } else if (urlPath === "/host/msx-browser.mjs") {
    filePath = path.join(pkgDir, "host", "msx-browser.mjs");
  } else if (urlPath.startsWith("/dist/") && !urlPath.includes("..")) {
    filePath = path.join(distDir, path.basename(urlPath));
  } else if (urlPath.startsWith("/monaco/") && !urlPath.includes("..")) {
    const rel = urlPath.slice(8);
    const resolved = path.resolve(monacoDir, rel);
    if (resolved.startsWith(monacoDir + path.sep)) filePath = resolved;
  } else if (urlPath.startsWith("/pkg/") && !urlPath.includes("..")) {
    const rel = urlPath.slice(5);
    if (/^(stage0|dsl|src|std)(\/[a-zA-Z0-9_.-]+)+\.ms$/.test(rel)) {
      filePath = path.join(pkgDir, rel);
    }
  }

  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`ModelScript Dev & DSL Playground running at http://127.0.0.1:${port}`);
});

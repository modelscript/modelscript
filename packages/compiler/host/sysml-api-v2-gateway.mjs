#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// OMG Systems Modeling API v2 REST Client & Local Dev/Test Server Gateway.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host", "run-wasm.mjs");
const defaultCliWasm = path.join(pkgDir, "dist", "sysml2_cli.wasm");

function normalizeBaseUrl(url) {
  if (!url) throw new Error("Missing --url for SysML v2 API gateway");
  return String(url).replace(/\/+$/, "");
}

function ensureCliWasm(cliWasmPath) {
  const resolved = cliWasmPath ? path.resolve(cliWasmPath) : defaultCliWasm;
  if (!fs.existsSync(resolved)) {
    const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
    const cliSrc = path.join(pkgDir, "languages", "sysml2", "cli.ms");
    if (!fs.existsSync(msxWasm) || !fs.existsSync(cliSrc)) {
      throw new Error(`SysML2 CLI WASM not found: ${resolved}`);
    }
    execFileSync("node", [runWasm, msxWasm, cliSrc, "-o", resolved], { stdio: "inherit" });
  }
  return resolved;
}

export async function pushCommit({ filePath, url, projectId = "sysml2-project", cliWasmPath } = {}) {
  if (!filePath) throw new Error("pushCommit requires filePath");
  const absFile = path.resolve(filePath);
  if (!fs.existsSync(absFile)) {
    throw new Error(`SysML file not found: ${absFile}`);
  }
  const baseUrl = normalizeBaseUrl(url);
  const wasmPath = ensureCliWasm(cliWasmPath);
  const stdout = execFileSync("node", [runWasm, wasmPath, "kpar", absFile, "--api-v2", String(projectId)], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const commitPayload = JSON.parse(stdout);
  const endpoint = `${baseUrl}/projects/${encodeURIComponent(projectId)}/commits`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(commitPayload),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`OMG API v2 POST ${endpoint} failed (${res.status}): ${errText}`);
  }
  return await res.json();
}

export async function pullElements({ url, projectId = "sysml2-project", commitId } = {}) {
  const baseUrl = normalizeBaseUrl(url);
  const encProject = encodeURIComponent(projectId);
  let targetCommit = commitId;
  if (!targetCommit) {
    const latestUrl = `${baseUrl}/projects/${encProject}/commits/latest/elements`;
    const latestRes = await fetch(latestUrl, { headers: { Accept: "application/json" } });
    if (latestRes.ok) {
      const data = await latestRes.json();
      return Array.isArray(data) ? data : (data?.elements ?? []);
    }
    const commitsUrl = `${baseUrl}/projects/${encProject}/commits`;
    const commitsRes = await fetch(commitsUrl, { headers: { Accept: "application/json" } });
    if (!commitsRes.ok) {
      const errText = await commitsRes.text().catch(() => "");
      throw new Error(`OMG API v2 GET ${commitsUrl} failed (${commitsRes.status}): ${errText}`);
    }
    const commits = await commitsRes.json();
    if (!Array.isArray(commits) || commits.length === 0) return [];
    const last = commits[commits.length - 1];
    targetCommit = last?.["@id"] || last?.id;
    if (!targetCommit) return [];
  }
  const elementsUrl = `${baseUrl}/projects/${encProject}/commits/${encodeURIComponent(targetCommit)}/elements`;
  const res = await fetch(elementsUrl, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`OMG API v2 GET ${elementsUrl} failed (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return Array.isArray(data) ? data : (data?.elements ?? []);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export async function startLocalApiV2Server({ port = 0, host = "127.0.0.1" } = {}) {
  const projects = new Map(); // projectId -> Array<{ commit, elements }>

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept",
      });
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || host}`);
    const pathname = reqUrl.pathname;

    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, { status: "ok", api: "sysml-v2" });
      return;
    }

    if (req.method === "GET" && pathname === "/projects") {
      const list = Array.from(projects.keys()).map((id) => ({ "@type": "Project", "@id": id, name: id }));
      sendJson(res, 200, list);
      return;
    }

    const commitsMatch = pathname.match(/^\/projects\/([^/]+)\/commits\/?$/);
    if (commitsMatch) {
      const projectId = decodeURIComponent(commitsMatch[1]);
      if (req.method === "POST") {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: `Invalid JSON body: ${err.message}` });
          return;
        }
        const commitId = body?.["@id"] || randomUUID();
        const changes = Array.isArray(body?.change) ? body.change : [];
        const elements = [];
        for (const ch of changes) {
          if (ch && typeof ch === "object") {
            elements.push(ch.payload ?? ch);
          }
        }
        const commitRecord = {
          "@type": "Commit",
          "@id": commitId,
          owningProject: { "@id": projectId },
          created: new Date().toISOString(),
          description: body?.description ?? "SysML v2 model commit",
          change: changes,
        };
        if (!projects.has(projectId)) projects.set(projectId, []);
        projects.get(projectId).push({ commit: commitRecord, elements });
        sendJson(res, 201, commitRecord);
        return;
      }
      if (req.method === "GET") {
        const list = projects.get(projectId) || [];
        sendJson(
          res,
          200,
          list.map((e) => e.commit),
        );
        return;
      }
    }

    const elementsMatch = pathname.match(/^\/projects\/([^/]+)\/commits\/([^/]+)\/elements\/?$/);
    if (elementsMatch && req.method === "GET") {
      const projectId = decodeURIComponent(elementsMatch[1]);
      const commitId = decodeURIComponent(elementsMatch[2]);
      const list = projects.get(projectId);
      if (!list || list.length === 0) {
        sendJson(res, 404, { error: `Project or commits not found: ${projectId}` });
        return;
      }
      const entry = commitId === "latest" ? list[list.length - 1] : list.find((e) => e.commit["@id"] === commitId);
      if (!entry) {
        sendJson(res, 404, { error: `Commit not found: ${commitId}` });
        return;
      }
      sendJson(res, 200, entry.elements);
      return;
    }

    sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    server,
    port: actualPort,
    url: baseUrl,
    close: () =>
      new Promise((resolve, reject) => {
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function parseCliArgs(argv) {
  const cmd = argv[0] || "";
  let positional = null;
  let url = process.env.SYSML_API_V2_URL || "";
  let projectId = "sysml2-project";
  let commitId = "";
  let outFile = "";
  let port = 8090;
  let cliWasmPath = "";

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--url=")) url = a.slice("--url=".length);
    else if (a === "--url" && i + 1 < argv.length) url = argv[++i];
    else if (a.startsWith("--project=")) projectId = a.slice("--project=".length);
    else if ((a === "--project" || a === "-p") && i + 1 < argv.length) projectId = argv[++i];
    else if (a.startsWith("--commit=")) commitId = a.slice("--commit=".length);
    else if ((a === "--commit" || a === "-c") && i + 1 < argv.length) commitId = argv[++i];
    else if (a.startsWith("--out=")) outFile = a.slice("--out=".length);
    else if (a === "-o" && i + 1 < argv.length) outFile = argv[++i];
    else if (a.startsWith("--port=")) port = Number(a.slice("--port=".length));
    else if (a === "--port" && i + 1 < argv.length) port = Number(argv[++i]);
    else if (a.startsWith("--cli-wasm=")) cliWasmPath = a.slice("--cli-wasm=".length);
    else if (!a.startsWith("-") && !positional) positional = a;
  }

  return { cmd, positional, url, projectId, commitId, outFile, port, cliWasmPath };
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.cmd === "push") {
    if (!opts.positional || !opts.url) {
      console.error("Usage: sysml-sync push <file.sysml> --url=<baseUrl> [--project=<id>]");
      process.exit(1);
    }
    const created = await pushCommit({
      filePath: opts.positional,
      url: opts.url,
      projectId: opts.projectId,
      cliWasmPath: opts.cliWasmPath || undefined,
    });
    console.log(JSON.stringify(created, null, 2));
    return;
  }

  if (opts.cmd === "pull") {
    if (!opts.url) {
      console.error("Usage: sysml-sync pull --url=<baseUrl> [--project=<id>] [--commit=<id>] [-o <out.json>]");
      process.exit(1);
    }
    const elements = await pullElements({
      url: opts.url,
      projectId: opts.projectId,
      commitId: opts.commitId || undefined,
    });
    const outText = JSON.stringify(elements, null, 2) + "\n";
    if (opts.outFile) {
      fs.mkdirSync(path.dirname(path.resolve(opts.outFile)), { recursive: true });
      fs.writeFileSync(opts.outFile, outText, "utf8");
    } else {
      process.stdout.write(outText);
    }
    return;
  }

  if (opts.cmd === "serve") {
    const srv = await startLocalApiV2Server({ port: Number.isFinite(opts.port) ? opts.port : 8090 });
    console.log(`SysML v2 API Gateway listening on ${srv.url}`);
    const shutdown = async () => {
      await srv.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  console.error(
    "Usage:\n" +
      "  sysml-sync push <file.sysml> --url=<baseUrl> [--project=<id>]\n" +
      "  sysml-sync pull --url=<baseUrl> [--project=<id>] [--commit=<id>] [-o <out.json>]\n" +
      "  sysml-sync serve [--port=8090]",
  );
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}

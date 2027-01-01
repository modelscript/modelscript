#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Web bundler and live-reload dev server for ModelScript `.msx` applications (`msc web`).
// Usage:
//   msc web build <app.msx> [--out-dir=<dir>] [--msc=<path>] [--assets=<dir>] [--title=<title>] [--verbose]
//   msc web dev   <app.msx> [--port=5173] [--proxy=/api:http://127.0.0.1:8080] [--out-dir=<dir>] [--msc=<path>] [--assets=<dir>] [--title=<title>] [--verbose]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const nativeRoot = path.resolve(__dirname, "..", "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function escapeHtml(str) {
  return String(str).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function printUsage(exitCode = 0) {
  const text = [
    "Usage: msc web build <app.msx> [options]",
    "       msc web dev   <app.msx> [options]",
    "",
    "Subcommands:",
    "  build <app.msx>   Compile app.msx to WebAssembly and emit static web bundle",
    "  dev   <app.msx>   Build, serve over HTTP with SSE live-reload, watch & proxy",
    "",
    "Options:",
    "  --out-dir=<dir>              Output bundle directory (default: dist/web)",
    "  --msc=<path>                 Path to msc binary or .wasm compiler",
    "  --assets=<dir>               Copy static files from directory into out-dir",
    "  --title=<title>              HTML <title> for index.html (default: ModelScript App)",
    "  --port=<port>                Dev server port (default: 5173)",
    "  --host=<host>                Dev server bind host (default: 127.0.0.1)",
    "  --proxy=<prefix:targetUrl>   Proxy path prefix in dev mode (repeatable)",
    "  --verbose                    Print detailed compiler commands",
    "  -h, --help                   Show this help message and exit",
  ].join("\n");
  if (exitCode === 0) console.log(text);
  else console.error(text);
  process.exit(exitCode);
}

export function resolveMscCompiler(explicitPath) {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Specified --msc path does not exist: ${resolved}`);
    }
    if (resolved.endsWith(".wasm")) {
      return {
        cmd: process.execPath,
        prefixArgs: [path.join(nativeRoot, "tools", "host", "run-wasm.mjs"), resolved],
        label: resolved,
      };
    }
    return { cmd: resolved, prefixArgs: [], label: resolved };
  }

  const useWasm = Boolean(process.env.MSC_USE_WASM);
  const nativeBin = path.join(nativeRoot, "dist", "msc_native");
  const wasmPath = path.join(nativeRoot, "dist", "msc.wasm");
  const nativeFresh =
    !useWasm &&
    fs.existsSync(nativeBin) &&
    (!fs.existsSync(wasmPath) || fs.statSync(nativeBin).mtimeMs >= fs.statSync(wasmPath).mtimeMs);
  if (nativeFresh) {
    return { cmd: nativeBin, prefixArgs: [], label: nativeBin };
  }
  if (fs.existsSync(wasmPath)) {
    return {
      cmd: process.execPath,
      prefixArgs: [path.join(nativeRoot, "tools", "host", "run-wasm.mjs"), wasmPath],
      label: wasmPath,
    };
  }
  throw new Error("Could not find msc compiler (checked dist/msc_native and dist/msc.wasm).");
}

function runCommand(cmd, args, cwd, verbose) {
  if (verbose) {
    console.error(`[exec] (${cwd}) ${cmd} ${args.join(" ")}`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

function copyDirRecursive(srcDir, dstDir) {
  let count = 0;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      count += copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      count += 1;
    }
  }
  return count;
}

function generateIndexHtml(title) {
  const safeTitle = escapeHtml(title || "ModelScript App");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${safeTitle}</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="./main.mjs"></script>
  </body>
</html>
`;
}

function generateMainMjs(devMode) {
  const reloadSnippet = devMode
    ? `
if (typeof EventSource === "function") {
  const es = new EventSource("/__msc_reload");
  es.addEventListener("reload", () => {
    window.location.reload();
  });
  es.addEventListener("error", (ev) => {
    if (ev && typeof ev.data === "string" && ev.data.length > 0) {
      console.error("[msc web dev] build error:", ev.data);
    }
  });
}
`
    : "";

  return `// SPDX-License-Identifier: AGPL-3.0-or-later
// Generated by \`msc web build\`.
import { createWasmDomRuntime } from "./dom-bridge.mjs";

function createWasiFallback() {
  const noop = () => 0;
  return {
    args_get: noop,
    args_sizes_get: (argcPtr, argvBufSizePtr) => {
      void argcPtr;
      void argvBufSizePtr;
      return 0;
    },
    environ_get: noop,
    environ_sizes_get: noop,
    clock_time_get: noop,
    fd_close: noop,
    fd_fdstat_get: noop,
    fd_prestat_get: () => 8,
    fd_prestat_dir_name: () => 8,
    fd_read: () => 8,
    fd_seek: noop,
    fd_write: (fd, iovs, iovsLen, nwrittenPtr) => {
      void fd;
      void iovs;
      void iovsLen;
      void nwrittenPtr;
      return 0;
    },
    path_open: () => 44,
    proc_exit: (code) => {
      if (code !== 0) {
        console.error("[msc web] proc_exit", code);
      }
    },
  };
}

async function instantiateApp(url, imports) {
  if (typeof WebAssembly.instantiateStreaming === "function") {
    try {
      const result = await WebAssembly.instantiateStreaming(fetch(url), imports);
      return result.instance;
    } catch {
      // Fall back if server omits application/wasm MIME type.
    }
  }
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(\`Failed to fetch \${url}: HTTP \${resp.status}\`);
  }
  const bytes = await resp.arrayBuffer();
  const result = await WebAssembly.instantiate(bytes, imports);
  return result.instance;
}

async function boot() {
  const root = document.getElementById("app") || document.body;
  const hydrate = root.hasAttribute("data-ms-ssr") || root.querySelector("[data-ms-id]") !== null;
  const imports = { wasi_snapshot_preview1: createWasiFallback() };
  const instance = await instantiateApp("./app.wasm", imports);
  const runtime = createWasmDomRuntime(instance, document, root, { hydrate });
  const exports = instance.exports || {};
  if (typeof exports.ms_ui_mount === "function") {
    exports.ms_ui_mount();
  } else if (typeof exports.main === "function") {
    exports.main();
  }
  runtime.flushPendingPatches();
  window.__MSC_WEB__ = { instance, runtime };
}

boot().catch((err) => {
  console.error("[msc web] boot failed:", err);
});
${reloadSnippet}`;
}

export async function buildWebBundle(options = {}) {
  const inputRaw = options.input;
  if (!inputRaw) {
    throw new Error("buildWebBundle requires options.input path to an .msx or .ms entry file.");
  }
  const inputPath = path.resolve(inputRaw);
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input file does not exist: ${inputPath}`);
  }

  const outDir = path.resolve(options.outDir || path.join(nativeRoot, "dist", "web"));
  const title = options.title || path.basename(inputPath, path.extname(inputPath)) || "ModelScript App";
  const devMode = Boolean(options.devMode);
  const verbose = Boolean(options.verbose);

  fs.mkdirSync(outDir, { recursive: true });

  const compiler = resolveMscCompiler(options.mscPath || null);
  const wasmPath = path.join(outDir, "app.wasm");
  const compileArgs = [...compiler.prefixArgs, inputPath, "-o", wasmPath];
  const compileRes = await runCommand(compiler.cmd, compileArgs, nativeRoot, verbose);
  if (compileRes.code !== 0) {
    const detail = (compileRes.stderr || compileRes.stdout || `exit code ${compileRes.code}`).trim();
    throw new Error(`Failed to compile ${inputPath} with ${compiler.label}:\n${detail}`);
  }
  if (!fs.existsSync(wasmPath) || fs.statSync(wasmPath).size === 0) {
    throw new Error(`Compiler exited 0 but did not produce non-empty ${wasmPath}`);
  }

  const srcBridgePath = path.join(nativeRoot, "tools", "host", "dom-bridge.mjs");
  if (!fs.existsSync(srcBridgePath)) {
    throw new Error(`Missing dom-bridge.mjs at ${srcBridgePath}`);
  }
  const bridgePath = path.join(outDir, "dom-bridge.mjs");
  fs.copyFileSync(srcBridgePath, bridgePath);

  let assetsCopied = 0;
  if (options.assetsDir) {
    const assetsAbs = path.resolve(options.assetsDir);
    if (!fs.existsSync(assetsAbs) || !fs.statSync(assetsAbs).isDirectory()) {
      throw new Error(`Assets directory does not exist or is not a directory: ${assetsAbs}`);
    }
    assetsCopied = copyDirRecursive(assetsAbs, outDir);
  }

  const mainPath = path.join(outDir, "main.mjs");
  fs.writeFileSync(mainPath, generateMainMjs(devMode), "utf8");

  const htmlPath = path.join(outDir, "index.html");
  fs.writeFileSync(htmlPath, generateIndexHtml(title), "utf8");

  return {
    outDir,
    wasmPath,
    bridgePath,
    mainPath,
    htmlPath,
    compilerLabel: compiler.label,
    assetsCopied,
  };
}

export function parseProxySpec(spec) {
  const sep = spec.indexOf(":");
  if (sep <= 0) {
    throw new Error(`Invalid --proxy spec '${spec}' (expected /prefix:http://host:port)`);
  }
  const prefix = spec.slice(0, sep);
  const targetStr = spec.slice(sep + 1);
  if (!prefix.startsWith("/")) {
    throw new Error(`Invalid --proxy prefix '${prefix}' (must start with '/')`);
  }
  const targetUrl = new URL(targetStr);
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    throw new Error(`Unsupported --proxy protocol '${targetUrl.protocol}' in '${spec}'`);
  }
  return { prefix, targetUrl };
}

function matchesProxyPrefix(pathname, prefix) {
  if (prefix === "/") return true;
  if (prefix.endsWith("/")) return pathname.startsWith(prefix);
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function forwardProxyRequest(req, res, targetUrl) {
  const isHttps = targetUrl.protocol === "https:";
  const client = isHttps ? https : http;
  const reqUrl = req.url || "/";
  const basePath = targetUrl.pathname === "/" ? "" : targetUrl.pathname.replace(/\/$/, "");
  const headers = { ...req.headers, host: targetUrl.host };
  const proxyReq = client.request(
    {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      method: req.method,
      path: `${basePath}${reqUrl}`,
      headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    }
    res.end(`Proxy error: ${err.message}\n`);
  });
  req.pipe(proxyReq);
}

function isPathInside(parentDir, candidatePath) {
  const normParent = path.resolve(parentDir);
  const normCand = path.resolve(candidatePath);
  return normCand === normParent || normCand.startsWith(normParent + path.sep);
}

export async function startWebDevServer(options = {}) {
  const inputPath = path.resolve(options.input);
  const outDir = path.resolve(options.outDir || path.join(nativeRoot, "dist", "web"));
  const port = options.port ?? 5173;
  const host = options.host || "127.0.0.1";
  const proxies = Array.isArray(options.proxies) ? options.proxies : [];
  const sseClients = new Set();

  const buildOpts = {
    input: inputPath,
    outDir,
    mscPath: options.mscPath || null,
    assetsDir: options.assetsDir || null,
    title: options.title || null,
    devMode: true,
    verbose: Boolean(options.verbose),
  };

  await buildWebBundle(buildOpts);

  function broadcastSse(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const clientRes of sseClients) {
      try {
        clientRes.write(payload);
      } catch {
        sseClients.delete(clientRes);
      }
    }
  }

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || "/", `http://${host}:${port}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    if (pathname === "/__msc_reload") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    for (const proxy of proxies) {
      if (matchesProxyPrefix(pathname, proxy.prefix)) {
        forwardProxyRequest(req, res, proxy.targetUrl);
        return;
      }
    }

    const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    let filePath = path.join(outDir, relPath);
    if (!isPathInside(outDir, filePath)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden\n");
      return;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (path.extname(relPath) === "") {
        filePath = path.join(outDir, "index.html");
      }
    }

    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found\n");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME_TYPES[ext] || "application/octet-stream",
      "cache-control": "no-store",
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const watchDir = path.dirname(inputPath);
  let debounceTimer = null;
  let building = false;
  let rebuildQueued = false;

  async function triggerRebuild(changedFile) {
    if (building) {
      rebuildQueued = true;
      return;
    }
    building = true;
    try {
      const startMs = Date.now();
      await buildWebBundle(buildOpts);
      const elapsed = Date.now() - startMs;
      console.log(`[msc web dev] rebuilt in ${elapsed}ms (${changedFile})`);
      broadcastSse("reload", { file: changedFile, time: Date.now() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[msc web dev] rebuild failed:\n${msg}`);
      broadcastSse("error", msg);
    } finally {
      building = false;
      if (rebuildQueued) {
        rebuildQueued = false;
        void triggerRebuild("queued");
      }
    }
  }

  let watcher = null;
  try {
    watcher = fs.watch(watchDir, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      const nameStr = filename.toString();
      if (!nameStr.endsWith(".ms") && !nameStr.endsWith(".msx")) return;
      const absChanged = path.resolve(watchDir, nameStr);
      if (isPathInside(outDir, absChanged)) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void triggerRebuild(nameStr);
      }, 120);
    });
  } catch (err) {
    console.warn(`[msc web dev] file watch unavailable for ${watchDir}: ${err.message}`);
  }

  const addr = server.address();
  const actualPort = addr && typeof addr === "object" ? addr.port : port;
  console.log(`[msc web dev] serving ${outDir} at http://${host}:${actualPort}`);
  for (const proxy of proxies) {
    console.log(`[msc web dev] proxy ${proxy.prefix} -> ${proxy.targetUrl.href}`);
  }

  const shutdown = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (watcher) watcher.close();
    for (const clientRes of sseClients) {
      try {
        clientRes.end();
      } catch {
        // Ignore close errors.
      }
    }
    sseClients.clear();
    server.close(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return { server, watcher, port: actualPort, host, outDir, shutdown };
}

function readFlagValue(argv, i, arg) {
  if (i + 1 >= argv.length) {
    console.error(`Missing value after ${arg}`);
    process.exit(1);
  }
  return argv[i + 1];
}

function parseCliArgs(argv) {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    printUsage(0);
  }
  const subcommand = argv[0];
  if (subcommand !== "build" && subcommand !== "dev") {
    console.error(`Unknown 'msc web' subcommand: ${subcommand} (expected 'build' or 'dev')`);
    printUsage(1);
  }

  let input = null;
  let outDir = null;
  let mscPath = null;
  let assetsDir = null;
  let title = null;
  let port = 5173;
  let host = "127.0.0.1";
  let verbose = false;
  const proxies = [];

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage(0);
    } else if (arg === "--out-dir") {
      outDir = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--out-dir=")) {
      outDir = arg.slice("--out-dir=".length);
    } else if (arg === "--msc") {
      mscPath = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--msc=")) {
      mscPath = arg.slice("--msc=".length);
    } else if (arg === "--assets") {
      assetsDir = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--assets=")) {
      assetsDir = arg.slice("--assets=".length);
    } else if (arg === "--title") {
      title = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--title=")) {
      title = arg.slice("--title=".length);
    } else if (arg === "--port") {
      const val = readFlagValue(argv, i, arg);
      i += 1;
      const n = Number(val);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        console.error(`Invalid --port value: ${val}`);
        process.exit(1);
      }
      port = n;
    } else if (arg.startsWith("--port=")) {
      const val = arg.slice("--port=".length);
      const n = Number(val);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        console.error(`Invalid --port value: ${val}`);
        process.exit(1);
      }
      port = n;
    } else if (arg === "--host") {
      host = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (arg === "--proxy") {
      proxies.push(parseProxySpec(readFlagValue(argv, i, arg)));
      i += 1;
    } else if (arg.startsWith("--proxy=")) {
      proxies.push(parseProxySpec(arg.slice("--proxy=".length)));
    } else if (arg === "--verbose") {
      verbose = true;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    } else if (!input) {
      input = arg;
    } else {
      console.error(`Unexpected positional argument: ${arg}`);
      process.exit(1);
    }
  }

  if (!input) {
    console.error(`Missing input .msx file for 'msc web ${subcommand}'`);
    printUsage(1);
  }

  return { subcommand, input, outDir, mscPath, assetsDir, title, port, host, proxies, verbose };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.subcommand === "build") {
    const res = await buildWebBundle(args);
    console.log(`[msc web build] emitted ${res.outDir}`);
    console.log(`  wasm:   ${res.wasmPath}`);
    console.log(`  bridge: ${res.bridgePath}`);
    console.log(`  main:   ${res.mainPath}`);
    console.log(`  html:   ${res.htmlPath}`);
    if (res.assetsCopied > 0) {
      console.log(`  assets: ${res.assetsCopied} file(s) copied`);
    }
  } else {
    await startWebDevServer(args);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const IDE_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(IDE_ROOT, "../..");
const EXT_DIR = path.join(IDE_ROOT, "dist", "extension");

const CHROMIUM_CANDIDATES = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"] as const;

interface PlaywrightBrowser {
  newContext(): Promise<{
    newPage(): Promise<{
      on(event: string, listener: (arg: unknown) => void): void;
      goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
      waitForTimeout(ms: number): Promise<void>;
      close(): Promise<void>;
    }>;
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
}

async function loadPlaywrightAndChromium(): Promise<{
  launchChromium: () => Promise<PlaywrightBrowser>;
} | null> {
  try {
    const req = createRequire(path.join(REPO_ROOT, "package.json"));
    const pw = req("playwright") as {
      chromium: {
        executablePath(): string;
        launch(opts: { executablePath: string; headless: boolean; args: string[] }): Promise<PlaywrightBrowser>;
      };
    };

    let exe: string | null = null;
    for (const candidate of CHROMIUM_CANDIDATES) {
      if (fs.existsSync(candidate)) {
        exe = candidate;
        break;
      }
    }
    if (!exe) {
      const pwExe = pw.chromium.executablePath();
      if (pwExe && fs.existsSync(pwExe)) exe = pwExe;
    }
    if (!exe) return null;

    return {
      launchChromium: () =>
        pw.chromium.launch({
          executablePath: exe!,
          headless: true,
          args: ["--no-sandbox", "--disable-dev-shm-usage"],
        }),
    };
  } catch {
    return null;
  }
}

describe("VS Code Extension Webview Bundle Smoke (Chromium + Strict CSP)", () => {
  let server: http.Server | undefined;
  let baseUrl = "";
  let browser: PlaywrightBrowser | undefined;
  let skipReason: string | undefined;

  const nonce = "testnonce123456";

  before(async () => {
    if (!fs.existsSync(path.join(EXT_DIR, "dist", "diagram.js"))) {
      skipReason = "apps/ide/dist/extension/dist not built yet";
      return;
    }
    const loader = await loadPlaywrightAndChromium();
    if (!loader) {
      skipReason = "Playwright or Chromium binary unavailable";
      return;
    }

    server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0] || "/";
      if (reqPath.startsWith("/test-host/")) {
        const mode = reqPath.slice("/test-host/".length);
        const isClassicIife = mode === "markdown-preview.js";
        const scriptTag = isClassicIife
          ? `<script nonce="${nonce}" src="/dist/${mode}"></script>`
          : `<script type="module" nonce="${nonce}" src="/dist/${mode}"></script>`;
        const scriptSrc = isClassicIife ? `'nonce-${nonce}'` : `${baseUrl} 'nonce-${nonce}' 'wasm-unsafe-eval'`;

        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${baseUrl} data: blob:; style-src ${baseUrl} 'unsafe-inline'; script-src ${scriptSrc}; connect-src ${baseUrl} data: blob:; worker-src 'self' blob:;">
  <title>Webview Smoke: ${mode}</title>
</head>
<body class="vscode-dark">
  <div id="root"></div>
  <div id="container"></div>
  <div id="content"></div>
  <div id="chart-container">
    <div id="toolbar">
      <div id="live-status"></div>
      <span id="live-status-text"></span>
      <button id="btn-pause"></button>
      <button id="btn-clear"></button>
      <button id="btn-3d-animation"></button>
      <button id="btn-reset-view"></button>
      <input type="checkbox" id="checkbox-smooth" checked>
    </div>
    <ul id="tree-view"></ul>
    <canvas id="canvas"></canvas>
    <div id="tooltip"></div>
    <div id="placeholder"></div>
  </div>
  <script nonce="${nonce}">
    window.acquireVsCodeApi = function() {
      return { postMessage: function() {}, getState: function() { return undefined; }, setState: function() {} };
    };
  </script>
  ${scriptTag}
</body>
</html>`);
        return;
      }

      const rel = reqPath.replace(/^\/+/, "");
      const filePath = path.resolve(EXT_DIR, rel);
      if (!filePath.startsWith(EXT_DIR) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath);
      const mime =
        ext === ".js"
          ? "application/javascript; charset=utf-8"
          : ext === ".css"
            ? "text/css; charset=utf-8"
            : ext === ".wasm"
              ? "application/wasm"
              : "application/octet-stream";
      res.writeHead(200, { "content-type": mime });
      fs.createReadStream(filePath).pipe(res);
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind test HTTP server");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    browser = await loader.launchChromium();
  });

  after(async () => {
    await browser?.close();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  });

  const cases = [
    { name: "diagram.js (ESM + chunks)", entry: "diagram.js" },
    { name: "simulation-webview.js (ESM + chunks)", entry: "simulation-webview.js" },
    { name: "step-webview.js (ESM + chunks)", entry: "step-webview.js" },
    { name: "markdown-preview.js (classic IIFE)", entry: "markdown-preview.js" },
  ];

  for (const tc of cases) {
    it(`loads ${tc.name} under strict webview CSP with zero syntax or CSP errors`, async (t) => {
      if (skipReason || !browser) {
        t.skip(skipReason || "Browser unavailable");
        return;
      }
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];

      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
      });
      page.on("console", (msg) => {
        const m = msg as { type(): string; text(): string };
        if (m.type() === "error") {
          consoleErrors.push(m.text());
        }
      });

      try {
        await page.goto(`${baseUrl}/test-host/${tc.entry}`, { waitUntil: "networkidle", timeout: 20_000 });
        await page.waitForTimeout(250);
        assert.deepEqual(pageErrors, [], `Unexpected pageerror(s) in ${tc.entry}: ${pageErrors.join("; ")}`);
        const cspOrSyntax = consoleErrors.filter(
          (e) => e.includes("Content Security Policy") || e.includes("SyntaxError") || e.includes("Failed to fetch"),
        );
        assert.deepEqual(
          cspOrSyntax,
          [],
          `Unexpected CSP/Syntax console error(s) in ${tc.entry}: ${cspOrSyntax.join("; ")}`,
        );
      } finally {
        await page.close();
        await ctx.close();
      }
    });
  }
});

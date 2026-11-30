// SPDX-License-Identifier: AGPL-3.0-or-later
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "../docs/.vitepress/dist");
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".zip": "application/zip",
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url ?? "/").split("?")[0]!;
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  let fp = path.join(DIST_DIR, rel);
  if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) fp = path.join(fp, "index.html");
  if (!fs.existsSync(fp) && fs.existsSync(`${fp}.html`)) fp = `${fp}.html`;
  if (!fs.existsSync(fp)) {
    res.statusCode = 404;
    res.end("Not Found");
    return;
  }
  res.setHeader("Content-Type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
  fs.createReadStream(fp).pipe(res);
});

async function main() {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  const { chromium } = await import("playwright");
  const candidates = [
    chromium.executablePath(),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  const executablePath = candidates.find((p) => p && fs.existsSync(p));
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("pageerror", (e) =>
      console.log("PAGEERROR:", e.message, "\n", e.stack?.split("\n").slice(0, 8).join("\n")),
    );
    const t0 = Date.now();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
    for (let i = 0; i < 60; i++) {
      await page.waitForTimeout(150);
      const s = await page.evaluate(() => {
        const sb = document.querySelector("#polyglot-sandbox");
        if (!sb) return null;
        return {
          hasLoader: Boolean(sb.querySelector('[data-testid="editor-contained-loader"]')),
          loaderMsg: sb.querySelector('[data-testid="editor-contained-loader"]')?.textContent?.trim(),
          hasVerified: Boolean(sb.querySelector(".sb-verified-card")),
          diagPill: sb.querySelector(".sb-issue-pill")?.textContent?.trim(),
          svgs: Array.from(sb.querySelectorAll(".ms-unified-mount svg")).reduce(
            (m, x) => Math.max(m, x.querySelectorAll("g,rect,path,text").length),
            0,
          ),
        };
      });
      if (i % 5 === 0 || (s && s.hasVerified)) {
        console.log(`[+${Date.now() - t0}ms]`, JSON.stringify(s));
      }
      if (s?.hasVerified) break;
    }
  } finally {
    await browser.close();
    server.close();
  }
}
main();

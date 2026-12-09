// SPDX-License-Identifier: AGPL-3.0-or-later

import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const demoRoot = path.resolve(__dirname, "photoreal-demo");
const outDir = "/home/omar/.gemini/antigravity/brain/db62dba2-070c-4eb8-9f7b-e76a433555f7";

const JOBS = [
  { name: "cad_fea_realtime.png", mode: "fea", renderer: "realtime", samples: 1 },
  { name: "cad_fea_pathtraced.png", mode: "fea", renderer: "pathtraced", samples: 112 },
  { name: "cad_cfd_realtime.png", mode: "cfd", renderer: "realtime", samples: 1 },
  { name: "cad_cfd_pathtraced.png", mode: "cfd", renderer: "pathtraced", samples: 64 },
];

async function run() {
  const server = await createServer({
    root: demoRoot,
    server: {
      port: 0,
      host: "127.0.0.1",
      fs: {
        allow: [repoRoot],
      },
    },
    resolve: {
      alias: [
        { find: "@modelscript/cad", replacement: path.resolve(repoRoot, "packages/cad/dist/index.js") },
        { find: "@modelscript/cad-viewer", replacement: path.resolve(repoRoot, "packages/cad-viewer/src/index.ts") },
        { find: /^node:url$/, replacement: path.resolve(repoRoot, "apps/web/src/util/node-url-shim.ts") },
        { find: /^url$/, replacement: path.resolve(repoRoot, "apps/web/src/util/node-url-shim.ts") },
        { find: /^node:zlib$/, replacement: path.resolve(repoRoot, "apps/web/src/util/node-shims.ts") },
        { find: /^zlib$/, replacement: path.resolve(repoRoot, "apps/web/src/util/node-shims.ts") },
        { find: /^node:fs$/, replacement: path.resolve(repoRoot, "apps/web/src/util/node-shims.ts") },
        { find: /^node:path$/, replacement: path.resolve(repoRoot, "apps/web/src/util/node-shims.ts") },
        { find: /^node:module$/, replacement: path.resolve(repoRoot, "apps/web/src/util/node-shims.ts") },
        { find: /^node:worker_threads$/, replacement: path.resolve(repoRoot, "apps/web/src/util/node-shims.ts") },
      ],
      dedupe: ["react", "react-dom", "three"],
    },
    optimizeDeps: {
      include: ["three"],
    },
  });

  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === "object" && address ? address.port : 5173;
  const baseUrl = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--use-gl=angle",
      "--use-angle=gl",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
    ],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 960, height: 960 }, deviceScaleFactor: 1 });
    for (const job of JOBS) {
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => {
        console.error(`[pageerror ${job.name}]`, err.message);
        errors.push(err.message);
      });
      page.on("console", (msg) => {
        if (msg.type() === "error" || msg.type() === "warning") {
          console.log(`[console.${msg.type()} ${job.name}]`, msg.text());
        }
        if (msg.type() === "error") errors.push(msg.text());
      });

      const url = `${baseUrl}/?mode=${job.mode}&renderer=${job.renderer}&samples=${job.samples}`;
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => Boolean(window.__RENDER_DONE__ || window.__RENDER_ERROR__), undefined, {
        timeout: 90_000,
      });

      const renderErr = await page.evaluate(() => window.__RENDER_ERROR__);
      if (renderErr) {
        throw new Error(`Render failed for ${job.name}: ${renderErr}\nConsole: ${errors.join(" | ")}`);
      }
      const info = await page.evaluate(() => window.__RENDER_DONE__);
      const outPath = path.join(outDir, job.name);
      await page.screenshot({ path: outPath });
      console.log(
        `Captured ${job.name}:`,
        JSON.stringify(info),
        errors.length ? `(console warnings/errors: ${errors.length})` : "",
      );
      await page.close();
    }
    await context.close();
  } finally {
    await browser.close();
    await server.close();
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });

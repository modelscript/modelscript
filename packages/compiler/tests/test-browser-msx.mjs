// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { chromium } from "playwright";

const pkgDir = path.resolve(import.meta.dirname, "..");
const port = 4199;
const srv = spawn("node", [path.join(pkgDir, "host", "dev-server.mjs"), `--port=${port}`], {
  stdio: ["ignore", "pipe", "pipe"],
});

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("dev-server startup timeout")), 5000);
  srv.stdout.on("data", (d) => {
    if (d.toString().includes("running at")) {
      clearTimeout(timer);
      resolve();
    }
  });
  srv.stderr.on("data", (d) => process.stderr.write(d));
});

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });

  await page.goto(`http://127.0.0.1:${port}/msx-demo.html`, { waitUntil: "networkidle" });
  await page.waitForSelector("#app .card", { timeout: 10000 });
  const html = await page.innerHTML("#app");
  assert.ok(html.includes("ModelScript WASM + MSX"), `Expected badge in #app, got: ${html}`);
  assert.ok(html.includes("Hello from"), `Expected heading in #app, got: ${html}`);
  assert.equal(errors.length, 0, `Unexpected browser errors: ${errors.join("; ")}`);
  console.log("OK: Live Chromium <script type=\"text/modelscript\"> + MSX renderToDom verified:", html);
} finally {
  await browser.close();
  srv.kill("SIGTERM");
}

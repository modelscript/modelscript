// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.resolve(__dirname, "../docs/.vitepress/dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".gz": "application/gzip",
  ".zip": "application/zip",
};

function startStaticServer(rootDir: string): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = (req.url ?? "/").split("?")[0]!;
      const relPath = reqUrl === "/" ? "index.html" : reqUrl.replace(/^\/+/, "");
      let filePath = path.join(rootDir, relPath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, "index.html");
      }
      if (!fs.existsSync(filePath) && fs.existsSync(`${filePath}.html`)) {
        filePath = `${filePath}.html`;
      }
      if (!fs.existsSync(filePath)) {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.setHeader("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
      fs.createReadStream(filePath).pipe(res);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected server address"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

describe("@modelscript/docs LiveExample component verification", () => {
  it("mounts the unified @modelscript/editor workbench with live Monaco, visualizer output, and dual themes across representative languages", async (t) => {
    const sysmlHtml = path.join(DIST_DIR, "languages/sysml2.html");
    if (!fs.existsSync(sysmlHtml)) {
      t.skip("VitePress dist/languages/sysml2.html not built; run pnpm --filter @modelscript/docs build first");
      return;
    }

    const { chromium } = await import("playwright");
    const candidates = [
      chromium.executablePath(),
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
    ];
    const executablePath = candidates.find((p) => p && fs.existsSync(p));
    if (!executablePath) {
      t.skip(`Playwright Chromium binary not found in ${candidates.join(", ")}`);
      return;
    }

    const { server, port } = await startStaticServer(DIST_DIR);
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

    try {
      browser = await chromium.launch({ headless: true, executablePath });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

      const sysmlSsrHtml = fs.readFileSync(path.join(DIST_DIR, "languages/sysml2.html"), "utf-8");
      assert.ok(
        sysmlSsrHtml.includes("ms-unified-preview-visual") && sysmlSsrHtml.includes("<svg"),
        "Expected SSR /languages/sysml2.html to include pre-rendered split SVG placeholder",
      );

      const slugs = ["sysml2", "modelica", "step", "spice", "touchstone", "easy5"];
      for (const slug of slugs) {
        await page.goto(`http://127.0.0.1:${port}/languages/${slug}`, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        await page.locator(".lang-example-card").first().waitFor({ state: "visible", timeout: 15000 });
        try {
          await page
            .locator(".lang-example-card .ms-unified-mount .monaco-editor")
            .first()
            .waitFor({ state: "visible", timeout: 25000 });
        } catch (err) {
          const domInfo = await page.evaluate(() => ({
            mountHtmlLen: document.querySelector(".lang-example-card .ms-unified-mount")?.innerHTML.length ?? -1,
            previewText:
              document.querySelector(".lang-example-card .ms-unified-preview-status")?.textContent?.trim() ?? "",
            monacoBox:
              document.querySelector(".lang-example-card .ms-unified-mount .monaco-editor")?.getBoundingClientRect() ??
              null,
          }));
          throw new Error(`${slug}: Monaco waitFor failed: ${JSON.stringify(domInfo)} (${err})`);
        }

        const checkPageState = async (mode: "light" | "dark") => {
          await page.evaluate((m) => {
            if (m === "dark") document.documentElement.classList.add("dark");
            else document.documentElement.classList.remove("dark");
          }, mode);
          await page.waitForTimeout(180);

          const metrics = await page.evaluate(() => {
            const mount = document.querySelector<HTMLElement>(".lang-example-card .ms-unified-mount");
            const monacoEl = mount?.querySelector<HTMLElement>(".monaco-editor");
            const monacoRect = monacoEl?.getBoundingClientRect();
            const lineCount = mount?.querySelectorAll(".monaco-editor .view-line").length ?? 0;

            // Visualizer can be SVG (X6 / chart), Canvas (Three.js 3D CAD), or domain panel text
            const visualBoxes = Array.from(mount?.querySelectorAll<HTMLElement>("svg, canvas") ?? []).filter((el) => {
              if (el.closest(".monaco-editor")) return false;
              const r = el.getBoundingClientRect();
              return r.width > 80 && r.height > 60;
            });

            return {
              colorMode: mount?.getAttribute("data-color-mode") ?? "",
              monacoWidth: monacoRect?.width ?? 0,
              monacoHeight: monacoRect?.height ?? 0,
              lineCount,
              visualCount: visualBoxes.length,
              hasFullScreenLoader: Boolean(document.querySelector("#ansatz-app-loader")),
              hasFixedContainedLoader: Array.from(
                document.querySelectorAll<HTMLElement>("[data-testid='ansatz-contained-loader']"),
              ).some((el) => getComputedStyle(el).position === "fixed"),
            };
          });

          assert.strictEqual(
            metrics.hasFullScreenLoader,
            false,
            `${slug} (${mode}): did not expect full-viewport #ansatz-app-loader inside embedded docs card`,
          );
          assert.strictEqual(
            metrics.hasFixedContainedLoader,
            false,
            `${slug} (${mode}): contained loader must not use position: fixed`,
          );

          assert.strictEqual(
            metrics.colorMode,
            mode,
            `${slug} (${mode}): expected data-color-mode="${mode}", got "${metrics.colorMode}"`,
          );
          assert.ok(
            metrics.monacoWidth > 180 && metrics.monacoHeight > 180 && metrics.lineCount >= 2,
            `${slug} (${mode}): expected visible Monaco editor with >=2 lines, got ${JSON.stringify(metrics)}`,
          );
          assert.ok(
            metrics.visualCount >= 1,
            `${slug} (${mode}): expected live visualizer (SVG or 3D canvas) in split pane, got ${JSON.stringify(metrics)}`,
          );
        };

        await checkPageState("light");
        await checkPageState("dark");
      }

      assert.deepStrictEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("mounts the unified @modelscript/editor workbench inside HomePolyglotSandbox on / and verifies SysML + SPICE Twin", async (t) => {
    const indexHtml = path.join(DIST_DIR, "index.html");
    if (!fs.existsSync(indexHtml)) {
      t.skip("VitePress dist/index.html not built; run pnpm --filter @modelscript/docs build first");
      return;
    }
    const htmlText = fs.readFileSync(indexHtml, "utf-8");
    if (!htmlText.includes("polyglot-sandbox")) {
      t.skip("VitePress dist/index.html built without HomePolyglotSandbox");
      return;
    }

    const { chromium } = await import("playwright");
    const candidates = [
      chromium.executablePath(),
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
    ];
    const executablePath = candidates.find((p) => p && fs.existsSync(p));
    if (!executablePath) {
      t.skip(`Playwright Chromium binary not found in ${candidates.join(", ")}`);
      return;
    }

    const { server, port } = await startStaticServer(DIST_DIR);
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

    try {
      browser = await chromium.launch({ headless: true, executablePath });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.locator("#polyglot-sandbox").first().scrollIntoViewIfNeeded();
      await page
        .locator("#polyglot-sandbox .ms-unified-mount .monaco-editor")
        .first()
        .waitFor({ state: "visible", timeout: 25000 });

      const sandboxLoaderLeak = await page.evaluate(() => ({
        hasFullScreenLoader: Boolean(document.querySelector("#ansatz-app-loader")),
        hasFixedContainedLoader: Array.from(
          document.querySelectorAll<HTMLElement>("[data-testid='ansatz-contained-loader']"),
        ).some((el) => getComputedStyle(el).position === "fixed"),
      }));
      assert.strictEqual(
        sandboxLoaderLeak.hasFullScreenLoader,
        false,
        "HomePolyglotSandbox must not render full-viewport #ansatz-app-loader",
      );
      assert.strictEqual(
        sandboxLoaderLeak.hasFixedContainedLoader,
        false,
        "HomePolyglotSandbox contained loader must not use position: fixed",
      );

      const twinBtn = page.locator("#polyglot-sandbox button:has-text('SysML + SPICE Twin')").first();
      await twinBtn.click();
      try {
        await page.locator("#polyglot-sandbox .sb-scope-toggle").first().waitFor({ state: "visible", timeout: 15000 });
      } catch (err) {
        const tabsText = await page
          .locator("#polyglot-sandbox .sb-tabs")
          .first()
          .innerText()
          .catch(() => "");
        const resultsText = await page
          .locator("#polyglot-sandbox .sb-results-pane")
          .first()
          .innerText()
          .catch(() => "");
        throw new Error(
          `Twin preset click failed. Tabs: ${JSON.stringify(tabsText)} Results: ${JSON.stringify(resultsText)} ConsoleErrors: ${JSON.stringify(consoleErrors)} (${err})`,
        );
      }

      const fixBtn = page.locator("#polyglot-sandbox button:has-text('Apply QuickFix')").first();
      await fixBtn.waitFor({ state: "visible", timeout: 25000 });
      await fixBtn.click();
      try {
        await page
          .locator("#polyglot-sandbox .sb-thread-box.is-sat")
          .first()
          .waitFor({ state: "visible", timeout: 25000 });
      } catch (err) {
        const panelText = await page
          .locator("#polyglot-sandbox .sb-results-pane")
          .first()
          .innerText()
          .catch(() => "");
        const monacoText = await page
          .locator("#polyglot-sandbox .monaco-editor")
          .first()
          .innerText()
          .catch(() => "");
        throw new Error(
          `Did not reach SAT after Apply QuickFix. Monaco: ${JSON.stringify(monacoText)}\nPanel text: ${panelText} (${err})`,
        );
      }

      assert.deepStrictEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

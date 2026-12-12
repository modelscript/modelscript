// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POSTER_MANIFEST_SRC = fs.readFileSync(
  path.resolve(__dirname, "../docs/.vitepress/theme/data/sandbox-posters.ts"),
  "utf-8",
);
const CAPTURED_POSTER_MATCH = POSTER_MANIFEST_SRC.match(/CAPTURED_POSTER_SLUGS\s*=\s*(\[[\s\S]*?\])\s*as const/);
const CAPTURED_POSTER_SLUGS = new Set<string>(
  CAPTURED_POSTER_MATCH ? (JSON.parse(CAPTURED_POSTER_MATCH[1]!) as string[]) : [],
);
function hasCapturedPoster(slug: string): boolean {
  return slug === "modelica" || CAPTURED_POSTER_SLUGS.has(slug);
}
const DIST_DIR = path.resolve(__dirname, "../docs/.vitepress/dist");
const CHROMIUM_CI_ARGS = ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"];

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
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
      browser = await chromium.launch({ headless: true, executablePath, args: CHROMIUM_CI_ARGS, timeout: 30_000 });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

      const sysmlExample = JSON.parse(fs.readFileSync(path.join(DIST_DIR, "data/examples/sysml2.json"), "utf-8")) as {
        svgLight?: string;
        svgDark?: string;
      };
      assert.ok(
        sysmlExample.svgLight?.includes("<svg") && sysmlExample.svgDark?.includes("<svg"),
        "Expected staged /data/examples/sysml2.json to include pre-rendered light and dark SVGs",
      );

      const slugs = ["sysml2", "modelica", "step", "spice", "touchstone", "easy5"];
      for (const slug of slugs) {
        await page.goto(`http://127.0.0.1:${port}/languages/${slug}`, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        const card = page.locator(".lang-example-card").first();
        await card.waitFor({ state: "visible", timeout: 15000 });

        // Must remain in click-to-activate poster state until clicked
        await card.locator(".ves-poster").waitFor({ state: "visible", timeout: 15000 });
        assert.strictEqual(
          await card.locator(".ms-unified-mount").count(),
          0,
          `${slug}: expected workbench not to mount before user clicks poster`,
        );
        if (hasCapturedPoster(slug)) {
          await card.locator(".ves-poster-img").first().waitFor({ state: "visible", timeout: 10000 });
        } else {
          await card.locator(".ves-mock-svg svg").first().waitFor({ state: "visible", timeout: 15000 });
        }

        // Click to activate the live Verification Editor
        await card.locator(".ves-launch-btn").click();
        await card.locator(".sb-toolbar").waitFor({ state: "visible", timeout: 45000 });

        try {
          await page.waitForFunction(
            () => {
              const mount = document.querySelector<HTMLElement>(".lang-example-card .ms-unified-mount");
              if (!mount) return false;
              return Array.from(mount.querySelectorAll<HTMLElement>("svg, canvas")).some((el) => {
                if (el.closest(".monaco-editor")) return false;
                const r = el.getBoundingClientRect();
                return r.width > 80 && r.height > 60;
              });
            },
            undefined,
            { timeout: 45000 },
          );
        } catch (err) {
          const domInfo = await page.evaluate(() => ({
            mountHtmlLen: document.querySelector(".lang-example-card .ms-unified-mount")?.innerHTML.length ?? -1,
            previewText:
              document.querySelector(".lang-example-card .ms-unified-preview-status")?.textContent?.trim() ?? "",
          }));
          throw new Error(`${slug}: Visualizer waitFor failed: ${JSON.stringify(domInfo)} (${err})`);
        }

        const checkPageState = async (mode: "light" | "dark") => {
          await page.evaluate((m) => {
            if (m === "dark") document.documentElement.classList.add("dark");
            else document.documentElement.classList.remove("dark");
          }, mode);
          await page.waitForTimeout(180);

          // Check visual pane (Diagram / 3D)
          const nonCodeViewBtn = card.locator(".sb-view-btn:has-text('Diagram'), .sb-view-btn:has-text('3D')").first();
          if (await nonCodeViewBtn.isVisible().catch(() => false)) {
            await nonCodeViewBtn.click();
            await page.waitForTimeout(150);
          }

          const visualMetrics = await page.evaluate(() => {
            const mount = document.querySelector<HTMLElement>(".lang-example-card .ms-unified-mount");
            const visualBoxes = Array.from(mount?.querySelectorAll<HTMLElement>("svg, canvas") ?? []).filter((el) => {
              if (el.closest(".monaco-editor")) return false;
              const r = el.getBoundingClientRect();
              return r.width > 80 && r.height > 60;
            });

            return {
              colorMode: mount?.getAttribute("data-color-mode") ?? "",
              visualCount: visualBoxes.length,
              hasFullScreenLoader: Boolean(document.querySelector("#modelscript-app-loader")),
              hasFixedContainedLoader: Array.from(
                document.querySelectorAll<HTMLElement>("[data-testid='modelscript-contained-loader']"),
              ).some((el) => getComputedStyle(el).position === "fixed"),
            };
          });

          assert.strictEqual(
            visualMetrics.hasFullScreenLoader,
            false,
            `${slug} (${mode}): did not expect full-viewport #modelscript-app-loader inside embedded docs card`,
          );
          assert.strictEqual(
            visualMetrics.hasFixedContainedLoader,
            false,
            `${slug} (${mode}): contained loader must not use position: fixed`,
          );
          assert.strictEqual(
            visualMetrics.colorMode,
            mode,
            `${slug} (${mode}): expected data-color-mode="${mode}", got "${visualMetrics.colorMode}"`,
          );
          assert.ok(
            visualMetrics.visualCount >= 1,
            `${slug} (${mode}): expected live visualizer (SVG or 3D canvas), got ${JSON.stringify(visualMetrics)}`,
          );

          // Switch to Code view and verify live Monaco editor
          await card.locator(".sb-view-btn:has-text('Code')").click();
          await page.waitForFunction(
            () => {
              const mount = document.querySelector<HTMLElement>(".lang-example-card .ms-unified-mount");
              const monacoEl = mount?.querySelector<HTMLElement>(".monaco-editor");
              const monacoRect = monacoEl?.getBoundingClientRect();
              const lineCount = mount?.querySelectorAll(".monaco-editor .view-line").length ?? 0;
              return Boolean(monacoRect && monacoRect.width > 180 && monacoRect.height > 180 && lineCount >= 2);
            },
            undefined,
            { timeout: 45000 },
          );
          const codeMetrics = await page.evaluate(() => {
            const mount = document.querySelector<HTMLElement>(".lang-example-card .ms-unified-mount");
            const monacoEl = mount?.querySelector<HTMLElement>(".monaco-editor");
            const monacoRect = monacoEl?.getBoundingClientRect();
            const lineCount = mount?.querySelectorAll(".monaco-editor .view-line").length ?? 0;
            return {
              monacoWidth: monacoRect?.width ?? 0,
              monacoHeight: monacoRect?.height ?? 0,
              lineCount,
            };
          });
          assert.ok(
            codeMetrics.monacoWidth > 180 && codeMetrics.monacoHeight > 180 && codeMetrics.lineCount >= 2,
            `${slug} (${mode}): expected visible Monaco editor with >=2 lines, got ${JSON.stringify(codeMetrics)}`,
          );
        };

        await checkPageState("light");
        await checkPageState("dark");
      }

      assert.deepStrictEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser?.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("mounts the unified @modelscript/editor workbench inside HomePolyglotSandbox on / with right-aligned version pill", async (t) => {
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
      browser = await chromium.launch({ headless: true, executablePath, args: CHROMIUM_CI_ARGS, timeout: 30_000 });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.locator("#polyglot-sandbox").first().scrollIntoViewIfNeeded();
      await page
        .locator("#polyglot-sandbox .ms-unified-mount svg, #polyglot-sandbox .ms-unified-mount .monaco-editor")
        .first()
        .waitFor({ state: "visible", timeout: 45000 });

      // Wait for initial diagram zoomToFit centering to settle and assert the diagram is horizontally centered
      // in the visible area (between the floating left sidebar, if any, and the right edge of .sb-editor-pane)
      await page
        .locator("#polyglot-sandbox .ms-unified-mount .ms-node, #polyglot-sandbox .ms-unified-mount .x6-node")
        .first()
        .waitFor({ state: "visible", timeout: 45000 });
      const measureCenterMetrics = () =>
        page.evaluate(() => {
          const pane = document.querySelector<HTMLElement>("#polyglot-sandbox .sb-editor-pane");
          const mount = document.querySelector<HTMLElement>("#polyglot-sandbox .ms-unified-mount");
          if (!pane || !mount) return null;
          const cells = Array.from(mount.querySelectorAll<SVGGElement>(".ms-node, .x6-node")).filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 1 && r.height > 1 && r.width < 5000;
          });
          if (cells.length === 0) return null;
          let minLeft = Infinity;
          let maxRight = -Infinity;
          for (const el of cells) {
            const r = el.getBoundingClientRect();
            if (r.left < minLeft) minLeft = r.left;
            if (r.right > maxRight) maxRight = r.right;
          }
          const paneRect = pane.getBoundingClientRect();
          // Find floating left sidebar (absolute container on the left with z-index 30 and width ~220px)
          const leftSidebar = Array.from(mount.querySelectorAll<HTMLElement>("div")).find((el) => {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return (
              cs.position === "absolute" &&
              cs.zIndex === "30" &&
              r.width >= 160 &&
              r.width <= 360 &&
              r.left - paneRect.left <= 30
            );
          });
          const leftSidebarRect = leftSidebar ? leftSidebar.getBoundingClientRect() : null;
          const visibleLeft = leftSidebarRect ? leftSidebarRect.right : paneRect.left;
          const visibleMidX = (visibleLeft + paneRect.right) / 2;
          const diagramMidX = (minLeft + maxRight) / 2;
          return {
            deltaX: Math.abs(diagramMidX - visibleMidX),
            visibleMidX,
            diagramMidX,
            visibleLeft,
            paneRight: paneRect.right,
            paneWidth: paneRect.width,
            diagramWidth: maxRight - minLeft,
            cellCount: cells.length,
          };
        });
      let centerMetrics = await measureCenterMetrics();
      const centerDeadline = Date.now() + 5000;
      while (Date.now() < centerDeadline && (!centerMetrics || centerMetrics.deltaX > 60)) {
        await page.waitForTimeout(150);
        centerMetrics = await measureCenterMetrics();
      }
      assert.ok(centerMetrics, "Expected rendered diagram node metrics");
      assert.ok(
        centerMetrics.deltaX <= 60,
        `Expected diagram to be horizontally centered in visible area (deltaX=${centerMetrics.deltaX.toFixed(1)}px, metrics=${JSON.stringify(centerMetrics)})`,
      );

      await page.locator("#polyglot-sandbox button[role='tab']:has-text('Code')").first().click();
      await page
        .locator("#polyglot-sandbox .ms-unified-mount .monaco-editor")
        .first()
        .waitFor({ state: "visible", timeout: 45000 });

      const sandboxLoaderLeak = await page.evaluate(() => ({
        hasFullScreenLoader: Boolean(document.querySelector("#modelscript-app-loader")),
        hasFixedContainedLoader: Array.from(
          document.querySelectorAll<HTMLElement>("[data-testid='modelscript-contained-loader']"),
        ).some((el) => getComputedStyle(el).position === "fixed"),
      }));
      assert.strictEqual(
        sandboxLoaderLeak.hasFullScreenLoader,
        false,
        "HomePolyglotSandbox must not render full-viewport #modelscript-app-loader",
      );
      assert.strictEqual(
        sandboxLoaderLeak.hasFixedContainedLoader,
        false,
        "HomePolyglotSandbox contained loader must not use position: fixed",
      );

      assert.strictEqual(
        await page.locator("#polyglot-sandbox button:has-text('SysML + SPICE Twin')").count(),
        0,
        "HomePolyglotSandbox must not render SysML + SPICE Twin button",
      );
      assert.strictEqual(
        await page.locator("#polyglot-sandbox button:has-text('Share')").count(),
        0,
        "HomePolyglotSandbox must not render Share button",
      );
      assert.strictEqual(
        await page.locator("#polyglot-sandbox .sandbox-header-actions .sandbox-hero-version-pill").count(),
        1,
        "HomePolyglotSandbox must render version pill in .sandbox-header-actions",
      );
      assert.strictEqual(
        await page.locator("#polyglot-sandbox .sb-toolbar button:text-is('Verify')").count(),
        0,
        "HomePolyglotSandbox must not render manual Verify button in toolbar",
      );

      // Clean model must not render the diagnostics panel or a green Verified card
      assert.strictEqual(
        await page.locator("#polyglot-sandbox .sb-results-pane").count(),
        0,
        "Clean model must not render diagnostics panel",
      );
      assert.strictEqual(
        await page.locator("#polyglot-sandbox .sb-verified-card").count(),
        0,
        "Clean model must not render Verified card",
      );

      // Type a syntax error in Monaco AFTER switching from Diagram -> Code and ensure it propagates to sidebar
      await page
        .locator("#polyglot-sandbox .ms-unified-mount .monaco-editor .view-lines")
        .first()
        .click({ force: true });
      await page.keyboard.press("Control+Home");
      await page.keyboard.type("ERROR_SYNTAX_TOKEN\n");

      await page.locator("#polyglot-sandbox .sb-results-pane").waitFor({ state: "visible", timeout: 15000 });
      await page.locator("#polyglot-sandbox .sb-diag-item").first().waitFor({ state: "visible", timeout: 15000 });
      assert.strictEqual(
        await page.locator("#polyglot-sandbox .sb-verified-card").count(),
        0,
        "Verified card must be hidden when syntax diagnostics exist",
      );

      // Reset clean hides the diagnostics panel again
      await page.locator("#polyglot-sandbox .sb-fault-trigger").click();
      await page.locator("#polyglot-sandbox .sb-fault-reset-btn").click();
      await page.locator(".sb-modal .sb-btn-danger").click();
      await page.locator("#polyglot-sandbox .sb-results-pane").waitFor({ state: "detached", timeout: 15000 });
      assert.strictEqual(
        await page.locator("#polyglot-sandbox .sb-results-pane").count(),
        0,
        "Diagnostics panel must hide again after resetting clean",
      );

      assert.deepStrictEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser?.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports fault dropdown stacking, dirty-edit confirmation modals, and closing all tabs with placeholder image", async (t) => {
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
      browser = await chromium.launch({ headless: true, executablePath, args: CHROMIUM_CI_ARGS, timeout: 30_000 });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.locator("#polyglot-sandbox").first().scrollIntoViewIfNeeded();
      await page
        .locator("#polyglot-sandbox .ms-unified-mount svg, #polyglot-sandbox .ms-unified-mount .monaco-editor")
        .first()
        .waitFor({ state: "visible", timeout: 45000 });

      // 1. Open Inject Fault dropdown and stack multiple faults
      await page.locator("#polyglot-sandbox .sb-fault-trigger").click();
      const faultOptions = page.locator("#polyglot-sandbox .sb-fault-option");
      const faultCount = await faultOptions.count();
      assert.ok(faultCount >= 3, `Expected >= 3 fault options, got ${faultCount}`);

      await faultOptions.nth(0).click();
      await page.locator("#polyglot-sandbox .sb-fault-count").waitFor({ state: "visible", timeout: 5000 });
      assert.strictEqual((await page.locator("#polyglot-sandbox .sb-fault-count").textContent())?.trim(), "1");

      await faultOptions.nth(1).click();
      assert.strictEqual((await page.locator("#polyglot-sandbox .sb-fault-count").textContent())?.trim(), "2");

      // Un-stack one fault
      await faultOptions.nth(0).click();
      assert.strictEqual((await page.locator("#polyglot-sandbox .sb-fault-count").textContent())?.trim(), "1");

      // Reset clean (unmodified by hand -> no modal)
      await page.locator("#polyglot-sandbox .sb-fault-reset-btn").click();
      assert.strictEqual(await page.locator("#polyglot-sandbox .sb-fault-count").count(), 0);
      assert.strictEqual(await page.locator(".sb-modal").count(), 0);

      // 2. Switch language on unmodified file -> no warning modal
      await page.locator("#polyglot-sandbox .sb-primer-trigger").click();
      await page.locator("[data-testid='language-picker-modal']").waitFor({ state: "visible", timeout: 10000 });
      await page
        .locator("[data-testid='language-picker-modal'] .sb-primer-option:has-text('SysML v2')")
        .first()
        .click();
      assert.strictEqual(await page.locator(".sb-modal").count(), 0);
      await page
        .locator("#polyglot-sandbox .sb-tab-name:has-text('SmartActuator.sysml')")
        .waitFor({ state: "visible", timeout: 10000 });
      const sysmlTabCount = await page.locator("#polyglot-sandbox .sb-tab:not(.sb-tab-add)").count();
      assert.ok(sysmlTabCount >= 1, `Expected >= 1 SysML v2 tab, got ${sysmlTabCount}`);

      // 3. Add an extra tab via the 169-format file picker modal, make a manual edit in Monaco -> dirty indicator appears
      await page.locator("#polyglot-sandbox .sb-tab-add").click();
      await page
        .locator("#polyglot-sandbox [data-testid='add-file-modal']")
        .waitFor({ state: "visible", timeout: 5000 });
      const tileCount = await page.locator("#polyglot-sandbox .sb-file-tile").count();
      assert.ok(tileCount >= 169, `Expected >= 169 file format tiles in modal, got ${tileCount}`);
      await page.locator("#polyglot-sandbox .sb-file-tile[data-lang='spice']").click();
      assert.strictEqual(await page.locator("#polyglot-sandbox [data-testid='add-file-modal']").count(), 0);
      await page
        .locator("#polyglot-sandbox .sb-tab:not(.sb-tab-add)")
        .nth(sysmlTabCount)
        .waitFor({ state: "visible", timeout: 10000 });
      assert.strictEqual(await page.locator("#polyglot-sandbox .sb-tab").count(), sysmlTabCount + 2); // SysML v2 tabs + added SPICE tab + "+" button
      const tabLayout = await page.evaluate(() => {
        const tabsBar = document.querySelector("#polyglot-sandbox .sb-tabs");
        const fileTabs = Array.from(document.querySelectorAll("#polyglot-sandbox .sb-tab:not(.sb-tab-add)"));
        return {
          barHeight: tabsBar?.getBoundingClientRect().height ?? 0,
          widths: fileTabs.map((el) => el.getBoundingClientRect().width),
        };
      });
      assert.strictEqual(
        Math.round(tabLayout.barHeight),
        32,
        `Expected .sb-tabs height to remain 32px, got ${tabLayout.barHeight}`,
      );
      assert.strictEqual(tabLayout.widths.length, sysmlTabCount + 1);
      for (const width of tabLayout.widths) {
        assert.ok(
          Math.abs(width - tabLayout.widths[0]!) <= 1,
          `Expected equal file tab widths, got ${tabLayout.widths.join(", ")}`,
        );
      }
      await page.locator("#polyglot-sandbox button[role='tab']:has-text('Code')").first().click();
      await page
        .locator("#polyglot-sandbox .ms-unified-mount .monaco-editor")
        .first()
        .waitFor({ state: "visible", timeout: 45000 });

      await page.locator("#polyglot-sandbox .ms-unified-mount .monaco-editor").first().click();
      await page.keyboard.type("// manual edit\n");
      await page.locator("#polyglot-sandbox .sb-tab-dirty").first().waitFor({ state: "visible", timeout: 5000 });

      // Inject fault on edited file -> warning modal appears, Cancel keeps edits
      await page.locator("#polyglot-sandbox .sb-fault-trigger").click();
      await page.locator("#polyglot-sandbox .sb-fault-option").first().click();
      await page.locator(".sb-modal").waitFor({ state: "visible", timeout: 5000 });
      await page.locator(".sb-modal button:has-text('Cancel')").click();
      assert.strictEqual(await page.locator(".sb-modal").count(), 0);

      // Switch language on edited workspace -> warning modal appears, confirm erases all tabs
      await page.locator("#polyglot-sandbox .sb-primer-trigger").click();
      await page.locator("[data-testid='language-picker-modal']").waitFor({ state: "visible", timeout: 10000 });
      await page
        .locator("[data-testid='language-picker-modal'] .sb-primer-option:has-text('Modelica')")
        .first()
        .click();
      await page.locator(".sb-modal").waitFor({ state: "visible", timeout: 5000 });
      await page.locator(".sb-modal .sb-btn-danger").click();
      await page
        .locator("#polyglot-sandbox .sb-tab-name:has-text('RoboticArmMultiBody.mo')")
        .waitFor({ state: "visible", timeout: 10000 });
      assert.strictEqual(
        await page.locator("#polyglot-sandbox .sb-tab-name:has-text('SmartActuator.sysml')").count(),
        0,
        "Previous SysML v2 tab must be erased after confirming language switch",
      );
      assert.strictEqual(
        await page.locator("#polyglot-sandbox .sb-tab-dirty").count(),
        0,
        "Dirty edit indicator must be cleared after confirming language switch",
      );

      // 4. Close all remaining tabs (companion tabs first, then primary Modelica tab) -> empty-state placeholder image appears
      while ((await page.locator("#polyglot-sandbox .sb-tab:not(.sb-tab-add)").count()) > 0) {
        const remaining = await page.locator("#polyglot-sandbox .sb-tab:not(.sb-tab-add)").count();
        await page.locator("#polyglot-sandbox .sb-tab-close").last().click();
        await page.waitForFunction(
          (expectedCount: number) =>
            document.querySelectorAll("#polyglot-sandbox .sb-tab:not(.sb-tab-add)").length === expectedCount,
          remaining - 1,
          { timeout: 5000 },
        );
      }
      await page
        .locator("#polyglot-sandbox [data-testid='sandbox-empty-state']")
        .waitFor({ state: "visible", timeout: 5000 });
      const imgLoaded = await page.evaluate(() => {
        const img = document.querySelector<HTMLImageElement>("#polyglot-sandbox img.sb-empty-img");
        return Boolean(img && img.complete && img.naturalWidth > 0);
      });
      assert.strictEqual(imgLoaded, true, "Expected sandbox-empty-placeholder.svg to load with naturalWidth > 0");

      // Reload example from empty state
      await page.locator("#polyglot-sandbox [data-testid='sandbox-empty-state'] button.sb-btn-primary").click();
      await page
        .locator("#polyglot-sandbox .sb-tab-name:has-text('RoboticArmMultiBody.mo')")
        .waitFor({ state: "visible", timeout: 10000 });

      assert.deepStrictEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser?.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("provides unified view switcher, fault injection, and collapsible diagnostics drawer on language docs pages", async (t) => {
    const modelicaHtml = path.join(DIST_DIR, "languages/modelica.html");
    if (!fs.existsSync(modelicaHtml)) {
      t.skip("VitePress dist/languages/modelica.html not built; run pnpm --filter @modelscript/docs build first");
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
      browser = await chromium.launch({ headless: true, executablePath, args: CHROMIUM_CI_ARGS, timeout: 30_000 });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

      await page.goto(`http://127.0.0.1:${port}/languages/modelica`, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });

      const card = page.locator(".lang-example-card").first();
      await card.waitFor({ state: "visible", timeout: 15000 });
      await card.locator(".ves-poster").waitFor({ state: "visible", timeout: 10000 });
      await card.locator(".ves-launch-btn").click();
      await card.locator(".sb-toolbar").waitFor({ state: "visible", timeout: 45000 });
      await card.locator(".ms-unified-mount svg").first().waitFor({ state: "visible", timeout: 45000 });

      // Diagram view is active by default and diagnostics drawer is collapsed
      await card.locator(".sb-view-btn.active:has-text('Diagram')").waitFor({ state: "visible", timeout: 5000 });
      assert.strictEqual(await card.locator("[data-testid='sandbox-verifier-pane']").count(), 0);

      // Switch to Code view and back to Diagram
      await card.locator(".sb-view-btn:has-text('Code')").click();
      await card.locator(".sb-view-btn.active:has-text('Code')").waitFor({ state: "visible", timeout: 5000 });
      await card.locator(".ms-unified-mount .monaco-editor").first().waitFor({ state: "visible", timeout: 45000 });
      await card.locator(".sb-view-btn:has-text('Diagram')").click();
      await card.locator(".sb-view-btn.active:has-text('Diagram')").waitFor({ state: "visible", timeout: 5000 });

      // Inject a fault -> fault badge + banner appear and diagnostics drawer auto-opens
      await card.locator(".sb-fault-trigger").click();
      await card.locator(".sb-fault-popover").waitFor({ state: "visible", timeout: 5000 });
      await card.locator(".sb-fault-option").first().click();
      await card.locator(".sb-fault-count").waitFor({ state: "visible", timeout: 5000 });
      assert.strictEqual((await card.locator(".sb-fault-count").textContent())?.trim(), "1");
      await card.locator(".sb-hint-warn").waitFor({ state: "visible", timeout: 5000 });
      await card.locator("[data-testid='sandbox-verifier-pane']").waitFor({ state: "visible", timeout: 5000 });

      // Reset clean clears fault badge and banner
      await card.locator(".sb-hint-warn button:has-text('Reset Clean')").click();
      assert.strictEqual(await card.locator(".sb-fault-count").count(), 0);
      assert.strictEqual(await card.locator(".sb-hint-warn").count(), 0);

      assert.deepStrictEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser?.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("loads multi-file PSCAD companion bundle (RAW + SysML v2 + Markdown report) and fault injection on / and /languages/pscad", async (t) => {
    const pscadHtml = path.join(DIST_DIR, "languages/pscad.html");
    const indexHtml = path.join(DIST_DIR, "index.html");
    if (!fs.existsSync(pscadHtml) || !fs.existsSync(indexHtml)) {
      t.skip("VitePress dist/pages not built; run pnpm --filter @modelscript/docs build first");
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

    const verifyMarkdownReport = async (container: any, contextLabel: string) => {
      const report = container.locator('[data-testid="markdown-report-panel"]');
      await report.waitFor({ state: "visible", timeout: 25000 });
      const scopeSelector = contextLabel.startsWith("Landing") ? "#polyglot-sandbox" : ".lang-example-card";
      await container.page().waitForFunction(
        (sel: string) => {
          const el = document.querySelector(`${sel} [data-testid="markdown-report-panel"]`);
          if (!el) return false;
          const text = el.textContent ?? "";
          return (
            !text.includes("{{") &&
            el.querySelectorAll("svg").length >= 2 &&
            text.includes("VoltageBoundsReq") &&
            text.includes("Download COMTRADE")
          );
        },
        scopeSelector,
        { timeout: 60000 },
      );

      const reportText = (await report.textContent()) ?? "";
      assert.ok(!reportText.includes("{{"), `${contextLabel}: unresolved '{{' in Markdown report`);
      assert.ok(!reportText.includes("}}"), `${contextLabel}: unresolved '}}' in Markdown report`);
      const svgCount = await report.locator("svg").count();
      assert.ok(svgCount >= 2, `${contextLabel}: expected >= 2 SVGs in Markdown report, found ${svgCount}`);
      const reqRows = await report.locator("table tbody tr, [data-testid='requirement-row']").count();
      assert.ok(reqRows >= 4, `${contextLabel}: expected >= 4 requirement rows, found ${reqRows}`);
      assert.strictEqual(
        await report.locator("button:has-text('Download COMTRADE')").count(),
        1,
        `${contextLabel}: expected Download COMTRADE button`,
      );
    };

    const { server, port } = await startStaticServer(DIST_DIR);
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

    try {
      browser = await chromium.launch({ headless: true, executablePath, args: CHROMIUM_CI_ARGS, timeout: 30_000 });
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

      // 1. Landing page (#polyglot-sandbox) PSCAD multi-file workflow
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle", timeout: 45000 });
      const sandbox = page.locator("#polyglot-sandbox");
      await sandbox.waitFor({ state: "visible", timeout: 15000 });
      const langTrigger = sandbox.locator("button.sb-lang-trigger, button[aria-haspopup='listbox']").first();
      await langTrigger.click();
      const pickerModal = page.locator("[data-testid='language-picker-modal']");
      await pickerModal.waitFor({ state: "visible", timeout: 10000 });
      const searchInput = pickerModal
        .locator("input[type='search'], input[placeholder*='Search'], .sb-lang-search input")
        .first();
      if (await searchInput.isVisible().catch(() => false)) {
        await searchInput.fill("pscad");
      }
      const pscadOption = pickerModal.locator("button:has-text('PSCAD')").first();
      await pscadOption.waitFor({ state: "visible", timeout: 10000 });
      await pscadOption.click();

      await sandbox
        .locator(".sb-tab:has-text('SyriaReconstructionStudy.sysml')")
        .waitFor({ state: "visible", timeout: 15000 });
      const homeTabs = (await sandbox.locator(".sb-tab").allTextContents()).map((x) => x.trim());
      for (const expected of [
        "SyriaBadiaSolarIbr.pscx",
        "SyriaGrid400kV.raw",
        "SyriaReconstructionStudy.sysml",
        "ReconstructionReport.md",
      ]) {
        assert.ok(
          homeTabs.some((t) => t.includes(expected)),
          `Landing sandbox missing tab ${expected}`,
        );
      }

      await sandbox.locator(".sb-tab:has-text('SyriaReconstructionStudy.sysml')").click();
      await sandbox.locator("button[role='tab']:has-text('Code'), .sb-view-btn:has-text('Code')").first().click();
      await page.waitForFunction(
        () => document.querySelector("#polyglot-sandbox")?.textContent?.includes("SyriaReconstructionStudy"),
        undefined,
        { timeout: 15000 },
      );

      await sandbox.locator(".sb-tab:has-text('ReconstructionReport.md')").click();
      await verifyMarkdownReport(sandbox, "Landing Page / PSCAD");

      // 2. Language docs page (/languages/pscad) click-to-activate multi-file workflow + fault injection
      await page.goto(`http://127.0.0.1:${port}/languages/pscad`, { waitUntil: "networkidle", timeout: 45000 });
      const card = page.locator(".lang-example-card").first();
      await card.waitFor({ state: "visible", timeout: 15000 });
      await card.locator(".ves-poster").waitFor({ state: "visible", timeout: 10000 });
      await card.locator(".ves-launch-btn").click();
      await card.locator(".sb-tab").first().waitFor({ state: "visible", timeout: 45000 });
      const docTabs = (await card.locator(".sb-tab").allTextContents()).map((x) => x.trim());
      for (const expected of [
        "SyriaBadiaSolarIbr.pscx",
        "SyriaGrid400kV.raw",
        "SyriaReconstructionStudy.sysml",
        "ReconstructionReport.md",
      ]) {
        assert.ok(
          docTabs.some((t) => t.includes(expected)),
          `/languages/pscad missing tab ${expected}`,
        );
      }

      await card.locator(".sb-tab:has-text('SyriaReconstructionStudy.sysml')").click();
      await card.locator(".sb-view-btn:has-text('Code')").click();
      await page.waitForFunction(
        () => document.querySelector(".lang-example-card")?.textContent?.includes("SyriaReconstructionStudy"),
        undefined,
        { timeout: 20000 },
      );
      await card.locator(".sb-view-btn:has-text('Diagram')").click();
      await page.waitForFunction(
        () => {
          const el = document.querySelector(".lang-example-card");
          return Boolean(el && el.querySelectorAll("svg").length > 0 && !el.textContent?.includes("Select a file"));
        },
        undefined,
        { timeout: 20000 },
      );

      await card.locator(".sb-tab:has-text('ReconstructionReport.md')").click();
      await verifyMarkdownReport(card, "/languages/pscad");

      // Switch back to primary .pscx and verify fault injection + clean reset
      await card.locator(".sb-tab:has-text('SyriaBadiaSolarIbr.pscx')").click();
      await card.locator(".sb-fault-trigger").click();
      await card.locator(".sb-fault-popover").waitFor({ state: "visible", timeout: 5000 });
      await card.locator(".sb-fault-option").first().click();
      await card.locator(".sb-hint-warn").waitFor({ state: "visible", timeout: 10000 });
      await card.locator("[data-testid='sandbox-verifier-pane']").waitFor({ state: "visible", timeout: 10000 });
      await card.locator(".sb-hint-warn button:has-text('Reset Clean')").click();
      assert.strictEqual(await card.locator(".sb-hint-warn").count(), 0);

      assert.deepStrictEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser?.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("renders click-to-activate VerificationEditorStage on industry pages with domain model switching", async (t) => {
    const aeroHtml = path.join(DIST_DIR, "industries/aerospace.html");
    if (!fs.existsSync(aeroHtml)) {
      t.skip("VitePress dist/industries/aerospace.html not built; run pnpm --filter @modelscript/docs build first");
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
      browser = await chromium.launch({ headless: true, executablePath, args: CHROMIUM_CI_ARGS, timeout: 30_000 });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

      await page.goto(`http://127.0.0.1:${port}/industries/aerospace`, {
        waitUntil: "networkidle",
        timeout: 30000,
      });

      const card = page.locator(".ind-editor-card").first();
      await card.waitFor({ state: "visible", timeout: 15000 });
      await card.locator(".ves-poster").waitFor({ state: "visible", timeout: 10000 });
      if (hasCapturedPoster("jsbsim")) {
        await card.locator(".ves-poster-img").first().waitFor({ state: "visible", timeout: 10000 });
      } else {
        await card.locator(".ves-mock-svg svg").first().waitFor({ state: "visible", timeout: 15000 });
      }
      assert.strictEqual(
        await card.locator(".ms-unified-mount").count(),
        0,
        "Industry page must not mount live workbench before user clicks",
      );
      const initialTitle = (await card.locator(".ves-poster-title").textContent())?.trim() ?? "";
      assert.ok(initialTitle.length > 0, "Expected language-specific title on industry poster");

      // Switching featured domain model tab updates poster without mounting editor
      await card.locator(".wb-model-tab").nth(1).click();
      await page.waitForFunction(
        (prevTitle: string) => {
          const el = document.querySelector(".ind-editor-card .ves-poster-title");
          return Boolean(el && el.textContent && el.textContent.trim() !== prevTitle);
        },
        initialTitle,
        { timeout: 10000 },
      );
      if (hasCapturedPoster("rocets")) {
        await card.locator(".ves-poster-img").first().waitFor({ state: "visible", timeout: 10000 });
      } else {
        await card.locator(".ves-mock-svg svg").first().waitFor({ state: "visible", timeout: 15000 });
      }
      assert.strictEqual(
        await card.locator(".ms-unified-mount").count(),
        0,
        "Switching industry model tab must keep poster inactive until clicked",
      );

      // Click to launch live verification editor for the selected domain model
      await card.locator(".ves-launch-btn").click();
      await card.locator(".sb-toolbar").waitFor({ state: "visible", timeout: 45000 });
      await card.locator(".sb-tab").first().waitFor({ state: "visible", timeout: 45000 });
      await page.waitForFunction(
        () => {
          const mount = document.querySelector<HTMLElement>(".ind-editor-card .ms-unified-mount");
          if (!mount) return false;
          return Array.from(mount.querySelectorAll<HTMLElement>("svg, canvas")).some((el) => {
            if (el.closest(".monaco-editor")) return false;
            const r = el.getBoundingClientRect();
            return r.width > 80 && r.height > 60;
          });
        },
        undefined,
        { timeout: 45000 },
      );

      assert.deepStrictEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    } finally {
      await browser?.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

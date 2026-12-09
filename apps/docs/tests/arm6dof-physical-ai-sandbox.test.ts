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
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

function startStaticServer(rootDir: string): Promise<{ server: http.Server; port: number; notFoundUrls: string[] }> {
  const notFoundUrls: string[] = [];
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
        notFoundUrls.push(req.url ?? reqUrl);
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
      resolve({ server, port: addr.port, notFoundUrls });
    });
  });
}

describe("@modelscript/docs 6-DOF Physical AI landing sandbox E2E", () => {
  it("runs MuJoCo-WASM Stage 1 baseline, Stage 2 ARS training, and Stage 3 CROWN/STL/Modelica verification", async (t) => {
    const indexHtml = path.join(DIST_DIR, "index.html");
    if (!fs.existsSync(indexHtml)) {
      const msg = "VitePress dist/index.html not built; run pnpm --filter @modelscript/docs run build first";
      if (process.env.CI === "true") {
        assert.fail(msg);
      }
      t.skip(msg);
      return;
    }

    const wasmFile = path.join(DIST_DIR, "wasm/mujoco/mujoco.wasm");
    const jsFile = path.join(DIST_DIR, "wasm/mujoco/mujoco.js");
    assert.ok(fs.existsSync(wasmFile), "Expected staged wasm/mujoco/mujoco.wasm in dist");
    assert.ok(fs.existsSync(jsFile), "Expected staged wasm/mujoco/mujoco.js in dist");

    const { chromium } = await import("playwright");
    const candidates = [
      chromium.executablePath(),
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
    ];
    const executablePath = candidates.find((p) => p && fs.existsSync(p));
    if (!executablePath) {
      const msg = `Playwright Chromium binary not found in ${candidates.join(", ")}`;
      if (process.env.CI === "true") {
        assert.fail(msg);
      }
      t.skip(msg);
      return;
    }

    const { server, port, notFoundUrls } = await startStaticServer(DIST_DIR);
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

    try {
      browser = await chromium.launch({
        headless: true,
        executablePath,
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
        timeout: 30_000,
      });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.route("https://api.github.com/**", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: '{"stargazers_count":0}' }),
      );
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", (err) => {
        pageErrors.push(err.message || String(err));
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.evaluate(() => window.scrollTo(0, 500));

      const launchBtn = page.getByTestId("sandbox-physical-ai-btn");
      try {
        await launchBtn.waitFor({ state: "visible", timeout: 25_000 });
      } catch (err) {
        const bodySnippet = await page.evaluate(() => ({
          hasStage: Boolean(document.querySelector(".home-sandbox-stage, .sandbox-section")),
          stageText: document.querySelector(".home-sandbox-stage, .sandbox-section")?.textContent?.slice(0, 300),
        }));
        throw new Error(
          `${err instanceof Error ? err.message : String(err)} | pageErrors=${JSON.stringify(pageErrors)} | consoleErrors=${JSON.stringify(consoleErrors)} | dom=${JSON.stringify(bodySnippet)}`,
        );
      }
      await launchBtn.scrollIntoViewIfNeeded();
      await launchBtn.click();

      const paiBar = page.getByTestId("sandbox-physical-ai-bar");
      await paiBar.waitFor({ state: "visible", timeout: 20_000 });

      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="sandbox-physical-ai-bar"]');
          const backend = el?.getAttribute("data-backend") ?? "";
          return backend === "wasm" || backend === "analytic";
        },
        undefined,
        { timeout: 30_000 },
      );
      const backendText = await paiBar.getAttribute("data-backend");
      assert.strictEqual(backendText, "wasm", `Expected wasm backend, got ${backendText}`);

      // Assert 0 diagnostics deterministically once cold verification settles
      await page.waitForFunction(
        () => {
          const progress = document.querySelector(".sb-top-progress");
          const rerunBtn = document.querySelector('[data-testid="sandbox-verifier-rerun"]') as HTMLButtonElement | null;
          const isBusy = progress?.classList.contains("is-active") || Boolean(rerunBtn?.disabled);
          if (isBusy) return false;
          const toggle = document.querySelector('[data-testid="sandbox-verifier-toggle"]');
          return !toggle || !/Checking…|Verifying…/i.test(toggle.textContent ?? "");
        },
        undefined,
        { timeout: 30_000 },
      );
      const coldIssuesText = await page.evaluate(
        () => document.querySelector(".sb-verifier-issue-count, .sb-issues-btn")?.textContent?.trim() ?? "",
      );
      assert.ok(
        !/\b[1-9]\d*\s+issues?\b/i.test(coldIssuesText),
        `Expected 0 issues immediately on cold load, got '${coldIssuesText}'`,
      );

      // Preset switcher: Pick & Place (Contact) -> Reach & Avoid
      const presetSelect = page.getByTestId("pai-preset-select");
      await presetSelect.waitFor({ state: "visible", timeout: 10_000 });
      await presetSelect.selectOption("pick_place");
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="pai-preset-select"]') as HTMLSelectElement | null;
          const bar = document.querySelector('[data-testid="sandbox-physical-ai-bar"]');
          return el?.value === "pick_place" && bar?.getAttribute("data-backend") === "wasm";
        },
        undefined,
        { timeout: 25_000 },
      );
      await presetSelect.selectOption("reach_avoid");
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="pai-preset-select"]') as HTMLSelectElement | null;
          const bar = document.querySelector('[data-testid="sandbox-physical-ai-bar"]');
          return el?.value === "reach_avoid" && bar?.getAttribute("data-backend") === "wasm";
        },
        undefined,
        { timeout: 25_000 },
      );

      // Assert direct 3D editing bars are hidden by default & 0 initial diagnostics
      const directEditCount = await page.locator(".cad-command-island, .cad-feature-timeline").count();
      assert.strictEqual(directEditCount, 0, "Expected direct 3D editing controls to be hidden by default");
      await page.waitForFunction(
        () => {
          const issuePill = document.querySelector(".sb-issues-btn");
          return issuePill ? !/\b[1-9]\d*\s+issues?\b/i.test(issuePill.textContent ?? "") : true;
        },
        undefined,
        { timeout: 25_000 },
      );

      // Stage 2: Train in browser
      const trainBtn = page.getByTestId("pai-stage-train");
      await trainBtn.click();

      const verifyBtn = page.getByTestId("pai-stage-verify");
      await page.waitForFunction(
        () => {
          const btn = document.querySelector('[data-testid="pai-stage-verify"]') as HTMLButtonElement | null;
          const spark = document.querySelector(".sb-pai-sparkline polyline");
          return Boolean(btn && !btn.disabled && spark);
        },
        undefined,
        { timeout: 45_000 },
      );

      // Stage 3: Verify CROWN + STL + Modelica
      await verifyBtn.click();
      const clearancePill = page.getByTestId("pai-req-clearance");
      await clearancePill.waitFor({ state: "visible", timeout: 30_000 });
      const clearanceText = (await clearancePill.textContent())?.trim() ?? "";
      assert.ok(clearanceText.includes("KeepOut:"), `Expected KeepOut verification badge, got ${clearanceText}`);

      const remainderPill = page.getByTestId("pai-req-remainder");
      await remainderPill.waitFor({ state: "visible", timeout: 10_000 });
      const remText = (await remainderPill.textContent())?.trim() ?? "";
      assert.ok(remText.includes("Rem:"), `Expected Rem: remainder badge, got ${remText}`);

      // Verify unified bottom AnimationTimeline scrubber exists & updates
      const scrubber = page.locator('input[aria-label="Timeline scrubber"]').first();
      await scrubber.waitFor({ state: "visible", timeout: 10_000 });
      await scrubber.fill("0.25");
      await scrubber.dispatchEvent("input");

      // Stage 3b: Escape closes Disturb popover, then Inject Fault via Disturb menu and toggle CBF Shield
      const disturbMenuBtn = page.getByTestId("pai-disturb-menu-btn");
      await disturbMenuBtn.click();
      const faultBtn = page.getByTestId("pai-fault-toggle");
      await faultBtn.waitFor({ state: "visible", timeout: 5_000 });
      await page.keyboard.press("Escape");
      await faultBtn.waitFor({ state: "hidden", timeout: 5_000 });

      await disturbMenuBtn.click();
      await faultBtn.waitFor({ state: "visible", timeout: 5_000 });
      await faultBtn.click();
      await page.waitForFunction(
        () => {
          const btn = document.querySelector('[data-testid="pai-disturb-menu-btn"]');
          const clr = document.querySelector('[data-testid="pai-req-clearance"]');
          return Boolean(btn?.classList.contains("active") && clr);
        },
        undefined,
        { timeout: 25_000 },
      );

      const cbfBtn = page.getByTestId("pai-cbf-toggle");
      await cbfBtn.click();
      await page.waitForFunction(
        () => {
          const c = document.querySelector('[data-testid="pai-cbf-toggle"]');
          return Boolean(c?.classList.contains("active"));
        },
        undefined,
        { timeout: 25_000 },
      );

      // Push Arm (25 N) wrench injection via Disturb menu
      await disturbMenuBtn.click();
      const pokeBtn = page.getByTestId("pai-poke-btn");
      await pokeBtn.waitFor({ state: "visible", timeout: 10_000 });
      await pokeBtn.click();
      await page.waitForFunction(
        () => {
          const bar = document.querySelector('[data-testid="sandbox-physical-ai-bar"]');
          const hud = document.querySelector('[data-testid="pai-metrics-hud"]');
          return bar?.getAttribute("data-backend") === "wasm" && Boolean(hud?.textContent?.includes("Push 25N"));
        },
        undefined,
        { timeout: 25_000 },
      );

      // Binary .onnx export download check via Export & Co-Sim menu
      const exportMenuBtn = page.getByTestId("pai-export-menu-btn");
      await exportMenuBtn.click();
      const onnxBtn = page.getByTestId("pai-export-onnx-btn");
      await onnxBtn.waitFor({ state: "visible", timeout: 10_000 });
      const [download] = await Promise.all([page.waitForEvent("download"), onnxBtn.click()]);
      assert.strictEqual(download.suggestedFilename(), "arm6dof_policy.onnx");

      // Sim Modelica button opens coupled Arm6DofClosedLoopSystem.mo & runs simulation
      await exportMenuBtn.click();
      const simMoBtn = page.getByTestId("pai-sim-modelica");
      await simMoBtn.waitFor({ state: "visible", timeout: 10_000 });
      await simMoBtn.click();
      await page
        .locator(".sb-tab:has-text('Arm6DofClosedLoopSystem.mo')")
        .waitFor({ state: "visible", timeout: 10_000 });

      // Live-Edit Verification: tighten SysML minRequiredClearance -> 0.25, assert dirty badge, re-verify -> fail
      const sysmlTab = page.locator(".sb-tab:has-text('safety.sysml')").first();
      await sysmlTab.click();
      const codeViewBtn = page.locator(".sb-view-btn:has-text('Code')").first();
      await codeViewBtn.click();
      const monacoView = page.locator(".monaco-editor .view-lines").first();
      await monacoView.waitFor({ state: "visible", timeout: 15_000 });
      await monacoView.click();
      await page.keyboard.press("Control+a");
      await page.keyboard.insertText(
        "package Arm6DofSafetyContracts {\n  requirement def KeepOutClearanceReq {\n    attribute minRequiredClearance : Real = 0.25;\n  }\n}\n",
      );

      const dirtyBadge = page.getByTestId("pai-dirty-badge");
      await dirtyBadge.waitFor({ state: "visible", timeout: 10_000 });

      await verifyBtn.click();
      await page.waitForFunction(
        () => {
          const dirty = document.querySelector('[data-testid="pai-dirty-badge"]');
          const clr = document.querySelector('[data-testid="pai-req-clearance"]');
          return !dirty && Boolean(clr?.classList.contains("fail"));
        },
        undefined,
        { timeout: 30_000 },
      );

      // Reduced-motion media preference starts playback paused and does not auto-advance
      const reducedPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      try {
        await reducedPage.route("https://api.github.com/**", (route) =>
          route.fulfill({ status: 200, contentType: "application/json", body: '{"stargazers_count":0}' }),
        );
        reducedPage.on("pageerror", (err) => {
          pageErrors.push(err.message || String(err));
        });
        reducedPage.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        await reducedPage.emulateMedia({ reducedMotion: "reduce" });
        await reducedPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await reducedPage.evaluate(() => window.scrollTo(0, 500));
        const reducedLaunchBtn = reducedPage.getByTestId("sandbox-physical-ai-btn");
        await reducedLaunchBtn.waitFor({ state: "visible", timeout: 25_000 });
        await reducedLaunchBtn.scrollIntoViewIfNeeded();
        await reducedLaunchBtn.click();
        await reducedPage.waitForFunction(
          () => {
            const bar = document.querySelector('[data-testid="sandbox-physical-ai-bar"]');
            const backend = bar?.getAttribute("data-backend") ?? "";
            return backend === "wasm" || backend === "analytic";
          },
          undefined,
          { timeout: 30_000 },
        );
        const reducedScrubber = reducedPage.locator('input[aria-label="Timeline scrubber"]').first();
        await reducedScrubber.waitFor({ state: "visible", timeout: 15_000 });
        const playBtn = reducedPage.getByRole("button", { name: "Play" }).first();
        await playBtn.waitFor({ state: "visible", timeout: 10_000 });
        const minAttr = await reducedScrubber.getAttribute("min");
        const initialScrubberVal = await reducedScrubber.inputValue();
        assert.strictEqual(
          Number(initialScrubberVal),
          Number(minAttr ?? 0),
          `Expected paused timeline at start (${minAttr ?? 0}s), got ${initialScrubberVal}`,
        );
        await reducedPage.waitForFunction(
          (startVal) => {
            const input = document.querySelector('input[aria-label="Timeline scrubber"]') as HTMLInputElement | null;
            return input !== null && Number(input.value) === startVal;
          },
          Number(initialScrubberVal),
          { timeout: 2_000 },
        );
      } finally {
        await reducedPage.close();
      }

      assert.strictEqual(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
      const criticalNotFound = notFoundUrls.filter(
        (u) => u.startsWith("/wasm/mujoco") || u.startsWith("/assets/docs-editor"),
      );
      assert.strictEqual(
        criticalNotFound.length,
        0,
        `Unexpected 404s for Physical AI / editor assets: ${JSON.stringify(criticalNotFound)}`,
      );
      const relevantConsoleErrors = consoleErrors.filter(
        (msg) =>
          !msg.includes("[LSP-server] [cstTreeWrapper]") &&
          !msg.includes("Failed to load resource: the server responded with a status of 404"),
      );
      assert.strictEqual(
        relevantConsoleErrors.length,
        0,
        `Unexpected console errors: ${relevantConsoleErrors.join("; ")}`,
      );
    } finally {
      if (browser) await browser.close();
      server.closeAllConnections?.();
      server.close();
    }
  });
});

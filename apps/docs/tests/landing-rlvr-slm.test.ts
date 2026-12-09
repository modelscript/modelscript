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

describe("@modelscript/docs landing page RLVR Arena & Train SLM E2E", () => {
  it("loads RLVR Arena, Verifier Agent JSON, Fix with Agent, and standalone WebGPU/WASM Pretrain + SFT + RLVR stages", async (t) => {
    const indexHtml = path.join(DIST_DIR, "index.html");
    if (!fs.existsSync(indexHtml)) {
      t.skip("VitePress dist/index.html not built; run pnpm --filter @modelscript/docs run build first");
      return;
    }

    const datasetsJson = path.join(DIST_DIR, "assets/slm-datasets/index.json");
    assert.ok(fs.existsSync(datasetsJson), "Expected staged assets/slm-datasets/index.json in dist");
    const coreWasm = path.join(DIST_DIR, "lsp/server/dist/modelscript-core.wasm");
    const slmWasm = path.join(DIST_DIR, "lsp/server/dist/slm-release.wasm");
    assert.ok(
      fs.existsSync(coreWasm) || fs.existsSync(slmWasm),
      "Expected staged lsp/server/dist/modelscript-core.wasm or slm-release.wasm in dist",
    );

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
      browser = await chromium.launch({
        headless: true,
        executablePath,
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
        timeout: 30_000,
      });
      const page = await browser.newPage({ viewport: { width: 1360, height: 920 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle", timeout: 45_000 });

      // 1. Wait for sandbox controls; skip if built with flagship defaults (FEATURE_FLAG_SANDBOX_AI disabled)
      const verifierToggle = page.getByTestId("sandbox-verifier-toggle");
      await verifierToggle.waitFor({ state: "visible", timeout: 20_000 });
      const rlvrBtn = page.getByTestId("sandbox-view-rlvr");
      if (!(await rlvrBtn.isVisible())) {
        t.skip("VitePress dist was built without FEATURE_FLAG_SANDBOX_AI=true");
        return;
      }
      const slmBtn = page.getByTestId("sandbox-view-slm");
      await rlvrBtn.waitFor({ state: "visible", timeout: 20_000 });
      await slmBtn.waitFor({ state: "visible", timeout: 20_000 });

      // 2. Open Verifier drawer & check Agent JSON payload
      await verifierToggle.click();
      await page.getByTestId("sandbox-verifier-pane").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("verifier-tab-agent").click();
      const jsonText = await page.getByTestId("agent-verifier-json").textContent();
      assert.ok(jsonText, "Expected Agent JSON payload to render");
      const parsedPayload = JSON.parse(jsonText) as {
        verified: boolean;
        reward: number;
        gates: Record<string, boolean>;
      };
      assert.equal(typeof parsedPayload.verified, "boolean");
      assert.equal(typeof parsedPayload.reward, "number");
      assert.ok(parsedPayload.gates && "glr_syntax" in parsedPayload.gates);

      // 3. Inject Fault -> Fix with Agent
      const injectBtn = page.locator("button:has-text('Inject Fault')").first();
      await injectBtn.click();
      const firstFaultOption = page.locator(".sb-fault-option").first();
      await firstFaultOption.waitFor({ state: "visible", timeout: 10_000 });
      await firstFaultOption.click();
      // Close the stackable fault dropdown so it doesn't cover the hint bar, and scroll card clear of sticky VPNav
      await page.keyboard.press("Escape");
      await page.locator(".sandbox-card").scrollIntoViewIfNeeded();
      await page.evaluate(() => window.scrollBy(0, -90));
      const fixWithAgentBtn = page.getByTestId("fix-with-agent-btn");
      await fixWithAgentBtn.waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForFunction(
        () => {
          const btn = document.querySelector("[data-testid='fix-with-agent-btn']") as HTMLButtonElement | null;
          return Boolean(btn && !btn.disabled);
        },
        { timeout: 20_000 },
      );
      await fixWithAgentBtn.click();
      await page.getByTestId("agent-fix-trace").locator("text=reward=1.00 PASS").waitFor({
        state: "visible",
        timeout: 20_000,
      });

      // 4. Switch to RLVR Arena
      await rlvrBtn.click();
      const rlvrPanel = page.getByTestId("docs-rlvr-arena-panel");
      await rlvrPanel.waitFor({ state: "visible", timeout: 20_000 });
      await rlvrPanel.locator("text=4-Gate").first().waitFor({ state: "visible", timeout: 20_000 });

      // 5. Switch to Train SLM & run Multi-Core SIMD Pretrain, Verified SFT, RLVR, and Export
      await slmBtn.click();
      const slmPanel = page.getByTestId("docs-slm-studio-panel");
      await slmPanel.waitFor({ state: "visible", timeout: 20_000 });
      await slmPanel.locator("text=@modelscript/tiny-engineering-chat-nano").first().waitFor({
        state: "visible",
        timeout: 15_000,
      });

      // Load the 2M-token pre-tokenized binary shard + 1,024-token BPE merges
      const loadShardBtn = slmPanel.getByTestId("slm-load-2m-shard-btn");
      await loadShardBtn.waitFor({ state: "visible", timeout: 15_000 });
      await loadShardBtn.click();
      await slmPanel.locator("text=2.0M tok · 1024 BPE").waitFor({ state: "visible", timeout: 20_000 });
      await slmPanel.getByTestId("slm-3min-i9-btn").waitFor({ state: "visible", timeout: 10_000 });

      // Keep E2E step count small (2 steps) on the 128d/4L model
      const stepsInput = slmPanel.locator("label:has-text('Steps:') input[type='number']");
      await stepsInput.fill("2");

      // Run Stage 1: WebGPU VRAM or Multi-Core SIMD128 fallback Pre-Train on the 2M-token binary shard
      await slmPanel.getByTestId("slm-multicore-simd-btn").click();
      await slmPanel.locator("text=/WebGPU VRAM.*complete:|Multi-core SIMD128.*complete:/").waitFor({
        state: "visible",
        timeout: 60_000,
      });
      await slmPanel.locator("text=Live Sample Completion").waitFor({ state: "visible", timeout: 15_000 });

      // Run Stage 2: Verified Q&A SFT
      await slmPanel.locator("button:has-text('2. Verified Q&A SFT')").click();
      await slmPanel.locator("button:has-text('Run Verified SFT')").click();
      await slmPanel.locator("text=SFT finished:").waitFor({ state: "visible", timeout: 30_000 });
      await slmPanel.locator("text=compiler filter: 12 kept / 4 rejected").waitFor({
        state: "visible",
        timeout: 15_000,
      });

      // Run Stage 3: RLVR (GRPO)
      await slmPanel.locator("button:has-text('3. RLVR Sandbox')").click();
      await slmPanel.locator("button:has-text('Run RLVR (GRPO)')").click();
      await slmPanel.locator("text=RLVR finished:").waitFor({ state: "visible", timeout: 30_000 });

      // Stage 4: Export GGUF
      await slmPanel.locator("button:has-text('4. Export GGUF / Chat')").click();
      await slmPanel.locator("button:has-text('Export GGUF & Register')").click();
      await slmPanel.locator("text=Stage 4 complete:").waitFor({ state: "visible", timeout: 20_000 });
      await slmPanel.locator("text=VALID").first().waitFor({ state: "visible", timeout: 10_000 });

      // Verify localStorage version index was written with v1
      const storedModelsRaw = await page.evaluate(() => window.localStorage.getItem("modelscript:local-models:v1"));
      assert.ok(storedModelsRaw, "Expected localStorage modelscript:local-models:v1 to be populated");
      const storedModels = JSON.parse(storedModelsRaw) as Array<{ modelId: string; version?: string; stage?: string }>;
      assert.ok(storedModels.length >= 1, "Expected at least 1 versioned local model");
      assert.equal(storedModels[0]?.version, "v1");
      assert.equal(storedModels[0]?.stage, "rlvr");

      // 6. Open Agent Chat drawer and run inference against the newly trained v1 model
      const chatToggle = page.getByTestId("sandbox-agent-chat-toggle");
      await chatToggle.click();
      await page.getByTestId("agent-chat-pane").waitFor({ state: "visible", timeout: 15_000 });
      const modelSelect = page.getByTestId("agent-chat-model-select");
      await modelSelect.waitFor({ state: "visible", timeout: 10_000 });
      const selectedModelId = await modelSelect.inputValue();
      assert.ok(selectedModelId.includes("@v1"), `Expected v1 model auto-selected, got: ${selectedModelId}`);

      await page.getByTestId("agent-chat-input").fill("Write a minimal Modelica PID controller");
      await page.getByTestId("agent-chat-send").click();
      await page.locator(".sb-chat-msg.is-assistant").first().waitFor({ state: "visible", timeout: 20_000 });
      const replyMeta = await page.locator(".sb-chat-msg.is-assistant .sb-chat-msg-meta").first().textContent();
      assert.ok(replyMeta?.includes("best-of-4"), `Expected best-of-4 verifier metadata, got: ${replyMeta}`);
      assert.ok(replyMeta?.includes("r="), `Expected reward score in metadata, got: ${replyMeta}`);

      assert.deepStrictEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(" | ")}`);
    } finally {
      if (browser) await browser.close();
      server.closeAllConnections?.();
      server.close();
    }
  });
});

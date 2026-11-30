// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ensureSharedWllamaEngine,
  listLocalGgufModels,
  registerLocalGgufModel,
  removeLocalGgufModel,
} from "@modelscript/editor/internal/local-ai-runtime.js";
import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import {
  createTrainerWorkerHandler,
  createWllamaOrWasmChatEngine,
  deleteCheckpoint,
  loadCheckpoint,
  loadSlmWasm,
  saveCheckpoint,
  validateGgufBinary,
  type FullPipelineResult,
  type TrainerWorkerResponse,
} from "@modelscript/webgpu-slm";
import react from "@vitejs/plugin-react";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { createServer, type Alias, type Plugin, type ViteDevServer } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

const WEB_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const VIRTUAL_ENTRY_URL = "/__webgpu_slm_e2e_entry.tsx";
const VIRTUAL_ENTRY_RESOLVED = path.join(WEB_ROOT, "__webgpu_slm_e2e_entry.tsx");

const CHROMIUM_CANDIDATES = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"] as const;

const SAMPLE_MODELICA_SOURCE = [
  "model ThermalRC",
  "  parameter Real R = 100.0;",
  "  parameter Real C = 0.01;",
  "  Real v(start = 5.0);",
  "equation",
  "  R * C * der(v) + v = 0.0;",
  "end ThermalRC;",
].join("\n");

function findChromiumExecutable(): string | null {
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function buildNodeShimAliases(webRoot: string): Alias[] {
  const nodeUrlShim = path.resolve(webRoot, "src/util/node-url-shim.ts");
  const nodeShims = path.resolve(webRoot, "src/util/node-shims.ts");
  return [
    { find: /^node:url$/, replacement: nodeUrlShim },
    { find: /^url$/, replacement: nodeUrlShim },
    { find: /^node:child_process$/, replacement: nodeShims },
    { find: /^child_process$/, replacement: nodeShims },
    { find: /^node:fs\/promises$/, replacement: nodeShims },
    { find: /^fs\/promises$/, replacement: nodeShims },
    { find: /^node:fs$/, replacement: nodeShims },
    { find: /^fs$/, replacement: nodeShims },
    { find: /^node:os$/, replacement: nodeShims },
    { find: /^os$/, replacement: nodeShims },
    { find: /^node:path$/, replacement: nodeShims },
    { find: /^path$/, replacement: nodeShims },
    { find: /^node:readline\/promises$/, replacement: nodeShims },
    { find: /^readline\/promises$/, replacement: nodeShims },
    { find: /^node:readline$/, replacement: nodeShims },
    { find: /^readline$/, replacement: nodeShims },
    { find: /^node:zlib$/, replacement: nodeShims },
    { find: /^zlib$/, replacement: nodeShims },
    { find: /^node:crypto$/, replacement: nodeShims },
    { find: /^crypto$/, replacement: nodeShims },
    { find: /^node:net$/, replacement: nodeShims },
    { find: /^net$/, replacement: nodeShims },
    { find: /^node:events$/, replacement: nodeShims },
    { find: /^events$/, replacement: nodeShims },
    { find: /^node:module$/, replacement: nodeShims },
    { find: /^module$/, replacement: nodeShims },
    { find: /^node:worker_threads$/, replacement: nodeShims },
    { find: /^worker_threads$/, replacement: nodeShims },
  ];
}

function buildVirtualEntrySource(): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { BaseStyles, ThemeProvider } from "@primer/react";
import { ModelScriptTrainingStudioPanel } from "@modelscript/editor/workbench/panels/ModelScriptTrainingStudioPanel.js";
import { EditorAiPanel } from "@modelscript/editor/workbench/panels/EditorAiPanel.js";
import type { EditorToolHost } from "@modelscript/editor/workbench/util/editor-tool-bridge.js";

const INITIAL_SOURCE = ${JSON.stringify(SAMPLE_MODELICA_SOURCE)};

function Harness(): React.ReactElement {
  const [sourceCode, setSourceCode] = useState(INITIAL_SOURCE);
  const [registeredModels, setRegisteredModels] = useState<string[]>([]);

  const toolHost: EditorToolHost = {
    getCode: () => sourceCode,
    getDialect: () => "modelica",
    getFileName: () => "ThermalRC.mo",
    getDiagnostics: () => [],
    applyCodeEdit: (newCode: string) => {
      setSourceCode(newCode);
      return { ok: true, previousCode: sourceCode, editedCode: newCode };
    },
    runFlatten: async () => ({ ok: true, variableCount: 1, equationCount: 1 }),
    runSimulate: async () => ({ ok: true, points: 10 }),
  };

  (window as unknown as Record<string, unknown>).__slmStudioE2e = {
    getRegisteredModels: () => registeredModels,
    inspectOpfs: async () => {
      if (!navigator.storage?.getDirectory) return { available: false, dirs: [] };
      const root = await navigator.storage.getDirectory();
      const dirs: Record<string, string[]> = {};
      for (const dirName of ["modelscript-slm-checkpoints", "modelscript-local-gguf"]) {
        try {
          const dir = await root.getDirectoryHandle(dirName, { create: false });
          const files: string[] = [];
          const iterable = dir as FileSystemDirectoryHandle & {
            entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
          };
          if (typeof iterable.entries === "function") {
            for await (const [name] of iterable.entries()) {
              files.push(name);
            }
          }
          dirs[dirName] = files;
        } catch {
          dirs[dirName] = [];
        }
      }
      return { available: true, dirs };
    },
  };

  return (
    <ThemeProvider colorMode="night">
      <BaseStyles>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 420px",
            width: "100vw",
            height: "100vh",
            background: "#0d1117",
            color: "#e6edf3",
          }}
        >
          <div data-testid="slm-studio-host" style={{ height: "100%", overflow: "hidden" }}>
            <ModelScriptTrainingStudioPanel
              documentUri="file:///ThermalRC.mo"
              dialect="modelica"
              sourceCode={sourceCode}
              colorMode="dark"
              apiBaseUrl=""
              onModelRegistered={(modelId) => {
                setRegisteredModels((prev) => [...prev, modelId]);
              }}
            />
          </div>
          <div data-testid="editor-ai-host" style={{ height: "100%", overflow: "hidden" }}>
            <EditorAiPanel
              isOpen={true}
              onClose={() => {}}
              colorMode="dark"
              toolHost={toolHost}
              fileName="ThermalRC.mo"
              dialect="modelica"
              diagnostics={[]}
              floating={false}
              width={420}
            />
          </div>
        </div>
      </BaseStyles>
    </ThemeProvider>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<Harness />);
}
`;
}

const VIRTUAL_LANGUAGE_UI_ID = "virtual:modelscript-language-ui";
const VIRTUAL_LANGUAGE_UI_RESOLVED = `\0${VIRTUAL_LANGUAGE_UI_ID}`;

function createVirtualEntryPlugin(): Plugin {
  return {
    name: "webgpu-slm-studio-e2e-virtual-entry",
    enforce: "pre",
    resolveId(id) {
      if (id === VIRTUAL_ENTRY_URL || id === VIRTUAL_ENTRY_RESOLVED) {
        return VIRTUAL_ENTRY_RESOLVED;
      }
      if (id === VIRTUAL_LANGUAGE_UI_ID || id === VIRTUAL_LANGUAGE_UI_RESOLVED) {
        return VIRTUAL_LANGUAGE_UI_RESOLVED;
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_ENTRY_RESOLVED) {
        return buildVirtualEntrySource();
      }
      if (id === VIRTUAL_LANGUAGE_UI_RESOLVED) {
        return `
export const LANGUAGE_PANEL_META = [];
export const EDITOR_PANEL_LOADERS = {};
export const ARTIFACT_PANEL_LOADERS = {};
export const LANGUAGE_STENCILS = {};
export const LANGUAGE_SIMULATION_CARDS = [];
export const LANGUAGE_TOOLBAR_BUTTONS = {};
`;
      }
      return null;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        if (reqPath === "/__webgpu-slm-e2e.html") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>WebGPU SLM Studio E2E</title>
    <style>
      html, body, #root {
        margin: 0;
        padding: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: #0d1117;
      }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${VIRTUAL_ENTRY_URL}"></script>
  </body>
</html>`);
          return;
        }
        if (reqPath === "/api/v1/editor/providers") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(
            JSON.stringify({
              airgapMode: false,
              defaultModel: "mock-cloud",
              ollamaQualityModel: "mock-ollama",
            }),
          );
          return;
        }
        if (reqPath === "/api/v1/packages" || reqPath === "/api/v1/libraries") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(
            JSON.stringify({
              packages: [
                {
                  name: "@modelica/thermal-rc",
                  latestVersion: "1.0.0",
                  language: "modelica",
                  description: "First-order thermal RC decay benchmark",
                  sourceSnippet: SAMPLE_MODELICA_SOURCE,
                },
              ],
            }),
          );
          return;
        }
        if (reqPath === "/api/v1/rlhf/sft-pack") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ items: [] }));
          return;
        }
        next();
      });
    },
  };
}

describe("WebGPU SLM Studio Stream 2 Integration", () => {
  test("runs Worker 4-stage pipeline, OPFS checkpoint, GGUF export, and local GGUF chat fallback", async () => {
    const wasm = await loadSlmWasm();
    const recipe: SlmTrainingRecipeV1 = {
      schema: "modelscript.slm-recipe.v1",
      id: "slm-stream2-node-test",
      name: "stream2-node-test",
      target: "browser-webgpu",
      model: {
        mode: "nano-scratch",
        arch: "llama",
        vocabSize: 512,
        dim: 64,
        nLayers: 2,
        nHeads: 4,
        nKvHeads: 4,
        ffnDim: 128,
        seqLen: 64,
      },
      pretrain: {
        datasetRefs: ["editor-buffer:modelica"],
        steps: 3,
        microBatchSize: 1,
        gradAccumSteps: 1,
        lr: 0.001,
        weightDecay: 0.01,
      },
      sft: {
        qaPackRefs: ["rlhf-sft-pack:modelica"],
        requireCompilerVerified: true,
        minUpvotes: 0,
        epochs: 1,
        lr: 0.0005,
      },
      rlvr: {
        algorithm: "grpo",
        envRefs: [{ envId: "modelica-4gate", version: "1.0.0", seedRange: [1, 20] }],
        groupSize: 2,
        maxCompletionTokens: 12,
        klBeta: 0.04,
        steps: 2,
        lr: 0.0002,
      },
      export: {
        format: "gguf-q8_0",
        generateOllamaModelfile: true,
        registerInEditorChat: true,
      },
    };

    const messages: TrainerWorkerResponse[] = [];
    const handler = createTrainerWorkerHandler((msg) => {
      messages.push(msg);
    });

    await handler({
      id: "job-stream2",
      type: "start",
      recipe,
      quantOverride: "q8_0",
      input: {
        corpusTexts: [SAMPLE_MODELICA_SOURCE],
        qaExamples: [
          {
            question: "What does R * C * der(v) + v = 0 model?",
            answer: "First-order RC exponential decay.",
            verified: true,
          },
        ],
        rlvrPrompts: [
          {
            envId: "modelica-4gate",
            seed: 42,
            prompt: "model RC\n  Real v;\nequation\n",
          },
        ],
        verifierOptions: { dialect: "modelica" },
        wasm,
      },
    });

    const stagesSeen = new Set(messages.filter((m) => m.type === "progress").map((m) => m.progress?.stage));
    assert.ok(stagesSeen.has("pretrain"), "expected pretrain progress event");
    assert.ok(stagesSeen.has("sft"), "expected sft progress event");
    assert.ok(stagesSeen.has("rlvr"), "expected rlvr progress event");
    assert.ok(stagesSeen.has("export"), "expected export progress event");

    const doneMsg = messages.find((m) => m.type === "done");
    assert.ok(doneMsg && doneMsg.result && "artifacts" in doneMsg.result, "expected FullPipelineResult done message");
    const result = doneMsg.result as FullPipelineResult;

    const ggufCheck = validateGgufBinary(wasm, result.artifacts.ggufBytes);
    assert.equal(ggufCheck.valid, true);
    assert.equal(ggufCheck.version, 3);
    assert.ok(ggufCheck.tensorCount > 0);
    assert.ok(result.artifacts.ollamaModelfile.includes("FROM "));

    // Checkpoint round-trip (in-memory fallback in Node)
    await saveCheckpoint(recipe.id, {
      version: 1,
      recipeId: recipe.id,
      stage: "export",
      step: 1,
      savedAtIso: new Date().toISOString(),
      loss: result.rlvr.finalLoss,
      vocabTokens: result.artifacts.vocabTokens,
    });
    const loadedCkpt = await loadCheckpoint(recipe.id);
    assert.ok(loadedCkpt);
    assert.equal(loadedCkpt.stage, "export");
    await deleteCheckpoint(recipe.id);
    assert.equal(await loadCheckpoint(recipe.id), null);

    // Local GGUF registration + EditorAiPanel engine dispatch via WASM-Nano fallback
    const modelId = "local-gguf/stream2-node-test:q8_0";
    await removeLocalGgufModel(modelId);
    try {
      await registerLocalGgufModel({
        modelId,
        modelName: "stream2-node-test (q8_0)",
        ggufBytes: result.artifacts.ggufBytes,
        quantFormat: "q8_0",
        ollamaModelfile: result.artifacts.ollamaModelfile,
        createdAtIso: new Date().toISOString(),
        recipeId: recipe.id,
      });

      const listed = await listLocalGgufModels();
      assert.ok(listed.some((m) => m.modelId === modelId));

      const sharedEngine = await ensureSharedWllamaEngine(modelId, async (record) =>
        createWllamaOrWasmChatEngine({
          ggufBytes: record.ggufBytes,
          wasm,
          modelName: record.modelName,
          preferWllama: true,
        }),
      );
      assert.ok(sharedEngine);
      assert.equal(sharedEngine.kind, "wllama-gguf");

      const completion = await sharedEngine.engine.chat.completions.create({
        messages: [
          { role: "system", content: "You are a concise modelica modeling assistant." },
          { role: "user", content: "Check ThermalRC equation" },
        ],
        temperature: 0.2,
        max_tokens: 16,
        stream: false,
      });
      assert.equal(completion.choices?.length, 1);
      assert.equal(typeof completion.choices?.[0]?.message?.content, "string");
    } finally {
      await removeLocalGgufModel(modelId);
    }
  });

  test("renders ModelScriptTrainingStudioPanel WebGPU SLM tab, trains 4 stages in Chromium, persists OPFS, and dispatches in EditorAiPanel", async (t) => {
    const executablePath = findChromiumExecutable();
    if (!executablePath) {
      t.skip("No Chromium binary found at /usr/bin/chromium{,-browser}");
      return;
    }

    let viteServer: ViteDevServer | null = null;
    let browser: Browser | null = null;
    let context: BrowserContext | null = null;

    try {
      viteServer = await createServer({
        root: WEB_ROOT,
        cacheDir: path.resolve(WEB_ROOT, "node_modules/.vite-webgpu-slm-e2e"),
        configFile: false,
        logLevel: "error",
        define: {
          "process.env": {},
          "process.browser": true,
          "process.versions": {},
          __AVAILABLE_FILE_ICONS__: JSON.stringify({}),
        },
        optimizeDeps: {
          entries: [VIRTUAL_ENTRY_URL],
          exclude: ["@modelscript/webgpu-slm"],
        },
        server: {
          port: 0,
          strictPort: false,
          host: "127.0.0.1",
          hmr: false,
          watch: null,
          fs: { allow: [REPO_ROOT] },
        },
        resolve: {
          alias: [...buildNodeShimAliases(WEB_ROOT), { find: "@", replacement: path.resolve(WEB_ROOT, "src") }],
          dedupe: ["react", "react-dom", "react-router-dom", "styled-components", "@primer/react"],
        },
        plugins: [createVirtualEntryPlugin(), react(), tsconfigPaths({ root: WEB_ROOT })],
      });
      await viteServer.listen();
      const address = viteServer.httpServer?.address();
      if (!address || typeof address === "string") {
        throw new Error("Failed to bind Vite test server");
      }
      const baseUrl = `http://127.0.0.1:${address.port}`;

      browser = await chromium.launch({
        executablePath,
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      context = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1 });
      const page: Page = await context.newPage();

      const pageErrors: string[] = [];
      page.on("pageerror", (err) => {
        console.error("[webgpu-slm-e2e pageerror]", err.message);
        pageErrors.push(err.message);
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          console.error("[webgpu-slm-e2e console.error]", msg.text());
        }
      });

      await page.goto(`${baseUrl}/__webgpu-slm-e2e.html`, { waitUntil: "domcontentloaded", timeout: 45000 });
      assert.deepEqual(pageErrors, [], `Unexpected pageerror on load: ${pageErrors.join(" | ")}`);

      const studioHost = page.getByTestId("slm-studio-host");
      const aiHost = page.getByTestId("editor-ai-host");

      // 1. Switch to "WebGPU SLM" tab inside ModelScriptTrainingStudioPanel
      const slmTabBtn = studioHost.getByRole("button", { name: "WebGPU SLM" });
      await slmTabBtn.waitFor({ state: "visible", timeout: 45000 });
      await slmTabBtn.click();

      await studioHost.getByText("Browser WebGPU SLM Studio").waitFor({ state: "visible", timeout: 10000 });

      // Configure custom model name & run full 4-stage pipeline
      const modelNameInput = studioHost.getByLabel("Model Name");
      await modelNameInput.fill("e2e-thermal-nano");

      const runAllBtn = studioHost.getByRole("button", { name: "▶ Run All 4 Stages" });
      await runAllBtn.click();

      // 2. Wait for all 4 stages (Pretrain -> SFT -> RLVR -> GGUF Export) to finish
      await studioHost.getByText(/Full 4-stage pipeline finished/).waitFor({ state: "visible", timeout: 30000 });
      await studioHost.getByText("Registered: local-gguf/e2e-thermal-nano:q8_0").waitFor({
        state: "visible",
        timeout: 10000,
      });
      await studioHost.getByText("VALID").waitFor({ state: "visible", timeout: 5000 });
      await studioHost.getByText(/OPFS Checkpoint:/).waitFor({ state: "visible", timeout: 5000 });

      // Verify onModelRegistered callback fired on ModelScriptTrainingStudioPanel
      const registered = await page.evaluate(() =>
        (
          window as unknown as { __slmStudioE2e: { getRegisteredModels: () => string[] } }
        ).__slmStudioE2e.getRegisteredModels(),
      );
      assert.ok(registered.includes("local-gguf/e2e-thermal-nano:q8_0"));

      // 3. Exercise Stage 4 browser chat sandbox (wllama / WASM-Nano fallback)
      await studioHost.getByRole("button", { name: "Send" }).click();
      await studioHost.getByText(/^\[(wasm-nano|wllama)\]/).waitFor({ state: "visible", timeout: 15000 });

      // 4. Verify EditorAiPanel picked up the local GGUF model and dispatches chat through it
      const engineSelect = aiHost.locator("#modelscript-ai-mode");
      await engineSelect.locator('option[value="gguf:local-gguf/e2e-thermal-nano:q8_0"]').waitFor({
        state: "attached",
        timeout: 10000,
      });
      await engineSelect.selectOption("gguf:local-gguf/e2e-thermal-nano:q8_0");
      await aiHost.getByText("local-gguf", { exact: true }).waitFor({ state: "visible", timeout: 5000 });

      const aiTextarea = aiHost.getByPlaceholder("Ask about this model, fix errors, or simulate…");
      await aiTextarea.fill("Check ThermalRC equation der(v)");
      await aiTextarea.press("Enter");

      await aiHost.getByText(/local · e2e-thermal-nano \(q8_0\)/).waitFor({ state: "visible", timeout: 15000 });

      // 5. Verify OPFS persistence in Chromium for both checkpoints and GGUF models
      const opfsState = await page.evaluate(() =>
        (
          window as unknown as {
            __slmStudioE2e: { inspectOpfs: () => Promise<{ available: boolean; dirs: Record<string, string[]> }> };
          }
        ).__slmStudioE2e.inspectOpfs(),
      );
      if (opfsState.available) {
        assert.ok(
          (opfsState.dirs["modelscript-slm-checkpoints"]?.length ?? 0) > 0,
          "expected OPFS checkpoint file in modelscript-slm-checkpoints",
        );
        assert.ok(
          (opfsState.dirs["modelscript-local-gguf"]?.length ?? 0) > 0,
          "expected OPFS GGUF files in modelscript-local-gguf",
        );
      }

      assert.deepEqual(pageErrors, [], `Unexpected pageerror during E2E: ${pageErrors.join(" | ")}`);
    } finally {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      await viteServer?.close().catch(() => {});
    }
  });
});

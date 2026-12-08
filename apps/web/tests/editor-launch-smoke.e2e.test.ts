// SPDX-License-Identifier: AGPL-3.0-or-later

import react from "@vitejs/plugin-react";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { createServer, type Alias, type Plugin, type ViteDevServer } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

const WEB_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const VIRTUAL_ENTRY_URL = "/__editor_launch_smoke_entry.tsx";
const VIRTUAL_ENTRY_RESOLVED = path.join(WEB_ROOT, "__editor_launch_smoke_entry.tsx");

const CHROMIUM_CANDIDATES = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"] as const;

function findChromiumExecutable(): string | null {
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  try {
    const pwExecutable = chromium.executablePath();
    if (pwExecutable && fs.existsSync(pwExecutable)) {
      return pwExecutable;
    }
  } catch {
    // Fall through if Playwright has no installed Chromium binary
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
import "@fontsource/inter/400.css";
import "@fontsource/inter/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@modelscript/design-tokens/components.css";
import "@modelscript/design-tokens/tokens.css";
import { BaseStyles, ThemeProvider } from "@primer/react";
import React, { Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { AuthProvider } from "./src/AuthContext.tsx";
import { CapabilitiesProvider } from "./src/CapabilitiesContext.tsx";
import { ToastProvider } from "./src/components/ToastContext.tsx";
import { WebEditorHostBridge } from "./src/components/WebEditorHostBridge.tsx";
import { FeatureFlagProvider } from "./src/FeatureFlagContext.tsx";
import { InstanceBrandingProvider } from "./src/InstanceBrandingContext.tsx";
import { ModelingPreferencesProvider } from "./src/ModelingPreferencesContext.tsx";
import { ThemeContextProvider, useTheme } from "./src/theme.ts";
import "./src/index.css";

if (typeof window !== "undefined") {
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason as { name?: string; message?: string } | null | undefined;
    if (
      reason &&
      (reason.name === "Canceled" ||
        reason.message === "Canceled" ||
        reason.name === "CancellationError" ||
        (typeof reason.message === "string" && reason.message.includes("Canceled")))
    ) {
      event.preventDefault();
    }
  });
}

const ModelScriptEditorPage = React.lazy(() => import("./src/pages/ModelScriptEditorPage.tsx"));
const EmbedModelScriptEditorPage = React.lazy(() => import("./src/pages/EmbedModelScriptEditorPage.tsx"));

function RouterShell(): React.ReactElement {
  const { theme } = useTheme();
  return (
    <ThemeProvider colorMode={theme === "dark" ? "night" : "day"}>
      <BaseStyles style={{ minHeight: "100vh", backgroundColor: "#0a0f1c", color: "#f8fafc" }}>
        <div id="portal-root" />
        <ToastProvider>
          <BrowserRouter>
            <WebEditorHostBridge>
              <Suspense
                fallback={
                  <div data-testid="editor-smoke-loading" style={{ padding: 24, color: "#94a3b8" }}>
                    Loading…
                  </div>
                }
              >
                <Routes>
                  <Route path="/editor" element={<ModelScriptEditorPage />} />
                  <Route path="/embed/editor" element={<EmbedModelScriptEditorPage />} />
                  <Route path="*" element={<ModelScriptEditorPage />} />
                </Routes>
              </Suspense>
            </WebEditorHostBridge>
          </BrowserRouter>
        </ToastProvider>
      </BaseStyles>
    </ThemeProvider>
  );
}

function App(): React.ReactElement {
  return (
    <ThemeContextProvider>
      <InstanceBrandingProvider>
        <CapabilitiesProvider>
          <AuthProvider>
            <FeatureFlagProvider>
              <ModelingPreferencesProvider>
                <RouterShell />
              </ModelingPreferencesProvider>
            </FeatureFlagProvider>
          </AuthProvider>
        </CapabilitiesProvider>
      </InstanceBrandingProvider>
    </ThemeContextProvider>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
`;
}

const VIRTUAL_LANGUAGE_UI_ID = "virtual:modelscript-language-ui";
const VIRTUAL_LANGUAGE_UI_RESOLVED = `\0${VIRTUAL_LANGUAGE_UI_ID}`;

function createVirtualHarnessPlugin(): Plugin {
  const coreWasmPath = path.resolve(REPO_ROOT, "packages/dsl/dist/modelscript-core.wasm");
  const runtimeWasmPath = path.resolve(REPO_ROOT, "packages/runtime/build/release.wasm");
  const lspWorkerClassicPath = path.resolve(REPO_ROOT, "packages/lsp/dist/browser/browserServerMain.js");
  const lspEsmRoot = path.resolve(REPO_ROOT, "packages/lsp/dist/esm");
  const entrySource = buildVirtualEntrySource();

  const spaRoutes = new Set(["/", "/editor", "/embed/editor"]);

  return {
    name: "editor-launch-smoke-virtual-harness",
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
        return entrySource;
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

        if (reqPath === "/__embed_host.html") {
          const url = new URL(req.url ?? "/__embed_host.html", "http://127.0.0.1");
          const embedPath = url.searchParams.get("embed") || "/embed/editor?lang=modelica";
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(`<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Embed Host Smoke</title>
    <style>html, body, iframe { margin: 0; padding: 0; width: 100%; height: 100%; border: 0; }</style>
  </head>
  <body>
    <script>
      window.__embedMessages = [];
      window.addEventListener("message", (event) => {
        if (event.data && event.data.namespace === "modelscript-embed") {
          window.__embedMessages.push(event.data);
        }
      });
    </script>
    <iframe id="embed-frame" src="${embedPath}&parentOrigin=${encodeURIComponent(url.searchParams.get("origin") || "")}"></iframe>
  </body>
</html>`);
          return;
        }

        if (reqPath.startsWith("/api/")) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          if (reqPath === "/api/v1/analytics/pageview" || reqPath === "/api/v1/analytics/client-error") {
            res.statusCode = 204;
            res.end();
            return;
          }
          if (reqPath === "/api/v1/libraries/models/stream") {
            res.statusCode = 200;
            res.end(
              JSON.stringify({
                total: 0,
                offset: 0,
                limit: 48,
                hasMore: false,
                models: [],
                availablePackages: [],
                packageDependencies: {},
              }),
            );
            return;
          }
          if (reqPath === "/api/v1/libraries" || reqPath === "/api/v1/packages") {
            res.statusCode = 200;
            res.end(JSON.stringify({ packages: [], total: 0 }));
            return;
          }
          if (reqPath === "/api/v1/auth/me") {
            res.statusCode = 200;
            res.end(JSON.stringify({ user: null }));
            return;
          }
          res.statusCode = 200;
          res.end("{}");
          return;
        }

        if (reqPath.startsWith("/lsp/server/dist/esm/") && reqPath.endsWith(".js")) {
          const relPath = reqPath.slice("/lsp/server/dist/esm/".length);
          const fullPath = path.resolve(lspEsmRoot, relPath);
          if (fullPath.startsWith(lspEsmRoot + path.sep) && fs.existsSync(fullPath)) {
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/javascript; charset=utf-8");
            fs.createReadStream(fullPath).pipe(res);
            return;
          }
        }
        if (reqPath === "/lsp/server/dist/modelscript-core.wasm") {
          const resolved = fs.existsSync(coreWasmPath) ? coreWasmPath : runtimeWasmPath;
          if (fs.existsSync(resolved)) {
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/wasm");
            fs.createReadStream(resolved).pipe(res);
            return;
          }
        }
        if (reqPath === "/lsp/server/dist/release.wasm" && fs.existsSync(runtimeWasmPath)) {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/wasm");
          fs.createReadStream(runtimeWasmPath).pipe(res);
          return;
        }
        if (reqPath === "/lsp/server/dist/browserServerMain.js" && fs.existsSync(lspWorkerClassicPath)) {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/javascript; charset=utf-8");
          fs.createReadStream(lspWorkerClassicPath).pipe(res);
          return;
        }
        if (reqPath === "/lsp/server/dist/languages-manifest.json") {
          const manifest = [{ id: "modelica", extensions: [".mo"], tables: "modelica.tables.bin" }];
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify(manifest));
          return;
        }
        if (reqPath.startsWith("/lsp/server/dist/") && reqPath.endsWith(".tables.bin")) {
          const lang = reqPath.slice("/lsp/server/dist/".length, -".tables.bin".length);
          if (/^[a-z0-9-]+$/i.test(lang)) {
            const distTables = path.resolve(REPO_ROOT, "languages", lang, "dist/parser.tables.bin");
            if (fs.existsSync(distTables)) {
              res.statusCode = 200;
              res.setHeader("Content-Type", "application/octet-stream");
              fs.createReadStream(distTables).pipe(res);
              return;
            }
          }
        }
        if (reqPath.startsWith("/lsp/server/dist/") && reqPath.endsWith(".wasm")) {
          const lang = reqPath.slice("/lsp/server/dist/".length, -".wasm".length);
          if (/^[a-z0-9-]+$/i.test(lang)) {
            const distWasm = path.resolve(REPO_ROOT, "languages", lang, "dist/parser.wasm");
            const rootWasm = path.resolve(REPO_ROOT, "languages", lang, "parser.wasm");
            const found = fs.existsSync(distWasm) ? distWasm : fs.existsSync(rootWasm) ? rootWasm : null;
            if (found) {
              res.statusCode = 200;
              res.setHeader("Content-Type", "application/wasm");
              fs.createReadStream(found).pipe(res);
              return;
            }
          }
        }
        if (reqPath.startsWith("/lsp/server/dist/") && reqPath.endsWith(".bindings.js")) {
          const lang = reqPath.slice("/lsp/server/dist/".length, -".bindings.js".length);
          if (/^[a-z0-9-]+$/i.test(lang)) {
            const distBindings = path.resolve(REPO_ROOT, "languages", lang, "dist/src-gen/bindings.js");
            const srcBindings = path.resolve(REPO_ROOT, "languages", lang, "src-gen/bindings.js");
            const found = fs.existsSync(distBindings) ? distBindings : fs.existsSync(srcBindings) ? srcBindings : null;
            if (found) {
              res.statusCode = 200;
              res.setHeader("Content-Type", "application/javascript; charset=utf-8");
              fs.createReadStream(found).pipe(res);
              return;
            }
          }
        }
        if (reqPath.startsWith("/lsp/server/dist/")) {
          const fileName = path.basename(reqPath);
          const fallbackPaths: Record<string, string> = {
            "ModelicaStandardLibrary_v4.1.0.zip": path.resolve(REPO_ROOT, "scripts/ModelicaStandardLibrary_v4.1.0.zip"),
            "msl-icons.json.gz": path.resolve(REPO_ROOT, "packages/lsp/dist/msl-icons.json.gz"),
            "sql-wasm-browser.wasm": path.resolve(REPO_ROOT, "node_modules/sql.js/dist/sql-wasm-browser.wasm"),
          };
          const mapped = fallbackPaths[fileName];
          if (mapped && fs.existsSync(mapped)) {
            res.statusCode = 200;
            fs.createReadStream(mapped).pipe(res);
            return;
          }
          res.statusCode = 404;
          res.end("Not found");
          return;
        }

        if (req.method === "GET" && spaRoutes.has(reqPath)) {
          const rawHtml = `<!DOCTYPE html>
<html lang="en" data-theme="dark" data-color-mode="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ModelScript Editor Launch Smoke</title>
    <style>
      html, body, #root {
        margin: 0;
        padding: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: #0a0f1c;
        color: #f8fafc;
      }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${VIRTUAL_ENTRY_URL}"></script>
  </body>
</html>`;
          void server
            .transformIndexHtml(req.url ?? "/editor", rawHtml)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(html);
            })
            .catch((err) => {
              next(err);
            });
          return;
        }

        next();
      });
    },
  };
}

describe("Editor Launch Smoke — Real Headless Chromium E2E", () => {
  let executablePath: string | null = null;
  let server: ViteDevServer | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let baseUrl = "";

  before(async () => {
    executablePath = findChromiumExecutable();
    if (!executablePath) {
      if (process.env.CI === "true") {
        throw new Error(
          "No Chromium binary available for Playwright E2E in CI (checked system candidates and chromium.executablePath())",
        );
      }
      return;
    }

    server = await createServer({
      configFile: false,
      root: WEB_ROOT,
      publicDir: path.resolve(WEB_ROOT, "public"),
      cacheDir: path.resolve(WEB_ROOT, "node_modules/.vite-editor-launch-smoke-e2e"),
      logLevel: "error",
      plugins: [createVirtualHarnessPlugin(), react(), tsconfigPaths({ root: WEB_ROOT })],
      define: {
        "process.env": {},
        "process.browser": true,
        "process.versions": {},
        __AVAILABLE_FILE_ICONS__: JSON.stringify({}),
        __APP_RELEASE__: JSON.stringify("e2e-smoke"),
      },
      resolve: {
        alias: buildNodeShimAliases(WEB_ROOT),
        dedupe: ["react", "react-dom", "react-router-dom", "styled-components", "@primer/react", "three"],
      },
      optimizeDeps: {
        entries: ["src/pages/ModelScriptEditorPage.tsx", "src/pages/EmbedModelScriptEditorPage.tsx"],
        holdUntilCrawlEnd: true,
      },
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
        // Disable HMR so Vite never triggers a mid-test full-page reload when
        // lazy chunks/deps are discovered on a cold CI cache.
        hmr: false,
      },
    });

    await server.listen();
    const addr = server.httpServer?.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Vite dev server did not bind an ephemeral TCP port");
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });
    context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
  });

  after(async () => {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
  });

  test(
    "Test 1 — /editor boots directly into Instant Canvas model, opens gallery via + New, and loads Multi-File Wind Turbine with 0 errors",
    { timeout: 120_000 },
    async (t) => {
      if (!executablePath || !context) {
        if (process.env.CI === "true") {
          assert.fail("No Chromium binary available for Playwright E2E in CI");
        }
        t.skip("No Chromium binary available for Playwright E2E");
        return;
      }

      const page: Page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      try {
        await page.goto(`${baseUrl}/editor`, { waitUntil: "domcontentloaded" });

        // Instant Canvas boot: editor navbar & workspace render directly without a blocking gallery modal
        const newModelBtn = page.locator('[data-testid="modelscript-new-model-btn"]');
        await newModelBtn.waitFor({ state: "visible", timeout: 30_000 });

        const galleryModal = page.locator('[data-testid="template-gallery-modal"]');
        assert.equal(
          await galleryModal.isVisible(),
          false,
          "Instant Canvas boot on /editor must not open a blocking template gallery modal",
        );

        // Verify a working starter model (OffshoreWindTurbine5MW / HERO_EXAMPLES[0]) is loaded directly on boot
        const titleInput = page.locator('input[aria-label="Model title"]');
        await titleInput.waitFor({ state: "visible", timeout: 15_000 });
        const initialTitle = await titleInput.inputValue();
        assert.ok(
          initialTitle.trim().length > 0 && initialTitle !== "Untitled Workspace",
          `Expected Instant Canvas to boot into a working model, got title=${JSON.stringify(initialTitle)}`,
        );

        await page.waitForFunction(() => performance.getEntriesByName("editor:lsp-ready").length > 0, {
          timeout: 35_000,
        });
        await page.getByText("No problems").first().waitFor({ state: "visible", timeout: 45_000 });

        // Open the gallery via "+ New" and load Multi-File Wind Turbine Drivetrain Package
        await newModelBtn.click();
        try {
          await galleryModal.waitFor({ state: "visible", timeout: 10_000 });
        } catch {
          // If a transient re-render swallowed the first click on a slow CI runner, retry once.
          await newModelBtn.click();
          try {
            await galleryModal.waitFor({ state: "visible", timeout: 15_000 });
          } catch (err) {
            const domState = await page.evaluate(() => ({
              dialogs: Array.from(document.querySelectorAll('[role="dialog"]')).map((el) =>
                el.textContent?.slice(0, 200),
              ),
              hasNewBtn: Boolean(document.querySelector('[data-testid="modelscript-new-model-btn"]')),
            }));
            throw new Error(
              `${err instanceof Error ? err.message : String(err)}\nDOM state: ${JSON.stringify(domState)}`,
            );
          }
        }

        const searchInput = galleryModal.locator('input[placeholder*="Search ModelScript models"]');
        await searchInput.fill("Multi-File Wind Turbine");

        const windTurbineCard = page.locator('[data-testid="template-card-modelica-05-wind-turbine-drivetrain"]');
        await windTurbineCard.waitFor({ state: "visible", timeout: 15_000 });
        await windTurbineCard.click();

        await galleryModal.waitFor({ state: "detached", timeout: 15_000 });

        // Verify multi-file workspace files are mounted in the project tree
        await page.getByText("WindTurbine.mo").first().waitFor({ state: "visible", timeout: 20_000 });
        await page.getByText("Gearbox.mo").first().waitFor({ state: "visible", timeout: 20_000 });
        await page.getByText("Generator.mo").first().waitFor({ state: "visible", timeout: 20_000 });

        // Wait for LSP worker ready performance mark and 0 diagnostic errors
        await page.waitForFunction(() => performance.getEntriesByName("editor:lsp-ready").length > 0, {
          timeout: 35_000,
        });

        // Give diagnostics settle time after multi-file didOpen, then verify "No problems" (0 errors)
        try {
          await page.getByText("No problems").first().waitFor({ state: "visible", timeout: 45_000 });
        } catch (err) {
          const diagText = await page.evaluate(() => {
            const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).map((el) =>
              el.textContent?.slice(0, 200),
            );
            const diagPanel =
              document.querySelector('[aria-label="Diagnostics"]')?.textContent ?? document.body.innerText.slice(-1000);
            return { dialogs, diagPanel };
          });
          throw new Error(
            `${err instanceof Error ? err.message : String(err)}\nDOM diagnostics: ${JSON.stringify(diagText)}`,
          );
        }

        assert.deepEqual(pageErrors, [], `Uncaught pageerror exceptions on /editor: ${pageErrors.join("; ")}`);
      } finally {
        await page.close().catch(() => undefined);
      }
    },
  );

  test("Test 2 — /embed/editor posts EMBED_READY to parent window", { timeout: 90_000 }, async (t) => {
    if (!executablePath || !context) {
      if (process.env.CI === "true") {
        assert.fail("No Chromium binary available for Playwright E2E in CI");
      }
      t.skip("No Chromium binary available for Playwright E2E");
      return;
    }

    const page: Page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      const hostUrl = `${baseUrl}/__embed_host.html?embed=${encodeURIComponent("/embed/editor?lang=modelica")}&origin=${encodeURIComponent(baseUrl)}`;
      await page.goto(hostUrl, { waitUntil: "domcontentloaded" });

      await page.waitForFunction(
        () => {
          const msgs = (window as unknown as { __embedMessages?: Array<{ type?: string }> }).__embedMessages;
          return Array.isArray(msgs) && msgs.some((m) => m.type === "EMBED_READY");
        },
        { timeout: 45_000 },
      );

      const readyMsg = await page.evaluate(() => {
        const msgs = (window as unknown as { __embedMessages?: Array<Record<string, unknown>> }).__embedMessages ?? [];
        return msgs.find((m) => m.type === "EMBED_READY") ?? null;
      });

      assert.ok(readyMsg, "Expected EMBED_READY postMessage from /embed/editor iframe");
      assert.equal(readyMsg.namespace, "modelscript-embed");
      assert.equal(readyMsg.protocolVersion, 1);
      assert.ok(Array.isArray(readyMsg.capabilities) && readyMsg.capabilities.length > 0);
      assert.deepEqual(pageErrors, [], `Uncaught pageerror exceptions on /embed/editor: ${pageErrors.join("; ")}`);
    } finally {
      await page.close().catch(() => undefined);
    }
  });
});

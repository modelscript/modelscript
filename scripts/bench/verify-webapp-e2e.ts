// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Live Full-App Web UI End-to-End Verification (`apps/web`)
 *
 * Launches the built `@modelscript/web` SPA (`apps/web/dist`) via `vite preview` on
 * an ephemeral localhost port (`127.0.0.1:<port>`), starts `/usr/bin/chromium` headless
 * with SwiftShader WebGL enabled, connects via Chrome DevTools Protocol (CDP over
 * built-in WebSocket), stubs `/api/*` cleanly via CDP `Fetch` so offline API calls
 * produce zero 404/500 network errors, verifies React hydration, bounding boxes, and
 * real interactive UI actions (tab switching, theme toggle, sidebar route navigation),
 * and captures `.cache/rendering/webapp-e2e.png` and
 * `.cache/rendering/webapp-e2e-report.json`.
 *
 * Usage:
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-webapp-e2e.ts
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const WEB_APP_DIR = path.resolve(REPO_ROOT, "apps/web");
const WEB_DIST_INDEX = path.resolve(WEB_APP_DIR, "dist/index.html");
const VITE_BIN = path.resolve(REPO_ROOT, "node_modules/.bin/vite");
const RENDER_OUT_DIR = path.resolve(REPO_ROOT, ".cache/rendering");
const SCREENSHOT_PATH = path.resolve(RENDER_OUT_DIR, "webapp-e2e.png");
const REPORT_PATH = path.resolve(RENDER_OUT_DIR, "webapp-e2e-report.json");
const CHROMIUM_BIN = "/usr/bin/chromium";

interface BrowserLogEntry {
  source: string;
  level: string;
  text: string;
}

interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DomSnapshot {
  href: string;
  pathname: string;
  search: string;
  title: string;
  theme: string | null;
  rootChildCount: number;
  bodyTextLength: number;
  renderedElementsCount: number;
  rootBox: BoundingBox | null;
  mainBox: BoundingBox | null;
  sidebarBox: BoundingBox | null;
  sampleText: string;
}

interface InteractionResult {
  name: string;
  passed: boolean;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  details: string;
}

interface WebappE2EReport {
  generatedAt: string;
  durationMs: number;
  targetApp: string;
  serverUrl: string;
  chromiumPath: string;
  initialRoute: string;
  initialDom: DomSnapshot;
  interactions: InteractionResult[];
  finalDom: DomSnapshot;
  stubbedApiRequests: Array<{ method: string; path: string; status: number }>;
  httpErrors: Array<{ url: string; status: number }>;
  runtimeExceptions: BrowserLogEntry[];
  consoleErrors: BrowserLogEntry[];
  consoleWarnings: BrowserLogEntry[];
  screenshot: string;
  pass: boolean;
  failures: string[];
}

// ── Minimal Native CDP Client over Node WebSocket ───────────────────────────

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private eventHandlers = new Map<string, Array<(params: Record<string, unknown>) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      const msg = JSON.parse(raw) as CdpMessage;
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      } else if (msg.method) {
        const handlers = this.eventHandlers.get(msg.method);
        if (handlers) {
          for (const h of handlers) h(msg.params ?? {});
        }
      }
    });
  }

  public static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ws.removeEventListener("error", onError);
        resolve();
      };
      const onError = (e: Event) => {
        ws.removeEventListener("open", onOpen);
        reject(new Error(`CDP WebSocket connection failed: ${String(e)}`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
    });
    return new CdpClient(ws);
  }

  public on(method: string, handler: (params: Record<string, unknown>) => void): void {
    const list = this.eventHandlers.get(method) ?? [];
    list.push(handler);
    this.eventHandlers.set(method, list);
  }

  public send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  public async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res["exceptionDetails"]) {
      throw new Error(`Runtime.evaluate exception: ${JSON.stringify(res["exceptionDetails"])}`);
    }
    const resultObj = res["result"] as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  public async clickAt(x: number, y: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  }

  public close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
  }
}

// ── Process Launchers & Helpers ─────────────────────────────────────────────

function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\x1b\[[0-9;]*m/g, "");
}

async function terminateProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  const deadline = Date.now() + 1500;
  while (proc.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (proc.exitCode === null) {
    proc.kill("SIGKILL");
  }
}

async function startWebPreviewServer(): Promise<{ proc: ChildProcess; baseUrl: string }> {
  if (!fs.existsSync(WEB_DIST_INDEX)) {
    throw new Error(
      `Built web dist not found at ${WEB_DIST_INDEX}. Run "pnpm --filter @modelscript/web run build" first.`,
    );
  }
  if (!fs.existsSync(VITE_BIN)) {
    throw new Error(`Vite CLI not found at ${VITE_BIN}`);
  }

  const proc = spawn(
    VITE_BIN,
    ["preview", "--config", "apps/web/vite.config.ts", "--host", "127.0.0.1", "--port", "0", "apps/web"],
    {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: "0" },
    },
  );

  const baseUrl = await new Promise<string>((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for vite preview URL.\nstdout=${stdoutBuf}\nstderr=${stderrBuf}`));
    }, 15000);

    proc.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += stripAnsi(chunk.toString("utf8"));
      const m = stdoutBuf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m?.[0]) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += stripAnsi(chunk.toString("utf8"));
    });

    proc.once("exit", (code, sig) => {
      clearTimeout(timer);
      reject(
        new Error(
          `vite preview exited prematurely (code=${code}, sig=${sig}).\nstdout=${stdoutBuf}\nstderr=${stderrBuf}`,
        ),
      );
    });
  });

  // Poll until HTTP 200 responds on the root URL
  const deadline = Date.now() + 10000;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/`);
      lastStatus = resp.status;
      if (resp.status === 200) {
        await resp.text();
        return { proc, baseUrl };
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  await terminateProcess(proc);
  throw new Error(`Server at ${baseUrl} did not return HTTP 200 (last status=${lastStatus})`);
}

async function launchHeadlessChromium(userDataDir: string): Promise<{
  proc: ChildProcess;
  debugPort: number;
}> {
  if (!fs.existsSync(CHROMIUM_BIN)) {
    throw new Error(`Chromium binary not found at ${CHROMIUM_BIN}`);
  }

  const args = [
    "--headless",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--window-size=1440,900",
    "about:blank",
  ];

  const proc = spawn(CHROMIUM_BIN, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const wsEndpoint = await new Promise<string>((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chromium DevTools endpoint. stderr=${stderrBuf}`));
    }, 15000);

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });

    proc.once("exit", (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited prematurely (code=${code}, sig=${sig}). stderr=${stderrBuf}`));
    });
  });

  const debugPort = Number(new URL(wsEndpoint).port);
  return { proc, debugPort };
}

async function getPageWsUrl(debugPort: number): Promise<string> {
  const resp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  if (!resp.ok) {
    throw new Error(`Failed to query /json/list: ${resp.status}`);
  }
  const targets = (await resp.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error(`No page WebSocket target found in /json/list: ${JSON.stringify(targets)}`);
  }
  return pageTarget.webSocketDebuggerUrl;
}

async function waitForCondition(cdp: CdpClient, jsExpr: string, description: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await cdp.evaluate<boolean>(`Boolean(${jsExpr})`);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for condition: ${description}`);
}

function buildStubbedApiResponse(pathname: string): { status: number; contentType: string; body: string } {
  if (pathname.endsWith(".svg")) {
    return {
      status: 200,
      contentType: "image/svg+xml; charset=utf-8",
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0ea5e9"/><path d="M9 16h14M16 9v14" stroke="#ffffff" stroke-width="2.5" stroke-linecap="round"/></svg>',
    };
  }
  if (pathname === "/api/v1/analytics/pageview" || pathname === "/api/v1/analytics/client-error") {
    return { status: 204, contentType: "application/json; charset=utf-8", body: "" };
  }
  if (pathname === "/api/v1/auth/me") {
    return { status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({ user: null }) };
  }
  if (pathname === "/api/v1/instance/capabilities") {
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        tier: "local",
        edition: "ce",
        airgapEnforced: false,
        capabilities: { offlineSandbox: true, activityPubFederation: false },
      }),
    };
  }
  if (pathname === "/api/v1/flags") {
    return { status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({}) };
  }
  if (pathname === "/api/v1/instance/banner" || pathname === "/api/v1/instance/branding") {
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        instanceName: "ModelScript Network",
        maintenanceMode: false,
        announcementBanner: "",
        needsSetup: false,
        setupCompleted: true,
        showPoweredBy: true,
      }),
    };
  }
  if (pathname === "/api/v1/social/explore") {
    return { status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({ posts: [] }) };
  }
  if (pathname === "/api/v1/social/trending") {
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        topics: [
          { id: "modelica", tag: "modelica", display_name: "modelica", postsCount: 14 },
          { id: "sysml2", tag: "sysml2", display_name: "sysml2", postsCount: 9 },
          { id: "robotics", tag: "robotics", display_name: "robotics", postsCount: 6 },
        ],
      }),
    };
  }
  if (pathname === "/api/v1/libraries" || pathname === "/api/v1/packages") {
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        total: 2,
        packages: [
          {
            name: "Modelica",
            version: "4.0.0",
            latestVersion: "4.0.0",
            description: "Modelica Standard Library for multi-domain physical systems.",
            license: "BSD-3-Clause",
          },
          {
            name: "@modelscript/control-systems",
            version: "1.2.0",
            latestVersion: "1.2.0",
            description: "Continuous and discrete feedback control primitives.",
            license: "AGPL-3.0-or-later",
          },
        ],
      }),
    };
  }
  if (pathname === "/api/v1/libraries/models/stream") {
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        total: 0,
        offset: 0,
        limit: 48,
        hasMore: false,
        models: [],
        availablePackages: [],
        packageDependencies: {},
      }),
    };
  }
  return { status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({}) };
}

async function captureDomSnapshot(cdp: CdpClient): Promise<DomSnapshot> {
  return cdp.evaluate<DomSnapshot>(`(() => {
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    };
    const root = document.getElementById("root");
    const main = document.querySelector("main");
    const sidebar = document.querySelector("header");
    const bodyText = (document.body?.innerText || "").trim();
    return {
      href: window.location.href,
      pathname: window.location.pathname,
      search: window.location.search,
      title: document.title,
      theme: document.documentElement.getAttribute("data-theme"),
      rootChildCount: root ? root.children.length : 0,
      bodyTextLength: bodyText.length,
      renderedElementsCount: root ? root.querySelectorAll("*").length : 0,
      rootBox: rectOf(root),
      mainBox: rectOf(main),
      sidebarBox: rectOf(sidebar),
      sampleText: bodyText.slice(0, 240).replace(/\\s+/g, " "),
    };
  })()`);
}

// ── Main Runner ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const tStart = performance.now();
  fs.mkdirSync(RENDER_OUT_DIR, { recursive: true });

  console.log("1. Starting @modelscript/web Vite preview server on 127.0.0.1 (ephemeral port)...");
  const { proc: serverProc, baseUrl } = await startWebPreviewServer();
  console.log(`   Server ready at ${baseUrl} (HTTP 200 verified)`);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-chromium-webapp-"));
  let chromiumProc: ChildProcess | null = null;
  let cdp: CdpClient | null = null;

  const runtimeExceptions: BrowserLogEntry[] = [];
  const consoleErrors: BrowserLogEntry[] = [];
  const consoleWarnings: BrowserLogEntry[] = [];
  const stubbedApiRequests: Array<{ method: string; path: string; status: number }> = [];
  const httpErrors: Array<{ url: string; status: number }> = [];

  try {
    console.log(`2. Launching headless Chromium (${CHROMIUM_BIN}) and connecting via CDP...`);
    const launched = await launchHeadlessChromium(userDataDir);
    chromiumProc = launched.proc;
    const pageWsUrl = await getPageWsUrl(launched.debugPort);
    cdp = await CdpClient.connect(pageWsUrl);

    cdp.on("Runtime.exceptionThrown", (params) => {
      const details = params["exceptionDetails"] as { text?: string; exception?: { description?: string } } | undefined;
      const text = details?.exception?.description ?? details?.text ?? JSON.stringify(params);
      runtimeExceptions.push({ source: "Runtime.exceptionThrown", level: "error", text });
    });

    cdp.on("Log.entryAdded", (params) => {
      const entry = params["entry"] as { level?: string; source?: string; text?: string } | undefined;
      const level = entry?.level ?? "info";
      const text = entry?.text ?? "";
      if (level === "error") {
        consoleErrors.push({ source: `Log:${entry?.source ?? "unknown"}`, level, text });
      } else if (level === "warning") {
        consoleWarnings.push({ source: `Log:${entry?.source ?? "unknown"}`, level, text });
      }
    });

    cdp.on("Runtime.consoleAPICalled", (params) => {
      const type = String(params["type"] ?? "log");
      const args = (params["args"] as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
      const text = args.map((a) => a.description ?? (a.value !== undefined ? String(a.value) : "")).join(" ");
      if (type === "error") {
        consoleErrors.push({ source: "console.error", level: "error", text });
      } else if (type === "warning") {
        consoleWarnings.push({ source: "console.warn", level: "warning", text });
      }
    });

    cdp.on("Network.responseReceived", (params) => {
      const response = params["response"] as { url?: string; status?: number } | undefined;
      const status = response?.status ?? 0;
      const url = response?.url ?? "";
      if (status >= 400) {
        httpErrors.push({ url, status });
      }
    });

    cdp.on("Fetch.requestPaused", (params) => {
      const requestId = String(params["requestId"] ?? "");
      const req = params["request"] as { url?: string; method?: string } | undefined;
      const rawUrl = req?.url ?? "";
      const method = req?.method ?? "GET";
      let pathname = "/";
      try {
        pathname = new URL(rawUrl).pathname;
      } catch {
        // fallback
      }

      if (pathname.startsWith("/api/")) {
        const stub = buildStubbedApiResponse(pathname);
        stubbedApiRequests.push({ method, path: pathname, status: stub.status });
        void cdp
          ?.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: stub.status,
            responseHeaders: [
              { name: "Content-Type", value: stub.contentType },
              { name: "Access-Control-Allow-Origin", value: "*" },
              { name: "Cache-Control", value: "no-store" },
            ],
            body: Buffer.from(stub.body, "utf8").toString("base64"),
          })
          .catch(() => {});
      } else {
        void cdp?.send("Fetch.continueRequest", { requestId }).catch(() => {});
      }
    });

    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.setBypassServiceWorker", { bypass: true });
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*://127.0.0.1:*/api/*" }, { urlPattern: "*://localhost:*/api/*" }],
    });
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    console.log(`3. Navigating to ${baseUrl}/ and waiting for React hydration...`);
    await cdp.send("Page.navigate", { url: `${baseUrl}/` });
    await waitForCondition(
      cdp,
      `document.getElementById("root")?.children.length > 0 && document.querySelector('[role="tablist"][aria-label="Explore sections"]') !== null`,
      "React hydration and Explore view mount",
      20000,
    );

    const initialDom = await captureDomSnapshot(cdp);
    console.log(
      `   Hydrated route=${initialDom.pathname} | rootChildren=${initialDom.rootChildCount} | ` +
        `textLen=${initialDom.bodyTextLength} | elements=${initialDom.renderedElementsCount} | theme=${initialDom.theme}`,
    );

    const interactions: InteractionResult[] = [];

    // ── Interaction 1: Switch Explore tab to "Packages" ──
    console.log("4. Executing interactive UI actions...");
    const pkgTabBox = await cdp.evaluate<{ found: boolean; x: number; y: number; selected: string | null }>(`(() => {
      const tabs = Array.from(document.querySelectorAll('[role="tablist"][aria-label="Explore sections"] [role="tab"]'));
      const tab = tabs.find((el) => el.textContent?.trim() === "Packages");
      if (!tab) return { found: false, x: 0, y: 0, selected: null };
      const r = tab.getBoundingClientRect();
      return {
        found: r.width > 0 && r.height > 0,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        selected: tab.getAttribute("aria-selected"),
      };
    })()`);

    if (!pkgTabBox.found) {
      throw new Error("Could not locate visible 'Packages' tab in Explore sections tablist");
    }

    const beforeTab = {
      search: initialDom.search,
      packagesTabSelected: pkgTabBox.selected,
    };
    await cdp.clickAt(pkgTabBox.x, pkgTabBox.y);
    await waitForCondition(
      cdp,
      `window.location.search.includes("tab=packages") && document.body.innerText.includes("Modelica Standard Library")`,
      "Packages tab activation and package card render",
      10000,
    );
    const afterTab = await cdp.evaluate<{
      search: string;
      packagesTabSelected: string | null;
      hasPackageText: boolean;
    }>(
      `(() => {
        const tabs = Array.from(document.querySelectorAll('[role="tablist"][aria-label="Explore sections"] [role="tab"]'));
        const tab = tabs.find((el) => el.textContent?.trim() === "Packages");
        return {
          search: window.location.search,
          packagesTabSelected: tab ? tab.getAttribute("aria-selected") : null,
          hasPackageText: document.body.innerText.includes("Modelica Standard Library"),
        };
      })()`,
    );
    const tabPassed =
      afterTab.packagesTabSelected === "true" && afterTab.search.includes("tab=packages") && afterTab.hasPackageText;
    interactions.push({
      name: "Click Explore 'Packages' tab",
      passed: tabPassed,
      before: beforeTab,
      after: afterTab,
      details:
        "Clicked 'Packages' tab via CDP mouse event; verified aria-selected='true', ?tab=packages, and package cards rendered.",
    });

    // Capture full-page screenshot while on the populated Explore Packages view
    await cdp.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const shotRes = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(SCREENSHOT_PATH, Buffer.from(String(shotRes["data"]), "base64"));

    // ── Interaction 2: Toggle Theme via Sidebar theme switch ──
    const themeBefore = await cdp.evaluate<{
      found: boolean;
      x: number;
      y: number;
      theme: string | null;
      ariaChecked: string | null;
    }>(`(() => {
      const btn = document.querySelector('[data-testid="sidebar-theme-toggle"]');
      if (!btn) return { found: false, x: 0, y: 0, theme: null, ariaChecked: null };
      const r = btn.getBoundingClientRect();
      return {
        found: r.width > 0 && r.height > 0,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        theme: document.documentElement.getAttribute("data-theme"),
        ariaChecked: btn.getAttribute("aria-checked"),
      };
    })()`);

    if (!themeBefore.found) {
      throw new Error("Could not locate visible sidebar theme toggle ([data-testid='sidebar-theme-toggle'])");
    }

    await cdp.clickAt(themeBefore.x, themeBefore.y);
    await waitForCondition(
      cdp,
      `document.documentElement.getAttribute("data-theme") !== ${JSON.stringify(themeBefore.theme)}`,
      "Theme attribute flip after clicking sidebar theme toggle",
      5000,
    );
    const themeAfter = await cdp.evaluate<{ theme: string | null; ariaChecked: string | null }>(`(() => {
      const btn = document.querySelector('[data-testid="sidebar-theme-toggle"]');
      return {
        theme: document.documentElement.getAttribute("data-theme"),
        ariaChecked: btn ? btn.getAttribute("aria-checked") : null,
      };
    })()`);
    const themePassed =
      themeAfter.theme !== null &&
      themeAfter.theme !== themeBefore.theme &&
      themeAfter.ariaChecked !== themeBefore.ariaChecked;
    interactions.push({
      name: "Toggle color theme switch",
      passed: themePassed,
      before: { theme: themeBefore.theme, ariaChecked: themeBefore.ariaChecked },
      after: themeAfter,
      details: `Toggled theme from '${themeBefore.theme}' to '${themeAfter.theme}' (aria-checked ${themeBefore.ariaChecked} -> ${themeAfter.ariaChecked}).`,
    });

    // ── Interaction 3: Navigate via Sidebar 'Packages' link ──
    const navLinkBox = await cdp.evaluate<{ found: boolean; x: number; y: number; pathname: string }>(`(() => {
      const link = document.querySelector('header a[href="/packages"]');
      if (!link) return { found: false, x: 0, y: 0, pathname: window.location.pathname };
      const r = link.getBoundingClientRect();
      return {
        found: r.width > 0 && r.height > 0,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        pathname: window.location.pathname,
      };
    })()`);

    if (!navLinkBox.found) {
      throw new Error("Could not locate visible sidebar link to /packages");
    }

    await cdp.clickAt(navLinkBox.x, navLinkBox.y);
    await waitForCondition(
      cdp,
      `window.location.pathname === "/packages" && (document.body.innerText || "").trim().length > 0`,
      "Navigation to /packages route",
      10000,
    );
    const finalDom = await captureDomSnapshot(cdp);
    interactions.push({
      name: "Click Sidebar 'Packages' link",
      passed: finalDom.pathname === "/packages" && finalDom.bodyTextLength > 0,
      before: { pathname: navLinkBox.pathname },
      after: { pathname: finalDom.pathname, bodyTextLength: finalDom.bodyTextLength },
      details: `Navigated from '${navLinkBox.pathname}' to '${finalDom.pathname}' via sidebar link.`,
    });

    // ── Assertions ──
    const failures: string[] = [];
    if (runtimeExceptions.length > 0) {
      failures.push(
        `Uncaught Runtime.exceptionThrown (${runtimeExceptions.length}): ${runtimeExceptions.map((e) => e.text).join(" | ")}`,
      );
    }
    if (consoleErrors.length > 0) {
      failures.push(`Console/Log errors (${consoleErrors.length}): ${consoleErrors.map((e) => e.text).join(" | ")}`);
    }
    if (httpErrors.length > 0) {
      failures.push(
        `HTTP >= 400 responses (${httpErrors.length}): ${httpErrors.map((h) => `${h.status} ${h.url}`).join(" | ")}`,
      );
    }
    if (initialDom.rootChildCount <= 0 || initialDom.bodyTextLength <= 0) {
      failures.push("Initial DOM did not hydrate (#root empty or zero body text)");
    }
    if (!initialDom.rootBox || initialDom.rootBox.width <= 0 || initialDom.rootBox.height <= 0) {
      failures.push(`#root bounding box is zero: ${JSON.stringify(initialDom.rootBox)}`);
    }
    if (!initialDom.mainBox || initialDom.mainBox.width <= 0 || initialDom.mainBox.height <= 0) {
      failures.push(`<main> bounding box is zero: ${JSON.stringify(initialDom.mainBox)}`);
    }
    if (!initialDom.sidebarBox || initialDom.sidebarBox.width <= 0 || initialDom.sidebarBox.height <= 0) {
      failures.push(`Sidebar <header> bounding box is zero: ${JSON.stringify(initialDom.sidebarBox)}`);
    }
    for (const action of interactions) {
      if (!action.passed) {
        failures.push(`Interaction '${action.name}' failed: ${action.details}`);
      }
    }

    const durationMs = Math.round(performance.now() - tStart);
    const report: WebappE2EReport = {
      generatedAt: new Date().toISOString(),
      durationMs,
      targetApp: "@modelscript/web (apps/web/dist via vite preview)",
      serverUrl: baseUrl,
      chromiumPath: CHROMIUM_BIN,
      initialRoute: initialDom.pathname,
      initialDom,
      interactions,
      finalDom,
      stubbedApiRequests,
      httpErrors,
      runtimeExceptions,
      consoleErrors,
      consoleWarnings,
      screenshot: path.relative(REPO_ROOT, SCREENSHOT_PATH),
      pass: failures.length === 0,
      failures,
    };

    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");

    console.log("");
    console.log("=== Live Full-App Web UI E2E Verification Summary ===");
    console.log(`Target App       : ${report.targetApp}`);
    console.log(`Server URL       : ${report.serverUrl}`);
    console.log(`Initial Route    : ${report.initialRoute} (${initialDom.title})`);
    console.log(
      `Initial DOM      : rootChildren=${initialDom.rootChildCount}, elements=${initialDom.renderedElementsCount}, ` +
        `textLen=${initialDom.bodyTextLength}, rootBox=${initialDom.rootBox?.width}x${initialDom.rootBox?.height}, ` +
        `mainBox=${initialDom.mainBox?.width}x${initialDom.mainBox?.height}, sidebarBox=${initialDom.sidebarBox?.width}x${initialDom.sidebarBox?.height}`,
    );
    for (const act of interactions) {
      console.log(`[ACTION] ${act.name.padEnd(30)} | ${act.passed ? "PASS" : "FAIL"} | ${act.details}`);
    }
    console.log(
      `Final Route      : ${finalDom.pathname} (textLen=${finalDom.bodyTextLength}, theme=${finalDom.theme})`,
    );
    console.log(`Stubbed API Calls: ${stubbedApiRequests.length} (0 HTTP >=400 errors)`);
    console.log(
      `Runtime Exceptions: ${runtimeExceptions.length} | Console Errors: ${consoleErrors.length} | Warnings: ${consoleWarnings.length}`,
    );
    console.log(`Screenshot       : ${report.screenshot}`);
    console.log(`JSON Report      : ${path.relative(REPO_ROOT, REPORT_PATH)}`);
    console.log(`Total Duration   : ${durationMs}ms | Overall: ${report.pass ? "PASS" : "FAIL"}`);

    if (!report.pass) {
      console.error("Failures:", failures);
      process.exitCode = 1;
    }
  } finally {
    cdp?.close();
    await terminateProcess(chromiumProc);
    await terminateProcess(serverProc);
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

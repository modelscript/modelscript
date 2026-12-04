// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Captures light and dark posters of the homepage polyglot workbench (`HomeSandboxStage.vue`)
 * or language-specific embedded workbenches (`VerificationEditorStage.vue`).
 *
 * When `--url=` is omitted, serves `docs/.vitepress/dist` via an in-process static HTTP server.
 *
 * Usage:
 *   pnpm exec tsx scripts/capture-sandbox-poster.ts --url=http://localhost:4180/
 *   pnpm exec tsx scripts/capture-sandbox-poster.ts --slug=spice
 *   pnpm exec tsx scripts/capture-sandbox-poster.ts --slugs=sysml2,spice,step
 *   pnpm exec tsx scripts/capture-sandbox-poster.ts --preset=flagship --concurrency=3
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";

const docsRoot = path.resolve(import.meta.dirname, "..");
const distDir = path.join(docsRoot, "docs", ".vitepress", "dist");
const homeOutDir = path.join(docsRoot, "docs", "public", "assets", "home");
const postersOutDir = path.join(docsRoot, "docs", "public", "assets", "posters");
const posterManifestPath = path.join(docsRoot, "docs", ".vitepress", "theme", "data", "sandbox-posters.ts");

const FLAGSHIP_SLUGS = [
  // 11 diagram-based industry primary featured examples (urdf uses pre-rendered 3D isometric SVG)
  "jsbsim",
  "autosar",
  "gensys",
  "sima",
  "pscad",
  "olga",
  "relap5",
  "energyplus",
  "verilog-a",
  "cantera",
  "sbml",
  // Top flagship Alpha languages (step, kicad, verilog use pre-rendered 3D/PCB/HDL SVGs)
  "sysml2",
  "spice",
  "psse",
  "owl2",
] as const;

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

const WIDTH = 1200;
const HEIGHT = 760;

function parseArg(prefix: string): string {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length).trim() : "";
}

function startStaticServer(rootDir: string): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(rootDir)) {
      reject(
        new Error(`VitePress dist directory not found at ${rootDir}; run pnpm --filter @modelscript/docs build first`),
      );
      return;
    }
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
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function findFallbackExecutable(): string | undefined {
  const cacheRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(cacheRoot)) {
    const dirs = fs.readdirSync(cacheRoot).sort().reverse();
    for (const dir of dirs) {
      if (dir.startsWith("chromium_headless_shell-")) {
        const candidate = path.join(cacheRoot, dir, "chrome-headless-shell-linux64", "chrome-headless-shell");
        if (fs.existsSync(candidate)) return candidate;
      }
      if (dir.startsWith("chromium-")) {
        const candidate = path.join(cacheRoot, dir, "chrome-linux64", "chrome");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  for (const sysBin of ["/usr/bin/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium-browser"]) {
    if (fs.existsSync(sysBin)) return sysBin;
  }
  return undefined;
}

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    const executablePath = findFallbackExecutable();
    if (!executablePath) throw err;
    return await chromium.launch({ headless: true, executablePath });
  }
}

async function captureTheme(browser: Browser, baseUrl: string, slug: string, theme: "light" | "dark"): Promise<void> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  try {
    await context.addInitScript((t) => {
      localStorage.setItem("vitepress-theme-appearance", t);
    }, theme);
    const page = await context.newPage();
    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle", timeout: 45_000 });

    const card = page.locator(".sandbox-card--hero").first();
    await card.waitFor({ state: "visible", timeout: 60_000 });
    await page.waitForSelector("#polyglot-sandbox .sb-toolbar", { timeout: 60_000 });

    if (slug) {
      await page.evaluate(() => {
        const tryCta = document.querySelector<HTMLElement>(".sbs-try-cta");
        if (tryCta) tryCta.style.display = "none";
      });
      const langTrigger = page.locator("#polyglot-sandbox .sb-primer-trigger").first();
      await langTrigger.waitFor({ state: "visible", timeout: 30_000 });
      await langTrigger.click();
      const searchInput = page.locator("#polyglot-sandbox .sb-primer-search").first();
      await searchInput.waitFor({ state: "visible", timeout: 10_000 });
      await searchInput.fill(slug);
      await searchInput.press("Enter");
      // Wait for tab to switch away from RoboticArmMultiBody.mo
      await page.waitForFunction(
        () => {
          const tab = document.querySelector("#polyglot-sandbox .sb-tab-name");
          return Boolean(tab && tab.textContent && !tab.textContent.includes("RoboticArmMultiBody"));
        },
        undefined,
        { timeout: 30_000 },
      );
      // If the language defaults to 3D in headless mode, switch to Diagram when available (e.g. verilog)
      await page.evaluate(() => {
        const activeBtn = document.querySelector("#polyglot-sandbox .sb-view-btn.active")?.textContent?.trim();
        if (activeBtn === "3D") {
          const diagramBtn = Array.from(
            document.querySelectorAll<HTMLButtonElement>("#polyglot-sandbox .sb-view-btn"),
          ).find((b) => b.textContent?.trim() === "Diagram");
          diagramBtn?.click();
        }
      });
      // Let language switch & verification trigger settle before polling readiness
      await page.waitForTimeout(800);
    }

    // Wait for verification to complete AND for actual diagram nodes / SVG shapes / Monaco editor to render
    await page.waitForFunction(
      () => {
        const sandbox = document.querySelector("#polyglot-sandbox");
        if (!sandbox) return false;
        if (sandbox.querySelector(".sb-top-progress.is-active")) return false;
        const verifierText = sandbox.querySelector(".sb-verifier-main")?.textContent?.trim() ?? "";
        if (
          !verifierText ||
          verifierText === "Verifier" ||
          verifierText.includes("Checking") ||
          verifierText.includes("Verifying")
        ) {
          return false;
        }
        const sandboxText = sandbox.textContent ?? "";
        if (sandboxText.includes("Rendering diagram") || sandboxText.includes("Loading ModelScript")) {
          return false;
        }
        if (sandbox.querySelector('[data-testid="editor-contained-loader"], .diagram-loading-spinner')) {
          return false;
        }
        const mount = sandbox.querySelector<HTMLElement>(".ms-unified-mount");
        if (!mount) return false;
        const activeViewBtn = sandbox.querySelector(".sb-view-btn.active")?.textContent?.trim() ?? "";
        if (activeViewBtn === "3D") {
          if (sandboxText.includes("No 3D geometry")) return false;
          return Array.from(mount.querySelectorAll<HTMLCanvasElement>("canvas")).some((c) => {
            if (c.classList.contains("ms-canvas2d-layer")) return false;
            const r = c.getBoundingClientRect();
            return r.width > 120 && r.height > 120;
          });
        }
        if (activeViewBtn === "Code") {
          const monaco = mount.querySelector<HTMLElement>(".monaco-editor");
          const r = monaco?.getBoundingClientRect();
          return Boolean(
            r && r.width > 120 && r.height > 120 && mount.querySelectorAll(".monaco-editor .view-line").length >= 2,
          );
        }
        // Diagram / Simulation / Inspector: require actual rendered nodes/edges or populated non-empty SVG/chart
        if (mount.querySelectorAll(".ms-node, .x6-node, .recharts-surface").length > 0) {
          return true;
        }
        return Array.from(mount.querySelectorAll<SVGSVGElement>("svg")).some((svg) => {
          if (svg.closest(".monaco-editor") || svg.closest('[data-testid="empty-3d-state"]')) return false;
          if (svg.classList.contains("x6-graph-svg")) {
            return svg.querySelectorAll(".x6-cell, .ms-node, .x6-node").length > 0;
          }
          const r = svg.getBoundingClientRect();
          if (r.width <= 120 || r.height <= 80) return false;
          // Ignore single-path spinner circles
          return svg.querySelectorAll("path, rect, circle, polygon, line, text").length >= 3;
        });
      },
      undefined,
      { timeout: 90_000 },
    );

    if (slug) {
      await page.evaluate(() => {
        const bubble = document.querySelector<HTMLElement>('#polyglot-sandbox [data-testid="readme-floating-bubble"]');
        if (bubble?.getAttribute("data-expanded") === "true") {
          bubble.querySelector<HTMLButtonElement>('[data-testid="readme-bubble-expand"]')?.click();
        }
        const zoomFitBtn = document.querySelector<HTMLButtonElement>(
          '#polyglot-sandbox button[aria-label="Zoom to Fit"]',
        );
        zoomFitBtn?.click();
      });
      await page.waitForTimeout(1500);
    } else {
      await page.waitForTimeout(6000);
    }

    const diagGate = await page.evaluate(() => {
      const sandbox = document.querySelector("#polyglot-sandbox");
      if (!sandbox) {
        return {
          missingSandbox: true,
          hasErrorsClass: false,
          workerErrorText: "",
          unsatThread: false,
          errorDiagCount: 0,
          errorDiagSamples: [] as string[],
          verifierMainText: "",
          isStillVerifying: true,
        };
      }
      const verifierMainText =
        sandbox.querySelector(".sb-verifier-main")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
      const hasErrorsClass = Boolean(sandbox.querySelector(".sb-verifier-split.has-errors"));
      const workerErrorText = sandbox.querySelector(".sb-alert-err")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
      const unsatThread = Boolean(sandbox.querySelector(".sb-thread-box.is-unsat"));
      const errorDiags = Array.from(sandbox.querySelectorAll(".sb-diag-item.sev-1"));
      const errorDiagSamples = errorDiags
        .slice(0, 5)
        .map((el) => el.textContent?.replace(/\s+/g, " ").trim() ?? "")
        .filter(Boolean);
      const isStillVerifying =
        Boolean(sandbox.querySelector(".sb-top-progress.is-active")) ||
        !verifierMainText ||
        verifierMainText === "Verifier" ||
        verifierMainText.includes("Checking") ||
        verifierMainText.includes("Verifying");

      return {
        missingSandbox: false,
        hasErrorsClass,
        workerErrorText,
        unsatThread,
        errorDiagCount: errorDiags.length,
        errorDiagSamples,
        verifierMainText,
        isStillVerifying,
      };
    });

    if (
      diagGate.missingSandbox ||
      diagGate.isStillVerifying ||
      diagGate.hasErrorsClass ||
      Boolean(diagGate.workerErrorText) ||
      diagGate.unsatThread ||
      diagGate.errorDiagCount > 0
    ) {
      const label = slug || "home";
      const details = [
        diagGate.missingSandbox ? "sandbox=#polyglot-sandbox missing" : "",
        diagGate.isStillVerifying ? "still-verifying=true" : "",
        `verifier="${diagGate.verifierMainText}"`,
        diagGate.hasErrorsClass ? "has-errors=true" : "",
        diagGate.workerErrorText ? `workerError="${diagGate.workerErrorText}"` : "",
        diagGate.unsatThread ? "unsatDigitalThread=true" : "",
        diagGate.errorDiagCount > 0 ? `errorDiags=${diagGate.errorDiagCount}` : "",
        diagGate.errorDiagSamples.length > 0 ? `samples=${JSON.stringify(diagGate.errorDiagSamples)}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      throw new Error(`Refusing to capture poster for ${label} (${theme}) due to diagnostic gate failure: ${details}`);
    }

    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    if (!box) throw new Error(`Workbench card not found for ${slug || "home"}`);
    const png = await page.screenshot({
      clip: { x: box.x, y: box.y, width: box.width, height: Math.min(box.height, (box.width * HEIGHT) / WIDTH) },
      type: "png",
    });

    const webpBase64 = await page.evaluate(
      async ({ data, w, h }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d")!;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, 0, 0, w, h);
        return canvas.toDataURL("image/webp", 0.86).split(",")[1];
      },
      { data: png.toString("base64"), w: WIDTH, h: HEIGHT },
    );

    const outDir = slug ? postersOutDir : homeOutDir;
    fs.mkdirSync(outDir, { recursive: true });
    const filePrefix = slug || "sandbox-poster";
    const outFile = path.join(outDir, `${filePrefix}-${theme}.webp`);
    fs.writeFileSync(outFile, Buffer.from(webpBase64, "base64"));
    console.log(`✓ ${path.relative(docsRoot, outFile)} (${(fs.statSync(outFile).size / 1024).toFixed(0)} KB)`);
  } finally {
    await context.close();
  }
}

function writePosterManifest(): void {
  fs.mkdirSync(postersOutDir, { recursive: true });
  const files = new Set(fs.readdirSync(postersOutDir));
  const slugs = Array.from(files)
    .filter((f) => f.endsWith("-light.webp"))
    .map((f) => f.slice(0, -"-light.webp".length))
    .filter((slug) => files.has(`${slug}-dark.webp`))
    .sort();

  const content = `// SPDX-License-Identifier: AGPL-3.0-or-later
// Auto-generated by scripts/capture-sandbox-poster.ts — do not edit manually.

export const CAPTURED_POSTER_SLUGS = ${JSON.stringify(slugs, null, 2)} as const;

const CAPTURED_POSTER_SET = new Set<string>(CAPTURED_POSTER_SLUGS);

export function getSandboxPosterUrls(slug: string): { light: string; dark: string } | undefined {
  if (slug === "modelica") {
    return {
      light: "/assets/home/sandbox-poster-light.webp",
      dark: "/assets/home/sandbox-poster-dark.webp",
    };
  }
  if (CAPTURED_POSTER_SET.has(slug)) {
    return {
      light: \`/assets/posters/\${slug}-light.webp\`,
      dark: \`/assets/posters/\${slug}-dark.webp\`,
    };
  }
  return undefined;
}
`;
  fs.writeFileSync(posterManifestPath, content, "utf8");
  console.log(`✓ Updated ${path.relative(docsRoot, posterManifestPath)} (${slugs.length} language posters)`);
}

async function main(): Promise<void> {
  const urlArg = parseArg("--url=");
  const slugArg = parseArg("--slug=");
  const slugsArg = parseArg("--slugs=");
  const presetArg = parseArg("--preset=");
  const concurrencyRaw = Number.parseInt(parseArg("--concurrency=") || "3", 10);
  const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1 ? concurrencyRaw : 3;

  let targetSlugs: string[] = [];
  if (presetArg === "flagship") {
    targetSlugs = [...FLAGSHIP_SLUGS];
  } else if (slugsArg) {
    targetSlugs = slugsArg
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (slugArg) {
    targetSlugs = [slugArg];
  }

  let server: http.Server | undefined;
  let baseUrl = urlArg.replace(/\/$/, "");
  if (!baseUrl) {
    const started = await startStaticServer(distDir);
    server = started.server;
    baseUrl = started.baseUrl;
  }

  if (targetSlugs.length === 0) {
    const browser = await launchBrowser();
    try {
      await captureTheme(browser, baseUrl, "", "light");
      await captureTheme(browser, baseUrl, "", "dark");
    } finally {
      await browser.close();
    }
  } else {
    const queue = [...targetSlugs];
    const workerCount = Math.min(concurrency, queue.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (queue.length > 0) {
          const slug = queue.shift();
          if (!slug) break;
          const browser = await launchBrowser();
          try {
            await captureTheme(browser, baseUrl, slug, "light");
            await captureTheme(browser, baseUrl, slug, "dark");
          } finally {
            await browser.close();
          }
        }
      }),
    );
    writePosterManifest();
  }
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
}

await main();

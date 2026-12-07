// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Captures light and dark 3D viewport WebP thumbnails for the landing-page
 * language picker modal (`LanguagePickerModal.vue`).
 *
 * When `--url=` is omitted, serves `docs/.vitepress/dist` via an in-process static HTTP server.
 *
 * Usage:
 *   pnpm --filter @modelscript/docs run capture:lang-thumbs -- --preset=3d --concurrency=3
 *   pnpm --filter @modelscript/docs run capture:lang-thumbs -- --slug=modelica
 *   pnpm --filter @modelscript/docs run capture:lang-thumbs -- --slugs=modelica,step,urdf --force
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";

const docsRoot = path.resolve(import.meta.dirname, "..");
const distDir = path.join(docsRoot, "docs", ".vitepress", "dist");
const languagesJsonPath = path.join(docsRoot, "docs", ".vitepress", "theme", "data", "languages.generated.json");
const thumbsOutDir = path.join(docsRoot, "docs", "public", "assets", "lang-thumbs");
const thumbsManifestPath = path.join(docsRoot, "docs", ".vitepress", "theme", "data", "lang-thumbs.ts");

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
  ".glb": "model/gltf-binary",
};

const THUMB_WIDTH = 480;
const THUMB_HEIGHT = 300;

function parseArg(prefix: string): string {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length).trim() : "";
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function loadThreeDSlugs(): string[] {
  const raw = JSON.parse(fs.readFileSync(languagesJsonPath, "utf8")) as Array<{
    slug: string;
    workbenchViews?: { threeD?: boolean };
  }>;
  return raw.filter((l) => Boolean(l.workbenchViews?.threeD)).map((l) => l.slug);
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
  const args = ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];
  try {
    return await chromium.launch({ headless: true, args });
  } catch (err) {
    const executablePath = findFallbackExecutable();
    if (!executablePath) throw err;
    return await chromium.launch({ headless: true, executablePath, args });
  }
}

async function waitForSandboxVerified(page: Page, timeoutMs = 35_000): Promise<void> {
  await page.waitForFunction(
    () => {
      const sandbox = document.querySelector("#polyglot-sandbox");
      if (!sandbox) return false;
      if (sandbox.querySelector(".sb-top-progress.is-active")) return false;
      const verifierText = sandbox.querySelector(".sb-verifier-main")?.textContent?.trim() ?? "";
      return (
        Boolean(verifierText) &&
        verifierText !== "Verifier" &&
        !verifierText.includes("Checking") &&
        !verifierText.includes("Verifying")
      );
    },
    undefined,
    { timeout: timeoutMs },
  );
}

interface ThemeSession {
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  currentSlug: string;
}

async function openThemeSession(browser: Browser, baseUrl: string, theme: "light" | "dark"): Promise<ThemeSession> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1600 },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript((t) => {
    localStorage.setItem("vitepress-theme-appearance", t);
  }, theme);
  const page = await context.newPage();
  await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 45_000 });

  const card = page.locator(".sandbox-card--hero").first();
  await card.waitFor({ state: "visible", timeout: 45_000 });
  await page.waitForSelector("#polyglot-sandbox .sb-primer-trigger", { timeout: 45_000 });

  await page.evaluate(() => {
    const tryCta = document.querySelector<HTMLElement>(".sbs-try-cta");
    if (tryCta) tryCta.style.display = "none";
  });

  const cdp = await context.newCDPSession(page);
  return { context, page, cdp, currentSlug: "modelica" };
}

async function captureSlugInSession(
  session: ThemeSession,
  slug: string,
  theme: "light" | "dark",
  force: boolean,
): Promise<boolean> {
  fs.mkdirSync(thumbsOutDir, { recursive: true });
  const outFile = path.join(thumbsOutDir, `${slug}-${theme}.webp`);
  if (!force && fs.existsSync(outFile)) {
    return true;
  }

  const { page, cdp } = session;

  if (session.currentSlug !== slug) {
    const prevTabText = await page.locator("#polyglot-sandbox .sb-tab-name").first().textContent();
    await page.evaluate(() => {
      const card = document.querySelector<HTMLElement>(".sandbox-card--hero");
      card?.scrollIntoView({ block: "center" });
      const trigger = document.querySelector<HTMLButtonElement>("#polyglot-sandbox .sb-primer-trigger");
      trigger?.click();
    });
    const searchInput = page.locator("#polyglot-sandbox .sb-primer-search").first();
    await searchInput.waitFor({ state: "visible", timeout: 10_000 });
    await searchInput.fill(slug);
    const option = page.locator(`#polyglot-sandbox .sb-primer-option[data-lang="${slug}"]`).first();
    await option.waitFor({ state: "visible", timeout: 10_000 });
    await option.click();
    await page.waitForFunction(
      (prev) => {
        const modal = document.querySelector('[data-testid="language-picker-modal"]');
        if (modal) return false;
        const tab = document.querySelector("#polyglot-sandbox .sb-tab-name");
        return Boolean(tab && tab.textContent && tab.textContent !== prev);
      },
      prevTabText,
      { timeout: 25_000 },
    );
    session.currentSlug = slug;
    await waitForSandboxVerified(page, 35_000);
    await page.waitForTimeout(300);
  } else {
    await waitForSandboxVerified(page, 35_000);
  }

  // Activate the 3D view tab if it is present and not already active
  const switchedTo3D = await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("#polyglot-sandbox .sb-view-btn"));
    const btn3d = buttons.find((b) => b.textContent?.trim() === "3D");
    if (!btn3d) return false;
    if (!btn3d.classList.contains("active")) {
      btn3d.click();
    }
    return true;
  });
  if (!switchedTo3D) {
    throw new Error(`No 3D view tab available for ${slug}`);
  }

  // Wait for WebGL canvas inside .ms-unified-mount to render
  await page.waitForFunction(
    () => {
      const sandbox = document.querySelector("#polyglot-sandbox");
      if (!sandbox) return false;
      const mount = sandbox.querySelector<HTMLElement>(".ms-unified-mount");
      if (!mount) return false;
      const text = mount.textContent ?? "";
      if (text.includes("No 3D geometry") || text.includes("Loading ModelScript")) return false;
      if (sandbox.querySelector('[data-testid="editor-contained-loader"], .diagram-loading-spinner')) return false;
      return Array.from(mount.querySelectorAll<HTMLCanvasElement>("canvas")).some((c) => {
        if (c.classList.contains("ms-canvas2d-layer") || c.classList.contains("ms-widgets-canvas")) return false;
        const r = c.getBoundingClientRect();
        return r.width > 120 && r.height > 120;
      });
    },
    undefined,
    { timeout: 10_000 },
  );

  // Let first WebGL frames and camera framing settle
  await page.waitForTimeout(900);

  // Temporarily hide overlays/sidebars/verifier so only the pure 3D WebGL viewport is captured
  const clipBox = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const mount = document.querySelector<HTMLElement>("#polyglot-sandbox .ms-unified-mount");
    if (!mount) return null;
    const webglCanvas = Array.from(mount.querySelectorAll<HTMLCanvasElement>("canvas")).find((c) => {
      if (c.classList.contains("ms-canvas2d-layer") || c.classList.contains("ms-widgets-canvas")) return false;
      const r = c.getBoundingClientRect();
      return r.width > 120 && r.height > 120;
    });
    if (!webglCanvas) return null;

    const elementsToHide: HTMLElement[] = [];
    let cur: HTMLElement | null = webglCanvas;
    while (cur && cur !== mount) {
      const parent = cur.parentElement;
      if (!parent) break;
      for (const sibling of Array.from(parent.children)) {
        if (sibling !== cur && sibling instanceof HTMLElement) {
          elementsToHide.push(sibling);
        }
      }
      cur = parent;
    }
    const readmeBubble = document.querySelector<HTMLElement>(
      '#polyglot-sandbox [data-testid="readme-floating-bubble"]',
    );
    if (readmeBubble) elementsToHide.push(readmeBubble);
    const resultsPane = document.querySelector<HTMLElement>("#polyglot-sandbox .sb-results-pane");
    if (resultsPane) elementsToHide.push(resultsPane);

    for (const el of elementsToHide) {
      if (el.dataset.thumbHidden === "1") continue;
      el.dataset.thumbPrevVis = el.style.visibility;
      el.dataset.thumbHidden = "1";
      el.style.visibility = "hidden";
    }

    const r = webglCanvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.round(r.left)),
      y: Math.max(0, Math.round(r.top)),
      width: Math.max(120, Math.round(r.width)),
      height: Math.max(120, Math.round(r.height)),
    };
  });

  try {
    if (!clipBox || clipBox.width < 100 || clipBox.height < 100) {
      throw new Error(`3D viewport bounding box invalid for ${slug}`);
    }

    // Use CDP Page.captureScreenshot so continuous WebGL rAF loops never stall Playwright's stability checks
    const { data: pngBase64 } = await cdp.send("Page.captureScreenshot", {
      format: "png",
      clip: { x: clipBox.x, y: clipBox.y, width: clipBox.width, height: clipBox.height, scale: 1 },
    });

    const webpBase64 = await page.evaluate(
      async ({ data, targetW, targetH }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext("2d")!;
        ctx.imageSmoothingQuality = "high";
        const srcRatio = img.width / img.height;
        const dstRatio = targetW / targetH;
        let sx = 0;
        let sy = 0;
        let sw = img.width;
        let sh = img.height;
        if (srcRatio > dstRatio) {
          sw = img.height * dstRatio;
          sx = (img.width - sw) / 2;
        } else if (srcRatio < dstRatio) {
          sh = img.width / dstRatio;
          sy = (img.height - sh) / 2;
        }
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);
        return canvas.toDataURL("image/webp", 0.82).split(",")[1];
      },
      { data: pngBase64, targetW: THUMB_WIDTH, targetH: THUMB_HEIGHT },
    );

    fs.writeFileSync(outFile, Buffer.from(webpBase64, "base64"));
    console.log(`✓ ${path.relative(docsRoot, outFile)} (${(fs.statSync(outFile).size / 1024).toFixed(0)} KB)`);
    return true;
  } finally {
    await page
      .evaluate(() => {
        for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-thumb-hidden="1"]'))) {
          el.style.visibility = el.dataset.thumbPrevVis ?? "";
          delete el.dataset.thumbHidden;
          delete el.dataset.thumbPrevVis;
        }
      })
      .catch(() => {});
  }
}

function writeThumbManifest(): void {
  fs.mkdirSync(thumbsOutDir, { recursive: true });
  const files = new Set(fs.readdirSync(thumbsOutDir));
  const slugs = Array.from(files)
    .filter((f) => f.endsWith("-light.webp"))
    .map((f) => f.slice(0, -"-light.webp".length))
    .filter((slug) => files.has(`${slug}-dark.webp`))
    .sort();

  const content = `// SPDX-License-Identifier: AGPL-3.0-or-later
// Auto-generated by scripts/capture-lang-thumbs.ts — do not edit manually.

export const CAPTURED_3D_THUMB_SLUGS = ${JSON.stringify(slugs, null, 2)} as const;

const CAPTURED_3D_THUMB_SET = new Set<string>(CAPTURED_3D_THUMB_SLUGS);

export function getLang3dThumbUrls(slug: string): { light: string; dark: string } | undefined {
  if (CAPTURED_3D_THUMB_SET.has(slug)) {
    return {
      light: \`/assets/lang-thumbs/\${slug}-light.webp\`,
      dark: \`/assets/lang-thumbs/\${slug}-dark.webp\`,
    };
  }
  return undefined;
}
`;
  fs.writeFileSync(thumbsManifestPath, content, "utf8");
  console.log(`✓ Updated ${path.relative(docsRoot, thumbsManifestPath)} (${slugs.length} 3D thumbnails)`);
}

async function main(): Promise<void> {
  const urlArg = parseArg("--url=");
  const slugArg = parseArg("--slug=");
  const slugsArg = parseArg("--slugs=");
  const presetArg = parseArg("--preset=");
  const force = hasFlag("--force");
  const concurrencyRaw = Number.parseInt(parseArg("--concurrency=") || "3", 10);
  const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1 ? concurrencyRaw : 3;

  let targetSlugs: string[] = [];
  if (slugsArg) {
    targetSlugs = slugsArg
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (slugArg) {
    targetSlugs = [slugArg];
  } else if (presetArg === "3d" || !presetArg) {
    targetSlugs = loadThreeDSlugs();
  }

  let server: http.Server | undefined;
  let baseUrl = urlArg.replace(/\/$/, "");
  if (!baseUrl) {
    const started = await startStaticServer(distDir);
    server = started.server;
    baseUrl = started.baseUrl;
  }

  const failedSlugs = new Set<string>();
  try {
    const slugsToRun = force
      ? [...targetSlugs]
      : targetSlugs.filter((slug) => {
          const lightOut = path.join(thumbsOutDir, `${slug}-light.webp`);
          const darkOut = path.join(thumbsOutDir, `${slug}-dark.webp`);
          return !fs.existsSync(lightOut) || !fs.existsSync(darkOut);
        });

    for (const theme of ["light", "dark"] as const) {
      const queue = slugsToRun.filter((slug) => {
        if (failedSlugs.has(slug)) return false;
        const out = path.join(thumbsOutDir, `${slug}-${theme}.webp`);
        return force || !fs.existsSync(out);
      });
      const workerCount = Math.min(concurrency, Math.max(1, queue.length));
      if (workerCount === 0) continue;
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          const browser = await launchBrowser();
          let session: ThemeSession | null = null;
          try {
            while (queue.length > 0) {
              const slug = queue.shift();
              if (!slug) break;
              try {
                if (!session) session = await openThemeSession(browser, baseUrl, theme);
                await captureSlugInSession(session, slug, theme, force);
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                console.warn(`⚠ Skipped ${slug} (${theme}): ${reason}`);
                failedSlugs.add(slug);
                await session?.context.close().catch(() => {});
                session = null;
              }
            }
          } finally {
            await session?.context.close().catch(() => {});
            await browser.close();
          }
        }),
      );
    }

    for (const slug of targetSlugs) {
      const lightOut = path.join(thumbsOutDir, `${slug}-light.webp`);
      const darkOut = path.join(thumbsOutDir, `${slug}-dark.webp`);
      if (fs.existsSync(lightOut) && !fs.existsSync(darkOut)) fs.rmSync(lightOut, { force: true });
      if (fs.existsSync(darkOut) && !fs.existsSync(lightOut)) fs.rmSync(darkOut, { force: true });
    }
    writeThumbManifest();
    if (failedSlugs.size > 0) {
      console.warn(
        `[capture-lang-thumbs] Completed with ${failedSlugs.size} fallback(s) (will use SVG/code fallback): ${Array.from(failedSlugs).join(", ")}`,
      );
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  }
}

await main();

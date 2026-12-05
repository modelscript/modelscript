// SPDX-License-Identifier: AGPL-3.0-or-later
/* global window */

/**
 * Browser lifecycle, 1920x1080 video recording context, optional static preview
 * server for `apps/docs`, and optional ffmpeg MP4 transcode helpers.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { installCursorOverlay } from "./cursor-overlay.mjs";

export const DEFAULT_VIEWPORT = Object.freeze({ width: 1920, height: 1080 });
export const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
export const DOCS_DIST_DIR = path.join(REPO_ROOT, "apps", "docs", "docs", ".vitepress", "dist");

/**
 * Discovers a locally installed Chromium binary if Playwright's default lookup fails.
 *
 * @returns {string | undefined}
 */
export function findFallbackChromium() {
  const cacheRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(cacheRoot)) {
    const dirs = fs.readdirSync(cacheRoot).sort().reverse();
    for (const dir of dirs) {
      if (dir.startsWith("chromium-")) {
        const candidate = path.join(cacheRoot, dir, "chrome-linux64", "chrome");
        if (fs.existsSync(candidate)) return candidate;
      }
      if (dir.startsWith("chromium_headless_shell-")) {
        const candidate = path.join(cacheRoot, dir, "chrome-headless-shell-linux64", "chrome-headless-shell");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  for (const sysBin of ["/usr/bin/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium-browser"]) {
    if (fs.existsSync(sysBin)) return sysBin;
  }
  return undefined;
}

/**
 * Returns true when a Linux DRM GPU render node is available for hardware WebGL.
 *
 * @returns {boolean}
 */
export function hasHardwareGpu() {
  return fs.existsSync("/dev/dri/renderD128") || fs.existsSync("/dev/dri/card0");
}

/**
 * Launches Chromium with hardware-accelerated WebGL when a GPU is available,
 * falling back to SwiftShader only on headless hosts without `/dev/dri` or when
 * `softwareGl: true` is requested.
 *
 * @param {{ headed?: boolean, softwareGl?: boolean }} [options]
 * @returns {Promise<import("playwright").Browser>}
 */
export async function launchRecordingBrowser(options = {}) {
  const useSoftwareGl = options.softwareGl ?? !hasHardwareGpu();
  const glArgs = useSoftwareGl
    ? [
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-webgl",
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
      ]
    : ["--enable-gpu", "--enable-webgl", "--enable-accelerated-2d-canvas", "--ignore-gpu-blocklist"];

  const launchOpts = {
    headless: !options.headed,
    args: [
      ...glArgs,
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--window-size=1920,1080",
    ],
  };

  try {
    return await chromium.launch(launchOpts);
  } catch (err) {
    const executablePath = findFallbackChromium();
    if (!executablePath) throw err;
    return await chromium.launch({ ...launchOpts, executablePath });
  }
}

/**
 * Creates a 1920x1080 Playwright BrowserContext with the custom 32px cursor
 * overlay pre-installed via `addInitScript`. Enables Playwright's built-in
 * `recordVideo` only when `recordDir` is provided (fallback mode).
 *
 * @param {import("playwright").Browser} browser
 * @param {{
 *   recordDir?: string,
 *   viewport?: { width: number, height: number },
 *   theme?: "light" | "dark",
 *   cursor?: import("./cursor-overlay.mjs").CursorOverlayOptions,
 * }} options
 * @returns {Promise<import("playwright").BrowserContext>}
 */
export async function createRecordingContext(browser, options = {}) {
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  /** @type {import("playwright").BrowserContextOptions} */
  const contextOptions = {
    viewport,
    deviceScaleFactor: 1,
    colorScheme: options.theme ?? "light",
  };

  if (options.recordDir) {
    fs.mkdirSync(options.recordDir, { recursive: true });
    contextOptions.recordVideo = {
      dir: options.recordDir,
      size: viewport,
    };
  }

  const context = await browser.newContext(contextOptions);

  if (options.theme) {
    await context.addInitScript((t) => {
      try {
        window.localStorage.setItem("vitepress-theme-appearance", t);
      } catch {
        // Ignore storage errors on opaque origins.
      }
    }, options.theme);
  }

  await installCursorOverlay(context, options.cursor);
  return context;
}

/**
 * Checks whether an HTTP endpoint is currently reachable.
 *
 * @param {string} url
 * @param {number} [timeoutMs=1500]
 * @returns {Promise<boolean>}
 */
export async function isUrlReachable(url, timeoutMs = 1500) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, { method: "HEAD", signal: controller.signal });
    clearTimeout(timer);
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

/**
 * Starts a lightweight static HTTP server for `apps/docs/docs/.vitepress/dist`
 * with COOP/COEP-friendly headers and clean VitePress SPA/HTML fallback.
 *
 * @param {{ distDir?: string, port?: number }} [options]
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function startDocsStaticServer(options = {}) {
  const distDir = options.distDir ?? DOCS_DIST_DIR;
  if (!fs.existsSync(distDir)) {
    throw new Error(
      `Docs build directory not found at ${distDir}. Run "pnpm --filter @modelscript/docs run build" or pass --url=<live-url>.`,
    );
  }

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    let pathname = decodeURIComponent(reqUrl.pathname);
    if (pathname.endsWith("/")) pathname += "index.html";

    let filePath = path.resolve(distDir, `.${pathname}`);
    if (!filePath.startsWith(distDir)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const htmlCandidate = `${filePath}.html`;
      const indexCandidate = path.join(filePath, "index.html");
      const stdlibCandidate = pathname.startsWith("/lsp/server/dist/")
        ? path.join(REPO_ROOT, "scripts", path.basename(pathname))
        : "";
      const cachedEditorRoot = path.join(REPO_ROOT, "apps", "docs", ".cache", "docs-editor");
      const editorRelPath = pathname.startsWith("/assets/docs-editor/")
        ? pathname.slice("/assets/docs-editor/".length)
        : "";
      const cachedEditorCandidate = editorRelPath ? path.resolve(cachedEditorRoot, editorRelPath) : "";
      const hasCachedEditorFile =
        cachedEditorCandidate &&
        cachedEditorCandidate.startsWith(cachedEditorRoot) &&
        fs.existsSync(cachedEditorCandidate) &&
        fs.statSync(cachedEditorCandidate).isFile();

      if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
        filePath = htmlCandidate;
      } else if (fs.existsSync(indexCandidate) && fs.statSync(indexCandidate).isFile()) {
        filePath = indexCandidate;
      } else if (stdlibCandidate && fs.existsSync(stdlibCandidate) && fs.statSync(stdlibCandidate).isFile()) {
        filePath = stdlibCandidate;
      } else if (hasCachedEditorFile) {
        filePath = cachedEditorCandidate;
      } else {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": "no-cache",
    });

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (options.port ?? 4180);
  const url = `http://127.0.0.1:${port}/`;

  return {
    url,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Optionally transcodes a recorded `.webm` file into a high-compatibility `.mp4`
 * using `ffmpeg` if available on PATH.
 *
 * @param {string} webmPath
 * @returns {Promise<string | null>}
 */
export async function transcodeToMp4(webmPath) {
  const mp4Path = webmPath.replace(/\.webm$/i, ".mp4");
  return new Promise((resolve) => {
    const proc = spawn(
      "ffmpeg",
      [
        "-y",
        "-i",
        webmPath,
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        mp4Path,
      ],
      { stdio: "ignore" },
    );
    proc.on("error", () => resolve(null));
    proc.on("close", (code) => resolve(code === 0 ? mp4Path : null));
  });
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "fs";
import path from "path";
import puppeteer, { type Browser, type Page } from "puppeteer";
import { fileURLToPath } from "url";
import type { LibraryDatabase } from "../database.js";
import { getAuthDatabase } from "../middleware/auth-middleware.js";
import {
  renderCfdAnimationIsometricSvg,
  renderCfdConfigIsometricSvg,
  renderStepIsometricSvg,
  renderVtuIsometricSvg,
} from "../services/artifact-preprocessor.js";
import { resolveLocalUploadBuffer } from "../util/cad-converter.js";
import { logger } from "../util/logger.js";

const _filename = fileURLToPath(import.meta.url);
const _dirname = path.dirname(_filename);

function resolveDatabase(db?: LibraryDatabase): LibraryDatabase | null {
  return db ?? getAuthDatabase();
}

interface ThumbnailTask {
  artifactId: number | string;
  anchor?: string | undefined;
  db?: LibraryDatabase | undefined;
  resolve: (val: string | null) => void;
}

const queue: ThumbnailTask[] = [];
let isProcessingQueue = false;
let isShuttingDown = false;
let activeBrowser: Browser | null = null;
let browserLaunchPromise: Promise<Browser | null> | null = null;

async function getOrLaunchBrowser(): Promise<Browser | null> {
  if (isShuttingDown) {
    return null;
  }
  if (activeBrowser) {
    if (activeBrowser.connected) {
      return activeBrowser;
    }
    activeBrowser = null;
  }
  if (browserLaunchPromise) {
    return browserLaunchPromise;
  }

  browserLaunchPromise = (async () => {
    try {
      logger.info("[Thumbnail Worker] Launching headless browser");
      const browser = await puppeteer.launch({
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--enable-webgl",
          "--ignore-gpu-blocklist",
          "--enable-gpu",
          "--use-gl=angle",
          "--use-angle=swiftshader",
          "--enable-unsafe-swiftshader",
          "--window-size=800,600",
        ],
      });
      browser.on("disconnected", () => {
        if (activeBrowser === browser) {
          activeBrowser = null;
        }
      });
      if (isShuttingDown) {
        await browser.close().catch(() => {});
        return null;
      }
      activeBrowser = browser;
      return browser;
    } finally {
      browserLaunchPromise = null;
    }
  })();

  return browserLaunchPromise;
}

/**
 * Gracefully shuts down the thumbnail worker, draining queued tasks and
 * closing any tracked headless Chromium browser instance.
 */
export async function shutdownThumbnailWorker(): Promise<void> {
  isShuttingDown = true;

  while (queue.length > 0) {
    const task = queue.shift();
    task?.resolve(null);
  }

  if (browserLaunchPromise) {
    try {
      const launching = await browserLaunchPromise;
      if (launching && launching !== activeBrowser) {
        await launching.close().catch(() => {});
      }
    } catch {
      // Ignore browser launch failures during shutdown
    } finally {
      browserLaunchPromise = null;
    }
  }

  const browser = activeBrowser;
  activeBrowser = null;
  if (browser) {
    try {
      await browser.close();
    } catch (err) {
      logger.warn("[Thumbnail Worker] Error closing headless browser during shutdown:", err);
    }
  }
}

async function processQueue(): Promise<void> {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  while (queue.length > 0 && !isShuttingDown) {
    const task = queue.shift()!;
    try {
      const res = await doGenerateThumbnail(task.artifactId, task.anchor, task.db);
      task.resolve(res);
    } catch (err) {
      logger.error(`[Thumbnail Worker] Unhandled error processing artifact ${task.artifactId}:`, err);
      task.resolve(null);
    }
  }

  isProcessingQueue = false;
}

const MAX_THUMBNAIL_QUEUE = 100;
const SAFE_ARTIFACT_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export function generateThumbnail(
  artifactId: number | string,
  anchor?: string,
  db?: LibraryDatabase,
): Promise<string | null> {
  if (process.env["NODE_ENV"] === "test" || isShuttingDown) {
    return Promise.resolve(null);
  }
  const resolvedDb = resolveDatabase(db);
  if (!resolvedDb || !resolvedDb.isOpen()) {
    logger.warn(`[Thumbnail Worker] Skipping thumbnail generation for ${artifactId}: no open database available`);
    return Promise.resolve(null);
  }
  const isValid =
    typeof artifactId === "number"
      ? Number.isFinite(artifactId) && artifactId > 0
      : typeof artifactId === "string" && SAFE_ARTIFACT_ID_REGEX.test(artifactId.trim());
  if (!isValid) {
    return Promise.resolve(null);
  }
  const cleanId = typeof artifactId === "string" ? artifactId.trim() : artifactId;
  if (queue.length >= MAX_THUMBNAIL_QUEUE) {
    logger.warn(`[Thumbnail Worker] Queue full (${MAX_THUMBNAIL_QUEUE}), dropping thumbnail task for ${cleanId}`);
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    queue.push({ artifactId: cleanId, anchor, db: resolvedDb, resolve });
    processQueue().catch((err) => {
      logger.error("[Thumbnail Worker] Process queue failed:", err);
    });
  });
}

async function doGenerateThumbnail(
  artifactId: number | string,
  anchor?: string,
  injectedDb?: LibraryDatabase,
): Promise<string | null> {
  const db = resolveDatabase(injectedDb);
  if (!db || !db.isOpen()) {
    logger.warn(`[Thumbnail Worker] Skipping thumbnail generation for ${artifactId}: no open database available`);
    return null;
  }

  // Fast deterministic server-side 3D SVG thumbnail path for STEP, VTU, CFD Config, and CFD Animation artifacts
  try {
    const view = db.getArtifactView(artifactId);
    if (view && view.view_config) {
      const cfg = JSON.parse(view.view_config) as Record<string, unknown>;
      const vType = (view.view_type || "").toLowerCase();
      let svgContent: string | null = null;

      if (vType === "cad-step" || vType === "step" || vType === "cad" || vType === "stp") {
        let stepText =
          typeof cfg["stepSource"] === "string"
            ? cfg["stepSource"]
            : typeof cfg["code"] === "string"
              ? cfg["code"]
              : null;
        if (!stepText && typeof cfg["url"] === "string") {
          const buf = resolveLocalUploadBuffer(cfg["url"]);
          if (buf) {
            stepText = new TextDecoder().decode(buf);
          }
        }
        if (stepText && stepText.includes("CARTESIAN_POINT")) {
          svgContent = renderStepIsometricSvg(stepText, view.title || "CAD Assembly").svg;
        }
      } else if (vType === "simulation-result" || vType === "fea-result" || vType === "cfd-result") {
        let vtuText = typeof cfg["vtuInline"] === "string" ? cfg["vtuInline"] : null;
        const vtuUrl =
          typeof cfg["vtuUrl"] === "string" ? cfg["vtuUrl"] : typeof cfg["url"] === "string" ? cfg["url"] : null;
        if (!vtuText && vtuUrl) {
          const buf = resolveLocalUploadBuffer(vtuUrl);
          if (buf) {
            vtuText = new TextDecoder().decode(buf);
          }
        }
        if (!vtuText) {
          const isCfd =
            vType === "cfd-result" ||
            (view.title || "").toLowerCase().includes("cfd") ||
            cfg["solver"] === "openfoam" ||
            cfg["solver"] === "su2";
          const exampleRel = isCfd
            ? "../../../packages/examples/drone-chassis/drone_cfd.vtu"
            : "../../../packages/examples/drone-chassis/drone_fea.vtu";
          const examplePath = path.resolve(_dirname, "../", exampleRel);
          if (fs.existsSync(examplePath)) {
            vtuText = fs.readFileSync(examplePath, "utf-8");
          }
        }
        if (vtuText && vtuText.includes("<VTKFile")) {
          const fieldUnits =
            cfg["fieldUnits"] && typeof cfg["fieldUnits"] === "object"
              ? (cfg["fieldUnits"] as Record<string, string>)
              : undefined;
          svgContent = renderVtuIsometricSvg(vtuText, view.title || "Simulation Result", fieldUnits).svg;
        }
      } else if (vType === "cfd-config" || vType === "cfd-su2") {
        svgContent = renderCfdConfigIsometricSvg(
          {
            solver: typeof cfg["solver"] === "string" ? cfg["solver"] : undefined,
            machNumber: typeof cfg["machNumber"] === "number" ? cfg["machNumber"] : 0.82,
            aoa: typeof cfg["aoa"] === "number" ? cfg["aoa"] : 2.75,
          },
          view.title || "SU2 CFD Flow",
        );
      } else if (vType === "cfd-animation" && Array.isArray(cfg["frames"])) {
        const moldGeo =
          cfg["moldGeometry"] && typeof cfg["moldGeometry"] === "object"
            ? (cfg["moldGeometry"] as { length?: number; width?: number; height?: number })
            : undefined;
        svgContent = renderCfdAnimationIsometricSvg(
          cfg["frames"] as Parameters<typeof renderCfdAnimationIsometricSvg>[0],
          moldGeo,
        ).svg;
      }

      if (svgContent) {
        const outDir = path.join(_dirname, "../../public/thumbnails");
        if (!fs.existsSync(outDir)) {
          fs.mkdirSync(outDir, { recursive: true });
        }
        const thumbnailName = `artifact_${artifactId}_iso.svg`;
        const outPath = path.join(outDir, thumbnailName);
        fs.writeFileSync(outPath, svgContent, "utf-8");
        const thumbnailUrl = `/thumbnails/${thumbnailName}`;
        db.updateArtifactThumbnail(artifactId, thumbnailUrl, thumbnailUrl);
        logger.info(`[Thumbnail Worker] Generated deterministic 3D SVG thumbnail for artifact ${artifactId}`);
        return thumbnailUrl;
      }
    }
  } catch (fastErr) {
    logger.warn(`[Thumbnail Worker] Fast SVG generation skipped for ${artifactId}:`, fastErr);
  }

  if (process.env["ENABLE_INPROCESS_THUMBNAILS"] === "false") {
    return null;
  }
  if (isShuttingDown) {
    return null;
  }

  let browser: Browser | null = null;
  let page: Page | null = null;
  try {
    browser = await getOrLaunchBrowser();
    if (!browser) {
      return null;
    }

    const activePage = await browser.newPage();
    page = activePage;
    await activePage.setViewport({ width: 800, height: 600, deviceScaleFactor: 2 });

    const webPort = process.env["WEB_PORT"] || 3000;
    const allowedLocalOrigins = new Set([
      `http://localhost:${webPort}`,
      `http://127.0.0.1:${webPort}`,
      `http://[::1]:${webPort}`,
    ]);

    await activePage.setRequestInterception(true);
    activePage.on("request", (interceptedReq) => {
      const reqUrl = interceptedReq.url();
      if (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
        void interceptedReq.continue();
        return;
      }
      try {
        const parsed = new URL(reqUrl);
        if (allowedLocalOrigins.has(parsed.origin)) {
          void interceptedReq.continue();
          return;
        }
      } catch {
        // Invalid URL -> abort
      }
      void interceptedReq.abort();
    });

    const anchorQuery = anchor ? `&anchor=${encodeURIComponent(anchor)}` : "";
    const url = `http://localhost:${webPort}/render-artifact/${artifactId}?thumbnail=true${anchorQuery}`;

    const captureTheme = async (theme: "light" | "dark") => {
      await activePage.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
      logger.info(`[Thumbnail Worker] Navigating to ${url} (Theme: ${theme})`);

      await activePage.evaluateOnNewDocument(() => {
        (globalThis as unknown as { __ARTIFACT_READY?: boolean | undefined }).__ARTIFACT_READY = false;
      });

      await activePage.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });

      logger.info(`[Thumbnail Worker] Waiting for window.__ARTIFACT_READY`);
      await activePage.waitForFunction("window.__ARTIFACT_READY === true", { timeout: 20000 });

      await new Promise((r) => setTimeout(r, 800));

      const thumbnailName = `artifact_${artifactId}_${theme}_${Date.now()}.png`;
      const outDir = path.join(_dirname, "../../public/thumbnails");
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
      }
      const outPath = path.join(outDir, thumbnailName);

      logger.info(`[Thumbnail Worker] Capturing screenshot to ${outPath}`);
      await activePage.screenshot({ path: outPath });

      return `/thumbnails/${thumbnailName}`;
    };

    const thumbnailUrlLight = await captureTheme("light");
    const thumbnailUrlDark = await captureTheme("dark");

    if (db.isOpen()) {
      db.updateArtifactThumbnail(artifactId, thumbnailUrlLight, thumbnailUrlDark);
      logger.info(`[Thumbnail Worker] Successfully updated database for artifact ${artifactId}`);
    }

    return thumbnailUrlLight;
  } catch (err) {
    logger.error(`[Thumbnail Worker] Error generating thumbnail for ${artifactId}:`, err);
    if (browser && !browser.connected && activeBrowser === browser) {
      activeBrowser = null;
    }
    return null;
  } finally {
    if (page) {
      await page.close().catch(() => {});
    }
  }
}

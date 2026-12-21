// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Remotion automated multi-track video renderer.
 *
 * Serves the self-contained `<projectOutDir>` over a Range-capable local HTTP
 * server, bundles `scripts/automations/remotion/index.ts`, and renders
 * `out/final.mp4` via `@remotion/renderer`.
 */

import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { findFallbackChromium } from "../browser.mjs";

const execFileAsync = promisify(execFile);

const REMOTION_ENTRY = path.resolve(import.meta.dirname, "../../remotion/index.ts");

const MEDIA_MIME = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

/**
 * Starts a local HTTP server rooted at `rootDir` with full `Range` request support
 * (`206 Partial Content`) so Remotion's `<OffthreadVideo>` and `<Audio>` can seek cleanly.
 *
 * @param {string} rootDir
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function startMediaServer(rootDir) {
  const absRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
    const filePath = path.resolve(absRoot, relPath);

    if (!filePath.startsWith(absRoot + path.sep) && filePath !== absRoot) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MEDIA_MIME[ext] ?? "application/octet-stream";

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", contentType);

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(total - 1, Number.parseInt(match[2], 10)) : total - 1;
      if (start >= total || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(end - start + 1),
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      res.on("close", () => stream.destroy());
      stream.on("error", () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, { "Content-Length": String(total) });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    res.on("close", () => stream.destroy());
    stream.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 4190;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export const DEFAULT_RENDER_CONCURRENCY = Math.max(1, os.cpus().length);

/**
 * Bundles the Remotion composition once so multi-theme renders can reuse the
 * compiled webpack bundle without paying bundling cost per variant.
 *
 * @returns {Promise<string>}
 */
export async function bundleRemotionProject() {
  return bundle({
    entryPoint: REMOTION_ENTRY,
    webpackOverride: (config) => ({
      ...config,
      resolve: {
        ...config.resolve,
        extensionAlias: {
          ...config.resolve?.extensionAlias,
          ".js": [".ts", ".tsx", ".js"],
          ".jsx": [".tsx", ".jsx"],
        },
      },
    }),
  });
}

/**
 * Renders `out/final.mp4` inside `projectOutDir` using Remotion.
 *
 * @param {{
 *   timeline: Record<string, unknown>,
 *   projectOutDir: string,
 *   outputPath?: string,
 *   serveUrl?: string,
 *   concurrency?: number,
 *   onProgress?: (progressPct: number) => void,
 * }} options
 * @returns {Promise<string>} Path to rendered `final.mp4`
 */
export async function renderWithRemotion(options) {
  const { timeline, projectOutDir } = options;
  const outputLocation = options.outputPath ?? path.join(projectOutDir, "out", "final.mp4");
  const envConcurrency = Number.parseInt(process.env.REMOTION_CONCURRENCY ?? "", 10);
  const maxConcurrency = Math.max(1, os.cpus().length);
  const concurrency = Math.max(
    1,
    Math.min(
      maxConcurrency,
      options.concurrency ??
        (Number.isFinite(envConcurrency) && envConcurrency >= 1 ? envConcurrency : DEFAULT_RENDER_CONCURRENCY),
    ),
  );
  fs.mkdirSync(path.dirname(outputLocation), { recursive: true });

  const mediaServer = await startMediaServer(projectOutDir);
  const browserExecutable = findFallbackChromium();

  try {
    const serveUrl = options.serveUrl ?? (await bundleRemotionProject());

    const inputProps = {
      timeline,
      mediaBaseUrl: mediaServer.url,
    };

    const composition = await selectComposition({
      serveUrl,
      id: "ProductVideo",
      inputProps,
      browserExecutable,
    });

    let lastLoggedPct = -10;
    await renderMedia({
      composition,
      serveUrl,
      codec: "h264",
      outputLocation,
      inputProps,
      browserExecutable,
      concurrency,
      offthreadVideoThreads: Math.min(4, concurrency),
      offthreadVideoCacheSizeInBytes: 512 * 1024 * 1024,
      timeoutInMilliseconds: 120_000,
      onProgress: ({ progress }) => {
        const pct = Math.floor(progress * 100);
        if (pct >= lastLoggedPct + 10) {
          lastLoggedPct = pct;
          options.onProgress?.(pct);
        }
      },
    });

    // Post-render audio safety limiter (non-pumping, preserves steady background music volume)
    const masteredTmp = `${outputLocation}.master-${Date.now()}.mp4`;
    try {
      await execFileAsync("ffmpeg", [
        "-y",
        "-loglevel",
        "error",
        "-i",
        outputLocation,
        "-c:v",
        "copy",
        "-af",
        "alimiter=limit=0.95:attack=5:release=50",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-movflags",
        "+faststart",
        masteredTmp,
      ]);
      fs.renameSync(masteredTmp, outputLocation);
    } finally {
      if (fs.existsSync(masteredTmp)) {
        fs.rmSync(masteredTmp, { force: true });
      }
    }

    return outputLocation;
  } finally {
    await mediaServer.close();
  }
}

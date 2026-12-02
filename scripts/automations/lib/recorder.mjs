// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-FPS 1920x1080 video recorder using Chrome DevTools Protocol
 * `Page.startScreencast` piped into `ffmpeg` with real wall-clock timestamps,
 * producing smooth constant-frame-rate (60fps default) MP4 or WebM output.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Checks whether `ffmpeg` is available on PATH.
 *
 * @returns {boolean}
 */
export function hasFfmpeg() {
  const result = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return result.status === 0;
}

/**
 * Starts a CDP `Page.startScreencast` recording session piped into `ffmpeg`.
 *
 * Unlike Playwright's built-in `recordVideo` (which is capped at 25fps low-bitrate VP8),
 * this captures every compositor frame (`everyNthFrame: 1`) with real wall-clock timing
 * and encodes a smooth constant-frame-rate 1920x1080 video.
 *
 * @param {import("playwright").Page} page
 * @param {{
 *   outputPath: string,
 *   width?: number,
 *   height?: number,
 *   fps?: number,
 *   quality?: number,
 * }} options
 * @returns {Promise<{ stop: () => Promise<{ outputPath: string, framesReceived: number }> }>}
 */
export async function startCdpRecorder(page, options) {
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const fps = options.fps ?? 60;
  const quality = options.quality ?? 92;
  const outputPath = options.outputPath;
  const isMp4 = outputPath.toLowerCase().endsWith(".mp4");

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const codecArgs = isMp4
    ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]
    : ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "24", "-deadline", "realtime", "-cpu-used", "5", "-row-mt", "1"];

  const ffmpeg = spawn(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-use_wallclock_as_timestamps",
      "1",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-i",
      "-",
      "-vf",
      `fps=${fps},scale=${width}:${height}:flags=lanczos`,
      "-r",
      String(fps),
      ...codecArgs,
      outputPath,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );

  let ffmpegStderr = "";
  ffmpeg.stderr.on("data", (chunk) => {
    ffmpegStderr += chunk.toString();
  });

  const ffmpegClosed = new Promise((resolve, reject) => {
    ffmpeg.once("error", reject);
    ffmpeg.once("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${ffmpegStderr.trim() || "unknown error"}`));
      }
    });
  });

  const cdp = await page.context().newCDPSession(page);
  let stopped = false;
  let framesReceived = 0;
  /** @type {Buffer | null} */
  let lastFrameBuffer = null;

  // Keep a lightweight heartbeat during static pauses so ffmpeg's wallclock
  // pipeline never stalls waiting for a new compositor damage rect.
  const heartbeat = setInterval(
    () => {
      if (stopped || !lastFrameBuffer || !ffmpeg.stdin.writable) return;
      if (ffmpeg.stdin.writableNeedDrain) return;
      ffmpeg.stdin.write(lastFrameBuffer);
    },
    Math.max(16, Math.round(1000 / Math.min(fps, 30))),
  );

  cdp.on("Page.screencastFrame", async (frame) => {
    // Always acknowledge immediately so Chromium pushes the next compositor frame without throttling.
    cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
    if (stopped || !ffmpeg.stdin.writable) return;

    const buf = Buffer.from(frame.data, "base64");
    lastFrameBuffer = buf;
    framesReceived++;
    if (!ffmpeg.stdin.writableNeedDrain) {
      ffmpeg.stdin.write(buf);
    }
  });

  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality,
    maxWidth: width,
    maxHeight: height,
    everyNthFrame: 1,
  });

  return {
    async stop() {
      if (stopped) return { outputPath, framesReceived };
      stopped = true;
      clearInterval(heartbeat);

      await cdp.send("Page.stopScreencast").catch(() => {});
      await cdp.detach().catch(() => {});

      // Write one final frame so the tail of the recording is cleanly held.
      if (lastFrameBuffer && ffmpeg.stdin.writable) {
        ffmpeg.stdin.write(lastFrameBuffer);
      }
      ffmpeg.stdin.end();
      await ffmpegClosed;

      return { outputPath, framesReceived };
    },
  };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-FPS 1920x1080 video recorder using Chrome DevTools Protocol
 * `Page.startScreencast` piped into `ffmpeg` with real wall-clock timestamps,
 * producing smooth constant-frame-rate (60fps default) MP4 or WebM output.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

/**
 * Checks whether `ffmpeg` is available on PATH.
 *
 * @returns {boolean}
 */
export function hasFfmpeg() {
  const result = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return result.status === 0;
}

/** @type {boolean | null} */
let cachedVaapiH264 = null;

/**
 * Checks whether Intel/AMD Linux VA-API H.264 hardware encoding is usable on
 * `/dev/dri/renderD128` so CDP screencast capture offloads encoding off the CPU.
 *
 * @returns {boolean}
 */
export function hasVaapiH264() {
  if (cachedVaapiH264 !== null) return cachedVaapiH264;
  if (!fs.existsSync("/dev/dri/renderD128")) {
    cachedVaapiH264 = false;
    return false;
  }
  const probe = spawnSync(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=128x128:d=0.1:r=10",
      "-vaapi_device",
      "/dev/dri/renderD128",
      "-vf",
      "format=nv12,hwupload",
      "-c:v",
      "h264_vaapi",
      "-frames:v",
      "1",
      "-f",
      "null",
      "-",
    ],
    { stdio: "ignore", timeout: 5000 },
  );
  cachedVaapiH264 = probe.status === 0;
  return cachedVaapiH264;
}

/**
 * Parses an ffprobe rational frame rate string (e.g. `"60/1"` or `"60000/1001"`).
 *
 * @param {string | undefined} rawRate
 * @returns {number}
 */
function parseFps(rawRate) {
  if (!rawRate) return 60;
  const parts = String(rawRate).split("/");
  if (parts.length === 2) {
    const num = Number.parseFloat(parts[0]);
    const den = Number.parseFloat(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 1000) / 1000;
    }
  }
  const val = Number.parseFloat(String(rawRate));
  return Number.isFinite(val) && val > 0 ? val : 60;
}

/**
 * Probes a media file using `ffprobe` to extract exact duration, dimensions,
 * frame rate, and whether an audio stream is present.
 *
 * @param {string} filePath
 * @returns {Promise<{ durationMs: number, width: number, height: number, fps: number, hasAudio: boolean }>}
 */
export async function probeMedia(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`ffprobe failed for ${filePath}: ${res.stderr?.trim() || `exit code ${res.status}`}`);
  }
  const info = JSON.parse(res.stdout || "{}");
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  const audioStream = streams.find((s) => s.codec_type === "audio");

  const durationSec = Number.parseFloat(info.format?.duration ?? videoStream?.duration ?? "0");
  const durationMs = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0;
  const width = typeof videoStream?.width === "number" ? videoStream.width : 1920;
  const height = typeof videoStream?.height === "number" ? videoStream.height : 1080;
  const fps = parseFps(videoStream?.avg_frame_rate !== "0/0" ? videoStream?.avg_frame_rate : videoStream?.r_frame_rate);

  return {
    durationMs,
    width,
    height,
    fps,
    hasAudio: Boolean(audioStream),
  };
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
 *   softwareEncode?: boolean,
 * }} options
 * @returns {Promise<{
 *   stop: () => Promise<{ outputPath: string, framesReceived: number, durationMs: number }>,
 *   nowMs: () => number,
 *   getStartTimeMs: () => number | null,
 *   encoder: "h264_vaapi" | "libx264" | "libvpx-vp9",
 * }>}
 */
export async function startCdpRecorder(page, options) {
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const fps = options.fps ?? 30;
  const quality = options.quality ?? 72;
  const outputPath = options.outputPath;
  const isMp4 = outputPath.toLowerCase().endsWith(".mp4");
  const useVaapi = isMp4 && !options.softwareEncode && hasVaapiH264();
  /** @type {"h264_vaapi" | "libx264" | "libvpx-vp9"} */
  const encoder = !isMp4 ? "libvpx-vp9" : useVaapi ? "h264_vaapi" : "libx264";

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const vaapiDeviceArgs = useVaapi ? ["-vaapi_device", "/dev/dri/renderD128"] : [];
  // CDP screencast already outputs exact viewport dimensions (maxWidth x maxHeight),
  // so avoid a redundant full-frame CPU scale pass on every frame.
  const vfChain = useVaapi ? `fps=${fps},format=nv12,hwupload` : `fps=${fps}`;

  const codecArgs = !isMp4
    ? ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "24", "-deadline", "realtime", "-cpu-used", "5", "-row-mt", "1"]
    : useVaapi
      ? ["-c:v", "h264_vaapi", "-qp", "18", "-g", "15", "-bf", "0", "-movflags", "+faststart"]
      : [
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-crf",
          "16",
          "-g",
          "15",
          "-keyint_min",
          "15",
          "-bf",
          "0",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
        ];

  const ffmpeg = spawn(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      ...vaapiDeviceArgs,
      "-thread_queue_size",
      "512",
      "-use_wallclock_as_timestamps",
      "1",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-i",
      "-",
      "-vf",
      vfChain,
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
  /** @type {number | null} */
  let firstFrameAtMs = null;
  let lastLiveFrameAtMs = 0;
  /** @type {Buffer | null} */
  let lastFrameBuffer = null;

  const nowMs = () => (firstFrameAtMs === null ? 0 : Math.max(0, Math.round(performance.now() - firstFrameAtMs)));
  const getStartTimeMs = () => firstFrameAtMs;

  // Keep a lightweight heartbeat only during static pauses (>120ms since last live frame)
  // so ffmpeg's wallclock pipeline never stalls without colliding with live 60fps motion.
  const heartbeat = setInterval(
    () => {
      if (stopped || !lastFrameBuffer || !ffmpeg.stdin.writable || firstFrameAtMs === null) return;
      if (performance.now() - lastLiveFrameAtMs <= 120) return;
      if (ffmpeg.stdin.writableNeedDrain) return;
      ffmpeg.stdin.write(lastFrameBuffer);
    },
    Math.max(33, Math.round(1000 / Math.min(fps, 30))),
  );

  cdp.on("Page.screencastFrame", async (frame) => {
    // Always acknowledge immediately so Chromium pushes the next compositor frame without throttling.
    cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
    if (stopped || !ffmpeg.stdin.writable) return;

    const buf = Buffer.from(frame.data, "base64");
    lastFrameBuffer = buf;
    lastLiveFrameAtMs = performance.now();
    framesReceived++;
    if (firstFrameAtMs === null) {
      firstFrameAtMs = lastLiveFrameAtMs;
    }
    if (!ffmpeg.stdin.writableNeedDrain) {
      ffmpeg.stdin.write(buf);
    }
  });

  // On a 60Hz compositor, capturing every 2nd frame for <=30fps halves Chromium JPEG encoding,
  // base64 IPC transfer, and ffmpeg MJPEG decode overhead without losing target frame rate.
  const everyNthFrame = fps <= 30 ? 2 : 1;

  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality,
    maxWidth: width,
    maxHeight: height,
    everyNthFrame,
  });

  return {
    nowMs,
    getStartTimeMs,
    encoder,
    async stop() {
      if (stopped) {
        let durationMs = nowMs();
        try {
          durationMs = (await probeMedia(outputPath)).durationMs || durationMs;
        } catch {
          // Fallback to wall-clock duration if ffprobe fails.
        }
        return { outputPath, framesReceived, durationMs };
      }
      const fallbackDurationMs = nowMs();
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

      let durationMs = fallbackDurationMs;
      try {
        durationMs = (await probeMedia(outputPath)).durationMs || fallbackDurationMs;
      } catch {
        // Fallback to wall-clock duration if ffprobe fails.
      }

      return { outputPath, framesReceived, durationMs };
    },
  };
}

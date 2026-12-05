// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pixabay video B-roll fetcher & 1080p60 H.264 normalizer with SHA-256 disk caching.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

/**
 * Parses a key from a dotenv file if present.
 *
 * @param {string} filePath
 * @param {string[]} keys
 * @returns {string | null}
 */
function readEnvKeyFromFile(filePath, keys) {
  if (!fs.existsSync(filePath)) return null;
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    if (!keys.includes(k)) continue;
    let v = trimmed.slice(eqIdx + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
      (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
    ) {
      v = v.slice(1, -1);
    }
    if (v) return v;
  }
  return null;
}

/**
 * Resolves `PIXABAY_API_KEY` from `process.env`, `.env.local`, or `.env`.
 *
 * @returns {string | null}
 */
export function resolvePixabayApiKey() {
  const fromEnv = process.env.PIXABAY_API_KEY;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const keys = ["PIXABAY_API_KEY"];
  return (
    readEnvKeyFromFile(path.join(REPO_ROOT, ".env.local"), keys) ??
    readEnvKeyFromFile(path.join(REPO_ROOT, ".env"), keys)
  );
}

/**
 * Runs a subprocess returning stdout/stderr or rejecting cleanly on non-zero exit.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {Promise<void>}
 */
function runSubprocess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code}: ${stderr.slice(0, 400)}`));
      }
    });
  });
}

/**
 * Fetches a licensed Pixabay video by numeric ID and transcodes a trimmed,
 * muted 1920x1080@60fps `yuv420p` H.264 MP4 clip with SHA-256 disk caching.
 *
 * @param {{
 *   pixabayId: number | string,
 *   startSec?: number,
 *   durationSec?: number,
 *   outputMp4Path: string,
 * }} options
 * @returns {Promise<{ outputPath: string, cached: boolean }>}
 */
export async function ensurePixabayBroll(options) {
  const pixabayId = String(options.pixabayId).trim();
  const startSec = Math.max(0, Number(options.startSec) || 0);
  const durationSec = Math.max(1, Number(options.durationSec) || 6);
  const outputMp4Path = path.resolve(options.outputMp4Path);
  const hashPath = `${outputMp4Path}.sha256`;

  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify({ provider: "pixabay", pixabayId, startSec, durationSec }))
    .digest("hex");

  if (fs.existsSync(outputMp4Path) && fs.existsSync(hashPath)) {
    const existing = fs.readFileSync(hashPath, "utf8").trim();
    if (existing === digest) {
      return { outputPath: outputMp4Path, cached: true };
    }
  }

  const apiKey = resolvePixabayApiKey();
  if (!apiKey) {
    throw new Error("PIXABAY_API_KEY is missing from environment and .env.local/.env.");
  }

  fs.mkdirSync(path.dirname(outputMp4Path), { recursive: true });

  const metaRes = await fetch(
    `https://pixabay.com/api/videos/?key=${encodeURIComponent(apiKey)}&id=${encodeURIComponent(pixabayId)}`,
  );
  if (!metaRes.ok) {
    throw new Error(`Pixabay metadata lookup failed for ID ${pixabayId}: HTTP ${metaRes.status}`);
  }
  const metaJson =
    /** @type {{ hits?: Array<{ videos?: Record<string, { url?: string, width?: number, height?: number }> }> }} */ (
      await metaRes.json()
    );
  const hit = metaJson.hits?.[0];
  const candidateUrl =
    hit?.videos?.large?.url ?? hit?.videos?.medium?.url ?? hit?.videos?.small?.url ?? hit?.videos?.tiny?.url ?? null;
  if (!candidateUrl) {
    throw new Error(`Pixabay video ID ${pixabayId} returned no downloadable stream URL.`);
  }

  const tmpRawPath = `${outputMp4Path}.raw-${Date.now()}.mp4`;
  try {
    const vidRes = await fetch(candidateUrl);
    if (!vidRes.ok) {
      throw new Error(`Pixabay video download failed for ID ${pixabayId}: HTTP ${vidRes.status}`);
    }
    const buf = Buffer.from(await vidRes.arrayBuffer());
    fs.writeFileSync(tmpRawPath, buf);

    await runSubprocess("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      "-ss",
      String(startSec),
      "-t",
      String(durationSec),
      "-i",
      tmpRawPath,
      "-vf",
      "scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=60",
      "-an",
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
      outputMp4Path,
    ]);
  } finally {
    if (fs.existsSync(tmpRawPath)) {
      fs.rmSync(tmpRawPath, { force: true });
    }
  }

  fs.writeFileSync(hashPath, `${digest}\n`, "utf8");
  return { outputPath: outputMp4Path, cached: false };
}

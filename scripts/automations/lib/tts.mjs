// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Neural TTS voiceover synthesis via `edge-tts` (invoked through `uvx`) +
 * `ffmpeg` broadcast loudness normalization (-16 LUFS, 48kHz stereo PCM WAV)
 * with SHA-256 caching so unchanged narration lines reuse cached audio.
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Checks whether `uvx` is available on PATH to run `edge-tts`.
 *
 * @returns {boolean}
 */
export function hasEdgeTts() {
  const res = spawnSync("uvx", ["--version"], { stdio: "ignore" });
  return res.status === 0;
}

/**
 * Runs a subprocess with an explicit timeout and captures stderr on failure.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} [timeoutMs=45000]
 */
function runSubprocess(cmd, args, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim() || "unknown error"}`));
      }
    });
  });
}

/**
 * Synthesizes a spoken narration line to a 48kHz 16-bit stereo WAV file.
 *
 * @param {{
 *   text: string,
 *   voice?: string,
 *   rate?: string,
 *   outputWavPath: string,
 * }} options
 * @returns {Promise<{ outputPath: string, cached: boolean }>}
 */
export async function synthesizeVoiceover(options) {
  const text = options.text.trim();
  if (!text) {
    throw new Error("Cannot synthesize empty narration text.");
  }

  const voice = options.voice ?? "en-US-AndrewMultilingualNeural";
  const rate = options.rate ?? "+2%";
  const outputWavPath = path.resolve(options.outputWavPath);
  const hashPath = `${outputWavPath}.sha256`;
  const digest = crypto.createHash("sha256").update(JSON.stringify({ text, voice, rate })).digest("hex");

  if (fs.existsSync(outputWavPath) && fs.existsSync(hashPath)) {
    const existingHash = fs.readFileSync(hashPath, "utf8").trim();
    if (existingHash === digest) {
      return { outputPath: outputWavPath, cached: true };
    }
  }

  fs.mkdirSync(path.dirname(outputWavPath), { recursive: true });
  const tmpMp3 = `${outputWavPath}.tmp-${Date.now()}.mp3`;

  try {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await runSubprocess("uvx", [
          "--from",
          "edge-tts",
          "edge-tts",
          "--voice",
          voice,
          `--rate=${rate}`,
          "--text",
          text,
          "--write-media",
          tmpMp3,
        ]);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, attempt * 900));
        }
      }
    }
    if (lastErr) {
      throw lastErr;
    }

    await runSubprocess("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      "-i",
      tmpMp3,
      "-af",
      "loudnorm=I=-16:TP=-1.5:LRA=11",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-c:a",
      "pcm_s16le",
      outputWavPath,
    ]);

    fs.writeFileSync(hashPath, `${digest}\n`, "utf8");
    return { outputPath: outputWavPath, cached: false };
  } finally {
    if (fs.existsSync(tmpMp3)) {
      fs.rmSync(tmpMp3, { force: true });
    }
  }
}

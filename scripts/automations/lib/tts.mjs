// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Neural TTS voiceover synthesis via Google AI Studio / Gemini TTS (default
 * voice: `Mako`) or `edge-tts` (invoked through `uvx`), plus `ffmpeg`
 * silence-trimming and broadcast loudness normalization (-16 LUFS, 48kHz
 * stereo PCM WAV) with SHA-256 caching so unchanged lines reuse cached audio.
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

/**
 * Parses `KEY=VALUE` lines from a dotenv file if present and returns the value for `keys`.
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
 * Resolves the Gemini API key from `process.env`, `.env.local`, or `.env`.
 *
 * @returns {string | null}
 */
export function resolveGeminiApiKey() {
  const fromEnv = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();

  const keys = ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
  return (
    readEnvKeyFromFile(path.join(REPO_ROOT, ".env.local"), keys) ??
    readEnvKeyFromFile(path.join(REPO_ROOT, ".env"), keys)
  );
}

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
 * Checks whether the requested TTS provider can synthesize audio in this environment.
 *
 * @param {string} [provider="edge-tts"]
 * @returns {boolean}
 */
export function isTtsAvailable(provider = "edge-tts") {
  if (provider === "gemini") {
    return Boolean(resolveGeminiApiKey()) || hasEdgeTts();
  }
  return hasEdgeTts();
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
 * Converts a rate percentage string (e.g. `"+8%"`) into an ffmpeg `atempo` factor.
 *
 * @param {string | undefined} rate
 * @returns {number}
 */
function parseRateToTempo(rate) {
  if (!rate) return 1.0;
  const m = /^([+-]?\d+(?:\.\d+)?)%$/.exec(rate.trim());
  if (!m) return 1.0;
  const pct = Number(m[1]);
  if (!Number.isFinite(pct)) return 1.0;
  return Math.max(0.8, Math.min(1.35, 1 + pct / 100));
}

/**
 * Computes the wait duration in ms after an HTTP 429/5xx response from Gemini TTS.
 *
 * @param {Response | null} res
 * @param {string} bodyText
 * @param {number} attempt
 * @returns {number}
 */
function parseGeminiRetryDelayMs(res, bodyText, attempt) {
  const retryHeader = res?.headers.get("retry-after");
  if (retryHeader) {
    const asNum = Number(retryHeader);
    if (Number.isFinite(asNum) && asNum > 0) {
      return Math.min(75_000, Math.ceil(asNum * 1000) + 1500);
    }
  }
  const match = /retry(?:\s+in|Delay":\s*)"?(\d+(?:\.\d+)?)s/i.exec(bodyText);
  if (match) {
    const secs = Number(match[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(75_000, Math.ceil(secs * 1000) + 1500);
    }
  }
  if (res?.status === 429) {
    return Math.min(65_000, attempt * 22_000);
  }
  return attempt * 2000;
}

/**
 * Calls Google Gemini TTS (`generateContent` with `responseModalities: ["AUDIO"]`)
 * and normalizes the audio output to 48kHz stereo PCM WAV.
 * Automatically falls back to `gemini-3.8-flash-lite-tts` if `gemini-3.8-flash-tts`
 * hits a daily free-tier request cap.
 *
 * @param {{
 *   text: string,
 *   model: string,
 *   voice: string,
 *   rate?: string,
 *   stylePrompt?: string,
 *   outputWavPath: string,
 * }} options
 */
async function synthesizeWithGemini(options) {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing from environment and .env.local/.env.");
  }

  const spokenText = options.text;
  const payload = {
    contents: [{ role: "user", parts: [{ text: spokenText }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: options.voice,
          },
        },
      },
    },
  };

  const modelsToTry =
    options.model === "gemini-3.8-flash-tts" ? ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"] : [options.model];

  /** @type {{ data: string, mimeType: string } | null} */
  let inlineAudio = null;
  /** @type {Error | null} */
  let lastErr = null;

  for (const activeModel of modelsToTry) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(activeModel)}:generateContent`;

    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 45_000);
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": apiKey,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timeout);

        if (!res.ok) {
          const bodyText = await res.text().catch(() => "");
          const isDailyLimit =
            /PerDay|requests per day/i.test(bodyText) && !/PerMinute|requests per minute/i.test(bodyText);
          const err = new Error(`Gemini TTS (${activeModel}) HTTP ${res.status}: ${bodyText.slice(0, 320)}`);
          lastErr = err;
          if (isDailyLimit) {
            // Switch immediately to fallback model instead of stalling on daily quota
            break;
          }
          const retryable = res.status === 429 || res.status >= 500;
          if (!retryable || attempt === 6) {
            break;
          }
          const waitMs =
            res.status === 429
              ? Math.max(12_000, parseGeminiRetryDelayMs(res, bodyText, attempt))
              : parseGeminiRetryDelayMs(res, bodyText, attempt);
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }

        const json =
          /** @type {{ candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string, mimeType?: string } }> } }> }} */ (
            await res.json()
          );
        const parts = json.candidates?.[0]?.content?.parts ?? [];
        const found = parts.find((p) => p.inlineData?.data);
        if (!found?.inlineData?.data) {
          throw new Error(`Gemini TTS (${activeModel}) response contained no inlineData audio payload.`);
        }
        inlineAudio = {
          data: found.inlineData.data,
          mimeType: found.inlineData.mimeType ?? "audio/L16;rate=24000",
        };
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt === 6) break;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }

    if (inlineAudio) break;
  }

  if (lastErr || !inlineAudio) {
    throw lastErr ?? new Error("Gemini TTS failed without response data.");
  }

  const audioBytes = Buffer.from(inlineAudio.data, "base64");
  const mime = inlineAudio.mimeType.toLowerCase();
  const isRawPcm = mime.includes("audio/l16") || mime.includes("audio/pcm");
  const rateMatch = /rate=(\d+)/.exec(mime);
  const sampleRate = rateMatch ? rateMatch[1] : "24000";

  const ext = isRawPcm ? ".pcm" : mime.includes("wav") ? ".wav" : mime.includes("ogg") ? ".ogg" : ".mp3";
  const tmpInput = `${options.outputWavPath}.tmp-${Date.now()}${ext}`;

  try {
    fs.writeFileSync(tmpInput, audioBytes);
    const inputArgs = isRawPcm ? ["-f", "s16le", "-ar", sampleRate, "-ac", "1", "-i", tmpInput] : ["-i", tmpInput];
    const tempo = parseRateToTempo(options.rate);
    const tempoFilter = Math.abs(tempo - 1.0) > 0.01 ? `atempo=${tempo.toFixed(3)},` : "";
    await runSubprocess("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      ...inputArgs,
      "-af",
      `silenceremove=start_periods=1:start_silence=0.04:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_silence=0.08:start_threshold=-45dB,areverse,${tempoFilter}loudnorm=I=-14:TP=-1.0:LRA=11`,
      "-ar",
      "48000",
      "-ac",
      "2",
      "-c:a",
      "pcm_s16le",
      options.outputWavPath,
    ]);
  } finally {
    if (fs.existsSync(tmpInput)) {
      fs.rmSync(tmpInput, { force: true });
    }
  }
}

/**
 * Synthesizes a spoken narration line via `edge-tts` and normalizes it to 48kHz stereo WAV.
 *
 * @param {{
 *   text: string,
 *   voice: string,
 *   rate: string,
 *   outputWavPath: string,
 * }} options
 */
async function synthesizeWithEdgeTts(options) {
  const tmpMp3 = `${options.outputWavPath}.tmp-${Date.now()}.mp3`;

  try {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await runSubprocess("uvx", [
          "--from",
          "edge-tts",
          "edge-tts",
          "--voice",
          options.voice,
          `--rate=${options.rate}`,
          "--text",
          options.text,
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
      "silenceremove=start_periods=1:start_silence=0.04:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_silence=0.08:start_threshold=-45dB,areverse,loudnorm=I=-14:TP=-1.0:LRA=11",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-c:a",
      "pcm_s16le",
      options.outputWavPath,
    ]);
  } finally {
    if (fs.existsSync(tmpMp3)) {
      fs.rmSync(tmpMp3, { force: true });
    }
  }
}

/**
 * Synthesizes a spoken narration line to a 48kHz 16-bit stereo WAV file.
 *
 * @param {{
 *   text: string,
 *   provider?: "gemini" | "edge-tts",
 *   model?: string,
 *   voice?: string,
 *   rate?: string,
 *   stylePrompt?: string,
 *   outputWavPath: string,
 * }} options
 * @returns {Promise<{ outputPath: string, cached: boolean }>}
 */
export async function synthesizeVoiceover(options) {
  const text = options.text.trim();
  if (!text) {
    throw new Error("Cannot synthesize empty narration text.");
  }

  const provider = options.provider ?? "edge-tts";
  const model = options.model ?? process.env.GEMINI_TTS_MODEL ?? "gemini-3.8-flash-tts";
  const voice = options.voice ?? (provider === "gemini" ? "Mako" : "en-US-AndrewMultilingualNeural");
  const rate = options.rate ?? "+2%";
  const stylePrompt = options.stylePrompt ?? "";
  const outputWavPath = path.resolve(options.outputWavPath);
  const hashPath = `${outputWavPath}.sha256`;
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify({ provider, model: provider === "gemini" ? model : "", voice, rate, stylePrompt, text }))
    .digest("hex");

  if (fs.existsSync(outputWavPath) && fs.existsSync(hashPath)) {
    const existingHash = fs.readFileSync(hashPath, "utf8").trim();
    if (existingHash === digest) {
      return { outputPath: outputWavPath, cached: true };
    }
  }

  fs.mkdirSync(path.dirname(outputWavPath), { recursive: true });

  if (provider === "gemini") {
    await synthesizeWithGemini({
      text,
      model,
      voice,
      rate,
      stylePrompt,
      outputWavPath,
    });
  } else {
    await synthesizeWithEdgeTts({
      text,
      voice,
      rate,
      outputWavPath,
    });
  }

  fs.writeFileSync(hashPath, `${digest}\n`, "utf8");
  return { outputPath: outputWavPath, cached: false };
}

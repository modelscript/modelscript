// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical multi-track timeline assembler with pure-PCM voiceover pause
 * detection, 3-act Linear/Arc structure (`hook`, `showcase`, `outro`),
 * unlocked 2D damped-spring camera keyframes, and subtle UI foley.
 */

import fs from "node:fs";
import path from "node:path";
import { ensurePixabayBroll } from "./broll.mjs";
import { probeMedia } from "./recorder.mjs";
import {
  SHARED_ASSETS_DIR,
  resolveAmbientPad,
  resolveChimeSfx,
  resolveClickSfx,
  resolvePassTickSfx,
  resolveWhooshSfx,
} from "./sfx.mjs";
import { isTtsAvailable, synthesizeVoiceover } from "./tts.mjs";

/**
 * Subtracts sorted `[startFrame, endFrame]` cut intervals from `[winStart, winEnd]`.
 *
 * @param {number} winStart
 * @param {number} winEnd
 * @param {Array<{ startFrame: number, endFrame: number }>} cutSpans
 * @returns {Array<{ start: number, end: number }>}
 */
function subtractCutSpans(winStart, winEnd, cutSpans) {
  /** @type {Array<{ start: number, end: number }>} */
  let pieces = [{ start: winStart, end: winEnd }];
  for (const cut of cutSpans) {
    if (cut.endFrame <= winStart || cut.startFrame >= winEnd) continue;
    /** @type {Array<{ start: number, end: number }>} */
    const next = [];
    for (const p of pieces) {
      if (cut.endFrame <= p.start || cut.startFrame >= p.end) {
        next.push(p);
      } else {
        if (cut.startFrame > p.start) {
          next.push({ start: p.start, end: Math.min(p.end, cut.startFrame) });
        }
        if (cut.endFrame < p.end) {
          next.push({ start: Math.max(p.start, cut.endFrame), end: p.end });
        }
      }
    }
    pieces = next;
  }
  return pieces.filter((p) => p.end - p.start >= 4);
}

/**
 * Splits kept raw intervals by `wait` spans when optional wait speed-ramping is active.
 *
 * @param {Array<{ start: number, end: number }>} keptPieces
 * @param {Array<{ startFrame: number, endFrame: number }>} waitSpans
 * @param {number} rampRate
 * @returns {Array<{ sourceInFrame: number, sourceOutFrame: number, baseRate: number }>}
 */
function applyWaitSpansToPieces(keptPieces, waitSpans, rampRate) {
  /** @type {Array<{ startFrame?: number, sourceInFrame: number, sourceOutFrame: number, baseRate: number }>} */
  const out = [];
  for (const p of keptPieces) {
    let cursor = p.start;
    for (const w of waitSpans) {
      if (w.endFrame <= cursor || w.startFrame >= p.end) continue;
      const ws = Math.max(cursor, w.startFrame);
      const we = Math.min(p.end, w.endFrame);
      if (ws > cursor) {
        out.push({ sourceInFrame: cursor, sourceOutFrame: ws, baseRate: 1 });
      }
      if (we > ws) {
        out.push({ sourceInFrame: ws, sourceOutFrame: we, baseRate: rampRate });
      }
      cursor = we;
    }
    if (cursor < p.end) {
      out.push({ sourceInFrame: cursor, sourceOutFrame: p.end, baseRate: 1 });
    }
  }
  return out;
}

/**
 * Analyzes a 16-bit PCM WAV file in pure Node.js to extract active speech phrases
 * and natural voiceover breath pauses (>= 170ms below -36 dBFS).
 *
 * @param {string} absWavPath
 * @param {number} fps
 * @param {number} fallbackFrames
 * @returns {{
 *   phrases: Array<{ startFrame: number, endFrame: number }>,
 *   firstSpeechFrame: number,
 *   lastSpeechFrame: number,
 * }}
 */
export function detectWavSpeechIntervals(absWavPath, fps, fallbackFrames) {
  const fallback = {
    phrases: [{ startFrame: 0, endFrame: Math.max(1, fallbackFrames) }],
    firstSpeechFrame: 0,
    lastSpeechFrame: Math.max(1, fallbackFrames),
  };

  try {
    if (!fs.existsSync(absWavPath) || path.extname(absWavPath).toLowerCase() !== ".wav") {
      return fallback;
    }
    const buf = fs.readFileSync(absWavPath);
    if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
      return fallback;
    }

    let sampleRate = 48_000;
    let channels = 2;
    let bitsPerSample = 16;
    let audioFormat = 1;
    let dataOffset = -1;
    let dataSize = 0;

    let offset = 12;
    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString("ascii", offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const payloadStart = offset + 8;
      if (chunkId === "fmt " && chunkSize >= 16 && payloadStart + 16 <= buf.length) {
        audioFormat = buf.readUInt16LE(payloadStart);
        channels = Math.max(1, buf.readUInt16LE(payloadStart + 2));
        sampleRate = Math.max(8000, buf.readUInt32LE(payloadStart + 4));
        bitsPerSample = buf.readUInt16LE(payloadStart + 14);
      } else if (chunkId === "data") {
        dataOffset = payloadStart;
        dataSize = Math.min(chunkSize, buf.length - payloadStart);
        break;
      }
      offset = payloadStart + chunkSize + (chunkSize % 2);
    }

    if (audioFormat !== 1 || bitsPerSample !== 16 || dataOffset < 0 || dataSize < channels * 2) {
      return fallback;
    }

    const bytesPerSampleFrame = channels * 2;
    const totalSamples = Math.floor(dataSize / bytesPerSampleFrame);
    const windowSamples = Math.max(1, Math.round(sampleRate * 0.01)); // 10ms RMS window
    const numWindows = Math.max(1, Math.ceil(totalSamples / windowSamples));
    const thresholdRms = 0.0158; // ~ -36 dBFS

    const active = new Uint8Array(numWindows);
    for (let w = 0; w < numWindows; w++) {
      const sStart = w * windowSamples;
      const sEnd = Math.min(totalSamples, sStart + windowSamples);
      let sumSq = 0;
      let count = 0;
      for (let s = sStart; s < sEnd; s += 2) {
        const byteIdx = dataOffset + s * bytesPerSampleFrame;
        const sample = buf.readInt16LE(byteIdx) / 32768;
        sumSq += sample * sample;
        count++;
      }
      const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
      active[w] = rms >= thresholdRms ? 1 : 0;
    }

    // Bridge short consonant/word stops < 170ms (17 windows) while preserving natural breath pauses >= 170ms
    const minPauseWindows = 17;
    let gapRun = 0;
    for (let w = 0; w < numWindows; w++) {
      if (active[w] === 0) {
        gapRun++;
      } else {
        if (gapRun > 0 && gapRun < minPauseWindows && w - gapRun > 0) {
          for (let k = w - gapRun; k < w; k++) active[k] = 1;
        }
        gapRun = 0;
      }
    }

    /** @type {Array<{ startFrame: number, endFrame: number }>} */
    const phrases = [];
    let inSpeech = false;
    let phraseStartWin = 0;
    for (let w = 0; w < numWindows; w++) {
      if (active[w] === 1 && !inSpeech) {
        inSpeech = true;
        phraseStartWin = w;
      } else if (active[w] === 0 && inSpeech) {
        inSpeech = false;
        const sf = Math.max(0, Math.floor(phraseStartWin * 0.01 * fps));
        const ef = Math.max(sf + 1, Math.ceil(w * 0.01 * fps));
        phrases.push({ startFrame: sf, endFrame: ef });
      }
    }
    if (inSpeech) {
      const sf = Math.max(0, Math.floor(phraseStartWin * 0.01 * fps));
      const ef = Math.max(sf + 1, Math.min(fallbackFrames, Math.ceil(numWindows * 0.01 * fps)));
      phrases.push({ startFrame: sf, endFrame: ef });
    }

    if (phrases.length === 0) {
      return fallback;
    }
    return {
      phrases,
      firstSpeechFrame: phrases[0].startFrame,
      lastSpeechFrame: phrases[phrases.length - 1].endFrame,
    };
  } catch {
    return fallback;
  }
}

const AUDIO_EXTENSIONS = [".wav", ".mp3", ".m4a", ".ogg"];
const DOCS_PUBLIC_DIR = path.resolve(import.meta.dirname, "../../../apps/docs/docs/public");

/**
 * Stages official docs header logo PNGs into `<projectOutDir>/media/overlays/`.
 *
 * @param {string} projectOutDir
 * @returns {{ logoDark: string | null, logoLight: string | null }}
 */
function stageLogoAssets(projectOutDir) {
  const overlaysDir = path.join(projectOutDir, "media", "overlays");
  fs.mkdirSync(overlaysDir, { recursive: true });

  /** @type {string | null} */
  let logoDark = null;
  const darkSrc = path.join(DOCS_PUBLIC_DIR, "ms-logo-on-dark.png");
  if (fs.existsSync(darkSrc)) {
    fs.copyFileSync(darkSrc, path.join(overlaysDir, "ms-logo-on-dark.png"));
    logoDark = "media/overlays/ms-logo-on-dark.png";
  }

  /** @type {string | null} */
  let logoLight = null;
  const lightSrc = path.join(DOCS_PUBLIC_DIR, "ms-logo.png");
  if (fs.existsSync(lightSrc)) {
    fs.copyFileSync(lightSrc, path.join(overlaysDir, "ms-logo.png"));
    logoLight = "media/overlays/ms-logo.png";
  }

  return { logoDark, logoLight };
}

/**
 * Stages an optional circular presenter portrait into `<projectOutDir>/media/overlays/`.
 *
 * @param {{
 *   presenterCfg: Record<string, unknown> | null,
 *   projectDir?: string,
 *   assetsDir?: string,
 *   projectOutDir: string,
 * }} options
 * @returns {Record<string, unknown> | undefined}
 */
function stagePresenterOverlay(options) {
  const { presenterCfg, projectDir, assetsDir, projectOutDir } = options;
  if (!presenterCfg || typeof presenterCfg !== "object") return undefined;

  const rawAvatar = typeof presenterCfg.avatar === "string" ? presenterCfg.avatar.trim() : "";
  if (!rawAvatar) return undefined;

  const candidates = path.isAbsolute(rawAvatar)
    ? [rawAvatar]
    : [
        projectDir ? path.resolve(projectDir, rawAvatar) : null,
        assetsDir ? path.resolve(assetsDir, rawAvatar) : null,
        path.resolve(process.cwd(), rawAvatar),
      ].filter((p) => typeof p === "string");

  const resolvedSrc = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
  if (!resolvedSrc) {
    console.warn(`[automations] Presenter avatar not found: ${rawAvatar}`);
    return undefined;
  }

  const overlaysDir = path.join(projectOutDir, "media", "overlays");
  fs.mkdirSync(overlaysDir, { recursive: true });
  const ext = path.extname(resolvedSrc).toLowerCase() || ".jpg";
  const destName = `presenter${ext}`;
  fs.copyFileSync(resolvedSrc, path.join(overlaysDir, destName));

  const validPos =
    presenterCfg.position === "bottom-left" ||
    presenterCfg.position === "top-right" ||
    presenterCfg.position === "top-left" ||
    presenterCfg.position === "bottom-right"
      ? presenterCfg.position
      : "bottom-right";

  return {
    src: `media/overlays/${destName}`,
    ...(typeof presenterCfg.name === "string" && presenterCfg.name.trim() ? { name: presenterCfg.name.trim() } : {}),
    position: validPos,
    ...(typeof presenterCfg.size === "number" ? { size: presenterCfg.size } : {}),
    ...(typeof presenterCfg.marginX === "number" ? { marginX: presenterCfg.marginX } : {}),
    ...(typeof presenterCfg.marginY === "number" ? { marginY: presenterCfg.marginY } : {}),
    ...(typeof presenterCfg.objectPosition === "string" ? { objectPosition: presenterCfg.objectPosition } : {}),
    ...(typeof presenterCfg.imageScale === "number" ? { imageScale: presenterCfg.imageScale } : {}),
    ...(typeof presenterCfg.imageOffsetX === "number" ? { imageOffsetX: presenterCfg.imageOffsetX } : {}),
    ...(typeof presenterCfg.imageOffsetY === "number" ? { imageOffsetY: presenterCfg.imageOffsetY } : {}),
    ...(typeof presenterCfg.showDuringHook === "boolean" ? { showDuringHook: presenterCfg.showDuringHook } : {}),
    ...(typeof presenterCfg.showDuringShowcase === "boolean"
      ? { showDuringShowcase: presenterCfg.showDuringShowcase }
      : {}),
    ...(typeof presenterCfg.showDuringOutro === "boolean" ? { showDuringOutro: presenterCfg.showDuringOutro } : {}),
  };
}

/**
 * Formats milliseconds into SubRip timestamp (`HH:MM:SS,mmm`).
 *
 * @param {number} ms
 * @returns {string}
 */
export function formatSrtTimestamp(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(minutes).padStart(2, "0")}:` +
    `${String(seconds).padStart(2, "0")},` +
    `${String(millis).padStart(3, "0")}`
  );
}

/**
 * Safely reads and parses a JSON file if it exists.
 *
 * @param {string | undefined} filePath
 * @returns {Record<string, unknown> | null}
 */
function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/**
 * Copies optional music and manual voiceover audio stems into `<projectOutDir>/media/audio/`.
 *
 * @param {{ assetsDir?: string, projectOutDir: string }} options
 * @returns {{ music: string | null, voiceovers: Array<{ filename: string, relPath: string }> }}
 */
function stageOptionalAudioAssets(options) {
  const audioDestDir = path.join(options.projectOutDir, "media", "audio");
  fs.mkdirSync(audioDestDir, { recursive: true });

  const searchDirs = [options.assetsDir, SHARED_ASSETS_DIR].filter(
    (dir) => typeof dir === "string" && fs.existsSync(dir),
  );

  /** @type {string | null} */
  let musicRel = null;
  /** @type {Map<string, { filename: string, relPath: string }>} */
  const voMap = new Map();

  for (const dir of searchDirs) {
    if (!musicRel) {
      for (const ext of AUDIO_EXTENSIONS) {
        const candidate = path.join(dir, `music${ext}`);
        if (fs.existsSync(candidate)) {
          const destName = `music${ext}`;
          fs.copyFileSync(candidate, path.join(audioDestDir, destName));
          musicRel = `media/audio/${destName}`;
          break;
        }
      }
    }

    const entries = fs.readdirSync(dir).sort();
    for (const file of entries) {
      const ext = path.extname(file).toLowerCase();
      if (!AUDIO_EXTENSIONS.includes(ext)) continue;
      if (!file.startsWith("vo-")) continue;
      if (voMap.has(file)) continue;
      fs.copyFileSync(path.join(dir, file), path.join(audioDestDir, file));
      voMap.set(file, {
        filename: file,
        relPath: `media/audio/${file}`,
      });
    }
  }

  return {
    music: musicRel,
    voiceovers: [...voMap.values()],
  };
}

/**
 * Probes an audio file's frame length at `fps` with a safe fallback.
 *
 * @param {string} absPath
 * @param {number} fps
 * @param {number} fallbackMs
 * @returns {Promise<number>}
 */
async function probeDurationFrames(absPath, fps, fallbackMs) {
  const fallbackFrames = Math.max(1, Math.round((fallbackMs * fps) / 1000));
  try {
    const info = await probeMedia(absPath);
    if (info.durationMs > 0) {
      return Math.max(1, Math.round((info.durationMs * fps) / 1000));
    }
  } catch {
    // Keep fallback frame count.
  }
  return fallbackFrames;
}

/**
 * Builds fallback evenly-spaced scene events when assembling from a pre-existing
 * MP4 without a `capture-events.json` sidecar.
 *
 * @param {Record<string, unknown>} storyboard
 * @param {number} rawDurationMs
 */
function buildFallbackEvents(storyboard, rawDurationMs) {
  const sceneMap =
    storyboard.scenes && typeof storyboard.scenes === "object"
      ? /** @type {Record<string, Record<string, unknown>>} */ (storyboard.scenes)
      : {};
  const keys = Object.keys(sceneMap);
  if (keys.length === 0) {
    return [
      {
        type: "scene",
        id: "main",
        label: typeof storyboard.title === "string" ? storyboard.title : "Product Demo",
        tMs: 0,
      },
    ];
  }

  const sliceMs = Math.max(500, Math.floor(rawDurationMs / keys.length));
  return keys.map((id, idx) => {
    const meta = sceneMap[id] ?? {};
    return {
      type: "scene",
      id,
      label: typeof meta.label === "string" ? meta.label : id,
      narration:
        typeof meta.narration === "string"
          ? meta.narration
          : typeof meta.caption === "string"
            ? meta.caption
            : undefined,
      callout: meta.callout,
      zoom: meta.zoom,
      tMs: Math.min(rawDurationMs - 200, idx * sliceMs),
    };
  });
}

/**
 * Assembles a self-contained multi-track project bundle (`timeline.json`,
 * `captions.srt`, `media/raw/capture.mp4`, `media/audio/*`) in `projectOutDir`.
 *
 * @param {{
 *   scenario: import("./registry.mjs").AutomationScenario,
 *   projectOutDir: string,
 *   inputVideoPath?: string,
 *   eventsPath?: string,
 *   fps?: number,
 *   noTts?: boolean,
 *   theme?: "light" | "dark",
 * }} options
 */
export async function assembleProject(options) {
  const { scenario, projectOutDir } = options;
  const rawDir = path.join(projectOutDir, "media", "raw");
  const audioDir = path.join(projectOutDir, "media", "audio");
  const brollDir = path.join(projectOutDir, "media", "broll");
  const overlaysDir = path.join(projectOutDir, "media", "overlays");
  const outDir = path.join(projectOutDir, "out");

  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(brollDir, { recursive: true });
  fs.mkdirSync(overlaysDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const rawVideoDest = path.join(rawDir, "capture.mp4");
  if (options.inputVideoPath) {
    const resolvedInput = path.resolve(options.inputVideoPath);
    if (!fs.existsSync(resolvedInput)) {
      throw new Error(`Input video not found: ${resolvedInput}`);
    }
    if (resolvedInput !== path.resolve(rawVideoDest)) {
      fs.copyFileSync(resolvedInput, rawVideoDest);
    }
  }
  if (!fs.existsSync(rawVideoDest)) {
    throw new Error(`Raw capture video missing at ${rawVideoDest}. Run --stage=capture or pass --input-video=<path>.`);
  }

  const mediaInfo = await probeMedia(rawVideoDest);
  const fps = options.fps ?? (mediaInfo.fps || 60);
  const width = mediaInfo.width || 1920;
  const height = mediaInfo.height || 1080;
  const rawDurationMs = Math.max(1000, mediaInfo.durationMs || 1000);

  const msToFrames = (ms) => Math.round((ms * fps) / 1000);
  const framesToMs = (frames) => Math.round((frames * 1000) / fps);

  const storyboard = readJsonIfExists(scenario.storyboardPath) ?? {};
  const storyboardScenes =
    storyboard.scenes && typeof storyboard.scenes === "object"
      ? /** @type {Record<string, Record<string, unknown>>} */ (storyboard.scenes)
      : {};

  const eventsFile = options.eventsPath ?? path.join(projectOutDir, "capture-events.json");
  const loadedEventsJson = readJsonIfExists(eventsFile);
  /** @type {Array<Record<string, unknown>>} */
  const rawEvents = Array.isArray(loadedEventsJson?.events)
    ? loadedEventsJson.events
    : buildFallbackEvents(storyboard, rawDurationMs);

  const sceneEvents = rawEvents
    .filter((ev) => ev.type === "scene")
    .map((ev, index) => ({
      id: typeof ev.id === "string" ? ev.id : `scene-${index + 1}`,
      label: typeof ev.label === "string" ? ev.label : `Scene ${index + 1}`,
      narration: typeof ev.narration === "string" ? ev.narration : undefined,
      callout: ev.callout,
      zoom: ev.zoom,
      tMs: Math.max(0, Math.min(rawDurationMs, Number(ev.tMs) || 0)),
    }))
    .sort((a, b) => a.tMs - b.tMs);

  if (sceneEvents.length === 0) {
    sceneEvents.push({
      id: "main",
      label: scenario.name ?? scenario.id,
      narration: undefined,
      callout: undefined,
      zoom: undefined,
      tMs: 0,
    });
  }

  const clickEvents = rawEvents
    .filter((ev) => ev.type === "click")
    .map((ev) => ({
      tMs: Math.max(0, Math.min(rawDurationMs, Number(ev.tMs) || 0)),
      x: typeof ev.x === "number" ? ev.x : width / 2,
      y: typeof ev.y === "number" ? ev.y : height / 2,
      box: ev.box && typeof ev.box === "object" ? ev.box : null,
    }))
    .sort((a, b) => a.tMs - b.tMs);

  const scrollEvents = rawEvents
    .filter((ev) => ev.type === "scroll")
    .map((ev) => ({
      tMs: Math.max(0, Math.min(rawDurationMs, Number(ev.startMs ?? ev.tMs) || 0)),
    }))
    .sort((a, b) => a.tMs - b.tMs);

  const rawTotalFrames = Math.max(1, msToFrames(rawDurationMs));

  const rampConfig =
    storyboard.speedRampWaits && typeof storyboard.speedRampWaits === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.speedRampWaits)
      : {};
  const rampEnabled = rampConfig.enabled !== false;
  const minWaitMs = typeof rampConfig.minWaitMs === "number" ? rampConfig.minWaitMs : 1200;
  const rampRate = typeof rampConfig.rate === "number" && rampConfig.rate > 1 ? rampConfig.rate : 2.5;

  const cutSpans = rawEvents
    .filter((ev) => ev.type === "cut")
    .map((ev) => ({
      startFrame: Math.max(0, Math.min(rawTotalFrames, msToFrames(Number(ev.startMs ?? ev.tMs) || 0))),
      endFrame: Math.max(0, Math.min(rawTotalFrames, msToFrames(Number(ev.endMs ?? ev.tMs) || 0))),
    }))
    .filter((c) => c.endFrame > c.startFrame)
    .sort((a, b) => a.startFrame - b.startFrame);

  const waitSpans = rampEnabled
    ? rawEvents
        .filter((ev) => ev.type === "wait")
        .map((ev) => ({
          startFrame: Math.max(0, Math.min(rawTotalFrames, msToFrames(Number(ev.startMs) || 0))),
          endFrame: Math.max(0, Math.min(rawTotalFrames, msToFrames(Number(ev.endMs) || 0))),
        }))
        .filter((w) => framesToMs(w.endFrame - w.startFrame) >= minWaitMs)
        .sort((a, b) => a.startFrame - b.startFrame)
    : [];

  // Hook, legacy intro, outro & explainer insert configs
  const hookCfg =
    storyboard.hook && typeof storyboard.hook === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.hook)
      : null;
  const rawHookCuts = Array.isArray(hookCfg?.cuts) ? hookCfg.cuts : [];
  const hasModularHook = rawHookCuts.length > 0;
  const burnInCaptions = storyboard.burnInCaptions === true || (!hasModularHook && storyboard.burnInCaptions !== false);

  const introCfg =
    !hasModularHook && storyboard.intro && typeof storyboard.intro === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.intro)
      : {};
  const outroCfg =
    storyboard.outro && typeof storyboard.outro === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.outro)
      : {};
  const resolvedTheme =
    options.theme === "light" || options.theme === "dark"
      ? options.theme
      : storyboard.theme === "light" || storyboard.theme === "dark"
        ? storyboard.theme
        : scenario.defaultTheme === "light"
          ? "light"
          : "dark";
  const cardTheme = resolvedTheme;

  /**
   * Parsed fast-cut B-roll beats for Act 1 (`HookSequence`).
   */
  const parsedHookCuts = rawHookCuts
    .filter((c) => c && typeof c === "object")
    .map((c, idx) => {
      const item = /** @type {Record<string, unknown>} */ (c);
      const kb =
        item.kenBurns && typeof item.kenBurns === "object"
          ? /** @type {Record<string, unknown>} */ (item.kenBurns)
          : {};
      return {
        id: typeof item.id === "string" ? item.id : `hook-cut-${idx + 1}`,
        src: typeof item.src === "string" ? item.src : "",
        pixabayId:
          typeof item.pixabayId === "number" || typeof item.pixabayId === "string" ? String(item.pixabayId) : "",
        startSec: typeof item.startSec === "number" ? item.startSec : 0,
        durationMs: typeof item.durationMs === "number" ? item.durationMs : 2500,
        kicker: typeof item.kicker === "string" ? item.kicker : "",
        headline: typeof item.headline === "string" ? item.headline : "",
        subheadline: typeof item.subheadline === "string" ? item.subheadline : "",
        narration: typeof item.narration === "string" ? item.narration : "",
        caption: typeof item.caption === "string" ? item.caption : "",
        basmalaArabic: typeof item.basmalaArabic === "string" ? item.basmalaArabic : undefined,
        basmalaEnglish: typeof item.basmalaEnglish === "string" ? item.basmalaEnglish : undefined,
        showLogo: item.showLogo === true,
        glassPanel: item.glassPanel === true,
        kenBurns: {
          fromScale: typeof kb.fromScale === "number" ? kb.fromScale : 1.0,
          toScale: typeof kb.toScale === "number" ? kb.toScale : 1.0,
          fromX: typeof kb.fromX === "number" ? kb.fromX : 0,
          toX: typeof kb.toX === "number" ? kb.toX : 0,
          fromY: typeof kb.fromY === "number" ? kb.fromY : 0,
          toY: typeof kb.toY === "number" ? kb.toY : 0,
        },
      };
    });

  const rawInserts = Array.isArray(storyboard.inserts) ? storyboard.inserts : [];
  /** @type {Array<{ id: string, beforeScene: string, kind: "explainer-card" | "broll", template: string, durationMs: number, kicker: string, headline: string, subheadline: string, narration: string, pixabayId: string, startSec: number, bgPixabayId: string }>} */
  const parsedInserts = rawInserts
    .filter((ins) => ins && typeof ins === "object")
    .map((ins, idx) => {
      const item = /** @type {Record<string, unknown>} */ (ins);
      const kind = item.kind === "broll" ? "broll" : "explainer-card";
      return {
        id: typeof item.id === "string" ? item.id : `explainer-${idx + 1}`,
        beforeScene: typeof item.beforeScene === "string" ? item.beforeScene : "",
        kind,
        template: typeof item.template === "string" ? item.template : "zonotope",
        durationMs: typeof item.durationMs === "number" ? item.durationMs : kind === "broll" ? 1800 : 6000,
        kicker: typeof item.kicker === "string" ? item.kicker : "",
        headline: typeof item.headline === "string" ? item.headline : "",
        subheadline: typeof item.subheadline === "string" ? item.subheadline : "",
        narration: typeof item.narration === "string" ? item.narration : "",
        pixabayId:
          typeof item.pixabayId === "number" || typeof item.pixabayId === "string" ? String(item.pixabayId) : "",
        startSec: typeof item.startSec === "number" ? item.startSec : 0,
        bgPixabayId:
          typeof item.bgPixabayId === "number" || typeof item.bgPixabayId === "string" ? String(item.bgPixabayId) : "",
      };
    });

  /** @type {Map<string, string>} */
  const brollSrcById = new Map();
  /** @type {Map<string, string>} */
  const bgVideoById = new Map();

  for (const cut of parsedHookCuts) {
    if (cut.src) {
      const candidateAbs = path.isAbsolute(cut.src)
        ? cut.src
        : path.resolve(scenario.projectDir ?? path.dirname(scenario.sourcePath ?? process.cwd()), cut.src);
      if (fs.existsSync(candidateAbs)) {
        const ext = path.extname(candidateAbs) || ".png";
        const rel = `media/broll/${cut.id}${ext}`;
        const destAbs = path.join(projectOutDir, rel);
        fs.mkdirSync(path.dirname(destAbs), { recursive: true });
        fs.copyFileSync(candidateAbs, destAbs);
        brollSrcById.set(cut.id, rel);
        continue;
      }
    }
    if (!cut.pixabayId) continue;
    const rel = `media/broll/${cut.id}.mp4`;
    const abs = path.join(projectOutDir, rel);
    await ensurePixabayBroll({
      pixabayId: cut.pixabayId,
      startSec: cut.startSec,
      durationSec: Math.max(3, Math.ceil(cut.durationMs / 1000) + 2),
      outputMp4Path: abs,
    });
    brollSrcById.set(cut.id, rel);
  }

  for (const ins of parsedInserts) {
    if (ins.kind === "broll" && ins.pixabayId) {
      const rel = `media/broll/${ins.id}.mp4`;
      const abs = path.join(projectOutDir, rel);
      await ensurePixabayBroll({
        pixabayId: ins.pixabayId,
        startSec: ins.startSec,
        durationSec: Math.max(2, Math.ceil(ins.durationMs / 1000) + 1),
        outputMp4Path: abs,
      });
      brollSrcById.set(ins.id, rel);
    } else if (ins.bgPixabayId) {
      const rel = `media/broll/bg-${ins.bgPixabayId}.mp4`;
      const abs = path.join(projectOutDir, rel);
      if (!fs.existsSync(abs) || !fs.existsSync(`${abs}.sha256`)) {
        await ensurePixabayBroll({
          pixabayId: ins.bgPixabayId,
          startSec: 0,
          durationSec: 13,
          outputMp4Path: abs,
        });
      }
      bgVideoById.set(ins.id, rel);
    }
  }

  /** @type {Map<string, string>} */
  const cardBgById = new Map();
  const ensureCardBg = async (id, pixabayId, durationSec) => {
    const pid = pixabayId != null ? String(pixabayId).trim() : "";
    if (!pid) return;
    const rel = `media/broll/bg-${pid}.mp4`;
    const abs = path.join(projectOutDir, rel);
    await ensurePixabayBroll({
      pixabayId: pid,
      startSec: 0,
      durationSec,
      outputMp4Path: abs,
    });
    cardBgById.set(id, rel);
  };
  await ensureCardBg("intro", introCfg.bgPixabayId, 10);
  await ensureCardBg("outro", outroCfg.bgPixabayId, 10);
  for (const [sceneId, sbScene] of Object.entries(storyboardScenes)) {
    if (sbScene && typeof sbScene === "object" && sbScene.bgPixabayId != null) {
      await ensureCardBg(sceneId, sbScene.bgPixabayId, 12);
    }
  }

  // Audio config & optional manual stems
  const audioCfg =
    storyboard.audio && typeof storyboard.audio === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.audio)
      : {};
  const ttsCfg =
    audioCfg.tts && typeof audioCfg.tts === "object" ? /** @type {Record<string, unknown>} */ (audioCfg.tts) : {};
  const ttsProvider = ttsCfg.provider === "gemini" || ttsCfg.provider === "edge-tts" ? ttsCfg.provider : "edge-tts";
  const ttsModel = typeof ttsCfg.model === "string" ? ttsCfg.model : undefined;
  const ttsVoice =
    typeof ttsCfg.voice === "string"
      ? ttsCfg.voice
      : ttsProvider === "gemini"
        ? "Mako"
        : "en-US-AndrewMultilingualNeural";
  const ttsRate = typeof ttsCfg.rate === "string" ? ttsCfg.rate : "+2%";
  const ttsStylePrompt = typeof ttsCfg.stylePrompt === "string" ? ttsCfg.stylePrompt : "";
  const enableTts = !options.noTts && ttsCfg.enabled !== false && isTtsAvailable(ttsProvider);

  const enableClickSfx = audioCfg.clickSfx !== false;
  const enableTransitionSfx = audioCfg.transitionSfx !== false;
  const clickVolume = typeof audioCfg.clickVolume === "number" ? audioCfg.clickVolume : 0.24;
  const transitionVolume = typeof audioCfg.transitionVolume === "number" ? audioCfg.transitionVolume : 0.16;
  const chimeVolume = typeof audioCfg.chimeVolume === "number" ? audioCfg.chimeVolume : 0.24;
  const enableAmbientPad = audioCfg.ambientPad !== false;
  const musicVolume = typeof audioCfg.musicVolume === "number" ? audioCfg.musicVolume : 0.16;
  const musicDuckVolume = typeof audioCfg.musicDuckVolume === "number" ? audioCfg.musicDuckVolume : 0.048;

  const optionalAudio = stageOptionalAudioAssets({
    assetsDir: scenario.assetsDir,
    projectOutDir,
  });

  // Step 1 (Audio-first): Gather every narration prompt in playback order, synthesize, and detect exact speech/pause intervals.
  /** @type {Array<{ id: string, text: string }>} */
  const ttsQueue = [];
  for (const cut of parsedHookCuts) {
    if (cut.narration.trim()) {
      ttsQueue.push({ id: cut.id, text: cut.narration.trim() });
    }
  }
  if (!hasModularHook && typeof introCfg.narration === "string" && introCfg.narration.trim()) {
    ttsQueue.push({ id: "intro", text: introCfg.narration.trim() });
  }
  for (const scene of sceneEvents) {
    for (const ins of parsedInserts) {
      if (ins.beforeScene === scene.id && ins.narration.trim()) {
        ttsQueue.push({ id: ins.id, text: ins.narration.trim() });
      }
    }
    const sbScene = storyboardScenes[scene.id] ?? {};
    const narrationText =
      typeof sbScene.narration === "string"
        ? sbScene.narration
        : typeof scene.narration === "string"
          ? scene.narration
          : "";
    if (narrationText.trim()) {
      ttsQueue.push({ id: scene.id, text: narrationText.trim() });
    }
  }
  for (const ins of parsedInserts) {
    if (ins.beforeScene === "__outro__" && ins.narration.trim()) {
      ttsQueue.push({ id: ins.id, text: ins.narration.trim() });
    }
  }
  if (typeof outroCfg.narration === "string" && outroCfg.narration.trim()) {
    ttsQueue.push({ id: "outro", text: outroCfg.narration.trim() });
  }

  /**
   * @type {Map<string, {
   *   relPath: string,
   *   durationFrames: number,
   *   speechPhrases: Array<{ startFrame: number, endFrame: number }>,
   *   activeSpanFrames: number,
   * }>}
   */
  const voById = new Map();
  for (let idx = 0; idx < ttsQueue.length; idx++) {
    const cue = ttsQueue[idx];
    const manualVo =
      optionalAudio.voiceovers.find((v) => v.filename.startsWith(`vo-${cue.id}.`)) ??
      optionalAudio.voiceovers.find((v) => v.filename.includes(`-${cue.id}.`));

    /** @type {string | null} */
    let voRelPath = manualVo ? manualVo.relPath : null;
    if (!voRelPath && enableTts) {
      const voFilename = `vo-${String(idx + 1).padStart(2, "0")}-${cue.id}.wav`;
      const voAbsPath = path.join(audioDir, voFilename);
      try {
        await synthesizeVoiceover({
          text: cue.text,
          provider: ttsProvider,
          model: ttsModel,
          voice: ttsVoice,
          rate: ttsRate,
          stylePrompt: ttsStylePrompt,
          outputWavPath: voAbsPath,
        });
        voRelPath = `media/audio/${voFilename}`;
      } catch (err) {
        console.warn(
          `[automations] TTS synthesis skipped for "${cue.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (!voRelPath) continue;
    const absWavPath = path.join(projectOutDir, voRelPath);
    const durationFrames = await probeDurationFrames(absWavPath, fps, 2400);
    const speech = detectWavSpeechIntervals(absWavPath, fps, durationFrames);
    voById.set(cue.id, {
      relPath: voRelPath,
      durationFrames,
      speechPhrases: speech.phrases,
      activeSpanFrames: Math.max(1, speech.lastSpeechFrame),
    });
  }

  // Step 2: Size intro / hook & outro cleanly around detected VO speech + natural breath pauses
  const baseIntroFrames = hasModularHook
    ? 0
    : msToFrames(typeof introCfg.durationMs === "number" ? introCfg.durationMs : 2800);
  const introVo = voById.get("intro");
  const introFrames =
    baseIntroFrames > 0 ? Math.max(baseIntroFrames, introVo ? introVo.activeSpanFrames + msToFrames(420) : 0) : 0;

  const baseOutroFrames = msToFrames(typeof outroCfg.durationMs === "number" ? outroCfg.durationMs : 6000);
  const outroVo = voById.get("outro");
  const outroFrames =
    baseOutroFrames > 0 ? Math.max(baseOutroFrames, outroVo ? outroVo.activeSpanFrames + msToFrames(1100) : 0) : 0;

  const v1Clips = [];
  const markers = [];
  const v2Clips = [];
  const v3Clips = [];
  const srtCues = [];
  const a1Clips = [];
  /** @type {Array<{ startFrame: number, endFrame: number }>} */
  const speechIntervals = [];
  const mappedSegments = [];
  const placedInserts = [];
  const sceneTimelineBounds = new Map();

  const recordVoOnTimeline = (id, vo, voStartFrame, captionText) => {
    a1Clips.push({
      id,
      src: vo.relPath,
      startFrame: voStartFrame,
      endFrame: voStartFrame + vo.durationFrames,
      volume: 1.0,
    });
    for (const ph of vo.speechPhrases) {
      speechIntervals.push({
        startFrame: voStartFrame + ph.startFrame,
        endFrame: voStartFrame + ph.endFrame,
      });
    }
    if (captionText && captionText.trim()) {
      srtCues.push({
        startFrame: voStartFrame + (vo.speechPhrases[0]?.startFrame ?? 0),
        endFrame: voStartFrame + vo.activeSpanFrames,
        text: captionText.trim(),
      });
    }
  };

  const parseInfoTiles = (raw) =>
    Array.isArray(raw)
      ? raw
          .filter((t) => t && typeof t === "object")
          .map((t) => ({
            title: typeof t.title === "string" ? t.title : "",
            subtitle: typeof t.subtitle === "string" ? t.subtitle : "",
          }))
          .filter((t) => t.title)
      : undefined;

  let tlCursor = 0;

  // Act 1A: Modular 2-to-3s Hook Sequence synced strictly to VO pause boundaries
  const assembledHookCuts = [];
  if (hasModularHook) {
    for (let idx = 0; idx < parsedHookCuts.length; idx++) {
      const cut = parsedHookCuts[idx];
      const cutVo = voById.get(cut.id);
      const leadFrames = msToFrames(idx === 0 ? 90 : 60);
      const pauseTailFrames = msToFrames(160);
      const cutFrames = cutVo
        ? Math.max(msToFrames(1850), leadFrames + cutVo.activeSpanFrames + pauseTailFrames)
        : msToFrames(cut.durationMs);

      const cutStart = tlCursor;
      const cutEnd = tlCursor + cutFrames;
      const brollSrc = brollSrcById.get(cut.id) ?? "";

      v1Clips.push({
        id: cut.id,
        kind: "broll",
        src: brollSrc,
        kicker: cut.kicker,
        headline: cut.headline,
        subheadline: cut.subheadline,
        basmalaArabic: cut.basmalaArabic,
        basmalaEnglish: cut.basmalaEnglish,
        timelineStartFrame: cutStart,
        timelineEndFrame: cutEnd,
      });

      assembledHookCuts.push({
        id: cut.id,
        src: brollSrc,
        startFrame: cutStart,
        endFrame: cutEnd,
        kicker: cut.kicker || undefined,
        headline: cut.headline,
        subheadline: cut.subheadline || undefined,
        basmalaArabic: cut.basmalaArabic,
        basmalaEnglish: cut.basmalaEnglish,
        showLogo: cut.showLogo || undefined,
        glassPanel: cut.glassPanel || undefined,
        kenBurns: cut.kenBurns,
      });

      markers.push({
        id: cut.id,
        label: cut.headline || `Hook ${idx + 1}`,
        frame: cutStart,
        tMs: framesToMs(cutStart),
      });

      const cutSub = cut.caption || cut.narration;
      if (cutVo) {
        recordVoOnTimeline(`vo-${cut.id}`, cutVo, cutStart + leadFrames, cutSub);
      } else if (cutSub.trim()) {
        srtCues.push({ startFrame: cutStart, endFrame: cutEnd, text: cutSub.trim() });
      }
      if (burnInCaptions && cut.caption.trim()) {
        v3Clips.push({
          id: `caption-${cut.id}`,
          startFrame: cutStart,
          endFrame: Math.max(cutStart + 1, cutEnd - 4),
          text: cut.caption.trim(),
        });
      }

      tlCursor = cutEnd;
    }
  } else if (introFrames > 0) {
    v1Clips.push({
      id: "intro-card",
      kind: "intro-card",
      timelineStartFrame: 0,
      timelineEndFrame: introFrames,
      headline: typeof introCfg.headline === "string" ? introCfg.headline : (storyboard.title ?? scenario.name),
      subheadline:
        typeof introCfg.subheadline === "string"
          ? introCfg.subheadline
          : (storyboard.subtitle ?? scenario.description ?? ""),
      bgVideoSrc: cardBgById.get("intro"),
      infoTiles: parseInfoTiles(introCfg.infoTiles),
      theme: cardTheme,
      basmalaArabic: typeof introCfg.basmalaArabic === "string" ? introCfg.basmalaArabic : undefined,
      basmalaEnglish: typeof introCfg.basmalaEnglish === "string" ? introCfg.basmalaEnglish : undefined,
    });
    if (introVo) {
      const voStart = Math.min(Math.max(0, introFrames - 10), msToFrames(240));
      recordVoOnTimeline(
        "vo-intro",
        introVo,
        voStart,
        typeof introCfg.narration === "string" ? introCfg.narration : "",
      );
    } else if (typeof introCfg.narration === "string" && introCfg.narration.trim()) {
      srtCues.push({ startFrame: 0, endFrame: introFrames, text: introCfg.narration.trim() });
    }
    tlCursor = introFrames;
  }

  const showcaseStartFrame = tlCursor;
  const showcaseTransitionFrames = msToFrames(300); // 18 frames @ 60fps for @remotion/transitions

  let captureIdx = 0;
  const emitExplainerInsert = (ins) => {
    const insVo = voById.get(ins.id);
    const insFrames = Math.max(msToFrames(ins.durationMs), insVo ? insVo.activeSpanFrames + msToFrames(400) : 0);
    const insStart = tlCursor;
    const insEnd = tlCursor + insFrames;
    if (ins.kind === "broll") {
      v1Clips.push({
        id: ins.id,
        kind: "broll",
        src: brollSrcById.get(ins.id) ?? "",
        kicker: ins.kicker,
        headline: ins.headline,
        subheadline: ins.subheadline,
        timelineStartFrame: insStart,
        timelineEndFrame: insEnd,
      });
    } else {
      v1Clips.push({
        id: ins.id,
        kind: "explainer-card",
        template: ins.template,
        headline: ins.headline,
        subheadline: ins.subheadline,
        bgVideoSrc: bgVideoById.get(ins.id),
        timelineStartFrame: insStart,
        timelineEndFrame: insEnd,
      });
    }
    placedInserts.push({
      id: ins.id,
      template: ins.kind === "broll" ? "broll" : ins.template,
      timelineStartFrame: insStart,
      timelineEndFrame: insEnd,
    });
    markers.push({
      id: ins.id,
      label: ins.kind === "broll" ? ins.headline || "B-Roll" : ins.template,
      frame: insStart,
      tMs: framesToMs(insStart),
    });
    if (insVo) {
      recordVoOnTimeline(`vo-${ins.id}`, insVo, insStart + msToFrames(160), ins.narration);
    } else if (ins.narration.trim()) {
      srtCues.push({ startFrame: insStart, endFrame: insEnd, text: ins.narration.trim() });
    }
    tlCursor = insEnd;
  };

  // Step 3: Act 2 (`BrowserShowcase`) — sync every scene strictly to its VO speech + natural breath pause
  const emittedInsertIds = new Set();
  const assembledShowcaseScenes = [];

  for (let i = 0; i < sceneEvents.length; i++) {
    const scene = sceneEvents[i];
    for (const ins of parsedInserts) {
      if (!emittedInsertIds.has(ins.id) && ins.beforeScene === scene.id) {
        emittedInsertIds.add(ins.id);
        emitExplainerInsert(ins);
      }
    }

    const rawWinStart = Math.max(0, Math.min(rawTotalFrames - 1, msToFrames(scene.tMs)));
    const rawWinEnd =
      i + 1 < sceneEvents.length ? Math.max(rawWinStart + 1, msToFrames(sceneEvents[i + 1].tMs)) : rawTotalFrames;

    let keptPieces = subtractCutSpans(rawWinStart, rawWinEnd, cutSpans);
    if (keptPieces.length === 0) {
      const fallbackStart = Math.max(rawWinStart, rawWinEnd - Math.min(36, rawWinEnd - rawWinStart));
      keptPieces = [{ start: fallbackStart, end: rawWinEnd }];
    }

    const baseSegs = applyWaitSpansToPieces(keptPieces, waitSpans, rampRate);
    const baseTimelineFrames = baseSegs.reduce(
      (sum, s) => sum + Math.max(1, (s.sourceOutFrame - s.sourceInFrame) / s.baseRate),
      0,
    );

    const sceneVo = voById.get(scene.id);
    const voLeadFrames = msToFrames(140);
    const voBreathTailFrames = msToFrames(340);
    const minTargetFrames = sceneVo
      ? voLeadFrames + sceneVo.activeSpanFrames + voBreathTailFrames
      : Math.round(baseTimelineFrames);
    const maxTargetFrames = sceneVo ? minTargetFrames + msToFrames(260) : Math.round(baseTimelineFrames);

    const lockNativeRate = storyboard.lockNativePlaybackRate === true;
    let tempoScale = 1.0;
    if (!lockNativeRate && sceneVo && baseTimelineFrames < minTargetFrames && baseTimelineFrames > 0) {
      tempoScale = Math.max(0.55, baseTimelineFrames / minTargetFrames);
    } else if (!lockNativeRate && sceneVo && baseTimelineFrames > maxTargetFrames) {
      tempoScale = Math.min(2.6, baseTimelineFrames / (minTargetFrames + msToFrames(80)));
    }

    const sceneStartFrame = tlCursor;
    /** @type {Array<{ id: string, kind: "video", src: string, timelineStartFrame: number, timelineEndFrame: number, sourceInFrame: number, sourceOutFrame: number, playbackRate: number }>} */
    const sceneClips = [];

    for (const s of baseSegs) {
      const rawRate = s.baseRate * tempoScale;
      const effectiveRate = Math.abs(rawRate - 1) <= 0.04 ? 1 : Number(rawRate.toFixed(3));
      const clipDur = Math.max(1, Math.round((s.sourceOutFrame - s.sourceInFrame) / effectiveRate));
      const clipStart = tlCursor;
      const clipEnd = tlCursor + clipDur;
      mappedSegments.push({
        sourceInFrame: s.sourceInFrame,
        sourceOutFrame: s.sourceOutFrame,
        timelineStartFrame: clipStart,
        timelineEndFrame: clipEnd,
        playbackRate: effectiveRate,
      });
      captureIdx++;
      /** @type {{ id: string, kind: "video", src: string, timelineStartFrame: number, timelineEndFrame: number, sourceInFrame: number, sourceOutFrame: number, playbackRate: number }} */
      const vClip = {
        id: `capture-${captureIdx}`,
        kind: "video",
        src: "media/raw/capture.mp4",
        timelineStartFrame: clipStart,
        timelineEndFrame: clipEnd,
        sourceInFrame: s.sourceInFrame,
        sourceOutFrame: s.sourceOutFrame,
        playbackRate: effectiveRate,
      };
      v1Clips.push(vClip);
      sceneClips.push(vClip);
      tlCursor = clipEnd;
    }

    let guardIter = 0;
    while (sceneVo && tlCursor - sceneStartFrame < minTargetFrames && guardIter < 12) {
      guardIter++;
      const lastSeg = baseSegs[baseSegs.length - 1];
      const remaining = minTargetFrames - (tlCursor - sceneStartFrame);
      if (lockNativeRate) {
        // Hold smoothly on the final frame without backward loop jumps.
        const holdIn = Math.max(lastSeg.sourceInFrame, lastSeg.sourceOutFrame - 1);
        const holdOut = lastSeg.sourceOutFrame;
        const clipStart = tlCursor;
        const clipEnd = tlCursor + remaining;
        captureIdx++;
        /** @type {{ id: string, kind: "video", src: string, timelineStartFrame: number, timelineEndFrame: number, sourceInFrame: number, sourceOutFrame: number, playbackRate: number }} */
        const holdClip = {
          id: `capture-${captureIdx}`,
          kind: "video",
          src: "media/raw/capture.mp4",
          timelineStartFrame: clipStart,
          timelineEndFrame: clipEnd,
          sourceInFrame: holdIn,
          sourceOutFrame: holdOut,
          playbackRate: 1,
        };
        v1Clips.push(holdClip);
        sceneClips.push(holdClip);
        tlCursor = clipEnd;
        break;
      }
      const tailLen = Math.min(24, Math.max(4, lastSeg.sourceOutFrame - lastSeg.sourceInFrame));
      const tailIn = lastSeg.sourceOutFrame - tailLen;
      const tailOut = lastSeg.sourceOutFrame;
      const tailRate = Math.max(0.55, Math.min(1, tailLen / remaining));
      const roundedRate = Math.abs(tailRate - 1) <= 0.04 ? 1 : Number(tailRate.toFixed(3));
      const holdDur = Math.min(remaining, Math.max(1, Math.round(tailLen / roundedRate)));
      const clipStart = tlCursor;
      const clipEnd = tlCursor + holdDur;
      captureIdx++;
      /** @type {{ id: string, kind: "video", src: string, timelineStartFrame: number, timelineEndFrame: number, sourceInFrame: number, sourceOutFrame: number, playbackRate: number }} */
      const holdClip = {
        id: `capture-${captureIdx}`,
        kind: "video",
        src: "media/raw/capture.mp4",
        timelineStartFrame: clipStart,
        timelineEndFrame: clipEnd,
        sourceInFrame: tailIn,
        sourceOutFrame: tailOut,
        playbackRate: roundedRate,
      };
      v1Clips.push(holdClip);
      sceneClips.push(holdClip);
      tlCursor = clipEnd;
    }

    const sceneEndFrame = tlCursor;
    const sceneDuration = Math.max(1, sceneEndFrame - sceneStartFrame);
    sceneTimelineBounds.set(scene.id, { startFrame: sceneStartFrame, endFrame: sceneEndFrame });
    markers.push({
      id: scene.id,
      label: scene.label,
      frame: sceneStartFrame,
      tMs: framesToMs(sceneStartFrame),
    });

    const sbScene = storyboardScenes[scene.id] ?? {};
    const captionText =
      typeof sbScene.caption === "string"
        ? sbScene.caption
        : typeof sbScene.narration === "string"
          ? sbScene.narration
          : typeof scene.narration === "string"
            ? scene.narration
            : "";

    if (sceneVo) {
      recordVoOnTimeline(`vo-${scene.id}`, sceneVo, sceneStartFrame + voLeadFrames, captionText);
    } else if (captionText) {
      srtCues.push({ startFrame: sceneStartFrame, endFrame: sceneEndFrame, text: captionText });
    }

    const calloutCfg = sbScene.callout ?? scene.callout;
    const bullets = Array.isArray(sbScene.bullets)
      ? sbScene.bullets.filter((b) => typeof b === "string" && b.trim())
      : undefined;
    const kicker = typeof sbScene.kicker === "string" ? sbScene.kicker : undefined;
    const sceneBgSrc = cardBgById.get(scene.id);
    const catalogGrid = sbScene.catalogGrid === true ? true : undefined;

    const calloutTitle =
      typeof calloutCfg === "string"
        ? calloutCfg
        : calloutCfg && typeof calloutCfg === "object" && typeof calloutCfg.title === "string"
          ? calloutCfg.title
          : scene.label;
    const calloutSubtitle =
      typeof calloutCfg === "object" && calloutCfg !== null && typeof calloutCfg.subtitle === "string"
        ? calloutCfg.subtitle
        : "";

    if ((calloutCfg || bullets || kicker) && sceneDuration >= Math.round(fps * 0.4)) {
      const position =
        typeof calloutCfg === "object" && calloutCfg !== null && typeof calloutCfg.position === "string"
          ? calloutCfg.position
          : "bottom-left";
      v2Clips.push({
        id: `callout-${scene.id}`,
        startFrame: sceneStartFrame,
        endFrame: Math.max(sceneStartFrame + 1, sceneEndFrame - Math.min(8, Math.floor(sceneDuration / 4))),
        title: calloutTitle,
        subtitle: calloutSubtitle,
        position,
        kicker,
        bullets,
        bgVideoSrc: sceneBgSrc,
        catalogGrid,
      });
    }

    if (burnInCaptions && captionText && sceneDuration >= Math.round(fps * 0.4)) {
      const capEnd = Math.max(sceneStartFrame + 1, sceneEndFrame - Math.min(6, Math.floor(sceneDuration / 5)));
      v3Clips.push({
        id: `caption-${scene.id}`,
        startFrame: sceneStartFrame,
        endFrame: capEnd,
        text: captionText,
      });
    }

    // Parse unlocked 2D damped-spring camera keyframes for this scene
    /** @type {Array<{ frame: number, scale: number, focusX: number, focusY: number }>} */
    const sceneCamKeyframes = [];
    if (Array.isArray(sbScene.cameraKeyframes) && sbScene.cameraKeyframes.length > 0) {
      for (const rawKf of sbScene.cameraKeyframes) {
        if (!rawKf || typeof rawKf !== "object") continue;
        const kf = /** @type {Record<string, unknown>} */ (rawKf);
        const offsetPct = typeof kf.offsetPct === "number" ? Math.max(0, Math.min(1, kf.offsetPct)) : 0;
        const scale = typeof kf.scale === "number" ? Math.max(1, kf.scale) : 1;
        const fx = typeof kf.focusX === "number" ? Math.max(0, Math.min(width, kf.focusX)) : width / 2;
        const fy = typeof kf.focusY === "number" ? Math.max(0, Math.min(height, kf.focusY)) : height / 2;
        sceneCamKeyframes.push({
          frame: Math.round(offsetPct * sceneDuration),
          scale,
          focusX: Math.round(fx),
          focusY: Math.round(fy),
        });
      }
    } else if (sbScene.zoom && typeof sbScene.zoom === "object") {
      const z = /** @type {Record<string, unknown>} */ (sbScene.zoom);
      const scale = typeof z.scale === "number" && z.scale >= 1 ? z.scale : 1;
      let fx = width / 2;
      let fy = height / 2;
      if (z.focus === "lastClick") {
        const sceneEndMs = i + 1 < sceneEvents.length ? sceneEvents[i + 1].tMs : rawDurationMs;
        const chosen = clickEvents.find((c) => c.tMs >= scene.tMs && c.tMs <= sceneEndMs);
        if (chosen) {
          fx = chosen.x;
          fy = chosen.y;
        }
      } else if (z.focus && typeof z.focus === "object") {
        const custom = /** @type {{ x?: number, y?: number }} */ (z.focus);
        if (typeof custom.x === "number") fx = custom.x;
        if (typeof custom.y === "number") fy = custom.y;
      }
      sceneCamKeyframes.push({ frame: 0, scale, focusX: Math.round(fx), focusY: Math.round(fy) });
    }
    if (sceneCamKeyframes.length === 0) {
      sceneCamKeyframes.push({ frame: 0, scale: 1, focusX: Math.round(width / 2), focusY: Math.round(height / 2) });
    }

    assembledShowcaseScenes.push({
      id: scene.id,
      startFrame: sceneStartFrame,
      endFrame: sceneEndFrame,
      browserUrl:
        typeof sbScene.browserUrl === "string" ? sbScene.browserUrl : `modelscript.org/studio · ${scene.label}`,
      statusBadge: typeof sbScene.statusBadge === "string" ? sbScene.statusBadge : "WASM · 4/4 Formal Gates",
      transition: sbScene.transition === "slide-right" ? "slide-right" : "fade",
      topCropPx: typeof sbScene.topCropPx === "number" ? sbScene.topCropPx : 0,
      kicker,
      calloutTitle,
      calloutSubtitle,
      clips: sceneClips.map((c) => ({
        ...c,
        localStartFrame: c.timelineStartFrame - sceneStartFrame,
        localEndFrame: c.timelineEndFrame - sceneStartFrame,
      })),
      cameraKeyframes: sceneCamKeyframes,
    });
  }

  for (const ins of parsedInserts) {
    if (!emittedInsertIds.has(ins.id)) {
      emittedInsertIds.add(ins.id);
      emitExplainerInsert(ins);
    }
  }

  const videoEndFrame = tlCursor;
  /** @type {Record<string, unknown> | undefined} */
  let assembledOutro;
  if (outroFrames > 0) {
    const outroHeadline =
      typeof outroCfg.headline === "string" ? outroCfg.headline : "Democratizing Physical AI. Proved by Physics.";
    const outroSubheadline = typeof outroCfg.subheadline === "string" ? outroCfg.subheadline : undefined;
    const outroCta = typeof outroCfg.cta === "string" ? outroCfg.cta : "modelscript.org";

    v1Clips.push({
      id: "outro-card",
      kind: "outro-card",
      timelineStartFrame: videoEndFrame,
      timelineEndFrame: videoEndFrame + outroFrames,
      headline: outroHeadline,
      subheadline: outroSubheadline,
      cta: outroCta,
      bgVideoSrc: cardBgById.get("outro"),
      infoTiles: parseInfoTiles(outroCfg.infoTiles),
      theme: cardTheme,
    });

    assembledOutro = {
      startFrame: videoEndFrame,
      endFrame: videoEndFrame + outroFrames,
      headline: outroHeadline,
      subheadline: outroSubheadline,
      cta: outroCta,
      bgVideoSrc: cardBgById.get("outro"),
      infoTiles: parseInfoTiles(outroCfg.infoTiles),
    };

    markers.push({
      id: "outro",
      label: outroHeadline,
      frame: videoEndFrame,
      tMs: framesToMs(videoEndFrame),
    });

    if (outroVo) {
      recordVoOnTimeline(
        "vo-outro",
        outroVo,
        videoEndFrame + msToFrames(180),
        typeof outroCfg.narration === "string" ? outroCfg.narration : "",
      );
    } else if (typeof outroCfg.narration === "string" && outroCfg.narration.trim()) {
      srtCues.push({
        startFrame: videoEndFrame,
        endFrame: videoEndFrame + outroFrames,
        text: outroCfg.narration.trim(),
      });
    }
    tlCursor += outroFrames;
  }
  const totalFrames = Math.max(1, tlCursor);

  /** @param {number} sourceMs */
  const mapKeptSourceMsToTimelineFrame = (sourceMs) => {
    const srcFrame = Math.max(0, Math.min(rawTotalFrames, msToFrames(sourceMs)));
    for (let i = 0; i < mappedSegments.length; i++) {
      const seg = mappedSegments[i];
      if (srcFrame >= seg.sourceInFrame && srcFrame <= seg.sourceOutFrame) {
        const offset = (srcFrame - seg.sourceInFrame) / seg.playbackRate;
        return Math.min(videoEndFrame, Math.round(seg.timelineStartFrame + offset));
      }
    }
    return null;
  };

  // A2: Subtle Linear-grade UI SFX (pitch-varied clicks, transition air cushions, verification pass tick, chime)
  const clickSfxRel = enableClickSfx ? resolveClickSfx({ assetsDir: scenario.assetsDir, projectOutDir }) : null;
  const whooshSfxRel = enableTransitionSfx ? resolveWhooshSfx({ assetsDir: scenario.assetsDir, projectOutDir }) : null;
  const passSfxRel = enableTransitionSfx ? resolvePassTickSfx({ assetsDir: scenario.assetsDir, projectOutDir }) : null;
  const chimeSfxRel = enableTransitionSfx ? resolveChimeSfx({ assetsDir: scenario.assetsDir, projectOutDir }) : null;

  const clickDurationFrames = clickSfxRel
    ? await probeDurationFrames(path.join(projectOutDir, clickSfxRel), fps, 40)
    : 3;
  const whooshDurationFrames = whooshSfxRel
    ? await probeDurationFrames(path.join(projectOutDir, whooshSfxRel), fps, 260)
    : 16;
  const passDurationFrames = passSfxRel
    ? await probeDurationFrames(path.join(projectOutDir, passSfxRel), fps, 280)
    : 18;
  const chimeDurationFrames = chimeSfxRel
    ? await probeDurationFrames(path.join(projectOutDir, chimeSfxRel), fps, 850)
    : 50;

  /** @type {Array<{ id: string, src: string, startFrame: number, endFrame: number, volume: number, playbackRate?: number }>} */
  const a2Clips = [];

  if (chimeSfxRel) {
    if (assembledHookCuts.length > 0) {
      const revealCut = assembledHookCuts.find((c) => c.showLogo) ?? assembledHookCuts[0];
      if (revealCut) {
        const f = revealCut.startFrame + msToFrames(80);
        a2Clips.push({
          id: "chime-hook-reveal",
          src: chimeSfxRel,
          startFrame: f,
          endFrame: Math.min(totalFrames, f + chimeDurationFrames),
          volume: chimeVolume * 0.85,
        });
      }
    } else if (introFrames > 0) {
      const introChimeFrame = msToFrames(120);
      a2Clips.push({
        id: "chime-intro",
        src: chimeSfxRel,
        startFrame: introChimeFrame,
        endFrame: Math.min(totalFrames, introChimeFrame + chimeDurationFrames),
        volume: chimeVolume,
      });
    }
    if (outroFrames > 0) {
      const outroChimeFrame = Math.min(totalFrames - 1, videoEndFrame + msToFrames(100));
      a2Clips.push({
        id: "chime-outro",
        src: chimeSfxRel,
        startFrame: outroChimeFrame,
        endFrame: Math.min(totalFrames, outroChimeFrame + chimeDurationFrames),
        volume: chimeVolume,
      });
    }
  }

  if (whooshSfxRel) {
    // Subtle air cushions on fast Hook B-roll cuts & Hook -> Showcase entrance
    for (let idx = 1; idx < assembledHookCuts.length; idx++) {
      const cut = assembledHookCuts[idx];
      const f = Math.max(0, cut.startFrame - msToFrames(60));
      a2Clips.push({
        id: `whoosh-hook-${idx + 1}`,
        src: whooshSfxRel,
        startFrame: f,
        endFrame: Math.min(totalFrames, f + whooshDurationFrames),
        volume: Number((transitionVolume * 0.62).toFixed(4)),
        playbackRate: Number((0.96 + (idx % 3) * 0.04).toFixed(3)),
      });
    }
    if (assembledShowcaseScenes.length > 0 && showcaseStartFrame > 0) {
      const f = Math.max(0, showcaseStartFrame - msToFrames(80));
      a2Clips.push({
        id: "whoosh-showcase-enter",
        src: whooshSfxRel,
        startFrame: f,
        endFrame: Math.min(totalFrames, f + whooshDurationFrames),
        volume: transitionVolume,
      });
    }
    for (let idx = 1; idx < assembledShowcaseScenes.length; idx++) {
      const sc = assembledShowcaseScenes[idx];
      const f = Math.max(0, sc.startFrame - Math.round(showcaseTransitionFrames * 0.5));
      a2Clips.push({
        id: `whoosh-transition-${sc.id}`,
        src: whooshSfxRel,
        startFrame: f,
        endFrame: Math.min(totalFrames, f + whooshDurationFrames),
        volume: Number((transitionVolume * 0.85).toFixed(4)),
        playbackRate: Number((0.95 + (idx % 3) * 0.05).toFixed(3)),
      });
    }
    for (const ins of placedInserts) {
      const enterF = Math.max(0, ins.timelineStartFrame - msToFrames(90));
      a2Clips.push({
        id: `whoosh-${ins.id}-in`,
        src: whooshSfxRel,
        startFrame: enterF,
        endFrame: Math.min(totalFrames, enterF + whooshDurationFrames),
        volume: Number((transitionVolume * 0.85).toFixed(4)),
      });
    }
    scrollEvents.forEach((scroll, idx) => {
      const f = mapKeptSourceMsToTimelineFrame(scroll.tMs);
      if (f === null) return;
      a2Clips.push({
        id: `whoosh-scroll-${idx + 1}`,
        src: whooshSfxRel,
        startFrame: f,
        endFrame: Math.min(totalFrames, f + whooshDurationFrames),
        volume: Number((transitionVolume * 0.7).toFixed(4)),
      });
    });
  }

  // Subtle crystalline verification harmonic when formal RLVR gates pass in Scene 2
  if (passSfxRel) {
    const rlvrScene = assembledShowcaseScenes.find((s) => s.id === "anti-hack-rlvr");
    if (rlvrScene) {
      const passFrame = rlvrScene.startFrame + Math.round((rlvrScene.endFrame - rlvrScene.startFrame) * 0.72);
      a2Clips.push({
        id: "pass-tick-rlvr",
        src: passSfxRel,
        startFrame: passFrame,
        endFrame: Math.min(totalFrames, passFrame + passDurationFrames),
        volume: 0.16,
      });
    }
  }

  if (clickSfxRel) {
    const clickRates = [0.96, 1.0, 1.04, 0.98, 1.02];
    let lastClickFrame = -999;
    clickEvents.forEach((click, idx) => {
      const frame = mapKeptSourceMsToTimelineFrame(click.tMs);
      if (frame === null || frame - lastClickFrame < 8) return;
      lastClickFrame = frame;
      a2Clips.push({
        id: `click-${idx + 1}`,
        src: clickSfxRel,
        startFrame: frame,
        endFrame: Math.min(totalFrames, frame + clickDurationFrames),
        volume: clickVolume,
        playbackRate: clickRates[idx % clickRates.length],
      });
    });
  }

  a2Clips.sort((a, b) => a.startFrame - b.startFrame);

  // A3: Music bed (custom music.* or synthesized ambient harmonic pad)
  const musicRel =
    optionalAudio.music ??
    (enableAmbientPad
      ? resolveAmbientPad({
          assetsDir: scenario.assetsDir,
          projectOutDir,
          durationMs: framesToMs(totalFrames),
        })
      : null);

  const a3Clips = [];
  if (musicRel) {
    const musicDurationFrames = Math.min(
      totalFrames,
      await probeDurationFrames(path.join(projectOutDir, musicRel), fps, framesToMs(totalFrames)),
    );
    a3Clips.push({
      id: "music-bed",
      src: musicRel,
      startFrame: 0,
      endFrame: musicDurationFrames,
      volume: musicVolume,
      duckVolume: musicDuckVolume,
    });
  }

  // Global cameraKeyframes (unlocked X & Y!) for backward compatibility alongside per-scene cameraKeyframes
  const cameraKeyframes = [
    {
      frame: showcaseStartFrame,
      scale: 1,
      focusX: Math.round(width / 2),
      focusY: Math.round(height / 2),
    },
  ];
  for (const sc of assembledShowcaseScenes) {
    for (const kf of sc.cameraKeyframes) {
      const absFrame = sc.startFrame + kf.frame;
      const prev = cameraKeyframes[cameraKeyframes.length - 1];
      if (prev && prev.frame === absFrame) {
        prev.scale = kf.scale;
        prev.focusX = kf.focusX;
        prev.focusY = kf.focusY;
      } else {
        cameraKeyframes.push({
          frame: absFrame,
          scale: kf.scale,
          focusX: kf.focusX,
          focusY: kf.focusY,
        });
      }
    }
  }
  if (videoEndFrame > showcaseStartFrame) {
    cameraKeyframes.push({
      frame: videoEndFrame,
      scale: 1,
      focusX: Math.round(width / 2),
      focusY: Math.round(height / 2),
    });
  }

  const stagedLogos = stageLogoAssets(projectOutDir);
  const presenterCfg =
    storyboard.presenter && typeof storyboard.presenter === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.presenter)
      : null;
  const assembledPresenter = stagePresenterOverlay({
    presenterCfg,
    projectDir: scenario.projectDir,
    assetsDir: scenario.assetsDir,
    projectOutDir,
  });

  const timeline = {
    version: 2,
    theme: cardTheme,
    meta: {
      id: scenario.id,
      name: typeof storyboard.title === "string" ? storyboard.title : (scenario.name ?? scenario.id),
      subtitle: typeof storyboard.subtitle === "string" ? storyboard.subtitle : (scenario.description ?? ""),
      width,
      height,
      fps,
      durationFrames: totalFrames,
      durationMs: framesToMs(totalFrames),
    },
    media: {
      rawVideo: "media/raw/capture.mp4",
      brollFiles: Array.from(new Set([...brollSrcById.values(), ...bgVideoById.values(), ...cardBgById.values()])),
      clickSfx: clickSfxRel,
      whooshSfx: whooshSfxRel,
      passSfx: passSfxRel,
      chimeSfx: chimeSfxRel,
      music: musicRel,
      voiceovers: a1Clips.map((clip) => clip.src),
      logoDark: stagedLogos.logoDark,
      logoLight: stagedLogos.logoLight,
      presenterAvatar: typeof assembledPresenter?.src === "string" ? assembledPresenter.src : null,
    },
    hook:
      assembledHookCuts.length > 0
        ? {
            startFrame: 0,
            endFrame: showcaseStartFrame,
            cuts: assembledHookCuts,
          }
        : undefined,
    showcase:
      assembledShowcaseScenes.length > 0
        ? {
            startFrame: showcaseStartFrame,
            endFrame: videoEndFrame,
            transitionFrames: showcaseTransitionFrames,
            scenes: assembledShowcaseScenes,
          }
        : undefined,
    outro: assembledOutro,
    presenter: assembledPresenter,
    speechIntervals,
    tracks: {
      v1: v1Clips,
      v2: v2Clips,
      v3: v3Clips,
      a1: a1Clips,
      a2: a2Clips,
      a3: a3Clips,
    },
    cameraKeyframes,
    markers,
  };

  const timelinePath = path.join(projectOutDir, "timeline.json");
  fs.writeFileSync(timelinePath, `${JSON.stringify(timeline, null, 2)}\n`, "utf8");

  const sortedCues = [...srtCues].sort((a, b) => a.startFrame - b.startFrame);
  const srtBlocks = sortedCues.map((cue, idx) => {
    const startTs = formatSrtTimestamp(framesToMs(cue.startFrame));
    const endTs = formatSrtTimestamp(framesToMs(cue.endFrame));
    return `${idx + 1}\n${startTs} --> ${endTs}\n${cue.text}\n`;
  });
  const captionsPath = path.join(projectOutDir, "captions.srt");
  fs.writeFileSync(captionsPath, srtBlocks.join("\n"), "utf8");

  return {
    timeline,
    timelinePath,
    captionsPath,
  };
}

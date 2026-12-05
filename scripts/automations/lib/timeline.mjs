// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical multi-track timeline assembler.
 *
 * Combines `capture.mp4`, `capture-events.json`, `storyboard.json`, neural TTS
 * voiceovers (`edge-tts`), multi-layer UI sound effects (`click`, `whoosh`, `chime`),
 * and ambient pad / music into a self-contained bundle under
 * `reports/automations/<video-id>/`.
 */

import fs from "node:fs";
import path from "node:path";
import { ensurePixabayBroll } from "./broll.mjs";
import { probeMedia } from "./recorder.mjs";
import { SHARED_ASSETS_DIR, resolveAmbientPad, resolveChimeSfx, resolveClickSfx, resolveWhooshSfx } from "./sfx.mjs";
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
  /** @type {Array<{ sourceInFrame: number, sourceOutFrame: number, baseRate: number }>} */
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
  const darkSrc = path.join(DOCS_PUBLIC_DIR, "ms-logo-light.png");
  if (fs.existsSync(darkSrc)) {
    fs.copyFileSync(darkSrc, path.join(overlaysDir, "ms-logo-light.png"));
    logoDark = "media/overlays/ms-logo-light.png";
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

  // Intro, outro & explainer insert configs
  const introCfg =
    storyboard.intro && typeof storyboard.intro === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.intro)
      : {};
  const outroCfg =
    storyboard.outro && typeof storyboard.outro === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.outro)
      : {};
  const cardTheme = storyboard.theme === "light" ? "light" : "dark";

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
  const clickVolume = typeof audioCfg.clickVolume === "number" ? audioCfg.clickVolume : 0.48;
  const transitionVolume = typeof audioCfg.transitionVolume === "number" ? audioCfg.transitionVolume : 0.28;
  const chimeVolume = typeof audioCfg.chimeVolume === "number" ? audioCfg.chimeVolume : 0.3;
  const enableAmbientPad = audioCfg.ambientPad !== false;
  const musicVolume = typeof audioCfg.musicVolume === "number" ? audioCfg.musicVolume : 0.14;
  const musicDuckVolume = typeof audioCfg.musicDuckVolume === "number" ? audioCfg.musicDuckVolume : 0.045;

  const optionalAudio = stageOptionalAudioAssets({
    assetsDir: scenario.assetsDir,
    projectOutDir,
  });

  // Step 1 (Audio-first): Gather every narration prompt in playback order, synthesize & measure exact WAV durations.
  /** @type {Array<{ id: string, text: string }>} */
  const ttsQueue = [];
  if (typeof introCfg.narration === "string" && introCfg.narration.trim()) {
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

  /** @type {Map<string, { relPath: string, durationFrames: number }>} */
  const voById = new Map();
  for (let idx = 0; idx < ttsQueue.length; idx++) {
    const cue = ttsQueue[idx];
    const manualVo = optionalAudio.voiceovers.find(
      (v) => v.filename.startsWith(`vo-${cue.id}.`) || v.filename.includes(`-${cue.id}.`),
    );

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
    const durationFrames = await probeDurationFrames(path.join(projectOutDir, voRelPath), fps, 2500);
    voById.set(cue.id, { relPath: voRelPath, durationFrames });
  }

  // Step 2: Size intro card cleanly to encompass intro VO
  const baseIntroFrames = msToFrames(typeof introCfg.durationMs === "number" ? introCfg.durationMs : 2800);
  const introVo = voById.get("intro");
  const introFrames =
    baseIntroFrames > 0 ? Math.max(baseIntroFrames, introVo ? introVo.durationFrames + msToFrames(480) : 0) : 0;

  const baseOutroFrames = msToFrames(typeof outroCfg.durationMs === "number" ? outroCfg.durationMs : 3000);
  const outroVo = voById.get("outro");
  const outroFrames =
    baseOutroFrames > 0 ? Math.max(baseOutroFrames, outroVo ? outroVo.durationFrames + msToFrames(520) : 0) : 0;

  /** @type {Array<{ id: string, kind: string, src?: string, timelineStartFrame: number, timelineEndFrame: number, sourceInFrame?: number, sourceOutFrame?: number, playbackRate?: number, headline?: string, subheadline?: string, cta?: string, theme?: string, template?: string, basmalaArabic?: string, basmalaEnglish?: string }>} */
  const v1Clips = [];
  /** @type {Array<{ id: string, label: string, frame: number, tMs: number }>} */
  const markers = [];
  /** @type {Array<{ id: string, startFrame: number, endFrame: number, title: string, subtitle: string, position: string, kicker?: string, bullets?: string[], bgVideoSrc?: string, catalogGrid?: boolean }>} */
  const v2Clips = [];
  /** @type {Array<{ id: string, startFrame: number, endFrame: number, text: string }>} */
  const v3Clips = [];
  /** @type {Array<{ startFrame: number, endFrame: number, text: string }>} */
  const srtCues = [];
  /** @type {Array<{ id: string, src: string, startFrame: number, endFrame: number, volume: number }>} */
  const a1Clips = [];
  /** @type {Array<{ sourceInFrame: number, sourceOutFrame: number, timelineStartFrame: number, timelineEndFrame: number, playbackRate: number }>} */
  const mappedSegments = [];
  /** @type {Array<{ id: string, template: string, timelineStartFrame: number, timelineEndFrame: number }>} */
  const placedInserts = [];
  /** @type {Map<string, { startFrame: number, endFrame: number }>} */
  const sceneTimelineBounds = new Map();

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
  if (introFrames > 0) {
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
      a1Clips.push({
        id: "vo-intro",
        src: introVo.relPath,
        startFrame: voStart,
        endFrame: voStart + introVo.durationFrames,
        volume: 1.0,
      });
      if (typeof introCfg.narration === "string" && introCfg.narration.trim()) {
        srtCues.push({
          startFrame: voStart,
          endFrame: voStart + introVo.durationFrames,
          text: introCfg.narration.trim(),
        });
      }
    } else if (typeof introCfg.narration === "string" && introCfg.narration.trim()) {
      srtCues.push({
        startFrame: 0,
        endFrame: introFrames,
        text: introCfg.narration.trim(),
      });
    }
    tlCursor = introFrames;
  }

  let captureIdx = 0;
  const emitExplainerInsert = (ins) => {
    const insVo = voById.get(ins.id);
    const insFrames = Math.max(msToFrames(ins.durationMs), insVo ? insVo.durationFrames + msToFrames(440) : 0);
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
      const voStart = insStart + msToFrames(180);
      a1Clips.push({
        id: `vo-${ins.id}`,
        src: insVo.relPath,
        startFrame: voStart,
        endFrame: voStart + insVo.durationFrames,
        volume: 1.0,
      });
      if (ins.narration.trim()) {
        srtCues.push({
          startFrame: voStart,
          endFrame: voStart + insVo.durationFrames,
          text: ins.narration.trim(),
        });
      }
    } else if (ins.narration.trim()) {
      srtCues.push({
        startFrame: insStart,
        endFrame: insEnd,
        text: ins.narration.trim(),
      });
    }
    tlCursor = insEnd;
  };

  // Step 3: Walk each scene in order, hard-cut `cut` spans, and sync clip pacing to its VO length
  const emittedInsertIds = new Set();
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
    const minTargetFrames = sceneVo ? sceneVo.durationFrames + msToFrames(340) : Math.round(baseTimelineFrames);
    const maxTargetFrames = sceneVo ? minTargetFrames + msToFrames(550) : Math.round(baseTimelineFrames);

    let tempoScale = 1.0;
    if (sceneVo && baseTimelineFrames < minTargetFrames && baseTimelineFrames > 0) {
      tempoScale = Math.max(0.55, baseTimelineFrames / minTargetFrames);
    } else if (sceneVo && baseTimelineFrames > maxTargetFrames) {
      tempoScale = Math.min(1.45, baseTimelineFrames / (minTargetFrames + msToFrames(320)));
    }

    const sceneStartFrame = tlCursor;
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
      v1Clips.push({
        id: `capture-${captureIdx}`,
        kind: "video",
        src: "media/raw/capture.mp4",
        timelineStartFrame: clipStart,
        timelineEndFrame: clipEnd,
        sourceInFrame: s.sourceInFrame,
        sourceOutFrame: s.sourceOutFrame,
        playbackRate: effectiveRate,
      });
      tlCursor = clipEnd;
    }

    // If capped 0.55x slow-mo still fell slightly short of VO duration, gently repeat settled tail frames
    let guardIter = 0;
    while (sceneVo && tlCursor - sceneStartFrame < minTargetFrames && guardIter < 12) {
      guardIter++;
      const lastSeg = baseSegs[baseSegs.length - 1];
      const tailLen = Math.min(24, Math.max(4, lastSeg.sourceOutFrame - lastSeg.sourceInFrame));
      const tailIn = lastSeg.sourceOutFrame - tailLen;
      const tailOut = lastSeg.sourceOutFrame;
      const remaining = minTargetFrames - (tlCursor - sceneStartFrame);
      const tailRate = Math.max(0.55, Math.min(1, tailLen / remaining));
      const roundedRate = Math.abs(tailRate - 1) <= 0.04 ? 1 : Number(tailRate.toFixed(3));
      const holdDur = Math.min(remaining, Math.max(1, Math.round(tailLen / roundedRate)));
      const clipStart = tlCursor;
      const clipEnd = tlCursor + holdDur;
      captureIdx++;
      v1Clips.push({
        id: `capture-${captureIdx}`,
        kind: "video",
        src: "media/raw/capture.mp4",
        timelineStartFrame: clipStart,
        timelineEndFrame: clipEnd,
        sourceInFrame: tailIn,
        sourceOutFrame: tailOut,
        playbackRate: roundedRate,
      });
      tlCursor = clipEnd;
    }

    const sceneEndFrame = tlCursor;
    sceneTimelineBounds.set(scene.id, { startFrame: sceneStartFrame, endFrame: sceneEndFrame });
    markers.push({
      id: scene.id,
      label: scene.label,
      frame: sceneStartFrame,
      tMs: framesToMs(sceneStartFrame),
    });

    if (sceneVo) {
      const voStart = sceneStartFrame + msToFrames(160);
      a1Clips.push({
        id: `vo-${scene.id}`,
        src: sceneVo.relPath,
        startFrame: voStart,
        endFrame: voStart + sceneVo.durationFrames,
        volume: 1.0,
      });
    }

    const sbScene = storyboardScenes[scene.id] ?? {};
    const calloutCfg = sbScene.callout ?? scene.callout;
    const bullets = Array.isArray(sbScene.bullets)
      ? sbScene.bullets.filter((b) => typeof b === "string" && b.trim())
      : undefined;
    const kicker = typeof sbScene.kicker === "string" ? sbScene.kicker : undefined;
    const sceneBgSrc = cardBgById.get(scene.id);
    const catalogGrid = sbScene.catalogGrid === true ? true : undefined;
    if ((calloutCfg || bullets || kicker) && sceneEndFrame - sceneStartFrame >= Math.round(fps * 0.4)) {
      const title =
        typeof calloutCfg === "string"
          ? calloutCfg
          : calloutCfg && typeof calloutCfg === "object" && typeof calloutCfg.title === "string"
            ? calloutCfg.title
            : scene.label;
      const subtitle =
        typeof calloutCfg === "object" && calloutCfg !== null && typeof calloutCfg.subtitle === "string"
          ? calloutCfg.subtitle
          : "";
      const position =
        typeof calloutCfg === "object" && calloutCfg !== null && typeof calloutCfg.position === "string"
          ? calloutCfg.position
          : "bottom-left";
      v2Clips.push({
        id: `callout-${scene.id}`,
        startFrame: sceneStartFrame,
        endFrame: Math.max(
          sceneStartFrame + 1,
          sceneEndFrame - Math.min(8, Math.floor((sceneEndFrame - sceneStartFrame) / 4)),
        ),
        title,
        subtitle,
        position,
        kicker,
        bullets,
        bgVideoSrc: sceneBgSrc,
        catalogGrid,
      });
    }

    const captionText =
      typeof sbScene.caption === "string"
        ? sbScene.caption
        : typeof scene.narration === "string"
          ? scene.narration
          : "";
    if (captionText && sceneEndFrame - sceneStartFrame >= Math.round(fps * 0.4)) {
      const capStart = sceneStartFrame;
      const capEnd = Math.max(
        sceneStartFrame + 1,
        sceneEndFrame - Math.min(6, Math.floor((sceneEndFrame - sceneStartFrame) / 5)),
      );
      v3Clips.push({
        id: `caption-${scene.id}`,
        startFrame: capStart,
        endFrame: capEnd,
        text: captionText,
      });
      srtCues.push({
        startFrame: sceneVo ? sceneStartFrame + msToFrames(160) : capStart,
        endFrame: sceneVo ? sceneStartFrame + msToFrames(160) + sceneVo.durationFrames : capEnd,
        text: captionText,
      });
    }
  }

  for (const ins of parsedInserts) {
    if (!emittedInsertIds.has(ins.id)) {
      emittedInsertIds.add(ins.id);
      emitExplainerInsert(ins);
    }
  }

  const videoEndFrame = tlCursor;
  if (outroFrames > 0) {
    v1Clips.push({
      id: "outro-card",
      kind: "outro-card",
      timelineStartFrame: videoEndFrame,
      timelineEndFrame: videoEndFrame + outroFrames,
      headline: typeof outroCfg.headline === "string" ? outroCfg.headline : "Try ModelScript Today",
      cta: typeof outroCfg.cta === "string" ? outroCfg.cta : "modelscript.org",
      bgVideoSrc: cardBgById.get("outro"),
      infoTiles: parseInfoTiles(outroCfg.infoTiles),
      theme: cardTheme,
    });
    if (outroVo) {
      const voStart = videoEndFrame + msToFrames(200);
      a1Clips.push({
        id: "vo-outro",
        src: outroVo.relPath,
        startFrame: voStart,
        endFrame: voStart + outroVo.durationFrames,
        volume: 1.0,
      });
      if (typeof outroCfg.narration === "string" && outroCfg.narration.trim()) {
        srtCues.push({
          startFrame: voStart,
          endFrame: voStart + outroVo.durationFrames,
          text: outroCfg.narration.trim(),
        });
      }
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

  /**
   * Maps a raw capture timestamp inside a kept segment to its exact timeline frame,
   * or `null` if the timestamp fell inside a cut span.
   *
   * @param {number} sourceMs
   * @returns {number | null}
   */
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

  // A2: Multi-layer UI SFX (clicks, whooshes, chimes) synced strictly to kept frames
  const clickSfxRel = enableClickSfx ? resolveClickSfx({ assetsDir: scenario.assetsDir, projectOutDir }) : null;
  const whooshSfxRel = enableTransitionSfx ? resolveWhooshSfx({ assetsDir: scenario.assetsDir, projectOutDir }) : null;
  const chimeSfxRel = enableTransitionSfx ? resolveChimeSfx({ assetsDir: scenario.assetsDir, projectOutDir }) : null;

  const clickDurationFrames = clickSfxRel
    ? await probeDurationFrames(path.join(projectOutDir, clickSfxRel), fps, 60)
    : 4;
  const whooshDurationFrames = whooshSfxRel
    ? await probeDurationFrames(path.join(projectOutDir, whooshSfxRel), fps, 320)
    : 20;
  const chimeDurationFrames = chimeSfxRel
    ? await probeDurationFrames(path.join(projectOutDir, chimeSfxRel), fps, 850)
    : 50;

  /** @type {Array<{ id: string, src: string, startFrame: number, endFrame: number, volume: number }>} */
  const a2Clips = [];

  if (chimeSfxRel) {
    if (introFrames > 0) {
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
      const outroChimeFrame = Math.min(totalFrames - 1, videoEndFrame + msToFrames(120));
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
    if (introFrames > msToFrames(1800)) {
      const slideOutFrame = Math.round(introFrames * 0.16);
      a2Clips.push({
        id: "whoosh-logo-slide-out",
        src: whooshSfxRel,
        startFrame: slideOutFrame,
        endFrame: Math.min(totalFrames, slideOutFrame + whooshDurationFrames),
        volume: transitionVolume * 0.72,
      });
      const slideInFrame = Math.round(introFrames * 0.72);
      a2Clips.push({
        id: "whoosh-logo-slide-in",
        src: whooshSfxRel,
        startFrame: slideInFrame,
        endFrame: Math.min(totalFrames, slideInFrame + whooshDurationFrames),
        volume: transitionVolume * 0.72,
      });
    }
    if (introFrames > msToFrames(200)) {
      const f = introFrames - msToFrames(120);
      a2Clips.push({
        id: "whoosh-intro-exit",
        src: whooshSfxRel,
        startFrame: f,
        endFrame: Math.min(totalFrames, f + whooshDurationFrames),
        volume: transitionVolume,
      });
    }
    for (const ins of placedInserts) {
      const enterF = Math.max(0, ins.timelineStartFrame - msToFrames(90));
      a2Clips.push({
        id: `whoosh-${ins.id}-in`,
        src: whooshSfxRel,
        startFrame: enterF,
        endFrame: Math.min(totalFrames, enterF + whooshDurationFrames),
        volume: transitionVolume * 0.85,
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
        volume: transitionVolume * 0.85,
      });
    });
  }

  if (clickSfxRel) {
    clickEvents.forEach((click, idx) => {
      const frame = mapKeptSourceMsToTimelineFrame(click.tMs);
      if (frame === null) return;
      a2Clips.push({
        id: `click-${idx + 1}`,
        src: clickSfxRel,
        startFrame: frame,
        endFrame: Math.min(totalFrames, frame + clickDurationFrames),
        volume: clickVolume,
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

  /** @type {Array<{ id: string, src: string, startFrame: number, endFrame: number, volume: number, duckVolume: number }>} */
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

  // Camera zoom keyframes driven by scene zoom specs + Playwright click coordinates.
  /** @type {Array<{ frame: number, scale: number, focusX: number, focusY: number }>} */
  const cameraKeyframes = [
    {
      frame: introFrames,
      scale: 1,
      focusX: Math.round(width / 2),
      focusY: Math.round(height / 2),
    },
  ];

  for (let i = 0; i < sceneEvents.length; i++) {
    const scene = sceneEvents[i];
    const sbScene = storyboardScenes[scene.id] ?? {};
    const zoomCfg =
      sbScene.zoom && typeof sbScene.zoom === "object"
        ? /** @type {Record<string, unknown>} */ (sbScene.zoom)
        : scene.zoom && typeof scene.zoom === "object"
          ? /** @type {Record<string, unknown>} */ (scene.zoom)
          : null;

    if (!zoomCfg) continue;
    const scale = typeof zoomCfg.scale === "number" && zoomCfg.scale >= 1 ? zoomCfg.scale : 1;
    let focusX = width / 2;
    let focusY = height / 2;

    if (zoomCfg.focus === "lastClick") {
      const sceneEndMs = i + 1 < sceneEvents.length ? sceneEvents[i + 1].tMs : rawDurationMs;
      const inSceneClick = clickEvents.find((c) => c.tMs >= scene.tMs && c.tMs <= sceneEndMs);
      const priorClick = [...clickEvents].reverse().find((c) => c.tMs <= sceneEndMs);
      const chosen = inSceneClick ?? priorClick;
      if (chosen) {
        focusX = chosen.x;
        focusY = chosen.y;
      }
    } else if (zoomCfg.focus && typeof zoomCfg.focus === "object") {
      const custom = /** @type {{ x?: number, y?: number }} */ (zoomCfg.focus);
      if (typeof custom.x === "number") focusX = custom.x;
      if (typeof custom.y === "number") focusY = custom.y;
    }

    // Enforce balanced center X so UI recordings never pan horizontally
    focusX = Math.round(width / 2);

    const bounds = sceneTimelineBounds.get(scene.id);
    const frame = Math.max(introFrames, Math.min(videoEndFrame - 1, bounds?.startFrame ?? introFrames));
    const lastKf = cameraKeyframes[cameraKeyframes.length - 1];
    if (lastKf && lastKf.frame === frame) {
      lastKf.scale = scale;
      lastKf.focusX = Math.round(focusX);
      lastKf.focusY = Math.round(focusY);
    } else {
      cameraKeyframes.push({
        frame,
        scale,
        focusX: Math.round(focusX),
        focusY: Math.round(focusY),
      });
    }
  }

  if (videoEndFrame > introFrames) {
    cameraKeyframes.push({
      frame: videoEndFrame,
      scale: 1,
      focusX: Math.round(width / 2),
      focusY: Math.round(height / 2),
    });
  }

  const stagedLogos = stageLogoAssets(projectOutDir);

  const timeline = {
    version: 1,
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
      chimeSfx: chimeSfxRel,
      music: musicRel,
      voiceovers: a1Clips.map((clip) => clip.src),
      logoDark: stagedLogos.logoDark,
      logoLight: stagedLogos.logoLight,
    },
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

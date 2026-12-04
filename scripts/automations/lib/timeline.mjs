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
import { probeMedia } from "./recorder.mjs";
import { SHARED_ASSETS_DIR, resolveAmbientPad, resolveChimeSfx, resolveClickSfx, resolveWhooshSfx } from "./sfx.mjs";
import { hasEdgeTts, synthesizeVoiceover } from "./tts.mjs";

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
  const overlaysDir = path.join(projectOutDir, "media", "overlays");
  const outDir = path.join(projectOutDir, "out");

  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });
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

  // Build speed-ramped source segments from wait spans.
  const rampConfig =
    storyboard.speedRampWaits && typeof storyboard.speedRampWaits === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.speedRampWaits)
      : {};
  const rampEnabled = rampConfig.enabled !== false;
  const minWaitMs = typeof rampConfig.minWaitMs === "number" ? rampConfig.minWaitMs : 1200;
  const rampRate = typeof rampConfig.rate === "number" && rampConfig.rate > 1 ? rampConfig.rate : 2.5;

  const rawTotalFrames = Math.max(1, msToFrames(rawDurationMs));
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

  /** @type {Array<{ sourceInFrame: number, sourceOutFrame: number, playbackRate: number }>} */
  const sourceSegments = [];
  let srcCursor = 0;
  for (const w of waitSpans) {
    const start = Math.max(srcCursor, w.startFrame);
    const end = Math.max(start, w.endFrame);
    if (start > srcCursor) {
      sourceSegments.push({ sourceInFrame: srcCursor, sourceOutFrame: start, playbackRate: 1 });
    }
    if (end - start >= msToFrames(minWaitMs)) {
      sourceSegments.push({ sourceInFrame: start, sourceOutFrame: end, playbackRate: rampRate });
    } else if (end > start) {
      sourceSegments.push({ sourceInFrame: start, sourceOutFrame: end, playbackRate: 1 });
    }
    srcCursor = end;
  }
  if (srcCursor < rawTotalFrames) {
    sourceSegments.push({ sourceInFrame: srcCursor, sourceOutFrame: rawTotalFrames, playbackRate: 1 });
  }
  if (sourceSegments.length === 0) {
    sourceSegments.push({ sourceInFrame: 0, sourceOutFrame: rawTotalFrames, playbackRate: 1 });
  }

  // Intro & outro durations.
  const introCfg =
    storyboard.intro && typeof storyboard.intro === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.intro)
      : {};
  const outroCfg =
    storyboard.outro && typeof storyboard.outro === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.outro)
      : {};
  const cardTheme = storyboard.theme === "light" ? "light" : "dark";
  const introFrames = msToFrames(typeof introCfg.durationMs === "number" ? introCfg.durationMs : 2800);
  const outroFrames = msToFrames(typeof outroCfg.durationMs === "number" ? outroCfg.durationMs : 3000);

  /** @type {Array<{ id: string, kind: string, src?: string, timelineStartFrame: number, timelineEndFrame: number, sourceInFrame?: number, sourceOutFrame?: number, playbackRate?: number, headline?: string, subheadline?: string, cta?: string, theme?: string, template?: string, basmalaArabic?: string, basmalaEnglish?: string }>} */
  const v1Clips = [];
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
      theme: cardTheme,
      basmalaArabic: typeof introCfg.basmalaArabic === "string" ? introCfg.basmalaArabic : undefined,
      basmalaEnglish: typeof introCfg.basmalaEnglish === "string" ? introCfg.basmalaEnglish : undefined,
    });
  }

  // Resolve explainer card inserts from storyboard.inserts
  const rawInserts = Array.isArray(storyboard.inserts) ? storyboard.inserts : [];
  /** @type {Array<{ id: string, beforeScene: string, template: string, durationFrames: number, headline: string, subheadline: string, narration: string, splitSourceFrame?: number }>} */
  const sceneInserts = [];
  /** @type {Array<{ id: string, beforeScene: string, template: string, durationFrames: number, headline: string, subheadline: string, narration: string }>} */
  const afterVideoInserts = [];

  for (const ins of rawInserts) {
    if (!ins || typeof ins !== "object") continue;
    const item = /** @type {Record<string, unknown>} */ (ins);
    const beforeScene = typeof item.beforeScene === "string" ? item.beforeScene : "";
    const durationFrames = Math.max(30, msToFrames(typeof item.durationMs === "number" ? item.durationMs : 6000));
    const entry = {
      id: typeof item.id === "string" ? item.id : `explainer-${sceneInserts.length + afterVideoInserts.length + 1}`,
      beforeScene,
      template: typeof item.template === "string" ? item.template : "zonotope",
      durationFrames,
      headline: typeof item.headline === "string" ? item.headline : "",
      subheadline: typeof item.subheadline === "string" ? item.subheadline : "",
      narration: typeof item.narration === "string" ? item.narration : "",
    };
    if (beforeScene === "__outro__") {
      afterVideoInserts.push(entry);
    } else {
      const targetScene = sceneEvents.find((s) => s.id === beforeScene);
      if (targetScene) {
        sceneInserts.push({
          ...entry,
          splitSourceFrame: Math.max(0, Math.min(rawTotalFrames - 1, msToFrames(targetScene.tMs))),
        });
      }
    }
  }
  sceneInserts.sort((a, b) => (a.splitSourceFrame ?? 0) - (b.splitSourceFrame ?? 0));

  // Split sourceSegments cleanly at each insert's splitSourceFrame
  let splitSegments = [...sourceSegments];
  for (const ins of sceneInserts) {
    const sf = ins.splitSourceFrame ?? 0;
    /** @type {typeof sourceSegments} */
    const next = [];
    for (const seg of splitSegments) {
      if (sf > seg.sourceInFrame && sf < seg.sourceOutFrame) {
        next.push({ sourceInFrame: seg.sourceInFrame, sourceOutFrame: sf, playbackRate: seg.playbackRate });
        next.push({ sourceInFrame: sf, sourceOutFrame: seg.sourceOutFrame, playbackRate: seg.playbackRate });
      } else {
        next.push(seg);
      }
    }
    splitSegments = next;
  }

  let tlCursor = introFrames;
  /** @type {Array<{ sourceInFrame: number, sourceOutFrame: number, timelineStartFrame: number, timelineEndFrame: number, playbackRate: number }>} */
  const mappedSegments = [];
  /** @type {Array<{ id: string, template: string, timelineStartFrame: number, timelineEndFrame: number, narration: string }>} */
  const placedInserts = [];
  const emittedInsertIds = new Set();
  let captureIdx = 0;

  for (const seg of splitSegments) {
    for (const ins of sceneInserts) {
      if (!emittedInsertIds.has(ins.id) && seg.sourceInFrame >= (ins.splitSourceFrame ?? 0)) {
        emittedInsertIds.add(ins.id);
        const insStart = tlCursor;
        const insEnd = tlCursor + ins.durationFrames;
        v1Clips.push({
          id: ins.id,
          kind: "explainer-card",
          template: ins.template,
          headline: ins.headline,
          subheadline: ins.subheadline,
          timelineStartFrame: insStart,
          timelineEndFrame: insEnd,
        });
        placedInserts.push({
          id: ins.id,
          template: ins.template,
          timelineStartFrame: insStart,
          timelineEndFrame: insEnd,
          narration: ins.narration,
        });
        tlCursor = insEnd;
      }
    }

    const tlDuration = Math.max(1, Math.round((seg.sourceOutFrame - seg.sourceInFrame) / seg.playbackRate));
    const startFrame = tlCursor;
    const endFrame = tlCursor + tlDuration;
    mappedSegments.push({
      ...seg,
      timelineStartFrame: startFrame,
      timelineEndFrame: endFrame,
    });
    captureIdx++;
    v1Clips.push({
      id: `capture-${captureIdx}`,
      kind: "video",
      src: "media/raw/capture.mp4",
      timelineStartFrame: startFrame,
      timelineEndFrame: endFrame,
      sourceInFrame: seg.sourceInFrame,
      sourceOutFrame: seg.sourceOutFrame,
      playbackRate: seg.playbackRate,
    });
    tlCursor = endFrame;
  }

  for (const ins of afterVideoInserts) {
    const insStart = tlCursor;
    const insEnd = tlCursor + ins.durationFrames;
    v1Clips.push({
      id: ins.id,
      kind: "explainer-card",
      template: ins.template,
      headline: ins.headline,
      subheadline: ins.subheadline,
      timelineStartFrame: insStart,
      timelineEndFrame: insEnd,
    });
    placedInserts.push({
      id: ins.id,
      template: ins.template,
      timelineStartFrame: insStart,
      timelineEndFrame: insEnd,
      narration: ins.narration,
    });
    tlCursor = insEnd;
  }

  const videoEndFrame = tlCursor;
  if (outroFrames > 0) {
    v1Clips.push({
      id: "outro-card",
      kind: "outro-card",
      timelineStartFrame: videoEndFrame,
      timelineEndFrame: videoEndFrame + outroFrames,
      headline: typeof outroCfg.headline === "string" ? outroCfg.headline : "Try ModelScript",
      cta: typeof outroCfg.cta === "string" ? outroCfg.cta : "modelscript.org",
      theme: cardTheme,
    });
  }
  let totalFrames = videoEndFrame + outroFrames;

  const mapSourceMsToTimelineFrame = (sourceMs) => {
    const srcFrame = Math.max(0, Math.min(rawTotalFrames, msToFrames(sourceMs)));
    for (let i = 0; i < mappedSegments.length; i++) {
      const seg = mappedSegments[i];
      const isLast = i === mappedSegments.length - 1;
      if (
        srcFrame >= seg.sourceInFrame &&
        (srcFrame < seg.sourceOutFrame || (isLast && srcFrame <= seg.sourceOutFrame))
      ) {
        const offset = (srcFrame - seg.sourceInFrame) / seg.playbackRate;
        return Math.min(videoEndFrame, Math.round(seg.timelineStartFrame + offset));
      }
    }
    return videoEndFrame;
  };

  // Markers + V2 Callouts + V3 Captions + narration cues
  /** @type {Array<{ id: string, label: string, frame: number, tMs: number }>} */
  const markers = [];
  /** @type {Array<{ id: string, startFrame: number, endFrame: number, title: string, subtitle: string, position: string }>} */
  const v2Clips = [];
  /** @type {Array<{ id: string, startFrame: number, endFrame: number, text: string }>} */
  const v3Clips = [];
  /** @type {Array<{ id: string, text: string, desiredStartFrame: number }>} */
  const narrationCues = [];

  if (typeof introCfg.narration === "string" && introCfg.narration.trim()) {
    narrationCues.push({
      id: "intro",
      text: introCfg.narration.trim(),
      desiredStartFrame: Math.min(Math.max(0, introFrames - 10), msToFrames(320)),
    });
  }

  for (const ins of placedInserts) {
    markers.push({
      id: ins.id,
      label: ins.template,
      frame: ins.timelineStartFrame,
      tMs: framesToMs(ins.timelineStartFrame),
    });
    if (ins.narration.trim()) {
      narrationCues.push({
        id: ins.id,
        text: ins.narration.trim(),
        desiredStartFrame: ins.timelineStartFrame + msToFrames(180),
      });
    }
  }

  for (let i = 0; i < sceneEvents.length; i++) {
    const scene = sceneEvents[i];
    const startFrame = Math.max(introFrames, Math.min(videoEndFrame - 1, mapSourceMsToTimelineFrame(scene.tMs)));
    const nextRawStart =
      i + 1 < sceneEvents.length
        ? Math.max(startFrame + 1, mapSourceMsToTimelineFrame(sceneEvents[i + 1].tMs))
        : videoEndFrame;
    const nextInsertBoundary = placedInserts
      .filter((ins) => ins.timelineStartFrame > startFrame)
      .reduce((minF, ins) => Math.min(minF, ins.timelineStartFrame), nextRawStart);
    const endFrame = Math.min(videoEndFrame, nextInsertBoundary);

    markers.push({
      id: scene.id,
      label: scene.label,
      frame: startFrame,
      tMs: framesToMs(startFrame),
    });

    const sbScene = storyboardScenes[scene.id] ?? {};
    const calloutCfg = sbScene.callout ?? scene.callout;
    if (calloutCfg && endFrame - startFrame >= Math.round(fps * 0.4)) {
      const title =
        typeof calloutCfg === "string"
          ? calloutCfg
          : typeof calloutCfg.title === "string"
            ? calloutCfg.title
            : scene.label;
      const subtitle =
        typeof calloutCfg === "object" && calloutCfg !== null && typeof calloutCfg.subtitle === "string"
          ? calloutCfg.subtitle
          : "";
      const position =
        typeof calloutCfg === "object" && calloutCfg !== null && typeof calloutCfg.position === "string"
          ? calloutCfg.position
          : "top-left";
      v2Clips.push({
        id: `callout-${scene.id}`,
        startFrame,
        endFrame: Math.max(startFrame + 1, endFrame - Math.min(8, Math.floor((endFrame - startFrame) / 4))),
        title,
        subtitle,
        position,
      });
    }

    const captionText =
      typeof sbScene.caption === "string"
        ? sbScene.caption
        : typeof scene.narration === "string"
          ? scene.narration
          : "";
    if (captionText && endFrame - startFrame >= Math.round(fps * 0.4)) {
      v3Clips.push({
        id: `caption-${scene.id}`,
        startFrame,
        endFrame: Math.max(startFrame + 1, endFrame - Math.min(6, Math.floor((endFrame - startFrame) / 5))),
        text: captionText,
      });
    }

    const narrationText =
      typeof sbScene.narration === "string"
        ? sbScene.narration
        : typeof scene.narration === "string"
          ? scene.narration
          : "";
    if (narrationText.trim()) {
      narrationCues.push({
        id: scene.id,
        text: narrationText.trim(),
        desiredStartFrame: startFrame + msToFrames(180),
      });
    }
  }

  if (typeof outroCfg.narration === "string" && outroCfg.narration.trim()) {
    narrationCues.push({
      id: "outro",
      text: outroCfg.narration.trim(),
      desiredStartFrame: videoEndFrame + msToFrames(220),
    });
  }

  // Sort narration cues & markers chronologically after interleaving inserts and scenes
  narrationCues.sort((a, b) => a.desiredStartFrame - b.desiredStartFrame);
  markers.sort((a, b) => a.frame - b.frame);

  // Audio config & optional manual stems
  const audioCfg =
    storyboard.audio && typeof storyboard.audio === "object"
      ? /** @type {Record<string, unknown>} */ (storyboard.audio)
      : {};
  const ttsCfg =
    audioCfg.tts && typeof audioCfg.tts === "object" ? /** @type {Record<string, unknown>} */ (audioCfg.tts) : {};
  const enableTts = !options.noTts && ttsCfg.enabled !== false && hasEdgeTts();
  const ttsVoice = typeof ttsCfg.voice === "string" ? ttsCfg.voice : "en-US-AndrewMultilingualNeural";
  const ttsRate = typeof ttsCfg.rate === "string" ? ttsCfg.rate : "+2%";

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

  // A1: Voiceover clips (manual overrides first, otherwise edge-tts synthesis)
  /** @type {Array<{ id: string, src: string, startFrame: number, endFrame: number, volume: number }>} */
  const a1Clips = [];
  let prevVoEndFrame = -msToFrames(250);
  const voGapFrames = msToFrames(240);

  for (let idx = 0; idx < narrationCues.length; idx++) {
    const cue = narrationCues[idx];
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
          voice: ttsVoice,
          rate: ttsRate,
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

    const voDurationFrames = await probeDurationFrames(path.join(projectOutDir, voRelPath), fps, 2500);
    const startFrame = Math.max(cue.desiredStartFrame, prevVoEndFrame + voGapFrames);
    const endFrame = startFrame + voDurationFrames;
    prevVoEndFrame = endFrame;

    a1Clips.push({
      id: `vo-${cue.id}`,
      src: voRelPath,
      startFrame,
      endFrame,
      volume: 1.0,
    });
  }

  // If the final voiceover runs past the outro card, extend the outro card slightly so nothing clips.
  if (a1Clips.length > 0) {
    const lastVoEnd = a1Clips[a1Clips.length - 1].endFrame;
    const minEnd = lastVoEnd + msToFrames(450);
    if (minEnd > totalFrames) {
      totalFrames = minEnd;
      const outroCard = v1Clips.find((c) => c.kind === "outro-card");
      if (outroCard) {
        outroCard.timelineEndFrame = totalFrames;
      }
    }
  }

  // A2: Multi-layer UI SFX (clicks, whooshes, chimes)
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
      const f = Math.max(introFrames, Math.min(videoEndFrame - 1, mapSourceMsToTimelineFrame(scroll.tMs)));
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
      const frame = Math.max(introFrames, Math.min(videoEndFrame - 1, mapSourceMsToTimelineFrame(click.tMs)));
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

    const frame = Math.max(introFrames, Math.min(videoEndFrame - 1, mapSourceMsToTimelineFrame(scene.tMs)));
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

  const srtBlocks = v3Clips.map((clip, idx) => {
    const startTs = formatSrtTimestamp(framesToMs(clip.startFrame));
    const endTs = formatSrtTimestamp(framesToMs(clip.endFrame));
    return `${idx + 1}\n${startTs} --> ${endTs}\n${clip.text}\n`;
  });
  const captionsPath = path.join(projectOutDir, "captions.srt");
  fs.writeFileSync(captionsPath, srtBlocks.join("\n"), "utf8");

  return {
    timeline,
    timelinePath,
    captionsPath,
  };
}

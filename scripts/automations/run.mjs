// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CLI entry point for ModelScript Playwright + Multi-Track Product Video Pipeline.
 *
 * Stages:
 *   - capture:  Runs Playwright scenario -> `media/raw/capture.mp4` + `capture-events.json`
 *   - assemble: Builds `timeline.json`, `captions.srt`, `media/audio/*`, and `project.kdenlive`
 *   - render:   Renders `out/final.mp4` using Remotion
 *   - all:      Runs capture -> assemble -> render (default)
 *
 * Usage:
 *   node scripts/automations/run.mjs [video-id] [options]
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Choreographer, DEFAULT_MOUSE_STEPS } from "./lib/actions.mjs";
import {
  DEFAULT_VIEWPORT,
  REPO_ROOT,
  createRecordingContext,
  hasHardwareGpu,
  launchRecordingBrowser,
  startDocsStaticServer,
  transcodeToMp4,
} from "./lib/browser.mjs";
import { exportKdenliveProject } from "./lib/exporters/kdenlive.mjs";
import { hasFfmpeg, hasVaapiH264, startCdpRecorder } from "./lib/recorder.mjs";
import { loadScenarios, scaffoldVideoProject } from "./lib/registry.mjs";
import {
  DEFAULT_RENDER_CONCURRENCY,
  bundleRemotionProject,
  renderWithRemotion,
  startMediaServer,
} from "./lib/renderer/remotion-render.mjs";
import { assembleProject } from "./lib/timeline.mjs";

const DEFAULT_OUT_DIR = path.join(REPO_ROOT, "reports", "automations");
const REMOTION_ENTRY = path.resolve(import.meta.dirname, "remotion", "index.ts");

/**
 * Parses CLI flags and positional arguments.
 *
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {string | undefined} */
  let scenarioId;
  /** @type {string | undefined} */
  let url;
  /** @type {"light" | "dark" | "both" | undefined} */
  let theme;
  let outDir = DEFAULT_OUT_DIR;
  let list = false;
  let headed = false;
  let mp4 = false;
  /** @type {"mp4" | "webm"} */
  let format = "mp4";
  /** @type {"cdp" | "playwright"} */
  let recorder = "cdp";
  /** @type {"capture" | "assemble" | "render" | "all"} */
  let stage = "all";
  /** @type {string | undefined} */
  let newVideoId;
  /** @type {string | undefined} */
  let inputVideo;
  let noKdenlive = false;
  let noRemotion = false;
  let noTts = false;
  let studio = false;
  let fps = 30;
  /** @type {boolean | undefined} */
  let softwareGl;
  let softwareEncode = false;
  let concurrency = DEFAULT_RENDER_CONCURRENCY;
  let autoServe = true;
  let steps = DEFAULT_MOUSE_STEPS;
  let help = false;

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    } else if (arg === "--list" || arg === "-l") {
      list = true;
    } else if (arg === "--headed") {
      headed = true;
    } else if (arg === "--mp4") {
      mp4 = true;
      format = "mp4";
    } else if (arg === "--software-gl") {
      softwareGl = true;
    } else if (arg === "--software-encode") {
      softwareEncode = true;
    } else if (arg === "--no-auto-serve") {
      autoServe = false;
    } else if (arg === "--no-kdenlive") {
      noKdenlive = true;
    } else if (arg === "--no-remotion") {
      noRemotion = true;
    } else if (arg === "--no-tts") {
      noTts = true;
    } else if (arg === "--studio") {
      studio = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg.startsWith("--url=")) {
      url = arg.slice("--url=".length);
    } else if (arg.startsWith("--new=")) {
      newVideoId = arg.slice("--new=".length);
    } else if (arg.startsWith("--input-video=")) {
      inputVideo = path.resolve(arg.slice("--input-video=".length));
    } else if (arg.startsWith("--stage=")) {
      const value = arg.slice("--stage=".length);
      if (value !== "capture" && value !== "assemble" && value !== "render" && value !== "all") {
        throw new Error(`Invalid --stage="${value}". Expected "capture", "assemble", "render", or "all".`);
      }
      stage = value;
    } else if (arg.startsWith("--theme=")) {
      const value = arg.slice("--theme=".length);
      if (value !== "light" && value !== "dark" && value !== "both") {
        throw new Error(`Invalid --theme="${value}". Expected "light", "dark", or "both".`);
      }
      theme = value;
    } else if (arg.startsWith("--format=")) {
      const value = arg.slice("--format=".length);
      if (value !== "mp4" && value !== "webm") {
        throw new Error(`Invalid --format="${value}". Expected "mp4" or "webm".`);
      }
      format = value;
    } else if (arg.startsWith("--recorder=")) {
      const value = arg.slice("--recorder=".length);
      if (value !== "cdp" && value !== "playwright") {
        throw new Error(`Invalid --recorder="${value}". Expected "cdp" or "playwright".`);
      }
      recorder = value;
    } else if (arg.startsWith("--fps=")) {
      const parsed = Number.parseInt(arg.slice("--fps=".length), 10);
      if (!Number.isFinite(parsed) || parsed < 10 || parsed > 120) {
        throw new Error(`Invalid --fps="${arg}". Expected an integer between 10 and 120.`);
      }
      fps = parsed;
    } else if (arg.startsWith("--out-dir=")) {
      outDir = path.resolve(arg.slice("--out-dir=".length));
    } else if (arg.startsWith("--steps=")) {
      const parsed = Number.parseInt(arg.slice("--steps=".length), 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --steps="${arg}". Expected a positive integer.`);
      }
      steps = parsed;
    } else if (arg.startsWith("--concurrency=")) {
      const parsed = Number.parseInt(arg.slice("--concurrency=".length), 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 64) {
        throw new Error(`Invalid --concurrency="${arg}". Expected an integer between 1 and 64.`);
      }
      concurrency = parsed;
    } else if (!arg.startsWith("-") && !scenarioId) {
      scenarioId = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    scenarioId,
    url,
    theme,
    outDir,
    list,
    headed,
    mp4,
    format,
    recorder,
    stage,
    newVideoId,
    inputVideo,
    noKdenlive,
    noRemotion,
    noTts,
    studio,
    fps,
    softwareGl,
    softwareEncode,
    concurrency,
    autoServe,
    steps,
    help,
  };
}

function printHelp() {
  console.log(`ModelScript Multi-Track Product Video Runner (Playwright + Kdenlive + Remotion)

Usage:
  node scripts/automations/run.mjs [video-id] [options]

Options:
  --list, -l                         List all discovered video projects & scenarios
  --new=<video-id>                   Scaffold a new per-video project folder under scripts/automations/videos/<id>/
  --stage=capture|assemble|render|all
                                     Pipeline stage(s) to execute (default: all)
  --input-video=<path>               Use an existing .mp4 for assemble/render without re-recording
  --no-kdenlive                      Skip generating project.kdenlive during assemble
  --no-remotion                      Skip Remotion rendering during render/all
  --no-tts                           Skip neural edge-tts voiceover synthesis during assemble
  --studio                           Launch Remotion Studio for the assembled project
  --url=<url>                        Target URL for capture (defaults to scenario default or local docs dist)
  --theme=both|light|dark            Color scheme and VitePress appearance (default: both)
  --format=mp4|webm                  Output container format for CDP recorder (default: mp4)
  --fps=<n>                          Target frame rate (default: 30)
  --concurrency=<n>                  Remotion render worker concurrency (default: ${DEFAULT_RENDER_CONCURRENCY}; lower keeps laptops cool)
  --recorder=cdp|playwright          Video capture engine (default: cdp with ffmpeg, fallback to playwright)
  --out-dir=<path>                   Root directory for generated project bundles (default: reports/automations)
  --steps=<n>                        Default mouse movement steps (default: ${DEFAULT_MOUSE_STEPS})
  --headed                           Launch visible Chromium window while capturing
  --software-gl                      Force SwiftShader software WebGL instead of hardware GPU
  --software-encode                  Disable VA-API GPU H.264 capture encoding and force CPU libx264
  --mp4                              Shorthand for --format=mp4
  --no-auto-serve                    Disable automatic static server fallback for apps/docs dist
  --help, -h                         Show this help message
`);
}

/**
 * Runs the Playwright capture stage and writes `media/raw/capture.mp4` + `capture-events.json`.
 *
 * @param {{
 *   scenario: import("./lib/registry.mjs").AutomationScenario,
 *   projectOutDir: string,
 *   args: ReturnType<typeof parseArgs>,
 * }} opts
 */
async function runCaptureStage({ scenario, projectOutDir, args }) {
  let targetUrl = args.url ?? scenario.defaultUrl ?? "http://localhost:4180/";
  /** @type {{ url: string, close: () => Promise<void> } | null} */
  let staticServer = null;

  if (!args.url && args.autoServe) {
    console.log("[automations] Starting isolated local static server for built docs...");
    staticServer = await startDocsStaticServer();
    targetUrl = staticServer.url;
    console.log(`[automations] Serving docs at ${targetUrl}`);
  }

  const useCdpRecorder = args.recorder === "cdp" && hasFfmpeg();
  const theme = args.theme ?? scenario.defaultTheme ?? "light";
  const glMode = (args.softwareGl ?? !hasHardwareGpu()) ? "SwiftShader (CPU)" : "Hardware GPU";
  const encodeMode =
    !useCdpRecorder || args.format === "webm"
      ? "Software"
      : !args.softwareEncode && hasVaapiH264()
        ? "VA-API GPU (h264_vaapi)"
        : "CPU (libx264)";

  const rawDir = path.join(projectOutDir, "media", "raw");
  fs.mkdirSync(rawDir, { recursive: true });
  const cdpExt = args.format === "webm" ? "webm" : "mp4";
  const cdpOutputPath = path.join(rawDir, `capture.${cdpExt}`);
  const canonicalMp4Path = path.join(rawDir, "capture.mp4");
  const tmpVideoDir = path.join(projectOutDir, `.tmp-${scenario.id}-${Date.now()}`);

  console.log(`[automations] Capturing "${scenario.id}" (${scenario.name})`);
  console.log(
    `[automations] URL: ${targetUrl} | ${DEFAULT_VIEWPORT.width}x${DEFAULT_VIEWPORT.height}@${useCdpRecorder ? `${args.fps}fps (CDP+ffmpeg)` : "25fps (Playwright)"} | WebGL: ${glMode} | Encode: ${encodeMode} | Theme: ${theme}`,
  );

  const browser = await launchRecordingBrowser({
    headed: args.headed,
    softwareGl: args.softwareGl,
  });

  /** @type {string | null} */
  let finalRawPath = null;
  let cdpFrames = 0;
  let durationMs = 0;
  /** @type {Array<Record<string, unknown>>} */
  let recordedEvents = [];

  try {
    const context = await createRecordingContext(browser, {
      recordDir: useCdpRecorder ? undefined : tmpVideoDir,
      viewport: DEFAULT_VIEWPORT,
      theme,
      cursor: scenario.cursor,
    });
    const page = await context.newPage();
    const video = page.video();

    const cdpRecorder = useCdpRecorder
      ? await startCdpRecorder(page, {
          outputPath: cdpOutputPath,
          width: DEFAULT_VIEWPORT.width,
          height: DEFAULT_VIEWPORT.height,
          fps: args.fps,
          softwareEncode: args.softwareEncode,
        })
      : null;

    const fallbackStartMs = Date.now();
    const actor = new Choreographer(page, {
      defaultSteps: args.steps,
      clock: cdpRecorder ? () => cdpRecorder.nowMs() : () => Date.now() - fallbackStartMs,
      log: (msg) => console.log(`  [${scenario.id}] ${msg}`),
    });

    try {
      await scenario.run({
        page,
        context,
        actor,
        url: targetUrl,
        theme,
        steps: args.steps,
        log: actor.log,
      });
    } finally {
      recordedEvents = actor.getEvents();
      if (cdpRecorder) {
        const res = await cdpRecorder.stop();
        finalRawPath = res.outputPath;
        cdpFrames = res.framesReceived;
        durationMs = res.durationMs;
      }
    }

    await context.close();
    if (!useCdpRecorder && video) {
      const rawVideoPath = await video.path();
      if (rawVideoPath && fs.existsSync(rawVideoPath)) {
        const webmDest = path.join(rawDir, "capture.webm");
        fs.renameSync(rawVideoPath, webmDest);
        fs.rmSync(tmpVideoDir, { recursive: true, force: true });
        finalRawPath = webmDest;
      }
    }
  } finally {
    await browser.close();
    if (staticServer) {
      await staticServer.close();
    }
  }

  if (!finalRawPath || !fs.existsSync(finalRawPath)) {
    throw new Error("Video recording did not produce an output file.");
  }

  if (!finalRawPath.toLowerCase().endsWith(".mp4")) {
    const transcoded = await transcodeToMp4(finalRawPath);
    if (transcoded && fs.existsSync(transcoded)) {
      if (path.resolve(transcoded) !== path.resolve(canonicalMp4Path)) {
        fs.renameSync(transcoded, canonicalMp4Path);
      }
      finalRawPath = canonicalMp4Path;
    }
  }

  const eventsPath = path.join(projectOutDir, "capture-events.json");
  fs.writeFileSync(
    eventsPath,
    `${JSON.stringify(
      {
        version: 1,
        scenarioId: scenario.id,
        fps: args.fps,
        width: DEFAULT_VIEWPORT.width,
        height: DEFAULT_VIEWPORT.height,
        durationMs,
        events: recordedEvents,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const sizeMb = (fs.statSync(finalRawPath).size / (1024 * 1024)).toFixed(2);
  const frameNote = useCdpRecorder ? `, ${cdpFrames} compositor frames` : "";
  console.log(`[automations] Saved raw capture: ${path.relative(REPO_ROOT, finalRawPath)} (${sizeMb} MB${frameNote})`);
  console.log(
    `[automations] Saved capture events: ${path.relative(REPO_ROOT, eventsPath)} (${recordedEvents.length} events)`,
  );

  return { rawPath: finalRawPath, eventsPath };
}

/**
 * Launches Remotion Studio pointing at the assembled project's `timeline.json`.
 *
 * @param {Record<string, unknown>} timeline
 * @param {string} projectOutDir
 */
async function launchRemotionStudio(timeline, projectOutDir) {
  const mediaServer = await startMediaServer(projectOutDir);
  const propsPath = path.join(projectOutDir, ".remotion-studio-props.json");
  fs.writeFileSync(propsPath, JSON.stringify({ timeline, mediaBaseUrl: mediaServer.url }, null, 2), "utf8");

  console.log(`[automations] Media server listening at ${mediaServer.url}`);
  console.log(`[automations] Starting Remotion Studio for ${path.relative(REPO_ROOT, projectOutDir)}...`);

  await new Promise((resolve, reject) => {
    const child = spawn("pnpm", ["exec", "remotion", "studio", REMOTION_ENTRY, `--props=${propsPath}`], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", () => resolve());
  }).finally(async () => {
    await mediaServer.close();
  });
}

/**
 * Extracts a crisp PNG thumbnail from the rendered product video via ffmpeg.
 *
 * @param {string} videoPath
 * @param {string} outPngPath
 * @param {number} [atSec=1.8]
 */
function exportThumbnailFromVideo(videoPath, outPngPath, atSec = 1.8) {
  if (!hasFfmpeg() || !fs.existsSync(videoPath)) return false;
  fs.mkdirSync(path.dirname(outPngPath), { recursive: true });
  const res = spawnSync(
    "ffmpeg",
    ["-y", "-ss", String(atSec), "-i", videoPath, "-frames:v", "1", "-q:v", "2", outPngPath],
    { encoding: "utf8" },
  );
  return res.status === 0 && fs.existsSync(outPngPath);
}

/**
 * Copies cached `vo-*.wav` + `.sha256` stems between theme variants so multi-theme runs
 * synthesize TTS only once and share identical narration timing across dark and light outputs.
 *
 * @param {string} srcVariantDir
 * @param {string} destVariantDir
 */
function seedCachedVoiceovers(srcVariantDir, destVariantDir) {
  const srcAudio = path.join(srcVariantDir, "media", "audio");
  if (!fs.existsSync(srcAudio)) return;
  const destAudio = path.join(destVariantDir, "media", "audio");
  fs.mkdirSync(destAudio, { recursive: true });
  for (const file of fs.readdirSync(srcAudio)) {
    if (!file.startsWith("vo-")) continue;
    const destPath = path.join(destAudio, file);
    if (!fs.existsSync(destPath)) {
      fs.copyFileSync(path.join(srcAudio, file), destPath);
    }
  }
}

/**
 * Runs the assemble stage for a single theme variant and returns its canonical timeline.
 *
 * @param {{
 *   scenario: import("./lib/registry.mjs").AutomationScenario,
 *   args: ReturnType<typeof parseArgs>,
 *   theme: "light" | "dark",
 *   variantOutDir: string,
 * }} opts
 */
async function runAssembleStage({ scenario, args, theme, variantOutDir }) {
  fs.mkdirSync(variantOutDir, { recursive: true });
  const shouldAssemble = args.stage === "assemble" || args.stage === "all";
  const shouldRender = args.stage === "render" || args.stage === "all";
  const timelinePath = path.join(variantOutDir, "timeline.json");
  /** @type {Record<string, unknown> | null} */
  let timeline = null;

  if (shouldAssemble || (shouldRender && (!fs.existsSync(timelinePath) || Boolean(args.inputVideo)))) {
    console.log(
      `[automations] [${theme}] Assembling multi-track project in ${path.relative(REPO_ROOT, variantOutDir)}...`,
    );
    const assembled = await assembleProject({
      scenario,
      projectOutDir: variantOutDir,
      inputVideoPath: args.inputVideo,
      fps: args.fps,
      noTts: args.noTts,
      theme,
    });
    timeline = assembled.timeline;
    console.log(`[automations] [${theme}] Wrote timeline: ${path.relative(REPO_ROOT, assembled.timelinePath)}`);
    console.log(`[automations] [${theme}] Wrote captions: ${path.relative(REPO_ROOT, assembled.captionsPath)}`);

    if (!args.noKdenlive) {
      const kdenlivePath = exportKdenliveProject(timeline, variantOutDir);
      console.log(`[automations] [${theme}] Wrote Kdenlive project: ${path.relative(REPO_ROOT, kdenlivePath)}`);
    }
  } else if (fs.existsSync(timelinePath)) {
    timeline = JSON.parse(fs.readFileSync(timelinePath, "utf8"));
  }

  return { timeline, timelinePath };
}

/**
 * Runs the Remotion render + thumbnail export stage for a single theme variant.
 *
 * @param {{
 *   scenario: import("./lib/registry.mjs").AutomationScenario,
 *   args: ReturnType<typeof parseArgs>,
 *   theme: "light" | "dark",
 *   variantOutDir: string,
 *   timeline: Record<string, unknown> | null,
 *   timelinePath: string,
 *   serveUrl?: string,
 * }} opts
 */
async function runRenderStage({ scenario, args, theme, variantOutDir, timeline, timelinePath, serveUrl }) {
  if (args.studio) {
    if (!timeline) {
      throw new Error(`No timeline.json found at ${timelinePath}. Run --stage=assemble first.`);
    }
    await launchRemotionStudio(timeline, variantOutDir);
    return { finalPath: null, thumbnailPath: null };
  }

  const shouldRender = args.stage === "render" || args.stage === "all";
  /** @type {string | null} */
  let finalPath = null;
  /** @type {string | null} */
  let thumbnailPath = null;

  if (shouldRender && !args.noRemotion) {
    if (!timeline) {
      throw new Error(`No timeline.json found at ${timelinePath}. Run --stage=assemble first.`);
    }
    console.log(`[automations] [${theme}] Rendering final MP4 with Remotion (concurrency=${args.concurrency})...`);
    finalPath = await renderWithRemotion({
      timeline,
      projectOutDir: variantOutDir,
      serveUrl,
      concurrency: args.concurrency,
      onProgress: (pct) => console.log(`  [${scenario.id}:${theme}] Remotion render: ${pct}%`),
    });
    const sizeMb = (fs.statSync(finalPath).size / (1024 * 1024)).toFixed(2);
    console.log(
      `[automations] [${theme}] Rendered final product video: ${path.relative(REPO_ROOT, finalPath)} (${sizeMb} MB)`,
    );

    const candidateThumb = path.join(path.dirname(finalPath), "thumbnail.png");
    if (exportThumbnailFromVideo(finalPath, candidateThumb, 1.8)) {
      thumbnailPath = candidateThumb;
      console.log(`[automations] [${theme}] Exported video thumbnail: ${path.relative(REPO_ROOT, candidateThumb)}`);
    }
  }

  return { finalPath, thumbnailPath };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (args.newVideoId) {
    const createdDir = scaffoldVideoProject(args.newVideoId);
    console.log(`[automations] Scaffolded video project: ${path.relative(REPO_ROOT, createdDir)}`);
    console.log(`  - ${path.relative(REPO_ROOT, path.join(createdDir, "scenario.mjs"))}`);
    console.log(`  - ${path.relative(REPO_ROOT, path.join(createdDir, "storyboard.json"))}`);
    console.log(`  - ${path.relative(REPO_ROOT, path.join(createdDir, "assets"))}`);
    return;
  }

  const scenarios = await loadScenarios();
  if (args.list) {
    console.log("Available automation video projects & scenarios:\n");
    for (const scenario of scenarios.values()) {
      const kind = scenario.projectDir ? "project" : "legacy";
      console.log(`  ${scenario.id.padEnd(24)} [${kind}] ${scenario.name}`);
      if (scenario.description) {
        console.log(`  ${"".padEnd(24)} ${scenario.description}`);
      }
    }
    return;
  }

  const targetId = args.scenarioId ?? [...scenarios.keys()][0];
  if (!targetId) {
    throw new Error("No automation scenarios found. Scaffold one with: pnpm run automate -- --new=<video-id>");
  }
  const scenario = scenarios.get(targetId);
  if (!scenario) {
    const available = [...scenarios.keys()].join(", ") || "(none)";
    throw new Error(`Unknown scenario "${targetId}". Available scenarios: ${available}`);
  }

  const projectOutDir = path.join(args.outDir, scenario.id);
  fs.mkdirSync(projectOutDir, { recursive: true });
  const sharedOutDir = path.join(projectOutDir, "out");
  fs.mkdirSync(sharedOutDir, { recursive: true });

  const requestedThemes = args.studio
    ? [args.theme === "light" ? "light" : "dark"]
    : !args.theme || args.theme === "both"
      ? ["dark", "light"]
      : [args.theme];

  const variantPlans = requestedThemes.map((theme) => {
    const useRootForSingle = requestedThemes.length === 1 && args.studio;
    const variantOutDir = useRootForSingle ? projectOutDir : path.join(projectOutDir, "variants", theme);
    fs.mkdirSync(variantOutDir, { recursive: true });
    return { theme, variantOutDir };
  });

  // Phase 1: Run ALL real-time captures first while the machine is cool (before heavy Remotion renders).
  const shouldCapture = args.stage === "capture" || (args.stage === "all" && !args.inputVideo);
  if (shouldCapture) {
    for (const plan of variantPlans) {
      await runCaptureStage({
        scenario,
        projectOutDir: plan.variantOutDir,
        args: { ...args, theme: plan.theme },
      });
    }
  }

  // Phase 2: Assemble ALL timelines, sharing synthesized TTS stems across themes.
  /** @type {Array<{ theme: "light" | "dark", variantOutDir: string, timeline: Record<string, unknown> | null, timelinePath: string }>} */
  const assembledPlans = [];
  for (let i = 0; i < variantPlans.length; i++) {
    const plan = variantPlans[i];
    if (i > 0) {
      seedCachedVoiceovers(variantPlans[0].variantOutDir, plan.variantOutDir);
    }
    const { timeline, timelinePath } = await runAssembleStage({
      scenario,
      args,
      theme: plan.theme,
      variantOutDir: plan.variantOutDir,
    });
    assembledPlans.push({ ...plan, timeline, timelinePath });
  }

  // Phase 3: Render ALL Remotion outputs offline at thermal-friendly concurrency (bundling once).
  const needsRemotionRender = !args.studio && !args.noRemotion && (args.stage === "render" || args.stage === "all");
  const sharedServeUrl = needsRemotionRender ? await bundleRemotionProject() : undefined;

  for (const plan of assembledPlans) {
    const { finalPath, thumbnailPath } = await runRenderStage({
      scenario,
      args,
      theme: plan.theme,
      variantOutDir: plan.variantOutDir,
      timeline: plan.timeline,
      timelinePath: plan.timelinePath,
      serveUrl: sharedServeUrl,
    });

    if (finalPath && fs.existsSync(finalPath)) {
      const themedFinalDest = path.join(sharedOutDir, `final-${plan.theme}.mp4`);
      fs.copyFileSync(finalPath, themedFinalDest);
      if (plan.theme === "dark" || requestedThemes.length === 1) {
        fs.copyFileSync(finalPath, path.join(sharedOutDir, "final.mp4"));
      }
    }
    if (thumbnailPath && fs.existsSync(thumbnailPath)) {
      const themedThumbDest = path.join(sharedOutDir, `thumbnail-${plan.theme}.png`);
      fs.copyFileSync(thumbnailPath, themedThumbDest);
      if (plan.theme === "dark" || requestedThemes.length === 1) {
        fs.copyFileSync(thumbnailPath, path.join(sharedOutDir, "thumbnail.png"));
      }
    }
  }
}

main().catch((err) => {
  console.error(`[automations] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});

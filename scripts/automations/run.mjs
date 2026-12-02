// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CLI entry point for ModelScript Playwright video recording automations.
 *
 * Uses a 60fps CDP `Page.startScreencast` -> `ffmpeg` pipeline by default for
 * smooth 1920x1080 recordings, automatically falling back to Playwright's
 * built-in `recordVideo` when `ffmpeg` is unavailable.
 *
 * Usage:
 *   node scripts/automations/run.mjs [scenario-id] [options]
 *
 * Examples:
 *   node scripts/automations/run.mjs --list
 *   node scripts/automations/run.mjs landing-robotic-arm
 *   node scripts/automations/run.mjs landing-robotic-arm --url=http://localhost:4180/ --theme=dark --fps=60
 */

import fs from "node:fs";
import path from "node:path";
import { Choreographer, DEFAULT_MOUSE_STEPS } from "./lib/actions.mjs";
import {
  DEFAULT_VIEWPORT,
  REPO_ROOT,
  createRecordingContext,
  hasHardwareGpu,
  isUrlReachable,
  launchRecordingBrowser,
  startDocsStaticServer,
  transcodeToMp4,
} from "./lib/browser.mjs";
import { hasFfmpeg, startCdpRecorder } from "./lib/recorder.mjs";
import { loadScenarios } from "./lib/registry.mjs";

const DEFAULT_OUT_DIR = path.join(REPO_ROOT, "reports", "automations");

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
  /** @type {"light" | "dark" | undefined} */
  let theme;
  let outDir = DEFAULT_OUT_DIR;
  let list = false;
  let headed = false;
  let mp4 = false;
  /** @type {"mp4" | "webm"} */
  let format = "mp4";
  /** @type {"cdp" | "playwright"} */
  let recorder = "cdp";
  let fps = 60;
  /** @type {boolean | undefined} */
  let softwareGl;
  let autoServe = true;
  let steps = DEFAULT_MOUSE_STEPS;
  let help = false;

  for (const arg of argv) {
    if (arg === "--list" || arg === "-l") {
      list = true;
    } else if (arg === "--headed") {
      headed = true;
    } else if (arg === "--mp4") {
      mp4 = true;
      format = "mp4";
    } else if (arg === "--software-gl") {
      softwareGl = true;
    } else if (arg === "--no-auto-serve") {
      autoServe = false;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg.startsWith("--url=")) {
      url = arg.slice("--url=".length);
    } else if (arg.startsWith("--theme=")) {
      const value = arg.slice("--theme=".length);
      if (value !== "light" && value !== "dark") {
        throw new Error(`Invalid --theme="${value}". Expected "light" or "dark".`);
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
    fps,
    softwareGl,
    autoServe,
    steps,
    help,
  };
}

function printHelp() {
  console.log(`ModelScript Playwright Automation Runner (1920x1080 video recording)

Usage:
  node scripts/automations/run.mjs [scenario-id] [options]

Options:
  --list, -l                  List all discovered automation scenarios
  --url=<url>                 Target URL (defaults to scenario default or local built docs preview)
  --theme=light|dark          Color scheme and VitePress appearance (default: scenario default or light)
  --format=mp4|webm           Output container format for CDP recorder (default: mp4)
  --fps=<n>                   Target frame rate for CDP recorder (default: 60)
  --recorder=cdp|playwright   Video capture engine (default: cdp with ffmpeg, fallback to playwright)
  --out-dir=<path>            Output directory for recordings (default: reports/automations)
  --steps=<n>                 Default mouse movement steps (default: ${DEFAULT_MOUSE_STEPS})
  --headed                    Launch visible Chromium window while recording
  --software-gl               Force SwiftShader software WebGL instead of hardware GPU
  --mp4                       Shorthand for --format=mp4 (or transcode in playwright recorder mode)
  --no-auto-serve             Disable automatic static server fallback for apps/docs dist
  --help, -h                  Show this help message
`);
}

function formatTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const scenarios = await loadScenarios();
  if (args.list) {
    console.log("Available automation scenarios:\n");
    for (const scenario of scenarios.values()) {
      console.log(`  ${scenario.id.padEnd(24)} ${scenario.name}`);
      if (scenario.description) {
        console.log(`  ${"".padEnd(24)} ${scenario.description}`);
      }
    }
    return;
  }

  const targetId = args.scenarioId ?? "landing-robotic-arm";
  const scenario = scenarios.get(targetId);
  if (!scenario) {
    const available = [...scenarios.keys()].join(", ") || "(none)";
    throw new Error(`Unknown scenario "${targetId}". Available scenarios: ${available}`);
  }

  let targetUrl = args.url ?? scenario.defaultUrl ?? "http://localhost:4180/";
  /** @type {{ url: string, close: () => Promise<void> } | null} */
  let staticServer = null;

  if (!args.url && args.autoServe) {
    const reachable = await isUrlReachable(targetUrl);
    if (!reachable) {
      console.log(`[automations] ${targetUrl} is not running — starting local static server for built docs...`);
      staticServer = await startDocsStaticServer();
      targetUrl = staticServer.url;
      console.log(`[automations] Serving docs at ${targetUrl}`);
    }
  }

  const useCdpRecorder = args.recorder === "cdp" && hasFfmpeg();
  const theme = args.theme ?? scenario.defaultTheme ?? "light";
  const glMode = (args.softwareGl ?? !hasHardwareGpu()) ? "SwiftShader (CPU)" : "Hardware GPU";
  const stamp = formatTimestamp();
  fs.mkdirSync(args.outDir, { recursive: true });

  console.log(`[automations] Running "${scenario.id}" (${scenario.name})`);
  console.log(
    `[automations] URL: ${targetUrl} | ${DEFAULT_VIEWPORT.width}x${DEFAULT_VIEWPORT.height}@${useCdpRecorder ? `${args.fps}fps (CDP+ffmpeg)` : "25fps (Playwright)"} | WebGL: ${glMode} | Theme: ${theme} | Steps: ${args.steps}`,
  );

  const browser = await launchRecordingBrowser({
    headed: args.headed,
    softwareGl: args.softwareGl,
  });

  const tmpVideoDir = path.join(args.outDir, `.tmp-${scenario.id}-${Date.now()}`);
  const cdpOutputPath = path.join(args.outDir, `${scenario.id}-${stamp}.${args.format}`);
  /** @type {string | null} */
  let finalOutputPath = null;
  let cdpFrames = 0;

  try {
    const context = await createRecordingContext(browser, {
      recordDir: useCdpRecorder ? undefined : tmpVideoDir,
      viewport: DEFAULT_VIEWPORT,
      theme,
      cursor: scenario.cursor,
    });
    const page = await context.newPage();
    const video = page.video();
    const actor = new Choreographer(page, {
      defaultSteps: args.steps,
      log: (msg) => console.log(`  [${scenario.id}] ${msg}`),
    });

    const cdpRecorder = useCdpRecorder
      ? await startCdpRecorder(page, {
          outputPath: cdpOutputPath,
          width: DEFAULT_VIEWPORT.width,
          height: DEFAULT_VIEWPORT.height,
          fps: args.fps,
        })
      : null;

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
      if (cdpRecorder) {
        const res = await cdpRecorder.stop();
        finalOutputPath = res.outputPath;
        cdpFrames = res.framesReceived;
      }
    }

    await context.close();
    if (!useCdpRecorder && video) {
      const rawVideoPath = await video.path();
      if (rawVideoPath && fs.existsSync(rawVideoPath)) {
        finalOutputPath = path.join(args.outDir, `${scenario.id}-${stamp}.webm`);
        fs.renameSync(rawVideoPath, finalOutputPath);
        fs.rmSync(tmpVideoDir, { recursive: true, force: true });
      }
    }
  } finally {
    await browser.close();
    if (staticServer) {
      await staticServer.close();
    }
  }

  if (!finalOutputPath || !fs.existsSync(finalOutputPath)) {
    throw new Error("Video recording did not produce an output file.");
  }

  const sizeMb = (fs.statSync(finalOutputPath).size / (1024 * 1024)).toFixed(2);
  const frameNote = useCdpRecorder ? `, ${cdpFrames} compositor frames captured` : "";
  console.log(
    `[automations] Saved 1920x1080 recording: ${path.relative(REPO_ROOT, finalOutputPath)} (${sizeMb} MB${frameNote})`,
  );

  if (!useCdpRecorder && args.mp4) {
    const mp4Path = await transcodeToMp4(finalOutputPath);
    if (mp4Path) {
      const mp4SizeMb = (fs.statSync(mp4Path).size / (1024 * 1024)).toFixed(2);
      console.log(`[automations] Transcoded MP4: ${path.relative(REPO_ROOT, mp4Path)} (${mp4SizeMb} MB)`);
    } else {
      console.warn("[automations] ffmpeg transcode skipped or failed; .webm recording is preserved.");
    }
  }
}

main().catch((err) => {
  console.error(`[automations] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Extensible video project & scenario registry that auto-discovers:
 *   1. Per-video project folders under `scripts/automations/videos/<id>/scenario.mjs`
 *      (with optional `storyboard.json` and `assets/`).
 *   2. Legacy flat scenario modules under `scripts/automations/scenarios/*.mjs`.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SCENARIOS_DIR = path.resolve(import.meta.dirname, "../scenarios");
export const VIDEOS_DIR = path.resolve(import.meta.dirname, "../videos");

/**
 * @typedef {Object} AutomationRunContext
 * @property {import("playwright").Page} page
 * @property {import("playwright").BrowserContext} context
 * @property {import("./actions.mjs").Choreographer} actor
 * @property {string} url
 * @property {"light" | "dark"} theme
 * @property {number} steps
 * @property {(message: string) => void} log
 */

/**
 * @typedef {Object} AutomationScenario
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {string} [defaultUrl]
 * @property {"light" | "dark"} [defaultTheme]
 * @property {import("./cursor-overlay.mjs").CursorOverlayOptions} [cursor]
 * @property {string} [projectDir]
 * @property {string} [storyboardPath]
 * @property {string} [assetsDir]
 * @property {(ctx: AutomationRunContext) => Promise<void>} run
 */

/**
 * Registers a loaded scenario module into the registry map.
 *
 * @param {Map<string, AutomationScenario>} registry
 * @param {string} modulePath
 * @param {{ projectDir?: string }} [meta]
 */
async function registerScenarioModule(registry, modulePath, meta = {}) {
  const mod = await import(pathToFileURL(modulePath).href);
  const scenario = mod.default;
  if (!scenario || typeof scenario.id !== "string" || typeof scenario.run !== "function") {
    throw new Error(`Invalid automation scenario in ${modulePath}: expected default export with { id, run }.`);
  }
  if (registry.has(scenario.id)) {
    throw new Error(`Duplicate automation scenario id "${scenario.id}" in ${modulePath}.`);
  }

  /** @type {AutomationScenario} */
  const enriched = { ...scenario };
  if (meta.projectDir) {
    enriched.projectDir = meta.projectDir;
    const storyboardCandidate = path.join(meta.projectDir, "storyboard.json");
    if (fs.existsSync(storyboardCandidate)) {
      enriched.storyboardPath = storyboardCandidate;
    }
    const assetsCandidate = path.join(meta.projectDir, "assets");
    if (fs.existsSync(assetsCandidate) && fs.statSync(assetsCandidate).isDirectory()) {
      enriched.assetsDir = assetsCandidate;
    }
  }

  registry.set(enriched.id, enriched);
}

/**
 * Loads all video projects from `scripts/automations/videos/<id>/scenario.mjs`
 * and legacy scenarios from `scripts/automations/scenarios/*.mjs`.
 *
 * @returns {Promise<Map<string, AutomationScenario>>}
 */
export async function loadScenarios() {
  /** @type {Map<string, AutomationScenario>} */
  const registry = new Map();

  if (fs.existsSync(VIDEOS_DIR)) {
    const dirs = fs
      .readdirSync(VIDEOS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !entry.name.startsWith("_"))
      .map((entry) => entry.name)
      .sort();

    for (const dirName of dirs) {
      const projectDir = path.join(VIDEOS_DIR, dirName);
      const scenarioPath = path.join(projectDir, "scenario.mjs");
      if (fs.existsSync(scenarioPath)) {
        await registerScenarioModule(registry, scenarioPath, { projectDir });
      }
    }
  }

  if (fs.existsSync(SCENARIOS_DIR)) {
    const files = fs
      .readdirSync(SCENARIOS_DIR)
      .filter((file) => file.endsWith(".mjs") && !file.startsWith("_"))
      .sort();

    for (const file of files) {
      await registerScenarioModule(registry, path.join(SCENARIOS_DIR, file));
    }
  }

  return registry;
}

/**
 * Scaffolds a new per-video project folder under `scripts/automations/videos/<id>/`.
 *
 * @param {string} id
 * @returns {string} Path to the created project directory
 */
export function scaffoldVideoProject(id) {
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(id)) {
    throw new Error(`Invalid video id "${id}". Use lowercase letters, digits, hyphens, or underscores.`);
  }
  const projectDir = path.join(VIDEOS_DIR, id);
  if (fs.existsSync(projectDir)) {
    throw new Error(`Video project folder already exists: ${projectDir}`);
  }

  const assetsDir = path.join(projectDir, "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(assetsDir, ".gitkeep"), "");

  const title = id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");

  const scenarioSource = `// SPDX-License-Identifier: AGPL-3.0-or-later

/** @type {import("../../lib/registry.mjs").AutomationScenario} */
export default {
  id: "${id}",
  name: "${title}",
  description: "Product video automation scenario for ${title}.",
  defaultUrl: "http://localhost:4180/",
  defaultTheme: "light",

  async run({ page, actor, url }) {
    actor.scene("intro-shot", {
      label: "Opening View",
      narration: "Explore ${title} directly in the browser.",
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await actor.primeCursor(960, 240);
    await actor.pause(1500);

    actor.scene("main-action", {
      label: "Key Workflow",
      narration: "Run the workflow with live visual feedback.",
    });
    await actor.pause(2000);
  },
};
`;

  const storyboard = {
    title,
    subtitle: "Product Demo",
    theme: "dark",
    intro: {
      durationMs: 2200,
      headline: title,
      subheadline: "Browser-Native Engineering & Simulation",
    },
    outro: {
      durationMs: 2400,
      headline: "Try ModelScript",
      cta: "modelscript.org",
    },
    speedRampWaits: {
      enabled: true,
      minWaitMs: 1200,
      rate: 2.5,
    },
    audio: {
      clickSfx: true,
      clickVolume: 0.45,
      musicVolume: 0.14,
      musicDuckVolume: 0.04,
    },
    scenes: {
      "intro-shot": {
        callout: {
          title,
          subtitle: "Interactive Workspace",
          position: "top-left",
        },
        caption: "Explore ${title} directly in the browser.",
        zoom: {
          scale: 1.0,
          focus: "center",
        },
      },
      "main-action": {
        callout: {
          title: "Live Execution",
          subtitle: "Instant Results",
          position: "top-left",
        },
        caption: "Run the workflow with live visual feedback.",
        zoom: {
          scale: 1.12,
          focus: "lastClick",
        },
      },
    },
  };

  fs.writeFileSync(path.join(projectDir, "scenario.mjs"), scenarioSource, "utf8");
  fs.writeFileSync(path.join(projectDir, "storyboard.json"), `${JSON.stringify(storyboard, null, 2)}\n`, "utf8");

  return projectDir;
}

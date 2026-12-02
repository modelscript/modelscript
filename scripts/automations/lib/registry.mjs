// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Extensible scenario registry that auto-discovers automation modules under
 * `scripts/automations/scenarios/*.mjs`.
 *
 * To add a new automation, create a file in `scenarios/` that exports a default
 * object matching `AutomationScenario`:
 *
 *   export default {
 *     id: "my-demo",
 *     name: "My Demo Recording",
 *     description: "Short description of what this scenario records.",
 *     defaultUrl: "http://localhost:4180/",
 *     async run(ctx) { ... },
 *   };
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SCENARIOS_DIR = path.resolve(import.meta.dirname, "../scenarios");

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
 * @property {(ctx: AutomationRunContext) => Promise<void>} run
 */

/**
 * Loads all scenario modules from `scripts/automations/scenarios/*.mjs`.
 *
 * @returns {Promise<Map<string, AutomationScenario>>}
 */
export async function loadScenarios() {
  /** @type {Map<string, AutomationScenario>} */
  const registry = new Map();
  if (!fs.existsSync(SCENARIOS_DIR)) return registry;

  const files = fs
    .readdirSync(SCENARIOS_DIR)
    .filter((file) => file.endsWith(".mjs") && !file.startsWith("_"))
    .sort();

  for (const file of files) {
    const fullPath = path.join(SCENARIOS_DIR, file);
    const mod = await import(pathToFileURL(fullPath).href);
    const scenario = mod.default;
    if (!scenario || typeof scenario.id !== "string" || typeof scenario.run !== "function") {
      throw new Error(`Invalid automation scenario in ${file}: expected default export with { id, run }.`);
    }
    if (registry.has(scenario.id)) {
      throw new Error(`Duplicate automation scenario id "${scenario.id}" in ${file}.`);
    }
    registry.set(scenario.id, scenario);
  }

  return registry;
}

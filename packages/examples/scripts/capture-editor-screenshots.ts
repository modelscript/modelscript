// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Captures light-mode screenshots of the ModelScript web landing-page editor
 * (`http://localhost:3000/editor`) using Playwright.
 *
 * Prerequisites:
 *   pnpm --filter @modelscript/web run dev   (listening on port 3000)
 *
 * Usage:
 *   npx tsx packages/examples/scripts/capture-editor-screenshots.ts
 */

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const examplesDir = path.resolve(__dirname, "..");

const BASE_URL = process.env.EDITOR_BASE_URL ?? "http://localhost:3000";

async function waitForEditorReady(page: Page) {
  await page.waitForFunction(
    () => {
      const txt = document.body.innerText || "";
      const stillLoading =
        txt.includes("Initializing modeling & simulation engine") ||
        txt.includes("Rendering diagram...") ||
        txt.includes("Loading ModelScript");
      const hasMonaco = document.querySelector(".monaco-editor") !== null;
      return !stillLoading && hasMonaco;
    },
    { timeout: 35000 },
  );
  await page.waitForTimeout(2500);
}

async function setSimInputByLabel(page: Page, labelText: string, value: string) {
  const label = page.getByText(labelText, { exact: true }).first();
  if (await label.isVisible({ timeout: 2000 }).catch(() => false)) {
    const input = label.locator("xpath=ancestor::div[.//input][1]//input").first();
    if (await input.isVisible({ timeout: 1000 }).catch(() => false)) {
      await input.click({ clickCount: 3 });
      await input.fill(value);
      await input.press("Enter");
      await input.blur();
      console.log(`  Set ${labelText} = ${value}`);
      return true;
    }
  }
  console.warn(`  Could not find input for ${labelText}`);
  return false;
}

async function capturePscad(page: Page) {
  const url = `${BASE_URL}/editor?template=pscad-04-ieee2800-gfm-inverter&theme=light`;
  console.log(`\nCapturing PSCAD IEEE 2800 GFM Inverter (Light Mode): ${url}`);

  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("ms-theme", "light");
    } catch {
      // ignore
    }
  });

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await waitForEditorReady(page);

  // Switch to Simulation tab, set Stop Time = 0.05 s (3 cycles of 60 Hz) and Interval = 0.0002 s (5 kHz)
  const simTab = page.getByRole("button", { name: /^Simulation$/i }).first();
  if (await simTab.isVisible({ timeout: 2000 }).catch(() => false)) {
    await simTab.click();
    await page.waitForTimeout(800);
  }
  await setSimInputByLabel(page, "Stop Time", "0.05");
  await setSimInputByLabel(page, "Interval", "0.0002");
  await page.waitForTimeout(300);

  const simBtn = page.getByRole("button", { name: /^Simulate$/i }).first();
  console.log("  Clicking Simulate button...");
  await simBtn.click();
  await page.waitForTimeout(6000);

  const simOut = path.join(examplesDir, "emt-screening-pack/reports/editor-pscad-ieee2800-sim-light.png");
  await page.screenshot({ path: simOut, type: "png", fullPage: false });
  console.log(`  Saved: ${path.relative(examplesDir, simOut)}`);

  // Now switch back to Diagram tab (now with clean 'No problems' status!) and capture schematic
  const diagTab = page.getByRole("button", { name: /^Diagram$/i }).first();
  if (await diagTab.isVisible({ timeout: 2000 }).catch(() => false)) {
    await diagTab.click();
    await page.waitForTimeout(2000);
  }
  const diagOut = path.join(examplesDir, "emt-screening-pack/reports/editor-pscad-ieee2800-diagram-light.png");
  await page.screenshot({ path: diagOut, type: "png", fullPage: false });
  console.log(`  Saved: ${path.relative(examplesDir, diagOut)}`);
}

async function capturePsse(page: Page) {
  const url = `${BASE_URL}/editor?template=psse-03-ieee9-dynamics&theme=light`;
  console.log(`\nCapturing PSS/E WSCC IEEE 9-Bus Dynamics (Light Mode): ${url}`);

  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("ms-theme", "light");
    } catch {
      // ignore
    }
  });

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await waitForEditorReady(page);

  const runBtn = page.getByRole("button", { name: /^Run$/i }).first();
  console.log("  Clicking Run button...");
  await runBtn.click();
  await page.waitForTimeout(6000);

  const outPath = path.join(examplesDir, "openipsl-parity/reports/editor-psse-ieee9-light.png");
  await page.screenshot({ path: outPath, type: "png", fullPage: false });
  console.log(`  Saved: ${path.relative(examplesDir, outPath)}`);
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      colorScheme: "light",
    });

    const p1 = await context.newPage();
    await capturePscad(p1);
    await p1.close();

    const p2 = await context.newPage();
    await capturePsse(p2);
    await p2.close();
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

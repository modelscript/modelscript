// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Captures light and dark posters of the homepage polyglot workbench for compact viewports
 * (`HomeSandboxStage.vue`), writing WebP files to `docs/public/assets/home/`.
 *
 * Usage (against a running `vitepress preview` / production build):
 *   pnpm exec tsx scripts/capture-sandbox-poster.ts --url=http://localhost:4180/
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";

const docsRoot = path.resolve(import.meta.dirname, "..");
const outDir = path.join(docsRoot, "docs", "public", "assets", "home");
const urlArg = process.argv.find((a) => a.startsWith("--url="));
const baseUrl = urlArg ? urlArg.slice("--url=".length) : "http://localhost:4180/";

const WIDTH = 1200;
const HEIGHT = 760;

function findFallbackExecutable(): string | undefined {
  const cacheRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(cacheRoot)) {
    const dirs = fs.readdirSync(cacheRoot).sort().reverse();
    for (const dir of dirs) {
      if (dir.startsWith("chromium_headless_shell-")) {
        const candidate = path.join(cacheRoot, dir, "chrome-headless-shell-linux64", "chrome-headless-shell");
        if (fs.existsSync(candidate)) return candidate;
      }
      if (dir.startsWith("chromium-")) {
        const candidate = path.join(cacheRoot, dir, "chrome-linux64", "chrome");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  for (const sysBin of ["/usr/bin/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium-browser"]) {
    if (fs.existsSync(sysBin)) return sysBin;
  }
  return undefined;
}

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (err) {
    const executablePath = findFallbackExecutable();
    if (!executablePath) throw err;
    return await chromium.launch({ executablePath });
  }
}

async function capture(theme: "light" | "dark"): Promise<void> {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
      colorScheme: theme,
    });
    await context.addInitScript((t) => {
      localStorage.setItem("vitepress-theme-appearance", t);
    }, theme);
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    const card = page.locator(".sandbox-card--hero").first();
    await card.waitFor({ state: "visible", timeout: 60_000 });
    // Let the editor, diagram layout, and LSP verification settle.
    await page.waitForSelector(".sb-toolbar", { timeout: 60_000 });
    await page.waitForTimeout(6000);
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    if (!box) throw new Error("Workbench card not found");
    const png = await page.screenshot({
      clip: { x: box.x, y: box.y, width: box.width, height: Math.min(box.height, (box.width * HEIGHT) / WIDTH) },
      type: "png",
    });
    // Encode to WebP in the browser (no native image dependencies needed).
    const webpBase64 = await page.evaluate(
      async ({ data, w, h }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d")!;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, 0, 0, w, h);
        return canvas.toDataURL("image/webp", 0.86).split(",")[1];
      },
      { data: png.toString("base64"), w: WIDTH, h: HEIGHT },
    );
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, `sandbox-poster-${theme}.webp`);
    fs.writeFileSync(outFile, Buffer.from(webpBase64, "base64"));
    console.log(`✓ ${path.relative(docsRoot, outFile)} (${(fs.statSync(outFile).size / 1024).toFixed(0)} KB)`);
  } finally {
    await browser.close();
  }
}

await capture("light");
await capture("dark");

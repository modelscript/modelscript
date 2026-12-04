// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Launch-post asset pipeline for the ModelScript blog:
 *
 *   1. In-browser benchmarks of the landing-page polyglot workbench for the two blog demos
 *      (Modelica `RoboticArmMultiBody.mo` and PSS/E `SyriaGrid400kV.raw`): cold WASM boot +
 *      full Tier 1–3 verification, live Tier 1–2 latency, and warm full re-verification.
 *   2. Light/dark poster thumbnails for the blog's click-to-activate live editors
 *      (robot arm in the 3D view, Syrian grid in the geographic single-line diagram).
 *
 * Usage (against a running `vitepress preview` or static server of `docs/.vitepress/dist`):
 *   pnpm exec tsx scripts/blog-launch-assets.ts --url=http://127.0.0.1:4180 [--bench] [--posters]
 *     [--cold-runs=3] [--warm-runs=5]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";

const docsRoot = path.resolve(import.meta.dirname, "..");
const POST_SLUG = "2026-12-04-introducing-modelscript";
const posterOutDir = path.join(docsRoot, "docs", "public", "blog", "assets", POST_SLUG);
const benchOutFile = path.join(docsRoot, ".cache", "blog-bench", "browser-bench.json");

const WIDTH = 1200;
const HEIGHT = 760;

type DemoId = "robot-arm" | "syria-grid";

interface DemoSpec {
  id: DemoId;
  slug: string;
  filename: string;
  view: "3D" | "Diagram";
}

const DEMOS: DemoSpec[] = [
  { id: "robot-arm", slug: "", filename: "RoboticArmMultiBody", view: "3D" },
  { id: "syria-grid", slug: "psse", filename: "SyriaGrid400kV", view: "Diagram" },
];

function parseArg(prefix: string, fallback = ""): string {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length).trim() : fallback;
}

function findFallbackExecutable(): string | undefined {
  const cacheRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(cacheRoot)) {
    for (const dir of fs.readdirSync(cacheRoot).sort().reverse()) {
      if (dir.startsWith("chromium-")) {
        const candidate = path.join(cacheRoot, dir, "chrome-linux64", "chrome");
        if (fs.existsSync(candidate)) return candidate;
      }
      if (dir.startsWith("chromium_headless_shell-")) {
        const candidate = path.join(cacheRoot, dir, "chrome-headless-shell-linux64", "chrome-headless-shell");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

async function launchBrowser(): Promise<Browser> {
  const args = ["--enable-unsafe-webgpu", "--enable-webgl", "--ignore-gpu-blocklist"];
  try {
    return await chromium.launch({ headless: true, args });
  } catch (err) {
    const executablePath = findFallbackExecutable();
    if (!executablePath) throw err;
    return await chromium.launch({ headless: true, executablePath, args });
  }
}

async function waitForVerified(page: Page, timeout = 120_000): Promise<void> {
  await page.waitForFunction(
    () => {
      const sandbox = document.querySelector("#polyglot-sandbox");
      if (!sandbox) return false;
      if (sandbox.querySelector(".sb-top-progress.is-active")) return false;
      const times = sandbox.querySelector(".sb-verifier-times")?.textContent ?? "";
      return /(Cold|Full)\s+\d+/.test(times);
    },
    undefined,
    { timeout },
  );
}

async function readTimes(page: Page): Promise<{ liveMs: number | null; fullMs: number | null; kind: string }> {
  return await page.evaluate(() => {
    const text =
      document.querySelector("#polyglot-sandbox .sb-verifier-times")?.textContent?.replace(/\s+/g, " ") ?? "";
    const live = /Live\s+([\d.]+)\s*ms/.exec(text);
    const full = /(Cold|Full)\s+([\d.]+)\s*ms/.exec(text);
    return {
      liveMs: live ? Number(live[1]) : null,
      fullMs: full ? Number(full[2]) : null,
      kind: full ? full[1]! : "",
    };
  });
}

async function openDemo(browser: Browser, baseUrl: string, demo: DemoSpec, theme: "light" | "dark") {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    colorScheme: theme,
  });
  await context.addInitScript((t) => {
    localStorage.setItem("vitepress-theme-appearance", t);
  }, theme);
  const page = await context.newPage();
  const t0 = Date.now();
  await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForSelector("#polyglot-sandbox .sb-toolbar", { timeout: 90_000 });

  if (demo.slug) {
    // Let the default (Modelica) cold verification finish so the worker is booted, then switch.
    await waitForVerified(page);
    await page.evaluate(() => {
      const tryCta = document.querySelector<HTMLElement>(".sbs-try-cta");
      if (tryCta) tryCta.style.display = "none";
    });
    const langTrigger = page.locator("#polyglot-sandbox .sb-primer-trigger").first();
    await langTrigger.click();
    const searchInput = page.locator("#polyglot-sandbox .sb-primer-search").first();
    await searchInput.fill(demo.slug);
    await searchInput.press("Enter");
    await page.waitForFunction(
      (name) => Boolean(document.querySelector("#polyglot-sandbox .sb-tab-name")?.textContent?.includes(name)),
      demo.filename,
      { timeout: 30_000 },
    );
    await page.waitForTimeout(600);
    // After a language switch only the live tier re-runs automatically; trigger the first full
    // Tier 1–3 verification of the new model explicitly.
    await page.waitForFunction(
      () => !document.querySelector("#polyglot-sandbox .sb-top-progress.is-active"),
      undefined,
      { timeout: 60_000 },
    );
    await page.locator('#polyglot-sandbox [data-testid="sandbox-verifier-rerun"]').first().click();
    await page.waitForTimeout(150);
  }
  await waitForVerified(page);
  const wallToVerifiedMs = Date.now() - t0;
  return { context, page, wallToVerifiedMs };
}

function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const median =
    sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]!
      : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  return { min: sorted[0] ?? null, median, max: sorted[sorted.length - 1] ?? null, samples: values };
}

async function runBench(browser: Browser, baseUrl: string, coldRuns: number, warmRuns: number) {
  const results: Record<string, unknown> = {};
  for (const demo of DEMOS) {
    const cold: number[] = [];
    const live: number[] = [];
    const warm: number[] = [];
    const wall: number[] = [];
    for (let i = 0; i < coldRuns; i++) {
      const { context, page, wallToVerifiedMs } = await openDemo(browser, baseUrl, demo, "dark");
      try {
        const t = await readTimes(page);
        if (t.fullMs !== null) cold.push(t.fullMs);
        if (t.liveMs !== null) live.push(t.liveMs);
        wall.push(wallToVerifiedMs);
        if (i === 0) {
          for (let w = 0; w < warmRuns; w++) {
            await page.locator('#polyglot-sandbox [data-testid="sandbox-verifier-rerun"]').first().click();
            await page.waitForTimeout(150);
            await waitForVerified(page);
            const tw = await readTimes(page);
            if (tw.fullMs !== null && tw.kind === "Full") warm.push(tw.fullMs);
          }
        }
        console.log(`[${demo.id}] run ${i + 1}: ${JSON.stringify(t)} wall=${wallToVerifiedMs}ms`);
      } finally {
        await context.close();
      }
    }
    results[demo.id] = {
      file: demo.filename,
      coldFullVerifyMs: stats(cold),
      liveTier12Ms: stats(live),
      warmFullVerifyMs: stats(warm),
      pageLoadToVerifiedMs: stats(wall),
    };
    console.log(`[${demo.id}] warm: ${JSON.stringify(warm)}`);
  }
  const env = {
    date: new Date().toISOString(),
    cpu: os.cpus()[0]?.model ?? "unknown",
    cores: os.cpus().length,
    memGb: Math.round(os.totalmem() / 1024 ** 3),
    platform: `${os.type()} ${os.release()}`,
    browser: `Chromium ${browser.version()} (headless)`,
    coldRuns,
    warmRuns,
  };
  fs.mkdirSync(path.dirname(benchOutFile), { recursive: true });
  fs.writeFileSync(benchOutFile, `${JSON.stringify({ env, results }, null, 2)}\n`);
  console.log(`✓ wrote ${path.relative(docsRoot, benchOutFile)}`);
}

async function capturePoster(browser: Browser, baseUrl: string, demo: DemoSpec, theme: "light" | "dark") {
  const { context, page } = await openDemo(browser, baseUrl, demo, theme);
  try {
    await page.evaluate(() => {
      const tryCta = document.querySelector<HTMLElement>(".sbs-try-cta");
      if (tryCta) tryCta.style.display = "none";
      const bubble = document.querySelector<HTMLElement>('#polyglot-sandbox [data-testid="readme-floating-bubble"]');
      if (bubble?.getAttribute("data-expanded") === "true") {
        bubble.querySelector<HTMLButtonElement>('[data-testid="readme-bubble-expand"]')?.click();
      }
    });
    const activeView = await page.evaluate(
      () => document.querySelector("#polyglot-sandbox .sb-view-btn.active")?.textContent?.trim() ?? "",
    );
    if (activeView !== demo.view) {
      const btn = page.locator("#polyglot-sandbox .sb-view-btn", { hasText: demo.view }).first();
      await btn.click();
    }
    if (demo.view === "3D") {
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll<HTMLCanvasElement>("#polyglot-sandbox .ms-unified-mount canvas")).some(
            (c) => !c.classList.contains("ms-canvas2d-layer") && c.getBoundingClientRect().width > 200,
          ),
        undefined,
        { timeout: 90_000 },
      );
      // Let geometry load and the pick-and-place animation advance into a pose.
      await page.waitForTimeout(9000);
    } else {
      await page.evaluate(() => {
        document.querySelector<HTMLButtonElement>('#polyglot-sandbox button[aria-label="Zoom to Fit"]')?.click();
      });
      await page.waitForTimeout(2500);
    }
    // Collapse README bubble again in case it re-opened after the view switch.
    await page.evaluate(() => {
      const bubble = document.querySelector<HTMLElement>('#polyglot-sandbox [data-testid="readme-floating-bubble"]');
      if (bubble?.getAttribute("data-expanded") === "true") {
        bubble.querySelector<HTMLButtonElement>('[data-testid="readme-bubble-expand"]')?.click();
      }
    });
    await page.waitForTimeout(500);

    const card = page.locator(".sandbox-card--hero").first();
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    if (!box) throw new Error(`Workbench card not found for ${demo.id}`);
    const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
    const clip = {
      x: box.x + scroll.x,
      y: box.y + scroll.y,
      width: box.width,
      height: Math.min(box.height, (box.width * HEIGHT) / WIDTH),
    };
    // Use raw CDP capture: Playwright's screenshot waits for a quiet frame, which never comes
    // while the three.js scene animates under software GL.
    const cdp = await context.newCDPSession(page);
    const shot = (await cdp.send("Page.captureScreenshot", {
      format: "png",
      clip: { ...clip, scale: 1 },
      captureBeyondViewport: false,
    })) as { data: string };
    const png = Buffer.from(shot.data, "base64");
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
    fs.mkdirSync(posterOutDir, { recursive: true });
    const outFile = path.join(posterOutDir, `${demo.id}-${theme}.webp`);
    fs.writeFileSync(outFile, Buffer.from(webpBase64!, "base64"));
    console.log(`✓ ${path.relative(docsRoot, outFile)} (${(fs.statSync(outFile).size / 1024).toFixed(0)} KB)`);
  } finally {
    await context.close();
  }
}

async function main(): Promise<void> {
  const baseUrl = parseArg("--url=", "http://127.0.0.1:4180").replace(/\/$/, "");
  const doBench = process.argv.includes("--bench");
  const doPosters = process.argv.includes("--posters");
  const only = parseArg("--only=");
  const coldRuns = Number(parseArg("--cold-runs=", "3"));
  const warmRuns = Number(parseArg("--warm-runs=", "5"));
  const browser = await launchBrowser();
  try {
    if (doBench) await runBench(browser, baseUrl, coldRuns, warmRuns);
    if (doPosters) {
      for (const demo of DEMOS) {
        if (only && demo.id !== only) continue;
        for (const theme of ["light", "dark"] as const) {
          await capturePoster(browser, baseUrl, demo, theme);
        }
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

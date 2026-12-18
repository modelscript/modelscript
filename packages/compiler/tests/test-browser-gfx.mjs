// SPDX-License-Identifier: AGPL-3.0-or-later
// Live headless Chromium Playwright test for GFX1 (gfx-demo.html) and <script type="text/modelscript"> + std/gfx (gfx-msx-demo.html).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import zlib from "node:zlib";
import { chromium } from "playwright";

const pkgDir = path.resolve(import.meta.dirname, "..");
const port = 4198;

function countNonBgPngPixels(pngBuf, bgRgb) {
  let off = 8; // skip PNG signature
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idatChunks = [];
  while (off + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.subarray(off + 4, off + 8).toString("ascii");
    const data = pngBuf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  assert.equal(bitDepth, 8, `Expected 8-bit PNG, got ${bitDepth}`);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + x];
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const b = y > 0 ? recon[rowOut - stride + x] : 0;
      const c = y > 0 && x >= bpp ? recon[rowOut - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paeth(a, b, c)) & 0xff;
      recon[rowOut + x] = out;
    }
  }
  let nonBg = 0;
  for (let i = 0; i < recon.length; i += bpp) {
    const dr = Math.abs(recon[i] - bgRgb[0]);
    const dg = Math.abs(recon[i + 1] - bgRgb[1]);
    const db = Math.abs(recon[i + 2] - bgRgb[2]);
    if (dr > 2 || dg > 2 || db > 2) nonBg++;
  }
  return { nonBg, width, height };
}

async function verifyCanvasRendered(page, selector, bgRgb, minPixels, opts = {}) {
  const info = await page.evaluate(
    ({ sel, defer2dCheck }) => {
      const c = document.querySelector(sel);
      if (!c) return { found: false };
      if (defer2dCheck) {
        return { found: true, has2d: null, width: c.width, height: c.height };
      }
      const ctx = c.getContext("2d");
      return { found: true, has2d: Boolean(ctx), width: c.width, height: c.height };
    },
    { sel: selector, defer2dCheck: Boolean(opts.preferScreenshot) }
  );
  assert.ok(info.found, `Canvas ${selector} not found`);

  if (info.has2d === true) {
    await page.waitForFunction(
      ({ sel, bg, minPx }) => {
        const c = document.querySelector(sel);
        const ctx = c && c.getContext("2d");
        if (!ctx || c.width === 0 || c.height === 0) return false;
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let nonBg = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i] !== bg[0] || d[i + 1] !== bg[1] || d[i + 2] !== bg[2]) nonBg++;
        }
        return nonBg > minPx;
      },
      { sel: selector, bg: bgRgb, minPx: minPixels },
      { timeout: 10000 }
    );
    const stats = await page.evaluate(
      ({ sel, bg }) => {
        const c = document.querySelector(sel);
        const ctx = c.getContext("2d");
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let nonBg = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i] !== bg[0] || d[i + 1] !== bg[1] || d[i + 2] !== bg[2]) nonBg++;
        }
        return {
          mode: "canvas2d",
          nonBg,
          width: c.width,
          height: c.height,
          dataUrlLen: c.toDataURL().length,
        };
      },
      { sel: selector, bg: bgRgb }
    );
    assert.ok(stats.nonBg > minPixels, `Expected >${minPixels} non-bg pixels, got ${stats.nonBg}`);
    assert.ok(stats.dataUrlLen > 200, `Expected non-empty canvas data URL, got ${stats.dataUrlLen}`);
    return stats;
  }

  // WebGPU canvas (or deferred 2D check to avoid locking canvas before async WebGPU init):
  // verify rendered output via element screenshot.
  let lastStats = null;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const shot = await page.locator(selector).screenshot();
    lastStats = countNonBgPngPixels(shot, bgRgb);
    if (lastStats.nonBg > minPixels) {
      const has2d = await page.evaluate((sel) => {
        const c = document.querySelector(sel);
        return Boolean(c && c.getContext("2d"));
      }, selector);
      return { mode: has2d ? "canvas2d" : "webgpu", ...lastStats };
    }
    await page.waitForTimeout(100);
  }
  assert.fail(
    `Expected >${minPixels} non-bg pixels in canvas screenshot, got ${lastStats ? lastStats.nonBg : 0}`
  );
}

async function runBrowserPass(label, launchOpts, modeExpectation) {
  console.log(`\n=== ${label} ===`);
  const browser = await chromium.launch(launchOpts);
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${String(e)}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
    });

    // 1. Test /gfx-demo.html (3D cube + 2D overlay via GFX1 wire bridge)
    await page.goto(`http://127.0.0.1:${port}/gfx-demo.html`, { waitUntil: "networkidle" });
    await page.waitForFunction(
      () => {
        const txt = document.getElementById("backend-badge")?.textContent || "";
        return txt.length > 0 && txt !== "Detecting...";
      },
      { timeout: 10000 }
    );

    const hasAdapter = await page.evaluate(async () => {
      try {
        return Boolean(navigator.gpu && (await navigator.gpu.requestAdapter()));
      } catch {
        return false;
      }
    });

    let expectedMode = modeExpectation;
    if (modeExpectation === "auto") {
      if (hasAdapter) {
        console.log(`[${label}] navigator.gpu.requestAdapter() succeeded -> expecting live WebGPU`);
        expectedMode = "webgpu";
      } else {
        console.log(
          `[${label}] No headless Chromium WebGPU adapter available (requestAdapter() returned null/falsy) -> expecting clean Canvas2D fallback`
        );
        expectedMode = "canvas2d";
      }
    }

    const gfxStats = await verifyCanvasRendered(page, "#gfx-canvas", [11, 17, 32], 1000);
    const backendBadge = (await page.textContent("#backend-badge")) || "";
    const statRes = await page.textContent("#stat-res");
    assert.equal(statRes, "640x480", `Expected 640x480 in #stat-res, got ${statRes}`);
    assert.equal(errors.length, 0, `Unexpected browser errors on gfx-demo.html: ${errors.join("; ")}`);

    if (expectedMode === "webgpu") {
      assert.equal(gfxStats.mode, "webgpu", `Expected gfxStats.mode === "webgpu", got ${gfxStats.mode}`);
      assert.match(backendBadge, /webgpu/i, `Expected #backend-badge to match /webgpu/i, got "${backendBadge}"`);
    } else {
      assert.equal(gfxStats.mode, "canvas2d", `Expected gfxStats.mode === "canvas2d", got ${gfxStats.mode}`);
      assert.match(
        backendBadge,
        /canvas2d/i,
        `Expected #backend-badge to match /canvas2d/i, got "${backendBadge}"`
      );
    }

    console.log(
      `OK: gfx-demo.html rendered ${gfxStats.nonBg} non-bg pixels (${gfxStats.width}x${gfxStats.height}, badge="${backendBadge}", mode=${gfxStats.mode})`
    );

    // 2. Test /gfx-msx-demo.html (<script type="text/modelscript"> + std/platform/gfx/gfx2d + backend_webgpu)
    await page.goto(`http://127.0.0.1:${port}/gfx-msx-demo.html`, { waitUntil: "networkidle" });
    await page.waitForFunction(
      () => (document.getElementById("status")?.textContent || "").includes("GFX-MSX-OK"),
      { timeout: 15000 }
    );
    const msxStats = await verifyCanvasRendered(page, "#gfx-canvas", [15, 23, 42], 1000, {
      preferScreenshot: expectedMode === "webgpu",
    });
    const statusText = await page.textContent("#status");
    assert.ok(statusText.includes("GFX-MSX-OK"), `Expected GFX-MSX-OK in #status, got: ${statusText}`);
    assert.equal(errors.length, 0, `Unexpected browser errors on gfx-msx-demo.html: ${errors.join("; ")}`);
    assert.equal(msxStats.mode, expectedMode, `Expected msxStats.mode === "${expectedMode}", got ${msxStats.mode}`);

    console.log(
      `OK: gfx-msx-demo.html compiled & rendered ${msxStats.nonBg} non-bg pixels (${msxStats.width}x${msxStats.height}, mode=${msxStats.mode}, status=${JSON.stringify(statusText)})`
    );

    return { hasAdapter, expectedMode, gfxStats, msxStats, backendBadge };
  } finally {
    await browser.close();
  }
}

const srv = spawn("node", [path.join(pkgDir, "host", "dev-server.mjs"), `--port=${port}`], {
  stdio: ["ignore", "pipe", "pipe"],
});

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("dev-server startup timeout")), 5000);
  srv.stdout.on("data", (d) => {
    if (d.toString().includes("running at")) {
      clearTimeout(timer);
      resolve();
    }
  });
  srv.stderr.on("data", (d) => process.stderr.write(d));
});

try {
  await runBrowserPass("Pass 1: default Chromium (Canvas2D fallback)", {}, "canvas2d");
  await runBrowserPass(
    "Pass 2: WebGPU-enabled Chromium",
    {
      args: [
        "--enable-unsafe-webgpu",
        "--use-angle=vulkan",
        "--enable-features=Vulkan",
        "--ignore-gpu-blocklist",
      ],
    },
    "auto"
  );
} finally {
  srv.kill("SIGTERM");
}

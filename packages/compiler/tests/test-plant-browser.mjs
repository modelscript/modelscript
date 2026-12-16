// SPDX-License-Identifier: AGPL-3.0-or-later
// Live headless Chromium Playwright test for Plant Walk (plant-walk.html + dev-server.mjs).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import zlib from "node:zlib";
import { chromium } from "playwright";

const pkgDir = path.resolve(import.meta.dirname, "..");
const port = 4199;
const BG_RGB = [11, 17, 32]; // #0b1120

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

async function verifyCanvasRendered(page, selector, bgRgb, minPixels) {
  let lastStats = null;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const shot = await page.locator(selector).screenshot();
    lastStats = countNonBgPngPixels(shot, bgRgb);
    if (lastStats.nonBg > minPixels) {
      return lastStats;
    }
    await page.waitForTimeout(100);
  }
  assert.fail(
    `Expected >${minPixels} non-bg pixels in ${selector} screenshot, got ${lastStats ? lastStats.nonBg : 0}`
  );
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
  // Verify /examples/ route path traversal protection returns 404
  const traversalRes = await fetch(`http://127.0.0.1:${port}/examples/../package.json`);
  assert.equal(traversalRes.status, 404, "Expected path traversal under /examples/ to return 404");

  // Verify POST /api/lsp (modelscript/getProjection & modelscript/applyProjectionEdits)
  const plantMsRes = await fetch(`http://127.0.0.1:${port}/examples/water-plant/plant.ms`);
  assert.equal(plantMsRes.status, 200, "Expected /examples/water-plant/plant.ms to return 200");
  const plantMsText = await plantMsRes.text();

  const projRpcRes = await fetch(`http://127.0.0.1:${port}/api/lsp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "modelscript/getProjection",
      params: { uri: "file:///examples/water-plant/plant.ms", text: plantMsText, version: 1, views: ["2d", "3d", "vr"] },
    }),
  });
  assert.equal(projRpcRes.status, 200, "Expected POST /api/lsp getProjection 200");
  const projRpcJson = await projRpcRes.json();
  assert.equal(projRpcJson.result.entities.length, 5, "Expected 5 entities in plant.ms projection");
  assert.equal(projRpcJson.result.connections.length, 4, "Expected 4 connections in plant.ms projection");

  const editRpcRes = await fetch(`http://127.0.0.1:${port}/api/lsp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "modelscript/applyProjectionEdits",
      params: {
        uri: "file:///examples/water-plant/plant.ms",
        text: plantMsText,
        version: 1,
        seq: 1,
        ops: [{ op: "setTransform3D", id: "ControlValve", pos: [7.25, 0.9, 1.5] }],
      },
    }),
  });
  assert.equal(editRpcRes.status, 200, "Expected POST /api/lsp applyProjectionEdits 200");
  const editRpcJson = await editRpcRes.json();
  const cvEdits = editRpcJson.result.changes["file:///examples/water-plant/plant.ms"];
  assert.ok(Array.isArray(cvEdits) && cvEdits.length > 0, "Expected TextEdit[] for ControlValve setTransform3D");
  assert.match(cvEdits[0].newText, /7\.25/, "Expected surgical TextEdit to contain new X=7.25");
  console.log(`OK: POST /api/lsp getProjection (5 entities, 4 pipes) & applyProjectionEdits (${cvEdits.length} edit)`);

  const browser = await chromium.launch({});
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.goto(`http://127.0.0.1:${port}/plant-walk.html`, { waitUntil: "networkidle" });
    await page.waitForFunction(
      () => {
        const txt = document.getElementById("backend-badge")?.textContent || "";
        const lsp = document.getElementById("lsp-sync-badge")?.textContent || "";
        return txt.length > 0 && txt !== "Detecting..." && lsp.includes("5 entities");
      },
      { timeout: 10000 }
    );

    const lspBadge = (await page.textContent("#lsp-sync-badge")) || "";
    assert.match(lspBadge, /5 entities/, `Expected #lsp-sync-badge to show 5 entities, got "${lspBadge}"`);
    console.log(`OK: LSP synced plant.ms -> "${lspBadge}"`);

    // Open #code-drawer and verify #ms-source loaded plant.ms
    await page.click("#code-toggle-btn");
    const drawerOpen = await page.evaluate(() => document.getElementById("code-drawer")?.classList.contains("open"));
    assert.equal(drawerOpen, true, "Expected #code-drawer to open on #code-toggle-btn click");
    const initialSource = await page.inputValue("#ms-source");
    assert.match(initialSource, /entity ControlValve/, "Expected #ms-source to contain ControlValve from plant.ms");

    const backendBadge = (await page.textContent("#backend-badge")) || "";
    const initialStats = await verifyCanvasRendered(page, "#plant-canvas", BG_RGB, 3000);
    assert.ok(
      initialStats.nonBg > 3000,
      `Expected >3000 non-bg pixels, got ${initialStats.nonBg}`
    );
    console.log(
      `OK: plant-walk.html initial render ${initialStats.nonBg} non-bg pixels (${initialStats.width}x${initialStats.height}, backend="${backendBadge}")`
    );

    // 1. Toggle X-Ray
    await page.click("#xray-btn");
    const xrayPressed = await page.getAttribute("#xray-btn", "aria-pressed");
    const xrayText = await page.textContent("#xray-btn");
    assert.equal(xrayPressed, "true", "Expected #xray-btn aria-pressed=true after click");
    assert.match(xrayText || "", /On/i, `Expected #xray-btn text to show On, got "${xrayText}"`);
    const xrayStats = await verifyCanvasRendered(page, "#plant-canvas", BG_RGB, 3000);
    console.log(`OK: X-Ray toggled (${xrayText}, ${xrayStats.nonBg} non-bg pixels)`);

    // 2. Click VLV-160102 tag button in mini P&ID
    await page.click('#mini-pid [data-tag="VLV-160102"]');
    const inspTag = await page.textContent("#insp-tag");
    assert.equal(inspTag, "VLV-160102", `Expected #insp-tag === "VLV-160102", got "${inspTag}"`);
    console.log(`OK: Selected VLV-160102 -> #insp-tag="${inspTag}"`);

    // 2b. Edit VLV-160102 3D X position via Inspector -> assert #ms-source updates with surgical @view TextEdit
    await page.locator("#insp-pos-x").evaluate((el) => {
      el.value = "7.50";
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(
      () => (document.getElementById("ms-source")?.value || "").includes("[7.5, 0.9, 1.5]"),
      { timeout: 5000 }
    );
    const sourceAfter3dEdit = await page.inputValue("#ms-source");
    assert.match(sourceAfter3dEdit, /pos:\s*\[7\.5,\s*0\.9,\s*1\.5\]/, "Expected #ms-source @view d3.pos to update to [7.5, 0.9, 1.5]");
    console.log("OK: Inspector 3D X edit wrote back surgical @view TextEdit to #ms-source");

    // 3. Update #valve-range slider (input + change events)
    const initialFlow = await page.textContent("#flow-val");
    await page.locator("#valve-range").evaluate((el) => {
      el.value = "100";
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const updatedValvePct = await page.textContent("#valve-pct");
    const updatedFlow = await page.textContent("#flow-val");
    assert.equal(updatedValvePct, "100%", `Expected #valve-pct === "100%", got "${updatedValvePct}"`);
    assert.notEqual(updatedFlow, initialFlow, "Expected #flow-val to update after slider change");
    const flowBeforeNum = parseFloat(String(initialFlow));
    const flowAfterNum = parseFloat(String(updatedFlow));
    assert.ok(flowAfterNum > flowBeforeNum && flowAfterNum > 0, `Expected flow to increase at 100%, got ${initialFlow} -> ${updatedFlow}`);
    console.log(`OK: Valve slider updated -> ${updatedValvePct}, flow ${initialFlow} -> ${updatedFlow}`);

    // 4. Toggle P&ID overlay (#pid-btn), drag a 2D node to verify setPlacement2D writeback, then jump to TNK-160100
    await page.click("#pid-btn");
    const pidOpen = await page.evaluate(() =>
      document.getElementById("pid-overlay")?.classList.contains("open")
    );
    assert.equal(pidOpen, true, "Expected #pid-overlay to open when #pid-btn clicked");
    const pumpBox = await page.locator('#pid-overlay [data-pid-tag="PMP-080101"]').boundingBox();
    assert.ok(pumpBox, "Expected PMP-080101 boundingBox in #pid-overlay");
    await page.mouse.move(pumpBox.x + pumpBox.width / 2, pumpBox.y + pumpBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(pumpBox.x + pumpBox.width / 2 + 40, pumpBox.y + pumpBox.height / 2 + 20, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(
      () => !(document.getElementById("ms-source")?.value || "").includes("pos: [140, 320]"),
      { timeout: 5000 }
    );
    console.log("OK: 2D P&ID node drag wrote back surgical @view d2.pos TextEdit to #ms-source");
    await page.waitForTimeout(200);
    await page.click('#pid-overlay [data-pid-jump="TNK-160100"]');
    const pidClosedAfterJump = await page.evaluate(
      () => !document.getElementById("pid-overlay")?.classList.contains("open")
    );
    assert.equal(pidClosedAfterJump, true, "Expected #pid-overlay to close after schematic jump");
    const jumpedTag = await page.textContent("#insp-tag");
    assert.equal(jumpedTag, "TNK-160100", `Expected #insp-tag === "TNK-160100", got "${jumpedTag}"`);
    console.log(`OK: P&ID overlay opened, jumped to ${jumpedTag}, and closed cleanly`);

    // 5. Toggle Walk/Fly mode via F key, and Edit mode via E key
    await page.keyboard.press("KeyF");
    const modeAfterF = await page.getAttribute("#mode-btn", "data-mode");
    assert.equal(modeAfterF, "fly", `Expected mode="fly" after KeyF, got "${modeAfterF}"`);
    await page.keyboard.press("KeyE");
    const modeAfterE = await page.getAttribute("#mode-btn", "data-mode");
    assert.equal(modeAfterE, "edit", `Expected mode="edit" after KeyE, got "${modeAfterE}"`);

    // 6. Click VR Stereo / WebXR toggle (#vr-btn)
    await page.click("#vr-btn");
    await page.waitForFunction(
      () => document.getElementById("vr-btn")?.getAttribute("aria-pressed") === "true",
      { timeout: 5000 }
    );
    const vrBannerVisible = await page.evaluate(() =>
      document.getElementById("vr-banner")?.classList.contains("visible")
    );
    assert.equal(vrBannerVisible, true, "Expected #vr-banner visible when VR stereo toggled on");
    const vrStats = await verifyCanvasRendered(page, "#plant-canvas", BG_RGB, 3000);
    console.log(`OK: VR Stereo toggled on (${vrStats.nonBg} non-bg pixels)`);

    assert.equal(pageErrors.length, 0, `Uncaught pageerrors: ${pageErrors.join("; ")}`);
    console.log("PASS: test-plant-browser.mjs completed with 0 pageerrors");
  } finally {
    await browser.close();
  }
} finally {
  srv.kill("SIGTERM");
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright";
import { createServer, type Plugin, type ViteDevServer } from "vite";

const WEB_ROOT = path.resolve(import.meta.dirname, "..");
const VIRTUAL_ENTRY_URL = "/__cae_golden_webgpu_entry.ts";
const VIRTUAL_ENTRY_RESOLVED = path.join(WEB_ROOT, "__cae_golden_webgpu_entry.ts");

const CHROMIUM_CANDIDATES = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"] as const;

function buildVirtualEntrySource(): string {
  return `
import * as THREE from "three";

type ColormapId = "turbo" | "viridis";

const STOPS: Record<ColormapId, ReadonlyArray<readonly [number, number, number]>> = {
  turbo: [
    [0.19, 0.07, 0.23],
    [0.27, 0.44, 0.93],
    [0.10, 0.78, 0.72],
    [0.64, 0.93, 0.24],
    [0.99, 0.65, 0.14],
    [0.84, 0.20, 0.06],
    [0.48, 0.02, 0.01],
  ],
  viridis: [
    [0.27, 0.00, 0.33],
    [0.28, 0.22, 0.51],
    [0.19, 0.41, 0.56],
    [0.13, 0.57, 0.55],
    [0.21, 0.72, 0.47],
    [0.56, 0.84, 0.27],
    [0.99, 0.91, 0.15],
  ],
};

function sampleColormap(t: number, cmap: ColormapId): [number, number, number] {
  const stops = STOPS[cmap];
  const clamped = Math.min(1, Math.max(0, t));
  const scaled = clamped * (stops.length - 1);
  const lo = Math.floor(scaled);
  const hi = Math.min(stops.length - 1, lo + 1);
  const f = scaled - lo;
  const c0 = stops[lo]!;
  const c1 = stops[hi]!;
  return [
    c0[0] + (c1[0] - c0[0]) * f,
    c0[1] + (c1[1] - c0[1]) * f,
    c0[2] + (c1[2] - c0[2]) * f,
  ];
}

function buildLutTexture(cmap: ColormapId): THREE.DataTexture {
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = sampleColormap(i / 255, cmap);
    data[i * 4 + 0] = Math.round(r * 255);
    data[i * 4 + 1] = Math.round(g * 255);
    data[i * 4 + 2] = Math.round(b * 255);
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

let activeRenderer: THREE.WebGLRenderer | null = null;

async function renderScientificColormapQuad(cmap: ColormapId): Promise<{
  width: number;
  height: number;
  pixelSha256: string;
  uniqueSampleColors: number;
  webglRenderer: string;
}> {
  const canvas = document.getElementById("cae-golden-canvas") as HTMLCanvasElement | null;
  if (!canvas) throw new Error("Missing #cae-golden-canvas");

  if (activeRenderer) {
    activeRenderer.dispose();
    activeRenderer = null;
  }

  const width = 256;
  const height = 256;
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: false,
    preserveDrawingBuffer: true,
    powerPreference: "high-performance",
  });
  activeRenderer = renderer;
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.toneMapping = THREE.NoToneMapping;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x090d16);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 1;

  const lutTex = buildLutTexture(cmap);
  const geometry = new THREE.PlaneGeometry(2, 2, 1, 1);
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uLut: { value: lutTex },
    },
    vertexShader: \`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    \`,
    fragmentShader: \`
      uniform sampler2D uLut;
      varying vec2 vUv;
      void main() {
        float scalar = clamp(0.75 * vUv.x + 0.25 * vUv.y, 0.0, 1.0);
        vec4 col = texture2D(uLut, vec2(scalar, 0.5));
        gl_FragColor = vec4(col.rgb, 1.0);
      }
    \`,
  });

  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);
  renderer.render(scene, camera);

  const gl = renderer.getContext();
  gl.finish();
  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

  const uniqueColors = new Set<number>();
  for (let i = 0; i < pixels.length; i += 64) {
    const packed = ((pixels[i]! << 16) | (pixels[i + 1]! << 8) | pixels[i + 2]!) >>> 0;
    uniqueColors.add(packed);
  }

  const rawRenderer = gl.getParameter(gl.RENDERER);
  const pixelSha256 = await sha256Hex(pixels);

  geometry.dispose();
  material.dispose();
  lutTex.dispose();

  return {
    width,
    height,
    pixelSha256,
    uniqueSampleColors: uniqueColors.size,
    webglRenderer: typeof rawRenderer === "string" ? rawRenderer : String(rawRenderer ?? ""),
  };
}

async function probeWebGpuAdapter(): Promise<{
  hasNavigatorGpu: boolean;
  adapterAvailable: boolean;
  adapterInfo: Record<string, string> | null;
  probeError: string | null;
}> {
  const nav = navigator as Navigator & {
    gpu?: {
      requestAdapter?: () => Promise<{
        info?: Record<string, unknown>;
      } | null>;
    };
  };
  if (!nav || !nav.gpu || typeof nav.gpu.requestAdapter !== "function") {
    return { hasNavigatorGpu: false, adapterAvailable: false, adapterInfo: null, probeError: null };
  }
  try {
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) {
      return { hasNavigatorGpu: true, adapterAvailable: false, adapterInfo: null, probeError: null };
    }
    const infoObj: Record<string, string> = {};
    if (adapter.info && typeof adapter.info === "object") {
      for (const k of ["vendor", "architecture", "device", "description"]) {
        const val = adapter.info[k];
        if (typeof val === "string" && val.length > 0) infoObj[k] = val;
      }
    }
    return {
      hasNavigatorGpu: true,
      adapterAvailable: true,
      adapterInfo: Object.keys(infoObj).length > 0 ? infoObj : null,
      probeError: null,
    };
  } catch (err) {
    return {
      hasNavigatorGpu: true,
      adapterAvailable: false,
      adapterInfo: null,
      probeError: err instanceof Error ? err.message : String(err),
    };
  }
}

(window as unknown as Record<string, unknown>).__caeGoldenHarness = {
  renderScientificColormapQuad,
  probeWebGpuAdapter,
};
`;
}

function createGoldenHarnessPlugin(): Plugin {
  const entrySource = buildVirtualEntrySource();
  return {
    name: "cae-golden-webgpu-e2e-harness",
    enforce: "pre",
    resolveId(id) {
      if (id === VIRTUAL_ENTRY_URL || id === VIRTUAL_ENTRY_RESOLVED) {
        return VIRTUAL_ENTRY_RESOLVED;
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_ENTRY_RESOLVED) {
        return entrySource;
      }
      return null;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        if (req.method === "GET" && (reqPath === "/" || reqPath === "/golden")) {
          const rawHtml = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>CAE Golden WebGL/WebGPU E2E</title>
    <style>
      html, body { margin: 0; padding: 0; background: #090d16; }
      #cae-golden-canvas { display: block; width: 256px; height: 256px; }
    </style>
  </head>
  <body>
    <canvas id="cae-golden-canvas" width="256" height="256"></canvas>
    <script type="module" src="${VIRTUAL_ENTRY_URL}"></script>
  </body>
</html>`;
          void server
            .transformIndexHtml(req.url ?? "/", rawHtml)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(html);
            })
            .catch(next);
          return;
        }
        next();
      });
    },
  };
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

describe("@modelscript/web CAE Golden WebGL & WebGPU Adapter E2E", () => {
  let server: ViteDevServer | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let baseUrl = "";
  let unavailableReason: string | null = null;

  before(async () => {
    let chromiumMod: typeof import("playwright").chromium;
    try {
      const pw = await import("playwright");
      chromiumMod = pw.chromium;
    } catch (err) {
      const msg = `Playwright is unavailable: ${err instanceof Error ? err.message : String(err)}`;
      if (process.env.CI === "true") {
        assert.fail(msg);
      }
      unavailableReason = msg;
      console.warn(`[cae-golden-webgpu.e2e] Skipping: ${msg}`);
      return;
    }

    const candidates = [...CHROMIUM_CANDIDATES, chromiumMod.executablePath()];
    const executablePath = candidates.find((p) => Boolean(p) && fs.existsSync(p));
    if (!executablePath) {
      const msg = `Chromium binary not found in ${candidates.filter(Boolean).join(", ")}`;
      if (process.env.CI === "true") {
        assert.fail(msg);
      }
      unavailableReason = msg;
      console.warn(`[cae-golden-webgpu.e2e] Skipping: ${msg}`);
      return;
    }

    try {
      browser = await chromiumMod.launch({
        executablePath,
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--use-gl=angle",
          "--use-angle=swiftshader",
          "--enable-unsafe-swiftshader",
          "--enable-webgl",
          "--ignore-gpu-blocklist",
        ],
      });
    } catch (err) {
      const msg = `Failed to launch Chromium (${executablePath}): ${err instanceof Error ? err.message : String(err)}`;
      if (process.env.CI === "true") {
        assert.fail(msg);
      }
      unavailableReason = msg;
      console.warn(`[cae-golden-webgpu.e2e] Skipping: ${msg}`);
      return;
    }

    server = await createServer({
      configFile: false,
      root: WEB_ROOT,
      cacheDir: path.resolve(WEB_ROOT, "node_modules/.vite-cae-golden-e2e"),
      logLevel: "error",
      plugins: [createGoldenHarnessPlugin()],
      optimizeDeps: {
        entries: [VIRTUAL_ENTRY_RESOLVED],
        include: ["three"],
      },
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
        hmr: false,
        watch: null,
      },
    });

    await server.listen();
    const addr = server.httpServer?.address();
    assert.ok(addr && typeof addr === "object" && "port" in addr, "Vite server did not bind port");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    context = await browser.newContext({
      viewport: { width: 512, height: 512 },
      deviceScaleFactor: 1,
    });
  });

  after(async () => {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
  });

  test("renders deterministic scientific colormap quad (identical PNG & WebGL pixel SHA-256) and probes navigator.gpu", async (t) => {
    if (unavailableReason || !context) {
      if (process.env.CI === "true") {
        assert.fail(unavailableReason ?? "Playwright browser context unavailable in CI");
      }
      t.skip(unavailableReason ?? "Playwright browser context unavailable");
      return;
    }

    const page: Page = await context.newPage();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    try {
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForFunction(
        () => Boolean((window as unknown as { __caeGoldenHarness?: unknown }).__caeGoldenHarness),
        undefined,
        { timeout: 20_000 },
      );

      const canvas = page.locator("#cae-golden-canvas");
      await canvas.waitFor({ state: "visible", timeout: 10_000 });

      // First deterministic Turbo scientific colormap render
      const render1 = await page.evaluate(async () => {
        const h = (
          window as unknown as {
            __caeGoldenHarness: {
              renderScientificColormapQuad: (cmap: "turbo" | "viridis") => Promise<{
                width: number;
                height: number;
                pixelSha256: string;
                uniqueSampleColors: number;
                webglRenderer: string;
              }>;
            };
          }
        ).__caeGoldenHarness;
        return h.renderScientificColormapQuad("turbo");
      });
      const png1 = await canvas.screenshot({ type: "png" });
      const pngHash1 = sha256Buffer(png1);

      // Second identical Turbo scientific colormap render
      const render2 = await page.evaluate(async () => {
        const h = (
          window as unknown as {
            __caeGoldenHarness: {
              renderScientificColormapQuad: (cmap: "turbo" | "viridis") => Promise<{
                width: number;
                height: number;
                pixelSha256: string;
                uniqueSampleColors: number;
                webglRenderer: string;
              }>;
            };
          }
        ).__caeGoldenHarness;
        return h.renderScientificColormapQuad("turbo");
      });
      const png2 = await canvas.screenshot({ type: "png" });
      const pngHash2 = sha256Buffer(png2);

      assert.equal(render1.width, 256);
      assert.equal(render1.height, 256);
      assert.ok(render1.uniqueSampleColors >= 16, `Expected rich colormap gradient, got ${render1.uniqueSampleColors}`);
      assert.ok(png1.byteLength > 200, `Expected non-empty PNG screenshot, got ${png1.byteLength} bytes`);
      assert.equal(render1.pixelSha256, render2.pixelSha256, "WebGL readPixels SHA-256 must be deterministic");
      assert.equal(pngHash1, pngHash2, "Canvas PNG screenshot SHA-256 must be identical across runs");
      assert.ok(Buffer.compare(png1, png2) === 0, "PNG bytes must be bit-identical across runs");

      // Differential render with Viridis colormap must change both pixel and PNG hashes
      const renderViridis = await page.evaluate(async () => {
        const h = (
          window as unknown as {
            __caeGoldenHarness: {
              renderScientificColormapQuad: (cmap: "turbo" | "viridis") => Promise<{
                width: number;
                height: number;
                pixelSha256: string;
                uniqueSampleColors: number;
                webglRenderer: string;
              }>;
            };
          }
        ).__caeGoldenHarness;
        return h.renderScientificColormapQuad("viridis");
      });
      const pngViridis = await canvas.screenshot({ type: "png" });
      const pngHashViridis = sha256Buffer(pngViridis);

      assert.notEqual(
        renderViridis.pixelSha256,
        render1.pixelSha256,
        "Different colormap must produce distinct WebGL pixel hash",
      );
      assert.notEqual(pngHashViridis, pngHash1, "Different colormap must produce distinct PNG SHA-256");

      // Probe navigator.gpu WebGPU adapter availability cleanly
      const webgpuProbe = await page.evaluate(async () => {
        const h = (
          window as unknown as {
            __caeGoldenHarness: {
              probeWebGpuAdapter: () => Promise<{
                hasNavigatorGpu: boolean;
                adapterAvailable: boolean;
                adapterInfo: Record<string, string> | null;
                probeError: string | null;
              }>;
            };
          }
        ).__caeGoldenHarness;
        return h.probeWebGpuAdapter();
      });

      assert.equal(typeof webgpuProbe.hasNavigatorGpu, "boolean");
      assert.equal(typeof webgpuProbe.adapterAvailable, "boolean");
      console.info(
        `[cae-golden-webgpu.e2e] WebGL renderer='${render1.webglRenderer}' | goldenPngSha256=${pngHash1} | navigator.gpu=${webgpuProbe.hasNavigatorGpu} | adapterAvailable=${webgpuProbe.adapterAvailable}${webgpuProbe.adapterInfo ? ` | adapterInfo=${JSON.stringify(webgpuProbe.adapterInfo)}` : ""}`,
      );

      assert.deepEqual(pageErrors, [], `Uncaught page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join("; ")}`);
    } finally {
      await page.close().catch(() => undefined);
    }
  });
});

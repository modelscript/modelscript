// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Live Headless Chromium WebGL (Three.js PBR 3D) & DOM/Canvas 2D E2E Verification
 *
 * Launches `/usr/bin/chromium` headless with SwiftShader WebGL enabled, connects via
 * Chrome DevTools Protocol (CDP over built-in WebSocket), serves real ModelScript
 * computed 3D meshes and 2D SVGs over an ephemeral HTTP server, verifies:
 *   1. 3D Scene 1 (`cad/csg-pbr`): @modelscript/cad CSG solid via ManifoldWorker.evaluateSolid
 *      rendered with Three.js BufferGeometry + MeshStandardMaterial + PBR lighting.
 *   2. 3D Scene 2 (`cad/screw-step-webgl`): .cache/golden-io/step/screw.step tessellated
 *      via tessellateStepWithOcct, framed via Box3 bounding sphere, rendered in WebGL.
 *   3. 2D Live DOM + Canvas (`diagram/browser-2d`): .cache/golden-io/psse/ieee14.raw and
 *      .cache/golden-io/spice/lowpass.cir rendered in live DOM and rasterized to HTML5
 *      <canvas> (ctx.drawImage) with light/dark theme luminance & non-blank pixel checks.
 *
 * Captures screenshots to `.cache/rendering/webgl-cad-3d.png` and
 * `.cache/rendering/webgl-diagram-2d.png`, and writes JSON summary to
 * `.cache/rendering/browser-webgl-report.json`.
 *
 * Usage:
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-browser-webgl.ts
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { ManifoldWorker, box, cylinder, sphere, subtract, translate, union } from "@modelscript/cad";
import {
  buildPsseDiagram,
  buildSpiceDiagram,
  cellsToDiagramData,
  renderPolyglotDiagramToSvg,
  renderSpiceSvg,
  type RawGraphCell,
} from "@modelscript/diagram";
import { parseRaw, solvePowerFlow } from "@modelscript/psse";
import { parseSpice } from "@modelscript/spice";
import { tessellateStepWithOcct } from "@modelscript/step";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CACHE_GOLDEN = path.resolve(REPO_ROOT, ".cache/golden-io");
const RENDER_OUT_DIR = path.resolve(REPO_ROOT, ".cache/rendering");
const THREE_BUILD_DIR = path.resolve(REPO_ROOT, "node_modules/three/build");
const CHROMIUM_BIN = "/usr/bin/chromium";

interface MeshPayload {
  name: string;
  vertices: number[];
  normals: number[];
  indices: number[];
  vertexCount: number;
  triangleCount: number;
  meta: Record<string, unknown>;
}

interface DiagramPayload {
  id: string;
  label: string;
  theme: "light" | "dark";
  svg: string;
}

interface Scene3DPixelStats {
  name: string;
  width: number;
  height: number;
  nonBgPixels: number;
  totalPixels: number;
  nonBgPixelRatio: number;
  distinctLuminances: number;
  minLuminance: number;
  maxLuminance: number;
  meanNonBgLuminance: number;
  glError: number;
  drawnTriangles: number;
  drawCalls: number;
  boundingBoxSize: [number, number, number];
  boundingSphereRadius: number;
  pass: boolean;
  reasons: string[];
}

interface Scene2DPixelStats {
  id: string;
  label: string;
  theme: "light" | "dark";
  domSvgPresent: boolean;
  domSvgElements: number;
  canvasWidth: number;
  canvasHeight: number;
  bgRgba: [number, number, number, number];
  bgLuminance: number;
  nonBgPixels: number;
  totalPixels: number;
  nonBgPixelRatio: number;
  distinctColors: number;
  pass: boolean;
  reasons: string[];
}

interface BrowserConsoleEntry {
  source: string;
  level: string;
  text: string;
}

interface Browser3DEvalResult {
  webglRenderer: string;
  webglVendor: string;
  webglVersion: string;
  scenes: Scene3DPixelStats[];
}

interface Browser2DEvalResult {
  diagrams: Scene2DPixelStats[];
}

interface VerificationReport {
  generatedAt: string;
  durationMs: number;
  chromiumPath: string;
  webglRenderer: string;
  webglVendor: string;
  webglVersion: string;
  browserErrors: BrowserConsoleEntry[];
  warnings: BrowserConsoleEntry[];
  scenes3d: Scene3DPixelStats[];
  diagrams2d: Scene2DPixelStats[];
  screenshots: {
    cad3d: string;
    diagram2d: string;
  };
  pass: boolean;
  failures: string[];
}

// ── Data Generation from Real ModelScript Packages ──────────────────────────

async function buildVerificationPayloads(): Promise<{
  csg: MeshPayload;
  screw: MeshPayload;
  diagrams: DiagramPayload[];
  prepDurationMs: number;
}> {
  const t0 = performance.now();

  // 1. 3D Scene 1: CSG solid via @modelscript/cad (subtract(box(20,20,12), cylinder(5,16)) + sphere(4))
  const plate = box({ width: 20, height: 20, depth: 12, name: "Plate" });
  const bore = cylinder({ radius: 5, height: 16, segments: 32, name: "Bore" });
  const drilled = subtract(plate, bore);
  const boss = translate(sphere({ radius: 4, widthSegments: 32, heightSegments: 16, name: "Boss" }), [7, 7, 5]);
  const csgSolid = union(drilled, boss);
  const csgMesh = ManifoldWorker.evaluateSolid(csgSolid);

  const csgPayload: MeshPayload = {
    name: "cad/csg-pbr",
    vertices: Array.from(csgMesh.vertices),
    normals: Array.from(csgMesh.normals),
    indices: Array.from(csgMesh.indices),
    vertexCount: Math.floor(csgMesh.vertices.length / 3),
    triangleCount: Math.floor(csgMesh.indices.length / 3),
    meta: {
      expression: "union(subtract(box(20,20,12), cylinder(5,16)), translate(sphere(4),[7,7,5]))",
      tags: csgMesh.tags.length,
    },
  };

  // 2. 3D Scene 2: STEP tessellation via @modelscript/step (screw.step)
  const screwPath = path.resolve(CACHE_GOLDEN, "step/screw.step");
  if (!fs.existsSync(screwPath)) {
    throw new Error(`Missing cached STEP dataset: ${screwPath}`);
  }
  const screwText = fs.readFileSync(screwPath, "utf8");
  const screwMesh = await tessellateStepWithOcct(screwText);
  if (screwMesh.triangleCount === 0 || screwMesh.vertices.length === 0) {
    throw new Error("tessellateStepWithOcct returned an empty mesh for screw.step");
  }

  const screwPayload: MeshPayload = {
    name: "cad/screw-step-webgl",
    vertices: Array.from(screwMesh.vertices),
    normals: Array.from(screwMesh.normals),
    indices: Array.from(screwMesh.indices),
    vertexCount: screwMesh.vertexCount,
    triangleCount: screwMesh.triangleCount,
    meta: {
      source: ".cache/golden-io/step/screw.step",
      faceCount: screwMesh.faceCount,
      isWatertight: screwMesh.isWatertight,
      surfaceTypes: screwMesh.surfaceTypes,
    },
  };

  // 3. 2D Diagrams: psse/ieee14.raw & spice/lowpass.cir (light + dark)
  const pssePath = path.resolve(CACHE_GOLDEN, "psse/ieee14.raw");
  if (!fs.existsSync(pssePath)) {
    throw new Error(`Missing cached PSS/E dataset: ${pssePath}`);
  }
  const psseRaw = fs.readFileSync(pssePath, "utf8");
  const psseParsed = parseRaw(psseRaw);
  const pssePf = solvePowerFlow(psseParsed);
  const psseGraph = buildPsseDiagram(
    psseParsed as unknown as Parameters<typeof buildPsseDiagram>[0],
    pssePf as unknown as Parameters<typeof buildPsseDiagram>[1],
  );
  const psseDiagramData = cellsToDiagramData({
    title: "IEEE 14-Bus",
    cells: psseGraph.cells as unknown as RawGraphCell[],
  });
  const psseLightSvg = renderPolyglotDiagramToSvg(psseDiagramData, { theme: "light", idPrefix: "psse-light" });
  const psseDarkSvg = renderPolyglotDiagramToSvg(psseDiagramData, { theme: "dark", idPrefix: "psse-dark" });

  const spicePath = path.resolve(CACHE_GOLDEN, "spice/lowpass.cir");
  if (!fs.existsSync(spicePath)) {
    throw new Error(`Missing cached SPICE dataset: ${spicePath}`);
  }
  const spiceCir = fs.readFileSync(spicePath, "utf8");
  const spiceCircuit = parseSpice(spiceCir);
  const spiceGraph = buildSpiceDiagram(spiceCircuit as unknown as Parameters<typeof buildSpiceDiagram>[0]);
  const spiceDiagramData = cellsToDiagramData({
    title: spiceGraph.title,
    cells: spiceGraph.cells as unknown as RawGraphCell[],
  });
  const spiceLightSvg = renderPolyglotDiagramToSvg(spiceDiagramData, { theme: "light", idPrefix: "spice-light" });
  const spiceDarkSvg = renderPolyglotDiagramToSvg(spiceDiagramData, { theme: "dark", idPrefix: "spice-dark" });
  const spiceNativeDarkSvg = renderSpiceSvg(spiceCircuit as unknown as Parameters<typeof renderSpiceSvg>[0]);

  const diagrams: DiagramPayload[] = [
    { id: "psse-light", label: "PSS/E IEEE 14-Bus (Light)", theme: "light", svg: psseLightSvg },
    { id: "psse-dark", label: "PSS/E IEEE 14-Bus (Dark)", theme: "dark", svg: psseDarkSvg },
    { id: "spice-light", label: "SPICE Lowpass (Light)", theme: "light", svg: spiceLightSvg },
    { id: "spice-dark", label: "SPICE Lowpass (Dark)", theme: "dark", svg: spiceDarkSvg },
    { id: "spice-native-dark", label: "SPICE Lowpass (renderSpiceSvg Dark)", theme: "dark", svg: spiceNativeDarkSvg },
  ];

  return {
    csg: csgPayload,
    screw: screwPayload,
    diagrams,
    prepDurationMs: Math.round(performance.now() - t0),
  };
}

// ── HTML Pages Served to Headless Chromium ──────────────────────────────────

function build3DHtmlPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <link rel="icon" href="data:," />
  <title>ModelScript Live WebGL 3D PBR Verification</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      background: #090d16;
      color: #e2e8f0;
      font-family: system-ui, -apple-system, sans-serif;
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 700; }
    .subtitle { color: #94a3b8; font-size: 13px; margin-bottom: 18px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
    .panel {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 10px;
      padding: 14px;
    }
    .panel-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      margin-bottom: 10px;
    }
    .panel-title { font-weight: 700; font-size: 15px; color: #f8fafc; }
    .panel-meta { font-family: monospace; font-size: 12px; color: #38bdf8; }
    canvas {
      display: block;
      width: 640px;
      height: 480px;
      border-radius: 6px;
      border: 1px solid #334155;
      background: #0f172a;
    }
    .stats {
      margin-top: 10px;
      font-family: monospace;
      font-size: 12px;
      color: #cbd5e1;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <h1>ModelScript Live WebGL Three.js PBR Verification</h1>
  <div class="subtitle" id="gl-info">Initializing WebGL...</div>
  <div class="grid">
    <div class="panel">
      <div class="panel-header">
        <span class="panel-title">Scene 1: cad/csg-pbr</span>
        <span class="panel-meta" id="meta-csg">Loading...</span>
      </div>
      <canvas id="canvas-csg" width="640" height="480"></canvas>
      <div class="stats" id="stats-csg">Waiting...</div>
    </div>
    <div class="panel">
      <div class="panel-header">
        <span class="panel-title">Scene 2: cad/screw-step-webgl</span>
        <span class="panel-meta" id="meta-screw">Loading...</span>
      </div>
      <canvas id="canvas-screw" width="640" height="480"></canvas>
      <div class="stats" id="stats-screw">Waiting...</div>
    </div>
  </div>
  <script type="module">
    import * as THREE from "/vendor/three/three.module.js";

    const BG_HEX = 0x0f172a;
    const BG_R = 15, BG_G = 23, BG_B = 42;

    function buildGeometry(meshData) {
      const geometry = new THREE.BufferGeometry();
      const pos = new Float32Array(meshData.vertices);
      geometry.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      if (meshData.normals && meshData.normals.length === meshData.vertices.length) {
        const norm = new Float32Array(meshData.normals);
        geometry.setAttribute("normal", new THREE.BufferAttribute(norm, 3));
      } else {
        geometry.computeVertexNormals();
      }
      if (meshData.indices && meshData.indices.length > 0) {
        geometry.setIndex(meshData.indices);
      }
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
      return geometry;
    }

    function renderPbrScene(canvasId, meshData, materialOpts, camDirVec) {
      const canvas = document.getElementById(canvasId);
      const width = canvas.width;
      const height = canvas.height;

      const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        preserveDrawingBuffer: true,
        alpha: false,
      });
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.15;

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(BG_HEX);

      const geometry = buildGeometry(meshData);
      const material = new THREE.MeshStandardMaterial(materialOpts);
      const mesh = new THREE.Mesh(geometry, material);
      scene.add(mesh);

      const ambient = new THREE.AmbientLight(0xdbeafe, 0.45);
      scene.add(ambient);

      const keyLight = new THREE.DirectionalLight(0xffffff, 2.4);
      keyLight.position.set(50, 80, 60);
      scene.add(keyLight);

      const fillLight = new THREE.DirectionalLight(0x60a5fa, 0.9);
      fillLight.position.set(-60, -30, -40);
      scene.add(fillLight);

      const rimLight = new THREE.DirectionalLight(0xfef3c7, 0.7);
      rimLight.position.set(0, 40, -70);
      scene.add(rimLight);

      const box3 = new THREE.Box3().setFromObject(mesh);
      const sphere = new THREE.Sphere();
      box3.getBoundingSphere(sphere);
      const size = new THREE.Vector3();
      box3.getSize(size);

      const camera = new THREE.PerspectiveCamera(40, width / height, 0.01, 10000);
      const fovRad = THREE.MathUtils.degToRad(camera.fov);
      const dist = (sphere.radius / Math.sin(fovRad / 2)) * 1.32;
      const dir = new THREE.Vector3(camDirVec[0], camDirVec[1], camDirVec[2]).normalize();
      camera.position.copy(sphere.center).addScaledVector(dir, dist);
      camera.near = Math.max(0.01, sphere.radius * 0.01);
      camera.far = Math.max(100, sphere.radius * 100);
      camera.lookAt(sphere.center);
      camera.updateProjectionMatrix();

      renderer.render(scene, camera);

      const gl = renderer.getContext();
      gl.finish();
      const glError = gl.getError();

      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      const webglRenderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
      const webglVendor = dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)) : String(gl.getParameter(gl.VENDOR));
      const webglVersion = String(gl.getParameter(gl.VERSION));

      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

      let nonBgPixels = 0;
      const lumSet = new Set();
      let minLum = 255;
      let maxLum = 0;
      let sumLum = 0;

      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        const dr = Math.abs(r - BG_R);
        const dg = Math.abs(g - BG_G);
        const db = Math.abs(b - BG_B);
        if (dr > 6 || dg > 6 || db > 6) {
          nonBgPixels++;
          const lum = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
          lumSet.add(lum);
          if (lum < minLum) minLum = lum;
          if (lum > maxLum) maxLum = lum;
          sumLum += lum;
        }
      }

      const totalPixels = width * height;
      const nonBgPixelRatio = nonBgPixels / totalPixels;
      const distinctLuminances = lumSet.size;
      const meanNonBgLuminance = nonBgPixels > 0 ? sumLum / nonBgPixels : 0;
      const drawnTriangles = renderer.info.render.triangles;
      const drawCalls = renderer.info.render.calls;

      const reasons = [];
      if (glError !== 0) reasons.push("gl.getError()=" + glError);
      if (nonBgPixelRatio <= 0.05) reasons.push("nonBgPixelRatio=" + nonBgPixelRatio.toFixed(4) + " <= 0.05");
      if (distinctLuminances < 8) reasons.push("distinctLuminances=" + distinctLuminances + " < 8");
      if (drawnTriangles <= 0) reasons.push("drawnTriangles=" + drawnTriangles + " <= 0");

      const stats = {
        name: meshData.name,
        width,
        height,
        nonBgPixels,
        totalPixels,
        nonBgPixelRatio,
        distinctLuminances,
        minLuminance: nonBgPixels > 0 ? minLum : 0,
        maxLuminance: nonBgPixels > 0 ? maxLum : 0,
        meanNonBgLuminance,
        glError,
        drawnTriangles,
        drawCalls,
        boundingBoxSize: [Number(size.x.toFixed(3)), Number(size.y.toFixed(3)), Number(size.z.toFixed(3))],
        boundingSphereRadius: Number(sphere.radius.toFixed(3)),
        pass: reasons.length === 0,
        reasons,
      };

      return { stats, webglRenderer, webglVendor, webglVersion };
    }

    async function run() {
      const resp = await fetch("/api/3d-data.json");
      if (!resp.ok) throw new Error("Failed to fetch /api/3d-data.json: " + resp.status);
      const data = await resp.json();

      const csgRes = renderPbrScene(
        "canvas-csg",
        data.csg,
        { color: 0x38bdf8, metalness: 0.72, roughness: 0.28 },
        [1.1, 0.85, 1.25],
      );
      document.getElementById("meta-csg").textContent =
        "verts=" + data.csg.vertexCount + " tris=" + data.csg.triangleCount;
      document.getElementById("stats-csg").textContent =
        "nonBg=" + (csgRes.stats.nonBgPixelRatio * 100).toFixed(1) + "% | lumLevels=" +
        csgRes.stats.distinctLuminances + " | glErr=" + csgRes.stats.glError +
        " | drawnTris=" + csgRes.stats.drawnTriangles + " | " + (csgRes.stats.pass ? "PASS" : "FAIL");

      const screwRes = renderPbrScene(
        "canvas-screw",
        data.screw,
        { color: 0xcbd5e1, metalness: 0.82, roughness: 0.24 },
        [1.15, 0.75, 1.15],
      );
      document.getElementById("meta-screw").textContent =
        "verts=" + data.screw.vertexCount + " tris=" + data.screw.triangleCount;
      document.getElementById("stats-screw").textContent =
        "nonBg=" + (screwRes.stats.nonBgPixelRatio * 100).toFixed(1) + "% | lumLevels=" +
        screwRes.stats.distinctLuminances + " | glErr=" + screwRes.stats.glError +
        " | drawnTris=" + screwRes.stats.drawnTriangles + " | " + (screwRes.stats.pass ? "PASS" : "FAIL");

      document.getElementById("gl-info").textContent =
        "Renderer: " + csgRes.webglRenderer + " | Vendor: " + csgRes.webglVendor + " | " + csgRes.webglVersion;

      window.__VERIFY_3D_RESULT__ = {
        webglRenderer: csgRes.webglRenderer,
        webglVendor: csgRes.webglVendor,
        webglVersion: csgRes.webglVersion,
        scenes: [csgRes.stats, screwRes.stats],
      };
      window.__VERIFY_3D_DONE__ = true;
    }

    run().catch((err) => {
      console.error("3D verification error:", err);
      window.__VERIFY_3D_ERROR__ = String(err && err.stack ? err.stack : err);
      window.__VERIFY_3D_DONE__ = true;
    });
  </script>
</body>
</html>`;
}

function build2DHtmlPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <link rel="icon" href="data:," />
  <title>ModelScript Live DOM &amp; Canvas 2D SVG Verification</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      background: #0b1120;
      color: #e2e8f0;
      font-family: system-ui, -apple-system, sans-serif;
    }
    h1 { margin: 0 0 6px; font-size: 19px; font-weight: 700; }
    .subtitle { color: #94a3b8; font-size: 12px; margin-bottom: 14px; }
    .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 14px; }
    .card {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 8px;
      padding: 10px;
    }
    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
      font-size: 13px;
      font-weight: 600;
    }
    .badge { font-family: monospace; font-size: 11px; color: #38bdf8; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .slot {
      border: 1px solid #334155;
      border-radius: 6px;
      overflow: hidden;
      height: 190px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #020617;
    }
    .slot svg { width: 100%; height: 100%; display: block; }
    .slot canvas { width: 100%; height: 100%; display: block; object-fit: contain; }
    .stats { margin-top: 6px; font-family: monospace; font-size: 11px; color: #cbd5e1; }
  </style>
</head>
<body>
  <h1>ModelScript Live DOM &amp; HTML5 Canvas 2D Verification</h1>
  <div class="subtitle">Left: Live DOM &lt;svg&gt; | Right: Rasterized &lt;canvas&gt; (ctx.drawImage) with getImageData() RGBA sampling</div>
  <div class="grid" id="grid"></div>
  <script type="module">
    function parseViewBoxDims(svgEl) {
      const vb = svgEl.getAttribute("viewBox");
      if (vb) {
        const parts = vb.trim().split(/[\\s,]+/).map(Number);
        if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
          return { w: parts[2], h: parts[3] };
        }
      }
      const w = Number(svgEl.getAttribute("width")) || 800;
      const h = Number(svgEl.getAttribute("height")) || 600;
      return { w, h };
    }

    function loadSvgAsImage(svgText) {
      return new Promise((resolve, reject) => {
        const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          resolve(img);
        };
        img.onerror = (e) => {
          URL.revokeObjectURL(url);
          reject(new Error("Failed to decode SVG into <img>: " + String(e)));
        };
        img.src = url;
      });
    }

    async function verifyOneDiagram(item, gridEl) {
      const card = document.createElement("div");
      card.className = "card";

      const header = document.createElement("div");
      header.className = "card-header";
      const title = document.createElement("span");
      title.textContent = item.label;
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = item.theme.toUpperCase();
      header.append(title, badge);

      const row = document.createElement("div");
      row.className = "row";

      const domSlot = document.createElement("div");
      domSlot.className = "slot";
      domSlot.innerHTML = item.svg;

      const svgEl = domSlot.querySelector("svg");
      const domSvgPresent = Boolean(svgEl);
      const domSvgElements = svgEl ? svgEl.querySelectorAll("path,rect,circle,polygon,polyline,line,text").length : 0;

      const canvasSlot = document.createElement("div");
      canvasSlot.className = "slot";
      const canvas = document.createElement("canvas");
      canvas.width = 520;
      canvas.height = 340;
      canvasSlot.appendChild(canvas);

      const statsEl = document.createElement("div");
      statsEl.className = "stats";

      row.append(domSlot, canvasSlot);
      card.append(header, row, statsEl);
      gridEl.appendChild(card);

      const img = await loadSvgAsImage(item.svg);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("2D canvas context unavailable");

      // Paint expected fallback clear only if transparent check is needed? No — draw SVG directly!
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // Fill aspect-fit box so SVG background fills canvas cleanly, or cover full canvas
      const dims = svgEl ? parseViewBoxDims(svgEl) : { w: img.naturalWidth || 800, h: img.naturalHeight || 600 };
      const scale = Math.min(canvas.width / dims.w, canvas.height / dims.h);
      const drawW = Math.max(1, Math.round(dims.w * scale));
      const drawH = Math.max(1, Math.round(dims.h * scale));
      const offX = Math.floor((canvas.width - drawW) / 2);
      const offY = Math.floor((canvas.height - drawH) / 2);

      ctx.drawImage(img, offX, offY, drawW, drawH);

      // Sample inside the drawn SVG bounds [offX, offX + drawW) x [offY, offY + drawH)
      const imgData = ctx.getImageData(offX, offY, drawW, drawH);
      const d = imgData.data;

      // Sample corner pixel inside SVG bounds as background reference
      const cornerIdx = (2 * drawW + 2) * 4;
      const bgR = d[cornerIdx];
      const bgG = d[cornerIdx + 1];
      const bgB = d[cornerIdx + 2];
      const bgA = d[cornerIdx + 3];
      const bgLuminance = (0.2126 * bgR + 0.7152 * bgG + 0.0722 * bgB) / 255;

      let nonBgPixels = 0;
      const colorSet = new Set();
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        const a = d[i + 3];
        const qColor = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        colorSet.add(qColor);
        if (Math.abs(r - bgR) > 10 || Math.abs(g - bgG) > 10 || Math.abs(b - bgB) > 10 || Math.abs(a - bgA) > 10) {
          nonBgPixels++;
        }
      }

      const totalPixels = drawW * drawH;
      const nonBgPixelRatio = nonBgPixels / totalPixels;
      const reasons = [];
      if (!domSvgPresent) reasons.push("DOM <svg> missing");
      if (domSvgElements <= 0) reasons.push("DOM SVG has 0 primitives");
      if (bgA < 200) reasons.push("SVG background alpha=" + bgA + " < 200 (not opaque)");
      if (nonBgPixelRatio <= 0.05) reasons.push("nonBgPixelRatio=" + nonBgPixelRatio.toFixed(4) + " <= 0.05");
      if (item.theme === "light" && bgLuminance <= 0.7) {
        reasons.push("light theme bgLuminance=" + bgLuminance.toFixed(3) + " <= 0.7");
      }
      if (item.theme === "dark" && bgLuminance >= 0.2) {
        reasons.push("dark theme bgLuminance=" + bgLuminance.toFixed(3) + " >= 0.2");
      }

      const stat = {
        id: item.id,
        label: item.label,
        theme: item.theme,
        domSvgPresent,
        domSvgElements,
        canvasWidth: drawW,
        canvasHeight: drawH,
        bgRgba: [bgR, bgG, bgB, bgA],
        bgLuminance: Number(bgLuminance.toFixed(4)),
        nonBgPixels,
        totalPixels,
        nonBgPixelRatio: Number(nonBgPixelRatio.toFixed(4)),
        distinctColors: colorSet.size,
        pass: reasons.length === 0,
        reasons,
      };

      statsEl.textContent =
        "bgLum=" + stat.bgLuminance.toFixed(3) +
        " | nonBg=" + (stat.nonBgPixelRatio * 100).toFixed(1) + "%" +
        " | colors=" + stat.distinctColors +
        " | domPrims=" + domSvgElements +
        " | " + (stat.pass ? "PASS" : "FAIL: " + reasons.join("; "));

      return stat;
    }

    async function run() {
      const resp = await fetch("/api/2d-data.json");
      if (!resp.ok) throw new Error("Failed to fetch /api/2d-data.json: " + resp.status);
      const data = await resp.json();
      const gridEl = document.getElementById("grid");

      const diagrams = [];
      for (const item of data.diagrams) {
        diagrams.push(await verifyOneDiagram(item, gridEl));
      }

      window.__VERIFY_2D_RESULT__ = { diagrams };
      window.__VERIFY_2D_DONE__ = true;
    }

    run().catch((err) => {
      console.error("2D verification error:", err);
      window.__VERIFY_2D_ERROR__ = String(err && err.stack ? err.stack : err);
      window.__VERIFY_2D_DONE__ = true;
    });
  </script>
</body>
</html>`;
}

// ── Ephemeral HTTP Server ───────────────────────────────────────────────────

async function startHttpServer(payloads: {
  csg: MeshPayload;
  screw: MeshPayload;
  diagrams: DiagramPayload[];
}): Promise<{ server: http.Server; baseUrl: string }> {
  const html3d = build3DHtmlPage();
  const html2d = build2DHtmlPage();
  const json3d = JSON.stringify({ csg: payloads.csg, screw: payloads.screw });
  const json2d = JSON.stringify({ diagrams: payloads.diagrams });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (pathname === "/3d" || pathname === "/3d.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html3d);
      return;
    }
    if (pathname === "/2d" || pathname === "/2d.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html2d);
      return;
    }
    if (pathname === "/api/3d-data.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(json3d);
      return;
    }
    if (pathname === "/api/2d-data.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(json2d);
      return;
    }
    if (pathname.startsWith("/vendor/three/")) {
      const rel = pathname.slice("/vendor/three/".length);
      const resolved = path.resolve(THREE_BUILD_DIR, rel);
      if (!resolved.startsWith(THREE_BUILD_DIR + path.sep) || !fs.existsSync(resolved)) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      fs.createReadStream(resolved).pipe(res);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind ephemeral HTTP server");
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

// ── Minimal Native CDP Client over Node 24 WebSocket ────────────────────────

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private eventHandlers = new Map<string, Array<(params: Record<string, unknown>) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      const msg = JSON.parse(raw) as CdpMessage;
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      } else if (msg.method) {
        const handlers = this.eventHandlers.get(msg.method);
        if (handlers) {
          for (const h of handlers) h(msg.params ?? {});
        }
      }
    });
  }

  public static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ws.removeEventListener("error", onError);
        resolve();
      };
      const onError = (e: Event) => {
        ws.removeEventListener("open", onOpen);
        reject(new Error(`CDP WebSocket connection failed: ${String(e)}`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
    });
    return new CdpClient(ws);
  }

  public on(method: string, handler: (params: Record<string, unknown>) => void): void {
    const list = this.eventHandlers.get(method) ?? [];
    list.push(handler);
    this.eventHandlers.set(method, list);
  }

  public send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  public async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res["exceptionDetails"]) {
      throw new Error(`Runtime.evaluate exception: ${JSON.stringify(res["exceptionDetails"])}`);
    }
    const resultObj = res["result"] as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  public close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
  }
}

async function launchHeadlessChromium(userDataDir: string): Promise<{
  proc: ChildProcess;
  debugPort: number;
}> {
  if (!fs.existsSync(CHROMIUM_BIN)) {
    throw new Error(`Chromium binary not found at ${CHROMIUM_BIN}`);
  }

  const args = [
    "--headless",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--window-size=1440,900",
    "about:blank",
  ];

  const proc = spawn(CHROMIUM_BIN, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const wsEndpoint = await new Promise<string>((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chromium DevTools endpoint. stderr=${stderrBuf}`));
    }, 15000);

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });

    proc.once("exit", (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited prematurely (code=${code}, sig=${sig}). stderr=${stderrBuf}`));
    });
  });

  const debugPort = Number(new URL(wsEndpoint).port);
  return { proc, debugPort };
}

async function getPageWsUrl(debugPort: number): Promise<string> {
  const resp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  if (!resp.ok) {
    throw new Error(`Failed to query /json/list: ${resp.status}`);
  }
  const targets = (await resp.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error(`No page WebSocket target found in /json/list: ${JSON.stringify(targets)}`);
  }
  return pageTarget.webSocketDebuggerUrl;
}

async function waitForGlobalFlag(cdp: CdpClient, flagExpr: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const done = await cdp.evaluate<boolean>(`Boolean(${flagExpr})`);
    if (done) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${flagExpr}`);
}

// ── Main Runner ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const tStart = performance.now();
  fs.mkdirSync(RENDER_OUT_DIR, { recursive: true });

  console.log("1. Preparing real ModelScript CAD 3D & 2D diagram payloads...");
  const payloads = await buildVerificationPayloads();
  console.log(
    `   Payloads ready in ${payloads.prepDurationMs}ms: ` +
      `csg(${payloads.csg.vertexCount}v/${payloads.csg.triangleCount}t), ` +
      `screw(${payloads.screw.vertexCount}v/${payloads.screw.triangleCount}t), ` +
      `diagrams(${payloads.diagrams.length})`,
  );

  const { server, baseUrl } = await startHttpServer(payloads);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-chromium-webgl-"));
  let chromiumProc: ChildProcess | null = null;
  let cdp: CdpClient | null = null;

  const browserErrors: BrowserConsoleEntry[] = [];
  const warnings: BrowserConsoleEntry[] = [];

  try {
    console.log(`2. Launching headless Chromium (${CHROMIUM_BIN}) with SwiftShader WebGL...`);
    const launched = await launchHeadlessChromium(userDataDir);
    chromiumProc = launched.proc;
    const pageWsUrl = await getPageWsUrl(launched.debugPort);
    cdp = await CdpClient.connect(pageWsUrl);

    cdp.on("Runtime.exceptionThrown", (params) => {
      const details = params["exceptionDetails"] as { text?: string; exception?: { description?: string } } | undefined;
      const text = details?.exception?.description ?? details?.text ?? JSON.stringify(params);
      browserErrors.push({ source: "Runtime.exceptionThrown", level: "error", text });
    });

    cdp.on("Log.entryAdded", (params) => {
      const entry = params["entry"] as { level?: string; source?: string; text?: string } | undefined;
      const level = entry?.level ?? "info";
      const text = entry?.text ?? "";
      if (level === "error") {
        browserErrors.push({ source: `Log:${entry?.source ?? "unknown"}`, level, text });
      } else if (level === "warning") {
        warnings.push({ source: `Log:${entry?.source ?? "unknown"}`, level, text });
      }
    });

    cdp.on("Runtime.consoleAPICalled", (params) => {
      const type = String(params["type"] ?? "log");
      const args = (params["args"] as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
      const text = args.map((a) => a.description ?? (a.value !== undefined ? String(a.value) : "")).join(" ");
      if (type === "error") {
        browserErrors.push({ source: "console.error", level: "error", text });
      } else if (type === "warning") {
        warnings.push({ source: "console.warn", level: "warning", text });
      }
    });

    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // ── Navigate & Verify 3D WebGL Scenes ──
    console.log("3. Verifying live WebGL 3D PBR scenes (cad/csg-pbr + cad/screw-step-webgl)...");
    await cdp.send("Page.navigate", { url: `${baseUrl}/3d` });
    await waitForGlobalFlag(cdp, "window.__VERIFY_3D_DONE__", 25000);

    const err3d = await cdp.evaluate<string | undefined>("window.__VERIFY_3D_ERROR__");
    if (err3d) {
      throw new Error(`3D page script failed: ${err3d}`);
    }
    const res3d = await cdp.evaluate<Browser3DEvalResult>("window.__VERIFY_3D_RESULT__");
    const shot3d = await cdp.send("Page.captureScreenshot", { format: "png" });
    const shot3dPath = path.resolve(RENDER_OUT_DIR, "webgl-cad-3d.png");
    fs.writeFileSync(shot3dPath, Buffer.from(String(shot3d["data"]), "base64"));

    // ── Navigate & Verify 2D Live DOM + Canvas Rasterization ──
    console.log("4. Verifying live 2D DOM SVGs + HTML5 <canvas> rasterization...");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 1100,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: `${baseUrl}/2d` });
    await waitForGlobalFlag(cdp, "window.__VERIFY_2D_DONE__", 25000);

    const err2d = await cdp.evaluate<string | undefined>("window.__VERIFY_2D_ERROR__");
    if (err2d) {
      throw new Error(`2D page script failed: ${err2d}`);
    }
    const res2d = await cdp.evaluate<Browser2DEvalResult>("window.__VERIFY_2D_RESULT__");
    const shot2d = await cdp.send("Page.captureScreenshot", { format: "png" });
    const shot2dPath = path.resolve(RENDER_OUT_DIR, "webgl-diagram-2d.png");
    fs.writeFileSync(shot2dPath, Buffer.from(String(shot2d["data"]), "base64"));

    // ── Aggregate Assertions ──
    const failures: string[] = [];
    if (browserErrors.length > 0) {
      failures.push(
        `Browser reported ${browserErrors.length} error(s): ${browserErrors.map((e) => e.text).join(" | ")}`,
      );
    }
    for (const s of res3d.scenes) {
      if (!s.pass) failures.push(`3D ${s.name}: ${s.reasons.join("; ")}`);
    }
    for (const d of res2d.diagrams) {
      if (!d.pass) failures.push(`2D ${d.id}: ${d.reasons.join("; ")}`);
    }

    // Also verify light vs dark contrast pairs explicitly
    const byId = new Map(res2d.diagrams.map((d) => [d.id, d]));
    const psseLight = byId.get("psse-light");
    const psseDark = byId.get("psse-dark");
    if (!psseLight || !psseDark || psseLight.bgLuminance - psseDark.bgLuminance < 0.5) {
      failures.push("psse light/dark luminance contrast check failed");
    }
    const spiceLight = byId.get("spice-light");
    const spiceDark = byId.get("spice-dark");
    if (!spiceLight || !spiceDark || spiceLight.bgLuminance - spiceDark.bgLuminance < 0.5) {
      failures.push("spice light/dark luminance contrast check failed");
    }

    const durationMs = Math.round(performance.now() - tStart);
    const report: VerificationReport = {
      generatedAt: new Date().toISOString(),
      durationMs,
      chromiumPath: CHROMIUM_BIN,
      webglRenderer: res3d.webglRenderer,
      webglVendor: res3d.webglVendor,
      webglVersion: res3d.webglVersion,
      browserErrors,
      warnings,
      scenes3d: res3d.scenes,
      diagrams2d: res2d.diagrams,
      screenshots: {
        cad3d: path.relative(REPO_ROOT, shot3dPath),
        diagram2d: path.relative(REPO_ROOT, shot2dPath),
      },
      pass: failures.length === 0,
      failures,
    };

    const reportPath = path.resolve(RENDER_OUT_DIR, "browser-webgl-report.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");

    console.log("");
    console.log("=== Headless Chromium WebGL & Canvas 2D Verification Summary ===");
    console.log(`WebGL Renderer : ${report.webglRenderer}`);
    console.log(`WebGL Vendor   : ${report.webglVendor}`);
    console.log(`WebGL Version  : ${report.webglVersion}`);
    console.log(`Browser Errors : ${report.browserErrors.length}`);
    for (const s of report.scenes3d) {
      console.log(
        `[3D] ${s.name.padEnd(22)} | ${s.pass ? "PASS" : "FAIL"} | ` +
          `nonBg=${(s.nonBgPixelRatio * 100).toFixed(2)}% (${s.nonBgPixels}/${s.totalPixels}) | ` +
          `lumLevels=${s.distinctLuminances} [${s.minLuminance}..${s.maxLuminance}] | ` +
          `tris=${s.drawnTriangles} | glErr=${s.glError}`,
      );
    }
    for (const d of report.diagrams2d) {
      console.log(
        `[2D] ${d.id.padEnd(22)} | ${d.pass ? "PASS" : "FAIL"} | ` +
          `theme=${d.theme.padEnd(5)} | bgLum=${d.bgLuminance.toFixed(3)} | ` +
          `nonBg=${(d.nonBgPixelRatio * 100).toFixed(2)}% | colors=${d.distinctColors} | domPrims=${d.domSvgElements}`,
      );
    }
    console.log(`Screenshots    : ${report.screenshots.cad3d}, ${report.screenshots.diagram2d}`);
    console.log(`JSON Report    : ${path.relative(REPO_ROOT, reportPath)}`);
    console.log(`Total Duration : ${durationMs}ms | Overall: ${report.pass ? "PASS" : "FAIL"}`);

    if (!report.pass) {
      console.error("Failures:", failures);
      process.exitCode = 1;
    }
  } finally {
    cdp?.close();
    if (chromiumProc && chromiumProc.exitCode === null) {
      chromiumProc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 250));
      if (chromiumProc.exitCode === null) {
        chromiumProc.kill("SIGKILL");
      }
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

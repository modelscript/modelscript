// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Pure-TypeScript PNG Encoder & Software Z-Buffer Orthographic Rasterizer.
 *
 * Zero-dependency RGBA-to-PNG encoder (`node:zlib` deflate + IEEE 802.3 CRC32) paired
 * with a multi-view scanline Z-buffer triangle rasterizer for vision-language MCP
 * inspection (`cad_scad_render_views` PNG output) without headless browsers or native Cairo/Skia.
 */

import { deflateSync } from "node:zlib";
import type { ManifoldSurfaceMesh } from "./manifold-worker.js";
import {
  analyzeMeshQuality,
  type MeshQualityMetrics,
  type OrthographicRenderOptions,
  type OrthographicViewName,
} from "./orthographic-render.js";
import { computeCrc32 } from "./utils/crc32.js";

export interface OrthographicPngRenderResult {
  readonly pngBase64: string;
  readonly pngBytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly metrics: MeshQualityMetrics;
}

interface Vec3Tuple {
  x: number;
  y: number;
  z: number;
}

interface RasterTriangle {
  sx0: number;
  sy0: number;
  z0: number;
  sx1: number;
  sy1: number;
  z1: number;
  sx2: number;
  sy2: number;
  z2: number;
  r: number;
  g: number;
  b: number;
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const DEFAULT_VIEWS: readonly OrthographicViewName[] = ["iso", "front", "top", "right"];

// Minimal 5x7 uppercase bitmap glyphs for panel labels & AABB readouts
const FONT_5X7: Record<string, readonly number[]> = {
  " ": [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  "3": [0x1e, 0x01, 0x01, 0x0e, 0x01, 0x01, 0x1e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x10, 0x1e, 0x01, 0x01, 0x1e],
  "6": [0x0e, 0x10, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x01, 0x0e],
  "(": [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ")": [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  "+": [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  "-": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  ".": [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  ":": [0x00, 0x06, 0x06, 0x00, 0x06, 0x06, 0x00],
};

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(4 + 4 + data.length + 4);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const crc = computeCrc32(chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return chunk;
}

/**
 * Encodes an RGBA8888 pixel buffer into a valid PNG byte stream using `node:zlib` deflate
 * and IEEE 802.3 CRC-32 chunk checksums.
 */
export function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  if (!Number.isInteger(width) || width <= 0) {
    throw new Error(`Invalid PNG width: ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid PNG height: ${height}`);
  }
  const expectedLength = width * height * 4;
  if (rgba.length !== expectedLength) {
    throw new Error(`RGBA buffer length ${rgba.length} does not match ${width}x${height}x4 (${expectedLength}).`);
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  const rowStride = width * 4;
  const rawScanlines = new Uint8Array(height * (1 + rowStride));
  for (let y = 0; y < height; y++) {
    const dstOffset = y * (1 + rowStride);
    rawScanlines[dstOffset] = 0; // Filter type 0 (None)
    const srcStart = y * rowStride;
    rawScanlines.set(rgba.subarray(srcStart, srcStart + rowStride), dstOffset + 1);
  }

  const compressed = deflateSync(rawScanlines);
  const ihdrChunk = makePngChunk("IHDR", ihdr);
  const idatChunk = makePngChunk(
    "IDAT",
    new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
  );
  const iendChunk = makePngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
  let offset = 0;
  out.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.length;
  out.set(ihdrChunk, offset);
  offset += ihdrChunk.length;
  out.set(idatChunk, offset);
  offset += idatChunk.length;
  out.set(iendChunk, offset);
  return out;
}

function parseHexRgb(hex: string): [number, number, number] {
  const cleaned = hex.replace(/^#/, "");
  if (cleaned.length === 6) {
    const r = Number.parseInt(cleaned.slice(0, 2), 16);
    const g = Number.parseInt(cleaned.slice(2, 4), 16);
    const b = Number.parseInt(cleaned.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b];
    }
  }
  return [96, 165, 250];
}

function getViewBasis(view: OrthographicViewName): {
  right: Vec3Tuple;
  up: Vec3Tuple;
  forward: Vec3Tuple;
  label: string;
} {
  switch (view) {
    case "front":
      return {
        right: { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        forward: { x: 0, y: -1, z: 0 },
        label: "FRONT (-Y)",
      };
    case "back":
      return {
        right: { x: -1, y: 0, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        forward: { x: 0, y: 1, z: 0 },
        label: "BACK (+Y)",
      };
    case "right":
      return {
        right: { x: 0, y: 1, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        forward: { x: 1, y: 0, z: 0 },
        label: "RIGHT (+X)",
      };
    case "left":
      return {
        right: { x: 0, y: -1, z: 0 },
        up: { x: 0, y: 0, z: 1 },
        forward: { x: -1, y: 0, z: 0 },
        label: "LEFT (-X)",
      };
    case "top":
      return {
        right: { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        forward: { x: 0, y: 0, z: 1 },
        label: "TOP (+Z)",
      };
    case "iso":
    default: {
      const fx = 1;
      const fy = -1;
      const fz = 0.85;
      const fLen = Math.hypot(fx, fy, fz);
      const forward = { x: fx / fLen, y: fy / fLen, z: fz / fLen };
      const rx = -forward.y;
      const ry = forward.x;
      const rLen = Math.hypot(rx, ry) || 1;
      const right = { x: rx / rLen, y: ry / rLen, z: 0 };
      const up = {
        x: forward.y * right.z - forward.z * right.y,
        y: forward.z * right.x - forward.x * right.z,
        z: forward.x * right.y - forward.y * right.x,
      };
      return { right, up, forward, label: "ISOMETRIC" };
    }
  }
}

function setPixel(
  rgba: Uint8Array,
  totalW: number,
  totalH: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
): void {
  if (x < 0 || x >= totalW || y < 0 || y >= totalH) return;
  const idx = (y * totalW + x) * 4;
  rgba[idx] = r;
  rgba[idx + 1] = g;
  rgba[idx + 2] = b;
  rgba[idx + 3] = 255;
}

function drawBitmapText(
  rgba: Uint8Array,
  totalW: number,
  totalH: number,
  startX: number,
  startY: number,
  text: string,
  rgb: readonly [number, number, number],
  scale = 1,
): void {
  const upper = text.toUpperCase();
  let cursorX = startX;
  for (let i = 0; i < upper.length; i++) {
    const ch = upper[i]!;
    const glyph = FONT_5X7[ch] ?? FONT_5X7[" "]!;
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row] ?? 0;
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) !== 0) {
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              setPixel(
                rgba,
                totalW,
                totalH,
                cursorX + col * scale + sx,
                startY + row * scale + sy,
                rgb[0],
                rgb[1],
                rgb[2],
              );
            }
          }
        }
      }
    }
    cursorX += 6 * scale;
  }
}

function drawPanelBorder(
  rgba: Uint8Array,
  totalW: number,
  totalH: number,
  ox: number,
  oy: number,
  panelW: number,
  panelH: number,
  rgb: readonly [number, number, number],
): void {
  for (let x = 0; x < panelW; x++) {
    setPixel(rgba, totalW, totalH, ox + x, oy, rgb[0], rgb[1], rgb[2]);
    setPixel(rgba, totalW, totalH, ox + x, oy + panelH - 1, rgb[0], rgb[1], rgb[2]);
  }
  for (let y = 0; y < panelH; y++) {
    setPixel(rgba, totalW, totalH, ox, oy + y, rgb[0], rgb[1], rgb[2]);
    setPixel(rgba, totalW, totalH, ox + panelW - 1, oy + y, rgb[0], rgb[1], rgb[2]);
  }
}

function rasterizeTriangleZBuffer(
  rgba: Uint8Array,
  totalW: number,
  ox: number,
  oy: number,
  panelW: number,
  panelH: number,
  zBuffer: Float32Array,
  tri: RasterTriangle,
): void {
  const { sx0, sy0, z0, sx1, sy1, z1, sx2, sy2, z2, r, g, b } = tri;

  const minX = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)));
  const maxX = Math.min(panelW - 1, Math.ceil(Math.max(sx0, sx1, sx2)));
  const minY = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)));
  const maxY = Math.min(panelH - 1, Math.ceil(Math.max(sy0, sy1, sy2)));

  if (minX > maxX || minY > maxY) return;

  const area = (sx1 - sx0) * (sy2 - sy0) - (sy1 - sy0) * (sx2 - sx0);
  if (Math.abs(area) < 1e-6) return;
  const invArea = 1 / area;
  const sign = area > 0 ? 1 : -1;

  for (let py = minY; py <= maxY; py++) {
    const cy = py + 0.5;
    for (let px = minX; px <= maxX; px++) {
      const cx = px + 0.5;

      const e0 = ((sx2 - sx1) * (cy - sy1) - (sy2 - sy1) * (cx - sx1)) * sign;
      if (e0 < -1e-4) continue;
      const e1 = ((sx0 - sx2) * (cy - sy2) - (sy0 - sy2) * (cx - sx2)) * sign;
      if (e1 < -1e-4) continue;
      const e2 = ((sx1 - sx0) * (cy - sy0) - (sy1 - sy0) * (cx - sx0)) * sign;
      if (e2 < -1e-4) continue;

      const w0 = e0 * sign * invArea;
      const w1 = e1 * sign * invArea;
      const w2 = e2 * sign * invArea;

      const z = w0 * z0 + w1 * z1 + w2 * z2;
      const zIdx = py * panelW + px;
      if (z > zBuffer[zIdx]!) {
        zBuffer[zIdx] = z;
        const pIdx = ((oy + py) * totalW + (ox + px)) * 4;
        rgba[pIdx] = r;
        rgba[pIdx + 1] = g;
        rgba[pIdx + 2] = b;
        rgba[pIdx + 3] = 255;
      }
    }
  }
}

function rasterizePanel(
  rgba: Uint8Array,
  totalW: number,
  totalH: number,
  ox: number,
  oy: number,
  panelW: number,
  panelH: number,
  mesh: ManifoldSurfaceMesh,
  metrics: MeshQualityMetrics,
  view: OrthographicViewName,
  showDimensions: boolean,
  baseRgb: readonly [number, number, number],
  borderRgb: readonly [number, number, number],
): void {
  drawPanelBorder(rgba, totalW, totalH, ox, oy, panelW, panelH, borderRgb);
  const basis = getViewBasis(view);
  drawBitmapText(rgba, totalW, totalH, ox + 10, oy + 10, basis.label, [203, 213, 225], 1);

  if (metrics.triangleCount === 0) {
    drawBitmapText(
      rgba,
      totalW,
      totalH,
      ox + Math.max(10, Math.floor(panelW / 2) - 30),
      oy + Math.floor(panelH / 2) - 4,
      "EMPTY MESH",
      [148, 163, 184],
      1,
    );
    return;
  }

  const { vertices, indices } = mesh;
  const cx = (metrics.aabb.min[0] + metrics.aabb.max[0]) * 0.5;
  const cy = (metrics.aabb.min[1] + metrics.aabb.max[1]) * 0.5;
  const cz = (metrics.aabb.min[2] + metrics.aabb.max[2]) * 0.5;

  const lx = -0.35;
  const ly = 0.55;
  const lz = 0.75;
  const lLen = Math.hypot(lx, ly, lz);
  const lightDir = { x: lx / lLen, y: ly / lLen, z: lz / lLen };

  const projectPoint = (vx: number, vy: number, vz: number): [number, number, number] => {
    const dx = vx - cx;
    const dy = vy - cy;
    const dz = vz - cz;
    return [
      dx * basis.right.x + dy * basis.right.y + dz * basis.right.z,
      dx * basis.up.x + dy * basis.up.y + dz * basis.up.z,
      dx * basis.forward.x + dy * basis.forward.y + dz * basis.forward.z,
    ];
  };

  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;

  const rawTris: Array<{
    p0: [number, number, number];
    p1: [number, number, number];
    p2: [number, number, number];
    r: number;
    g: number;
    b: number;
  }> = [];

  const allowDoubleSided = !metrics.isWatertight;

  for (let t = 0; t < metrics.triangleCount; t++) {
    const ia = indices[t * 3]! * 3;
    const ib = indices[t * 3 + 1]! * 3;
    const ic = indices[t * 3 + 2]! * 3;

    const p0 = projectPoint(vertices[ia]!, vertices[ia + 1]!, vertices[ia + 2]!);
    const p1 = projectPoint(vertices[ib]!, vertices[ib + 1]!, vertices[ib + 2]!);
    const p2 = projectPoint(vertices[ic]!, vertices[ic + 1]!, vertices[ic + 2]!);

    if (p0[0] < minU) minU = p0[0];
    if (p0[0] > maxU) maxU = p0[0];
    if (p1[0] < minU) minU = p1[0];
    if (p1[0] > maxU) maxU = p1[0];
    if (p2[0] < minU) minU = p2[0];
    if (p2[0] > maxU) maxU = p2[0];

    if (p0[1] < minV) minV = p0[1];
    if (p0[1] > maxV) maxV = p0[1];
    if (p1[1] < minV) minV = p1[1];
    if (p1[1] > maxV) maxV = p1[1];
    if (p2[1] < minV) minV = p2[1];
    if (p2[1] > maxV) maxV = p2[1];

    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0];
    const vy = p2[1] - p0[1];
    const vz = p2[2] - p0[2];

    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-12) continue;

    if (nz <= 0 && !allowDoubleSided) continue;

    const sign = nz >= 0 ? 1 : -1;
    const invLen = sign / nLen;
    const ndotl = Math.max(0, nx * invLen * lightDir.x + ny * invLen * lightDir.y + nz * invLen * lightDir.z);
    const intensity = Math.max(0.18, Math.min(1.0, 0.28 + 0.72 * ndotl));

    rawTris.push({
      p0,
      p1,
      p2,
      r: Math.round(baseRgb[0] * intensity),
      g: Math.round(baseRgb[1] * intensity),
      b: Math.round(baseRgb[2] * intensity),
    });
  }

  const spanU = Math.max(1e-6, maxU - minU);
  const spanV = Math.max(1e-6, maxV - minV);
  const padX = 24;
  const padTop = 28;
  const padBottom = showDimensions ? 28 : 16;
  const availW = Math.max(10, panelW - padX * 2);
  const availH = Math.max(10, panelH - padTop - padBottom);
  const scale = Math.min(availW / spanU, availH / spanV);

  const midU = (minU + maxU) * 0.5;
  const midV = (minV + maxV) * 0.5;
  const centerX = panelW * 0.5;
  const centerY = padTop + availH * 0.5;

  const toSx = (u: number): number => centerX + (u - midU) * scale;
  const toSy = (v: number): number => centerY - (v - midV) * scale;

  const zBuffer = new Float32Array(panelW * panelH);
  zBuffer.fill(-Infinity);

  for (const tri of rawTris) {
    rasterizeTriangleZBuffer(rgba, totalW, ox, oy, panelW, panelH, zBuffer, {
      sx0: toSx(tri.p0[0]),
      sy0: toSy(tri.p0[1]),
      z0: tri.p0[2],
      sx1: toSx(tri.p1[0]),
      sy1: toSy(tri.p1[1]),
      z1: tri.p1[2],
      sx2: toSx(tri.p2[0]),
      sy2: toSy(tri.p2[1]),
      z2: tri.p2[2],
      r: tri.r,
      g: tri.g,
      b: tri.b,
    });
  }

  if (showDimensions) {
    const [sx, sy, sz] = metrics.aabb.size;
    const dimText = `AABB: ${sx.toFixed(1)} X ${sy.toFixed(1)} X ${sz.toFixed(1)}`;
    const textW = dimText.length * 6;
    const textX = Math.max(8, Math.floor((panelW - textW) * 0.5));
    drawBitmapText(rgba, totalW, totalH, ox + textX, oy + panelH - 15, dimText, [148, 163, 184], 1);
  }
}

/**
 * Renders a {@link ManifoldSurfaceMesh} into a multi-view orthographic PNG contact sheet
 * (default 2x2 grid: `iso`, `front`, `top`, `right`) via software scanline Z-buffer rasterization.
 */
export function renderMeshOrthographicPng(
  mesh: ManifoldSurfaceMesh,
  options: OrthographicRenderOptions = {},
): OrthographicPngRenderResult {
  const views = options.views && options.views.length > 0 ? options.views : DEFAULT_VIEWS;
  const panelW = options.width ?? 360;
  const panelH = options.height ?? 300;
  const showDimensions = options.showDimensions ?? true;
  const bgRgb = parseHexRgb(options.backgroundColor ?? "#0f172a");
  const baseRgb = parseHexRgb(options.baseColor ?? "#60a5fa");
  const borderRgb = parseHexRgb(options.strokeColor ?? "#334155");

  const metrics = analyzeMeshQuality(mesh);
  const cols = views.length === 1 ? 1 : 2;
  const rows = Math.ceil(views.length / cols);
  const width = cols * panelW;
  const height = rows * panelH;

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = bgRgb[0];
    rgba[i + 1] = bgRgb[1];
    rgba[i + 2] = bgRgb[2];
    rgba[i + 3] = 255;
  }

  for (let i = 0; i < views.length; i++) {
    const viewName = views[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * panelW;
    const oy = row * panelH;
    rasterizePanel(
      rgba,
      width,
      height,
      ox,
      oy,
      panelW,
      panelH,
      mesh,
      metrics,
      viewName,
      showDimensions,
      baseRgb,
      borderRgb,
    );
  }

  const pngBytes = encodeRgbaToPng(rgba, width, height);
  const pngBase64 = Buffer.from(pngBytes).toString("base64");

  return {
    pngBase64,
    pngBytes,
    width,
    height,
    metrics,
  };
}

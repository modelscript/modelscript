// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Generates calibrated metric-scale Niantic SPZ v2 starter 3D Gaussian Splat
// environments (`atrium.spz`, `warehouse.spz`, `office.spz`, `outdoors.spz`,
// `dark-lab.spz`) in `apps/web/public/splats/` with floor at `y = 0` and an
// unobstructed central plinth/podium zone.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

interface SplatPoint {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  r: number;
  g: number;
  b: number;
  a: number;
}

const SPZ_MAGIC = 0x5053474e; // 'NGSP'
const SPZ_VERSION = 2;
const SH_C0 = 0.28209479177387814;
const SPZ_COLOR_SCALE = 0.15;

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function clampInt24(v: number): number {
  return Math.max(-0x800000, Math.min(0x7fffff, Math.round(v)));
}

function writeInt24LE(buf: Uint8Array, offset: number, val: number): void {
  const c = clampInt24(val);
  buf[offset] = c & 0xff;
  buf[offset + 1] = (c >> 8) & 0xff;
  buf[offset + 2] = (c >> 16) & 0xff;
}

/** Encodes an array of 3D Gaussian splats into a gzip-compressed Niantic SPZ v2 buffer. */
function encodeSpzV2(splats: readonly SplatPoint[], fractionalBits = 12): Uint8Array {
  const n = splats.length;
  const headerSize = 16;
  const rawSize = headerSize + n * (9 + 1 + 3 + 3 + 3);
  const raw = new Uint8Array(rawSize);
  const view = new DataView(raw.buffer);

  view.setUint32(0, SPZ_MAGIC, true);
  view.setUint32(4, SPZ_VERSION, true);
  view.setUint32(8, n, true);
  view.setUint8(12, 0); // shDegree = 0 (DC only)
  view.setUint8(13, fractionalBits);
  view.setUint8(14, 1); // antialiased flag
  view.setUint8(15, 0);

  const posScale = 1 << fractionalBits;
  const posOffset = headerSize;
  const alphaOffset = posOffset + n * 9;
  const colorOffset = alphaOffset + n;
  const scaleOffset = colorOffset + n * 3;
  const rotOffset = scaleOffset + n * 3;

  for (let i = 0; i < n; i++) {
    const s = splats[i]!;
    const pBase = posOffset + i * 9;
    writeInt24LE(raw, pBase, s.x * posScale);
    writeInt24LE(raw, pBase + 3, s.y * posScale);
    writeInt24LE(raw, pBase + 6, s.z * posScale);

    raw[alphaOffset + i] = clampByte(s.a * 255);

    const cBase = colorOffset + i * 3;
    const shR = (s.r - 0.5) / SH_C0;
    const shG = (s.g - 0.5) / SH_C0;
    const shB = (s.b - 0.5) / SH_C0;
    raw[cBase] = clampByte(127.5 + shR * SPZ_COLOR_SCALE * 255);
    raw[cBase + 1] = clampByte(127.5 + shG * SPZ_COLOR_SCALE * 255);
    raw[cBase + 2] = clampByte(127.5 + shB * SPZ_COLOR_SCALE * 255);

    const sBase = scaleOffset + i * 3;
    raw[sBase] = clampByte((Math.log(Math.max(1e-5, s.sx)) + 10) * 16);
    raw[sBase + 1] = clampByte((Math.log(Math.max(1e-5, s.sy)) + 10) * 16);
    raw[sBase + 2] = clampByte((Math.log(Math.max(1e-5, s.sz)) + 10) * 16);

    const qLen = Math.hypot(s.qx, s.qy, s.qz, s.qw) || 1;
    const sign = s.qw < 0 ? -1 : 1;
    const rBase = rotOffset + i * 3;
    raw[rBase] = clampByte(((s.qx * sign) / qLen) * 127.5 + 128);
    raw[rBase + 1] = clampByte(((s.qy * sign) / qLen) * 127.5 + 128);
    raw[rBase + 2] = clampByte(((s.qz * sign) / qLen) * 127.5 + 128);
  }

  return gzipSync(raw, { level: 9 });
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function hexRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [r, g, b];
}

function jitterColor(
  base: readonly [number, number, number],
  rng: () => number,
  amount = 0.04,
): [number, number, number] {
  const d = (rng() - 0.5) * 2 * amount;
  return [
    Math.max(0, Math.min(1, base[0] + d)),
    Math.max(0, Math.min(1, base[1] + d)),
    Math.max(0, Math.min(1, base[2] + d)),
  ];
}

function pushDiscFloor(
  out: SplatPoint[],
  rng: () => number,
  opts: {
    minRadius: number;
    maxRadius: number;
    count: number;
    baseHex: string;
    accentHex?: string;
    splatRadius?: number;
    yFn?: (x: number, z: number) => number;
  },
): void {
  const base = hexRgb(opts.baseHex);
  const accent = opts.accentHex ? hexRgb(opts.accentHex) : base;
  const sr = opts.splatRadius ?? 0.55;
  for (let i = 0; i < opts.count; i++) {
    const t = Math.sqrt(rng());
    const r = opts.minRadius + t * (opts.maxRadius - opts.minRadius);
    const theta = rng() * Math.PI * 2;
    const x = Math.cos(theta) * r;
    const z = Math.sin(theta) * r - 1.5;
    const y = opts.yFn ? opts.yFn(x, z) : -0.01;
    const useAccent = opts.accentHex && rng() < 0.14;
    const [cr, cg, cb] = jitterColor(useAccent ? accent : base, rng, 0.035);
    out.push({
      x,
      y,
      z,
      sx: sr * (0.85 + rng() * 0.4),
      sy: 0.025,
      sz: sr * (0.85 + rng() * 0.4),
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      r: cr,
      g: cg,
      b: cb,
      a: 0.92,
    });
  }
}

function pushColumn(
  out: SplatPoint[],
  rng: () => number,
  cx: number,
  cz: number,
  height: number,
  radius: number,
  hex: string,
  steps = 12,
): void {
  const base = hexRgb(hex);
  for (let i = 0; i < steps; i++) {
    const y = (i / Math.max(1, steps - 1)) * height;
    const [r, g, b] = jitterColor(base, rng, 0.025);
    out.push({
      x: cx,
      y,
      z: cz,
      sx: radius,
      sy: (height / steps) * 0.85,
      sz: radius,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      r,
      g,
      b,
      a: 0.96,
    });
  }
}

function pushBoxWall(
  out: SplatPoint[],
  rng: () => number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
  count: number,
  hex: string,
  splatSize = 0.55,
): void {
  const base = hexRgb(hex);
  for (let i = 0; i < count; i++) {
    const x = x0 + rng() * (x1 - x0);
    const y = y0 + rng() * (y1 - y0);
    const z = z0 + rng() * (z1 - z0);
    const [r, g, b] = jitterColor(base, rng, 0.03);
    out.push({
      x,
      y,
      z,
      sx: splatSize,
      sy: splatSize,
      sz: splatSize * 0.5,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      r,
      g,
      b,
      a: 0.88,
    });
  }
}

function buildAtriumSplats(): SplatPoint[] {
  const rng = createRng(101);
  const out: SplatPoint[] = [];
  pushDiscFloor(out, rng, {
    minRadius: 0.4,
    maxRadius: 24,
    count: 1800,
    baseHex: "#e6ecf3",
    accentHex: "#cbd5e1",
    splatRadius: 0.62,
  });
  // Perimeter glazing fins & columns at r = 13.5m
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const cx = Math.cos(a) * 13.5;
    const cz = Math.sin(a) * 13.5 - 1.5;
    pushColumn(out, rng, cx, cz, 9.5, 0.32, "#cbd5e1", 12);
    // Cool LED cove ring accents
    out.push({
      x: Math.cos(a) * 11.2,
      y: 8.8,
      z: Math.sin(a) * 11.2 - 1.5,
      sx: 1.2,
      sy: 0.16,
      sz: 0.45,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      ...(() => {
        const [r, g, b] = hexRgb("#38bdf8");
        return { r, g, b };
      })(),
      a: 0.9,
    });
  }
  // Skylight oculus clouds
  pushDiscFloor(out, rng, {
    minRadius: 3.5,
    maxRadius: 15,
    count: 420,
    baseHex: "#f0f7ff",
    accentHex: "#bae6fd",
    splatRadius: 1.1,
    yFn: () => 10.6,
  });
  return out;
}

function buildWarehouseSplats(): SplatPoint[] {
  const rng = createRng(202);
  const out: SplatPoint[] = [];
  pushDiscFloor(out, rng, {
    minRadius: 0.4,
    maxRadius: 26,
    count: 1900,
    baseHex: "#cfd6df",
    accentHex: "#94a3b8",
    splatRadius: 0.64,
  });
  // Safety yellow perimeter bay stripes
  const yellow = hexRgb("#eab308");
  for (let i = 0; i < 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    out.push({
      x: Math.cos(a) * 6.8,
      y: 0.015,
      z: Math.sin(a) * 6.8 - 1.5,
      sx: 0.42,
      sy: 0.02,
      sz: 0.16,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      r: yellow[0],
      g: yellow[1],
      b: yellow[2],
      a: 0.95,
    });
  }
  // Steel portal columns along high-bay walls
  for (const sx of [-13.5, 13.5]) {
    for (let z = -15; z <= 9; z += 4.8) {
      pushColumn(out, rng, sx, z, 9.2, 0.34, "#475569", 11);
    }
  }
  // Industrial rear & side clerestory walls + industrial racking hints
  pushBoxWall(out, rng, -14, 14, 0.4, 8.8, -16.8, -16.2, 520, "#cbd5e1", 0.72);
  pushBoxWall(out, rng, -12.5, -11.2, 0.3, 4.2, -13, 4, 240, "#ea580c", 0.45);
  pushBoxWall(out, rng, 11.2, 12.5, 0.3, 4.2, -13, 4, 240, "#0284c7", 0.45);
  return out;
}

function buildOfficeSplats(): SplatPoint[] {
  const rng = createRng(303);
  const out: SplatPoint[] = [];
  // Warm travertine architectural floor
  pushDiscFloor(out, rng, {
    minRadius: 0.4,
    maxRadius: 20,
    count: 1700,
    baseHex: "#eee6d8",
    accentHex: "#dfd3c0",
    splatRadius: 0.58,
  });
  // Rear warm plaster wall + dark walnut feature wall
  pushBoxWall(out, rng, -11, 11, 0.2, 4.6, -12.6, -12.3, 420, "#efeae0", 0.6);
  pushBoxWall(out, rng, -2.4, 2.4, 0.2, 4.4, -12.1, -11.9, 220, "#6b442a", 0.42);
  // Warm oak ceiling louvers
  for (let z = -11; z <= 6; z += 1.4) {
    pushBoxWall(out, rng, -9.5, 9.5, 4.4, 4.65, z - 0.1, z + 0.1, 45, "#b78355", 0.38);
  }
  // Side frosted daylight glazing
  pushBoxWall(out, rng, -11.2, -10.8, 0.5, 4.3, -11, 6, 260, "#dce8f5", 0.65);
  pushBoxWall(out, rng, 10.8, 11.2, 0.5, 4.3, -11, 6, 260, "#dce8f5", 0.65);
  return out;
}

function buildOutdoorsSplats(): SplatPoint[] {
  const rng = createRng(404);
  const out: SplatPoint[] = [];
  // Central stone proving pad
  pushDiscFloor(out, rng, {
    minRadius: 0.4,
    maxRadius: 6.4,
    count: 520,
    baseHex: "#d6d3cb",
    accentHex: "#a8a29e",
    splatRadius: 0.48,
  });
  // Sunlit grassy meadow with gentle rolling hills outside r = 8m
  pushDiscFloor(out, rng, {
    minRadius: 6.2,
    maxRadius: 36,
    count: 2200,
    baseHex: "#4e9f3d",
    accentHex: "#6ec154",
    splatRadius: 0.72,
    yFn: (x, z) => {
      const d = Math.hypot(x, z + 1.5);
      if (d < 8.5) return -0.02;
      const t = Math.min(1, (d - 8.5) / 18);
      return -0.02 + t * t * (0.9 + Math.sin(x * 0.08) * 0.55 + Math.cos(z * 0.07) * 0.45);
    },
  });
  // Perimeter trees
  const trunk = hexRgb("#6b4f3a");
  const leaf = hexRgb("#2f7d32");
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2 + 0.15;
    const r = 15.5 + (i % 3) * 4.2;
    const tx = Math.cos(a) * r;
    const tz = Math.sin(a) * r - 1.5;
    pushColumn(out, rng, tx, tz, 3.2, 0.24, "#6b4f3a", 6);
    for (let k = 0; k < 28; k++) {
      const ca = rng() * Math.PI * 2;
      const cr = rng() * 1.9;
      const [lr, lg, lb] = jitterColor(leaf, rng, 0.06);
      out.push({
        x: tx + Math.cos(ca) * cr,
        y: 3.0 + rng() * 2.4,
        z: tz + Math.sin(ca) * cr,
        sx: 0.85,
        sy: 0.75,
        sz: 0.85,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        r: lr,
        g: lg,
        b: lb,
        a: 0.9,
      });
    }
    void trunk;
  }
  // Horizon sky ring
  pushDiscFloor(out, rng, {
    minRadius: 22,
    maxRadius: 42,
    count: 350,
    baseHex: "#8ec5f8",
    accentHex: "#e0f2fe",
    splatRadius: 2.2,
    yFn: () => 14.5,
  });
  return out;
}

function buildDarkLabSplats(): SplatPoint[] {
  const rng = createRng(505);
  const out: SplatPoint[] = [];
  pushDiscFloor(out, rng, {
    minRadius: 0.4,
    maxRadius: 20,
    count: 1500,
    baseHex: "#0b1222",
    accentHex: "#162033",
    splatRadius: 0.58,
  });
  // Illuminated 1m cyan metrology grid points
  const cyan = hexRgb("#06b6d4");
  for (let gx = -12; gx <= 12; gx += 1) {
    for (let gz = -13; gz <= 9; gz += 1) {
      if (Math.hypot(gx, gz + 1.5) > 13.5) continue;
      out.push({
        x: gx,
        y: 0.015,
        z: gz,
        sx: 0.07,
        sy: 0.015,
        sz: 0.07,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        r: cyan[0],
        g: cyan[1],
        b: cyan[2],
        a: 0.95,
      });
    }
  }
  // Overhead metrology light ring
  for (let i = 0; i < 36; i++) {
    const a = (i / 36) * Math.PI * 2;
    out.push({
      x: Math.cos(a) * 5.8,
      y: 6.4,
      z: Math.sin(a) * 5.8 - 1.5,
      sx: 0.45,
      sy: 0.12,
      sz: 0.25,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      r: cyan[0],
      g: cyan[1],
      b: cyan[2],
      a: 0.9,
    });
  }
  return out;
}

function main(): void {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const outDir = path.resolve(scriptDir, "../apps/web/public/splats");
  fs.mkdirSync(outDir, { recursive: true });

  const scenes: Array<{ id: string; build: () => SplatPoint[] }> = [
    { id: "atrium", build: buildAtriumSplats },
    { id: "warehouse", build: buildWarehouseSplats },
    { id: "office", build: buildOfficeSplats },
    { id: "outdoors", build: buildOutdoorsSplats },
    { id: "dark-lab", build: buildDarkLabSplats },
  ];

  for (const scene of scenes) {
    const splats = scene.build();
    const bytes = encodeSpzV2(splats);
    const outPath = path.join(outDir, `${scene.id}.spz`);
    fs.writeFileSync(outPath, bytes);
    console.log(`Generated ${path.relative(process.cwd(), outPath)}: ${splats.length} splats (${bytes.length} bytes)`);
  }
}

main();

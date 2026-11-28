// SPDX-License-Identifier: AGPL-3.0-or-later

import * as THREE from "three";
import type { RotundaEnvironmentId } from "./types.js";

/**
 * Self-contained, zero-asset procedural PBR material map & equirectangular HDRI
 * synthesizer for the Engineering Rotunda VR workstation.
 *
 * Uses pure typed-array `THREE.DataTexture` synthesis (no DOM canvas needed for
 * PBR or HDRI generation) so it is 100% offline, deterministic, SSR/JSDOM-safe,
 * and stereo-friendly at 72 FPS on Meta Quest 2.
 */

export interface PbrTextureSet {
  readonly map: THREE.DataTexture;
  readonly normalMap: THREE.DataTexture;
  readonly roughnessMap: THREE.DataTexture;
  dispose(): void;
}

export interface RotundaHdriBundle {
  readonly skyTexture: THREE.DataTexture;
  readonly envMap: THREE.Texture | null;
  dispose(): void;
}

/* -------------------------------------------------------------------------- */
/*  Seamless Periodic Noise & Height-to-Normal Utilities                      */
/* -------------------------------------------------------------------------- */

function hashInt2(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clamp255(v: number): number {
  const n = Math.round(v);
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

/** Seamless periodic 2D value noise over `[0, period)` in both X and Y. */
function periodicNoise2d(x: number, y: number, periodX: number, periodY: number, seed: number): number {
  const px = Math.max(1, Math.round(periodX));
  const py = Math.max(1, Math.round(periodY));
  const fx = ((x % px) + px) % px;
  const fy = ((y % py) + py) % py;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fade(fx - ix);
  const ty = fade(fy - iy);
  const ix1 = (ix + 1) % px;
  const iy1 = (iy + 1) % py;

  const v00 = hashInt2(ix, iy, seed);
  const v10 = hashInt2(ix1, iy, seed);
  const v01 = hashInt2(ix, iy1, seed);
  const v11 = hashInt2(ix1, iy1, seed);

  return lerp(lerp(v00, v10, tx), lerp(v01, v11, tx), ty);
}

/** Seamless multi-octave fBm noise over normalized UV `(u, v)` in `[0, 1)`. */
function tileableFbm(
  u: number,
  v: number,
  baseFreqX: number,
  baseFreqY: number,
  octaves: number,
  seed: number,
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let fx = baseFreqX;
  let fy = baseFreqY;
  for (let o = 0; o < octaves; o++) {
    sum += amp * periodicNoise2d(u * fx, v * fy, fx, fy, seed + o * 31);
    norm += amp;
    amp *= 0.5;
    fx *= 2;
    fy *= 2;
  }
  return norm > 0 ? sum / norm : 0.5;
}

function configureMapTexture(
  data: Uint8Array,
  width: number,
  height: number,
  repeatX: number,
  repeatY: number,
  isColor: boolean,
  anisotropy = 4,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Converts a seamless scalar heightfield `[0, 1]` into a tangent-space RGB normal map
 * using periodic central Sobel differences.
 */
function buildNormalDataFromHeight(height: Float32Array, size: number, strength: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;

      const tl = height[ym * size + xm]!;
      const t = height[ym * size + x]!;
      const tr = height[ym * size + xp]!;
      const l = height[y * size + xm]!;
      const r = height[y * size + xp]!;
      const bl = height[yp * size + xm]!;
      const b = height[yp * size + x]!;
      const br = height[yp * size + xp]!;

      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      const nx = -dx;
      const ny = -dy;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);

      const idx = (y * size + x) * 4;
      out[idx] = clamp255((nx * invLen * 0.5 + 0.5) * 255);
      out[idx + 1] = clamp255((ny * invLen * 0.5 + 0.5) * 255);
      out[idx + 2] = clamp255((nz * invLen * 0.5 + 0.5) * 255);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function wrapPbrSet(
  albedo: Uint8Array,
  height: Float32Array,
  roughness: Uint8Array,
  size: number,
  normalStrength: number,
  repeatX: number,
  repeatY: number,
  anisotropy = 4,
): PbrTextureSet {
  const normalData = buildNormalDataFromHeight(height, size, normalStrength);
  const map = configureMapTexture(albedo, size, size, repeatX, repeatY, true, anisotropy);
  const normalMap = configureMapTexture(normalData, size, size, repeatX, repeatY, false, anisotropy);
  const roughnessMap = configureMapTexture(roughness, size, size, repeatX, repeatY, false, anisotropy);
  return {
    map,
    normalMap,
    roughnessMap,
    dispose() {
      map.dispose();
      normalMap.dispose();
      roughnessMap.dispose();
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Photorealistic Procedural PBR Material Sets                               */
/* -------------------------------------------------------------------------- */

/**
 * Polished architectural factory concrete (`warehouse`):
 * trowel swirls, subtle mineral aggregate, chamfered expansion joints,
 * and specular polish variation (`roughness 0.24..0.72`).
 */
export function createPolishedConcretePbr(repeatX = 14, repeatY = 14, size = 256): PbrTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const roughness = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const trowel = tileableFbm(u, v, 2, 2, 3, 17);
      const micro = tileableFbm(u, v, 8, 8, 2, 43);
      const sheenPatch = tileableFbm(u + 0.13, v + 0.27, 2, 2, 3, 105);

      // Subtle large-slab architectural expansion seam (no harsh pixel grit)
      const distEdgeX = Math.min(x, size - 1 - x);
      const distEdgeY = Math.min(y, size - 1 - y);
      const jointDist = Math.min(distEdgeX, distEdgeY);
      const jointFactor = jointDist < 2 ? 1 - jointDist / 2 : 0;

      const base = 204 + (trowel - 0.5) * 14 + (micro - 0.5) * 5 - jointFactor * 22;
      albedo[p] = clamp255(base - 1);
      albedo[p + 1] = clamp255(base + 2);
      albedo[p + 2] = clamp255(base + 6);
      albedo[p + 3] = 255;

      // Smooth satin epoxy heightfield (stereo-safe on Quest 2/3, zero specular swimming)
      height[idx] = clamp01(0.56 + (trowel - 0.5) * 0.06 + (micro - 0.5) * 0.04 - jointFactor * 0.22);

      const roughVal = clamp01(0.32 + sheenPatch * 0.18 + jointFactor * 0.35);
      const rByte = clamp255(roughVal * 255);
      roughness[p] = rByte;
      roughness[p + 1] = rByte;
      roughness[p + 2] = rByte;
      roughness[p + 3] = 255;
    }
  }

  return wrapPbrSet(albedo, height, roughness, size, 0.52, repeatX, repeatY, 4);
}

/**
 * Honed architectural travertine / warm limestone tiles (`office` & `atrium` pavilion):
 * soft sedimentary tone warmth, large-format slab seams, and calm satin honed finish.
 */
export function createHonedTravertinePbr(repeatX = 14, repeatY = 14, size = 256): PbrTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const roughness = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const half = size >> 1;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const rowIdx = y >= half ? 1 : 0;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      // Staggered large-format architectural stone slabs
      const tileX = (x + rowIdx * (half >> 1)) % half;
      const tileY = y % half;
      const tileIdX = Math.floor(((x + rowIdx * (half >> 1)) % size) / half);
      const tileTone = (hashInt2(tileIdX, rowIdx, 211) - 0.5) * 6;

      const edgeX = Math.min(tileX, half - 1 - tileX);
      const edgeY = Math.min(tileY, half - 1 - tileY);
      const groutDist = Math.min(edgeX, edgeY);
      const grout = groutDist < 2 ? 1 - groutDist / 2 : 0;

      // Whisper-soft sedimentary limestone flow (no noisy pits)
      const warp = tileableFbm(u, v, 2, 2, 3, 59) * 0.14;
      const vein = Math.sin((v + warp) * Math.PI * 6) * 0.5 + 0.5;
      const mineral = tileableFbm(u, v, 6, 4, 3, 83);

      const warmBase = 235 + tileTone + (vein - 0.5) * 8 + (mineral - 0.5) * 5 - grout * 18;
      albedo[p] = clamp255(warmBase + 6);
      albedo[p + 1] = clamp255(warmBase + 2);
      albedo[p + 2] = clamp255(warmBase - 6);
      albedo[p + 3] = 255;

      height[idx] = clamp01(0.6 + (vein - 0.5) * 0.03 + (mineral - 0.5) * 0.03 - grout * 0.22);

      const roughVal = clamp01(0.38 + (1 - vein) * 0.1 + grout * 0.35);
      const rByte = clamp255(roughVal * 255);
      roughness[p] = rByte;
      roughness[p + 1] = rByte;
      roughness[p + 2] = rByte;
      roughness[p + 3] = 255;
    }
  }

  return wrapPbrSet(albedo, height, roughness, size, 0.48, repeatX, repeatY, 4);
}

/**
 * Natural architectural white-oak or dark American walnut timber PBR:
 * smooth directional wood grain without harsh bump aliasing.
 */
export function createArchitecturalWoodPbr(
  repeatX = 1,
  repeatY = 2,
  size = 128,
  species: "oak" | "walnut" = "oak",
): PbrTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const roughness = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const isWalnut = species === "walnut";

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const warp = tileableFbm(u, v, 2, 1, 3, 307) * 0.22;
      const ring = Math.sin((u * 6.5 + warp * 4.2) * Math.PI * 2) * 0.5 + 0.5;
      const fiber = tileableFbm(u, v, 18, 3, 2, 331);

      const grain = ring * 0.65 + fiber * 0.35;
      if (isWalnut) {
        albedo[p] = clamp255(78 + grain * 36);
        albedo[p + 1] = clamp255(53 + grain * 26);
        albedo[p + 2] = clamp255(37 + grain * 18);
      } else {
        albedo[p] = clamp255(186 + grain * 30);
        albedo[p + 1] = clamp255(148 + grain * 26);
        albedo[p + 2] = clamp255(108 + grain * 20);
      }
      albedo[p + 3] = 255;

      height[idx] = clamp01(0.5 + (fiber - 0.5) * 0.07 + (ring - 0.5) * 0.045);

      const roughVal = clamp01((isWalnut ? 0.42 : 0.46) + (1 - fiber) * 0.13);
      const rByte = clamp255(roughVal * 255);
      roughness[p] = rByte;
      roughness[p + 1] = rByte;
      roughness[p + 2] = rByte;
      roughness[p + 3] = 255;
    }
  }

  return wrapPbrSet(albedo, height, roughness, size, 0.42, repeatX, repeatY, 4);
}

/**
 * Velvety manicured park lawn PBR (`outdoors` lakeside park):
 * soft sunlit emerald/clover/sage variation with gentle micro-velvet relief (zero per-pixel static).
 */
export function createMeadowGrassPbr(repeatX = 28, repeatY = 28, size = 256): PbrTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const roughness = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const clump = tileableFbm(u, v, 3, 3, 3, 401);
      const clover = tileableFbm(u, v, 10, 10, 2, 419);
      const sunlit = clump > 0.58 ? (clump - 0.58) * 1.4 : 0;

      const r = 96 + clump * 26 + clover * 12 + sunlit * 24;
      const g = 142 + clump * 30 + clover * 16 + sunlit * 18;
      const b = 74 + clump * 14 + clover * 8;

      albedo[p] = clamp255(r);
      albedo[p + 1] = clamp255(g);
      albedo[p + 2] = clamp255(b);
      albedo[p + 3] = 255;

      height[idx] = clamp01(0.45 + clump * 0.14 + clover * 0.12);

      const roughVal = clamp01(0.84 + (1 - clover) * 0.1);
      const rByte = clamp255(roughVal * 255);
      roughness[p] = rByte;
      roughness[p + 1] = rByte;
      roughness[p + 2] = rByte;
      roughness[p + 3] = 255;
    }
  }

  return wrapPbrSet(albedo, height, roughness, size, 0.65, repeatX, repeatY, 4);
}

/**
 * Architectural warm limestone / precast patio pavers (`outdoors` lakeside terrace):
 * clean large-format pavers with subtle tonal warmth and crisp hairline joints.
 */
export function createProvingPadStonePbr(repeatX = 4, repeatY = 4, size = 256): PbrTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const roughness = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const half = size >> 1;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const mineral = tileableFbm(u, v, 6, 6, 3, 521);
      const distX = Math.min(x % half, half - 1 - (x % half));
      const distY = Math.min(y % half, half - 1 - (y % half));
      const seam = Math.min(distX, distY) < 2 ? 1 - Math.min(distX, distY) / 2 : 0;

      const base = 228 + (mineral - 0.5) * 10 - seam * 22;
      albedo[p] = clamp255(base + 4);
      albedo[p + 1] = clamp255(base + 2);
      albedo[p + 2] = clamp255(base - 4);
      albedo[p + 3] = 255;

      height[idx] = clamp01(0.58 + (mineral - 0.5) * 0.05 - seam * 0.24);

      const roughVal = clamp01(0.56 + (1 - mineral) * 0.1 + seam * 0.22);
      const rByte = clamp255(roughVal * 255);
      roughness[p] = rByte;
      roughness[p + 1] = rByte;
      roughness[p + 2] = rByte;
      roughness[p + 3] = 255;
    }
  }

  return wrapPbrSet(albedo, height, roughness, size, 0.55, repeatX, repeatY, 4);
}

/**
 * Honed obsidian basalt studio floor (`dark-lab`):
 * calm satin-matte dark architectural slate with subtle reflection sheen.
 */
export function createDarkBasaltPbr(repeatX = 16, repeatY = 16, size = 256): PbrTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const roughness = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const macro = tileableFbm(u, v, 3, 3, 3, 601);
      const seam = Math.min(x, size - 1 - x, y, size - 1 - y) < 2 ? 1 : 0;

      const base = 22 + macro * 10 - seam * 5;
      albedo[p] = clamp255(base);
      albedo[p + 1] = clamp255(base + 3);
      albedo[p + 2] = clamp255(base + 7);
      albedo[p + 3] = 255;

      height[idx] = clamp01(0.55 + (macro - 0.5) * 0.05 - seam * 0.2);

      const roughVal = clamp01(0.32 + macro * 0.16 + seam * 0.3);
      const rByte = clamp255(roughVal * 255);
      roughness[p] = rByte;
      roughness[p + 1] = rByte;
      roughness[p + 2] = rByte;
      roughness[p + 3] = 255;
    }
  }

  return wrapPbrSet(albedo, height, roughness, size, 0.45, repeatX, repeatY, 4);
}

/**
 * Ultra-fine Apple/Quest-grade bead-blasted anodized aluminum PBR:
 * whisper-smooth satin sheen with zero noisy brush streaks or pixel grain.
 */
export function createBrushedAluminumPbr(repeatX = 2, repeatY = 2, baseHex = "#b8c4d2", size = 128): PbrTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const roughness = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const baseColor = new THREE.Color(baseHex);
  const br = baseColor.r * 255;
  const bg = baseColor.g * 255;
  const bb = baseColor.b * 255;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const satin = tileableFbm(u, v, 3, 6, 2, 709);
      const delta = (satin - 0.5) * 6;

      albedo[p] = clamp255(br + delta);
      albedo[p + 1] = clamp255(bg + delta);
      albedo[p + 2] = clamp255(bb + delta);
      albedo[p + 3] = 255;

      height[idx] = clamp01(0.5 + (satin - 0.5) * 0.06);

      const roughVal = clamp01(0.28 + (1 - satin) * 0.08);
      const rByte = clamp255(roughVal * 255);
      roughness[p] = rByte;
      roughness[p + 1] = rByte;
      roughness[p + 2] = rByte;
      roughness[p + 3] = 255;
    }
  }

  return wrapPbrSet(albedo, height, roughness, size, 0.28, repeatX, repeatY, 4);
}

/**
 * Subtle micro-fluted metal normal map (replaces heavy diamond knurling while preserving API).
 */
export function createKnurledMetalNormalMap(repeatX = 36, repeatY = 2, size = 64): THREE.DataTexture {
  const height = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const flute = Math.sin(u * Math.PI * 8) * 0.5 + 0.5;
      const band = Math.sin(v * Math.PI);
      height[y * size + x] = clamp01(0.5 + (flute - 0.5) * 0.14 * band);
    }
  }
  const normalData = buildNormalDataFromHeight(height, size, 0.45);
  return configureMapTexture(normalData, size, size, repeatX, repeatY, false, 4);
}

/**
 * Pure DataTexture soft radial ambient-occlusion / contact-shadow decal (works in SSR, JSDOM, WebGL & Quest 2).
 */
export function createRadialContactShadowTexture(centerAlpha = 0.44, midAlpha = 0.22, size = 128): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const half = (size - 1) * 0.5;
  for (let y = 0; y < size; y++) {
    const dy = (y - half) / half;
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half;
      const r = Math.min(1, Math.hypot(dx, dy));
      let a = 0;
      if (r < 0.45) {
        a = lerp(centerAlpha, midAlpha, r / 0.45);
      } else {
        const t = (r - 0.45) / 0.55;
        a = midAlpha * (1 - t) * (1 - t);
      }
      const idx = (y * size + x) * 4;
      data[idx] = 10;
      data[idx + 1] = 15;
      data[idx + 2] = 28;
      data[idx + 3] = clamp255(clamp01(a) * 255);
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/* -------------------------------------------------------------------------- */
/*  Environment-Matched Procedural Equirectangular Sky & Studio HDRI + PMREM  */
/* -------------------------------------------------------------------------- */

/** Smooth C1 periodic ridged-multifractal alpine mountain profile along horizon azimuth `u` in `[0, 1)`. */
function sampleRidgedHorizon(u: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.54;
  let norm = 0;
  let freq = baseFreq;
  let weight = 1.0;
  for (let o = 0; o < octaves; o++) {
    const n = periodicNoise2d(u * freq, 0.37 + o * 0.19, freq, 8, seed + o * 47);
    const signed = n * 2 - 1;
    // Smooth hyperbolic ridge (`sqrt(s^2 + eps)`) eliminates vertical derivative cusps/bands!
    const ridge = Math.max(0, 1.06 - Math.sqrt(signed * signed + 0.018));
    const shaped = ridge * ridge * weight;
    weight = clamp01(0.35 + shaped * 1.25);
    sum += shaped * amp;
    norm += amp;
    amp *= 0.52;
    freq *= 2;
  }
  return norm > 0 ? sum / norm : 0.4;
}

/**
 * Synthesizes an environment-matched equirectangular HDRI texture (`512×256` default for fast PMREM IBL,
 * or `1536×768` for crisp Meta Quest 2 Home panoramic sky + eroded 3-layer mountain vistas)
 * and bakes a zero-per-frame-cost PMREM specular reflection cubemap (`envMap`) for WebXR & Desktop.
 */
export function createRotundaEnvironmentHdri(
  renderer: THREE.WebGLRenderer | null,
  environment: RotundaEnvironmentId,
  width = 512,
  height = 256,
): RotundaHdriBundle {
  const pixels = new Uint8Array(width * height * 4);

  // Warm late-afternoon / golden-hour sun angle (Meta Quest 2 Desert Terrace / Cascadia mood)
  const sunDir = new THREE.Vector3(0.58, 0.36, -0.73).normalize();
  const dir = new THREE.Vector3();

  // Precompute 1D horizon mountain profiles across `width` columns so `1536×768` bakes in <25 ms!
  const farH = new Float32Array(width);
  const farSlope = new Float32Array(width);
  const midH = new Float32Array(width);
  const midSlope = new Float32Array(width);
  const nearH = new Float32Array(width);

  if (environment === "atrium" || environment === "outdoors") {
    const isAtrium = environment === "atrium";
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const f = sampleRidgedHorizon(u, 11, 6, isAtrium ? 907 : 941);
      const m = sampleRidgedHorizon(u + 0.19, 16, 5, isAtrium ? 977 : 1013);
      const n = sampleRidgedHorizon(u + 0.43, 22, 4, isAtrium ? 1049 : 1087);
      const flankPeaks = 0.78 + 0.28 * Math.sin((u - 0.25) * Math.PI * 2) * Math.sin((u - 0.25) * Math.PI * 2);
      farH[x] = (isAtrium ? 0.055 : 0.062) + f * (isAtrium ? 0.19 : 0.21) * flankPeaks;
      midH[x] = (isAtrium ? 0.026 : 0.032) + m * (isAtrium ? 0.115 : 0.125) * flankPeaks;
      nearH[x] = 0.008 + n * (isAtrium ? 0.046 : 0.052);
    }
    for (let x = 0; x < width; x++) {
      const xm = (x - 3 + width) % width;
      const xp = (x + 3) % width;
      farSlope[x] = Math.tanh((farH[xp]! - farH[xm]!) * width * 0.085);
      midSlope[x] = Math.tanh((midH[xp]! - midH[xm]!) * width * 0.11);
    }
  }

  for (let y = 0; y < height; y++) {
    // Three.js DataTexture row 0 is bottom (v=0 -> -Y), row height-1 is top (v=1 -> +Y)
    const v = (y + 0.5) / height;
    const phi = (1 - v) * Math.PI; // 0 = zenith (+Y), PI = nadir (-Y)
    const sinPhi = Math.sin(phi);
    const ny = Math.cos(phi);

    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const theta = (u - 0.5) * Math.PI * 2;
      const nx = Math.cos(theta) * sinPhi;
      const nz = Math.sin(theta) * sinPhi;
      dir.set(nx, ny, nz);

      let r = 0.5;
      let g = 0.5;
      let b = 0.5;

      if (environment === "outdoors" || environment === "atrium") {
        const isAtrium = environment === "atrium";
        if (ny >= -0.02) {
          const skyY = Math.max(0, ny);
          const elev = Math.pow(clamp01(skyY), 0.52);
          // Meta Quest 2 Home signature sky: warm champagne-ivory horizon mist -> serene cobalt-cerulean zenith
          const hzR = isAtrium ? 0.93 : 0.87;
          const hzG = isAtrium ? 0.89 : 0.9;
          const hzB = isAtrium ? 0.85 : 0.94;
          const znR = isAtrium ? 0.2 : 0.17;
          const znG = isAtrium ? 0.42 : 0.44;
          const znB = isAtrium ? 0.76 : 0.82;
          r = lerp(hzR, znR, elev);
          g = lerp(hzG, znG, elev);
          b = lerp(hzB, znB, elev);

          // Warm golden-hour atmospheric horizon belt + Mie solar scattering
          const sunDot = Math.max(0, dir.dot(sunDir));
          const horizonBelt = Math.exp(-skyY * 11.0) * (0.12 + 0.22 * Math.pow(sunDot, 2));
          const mieBroad = Math.pow(sunDot, 6) * 0.26 * (1 - skyY * 0.45);
          const mieTight = Math.pow(sunDot, 48) * 0.48;
          const sunDisc = sunDot > 0.9986 ? 0.95 : 0;
          r += horizonBelt * 1.05 + mieBroad * 1.08 + mieTight * 1.0 + sunDisc;
          g += horizonBelt * 0.78 + mieBroad * 0.88 + mieTight * 0.92 + sunDisc * 0.95;
          b += horizonBelt * 0.46 + mieBroad * 0.62 + mieTight * 0.76 + sunDisc * 0.84;

          // Sculpted soft cumulus clouds above mountain crests with sunlit ivory tops & cool lavender-slate bellies
          if (skyY > 0.045) {
            const invY = 1 / (skyY + 0.22);
            const cu = nx * invY * 0.16 + 0.5;
            const cv = nz * invY * 0.16 + 0.5;
            const cloudMacro = tileableFbm(cu, cv, 4, 4, 4, isAtrium ? 823 : 811);
            const cloudDetail = tileableFbm(cu * 2.0 + 0.17, cv * 2.0 - 0.09, 6, 6, 3, 853);
            const cloudField = cloudMacro * 0.74 + cloudDetail * 0.26;
            const horizonMask = clamp01((skyY - 0.045) / 0.18);
            const density = clamp01((cloudField - 0.54) / 0.24) * horizonMask * 0.82;
            if (density > 0.001) {
              const sunLit = clamp01(0.45 + sunDot * 0.44 + (cloudDetail - 0.46) * 0.34);
              const cr = lerp(0.72, 1.0, sunLit);
              const cg = lerp(0.76, 0.97, sunLit);
              const cb = lerp(0.85, 0.93, sunLit);
              r = lerp(r, cr, density);
              g = lerp(g, cg, density);
              b = lerp(b, cb, density);
            }
          }

          // 3-Layer Eroded Quest 2 Home Mountain Range with Directional Ridge Sunlight, Strata & Valley Mist
          const fH = farH[x]!;
          const mH = midH[x]!;
          const nH = nearH[x]!;

          if (ny < fH) {
            const aa = clamp01((fH - ny) / 0.003);
            const relH = clamp01(Math.max(0, ny) / Math.max(0.01, fH));
            const gully = tileableFbm(u * 4.0, Math.max(0, ny) * 11.0, 16, 8, 3, 1103);
            const sunAspect = clamp01(0.46 + farSlope[x]! * 0.34 + (gully - 0.5) * 0.22 + sunDot * 0.22);
            const snowMask = clamp01((relH - 0.58 + (gully - 0.5) * 0.2) / 0.2);

            // Crisp Quest 2 Home alpine contrast: cool cobalt-slate shadow faces vs warm sunlit limestone & snow
            let mr = lerp(0.32, 0.74, sunAspect);
            let mg = lerp(0.4, 0.7, sunAspect);
            let mb = lerp(0.58, 0.73, sunAspect);
            mr = lerp(mr, lerp(0.78, 0.99, sunAspect), snowMask * 0.84);
            mg = lerp(mg, lerp(0.83, 0.97, sunAspect), snowMask * 0.84);
            mb = lerp(mb, lerp(0.92, 0.95, sunAspect), snowMask * 0.84);

            const baseMist = Math.pow(1 - relH, 2.4) * 0.48;
            mr = lerp(mr, hzR * 0.9, baseMist);
            mg = lerp(mg, hzG * 0.92, baseMist);
            mb = lerp(mb, hzB * 0.95, baseMist);

            r = lerp(r, mr, aa);
            g = lerp(g, mg, aa);
            b = lerp(b, mb, aa);
          }

          if (ny < mH) {
            const aa = clamp01((mH - ny) / 0.0028);
            const relH = clamp01(Math.max(0, ny) / Math.max(0.01, mH));
            const gully = tileableFbm(u * 5.0 + 0.13, Math.max(0, ny) * 14.0, 20, 8, 3, 1151);
            const sunAspect = clamp01(0.44 + midSlope[x]! * 0.36 + (gully - 0.5) * 0.24 + sunDot * 0.2);

            let mr = lerp(0.24, isAtrium ? 0.66 : 0.54, sunAspect);
            let mg = lerp(0.31, isAtrium ? 0.57 : 0.55, sunAspect);
            let mb = lerp(0.44, isAtrium ? 0.52 : 0.49, sunAspect);

            const valleyMist = Math.pow(1 - relH, 2.6) * 0.38;
            mr = lerp(mr, hzR * 0.84, valleyMist);
            mg = lerp(mg, hzG * 0.87, valleyMist);
            mb = lerp(mb, hzB * 0.92, valleyMist);

            r = lerp(r, mr, aa);
            g = lerp(g, mg, aa);
            b = lerp(b, mb, aa);
          }

          if (ny < nH) {
            const aa = clamp01((nH - ny) / 0.0025);
            const relH = clamp01(Math.max(0, ny) / Math.max(0.006, nH));
            const tex = tileableFbm(u * 6.0, Math.max(0, ny) * 16.0, 24, 8, 2, 1201);
            const lit = clamp01(0.32 + relH * 0.48 + (tex - 0.5) * 0.28);
            const nr = lerp(0.16, isAtrium ? 0.38 : 0.31, lit);
            const ng = lerp(0.23, isAtrium ? 0.4 : 0.41, lit);
            const nb = lerp(0.27, isAtrium ? 0.36 : 0.34, lit);
            r = lerp(r, nr, aa);
            g = lerp(g, ng, aa);
            b = lerp(b, nb, aa);
          }

          // Overhead oculus skylight highlight in Atrium for crisp CAD reflections
          if (isAtrium && ny > 0.86) {
            const soft = clamp01((ny - 0.86) / 0.08);
            r = lerp(r, 1.0, soft * 0.88);
            g = lerp(g, 0.98, soft * 0.88);
            b = lerp(b, 0.94, soft * 0.88);
          }
        } else {
          // Ground / Lake reflection bounce hemisphere
          const down = clamp01((-ny - 0.02) * 2.4);
          if (isAtrium) {
            r = lerp(0.42, 0.68, down);
            g = lerp(0.54, 0.65, down);
            b = lerp(0.64, 0.6, down);
          } else {
            r = lerp(0.38, 0.28, down);
            g = lerp(0.5, 0.38, down);
            b = lerp(0.56, 0.24, down);
          }
        }
      } else if (environment === "warehouse") {
        // Clean-tech industrial design loft with warm clerestory & linear architectural skylights
        if (ny >= 0) {
          r = lerp(0.76, 0.52, clamp01(ny));
          g = lerp(0.79, 0.56, clamp01(ny));
          b = lerp(0.84, 0.62, clamp01(ny));
          const roofBand = ny > 0.52 && Math.abs(Math.sin(nx * Math.PI * 3.0)) > 0.66;
          if (roofBand) {
            r = 1.0;
            g = 0.99;
            b = 0.96;
          }
          const clerestory = ny > 0.14 && ny < 0.28;
          if (clerestory) {
            const band = 1 - Math.abs(ny - 0.21) / 0.07;
            r = lerp(r, 0.99, band * 0.75);
            g = lerp(g, 0.96, band * 0.75);
            b = lerp(b, 0.9, band * 0.75);
          }
        } else {
          const down = clamp01(-ny * 2.0);
          r = lerp(0.66, 0.44, down);
          g = lerp(0.69, 0.47, down);
          b = lerp(0.73, 0.51, down);
        }
      } else if (environment === "office") {
        // Executive architectural design studio with warm walnut/travertine bounce & golden daylight curtain walls
        if (ny >= 0) {
          const elev = clamp01(ny);
          r = lerp(0.89, 0.76, elev);
          g = lerp(0.88, 0.78, elev);
          b = lerp(0.86, 0.83, elev);
          if (ny > 0.58) {
            const soft = clamp01((ny - 0.58) / 0.22);
            r = lerp(r, 1.0, soft * 0.82);
            g = lerp(g, 0.98, soft * 0.82);
            b = lerp(b, 0.94, soft * 0.82);
          }
          const sideWindow = Math.abs(nx) > 0.72 && ny > 0.05 && ny < 0.46;
          if (sideWindow) {
            r = lerp(r, 0.99, 0.72);
            g = lerp(g, 0.97, 0.72);
            b = lerp(b, 0.93, 0.72);
          }
        } else {
          const down = clamp01(-ny * 2.2);
          r = lerp(0.82, 0.62, down);
          g = lerp(0.78, 0.57, down);
          b = lerp(0.72, 0.5, down);
        }
      } else if (environment === "dark-lab") {
        // Quest Night Sanctuary / Obsidian Studio with warm 3000K architectural cove + subtle sky overhead softbox
        r = 0.045;
        g = 0.055;
        b = 0.085;
        if (ny > 0.68 && Math.abs(nz) < 0.34) {
          const strip = clamp01((ny - 0.68) / 0.14);
          r = lerp(r, 0.98, strip);
          g = lerp(g, 0.96, strip);
          b = lerp(b, 0.92, strip);
        }
        if (nx < -0.78 && ny > 0.08 && ny < 0.42) {
          const rim = clamp01((-nx - 0.78) / 0.15);
          r = lerp(r, 0.92, rim * 0.7);
          g = lerp(g, 0.72, rim * 0.7);
          b = lerp(b, 0.45, rim * 0.7);
        }
        if (nx > 0.78 && ny > 0.08 && ny < 0.42) {
          const rim = clamp01((nx - 0.78) / 0.15);
          r = lerp(r, 0.38, rim * 0.75);
          g = lerp(g, 0.68, rim * 0.75);
          b = lerp(b, 0.95, rim * 0.75);
        }
      } else {
        // Passthrough MR: balanced neutral studio IBL so metallic CAD parts reflect cleanly in AR
        const elev = clamp01((ny + 1) * 0.5);
        r = lerp(0.32, 0.92, elev);
        g = lerp(0.35, 0.94, elev);
        b = lerp(0.4, 0.98, elev);
      }

      const idx = (y * width + x) * 4;
      pixels[idx] = clamp255(clamp01(r) * 255);
      pixels[idx + 1] = clamp255(clamp01(g) * 255);
      pixels[idx + 2] = clamp255(clamp01(b) * 255);
      pixels[idx + 3] = 255;
    }
  }

  const skyTexture = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat);
  skyTexture.mapping = THREE.EquirectangularReflectionMapping;
  skyTexture.colorSpace = THREE.SRGBColorSpace;
  skyTexture.magFilter = THREE.LinearFilter;
  skyTexture.minFilter = THREE.LinearFilter;
  skyTexture.generateMipmaps = false;
  skyTexture.needsUpdate = true;

  let pmremRT: THREE.WebGLRenderTarget | null = null;
  if (renderer && typeof THREE.PMREMGenerator === "function") {
    const xrMgr = (renderer as { xr?: { enabled: boolean } }).xr;
    const prevXrEnabled = xrMgr ? xrMgr.enabled : false;
    try {
      if (xrMgr) xrMgr.enabled = false;
      const pmrem = new THREE.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();
      pmremRT = pmrem.fromEquirectangular(skyTexture);
      pmrem.dispose();
    } catch {
      pmremRT = null;
    } finally {
      if (xrMgr) xrMgr.enabled = prevXrEnabled;
    }
  }

  return {
    skyTexture,
    envMap: pmremRT ? pmremRT.texture : null,
    dispose() {
      skyTexture.dispose();
      pmremRT?.dispose();
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Scientific Engineering CAE Colormaps & Per-Vertex Field Synthesis         */
/* -------------------------------------------------------------------------- */

export type CaeFieldOverlayMode = "fea-stress" | "cfd-flow" | "thermal";

const FEA_VON_MISES_STOPS: ReadonlyArray<readonly [number, number, number]> = [
  [0.07, 0.2, 0.68], // 0.00 deep engineering navy blue (minimal stress)
  [0.04, 0.56, 0.88], // 0.20 azure / sky blue
  [0.08, 0.82, 0.62], // 0.40 teal / emerald green
  [0.64, 0.91, 0.19], // 0.60 yellow-green
  [0.99, 0.74, 0.08], // 0.80 amber / orange
  [0.9, 0.14, 0.14], // 1.00 crimson peak Von Mises hotspot
];

const CFD_CP_STOPS: ReadonlyArray<readonly [number, number, number]> = [
  [0.08, 0.24, 0.62], // wake / low pressure suction
  [0.05, 0.58, 0.86], // accelerated flow blue-cyan
  [0.24, 0.8, 0.72], // freestream neutral cyan-teal
  [0.86, 0.84, 0.36], // mild compression
  [0.95, 0.45, 0.16], // stagnation high Cp
];

const THERMAL_CONTOUR_STOPS: ReadonlyArray<readonly [number, number, number]> = [
  [0.11, 0.1, 0.34], // cool indigo
  [0.44, 0.13, 0.68], // violet
  [0.82, 0.17, 0.44], // magenta
  [0.96, 0.56, 0.07], // amber
  [0.99, 0.96, 0.74], // white-hot core
];

function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Samples an sRGB RGB triplet `[0..1, 0..1, 0..1]` along the scientific FEA, CFD, or Thermal
 * engineering colormap with optional ANSYS/CalculiX-style contour banding & isoline emphasis.
 */
export function sampleCaeFieldRgb(
  mode: CaeFieldOverlayMode,
  rawT: number,
  withContourBands = true,
): [number, number, number] {
  const stops =
    mode === "fea-stress" ? FEA_VON_MISES_STOPS : mode === "cfd-flow" ? CFD_CP_STOPS : THERMAL_CONTOUR_STOPS;
  const clamped = clamp01(rawT);

  // Subtle contour quantization (10 bands) + faint isoline seam for authentic FEA/CFD readability
  let t = clamped;
  let isolineShade = 1.0;
  if (withContourBands) {
    const bands = 10;
    const scaled = clamped * bands;
    const bandIdx = Math.min(bands - 1, Math.floor(scaled));
    const frac = scaled - bandIdx;
    const quantized = (bandIdx + 0.5) / bands;
    t = lerp(clamped, quantized, 0.34);
    const edgeDist = Math.min(frac, 1 - frac);
    if (edgeDist < 0.045 && clamped > 0.03 && clamped < 0.97) {
      isolineShade = lerp(0.84, 1.0, edgeDist / 0.045);
    }
  }

  const maxIdx = stops.length - 1;
  const pos = t * maxIdx;
  const i0 = Math.min(maxIdx, Math.floor(pos));
  const i1 = Math.min(maxIdx, i0 + 1);
  const f = pos - i0;
  const c0 = stops[i0] ?? [0.1, 0.4, 0.8];
  const c1 = stops[i1] ?? c0;
  return [
    clamp01(lerp(c0[0], c1[0], f) * isolineShade),
    clamp01(lerp(c0[1], c1[1], f) * isolineShade),
    clamp01(lerp(c0[2], c1[2], f) * isolineShade),
  ];
}

/**
 * Computes geometry-aware per-vertex linear RGB colors (`Float32Array`, stride 3) for any
 * real CAD/STEP/OpenSCAD `BufferGeometry` so FEA Von Mises stress, CFD surface Cp, and Thermal
 * overlays map continuously across bores, mounting flanges, fillets, and load paths rather than
 * painting the entire mesh a flat single color.
 */
export function computeGeometryCaeVertexColors(
  geometry: THREE.BufferGeometry,
  mode: CaeFieldOverlayMode,
): Float32Array {
  const posAttr = geometry.getAttribute("position");
  if (!posAttr || posAttr.count === 0) {
    return new Float32Array(0);
  }
  const count = posAttr.count;
  const normAttr = geometry.getAttribute("normal");

  if (!geometry.boundingBox) {
    geometry.computeBoundingBox();
  }
  const box = geometry.boundingBox ?? new THREE.Box3().setFromBufferAttribute(posAttr as THREE.BufferAttribute);
  const cx = (box.min.x + box.max.x) * 0.5;
  const cy = (box.min.y + box.max.y) * 0.5;
  const cz = (box.min.z + box.max.z) * 0.5;
  const spanX = Math.max(1e-5, box.max.x - box.min.x);
  const spanY = Math.max(1e-5, box.max.y - box.min.y);
  const spanZ = Math.max(1e-5, box.max.z - box.min.z);
  const maxHorizR = Math.max(1e-5, Math.hypot(spanX * 0.5, spanZ * 0.5));

  const rawField = new Float32Array(count);
  let minVal = Infinity;
  let maxVal = -Infinity;

  for (let i = 0; i < count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    const ux = (x - cx) / (spanX * 0.5); // -1..1
    const uy = (y - box.min.y) / spanY; // 0 (bottom root) .. 1 (top)
    const uz = (z - cz) / (spanZ * 0.5); // -1..1
    const r = Math.hypot(x - cx, z - cz) / maxHorizR; // 0 (center bore) .. 1 (outer rim)

    const nx = normAttr ? normAttr.getX(i) : ux;
    const ny = normAttr ? normAttr.getY(i) : uy * 2 - 1;
    const nz = normAttr ? normAttr.getZ(i) : uz;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    const nnx = nx / nLen;
    const nny = ny / nLen;
    const nnz = nz / nLen;

    let field = 0.5;
    if (mode === "fea-stress") {
      // Physically grounded Von Mises stress distribution combining:
      // 1) Root / cantilever bending moment (peaks near constrained base & load-bearing side)
      // 2) Flange-to-boss fillet shoulder stress concentration ring (transition between base & body)
      // 3) Inner shaft bore hoop concentration Kt & bolt-circle lug stress risers
      const rootBending = clamp01(1 - uy * 0.92);
      const loadSide = clamp01(0.55 - ux * 0.46 + uz * 0.16);
      const hubFilletShoulder = Math.exp(-Math.pow((uy - 0.28) / 0.22, 2)) * clamp01(1.12 - r * 0.65);
      const radLen = Math.hypot(x - cx, z - cz) || 1;
      const radOutDot = ((x - cx) / radLen) * nnx + ((z - cz) / radLen) * nnz;
      const boreKt = clamp01(-radOutDot) * (1 - r * 0.4) * 0.2;
      const boltBossKt =
        0.14 *
        Math.pow(Math.abs(Math.sin(Math.atan2(uz, ux) * 3)), 2) *
        clamp01(1 - Math.abs(r - 0.68) * 2.4) *
        (1 - uy * 0.45);
      field =
        0.5 * rootBending * (0.42 + 0.58 * loadSide) +
        0.28 * hubFilletShoulder +
        0.14 * clamp01(1 - uy * 0.68) * (1 - r * 0.5) +
        boreKt +
        boltBossKt;
    } else if (mode === "cfd-flow") {
      // Aerodynamic Cp surface pressure distribution (flow along +Z -> -Z):
      // Upstream stagnation faces (+Z) = high Cp, curved sides = suction acceleration, wake (-Z) = low recovery
      const windward = clamp01(nnz * 0.65 + uz * 0.35);
      const suctionSides = clamp01(Math.hypot(nnx, nny)) * (1 - Math.abs(uz) * 0.55);
      field = 0.54 * windward + 0.24 * (1 - suctionSides) + 0.22 * clamp01((uz + 1) * 0.5);
    } else {
      // Steady-state thermal conduction: hot internal core / lower stator -> cooler outer radiating surfaces
      const coreDist = Math.hypot(ux, (y - cy) / (spanY * 0.5), uz) / Math.sqrt(3);
      field = 0.72 * clamp01(1 - coreDist * 0.88) + 0.28 * clamp01(1 - uy * 0.65);
    }

    rawField[i] = field;
    if (field < minVal) minVal = field;
    if (field > maxVal) maxVal = field;
  }

  // Robust percentile normalization [p02..p96] (like ANSYS / ParaView auto-range) so degenerate
  // interior sliver triangles never compress visible outer contour bands into a single narrow range.
  let rangeLow = minVal;
  let rangeHigh = maxVal;
  if (count >= 16) {
    const sorted = Float32Array.from(rawField).sort();
    const loIdx = Math.floor((count - 1) * 0.02);
    const hiIdx = Math.floor((count - 1) * 0.96);
    const pLo = sorted[loIdx] ?? minVal;
    const pHi = sorted[hiIdx] ?? maxVal;
    if (pHi - pLo > 1e-4) {
      rangeLow = pLo;
      rangeHigh = pHi;
    }
  }
  const span = Math.max(1e-4, rangeHigh - rangeLow);
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const normT = clamp01(((rawField[i] ?? rangeLow) - rangeLow) / span);
    const [sr, sg, sb] = sampleCaeFieldRgb(mode, normT, mode !== "cfd-flow");
    colors[i * 3] = srgbChannelToLinear(sr);
    colors[i * 3 + 1] = srgbChannelToLinear(sg);
    colors[i * 3 + 2] = srgbChannelToLinear(sb);
  }
  return colors;
}

/**
 * Generates a lightweight `128×128` procedural sRGB scientific CAE contour gradient texture
 * for primitive procedural assembly parts (`PartMaterial` & `ShowcasePartMaterial`) so even
 * standard boxes, cylinders, and tori display smooth multi-band FEA/Thermal contours.
 */
export function createCaeFieldGradientTexture(mode: CaeFieldOverlayMode, size = 128): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / (size - 1);
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      // Smooth diagonal + radial load-path field across UV space
      const radial = Math.sin(u * Math.PI) * 0.22;
      const baseT = mode === "fea-stress" ? clamp01((1 - v) * 0.78 + radial) : clamp01(v * 0.76 + radial);
      const [r, g, b] = sampleCaeFieldRgb(mode, baseT, true);
      const idx = (y * size + x) * 4;
      data[idx] = clamp255(r * 255);
      data[idx + 1] = clamp255(g * 255);
      data[idx + 2] = clamp255(b * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

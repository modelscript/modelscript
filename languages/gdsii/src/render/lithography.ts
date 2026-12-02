// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 2D FFT Computational Lithography Simulator & Aerial Image SVG Renderer for `@modelscript/gdsii`.
 *
 * Implements an in-place Cooley-Tukey radix-2 1D/2D FFT/IFFT over `Float64Array` buffers,
 * rasterizes target GDSII mask layers (default `POLY` layer 3), applies a circular partial-coherence
 * optical pupil transfer function with optional defocus phase aberration, computes normalized
 * aerial image intensity, resist threshold contours, NILS / contrast metrics, and detects
 * bridging and pinching lithography hotspots.
 */

import { fft2dInPlace, fftRadix2InPlace } from "@modelscript/runtime";
import {
  lowerGdsiiToGeometry,
  mergeBBox,
  type GdsiiBBox,
  type GdsiiFlatPolygon,
  type GdsiiLowerOptions,
} from "../cad/index.js";
import type { GdsiiLibrary, GdsiiPoint } from "../types.js";

export interface GdsiiLithographyOptions extends GdsiiLowerOptions {
  /** Target mask layer numbers (default: `[3]` (`POLY`) if present, else first layer with polygons). */
  layers?: number[] | undefined;
  /** Power-of-2 grid dimension `N x N` (default: 128). */
  gridSize?: number | undefined;
  /** Padding fraction around layout bounding box to avoid periodic FFT wrap-around (default: 0.15). */
  paddingFrac?: number | undefined;
  /** Explicit pixel pitch in nanometers; inferred from padded bounding box if omitted. */
  pixelSizeNm?: number | undefined;
  /** Illumination wavelength in nanometers (default: 193). */
  wavelengthNm?: number | undefined;
  /** Projection lens numerical aperture (default: 0.85). */
  na?: number | undefined;
  /** Partial coherence factor `sigma` (default: 0.6). */
  sigma?: number | undefined;
  /** Optical defocus distance `z` in nanometers (default: 0). */
  defocusNm?: number | undefined;
  /** Normalized resist intensity threshold in `(0, 1)` (default: 0.3). */
  resistThreshold?: number | undefined;
}

export type GdsiiLithographyHotspotKind = "bridging" | "pinching";

export interface GdsiiLithographyHotspot {
  kind: GdsiiLithographyHotspotKind;
  gridX: number;
  gridY: number;
  xUm: number;
  yUm: number;
  pixelCount: number;
  intensity: number;
}

export interface GdsiiLithographyResult {
  topStructure: string;
  layers: number[];
  bboxUm: GdsiiBBox | null;
  gridSize: number;
  pixelSizeNm: number;
  wavelengthNm: number;
  na: number;
  sigma: number;
  defocusNm: number;
  resistThreshold: number;
  cutoffFreqCyclesPerNm: number;
  /** Binary mask transmission `M(x, y)` in `{0, 1}` (`gridSize * gridSize`). */
  maskGrid: Uint8Array;
  /** Normalized aerial image intensity `I(x, y)` in `[0, 1]` (`gridSize * gridSize`). */
  aerialImage: Float64Array;
  /** Binary printed resist image `R(x, y)` in `{0, 1}` (`gridSize * gridSize`). */
  resistGrid: Uint8Array;
  /** Michelson image contrast `(I_max - I_min) / (I_max + I_min)` over the active layout region. */
  contrast: number;
  /** Mean Normalized Image Log-Slope (NILS) along printed resist contours. */
  nils: number;
  minIntensity: number;
  maxIntensity: number;
  hotspots: GdsiiLithographyHotspot[];
  bridgingPixelCount: number;
  pinchingPixelCount: number;
  bridgingHotspotCount: number;
  pinchingHotspotCount: number;
}

export interface GdsiiLithographySvgOptions {
  widthPx?: number | undefined;
  heightPx?: number | undefined;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && (n & (n - 1)) === 0;
}

function normalizeGridSize(requested: number | undefined): number {
  const raw = Math.max(16, Math.min(1024, Math.floor(requested ?? 128)));
  if (isPowerOfTwo(raw)) return raw;
  let p = 16;
  while (p < raw && p < 1024) p <<= 1;
  return p;
}

/**
 * In-place radix-2 Cooley-Tukey 1D FFT / IFFT on power-of-2 `Float64Array` buffers.
 */
export function fft1d(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  if (n !== im.length) {
    throw new RangeError(`fft1d buffer length mismatch: re=${n}, im=${im.length}`);
  }
  if (!isPowerOfTwo(n)) {
    throw new RangeError(`fft1d requires a power-of-2 length, got ${n}`);
  }
  if (n === 1) return;
  if (n >= 64) {
    fftRadix2InPlace(re, im, inverse);
    return;
  }

  // Bit-reversal permutation
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      const ti = im[i]!;
      re[i] = re[j]!;
      im[i] = im[j]!;
      re[j] = tr;
      im[j] = ti;
    }
  }

  // Iterative butterfly stages
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const halfLen = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);

    for (let start = 0; start < n; start += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < halfLen; k++) {
        const evenIdx = start + k;
        const oddIdx = evenIdx + halfLen;
        const oddRe = re[oddIdx]!;
        const oddIm = im[oddIdx]!;

        const tRe = wRe * oddRe - wIm * oddIm;
        const tIm = wRe * oddIm + wIm * oddRe;

        const evenRe = re[evenIdx]!;
        const evenIm = im[evenIdx]!;
        re[evenIdx] = evenRe + tRe;
        im[evenIdx] = evenIm + tIm;
        re[oddIdx] = evenRe - tRe;
        im[oddIdx] = evenIm - tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] = re[i]! * invN;
      im[i] = im[i]! * invN;
    }
  }
}

function runFft2d(re: Float64Array, im: Float64Array, width: number, height: number, inverse: boolean): void {
  if (!isPowerOfTwo(width) || !isPowerOfTwo(height)) {
    throw new RangeError(`fft2d requires power-of-2 dimensions, got ${width}x${height}`);
  }
  const expected = width * height;
  if (re.length !== expected || im.length !== expected) {
    throw new RangeError(`fft2d buffer length mismatch: expected ${expected}, got re=${re.length}, im=${im.length}`);
  }
  if (expected >= 256) {
    fft2dInPlace(re, im, width, height, inverse);
    return;
  }

  // Transform rows in-place via TypedArray views
  for (let y = 0; y < height; y++) {
    const off = y * width;
    fft1d(re.subarray(off, off + width), im.subarray(off, off + width), inverse);
  }

  // Transform columns using reusable column scratch buffers
  const colRe = new Float64Array(height);
  const colIm = new Float64Array(height);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      const idx = y * width + x;
      colRe[y] = re[idx]!;
      colIm[y] = im[idx]!;
    }
    fft1d(colRe, colIm, inverse);
    for (let y = 0; y < height; y++) {
      const idx = y * width + x;
      re[idx] = colRe[y]!;
      im[idx] = colIm[y]!;
    }
  }
}

/**
 * In-place 2D forward radix-2 FFT over row-major `width x height` buffers.
 */
export function fft2d(re: Float64Array, im: Float64Array, width: number, height: number): void {
  runFft2d(re, im, width, height, false);
}

/**
 * In-place 2D inverse radix-2 FFT over row-major `width x height` buffers.
 */
export function ifft2d(re: Float64Array, im: Float64Array, width: number, height: number): void {
  runFft2d(re, im, width, height, true);
}

function pointInPolygon(x: number, y: number, pts: readonly GdsiiPoint[]): boolean {
  const n = pts.length;
  if (n < 3) return false;
  let inside = false;
  let j = n - 1;
  for (let i = 0; i < n; i++) {
    const pi = pts[i]!;
    const pj = pts[j]!;
    const intersects = pi.y > y !== pj.y > y && x < ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
    j = i;
  }
  return inside;
}

function resolveLithoLayers(
  polygons: readonly GdsiiFlatPolygon[],
  explicitLayers: readonly number[] | undefined,
): number[] {
  const presentLayers = new Set<number>();
  for (const poly of polygons) {
    if (poly.areaUm2 > 0) presentLayers.add(poly.layer);
  }
  if (explicitLayers && explicitLayers.length > 0) {
    const filtered = explicitLayers.filter((l) => presentLayers.has(l));
    return filtered.length > 0 ? [...new Set(filtered)] : [...explicitLayers];
  }
  if (presentLayers.has(3)) return [3];
  const sorted = [...presentLayers].sort((a, b) => a - b);
  return sorted.length > 0 ? [sorted[0]!] : [];
}

function labelConnectedComponents(
  grid: Uint8Array,
  n: number,
  connectivity: 4 | 8 = 4,
): { labels: Int32Array; count: number } {
  const total = n * n;
  const labels = new Int32Array(total);
  const queue = new Int32Array(total);
  let count = 0;

  const dx4 = [-1, 1, 0, 0];
  const dy4 = [0, 0, -1, 1];
  const dx8 = [-1, 0, 1, -1, 1, -1, 0, 1];
  const dy8 = [-1, -1, -1, 0, 0, 1, 1, 1];
  const dx = connectivity === 8 ? dx8 : dx4;
  const dy = connectivity === 8 ? dy8 : dy4;

  for (let i = 0; i < total; i++) {
    if (grid[i] !== 1 || labels[i] !== 0) continue;
    count++;
    labels[i] = count;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = i;

    while (qHead < qTail) {
      const curr = queue[qHead++]!;
      const cy = Math.floor(curr / n);
      const cx = curr - cy * n;
      for (let d = 0; d < dx.length; d++) {
        const nx = cx + dx[d]!;
        const ny = cy + dy[d]!;
        if (nx < 0 || nx >= n || ny < 0 || ny >= n) continue;
        const nIdx = ny * n + nx;
        if (grid[nIdx] === 1 && labels[nIdx] === 0) {
          labels[nIdx] = count;
          queue[qTail++] = nIdx;
        }
      }
    }
  }

  return { labels, count };
}

function estimateCdNm(maskGrid: Uint8Array, n: number, pixelSizeNm: number, fallbackNm: number): number {
  const runs: number[] = [];
  for (let y = 0; y < n; y++) {
    const off = y * n;
    let run = 0;
    for (let x = 0; x < n; x++) {
      if (maskGrid[off + x] === 1) {
        run++;
      } else if (run > 0) {
        runs.push(run);
        run = 0;
      }
    }
    if (run > 0) runs.push(run);
  }
  for (let x = 0; x < n; x++) {
    let run = 0;
    for (let y = 0; y < n; y++) {
      if (maskGrid[y * n + x] === 1) {
        run++;
      } else if (run > 0) {
        runs.push(run);
        run = 0;
      }
    }
    if (run > 0) runs.push(run);
  }
  if (runs.length === 0) return fallbackNm;
  runs.sort((a, b) => a - b);
  const minRun = runs[0]!;
  return Math.max(pixelSizeNm, minRun * pixelSizeNm);
}

/**
 * Simulates optical lithography (2D FFT + partial-coherence pupil filter + resist threshold)
 * on a `GdsiiLibrary` layout and detects bridging & pinching hotspots.
 */
export function simulateGdsiiLithography(
  library: GdsiiLibrary,
  options?: GdsiiLithographyOptions,
): GdsiiLithographyResult {
  const flat = lowerGdsiiToGeometry(library, options);
  const gridSize = normalizeGridSize(options?.gridSize);
  const totalPixels = gridSize * gridSize;

  const paddingFrac = clamp(options?.paddingFrac ?? 0.15, 0, 0.5);
  const wavelengthNm = Math.max(1, options?.wavelengthNm ?? 193);
  const na = clamp(options?.na ?? 0.85, 0.05, 1.8);
  const sigma = clamp(options?.sigma ?? 0.6, 0, 1.2);
  const defocusNm = options?.defocusNm ?? 0;
  const resistThreshold = clamp(options?.resistThreshold ?? 0.3, 0.01, 0.99);
  const cutoffFreqCyclesPerNm = ((1 + sigma) * na) / wavelengthNm;

  const targetLayers = resolveLithoLayers(flat.polygons, options?.layers);
  const layerSet = new Set<number>(targetLayers);
  const selectedPolys = flat.polygons.filter((p) => p.areaUm2 > 0 && layerSet.has(p.layer));

  let bboxUm: GdsiiBBox | null = null;
  for (const poly of selectedPolys) {
    bboxUm = mergeBBox(bboxUm, poly.bboxUm);
  }

  const maskGrid = new Uint8Array(totalPixels);
  const aerialImage = new Float64Array(totalPixels);
  const resistGrid = new Uint8Array(totalPixels);

  if (!bboxUm || bboxUm.width <= 0 || bboxUm.height <= 0 || selectedPolys.length === 0) {
    return {
      topStructure: flat.topStructure,
      layers: targetLayers,
      bboxUm,
      gridSize,
      pixelSizeNm: options?.pixelSizeNm ?? 10,
      wavelengthNm,
      na,
      sigma,
      defocusNm,
      resistThreshold,
      cutoffFreqCyclesPerNm,
      maskGrid,
      aerialImage,
      resistGrid,
      contrast: 0,
      nils: 0,
      minIntensity: 0,
      maxIntensity: 0,
      hotspots: [],
      bridgingPixelCount: 0,
      pinchingPixelCount: 0,
      bridgingHotspotCount: 0,
      pinchingHotspotCount: 0,
    };
  }

  const paddedW = bboxUm.width * (1 + 2 * paddingFrac);
  const paddedH = bboxUm.height * (1 + 2 * paddingFrac);
  const spanUm = Math.max(paddedW, paddedH, 0.05);
  const pixelSizeNm = Math.max(0.25, options?.pixelSizeNm ?? (spanUm * 1000) / gridSize);
  const pixelSizeUm = pixelSizeNm / 1000;
  const windowUm = gridSize * pixelSizeUm;
  const originXUm = 0.5 * (bboxUm.minX + bboxUm.maxX) - 0.5 * windowUm;
  const originYUm = 0.5 * (bboxUm.minY + bboxUm.maxY) - 0.5 * windowUm;

  // Rasterize binary mask transmission M(x, y) in {0, 1}
  for (const poly of selectedPolys) {
    const cStart = clamp(Math.floor((poly.bboxUm.minX - originXUm) / pixelSizeUm), 0, gridSize - 1);
    const cEnd = clamp(Math.floor((poly.bboxUm.maxX - originXUm) / pixelSizeUm), 0, gridSize - 1);
    const rStart = clamp(Math.floor((poly.bboxUm.minY - originYUm) / pixelSizeUm), 0, gridSize - 1);
    const rEnd = clamp(Math.floor((poly.bboxUm.maxY - originYUm) / pixelSizeUm), 0, gridSize - 1);

    let polyHits = 0;
    for (let r = rStart; r <= rEnd; r++) {
      const py = originYUm + (r + 0.5) * pixelSizeUm;
      const rowOff = r * gridSize;
      for (let c = cStart; c <= cEnd; c++) {
        const idx = rowOff + c;
        if (maskGrid[idx] === 1) {
          polyHits++;
          continue;
        }
        const px = originXUm + (c + 0.5) * pixelSizeUm;
        if (pointInPolygon(px, py, poly.pointsUm)) {
          maskGrid[idx] = 1;
          polyHits++;
        }
      }
    }

    // Ensure ultra-thin sub-pixel polygons still register at least on intersecting cells
    if (polyHits === 0) {
      for (let r = rStart; r <= rEnd; r++) {
        const rowOff = r * gridSize;
        for (let c = cStart; c <= cEnd; c++) {
          maskGrid[rowOff + c] = 1;
        }
      }
    }
  }

  // Forward 2D FFT of binary mask M(x, y)
  const specRe = new Float64Array(totalPixels);
  const specIm = new Float64Array(totalPixels);
  for (let i = 0; i < totalPixels; i++) {
    specRe[i] = maskGrid[i]!;
  }
  fft2d(specRe, specIm, gridSize, gridSize);

  // Optical pupil filter P(fx, fy) with partial coherence taper and optional defocus phase
  const fCut = cutoffFreqCyclesPerNm;
  const fCore = Math.max(0, ((1 - sigma) * na) / wavelengthNm);
  const taperSpan = Math.max(fCut - fCore, 1e-12);
  const invDomainNm = 1 / (gridSize * pixelSizeNm);
  const halfN = gridSize >> 1;
  const hasDefocus = Math.abs(defocusNm) > 1e-12;

  for (let ky = 0; ky < gridSize; ky++) {
    const sy = ky <= halfN ? ky : ky - gridSize;
    const fy = sy * invDomainNm;
    const rowOff = ky * gridSize;
    for (let kx = 0; kx < gridSize; kx++) {
      const sx = kx <= halfN ? kx : kx - gridSize;
      const fx = sx * invDomainNm;
      const f = Math.hypot(fx, fy);
      const idx = rowOff + kx;

      if (f >= fCut) {
        specRe[idx] = 0;
        specIm[idx] = 0;
        continue;
      }

      const amp = f <= fCore ? 1 : 0.5 * (1 + Math.cos(Math.PI * ((f - fCore) / taperSpan)));

      if (hasDefocus) {
        const phase = -Math.PI * wavelengthNm * defocusNm * (f * f);
        const hRe = amp * Math.cos(phase);
        const hIm = amp * Math.sin(phase);
        const re = specRe[idx]!;
        const im = specIm[idx]!;
        specRe[idx] = re * hRe - im * hIm;
        specIm[idx] = re * hIm + im * hRe;
      } else if (amp < 1) {
        specRe[idx] = specRe[idx]! * amp;
        specIm[idx] = specIm[idx]! * amp;
      }
    }
  }

  // Inverse 2D FFT -> aerial image intensity I(x, y) = |E(x, y)|^2 normalized to [0, 1]
  ifft2d(specRe, specIm, gridSize, gridSize);

  let maxRawIntensity = 0;
  for (let i = 0; i < totalPixels; i++) {
    const re = specRe[i]!;
    const im = specIm[i]!;
    const intensity = re * re + im * im;
    aerialImage[i] = intensity;
    if (intensity > maxRawIntensity) maxRawIntensity = intensity;
  }

  const normScale = maxRawIntensity > 1 ? 1 / maxRawIntensity : 1;
  for (let i = 0; i < totalPixels; i++) {
    aerialImage[i] = clamp(aerialImage[i]! * normScale, 0, 1);
    resistGrid[i] = aerialImage[i]! >= resistThreshold ? 1 : 0;
  }

  // Active layout ROI for contrast calculation (excludes distant zero-padded corners)
  const roiC0 = clamp(Math.floor((bboxUm.minX - originXUm) / pixelSizeUm) - 2, 0, gridSize - 1);
  const roiC1 = clamp(Math.ceil((bboxUm.maxX - originXUm) / pixelSizeUm) + 2, 0, gridSize - 1);
  const roiR0 = clamp(Math.floor((bboxUm.minY - originYUm) / pixelSizeUm) - 2, 0, gridSize - 1);
  const roiR1 = clamp(Math.ceil((bboxUm.maxY - originYUm) / pixelSizeUm) + 2, 0, gridSize - 1);

  let minIntensity = 1;
  let maxIntensity = 0;
  for (let r = roiR0; r <= roiR1; r++) {
    const off = r * gridSize;
    for (let c = roiC0; c <= roiC1; c++) {
      const val = aerialImage[off + c]!;
      if (val < minIntensity) minIntensity = val;
      if (val > maxIntensity) maxIntensity = val;
    }
  }
  const contrast =
    maxIntensity + minIntensity > 1e-9 ? (maxIntensity - minIntensity) / (maxIntensity + minIntensity) : 0;

  // NILS along printed resist boundary edges
  const cdNm = estimateCdNm(maskGrid, gridSize, pixelSizeNm, wavelengthNm / (2 * na));
  let nilsSum = 0;
  let nilsCount = 0;
  for (let r = 1; r < gridSize - 1; r++) {
    const off = r * gridSize;
    for (let c = 1; c < gridSize - 1; c++) {
      const idx = off + c;
      if (resistGrid[idx] !== 1) continue;
      const isEdge =
        resistGrid[idx - 1] === 0 ||
        resistGrid[idx + 1] === 0 ||
        resistGrid[idx - gridSize] === 0 ||
        resistGrid[idx + gridSize] === 0;
      if (!isEdge) continue;

      const dIdx = (aerialImage[idx + 1]! - aerialImage[idx - 1]!) / (2 * pixelSizeNm);
      const dIdy = (aerialImage[idx + gridSize]! - aerialImage[idx - gridSize]!) / (2 * pixelSizeNm);
      const gradI = Math.hypot(dIdx, dIdy);
      const localI = Math.max(aerialImage[idx]!, 1e-4);
      nilsSum += cdNm * (gradI / localI);
      nilsCount++;
    }
  }
  const nils = nilsCount > 0 ? nilsSum / nilsCount : 0;

  // Hotspot detection: bridging & pinching
  const maskCC = labelConnectedComponents(maskGrid, gridSize, 4);
  const resistCC = labelConnectedComponents(resistGrid, gridSize, 4);

  const resistToMaskComps = new Map<number, Set<number>>();
  const maskToResistComps = new Map<number, Set<number>>();
  const maskCompPrintedCount = new Int32Array(maskCC.count + 1);

  for (let i = 0; i < totalPixels; i++) {
    const mId = maskCC.labels[i]!;
    const rId = resistCC.labels[i]!;
    if (mId > 0 && rId > 0) {
      maskCompPrintedCount[mId] = maskCompPrintedCount[mId]! + 1;
      let rSet = resistToMaskComps.get(rId);
      if (!rSet) {
        rSet = new Set<number>();
        resistToMaskComps.set(rId, rSet);
      }
      rSet.add(mId);

      let mSet = maskToResistComps.get(mId);
      if (!mSet) {
        mSet = new Set<number>();
        maskToResistComps.set(mId, mSet);
      }
      mSet.add(rId);
    }
  }

  const bridgingMask = new Uint8Array(totalPixels);
  const pinchingMask = new Uint8Array(totalPixels);
  const searchRadius = clamp(Math.ceil((0.35 * wavelengthNm) / (na * pixelSizeNm)), 2, 6);

  // Detect bridging: M=0, R=1 pixels connecting separate mask features or narrowing spaces
  for (let r = 0; r < gridSize; r++) {
    const off = r * gridSize;
    for (let c = 0; c < gridSize; c++) {
      const idx = off + c;
      if (maskGrid[idx] !== 0 || resistGrid[idx] !== 1) continue;
      const rId = resistCC.labels[idx]!;
      const overlappedMasks = resistToMaskComps.get(rId);
      const isMergedComp = overlappedMasks !== undefined && overlappedMasks.size >= 2;

      // Check whether opposite sides within searchRadius hit >= 2 distinct mask components or enclose a dark space
      const nearbyMaskIds = new Set<number>();
      let hitLeft = false;
      let hitRight = false;
      let hitDown = false;
      let hitUp = false;

      for (let d = 1; d <= searchRadius; d++) {
        if (c - d >= 0 && maskGrid[off + (c - d)] === 1) {
          hitLeft = true;
          nearbyMaskIds.add(maskCC.labels[off + (c - d)]!);
        }
        if (c + d < gridSize && maskGrid[off + (c + d)] === 1) {
          hitRight = true;
          nearbyMaskIds.add(maskCC.labels[off + (c + d)]!);
        }
        if (r - d >= 0 && maskGrid[(r - d) * gridSize + c] === 1) {
          hitDown = true;
          nearbyMaskIds.add(maskCC.labels[(r - d) * gridSize + c]!);
        }
        if (r + d < gridSize && maskGrid[(r + d) * gridSize + c] === 1) {
          hitUp = true;
          nearbyMaskIds.add(maskCC.labels[(r + d) * gridSize + c]!);
        }
      }

      if (isMergedComp && (nearbyMaskIds.size >= 2 || (hitLeft && hitRight) || (hitDown && hitUp))) {
        bridgingMask[idx] = 1;
      } else if ((hitLeft && hitRight) || (hitDown && hitUp)) {
        // Space narrowed/pinched shut between two opposing bright mask edges
        bridgingMask[idx] = 1;
      }
    }
  }

  // Detect pinching: M=1, R=0 pixels along interior features (excluding normal 90-deg corner rounding),
  // split features, or unprinted features
  for (let r = 0; r < gridSize; r++) {
    const off = r * gridSize;
    for (let c = 0; c < gridSize; c++) {
      const idx = off + c;
      if (maskGrid[idx] !== 1 || resistGrid[idx] !== 0) continue;
      const mId = maskCC.labels[idx]!;
      const printedPixels = maskCompPrintedCount[mId] ?? 0;
      const splitCount = maskToResistComps.get(mId)?.size ?? 0;
      const isCore8 =
        c > 0 &&
        c + 1 < gridSize &&
        r > 0 &&
        r + 1 < gridSize &&
        maskGrid[idx - 1] === 1 &&
        maskGrid[idx + 1] === 1 &&
        maskGrid[idx - gridSize] === 1 &&
        maskGrid[idx + gridSize] === 1 &&
        maskGrid[idx - gridSize - 1] === 1 &&
        maskGrid[idx - gridSize + 1] === 1 &&
        maskGrid[idx + gridSize - 1] === 1 &&
        maskGrid[idx + gridSize + 1] === 1;
      const hasXSpan2 = c >= 2 && c + 2 < gridSize && maskGrid[idx - 2] === 1 && maskGrid[idx + 2] === 1;
      const hasYSpan2 =
        r >= 2 && r + 2 < gridSize && maskGrid[idx - 2 * gridSize] === 1 && maskGrid[idx + 2 * gridSize] === 1;
      const isInterior = isCore8 && (hasXSpan2 || hasYSpan2);

      if (isInterior || printedPixels === 0 || splitCount >= 2) {
        pinchingMask[idx] = 1;
      }
    }
  }

  let bridgingPixelCount = 0;
  let pinchingPixelCount = 0;
  for (let i = 0; i < totalPixels; i++) {
    if (bridgingMask[i] === 1) bridgingPixelCount++;
    if (pinchingMask[i] === 1) pinchingPixelCount++;
  }

  const hotspots: GdsiiLithographyHotspot[] = [];
  const collectHotspots = (mask: Uint8Array, kind: GdsiiLithographyHotspotKind): number => {
    const cc = labelConnectedComponents(mask, gridSize, 8);
    if (cc.count === 0) return 0;

    const sumX = new Float64Array(cc.count + 1);
    const sumY = new Float64Array(cc.count + 1);
    const counts = new Int32Array(cc.count + 1);
    const extIntensity = new Float64Array(cc.count + 1);
    extIntensity.fill(kind === "bridging" ? 0 : 1);

    for (let r = 0; r < gridSize; r++) {
      const off = r * gridSize;
      for (let c = 0; c < gridSize; c++) {
        const idx = off + c;
        const label = cc.labels[idx]!;
        if (label === 0) continue;
        sumX[label] = sumX[label]! + c;
        sumY[label] = sumY[label]! + r;
        counts[label] = counts[label]! + 1;
        const val = aerialImage[idx]!;
        if (kind === "bridging") {
          if (val > extIntensity[label]!) extIntensity[label] = val;
        } else if (val < extIntensity[label]!) {
          extIntensity[label] = val;
        }
      }
    }

    for (let id = 1; id <= cc.count; id++) {
      const cnt = counts[id]!;
      if (cnt === 0) continue;
      const gx = sumX[id]! / cnt;
      const gy = sumY[id]! / cnt;
      hotspots.push({
        kind,
        gridX: gx,
        gridY: gy,
        xUm: originXUm + (gx + 0.5) * pixelSizeUm,
        yUm: originYUm + (gy + 0.5) * pixelSizeUm,
        pixelCount: cnt,
        intensity: extIntensity[id]!,
      });
    }
    return cc.count;
  };

  const bridgingHotspotCount = collectHotspots(bridgingMask, "bridging");
  const pinchingHotspotCount = collectHotspots(pinchingMask, "pinching");

  return {
    topStructure: flat.topStructure,
    layers: targetLayers,
    bboxUm,
    gridSize,
    pixelSizeNm,
    wavelengthNm,
    na,
    sigma,
    defocusNm,
    resistThreshold,
    cutoffFreqCyclesPerNm,
    maskGrid,
    aerialImage,
    resistGrid,
    contrast,
    nils,
    minIntensity,
    maxIntensity,
    hotspots,
    bridgingPixelCount,
    pinchingPixelCount,
    bridgingHotspotCount,
    pinchingHotspotCount,
  };
}

function aerialColor(intensity: number): string {
  const t = clamp(intensity, 0, 1);
  // Dark substrate (#0b1120) -> Indigo (#1e3a8a) -> Cyan (#06b6d4) -> Amber (#fde047) -> White (#f8fafc)
  const stops: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.0, 11, 17, 32],
    [0.25, 30, 58, 138],
    [0.55, 6, 182, 212],
    [0.82, 253, 224, 71],
    [1.0, 248, 250, 252],
  ];

  let lo = stops[0]!;
  let hi = stops[stops.length - 1]!;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    if (t >= a[0] && t <= b[0]) {
      lo = a;
      hi = b;
      break;
    }
  }
  const span = Math.max(hi[0] - lo[0], 1e-6);
  const f = (t - lo[0]) / span;
  const r = Math.round(lo[1] + (hi[1] - lo[1]) * f);
  const g = Math.round(lo[2] + (hi[2] - lo[2]) * f);
  const b = Math.round(lo[3] + (hi[3] - lo[3]) * f);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

function buildGridContourPath(
  grid: Uint8Array,
  n: number,
  marginLeft: number,
  marginTop: number,
  cellW: number,
  cellH: number,
): string {
  const segs: string[] = [];
  for (let r = 0; r < n; r++) {
    const syTop = marginTop + (n - 1 - r) * cellH;
    const syBot = syTop + cellH;
    const off = r * n;
    for (let c = 0; c < n; c++) {
      if (grid[off + c] !== 1) continue;
      const sxLeft = marginLeft + c * cellW;
      const sxRight = sxLeft + cellW;

      if (c === 0 || grid[off + c - 1] === 0) {
        segs.push(`M${sxLeft.toFixed(1)},${syBot.toFixed(1)}V${syTop.toFixed(1)}`);
      }
      if (c + 1 === n || grid[off + c + 1] === 0) {
        segs.push(`M${sxRight.toFixed(1)},${syBot.toFixed(1)}V${syTop.toFixed(1)}`);
      }
      if (r === 0 || grid[(r - 1) * n + c] === 0) {
        segs.push(`M${sxLeft.toFixed(1)},${syBot.toFixed(1)}H${sxRight.toFixed(1)}`);
      }
      if (r + 1 === n || grid[(r + 1) * n + c] === 0) {
        segs.push(`M${sxLeft.toFixed(1)},${syTop.toFixed(1)}H${sxRight.toFixed(1)}`);
      }
    }
  }
  return segs.join("");
}

function escapeXml(str: string): string {
  return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/**
 * Renders an SVG visualization containing the aerial image intensity heatmap, ideal mask contour,
 * simulated resist contour, and bridging/pinching hotspot markers.
 */
export function renderLithographySvg(result: GdsiiLithographyResult, options?: GdsiiLithographySvgOptions): string {
  const widthPx = Math.max(360, Math.floor(options?.widthPx ?? 760));
  const heightPx = Math.max(320, Math.floor(options?.heightPx ?? 640));

  const marginLeft = 28;
  const marginTop = 64;
  const marginRight = 152;
  const marginBottom = 46;
  const plotSize = Math.max(100, Math.min(widthPx - marginLeft - marginRight, heightPx - marginTop - marginBottom));
  const n = result.gridSize;
  const cellW = plotSize / n;
  const cellH = plotSize / n;

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}" viewBox="0 0 ${widthPx} ${heightPx}">`,
  );
  lines.push(`<defs>`);
  lines.push(`  <linearGradient id="aerialScale" x1="0" y1="1" x2="0" y2="0">`);
  lines.push(`    <stop offset="0%" stop-color="#0b1120"/>`);
  lines.push(`    <stop offset="25%" stop-color="#1e3a8a"/>`);
  lines.push(`    <stop offset="55%" stop-color="#06b6d4"/>`);
  lines.push(`    <stop offset="82%" stop-color="#fde047"/>`);
  lines.push(`    <stop offset="100%" stop-color="#f8fafc"/>`);
  lines.push(`  </linearGradient>`);
  lines.push(`</defs>`);

  lines.push(`<rect x="0" y="0" width="${widthPx}" height="${heightPx}" fill="#0b1120"/>`);
  lines.push(
    `<rect x="${marginLeft}" y="${marginTop}" width="${plotSize.toFixed(1)}" height="${plotSize.toFixed(1)}" fill="#0b1120" stroke="#334155" stroke-width="1"/>`,
  );

  const titleName = escapeXml(result.topStructure || "GDSII_LITHO");
  const layerLabel = result.layers.length > 0 ? result.layers.map((l) => `L${l}`).join(", ") : "none";
  lines.push(
    `<text x="${marginLeft}" y="26" fill="#f8fafc" font-family="ui-sans-serif, system-ui, sans-serif" font-size="15" font-weight="600">2D FFT Optical Lithography — ${titleName} (${layerLabel})</text>`,
  );
  lines.push(
    `<text x="${marginLeft}" y="46" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">λ=${result.wavelengthNm}nm  NA=${result.na.toFixed(2)}  σ=${result.sigma.toFixed(2)}  z=${result.defocusNm}nm  Contrast=${result.contrast.toFixed(2)}  NILS=${result.nils.toFixed(2)}  Hotspots=${result.hotspots.length}</text>`,
  );

  // Aerial image intensity heatmap (quantized run-length merged per row)
  lines.push(`<g data-layer="aerial-intensity">`);
  const quantSteps = 32;
  for (let r = 0; r < n; r++) {
    const sy = marginTop + (n - 1 - r) * cellH;
    const off = r * n;
    let c = 0;
    while (c < n) {
      const q = Math.round(clamp(result.aerialImage[off + c] ?? 0, 0, 1) * quantSteps);
      let runEnd = c + 1;
      while (runEnd < n) {
        const nq = Math.round(clamp(result.aerialImage[off + runEnd] ?? 0, 0, 1) * quantSteps);
        if (nq !== q) break;
        runEnd++;
      }
      if (q > 0) {
        const sx = marginLeft + c * cellW;
        const rw = (runEnd - c) * cellW + 0.25;
        const rh = cellH + 0.25;
        lines.push(
          `  <rect x="${sx.toFixed(2)}" y="${sy.toFixed(2)}" width="${rw.toFixed(2)}" height="${rh.toFixed(2)}" fill="${aerialColor(q / quantSteps)}"/>`,
        );
      }
      c = runEnd;
    }
  }
  lines.push(`</g>`);

  // Ideal mask contour
  const maskPath = buildGridContourPath(result.maskGrid, n, marginLeft, marginTop, cellW, cellH);
  if (maskPath) {
    lines.push(
      `<path data-layer="ideal-mask-contour" d="${maskPath}" fill="none" stroke="#38bdf8" stroke-width="1.2" stroke-dasharray="3 2" opacity="0.85"/>`,
    );
  }

  // Simulated resist contour
  const resistPath = buildGridContourPath(result.resistGrid, n, marginLeft, marginTop, cellW, cellH);
  if (resistPath) {
    lines.push(
      `<path data-layer="resist-contour" d="${resistPath}" fill="none" stroke="#4ade80" stroke-width="1.4" opacity="0.95"/>`,
    );
  }

  // Hotspot markers
  lines.push(`<g data-layer="hotspots">`);
  for (const hs of result.hotspots.slice(0, 64)) {
    const cx = marginLeft + (hs.gridX + 0.5) * cellW;
    const cy = marginTop + (n - 1 - hs.gridY + 0.5) * cellH;
    if (hs.kind === "bridging") {
      lines.push(
        `  <circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="5.5" fill="none" stroke="#ef4444" stroke-width="1.8"/>`,
      );
      lines.push(
        `  <line x1="${(cx - 4).toFixed(2)}" y1="${(cy - 4).toFixed(2)}" x2="${(cx + 4).toFixed(2)}" y2="${(cy + 4).toFixed(2)}" stroke="#ef4444" stroke-width="1.4"/>`,
      );
    } else {
      lines.push(
        `  <polygon points="${cx.toFixed(2)},${(cy - 6).toFixed(2)} ${(cx + 5.5).toFixed(2)},${(cy + 4.5).toFixed(2)} ${(cx - 5.5).toFixed(2)},${(cy + 4.5).toFixed(2)}" fill="none" stroke="#f97316" stroke-width="1.8"/>`,
      );
    }
  }
  lines.push(`</g>`);

  // Legend & intensity scale bar
  const legX = marginLeft + plotSize + 20;
  const barY = marginTop + 16;
  const barH = Math.max(80, Math.min(220, plotSize - 130));
  lines.push(`<g data-layer="legend">`);
  lines.push(
    `  <text x="${legX}" y="${marginTop + 6}" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11" font-weight="600">Intensity</text>`,
  );
  lines.push(
    `  <rect x="${legX}" y="${barY}" width="16" height="${barH}" fill="url(#aerialScale)" stroke="#475569" stroke-width="1"/>`,
  );
  lines.push(
    `  <text x="${legX + 24}" y="${barY + 10}" fill="#f8fafc" font-family="ui-monospace, monospace" font-size="10">1.00</text>`,
  );
  lines.push(
    `  <text x="${legX + 24}" y="${(barY + barH * (1 - result.resistThreshold) + 3).toFixed(1)}" fill="#4ade80" font-family="ui-monospace, monospace" font-size="10">Th=${result.resistThreshold.toFixed(2)}</text>`,
  );
  lines.push(
    `  <text x="${legX + 24}" y="${barY + barH}" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="10">0.00</text>`,
  );

  const keyY = barY + barH + 26;
  lines.push(
    `  <line x1="${legX}" y1="${keyY}" x2="${legX + 18}" y2="${keyY}" stroke="#38bdf8" stroke-width="1.5" stroke-dasharray="3 2"/>`,
  );
  lines.push(
    `  <text x="${legX + 24}" y="${keyY + 4}" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="10">Mask (M)</text>`,
  );
  lines.push(
    `  <line x1="${legX}" y1="${keyY + 20}" x2="${legX + 18}" y2="${keyY + 20}" stroke="#4ade80" stroke-width="1.8"/>`,
  );
  lines.push(
    `  <text x="${legX + 24}" y="${keyY + 24}" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="10">Resist (R)</text>`,
  );
  lines.push(`  <circle cx="${legX + 9}" cy="${keyY + 40}" r="4.5" fill="none" stroke="#ef4444" stroke-width="1.6"/>`);
  lines.push(
    `  <text x="${legX + 24}" y="${keyY + 44}" fill="#fca5a5" font-family="ui-sans-serif, system-ui, sans-serif" font-size="10">Bridge (${result.bridgingHotspotCount})</text>`,
  );
  lines.push(
    `  <polygon points="${legX + 9},${keyY + 54} ${legX + 14},${keyY + 63} ${legX + 4},${keyY + 63}" fill="none" stroke="#f97316" stroke-width="1.6"/>`,
  );
  lines.push(
    `  <text x="${legX + 24}" y="${keyY + 62}" fill="#fdba74" font-family="ui-sans-serif, system-ui, sans-serif" font-size="10">Pinch (${result.pinchingHotspotCount})</text>`,
  );
  lines.push(`</g>`);

  lines.push(
    `<text x="${marginLeft}" y="${heightPx - 14}" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Grid ${n}x${n}  px=${result.pixelSizeNm.toFixed(1)}nm  fc=${(result.cutoffFreqCyclesPerNm * 1e3).toFixed(2)} cyc/um</text>`,
  );
  lines.push(`</svg>`);
  return lines.join("\n") + "\n";
}

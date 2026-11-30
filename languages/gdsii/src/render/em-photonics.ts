// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 2.5D RF S-Parameter Extractor & 2D TMz FDTD Photonics Waveguide Solver for `@modelscript/gdsii`.
 *
 * Includes:
 * 1. `extractGdsiiRfSParameters`: Extracts planar metal trace/spiral inductor `R(f)`, `L`, `C`
 *    parasitics (with skin-effect resistance and Wheeler/microstrip inductance), converts a
 *    2-port pi-network ABCD matrix to passive S-parameters (`S11`, `S21`, `S12`, `S22`), and
 *    emits Touchstone v1.1 (`.s2p`) output.
 * 2. `simulateGdsiiWaveguide2d` + `renderWaveguideFieldSvg`: Rasterizes waveguide polygons onto
 *    a 2D refractive-index map and runs a Courant-limited 2D TMz Yee-grid FDTD (`Ez`, `Hx`, `Hy`)
 *    with absorbing sponge boundaries and a CW optical source.
 */

import {
  DEFAULT_CMOS_LAYER_STACK,
  lowerGdsiiToGeometry,
  mergeBBox,
  type GdsiiBBox,
  type GdsiiFlatPolygon,
  type GdsiiLowerOptions,
} from "../cad/index.js";
import type { GdsiiLayerStackEntry, GdsiiLibrary, GdsiiPoint } from "../types.js";

const MU_0 = 4 * Math.PI * 1e-7;

export interface GdsiiSParamValue {
  re: number;
  im: number;
  magDb: number;
  phaseDeg: number;
}

export interface GdsiiRfSParamPoint {
  freqHz: number;
  rOhm: number;
  reactanceOhm: number;
  s11: GdsiiSParamValue;
  s21: GdsiiSParamValue;
  s12: GdsiiSParamValue;
  s22: GdsiiSParamValue;
  insertionLossDb: number;
  returnLossDb: number;
}

export interface GdsiiRfOptions extends GdsiiLowerOptions {
  /** Target metal layers for RF extraction (default: `[5, 7]`, falling back to metal/present layers). */
  targetLayers?: number[] | undefined;
  /** CMOS process layer stack definitions (default: `DEFAULT_CMOS_LAYER_STACK`). */
  layerStack?: GdsiiLayerStackEntry[] | undefined;
  /** Evaluation frequencies in Hz (default: 10 points from `1e8` to `1e10` Hz). */
  freqsHz?: ReadonlyArray<number> | undefined;
  /** Reference port impedance in Ohms (default: `50`). */
  z0Ohm?: number | undefined;
}

export interface GdsiiRfSParamResult {
  topStructure: string;
  targetLayers: number[];
  bboxUm: GdsiiBBox | null;
  z0Ohm: number;
  rDcOhm: number;
  inductanceH: number;
  capacitanceF: number;
  totalTraceLengthUm: number;
  effectiveWidthUm: number;
  estimatedTurns: number;
  points: GdsiiRfSParamPoint[];
  touchstoneS2p: string;
}

export interface GdsiiWaveguideOptions extends GdsiiLowerOptions {
  /** Waveguide core layers (default: `[3]` POLY, else `[2]` ACTIVE, else first present layer). */
  layers?: number[] | undefined;
  /** Grid columns along X (default: 64). */
  gridCols?: number | undefined;
  /** Grid rows along Y (default: 48). */
  gridRows?: number | undefined;
  /** Core refractive index (default: 3.48 for silicon at 1550nm). */
  nCore?: number | undefined;
  /** Cladding refractive index (default: 1.44 for SiO2). */
  nClad?: number | undefined;
  /** Free-space optical wavelength in nanometers (default: 1550). */
  wavelengthNm?: number | undefined;
  /** Number of FDTD time steps (default: 120). */
  steps?: number | undefined;
}

export interface GdsiiWaveguideResult {
  topStructure: string;
  layers: number[];
  bboxUm: GdsiiBBox | null;
  gridCols: number;
  gridRows: number;
  cellSizeUm: number;
  nCore: number;
  nClad: number;
  wavelengthNm: number;
  steps: number;
  courantNumber: number;
  /** Refractive index map `n(x, y)` (`gridRows * gridCols`). */
  refractiveIndexGrid: Float64Array;
  /** Binary waveguide core mask (`gridRows * gridCols`, 1 = core). */
  coreMask: Uint8Array;
  /** Instantaneous final electric field `Ez` (`gridRows * gridCols`). */
  ezGrid: Float64Array;
  /** Time-averaged steady-state optical intensity `|Ez|^2` (`gridRows * gridCols`). */
  intensityGrid: Float64Array;
  maxIntensity: number;
  coreConfinementRatio: number;
  transmissionRatio: number;
  sourceCol: number;
  sourceRow: number;
}

export interface GdsiiWaveguideSvgOptions {
  widthPx?: number | undefined;
  heightPx?: number | undefined;
}

interface ComplexNum {
  re: number;
  im: number;
}

function cAdd(a: ComplexNum, b: ComplexNum): ComplexNum {
  return { re: a.re + b.re, im: a.im + b.im };
}

function cSub(a: ComplexNum, b: ComplexNum): ComplexNum {
  return { re: a.re - b.re, im: a.im - b.im };
}

function cMul(a: ComplexNum, b: ComplexNum): ComplexNum {
  return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re };
}

function cDiv(a: ComplexNum, b: ComplexNum): ComplexNum {
  const denom = b.re * b.re + b.im * b.im;
  if (denom <= 1e-30) return { re: 0, im: 0 };
  return {
    re: (a.re * b.re + a.im * b.im) / denom,
    im: (a.im * b.re - a.re * b.im) / denom,
  };
}

function cScale(a: ComplexNum, s: number): ComplexNum {
  return { re: a.re * s, im: a.im * s };
}

function toSParamValue(c: ComplexNum): GdsiiSParamValue {
  const mag = Math.hypot(c.re, c.im);
  const magDb = 20 * Math.log10(Math.max(mag, 1e-15));
  const phaseDeg = (Math.atan2(c.im, c.re) * 180) / Math.PI;
  return { re: c.re, im: c.im, magDb, phaseDeg };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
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

function cellIntersectsPolygon(
  cellMinX: number,
  cellMinY: number,
  cellMaxX: number,
  cellMaxY: number,
  poly: GdsiiFlatPolygon,
  thinFeature: boolean,
): boolean {
  const cx = 0.5 * (cellMinX + cellMaxX);
  const cy = 0.5 * (cellMinY + cellMaxY);
  if (pointInPolygon(cx, cy, poly.pointsUm)) return true;
  if (!thinFeature) return false;

  const dx = cellMaxX - cellMinX;
  const dy = cellMaxY - cellMinY;
  for (let sy = 0; sy < 3; sy++) {
    const py = cellMinY + ((sy + 0.5) / 3) * dy;
    for (let sx = 0; sx < 3; sx++) {
      const px = cellMinX + ((sx + 0.5) / 3) * dx;
      if (pointInPolygon(px, py, poly.pointsUm)) return true;
    }
  }

  return (
    poly.bboxUm.maxX >= cellMinX &&
    poly.bboxUm.minX <= cellMaxX &&
    poly.bboxUm.maxY >= cellMinY &&
    poly.bboxUm.minY <= cellMaxY &&
    (poly.bboxUm.width < dx * 0.35 || poly.bboxUm.height < dy * 0.35)
  );
}

function resolveRfTargetLayers(
  polygons: readonly GdsiiFlatPolygon[],
  explicitLayers: readonly number[] | undefined,
  stackByLayer: ReadonlyMap<number, GdsiiLayerStackEntry>,
): number[] {
  const presentLayers = new Set<number>();
  for (const poly of polygons) {
    if (poly.areaUm2 > 0) presentLayers.add(poly.layer);
  }

  if (explicitLayers && explicitLayers.length > 0) {
    const filtered = explicitLayers.filter((l) => presentLayers.has(l));
    return filtered.length > 0 ? [...new Set(filtered)] : [...explicitLayers];
  }

  const defaultMetals = [5, 7].filter((l) => presentLayers.has(l));
  if (defaultMetals.length > 0) return defaultMetals;

  const stackMetals = [...presentLayers]
    .filter((l) => {
      const entry = stackByLayer.get(l);
      return entry !== undefined && (/^METAL/i.test(entry.name) || entry.sheetResistanceOhmSq <= 0.5);
    })
    .sort((a, b) => a - b);
  if (stackMetals.length > 0) return stackMetals;

  return [...presentLayers].sort((a, b) => a - b);
}

function defaultFreqsHz(): number[] {
  const count = 10;
  const fMin = 1e8;
  const fMax = 1e10;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const frac = i / (count - 1);
    out.push(fMin * Math.pow(fMax / fMin, frac));
  }
  return out;
}

function estimatePolygonLengthWidthUm(poly: GdsiiFlatPolygon): { lengthUm: number; widthUm: number } {
  const area = Math.max(poly.areaUm2, 1e-6);
  const perim = Math.max(poly.perimeterUm, 4 * Math.sqrt(area));
  const halfSemi = perim / 4;
  const disc = Math.max(0, halfSemi * halfSemi - area);
  const root = Math.sqrt(disc);
  const lengthUm = Math.max(halfSemi + root, Math.max(poly.bboxUm.width, poly.bboxUm.height), 1e-3);
  const widthUm = Math.max(area / lengthUm, 1e-3);
  return { lengthUm, widthUm };
}

/**
 * Extracts planar RLGC parasitics from metal trace / spiral inductor polygons on
 * `targetLayers` and evaluates 2-port pi-network ABCD -> S-parameters across `freqsHz`,
 * returning S-parameter tables and a Touchstone v1.1 (`.s2p`) string.
 */
export function extractGdsiiRfSParameters(library: GdsiiLibrary, options?: GdsiiRfOptions): GdsiiRfSParamResult {
  const flat = lowerGdsiiToGeometry(library, options);
  const stack = options?.layerStack ?? DEFAULT_CMOS_LAYER_STACK;
  const stackByLayer = new Map<number, GdsiiLayerStackEntry>();
  for (const entry of stack) {
    stackByLayer.set(entry.layer, entry);
  }

  const targetLayers = resolveRfTargetLayers(flat.polygons, options?.targetLayers, stackByLayer);
  const targetSet = new Set<number>(targetLayers);
  const selectedPolys = flat.polygons.filter((p) => p.areaUm2 > 0 && targetSet.has(p.layer));

  const z0Ohm = Math.max(1e-3, options?.z0Ohm ?? 50);
  const freqsHz =
    options?.freqsHz && options.freqsHz.length > 0 ? options.freqsHz.map((f) => Math.max(1, f)) : defaultFreqsHz();

  let bboxUm: GdsiiBBox | null = null;
  for (const poly of selectedPolys) {
    bboxUm = mergeBBox(bboxUm, poly.bboxUm);
  }

  let totalTraceLengthUm = 0;
  let totalAreaUm2 = 0;
  let rDcOhm = 0;
  let capacitanceF = 0;
  let weightedRhoUm = 0;
  let weightedThicknessUm = 0;

  for (const poly of selectedPolys) {
    const entry = stackByLayer.get(poly.layer);
    const rs = Math.max(entry?.sheetResistanceOhmSq ?? 0.08, 1e-6);
    const thicknessUm = Math.max(entry?.thicknessUm ?? 0.4, 1e-3);
    const areaCapFf = entry?.areaCapFfPerUm2 ?? 0.035;
    const fringeCapFf = entry?.fringeCapFfPerUm ?? 0.045;

    const { lengthUm, widthUm } = estimatePolygonLengthWidthUm(poly);
    const squares = lengthUm / widthUm;
    rDcOhm += rs * squares;
    totalTraceLengthUm += lengthUm;
    totalAreaUm2 += poly.areaUm2;

    const cFf = areaCapFf * poly.areaUm2 + fringeCapFf * poly.perimeterUm;
    capacitanceF += cFf * 1e-15;

    // Resistivity rho = Rs * t (in Ohm * m)
    const rhoOhmM = rs * (thicknessUm * 1e-6);
    weightedRhoUm += rhoOhmM * lengthUm;
    weightedThicknessUm += thicknessUm * lengthUm;
  }

  const effectiveWidthUm = totalTraceLengthUm > 0 ? totalAreaUm2 / totalTraceLengthUm : 1;
  const effThicknessUm = totalTraceLengthUm > 0 ? weightedThicknessUm / totalTraceLengthUm : 0.4;
  const effRhoOhmM = totalTraceLengthUm > 0 ? weightedRhoUm / totalTraceLengthUm : 3.2e-8;

  // Planar microstrip + Wheeler spiral inductance approximation
  let inductanceH = 0;
  let estimatedTurns = 0;

  if (selectedPolys.length > 0 && bboxUm && totalTraceLengthUm > 0) {
    const lM = totalTraceLengthUm * 1e-6;
    const wPlusTM = Math.max((effectiveWidthUm + effThicknessUm) * 1e-6, 1e-9);
    const logTerm = Math.max(0.1, Math.log((2 * lM) / wPlusTM) + 0.5 + 0.2235 * (wPlusTM / lM));
    const lMicrostrip = (MU_0 * lM * logTerm) / (2 * Math.PI);

    const outerSpanUm = Math.max(bboxUm.width, bboxUm.height, effectiveWidthUm);
    const outerLoopPerimUm = Math.max(2 * (bboxUm.width + bboxUm.height), 1e-3);
    estimatedTurns = totalTraceLengthUm / outerLoopPerimUm;

    if (estimatedTurns >= 1.2) {
      // Modified Wheeler square planar spiral formula: L = K1 * mu0 * N^2 * d_avg / (1 + K2 * rho)
      const k1 = 2.34;
      const k2 = 2.75;
      const dOutM = outerSpanUm * 1e-6;
      const dInM = Math.max(dOutM * 0.15, dOutM - 2 * estimatedTurns * effectiveWidthUm * 1e-6);
      const dAvg = 0.5 * (dOutM + dInM);
      const fillRho = clamp((dOutM - dInM) / Math.max(dOutM + dInM, 1e-12), 0, 0.99);
      const lWheeler = (k1 * MU_0 * estimatedTurns * estimatedTurns * dAvg) / (1 + k2 * fillRho);
      inductanceH = Math.max(lMicrostrip, lWheeler);
    } else {
      inductanceH = lMicrostrip;
    }
  }

  // Evaluate 2-port pi-network ABCD -> S-parameters across frequency sweep
  const points: GdsiiRfSParamPoint[] = [];
  const touchstoneLines: string[] = [
    `! ModelScript GDSII 2.5D RF S-Parameter Extraction`,
    `! Structure: ${flat.topStructure || library.name || "GDSII_RF"}  Layers: [${targetLayers.join(", ")}]`,
    `! R_dc=${rDcOhm.toFixed(4)} Ohm  L=${(inductanceH * 1e9).toFixed(4)} nH  C=${(capacitanceF * 1e15).toFixed(4)} fF`,
    `# GHz S RI R ${Number.isInteger(z0Ohm) ? z0Ohm.toFixed(0) : z0Ohm.toString()}`,
  ];

  const effThicknessM = effThicknessUm * 1e-6;
  const one: ComplexNum = { re: 1, im: 0 };

  for (const freqHz of freqsHz) {
    const omega = 2 * Math.PI * freqHz;
    // Skin-effect depth delta = sqrt(rho / (pi * f * mu0))
    const skinDepthM = Math.sqrt(effRhoOhmM / Math.max(Math.PI * freqHz * MU_0, 1e-30));
    const skinRatio = effThicknessM / (2 * Math.max(skinDepthM, 1e-12));
    const rFreq = rDcOhm * Math.sqrt(1 + skinRatio * skinRatio);
    const reactance = omega * inductanceH;

    // Pi-network: Yp at each port (shunt C/2), Zs in series (R(f) + j w L)
    const zs: ComplexNum = { re: rFreq, im: reactance };
    const yp: ComplexNum = { re: 0, im: 0.5 * omega * capacitanceF };

    const ypZs = cMul(yp, zs);
    const a = cAdd(one, ypZs);
    const b = zs;
    const cAbcd = cMul(yp, cAdd({ re: 2, im: 0 }, ypZs));
    const d = a;

    // ABCD -> S-parameters referenced to Z0
    const bOverZ0 = cScale(b, 1 / z0Ohm);
    const cTimesZ0 = cScale(cAbcd, z0Ohm);
    const denom = cAdd(cAdd(a, bOverZ0), cAdd(cTimesZ0, d));

    const numS11 = cSub(cAdd(a, bOverZ0), cAdd(cTimesZ0, d));
    const numS22 = cSub(cAdd(cScale(a, -1), bOverZ0), cSub(cTimesZ0, d));
    const detAbcd = cSub(cMul(a, d), cMul(b, cAbcd));
    const numS21: ComplexNum = { re: 2, im: 0 };
    const numS12 = cScale(detAbcd, 2);

    const s11c = cDiv(numS11, denom);
    const s21c = cDiv(numS21, denom);
    const s12c = cDiv(numS12, denom);
    const s22c = cDiv(numS22, denom);

    const s11 = toSParamValue(s11c);
    const s21 = toSParamValue(s21c);
    const s12 = toSParamValue(s12c);
    const s22 = toSParamValue(s22c);

    points.push({
      freqHz,
      rOhm: rFreq,
      reactanceOhm: reactance,
      s11,
      s21,
      s12,
      s22,
      insertionLossDb: -s21.magDb,
      returnLossDb: -s11.magDb,
    });

    const freqGHz = freqHz * 1e-9;
    touchstoneLines.push(
      `${freqGHz.toFixed(6)} ${s11.re.toExponential(6)} ${s11.im.toExponential(6)} ${s21.re.toExponential(6)} ${s21.im.toExponential(6)} ${s12.re.toExponential(6)} ${s12.im.toExponential(6)} ${s22.re.toExponential(6)} ${s22.im.toExponential(6)}`,
    );
  }

  return {
    topStructure: flat.topStructure,
    targetLayers,
    bboxUm,
    z0Ohm,
    rDcOhm,
    inductanceH,
    capacitanceF,
    totalTraceLengthUm,
    effectiveWidthUm,
    estimatedTurns,
    points,
    touchstoneS2p: touchstoneLines.join("\n") + "\n",
  };
}

function resolveWaveguideLayers(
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
  if (presentLayers.has(2)) return [2];
  const sorted = [...presentLayers].sort((a, b) => a - b);
  return sorted.length > 0 ? [sorted[0]!] : [3];
}

/**
 * Simulates 2D TMz electromagnetic wave propagation inside rasterized GDSII waveguides
 * using a Courant-limited Yee-grid FDTD (`Ez`, `Hx`, `Hy`) with absorbing sponge boundaries.
 */
export function simulateGdsiiWaveguide2d(library: GdsiiLibrary, options?: GdsiiWaveguideOptions): GdsiiWaveguideResult {
  const flat = lowerGdsiiToGeometry(library, options);
  const gridCols = Math.max(16, Math.floor(options?.gridCols ?? 64));
  const gridRows = Math.max(16, Math.floor(options?.gridRows ?? 48));
  const totalCells = gridCols * gridRows;

  const nCore = Math.max(1.0, options?.nCore ?? 3.48);
  const nClad = Math.max(1.0, options?.nClad ?? 1.44);
  const wavelengthNm = Math.max(50, options?.wavelengthNm ?? 1550);
  const steps = Math.max(1, Math.floor(options?.steps ?? 120));

  const layers = resolveWaveguideLayers(flat.polygons, options?.layers);
  const layerSet = new Set<number>(layers);
  const selectedPolys = flat.polygons.filter((p) => p.areaUm2 > 0 && layerSet.has(p.layer));

  let bboxUm: GdsiiBBox | null = null;
  for (const poly of selectedPolys) {
    bboxUm = mergeBBox(bboxUm, poly.bboxUm);
  }

  const refractiveIndexGrid = new Float64Array(totalCells);
  refractiveIndexGrid.fill(nClad);
  const coreMask = new Uint8Array(totalCells);
  const ezGrid = new Float64Array(totalCells);
  const intensityGrid = new Float64Array(totalCells);

  const nMin = Math.min(nCore, nClad);
  // Courant stability factor in isotropic 2D Yee grid: c0*dt/ds <= nMin / sqrt(2)
  const courantNumber = (0.96 * nMin) / Math.SQRT2;

  if (!bboxUm || selectedPolys.length === 0) {
    return {
      topStructure: flat.topStructure,
      layers,
      bboxUm: null,
      gridCols,
      gridRows,
      cellSizeUm: 0.08,
      nCore,
      nClad,
      wavelengthNm,
      steps,
      courantNumber,
      refractiveIndexGrid,
      coreMask,
      ezGrid,
      intensityGrid,
      maxIntensity: 0,
      coreConfinementRatio: 0,
      transmissionRatio: 0,
      sourceCol: 6,
      sourceRow: Math.floor(gridRows / 2),
    };
  }

  // Isotropic square cell mapping with cladding & absorbing sponge margin
  const spongeCells = Math.min(4, Math.floor(Math.min(gridCols, gridRows) / 8));
  const usableCols = Math.max(4, gridCols - 2 * spongeCells);
  const usableRows = Math.max(4, gridRows - 2 * spongeCells);
  const spanXUm = Math.max(bboxUm.width, 0.2);
  const spanYUm = Math.max(bboxUm.height * 2.5, 1.2);
  const cellSizeUm = Math.max(spanXUm / usableCols, spanYUm / usableRows, 0.02);

  const domainWUm = gridCols * cellSizeUm;
  const domainHUm = gridRows * cellSizeUm;
  const originXUm = 0.5 * (bboxUm.minX + bboxUm.maxX) - 0.5 * domainWUm;
  const originYUm = 0.5 * (bboxUm.minY + bboxUm.maxY) - 0.5 * domainHUm;

  // Rasterize waveguide core polygons
  for (const poly of selectedPolys) {
    const cStart = clamp(Math.floor((poly.bboxUm.minX - originXUm) / cellSizeUm), 0, gridCols - 1);
    const cEnd = clamp(Math.floor((poly.bboxUm.maxX - originXUm) / cellSizeUm), 0, gridCols - 1);
    const rStart = clamp(Math.floor((poly.bboxUm.minY - originYUm) / cellSizeUm), 0, gridRows - 1);
    const rEnd = clamp(Math.floor((poly.bboxUm.maxY - originYUm) / cellSizeUm), 0, gridRows - 1);
    const thinFeature = poly.bboxUm.width < cellSizeUm * 1.5 || poly.bboxUm.height < cellSizeUm * 1.5;

    for (let r = rStart; r <= rEnd; r++) {
      const y0 = originYUm + r * cellSizeUm;
      const y1 = y0 + cellSizeUm;
      const rowOff = r * gridCols;
      for (let c = cStart; c <= cEnd; c++) {
        const idx = rowOff + c;
        if (coreMask[idx] === 1) continue;
        const x0 = originXUm + c * cellSizeUm;
        const x1 = x0 + cellSizeUm;
        if (cellIntersectsPolygon(x0, y0, x1, y1, poly, thinFeature)) {
          coreMask[idx] = 1;
          refractiveIndexGrid[idx] = nCore;
        }
      }
    }
  }

  // Locate left waveguide entrance for CW source injection
  let firstCoreCol = gridCols - spongeCells - 1;
  let lastCoreCol = spongeCells;
  for (let c = spongeCells; c < gridCols - spongeCells; c++) {
    for (let r = 0; r < gridRows; r++) {
      if (coreMask[r * gridCols + c] === 1) {
        if (c < firstCoreCol) firstCoreCol = c;
        if (c > lastCoreCol) lastCoreCol = c;
      }
    }
  }
  if (firstCoreCol > lastCoreCol) {
    firstCoreCol = spongeCells + 1;
    lastCoreCol = gridCols - spongeCells - 2;
  }

  const sourceCol = clamp(firstCoreCol + 1, spongeCells + 1, gridCols - spongeCells - 3);
  let rowSum = 0;
  let rowCount = 0;
  let minSrcRow = gridRows - 1;
  let maxSrcRow = 0;
  for (let r = 0; r < gridRows; r++) {
    if (coreMask[r * gridCols + sourceCol] === 1) {
      rowSum += r;
      rowCount++;
      if (r < minSrcRow) minSrcRow = r;
      if (r > maxSrcRow) maxSrcRow = r;
    }
  }
  const sourceRow = rowCount > 0 ? Math.round(rowSum / rowCount) : Math.floor(gridRows / 2);
  const halfCoreRows = rowCount > 0 ? Math.max(0.75, 0.5 * (maxSrcRow - minSrcRow + 1)) : 1.5;

  // Build spatial absorbing sponge damping profile and Yee update coefficients
  const alphaE = new Float64Array(totalCells);
  const betaE = new Float64Array(totalCells);
  const alphaM = new Float64Array(totalCells);
  const betaM = new Float64Array(totalCells);
  const gammaMax = 0.35;

  for (let r = 0; r < gridRows; r++) {
    const dyEdge = Math.max(0, spongeCells - r, r - (gridRows - 1 - spongeCells));
    const rowOff = r * gridCols;
    for (let c = 0; c < gridCols; c++) {
      const dxEdge = Math.max(0, spongeCells - c, c - (gridCols - 1 - spongeCells));
      const dEdge = Math.max(dxEdge, dyEdge);
      const normD = spongeCells > 0 ? dEdge / spongeCells : 0;
      const gamma = gammaMax * normD * normD;
      const idx = rowOff + c;
      const nVal = refractiveIndexGrid[idx]!;
      const invOnePlusG = 1 / (1 + gamma);

      alphaE[idx] = (1 - gamma) * invOnePlusG;
      betaE[idx] = (courantNumber / (nVal * nVal)) * invOnePlusG;
      alphaM[idx] = (1 - gamma) * invOnePlusG;
      betaM[idx] = courantNumber * invOnePlusG;
    }
  }

  const hx = new Float64Array(totalCells);
  const hy = new Float64Array(totalCells);

  // Clamp normalized angular frequency omega*dt below the Yee core Bragg dispersion limit
  const lambda0Um = wavelengthNm * 1e-3;
  const physicalOmegaDt = (2 * Math.PI * courantNumber * cellSizeUm) / lambda0Um;
  const maxStableOmegaDt = 1.35 * Math.asin(Math.min(0.95, courantNumber / nCore));
  const omegaDt = Math.min(physicalOmegaDt, maxStableOmegaDt);

  // Source profile across the left waveguide entrance
  const srcWeights = new Float64Array(gridRows);
  for (let r = 1; r < gridRows - 1; r++) {
    const dist = (r - sourceRow) / Math.max(halfCoreRows * 0.85, 0.8);
    srcWeights[r] = Math.exp(-dist * dist);
  }

  const avgStartStep = Math.max(0, steps - Math.min(12, Math.max(4, Math.floor(steps / 8))));
  let avgCount = 0;

  for (let step = 0; step < steps; step++) {
    // 1. Update magnetic fields Hx, Hy at half time step
    for (let r = 0; r < gridRows - 1; r++) {
      const rowOff = r * gridCols;
      for (let c = 0; c < gridCols - 1; c++) {
        const idx = rowOff + c;
        const am = alphaM[idx]!;
        const bm = betaM[idx]!;
        const ezCurr = ezGrid[idx]!;
        hx[idx] = am * hx[idx]! - bm * (ezGrid[idx + gridCols]! - ezCurr);
        hy[idx] = am * hy[idx]! + bm * (ezGrid[idx + 1]! - ezCurr);
      }
    }

    // 2. Update electric field Ez on interior nodes
    for (let r = 1; r < gridRows - 1; r++) {
      const rowOff = r * gridCols;
      for (let c = 1; c < gridCols - 1; c++) {
        const idx = rowOff + c;
        const curlH = hy[idx]! - hy[idx - 1]! - (hx[idx]! - hx[idx - gridCols]!);
        ezGrid[idx] = alphaE[idx]! * ezGrid[idx]! + betaE[idx]! * curlH;
      }
    }

    // 3. Inject smooth-ramped CW sinusoidal optical source at left waveguide entrance
    const ramp = Math.min(1, (step + 1) / 6);
    const srcSignal = ramp * Math.sin(omegaDt * (step + 1));
    for (let r = 1; r < gridRows - 1; r++) {
      const w = srcWeights[r]!;
      if (w > 1e-4) {
        const idx = r * gridCols + sourceCol;
        ezGrid[idx] = ezGrid[idx]! + w * srcSignal;
      }
    }

    // 4. Accumulate steady-state cycle-averaged intensity |Ez|^2
    if (step >= avgStartStep) {
      avgCount++;
      for (let i = 0; i < totalCells; i++) {
        const ez = ezGrid[i]!;
        intensityGrid[i] = intensityGrid[i]! + ez * ez;
      }
    }
  }

  let maxIntensity = 0;
  let totalIntensity = 0;
  let coreIntensity = 0;

  if (avgCount > 0) {
    const invAvg = 1 / avgCount;
    for (let i = 0; i < totalCells; i++) {
      const val = intensityGrid[i]! * invAvg;
      intensityGrid[i] = val;
      if (val > maxIntensity) maxIntensity = val;
      totalIntensity += val;
      if (coreMask[i] === 1) coreIntensity += val;
    }
  }

  const coreConfinementRatio = totalIntensity > 0 ? clamp(coreIntensity / totalIntensity, 0, 1) : 0;

  // Measure input vs downstream waveguide cross-section intensity for transmissionRatio
  const wgSpan = Math.max(4, lastCoreCol - sourceCol);
  const inColStart = clamp(sourceCol + 2, 1, gridCols - 2);
  const inColEnd = clamp(sourceCol + Math.min(6, Math.max(2, Math.floor(wgSpan * 0.22))), inColStart, gridCols - 2);
  const coreTravelCells = Math.floor(Math.max(4, steps - 6) * (courantNumber / nCore) * 0.78);
  const probeOffset = Math.min(Math.floor(wgSpan * 0.72), Math.max(Math.floor(wgSpan * 0.45), coreTravelCells));
  const outColStart = clamp(
    sourceCol + Math.min(probeOffset, coreTravelCells),
    inColEnd + 1,
    gridCols - spongeCells - 3,
  );
  const outColEnd = clamp(outColStart + 4, outColStart, Math.min(lastCoreCol, gridCols - spongeCells - 1));

  let inPowerSum = 0;
  let inCols = 0;
  for (let c = inColStart; c <= inColEnd; c++) {
    inCols++;
    for (let r = spongeCells; r < gridRows - spongeCells; r++) {
      const idx = r * gridCols + c;
      if (coreMask[idx] === 1) {
        inPowerSum += intensityGrid[idx]!;
      }
    }
  }

  let outPowerSum = 0;
  let outCols = 0;
  for (let c = outColStart; c <= outColEnd; c++) {
    outCols++;
    for (let r = spongeCells; r < gridRows - spongeCells; r++) {
      const idx = r * gridCols + c;
      if (coreMask[idx] === 1) {
        outPowerSum += intensityGrid[idx]!;
      }
    }
  }

  const avgIn = inCols > 0 ? inPowerSum / inCols : 0;
  const avgOut = outCols > 0 ? outPowerSum / outCols : 0;
  const transmissionRatio = avgIn > 1e-12 ? clamp(avgOut / avgIn, 0, 1) : 0;

  return {
    topStructure: flat.topStructure,
    layers,
    bboxUm,
    gridCols,
    gridRows,
    cellSizeUm,
    nCore,
    nClad,
    wavelengthNm,
    steps,
    courantNumber,
    refractiveIndexGrid,
    coreMask,
    ezGrid,
    intensityGrid,
    maxIntensity,
    coreConfinementRatio,
    transmissionRatio,
    sourceCol,
    sourceRow,
  };
}

function opticalIntensityColor(tNorm: number): string {
  const t = clamp(tNorm, 0, 1);
  // Deep navy -> Royal blue -> Cyan -> Gold -> White
  const stops: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.0, 2, 6, 23],
    [0.25, 29, 78, 216],
    [0.55, 6, 182, 212],
    [0.82, 250, 204, 21],
    [1.0, 255, 255, 255],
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

function escapeXml(str: string): string {
  return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/**
 * Renders a dark-themed SVG optical field intensity (`|Ez|^2`) overlay with
 * waveguide core outline, source marker, and normalized intensity color bar.
 */
export function renderWaveguideFieldSvg(result: GdsiiWaveguideResult, options?: GdsiiWaveguideSvgOptions): string {
  const widthPx = Math.max(320, Math.floor(options?.widthPx ?? 760));
  const heightPx = Math.max(260, Math.floor(options?.heightPx ?? 520));

  const marginLeft = 28;
  const marginTop = 64;
  const marginRight = 132;
  const marginBottom = 42;
  const plotW = Math.max(80, widthPx - marginLeft - marginRight);
  const plotH = Math.max(80, heightPx - marginTop - marginBottom);

  const cellW = plotW / result.gridCols;
  const cellH = plotH / result.gridRows;
  const maxI = Math.max(result.maxIntensity, 1e-12);

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}" viewBox="0 0 ${widthPx} ${heightPx}">`,
  );
  lines.push(`<defs>`);
  lines.push(`  <linearGradient id="waveguideFieldScale" x1="0" y1="1" x2="0" y2="0">`);
  lines.push(`    <stop offset="0%" stop-color="#020617"/>`);
  lines.push(`    <stop offset="25%" stop-color="#1d4ed8"/>`);
  lines.push(`    <stop offset="55%" stop-color="#06b6d4"/>`);
  lines.push(`    <stop offset="82%" stop-color="#facc15"/>`);
  lines.push(`    <stop offset="100%" stop-color="#ffffff"/>`);
  lines.push(`  </linearGradient>`);
  lines.push(`</defs>`);

  // Dark canvas & plot frame
  lines.push(`<rect x="0" y="0" width="${widthPx}" height="${heightPx}" fill="#0b1120"/>`);
  lines.push(
    `<rect x="${marginLeft}" y="${marginTop}" width="${plotW}" height="${plotH}" fill="#020617" stroke="#334155" stroke-width="1"/>`,
  );

  // Header & metrics
  const titleName = escapeXml(result.topStructure || "GDSII_WAVEGUIDE");
  const layerLabel = result.layers.length > 0 ? result.layers.map((l) => `L${l}`).join(", ") : "none";
  const confPct = (result.coreConfinementRatio * 100).toFixed(1);
  const transPct = (result.transmissionRatio * 100).toFixed(1);
  lines.push(
    `<text x="${marginLeft}" y="26" fill="#f8fafc" font-family="ui-sans-serif, system-ui, sans-serif" font-size="15" font-weight="600">2D TMz FDTD Waveguide Field — ${titleName} (${layerLabel})</text>`,
  );
  lines.push(
    `<text x="${marginLeft}" y="46" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">λ=${result.wavelengthNm}nm  n_core=${result.nCore.toFixed(2)}  n_clad=${result.nClad.toFixed(2)}  Confinement=${confPct}%  Transmission=${transPct}%</text>`,
  );

  // Field intensity cells (flipped Y so row 0 = bottom minY)
  lines.push(`<g data-layer="waveguide-field">`);
  for (let r = 0; r < result.gridRows; r++) {
    const sy = marginTop + (result.gridRows - 1 - r) * cellH;
    const rowOff = r * result.gridCols;
    let c = 0;
    while (c < result.gridCols) {
      const idx = rowOff + c;
      const norm = Math.sqrt(clamp((result.intensityGrid[idx] ?? 0) / maxI, 0, 1));
      const color = opticalIntensityColor(norm);

      let runEnd = c + 1;
      while (runEnd < result.gridCols) {
        const nIdx = rowOff + runEnd;
        const nNorm = Math.sqrt(clamp((result.intensityGrid[nIdx] ?? 0) / maxI, 0, 1));
        if (opticalIntensityColor(nNorm) !== color) break;
        runEnd++;
      }

      const sx = marginLeft + c * cellW;
      const rw = (runEnd - c) * cellW + 0.3;
      const rh = cellH + 0.3;
      lines.push(
        `  <rect x="${sx.toFixed(2)}" y="${sy.toFixed(2)}" width="${rw.toFixed(2)}" height="${rh.toFixed(2)}" fill="${color}"/>`,
      );
      c = runEnd;
    }
  }
  lines.push(`</g>`);

  // Waveguide core boundary outline
  lines.push(`<g data-layer="waveguide-core-outline" stroke="#f8fafc" stroke-opacity="0.55" stroke-width="1">`);
  for (let r = 0; r < result.gridRows; r++) {
    const sy = marginTop + (result.gridRows - 1 - r) * cellH;
    const rowOff = r * result.gridCols;
    for (let c = 0; c < result.gridCols; c++) {
      const idx = rowOff + c;
      if (result.coreMask[idx] !== 1) continue;
      const sx = marginLeft + c * cellW;
      if (c === 0 || result.coreMask[idx - 1] !== 1) {
        lines.push(
          `  <line x1="${sx.toFixed(2)}" y1="${sy.toFixed(2)}" x2="${sx.toFixed(2)}" y2="${(sy + cellH).toFixed(2)}"/>`,
        );
      }
      if (c + 1 === result.gridCols || result.coreMask[idx + 1] !== 1) {
        const ex = sx + cellW;
        lines.push(
          `  <line x1="${ex.toFixed(2)}" y1="${sy.toFixed(2)}" x2="${ex.toFixed(2)}" y2="${(sy + cellH).toFixed(2)}"/>`,
        );
      }
      if (r === 0 || result.coreMask[idx - result.gridCols] !== 1) {
        const by = sy + cellH;
        lines.push(
          `  <line x1="${sx.toFixed(2)}" y1="${by.toFixed(2)}" x2="${(sx + cellW).toFixed(2)}" y2="${by.toFixed(2)}"/>`,
        );
      }
      if (r + 1 === result.gridRows || result.coreMask[idx + result.gridCols] !== 1) {
        lines.push(
          `  <line x1="${sx.toFixed(2)}" y1="${sy.toFixed(2)}" x2="${(sx + cellW).toFixed(2)}" y2="${sy.toFixed(2)}"/>`,
        );
      }
    }
  }
  lines.push(`</g>`);

  // CW optical source injection marker
  const srcX = marginLeft + (result.sourceCol + 0.5) * cellW;
  const srcY = marginTop + (result.gridRows - 1 - result.sourceRow + 0.5) * cellH;
  lines.push(`<g data-layer="source-marker">`);
  lines.push(
    `  <circle cx="${srcX.toFixed(2)}" cy="${srcY.toFixed(2)}" r="5" fill="#38bdf8" stroke="#ffffff" stroke-width="1.4"/>`,
  );
  lines.push(
    `  <text x="${(srcX + 8).toFixed(2)}" y="${clamp(srcY - 8, marginTop + 14, marginTop + plotH - 6).toFixed(2)}" fill="#e0f2fe" font-family="ui-monospace, monospace" font-size="10" font-weight="600">CW Source</text>`,
  );
  lines.push(`</g>`);

  // Intensity color bar legend
  const barX = marginLeft + plotW + 24;
  const barY = marginTop + 12;
  const barW = 18;
  const barH = Math.max(60, plotH - 24);
  lines.push(`<g data-layer="legend">`);
  lines.push(
    `  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" fill="url(#waveguideFieldScale)" stroke="#475569" stroke-width="1"/>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${barY + 10}" fill="#f8fafc" font-family="ui-monospace, monospace" font-size="11">1.00</text>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${(barY + barH * 0.5 + 4).toFixed(1)}" fill="#38bdf8" font-family="ui-monospace, monospace" font-size="11">0.25</text>`,
  );
  lines.push(
    `  <text x="${barX + barW + 8}" y="${barY + barH}" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">0.00</text>`,
  );
  lines.push(
    `  <text x="${barX}" y="${marginTop + 2}" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">|Ez|² Norm</text>`,
  );
  lines.push(`</g>`);

  // Footer
  lines.push(
    `<text x="${marginLeft}" y="${heightPx - 14}" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Grid ${result.gridCols}x${result.gridRows}  dx=${result.cellSizeUm.toFixed(3)}um  Steps=${result.steps}  Courant=${result.courantNumber.toFixed(3)}</text>`,
  );

  lines.push(`</svg>`);
  return lines.join("\n") + "\n";
}

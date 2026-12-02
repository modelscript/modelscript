// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — 2.5D Planar Power Distribution Network (PDN) PEEC Solver.
 *
 * Discretizes poured power copper zones onto a 2D PEEC mesh of lateral spreading
 * inductances L_sheet, frequency-dependent skin-effect resistances R_sheet(f),
 * shunt parallel-plate capacitances C_cell, dielectric loss G_cell, and
 * decoupling capacitor RLC branches, then solves the complex nodal admittance
 * system Y(j*omega) * V = I_port across frequency.
 */

import { parseEngineeringValue } from "../dae/dae-lower.js";
import { isGroundNet, stripKiCadNetDecorators } from "../parasitics.js";
import type { KiCadBoard, KiCadZone } from "../types.js";

const EPS0 = 8.854187817e-12; // F/m
const MU0 = 4 * Math.PI * 1e-7; // H/m
const COPPER_RESISTIVITY_OHM_M = 1.68e-8; // Ohm * m
const MAX_GRID_CELLS = 120;

export interface PlanarPdnDecapSpec {
  xMm: number;
  yMm: number;
  capacitanceF: number;
  esrOhm?: number;
  eslH?: number;
}

export interface PlanarPdn25dOptions {
  powerNet?: string;
  groundNet?: string;
  gridNx?: number;
  gridNy?: number;
  fStartHz?: number;
  fStopHz?: number;
  points?: number;
  decaps?: PlanarPdnDecapSpec[];
  portLocationMm?: [number, number];
}

export interface PlanarPdn25dResult {
  powerNet: string;
  gridNx: number;
  gridNy: number;
  frequenciesHz: number[];
  zPdnMagOhm: number[];
  zPdnPhaseDeg: number[];
  firstResonanceHz: number;
  peakImpedanceOhm: number;
  splitPlanePenaltyDetected: boolean;
  antiResonancesHz: number[];
}

interface BBox2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface ResolvedDecap {
  xMm: number;
  yMm: number;
  capacitanceF: number;
  esrOhm: number;
  eslH: number;
}

function normNet(name: string): string {
  return stripKiCadNetDecorators(name).toUpperCase();
}

function netsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const na = normNet(a);
  const nb = normNet(b);
  return na.length > 0 && na === nb;
}

function looksLikePowerNet(name: string): boolean {
  const upper = normNet(name);
  if (!upper || isGroundNet(upper)) return false;
  if (/(?:^|[^A-Z0-9])(\d+)V(\d+)(?:[^0-9]|$)/.test(upper)) return true;
  if (/(?:^|[^A-Z0-9])\d+(?:\.\d+)?V(?:[^A-Z0-9]|$|_)/.test(upper)) return true;
  if (/\b(VCC|VDD|VBUS|VBAT|PWR|AVCC|DVCC|AVDD|DVDD|VREG|VIN|VSYS)\b/.test(upper)) return true;
  if (upper.startsWith("+") && upper.includes("V")) return true;
  return false;
}

function resolvePowerNet(board: KiCadBoard, requested?: string): string {
  if (requested && requested.trim().length > 0) {
    return requested;
  }
  // 1. Prefer a non-ground zone net that looks like power
  for (const z of board.zones) {
    if (z.netName && looksLikePowerNet(z.netName)) return z.netName;
  }
  // 2. Any non-ground zone net
  for (const z of board.zones) {
    if (z.netName && !isGroundNet(z.netName)) return z.netName;
  }
  // 3. Capacitor power net
  for (const fp of board.footprints) {
    if (!/^C/i.test(fp.refDes)) continue;
    for (const pad of fp.pads) {
      if (pad.netName && looksLikePowerNet(pad.netName)) return pad.netName;
    }
  }
  // 4. Board nets
  for (const n of board.nets) {
    if (n.name && looksLikePowerNet(n.name)) return n.name;
  }
  for (const n of board.nets) {
    if (n.name && !isGroundNet(n.name)) return n.name;
  }
  return "VCC";
}

function resolveGroundNet(board: KiCadBoard, requested?: string): string {
  if (requested && requested.trim().length > 0) {
    return requested;
  }
  for (const z of board.zones) {
    if (z.netName && isGroundNet(z.netName)) return z.netName;
  }
  for (const n of board.nets) {
    if (n.name && isGroundNet(n.name)) return n.name;
  }
  return "GND";
}

function extractZonePolygons(zone: KiCadZone): Array<Array<[number, number]>> {
  const polys: Array<Array<[number, number]>> = [];
  if (zone.filledPolygons && zone.filledPolygons.length > 0) {
    for (const fp of zone.filledPolygons) {
      if (fp.vertices.length >= 3) {
        polys.push(fp.vertices);
      }
    }
  }
  if (polys.length === 0 && zone.vertices.length >= 3) {
    polys.push(zone.vertices);
  }
  return polys;
}

function pointInPolygon(x: number, y: number, vertices: readonly [number, number][]): boolean {
  const n = vertices.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = vertices[i]![0];
    const yi = vertices[i]![1];
    const xj = vertices[j]![0];
    const yj = vertices[j]![1];
    if (yi > y !== yj > y) {
      const xIntersect = ((xj - xi) * (y - yi)) / (yj - yi) + xi;
      if (x < xIntersect) {
        inside = !inside;
      }
    }
  }
  return inside;
}

function findContainingPolygon(x: number, y: number, polys: readonly (readonly [number, number][])[]): number {
  for (let i = 0; i < polys.length; i++) {
    if (pointInPolygon(x, y, polys[i]!)) return i;
  }
  return -1;
}

function polygonCentroid(verts: readonly [number, number][]): [number, number] {
  if (verts.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (const p of verts) {
    sx += p[0];
    sy += p[1];
  }
  return [sx / verts.length, sy / verts.length];
}

function computeBoardBBox(board: KiCadBoard): BBox2D {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includePt = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  if (board.outline.length >= 3) {
    for (const pt of board.outline) includePt(pt[0], pt[1]);
  } else {
    for (const z of board.zones) {
      for (const poly of extractZonePolygons(z)) {
        for (const pt of poly) includePt(pt[0], pt[1]);
      }
    }
    for (const seg of board.segments) {
      includePt(seg.start[0], seg.start[1]);
      includePt(seg.end[0], seg.end[1]);
    }
    for (const fp of board.footprints) {
      includePt(fp.at[0], fp.at[1]);
      for (const pad of fp.pads) {
        includePt(pad.boardPos[0], pad.boardPos[1]);
      }
    }
    for (const via of board.vias) {
      includePt(via.at[0], via.at[1]);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { minX: 0, minY: 0, maxX: 50, maxY: 40 };
  }
  if (maxX - minX < 1) {
    minX -= 5;
    maxX += 5;
  }
  if (maxY - minY < 1) {
    minY -= 5;
    maxY += 5;
  }
  return { minX, minY, maxX, maxY };
}

function resolvePdnStackup(
  board: KiCadBoard,
  powerLayer: string | undefined,
): {
  dielectricHeightM: number;
  er: number;
  lossTangent: number;
  copperThicknessM: number;
} {
  const copperLayerCount = board.layers.filter(
    (l) => l.type === "signal" || l.type === "power" || l.name.endsWith(".Cu"),
  ).length;
  let dielectricHeightMm =
    copperLayerCount >= 4 || (powerLayer !== undefined && powerLayer.startsWith("In")) ? 0.2 : 1.53;
  let er = 4.3;
  let lossTangent = 0.02;
  let copperThicknessMm = 0.035;

  if (board.stackup.length > 0) {
    if (powerLayer !== undefined) {
      const cu = board.stackup.find((s) => s.name === powerLayer);
      if (cu?.thicknessMm !== undefined && cu.thicknessMm > 0) {
        copperThicknessMm = cu.thicknessMm;
      }
    }
    const isDiel = (t: string): boolean => {
      const low = t.toLowerCase();
      return low.includes("core") || low.includes("prepreg") || low.includes("dielectric");
    };
    let chosenDiel = board.stackup.find((s) => isDiel(s.type));
    if (powerLayer !== undefined) {
      const cuIdx = board.stackup.findIndex((s) => s.name === powerLayer);
      if (cuIdx >= 0) {
        let bestThick = Infinity;
        for (let dir of [-1, 1]) {
          for (let i = cuIdx + dir; i >= 0 && i < board.stackup.length; i += dir) {
            const candidate = board.stackup[i]!;
            if (isDiel(candidate.type)) {
              const t = candidate.thicknessMm ?? 0.2;
              if (t < bestThick) {
                bestThick = t;
                chosenDiel = candidate;
              }
              break;
            }
          }
        }
      }
    }
    if (chosenDiel) {
      if (chosenDiel.thicknessMm !== undefined && chosenDiel.thicknessMm > 0) {
        dielectricHeightMm = chosenDiel.thicknessMm;
      }
      if (chosenDiel.dielectricConstant !== undefined && chosenDiel.dielectricConstant > 1) {
        er = chosenDiel.dielectricConstant;
      }
      if (chosenDiel.lossTangent !== undefined && chosenDiel.lossTangent > 0) {
        lossTangent = chosenDiel.lossTangent;
      }
    }
  }

  return {
    dielectricHeightM: dielectricHeightMm * 1e-3,
    er,
    lossTangent,
    copperThicknessM: copperThicknessMm * 1e-3,
  };
}

function discoverBoardDecaps(board: KiCadBoard, powerNet: string, groundNet: string): ResolvedDecap[] {
  const decaps: ResolvedDecap[] = [];
  for (const fp of board.footprints) {
    const isCap = /^C\d*/i.test(fp.refDes) || fp.libId.toLowerCase().includes("cap");
    if (!isCap || fp.pads.length < 2) continue;

    let touchesPower = false;
    let touchesGround = false;
    let powerPadPos: [number, number] | undefined;

    for (const pad of fp.pads) {
      if (netsMatch(pad.netName, powerNet)) {
        touchesPower = true;
        powerPadPos = pad.boardPos;
      } else if (netsMatch(pad.netName, groundNet) || isGroundNet(pad.netName)) {
        touchesGround = true;
      }
    }

    if (!touchesPower || !touchesGround) continue;
    const capVal = parseEngineeringValue(fp.value);
    if (capVal === null || !(capVal > 0 && capVal < 1)) continue;

    const pos = powerPadPos ?? fp.at;
    decaps.push({
      xMm: pos[0],
      yMm: pos[1],
      capacitanceF: capVal,
      esrOhm: 0.02,
      eslH: 0.5e-9,
    });
  }
  return decaps;
}

function segmentCrossesPolygonGap(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  polys: readonly (readonly [number, number][])[],
): boolean {
  if (polys.length === 0) return false;
  const samples = 41;
  let prevPoly = -1;
  let seenInside = false;
  let seenOutsideAfterInside = false;

  for (let s = 0; s < samples; s++) {
    const t = s / (samples - 1);
    const x = ax + t * (bx - ax);
    const y = ay + t * (by - ay);
    const pIdx = findContainingPolygon(x, y, polys);
    if (pIdx >= 0) {
      if (seenInside && seenOutsideAfterInside) {
        return true;
      }
      if (prevPoly >= 0 && pIdx !== prevPoly) {
        return true;
      }
      seenInside = true;
      prevPoly = pIdx;
    } else if (seenInside) {
      seenOutsideAfterInside = true;
    }
  }

  // If multiple disjoint polygons exist, exiting a polygon into a gap also indicates split crossing
  if (polys.length >= 2 && seenInside && seenOutsideAfterInside) {
    return true;
  }

  return false;
}

function detectSplitPlaneCrossing(
  board: KiCadBoard,
  powerNet: string,
  groundNet: string,
  powerPolys: readonly (readonly [number, number][])[],
  groundPolys: readonly (readonly [number, number][])[],
  bbox: BBox2D,
  nx: number,
  ny: number,
  cellActive: Uint8Array,
): boolean {
  // Collect layer-grouped zone polygons to also catch crossing between adjacent distinct power domains
  const zonesByLayer = new Map<string, Array<{ net: string; verts: [number, number][] }>>();
  for (const z of board.zones) {
    if (!z.netName) continue;
    const polys = extractZonePolygons(z);
    if (polys.length === 0) continue;
    let list = zonesByLayer.get(z.layer);
    if (!list) {
      list = [];
      zonesByLayer.set(z.layer, list);
    }
    for (const verts of polys) {
      list.push({ net: z.netName, verts });
    }
  }

  const dx = (bbox.maxX - bbox.minX) / nx;
  const dy = (bbox.maxY - bbox.minY) / ny;

  for (const seg of board.segments) {
    if (
      !seg.netName ||
      netsMatch(seg.netName, powerNet) ||
      netsMatch(seg.netName, groundNet) ||
      isGroundNet(seg.netName)
    ) {
      continue;
    }

    const [ax, ay] = seg.start;
    const [bx, by] = seg.end;

    if (powerPolys.length > 0 && segmentCrossesPolygonGap(ax, ay, bx, by, powerPolys)) {
      return true;
    }
    if (groundPolys.length > 0 && segmentCrossesPolygonGap(ax, ay, bx, by, groundPolys)) {
      return true;
    }

    // Check transitions across distinct zone pours on any single copper layer
    for (const layerPolys of zonesByLayer.values()) {
      if (layerPolys.length < 2) continue;
      const samples = 41;
      let firstPoly = -1;
      for (let s = 0; s < samples; s++) {
        const t = s / (samples - 1);
        const x = ax + t * (bx - ax);
        const y = ay + t * (by - ay);
        let hit = -1;
        for (let p = 0; p < layerPolys.length; p++) {
          if (pointInPolygon(x, y, layerPolys[p]!.verts)) {
            hit = p;
            break;
          }
        }
        if (hit >= 0) {
          if (firstPoly < 0) firstPoly = hit;
          else if (hit !== firstPoly) return true;
        }
      }
    }

    // Check if segment passes from active cell -> void cell -> active cell in discretized power grid
    if (powerPolys.length > 0) {
      const samples = 41;
      let seenActive = false;
      let seenVoidAfterActive = false;
      for (let s = 0; s < samples; s++) {
        const t = s / (samples - 1);
        const x = ax + t * (bx - ax);
        const y = ay + t * (by - ay);
        const ix = Math.max(0, Math.min(nx - 1, Math.floor((x - bbox.minX) / dx)));
        const iy = Math.max(0, Math.min(ny - 1, Math.floor((y - bbox.minY) / dy)));
        const active = cellActive[iy * nx + ix] === 1;
        if (active) {
          if (seenActive && seenVoidAfterActive) return true;
          seenActive = true;
        } else if (seenActive) {
          seenVoidAfterActive = true;
        }
      }
    }
  }

  return false;
}

/**
 * Solves complex linear system A * x = b using partial-pivoting Gaussian elimination.
 * A is stored row-major in flat Float64Arrays (aRe, aIm) of length N * N.
 * Mutates aRe, aIm, bRe, bIm in place and returns solution vectors [xRe, xIm].
 */
function solveComplexLinear(
  n: number,
  aRe: Float64Array,
  aIm: Float64Array,
  bRe: Float64Array,
  bIm: Float64Array,
): [Float64Array, Float64Array] {
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxMagSq = aRe[col * n + col]! * aRe[col * n + col]! + aIm[col * n + col]! * aIm[col * n + col]!;
    for (let row = col + 1; row < n; row++) {
      const re = aRe[row * n + col]!;
      const im = aIm[row * n + col]!;
      const magSq = re * re + im * im;
      if (magSq > maxMagSq) {
        maxMagSq = magSq;
        pivotRow = row;
      }
    }

    if (maxMagSq < 1e-36) {
      throw new Error("Singular complex nodal admittance matrix in 2.5D PDN solver.");
    }

    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const idx1 = col * n + k;
        const idx2 = pivotRow * n + k;
        const tRe = aRe[idx1]!;
        const tIm = aIm[idx1]!;
        aRe[idx1] = aRe[idx2]!;
        aIm[idx1] = aIm[idx2]!;
        aRe[idx2] = tRe;
        aIm[idx2] = tIm;
      }
      const tbRe = bRe[col]!;
      const tbIm = bIm[col]!;
      bRe[col] = bRe[pivotRow]!;
      bIm[col] = bIm[pivotRow]!;
      bRe[pivotRow] = tbRe;
      bIm[pivotRow] = tbIm;
    }

    const pivRe = aRe[col * n + col]!;
    const pivIm = aIm[col * n + col]!;
    const pivDenom = pivRe * pivRe + pivIm * pivIm;
    const invPivRe = pivRe / pivDenom;
    const invPivIm = -pivIm / pivDenom;

    for (let row = col + 1; row < n; row++) {
      const rOff = row * n;
      const aColRe = aRe[rOff + col]!;
      const aColIm = aIm[rOff + col]!;
      if (aColRe === 0 && aColIm === 0) continue;

      // factor = A[row, col] / A[col, col]
      const facRe = aColRe * invPivRe - aColIm * invPivIm;
      const facIm = aColRe * invPivIm + aColIm * invPivRe;
      aRe[rOff + col] = 0;
      aIm[rOff + col] = 0;

      const cOff = col * n;
      for (let k = col + 1; k < n; k++) {
        const akRe = aRe[cOff + k]!;
        const akIm = aIm[cOff + k]!;
        if (akRe === 0 && akIm === 0) continue;
        aRe[rOff + k] = aRe[rOff + k]! - (facRe * akRe - facIm * akIm);
        aIm[rOff + k] = aIm[rOff + k]! - (facRe * akIm + facIm * akRe);
      }

      const bcRe = bRe[col]!;
      const bcIm = bIm[col]!;
      bRe[row] = bRe[row]! - (facRe * bcRe - facIm * bcIm);
      bIm[row] = bIm[row]! - (facRe * bcIm + facIm * bcRe);
    }
  }

  const xRe = new Float64Array(n);
  const xIm = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sumRe = bRe[row]!;
    let sumIm = bIm[row]!;
    const rOff = row * n;
    for (let k = row + 1; k < n; k++) {
      const arkRe = aRe[rOff + k]!;
      const arkIm = aIm[rOff + k]!;
      if (arkRe === 0 && arkIm === 0) continue;
      sumRe -= arkRe * xRe[k]! - arkIm * xIm[k]!;
      sumIm -= arkRe * xIm[k]! + arkIm * xRe[k]!;
    }
    const diagRe = aRe[rOff + row]!;
    const diagIm = aIm[rOff + row]!;
    const denom = diagRe * diagRe + diagIm * diagIm;
    xRe[row] = (sumRe * diagRe + sumIm * diagIm) / denom;
    xIm[row] = (sumIm * diagRe - sumRe * diagIm) / denom;
  }

  return [xRe, xIm];
}

function clampGridDimensions(reqNx: number, reqNy: number): { nx: number; ny: number } {
  let nx = Math.max(2, Math.floor(reqNx));
  let ny = Math.max(2, Math.floor(reqNy));
  if (nx * ny <= MAX_GRID_CELLS) {
    return { nx, ny };
  }
  const scale = Math.sqrt(MAX_GRID_CELLS / (nx * ny));
  nx = Math.max(2, Math.floor(nx * scale));
  ny = Math.max(2, Math.floor(ny * scale));
  while (nx * ny > MAX_GRID_CELLS && (nx > 2 || ny > 2)) {
    if (nx >= ny && nx > 2) nx--;
    else if (ny > 2) ny--;
  }
  return { nx, ny };
}

function detectExtrema(
  frequenciesHz: readonly number[],
  magnitudes: readonly number[],
): { antiResonancesHz: number[]; firstResonanceHz: number } {
  const n = magnitudes.length;
  const antiResonancesHz: number[] = [];
  let firstSeriesResHz: number | undefined;
  let firstAntiResHz: number | undefined;

  for (let i = 1; i < n - 1; i++) {
    const prev = magnitudes[i - 1]!;
    const curr = magnitudes[i]!;
    const next = magnitudes[i + 1]!;

    // Local maximum (anti-resonance peak)
    if (curr > prev && curr >= next) {
      let j = i + 1;
      while (j < n - 1 && magnitudes[j] === curr) j++;
      if (curr > magnitudes[j]!) {
        const peakFreq = frequenciesHz[i]!;
        antiResonancesHz.push(peakFreq);
        if (firstAntiResHz === undefined) firstAntiResHz = peakFreq;
      }
    }

    // Local minimum (series resonance dip)
    if (curr < prev && curr <= next) {
      let j = i + 1;
      while (j < n - 1 && magnitudes[j] === curr) j++;
      if (curr < magnitudes[j]!) {
        if (firstSeriesResHz === undefined) firstSeriesResHz = frequenciesHz[i]!;
      }
    }
  }

  let firstResonanceHz: number;
  if (firstSeriesResHz !== undefined && firstAntiResHz !== undefined) {
    firstResonanceHz = Math.min(firstSeriesResHz, firstAntiResHz);
  } else if (firstSeriesResHz !== undefined) {
    firstResonanceHz = firstSeriesResHz;
  } else if (firstAntiResHz !== undefined) {
    firstResonanceHz = firstAntiResHz;
  } else {
    // Monotonic sweep fallback: frequency of peak impedance
    let maxIdx = 0;
    let maxVal = magnitudes[0] ?? 0;
    for (let i = 1; i < n; i++) {
      if (magnitudes[i]! > maxVal) {
        maxVal = magnitudes[i]!;
        maxIdx = i;
      }
    }
    firstResonanceHz = frequenciesHz[maxIdx] ?? 0;
  }

  return { antiResonancesHz, firstResonanceHz };
}

export function solveBoardPlaneImpedance25d(board: KiCadBoard, options?: PlanarPdn25dOptions): PlanarPdn25dResult {
  const powerNet = resolvePowerNet(board, options?.powerNet);
  const groundNet = resolveGroundNet(board, options?.groundNet);

  const { nx: gridNx, ny: gridNy } = clampGridDimensions(options?.gridNx ?? 10, options?.gridNy ?? 8);
  const fStartHz = Math.max(1, options?.fStartHz ?? 1e5);
  const fStopHz = Math.max(fStartHz * 1.01, options?.fStopHz ?? 1e9);
  const points = Math.max(3, Math.min(1000, Math.floor(options?.points ?? 81)));

  const bbox = computeBoardBBox(board);
  const dxMm = (bbox.maxX - bbox.minX) / gridNx;
  const dyMm = (bbox.maxY - bbox.minY) / gridNy;
  const dxM = dxMm * 1e-3;
  const dyM = dyMm * 1e-3;
  const areaCellM2 = dxM * dyM;

  // Gather power and ground zone polygons
  const powerPolys: Array<Array<[number, number]>> = [];
  let powerLayer: string | undefined;
  for (const z of board.zones) {
    if (netsMatch(z.netName, powerNet)) {
      if (powerLayer === undefined) powerLayer = z.layer;
      powerPolys.push(...extractZonePolygons(z));
    }
  }

  const groundPolys: Array<Array<[number, number]>> = [];
  for (const z of board.zones) {
    if (netsMatch(z.netName, groundNet) || isGroundNet(z.netName)) {
      groundPolys.push(...extractZonePolygons(z));
    }
  }

  const effectivePolys = powerPolys.length > 0 ? powerPolys : board.outline.length >= 3 ? [board.outline] : [];

  const totalGridCells = gridNx * gridNy;
  const cellActive = new Uint8Array(totalGridCells);
  const cellCentersX = new Float64Array(totalGridCells);
  const cellCentersY = new Float64Array(totalGridCells);

  for (let iy = 0; iy < gridNy; iy++) {
    const cy = bbox.minY + (iy + 0.5) * dyMm;
    for (let ix = 0; ix < gridNx; ix++) {
      const cx = bbox.minX + (ix + 0.5) * dxMm;
      const gIdx = iy * gridNx + ix;
      cellCentersX[gIdx] = cx;
      cellCentersY[gIdx] = cy;

      if (effectivePolys.length === 0) {
        cellActive[gIdx] = 1;
      } else {
        const insidePour = findContainingPolygon(cx, cy, effectivePolys) >= 0;
        const inOutlineHole =
          powerPolys.length === 0 && board.outlineHoles
            ? board.outlineHoles.some((hole) => pointInPolygon(cx, cy, hole))
            : false;
        cellActive[gIdx] = insidePour && !inOutlineHole ? 1 : 0;
      }
    }
  }

  // Ensure at least one active cell if a tiny zone fell between grid centers
  let activeCount = 0;
  for (let i = 0; i < totalGridCells; i++) {
    if (cellActive[i] === 1) activeCount++;
  }
  if (activeCount === 0) {
    const [cxTarget, cyTarget] =
      effectivePolys.length > 0
        ? polygonCentroid(effectivePolys[0]!)
        : [0.5 * (bbox.minX + bbox.maxX), 0.5 * (bbox.minY + bbox.maxY)];
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < totalGridCells; i++) {
      const d = Math.hypot(cellCentersX[i]! - cxTarget, cellCentersY[i]! - cyTarget);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    cellActive[bestIdx] = 1;
    activeCount = 1;
  }

  const gridToActive = new Int32Array(totalGridCells).fill(-1);
  const activeToGrid = new Int32Array(activeCount);
  let nextActive = 0;
  for (let i = 0; i < totalGridCells; i++) {
    if (cellActive[i] === 1) {
      gridToActive[i] = nextActive;
      activeToGrid[nextActive] = i;
      nextActive++;
    }
  }

  // Stackup parameters
  const { dielectricHeightM, er, lossTangent, copperThicknessM } = resolvePdnStackup(board, powerLayer);

  // Shunt cell capacitance C_cell = eps0 * er * areaCell / h_diel
  const cCellF = (EPS0 * er * areaCellM2) / dielectricHeightM;

  // Lateral edge aspect factors and inductances
  const aspectX = dxM / dyM; // horizontal edge (delta x along flow, delta y width)
  const aspectY = dyM / dxM; // vertical edge (delta y along flow, delta x width)
  const lSheetBase = MU0 * dielectricHeightM;
  const lHoriz = lSheetBase * aspectX;
  const lVert = lSheetBase * aspectY;
  const rDcBase = COPPER_RESISTIVITY_OHM_M / copperThicknessM;
  const rDcHoriz = rDcBase * aspectX;
  const rDcVert = rDcBase * aspectY;

  // Precompute active neighbor edges
  const horizEdges: Array<[number, number]> = [];
  const vertEdges: Array<[number, number]> = [];
  for (let iy = 0; iy < gridNy; iy++) {
    for (let ix = 0; ix < gridNx; ix++) {
      const u = gridToActive[iy * gridNx + ix]!;
      if (u < 0) continue;
      if (ix + 1 < gridNx) {
        const v = gridToActive[iy * gridNx + (ix + 1)]!;
        if (v >= 0) horizEdges.push([u, v]);
      }
      if (iy + 1 < gridNy) {
        const v = gridToActive[(iy + 1) * gridNx + ix]!;
        if (v >= 0) vertEdges.push([u, v]);
      }
    }
  }

  // Helper to snap a board coordinate (mm) to nearest active cell index
  const findNearestActiveCell = (xMm: number, yMm: number): number => {
    let bestAct = 0;
    let bestDistSq = Infinity;
    for (let a = 0; a < activeCount; a++) {
      const g = activeToGrid[a]!;
      const dx = cellCentersX[g]! - xMm;
      const dy = cellCentersY[g]! - yMm;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestAct = a;
      }
    }
    return bestAct;
  };

  // Resolve port active cell
  let portX = 0.5 * (bbox.minX + bbox.maxX);
  let portY = 0.5 * (bbox.minY + bbox.maxY);
  if (options?.portLocationMm) {
    portX = options.portLocationMm[0];
    portY = options.portLocationMm[1];
  } else if (activeCount > 0) {
    let sx = 0;
    let sy = 0;
    for (let a = 0; a < activeCount; a++) {
      const g = activeToGrid[a]!;
      sx += cellCentersX[g]!;
      sy += cellCentersY[g]!;
    }
    portX = sx / activeCount;
    portY = sy / activeCount;
  }
  const portCell = findNearestActiveCell(portX, portY);

  // Resolve decoupling capacitors
  const rawDecaps: ResolvedDecap[] =
    options?.decaps !== undefined
      ? options.decaps
          .filter((d) => d.capacitanceF > 0)
          .map((d) => ({
            xMm: d.xMm,
            yMm: d.yMm,
            capacitanceF: d.capacitanceF,
            esrOhm: Math.max(0, d.esrOhm ?? 0.02),
            eslH: Math.max(0, d.eslH ?? 0.5e-9),
          }))
      : discoverBoardDecaps(board, powerNet, groundNet);

  const decapPlacements = rawDecaps.map((d) => ({
    cellIdx: findNearestActiveCell(d.xMm, d.yMm),
    capacitanceF: d.capacitanceF,
    esrOhm: d.esrOhm,
    eslH: d.eslH,
  }));

  // Detect trace crossings over power/ground plane gaps
  const splitPlanePenaltyDetected = detectSplitPlaneCrossing(
    board,
    powerNet,
    groundNet,
    powerPolys,
    groundPolys,
    bbox,
    gridNx,
    gridNy,
    cellActive,
  );

  // Build log-spaced frequency grid and solve Y(j*omega) * V = I_port
  const logStart = Math.log10(fStartHz);
  const logStop = Math.log10(fStopHz);
  const frequenciesHz = new Array<number>(points);
  const zPdnMagOhm = new Array<number>(points);
  const zPdnPhaseDeg = new Array<number>(points);

  const yRe = new Float64Array(activeCount * activeCount);
  const yIm = new Float64Array(activeCount * activeCount);
  const rhsRe = new Float64Array(activeCount);
  const rhsIm = new Float64Array(activeCount);

  let peakImpedanceOhm = 0;

  for (let k = 0; k < points; k++) {
    const frac = k / (points - 1);
    const freq = 10 ** (logStart + (logStop - logStart) * frac);
    frequenciesHz[k] = freq;
    const omega = 2 * Math.PI * freq;

    yRe.fill(0);
    yIm.fill(0);
    rhsRe.fill(0);
    rhsIm.fill(0);
    rhsRe[portCell] = 1;

    // Shunt cell admittance: G_cell + j * omega * C_cell
    const gCell = omega * cCellF * lossTangent + 1e-12;
    const bCell = omega * cCellF;
    for (let a = 0; a < activeCount; a++) {
      const diag = a * activeCount + a;
      yRe[diag] = gCell;
      yIm[diag] = bCell;
    }

    // Decoupling capacitor RLC branches: Y_decap = 1 / (ESR + j*(omega*ESL - 1/(omega*C)))
    for (const dec of decapPlacements) {
      const r = dec.esrOhm;
      const x = omega * dec.eslH - 1 / (omega * dec.capacitanceF);
      const denom = Math.max(1e-24, r * r + x * x);
      const yDecRe = r / denom;
      const yDecIm = -x / denom;
      const diag = dec.cellIdx * activeCount + dec.cellIdx;
      yRe[diag] = yRe[diag]! + yDecRe;
      yIm[diag] = yIm[diag]! + yDecIm;
    }

    // Skin depth and frequency-dependent lateral branch admittances
    const skinDepthM = Math.sqrt(COPPER_RESISTIVITY_OHM_M / (Math.PI * freq * MU0));
    const rSkinBase = COPPER_RESISTIVITY_OHM_M / skinDepthM;

    const rHoriz = Math.hypot(rDcHoriz, rSkinBase * aspectX);
    const xHoriz = omega * lHoriz;
    const denomH = rHoriz * rHoriz + xHoriz * xHoriz;
    const gHoriz = rHoriz / denomH;
    const bHoriz = -xHoriz / denomH;

    for (const [u, v] of horizEdges) {
      const uu = u * activeCount + u;
      const vv = v * activeCount + v;
      const uv = u * activeCount + v;
      const vu = v * activeCount + u;
      yRe[uu] = yRe[uu]! + gHoriz;
      yIm[uu] = yIm[uu]! + bHoriz;
      yRe[vv] = yRe[vv]! + gHoriz;
      yIm[vv] = yIm[vv]! + bHoriz;
      yRe[uv] = yRe[uv]! - gHoriz;
      yIm[uv] = yIm[uv]! - bHoriz;
      yRe[vu] = yRe[vu]! - gHoriz;
      yIm[vu] = yIm[vu]! - bHoriz;
    }

    const rVert = Math.hypot(rDcVert, rSkinBase * aspectY);
    const xVert = omega * lVert;
    const denomV = rVert * rVert + xVert * xVert;
    const gVert = rVert / denomV;
    const bVert = -xVert / denomV;

    for (const [u, v] of vertEdges) {
      const uu = u * activeCount + u;
      const vv = v * activeCount + v;
      const uv = u * activeCount + v;
      const vu = v * activeCount + u;
      yRe[uu] = yRe[uu]! + gVert;
      yIm[uu] = yIm[uu]! + bVert;
      yRe[vv] = yRe[vv]! + gVert;
      yIm[vv] = yIm[vv]! + bVert;
      yRe[uv] = yRe[uv]! - gVert;
      yIm[uv] = yIm[uv]! - bVert;
      yRe[vu] = yRe[vu]! - gVert;
      yIm[vu] = yIm[vu]! - bVert;
    }

    const [vRe, vIm] = solveComplexLinear(activeCount, yRe, yIm, rhsRe, rhsIm);
    const zRe = vRe[portCell]!;
    const zIm = vIm[portCell]!;
    const mag = Math.hypot(zRe, zIm);
    const phaseDeg = Math.atan2(zIm, zRe) * (180 / Math.PI);

    zPdnMagOhm[k] = mag;
    zPdnPhaseDeg[k] = phaseDeg;
    if (mag > peakImpedanceOhm) {
      peakImpedanceOhm = mag;
    }
  }

  const { antiResonancesHz, firstResonanceHz } = detectExtrema(frequenciesHz, zPdnMagOhm);

  return {
    powerNet,
    gridNx,
    gridNy,
    frequenciesHz,
    zPdnMagOhm,
    zPdnPhaseDeg,
    firstResonanceHz,
    peakImpedanceOhm,
    splitPlanePenaltyDetected,
    antiResonancesHz,
  };
}

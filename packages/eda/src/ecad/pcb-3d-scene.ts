// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Generic WebAssembly SE(3) 3D PCBA Scene & CameraTour Builder.
 *
 * Converts ANY canonical `PCBLayout` (KiCad 5/6/7/8/9, atopile auto-layouts, Gerber artwork)
 * into multi-material PBR procedural 3D meshes (`PcbCadComponent[]`), structural 3D callout pins,
 * and an automatic Catmull-Rom `PcbCameraTour` flythrough built exclusively on the 5 general SE(3)
 * WASM geometry primitives in `pcb_kernel.wasm` plus optional external `.wrl`/`.obj`/`.step` package meshes.
 */

import type { BoardOutline, PCBLayout, PadDefinition, PcbModel3dSpec, TraceSegment, ViaDefinition } from "./gerber.js";
import { IDENTITY_QUAT, PcbBucket, PcbWasmSceneArena, getPcbWasmArena, quatFromYaw } from "./pcb-wasm.js";
import {
  type ParsedWrlShape,
  parseKiCadWrlShapes,
  parseObjAsWrlShapes,
  parseStepAsWrlShapes,
  resolveModelAssetText,
} from "./vrml-loader.js";

export type PcbSolderMaskColor = "green" | "purple" | "blue" | "black" | "red";

export type PcbDetailLevel = "low" | "medium" | "high" | "ultra";

interface PcbDetailPreset {
  readonly viaOuter: number;
  readonly viaDrill: number;
  readonly pad: number;
  readonly traceCap: number;
  readonly fillet: number;
  readonly lead: number;
  readonly axialLarge: number;
  readonly radialCap: number;
  readonly resistor: number;
  readonly mlccRings: number;
  readonly mlccSegs: number;
  readonly miscCyl: number;
}

const DETAIL_PRESETS: Record<PcbDetailLevel, PcbDetailPreset> = {
  low: {
    viaOuter: 8,
    viaDrill: 6,
    pad: 10,
    traceCap: 6,
    fillet: 8,
    lead: 6,
    axialLarge: 16,
    radialCap: 14,
    resistor: 10,
    mlccRings: 6,
    mlccSegs: 10,
    miscCyl: 10,
  },
  medium: {
    viaOuter: 14,
    viaDrill: 10,
    pad: 14,
    traceCap: 10,
    fillet: 12,
    lead: 8,
    axialLarge: 24,
    radialCap: 22,
    resistor: 16,
    mlccRings: 9,
    mlccSegs: 16,
    miscCyl: 14,
  },
  high: {
    viaOuter: 22,
    viaDrill: 14,
    pad: 22,
    traceCap: 14,
    fillet: 16,
    lead: 12,
    axialLarge: 36,
    radialCap: 32,
    resistor: 22,
    mlccRings: 12,
    mlccSegs: 24,
    miscCyl: 20,
  },
  ultra: {
    viaOuter: 32,
    viaDrill: 20,
    pad: 32,
    traceCap: 20,
    fillet: 24,
    lead: 16,
    axialLarge: 48,
    radialCap: 44,
    resistor: 30,
    mlccRings: 16,
    mlccSegs: 32,
    miscCyl: 28,
  },
};

export interface PcbProceduralMeshData {
  vertices: Float32Array | number[];
  indices: Uint32Array | Uint16Array | number[];
  normals: Float32Array | number[];
  color?: [number, number, number, number] | undefined;
  material?: string | undefined;
  metallic?: number | undefined;
  roughness?: number | undefined;
}

export interface PcbCadComponent {
  name: string;
  cad: {
    uri: string;
    position?: [number, number, number] | undefined;
    rotation?: [number, number, number] | undefined;
    scale?: [number, number, number] | undefined;
  };
  shapeType?: string | undefined;
  proceduralMesh: PcbProceduralMeshData;
}

export interface PcbCameraTourStop {
  id: string;
  label: string;
  subtitle?: string | undefined;
  position: [number, number, number];
  target: [number, number, number];
  durationSec: number;
  holdSec?: number | undefined;
  easing?: "auto" | "linear" | "ease-in" | "ease-out" | "smooth" | undefined;
  highlightComponent?: string | undefined;
}

export interface PcbCameraTour {
  id: string;
  title: string;
  sourceFormat?: string | undefined;
  stops: PcbCameraTourStop[];
  loop?: boolean | undefined;
}

export interface PcbCalloutPin3D {
  readonly id: string;
  readonly code: string;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly anchor: readonly [number, number, number];
  readonly labelOffset: readonly [number, number, number];
  readonly accentColor?: string | undefined;
}

export interface Pcb3dSceneOptions {
  /** Normalized world span for the longest board axis (default 24). */
  targetSpanUnits?: number | undefined;
  /** Board thickness in mm (default 1.6). */
  boardThicknessMm?: number | undefined;
  /** Title for the generated CameraTour. */
  title?: string | undefined;
  /** Source format label for the CameraTour. */
  sourceFormat?: string | undefined;
  /** Soldermask tint. */
  solderMaskColor?: PcbSolderMaskColor | undefined;
  /** 3D mesh curve tessellation quality (default "high"). */
  detailLevel?: PcbDetailLevel | undefined;
  /** Optional per-net normalized heat map (`[0..1]`, 0 = cool blue, 1 = hot red) for thermal/IR-drop trace overlay. */
  netHeatmap?: Record<string, number> | undefined;
  /** Optional external `.wrl` / `.obj` / `.step` package CAD assets keyed by path. */
  modelAssets?: Readonly<Record<string, string>> | undefined;
}

export interface Pcb3dSceneResult {
  components: PcbCadComponent[];
  tour: PcbCameraTour | null;
  callouts: PcbCalloutPin3D[];
  stats: {
    boardWidthMm: number;
    boardHeightMm: number;
    componentCount: number;
    traceCount: number;
    padCount: number;
    viaCount: number;
    scale: number;
  };
}

// ── Material Definitions & EIA Color Decoder ─────────────────────────────────

const SOLDERMASK_COLORS: Record<PcbSolderMaskColor, [number, number, number, number]> = {
  green: [0.068, 0.255, 0.088, 1.0],
  purple: [0.22, 0.095, 0.36, 1.0],
  blue: [0.055, 0.195, 0.42, 1.0],
  black: [0.075, 0.085, 0.1, 1.0],
  red: [0.48, 0.08, 0.08, 1.0],
};

const THERMAL_RAMP_STOPS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0.0, 0x25 / 255, 0x63 / 255, 0xeb / 255],
  [0.35, 0x06 / 255, 0xb6 / 255, 0xd4 / 255],
  [0.6, 0xea / 255, 0xb3 / 255, 0x08 / 255],
  [0.8, 0xf9 / 255, 0x73 / 255, 0x16 / 255],
  [1.0, 0xef / 255, 0x44 / 255, 0x44 / 255],
];

/**
 * Samples the 5-stop thermal / IR-drop color ramp for a normalized heat value in `[0..1]`.
 */
function sampleThermalRampColor(heat: number): [number, number, number, number] {
  const t = heat <= 0 ? 0 : heat >= 1 ? 1 : heat;
  for (let i = 0; i < THERMAL_RAMP_STOPS.length - 1; i++) {
    const a = THERMAL_RAMP_STOPS[i]!;
    const b = THERMAL_RAMP_STOPS[i + 1]!;
    if (t <= b[0]) {
      const span = Math.max(1e-6, b[0] - a[0]);
      const u = (t - a[0]) / span;
      return [a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u, 1.0];
    }
  }
  const last = THERMAL_RAMP_STOPS[THERMAL_RAMP_STOPS.length - 1]!;
  return [last[1], last[2], last[3], 1.0];
}

const BAND_BUCKETS: Record<string, PcbBucket> = {
  black: PcbBucket.IcBody,
  brown: PcbBucket.BandBrown,
  red: PcbBucket.BandRed,
  orange: PcbBucket.BandOrange,
  yellow: PcbBucket.FilmYellow,
  green: PcbBucket.BandGreen,
  blue: PcbBucket.CapAxialBlue,
  gold: PcbBucket.GoldPad,
};

const SMD_CHIP_DIMS_MM: Readonly<Record<string, readonly [number, number, number]>> = {
  "0201": [0.6, 0.3, 0.25],
  "0402": [1.0, 0.5, 0.35],
  "0603": [1.6, 0.8, 0.45],
  "0805": [2.0, 1.25, 0.6],
  "1206": [3.2, 1.6, 0.75],
  "1210": [3.2, 2.5, 0.85],
  "1812": [4.5, 3.2, 1.0],
  "2010": [5.0, 2.5, 0.9],
  "2512": [6.3, 3.2, 1.0],
};

function decodeResistorBands(valRaw: string): [PcbBucket, PcbBucket, PcbBucket, PcbBucket] {
  const s = valRaw.trim().toUpperCase().replace(/Ω|OHM/g, "");
  if (!s) return [PcbBucket.BandBrown, PcbBucket.IcBody, PcbBucket.BandRed, PcbBucket.GoldPad];
  let ohms = NaN;
  const km = s.match(/^(\d+)K(\d+)$/);
  const rm = s.match(/^(\d+)R(\d+)$/);
  const mm = s.match(/^(\d+)M(\d+)$/);
  if (km) ohms = parseFloat(`${km[1]}.${km[2]}`) * 1e3;
  else if (rm) ohms = parseFloat(`${rm[1]}.${rm[2]}`);
  else if (mm) ohms = parseFloat(`${mm[1]}.${mm[2]}`) * 1e6;
  else if (s.endsWith("K")) ohms = parseFloat(s.slice(0, -1)) * 1e3;
  else if (s.endsWith("M")) ohms = parseFloat(s.slice(0, -1)) * 1e6;
  else ohms = parseFloat(s);

  if (!Number.isFinite(ohms) || ohms < 1) {
    return [PcbBucket.BandBrown, PcbBucket.IcBody, PcbBucket.BandRed, PcbBucket.GoldPad];
  }

  const digits = ["black", "brown", "red", "orange", "yellow", "green", "blue", "orange", "black", "brown"];
  let exp = Math.floor(Math.log10(ohms)) - 1;
  if (exp < 0) exp = 0;
  const scaled = Math.round(ohms / Math.pow(10, exp));
  const d1 = Math.max(0, Math.min(9, Math.floor(scaled / 10)));
  const d2 = Math.max(0, Math.min(9, scaled % 10));
  const mul = Math.max(0, Math.min(6, exp));
  return [BAND_BUCKETS[digits[d1]!]!, BAND_BUCKETS[digits[d2]!]!, BAND_BUCKETS[digits[mul]!]!, PcbBucket.GoldPad];
}

// ── Board Bounds & Metadata Helpers ──────────────────────────────────────────

interface BoardBoundsMm {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

function computeBoardBounds(layout: PCBLayout): BoardBoundsMm {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const include = (x: number, y: number, pad = 0) => {
    if (x - pad < minX) minX = x - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y - pad < minY) minY = y - pad;
    if (y + pad > maxY) maxY = y + pad;
  };

  if (layout.outline && layout.outline.vertices.length >= 3) {
    for (const [x, y] of layout.outline.vertices) include(x, y);
  } else {
    for (const p of layout.pads) include(p.center[0], p.center[1], Math.max(p.width, p.height) + 3);
    for (const t of layout.traces) {
      include(t.start[0], t.start[1], t.width + 2);
      include(t.end[0], t.end[1], t.width + 2);
    }
    for (const c of layout.netlist.components) {
      if (c.placement) include(c.placement.x, c.placement.y, 6);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 100;
    minY = 0;
    maxY = 60;
  }

  const width = Math.max(10, maxX - minX);
  const height = Math.max(10, maxY - minY);
  return { minX, maxX, minY, maxY, width, height, cx: (minX + maxX) * 0.5, cy: (minY + maxY) * 0.5 };
}

interface ParsedFpDims {
  bodyW?: number;
  bodyD?: number;
  widthMm?: number;
  heightMm?: number;
  diam?: number;
  len?: number;
  pitch?: number;
  chipMm?: readonly [number, number, number];
}

function parseFootprintDims(specUpper: string, modelScale?: readonly [number, number, number]): ParsedFpDims {
  const out: ParsedFpDims = {};
  const rectMatch = specUpper.match(/(\d+(?:\.\d+)?)X(\d+(?:\.\d+)?)MM/);
  if (rectMatch) {
    out.bodyW = parseFloat(rectMatch[1]!);
    out.bodyD = parseFloat(rectMatch[2]!);
  }
  const elecRect = specUpper.match(/CP_ELEC_(\d+(?:\.\d+)?)X(\d+(?:\.\d+)?)/);
  if (elecRect) {
    out.diam = parseFloat(elecRect[1]!);
    out.len = parseFloat(elecRect[2]!);
  }
  const dMatch = specUpper.match(/(?:^|[_-])D(\d+(?:\.\d+)?)(?:MM|[_-]|$)/);
  if (dMatch) out.diam = parseFloat(dMatch[1]!);
  const lMatch = specUpper.match(/(?:^|[_-])L(\d+(?:\.\d+)?)(?:MM|[_-]|$)/);
  if (lMatch) out.len = parseFloat(lMatch[1]!);
  const wMatch = specUpper.match(/(?:^|[_-])W(\d+(?:\.\d+)?)(?:MM|[_-]|$)/);
  if (wMatch) out.widthMm = parseFloat(wMatch[1]!);
  const hMatch = specUpper.match(/(?:^|[_-])H(\d+(?:\.\d+)?)(?:MM|[_-]|$)/);
  if (hMatch) out.heightMm = parseFloat(hMatch[1]!);
  const pMatch = specUpper.match(/(?:^|[_-])P(\d+(?:\.\d+)?)(?:MM|[_-]|$)/);
  if (pMatch) out.pitch = parseFloat(pMatch[1]!);

  // Apply KiCad (model ... (scale (xyz sx sy sz))) uniformly when present
  if (modelScale) {
    const [sx, sy, sz] = modelScale;
    if (out.len !== undefined && sx >= 0.25 && sx <= 4) out.len *= sx;
    if (out.diam !== undefined && sy >= 0.25 && sy <= 4) out.diam *= Math.min(sy, sz);
    if (out.heightMm !== undefined && sz >= 0.25 && sz <= 4) out.heightMm *= sz;
  }

  for (const [code, dims] of Object.entries(SMD_CHIP_DIMS_MM)) {
    if (specUpper.includes(code)) {
      out.chipMm = dims;
      break;
    }
  }
  return out;
}

function isBottomLayer(layer: string): boolean {
  const l = layer.toLowerCase();
  return l.includes("bottom") || l === "b.cu";
}

function padShapeCode(shape: PadDefinition["shape"]): number {
  if (shape === "circle") return 0;
  if (shape === "oval") return 2;
  return 1;
}

// ── External VRML97 / OBJ Package Mesh Loader ────────────────────────────────

interface ExternalMeshBucket {
  color: [number, number, number, number];
  vertices: number[];
  normals: number[];
  indices: number[];
}

function rotateXYZ(
  x: number,
  y: number,
  z: number,
  degXYZ: readonly [number, number, number],
): [number, number, number] {
  const rad = Math.PI / 180;
  const rx = degXYZ[0] * rad,
    ry = degXYZ[1] * rad,
    rz = degXYZ[2] * rad;
  let vx = x,
    vy = y,
    vz = z;
  if (rx !== 0) {
    const c = Math.cos(rx),
      s = Math.sin(rx);
    const ny = vy * c - vz * s,
      nz = vy * s + vz * c;
    vy = ny;
    vz = nz;
  }
  if (ry !== 0) {
    const c = Math.cos(ry),
      s = Math.sin(ry);
    const nx = vx * c + vz * s,
      nz = -vx * s + vz * c;
    vx = nx;
    vz = nz;
  }
  if (rz !== 0) {
    const c = Math.cos(rz),
      s = Math.sin(rz);
    const nx = vx * c - vy * s,
      ny = vx * s + vy * c;
    vx = nx;
    vy = ny;
  }
  return [vx, vy, vz];
}

function appendExternalModelShapes(
  shapes: ParsedWrlShape[],
  spec: PcbModel3dSpec,
  fpX: number,
  fpY: number,
  fpRotDeg: number,
  isBottom: boolean,
  surfY: number,
  s: number,
  bounds: BoardBoundsMm,
  externalBuckets: Map<string, ExternalMeshBucket>,
): { maxHWorld: number; spanWorld: number } {
  const fpRad = (-fpRotDeg * Math.PI) / 180;
  const fCos = Math.cos(fpRad);
  const fSin = Math.sin(fpRad);
  const side = isBottom ? -1 : 1;

  let minX = Infinity,
    maxX = -Infinity;
  let minZ = Infinity,
    maxZ = -Infinity;
  let maxH = 0;

  for (const sh of shapes) {
    const [r, g, b] = sh.diffuseColor;
    const key = `${Math.round(r * 255)}_${Math.round(g * 255)}_${Math.round(b * 255)}`;
    let bucket = externalBuckets.get(key);
    if (!bucket) {
      bucket = { color: [r, g, b, 1.0], vertices: [], normals: [], indices: [] };
      externalBuckets.set(key, bucket);
    }

    const baseVert = bucket.vertices.length / 3;
    const vCount = sh.verticesMm.length / 3;
    for (let i = 0; i < vCount; i++) {
      const sx = sh.verticesMm[i * 3]! * spec.scale[0];
      const syDown = sh.verticesMm[i * 3 + 1]! * spec.scale[1];
      const szUp = sh.verticesMm[i * 3 + 2]! * spec.scale[2];

      const [rx, ryUp, rzUp] = rotateXYZ(sx, -syDown, szUp, spec.rotateDeg);
      const lx = rx + spec.offsetMm[0];
      const lyDown = -ryUp - spec.offsetMm[1];
      const lzUp = rzUp + spec.offsetMm[2];

      const boardX = fpX + lx * fCos - lyDown * fSin;
      const boardY = fpY + lx * fSin + lyDown * fCos;
      const wx = (boardX - bounds.cx) * s;
      const wz = (boardY - bounds.cy) * s;
      const wy = surfY + side * lzUp * s;

      bucket.vertices.push(wx, wy, wz);
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wz < minZ) minZ = wz;
      if (wz > maxZ) maxZ = wz;
      maxH = Math.max(maxH, Math.abs(lzUp * s));

      const [nrx, nryUp, nrzUp] = rotateXYZ(
        sh.normals[i * 3]!,
        -sh.normals[i * 3 + 1]!,
        sh.normals[i * 3 + 2]!,
        spec.rotateDeg,
      );
      const nbx = nrx * fCos - -nryUp * fSin;
      const nbz = nrx * fSin + -nryUp * fCos;
      const nby = side * nrzUp;
      const nLen = Math.hypot(nbx, nby, nbz) || 1;
      bucket.normals.push(nbx / nLen, nby / nLen, nbz / nLen);
    }
    for (let i = 0; i < sh.indices.length; i++) {
      bucket.indices.push(baseVert + sh.indices[i]!);
    }
  }

  const spanWorld = Number.isFinite(minX) ? Math.max(maxX - minX, maxZ - minZ) : 4 * s;
  return { maxHWorld: Math.max(1 * s, maxH), spanWorld };
}

// ── Generic Component Synthesis Context & SE(3) Package Builders ─────────────

type LandmarkCategory = "primary_ic" | "secondary_ic" | "power" | "io" | "timing" | "passive";

interface StructuralLandmark {
  ref: string;
  label: string;
  category: LandmarkCategory;
  worldPos: [number, number, number];
  span: number;
  prominence: number;
}

interface PlacedCenterMm {
  name: string;
  x: number;
  y: number;
}

interface CompCtx {
  readonly arena: PcbWasmSceneArena;
  readonly detail: PcbDetailPreset;
  readonly s: number;
  readonly topY: number;
  readonly botY: number;
  readonly bounds: BoardBoundsMm;
  readonly toWorld: (xMm: number, yMm: number) => [number, number];
  readonly ref: string;
  readonly refPrefix: string;
  readonly valStr: string;
  readonly valUpper: string;
  readonly fp: string;
  readonly pinCount: number;
  readonly hasThru: boolean;
  readonly isBottom: boolean;
  readonly side: 1 | -1;
  readonly surfY: number;
  readonly wx: number;
  readonly wz: number;
  readonly cx: number;
  readonly cz: number;
  readonly rotDeg: number;
  readonly fpRotRad: number;
  readonly pads: PadDefinition[];
  readonly padMinX: number;
  readonly padMaxX: number;
  readonly padMinZ: number;
  readonly padMaxZ: number;
  readonly padSpanX: number;
  readonly padSpanZ: number;
  readonly bodySizeMm: readonly [number, number] | undefined;
  readonly fabPolygon: readonly [number, number][] | undefined;
  readonly dims: ParsedFpDims;
  readonly allCenters: readonly PlacedCenterMm[];
}

function yMid(ctx: CompCtx, centerFromSurface: number): number {
  return ctx.surfY + ctx.side * centerFromSurface;
}

function ySpan(ctx: CompCtx, h0: number, h1: number): [number, number] {
  return ctx.side > 0 ? [ctx.surfY + h0, ctx.surfY + h1] : [ctx.surfY - h1, ctx.surfY - h0];
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function addVerticalFrustum(
  ctx: CompCtx,
  bucket: PcbBucket,
  x: number,
  z: number,
  h0: number,
  h1: number,
  r0: number,
  r1: number,
  segments: number,
  capsMask = 3,
): void {
  const [yLo, yHi] = ySpan(ctx, h0, h1);
  if (ctx.side > 0) {
    ctx.arena.addFrustumSegment(bucket, [x, yLo, z], [x, yHi, z], r0, r1, segments, capsMask);
  } else {
    ctx.arena.addFrustumSegment(bucket, [x, yHi, z], [x, yLo, z], r0, r1, segments, capsMask);
  }
}

function addBentLead(ctx: CompCtx, bx: number, cy: number, bz: number, px: number, pz: number, wireR: number): void {
  const elbowX = px;
  const elbowZ = pz;
  ctx.arena.sweepPolylineTube(
    PcbBucket.SilverMetal,
    [
      [bx, cy, bz],
      [elbowX, cy, elbowZ],
      [px, ctx.surfY, pz],
    ],
    wireR,
    ctx.detail.lead,
    true,
  );
}

function twoPinEndpoints(
  ctx: CompCtx,
  fallbackSpanMm: number,
): {
  p0x: number;
  p0z: number;
  p1x: number;
  p1z: number;
  mcx: number;
  mcz: number;
  dist: number;
  angle: number;
} {
  if (ctx.pads.length >= 2) {
    let bestA = ctx.pads[0]!;
    let bestB = ctx.pads[ctx.pads.length - 1]!;
    let bestDist = -1;
    let bestDiffNet = false;
    for (let i = 0; i < ctx.pads.length; i++) {
      const pa = ctx.pads[i]!;
      const [ax, az] = ctx.toWorld(pa.center[0], pa.center[1]);
      for (let j = i + 1; j < ctx.pads.length; j++) {
        const pb = ctx.pads[j]!;
        const [bx, bz] = ctx.toWorld(pb.center[0], pb.center[1]);
        const d = Math.hypot(bx - ax, bz - az);
        const diffNet = Boolean(pa.net && pb.net && pa.net !== pb.net);
        if ((diffNet && !bestDiffNet) || (diffNet === bestDiffNet && d > bestDist)) {
          bestDist = d;
          bestA = pa;
          bestB = pb;
          bestDiffNet = diffNet;
        }
      }
    }
    const p0 = ctx.toWorld(bestA.center[0], bestA.center[1]);
    const p1 = ctx.toWorld(bestB.center[0], bestB.center[1]);
    const dist = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    return {
      p0x: p0[0],
      p0z: p0[1],
      p1x: p1[0],
      p1z: p1[1],
      mcx: (p0[0] + p1[0]) * 0.5,
      mcz: (p0[1] + p1[1]) * 0.5,
      dist: Math.max(0.5 * ctx.s, dist),
      angle: dist > 1e-4 ? Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) : ctx.fpRotRad,
    };
  }
  const half = fallbackSpanMm * 0.5 * ctx.s;
  const dx = Math.cos(ctx.fpRotRad) * half;
  const dz = Math.sin(ctx.fpRotRad) * half;
  return {
    p0x: ctx.cx - dx,
    p0z: ctx.cz - dz,
    p1x: ctx.cx + dx,
    p1z: ctx.cz + dz,
    mcx: ctx.cx,
    mcz: ctx.cz,
    dist: half * 2,
    angle: ctx.fpRotRad,
  };
}

function emitTopIcMarking(
  ctx: CompCtx,
  cx: number,
  cz: number,
  bodyH: number,
  bodyW: number,
  bodyD: number,
  rotRad: number,
): void {
  const label = (ctx.valStr || ctx.ref).trim();
  if (!label || ctx.isBottom) return;
  const charH = clamp(Math.min(bodyW, bodyD) * 0.24, 0.7 * ctx.s, 2.3 * ctx.s);
  const strokeW = Math.max(0.012, charH * 0.16);
  const rotText = bodyD > bodyW * 1.15 ? rotRad + Math.PI * 0.5 : rotRad;
  ctx.arena.addVectorText(
    PcbBucket.Silkscreen,
    label,
    cx,
    yMid(ctx, bodyH + 0.015 * ctx.s),
    cz,
    charH,
    strokeW,
    rotText,
    {
      maxChars: 14,
    },
  );
}

function emitGullWingLeads(ctx: CompCtx, cx: number, cz: number, leadH: number): void {
  const { arena, s, pads } = ctx;
  for (const pad of pads) {
    const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
    const dirX = cx - px;
    const dirZ = cz - pz;
    const dLen = Math.hypot(dirX, dirZ);
    if (dLen < 0.2 * s) continue;
    const ux = dirX / dLen;
    const uz = dirZ / dLen;
    const leadR = Math.max(0.09 * s, Math.min(pad.width, pad.height) * s * 0.28);
    const stepIn = Math.min(dLen * 0.48, 0.85 * s);
    const heelX = px + ux * stepIn * 0.25;
    const heelZ = pz + uz * stepIn * 0.25;
    const kneeX = px + ux * stepIn * 0.55;
    const kneeZ = pz + uz * stepIn * 0.55;
    const enterX = px + ux * stepIn * 0.95;
    const enterZ = pz + uz * stepIn * 0.95;

    arena.sweepPolylineTube(
      PcbBucket.SilverMetal,
      [
        [enterX, yMid(ctx, leadH), enterZ],
        [kneeX, yMid(ctx, leadH * 0.92), kneeZ],
        [heelX, yMid(ctx, 0.12 * s), heelZ],
        [px, yMid(ctx, 0.1 * s), pz],
      ],
      leadR,
      6,
      true,
    );
  }
}

function emitSmdIc(ctx: CompCtx, kind: "qfp" | "qfn" | "bga" | "soic"): { h: number; span: number } {
  const { arena, s } = ctx;
  let bodyW = ctx.dims.bodyW
    ? ctx.dims.bodyW * s
    : ctx.bodySizeMm
      ? ctx.bodySizeMm[0] * s
      : Math.max(3.6 * s, ctx.padSpanX * 0.72);
  let bodyD = ctx.dims.bodyD
    ? ctx.dims.bodyD * s
    : ctx.bodySizeMm
      ? ctx.bodySizeMm[1] * s
      : Math.max(3.6 * s, ctx.padSpanZ * 0.72);
  if (kind === "soic") {
    bodyW = Math.min(bodyW, Math.max(3.2 * s, ctx.padSpanX * 0.72));
    bodyD = Math.max(bodyD, ctx.padSpanZ * 0.92, 4.0 * s);
  }
  const h = kind === "qfn" ? 0.85 * s : kind === "bga" ? 1.15 * s : kind === "qfp" ? 1.45 * s : 1.55 * s;
  const qRot = quatFromYaw(ctx.fpRotRad);

  if (kind === "bga") {
    const rows = clamp(Math.round(Math.sqrt(ctx.pinCount)), 3, 10);
    const cols = rows;
    const ballR = clamp((Math.min(bodyW, bodyD) / rows) * 0.24, 0.12 * s, 0.35 * s);
    const cos = Math.cos(ctx.fpRotRad);
    const sin = Math.sin(ctx.fpRotRad);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const lx = (c / (cols - 1 || 1) - 0.5) * bodyW * 0.75;
        const lz = (r / (rows - 1 || 1) - 0.5) * bodyD * 0.75;
        addVerticalFrustum(
          ctx,
          PcbBucket.SilverMetal,
          ctx.cx + lx * cos - lz * sin,
          ctx.cz + lx * sin + lz * cos,
          0.02 * s,
          0.42 * s,
          ballR,
          ballR,
          8,
        );
      }
    }
    arena.addOrientedBox(PcbBucket.Substrate, [ctx.cx, yMid(ctx, 0.46 * s), ctx.cz], [bodyW, 0.28 * s, bodyD], qRot);
    arena.addOrientedBox(
      PcbBucket.IcBody,
      [ctx.cx, yMid(ctx, 0.88 * s), ctx.cz],
      [bodyW * 0.9, h - 0.55 * s, bodyD * 0.9],
      qRot,
    );
  } else {
    const baseElev = kind === "qfn" ? 0.05 * s : 0.14 * s;
    const bodyH = h - baseElev;
    arena.addOrientedBox(
      PcbBucket.IcBody,
      [ctx.cx, yMid(ctx, baseElev + bodyH * 0.5), ctx.cz],
      [bodyW, bodyH, bodyD],
      qRot,
    );
    if (kind === "qfp") {
      arena.addOrientedBox(
        PcbBucket.IcBody,
        [ctx.cx, yMid(ctx, h - 0.08 * s), ctx.cz],
        [bodyW * 0.92, 0.22 * s, bodyD * 0.92],
        qRot,
      );
    }
    if (kind === "qfp" || kind === "soic") {
      emitGullWingLeads(ctx, ctx.cx, ctx.cz, h * 0.48);
    }
  }

  const cos = Math.cos(ctx.fpRotRad);
  const sin = Math.sin(ctx.fpRotRad);
  const px1 = -bodyW * 0.34;
  const pz1 = -bodyD * 0.34;
  const pin1R = clamp(Math.min(bodyW, bodyD) * 0.06, 0.22 * s, 0.55 * s);
  addVerticalFrustum(
    ctx,
    PcbBucket.Silkscreen,
    ctx.cx + px1 * cos - pz1 * sin,
    ctx.cz + px1 * sin + pz1 * cos,
    h - 0.05 * s,
    h + 0.025 * s,
    pin1R,
    pin1R,
    ctx.detail.lead,
  );
  emitTopIcMarking(ctx, ctx.cx, ctx.cz, h, bodyW, bodyD, ctx.fpRotRad);
  return { h, span: Math.max(bodyW, bodyD) };
}

function emitSmdSotOrDpak(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, fp } = ctx;
  const isDpak =
    fp.includes("DPAK") ||
    fp.includes("D2PAK") ||
    fp.includes("TO-252") ||
    fp.includes("TO-263") ||
    fp.includes("SOT-223");
  const w = Math.max(isDpak ? 6.2 * s : 2.8 * s, ctx.padSpanX * 0.68);
  const d = Math.max(isDpak ? 6.0 * s : 1.5 * s, ctx.padSpanZ * 0.62);
  const h = isDpak ? 2.2 * s : 1.05 * s;
  const qRot = quatFromYaw(ctx.fpRotRad);
  arena.addOrientedBox(PcbBucket.IcBody, [ctx.cx, yMid(ctx, 0.1 * s + h * 0.5), ctx.cz], [w, h, d], qRot);
  if (isDpak) {
    arena.addOrientedBox(
      PcbBucket.SilverMetal,
      [ctx.cx, yMid(ctx, 0.18 * s), ctx.cz],
      [w * 1.15, 0.35 * s, d * 0.62],
      qRot,
    );
  }
  emitGullWingLeads(ctx, ctx.cx, ctx.cz, h * 0.45);
  return { h: h + 0.1 * s, span: Math.max(w, d) };
}

function emitThtDip(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, detail, pads, pinCount, fp } = ctx;
  const vertical = ctx.padSpanZ >= ctx.padSpanX;
  const rowSpan = vertical ? ctx.padSpanX : ctx.padSpanZ;
  const alongSpan = vertical ? ctx.padSpanZ : ctx.padSpanX;
  const wBody = Math.max(5.2 * s, (rowSpan > 0 ? rowSpan : 7.62 * s) * 0.84);
  const lBody = Math.max(4.5 * s, alongSpan > 0 ? alongSpan + 2.4 * s : (pinCount * 0.5 * 2.54 + 2.0) * s);
  const hasSocket = fp.includes("SOCKET");
  const baseRaise = hasSocket ? 2.6 * s : 0.7 * s;
  const bodyH = 3.5 * s;

  const dxBody = vertical ? wBody : lBody;
  const dzBody = vertical ? lBody : wBody;

  if (hasSocket) {
    arena.addOrientedBox(
      PcbBucket.ConnectorHousing,
      [ctx.cx, yMid(ctx, 1.45 * s), ctx.cz],
      [dxBody * 1.16, 2.7 * s, dzBody * 1.04],
    );
  }
  arena.addOrientedBox(PcbBucket.IcBody, [ctx.cx, yMid(ctx, baseRaise + bodyH * 0.5), ctx.cz], [dxBody, bodyH, dzBody]);
  arena.addOrientedBox(
    PcbBucket.IcBody,
    [ctx.cx, yMid(ctx, baseRaise + bodyH + 0.15 * s), ctx.cz],
    [dxBody * 0.92, 0.35 * s, dzBody * 0.97],
  );

  const legTop = baseRaise + bodyH * 0.55;
  const [lLo, lHi] = ySpan(ctx, 0, legTop);
  const [shLo, shHi] = ySpan(ctx, baseRaise * 0.3, legTop);
  for (const pad of pads) {
    const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
    arena.addOrientedBox(PcbBucket.SilverMetal, [px, (lLo + lHi) * 0.5, pz], [0.42 * s, Math.abs(lHi - lLo), 0.52 * s]);
    arena.addOrientedBox(
      PcbBucket.SilverMetal,
      [px, (shLo + shHi) * 0.5, pz],
      [0.78 * s, Math.abs(shHi - shLo), 1.0 * s],
    );
  }

  const nH0 = baseRaise + bodyH - 0.12 * s;
  const nH1 = baseRaise + bodyH + 0.35 * s;
  if (vertical) {
    addVerticalFrustum(
      ctx,
      PcbBucket.ConnectorHousing,
      ctx.cx,
      ctx.cz - dzBody * 0.46,
      nH0,
      nH1,
      Math.min(dxBody * 0.16, 1.2 * s),
      Math.min(dxBody * 0.16, 1.2 * s),
      detail.lead,
    );
    addVerticalFrustum(
      ctx,
      PcbBucket.Silkscreen,
      ctx.cx - dxBody * 0.28,
      ctx.cz - dzBody * 0.4,
      nH0,
      nH1,
      0.52 * s,
      0.52 * s,
      detail.lead,
    );
  } else {
    addVerticalFrustum(
      ctx,
      PcbBucket.ConnectorHousing,
      ctx.cx - dxBody * 0.46,
      ctx.cz,
      nH0,
      nH1,
      Math.min(dzBody * 0.16, 1.2 * s),
      Math.min(dzBody * 0.16, 1.2 * s),
      detail.lead,
    );
    addVerticalFrustum(
      ctx,
      PcbBucket.Silkscreen,
      ctx.cx - dxBody * 0.4,
      ctx.cz - dzBody * 0.28,
      nH0,
      nH1,
      0.52 * s,
      0.52 * s,
      detail.lead,
    );
  }

  const label = (ctx.valStr || ctx.ref).trim();
  if (label && !ctx.isBottom) {
    const charH = clamp(Math.min(dxBody, dzBody) * 0.28, 1.15 * s, 2.5 * s);
    const rot = dzBody > dxBody ? Math.PI * 0.5 : 0;
    arena.addVectorText(
      PcbBucket.Silkscreen,
      label,
      ctx.cx,
      yMid(ctx, baseRaise + bodyH + 0.36 * s),
      ctx.cz,
      charH,
      charH * 0.16,
      rot,
      { maxChars: 14 },
    );
  }

  return { h: baseRaise + bodyH, span: Math.max(dxBody, dzBody) };
}

function emitThtSip(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, detail, pads, pinCount } = ctx;
  const horizontal = ctx.padSpanX >= ctx.padSpanZ;
  const len = Math.max(ctx.padSpanX, ctx.padSpanZ, Math.max(4, pinCount) * 2.54 * s) + 1.6 * s;
  const thick = 2.6 * s;
  const h = 6.2 * s;
  arena.addOrientedBox(
    PcbBucket.FilmYellow,
    [ctx.cx, yMid(ctx, 1.6 * s + h * 0.5), ctx.cz],
    [horizontal ? len : thick, h, horizontal ? thick : len],
  );
  for (const pad of pads) {
    const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
    addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, 2.0 * s, 0.28 * s, 0.28 * s, detail.lead);
  }
  addVerticalFrustum(
    ctx,
    PcbBucket.IcBody,
    horizontal ? ctx.cx - len * 0.4 : ctx.cx,
    horizontal ? ctx.cz : ctx.cz - len * 0.4,
    1.6 * s + h - 0.1 * s,
    1.6 * s + h + 0.22 * s,
    0.52 * s,
    0.52 * s,
    detail.lead,
  );
  return { h: h + 1.6 * s, span: len };
}

function emitPowerTransistor(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, detail, pads, fp } = ctx;
  const isPowerTab =
    fp.includes("TO-220") ||
    fp.includes("TO-247") ||
    fp.includes("TO-3P") ||
    fp.includes("TO-126") ||
    ctx.refPrefix === "VR" ||
    ctx.refPrefix === "REG" ||
    Math.max(ctx.padSpanX, ctx.padSpanZ) >= 7.0 * s;

  if (!isPowerTab || fp.includes("TO-92") || fp.includes("TO92")) {
    const bodyR = 2.25 * s;
    addVerticalFrustum(ctx, PcbBucket.IcBody, ctx.cx, ctx.cz, 1.2 * s, 5.6 * s, bodyR, bodyR, detail.miscCyl);
    const enterY = yMid(ctx, 1.35 * s);
    for (const pad of pads) {
      const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
      const d = Math.hypot(px - ctx.cx, pz - ctx.cz);
      if (d > bodyR * 0.8) {
        const scaleIn = (bodyR * 0.65) / d;
        addBentLead(ctx, ctx.cx + (px - ctx.cx) * scaleIn, enterY, ctx.cz + (pz - ctx.cz) * scaleIn, px, pz, 0.25 * s);
      } else {
        addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, 1.6 * s, 0.25 * s, 0.25 * s, detail.lead);
      }
    }
    return { h: 5.6 * s, span: 4.5 * s };
  }

  const isHorizontal =
    !fp.includes("VERTICAL") &&
    (fp.includes("HORIZONTAL") ||
      fp.includes("TABDOWN") ||
      (pads.length >= 4 && Math.max(ctx.padSpanX, ctx.padSpanZ) > 11 * s));
  const vertical = ctx.padSpanZ >= ctx.padSpanX;
  if (isHorizontal) {
    const bodyW = vertical ? 4.4 * s : 10.2 * s;
    const bodyD = vertical ? 10.2 * s : 4.4 * s;
    arena.addOrientedBox(
      PcbBucket.SilverMetal,
      [ctx.cx, yMid(ctx, 0.65 * s), ctx.cz],
      [vertical ? bodyW : 16.5 * s, 1.3 * s, vertical ? 16.5 * s : bodyD],
    );
    arena.addOrientedBox(
      PcbBucket.IcBody,
      [ctx.cx, yMid(ctx, 2.9 * s), ctx.cz],
      [vertical ? 9.2 * s : 10.2 * s, 3.6 * s, vertical ? 10.2 * s : 9.2 * s],
    );
    if (fp.includes("HEATSINK")) {
      arena.addOrientedBox(PcbBucket.Heatsink, [ctx.cx, yMid(ctx, 1.8 * s), ctx.cz], [15 * s, 0.7 * s, 15 * s]);
      for (let f = -2; f <= 2; f++) {
        arena.addOrientedBox(
          PcbBucket.Heatsink,
          [ctx.cx + f * 3.1 * s, yMid(ctx, 6.5 * s), ctx.cz],
          [0.9 * s, 9.2 * s, 14 * s],
        );
      }
      return { h: 11.2 * s, span: 16 * s };
    }
    return { h: 5.0 * s, span: 16 * s };
  }

  const tabW = vertical ? 1.3 * s : 10.2 * s;
  const tabD = vertical ? 10.2 * s : 1.3 * s;
  arena.addOrientedBox(PcbBucket.SilverMetal, [ctx.cx, yMid(ctx, 9.5 * s), ctx.cz], [tabW, 14.5 * s, tabD]);
  arena.addOrientedBox(
    PcbBucket.IcBody,
    [ctx.cx, yMid(ctx, 6.4 * s), ctx.cz],
    [vertical ? 4.4 * s : 10.2 * s, 8.8 * s, vertical ? 10.2 * s : 4.4 * s],
  );
  const [lLo, lHi] = ySpan(ctx, 0, 2.6 * s);
  for (const pad of pads) {
    const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
    arena.addOrientedBox(PcbBucket.SilverMetal, [px, (lLo + lHi) * 0.5, pz], [0.72 * s, 2.6 * s, 0.45 * s]);
  }
  return { h: 16.5 * s, span: 10.5 * s };
}

function emitCrystal(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, detail, pads, hasThru } = ctx;
  if (!hasThru) {
    const w = Math.max(2.0 * s, ctx.dims.bodyW ? ctx.dims.bodyW * s : ctx.padSpanX + 0.6 * s);
    const d = Math.max(1.6 * s, ctx.dims.bodyD ? ctx.dims.bodyD * s : ctx.padSpanZ + 0.6 * s);
    const qRot = quatFromYaw(ctx.fpRotRad);
    arena.addOrientedBox(PcbBucket.ConnectorHousing, [ctx.cx, yMid(ctx, 0.35 * s), ctx.cz], [w, 0.55 * s, d], qRot);
    arena.addOrientedBox(
      PcbBucket.SilverMetal,
      [ctx.cx, yMid(ctx, 0.72 * s), ctx.cz],
      [w * 0.9, 0.25 * s, d * 0.9],
      qRot,
    );
    return { h: 0.95 * s, span: Math.max(w, d) };
  }
  const ep = twoPinEndpoints(ctx, 5.0);
  const len = Math.max(10.5 * s, ep.dist + 2.2 * s);
  const h = 4.2 * s;
  const r = 2.3 * s;
  arena.addOrientedBox(
    PcbBucket.SilverMetal,
    [ep.mcx, yMid(ctx, 0.7 * s + h * 0.5), ep.mcz],
    [len, h, r * 2],
    quatFromYaw(ep.angle),
  );
  addVerticalFrustum(
    ctx,
    PcbBucket.SilverMetal,
    ep.mcx - Math.cos(ep.angle) * len * 0.5,
    ep.mcz - Math.sin(ep.angle) * len * 0.5,
    0.7 * s,
    0.7 * s + h,
    r,
    r,
    detail.miscCyl,
  );
  addVerticalFrustum(
    ctx,
    PcbBucket.SilverMetal,
    ep.mcx + Math.cos(ep.angle) * len * 0.5,
    ep.mcz + Math.sin(ep.angle) * len * 0.5,
    0.7 * s,
    0.7 * s + h,
    r,
    r,
    detail.miscCyl,
  );
  for (const pad of pads) {
    const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
    addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, 1.0 * s, 0.26 * s, 0.26 * s, detail.lead);
  }
  return { h: h + 0.7 * s, span: len };
}

function addAxialCylinderSegment(
  bucket: PcbBucket,
  arena: PcbWasmSceneArena,
  cx: number,
  cy: number,
  cz: number,
  len: number,
  r: number,
  ux: number,
  uz: number,
  segs: number,
): void {
  const half = len * 0.5;
  arena.addFrustumSegment(
    bucket,
    [cx - ux * half, cy, cz - uz * half],
    [cx + ux * half, cy, cz + uz * half],
    r,
    r,
    segs,
    3,
  );
}

function emitElectrolyticCap(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, detail, pads, fp, valUpper, hasThru } = ctx;
  const ep = twoPinEndpoints(ctx, 5.0);

  if (hasThru && (fp.includes("AXIAL") || ep.dist >= 14 * s)) {
    const bodyLen = clamp(ctx.dims.len ? ctx.dims.len * s : ep.dist * 0.68, 12 * s, 36 * s);
    const radius = clamp(ctx.dims.diam ? ctx.dims.diam * 0.5 * s : bodyLen * 0.27, 3.2 * s, 8.2 * s);
    const cy = yMid(ctx, radius + 0.4 * s);
    const ux = Math.cos(ep.angle);
    const uz = Math.sin(ep.angle);
    addAxialCylinderSegment(
      PcbBucket.CapAxialBlue,
      arena,
      ep.mcx,
      cy,
      ep.mcz,
      bodyLen,
      radius,
      ux,
      uz,
      detail.axialLarge,
    );
    const endDist = bodyLen * 0.5 + 0.1 * s;
    addAxialCylinderSegment(
      PcbBucket.SilverMetal,
      arena,
      ep.mcx + ux * endDist,
      cy,
      ep.mcz + uz * endDist,
      0.35 * s,
      radius * 0.85,
      ux,
      uz,
      detail.miscCyl,
    );
    addAxialCylinderSegment(
      PcbBucket.SilverMetal,
      arena,
      ep.mcx - ux * endDist,
      cy,
      ep.mcz - uz * endDist,
      0.35 * s,
      radius * 0.85,
      ux,
      uz,
      detail.miscCyl,
    );
    addBentLead(ctx, ep.mcx - ux * bodyLen * 0.5, cy, ep.mcz - uz * bodyLen * 0.5, ep.p0x, ep.p0z, 0.42 * s);
    addBentLead(ctx, ep.mcx + ux * bodyLen * 0.5, cy, ep.mcz + uz * bodyLen * 0.5, ep.p1x, ep.p1z, 0.42 * s);
    return { h: radius * 2 + 0.4 * s, span: bodyLen };
  }

  const diamMm =
    ctx.dims.diam ??
    (valUpper.includes("2200")
      ? 12.5
      : valUpper.includes("1000")
        ? 10
        : valUpper.includes("470")
          ? 8
          : clamp((ep.dist * 2.1) / s, 5.0, 12.0));
  const r = clamp(diamMm * 0.5 * s, 2.3 * s, 7.2 * s);
  const h = clamp(
    ctx.dims.heightMm ? ctx.dims.heightMm * s : ctx.dims.len ? ctx.dims.len * s : r * 2.6,
    5.4 * s,
    18.0 * s,
  );
  const baseRaise = hasThru ? 0.5 * s : 1.0 * s;

  if (!hasThru) {
    arena.addOrientedBox(
      PcbBucket.IcBody,
      [ep.mcx, yMid(ctx, baseRaise * 0.5), ep.mcz],
      [r * 2.15, baseRaise, r * 2.15],
      quatFromYaw(ctx.fpRotRad),
    );
  }
  addVerticalFrustum(ctx, PcbBucket.CapRadialBlue, ep.mcx, ep.mcz, baseRaise, baseRaise + h, r, r, detail.radialCap);
  addVerticalFrustum(
    ctx,
    PcbBucket.SilverMetal,
    ep.mcx,
    ep.mcz,
    baseRaise + h,
    baseRaise + h + 0.08 * s,
    r * 0.86,
    r * 0.86,
    detail.radialCap,
  );
  if (hasThru) {
    for (const pad of pads) {
      const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
      addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, baseRaise + 0.2 * s, 0.28 * s, 0.28 * s, detail.lead);
    }
  }
  return { h: baseRaise + h, span: r * 2 };
}

function emitFilmOrCeramicCap(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, detail, pads, fp, valUpper } = ctx;
  const ep = twoPinEndpoints(ctx, 5.0);
  const isBox =
    fp.includes("BOX") ||
    fp.includes("RECT") ||
    fp.includes("WIMA") ||
    fp.includes("MKT") ||
    fp.includes("MKP") ||
    fp.includes("MKS") ||
    fp.includes("POLY") ||
    fp.includes("FILM");
  const isRedBox =
    isBox && (fp.includes("RED") || fp.includes("WIMA") || valUpper.includes("220N") || ep.dist >= 6.8 * s);
  const isAxialTubular =
    fp.includes("AXIAL") ||
    (ctx.dims.len !== undefined &&
      ctx.dims.diam !== undefined &&
      ctx.dims.len >= ctx.dims.diam * 1.6 &&
      ep.dist >= 8.5 * s) ||
    (!isBox && ep.dist >= 10.5 * s);

  if (isAxialTubular) {
    const bodyLen = clamp(ctx.dims.len ? ctx.dims.len * s : ep.dist * 0.65, 5.0 * s, 16.0 * s);
    const r = clamp(ctx.dims.diam ? ctx.dims.diam * 0.5 * s : bodyLen * 0.24, 1.4 * s, 4.4 * s);
    const cy = yMid(ctx, r + 0.35 * s);
    const ux = Math.cos(ep.angle);
    const uz = Math.sin(ep.angle);
    addAxialCylinderSegment(PcbBucket.FilmYellow, arena, ep.mcx, cy, ep.mcz, bodyLen, r, ux, uz, detail.resistor);
    addBentLead(ctx, ep.mcx - ux * bodyLen * 0.45, cy, ep.mcz - uz * bodyLen * 0.45, ep.p0x, ep.p0z, 0.26 * s);
    addBentLead(ctx, ep.mcx + ux * bodyLen * 0.45, cy, ep.mcz + uz * bodyLen * 0.45, ep.p1x, ep.p1z, 0.26 * s);
    return { h: r * 2 + 0.35 * s, span: bodyLen };
  }

  if (isBox) {
    const bw = clamp(
      ctx.dims.len ? ctx.dims.len * s : ctx.bodySizeMm ? ctx.bodySizeMm[0] * s : ep.dist + 1.8 * s,
      4.5 * s,
      14.5 * s,
    );
    const bt = clamp(
      ctx.dims.widthMm ? ctx.dims.widthMm * s : ctx.bodySizeMm ? ctx.bodySizeMm[1] * s : bw * 0.44,
      2.5 * s,
      5.8 * s,
    );
    const bh = clamp(bw * 0.68, 4.2 * s, 9.5 * s);
    const standoff = 0.35 * s;
    arena.addOrientedBox(
      isRedBox ? PcbBucket.FilmRed : PcbBucket.FilmYellow,
      [ep.mcx, yMid(ctx, standoff + bh * 0.5), ep.mcz],
      [bw, bh, bt],
      quatFromYaw(ep.angle),
    );
    for (const pad of pads) {
      const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
      addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, standoff + bh * 0.25, 0.25 * s, 0.25 * s, detail.lead);
    }
    return { h: standoff + bh, span: bw };
  }

  // Grounded radial dipped ceramic disc / MLCC
  const rx = clamp(ctx.dims.diam ? ctx.dims.diam * 0.5 * s : ep.dist * 0.48, 1.85 * s, 3.8 * s);
  const ry = rx * 0.96;
  const rz = clamp(ctx.dims.widthMm ? ctx.dims.widthMm * 0.5 * s : rx * 0.48, 1.05 * s, 1.85 * s);
  const standoff = 0.65 * s;
  arena.addEllipsoid(
    PcbBucket.CeramicOrange,
    [ep.mcx, yMid(ctx, standoff + ry * 0.92), ep.mcz],
    [rx, ry, rz],
    quatFromYaw(ep.angle),
    -Math.PI * 0.46,
    Math.PI * 0.48,
    detail.mlccRings,
    detail.mlccSegs,
  );

  const enterH = standoff + ry * 0.45;
  const enterY = yMid(ctx, enterH);
  const ux = Math.cos(ep.angle);
  const uz = Math.sin(ep.angle);
  for (const pad of pads) {
    const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
    const proj = (px - ep.mcx) * ux + (pz - ep.mcz) * uz;
    const clampedProj = clamp(proj, -rx * 0.62, rx * 0.62);
    const enterX = ep.mcx + ux * clampedProj;
    const enterZ = ep.mcz + uz * clampedProj;
    if (Math.hypot(px - enterX, pz - enterZ) <= 0.35 * s) {
      addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, enterH, 0.24 * s, 0.24 * s, detail.lead);
    } else {
      addBentLead(ctx, enterX, enterY, enterZ, px, pz, 0.24 * s);
    }
  }
  return { h: standoff + ry * 1.88, span: rx * 2 };
}

function emitLed(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, detail, hasThru, valUpper, fp, pads } = ctx;
  const isGreen = valUpper.includes("GRN") || valUpper.includes("GREEN") || fp.includes("GREEN");
  const bucket = isGreen ? PcbBucket.LedGreen : PcbBucket.LedRed;

  if (!hasThru) {
    const [l, w, h] = ctx.dims.chipMm ?? [2.0, 1.25, 0.75];
    const qRot = quatFromYaw(ctx.fpRotRad);
    arena.addOrientedBox(
      PcbBucket.Silkscreen,
      [ctx.cx, yMid(ctx, h * 0.28 * s), ctx.cz],
      [l * s, h * 0.55 * s, w * s],
      qRot,
    );
    arena.addEllipsoid(
      bucket,
      [ctx.cx, yMid(ctx, h * 0.65 * s), ctx.cz],
      [l * 0.36 * s, h * 0.6 * s, w * 0.38 * s],
      qRot,
      -Math.PI * 0.46,
      Math.PI * 0.48,
      8,
      12,
    );
    return { h: h * s, span: l * s };
  }

  const r = clamp(ctx.dims.diam ? ctx.dims.diam * 0.5 * s : 2.2 * s, 1.4 * s, 2.8 * s);
  const cylH = r * 2.2;
  addVerticalFrustum(ctx, bucket, ctx.cx, ctx.cz, 1.8 * s, 1.8 * s + cylH, r, r, detail.radialCap);
  arena.addEllipsoid(
    bucket,
    [ctx.cx, yMid(ctx, 1.8 * s + cylH), ctx.cz],
    [r * 0.96, r * 0.96, r * 0.96],
    IDENTITY_QUAT,
    -Math.PI * 0.46,
    Math.PI * 0.48,
    detail.mlccRings,
    detail.mlccSegs,
  );
  for (const pad of pads) {
    const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
    addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, 2.0 * s, 0.24 * s, 0.24 * s, detail.lead);
  }
  return { h: 1.8 * s + cylH + r, span: r * 2 };
}

function emitSmdTwoPinPassive(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, fp, refPrefix } = ctx;
  const ep = twoPinEndpoints(ctx, ctx.dims.chipMm?.[0] ?? 1.6);
  const chip = ctx.dims.chipMm;
  const L = chip ? chip[0] * s : clamp(ep.dist * 1.15, 0.8 * s, 6.4 * s);
  const W = chip ? chip[1] * s : clamp(Math.min(ctx.padSpanX, ctx.padSpanZ) || L * 0.52, 0.45 * s, 3.2 * s);
  const H = chip ? chip[2] * s : clamp(W * 0.6, 0.3 * s, 1.2 * s);
  const cos = Math.cos(ep.angle);
  const sin = Math.sin(ep.angle);
  const capOffset = L * 0.37;
  const capLen = L * 0.26;
  const yCenter = yMid(ctx, H * 0.5 + 0.02 * s);
  const qAng = quatFromYaw(ep.angle);

  arena.addOrientedBox(
    PcbBucket.SilverMetal,
    [ep.mcx - cos * capOffset, yCenter, ep.mcz - sin * capOffset],
    [capLen, H * 1.03, W * 1.03],
    qAng,
  );
  arena.addOrientedBox(
    PcbBucket.SilverMetal,
    [ep.mcx + cos * capOffset, yCenter, ep.mcz + sin * capOffset],
    [capLen, H * 1.03, W * 1.03],
    qAng,
  );

  const coreLen = L * 0.6;
  if (refPrefix === "C") {
    arena.addOrientedBox(PcbBucket.ResistorTan, [ep.mcx, yCenter, ep.mcz], [coreLen, H, W], qAng);
  } else if (
    refPrefix === "D" ||
    fp.includes("SOD") ||
    fp.includes("SMA") ||
    fp.includes("SMB") ||
    fp.includes("SMC")
  ) {
    arena.addOrientedBox(PcbBucket.IcBody, [ep.mcx, yCenter, ep.mcz], [coreLen, H * 1.15, W], qAng);
    arena.addOrientedBox(
      PcbBucket.Silkscreen,
      [ep.mcx + cos * coreLen * 0.32, yMid(ctx, H * 1.12), ep.mcz + sin * coreLen * 0.32],
      [coreLen * 0.14, H * 0.12, W * 0.96],
      qAng,
    );
  } else if (refPrefix === "L" || refPrefix === "FB") {
    arena.addOrientedBox(PcbBucket.ConnectorHousing, [ep.mcx, yCenter, ep.mcz], [coreLen, H * 1.1, W], qAng);
  } else {
    arena.addOrientedBox(PcbBucket.Silkscreen, [ep.mcx, yMid(ctx, H * 0.38), ep.mcz], [coreLen, H * 0.72, W], qAng);
    arena.addOrientedBox(
      PcbBucket.IcBody,
      [ep.mcx, yMid(ctx, H * 0.85), ep.mcz],
      [coreLen * 0.96, H * 0.3, W * 0.94],
      qAng,
    );
  }
  return { h: H, span: L };
}

function emitThtAxialPassive(ctx: CompCtx): { h: number; span: number } {
  const { arena, s, detail, fp, refPrefix, valStr, pads } = ctx;
  const ep = twoPinEndpoints(ctx, 7.62);

  if ((fp.includes("JUMPER") || refPrefix === "W" || refPrefix === "JP") && pads.length <= 2) {
    const wireR = 0.35 * s;
    const wcy = yMid(ctx, 0.9 * s);
    arena.sweepPolylineTube(
      PcbBucket.SilverMetal,
      [
        [ep.p0x, ctx.surfY, ep.p0z],
        [ep.p0x, wcy, ep.p0z],
        [ep.p1x, wcy, ep.p1z],
        [ep.p1x, ctx.surfY, ep.p1z],
      ],
      wireR,
      detail.lead,
      true,
    );
    return { h: 1.3 * s, span: ep.dist };
  }

  const bodyLen = clamp(ctx.dims.len ? ctx.dims.len * s : ep.dist * 0.62, 3.6 * s, 12.5 * s);
  const r =
    refPrefix === "D"
      ? Math.min(1.4 * s, bodyLen * 0.22)
      : clamp(ctx.dims.diam ? ctx.dims.diam * 0.5 * s : bodyLen * 0.21, 0.9 * s, 2.5 * s);
  const cy = yMid(ctx, r + 0.3 * s);
  const ux = Math.cos(ep.angle);
  const uz = Math.sin(ep.angle);

  if (refPrefix === "F" || fp.includes("FUSE")) {
    const fuseLen = Math.max(16 * s, ep.dist * 0.82);
    const fuseR = 2.6 * s;
    const fcy = yMid(ctx, fuseR + 1.8 * s);
    addAxialCylinderSegment(
      PcbBucket.Silkscreen,
      arena,
      ep.mcx,
      fcy,
      ep.mcz,
      fuseLen * 0.68,
      fuseR,
      ux,
      uz,
      detail.axialLarge,
    );
    addAxialCylinderSegment(
      PcbBucket.SilverMetal,
      arena,
      ep.mcx - ux * fuseLen * 0.4,
      fcy,
      ep.mcz - uz * fuseLen * 0.4,
      fuseLen * 0.22,
      fuseR * 1.06,
      ux,
      uz,
      detail.miscCyl,
    );
    addAxialCylinderSegment(
      PcbBucket.SilverMetal,
      arena,
      ep.mcx + ux * fuseLen * 0.4,
      fcy,
      ep.mcz + uz * fuseLen * 0.4,
      fuseLen * 0.22,
      fuseR * 1.06,
      ux,
      uz,
      detail.miscCyl,
    );
    const qAng = quatFromYaw(ep.angle);
    for (const pad of pads) {
      const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
      arena.addOrientedBox(
        PcbBucket.SilverMetal,
        [px, yMid(ctx, fuseR + 1.2 * s), pz],
        [2.6 * s, fuseR * 1.8, 3.2 * s],
        qAng,
      );
    }
    return { h: fuseR * 2 + 1.8 * s, span: fuseLen };
  }

  if (refPrefix === "L" && ep.dist < 5.5 * s) {
    const chokeR = 2.6 * s;
    const chokeH = 5.2 * s;
    addVerticalFrustum(
      ctx,
      PcbBucket.IcBody,
      ep.mcx,
      ep.mcz,
      0.5 * s,
      0.5 * s + chokeH,
      chokeR,
      chokeR,
      detail.radialCap,
    );
    for (const pad of pads) {
      const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
      addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, 0.8 * s, 0.28 * s, 0.28 * s, detail.lead);
    }
    return { h: chokeH + 0.5 * s, span: chokeR * 2 };
  }

  if (refPrefix === "FB" || fp.includes("FERRITE")) {
    addAxialCylinderSegment(PcbBucket.IcBody, arena, ep.mcx, cy, ep.mcz, bodyLen, r * 1.12, ux, uz, detail.resistor);
  } else if (refPrefix === "D" || fp.includes("DO-35") || fp.includes("DO-41") || fp.includes("DIODE")) {
    const isBlack = fp.includes("41") || fp.includes("201") || fp.includes("1N400");
    addAxialCylinderSegment(
      isBlack ? PcbBucket.IcBody : PcbBucket.CeramicOrange,
      arena,
      ep.mcx,
      cy,
      ep.mcz,
      bodyLen,
      r,
      ux,
      uz,
      detail.resistor,
    );
    const bandBucket = isBlack ? PcbBucket.Silkscreen : PcbBucket.IcBody;
    addAxialCylinderSegment(
      bandBucket,
      arena,
      ep.mcx - ux * bodyLen * 0.34,
      cy,
      ep.mcz - uz * bodyLen * 0.34,
      bodyLen * 0.16,
      r * 1.04,
      ux,
      uz,
      detail.resistor,
    );
  } else {
    addAxialCylinderSegment(
      PcbBucket.ResistorTan,
      arena,
      ep.mcx,
      cy,
      ep.mcz,
      bodyLen * 0.72,
      r * 0.92,
      ux,
      uz,
      detail.resistor,
    );
    addAxialCylinderSegment(
      PcbBucket.ResistorTan,
      arena,
      ep.mcx - ux * bodyLen * 0.34,
      cy,
      ep.mcz - uz * bodyLen * 0.34,
      bodyLen * 0.28,
      r * 1.04,
      ux,
      uz,
      detail.resistor,
    );
    addAxialCylinderSegment(
      PcbBucket.ResistorTan,
      arena,
      ep.mcx + ux * bodyLen * 0.34,
      cy,
      ep.mcz + uz * bodyLen * 0.34,
      bodyLen * 0.28,
      r * 1.04,
      ux,
      uz,
      detail.resistor,
    );
    const bands = decodeResistorBands(valStr);
    const offsets = [-0.24, -0.09, 0.06, 0.25];
    for (let bi = 0; bi < 4; bi++) {
      const bx = ep.mcx + ux * bodyLen * offsets[bi]!;
      const bz = ep.mcz + uz * bodyLen * offsets[bi]!;
      addAxialCylinderSegment(bands[bi]!, arena, bx, cy, bz, bodyLen * 0.085, r * 1.06, ux, uz, detail.resistor);
    }
  }

  addBentLead(ctx, ep.mcx - ux * bodyLen * 0.45, cy, ep.mcz - uz * bodyLen * 0.45, ep.p0x, ep.p0z, 0.25 * s);
  addBentLead(ctx, ep.mcx + ux * bodyLen * 0.45, cy, ep.mcz + uz * bodyLen * 0.45, ep.p1x, ep.p1z, 0.25 * s);
  return { h: r * 2 + 0.3 * s, span: bodyLen };
}

function isShieldedModuleCan(ctx: CompCtx): boolean {
  const { fp } = ctx;
  if (fp.includes("RF_MODULE") || fp.includes("TUNER") || fp.includes("CAN_MODULE")) return true;
  if (
    ctx.bodySizeMm &&
    Math.min(ctx.bodySizeMm[0], ctx.bodySizeMm[1]) >= 18 &&
    ctx.pinCount <= 16 &&
    ctx.hasThru &&
    !fp.includes("DIP") &&
    !fp.includes("ELYT") &&
    !fp.includes("ELECTROLYTIC") &&
    !fp.includes("CAP") &&
    !fp.includes("CON")
  ) {
    return true;
  }
  return false;
}

function emitConnectorOrShield(ctx: CompCtx): { h: number; span: number; suppressed?: boolean } {
  const { arena, s, detail, pads, fp, refPrefix } = ctx;

  if (fp.includes("SHIELD") || refPrefix === "SH") {
    const halfX = Math.max(8, (ctx.bodySizeMm?.[0] ?? ctx.padSpanX / s) * 0.5);
    const halfY = Math.max(8, (ctx.bodySizeMm?.[1] ?? ctx.padSpanZ / s) * 0.5);
    const compXMm = ctx.bounds.cx + ctx.cx / s;
    const compYMm = ctx.bounds.cy + ctx.cz / s;
    const hasInterior = ctx.allCenters.some(
      (o) => o.name !== ctx.ref && Math.abs(o.x - compXMm) < halfX - 1.5 && Math.abs(o.y - compYMm) < halfY - 1.5,
    );
    if (hasInterior) {
      return { h: 0.4 * s, span: Math.max(halfX, halfY) * 2 * s, suppressed: true };
    }
    const w = halfX * 2 * s;
    const d = halfY * 2 * s;
    const h = 8.5 * s;
    arena.addOrientedBox(PcbBucket.Shield, [ctx.cx, yMid(ctx, h * 0.5), ctx.cz], [w, h, d], quatFromYaw(ctx.fpRotRad));
    return { h, span: Math.max(w, d) };
  }

  if (fp.includes("USB")) {
    const isWideX = ctx.padSpanX >= ctx.padSpanZ;
    const w = Math.max(7.5 * s, ctx.padSpanX * 0.92);
    const d = Math.max(7.5 * s, ctx.padSpanZ * 0.92);
    const spanW = isWideX ? Math.max(9.0 * s, w) : Math.max(7.2 * s, w);
    const spanD = isWideX ? Math.max(7.2 * s, d) : Math.max(9.0 * s, d);
    const h = fp.includes("TYPE-A") || fp.includes("USB_A") ? 6.8 * s : 3.25 * s;
    arena.addOrientedBox(PcbBucket.Shield, [ctx.cx, yMid(ctx, h * 0.5), ctx.cz], [spanW, h, spanD]);
    arena.addOrientedBox(
      PcbBucket.ConnectorHousing,
      [ctx.cx, yMid(ctx, h * 0.5), ctx.cz],
      [spanW * 0.72, h * 0.42, spanD * 0.72],
    );
    return { h, span: Math.max(spanW, spanD) };
  }

  if (fp.includes("RJ45") || fp.includes("ETHERNET") || isShieldedModuleCan(ctx)) {
    const w = Math.max(15 * s, ctx.bodySizeMm ? ctx.bodySizeMm[0] * s : 0, ctx.padSpanX + 3 * s);
    const d = Math.max(16 * s, ctx.bodySizeMm ? ctx.bodySizeMm[1] * s : 0, ctx.padSpanZ + 3 * s);
    const h = 13.5 * s;
    arena.addOrientedBox(PcbBucket.Shield, [ctx.cx, yMid(ctx, h * 0.5), ctx.cz], [w, h, d]);
    arena.addOrientedBox(
      PcbBucket.ConnectorHousing,
      [ctx.cx, yMid(ctx, h * 0.45), ctx.cz],
      [w * 0.78, h * 0.65, d * 0.82],
    );
    return { h, span: Math.max(w, d) };
  }

  if ((fp.includes("EXPANSION") || fp.includes("CARDEDGE") || fp.includes("EDGE_CON")) && !ctx.hasThru) {
    return { h: 0.4 * s, span: Math.max(ctx.padSpanX, ctx.padSpanZ) };
  }
  if (fp.includes("EXPANSION") || fp.includes("CARTRIDGE") || fp.includes("CARDEDGE")) {
    const w = Math.max(12 * s, ctx.padSpanX + 6 * s);
    const d = Math.max(10 * s, ctx.padSpanZ + 5 * s);
    const h = 11.5 * s;
    arena.addOrientedBox(PcbBucket.ConnectorHousing, [ctx.cx, yMid(ctx, h * 0.5), ctx.cz], [w, h, d]);
    return { h, span: Math.max(w, d) };
  }

  if (fp.includes("DIN") || fp.includes("AUDIO") || fp.includes("BARREL")) {
    const w = Math.max(10 * s, ctx.padSpanX + 4 * s);
    const d = Math.max(12 * s, ctx.padSpanZ + 4 * s);
    const h = 13.0 * s;
    arena.addOrientedBox(PcbBucket.ConnectorHousing, [ctx.cx, yMid(ctx, h * 0.5), ctx.cz], [w, h, d]);
    arena.addOrientedBox(PcbBucket.SilverMetal, [ctx.cx, yMid(ctx, h * 0.5), ctx.cz], [w * 0.65, h * 0.65, d * 0.65]);
    return { h, span: Math.max(w, d) };
  }

  if (fp.includes("DSUB") || fp.includes("D-SUB") || fp.includes("DB9") || fp.includes("DB25")) {
    const isWideX = ctx.padSpanX >= ctx.padSpanZ;
    const w = Math.max(12 * s, ctx.padSpanX + 6 * s);
    const d = Math.max(12 * s, ctx.padSpanZ + 6 * s);
    const h = 12.5 * s;
    arena.addOrientedBox(PcbBucket.SilverMetal, [ctx.cx, yMid(ctx, 2.0 * s), ctx.cz], [w, 4.0 * s, d]);
    arena.addOrientedBox(
      PcbBucket.ConnectorHousing,
      [ctx.cx, yMid(ctx, 5.5 * s), ctx.cz],
      [isWideX ? w * 0.92 : w * 0.72, h * 0.65, isWideX ? d * 0.72 : d * 0.92],
    );
    return { h, span: Math.max(w, d) };
  }

  if (fp.includes("SWITCH") || fp.includes("SW_") || refPrefix === "SW") {
    const w = Math.max(4.5 * s, ctx.padSpanX * 0.9);
    const d = Math.max(4.5 * s, ctx.padSpanZ * 0.9);
    const h = 3.2 * s;
    const qRot = quatFromYaw(ctx.fpRotRad);
    arena.addOrientedBox(PcbBucket.ConnectorHousing, [ctx.cx, yMid(ctx, h * 0.45), ctx.cz], [w, h * 0.85, d], qRot);
    arena.addOrientedBox(
      PcbBucket.SilverMetal,
      [ctx.cx, yMid(ctx, h * 0.82), ctx.cz],
      [w * 0.88, h * 0.25, d * 0.88],
      qRot,
    );
    addVerticalFrustum(
      ctx,
      PcbBucket.IcBody,
      ctx.cx,
      ctx.cz,
      h * 0.85,
      h * 1.45,
      Math.min(w, d) * 0.26,
      Math.min(w, d) * 0.26,
      detail.miscCyl,
    );
    return { h: h * 1.45, span: Math.max(w, d) };
  }

  const isSocket = fp.includes("SOCKET") || fp.includes("FEMALE") || fp.includes("RECEPTACLE");
  if (isSocket) {
    const w = Math.max(2.6 * s, ctx.padSpanX + 2.4 * s);
    const d = Math.max(2.6 * s, ctx.padSpanZ + 2.4 * s);
    const h = 8.5 * s;
    arena.addOrientedBox(PcbBucket.ConnectorHousing, [ctx.cx, yMid(ctx, h * 0.5), ctx.cz], [w, h, d]);
    return { h, span: Math.max(w, d) };
  }
  for (const pad of pads) {
    const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
    arena.addOrientedBox(PcbBucket.ConnectorHousing, [px, yMid(ctx, 1.3 * s), pz], [2.5 * s, 2.6 * s, 2.5 * s]);
    arena.addOrientedBox(PcbBucket.GoldPad, [px, yMid(ctx, 4.8 * s), pz], [0.64 * s, 8.8 * s, 0.64 * s]);
  }
  return { h: 9.2 * s, span: Math.max(2.54 * s * Math.max(2, pads.length), ctx.padSpanX, ctx.padSpanZ) };
}

function classifyLandmark(ctx: CompCtx, h: number, span: number): LandmarkCategory | null {
  const { fp, refPrefix, pinCount, s } = ctx;
  const areaMm2 = (span / s) ** 2;
  if (pinCount >= 18 || fp.includes("DIP-") || fp.includes("QFP") || fp.includes("BGA") || fp.includes("QFN")) {
    return areaMm2 >= 180 ? "primary_ic" : "secondary_ic";
  }
  if (refPrefix === "U" || refPrefix === "IC") {
    return pinCount >= 14
      ? "secondary_ic"
      : fp.includes("78") || ctx.valUpper.includes("1117") || ctx.valUpper.includes("TPS")
        ? "power"
        : "secondary_ic";
  }
  if (fp.includes("TO-220") || fp.includes("DPAK") || fp.includes("HEATSINK") || (refPrefix === "C" && h / s >= 5.2)) {
    return "power";
  }
  if (
    fp.includes("USB") ||
    fp.includes("RJ45") ||
    fp.includes("DSUB") ||
    fp.includes("DIN") ||
    isShieldedModuleCan(ctx) ||
    fp.includes("EXPANSION") ||
    refPrefix === "J"
  ) {
    return "io";
  }
  if (fp.includes("CRYSTAL") || fp.includes("OSC") || refPrefix === "Y" || refPrefix === "X") {
    return "timing";
  }
  return null;
}

function synthesizeComponent(ctx: CompCtx): StructuralLandmark | null {
  const { fp, refPrefix, valUpper, pinCount, hasThru, s } = ctx;

  if (
    fp.includes("MOUNTINGHOLE") ||
    fp.includes("FIDUCIAL") ||
    fp.includes("TESTPOINT") ||
    fp.includes("SOLDERJUMPER") ||
    fp.includes("NETTIE") ||
    fp.includes("LOGO") ||
    fp.includes("GRAPHIC") ||
    fp.includes("STANDOFF") ||
    refPrefix === "MH" ||
    refPrefix === "FID" ||
    refPrefix === "TP"
  ) {
    return null;
  }

  let res: { h: number; span: number; suppressed?: boolean };

  if (
    fp.includes("SHIELD") ||
    refPrefix === "SH" ||
    isShieldedModuleCan(ctx) ||
    fp.includes("EXPANSION") ||
    fp.includes("CARDEDGE") ||
    fp.includes("USB") ||
    fp.includes("RJ45") ||
    fp.includes("DSUB") ||
    fp.includes("D-SUB") ||
    fp.includes("DIN") ||
    fp.includes("AUDIO") ||
    fp.includes("BARREL") ||
    fp.includes("SWITCH") ||
    fp.includes("PINHEADER") ||
    fp.includes("PINSOCKET") ||
    refPrefix === "J" ||
    refPrefix === "CN" ||
    refPrefix === "SW"
  ) {
    res = emitConnectorOrShield(ctx);
  } else if (
    fp.includes("QFP") ||
    (!hasThru && pinCount >= 20 && !fp.includes("QFN") && !fp.includes("DFN") && !fp.includes("BGA"))
  ) {
    res = emitSmdIc(ctx, "qfp");
  } else if (fp.includes("QFN") || fp.includes("DFN") || fp.includes("MLF") || fp.includes("WSON")) {
    res = emitSmdIc(ctx, "qfn");
  } else if (fp.includes("BGA") || fp.includes("CSP") || fp.includes("LGA")) {
    res = emitSmdIc(ctx, "bga");
  } else if (
    fp.includes("SOIC") ||
    fp.includes("SSOP") ||
    fp.includes("TSSOP") ||
    fp.includes("MSOP") ||
    (!hasThru && (refPrefix === "U" || refPrefix === "IC") && pinCount >= 6)
  ) {
    res = emitSmdIc(ctx, "soic");
  } else if (
    fp.includes("SOT-") ||
    fp.includes("SC-70") ||
    fp.includes("DPAK") ||
    fp.includes("TO-252") ||
    fp.includes("TO-263") ||
    (!hasThru && (refPrefix === "Q" || refPrefix === "VR" || refPrefix === "U") && pinCount >= 3 && pinCount <= 6)
  ) {
    res = emitSmdSotOrDpak(ctx);
  } else if (fp.includes("DIP") || (hasThru && (refPrefix === "U" || refPrefix === "IC") && pinCount >= 6)) {
    res = emitThtDip(ctx);
  } else if (fp.includes("SIP") || fp.includes("R_ARRAY") || refPrefix === "RP" || refPrefix === "RN") {
    res = emitThtSip(ctx);
  } else if (fp.includes("BRIDGE") || ((refPrefix === "BR" || refPrefix === "CR") && pinCount >= 4)) {
    const bw = Math.max(7.5 * s, ctx.padSpanX + 2.5 * s);
    const bd = Math.max(7.5 * s, ctx.padSpanZ + 2.5 * s);
    const bh = 5.5 * s;
    ctx.arena.addOrientedBox(
      PcbBucket.IcBody,
      [ctx.cx, yMid(ctx, 0.8 * s + bh * 0.5), ctx.cz],
      [bw, bh, bd],
      quatFromYaw(ctx.fpRotRad),
    );
    for (const pad of ctx.pads) {
      const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
      addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, 1.2 * s, 0.34 * s, 0.34 * s, ctx.detail.lead);
    }
    res = { h: 0.8 * s + bh, span: Math.max(bw, bd) };
  } else if (
    fp.includes("TO-220") ||
    fp.includes("TO-247") ||
    fp.includes("TO-92") ||
    fp.includes("TO92") ||
    (hasThru && (refPrefix === "Q" || refPrefix === "VR") && pinCount >= 3 && pinCount <= 4)
  ) {
    res = emitPowerTransistor(ctx);
  } else if (
    fp.includes("CRYSTAL") ||
    fp.includes("HC49") ||
    fp.includes("XTAL") ||
    fp.includes("OSC") ||
    refPrefix === "Y" ||
    refPrefix === "X"
  ) {
    res = emitCrystal(ctx);
  } else if (
    fp.includes("LED") ||
    refPrefix === "LED" ||
    (refPrefix === "D" && (valUpper.includes("LED") || valUpper.includes("GRN") || valUpper.includes("RED")))
  ) {
    res = emitLed(ctx);
  } else if (fp.includes("POT") || fp.includes("TRIM") || refPrefix === "RV") {
    ctx.arena.addOrientedBox(
      PcbBucket.CapAxialBlue,
      [ctx.cx, yMid(ctx, 0.6 * s + 2.2 * s), ctx.cz],
      [9 * s, 4.4 * s, 9 * s],
    );
    addVerticalFrustum(
      ctx,
      PcbBucket.Silkscreen,
      ctx.cx,
      ctx.cz,
      5.0 * s,
      5.6 * s,
      2.8 * s,
      2.8 * s,
      ctx.detail.miscCyl,
    );
    for (const pad of ctx.pads) {
      const [px, pz] = ctx.toWorld(pad.center[0], pad.center[1]);
      addVerticalFrustum(ctx, PcbBucket.SilverMetal, px, pz, 0, 0.9 * s, 0.28 * s, 0.28 * s, ctx.detail.lead);
    }
    res = { h: 5.6 * s, span: 9 * s };
  } else if (
    fp.includes("ELECTROLYTIC") ||
    fp.includes("ELYT") ||
    fp.includes("CP_ELEC") ||
    fp.includes("CP_RADIAL") ||
    (refPrefix === "C" &&
      (fp.includes("CP_") ||
        fp.includes("C_RADIAL_D") ||
        (hasThru && fp.includes("AXIAL") && Math.max(ctx.padSpanX, ctx.padSpanZ) >= 12 * s)))
  ) {
    res = emitElectrolyticCap(ctx);
  } else if (refPrefix === "C" && hasThru) {
    res = emitFilmOrCeramicCap(ctx);
  } else if (ctx.fabPolygon && ctx.fabPolygon.length >= 3 && ctx.pads.length === 0) {
    const fabXz = ctx.fabPolygon.map(([x, y]): [number, number] => ctx.toWorld(x, y));
    const h = 4.0 * s;
    const origY = ctx.side > 0 ? ctx.surfY : ctx.surfY - h;
    ctx.arena.extrudePolygon3d(PcbBucket.ConnectorHousing, fabXz, undefined, [0, origY, 0], h, IDENTITY_QUAT, {
      walls: true,
      bottom: ctx.isBottom,
      top: !ctx.isBottom,
    });
    res = { h, span: Math.max(ctx.bodySizeMm?.[0] ?? 4, ctx.bodySizeMm?.[1] ?? 4) * s };
  } else if (!hasThru && ctx.pads.length <= 2) {
    res = emitSmdTwoPinPassive(ctx);
  } else if (hasThru) {
    res = emitThtAxialPassive(ctx);
  } else {
    res = emitSmdTwoPinPassive(ctx);
  }

  if (res.suppressed) return null;
  const cat = classifyLandmark(ctx, res.h, res.span);
  if (!cat) return null;
  const areaMm2 = Math.max(1, (res.span / s) ** 2);
  const prominence = areaMm2 * Math.sqrt(Math.max(1, pinCount)) * clamp(0.7 + (res.h / s) * 0.08, 0.7, 2.5);
  return {
    ref: ctx.ref,
    label: ctx.valStr ? `${ctx.ref} (${ctx.valStr})` : ctx.ref,
    category: cat,
    worldPos: [ctx.cx, yMid(ctx, res.h * 0.55), ctx.cz],
    span: res.span,
    prominence,
  };
}

// ── Main WebAssembly SE(3) 3D PCBA Scene Builder ─────────────────────────────

export function buildPcb3dScene(layout: PCBLayout, options?: Pcb3dSceneOptions): Pcb3dSceneResult {
  const detail = DETAIL_PRESETS[options?.detailLevel ?? "high"];
  const bounds = computeBoardBounds(layout);
  const maxSpan = Math.max(bounds.width, bounds.height, 10);
  const targetSpan = options?.targetSpanUnits ?? 24;
  const s = targetSpan / maxSpan;
  const boardThicknessMm = options?.boardThicknessMm ?? 1.6;
  const boardH = boardThicknessMm * s;
  const topY = boardH * 0.5;
  const botY = -boardH * 0.5;

  const toWorld = (xMm: number, yMm: number): [number, number] => [(xMm - bounds.cx) * s, (yMm - bounds.cy) * s];

  const arena = getPcbWasmArena();
  arena.reset();

  // 1. Board Substrate (with optional interior Edge.Cuts cutout holes) & FR-4 Edge Walls
  const boardW = bounds.width * s;
  const boardL = bounds.height * s;
  if (layout.outline && layout.outline.vertices.length >= 3) {
    const outlineXz = layout.outline.vertices.map(([x, y]): [number, number] => toWorld(x, y));
    const holesXz = (layout.outline.holes ?? [])
      .filter((h) => h.length >= 3)
      .map((h) => h.map(([x, y]): [number, number] => toWorld(x, y)));
    arena.extrudePolygon3d(PcbBucket.Substrate, outlineXz, holesXz, [0, botY, 0], boardH, IDENTITY_QUAT, {
      walls: false,
      bottom: true,
      top: true,
    });
    arena.extrudePolygon3d(
      PcbBucket.CoreEdge,
      outlineXz,
      holesXz,
      [0, botY + 0.001, 0],
      boardH - 0.002,
      IDENTITY_QUAT,
      {
        walls: true,
        bottom: false,
        top: false,
      },
    );
  } else {
    arena.addOrientedBox(PcbBucket.Substrate, [0, 0, 0], [boardW, boardH, boardL]);
    arena.addOrientedBox(PcbBucket.CoreEdge, [0, 0, 0], [boardW + 0.015, boardH * 0.85, boardL + 0.015]);
  }

  // 2. Solder-Mask Openings (F.Mask / B.Mask) & Silkscreen (F.SilkS / B.SilkS)
  const copperThick = Math.max(0.004, 0.022 * s);
  const maskPolyThick = Math.max(0.008, 0.036 * s);
  for (const gp of layout.graphicPolys ?? []) {
    if (gp.vertices.length < 3) continue;
    const ptsXz = gp.vertices.map(([x, y]): [number, number] => toWorld(x, y));
    if (gp.layer === "F.Mask") {
      arena.extrudePolygon3d(PcbBucket.GoldPad, ptsXz, undefined, [0, topY, 0], maskPolyThick, IDENTITY_QUAT, {
        walls: false,
        bottom: false,
        top: true,
      });
    } else if (gp.layer === "B.Mask") {
      arena.extrudePolygon3d(
        PcbBucket.GoldPad,
        ptsXz,
        undefined,
        [0, botY - maskPolyThick, 0],
        maskPolyThick,
        IDENTITY_QUAT,
        {
          walls: false,
          bottom: true,
          top: false,
        },
      );
    } else if (gp.layer === "F.SilkS" && gp.filled) {
      arena.extrudePolygon3d(
        PcbBucket.Silkscreen,
        ptsXz,
        undefined,
        [0, topY, 0],
        maskPolyThick * 1.25,
        IDENTITY_QUAT,
        {
          walls: false,
          bottom: false,
          top: true,
        },
      );
    } else if (gp.layer === "B.SilkS" && gp.filled) {
      arena.extrudePolygon3d(
        PcbBucket.Silkscreen,
        ptsXz,
        undefined,
        [0, botY - maskPolyThick * 1.25, 0],
        maskPolyThick * 1.25,
        IDENTITY_QUAT,
        { walls: false, bottom: true, top: false },
      );
    }
  }

  const gLines = layout.graphicLines ?? [];
  if (gLines.length > 0) {
    const silkTopY = topY + maskPolyThick * 1.4;
    const silkBotY = botY - maskPolyThick * 1.4;
    const lineBuf = new Float32Array(gLines.length * 7);
    let nLines = 0;
    for (const gl of gLines) {
      let bucket = -1;
      let yc = silkTopY;
      if (gl.layer === "F.Mask") {
        bucket = PcbBucket.GoldPad;
        yc = topY + maskPolyThick * 0.55;
      } else if (gl.layer === "B.Mask") {
        bucket = PcbBucket.GoldPad;
        yc = botY - maskPolyThick * 0.55;
      } else if (gl.layer === "F.SilkS") {
        bucket = PcbBucket.Silkscreen;
        yc = silkTopY;
      } else if (gl.layer === "B.SilkS") {
        bucket = PcbBucket.Silkscreen;
        yc = silkBotY;
      }
      if (bucket < 0) continue;
      const [x0, z0] = toWorld(gl.start[0], gl.start[1]);
      const [x1, z1] = toWorld(gl.end[0], gl.end[1]);
      const w = Math.max(0.012, Math.max(0.16, gl.width) * s);
      const o = nLines * 7;
      lineBuf[o] = x0;
      lineBuf[o + 1] = z0;
      lineBuf[o + 2] = x1;
      lineBuf[o + 3] = z1;
      lineBuf[o + 4] = w;
      lineBuf[o + 5] = yc;
      lineBuf[o + 6] = bucket;
      nLines++;
    }
    arena.batchLines(lineBuf, nLines, Math.max(0.006, 0.028 * s), detail.traceCap);
  }

  for (const gt of layout.graphicTexts ?? []) {
    if (!gt.text.trim()) continue;
    const isMask = gt.layer === "F.Mask" || gt.layer === "B.Mask";
    const isBottom = gt.layer === "B.Mask" || gt.layer === "B.SilkS";
    const bucket = isMask ? PcbBucket.GoldPad : PcbBucket.Silkscreen;
    const y = isBottom
      ? isMask
        ? botY - maskPolyThick * 0.6
        : botY - maskPolyThick * 1.45
      : isMask
        ? topY + maskPolyThick * 0.6
        : topY + maskPolyThick * 1.45;
    const [tx, tz] = toWorld(gt.at[0], gt.at[1]);
    const charH = clamp(gt.charHeightMm * s, 0.05, 1.2);
    const strokeW = clamp(gt.strokeWidthMm * s, 0.008, charH * 0.25);
    arena.addVectorText(bucket, gt.text, tx, y, tz, charH, strokeW, -((gt.rotation ?? 0) * Math.PI) / 180, {
      mirrored: gt.mirrored ?? isBottom,
      justify: gt.justify ?? "center",
    });
  }

  // 3. Filled Copper Zones, Linear Traces & Curved Trace Arcs
  const zoneThick = Math.max(0.003, 0.014 * s);
  const isPureGerber = options?.sourceFormat === "Gerber RS-274X" || layout.netlist.components.length === 0;
  for (const zone of layout.zones ?? []) {
    const polys =
      zone.filledPolygons && zone.filledPolygons.length > 0
        ? zone.filledPolygons
        : isPureGerber && zone.vertices.length >= 3
          ? [zone.vertices]
          : [];
    if (polys.length === 0) continue;
    const isBottom = isBottomLayer(zone.layer);
    const bucket = isBottom ? PcbBucket.BotTrace : PcbBucket.TopTrace;
    for (const poly of polys) {
      if (poly.length < 3) continue;
      const ptsXz = poly.map(([x, y]): [number, number] => toWorld(x, y));
      if (isBottom) {
        arena.extrudePolygon3d(bucket, ptsXz, undefined, [0, botY - zoneThick, 0], zoneThick, IDENTITY_QUAT, {
          walls: false,
          bottom: true,
          top: false,
        });
      } else {
        arena.extrudePolygon3d(bucket, ptsXz, undefined, [0, topY, 0], zoneThick, IDENTITY_QUAT, {
          walls: false,
          bottom: false,
          top: true,
        });
      }
    }
  }

  const netHeatmap = options?.netHeatmap;
  const hasHeatmap = Boolean(netHeatmap && Object.keys(netHeatmap).length > 0);
  const HEAT_BINS = 16;
  const getNetHeatBin = (net: string | undefined): number | undefined => {
    if (!hasHeatmap || !net || !netHeatmap) return undefined;
    const raw = netHeatmap[net];
    if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
    return Math.round(clamp(raw, 0, 1) * HEAT_BINS);
  };
  const heatmapTracesByBin = new Map<number, { segs: number[]; nets: Set<string> }>();
  const heatmapViasByBin = new Map<number, { vias: number[]; nets: Set<string> }>();

  const arcs = layout.arcs ?? [];
  const arcSegs = Math.max(6, Math.round(detail.traceCap * 0.8));
  const maxTraceSlots = layout.traces.length + arcs.length * arcSegs;
  if (maxTraceSlots > 0) {
    const topBuf = new Float32Array(maxTraceSlots * 6);
    const botBuf = new Float32Array(maxTraceSlots * 6);
    let topN = 0;
    let botN = 0;
    const topTraceY = topY + copperThick * 0.55;
    const botTraceY = botY - copperThick * 0.55;

    const pushSeg = (x0: number, z0: number, x1: number, z1: number, w: number, bottom: boolean, net?: string) => {
      const heatBin = getNetHeatBin(net);
      if (heatBin !== undefined) {
        let entry = heatmapTracesByBin.get(heatBin);
        if (!entry) {
          entry = { segs: [], nets: new Set<string>() };
          heatmapTracesByBin.set(heatBin, entry);
        }
        if (net) entry.nets.add(net);
        entry.segs.push(x0, z0, x1, z1, w, bottom ? botTraceY : topTraceY);
        return;
      }
      const buf = bottom ? botBuf : topBuf;
      const idx = (bottom ? botN++ : topN++) * 6;
      buf[idx] = x0;
      buf[idx + 1] = z0;
      buf[idx + 2] = x1;
      buf[idx + 3] = z1;
      buf[idx + 4] = w;
      buf[idx + 5] = bottom ? botTraceY : topTraceY;
    };

    for (const seg of layout.traces) {
      const [x0, z0] = toWorld(seg.start[0], seg.start[1]);
      const [x1, z1] = toWorld(seg.end[0], seg.end[1]);
      pushSeg(x0, z0, x1, z1, Math.max(0.014, seg.width * s), isBottomLayer(seg.layer), seg.net);
    }

    for (const arc of arcs) {
      const [x0, z0] = toWorld(arc.start[0], arc.start[1]);
      const [xm, zm] = toWorld(arc.mid[0], arc.mid[1]);
      const [x1, z1] = toWorld(arc.end[0], arc.end[1]);
      const cx = 2 * xm - 0.5 * (x0 + x1);
      const cz = 2 * zm - 0.5 * (z0 + z1);
      const w = Math.max(0.014, arc.width * s);
      const bottom = isBottomLayer(arc.layer);
      for (let i = 0; i < arcSegs; i++) {
        const t0 = i / arcSegs;
        const t1 = (i + 1) / arcSegs;
        const px0 = (1 - t0) * (1 - t0) * x0 + 2 * (1 - t0) * t0 * cx + t0 * t0 * x1;
        const pz0 = (1 - t0) * (1 - t0) * z0 + 2 * (1 - t0) * t0 * cz + t0 * t0 * z1;
        const px1 = (1 - t1) * (1 - t1) * x0 + 2 * (1 - t1) * t1 * cx + t1 * t1 * x1;
        const pz1 = (1 - t1) * (1 - t1) * z0 + 2 * (1 - t1) * t1 * cz + t1 * t1 * z1;
        pushSeg(px0, pz0, px1, pz1, w, bottom, arc.net);
      }
    }

    arena.batchTraces(PcbBucket.TopTrace, topBuf, topN, copperThick, true, detail.traceCap);
    arena.batchTraces(PcbBucket.BotTrace, botBuf, botN, copperThick, true, detail.traceCap);
  }

  // 4. Batched Pads & Vias in Linear Memory
  const padThick = Math.max(0.012, 0.055 * s);
  const padsByComp = new Map<string, PadDefinition[]>();
  if (layout.pads.length > 0) {
    const padBuf = new Float32Array(layout.pads.length * 10);
    for (let i = 0; i < layout.pads.length; i++) {
      const pad = layout.pads[i]!;
      if (pad.component) {
        let arr = padsByComp.get(pad.component);
        if (!arr) {
          arr = [];
          padsByComp.set(pad.component, arr);
        }
        arr.push(pad);
      }
      const [px, pz] = toWorld(pad.center[0], pad.center[1]);
      const pw = Math.max(0.025, pad.width * s);
      const ph = Math.max(0.025, pad.height * s);
      const isThru = pad.drill > 0;
      const isMounting = pad.width >= 3.2 && pad.drill >= 2.0;
      const rPad = Math.max(pw, ph) * 0.5;
      const coneH = isThru && !isMounting ? Math.min(1.1 * s, rPad * 0.95) : 0;
      const o = i * 10;
      padBuf[o] = px;
      padBuf[o + 1] = pz;
      padBuf[o + 2] = pw;
      padBuf[o + 3] = ph;
      padBuf[o + 4] = pad.drill > 0 ? Math.max(0.01, pad.drill * 0.45 * s) : 0;
      padBuf[o + 5] = -((pad.rotation ?? 0) * Math.PI) / 180;
      padBuf[o + 6] = padShapeCode(pad.shape);
      padBuf[o + 7] = isThru ? 1 : 0;
      padBuf[o + 8] = isBottomLayer(pad.layer) ? -1 : 1;
      padBuf[o + 9] = coneH;
    }
    arena.batchPads(
      PcbBucket.GoldPad,
      PcbBucket.IcBody,
      PcbBucket.SilverMetal,
      padBuf,
      layout.pads.length,
      botY,
      topY,
      padThick,
      detail.pad,
      detail.viaOuter,
      detail.fillet,
    );
  }

  if (layout.vias.length > 0) {
    const viaBuf = new Float32Array(layout.vias.length * 4);
    let normalViaN = 0;
    for (let i = 0; i < layout.vias.length; i++) {
      const via = layout.vias[i]!;
      const [vx, vz] = toWorld(via.center[0], via.center[1]);
      const outerR = Math.max(0.018, (via.drill * 0.5 + via.annularRing) * s);
      const drillR = Math.max(0.008, via.drill * 0.36 * s);
      const heatBin = getNetHeatBin(via.net);
      if (heatBin !== undefined) {
        let entry = heatmapViasByBin.get(heatBin);
        if (!entry) {
          entry = { vias: [], nets: new Set<string>() };
          heatmapViasByBin.set(heatBin, entry);
        }
        if (via.net) entry.nets.add(via.net);
        entry.vias.push(vx, vz, outerR, drillR);
        continue;
      }
      const o = normalViaN++ * 4;
      viaBuf[o] = vx;
      viaBuf[o + 1] = vz;
      viaBuf[o + 2] = outerR;
      viaBuf[o + 3] = drillR;
    }
    if (normalViaN > 0) {
      arena.batchVias(
        PcbBucket.GoldPad,
        PcbBucket.IcBody,
        viaBuf,
        normalViaN,
        botY,
        topY,
        padThick,
        detail.viaOuter,
        detail.viaDrill,
      );
    }
  }

  // 5. Generic Top & Bottom Populated 3D Component Synthesis (External .wrl/.obj/.step or SE(3) Procedural)
  const allCenters: PlacedCenterMm[] = [];
  for (const comp of layout.netlist.components) {
    if (comp.placement) allCenters.push({ name: comp.name, x: comp.placement.x, y: comp.placement.y });
  }

  const externalBuckets = new Map<string, ExternalMeshBucket>();
  const landmarks: StructuralLandmark[] = [];
  for (const comp of layout.netlist.components) {
    const pl = comp.placement;
    if (!pl) continue;
    const bom = layout.bom?.[comp.name];
    if (bom?.dnp) continue;
    const fpRaw = bom?.footprint || pl.footprint || "";
    const modelPathsStr = (bom?.models3d ?? []).map((m) => m.path).join(" ");
    const fp = `${fpRaw} ${modelPathsStr}`.toUpperCase();
    const valStr = (bom?.value ?? "").trim();
    const compPads = padsByComp.get(comp.name) ?? [];
    const [wx, wz] = toWorld(pl.x, pl.y);
    const isBottom = isBottomLayer(pl.layer);
    const surfY = isBottom ? botY : topY;

    // 5a. If an external .wrl / .obj / .step model asset matches (model ...), render its exact triangles!
    let loadedExternal = false;
    if (options?.modelAssets && bom?.models3d && bom.models3d.length > 0) {
      let extMaxH = 0;
      let extSpan = 0;
      for (const mSpec of bom.models3d) {
        const asset = resolveModelAssetText(mSpec.path, options.modelAssets);
        if (!asset) continue;
        const shapes =
          asset.ext === "step"
            ? parseStepAsWrlShapes(asset.text)
            : asset.ext === "wrl"
              ? parseKiCadWrlShapes(asset.text)
              : parseObjAsWrlShapes(asset.text);
        if (shapes.length === 0) continue;
        const info = appendExternalModelShapes(
          shapes,
          mSpec,
          pl.x,
          pl.y,
          pl.angle ?? 0,
          isBottom,
          surfY,
          s,
          bounds,
          externalBuckets,
        );
        extMaxH = Math.max(extMaxH, info.maxHWorld);
        extSpan = Math.max(extSpan, info.spanWorld);
        loadedExternal = true;
      }
      if (loadedExternal) {
        const areaMm2 = Math.max(4, (extSpan / s) ** 2);
        landmarks.push({
          ref: comp.name.trim(),
          label: valStr ? `${comp.name.trim()} (${valStr})` : comp.name.trim(),
          category: "io",
          worldPos: [wx, surfY + (isBottom ? -1 : 1) * extMaxH * 0.5, wz],
          span: extSpan,
          prominence: areaMm2 * 1.4,
        });
        continue;
      }
    }

    let padMinX = Infinity;
    let padMaxX = -Infinity;
    let padMinZ = Infinity;
    let padMaxZ = -Infinity;
    for (const p of compPads) {
      const [px, pz] = toWorld(p.center[0], p.center[1]);
      if (px < padMinX) padMinX = px;
      if (px > padMaxX) padMaxX = px;
      if (pz < padMinZ) padMinZ = pz;
      if (pz > padMaxZ) padMaxZ = pz;
    }
    const cx = compPads.length > 0 ? (padMinX + padMaxX) * 0.5 : wx;
    const cz = compPads.length > 0 ? (padMinZ + padMaxZ) * 0.5 : wz;

    const lm = synthesizeComponent({
      arena,
      detail,
      s,
      topY,
      botY,
      bounds,
      toWorld,
      ref: comp.name.trim(),
      refPrefix:
        comp.name
          .trim()
          .match(/^[A-Za-z]+/)?.[0]
          ?.toUpperCase() ?? "",
      valStr,
      valUpper: valStr.toUpperCase(),
      fp,
      pinCount: Math.max(comp.pins.length, compPads.length),
      hasThru: compPads.some((p) => p.drill > 0),
      isBottom,
      side: isBottom ? -1 : 1,
      surfY,
      wx,
      wz,
      cx,
      cz,
      rotDeg: pl.angle ?? 0,
      fpRotRad: -((pl.angle ?? 0) * Math.PI) / 180,
      pads: compPads,
      padMinX,
      padMaxX,
      padMinZ,
      padMaxZ,
      padSpanX: compPads.length > 0 ? padMaxX - padMinX : 0,
      padSpanZ: compPads.length > 0 ? padMaxZ - padMinZ : 0,
      bodySizeMm: bom?.bodySizeMm,
      fabPolygon: bom?.fabPolygon,
      dims: parseFootprintDims(fp, bom?.models3d?.[0]?.scale),
      allCenters,
    });
    if (lm) landmarks.push(lm);
  }

  // 6. Export Batched Linear-Memory PBR Components
  const maskColor = SOLDERMASK_COLORS[options?.solderMaskColor ?? "green"];
  const topTraceColor: [number, number, number, number] = [
    Math.min(1, maskColor[0] * 1.48 + 0.04),
    Math.min(1, maskColor[1] * 1.42 + 0.08),
    Math.min(1, maskColor[2] * 1.05 + 0.01),
    1.0,
  ];
  const botTraceColor: [number, number, number, number] = [
    Math.min(1, maskColor[0] * 1.32 + 0.03),
    Math.min(1, maskColor[1] * 1.28 + 0.06),
    Math.min(1, maskColor[2] * 1.02 + 0.01),
    1.0,
  ];

  const components: PcbCadComponent[] = [];
  const pushComp = (comp: PcbCadComponent | null) => {
    if (comp) components.push(comp);
  };

  pushComp(arena.toComponent(PcbBucket.Substrate, "PCB_Substrate_FR4", maskColor, { metallic: 0.06, roughness: 0.24 }));
  pushComp(
    arena.toComponent(PcbBucket.CoreEdge, "PCB_Core_Fiberglass", [0.68, 0.59, 0.38, 1.0], {
      metallic: 0.04,
      roughness: 0.68,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.TopTrace, "Copper_Traces_Top", topTraceColor, { metallic: 0.06, roughness: 0.26 }),
  );
  pushComp(
    arena.toComponent(PcbBucket.BotTrace, "Copper_Traces_Bottom", botTraceColor, { metallic: 0.06, roughness: 0.26 }),
  );
  pushComp(
    arena.toComponent(PcbBucket.GoldPad, "ENIG_Gold_Pads_And_Fingers", [0.91, 0.74, 0.22, 1.0], {
      metallic: 0.94,
      roughness: 0.17,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.SilverMetal, "Tinned_Leads_And_Vias", [0.84, 0.87, 0.9, 1.0], {
      metallic: 0.92,
      roughness: 0.18,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.IcBody, "DIP_And_IC_Packages", [0.12, 0.13, 0.15, 1.0], {
      metallic: 0.06,
      roughness: 0.48,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.Silkscreen, "Silkscreen_And_IC_Markings", [0.95, 0.96, 0.97, 1.0], {
      metallic: 0.02,
      roughness: 0.7,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.Shield, "RF_Shield_Enclosure", [0.78, 0.81, 0.85, 1.0], {
      metallic: 0.88,
      roughness: 0.24,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.Heatsink, "Aluminum_Heatsink", [0.22, 0.25, 0.3, 1.0], {
      metallic: 0.82,
      roughness: 0.3,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.CapAxialBlue, "Electrolytic_Axial_Blue", [0.17, 0.5, 0.9, 1.0], {
      metallic: 0.28,
      roughness: 0.24,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.CapRadialBlue, "Electrolytic_Radial_Blue", [0.11, 0.34, 0.76, 1.0], {
      metallic: 0.32,
      roughness: 0.24,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.CeramicOrange, "Ceramic_Radial_Capacitors", [0.86, 0.4, 0.16, 1.0], {
      metallic: 0.06,
      roughness: 0.34,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.FilmYellow, "Film_Yellow_Components", [0.9, 0.72, 0.14, 1.0], {
      metallic: 0.06,
      roughness: 0.38,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.FilmRed, "Film_Red_Box_Capacitors", [0.79, 0.16, 0.16, 1.0], {
      metallic: 0.06,
      roughness: 0.35,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.ResistorTan, "Axial_Resistors_And_Passives", [0.88, 0.75, 0.58, 1.0], {
      metallic: 0.05,
      roughness: 0.46,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.BandBrown, "Resistor_Bands_Brown", [0.38, 0.18, 0.08, 1.0], {
      metallic: 0.05,
      roughness: 0.46,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.BandRed, "Resistor_Bands_Red", [0.78, 0.14, 0.14, 1.0], {
      metallic: 0.05,
      roughness: 0.46,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.BandOrange, "Resistor_Bands_Orange", [0.9, 0.45, 0.1, 1.0], {
      metallic: 0.05,
      roughness: 0.46,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.BandGreen, "Resistor_Bands_Green", [0.12, 0.58, 0.24, 1.0], {
      metallic: 0.05,
      roughness: 0.46,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.ConnectorHousing, "Connectors_And_Sockets", [0.15, 0.17, 0.2, 1.0], {
      metallic: 0.06,
      roughness: 0.56,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.LedGreen, "LED_Indicator_Green", [0.18, 0.82, 0.28, 1.0], {
      metallic: 0.05,
      roughness: 0.16,
    }),
  );
  pushComp(
    arena.toComponent(PcbBucket.LedRed, "LED_Indicator_Red", [0.88, 0.16, 0.16, 1.0], {
      metallic: 0.05,
      roughness: 0.16,
    }),
  );

  for (const [key, extB] of externalBuckets) {
    if (extB.indices.length === 0) continue;
    const name = `External_CAD_Model_${key}`;
    components.push({
      name,
      cad: { uri: `procedural://pcb/${name}` },
      proceduralMesh: {
        vertices: new Float32Array(extB.vertices),
        normals: new Float32Array(extB.normals),
        indices: new Uint32Array(extB.indices),
        color: extB.color,
        metallic: 0.22,
        roughness: 0.38,
      },
    });
  }

  // 6b. Thermal / IR-Drop Heatmap Trace & Via Overlay Bins
  if (heatmapTracesByBin.size > 0 || heatmapViasByBin.size > 0) {
    const allBins = Array.from(new Set([...heatmapTracesByBin.keys(), ...heatmapViasByBin.keys()])).sort(
      (a, b) => a - b,
    );
    const heatCopperThick = copperThick * 1.35;
    for (const bin of allBins) {
      arena.reset();
      const traceEntry = heatmapTracesByBin.get(bin);
      const viaEntry = heatmapViasByBin.get(bin);
      if (traceEntry && traceEntry.segs.length > 0) {
        const segBuf = new Float32Array(traceEntry.segs);
        arena.batchTraces(
          PcbBucket.TopTrace,
          segBuf,
          traceEntry.segs.length / 6,
          heatCopperThick,
          true,
          detail.traceCap,
        );
      }
      if (viaEntry && viaEntry.vias.length > 0) {
        const viaF32 = new Float32Array(viaEntry.vias);
        arena.batchVias(
          PcbBucket.TopTrace,
          PcbBucket.IcBody,
          viaF32,
          viaEntry.vias.length / 4,
          botY,
          topY,
          padThick * 1.15,
          detail.viaOuter,
          detail.viaDrill,
        );
      }
      const heatNorm = bin / HEAT_BINS;
      const heatColor = sampleThermalRampColor(heatNorm);
      const binNets = new Set<string>([...(traceEntry ? traceEntry.nets : []), ...(viaEntry ? viaEntry.nets : [])]);
      const heatLabel =
        binNets.size === 1
          ? `Thermal_IR_${Array.from(binNets)[0]!.replace(/[^A-Za-z0-9_]/g, "_")}`
          : `Thermal_IR_Band_${String(Math.round(heatNorm * 100)).padStart(3, "0")}pct`;
      pushComp(arena.toComponent(PcbBucket.TopTrace, heatLabel, heatColor, { metallic: 0.12, roughness: 0.24 }));
      pushComp(
        arena.toComponent(PcbBucket.IcBody, `Thermal_IR_Via_Holes_${bin}`, [0.12, 0.13, 0.15, 1.0], {
          metallic: 0.06,
          roughness: 0.48,
        }),
      );
    }
  }

  // 7. Generic Structural CameraTour & Spatially Separated Callouts
  landmarks.sort((a, b) => b.prominence - a.prominence);
  const diag = Math.hypot(boardW, boardL);
  const focusCenter = landmarks[0]?.worldPos ?? [0, 0, 0];

  const stops: PcbCameraTourStop[] = [
    {
      id: "hero-3quarter",
      label: "Studio 3/4 Macro Hero View",
      subtitle: `${bounds.width.toFixed(0)} × ${bounds.height.toFixed(0)} mm · ${layout.netlist.components.length} parts · ${layout.traces.length} traces`,
      position: [focusCenter[0] * 0.4 + diag * 0.42, diag * 0.15, focusCenter[2] * 0.4 + diag * 0.34],
      target: [focusCenter[0] * 0.45, 0.1, focusCenter[2] * 0.45],
      durationSec: 2.8,
      holdSec: 2.0,
      easing: "smooth",
      highlightComponent: "PCB_Substrate_FR4",
    },
  ];

  const stopHighlight: Record<LandmarkCategory, string> = {
    primary_ic: "DIP_And_IC_Packages",
    secondary_ic: "DIP_And_IC_Packages",
    power: "Electrolytic_Axial_Blue",
    io: "RF_Shield_Enclosure",
    timing: "Tinned_Leads_And_Vias",
    passive: "Axial_Resistors_And_Passives",
  };
  const stopSubtitle: Record<LandmarkCategory, string> = {
    primary_ic: "Primary logic IC & fanout routing",
    secondary_ic: "System controller / peripheral package",
    power: "Power conversion & bulk decoupling stage",
    io: "External I/O interface & shielding",
    timing: "Precision clock oscillator & tank circuit",
    passive: "Signal conditioning passives",
  };

  const pickedForTour: StructuralLandmark[] = [];
  const usedCats = new Set<LandmarkCategory>();
  for (const lm of landmarks) {
    if (!usedCats.has(lm.category)) {
      usedCats.add(lm.category);
      pickedForTour.push(lm);
      if (pickedForTour.length >= 4) break;
    }
  }
  for (const lm of landmarks) {
    if (pickedForTour.length >= 4) break;
    if (!pickedForTour.includes(lm)) pickedForTour.push(lm);
  }

  for (const lm of pickedForTour) {
    const camDist = Math.max(2.6, Math.min(diag * 0.42, lm.span * 2.2 + 2.4));
    const dx = lm.worldPos[0] >= 0 ? 0.55 : -0.55;
    const dz = lm.worldPos[2] >= 0 ? 0.72 : -0.72;
    stops.push({
      id: `focus-${lm.ref.toLowerCase()}`,
      label: lm.label,
      subtitle: stopSubtitle[lm.category],
      position: [lm.worldPos[0] + dx * camDist, Math.max(1.3, camDist * 0.48), lm.worldPos[2] + dz * camDist],
      target: lm.worldPos,
      durationSec: 2.4,
      holdSec: 1.5,
      easing: "smooth",
      highlightComponent: stopHighlight[lm.category],
    });
  }

  stops.push({
    id: "board-overview",
    label: "Full PCBA Studio Overview",
    subtitle: `${layout.vias.length} vias · ${layout.pads.length} pads · ${layout.netlist.nets.length} nets`,
    position: [boardW * 0.08, diag * 0.62, boardL * 0.72],
    target: [0, 0, 0],
    durationSec: 2.6,
    holdSec: 2.0,
    easing: "smooth",
  });

  const tour: PcbCameraTour = {
    id: "pcb-3d-tour",
    title: options?.title ?? "3D PCBA & Routing Tour",
    sourceFormat: options?.sourceFormat ?? "KiCad PCB",
    stops,
    loop: true,
  };

  const calloutAccents: Record<LandmarkCategory, string> = {
    primary_ic: "#2563eb",
    secondary_ic: "#7c3aed",
    power: "#d97706",
    io: "#059669",
    timing: "#0284c7",
    passive: "#475569",
  };
  const selectedCallouts: StructuralLandmark[] = [];
  const minSep = diag * 0.14;
  for (const lm of landmarks) {
    if (
      selectedCallouts.some(
        (sLm) => Math.hypot(sLm.worldPos[0] - lm.worldPos[0], sLm.worldPos[2] - lm.worldPos[2]) < minSep,
      )
    ) {
      continue;
    }
    selectedCallouts.push(lm);
    if (selectedCallouts.length >= 4) break;
  }
  for (const lm of landmarks) {
    if (selectedCallouts.length >= Math.min(4, landmarks.length)) break;
    if (!selectedCallouts.includes(lm)) selectedCallouts.push(lm);
  }

  const callouts: PcbCalloutPin3D[] = selectedCallouts.map((lm, idx) => {
    const cleanLabel = lm.label.includes("(")
      ? lm.label.slice(lm.label.indexOf("(") + 1, lm.label.lastIndexOf(")")).replace(/_/g, " ")
      : lm.label;
    return {
      id: `pcb-callout-${lm.ref}`,
      code: lm.ref,
      label: cleanLabel,
      anchor: lm.worldPos,
      labelOffset: [idx % 2 === 0 ? -0.25 : 0.25, 1.35 + (idx % 2) * 0.35, 0],
      accentColor: calloutAccents[lm.category],
    };
  });

  return {
    components,
    tour,
    callouts,
    stats: {
      boardWidthMm: Number(bounds.width.toFixed(2)),
      boardHeightMm: Number(bounds.height.toFixed(2)),
      componentCount: layout.netlist.components.length,
      traceCount: layout.traces.length,
      padCount: layout.pads.length,
      viaCount: layout.vias.length,
      scale: s,
    },
  };
}

// ── Gerber 2D Artwork → 3D Copper Stackup Scene Builder ──────────────────────

export interface GerberSceneInput {
  strokes: Array<{ start: { x: number; y: number }; end: { x: number; y: number }; widthMm: number }>;
  flashes: Array<{ center: { x: number; y: number }; widthMm: number; heightMm: number; shape: string }>;
  regions: Array<{ points: Array<{ x: number; y: number }> }>;
  bbox?: { minX: number; minY: number; maxX: number; maxY: number } | null | undefined;
}

export function buildGerber3dScene(
  geom: GerberSceneInput,
  options?: Pick<Pcb3dSceneOptions, "targetSpanUnits" | "title" | "solderMaskColor" | "detailLevel" | "netHeatmap">,
): Pcb3dSceneResult {
  let minX = geom.bbox?.minX ?? Infinity;
  let maxX = geom.bbox?.maxX ?? -Infinity;
  let minY = geom.bbox?.minY ?? Infinity;
  let maxY = geom.bbox?.maxY ?? -Infinity;

  if (!Number.isFinite(minX)) {
    for (const st of geom.strokes) {
      minX = Math.min(minX, st.start.x, st.end.x);
      maxX = Math.max(maxX, st.start.x, st.end.x);
      minY = Math.min(minY, st.start.y, st.end.y);
      maxY = Math.max(maxY, st.start.y, st.end.y);
    }
    for (const fl of geom.flashes) {
      minX = Math.min(minX, fl.center.x - fl.widthMm);
      maxX = Math.max(maxX, fl.center.x + fl.widthMm);
      minY = Math.min(minY, fl.center.y - fl.heightMm);
      maxY = Math.max(maxY, fl.center.y + fl.heightMm);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 100;
    minY = 0;
    maxY = 60;
  }

  const padMargin = Math.max(3, Math.max(maxX - minX, maxY - minY) * 0.06);
  const outline: BoardOutline = {
    vertices: [
      [minX - padMargin, minY - padMargin],
      [maxX + padMargin, minY - padMargin],
      [maxX + padMargin, maxY + padMargin],
      [minX - padMargin, maxY + padMargin],
    ],
  };

  const traces: TraceSegment[] = geom.strokes.map((st, idx) => ({
    start: [st.start.x, st.start.y],
    end: [st.end.x, st.end.y],
    width: Math.max(0.15, st.widthMm),
    layer: "TopCopper",
    net: `GBR_NET_${idx}`,
  }));

  const pads: PadDefinition[] = geom.flashes.map((fl, idx) => ({
    center: [fl.center.x, fl.center.y],
    shape: fl.shape === "R" ? "rect" : fl.shape === "O" ? "oval" : "circle",
    width: Math.max(0.3, fl.widthMm),
    height: Math.max(0.3, fl.heightMm),
    drill: fl.shape === "C" && fl.widthMm >= 1.2 ? fl.widthMm * 0.55 : 0,
    layer: "TopCopper",
    net: `GBR_PAD_${idx}`,
    component: "GERBER",
  }));

  const vias: ViaDefinition[] = [];
  const zones = geom.regions
    .filter((r) => r.points.length >= 3)
    .map((r, idx) => ({
      net: `GBR_ZONE_${idx}`,
      layer: "TopCopper",
      vertices: r.points.map((p): [number, number] => [p.x, p.y]),
    }));

  const layout: PCBLayout = {
    traces,
    pads,
    vias,
    outline,
    zones,
    netlist: { nets: [], components: [], totalPins: 0, totalConnections: 0 },
  };

  const scene = buildPcb3dScene(layout, {
    targetSpanUnits: options?.targetSpanUnits ?? 22,
    title: options?.title ?? "Gerber RS-274X 3D Copper Stackup",
    sourceFormat: "Gerber RS-274X",
    solderMaskColor: options?.solderMaskColor ?? "green",
    detailLevel: options?.detailLevel ?? "high",
    netHeatmap: options?.netHeatmap,
  });

  if (scene.tour && scene.tour.stops.length >= 1) {
    scene.tour.stops.splice(1, 0, {
      id: "gerber-copper-closeup",
      label: "Copper Trace & Pad Relief",
      subtitle: `${traces.length} photoplotter strokes · ${pads.length} flashed pads`,
      position: [2.4, 3.8, 5.8],
      target: [0, 0.15, 0],
      durationSec: 2.6,
      holdSec: 1.5,
      easing: "smooth",
      highlightComponent: "ENIG_Gold_Pads_And_Fingers",
    });
  }

  return scene;
}

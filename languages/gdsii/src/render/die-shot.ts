// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Photorealistic Optical Chip Die-Shot Renderer for `@modelscript/gdsii`.
 *
 * Streams hierarchical GDSII structures (`BOUNDARY`, `PATH`, `SREF`, `AREF`)
 * directly into multi-channel fractional coverage, surface-height, and
 * anisotropic grating buffers, then applies thin-film interference,
 * micro-bevel normal shading, local ambient occlusion, and ACES filmic tone
 * mapping to produce microscope-grade die photographs.
 */

import { expandPathToPolygon, inferTopStructure, mergeBBox, type GdsiiBBox } from "../cad/index.js";
import type { GdsiiLibrary, GdsiiPoint, GdsiiStrans, GdsiiStructure } from "../types.js";
import { encodeRgbaToPng, rgbaToPngDataUrl } from "./png.js";

export type GdsiiDieStyle = "optical-microscope" | "iridescent" | "darkfield" | "sem" | "vintage-nmos";

export interface GdsiiOpticalLayerMaterial {
  layer: number;
  name: string;
  /** Bottom Z elevation in micrometers. */
  zMinUm: number;
  /** Layer thickness in micrometers. */
  thicknessUm: number;
  /** Base linear RGB reflectance [0..1, 0..1, 0..1]. */
  baseRgb: [number, number, number];
  /** Effective dielectric/passivation optical thickness in nm for thin-film interference. */
  oxideThicknessNm: number;
  /** Metallic factor [0..1]. */
  metallic: number;
  /** Surface roughness [0.05..1]. */
  roughness: number;
  /** Layer optical opacity [0..1]. */
  opacity: number;
  /** Diffraction grating strength [0..1] for dense routing/arrays. */
  diffractionStrength: number;
}

export interface GdsiiDieRenderOptions {
  /** Top structure name to render. Defaults to inferred root structure. */
  topStructure?: string | undefined;
  /** Maximum hierarchy recursion depth (default: 64). */
  maxDepth?: number | undefined;
  /** Output image width in pixels (default: 1024). */
  width?: number | undefined;
  /** Output image height in pixels (default: 1024). */
  height?: number | undefined;
  /** Viewport margin fraction around the die bounding box (default: 0.04). */
  paddingFrac?: number | undefined;
  /** Rendering / microscopy preset (default: "optical-microscope"). */
  style?: GdsiiDieStyle | undefined;
  /** Optional custom optical layer stack overrides. */
  layerMaterials?: GdsiiOpticalLayerMaterial[] | undefined;
  /** Micro-bevel normal relief strength (default: 1.0). */
  bevelStrength?: number | undefined;
  /** Thin-film interference & grating iridescence intensity (default: 1.0). */
  iridescence?: number | undefined;
  /** Draw subtle silicon die perimeter frame / scribe ring (default: true). */
  showDieFrame?: boolean | undefined;
  /** Optional background RGB [0..1, 0..1, 0..1]. */
  backgroundRgb?: [number, number, number] | undefined;
}

export interface GdsiiDieRenderResult {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  bboxUm: GdsiiBBox | null;
  topStructure: string;
  layersRendered: number[];
  polygonCount: number;
  subpixelPolygonCount: number;
  renderTimeMs: number;
}

/**
 * Optical CMOS process layer stack (layers 1..12) calibrated for brightfield
 * die photography with realistic thin-film oxide interference and metallic luster.
 */
export const DEFAULT_OPTICAL_CMOS_STACK: GdsiiOpticalLayerMaterial[] = [
  {
    layer: 1,
    name: "NWELL",
    zMinUm: -0.5,
    thicknessUm: 0.5,
    baseRgb: [0.07, 0.15, 0.42],
    oxideThicknessNm: 220,
    metallic: 0.25,
    roughness: 0.48,
    opacity: 0.42,
    diffractionStrength: 0.22,
  },
  {
    layer: 2,
    name: "ACTIVE",
    zMinUm: 0.0,
    thicknessUm: 0.16,
    baseRgb: [0.08, 0.48, 0.46],
    oxideThicknessNm: 145,
    metallic: 0.38,
    roughness: 0.38,
    opacity: 0.82,
    diffractionStrength: 0.35,
  },
  {
    layer: 3,
    name: "POLY",
    zMinUm: 0.16,
    thicknessUm: 0.22,
    baseRgb: [0.85, 0.26, 0.46],
    oxideThicknessNm: 315,
    metallic: 0.55,
    roughness: 0.34,
    opacity: 0.9,
    diffractionStrength: 0.65,
  },
  {
    layer: 4,
    name: "CONTACT",
    zMinUm: 0.16,
    thicknessUm: 0.44,
    baseRgb: [0.96, 0.84, 0.32],
    oxideThicknessNm: 410,
    metallic: 0.92,
    roughness: 0.22,
    opacity: 0.96,
    diffractionStrength: 0.35,
  },
  {
    layer: 5,
    name: "METAL1",
    zMinUm: 0.6,
    thicknessUm: 0.3,
    baseRgb: [0.24, 0.68, 0.95],
    oxideThicknessNm: 495,
    metallic: 0.88,
    roughness: 0.24,
    opacity: 0.92,
    diffractionStrength: 0.82,
  },
  {
    layer: 6,
    name: "VIA1",
    zMinUm: 0.9,
    thicknessUm: 0.3,
    baseRgb: [0.76, 0.52, 0.98],
    oxideThicknessNm: 575,
    metallic: 0.9,
    roughness: 0.22,
    opacity: 0.96,
    diffractionStrength: 0.32,
  },
  {
    layer: 7,
    name: "METAL2",
    zMinUm: 1.2,
    thicknessUm: 0.32,
    baseRgb: [0.68, 0.38, 0.96],
    oxideThicknessNm: 650,
    metallic: 0.88,
    roughness: 0.24,
    opacity: 0.92,
    diffractionStrength: 0.86,
  },
  {
    layer: 8,
    name: "VIA2",
    zMinUm: 1.52,
    thicknessUm: 0.3,
    baseRgb: [0.42, 0.92, 0.96],
    oxideThicknessNm: 740,
    metallic: 0.92,
    roughness: 0.2,
    opacity: 0.96,
    diffractionStrength: 0.3,
  },
  {
    layer: 9,
    name: "METAL3",
    zMinUm: 1.82,
    thicknessUm: 0.36,
    baseRgb: [0.22, 0.84, 0.62],
    oxideThicknessNm: 830,
    metallic: 0.9,
    roughness: 0.22,
    opacity: 0.93,
    diffractionStrength: 0.78,
  },
  {
    layer: 10,
    name: "VIA3",
    zMinUm: 2.18,
    thicknessUm: 0.32,
    baseRgb: [0.98, 0.76, 0.28],
    oxideThicknessNm: 910,
    metallic: 0.94,
    roughness: 0.18,
    opacity: 0.97,
    diffractionStrength: 0.28,
  },
  {
    layer: 11,
    name: "METAL4",
    zMinUm: 2.5,
    thicknessUm: 0.42,
    baseRgb: [0.92, 0.64, 0.26],
    oxideThicknessNm: 1020,
    metallic: 0.93,
    roughness: 0.2,
    opacity: 0.94,
    diffractionStrength: 0.65,
  },
  {
    layer: 12,
    name: "PAD",
    zMinUm: 2.92,
    thicknessUm: 0.65,
    baseRgb: [0.96, 0.9, 0.68],
    oxideThicknessNm: 1160,
    metallic: 0.97,
    roughness: 0.14,
    opacity: 0.98,
    diffractionStrength: 0.2,
  },
  // Native SkyWater SKY130A foundry physical silicon & metal layers (64..72)
  {
    layer: 64,
    name: "SKY130_NWELL",
    zMinUm: -0.45,
    thicknessUm: 0.45,
    baseRgb: [0.07, 0.16, 0.42],
    oxideThicknessNm: 220,
    metallic: 0.22,
    roughness: 0.5,
    opacity: 0.46,
    diffractionStrength: 0.18,
  },
  {
    layer: 65,
    name: "SKY130_DIFF",
    zMinUm: 0.0,
    thicknessUm: 0.16,
    baseRgb: [0.12, 0.56, 0.42],
    oxideThicknessNm: 150,
    metallic: 0.36,
    roughness: 0.38,
    opacity: 0.88,
    diffractionStrength: 0.3,
  },
  {
    layer: 66,
    name: "SKY130_POLY",
    zMinUm: 0.16,
    thicknessUm: 0.2,
    baseRgb: [0.86, 0.24, 0.46],
    oxideThicknessNm: 300,
    metallic: 0.54,
    roughness: 0.34,
    opacity: 0.92,
    diffractionStrength: 0.58,
  },
  {
    layer: 67,
    name: "SKY130_LI1",
    zMinUm: 0.36,
    thicknessUm: 0.22,
    baseRgb: [0.86, 0.68, 0.28],
    oxideThicknessNm: 410,
    metallic: 0.84,
    roughness: 0.26,
    opacity: 0.88,
    diffractionStrength: 0.52,
  },
  {
    layer: 68,
    name: "SKY130_MET1",
    zMinUm: 0.58,
    thicknessUm: 0.32,
    baseRgb: [0.22, 0.78, 0.92],
    oxideThicknessNm: 540,
    metallic: 0.9,
    roughness: 0.22,
    opacity: 0.88,
    diffractionStrength: 0.68,
  },
  {
    layer: 69,
    name: "SKY130_MET2",
    zMinUm: 1.0,
    thicknessUm: 0.36,
    baseRgb: [0.68, 0.46, 0.94],
    oxideThicknessNm: 680,
    metallic: 0.9,
    roughness: 0.22,
    opacity: 0.88,
    diffractionStrength: 0.68,
  },
  {
    layer: 70,
    name: "SKY130_MET3",
    zMinUm: 1.48,
    thicknessUm: 0.4,
    baseRgb: [0.22, 0.84, 0.62],
    oxideThicknessNm: 820,
    metallic: 0.9,
    roughness: 0.22,
    opacity: 0.88,
    diffractionStrength: 0.68,
  },
  {
    layer: 71,
    name: "SKY130_MET4",
    zMinUm: 2.0,
    thicknessUm: 0.44,
    baseRgb: [0.92, 0.64, 0.26],
    oxideThicknessNm: 980,
    metallic: 0.93,
    roughness: 0.2,
    opacity: 0.9,
    diffractionStrength: 0.62,
  },
  {
    layer: 72,
    name: "SKY130_MET5",
    zMinUm: 2.6,
    thicknessUm: 0.65,
    baseRgb: [0.96, 0.9, 0.68],
    oxideThicknessNm: 1140,
    metallic: 0.96,
    roughness: 0.14,
    opacity: 0.96,
    diffractionStrength: 0.22,
  },
];

/** Non-physical foundry marker / PR-boundary / implant-mask GDS layers (e.g. Sky130 prBoundary=236, areaid=81). */
const NON_PHYSICAL_FOUNDRY_MARKER_LAYERS = new Set<number>([78, 81, 83, 93, 94, 95, 122, 236]);

/**
 * 1970s depletion-load NMOS brightfield microscope stack (e.g. Visual6502 / MOS 6502):
 * deep charcoal substrate, vivid emerald-green diffusion, rich magenta-crimson polysilicon,
 * warm gold contacts & bond pads, and translucent cool-silver/blue metal so the underlying
 * transistor & PLA geometry shines cleanly through the routing layers.
 */
export const VINTAGE_NMOS_OPTICAL_STACK: GdsiiOpticalLayerMaterial[] = [
  {
    layer: 1,
    name: "NWELL",
    zMinUm: -0.5,
    thicknessUm: 0.5,
    baseRgb: [0.07, 0.12, 0.09],
    oxideThicknessNm: 180,
    metallic: 0.14,
    roughness: 0.55,
    opacity: 0.48,
    diffractionStrength: 0.06,
  },
  {
    layer: 2,
    name: "ACTIVE",
    zMinUm: 0.0,
    thicknessUm: 0.18,
    baseRgb: [0.16, 0.62, 0.36],
    oxideThicknessNm: 160,
    metallic: 0.34,
    roughness: 0.36,
    opacity: 0.92,
    diffractionStrength: 0.16,
  },
  {
    layer: 3,
    name: "POLY",
    zMinUm: 0.18,
    thicknessUm: 0.24,
    baseRgb: [0.82, 0.16, 0.44],
    oxideThicknessNm: 290,
    metallic: 0.48,
    roughness: 0.32,
    opacity: 0.94,
    diffractionStrength: 0.22,
  },
  {
    layer: 4,
    name: "CONTACT",
    zMinUm: 0.42,
    thicknessUm: 0.2,
    baseRgb: [0.92, 0.76, 0.28],
    oxideThicknessNm: 340,
    metallic: 0.75,
    roughness: 0.26,
    opacity: 0.98,
    diffractionStrength: 0.14,
  },
  {
    layer: 5,
    name: "METAL1",
    zMinUm: 0.62,
    thicknessUm: 0.32,
    baseRgb: [0.46, 0.74, 0.68],
    oxideThicknessNm: 480,
    metallic: 0.86,
    roughness: 0.24,
    opacity: 0.52,
    diffractionStrength: 0.18,
  },
  {
    layer: 6,
    name: "VIA1",
    zMinUm: 0.94,
    thicknessUm: 0.24,
    baseRgb: [0.78, 0.68, 0.38],
    oxideThicknessNm: 540,
    metallic: 0.85,
    roughness: 0.24,
    opacity: 0.82,
    diffractionStrength: 0.12,
  },
  {
    layer: 7,
    name: "METAL2",
    zMinUm: 1.18,
    thicknessUm: 0.34,
    baseRgb: [0.42, 0.58, 0.78],
    oxideThicknessNm: 620,
    metallic: 0.86,
    roughness: 0.24,
    opacity: 0.46,
    diffractionStrength: 0.18,
  },
  {
    layer: 8,
    name: "VIA2",
    zMinUm: 1.52,
    thicknessUm: 0.26,
    baseRgb: [0.76, 0.64, 0.42],
    oxideThicknessNm: 700,
    metallic: 0.85,
    roughness: 0.24,
    opacity: 0.8,
    diffractionStrength: 0.12,
  },
  {
    layer: 9,
    name: "METAL3",
    zMinUm: 1.78,
    thicknessUm: 0.36,
    baseRgb: [0.58, 0.46, 0.76],
    oxideThicknessNm: 780,
    metallic: 0.84,
    roughness: 0.25,
    opacity: 0.38,
    diffractionStrength: 0.16,
  },
  {
    layer: 10,
    name: "VIA3",
    zMinUm: 2.14,
    thicknessUm: 0.3,
    baseRgb: [0.8, 0.68, 0.36],
    oxideThicknessNm: 860,
    metallic: 0.88,
    roughness: 0.22,
    opacity: 0.85,
    diffractionStrength: 0.12,
  },
  {
    layer: 11,
    name: "METAL4",
    zMinUm: 2.44,
    thicknessUm: 0.4,
    baseRgb: [0.68, 0.58, 0.34],
    oxideThicknessNm: 960,
    metallic: 0.9,
    roughness: 0.22,
    opacity: 0.68,
    diffractionStrength: 0.15,
  },
  {
    layer: 12,
    name: "PAD",
    zMinUm: 2.84,
    thicknessUm: 0.65,
    baseRgb: [0.64, 0.54, 0.24],
    oxideThicknessNm: 1100,
    metallic: 0.92,
    roughness: 0.18,
    opacity: 0.98,
    diffractionStrength: 0.1,
  },
];

function hslToRgb(hDeg: number, s: number, l: number): [number, number, number] {
  const h = ((hDeg % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) {
    r1 = c;
    g1 = x;
  } else if (h < 120) {
    r1 = x;
    g1 = c;
  } else if (h < 180) {
    g1 = c;
    b1 = x;
  } else if (h < 240) {
    g1 = x;
    b1 = c;
  } else if (h < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  return [r1 + m, g1 + m, b1 + m];
}

/**
 * Resolves an optical layer material from a custom map or procedural foundry fallback.
 */
export function resolveOpticalLayerMaterial(
  layer: number,
  customMap?: ReadonlyMap<number, GdsiiOpticalLayerMaterial>,
): GdsiiOpticalLayerMaterial {
  const custom = customMap?.get(layer);
  if (custom) return custom;

  const builtIn = DEFAULT_OPTICAL_CMOS_STACK.find((m) => m.layer === layer);
  if (builtIn) return builtIn;

  // Deterministic procedural optical properties for arbitrary PDK layers (e.g. Sky130 / TSMC)
  const hue = (layer * 137.508 + 205) % 360;
  const sat = 0.62 + ((layer * 29) % 24) * 0.01;
  const light = 0.5 + ((layer * 17) % 18) * 0.01;
  const zSlot = ((layer % 16) + Math.floor(layer / 16) * 0.25) * 0.38;
  return {
    layer,
    name: `LAYER_${layer}`,
    zMinUm: zSlot,
    thicknessUm: 0.32 + (layer % 4) * 0.1,
    baseRgb: hslToRgb(hue, sat, light),
    oxideThicknessNm: 190 + ((layer * 73) % 920),
    metallic: 0.55 + (layer % 3) * 0.14,
    roughness: 0.22 + (layer % 5) * 0.04,
    opacity: 0.88,
    diffractionStrength: 0.55,
  };
}

interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

const IDENTITY_AFFINE: Affine2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

function makeSrefAffine(origin: GdsiiPoint, strans?: GdsiiStrans, mag = 1, angleDeg = 0): Affine2D {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const ry = strans?.reflectX ? -1 : 1;
  return {
    a: cos * mag,
    b: -sin * mag * ry,
    c: sin * mag,
    d: cos * mag * ry,
    tx: origin.x,
    ty: origin.y,
  };
}

function composeAffine(parent: Affine2D, child: Affine2D): Affine2D {
  return {
    a: parent.a * child.a + parent.b * child.c,
    b: parent.a * child.b + parent.b * child.d,
    c: parent.c * child.a + parent.d * child.c,
    d: parent.c * child.b + parent.d * child.d,
    tx: parent.a * child.tx + parent.b * child.ty + parent.tx,
    ty: parent.c * child.tx + parent.d * child.ty + parent.ty,
  };
}

function applyAffine(m: Affine2D, p: GdsiiPoint): GdsiiPoint {
  return {
    x: m.a * p.x + m.b * p.y + m.tx,
    y: m.c * p.x + m.d * p.y + m.ty,
  };
}

function transformBBox(m: Affine2D, bb: GdsiiBBox): GdsiiBBox {
  const x0 = m.a * bb.minX + m.b * bb.minY + m.tx;
  const y0 = m.c * bb.minX + m.d * bb.minY + m.ty;
  const x1 = m.a * bb.maxX + m.b * bb.minY + m.tx;
  const y1 = m.c * bb.maxX + m.d * bb.minY + m.ty;
  const x2 = m.a * bb.maxX + m.b * bb.maxY + m.tx;
  const y2 = m.c * bb.maxX + m.d * bb.maxY + m.ty;
  const x3 = m.a * bb.minX + m.b * bb.maxY + m.tx;
  const y3 = m.c * bb.minX + m.d * bb.maxY + m.ty;

  const minX = Math.min(x0, x1, x2, x3);
  const minY = Math.min(y0, y1, y2, y3);
  const maxX = Math.max(x0, x1, x2, x3);
  const maxY = Math.max(y0, y1, y2, y3);
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

function shoelaceArea(pts: readonly GdsiiPoint[]): number {
  if (pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return 0.5 * Math.abs(sum);
}

interface StructureSummary {
  bboxDb: GdsiiBBox | null;
  areaByLayerDb2: Map<number, number>;
}

function computeStructureSummaries(structMap: ReadonlyMap<string, GdsiiStructure>): Map<string, StructureSummary> {
  const cache = new Map<string, StructureSummary>();
  const visiting = new Set<string>();

  function summarize(name: string): StructureSummary {
    const existing = cache.get(name);
    if (existing) return existing;
    if (visiting.has(name)) {
      return { bboxDb: null, areaByLayerDb2: new Map() };
    }
    const struct = structMap.get(name);
    if (!struct) {
      return { bboxDb: null, areaByLayerDb2: new Map() };
    }

    visiting.add(name);
    let bboxDb: GdsiiBBox | null = null;
    const areaByLayerDb2 = new Map<number, number>();

    const addPointsBBox = (pts: readonly GdsiiPoint[]) => {
      if (pts.length === 0) return;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      bboxDb = mergeBBox(bboxDb, {
        minX,
        minY,
        maxX,
        maxY,
        width: maxX - minX,
        height: maxY - minY,
      });
    };

    for (const el of struct.elements) {
      if (el.kind === "boundary") {
        if (el.xy.length < 3) continue;
        addPointsBBox(el.xy);
        const area = shoelaceArea(el.xy);
        if (area > 0) {
          areaByLayerDb2.set(el.layer, (areaByLayerDb2.get(el.layer) ?? 0) + area);
        }
      } else if (el.kind === "path") {
        const w = Math.abs(el.width ?? 0);
        if (el.xy.length >= 2 && w > 0) {
          const ribbon = expandPathToPolygon(el.xy, w, el.pathtype ?? 0);
          addPointsBBox(ribbon);
          const area = shoelaceArea(ribbon);
          if (area > 0) {
            areaByLayerDb2.set(el.layer, (areaByLayerDb2.get(el.layer) ?? 0) + area);
          }
        }
      } else if (el.kind === "sref") {
        const child = summarize(el.sname);
        if (child.bboxDb) {
          const local = makeSrefAffine(el.xy, el.strans, el.mag ?? 1, el.angle ?? 0);
          bboxDb = mergeBBox(bboxDb, transformBBox(local, child.bboxDb));
          const scale = Math.abs(local.a * local.d - local.b * local.c);
          for (const [layer, area] of child.areaByLayerDb2) {
            areaByLayerDb2.set(layer, (areaByLayerDb2.get(layer) ?? 0) + area * scale);
          }
        }
      } else if (el.kind === "aref") {
        const cols = Math.max(0, Math.floor(el.columns));
        const rows = Math.max(0, Math.floor(el.rows));
        if (cols === 0 || rows === 0) continue;
        const child = summarize(el.sname);
        if (child.bboxDb) {
          const p0 = el.xy[0];
          const pCol = el.xy[1];
          const pRow = el.xy[2];
          const colStepX = (pCol.x - p0.x) / cols;
          const colStepY = (pCol.y - p0.y) / cols;
          const rowStepX = (pRow.x - p0.x) / rows;
          const rowStepY = (pRow.y - p0.y) / rows;

          const corners: [number, number][] = [
            [0, 0],
            [cols - 1, 0],
            [0, rows - 1],
            [cols - 1, rows - 1],
          ];
          for (const [c, r] of corners) {
            const origin: GdsiiPoint = {
              x: p0.x + c * colStepX + r * rowStepX,
              y: p0.y + c * colStepY + r * rowStepY,
            };
            const local = makeSrefAffine(origin, el.strans, el.mag ?? 1, el.angle ?? 0);
            bboxDb = mergeBBox(bboxDb, transformBBox(local, child.bboxDb));
          }
          const mag = el.mag ?? 1;
          const areaScale = mag * mag * cols * rows;
          for (const [layer, area] of child.areaByLayerDb2) {
            areaByLayerDb2.set(layer, (areaByLayerDb2.get(layer) ?? 0) + area * areaScale);
          }
        }
      }
    }

    visiting.delete(name);
    const result = { bboxDb, areaByLayerDb2 };
    cache.set(name, result);
    return result;
  }

  for (const name of structMap.keys()) {
    summarize(name);
  }
  return cache;
}

interface ViewportTransform {
  width: number;
  height: number;
  minXDb: number;
  maxYDb: number;
  scalePxPerDb: number;
  offsetX: number;
  offsetY: number;
}

function toScreenPoint(vp: ViewportTransform, p: GdsiiPoint): GdsiiPoint {
  return {
    x: vp.offsetX + (p.x - vp.minXDb) * vp.scalePxPerDb,
    y: vp.offsetY + (vp.maxYDb - p.y) * vp.scalePxPerDb,
  };
}

function tryExtractAxisAlignedRect(
  pts: readonly GdsiiPoint[],
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const n =
    pts.length > 1 &&
    Math.abs(pts[0]!.x - pts[pts.length - 1]!.x) < 1e-6 &&
    Math.abs(pts[0]!.y - pts[pts.length - 1]!.y) < 1e-6
      ? pts.length - 1
      : pts.length;
  if (n !== 4) return null;

  const p0 = pts[0]!;
  const p1 = pts[1]!;
  const p2 = pts[2]!;
  const p3 = pts[3]!;
  const eps = 1e-4;

  const caseA =
    Math.abs(p0.y - p1.y) < eps &&
    Math.abs(p1.x - p2.x) < eps &&
    Math.abs(p2.y - p3.y) < eps &&
    Math.abs(p3.x - p0.x) < eps;
  const caseB =
    Math.abs(p0.x - p1.x) < eps &&
    Math.abs(p1.y - p2.y) < eps &&
    Math.abs(p2.x - p3.x) < eps &&
    Math.abs(p3.y - p0.y) < eps;

  if (!caseA && !caseB) return null;

  return {
    minX: Math.min(p0.x, p1.x, p2.x, p3.x),
    minY: Math.min(p0.y, p1.y, p2.y, p3.y),
    maxX: Math.max(p0.x, p1.x, p2.x, p3.x),
    maxY: Math.max(p0.y, p1.y, p2.y, p3.y),
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function acesFilmic(x: number): number {
  const a = 2.51;
  const b = 0.03;
  const c = 2.43;
  const d = 0.59;
  const e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0, 1);
}

function hash2D(x: number, y: number): number {
  const n = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return n - Math.floor(n);
}

/**
 * Renders a `GdsiiLibrary` into a photorealistic RGBA8 chip die image buffer.
 */
export function renderGdsiiDieShot(library: GdsiiLibrary, options?: GdsiiDieRenderOptions): GdsiiDieRenderResult {
  const tStart = performance.now();
  const width = Math.max(16, Math.floor(options?.width ?? 1024));
  const height = Math.max(16, Math.floor(options?.height ?? 1024));
  const paddingFrac = clamp(options?.paddingFrac ?? 0.04, 0, 0.45);
  const style: GdsiiDieStyle = options?.style ?? "optical-microscope";
  const maxDepth = options?.maxDepth ?? 64;
  const bevelStrength = options?.bevelStrength ?? 1.0;
  const iridescenceStrength = options?.iridescence ?? 1.0;
  const showDieFrame = options?.showDieFrame ?? true;

  const customMaterialMap = new Map<number, GdsiiOpticalLayerMaterial>();
  if (style === "vintage-nmos") {
    for (const mat of VINTAGE_NMOS_OPTICAL_STACK) {
      customMaterialMap.set(mat.layer, mat);
    }
  }
  if (options?.layerMaterials) {
    for (const mat of options.layerMaterials) {
      customMaterialMap.set(mat.layer, mat);
    }
  }

  const structMap = new Map<string, GdsiiStructure>();
  for (const s of library.structures) {
    structMap.set(s.name, s);
  }

  const topStructure = options?.topStructure ?? inferTopStructure(library) ?? "";
  const dbUnitToUm = library.units.dbUnitInMeters > 0 ? library.units.dbUnitInMeters * 1e6 : 1e-3;
  const summaries = computeStructureSummaries(structMap);
  const topSummary = topStructure ? summaries.get(topStructure) : undefined;
  const bboxDb = topSummary?.bboxDb ?? null;

  const bboxUm: GdsiiBBox | null = bboxDb
    ? {
        minX: bboxDb.minX * dbUnitToUm,
        minY: bboxDb.minY * dbUnitToUm,
        maxX: bboxDb.maxX * dbUnitToUm,
        maxY: bboxDb.maxY * dbUnitToUm,
        width: bboxDb.width * dbUnitToUm,
        height: bboxDb.height * dbUnitToUm,
      }
    : null;

  const rgba = new Uint8ClampedArray(width * height * 4);
  if (!bboxDb || bboxDb.width <= 0 || bboxDb.height <= 0) {
    // Empty die: render bare polished silicon substrate
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const bg = options?.backgroundRgb ?? [0.03, 0.05, 0.09];
        rgba[idx] = Math.round(bg[0] * 255);
        rgba[idx + 1] = Math.round(bg[1] * 255);
        rgba[idx + 2] = Math.round(bg[2] * 255);
        rgba[idx + 3] = 255;
      }
    }
    return {
      width,
      height,
      rgba,
      bboxUm,
      topStructure,
      layersRendered: [],
      polygonCount: 0,
      subpixelPolygonCount: 0,
      renderTimeMs: performance.now() - tStart,
    };
  }

  const innerW = width * (1 - 2 * paddingFrac);
  const innerH = height * (1 - 2 * paddingFrac);
  const scalePxPerDb = Math.min(innerW / bboxDb.width, innerH / bboxDb.height);
  const dieScreenW = bboxDb.width * scalePxPerDb;
  const dieScreenH = bboxDb.height * scalePxPerDb;

  const vp: ViewportTransform = {
    width,
    height,
    minXDb: bboxDb.minX,
    maxYDb: bboxDb.maxY,
    scalePxPerDb,
    offsetX: (width - dieScreenW) * 0.5,
    offsetY: (height - dieScreenH) * 0.5,
  };

  const pixelCount = width * height;
  const layerCovBuffers = new Map<number, Float32Array>();
  const anisoXBuf = new Float32Array(pixelCount);
  const anisoYBuf = new Float32Array(pixelCount);

  const getLayerBuffer = (layer: number): Float32Array => {
    let buf = layerCovBuffers.get(layer);
    if (!buf) {
      buf = new Float32Array(pixelCount);
      layerCovBuffers.set(layer, buf);
    }
    return buf;
  };

  let polygonCount = 0;
  let subpixelPolygonCount = 0;

  function rasterizeScreenRect(
    layerBuf: Float32Array,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    weight = 1.0,
    countAsPoly = true,
  ): void {
    const sx0 = clamp(minX, 0, width);
    const sx1 = clamp(maxX, 0, width);
    const sy0 = clamp(minY, 0, height);
    const sy1 = clamp(maxY, 0, height);
    if (sx1 <= sx0 || sy1 <= sy0) return;

    const spanW = maxX - minX;
    const spanH = maxY - minY;
    if (countAsPoly) {
      polygonCount += 1;
      if (spanW < 1.0 || spanH < 1.0) {
        subpixelPolygonCount += 1;
      }
    }

    // Orientation density for diffraction grating shimmer
    const ratioX = spanW > spanH * 1.35 ? 1.0 : spanH > spanW * 1.35 ? 0.1 : 0.45;
    const ratioY = spanH > spanW * 1.35 ? 1.0 : spanW > spanH * 1.35 ? 0.1 : 0.45;

    const pyStart = Math.floor(sy0);
    const pyEnd = Math.min(height - 1, Math.floor(sy1 - 1e-6));
    const pxStart = Math.floor(sx0);
    const pxEnd = Math.min(width - 1, Math.floor(sx1 - 1e-6));

    for (let py = pyStart; py <= pyEnd; py++) {
      const covY = Math.min(sy1, py + 1) - Math.max(sy0, py);
      if (covY <= 0) continue;
      const rowOff = py * width;
      for (let px = pxStart; px <= pxEnd; px++) {
        const covX = Math.min(sx1, px + 1) - Math.max(sx0, px);
        if (covX <= 0) continue;
        const cov = covX * covY * weight;
        const idx = rowOff + px;
        const next = layerBuf[idx]! + cov;
        layerBuf[idx] = next > 1.0 ? 1.0 : next;
        anisoXBuf[idx] = anisoXBuf[idx]! + cov * ratioX;
        anisoYBuf[idx] = anisoYBuf[idx]! + cov * ratioY;
      }
    }
  }

  function rasterizeScreenPolygon(layerBuf: Float32Array, screenPts: readonly GdsiiPoint[]): void {
    if (screenPts.length < 3) return;

    const rect = tryExtractAxisAlignedRect(screenPts);
    if (rect) {
      rasterizeScreenRect(layerBuf, rect.minX, rect.minY, rect.maxX, rect.maxY, 1.0, true);
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of screenPts) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    if (maxX <= 0 || minX >= width || maxY <= 0 || minY >= height) return;

    polygonCount += 1;
    const spanW = maxX - minX;
    const spanH = maxY - minY;
    if (spanW < 1.0 && spanH < 1.0) {
      subpixelPolygonCount += 1;
      const areaPx = shoelaceArea(screenPts);
      const cov = clamp(areaPx, 0.03, 1.0);
      const cx = clamp(Math.floor((minX + maxX) * 0.5), 0, width - 1);
      const cy = clamp(Math.floor((minY + maxY) * 0.5), 0, height - 1);
      const idx = cy * width + cx;
      layerBuf[idx] = Math.min(1.0, layerBuf[idx]! + cov);
      anisoXBuf[idx] = anisoXBuf[idx]! + cov * 0.5;
      anisoYBuf[idx] = anisoYBuf[idx]! + cov * 0.5;
      return;
    }
    if (spanW < 1.0 || spanH < 1.0) {
      subpixelPolygonCount += 1;
    }

    // 2x2 sub-pixel scanline active-edge rasterizer for arbitrary polygons
    const pyStart = Math.max(0, Math.floor(minY));
    const pyEnd = Math.min(height - 1, Math.floor(maxY));
    const pxStart = Math.max(0, Math.floor(minX));
    const pxEnd = Math.min(width - 1, Math.floor(maxX));

    const n = screenPts.length;
    const xNodes: number[] = [];
    const ratioX = spanW > spanH * 1.25 ? 0.9 : 0.45;
    const ratioY = spanH > spanW * 1.25 ? 0.9 : 0.45;

    for (let py = pyStart; py <= pyEnd; py++) {
      const rowOff = py * width;
      for (let sy = 0; sy < 2; sy++) {
        const sampleY = py + (sy === 0 ? 0.25 : 0.75);
        xNodes.length = 0;
        let j = n - 1;
        for (let i = 0; i < n; i++) {
          const pi = screenPts[i]!;
          const pj = screenPts[j]!;
          if ((pi.y < sampleY && pj.y >= sampleY) || (pj.y < sampleY && pi.y >= sampleY)) {
            const xCross = pi.x + ((sampleY - pi.y) / (pj.y - pi.y)) * (pj.x - pi.x);
            xNodes.push(xCross);
          }
          j = i;
        }
        if (xNodes.length < 2) continue;
        xNodes.sort((a, b) => a - b);

        for (let k = 0; k + 1 < xNodes.length; k += 2) {
          const xL = xNodes[k]!;
          const xR = xNodes[k + 1]!;
          const cStart = Math.max(pxStart, Math.floor(xL - 0.75));
          const cEnd = Math.min(pxEnd, Math.floor(xR - 0.25));
          for (let px = cStart; px <= cEnd; px++) {
            let hits = 0;
            if (px + 0.25 >= xL && px + 0.25 <= xR) hits += 0.25;
            if (px + 0.75 >= xL && px + 0.75 <= xR) hits += 0.25;
            if (hits > 0) {
              const idx = rowOff + px;
              layerBuf[idx] = Math.min(1.0, layerBuf[idx]! + hits);
              anisoXBuf[idx] = anisoXBuf[idx]! + hits * ratioX;
              anisoYBuf[idx] = anisoYBuf[idx]! + hits * ratioY;
            }
          }
        }
      }
    }
  }

  function visit(structName: string, transform: Affine2D, depth: number, stack: Set<string>): void {
    if (depth > maxDepth || stack.has(structName)) return;
    const struct = structMap.get(structName);
    if (!struct) return;

    // Frustum culling using pre-computed structure bbox
    const summary = summaries.get(structName);
    if (summary?.bboxDb) {
      const worldBB = transformBBox(transform, summary.bboxDb);
      const s0 = toScreenPoint(vp, { x: worldBB.minX, y: worldBB.maxY });
      const s1 = toScreenPoint(vp, { x: worldBB.maxX, y: worldBB.minY });
      if (s1.x < 0 || s0.x > width || s1.y < 0 || s0.y > height) {
        return;
      }
    }

    stack.add(structName);

    for (const el of struct.elements) {
      if (el.kind === "boundary") {
        if (el.xy.length < 3) continue;
        const screenPts = el.xy.map((p) => toScreenPoint(vp, applyAffine(transform, p)));
        rasterizeScreenPolygon(getLayerBuffer(el.layer), screenPts);
      } else if (el.kind === "path") {
        const w = Math.abs(el.width ?? 0);
        if (el.xy.length >= 2 && w > 0) {
          const ribbon = expandPathToPolygon(el.xy, w, el.pathtype ?? 0);
          if (ribbon.length >= 3) {
            const screenPts = ribbon.map((p) => toScreenPoint(vp, applyAffine(transform, p)));
            rasterizeScreenPolygon(getLayerBuffer(el.layer), screenPts);
          }
        }
      } else if (el.kind === "sref") {
        const local = makeSrefAffine(el.xy, el.strans, el.mag ?? 1, el.angle ?? 0);
        visit(el.sname, composeAffine(transform, local), depth + 1, stack);
      } else if (el.kind === "aref") {
        const cols = Math.max(0, Math.floor(el.columns));
        const rows = Math.max(0, Math.floor(el.rows));
        if (cols === 0 || rows === 0) continue;

        const p0 = el.xy[0];
        const pCol = el.xy[1];
        const pRow = el.xy[2];
        const colStepX = (pCol.x - p0.x) / cols;
        const colStepY = (pCol.y - p0.y) / cols;
        const rowStepX = (pRow.x - p0.x) / rows;
        const rowStepY = (pRow.y - p0.y) / rows;

        // Sub-pixel AREF LOD fast path for huge memory/standard-cell arrays
        const childSummary = summaries.get(el.sname);
        if (cols * rows > 64 && childSummary?.bboxDb) {
          const cellScreenW =
            Math.hypot(
              transform.a * colStepX + transform.b * colStepY,
              transform.c * colStepX + transform.d * colStepY,
            ) * vp.scalePxPerDb;
          const cellScreenH =
            Math.hypot(
              transform.a * rowStepX + transform.b * rowStepY,
              transform.c * rowStepX + transform.d * rowStepY,
            ) * vp.scalePxPerDb;

          if (cellScreenW < 1.25 && cellScreenH < 1.25) {
            const corners: [number, number][] = [
              [0, 0],
              [cols - 1, 0],
              [0, rows - 1],
              [cols - 1, rows - 1],
            ];
            let arrayBB: GdsiiBBox | null = null;
            for (const [c, r] of corners) {
              const origin: GdsiiPoint = {
                x: p0.x + c * colStepX + r * rowStepX,
                y: p0.y + c * colStepY + r * rowStepY,
              };
              const local = makeSrefAffine(origin, el.strans, el.mag ?? 1, el.angle ?? 0);
              arrayBB = mergeBBox(arrayBB, transformBBox(composeAffine(transform, local), childSummary.bboxDb));
            }
            if (arrayBB) {
              const sTL = toScreenPoint(vp, { x: arrayBB.minX, y: arrayBB.maxY });
              const sBR = toScreenPoint(vp, { x: arrayBB.maxX, y: arrayBB.minY });
              const pitchArea = Math.max(1e-6, Math.abs(colStepX * rowStepY - colStepY * rowStepX));
              const mag = el.mag ?? 1;
              const cellArea = Math.max(pitchArea, childSummary.bboxDb.width * childSummary.bboxDb.height * mag * mag);

              for (const [layer, areaDb2] of childSummary.areaByLayerDb2) {
                const density = clamp((areaDb2 * mag * mag) / cellArea, 0.08, 0.95);
                rasterizeScreenRect(getLayerBuffer(layer), sTL.x, sTL.y, sBR.x, sBR.y, density, false);
              }
              // Boost grating anisotropy across dense AREF macro
              const ax0 = Math.max(0, Math.floor(sTL.x));
              const ax1 = Math.min(width - 1, Math.floor(sBR.x));
              const ay0 = Math.max(0, Math.floor(sTL.y));
              const ay1 = Math.min(height - 1, Math.floor(sBR.y));
              for (let py = ay0; py <= ay1; py++) {
                const rowOff = py * width;
                for (let px = ax0; px <= ax1; px++) {
                  const idx = rowOff + px;
                  anisoXBuf[idx] = anisoXBuf[idx]! + 0.85;
                  anisoYBuf[idx] = anisoYBuf[idx]! + 0.35;
                }
              }
              polygonCount += cols * rows;
              subpixelPolygonCount += cols * rows;
              continue;
            }
          }
        }

        for (let c = 0; c < cols; c++) {
          for (let r = 0; r < rows; r++) {
            const origin: GdsiiPoint = {
              x: p0.x + c * colStepX + r * rowStepX,
              y: p0.y + c * colStepY + r * rowStepY,
            };
            const local = makeSrefAffine(origin, el.strans, el.mag ?? 1, el.angle ?? 0);
            visit(el.sname, composeAffine(transform, local), depth + 1, stack);
          }
        }
      }
    }

    stack.delete(structName);
  }

  if (topStructure) {
    visit(topStructure, IDENTITY_AFFINE, 0, new Set());
  }

  // Sort active physical layers bottom-to-top by zMinUm, skipping non-physical foundry
  // marker/PR-boundary layers (e.g. Sky130 layer 236 prBoundary / 81 areaid) unless explicitly overridden.
  const explicitOverrideLayers = new Set<number>(options?.layerMaterials?.map((m) => m.layer) ?? []);
  const activeEntries = [...layerCovBuffers.entries()]
    .filter(([layer]) => explicitOverrideLayers.has(layer) || !NON_PHYSICAL_FOUNDRY_MARKER_LAYERS.has(layer))
    .map(([layer, buf]) => ({
      layer,
      buf,
      mat: resolveOpticalLayerMaterial(layer, customMaterialMap),
    }))
    .sort((a, b) => a.mat.zMinUm - b.mat.zMinUm || a.layer - b.layer);

  // Build continuous heightmap from layer coverages
  const heightBuf = new Float32Array(pixelCount);
  for (const entry of activeEntries) {
    const { buf, mat } = entry;
    const zTop = Math.max(0.05, mat.zMinUm + mat.thicknessUm + 0.6);
    for (let i = 0; i < pixelCount; i++) {
      const cov = buf[i]!;
      if (cov > 0) {
        const h = cov * zTop;
        if (h > heightBuf[i]!) {
          heightBuf[i] = h;
        }
      }
    }
  }

  // Die footprint pixel bounds for wafer/scribe frame shading
  const dieX0 = vp.offsetX;
  const dieY0 = vp.offsetY;
  const dieX1 = vp.offsetX + dieScreenW;
  const dieY1 = vp.offsetY + dieScreenH;

  // Lighting vectors
  const l1Len = Math.hypot(-0.42, -0.52, 0.74);
  const l1x = -0.42 / l1Len;
  const l1y = -0.52 / l1Len;
  const l1z = 0.74 / l1Len;

  const l2Len = Math.hypot(0.55, 0.42, 0.72);
  const l2x = 0.55 / l2Len;
  const l2y = 0.42 / l2Len;
  const l2z = 0.72 / l2Len;

  const h1Len = Math.hypot(l1x, l1y, l1z + 1.0);
  const h1x = l1x / h1Len;
  const h1y = l1y / h1Len;
  const h1z = (l1z + 1.0) / h1Len;

  const baseBg: [number, number, number] =
    options?.backgroundRgb ??
    (style === "darkfield"
      ? [0.006, 0.009, 0.018]
      : style === "sem"
        ? [0.04, 0.042, 0.045]
        : style === "vintage-nmos"
          ? [0.012, 0.014, 0.016]
          : [0.022, 0.036, 0.068]);

  const iridFactor =
    style === "iridescent"
      ? iridescenceStrength * 1.75
      : style === "sem"
        ? 0
        : style === "vintage-nmos"
          ? iridescenceStrength * 0.25
          : iridescenceStrength;
  const gradScale = 0.55 * bevelStrength;

  for (let py = 0; py < height; py++) {
    const yPrev = py > 0 ? py - 1 : 0;
    const yNext = py < height - 1 ? py + 1 : height - 1;
    const rowOff = py * width;
    const rowPrev = yPrev * width;
    const rowNext = yNext * width;
    const vNorm = (py / height - 0.5) * 2;

    for (let px = 0; px < width; px++) {
      const xPrev = px > 0 ? px - 1 : 0;
      const xNext = px < width - 1 ? px + 1 : width - 1;
      const idx = rowOff + px;
      const uNorm = (px / width - 0.5) * 2;

      // 3x3 Sobel gradient on heightmap -> surface normal
      const tl = heightBuf[rowPrev + xPrev]!;
      const tc = heightBuf[rowPrev + px]!;
      const tr = heightBuf[rowPrev + xNext]!;
      const ml = heightBuf[rowOff + xPrev]!;
      const mc = heightBuf[idx]!;
      const mr = heightBuf[rowOff + xNext]!;
      const bl = heightBuf[rowNext + xPrev]!;
      const bc = heightBuf[rowNext + px]!;
      const br = heightBuf[rowNext + xNext]!;

      const gx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * gradScale;
      const gy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * gradScale;

      const invNLen = 1 / Math.hypot(-gx, -gy, 1.0);
      const nx = -gx * invNLen;
      const ny = -gy * invNLen;
      const nz = invNLen;

      // Local ambient occlusion from neighborhood height contrast
      const avgNeighborH = (tl + tc + tr + ml + mr + bl + bc + br) * 0.125;
      const occl = Math.max(0, avgNeighborH - mc);
      const ao = clamp(1.0 - occl * 0.36, 0.36, 1.0);

      // Substrate silicon + subtle optical vignetting & crystalline micro-grain
      const radial2 = uNorm * uNorm + vNorm * vNorm;
      const waferSheen = Math.max(0.55, 1.08 - radial2 * 0.28);
      const microNoise = (hash2D(px, py) - 0.5) * 0.0035;

      let r = baseBg[0] * waferSheen + microNoise;
      let g = baseBg[1] * waferSheen + microNoise;
      let b = baseBg[2] * waferSheen + microNoise * 1.2;

      // Subtle dark silicon scribe street / die border frame
      if (showDieFrame) {
        const distFrame = Math.min(
          Math.abs(px - dieX0),
          Math.abs(px - dieX1),
          Math.abs(py - dieY0),
          Math.abs(py - dieY1),
        );
        const insidePadBox = px >= dieX0 - 3 && px <= dieX1 + 3 && py >= dieY0 - 3 && py <= dieY1 + 3;
        if (insidePadBox && distFrame < 2.2) {
          const borderW = (2.2 - distFrame) / 2.2;
          r += 0.09 * borderW;
          g += 0.11 * borderW;
          b += 0.15 * borderW;
        }
      }

      const anisoX = anisoXBuf[idx]!;
      const anisoY = anisoYBuf[idx]!;
      const grating = clamp(Math.abs(anisoX - anisoY) * 0.65 + Math.min(anisoX, anisoY) * 0.4, 0, 1.4);

      let totalCov = 0;
      let weightedMetallic = 0.1;
      let weightedRoughness = 0.45;

      if (style === "sem") {
        // Scanning Electron Microscope topographic + secondary-electron edge contrast
        const edgeGlow = Math.pow(Math.max(0, 1 - nz), 0.55) * 1.45;
        let topHeight = 0;
        for (const entry of activeEntries) {
          const cov = entry.buf[idx]!;
          if (cov <= 0.001) continue;
          topHeight = Math.max(topHeight, cov * (0.35 + (entry.mat.zMinUm + entry.mat.thicknessUm) * 0.14));
          totalCov = Math.min(1, totalCov + cov * 0.7);
        }
        const directional = Math.max(0, nx * -0.5 + ny * -0.5 + nz * 0.7);
        const semLum = acesFilmic((0.08 + topHeight * 0.52 + directional * 0.25 + edgeGlow * 0.78) * ao);
        const byte = Math.round(Math.pow(semLum, 1 / 2.2) * 255);
        const outIdx = idx * 4;
        rgba[outIdx] = byte;
        rgba[outIdx + 1] = byte;
        rgba[outIdx + 2] = byte;
        rgba[outIdx + 3] = 255;
        continue;
      }

      // Thin-film optical compositing bottom-to-top
      for (const entry of activeEntries) {
        const cov = entry.buf[idx]!;
        if (cov <= 0.001) continue;
        const { mat } = entry;
        const alpha = clamp(cov * mat.opacity, 0, 1);

        // Spectral thin-film interference shift (SiO2 n ~ 1.46)
        const cosTilt = clamp(nz * 0.92 + (nx * uNorm + ny * vNorm) * 0.15, 0.45, 1.0);
        const gratingShift = grating * mat.diffractionStrength * (uNorm * 140 + vNorm * 110);
        const opd = 2 * 1.46 * mat.oxideThicknessNm * cosTilt + gratingShift;

        // Interference modulation at R=630nm, G=532nm, B=465nm
        const iridAmt = 0.22 * iridFactor * (0.45 + 0.55 * mat.diffractionStrength);
        const irR = 1.0 + iridAmt * Math.cos((2 * Math.PI * opd) / 630);
        const irG = 1.0 + iridAmt * Math.cos((2 * Math.PI * opd) / 532);
        const irB = 1.0 + iridAmt * Math.cos((2 * Math.PI * opd) / 465);

        const lr = clamp(mat.baseRgb[0] * irR, 0, 1.5);
        const lg = clamp(mat.baseRgb[1] * irG, 0, 1.5);
        const lb = clamp(mat.baseRgb[2] * irB, 0, 1.5);

        r = r * (1 - alpha) + lr * alpha;
        g = g * (1 - alpha) + lg * alpha;
        b = b * (1 - alpha) + lb * alpha;

        totalCov = Math.min(1.0, totalCov + alpha * (1 - totalCov * 0.5));
        weightedMetallic = weightedMetallic * (1 - alpha) + mat.metallic * alpha;
        weightedRoughness = weightedRoughness * (1 - alpha) + mat.roughness * alpha;
      }

      // Microscope dual-lobe illumination + coaxial epi-light
      const ndotl1 = Math.max(0, nx * l1x + ny * l1y + nz * l1z);
      const ndotl2 = Math.max(0, nx * l2x + ny * l2y + nz * l2z);
      const ndoth1 = Math.max(0, nx * h1x + ny * h1y + nz * h1z);
      const shininess = 12 + (1 - weightedRoughness) * 96;
      const spec = Math.pow(ndoth1, shininess) * (0.28 + 0.85 * weightedMetallic);
      const edgeMag = Math.hypot(nx, ny);

      if (style === "darkfield") {
        // Dark-field scatters strongly at step edges & sub-pixel diffraction gratings
        const scatter = (edgeMag * 1.65 + grating * 0.38) * (0.45 + 0.55 * totalCov);
        const diffuse = 0.14 + 0.22 * ndotl1;
        r = (r * (diffuse + scatter) + spec * 0.9) * ao;
        g = (g * (diffuse + scatter) + spec * 0.95) * ao;
        b = (b * (diffuse + scatter) + spec * 1.05) * ao;
      } else {
        // Brightfield optical microscope (coaxial + key + cool fill + metallic specular)
        const epi = 0.42 * nz;
        const diffuse = epi + 0.52 * ndotl1 + 0.22 * ndotl2;
        const bevelRim = edgeMag * 0.34;
        const specTintR = (1 - weightedMetallic) * 0.95 + weightedMetallic * r;
        const specTintG = (1 - weightedMetallic) * 0.97 + weightedMetallic * g;
        const specTintB = (1 - weightedMetallic) * 1.02 + weightedMetallic * b;

        r = (r * diffuse + spec * specTintR + bevelRim * (0.35 + r * 0.65)) * ao;
        g = (g * diffuse + spec * specTintG + bevelRim * (0.38 + g * 0.65)) * ao;
        b = (b * diffuse + spec * specTintB + bevelRim * (0.45 + b * 0.65)) * ao;
      }

      // Subtle microscope vignette
      const vig = clamp(1.03 - radial2 * 0.12, 0.82, 1.03);
      const outR = Math.pow(acesFilmic(r * vig), 1 / 2.2);
      const outG = Math.pow(acesFilmic(g * vig), 1 / 2.2);
      const outB = Math.pow(acesFilmic(b * vig), 1 / 2.2);

      const outIdx = idx * 4;
      rgba[outIdx] = Math.round(outR * 255);
      rgba[outIdx + 1] = Math.round(outG * 255);
      rgba[outIdx + 2] = Math.round(outB * 255);
      rgba[outIdx + 3] = 255;
    }
  }

  const layersRendered = activeEntries.map((e) => e.layer);
  return {
    width,
    height,
    rgba,
    bboxUm,
    topStructure,
    layersRendered,
    polygonCount,
    subpixelPolygonCount,
    renderTimeMs: performance.now() - tStart,
  };
}

/**
 * Renders a `GdsiiLibrary` directly to a PNG byte buffer (`Uint8Array`).
 */
export function gdsiiToDieShotPng(library: GdsiiLibrary, options?: GdsiiDieRenderOptions): Uint8Array {
  const rendered = renderGdsiiDieShot(library, options);
  return encodeRgbaToPng(rendered.rgba, rendered.width, rendered.height);
}

/**
 * Renders a `GdsiiLibrary` directly to a `data:image/png;base64,...` URL.
 */
export function gdsiiToDieShotDataUrl(library: GdsiiLibrary, options?: GdsiiDieRenderOptions): string {
  const rendered = renderGdsiiDieShot(library, options);
  return rgbaToPngDataUrl(rendered.rgba, rendered.width, rendered.height);
}

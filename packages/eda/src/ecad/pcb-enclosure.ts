// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/eda — Automatic 3D Enclosure Generator from Canonical PCBLayout.
 *
 * Derives a parametric 3D enclosure (base housing, standoffs, optional top lid,
 * and automatic port/connector cutouts) directly from a `PCBLayout`, emits
 * CSG solid trees (`baseSolid`, `lidSolid`) as well as non-overlapping segmented
 * B-Rep assemblies compiled to ISO-10303-21 STEP (`stepEnclosure`, `stepCombined`),
 * and verifies 3D component clearance via `checkPcbaInterference`.
 */

import {
  assembly,
  box,
  compileAssemblyToStep,
  cylinder,
  part,
  rotate,
  subtract,
  translate,
  union,
  type Assembly,
  type PartEntry,
  type Solid,
  type Vec3,
} from "@modelscript/cad";
import type { LayerStackup, PCBLayout } from "./gerber.js";
import {
  buildPopulatedPcbaAssembly,
  checkPcbaInterference,
  DEFAULT_PACKAGE_DIMENSIONS,
  type ComponentDimensions3D,
  type EnclosureGeometry,
  type PcbaClearanceReport,
  type PcbBoardGeometry,
  type PlacedComponent3D,
} from "./pcba-3d.js";

// ── Public Types ─────────────────────────────────────────────────────────

export type EnclosureWallSide = "north" | "south" | "east" | "west" | "top" | "bottom";

/**
 * Cutout aperture on an enclosure wall or lid (rectangular or circular).
 *
 * Coordinate convention (board-centered 3D CAD space, Y-up):
 * - For `north` / `south` walls: `centerAlongMm` is X, `centerHeightMm` is Y.
 * - For `east` / `west` walls: `centerAlongMm` is Z, `centerHeightMm` is Y.
 * - For `top` / `bottom` plates: `centerAlongMm` is X, `centerHeightMm` is Z.
 */
export interface EnclosureCutoutSpec {
  name: string;
  side: EnclosureWallSide;
  centerAlongMm: number;
  centerHeightMm: number;
  widthMm: number;
  heightMm: number;
  shape?: "rect" | "circle" | undefined;
  diameterMm?: number | undefined;
}

export interface DetectedPortCutout extends EnclosureCutoutSpec {
  refDes: string;
  footprint: string;
}

export interface EnclosureStandoffSpec {
  x: number;
  y: number;
  outerRadiusMm: number;
  innerHoleRadiusMm: number;
  heightMm: number;
}

export interface PcbEnclosureOptions {
  name?: string | undefined;
  wallThicknessMm?: number | undefined;
  xyClearanceMm?: number | undefined;
  bottomClearanceMm?: number | undefined;
  topHeadroomMm?: number | undefined;
  includeLid?: boolean | undefined;
  includeStandoffs?: boolean | undefined;
  standoffRadiusMm?: number | undefined;
  standoffHoleRadiusMm?: number | undefined;
  autoPortCutouts?: boolean | undefined;
  cutoutMarginMm?: number | undefined;
  customCutouts?: EnclosureCutoutSpec[] | undefined;
  boardThicknessMm?: number | undefined;
}

export interface PcbEnclosureResult {
  assembly: Assembly;
  baseSolid: Solid;
  lidSolid: Solid | null;
  stepEnclosure: string;
  stepCombined: string;
  cutouts: DetectedPortCutout[];
  standoffs: EnclosureStandoffSpec[];
  dimensionsMm: {
    outerWidth: number;
    outerLength: number;
    outerHeight: number;
    innerWidth: number;
    innerLength: number;
    innerHeight: number;
    boardWidth: number;
    boardLength: number;
    boardThickness: number;
    maxComponentHeightTopMm: number;
    maxComponentHeightBottomMm: number;
  };
  clearanceReport: PcbaClearanceReport;
}

// ── Constants & Helpers ──────────────────────────────────────────────────

const ENCLOSURE_COLOR: Vec3 = [0.24, 0.28, 0.34];
const LID_COLOR: Vec3 = [0.32, 0.37, 0.44];
const STANDOFF_COLOR: Vec3 = [0.78, 0.65, 0.28];

const PORT_MATCH_REGEX = /USB|MICRO-USB|SMA|PinHeader|RJ45|Barrel|Jack|SW_?PUSH|(?:^|[^a-zA-Z])LED|^J\d+|^SW\d+/i;
const VERTICAL_INTERIOR_REGEX = /PinHeader|Header|^SW\d+|Switch|SW_?PUSH|(?:^|[^a-zA-Z])LED/i;
const EDGE_PROXIMITY_MM = 6.0;
const EPS = 1e-4;

function classifyPortCutoutShape(compName: string, footprint: string): "circle" | "rect" {
  if (/USB-?C|MICRO-?USB|PinHeader|Header|RJ45/i.test(footprint)) {
    return "rect";
  }
  if (
    /SMA|BARREL|SW_?PUSH/i.test(footprint) ||
    /SMA|BARREL|SW_?PUSH/i.test(compName) ||
    /(?:^|[^a-zA-Z])LED/i.test(footprint) ||
    /(?:^|[^a-zA-Z])LED/i.test(compName)
  ) {
    return "circle";
  }
  return "rect";
}

interface BoardBounds2D {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  length: number;
  centerX: number;
  centerY: number;
}

interface Rect2D {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

function resolveBoardBounds(layout: PCBLayout): BoardBounds2D {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const verts = layout.outline?.vertices;
  if (verts && verts.length >= 3) {
    for (const [x, y] of verts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  } else if (layout.pads.length > 0) {
    const margin = 2.0;
    for (const p of layout.pads) {
      const hw = p.width * 0.5 + margin;
      const hh = p.height * 0.5 + margin;
      if (p.center[0] - hw < minX) minX = p.center[0] - hw;
      if (p.center[0] + hw > maxX) maxX = p.center[0] + hw;
      if (p.center[1] - hh < minY) minY = p.center[1] - hh;
      if (p.center[1] + hh > maxY) maxY = p.center[1] + hh;
    }
  }

  if (!Number.isFinite(minX) || maxX - minX <= EPS || maxY - minY <= EPS) {
    minX = 0;
    maxX = 50;
    minY = 0;
    maxY = 50;
  }

  return {
    minX,
    maxX,
    minY,
    maxY,
    width: maxX - minX,
    length: maxY - minY,
    centerX: (minX + maxX) * 0.5,
    centerY: (minY + maxY) * 0.5,
  };
}

function resolveBoardThicknessMm(stackup?: readonly LayerStackup[], override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  if (stackup && stackup.length > 0) {
    let total = 0;
    for (const layer of stackup) {
      if (layer.thicknessMm !== undefined && Number.isFinite(layer.thicknessMm) && layer.thicknessMm > 0) {
        total += layer.thicknessMm;
      }
    }
    if (total > 0.05) return total;
  }
  return 1.6;
}

function lookupPackageDimensions(layout: PCBLayout, compName: string, footprint: string): ComponentDimensions3D {
  const bomEntry = layout.bom?.[compName];
  const fpUpper = footprint.toUpperCase();
  const fpNorm = fpUpper.replace(/_/g, "-");

  // Prefer longest matching JEDEC / connector key so specific keys beat generic prefixes
  const keys = Object.keys(DEFAULT_PACKAGE_DIMENSIONS).sort((a, b) => b.length - a.length);
  let matched: ComponentDimensions3D | undefined;
  for (const key of keys) {
    const keyUpper = key.toUpperCase();
    if (fpUpper === keyUpper || fpUpper.includes(keyUpper) || fpNorm.includes(keyUpper)) {
      matched = DEFAULT_PACKAGE_DIMENSIONS[key];
      break;
    }
  }

  let width = matched?.width;
  let length = matched?.length;
  let height = matched?.height;

  if (height === undefined) {
    if (/RJ45/i.test(footprint)) height = 13.5;
    else if (/BARREL|DC.?JACK|JACK/i.test(footprint)) height = 11.0;
    else if (/PINHEADER|HEADER/i.test(footprint)) height = 8.5;
    else if (/SMA/i.test(footprint)) height = 6.35;
    else if (/SWITCH|^SW/i.test(footprint) || /^SW\d+/i.test(compName)) height = 3.5;
    else if (/LED/i.test(footprint) || /^LED\d+/i.test(compName)) height = 1.5;
    else height = 1.2;
  }

  if (bomEntry?.bodySizeMm && bomEntry.bodySizeMm[0] > 0 && bomEntry.bodySizeMm[1] > 0) {
    width = bomEntry.bodySizeMm[0];
    length = bomEntry.bodySizeMm[1];
  }

  if (width === undefined || length === undefined) {
    const pads = layout.pads.filter((p) => p.component === compName);
    if (pads.length > 0) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of pads) {
        const hw = p.width * 0.5;
        const hh = p.height * 0.5;
        if (p.center[0] - hw < minX) minX = p.center[0] - hw;
        if (p.center[0] + hw > maxX) maxX = p.center[0] + hw;
        if (p.center[1] - hh < minY) minY = p.center[1] - hh;
        if (p.center[1] + hh > maxY) maxY = p.center[1] + hh;
      }
      width = Math.max(0.8, maxX - minX);
      length = Math.max(0.8, maxY - minY);
    } else if (/RJ45/i.test(footprint)) {
      width = 16.0;
      length = 21.0;
    } else if (/BARREL|JACK/i.test(footprint)) {
      width = 9.0;
      length = 14.5;
    } else if (/PINHEADER|HEADER/i.test(footprint)) {
      width = 2.54;
      length = 10.16;
    } else if (/SMA/i.test(footprint)) {
      width = 6.35;
      length = 9.5;
    } else if (/SW_?PUSH/i.test(footprint)) {
      width = 6.0;
      length = 6.0;
    } else if (/(?:^|[^a-zA-Z])LED/i.test(footprint) || /(?:^|[^a-zA-Z])LED/i.test(compName)) {
      width = 3.0;
      length = 3.0;
    } else {
      width = 2.0;
      length = 2.0;
    }
  }

  return { width, length, height };
}

/**
 * Splits a 2D rectangle `[uMin, uMax] x [vMin, vMax]` into non-overlapping
 * rectangular solid regions by subtracting all `holes`.
 */
function subtractRectangles2D(
  uMin: number,
  uMax: number,
  vMin: number,
  vMax: number,
  holes: readonly Rect2D[],
): Rect2D[] {
  if (uMax - uMin <= EPS || vMax - vMin <= EPS) return [];

  const clamped: Rect2D[] = [];
  for (const h of holes) {
    const cu0 = Math.max(uMin, Math.min(h.u0, h.u1));
    const cu1 = Math.min(uMax, Math.max(h.u0, h.u1));
    const cv0 = Math.max(vMin, Math.min(h.v0, h.v1));
    const cv1 = Math.min(vMax, Math.max(h.v0, h.v1));
    if (cu1 - cu0 > EPS && cv1 - cv0 > EPS) {
      clamped.push({ u0: cu0, u1: cu1, v0: cv0, v1: cv1 });
    }
  }

  if (clamped.length === 0) {
    return [{ u0: uMin, u1: uMax, v0: vMin, v1: vMax }];
  }

  const uniqueSorted = (vals: number[]): number[] => {
    const sorted = [...vals].sort((a, b) => a - b);
    const out: number[] = [];
    for (const v of sorted) {
      if (out.length === 0 || v - out[out.length - 1]! > EPS) {
        out.push(v);
      }
    }
    return out;
  };

  const us = uniqueSorted([uMin, uMax, ...clamped.flatMap((c) => [c.u0, c.u1])]);
  const vs = uniqueSorted([vMin, vMax, ...clamped.flatMap((c) => [c.v0, c.v1])]);

  const segments: Rect2D[] = [];
  for (let j = 0; j < vs.length - 1; j++) {
    const rv0 = vs[j]!;
    const rv1 = vs[j + 1]!;
    const vm = (rv0 + rv1) * 0.5;
    let runStart: number | null = null;

    for (let i = 0; i < us.length - 1; i++) {
      const ru0 = us[i]!;
      const ru1 = us[i + 1]!;
      const um = (ru0 + ru1) * 0.5;
      const inHole = clamped.some((c) => um >= c.u0 && um <= c.u1 && vm >= c.v0 && vm <= c.v1);

      if (!inHole) {
        if (runStart === null) runStart = ru0;
      } else if (runStart !== null) {
        segments.push({ u0: runStart, u1: ru0, v0: rv0, v1: rv1 });
        runStart = null;
      }
    }
    if (runStart !== null) {
      segments.push({ u0: runStart, u1: us[us.length - 1]!, v0: rv0, v1: rv1 });
    }
  }

  return segments;
}

function buildWallSegmentsAndCsg(
  encName: string,
  side: EnclosureWallSide,
  uMin: number,
  uMax: number,
  vMin: number,
  vMax: number,
  wMin: number,
  wMax: number,
  cutouts: readonly EnclosureCutoutSpec[],
  color: Vec3,
): { csgSolid: Solid; stepParts: PartEntry[] } {
  const makeWorldBox = (name: string, rect: Rect2D, extraThick = 0): Solid => {
    const du = rect.u1 - rect.u0;
    const dv = rect.v1 - rect.v0;
    const dw = wMax - wMin + extraThick;
    const cu = (rect.u0 + rect.u1) * 0.5;
    const cv = (rect.v0 + rect.v1) * 0.5;
    const cw = (wMin + wMax) * 0.5;

    if (side === "north" || side === "south") {
      // U = X, V = Y, W = Z
      return translate(box({ name, width: du, height: dv, depth: dw }), [cu, cv, cw]);
    }
    if (side === "east" || side === "west") {
      // U = Z, V = Y, W = X
      return translate(box({ name, width: dw, height: dv, depth: du }), [cw, cv, cu]);
    }
    // top / bottom: U = X, V = Z, W = Y
    return translate(box({ name, width: du, height: dw, depth: dv }), [cu, cw, cv]);
  };

  const makeCutoutTool = (name: string, c: EnclosureCutoutSpec): Solid => {
    if (c.shape === "circle") {
      const diameter = Math.max(EPS, c.diameterMm ?? Math.max(c.widthMm, c.heightMm));
      const radius = diameter * 0.5;
      const dw = wMax - wMin + 1.0;
      const cu = c.centerAlongMm;
      const cv = c.centerHeightMm;
      const cw = (wMin + wMax) * 0.5;
      const rawCyl = cylinder({ name, radius, height: dw, segments: 24 });

      if (side === "north" || side === "south") {
        // Wall normal along Z (cylinder default axis is Z)
        return translate(rawCyl, [cu, cv, cw]);
      }
      if (side === "east" || side === "west") {
        // Wall normal along X (rotate Z-axis cylinder +90deg around Y)
        return translate(rotate(rawCyl, [0, 1, 0], Math.PI * 0.5), [cw, cv, cu]);
      }
      // top / bottom: plate normal along Y (rotate Z-axis cylinder +90deg around X)
      return translate(rotate(rawCyl, [1, 0, 0], Math.PI * 0.5), [cu, cw, cv]);
    }
    return makeWorldBox(
      name,
      {
        u0: c.centerAlongMm - c.widthMm * 0.5,
        u1: c.centerAlongMm + c.widthMm * 0.5,
        v0: c.centerHeightMm - c.heightMm * 0.5,
        v1: c.centerHeightMm + c.heightMm * 0.5,
      },
      1.0,
    );
  };

  // Full unperforated wall solid for CSG tree
  let csgSolid = makeWorldBox(`${encName}_${side}_Wall`, { u0: uMin, u1: uMax, v0: vMin, v1: vMax });
  for (let i = 0; i < cutouts.length; i++) {
    const tool = makeCutoutTool(`${encName}_${side}_Cutout_${i}`, cutouts[i]!);
    csgSolid = subtract(csgSolid, tool);
  }

  const hasCircularCutouts = cutouts.some((c) => c.shape === "circle");
  if (hasCircularCutouts) {
    // Perforated wall with circular cutouts: emit boolean solid directly as a single STEP part
    // (`compileAssemblyToStep` uses analytical `CYLINDRICAL_SURFACE` or `buildEvaluatedSolidBrep`
    // via `ManifoldWorker.evaluateSolid` to produce a single `MANIFOLD_SOLID_BREP` with the hole).
    const stepParts = [
      part(csgSolid, {
        material: "ABS_Polymer",
        color,
      }),
    ];
    return { csgSolid, stepParts };
  }

  const holes: Rect2D[] = cutouts.map((c) => ({
    u0: c.centerAlongMm - c.widthMm * 0.5,
    u1: c.centerAlongMm + c.widthMm * 0.5,
    v0: c.centerHeightMm - c.heightMm * 0.5,
    v1: c.centerHeightMm + c.heightMm * 0.5,
  }));

  // Exact non-overlapping box segments for B-Rep STEP emission
  const rects = subtractRectangles2D(uMin, uMax, vMin, vMax, holes);
  const stepParts = rects.map((r, idx) =>
    part(makeWorldBox(`${encName}_${side}_Seg_${idx}`, r), {
      material: "ABS_Polymer",
      color,
    }),
  );

  return { csgSolid, stepParts };
}

function detectPortCutouts(
  layout: PCBLayout,
  bounds: BoardBounds2D,
  boardThickness: number,
  cutoutMarginMm: number,
  placedMap: Map<string, { dim: ComponentDimensions3D; isBottom: boolean; footprint: string }>,
): DetectedPortCutout[] {
  const detected: DetectedPortCutout[] = [];

  for (const comp of layout.netlist.components) {
    const pl = comp.placement;
    if (!pl) continue;
    const info = placedMap.get(comp.name);
    if (!info) continue;

    const { dim, isBottom, footprint } = info;
    if (!PORT_MATCH_REGEX.test(comp.name) && !PORT_MATCH_REGEX.test(footprint)) {
      continue;
    }

    const rad = (pl.angle * Math.PI) / 180;
    const absCos = Math.abs(Math.cos(rad));
    const absSin = Math.abs(Math.sin(rad));
    const effWidthX = dim.width * absCos + dim.length * absSin;
    const effDepthY = dim.width * absSin + dim.length * absCos;

    const distWest = Math.abs(pl.x - bounds.minX);
    const distEast = Math.abs(bounds.maxX - pl.x);
    const distSouth = Math.abs(pl.y - bounds.minY);
    const distNorth = Math.abs(bounds.maxY - pl.y);

    const edges: Array<{ side: EnclosureWallSide; centerDist: number; bodyDist: number }> = [
      { side: "west", centerDist: distWest, bodyDist: distWest - effWidthX * 0.5 },
      { side: "east", centerDist: distEast, bodyDist: distEast - effWidthX * 0.5 },
      { side: "south", centerDist: distSouth, bodyDist: distSouth - effDepthY * 0.5 },
      { side: "north", centerDist: distNorth, bodyDist: distNorth - effDepthY * 0.5 },
    ];
    edges.sort((a, b) => a.centerDist - b.centerDist);
    const nearest = edges[0]!;

    const xCad = pl.x - bounds.centerX;
    const zCad = pl.y - bounds.centerY;
    const yCad = isBottom ? -boardThickness * 0.5 - dim.height * 0.5 : boardThickness * 0.5 + dim.height * 0.5;

    const shape = classifyPortCutoutShape(comp.name, footprint);

    if (nearest.centerDist <= EDGE_PROXIMITY_MM || nearest.bodyDist <= 4.0) {
      const alongSpan = nearest.side === "north" || nearest.side === "south" ? effWidthX : effDepthY;
      const centerAlong = nearest.side === "north" || nearest.side === "south" ? xCad : zCad;
      const widthMm = alongSpan + 2 * cutoutMarginMm;
      const heightMm = dim.height + 2 * cutoutMarginMm;
      const diameterMm =
        shape === "circle"
          ? /SMA|BARREL/i.test(footprint) || /SMA|BARREL/i.test(comp.name)
            ? Math.min(widthMm, heightMm)
            : Math.max(widthMm, heightMm)
          : undefined;
      detected.push({
        name: `Cutout_${comp.name}`,
        refDes: comp.name,
        footprint,
        side: nearest.side,
        centerAlongMm: centerAlong,
        centerHeightMm: yCad,
        widthMm,
        heightMm,
        shape,
        ...(diameterMm !== undefined ? { diameterMm } : {}),
      });
    } else if (VERTICAL_INTERIOR_REGEX.test(comp.name) || VERTICAL_INTERIOR_REGEX.test(footprint)) {
      const widthMm = effWidthX + 2 * cutoutMarginMm;
      const heightMm = effDepthY + 2 * cutoutMarginMm;
      const diameterMm = shape === "circle" ? Math.max(widthMm, heightMm) : undefined;
      detected.push({
        name: `Cutout_${comp.name}`,
        refDes: comp.name,
        footprint,
        side: isBottom ? "bottom" : "top",
        centerAlongMm: xCad,
        centerHeightMm: zCad,
        widthMm,
        heightMm,
        shape,
        ...(diameterMm !== undefined ? { diameterMm } : {}),
      });
    }
  }

  return detected;
}

function buildStandoffs(
  layout: PCBLayout,
  bounds: BoardBounds2D,
  heightMm: number,
  defaultOuterRadius: number,
  defaultHoleRadius: number,
): EnclosureStandoffSpec[] {
  const seen = new Set<string>();
  const specs: EnclosureStandoffSpec[] = [];

  for (const pad of layout.pads) {
    if (pad.drill > 0 && pad.plated === false) {
      const key = `${Math.round(pad.center[0] * 100)}_${Math.round(pad.center[1] * 100)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const holeR = Math.max(0.5, pad.drill * 0.5);
      const outerR = Math.max(defaultOuterRadius, holeR + 1.0);
      specs.push({
        x: pad.center[0],
        y: pad.center[1],
        outerRadiusMm: outerR,
        innerHoleRadiusMm: holeR,
        heightMm,
      });
    }
  }

  if (specs.length > 0) return specs;

  const insetX = Math.min(Math.max(defaultOuterRadius + 1.5, 4.0), bounds.width * 0.25);
  const insetY = Math.min(Math.max(defaultOuterRadius + 1.5, 4.0), bounds.length * 0.25);
  const corners: Array<[number, number]> = [
    [bounds.minX + insetX, bounds.minY + insetY],
    [bounds.maxX - insetX, bounds.minY + insetY],
    [bounds.maxX - insetX, bounds.maxY - insetY],
    [bounds.minX + insetX, bounds.maxY - insetY],
  ];

  const clampedHoleR = Math.min(defaultHoleRadius, defaultOuterRadius * 0.7);
  for (const [x, y] of corners) {
    specs.push({
      x,
      y,
      outerRadiusMm: defaultOuterRadius,
      innerHoleRadiusMm: clampedHoleR,
      heightMm,
    });
  }
  return specs;
}

// ── Public API ───────────────────────────────────────────────────────────

/**
 * Generates a complete 3D enclosure (`Assembly`, CSG solids, ISO-10303-21 STEP files,
 * automatic port cutouts, standoffs, and PCBA clearance verification) from a `PCBLayout`.
 */
export function generatePcbEnclosure(layout: PCBLayout, options?: PcbEnclosureOptions): PcbEnclosureResult {
  const encName = options?.name ?? "PCB_Enclosure";
  const wallThicknessMm = options?.wallThicknessMm ?? 2.0;
  const xyClearanceMm = options?.xyClearanceMm ?? 1.0;
  const bottomClearanceMm = options?.bottomClearanceMm ?? 3.0;
  const topHeadroomMm = options?.topHeadroomMm ?? 2.0;
  const includeLid = options?.includeLid ?? true;
  const includeStandoffs = options?.includeStandoffs ?? true;
  const standoffRadiusMm = options?.standoffRadiusMm ?? 2.5;
  const standoffHoleRadiusMm = options?.standoffHoleRadiusMm ?? 1.25;
  const autoPortCutouts = options?.autoPortCutouts ?? true;
  const cutoutMarginMm = options?.cutoutMarginMm ?? 0.5;

  // 1. Board XY bounds and thickness
  const bounds = resolveBoardBounds(layout);
  const boardThickness = resolveBoardThicknessMm(layout.stackup, options?.boardThicknessMm);

  // 2. Placed components & max heights
  const placedComponents: PlacedComponent3D[] = [];
  const placedMeta = new Map<string, { dim: ComponentDimensions3D; isBottom: boolean; footprint: string }>();
  let maxTopH = 0;
  let maxBotH = 0;

  for (const comp of layout.netlist.components) {
    const pl = comp.placement;
    if (!pl) continue;
    const bomEntry = layout.bom?.[comp.name];
    if (bomEntry?.dnp) continue;

    const footprint = bomEntry?.footprint ?? pl.footprint ?? "";
    const isBottom = /bottom|b\.cu|back/i.test(pl.layer);
    const dim = lookupPackageDimensions(layout, comp.name, footprint);

    placedMeta.set(comp.name, { dim, isBottom, footprint });
    placedComponents.push({
      refDes: comp.name,
      package: footprint || comp.name,
      center: { x: pl.x - bounds.minX, y: pl.y - bounds.minY },
      rotation: pl.angle,
      layer: isBottom ? "Bottom" : "Top",
      dimensions: dim,
    });

    if (isBottom) {
      if (dim.height > maxBotH) maxBotH = dim.height;
    } else if (dim.height > maxTopH) {
      maxTopH = dim.height;
    }
  }

  // 3. Cavity and outer dimensions
  const effectiveBottomClearance = Math.max(bottomClearanceMm, maxBotH > 0 ? maxBotH + 1.0 : 0);
  const innerWidth = bounds.width + 2 * xyClearanceMm;
  const innerLength = bounds.length + 2 * xyClearanceMm;
  const cavMinY = -boardThickness * 0.5 - effectiveBottomClearance;
  const cavMaxY = boardThickness * 0.5 + maxTopH + topHeadroomMm;
  const innerHeight = cavMaxY - cavMinY;

  const outerWidth = innerWidth + 2 * wallThicknessMm;
  const outerLength = innerLength + 2 * wallThicknessMm;
  const outerHeight = innerHeight + (includeLid ? 2 * wallThicknessMm : wallThicknessMm);

  const cavMinX = -innerWidth * 0.5;
  const cavMaxX = innerWidth * 0.5;
  const cavMinZ = -innerLength * 0.5;
  const cavMaxZ = innerLength * 0.5;
  const outMinX = cavMinX - wallThicknessMm;
  const outMaxX = cavMaxX + wallThicknessMm;
  const outMinZ = cavMinZ - wallThicknessMm;
  const outMaxZ = cavMaxZ + wallThicknessMm;
  const outMinY = cavMinY - wallThicknessMm;
  const outMaxY = cavMaxY + wallThicknessMm;

  // 4. Cutouts (auto-detected + custom)
  const cutouts: DetectedPortCutout[] = autoPortCutouts
    ? detectPortCutouts(layout, bounds, boardThickness, cutoutMarginMm, placedMeta)
    : [];

  if (options?.customCutouts) {
    for (const c of options.customCutouts) {
      cutouts.push({
        ...c,
        shape: c.shape ?? "rect",
        refDes: c.name,
        footprint: "custom",
      });
    }
  }

  const cutoutsBySide = new Map<EnclosureWallSide, EnclosureCutoutSpec[]>();
  for (const c of cutouts) {
    const list = cutoutsBySide.get(c.side) ?? [];
    list.push(c);
    cutoutsBySide.set(c.side, list);
  }

  // 5. Build CSG solids and segmented B-Rep parts for bottom plate & 4 walls
  const bottomBuilt = buildWallSegmentsAndCsg(
    encName,
    "bottom",
    outMinX,
    outMaxX,
    outMinZ,
    outMaxZ,
    outMinY,
    cavMinY,
    cutoutsBySide.get("bottom") ?? [],
    ENCLOSURE_COLOR,
  );
  const northBuilt = buildWallSegmentsAndCsg(
    encName,
    "north",
    outMinX,
    outMaxX,
    cavMinY,
    cavMaxY,
    cavMaxZ,
    outMaxZ,
    cutoutsBySide.get("north") ?? [],
    ENCLOSURE_COLOR,
  );
  const southBuilt = buildWallSegmentsAndCsg(
    encName,
    "south",
    outMinX,
    outMaxX,
    cavMinY,
    cavMaxY,
    outMinZ,
    cavMinZ,
    cutoutsBySide.get("south") ?? [],
    ENCLOSURE_COLOR,
  );
  const eastBuilt = buildWallSegmentsAndCsg(
    encName,
    "east",
    cavMinZ,
    cavMaxZ,
    cavMinY,
    cavMaxY,
    cavMaxX,
    outMaxX,
    cutoutsBySide.get("east") ?? [],
    ENCLOSURE_COLOR,
  );
  const westBuilt = buildWallSegmentsAndCsg(
    encName,
    "west",
    cavMinZ,
    cavMaxZ,
    cavMinY,
    cavMaxY,
    outMinX,
    cavMinX,
    cutoutsBySide.get("west") ?? [],
    ENCLOSURE_COLOR,
  );

  const enclosureParts: PartEntry[] = [
    ...bottomBuilt.stepParts,
    ...northBuilt.stepParts,
    ...southBuilt.stepParts,
    ...eastBuilt.stepParts,
    ...westBuilt.stepParts,
  ];

  // 6. Standoffs (NPTH or corner inset)
  const standoffs = includeStandoffs
    ? buildStandoffs(layout, bounds, effectiveBottomClearance, standoffRadiusMm, standoffHoleRadiusMm)
    : [];

  const standoffSolids: Solid[] = [];
  const standoffCenterY = cavMinY + effectiveBottomClearance * 0.5;
  for (let i = 0; i < standoffs.length; i++) {
    const s = standoffs[i]!;
    const outerCyl = cylinder({
      name: `${encName}_StandoffOuter_${i}`,
      radius: s.outerRadiusMm,
      height: s.heightMm,
    });
    const innerCyl = cylinder({
      name: `${encName}_StandoffHole_${i}`,
      radius: s.innerHoleRadiusMm,
      height: s.heightMm + 0.2,
    });
    // Cylinder primitive axis is along Z; rotate +90deg around X so it stands vertically along Y
    const hollowVert = rotate(subtract(outerCyl, innerCyl), [1, 0, 0], Math.PI * 0.5);
    const placedStandoff = translate(hollowVert, [s.x - bounds.centerX, standoffCenterY, s.y - bounds.centerY]);
    standoffSolids.push(placedStandoff);
    enclosureParts.push(
      part(placedStandoff, {
        material: "Brass_C36000",
        color: STANDOFF_COLOR,
      }),
    );
  }

  const baseSolid = union(
    bottomBuilt.csgSolid,
    northBuilt.csgSolid,
    southBuilt.csgSolid,
    eastBuilt.csgSolid,
    westBuilt.csgSolid,
    ...standoffSolids,
  );

  let lidSolid: Solid | null = null;
  if (includeLid) {
    const lidBuilt = buildWallSegmentsAndCsg(
      encName,
      "top",
      outMinX,
      outMaxX,
      outMinZ,
      outMaxZ,
      cavMaxY,
      outMaxY,
      cutoutsBySide.get("top") ?? [],
      LID_COLOR,
    );
    lidSolid = lidBuilt.csgSolid;
    enclosureParts.push(...lidBuilt.stepParts);
  }

  // 7. Compile STEP outputs
  const enclosureAsm = assembly(encName, enclosureParts);
  const stepEnclosure = compileAssemblyToStep(enclosureAsm);

  const pcbGeom: PcbBoardGeometry = {
    name: `${encName}_PCB`,
    width: bounds.width,
    length: bounds.length,
    thickness: boardThickness,
  };
  const pcbaOnly = buildPopulatedPcbaAssembly(pcbGeom, placedComponents);
  const combinedAsm = assembly(`${encName}_Combined`, [...enclosureParts, ...pcbaOnly.assembly.parts]);
  const stepCombined = compileAssemblyToStep(combinedAsm);

  // 8. Run 3D interference & clearance verification against matching cavity
  const enclosureGeom: EnclosureGeometry = {
    name: encName,
    wallThicknessMm,
    internalCavity: {
      minX: cavMinX,
      maxX: cavMaxX,
      minY: cavMinY,
      maxY: cavMaxY,
      minZ: cavMinZ,
      maxZ: cavMaxZ,
    },
    standoffHeightMm: effectiveBottomClearance,
  };
  const pcbaForClearance = buildPopulatedPcbaAssembly(pcbGeom, placedComponents, enclosureGeom);
  const clearanceReport = checkPcbaInterference(pcbaForClearance);

  return {
    assembly: enclosureAsm,
    baseSolid,
    lidSolid,
    stepEnclosure,
    stepCombined,
    cutouts,
    standoffs,
    dimensionsMm: {
      outerWidth,
      outerLength,
      outerHeight,
      innerWidth,
      innerLength,
      innerHeight,
      boardWidth: bounds.width,
      boardLength: bounds.length,
      boardThickness,
      maxComponentHeightTopMm: maxTopH,
      maxComponentHeightBottomMm: maxBotH,
    },
    clearanceReport,
  };
}

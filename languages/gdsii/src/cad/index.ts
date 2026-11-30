// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CAD / Geometry Lowering & 3D CMOS Layer-Stack Extrusion for `@modelscript/gdsii`.
 *
 * Flattens hierarchical GDSII `BOUNDARY`, `PATH`, `SREF`, and `AREF` elements
 * into planar 2D polygons with area, perimeter, and bounding-box calculations,
 * and extrudes layers into `@modelscript/cad` 3D assemblies.
 */

import { assembly, linearExtrude, part, translate, type Assembly, type PartEntry, type Vec3 } from "@modelscript/cad";
import { parseGdsii } from "../parser/index.js";
import { resolveOpticalLayerMaterial } from "../render/die-shot.js";
import type { GdsiiLayerStackEntry, GdsiiLibrary, GdsiiPoint, GdsiiStrans, GdsiiStructure } from "../types.js";

export interface GdsiiBBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface GdsiiFlatPolygon {
  layer: number;
  datatype: number;
  /** Vertices in database units (closed ring). */
  points: GdsiiPoint[];
  /** Vertices in micrometers (closed ring). */
  pointsUm: GdsiiPoint[];
  /** Area in DB units^2. */
  areaDb2: number;
  /** Area in um^2. */
  areaUm2: number;
  /** Perimeter in um. */
  perimeterUm: number;
  bboxDb: GdsiiBBox;
  bboxUm: GdsiiBBox;
  sourceStructure: string;
}

export interface GdsiiFlatGeometry {
  topStructure: string;
  dbUnitToUm: number;
  polygons: GdsiiFlatPolygon[];
  totalAreaDb2: number;
  totalAreaUm2: number;
  areaByLayerDb2: Record<number, number>;
  areaByLayerUm2: Record<number, number>;
  bboxDb: GdsiiBBox | null;
  bboxUm: GdsiiBBox | null;
  instanceCount: number;
}

export interface GdsiiLowerOptions {
  /** Top structure name to flatten. Defaults to the inferred root structure. */
  topStructure?: string | undefined;
  /** Maximum recursion depth for hierarchy flattening (default: 64). */
  maxDepth?: number | undefined;
}

export interface GdsiiExtrudeOptions extends GdsiiLowerOptions {
  /** Process layer stack definitions. Defaults to `DEFAULT_CMOS_LAYER_STACK`. */
  layerStack?: GdsiiLayerStackEntry[] | undefined;
}

/**
 * Default cleanroom CMOS foundry process layer stack (180nm-class generic PDK).
 */
export const DEFAULT_CMOS_LAYER_STACK: GdsiiLayerStackEntry[] = [
  {
    layer: 1,
    datatype: 0,
    name: "NWELL",
    zMinUm: -0.5,
    thicknessUm: 0.5,
    sheetResistanceOhmSq: 1000.0,
    areaCapFfPerUm2: 0.08,
    fringeCapFfPerUm: 0.02,
    color: "#93c5fd",
  },
  {
    layer: 2,
    datatype: 0,
    name: "ACTIVE",
    zMinUm: 0.0,
    thicknessUm: 0.15,
    sheetResistanceOhmSq: 10.0,
    areaCapFfPerUm2: 0.9,
    fringeCapFfPerUm: 0.06,
    color: "#4ade80",
  },
  {
    layer: 3,
    datatype: 0,
    name: "POLY",
    zMinUm: 0.16,
    thicknessUm: 0.2,
    sheetResistanceOhmSq: 8.0,
    areaCapFfPerUm2: 0.12,
    fringeCapFfPerUm: 0.05,
    color: "#f87171",
  },
  {
    layer: 4,
    datatype: 0,
    name: "CONTACT",
    zMinUm: 0.16,
    thicknessUm: 0.44,
    sheetResistanceOhmSq: 15.0,
    areaCapFfPerUm2: 0.05,
    fringeCapFfPerUm: 0.01,
    color: "#facc15",
  },
  {
    layer: 5,
    datatype: 0,
    name: "METAL1",
    zMinUm: 0.6,
    thicknessUm: 0.4,
    sheetResistanceOhmSq: 0.08,
    areaCapFfPerUm2: 0.035,
    fringeCapFfPerUm: 0.045,
    color: "#60a5fa",
  },
  {
    layer: 6,
    datatype: 0,
    name: "VIA1",
    zMinUm: 1.0,
    thicknessUm: 0.5,
    sheetResistanceOhmSq: 5.0,
    areaCapFfPerUm2: 0.02,
    fringeCapFfPerUm: 0.01,
    color: "#c084fc",
  },
  {
    layer: 7,
    datatype: 0,
    name: "METAL2",
    zMinUm: 1.5,
    thicknessUm: 0.6,
    sheetResistanceOhmSq: 0.05,
    areaCapFfPerUm2: 0.02,
    fringeCapFfPerUm: 0.035,
    color: "#f472b6",
  },
];

/**
 * Signed polygon area using the shoelace formula.
 */
export function polygonSignedArea(points: readonly GdsiiPoint[]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return 0.5 * sum;
}

/**
 * Unsigned polygon area.
 */
export function polygonArea(points: readonly GdsiiPoint[]): number {
  return Math.abs(polygonSignedArea(points));
}

/**
 * Polygon perimeter (sum of Euclidean edge lengths).
 */
export function polygonPerimeter(points: readonly GdsiiPoint[]): number {
  if (points.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  const first = points[0]!;
  const last = points[points.length - 1]!;
  if (first.x !== last.x || first.y !== last.y) {
    total += Math.hypot(first.x - last.x, first.y - last.y);
  }
  return total;
}

/**
 * Computes the axis-aligned bounding box of a point list.
 */
export function computeBBox(points: readonly GdsiiPoint[]): GdsiiBBox | null {
  if (points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

/**
 * Merges two optional bounding boxes.
 */
export function mergeBBox(a: GdsiiBBox | null, b: GdsiiBBox | null): GdsiiBBox | null {
  if (!a) return b;
  if (!b) return a;
  const minX = Math.min(a.minX, b.minX);
  const minY = Math.min(a.minY, b.minY);
  const maxX = Math.max(a.maxX, b.maxX);
  const maxY = Math.max(a.maxY, b.maxY);
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

/**
 * Expands a GDSII `PATH` centerline into a closed 2D polygon ribbon.
 */
export function expandPathToPolygon(points: readonly GdsiiPoint[], width: number, pathtype = 0): GdsiiPoint[] {
  if (points.length < 2 || width <= 0) return [];
  const halfW = width / 2;
  const ext = pathtype === 2 || pathtype === 1 ? halfW : 0;

  const leftSide: GdsiiPoint[] = [];
  const rightSide: GdsiiPoint[] = [];

  for (let i = 0; i < points.length; i++) {
    const curr = points[i]!;
    if (i === 0) {
      const next = points[1]!;
      const dx = next.x - curr.x;
      const dy = next.y - curr.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy * halfW;
      const ny = ux * halfW;
      const sx = curr.x - ux * ext;
      const sy = curr.y - uy * ext;
      leftSide.push({ x: sx + nx, y: sy + ny });
      rightSide.push({ x: sx - nx, y: sy - ny });
    } else if (i === points.length - 1) {
      const prev = points[i - 1]!;
      const dx = curr.x - prev.x;
      const dy = curr.y - prev.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy * halfW;
      const ny = ux * halfW;
      const ex = curr.x + ux * ext;
      const ey = curr.y + uy * ext;
      leftSide.push({ x: ex + nx, y: ey + ny });
      rightSide.push({ x: ex - nx, y: ey - ny });
    } else {
      const prev = points[i - 1]!;
      const next = points[i + 1]!;
      const d1x = curr.x - prev.x;
      const d1y = curr.y - prev.y;
      const l1 = Math.hypot(d1x, d1y) || 1;
      const u1x = d1x / l1;
      const u1y = d1y / l1;

      const d2x = next.x - curr.x;
      const d2y = next.y - curr.y;
      const l2 = Math.hypot(d2x, d2y) || 1;
      const u2x = d2x / l2;
      const u2y = d2y / l2;

      const n1x = -u1y;
      const n1y = u1x;
      const n2x = -u2y;
      const n2y = u2x;

      let bx = n1x + n2x;
      let by = n1y + n2y;
      const blen = Math.hypot(bx, by);
      if (blen < 1e-6) {
        bx = n1x * halfW;
        by = n1y * halfW;
      } else {
        bx /= blen;
        by /= blen;
        const dot = bx * n1x + by * n1y;
        const scale = Math.min(halfW / Math.max(dot, 0.25), halfW * 3);
        bx *= scale;
        by *= scale;
      }
      leftSide.push({ x: curr.x + bx, y: curr.y + by });
      rightSide.push({ x: curr.x - bx, y: curr.y - by });
    }
  }

  rightSide.reverse();
  const poly = [...leftSide, ...rightSide];
  if (poly.length > 0) {
    poly.push({ x: poly[0]!.x, y: poly[0]!.y });
  }
  return poly;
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
  // Reflect X first (y -> -y), then scale by mag, then rotate by angle, then translate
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

/**
 * Infers the top-level structure name of a GDSII library (a structure not referenced
 * by any SREF/AREF, or the last structure if all are referenced).
 */
export function inferTopStructure(library: GdsiiLibrary): string | undefined {
  if (library.structures.length === 0) return undefined;
  const referenced = new Set<string>();
  for (const s of library.structures) {
    for (const el of s.elements) {
      if (el.kind === "sref" || el.kind === "aref") {
        referenced.add(el.sname);
      }
    }
  }
  const roots = library.structures.filter((s) => !referenced.has(s.name));
  if (roots.length > 0) return roots[0]!.name;
  return library.structures[library.structures.length - 1]!.name;
}

/**
 * Flattens a hierarchical `GdsiiLibrary` into 2D polygons with areas and bounding boxes.
 */
export function lowerGdsiiToGeometry(library: GdsiiLibrary, options?: GdsiiLowerOptions): GdsiiFlatGeometry {
  const structMap = new Map<string, GdsiiStructure>();
  for (const s of library.structures) {
    structMap.set(s.name, s);
  }

  const topName = options?.topStructure ?? inferTopStructure(library) ?? "";
  const maxDepth = options?.maxDepth ?? 64;
  // Convert database units to micrometers: dbUnitInMeters * 1e6
  const dbUnitToUm = library.units.dbUnitInMeters > 0 ? library.units.dbUnitInMeters * 1e6 : 1e-3;

  const polygons: GdsiiFlatPolygon[] = [];
  let instanceCount = 0;

  function visit(structName: string, transform: Affine2D, depth: number, stack: Set<string>): void {
    if (depth > maxDepth || stack.has(structName)) return;
    const struct = structMap.get(structName);
    if (!struct) return;

    instanceCount += 1;
    stack.add(structName);

    for (const el of struct.elements) {
      if (el.kind === "boundary") {
        if (el.xy.length < 3) continue;
        const pts = el.xy.map((p) => applyAffine(transform, p));
        pushPolygon(el.layer, el.datatype, pts, structName);
      } else if (el.kind === "path") {
        const w = Math.abs(el.width ?? 0);
        if (el.xy.length >= 2 && w > 0) {
          const ribbon = expandPathToPolygon(el.xy, w, el.pathtype ?? 0);
          const pts = ribbon.map((p) => applyAffine(transform, p));
          pushPolygon(el.layer, el.datatype, pts, structName);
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

  function pushPolygon(layer: number, datatype: number, pts: GdsiiPoint[], sourceStructure: string): void {
    const bboxDb = computeBBox(pts);
    if (!bboxDb) return;
    const areaDb2 = polygonArea(pts);
    const pointsUm = pts.map((p) => ({ x: p.x * dbUnitToUm, y: p.y * dbUnitToUm }));
    const bboxUm: GdsiiBBox = {
      minX: bboxDb.minX * dbUnitToUm,
      minY: bboxDb.minY * dbUnitToUm,
      maxX: bboxDb.maxX * dbUnitToUm,
      maxY: bboxDb.maxY * dbUnitToUm,
      width: bboxDb.width * dbUnitToUm,
      height: bboxDb.height * dbUnitToUm,
    };
    const areaUm2 = areaDb2 * dbUnitToUm * dbUnitToUm;
    const perimeterUm = polygonPerimeter(pointsUm);

    polygons.push({
      layer,
      datatype,
      points: pts,
      pointsUm,
      areaDb2,
      areaUm2,
      perimeterUm,
      bboxDb,
      bboxUm,
      sourceStructure,
    });
  }

  if (topName) {
    visit(topName, IDENTITY_AFFINE, 0, new Set());
  }

  let totalAreaDb2 = 0;
  let totalAreaUm2 = 0;
  const areaByLayerDb2: Record<number, number> = {};
  const areaByLayerUm2: Record<number, number> = {};
  let bboxDb: GdsiiBBox | null = null;
  let bboxUm: GdsiiBBox | null = null;

  for (const poly of polygons) {
    totalAreaDb2 += poly.areaDb2;
    totalAreaUm2 += poly.areaUm2;
    areaByLayerDb2[poly.layer] = (areaByLayerDb2[poly.layer] ?? 0) + poly.areaDb2;
    areaByLayerUm2[poly.layer] = (areaByLayerUm2[poly.layer] ?? 0) + poly.areaUm2;
    bboxDb = mergeBBox(bboxDb, poly.bboxDb);
    bboxUm = mergeBBox(bboxUm, poly.bboxUm);
  }

  return {
    topStructure: topName,
    dbUnitToUm,
    polygons,
    totalAreaDb2,
    totalAreaUm2,
    areaByLayerDb2,
    areaByLayerUm2,
    bboxDb,
    bboxUm,
    instanceCount,
  };
}

function hexToRgbVec3(hex: string): Vec3 {
  const clean = hex.replace(/^#/, "");
  if (clean.length !== 6) return [0.5, 0.5, 0.5];
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  return [r, g, b];
}

/**
 * Extrudes flattened GDSII layout polygons into a 3D `@modelscript/cad` Assembly
 * using the CMOS process layer stack.
 */
export function extrudeGdsiiTo3dStack(library: GdsiiLibrary, options?: GdsiiExtrudeOptions): Assembly {
  const flat = lowerGdsiiToGeometry(library, options);
  const stack = options?.layerStack ?? DEFAULT_CMOS_LAYER_STACK;
  const stackByLayer = new Map<number, GdsiiLayerStackEntry>();
  for (const entry of stack) {
    stackByLayer.set(entry.layer, entry);
  }

  const parts: PartEntry[] = [];
  let polyIdx = 0;

  for (const poly of flat.polygons) {
    if (poly.areaUm2 <= 0) continue;
    const layerMeta = stackByLayer.get(poly.layer) ?? {
      layer: poly.layer,
      name: `LAYER_${poly.layer}`,
      zMinUm: poly.layer * 0.5,
      thicknessUm: 0.3,
      sheetResistanceOhmSq: 1.0,
      areaCapFfPerUm2: 0.05,
      fringeCapFfPerUm: 0.02,
      color: "#94a3b8",
    };

    // Strip duplicate closing vertex for linearExtrude
    const openRing =
      poly.pointsUm.length > 1 &&
      poly.pointsUm[0]!.x === poly.pointsUm[poly.pointsUm.length - 1]!.x &&
      poly.pointsUm[0]!.y === poly.pointsUm[poly.pointsUm.length - 1]!.y
        ? poly.pointsUm.slice(0, -1)
        : poly.pointsUm;

    if (openRing.length < 3) continue;

    const coords: [number, number][] = openRing.map((p) => [p.x, p.y]);
    const extruded = linearExtrude(coords, layerMeta.thicknessUm, {
      name: `${layerMeta.name}_${polyIdx++}`,
    });
    const placed = translate(extruded, [0, 0, layerMeta.zMinUm]);

    parts.push(
      part(placed, {
        material: layerMeta.name,
        color: hexToRgbVec3(layerMeta.color),
      }),
    );
  }

  return assembly(flat.topStructure || library.name || "GDSII_3D_STACK", parts);
}

export interface GdsiiProceduralMeshData {
  vertices: number[];
  indices: number[];
  normals: number[];
  vertexColors?: number[] | undefined;
  color?: [number, number, number, number] | undefined;
  material?: string | undefined;
}

export interface GdsiiCadComponent {
  name: string;
  cad: {
    uri: string;
    position?: [number, number, number] | undefined;
    rotation?: [number, number, number] | undefined;
    scale?: [number, number, number] | undefined;
  };
  proceduralMesh: GdsiiProceduralMeshData;
  shapeType: string;
}

export interface GdsiiCadExtractOptions extends GdsiiLowerOptions {
  /** Target maximum XY span in Three.js scene units (default: 20). */
  targetSpanUnits?: number | undefined;
  /** Vertical Z-stack exaggeration multiplier; auto-computed if omitted so thin stacks are legible. */
  zExaggeration?: number | undefined;
  /** Include a silicon substrate slab beneath the lowest layer (default: true). */
  includeSubstrate?: boolean | undefined;
  /** Safety polygon limit across all layers (default: 150000). */
  maxPolygons?: number | undefined;
}

export interface GdsiiCameraTourStop {
  id: string;
  label: string;
  subtitle?: string | undefined;
  position: [number, number, number];
  target: [number, number, number];
  durationSec: number;
  holdSec?: number | undefined;
  easing?: "auto" | "linear" | "ease-in" | "ease-out" | "smooth" | undefined;
  highlightComponent?: string | undefined;
  partVisibility?: Record<string, "visible" | "ghost" | "hidden"> | undefined;
}

export interface GdsiiCameraTour {
  id: string;
  title: string;
  sourceFormat?: string | undefined;
  stops: GdsiiCameraTourStop[];
  loop?: boolean | undefined;
}

export interface GdsiiCadScene {
  components: GdsiiCadComponent[];
  tour: GdsiiCameraTour | null;
}

function transformBBoxAffine(m: Affine2D, bb: GdsiiBBox): GdsiiBBox {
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

function computeTopBBoxDb(
  structMap: ReadonlyMap<string, GdsiiStructure>,
  topName: string,
  cache: Map<string, GdsiiBBox | null> = new Map(),
): GdsiiBBox | null {
  const visiting = new Set<string>();

  function getBBox(name: string): GdsiiBBox | null {
    if (cache.has(name)) return cache.get(name) ?? null;
    if (visiting.has(name)) return null;
    const struct = structMap.get(name);
    if (!struct) return null;

    visiting.add(name);
    let bb: GdsiiBBox | null = null;
    for (const el of struct.elements) {
      if (el.kind === "boundary") {
        bb = mergeBBox(bb, computeBBox(el.xy));
      } else if (el.kind === "path") {
        const w = Math.abs(el.width ?? 0);
        if (el.xy.length >= 2 && w > 0) {
          bb = mergeBBox(bb, computeBBox(expandPathToPolygon(el.xy, w, el.pathtype ?? 0)));
        }
      } else if (el.kind === "sref") {
        const childBB = getBBox(el.sname);
        if (childBB) {
          const local = makeSrefAffine(el.xy, el.strans, el.mag ?? 1, el.angle ?? 0);
          bb = mergeBBox(bb, transformBBoxAffine(local, childBB));
        }
      } else if (el.kind === "aref") {
        const cols = Math.max(0, Math.floor(el.columns));
        const rows = Math.max(0, Math.floor(el.rows));
        if (cols === 0 || rows === 0) continue;
        const childBB = getBBox(el.sname);
        if (childBB) {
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
            bb = mergeBBox(bb, transformBBoxAffine(local, childBB));
          }
        }
      }
    }
    visiting.delete(name);
    cache.set(name, bb);
    return bb;
  }

  return topName ? getBBox(topName) : null;
}

function cleanSimpleRing(pts: readonly GdsiiPoint[]): GdsiiPoint[] {
  const dedup: GdsiiPoint[] = [];
  for (const p of pts) {
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.abs(p.x - prev.x) > 1e-9 || Math.abs(p.y - prev.y) > 1e-9) {
      dedup.push({ x: p.x, y: p.y });
    }
  }
  if (dedup.length > 1) {
    const first = dedup[0]!;
    const last = dedup[dedup.length - 1]!;
    if (Math.abs(first.x - last.x) <= 1e-9 && Math.abs(first.y - last.y) <= 1e-9) {
      dedup.pop();
    }
  }
  if (dedup.length < 3) return [];
  // Ensure CCW winding in 2D XY
  if (polygonSignedArea(dedup) < 0) {
    dedup.reverse();
  }
  return dedup;
}

function cross2D(a: GdsiiPoint, b: GdsiiPoint, c: GdsiiPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function pointInTriangle2D(p: GdsiiPoint, a: GdsiiPoint, b: GdsiiPoint, c: GdsiiPoint): boolean {
  const c1 = cross2D(a, b, p);
  const c2 = cross2D(b, c, p);
  const c3 = cross2D(c, a, p);
  return c1 >= -1e-10 && c2 >= -1e-10 && c3 >= -1e-10;
}

function triangulateCcwPolygon(ring: readonly GdsiiPoint[]): number[] {
  const n = ring.length;
  if (n < 3) return [];
  if (n === 3) return [0, 1, 2];
  if (n === 4) {
    const p0 = ring[0]!;
    const p1 = ring[1]!;
    const p2 = ring[2]!;
    const p3 = ring[3]!;
    const c0 = cross2D(p3, p0, p1);
    const c1 = cross2D(p0, p1, p2);
    const c2 = cross2D(p1, p2, p3);
    const c3 = cross2D(p2, p3, p0);
    if (c0 >= 0 && c1 >= 0 && c2 >= 0 && c3 >= 0) {
      return [0, 1, 2, 0, 2, 3];
    }
    if (c1 < 0 || c3 < 0) {
      return [1, 2, 3, 1, 3, 0];
    }
    return [0, 1, 2, 0, 2, 3];
  }

  const remaining: number[] = [];
  for (let i = 0; i < n; i++) remaining.push(i);
  const tris: number[] = [];
  let guard = n * n;

  while (remaining.length > 3 && guard-- > 0) {
    let clipped = false;
    const m = remaining.length;
    for (let i = 0; i < m; i++) {
      const iPrev = remaining[(i + m - 1) % m]!;
      const iCurr = remaining[i]!;
      const iNext = remaining[(i + 1) % m]!;
      const a = ring[iPrev]!;
      const b = ring[iCurr]!;
      const c = ring[iNext]!;
      if (cross2D(a, b, c) <= 1e-12) continue;

      let containsOther = false;
      for (let j = 0; j < m; j++) {
        const idx = remaining[j]!;
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        if (pointInTriangle2D(ring[idx]!, a, b, c)) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) {
        tris.push(iPrev, iCurr, iNext);
        remaining.splice(i, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) break;
  }

  if (remaining.length === 3) {
    tris.push(remaining[0]!, remaining[1]!, remaining[2]!);
  } else if (tris.length === 0) {
    for (let i = 1; i + 1 < n; i++) {
      tris.push(0, i, i + 1);
    }
  }
  return tris;
}

interface LayerMeshBuilder {
  layer: number;
  vertices: number[];
  indices: number[];
  normals: number[];
}

function appendExtrudedPolygon(
  builder: LayerMeshBuilder,
  ring: readonly GdsiiPoint[],
  yBot: number,
  yTop: number,
): void {
  const n = ring.length;
  if (n < 3) return;
  const tris = triangulateCcwPolygon(ring);
  if (tris.length < 3) return;

  const { vertices, indices, normals } = builder;

  // Top cap (+Y normal)
  const topBase = vertices.length / 3;
  for (let i = 0; i < n; i++) {
    const p = ring[i]!;
    vertices.push(p.x, yTop, -p.y);
    normals.push(0, 1, 0);
  }
  for (let i = 0; i < tris.length; i += 3) {
    indices.push(topBase + tris[i]!, topBase + tris[i + 1]!, topBase + tris[i + 2]!);
  }

  // Bottom cap (-Y normal, reversed winding)
  const botBase = vertices.length / 3;
  for (let i = 0; i < n; i++) {
    const p = ring[i]!;
    vertices.push(p.x, yBot, -p.y);
    normals.push(0, -1, 0);
  }
  for (let i = 0; i < tris.length; i += 3) {
    indices.push(botBase + tris[i]!, botBase + tris[i + 2]!, botBase + tris[i + 1]!);
  }

  // Side wall quads
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len <= 1e-12) continue;
    // Outward normal in Three.js (x, z=-y): (dy, 0, dx) / len
    const nx = dy / len;
    const nz = dx / len;
    const base = vertices.length / 3;
    vertices.push(a.x, yBot, -a.y);
    vertices.push(b.x, yBot, -b.y);
    vertices.push(b.x, yTop, -b.y);
    vertices.push(a.x, yTop, -a.y);
    normals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

interface GdsiiTourLandmark {
  sname: string;
  kind: "sref" | "aref";
  cols: number;
  rows: number;
  depth: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  area: number;
}

interface BuiltGdsiiLayer {
  componentName: string;
  layer: number;
  mat: ReturnType<typeof resolveOpticalLayerMaterial>;
  rings: readonly (readonly GdsiiPoint[])[];
  yBot: number;
  yTop: number;
}

/**
 * Infers whether polygons on a GDSII layer predominantly run horizontally ("x")
 * or vertically ("z") in world XZ coordinates, falling back cleanly on isotropic layers.
 */
function inferLayerRoutingAxis(rings: readonly (readonly GdsiiPoint[])[], fallbackAxis: "x" | "z"): "x" | "z" {
  let xScore = 0;
  let zScore = 0;
  for (const ring of rings) {
    if (ring.length < 3) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of ring) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const spanX = Math.max(0, maxX - minX);
    const spanZ = Math.max(0, maxY - minY);
    if (spanX > spanZ * 1.15) {
      xScore += spanX;
    } else if (spanZ > spanX * 1.15) {
      zScore += spanZ;
    }
  }
  const total = xScore + zScore;
  if (total <= 1e-6 || Math.abs(xScore - zScore) <= total * 0.12) {
    return fallbackAxis;
  }
  return xScore >= zScore ? "x" : "z";
}

/**
 * Finds the densest interior cross-axis offset (world Z for an X-pass, world X for a Z-pass)
 * so the low-altitude camera flies along the richest silicon canyon instead of an empty margin.
 */
function findDensestCorridorOffset(
  rings: readonly (readonly GdsiiPoint[])[],
  axis: "x" | "z",
  halfCrossSpan: number,
): number {
  const BINS = 32;
  const counts = new Float64Array(BINS);
  const crossMinBound = -halfCrossSpan;
  const crossMaxBound = halfCrossSpan;
  const span = Math.max(1e-6, crossMaxBound - crossMinBound);

  for (const ring of rings) {
    if (ring.length < 3) continue;
    let cMin = Infinity;
    let cMax = -Infinity;
    for (const p of ring) {
      const c = axis === "x" ? -p.y : p.x;
      if (c < cMin) cMin = c;
      if (c > cMax) cMax = c;
    }
    const b0 = Math.max(0, Math.min(BINS - 1, Math.floor(((cMin - crossMinBound) / span) * BINS)));
    const b1 = Math.max(0, Math.min(BINS - 1, Math.floor(((cMax - crossMinBound) / span) * BINS)));
    for (let b = b0; b <= b1; b++) {
      counts[b] = (counts[b] ?? 0) + 1;
    }
  }

  let bestBin = Math.floor(BINS / 2);
  let bestScore = -1;
  for (let b = 0; b < BINS; b++) {
    const count = counts[b] ?? 0;
    if (count <= 0) continue;
    const normCenterDist = Math.abs((b + 0.5) / BINS - 0.5) * 2;
    const interiorWeight = 1 - normCenterDist * 0.18;
    const score = count * interiorWeight;
    if (score > bestScore) {
      bestScore = score;
      bestBin = b;
    }
  }

  const rawOffset = crossMinBound + ((bestBin + 0.5) / BINS) * span;
  const safeLimit = halfCrossSpan * 0.72;
  return Math.max(-safeLimit, Math.min(safeLimit, rawOffset));
}

function dbBBoxToWorldXZ(
  bbDb: GdsiiBBox,
  m: Affine2D,
  centerXDb: number,
  centerYDb: number,
  coordScale: number,
): { minX: number; maxX: number; minZ: number; maxZ: number } {
  const transformed = transformBBoxAffine(m, bbDb);
  const wx0 = (transformed.minX - centerXDb) * coordScale;
  const wx1 = (transformed.maxX - centerXDb) * coordScale;
  const wz0 = -(transformed.minY - centerYDb) * coordScale;
  const wz1 = -(transformed.maxY - centerYDb) * coordScale;
  return {
    minX: Math.min(wx0, wx1),
    maxX: Math.max(wx0, wx1),
    minZ: Math.min(wz0, wz1),
    maxZ: Math.max(wz0, wz1),
  };
}

/**
 * Extracts merged per-layer 3D `CadComponent[]` meshes and a structure-driven
 * `GdsiiCameraTour` from a GDSII library (text, binary, or parsed AST).
 */
export function extractGdsiiCadScene(
  input: string | Uint8Array | GdsiiLibrary,
  options?: GdsiiCadExtractOptions,
): GdsiiCadScene {
  const library = typeof input === "string" || input instanceof Uint8Array ? parseGdsii(input) : input;
  if (library.structures.length === 0) return { components: [], tour: null };

  const structMap = new Map<string, GdsiiStructure>();
  for (const s of library.structures) {
    structMap.set(s.name, s);
  }

  const topName = options?.topStructure ?? inferTopStructure(library) ?? "";
  if (!topName) return { components: [], tour: null };

  const structBBoxCache = new Map<string, GdsiiBBox | null>();
  const bboxDb = computeTopBBoxDb(structMap, topName, structBBoxCache);
  if (!bboxDb || bboxDb.width <= 0 || bboxDb.height <= 0) return { components: [], tour: null };

  const dbUnitToUm = library.units.dbUnitInMeters > 0 ? library.units.dbUnitInMeters * 1e6 : 1e-3;
  const maxSpanUm = Math.max(bboxDb.width * dbUnitToUm, bboxDb.height * dbUnitToUm, 1e-6);
  const targetSpan = options?.targetSpanUnits ?? 20;
  const xyScale = targetSpan / maxSpanUm;
  const centerXDb = (bboxDb.minX + bboxDb.maxX) * 0.5;
  const centerYDb = (bboxDb.minY + bboxDb.maxY) * 0.5;
  const coordScale = dbUnitToUm * xyScale;

  const maxDepth = options?.maxDepth ?? 64;
  const maxPolygons = options?.maxPolygons ?? 150000;

  // Spatial layer-density grid (16x16) in normalized world XZ for CMOS stack flyover stop
  const GRID_N = 16;
  const halfDieX = Math.max(1e-3, bboxDb.width * coordScale * 0.5);
  const halfDieZ = Math.max(1e-3, bboxDb.height * coordScale * 0.5);
  const gridLayers: Set<number>[] = Array.from({ length: GRID_N * GRID_N }, () => new Set<number>());
  const landmarks: GdsiiTourLandmark[] = [];

  // Collect per-layer rings directly in normalized Three.js XZ-ground units (y=GDSII y, negated at vertex emit)
  const ringsByLayer = new Map<number, GdsiiPoint[][]>();
  let totalPolys = 0;

  function pushRing(layer: number, pts: readonly GdsiiPoint[], m: Affine2D): void {
    if (totalPolys >= maxPolygons) return;
    const mapped: GdsiiPoint[] = new Array(pts.length);
    let rMinX = Infinity;
    let rMaxX = -Infinity;
    let rMinZ = Infinity;
    let rMaxZ = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      const wx = m.a * p.x + m.b * p.y + m.tx;
      const wy = m.c * p.x + m.d * p.y + m.ty;
      const nx = (wx - centerXDb) * coordScale;
      const ny = (wy - centerYDb) * coordScale;
      const nz = -ny;
      mapped[i] = { x: nx, y: ny };
      if (nx < rMinX) rMinX = nx;
      if (nx > rMaxX) rMaxX = nx;
      if (nz < rMinZ) rMinZ = nz;
      if (nz > rMaxZ) rMaxZ = nz;
    }
    const clean = cleanSimpleRing(mapped);
    if (clean.length < 3) return;
    totalPolys += 1;
    let arr = ringsByLayer.get(layer);
    if (!arr) {
      arr = [];
      ringsByLayer.set(layer, arr);
    }
    arr.push(clean);

    const gx0 = Math.max(0, Math.min(GRID_N - 1, Math.floor(((rMinX + halfDieX) / (2 * halfDieX)) * GRID_N)));
    const gx1 = Math.max(0, Math.min(GRID_N - 1, Math.floor(((rMaxX + halfDieX) / (2 * halfDieX)) * GRID_N)));
    const gz0 = Math.max(0, Math.min(GRID_N - 1, Math.floor(((rMinZ + halfDieZ) / (2 * halfDieZ)) * GRID_N)));
    const gz1 = Math.max(0, Math.min(GRID_N - 1, Math.floor(((rMaxZ + halfDieZ) / (2 * halfDieZ)) * GRID_N)));
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        gridLayers[gz * GRID_N + gx]!.add(layer);
      }
    }
  }

  function visit(structName: string, m: Affine2D, depth: number, stack: Set<string>): void {
    if (depth > maxDepth || stack.has(structName) || totalPolys >= maxPolygons) return;
    const struct = structMap.get(structName);
    if (!struct) return;
    stack.add(structName);

    for (const el of struct.elements) {
      if (totalPolys >= maxPolygons) break;
      if (el.kind === "boundary") {
        if (el.xy.length >= 3) pushRing(el.layer, el.xy, m);
      } else if (el.kind === "path") {
        const w = Math.abs(el.width ?? 0);
        if (el.xy.length >= 2 && w > 0) {
          const ribbon = expandPathToPolygon(el.xy, w, el.pathtype ?? 0);
          if (ribbon.length >= 3) pushRing(el.layer, ribbon, m);
        }
      } else if (el.kind === "sref") {
        const local = makeSrefAffine(el.xy, el.strans, el.mag ?? 1, el.angle ?? 0);
        const childMatrix = composeAffine(m, local);
        if (depth <= 1 && landmarks.length < 128) {
          const childBB = structBBoxCache.get(el.sname);
          if (childBB && childBB.width > 0 && childBB.height > 0) {
            const box = dbBBoxToWorldXZ(childBB, childMatrix, centerXDb, centerYDb, coordScale);
            const area = Math.max(0, (box.maxX - box.minX) * (box.maxZ - box.minZ));
            if (area > 1e-6) {
              landmarks.push({
                sname: el.sname,
                kind: "sref",
                cols: 1,
                rows: 1,
                depth,
                ...box,
                area,
              });
            }
          }
        }
        visit(el.sname, childMatrix, depth + 1, stack);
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

        if (depth <= 1 && landmarks.length < 128) {
          const childBB = structBBoxCache.get(el.sname);
          if (childBB && childBB.width > 0 && childBB.height > 0) {
            let minX = Infinity;
            let maxX = -Infinity;
            let minZ = Infinity;
            let maxZ = -Infinity;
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
              const box = dbBBoxToWorldXZ(childBB, composeAffine(m, local), centerXDb, centerYDb, coordScale);
              if (box.minX < minX) minX = box.minX;
              if (box.maxX > maxX) maxX = box.maxX;
              if (box.minZ < minZ) minZ = box.minZ;
              if (box.maxZ > maxZ) maxZ = box.maxZ;
            }
            const area = Math.max(0, (maxX - minX) * (maxZ - minZ));
            if (area > 1e-6) {
              landmarks.push({
                sname: el.sname,
                kind: "aref",
                cols,
                rows,
                depth,
                minX,
                maxX,
                minZ,
                maxZ,
                area,
              });
            }
          }
        }

        for (let c = 0; c < cols; c++) {
          for (let r = 0; r < rows; r++) {
            if (totalPolys >= maxPolygons) break;
            const origin: GdsiiPoint = {
              x: p0.x + c * colStepX + r * rowStepX,
              y: p0.y + c * colStepY + r * rowStepY,
            };
            const local = makeSrefAffine(origin, el.strans, el.mag ?? 1, el.angle ?? 0);
            visit(el.sname, composeAffine(m, local), depth + 1, stack);
          }
        }
      }
    }

    stack.delete(structName);
  }

  visit(topName, IDENTITY_AFFINE, 0, new Set());
  if (ringsByLayer.size === 0) return { components: [], tour: null };

  const layerEntries = [...ringsByLayer.entries()]
    .map(([layer, rings]) => ({
      layer,
      rings,
      mat: resolveOpticalLayerMaterial(layer),
    }))
    .sort((a, b) => a.mat.zMinUm - b.mat.zMinUm || a.layer - b.layer);

  let minZUm = Infinity;
  let maxZUm = -Infinity;
  for (const entry of layerEntries) {
    if (entry.mat.zMinUm < minZUm) minZUm = entry.mat.zMinUm;
    const topZ = entry.mat.zMinUm + entry.mat.thicknessUm;
    if (topZ > maxZUm) maxZUm = topZ;
  }
  const zScale = options?.zExaggeration !== undefined ? xyScale * options.zExaggeration : xyScale;

  const components: GdsiiCadComponent[] = [];

  if (options?.includeSubstrate !== false) {
    const halfW = bboxDb.width * coordScale * 0.53;
    const halfH = bboxDb.height * coordScale * 0.53;
    const subBuilder: LayerMeshBuilder = { layer: -1, vertices: [], indices: [], normals: [] };
    const subTop = minZUm * zScale - 0.02;
    const subBot = subTop - Math.max(0.25, targetSpan * 0.02);
    appendExtrudedPolygon(
      subBuilder,
      [
        { x: -halfW, y: -halfH },
        { x: halfW, y: -halfH },
        { x: halfW, y: halfH },
        { x: -halfW, y: halfH },
      ],
      subBot,
      subTop,
    );
    components.push({
      name: "Silicon_Substrate",
      cad: { uri: `gdsii://${topName}/substrate`, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      proceduralMesh: {
        vertices: subBuilder.vertices,
        indices: subBuilder.indices,
        normals: subBuilder.normals,
        color: [0.06, 0.09, 0.16, 1.0],
        material: "Silicon_Wafer",
      },
      shapeType: "gdsii_substrate",
    });
  }

  let stackMinY = Infinity;
  let stackMaxY = -Infinity;
  const builtLayers: BuiltGdsiiLayer[] = [];
  for (const entry of layerEntries) {
    const builder: LayerMeshBuilder = { layer: entry.layer, vertices: [], indices: [], normals: [] };
    const yBot = (entry.mat.zMinUm - minZUm) * zScale + minZUm * zScale;
    const yTop = yBot + Math.max(0.008, entry.mat.thicknessUm * zScale);

    for (const ring of entry.rings) {
      appendExtrudedPolygon(builder, ring, yBot, yTop);
    }
    if (builder.indices.length === 0) continue;

    if (yBot < stackMinY) stackMinY = yBot;
    if (yTop > stackMaxY) stackMaxY = yTop;

    const componentName = `L${entry.layer}_${entry.mat.name}`;
    builtLayers.push({
      componentName,
      layer: entry.layer,
      mat: entry.mat,
      rings: entry.rings,
      yBot,
      yTop,
    });

    components.push({
      name: componentName,
      cad: {
        uri: `gdsii://${topName}/layer/${entry.layer}`,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      proceduralMesh: {
        vertices: builder.vertices,
        indices: builder.indices,
        normals: builder.normals,
        color: [entry.mat.baseRgb[0], entry.mat.baseRgb[1], entry.mat.baseRgb[2], entry.mat.opacity],
        material: entry.mat.name,
      },
      shapeType: "gdsii_layer",
    });
  }

  if (!Number.isFinite(stackMinY) || !Number.isFinite(stackMaxY) || builtLayers.length === 0) {
    return { components, tour: null };
  }

  const stackMidY = (stackMinY + stackMaxY) * 0.5;
  const stackHeight = Math.max(0.25, stackMaxY - stackMinY);
  const dieWWorld = halfDieX * 2;
  const dieHWorld = halfDieZ * 2;
  const dieSpanWorld = Math.max(2, Math.hypot(dieWWorld, dieHWorld));
  const widthUmStr = (bboxDb.width * dbUnitToUm).toFixed(1);
  const heightUmStr = (bboxDb.height * dbUnitToUm).toFixed(1);

  const tourStops: GdsiiCameraTourStop[] = [
    {
      id: "gdsii-die-overview",
      label: `TOP: ${topName}`,
      subtitle: `${widthUmStr} × ${heightUmStr} µm · ${builtLayers.length} layers`,
      position: [dieSpanWorld * 0.66, dieSpanWorld * 0.48 + stackMaxY, dieSpanWorld * 0.72],
      target: [0, stackMidY * 0.5, 0],
      durationSec: 2.3,
      holdSec: 1.4,
    },
  ];

  // Prioritize up to 5 bottom-up process & conductor layers for Pentium-style end-to-end canyon sweeps
  const MAX_CORRIDOR_LAYERS = 5;
  let featuredLayers: BuiltGdsiiLayer[];
  if (builtLayers.length <= MAX_CORRIDOR_LAYERS) {
    featuredLayers = builtLayers;
  } else {
    const conductorLayers = builtLayers.filter((l) => !/^(VIA|CONT)/i.test(l.mat.name));
    const pool = conductorLayers.length >= MAX_CORRIDOR_LAYERS ? conductorLayers : builtLayers;
    featuredLayers = [];
    for (let i = 0; i < MAX_CORRIDOR_LAYERS; i++) {
      const idx = Math.round((i * (pool.length - 1)) / (MAX_CORRIDOR_LAYERS - 1));
      const candidate = pool[idx]!;
      if (!featuredLayers.includes(candidate)) {
        featuredLayers.push(candidate);
      }
    }
  }

  let prevAxis: "x" | "z" = "z";
  featuredLayers.forEach((layerItem, passIdx) => {
    const layerIdxInStack = builtLayers.findIndex((b) => b.componentName === layerItem.componentName);
    const partVisibility: Record<string, "visible" | "ghost" | "hidden"> = {};
    for (let j = layerIdxInStack + 1; j < builtLayers.length; j++) {
      partVisibility[builtLayers[j]!.componentName] = "hidden";
    }
    const hasVisibilityPeel = Object.keys(partVisibility).length > 0;

    const fallbackAxis: "x" | "z" = prevAxis === "x" ? "z" : "x";
    const axis = inferLayerRoutingAxis(layerItem.rings, fallbackAxis);
    prevAxis = axis;

    const dirSign = passIdx % 2 === 0 ? 1 : -1;
    const travelHalf = axis === "x" ? halfDieX : halfDieZ;
    const crossHalf = axis === "x" ? halfDieZ : halfDieX;
    const travelSpan = Math.max(2, travelHalf * 2);
    const corridorOffset = findDensestCorridorOffset(layerItem.rings, axis, crossHalf);

    const layerH = Math.max(0.04, layerItem.yTop - layerItem.yBot);
    const layerMidY = (layerItem.yBot + layerItem.yTop) * 0.5;
    const clearanceY = Math.max(0.18, layerH * 1.45, stackHeight * 0.26);
    const midAltY = layerItem.yTop + clearanceY;
    const edgeAltY = layerItem.yTop + clearanceY * 1.75;
    const lookAhead = Math.max(2.0, travelSpan * 0.36);
    const crossSway = Math.min(crossHalf * 0.12, travelSpan * 0.05) * (passIdx % 2 === 0 ? 1 : -1);

    const makePos = (travelCoord: number, altY: number, crossOffset: number): [number, number, number] =>
      axis === "x" ? [travelCoord, altY, crossOffset] : [crossOffset, altY, travelCoord];
    const makeTgt = (travelCoord: number, tgtY: number, crossOffset: number): [number, number, number] =>
      axis === "x" ? [travelCoord, tgtY, crossOffset] : [crossOffset, tgtY, travelCoord];

    const startCoord = -dirSign * (travelHalf * 1.06);
    const exitCoord = dirSign * (travelHalf * 1.06);
    const axisLabel = axis === "x" ? "X" : "Z";
    const passLabel = `Layer L${layerItem.layer}: ${layerItem.mat.name}`;
    const passSub = `${layerItem.mat.zMinUm.toFixed(2)} µm · End-to-end ${axisLabel}-corridor (${layerItem.rings.length} shapes)`;

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-entry`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(startCoord, edgeAltY, corridorOffset + crossSway * 0.45),
      target: makeTgt(startCoord + dirSign * lookAhead, layerMidY, corridorOffset),
      durationSec: passIdx === 0 ? 2.1 : 1.65,
      holdSec: 0,
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-mid`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(0, midAltY, corridorOffset),
      target: makeTgt(dirSign * lookAhead * 0.85, layerMidY, corridorOffset - crossSway * 0.25),
      durationSec: 2.0,
      holdSec: 0,
      easing: "linear",
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-exit`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(exitCoord, edgeAltY, corridorOffset - crossSway * 0.45),
      target: makeTgt(exitCoord + dirSign * travelSpan * 0.22, layerItem.yTop, corridorOffset),
      durationSec: 2.0,
      holdSec: 0,
      easing: "linear",
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });
  });

  tourStops.push({
    id: "gdsii-reverse-orbit",
    label: `Die Reverse Orbit: ${topName}`,
    subtitle: `${totalPolys} polygons across ${builtLayers.length} layers`,
    position: [-dieSpanWorld * 0.62, dieSpanWorld * 0.42 + stackMaxY, -dieSpanWorld * 0.66],
    target: [0, stackMidY * 0.5, 0],
    durationSec: 2.5,
    holdSec: 1.4,
  });

  const tour: GdsiiCameraTour = {
    id: `gdsii:${topName}:${builtLayers.length}:${totalPolys}:${featuredLayers.length}`,
    title: `${topName} Layout Flythrough`,
    sourceFormat: "gdsii",
    stops: tourStops,
    loop: true,
  };

  return { components, tour };
}

/**
 * Extracts merged per-layer 3D `CadComponent[]` meshes from a GDSII library
 * (text, binary, or parsed AST) for high-FPS WebGL rendering in `@modelscript/cad-viewer`.
 */
export function extractGdsiiCadComponents(
  input: string | Uint8Array | GdsiiLibrary,
  options?: GdsiiCadExtractOptions,
): GdsiiCadComponent[] {
  return extractGdsiiCadScene(input, options).components;
}

/**
 * Extracts only the structure-driven 3D camera flythrough tour from a GDSII library.
 */
export function extractGdsiiCameraTour(
  input: string | Uint8Array | GdsiiLibrary,
  options?: GdsiiCadExtractOptions,
): GdsiiCameraTour | null {
  return extractGdsiiCadScene(input, options).tour;
}

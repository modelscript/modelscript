// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Net Connectivity Extraction, Distributed RC Modeling, MOSFET Device Extraction,
 * SPICE Netlist Generation, and DAE Lowering for `@modelscript/gdsii`.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  UnaryOp,
  VarType,
  Variability,
  type IDaeBuilder,
} from "@modelscript/runtime";
import {
  DEFAULT_CMOS_LAYER_STACK,
  computeBBox,
  inferTopStructure,
  lowerGdsiiToGeometry,
  mergeBBox,
  polygonArea,
  polygonPerimeter,
  type GdsiiBBox,
  type GdsiiFlatPolygon,
  type GdsiiLowerOptions,
} from "../cad/index.js";
import type { GdsiiLayerStackEntry, GdsiiLibrary, GdsiiPoint, GdsiiStrans, GdsiiStructure } from "../types.js";

const EPS_OX_DEFAULT_F_PER_M = 3.9 * 8.854187817e-12;
const DEFAULT_TOLERANCE_UM = 1e-6;

export interface GdsiiViaRule {
  viaLayer: number;
  bottomLayer: number;
  topLayer: number;
  /** Optional resistance per via/contact in Ohms. */
  resistanceOhm?: number | undefined;
}

export interface GdsiiExtractionOptions extends GdsiiLowerOptions {
  /** Model name used for DAE lowering and SPICE headers. */
  modelName?: string | undefined;
  /** Process layer stack definitions (defaults to `DEFAULT_CMOS_LAYER_STACK`). */
  layerStack?: GdsiiLayerStackEntry[] | undefined;
  /** Via/contact connectivity rules (defaults to standard CMOS CONTACT + VIA1 rules). */
  viaRules?: GdsiiViaRule[] | undefined;
  /** NWELL layer number (default: 1). */
  nwellLayer?: number | undefined;
  /** ACTIVE/diffusion layer number (default: 2). */
  activeLayer?: number | undefined;
  /** POLY gate layer number (default: 3). */
  polyLayer?: number | undefined;
  /** CONTACT layer number (default: 4). */
  contactLayer?: number | undefined;
  /** METAL1 layer number (default: 5). */
  metal1Layer?: number | undefined;
  /** VIA1 layer number (default: 6). */
  via1Layer?: number | undefined;
  /** METAL2 layer number (default: 7). */
  metal2Layer?: number | undefined;
  /** Maximum spacing in um for lateral coupling capacitance extraction (default: 2.0). */
  couplingCutoffUm?: number | undefined;
  /** Gate/interlevel oxide permittivity in F/m (default: 3.9 * 8.854187817e-12). */
  epsOxFPerM?: number | undefined;
  /** Supply voltage in Volts (default: 1.8). */
  vddVolts?: number | undefined;
  /** NMOS Level-1 threshold voltage VTO in Volts (default: 0.45). */
  nmosVthVolts?: number | undefined;
  /** PMOS Level-1 threshold voltage VTO in Volts (default: -0.45). */
  pmosVthVolts?: number | undefined;
  /** NMOS Level-1 transconductance parameter KP in A/V^2 (default: 200e-6). */
  nmosKp?: number | undefined;
  /** PMOS Level-1 transconductance parameter KP in A/V^2 (default: 80e-6). */
  pmosKp?: number | undefined;
  /** Level-1 channel-length modulation parameter LAMBDA in 1/V (default: 0.05). */
  lambda?: number | undefined;
  /** Geometric touching/overlap tolerance in um (default: 1e-6). */
  toleranceUm?: number | undefined;
}

export interface GdsiiExtractedNet {
  id: number;
  name: string;
  layers: number[];
  polygonIndices: number[];
  polygons: GdsiiFlatPolygon[];
  labels: string[];
  totalAreaUm2: number;
  totalPerimeterUm: number;
  groundCapacitanceF: number;
  totalResistanceOhm: number;
  elmoreDelaySec: number;
  bboxUm: GdsiiBBox | null;
}

export interface GdsiiExtractedMosfet {
  name: string;
  type: "NMOS" | "PMOS";
  widthUm: number;
  lengthUm: number;
  drainNet: string;
  gateNet: string;
  sourceNet: string;
  bulkNet: string;
  gateBBoxUm: GdsiiBBox;
  areaUm2: number;
}

export interface GdsiiExtractedNetlist {
  topStructure: string;
  dbUnitToUm: number;
  nets: GdsiiExtractedNet[];
  mosfets: GdsiiExtractedMosfet[];
  polygons: GdsiiFlatPolygon[];
  polygonNetNames: string[];
}

export interface GdsiiRcSegment {
  id: string;
  netName: string;
  kind: "wire" | "via";
  layer: number;
  layerName: string;
  nodeA: string;
  nodeB: string;
  lengthUm: number;
  widthUm: number;
  resistanceOhm: number;
  capacitanceF: number;
}

export interface GdsiiCouplingCap {
  id: string;
  netA: string;
  netB: string;
  layer: number;
  layerName: string;
  overlapLengthUm: number;
  spacingUm: number;
  capacitanceF: number;
}

export interface GdsiiDistributedRCResult {
  topStructure: string;
  nets: GdsiiExtractedNet[];
  segments: GdsiiRcSegment[];
  couplingCaps: GdsiiCouplingCap[];
  mosfets: GdsiiExtractedMosfet[];
}

export interface GdsiiNetlistDaeResult {
  modelName: string;
  netlist: GdsiiExtractedNetlist;
  distributedRc: GdsiiDistributedRCResult;
  variableCount: number;
  equationCount: number;
}

interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

interface FlatTextLabel {
  layer: number;
  texttype: number;
  text: string;
  pointUm: GdsiiPoint;
  sourceStructure: string;
}

interface GateCandidate {
  polyIdx: number;
  activeIdx: number;
  polyRef: GdsiiFlatPolygon;
  activeRef: GdsiiFlatPolygon;
  overlapPoly: GdsiiFlatPolygon;
}

interface ResolvedConfig {
  nwellLayer: number;
  activeLayer: number;
  polyLayer: number;
  contactLayer: number;
  metal1Layer: number;
  via1Layer: number;
  metal2Layer: number;
  viaRules: GdsiiViaRule[];
  stackMap: Map<number, GdsiiLayerStackEntry>;
  couplingCutoffUm: number;
  epsOxFPerM: number;
  vddVolts: number;
  nmosVthVolts: number;
  pmosVthVolts: number;
  nmosKp: number;
  pmosKp: number;
  lambda: number;
  tol: number;
}

function resolveConfig(options?: GdsiiExtractionOptions): ResolvedConfig {
  const nwellLayer = options?.nwellLayer ?? 1;
  const activeLayer = options?.activeLayer ?? 2;
  const polyLayer = options?.polyLayer ?? 3;
  const contactLayer = options?.contactLayer ?? 4;
  const metal1Layer = options?.metal1Layer ?? 5;
  const via1Layer = options?.via1Layer ?? 6;
  const metal2Layer = options?.metal2Layer ?? 7;

  const stack = options?.layerStack ?? DEFAULT_CMOS_LAYER_STACK;
  const stackMap = new Map<number, GdsiiLayerStackEntry>();
  for (const entry of stack) {
    stackMap.set(entry.layer, entry);
  }

  const defaultViaRules: GdsiiViaRule[] = [
    { viaLayer: contactLayer, bottomLayer: activeLayer, topLayer: metal1Layer },
    { viaLayer: contactLayer, bottomLayer: polyLayer, topLayer: metal1Layer },
    { viaLayer: via1Layer, bottomLayer: metal1Layer, topLayer: metal2Layer },
  ];

  return {
    nwellLayer,
    activeLayer,
    polyLayer,
    contactLayer,
    metal1Layer,
    via1Layer,
    metal2Layer,
    viaRules: options?.viaRules ?? defaultViaRules,
    stackMap,
    couplingCutoffUm: options?.couplingCutoffUm ?? 2.0,
    epsOxFPerM: options?.epsOxFPerM ?? EPS_OX_DEFAULT_F_PER_M,
    vddVolts: options?.vddVolts ?? 1.8,
    nmosVthVolts: options?.nmosVthVolts ?? 0.45,
    pmosVthVolts: options?.pmosVthVolts ?? -0.45,
    nmosKp: options?.nmosKp ?? 200e-6,
    pmosKp: options?.pmosKp ?? 80e-6,
    lambda: options?.lambda ?? 0.05,
    tol: options?.toleranceUm ?? DEFAULT_TOLERANCE_UM,
  };
}

function getLayerMeta(stackMap: ReadonlyMap<number, GdsiiLayerStackEntry>, layer: number): GdsiiLayerStackEntry {
  return (
    stackMap.get(layer) ?? {
      layer,
      name: `LAYER_${layer}`,
      zMinUm: layer * 0.5,
      thicknessUm: 0.3,
      sheetResistanceOhmSq: 1.0,
      areaCapFfPerUm2: 0.05,
      fringeCapFfPerUm: 0.02,
      color: "#94a3b8",
    }
  );
}

// ── Hierarchy Flattening for TEXT Labels ──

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

function extractFlatTexts(
  library: GdsiiLibrary,
  topName: string,
  maxDepth: number,
  dbUnitToUm: number,
): FlatTextLabel[] {
  const structMap = new Map<string, GdsiiStructure>();
  for (const s of library.structures) {
    structMap.set(s.name, s);
  }
  const texts: FlatTextLabel[] = [];

  function visit(structName: string, transform: Affine2D, depth: number, stack: Set<string>): void {
    if (depth > maxDepth || stack.has(structName)) return;
    const struct = structMap.get(structName);
    if (!struct) return;
    stack.add(structName);

    for (const el of struct.elements) {
      if (el.kind === "text") {
        const pt = applyAffine(transform, el.xy);
        texts.push({
          layer: el.layer,
          texttype: el.texttype,
          text: el.string,
          pointUm: { x: pt.x * dbUnitToUm, y: pt.y * dbUnitToUm },
          sourceStructure: structName,
        });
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

  if (topName) {
    visit(topName, IDENTITY_AFFINE, 0, new Set());
  }
  return texts;
}

// ── 2D Geometry & Polygon Clipping / Splitting Helpers ──

function stripClosedRing(pts: readonly GdsiiPoint[], tol: number): GdsiiPoint[] {
  const out: GdsiiPoint[] = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (!prev || Math.abs(p.x - prev.x) > tol || Math.abs(p.y - prev.y) > tol) {
      out.push({ x: p.x, y: p.y });
    }
  }
  if (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.abs(first.x - last.x) <= tol && Math.abs(first.y - last.y) <= tol) {
      out.pop();
    }
  }
  return out;
}

function closeRing(pts: readonly GdsiiPoint[]): GdsiiPoint[] {
  if (pts.length === 0) return [];
  const res = pts.map((p) => ({ x: p.x, y: p.y }));
  const first = res[0]!;
  const last = res[res.length - 1]!;
  if (first.x !== last.x || first.y !== last.y) {
    res.push({ x: first.x, y: first.y });
  }
  return res;
}

function isAxisAlignedRect(ptsUm: readonly GdsiiPoint[], bbox: GdsiiBBox, tol: number): boolean {
  const open = stripClosedRing(ptsUm, tol);
  if (open.length !== 4 || bbox.width <= tol || bbox.height <= tol) return false;
  for (const p of open) {
    const onX = Math.abs(p.x - bbox.minX) <= tol || Math.abs(p.x - bbox.maxX) <= tol;
    const onY = Math.abs(p.y - bbox.minY) <= tol || Math.abs(p.y - bbox.maxY) <= tol;
    if (!onX || !onY) return false;
  }
  return true;
}

function isRectilinearPolygon(ptsUm: readonly GdsiiPoint[], tol: number): boolean {
  const open = stripClosedRing(ptsUm, tol);
  if (open.length < 4) return false;
  for (let i = 0; i < open.length; i++) {
    const a = open[i]!;
    const b = open[(i + 1) % open.length]!;
    const isVert = Math.abs(a.x - b.x) <= tol;
    const isHoriz = Math.abs(a.y - b.y) <= tol;
    if (!isVert && !isHoriz) return false;
  }
  return true;
}

function boxToFlatPolygon(
  box: GdsiiBBox,
  layer: number,
  datatype: number,
  dbUnitToUm: number,
  sourceStructure: string,
): GdsiiFlatPolygon {
  const pointsUm: GdsiiPoint[] = [
    { x: box.minX, y: box.minY },
    { x: box.maxX, y: box.minY },
    { x: box.maxX, y: box.maxY },
    { x: box.minX, y: box.maxY },
    { x: box.minX, y: box.minY },
  ];
  return pointsUmToFlatPolygon(pointsUm, layer, datatype, dbUnitToUm, sourceStructure);
}

function pointsUmToFlatPolygon(
  pointsUmClosed: readonly GdsiiPoint[],
  layer: number,
  datatype: number,
  dbUnitToUm: number,
  sourceStructure: string,
): GdsiiFlatPolygon {
  const pointsUm = closeRing(stripClosedRing(pointsUmClosed, 1e-12));
  const invDb = dbUnitToUm > 0 ? 1 / dbUnitToUm : 1e3;
  const points = pointsUm.map((p) => ({ x: p.x * invDb, y: p.y * invDb }));
  const bboxUm = computeBBox(pointsUm) ?? { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  const bboxDb = computeBBox(points) ?? { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  const areaUm2 = polygonArea(pointsUm);
  const areaDb2 = areaUm2 * invDb * invDb;
  const perimeterUm = polygonPerimeter(pointsUm);
  return {
    layer,
    datatype,
    points,
    pointsUm,
    areaDb2,
    areaUm2,
    perimeterUm,
    bboxDb,
    bboxUm,
    sourceStructure,
  };
}

function decomposeRectilinearToBoxes(ptsUm: readonly GdsiiPoint[], tol: number): GdsiiBBox[] {
  const open = stripClosedRing(ptsUm, tol);
  if (open.length < 4) return [];
  const ySet = new Set<number>();
  for (const p of open) ySet.add(p.y);
  const ys = [...ySet].sort((a, b) => a - b);

  const boxes: GdsiiBBox[] = [];
  for (let i = 0; i + 1 < ys.length; i++) {
    const y0 = ys[i]!;
    const y1 = ys[i + 1]!;
    if (y1 - y0 <= tol) continue;
    const yMid = 0.5 * (y0 + y1);

    const xs: number[] = [];
    for (let k = 0; k < open.length; k++) {
      const a = open[k]!;
      const b = open[(k + 1) % open.length]!;
      if ((a.y <= yMid && b.y > yMid) || (b.y <= yMid && a.y > yMid)) {
        const t = (yMid - a.y) / (b.y - a.y);
        xs.push(a.x + t * (b.x - a.x));
      }
    }
    xs.sort((a, b) => a - b);
    for (let j = 0; j + 1 < xs.length; j += 2) {
      const x0 = xs[j]!;
      const x1 = xs[j + 1]!;
      if (x1 - x0 > tol) {
        boxes.push({ minX: x0, minY: y0, maxX: x1, maxY: y1, width: x1 - x0, height: y1 - y0 });
      }
    }
  }
  return boxes;
}

function intersectBoxes(a: GdsiiBBox, b: GdsiiBBox, tol: number): GdsiiBBox | null {
  const minX = Math.max(a.minX, b.minX);
  const minY = Math.max(a.minY, b.minY);
  const maxX = Math.min(a.maxX, b.maxX);
  const maxY = Math.min(a.maxY, b.maxY);
  if (maxX - minX <= tol || maxY - minY <= tol) return null;
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

function subtractBox(r: GdsiiBBox, cut: GdsiiBBox, tol: number): GdsiiBBox[] {
  const ix0 = Math.max(r.minX, cut.minX);
  const iy0 = Math.max(r.minY, cut.minY);
  const ix1 = Math.min(r.maxX, cut.maxX);
  const iy1 = Math.min(r.maxY, cut.maxY);
  if (ix1 - ix0 <= tol || iy1 - iy0 <= tol) {
    return [r];
  }
  const pieces: GdsiiBBox[] = [];
  if (ix0 - r.minX > tol) {
    pieces.push({ minX: r.minX, minY: r.minY, maxX: ix0, maxY: r.maxY, width: ix0 - r.minX, height: r.height });
  }
  if (r.maxX - ix1 > tol) {
    pieces.push({ minX: ix1, minY: r.minY, maxX: r.maxX, maxY: r.maxY, width: r.maxX - ix1, height: r.height });
  }
  if (iy0 - r.minY > tol) {
    pieces.push({ minX: ix0, minY: r.minY, maxX: ix1, maxY: iy0, width: ix1 - ix0, height: iy0 - r.minY });
  }
  if (r.maxY - iy1 > tol) {
    pieces.push({ minX: ix0, minY: iy1, maxX: ix1, maxY: r.maxY, width: ix1 - ix0, height: r.maxY - iy1 });
  }
  return pieces;
}

function signedAreaOpen(pts: readonly GdsiiPoint[]): number {
  if (pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return 0.5 * sum;
}

function clipPolygonHalfPlane(
  subject: readonly GdsiiPoint[],
  edgeA: GdsiiPoint,
  edgeB: GdsiiPoint,
  keepInside: boolean,
): GdsiiPoint[] {
  if (subject.length === 0) return [];
  const ex = edgeB.x - edgeA.x;
  const ey = edgeB.y - edgeA.y;
  const side = (p: GdsiiPoint): number => {
    const c = ex * (p.y - edgeA.y) - ey * (p.x - edgeA.x);
    return keepInside ? c : -c;
  };
  const intersect = (p1: GdsiiPoint, p2: GdsiiPoint, s1: number, s2: number): GdsiiPoint => {
    const denom = s1 - s2;
    if (Math.abs(denom) < 1e-18) return { x: p1.x, y: p1.y };
    const t = s1 / denom;
    return { x: p1.x + t * (p2.x - p1.x), y: p1.y + t * (p2.y - p1.y) };
  };

  const out: GdsiiPoint[] = [];
  for (let i = 0; i < subject.length; i++) {
    const curr = subject[i]!;
    const prev = subject[(i + subject.length - 1) % subject.length]!;
    const sCurr = side(curr);
    const sPrev = side(prev);
    const inCurr = sCurr >= -1e-12;
    const inPrev = sPrev >= -1e-12;
    if (inCurr) {
      if (!inPrev) {
        out.push(intersect(prev, curr, sPrev, sCurr));
      }
      out.push(curr);
    } else if (inPrev) {
      out.push(intersect(prev, curr, sPrev, sCurr));
    }
  }
  return stripClosedRing(out, 1e-10);
}

/**
 * Clips `subject` polygon by convex `clipper` polygon, returning both the intersection
 * and the disjoint exterior pieces (`subject \ clipper`).
 */
function splitPolygonByConvexClipper(
  subjectPts: readonly GdsiiPoint[],
  clipperPts: readonly GdsiiPoint[],
  tol: number,
): { inside: GdsiiPoint[]; outside: GdsiiPoint[][] } {
  let remaining = stripClosedRing(subjectPts, tol);
  const clip = stripClosedRing(clipperPts, tol);
  if (remaining.length < 3 || clip.length < 3) {
    return { inside: [], outside: remaining.length >= 3 ? [remaining] : [] };
  }
  if (signedAreaOpen(clip) < 0) {
    clip.reverse();
  }

  const outside: GdsiiPoint[][] = [];
  for (let i = 0; i < clip.length; i++) {
    const a = clip[i]!;
    const b = clip[(i + 1) % clip.length]!;
    const outPiece = clipPolygonHalfPlane(remaining, a, b, false);
    if (outPiece.length >= 3 && Math.abs(signedAreaOpen(outPiece)) > tol * tol) {
      outside.push(outPiece);
    }
    remaining = clipPolygonHalfPlane(remaining, a, b, true);
    if (remaining.length < 3) break;
  }

  const inside = remaining.length >= 3 && Math.abs(signedAreaOpen(remaining)) > tol * tol ? remaining : [];
  if (inside.length === 0) {
    return { inside: [], outside: [stripClosedRing(subjectPts, tol)] };
  }
  return { inside, outside };
}

function bboxesOverlapOrTouch(a: GdsiiBBox, b: GdsiiBBox, tol: number): boolean {
  return a.maxX + tol >= b.minX && b.maxX + tol >= a.minX && a.maxY + tol >= b.minY && b.maxY + tol >= a.minY;
}

function pointToSegmentDistSq(p: GdsiiPoint, a: GdsiiPoint, b: GdsiiPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-24) return (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  return (p.x - px) ** 2 + (p.y - py) ** 2;
}

function pointInOrOnPolygon(p: GdsiiPoint, pts: readonly GdsiiPoint[], tol: number): boolean {
  const open = stripClosedRing(pts, 1e-12);
  if (open.length < 3) return false;
  const tolSq = tol * tol;
  let inside = false;
  for (let i = 0, j = open.length - 1; i < open.length; j = i++) {
    const a = open[i]!;
    const b = open[j]!;
    if (pointToSegmentDistSq(p, a, b) <= tolSq) return true;
    if (a.y > p.y !== b.y > p.y) {
      const xCross = ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x;
      if (p.x < xCross) inside = !inside;
    }
  }
  return inside;
}

function segmentsIntersectOrTouch(
  a1: GdsiiPoint,
  a2: GdsiiPoint,
  b1: GdsiiPoint,
  b2: GdsiiPoint,
  tol: number,
): boolean {
  const tolSq = tol * tol;
  if (
    pointToSegmentDistSq(a1, b1, b2) <= tolSq ||
    pointToSegmentDistSq(a2, b1, b2) <= tolSq ||
    pointToSegmentDistSq(b1, a1, a2) <= tolSq ||
    pointToSegmentDistSq(b2, a1, a2) <= tolSq
  ) {
    return true;
  }
  const orient = (p: GdsiiPoint, q: GdsiiPoint, r: GdsiiPoint): number =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const o1 = orient(a1, a2, b1);
  const o2 = orient(a1, a2, b2);
  const o3 = orient(b1, b2, a1);
  const o4 = orient(b1, b2, a2);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

function polygonsTouchOrOverlap(a: GdsiiFlatPolygon, b: GdsiiFlatPolygon, tol: number): boolean {
  if (!bboxesOverlapOrTouch(a.bboxUm, b.bboxUm, tol)) return false;
  if (isAxisAlignedRect(a.pointsUm, a.bboxUm, tol) && isAxisAlignedRect(b.pointsUm, b.bboxUm, tol)) {
    return true;
  }
  const ptsA = stripClosedRing(a.pointsUm, 1e-12);
  const ptsB = stripClosedRing(b.pointsUm, 1e-12);
  for (const p of ptsA) {
    if (pointInOrOnPolygon(p, ptsB, tol)) return true;
  }
  for (const p of ptsB) {
    if (pointInOrOnPolygon(p, ptsA, tol)) return true;
  }
  for (let i = 0; i < ptsA.length; i++) {
    const a1 = ptsA[i]!;
    const a2 = ptsA[(i + 1) % ptsA.length]!;
    for (let j = 0; j < ptsB.length; j++) {
      const b1 = ptsB[j]!;
      const b2 = ptsB[(j + 1) % ptsB.length]!;
      if (segmentsIntersectOrTouch(a1, a2, b1, b2, tol)) return true;
    }
  }
  return false;
}

// ── Disjoint-Set Union-Find ──

class UnionFind {
  private parent: Int32Array;
  private rank: Uint8Array;

  constructor(n: number) {
    this.parent = new Int32Array(n);
    this.rank = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      this.parent[i] = i;
    }
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root]! !== root) {
      root = this.parent[root]!;
    }
    let curr = x;
    while (curr !== root) {
      const next = this.parent[curr]!;
      this.parent[curr] = root;
      curr = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    const rankA = this.rank[ra]!;
    const rankB = this.rank[rb]!;
    if (rankA < rankB) {
      this.parent[ra] = rb;
    } else if (rankA > rankB) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra] = rankA + 1;
    }
  }
}

// ── Identifier Normalization ──

function normalizeIdentifier(raw: string): string {
  const cleaned = raw.trim().replace(/^["']|["']$/g, "");
  const norm = cleaned.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  if (!norm) return "";
  return /^[0-9]/.test(norm) ? `n_${norm}` : norm;
}

// ── Gate Splitting & Active Partitioning ──

function splitActiveAndCollectGates(
  rawPolygons: readonly GdsiiFlatPolygon[],
  dbUnitToUm: number,
  cfg: ResolvedConfig,
): {
  signalPolygons: GdsiiFlatPolygon[];
  nwellPolygons: GdsiiFlatPolygon[];
  gates: GateCandidate[];
} {
  const nwellPolygons: GdsiiFlatPolygon[] = [];
  const polyPolygons: GdsiiFlatPolygon[] = [];
  const activePolygons: GdsiiFlatPolygon[] = [];
  const otherPolygons: GdsiiFlatPolygon[] = [];

  for (const poly of rawPolygons) {
    if (poly.areaUm2 <= cfg.tol * cfg.tol) continue;
    if (poly.layer === cfg.nwellLayer) {
      nwellPolygons.push(poly);
    } else if (poly.layer === cfg.polyLayer) {
      polyPolygons.push(poly);
    } else if (poly.layer === cfg.activeLayer) {
      activePolygons.push(poly);
    } else {
      otherPolygons.push(poly);
    }
  }

  const splitActivePolygons: GdsiiFlatPolygon[] = [];
  const gates: GateCandidate[] = [];

  for (const active of activePolygons) {
    const overlappingPolys: GdsiiFlatPolygon[] = [];
    for (const poly of polyPolygons) {
      if (polygonsTouchOrOverlap(active, poly, cfg.tol)) {
        overlappingPolys.push(poly);
      }
    }

    if (overlappingPolys.length === 0) {
      splitActivePolygons.push(active);
      continue;
    }

    const activeIsRectilinear =
      isAxisAlignedRect(active.pointsUm, active.bboxUm, cfg.tol) || isRectilinearPolygon(active.pointsUm, cfg.tol);
    const allPolysRectilinear = overlappingPolys.every(
      (p) => isAxisAlignedRect(p.pointsUm, p.bboxUm, cfg.tol) || isRectilinearPolygon(p.pointsUm, cfg.tol),
    );

    if (activeIsRectilinear && allPolysRectilinear) {
      let activeBoxes = isAxisAlignedRect(active.pointsUm, active.bboxUm, cfg.tol)
        ? [active.bboxUm]
        : decomposeRectilinearToBoxes(active.pointsUm, cfg.tol);

      for (const poly of overlappingPolys) {
        const polyBoxes = isAxisAlignedRect(poly.pointsUm, poly.bboxUm, cfg.tol)
          ? [poly.bboxUm]
          : decomposeRectilinearToBoxes(poly.pointsUm, cfg.tol);

        // Compute gate overlaps
        let gateBox: GdsiiBBox | null = null;
        for (const ab of activeBoxes) {
          for (const pb of polyBoxes) {
            const ov = intersectBoxes(ab, pb, cfg.tol);
            if (ov) {
              gateBox = mergeBBox(gateBox, ov);
            }
          }
        }

        if (gateBox && gateBox.width > cfg.tol && gateBox.height > cfg.tol) {
          const overlapPoly = boxToFlatPolygon(
            gateBox,
            cfg.polyLayer,
            poly.datatype,
            dbUnitToUm,
            active.sourceStructure,
          );
          gates.push({
            polyIdx: -1, // resolved below after placing polyPolygons into signalPolygons
            activeIdx: -1,
            polyRef: poly,
            activeRef: active,
            overlapPoly,
          });
        }

        // Subtract poly boxes from active boxes
        const nextBoxes: GdsiiBBox[] = [];
        for (const ab of activeBoxes) {
          let sub: GdsiiBBox[] = [ab];
          for (const pb of polyBoxes) {
            const nextSub: GdsiiBBox[] = [];
            for (const s of sub) {
              nextSub.push(...subtractBox(s, pb, cfg.tol));
            }
            sub = nextSub;
          }
          nextBoxes.push(...sub);
        }
        activeBoxes = nextBoxes;
      }

      for (const box of activeBoxes) {
        if (box.width > cfg.tol && box.height > cfg.tol) {
          splitActivePolygons.push(
            boxToFlatPolygon(box, active.layer, active.datatype, dbUnitToUm, active.sourceStructure),
          );
        }
      }
    } else {
      // General polygon clipping fallback
      let currentPieces: GdsiiPoint[][] = [stripClosedRing(active.pointsUm, cfg.tol)];

      for (const poly of overlappingPolys) {
        const nextPieces: GdsiiPoint[][] = [];
        for (const piece of currentPieces) {
          const { inside, outside } = splitPolygonByConvexClipper(piece, poly.pointsUm, cfg.tol);
          if (inside.length >= 3) {
            const ovPoly = pointsUmToFlatPolygon(
              inside,
              cfg.polyLayer,
              poly.datatype,
              dbUnitToUm,
              active.sourceStructure,
            );
            if (ovPoly.areaUm2 > cfg.tol * cfg.tol) {
              gates.push({
                polyIdx: -1,
                activeIdx: -1,
                polyRef: poly,
                activeRef: active,
                overlapPoly: ovPoly,
              });
            }
          }
          nextPieces.push(...outside);
        }
        currentPieces = nextPieces;
      }

      for (const piece of currentPieces) {
        const flatPiece = pointsUmToFlatPolygon(
          piece,
          active.layer,
          active.datatype,
          dbUnitToUm,
          active.sourceStructure,
        );
        if (flatPiece.areaUm2 > cfg.tol * cfg.tol) {
          splitActivePolygons.push(flatPiece);
        }
      }
    }
  }

  const signalPolygons: GdsiiFlatPolygon[] = [...polyPolygons, ...splitActivePolygons, ...otherPolygons];
  const polyIndexByRef = new Map<GdsiiFlatPolygon, number>();
  for (let i = 0; i < polyPolygons.length; i++) {
    polyIndexByRef.set(polyPolygons[i]!, i);
  }
  for (const g of gates) {
    g.polyIdx = polyIndexByRef.get(g.polyRef) ?? -1;
  }

  return { signalPolygons, nwellPolygons, gates };
}

// ── RC Segment Tree & Elmore Delay Helper ──

function computeNetSegmentsAndDelay(
  netName: string,
  polygonIndices: readonly number[],
  polygons: readonly GdsiiFlatPolygon[],
  viaLayerRuleMap: ReadonlyMap<number, GdsiiViaRule>,
  cfg: ResolvedConfig,
): { segments: GdsiiRcSegment[]; totalResistanceOhm: number; groundCapacitanceF: number; elmoreDelaySec: number } {
  const n = polygonIndices.length;
  if (n === 0) {
    return { segments: [], totalResistanceOhm: 0, groundCapacitanceF: 0, elmoreDelaySec: 0 };
  }

  // Build adjacency tree over touching polygons inside this net
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const pA = polygons[polygonIndices[i]!]!;
    for (let j = i + 1; j < n; j++) {
      const pB = polygons[polygonIndices[j]!]!;
      const sameLayer = pA.layer === pB.layer;
      const isViaPair = viaLayerRuleMap.has(pA.layer) || viaLayerRuleMap.has(pB.layer);
      if ((sameLayer || isViaPair) && polygonsTouchOrOverlap(pA, pB, cfg.tol)) {
        adj[i]!.push(j);
        adj[j]!.push(i);
      }
    }
  }

  // Prefer starting root at METAL2 -> METAL1 -> POLY -> ACTIVE
  const layerPriority = (layer: number): number => {
    if (layer === cfg.metal2Layer) return 0;
    if (layer === cfg.metal1Layer) return 1;
    if (layer === cfg.polyLayer) return 2;
    if (layer === cfg.activeLayer) return 3;
    return 4;
  };
  let rootIdx = 0;
  let bestPrio = layerPriority(polygons[polygonIndices[0]!]!.layer);
  for (let i = 1; i < n; i++) {
    const prio = layerPriority(polygons[polygonIndices[i]!]!.layer);
    if (prio < bestPrio) {
      bestPrio = prio;
      rootIdx = i;
    }
  }

  // Compute per-polygon R and C
  const segR: number[] = new Array<number>(n);
  const segC: number[] = new Array<number>(n);
  const segLen: number[] = new Array<number>(n);
  const segWid: number[] = new Array<number>(n);
  const segKind: ("wire" | "via")[] = new Array<"wire" | "via">(n);
  const segLayerName: string[] = new Array<string>(n);

  let totalResistanceOhm = 0;
  let groundCapacitanceF = 0;

  for (let i = 0; i < n; i++) {
    const poly = polygons[polygonIndices[i]!]!;
    const meta = getLayerMeta(cfg.stackMap, poly.layer);
    const viaRule = viaLayerRuleMap.get(poly.layer);
    const lengthUm = Math.max(poly.bboxUm.width, poly.bboxUm.height);
    const widthUm = Math.max(Math.min(poly.bboxUm.width, poly.bboxUm.height), 1e-3);

    let rOhm: number;
    if (viaRule) {
      segKind[i] = "via";
      rOhm = viaRule.resistanceOhm ?? Math.max(meta.sheetResistanceOhmSq * (widthUm / Math.max(lengthUm, 1e-3)), 1e-3);
    } else {
      segKind[i] = "wire";
      rOhm = Math.max(meta.sheetResistanceOhmSq * (lengthUm / widthUm), 1e-6);
    }

    const cFf = meta.areaCapFfPerUm2 * poly.areaUm2 + meta.fringeCapFfPerUm * poly.perimeterUm;
    const cF = Math.max(cFf * 1e-15, 1e-18);

    segR[i] = rOhm;
    segC[i] = cF;
    segLen[i] = lengthUm;
    segWid[i] = widthUm;
    segLayerName[i] = meta.name;

    totalResistanceOhm += rOhm;
    groundCapacitanceF += cF;
  }

  // BFS spanning tree from rootIdx to assign segment nodes and compute Elmore delay
  const visited = new Uint8Array(n);
  const parent = new Int32Array(n).fill(-1);
  const children: number[][] = Array.from({ length: n }, () => []);
  const order: number[] = [];

  for (let start = 0; start < n; start++) {
    const seed = start === 0 ? rootIdx : start;
    if (visited[seed]) continue;
    const queue: number[] = [seed];
    visited[seed] = 1;
    if (start > 0) {
      // Disconnected island inside same net (shouldn't happen in Union-Find, safe fallback)
      parent[seed] = rootIdx;
      children[rootIdx]!.push(seed);
    }
    let head = 0;
    while (head < queue.length) {
      const u = queue[head++]!;
      order.push(u);
      for (const v of adj[u]!) {
        if (!visited[v]) {
          visited[v] = 1;
          parent[v] = u;
          children[u]!.push(v);
          queue.push(v);
        }
      }
    }
  }

  // Downstream capacitance per subtree (bottom-up)
  const downCap = new Float64Array(n);
  for (let idx = order.length - 1; idx >= 0; idx--) {
    const u = order[idx]!;
    let sum = segC[u]!;
    for (const ch of children[u]!) {
      sum += downCap[ch]!;
    }
    downCap[u] = sum;
  }

  // Elmore delay (top-down): delay to node u
  const nodeDelay = new Float64Array(n);
  let maxDelay = 0;
  for (const u of order) {
    const p = parent[u]!;
    const baseDelay = p >= 0 ? nodeDelay[p]! : 0;
    const stepDelay = (p >= 0 ? segR[u]! : 0.5 * segR[u]!) * downCap[u]!;
    const d = baseDelay + stepDelay;
    nodeDelay[u] = d;
    if (d > maxDelay) maxDelay = d;
  }

  // Emit RC segments: root segment connects netName -> netName_n1; subsequent segments connect node -> netName_n{k}
  const segments: GdsiiRcSegment[] = [];
  const nodeNameForPoly = new Map<number, string>();
  nodeNameForPoly.set(rootIdx, netName);

  let tapCounter = 1;
  const rootPoly = polygons[polygonIndices[rootIdx]!]!;
  const rootEndNode = `${netName}_n${tapCounter++}`;
  segments.push({
    id: `R_${netName}_0`,
    netName,
    kind: segKind[rootIdx]!,
    layer: rootPoly.layer,
    layerName: segLayerName[rootIdx]!,
    nodeA: netName,
    nodeB: rootEndNode,
    lengthUm: segLen[rootIdx]!,
    widthUm: segWid[rootIdx]!,
    resistanceOhm: segR[rootIdx]!,
    capacitanceF: segC[rootIdx]!,
  });

  for (let idx = 1; idx < order.length; idx++) {
    const u = order[idx]!;
    const p = parent[u]!;
    const parentNode = p === rootIdx ? rootEndNode : (nodeNameForPoly.get(p) ?? netName);
    const childNode = `${netName}_n${tapCounter++}`;
    nodeNameForPoly.set(u, childNode);
    const poly = polygons[polygonIndices[u]!]!;
    segments.push({
      id: `R_${netName}_${idx}`,
      netName,
      kind: segKind[u]!,
      layer: poly.layer,
      layerName: segLayerName[u]!,
      nodeA: parentNode,
      nodeB: childNode,
      lengthUm: segLen[u]!,
      widthUm: segWid[u]!,
      resistanceOhm: segR[u]!,
      capacitanceF: segC[u]!,
    });
  }

  return {
    segments,
    totalResistanceOhm,
    groundCapacitanceF,
    elmoreDelaySec: maxDelay,
  };
}

// ── Public API 1: extractGdsiiNets ──

/**
 * Extracts electrical nets, hierarchy-flattened TEXT net bindings, and MOSFETs
 * from a `GdsiiLibrary`, splitting `ACTIVE` diffusion regions at `POLY` gates.
 */
export function extractGdsiiNets(library: GdsiiLibrary, options?: GdsiiExtractionOptions): GdsiiExtractedNetlist {
  const cfg = resolveConfig(options);
  const flat = lowerGdsiiToGeometry(library, options);
  const topStructure = flat.topStructure || inferTopStructure(library) || "";
  const maxDepth = options?.maxDepth ?? 64;

  const flatTexts = extractFlatTexts(library, topStructure, maxDepth, flat.dbUnitToUm);
  const { signalPolygons, nwellPolygons, gates } = splitActiveAndCollectGates(flat.polygons, flat.dbUnitToUm, cfg);

  const count = signalPolygons.length;
  const uf = new UnionFind(count);

  // Group polygon indices by layer for connectivity checks
  const byLayer = new Map<number, number[]>();
  for (let i = 0; i < count; i++) {
    const layer = signalPolygons[i]!.layer;
    let list = byLayer.get(layer);
    if (!list) {
      list = [];
      byLayer.set(layer, list);
    }
    list.push(i);
  }

  // 1. Same-layer touching/overlapping polygons (NWELL already excluded from signalPolygons)
  for (const [, indices] of byLayer) {
    for (let a = 0; a < indices.length; a++) {
      const idxA = indices[a]!;
      const pA = signalPolygons[idxA]!;
      for (let b = a + 1; b < indices.length; b++) {
        const idxB = indices[b]!;
        const pB = signalPolygons[idxB]!;
        if (polygonsTouchOrOverlap(pA, pB, cfg.tol)) {
          uf.union(idxA, idxB);
        }
      }
    }
  }

  // 2. Inter-layer via connections
  const viaLayerRuleMap = new Map<number, GdsiiViaRule>();
  for (const rule of cfg.viaRules) {
    viaLayerRuleMap.set(rule.viaLayer, rule);
    const viaIndices = byLayer.get(rule.viaLayer) ?? [];
    const bottomIndices = byLayer.get(rule.bottomLayer) ?? [];
    const topIndices = byLayer.get(rule.topLayer) ?? [];
    for (const vIdx of viaIndices) {
      const vPoly = signalPolygons[vIdx]!;
      for (const bIdx of bottomIndices) {
        if (polygonsTouchOrOverlap(vPoly, signalPolygons[bIdx]!, cfg.tol)) {
          uf.union(vIdx, bIdx);
        }
      }
      for (const tIdx of topIndices) {
        if (polygonsTouchOrOverlap(vPoly, signalPolygons[tIdx]!, cfg.tol)) {
          uf.union(vIdx, tIdx);
        }
      }
    }
  }

  // 3. Group polygons into connected components
  const rootToIndices = new Map<number, number[]>();
  for (let i = 0; i < count; i++) {
    const root = uf.find(i);
    let list = rootToIndices.get(root);
    if (!list) {
      list = [];
      rootToIndices.set(root, list);
    }
    list.push(i);
  }

  // 4. Bind TEXT labels to nets (and resolve NWELL bulk labels separately)
  const rootRawLabels = new Map<number, string[]>();
  const rootNormCandidates = new Map<number, string[]>();
  const nwellLabels = new Map<number, string>();

  for (const t of flatTexts) {
    const norm = normalizeIdentifier(t.text);
    if (!norm) continue;

    if (t.layer === cfg.nwellLayer) {
      for (let wIdx = 0; wIdx < nwellPolygons.length; wIdx++) {
        const nw = nwellPolygons[wIdx]!;
        if (
          bboxesOverlapOrTouch(
            nw.bboxUm,
            { minX: t.pointUm.x, minY: t.pointUm.y, maxX: t.pointUm.x, maxY: t.pointUm.y, width: 0, height: 0 },
            cfg.tol,
          ) &&
          pointInOrOnPolygon(t.pointUm, nw.pointsUm, cfg.tol)
        ) {
          if (!nwellLabels.has(wIdx)) nwellLabels.set(wIdx, norm);
        }
      }
      continue;
    }

    // Prefer exact layer match first
    let matchedPolyIdx = -1;
    let bestArea = Infinity;
    for (let i = 0; i < count; i++) {
      const p = signalPolygons[i]!;
      if (p.layer !== t.layer) continue;
      if (
        t.pointUm.x >= p.bboxUm.minX - cfg.tol &&
        t.pointUm.x <= p.bboxUm.maxX + cfg.tol &&
        t.pointUm.y >= p.bboxUm.minY - cfg.tol &&
        t.pointUm.y <= p.bboxUm.maxY + cfg.tol &&
        pointInOrOnPolygon(t.pointUm, p.pointsUm, cfg.tol)
      ) {
        if (p.areaUm2 < bestArea) {
          bestArea = p.areaUm2;
          matchedPolyIdx = i;
        }
      }
    }

    // Fallback: match any signal polygon containing the TEXT point
    if (matchedPolyIdx === -1) {
      for (let i = 0; i < count; i++) {
        const p = signalPolygons[i]!;
        if (
          t.pointUm.x >= p.bboxUm.minX - cfg.tol &&
          t.pointUm.x <= p.bboxUm.maxX + cfg.tol &&
          t.pointUm.y >= p.bboxUm.minY - cfg.tol &&
          t.pointUm.y <= p.bboxUm.maxY + cfg.tol &&
          pointInOrOnPolygon(t.pointUm, p.pointsUm, cfg.tol)
        ) {
          if (p.areaUm2 < bestArea) {
            bestArea = p.areaUm2;
            matchedPolyIdx = i;
          }
        }
      }
    }

    if (matchedPolyIdx >= 0) {
      const root = uf.find(matchedPolyIdx);
      const rawList = rootRawLabels.get(root) ?? [];
      rawList.push(t.text);
      rootRawLabels.set(root, rawList);
      const normList = rootNormCandidates.get(root) ?? [];
      normList.push(norm);
      rootNormCandidates.set(root, normList);
    }
  }

  // Assign unique net names deterministically
  const roots = [...rootToIndices.keys()].sort((a, b) => a - b);
  const usedNames = new Set<string>();
  const rootToName = new Map<number, string>();
  let autoIdx = 0;

  // First pass: assign named nets
  for (const root of roots) {
    const candidates = rootNormCandidates.get(root);
    if (!candidates || candidates.length === 0) continue;
    const base = candidates[0]!;
    let finalName = base;
    let suffix = 1;
    while (usedNames.has(finalName)) {
      finalName = `${base}_${suffix++}`;
    }
    usedNames.add(finalName);
    rootToName.set(root, finalName);
  }

  // Second pass: assign net_0, net_1, ... to unlabeled nets
  for (const root of roots) {
    if (rootToName.has(root)) continue;
    let finalName = `net_${autoIdx++}`;
    while (usedNames.has(finalName)) {
      finalName = `net_${autoIdx++}`;
    }
    usedNames.add(finalName);
    rootToName.set(root, finalName);
  }

  const polygonNetNames = new Array<string>(count);
  const nets: GdsiiExtractedNet[] = [];

  for (let netId = 0; netId < roots.length; netId++) {
    const root = roots[netId]!;
    const polyIndices = rootToIndices.get(root)!;
    const name = rootToName.get(root)!;
    const netPolys: GdsiiFlatPolygon[] = [];
    const layerSet = new Set<number>();
    let totalAreaUm2 = 0;
    let totalPerimeterUm = 0;
    let bboxUm: GdsiiBBox | null = null;

    for (const pIdx of polyIndices) {
      polygonNetNames[pIdx] = name;
      const poly = signalPolygons[pIdx]!;
      netPolys.push(poly);
      layerSet.add(poly.layer);
      totalAreaUm2 += poly.areaUm2;
      totalPerimeterUm += poly.perimeterUm;
      bboxUm = mergeBBox(bboxUm, poly.bboxUm);
    }

    const rcInfo = computeNetSegmentsAndDelay(name, polyIndices, signalPolygons, viaLayerRuleMap, cfg);

    nets.push({
      id: netId,
      name,
      layers: [...layerSet].sort((a, b) => a - b),
      polygonIndices: polyIndices,
      polygons: netPolys,
      labels: rootRawLabels.get(root) ?? [],
      totalAreaUm2,
      totalPerimeterUm,
      groundCapacitanceF: rcInfo.groundCapacitanceF,
      totalResistanceOhm: rcInfo.totalResistanceOhm,
      elmoreDelaySec: rcInfo.elmoreDelaySec,
      bboxUm,
    });
  }

  // 5. Extract MOSFETs from gate overlaps
  const activeIndices = byLayer.get(cfg.activeLayer) ?? [];
  const mosfets: GdsiiExtractedMosfet[] = [];

  for (let gIdx = 0; gIdx < gates.length; gIdx++) {
    const g = gates[gIdx]!;
    const gatePoly = g.overlapPoly;
    const gateBBox = gatePoly.bboxUm;

    // Classify PMOS vs NMOS by NWELL overlap
    let overlappingNwellIdx = -1;
    for (let wIdx = 0; wIdx < nwellPolygons.length; wIdx++) {
      if (polygonsTouchOrOverlap(gatePoly, nwellPolygons[wIdx]!, cfg.tol)) {
        overlappingNwellIdx = wIdx;
        break;
      }
    }
    const type: "NMOS" | "PMOS" = overlappingNwellIdx >= 0 ? "PMOS" : "NMOS";
    const bulkNet = type === "PMOS" ? (nwellLabels.get(overlappingNwellIdx) ?? "VDD") : "VSS";

    const gateNet = g.polyIdx >= 0 ? (polygonNetNames[g.polyIdx] ?? "floating") : "floating";

    // Find touching split ACTIVE pieces and determine W/L orientation
    const touchingActiveNets: string[] = [];
    let xFlowTouch = 0;
    let yFlowTouch = 0;

    for (const aIdx of activeIndices) {
      const aPoly = signalPolygons[aIdx]!;
      if (!polygonsTouchOrOverlap(gatePoly, aPoly, cfg.tol)) continue;

      const aNet = polygonNetNames[aIdx] ?? "floating";
      touchingActiveNets.push(aNet);

      const ab = aPoly.bboxUm;
      if (Math.abs(ab.maxX - gateBBox.minX) <= cfg.tol || Math.abs(ab.minX - gateBBox.maxX) <= cfg.tol) {
        const yOv = Math.max(0, Math.min(ab.maxY, gateBBox.maxY) - Math.max(ab.minY, gateBBox.minY));
        xFlowTouch += yOv;
      }
      if (Math.abs(ab.maxY - gateBBox.minY) <= cfg.tol || Math.abs(ab.minY - gateBBox.maxY) <= cfg.tol) {
        const xOv = Math.max(0, Math.min(ab.maxX, gateBBox.maxX) - Math.max(ab.minX, gateBBox.minX));
        yFlowTouch += xOv;
      }
    }

    let lengthUm: number;
    let widthUm: number;
    if (xFlowTouch > yFlowTouch + cfg.tol) {
      lengthUm = gateBBox.width;
      widthUm = gateBBox.height;
    } else if (yFlowTouch > xFlowTouch + cfg.tol) {
      lengthUm = gateBBox.height;
      widthUm = gateBBox.width;
    } else {
      const polyBB = g.polyRef.bboxUm;
      const overhangY = polyBB.maxY - gateBBox.maxY + (gateBBox.minY - polyBB.minY);
      const overhangX = polyBB.maxX - gateBBox.maxX + (gateBBox.minX - polyBB.minX);
      if (overhangY > overhangX + cfg.tol) {
        lengthUm = gateBBox.width;
        widthUm = gateBBox.height;
      } else if (overhangX > overhangY + cfg.tol) {
        lengthUm = gateBBox.height;
        widthUm = gateBBox.width;
      } else {
        lengthUm = Math.min(gateBBox.width, gateBBox.height);
        widthUm = Math.max(gateBBox.width, gateBBox.height);
      }
    }

    // Resolve distinct drain and source nets
    const uniqueSd: string[] = [];
    for (const nName of touchingActiveNets) {
      if (!uniqueSd.includes(nName)) uniqueSd.push(nName);
    }

    let drainNet = "floating";
    let sourceNet = "floating";
    if (uniqueSd.length >= 2) {
      const n0 = uniqueSd[0]!;
      const n1 = uniqueSd[1]!;
      const isSupply0 =
        type === "PMOS"
          ? n0.toUpperCase() === "VDD"
          : n0.toUpperCase() === "VSS" || n0.toUpperCase() === "GND" || n0 === "0";
      const isSupply1 =
        type === "PMOS"
          ? n1.toUpperCase() === "VDD"
          : n1.toUpperCase() === "VSS" || n1.toUpperCase() === "GND" || n1 === "0";

      if (isSupply0 && !isSupply1) {
        sourceNet = n0;
        drainNet = n1;
      } else if (isSupply1 && !isSupply0) {
        sourceNet = n1;
        drainNet = n0;
      } else {
        drainNet = n0;
        sourceNet = n1;
      }
    } else if (uniqueSd.length === 1) {
      drainNet = uniqueSd[0]!;
      sourceNet = uniqueSd[0]!;
    }

    mosfets.push({
      name: `M${gIdx + 1}`,
      type,
      widthUm,
      lengthUm,
      drainNet,
      gateNet,
      sourceNet,
      bulkNet,
      gateBBoxUm: gateBBox,
      areaUm2: gatePoly.areaUm2,
    });
  }

  return {
    topStructure,
    dbUnitToUm: flat.dbUnitToUm,
    nets,
    mosfets,
    polygons: signalPolygons,
    polygonNetNames,
  };
}

// ── Public API 2: extractGdsiiMosfets ──

/**
 * Extracts CMOS MOSFET devices (`NMOS` / `PMOS`) from `POLY ∩ ACTIVE` gate regions
 * and `NWELL` classification.
 */
export function extractGdsiiMosfets(library: GdsiiLibrary, options?: GdsiiExtractionOptions): GdsiiExtractedMosfet[] {
  return extractGdsiiNets(library, options).mosfets;
}

// ── Public API 3: extractGdsiiDistributedRC ──

/**
 * Extracts per-net distributed RC segments (`R = Rs * L / W`, via resistances,
 * `Cg = Ca * A + Cf * P`), lateral same-layer coupling capacitors
 * (`Cc = eps_ox * (t * L_overlap) / s`), Elmore delays, and MOSFET devices.
 */
export function extractGdsiiDistributedRC(
  library: GdsiiLibrary,
  options?: GdsiiExtractionOptions,
): GdsiiDistributedRCResult {
  const cfg = resolveConfig(options);
  const netlist = extractGdsiiNets(library, options);
  const viaLayerRuleMap = new Map<number, GdsiiViaRule>();
  for (const rule of cfg.viaRules) {
    viaLayerRuleMap.set(rule.viaLayer, rule);
  }

  const segments: GdsiiRcSegment[] = [];
  for (const net of netlist.nets) {
    const rcInfo = computeNetSegmentsAndDelay(net.name, net.polygonIndices, netlist.polygons, viaLayerRuleMap, cfg);
    segments.push(...rcInfo.segments);
  }

  // Lateral coupling capacitance between adjacent parallel polygons on same layer, different nets
  const couplingCaps: GdsiiCouplingCap[] = [];
  const polys = netlist.polygons;
  const polyNets = netlist.polygonNetNames;
  let ccCounter = 1;

  for (let i = 0; i < polys.length; i++) {
    const pA = polys[i]!;
    if (pA.layer === cfg.nwellLayer || viaLayerRuleMap.has(pA.layer)) continue;
    const netA = polyNets[i]!;
    const a = pA.bboxUm;
    const meta = getLayerMeta(cfg.stackMap, pA.layer);

    for (let j = i + 1; j < polys.length; j++) {
      const pB = polys[j]!;
      if (pB.layer !== pA.layer) continue;
      const netB = polyNets[j]!;
      if (netA === netB) continue;

      const b = pB.bboxUm;

      // Vertical parallel run (separated horizontally in X)
      const overlapY = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
      const gapX = Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX);

      // Horizontal parallel run (separated vertically in Y)
      const overlapX = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
      const gapY = Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY);

      let overlapLengthUm = 0;
      let spacingUm = 0;
      if (overlapY > cfg.tol && gapX > cfg.tol && gapX <= cfg.couplingCutoffUm) {
        overlapLengthUm = overlapY;
        spacingUm = gapX;
      } else if (overlapX > cfg.tol && gapY > cfg.tol && gapY <= cfg.couplingCutoffUm) {
        overlapLengthUm = overlapX;
        spacingUm = gapY;
      }

      if (overlapLengthUm > cfg.tol && spacingUm > cfg.tol) {
        const capF = cfg.epsOxFPerM * ((meta.thicknessUm * overlapLengthUm) / spacingUm) * 1e-6;
        const [orderedA, orderedB] = netA <= netB ? [netA, netB] : [netB, netA];
        couplingCaps.push({
          id: `Cc${ccCounter++}`,
          netA: orderedA,
          netB: orderedB,
          layer: pA.layer,
          layerName: meta.name,
          overlapLengthUm,
          spacingUm,
          capacitanceF: capF,
        });
      }
    }
  }

  return {
    topStructure: netlist.topStructure,
    nets: netlist.nets,
    segments,
    couplingCaps,
    mosfets: netlist.mosfets,
  };
}

// ── Public API 4: gdsiiToSpiceNetlist ──

function formatSpiceDim(um: number): string {
  return `${Number(um.toFixed(6))}u`;
}

function formatSpiceValue(val: number): string {
  if (val === 0) return "0";
  if (Math.abs(val) < 1e-3 || Math.abs(val) >= 1e5) {
    return val.toExponential(4);
  }
  return Number(val.toPrecision(6)).toString();
}

/**
 * Generates a complete extracted SPICE netlist with MOSFET instances, distributed RC
 * pi-network resistors and ground capacitors, lateral coupling capacitors, and Level-1 `.model` cards.
 */
export function gdsiiToSpiceNetlist(library: GdsiiLibrary, options?: GdsiiExtractionOptions): string {
  const cfg = resolveConfig(options);
  const rc = extractGdsiiDistributedRC(library, options);
  const lines: string[] = [];

  lines.push(`* GDSII Extracted Netlist: ${rc.topStructure || library.name || "TOP"}`);
  lines.push(
    `* Nets: ${rc.nets.length}, MOSFETs: ${rc.mosfets.length}, RC Segments: ${rc.segments.length}, Coupling Caps: ${rc.couplingCaps.length}`,
  );
  lines.push("");

  if (rc.mosfets.length > 0) {
    lines.push("* Extracted MOSFET Devices");
    for (const m of rc.mosfets) {
      lines.push(
        `${m.name} ${m.drainNet} ${m.gateNet} ${m.sourceNet} ${m.bulkNet} ${m.type} W=${formatSpiceDim(m.widthUm)} L=${formatSpiceDim(m.lengthUm)}`,
      );
    }
    lines.push("");
  }

  if (rc.segments.length > 0) {
    lines.push("* Distributed RC Pi-Network Segments");
    let rIdx = 1;
    let cIdx = 1;
    for (const seg of rc.segments) {
      lines.push(
        `R${rIdx++} ${seg.nodeA} ${seg.nodeB} ${formatSpiceValue(seg.resistanceOhm)} ; ${seg.layerName} (${seg.kind})`,
      );
      const halfCap = Math.max(0.5 * seg.capacitanceF, 1e-18);
      lines.push(`C${cIdx++} ${seg.nodeA} 0 ${formatSpiceValue(halfCap)}`);
      lines.push(`C${cIdx++} ${seg.nodeB} 0 ${formatSpiceValue(halfCap)}`);
    }
    lines.push("");
  }

  if (rc.couplingCaps.length > 0) {
    lines.push("* Lateral Interconnect Coupling Capacitors");
    for (const cc of rc.couplingCaps) {
      lines.push(
        `${cc.id} ${cc.netA} ${cc.netB} ${formatSpiceValue(cc.capacitanceF)} ; ${cc.layerName} L=${formatSpiceDim(cc.overlapLengthUm)} s=${formatSpiceDim(cc.spacingUm)}`,
      );
    }
    lines.push("");
  }

  lines.push("* Level-1 MOS Device Models");
  lines.push(`.model NMOS NMOS LEVEL=1 VTO=${cfg.nmosVthVolts} KP=${cfg.nmosKp} LAMBDA=${cfg.lambda}`);
  lines.push(`.model PMOS PMOS LEVEL=1 VTO=${cfg.pmosVthVolts} KP=${cfg.pmosKp} LAMBDA=${cfg.lambda}`);
  lines.push(".end");

  return lines.join("\n");
}

// ── Public API 5: lowerGdsiiNetlistToDae & gdsiiNetlistToDae ──

function addDaeNamedVar(
  builder: IDaeBuilder,
  name: string,
  type: VarType,
  variability: Variability,
  causality: Causality,
  startVal = 0.0,
): { varIdx: number; nameExpr: number } {
  const bridge = builder as Partial<DAEBuilder>;
  if (bridge.interner) {
    const nameId = bridge.interner.intern(name);
    const varIdx = builder.addVariable(nameId, type, variability, causality, startVal);
    const nameExpr = builder.addName(nameId);
    return { varIdx, nameExpr };
  }
  const varIdx = builder.addVariable(name, type, variability, causality, startVal);
  const nameExpr = builder.addName(varIdx);
  return { varIdx, nameExpr };
}

function sumTerms(builder: IDaeBuilder, terms: readonly number[]): number {
  if (terms.length === 0) return builder.addRealLiteral(0.0);
  let acc = terms[0]!;
  for (let i = 1; i < terms.length; i++) {
    acc = builder.addBinaryExpr(BinOp.Add, acc, terms[i]!);
  }
  return acc;
}

/**
 * Lowers extracted GDSII netlist RC pi-network ODEs, lateral coupling currents,
 * and Level-1 MOSFET drain-current equations into an `IDaeBuilder`.
 */
export function lowerGdsiiNetlistToDae(
  builder: IDaeBuilder,
  library: GdsiiLibrary,
  options?: GdsiiExtractionOptions,
): GdsiiNetlistDaeResult {
  const cfg = resolveConfig(options);
  const netlist = extractGdsiiNets(library, options);
  const distributedRc = extractGdsiiDistributedRC(library, options);
  const modelName = options?.modelName ?? (netlist.topStructure || library.name || "GdsiiNetlist");

  let varCount = 0;
  let eqCount = 0;

  // Supply parameters
  const vddParam = addDaeNamedVar(builder, "V_dd", VarType.Real, Variability.Parameter, Causality.Input, cfg.vddVolts);
  const vssParam = addDaeNamedVar(builder, "V_ss", VarType.Real, Variability.Parameter, Causality.Input, 0.0);
  varCount += 2;

  // Collect all electrical nodes across segments, coupling caps, and MOSFETs
  const allNodes = new Set<string>();
  const nodePiCap = new Map<string, number>();

  for (const net of netlist.nets) {
    allNodes.add(net.name);
  }
  for (const seg of distributedRc.segments) {
    allNodes.add(seg.nodeA);
    allNodes.add(seg.nodeB);
    const halfCap = Math.max(0.5 * seg.capacitanceF, 1e-18);
    nodePiCap.set(seg.nodeA, (nodePiCap.get(seg.nodeA) ?? 0) + halfCap);
    nodePiCap.set(seg.nodeB, (nodePiCap.get(seg.nodeB) ?? 0) + halfCap);
  }
  for (const cc of distributedRc.couplingCaps) {
    allNodes.add(cc.netA);
    allNodes.add(cc.netB);
  }
  for (const m of distributedRc.mosfets) {
    allNodes.add(m.drainNet);
    allNodes.add(m.gateNet);
    allNodes.add(m.sourceNet);
    allNodes.add(m.bulkNet);
  }

  // Declare voltage variable V_<node> for every node
  const nodeVoltageExpr = new Map<string, number>();
  const sortedNodes = [...allNodes].sort();
  for (const node of sortedNodes) {
    const upper = node.toUpperCase();
    const isVdd = upper === "VDD" || upper.startsWith("VDD_");
    const initV = isVdd ? cfg.vddVolts : 0.0;
    const isPrimary = netlist.nets.some((n) => n.name === node);
    const vInfo = addDaeNamedVar(
      builder,
      `V_${node}`,
      VarType.Real,
      Variability.Continuous,
      isPrimary ? Causality.Output : Causality.Local,
      initV,
    );
    nodeVoltageExpr.set(node, vInfo.nameExpr);
    varCount += 1;
  }

  // Accumulate KCL current terms entering each node: C_node * der(V_node) = sum(currents entering node)
  const nodeInflowTerms = new Map<string, number[]>();
  const pushInflow = (node: string, exprId: number): void => {
    let list = nodeInflowTerms.get(node);
    if (!list) {
      list = [];
      nodeInflowTerms.set(node, list);
    }
    list.push(exprId);
  };

  // 1. Resistive pi-network segment currents: (V_b - V_a) / R into nodeA, (V_a - V_b) / R into nodeB
  for (const seg of distributedRc.segments) {
    const vA = nodeVoltageExpr.get(seg.nodeA)!;
    const vB = nodeVoltageExpr.get(seg.nodeB)!;
    const rLit = builder.addRealLiteral(Math.max(seg.resistanceOhm, 1e-6));
    const iAB = builder.addBinaryExpr(BinOp.Div, builder.addBinaryExpr(BinOp.Sub, vB, vA), rLit);
    const iBA = builder.addUnaryExpr(UnaryOp.Negate, iAB);
    pushInflow(seg.nodeA, iAB);
    pushInflow(seg.nodeB, iBA);
  }

  // 2. Lateral coupling capacitor currents: Cc * der(V_a - V_b)
  for (const cc of distributedRc.couplingCaps) {
    const vA = nodeVoltageExpr.get(cc.netA)!;
    const vB = nodeVoltageExpr.get(cc.netB)!;
    const ccLit = builder.addRealLiteral(cc.capacitanceF);
    const dv = builder.addBinaryExpr(BinOp.Sub, vA, vB);
    const derDv = builder.addDer(dv);
    const iCc = builder.addBinaryExpr(BinOp.Mul, ccLit, derDv);
    // Current leaving netA into Cc -> negative inflow on netA, positive inflow on netB
    pushInflow(cc.netA, builder.addUnaryExpr(UnaryOp.Negate, iCc));
    pushInflow(cc.netB, iCc);
  }

  // 3. Level-1 MOSFET drain-current algebraic equations + KCL coupling
  for (const m of distributedRc.mosfets) {
    const iVar = addDaeNamedVar(builder, `I_${m.name}`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    varCount += 1;

    const vD = nodeVoltageExpr.get(m.drainNet)!;
    const vG = nodeVoltageExpr.get(m.gateNet)!;
    const vS = nodeVoltageExpr.get(m.sourceNet)!;

    const isPmos = m.type === "PMOS";
    const kp = isPmos ? cfg.pmosKp : cfg.nmosKp;
    const absVth = Math.abs(isPmos ? cfg.pmosVthVolts : cfg.nmosVthVolts);
    const beta = kp * (m.widthUm / Math.max(m.lengthUm, 1e-4));

    const vgs = isPmos ? builder.addBinaryExpr(BinOp.Sub, vS, vG) : builder.addBinaryExpr(BinOp.Sub, vG, vS);
    const vds = isPmos ? builder.addBinaryExpr(BinOp.Sub, vS, vD) : builder.addBinaryExpr(BinOp.Sub, vD, vS);

    const vov = builder.addBinaryExpr(BinOp.Sub, vgs, builder.addRealLiteral(absVth));
    const zeroLit = builder.addRealLiteral(0.0);
    const halfLit = builder.addRealLiteral(0.5);
    const oneLit = builder.addRealLiteral(1.0);
    const betaLit = builder.addRealLiteral(beta);
    const lambdaLit = builder.addRealLiteral(cfg.lambda);

    const modFactor = builder.addBinaryExpr(BinOp.Add, oneLit, builder.addBinaryExpr(BinOp.Mul, lambdaLit, vds));

    // Cutoff: Vov <= 0 -> 0
    const condCutoff = builder.addBinaryExpr(BinOp.Lte, vov, zeroLit);
    // Triode: Vds < Vov -> beta * (Vov * Vds - 0.5 * Vds^2) * (1 + lambda * Vds)
    const condLinear = builder.addBinaryExpr(BinOp.Lt, vds, vov);
    const vovVds = builder.addBinaryExpr(BinOp.Mul, vov, vds);
    const halfVdsSq = builder.addBinaryExpr(BinOp.Mul, halfLit, builder.addBinaryExpr(BinOp.Mul, vds, vds));
    const linearCore = builder.addBinaryExpr(BinOp.Mul, betaLit, builder.addBinaryExpr(BinOp.Sub, vovVds, halfVdsSq));
    const linearCurrent = builder.addBinaryExpr(BinOp.Mul, linearCore, modFactor);

    // Saturation: 0.5 * beta * Vov^2 * (1 + lambda * Vds)
    const satCore = builder.addBinaryExpr(
      BinOp.Mul,
      builder.addBinaryExpr(BinOp.Mul, halfLit, betaLit),
      builder.addBinaryExpr(BinOp.Mul, vov, vov),
    );
    const satCurrent = builder.addBinaryExpr(BinOp.Mul, satCore, modFactor);

    const activeCurrent = builder.addIfElse(condLinear, linearCurrent, satCurrent);
    const channelCurrent = builder.addIfElse(condCutoff, zeroLit, activeCurrent);

    builder.addEquation(EqKind.Simple, iVar.nameExpr, channelCurrent);
    eqCount += 1;

    if (isPmos) {
      // Source-to-drain current leaves source, enters drain
      pushInflow(m.sourceNet, builder.addUnaryExpr(UnaryOp.Negate, iVar.nameExpr));
      pushInflow(m.drainNet, iVar.nameExpr);
    } else {
      // Drain-to-source current leaves drain, enters source
      pushInflow(m.drainNet, builder.addUnaryExpr(UnaryOp.Negate, iVar.nameExpr));
      pushInflow(m.sourceNet, iVar.nameExpr);
    }
  }

  // 4. Emit per-node RC pi-network differential equations: C_node * der(V_node) = sum(currents)
  for (const node of sortedNodes) {
    const vExpr = nodeVoltageExpr.get(node)!;
    const upper = node.toUpperCase();
    const cVal = Math.max(nodePiCap.get(node) ?? 1e-15, 1e-18);

    // Weak supply clamping conductance for primary supply/ground rails so system is well-posed
    if (upper === "VDD") {
      const gSup = builder.addRealLiteral(1.0); // 1 Ohm source impedance
      const supCurr = builder.addBinaryExpr(
        BinOp.Div,
        builder.addBinaryExpr(BinOp.Sub, vddParam.nameExpr, vExpr),
        gSup,
      );
      pushInflow(node, supCurr);
    } else if (upper === "VSS" || upper === "GND" || upper === "0") {
      const gSup = builder.addRealLiteral(1.0);
      const supCurr = builder.addBinaryExpr(
        BinOp.Div,
        builder.addBinaryExpr(BinOp.Sub, vssParam.nameExpr, vExpr),
        gSup,
      );
      pushInflow(node, supCurr);
    }

    const lhs = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(cVal), builder.addDer(vExpr));
    const rhs = sumTerms(builder, nodeInflowTerms.get(node) ?? []);
    builder.addEquation(EqKind.Simple, lhs, rhs);
    eqCount += 1;
  }

  return {
    modelName,
    netlist,
    distributedRc,
    variableCount: varCount,
    equationCount: eqCount,
  };
}

/**
 * Convenience wrapper that creates a `DAEBuilder` and lowers a `GdsiiLibrary` netlist into it.
 */
export function gdsiiNetlistToDae(library: GdsiiLibrary, options?: GdsiiExtractionOptions): DAEBuilder {
  const modelName = (options?.modelName || library.name || "GdsiiNetlist").replace(/[^A-Za-z0-9_]/g, "_");
  const builder = new DAEBuilder(undefined, modelName);
  lowerGdsiiNetlistToDae(builder, library, { ...options, modelName });
  return builder;
}

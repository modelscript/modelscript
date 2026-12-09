// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — 3D Spatial Architecture Extractor for CAD & Digital-Twin Viewers.
 *
 * Extracts SysML v2 `part def` and `part` hierarchies along with spatial/geometry attributes
 * (`length`, `width`, `height`, `radius`, `diameter`, `boundingBox`, `mass`, `position`,
 * `x`, `y`, `z`, `rotation`, `port` attachments, sensor FOV/range/boresight attributes, and
 * `envelope`/`keepOut` hints) into 3D `CadComponent`-compatible descriptors backed by clean
 * watertight procedural box, cylinder, cone, and frustum meshes, plus spatial clash analysis
 * and deterministic exploded-view positioning.
 */

import { collectCstLeaves, parseSysmlSource, type SysmlCstNode } from "./cst-utils.js";

export interface Sysml2ProceduralMeshData {
  vertices: number[];
  indices: number[];
  normals: number[];
  color?: [number, number, number, number] | undefined;
}

export interface Sysml2CadPort {
  name: string;
  port: {
    feature: string;
    offsetPosition?: [number, number, number] | undefined;
  };
}

export interface Sysml2SensorFovSpec {
  halfAngleDeg?: number | undefined;
  horizontalFovDeg?: number | undefined;
  verticalFovDeg?: number | undefined;
  minRange?: number | undefined;
  maxRange: number;
  boresight: [number, number, number];
}

export interface Sysml2CadComponent {
  name: string;
  cad: {
    uri: string;
    position?: [number, number, number] | undefined;
    rotation?: [number, number, number] | undefined;
    scale?: [number, number, number] | undefined;
  };
  proceduralMesh: Sysml2ProceduralMeshData;
  shapeType: "box" | "cylinder" | "cone" | "frustum";
  kind?: "part" | "sensor-fov" | "envelope" | undefined;
  parentComponent?: string | undefined;
  parentPath?: string | undefined;
  sourceLine?: number | undefined;
  sensorFov?: Sysml2SensorFovSpec | undefined;
  dimensions: [number, number, number];
  mass?: number | undefined;
  partType?: string | undefined;
  ports: Sysml2CadPort[];
  dynamicBindings: unknown[];
}

export interface Sysml2PartClash {
  kind: "clash";
  partA: string;
  partB: string;
  sourceLineA?: number | undefined;
  sourceLineB?: number | undefined;
  penetrationDepth: number;
  overlapCenter: [number, number, number];
  overlapExtents: [number, number, number];
}

export interface Sysml2EnvelopeBreach {
  kind: "envelope-breach";
  childPart: string;
  parentPart: string;
  sourceLineChild?: number | undefined;
  sourceLineParent?: number | undefined;
  breachAxis: "x" | "y" | "z";
  excessDistance: number;
  childCenter: [number, number, number];
  childExtents: [number, number, number];
}

export type Sysml2SpatialClashItem = Sysml2PartClash | Sysml2EnvelopeBreach;

export interface Sysml2SpatialClashReport {
  clashes: Sysml2PartClash[];
  envelopeBreaches: Sysml2EnvelopeBreach[];
  items: Sysml2SpatialClashItem[];
  totalCount: number;
  hasClashes: boolean;
}

export interface Sysml2CadScene {
  components: Sysml2CadComponent[];
  clashes: Sysml2SpatialClashReport;
}

// ── Procedural Triangle Mesh Generators ──────────────────────────────────────

/**
 * Generates a watertight, outward-facing triangulated box centered at the origin
 * with extents `(sx, sy, sz)` along `(X, Y, Z)`.
 */
export function buildProceduralBoxMesh(
  sx: number,
  sy: number,
  sz: number,
  color: [number, number, number, number] = [0.28, 0.56, 0.82, 1.0],
): Sysml2ProceduralMeshData {
  const hx = Math.max(1e-3, Math.abs(sx)) * 0.5;
  const hy = Math.max(1e-3, Math.abs(sy)) * 0.5;
  const hz = Math.max(1e-3, Math.abs(sz)) * 0.5;

  const faces: Array<{ n: [number, number, number]; corners: [number, number, number][] }> = [
    // +X
    {
      n: [1, 0, 0],
      corners: [
        [hx, -hy, hz],
        [hx, -hy, -hz],
        [hx, hy, -hz],
        [hx, hy, hz],
      ],
    },
    // -X
    {
      n: [-1, 0, 0],
      corners: [
        [-hx, -hy, -hz],
        [-hx, -hy, hz],
        [-hx, hy, hz],
        [-hx, hy, -hz],
      ],
    },
    // +Y
    {
      n: [0, 1, 0],
      corners: [
        [-hx, hy, hz],
        [hx, hy, hz],
        [hx, hy, -hz],
        [-hx, hy, -hz],
      ],
    },
    // -Y
    {
      n: [0, -1, 0],
      corners: [
        [-hx, -hy, -hz],
        [hx, -hy, -hz],
        [hx, -hy, hz],
        [-hx, -hy, hz],
      ],
    },
    // +Z
    {
      n: [0, 0, 1],
      corners: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    // -Z
    {
      n: [0, 0, -1],
      corners: [
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [hx, hy, -hz],
      ],
    },
  ];

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let f = 0; f < faces.length; f++) {
    const face = faces[f]!;
    const base = f * 4;
    for (const c of face.corners) {
      vertices.push(c[0], c[1], c[2]);
      normals.push(face.n[0], face.n[1], face.n[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  return { vertices, indices, normals, color };
}

/**
 * Generates a watertight triangulated cylinder aligned with the Y-axis,
 * centered at the origin with given `radius` and `height`.
 */
export function buildProceduralCylinderMesh(
  radius: number,
  height: number,
  color: [number, number, number, number] = [0.35, 0.65, 0.78, 1.0],
  segments = 24,
): Sysml2ProceduralMeshData {
  const r = Math.max(1e-3, Math.abs(radius));
  const hy = Math.max(1e-3, Math.abs(height)) * 0.5;
  const segs = Math.max(8, Math.floor(segments));

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  // Side surface
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    const cx = Math.cos(theta);
    const cz = Math.sin(theta);
    vertices.push(r * cx, -hy, r * cz);
    normals.push(cx, 0, cz);
    vertices.push(r * cx, hy, r * cz);
    normals.push(cx, 0, cz);
  }
  for (let i = 0; i < segs; i++) {
    const b0 = i * 2;
    const t0 = b0 + 1;
    const b1 = b0 + 2;
    const t1 = b0 + 3;
    indices.push(b0, b1, t1, b0, t1, t0);
  }

  // Top cap (+Y)
  const topCenterIdx = vertices.length / 3;
  vertices.push(0, hy, 0);
  normals.push(0, 1, 0);
  const topRingStart = vertices.length / 3;
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    vertices.push(r * Math.cos(theta), hy, r * Math.sin(theta));
    normals.push(0, 1, 0);
  }
  for (let i = 0; i < segs; i++) {
    indices.push(topCenterIdx, topRingStart + i + 1, topRingStart + i);
  }

  // Bottom cap (-Y)
  const botCenterIdx = vertices.length / 3;
  vertices.push(0, -hy, 0);
  normals.push(0, -1, 0);
  const botRingStart = vertices.length / 3;
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    vertices.push(r * Math.cos(theta), -hy, r * Math.sin(theta));
    normals.push(0, -1, 0);
  }
  for (let i = 0; i < segs; i++) {
    indices.push(botCenterIdx, botRingStart + i, botRingStart + i + 1);
  }

  return { vertices, indices, normals, color };
}

/**
 * Generates a watertight triangulated sensor FOV cone aligned along `+Z`,
 * with its apex at the origin `(0, 0, 0)` and circular base at `z = range`.
 * Defaults to translucent cyan alpha (`0.22`) for optical/radar FOV cones.
 */
export function buildProceduralConeMesh(
  halfAngleDeg: number,
  range: number,
  color: [number, number, number, number] = [0.16, 0.78, 0.94, 0.22],
  segments = 24,
): Sysml2ProceduralMeshData {
  const clampedHalf = Math.max(0.5, Math.min(89, Math.abs(halfAngleDeg)));
  const halfRad = (clampedHalf * Math.PI) / 180;
  const len = Math.max(1e-3, Math.abs(range));
  const r = Math.max(1e-4, len * Math.tan(halfRad));
  const segs = Math.max(8, Math.floor(segments));

  const slant = Math.hypot(r, len);
  const cosAlpha = len / slant;
  const sinAlpha = r / slant;

  const ringX: number[] = [];
  const ringY: number[] = [];
  const dirX: number[] = [];
  const dirY: number[] = [];
  for (let i = 0; i < segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    const cx = Math.cos(theta);
    const cy = Math.sin(theta);
    dirX.push(cx);
    dirY.push(cy);
    ringX.push(r * cx);
    ringY.push(r * cy);
  }

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  // Side triangles: (apex, p1, p0) gives outward normals (+r*cos, +r*sin, -sinAlpha)
  for (let i = 0; i < segs; i++) {
    const next = (i + 1) % segs;
    const n0x = dirX[i]! * cosAlpha;
    const n0y = dirY[i]! * cosAlpha;
    const n1x = dirX[next]! * cosAlpha;
    const n1y = dirY[next]! * cosAlpha;
    const midX = n0x + n1x;
    const midY = n0y + n1y;
    const midZ = -2 * sinAlpha;
    const midLen = Math.hypot(midX, midY, midZ) || 1;

    const base = vertices.length / 3;
    // apex
    vertices.push(0, 0, 0);
    normals.push(midX / midLen, midY / midLen, midZ / midLen);
    // p1
    vertices.push(ringX[next]!, ringY[next]!, len);
    normals.push(n1x, n1y, -sinAlpha);
    // p0
    vertices.push(ringX[i]!, ringY[i]!, len);
    normals.push(n0x, n0y, -sinAlpha);

    indices.push(base, base + 1, base + 2);
  }

  // Base cap at z = len (+Z outward normal)
  const capCenterIdx = vertices.length / 3;
  vertices.push(0, 0, len);
  normals.push(0, 0, 1);

  const capRingStart = vertices.length / 3;
  for (let i = 0; i < segs; i++) {
    vertices.push(ringX[i]!, ringY[i]!, len);
    normals.push(0, 0, 1);
  }
  for (let i = 0; i < segs; i++) {
    const next = (i + 1) % segs;
    indices.push(capCenterIdx, capRingStart + i, capRingStart + next);
  }

  return { vertices, indices, normals, color };
}

/**
 * Generates a watertight triangulated rectangular sensor FOV frustum aligned along `+Z`
 * spanning `[nearRange, farRange]` with horizontal/vertical full FOV angles in degrees.
 * Defaults to translucent cyan alpha (`0.22`) for camera/LiDAR FOV volumes.
 */
export function buildProceduralFrustumMesh(
  hFovDeg: number,
  vFovDeg: number,
  nearRange: number,
  farRange: number,
  color: [number, number, number, number] = [0.16, 0.78, 0.94, 0.22],
): Sysml2ProceduralMeshData {
  const hRad = (Math.max(1, Math.min(175, Math.abs(hFovDeg))) * Math.PI) / 180;
  const vRad = (Math.max(1, Math.min(175, Math.abs(vFovDeg))) * Math.PI) / 180;
  const znRaw = Math.max(0, Math.abs(nearRange));
  const zf = Math.max(znRaw + 1e-3, Math.abs(farRange));
  const tanH = Math.tan(hRad * 0.5);
  const tanV = Math.tan(vRad * 0.5);

  const hfx = zf * tanH;
  const hfy = zf * tanV;
  const f0: [number, number, number] = [-hfx, -hfy, zf];
  const f1: [number, number, number] = [hfx, -hfy, zf];
  const f2: [number, number, number] = [hfx, hfy, zf];
  const f3: [number, number, number] = [-hfx, hfy, zf];

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const acx = c[0] - a[0];
    const acy = c[1] - a[1];
    const acz = c[2] - a[2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    const base = vertices.length / 3;
    vertices.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    normals.push(nx / nLen, ny / nLen, nz / nLen, nx / nLen, ny / nLen, nz / nLen, nx / nLen, ny / nLen, nz / nLen);
    indices.push(base, base + 1, base + 2);
  };

  const pushQuad = (
    c0: [number, number, number],
    c1: [number, number, number],
    c2: [number, number, number],
    c3: [number, number, number],
  ) => {
    pushTri(c0, c1, c2);
    pushTri(c0, c2, c3);
  };

  if (znRaw <= 1e-6) {
    // 4-sided pyramid with apex at origin
    const apex: [number, number, number] = [0, 0, 0];
    pushQuad(f0, f1, f2, f3); // +Z far cap
    pushTri(apex, f2, f1); // +X
    pushTri(apex, f3, f2); // +Y
    pushTri(apex, f0, f3); // -X
    pushTri(apex, f1, f0); // -Y
  } else {
    const hnx = znRaw * tanH;
    const hny = znRaw * tanV;
    const n0: [number, number, number] = [-hnx, -hny, znRaw];
    const n1: [number, number, number] = [hnx, -hny, znRaw];
    const n2: [number, number, number] = [hnx, hny, znRaw];
    const n3: [number, number, number] = [-hnx, hny, znRaw];

    pushQuad(n1, n0, n3, n2); // -Z near cap
    pushQuad(f0, f1, f2, f3); // +Z far cap
    pushQuad(n1, n2, f2, f1); // +X
    pushQuad(n3, n0, f0, f3); // -X
    pushQuad(n2, n3, f3, f2); // +Y
    pushQuad(n0, n1, f1, f0); // -Y
  }

  return { vertices, indices, normals, color };
}

// ── Spatial Attribute Extraction Helpers ─────────────────────────────────────

interface SpatialAttrs {
  length?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  radius?: number | undefined;
  mass?: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  z?: number | undefined;
  rotation?: [number, number, number] | undefined;
  shapeHint?: "box" | "cylinder" | undefined;
  ports: string[];
  // Sensor / optical FOV attributes
  fovDeg?: number | undefined;
  halfAngleDeg?: number | undefined;
  horizontalFovDeg?: number | undefined;
  verticalFovDeg?: number | undefined;
  minRange?: number | undefined;
  maxRange?: number | undefined;
  boresight?: [number, number, number] | undefined;
  // Packaging envelope / keep-out hints
  envelope?: boolean | undefined;
  keepOut?: boolean | undefined;
  // Source & hierarchy metadata
  sourceLine?: number | undefined;
  parentPath?: string | undefined;
}

interface ExtractedPartNode {
  name: string;
  kind: "def" | "usage";
  typeName?: string | undefined;
  sourceLine?: number | undefined;
  attrs: SpatialAttrs;
  children: ExtractedPartNode[];
}

const SUBSYSTEM_PALETTE: ReadonlyArray<[number, number, number, number]> = [
  [0.24, 0.54, 0.84, 1.0], // Steel blue
  [0.2, 0.68, 0.58, 1.0], // Teal
  [0.86, 0.56, 0.22, 1.0], // Amber
  [0.54, 0.44, 0.78, 1.0], // Indigo
  [0.78, 0.36, 0.4, 1.0], // Terracotta
  [0.36, 0.68, 0.38, 1.0], // Sage green
  [0.64, 0.52, 0.38, 1.0], // Warm bronze
  [0.32, 0.64, 0.76, 1.0], // Slate cyan
];

function unitToMetersScale(unitRaw?: string): number {
  if (!unitRaw) return 1.0;
  const u = unitRaw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  switch (u) {
    case "mm":
    case "millimeter":
    case "millimeters":
      return 0.001;
    case "cm":
    case "centimeter":
    case "centimeters":
      return 0.01;
    case "dm":
      return 0.1;
    case "m":
    case "meter":
    case "meters":
      return 1.0;
    case "km":
      return 1000.0;
    case "in":
    case "inch":
    case "inches":
      return 0.0254;
    case "ft":
    case "foot":
    case "feet":
      return 0.3048;
    default:
      return 1.0;
  }
}

function unitToKilogramsScale(unitRaw?: string): number {
  if (!unitRaw) return 1.0;
  const u = unitRaw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  switch (u) {
    case "mg":
      return 1e-6;
    case "g":
    case "gram":
    case "grams":
      return 0.001;
    case "kg":
    case "kilogram":
    case "kilograms":
      return 1.0;
    case "t":
    case "tonne":
    case "tonnes":
      return 1000.0;
    case "lb":
    case "lbs":
      return 0.45359237;
    default:
      return 1.0;
  }
}

function parseNumericWithUnit(exprText: string, isMass = false): number | undefined {
  const m = exprText.match(/([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(?:\[\s*([A-Za-z_]+)\s*\])?/);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (Number.isNaN(val)) return undefined;
  const scale = isMass ? unitToKilogramsScale(m[2]) : unitToMetersScale(m[2]);
  return val * scale;
}

function parseAngleDeg(exprText: string): number | undefined {
  const m = exprText.match(/([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(?:\[\s*([A-Za-z_]+)\s*\])?/);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (Number.isNaN(val)) return undefined;
  const u = (m[2] ?? "").trim().toLowerCase();
  if (u === "rad" || u === "radian" || u === "radians") {
    return (val * 180) / Math.PI;
  }
  return val;
}

function parseVector3WithUnit(exprText: string, applyLengthUnit = true): [number, number, number] | undefined {
  // Matches `(x, y, z)` or `[x, y, z]` with optional trailing `[unit]`
  const vecMatch = exprText.match(
    /[([]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*[)\]]\s*(?:\[\s*([A-Za-z_]+)\s*\])?/,
  );
  if (!vecMatch) return undefined;
  const x = Number(vecMatch[1]);
  const y = Number(vecMatch[2]);
  const z = Number(vecMatch[3]);
  if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) return undefined;
  const scale = applyLengthUnit ? unitToMetersScale(vecMatch[4]) : 1.0;
  return [x * scale, y * scale, z * scale];
}

function normalizeVec3(v: [number, number, number]): [number, number, number] | undefined {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-9) return undefined;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function parseBooleanLiteral(exprText: string): boolean | undefined {
  const cleaned = exprText
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  if (cleaned === "true" || cleaned === "1" || cleaned === "yes") return true;
  if (cleaned === "false" || cleaned === "0" || cleaned === "no") return false;
  return undefined;
}

function applyAttributeToSpatial(attrs: SpatialAttrs, rawName: string, rawValue: string): void {
  const key = rawName.trim().toLowerCase().replace(/^.*::/, "").replace(/^.*\./, "");
  const valText = rawValue.trim();
  if (!key || !valText) return;

  if (key === "boundingbox" || key === "bbox" || key === "dimensions" || key === "size" || key === "extents") {
    const vec = parseVector3WithUnit(valText);
    if (vec) {
      attrs.length = Math.abs(vec[0]);
      attrs.width = Math.abs(vec[1]);
      attrs.height = Math.abs(vec[2]);
      return;
    }
  }

  if (key === "position" || key === "origin" || key === "center" || key === "location" || key === "pos") {
    const vec = parseVector3WithUnit(valText);
    if (vec) {
      attrs.x = vec[0];
      attrs.y = vec[1];
      attrs.z = vec[2];
      return;
    }
  }

  if (key === "rotation" || key === "orientation" || key === "euler") {
    const vec = parseVector3WithUnit(valText, false);
    if (vec) {
      attrs.rotation = vec;
      return;
    }
  }

  if (key === "boresight" || key === "direction" || key === "sensoraxis" || key === "opticalaxis" || key === "aim") {
    const vec = parseVector3WithUnit(valText, false);
    const norm = vec ? normalizeVec3(vec) : undefined;
    if (norm) {
      attrs.boresight = norm;
      return;
    }
  }

  if (key === "envelope" || key === "isenvelope") {
    const vec = parseVector3WithUnit(valText);
    if (vec) {
      attrs.envelope = true;
      if (attrs.length === undefined) attrs.length = Math.abs(vec[0]);
      if (attrs.width === undefined) attrs.width = Math.abs(vec[1]);
      if (attrs.height === undefined) attrs.height = Math.abs(vec[2]);
      return;
    }
    const boolVal = parseBooleanLiteral(valText);
    if (boolVal !== undefined) {
      attrs.envelope = boolVal;
      return;
    }
  }

  if (key === "keepout" || key === "iskeepout" || key === "keepoutzone") {
    const vec = parseVector3WithUnit(valText);
    if (vec) {
      attrs.keepOut = true;
      attrs.envelope = true;
      if (attrs.length === undefined) attrs.length = Math.abs(vec[0]);
      if (attrs.width === undefined) attrs.width = Math.abs(vec[1]);
      if (attrs.height === undefined) attrs.height = Math.abs(vec[2]);
      return;
    }
    const boolVal = parseBooleanLiteral(valText);
    if (boolVal !== undefined) {
      attrs.keepOut = boolVal;
      if (boolVal) attrs.envelope = true;
      return;
    }
  }

  if (key === "kind" || key === "role" || key === "packagingkind") {
    const lowerVal = valText.toLowerCase();
    if (lowerVal.includes("keepout") || lowerVal.includes("keep-out")) {
      attrs.keepOut = true;
      attrs.envelope = true;
    } else if (lowerVal.includes("envelope")) {
      attrs.envelope = true;
    }
    return;
  }

  if (key === "shape" || key === "geometry" || key === "geometrytype") {
    const lowerVal = valText.toLowerCase();
    if (lowerVal.includes("cyl")) attrs.shapeHint = "cylinder";
    else if (lowerVal.includes("box") || lowerVal.includes("cube")) attrs.shapeHint = "box";
    return;
  }

  if (key === "mass" || key === "m" || key === "weight") {
    const num = parseNumericWithUnit(valText, true);
    if (num !== undefined && num >= 0) attrs.mass = num;
    return;
  }

  if (key === "fov" || key === "fovdeg" || key === "fieldofview") {
    const deg = parseAngleDeg(valText);
    if (deg !== undefined && deg > 0) {
      attrs.fovDeg = deg;
      if (attrs.halfAngleDeg === undefined) attrs.halfAngleDeg = deg * 0.5;
    }
    return;
  }

  if (key === "halfangledeg" || key === "halfangle" || key === "halffov" || key === "halffovdeg") {
    const deg = parseAngleDeg(valText);
    if (deg !== undefined && deg > 0) {
      attrs.halfAngleDeg = deg;
    }
    return;
  }

  if (key === "horizontalfov" || key === "horizontalfovdeg" || key === "hfov" || key === "hfovdeg" || key === "fovx") {
    const deg = parseAngleDeg(valText);
    if (deg !== undefined && deg > 0) {
      attrs.horizontalFovDeg = deg;
    }
    return;
  }

  if (key === "verticalfov" || key === "verticalfovdeg" || key === "vfov" || key === "vfovdeg" || key === "fovy") {
    const deg = parseAngleDeg(valText);
    if (deg !== undefined && deg > 0) {
      attrs.verticalFovDeg = deg;
    }
    return;
  }

  const num = parseNumericWithUnit(valText, false);
  if (num === undefined) return;

  switch (key) {
    case "range":
    case "maxrange":
    case "sensorrange":
    case "detectionrange":
      if (num > 0) attrs.maxRange = num;
      break;
    case "minrange":
    case "nearrange":
    case "blindrange":
      if (num >= 0) attrs.minRange = num;
      break;
    case "length":
    case "len":
    case "dx":
    case "sizex":
    case "xsize":
    case "depth":
      attrs.length = Math.abs(num);
      break;
    case "width":
    case "dy":
    case "sizey":
    case "ysize":
    case "span":
      attrs.width = Math.abs(num);
      break;
    case "height":
    case "dz":
    case "sizez":
    case "zsize":
    case "thickness":
      attrs.height = Math.abs(num);
      break;
    case "radius":
    case "r":
    case "outerradius":
      attrs.radius = Math.abs(num);
      attrs.shapeHint = "cylinder";
      break;
    case "diameter":
    case "d":
    case "outerdiameter":
      attrs.radius = Math.abs(num) * 0.5;
      attrs.shapeHint = "cylinder";
      break;
    case "x":
    case "posx":
    case "positionx":
    case "originx":
      attrs.x = num;
      break;
    case "y":
    case "posy":
    case "positiony":
    case "originy":
      attrs.y = num;
      break;
    case "z":
    case "posz":
    case "positionz":
    case "originz":
      attrs.z = num;
      break;
  }
}

// ── Native CST Walker ────────────────────────────────────────────────────────

function getNodeChildren(node: SysmlCstNode): SysmlCstNode[] {
  if (Array.isArray(node.children) && node.children.length > 0) return node.children;
  const out: SysmlCstNode[] = [];
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    for (let i = 0; i < node.childCount; i++) {
      const ch = node.child(i);
      if (ch) out.push(ch);
    }
  }
  return out;
}

function extractNameAndTypeFromPartHeader(node: SysmlCstNode): { name: string; typeName?: string | undefined } {
  const leaves = collectCstLeaves(node);
  let i = 0;
  // Skip leading modifiers & `part` / `def` keywords
  while (
    i < leaves.length &&
    [
      "public",
      "private",
      "protected",
      "abstract",
      "variation",
      "ref",
      "readonly",
      "derived",
      "in",
      "out",
      "inout",
      "part",
      "def",
    ].includes(leaves[i]!.text)
  ) {
    i++;
  }
  // Optional short name `<short>`
  if (leaves[i]?.text === "<") {
    while (i < leaves.length && leaves[i]!.text !== ">") i++;
    if (leaves[i]?.text === ">") i++;
  }

  let name = "";
  if (i < leaves.length && /^[A-Za-z_'][A-Za-z0-9_']*$/.test(leaves[i]!.text)) {
    name = leaves[i]!.text.replace(/^'|'$/g, "");
    i++;
  }

  let typeName: string | undefined;
  while (i < leaves.length && leaves[i]!.text !== "{" && leaves[i]!.text !== ";") {
    const tok = leaves[i]!.text;
    if (tok === ":" || tok === ":>" || tok === "defined" || tok === "typed") {
      if (tok === "typed" && leaves[i + 1]?.text === "by") i++;
      if (tok === "defined" && leaves[i + 1]?.text === "by") i++;
      i++;
      const segs: string[] = [];
      while (i < leaves.length && (/^[A-Za-z_][A-Za-z0-9_]*$/.test(leaves[i]!.text) || leaves[i]!.text === "::")) {
        segs.push(leaves[i]!.text);
        i++;
      }
      if (segs.length > 0) {
        typeName = segs.join("").replace(/^.*::/, "");
      }
      break;
    }
    i++;
  }

  return { name, typeName };
}

function extractAttributeAssignmentFromNode(node: SysmlCstNode): { name: string; value: string } | null {
  const text = (node.text || "").trim();
  if (!text) return null;
  // Strip outer braces/semicolon and match `... <name> (: Type)? (= | := | default) <expr>`
  const eqMatch = text.match(
    /(?:attribute\s+|redefines\s+|:>>\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;:=]+?)?(?::=|=|\bdefault\b)\s*([^;{}]+)/,
  );
  if (eqMatch && eqMatch[1] && eqMatch[2]) {
    return { name: eqMatch[1], value: eqMatch[2].trim() };
  }
  return null;
}

function extractPortNameFromNode(node: SysmlCstNode): string | null {
  const leaves = collectCstLeaves(node);
  const portIdx = leaves.findIndex((l) => l.text === "port");
  if (portIdx !== -1 && leaves[portIdx + 1] && /^[A-Za-z_][A-Za-z0-9_]*$/.test(leaves[portIdx + 1]!.text)) {
    return leaves[portIdx + 1]!.text;
  }
  return null;
}

function computeNodeSourceLine(node: SysmlCstNode, source: string): number | undefined {
  if (node.startPosition && typeof node.startPosition.row === "number") {
    return node.startPosition.row + 1;
  }
  const off =
    typeof node.startOffset === "number"
      ? node.startOffset
      : typeof node.startIndex === "number"
        ? node.startIndex
        : typeof node._startOffset === "number"
          ? node._startOffset + (node._cachedPad ?? 0)
          : undefined;
  if (off === undefined || off < 0) return undefined;
  const clamped = Math.min(off, source.length);
  let line = 1;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function walkCstForParts(
  node: SysmlCstNode,
  currentPart: ExtractedPartNode | null,
  topLevelParts: ExtractedPartNode[],
  partDefs: Map<string, ExtractedPartNode>,
  source: string,
): void {
  const t = node.type;

  if (t === "PartDefinition" || t === "PartUsage") {
    const { name, typeName } = extractNameAndTypeFromPartHeader(node);
    const partName = name || `Part_${topLevelParts.length + partDefs.size + 1}`;
    const sourceLine = computeNodeSourceLine(node, source);
    const partNode: ExtractedPartNode = {
      name: partName,
      kind: t === "PartDefinition" ? "def" : "usage",
      typeName,
      sourceLine,
      attrs: { ports: [], sourceLine },
      children: [],
    };

    if (t === "PartDefinition") {
      partDefs.set(partName, partNode);
    } else if (currentPart) {
      currentPart.children.push(partNode);
    } else {
      topLevelParts.push(partNode);
    }

    for (const child of getNodeChildren(node)) {
      walkCstForParts(child, partNode, topLevelParts, partDefs, source);
    }
    return;
  }

  if (
    currentPart &&
    (t === "AttributeUsage" || t === "FeatureValue" || t === "DefaultReferenceUsage" || t === "ReferenceUsage")
  ) {
    const kv = extractAttributeAssignmentFromNode(node);
    if (kv) {
      applyAttributeToSpatial(currentPart.attrs, kv.name, kv.value);
    }
    // Check if an AttributeUsage itself holds nested sub-attributes (e.g. `attribute bbox { attribute length = 2; }`)
    for (const child of getNodeChildren(node)) {
      if (child.type === "AttributeUsage" || child.type === "DefaultReferenceUsage") {
        const subKv = extractAttributeAssignmentFromNode(child);
        if (subKv) applyAttributeToSpatial(currentPart.attrs, subKv.name, subKv.value);
      }
    }
    return;
  }

  if (currentPart && t === "PortUsage") {
    const portName = extractPortNameFromNode(node);
    if (portName && !currentPart.attrs.ports.includes(portName)) {
      currentPart.attrs.ports.push(portName);
    }
    return;
  }

  for (const child of getNodeChildren(node)) {
    walkCstForParts(child, currentPart, topLevelParts, partDefs, source);
  }
}

// ── Fallback Lightweight Scanner (when WASM parser is unavailable) ───────────

function scanPartsFallback(source: string): {
  topLevelParts: ExtractedPartNode[];
  partDefs: Map<string, ExtractedPartNode>;
} {
  const topLevelParts: ExtractedPartNode[] = [];
  const partDefs = new Map<string, ExtractedPartNode>();
  // Preserve line counts when stripping comments so fallback sourceLine matches editor lines
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, "");

  const stack: Array<{ node: ExtractedPartNode | null; braceDepth: number }> = [];
  const lines = cleaned.split(/\r?\n/);
  let depth = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!.trim();
    if (!line) continue;
    const sourceLine = lineIdx + 1;

    const currentPart = [...stack].reverse().find((s) => s.node !== null)?.node ?? null;
    const partMatch = line.match(
      /^(?:(?:public|private|protected|abstract|variation|ref)\s+)*part\s+(def\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*(?::|:>|defined\s+by|typed\s+by)\s*([A-Za-z_][A-Za-z0-9_:]*))?/,
    );

    if (partMatch) {
      const isDef = Boolean(partMatch[1]);
      const name = partMatch[2]!;
      const typeName = partMatch[3]?.replace(/^.*::/, "");
      const partNode: ExtractedPartNode = {
        name,
        kind: isDef ? "def" : "usage",
        typeName,
        sourceLine,
        attrs: { ports: [], sourceLine },
        children: [],
      };
      if (isDef) {
        partDefs.set(name, partNode);
      } else if (currentPart) {
        currentPart.children.push(partNode);
      } else {
        topLevelParts.push(partNode);
      }
      if (line.includes("{") && !line.includes("}")) {
        depth++;
        stack.push({ node: partNode, braceDepth: depth });
        continue;
      }
    } else if (currentPart) {
      const portMatch = line.match(/^port\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (portMatch && portMatch[1]) {
        if (!currentPart.attrs.ports.includes(portMatch[1])) {
          currentPart.attrs.ports.push(portMatch[1]);
        }
      } else {
        const attrMatch = line.match(
          /^(?:(?:attribute|redefines|:>>)\s+)+([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;:=]+?)?(?::=|=|\bdefault\b)\s*([^;{}]+)/,
        );
        if (attrMatch && attrMatch[1] && attrMatch[2]) {
          applyAttributeToSpatial(currentPart.attrs, attrMatch[1], attrMatch[2]);
        }
      }
    }

    const opens = (line.match(/\{/g) ?? []).length;
    const closes = (line.match(/\}/g) ?? []).length;
    for (let k = 0; k < opens; k++) {
      depth++;
      stack.push({ node: null, braceDepth: depth });
    }
    for (let k = 0; k < closes; k++) {
      while (stack.length > 0 && stack[stack.length - 1]!.braceDepth >= depth) {
        stack.pop();
      }
      depth = Math.max(0, depth - 1);
    }
  }

  return { topLevelParts, partDefs };
}

// ── Geometry Synthesis & Layout ──────────────────────────────────────────────

function mergeSpatialAttrs(base: SpatialAttrs | undefined, override: SpatialAttrs): SpatialAttrs {
  if (!base) return { ...override, ports: [...override.ports] };
  const ports = [...base.ports];
  for (const p of override.ports) {
    if (!ports.includes(p)) ports.push(p);
  }
  return {
    length: override.length ?? base.length,
    width: override.width ?? base.width,
    height: override.height ?? base.height,
    radius: override.radius ?? base.radius,
    mass: override.mass ?? base.mass,
    x: override.x ?? base.x,
    y: override.y ?? base.y,
    z: override.z ?? base.z,
    rotation: override.rotation ?? base.rotation,
    shapeHint: override.shapeHint ?? base.shapeHint,
    ports,
    fovDeg: override.fovDeg ?? base.fovDeg,
    halfAngleDeg: override.halfAngleDeg ?? base.halfAngleDeg,
    horizontalFovDeg: override.horizontalFovDeg ?? base.horizontalFovDeg,
    verticalFovDeg: override.verticalFovDeg ?? base.verticalFovDeg,
    minRange: override.minRange ?? base.minRange,
    maxRange: override.maxRange ?? base.maxRange,
    boresight: override.boresight ?? base.boresight,
    envelope: override.envelope ?? base.envelope,
    keepOut: override.keepOut ?? base.keepOut,
    sourceLine: override.sourceLine ?? base.sourceLine,
    parentPath: override.parentPath ?? base.parentPath,
  };
}

function hasSensorFovAttrs(a: SpatialAttrs): boolean {
  return (
    a.halfAngleDeg !== undefined ||
    a.fovDeg !== undefined ||
    a.horizontalFovDeg !== undefined ||
    a.verticalFovDeg !== undefined ||
    a.maxRange !== undefined
  );
}

/**
 * Converts a unit boresight direction vector (relative to local `+Z`) into intrinsic XYZ Euler
 * angles in degrees matching Three.js `Euler(..., 'XYZ')`.
 */
function boresightToEulerDeg(boresight: [number, number, number]): [number, number, number] | undefined {
  const norm = normalizeVec3(boresight);
  if (!norm) return undefined;
  const [dx, dy, dz] = norm;
  if (dx * dx + dy * dy < 1e-12) {
    return dz >= 0 ? undefined : [0, 180, 0];
  }
  // Quaternion rotating (0, 0, 1) -> (dx, dy, dz): (-dy, dx, 0, 1 + dz)
  const rawX = -dy;
  const rawY = dx;
  const rawZ = 0;
  const rawW = 1 + dz;
  const qLen = Math.hypot(rawX, rawY, rawZ, rawW) || 1;
  const qx = rawX / qLen;
  const qy = rawY / qLen;
  const qz = rawZ / qLen;
  const qw = rawW / qLen;

  const m11 = 1 - 2 * (qy * qy + qz * qz);
  const m12 = 2 * (qx * qy - qz * qw);
  const m13 = 2 * (qx * qz + qy * qw);
  const m22 = 1 - 2 * (qx * qx + qz * qz);
  const m23 = 2 * (qy * qz - qx * qw);
  const m32 = 2 * (qy * qz + qx * qw);
  const m33 = 1 - 2 * (qx * qx + qy * qy);

  const ry = Math.asin(Math.max(-1, Math.min(1, m13)));
  let rx: number;
  let rz: number;
  if (Math.abs(m13) < 0.9999999) {
    rx = Math.atan2(-m23, m33);
    rz = Math.atan2(-m12, m11);
  } else {
    rx = Math.atan2(m32, m22);
    rz = 0;
  }

  const rad2deg = 180 / Math.PI;
  const snap = (v: number) => (Math.abs(v) < 1e-9 ? 0 : v);
  const ex = snap(rx * rad2deg);
  const ey = snap(ry * rad2deg);
  const ez = snap(rz * rad2deg);
  if (ex === 0 && ey === 0 && ez === 0) return undefined;
  return [ex, ey, ez];
}

function buildPortsForComponent(portNames: readonly string[], sx: number, sy: number, sz: number): Sysml2CadPort[] {
  if (portNames.length === 0) return [];
  const halfX = sx * 0.5;
  const halfZ = sz * 0.5;
  return portNames.map((pName, idx) => {
    const side = idx % 4;
    const tier = Math.floor(idx / 4);
    const yOff = (tier - 0) * Math.min(0.25, sy * 0.25);
    const offsetPosition: [number, number, number] =
      side === 0
        ? [halfX, yOff, 0]
        : side === 1
          ? [-halfX, yOff, 0]
          : side === 2
            ? [0, yOff, halfZ]
            : [0, yOff, -halfZ];
    return {
      name: pName,
      port: {
        feature: pName,
        offsetPosition,
      },
    };
  });
}

/**
 * Extracts SysML v2 parts (`part def` and `part` hierarchies) and their spatial/geometry
 * attributes (`length`, `width`, `height`, `radius`, `diameter`, `boundingBox`, `mass`,
 * `position`, `x`, `y`, `z`, `rotation`, `port` attachments, sensor FOV/range/boresight,
 * and `envelope`/`keepOut` hints) into 3D `CadComponent`-compatible descriptors backed by
 * clean procedural box, cylinder, cone, and frustum meshes.
 */
export function extractSysml2CadComponents(source: string): Sysml2CadComponent[] {
  if (!source || !source.trim()) return [];

  let topLevelParts: ExtractedPartNode[] = [];
  let partDefs = new Map<string, ExtractedPartNode>();

  const root = parseSysmlSource(source);
  if (root) {
    walkCstForParts(root, null, topLevelParts, partDefs, source);
  } else {
    const scanned = scanPartsFallback(source);
    topLevelParts = scanned.topLevelParts;
    partDefs = scanned.partDefs;
  }

  // Collect concrete renderable items:
  // 1. Expand top-level part usages (and their nested child parts, plus type-defined child parts)
  // 2. Also expand any part defs that contain child part usages (system architectures modeled as `part def Vehicle { part engine; part battery; }`)
  // 3. If no usages exist at all, render the declared `part def`s themselves as arranged blocks.
  interface FlatPartItem {
    name: string;
    typeName?: string | undefined;
    parentComponent?: string | undefined;
    parentPath?: string | undefined;
    sourceLine?: number | undefined;
    attrs: SpatialAttrs;
  }

  const flatItems: FlatPartItem[] = [];
  const emittedNames = new Set<string>();

  const collectRecursive = (node: ExtractedPartNode, prefix: string, visitedTypes: Set<string>) => {
    const defNode = node.typeName ? partDefs.get(node.typeName) : undefined;
    const effectiveAttrs = mergeSpatialAttrs(defNode?.attrs, node.attrs);
    const qualifiedName = prefix ? `${prefix}.${node.name}` : node.name;
    const parentName = prefix || undefined;
    const itemSourceLine = node.sourceLine ?? effectiveAttrs.sourceLine;

    // Gather child usages from this node and (if not cyclic) its type definition
    const mergedChildren: ExtractedPartNode[] = [...node.children];
    if (defNode && node.typeName && !visitedTypes.has(node.typeName)) {
      const localChildNames = new Set(node.children.map((c) => c.name));
      for (const defChild of defNode.children) {
        if (!localChildNames.has(defChild.name)) {
          mergedChildren.push(defChild);
        }
      }
    }

    const hasExplicitGeom =
      effectiveAttrs.length !== undefined ||
      effectiveAttrs.width !== undefined ||
      effectiveAttrs.height !== undefined ||
      effectiveAttrs.radius !== undefined ||
      effectiveAttrs.mass !== undefined ||
      effectiveAttrs.envelope !== undefined ||
      effectiveAttrs.keepOut !== undefined ||
      hasSensorFovAttrs(effectiveAttrs);

    // Emit leaf parts, or container parts that explicitly specify geometry/mass/envelope/sensor
    if (mergedChildren.length === 0 || hasExplicitGeom) {
      if (!emittedNames.has(qualifiedName)) {
        emittedNames.add(qualifiedName);
        flatItems.push({
          name: qualifiedName,
          typeName: node.typeName ?? (node.kind === "def" ? node.name : undefined),
          parentComponent: parentName,
          parentPath: parentName,
          sourceLine: itemSourceLine,
          attrs: effectiveAttrs,
        });
      }
    }

    if (mergedChildren.length > 0) {
      const nextVisited = new Set(visitedTypes);
      if (node.typeName) nextVisited.add(node.typeName);
      if (node.kind === "def") nextVisited.add(node.name);
      for (const ch of mergedChildren) {
        collectRecursive(ch, qualifiedName, nextVisited);
      }
    }
  };

  if (topLevelParts.length > 0) {
    for (const part of topLevelParts) {
      collectRecursive(part, "", new Set());
    }
  } else {
    // Check if any part def is a composite assembly (has child part usages)
    const compositeDefs = [...partDefs.values()].filter((d) => d.children.length > 0);
    if (compositeDefs.length > 0) {
      // Find root composite defs (those not exclusively instantiated as children of another composite)
      const childReferencedTypes = new Set<string>();
      for (const d of compositeDefs) {
        for (const ch of d.children) {
          if (ch.typeName) childReferencedTypes.add(ch.typeName);
        }
      }
      const rootComposites = compositeDefs.filter((d) => !childReferencedTypes.has(d.name));
      const roots = rootComposites.length > 0 ? rootComposites : compositeDefs;
      for (const rootDef of roots) {
        collectRecursive(rootDef, "", new Set());
      }
    } else {
      // Standalone `part def` declarations with no usages -> render each def as a block
      for (const defNode of partDefs.values()) {
        collectRecursive(defNode, "", new Set());
      }
    }
  }

  if (flatItems.length === 0) return [];

  // Auto-layout grid parameters for components without explicit x/y/z coordinates
  const autoItems = flatItems.filter(
    (it) => it.attrs.x === undefined && it.attrs.y === undefined && it.attrs.z === undefined,
  );
  const gridCols = Math.max(1, Math.ceil(Math.sqrt(autoItems.length)));
  let autoIdx = 0;

  const components: Sysml2CadComponent[] = [];

  for (let i = 0; i < flatItems.length; i++) {
    const item = flatItems[i]!;
    const a = item.attrs;
    const isCylinder = a.shapeHint === "cylinder" || a.radius !== undefined;
    const isEnvelope = Boolean(a.envelope || a.keepOut);

    // Determine dimensions (meters)
    const massScale = a.mass !== undefined && a.mass > 0 ? Math.max(0.35, Math.min(3.0, Math.cbrt(a.mass / 50))) : 1.0;

    let sx: number;
    let sy: number;
    let sz: number;
    let mesh: Sysml2ProceduralMeshData;
    const color: [number, number, number, number] = isEnvelope
      ? [0.94, 0.66, 0.16, 0.24]
      : SUBSYSTEM_PALETTE[i % SUBSYSTEM_PALETTE.length]!;

    if (isCylinder) {
      const r = a.radius ?? (a.width !== undefined ? a.width * 0.5 : 0.4 * massScale);
      const h = a.height ?? a.length ?? Math.max(0.6, r * 2.5);
      sx = r * 2;
      sy = h;
      sz = r * 2;
      mesh = buildProceduralCylinderMesh(r, h, color);
    } else {
      sx = a.length ?? 1.2 * massScale;
      sy = a.height ?? 0.8 * massScale;
      sz = a.width ?? 1.0 * massScale;
      mesh = buildProceduralBoxMesh(sx, sy, sz, color);
    }

    let px: number;
    let py: number;
    let pz: number;
    if (a.x !== undefined || a.y !== undefined || a.z !== undefined) {
      px = a.x ?? 0;
      py = a.y ?? sy * 0.5;
      pz = a.z ?? 0;
    } else {
      const col = autoIdx % gridCols;
      const row = Math.floor(autoIdx / gridCols);
      const pitch = Math.max(sx, sz, 1.5) * 1.65;
      px = (col - (gridCols - 1) * 0.5) * pitch;
      py = sy * 0.5;
      pz = row * pitch;
      autoIdx++;
    }

    const ports = buildPortsForComponent(a.ports, sx, sy, sz);

    components.push({
      name: item.name,
      cad: {
        uri: `sysml2://part/${encodeURIComponent(item.name)}`,
        position: [px, py, pz],
        ...(a.rotation ? { rotation: a.rotation } : {}),
        scale: [1, 1, 1],
      },
      proceduralMesh: mesh,
      shapeType: isCylinder ? "cylinder" : "box",
      kind: isEnvelope ? "envelope" : "part",
      ...(item.parentComponent !== undefined ? { parentComponent: item.parentComponent } : {}),
      ...(item.parentPath !== undefined ? { parentPath: item.parentPath } : {}),
      ...(item.sourceLine !== undefined ? { sourceLine: item.sourceLine } : {}),
      dimensions: [sx, sy, sz],
      ...(a.mass !== undefined ? { mass: a.mass } : {}),
      ...(item.typeName ? { partType: item.typeName } : {}),
      ports,
      dynamicBindings: [],
    });

    // Emit translucent sensor FOV cone / frustum child descriptor alongside housing
    if (hasSensorFovAttrs(a)) {
      const boresight: [number, number, number] = a.boresight ?? [0, 0, 1];
      const maxRange = a.maxRange ?? 5.0;
      const minRange = a.minRange;
      const isFrustum = a.horizontalFovDeg !== undefined || a.verticalFovDeg !== undefined;
      const fovRotation = a.boresight ? boresightToEulerDeg(boresight) : a.rotation;

      let fovName = `${item.name}.fov`;
      while (emittedNames.has(fovName)) {
        fovName = `${fovName}_vol`;
      }
      emittedNames.add(fovName);

      if (isFrustum) {
        const hFovDeg = a.horizontalFovDeg ?? a.verticalFovDeg ?? (a.halfAngleDeg ? a.halfAngleDeg * 2 : 60);
        const vFovDeg = a.verticalFovDeg ?? a.horizontalFovDeg ?? (a.halfAngleDeg ? a.halfAngleDeg * 2 : 45);
        const nearR = minRange ?? 0;
        const frustumW = 2 * maxRange * Math.tan((Math.min(175, hFovDeg) * Math.PI) / 360);
        const frustumH = 2 * maxRange * Math.tan((Math.min(175, vFovDeg) * Math.PI) / 360);
        const sensorFovSpec: Sysml2SensorFovSpec = {
          horizontalFovDeg: hFovDeg,
          verticalFovDeg: vFovDeg,
          ...(minRange !== undefined ? { minRange } : {}),
          maxRange,
          boresight,
        };
        components.push({
          name: fovName,
          cad: {
            uri: `sysml2://sensor-fov/${encodeURIComponent(fovName)}`,
            position: [px, py, pz],
            ...(fovRotation ? { rotation: fovRotation } : {}),
            scale: [1, 1, 1],
          },
          proceduralMesh: buildProceduralFrustumMesh(hFovDeg, vFovDeg, nearR, maxRange),
          shapeType: "frustum",
          kind: "sensor-fov",
          parentComponent: item.name,
          parentPath: item.name,
          ...(item.sourceLine !== undefined ? { sourceLine: item.sourceLine } : {}),
          sensorFov: sensorFovSpec,
          dimensions: [frustumW, frustumH, maxRange],
          ...(item.typeName ? { partType: item.typeName } : {}),
          ports: [],
          dynamicBindings: [],
        });
      } else {
        const halfAngleDeg = a.halfAngleDeg ?? (a.fovDeg !== undefined ? a.fovDeg * 0.5 : 30);
        const coneR = maxRange * Math.tan((Math.min(89, halfAngleDeg) * Math.PI) / 180);
        const sensorFovSpec: Sysml2SensorFovSpec = {
          halfAngleDeg,
          ...(minRange !== undefined ? { minRange } : {}),
          maxRange,
          boresight,
        };
        components.push({
          name: fovName,
          cad: {
            uri: `sysml2://sensor-fov/${encodeURIComponent(fovName)}`,
            position: [px, py, pz],
            ...(fovRotation ? { rotation: fovRotation } : {}),
            scale: [1, 1, 1],
          },
          proceduralMesh: buildProceduralConeMesh(halfAngleDeg, maxRange),
          shapeType: "cone",
          kind: "sensor-fov",
          parentComponent: item.name,
          parentPath: item.name,
          ...(item.sourceLine !== undefined ? { sourceLine: item.sourceLine } : {}),
          sensorFov: sensorFovSpec,
          dimensions: [coneR * 2, coneR * 2, maxRange],
          ...(item.typeName ? { partType: item.typeName } : {}),
          ports: [],
          dynamicBindings: [],
        });
      }
    }
  }

  return components;
}

// ── Spatial Clash Analysis & Exploded View ───────────────────────────────────

interface WorldAabb {
  center: [number, number, number];
  extents: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
}

function computeComponentWorldAabb(comp: Sysml2CadComponent): WorldAabb {
  const pos = comp.cad.position ?? [0, 0, 0];
  const scl = comp.cad.scale ?? [1, 1, 1];
  let hx = Math.max(1e-4, Math.abs(comp.dimensions[0] * scl[0])) * 0.5;
  let hy = Math.max(1e-4, Math.abs(comp.dimensions[1] * scl[1])) * 0.5;
  let hz = Math.max(1e-4, Math.abs(comp.dimensions[2] * scl[2])) * 0.5;

  const rot = comp.cad.rotation;
  if (rot && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0)) {
    const deg2rad = Math.PI / 180;
    const rx = rot[0] * deg2rad;
    const ry = rot[1] * deg2rad;
    const rz = rot[2] * deg2rad;
    const cx = Math.cos(rx);
    const sx = Math.sin(rx);
    const cy = Math.cos(ry);
    const sy = Math.sin(ry);
    const cz = Math.cos(rz);
    const sz = Math.sin(rz);

    // Intrinsic XYZ rotation matrix entries R = Rx * Ry * Rz
    const r00 = cy * cz;
    const r01 = -cy * sz;
    const r02 = sy;
    const r10 = cx * sz + sx * sy * cz;
    const r11 = cx * cz - sx * sy * sz;
    const r12 = -sx * cy;
    const r20 = sx * sz - cx * sy * cz;
    const r21 = sx * cz + cx * sy * sz;
    const r22 = cx * cy;

    const rotHx = Math.abs(r00) * hx + Math.abs(r01) * hy + Math.abs(r02) * hz;
    const rotHy = Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz;
    const rotHz = Math.abs(r20) * hx + Math.abs(r21) * hy + Math.abs(r22) * hz;
    hx = rotHx;
    hy = rotHy;
    hz = rotHz;
  }

  return {
    center: [pos[0], pos[1], pos[2]],
    extents: [hx * 2, hy * 2, hz * 2],
    min: [pos[0] - hx, pos[1] - hy, pos[2] - hz],
    max: [pos[0] + hx, pos[1] + hy, pos[2] + hz],
  };
}

function isAncestorComponent(
  potentialAncestor: Sysml2CadComponent,
  candidateChild: Sysml2CadComponent,
  byName: ReadonlyMap<string, Sysml2CadComponent>,
): boolean {
  if (potentialAncestor.name === candidateChild.name) return false;
  if (candidateChild.name.startsWith(`${potentialAncestor.name}.`)) return true;
  let curParent = candidateChild.parentComponent ?? candidateChild.parentPath;
  const visited = new Set<string>();
  while (curParent && !visited.has(curParent)) {
    if (curParent === potentialAncestor.name) return true;
    visited.add(curParent);
    const parentComp = byName.get(curParent);
    curParent = parentComp?.parentComponent ?? parentComp?.parentPath;
  }
  return false;
}

function findOwningParentComponent(
  child: Sysml2CadComponent,
  byName: ReadonlyMap<string, Sysml2CadComponent>,
): Sysml2CadComponent | undefined {
  let candidateName = child.parentComponent ?? child.parentPath;
  const visited = new Set<string>();
  while (candidateName && !visited.has(candidateName)) {
    visited.add(candidateName);
    const parent = byName.get(candidateName);
    if (parent && parent.kind !== "sensor-fov") return parent;
    const dotIdx = candidateName.lastIndexOf(".");
    candidateName = dotIdx > 0 ? candidateName.slice(0, dotIdx) : undefined;
  }
  const dotIdx = child.name.lastIndexOf(".");
  if (dotIdx > 0) {
    let prefix = child.name.slice(0, dotIdx);
    while (prefix) {
      const parent = byName.get(prefix);
      if (parent && parent.kind !== "sensor-fov") return parent;
      const nextDot = prefix.lastIndexOf(".");
      prefix = nextDot > 0 ? prefix.slice(0, nextDot) : "";
    }
  }
  return undefined;
}

/**
 * Analyzes spatial packaging clashes and parent-envelope breaches across SysML v2 CAD components.
 *
 * - Skips `"sensor-fov"` volumes and ancestor/descendant pairs during part-to-part clash checks.
 * - Detects envelope breaches where a nested child's world AABB protrudes outside its owning parent container bounds.
 */
export function analyzeSysml2SpatialClashes(
  components: readonly Sysml2CadComponent[],
  options?: { minClearance?: number | undefined },
): Sysml2SpatialClashReport {
  const minClearance = Math.max(0, options?.minClearance ?? 0);
  const byName = new Map<string, Sysml2CadComponent>();
  for (const c of components) {
    byName.set(c.name, c);
  }

  const physicalParts = components.filter((c) => c.kind !== "sensor-fov");
  const boundsByName = new Map<string, WorldAabb>();
  for (const c of physicalParts) {
    boundsByName.set(c.name, computeComponentWorldAabb(c));
  }

  const clashes: Sysml2PartClash[] = [];
  const eps = 1e-6;

  for (let i = 0; i < physicalParts.length; i++) {
    const a = physicalParts[i]!;
    const bA = boundsByName.get(a.name)!;
    for (let j = i + 1; j < physicalParts.length; j++) {
      const b = physicalParts[j]!;
      if (isAncestorComponent(a, b, byName) || isAncestorComponent(b, a, byName)) {
        continue;
      }
      const bB = boundsByName.get(b.name)!;

      const ovX = Math.min(bA.max[0], bB.max[0]) - Math.max(bA.min[0], bB.min[0]);
      const ovY = Math.min(bA.max[1], bB.max[1]) - Math.max(bA.min[1], bB.min[1]);
      const ovZ = Math.min(bA.max[2], bB.max[2]) - Math.max(bA.min[2], bB.min[2]);

      const clrX = ovX + minClearance;
      const clrY = ovY + minClearance;
      const clrZ = ovZ + minClearance;

      if (clrX > eps && clrY > eps && clrZ > eps) {
        const hasGeometricOverlap = ovX > eps && ovY > eps && ovZ > eps;
        const penetrationDepth = hasGeometricOverlap ? Math.min(ovX, ovY, ovZ) : Math.min(clrX, clrY, clrZ);
        const overlapCenter: [number, number, number] = [
          (Math.max(bA.min[0], bB.min[0]) + Math.min(bA.max[0], bB.max[0])) * 0.5,
          (Math.max(bA.min[1], bB.min[1]) + Math.min(bA.max[1], bB.max[1])) * 0.5,
          (Math.max(bA.min[2], bB.min[2]) + Math.min(bA.max[2], bB.max[2])) * 0.5,
        ];
        const overlapExtents: [number, number, number] = hasGeometricOverlap
          ? [ovX, ovY, ovZ]
          : [Math.max(0.01, Math.abs(ovX)), Math.max(0.01, Math.abs(ovY)), Math.max(0.01, Math.abs(ovZ))];

        clashes.push({
          kind: "clash",
          partA: a.name,
          partB: b.name,
          ...(a.sourceLine !== undefined ? { sourceLineA: a.sourceLine } : {}),
          ...(b.sourceLine !== undefined ? { sourceLineB: b.sourceLine } : {}),
          penetrationDepth,
          overlapCenter,
          overlapExtents,
        });
      }
    }
  }

  const envelopeBreaches: Sysml2EnvelopeBreach[] = [];
  const axes: readonly ("x" | "y" | "z")[] = ["x", "y", "z"];

  for (const child of physicalParts) {
    const parent = findOwningParentComponent(child, byName);
    if (!parent) continue;
    const cBounds = boundsByName.get(child.name)!;
    const pBounds = boundsByName.get(parent.name)!;

    let maxExcess = 0;
    let breachAxis: "x" | "y" | "z" = "x";
    for (let k = 0; k < 3; k++) {
      const negExcess = pBounds.min[k]! - cBounds.min[k]!;
      const posExcess = cBounds.max[k]! - pBounds.max[k]!;
      const axisExcess = Math.max(0, negExcess, posExcess);
      if (axisExcess > maxExcess) {
        maxExcess = axisExcess;
        breachAxis = axes[k]!;
      }
    }

    if (maxExcess > eps) {
      envelopeBreaches.push({
        kind: "envelope-breach",
        childPart: child.name,
        parentPart: parent.name,
        ...(child.sourceLine !== undefined ? { sourceLineChild: child.sourceLine } : {}),
        ...(parent.sourceLine !== undefined ? { sourceLineParent: parent.sourceLine } : {}),
        breachAxis,
        excessDistance: maxExcess,
        childCenter: cBounds.center,
        childExtents: cBounds.extents,
      });
    }
  }

  const items: Sysml2SpatialClashItem[] = [...clashes, ...envelopeBreaches];
  return {
    clashes,
    envelopeBreaches,
    items,
    totalCount: items.length,
    hasClashes: items.length > 0,
  };
}

/**
 * Computes deterministic radial displacement from the assembly centroid for exploded-view rendering
 * without mutating the input component array (`0` = original positions, `0..1` = monotonic separation).
 * Attached `"sensor-fov"` volumes inherit their owning sensor's displacement vector.
 */
export function computeExplodedComponentPositions<
  T extends {
    name: string;
    cad: { position?: [number, number, number] | undefined };
    kind?: string | undefined;
    parentComponent?: string | undefined;
  },
>(components: readonly T[], explodeFactor: number): T[] {
  const factor = Number.isFinite(explodeFactor) ? Math.max(0, explodeFactor) : 0;
  if (components.length === 0) return [];
  if (factor <= 0 || components.length <= 1) {
    return components.map((c) => ({
      ...c,
      cad: {
        ...c.cad,
        position: c.cad.position ? ([...c.cad.position] as [number, number, number]) : [0, 0, 0],
      },
    }));
  }

  const centroidParts = components.filter((c) => c.kind !== "sensor-fov");
  const basis = centroidParts.length > 0 ? centroidParts : components;

  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (const c of basis) {
    const p = c.cad.position ?? [0, 0, 0];
    cx += p[0];
    cy += p[1];
    cz += p[2];
  }
  cx /= basis.length;
  cy /= basis.length;
  cz /= basis.length;

  const deltaByName = new Map<string, [number, number, number]>();
  for (let i = 0; i < components.length; i++) {
    const c = components[i]!;
    if (c.kind === "sensor-fov") continue;
    const p = c.cad.position ?? [0, 0, 0];
    let dx = p[0] - cx;
    let dy = p[1] - cy;
    let dz = p[2] - cz;
    if (Math.hypot(dx, dy, dz) < 1e-4) {
      const angle = (i / Math.max(1, basis.length)) * Math.PI * 2;
      dx = Math.cos(angle);
      dz = Math.sin(angle);
    }
    deltaByName.set(c.name, [dx * factor, dy * factor, dz * factor]);
  }

  return components.map((c, idx) => {
    const p = c.cad.position ?? [0, 0, 0];
    let delta = deltaByName.get(c.name);
    if (!delta && c.kind === "sensor-fov" && c.parentComponent) {
      delta = deltaByName.get(c.parentComponent);
    }
    if (!delta) {
      let dx = p[0] - cx;
      let dy = p[1] - cy;
      let dz = p[2] - cz;
      if (Math.hypot(dx, dy, dz) < 1e-4) {
        const angle = (idx / components.length) * Math.PI * 2;
        dx = Math.cos(angle);
        dz = Math.sin(angle);
      }
      delta = [dx * factor, dy * factor, dz * factor];
    }
    return {
      ...c,
      cad: {
        ...c.cad,
        position: [p[0] + delta[0], p[1] + delta[1], p[2] + delta[2]] as [number, number, number],
      },
    };
  });
}

/**
 * Extracts SysML v2 CAD components together with their spatial clash & envelope-breach report.
 */
export function extractSysml2CadScene(source: string): Sysml2CadScene {
  const components = extractSysml2CadComponents(source);
  const clashes = analyzeSysml2SpatialClashes(components);
  return { components, clashes };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Lightweight KiCad VRML97 (`.wrl`), Wavefront (`.obj`), & ISO-10303-21 STEP (`.step`/`.stp`)
 * 3D package model loader.
 *
 * KiCad `.wrl` models use `1 unit = 2.54 mm` (Wings3D convention), `+X` right,
 * `+Y` board-up (`-Y` in KiCad board coordinates), and `+Z` out of board (`+Y`
 * in Three.js world coordinates). STEP models use millimetres natively.
 */

import { parseObjMesh } from "../urdf-scene-builder.js";
import { basenamePosix, normalizePosixPath } from "../utils/path.js";

export interface ParsedWrlShape {
  diffuseColor: [number, number, number];
  /** Positions in KiCad local footprint space [xRightMm, yDownMm, zUpMm]. */
  verticesMm: Float32Array;
  /** Normals in KiCad local footprint space [nx, nyDown, nzUp]. */
  normals: Float32Array;
  indices: Uint32Array;
}

const VRML_UNIT_TO_MM = 2.54;

function extractBraceBlock(src: string, openIdx: number): { body: string; endIdx: number } {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src.charCodeAt(i);
    if (ch === 123) depth++;
    else if (ch === 125) {
      depth--;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), endIdx: i + 1 };
    }
    i++;
  }
  return { body: src.slice(openIdx + 1), endIdx: src.length };
}

function extractBracketBlock(src: string, openIdx: number): string {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src.charCodeAt(i);
    if (ch === 91) depth++;
    else if (ch === 93) {
      depth--;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
    i++;
  }
  return src.slice(openIdx + 1);
}

export function parseKiCadWrlShapes(wrlSource: string): ParsedWrlShape[] {
  const cleaned = wrlSource.replace(/#[^\r\n]*/g, " ");
  const shapes: ParsedWrlShape[] = [];
  const shapeRe = /\bShape\s*\{/g;
  let m: RegExpExecArray | null;

  while ((m = shapeRe.exec(cleaned)) !== null) {
    const braceIdx = cleaned.indexOf("{", m.index);
    if (braceIdx < 0) break;
    const { body, endIdx } = extractBraceBlock(cleaned, braceIdx);
    shapeRe.lastIndex = endIdx;

    const colorM = body.match(
      /\bdiffuseColor\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/,
    );
    const diffuseColor: [number, number, number] = colorM
      ? [parseFloat(colorM[1]!) || 0.2, parseFloat(colorM[2]!) || 0.2, parseFloat(colorM[3]!) || 0.2]
      : [0.18, 0.2, 0.22];

    const ptM = /\bpoint\s*\[/.exec(body);
    const ciM = /\bcoordIndex\s*\[/.exec(body);
    if (!ptM || !ciM) continue;

    const ptText = extractBracketBlock(body, body.indexOf("[", ptM.index));
    const ciText = extractBracketBlock(body, body.indexOf("[", ciM.index));

    const nums = ptText
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    const ptCount = Math.floor(nums.length / 3);
    if (ptCount < 3) continue;

    // Convert VRML Wings3D units -> mm and map VRML (+X, +Y, +Z) -> KiCad local (+X, -Y_down, +Z_up)
    const rawPts: [number, number, number][] = [];
    for (let i = 0; i < ptCount; i++) {
      rawPts.push([
        (nums[i * 3]! || 0) * VRML_UNIT_TO_MM,
        -(nums[i * 3 + 1]! || 0) * VRML_UNIT_TO_MM,
        (nums[i * 3 + 2]! || 0) * VRML_UNIT_TO_MM,
      ]);
    }

    const verts: number[] = [];
    const norms: number[] = [];
    const ciTokens = ciText
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    let face: number[] = [];

    const flushFace = () => {
      if (face.length >= 3) {
        for (let k = 1; k + 1 < face.length; k++) {
          const p0 = rawPts[face[0]!]!;
          const p1 = rawPts[face[k]!]!;
          const p2 = rawPts[face[k + 1]!]!;
          if (!p0 || !p1 || !p2) continue;
          const e1x = p1[0] - p0[0],
            e1y = p1[1] - p0[1],
            e1z = p1[2] - p0[2];
          const e2x = p2[0] - p0[0],
            e2y = p2[1] - p0[1],
            e2z = p2[2] - p0[2];
          let nx = e1y * e2z - e1z * e2y;
          let ny = e1z * e2x - e1x * e2z;
          let nz = e1x * e2y - e1y * e2x;
          const nLen = Math.hypot(nx, ny, nz) || 1;
          nx /= nLen;
          ny /= nLen;
          nz /= nLen;
          verts.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
          norms.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
        }
      }
      face = [];
    };

    for (const tok of ciTokens) {
      const idx = parseInt(tok, 10);
      if (!Number.isFinite(idx) || idx < 0) flushFace();
      else if (idx < ptCount) face.push(idx);
    }
    flushFace();

    const triVerts = Math.floor(verts.length / 3);
    if (triVerts < 3) continue;
    const indices = new Uint32Array(triVerts);
    for (let i = 0; i < triVerts; i++) indices[i] = i;

    shapes.push({
      diffuseColor,
      verticesMm: new Float32Array(verts),
      normals: new Float32Array(norms),
      indices,
    });
  }

  return shapes;
}

export function parseObjAsWrlShapes(objSource: string): ParsedWrlShape[] {
  const buf = parseObjMesh(objSource);
  if (buf.vertices.length < 9) return [];
  return [
    {
      diffuseColor: [0.24, 0.26, 0.3],
      verticesMm: buf.vertices instanceof Float32Array ? buf.vertices : new Float32Array(buf.vertices),
      normals: buf.normals instanceof Float32Array ? buf.normals : new Float32Array(buf.normals),
      indices: buf.indices instanceof Uint32Array ? buf.indices : new Uint32Array(buf.indices),
    },
  ];
}

type Vec3 = [number, number, number];

const DEFAULT_STEP_COLOR: Vec3 = [0.22, 0.24, 0.28];

function parseStepFloat(raw: string): number {
  const normalized = raw.trim().replace(/[dD]/g, "e");
  return Number.parseFloat(normalized);
}

function splitStepStatements(stepSource: string): string[] {
  const stmts: string[] = [];
  let cur = "";
  let inString = false;
  let inComment = false;
  const len = stepSource.length;

  for (let i = 0; i < len; i++) {
    const ch = stepSource[i]!;
    const next = i + 1 < len ? stepSource[i + 1]! : "";

    if (inComment) {
      if (ch === "*" && next === "/") {
        inComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      cur += ch;
      if (ch === "'") {
        if (next === "'") {
          cur += next;
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      inComment = true;
      i++;
      continue;
    }

    if (ch === "'") {
      inString = true;
      cur += ch;
      continue;
    }

    if (ch === ";") {
      const trimmed = cur.trim();
      if (trimmed.length > 0) stmts.push(trimmed);
      cur = "";
      continue;
    }

    cur += ch;
  }

  return stmts;
}

function splitStepArgs(argBody: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;

  for (let i = 0; i < argBody.length; i++) {
    const ch = argBody[i]!;
    if (inString) {
      if (ch === "'") {
        if (i + 1 < argBody.length && argBody[i + 1] === "'") {
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      args.push(argBody.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = argBody.slice(start).trim();
  if (tail.length > 0 || args.length > 0) {
    args.push(tail);
  }
  return args;
}

function parseStepRef(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = /^#(\d+)$/.exec(raw.trim());
  return m ? Number.parseInt(m[1]!, 10) : undefined;
}

function parseStepRefList(raw: string | undefined): number[] {
  if (!raw) return [];
  const refs: number[] = [];
  const re = /#(\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    refs.push(Number.parseInt(m[1]!, 10));
  }
  return refs;
}

function parseStepVec3(raw: string | undefined): Vec3 | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const inner = trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1) : trimmed;
  const parts = splitStepArgs(inner);
  if (parts.length < 3) return undefined;
  const x = parseStepFloat(parts[0]!);
  const y = parseStepFloat(parts[1]!);
  const z = parseStepFloat(parts[2]!);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  return [x, y, z];
}

function parseStepBool(raw: string | undefined, fallback = true): boolean {
  if (!raw) return fallback;
  const up = raw.trim().toUpperCase();
  if (up === ".F." || up === "FALSE") return false;
  if (up === ".T." || up === "TRUE") return true;
  return fallback;
}

function normalizeVec3(v: Vec3): Vec3 | null {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return null;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function computeNewellNormal(pts: readonly Vec3[]): Vec3 | null {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return normalizeVec3([nx, ny, nz]);
}

function pointInTri2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const c1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const c2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
  const c3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
  return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9;
}

/**
 * Triangulates a planar 3D CCW polygon loop using 2D-projected ear clipping
 * (falling back to triangle fanning if degenerate).
 */
function triangulatePlanarLoop(pts: readonly Vec3[], normal: Vec3): [number, number, number][] {
  const n = pts.length;
  if (n < 3) return [];
  if (n === 3) return [[0, 1, 2]];

  const refAxis: Vec3 = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const ux = refAxis[1] * normal[2] - refAxis[2] * normal[1];
  const uy = refAxis[2] * normal[0] - refAxis[0] * normal[2];
  const uz = refAxis[0] * normal[1] - refAxis[1] * normal[0];
  const uAxis = normalizeVec3([ux, uy, uz]);
  if (!uAxis) {
    const fan: [number, number, number][] = [];
    for (let k = 1; k + 1 < n; k++) fan.push([0, k, k + 1]);
    return fan;
  }
  const vAxis: Vec3 = [
    normal[1] * uAxis[2] - normal[2] * uAxis[1],
    normal[2] * uAxis[0] - normal[0] * uAxis[2],
    normal[0] * uAxis[1] - normal[1] * uAxis[0],
  ];

  const origin = pts[0]!;
  const proj: [number, number][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const dx = pts[i]![0] - origin[0];
    const dy = pts[i]![1] - origin[1];
    const dz = pts[i]![2] - origin[2];
    proj[i] = [dx * uAxis[0] + dy * uAxis[1] + dz * uAxis[2], dx * vAxis[0] + dy * vAxis[1] + dz * vAxis[2]];
  }

  const remaining: number[] = [];
  for (let i = 0; i < n; i++) remaining.push(i);
  const tris: [number, number, number][] = [];

  let guard = n * n;
  while (remaining.length > 3 && guard-- > 0) {
    const m = remaining.length;
    let clipped = false;

    for (let i = 0; i < m; i++) {
      const iPrev = remaining[(i + m - 1) % m]!;
      const iCurr = remaining[i]!;
      const iNext = remaining[(i + 1) % m]!;
      const a = proj[iPrev]!;
      const b = proj[iCurr]!;
      const c = proj[iNext]!;
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (cross <= 1e-10) continue;

      let containsOther = false;
      for (let j = 0; j < m; j++) {
        const idx = remaining[j]!;
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        const p = proj[idx]!;
        if (pointInTri2D(p[0], p[1], a[0], a[1], b[0], b[1], c[0], c[1])) {
          containsOther = true;
          break;
        }
      }
      if (containsOther) continue;

      tris.push([iPrev, iCurr, iNext]);
      remaining.splice(i, 1);
      clipped = true;
      break;
    }

    if (!clipped) {
      for (let k = 1; k + 1 < remaining.length; k++) {
        tris.push([remaining[0]!, remaining[k]!, remaining[k + 1]!]);
      }
      remaining.length = 0;
      break;
    }
  }

  if (remaining.length === 3) {
    tris.push([remaining[0]!, remaining[1]!, remaining[2]!]);
  }
  return tris;
}

function emitAabbShape(
  minX: number,
  maxX: number,
  minYDown: number,
  maxYDown: number,
  minZ: number,
  maxZ: number,
  diffuseColor: Vec3,
): ParsedWrlShape {
  const verts: number[] = [];
  const norms: number[] = [];

  const pushQuad = (p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, n: Vec3) => {
    verts.push(
      p0[0],
      p0[1],
      p0[2],
      p1[0],
      p1[1],
      p1[2],
      p2[0],
      p2[1],
      p2[2],
      p0[0],
      p0[1],
      p0[2],
      p2[0],
      p2[1],
      p2[2],
      p3[0],
      p3[1],
      p3[2],
    );
    for (let k = 0; k < 6; k++) {
      norms.push(n[0], n[1], n[2]);
    }
  };

  // +Z up (top)
  pushQuad([minX, maxYDown, maxZ], [maxX, maxYDown, maxZ], [maxX, minYDown, maxZ], [minX, minYDown, maxZ], [0, 0, 1]);
  // -Z up (bottom)
  pushQuad([minX, minYDown, minZ], [maxX, minYDown, minZ], [maxX, maxYDown, minZ], [minX, maxYDown, minZ], [0, 0, -1]);
  // +X
  pushQuad([maxX, maxYDown, minZ], [maxX, minYDown, minZ], [maxX, minYDown, maxZ], [maxX, maxYDown, maxZ], [1, 0, 0]);
  // -X
  pushQuad([minX, minYDown, minZ], [minX, maxYDown, minZ], [minX, maxYDown, maxZ], [minX, minYDown, maxZ], [-1, 0, 0]);
  // +Y down
  pushQuad([minX, maxYDown, minZ], [maxX, maxYDown, minZ], [maxX, maxYDown, maxZ], [minX, maxYDown, maxZ], [0, 1, 0]);
  // -Y down
  pushQuad([maxX, minYDown, minZ], [minX, minYDown, minZ], [minX, minYDown, maxZ], [maxX, minYDown, maxZ], [0, -1, 0]);

  const count = 36;
  const indices = new Uint32Array(count);
  for (let i = 0; i < count; i++) indices[i] = i;

  return {
    diffuseColor,
    verticesMm: new Float32Array(verts),
    normals: new Float32Array(norms),
    indices,
  };
}

interface StepAxisFrame {
  origin: Vec3;
  uAxis: Vec3;
  vAxis: Vec3;
  wAxis: Vec3;
}

interface StepBSplineSurface {
  uDegree: number;
  vDegree: number;
  controlPointIds: number[][];
  uMults: number[];
  vMults: number[];
  uKnots: number[];
  vKnots: number[];
}

function parseStepIntList(raw: string | undefined): number[] {
  if (!raw) return [];
  const inner = raw.trim().replace(/^\(/, "").replace(/\)$/, "");
  return splitStepArgs(inner)
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n));
}

function parseStepFloatList(raw: string | undefined): number[] {
  if (!raw) return [];
  const inner = raw.trim().replace(/^\(/, "").replace(/\)$/, "");
  return splitStepArgs(inner)
    .map((s) => parseStepFloat(s))
    .filter((n) => Number.isFinite(n));
}

function parseStepControlGrid(raw: string | undefined): number[][] {
  if (!raw) return [];
  const trimmed = raw.trim();
  const inner = trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1) : trimmed;
  return splitStepArgs(inner)
    .map((row) => parseStepRefList(row))
    .filter((row) => row.length > 0);
}

function crossVec3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function buildOrthonormalFrame(origin: Vec3, rawZ?: Vec3, rawX?: Vec3): StepAxisFrame {
  const wAxis: Vec3 = (rawZ ? normalizeVec3(rawZ) : null) ?? [0, 0, 1];
  let uAxis: Vec3 | null = null;
  if (rawX) {
    const dot = rawX[0] * wAxis[0] + rawX[1] * wAxis[1] + rawX[2] * wAxis[2];
    uAxis = normalizeVec3([rawX[0] - dot * wAxis[0], rawX[1] - dot * wAxis[1], rawX[2] - dot * wAxis[2]]);
  }
  if (!uAxis) {
    const ref: Vec3 = Math.abs(wAxis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    uAxis = normalizeVec3(crossVec3(ref, wAxis)) ?? [1, 0, 0];
  }
  const vAxis = normalizeVec3(crossVec3(wAxis, uAxis)) ?? [0, 1, 0];
  return { origin, uAxis, vAxis, wAxis };
}

function expandKnotVector(knots: readonly number[], mults: readonly number[], nCtrl: number, degree: number): number[] {
  const out: number[] = [];
  if (knots.length > 0 && knots.length === mults.length) {
    for (let i = 0; i < knots.length; i++) {
      const m = Math.max(1, mults[i] ?? 1);
      const kv = knots[i]!;
      for (let k = 0; k < m; k++) out.push(kv);
    }
  }
  const expectedLen = nCtrl + degree + 1;
  if (out.length === expectedLen) return out;
  // Fallback: clamped uniform knot vector over [0, 1]
  const fallback: number[] = [];
  const interiorCount = Math.max(0, nCtrl - degree - 1);
  for (let i = 0; i <= degree; i++) fallback.push(0);
  for (let i = 1; i <= interiorCount; i++) fallback.push(i / (interiorCount + 1));
  for (let i = 0; i <= degree; i++) fallback.push(1);
  return fallback;
}

function evalBSplineBasisRow(u: number, degree: number, nCtrl: number, knots: readonly number[]): number[] {
  const basis = new Array<number>(nCtrl).fill(0);
  const uStart = knots[degree] ?? 0;
  const uEnd = knots[nCtrl] ?? 1;
  const uc = Math.max(uStart, Math.min(uEnd, u));

  // Find knot span
  let span = degree;
  if (uc >= uEnd - 1e-12) {
    span = nCtrl - 1;
    while (span > degree && knots[span]! >= uEnd - 1e-12) span--;
  } else {
    for (let i = degree; i < nCtrl; i++) {
      if (uc >= knots[i]! && uc < knots[i + 1]!) {
        span = i;
        break;
      }
    }
  }

  const N = new Array<number>(degree + 1).fill(0);
  const left = new Array<number>(degree + 1).fill(0);
  const right = new Array<number>(degree + 1).fill(0);
  N[0] = 1;
  for (let j = 1; j <= degree; j++) {
    left[j] = uc - knots[span + 1 - j]!;
    right[j] = knots[span + j]! - uc;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const denom = right[r + 1]! + left[j - r]!;
      const temp = Math.abs(denom) > 1e-12 ? N[r]! / denom : 0;
      N[r] = saved + right[r + 1]! * temp;
      saved = left[j - r]! * temp;
    }
    N[j] = saved;
  }

  for (let r = 0; r <= degree; r++) {
    const idx = span - degree + r;
    if (idx >= 0 && idx < nCtrl) {
      basis[idx] = N[r]!;
    }
  }
  return basis;
}

function normAngle2Pi(a: number): number {
  const twoPi = Math.PI * 2;
  const res = a % twoPi;
  return res < 0 ? res + twoPi : res;
}

/**
 * Parses an ISO-10303-21 ASCII STEP (`.step`/`.stp`) solid into `ParsedWrlShape[]`
 * in KiCad local footprint space (`[xRightMm, yDownMm, zUpMm]`).
 *
 * Triangulates planar `ADVANCED_FACE` loops as well as curved B-Rep surfaces
 * (`CYLINDRICAL_SURFACE`, `CONICAL_SURFACE`, `SPHERICAL_SURFACE`, `TOROIDAL_SURFACE`,
 * and `B_SPLINE_SURFACE_WITH_KNOTS`), falling back to a closed 12-triangle bounding-box
 * mesh over all `CARTESIAN_POINT`s when no triangulable faces or surfaces are present.
 */
export function parseStepAsWrlShapes(stepSource: string): ParsedWrlShape[] {
  const cartesianPoints = new Map<number, Vec3>();
  const directions = new Map<number, Vec3>();
  const axis2Placements = new Map<
    number,
    { originId: number | undefined; zDirId: number | undefined; xDirId: number | undefined }
  >();
  const planes = new Map<number, number>();
  const circles = new Map<number, { axisId: number; radius: number }>();
  const cylinders = new Map<number, { axisId: number; radius: number }>();
  const cones = new Map<number, { axisId: number; radius: number; semiAngleRad: number }>();
  const spheres = new Map<number, { axisId: number; radius: number }>();
  const tori = new Map<number, { axisId: number; majorRadius: number; minorRadius: number }>();
  const bsplineSurfaces = new Map<number, StepBSplineSurface>();

  const vertexPoints = new Map<number, number>();
  const edgeCurves = new Map<number, { v1: number; v2: number; curveId: number | undefined; sameSense: boolean }>();
  const orientedEdges = new Map<number, { edgeCurveId: number; sameSense: boolean }>();
  const edgeLoops = new Map<number, number[]>();
  const faceBounds = new Map<number, { loopId: number; sameSense: boolean; isOuter: boolean }>();
  const advancedFaces: { id: number; boundIds: number[]; surfId: number | undefined; sameSense: boolean }[] = [];

  const colours = new Map<number, Vec3>();
  const fillAreaStyleColours = new Map<number, number>();
  const fillAreaStyles = new Map<number, number[]>();
  const surfaceStyleFillAreas = new Map<number, number>();
  const surfaceSideStyles = new Map<number, number[]>();
  const surfaceStyleUsages = new Map<number, number>();
  const presentationStyleAssignments = new Map<number, number[]>();
  const styledItems: { styleIds: number[]; itemId: number }[] = [];

  for (const stmt of splitStepStatements(stepSource)) {
    const m = /^#(\d+)\s*=\s*([A-Z0-9_]+)\s*\(([\s\S]*)\)$/i.exec(stmt);
    if (!m) continue;
    const id = Number.parseInt(m[1]!, 10);
    const entity = m[2]!.toUpperCase();
    const args = splitStepArgs(m[3]!);

    switch (entity) {
      case "CARTESIAN_POINT": {
        const pt = parseStepVec3(args[1]);
        if (pt) cartesianPoints.set(id, pt);
        break;
      }
      case "DIRECTION": {
        const dir = parseStepVec3(args[1]);
        if (dir) directions.set(id, dir);
        break;
      }
      case "AXIS2_PLACEMENT_3D": {
        const originId = parseStepRef(args[1]);
        const zDirId = parseStepRef(args[2]);
        const xDirId = parseStepRef(args[3]);
        axis2Placements.set(id, { originId, zDirId, xDirId });
        break;
      }
      case "PLANE": {
        const axisId = parseStepRef(args[1]);
        if (axisId !== undefined) planes.set(id, axisId);
        break;
      }
      case "CIRCLE": {
        const axisId = parseStepRef(args[1]);
        const radius = parseStepFloat(args[2] ?? "");
        if (axisId !== undefined && Number.isFinite(radius) && radius > 0) {
          circles.set(id, { axisId, radius });
        }
        break;
      }
      case "CYLINDRICAL_SURFACE": {
        const axisId = parseStepRef(args[1]);
        const radius = parseStepFloat(args[2] ?? "");
        if (axisId !== undefined && Number.isFinite(radius) && radius > 0) {
          cylinders.set(id, { axisId, radius });
        }
        break;
      }
      case "CONICAL_SURFACE": {
        const axisId = parseStepRef(args[1]);
        const radius = parseStepFloat(args[2] ?? "");
        const semiAngleRad = parseStepFloat(args[3] ?? "");
        if (axisId !== undefined && Number.isFinite(radius) && Number.isFinite(semiAngleRad)) {
          cones.set(id, { axisId, radius, semiAngleRad });
        }
        break;
      }
      case "SPHERICAL_SURFACE": {
        const axisId = parseStepRef(args[1]);
        const radius = parseStepFloat(args[2] ?? "");
        if (axisId !== undefined && Number.isFinite(radius) && radius > 0) {
          spheres.set(id, { axisId, radius });
        }
        break;
      }
      case "TOROIDAL_SURFACE": {
        const axisId = parseStepRef(args[1]);
        const majorRadius = parseStepFloat(args[2] ?? "");
        const minorRadius = parseStepFloat(args[3] ?? "");
        if (axisId !== undefined && Number.isFinite(majorRadius) && Number.isFinite(minorRadius) && minorRadius > 0) {
          tori.set(id, { axisId, majorRadius, minorRadius });
        }
        break;
      }
      case "B_SPLINE_SURFACE_WITH_KNOTS": {
        const uDegree = Number.parseInt(args[1] ?? "", 10);
        const vDegree = Number.parseInt(args[2] ?? "", 10);
        const controlPointIds = parseStepControlGrid(args[3]);
        if (
          Number.isFinite(uDegree) &&
          Number.isFinite(vDegree) &&
          uDegree >= 1 &&
          vDegree >= 1 &&
          controlPointIds.length >= 2
        ) {
          bsplineSurfaces.set(id, {
            uDegree,
            vDegree,
            controlPointIds,
            uMults: parseStepIntList(args[8]),
            vMults: parseStepIntList(args[9]),
            uKnots: parseStepFloatList(args[10]),
            vKnots: parseStepFloatList(args[11]),
          });
        }
        break;
      }
      case "VERTEX_POINT": {
        const cpId = parseStepRef(args[1]);
        if (cpId !== undefined) vertexPoints.set(id, cpId);
        break;
      }
      case "EDGE_CURVE": {
        const v1 = parseStepRef(args[1]);
        const v2 = parseStepRef(args[2]);
        if (v1 !== undefined && v2 !== undefined) {
          edgeCurves.set(id, {
            v1,
            v2,
            curveId: parseStepRef(args[3]),
            sameSense: parseStepBool(args[4], true),
          });
        }
        break;
      }
      case "ORIENTED_EDGE": {
        const edgeCurveId = parseStepRef(args[3]);
        if (edgeCurveId !== undefined) {
          orientedEdges.set(id, { edgeCurveId, sameSense: parseStepBool(args[4], true) });
        }
        break;
      }
      case "EDGE_LOOP": {
        const oeIds = parseStepRefList(args[1]);
        if (oeIds.length > 0) edgeLoops.set(id, oeIds);
        break;
      }
      case "FACE_OUTER_BOUND":
      case "FACE_BOUND": {
        const loopId = parseStepRef(args[1]);
        if (loopId !== undefined) {
          faceBounds.set(id, {
            loopId,
            sameSense: parseStepBool(args[2], true),
            isOuter: entity === "FACE_OUTER_BOUND",
          });
        }
        break;
      }
      case "ADVANCED_FACE": {
        const boundIds = parseStepRefList(args[1]);
        const surfId = parseStepRef(args[2]);
        if (boundIds.length > 0 || surfId !== undefined) {
          advancedFaces.push({
            id,
            boundIds,
            surfId,
            sameSense: parseStepBool(args[3], true),
          });
        }
        break;
      }
      case "COLOUR_RGB": {
        const r = parseStepFloat(args[1] ?? "");
        const g = parseStepFloat(args[2] ?? "");
        const b = parseStepFloat(args[3] ?? "");
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          colours.set(id, [Math.max(0, Math.min(1, r)), Math.max(0, Math.min(1, g)), Math.max(0, Math.min(1, b))]);
        }
        break;
      }
      case "FILL_AREA_STYLE_COLOUR": {
        const cid = parseStepRef(args[1]);
        if (cid !== undefined) fillAreaStyleColours.set(id, cid);
        break;
      }
      case "FILL_AREA_STYLE": {
        const refs = parseStepRefList(args[1]);
        if (refs.length > 0) fillAreaStyles.set(id, refs);
        break;
      }
      case "SURFACE_STYLE_FILL_AREA": {
        const fasId = parseStepRef(args[0]);
        if (fasId !== undefined) surfaceStyleFillAreas.set(id, fasId);
        break;
      }
      case "SURFACE_SIDE_STYLE": {
        const refs = parseStepRefList(args[1]);
        if (refs.length > 0) surfaceSideStyles.set(id, refs);
        break;
      }
      case "SURFACE_STYLE_USAGE": {
        const sssId = parseStepRef(args[1]);
        if (sssId !== undefined) surfaceStyleUsages.set(id, sssId);
        break;
      }
      case "PRESENTATION_STYLE_ASSIGNMENT": {
        const refs = parseStepRefList(args[0]);
        if (refs.length > 0) presentationStyleAssignments.set(id, refs);
        break;
      }
      case "STYLED_ITEM": {
        const styleIds = parseStepRefList(args[1]);
        const itemId = parseStepRef(args[2]);
        if (styleIds.length > 0 && itemId !== undefined) {
          styledItems.push({ styleIds, itemId });
        }
        break;
      }
    }
  }

  const resolveAxisFrame = (axisId: number | undefined): StepAxisFrame => {
    if (axisId === undefined) return buildOrthonormalFrame([0, 0, 0]);
    const placement = axis2Placements.get(axisId);
    if (!placement) return buildOrthonormalFrame([0, 0, 0]);
    const origin =
      placement.originId !== undefined ? (cartesianPoints.get(placement.originId) ?? [0, 0, 0]) : [0, 0, 0];
    const zDir = placement.zDirId !== undefined ? directions.get(placement.zDirId) : undefined;
    const xDir = placement.xDirId !== undefined ? directions.get(placement.xDirId) : undefined;
    return buildOrthonormalFrame(origin as Vec3, zDir, xDir);
  };

  const resolveStyleColor = (styleId: number): Vec3 | undefined => {
    const ssuIds = presentationStyleAssignments.get(styleId) ?? [styleId];
    for (const ssuId of ssuIds) {
      const sssId = surfaceStyleUsages.get(ssuId) ?? ssuId;
      const ssfaIds = surfaceSideStyles.get(sssId) ?? [sssId];
      for (const ssfaId of ssfaIds) {
        const fasId = surfaceStyleFillAreas.get(ssfaId) ?? ssfaId;
        const fascIds = fillAreaStyles.get(fasId) ?? [fasId];
        for (const fascId of fascIds) {
          const cid = fillAreaStyleColours.get(fascId) ?? fascId;
          const col = colours.get(cid);
          if (col) return col;
        }
      }
    }
    return undefined;
  };

  const itemColorMap = new Map<number, Vec3>();
  let fallbackStyledColor: Vec3 | undefined;
  for (const si of styledItems) {
    for (const sid of si.styleIds) {
      const col = resolveStyleColor(sid);
      if (col) {
        itemColorMap.set(si.itemId, col);
        fallbackStyledColor ??= col;
        break;
      }
    }
  }
  const firstColour: Vec3 = fallbackStyledColor ?? colours.values().next().value ?? DEFAULT_STEP_COLOR;

  const buckets = new Map<string, { color: Vec3; verts: number[]; norms: number[] }>();
  const pushTriangle = (color: Vec3, p0: Vec3, p1: Vec3, p2: Vec3, n: Vec3) => {
    const key = `${Math.round(color[0] * 255)}_${Math.round(color[1] * 255)}_${Math.round(color[2] * 255)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { color, verts: [], norms: [] };
      buckets.set(key, bucket);
    }
    // Map STEP [x, y, z] mm -> KiCad local footprint space [xRightMm, -yDownMm, zUpMm]
    bucket.verts.push(p0[0], -p0[1], p0[2], p1[0], -p1[1], p1[2], p2[0], -p2[1], p2[2]);
    const nx = n[0];
    const ny = -n[1];
    const nz = n[2];
    bucket.norms.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  };

  const pushTriAutoNormal = (color: Vec3, p0: Vec3, p1: Vec3, p2: Vec3, flip = false) => {
    const e1x = p1[0] - p0[0],
      e1y = p1[1] - p0[1],
      e1z = p1[2] - p0[2];
    const e2x = p2[0] - p0[0],
      e2y = p2[1] - p0[1],
      e2z = p2[2] - p0[2];
    const rawN = normalizeVec3([e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x]);
    if (!rawN) return;
    if (flip) {
      pushTriangle(color, p0, p2, p1, [-rawN[0], -rawN[1], -rawN[2]]);
    } else {
      pushTriangle(color, p0, p1, p2, rawN);
    }
  };

  interface DirectedLoopEdge {
    start: Vec3;
    end: Vec3;
    curveId: number | undefined;
    netForward: boolean;
  }

  const collectDirectedEdges = (boundId: number): { edges: DirectedLoopEdge[]; sameSense: boolean } | null => {
    const fb = faceBounds.get(boundId);
    if (!fb) return null;
    const oeIds = edgeLoops.get(fb.loopId);
    if (!oeIds || oeIds.length === 0) return null;

    const edges: DirectedLoopEdge[] = [];
    for (const oeId of oeIds) {
      const oe = orientedEdges.get(oeId);
      const ecId = oe ? oe.edgeCurveId : oeId;
      const ec = edgeCurves.get(ecId);
      if (!ec) continue;
      const oeForward = oe ? oe.sameSense : true;
      const startVp = oeForward ? ec.v1 : ec.v2;
      const endVp = oeForward ? ec.v2 : ec.v1;
      const startCp = vertexPoints.get(startVp);
      const endCp = vertexPoints.get(endVp);
      const pStart = startCp !== undefined ? cartesianPoints.get(startCp) : undefined;
      const pEnd = endCp !== undefined ? cartesianPoints.get(endCp) : undefined;
      if (!pStart || !pEnd) continue;
      edges.push({
        start: pStart,
        end: pEnd,
        curveId: ec.curveId,
        netForward: oeForward === ec.sameSense,
      });
    }
    if (edges.length === 0) return null;
    if (!fb.sameSense) {
      edges.reverse();
      for (const de of edges) {
        const tmp = de.start;
        de.start = de.end;
        de.end = tmp;
        de.netForward = !de.netForward;
      }
    }
    return { edges, sameSense: fb.sameSense };
  };

  const collectFaceLoopPoints = (boundIds: readonly number[]): { pts: Vec3[]; edges: DirectedLoopEdge[] } => {
    const pts: Vec3[] = [];
    const allEdges: DirectedLoopEdge[] = [];
    for (const bid of boundIds) {
      const res = collectDirectedEdges(bid);
      if (!res) continue;
      for (const de of res.edges) {
        allEdges.push(de);
        pts.push(de.start, de.end);
      }
    }
    return { pts, edges: allEdges };
  };

  // Track planar face anchors so cylinders/cones avoid emitting duplicate caps when PLANEs exist
  const planarFacesInfo: { planeOrigin: Vec3; normal: Vec3 }[] = [];

  const hasPlanarCapAt = (center: Vec3, axisDir: Vec3): boolean => {
    for (const pf of planarFacesInfo) {
      const dot = Math.abs(pf.normal[0] * axisDir[0] + pf.normal[1] * axisDir[1] + pf.normal[2] * axisDir[2]);
      if (dot < 0.99) continue;
      const dz =
        (pf.planeOrigin[0] - center[0]) * axisDir[0] +
        (pf.planeOrigin[1] - center[1]) * axisDir[1] +
        (pf.planeOrigin[2] - center[2]) * axisDir[2];
      if (Math.abs(dz) <= 1e-3) return true;
    }
    return false;
  };

  const computeCylindricalBounds = (
    frame: StepAxisFrame,
    edges: readonly DirectedLoopEdge[],
    pts: readonly Vec3[],
    fallbackHeight: number,
  ): { zMin: number; zMax: number; thetaMin: number; thetaMax: number } => {
    let zMin = Infinity;
    let zMax = -Infinity;
    const samplePts = pts.length > 0 ? pts : Array.from(cartesianPoints.values());

    for (const p of samplePts) {
      const dx = p[0] - frame.origin[0];
      const dy = p[1] - frame.origin[1];
      const dz = p[2] - frame.origin[2];
      const z = dx * frame.wAxis[0] + dy * frame.wAxis[1] + dz * frame.wAxis[2];
      if (z < zMin) zMin = z;
      if (z > zMax) zMax = z;
    }

    if (!Number.isFinite(zMin) || !Number.isFinite(zMax) || zMax - zMin <= 1e-7) {
      zMin = 0;
      zMax = fallbackHeight;
    }

    // Inspect CIRCLE edge curves in the face loop to resolve partial arc [thetaMin, thetaMax]
    for (const de of edges) {
      const circ = de.curveId !== undefined ? circles.get(de.curveId) : undefined;
      if (!circ) continue;
      const distStartEnd = Math.hypot(de.end[0] - de.start[0], de.end[1] - de.start[1], de.end[2] - de.start[2]);
      if (distStartEnd <= 1e-6) {
        return { zMin, zMax, thetaMin: 0, thetaMax: Math.PI * 2 };
      }
      const cFrame = resolveAxisFrame(circ.axisId);
      const sVec: Vec3 = [de.start[0] - frame.origin[0], de.start[1] - frame.origin[1], de.start[2] - frame.origin[2]];
      const eVec: Vec3 = [de.end[0] - frame.origin[0], de.end[1] - frame.origin[1], de.end[2] - frame.origin[2]];
      const th0 = Math.atan2(
        sVec[0] * frame.vAxis[0] + sVec[1] * frame.vAxis[1] + sVec[2] * frame.vAxis[2],
        sVec[0] * frame.uAxis[0] + sVec[1] * frame.uAxis[1] + sVec[2] * frame.uAxis[2],
      );
      const th1 = Math.atan2(
        eVec[0] * frame.vAxis[0] + eVec[1] * frame.vAxis[1] + eVec[2] * frame.vAxis[2],
        eVec[0] * frame.uAxis[0] + eVec[1] * frame.uAxis[1] + eVec[2] * frame.uAxis[2],
      );
      const axisDot =
        cFrame.wAxis[0] * frame.wAxis[0] + cFrame.wAxis[1] * frame.wAxis[1] + cFrame.wAxis[2] * frame.wAxis[2];
      const ccwAroundW = de.netForward ? axisDot >= 0 : axisDot < 0;
      if (ccwAroundW) {
        let span = normAngle2Pi(th1 - th0);
        if (span <= 1e-6) span = Math.PI * 2;
        return { zMin, zMax, thetaMin: th0, thetaMax: th0 + span };
      }
      let span = normAngle2Pi(th0 - th1);
      if (span <= 1e-6) span = Math.PI * 2;
      return { zMin, zMax, thetaMin: th1, thetaMax: th1 + span };
    }

    // Fallback: inspect unique radial vertex angles from loop points
    const uniqueThetas: number[] = [];
    for (const p of pts) {
      const dx = p[0] - frame.origin[0];
      const dy = p[1] - frame.origin[1];
      const dz = p[2] - frame.origin[2];
      const ux = dx * frame.uAxis[0] + dy * frame.uAxis[1] + dz * frame.uAxis[2];
      const vy = dx * frame.vAxis[0] + dy * frame.vAxis[1] + dz * frame.vAxis[2];
      if (Math.hypot(ux, vy) <= 1e-6) continue;
      const th = normAngle2Pi(Math.atan2(vy, ux));
      if (!uniqueThetas.some((t) => Math.abs(t - th) < 1e-4 || Math.abs(Math.abs(t - th) - Math.PI * 2) < 1e-4)) {
        uniqueThetas.push(th);
      }
    }

    if (uniqueThetas.length >= 2) {
      uniqueThetas.sort((a, b) => a - b);
      // Find largest gap on circle; complement is the minor arc if gap > PI + eps
      let maxGap = 0;
      let maxGapEnd = 0;
      for (let i = 0; i < uniqueThetas.length; i++) {
        const a = uniqueThetas[i]!;
        const b = i + 1 < uniqueThetas.length ? uniqueThetas[i + 1]! : uniqueThetas[0]! + Math.PI * 2;
        const gap = b - a;
        if (gap > maxGap) {
          maxGap = gap;
          maxGapEnd = b;
        }
      }
      if (maxGap > Math.PI + 1e-4) {
        const tStart = maxGapEnd;
        const tSpan = Math.PI * 2 - maxGap;
        return { zMin, zMax, thetaMin: tStart, thetaMax: tStart + tSpan };
      }
    }

    return { zMin, zMax, thetaMin: 0, thetaMax: Math.PI * 2 };
  };

  const tessellateCylinder = (
    color: Vec3,
    frame: StepAxisFrame,
    radius: number,
    zMin: number,
    zMax: number,
    thetaMin: number,
    thetaMax: number,
    flip: boolean,
    emitCaps: boolean,
  ) => {
    const thetaSpan = thetaMax - thetaMin;
    const segs = Math.max(8, Math.ceil((Math.abs(thetaSpan) / (Math.PI * 2)) * 32));
    const evalCyl = (th: number, z: number): [Vec3, Vec3] => {
      const c = Math.cos(th);
      const s = Math.sin(th);
      const rx = c * frame.uAxis[0] + s * frame.vAxis[0];
      const ry = c * frame.uAxis[1] + s * frame.vAxis[1];
      const rz = c * frame.uAxis[2] + s * frame.vAxis[2];
      const pt: Vec3 = [
        frame.origin[0] + radius * rx + z * frame.wAxis[0],
        frame.origin[1] + radius * ry + z * frame.wAxis[1],
        frame.origin[2] + radius * rz + z * frame.wAxis[2],
      ];
      const n: Vec3 = flip ? [-rx, -ry, -rz] : [rx, ry, rz];
      return [pt, n];
    };

    for (let i = 0; i < segs; i++) {
      const th0 = thetaMin + (thetaSpan * i) / segs;
      const th1 = thetaMin + (thetaSpan * (i + 1)) / segs;
      const [p00, n0] = evalCyl(th0, zMin);
      const [p10, n1] = evalCyl(th1, zMin);
      const [p01] = evalCyl(th0, zMax);
      const [p11] = evalCyl(th1, zMax);

      if (flip) {
        pushTriangle(color, p00, p11, p10, n0);
        pushTriangle(color, p00, p01, p11, n1);
      } else {
        pushTriangle(color, p00, p10, p11, n0);
        pushTriangle(color, p00, p11, p01, n1);
      }
    }

    if (emitCaps && Math.abs(thetaSpan) >= Math.PI * 2 - 1e-3 && radius > 1e-6) {
      const botCenter: Vec3 = [
        frame.origin[0] + zMin * frame.wAxis[0],
        frame.origin[1] + zMin * frame.wAxis[1],
        frame.origin[2] + zMin * frame.wAxis[2],
      ];
      const topCenter: Vec3 = [
        frame.origin[0] + zMax * frame.wAxis[0],
        frame.origin[1] + zMax * frame.wAxis[1],
        frame.origin[2] + zMax * frame.wAxis[2],
      ];
      const needBotCap = !hasPlanarCapAt(botCenter, frame.wAxis);
      const needTopCap = !hasPlanarCapAt(topCenter, frame.wAxis);
      const botN: Vec3 = flip ? frame.wAxis : [-frame.wAxis[0], -frame.wAxis[1], -frame.wAxis[2]];
      const topN: Vec3 = flip ? [-frame.wAxis[0], -frame.wAxis[1], -frame.wAxis[2]] : frame.wAxis;

      for (let i = 0; i < segs; i++) {
        const th0 = thetaMin + (thetaSpan * i) / segs;
        const th1 = thetaMin + (thetaSpan * (i + 1)) / segs;
        const [p00] = evalCyl(th0, zMin);
        const [p10] = evalCyl(th1, zMin);
        const [p01] = evalCyl(th0, zMax);
        const [p11] = evalCyl(th1, zMax);
        if (needBotCap) {
          if (flip) pushTriangle(color, botCenter, p00, p10, botN);
          else pushTriangle(color, botCenter, p10, p00, botN);
        }
        if (needTopCap) {
          if (flip) pushTriangle(color, topCenter, p11, p01, topN);
          else pushTriangle(color, topCenter, p01, p11, topN);
        }
      }
    }
  };

  const tessellateCone = (
    color: Vec3,
    frame: StepAxisFrame,
    baseRadius: number,
    semiAngleRad: number,
    zMin: number,
    zMax: number,
    thetaMin: number,
    thetaMax: number,
    flip: boolean,
    emitCaps: boolean,
  ) => {
    const thetaSpan = thetaMax - thetaMin;
    const segs = Math.max(8, Math.ceil((Math.abs(thetaSpan) / (Math.PI * 2)) * 32));
    const tanA = Math.tan(semiAngleRad);
    const cosA = Math.cos(semiAngleRad);
    const sinA = Math.sin(semiAngleRad);

    const radiusAt = (z: number): number => Math.max(0, baseRadius + z * tanA);
    const r0 = radiusAt(zMin);
    const r1 = radiusAt(zMax);

    const evalCone = (th: number, z: number, r: number): [Vec3, Vec3] => {
      const c = Math.cos(th);
      const s = Math.sin(th);
      const rx = c * frame.uAxis[0] + s * frame.vAxis[0];
      const ry = c * frame.uAxis[1] + s * frame.vAxis[1];
      const rz = c * frame.uAxis[2] + s * frame.vAxis[2];
      const pt: Vec3 = [
        frame.origin[0] + r * rx + z * frame.wAxis[0],
        frame.origin[1] + r * ry + z * frame.wAxis[1],
        frame.origin[2] + r * rz + z * frame.wAxis[2],
      ];
      const rawN: Vec3 = [
        cosA * rx - sinA * frame.wAxis[0],
        cosA * ry - sinA * frame.wAxis[1],
        cosA * rz - sinA * frame.wAxis[2],
      ];
      const n = normalizeVec3(rawN) ?? [rx, ry, rz];
      return [pt, flip ? [-n[0], -n[1], -n[2]] : n];
    };

    for (let i = 0; i < segs; i++) {
      const th0 = thetaMin + (thetaSpan * i) / segs;
      const th1 = thetaMin + (thetaSpan * (i + 1)) / segs;
      const [p00, n0] = evalCone(th0, zMin, r0);
      const [p10, n1] = evalCone(th1, zMin, r0);
      const [p01] = evalCone(th0, zMax, r1);
      const [p11] = evalCone(th1, zMax, r1);

      if (r0 > 1e-6 && r1 > 1e-6) {
        if (flip) {
          pushTriangle(color, p00, p11, p10, n0);
          pushTriangle(color, p00, p01, p11, n1);
        } else {
          pushTriangle(color, p00, p10, p11, n0);
          pushTriangle(color, p00, p11, p01, n1);
        }
      } else if (r0 > 1e-6) {
        if (flip) pushTriangle(color, p00, p01, p10, n0);
        else pushTriangle(color, p00, p10, p01, n0);
      } else if (r1 > 1e-6) {
        if (flip) pushTriangle(color, p00, p01, p11, n0);
        else pushTriangle(color, p00, p11, p01, n0);
      }
    }

    if (emitCaps && Math.abs(thetaSpan) >= Math.PI * 2 - 1e-3) {
      if (r0 > 1e-6) {
        const botCenter: Vec3 = [
          frame.origin[0] + zMin * frame.wAxis[0],
          frame.origin[1] + zMin * frame.wAxis[1],
          frame.origin[2] + zMin * frame.wAxis[2],
        ];
        if (!hasPlanarCapAt(botCenter, frame.wAxis)) {
          const botN: Vec3 = flip ? frame.wAxis : [-frame.wAxis[0], -frame.wAxis[1], -frame.wAxis[2]];
          for (let i = 0; i < segs; i++) {
            const th0 = thetaMin + (thetaSpan * i) / segs;
            const th1 = thetaMin + (thetaSpan * (i + 1)) / segs;
            const [p00] = evalCone(th0, zMin, r0);
            const [p10] = evalCone(th1, zMin, r0);
            if (flip) pushTriangle(color, botCenter, p00, p10, botN);
            else pushTriangle(color, botCenter, p10, p00, botN);
          }
        }
      }
      if (r1 > 1e-6) {
        const topCenter: Vec3 = [
          frame.origin[0] + zMax * frame.wAxis[0],
          frame.origin[1] + zMax * frame.wAxis[1],
          frame.origin[2] + zMax * frame.wAxis[2],
        ];
        if (!hasPlanarCapAt(topCenter, frame.wAxis)) {
          const topN: Vec3 = flip ? [-frame.wAxis[0], -frame.wAxis[1], -frame.wAxis[2]] : frame.wAxis;
          for (let i = 0; i < segs; i++) {
            const th0 = thetaMin + (thetaSpan * i) / segs;
            const th1 = thetaMin + (thetaSpan * (i + 1)) / segs;
            const [p01] = evalCone(th0, zMax, r1);
            const [p11] = evalCone(th1, zMax, r1);
            if (flip) pushTriangle(color, topCenter, p11, p01, topN);
            else pushTriangle(color, topCenter, p01, p11, topN);
          }
        }
      }
    }
  };

  const tessellateSphere = (color: Vec3, frame: StepAxisFrame, radius: number, pts: readonly Vec3[], flip: boolean) => {
    let phiMin = -Math.PI * 0.5;
    let phiMax = Math.PI * 0.5;
    if (pts.length >= 2) {
      let minPhi = Infinity;
      let maxPhi = -Infinity;
      for (const p of pts) {
        const dz =
          (p[0] - frame.origin[0]) * frame.wAxis[0] +
          (p[1] - frame.origin[1]) * frame.wAxis[1] +
          (p[2] - frame.origin[2]) * frame.wAxis[2];
        const sinPhi = Math.max(-1, Math.min(1, dz / radius));
        const phi = Math.asin(sinPhi);
        if (phi < minPhi) minPhi = phi;
        if (phi > maxPhi) maxPhi = phi;
      }
      if (Number.isFinite(minPhi) && maxPhi - minPhi > 1e-3 && maxPhi - minPhi < Math.PI - 1e-3) {
        phiMin = minPhi;
        phiMax = maxPhi;
      }
    }

    const uSegs = 24;
    const vSegs = 16;
    const evalSphere = (theta: number, phi: number): [Vec3, Vec3] => {
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);
      const ct = Math.cos(theta);
      const st = Math.sin(theta);
      const nx = cp * ct * frame.uAxis[0] + cp * st * frame.vAxis[0] + sp * frame.wAxis[0];
      const ny = cp * ct * frame.uAxis[1] + cp * st * frame.vAxis[1] + sp * frame.wAxis[1];
      const nz = cp * ct * frame.uAxis[2] + cp * st * frame.vAxis[2] + sp * frame.wAxis[2];
      const pt: Vec3 = [frame.origin[0] + radius * nx, frame.origin[1] + radius * ny, frame.origin[2] + radius * nz];
      const n: Vec3 = flip ? [-nx, -ny, -nz] : [nx, ny, nz];
      return [pt, n];
    };

    for (let iv = 0; iv < vSegs; iv++) {
      const phi0 = phiMin + ((phiMax - phiMin) * iv) / vSegs;
      const phi1 = phiMin + ((phiMax - phiMin) * (iv + 1)) / vSegs;
      const deg0 = Math.abs(Math.cos(phi0)) < 1e-5;
      const deg1 = Math.abs(Math.cos(phi1)) < 1e-5;

      for (let iu = 0; iu < uSegs; iu++) {
        const th0 = (Math.PI * 2 * iu) / uSegs;
        const th1 = (Math.PI * 2 * (iu + 1)) / uSegs;
        const [p00, n00] = evalSphere(th0, phi0);
        const [p10] = evalSphere(th1, phi0);
        const [p01, n01] = evalSphere(th0, phi1);
        const [p11] = evalSphere(th1, phi1);

        if (deg0 && !deg1) {
          if (flip) pushTriangle(color, p00, p11, p01, n01);
          else pushTriangle(color, p00, p01, p11, n01);
        } else if (deg1 && !deg0) {
          if (flip) pushTriangle(color, p00, p10, p01, n00);
          else pushTriangle(color, p00, p01, p10, n00);
        } else if (!deg0 && !deg1) {
          if (flip) {
            pushTriangle(color, p00, p11, p10, n00);
            pushTriangle(color, p00, p01, p11, n01);
          } else {
            pushTriangle(color, p00, p10, p11, n00);
            pushTriangle(color, p00, p11, p01, n01);
          }
        }
      }
    }
  };

  const tessellateTorus = (
    color: Vec3,
    frame: StepAxisFrame,
    majorRadius: number,
    minorRadius: number,
    flip: boolean,
  ) => {
    const uSegs = 28;
    const vSegs = 16;
    const evalTorus = (theta: number, phi: number): [Vec3, Vec3] => {
      const ct = Math.cos(theta);
      const st = Math.sin(theta);
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);
      const radX = ct * frame.uAxis[0] + st * frame.vAxis[0];
      const radY = ct * frame.uAxis[1] + st * frame.vAxis[1];
      const radZ = ct * frame.uAxis[2] + st * frame.vAxis[2];
      const nx = cp * radX + sp * frame.wAxis[0];
      const ny = cp * radY + sp * frame.wAxis[1];
      const nz = cp * radZ + sp * frame.wAxis[2];
      const ringR = majorRadius + minorRadius * cp;
      const pt: Vec3 = [
        frame.origin[0] + ringR * radX + minorRadius * sp * frame.wAxis[0],
        frame.origin[1] + ringR * radY + minorRadius * sp * frame.wAxis[1],
        frame.origin[2] + ringR * radZ + minorRadius * sp * frame.wAxis[2],
      ];
      return [pt, flip ? [-nx, -ny, -nz] : [nx, ny, nz]];
    };

    for (let iu = 0; iu < uSegs; iu++) {
      const th0 = (Math.PI * 2 * iu) / uSegs;
      const th1 = (Math.PI * 2 * (iu + 1)) / uSegs;
      for (let iv = 0; iv < vSegs; iv++) {
        const phi0 = (Math.PI * 2 * iv) / vSegs;
        const phi1 = (Math.PI * 2 * (iv + 1)) / vSegs;
        const [p00, n00] = evalTorus(th0, phi0);
        const [p10] = evalTorus(th1, phi0);
        const [p01, n01] = evalTorus(th0, phi1);
        const [p11] = evalTorus(th1, phi1);
        if (flip) {
          pushTriangle(color, p00, p11, p10, n00);
          pushTriangle(color, p00, p01, p11, n01);
        } else {
          pushTriangle(color, p00, p10, p11, n00);
          pushTriangle(color, p00, p11, p01, n01);
        }
      }
    }
  };

  const tessellateBSplineSurface = (color: Vec3, surf: StepBSplineSurface, flip: boolean) => {
    const nU = surf.controlPointIds.length;
    const nV = surf.controlPointIds[0]?.length ?? 0;
    if (nU < 2 || nV < 2) return;
    const degU = Math.min(surf.uDegree, nU - 1);
    const degV = Math.min(surf.vDegree, nV - 1);

    const grid: Vec3[][] = [];
    for (let i = 0; i < nU; i++) {
      const rowIds = surf.controlPointIds[i]!;
      const rowPts: Vec3[] = [];
      for (let j = 0; j < nV; j++) {
        const pt = cartesianPoints.get(rowIds[j]!);
        if (!pt) return;
        rowPts.push(pt);
      }
      grid.push(rowPts);
    }

    const uKnots = expandKnotVector(surf.uKnots, surf.uMults, nU, degU);
    const vKnots = expandKnotVector(surf.vKnots, surf.vMults, nV, degV);
    const uMin = uKnots[degU] ?? 0;
    const uMax = uKnots[nU] ?? 1;
    const vMin = vKnots[degV] ?? 0;
    const vMax = vKnots[nV] ?? 1;

    const uSteps = 16;
    const vSteps = 16;
    const samples: Vec3[][] = [];

    for (let iu = 0; iu <= uSteps; iu++) {
      const u = uMin + ((uMax - uMin) * iu) / uSteps;
      const bu = evalBSplineBasisRow(u, degU, nU, uKnots);
      const row: Vec3[] = [];
      for (let iv = 0; iv <= vSteps; iv++) {
        const v = vMin + ((vMax - vMin) * iv) / vSteps;
        const bv = evalBSplineBasisRow(v, degV, nV, vKnots);
        let px = 0;
        let py = 0;
        let pz = 0;
        for (let i = 0; i < nU; i++) {
          const wU = bu[i]!;
          if (wU === 0) continue;
          const ctrlRow = grid[i]!;
          for (let j = 0; j < nV; j++) {
            const w = wU * bv[j]!;
            if (w === 0) continue;
            const cp = ctrlRow[j]!;
            px += w * cp[0];
            py += w * cp[1];
            pz += w * cp[2];
          }
        }
        row.push([px, py, pz]);
      }
      samples.push(row);
    }

    for (let iu = 0; iu < uSteps; iu++) {
      for (let iv = 0; iv < vSteps; iv++) {
        const p00 = samples[iu]![iv]!;
        const p10 = samples[iu + 1]![iv]!;
        const p01 = samples[iu]![iv + 1]!;
        const p11 = samples[iu + 1]![iv + 1]!;
        pushTriAutoNormal(color, p00, p10, p11, flip);
        pushTriAutoNormal(color, p00, p11, p01, flip);
      }
    }
  };

  // Pass 1: Process planar faces first (sampling CIRCLE edges when present)
  const curvedFaceQueue: typeof advancedFaces = [];
  const referencedSurfIds = new Set<number>();

  for (const face of advancedFaces) {
    if (face.surfId !== undefined) referencedSurfIds.add(face.surfId);
    const surfId = face.surfId;
    if (
      surfId !== undefined &&
      (cylinders.has(surfId) ||
        cones.has(surfId) ||
        spheres.has(surfId) ||
        tori.has(surfId) ||
        bsplineSurfaces.has(surfId))
    ) {
      curvedFaceQueue.push(face);
      continue;
    }

    if (face.boundIds.length === 0) continue;
    let outerBoundId = face.boundIds[0]!;
    for (const bid of face.boundIds) {
      const fb = faceBounds.get(bid);
      if (fb?.isOuter) {
        outerBoundId = bid;
        break;
      }
    }
    const collected = collectDirectedEdges(outerBoundId);
    if (!collected) continue;

    const loopPts: Vec3[] = [];
    const pushLoopPt = (pt: Vec3) => {
      const prev = loopPts[loopPts.length - 1];
      if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) > 1e-7) {
        loopPts.push(pt);
      }
    };

    for (const de of collected.edges) {
      pushLoopPt(de.start);
      const circ = de.curveId !== undefined ? circles.get(de.curveId) : undefined;
      if (circ) {
        const cFrame = resolveAxisFrame(circ.axisId);
        const sVec: Vec3 = [
          de.start[0] - cFrame.origin[0],
          de.start[1] - cFrame.origin[1],
          de.start[2] - cFrame.origin[2],
        ];
        const eVec: Vec3 = [de.end[0] - cFrame.origin[0], de.end[1] - cFrame.origin[1], de.end[2] - cFrame.origin[2]];
        const th0 = Math.atan2(
          sVec[0] * cFrame.vAxis[0] + sVec[1] * cFrame.vAxis[1] + sVec[2] * cFrame.vAxis[2],
          sVec[0] * cFrame.uAxis[0] + sVec[1] * cFrame.uAxis[1] + sVec[2] * cFrame.uAxis[2],
        );
        const th1 = Math.atan2(
          eVec[0] * cFrame.vAxis[0] + eVec[1] * cFrame.vAxis[1] + eVec[2] * cFrame.vAxis[2],
          eVec[0] * cFrame.uAxis[0] + eVec[1] * cFrame.uAxis[1] + eVec[2] * cFrame.uAxis[2],
        );
        const distSE = Math.hypot(de.end[0] - de.start[0], de.end[1] - de.start[1], de.end[2] - de.start[2]);
        let sweep = 0;
        if (distSE <= 1e-6) {
          sweep = de.netForward ? Math.PI * 2 : -Math.PI * 2;
        } else if (de.netForward) {
          sweep = normAngle2Pi(th1 - th0);
          if (sweep <= 1e-6) sweep = Math.PI * 2;
        } else {
          sweep = -normAngle2Pi(th0 - th1);
          if (sweep >= -1e-6) sweep = -Math.PI * 2;
        }
        const arcSegs = Math.max(4, Math.ceil((Math.abs(sweep) / (Math.PI * 2)) * 24));
        for (let k = 1; k < arcSegs; k++) {
          const th = th0 + (sweep * k) / arcSegs;
          const ct = Math.cos(th);
          const st = Math.sin(th);
          pushLoopPt([
            cFrame.origin[0] + circ.radius * (ct * cFrame.uAxis[0] + st * cFrame.vAxis[0]),
            cFrame.origin[1] + circ.radius * (ct * cFrame.uAxis[1] + st * cFrame.vAxis[1]),
            cFrame.origin[2] + circ.radius * (ct * cFrame.uAxis[2] + st * cFrame.vAxis[2]),
          ]);
        }
      }
    }
    if (loopPts.length >= 2) {
      const first = loopPts[0]!;
      const last = loopPts[loopPts.length - 1]!;
      if (Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) <= 1e-7) {
        loopPts.pop();
      }
    }
    if (loopPts.length < 3) continue;

    let normal = computeNewellNormal(loopPts);
    if (!normal) continue;

    let planeDir: Vec3 | null = null;
    if (surfId !== undefined) {
      const axisId = planes.get(surfId);
      if (axisId !== undefined) {
        planeDir = resolveAxisFrame(axisId).wAxis;
      }
    }

    if (planeDir) {
      const expected: Vec3 = face.sameSense ? planeDir : [-planeDir[0], -planeDir[1], -planeDir[2]];
      const dot = normal[0] * expected[0] + normal[1] * expected[1] + normal[2] * expected[2];
      if (dot < 0) {
        loopPts.reverse();
        normal = [-normal[0], -normal[1], -normal[2]];
      }
    } else if (!face.sameSense) {
      loopPts.reverse();
      normal = [-normal[0], -normal[1], -normal[2]];
    }

    planarFacesInfo.push({ planeOrigin: loopPts[0]!, normal });

    const tris = triangulatePlanarLoop(loopPts, normal);
    const faceColor = itemColorMap.get(face.id) ?? firstColour;
    for (const [i0, i1, i2] of tris) {
      pushTriangle(faceColor, loopPts[i0]!, loopPts[i1]!, loopPts[i2]!, normal);
    }
  }

  // Pass 2: Tessellate curved ADVANCED_FACEs
  for (const face of curvedFaceQueue) {
    const surfId = face.surfId!;
    const faceColor = itemColorMap.get(face.id) ?? firstColour;
    const { pts, edges } = collectFaceLoopPoints(face.boundIds);
    const flip = !face.sameSense;

    const cyl = cylinders.get(surfId);
    if (cyl) {
      const frame = resolveAxisFrame(cyl.axisId);
      const { zMin, zMax, thetaMin, thetaMax } = computeCylindricalBounds(frame, edges, pts, cyl.radius * 2);
      tessellateCylinder(faceColor, frame, cyl.radius, zMin, zMax, thetaMin, thetaMax, flip, true);
      continue;
    }

    const cone = cones.get(surfId);
    if (cone) {
      const frame = resolveAxisFrame(cone.axisId);
      const fallbackH = Math.abs(cone.radius) > 1e-6 ? Math.abs(cone.radius) * 2 : 4;
      const { zMin, zMax, thetaMin, thetaMax } = computeCylindricalBounds(frame, edges, pts, fallbackH);
      tessellateCone(faceColor, frame, cone.radius, cone.semiAngleRad, zMin, zMax, thetaMin, thetaMax, flip, true);
      continue;
    }

    const sph = spheres.get(surfId);
    if (sph) {
      const frame = resolveAxisFrame(sph.axisId);
      tessellateSphere(faceColor, frame, sph.radius, pts, flip);
      continue;
    }

    const tor = tori.get(surfId);
    if (tor) {
      const frame = resolveAxisFrame(tor.axisId);
      tessellateTorus(faceColor, frame, tor.majorRadius, tor.minorRadius, flip);
      continue;
    }

    const bs = bsplineSurfaces.get(surfId);
    if (bs) {
      tessellateBSplineSurface(faceColor, bs, flip);
      continue;
    }
  }

  // Pass 3: Tessellate any standalone curved surfaces not referenced by an ADVANCED_FACE
  for (const [sid, cyl] of cylinders) {
    if (referencedSurfIds.has(sid)) continue;
    const frame = resolveAxisFrame(cyl.axisId);
    const { zMin, zMax, thetaMin, thetaMax } = computeCylindricalBounds(frame, [], [], cyl.radius * 2);
    tessellateCylinder(
      itemColorMap.get(sid) ?? firstColour,
      frame,
      cyl.radius,
      zMin,
      zMax,
      thetaMin,
      thetaMax,
      false,
      true,
    );
  }
  for (const [sid, cone] of cones) {
    if (referencedSurfIds.has(sid)) continue;
    const frame = resolveAxisFrame(cone.axisId);
    const fallbackH = Math.abs(cone.radius) > 1e-6 ? Math.abs(cone.radius) * 2 : 4;
    const { zMin, zMax, thetaMin, thetaMax } = computeCylindricalBounds(frame, [], [], fallbackH);
    tessellateCone(
      itemColorMap.get(sid) ?? firstColour,
      frame,
      cone.radius,
      cone.semiAngleRad,
      zMin,
      zMax,
      thetaMin,
      thetaMax,
      false,
      true,
    );
  }
  for (const [sid, sph] of spheres) {
    if (referencedSurfIds.has(sid)) continue;
    tessellateSphere(itemColorMap.get(sid) ?? firstColour, resolveAxisFrame(sph.axisId), sph.radius, [], false);
  }
  for (const [sid, tor] of tori) {
    if (referencedSurfIds.has(sid)) continue;
    tessellateTorus(
      itemColorMap.get(sid) ?? firstColour,
      resolveAxisFrame(tor.axisId),
      tor.majorRadius,
      tor.minorRadius,
      false,
    );
  }
  for (const [sid, bs] of bsplineSurfaces) {
    if (referencedSurfIds.has(sid)) continue;
    tessellateBSplineSurface(itemColorMap.get(sid) ?? firstColour, bs, false);
  }

  const shapes: ParsedWrlShape[] = [];
  for (const bucket of buckets.values()) {
    const triVerts = Math.floor(bucket.verts.length / 3);
    if (triVerts < 3) continue;
    const indices = new Uint32Array(triVerts);
    for (let i = 0; i < triVerts; i++) indices[i] = i;
    shapes.push({
      diffuseColor: bucket.color,
      verticesMm: new Float32Array(bucket.verts),
      normals: new Float32Array(bucket.norms),
      indices,
    });
  }
  if (shapes.length > 0) return shapes;

  // Fallback: bounding-box mesh over all CARTESIAN_POINT coordinates when >= 2 distinct points exist
  if (cartesianPoints.size >= 2) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minYDown = Infinity;
    let maxYDown = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (const pt of cartesianPoints.values()) {
      const x = pt[0];
      const yDown = -pt[1];
      const z = pt[2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (yDown < minYDown) minYDown = yDown;
      if (yDown > maxYDown) maxYDown = yDown;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }

    if (Number.isFinite(minX) && (maxX - minX > 1e-9 || maxYDown - minYDown > 1e-9 || maxZ - minZ > 1e-9)) {
      return [emitAabbShape(minX, maxX, minYDown, maxYDown, minZ, maxZ, firstColour)];
    }
  }

  return [];
}

export function resolveModelAssetText(
  modelPath: string,
  assets?: Readonly<Record<string, string>>,
): { ext: "wrl" | "obj" | "step"; text: string } | null {
  if (!assets || !modelPath) return null;
  const normalized = normalizePosixPath(modelPath.replace(/\\/g, "/").replace(/^\$\{[^}]+\}\//, "")).replace(
    /^\/+/,
    "",
  );
  const lower = normalized.toLowerCase();
  const ext: "wrl" | "obj" | "step" | null = lower.endsWith(".wrl")
    ? "wrl"
    : lower.endsWith(".obj")
      ? "obj"
      : lower.endsWith(".step") || lower.endsWith(".stp")
        ? "step"
        : null;
  if (!ext) return null;

  if (assets[modelPath]) return { ext, text: assets[modelPath]! };
  if (assets[normalized]) return { ext, text: assets[normalized]! };

  const base = basenamePosix(normalized).toLowerCase();
  for (const [k, v] of Object.entries(assets)) {
    const kNorm = normalizePosixPath(k).toLowerCase();
    if (kNorm === lower || kNorm.endsWith(`/${lower}`) || kNorm.endsWith(`/${base}`) || kNorm === base) {
      return { ext, text: v };
    }
  }
  return null;
}

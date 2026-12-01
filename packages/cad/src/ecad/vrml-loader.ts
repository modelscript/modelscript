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

/**
 * Parses an ISO-10303-21 ASCII STEP (`.step`/`.stp`) solid into `ParsedWrlShape[]`
 * in KiCad local footprint space (`[xRightMm, yDownMm, zUpMm]`).
 *
 * Triangulates planar `ADVANCED_FACE` loops via `FACE_OUTER_BOUND` -> `EDGE_LOOP` ->
 * `ORIENTED_EDGE` -> `EDGE_CURVE` -> `VERTEX_POINT` -> `CARTESIAN_POINT`, and falls
 * back to a closed 12-triangle bounding-box mesh over all `CARTESIAN_POINT`s when no
 * triangulable planar faces are present.
 */
export function parseStepAsWrlShapes(stepSource: string): ParsedWrlShape[] {
  const cartesianPoints = new Map<number, Vec3>();
  const directions = new Map<number, Vec3>();
  const axis2Placements = new Map<number, number>();
  const planes = new Map<number, number>();
  const vertexPoints = new Map<number, number>();
  const edgeCurves = new Map<number, { v1: number; v2: number }>();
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
        const zDirId = parseStepRef(args[2]);
        if (zDirId !== undefined) axis2Placements.set(id, zDirId);
        break;
      }
      case "PLANE": {
        const axisId = parseStepRef(args[1]);
        if (axisId !== undefined) planes.set(id, axisId);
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
        if (v1 !== undefined && v2 !== undefined) edgeCurves.set(id, { v1, v2 });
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
        if (boundIds.length > 0) {
          advancedFaces.push({
            id,
            boundIds,
            surfId: parseStepRef(args[2]),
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

  for (const face of advancedFaces) {
    let outerBound = faceBounds.get(face.boundIds[0]!);
    for (const bid of face.boundIds) {
      const fb = faceBounds.get(bid);
      if (fb?.isOuter) {
        outerBound = fb;
        break;
      }
    }
    if (!outerBound) continue;

    const oeIds = edgeLoops.get(outerBound.loopId);
    if (!oeIds || oeIds.length < 3) continue;

    const directedEdges: { start: Vec3; end: Vec3 }[] = [];
    for (const oeId of oeIds) {
      const oe = orientedEdges.get(oeId);
      const ecId = oe ? oe.edgeCurveId : oeId;
      const ec = edgeCurves.get(ecId);
      if (!ec) continue;
      const forward = oe ? oe.sameSense : true;
      const startVp = forward ? ec.v1 : ec.v2;
      const endVp = forward ? ec.v2 : ec.v1;
      const startCp = vertexPoints.get(startVp);
      const endCp = vertexPoints.get(endVp);
      const pStart = startCp !== undefined ? cartesianPoints.get(startCp) : undefined;
      const pEnd = endCp !== undefined ? cartesianPoints.get(endCp) : undefined;
      if (!pStart || !pEnd) continue;
      directedEdges.push({ start: pStart, end: pEnd });
    }
    if (directedEdges.length < 3) continue;

    if (!outerBound.sameSense) {
      directedEdges.reverse();
      for (const de of directedEdges) {
        const tmp = de.start;
        de.start = de.end;
        de.end = tmp;
      }
    }

    const loopPts: Vec3[] = [];
    for (const de of directedEdges) {
      const prev = loopPts[loopPts.length - 1];
      if (!prev || Math.hypot(de.start[0] - prev[0], de.start[1] - prev[1], de.start[2] - prev[2]) > 1e-7) {
        loopPts.push(de.start);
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
    if (face.surfId !== undefined) {
      const axisId = planes.get(face.surfId);
      const dirId = axisId !== undefined ? axis2Placements.get(axisId) : undefined;
      const rawDir = dirId !== undefined ? directions.get(dirId) : undefined;
      if (rawDir) planeDir = normalizeVec3(rawDir);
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

    const tris = triangulatePlanarLoop(loopPts, normal);
    const faceColor = itemColorMap.get(face.id) ?? firstColour;
    for (const [i0, i1, i2] of tris) {
      pushTriangle(faceColor, loopPts[i0]!, loopPts[i1]!, loopPts[i2]!, normal);
    }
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

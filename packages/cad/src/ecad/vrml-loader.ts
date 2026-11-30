// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Lightweight KiCad VRML97 (`.wrl`) & Wavefront (`.obj`) 3D package model loader.
 *
 * KiCad `.wrl` models use `1 unit = 2.54 mm` (Wings3D convention), `+X` right,
 * `+Y` board-up (`-Y` in KiCad board coordinates), and `+Z` out of board (`+Y`
 * in Three.js world coordinates).
 */

import { parseObjMesh } from "../urdf-scene-builder.js";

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

export function resolveModelAssetText(
  modelPath: string,
  assets?: Readonly<Record<string, string>>,
): { ext: "wrl" | "obj"; text: string } | null {
  if (!assets || !modelPath) return null;
  const normalized = modelPath
    .replace(/\\/g, "/")
    .replace(/^\$\{[^}]+\}\//, "")
    .replace(/^\/+/, "");
  const lower = normalized.toLowerCase();
  const ext: "wrl" | "obj" | null = lower.endsWith(".wrl") ? "wrl" : lower.endsWith(".obj") ? "obj" : null;
  if (!ext) return null;

  if (assets[modelPath]) return { ext, text: assets[modelPath]! };
  if (assets[normalized]) return { ext, text: assets[normalized]! };

  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  for (const [k, v] of Object.entries(assets)) {
    const kNorm = k.replace(/\\/g, "/").toLowerCase();
    if (kNorm === lower || kNorm.endsWith(`/${lower}`) || kNorm.endsWith(`/${base}`) || kNorm === base) {
      return { ext, text: v };
    }
  }
  return null;
}

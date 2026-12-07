// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Class-A Surfacing: Guide-Rail Lofts, Coons Boundary Surfaces & Shell Thickening.
 */

import type { ManifoldSurfaceMesh } from "./manifold-worker.js";
import type { LoftSection, Vec3 } from "./types.js";

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpVec3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function evalPolyline(pts: readonly Vec3[], t: number): Vec3 {
  if (pts.length === 0) return [0, 0, 0];
  if (pts.length === 1) return pts[0]!;
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (pts.length - 1);
  const idx = Math.min(pts.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  return lerpVec3(pts[idx]!, pts[idx + 1]!, frac);
}

function computeVertexNormals(verts: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(verts.length);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;
    const ax = verts[ia]!,
      ay = verts[ia + 1]!,
      az = verts[ia + 2]!;
    const bx = verts[ib]!,
      by = verts[ib + 1]!,
      bz = verts[ib + 2]!;
    const cx = verts[ic]!,
      cy = verts[ic + 1]!,
      cz = verts[ic + 2]!;
    const e1x = bx - ax,
      e1y = by - ay,
      e1z = bz - az;
    const e2x = cx - ax,
      e2y = cy - ay,
      e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[ia] = (normals[ia] ?? 0) + nx;
    normals[ia + 1] = (normals[ia + 1] ?? 0) + ny;
    normals[ia + 2] = (normals[ia + 2] ?? 0) + nz;
    normals[ib] = (normals[ib] ?? 0) + nx;
    normals[ib + 1] = (normals[ib + 1] ?? 0) + ny;
    normals[ib + 2] = (normals[ib + 2] ?? 0) + nz;
    normals[ic] = (normals[ic] ?? 0) + nx;
    normals[ic + 1] = (normals[ic + 1] ?? 0) + ny;
    normals[ic + 2] = (normals[ic + 2] ?? 0) + nz;
  }
  for (let i = 0; i + 2 < normals.length; i += 3) {
    const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!) || 1;
    normals[i] = normals[i]! / len;
    normals[i + 1] = normals[i + 1]! / len;
    normals[i + 2] = normals[i + 2]! / len;
  }
  return normals;
}

/**
 * Evaluates a Coons patch boundary surface interpolating two opposing boundary
 * curve pairs (`uCurve0`/`uCurve1` and `vCurve0`/`vCurve1`).
 */
export function evaluateBoundarySurfaceMesh(
  uCurve0: readonly Vec3[],
  uCurve1: readonly Vec3[],
  vCurve0: readonly Vec3[],
  vCurve1: readonly Vec3[],
  uSteps = 16,
  vSteps = 16,
): ManifoldSurfaceMesh {
  const nu = Math.max(2, uSteps);
  const nv = Math.max(2, vSteps);
  const c00 = evalPolyline(uCurve0, 0);
  const c10 = evalPolyline(uCurve0, 1);
  const c01 = evalPolyline(uCurve1, 0);
  const c11 = evalPolyline(uCurve1, 1);

  const verts = new Float32Array((nu + 1) * (nv + 1) * 3);
  for (let i = 0; i <= nu; i++) {
    const u = i / nu;
    const pu0 = evalPolyline(uCurve0, u);
    const pu1 = evalPolyline(uCurve1, u);
    for (let j = 0; j <= nv; j++) {
      const v = j / nv;
      const pv0 = evalPolyline(vCurve0, v);
      const pv1 = evalPolyline(vCurve1, v);

      // Coons bilinear blend: S(u,v) = L_c(u,v) + L_d(u,v) - B(u,v)
      const x =
        (1 - v) * pu0[0] +
        v * pu1[0] +
        (1 - u) * pv0[0] +
        u * pv1[0] -
        ((1 - u) * (1 - v) * c00[0] + u * (1 - v) * c10[0] + (1 - u) * v * c01[0] + u * v * c11[0]);
      const y =
        (1 - v) * pu0[1] +
        v * pu1[1] +
        (1 - u) * pv0[1] +
        u * pv1[1] -
        ((1 - u) * (1 - v) * c00[1] + u * (1 - v) * c10[1] + (1 - u) * v * c01[1] + u * v * c11[1]);
      const z =
        (1 - v) * pu0[2] +
        v * pu1[2] +
        (1 - u) * pv0[2] +
        u * pv1[2] -
        ((1 - u) * (1 - v) * c00[2] + u * (1 - v) * c10[2] + (1 - u) * v * c01[2] + u * v * c11[2]);

      const idx = (i * (nv + 1) + j) * 3;
      verts[idx] = x;
      verts[idx + 1] = y;
      verts[idx + 2] = z;
    }
  }

  const tris: number[] = [];
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const a = i * (nv + 1) + j;
      const b = (i + 1) * (nv + 1) + j;
      const c = (i + 1) * (nv + 1) + (j + 1);
      const d = i * (nv + 1) + (j + 1);
      tris.push(a, b, c, a, c, d);
    }
  }
  const indices = new Uint32Array(tris);
  const normals = computeVertexNormals(verts, indices);

  return {
    vertices: verts,
    indices,
    normals,
    faceTagIndices: new Uint32Array(indices.length / 3),
    tags: [],
  };
}

/**
 * Evaluates a guide-rail lofted surface across planar cross-sections, optionally
 * shifting slice centroids along a 3D spine / guide curve.
 */
export function evaluateGuideLoftMesh(
  sections: readonly LoftSection[],
  guideCurve?: readonly Vec3[] | undefined,
): ManifoldSurfaceMesh {
  if (sections.length < 2) {
    return {
      vertices: new Float32Array(0),
      indices: new Uint32Array(0),
      normals: new Float32Array(0),
      faceTagIndices: new Uint32Array(0),
      tags: [],
    };
  }
  const nPts = sections[0]!.polygon.length;
  const rings: Vec3[][] = sections.map((sec, sIdx) => {
    const t = sIdx / (sections.length - 1);
    const guideOff = guideCurve && guideCurve.length >= 2 ? evalPolyline(guideCurve, t) : ([0, 0, sec.z] as Vec3);
    const baseZ = guideCurve && guideCurve.length >= 2 ? guideOff[2] : sec.z;
    const gx = guideCurve && guideCurve.length >= 2 ? guideOff[0] : 0;
    const gy = guideCurve && guideCurve.length >= 2 ? guideOff[1] : 0;
    return Array.from({ length: nPts }, (_, k) => {
      const p = sec.polygon[k % sec.polygon.length]!;
      return [p[0] + gx, p[1] + gy, baseZ] as Vec3;
    });
  });

  const vertList: number[] = [];
  for (const r of rings) {
    for (const p of r) vertList.push(p[0], p[1], p[2]);
  }
  const tris: number[] = [];
  for (let s = 0; s < rings.length - 1; s++) {
    const o0 = s * nPts;
    const o1 = (s + 1) * nPts;
    for (let k = 0; k < nPts; k++) {
      const kn = (k + 1) % nPts;
      tris.push(o0 + k, o0 + kn, o1 + kn, o0 + k, o1 + kn, o1 + k);
    }
  }
  const vertices = new Float32Array(vertList);
  const indices = new Uint32Array(tris);
  return {
    vertices,
    indices,
    normals: computeVertexNormals(vertices, indices),
    faceTagIndices: new Uint32Array(indices.length / 3),
    tags: [],
  };
}

/**
 * Thickens an open surface mesh along its vertex normals by `thickness`,
 * generating top shell, bottom shell, and stitched boundary wall triangles.
 */
export function evaluateThickenSurfaceMesh(surface: ManifoldSurfaceMesh, thickness: number): ManifoldSurfaceMesh {
  const nVerts = surface.vertices.length / 3;
  if (nVerts === 0 || surface.indices.length < 3) return surface;

  const half = thickness * 0.5;
  const verts = new Float32Array(nVerts * 6);
  for (let i = 0; i < nVerts; i++) {
    const x = surface.vertices[i * 3]!;
    const y = surface.vertices[i * 3 + 1]!;
    const z = surface.vertices[i * 3 + 2]!;
    const nx = surface.normals[i * 3] ?? 0;
    const ny = surface.normals[i * 3 + 1] ?? 0;
    const nz = surface.normals[i * 3 + 2] ?? 1;
    verts[i * 3] = x + nx * half;
    verts[i * 3 + 1] = y + ny * half;
    verts[i * 3 + 2] = z + nz * half;
    const bIdx = (nVerts + i) * 3;
    verts[bIdx] = x - nx * half;
    verts[bIdx + 1] = y - ny * half;
    verts[bIdx + 2] = z - nz * half;
  }

  const tris: number[] = [];
  const dirEdgeCounts = new Map<string, { a: number; b: number; count: number }>();
  for (let i = 0; i + 2 < surface.indices.length; i += 3) {
    const a = surface.indices[i]!;
    const b = surface.indices[i + 1]!;
    const c = surface.indices[i + 2]!;
    tris.push(a, b, c);
    tris.push(nVerts + a, nVerts + c, nVerts + b);

    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      const rev = `${v}_${u}`;
      if (dirEdgeCounts.has(rev)) {
        dirEdgeCounts.delete(rev);
      } else {
        dirEdgeCounts.set(`${u}_${v}`, { a: u, b: v, count: 1 });
      }
    }
  }

  for (const e of dirEdgeCounts.values()) {
    const topA = e.a;
    const topB = e.b;
    const botA = nVerts + e.a;
    const botB = nVerts + e.b;
    tris.push(topA, botA, botB, topA, botB, topB);
  }

  const indices = new Uint32Array(tris);
  return {
    vertices: verts,
    indices,
    normals: computeVertexNormals(verts, indices),
    faceTagIndices: new Uint32Array(indices.length / 3),
    tags: [],
  };
}

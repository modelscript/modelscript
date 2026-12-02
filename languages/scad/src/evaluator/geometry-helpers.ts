// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  computeSolidAABB,
  IDENTITY,
  linearExtrude,
  ManifoldWorker,
  mat4Multiply,
  polyhedron,
  SolidKind,
  subtract,
  translate,
  union,
  type LoadedMeshBuffers,
  type ManifoldSurfaceMesh,
  type Mat4,
  type Solid,
  type Vec3,
} from "@modelscript/cad";
import { parseXml, type XmlElement } from "@modelscript/dsl/xml";

function transformPointMat4(mat: Mat4, x: number, y: number, z: number): Vec3 {
  return [
    mat[0] * x + mat[4] * y + mat[8] * z + mat[12],
    mat[1] * x + mat[5] * y + mat[9] * z + mat[13],
    mat[2] * x + mat[6] * y + mat[10] * z + mat[14],
  ];
}

function collectSolidVertices(solid: Solid, mat: Mat4, out: Vec3[], seen: Set<string>): void {
  if (solid.kind === SolidKind.Union) {
    collectSolidVertices(solid.left, mat, out, seen);
    collectSolidVertices(solid.right, mat, out, seen);
    return;
  }
  if (solid.kind === SolidKind.Transform) {
    collectSolidVertices(solid.child, mat4Multiply(mat, solid.matrix), out, seen);
    return;
  }
  if (solid.kind === SolidKind.TaggedPatch) {
    collectSolidVertices(solid.child, mat, out, seen);
    return;
  }

  const mesh = ManifoldWorker.evaluateSolid(solid);
  const verts = mesh.vertices;
  for (let i = 0; i + 2 < verts.length; i += 3) {
    const [x, y, z] = transformPointMat4(mat, verts[i]!, verts[i + 1]!, verts[i + 2]!);
    const key = `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push([x, y, z]);
    }
  }
}

/**
 * Extracts unique 3D vertices from a Solid without materializing intermediate Union CSG meshes.
 */
export function extractSolidVertices(solid: Solid): Vec3[] {
  const out: Vec3[] = [];
  const seen = new Set<string>();
  collectSolidVertices(solid, IDENTITY, out, seen);
  return out;
}

/**
 * Subsamples a point cloud to at most `maxPoints` extreme vertices along uniformly distributed
 * unit-sphere directions, preserving exact convex hull support points while bounding complexity.
 */
export function extractExtremeVertices(pts: Vec3[], maxPoints = 64): Vec3[] {
  if (pts.length <= maxPoints) return pts;
  const selected = new Map<number, Vec3>();
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < maxPoints; i++) {
    const z = 1 - (2 * (i + 0.5)) / maxPoints;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const theta = i * goldenAngle;
    const dx = r * Math.cos(theta);
    const dy = r * Math.sin(theta);
    let bestIdx = 0;
    let bestDot = -Infinity;
    for (let j = 0; j < pts.length; j++) {
      const p = pts[j]!;
      const dot = p[0] * dx + p[1] * dy + p[2] * z;
      if (dot > bestDot) {
        bestDot = dot;
        bestIdx = j;
      }
    }
    selected.set(bestIdx, pts[bestIdx]!);
  }
  return Array.from(selected.values());
}

/**
 * Computes the 3D Convex Hull of a set of 3D points using an incremental beneath-beyond
 * (Quickhull) polyhedral algorithm, returning outward-oriented triangular faces.
 */
export function computeConvexHull3D(rawPoints: Vec3[]): { points: Vec3[]; faces: number[][] } | null {
  const pts = extractExtremeVertices(rawPoints, 96);
  if (pts.length < 4) return null;

  const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a: Vec3, b: Vec3): Vec3 => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const normSq = (a: Vec3): number => dot(a, a);

  // 1. Find two most distant points
  let i0 = 0;
  let i1 = 1;
  let maxDistSq = -1;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const d2 = normSq(sub(pts[i]!, pts[j]!));
      if (d2 > maxDistSq) {
        maxDistSq = d2;
        i0 = i;
        i1 = j;
      }
    }
  }
  if (maxDistSq < 1e-10) return null;

  // 2. Find point i2 maximizing distance to line (i0, i1)
  const lineDir = sub(pts[i1]!, pts[i0]!);
  let i2 = -1;
  let maxAreaSq = -1;
  for (let i = 0; i < pts.length; i++) {
    if (i === i0 || i === i1) continue;
    const areaSq = normSq(cross(lineDir, sub(pts[i]!, pts[i0]!)));
    if (areaSq > maxAreaSq) {
      maxAreaSq = areaSq;
      i2 = i;
    }
  }
  if (i2 === -1 || maxAreaSq < 1e-10) return null;

  // 3. Find point i3 maximizing distance to plane (i0, i1, i2)
  const baseNormal = cross(sub(pts[i1]!, pts[i0]!), sub(pts[i2]!, pts[i0]!));
  let i3 = -1;
  let maxVol = -1;
  for (let i = 0; i < pts.length; i++) {
    if (i === i0 || i === i1 || i === i2) continue;
    const vol = Math.abs(dot(baseNormal, sub(pts[i]!, pts[i0]!)));
    if (vol > maxVol) {
      maxVol = vol;
      i3 = i;
    }
  }
  if (i3 === -1 || maxVol < 1e-8) return null;

  interface HullFace {
    a: number;
    b: number;
    c: number;
    normal: Vec3;
  }

  const makeFace = (a: number, b: number, c: number, insidePt: Vec3): HullFace => {
    let n = cross(sub(pts[b]!, pts[a]!), sub(pts[c]!, pts[a]!));
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    n = [n[0] / len, n[1] / len, n[2] / len];
    if (dot(n, sub(insidePt, pts[a]!)) > 0) {
      return { a, b: c, c: b, normal: [-n[0], -n[1], -n[2]] };
    }
    return { a, b, c, normal: n };
  };

  const centroid: Vec3 = [
    (pts[i0]![0] + pts[i1]![0] + pts[i2]![0] + pts[i3]![0]) / 4,
    (pts[i0]![1] + pts[i1]![1] + pts[i2]![1] + pts[i3]![1]) / 4,
    (pts[i0]![2] + pts[i1]![2] + pts[i2]![2] + pts[i3]![2]) / 4,
  ];

  let faces: HullFace[] = [
    makeFace(i0, i1, i2, pts[i3]!),
    makeFace(i0, i2, i3, pts[i1]!),
    makeFace(i0, i3, i1, pts[i2]!),
    makeFace(i1, i3, i2, pts[i0]!),
  ];

  // 4. Incrementally add remaining points
  for (let pIdx = 0; pIdx < pts.length; pIdx++) {
    if (pIdx === i0 || pIdx === i1 || pIdx === i2 || pIdx === i3) continue;
    const p = pts[pIdx]!;

    const visibleIdx = new Set<number>();
    for (let f = 0; f < faces.length; f++) {
      const face = faces[f]!;
      if (dot(face.normal, sub(p, pts[face.a]!)) > 1e-6) {
        visibleIdx.add(f);
      }
    }
    if (visibleIdx.size === 0) continue;

    const visibleEdges = new Set<string>();
    const edgeList: [number, number][] = [];
    for (const f of visibleIdx) {
      const face = faces[f]!;
      const edges: [number, number][] = [
        [face.a, face.b],
        [face.b, face.c],
        [face.c, face.a],
      ];
      for (const [u, v] of edges) {
        visibleEdges.add(`${u},${v}`);
        edgeList.push([u, v]);
      }
    }

    const horizon: [number, number][] = [];
    for (const [u, v] of edgeList) {
      if (!visibleEdges.has(`${v},${u}`)) {
        horizon.push([u, v]);
      }
    }

    if (horizon.length < 3) continue;
    faces = faces.filter((_, idx) => !visibleIdx.has(idx));
    for (const [u, v] of horizon) {
      faces.push(makeFace(u, v, pIdx, centroid));
    }
  }

  const usedMap = new Map<number, number>();
  const compactPoints: Vec3[] = [];
  const compactFaces: number[][] = [];
  for (const f of faces) {
    const mapIdx = (orig: number): number => {
      let mapped = usedMap.get(orig);
      if (mapped === undefined) {
        mapped = compactPoints.length;
        usedMap.set(orig, mapped);
        compactPoints.push(pts[orig]!);
      }
      return mapped;
    };
    compactFaces.push([mapIdx(f.a), mapIdx(f.b), mapIdx(f.c)]);
  }

  return compactFaces.length >= 4 ? { points: compactPoints, faces: compactFaces } : null;
}

/**
 * Offsets a 2D polygon by distance `d` along mitered outward edge normals.
 */
export function offsetPolygon2D(poly: [number, number][], d: number): [number, number][] {
  const n = poly.length;
  if (n < 3 || Math.abs(d) < 1e-9) return poly;

  let signedArea2 = 0;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = poly[i]!;
    const [x1, y1] = poly[(i + 1) % n]!;
    signedArea2 += x0 * y1 - x1 * y0;
  }
  const orient = signedArea2 >= 0 ? 1 : -1;

  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const prev = poly[(i - 1 + n) % n]!;
    const curr = poly[i]!;
    const next = poly[(i + 1) % n]!;

    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const l1 = Math.hypot(e1x, e1y) || 1;
    const n1x = (orient * e1y) / l1;
    const n1y = (-orient * e1x) / l1;

    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const l2 = Math.hypot(e2x, e2y) || 1;
    const n2x = (orient * e2y) / l2;
    const n2y = (-orient * e2x) / l2;

    const bx = n1x + n2x;
    const by = n1y + n2y;
    const dotN = n1x * n2x + n1y * n2y;
    const denom = 1 + dotN;
    const miterScale = denom > 0.25 ? d / denom : d;
    out.push([curr[0] + bx * miterScale, curr[1] + by * miterScale]);
  }
  return out;
}

/**
 * Extracts a 2D polygon profile `[x, y][]` from a 2D `ExtrusionSolid` or transformed 2D solid tree.
 */
export function extract2DProfile(solid: Solid): [number, number][] | null {
  switch (solid.kind) {
    case SolidKind.Extrusion:
      return solid.polygon.map(([x, y]) => [x, y]);
    case SolidKind.Transform: {
      const inner = extract2DProfile(solid.child);
      if (!inner) return null;
      const m = solid.matrix;
      return inner.map(([x, y]) => [m[0] * x + m[4] * y + m[12], m[1] * x + m[5] * y + m[13]]);
    }
    case SolidKind.TaggedPatch:
      return extract2DProfile(solid.child);
    case SolidKind.Union:
      return extract2DProfile(solid.left);
    default:
      return null;
  }
}

/**
 * Revolves a 2D profile `poly` around the Z axis over `angleDeg` degrees with `fn` segments
 * into a watertight `PolyhedronSolid`.
 */
export function buildRotateExtrudeSolid(poly: [number, number][], angleDeg: number, fn: number): Solid | null {
  if (poly.length < 3) return null;

  let signedArea2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i]!;
    const [x1, y1] = poly[(i + 1) % poly.length]!;
    signedArea2 += x0 * y1 - x1 * y0;
  }
  const orderedPoly = signedArea2 >= 0 ? poly : [...poly].reverse();
  const M = orderedPoly.length;

  const clampedAngle = Math.max(-360, Math.min(360, Number.isFinite(angleDeg) ? angleDeg : 360));
  const absAngle = Math.abs(clampedAngle) || 360;
  const isFull = absAngle >= 359.999;
  const steps = Math.max(3, Math.ceil((fn * absAngle) / 360));
  const ringCount = isFull ? steps : steps + 1;
  const dirSign = clampedAngle < 0 ? -1 : 1;

  const points: Vec3[] = [];
  for (let s = 0; s < ringCount; s++) {
    const theta = (dirSign * ((s / steps) * (absAngle * Math.PI))) / 180;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    for (let k = 0; k < M; k++) {
      const [px, py] = orderedPoly[k]!;
      const r = Math.max(1e-4, Math.abs(px));
      points.push([r * cosT, r * sinT, py]);
    }
  }

  const faces: number[][] = [];
  for (let s = 0; s < steps; s++) {
    const nextRing = isFull ? (s + 1) % steps : s + 1;
    const r0 = s * M;
    const r1 = nextRing * M;
    for (let k = 0; k < M; k++) {
      const nextK = (k + 1) % M;
      const v00 = r0 + k;
      const v10 = r1 + k;
      const v11 = r1 + nextK;
      const v01 = r0 + nextK;
      if (dirSign > 0) {
        faces.push([v00, v10, v11]);
        faces.push([v00, v11, v01]);
      } else {
        faces.push([v00, v11, v10]);
        faces.push([v00, v01, v11]);
      }
    }
  }

  if (!isFull) {
    const endOffset = steps * M;
    for (let k = 1; k < M - 1; k++) {
      if (dirSign > 0) {
        faces.push([0, k + 1, k]);
        faces.push([endOffset, endOffset + k, endOffset + k + 1]);
      } else {
        faces.push([0, k, k + 1]);
        faces.push([endOffset, endOffset + k + 1, endOffset + k]);
      }
    }
  }

  return polyhedron({ points, faces });
}

/**
 * Computes the 2D counter-clockwise convex hull of a set of XY points using Andrew's monotone chain.
 */
export function computeConvexHull2D(rawPoints: [number, number][]): [number, number][] {
  if (rawPoints.length < 3) return rawPoints;
  const dedup = new Map<string, [number, number]>();
  for (const p of rawPoints) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const key = `${Math.round(p[0] * 1e4)},${Math.round(p[1] * 1e4)}`;
    if (!dedup.has(key)) dedup.set(key, p);
  }
  const pts = Array.from(dedup.values()).sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  if (pts.length < 3) return pts;

  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower: [number, number][] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 1e-9) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 1e-9) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

export function polygonSignedArea2D(poly: [number, number][]): number {
  let area2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i]!;
    const [x1, y1] = poly[(i + 1) % poly.length]!;
    area2 += x0 * y1 - x1 * y0;
  }
  return area2 * 0.5;
}

export function simplifyCollinearLoop2D(loop: [number, number][]): [number, number][] {
  if (loop.length <= 3) return loop;
  const out: [number, number][] = [];
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const prev = loop[(i - 1 + n) % n]!;
    const curr = loop[i]!;
    const next = loop[(i + 1) % n]!;
    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const cross = Math.abs(dx1 * dy2 - dy1 * dx2);
    const lenProd = Math.hypot(dx1, dy1) * Math.hypot(dx2, dy2);
    if (lenProd < 1e-12 || cross / lenProd > 1e-4) {
      out.push(curr);
    }
  }
  return out.length >= 3 ? out : loop;
}

/**
 * Slices a evaluated 3D triangle mesh against the `z = 0` plane (`projection(cut = true)`),
 * intersecting all straddling triangles into oriented 2D segments and stitching them into
 * closed outer (CCW) and hole (CW) polygon loops.
 */
export function sliceMeshAtZ0(mesh: ManifoldSurfaceMesh): {
  outerLoops: [number, number][][];
  holeLoops: [number, number][][];
  cutPoints: [number, number][];
} {
  const verts = mesh.vertices;
  const idx = mesh.indices;
  const segments: Array<{ start: [number, number]; end: [number, number] }> = [];
  const cutPoints: [number, number][] = [];

  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 2; i < verts.length; i += 3) {
    const z = verts[i]!;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minZ) || minZ > 1e-6 || maxZ < -1e-6) {
    return { outerLoops: [], holeLoops: [], cutPoints: [] };
  }

  // Symbolic perturbation so exact z === 0 vertices resolve unambiguously to +eps
  const effZ = (z: number): number => (Math.abs(z) < 1e-9 ? 1e-7 : z);

  const intersectEdge = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): [number, number] => {
    const t = -az / (bz - az);
    return [ax + t * (bx - ax), ay + t * (by - ay)];
  };

  for (let f = 0; f + 2 < idx.length; f += 3) {
    const i0 = idx[f]! * 3;
    const i1 = idx[f + 1]! * 3;
    const i2 = idx[f + 2]! * 3;

    const x0 = verts[i0]!;
    const y0 = verts[i0 + 1]!;
    const z0 = effZ(verts[i0 + 2]!);
    const x1 = verts[i1]!;
    const y1 = verts[i1 + 1]!;
    const z1 = effZ(verts[i1 + 2]!);
    const x2 = verts[i2]!;
    const y2 = verts[i2 + 1]!;
    const z2 = effZ(verts[i2 + 2]!);

    const s0 = z0 > 0;
    const s1 = z1 > 0;
    const s2 = z2 > 0;
    if (s0 === s1 && s1 === s2) continue;

    // Oriented segment runs from (+ -> -) edge crossing to (- -> +) edge crossing,
    // which yields CCW outer boundaries and CW inner holes when viewed from +Z.
    let pPosToNeg: [number, number] | null = null;
    let pNegToPos: [number, number] | null = null;

    const edges: Array<[number, number, number, boolean, number, number, number, boolean]> = [
      [x0, y0, z0, s0, x1, y1, z1, s1],
      [x1, y1, z1, s1, x2, y2, z2, s2],
      [x2, y2, z2, s2, x0, y0, z0, s0],
    ];
    for (const [ax, ay, az, sa, bx, by, bz, sb] of edges) {
      if (sa === sb) continue;
      const pt = intersectEdge(ax, ay, az, bx, by, bz);
      if (sa && !sb) pPosToNeg = pt;
      else pNegToPos = pt;
    }

    if (pPosToNeg && pNegToPos) {
      const segLen = Math.hypot(pNegToPos[0] - pPosToNeg[0], pNegToPos[1] - pPosToNeg[1]);
      if (segLen > 1e-7) {
        segments.push({ start: pPosToNeg, end: pNegToPos });
        cutPoints.push(pPosToNeg, pNegToPos);
      }
    }
  }

  if (segments.length === 0) {
    return { outerLoops: [], holeLoops: [], cutPoints };
  }

  // Stitch directed segments into closed 2D loops
  const quantKey = (p: [number, number]): string => `${Math.round(p[0] * 1e3)},${Math.round(p[1] * 1e3)}`;
  const startBuckets = new Map<string, number[]>();
  for (let i = 0; i < segments.length; i++) {
    const key = quantKey(segments[i]!.start);
    const bucket = startBuckets.get(key);
    if (bucket) bucket.push(i);
    else startBuckets.set(key, [i]);
  }

  const used = new Uint8Array(segments.length);
  const outerLoops: [number, number][][] = [];
  const holeLoops: [number, number][][] = [];

  for (let startIdx = 0; startIdx < segments.length; startIdx++) {
    if (used[startIdx]) continue;
    used[startIdx] = 1;
    const firstSeg = segments[startIdx]!;
    const loop: [number, number][] = [firstSeg.start];
    let currEnd = firstSeg.end;
    const originKey = quantKey(firstSeg.start);
    let closed = false;

    for (let step = 0; step <= segments.length; step++) {
      const endKey = quantKey(currEnd);
      if (endKey === originKey && loop.length >= 3) {
        closed = true;
        break;
      }
      // Find next unused segment starting near currEnd
      let nextIdx = -1;
      const exactBucket = startBuckets.get(endKey);
      if (exactBucket) {
        for (const cand of exactBucket) {
          if (!used[cand]) {
            nextIdx = cand;
            break;
          }
        }
      }
      if (nextIdx === -1) {
        // Fallback: search nearest unused segment start within tolerance
        let bestDist = 1e-2;
        for (let cand = 0; cand < segments.length; cand++) {
          if (used[cand]) continue;
          const d = Math.hypot(segments[cand]!.start[0] - currEnd[0], segments[cand]!.start[1] - currEnd[1]);
          if (d < bestDist) {
            bestDist = d;
            nextIdx = cand;
          }
        }
      }
      if (nextIdx === -1) {
        if (Math.hypot(currEnd[0] - firstSeg.start[0], currEnd[1] - firstSeg.start[1]) < 1e-2 && loop.length >= 3) {
          closed = true;
        }
        break;
      }
      used[nextIdx] = 1;
      loop.push(currEnd);
      currEnd = segments[nextIdx]!.end;
    }

    if (closed && loop.length >= 3) {
      const simplified = simplifyCollinearLoop2D(loop);
      const area = polygonSignedArea2D(simplified);
      if (area > 1e-6) {
        outerLoops.push(simplified);
      } else if (area < -1e-6) {
        holeLoops.push([...simplified].reverse());
      }
    }
  }

  return { outerLoops, holeLoops, cutPoints };
}

/**
 * Projects a 3D solid onto the XY plane (`projection(cut = false)` or `projection(cut = true)`).
 */
export function projectSolidToZ0(solid: Solid, cut: boolean): Solid | null {
  if (cut) {
    const mesh = ManifoldWorker.evaluateSolid(solid);
    const { outerLoops, holeLoops, cutPoints } = sliceMeshAtZ0(mesh);
    if (outerLoops.length > 0) {
      let acc: Solid = linearExtrude(outerLoops[0]!, 1.0);
      for (let i = 1; i < outerLoops.length; i++) {
        acc = union(acc, linearExtrude(outerLoops[i]!, 1.0));
      }
      for (const hole of holeLoops) {
        acc = subtract(acc, linearExtrude(hole, 1.0));
      }
      return acc;
    }
    if (cutPoints.length >= 3) {
      const hull = computeConvexHull2D(cutPoints);
      if (hull.length >= 3 && Math.abs(polygonSignedArea2D(hull)) > 1e-6) {
        return linearExtrude(hull, 1.0);
      }
    }
    return null;
  }

  // cut === false: recursively project Union branches so disjoint / L-shaped parts keep true footprints
  if (solid.kind === SolidKind.Union) {
    const leftProj = projectSolidToZ0(solid.left, false);
    const rightProj = projectSolidToZ0(solid.right, false);
    if (leftProj && rightProj) return union(leftProj, rightProj);
    return leftProj ?? rightProj;
  }

  const mesh = ManifoldWorker.evaluateSolid(solid);
  const verts = mesh.vertices;
  const xyPts: [number, number][] = [];
  for (let i = 0; i + 2 < verts.length; i += 3) {
    xyPts.push([verts[i]!, verts[i + 1]!]);
  }
  const hull = computeConvexHull2D(xyPts);
  if (hull.length >= 3 && Math.abs(polygonSignedArea2D(hull)) > 1e-6) {
    return linearExtrude(hull, 1.0);
  }
  return null;
}

/**
 * Converts indexed `LoadedMeshBuffers` (`.stl` or `.obj`) into a deduplicated `PolyhedronSolid`.
 */
export function loadedMeshToSolid(mesh: LoadedMeshBuffers, center: boolean, scaleFactor = 1): Solid | null {
  const verts = mesh.vertices;
  const idx = mesh.indices;
  if (verts.length < 9 || idx.length < 3) return null;

  const s = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const pointMap = new Map<string, number>();
  const points: Vec3[] = [];
  const remap = new Uint32Array(Math.floor(verts.length / 3));

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  for (let v = 0; v < remap.length; v++) {
    const x = verts[v * 3]! * s;
    const y = verts[v * 3 + 1]! * s;
    const z = verts[v * 3 + 2]! * s;
    const key = `${Math.round(x * 1e6)},${Math.round(y * 1e6)},${Math.round(z * 1e6)}`;
    let mapped = pointMap.get(key);
    if (mapped === undefined) {
      mapped = points.length;
      pointMap.set(key, mapped);
      points.push([x, y, z]);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    remap[v] = mapped;
  }

  const faces: number[][] = [];
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = remap[idx[i]!]!;
    const b = remap[idx[i + 1]!]!;
    const c = remap[idx[i + 2]!]!;
    if (a !== b && b !== c && c !== a) {
      faces.push([a, b, c]);
    }
  }
  if (points.length < 3 || faces.length === 0) return null;

  if (center && Number.isFinite(minX)) {
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      points[i] = [p[0] - cx, p[1] - cy, p[2] - cz];
    }
  }

  return polyhedron({ points, faces });
}

function getSvgAttr(el: XmlElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  return el.attributes.find((a) => a.name.toLowerCase() === lower)?.value;
}

function parseSvgNumericList(raw: string): number[] {
  const nums: number[] = [];
  const matches = raw.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!matches) return nums;
  for (const m of matches) {
    const n = Number.parseFloat(m);
    if (Number.isFinite(n)) nums.push(n);
  }
  return nums;
}

/**
 * Parses basic SVG `<polygon>`, `<rect>`, and `<circle>` elements into 2D extruded `@modelscript/cad` solids.
 */
export function importSvgToSolid(svgText: string, center: boolean, fn: number): Solid | null {
  const parsed = parseXml(svgText);
  if (!parsed.root) return null;

  const shapeSolids: Solid[] = [];
  const visit = (el: XmlElement) => {
    const idx = el.name.indexOf(":");
    const tag = (idx >= 0 ? el.name.slice(idx + 1) : el.name).toLowerCase();
    if (tag === "polygon" || tag === "polyline") {
      const nums = parseSvgNumericList(getSvgAttr(el, "points") ?? "");
      const poly: [number, number][] = [];
      for (let i = 0; i + 1 < nums.length; i += 2) {
        poly.push([nums[i]!, nums[i + 1]!]);
      }
      if (poly.length >= 3) {
        shapeSolids.push(linearExtrude(poly, 1.0));
      }
    } else if (tag === "rect") {
      const x = Number.parseFloat(getSvgAttr(el, "x") ?? "0") || 0;
      const y = Number.parseFloat(getSvgAttr(el, "y") ?? "0") || 0;
      const w = Number.parseFloat(getSvgAttr(el, "width") ?? "0") || 0;
      const h = Number.parseFloat(getSvgAttr(el, "height") ?? "0") || 0;
      if (w > 0 && h > 0) {
        shapeSolids.push(
          linearExtrude(
            [
              [x, y],
              [x + w, y],
              [x + w, y + h],
              [x, y + h],
            ],
            1.0,
          ),
        );
      }
    } else if (tag === "circle") {
      const cx = Number.parseFloat(getSvgAttr(el, "cx") ?? "0") || 0;
      const cy = Number.parseFloat(getSvgAttr(el, "cy") ?? "0") || 0;
      const r = Number.parseFloat(getSvgAttr(el, "r") ?? "0") || 0;
      if (r > 0) {
        const segs = Math.max(8, fn);
        const poly: [number, number][] = [];
        for (let i = 0; i < segs; i++) {
          const th = (i / segs) * 2 * Math.PI;
          poly.push([cx + r * Math.cos(th), cy + r * Math.sin(th)]);
        }
        shapeSolids.push(linearExtrude(poly, 1.0));
      }
    }
    for (const ch of el.children) visit(ch);
  };

  visit(parsed.root);
  if (shapeSolids.length === 0) return null;

  let acc = shapeSolids[0]!;
  for (let i = 1; i < shapeSolids.length; i++) {
    acc = union(acc, shapeSolids[i]!);
  }
  if (center) {
    const aabb = computeSolidAABB(acc);
    acc = translate(acc, [-(aabb.min[0] + aabb.max[0]) * 0.5, -(aabb.min[1] + aabb.max[1]) * 0.5, 0]);
  }
  return acc;
}

/**
 * Generates a watertight heightmap `PolyhedronSolid` from a whitespace-delimited elevation matrix.
 */
export function buildSurfaceSolid(matrixText: string, center: boolean, invert: boolean): Solid | null {
  const rows: number[][] = [];
  for (const rawLine of matrixText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const vals = trimmed
      .split(/\s+/)
      .map((t) => Number.parseFloat(t))
      .filter((n) => Number.isFinite(n));
    if (vals.length >= 2) {
      rows.push(vals);
    }
  }

  const rowCount = rows.length;
  if (rowCount < 2) return null;
  const colCount = Math.min(...rows.map((r) => r.length));
  if (colCount < 2) return null;

  let minH = Infinity;
  const zGrid: number[][] = [];
  for (let r = 0; r < rowCount; r++) {
    const zRow: number[] = [];
    for (let c = 0; c < colCount; c++) {
      const rawZ = rows[r]![c]!;
      const z = invert ? -rawZ : rawZ;
      if (z < minH) minH = z;
      zRow.push(z);
    }
    zGrid.push(zRow);
  }

  const baseZ = minH > 0 ? 0 : minH - 1;
  const ox = center ? -(colCount - 1) * 0.5 : 0;
  const oy = center ? -(rowCount - 1) * 0.5 : 0;

  const points: Vec3[] = [];
  for (let r = 0; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) {
      points.push([ox + c, oy + r, zGrid[r]![c]!]);
    }
  }
  const nTop = rowCount * colCount;
  for (let r = 0; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) {
      points.push([ox + c, oy + r, baseZ]);
    }
  }

  const topIdx = (r: number, c: number) => r * colCount + c;
  const botIdx = (r: number, c: number) => nTop + r * colCount + c;
  const faces: number[][] = [];

  // Top & bottom surfaces
  for (let r = 0; r < rowCount - 1; r++) {
    for (let c = 0; c < colCount - 1; c++) {
      const t00 = topIdx(r, c);
      const t10 = topIdx(r, c + 1);
      const t01 = topIdx(r + 1, c);
      const t11 = topIdx(r + 1, c + 1);
      faces.push([t00, t10, t11], [t00, t11, t01]);

      const b00 = botIdx(r, c);
      const b10 = botIdx(r, c + 1);
      const b01 = botIdx(r + 1, c);
      const b11 = botIdx(r + 1, c + 1);
      faces.push([b00, b11, b10], [b00, b01, b11]);
    }
  }

  // South wall (r = 0, outward -Y) and North wall (r = rowCount - 1, outward +Y)
  for (let c = 0; c < colCount - 1; c++) {
    const tS0 = topIdx(0, c);
    const tS1 = topIdx(0, c + 1);
    const bS0 = botIdx(0, c);
    const bS1 = botIdx(0, c + 1);
    faces.push([bS0, bS1, tS1], [bS0, tS1, tS0]);

    const rLast = rowCount - 1;
    const tN0 = topIdx(rLast, c);
    const tN1 = topIdx(rLast, c + 1);
    const bN0 = botIdx(rLast, c);
    const bN1 = botIdx(rLast, c + 1);
    faces.push([bN0, tN1, bN1], [bN0, tN0, tN1]);
  }

  // West wall (c = 0, outward -X) and East wall (c = colCount - 1, outward +X)
  for (let r = 0; r < rowCount - 1; r++) {
    const tW0 = topIdx(r, 0);
    const tW1 = topIdx(r + 1, 0);
    const bW0 = botIdx(r, 0);
    const bW1 = botIdx(r + 1, 0);
    faces.push([bW0, tW1, bW1], [bW0, tW0, tW1]);

    const cLast = colCount - 1;
    const tE0 = topIdx(r, cLast);
    const tE1 = topIdx(r + 1, cLast);
    const bE0 = botIdx(r, cLast);
    const bE1 = botIdx(r + 1, cLast);
    faces.push([bE0, bE1, tE1], [bE0, tE1, tE0]);
  }

  return polyhedron({ points, faces });
}

/**
 * Recursively decomposes `Union` nodes (including across `Transform` / `TaggedPatch` wrappers)
 * so Minkowski sums distribute over unions: `minkowski(A ∪ B, C) = minkowski(A, C) ∪ minkowski(B, C)`.
 */
export function decomposeUnionSolids(solid: Solid): Solid[] {
  switch (solid.kind) {
    case SolidKind.Union:
      return [...decomposeUnionSolids(solid.left), ...decomposeUnionSolids(solid.right)];
    case SolidKind.Transform: {
      const parts = decomposeUnionSolids(solid.child);
      if (parts.length <= 1) return [solid];
      return parts.map((p) => Object.freeze({ ...solid, child: p }) as Solid);
    }
    case SolidKind.TaggedPatch: {
      const parts = decomposeUnionSolids(solid.child);
      if (parts.length <= 1) return [solid];
      return parts.map((p) => Object.freeze({ ...solid, child: p }) as Solid);
    }
    default:
      return [solid];
  }
}

export function minkowskiConvexPair(a: Solid, b: Solid): Solid {
  const aVerts = extractExtremeVertices(extractSolidVertices(a), 48);
  const bVerts = extractExtremeVertices(extractSolidVertices(b), 32);
  const sumVerts: Vec3[] = [];
  for (const [ax, ay, az] of aVerts) {
    for (const [bx, by, bz] of bVerts) {
      sumVerts.push([ax + bx, ay + by, az + bz]);
    }
  }
  const minkData = computeConvexHull3D(sumVerts);
  if (minkData) {
    return polyhedron(minkData);
  }
  return union(a, b);
}

export function minkowskiPair(a: Solid, b: Solid): Solid {
  const partsA = decomposeUnionSolids(a);
  const partsB = decomposeUnionSolids(b);
  if (partsA.length === 1 && partsB.length === 1) {
    return minkowskiConvexPair(partsA[0]!, partsB[0]!);
  }
  if (partsA.length * partsB.length > 64) {
    return minkowskiConvexPair(a, b);
  }
  const results: Solid[] = [];
  for (const pa of partsA) {
    for (const pb of partsB) {
      results.push(minkowskiConvexPair(pa, pb));
    }
  }
  let acc = results[0]!;
  for (let i = 1; i < results.length; i++) {
    acc = union(acc, results[i]!);
  }
  return acc;
}

export function collectLeafPrimitives(solid: Solid | null, out: Solid[]): void {
  if (!solid) return;
  switch (solid.kind) {
    case SolidKind.Union:
    case SolidKind.Subtract:
    case SolidKind.Intersect:
      collectLeafPrimitives(solid.left, out);
      collectLeafPrimitives(solid.right, out);
      break;
    case SolidKind.Transform:
    case SolidKind.TaggedPatch:
    case SolidKind.Fillet:
    case SolidKind.Chamfer:
      collectLeafPrimitives(solid.child, out);
      break;
    default:
      out.push(solid);
      break;
  }
}

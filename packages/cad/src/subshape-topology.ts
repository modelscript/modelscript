// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Sub-Shape B-Rep Topology Extraction & Semantic Selectors.
 *
 * Derives indexed topological Faces, Edges, and Vertices from triangulated
 * B-Rep or procedural meshes, enabling CAD face/edge/vertex picking,
 * tangent-edge chaining, and FLWOR-compatible semantic queries.
 */

import type {
  BrepEdgeConvexity,
  BrepEdgeCurveKind,
  BrepEdgeDescriptor,
  BrepFaceDescriptor,
  BrepSubShapeTopology,
  BrepSurfaceKind,
  BrepVertexDescriptor,
  Vec3,
} from "./types.js";

export interface TopologyMeshInput {
  readonly vertices: Float32Array | readonly number[];
  readonly indices: Uint32Array | Uint16Array | readonly number[];
  readonly normals?: Float32Array | readonly number[] | undefined;
  readonly faceTagIndices?: Uint32Array | readonly number[] | undefined;
}

export interface BrepFacePredicate {
  readonly kind?: BrepSurfaceKind | undefined;
  readonly normalAxis?: "X" | "Y" | "Z" | "-X" | "-Y" | "-Z" | undefined;
  readonly minArea?: number | undefined;
}

export interface BrepEdgePredicate {
  readonly convexity?: BrepEdgeConvexity | undefined;
  readonly parallelTo?: "X" | "Y" | "Z" | undefined;
  readonly minLength?: number | undefined;
}

function quantizeCoord(v: number): number {
  return Math.round(v * 1e4);
}

function vertexSpatialKey(vertices: Float32Array | readonly number[], vertIdx: number): string {
  const b = vertIdx * 3;
  return `${quantizeCoord(vertices[b] ?? 0)},${quantizeCoord(vertices[b + 1] ?? 0)},${quantizeCoord(vertices[b + 2] ?? 0)}`;
}

function normalize3(x: number, y: number, z: number): Vec3 {
  const len = Math.hypot(x, y, z);
  if (len <= 1e-12) return [0, 0, 1];
  return [x / len, y / len, z / len];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function axisToVec(axis: "X" | "Y" | "Z" | "-X" | "-Y" | "-Z"): Vec3 {
  switch (axis) {
    case "X":
      return [1, 0, 0];
    case "-X":
      return [-1, 0, 0];
    case "Y":
      return [0, 1, 0];
    case "-Y":
      return [0, -1, 0];
    case "Z":
      return [0, 0, 1];
    case "-Z":
      return [0, 0, -1];
  }
}

interface TriangleMetrics {
  readonly area: number;
  readonly normal: Vec3;
  readonly centroid: Vec3;
  readonly spatialKeys: readonly [string, string, string];
  readonly positions: readonly [Vec3, Vec3, Vec3];
}

function hasDistinctFaceTags(tags: Uint32Array | readonly number[] | undefined, triCount: number): boolean {
  if (!tags || tags.length < triCount) return false;
  const first = tags[0];
  if (first === undefined) return false;
  for (let i = 1; i < triCount; i++) {
    if (tags[i] !== first) return true;
  }
  return false;
}

/**
 * Extracts indexed topological faces, sharp/boundary edges, and junction vertices
 * from an indexed triangle mesh.
 */
export function extractSubShapeTopologyFromMesh(
  mesh: TopologyMeshInput,
  featureId?: string,
  creaseAngleDeg = 25,
): BrepSubShapeTopology {
  const triCount = Math.floor(mesh.indices.length / 3);
  if (triCount <= 0 || mesh.vertices.length < 9) {
    return { featureId, faces: [], edges: [], vertices: [], faceIndexByTriangle: new Uint32Array(0) };
  }

  const triMetrics: TriangleMetrics[] = new Array(triCount);
  // Map quantized undirected edge key -> list of incident triangles & opposite vertex position
  interface HalfEdgeIncidence {
    tri: number;
    keyA: string;
    keyB: string;
    posA: Vec3;
    posB: Vec3;
    posOpp: Vec3;
  }
  const edgeMap = new Map<string, HalfEdgeIncidence[]>();

  for (let t = 0; t < triCount; t++) {
    const i0 = mesh.indices[t * 3] ?? 0;
    const i1 = mesh.indices[t * 3 + 1] ?? 0;
    const i2 = mesh.indices[t * 3 + 2] ?? 0;

    const p0: Vec3 = [mesh.vertices[i0 * 3] ?? 0, mesh.vertices[i0 * 3 + 1] ?? 0, mesh.vertices[i0 * 3 + 2] ?? 0];
    const p1: Vec3 = [mesh.vertices[i1 * 3] ?? 0, mesh.vertices[i1 * 3 + 1] ?? 0, mesh.vertices[i1 * 3 + 2] ?? 0];
    const p2: Vec3 = [mesh.vertices[i2 * 3] ?? 0, mesh.vertices[i2 * 3 + 1] ?? 0, mesh.vertices[i2 * 3 + 2] ?? 0];

    const u: Vec3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const v: Vec3 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const c = cross3(u, v);
    const doubleArea = Math.hypot(c[0], c[1], c[2]);
    const area = doubleArea * 0.5;
    const normal =
      doubleArea > 1e-12 ? ([c[0] / doubleArea, c[1] / doubleArea, c[2] / doubleArea] as Vec3) : ([0, 0, 1] as Vec3);
    const centroid: Vec3 = [(p0[0] + p1[0] + p2[0]) / 3, (p0[1] + p1[1] + p2[1]) / 3, (p0[2] + p1[2] + p2[2]) / 3];

    const k0 = vertexSpatialKey(mesh.vertices, i0);
    const k1 = vertexSpatialKey(mesh.vertices, i1);
    const k2 = vertexSpatialKey(mesh.vertices, i2);

    triMetrics[t] = {
      area,
      normal,
      centroid,
      spatialKeys: [k0, k1, k2],
      positions: [p0, p1, p2],
    };

    const triEdges: [string, string, Vec3, Vec3, Vec3][] = [
      [k0, k1, p0, p1, p2],
      [k1, k2, p1, p2, p0],
      [k2, k0, p2, p0, p1],
    ];
    for (const [ka, kb, pa, pb, popp] of triEdges) {
      if (ka === kb) continue;
      const eKey = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      let list = edgeMap.get(eKey);
      if (!list) {
        list = [];
        edgeMap.set(eKey, list);
      }
      list.push({ tri: t, keyA: ka, keyB: kb, posA: pa, posB: pb, posOpp: popp });
    }
  }

  // Group triangles into topological faces
  const faceIndexByTriangle = new Uint32Array(triCount);
  let faceCount = 0;

  if (hasDistinctFaceTags(mesh.faceTagIndices, triCount)) {
    const tagToFaceIdx = new Map<number, number>();
    for (let t = 0; t < triCount; t++) {
      const tag = mesh.faceTagIndices![t] ?? 0;
      let idx = tagToFaceIdx.get(tag);
      if (idx === undefined) {
        idx = faceCount++;
        tagToFaceIdx.set(tag, idx);
      }
      faceIndexByTriangle[t] = idx;
    }
  } else {
    // Flood-fill triangles across shared edges whose dihedral angle <= creaseAngleDeg
    const cosCrease = Math.cos((creaseAngleDeg * Math.PI) / 180);
    const neighbors: number[][] = Array.from({ length: triCount }, () => []);
    for (const incidences of edgeMap.values()) {
      if (incidences.length === 2) {
        const tA = incidences[0]!.tri;
        const tB = incidences[1]!.tri;
        if (dot3(triMetrics[tA]!.normal, triMetrics[tB]!.normal) >= cosCrease) {
          neighbors[tA]!.push(tB);
          neighbors[tB]!.push(tA);
        }
      }
    }

    const visited = new Uint8Array(triCount);
    const queue: number[] = [];
    for (let start = 0; start < triCount; start++) {
      if (visited[start]) continue;
      const faceIdx = faceCount++;
      visited[start] = 1;
      faceIndexByTriangle[start] = faceIdx;
      queue.length = 0;
      queue.push(start);
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++]!;
        for (const nxt of neighbors[cur]!) {
          if (!visited[nxt]) {
            visited[nxt] = 1;
            faceIndexByTriangle[nxt] = faceIdx;
            queue.push(nxt);
          }
        }
      }
    }
  }

  // Build face descriptors
  const faceTriangles: number[][] = Array.from({ length: faceCount }, () => []);
  for (let t = 0; t < triCount; t++) {
    faceTriangles[faceIndexByTriangle[t]!]!.push(t);
  }

  const faces: BrepFaceDescriptor[] = [];
  for (let f = 0; f < faceCount; f++) {
    const tris = faceTriangles[f]!;
    let sumArea = 0;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let triStart = triCount;
    let triEnd = 0;

    for (const t of tris) {
      if (t < triStart) triStart = t;
      if (t + 1 > triEnd) triEnd = t + 1;
      const m = triMetrics[t]!;
      const w = Math.max(m.area, 1e-12);
      sumArea += m.area;
      nx += m.normal[0] * w;
      ny += m.normal[1] * w;
      nz += m.normal[2] * w;
      cx += m.centroid[0] * w;
      cy += m.centroid[1] * w;
      cz += m.centroid[2] * w;
    }

    const totalWeight = sumArea > 1e-12 ? sumArea : tris.length * 1e-12;
    const avgNormal = normalize3(nx, ny, nz);
    const centroid: Vec3 = [cx / totalWeight, cy / totalWeight, cz / totalWeight];

    // Classify surface kind (planar if all triangle normals agree closely with avgNormal)
    let minNormalDot = 1;
    for (const t of tris) {
      const d = dot3(triMetrics[t]!.normal, avgNormal);
      if (d < minNormalDot) minNormalDot = d;
    }
    let surfaceKind: BrepSurfaceKind = minNormalDot >= 0.995 ? "plane" : "unknown";
    let axis: Vec3 | undefined;
    let radius: number | undefined;

    if (surfaceKind === "unknown" && tris.length >= 4) {
      // Detect cylindrical band: cross products of distinct normals cluster around cylinder axis
      const n0 = triMetrics[tris[0]!]!.normal;
      for (let k = 1; k < tris.length; k++) {
        const nk = triMetrics[tris[k]!]!.normal;
        const c = cross3(n0, nk);
        const len = Math.hypot(c[0], c[1], c[2]);
        if (len > 0.15) {
          const candidateAxis: Vec3 = [c[0] / len, c[1] / len, c[2] / len];
          let maxAxisDot = 0;
          for (const t of tris) {
            maxAxisDot = Math.max(maxAxisDot, Math.abs(dot3(triMetrics[t]!.normal, candidateAxis)));
          }
          if (maxAxisDot < 0.05) {
            surfaceKind = "cylinder";
            axis = candidateAxis;
            // Approximate radius from first triangle vertex distance perpendicular to centroid + axis
            const p = triMetrics[tris[0]!]!.positions[0];
            const d: Vec3 = [p[0] - centroid[0], p[1] - centroid[1], p[2] - centroid[2]];
            const proj = dot3(d, candidateAxis);
            const perpSq = Math.max(0, dot3(d, d) - proj * proj);
            radius = Number(Math.sqrt(perpSq).toFixed(4));
          }
          break;
        }
      }
    }

    faces.push({
      id: `face_${f}`,
      index: f,
      provenanceId: featureId ? `${featureId}:face_${f}` : undefined,
      surfaceKind,
      triStart,
      triEnd,
      normal: avgNormal,
      centroid,
      area: sumArea,
      ...(radius !== undefined ? { radius } : {}),
      ...(axis !== undefined ? { axis } : {}),
    });
  }

  // Extract boundary / crease edge segments separating distinct topological faces
  interface RawSegment {
    keyA: string;
    keyB: string;
    posA: Vec3;
    posB: Vec3;
    faceA: number;
    faceB: number | undefined;
    convexity: BrepEdgeConvexity;
  }

  const rawSegments: RawSegment[] = [];
  for (const incidences of edgeMap.values()) {
    if (incidences.length === 1) {
      const inc = incidences[0]!;
      rawSegments.push({
        keyA: inc.keyA,
        keyB: inc.keyB,
        posA: inc.posA,
        posB: inc.posB,
        faceA: faceIndexByTriangle[inc.tri]!,
        faceB: undefined,
        convexity: "convex",
      });
      continue;
    }

    const inc0 = incidences[0]!;
    const inc1 = incidences[1]!;
    const f0 = faceIndexByTriangle[inc0.tri]!;
    const f1 = faceIndexByTriangle[inc1.tri]!;
    if (f0 === f1) continue;

    const n0 = triMetrics[inc0.tri]!.normal;
    const n1 = triMetrics[inc1.tri]!.normal;
    const ndot = dot3(n0, n1);
    let convexity: BrepEdgeConvexity = "tangent";
    if (ndot < 0.996) {
      // Signed distance of inc1's opposite vertex from inc0's plane determines convex vs concave
      const toOpp: Vec3 = [inc1.posOpp[0] - inc0.posA[0], inc1.posOpp[1] - inc0.posA[1], inc1.posOpp[2] - inc0.posA[2]];
      convexity = dot3(toOpp, n0) <= 0 ? "convex" : "concave";
    }

    rawSegments.push({
      keyA: inc0.keyA,
      keyB: inc0.keyB,
      posA: inc0.posA,
      posB: inc0.posB,
      faceA: Math.min(f0, f1),
      faceB: Math.max(f0, f1),
      convexity,
    });
  }

  // Group raw segments by (faceA, faceB, convexity) and chain connected segments into polylines
  const bucketMap = new Map<string, RawSegment[]>();
  for (const seg of rawSegments) {
    const bKey = `${seg.faceA}:${seg.faceB ?? "open"}:${seg.convexity}`;
    let list = bucketMap.get(bKey);
    if (!list) {
      list = [];
      bucketMap.set(bKey, list);
    }
    list.push(seg);
  }

  const edges: BrepEdgeDescriptor[] = [];
  const vertexPositions = new Map<string, Vec3>();
  const vertexEdges = new Map<string, Set<string>>();

  const registerVertex = (key: string, pos: Vec3, edgeId: string): void => {
    if (!vertexPositions.has(key)) vertexPositions.set(key, pos);
    let set = vertexEdges.get(key);
    if (!set) {
      set = new Set();
      vertexEdges.set(key, set);
    }
    set.add(edgeId);
  };

  for (const segs of bucketMap.values()) {
    const adj = new Map<string, number[]>();
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]!;
      let lA = adj.get(s.keyA);
      if (!lA) {
        lA = [];
        adj.set(s.keyA, lA);
      }
      lA.push(i);
      let lB = adj.get(s.keyB);
      if (!lB) {
        lB = [];
        adj.set(s.keyB, lB);
      }
      lB.push(i);
    }

    const used = new Uint8Array(segs.length);
    const traceFrom = (startSegIdx: number, startKey: string): void => {
      const s0 = segs[startSegIdx]!;
      used[startSegIdx] = 1;
      const pts: Vec3[] = [];
      const keys: string[] = [];
      if (s0.keyA === startKey) {
        pts.push(s0.posA, s0.posB);
        keys.push(s0.keyA, s0.keyB);
      } else {
        pts.push(s0.posB, s0.posA);
        keys.push(s0.keyB, s0.keyA);
      }

      let curKey = keys[keys.length - 1]!;
      while (curKey !== keys[0]) {
        const candidates = (adj.get(curKey) ?? []).filter((idx) => !used[idx]);
        if (candidates.length === 0) break;
        const nextIdx = candidates[0]!;
        used[nextIdx] = 1;
        const ns = segs[nextIdx]!;
        if (ns.keyA === curKey) {
          pts.push(ns.posB);
          keys.push(ns.keyB);
          curKey = ns.keyB;
        } else {
          pts.push(ns.posA);
          keys.push(ns.keyA);
          curKey = ns.keyA;
        }
      }

      let length = 0;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1]!;
        const b = pts[i]!;
        length += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      }

      const first = pts[0]!;
      const second = pts[1]!;
      const prevLast = pts[pts.length - 2]!;
      const last = pts[pts.length - 1]!;
      const tangentStart = normalize3(second[0] - first[0], second[1] - first[1], second[2] - first[2]);
      const tangentEnd = normalize3(last[0] - prevLast[0], last[1] - prevLast[1], last[2] - prevLast[2]);

      let curveKind: BrepEdgeCurveKind = "unknown";
      if (pts.length === 2) {
        curveKind = "line";
      } else {
        let allCollinear = true;
        for (let i = 1; i < pts.length; i++) {
          const d = normalize3(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1], pts[i]![2] - pts[i - 1]![2]);
          if (dot3(d, tangentStart) < 0.999) {
            allCollinear = false;
            break;
          }
        }
        if (allCollinear) {
          curveKind = "line";
        } else {
          curveKind = keys[0] === keys[keys.length - 1] ? "circle" : "arc";
        }
      }

      const edgeIdx = edges.length;
      const edgeId = `edge_${edgeIdx}`;
      const adjacentFaces: readonly [string, string?] =
        s0.faceB !== undefined ? [`face_${s0.faceA}`, `face_${s0.faceB}`] : [`face_${s0.faceA}`];

      edges.push({
        id: edgeId,
        index: edgeIdx,
        provenanceId: featureId ? `${featureId}:${edgeId}` : undefined,
        curveKind,
        convexity: s0.convexity,
        adjacentFaces,
        points: pts,
        length,
        tangentStart,
        tangentEnd,
      });

      registerVertex(keys[0]!, pts[0]!, edgeId);
      registerVertex(keys[keys.length - 1]!, pts[pts.length - 1]!, edgeId);
    };

    // First pass: trace open chains starting from degree != 2 vertices
    for (let i = 0; i < segs.length; i++) {
      if (used[i]) continue;
      const s = segs[i]!;
      const degA = (adj.get(s.keyA) ?? []).length;
      const degB = (adj.get(s.keyB) ?? []).length;
      if (degA !== 2) {
        traceFrom(i, s.keyA);
      } else if (degB !== 2) {
        traceFrom(i, s.keyB);
      }
    }
    // Second pass: trace closed loops (all vertices degree 2)
    for (let i = 0; i < segs.length; i++) {
      if (!used[i]) {
        traceFrom(i, segs[i]!.keyA);
      }
    }
  }

  const vertices: BrepVertexDescriptor[] = [];
  for (const [key, pos] of vertexPositions.entries()) {
    const idx = vertices.length;
    vertices.push({
      id: `vertex_${idx}`,
      index: idx,
      position: pos,
      adjacentEdges: Array.from(vertexEdges.get(key) ?? []),
    });
  }

  return {
    featureId,
    faces,
    edges,
    vertices,
    faceIndexByTriangle,
  };
}

/**
 * Expands a single seed edge into a G1-tangent-continuous chain of edge IDs.
 */
export function expandTangentEdgeChain(topology: BrepSubShapeTopology, seedEdgeId: string, angleTolDeg = 12): string[] {
  const byId = new Map<string, BrepEdgeDescriptor>();
  for (const e of topology.edges) {
    byId.set(e.id, e);
  }
  const seed = byId.get(seedEdgeId);
  if (!seed) return [];

  const cosTol = Math.cos((angleTolDeg * Math.PI) / 180);
  const visited = new Set<string>([seed.id]);
  const queue: BrepEdgeDescriptor[] = [seed];

  const keyFor = (p: Vec3): string => `${quantizeCoord(p[0])},${quantizeCoord(p[1])},${quantizeCoord(p[2])}`;

  const endpointMap = new Map<string, BrepEdgeDescriptor[]>();
  for (const e of topology.edges) {
    if (e.points.length < 2) continue;
    const kStart = keyFor(e.points[0]!);
    const kEnd = keyFor(e.points[e.points.length - 1]!);
    let l1 = endpointMap.get(kStart);
    if (!l1) {
      l1 = [];
      endpointMap.set(kStart, l1);
    }
    l1.push(e);
    if (kEnd !== kStart) {
      let l2 = endpointMap.get(kEnd);
      if (!l2) {
        l2 = [];
        endpointMap.set(kEnd, l2);
      }
      l2.push(e);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.points.length < 2) continue;
    const curStartKey = keyFor(cur.points[0]!);
    const curEndKey = keyFor(cur.points[cur.points.length - 1]!);
    const curTanStart = cur.tangentStart ?? [1, 0, 0];
    const curTanEnd = cur.tangentEnd ?? [1, 0, 0];

    const checkJunction = (jKey: string, outgoingTan: Vec3): void => {
      for (const cand of endpointMap.get(jKey) ?? []) {
        if (visited.has(cand.id) || cand.points.length < 2) continue;
        const candStartKey = keyFor(cand.points[0]!);
        const candTan =
          candStartKey === jKey
            ? (cand.tangentStart ?? [1, 0, 0])
            : ([-(cand.tangentEnd?.[0] ?? 1), -(cand.tangentEnd?.[1] ?? 0), -(cand.tangentEnd?.[2] ?? 0)] as Vec3);
        if (dot3(outgoingTan, candTan) >= cosTol) {
          visited.add(cand.id);
          queue.push(cand);
        }
      }
    };

    checkJunction(curEndKey, curTanEnd);
    checkJunction(curStartKey, [-curTanStart[0], -curTanStart[1], -curTanStart[2]]);
  }

  return Array.from(visited);
}

/**
 * Selects B-Rep faces matching a semantic predicate (surface kind, dominant normal axis, min area).
 */
export function selectBrepFaces(topology: BrepSubShapeTopology, predicate: BrepFacePredicate): BrepFaceDescriptor[] {
  const targetAxis = predicate.normalAxis ? axisToVec(predicate.normalAxis) : null;
  return topology.faces.filter((face) => {
    if (predicate.kind && face.surfaceKind !== predicate.kind) return false;
    if (predicate.minArea !== undefined && face.area < predicate.minArea) return false;
    if (targetAxis && dot3(face.normal, targetAxis) < 0.92) return false;
    return true;
  });
}

/**
 * Selects B-Rep edges matching a semantic predicate (convexity, axis parallelism, min length).
 */
export function selectBrepEdges(topology: BrepSubShapeTopology, predicate: BrepEdgePredicate): BrepEdgeDescriptor[] {
  const axisVec = predicate.parallelTo ? axisToVec(predicate.parallelTo) : null;
  return topology.edges.filter((edge) => {
    if (predicate.convexity && edge.convexity !== predicate.convexity) return false;
    if (predicate.minLength !== undefined && edge.length < predicate.minLength) return false;
    if (axisVec && edge.tangentStart) {
      if (Math.abs(dot3(edge.tangentStart, axisVec)) < 0.92) return false;
    }
    return true;
  });
}

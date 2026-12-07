// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Persistent Topological Naming Protocol (TNP).
 *
 * Assigns feature-provenance identifiers and geometric signatures to B-Rep faces
 * and edges so downstream features (`fillet`, `chamfer`, `shell`, `offsetFace`,
 * `hole`, `mate`) continue resolving reliably after upstream sketch or dimension
 * changes trigger topological re-indexing.
 */

import type { BrepEdgeDescriptor, BrepFaceDescriptor, BrepSubShapeTopology, BrepSurfaceKind, Vec3 } from "./types.js";

export type ProvenanceRole =
  "top" | "bottom" | "side" | "fillet" | "chamfer" | "shell_inner" | "hole_wall" | "planar_cap" | "edge_crease";

export interface GeometricSignature {
  readonly surfaceKind?: BrepSurfaceKind | undefined;
  readonly normal?: Vec3 | undefined;
  readonly centroid: Vec3;
  readonly area?: number | undefined;
  readonly length?: number | undefined;
}

export interface TopologyProvenanceTag {
  readonly provenanceId: string;
  readonly featureId: string;
  readonly entityKind: "face" | "edge";
  readonly role: ProvenanceRole;
  readonly profileSegmentIndex?: number | undefined;
  readonly geometricSignature: GeometricSignature;
}

export interface PersistentEntitySelector {
  readonly idOrProvenance: string;
  readonly entityKind: "face" | "edge";
  readonly fallbackSignature?: GeometricSignature | undefined;
}

export interface ResolvedTopologyEntity {
  readonly entityKind: "face" | "edge";
  readonly id: string;
  readonly provenanceId: string;
  readonly confidence: number;
  readonly matchedBy: "exact_provenance" | "exact_id" | "role_and_normal" | "geometric_signature";
}

function vec3Dist(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function vec3Dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function classifyFaceRole(face: BrepFaceDescriptor): ProvenanceRole {
  if (face.provenanceId) {
    if (face.provenanceId.includes(".top")) return "top";
    if (face.provenanceId.includes(".bottom")) return "bottom";
    if (face.provenanceId.includes(".fillet")) return "fillet";
    if (face.provenanceId.includes(".hole_wall")) return "hole_wall";
  }
  if (face.surfaceKind === "plane") {
    if (face.normal[2] > 0.85) return "top";
    if (face.normal[2] < -0.85) return "bottom";
    return "side";
  }
  if (face.surfaceKind === "cylinder") return "hole_wall";
  if (face.surfaceKind === "torus") return "fillet";
  return "side";
}

function computeEdgeMidpoint(edge: BrepEdgeDescriptor): Vec3 {
  if (edge.points.length === 0) return [0, 0, 0];
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const p of edge.points) {
    sx += p[0];
    sy += p[1];
    sz += p[2];
  }
  const n = edge.points.length;
  return [sx / n, sy / n, sz / n];
}

/**
 * Enriches a {@link BrepSubShapeTopology} with stable feature-provenance IDs
 * (`${featureId}.top`, `${featureId}.side_${k}`, `${featureId}.edge_${k}`)
 * whenever faces or edges lack explicit provenance tags.
 */
export function assignProvenanceTagsToTopology(
  topo: BrepSubShapeTopology,
  featureId: string,
): {
  topology: BrepSubShapeTopology;
  tags: TopologyProvenanceTag[];
} {
  const safeFeature = featureId.trim() || topo.featureId || "feature";
  const roleCounters = new Map<ProvenanceRole, number>();
  const tags: TopologyProvenanceTag[] = [];

  const faces: BrepFaceDescriptor[] = topo.faces.map((face) => {
    const role = classifyFaceRole(face);
    const count = roleCounters.get(role) ?? 0;
    roleCounters.set(role, count + 1);
    const suffix = (role === "top" || role === "bottom") && count === 0 ? role : `${role}_${count}`;
    const hasSemanticProv = face.provenanceId !== undefined && !/:face_\d+$/.test(face.provenanceId);
    const provenanceId = hasSemanticProv ? face.provenanceId! : `${safeFeature}.${suffix}`;
    tags.push({
      provenanceId,
      featureId: safeFeature,
      entityKind: "face",
      role,
      profileSegmentIndex: role === "side" ? count : undefined,
      geometricSignature: {
        surfaceKind: face.surfaceKind,
        normal: face.normal,
        centroid: face.centroid,
        area: face.area,
      },
    });
    return hasSemanticProv ? face : { ...face, provenanceId };
  });

  const edges: BrepEdgeDescriptor[] = topo.edges.map((edge, idx) => {
    const provFaces = edge.adjacentFaces
      .map((fid) => faces.find((f) => f.id === fid)?.provenanceId ?? fid)
      .filter((x): x is string => Boolean(x));
    const provenanceId =
      edge.provenanceId ??
      (provFaces.length === 2 ? `${safeFeature}.edge(${provFaces[0]}|${provFaces[1]})` : `${safeFeature}.edge_${idx}`);
    tags.push({
      provenanceId,
      featureId: safeFeature,
      entityKind: "edge",
      role: "edge_crease",
      geometricSignature: {
        centroid: computeEdgeMidpoint(edge),
        length: edge.length,
      },
    });
    return edge.provenanceId ? edge : { ...edge, provenanceId };
  });

  return {
    topology: {
      ...topo,
      featureId: safeFeature,
      faces,
      edges,
    },
    tags,
  };
}

/**
 * Resolves a topological reference (`face_3`, `extrude_1.top`, or a recorded
 * geometric signature) against an updated {@link BrepSubShapeTopology} after an
 * upstream rebuild.
 */
export function resolvePersistentEntity(
  topo: BrepSubShapeTopology,
  selector: PersistentEntitySelector,
): ResolvedTopologyEntity | null {
  if (selector.entityKind === "face") {
    const byProv = topo.faces.find((f) => f.provenanceId === selector.idOrProvenance);
    if (byProv) {
      return {
        entityKind: "face",
        id: byProv.id,
        provenanceId: byProv.provenanceId ?? byProv.id,
        confidence: 1.0,
        matchedBy: "exact_provenance",
      };
    }

    const byId = topo.faces.find((f) => f.id === selector.idOrProvenance);
    if (byId && !selector.fallbackSignature) {
      return {
        entityKind: "face",
        id: byId.id,
        provenanceId: byId.provenanceId ?? byId.id,
        confidence: 0.9,
        matchedBy: "exact_id",
      };
    }

    const sig = selector.fallbackSignature;
    if (sig && topo.faces.length > 0) {
      let bestFace: BrepFaceDescriptor | null = null;
      let bestScore = -Infinity;
      for (const f of topo.faces) {
        let score = 0;
        if (sig.surfaceKind && f.surfaceKind === sig.surfaceKind) score += 2.0;
        if (sig.normal) score += Math.max(-1, vec3Dot(sig.normal, f.normal)) * 3.0;
        const dist = vec3Dist(sig.centroid, f.centroid);
        score -= dist * 0.05;
        if (sig.area !== undefined && sig.area > 1e-6) {
          const areaRatio = Math.min(f.area, sig.area) / Math.max(f.area, sig.area);
          score += areaRatio * 1.5;
        }
        if (score > bestScore) {
          bestScore = score;
          bestFace = f;
        }
      }
      if (bestFace) {
        return {
          entityKind: "face",
          id: bestFace.id,
          provenanceId: bestFace.provenanceId ?? bestFace.id,
          confidence: Math.max(0.1, Math.min(0.95, (bestScore + 1) / 7.5)),
          matchedBy: "geometric_signature",
        };
      }
    }

    if (byId) {
      return {
        entityKind: "face",
        id: byId.id,
        provenanceId: byId.provenanceId ?? byId.id,
        confidence: 0.85,
        matchedBy: "exact_id",
      };
    }
    return null;
  }

  // Edge resolution
  const byProv = topo.edges.find((e) => e.provenanceId === selector.idOrProvenance);
  if (byProv) {
    return {
      entityKind: "edge",
      id: byProv.id,
      provenanceId: byProv.provenanceId ?? byProv.id,
      confidence: 1.0,
      matchedBy: "exact_provenance",
    };
  }
  const byId = topo.edges.find((e) => e.id === selector.idOrProvenance);
  if (byId && !selector.fallbackSignature) {
    return {
      entityKind: "edge",
      id: byId.id,
      provenanceId: byId.provenanceId ?? byId.id,
      confidence: 0.9,
      matchedBy: "exact_id",
    };
  }
  const sig = selector.fallbackSignature;
  if (sig && topo.edges.length > 0) {
    let bestEdge: BrepEdgeDescriptor | null = null;
    let bestScore = -Infinity;
    for (const e of topo.edges) {
      const mid = computeEdgeMidpoint(e);
      let score = -vec3Dist(sig.centroid, mid) * 0.1;
      if (sig.length !== undefined && sig.length > 1e-6) {
        score += (Math.min(e.length, sig.length) / Math.max(e.length, sig.length)) * 2.0;
      }
      if (score > bestScore) {
        bestScore = score;
        bestEdge = e;
      }
    }
    if (bestEdge) {
      return {
        entityKind: "edge",
        id: bestEdge.id,
        provenanceId: bestEdge.provenanceId ?? bestEdge.id,
        confidence: Math.max(0.1, Math.min(0.95, 0.7 + bestScore * 0.1)),
        matchedBy: "geometric_signature",
      };
    }
  }
  if (byId) {
    return {
      entityKind: "edge",
      id: byId.id,
      provenanceId: byId.provenanceId ?? byId.id,
      confidence: 0.85,
      matchedBy: "exact_id",
    };
  }
  return null;
}

/**
 * Stateful registry recording provenance signatures across rebuild revisions and
 * batch-remapping lists of face/edge references to current B-Rep IDs.
 */
export class PersistentTopologyResolver {
  private readonly recorded = new Map<string, TopologyProvenanceTag>();

  recordTopology(topo: BrepSubShapeTopology, featureId: string): BrepSubShapeTopology {
    const { topology, tags } = assignProvenanceTagsToTopology(topo, featureId);
    for (const tag of tags) {
      this.recorded.set(tag.provenanceId, tag);
    }
    return topology;
  }

  remapFaceIds(topo: BrepSubShapeTopology, refs: readonly string[]): string[] {
    const out: string[] = [];
    for (const r of refs) {
      const tag = this.recorded.get(r);
      const resolved = resolvePersistentEntity(topo, {
        idOrProvenance: r,
        entityKind: "face",
        fallbackSignature: tag?.geometricSignature,
      });
      out.push(resolved ? resolved.id : r);
    }
    return out;
  }

  remapEdgeIds(topo: BrepSubShapeTopology, refs: readonly string[]): string[] {
    const out: string[] = [];
    for (const r of refs) {
      const tag = this.recorded.get(r);
      const resolved = resolvePersistentEntity(topo, {
        idOrProvenance: r,
        entityKind: "edge",
        fallbackSignature: tag?.geometricSignature,
      });
      out.push(resolved ? resolved.id : r);
    }
    return out;
  }
}

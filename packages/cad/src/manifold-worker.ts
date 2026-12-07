// SPDX-License-Identifier: AGPL-3.0-or-later

import { createPolygon, csgIntersect, csgSubtract, csgUnion, type CsgPolygon } from "./csg-bsp.js";
import { IDENTITY, mat4Multiply, rotationMatrix, translationMatrix } from "./math/transform.js";
import { extractSubShapeTopologyFromMesh } from "./subshape-topology.js";
import { evaluateBoundarySurfaceMesh, evaluateThickenSurfaceMesh } from "./surfacing.js";
import type {
  BoundaryPatchTag,
  BrepSubShapeTopology,
  LoftSection,
  Mat4,
  Solid,
  SolidSourceMetadata,
  Vec3,
} from "./types.js";
import { SolidKind } from "./types.js";
import { fnv1a32Base36 as fnv1aHash } from "./utils/hash.js";

/**
 * Watertight 2-Manifold Triangulated Surface Mesh with Semantic Boundary Patch Tags.
 */
export interface ManifoldSurfaceMesh {
  /** Vertex positions (x, y, z) packed contiguous [x0, y0, z0, x1, y1, z1, ...]. */
  vertices: Float32Array;
  /** Triangle indices [t0_a, t0_b, t0_c, t1_a, ...]. */
  indices: Uint32Array;
  /** Vertex normals (nx, ny, nz) packed contiguous. */
  normals: Float32Array;
  /** Per-triangle boundary patch tag index (0 = untagged, >= 1 corresponds to tags[id - 1]). */
  faceTagIndices: Uint32Array;
  /** List of distinct semantic boundary patch tags referenced by faceTagIndices. */
  tags: BoundaryPatchTag[];
  /** Optional indexed B-Rep / topological faces, edges, and vertices. */
  topology?: BrepSubShapeTopology | undefined;
  /** Optional source code metadata linking this mesh to AST parameters or transforms. */
  sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Bounded LRU cache storing content-addressed evaluated local CSG subtree meshes. */
const MAX_CSG_MESH_CACHE = 256;
const csgSubtreeMeshCache = new Map<string, ManifoldSurfaceMesh>();

function computePolygonsAABB(polys: CsgPolygon[]): [number, number, number, number, number, number] {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < polys.length; i++) {
    const verts = polys[i]!.vertices;
    for (let j = 0; j < verts.length; j++) {
      const p = verts[j]!.pos;
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[2] < minZ) minZ = p[2];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
      if (p[2] > maxZ) maxZ = p[2];
    }
  }
  return [minX, minY, minZ, maxX, maxY, maxZ];
}

function arePolygonBoundsDisjoint(leftPolys: CsgPolygon[], rightPolys: CsgPolygon[], eps = 1e-6): boolean {
  const a = computePolygonsAABB(leftPolys);
  const b = computePolygonsAABB(rightPolys);
  return (
    a[3] < b[0] - eps ||
    b[3] < a[0] - eps ||
    a[4] < b[1] - eps ||
    b[4] < a[1] - eps ||
    a[5] < b[2] - eps ||
    b[5] < a[2] - eps
  );
}

function fmtNum(n: number): string {
  return Number.isFinite(n) ? Number(n.toFixed(6)).toString() : "0";
}

function computeSolidCacheKey(solid: Solid, depth = 0): string | null {
  if (depth > 32) return null;
  switch (solid.kind) {
    case SolidKind.Box:
      return `B(${fmtNum(solid.width)},${fmtNum(solid.height)},${fmtNum(solid.depth)})`;
    case SolidKind.Cylinder:
      return `C(${fmtNum(solid.radiusBottom ?? solid.radius)},${fmtNum(solid.radiusTop ?? solid.radius)},${fmtNum(solid.height)},${solid.segments ?? 0})`;
    case SolidKind.Sphere:
      return `S(${fmtNum(solid.radius)},${solid.widthSegments ?? 0},${solid.heightSegments ?? 0})`;
    case SolidKind.Torus:
      return `T(${fmtNum(solid.major)},${fmtNum(solid.minor)},${solid.majorSegments ?? 0},${solid.minorSegments ?? 0})`;
    case SolidKind.Extrusion: {
      if (solid.polygon.length > 128) return null;
      const pts = solid.polygon.map(([x, y]) => `${fmtNum(x)},${fmtNum(y)}`).join(";");
      return `E(${fmtNum(solid.height)},${fmtNum(solid.twist ?? 0)},${fmtNum(solid.scale ?? 1)},${fnv1aHash(pts)})`;
    }
    case SolidKind.Revolve: {
      if (solid.polygon.length > 128) return null;
      const pts = solid.polygon.map(([x, y]) => `${fmtNum(x)},${fmtNum(y)}`).join(";");
      return `R(${solid.segments ?? 24},${fnv1aHash(pts)})`;
    }
    case SolidKind.Polyhedron: {
      if (solid.points.length > 256 || solid.faces.length > 256) return null;
      const pts = solid.points.map((p) => `${fmtNum(p[0])},${fmtNum(p[1])},${fmtNum(p[2])}`).join(";");
      const fcs = solid.faces.map((f) => f.join(",")).join(";");
      return `P(${fnv1aHash(pts)}:${fnv1aHash(fcs)})`;
    }
    case SolidKind.Transform: {
      const ck = computeSolidCacheKey(solid.child, depth + 1);
      if (!ck) return null;
      return `X(${solid.matrix.map(fmtNum).join(",")}|${ck})`;
    }
    case SolidKind.TaggedPatch: {
      const ck = computeSolidCacheKey(solid.child, depth + 1);
      if (!ck) return null;
      return `G(${solid.tag.portName}:${solid.tag.portType}|${ck})`;
    }
    case SolidKind.Union:
    case SolidKind.Subtract:
    case SolidKind.Intersect: {
      const lk = computeSolidCacheKey(solid.left, depth + 1);
      const rk = computeSolidCacheKey(solid.right, depth + 1);
      if (!lk || !rk) return null;
      return `${solid.kind}(${fnv1aHash(lk)},${fnv1aHash(rk)})`;
    }
    case SolidKind.Fillet:
    case SolidKind.Chamfer: {
      const ck = computeSolidCacheKey(solid.child, depth + 1);
      if (!ck) return null;
      const param = solid.kind === SolidKind.Fillet ? solid.radius : solid.distance;
      return `${solid.kind}(${fmtNum(param)}|${fnv1aHash(ck)})`;
    }
    case SolidKind.Shell: {
      const ck = computeSolidCacheKey(solid.child, depth + 1);
      if (!ck) return null;
      return `shell(${fmtNum(solid.thickness)}|${(solid.openFaces ?? []).join(",")}|${fnv1aHash(ck)})`;
    }
    case SolidKind.OffsetFace: {
      const ck = computeSolidCacheKey(solid.child, depth + 1);
      if (!ck) return null;
      return `offsetFace(${fmtNum(solid.distance)}|${solid.faces.join(",")}|${fnv1aHash(ck)})`;
    }
    case SolidKind.DeleteFaces: {
      const ck = computeSolidCacheKey(solid.child, depth + 1);
      if (!ck) return null;
      return `deleteFaces(${solid.faces.join(",")}|${fnv1aHash(ck)})`;
    }
    case SolidKind.Sweep: {
      if (solid.profile.length > 128 || solid.path.length > 128) return null;
      const pr = solid.profile.map(([x, y]) => `${fmtNum(x)},${fmtNum(y)}`).join(";");
      const pa = solid.path.map(([x, y, z]) => `${fmtNum(x)},${fmtNum(y)},${fmtNum(z)}`).join(";");
      return `sweep(${fnv1aHash(pr)}:${fnv1aHash(pa)})`;
    }
    case SolidKind.Loft: {
      if (solid.sections.length > 64) return null;
      const sc = solid.sections
        .map((s) => `${fmtNum(s.z)}:[${s.polygon.map(([x, y]) => `${fmtNum(x)},${fmtNum(y)}`).join(";")}]`)
        .join("|");
      return `loft(${fnv1aHash(sc)})`;
    }
    case SolidKind.LinearPattern: {
      const ck = computeSolidCacheKey(solid.child, depth + 1);
      if (!ck) return null;
      return `linpat(${solid.axis.map(fmtNum).join(",")},${fmtNum(solid.spacing)},${solid.count}|${fnv1aHash(ck)})`;
    }
    case SolidKind.CircularPattern: {
      const ck = computeSolidCacheKey(solid.child, depth + 1);
      if (!ck) return null;
      return `circpat(${solid.axis.map(fmtNum).join(",")},${solid.count},${fmtNum(solid.totalAngleDeg)}|${fnv1aHash(ck)})`;
    }
    default:
      return null;
  }
}

/**
 * Procedural Manifold CSG Mesher.
 * Evaluates the constructive solid geometry tree and synthesizes
 * watertight 2-manifold triangular boundary surfaces.
 */
export class ManifoldWorker {
  /** Clears cached evaluated CSG subtree meshes. */
  public static clearMeshCache(): void {
    csgSubtreeMeshCache.clear();
  }

  /**
   * Evaluates a Solid CSG tree into a clean watertight triangular mesh.
   */
  public static evaluateSolid(solid: Solid): ManifoldSurfaceMesh {
    const key = computeSolidCacheKey(solid);
    if (key) {
      const hit = csgSubtreeMeshCache.get(key);
      if (hit) {
        // Refresh LRU order & attach current node's sourceMetadata
        csgSubtreeMeshCache.delete(key);
        csgSubtreeMeshCache.set(key, hit);
        return solid.sourceMetadata !== hit.sourceMetadata ? { ...hit, sourceMetadata: solid.sourceMetadata } : hit;
      }
    }
    const meshBuilder = new SurfaceMeshBuilder();
    meshBuilder.processSolid(solid, IDENTITY, undefined);
    const result = meshBuilder.finalize();
    if (key) {
      if (csgSubtreeMeshCache.size >= MAX_CSG_MESH_CACHE) {
        const oldest = csgSubtreeMeshCache.keys().next().value;
        if (oldest !== undefined) csgSubtreeMeshCache.delete(oldest);
      }
      csgSubtreeMeshCache.set(key, result);
    }
    return result;
  }
}

/**
 * Internal mesh builder that recursively traverses the Solid tree,
 * applies transforms, and preserves semantic boundary patch metadata.
 */
class SurfaceMeshBuilder {
  /** Flat array of 3D vertex coordinates `[x0, y0, z0, x1, y1, z1, ...]`. */
  private vertices: number[] = [];
  /** Flat array of triangle vertex indices `[i0, i1, i2, ...]`. */
  private indices: number[] = [];
  /** Flat array of outward unit vertex normals `[nx0, ny0, nz0, ...]`. */
  private normals: number[] = [];
  /** Per-triangle 1-based boundary patch tag index (`0` = untagged). */
  private faceTags: number[] = [];
  /** Deduplication lookup table mapping `"portName:portType"` to its 1-based tag index. */
  private tagMap: Map<string, number>; // key -> 1-based index
  /** Ordered list of distinct semantic boundary patch tags referenced by `faceTags`. */
  private tags: BoundaryPatchTag[];
  /** Source CST metadata inherited from the root solid node. */
  private sourceMetadata?: SolidSourceMetadata | undefined;

  /** Initializes a surface mesh builder, optionally sharing an existing boundary patch tag table. */
  constructor(tagMap?: Map<string, number>, tags?: BoundaryPatchTag[]) {
    this.tagMap = tagMap ?? new Map();
    this.tags = tags ?? [];
  }

  /** Interns `tag` into `this.tags` and returns its 1-based index (`0` if `tag` is undefined). */
  private getTagIndex(tag?: BoundaryPatchTag): number {
    if (!tag) return 0;
    const key = `${tag.portName}:${tag.portType}`;
    let idx = this.tagMap.get(key);
    if (idx === undefined) {
      this.tags.push(tag);
      idx = this.tags.length; // 1-based index
      this.tagMap.set(key, idx);
    }
    return idx;
  }

  /** Recursively evaluates a `Solid` CSG subtree under cumulative world transform `parentMat`. */
  public processSolid(solid: Solid, parentMat: Mat4, activeTag?: BoundaryPatchTag): void {
    if (solid.sourceMetadata && !this.sourceMetadata) {
      this.sourceMetadata = solid.sourceMetadata;
    }
    switch (solid.kind) {
      case SolidKind.Transform: {
        const combined = mat4Multiply(parentMat, solid.matrix);
        this.processSolid(solid.child, combined, activeTag);
        break;
      }

      case SolidKind.TaggedPatch: {
        const tag = solid.tag ?? activeTag;
        this.processSolid(solid.child, parentMat, tag);
        break;
      }

      case SolidKind.Box: {
        this.emitBox(solid.width, solid.height, solid.depth, parentMat, activeTag);
        break;
      }

      case SolidKind.Cylinder: {
        const rBot = solid.radiusBottom ?? solid.radius;
        const rTop = solid.radiusTop ?? solid.radius;
        this.emitCylinder(rBot, rTop, solid.height, solid.segments, parentMat, activeTag);
        break;
      }

      case SolidKind.Polyhedron: {
        this.emitPolyhedron(solid.points, solid.faces, parentMat, activeTag);
        break;
      }

      case SolidKind.Sphere: {
        this.emitSphere(solid.radius, solid.widthSegments, solid.heightSegments, parentMat, activeTag);
        break;
      }

      case SolidKind.Torus: {
        this.emitTorus(solid.major, solid.minor, solid.majorSegments, solid.minorSegments, parentMat, activeTag);
        break;
      }

      case SolidKind.Extrusion: {
        const effMat = solid.symmetric
          ? mat4Multiply(parentMat, translationMatrix([0, 0, -solid.height * 0.5]))
          : parentMat;
        const effScale =
          solid.scale !== undefined
            ? solid.scale
            : solid.draftAngleDeg && Math.abs(solid.draftAngleDeg) > 1e-4
              ? Math.max(0.05, 1 - Math.tan((solid.draftAngleDeg * Math.PI) / 180) * 0.1 * Math.sign(solid.height))
              : undefined;
        this.emitExtrusion(solid.polygon, solid.height, solid.twist, effScale, effMat, activeTag);
        break;
      }

      case SolidKind.Revolve: {
        const poly = solid.polygon;
        if (poly.length >= 3) {
          let area2 = 0;
          for (let i = 0; i < poly.length; i++) {
            const [x0, y0] = poly[i]!;
            const [x1, y1] = poly[(i + 1) % poly.length]!;
            area2 += x0 * y1 - x1 * y0;
          }
          const ordered = area2 >= 0 ? poly : [...poly].reverse();
          const M = ordered.length;
          const steps = Math.max(8, solid.segments ?? 24);
          const pts: [number, number, number][] = [];
          const faces: number[][] = [];
          for (let s = 0; s < steps; s++) {
            const theta = (s / steps) * Math.PI * 2;
            const c = Math.cos(theta),
              sn = Math.sin(theta);
            for (let k = 0; k < M; k++) {
              const r = Math.max(1e-4, Math.abs(ordered[k]![0]));
              pts.push([r * c, r * sn, ordered[k]![1]]);
            }
          }
          for (let s = 0; s < steps; s++) {
            const r0 = s * M;
            const r1 = ((s + 1) % steps) * M;
            for (let k = 0; k < M; k++) {
              const nk = (k + 1) % M;
              faces.push([r0 + k, r1 + k, r1 + nk], [r0 + k, r1 + nk, r0 + nk]);
            }
          }
          this.emitPolyhedron(pts, faces, parentMat, activeTag);
        }
        break;
      }

      case SolidKind.Union:
      case SolidKind.Subtract:
      case SolidKind.Intersect: {
        const leftMesh = ManifoldWorker.evaluateSolid(solid.left);
        const rightMesh = ManifoldWorker.evaluateSolid(solid.right);
        if (leftMesh.sourceMetadata && !this.sourceMetadata) {
          this.sourceMetadata = leftMesh.sourceMetadata;
        } else if (rightMesh.sourceMetadata && !this.sourceMetadata) {
          this.sourceMetadata = rightMesh.sourceMetadata;
        }

        const leftPolys = this.meshToPolygons(leftMesh, parentMat, activeTag);
        const rightPolys = this.meshToPolygons(rightMesh, parentMat, activeTag);

        let resultPolys: CsgPolygon[];
        if (leftPolys.length === 0) {
          resultPolys = solid.kind === SolidKind.Union ? rightPolys : [];
        } else if (rightPolys.length === 0) {
          resultPolys = solid.kind === SolidKind.Intersect ? [] : leftPolys;
        } else if (arePolygonBoundsDisjoint(leftPolys, rightPolys)) {
          if (solid.kind === SolidKind.Union) {
            resultPolys = [...leftPolys, ...rightPolys];
          } else if (solid.kind === SolidKind.Subtract) {
            resultPolys = leftPolys;
          } else {
            resultPolys = [];
          }
        } else if (solid.kind === SolidKind.Union) {
          resultPolys = csgUnion(leftPolys, rightPolys);
        } else if (solid.kind === SolidKind.Subtract) {
          resultPolys = csgSubtract(leftPolys, rightPolys);
        } else {
          resultPolys = csgIntersect(leftPolys, rightPolys);
        }

        this.emitPolygons(resultPolys);
        break;
      }

      case SolidKind.Fillet: {
        this.processBeveledSolid(solid.child, solid.radius, false, parentMat, activeTag);
        break;
      }

      case SolidKind.Chamfer: {
        this.processBeveledSolid(solid.child, solid.distance, true, parentMat, activeTag);
        break;
      }

      case SolidKind.Shell: {
        this.processShellSolid(solid.child, solid.thickness, solid.openFaces, parentMat, activeTag);
        break;
      }

      case SolidKind.OffsetFace: {
        this.processOffsetFaceSolid(solid.child, solid.faces, solid.distance, parentMat, activeTag);
        break;
      }

      case SolidKind.DeleteFaces: {
        this.processDeleteFacesSolid(solid.child, solid.faces, parentMat, activeTag);
        break;
      }

      case SolidKind.Sweep: {
        this.emitSweep(solid.profile, solid.path, parentMat, activeTag);
        break;
      }

      case SolidKind.Loft: {
        this.emitLoft(solid.sections, parentMat, activeTag);
        break;
      }

      case SolidKind.LinearPattern: {
        const axLen = Math.hypot(solid.axis[0], solid.axis[1], solid.axis[2]) || 1;
        const ux = solid.axis[0] / axLen;
        const uy = solid.axis[1] / axLen;
        const uz = solid.axis[2] / axLen;
        const count = Math.max(1, Math.floor(solid.count));
        for (let i = 0; i < count; i++) {
          const tMat = translationMatrix([ux * solid.spacing * i, uy * solid.spacing * i, uz * solid.spacing * i]);
          this.processSolid(solid.child, mat4Multiply(parentMat, tMat), activeTag);
        }
        break;
      }

      case SolidKind.CircularPattern: {
        const count = Math.max(1, Math.floor(solid.count));
        for (let i = 0; i < count; i++) {
          const deg = (solid.totalAngleDeg * i) / count;
          const rMat = rotationMatrix(solid.axis, deg);
          this.processSolid(solid.child, mat4Multiply(parentMat, rMat), activeTag);
        }
        break;
      }

      case SolidKind.Hole: {
        this.processHoleSolid(solid, parentMat, activeTag);
        break;
      }

      case SolidKind.Mirror: {
        this.processMirrorSolid(solid, parentMat, activeTag);
        break;
      }

      case SolidKind.Draft: {
        this.processDraftSolid(solid, parentMat, activeTag);
        break;
      }

      case SolidKind.SheetMetalBase: {
        this.emitBox(solid.width, solid.height, solid.thickness, parentMat, activeTag);
        break;
      }

      case SolidKind.SheetMetalFlange: {
        this.processSheetMetalFlangeSolid(solid, parentMat, activeTag);
        break;
      }

      case SolidKind.BoundarySurface: {
        const mesh = evaluateBoundarySurfaceMesh(solid.uCurve0, solid.uCurve1, solid.vCurve0, solid.vCurve1);
        this.emitPolygons(this.meshToPolygons(mesh, parentMat, activeTag));
        break;
      }

      case SolidKind.Thicken: {
        const childMesh = ManifoldWorker.evaluateSolid(solid.child);
        const thickMesh = evaluateThickenSurfaceMesh(childMesh, solid.thickness);
        this.emitPolygons(this.meshToPolygons(thickMesh, parentMat, activeTag));
        break;
      }
    }
  }

  private processHoleSolid(
    solid: Extract<Solid, { kind: SolidKind.Hole }>,
    parentMat: Mat4,
    activeTag?: BoundaryPatchTag,
  ): void {
    const childMesh = ManifoldWorker.evaluateSolid(solid.child);
    if (childMesh.sourceMetadata && !this.sourceMetadata) {
      this.sourceMetadata = childMesh.sourceMetadata;
    }
    const [px, py, pz] = solid.position;
    const r = Math.max(0.05, solid.diameter * 0.5);
    const cutterMain: Solid = {
      kind: SolidKind.Transform,
      name: `${solid.name}_bore`,
      matrix: translationMatrix([px, py, pz - solid.depth * 0.5]),
      child: {
        kind: SolidKind.Cylinder,
        name: `${solid.name}_cyl`,
        radius: r,
        height: solid.depth + 0.04,
        segments: 24,
      },
    };
    let cutter: Solid = cutterMain;
    if (solid.holeKind === "counterbore") {
      const cbR = Math.max(r * 1.4, (solid.cboreDiameter ?? solid.diameter * 1.8) * 0.5);
      const cbD = Math.max(0.2, solid.cboreDepth ?? solid.depth * 0.35);
      const cbCutter: Solid = {
        kind: SolidKind.Transform,
        name: `${solid.name}_cbore`,
        matrix: translationMatrix([px, py, pz - cbD * 0.5]),
        child: { kind: SolidKind.Cylinder, name: `${solid.name}_cbcyl`, radius: cbR, height: cbD + 0.04, segments: 24 },
      };
      cutter = { kind: SolidKind.Union, name: `${solid.name}_union`, left: cutterMain, right: cbCutter };
    } else if (solid.holeKind === "countersink") {
      const csD = Math.max(0.2, solid.cboreDepth ?? r * 0.8);
      const csR = Math.max(r * 1.4, (solid.cboreDiameter ?? solid.diameter * 1.8) * 0.5);
      const csCutter: Solid = {
        kind: SolidKind.Transform,
        name: `${solid.name}_csink`,
        matrix: translationMatrix([px, py, pz - csD * 0.5]),
        child: {
          kind: SolidKind.Cylinder,
          name: `${solid.name}_cscyl`,
          radius: csR,
          radiusBottom: r,
          radiusTop: csR,
          height: csD + 0.04,
          segments: 24,
        },
      };
      cutter = { kind: SolidKind.Union, name: `${solid.name}_union`, left: cutterMain, right: csCutter };
    }
    const cutterMesh = ManifoldWorker.evaluateSolid(cutter);
    const leftPolys = this.meshToPolygons(childMesh, parentMat, activeTag);
    const rightPolys = this.meshToPolygons(cutterMesh, parentMat, activeTag);
    this.emitPolygons(csgSubtract(leftPolys, rightPolys));
  }

  private processMirrorSolid(
    solid: Extract<Solid, { kind: SolidKind.Mirror }>,
    parentMat: Mat4,
    activeTag?: BoundaryPatchTag,
  ): void {
    const childMesh = ManifoldWorker.evaluateSolid(solid.child);
    if (childMesh.sourceMetadata && !this.sourceMetadata) {
      this.sourceMetadata = childMesh.sourceMetadata;
    }
    const mirrorPlane =
      solid.plane === "XY"
        ? { origin: [0, 0, 0] as Vec3, normal: [0, 0, 1] as Vec3 }
        : solid.plane === "XZ"
          ? { origin: [0, 0, 0] as Vec3, normal: [0, 1, 0] as Vec3 }
          : solid.plane === "YZ"
            ? { origin: [0, 0, 0] as Vec3, normal: [1, 0, 0] as Vec3 }
            : solid.plane;

    const nLen = Math.hypot(mirrorPlane.normal[0], mirrorPlane.normal[1], mirrorPlane.normal[2]) || 1;
    const nx = mirrorPlane.normal[0] / nLen;
    const ny = mirrorPlane.normal[1] / nLen;
    const nz = mirrorPlane.normal[2] / nLen;

    const reflect = (p: Vec3): Vec3 => {
      const dx = p[0] - mirrorPlane.origin[0];
      const dy = p[1] - mirrorPlane.origin[1];
      const dz = p[2] - mirrorPlane.origin[2];
      const d = 2 * (dx * nx + dy * ny + dz * nz);
      return [p[0] - d * nx, p[1] - d * ny, p[2] - d * nz];
    };

    const mirVerts = new Float32Array(childMesh.vertices.length);
    for (let i = 0; i + 2 < childMesh.vertices.length; i += 3) {
      const rp = reflect([childMesh.vertices[i]!, childMesh.vertices[i + 1]!, childMesh.vertices[i + 2]!]);
      mirVerts[i] = rp[0];
      mirVerts[i + 1] = rp[1];
      mirVerts[i + 2] = rp[2];
    }
    const mirIdx = new Uint32Array(childMesh.indices.length);
    const mirNorms = new Float32Array(childMesh.normals.length);
    for (let i = 0; i + 2 < childMesh.indices.length; i += 3) {
      // Flip winding for mirror reflection
      mirIdx[i] = childMesh.indices[i]!;
      mirIdx[i + 1] = childMesh.indices[i + 2]!;
      mirIdx[i + 2] = childMesh.indices[i + 1]!;
    }
    for (let i = 0; i + 2 < mirVerts.length; i += 3) {
      const vx = childMesh.normals[i] ?? 0;
      const vy = childMesh.normals[i + 1] ?? 0;
      const vz = childMesh.normals[i + 2] ?? 1;
      const dn = 2 * (vx * nx + vy * ny + vz * nz);
      mirNorms[i] = vx - dn * nx;
      mirNorms[i + 1] = vy - dn * ny;
      mirNorms[i + 2] = vz - dn * nz;
    }
    const mirroredMesh: ManifoldSurfaceMesh = {
      vertices: mirVerts,
      indices: mirIdx,
      normals: mirNorms,
      faceTagIndices: childMesh.faceTagIndices,
      tags: childMesh.tags,
    };

    if (solid.merge !== false) {
      this.emitPolygons(this.meshToPolygons(childMesh, parentMat, activeTag));
    }
    this.emitPolygons(this.meshToPolygons(mirroredMesh, parentMat, activeTag));
  }

  private processDraftSolid(
    solid: Extract<Solid, { kind: SolidKind.Draft }>,
    parentMat: Mat4,
    activeTag?: BoundaryPatchTag,
  ): void {
    const childMesh = ManifoldWorker.evaluateSolid(solid.child);
    if (Math.abs(solid.angleDeg) < 1e-4) {
      this.processSolid(solid.child, parentMat, activeTag);
      return;
    }
    const pLen = Math.hypot(solid.pullDirection[0], solid.pullDirection[1], solid.pullDirection[2]) || 1;
    const px = solid.pullDirection[0] / pLen;
    const py = solid.pullDirection[1] / pLen;
    const pz = solid.pullDirection[2] / pLen;
    const tanA = Math.tan((solid.angleDeg * Math.PI) / 180);

    let minH = Infinity,
      cx = 0,
      cy = 0,
      cz = 0;
    const nVerts = childMesh.vertices.length / 3;
    for (let i = 0; i < nVerts; i++) {
      const x = childMesh.vertices[i * 3]!;
      const y = childMesh.vertices[i * 3 + 1]!;
      const z = childMesh.vertices[i * 3 + 2]!;
      cx += x;
      cy += y;
      cz += z;
      const h = x * px + y * py + z * pz;
      if (h < minH) minH = h;
    }
    if (nVerts > 0) {
      cx /= nVerts;
      cy /= nVerts;
      cz /= nVerts;
    }

    const verts = new Float32Array(childMesh.vertices.length);
    for (let i = 0; i < nVerts; i++) {
      const x = childMesh.vertices[i * 3]!;
      const y = childMesh.vertices[i * 3 + 1]!;
      const z = childMesh.vertices[i * 3 + 2]!;
      const h = x * px + y * py + z * pz - minH;
      const dx = x - cx;
      const dy = y - cy;
      const dz = z - cz;
      const dotP = dx * px + dy * py + dz * pz;
      const rx = dx - dotP * px;
      const ry = dy - dotP * py;
      const rz = dz - dotP * pz;
      const rLen = Math.hypot(rx, ry, rz) || 1;
      const shrink = Math.max(0.05, 1 - (h * tanA) / rLen);
      verts[i * 3] = cx + dotP * px + rx * shrink;
      verts[i * 3 + 1] = cy + dotP * py + ry * shrink;
      verts[i * 3 + 2] = cz + dotP * pz + rz * shrink;
    }
    const draftedMesh: ManifoldSurfaceMesh = {
      vertices: verts,
      indices: childMesh.indices,
      normals: childMesh.normals,
      faceTagIndices: childMesh.faceTagIndices,
      tags: childMesh.tags,
    };
    this.emitPolygons(this.meshToPolygons(draftedMesh, parentMat, activeTag));
  }

  private processSheetMetalFlangeSolid(
    solid: Extract<Solid, { kind: SolidKind.SheetMetalFlange }>,
    parentMat: Mat4,
    activeTag?: BoundaryPatchTag,
  ): void {
    const childMesh = ManifoldWorker.evaluateSolid(solid.child);
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (let i = 0; i + 2 < childMesh.vertices.length; i += 3) {
      const x = childMesh.vertices[i]!;
      const y = childMesh.vertices[i + 1]!;
      const z = childMesh.vertices[i + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);
    const t = Math.max(0.2, solid.thickness);
    const len = Math.max(1, solid.length);
    const flangeSolid: Solid =
      solid.side === "north" || solid.side === "south"
        ? {
            kind: SolidKind.Transform,
            name: `${solid.name}_xf`,
            matrix: translationMatrix([
              (minX + maxX) * 0.5,
              solid.side === "north" ? maxY - t * 0.5 : minY + t * 0.5,
              maxZ + len * 0.5,
            ]),
            child: { kind: SolidKind.Box, name: `${solid.name}_box`, width: w, height: t, depth: len },
          }
        : {
            kind: SolidKind.Transform,
            name: `${solid.name}_xf`,
            matrix: translationMatrix([
              solid.side === "east" ? maxX - t * 0.5 : minX + t * 0.5,
              (minY + maxY) * 0.5,
              maxZ + len * 0.5,
            ]),
            child: { kind: SolidKind.Box, name: `${solid.name}_box`, width: t, height: h, depth: len },
          };
    const leftPolys = this.meshToPolygons(childMesh, parentMat, activeTag);
    const rightPolys = this.meshToPolygons(ManifoldWorker.evaluateSolid(flangeSolid), parentMat, activeTag);
    this.emitPolygons(csgUnion(leftPolys, rightPolys));
  }

  private processBeveledSolid(
    child: Solid,
    amount: number,
    isChamfer: boolean,
    parentMat: Mat4,
    activeTag?: BoundaryPatchTag,
  ): void {
    let inner = child;
    let innerMat = parentMat;
    let innerTag = activeTag;
    while (inner.kind === SolidKind.Transform || inner.kind === SolidKind.TaggedPatch) {
      if (inner.sourceMetadata && !this.sourceMetadata) {
        this.sourceMetadata = inner.sourceMetadata;
      }
      if (inner.kind === SolidKind.Transform) {
        innerMat = mat4Multiply(innerMat, inner.matrix);
        inner = inner.child;
      } else {
        innerTag = inner.tag;
        inner = inner.child;
      }
    }
    if (inner.sourceMetadata && !this.sourceMetadata) {
      this.sourceMetadata = inner.sourceMetadata;
    }
    if (inner.kind === SolidKind.Box) {
      if (isChamfer) {
        this.emitChamferedBox(inner.width, inner.height, inner.depth, amount, innerMat, innerTag);
      } else {
        this.emitFilletedBox(inner.width, inner.height, inner.depth, amount, innerMat, innerTag);
      }
    } else if (inner.kind === SolidKind.Cylinder) {
      this.emitFilletedCylinder(
        inner.radiusBottom ?? inner.radius,
        inner.radiusTop ?? inner.radius,
        inner.height,
        inner.segments,
        amount,
        isChamfer,
        innerMat,
        innerTag,
      );
    } else if (inner.kind === SolidKind.Extrusion) {
      this.emitExtrusion(inner.polygon, inner.height, inner.twist, inner.scale, innerMat, innerTag, {
        amount,
        isChamfer,
      });
    } else if (inner.kind === SolidKind.Union) {
      this.processBeveledSolid(inner.left, amount, isChamfer, innerMat, innerTag);
      this.processBeveledSolid(inner.right, amount, isChamfer, innerMat, innerTag);
    } else {
      this.processSolid(child, parentMat, activeTag);
    }
  }

  /** Converts all accumulated triangles into convex {@link CsgPolygon} records for 3D BSP boolean clipping. */
  public toPolygons(): CsgPolygon[] {
    const polys: CsgPolygon[] = [];
    for (let i = 0; i < this.indices.length; i += 3) {
      const i0 = this.indices[i]! * 3;
      const i1 = this.indices[i + 1]! * 3;
      const i2 = this.indices[i + 2]! * 3;
      const tagIndex = this.faceTags[i / 3] ?? 0;

      const poly = createPolygon(
        [
          {
            pos: [this.vertices[i0]!, this.vertices[i0 + 1]!, this.vertices[i0 + 2]!],
            normal: [this.normals[i0]!, this.normals[i0 + 1]!, this.normals[i0 + 2]!],
          },
          {
            pos: [this.vertices[i1]!, this.vertices[i1 + 1]!, this.vertices[i1 + 2]!],
            normal: [this.normals[i1]!, this.normals[i1 + 1]!, this.normals[i1 + 2]!],
          },
          {
            pos: [this.vertices[i2]!, this.vertices[i2 + 1]!, this.vertices[i2 + 2]!],
            normal: [this.normals[i2]!, this.normals[i2 + 1]!, this.normals[i2 + 2]!],
          },
        ],
        tagIndex,
      );
      if (poly) polys.push(poly);
    }
    return polys;
  }

  /** Transforms a cached local {@link ManifoldSurfaceMesh} into world-space {@link CsgPolygon} records for boolean clipping. */
  public meshToPolygons(mesh: ManifoldSurfaceMesh, parentMat: Mat4, activeTag?: BoundaryPatchTag): CsgPolygon[] {
    const polys: CsgPolygon[] = [];
    const isIdentity = parentMat === IDENTITY;
    const det = isIdentity
      ? 1
      : parentMat[0] * (parentMat[5] * parentMat[10] - parentMat[6] * parentMat[9]) -
        parentMat[4] * (parentMat[1] * parentMat[10] - parentMat[2] * parentMat[9]) +
        parentMat[8] * (parentMat[1] * parentMat[6] - parentMat[2] * parentMat[5]);
    const flipWinding = det < 0;

    for (let i = 0; i < mesh.indices.length; i += 3) {
      const a = mesh.indices[i]! * 3;
      const b = (flipWinding ? mesh.indices[i + 2]! : mesh.indices[i + 1]!) * 3;
      const c = (flipWinding ? mesh.indices[i + 1]! : mesh.indices[i + 2]!) * 3;

      const rawTagId = mesh.faceTagIndices[i / 3] ?? 0;
      const tag = rawTagId > 0 ? mesh.tags[rawTagId - 1] : activeTag;
      const tagIndex = this.getTagIndex(tag);

      const posA: [number, number, number] = isIdentity
        ? [mesh.vertices[a]!, mesh.vertices[a + 1]!, mesh.vertices[a + 2]!]
        : this.transformPoint(parentMat, mesh.vertices[a]!, mesh.vertices[a + 1]!, mesh.vertices[a + 2]!);
      const posB: [number, number, number] = isIdentity
        ? [mesh.vertices[b]!, mesh.vertices[b + 1]!, mesh.vertices[b + 2]!]
        : this.transformPoint(parentMat, mesh.vertices[b]!, mesh.vertices[b + 1]!, mesh.vertices[b + 2]!);
      const posC: [number, number, number] = isIdentity
        ? [mesh.vertices[c]!, mesh.vertices[c + 1]!, mesh.vertices[c + 2]!]
        : this.transformPoint(parentMat, mesh.vertices[c]!, mesh.vertices[c + 1]!, mesh.vertices[c + 2]!);

      const normA: [number, number, number] = isIdentity
        ? [mesh.normals[a]!, mesh.normals[a + 1]!, mesh.normals[a + 2]!]
        : this.transformNormal(parentMat, mesh.normals[a]!, mesh.normals[a + 1]!, mesh.normals[a + 2]!);
      const normB: [number, number, number] = isIdentity
        ? [mesh.normals[b]!, mesh.normals[b + 1]!, mesh.normals[b + 2]!]
        : this.transformNormal(parentMat, mesh.normals[b]!, mesh.normals[b + 1]!, mesh.normals[b + 2]!);
      const normC: [number, number, number] = isIdentity
        ? [mesh.normals[c]!, mesh.normals[c + 1]!, mesh.normals[c + 2]!]
        : this.transformNormal(parentMat, mesh.normals[c]!, mesh.normals[c + 1]!, mesh.normals[c + 2]!);

      const poly = createPolygon(
        [
          { pos: posA, normal: normA },
          { pos: posB, normal: normB },
          { pos: posC, normal: normC },
        ],
        tagIndex,
      );
      if (poly) polys.push(poly);
    }
    return polys;
  }

  /** Fan-triangulates clipped {@link CsgPolygon} records back into the builder's vertex/index buffers. */
  public emitPolygons(polys: CsgPolygon[]): void {
    for (let i = 0; i < polys.length; i++) {
      const poly = polys[i]!;
      const verts = poly.vertices;
      for (let j = 1; j < verts.length - 1; j++) {
        const v0 = verts[0]!;
        const v1 = verts[j]!;
        const v2 = verts[j + 1]!;
        const baseIdx = this.vertices.length / 3;
        this.vertices.push(...v0.pos, ...v1.pos, ...v2.pos);
        this.normals.push(...v0.normal, ...v1.normal, ...v2.normal);
        this.indices.push(baseIdx, baseIdx + 1, baseIdx + 2);
        this.faceTags.push(poly.tagIndex);
      }
    }
  }

  /** Transforms a 3D point `(x, y, z)` by column-major 4x4 affine matrix `mat`. */
  private transformPoint(mat: Mat4, x: number, y: number, z: number): [number, number, number] {
    const tx = mat[0] * x + mat[4] * y + mat[8] * z + mat[12];
    const ty = mat[1] * x + mat[5] * y + mat[9] * z + mat[13];
    const tz = mat[2] * x + mat[6] * y + mat[10] * z + mat[14];
    return [tx, ty, tz];
  }

  /** Transforms and normalizes a 3D normal vector `(nx, ny, nz)` by the inverse-transpose of the 3x3 linear part of `mat`. */
  private transformNormal(mat: Mat4, nx: number, ny: number, nz: number): [number, number, number] {
    const m0 = mat[0],
      m1 = mat[1],
      m2 = mat[2];
    const m4 = mat[4],
      m5 = mat[5],
      m6 = mat[6];
    const m8 = mat[8],
      m9 = mat[9],
      m10 = mat[10];

    const c0 = m5 * m10 - m6 * m9;
    const c1 = m6 * m8 - m4 * m10;
    const c2 = m4 * m9 - m5 * m8;
    const c4 = m2 * m9 - m1 * m10;
    const c5 = m0 * m10 - m2 * m8;
    const c6 = m1 * m8 - m0 * m9;
    const c8 = m1 * m6 - m2 * m5;
    const c9 = m2 * m4 - m0 * m6;
    const c10 = m0 * m5 - m1 * m4;

    const det = m0 * c0 + m4 * c4 + m8 * c8;
    if (Math.abs(det) > 1e-12) {
      const s = det < 0 ? -1.0 : 1.0;
      const tx = s * (c0 * nx + c4 * ny + c8 * nz);
      const ty = s * (c1 * nx + c5 * ny + c9 * nz);
      const tz = s * (c2 * nx + c6 * ny + c10 * nz);
      const len = Math.hypot(tx, ty, tz) || 1.0;
      return [tx / len, ty / len, tz / len];
    }

    const tx = m0 * nx + m4 * ny + m8 * nz;
    const ty = m1 * nx + m5 * ny + m9 * nz;
    const tz = m2 * nx + m6 * ny + m10 * nz;
    const len = Math.hypot(tx, ty, tz) || 1.0;
    return [tx / len, ty / len, tz / len];
  }

  /** Appends a single triangle `(p0, p1, p2)` with outward `normal`, enforcing CCW winding. */
  private addTriangle(
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    normal: [number, number, number],
    tag?: BoundaryPatchTag,
  ): void {
    // Ensure triangle winding is counter-clockwise with respect to the outward normal
    const ux = p1[0] - p0[0],
      uy = p1[1] - p0[1],
      uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0],
      vy = p2[1] - p0[1],
      vz = p2[2] - p0[2];
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    const dot = cx * normal[0] + cy * normal[1] + cz * normal[2];

    const baseIdx = this.vertices.length / 3;
    if (dot < 0) {
      this.vertices.push(...p0, ...p2, ...p1);
    } else {
      this.vertices.push(...p0, ...p1, ...p2);
    }
    this.normals.push(...normal, ...normal, ...normal);
    this.indices.push(baseIdx, baseIdx + 1, baseIdx + 2);
    this.faceTags.push(this.getTagIndex(tag));
  }

  /** Tessellates an axis-aligned box of dimensions `(w, h, d)` into 12 triangles. */
  private emitBox(w: number, h: number, d: number, mat: Mat4, tag?: BoundaryPatchTag): void {
    const hw = w / 2;
    const hh = h / 2;
    const hd = d / 2;

    const faces: [Vec3, [Vec3, Vec3, Vec3, Vec3]][] = [
      [
        [0, 0, 1],
        [
          [-hw, -hh, hd],
          [hw, -hh, hd],
          [hw, hh, hd],
          [-hw, hh, hd],
        ],
      ], // +Z
      [
        [0, 0, -1],
        [
          [hw, -hh, -hd],
          [-hw, -hh, -hd],
          [-hw, hh, -hd],
          [hw, hh, -hd],
        ],
      ], // -Z
      [
        [1, 0, 0],
        [
          [hw, -hh, hd],
          [hw, -hh, -hd],
          [hw, hh, -hd],
          [hw, hh, hd],
        ],
      ], // +X
      [
        [-1, 0, 0],
        [
          [-hw, -hh, -hd],
          [-hw, -hh, hd],
          [-hw, hh, hd],
          [-hw, hh, -hd],
        ],
      ], // -X
      [
        [0, 1, 0],
        [
          [-hw, hh, hd],
          [hw, hh, hd],
          [hw, hh, -hd],
          [-hw, hh, -hd],
        ],
      ], // +Y
      [
        [0, -1, 0],
        [
          [-hw, -hh, -hd],
          [hw, -hh, -hd],
          [hw, -hh, hd],
          [-hw, -hh, hd],
        ],
      ], // -Y
    ];

    for (const [norm, [v0, v1, v2, v3]] of faces) {
      const tNorm = this.transformNormal(mat, norm[0], norm[1], norm[2]);
      const p0 = this.transformPoint(mat, v0[0], v0[1], v0[2]);
      const p1 = this.transformPoint(mat, v1[0], v1[1], v1[2]);
      const p2 = this.transformPoint(mat, v2[0], v2[1], v2[2]);
      const p3 = this.transformPoint(mat, v3[0], v3[1], v3[2]);

      this.addTriangle(p0, p1, p2, tNorm, tag);
      this.addTriangle(p0, p2, p3, tNorm, tag);
    }
  }

  /** Tessellates a box with beveled edges and corner facets of chamfer/fillet inset `dist`. */
  private emitChamferedBox(w: number, h: number, d: number, dist: number, mat: Mat4, tag?: BoundaryPatchTag): void {
    const hw = w / 2;
    const hh = h / 2;
    const hd = d / 2;
    const c = Math.min(dist, hw * 0.45, hh * 0.45, hd * 0.45);
    if (c <= 1e-6) {
      this.emitBox(w, h, d, mat, tag);
      return;
    }
    const x1 = hw - c,
      y1 = hh - c,
      z1 = hd - c;

    // Helper for quad emission
    const addQuad = (v0: Vec3, v1: Vec3, v2: Vec3, v3: Vec3, norm: Vec3) => {
      const tNorm = this.transformNormal(mat, norm[0], norm[1], norm[2]);
      const p0 = this.transformPoint(mat, v0[0], v0[1], v0[2]);
      const p1 = this.transformPoint(mat, v1[0], v1[1], v1[2]);
      const p2 = this.transformPoint(mat, v2[0], v2[1], v2[2]);
      const p3 = this.transformPoint(mat, v3[0], v3[1], v3[2]);
      this.addTriangle(p0, p1, p2, tNorm, tag);
      this.addTriangle(p0, p2, p3, tNorm, tag);
    };

    // 1. 6 Center planar faces (quads)
    addQuad([-x1, -y1, hd], [x1, -y1, hd], [x1, y1, hd], [-x1, y1, hd], [0, 0, 1]);
    addQuad([x1, -y1, -hd], [-x1, -y1, -hd], [-x1, y1, -hd], [x1, y1, -hd], [0, 0, -1]);
    addQuad([hw, -y1, z1], [hw, -y1, -z1], [hw, y1, -z1], [hw, y1, z1], [1, 0, 0]);
    addQuad([-hw, -y1, -z1], [-hw, -y1, z1], [-hw, y1, z1], [-hw, y1, -z1], [-1, 0, 0]);
    addQuad([-x1, hh, z1], [x1, hh, z1], [x1, hh, -z1], [-x1, hh, -z1], [0, 1, 0]);
    addQuad([-x1, -hh, -z1], [x1, -hh, -z1], [x1, -hh, z1], [-x1, -hh, z1], [0, -1, 0]);

    // 2. 12 Beveled Edge Quads
    const invSqrt2 = 1.0 / Math.SQRT2;
    // Edges parallel to Z (4)
    addQuad([x1, hh, z1], [hw, y1, z1], [hw, y1, -z1], [x1, hh, -z1], [invSqrt2, invSqrt2, 0]);
    addQuad([-hw, y1, z1], [-x1, hh, z1], [-x1, hh, -z1], [-hw, y1, -z1], [-invSqrt2, invSqrt2, 0]);
    addQuad([-x1, -hh, z1], [-hw, -y1, z1], [-hw, -y1, -z1], [-x1, -hh, -z1], [-invSqrt2, -invSqrt2, 0]);
    addQuad([hw, -y1, z1], [x1, -hh, z1], [x1, -hh, -z1], [hw, -y1, -z1], [invSqrt2, -invSqrt2, 0]);

    // Edges parallel to X (4)
    addQuad([x1, hh, z1], [-x1, hh, z1], [-x1, y1, hd], [x1, y1, hd], [0, invSqrt2, invSqrt2]);
    addQuad([-x1, hh, -z1], [x1, hh, -z1], [x1, y1, -hd], [-x1, y1, -hd], [0, invSqrt2, -invSqrt2]);
    addQuad([-x1, -hh, z1], [x1, -hh, z1], [x1, -y1, hd], [-x1, -y1, hd], [0, -invSqrt2, invSqrt2]);
    addQuad([x1, -hh, -z1], [-x1, -hh, -z1], [-x1, -y1, -hd], [x1, -y1, -hd], [0, -invSqrt2, -invSqrt2]);

    // Edges parallel to Y (4)
    addQuad([hw, y1, z1], [x1, y1, hd], [x1, -y1, hd], [hw, -y1, z1], [invSqrt2, 0, invSqrt2]);
    addQuad([x1, y1, -hd], [hw, y1, -z1], [hw, -y1, -z1], [x1, -y1, -hd], [invSqrt2, 0, -invSqrt2]);
    addQuad([-x1, y1, hd], [-hw, y1, z1], [-hw, -y1, z1], [-x1, -y1, hd], [-invSqrt2, 0, invSqrt2]);
    addQuad([-hw, y1, -z1], [-x1, y1, -hd], [-x1, -y1, -hd], [-hw, -y1, -z1], [-invSqrt2, 0, -invSqrt2]);

    // 3. 8 Corner Triangles
    const invSqrt3 = 1.0 / Math.sqrt(3);
    const signs: readonly (readonly [number, number, number])[] = [
      [1, 1, 1],
      [-1, 1, 1],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, -1],
      [-1, 1, -1],
      [-1, -1, -1],
      [1, -1, -1],
    ];

    for (const [sx, sy, sz] of signs) {
      const pA: Vec3 = [sx * hw, sy * y1, sz * z1];
      const pB: Vec3 = [sx * x1, sy * hh, sz * z1];
      const pC: Vec3 = [sx * x1, sy * y1, sz * hd];
      const norm: Vec3 = [sx * invSqrt3, sy * invSqrt3, sz * invSqrt3];
      const tNorm = this.transformNormal(mat, norm[0], norm[1], norm[2]);
      const tpA = this.transformPoint(mat, pA[0], pA[1], pA[2]);
      const tpB = this.transformPoint(mat, pB[0], pB[1], pB[2]);
      const tpC = this.transformPoint(mat, pC[0], pC[1], pC[2]);
      if (sx * sy * sz > 0) {
        this.addTriangle(tpA, tpB, tpC, tNorm, tag);
      } else {
        this.addTriangle(tpA, tpC, tpB, tNorm, tag);
      }
    }
  }

  /** Tessellates a box with multi-segment quarter-cylinder rounded edges and spherical octant corners of radius `r`. */
  private emitFilletedBox(w: number, h: number, d: number, r: number, mat: Mat4, tag?: BoundaryPatchTag): void {
    const hw = w / 2;
    const hh = h / 2;
    const hd = d / 2;
    const c = Math.min(r, hw * 0.45, hh * 0.45, hd * 0.45);
    if (c <= 1e-6) {
      this.emitBox(w, h, d, mat, tag);
      return;
    }
    const x1 = hw - c;
    const y1 = hh - c;
    const z1 = hd - c;
    const arcSegs = 8;

    const addQuad = (v0: Vec3, v1: Vec3, v2: Vec3, v3: Vec3, norm: Vec3) => {
      const tNorm = this.transformNormal(mat, norm[0], norm[1], norm[2]);
      const p0 = this.transformPoint(mat, v0[0], v0[1], v0[2]);
      const p1 = this.transformPoint(mat, v1[0], v1[1], v1[2]);
      const p2 = this.transformPoint(mat, v2[0], v2[1], v2[2]);
      const p3 = this.transformPoint(mat, v3[0], v3[1], v3[2]);
      this.addTriangle(p0, p1, p2, tNorm, tag);
      this.addTriangle(p0, p2, p3, tNorm, tag);
    };

    // 1. 6 Center planar faces
    addQuad([-x1, -y1, hd], [x1, -y1, hd], [x1, y1, hd], [-x1, y1, hd], [0, 0, 1]);
    addQuad([x1, -y1, -hd], [-x1, -y1, -hd], [-x1, y1, -hd], [x1, y1, -hd], [0, 0, -1]);
    addQuad([hw, -y1, z1], [hw, -y1, -z1], [hw, y1, -z1], [hw, y1, z1], [1, 0, 0]);
    addQuad([-hw, -y1, -z1], [-hw, -y1, z1], [-hw, y1, z1], [-hw, y1, -z1], [-1, 0, 0]);
    addQuad([-x1, hh, z1], [x1, hh, z1], [x1, hh, -z1], [-x1, hh, -z1], [0, 1, 0]);
    addQuad([-x1, -hh, -z1], [x1, -hh, -z1], [x1, -hh, z1], [-x1, -hh, z1], [0, -1, 0]);

    // 2. 12 Quarter-cylinder rounded edges
    const signPairs: readonly (readonly [number, number])[] = [
      [1, 1],
      [-1, 1],
      [-1, -1],
      [1, -1],
    ];
    for (const [s1, s2] of signPairs) {
      for (let i = 0; i < arcSegs; i++) {
        const a0 = (i / arcSegs) * (Math.PI / 2);
        const a1 = ((i + 1) / arcSegs) * (Math.PI / 2);
        const am = 0.5 * (a0 + a1);
        const c0 = Math.cos(a0),
          sn0 = Math.sin(a0);
        const c1 = Math.cos(a1),
          sn1 = Math.sin(a1);
        const cm = Math.cos(am),
          snm = Math.sin(am);

        // Z-parallel edges (varying in X, Y)
        addQuad(
          [s1 * (x1 + c * c0), s2 * (y1 + c * sn0), z1],
          [s1 * (x1 + c * c1), s2 * (y1 + c * sn1), z1],
          [s1 * (x1 + c * c1), s2 * (y1 + c * sn1), -z1],
          [s1 * (x1 + c * c0), s2 * (y1 + c * sn0), -z1],
          [s1 * cm, s2 * snm, 0],
        );

        // X-parallel edges (varying in Y, Z)
        addQuad(
          [x1, s1 * (y1 + c * c0), s2 * (z1 + c * sn0)],
          [-x1, s1 * (y1 + c * c0), s2 * (z1 + c * sn0)],
          [-x1, s1 * (y1 + c * c1), s2 * (z1 + c * sn1)],
          [x1, s1 * (y1 + c * c1), s2 * (z1 + c * sn1)],
          [0, s1 * cm, s2 * snm],
        );

        // Y-parallel edges (varying in Z, X)
        addQuad(
          [s2 * (x1 + c * sn0), y1, s1 * (z1 + c * c0)],
          [s2 * (x1 + c * sn1), y1, s1 * (z1 + c * c1)],
          [s2 * (x1 + c * sn1), -y1, s1 * (z1 + c * c1)],
          [s2 * (x1 + c * sn0), -y1, s1 * (z1 + c * c0)],
          [s2 * snm, 0, s1 * cm],
        );
      }
    }

    // 3. 8 Spherical octant corner patches
    const cornerSigns: readonly (readonly [number, number, number])[] = [
      [1, 1, 1],
      [-1, 1, 1],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, -1],
      [-1, 1, -1],
      [-1, -1, -1],
      [1, -1, -1],
    ];
    for (const [sx, sy, sz] of cornerSigns) {
      for (let iy = 0; iy < arcSegs; iy++) {
        const phi0 = (iy / arcSegs) * (Math.PI / 2);
        const phi1 = ((iy + 1) / arcSegs) * (Math.PI / 2);
        for (let ix = 0; ix < arcSegs; ix++) {
          const th0 = (ix / arcSegs) * (Math.PI / 2);
          const th1 = ((ix + 1) / arcSegs) * (Math.PI / 2);
          const sph = (phi: number, th: number): [Vec3, Vec3] => {
            const nx = sx * Math.sin(phi) * Math.cos(th);
            const ny = sy * Math.cos(phi);
            const nz = sz * Math.sin(phi) * Math.sin(th);
            return [
              [sx * x1 + c * nx, sy * y1 + c * ny, sz * z1 + c * nz],
              [nx, ny, nz],
            ];
          };
          const [v00, n00] = sph(phi0, th0);
          const [v10] = sph(phi0, th1);
          const [v01] = sph(phi1, th0);
          const [v11, n11] = sph(phi1, th1);
          const tNorm = this.transformNormal(
            mat,
            0.5 * (n00[0] + n11[0]),
            0.5 * (n00[1] + n11[1]),
            0.5 * (n00[2] + n11[2]),
          );
          const p00 = this.transformPoint(mat, v00[0], v00[1], v00[2]);
          const p10 = this.transformPoint(mat, v10[0], v10[1], v10[2]);
          const p01 = this.transformPoint(mat, v01[0], v01[1], v01[2]);
          const p11 = this.transformPoint(mat, v11[0], v11[1], v11[2]);
          if (iy > 0) {
            this.addTriangle(p00, p01, p10, tNorm, tag);
          }
          this.addTriangle(p10, p01, p11, tNorm, tag);
        }
      }
    }
  }

  /** Tessellates a cylinder with beveled or filleted top and bottom rim edges. */
  private emitFilletedCylinder(
    radiusBottom: number,
    radiusTop: number,
    height: number,
    segments: number,
    inset: number,
    isChamfer: boolean,
    mat: Mat4,
    tag?: BoundaryPatchTag,
  ): void {
    const hh = height / 2;
    const c = Math.min(inset, radiusBottom * 0.4, radiusTop * 0.4, hh * 0.4);
    if (c <= 1e-6) {
      this.emitCylinder(radiusBottom, radiusTop, height, segments, mat, tag);
      return;
    }
    const segs = Math.max(8, segments);
    const rimSteps = isChamfer ? 1 : 8;

    // Build profile (r, z) along canonical +Z axis from bottom cap rim (-hh) to top cap rim (+hh)
    const profile: [number, number][] = [];
    for (let s = 0; s <= rimSteps; s++) {
      const t = s / rimSteps;
      if (isChamfer) {
        profile.push([radiusBottom - c * (1 - t), -hh + c * t]);
      } else {
        const ang = (t * Math.PI) / 2;
        profile.push([radiusBottom - c + c * Math.sin(ang), -hh + c - c * Math.cos(ang)]);
      }
    }
    for (let s = 0; s <= rimSteps; s++) {
      const t = s / rimSteps;
      if (isChamfer) {
        profile.push([radiusTop - c * t, hh - c * (1 - t)]);
      } else {
        const ang = (t * Math.PI) / 2;
        profile.push([radiusTop - c + c * Math.cos(ang), hh - c + c * Math.sin(ang)]);
      }
    }

    for (let p = 0; p < profile.length - 1; p++) {
      const [r0, z0] = profile[p]!;
      const [r1, z1] = profile[p + 1]!;
      const dz = z1 - z0;
      const dr = r0 - r1;
      const len = Math.hypot(dr, dz) || 1.0;
      const cosS = dz / len;
      const sinS = dr / len;
      for (let i = 0; i < segs; i++) {
        const th0 = (i / segs) * 2 * Math.PI;
        const th1 = ((i + 1) / segs) * 2 * Math.PI;
        const p0 = this.transformPoint(mat, r0 * Math.cos(th0), r0 * Math.sin(th0), z0);
        const p1 = this.transformPoint(mat, r0 * Math.cos(th1), r0 * Math.sin(th1), z0);
        const p2 = this.transformPoint(mat, r1 * Math.cos(th1), r1 * Math.sin(th1), z1);
        const p3 = this.transformPoint(mat, r1 * Math.cos(th0), r1 * Math.sin(th0), z1);
        const mid = 0.5 * (th0 + th1);
        const norm = this.transformNormal(mat, Math.cos(mid) * cosS, Math.sin(mid) * cosS, sinS);
        this.addTriangle(p0, p1, p2, norm, tag);
        this.addTriangle(p0, p2, p3, norm, tag);
      }
    }

    const rTopInner = Math.max(1e-6, radiusTop - c);
    const topNorm = this.transformNormal(mat, 0, 0, 1);
    const topCenter = this.transformPoint(mat, 0, 0, hh);
    for (let i = 0; i < segs; i++) {
      const th0 = (i / segs) * 2 * Math.PI;
      const th1 = ((i + 1) / segs) * 2 * Math.PI;
      const p0 = this.transformPoint(mat, rTopInner * Math.cos(th0), rTopInner * Math.sin(th0), hh);
      const p1 = this.transformPoint(mat, rTopInner * Math.cos(th1), rTopInner * Math.sin(th1), hh);
      this.addTriangle(topCenter, p0, p1, topNorm, tag);
    }

    const rBotInner = Math.max(1e-6, radiusBottom - c);
    const botNorm = this.transformNormal(mat, 0, 0, -1);
    const botCenter = this.transformPoint(mat, 0, 0, -hh);
    for (let i = 0; i < segs; i++) {
      const th0 = (i / segs) * 2 * Math.PI;
      const th1 = ((i + 1) / segs) * 2 * Math.PI;
      const p0 = this.transformPoint(mat, rBotInner * Math.cos(th0), rBotInner * Math.sin(th0), -hh);
      const p1 = this.transformPoint(mat, rBotInner * Math.cos(th1), rBotInner * Math.sin(th1), -hh);
      this.addTriangle(botCenter, p1, p0, botNorm, tag);
    }
  }

  /** Tessellates a cylinder, cone, or frustum along the canonical +Z axis with `segments` radial subdivisions. */
  private emitCylinder(
    radiusBottom: number,
    radiusTop: number,
    height: number,
    segments: number,
    mat: Mat4,
    tag?: BoundaryPatchTag,
  ): void {
    const hh = height / 2;
    const segs = Math.max(8, segments);
    const dr = radiusBottom - radiusTop;
    const slantLen = Math.hypot(dr, height) || 1.0;
    const cosSlope = height / slantLen;
    const sinSlope = dr / slantLen;

    // Barrel / frustum wall
    for (let i = 0; i < segs; i++) {
      const theta0 = (i / segs) * 2 * Math.PI;
      const theta1 = ((i + 1) / segs) * 2 * Math.PI;

      const c0 = Math.cos(theta0);
      const s0 = Math.sin(theta0);
      const c1 = Math.cos(theta1);
      const s1 = Math.sin(theta1);

      const p0 = this.transformPoint(mat, radiusBottom * c0, radiusBottom * s0, -hh);
      const p1 = this.transformPoint(mat, radiusBottom * c1, radiusBottom * s1, -hh);
      const p2 = this.transformPoint(mat, radiusTop * c1, radiusTop * s1, hh);
      const p3 = this.transformPoint(mat, radiusTop * c0, radiusTop * s0, hh);

      const midTheta = (theta0 + theta1) / 2;
      const tNorm = this.transformNormal(mat, Math.cos(midTheta) * cosSlope, Math.sin(midTheta) * cosSlope, sinSlope);

      if (radiusBottom > 1e-9) {
        this.addTriangle(p0, p1, p2, tNorm, tag);
      }
      if (radiusTop > 1e-9) {
        this.addTriangle(p0, p2, p3, tNorm, tag);
      }
    }

    // Top cap (+Z)
    if (radiusTop > 1e-9) {
      const topNorm = this.transformNormal(mat, 0, 0, 1);
      const topCenter = this.transformPoint(mat, 0, 0, hh);
      for (let i = 0; i < segs; i++) {
        const theta0 = (i / segs) * 2 * Math.PI;
        const theta1 = ((i + 1) / segs) * 2 * Math.PI;
        const p0 = this.transformPoint(mat, radiusTop * Math.cos(theta0), radiusTop * Math.sin(theta0), hh);
        const p1 = this.transformPoint(mat, radiusTop * Math.cos(theta1), radiusTop * Math.sin(theta1), hh);
        this.addTriangle(topCenter, p0, p1, topNorm, tag);
      }
    }

    // Bottom cap (-Z)
    if (radiusBottom > 1e-9) {
      const botNorm = this.transformNormal(mat, 0, 0, -1);
      const botCenter = this.transformPoint(mat, 0, 0, -hh);
      for (let i = 0; i < segs; i++) {
        const theta0 = (i / segs) * 2 * Math.PI;
        const theta1 = ((i + 1) / segs) * 2 * Math.PI;
        const p0 = this.transformPoint(mat, radiusBottom * Math.cos(theta0), radiusBottom * Math.sin(theta0), -hh);
        const p1 = this.transformPoint(mat, radiusBottom * Math.cos(theta1), radiusBottom * Math.sin(theta1), -hh);
        this.addTriangle(botCenter, p1, p0, botNorm, tag);
      }
    }
  }

  /** Tessellates an arbitrary polyhedron defined by 3D `points` and polygonal `faces`. */
  private emitPolyhedron(
    points: readonly Vec3[],
    faces: readonly (readonly number[])[],
    mat: Mat4,
    tag?: BoundaryPatchTag,
  ): void {
    if (points.length < 3 || faces.length === 0) return;

    interface PolyTri {
      p0: [number, number, number];
      p1: [number, number, number];
      p2: [number, number, number];
      normal: [number, number, number];
    }

    const tris: PolyTri[] = [];
    let signedVol6 = 0;

    for (const face of faces) {
      if (face.length < 3) continue;
      const facePts: [number, number, number][] = [];
      let valid = true;
      for (const idx of face) {
        const pt = points[idx];
        if (!pt) {
          valid = false;
          break;
        }
        facePts.push(this.transformPoint(mat, pt[0], pt[1], pt[2]));
      }
      if (!valid || facePts.length < 3) continue;

      // Newell's method computes exact oriented face normal even for concave polygonal faces
      let nx = 0;
      let ny = 0;
      let nz = 0;
      for (let i = 0; i < facePts.length; i++) {
        const cur = facePts[i]!;
        const nxt = facePts[(i + 1) % facePts.length]!;
        nx += (cur[1] - nxt[1]) * (cur[2] + nxt[2]);
        ny += (cur[2] - nxt[2]) * (cur[0] + nxt[0]);
        nz += (cur[0] - nxt[0]) * (cur[1] + nxt[1]);
      }
      const len = Math.hypot(nx, ny, nz);
      if (len < 1e-12) continue;
      nx /= len;
      ny /= len;
      nz /= len;
      const norm: [number, number, number] = [nx, ny, nz];

      if (facePts.length === 3) {
        const p0 = facePts[0]!;
        const p1 = facePts[1]!;
        const p2 = facePts[2]!;
        signedVol6 +=
          p0[0] * (p1[1] * p2[2] - p1[2] * p2[1]) +
          p0[1] * (p1[2] * p2[0] - p1[0] * p2[2]) +
          p0[2] * (p1[0] * p2[1] - p1[1] * p2[0]);
        tris.push({ p0, p1, p2, normal: norm });
        continue;
      }

      // Project n-gon onto face plane (uAxis x vAxis = norm) and ear-clip so concave faces triangulate cleanly
      const ref: [number, number, number] = Math.abs(nx) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      let ux = ref[1] * nz - ref[2] * ny;
      let uy = ref[2] * nx - ref[0] * nz;
      let uz = ref[0] * ny - ref[1] * nx;
      const uLen = Math.hypot(ux, uy, uz) || 1.0;
      ux /= uLen;
      uy /= uLen;
      uz /= uLen;
      const vx = ny * uz - nz * uy;
      const vy = nz * ux - nx * uz;
      const vz = nx * uy - ny * ux;

      const origin = facePts[0]!;
      const pts2d: [number, number][] = facePts.map((p) => {
        const dx = p[0] - origin[0];
        const dy = p[1] - origin[1];
        const dz = p[2] - origin[2];
        return [dx * ux + dy * uy + dz * uz, dx * vx + dy * vy + dz * vz];
      });

      const remaining = Array.from({ length: facePts.length }, (_, i) => i);
      const triIndices: [number, number, number][] = [];
      let maxIters = remaining.length * remaining.length;

      const isFaceEar = (prev: number, curr: number, next: number, idxs: number[]): boolean => {
        const a = pts2d[prev]!;
        const b = pts2d[curr]!;
        const c = pts2d[next]!;
        const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (cross <= 1e-9) return false;
        for (const idx of idxs) {
          if (idx === prev || idx === curr || idx === next) continue;
          const p = pts2d[idx]!;
          const c0 = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
          const c1 = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
          const c2 = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
          if (c0 >= -1e-9 && c1 >= -1e-9 && c2 >= -1e-9) {
            return false;
          }
        }
        return true;
      };

      while (remaining.length > 3 && maxIters-- > 0) {
        let earFound = false;
        const rLen = remaining.length;
        for (let i = 0; i < rLen; i++) {
          const prev = remaining[(i - 1 + rLen) % rLen]!;
          const curr = remaining[i]!;
          const next = remaining[(i + 1) % rLen]!;
          if (isFaceEar(prev, curr, next, remaining)) {
            triIndices.push([prev, curr, next]);
            remaining.splice(i, 1);
            earFound = true;
            break;
          }
        }
        if (!earFound) break;
      }
      if (remaining.length >= 3) {
        for (let i = 1; i < remaining.length - 1; i++) {
          triIndices.push([remaining[0]!, remaining[i]!, remaining[i + 1]!]);
        }
      }

      for (const [i0, i1, i2] of triIndices) {
        const p0 = facePts[i0]!;
        const pa = facePts[i1]!;
        const pb = facePts[i2]!;
        signedVol6 +=
          p0[0] * (pa[1] * pb[2] - pa[2] * pb[1]) +
          p0[1] * (pa[2] * pb[0] - pa[0] * pb[2]) +
          p0[2] * (pa[0] * pb[1] - pa[1] * pb[0]);
        tris.push({ p0, p1: pa, p2: pb, normal: norm });
      }
    }

    // Globally flip winding & normals only when total signed volume is negative (preserves concave notch walls)
    const flip = signedVol6 < 0;
    for (const tri of tris) {
      if (flip) {
        this.addTriangle(tri.p0, tri.p2, tri.p1, [-tri.normal[0], -tri.normal[1], -tri.normal[2]], tag);
      } else {
        this.addTriangle(tri.p0, tri.p1, tri.p2, tri.normal, tag);
      }
    }
  }

  /** Computes the transformed outward unit facet normal for local CCW triangle `(a, b, c)`. */
  private computeFacetNormal(mat: Mat4, a: Vec3, b: Vec3, c: Vec3): [number, number, number] {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    let len = Math.hypot(nx, ny, nz);
    if (len <= 1e-12) {
      nx = a[0] + b[0] + c[0];
      ny = a[1] + b[1] + c[1];
      nz = a[2] + b[2] + c[2];
      len = Math.hypot(nx, ny, nz) || 1.0;
    }
    return this.transformNormal(mat, nx / len, ny / len, nz / len);
  }

  /** Tessellates a UV sphere of `radius` with `wSegs` longitude and `hSegs` latitude subdivisions. */
  private emitSphere(radius: number, wSegs: number, hSegs: number, mat: Mat4, tag?: BoundaryPatchTag): void {
    if (radius <= 0) return;
    const widthSegments = Math.max(48, wSegs);
    const heightSegments = Math.max(24, hSegs);

    for (let y = 0; y < heightSegments; y++) {
      const v0 = y / heightSegments;
      const v1 = (y + 1) / heightSegments;
      const phi0 = v0 * Math.PI;
      const phi1 = v1 * Math.PI;

      for (let x = 0; x < widthSegments; x++) {
        const u0 = x / widthSegments;
        const u1 = (x + 1) / widthSegments;
        const theta0 = u0 * 2 * Math.PI;
        const theta1 = u1 * 2 * Math.PI;

        const p00 = this.spherePoint(radius, phi0, theta0);
        const p10 = this.spherePoint(radius, phi0, theta1);
        const p01 = this.spherePoint(radius, phi1, theta0);
        const p11 = this.spherePoint(radius, phi1, theta1);

        const tp00 = this.transformPoint(mat, p00[0], p00[1], p00[2]);
        const tp10 = this.transformPoint(mat, p10[0], p10[1], p10[2]);
        const tp01 = this.transformPoint(mat, p01[0], p01[1], p01[2]);
        const tp11 = this.transformPoint(mat, p11[0], p11[1], p11[2]);

        if (y !== 0) {
          const n1 = this.computeFacetNormal(mat, p00, p10, p01);
          this.addTriangle(tp00, tp10, tp01, n1, tag);
        }
        if (y !== heightSegments - 1) {
          const n2 = this.computeFacetNormal(mat, p10, p11, p01);
          this.addTriangle(tp10, tp11, tp01, n2, tag);
        }
      }
    }
  }

  /** Evaluates spherical coordinates `(r, phi, theta)` to Cartesian `[x, y, z]`. */
  private spherePoint(r: number, phi: number, theta: number): [number, number, number] {
    const sinPhi = Math.sin(phi);
    return [r * sinPhi * Math.cos(theta), r * Math.cos(phi), r * sinPhi * Math.sin(theta)];
  }

  /** Tessellates a torus of major radius `R` and minor radius `r`. */
  private emitTorus(
    R: number,
    r: number,
    majorSegs: number,
    minorSegs: number,
    mat: Mat4,
    tag?: BoundaryPatchTag,
  ): void {
    const maj = Math.max(12, majorSegs);
    const min = Math.max(6, minorSegs);

    for (let j = 0; j < maj; j++) {
      const u0 = (j / maj) * 2 * Math.PI;
      const u1 = ((j + 1) / maj) * 2 * Math.PI;

      for (let i = 0; i < min; i++) {
        const v0 = (i / min) * 2 * Math.PI;
        const v1 = ((i + 1) / min) * 2 * Math.PI;

        const p00 = this.torusPoint(R, r, u0, v0);
        const p10 = this.torusPoint(R, r, u1, v0);
        const p01 = this.torusPoint(R, r, u0, v1);
        const p11 = this.torusPoint(R, r, u1, v1);

        const tp00 = this.transformPoint(mat, p00[0], p00[1], p00[2]);
        const tp10 = this.transformPoint(mat, p10[0], p10[1], p10[2]);
        const tp01 = this.transformPoint(mat, p01[0], p01[1], p01[2]);
        const tp11 = this.transformPoint(mat, p11[0], p11[1], p11[2]);

        const n = this.transformNormal(mat, Math.cos(u0) * Math.cos(v0), Math.sin(u0) * Math.cos(v0), Math.sin(v0));

        this.addTriangle(tp00, tp10, tp01, n, tag);
        this.addTriangle(tp10, tp11, tp01, n, tag);
      }
    }
  }

  /** Evaluates toroidal angles `(u, v)` with radii `(R, r)` in the canonical XY plane (`+Z` axis). */
  private torusPoint(R: number, r: number, u: number, v: number): [number, number, number] {
    const x = (R + r * Math.cos(v)) * Math.cos(u);
    const y = (R + r * Math.cos(v)) * Math.sin(u);
    const z = r * Math.sin(v);
    return [x, y, z];
  }

  /** Tessellates a 2D polygon extrusion using ear-clipping for the end caps and quad strips for the walls. */
  private emitExtrusion(
    polygon: readonly [number, number][],
    height: number,
    twist: number | undefined,
    scale: number | undefined,
    mat: Mat4,
    tag?: BoundaryPatchTag,
    bevel?: { amount: number; isChamfer: boolean },
  ): void {
    const N = polygon.length;
    if (N < 3) return;

    // 1. Determine orientation via signed area
    let signedArea = 0;
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      signedArea += polygon[i]![0] * polygon[j]![1] - polygon[j]![0] * polygon[i]![1];
    }
    signedArea *= 0.5;

    // Ensure CCW orientation
    const pts: [number, number][] = [];
    if (signedArea < 0) {
      for (let i = N - 1; i >= 0; i--) pts.push([polygon[i]![0], polygon[i]![1]]);
    } else {
      for (let i = 0; i < N; i++) pts.push([polygon[i]![0], polygon[i]![1]]);
    }

    // 2. Triangulate planar polygon using ear-clipping algorithm
    const triangles: [number, number, number][] = [];
    const indices = Array.from({ length: N }, (_, i) => i);

    const isEar = (prev: number, curr: number, next: number, poly: [number, number][], idxs: number[]): boolean => {
      const a = poly[prev]!;
      const b = poly[curr]!;
      const c = poly[next]!;

      // Must be convex corner (cross product > 0 for CCW)
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (cross <= 1e-9) return false;

      // Check that no other vertex in remaining polygon lies inside triangle (a, b, c)
      for (const idx of idxs) {
        if (idx === prev || idx === curr || idx === next) continue;
        const p = poly[idx]!;
        const c0 = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
        const c1 = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
        const c2 = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
        if (c0 >= -1e-9 && c1 >= -1e-9 && c2 >= -1e-9) {
          return false;
        }
      }
      return true;
    };

    const remaining = indices.slice();
    let maxIters = remaining.length * remaining.length;
    while (remaining.length > 3 && maxIters-- > 0) {
      let earFound = false;
      const len = remaining.length;
      for (let i = 0; i < len; i++) {
        const prev = remaining[(i - 1 + len) % len]!;
        const curr = remaining[i]!;
        const next = remaining[(i + 1) % len]!;

        if (isEar(prev, curr, next, pts, remaining)) {
          triangles.push([prev, curr, next]);
          remaining.splice(i, 1);
          earFound = true;
          break;
        }
      }
      if (!earFound) {
        break;
      }
    }
    if (remaining.length >= 3) {
      for (let i = 1; i < remaining.length - 1; i++) {
        triangles.push([remaining[0]!, remaining[i]!, remaining[i + 1]!]);
      }
    }

    // 3. Compute top cap transformation (twist and scale) & optional bevel rings
    const rad = twist ? (twist * Math.PI) / 180.0 : 0;
    const scl = scale !== undefined ? scale : 1.0;
    const zSign = height < 0 ? -1 : 1;

    let cx = 0;
    let cy = 0;
    for (const [px, py] of pts) {
      cx += px;
      cy += py;
    }
    cx /= N;
    cy /= N;
    let minRadius = Infinity;
    for (const [px, py] of pts) {
      const dist = Math.hypot(px - cx, py - cy);
      if (dist > 1e-6 && dist < minRadius) minRadius = dist;
    }
    const maxBevel = Math.min(Math.abs(height) * 0.25, (Number.isFinite(minRadius) ? minRadius : 1) * 0.35);
    const effBevel = bevel && bevel.amount > 1e-6 ? Math.min(bevel.amount, maxBevel) : 0;

    const ringSpecs: Array<{ zFrac: number; inset: number }> = [];
    if (effBevel > 1e-6 && Math.abs(height) > 1e-6) {
      const zFrac = effBevel / Math.abs(height);
      if (bevel!.isChamfer) {
        ringSpecs.push(
          { zFrac: 0, inset: effBevel },
          { zFrac, inset: 0 },
          { zFrac: 1 - zFrac, inset: 0 },
          { zFrac: 1, inset: effBevel },
        );
      } else {
        const steps = 3;
        for (let s = 0; s <= steps; s++) {
          const theta = (s / steps) * (Math.PI / 2);
          ringSpecs.push({
            zFrac: zFrac * (1 - Math.cos(theta)),
            inset: effBevel * (1 - Math.sin(theta)),
          });
        }
        for (let s = 0; s <= steps; s++) {
          const theta = (s / steps) * (Math.PI / 2);
          ringSpecs.push({
            zFrac: 1 - zFrac * (1 - Math.sin(theta)),
            inset: effBevel * (1 - Math.cos(theta)),
          });
        }
      }
    } else {
      ringSpecs.push({ zFrac: 0, inset: 0 }, { zFrac: 1, inset: 0 });
    }

    const rings: [number, number, number][][] = ringSpecs.map(({ zFrac, inset }) => {
      const z = zFrac * height;
      const tRad = zFrac * rad;
      const tc = twist ? Math.cos(tRad) : 1;
      const ts = twist ? Math.sin(tRad) : 0;
      const curScale = 1 + (scl - 1) * zFrac;
      const ring: [number, number, number][] = [];
      for (let i = 0; i < N; i++) {
        const [ox, oy] = pts[i]!;
        const dx = ox - cx;
        const dy = oy - cy;
        const dLen = Math.hypot(dx, dy);
        const radialShrink = dLen > 1e-6 ? Math.max(0.1, (dLen - inset) / dLen) : 1;
        const bx = cx + dx * radialShrink;
        const by = cy + dy * radialShrink;
        const tx = (bx * tc - by * ts) * curScale;
        const ty = (bx * ts + by * tc) * curScale;
        ring.push([tx, ty, z]);
      }
      return ring;
    });

    const botPts = rings[0]!;
    const topPts = rings[rings.length - 1]!;

    // 4. Emit bottom cap
    const botNorm = this.transformNormal(mat, 0, 0, -zSign);
    for (const [i0, i1, i2] of triangles) {
      const p0 = this.transformPoint(mat, botPts[i0]![0], botPts[i0]![1], botPts[i0]![2]);
      const p1 = this.transformPoint(mat, botPts[i1]![0], botPts[i1]![1], botPts[i1]![2]);
      const p2 = this.transformPoint(mat, botPts[i2]![0], botPts[i2]![1], botPts[i2]![2]);
      this.addTriangle(p0, p2, p1, botNorm, tag);
    }

    // 5. Emit top cap
    const topNorm = this.transformNormal(mat, 0, 0, zSign);
    for (const [i0, i1, i2] of triangles) {
      const p0 = this.transformPoint(mat, topPts[i0]![0], topPts[i0]![1], topPts[i0]![2]);
      const p1 = this.transformPoint(mat, topPts[i1]![0], topPts[i1]![1], topPts[i1]![2]);
      const p2 = this.transformPoint(mat, topPts[i2]![0], topPts[i2]![1], topPts[i2]![2]);
      this.addTriangle(p0, p1, p2, topNorm, tag);
    }

    // 6. Emit quad strips between consecutive rings
    for (let r = 0; r < rings.length - 1; r++) {
      const rBot = rings[r]!;
      const rTop = rings[r + 1]!;
      for (let i = 0; i < N; i++) {
        const j = (i + 1) % N;
        const lb0 = rBot[i]!;
        const lb1 = rBot[j]!;
        const lt1 = rTop[j]!;
        const lt0 = rTop[i]!;

        const b0 = this.transformPoint(mat, lb0[0], lb0[1], lb0[2]);
        const b1 = this.transformPoint(mat, lb1[0], lb1[1], lb1[2]);
        const t1 = this.transformPoint(mat, lt1[0], lt1[1], lt1[2]);
        const t0 = this.transformPoint(mat, lt0[0], lt0[1], lt0[2]);

        const u1x = lb1[0] - lb0[0],
          u1y = lb1[1] - lb0[1],
          u1z = lb1[2] - lb0[2];
        const v1x = lt1[0] - lb0[0],
          v1y = lt1[1] - lb0[1],
          v1z = lt1[2] - lb0[2];
        const n1x = zSign * (u1y * v1z - u1z * v1y);
        const n1y = zSign * (u1z * v1x - u1x * v1z);
        const n1z = zSign * (u1x * v1y - u1y * v1x);
        const len1 = Math.hypot(n1x, n1y, n1z);

        const v2x = lt0[0] - lb0[0],
          v2y = lt0[1] - lb0[1],
          v2z = lt0[2] - lb0[2];
        const n2x = zSign * (v1y * v2z - v1z * v2y);
        const n2y = zSign * (v1z * v2x - v1x * v2z);
        const n2z = zSign * (v1x * v2y - v1y * v2x);
        const len2 = Math.hypot(n2x, n2y, n2z);

        const dx = pts[j]![0] - pts[i]![0];
        const dy = pts[j]![1] - pts[i]![1];
        const lenFallback = Math.hypot(dx, dy) || 1.0;

        const norm1 =
          len1 > 1e-12
            ? this.transformNormal(mat, n1x / len1, n1y / len1, n1z / len1)
            : this.transformNormal(mat, dy / lenFallback, -dx / lenFallback, 0);
        const norm2 = len2 > 1e-12 ? this.transformNormal(mat, n2x / len2, n2y / len2, n2z / len2) : norm1;

        if (len1 > 1e-12) {
          this.addTriangle(b0, b1, t1, norm1, tag);
        }
        if (len2 > 1e-12) {
          this.addTriangle(b0, t1, t0, norm2, tag);
        }
      }
    }
  }

  private emitSweep(
    profile: readonly (readonly [number, number])[],
    path: readonly Vec3[],
    mat: Mat4,
    tag?: BoundaryPatchTag,
  ): void {
    if (profile.length < 3 || path.length < 2) return;

    let area2 = 0;
    for (let i = 0; i < profile.length; i++) {
      const [x0, y0] = profile[i]!;
      const [x1, y1] = profile[(i + 1) % profile.length]!;
      area2 += x0 * y1 - x1 * y0;
    }
    const ordered = area2 >= 0 ? profile : [...profile].reverse();
    const M = ordered.length;
    const K = path.length;

    const norm3 = (x: number, y: number, z: number): Vec3 => {
      const len = Math.hypot(x, y, z) || 1;
      return [x / len, y / len, z / len];
    };
    const cross = (a: Vec3, b: Vec3): Vec3 => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

    const tangents: Vec3[] = [];
    for (let k = 0; k < K; k++) {
      const prev = path[Math.max(0, k - 1)]!;
      const next = path[Math.min(K - 1, k + 1)]!;
      tangents.push(norm3(next[0] - prev[0], next[1] - prev[1], next[2] - prev[2]));
    }

    const t0 = tangents[0]!;
    const ref: Vec3 = Math.abs(t0[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    let curN = norm3(...cross(ref, t0));
    let curB = norm3(...cross(t0, curN));

    const pts: Vec3[] = [];
    for (let k = 0; k < K; k++) {
      const tk = tangents[k]!;
      if (k > 0) {
        const tkPrev = tangents[k - 1]!;
        const axisRaw = cross(tkPrev, tk);
        const axisLen = Math.hypot(axisRaw[0], axisRaw[1], axisRaw[2]);
        if (axisLen > 1e-6) {
          const ax: Vec3 = [axisRaw[0] / axisLen, axisRaw[1] / axisLen, axisRaw[2] / axisLen];
          const cosA = Math.max(-1, Math.min(1, dot(tkPrev, tk)));
          const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
          // Rodrigues rotation of curN around ax
          const kCrossN = cross(ax, curN);
          const kDotN = dot(ax, curN);
          curN = norm3(
            curN[0] * cosA + kCrossN[0] * sinA + ax[0] * kDotN * (1 - cosA),
            curN[1] * cosA + kCrossN[1] * sinA + ax[1] * kDotN * (1 - cosA),
            curN[2] * cosA + kCrossN[2] * sinA + ax[2] * kDotN * (1 - cosA),
          );
        }
        curB = norm3(...cross(tk, curN));
      }

      const pk = path[k]!;
      for (let j = 0; j < M; j++) {
        const [u, v] = ordered[j]!;
        pts.push([
          pk[0] + curN[0] * u + curB[0] * v,
          pk[1] + curN[1] * u + curB[1] * v,
          pk[2] + curN[2] * u + curB[2] * v,
        ]);
      }
    }

    const faces: number[][] = [];
    // Start cap (reversed so normal points -T0)
    faces.push(Array.from({ length: M }, (_, j) => M - 1 - j));
    // End cap (normal points +TK-1)
    faces.push(Array.from({ length: M }, (_, j) => (K - 1) * M + j));
    // Side quads
    for (let k = 0; k < K - 1; k++) {
      const r0 = k * M;
      const r1 = (k + 1) * M;
      for (let j = 0; j < M; j++) {
        const jn = (j + 1) % M;
        faces.push([r0 + j, r0 + jn, r1 + jn, r1 + j]);
      }
    }

    this.emitPolyhedron(pts, faces, mat, tag);
  }

  private emitLoft(sections: readonly LoftSection[], mat: Mat4, tag?: BoundaryPatchTag): void {
    if (sections.length < 2) return;
    const valid = sections.filter((s) => s.polygon.length >= 3);
    if (valid.length < 2) return;

    const M = valid.reduce((mx, s) => Math.max(mx, s.polygon.length), 3);

    const resampleCcw = (poly: readonly (readonly [number, number])[]): [number, number][] => {
      let area2 = 0;
      for (let i = 0; i < poly.length; i++) {
        const [x0, y0] = poly[i]!;
        const [x1, y1] = poly[(i + 1) % poly.length]!;
        area2 += x0 * y1 - x1 * y0;
      }
      const ordered = area2 >= 0 ? poly : [...poly].reverse();
      if (ordered.length === M) return ordered.map(([x, y]) => [x, y]);
      const res: [number, number][] = [];
      for (let i = 0; i < M; i++) {
        const t = (i / M) * ordered.length;
        const idx0 = Math.floor(t) % ordered.length;
        const idx1 = (idx0 + 1) % ordered.length;
        const frac = t - Math.floor(t);
        const a = ordered[idx0]!;
        const b = ordered[idx1]!;
        res.push([a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac]);
      }
      return res;
    };

    const pts: Vec3[] = [];
    for (const sec of valid) {
      const ring = resampleCcw(sec.polygon);
      for (const [x, y] of ring) {
        pts.push([x, y, sec.z]);
      }
    }

    const K = valid.length;
    const faces: number[][] = [];
    faces.push(Array.from({ length: M }, (_, j) => M - 1 - j));
    faces.push(Array.from({ length: M }, (_, j) => (K - 1) * M + j));
    for (let k = 0; k < K - 1; k++) {
      const r0 = k * M;
      const r1 = (k + 1) * M;
      for (let j = 0; j < M; j++) {
        const jn = (j + 1) % M;
        faces.push([r0 + j, r0 + jn, r1 + jn, r1 + j]);
      }
    }

    this.emitPolyhedron(pts, faces, mat, tag);
  }

  private processShellSolid(
    child: Solid,
    thickness: number,
    openFaces: readonly string[] | undefined,
    parentMat: Mat4,
    activeTag?: BoundaryPatchTag,
  ): void {
    const childMesh = ManifoldWorker.evaluateSolid(child);
    if (childMesh.sourceMetadata && !this.sourceMetadata) {
      this.sourceMetadata = childMesh.sourceMetadata;
    }
    const t = Math.abs(thickness);
    if (t <= 1e-6 || childMesh.vertices.length < 9) {
      this.processSolid(child, parentMat, activeTag);
      return;
    }

    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (let i = 0; i < childMesh.vertices.length; i += 3) {
      const x = childMesh.vertices[i]!;
      const y = childMesh.vertices[i + 1]!;
      const z = childMesh.vertices[i + 2]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }

    let cMinX = minX + t;
    let cMaxX = maxX - t;
    let cMinY = minY + t;
    let cMaxY = maxY - t;
    let cMinZ = minZ + t;
    let cMaxZ = maxZ - t;

    if (openFaces && openFaces.length > 0) {
      const topo = childMesh.topology ?? extractSubShapeTopologyFromMesh(childMesh);
      const openSet = new Set(openFaces);
      for (const f of topo.faces) {
        if (!openSet.has(f.id)) continue;
        const [nx, ny, nz] = f.normal;
        const pad = t * 1.5;
        if (nx > 0.7) cMaxX = maxX + pad;
        else if (nx < -0.7) cMinX = minX - pad;
        if (ny > 0.7) cMaxY = maxY + pad;
        else if (ny < -0.7) cMinY = minY - pad;
        if (nz > 0.7) cMaxZ = maxZ + pad;
        else if (nz < -0.7) cMinZ = minZ - pad;
      }
    }

    if (cMaxX <= cMinX + 1e-4 || cMaxY <= cMinY + 1e-4 || cMaxZ <= cMinZ + 1e-4) {
      this.processSolid(child, parentMat, activeTag);
      return;
    }

    const coreSolid: Solid = {
      kind: SolidKind.Transform,
      name: "ShellCore_xform",
      matrix: translationMatrix([(cMinX + cMaxX) * 0.5, (cMinY + cMaxY) * 0.5, (cMinZ + cMaxZ) * 0.5]),
      child: {
        kind: SolidKind.Box,
        name: "ShellCore",
        width: cMaxX - cMinX,
        height: cMaxY - cMinY,
        depth: cMaxZ - cMinZ,
      },
    };
    const coreMesh = ManifoldWorker.evaluateSolid(coreSolid);
    const leftPolys = this.meshToPolygons(childMesh, parentMat, activeTag);
    const rightPolys = this.meshToPolygons(coreMesh, parentMat, activeTag);
    this.emitPolygons(csgSubtract(leftPolys, rightPolys));
  }

  private processOffsetFaceSolid(
    child: Solid,
    faceIds: readonly string[],
    distance: number,
    parentMat: Mat4,
    activeTag?: BoundaryPatchTag,
  ): void {
    const childMesh = ManifoldWorker.evaluateSolid(child);
    if (childMesh.sourceMetadata && !this.sourceMetadata) {
      this.sourceMetadata = childMesh.sourceMetadata;
    }
    if (Math.abs(distance) <= 1e-6 || faceIds.length === 0) {
      this.processSolid(child, parentMat, activeTag);
      return;
    }

    const topo = childMesh.topology ?? extractSubShapeTopologyFromMesh(childMesh);
    const targetFaces = topo.faces.filter((f) => faceIds.includes(f.id));
    if (targetFaces.length === 0) {
      this.processSolid(child, parentMat, activeTag);
      return;
    }

    let resultPolys = this.meshToPolygons(childMesh, parentMat, activeTag);
    const faceByTri = topo.faceIndexByTriangle;
    const triCount = Math.floor(childMesh.indices.length / 3);

    for (const face of targetFaces) {
      const [nx, ny, nz] = face.normal;
      const ref: Vec3 = Math.abs(nz) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      let ux = ref[1] * nz - ref[2] * ny;
      let uy = ref[2] * nx - ref[0] * nz;
      let uz = ref[0] * ny - ref[1] * nx;
      const uLen = Math.hypot(ux, uy, uz) || 1;
      ux /= uLen;
      uy /= uLen;
      uz /= uLen;
      const vx = ny * uz - nz * uy;
      const vy = nz * ux - nx * uz;
      const vz = nx * uy - ny * ux;

      let minU = Infinity,
        maxU = -Infinity,
        minV = Infinity,
        maxV = -Infinity;
      const [cx, cy, cz] = face.centroid;

      for (let t = 0; t < triCount; t++) {
        const fIdx = faceByTri ? faceByTri[t] : undefined;
        const matched = fIdx !== undefined ? fIdx === face.index : t >= face.triStart && t < face.triEnd;
        if (!matched) continue;
        for (let k = 0; k < 3; k++) {
          const vi = (childMesh.indices[t * 3 + k] ?? 0) * 3;
          const dx = (childMesh.vertices[vi] ?? 0) - cx;
          const dy = (childMesh.vertices[vi + 1] ?? 0) - cy;
          const dz = (childMesh.vertices[vi + 2] ?? 0) - cz;
          const u = dx * ux + dy * uy + dz * uz;
          const v = dx * vx + dy * vy + dz * vz;
          if (u < minU) minU = u;
          if (u > maxU) maxU = u;
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
      }

      if (!Number.isFinite(minU) || maxU - minU < 1e-5 || maxV - minV < 1e-5) continue;

      const absD = Math.abs(distance);
      const eps = Math.min(0.02, absD * 0.1);
      const startN = distance > 0 ? -eps : -absD;
      const endN = distance > 0 ? absD : eps;

      const corners2D: readonly [number, number][] = [
        [minU, minV],
        [maxU, minV],
        [maxU, maxV],
        [minU, maxV],
      ];
      const to3D = (u: number, v: number, nOff: number): Vec3 => [
        cx + ux * u + vx * v + nx * nOff,
        cy + uy * u + vy * v + ny * nOff,
        cz + uz * u + vz * v + nz * nOff,
      ];
      const prismPts: Vec3[] = [
        ...corners2D.map(([u, v]) => to3D(u, v, startN)),
        ...corners2D.map(([u, v]) => to3D(u, v, endN)),
      ];
      const prismFaces: number[][] = [
        [3, 2, 1, 0],
        [4, 5, 6, 7],
        [0, 1, 5, 4],
        [1, 2, 6, 5],
        [2, 3, 7, 6],
        [3, 0, 4, 7],
      ];
      const prismMesh = ManifoldWorker.evaluateSolid({
        kind: SolidKind.Polyhedron,
        name: "OffsetPrism",
        points: prismPts,
        faces: prismFaces,
      });
      const prismPolys = this.meshToPolygons(prismMesh, parentMat, activeTag);
      resultPolys = distance > 0 ? csgUnion(resultPolys, prismPolys) : csgSubtract(resultPolys, prismPolys);
    }

    this.emitPolygons(resultPolys);
  }

  private processDeleteFacesSolid(
    child: Solid,
    faceIds: readonly string[],
    parentMat: Mat4,
    activeTag?: BoundaryPatchTag,
  ): void {
    const childMesh = ManifoldWorker.evaluateSolid(child);
    if (childMesh.sourceMetadata && !this.sourceMetadata) {
      this.sourceMetadata = childMesh.sourceMetadata;
    }
    if (faceIds.length === 0) {
      this.processSolid(child, parentMat, activeTag);
      return;
    }

    const topo = childMesh.topology ?? extractSubShapeTopologyFromMesh(childMesh);
    const removedIndices = new Set<number>();
    for (const f of topo.faces) {
      if (faceIds.includes(f.id)) removedIndices.add(f.index);
    }
    if (removedIndices.size === 0) {
      this.processSolid(child, parentMat, activeTag);
      return;
    }

    const triCount = Math.floor(childMesh.indices.length / 3);
    const faceByTri = topo.faceIndexByTriangle;

    for (let t = 0; t < triCount; t++) {
      const fIdx = faceByTri ? faceByTri[t] : undefined;
      if (fIdx !== undefined && removedIndices.has(fIdx)) continue;
      if (
        fIdx === undefined &&
        topo.faces.some((f) => removedIndices.has(f.index) && t >= f.triStart && t < f.triEnd)
      ) {
        continue;
      }

      const i0 = (childMesh.indices[t * 3] ?? 0) * 3;
      const i1 = (childMesh.indices[t * 3 + 1] ?? 0) * 3;
      const i2 = (childMesh.indices[t * 3 + 2] ?? 0) * 3;
      const p0 = this.transformPoint(
        parentMat,
        childMesh.vertices[i0] ?? 0,
        childMesh.vertices[i0 + 1] ?? 0,
        childMesh.vertices[i0 + 2] ?? 0,
      );
      const p1 = this.transformPoint(
        parentMat,
        childMesh.vertices[i1] ?? 0,
        childMesh.vertices[i1 + 1] ?? 0,
        childMesh.vertices[i1 + 2] ?? 0,
      );
      const p2 = this.transformPoint(
        parentMat,
        childMesh.vertices[i2] ?? 0,
        childMesh.vertices[i2 + 1] ?? 0,
        childMesh.vertices[i2 + 2] ?? 0,
      );
      const ux = p1[0] - p0[0];
      const uy = p1[1] - p0[1];
      const uz = p1[2] - p0[2];
      const vx = p2[0] - p0[0];
      const vy = p2[1] - p0[1];
      const vz = p2[2] - p0[2];
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const nLen = Math.hypot(nx, ny, nz) || 1;
      const tagIdx = childMesh.faceTagIndices[t] ?? 0;
      const triTag = tagIdx > 0 ? childMesh.tags[tagIdx - 1] : activeTag;
      this.addTriangle(p0, p1, p2, [nx / nLen, ny / nLen, nz / nLen], triTag);
    }
  }

  /** Packs accumulated vertex, index, normal, and boundary-tag arrays into a {@link ManifoldSurfaceMesh}. */
  public finalize(): ManifoldSurfaceMesh {
    return {
      vertices: new Float32Array(this.vertices),
      indices: new Uint32Array(this.indices),
      normals: new Float32Array(this.normals),
      faceTagIndices: new Uint32Array(this.faceTags),
      tags: this.tags,
      sourceMetadata: this.sourceMetadata,
    };
  }
}

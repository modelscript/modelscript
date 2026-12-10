// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * InstancedCadAssembly — High-performance Three.js InstancedMesh renderer
 * for large CAD assemblies (1,000 to 50,000+ parts).
 *
 * Clusters repeated CAD models into GPU InstancedMesh batches, bypasses
 * Three.js scene-graph overhead during animations and hierarchical forward
 * kinematics via direct Float32Array matrix composition, incrementally refits
 * per-cluster AssemblyBVH bounds, switches dynamic LoD tiers with decimated
 * meshes, and provides subsystem visibility/ghosting and instance-accurate picking.
 */

import {
  AssemblyBVH,
  AssemblyClusteringEngine,
  LoDTier,
  composeTransformMatrixDirect,
  decimateMeshForLoD,
  evaluateForwardKinematics,
  generateBoxProxyMesh,
  selectLoDTier,
  type AABB,
  type AssemblyGraph,
  type BVHItem,
  type BVHNode,
  type CameraViewportConfig,
  type ForwardKinematicsOutput,
  type FrustumPlane,
  type InstanceCluster,
  type InstancedPartDescriptor,
  type RaycastHit,
} from "@modelscript/cad";
import { useGLTF } from "@react-three/drei";
import { useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import type { AnimationController } from "./animation-controller";
import {
  inferSubsystemsFromPartNames,
  resolvePartPresentation,
  type AssemblyVisibilityState,
} from "./assembly-visibility";
import type { CadComponent } from "./CadViewer";
import { registerGltfSceneForDisposal, useRetainGltfUrl } from "./gltf-cache-guard";
import { ensureGeometryBrushedUvs, resolveHeroAlloyConfig } from "./HeroCadMaterials";

// ── Constants & Scratch Values ───────────────────────────────────────────────

const LOD_DECIMATE_MIN_TRIANGLES = 240;
const LOD_DECIMATE_TARGET_RATIO = 0.25;
const DEFAULT_LOD_MIN_INSTANCES = 8;

const VIS_HIDDEN = 0;
const VIS_SOLID = 1;
const VIS_GHOSTED = 2;

const EMPTY_JOINT_VALUES: Record<string, number> = Object.freeze({});
const ZERO_SCALE_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);
const DEFAULT_PROCEDURAL_RGBA: readonly [number, number, number, number] = [0.27, 0.51, 0.71, 1.0];

// ── Exported Pure Helpers (Instancing, Frustum Culling & LoD) ────────────────

function mixHash32(h: number, v: number): number {
  let x = h ^ (v | 0);
  x = Math.imul(x, 0x01000193);
  return x >>> 0;
}

/**
 * Computes a deterministic, purely geometric key for a component with `proceduralMesh`
 * so identical procedural/CSG/STEP shapes batch into a single GPU `InstancedMesh`
 * regardless of instance name, position, rotation, scale, color, or generic URIs.
 */
export function computeProceduralGeometryKey(comp: CadComponent): string | null {
  const mesh = comp.proceduralMesh;
  if (!mesh || !mesh.vertices || mesh.vertices.length === 0) return null;

  const verts = mesh.vertices;
  const indices = mesh.indices;
  const normals = mesh.normals;
  const vLen = verts.length;
  const iLen = indices ? indices.length : 0;
  const nLen = normals ? normals.length : 0;

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  h1 = mixHash32(h1, vLen);
  h1 = mixHash32(h1, iLen);
  h1 = mixHash32(h1, nLen);
  h2 = mixHash32(h2, vLen ^ (iLen << 7));

  const vStride = Math.max(1, Math.floor(vLen / 192));
  for (let i = 0; i < vLen; i += vStride) {
    const raw = verts[i]!;
    const q = Number.isFinite(raw) ? Math.round(raw * 1e5) : 0;
    h1 = mixHash32(h1, q);
    h2 = mixHash32(h2, q ^ (i * 31));
  }
  if (vStride > 1) {
    const tailStart = Math.max(0, vLen - 12);
    for (let i = tailStart; i < vLen; i++) {
      const raw = verts[i]!;
      const q = Number.isFinite(raw) ? Math.round(raw * 1e5) : 0;
      h1 = mixHash32(h1, q);
      h2 = mixHash32(h2, q ^ (i * 17));
    }
  }

  if (indices && iLen > 0) {
    const iStride = Math.max(1, Math.floor(iLen / 128));
    for (let i = 0; i < iLen; i += iStride) {
      const idxVal = indices[i]! | 0;
      h1 = mixHash32(h1, idxVal);
      h2 = mixHash32(h2, idxVal ^ (i * 13));
    }
    if (iStride > 1) {
      const tailStart = Math.max(0, iLen - 6);
      for (let i = tailStart; i < iLen; i++) {
        const idxVal = indices[i]! | 0;
        h1 = mixHash32(h1, idxVal);
        h2 = mixHash32(h2, idxVal ^ (i * 19));
      }
    }
  }

  if (normals && nLen > 0) {
    const nStride = Math.max(1, Math.floor(nLen / 96));
    for (let i = 0; i < nLen; i += nStride) {
      const raw = normals[i]!;
      const q = Number.isFinite(raw) ? Math.round(raw * 1e4) : 0;
      h1 = mixHash32(h1, q);
      h2 = mixHash32(h2, q ^ (i * 23));
    }
  }

  return `proc:${vLen}:${iLen}:${nLen}:${h1.toString(36)}:${h2.toString(36)}`;
}

function setNormalizedPlane(out: [number, number, number, number], a: number, b: number, c: number, d: number): void {
  const len = Math.hypot(a, b, c);
  const inv = len > 0 ? 1 / len : 1;
  out[0] = a * inv;
  out[1] = b * inv;
  out[2] = c * inv;
  out[3] = d * inv;
}

function extractFrustumPlanesFromMatrix(
  projScreenMatrix: THREE.Matrix4,
  reversedDepth: boolean,
  outPlanes: [number, number, number, number][],
): [number, number, number, number][] {
  const me = projScreenMatrix.elements;
  const me0 = me[0]!,
    me1 = me[1]!,
    me2 = me[2]!,
    me3 = me[3]!;
  const me4 = me[4]!,
    me5 = me[5]!,
    me6 = me[6]!,
    me7 = me[7]!;
  const me8 = me[8]!,
    me9 = me[9]!,
    me10 = me[10]!,
    me11 = me[11]!;
  const me12 = me[12]!,
    me13 = me[13]!,
    me14 = me[14]!,
    me15 = me[15]!;

  // Inward-facing normals matching Three.js Frustum & AssemblyBVH.queryFrustum (ax + by + cz + d >= 0 inside)
  setNormalizedPlane(outPlanes[0]!, me3 - me0, me7 - me4, me11 - me8, me15 - me12); // Right
  setNormalizedPlane(outPlanes[1]!, me3 + me0, me7 + me4, me11 + me8, me15 + me12); // Left
  setNormalizedPlane(outPlanes[2]!, me3 + me1, me7 + me5, me11 + me9, me15 + me13); // Bottom
  setNormalizedPlane(outPlanes[3]!, me3 - me1, me7 - me5, me11 - me9, me15 - me13); // Top

  if (reversedDepth) {
    setNormalizedPlane(outPlanes[4]!, me2, me6, me10, me14); // Far
    setNormalizedPlane(outPlanes[5]!, me3 - me2, me7 - me6, me11 - me10, me15 - me14); // Near
  } else {
    setNormalizedPlane(outPlanes[4]!, me3 - me2, me7 - me6, me11 - me10, me15 - me14); // Far
    setNormalizedPlane(outPlanes[5]!, me3 + me2, me7 + me6, me11 + me10, me15 + me14); // Near
  }
  return outPlanes;
}

/**
 * Extracts the 6 normalized view-frustum planes `(a, b, c, d)` from `camera` using
 * inward-facing normals (`a*x + b*y + c*z + d >= 0` inside frustum, matching `AssemblyBVH.queryFrustum`).
 * Performs zero heap allocations when `outMatrix` and `outPlanes` (>= 6 tuples) are supplied.
 */
export function extractCameraFrustumPlanes(
  camera: THREE.Camera,
  outMatrix?: THREE.Matrix4,
  outPlanes?: [number, number, number, number][],
): [number, number, number, number][] {
  camera.updateMatrixWorld();
  const mat = outMatrix ?? new THREE.Matrix4();
  mat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const planes = outPlanes ?? [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  while (planes.length < 6) {
    planes.push([0, 0, 0, 0]);
  }
  const reversedDepth = Boolean((camera as { reversedDepth?: boolean }).reversedDepth);
  return extractFrustumPlanesFromMatrix(mat, reversedDepth, planes);
}

/**
 * Maps an `LoDTier` to the appropriate geometry and visibility flag with graceful fallbacks.
 */
export function resolveClusterLodGeometry<T>(
  tier: LoDTier,
  fullGeo: T,
  decimatedGeo: T | undefined,
  proxyGeo: T | undefined,
): { geometry: T; visible: boolean } {
  switch (tier) {
    case LoDTier.Full:
      return { geometry: fullGeo, visible: true };
    case LoDTier.Decimated:
      return { geometry: decimatedGeo ?? fullGeo, visible: true };
    case LoDTier.Proxy:
      return { geometry: proxyGeo ?? decimatedGeo ?? fullGeo, visible: true };
    case LoDTier.Culled:
    default:
      return { geometry: fullGeo, visible: false };
  }
}

const SUB_PIXEL_CULL_THRESHOLD_PX = 2;

/**
 * Evaluates per-instance frustum intersection AND projected screen-space diameter
 * (`< 2px` culled to `0`, otherwise `1`), reusing `outMask` when its length is
 * at least `worldAabbs.length` for zero allocations.
 */
export function computePerInstanceVisibilityMask(
  worldAabbs: readonly AABB[],
  frustumPlanes: readonly FrustumPlane[],
  cameraPos: readonly [number, number, number],
  fovDegrees: number,
  viewportHeightPx: number,
  outMask?: Uint8Array,
): Uint8Array {
  const count = worldAabbs.length;
  const mask = outMask && outMask.length >= count ? outMask : new Uint8Array(count);

  const camX = cameraPos[0];
  const camY = cameraPos[1];
  const camZ = cameraPos[2];
  const tanHalfFov = Math.max(1e-6, Math.tan(((fovDegrees * Math.PI) / 180) * 0.5));
  const projScale = viewportHeightPx / tanHalfFov;
  const planeCount = frustumPlanes.length;

  for (let i = 0; i < count; i++) {
    const aabb = worldAabbs[i]!;
    const min = aabb.min;
    const max = aabb.max;

    let visible = true;
    for (let p = 0; p < planeCount; p++) {
      const plane = frustumPlanes[p]!;
      const n = plane.normal;
      const nx = n[0];
      const ny = n[1];
      const nz = n[2];
      const px = nx >= 0 ? max[0] : min[0];
      const py = ny >= 0 ? max[1] : min[1];
      const pz = nz >= 0 ? max[2] : min[2];
      if (px * nx + py * ny + pz * nz + plane.distance < 0) {
        visible = false;
        break;
      }
    }

    if (!visible) {
      mask[i] = 0;
      continue;
    }

    const dx = max[0] - min[0];
    const dy = max[1] - min[1];
    const dz = max[2] - min[2];
    const radius = 0.5 * Math.hypot(dx, dy, dz);

    const cx = 0.5 * (min[0] + max[0]);
    const cy = 0.5 * (min[1] + max[1]);
    const cz = 0.5 * (min[2] + max[2]);
    const dist = Math.max(0.001, Math.hypot(cx - camX, cy - camY, cz - camZ));

    const screenDiameter = (radius * projScale) / dist;
    mask[i] = screenDiameter < SUB_PIXEL_CULL_THRESHOLD_PX ? 0 : 1;
  }

  return mask;
}

export interface PickInstancedBvhScratch {
  invMatrix: THREE.Matrix4;
  origin: THREE.Vector3;
  dir: THREE.Vector3;
  originTuple: [number, number, number];
  dirTuple: [number, number, number];
}

function createScratchPickBvh(): PickInstancedBvhScratch {
  return {
    invMatrix: new THREE.Matrix4(),
    origin: new THREE.Vector3(),
    dir: new THREE.Vector3(),
    originTuple: [0, 0, 0],
    dirTuple: [0, 0, 0],
  };
}

const DEFAULT_PICK_BVH_SCRATCH: PickInstancedBvhScratch = createScratchPickBvh();

function intersectRayAabbSlab(
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  box: AABB,
): { tMin: number; tMax: number } | null {
  let tMin = -Infinity;
  let tMax = Infinity;
  for (let i = 0; i < 3; i++) {
    const d = dir[i]!;
    const invD = 1.0 / (Math.abs(d) > 1e-9 ? d : 1e-9 * (d >= 0 ? 1 : -1));
    let t0 = (box.min[i]! - origin[i]!) * invD;
    let t1 = (box.max[i]! - origin[i]!) * invD;
    if (invD < 0) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    tMin = t0 > tMin ? t0 : tMin;
    tMax = t1 < tMax ? t1 : tMax;
    if (tMax < tMin) return null;
  }
  if (tMax < 0) return null;
  return { tMin, tMax };
}

function raycastVisibleBvhNodes(
  root: BVHNode,
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  hiddenModes: Uint8Array,
): RaycastHit | null {
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  if (len === 0) return null;
  const nx = dir[0] / len;
  const ny = dir[1] / len;
  const nz = dir[2] / len;
  const normDir: [number, number, number] = [nx, ny, nz];

  let closestHit: RaycastHit | null = null;
  let closestDist = Infinity;
  const stack: BVHNode[] = [root];

  while (stack.length > 0) {
    const node = stack.pop()!;
    const boxHit = intersectRayAabbSlab(origin, normDir, node.aabb);
    if (!boxHit || Math.max(0, boxHit.tMin) > closestDist) continue;

    if (node.items) {
      for (let i = 0; i < node.items.length; i++) {
        const item = node.items[i]!;
        if (hiddenModes[item.id] === VIS_HIDDEN) continue;
        const itemHit = intersectRayAabbSlab(origin, normDir, item.aabb);
        if (itemHit && itemHit.tMax >= 0) {
          const hitDist = Math.max(0, itemHit.tMin);
          if (hitDist < closestDist) {
            closestDist = hitDist;
            closestHit = {
              id: item.id,
              distance: closestDist,
              point: [origin[0] + nx * closestDist, origin[1] + ny * closestDist, origin[2] + nz * closestDist],
            };
          }
        }
      }
    } else {
      if (node.left) stack.push(node.left);
      if (node.right) stack.push(node.right);
    }
  }

  return closestHit;
}

/**
 * Picks the closest non-hidden instance in a cluster's `AssemblyBVH` for a world-space ray.
 * Transforms `rayOriginWorld` and `rayDirWorld` into cluster-local space using `groupMatrixWorld`
 * inverse and queries `bvh.raycast`, returning `null` on a miss.
 */
export function pickInstancedClusterWithBvh(
  bvh: AssemblyBVH,
  rayOriginWorld: THREE.Vector3,
  rayDirWorld: THREE.Vector3,
  groupMatrixWorld: THREE.Matrix4 | null,
  hiddenModes?: Uint8Array,
  scratch: PickInstancedBvhScratch = DEFAULT_PICK_BVH_SCRATCH,
): RaycastHit | null {
  if (bvh.totalItems === 0) return null;

  const { invMatrix, origin, dir, originTuple, dirTuple } = scratch;
  origin.copy(rayOriginWorld);
  dir.copy(rayDirWorld);

  if (groupMatrixWorld) {
    invMatrix.copy(groupMatrixWorld).invert();
    origin.applyMatrix4(invMatrix);
    dir.transformDirection(invMatrix);
  }

  originTuple[0] = origin.x;
  originTuple[1] = origin.y;
  originTuple[2] = origin.z;
  dirTuple[0] = dir.x;
  dirTuple[1] = dir.y;
  dirTuple[2] = dir.z;

  const hit = bvh.raycast(originTuple, dirTuple);
  if (!hit) return null;

  if (hiddenModes && hiddenModes[hit.id] === VIS_HIDDEN) {
    if (bvh.root) {
      return raycastVisibleBvhNodes(bvh.root, originTuple, dirTuple, hiddenModes);
    }
    return hit;
  }

  return hit;
}

function createScratchFrustumPlanes(): [number, number, number, number][] {
  return [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
}

function createScratchBvhPlanes(): FrustumPlane[] {
  return [
    { normal: [0, 0, 0], distance: 0 },
    { normal: [0, 0, 0], distance: 0 },
    { normal: [0, 0, 0], distance: 0 },
    { normal: [0, 0, 0], distance: 0 },
    { normal: [0, 0, 0], distance: 0 },
    { normal: [0, 0, 0], distance: 0 },
  ];
}

function syncBvhFrustumPlanes(
  tuples: readonly [number, number, number, number][],
  out: FrustumPlane[],
): FrustumPlane[] {
  for (let i = 0; i < 6; i++) {
    const t = tuples[i]!;
    const p = out[i]!;
    p.normal[0] = t[0];
    p.normal[1] = t[1];
    p.normal[2] = t[2];
    p.distance = t[3];
  }
  return out;
}

// ── URI resolver ─────────────────────────────────────────────────────────────

function resolveModelicaUri(uri: string, baseUrl: string): string {
  const match = uri.match(/^modelica:\/\/([^/]+)\/(.+)$/);
  if (!match) return uri;
  const [, libraryName, resourcePath] = match;
  return `${baseUrl}/${libraryName}/latest/resources/${resourcePath}`;
}

// ── Zero-Allocation Geometry, AABB & LoD Helpers ─────────────────────────────

interface TemplateMeshEntry {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  origTransparent: boolean;
  origOpacity: number;
  origDepthWrite: boolean;
}

interface SharedFkCache {
  out: ForwardKinematicsOutput | undefined;
  servicedKeys: Set<string>;
  lastRenderFrame: number;
  lastElapsedTime: number;
  lastGraph: AssemblyGraph | null;
  lastJointValues: ReadonlyMap<string, number> | Record<string, number> | null | undefined;
  lastDetachedNodes: ReadonlySet<string> | null | undefined;
}

interface ClusterVisibilityPlan {
  /** Per-instance presentation mode: VIS_HIDDEN (0), VIS_SOLID (1), VIS_GHOSTED (2). */
  modes: Uint8Array;
  /** True when every instance in the cluster is hidden. */
  allHidden: boolean;
  /** True when all visible instances are ghosted (uniform ghosting on primary material). */
  allVisibleGhosted: boolean;
  /** True when the cluster mixes solid and ghosted visible instances (requires dedicated ghost pass). */
  hasMixedGhosting: boolean;
  /** Target opacity for ghosted instances. */
  ghostOpacity: number;
  /** Per-instance unit/weighted explode direction vectors (`count * 3`). */
  explodeDirections: Float32Array;
  /** Baseline explode distance multiplier derived from cluster span. */
  explodeRadius: number;
}

/**
 * Computes the tight union AABB of all template sub-mesh geometries in local space.
 */
function computeTemplateLocalAabb(meshes: readonly TemplateMeshEntry[]): AABB {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < meshes.length; i++) {
    const geo = meshes[i]!.geometry;
    if (!geo.boundingBox) {
      geo.computeBoundingBox();
    }
    const bb = geo.boundingBox;
    if (!bb || bb.isEmpty()) continue;
    if (bb.min.x < minX) minX = bb.min.x;
    if (bb.min.y < minY) minY = bb.min.y;
    if (bb.min.z < minZ) minZ = bb.min.z;
    if (bb.max.x > maxX) maxX = bb.max.x;
    if (bb.max.y > maxY) maxY = bb.max.y;
    if (bb.max.z > maxZ) maxZ = bb.max.z;
  }

  if (!Number.isFinite(minX)) {
    return { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] };
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
  };
}

/**
 * Arvo's exact O(1) AABB transform by a 4x4 column-major matrix stored in a flat Float32Array.
 * Writes directly into `out` with zero allocations.
 */
function transformAabbByMatrixBuffer(
  local: AABB,
  matrixBuf: Float32Array,
  offset: number,
  out: AABB,
  offsetX = 0,
  offsetY = 0,
  offsetZ = 0,
): void {
  const lMinX = local.min[0];
  const lMinY = local.min[1];
  const lMinZ = local.min[2];
  const lMaxX = local.max[0];
  const lMaxY = local.max[1];
  const lMaxZ = local.max[2];

  const m0 = matrixBuf[offset + 0]!;
  const m1 = matrixBuf[offset + 1]!;
  const m2 = matrixBuf[offset + 2]!;
  const m4 = matrixBuf[offset + 4]!;
  const m5 = matrixBuf[offset + 5]!;
  const m6 = matrixBuf[offset + 6]!;
  const m8 = matrixBuf[offset + 8]!;
  const m9 = matrixBuf[offset + 9]!;
  const m10 = matrixBuf[offset + 10]!;
  const tx = matrixBuf[offset + 12]! + offsetX;
  const ty = matrixBuf[offset + 13]! + offsetY;
  const tz = matrixBuf[offset + 14]! + offsetZ;

  let a = m0 * lMinX;
  let b = m0 * lMaxX;
  let minX = tx + (a < b ? a : b);
  let maxX = tx + (a > b ? a : b);
  a = m4 * lMinY;
  b = m4 * lMaxY;
  minX += a < b ? a : b;
  maxX += a > b ? a : b;
  a = m8 * lMinZ;
  b = m8 * lMaxZ;
  minX += a < b ? a : b;
  maxX += a > b ? a : b;

  a = m1 * lMinX;
  b = m1 * lMaxX;
  let minY = ty + (a < b ? a : b);
  let maxY = ty + (a > b ? a : b);
  a = m5 * lMinY;
  b = m5 * lMaxY;
  minY += a < b ? a : b;
  maxY += a > b ? a : b;
  a = m9 * lMinZ;
  b = m9 * lMaxZ;
  minY += a < b ? a : b;
  maxY += a > b ? a : b;

  a = m2 * lMinX;
  b = m2 * lMaxX;
  let minZ = tz + (a < b ? a : b);
  let maxZ = tz + (a > b ? a : b);
  a = m6 * lMinY;
  b = m6 * lMaxY;
  minZ += a < b ? a : b;
  maxZ += a > b ? a : b;
  a = m10 * lMinZ;
  b = m10 * lMaxZ;
  minZ += a < b ? a : b;
  maxZ += a > b ? a : b;

  out.min[0] = minX;
  out.min[1] = minY;
  out.min[2] = minZ;
  out.max[0] = maxX;
  out.max[1] = maxY;
  out.max[2] = maxZ;
}

/**
 * Precomputes a decimated `THREE.BufferGeometry` for high-triangle meshes (`> 240` triangles)
 * via `@modelscript/cad`'s `decimateMeshForLoD`. Caller owns disposal.
 */
function createDecimatedGeometry(geometry: THREE.BufferGeometry): THREE.BufferGeometry | null {
  const posAttr = geometry.getAttribute("position");
  if (!posAttr || posAttr.count === 0) return null;

  const indexAttr = geometry.getIndex();
  const triangleCount = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(posAttr.count / 3);
  if (triangleCount <= LOD_DECIMATE_MIN_TRIANGLES) return null;

  let positions: Float32Array;
  if (posAttr instanceof THREE.BufferAttribute && posAttr.array instanceof Float32Array && posAttr.itemSize === 3) {
    positions = posAttr.array;
  } else {
    positions = new Float32Array(posAttr.count * 3);
    for (let v = 0; v < posAttr.count; v++) {
      positions[v * 3] = posAttr.getX(v);
      positions[v * 3 + 1] = posAttr.getY(v);
      positions[v * 3 + 2] = posAttr.getZ(v);
    }
  }

  let indices: Uint16Array | Uint32Array;
  if (indexAttr) {
    if (indexAttr.array instanceof Uint16Array || indexAttr.array instanceof Uint32Array) {
      indices = indexAttr.array;
    } else {
      indices = new Uint32Array(indexAttr.count);
      for (let k = 0; k < indexAttr.count; k++) {
        indices[k] = indexAttr.getX(k);
      }
    }
  } else {
    const idxCount = triangleCount * 3;
    indices = new Uint32Array(idxCount);
    for (let k = 0; k < idxCount; k++) {
      indices[k] = k;
    }
  }

  const result = decimateMeshForLoD(positions, indices, LOD_DECIMATE_TARGET_RATIO);
  if (result.decimatedTriangleCount <= 0 || result.decimatedTriangleCount >= result.originalTriangleCount) {
    return null;
  }

  const decGeo = new THREE.BufferGeometry();
  decGeo.setAttribute("position", new THREE.BufferAttribute(result.vertices, 3));
  decGeo.setAttribute("normal", new THREE.BufferAttribute(result.normals, 3));
  decGeo.setIndex(new THREE.BufferAttribute(result.indices, 1));
  decGeo.computeBoundingBox();
  decGeo.computeBoundingSphere();
  return decGeo;
}

/**
 * Generates a 12-triangle analytical bounding-box proxy `THREE.BufferGeometry`
 * for `LoDTier.Proxy` via `@modelscript/cad`'s `generateBoxProxyMesh`. Caller owns disposal.
 */
function createBoxProxyGeometry(aabb: AABB): THREE.BufferGeometry {
  const { vertices, indices } = generateBoxProxyMesh(aabb);
  const proxyGeo = new THREE.BufferGeometry();
  proxyGeo.setAttribute("position", new THREE.BufferAttribute(vertices, 3));
  proxyGeo.setIndex(new THREE.BufferAttribute(indices, 1));
  proxyGeo.computeVertexNormals();
  ensureGeometryBrushedUvs(proxyGeo);
  proxyGeo.computeBoundingBox();
  proxyGeo.computeBoundingSphere();
  return proxyGeo;
}

/**
 * Resolves subsystem identity and default-ghostable metadata for any part name,
 * preferring explicit `AssemblyGraph` subsystem assignments and falling back to
 * `inferSubsystemsFromPartNames`.
 */
function resolvePartSubsystemMeta(
  name: string,
  assemblyGraph: AssemblyGraph | null | undefined,
): { id: string; defaultGhostable: boolean } {
  const nodeIdx = assemblyGraph?.nameToNodeIndex.get(name);
  const graphNode = nodeIdx !== undefined ? assemblyGraph?.nodes[nodeIdx] : undefined;
  const explicitSubId = graphNode && graphNode.subsystemId !== "default" ? graphNode.subsystemId : undefined;

  const summary = inferSubsystemsFromPartNames([{ name, subsystemId: explicitSubId }])[0];
  const id = summary?.id ?? "general";
  const graphSub = assemblyGraph?.subsystems.find((s) => s.id === id);
  const defaultGhostable =
    graphSub?.defaultGhostable ?? summary?.defaultGhostable ?? (id === "shell" || id === "mantle");
  return { id, defaultGhostable };
}

/**
 * Uploads cluster instance matrices from `matrixBuf` into primary (and optional mixed-ghost)
 * Three.js `InstancedMesh` buffers while respecting visibility masks and explode offsets.
 */
function uploadClusterMatrices(
  count: number,
  matrixBuf: Float32Array,
  primaryMeshes: readonly (THREE.InstancedMesh | null)[],
  ghostMeshes: readonly (THREE.InstancedMesh | null)[],
  visPlan: ClusterVisibilityPlan,
  explodeFactor: number,
  scratchMat: THREE.Matrix4,
  dynamicHiddenMask?: Uint8Array | null,
): void {
  const explodeScale = explodeFactor > 0 ? explodeFactor * visPlan.explodeRadius : 0;
  const explodeDirs = visPlan.explodeDirections;
  const modes = visPlan.modes;
  const hasMixed = visPlan.hasMixedGhosting;

  for (let mIdx = 0; mIdx < primaryMeshes.length; mIdx++) {
    const mesh = primaryMeshes[mIdx];
    if (!mesh) continue;
    for (let i = 0; i < count; i++) {
      const mode = modes[i]!;
      const dynHidden = dynamicHiddenMask ? dynamicHiddenMask[i] === 1 : false;
      const showOnPrimary = !dynHidden && (hasMixed ? mode === VIS_SOLID : mode !== VIS_HIDDEN);
      if (!showOnPrimary) {
        mesh.setMatrixAt(i, ZERO_SCALE_MATRIX);
      } else {
        scratchMat.fromArray(matrixBuf, i * 16);
        if (explodeScale > 0) {
          scratchMat.elements[12] = scratchMat.elements[12]! + explodeDirs[i * 3]! * explodeScale;
          scratchMat.elements[13] = scratchMat.elements[13]! + explodeDirs[i * 3 + 1]! * explodeScale;
          scratchMat.elements[14] = scratchMat.elements[14]! + explodeDirs[i * 3 + 2]! * explodeScale;
        }
        mesh.setMatrixAt(i, scratchMat);
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  if (hasMixed) {
    for (let mIdx = 0; mIdx < ghostMeshes.length; mIdx++) {
      const gMesh = ghostMeshes[mIdx];
      if (!gMesh) continue;
      for (let i = 0; i < count; i++) {
        const mode = modes[i]!;
        const dynHidden = dynamicHiddenMask ? dynamicHiddenMask[i] === 1 : false;
        if (dynHidden || mode !== VIS_GHOSTED) {
          gMesh.setMatrixAt(i, ZERO_SCALE_MATRIX);
        } else {
          scratchMat.fromArray(matrixBuf, i * 16);
          if (explodeScale > 0) {
            scratchMat.elements[12] = scratchMat.elements[12]! + explodeDirs[i * 3]! * explodeScale;
            scratchMat.elements[13] = scratchMat.elements[13]! + explodeDirs[i * 3 + 1]! * explodeScale;
            scratchMat.elements[14] = scratchMat.elements[14]! + explodeDirs[i * 3 + 2]! * explodeScale;
          }
          gMesh.setMatrixAt(i, scratchMat);
        }
      }
      gMesh.instanceMatrix.needsUpdate = true;
    }
  }
}

// ── Shared Instanced Cluster Batch Renderer ──────────────────────────────────

interface InstancedClusterBatchCommonProps {
  cluster: InstanceCluster;
  instanceScales: Float32Array;
  selectedName?: string | null | undefined;
  onSelect?: ((name: string | null) => void) | undefined;
  animationController?: AnimationController | null | undefined;
  assemblyGraph?: AssemblyGraph | null | undefined;
  jointValues?: ReadonlyMap<string, number> | Record<string, number> | null | undefined;
  detachedNodes?: ReadonlySet<string> | null | undefined;
  sharedFkCacheRef: React.RefObject<SharedFkCache>;
  visibility?: AssemblyVisibilityState | null | undefined;
  enableDynamicLoD?: boolean | undefined;
  onBvhReady?: ((bvh: AssemblyBVH, geometryKey?: string) => void) | undefined;
}

interface InstancedClusterBatchProps extends InstancedClusterBatchCommonProps {
  templateMeshes: TemplateMeshEntry[];
}

function InstancedClusterBatch({
  cluster,
  instanceScales,
  templateMeshes,
  selectedName,
  onSelect,
  animationController,
  assemblyGraph,
  jointValues,
  detachedNodes,
  sharedFkCacheRef,
  visibility,
  enableDynamicLoD,
  onBvhReady,
}: InstancedClusterBatchProps) {
  const groupRef = useRef<THREE.Group | null>(null);
  const instancedMeshRefs = useRef<(THREE.InstancedMesh | null)[]>([]);
  const ghostInstancedMeshRefs = useRef<(THREE.InstancedMesh | null)[]>([]);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  // Pre-allocated scratch buffers for zero-allocation useFrame updates
  const scratchMatrixRef = useRef(new THREE.Matrix4());
  const scratchProjMatrixRef = useRef(new THREE.Matrix4());
  const scratchFrustumPlanesRef = useRef<[number, number, number, number][]>(createScratchFrustumPlanes());
  const scratchBvhPlanesRef = useRef<FrustumPlane[]>(createScratchBvhPlanes());
  const scratchColorRef = useRef(new THREE.Color());
  const scratchPosRef = useRef<[number, number, number]>([0, 0, 0]);
  const scratchQuatRef = useRef<[number, number, number, number]>([0, 0, 0, 1]);
  const scratchScaleRef = useRef<[number, number, number]>([1, 1, 1]);
  const scratchCenterRef = useRef(new THREE.Vector3());
  const scratchPickRef = useRef<PickInstancedBvhScratch>(createScratchPickBvh());
  const lodViewportRef = useRef<CameraViewportConfig>({
    distance: 1,
    fovDegrees: 50,
    viewportHeightPx: 1080,
  });
  const activeLodTierRef = useRef<LoDTier | null>(null);
  const prevExplodeFactorRef = useRef(0);

  const lodEnabled = enableDynamicLoD ?? cluster.count >= DEFAULT_LOD_MIN_INSTANCES;
  const explodeFactor = visibility ? Math.max(0, Math.min(1, visibility.explodeFactor)) : 0;

  useEffect(() => {
    instancedMeshRefs.current.length = templateMeshes.length;
  }, [templateMeshes]);

  // Precompute local-space AABB for exact world AABB transforms and BVH construction
  const templateLocalAabb = useMemo(() => computeTemplateLocalAabb(templateMeshes), [templateMeshes]);

  // Precompute decimated LoD BufferGeometries for high-triangle sub-meshes (> 240 tris)
  const decimatedGeometries = useMemo<(THREE.BufferGeometry | null)[]>(() => {
    if (!lodEnabled) {
      return templateMeshes.map(() => null);
    }
    return templateMeshes.map((m) => createDecimatedGeometry(m.geometry));
  }, [templateMeshes, lodEnabled]);

  // Precompute analytical 12-triangle box proxy geometry for LoDTier.Proxy
  const proxyGeometry = useMemo<THREE.BufferGeometry | undefined>(() => {
    if (!lodEnabled || templateMeshes.length === 0) return undefined;
    return createBoxProxyGeometry(templateLocalAabb);
  }, [templateLocalAabb, lodEnabled, templateMeshes.length]);

  useEffect(() => {
    const primaryMeshes = instancedMeshRefs.current;
    const ghostMeshes = ghostInstancedMeshRefs.current;
    return () => {
      // Detach any active decimated/proxy geometry from InstancedMeshes before disposing
      for (let idx = 0; idx < decimatedGeometries.length; idx++) {
        const decGeo = decimatedGeometries[idx];
        const fullGeo = templateMeshes[idx]?.geometry;
        const primaryMesh = primaryMeshes[idx];
        if (primaryMesh && fullGeo && (primaryMesh.geometry === decGeo || primaryMesh.geometry === proxyGeometry)) {
          primaryMesh.geometry = fullGeo;
        }
        const ghostMesh = ghostMeshes[idx];
        if (ghostMesh && fullGeo && (ghostMesh.geometry === decGeo || ghostMesh.geometry === proxyGeometry)) {
          ghostMesh.geometry = fullGeo;
        }
        decGeo?.dispose();
      }
      proxyGeometry?.dispose();
    };
  }, [decimatedGeometries, proxyGeometry, templateMeshes]);

  // Pre-resolve instance index -> AssemblyGraph node index for zero-lookup FK writes
  const instanceGraphNodeIndices = useMemo(() => {
    const indices = new Int32Array(cluster.count).fill(-1);
    if (!assemblyGraph) return indices;
    for (let i = 0; i < cluster.count; i++) {
      const nodeIdx = assemblyGraph.nameToNodeIndex.get(cluster.instanceNames[i]!);
      if (nodeIdx !== undefined) {
        indices[i] = nodeIdx;
      }
    }
    return indices;
  }, [cluster, assemblyGraph]);

  // Pre-allocated dynamic-hide mask for AnimationController `visible === false`
  const dynamicHiddenMask = useMemo(() => new Uint8Array(cluster.count), [cluster.count]);

  // Resolve per-instance subsystem presentation (isolated / hidden / ghosted / explode)
  const clusterVisibility = useMemo<ClusterVisibilityPlan>(() => {
    const count = cluster.count;
    const modes = new Uint8Array(count);
    const explodeDirections = new Float32Array(count * 3);

    const cMin = cluster.combinedAABB.min;
    const cMax = cluster.combinedAABB.max;
    const centerX = 0.5 * (cMin[0] + cMax[0]);
    const centerY = 0.5 * (cMin[1] + cMax[1]);
    const centerZ = 0.5 * (cMin[2] + cMax[2]);
    const diag = Math.hypot(cMax[0] - cMin[0], cMax[1] - cMin[1], cMax[2] - cMin[2]);
    const explodeRadius = Math.max(0.25, diag * 0.35);

    const matrixBuf = cluster.batchBuffer.matrixBuffer;
    const hierarchicalExplode = visibility?.explodeMode === "hierarchical";

    let solidCount = 0;
    let ghostedCount = 0;
    let minGhostOpacity = 1;

    for (let i = 0; i < count; i++) {
      const name = cluster.instanceNames[i]!;
      if (!visibility) {
        modes[i] = VIS_SOLID;
        solidCount++;
      } else {
        const subMeta = resolvePartSubsystemMeta(name, assemblyGraph);
        const pres = resolvePartPresentation(subMeta.id, visibility, {
          isDefaultGhostable: subMeta.defaultGhostable,
          ghostNonIsolated: true,
        });
        if (!pres.visible) {
          modes[i] = VIS_HIDDEN;
        } else if (pres.ghosted) {
          modes[i] = VIS_GHOSTED;
          ghostedCount++;
          if (pres.opacity < minGhostOpacity) {
            minGhostOpacity = pres.opacity;
          }
        } else {
          modes[i] = VIS_SOLID;
          solidCount++;
        }
      }

      // Compute explode direction vector per instance
      const nodeIdx = instanceGraphNodeIndices[i]!;
      const graphNode = hierarchicalExplode && nodeIdx >= 0 ? assemblyGraph?.nodes[nodeIdx] : undefined;
      if (graphNode) {
        const weight = 1 + graphNode.depth * 0.45;
        explodeDirections[i * 3] = graphNode.explodeDirection[0] * weight;
        explodeDirections[i * 3 + 1] = graphNode.explodeDirection[1] * weight;
        explodeDirections[i * 3 + 2] = graphNode.explodeDirection[2] * weight;
      } else {
        const dx = matrixBuf[i * 16 + 12]! - centerX;
        const dy = matrixBuf[i * 16 + 13]! - centerY;
        const dz = matrixBuf[i * 16 + 14]! - centerZ;
        const len = Math.hypot(dx, dy, dz);
        if (len > 1e-6) {
          explodeDirections[i * 3] = dx / len;
          explodeDirections[i * 3 + 1] = dy / len;
          explodeDirections[i * 3 + 2] = dz / len;
        } else {
          explodeDirections[i * 3] = 0;
          explodeDirections[i * 3 + 1] = 1;
          explodeDirections[i * 3 + 2] = 0;
        }
      }
    }

    const visibleCount = solidCount + ghostedCount;
    const allHidden = visibleCount === 0;
    const hasMixedGhosting = solidCount > 0 && ghostedCount > 0;
    const allVisibleGhosted = visibleCount > 0 && solidCount === 0;
    const ghostOpacity = ghostedCount > 0 ? minGhostOpacity : 0.16;

    return {
      modes,
      allHidden,
      allVisibleGhosted,
      hasMixedGhosting,
      ghostOpacity,
      explodeDirections,
      explodeRadius,
    };
  }, [cluster, assemblyGraph, visibility, instanceGraphNodeIndices]);

  // Dedicated translucent ghost materials created ONLY when a cluster mixes solid and ghosted instances
  const ghostMaterials = useMemo<THREE.Material[] | null>(() => {
    if (!clusterVisibility.hasMixedGhosting) return null;
    return templateMeshes.map((m) => {
      const ghostMat = m.material.clone();
      ghostMat.transparent = true;
      ghostMat.opacity = 0.16;
      ghostMat.depthWrite = false;
      ghostMat.needsUpdate = true;
      return ghostMat;
    });
  }, [templateMeshes, clusterVisibility.hasMixedGhosting]);

  useEffect(() => {
    ghostInstancedMeshRefs.current.length = ghostMaterials ? ghostMaterials.length : 0;
    return () => {
      if (!ghostMaterials) return;
      for (const mat of ghostMaterials) {
        mat.dispose();
      }
    };
  }, [ghostMaterials]);

  // Sync primary and ghost material translucency with resolved subsystem presentation
  useEffect(() => {
    if (clusterVisibility.allVisibleGhosted) {
      for (const m of templateMeshes) {
        m.material.transparent = true;
        m.material.opacity = clusterVisibility.ghostOpacity;
        m.material.depthWrite = false;
        m.material.needsUpdate = true;
      }
    } else {
      for (const m of templateMeshes) {
        m.material.transparent = m.origTransparent;
        m.material.opacity = m.origOpacity;
        m.material.depthWrite = m.origDepthWrite;
        m.material.needsUpdate = true;
      }
    }

    if (ghostMaterials) {
      for (const gMat of ghostMaterials) {
        gMat.opacity = clusterVisibility.ghostOpacity;
        gMat.needsUpdate = true;
      }
    }
  }, [templateMeshes, ghostMaterials, clusterVisibility.allVisibleGhosted, clusterVisibility.ghostOpacity]);

  // Build per-cluster AssemblyBVH from initial instance world AABBs with pre-allocated refit buffers
  const bvhState = useMemo(() => {
    const count = cluster.count;
    const matrixBuf = cluster.batchBuffer.matrixBuffer;
    const worldAabbs: AABB[] = [];
    const items: BVHItem[] = [];

    for (let i = 0; i < count; i++) {
      const box: AABB = { min: [0, 0, 0], max: [0, 0, 0] };
      transformAabbByMatrixBuffer(templateLocalAabb, matrixBuf, i * 16, box);
      worldAabbs.push(box);
      items.push({
        id: i,
        aabb: {
          min: [box.min[0], box.min[1], box.min[2]],
          max: [box.max[0], box.max[1], box.max[2]],
        },
      });
    }

    const bvh = new AssemblyBVH(items);
    const lookup = (id: number): AABB | undefined => worldAabbs[id];
    return { bvh, worldAabbs, lookup };
  }, [cluster, templateLocalAabb]);

  useEffect(() => {
    onBvhReady?.(bvhState.bvh, cluster.geometryKey);
  }, [bvhState.bvh, cluster.geometryKey, onBvhReady]);

  // Wire AssemblyBVH raycast as a fast O(log N) early-out on InstancedMesh raycasting
  useEffect(() => {
    const restored: Array<{
      mesh: THREE.InstancedMesh;
      origRaycast: THREE.InstancedMesh["raycast"];
    }> = [];

    const wrapMesh = (mesh: THREE.InstancedMesh | null | undefined) => {
      if (!mesh) return;
      const origRaycast = mesh.raycast;
      restored.push({ mesh, origRaycast });
      mesh.raycast = (raycaster: THREE.Raycaster, intersects: THREE.Intersection[]) => {
        if (
          bvhState.bvh.totalItems > 0 &&
          pickInstancedClusterWithBvh(
            bvhState.bvh,
            raycaster.ray.origin,
            raycaster.ray.direction,
            groupRef.current?.matrixWorld ?? null,
            clusterVisibility.modes,
            scratchPickRef.current,
          ) === null
        ) {
          return;
        }
        origRaycast.call(mesh, raycaster, intersects);
      };
    };

    for (const mesh of instancedMeshRefs.current) {
      wrapMesh(mesh);
    }
    if (ghostMaterials) {
      for (const ghostMesh of ghostInstancedMeshRefs.current) {
        wrapMesh(ghostMesh);
      }
    }

    return () => {
      for (const entry of restored) {
        entry.mesh.raycast = entry.origRaycast;
      }
    };
  }, [bvhState, clusterVisibility.modes, templateMeshes, ghostMaterials]);

  // Upload matrices, refit BVH on explode changes, and sync mesh visibility/LoD state
  useEffect(() => {
    const count = cluster.count;
    const matrixBuf = cluster.batchBuffer.matrixBuffer;

    uploadClusterMatrices(
      count,
      matrixBuf,
      instancedMeshRefs.current,
      ghostInstancedMeshRefs.current,
      clusterVisibility,
      explodeFactor,
      scratchMatrixRef.current,
    );

    if (explodeFactor > 0 || prevExplodeFactorRef.current > 0) {
      const explodeScale = explodeFactor > 0 ? explodeFactor * clusterVisibility.explodeRadius : 0;
      const explodeDirs = clusterVisibility.explodeDirections;
      for (let i = 0; i < count; i++) {
        if (explodeScale > 0) {
          transformAabbByMatrixBuffer(
            templateLocalAabb,
            matrixBuf,
            i * 16,
            bvhState.worldAabbs[i]!,
            explodeDirs[i * 3]! * explodeScale,
            explodeDirs[i * 3 + 1]! * explodeScale,
            explodeDirs[i * 3 + 2]! * explodeScale,
          );
        } else {
          transformAabbByMatrixBuffer(templateLocalAabb, matrixBuf, i * 16, bvhState.worldAabbs[i]!);
        }
      }
      bvhState.bvh.refit(bvhState.lookup);
    }
    prevExplodeFactorRef.current = explodeFactor;

    // Reset cached LoD tier so the next frame re-evaluates cleanly; restore full geometry when LoD is disabled
    activeLodTierRef.current = null;
    for (let idx = 0; idx < templateMeshes.length; idx++) {
      const fullGeo = templateMeshes[idx]!.geometry;
      const primaryMesh = instancedMeshRefs.current[idx];
      if (primaryMesh) {
        if (!lodEnabled && primaryMesh.geometry !== fullGeo) {
          primaryMesh.geometry = fullGeo;
        }
        primaryMesh.visible = !clusterVisibility.allHidden;
      }
      const ghostMesh = ghostInstancedMeshRefs.current[idx];
      if (ghostMesh) {
        if (!lodEnabled && ghostMesh.geometry !== fullGeo) {
          ghostMesh.geometry = fullGeo;
        }
        ghostMesh.visible = clusterVisibility.hasMixedGhosting;
      }
    }
  }, [
    cluster,
    templateMeshes,
    decimatedGeometries,
    proxyGeometry,
    clusterVisibility,
    ghostMaterials,
    bvhState,
    templateLocalAabb,
    explodeFactor,
    lodEnabled,
  ]);

  // Upload instance colors (highlight selected & hovered instances)
  useEffect(() => {
    const selectedIdx = selectedName ? cluster.instanceNames.indexOf(selectedName) : -1;
    const count = cluster.count;
    const col = scratchColorRef.current;

    const applyColors = (meshes: readonly (THREE.InstancedMesh | null)[]) => {
      for (let mIdx = 0; mIdx < meshes.length; mIdx++) {
        const mesh = meshes[mIdx];
        if (!mesh) continue;
        for (let i = 0; i < count; i++) {
          if (i === selectedIdx) {
            col.set("#1976d2"); // Highlight blue
          } else if (i === hoveredIndex) {
            col.set("#ff6b35"); // Hover orange
          } else {
            col.setRGB(
              cluster.batchBuffer.colorBuffer[i * 3 + 0]!,
              cluster.batchBuffer.colorBuffer[i * 3 + 1]!,
              cluster.batchBuffer.colorBuffer[i * 3 + 2]!,
            );
          }
          mesh.setColorAt(i, col);
        }
        if (mesh.instanceColor) {
          mesh.instanceColor.needsUpdate = true;
        }
      }
    };

    applyColors(instancedMeshRefs.current);
    if (clusterVisibility.hasMixedGhosting) {
      applyColors(ghostInstancedMeshRefs.current);
    }
  }, [cluster, selectedName, hoveredIndex, templateMeshes, ghostMaterials, clusterVisibility.hasMixedGhosting]);

  // Animation, hierarchical FK, dynamic BVH refit, BVH frustum culling, and LoD frame loop (zero per-frame allocations)
  useFrame((state) => {
    const count = cluster.count;
    if (count === 0) return;

    const matrixBuf = cluster.batchBuffer.matrixBuffer;
    const hasActiveAnim = Boolean(animationController && animationController.mode !== "stopped");
    let hasUpdate = false;
    let hasDynHidden = false;

    if (assemblyGraph) {
      const fkCache = sharedFkCacheRef.current;
      const nNodes = assemblyGraph.nodes.length;
      let out = fkCache.out;
      if (!out || out.positions.length < nNodes * 3 || out.quaternions.length < nNodes * 4) {
        out = {
          positions: new Float64Array(nNodes * 3),
          quaternions: new Float64Array(nNodes * 4),
        };
        fkCache.out = out;
      }

      const renderFrame = state.gl?.info?.render?.frame ?? -1;
      const elapsedTime = state.clock.elapsedTime;
      const needsFkEval =
        fkCache.lastGraph !== assemblyGraph ||
        fkCache.lastJointValues !== jointValues ||
        fkCache.lastDetachedNodes !== detachedNodes ||
        fkCache.lastRenderFrame !== renderFrame ||
        fkCache.lastElapsedTime !== elapsedTime ||
        fkCache.servicedKeys.has(cluster.geometryKey);

      if (needsFkEval) {
        fkCache.servicedKeys.clear();
        fkCache.lastGraph = assemblyGraph;
        fkCache.lastJointValues = jointValues;
        fkCache.lastDetachedNodes = detachedNodes;
        fkCache.lastRenderFrame = renderFrame;
        fkCache.lastElapsedTime = elapsedTime;
        fkCache.out = evaluateForwardKinematics(
          assemblyGraph,
          jointValues ?? EMPTY_JOINT_VALUES,
          out,
          detachedNodes ?? undefined,
        );
      }
      fkCache.servicedKeys.add(cluster.geometryKey);

      const fkOut = fkCache.out!;
      const fkPositions = fkOut.positions;
      const fkQuats = fkOut.quaternions;
      const sPos = scratchPosRef.current;
      const sQuat = scratchQuatRef.current;
      const sScale = scratchScaleRef.current;

      for (let i = 0; i < count; i++) {
        const nodeIdx = instanceGraphNodeIndices[i]!;
        if (nodeIdx >= 0) {
          const pOff = nodeIdx * 3;
          const qOff = nodeIdx * 4;
          sPos[0] = fkPositions[pOff]!;
          sPos[1] = fkPositions[pOff + 1]!;
          sPos[2] = fkPositions[pOff + 2]!;
          sQuat[0] = fkQuats[qOff]!;
          sQuat[1] = fkQuats[qOff + 1]!;
          sQuat[2] = fkQuats[qOff + 2]!;
          sQuat[3] = fkQuats[qOff + 3]!;
          sScale[0] = instanceScales[i * 3]!;
          sScale[1] = instanceScales[i * 3 + 1]!;
          sScale[2] = instanceScales[i * 3 + 2]!;
          composeTransformMatrixDirect(matrixBuf, i * 16, sPos, sQuat, sScale);
          dynamicHiddenMask[i] = 0;
          hasUpdate = true;
        } else if (
          hasActiveAnim &&
          animationController &&
          (typeof animationController.hasComponentAnimation !== "function" ||
            animationController.hasComponentAnimation(cluster.instanceNames[i]!))
        ) {
          const name = cluster.instanceNames[i]!;
          const tf = animationController.getTransform(name);
          composeTransformMatrixDirect(matrixBuf, i * 16, tf.position, tf.quaternion ?? tf.rotation, tf.scale);
          if (tf.visible === false) {
            dynamicHiddenMask[i] = 1;
            hasDynHidden = true;
          } else {
            dynamicHiddenMask[i] = 0;
          }
          hasUpdate = true;
        }
      }
    } else if (hasActiveAnim && animationController) {
      for (let i = 0; i < count; i++) {
        const name = cluster.instanceNames[i]!;
        if (
          typeof animationController.hasComponentAnimation === "function" &&
          !animationController.hasComponentAnimation(name)
        ) {
          continue;
        }
        const tf = animationController.getTransform(name);

        // Direct column-major matrix composition into flat Float32Array
        composeTransformMatrixDirect(matrixBuf, i * 16, tf.position, tf.quaternion ?? tf.rotation, tf.scale);
        if (tf.visible === false) {
          dynamicHiddenMask[i] = 1;
          hasDynHidden = true;
        } else {
          dynamicHiddenMask[i] = 0;
        }
        hasUpdate = true;
      }
    }

    if (hasUpdate) {
      uploadClusterMatrices(
        count,
        matrixBuf,
        instancedMeshRefs.current,
        ghostInstancedMeshRefs.current,
        clusterVisibility,
        explodeFactor,
        scratchMatrixRef.current,
        hasDynHidden ? dynamicHiddenMask : null,
      );

      // Refit cluster AssemblyBVH in-place from updated world AABBs
      const explodeScale = explodeFactor > 0 ? explodeFactor * clusterVisibility.explodeRadius : 0;
      const explodeDirs = clusterVisibility.explodeDirections;
      for (let i = 0; i < count; i++) {
        if (explodeScale > 0) {
          transformAabbByMatrixBuffer(
            templateLocalAabb,
            matrixBuf,
            i * 16,
            bvhState.worldAabbs[i]!,
            explodeDirs[i * 3]! * explodeScale,
            explodeDirs[i * 3 + 1]! * explodeScale,
            explodeDirs[i * 3 + 2]! * explodeScale,
          );
        } else {
          transformAabbByMatrixBuffer(templateLocalAabb, matrixBuf, i * 16, bvhState.worldAabbs[i]!);
        }
      }
      bvhState.bvh.refit(bvhState.lookup);
    }

    if (clusterVisibility.allHidden) {
      for (let idx = 0; idx < templateMeshes.length; idx++) {
        const primaryMesh = instancedMeshRefs.current[idx];
        if (primaryMesh && primaryMesh.visible) primaryMesh.visible = false;
        const ghostMesh = ghostInstancedMeshRefs.current[idx];
        if (ghostMesh && ghostMesh.visible) ghostMesh.visible = false;
      }
      return;
    }

    // BVH Frustum Culling in cluster-local space (zero scratch allocations)
    const camera = state.camera;
    camera.updateMatrixWorld();
    const projScreenMat = scratchProjMatrixRef.current;
    projScreenMat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (groupRef.current) {
      projScreenMat.multiply(groupRef.current.matrixWorld);
    }
    const reversedDepth = Boolean((camera as { reversedDepth?: boolean }).reversedDepth);
    const frustumPlanes = extractFrustumPlanesFromMatrix(projScreenMat, reversedDepth, scratchFrustumPlanesRef.current);
    const bvhPlanes = syncBvhFrustumPlanes(frustumPlanes, scratchBvhPlanesRef.current);
    const visibleIds = bvhState.bvh.queryFrustum(bvhPlanes);

    if (visibleIds.length === 0) {
      for (let idx = 0; idx < templateMeshes.length; idx++) {
        const primaryMesh = instancedMeshRefs.current[idx];
        if (primaryMesh && primaryMesh.visible) primaryMesh.visible = false;
        const ghostMesh = ghostInstancedMeshRefs.current[idx];
        if (ghostMesh && ghostMesh.visible) ghostMesh.visible = false;
      }
      return;
    }

    // Dynamic LoD tier switching (Full <-> Decimated <-> Proxy <-> Culled)
    if (lodEnabled) {
      const clusterAabb = bvhState.bvh.root.aabb;
      const center = scratchCenterRef.current;
      center.set(
        0.5 * (clusterAabb.min[0] + clusterAabb.max[0]),
        0.5 * (clusterAabb.min[1] + clusterAabb.max[1]),
        0.5 * (clusterAabb.min[2] + clusterAabb.max[2]),
      );
      if (groupRef.current) {
        center.applyMatrix4(groupRef.current.matrixWorld);
      }

      const lodConfig = lodViewportRef.current;
      lodConfig.distance = camera.position.distanceTo(center);
      lodConfig.fovDegrees = camera instanceof THREE.PerspectiveCamera ? camera.fov : 50;
      lodConfig.viewportHeightPx = state.size.height > 0 ? state.size.height : 1080;

      const tier = selectLoDTier(clusterAabb, lodConfig);
      const tierChanged = tier !== activeLodTierRef.current;
      if (tierChanged) {
        activeLodTierRef.current = tier;
      }
      const lodVisible = tier !== LoDTier.Culled;

      for (let idx = 0; idx < templateMeshes.length; idx++) {
        const primaryMesh = instancedMeshRefs.current[idx];
        const ghostMesh = clusterVisibility.hasMixedGhosting ? ghostInstancedMeshRefs.current[idx] : null;
        if (tierChanged) {
          const fullGeo = templateMeshes[idx]!.geometry;
          const resolved = resolveClusterLodGeometry(
            tier,
            fullGeo,
            decimatedGeometries[idx] ?? undefined,
            proxyGeometry,
          );
          if (primaryMesh && primaryMesh.geometry !== resolved.geometry) {
            primaryMesh.geometry = resolved.geometry;
          }
          if (ghostMesh && ghostMesh.geometry !== resolved.geometry) {
            ghostMesh.geometry = resolved.geometry;
          }
        }
        if (primaryMesh) {
          primaryMesh.visible = lodVisible && !clusterVisibility.allHidden;
        }
        if (ghostMesh) {
          ghostMesh.visible = lodVisible;
        }
      }
    } else {
      for (let idx = 0; idx < templateMeshes.length; idx++) {
        const primaryMesh = instancedMeshRefs.current[idx];
        if (primaryMesh) {
          primaryMesh.visible = !clusterVisibility.allHidden;
        }
        if (clusterVisibility.hasMixedGhosting) {
          const ghostMesh = ghostInstancedMeshRefs.current[idx];
          if (ghostMesh) {
            ghostMesh.visible = true;
          }
        }
      }
    }
  });

  const handleClick = useCallback(
    (e: ThreeEvent<MouseEvent>) => {
      e.stopPropagation();
      if (e.delta > 5) return;
      const instanceId = e.instanceId;
      if (
        instanceId !== undefined &&
        instanceId < cluster.instanceNames.length &&
        clusterVisibility.modes[instanceId] !== VIS_HIDDEN
      ) {
        const clickedName = cluster.instanceNames[instanceId]!;
        onSelect?.(clickedName === selectedName ? null : clickedName);
      }
    },
    [cluster.instanceNames, clusterVisibility.modes, onSelect, selectedName],
  );

  const handlePointerOver = useCallback(
    (e: ThreeEvent<PointerEvent>) => {
      e.stopPropagation();
      const instanceId = e.instanceId;
      if (
        instanceId !== undefined &&
        instanceId < cluster.instanceNames.length &&
        clusterVisibility.modes[instanceId] !== VIS_HIDDEN
      ) {
        setHoveredIndex(instanceId);
      }
    },
    [cluster.instanceNames.length, clusterVisibility.modes],
  );

  const handlePointerOut = useCallback(() => {
    setHoveredIndex(null);
  }, []);

  return (
    <group ref={groupRef} name={`cluster:${cluster.geometryKey}`}>
      {templateMeshes.map((m, idx) => (
        <instancedMesh
          key={idx}
          ref={(el) => {
            instancedMeshRefs.current[idx] = el;
          }}
          args={[m.geometry, m.material, cluster.count]}
          frustumCulled={false}
          onClick={handleClick}
          onPointerOver={handlePointerOver}
          onPointerOut={handlePointerOut}
        />
      ))}
      {ghostMaterials?.map((ghostMat, idx) => {
        const tm = templateMeshes[idx];
        if (!tm) return null;
        return (
          <instancedMesh
            key={`ghost-${idx}`}
            ref={(el) => {
              ghostInstancedMeshRefs.current[idx] = el;
            }}
            args={[tm.geometry, ghostMat, cluster.count]}
            frustumCulled={false}
            onClick={handleClick}
            onPointerOver={handlePointerOver}
            onPointerOut={handlePointerOut}
          />
        );
      })}
    </group>
  );
}

// ── GLTF & Procedural Instanced Cluster Wrappers ─────────────────────────────

interface InstancedCadClusterProps extends InstancedClusterBatchCommonProps {
  assetBaseUrl: string;
}

function InstancedCadCluster({ assetBaseUrl, cluster, ...rest }: InstancedCadClusterProps) {
  const url = useMemo(() => resolveModelicaUri(cluster.geometryKey, assetBaseUrl), [cluster.geometryKey, assetBaseUrl]);
  useRetainGltfUrl(url);

  const { scene } = useGLTF(url);
  useEffect(() => {
    registerGltfSceneForDisposal(url, scene);
  }, [url, scene]);

  // Extract all sub-meshes from the loaded GLTF model template
  const templateMeshes = useMemo<TemplateMeshEntry[]>(() => {
    const meshes: TemplateMeshEntry[] = [];
    scene.traverse((child) => {
      if (child instanceof THREE.Mesh && child.geometry) {
        // Clone material so instances can share without mutating source asset
        const mat = child.material
          ? Array.isArray(child.material)
            ? child.material[0]!.clone()
            : child.material.clone()
          : new THREE.MeshStandardMaterial({ color: "#cccccc" });
        meshes.push({
          geometry: child.geometry,
          material: mat,
          origTransparent: mat.transparent,
          origOpacity: mat.opacity,
          origDepthWrite: mat.depthWrite,
        });
      }
    });
    return meshes;
  }, [scene]);

  useEffect(() => {
    return () => {
      // Only dispose materials cloned by this component; shared scene geometries
      // stay intact while managed by useRetainGltfUrl's deferred LRU cache.
      for (const m of templateMeshes) {
        m.material.dispose();
      }
    };
  }, [templateMeshes]);

  return <InstancedClusterBatch cluster={cluster} templateMeshes={templateMeshes} {...rest} />;
}

export interface ProceduralInstancedClusterBatchProps extends InstancedClusterBatchCommonProps {
  representative: CadComponent;
  clusterComponents: readonly CadComponent[];
}

export function ProceduralInstancedClusterBatch({
  cluster,
  representative,
  clusterComponents,
  ...rest
}: ProceduralInstancedClusterBatchProps) {
  const { gl } = useThree();

  const templateMeshes = useMemo<TemplateMeshEntry[]>(() => {
    const mesh = representative.proceduralMesh;
    if (!mesh) return [];

    const geo = new THREE.BufferGeometry();
    const posArr = mesh.vertices instanceof Float32Array ? mesh.vertices : new Float32Array(mesh.vertices);
    geo.setAttribute("position", new THREE.BufferAttribute(posArr, 3));

    if (mesh.indices && mesh.indices.length > 0) {
      if (mesh.indices instanceof Uint32Array || mesh.indices instanceof Uint16Array) {
        geo.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
      } else {
        geo.setIndex(mesh.indices);
      }
    }

    if (mesh.normals && mesh.normals.length === mesh.vertices.length) {
      const normArr = mesh.normals instanceof Float32Array ? mesh.normals : new Float32Array(mesh.normals);
      geo.setAttribute("normal", new THREE.BufferAttribute(normArr, 3));
    } else {
      geo.computeVertexNormals();
    }

    const hasVertexColors = Boolean(mesh.vertexColors && mesh.vertexColors.length === mesh.vertices.length);
    if (hasVertexColors && mesh.vertexColors) {
      const colArr =
        mesh.vertexColors instanceof Float32Array ? mesh.vertexColors : new Float32Array(mesh.vertexColors);
      geo.setAttribute("color", new THREE.BufferAttribute(colArr, 3));
    }

    ensureGeometryBrushedUvs(geo);
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    const rgba = mesh.color ?? DEFAULT_PROCEDURAL_RGBA;
    const isTranslucent = rgba[3] < 1.0;
    const hasWebGl = Boolean(gl && gl.capabilities);

    let mat: THREE.MeshPhysicalMaterial;
    if (hasWebGl) {
      const alloyProps = resolveHeroAlloyConfig(gl, representative.name, rgba, true, mesh.material, {
        metallic: mesh.metallic,
        roughness: mesh.roughness,
      });
      mat = new THREE.MeshPhysicalMaterial({
        ...alloyProps,
        color: 0xffffff,
        vertexColors: hasVertexColors,
        transparent: isTranslucent,
        opacity: rgba[3],
        depthWrite: !isTranslucent,
        side: THREE.DoubleSide,
      });

      const tmpColor = new THREE.Color();
      for (let i = 0; i < cluster.count; i++) {
        const comp = clusterComponents[i] ?? representative;
        const cRgba = comp.proceduralMesh?.color ?? DEFAULT_PROCEDURAL_RGBA;
        const cAlloy = resolveHeroAlloyConfig(gl, comp.name, cRgba, true, comp.proceduralMesh?.material, {
          metallic: comp.proceduralMesh?.metallic,
          roughness: comp.proceduralMesh?.roughness,
        });
        tmpColor.setHex(cAlloy.color);
        cluster.batchBuffer.setInstanceColor(i, tmpColor.r, tmpColor.g, tmpColor.b);
      }
    } else {
      mat = new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        metalness: 0.25,
        roughness: 0.45,
        vertexColors: hasVertexColors,
        transparent: isTranslucent,
        opacity: rgba[3],
        depthWrite: !isTranslucent,
        side: THREE.DoubleSide,
      });
    }

    return [
      {
        geometry: geo,
        material: mat,
        origTransparent: mat.transparent,
        origOpacity: mat.opacity,
        origDepthWrite: mat.depthWrite,
      },
    ];
  }, [gl, cluster, representative, clusterComponents]);

  useEffect(() => {
    return () => {
      for (const m of templateMeshes) {
        m.geometry.dispose();
        m.material.dispose();
      }
    };
  }, [templateMeshes]);

  return <InstancedClusterBatch cluster={cluster} templateMeshes={templateMeshes} {...rest} />;
}

// ── Instanced CAD Assembly Container ─────────────────────────────────────────

export interface InstancedCadAssemblyProps {
  components: CadComponent[];
  assetBaseUrl: string;
  selectedName?: string | null | undefined;
  onSelect?: ((name: string | null) => void) | undefined;
  animationController?: AnimationController | null | undefined;
  /** Minimum instances of identical geometry to trigger instancing (default: 2) */
  minInstanceCount?: number | undefined;
  /** Custom renderer for singleton components */
  renderSingleton: (component: CadComponent, index: number) => React.ReactNode;
  /** Optional hierarchical assembly graph for parent-before-child forward kinematics */
  assemblyGraph?: AssemblyGraph | null | undefined;
  /** Optional joint values driving `assemblyGraph` forward kinematics */
  jointValues?: ReadonlyMap<string, number> | Record<string, number> | null | undefined;
  /** Optional set of detached node names whose parent kinematic links are severed */
  detachedNodes?: ReadonlySet<string> | null | undefined;
  /** Optional subsystem visibility, isolation, ghost-shell, and explode presentation state */
  visibility?: AssemblyVisibilityState | null | undefined;
  /** Enable automatic dynamic LoD mesh decimation and culling (defaults to true for clusters with count >= 8) */
  enableDynamicLoD?: boolean | undefined;
  /** Optional callback notified whenever a cluster's dynamic AssemblyBVH is constructed */
  onBvhReady?: ((bvh: AssemblyBVH, geometryKey?: string) => void) | undefined;
}

function resolveProceduralTransform(comp: CadComponent): {
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
} {
  const isBakedCsgMesh = Boolean(
    comp.proceduralMesh &&
    !comp.defaults &&
    !comp.cad.uri?.startsWith("procedural://msl") &&
    !comp.cad.uri?.startsWith("urdf://") &&
    !comp.cad.rotation,
  );
  return {
    position: comp.cad.position ?? [0, 0, 0],
    rotation: isBakedCsgMesh ? [0, 0, 0] : (comp.cad.rotation ?? [0, 0, 0]),
    scale: isBakedCsgMesh ? [1, 1, 1] : (comp.cad.scale ?? [1, 1, 1]),
  };
}

export function InstancedCadAssembly({
  components,
  assetBaseUrl,
  selectedName,
  onSelect,
  animationController,
  minInstanceCount = 2,
  renderSingleton,
  assemblyGraph,
  jointValues,
  detachedNodes,
  visibility,
  enableDynamicLoD,
  onBvhReady,
}: InstancedCadAssemblyProps) {
  // Shared pre-allocated FK output cache reused across all clusters per frame (zero per-frame allocations)
  const sharedFkCacheRef = useRef<SharedFkCache>({
    out: undefined,
    servicedKeys: new Set<string>(),
    lastRenderFrame: -1,
    lastElapsedTime: -1,
    lastGraph: null,
    lastJointValues: undefined,
    lastDetachedNodes: undefined,
  });

  // Pre-allocate FK typed-array buffers whenever the assemblyGraph changes
  useEffect(() => {
    if (!assemblyGraph) return;
    const n = assemblyGraph.nodes.length;
    const cur = sharedFkCacheRef.current.out;
    if (!cur || cur.positions.length < n * 3 || cur.quaternions.length < n * 4) {
      sharedFkCacheRef.current.out = {
        positions: new Float64Array(n * 3),
        quaternions: new Float64Array(n * 4),
      };
    }
    sharedFkCacheRef.current.lastGraph = null;
  }, [assemblyGraph]);

  // Cluster components into GLTF instanced batches, procedural instanced batches, and singletons
  const {
    clusters,
    scalesByClusterKey,
    proceduralClusters,
    proceduralScalesByClusterKey,
    proceduralMetaByClusterKey,
    singletonComponents,
  } = useMemo(() => {
    const gltfComponents = components.filter(
      (c) => !c.proceduralMesh && Boolean(c.cad.uri?.trim()) && !c.cad.uri?.startsWith("procedural://"),
    );
    const proceduralWithMesh: CadComponent[] = [];
    const proceduralWithoutMesh: CadComponent[] = [];

    for (const c of components) {
      if (c.proceduralMesh) {
        proceduralWithMesh.push(c);
      } else if (c.cad.uri?.startsWith("procedural://")) {
        proceduralWithoutMesh.push(c);
      }
    }

    const componentByName = new Map(gltfComponents.map((c) => [c.name, c]));

    const descriptors: InstancedPartDescriptor[] = gltfComponents.map((comp) => ({
      name: comp.name,
      geometryKey: comp.cad.uri,
      position: comp.cad.position ?? [0, 0, 0],
      rotation: comp.cad.rotation ?? [0, 0, 0],
      scale: comp.cad.scale ?? [1, 1, 1],
    }));

    const result = AssemblyClusteringEngine.cluster(descriptors, { minInstanceCount });

    const scaleMap = new Map<string, Float32Array>();
    for (const cluster of result.clusters) {
      const scales = new Float32Array(cluster.count * 3);
      for (let i = 0; i < cluster.count; i++) {
        const comp = componentByName.get(cluster.instanceNames[i]!);
        const scl = comp?.cad.scale;
        scales[i * 3] = scl ? scl[0] : 1;
        scales[i * 3 + 1] = scl ? scl[1] : 1;
        scales[i * 3 + 2] = scl ? scl[2] : 1;
      }
      scaleMap.set(cluster.geometryKey, scales);
    }

    // Cluster procedural/CSG/STEP components sharing identical geometry
    const procComponentByName = new Map<string, CadComponent>();
    const procDescriptors: InstancedPartDescriptor[] = [];
    const procFallbackSingletons: CadComponent[] = [...proceduralWithoutMesh];

    for (const comp of proceduralWithMesh) {
      const geoKey = computeProceduralGeometryKey(comp);
      if (!geoKey) {
        procFallbackSingletons.push(comp);
        continue;
      }
      procComponentByName.set(comp.name, comp);
      const tf = resolveProceduralTransform(comp);
      const rgba = comp.proceduralMesh?.color ?? DEFAULT_PROCEDURAL_RGBA;
      procDescriptors.push({
        name: comp.name,
        geometryKey: geoKey,
        position: tf.position,
        rotation: tf.rotation,
        scale: tf.scale,
        color: [rgba[0], rgba[1], rgba[2]],
      });
    }

    const procResult = AssemblyClusteringEngine.cluster(procDescriptors, { minInstanceCount });
    const procScaleMap = new Map<string, Float32Array>();
    const procMetaMap = new Map<string, { representative: CadComponent; components: CadComponent[] }>();

    for (const cluster of procResult.clusters) {
      const scales = new Float32Array(cluster.count * 3);
      const clusterComps: CadComponent[] = [];
      for (let i = 0; i < cluster.count; i++) {
        const comp = procComponentByName.get(cluster.instanceNames[i]!)!;
        clusterComps.push(comp);
        const scl = resolveProceduralTransform(comp).scale;
        scales[i * 3] = scl[0];
        scales[i * 3 + 1] = scl[1];
        scales[i * 3 + 2] = scl[2];
      }
      procScaleMap.set(cluster.geometryKey, scales);
      procMetaMap.set(cluster.geometryKey, {
        representative: clusterComps[0]!,
        components: clusterComps,
      });
    }

    // Map singletons back to original CadComponent
    const singletonComps = [
      ...result.singletons.map((s) => componentByName.get(s.name)).filter((c): c is CadComponent => c !== undefined),
      ...procResult.singletons
        .map((s) => procComponentByName.get(s.name))
        .filter((c): c is CadComponent => c !== undefined),
      ...procFallbackSingletons,
    ];

    return {
      clusters: result.clusters,
      scalesByClusterKey: scaleMap,
      proceduralClusters: procResult.clusters,
      proceduralScalesByClusterKey: procScaleMap,
      proceduralMetaByClusterKey: procMetaMap,
      singletonComponents: singletonComps,
    };
  }, [components, minInstanceCount]);

  // Filter hidden singletons when assembly visibility state is provided
  const visibleSingletonComponents = useMemo(() => {
    if (!visibility) return singletonComponents;
    return singletonComponents.filter((comp) => {
      const subMeta = resolvePartSubsystemMeta(comp.name, assemblyGraph);
      const pres = resolvePartPresentation(subMeta.id, visibility, {
        isDefaultGhostable: subMeta.defaultGhostable,
        ghostNonIsolated: true,
      });
      return pres.visible;
    });
  }, [singletonComponents, visibility, assemblyGraph]);

  return (
    <group name="instanced-assembly">
      {/* GLTF Instanced clusters */}
      {clusters.map((cluster) => (
        <Suspense key={cluster.geometryKey} fallback={null}>
          <InstancedCadCluster
            cluster={cluster}
            instanceScales={scalesByClusterKey.get(cluster.geometryKey)!}
            assetBaseUrl={assetBaseUrl}
            selectedName={selectedName}
            onSelect={onSelect}
            animationController={animationController}
            assemblyGraph={assemblyGraph}
            jointValues={jointValues}
            detachedNodes={detachedNodes}
            sharedFkCacheRef={sharedFkCacheRef}
            visibility={visibility}
            enableDynamicLoD={enableDynamicLoD}
            onBvhReady={onBvhReady}
          />
        </Suspense>
      ))}

      {/* Procedural / CSG / STEP Instanced clusters */}
      {proceduralClusters.map((cluster) => {
        const meta = proceduralMetaByClusterKey.get(cluster.geometryKey);
        if (!meta) return null;
        return (
          <ProceduralInstancedClusterBatch
            key={cluster.geometryKey}
            cluster={cluster}
            instanceScales={proceduralScalesByClusterKey.get(cluster.geometryKey)!}
            representative={meta.representative}
            clusterComponents={meta.components}
            selectedName={selectedName}
            onSelect={onSelect}
            animationController={animationController}
            assemblyGraph={assemblyGraph}
            jointValues={jointValues}
            detachedNodes={detachedNodes}
            sharedFkCacheRef={sharedFkCacheRef}
            visibility={visibility}
            enableDynamicLoD={enableDynamicLoD}
            onBvhReady={onBvhReady}
          />
        );
      })}

      {/* Singletons */}
      {visibleSingletonComponents.map((comp, idx) => renderSingleton(comp, idx))}
    </group>
  );
}

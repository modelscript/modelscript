// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * BatchedStepAssembly — Renders heterogeneous STEP B-Rep solid meshes inside a
 * single `THREE.BatchedMesh` draw call, supporting per-instance transforms,
 * explosion offsets, per-instance colors, and `e.batchId` selection picking.
 */

import { useThree, type ThreeEvent } from "@react-three/fiber";
import { useCallback, useEffect, useMemo } from "react";
import * as THREE from "three";
import { HERO_BRUSHED_NORMAL_SCALE, ensureGeometryBrushedUvs, getCachedHeroPbrTextures } from "./HeroCadMaterials.js";

export interface BatchedStepSolidInput {
  id: string;
  geometry: THREE.BufferGeometry;
  color: string;
  matrix?: THREE.Matrix4 | undefined;
  position?: [number, number, number] | undefined;
}

export interface BuiltBatchedStepMesh {
  batchedMesh: THREE.BatchedMesh;
  solidIdByBatchId: Map<number, string>;
  batchIdBySolidId: Map<string, number>;
  dispose: () => void;
}

export interface BatchedStepAssemblyProps {
  solids: readonly BatchedStepSolidInput[];
  selectedId?: string | null | undefined;
  explosionFactor?: number | undefined;
  assemblyCenter?: THREE.Vector3 | readonly [number, number, number] | undefined;
  showEdges?: boolean | undefined;
  dark?: boolean | undefined;
  onSelect?: ((id: string | null) => void) | undefined;
}

const SELECTED_SOLID_COLOR = "#ffaa00";
const DEFAULT_SOLID_COLOR = "#aaaaaa";

function resolveSolidBaseMatrix(solid: BatchedStepSolidInput, out: THREE.Matrix4): THREE.Matrix4 {
  if (solid.matrix) {
    out.copy(solid.matrix);
  } else if (solid.position) {
    out.makeTranslation(solid.position[0], solid.position[1], solid.position[2]);
  } else {
    out.identity();
  }
  return out;
}

function getGeometryAttributeSignature(geo: THREE.BufferGeometry): string {
  const names = Object.keys(geo.attributes).sort();
  const parts = names.map((name) => {
    const attr = geo.getAttribute(name);
    return `${name}:${attr.itemSize}:${attr.normalized ? 1 : 0}`;
  });
  return `${geo.getIndex() ? "idx" : "nonidx"}|${parts.join(",")}`;
}

function normalizeGeometryForBatch(
  src: THREE.BufferGeometry,
  requireIndex: boolean,
  requireNormal: boolean,
  requireUv: boolean,
  allowedAttributes: readonly string[],
): { geometry: THREE.BufferGeometry; temporary: boolean } {
  const posAttr = src.getAttribute("position");
  const hasPosition = Boolean(posAttr);
  if (!hasPosition) {
    throw new Error("BatchedStepAssembly: Solid geometry is missing a 'position' attribute.");
  }

  const hasIndex = src.getIndex() !== null;
  const hasNormal = src.hasAttribute("normal");
  const hasUv = src.hasAttribute("uv");

  let extraAttr = false;
  const srcAttrNames = Object.keys(src.attributes);
  for (let i = 0; i < srcAttrNames.length; i++) {
    if (!allowedAttributes.includes(srcAttrNames[i]!)) {
      extraAttr = true;
      break;
    }
  }

  if (hasIndex === requireIndex && (!requireNormal || hasNormal) && (!requireUv || hasUv) && !extraAttr) {
    return { geometry: src, temporary: false };
  }

  const clone = new THREE.BufferGeometry();
  clone.setAttribute("position", posAttr);

  if (requireNormal) {
    if (hasNormal) {
      clone.setAttribute("normal", src.getAttribute("normal"));
    } else {
      if (hasIndex) {
        clone.setIndex(src.getIndex());
      }
      clone.computeVertexNormals();
    }
  }

  if (requireUv) {
    if (hasUv) {
      clone.setAttribute("uv", src.getAttribute("uv"));
    } else {
      ensureGeometryBrushedUvs(clone);
    }
  }

  if (requireIndex) {
    if (hasIndex) {
      clone.setIndex(src.getIndex());
    } else {
      const count = posAttr.count;
      const idxArray = count > 65535 ? new Uint32Array(count) : new Uint16Array(count);
      for (let i = 0; i < count; i++) {
        idxArray[i] = i;
      }
      clone.setIndex(new THREE.BufferAttribute(idxArray, 1));
    }
  }

  if (src.boundingBox) clone.boundingBox = src.boundingBox.clone();
  if (src.boundingSphere) clone.boundingSphere = src.boundingSphere.clone();

  return { geometry: clone, temporary: true };
}

/**
 * Merges an array of heterogeneous `THREE.BufferGeometry` solids into a single
 * `THREE.BatchedMesh` draw call, populating per-instance transforms and colors
 * and returning bidirectional `batchId <-> solidId` lookup maps.
 */
export function buildBatchedStepMesh(
  solids: readonly BatchedStepSolidInput[],
  material: THREE.Material,
): BuiltBatchedStepMesh {
  const solidIdByBatchId = new Map<number, string>();
  const batchIdBySolidId = new Map<string, number>();

  if (solids.length === 0) {
    const batchedMesh = new THREE.BatchedMesh(1, 3, 3, material);
    return {
      batchedMesh,
      solidIdByBatchId,
      batchIdBySolidId,
      dispose: () => {
        batchedMesh.dispose();
      },
    };
  }

  // Determine uniform attribute/index schema across all heterogeneous geometries
  let anyIndex = false;
  let anyNormal = false;
  let anyUv = false;
  let firstSig: string | null = null;
  let allSameSchema = true;

  for (let i = 0; i < solids.length; i++) {
    const geo = solids[i]!.geometry;
    if (geo.getIndex() !== null) anyIndex = true;
    if (geo.hasAttribute("normal")) anyNormal = true;
    if (geo.hasAttribute("uv")) anyUv = true;
    const sig = getGeometryAttributeSignature(geo);
    if (firstSig === null) {
      firstSig = sig;
    } else if (firstSig !== sig) {
      allSameSchema = false;
    }
  }

  const allowedAttributes = ["position"];
  if (anyNormal) allowedAttributes.push("normal");
  if (anyUv) allowedAttributes.push("uv");

  const uniqueGeometries: THREE.BufferGeometry[] = [];
  const normByInputGeo = new Map<THREE.BufferGeometry, { geometry: THREE.BufferGeometry; temporary: boolean }>();
  let totalVertexCount = 0;
  let totalIndexCount = 0;

  for (let i = 0; i < solids.length; i++) {
    const srcGeo = solids[i]!.geometry;
    if (normByInputGeo.has(srcGeo)) continue;

    const normalized = allSameSchema
      ? { geometry: srcGeo, temporary: false }
      : normalizeGeometryForBatch(srcGeo, anyIndex, anyNormal, anyUv, allowedAttributes);

    normByInputGeo.set(srcGeo, normalized);
    uniqueGeometries.push(srcGeo);

    const pos = normalized.geometry.getAttribute("position");
    totalVertexCount += pos ? pos.count : 0;
    const idx = normalized.geometry.getIndex();
    totalIndexCount += idx ? idx.count : 0;
  }

  const batchedMesh = new THREE.BatchedMesh(
    Math.max(1, solids.length),
    Math.max(1, totalVertexCount),
    Math.max(1, totalIndexCount),
    material,
  );

  const geometryIdByInputGeo = new Map<THREE.BufferGeometry, number>();
  for (let i = 0; i < uniqueGeometries.length; i++) {
    const srcGeo = uniqueGeometries[i]!;
    const entry = normByInputGeo.get(srcGeo)!;
    const geoId = batchedMesh.addGeometry(entry.geometry);
    geometryIdByInputGeo.set(srcGeo, geoId);
    if (entry.temporary) {
      entry.geometry.dispose();
    }
  }

  const scratchMatrix = new THREE.Matrix4();
  const scratchColor = new THREE.Color();

  for (let i = 0; i < solids.length; i++) {
    const solid = solids[i]!;
    const geoId = geometryIdByInputGeo.get(solid.geometry)!;
    const batchId = batchedMesh.addInstance(geoId);

    resolveSolidBaseMatrix(solid, scratchMatrix);
    batchedMesh.setMatrixAt(batchId, scratchMatrix);

    scratchColor.set(solid.color || DEFAULT_SOLID_COLOR);
    batchedMesh.setColorAt(batchId, scratchColor);

    solidIdByBatchId.set(batchId, solid.id);
    batchIdBySolidId.set(solid.id, batchId);
  }

  batchedMesh.computeBoundingBox();
  batchedMesh.computeBoundingSphere();

  return {
    batchedMesh,
    solidIdByBatchId,
    batchIdBySolidId,
    dispose: () => {
      batchedMesh.dispose();
    },
  };
}

function resolveAssemblyCenterTuple(
  center: THREE.Vector3 | readonly [number, number, number] | undefined,
): [number, number, number] {
  if (!center) return [0, 0, 0];
  if (Array.isArray(center)) {
    return [center[0] ?? 0, center[1] ?? 0, center[2] ?? 0];
  }
  const vec = center as THREE.Vector3;
  return [vec.x, vec.y, vec.z];
}

function computeSolidExplodedPosition(
  solid: BatchedStepSolidInput,
  baseMatrix: THREE.Matrix4,
  centerX: number,
  centerY: number,
  centerZ: number,
  explosionFactor: number,
  outVec: THREE.Vector3,
): THREE.Vector3 {
  if (!solid.geometry.boundingSphere) {
    solid.geometry.computeBoundingSphere();
  }
  const localCenter = solid.geometry.boundingSphere?.center;
  if (localCenter) {
    outVec.copy(localCenter).applyMatrix4(baseMatrix);
  } else {
    outVec.setFromMatrixPosition(baseMatrix);
  }
  outVec.set(
    (outVec.x - centerX) * explosionFactor,
    (outVec.y - centerY) * explosionFactor,
    (outVec.z - centerZ) * explosionFactor,
  );
  return outVec;
}

function BatchedStepEdges({
  solids,
  selectedId,
  explosionFactor,
  assemblyCenter,
  dark,
}: {
  solids: readonly BatchedStepSolidInput[];
  selectedId?: string | null | undefined;
  explosionFactor: number;
  assemblyCenter?: THREE.Vector3 | readonly [number, number, number] | undefined;
  dark: boolean;
}) {
  const edgeItems = useMemo(() => {
    const [cx, cy, cz] = resolveAssemblyCenterTuple(assemblyCenter);
    const baseMat = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const delta = new THREE.Vector3();

    return solids.map((solid) => {
      resolveSolidBaseMatrix(solid, baseMat);
      baseMat.decompose(pos, quat, scale);
      if (explosionFactor !== 0) {
        computeSolidExplodedPosition(solid, baseMat, cx, cy, cz, explosionFactor, delta);
        pos.add(delta);
      }
      const edgesGeo = new THREE.EdgesGeometry(solid.geometry, 24);
      return {
        id: solid.id,
        edgesGeo,
        position: [pos.x, pos.y, pos.z] as [number, number, number],
        quaternion: [quat.x, quat.y, quat.z, quat.w] as [number, number, number, number],
        scale: [scale.x, scale.y, scale.z] as [number, number, number],
      };
    });
  }, [solids, explosionFactor, assemblyCenter]);

  useEffect(() => {
    return () => {
      for (const item of edgeItems) {
        item.edgesGeo.dispose();
      }
    };
  }, [edgeItems]);

  return (
    <group name="batched-step-edges">
      {edgeItems.map((item) => (
        <lineSegments
          key={item.id}
          geometry={item.edgesGeo}
          position={item.position}
          quaternion={item.quaternion}
          scale={item.scale}
        >
          <lineBasicMaterial
            color={item.id === selectedId ? "#ffe082" : dark ? "#94a3b8" : "#1e293b"}
            transparent
            opacity={0.55}
          />
        </lineSegments>
      ))}
    </group>
  );
}

/**
 * R3F component rendering an entire STEP assembly inside a single `THREE.BatchedMesh`,
 * updating explosion offsets and selection highlight colors in-place without rebuilding
 * the underlying GPU batch.
 */
export function BatchedStepAssembly({
  solids,
  selectedId,
  explosionFactor = 0,
  assemblyCenter,
  showEdges = false,
  dark = false,
  onSelect,
}: BatchedStepAssemblyProps) {
  const { gl } = useThree();
  const pbr = useMemo(() => getCachedHeroPbrTextures(gl), [gl]);

  const material = useMemo(
    () =>
      new THREE.MeshPhysicalMaterial({
        color: "#ffffff",
        normalMap: pbr.normal,
        normalScale: HERO_BRUSHED_NORMAL_SCALE,
        roughnessMap: pbr.roughness,
        roughness: 0.34,
        metalness: 0.55,
        clearcoat: 0.18,
        clearcoatRoughness: 0.28,
        side: THREE.DoubleSide,
      }),
    [pbr],
  );

  useEffect(() => {
    return () => {
      material.dispose();
    };
  }, [material]);

  const batchResult = useMemo(() => {
    const built = buildBatchedStepMesh(solids, material);
    built.batchedMesh.castShadow = true;
    built.batchedMesh.receiveShadow = true;
    return built;
  }, [solids, material]);

  useEffect(() => {
    return () => {
      batchResult.dispose();
    };
  }, [batchResult]);

  // Dynamically update explosion transform offsets without rebuilding BatchedMesh
  useEffect(() => {
    const [cx, cy, cz] = resolveAssemblyCenterTuple(assemblyCenter);
    const baseMat = new THREE.Matrix4();
    const explodedMat = new THREE.Matrix4();
    const delta = new THREE.Vector3();

    for (let i = 0; i < solids.length; i++) {
      const solid = solids[i]!;
      const batchId = batchResult.batchIdBySolidId.get(solid.id);
      if (batchId === undefined) continue;

      resolveSolidBaseMatrix(solid, baseMat);
      explodedMat.copy(baseMat);

      if (explosionFactor !== 0) {
        computeSolidExplodedPosition(solid, baseMat, cx, cy, cz, explosionFactor, delta);
        explodedMat.elements[12] = explodedMat.elements[12]! + delta.x;
        explodedMat.elements[13] = explodedMat.elements[13]! + delta.y;
        explodedMat.elements[14] = explodedMat.elements[14]! + delta.z;
      }

      batchResult.batchedMesh.setMatrixAt(batchId, explodedMat);
    }

    batchResult.batchedMesh.computeBoundingBox();
    batchResult.batchedMesh.computeBoundingSphere();
  }, [batchResult, solids, explosionFactor, assemblyCenter]);

  // Dynamically update selection highlight colors without rebuilding BatchedMesh
  useEffect(() => {
    const scratchColor = new THREE.Color();
    for (let i = 0; i < solids.length; i++) {
      const solid = solids[i]!;
      const batchId = batchResult.batchIdBySolidId.get(solid.id);
      if (batchId === undefined) continue;

      scratchColor.set(solid.id === selectedId ? SELECTED_SOLID_COLOR : solid.color || DEFAULT_SOLID_COLOR);
      batchResult.batchedMesh.setColorAt(batchId, scratchColor);
    }
  }, [batchResult, solids, selectedId]);

  const handleClick = useCallback(
    (e: ThreeEvent<MouseEvent>) => {
      e.stopPropagation();
      if (typeof e.batchId === "number") {
        const solidId = batchResult.solidIdByBatchId.get(e.batchId) ?? null;
        onSelect?.(solidId);
      }
    },
    [batchResult, onSelect],
  );

  return (
    <>
      <primitive object={batchResult.batchedMesh} onClick={handleClick} />
      {showEdges && (
        <BatchedStepEdges
          solids={solids}
          selectedId={selectedId}
          explosionFactor={explosionFactor}
          assemblyCenter={assemblyCenter}
          dark={dark}
        />
      )}
    </>
  );
}

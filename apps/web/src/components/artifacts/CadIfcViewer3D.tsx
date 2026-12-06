// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import {
  applyIfcPlacementTransform,
  extractParamList,
  extractParamNumber,
  extractParamRef,
  extractParamString,
  resizeIfcElement,
  type IfcClashReportItem,
  type IfcDocumentIndex,
  type IfcEntityRecord,
  type IfcSerializedMesh,
  type IfcVerificationWitness,
} from "@modelscript/ifc";
import { Button, Text } from "@primer/react";
import { Html } from "@react-three/drei";
import { Canvas, useThree, type ThreeEvent } from "@react-three/fiber";
import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import type { OrbitControls as OrbitControlsImpl } from "three-stdlib";
import SafeOrbitControls from "./SafeOrbitControls";

export interface CadIfcViewer3DProps {
  ifcText: string;
  index: IfcDocumentIndex;
  meshes: IfcSerializedMesh[];
  clashes: IfcClashReportItem[];
  witnesses: IfcVerificationWitness[];
  isDark?: boolean | undefined;
  isFullScreen?: boolean | undefined;
  selectedEntityId?: number | null | undefined;
  onSelectEntity?: ((entityId: number | null) => void) | undefined;
  onApplySourceEdit?: ((nextIfcText: string) => void) | undefined;
  onAutoRepair?: (() => void) | undefined;
  onInspectProperties?: ((entityId: number) => void) | undefined;
  canUndo?: boolean | undefined;
  onUndo?: (() => void) | undefined;
  onResetEdits?: (() => void) | undefined;
  hasUnsavedEdits?: boolean | undefined;
}

interface BuiltIfcMesh {
  mesh: IfcSerializedMesh;
  geometry: THREE.BufferGeometry;
  categoryStyle: {
    color: string;
    opacity: number;
    transparent: boolean;
  };
  nativeColor: string;
}

interface StoreyOption {
  id: number;
  name: string;
  elevationM?: number | undefined;
}

interface SceneBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  centerWorld: [number, number, number];
  radius: number;
}

interface ElementDimensions {
  width: number;
  height: number;
  depth: number;
}

const NUDGE_STEPS = [0.05, 0.1, 0.25, 0.5, 1.0] as const;

function resolveCategoryStyle(
  ifcType: string,
  isDark: boolean,
): { color: string; opacity: number; transparent: boolean } {
  const upper = ifcType.toUpperCase();
  if (upper.startsWith("IFCWINDOW")) {
    return { color: "#38bdf8", opacity: 0.48, transparent: true };
  }
  if (upper.startsWith("IFCDOOR")) {
    return { color: "#d97706", opacity: 0.96, transparent: false };
  }
  if (upper.startsWith("IFCWALL") || upper.startsWith("IFCCURTAINWALL")) {
    return { color: isDark ? "#cbd5e1" : "#94a3b8", opacity: 1, transparent: false };
  }
  if (upper.startsWith("IFCSLAB") || upper.startsWith("IFCROOF") || upper.startsWith("IFCFOOTING")) {
    return { color: isDark ? "#64748b" : "#788596", opacity: 1, transparent: false };
  }
  if (upper.startsWith("IFCCOLUMN") || upper.startsWith("IFCBEAM") || upper.startsWith("IFCMEMBER")) {
    return { color: "#6366f1", opacity: 1, transparent: false };
  }
  if (
    upper.startsWith("IFCDUCT") ||
    upper.startsWith("IFCPIPE") ||
    upper.startsWith("IFCCABLE") ||
    upper.startsWith("IFCFLOW")
  ) {
    return { color: "#06b6d4", opacity: 1, transparent: false };
  }
  if (upper.startsWith("IFCSTAIR") || upper.startsWith("IFCRAMP") || upper.startsWith("IFCRAILING")) {
    return { color: "#a78bfa", opacity: 1, transparent: false };
  }
  if (upper.startsWith("IFCFURNISHING") || upper.startsWith("IFCFURNITURE")) {
    return { color: "#10b981", opacity: 1, transparent: false };
  }
  return { color: isDark ? "#94a3b8" : "#64748b", opacity: 1, transparent: false };
}

function rgbTupleToHex(rgb: readonly [number, number, number]): string {
  const r = Number.isFinite(rgb[0]) ? Math.min(1, Math.max(0, rgb[0])) : 0.6;
  const g = Number.isFinite(rgb[1]) ? Math.min(1, Math.max(0, rgb[1])) : 0.65;
  const b = Number.isFinite(rgb[2]) ? Math.min(1, Math.max(0, rgb[2])) : 0.7;
  return `#${new THREE.Color(r, g, b).getHexString()}`;
}

function computeSceneBounds(meshes: readonly IfcSerializedMesh[]): SceneBounds {
  if (meshes.length === 0) {
    return {
      minX: -5,
      maxX: 5,
      minY: -5,
      maxY: 5,
      minZ: 0,
      maxZ: 3.5,
      centerWorld: [0, 1.75, 0],
      radius: 8,
    };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const m of meshes) {
    const [x0, y0, z0] = m.aabb.min;
    const [x1, y1, z1] = m.aabb.max;
    if (x0 < minX) minX = x0;
    if (x1 > maxX) maxX = x1;
    if (y0 < minY) minY = y0;
    if (y1 > maxY) maxY = y1;
    if (z0 < minZ) minZ = z0;
    if (z1 > maxZ) maxZ = z1;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    return {
      minX: -5,
      maxX: 5,
      minY: -5,
      maxY: 5,
      minZ: 0,
      maxZ: 3.5,
      centerWorld: [0, 1.75, 0],
      radius: 8,
    };
  }

  // Group uses rotation={[-Math.PI / 2, 0, 0]}, so IFC (x, y, z) -> Three.js (x, z, -y)
  const cx = (minX + maxX) * 0.5;
  const cy = (minZ + maxZ) * 0.5;
  const cz = -((minY + maxY) * 0.5);
  const span = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  const radius = Math.max(1.5, span * 0.55);

  return {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    centerWorld: [cx, cy, cz],
    radius,
  };
}

function extractEntityLabel(ent: IfcEntityRecord): string {
  return extractParamString(ent.args[2]) ?? extractParamString(ent.args[1]) ?? `#${ent.id}`;
}

function extractInitialElementDimensions(
  index: IfcDocumentIndex,
  entity: IfcEntityRecord | undefined,
  mesh: IfcSerializedMesh | undefined,
): ElementDimensions {
  const scale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
  let width = mesh ? Math.max(0.05, mesh.aabb.max[0] - mesh.aabb.min[0]) : 1.0;
  let height = mesh ? Math.max(0.05, mesh.aabb.max[2] - mesh.aabb.min[2]) : 2.1;
  let depth = mesh ? Math.max(0.05, mesh.aabb.max[1] - mesh.aabb.min[1]) : 0.2;

  if (!entity) {
    return { width, height, depth };
  }

  const isDoorOrWindow =
    entity.type === "IFCDOOR" ||
    entity.type === "IFCDOORSTANDARDCASE" ||
    entity.type === "IFCWINDOW" ||
    entity.type === "IFCWINDOWSTANDARDCASE";

  if (isDoorOrWindow) {
    const overallHeight = extractParamNumber(entity.args[8]);
    const overallWidth = extractParamNumber(entity.args[9]);
    if (overallHeight !== undefined && overallHeight > 0) {
      height = overallHeight * scale;
    }
    if (overallWidth !== undefined && overallWidth > 0) {
      width = overallWidth * scale;
    }
  }

  const shapeId = extractParamRef(entity.args[6]);
  const shapeEnt = shapeId !== undefined ? index.entitiesById.get(shapeId) : undefined;
  if (shapeEnt) {
    for (const repRef of extractParamList(shapeEnt.args[2])) {
      const repId = extractParamRef(repRef);
      const repEnt = repId !== undefined ? index.entitiesById.get(repId) : undefined;
      if (!repEnt) continue;
      for (const itemRef of extractParamList(repEnt.args[3])) {
        const itemId = extractParamRef(itemRef);
        const itemEnt = itemId !== undefined ? index.entitiesById.get(itemId) : undefined;
        if (!itemEnt) continue;
        if (itemEnt.type === "IFCEXTRUDEDAREASOLID" || itemEnt.type === "IFCEXTRUDEDAREASOLIDTAPERED") {
          const extDepth = extractParamNumber(itemEnt.args[3]);
          if (extDepth !== undefined && extDepth > 0) {
            depth = extDepth * scale;
          }
          const profileId = extractParamRef(itemEnt.args[0]);
          const profileEnt = profileId !== undefined ? index.entitiesById.get(profileId) : undefined;
          if (
            profileEnt &&
            (profileEnt.type === "IFCRECTANGLEPROFILEDEF" || profileEnt.type === "IFCRECTANGLEHOLLOWPROFILEDEF")
          ) {
            const xDim = extractParamNumber(profileEnt.args[3]);
            const yDim = extractParamNumber(profileEnt.args[4]);
            if (xDim !== undefined && xDim > 0) width = xDim * scale;
            if (!isDoorOrWindow && yDim !== undefined && yDim > 0) height = yDim * scale;
          }
          break;
        }
      }
    }
  }

  return {
    width: Number(width.toFixed(3)),
    height: Number(height.toFixed(3)),
    depth: Number(depth.toFixed(3)),
  };
}

const INSTANCING_MIN_GROUP_SIZE = 3;
const TOPOLOGY_QUANTIZE_SCALE = 10000; // 0.1 mm quantization for FNV-1a vertex hash
const TOPOLOGY_VERTEX_EPSILON = 1e-4;

interface MeshTopologyRecord {
  canonicalId: string;
  anchor: [number, number, number];
}

interface InstancedBatchGroup {
  key: string;
  localGeometry: THREE.BufferGeometry;
  maxCount: number;
  transparent: boolean;
  opacity: number;
  allItems: BuiltIfcMesh[];
}

/** Computes a translation-invariant topology signature and anchor vertex for an IFC mesh. */
function computeTopologySignature(
  mesh: IfcSerializedMesh,
): { signature: string; anchor: [number, number, number] } | null {
  const { vertices, indices } = mesh;
  const vLen = vertices.length;
  if (vLen < 9 || vLen % 3 !== 0) return null;

  const ax = vertices[0]!;
  const ay = vertices[1]!;
  const az = vertices[2]!;
  if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)) return null;

  // FNV-1a 32-bit hash over vertex count, index count, index buffer, and relative vertices
  let h = 0x811c9dc5;
  const mix = (val: number): void => {
    h ^= val | 0;
    h = Math.imul(h, 0x01000193);
  };

  const iLen = indices.length;
  mix(vLen);
  mix(iLen);
  for (let i = 0; i < iLen; i++) {
    mix(indices[i]!);
  }
  for (let i = 0; i < vLen; i += 3) {
    mix(Math.round((vertices[i]! - ax) * TOPOLOGY_QUANTIZE_SCALE));
    mix(Math.round((vertices[i + 1]! - ay) * TOPOLOGY_QUANTIZE_SCALE));
    mix(Math.round((vertices[i + 2]! - az) * TOPOLOGY_QUANTIZE_SCALE));
  }

  return {
    signature: `${vLen}:${iLen}:${(h >>> 0).toString(16)}`,
    anchor: [ax, ay, az],
  };
}

/** Verifies exact index and relative vertex coordinate equality to eliminate hash collisions. */
function matchesRelativeTopology(
  a: IfcSerializedMesh,
  aAnchor: [number, number, number],
  b: IfcSerializedMesh,
  bAnchor: [number, number, number],
): boolean {
  if (a.vertices.length !== b.vertices.length || a.indices.length !== b.indices.length) {
    return false;
  }
  for (let i = 0; i < a.indices.length; i++) {
    if (a.indices[i] !== b.indices[i]) return false;
  }
  for (let i = 0; i < a.vertices.length; i += 3) {
    if (
      Math.abs(a.vertices[i]! - aAnchor[0] - (b.vertices[i]! - bAnchor[0])) > TOPOLOGY_VERTEX_EPSILON ||
      Math.abs(a.vertices[i + 1]! - aAnchor[1] - (b.vertices[i + 1]! - bAnchor[1])) > TOPOLOGY_VERTEX_EPSILON ||
      Math.abs(a.vertices[i + 2]! - aAnchor[2] - (b.vertices[i + 2]! - bAnchor[2])) > TOPOLOGY_VERTEX_EPSILON
    ) {
      return false;
    }
  }
  return true;
}

/** Builds a shared local-space BufferGeometry shifted by `-anchor` for GPU instancing. */
function buildLocalBufferGeometry(mesh: IfcSerializedMesh, anchor: [number, number, number]): THREE.BufferGeometry {
  const localPositions = new Float32Array(mesh.vertices.length);
  for (let i = 0; i < mesh.vertices.length; i += 3) {
    localPositions[i] = mesh.vertices[i]! - anchor[0];
    localPositions[i + 1] = mesh.vertices[i + 1]! - anchor[1];
    localPositions[i + 2] = mesh.vertices[i + 2]! - anchor[2];
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(localPositions, 3));
  if (mesh.normals.length === mesh.vertices.length && mesh.normals.length > 0) {
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(mesh.normals, 3));
  } else {
    geo.computeVertexNormals();
  }
  if (mesh.indices.length > 0) {
    geo.setIndex(new THREE.Uint32BufferAttribute(mesh.indices, 1));
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/** Renders a homogeneous topology group of IFC elements in a single GPU InstancedMesh draw call. */
const IfcInstancedBatch: React.FC<{
  batch: InstancedBatchGroup;
  instances: BuiltIfcMesh[];
  topologyIndex: ReadonlyMap<number, MeshTopologyRecord>;
  useCategoryColors: boolean;
  clipPlanes: THREE.Plane[];
  onSelectEntity?: ((entityId: number | null) => void) | undefined;
  onHoverEntity: (entityId: number | null, batchInstanceIds: ReadonlySet<number>) => void;
}> = ({ batch, instances, topologyIndex, useCategoryColors, clipPlanes, onSelectEntity, onHoverEntity }) => {
  const meshRef = useRef<THREE.InstancedMesh | null>(null);
  const instanceIdSet = useMemo(() => new Set(instances.map((item) => item.mesh.id)), [instances]);

  useLayoutEffect(() => {
    const instMesh = meshRef.current;
    if (!instMesh) return;

    instMesh.count = instances.length;
    const mat = new THREE.Matrix4();
    const col = new THREE.Color();

    for (let i = 0; i < instances.length; i++) {
      const item = instances[i]!;
      const anchor = topologyIndex.get(item.mesh.id)?.anchor ?? [0, 0, 0];
      mat.makeTranslation(anchor[0], anchor[1], anchor[2]);
      instMesh.setMatrixAt(i, mat);

      const hex = useCategoryColors ? item.categoryStyle.color : item.nativeColor;
      col.set(hex);
      instMesh.setColorAt(i, col);
    }

    instMesh.instanceMatrix.needsUpdate = true;
    if (instMesh.instanceColor) {
      instMesh.instanceColor.needsUpdate = true;
    }
    instMesh.computeBoundingBox();
    instMesh.computeBoundingSphere();
  }, [instances, topologyIndex, useCategoryColors]);

  return (
    <instancedMesh
      ref={meshRef}
      args={[batch.localGeometry, undefined, batch.maxCount]}
      count={instances.length}
      castShadow
      receiveShadow
      onClick={(e: ThreeEvent<MouseEvent>) => {
        e.stopPropagation();
        if (e.instanceId === undefined) return;
        const target = instances[e.instanceId];
        if (target) onSelectEntity?.(target.mesh.id);
      }}
      onPointerMove={(e: ThreeEvent<PointerEvent>) => {
        e.stopPropagation();
        if (e.instanceId === undefined) return;
        const target = instances[e.instanceId];
        if (target) onHoverEntity(target.mesh.id, instanceIdSet);
      }}
      onPointerOut={() => {
        onHoverEntity(null, instanceIdSet);
      }}
    >
      <meshStandardMaterial
        color="#ffffff"
        roughness={0.55}
        metalness={0.08}
        transparent={batch.transparent}
        opacity={batch.opacity}
        clippingPlanes={clipPlanes}
        clipShadows
        side={THREE.DoubleSide}
      />
    </instancedMesh>
  );
};

/** Frames camera once on initial bounds or when `fitTrigger` increments. */
const CameraAutoFramer: React.FC<{
  bounds: SceneBounds;
  controlsRef: React.RefObject<OrbitControlsImpl | null>;
  fitTrigger: number;
}> = ({ bounds, controlsRef, fitTrigger }) => {
  const { camera } = useThree();
  const hasFramedRef = useRef<boolean>(false);
  const lastFitTriggerRef = useRef<number>(fitTrigger);

  useEffect(() => {
    const shouldFit = !hasFramedRef.current || lastFitTriggerRef.current !== fitTrigger;
    if (!shouldFit) return;
    hasFramedRef.current = true;
    lastFitTriggerRef.current = fitTrigger;

    const [cx, cy, cz] = bounds.centerWorld;
    const dist = Math.max(4, bounds.radius * 2.1);
    camera.position.set(cx + dist * 0.72, cy + dist * 0.56, cz + dist * 0.72);
    camera.lookAt(cx, cy, cz);
    camera.updateProjectionMatrix();

    if (controlsRef.current) {
      controlsRef.current.target.set(cx, cy, cz);
      controlsRef.current.update();
    }
  }, [bounds, camera, controlsRef, fitTrigger]);

  return null;
};

export const CadIfcViewer3D: React.FC<CadIfcViewer3DProps> = ({
  ifcText,
  index,
  meshes,
  clashes,
  witnesses,
  isDark = true,
  isFullScreen = false,
  selectedEntityId = null,
  onSelectEntity,
  onApplySourceEdit,
  onAutoRepair,
  onInspectProperties,
  canUndo = false,
  onUndo,
  onResetEdits,
  hasUnsavedEdits = false,
}) => {
  const controlsRef = useRef<OrbitControlsImpl | null>(null);

  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [hiddenStoreyIds, setHiddenStoreyIds] = useState<Record<number, boolean>>({});
  const [useCategoryColors, setUseCategoryColors] = useState<boolean>(true);
  const [showClashes, setShowClashes] = useState<boolean>(true);
  const [showWitnesses, setShowWitnesses] = useState<boolean>(true);
  const [fitTrigger, setFitTrigger] = useState<number>(0);

  // Horizontal section cut plane state (clips IFC Z elevation via world Y plane)
  const bounds = useMemo(() => computeSceneBounds(meshes), [meshes]);
  const [sectionEnabled, setSectionEnabled] = useState<boolean>(false);
  const [sectionHeightM, setSectionHeightM] = useState<number>(() => Number((bounds.maxZ + 0.1).toFixed(2)));

  // Parametric gizmo / writeback controls state
  const [nudgeStepM, setNudgeStepM] = useState<number>(0.25);
  const [widthInput, setWidthInput] = useState<string>("");
  const [heightInput, setHeightInput] = useState<string>("");
  const [depthInput, setDepthInput] = useState<string>("");
  const [writebackStatus, setWritebackStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Keep sectionHeightM clamped when model bounds change significantly
  useEffect(() => {
    setSectionHeightM((prev) => {
      const min = bounds.minZ - 0.1;
      const max = bounds.maxZ + 0.2;
      if (prev < min || prev > max) {
        return Number(((bounds.minZ + bounds.maxZ) * 0.5).toFixed(2));
      }
      return prev;
    });
  }, [bounds.minZ, bounds.maxZ]);

  const storeys = useMemo<StoreyOption[]>(() => {
    const out: StoreyOption[] = [];
    const seen = new Set<number>();
    for (const ent of index.entitiesByType.get("IFCBUILDINGSTOREY") ?? []) {
      seen.add(ent.id);
      const elevRaw = extractParamNumber(ent.args[9]);
      const scale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
      out.push({
        id: ent.id,
        name: extractEntityLabel(ent),
        elevationM: elevRaw !== undefined ? elevRaw * scale : undefined,
      });
    }
    for (const m of meshes) {
      if (m.storeyId !== undefined && !seen.has(m.storeyId)) {
        seen.add(m.storeyId);
        out.push({ id: m.storeyId, name: `Storey #${m.storeyId}` });
      }
    }
    return out;
  }, [index, meshes]);

  const builtMeshes = useMemo<BuiltIfcMesh[]>(() => {
    return meshes.map((m) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(m.vertices, 3));
      if (m.normals.length === m.vertices.length && m.normals.length > 0) {
        geo.setAttribute("normal", new THREE.Float32BufferAttribute(m.normals, 3));
      } else {
        geo.computeVertexNormals();
      }
      if (m.indices.length > 0) {
        geo.setIndex(new THREE.Uint32BufferAttribute(m.indices, 1));
      }
      geo.computeBoundingBox();
      geo.computeBoundingSphere();

      return {
        mesh: m,
        geometry: geo,
        categoryStyle: resolveCategoryStyle(m.ifcType, isDark),
        nativeColor: rgbTupleToHex(m.color),
      };
    });
  }, [meshes, isDark]);

  // Dispose BufferGeometries whenever meshes re-tessellate
  useEffect(() => {
    return () => {
      for (const item of builtMeshes) {
        item.geometry.dispose();
      }
    };
  }, [builtMeshes]);

  // Shared unit wireframe geometry for AABB clash and witness overlays
  const unitBoxEdges = useMemo(() => {
    const box = new THREE.BoxGeometry(1, 1, 1);
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    return edges;
  }, []);

  useEffect(() => {
    return () => {
      unitBoxEdges.dispose();
    };
  }, [unitBoxEdges]);

  const visibleMeshes = useMemo(() => {
    return builtMeshes.filter((item) => {
      const sid = item.mesh.storeyId;
      if (sid !== undefined && hiddenStoreyIds[sid]) return false;
      return true;
    });
  }, [builtMeshes, hiddenStoreyIds]);

  // Pre-compute collision-free translation-invariant topology descriptors per mesh
  const topologyIndex = useMemo<Map<number, MeshTopologyRecord>>(() => {
    const map = new Map<number, MeshTopologyRecord>();
    const buckets = new Map<
      string,
      Array<{ canonicalId: string; mesh: IfcSerializedMesh; anchor: [number, number, number] }>
    >();

    for (const m of meshes) {
      const sig = computeTopologySignature(m);
      if (!sig) continue;
      let reps = buckets.get(sig.signature);
      if (!reps) {
        reps = [];
        buckets.set(sig.signature, reps);
      }
      let matchedId: string | undefined;
      for (const rep of reps) {
        if (matchesRelativeTopology(rep.mesh, rep.anchor, m, sig.anchor)) {
          matchedId = rep.canonicalId;
          break;
        }
      }
      if (!matchedId) {
        matchedId = `${sig.signature}#${reps.length}`;
        reps.push({ canonicalId: matchedId, mesh: m, anchor: sig.anchor });
      }
      map.set(m.id, { canonicalId: matchedId, anchor: sig.anchor });
    }
    return map;
  }, [meshes]);

  // Partition visible meshes into GPU InstancedMesh batches (size >= 3) and singletons
  const { instancedBatches, baseSingletons } = useMemo(() => {
    const groups = new Map<string, { transparent: boolean; opacity: number; items: BuiltIfcMesh[] }>();
    const singletons: BuiltIfcMesh[] = [];

    for (const item of visibleMeshes) {
      const topo = topologyIndex.get(item.mesh.id);
      if (!topo) {
        singletons.push(item);
        continue;
      }
      const transparent = useCategoryColors ? item.categoryStyle.transparent : false;
      const opacity = useCategoryColors ? item.categoryStyle.opacity : 1;
      const key = `${topo.canonicalId}|${transparent ? 1 : 0}|${opacity}`;
      let group = groups.get(key);
      if (!group) {
        group = { transparent, opacity, items: [] };
        groups.set(key, group);
      }
      group.items.push(item);
    }

    const batches: InstancedBatchGroup[] = [];
    for (const [key, group] of groups) {
      if (group.items.length < INSTANCING_MIN_GROUP_SIZE) {
        for (const item of group.items) singletons.push(item);
        continue;
      }
      const templateItem = group.items[0]!;
      const anchor = topologyIndex.get(templateItem.mesh.id)?.anchor ?? [0, 0, 0];
      const localGeometry = buildLocalBufferGeometry(templateItem.mesh, anchor);
      batches.push({
        key,
        localGeometry,
        maxCount: group.items.length,
        transparent: group.transparent,
        opacity: group.opacity,
        allItems: group.items,
      });
    }

    return { instancedBatches: batches, baseSingletons: singletons };
  }, [visibleMeshes, topologyIndex, useCategoryColors]);

  useEffect(() => {
    return () => {
      for (const batch of instancedBatches) {
        batch.localGeometry.dispose();
      }
    };
  }, [instancedBatches]);

  // Keep selected/hovered meshes as individual clickable <mesh> elements for seamless gizmo writeback
  const { activeBatches, individualMeshes } = useMemo(() => {
    const singles = [...baseSingletons];
    const batches: Array<{ batch: InstancedBatchGroup; instances: BuiltIfcMesh[] }> = [];

    for (const batch of instancedBatches) {
      const activeInstances: BuiltIfcMesh[] = [];
      for (const item of batch.allItems) {
        if (item.mesh.id === selectedEntityId || item.mesh.id === hoveredId) {
          singles.push(item);
        } else {
          activeInstances.push(item);
        }
      }
      if (activeInstances.length > 0) {
        batches.push({ batch, instances: activeInstances });
      }
    }

    return { activeBatches: batches, individualMeshes: singles };
  }, [instancedBatches, baseSingletons, selectedEntityId, hoveredId]);

  const handleInstancedHover = useCallback((entityId: number | null, batchInstanceIds: ReadonlySet<number>) => {
    if (entityId !== null) {
      setHoveredId(entityId);
    } else {
      setHoveredId((cur) => (cur !== null && batchInstanceIds.has(cur) ? null : cur));
    }
  }, []);

  const clipPlanes = useMemo<THREE.Plane[]>(() => {
    if (!sectionEnabled) return [];
    // World Y corresponds to IFC Z elevation; normal (0, -1, 0) keeps Y <= sectionHeightM
    return [new THREE.Plane(new THREE.Vector3(0, -1, 0), sectionHeightM)];
  }, [sectionEnabled, sectionHeightM]);

  const failingWitnessMeshOverlays = useMemo(() => {
    const map = new Map<number, { mesh: IfcSerializedMesh; ruleIds: string[]; messages: string[] }>();
    const meshById = new Map<number, IfcSerializedMesh>();
    for (const m of meshes) meshById.set(m.id, m);

    for (const w of witnesses) {
      if (w.passed) continue;
      for (const eid of w.entityIds) {
        const mesh = meshById.get(eid);
        if (!mesh) continue;
        const existing = map.get(eid);
        if (existing) {
          if (!existing.ruleIds.includes(w.ruleId)) existing.ruleIds.push(w.ruleId);
          existing.messages.push(w.message);
        } else {
          map.set(eid, { mesh, ruleIds: [w.ruleId], messages: [w.message] });
        }
      }
    }
    return Array.from(map.values());
  }, [meshes, witnesses]);

  const selectedEntity = useMemo(
    () =>
      selectedEntityId !== null && selectedEntityId !== undefined
        ? index.entitiesById.get(selectedEntityId)
        : undefined,
    [index, selectedEntityId],
  );
  const selectedMesh = useMemo(
    () =>
      selectedEntityId !== null && selectedEntityId !== undefined
        ? meshes.find((m) => m.id === selectedEntityId)
        : undefined,
    [meshes, selectedEntityId],
  );

  // Sync dimension inputs whenever selection or model changes
  useEffect(() => {
    if (!selectedEntity && !selectedMesh) {
      setWidthInput("");
      setHeightInput("");
      setDepthInput("");
      return;
    }
    const dims = extractInitialElementDimensions(index, selectedEntity, selectedMesh);
    setWidthInput(String(dims.width));
    setHeightInput(String(dims.height));
    setDepthInput(String(dims.depth));
  }, [index, selectedEntity, selectedMesh]);

  const handleToggleStorey = useCallback((storeyId: number) => {
    setHiddenStoreyIds((prev) => ({ ...prev, [storeyId]: !prev[storeyId] }));
  }, []);

  const handleNudge = useCallback(
    (delta: [number, number, number], rotationZRad?: number) => {
      if (selectedEntityId === null || selectedEntityId === undefined) return;
      try {
        const res = applyIfcPlacementTransform(ifcText, selectedEntityId, delta, rotationZRad);
        if (res.text !== ifcText) {
          onApplySourceEdit?.(res.text);
          setWritebackStatus({
            kind: "ok",
            text:
              rotationZRad !== undefined
                ? `Rotated #${selectedEntityId} by ${Math.round((rotationZRad * 180) / Math.PI)}°`
                : `Moved #${selectedEntityId} by (${delta[0]}, ${delta[1]}, ${delta[2]}) m`,
          });
        }
      } catch (err) {
        setWritebackStatus({
          kind: "error",
          text: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [ifcText, selectedEntityId, onApplySourceEdit],
  );

  const handleResizeApply = useCallback(
    (overrideDims?: { width?: number; height?: number; depth?: number }) => {
      if (selectedEntityId === null || selectedEntityId === undefined) return;
      const w = overrideDims?.width ?? Number.parseFloat(widthInput);
      const h = overrideDims?.height ?? Number.parseFloat(heightInput);
      const d = overrideDims?.depth ?? Number.parseFloat(depthInput);

      const dims: { width?: number; height?: number; depth?: number } = {};
      if (Number.isFinite(w) && w > 0) dims.width = w;
      if (Number.isFinite(h) && h > 0) dims.height = h;
      if (Number.isFinite(d) && d > 0) dims.depth = d;

      if (dims.width === undefined && dims.height === undefined && dims.depth === undefined) {
        setWritebackStatus({ kind: "error", text: "Enter positive numeric dimensions in meters." });
        return;
      }

      try {
        const res = resizeIfcElement(ifcText, selectedEntityId, dims);
        if (res.updatedIds.length === 0) {
          setWritebackStatus({
            kind: "error",
            text: `Element #${selectedEntityId} has no parametric door/window or extruded profile dimensions to resize.`,
          });
          return;
        }
        onApplySourceEdit?.(res.text);
        setWritebackStatus({
          kind: "ok",
          text: `Resized #${selectedEntityId} (${res.updatedIds.length} IFC entities patched)`,
        });
      } catch (err) {
        setWritebackStatus({
          kind: "error",
          text: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [ifcText, selectedEntityId, widthInput, heightInput, depthInput, onApplySourceEdit],
  );

  const surfaceBg = isDark ? "#0d1117" : "#ffffff";
  const subtleBg = isDark ? "#161b22" : "#f6f8fa";
  const borderCol = isDark ? "#30363d" : "#d0d7de";
  const textPrimary = isDark ? "#e6edf3" : "#1f2328";
  const textMuted = isDark ? "#8b949e" : "#656d76";

  const failingWitnessCount = witnesses.filter((w) => !w.passed).length;
  const hasRepairableIssues = clashes.length > 0 || failingWitnessCount > 0;
  const isSelectedDoor = selectedEntity?.type === "IFCDOOR" || selectedEntity?.type === "IFCDOORSTANDARDCASE";

  const gridSize = Math.max(12, Math.ceil(bounds.radius * 3.2));

  return (
    <Box
      data-testid="cad-ifc-viewer-3d"
      flex={1}
      display="flex"
      flexDirection="column"
      overflow="hidden"
      style={{ minHeight: 0, position: "relative" }}
    >
      {/* ── Top 3D BIM Toolbar ─────────────────────────────────────────────────────────────── */}
      <Box
        px={3}
        py={2}
        display="flex"
        alignItems="center"
        justifyContent="space-between"
        gap={2}
        bg={subtleBg}
        style={{ borderBottom: `1px solid ${borderCol}`, flexWrap: "wrap" }}
      >
        <Box display="flex" alignItems="center" gap={2} style={{ flexWrap: "wrap" }}>
          <span style={{ fontSize: "11px", color: textMuted, fontWeight: 600 }}>Storeys:</span>
          {storeys.length === 0 ? (
            <span style={{ fontSize: "11px", color: textMuted }}>All ({meshes.length} meshes)</span>
          ) : (
            storeys.map((st) => {
              const visible = !hiddenStoreyIds[st.id];
              return (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => handleToggleStorey(st.id)}
                  style={{
                    fontSize: "11px",
                    fontWeight: 600,
                    padding: "2px 8px",
                    borderRadius: "999px",
                    cursor: "pointer",
                    background: visible ? "rgba(14, 165, 233, 0.16)" : "transparent",
                    color: visible ? "#38bdf8" : textMuted,
                    border: `1px solid ${visible ? "rgba(14, 165, 233, 0.45)" : borderCol}`,
                  }}
                >
                  {st.name}
                  {st.elevationM !== undefined ? ` (${st.elevationM.toFixed(1)}m)` : ""}
                </button>
              );
            })
          )}
        </Box>

        <Box display="flex" alignItems="center" gap={2} style={{ flexWrap: "wrap" }}>
          {/* Horizontal Section-Cut Slider */}
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "11px",
              color: sectionEnabled ? "#38bdf8" : textMuted,
              fontWeight: 600,
            }}
          >
            <input type="checkbox" checked={sectionEnabled} onChange={(e) => setSectionEnabled(e.target.checked)} />
            Section Z
          </label>
          {sectionEnabled && (
            <Box display="flex" alignItems="center" gap={1}>
              <input
                type="range"
                aria-label="Horizontal section cut height"
                min={Number((bounds.minZ - 0.1).toFixed(2))}
                max={Number((bounds.maxZ + 0.2).toFixed(2))}
                step={0.05}
                value={sectionHeightM}
                onChange={(e) => setSectionHeightM(Number(e.target.value))}
                style={{ width: "92px", accentColor: "#38bdf8" }}
              />
              <span style={{ fontSize: "11px", fontFamily: "var(--font-mono, monospace)", color: "#38bdf8" }}>
                {sectionHeightM.toFixed(2)}m
              </span>
            </Box>
          )}

          {/* Overlay toggles */}
          <button
            type="button"
            onClick={() => setUseCategoryColors((v) => !v)}
            style={{
              fontSize: "11px",
              fontWeight: 600,
              padding: "2px 8px",
              borderRadius: "999px",
              cursor: "pointer",
              background: useCategoryColors ? "rgba(99, 102, 241, 0.16)" : "transparent",
              color: useCategoryColors ? "#818cf8" : textMuted,
              border: `1px solid ${useCategoryColors ? "rgba(99, 102, 241, 0.45)" : borderCol}`,
            }}
          >
            {useCategoryColors ? "BIM Colors" : "IFC Colors"}
          </button>

          <button
            type="button"
            onClick={() => setShowClashes((v) => !v)}
            style={{
              fontSize: "11px",
              fontWeight: 600,
              padding: "2px 8px",
              borderRadius: "999px",
              cursor: "pointer",
              background: showClashes && clashes.length > 0 ? "rgba(239, 68, 68, 0.16)" : "transparent",
              color: showClashes && clashes.length > 0 ? "#ef4444" : textMuted,
              border: `1px solid ${showClashes && clashes.length > 0 ? "rgba(239, 68, 68, 0.45)" : borderCol}`,
            }}
          >
            Clashes ({clashes.length})
          </button>

          <button
            type="button"
            onClick={() => setShowWitnesses((v) => !v)}
            style={{
              fontSize: "11px",
              fontWeight: 600,
              padding: "2px 8px",
              borderRadius: "999px",
              cursor: "pointer",
              background: showWitnesses && failingWitnessCount > 0 ? "rgba(245, 158, 11, 0.16)" : "transparent",
              color: showWitnesses && failingWitnessCount > 0 ? "#f59e0b" : textMuted,
              border: `1px solid ${showWitnesses && failingWitnessCount > 0 ? "rgba(245, 158, 11, 0.45)" : borderCol}`,
            }}
          >
            Code Fails ({failingWitnessCount})
          </button>

          {onAutoRepair && (
            <Button
              size="small"
              variant={hasRepairableIssues ? "primary" : "default"}
              disabled={!hasRepairableIssues}
              onClick={onAutoRepair}
            >
              {hasRepairableIssues ? "Auto-Repair Model" : "Model Compliant"}
            </Button>
          )}

          {canUndo && onUndo && (
            <Button size="small" onClick={onUndo}>
              Undo
            </Button>
          )}

          {hasUnsavedEdits && onResetEdits && (
            <Button size="small" onClick={onResetEdits}>
              Reset
            </Button>
          )}

          <Button size="small" onClick={() => setFitTrigger((n) => n + 1)}>
            Fit
          </Button>
        </Box>
      </Box>

      {/* ── Main WebGL Viewport ────────────────────────────────────────────────────────────── */}
      <Box flex={1} position="relative" overflow="hidden" bg={isDark ? "#080c14" : "#f1f5f9"} style={{ minHeight: 0 }}>
        {meshes.length === 0 ? (
          <Box
            display="flex"
            flexDirection="column"
            alignItems="center"
            justifyContent="center"
            height="100%"
            color={textMuted}
            gap={1}
            style={{ fontSize: "13px" }}
          >
            <span>No 3D tessellated geometry produced for this IFC document.</span>
            <span style={{ fontSize: "11.5px" }}>
              {index.entities.length} IFC entities indexed — check Spatial or Compliance tabs.
            </span>
          </Box>
        ) : (
          <Canvas
            shadows
            gl={{ antialias: true, preserveDrawingBuffer: true, localClippingEnabled: true }}
            camera={{ fov: 46, near: 0.05, far: 1000, position: [12, 9, 12] }}
            onPointerMissed={() => onSelectEntity?.(null)}
          >
            <color attach="background" args={[isDark ? "#080c14" : "#f1f5f9"]} />
            <ambientLight intensity={isDark ? 0.55 : 0.7} />
            <hemisphereLight args={[isDark ? "#cbd5e1" : "#ffffff", isDark ? "#1e293b" : "#94a3b8", 0.55]} />
            <directionalLight position={[18, 28, 16]} intensity={1.1} castShadow />
            <directionalLight position={[-14, 12, -16]} intensity={0.45} />

            <Suspense fallback={null}>
              <gridHelper
                args={[
                  gridSize,
                  Math.min(48, Math.max(12, gridSize)),
                  isDark ? "#334155" : "#94a3b8",
                  isDark ? "#1e293b" : "#cbd5e1",
                ]}
                position={[bounds.centerWorld[0], bounds.minZ - 0.01, bounds.centerWorld[2]]}
              />

              {/* Visual translucent horizontal section cut plane */}
              {sectionEnabled && (
                <mesh
                  position={[bounds.centerWorld[0], sectionHeightM, bounds.centerWorld[2]]}
                  rotation={[-Math.PI / 2, 0, 0]}
                >
                  <planeGeometry args={[gridSize, gridSize]} />
                  <meshBasicMaterial
                    color="#38bdf8"
                    transparent
                    opacity={0.07}
                    side={THREE.DoubleSide}
                    depthWrite={false}
                  />
                </mesh>
              )}

              {/* IFC Z-up coordinate group rotated into Three.js Y-up */}
              <group rotation={[-Math.PI / 2, 0, 0]}>
                {activeBatches.map(({ batch, instances }) => (
                  <IfcInstancedBatch
                    key={batch.key}
                    batch={batch}
                    instances={instances}
                    topologyIndex={topologyIndex}
                    useCategoryColors={useCategoryColors}
                    clipPlanes={clipPlanes}
                    onSelectEntity={onSelectEntity}
                    onHoverEntity={handleInstancedHover}
                  />
                ))}

                {individualMeshes.map(({ mesh, geometry, categoryStyle, nativeColor }) => {
                  const isSelected = selectedEntityId === mesh.id;
                  const isHovered = hoveredId === mesh.id;
                  const baseColor = useCategoryColors ? categoryStyle.color : nativeColor;
                  const transparent = useCategoryColors ? categoryStyle.transparent : false;
                  const opacity = useCategoryColors ? categoryStyle.opacity : 1;

                  return (
                    <mesh
                      key={`${mesh.id}-${mesh.vertices.length}`}
                      geometry={geometry}
                      castShadow
                      receiveShadow
                      onClick={(e: ThreeEvent<MouseEvent>) => {
                        e.stopPropagation();
                        onSelectEntity?.(mesh.id);
                      }}
                      onPointerOver={(e: ThreeEvent<PointerEvent>) => {
                        e.stopPropagation();
                        setHoveredId(mesh.id);
                      }}
                      onPointerOut={() => {
                        setHoveredId((cur) => (cur === mesh.id ? null : cur));
                      }}
                    >
                      <meshStandardMaterial
                        color={isSelected ? "#38bdf8" : baseColor}
                        roughness={0.55}
                        metalness={0.08}
                        transparent={transparent}
                        opacity={opacity}
                        emissive={isSelected ? "#0284c7" : isHovered ? "#0ea5e9" : "#000000"}
                        emissiveIntensity={isSelected ? 0.38 : isHovered ? 0.18 : 0}
                        clippingPlanes={clipPlanes}
                        clipShadows
                        side={THREE.DoubleSide}
                      />
                    </mesh>
                  );
                })}

                {/* Translucent red wireframe AABB boxes for 3D clashes */}
                {showClashes &&
                  clashes.map((clash) => {
                    const minX = clash.overlapAabb.min[0] ?? 0;
                    const minY = clash.overlapAabb.min[1] ?? 0;
                    const minZ = clash.overlapAabb.min[2] ?? 0;
                    const maxX = clash.overlapAabb.max[0] ?? 0;
                    const maxY = clash.overlapAabb.max[1] ?? 0;
                    const maxZ = clash.overlapAabb.max[2] ?? 0;
                    const sx = Math.max(0.08, maxX - minX);
                    const sy = Math.max(0.08, maxY - minY);
                    const sz = Math.max(0.08, maxZ - minZ);
                    const cx = (minX + maxX) * 0.5;
                    const cy = (minY + maxY) * 0.5;
                    const cz = (minZ + maxZ) * 0.5;
                    return (
                      <group key={`clash-${clash.id}`} position={[cx, cy, cz]} scale={[sx, sy, sz]}>
                        <mesh
                          onClick={(e: ThreeEvent<MouseEvent>) => {
                            e.stopPropagation();
                            onSelectEntity?.(clash.elementA.id);
                          }}
                        >
                          <boxGeometry args={[1, 1, 1]} />
                          <meshBasicMaterial
                            color="#ef4444"
                            transparent
                            opacity={0.22}
                            depthWrite={false}
                            clippingPlanes={clipPlanes}
                          />
                        </mesh>
                        <lineSegments geometry={unitBoxEdges}>
                          <lineBasicMaterial color="#ef4444" clippingPlanes={clipPlanes} />
                        </lineSegments>
                      </group>
                    );
                  })}

                {/* Amber bounding overlays for failing verification witness elements */}
                {showWitnesses &&
                  failingWitnessMeshOverlays.map(({ mesh, ruleIds }) => {
                    const pad = 0.05;
                    const minX = (mesh.aabb.min[0] ?? 0) - pad;
                    const minY = (mesh.aabb.min[1] ?? 0) - pad;
                    const minZ = (mesh.aabb.min[2] ?? 0) - pad;
                    const maxX = (mesh.aabb.max[0] ?? 0) + pad;
                    const maxY = (mesh.aabb.max[1] ?? 0) + pad;
                    const maxZ = (mesh.aabb.max[2] ?? 0) + pad;
                    const sx = Math.max(0.1, maxX - minX);
                    const sy = Math.max(0.1, maxY - minY);
                    const sz = Math.max(0.1, maxZ - minZ);
                    const cx = (minX + maxX) * 0.5;
                    const cy = (minY + maxY) * 0.5;
                    const cz = (minZ + maxZ) * 0.5;
                    return (
                      <group key={`witness-box-${mesh.id}`} position={[cx, cy, cz]}>
                        <group scale={[sx, sy, sz]}>
                          <mesh
                            onClick={(e: ThreeEvent<MouseEvent>) => {
                              e.stopPropagation();
                              onSelectEntity?.(mesh.id);
                            }}
                          >
                            <boxGeometry args={[1, 1, 1]} />
                            <meshBasicMaterial
                              color="#f59e0b"
                              transparent
                              opacity={0.14}
                              depthWrite={false}
                              clippingPlanes={clipPlanes}
                            />
                          </mesh>
                          <lineSegments geometry={unitBoxEdges}>
                            <lineBasicMaterial color="#f59e0b" clippingPlanes={clipPlanes} />
                          </lineSegments>
                        </group>
                        <Html position={[0, 0, sz * 0.5 + 0.15]} center style={{ pointerEvents: "none" }}>
                          <div
                            style={{
                              background: "rgba(15, 23, 42, 0.9)",
                              color: "#fbbf24",
                              border: "1px solid rgba(245, 158, 11, 0.65)",
                              borderRadius: "4px",
                              padding: "1px 6px",
                              fontSize: "10px",
                              fontWeight: 700,
                              fontFamily: "var(--font-mono, monospace)",
                              whiteSpace: "nowrap",
                            }}
                          >
                            #{mesh.id} {ruleIds[0] ?? "VIOLATION"}
                          </div>
                        </Html>
                      </group>
                    );
                  })}
              </group>

              <CameraAutoFramer bounds={bounds} controlsRef={controlsRef} fitTrigger={fitTrigger} />
            </Suspense>

            <SafeOrbitControls controlsRef={controlsRef} isFullScreen={isFullScreen} />
          </Canvas>
        )}

        {/* Writeback Status Toast Pill */}
        {writebackStatus && (
          <Box
            position="absolute"
            top="10px"
            right="10px"
            px={2}
            py={1}
            borderRadius="6px"
            bg={isDark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.95)"}
            display="flex"
            alignItems="center"
            gap={2}
            style={{
              border: `1px solid ${writebackStatus.kind === "ok" ? "#22c55e" : "#ef4444"}`,
              color: writebackStatus.kind === "ok" ? "#22c55e" : "#ef4444",
              fontSize: "11px",
              fontWeight: 600,
              zIndex: 12,
            }}
          >
            <span>{writebackStatus.text}</span>
            <button
              type="button"
              onClick={() => setWritebackStatus(null)}
              style={{
                background: "none",
                border: "none",
                color: textMuted,
                cursor: "pointer",
                padding: "0 2px",
                fontSize: "11px",
              }}
              aria-label="Dismiss status"
            >
              ✕
            </button>
          </Box>
        )}

        {/* Hint pill when nothing is selected */}
        {meshes.length > 0 && (selectedEntityId === null || selectedEntityId === undefined) && (
          <Box
            position="absolute"
            bottom="10px"
            left="10px"
            px={2}
            py={1}
            borderRadius="6px"
            bg={isDark ? "rgba(15, 23, 42, 0.8)" : "rgba(255, 255, 255, 0.88)"}
            style={{
              border: `1px solid ${borderCol}`,
              fontSize: "11px",
              color: textMuted,
              pointerEvents: "none",
            }}
          >
            Click any 3D BIM element to open the Parametric Gizmo & Writeback Bar
          </Box>
        )}
      </Box>

      {/* ── Parametric Gizmo / Writeback Bar (shown on 3D selection) ───────────────────────── */}
      {selectedEntityId !== null && selectedEntityId !== undefined && (selectedEntity || selectedMesh) && (
        <Box
          data-testid="ifc-parametric-gizmo-bar"
          px={3}
          py={2}
          bg={surfaceBg}
          display="flex"
          alignItems="center"
          justifyContent="space-between"
          gap={2}
          style={{ borderTop: `1px solid ${borderCol}`, flexWrap: "wrap", fontSize: "11.5px" }}
        >
          {/* Selected Entity Summary */}
          <Box display="flex" alignItems="center" gap={2} style={{ minWidth: 0 }}>
            <span style={{ fontFamily: "var(--font-mono, monospace)", color: "#38bdf8", fontWeight: 700 }}>
              #{selectedEntityId}
            </span>
            <span style={{ fontWeight: 700 }}>{selectedEntity?.type ?? selectedMesh?.ifcType ?? "IFC"}</span>
            <Text style={{ fontSize: "11.5px", color: textMuted }}>
              {selectedEntity ? extractEntityLabel(selectedEntity) : (selectedMesh?.name ?? "")}
            </Text>
            {onInspectProperties && (
              <Button size="small" onClick={() => onInspectProperties(selectedEntityId)}>
                Pset/Qto
              </Button>
            )}
          </Box>

          {/* XYZ Nudge & Rotation Controls */}
          <Box display="flex" alignItems="center" gap={1} style={{ flexWrap: "wrap" }}>
            <select
              aria-label="Nudge step in meters"
              value={nudgeStepM}
              onChange={(e) => setNudgeStepM(Number(e.target.value))}
              style={{
                background: subtleBg,
                color: textPrimary,
                border: `1px solid ${borderCol}`,
                borderRadius: "5px",
                padding: "2px 6px",
                fontSize: "11px",
                fontFamily: "var(--font-mono, monospace)",
              }}
            >
              {NUDGE_STEPS.map((s) => (
                <option key={s} value={s}>
                  ±{s.toFixed(2)}m
                </option>
              ))}
            </select>
            <Button size="small" onClick={() => handleNudge([-nudgeStepM, 0, 0])}>
              -X
            </Button>
            <Button size="small" onClick={() => handleNudge([nudgeStepM, 0, 0])}>
              +X
            </Button>
            <Button size="small" onClick={() => handleNudge([0, -nudgeStepM, 0])}>
              -Y
            </Button>
            <Button size="small" onClick={() => handleNudge([0, nudgeStepM, 0])}>
              +Y
            </Button>
            <Button size="small" onClick={() => handleNudge([0, 0, -nudgeStepM])}>
              -Z
            </Button>
            <Button size="small" onClick={() => handleNudge([0, 0, nudgeStepM])}>
              +Z
            </Button>
            <Button size="small" onClick={() => handleNudge([0, 0, 0], Math.PI / 2)}>
              ↻90°
            </Button>
          </Box>

          {/* Parametric Dimension Resize Controls */}
          <Box display="flex" alignItems="center" gap={1} style={{ flexWrap: "wrap" }}>
            {(
              [
                { label: "W", val: widthInput, set: setWidthInput },
                { label: "H", val: heightInput, set: setHeightInput },
                { label: "D", val: depthInput, set: setDepthInput },
              ] as const
            ).map((field) => (
              <label
                key={field.label}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "3px",
                  fontSize: "11px",
                  color: textMuted,
                  fontFamily: "var(--font-mono, monospace)",
                }}
              >
                {field.label}
                <input
                  type="number"
                  step={0.05}
                  min={0.05}
                  aria-label={`${field.label} dimension in meters`}
                  value={field.val}
                  onChange={(e) => field.set(e.target.value)}
                  style={{
                    width: "56px",
                    background: subtleBg,
                    color: textPrimary,
                    border: `1px solid ${borderCol}`,
                    borderRadius: "5px",
                    padding: "2px 5px",
                    fontSize: "11px",
                    fontFamily: "var(--font-mono, monospace)",
                  }}
                />
              </label>
            ))}
            <Button size="small" variant="primary" onClick={() => handleResizeApply()}>
              Resize
            </Button>
            {isSelectedDoor && (
              <Button
                size="small"
                onClick={() => {
                  setWidthInput("0.95");
                  handleResizeApply({ width: 0.95 });
                }}
              >
                0.95m ADA
              </Button>
            )}
            <button
              type="button"
              onClick={() => onSelectEntity?.(null)}
              style={{
                background: "none",
                border: "none",
                color: textMuted,
                cursor: "pointer",
                padding: "2px 6px",
                fontSize: "12px",
              }}
              aria-label="Clear 3D selection"
            >
              ✕
            </button>
          </Box>
        </Box>
      )}
    </Box>
  );
};

export default CadIfcViewer3D;

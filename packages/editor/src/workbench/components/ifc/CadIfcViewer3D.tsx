// SPDX-License-Identifier: AGPL-3.0-or-later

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
import { Button } from "@primer/react";
import { Html } from "@react-three/drei";
import { Canvas, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import Box from "../../../internal/Box";
import {
  computeBoxProjectedUVs,
  getPhotorealMaterialSet,
  IFC_DISCIPLINES,
  resolveIfcDiscipline,
  resolvePhotorealMaterialKey,
  type IfcDisciplineId,
  type PhotorealMaterialKey,
  type PhotorealMaterialSpec,
} from "./ifc-photoreal-materials";
import SafeOrbitControls, { type OrbitControlsHandle } from "./SafeOrbitControls";

export type IfcRenderStyle = "photoreal" | "bim" | "ifc";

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
  materialKey: PhotorealMaterialKey;
  discipline: IfcDisciplineId;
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

function buildSystemDisciplineMap(index: IfcDocumentIndex): Map<number, IfcDisciplineId> {
  const sysKind = new Map<number, IfcDisciplineId>();
  for (const sys of index.entitiesByType.get("IFCDISTRIBUTIONSYSTEM") ?? []) {
    const label =
      `${extractParamString(sys.args[2]) ?? ""} ${extractParamString(sys.args[5]) ?? ""} ${JSON.stringify(sys.args[6] ?? "")}`.toUpperCase();
    if (label.includes("FIRE") || label.includes("SPRINKLER")) sysKind.set(sys.id, "fire");
    else if (label.includes("ELEC") || label.includes("LIGHT") || label.includes("SOLAR") || label.includes("POWER"))
      sysKind.set(sys.id, "elec");
    else if (
      label.includes("PLUMB") ||
      label.includes("WATER") ||
      label.includes("DRAIN") ||
      label.includes("SEWAGE") ||
      label.includes("CISTERN")
    )
      sysKind.set(sys.id, "plumbing");
    else if (
      label.includes("HVAC") ||
      label.includes("AIR") ||
      label.includes("VENT") ||
      label.includes("CHILL") ||
      label.includes("HEAT")
    )
      sysKind.set(sys.id, "hvac");
  }
  const elemMap = new Map<number, IfcDisciplineId>();
  if (sysKind.size === 0) return elemMap;
  for (const rel of index.entitiesByType.get("IFCRELASSIGNSTOGROUP") ?? []) {
    const groupId = extractParamRef(rel.args[6]);
    const disc = groupId !== undefined ? sysKind.get(groupId) : undefined;
    if (!disc) continue;
    for (const item of extractParamList(rel.args[4])) {
      const eid = extractParamRef(item);
      if (eid !== undefined) elemMap.set(eid, disc);
    }
  }
  return elemMap;
}

function resolveCategoryStyle(
  ifcType: string,
  isDark: boolean,
  discipline?: IfcDisciplineId,
): { color: string; opacity: number; transparent: boolean } {
  const upper = ifcType.toUpperCase();
  if (discipline === "fire") return { color: "#ef4444", opacity: 1, transparent: false };
  if (discipline === "elec") return { color: "#f59e0b", opacity: 1, transparent: false };
  if (discipline === "plumbing") return { color: "#14b8a6", opacity: 1, transparent: false };
  if (discipline === "hvac") return { color: "#38bdf8", opacity: 1, transparent: false };
  if (discipline === "struct") return { color: "#818cf8", opacity: 1, transparent: false };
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
  materialKey: PhotorealMaterialKey;
  discipline: IfcDisciplineId;
  ghosted: boolean;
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
function buildLocalBufferGeometry(
  mesh: IfcSerializedMesh,
  anchor: [number, number, number],
  tileSizeM: number,
): THREE.BufferGeometry {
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
  computeBoxProjectedUVs(geo, tileSizeM);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

const XRAY_DISCIPLINE_COLORS: Record<IfcDisciplineId, string> = {
  arch: "#60a5fa",
  struct: "#a78bfa",
  hvac: "#38bdf8",
  plumbing: "#34d399",
  elec: "#fbbf24",
  fire: "#f87171",
};

/** Renders a homogeneous topology group of IFC elements in a single GPU InstancedMesh draw call. */
const IfcInstancedBatch: React.FC<{
  batch: InstancedBatchGroup;
  instances: BuiltIfcMesh[];
  topologyIndex: ReadonlyMap<number, MeshTopologyRecord>;
  renderStyle: IfcRenderStyle;
  xrayShell: boolean;
  pbrSpec: PhotorealMaterialSpec;
  clipPlanes: THREE.Plane[];
  onSelectEntity?: ((entityId: number | null) => void) | undefined;
  onHoverEntity: (entityId: number | null, batchInstanceIds: ReadonlySet<number>) => void;
}> = ({
  batch,
  instances,
  topologyIndex,
  renderStyle,
  xrayShell,
  pbrSpec,
  clipPlanes,
  onSelectEntity,
  onHoverEntity,
}) => {
  const meshRef = useRef<THREE.InstancedMesh | null>(null);
  const instanceIdSet = useMemo(() => new Set(instances.map((item) => item.mesh.id)), [instances]);
  const isPhotoreal = renderStyle === "photoreal";
  const xrayColor = XRAY_DISCIPLINE_COLORS[batch.discipline];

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

      const hex = batch.ghosted
        ? "#ffffff"
        : xrayShell
          ? "#ffffff"
          : isPhotoreal
            ? "#ffffff"
            : renderStyle === "bim"
              ? item.categoryStyle.color
              : item.nativeColor;
      col.set(hex);
      instMesh.setColorAt(i, col);
    }

    instMesh.instanceMatrix.needsUpdate = true;
    if (instMesh.instanceColor) {
      instMesh.instanceColor.needsUpdate = true;
    }
    instMesh.computeBoundingBox();
    instMesh.computeBoundingSphere();
  }, [instances, topologyIndex, renderStyle, isPhotoreal, batch.ghosted, xrayShell]);

  return (
    <instancedMesh
      ref={meshRef}
      args={[batch.localGeometry, undefined, batch.maxCount]}
      count={instances.length}
      castShadow={!batch.ghosted && !xrayShell}
      receiveShadow={!batch.ghosted && !xrayShell}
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
        key={`inst-mat-${renderStyle}-${batch.materialKey}-${xrayShell ? "xray" : "solid"}-${batch.ghosted ? 1 : 0}`}
        color={batch.ghosted ? "#60a5fa" : xrayShell ? xrayColor : isPhotoreal ? pbrSpec.color : "#ffffff"}
        map={isPhotoreal && !xrayShell ? pbrSpec.map : null}
        bumpMap={isPhotoreal && !xrayShell ? pbrSpec.bumpMap : null}
        bumpScale={isPhotoreal && !xrayShell ? pbrSpec.bumpScale : 0}
        roughness={batch.ghosted ? 0.25 : xrayShell ? 0.35 : isPhotoreal ? pbrSpec.roughness : 0.55}
        metalness={batch.ghosted ? 0.1 : xrayShell ? 0.25 : isPhotoreal ? pbrSpec.metalness : 0.08}
        emissive={
          batch.ghosted
            ? "#1d4ed8"
            : xrayShell
              ? xrayColor
              : isPhotoreal && pbrSpec.emissive
                ? pbrSpec.emissive
                : "#000000"
        }
        emissiveIntensity={
          batch.ghosted
            ? 0.18
            : xrayShell
              ? 0.32
              : isPhotoreal && pbrSpec.emissiveIntensity
                ? pbrSpec.emissiveIntensity
                : 0
        }
        transparent={batch.ghosted ? true : xrayShell ? false : isPhotoreal ? pbrSpec.transparent : batch.transparent}
        opacity={batch.ghosted ? 0.13 : xrayShell ? 1 : isPhotoreal ? pbrSpec.opacity : batch.opacity}
        depthWrite={!batch.ghosted}
        clippingPlanes={clipPlanes}
        clipShadows
        side={THREE.DoubleSide}
      />
    </instancedMesh>
  );
};

const PHOTOREAL_ENV_CACHE = new WeakMap<THREE.WebGLRenderer, THREE.Texture>();

function getCachedPhotorealEnv(gl: THREE.WebGLRenderer): THREE.Texture {
  const cached = PHOTOREAL_ENV_CACHE.get(gl);
  if (cached) return cached;

  const pmrem = new THREE.PMREMGenerator(gl);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color("#b8d7f0");

  const planeGeo = new THREE.PlaneGeometry(1, 1);
  const mats: THREE.Material[] = [];

  const addPanel = (
    color: string,
    intensity: number,
    pos: [number, number, number],
    scale: [number, number, number],
    lookAtTarget: [number, number, number],
  ) => {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(intensity),
      side: THREE.DoubleSide,
    });
    mats.push(mat);
    const m = new THREE.Mesh(planeGeo, mat);
    m.position.set(pos[0], pos[1], pos[2]);
    m.scale.set(scale[0], scale[1], scale[2]);
    m.lookAt(lookAtTarget[0], lookAtTarget[1], lookAtTarget[2]);
    envScene.add(m);
  };

  addPanel("#fff7ed", 2.2, [10, 22, 12], [35, 35, 1], [0, 0, 0]);
  addPanel("#bae6fd", 1.35, [-18, 10, -14], [30, 18, 1], [0, 0, 0]);
  addPanel("#f3e0c2", 0.9, [0, -12, 0], [45, 45, 1], [0, 0, 0]);

  const rt = pmrem.fromScene(envScene, 0.04);
  PHOTOREAL_ENV_CACHE.set(gl, rt.texture);

  planeGeo.dispose();
  for (const m of mats) m.dispose();
  pmrem.dispose();

  return rt.texture;
}

/** Photoreal Mediterranean sky dome, offline Three.js PMREM IBL, and targeted 2048px soft sun shadow rig. */
const PhotorealLightingRig: React.FC<{ bounds: SceneBounds }> = ({ bounds }) => {
  const { gl, scene } = useThree();
  const sunRef = useRef<THREE.DirectionalLight | null>(null);
  const [cx, cy, cz] = bounds.centerWorld;
  const r = Math.max(18, bounds.radius * 1.45);
  const sunOffset = Math.max(40, bounds.radius * 1.35);
  const sunPos: [number, number, number] = [cx + sunOffset, Math.max(28, bounds.radius * 0.95), cz + sunOffset * 0.8];

  useEffect(() => {
    const prevEnv = scene.environment;
    const prevToneMapping = gl.toneMapping;
    const prevExposure = gl.toneMappingExposure;

    scene.environment = getCachedPhotorealEnv(gl);
    gl.toneMapping = THREE.ACESFilmicToneMapping;
    gl.toneMappingExposure = 1.06;

    return () => {
      scene.environment = prevEnv;
      gl.toneMapping = prevToneMapping;
      gl.toneMappingExposure = prevExposure;
    };
  }, [gl, scene]);

  useEffect(() => {
    const light = sunRef.current;
    if (!light) return;
    light.target.position.set(cx, cy, cz);
    if (!light.target.parent) {
      scene.add(light.target);
    }
    light.target.updateMatrixWorld();
  }, [scene, cx, cy, cz]);

  const skyMaterial = useMemo(() => {
    const sunDir = new THREE.Vector3(sunPos[0] - cx, sunPos[1] - cy, sunPos[2] - cz).normalize();
    return new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uSunDir: { value: sunDir },
        uZenith: { value: new THREE.Color("#4a88c7") },
        uMidSky: { value: new THREE.Color("#9bc9ea") },
        uHorizon: { value: new THREE.Color("#f0e4d2") },
        uGround: { value: new THREE.Color("#d8cab4") },
      },
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vWorldDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying vec3 vWorldDir;
        uniform vec3 uSunDir;
        uniform vec3 uZenith;
        uniform vec3 uMidSky;
        uniform vec3 uHorizon;
        uniform vec3 uGround;
        void main() {
          vec3 d = normalize(vWorldDir);
          float h = d.y;
          vec3 sky = h >= 0.0
            ? mix(uHorizon, mix(uMidSky, uZenith, smoothstep(0.08, 0.72, h)), smoothstep(0.0, 0.28, h))
            : mix(uHorizon, uGround, smoothstep(0.0, -0.25, h));
          float sunDot = max(dot(d, uSunDir), 0.0);
          sky += vec3(1.0, 0.94, 0.82) * pow(sunDot, 48.0) * 0.45;
          sky += vec3(1.0, 0.98, 0.92) * smoothstep(0.9985, 0.9997, sunDot) * 1.4;
          gl_FragColor = vec4(sky, 1.0);
        }
      `,
    });
  }, [cx, cy, cz, sunPos[0], sunPos[1], sunPos[2]]);

  useEffect(() => {
    return () => {
      skyMaterial.dispose();
    };
  }, [skyMaterial]);

  const skyRadius = Math.max(450, bounds.radius * 7);

  return (
    <>
      <color attach="background" args={["#d8e7f4"]} />
      <mesh position={[cx, cy, cz]} material={skyMaterial} renderOrder={-10}>
        <sphereGeometry args={[skyRadius, 32, 20]} />
      </mesh>
      <ambientLight intensity={0.32} color="#fff7eb" />
      <hemisphereLight args={["#dbeafe", "#d6c3a5", 0.65]} />
      <directionalLight
        ref={sunRef}
        position={sunPos}
        intensity={2.4}
        color="#fff4e0"
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-bias={-0.0004}
        shadow-normalBias={0.02}
        shadow-camera-near={1}
        shadow-camera-far={sunOffset * 4.5}
        shadow-camera-left={-r}
        shadow-camera-right={r}
        shadow-camera-top={r}
        shadow-camera-bottom={-r}
      />
      <directionalLight
        position={[cx - sunOffset * 0.8, sunOffset * 0.45, cz - sunOffset * 0.7]}
        intensity={0.48}
        color="#cfe4f8"
      />
    </>
  );
};

/** Frames camera once on initial bounds or when `fitTrigger` increments. */
const CameraAutoFramer: React.FC<{
  bounds: SceneBounds;
  controlsRef: React.RefObject<OrbitControlsHandle | null>;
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
    const isLargeComplex = bounds.maxX - bounds.minX > 40 && bounds.maxY - bounds.minY > 40;
    const targetY = isLargeComplex ? Math.min(cy, 9.5) : cy;
    const dist = Math.max(4, bounds.radius * (isLargeComplex ? 1.18 : 2.1));
    if (isLargeComplex) {
      camera.position.set(cx + dist * 0.66, targetY + dist * 0.44, cz - dist * 0.56);
    } else {
      camera.position.set(cx + dist * 0.72, targetY + dist * 0.56, cz + dist * 0.72);
    }
    camera.lookAt(cx, targetY, cz);
    camera.updateProjectionMatrix();

    if (controlsRef.current) {
      controlsRef.current.target.set(cx, targetY, cz);
      controlsRef.current.update();
    }
  }, [bounds, camera, controlsRef, fitTrigger]);

  return null;
};

/**
 * First-person walkthrough controller active in `"walk"` mode.
 * IFC (x, y, z) maps into Three.js (x, z, -y), so eye height is `elevationM + 1.65` on World Y.
 */
const WalkCameraController: React.FC<{
  bounds: SceneBounds;
  walkElevationM: number;
  floorTrigger: number;
  onExitWalk: () => void;
}> = ({ bounds, walkElevationM, floorTrigger, onExitWalk }) => {
  const { camera, gl } = useThree();
  const keysRef = useRef<Set<string>>(new Set());
  const yawRef = useRef<number>(0);
  const pitchRef = useRef<number>(0);
  const draggingRef = useRef<boolean>(false);
  const lastPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const forwardVec = useMemo(() => new THREE.Vector3(), []);
  const rightVec = useMemo(() => new THREE.Vector3(), []);
  const moveVec = useMemo(() => new THREE.Vector3(), []);

  // Initialize eye-level position inside the front corridor or SE courtyard for large heritage complexes
  useEffect(() => {
    const spanX = Math.max(0.5, bounds.maxX - bounds.minX);
    const spanY = Math.max(0.5, bounds.maxY - bounds.minY);
    const isLargeCourtyard = spanX > 40 && spanY > 40;
    if (isLargeCourtyard) {
      const spawnX = bounds.minX + spanX * 0.68;
      const spawnY = walkElevationM + 1.65;
      const spawnZ = -(bounds.minY + spanY * 0.42);
      camera.position.set(spawnX, spawnY, spawnZ);
      yawRef.current = 0.62;
      pitchRef.current = 0.14;
      camera.rotation.set(0.14, 0.62, 0, "YXZ");
    } else {
      const corridorOffset = Math.min(1.4, Math.max(0.5, spanY * 0.2));
      const spawnX = bounds.centerWorld[0];
      const spawnY = walkElevationM + 1.65;
      const spawnZ = -(bounds.minY + corridorOffset);
      camera.position.set(spawnX, spawnY, spawnZ);
      yawRef.current = 0;
      pitchRef.current = 0;
      camera.rotation.set(0, 0, 0, "YXZ");
    }
    camera.updateProjectionMatrix();
    // Only run on mount (entering walk mode)
  }, []);

  // Jump eye height when user clicks a storey button in Walk HUD
  useEffect(() => {
    if (floorTrigger > 0) {
      camera.position.y = walkElevationM + 1.65;
    }
  }, [camera, walkElevationM, floorTrigger]);

  useEffect(() => {
    const canvas = gl.domElement;

    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return true;
      return Boolean(target.closest(".monaco-editor"));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      if (e.code === "Escape") {
        onExitWalk();
        return;
      }
      if (
        e.code === "KeyW" ||
        e.code === "KeyA" ||
        e.code === "KeyS" ||
        e.code === "KeyD" ||
        e.code === "KeyQ" ||
        e.code === "KeyE" ||
        e.code === "ArrowUp" ||
        e.code === "ArrowDown" ||
        e.code === "ArrowLeft" ||
        e.code === "ArrowRight" ||
        e.code === "ShiftLeft" ||
        e.code === "ShiftRight"
      ) {
        if (e.code.startsWith("Arrow")) e.preventDefault();
        keysRef.current.add(e.code);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      keysRef.current.delete(e.code);
    };

    const onBlur = () => {
      keysRef.current.clear();
      draggingRef.current = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      draggingRef.current = true;
      lastPosRef.current = { x: e.clientX, y: e.clientY };
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      const dx = e.clientX - lastPosRef.current.x;
      const dy = e.clientY - lastPosRef.current.y;
      lastPosRef.current = { x: e.clientX, y: e.clientY };
      yawRef.current -= dx * 0.0045;
      pitchRef.current = Math.max(-1.35, Math.min(1.35, pitchRef.current - dy * 0.0045));
      camera.rotation.set(pitchRef.current, yawRef.current, 0, "YXZ");
    };

    const onPointerUp = () => {
      draggingRef.current = false;
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    canvas.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      canvas.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [camera, gl.domElement, onExitWalk]);

  useFrame((_, rawDelta) => {
    const keys = keysRef.current;
    if (keys.size === 0) return;
    const dt = Math.min(0.05, Math.max(0.001, rawDelta));
    const baseSpeed = Math.min(8.5, Math.max(2.6, bounds.radius * 0.08));
    const speed = keys.has("ShiftLeft") || keys.has("ShiftRight") ? baseSpeed * 2.1 : baseSpeed;

    const fwd = (keys.has("KeyW") || keys.has("ArrowUp") ? 1 : 0) - (keys.has("KeyS") || keys.has("ArrowDown") ? 1 : 0);
    const strafe =
      (keys.has("KeyD") || keys.has("ArrowRight") ? 1 : 0) - (keys.has("KeyA") || keys.has("ArrowLeft") ? 1 : 0);
    const vert = (keys.has("KeyE") ? 1 : 0) - (keys.has("KeyQ") ? 1 : 0);

    if (fwd !== 0 || strafe !== 0) {
      forwardVec.set(-Math.sin(yawRef.current), 0, -Math.cos(yawRef.current));
      rightVec.set(Math.cos(yawRef.current), 0, -Math.sin(yawRef.current));
      moveVec.set(0, 0, 0).addScaledVector(forwardVec, fwd).addScaledVector(rightVec, strafe);
      if (moveVec.lengthSq() > 0) {
        moveVec.normalize().multiplyScalar(speed * dt);
        camera.position.add(moveVec);
      }
    }
    if (vert !== 0) {
      camera.position.y += vert * 1.6 * dt;
    }
  });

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
  const controlsRef = useRef<OrbitControlsHandle | null>(null);

  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [hiddenStoreyIds, setHiddenStoreyIds] = useState<Record<number, boolean>>({});
  const [hiddenDisciplines, setHiddenDisciplines] = useState<Record<string, boolean>>({});
  const [openMenu, setOpenMenu] = useState<"storeys" | "domains" | null>(null);
  const [xrayShell, setXrayShell] = useState<boolean>(false);
  const [renderStyle, setRenderStyle] = useState<IfcRenderStyle>("photoreal");
  const pbrMaterials = useMemo(() => getPhotorealMaterialSet(), []);
  const [showClashes, setShowClashes] = useState<boolean>(true);
  const [showWitnesses, setShowWitnesses] = useState<boolean>(true);
  const [fitTrigger, setFitTrigger] = useState<number>(0);
  const [cameraMode, setCameraMode] = useState<"orbit" | "walk">("orbit");
  const [walkElevationM, setWalkElevationM] = useState<number>(0);
  const [walkFloorTrigger, setWalkFloorTrigger] = useState<number>(0);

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

  const systemDisciplineMap = useMemo(() => buildSystemDisciplineMap(index), [index]);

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
      const discipline = systemDisciplineMap.get(m.id) ?? resolveIfcDiscipline(m.ifcType, m.name);
      const materialKey = resolvePhotorealMaterialKey(m.ifcType, m.name);
      computeBoxProjectedUVs(geo, pbrMaterials[materialKey].tileSizeM);
      geo.computeBoundingBox();
      geo.computeBoundingSphere();

      return {
        mesh: m,
        geometry: geo,
        categoryStyle: resolveCategoryStyle(m.ifcType, isDark, discipline),
        nativeColor: rgbTupleToHex(m.color),
        materialKey,
        discipline,
      };
    });
  }, [meshes, isDark, pbrMaterials, systemDisciplineMap]);

  const disciplineCounts = useMemo<Record<IfcDisciplineId, number>>(() => {
    const counts: Record<IfcDisciplineId, number> = {
      arch: 0,
      struct: 0,
      hvac: 0,
      plumbing: 0,
      elec: 0,
      fire: 0,
    };
    for (const item of builtMeshes) {
      counts[item.discipline] += 1;
    }
    return counts;
  }, [builtMeshes]);

  const handleToggleDiscipline = useCallback((discId: IfcDisciplineId) => {
    setHiddenDisciplines((prev) => ({ ...prev, [discId]: !prev[discId] }));
  }, []);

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
      if (hiddenDisciplines[item.discipline]) return false;
      return true;
    });
  }, [builtMeshes, hiddenStoreyIds, hiddenDisciplines]);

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
    const groups = new Map<
      string,
      {
        transparent: boolean;
        opacity: number;
        materialKey: PhotorealMaterialKey;
        discipline: IfcDisciplineId;
        ghosted: boolean;
        items: BuiltIfcMesh[];
      }
    >();
    const singletons: BuiltIfcMesh[] = [];

    for (const item of visibleMeshes) {
      const topo = topologyIndex.get(item.mesh.id);
      if (!topo) {
        singletons.push(item);
        continue;
      }
      const ghosted = xrayShell && item.discipline === "arch";
      const transparent = ghosted
        ? true
        : renderStyle === "photoreal"
          ? pbrMaterials[item.materialKey].transparent
          : renderStyle === "bim"
            ? item.categoryStyle.transparent
            : false;
      const opacity = ghosted
        ? 0.14
        : renderStyle === "photoreal"
          ? pbrMaterials[item.materialKey].opacity
          : renderStyle === "bim"
            ? item.categoryStyle.opacity
            : 1;
      const key = `${topo.canonicalId}|${item.materialKey}|${item.discipline}|${ghosted ? 1 : 0}|${transparent ? 1 : 0}|${opacity}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          transparent,
          opacity,
          materialKey: item.materialKey,
          discipline: item.discipline,
          ghosted,
          items: [],
        };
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
      const localGeometry = buildLocalBufferGeometry(
        templateItem.mesh,
        anchor,
        pbrMaterials[group.materialKey].tileSizeM,
      );
      batches.push({
        key,
        localGeometry,
        maxCount: group.items.length,
        transparent: group.transparent,
        opacity: group.opacity,
        materialKey: group.materialKey,
        discipline: group.discipline,
        ghosted: group.ghosted,
        allItems: group.items,
      });
    }

    return { instancedBatches: batches, baseSingletons: singletons };
  }, [visibleMeshes, topologyIndex, renderStyle, pbrMaterials, xrayShell]);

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
      {/* ── Compact Single-Row 3D BIM Action Bar ───────────────────────────────────────────── */}
      {(() => {
        const activeDomains = IFC_DISCIPLINES.filter((d) => disciplineCounts[d.id] > 0);
        const visibleStoreyCount = storeys.filter((s) => !hiddenStoreyIds[s.id]).length;
        const visibleDomainCount = activeDomains.filter((d) => !hiddenDisciplines[d.id]).length;
        const popoverBg = isDark ? "rgba(15, 23, 42, 0.96)" : "rgba(255, 255, 255, 0.98)";

        return (
          <Box
            px={2}
            py={1}
            display="flex"
            alignItems="center"
            justifyContent="space-between"
            gap={2}
            bg={subtleBg}
            style={{ borderBottom: `1px solid ${borderCol}`, flexWrap: "wrap", position: "relative", zIndex: 25 }}
          >
            <Box display="flex" alignItems="center" gap={1} style={{ position: "relative", flexWrap: "wrap" }}>
              {/* Storeys Dropdown Popover */}
              {storeys.length > 0 && (
                <div style={{ position: "relative" }}>
                  <button
                    type="button"
                    aria-expanded={openMenu === "storeys"}
                    onClick={() => setOpenMenu((m) => (m === "storeys" ? null : "storeys"))}
                    style={{
                      fontSize: "11px",
                      fontWeight: 600,
                      padding: "3px 9px",
                      borderRadius: "999px",
                      cursor: "pointer",
                      background: visibleStoreyCount < storeys.length ? "rgba(14, 165, 233, 0.16)" : surfaceBg,
                      color: visibleStoreyCount < storeys.length ? "#38bdf8" : textPrimary,
                      border: `1px solid ${visibleStoreyCount < storeys.length ? "rgba(14, 165, 233, 0.45)" : borderCol}`,
                    }}
                  >
                    Storeys ({visibleStoreyCount}/{storeys.length}) ▾
                  </button>
                  {openMenu === "storeys" && (
                    <div
                      style={{
                        position: "absolute",
                        top: "calc(100% + 6px)",
                        left: 0,
                        minWidth: "260px",
                        padding: "6px",
                        borderRadius: "8px",
                        background: popoverBg,
                        border: `1px solid ${borderCol}`,
                        boxShadow: "0 10px 25px rgba(0,0,0,0.22)",
                        zIndex: 40,
                        display: "flex",
                        flexDirection: "column",
                        gap: "3px",
                      }}
                    >
                      {storeys.map((st) => {
                        const visible = !hiddenStoreyIds[st.id];
                        return (
                          <label
                            key={st.id}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: "8px",
                              padding: "4px 6px",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "11.5px",
                              color: visible ? textPrimary : textMuted,
                            }}
                          >
                            <input type="checkbox" checked={visible} onChange={() => handleToggleStorey(st.id)} />
                            <span
                              style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                            >
                              {st.name}
                            </span>
                            {st.elevationM !== undefined && (
                              <span
                                style={{
                                  fontSize: "10.5px",
                                  fontFamily: "var(--font-mono, monospace)",
                                  color: textMuted,
                                }}
                              >
                                {st.elevationM.toFixed(1)}m
                              </span>
                            )}
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Domains Dropdown Popover */}
              {activeDomains.length > 0 && (
                <div style={{ position: "relative" }}>
                  <button
                    type="button"
                    aria-expanded={openMenu === "domains"}
                    onClick={() => setOpenMenu((m) => (m === "domains" ? null : "domains"))}
                    style={{
                      fontSize: "11px",
                      fontWeight: 600,
                      padding: "3px 9px",
                      borderRadius: "999px",
                      cursor: "pointer",
                      background: visibleDomainCount < activeDomains.length ? "rgba(139, 92, 246, 0.16)" : surfaceBg,
                      color: visibleDomainCount < activeDomains.length ? "#a78bfa" : textPrimary,
                      border: `1px solid ${visibleDomainCount < activeDomains.length ? "rgba(139, 92, 246, 0.45)" : borderCol}`,
                    }}
                  >
                    Domains ({visibleDomainCount}/{activeDomains.length}) ▾
                  </button>
                  {openMenu === "domains" && (
                    <div
                      style={{
                        position: "absolute",
                        top: "calc(100% + 6px)",
                        left: 0,
                        minWidth: "230px",
                        padding: "6px",
                        borderRadius: "8px",
                        background: popoverBg,
                        border: `1px solid ${borderCol}`,
                        boxShadow: "0 10px 25px rgba(0,0,0,0.22)",
                        zIndex: 40,
                        display: "flex",
                        flexDirection: "column",
                        gap: "3px",
                      }}
                    >
                      {activeDomains.map((disc) => {
                        const visible = !hiddenDisciplines[disc.id];
                        return (
                          <label
                            key={disc.id}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: "8px",
                              padding: "4px 6px",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "11.5px",
                              color: visible ? textPrimary : textMuted,
                            }}
                          >
                            <input type="checkbox" checked={visible} onChange={() => handleToggleDiscipline(disc.id)} />
                            <span
                              style={{
                                width: "8px",
                                height: "8px",
                                borderRadius: "999px",
                                background: disc.accentHex,
                                flexShrink: 0,
                              }}
                            />
                            <span style={{ flex: 1 }}>{disc.label}</span>
                            <span
                              style={{
                                fontSize: "10.5px",
                                fontFamily: "var(--font-mono, monospace)",
                                color: textMuted,
                              }}
                            >
                              {disciplineCounts[disc.id]}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                title="Ghost architectural masonry to inspect concealed Structural, HVAC, Plumbing, Electrical & Fire systems"
                onClick={() => {
                  setOpenMenu(null);
                  setXrayShell((v) => !v);
                }}
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  padding: "3px 9px",
                  borderRadius: "999px",
                  cursor: "pointer",
                  background: xrayShell ? "rgba(56, 189, 248, 0.22)" : surfaceBg,
                  color: xrayShell ? "#38bdf8" : textMuted,
                  border: `1px solid ${xrayShell ? "#38bdf8" : borderCol}`,
                }}
              >
                MEP X-Ray
              </button>
            </Box>

            <Box display="flex" alignItems="center" gap={1} style={{ flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => setShowClashes((v) => !v)}
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  padding: "3px 8px",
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
                  padding: "3px 8px",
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
            </Box>
          </Box>
        );
      })()}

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
            shadows="percentage"
            gl={{
              antialias: true,
              preserveDrawingBuffer: true,
              localClippingEnabled: true,
              toneMapping: THREE.ACESFilmicToneMapping,
              toneMappingExposure: 1.06,
            }}
            camera={{
              fov: 46,
              near: 0.1,
              far: Math.max(1200, bounds.radius * 18),
              position: [12, 9, 12],
            }}
            onPointerMissed={() => onSelectEntity?.(null)}
          >
            {xrayShell ? (
              <>
                <color attach="background" args={["#0b1120"]} />
                <ambientLight intensity={0.62} />
                <hemisphereLight args={["#e2e8f0", "#0f172a", 0.55]} />
                <directionalLight position={[22, 34, 18]} intensity={1.15} />
                <directionalLight position={[-18, 16, -20]} intensity={0.55} />
              </>
            ) : renderStyle === "photoreal" ? (
              <PhotorealLightingRig bounds={bounds} />
            ) : (
              <>
                <color attach="background" args={[isDark ? "#080c14" : "#f1f5f9"]} />
                <ambientLight intensity={isDark ? 0.55 : 0.7} />
                <hemisphereLight args={[isDark ? "#cbd5e1" : "#ffffff", isDark ? "#1e293b" : "#94a3b8", 0.55]} />
                <directionalLight position={[18, 28, 16]} intensity={1.1} castShadow />
                <directionalLight position={[-14, 12, -16]} intensity={0.45} />
              </>
            )}

            <Suspense fallback={null}>
              {renderStyle === "photoreal" && !xrayShell ? (
                <mesh
                  position={[
                    bounds.centerWorld[0],
                    bounds.minZ < -0.5 ? -0.05 : Math.min(-0.02, bounds.minZ - 0.02),
                    bounds.centerWorld[2],
                  ]}
                  rotation={[-Math.PI / 2, 0, 0]}
                  receiveShadow
                >
                  <planeGeometry args={[Math.max(260, gridSize * 3.5), Math.max(260, gridSize * 3.5)]} />
                  <meshStandardMaterial color="#d8cab4" roughness={0.95} metalness={0.0} />
                </mesh>
              ) : (
                <gridHelper
                  args={[
                    gridSize,
                    Math.min(48, Math.max(12, gridSize)),
                    xrayShell || isDark ? "#254166" : "#94a3b8",
                    xrayShell || isDark ? "#13233b" : "#cbd5e1",
                  ]}
                  position={[bounds.centerWorld[0], bounds.minZ - 0.02, bounds.centerWorld[2]]}
                />
              )}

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
                    renderStyle={renderStyle}
                    xrayShell={xrayShell}
                    pbrSpec={pbrMaterials[batch.materialKey]}
                    clipPlanes={clipPlanes}
                    onSelectEntity={onSelectEntity}
                    onHoverEntity={handleInstancedHover}
                  />
                ))}

                {individualMeshes.map(({ mesh, geometry, categoryStyle, nativeColor, materialKey, discipline }) => {
                  const isSelected = selectedEntityId === mesh.id;
                  const isHovered = hoveredId === mesh.id;
                  const isPhotoreal = renderStyle === "photoreal";
                  const isGhosted = xrayShell && discipline === "arch" && !isSelected;
                  const xrayColor = XRAY_DISCIPLINE_COLORS[discipline];
                  const pbrSpec = pbrMaterials[materialKey];
                  const baseColor = isGhosted
                    ? "#60a5fa"
                    : xrayShell
                      ? xrayColor
                      : isPhotoreal
                        ? pbrSpec.color
                        : renderStyle === "bim"
                          ? categoryStyle.color
                          : nativeColor;
                  const transparent = isGhosted
                    ? true
                    : xrayShell
                      ? false
                      : isPhotoreal
                        ? pbrSpec.transparent
                        : renderStyle === "bim"
                          ? categoryStyle.transparent
                          : false;
                  const opacity = isGhosted
                    ? 0.13
                    : xrayShell
                      ? 1
                      : isPhotoreal
                        ? pbrSpec.opacity
                        : renderStyle === "bim"
                          ? categoryStyle.opacity
                          : 1;
                  const defaultEmissive = isGhosted
                    ? "#1d4ed8"
                    : xrayShell
                      ? xrayColor
                      : isPhotoreal && pbrSpec.emissive
                        ? pbrSpec.emissive
                        : "#000000";
                  const defaultEmissiveInt = isGhosted
                    ? 0.18
                    : xrayShell
                      ? 0.32
                      : isPhotoreal && pbrSpec.emissiveIntensity
                        ? pbrSpec.emissiveIntensity
                        : 0;

                  return (
                    <mesh
                      key={`${mesh.id}-${mesh.vertices.length}`}
                      geometry={geometry}
                      castShadow={!isGhosted && !xrayShell}
                      receiveShadow={!isGhosted && !xrayShell}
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
                        key={`ind-mat-${renderStyle}-${materialKey}-${xrayShell ? "xray" : "solid"}-${isGhosted ? 1 : 0}-${isSelected ? 1 : 0}`}
                        color={isSelected ? "#38bdf8" : baseColor}
                        map={isPhotoreal && !isSelected && !xrayShell ? pbrSpec.map : null}
                        bumpMap={isPhotoreal && !isSelected && !xrayShell ? pbrSpec.bumpMap : null}
                        bumpScale={isPhotoreal && !isSelected && !xrayShell ? pbrSpec.bumpScale : 0}
                        roughness={isGhosted ? 0.25 : xrayShell ? 0.35 : isPhotoreal ? pbrSpec.roughness : 0.55}
                        metalness={isGhosted ? 0.1 : xrayShell ? 0.25 : isPhotoreal ? pbrSpec.metalness : 0.08}
                        transparent={transparent}
                        opacity={opacity}
                        depthWrite={!isGhosted}
                        emissive={isSelected ? "#0284c7" : isHovered ? "#0ea5e9" : defaultEmissive}
                        emissiveIntensity={isSelected ? 0.38 : isHovered ? 0.18 : defaultEmissiveInt}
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

              {cameraMode === "orbit" && (
                <CameraAutoFramer bounds={bounds} controlsRef={controlsRef} fitTrigger={fitTrigger} />
              )}
              {cameraMode === "walk" && (
                <WalkCameraController
                  bounds={bounds}
                  walkElevationM={walkElevationM}
                  floorTrigger={walkFloorTrigger}
                  onExitWalk={() => setCameraMode("orbit")}
                />
              )}
            </Suspense>

            {cameraMode === "orbit" && <SafeOrbitControls controlsRef={controlsRef} isFullScreen={isFullScreen} />}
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

        {/* Floating Top-Left Glass HUD: Render Style + Section Z */}
        {meshes.length > 0 && (
          <div
            style={{
              position: "absolute",
              top: "10px",
              left: "10px",
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "3px 6px",
              borderRadius: "999px",
              background: isDark || xrayShell ? "rgba(15, 23, 42, 0.78)" : "rgba(255, 255, 255, 0.84)",
              backdropFilter: "blur(8px)",
              border: `1px solid ${borderCol}`,
              zIndex: 12,
              flexWrap: "wrap",
            }}
          >
            {(
              [
                { id: "photoreal", label: "Photoreal" },
                { id: "bim", label: "BIM" },
                { id: "ifc", label: "IFC" },
              ] as const
            ).map((opt) => {
              const active = renderStyle === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setRenderStyle(opt.id)}
                  style={{
                    fontSize: "10.5px",
                    fontWeight: 600,
                    padding: "2px 7px",
                    borderRadius: "999px",
                    border: "none",
                    cursor: "pointer",
                    background: active ? "rgba(99, 102, 241, 0.24)" : "transparent",
                    color: active ? "#818cf8" : xrayShell ? "#cbd5e1" : textMuted,
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
            <span style={{ width: "1px", height: "12px", background: borderCol }} />
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                fontSize: "10.5px",
                color: sectionEnabled ? "#38bdf8" : xrayShell ? "#cbd5e1" : textMuted,
                fontWeight: 600,
                cursor: "pointer",
                paddingRight: "2px",
              }}
            >
              <input type="checkbox" checked={sectionEnabled} onChange={(e) => setSectionEnabled(e.target.checked)} />
              Section Z
            </label>
            {sectionEnabled && (
              <>
                <input
                  type="range"
                  aria-label="Horizontal section cut height"
                  min={Number((bounds.minZ - 0.1).toFixed(2))}
                  max={Number((bounds.maxZ + 0.2).toFixed(2))}
                  step={0.05}
                  value={sectionHeightM}
                  onChange={(e) => setSectionHeightM(Number(e.target.value))}
                  style={{ width: "78px", accentColor: "#38bdf8" }}
                />
                <span style={{ fontSize: "10.5px", fontFamily: "var(--font-mono, monospace)", color: "#38bdf8" }}>
                  {sectionHeightM.toFixed(1)}m
                </span>
              </>
            )}
          </div>
        )}

        {/* Floating Bottom-Left Glass HUD: Camera Mode (Orbit / Walk / Fit) */}
        {meshes.length > 0 && (
          <Box
            position="absolute"
            bottom="10px"
            left="10px"
            px={2}
            py={1}
            borderRadius="999px"
            bg={isDark || xrayShell ? "rgba(15, 23, 42, 0.8)" : "rgba(255, 255, 255, 0.86)"}
            display="flex"
            alignItems="center"
            gap={2}
            style={{
              backdropFilter: "blur(8px)",
              border: cameraMode === "walk" ? "1px solid rgba(16, 185, 129, 0.5)" : `1px solid ${borderCol}`,
              fontSize: "10.5px",
              color: xrayShell ? "#e2e8f0" : textPrimary,
              flexWrap: "wrap",
              zIndex: 12,
            }}
          >
            <div
              style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}
              role="group"
              aria-label="Camera mode"
            >
              <button
                type="button"
                onClick={() => setCameraMode("orbit")}
                style={{
                  fontSize: "10.5px",
                  fontWeight: 600,
                  padding: "2px 7px",
                  borderRadius: "999px",
                  border: "none",
                  cursor: "pointer",
                  background: cameraMode === "orbit" ? "rgba(14, 165, 233, 0.22)" : "transparent",
                  color: cameraMode === "orbit" ? "#38bdf8" : xrayShell ? "#cbd5e1" : textMuted,
                }}
              >
                Orbit
              </button>
              <button
                type="button"
                onClick={() => {
                  const groundStorey = storeys.find((s) => s.elevationM !== undefined && Math.abs(s.elevationM) < 0.5);
                  const defaultElev = groundStorey?.elevationM ?? storeys[0]?.elevationM ?? 0;
                  setWalkElevationM(Number.isFinite(defaultElev) ? defaultElev : 0);
                  setCameraMode("walk");
                }}
                style={{
                  fontSize: "10.5px",
                  fontWeight: 600,
                  padding: "2px 7px",
                  borderRadius: "999px",
                  border: "none",
                  cursor: "pointer",
                  background: cameraMode === "walk" ? "rgba(16, 185, 129, 0.22)" : "transparent",
                  color: cameraMode === "walk" ? "#10b981" : xrayShell ? "#cbd5e1" : textMuted,
                }}
              >
                Walk (WASD)
              </button>
              <button
                type="button"
                onClick={() => {
                  setCameraMode("orbit");
                  setFitTrigger((n) => n + 1);
                }}
                style={{
                  fontSize: "10.5px",
                  fontWeight: 600,
                  padding: "2px 7px",
                  borderRadius: "999px",
                  border: "none",
                  cursor: "pointer",
                  background: "transparent",
                  color: xrayShell ? "#cbd5e1" : textMuted,
                }}
              >
                Fit
              </button>
            </div>
            {cameraMode === "walk" && (
              <>
                <span style={{ color: xrayShell ? "#94a3b8" : textMuted }}>WASD · Drag · Q/E · Esc</span>
                {storeys.length > 1 && (
                  <Box display="flex" alignItems="center" gap={1}>
                    {storeys.map((st, idx) => {
                      const elev = st.elevationM ?? 0;
                      const active = Math.abs(walkElevationM - elev) < 0.05;
                      return (
                        <button
                          key={`walk-floor-${st.id}`}
                          type="button"
                          title={st.name}
                          onClick={() => {
                            setWalkElevationM(elev);
                            setWalkFloorTrigger((n) => n + 1);
                          }}
                          style={{
                            fontSize: "10px",
                            fontWeight: 600,
                            padding: "1px 5px",
                            borderRadius: "999px",
                            cursor: "pointer",
                            background: active ? "rgba(16, 185, 129, 0.22)" : "transparent",
                            color: active ? "#10b981" : xrayShell ? "#cbd5e1" : textMuted,
                            border: `1px solid ${active ? "rgba(16, 185, 129, 0.45)" : borderCol}`,
                          }}
                        >
                          {elev.toFixed(0)}m{idx === 0 ? "" : ""}
                        </button>
                      );
                    })}
                  </Box>
                )}
              </>
            )}
          </Box>
        )}

        {/* Floating Bottom-Right Parametric Gizmo / Writeback Card (shown on 3D selection without resizing canvas) */}
        {selectedEntityId !== null && selectedEntityId !== undefined && (selectedEntity || selectedMesh) && (
          <Box
            data-testid="ifc-parametric-gizmo-bar"
            position="absolute"
            bottom="10px"
            right="10px"
            p={2}
            borderRadius="10px"
            bg={isDark || xrayShell ? "rgba(15, 23, 42, 0.9)" : "rgba(255, 255, 255, 0.94)"}
            display="flex"
            flexDirection="column"
            gap={1}
            style={{
              backdropFilter: "blur(10px)",
              border: `1px solid ${borderCol}`,
              boxShadow: "0 10px 25px rgba(0,0,0,0.22)",
              maxWidth: "330px",
              fontSize: "11px",
              zIndex: 13,
            }}
          >
            <Box display="flex" alignItems="center" justifyContent="space-between" gap={2}>
              <Box display="flex" alignItems="center" gap={1} style={{ minWidth: 0 }}>
                <span style={{ fontFamily: "var(--font-mono, monospace)", color: "#38bdf8", fontWeight: 700 }}>
                  #{selectedEntityId}
                </span>
                <span style={{ fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {selectedEntity
                    ? extractEntityLabel(selectedEntity)
                    : (selectedMesh?.name ?? selectedMesh?.ifcType ?? "IFC")}
                </span>
              </Box>
              <Box display="flex" alignItems="center" gap={1}>
                {onInspectProperties && (
                  <Button size="small" onClick={() => onInspectProperties(selectedEntityId)}>
                    Pset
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
                    padding: "1px 4px",
                    fontSize: "12px",
                  }}
                  aria-label="Clear 3D selection"
                >
                  ✕
                </button>
              </Box>
            </Box>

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
                  padding: "2px 4px",
                  fontSize: "10.5px",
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
                    gap: "2px",
                    fontSize: "10.5px",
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
                      width: "48px",
                      background: subtleBg,
                      color: textPrimary,
                      border: `1px solid ${borderCol}`,
                      borderRadius: "5px",
                      padding: "2px 4px",
                      fontSize: "10.5px",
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
                  0.95m
                </Button>
              )}
            </Box>
          </Box>
        )}
      </Box>
    </Box>
  );
};

export default CadIfcViewer3D;

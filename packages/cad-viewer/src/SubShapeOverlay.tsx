// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BrepSubShapeTopology } from "@modelscript/cad";
import { Html } from "@react-three/drei";
import type { ThreeEvent } from "@react-three/fiber";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import type {
  CadComponent,
  CommitDeleteFacePayload,
  CommitEdgeBlendPayload,
  CommitPushPullPayload,
  CommitShellPayload,
  SelectedSubShape,
} from "./cad-viewer-helpers";
import type { CadGizmoMode } from "./CadCommandIsland";

export interface SubShape3DOverlayProps {
  components: readonly CadComponent[];
  topologyByComponent: ReadonlyMap<string, BrepSubShapeTopology>;
  hoveredSubShape: SelectedSubShape | null;
  selectedSubShape: SelectedSubShape | null;
  gizmoMode: CadGizmoMode;
  sceneRadius: number;
  onDraggingHandleChange?: ((dragging: boolean) => void) | undefined;
  onPushPullDragPreview?: ((offset: number | null) => void) | undefined;
  onCommitPushPull?: ((payload: CommitPushPullPayload) => void) | undefined;
  onCommitEdgeBlend?: ((payload: CommitEdgeBlendPayload) => void) | undefined;
}

function buildComponentWorldMatrix(comp: CadComponent): THREE.Matrix4 {
  const mat = new THREE.Matrix4();
  const isBakedCsgMesh = Boolean(
    comp.proceduralMesh &&
    !comp.defaults &&
    !comp.cad.uri?.startsWith("procedural://msl") &&
    !comp.cad.uri?.startsWith("urdf://") &&
    !comp.cad.rotation,
  );
  const pos = comp.cad.position ?? [0, 0, 0];
  const rot = isBakedCsgMesh ? [0, 0, 0] : (comp.cad.rotation ?? [0, 0, 0]);
  const scl = isBakedCsgMesh ? [1, 1, 1] : (comp.cad.scale ?? [1, 1, 1]);

  const euler = new THREE.Euler(
    ((rot[0] ?? 0) * Math.PI) / 180,
    ((rot[1] ?? 0) * Math.PI) / 180,
    ((rot[2] ?? 0) * Math.PI) / 180,
    "XYZ",
  );
  const quat = new THREE.Quaternion().setFromEuler(euler);
  mat.compose(
    new THREE.Vector3(pos[0] ?? 0, pos[1] ?? 0, pos[2] ?? 0),
    quat,
    new THREE.Vector3(scl[0] ?? 1, scl[1] ?? 1, scl[2] ?? 1),
  );
  return mat;
}

function buildFaceHighlightGeometry(
  comp: CadComponent,
  topology: BrepSubShapeTopology,
  faceIds: readonly string[],
  worldMat: THREE.Matrix4,
): THREE.BufferGeometry | null {
  const mesh = comp.proceduralMesh;
  if (!mesh || faceIds.length === 0) return null;

  const targetFaceIndices = new Set<number>();
  for (const id of faceIds) {
    const found = topology.faces.find((f) => f.id === id);
    if (found) targetFaceIndices.add(found.index);
  }
  if (targetFaceIndices.size === 0) return null;

  const triCount = Math.floor(mesh.indices.length / 3);
  const faceByTri = topology.faceIndexByTriangle;
  const positions: number[] = [];
  const p = new THREE.Vector3();

  for (let t = 0; t < triCount; t++) {
    const fIdx = faceByTri ? faceByTri[t] : undefined;
    const matched =
      fIdx !== undefined
        ? targetFaceIndices.has(fIdx)
        : topology.faces.some((f) => targetFaceIndices.has(f.index) && t >= f.triStart && t < f.triEnd);
    if (!matched) continue;

    for (let k = 0; k < 3; k++) {
      const vi = mesh.indices[t * 3 + k] ?? 0;
      p.set(mesh.vertices[vi * 3] ?? 0, mesh.vertices[vi * 3 + 1] ?? 0, mesh.vertices[vi * 3 + 2] ?? 0);
      p.applyMatrix4(worldMat);
      positions.push(p.x, p.y, p.z);
    }
  }

  if (positions.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

function buildEdgeHighlightGeometry(
  topology: BrepSubShapeTopology,
  edgeIds: readonly string[],
  worldMat: THREE.Matrix4,
): THREE.BufferGeometry | null {
  if (edgeIds.length === 0) return null;
  const idSet = new Set(edgeIds);
  const positions: number[] = [];
  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();

  for (const edge of topology.edges) {
    if (!idSet.has(edge.id) || edge.points.length < 2) continue;
    for (let i = 1; i < edge.points.length; i++) {
      const a = edge.points[i - 1]!;
      const b = edge.points[i]!;
      pA.set(a[0], a[1], a[2]).applyMatrix4(worldMat);
      pB.set(b[0], b[1], b[2]).applyMatrix4(worldMat);
      positions.push(pA.x, pA.y, pA.z, pB.x, pB.y, pB.z);
    }
  }

  if (positions.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return geo;
}

/**
 * 3D Sub-Shape highlight and direct-manipulation Push/Pull handle overlay.
 */
export const SubShape3DOverlay: React.FC<SubShape3DOverlayProps> = ({
  components,
  topologyByComponent,
  hoveredSubShape,
  selectedSubShape,
  gizmoMode,
  sceneRadius,
  onDraggingHandleChange,
  onPushPullDragPreview,
  onCommitPushPull,
  onCommitEdgeBlend,
}) => {
  const [dragOffset, setDragOffset] = useState<number>(0);
  const isDraggingRef = useRef(false);
  const dragStartRef = useRef<{ screenY: number; worldPoint: THREE.Vector3 } | null>(null);

  const compMap = useMemo(() => {
    const m = new Map<string, CadComponent>();
    for (const c of components) m.set(c.name, c);
    return m;
  }, [components]);

  const selectedFaceGeo = useMemo(() => {
    if (!selectedSubShape || selectedSubShape.kind !== "face") return null;
    const comp = compMap.get(selectedSubShape.componentName);
    const topo = topologyByComponent.get(selectedSubShape.componentName);
    if (!comp || !topo) return null;
    return buildFaceHighlightGeometry(comp, topo, selectedSubShape.ids, buildComponentWorldMatrix(comp));
  }, [selectedSubShape, compMap, topologyByComponent]);

  const hoveredFaceGeo = useMemo(() => {
    if (!hoveredSubShape || hoveredSubShape.kind !== "face") return null;
    if (
      selectedSubShape?.kind === "face" &&
      selectedSubShape.componentName === hoveredSubShape.componentName &&
      selectedSubShape.primaryId === hoveredSubShape.primaryId
    ) {
      return null;
    }
    const comp = compMap.get(hoveredSubShape.componentName);
    const topo = topologyByComponent.get(hoveredSubShape.componentName);
    if (!comp || !topo) return null;
    return buildFaceHighlightGeometry(comp, topo, hoveredSubShape.ids, buildComponentWorldMatrix(comp));
  }, [hoveredSubShape, selectedSubShape, compMap, topologyByComponent]);

  const selectedEdgeGeo = useMemo(() => {
    if (!selectedSubShape || selectedSubShape.kind !== "edge") return null;
    const comp = compMap.get(selectedSubShape.componentName);
    const topo = topologyByComponent.get(selectedSubShape.componentName);
    if (!comp || !topo) return null;
    return buildEdgeHighlightGeometry(topo, selectedSubShape.ids, buildComponentWorldMatrix(comp));
  }, [selectedSubShape, compMap, topologyByComponent]);

  const hoveredEdgeGeo = useMemo(() => {
    if (!hoveredSubShape || hoveredSubShape.kind !== "edge") return null;
    const comp = compMap.get(hoveredSubShape.componentName);
    const topo = topologyByComponent.get(hoveredSubShape.componentName);
    if (!comp || !topo) return null;
    return buildEdgeHighlightGeometry(topo, hoveredSubShape.ids, buildComponentWorldMatrix(comp));
  }, [hoveredSubShape, compMap, topologyByComponent]);

  useEffect(() => {
    return () => {
      selectedFaceGeo?.dispose();
    };
  }, [selectedFaceGeo]);
  useEffect(() => {
    return () => {
      hoveredFaceGeo?.dispose();
    };
  }, [hoveredFaceGeo]);
  useEffect(() => {
    return () => {
      selectedEdgeGeo?.dispose();
    };
  }, [selectedEdgeGeo]);
  useEffect(() => {
    return () => {
      hoveredEdgeGeo?.dispose();
    };
  }, [hoveredEdgeGeo]);

  // Handle pointer drag on Push/Pull arrow
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      if (!isDraggingRef.current || !dragStartRef.current) return;
      const dy = dragStartRef.current.screenY - e.clientY;
      const scale = Math.max(0.01, sceneRadius * 0.015);
      const next = Number((dy * scale).toFixed(3));
      setDragOffset(next);
      onPushPullDragPreview?.(next);
    };
    const onPointerUp = () => {
      if (!isDraggingRef.current) return;
      isDraggingRef.current = false;
      onDraggingHandleChange?.(false);
      onPushPullDragPreview?.(null);
      if (selectedSubShape?.kind === "face" && Math.abs(dragOffset) > 1e-3 && onCommitPushPull) {
        const comp = compMap.get(selectedSubShape.componentName);
        onCommitPushPull({
          componentName: selectedSubShape.componentName,
          faceId: selectedSubShape.primaryId,
          distance: dragOffset,
          normal: selectedSubShape.normal,
          centroid: selectedSubShape.centroid,
          isDelta: true,
          sourceMetadata: comp?.sourceMetadata,
        });
      }
      setDragOffset(0);
      dragStartRef.current = null;
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [
    dragOffset,
    sceneRadius,
    selectedSubShape,
    compMap,
    onCommitPushPull,
    onDraggingHandleChange,
    onPushPullDragPreview,
  ]);

  // Compute Push/Pull handle arrow transform
  const pushPullPose = useMemo(() => {
    if (
      !selectedSubShape ||
      selectedSubShape.kind !== "face" ||
      !selectedSubShape.centroid ||
      !selectedSubShape.normal
    ) {
      return null;
    }
    if (gizmoMode !== "push_pull" && gizmoMode !== "select") return null;
    const comp = compMap.get(selectedSubShape.componentName);
    if (!comp) return null;
    const worldMat = buildComponentWorldMatrix(comp);
    const origin = new THREE.Vector3(...selectedSubShape.centroid).applyMatrix4(worldMat);
    const normalMat = new THREE.Matrix3().getNormalMatrix(worldMat);
    const dir = new THREE.Vector3(...selectedSubShape.normal).applyMatrix3(normalMat).normalize();
    origin.addScaledVector(dir, dragOffset);
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    return { origin, quat };
  }, [selectedSubShape, gizmoMode, compMap, dragOffset]);

  const handleSize = Math.max(0.25, sceneRadius * 0.25);
  const vertexRadius = Math.max(0.03, sceneRadius * 0.025);

  const selectedVertexPos = useMemo(() => {
    if (!selectedSubShape || selectedSubShape.kind !== "vertex" || !selectedSubShape.centroid) return null;
    const comp = compMap.get(selectedSubShape.componentName);
    const p = new THREE.Vector3(...selectedSubShape.centroid);
    if (comp) p.applyMatrix4(buildComponentWorldMatrix(comp));
    return p;
  }, [selectedSubShape, compMap]);

  const hoveredVertexPos = useMemo(() => {
    if (!hoveredSubShape || hoveredSubShape.kind !== "vertex" || !hoveredSubShape.centroid) return null;
    const comp = compMap.get(hoveredSubShape.componentName);
    const p = new THREE.Vector3(...hoveredSubShape.centroid);
    if (comp) p.applyMatrix4(buildComponentWorldMatrix(comp));
    return p;
  }, [hoveredSubShape, compMap]);

  return (
    <group name="__subshape_overlay__">
      {hoveredFaceGeo && (
        <mesh geometry={hoveredFaceGeo} renderOrder={4}>
          <meshBasicMaterial
            color="#38bdf8"
            transparent
            opacity={0.28}
            side={THREE.DoubleSide}
            depthWrite={false}
            polygonOffset
            polygonOffsetFactor={-2}
          />
        </mesh>
      )}
      {selectedFaceGeo && (
        <mesh geometry={selectedFaceGeo} renderOrder={5}>
          <meshBasicMaterial
            color="#06b6d4"
            transparent
            opacity={0.44}
            side={THREE.DoubleSide}
            depthWrite={false}
            polygonOffset
            polygonOffsetFactor={-3}
          />
        </mesh>
      )}
      {hoveredEdgeGeo && (
        <lineSegments geometry={hoveredEdgeGeo} renderOrder={6}>
          <lineBasicMaterial color="#7dd3fc" transparent opacity={0.9} depthTest={false} />
        </lineSegments>
      )}
      {selectedEdgeGeo && (
        <lineSegments geometry={selectedEdgeGeo} renderOrder={7}>
          <lineBasicMaterial color="#f59e0b" transparent opacity={1} depthTest={false} />
        </lineSegments>
      )}
      {hoveredVertexPos && (
        <mesh position={hoveredVertexPos} renderOrder={8}>
          <sphereGeometry args={[vertexRadius, 12, 12]} />
          <meshBasicMaterial color="#7dd3fc" depthTest={false} />
        </mesh>
      )}
      {selectedVertexPos && (
        <mesh position={selectedVertexPos} renderOrder={9}>
          <sphereGeometry args={[vertexRadius * 1.25, 14, 14]} />
          <meshBasicMaterial color="#f59e0b" depthTest={false} />
        </mesh>
      )}
      {pushPullPose && (
        <group
          position={pushPullPose.origin}
          quaternion={pushPullPose.quat}
          renderOrder={10}
          onPointerDown={(e: ThreeEvent<PointerEvent>) => {
            e.stopPropagation();
            isDraggingRef.current = true;
            dragStartRef.current = { screenY: e.nativeEvent.clientY, worldPoint: e.point.clone() };
            onDraggingHandleChange?.(true);
          }}
        >
          <mesh position={[0, handleSize * 0.45, 0]}>
            <cylinderGeometry args={[handleSize * 0.045, handleSize * 0.045, handleSize * 0.9, 10]} />
            <meshBasicMaterial color="#22d3ee" depthTest={false} />
          </mesh>
          <mesh position={[0, handleSize * 1.0, 0]}>
            <coneGeometry args={[handleSize * 0.14, handleSize * 0.34, 14]} />
            <meshBasicMaterial color="#06b6d4" depthTest={false} />
          </mesh>
          <Html position={[handleSize * 0.3, handleSize * 0.65, 0]} center style={{ pointerEvents: "auto" }}>
            <div
              data-testid="cad-on-canvas-pushpull-hud"
              onClick={(ev) => ev.stopPropagation()}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "2px 6px",
                borderRadius: 6,
                background: "rgba(15, 23, 42, 0.92)",
                color: "#22d3ee",
                border: "1px solid rgba(34, 211, 238, 0.45)",
                fontSize: 10.5,
                fontWeight: 700,
                fontFamily: "var(--ms-font-mono, monospace)",
                whiteSpace: "nowrap",
              }}
            >
              <input
                type="number"
                step="0.5"
                defaultValue={Number(dragOffset.toFixed(2))}
                aria-label="Inline push/pull distance"
                onKeyDown={(ev) => {
                  ev.stopPropagation();
                  if (ev.key === "Enter" && selectedSubShape?.kind === "face" && onCommitPushPull) {
                    const v = Number.parseFloat((ev.target as HTMLInputElement).value);
                    if (Number.isFinite(v) && Math.abs(v) > 1e-4) {
                      onCommitPushPull({
                        componentName: selectedSubShape.componentName,
                        faceId: selectedSubShape.primaryId,
                        distance: v,
                        normal: selectedSubShape.normal,
                        centroid: selectedSubShape.centroid,
                        isDelta: true,
                      });
                    }
                  }
                }}
                style={{
                  width: 48,
                  background: "transparent",
                  border: "none",
                  color: "#22d3ee",
                  fontSize: 10.5,
                  fontWeight: 700,
                  outline: "none",
                }}
              />
              <span>mm</span>
            </div>
          </Html>
        </group>
      )}
      {selectedSubShape?.kind === "edge" &&
        selectedSubShape.midpoint &&
        (gizmoMode === "fillet_edge" || gizmoMode === "chamfer_edge" || gizmoMode === "select") && (
          <group position={selectedSubShape.midpoint} renderOrder={10}>
            <mesh>
              <sphereGeometry args={[vertexRadius * 1.4, 14, 14]} />
              <meshBasicMaterial color={gizmoMode === "chamfer_edge" ? "#a855f7" : "#f59e0b"} depthTest={false} />
            </mesh>
            <Html position={[0, vertexRadius * 3.2, 0]} center style={{ pointerEvents: "auto" }}>
              <div
                data-testid="cad-on-canvas-edge-hud"
                onClick={(ev) => ev.stopPropagation()}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  padding: "2px 6px",
                  borderRadius: 6,
                  background: "rgba(15, 23, 42, 0.92)",
                  color: "#fbbf24",
                  border: "1px solid rgba(251, 191, 36, 0.45)",
                  fontSize: 10.5,
                  fontWeight: 700,
                  fontFamily: "var(--ms-font-mono, monospace)",
                  whiteSpace: "nowrap",
                }}
              >
                <span>{gizmoMode === "chamfer_edge" ? "C" : "R"}</span>
                <input
                  type="number"
                  min="0.1"
                  step="0.25"
                  defaultValue={gizmoMode === "chamfer_edge" ? 1.5 : 2.0}
                  aria-label="Inline fillet or chamfer radius"
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.key === "Enter" && onCommitEdgeBlend) {
                      const v = Number.parseFloat((ev.target as HTMLInputElement).value);
                      if (Number.isFinite(v) && v > 0) {
                        onCommitEdgeBlend({
                          componentName: selectedSubShape.componentName,
                          blendKind: gizmoMode === "chamfer_edge" ? "chamfer" : "fillet",
                          edgeIds: selectedSubShape.ids,
                          amount: v,
                        });
                      }
                    }
                  }}
                  style={{
                    width: 44,
                    background: "transparent",
                    border: "none",
                    color: "#fbbf24",
                    fontSize: 10.5,
                    fontWeight: 700,
                    outline: "none",
                  }}
                />
              </div>
            </Html>
          </group>
        )}
    </group>
  );
};

export interface SubShapeDimensionPillProps {
  dark: boolean;
  selectedSubShape: SelectedSubShape;
  gizmoMode: CadGizmoMode;
  canDirectEdit: boolean;
  isStepDocument?: boolean | undefined;
  onSelectTangentChain?: (() => void) | undefined;
  onStartSketchOnFace?: (() => void) | undefined;
  onCommitPushPull?: ((payload: CommitPushPullPayload) => void) | undefined;
  onCommitEdgeBlend?: ((payload: CommitEdgeBlendPayload) => void) | undefined;
  onCommitShell?: ((payload: CommitShellPayload) => void) | undefined;
  onCommitDeleteFace?: ((payload: CommitDeleteFacePayload) => void) | undefined;
  onPromoteStepToMsx?: (() => void) | undefined;
  onClearSelection: () => void;
  sourceMetadata?: CadComponent["sourceMetadata"];
}

/**
 * Floating context-sensitive Direct CAD dimension input pill for the selected Face/Edge/Vertex.
 */
export const SubShapeDimensionPill: React.FC<SubShapeDimensionPillProps> = ({
  dark,
  selectedSubShape,
  gizmoMode,
  canDirectEdit,
  isStepDocument,
  onSelectTangentChain,
  onStartSketchOnFace,
  onCommitPushPull,
  onCommitEdgeBlend,
  onCommitShell,
  onCommitDeleteFace,
  onPromoteStepToMsx,
  onClearSelection,
  sourceMetadata,
}) => {
  const [valueInput, setValueInput] = useState<string>(
    selectedSubShape.kind === "face" ? "5.0" : gizmoMode === "chamfer_edge" ? "1.5" : "2.0",
  );
  const [edgeOp, setEdgeOp] = useState<"fillet" | "chamfer">(gizmoMode === "chamfer_edge" ? "chamfer" : "fillet");

  useEffect(() => {
    if (gizmoMode === "chamfer_edge") setEdgeOp("chamfer");
    else if (gizmoMode === "fillet_edge") setEdgeOp("fillet");
  }, [gizmoMode]);

  const bg = dark ? "rgba(15, 23, 42, 0.9)" : "rgba(255, 255, 255, 0.96)";
  const fg = dark ? "#e2e8f0" : "#0f172a";
  const muted = dark ? "#94a3b8" : "#64748b";
  const border = dark ? "rgba(34, 211, 238, 0.35)" : "rgba(8, 145, 178, 0.35)";

  const parsedNum = Number.parseFloat(valueInput);
  const isValidNum = Number.isFinite(parsedNum);

  const commitValue = () => {
    if (!isValidNum) return;
    if (selectedSubShape.kind === "face" && onCommitPushPull) {
      onCommitPushPull({
        componentName: selectedSubShape.componentName,
        faceId: selectedSubShape.primaryId,
        distance: parsedNum,
        normal: selectedSubShape.normal,
        centroid: selectedSubShape.centroid,
        isDelta: true,
        sourceMetadata,
      });
    } else if (selectedSubShape.kind === "edge" && onCommitEdgeBlend) {
      onCommitEdgeBlend({
        componentName: selectedSubShape.componentName,
        blendKind: edgeOp,
        edgeIds: selectedSubShape.ids,
        amount: Math.abs(parsedNum),
        sourceMetadata,
      });
    }
  };

  const label =
    selectedSubShape.kind === "face"
      ? `${selectedSubShape.primaryId} · ${selectedSubShape.surfaceKind ?? "surface"}${selectedSubShape.area !== undefined ? ` · ${selectedSubShape.area.toFixed(1)}` : ""}`
      : selectedSubShape.kind === "edge"
        ? `${selectedSubShape.ids.length > 1 ? `${selectedSubShape.ids.length} edges` : selectedSubShape.primaryId} · ${selectedSubShape.convexity ?? "edge"}${selectedSubShape.length !== undefined ? ` · L=${selectedSubShape.length.toFixed(1)}` : ""}`
        : `${selectedSubShape.primaryId}`;

  return (
    <div
      data-testid="cad-subshape-dimension-pill"
      style={{
        pointerEvents: "auto",
        display: "inline-flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 6,
        padding: "5px 10px",
        borderRadius: 10,
        background: bg,
        color: fg,
        border: `1px solid ${border}`,
        boxShadow: dark ? "0 8px 24px rgba(0, 0, 0, 0.45)" : "0 8px 24px rgba(15, 23, 42, 0.14)",
        backdropFilter: "blur(12px)",
        fontSize: 11.5,
      }}
    >
      <span style={{ fontWeight: 600, color: dark ? "#22d3ee" : "#0e7490" }}>{label}</span>

      {canDirectEdit && selectedSubShape.kind === "face" && (
        <>
          <input
            type="number"
            step="0.5"
            value={valueInput}
            aria-label="Push/Pull offset distance"
            onChange={(e) => setValueInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitValue();
              else if (e.key === "Escape") onClearSelection();
            }}
            style={{
              width: 68,
              padding: "2px 6px",
              borderRadius: 6,
              border: `1px solid ${dark ? "rgba(255,255,255,0.18)" : "rgba(15,23,42,0.18)"}`,
              background: dark ? "rgba(2,6,23,0.65)" : "#ffffff",
              color: fg,
              fontSize: 11.5,
              fontFamily: "var(--ms-font-mono, monospace)",
            }}
          />
          {onCommitPushPull && (
            <button
              type="button"
              onClick={commitValue}
              disabled={!isValidNum}
              style={{
                padding: "3px 8px",
                borderRadius: 6,
                border: "none",
                background: "#0891b2",
                color: "#fff",
                fontWeight: 600,
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              Push/Pull
            </button>
          )}
          {onStartSketchOnFace && selectedSubShape.surfaceKind === "plane" && (
            <button
              type="button"
              onClick={onStartSketchOnFace}
              style={{
                padding: "3px 7px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(56,189,248,0.45)" : "rgba(2,132,199,0.4)"}`,
                background: "rgba(14,165,233,0.14)",
                color: dark ? "#38bdf8" : "#0369a1",
                fontWeight: 600,
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              Sketch on Face
            </button>
          )}
          {onCommitShell && (
            <button
              type="button"
              onClick={() =>
                onCommitShell({
                  componentName: selectedSubShape.componentName,
                  openFaceIds: selectedSubShape.ids,
                  thickness: Math.abs(isValidNum ? parsedNum : 2.0),
                  sourceMetadata,
                })
              }
              style={{
                padding: "3px 7px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.16)"}`,
                background: "transparent",
                color: fg,
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              Shell
            </button>
          )}
          {onCommitDeleteFace && (
            <button
              type="button"
              onClick={() =>
                onCommitDeleteFace({
                  componentName: selectedSubShape.componentName,
                  faceIds: selectedSubShape.ids,
                  sourceMetadata,
                })
              }
              style={{
                padding: "3px 7px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(248,113,113,0.35)" : "rgba(220,38,38,0.3)"}`,
                background: "transparent",
                color: dark ? "#fca5a5" : "#b91c1c",
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              Delete Face
            </button>
          )}
        </>
      )}

      {canDirectEdit && selectedSubShape.kind === "edge" && (
        <>
          <button
            type="button"
            onClick={() => setEdgeOp((op) => (op === "fillet" ? "chamfer" : "fillet"))}
            style={{
              padding: "2px 7px",
              borderRadius: 6,
              border: `1px solid ${dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.16)"}`,
              background: "transparent",
              color: fg,
              fontSize: 11,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            {edgeOp === "fillet" ? "Fillet R" : "Chamfer D"}
          </button>
          <input
            type="number"
            min="0.05"
            step="0.25"
            value={valueInput}
            aria-label="Edge blend radius or distance"
            onChange={(e) => setValueInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitValue();
              else if (e.key === "Escape") onClearSelection();
            }}
            style={{
              width: 64,
              padding: "2px 6px",
              borderRadius: 6,
              border: `1px solid ${dark ? "rgba(255,255,255,0.18)" : "rgba(15,23,42,0.18)"}`,
              background: dark ? "rgba(2,6,23,0.65)" : "#ffffff",
              color: fg,
              fontSize: 11.5,
              fontFamily: "var(--ms-font-mono, monospace)",
            }}
          />
          {onCommitEdgeBlend && (
            <button
              type="button"
              onClick={commitValue}
              disabled={!isValidNum}
              style={{
                padding: "3px 8px",
                borderRadius: 6,
                border: "none",
                background: "#d97706",
                color: "#fff",
                fontWeight: 600,
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              Apply
            </button>
          )}
          {onSelectTangentChain && (
            <button
              type="button"
              onClick={onSelectTangentChain}
              style={{
                padding: "3px 7px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.16)"}`,
                background: "transparent",
                color: muted,
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              Tangent Chain
            </button>
          )}
        </>
      )}

      {isStepDocument && onPromoteStepToMsx && (
        <button
          type="button"
          onClick={onPromoteStepToMsx}
          title="Promote this STEP part to a non-destructive parametric .msx overlay"
          style={{
            padding: "3px 8px",
            borderRadius: 6,
            border: `1px solid ${dark ? "rgba(52,211,153,0.4)" : "rgba(5,150,105,0.35)"}`,
            background: dark ? "rgba(16,185,129,0.15)" : "rgba(16,185,129,0.1)",
            color: dark ? "#6ee7b7" : "#047857",
            fontWeight: 600,
            fontSize: 11,
            cursor: "pointer",
          }}
        >
          Promote → .msx
        </button>
      )}

      <button
        type="button"
        onClick={onClearSelection}
        aria-label="Clear sub-shape selection"
        style={{
          border: "none",
          background: "transparent",
          color: muted,
          fontSize: 13,
          cursor: "pointer",
          padding: "0 2px",
          lineHeight: 1,
        }}
      >
        ×
      </button>
    </div>
  );
};

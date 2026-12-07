// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  classifySketchEntityDof,
  createSlotEntities,
  mirrorSketchEntities,
  sketchPointTo3D,
  type Sketch2DDocument,
  type SketchConstraint2D,
  type SketchDatumName,
  type SketchEntity2D,
  type SketchPoint2D,
  type SketchProfileLoop2D,
  type SketchSolveResult,
} from "@modelscript/cad";
import { Html } from "@react-three/drei";
import type { ThreeEvent } from "@react-three/fiber";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import type { SketchToolId } from "./cad-viewer-helpers";

export interface Sketch3DCanvasProps {
  sketch: Sketch2DDocument;
  solveResult: SketchSolveResult;
  profiles: readonly SketchProfileLoop2D[];
  activeTool: SketchToolId;
  constructionMode: boolean;
  selectedEntityIds: readonly string[];
  selectedPointIds: readonly string[];
  sceneRadius: number;
  dark: boolean;
  onUpdateSketch: (updater: (prev: Sketch2DDocument) => Sketch2DDocument) => void;
  onSelectEntity: (entityId: string, additive: boolean) => void;
  onSelectPoint: (pointId: string, additive: boolean) => void;
  onDraggingChange?: ((dragging: boolean) => void) | undefined;
}

function snapSketchCoord(
  u: number,
  v: number,
  points: readonly SketchPoint2D[],
  snapDist: number,
  gridStep: number,
): { u: number; v: number; snappedPointId?: string } {
  let bestId: string | undefined;
  let bestD = snapDist;
  for (const pt of points) {
    const d = Math.hypot(pt.x - u, pt.y - v);
    if (d < bestD) {
      bestD = d;
      bestId = pt.id;
    }
  }
  if (bestId) {
    const p = points.find((pt) => pt.id === bestId)!;
    return { u: p.x, v: p.y, snappedPointId: bestId };
  }
  if (gridStep > 0) {
    return {
      u: Math.round(u / gridStep) * gridStep,
      v: Math.round(v / gridStep) * gridStep,
    };
  }
  return { u, v };
}

/**
 * Interactive 3D-projected 2D parametric sketch canvas rendered directly in the Three.js scene.
 */
export const Sketch3DCanvas: React.FC<Sketch3DCanvasProps> = ({
  sketch: _sketch,
  solveResult,
  profiles,
  activeTool,
  constructionMode,
  selectedEntityIds,
  selectedPointIds,
  sceneRadius,
  dark,
  onUpdateSketch,
  onSelectEntity,
  onSelectPoint,
  onDraggingChange,
}) => {
  const solvedSketch = solveResult.sketch;
  const plane = solvedSketch.plane;

  const [draftPoints, setDraftPoints] = useState<[number, number][]>([]);
  const [hoverUV, setHoverUV] = useState<[number, number] | null>(null);
  const [draggingPointId, setDraggingPointId] = useState<string | null>(null);
  const downScreenRef = useRef<[number, number]>([0, 0]);

  const planeScale = Math.max(10, sceneRadius * 2.2);
  const gridStep = Math.pow(10, Math.floor(Math.log10(Math.max(0.2, planeScale / 12))));
  const snapDist = Math.max(0.25, planeScale * 0.03);

  const planeQuaternion = useMemo(() => {
    const m = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(...plane.uAxis),
      new THREE.Vector3(...plane.vAxis),
      new THREE.Vector3(...plane.normal),
    );
    return new THREE.Quaternion().setFromRotationMatrix(m);
  }, [plane]);

  const planePosition = useMemo(
    () => new THREE.Vector3(...plane.origin).addScaledVector(new THREE.Vector3(...plane.normal), 0.015),
    [plane],
  );

  const ptMap = useMemo(() => {
    const m = new Map<string, SketchPoint2D>();
    for (const p of solvedSketch.points) m.set(p.id, p);
    return m;
  }, [solvedSketch.points]);

  // Color entities by constraint solver DOF rank (under=blue, fully=green/white, over=red)
  const dofClassification = useMemo(() => classifySketchEntityDof(solveResult), [solveResult]);
  const statusColor =
    solveResult.status === "fully_constrained"
      ? "#10b981"
      : solveResult.status === "inconsistent" || solveResult.status === "over_constrained"
        ? "#ef4444"
        : "#38bdf8";

  const getEntityPoints3D = useCallback(
    (ent: SketchEntity2D): THREE.Vector3[] => {
      if (ent.kind === "line") {
        const a = ptMap.get(ent.startId);
        const b = ptMap.get(ent.endId);
        if (!a || !b) return [];
        return [
          new THREE.Vector3(...sketchPointTo3D(plane, a.x, a.y)),
          new THREE.Vector3(...sketchPointTo3D(plane, b.x, b.y)),
        ];
      }
      if (ent.kind === "circle") {
        const c = ptMap.get(ent.centerId);
        if (!c) return [];
        const pts: THREE.Vector3[] = [];
        const segs = 40;
        for (let i = 0; i <= segs; i++) {
          const ang = (i / segs) * Math.PI * 2;
          pts.push(
            new THREE.Vector3(
              ...sketchPointTo3D(plane, c.x + ent.radius * Math.cos(ang), c.y + ent.radius * Math.sin(ang)),
            ),
          );
        }
        return pts;
      }
      const c = ptMap.get(ent.centerId);
      const s = ptMap.get(ent.startId);
      const e = ptMap.get(ent.endId);
      if (!c || !s || !e) return [];
      const a0 = Math.atan2(s.y - c.y, s.x - c.x);
      const a1 = Math.atan2(e.y - c.y, e.x - c.x);
      const ccw = ent.ccw ?? true;
      let sweep = a1 - a0;
      if (ccw && sweep <= 0) sweep += Math.PI * 2;
      if (!ccw && sweep >= 0) sweep -= Math.PI * 2;
      const steps = Math.max(8, Math.ceil((Math.abs(sweep) / (Math.PI * 2)) * 36));
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i <= steps; i++) {
        const ang = a0 + (sweep * i) / steps;
        pts.push(
          new THREE.Vector3(
            ...sketchPointTo3D(plane, c.x + ent.radius * Math.cos(ang), c.y + ent.radius * Math.sin(ang)),
          ),
        );
      }
      return pts;
    },
    [plane, ptMap],
  );

  // Build closed profile translucent fill geometry
  const profileFillGeometries = useMemo(() => {
    const geos: THREE.BufferGeometry[] = [];
    for (const loop of profiles) {
      if (loop.isHole || loop.points.length < 3) continue;
      const shape = new THREE.Shape();
      shape.moveTo(loop.points[0]![0], loop.points[0]![1]);
      for (let i = 1; i < loop.points.length; i++) {
        shape.lineTo(loop.points[i]![0], loop.points[i]![1]);
      }
      shape.closePath();
      for (const hole of profiles) {
        if (!hole.isHole || hole.points.length < 3) continue;
        const path = new THREE.Path();
        path.moveTo(hole.points[0]![0], hole.points[0]![1]);
        for (let i = 1; i < hole.points.length; i++) {
          path.lineTo(hole.points[i]![0], hole.points[i]![1]);
        }
        path.closePath();
        shape.holes.push(path);
      }
      geos.push(new THREE.ShapeGeometry(shape));
    }
    return geos;
  }, [profiles]);

  useEffect(() => {
    return () => {
      for (const g of profileFillGeometries) g.dispose();
    };
  }, [profileFillGeometries]);

  // Finish spline stroke on Enter/Escape or release dragged point on window pointerup
  useEffect(() => {
    const onPointerUp = () => {
      if (draggingPointId) {
        setDraggingPointId(null);
        onDraggingChange?.(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (activeTool === "spline" && draftPoints.length >= 2 && e.key === "Enter") {
        commitSplineChain(draftPoints);
        setDraftPoints([]);
      } else if (e.key === "Escape") {
        setDraftPoints([]);
        if (draggingPointId) {
          setDraggingPointId(null);
          onDraggingChange?.(false);
        }
      }
    };
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("keydown", onKeyDown);
    };
  });

  const commitSplineChain = (ptsUV: readonly [number, number][]) => {
    if (ptsUV.length < 2) return;
    onUpdateSketch((prev) => {
      const nextPts = [...prev.points];
      const nextEnts = [...prev.entities];
      const uid = `${Date.now().toString(36)}_${nextEnts.length}`;
      const ptIds = ptsUV.map(([u, v], idx) => {
        const id = `sp_pt_${uid}_${idx}`;
        nextPts.push({ id, x: u, y: v, construction: constructionMode });
        return id;
      });
      for (let i = 1; i < ptIds.length; i++) {
        nextEnts.push({
          id: `spline_seg_${uid}_${i}`,
          kind: "line",
          startId: ptIds[i - 1]!,
          endId: ptIds[i]!,
          construction: constructionMode,
        });
      }
      return { ...prev, points: nextPts, entities: nextEnts };
    });
  };

  const handleTrimEntity = useCallback(
    (entId: string) => {
      onUpdateSketch((prev) => ({
        ...prev,
        entities: prev.entities.filter((e) => e.id !== entId),
        constraints: prev.constraints.filter((c) => {
          if ("lineId" in c && c.lineId === entId) return false;
          if ("entityId" in c && c.entityId === entId) return false;
          if ("lineA" in c && (c.lineA === entId || c.lineB === entId)) return false;
          if ("entityA" in c && (c.entityA === entId || c.entityB === entId)) return false;
          return true;
        }),
      }));
    },
    [onUpdateSketch],
  );

  const handleOffsetEntity = useCallback(
    (entId: string) => {
      const dist = Math.max(0.5, gridStep);
      onUpdateSketch((prev) => {
        const ent = prev.entities.find((e) => e.id === entId);
        if (!ent) return prev;
        const uid = `${Date.now().toString(36)}_${prev.entities.length}`;
        if (ent.kind === "circle") {
          return {
            ...prev,
            entities: [
              ...prev.entities,
              {
                id: `offset_circle_${uid}`,
                kind: "circle",
                centerId: ent.centerId,
                radius: ent.radius + dist,
                construction: constructionMode,
              },
            ],
          };
        }
        if (ent.kind === "line") {
          const pA = prev.points.find((p) => p.id === ent.startId);
          const pB = prev.points.find((p) => p.id === ent.endId);
          if (!pA || !pB) return prev;
          const dx = pB.x - pA.x;
          const dy = pB.y - pA.y;
          const len = Math.hypot(dx, dy) || 1;
          const nx = (-dy / len) * dist;
          const ny = (dx / len) * dist;
          const nStart = `off_pt_${uid}_0`;
          const nEnd = `off_pt_${uid}_1`;
          return {
            ...prev,
            points: [
              ...prev.points,
              { id: nStart, x: pA.x + nx, y: pA.y + ny, construction: constructionMode },
              { id: nEnd, x: pB.x + nx, y: pB.y + ny, construction: constructionMode },
            ],
            entities: [
              ...prev.entities,
              {
                id: `offset_line_${uid}`,
                kind: "line",
                startId: nStart,
                endId: nEnd,
                construction: constructionMode,
              },
            ],
          };
        }
        return prev;
      });
    },
    [gridStep, constructionMode, onUpdateSketch],
  );

  const eventToUV = useCallback(
    (e: ThreeEvent<PointerEvent | MouseEvent>): { u: number; v: number; snappedPointId?: string } => {
      const dx = e.point.x - plane.origin[0];
      const dy = e.point.y - plane.origin[1];
      const dz = e.point.z - plane.origin[2];
      const rawU = dx * plane.uAxis[0] + dy * plane.uAxis[1] + dz * plane.uAxis[2];
      const rawV = dx * plane.vAxis[0] + dy * plane.vAxis[1] + dz * plane.vAxis[2];
      return snapSketchCoord(rawU, rawV, solvedSketch.points, snapDist, gridStep);
    },
    [plane, solvedSketch.points, snapDist, gridStep],
  );

  const commitDrawnShape = useCallback(
    (ptsUV: readonly [number, number][], startSnapId?: string, endSnapId?: string) => {
      onUpdateSketch((prev) => {
        const nextPts = [...prev.points];
        const nextEnts = [...prev.entities];
        const nextConstraints = [...prev.constraints];
        const uid = `${Date.now().toString(36)}_${nextEnts.length}`;

        const ensurePoint = (u: number, v: number, snapId?: string): string => {
          if (snapId && nextPts.some((p) => p.id === snapId)) return snapId;
          const id = `pt_${uid}_${nextPts.length}`;
          nextPts.push({ id, x: u, y: v, construction: constructionMode });
          return id;
        };

        if (activeTool === "line" && ptsUV.length >= 2) {
          const [u0, v0] = ptsUV[0]!;
          const [u1, v1] = ptsUV[1]!;
          if (Math.hypot(u1 - u0, v1 - v0) < 1e-4) return prev;
          const p0 = ensurePoint(u0, v0, startSnapId);
          const p1 = ensurePoint(u1, v1, endSnapId);
          nextEnts.push({
            id: `line_${uid}`,
            kind: "line",
            startId: p0,
            endId: p1,
            construction: constructionMode,
          });
        } else if (activeTool === "rect" && ptsUV.length >= 2) {
          const [u0, v0] = ptsUV[0]!;
          const [u1, v1] = ptsUV[1]!;
          if (Math.abs(u1 - u0) < 1e-4 || Math.abs(v1 - v0) < 1e-4) return prev;
          const p0 = ensurePoint(u0, v0, startSnapId);
          const p1 = ensurePoint(u1, v0);
          const p2 = ensurePoint(u1, v1, endSnapId);
          const p3 = ensurePoint(u0, v1);
          const l0 = `line_${uid}_0`;
          const l1 = `line_${uid}_1`;
          const l2 = `line_${uid}_2`;
          const l3 = `line_${uid}_3`;
          nextEnts.push(
            { id: l0, kind: "line", startId: p0, endId: p1, construction: constructionMode },
            { id: l1, kind: "line", startId: p1, endId: p2, construction: constructionMode },
            { id: l2, kind: "line", startId: p2, endId: p3, construction: constructionMode },
            { id: l3, kind: "line", startId: p3, endId: p0, construction: constructionMode },
          );
          nextConstraints.push(
            { id: `c_${uid}_h0`, kind: "horizontal", lineId: l0 },
            { id: `c_${uid}_v1`, kind: "vertical", lineId: l1 },
            { id: `c_${uid}_h2`, kind: "horizontal", lineId: l2 },
            { id: `c_${uid}_v3`, kind: "vertical", lineId: l3 },
          );
        } else if (activeTool === "circle" && ptsUV.length >= 2) {
          const [cu, cv] = ptsUV[0]!;
          const [ru, rv] = ptsUV[1]!;
          const radius = Math.hypot(ru - cu, rv - cv);
          if (radius < 1e-4) return prev;
          const cp = ensurePoint(cu, cv, startSnapId);
          nextEnts.push({
            id: `circle_${uid}`,
            kind: "circle",
            centerId: cp,
            radius,
            construction: constructionMode,
          });
        } else if (activeTool === "arc" && ptsUV.length >= 3) {
          const [cu, cv] = ptsUV[0]!;
          const [su, sv] = ptsUV[1]!;
          const [eu, ev] = ptsUV[2]!;
          const radius = Math.hypot(su - cu, sv - cv);
          if (radius < 1e-4) return prev;
          const cp = ensurePoint(cu, cv, startSnapId);
          const sp = ensurePoint(su, sv);
          const angEnd = Math.atan2(ev - cv, eu - cu);
          const ep = ensurePoint(cu + radius * Math.cos(angEnd), cv + radius * Math.sin(angEnd), endSnapId);
          nextEnts.push({
            id: `arc_${uid}`,
            kind: "arc",
            centerId: cp,
            startId: sp,
            endId: ep,
            radius,
            ccw: true,
            construction: constructionMode,
          });
        }

        return {
          ...prev,
          points: nextPts,
          entities: nextEnts,
          constraints: nextConstraints,
        };
      });
    },
    [activeTool, constructionMode, onUpdateSketch],
  );

  const startSnapRef = useRef<string | undefined>(undefined);

  const handlePlanePointerDown = (e: ThreeEvent<PointerEvent>) => {
    downScreenRef.current = [e.nativeEvent.clientX, e.nativeEvent.clientY];
    if (activeTool !== "select" && activeTool !== "trim" && activeTool !== "offset") {
      onDraggingChange?.(true);
    }
  };

  const handlePlanePointerMove = (e: ThreeEvent<PointerEvent>) => {
    if (draggingPointId) {
      e.stopPropagation();
      const dx = e.point.x - plane.origin[0];
      const dy = e.point.y - plane.origin[1];
      const dz = e.point.z - plane.origin[2];
      const u = dx * plane.uAxis[0] + dy * plane.uAxis[1] + dz * plane.uAxis[2];
      const v = dx * plane.vAxis[0] + dy * plane.vAxis[1] + dz * plane.vAxis[2];
      onUpdateSketch((prev) => ({
        ...prev,
        points: prev.points.map((pt) => (pt.id === draggingPointId && !pt.fixed ? { ...pt, x: u, y: v } : pt)),
      }));
      return;
    }
    if (activeTool === "select" || activeTool === "trim" || activeTool === "offset") {
      if (hoverUV) setHoverUV(null);
      return;
    }
    const uv = eventToUV(e);
    setHoverUV([uv.u, uv.v]);
  };

  const handlePlaneClick = (e: ThreeEvent<MouseEvent>) => {
    onDraggingChange?.(false);
    if (activeTool === "select" || activeTool === "trim" || activeTool === "offset") return;
    if (
      Math.hypot(e.nativeEvent.clientX - downScreenRef.current[0], e.nativeEvent.clientY - downScreenRef.current[1]) > 5
    ) {
      return;
    }
    e.stopPropagation();
    const uv = eventToUV(e);

    if (activeTool === "spline") {
      if (draftPoints.length >= 2) {
        const first = draftPoints[0]!;
        if (Math.hypot(uv.u - first[0], uv.v - first[1]) <= snapDist) {
          commitSplineChain([...draftPoints, first]);
          setDraftPoints([]);
          return;
        }
      }
      setDraftPoints([...draftPoints, [uv.u, uv.v]]);
      return;
    }

    if (draftPoints.length === 0) {
      startSnapRef.current = uv.snappedPointId;
      setDraftPoints([[uv.u, uv.v]]);
      return;
    }

    if (activeTool === "arc" && draftPoints.length === 1) {
      setDraftPoints([...draftPoints, [uv.u, uv.v]]);
      return;
    }

    if (activeTool === "slot" && draftPoints.length === 1) {
      const [u0, v0] = draftPoints[0]!;
      const slot = createSlotEntities(u0, v0, uv.u, uv.v, Math.max(1, gridStep), `slot_${Date.now().toString(36)}`);
      onUpdateSketch((prev) => ({
        ...prev,
        points: [...prev.points, ...slot.points],
        entities: [...prev.entities, ...slot.entities],
      }));
      setDraftPoints([]);
      startSnapRef.current = undefined;
      return;
    }

    const combined = [...draftPoints, [uv.u, uv.v] as [number, number]];
    commitDrawnShape(combined, startSnapRef.current, uv.snappedPointId);
    setDraftPoints([]);
    startSnapRef.current = undefined;
  };

  // Live preview segments while drawing
  const previewLinePoints = useMemo(() => {
    if (draftPoints.length === 0 || !hoverUV) return null;
    const [u0, v0] = draftPoints[0]!;
    const [u1, v1] = hoverUV;
    if (activeTool === "spline") {
      return [
        ...draftPoints.map(([u, v]) => new THREE.Vector3(...sketchPointTo3D(plane, u, v))),
        new THREE.Vector3(...sketchPointTo3D(plane, u1, v1)),
      ];
    }
    if (activeTool === "line") {
      return [
        new THREE.Vector3(...sketchPointTo3D(plane, u0, v0)),
        new THREE.Vector3(...sketchPointTo3D(plane, u1, v1)),
      ];
    }
    if (activeTool === "rect") {
      return [
        new THREE.Vector3(...sketchPointTo3D(plane, u0, v0)),
        new THREE.Vector3(...sketchPointTo3D(plane, u1, v0)),
        new THREE.Vector3(...sketchPointTo3D(plane, u1, v1)),
        new THREE.Vector3(...sketchPointTo3D(plane, u0, v1)),
        new THREE.Vector3(...sketchPointTo3D(plane, u0, v0)),
      ];
    }
    if (activeTool === "circle") {
      const r = Math.hypot(u1 - u0, v1 - v0);
      if (r < 1e-4) return null;
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i <= 36; i++) {
        const a = (i / 36) * Math.PI * 2;
        pts.push(new THREE.Vector3(...sketchPointTo3D(plane, u0 + r * Math.cos(a), v0 + r * Math.sin(a))));
      }
      return pts;
    }
    return null;
  }, [draftPoints, hoverUV, activeTool, plane]);

  const ptRadius = Math.max(0.035, planeScale * 0.008);

  return (
    <group name="__sketch_overlay_3d__">
      {/* Interactive sketch plane quad & subtle grid */}
      <group position={planePosition} quaternion={planeQuaternion}>
        <mesh
          onPointerDown={handlePlanePointerDown}
          onPointerMove={handlePlanePointerMove}
          onClick={handlePlaneClick}
          renderOrder={2}
        >
          <planeGeometry args={[planeScale, planeScale]} />
          <meshBasicMaterial
            color={dark ? "#0ea5e9" : "#0284c7"}
            transparent
            opacity={0.07}
            side={THREE.DoubleSide}
            depthWrite={false}
          />
        </mesh>

        {/* Closed profile fills */}
        {profileFillGeometries.map((geo, idx) => (
          <mesh key={`prof_fill_${idx}`} geometry={geo} position={[0, 0, 0.004]} renderOrder={3}>
            <meshBasicMaterial color="#06b6d4" transparent opacity={0.18} side={THREE.DoubleSide} depthWrite={false} />
          </mesh>
        ))}

        {/* Sketch grid lines */}
        <gridHelper
          args={[
            planeScale,
            Math.max(4, Math.round(planeScale / Math.max(1e-3, gridStep))),
            "#0ea5e9",
            dark ? "#1e293b" : "#cbd5e1",
          ]}
          rotation={[Math.PI / 2, 0, 0]}
        />
      </group>

      {/* Solved entities (colored by per-entity DOF status) */}
      {solvedSketch.entities.map((ent) => {
        const pts = getEntityPoints3D(ent);
        if (pts.length < 2) return null;
        const isSelected = selectedEntityIds.includes(ent.id);
        const dofStat = dofClassification.entities[ent.id];
        const dofCol =
          dofStat === "over" ? "#ef4444" : dofStat === "fully" ? (dark ? "#e2e8f0" : "#0f172a") : "#38bdf8";
        const col = isSelected ? "#f59e0b" : ent.construction ? "#fb923c" : dofCol || statusColor;
        const segCount = pts.length - 1;
        const positions = new Float32Array(segCount * 6);
        for (let i = 0; i < segCount; i++) {
          const a = pts[i]!;
          const b = pts[i + 1]!;
          positions[i * 6] = a.x;
          positions[i * 6 + 1] = a.y;
          positions[i * 6 + 2] = a.z;
          positions[i * 6 + 3] = b.x;
          positions[i * 6 + 4] = b.y;
          positions[i * 6 + 5] = b.z;
        }
        return (
          <lineSegments
            key={ent.id}
            onClick={(e: ThreeEvent<MouseEvent>) => {
              if (activeTool === "trim") {
                e.stopPropagation();
                handleTrimEntity(ent.id);
                return;
              }
              if (activeTool === "offset") {
                e.stopPropagation();
                handleOffsetEntity(ent.id);
                return;
              }
              if (activeTool === "mirror" && ent.kind === "line") {
                e.stopPropagation();
                onUpdateSketch((prev) => mirrorSketchEntities(prev, ent.id));
                return;
              }
              if (activeTool !== "select" && activeTool !== "project") return;
              e.stopPropagation();
              onSelectEntity(ent.id, e.shiftKey);
            }}
            renderOrder={6}
          >
            <bufferGeometry>
              <bufferAttribute attach="attributes-position" args={[positions, 3]} />
            </bufferGeometry>
            <lineBasicMaterial color={col} transparent opacity={ent.construction ? 0.55 : 0.98} depthTest={false} />
          </lineSegments>
        );
      })}

      {/* Live draft preview */}
      {previewLinePoints &&
        previewLinePoints.length >= 2 &&
        (() => {
          const segCount = previewLinePoints.length - 1;
          const pos = new Float32Array(segCount * 6);
          for (let i = 0; i < segCount; i++) {
            const a = previewLinePoints[i]!;
            const b = previewLinePoints[i + 1]!;
            pos[i * 6] = a.x;
            pos[i * 6 + 1] = a.y;
            pos[i * 6 + 2] = a.z;
            pos[i * 6 + 3] = b.x;
            pos[i * 6 + 4] = b.y;
            pos[i * 6 + 5] = b.z;
          }
          return (
            <lineSegments renderOrder={7}>
              <bufferGeometry>
                <bufferAttribute attach="attributes-position" args={[pos, 3]} />
              </bufferGeometry>
              <lineBasicMaterial color="#fbbf24" depthTest={false} />
            </lineSegments>
          );
        })()}

      {/* Sketch points (draggable in select mode) */}
      {solvedSketch.points.map((pt) => {
        const p3 = sketchPointTo3D(plane, pt.x, pt.y);
        const isSel = selectedPointIds.includes(pt.id);
        const col = isSel ? "#f59e0b" : pt.fixed ? "#22c55e" : pt.construction ? "#94a3b8" : "#e2e8f0";
        return (
          <mesh
            key={pt.id}
            position={p3}
            renderOrder={8}
            onPointerDown={(e: ThreeEvent<PointerEvent>) => {
              if (activeTool !== "select" || pt.fixed) return;
              e.stopPropagation();
              setDraggingPointId(pt.id);
              onDraggingChange?.(true);
            }}
            onClick={(e: ThreeEvent<MouseEvent>) => {
              if (activeTool !== "select") return;
              e.stopPropagation();
              onSelectPoint(pt.id, e.shiftKey);
            }}
          >
            <sphereGeometry args={[isSel ? ptRadius * 1.4 : ptRadius, 10, 10]} />
            <meshBasicMaterial color={col} depthTest={false} />
          </mesh>
        );
      })}

      {/* Constraint glyph badges */}
      {solvedSketch.constraints.slice(0, 16).map((c) => {
        let badgePos: readonly [number, number, number] | null = null;
        let glyph = "";
        if (c.kind === "horizontal" || c.kind === "vertical") {
          const l = solvedSketch.entities.find((e) => e.id === c.lineId && e.kind === "line");
          if (l && l.kind === "line") {
            const a = ptMap.get(l.startId);
            const b = ptMap.get(l.endId);
            if (a && b) badgePos = sketchPointTo3D(plane, (a.x + b.x) * 0.5, (a.y + b.y) * 0.5);
          }
          glyph = c.kind === "horizontal" ? "H" : "V";
        } else if (c.kind === "distance" || c.kind === "horizontal_distance" || c.kind === "vertical_distance") {
          const a = ptMap.get(c.pointA);
          const b = ptMap.get(c.pointB);
          if (a && b) badgePos = sketchPointTo3D(plane, (a.x + b.x) * 0.5, (a.y + b.y) * 0.5);
          glyph = `${c.value.toFixed(1)}`;
        } else if (c.kind === "radius") {
          const circ = solvedSketch.entities.find((e) => e.id === c.entityId && e.kind !== "line");
          if (circ && circ.kind !== "line") {
            const cp = ptMap.get(circ.centerId);
            if (cp) badgePos = sketchPointTo3D(plane, cp.x + circ.radius * 0.7, cp.y + circ.radius * 0.7);
          }
          glyph = `R${c.value.toFixed(1)}`;
        } else if (c.kind === "perpendicular" || c.kind === "parallel" || c.kind === "equal_length") {
          const l = solvedSketch.entities.find((e) => e.id === c.lineA && e.kind === "line");
          if (l && l.kind === "line") {
            const a = ptMap.get(l.startId);
            const b = ptMap.get(l.endId);
            if (a && b) badgePos = sketchPointTo3D(plane, (a.x + b.x) * 0.5, (a.y + b.y) * 0.5);
          }
          glyph = c.kind === "perpendicular" ? "⊥" : c.kind === "parallel" ? "∥" : "=";
        }
        if (!badgePos || !glyph) return null;
        return (
          <Html
            key={`cbadge_${c.id}`}
            position={[badgePos[0], badgePos[1], badgePos[2]]}
            center
            style={{ pointerEvents: "none" }}
          >
            <span
              style={{
                padding: "1px 4px",
                borderRadius: 4,
                background: dark ? "rgba(15, 23, 42, 0.85)" : "rgba(255, 255, 255, 0.9)",
                color: dark ? "#38bdf8" : "#0369a1",
                border: "1px solid rgba(56, 189, 248, 0.4)",
                fontSize: 9.5,
                fontWeight: 700,
                whiteSpace: "nowrap",
              }}
            >
              {glyph}
            </span>
          </Html>
        );
      })}
    </group>
  );
};

export interface SketchToolbarHUDProps {
  dark: boolean;
  sketch: Sketch2DDocument;
  solveResult: SketchSolveResult;
  profiles: readonly SketchProfileLoop2D[];
  activeTool: SketchToolId;
  onChangeTool: (tool: SketchToolId) => void;
  constructionMode: boolean;
  onToggleConstruction: () => void;
  selectedEntityIds: readonly string[];
  selectedPointIds: readonly string[];
  onSwitchDatum: (datum: SketchDatumName) => void;
  onAlignCameraNormal?: (() => void) | undefined;
  onAddConstraint: (constraint: SketchConstraint2D) => void;
  onCommit: (operation: "extrude" | "cut" | "revolve" | "sketch_only", depth: number, angle: number) => void;
  onCancel: () => void;
}

/**
 * Floating 2D Sketcher toolbar displaying drawing tools, constraint actions,
 * live DOF status badge, and Extrude/Cut/Revolve finish actions.
 */
export const SketchToolbarHUD: React.FC<SketchToolbarHUDProps> = ({
  dark,
  sketch,
  solveResult,
  profiles,
  activeTool,
  onChangeTool,
  constructionMode,
  onToggleConstruction,
  selectedEntityIds,
  selectedPointIds,
  onSwitchDatum,
  onAlignCameraNormal,
  onAddConstraint,
  onCommit,
  onCancel,
}) => {
  const [depthInput, setDepthInput] = useState<string>("10");
  const [dimValueInput, setDimValueInput] = useState<string>("20");

  const bg = dark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.96)";
  const fg = dark ? "#e2e8f0" : "#0f172a";
  const muted = dark ? "#94a3b8" : "#64748b";
  const border = dark ? "rgba(56, 189, 248, 0.35)" : "rgba(2, 132, 199, 0.3)";

  const dofColor =
    solveResult.status === "fully_constrained"
      ? "#10b981"
      : solveResult.status === "inconsistent" || solveResult.status === "over_constrained"
        ? "#ef4444"
        : "#38bdf8";

  const statusText =
    solveResult.status === "fully_constrained"
      ? "Fully Constrained"
      : solveResult.status === "inconsistent"
        ? "Inconsistent"
        : solveResult.status === "over_constrained"
          ? "Over-Constrained"
          : `DOF: ${solveResult.dof}`;

  const entById = useMemo(() => {
    const m = new Map<string, SketchEntity2D>();
    for (const e of solveResult.sketch.entities) m.set(e.id, e);
    return m;
  }, [solveResult.sketch.entities]);

  const ptById = useMemo(() => {
    const m = new Map<string, SketchPoint2D>();
    for (const p of solveResult.sketch.points) m.set(p.id, p);
    return m;
  }, [solveResult.sketch.points]);

  const btnStyle = (active: boolean): React.CSSProperties => ({
    padding: "3px 8px",
    borderRadius: 6,
    border: active
      ? "1px solid rgba(56, 189, 248, 0.6)"
      : `1px solid ${dark ? "rgba(255,255,255,0.12)" : "rgba(15,23,42,0.12)"}`,
    background: active ? "rgba(14, 165, 233, 0.22)" : "transparent",
    color: active ? (dark ? "#38bdf8" : "#0369a1") : fg,
    fontSize: 11,
    fontWeight: active ? 700 : 500,
    cursor: "pointer",
  });

  const depthNum = Math.max(0.1, Number.parseFloat(depthInput) || 10);
  const dimNum = Number.parseFloat(dimValueInput);

  const uid = () => `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  return (
    <div
      data-testid="cad-sketch-toolbar"
      style={{
        pointerEvents: "auto",
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: "8px 10px",
        borderRadius: 12,
        background: bg,
        color: fg,
        border: `1px solid ${border}`,
        boxShadow: dark ? "0 10px 30px rgba(0,0,0,0.5)" : "0 10px 30px rgba(15,23,42,0.14)",
        backdropFilter: "blur(14px)",
        fontSize: 11.5,
        maxWidth: "100%",
      }}
    >
      {/* Row 1: Plane + Drawing Tools + Solver Status */}
      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
        <span style={{ fontWeight: 700, color: "#38bdf8", marginRight: 4 }}>
          {sketch.plane.kind === "face" ? `Sketch (${sketch.plane.faceId})` : "Sketch"}
        </span>
        {sketch.plane.kind === "datum" &&
          (["XY", "XZ", "YZ"] as const).map((d) => (
            <button key={d} type="button" onClick={() => onSwitchDatum(d)} style={btnStyle(sketch.plane.datum === d)}>
              {d}
            </button>
          ))}

        <span style={{ width: 1, height: 14, background: muted, opacity: 0.3, margin: "0 3px" }} />

        {(
          [
            { id: "select", label: "Select" },
            { id: "line", label: "Line" },
            { id: "rect", label: "Rect" },
            { id: "circle", label: "Circle" },
            { id: "arc", label: "Arc" },
            { id: "slot", label: "Slot" },
            { id: "spline", label: "Spline" },
            { id: "trim", label: "Trim" },
            { id: "offset", label: "Offset" },
            { id: "mirror", label: "Mirror" },
            { id: "project", label: "Use Edge" },
          ] as Array<{ id: SketchToolId; label: string }>
        ).map((t) => (
          <button key={t.id} type="button" onClick={() => onChangeTool(t.id)} style={btnStyle(activeTool === t.id)}>
            {t.label}
          </button>
        ))}

        <button type="button" onClick={onToggleConstruction} style={btnStyle(constructionMode)}>
          Constr
        </button>

        {onAlignCameraNormal && (
          <button
            type="button"
            onClick={onAlignCameraNormal}
            style={btnStyle(false)}
            title="Align camera normal to sketch plane"
          >
            Normal To
          </button>
        )}

        <span
          style={{
            marginLeft: "auto",
            padding: "2px 7px",
            borderRadius: 999,
            background: dark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.06)",
            color: dofColor,
            fontWeight: 700,
            fontSize: 10.5,
          }}
        >
          {statusText} · {profiles.length} {profiles.length === 1 ? "loop" : "loops"}
        </span>
      </div>

      {/* Row 2: Constraints & Finish Actions */}
      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
        <button
          type="button"
          title="Horizontal (select 1 line)"
          disabled={selectedEntityIds.length !== 1 || entById.get(selectedEntityIds[0]!)?.kind !== "line"}
          onClick={() => onAddConstraint({ id: uid(), kind: "horizontal", lineId: selectedEntityIds[0]! })}
          style={btnStyle(false)}
        >
          H
        </button>
        <button
          type="button"
          title="Vertical (select 1 line)"
          disabled={selectedEntityIds.length !== 1 || entById.get(selectedEntityIds[0]!)?.kind !== "line"}
          onClick={() => onAddConstraint({ id: uid(), kind: "vertical", lineId: selectedEntityIds[0]! })}
          style={btnStyle(false)}
        >
          V
        </button>
        <button
          type="button"
          title="Parallel (select 2 lines)"
          disabled={
            selectedEntityIds.length !== 2 ||
            entById.get(selectedEntityIds[0]!)?.kind !== "line" ||
            entById.get(selectedEntityIds[1]!)?.kind !== "line"
          }
          onClick={() =>
            onAddConstraint({
              id: uid(),
              kind: "parallel",
              lineA: selectedEntityIds[0]!,
              lineB: selectedEntityIds[1]!,
            })
          }
          style={btnStyle(false)}
        >
          ∥
        </button>
        <button
          type="button"
          title="Perpendicular (select 2 lines)"
          disabled={
            selectedEntityIds.length !== 2 ||
            entById.get(selectedEntityIds[0]!)?.kind !== "line" ||
            entById.get(selectedEntityIds[1]!)?.kind !== "line"
          }
          onClick={() =>
            onAddConstraint({
              id: uid(),
              kind: "perpendicular",
              lineA: selectedEntityIds[0]!,
              lineB: selectedEntityIds[1]!,
            })
          }
          style={btnStyle(false)}
        >
          ⊥
        </button>
        <button
          type="button"
          title="Coincident (select 2 points)"
          disabled={selectedPointIds.length !== 2}
          onClick={() =>
            onAddConstraint({
              id: uid(),
              kind: "coincident",
              pointA: selectedPointIds[0]!,
              pointB: selectedPointIds[1]!,
            })
          }
          style={btnStyle(false)}
        >
          Coinc
        </button>
        <button
          type="button"
          title="Tangent (select 2 entities: line+circle/arc or 2 circles)"
          disabled={selectedEntityIds.length !== 2}
          onClick={() =>
            onAddConstraint({
              id: uid(),
              kind: "tangent",
              entityA: selectedEntityIds[0]!,
              entityB: selectedEntityIds[1]!,
            })
          }
          style={btnStyle(false)}
        >
          Tan
        </button>
        <button
          type="button"
          title="Concentric (select 2 circles or arcs)"
          disabled={selectedEntityIds.length !== 2}
          onClick={() =>
            onAddConstraint({
              id: uid(),
              kind: "concentric",
              entityA: selectedEntityIds[0]!,
              entityB: selectedEntityIds[1]!,
            })
          }
          style={btnStyle(false)}
        >
          Conc
        </button>
        <button
          type="button"
          title="Midpoint (select 1 point and 1 line)"
          disabled={selectedPointIds.length !== 1 || selectedEntityIds.length !== 1}
          onClick={() =>
            onAddConstraint({
              id: uid(),
              kind: "midpoint",
              pointId: selectedPointIds[0]!,
              lineId: selectedEntityIds[0]!,
            })
          }
          style={btnStyle(false)}
        >
          Mid
        </button>
        <button
          type="button"
          title="Symmetric (select 2 points and 1 axis line)"
          disabled={selectedPointIds.length !== 2 || selectedEntityIds.length !== 1}
          onClick={() =>
            onAddConstraint({
              id: uid(),
              kind: "symmetric",
              pointA: selectedPointIds[0]!,
              pointB: selectedPointIds[1]!,
              lineId: selectedEntityIds[0]!,
            })
          }
          style={btnStyle(false)}
        >
          Sym
        </button>
        <button
          type="button"
          title="Equal Length / Radius (select 2 entities)"
          disabled={selectedEntityIds.length !== 2}
          onClick={() => {
            const eA = entById.get(selectedEntityIds[0]!);
            const eB = entById.get(selectedEntityIds[1]!);
            if (!eA || !eB) return;
            if (eA.kind === "line" && eB.kind === "line") {
              onAddConstraint({ id: uid(), kind: "equal_length", lineA: eA.id, lineB: eB.id });
            } else if (eA.kind !== "line" && eB.kind !== "line") {
              onAddConstraint({ id: uid(), kind: "equal_radius", entityA: eA.id, entityB: eB.id });
            }
          }}
          style={btnStyle(false)}
        >
          =
        </button>
        <button
          type="button"
          title="Fix selected point"
          disabled={selectedPointIds.length !== 1}
          onClick={() => {
            const p = ptById.get(selectedPointIds[0]!);
            if (p) onAddConstraint({ id: uid(), kind: "fixed", pointId: p.id, x: p.x, y: p.y });
          }}
          style={btnStyle(false)}
        >
          Fix
        </button>

        <input
          type="number"
          step="0.5"
          value={dimValueInput}
          aria-label="Constraint dimension value"
          onChange={(e) => setDimValueInput(e.target.value)}
          style={{
            width: 54,
            padding: "2px 5px",
            borderRadius: 5,
            border: `1px solid ${dark ? "rgba(255,255,255,0.18)" : "rgba(15,23,42,0.18)"}`,
            background: dark ? "rgba(2,6,23,0.65)" : "#ffffff",
            color: fg,
            fontSize: 11,
          }}
        />
        <button
          type="button"
          title="Apply dimension (2 points, 1 line, or 1 circle/arc)"
          disabled={!Number.isFinite(dimNum) || (selectedPointIds.length !== 2 && selectedEntityIds.length !== 1)}
          onClick={() => {
            if (!Number.isFinite(dimNum)) return;
            if (selectedPointIds.length === 2) {
              onAddConstraint({
                id: uid(),
                kind: "distance",
                pointA: selectedPointIds[0]!,
                pointB: selectedPointIds[1]!,
                value: Math.abs(dimNum),
              });
              return;
            }
            const ent = entById.get(selectedEntityIds[0]!);
            if (!ent) return;
            if (ent.kind === "line") {
              onAddConstraint({
                id: uid(),
                kind: "distance",
                pointA: ent.startId,
                pointB: ent.endId,
                value: Math.abs(dimNum),
              });
            } else {
              onAddConstraint({
                id: uid(),
                kind: "radius",
                entityId: ent.id,
                value: Math.max(0.05, Math.abs(dimNum)),
              });
            }
          }}
          style={btnStyle(false)}
        >
          Dim
        </button>

        <span style={{ width: 1, height: 14, background: muted, opacity: 0.3, margin: "0 3px" }} />

        <input
          type="number"
          step="1"
          min="0.1"
          value={depthInput}
          aria-label="Extrude depth"
          onChange={(e) => setDepthInput(e.target.value)}
          style={{
            width: 52,
            padding: "2px 5px",
            borderRadius: 5,
            border: `1px solid ${dark ? "rgba(255,255,255,0.18)" : "rgba(15,23,42,0.18)"}`,
            background: dark ? "rgba(2,6,23,0.65)" : "#ffffff",
            color: fg,
            fontSize: 11,
          }}
        />
        <button
          type="button"
          disabled={profiles.length === 0}
          onClick={() => onCommit("extrude", depthNum, 360)}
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
          Extrude
        </button>
        <button
          type="button"
          disabled={profiles.length === 0}
          onClick={() => onCommit("cut", depthNum, 360)}
          style={{
            padding: "3px 8px",
            borderRadius: 6,
            border: "none",
            background: "#dc2626",
            color: "#fff",
            fontWeight: 600,
            fontSize: 11,
            cursor: "pointer",
          }}
        >
          Cut
        </button>
        <button
          type="button"
          disabled={profiles.length === 0}
          onClick={() => onCommit("revolve", depthNum, 360)}
          style={btnStyle(false)}
        >
          Revolve
        </button>
        <button type="button" onClick={onCancel} style={{ ...btnStyle(false), color: muted }}>
          Cancel
        </button>
      </div>
    </div>
  );
};

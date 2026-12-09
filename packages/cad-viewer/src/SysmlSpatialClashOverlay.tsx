// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SysmlSpatialClashOverlay — 3D overlay rendering translucent red clash overlap boxes
 * and amber parent-envelope breach wireframes for SysML v2 spatial packaging analysis.
 * Clicking a clash or breach navigates to the corresponding SysML source line when provided.
 */

import { Html } from "@react-three/drei";
import type { ThreeEvent } from "@react-three/fiber";
import type React from "react";
import { useEffect, useMemo, useState } from "react";
import * as THREE from "three";
import type { CadComponent } from "./cad-viewer-helpers";

export interface SysmlSensorFovSpec {
  halfAngleDeg?: number | undefined;
  horizontalFovDeg?: number | undefined;
  verticalFovDeg?: number | undefined;
  minRange?: number | undefined;
  maxRange: number;
  boresight: [number, number, number];
}

export interface SysmlCadComponentLike extends CadComponent {
  kind?: "part" | "sensor-fov" | "envelope" | undefined;
  parentComponent?: string | undefined;
  parentPath?: string | undefined;
  sourceLine?: number | undefined;
  dimensions?: [number, number, number] | undefined;
  sensorFov?: SysmlSensorFovSpec | undefined;
}

export interface SysmlPartClash {
  kind: "clash";
  partA: string;
  partB: string;
  sourceLineA?: number | undefined;
  sourceLineB?: number | undefined;
  penetrationDepth: number;
  overlapCenter: [number, number, number];
  overlapExtents: [number, number, number];
}

export interface SysmlEnvelopeBreach {
  kind: "envelope-breach";
  childPart: string;
  parentPart: string;
  sourceLineChild?: number | undefined;
  sourceLineParent?: number | undefined;
  breachAxis: "x" | "y" | "z";
  excessDistance: number;
  childCenter: [number, number, number];
  childExtents: [number, number, number];
}

export type SysmlSpatialClashItem = SysmlPartClash | SysmlEnvelopeBreach;

export interface SysmlSpatialClashReport {
  clashes: SysmlPartClash[];
  envelopeBreaches: SysmlEnvelopeBreach[];
  items?: SysmlSpatialClashItem[] | undefined;
  totalCount?: number | undefined;
  hasClashes?: boolean | undefined;
}

export interface SysmlSpatialClashOverlayProps {
  components: readonly SysmlCadComponentLike[];
  clashReport?: SysmlSpatialClashReport | null | undefined;
  visible?: boolean | undefined;
  onSelectPart?: ((partName: string) => void) | undefined;
  onNavigateToSourceLine?: ((line: number, identifier?: string) => void) | undefined;
}

interface WorldAabb {
  center: [number, number, number];
  extents: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
}

function isSysmlPackagingComponent(comp: SysmlCadComponentLike): boolean {
  return Boolean(
    comp.cad?.uri?.startsWith("sysml2://") ||
    comp.kind !== undefined ||
    comp.parentComponent !== undefined ||
    comp.parentPath !== undefined ||
    comp.sensorFov !== undefined,
  );
}

function inferLocalDimensions(comp: SysmlCadComponentLike): [number, number, number] {
  if (comp.dimensions) {
    return [
      Math.max(1e-4, Math.abs(comp.dimensions[0])),
      Math.max(1e-4, Math.abs(comp.dimensions[1])),
      Math.max(1e-4, Math.abs(comp.dimensions[2])),
    ];
  }
  const verts = comp.proceduralMesh?.vertices;
  if (verts && verts.length >= 3) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i + 2 < verts.length; i += 3) {
      const vx = verts[i] ?? 0;
      const vy = verts[i + 1] ?? 0;
      const vz = verts[i + 2] ?? 0;
      if (vx < minX) minX = vx;
      if (vy < minY) minY = vy;
      if (vz < minZ) minZ = vz;
      if (vx > maxX) maxX = vx;
      if (vy > maxY) maxY = vy;
      if (vz > maxZ) maxZ = vz;
    }
    if (Number.isFinite(minX) && Number.isFinite(maxX)) {
      return [Math.max(1e-4, maxX - minX), Math.max(1e-4, maxY - minY), Math.max(1e-4, maxZ - minZ)];
    }
  }
  const scl = comp.cad?.scale ?? [1, 1, 1];
  return [Math.max(1e-4, Math.abs(scl[0])), Math.max(1e-4, Math.abs(scl[1])), Math.max(1e-4, Math.abs(scl[2]))];
}

function computeWorldAabb(comp: SysmlCadComponentLike): WorldAabb {
  const pos = comp.cad?.position ?? [0, 0, 0];
  const scl = comp.dimensions ? (comp.cad?.scale ?? [1, 1, 1]) : [1, 1, 1];
  const dims = inferLocalDimensions(comp);
  let hx = dims[0] * Math.abs(scl[0]) * 0.5;
  let hy = dims[1] * Math.abs(scl[1]) * 0.5;
  let hz = dims[2] * Math.abs(scl[2]) * 0.5;

  const rot = comp.cad?.rotation;
  if (rot && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0)) {
    const deg2rad = Math.PI / 180;
    const rx = rot[0] * deg2rad;
    const ry = rot[1] * deg2rad;
    const rz = rot[2] * deg2rad;
    const cx = Math.cos(rx);
    const sx = Math.sin(rx);
    const cy = Math.cos(ry);
    const sy = Math.sin(ry);
    const cz = Math.cos(rz);
    const sz = Math.sin(rz);

    const r00 = cy * cz;
    const r01 = -cy * sz;
    const r02 = sy;
    const r10 = cx * sz + sx * sy * cz;
    const r11 = cx * cz - sx * sy * sz;
    const r12 = -sx * cy;
    const r20 = sx * sz - cx * sy * cz;
    const r21 = sx * cz + cx * sy * sz;
    const r22 = cx * cy;

    hx = Math.abs(r00) * hx + Math.abs(r01) * hy + Math.abs(r02) * hz;
    hy = Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz;
    hz = Math.abs(r20) * hx + Math.abs(r21) * hy + Math.abs(r22) * hz;
  }

  return {
    center: [pos[0], pos[1], pos[2]],
    extents: [hx * 2, hy * 2, hz * 2],
    min: [pos[0] - hx, pos[1] - hy, pos[2] - hz],
    max: [pos[0] + hx, pos[1] + hy, pos[2] + hz],
  };
}

function isAncestor(
  potentialAncestor: SysmlCadComponentLike,
  candidateChild: SysmlCadComponentLike,
  byName: ReadonlyMap<string, SysmlCadComponentLike>,
): boolean {
  if (potentialAncestor.name === candidateChild.name) return false;
  if (candidateChild.name.startsWith(`${potentialAncestor.name}.`)) return true;
  let curParent = candidateChild.parentComponent ?? candidateChild.parentPath;
  const visited = new Set<string>();
  while (curParent && !visited.has(curParent)) {
    if (curParent === potentialAncestor.name) return true;
    visited.add(curParent);
    const parentComp = byName.get(curParent);
    curParent = parentComp?.parentComponent ?? parentComp?.parentPath;
  }
  return false;
}

function findOwningParent(
  child: SysmlCadComponentLike,
  byName: ReadonlyMap<string, SysmlCadComponentLike>,
): SysmlCadComponentLike | undefined {
  let candidate = child.parentComponent ?? child.parentPath;
  const visited = new Set<string>();
  while (candidate && !visited.has(candidate)) {
    visited.add(candidate);
    const parent = byName.get(candidate);
    if (parent && parent.kind !== "sensor-fov") return parent;
    const dotIdx = candidate.lastIndexOf(".");
    candidate = dotIdx > 0 ? candidate.slice(0, dotIdx) : undefined;
  }
  const dotIdx = child.name.lastIndexOf(".");
  if (dotIdx > 0) {
    let prefix = child.name.slice(0, dotIdx);
    while (prefix) {
      const parent = byName.get(prefix);
      if (parent && parent.kind !== "sensor-fov") return parent;
      const nextDot = prefix.lastIndexOf(".");
      prefix = nextDot > 0 ? prefix.slice(0, nextDot) : "";
    }
  }
  return undefined;
}

/**
 * Computes SysML spatial clashes and parent-envelope breaches directly from CAD components
 * when a pre-computed `SysmlSpatialClashReport` is not supplied by the host.
 */
export function computeSysmlSpatialClashesFromComponents(
  components: readonly SysmlCadComponentLike[],
  minClearance = 0,
): SysmlSpatialClashReport {
  const sysmlParts = components.filter((c) => isSysmlPackagingComponent(c));
  if (sysmlParts.length === 0) {
    return { clashes: [], envelopeBreaches: [], items: [], totalCount: 0, hasClashes: false };
  }

  const clearance = Math.max(0, minClearance);
  const byName = new Map<string, SysmlCadComponentLike>();
  for (const c of sysmlParts) {
    byName.set(c.name, c);
  }

  const physicalParts = sysmlParts.filter((c) => c.kind !== "sensor-fov");
  const boundsByName = new Map<string, WorldAabb>();
  for (const c of physicalParts) {
    boundsByName.set(c.name, computeWorldAabb(c));
  }

  const clashes: SysmlPartClash[] = [];
  const eps = 1e-6;

  for (let i = 0; i < physicalParts.length; i++) {
    const a = physicalParts[i]!;
    const bA = boundsByName.get(a.name)!;
    for (let j = i + 1; j < physicalParts.length; j++) {
      const b = physicalParts[j]!;
      if (isAncestor(a, b, byName) || isAncestor(b, a, byName)) continue;
      const bB = boundsByName.get(b.name)!;

      const ovX = Math.min(bA.max[0], bB.max[0]) - Math.max(bA.min[0], bB.min[0]);
      const ovY = Math.min(bA.max[1], bB.max[1]) - Math.max(bA.min[1], bB.min[1]);
      const ovZ = Math.min(bA.max[2], bB.max[2]) - Math.max(bA.min[2], bB.min[2]);

      const clrX = ovX + clearance;
      const clrY = ovY + clearance;
      const clrZ = ovZ + clearance;

      if (clrX > eps && clrY > eps && clrZ > eps) {
        const hasGeometricOverlap = ovX > eps && ovY > eps && ovZ > eps;
        const penetrationDepth = hasGeometricOverlap ? Math.min(ovX, ovY, ovZ) : Math.min(clrX, clrY, clrZ);
        const overlapCenter: [number, number, number] = [
          (Math.max(bA.min[0], bB.min[0]) + Math.min(bA.max[0], bB.max[0])) * 0.5,
          (Math.max(bA.min[1], bB.min[1]) + Math.min(bA.max[1], bB.max[1])) * 0.5,
          (Math.max(bA.min[2], bB.min[2]) + Math.min(bA.max[2], bB.max[2])) * 0.5,
        ];
        const overlapExtents: [number, number, number] = hasGeometricOverlap
          ? [ovX, ovY, ovZ]
          : [Math.max(0.01, Math.abs(ovX)), Math.max(0.01, Math.abs(ovY)), Math.max(0.01, Math.abs(ovZ))];

        clashes.push({
          kind: "clash",
          partA: a.name,
          partB: b.name,
          sourceLineA: a.sourceLine,
          sourceLineB: b.sourceLine,
          penetrationDepth,
          overlapCenter,
          overlapExtents,
        });
      }
    }
  }

  const envelopeBreaches: SysmlEnvelopeBreach[] = [];
  const axes: readonly ("x" | "y" | "z")[] = ["x", "y", "z"];

  for (const child of physicalParts) {
    const parent = findOwningParent(child, byName);
    if (!parent) continue;
    const cBounds = boundsByName.get(child.name)!;
    const pBounds = boundsByName.get(parent.name)!;

    let maxExcess = 0;
    let breachAxis: "x" | "y" | "z" = "x";
    for (let k = 0; k < 3; k++) {
      const negExcess = (pBounds.min[k] ?? 0) - (cBounds.min[k] ?? 0);
      const posExcess = (cBounds.max[k] ?? 0) - (pBounds.max[k] ?? 0);
      const axisExcess = Math.max(0, negExcess, posExcess);
      if (axisExcess > maxExcess) {
        maxExcess = axisExcess;
        breachAxis = axes[k] ?? "x";
      }
    }

    if (maxExcess > eps) {
      envelopeBreaches.push({
        kind: "envelope-breach",
        childPart: child.name,
        parentPart: parent.name,
        sourceLineChild: child.sourceLine,
        sourceLineParent: parent.sourceLine,
        breachAxis,
        excessDistance: maxExcess,
        childCenter: cBounds.center,
        childExtents: cBounds.extents,
      });
    }
  }

  const items: SysmlSpatialClashItem[] = [...clashes, ...envelopeBreaches];
  return {
    clashes,
    envelopeBreaches,
    items,
    totalCount: items.length,
    hasClashes: items.length > 0,
  };
}

function WireframeBox({ extents, color }: { extents: [number, number, number]; color: string }) {
  const edgesGeo = useMemo(() => {
    const box = new THREE.BoxGeometry(
      Math.max(0.02, extents[0]),
      Math.max(0.02, extents[1]),
      Math.max(0.02, extents[2]),
    );
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    return edges;
  }, [extents]);

  useEffect(() => {
    return () => {
      edgesGeo.dispose();
    };
  }, [edgesGeo]);

  return (
    <lineSegments geometry={edgesGeo}>
      <lineBasicMaterial color={color} transparent opacity={0.95} />
    </lineSegments>
  );
}

export const SysmlSpatialClashOverlay: React.FC<SysmlSpatialClashOverlayProps> = ({
  components,
  clashReport,
  visible = true,
  onSelectPart,
  onNavigateToSourceLine,
}) => {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  const report = useMemo(
    () => clashReport ?? computeSysmlSpatialClashesFromComponents(components),
    [clashReport, components],
  );

  if (!visible) return null;
  if (report.clashes.length === 0 && report.envelopeBreaches.length === 0) return null;

  const handleClashClick = (e: ThreeEvent<MouseEvent>, clash: SysmlPartClash) => {
    e.stopPropagation();
    onSelectPart?.(clash.partA);
    if (clash.sourceLineA !== undefined) {
      onNavigateToSourceLine?.(clash.sourceLineA, clash.partA);
    } else if (clash.sourceLineB !== undefined) {
      onNavigateToSourceLine?.(clash.sourceLineB, clash.partB);
    }
  };

  const handleBreachClick = (e: ThreeEvent<MouseEvent>, breach: SysmlEnvelopeBreach) => {
    e.stopPropagation();
    onSelectPart?.(breach.childPart);
    if (breach.sourceLineChild !== undefined) {
      onNavigateToSourceLine?.(breach.sourceLineChild, breach.childPart);
    } else if (breach.sourceLineParent !== undefined) {
      onNavigateToSourceLine?.(breach.sourceLineParent, breach.parentPart);
    }
  };

  return (
    <group name="sysml-spatial-clash-overlay">
      {report.clashes.map((clash, idx) => {
        const key = `clash::${clash.partA}::${clash.partB}::${idx}`;
        const isHovered = hoveredKey === key;
        const dims: [number, number, number] = [
          Math.max(0.02, clash.overlapExtents[0]),
          Math.max(0.02, clash.overlapExtents[1]),
          Math.max(0.02, clash.overlapExtents[2]),
        ];
        return (
          <group key={key} position={clash.overlapCenter}>
            <mesh
              onClick={(e) => handleClashClick(e, clash)}
              onPointerOver={(e) => {
                e.stopPropagation();
                setHoveredKey(key);
              }}
              onPointerOut={(e) => {
                e.stopPropagation();
                setHoveredKey((prev) => (prev === key ? null : prev));
              }}
            >
              <boxGeometry args={dims} />
              <meshBasicMaterial
                color={isHovered ? "#fb7185" : "#ef4444"}
                transparent
                opacity={isHovered ? 0.56 : 0.4}
                depthWrite={false}
                side={THREE.DoubleSide}
              />
            </mesh>
            <WireframeBox extents={dims} color="#fca5a5" />
            {isHovered && (
              <Html center style={{ pointerEvents: "none" }}>
                <div
                  style={{
                    background: "rgba(127, 29, 29, 0.94)",
                    color: "#fecaca",
                    border: "1px solid rgba(248, 113, 113, 0.7)",
                    borderRadius: 6,
                    padding: "4px 8px",
                    fontSize: 11,
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    whiteSpace: "nowrap",
                    boxShadow: "0 4px 12px rgba(0, 0, 0, 0.45)",
                  }}
                >
                  Clash: {clash.partA} ↔ {clash.partB} ({clash.penetrationDepth.toFixed(3)}m)
                  {clash.sourceLineA !== undefined ? ` · L${clash.sourceLineA}` : ""}
                </div>
              </Html>
            )}
          </group>
        );
      })}

      {report.envelopeBreaches.map((breach, idx) => {
        const key = `breach::${breach.childPart}::${breach.parentPart}::${idx}`;
        const isHovered = hoveredKey === key;
        const dims: [number, number, number] = [
          Math.max(0.02, breach.childExtents[0] + 0.01),
          Math.max(0.02, breach.childExtents[1] + 0.01),
          Math.max(0.02, breach.childExtents[2] + 0.01),
        ];
        return (
          <group key={key} position={breach.childCenter}>
            <mesh
              onClick={(e) => handleBreachClick(e, breach)}
              onPointerOver={(e) => {
                e.stopPropagation();
                setHoveredKey(key);
              }}
              onPointerOut={(e) => {
                e.stopPropagation();
                setHoveredKey((prev) => (prev === key ? null : prev));
              }}
            >
              <boxGeometry args={dims} />
              <meshBasicMaterial
                color="#f59e0b"
                transparent
                opacity={isHovered ? 0.22 : 0.1}
                depthWrite={false}
                side={THREE.DoubleSide}
              />
            </mesh>
            <WireframeBox extents={dims} color={isHovered ? "#fde68a" : "#f59e0b"} />
            {isHovered && (
              <Html center style={{ pointerEvents: "none" }}>
                <div
                  style={{
                    background: "rgba(120, 53, 15, 0.94)",
                    color: "#fef3c7",
                    border: "1px solid rgba(251, 191, 36, 0.7)",
                    borderRadius: 6,
                    padding: "4px 8px",
                    fontSize: 11,
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    whiteSpace: "nowrap",
                    boxShadow: "0 4px 12px rgba(0, 0, 0, 0.45)",
                  }}
                >
                  Envelope Breach: {breach.childPart} outside {breach.parentPart} ({breach.breachAxis.toUpperCase()} +
                  {breach.excessDistance.toFixed(3)}m)
                  {breach.sourceLineChild !== undefined ? ` · L${breach.sourceLineChild}` : ""}
                </div>
              </Html>
            )}
          </group>
        );
      })}
    </group>
  );
};

// SPDX-License-Identifier: AGPL-3.0-or-later

import { Html, Line } from "@react-three/drei";
import React, { useMemo } from "react";

export type CadMeasurePoint = readonly [number, number, number];
export type CadMeasureMode = "distance" | "angle";

export interface DistanceMeasurementResult {
  distance: number;
  dx: number;
  dy: number;
  dz: number;
  midpoint: [number, number, number];
}

export interface AngleMeasurementResult {
  angleDeg: number;
  angleRad: number;
}

export interface CadMeasureOverlayProps {
  points: readonly CadMeasurePoint[];
  mode?: CadMeasureMode | undefined;
  unitLabel?: string | undefined;
  unitScale?: number | undefined;
  dark?: boolean | undefined;
  showComponents?: boolean | undefined;
  onClear?: (() => void) | undefined;
}

/**
 * Computes Euclidean distance, absolute axis deltas, and world-space midpoint
 * between two 3D points `a` and `b`, scaled by `unitScale`.
 */
export function computeDistanceMeasurement(
  a: CadMeasurePoint,
  b: CadMeasurePoint,
  unitScale = 1,
): DistanceMeasurementResult {
  const scale = Number.isFinite(unitScale) ? unitScale : 1;
  const rawDx = b[0] - a[0];
  const rawDy = b[1] - a[1];
  const rawDz = b[2] - a[2];
  return {
    distance: Math.hypot(rawDx, rawDy, rawDz) * scale,
    dx: Math.abs(rawDx) * scale,
    dy: Math.abs(rawDy) * scale,
    dz: Math.abs(rawDz) * scale,
    midpoint: [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5],
  };
}

/**
 * Computes the interior angle (in degrees and radians) formed at `vertex`
 * by rays `vertex -> a` and `vertex -> c`. Returns `0` safely if either leg
 * has near-zero length.
 */
export function computeAngleMeasurement(
  a: CadMeasurePoint,
  vertex: CadMeasurePoint,
  c: CadMeasurePoint,
): AngleMeasurementResult {
  const ux = a[0] - vertex[0];
  const uy = a[1] - vertex[1];
  const uz = a[2] - vertex[2];
  const vx = c[0] - vertex[0];
  const vy = c[1] - vertex[1];
  const vz = c[2] - vertex[2];

  const lenU = Math.hypot(ux, uy, uz);
  const lenV = Math.hypot(vx, vy, vz);
  if (!Number.isFinite(lenU) || !Number.isFinite(lenV) || lenU <= 1e-12 || lenV <= 1e-12) {
    return { angleDeg: 0, angleRad: 0 };
  }

  const rawDot = (ux * vx + uy * vy + uz * vz) / (lenU * lenV);
  const clampedDot = Math.max(-1, Math.min(1, rawDot));
  const angleRad = Math.acos(clampedDot);
  const angleDeg = (angleRad * 180) / Math.PI;
  return { angleDeg, angleRad };
}

function formatValue(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 100) return val.toFixed(2);
  if (abs >= 1) return val.toFixed(3);
  return val.toFixed(4);
}

function toMutablePoint(p: CadMeasurePoint): [number, number, number] {
  return [p[0], p[1], p[2]];
}

function buildAngleArcPoints(
  a: CadMeasurePoint,
  vertex: CadMeasurePoint,
  c: CadMeasurePoint,
  radius: number,
  segments = 20,
): [number, number, number][] {
  const ux = a[0] - vertex[0];
  const uy = a[1] - vertex[1];
  const uz = a[2] - vertex[2];
  const vx = c[0] - vertex[0];
  const vy = c[1] - vertex[1];
  const vz = c[2] - vertex[2];
  const lenU = Math.hypot(ux, uy, uz);
  const lenV = Math.hypot(vx, vy, vz);
  if (lenU <= 1e-12 || lenV <= 1e-12 || radius <= 1e-12) return [];

  const uHat: [number, number, number] = [ux / lenU, uy / lenU, uz / lenU];
  const vHat: [number, number, number] = [vx / lenV, vy / lenV, vz / lenV];
  const dot = Math.max(-1, Math.min(1, uHat[0] * vHat[0] + uHat[1] * vHat[1] + uHat[2] * vHat[2]));
  const theta = Math.acos(dot);
  if (theta <= 1e-6) return [];

  // Gram-Schmidt orthogonalized second basis vector in the angle plane
  const ox = vHat[0] - dot * uHat[0];
  const oy = vHat[1] - dot * uHat[1];
  const oz = vHat[2] - dot * uHat[2];
  const oLen = Math.hypot(ox, oy, oz);

  let perp: [number, number, number];
  if (oLen > 1e-9) {
    perp = [ox / oLen, oy / oLen, oz / oLen];
  } else {
    // 180-degree collinear fallback
    const ref: [number, number, number] = Math.abs(uHat[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const cx = ref[1] * uHat[2] - ref[2] * uHat[1];
    const cy = ref[2] * uHat[0] - ref[0] * uHat[2];
    const cz = ref[0] * uHat[1] - ref[1] * uHat[0];
    const cLen = Math.hypot(cx, cy, cz) || 1;
    perp = [cx / cLen, cy / cLen, cz / cLen];
  }

  const pts: [number, number, number][] = [];
  for (let i = 0; i <= segments; i++) {
    const ang = (i / segments) * theta;
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    pts.push([
      vertex[0] + radius * (cs * uHat[0] + sn * perp[0]),
      vertex[1] + radius * (cs * uHat[1] + sn * perp[1]),
      vertex[2] + radius * (cs * uHat[2] + sn * perp[2]),
    ]);
  }
  return pts;
}

/**
 * CadMeasureOverlay — Interactive 3D distance & 3-point angle measurement overlay
 * for React Three Fiber CAD viewports.
 */
export const CadMeasureOverlay: React.FC<CadMeasureOverlayProps> = ({
  points,
  mode = "distance",
  unitLabel = "m",
  unitScale = 1,
  dark = true,
  showComponents = true,
  onClear,
}) => {
  const { markerRadius, dashSize, gapSize, maxSpan } = useMemo(() => {
    let span = 0;
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const a = points[i]!;
        const b = points[j]!;
        span = Math.max(span, Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
      }
    }
    const rad = span > 1e-6 ? Math.max(0.004, Math.min(0.18, span * 0.02)) : 0.012;
    const dash = span > 1e-6 ? Math.max(0.008, span * 0.035) : 0.05;
    return {
      markerRadius: rad,
      dashSize: dash,
      gapSize: dash * 0.65,
      maxSpan: span,
    };
  }, [points]);

  const distanceResult = useMemo(() => {
    if (mode !== "distance" || points.length < 2) return null;
    return computeDistanceMeasurement(points[0]!, points[1]!, unitScale);
  }, [mode, points, unitScale]);

  const angleResult = useMemo(() => {
    if (mode !== "angle" || points.length < 3) return null;
    return computeAngleMeasurement(points[0]!, points[1]!, points[2]!);
  }, [mode, points]);

  const angleArcPoints = useMemo(() => {
    if (mode !== "angle" || points.length < 3) return [];
    const leg1 = Math.hypot(
      points[0]![0] - points[1]![0],
      points[0]![1] - points[1]![1],
      points[0]![2] - points[1]![2],
    );
    const leg2 = Math.hypot(
      points[2]![0] - points[1]![0],
      points[2]![1] - points[1]![1],
      points[2]![2] - points[1]![2],
    );
    const arcRadius = Math.max(markerRadius * 2.5, Math.min(leg1, leg2) * 0.25);
    return buildAngleArcPoints(points[0]!, points[1]!, points[2]!, arcRadius);
  }, [mode, points, markerRadius]);

  if (points.length === 0) return null;

  const badgeBg = dark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.94)";
  const badgeBorder = dark ? "rgba(34, 211, 238, 0.65)" : "rgba(8, 145, 178, 0.6)";
  const badgeText = dark ? "#f8fafc" : "#0f172a";
  const badgeSubText = dark ? "#94a3b8" : "#475569";

  const p0 = toMutablePoint(points[0]!);
  const p1 = points.length >= 2 ? toMutablePoint(points[1]!) : null;
  const p2 = points.length >= 3 ? toMutablePoint(points[2]!) : null;

  const pxCorner: [number, number, number] | null = p1 ? [p1[0], p0[1], p0[2]] : null;
  const pxyCorner: [number, number, number] | null = p1 ? [p1[0], p1[1], p0[2]] : null;

  return (
    <group name="cad-measure-overlay">
      {/* Picked endpoint spheres */}
      {points.map((pt, idx) => {
        const isVertex = mode === "angle" && idx === 1;
        const color = isVertex ? "#fbbf24" : "#22d3ee";
        const emissive = isVertex ? "#d97706" : "#0891b2";
        return (
          <mesh key={`measure-pt-${idx}`} position={toMutablePoint(pt)} renderOrder={25}>
            <sphereGeometry args={[markerRadius, 14, 14]} />
            <meshStandardMaterial color={color} emissive={emissive} emissiveIntensity={0.8} depthTest={false} />
          </mesh>
        );
      })}

      {/* Distance mode: dashed cyan measurement line + optional ΔX/ΔY/ΔZ guides */}
      {mode === "distance" && p1 && distanceResult && (
        <>
          <Line
            points={[p0, p1]}
            color="#22d3ee"
            lineWidth={2.2}
            dashed
            dashSize={dashSize}
            gapSize={gapSize}
            transparent
            opacity={0.95}
            depthTest={false}
            renderOrder={24}
          />

          {showComponents && pxCorner && pxyCorner && maxSpan > 1e-6 && (
            <>
              {Math.abs(p1[0] - p0[0]) > 1e-6 && (
                <Line
                  points={[p0, pxCorner]}
                  color="#f87171"
                  lineWidth={1.1}
                  dashed
                  dashSize={dashSize * 0.75}
                  gapSize={gapSize * 0.75}
                  transparent
                  opacity={0.55}
                  depthTest={false}
                  renderOrder={23}
                />
              )}
              {Math.abs(p1[1] - p0[1]) > 1e-6 && (
                <Line
                  points={[pxCorner, pxyCorner]}
                  color="#4ade80"
                  lineWidth={1.1}
                  dashed
                  dashSize={dashSize * 0.75}
                  gapSize={gapSize * 0.75}
                  transparent
                  opacity={0.55}
                  depthTest={false}
                  renderOrder={23}
                />
              )}
              {Math.abs(p1[2] - p0[2]) > 1e-6 && (
                <Line
                  points={[pxyCorner, p1]}
                  color="#60a5fa"
                  lineWidth={1.1}
                  dashed
                  dashSize={dashSize * 0.75}
                  gapSize={gapSize * 0.75}
                  transparent
                  opacity={0.55}
                  depthTest={false}
                  renderOrder={23}
                />
              )}
            </>
          )}

          <Html position={distanceResult.midpoint} center style={{ pointerEvents: "auto" }}>
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                background: badgeBg,
                backdropFilter: "blur(10px)",
                WebkitBackdropFilter: "blur(10px)",
                border: `1px solid ${badgeBorder}`,
                borderRadius: "8px",
                padding: "5px 9px",
                color: badgeText,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontVariantNumeric: "tabular-nums",
                fontSize: "11px",
                boxShadow: "0 8px 24px rgba(0, 0, 0, 0.32)",
                whiteSpace: "nowrap",
                display: "flex",
                flexDirection: "column",
                gap: "3px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <span style={{ fontWeight: 700, color: "#22d3ee" }}>
                  d = {formatValue(distanceResult.distance)} {unitLabel}
                </span>
                {onClear && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClear();
                    }}
                    aria-label="Clear measurement"
                    style={{
                      background: "transparent",
                      border: `1px solid ${dark ? "rgba(148,163,184,0.35)" : "rgba(100,116,139,0.35)"}`,
                      borderRadius: "4px",
                      color: badgeSubText,
                      fontSize: "10px",
                      fontWeight: 600,
                      padding: "0 5px",
                      cursor: "pointer",
                      lineHeight: "16px",
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
              {showComponents && (
                <div style={{ display: "flex", gap: "8px", fontSize: "10px", color: badgeSubText }}>
                  <span>
                    <span style={{ color: "#f87171", fontWeight: 700 }}>ΔX</span> {formatValue(distanceResult.dx)}
                  </span>
                  <span>
                    <span style={{ color: "#4ade80", fontWeight: 700 }}>ΔY</span> {formatValue(distanceResult.dy)}
                  </span>
                  <span>
                    <span style={{ color: "#60a5fa", fontWeight: 700 }}>ΔZ</span> {formatValue(distanceResult.dz)}
                  </span>
                </div>
              )}
            </div>
          </Html>
        </>
      )}

      {/* Angle mode: dashed cyan legs + angle arc + vertex HUD badge */}
      {mode === "angle" && p1 && (
        <Line
          points={[p0, p1]}
          color="#22d3ee"
          lineWidth={2.0}
          dashed
          dashSize={dashSize}
          gapSize={gapSize}
          transparent
          opacity={0.95}
          depthTest={false}
          renderOrder={24}
        />
      )}
      {mode === "angle" && p1 && p2 && (
        <>
          <Line
            points={[p1, p2]}
            color="#22d3ee"
            lineWidth={2.0}
            dashed
            dashSize={dashSize}
            gapSize={gapSize}
            transparent
            opacity={0.95}
            depthTest={false}
            renderOrder={24}
          />
          {angleArcPoints.length >= 2 && (
            <Line
              points={angleArcPoints}
              color="#fbbf24"
              lineWidth={1.6}
              transparent
              opacity={0.9}
              depthTest={false}
              renderOrder={24}
            />
          )}
          {angleResult && (
            <Html position={p1} center style={{ pointerEvents: "auto" }}>
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  transform: "translate(0, -140%)",
                  background: badgeBg,
                  backdropFilter: "blur(10px)",
                  WebkitBackdropFilter: "blur(10px)",
                  border: `1px solid ${badgeBorder}`,
                  borderRadius: "8px",
                  padding: "4px 9px",
                  color: badgeText,
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontVariantNumeric: "tabular-nums",
                  fontSize: "11px",
                  boxShadow: "0 8px 24px rgba(0, 0, 0, 0.32)",
                  whiteSpace: "nowrap",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                <span style={{ fontWeight: 700, color: "#fbbf24" }}>θ = {angleResult.angleDeg.toFixed(2)}°</span>
                <span style={{ fontSize: "10px", color: badgeSubText }}>({angleResult.angleRad.toFixed(3)} rad)</span>
                {onClear && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClear();
                    }}
                    aria-label="Clear measurement"
                    style={{
                      background: "transparent",
                      border: `1px solid ${dark ? "rgba(148,163,184,0.35)" : "rgba(100,116,139,0.35)"}`,
                      borderRadius: "4px",
                      color: badgeSubText,
                      fontSize: "10px",
                      fontWeight: 600,
                      padding: "0 5px",
                      cursor: "pointer",
                      lineHeight: "16px",
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
            </Html>
          )}
        </>
      )}

      {/* In-progress picking hint when fewer than required points are picked */}
      {((mode === "distance" && points.length === 1) || (mode === "angle" && points.length < 3)) && (
        <Html position={p1 ?? p0} center style={{ pointerEvents: "auto" }}>
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              transform: "translate(0, -140%)",
              background: badgeBg,
              border: `1px solid ${badgeBorder}`,
              borderRadius: "999px",
              padding: "2px 8px",
              color: badgeSubText,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: "10px",
              whiteSpace: "nowrap",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            <span>
              {mode === "distance" ? "Pick 2nd point" : points.length === 1 ? "Pick angle vertex" : "Pick 3rd point"}
            </span>
            {onClear && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onClear();
                }}
                aria-label="Clear measurement"
                style={{
                  background: "transparent",
                  border: "none",
                  color: "#22d3ee",
                  fontSize: "10px",
                  fontWeight: 700,
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                ×
              </button>
            )}
          </div>
        </Html>
      )}
    </group>
  );
};

// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useMemo, useState } from "react";
import { InspectorTabs } from "./InspectorTabs.js";

export interface OpenChannelHydraulicsInspectorProps {
  code: string;
  lines: string[];
  colorMode: "dark" | "light";
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
}

interface RiverCrossSection {
  station: number;
  invertElev: number;
  waterElev: number;
  eglElev: number;
  normalDepthM: number;
  criticalDepthM: number;
  flowM3s: number;
  velocityMs: number;
  froude: number;
  manning: number;
  topWidthM: number;
  areaM2: number;
  points: Array<{ x: number; z: number }>;
  line: number;
}

const GRAVITY = 9.80665;
const DEFAULT_DISCHARGE_M3S = 140.0;

interface SectionHydraulics {
  area: number;
  perimeter: number;
  topWidth: number;
  hydraulicRadius: number;
}

function computeCrossSectionGeometry(
  points: Array<{ x: number; z: number }>,
  invertElev: number,
  depthY: number,
): SectionHydraulics {
  const y = Math.max(depthY, 1e-6);
  const wse = invertElev + y;
  let area = 0;
  let perimeter = 0;
  let topWidth = 0;

  for (let i = 0; i + 1 < points.length; i++) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const dx = Math.abs(p2.x - p1.x);
    const dz = p2.z - p1.z;
    const segLen = Math.hypot(dx, dz);
    const d1 = wse - p1.z;
    const d2 = wse - p2.z;

    if (d1 <= 0 && d2 <= 0) {
      continue;
    }
    if (d1 > 0 && d2 > 0) {
      area += 0.5 * (d1 + d2) * dx;
      perimeter += segLen;
      topWidth += dx;
    } else {
      const denom = d1 - d2;
      const t = Math.abs(denom) > 1e-12 ? (d1 > 0 ? d1 / denom : d2 / -denom) : 0;
      const clampedT = Math.max(0, Math.min(1, t));
      const wSub = dx * clampedT;
      const dWet = d1 > 0 ? d1 : d2;
      area += 0.5 * dWet * wSub;
      perimeter += segLen * clampedT;
      topWidth += wSub;
    }
  }

  // Vertical glass-wall extension if water surface exceeds bank endpoints
  if (points.length >= 2) {
    const zLeft = points[0]!.z;
    const zRight = points[points.length - 1]!.z;
    if (wse > zLeft) perimeter += wse - zLeft;
    if (wse > zRight) perimeter += wse - zRight;
  }

  const safeArea = Math.max(area, 1e-9);
  const safePerimeter = Math.max(perimeter, 1e-9);
  const safeTopWidth = Math.max(topWidth, 1e-9);
  return {
    area: safeArea,
    perimeter: safePerimeter,
    topWidth: safeTopWidth,
    hydraulicRadius: safeArea / safePerimeter,
  };
}

function solveNormalDepth(
  points: Array<{ x: number; z: number }>,
  invertElev: number,
  flowM3s: number,
  manningN: number,
  slopeS0: number,
): number {
  const n = Math.max(manningN, 1e-4);
  const s = Math.max(slopeS0, 1e-5);
  const sqrtS = Math.sqrt(s);

  const manningResidual = (y: number): number => {
    const geom = computeCrossSectionGeometry(points, invertElev, y);
    const qCalc = (1 / n) * geom.area * Math.pow(geom.hydraulicRadius, 2 / 3) * sqrtS;
    return qCalc - flowM3s;
  };

  let lo = 1e-4;
  let hi = 30.0;
  while (manningResidual(hi) < 0 && hi < 500) {
    hi *= 2;
  }
  for (let iter = 0; iter < 50; iter++) {
    const mid = 0.5 * (lo + hi);
    if (manningResidual(mid) < 0) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

function solveCriticalDepth(points: Array<{ x: number; z: number }>, invertElev: number, flowM3s: number): number {
  const froudeSquaredMinusOne = (y: number): number => {
    const geom = computeCrossSectionGeometry(points, invertElev, y);
    const fr = (flowM3s * Math.sqrt(geom.topWidth)) / Math.sqrt(GRAVITY * Math.pow(geom.area, 3));
    return fr - 1;
  };

  let lo = 1e-4;
  let hi = 30.0;
  while (froudeSquaredMinusOne(hi) > 0 && hi < 500) {
    hi *= 2;
  }
  for (let iter = 0; iter < 50; iter++) {
    const mid = 0.5 * (lo + hi);
    if (froudeSquaredMinusOne(mid) > 0) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

interface RawCrossSection {
  station: number;
  invertElev: number;
  manning: number;
  flowM3s: number;
  points: Array<{ x: number; z: number }>;
  line: number;
}

export const OpenChannelHydraulicsInspector: React.FC<OpenChannelHydraulicsInspectorProps> = ({
  code: _code,
  lines,
  colorMode,
  onRevealLine,
}) => {
  const [subTab, setSubTab] = useState<"profile" | "section" | "table">("profile");
  const [selectedStationIdx, setSelectedStationIdx] = useState<number>(0);

  const isDark = colorMode === "dark";
  const borderCol = "var(--color-border-default, rgba(148, 163, 184, 0.18))";
  const cardBg = "var(--bgColor-muted, var(--ms-bg-elv))";
  const textPrimary = "var(--color-fg-default, #c9d1d9)";
  const textMuted = "var(--color-fg-muted, #8b949e)";
  const statusPassFg = isDark ? "var(--ms-status-pass-fg, #34d399)" : "var(--ms-status-pass-fg, #047857)";
  const statusWarnFg = isDark ? "var(--ms-status-warn-fg, #fbbf24)" : "var(--ms-status-warn-fg, #92400e)";
  const brandFg = isDark ? "var(--ms-brand, #22d3ee)" : "var(--ms-brand, #0891b2)";

  // Parse HEC-RAS cross-sections and solve 1D steady gradually varied flow (standard-step method)
  const { sections, usedDefaultDischarge, usedFallbackGeometry } = useMemo<{
    sections: RiverCrossSection[];
    usedDefaultDischarge: boolean;
    usedFallbackGeometry: boolean;
  }>(() => {
    const rawList: RawCrossSection[] = [];
    let currentStation: number | null = null;
    let currentInvert = 100;
    let currentManning = 0.035;
    let currentFlow: number | null = null;
    let currentLine = 1;
    let curPoints: Array<{ x: number; z: number }> = [];
    let inStaElev = false;
    let defaultDischargeNeeded = false;
    let fallbackGeomNeeded = false;

    const pushSection = (
      sta: number,
      invert: number,
      manning: number,
      flow: number | null,
      pts: Array<{ x: number; z: number }>,
      lineNum: number,
      isLast: boolean,
    ) => {
      if (flow === null) {
        defaultDischargeNeeded = true;
      }
      const hasExplicitPts = pts.length >= 2;
      if (!hasExplicitPts) {
        fallbackGeomNeeded = true;
      }
      const fallbackPts = isLast
        ? [
            { x: 0, z: invert + 6 },
            { x: 15, z: invert },
            { x: 35, z: invert },
            { x: 50, z: invert + 6 },
          ]
        : [
            { x: 0, z: invert + 5 },
            { x: 10, z: invert + 2 },
            { x: 20, z: invert },
            { x: 30, z: invert },
            { x: 40, z: invert + 2 },
            { x: 50, z: invert + 5 },
          ];
      const effectivePts = hasExplicitPts ? pts.slice().sort((a, b) => a.x - b.x) : fallbackPts;
      const effectiveInvert = hasExplicitPts ? Math.min(...effectivePts.map((pt) => pt.z)) : invert;
      rawList.push({
        station: sta,
        invertElev: effectiveInvert,
        manning: Math.max(manning, 1e-4),
        flowM3s: flow ?? DEFAULT_DISCHARGE_M3S,
        points: effectivePts,
        line: lineNum,
      });
    };

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!.trim();
      const staMatch = /(?:Type RM|Node RM|Station\s*=|Cross\s*Section|STA)\s*[:=]?\s*([0-9.]+)/i.exec(l);
      if (staMatch) {
        if (currentStation !== null) {
          pushSection(currentStation, currentInvert, currentManning, currentFlow, curPoints, currentLine, false);
        }
        currentStation = parseFloat(staMatch[1]!);
        currentLine = i + 1;
        curPoints = [];
        inStaElev = false;
        continue;
      }

      if (/^#Sta\/Elev/i.test(l)) {
        inStaElev = true;
        continue;
      }
      if (inStaElev) {
        if (!l || /^[A-Za-z#]/.test(l)) {
          inStaElev = false;
        } else {
          const nums = l
            .split(/[\s,]+/)
            .map((t) => Number.parseFloat(t))
            .filter((n) => Number.isFinite(n));
          for (let p = 0; p + 1 < nums.length; p += 2) {
            curPoints.push({ x: nums[p]!, z: nums[p + 1]! });
          }
          if (curPoints.length > 0) {
            currentInvert = Math.min(...curPoints.map((pt) => pt.z));
          }
          continue;
        }
      }

      const flowMatch = /(?:Flow|Discharge|Q)\s*[:=]\s*([0-9.]+)/i.exec(l);
      if (flowMatch) {
        currentFlow = parseFloat(flowMatch[1]!);
      }

      const manMatch = /(?:Mann|n\s*=)\s*[:=]?\s*([0-9.]+)/i.exec(l);
      if (manMatch) {
        currentManning = parseFloat(manMatch[1]!);
      }

      const invMatch = /(?:Invert|Z_min|Elevation)\s*[:=]?\s*([0-9.]+)/i.exec(l);
      if (invMatch) {
        currentInvert = parseFloat(invMatch[1]!);
      }
    }

    if (currentStation !== null) {
      pushSection(currentStation, currentInvert, currentManning, currentFlow, curPoints, currentLine, true);
    }

    if (rawList.length === 0) {
      return { sections: [], usedDefaultDischarge: false, usedFallbackGeometry: false };
    }

    // HEC-RAS reaches ordered upstream (higher station) to downstream (lower station)
    rawList.sort((a, b) => b.station - a.station);

    const nSec = rawList.length;
    const reachDx = nSec >= 2 ? Math.max(1e-3, rawList[0]!.station - rawList[nSec - 1]!.station) : 1;
    const reachSlope = nSec >= 2 ? (rawList[0]!.invertElev - rawList[nSec - 1]!.invertElev) / reachDx : 0.001;
    const defaultSlope = reachSlope > 1e-5 ? reachSlope : 0.001;

    const normalDepths = new Array<number>(nSec);
    const criticalDepths = new Array<number>(nSec);
    for (let i = 0; i < nSec; i++) {
      const sec = rawList[i]!;
      let localSlope = defaultSlope;
      if (i < nSec - 1) {
        const dx = Math.max(1e-3, sec.station - rawList[i + 1]!.station);
        const s = (sec.invertElev - rawList[i + 1]!.invertElev) / dx;
        if (s > 1e-5) localSlope = s;
      } else if (nSec >= 2) {
        const dx = Math.max(1e-3, rawList[i - 1]!.station - sec.station);
        const s = (rawList[i - 1]!.invertElev - sec.invertElev) / dx;
        if (s > 1e-5) localSlope = s;
      }
      normalDepths[i] = solveNormalDepth(sec.points, sec.invertElev, sec.flowM3s, sec.manning, localSlope);
      criticalDepths[i] = solveCriticalDepth(sec.points, sec.invertElev, sec.flowM3s);
    }

    // Downstream boundary condition: normal depth (clamped to critical depth for subcritical backwater)
    const depths = new Array<number>(nSec);
    depths[nSec - 1] = Math.max(normalDepths[nSec - 1]!, criticalDepths[nSec - 1]!);

    // Standard-step backwater march from downstream (index nSec-1) upstream to index 0:
    // H_1 = H_2 + S_f_bar * dx, where H = z_inv + y + v^2/(2g) and S_f = n^2 * v^2 / R_h^(4/3)
    for (let i = nSec - 2; i >= 0; i--) {
      const sec1 = rawList[i]!;
      const sec2 = rawList[i + 1]!;
      const y2 = depths[i + 1]!;
      const g2 = computeCrossSectionGeometry(sec2.points, sec2.invertElev, y2);
      const v2 = sec2.flowM3s / g2.area;
      const h2 = sec2.invertElev + y2 + (v2 * v2) / (2 * GRAVITY);
      const sf2 = (sec2.manning * sec2.manning * v2 * v2) / Math.pow(g2.hydraulicRadius, 4 / 3);
      const dx = Math.max(0, sec1.station - sec2.station);

      const energyResidual = (y1: number): number => {
        const g1 = computeCrossSectionGeometry(sec1.points, sec1.invertElev, y1);
        const v1 = sec1.flowM3s / g1.area;
        const h1 = sec1.invertElev + y1 + (v1 * v1) / (2 * GRAVITY);
        const sf1 = (sec1.manning * sec1.manning * v1 * v1) / Math.pow(g1.hydraulicRadius, 4 / 3);
        const sfBar = 0.5 * (sf1 + sf2);
        return h1 - (h2 + sfBar * dx);
      };

      const yc1 = criticalDepths[i]!;
      if (energyResidual(yc1) > 0) {
        // Control section / steep reach: upstream critical energy exceeds downstream target
        depths[i] = yc1;
      } else {
        let lo = yc1;
        let hi = Math.max(yc1 + 5.0, y2 + 5.0);
        while (energyResidual(hi) < 0 && hi < 500) {
          hi *= 2;
        }
        for (let iter = 0; iter < 50; iter++) {
          const mid = 0.5 * (lo + hi);
          if (energyResidual(mid) < 0) {
            lo = mid;
          } else {
            hi = mid;
          }
        }
        depths[i] = 0.5 * (lo + hi);
      }
    }

    const solved: RiverCrossSection[] = rawList.map((sec, i) => {
      const y = depths[i]!;
      const geom = computeCrossSectionGeometry(sec.points, sec.invertElev, y);
      const wElev = sec.invertElev + y;
      const v = sec.flowM3s / geom.area;
      const egl = wElev + (v * v) / (2 * GRAVITY);
      const fr = (sec.flowM3s * Math.sqrt(geom.topWidth)) / Math.sqrt(GRAVITY * Math.pow(geom.area, 3));
      return {
        station: sec.station,
        invertElev: sec.invertElev,
        waterElev: wElev,
        eglElev: egl,
        normalDepthM: normalDepths[i]!,
        criticalDepthM: criticalDepths[i]!,
        flowM3s: sec.flowM3s,
        velocityMs: v,
        froude: fr,
        manning: sec.manning,
        topWidthM: geom.topWidth,
        areaM2: geom.area,
        points: sec.points,
        line: sec.line,
      };
    });

    return {
      sections: solved,
      usedDefaultDischarge: defaultDischargeNeeded,
      usedFallbackGeometry: fallbackGeomNeeded,
    };
  }, [lines]);

  const activeSection: RiverCrossSection | undefined =
    sections.length > 0 ? (sections[Math.min(selectedStationIdx, sections.length - 1)] ?? sections[0]) : undefined;

  // Bounds for SVG Longitudinal Profile
  const bounds = useMemo(() => {
    if (sections.length === 0) return { minX: 0, maxX: 1000, minY: 0, maxY: 100 };
    const minX = Math.min(...sections.map((s) => s.station));
    const maxX = Math.max(...sections.map((s) => s.station));
    const minY = Math.min(...sections.map((s) => s.invertElev)) - 2;
    const maxY = Math.max(...sections.map((s) => s.eglElev)) + 3;
    return { minX, maxX: maxX === minX ? minX + 1 : maxX, minY, maxY: maxY === minY ? minY + 1 : maxY };
  }, [sections]);

  const svgWidth = 680;
  const svgHeight = 220;
  const padL = 50;
  const padR = 25;
  const padT = 20;
  const padB = 35;

  const toSvgX = (sta: number) => {
    const ratio = (sta - bounds.minX) / (bounds.maxX - bounds.minX);
    // Upstream (higher station) on left, downstream on right
    return padL + (1 - ratio) * (svgWidth - padL - padR);
  };

  const toSvgY = (elev: number) => {
    const ratio = (elev - bounds.minY) / (bounds.maxY - bounds.minY);
    return svgHeight - padB - ratio * (svgHeight - padT - padB);
  };

  // SVG Paths for Profile
  const invertPath = sections
    .map((s, idx) => `${idx === 0 ? "M" : "L"} ${toSvgX(s.station).toFixed(1)} ${toSvgY(s.invertElev).toFixed(1)}`)
    .join(" ");
  const waterPath = sections
    .map((s, idx) => `${idx === 0 ? "M" : "L"} ${toSvgX(s.station).toFixed(1)} ${toSvgY(s.waterElev).toFixed(1)}`)
    .join(" ");
  const eglPath = sections
    .map((s, idx) => `${idx === 0 ? "M" : "L"} ${toSvgX(s.station).toFixed(1)} ${toSvgY(s.eglElev).toFixed(1)}`)
    .join(" ");

  // Closed water body polygon
  const waterPolygon =
    `${waterPath} ` +
    sections
      .slice()
      .reverse()
      .map((s) => `L ${toSvgX(s.station).toFixed(1)} ${toSvgY(s.invertElev).toFixed(1)}`)
      .join(" ") +
    " Z";

  if (!activeSection) {
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          padding: "32px 20px",
          textAlign: "center",
          color: textMuted,
          border: `1px solid ${borderCol}`,
          borderRadius: 8,
          backgroundColor: cardBg,
          fontSize: 13,
        }}
      >
        <div style={{ fontWeight: 600, fontSize: 13, color: textPrimary }}>
          No river cross-sections parsed from source
        </div>
        <div style={{ fontSize: 12, maxWidth: 420 }}>
          Add HEC-RAS cross-section declarations (<code>Type RM</code>, <code>Node RM</code>, or{" "}
          <code>Station = ...</code>) to inspect water surface profiles and hydraulic geometry.
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, color: textPrimary, fontSize: 13 }}>
      {/* Header & Sub-navigation */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          paddingBottom: 10,
          borderBottom: `1px solid ${borderCol}`,
        }}
      >
        <div>
          <div style={{ fontWeight: 700, fontSize: 14, color: "var(--fgColor-accent, var(--ms-brand))" }}>
            River Basin & Open-Channel Hydraulics
          </div>
          <div style={{ fontSize: 12, color: textMuted }}>
            Saint-Venant 1D Standard-Step Backwater & Longitudinal Surface Profiles
          </div>
        </div>

        <InspectorTabs
          ariaLabel="Open channel hydraulics views"
          value={subTab}
          onChange={(id) => setSubTab(id as "profile" | "section" | "table")}
          tabs={[
            { id: "profile", label: `WSP & EGL Profile (${sections.length} XS)` },
            { id: "section", label: `Cross-Section STA ${activeSection.station}` },
            { id: "table", label: "Hydraulic Table" },
          ]}
        />
      </div>

      {/* Estimated / Preview Notice — only shown when fallback geometry or default discharge was needed */}
      {(usedDefaultDischarge || usedFallbackGeometry) && (
        <div
          role="status"
          style={{
            padding: "7px 11px",
            borderRadius: 6,
            border: "1px solid var(--ms-status-info-border, rgba(8,145,178,0.3))",
            backgroundColor: "var(--ms-status-info-bg, rgba(8,145,178,0.08))",
            color: textMuted,
            fontSize: 12,
          }}
        >
          Preview hydraulics:{" "}
          {usedFallbackGeometry && usedDefaultDischarge ? (
            <>
              cross-sections without explicit <code>#Sta/Elev</code> or steady flow cards use estimated trapezoidal
              channel geometry and baseline discharge (140 m³/s).
            </>
          ) : usedFallbackGeometry ? (
            <>
              cross-sections without explicit <code>#Sta/Elev</code> points use estimated trapezoidal channel geometry.
            </>
          ) : (
            <>sections without steady flow cards use baseline discharge (140 m³/s).</>
          )}
        </div>
      )}

      {/* KPI Ribbon */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 10 }}>
        <div
          style={{ padding: "8px 12px", borderRadius: 6, backgroundColor: cardBg, border: `1px solid ${borderCol}` }}
        >
          <div style={{ fontSize: 12, color: textMuted }}>Reach Length</div>
          <div style={{ fontSize: 16, fontWeight: 700, fontFamily: "monospace" }}>
            {(bounds.maxX - bounds.minX).toFixed(0)} m
          </div>
        </div>
        <div
          style={{ padding: "8px 12px", borderRadius: 6, backgroundColor: cardBg, border: `1px solid ${borderCol}` }}
        >
          <div style={{ fontSize: 12, color: textMuted }}>Design Discharge Q</div>
          <div
            style={{
              fontSize: 16,
              fontWeight: 700,
              fontFamily: "monospace",
              color: "var(--fgColor-accent, var(--ms-brand))",
            }}
          >
            {activeSection.flowM3s.toFixed(1)} m³/s
          </div>
        </div>
        <div
          style={{ padding: "8px 12px", borderRadius: 6, backgroundColor: cardBg, border: `1px solid ${borderCol}` }}
        >
          <div style={{ fontSize: 12, color: textMuted }}>Avg Velocity</div>
          <div style={{ fontSize: 16, fontWeight: 700, fontFamily: "monospace", color: statusPassFg }}>
            {activeSection.velocityMs.toFixed(2)} m/s
          </div>
        </div>
        <div
          style={{ padding: "8px 12px", borderRadius: 6, backgroundColor: cardBg, border: `1px solid ${borderCol}` }}
        >
          <div style={{ fontSize: 12, color: textMuted }}>Max Froude Number</div>
          <div
            style={{
              fontSize: 16,
              fontWeight: 700,
              fontFamily: "monospace",
              color: activeSection.froude < 1 ? statusPassFg : statusWarnFg,
            }}
          >
            {activeSection.froude.toFixed(3)} ({activeSection.froude < 1 ? "Subcritical" : "Supercritical"})
          </div>
        </div>
      </div>

      {/* ── View 1: Longitudinal Profile (WSP & EGL) ── */}
      {subTab === "profile" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              Longitudinal Water Surface Elevation & Energy Grade Line Profile
            </div>
            <div style={{ display: "flex", gap: 14, fontSize: 12 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span style={{ width: 10, height: 10, backgroundColor: "#8b949e", borderRadius: 2 }} /> Invert
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span style={{ width: 10, height: 10, backgroundColor: "#388bfd", borderRadius: 2 }} /> WSEL
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span style={{ width: 12, height: 2, backgroundColor: brandFg, borderTop: `2px dashed ${brandFg}` }} />{" "}
                EGL
              </span>
            </div>
          </div>

          <svg width="100%" height={svgHeight} viewBox={`0 0 ${svgWidth} ${svgHeight}`} style={{ overflow: "visible" }}>
            {/* Grid Lines */}
            {[0, 0.25, 0.5, 0.75, 1.0].map((frac, idx) => {
              const y = padT + frac * (svgHeight - padT - padB);
              const elevVal = bounds.maxY - frac * (bounds.maxY - bounds.minY);
              return (
                <g key={idx}>
                  <line
                    x1={padL}
                    y1={y}
                    x2={svgWidth - padR}
                    y2={y}
                    stroke={isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)"}
                    strokeDasharray="3 3"
                  />
                  <text x={padL - 6} y={y + 4} fill={textMuted} fontSize={10} textAnchor="end" fontFamily="monospace">
                    {elevVal.toFixed(1)}m
                  </text>
                </g>
              );
            })}

            {/* Invert Fill */}
            <path
              d={`${invertPath} L ${toSvgX(sections[sections.length - 1]!.station)} ${svgHeight - padB} L ${toSvgX(sections[0]!.station)} ${svgHeight - padB} Z`}
              fill={isDark ? "rgba(110, 118, 129, 0.25)" : "rgba(175, 184, 193, 0.35)"}
            />

            {/* Water Fill */}
            <path d={waterPolygon} fill="rgba(56, 139, 253, 0.35)" />

            {/* Lines */}
            <path d={invertPath} fill="none" stroke={isDark ? "#8b949e" : "#57606a"} strokeWidth={2.5} />
            <path d={waterPath} fill="none" stroke="#388bfd" strokeWidth={2} />
            <path d={eglPath} fill="none" stroke={brandFg} strokeWidth={1.5} strokeDasharray="4 3" />

            {/* Section Markers */}
            {sections.map((s, idx) => {
              const x = toSvgX(s.station);
              const y = toSvgY(s.waterElev);
              const isSelected = idx === selectedStationIdx;
              return (
                <g
                  key={s.station}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setSelectedStationIdx(idx);
                    onRevealLine?.(s.line, `Station ${s.station}`);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedStationIdx(idx);
                      onRevealLine?.(s.line, `Station ${s.station}`);
                    }
                  }}
                  style={{ cursor: "pointer" }}
                >
                  <circle
                    cx={x}
                    cy={y}
                    r={isSelected ? 6 : 4}
                    fill={isSelected ? statusWarnFg : "#388bfd"}
                    stroke="#ffffff"
                    strokeWidth={1.5}
                  />
                  <text
                    x={x}
                    y={svgHeight - padB + 16}
                    fill={isSelected ? statusWarnFg : textMuted}
                    fontSize={10}
                    textAnchor="middle"
                    fontFamily="monospace"
                    fontWeight={isSelected ? 700 : 400}
                  >
                    {s.station}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}

      {/* ── View 2: Cross-Section Geometry Slice ── */}
      {subTab === "section" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              Transverse Cross-Section Geometry at Station {activeSection.station}
            </div>
            <select
              value={selectedStationIdx}
              onChange={(e) => setSelectedStationIdx(parseInt(e.target.value, 10))}
              style={{
                padding: "4px 8px",
                borderRadius: 4,
                backgroundColor: "var(--ms-bg, var(--color-canvas-default, transparent))",
                color: textPrimary,
                border: `1px solid ${borderCol}`,
                fontSize: 12,
              }}
            >
              {sections.map((s, idx) => (
                <option key={s.station} value={idx}>
                  Station {s.station} (Invert {s.invertElev.toFixed(1)}m, WSEL {s.waterElev.toFixed(1)}m)
                </option>
              ))}
            </select>
          </div>

          {/* 2D XS Transverse Plot */}
          <svg width="100%" height={180} viewBox="0 0 500 180" style={{ overflow: "visible" }}>
            {(() => {
              const xsMinX = Math.min(...activeSection.points.map((p) => p.x));
              const xsMaxX = Math.max(...activeSection.points.map((p) => p.x));
              const xsMinZ = Math.min(...activeSection.points.map((p) => p.z)) - 0.5;
              const xsMaxZ = Math.max(...activeSection.points.map((p) => p.z)) + 1.0;

              const xsSvgX = (x: number) => 40 + ((x - xsMinX) / (xsMaxX - xsMinX || 1)) * 420;
              const xsSvgY = (z: number) => 150 - ((z - xsMinZ) / (xsMaxZ - xsMinZ || 1)) * 120;

              const groundPath = activeSection.points
                .map((p, idx) => `${idx === 0 ? "M" : "L"} ${xsSvgX(p.x).toFixed(1)} ${xsSvgY(p.z).toFixed(1)}`)
                .join(" ");
              const wY = xsSvgY(activeSection.waterElev);

              return (
                <g>
                  {/* Ground Profile */}
                  <path d={groundPath} fill="none" stroke="#8b949e" strokeWidth={2.5} />

                  {/* Water Level Line */}
                  <line x1={40} y1={wY} x2={460} y2={wY} stroke="#388bfd" strokeWidth={2} strokeDasharray="6 3" />
                  <text x={465} y={wY + 4} fill="#388bfd" fontSize={10} fontFamily="monospace">
                    WSEL {activeSection.waterElev.toFixed(2)}m
                  </text>

                  {/* XS Points */}
                  {activeSection.points.map((p, i) => (
                    <circle key={i} cx={xsSvgX(p.x)} cy={xsSvgY(p.z)} r={3} fill="#8b949e" />
                  ))}
                </g>
              );
            })()}
          </svg>

          {/* Cross section parameters */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))",
              gap: 10,
              marginTop: 14,
            }}
          >
            <div style={{ fontSize: 12 }}>
              <span style={{ color: textMuted }}>Top Width:</span>{" "}
              <strong>{activeSection.topWidthM.toFixed(1)} m</strong>
            </div>
            <div style={{ fontSize: 12 }}>
              <span style={{ color: textMuted }}>Flow Area:</span> <strong>{activeSection.areaM2.toFixed(1)} m²</strong>
            </div>
            <div style={{ fontSize: 12 }}>
              <span style={{ color: textMuted }}>Normal Depth (y_n):</span>{" "}
              <strong>{activeSection.normalDepthM.toFixed(2)} m</strong>
            </div>
            <div style={{ fontSize: 12 }}>
              <span style={{ color: textMuted }}>Critical Depth (y_c):</span>{" "}
              <strong>{activeSection.criticalDepthM.toFixed(2)} m</strong>
            </div>
            <div style={{ fontSize: 12 }}>
              <span style={{ color: textMuted }}>Manning n:</span> <strong>{activeSection.manning}</strong>
            </div>
            <div style={{ fontSize: 12 }}>
              <span style={{ color: textMuted }}>Velocity:</span>{" "}
              <strong>{activeSection.velocityMs.toFixed(2)} m/s</strong>
            </div>
          </div>
        </div>
      )}

      {/* ── View 3: Tabular Summary ── */}
      {subTab === "table" && (
        <div style={{ borderRadius: 8, border: `1px solid ${borderCol}`, overflowX: "auto", backgroundColor: cardBg }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead>
              <tr
                style={{
                  borderBottom: `1px solid ${borderCol}`,
                  backgroundColor: isDark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.04)",
                  textAlign: "left",
                }}
              >
                <th style={{ padding: "8px 12px" }}>River Sta</th>
                <th style={{ padding: "8px 12px" }}>Q (m³/s)</th>
                <th style={{ padding: "8px 12px" }}>Invert (m)</th>
                <th style={{ padding: "8px 12px" }}>WSEL (m)</th>
                <th style={{ padding: "8px 12px" }}>EGL (m)</th>
                <th style={{ padding: "8px 12px" }}>Vel (m/s)</th>
                <th style={{ padding: "8px 12px" }}>Froude</th>
                <th style={{ padding: "8px 12px" }}>Regime</th>
              </tr>
            </thead>
            <tbody>
              {sections.map((s, idx) => (
                <tr
                  key={s.station}
                  role="button"
                  tabIndex={0}
                  onClick={() => onRevealLine?.(s.line, `Station ${s.station}`)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onRevealLine?.(s.line, `Station ${s.station}`);
                    }
                  }}
                  style={{
                    borderBottom: `1px solid ${borderCol}`,
                    cursor: "pointer",
                    backgroundColor: idx === selectedStationIdx ? "var(--ms-brand-soft)" : "transparent",
                  }}
                >
                  <td style={{ padding: "8px 12px", fontFamily: "monospace", fontWeight: 600 }}>{s.station}</td>
                  <td style={{ padding: "8px 12px", fontFamily: "monospace" }}>{s.flowM3s.toFixed(1)}</td>
                  <td style={{ padding: "8px 12px", fontFamily: "monospace" }}>{s.invertElev.toFixed(2)}</td>
                  <td
                    style={{
                      padding: "8px 12px",
                      fontFamily: "monospace",
                      color: "var(--fgColor-accent, var(--ms-brand))",
                    }}
                  >
                    {s.waterElev.toFixed(2)}
                  </td>
                  <td style={{ padding: "8px 12px", fontFamily: "monospace", color: brandFg }}>
                    {s.eglElev.toFixed(2)}
                  </td>
                  <td style={{ padding: "8px 12px", fontFamily: "monospace" }}>{s.velocityMs.toFixed(2)}</td>
                  <td style={{ padding: "8px 12px", fontFamily: "monospace" }}>{s.froude.toFixed(3)}</td>
                  <td style={{ padding: "8px 12px" }}>
                    <span
                      style={{
                        padding: "2px 6px",
                        borderRadius: 4,
                        fontSize: 12,
                        backgroundColor:
                          s.froude < 1
                            ? "var(--ms-status-pass-bg, rgba(5, 150, 105, 0.14))"
                            : "var(--ms-status-warn-bg, rgba(217, 119, 6, 0.14))",
                        color: s.froude < 1 ? statusPassFg : statusWarnFg,
                      }}
                    >
                      {s.froude < 1 ? "Subcritical" : "Supercritical"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

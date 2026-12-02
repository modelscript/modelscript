// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import type { RlvrMetricCheck } from "./types";

export interface SignalPreviewProps {
  variable: string;
  time: number[];
  values: number[];
  check?: RlvrMetricCheck | undefined;
  isDark: boolean;
}

function formatAxisNum(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1e4 || abs < 1e-2) return value.toExponential(1);
  return Number(value.toPrecision(3)).toString();
}

export const SignalPreview: React.FC<SignalPreviewProps> = ({ variable, time, values, check, isDark }) => {
  const width = 460;
  const height = 190;
  const padL = 48;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const fgMuted = isDark ? "#8b949e" : "#656d76";
  const border = isDark ? "#30363d" : "#d0d7de";
  const accent = isDark ? "#58a6ff" : "#0969da";
  const green = isDark ? "#3fb950" : "#1a7f37";
  const red = isDark ? "#f85149" : "#cf222e";

  const finitePoints: Array<{ t: number; y: number }> = [];
  for (let i = 0; i < time.length && i < values.length; i++) {
    if (Number.isFinite(time[i]) && Number.isFinite(values[i])) {
      finitePoints.push({ t: time[i], y: values[i] });
    }
  }

  if (finitePoints.length < 2) {
    return (
      <div
        style={{
          height,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 12,
          color: fgMuted,
          border: `1px dashed ${border}`,
          borderRadius: 6,
        }}
      >
        No finite samples for {variable || "selected signal"}.
      </div>
    );
  }

  const tMin = finitePoints[0].t;
  const tMax = finitePoints[finitePoints.length - 1].t;
  const tSpan = Math.max(1e-9, tMax - tMin);

  let yMin = Infinity;
  let yMax = -Infinity;
  for (const pt of finitePoints) {
    if (pt.y < yMin) yMin = pt.y;
    if (pt.y > yMax) yMax = pt.y;
  }

  // Include check bounds in vertical range so reference lines stay visible
  let boundLo: number | undefined;
  let boundHi: number | undefined;
  let singleLine: number | undefined;
  if (check && check.variable === variable) {
    if (check.operator === "max_le" || check.operator === "min_ge") {
      singleLine = check.target;
      yMin = Math.min(yMin, check.target);
      yMax = Math.max(yMax, check.target);
    } else if (check.operator === "always_in" || check.operator === "final_in") {
      const upper = check.upper ?? check.target;
      boundLo = Math.min(check.target, upper);
      boundHi = Math.max(check.target, upper);
      yMin = Math.min(yMin, boundLo);
      yMax = Math.max(yMax, boundHi);
    } else if (check.operator === "abs_err_le") {
      const tol = Math.abs(check.upper ?? 0.05);
      boundLo = check.target - tol;
      boundHi = check.target + tol;
      yMin = Math.min(yMin, boundLo);
      yMax = Math.max(yMax, boundHi);
    }
  }

  const rawSpan = yMax - yMin;
  const padY = rawSpan > 1e-9 ? rawSpan * 0.1 : Math.max(0.5, Math.abs(yMax) * 0.1 || 1);
  const vLo = yMin - padY;
  const vHi = yMax + padY;
  const vSpan = Math.max(1e-9, vHi - vLo);

  const toX = (t: number) => padL + ((t - tMin) / tSpan) * plotW;
  const toY = (y: number) => padT + (1 - (y - vLo) / vSpan) * plotH;

  // Downsample dense series to at most ~240 SVG vertices for crisp rendering
  const stride = Math.max(1, Math.floor(finitePoints.length / 240));
  const pathParts: string[] = [];
  for (let i = 0; i < finitePoints.length; i += stride) {
    const pt = finitePoints[i];
    pathParts.push(`${i === 0 ? "M" : "L"}${toX(pt.t).toFixed(1)},${toY(pt.y).toFixed(1)}`);
  }
  const lastPt = finitePoints[finitePoints.length - 1];
  pathParts.push(`L${toX(lastPt.t).toFixed(1)},${toY(lastPt.y).toFixed(1)}`);
  const pathD = pathParts.join(" ");

  const afterX =
    check &&
    check.variable === variable &&
    check.afterTime !== undefined &&
    check.afterTime >= tMin &&
    check.afterTime <= tMax
      ? toX(check.afterTime)
      : undefined;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      style={{ width: "100%", height: "auto", display: "block" }}
      role="img"
      aria-label={`Trajectory preview for ${variable}`}
    >
      {/* Grid */}
      <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke={border} strokeWidth={1} />
      <line x1={padL} y1={padT + plotH} x2={padL + plotW} y2={padT + plotH} stroke={border} strokeWidth={1} />
      <line
        x1={padL}
        y1={padT + plotH / 2}
        x2={padL + plotW}
        y2={padT + plotH / 2}
        stroke={border}
        strokeWidth={1}
        strokeDasharray="3 3"
        opacity={0.5}
      />

      {/* Valid band */}
      {boundLo !== undefined && boundHi !== undefined && (
        <>
          <rect
            x={afterX ?? padL}
            y={toY(boundHi)}
            width={Math.max(0, padL + plotW - (afterX ?? padL))}
            height={Math.max(1, toY(boundLo) - toY(boundHi))}
            fill={green}
            opacity={0.12}
          />
          <line
            x1={afterX ?? padL}
            y1={toY(boundHi)}
            x2={padL + plotW}
            y2={toY(boundHi)}
            stroke={green}
            strokeWidth={1}
            strokeDasharray="4 3"
          />
          <line
            x1={afterX ?? padL}
            y1={toY(boundLo)}
            x2={padL + plotW}
            y2={toY(boundLo)}
            stroke={green}
            strokeWidth={1}
            strokeDasharray="4 3"
          />
        </>
      )}

      {/* Single threshold line */}
      {singleLine !== undefined && (
        <line
          x1={afterX ?? padL}
          y1={toY(singleLine)}
          x2={padL + plotW}
          y2={toY(singleLine)}
          stroke={red}
          strokeWidth={1.2}
          strokeDasharray="4 3"
        />
      )}

      {/* afterTime marker */}
      {afterX !== undefined && (
        <line
          x1={afterX}
          y1={padT}
          x2={afterX}
          y2={padT + plotH}
          stroke={fgMuted}
          strokeWidth={1}
          strokeDasharray="3 3"
        />
      )}

      {/* Signal curve */}
      <path d={pathD} fill="none" stroke={accent} strokeWidth={1.8} strokeLinejoin="round" />

      {/* Y-axis labels */}
      <text x={padL - 5} y={padT + 9} textAnchor="end" fontSize={10} fill={fgMuted}>
        {formatAxisNum(vHi)}
      </text>
      <text x={padL - 5} y={padT + plotH} textAnchor="end" fontSize={10} fill={fgMuted}>
        {formatAxisNum(vLo)}
      </text>

      {/* X-axis labels */}
      <text x={padL} y={height - 6} textAnchor="start" fontSize={10} fill={fgMuted}>
        t={formatAxisNum(tMin)}
      </text>
      <text x={padL + plotW} y={height - 6} textAnchor="end" fontSize={10} fill={fgMuted}>
        t={formatAxisNum(tMax)}
      </text>
    </svg>
  );
};

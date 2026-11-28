// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DigitalWaveform, DigitalWaveformSignal } from "@modelscript/eda";
import { exportVcd } from "@modelscript/eda/waveform";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type WaveformRadix = "hex" | "bin" | "dec";

export interface DigitalWaveformViewerProps {
  waveform: DigitalWaveform;
  /** Optional STL robustness score (rho >= 0 pass, rho < 0 fail). */
  stlRobustness?: number | undefined;
  colorMode?: "dark" | "light" | undefined;
  height?: number | undefined;
  onExportVcd?: ((vcdText: string) => void) | undefined;
}

function formatBusValue(raw: string, radix: WaveformRadix): string {
  const upper = raw.toUpperCase();
  if (!/^[01]+$/.test(upper)) return upper;
  const num = Number.parseInt(upper, 2);
  if (radix === "bin") return `b${upper}`;
  if (radix === "dec") return String(num);
  return `0x${num.toString(16).toUpperCase()}`;
}

/**
 * High-performance 4-state (`0`, `1`, `X`, `Z`, and hexagonal multi-bit buses)
 * digital timing waveform viewer built on HTML5 Canvas.
 */
export const DigitalWaveformViewer: React.FC<DigitalWaveformViewerProps> = ({
  waveform,
  stlRobustness,
  colorMode = "dark",
  height = 280,
  onExportVcd,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [radix, setRadix] = useState<WaveformRadix>("hex");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [zoom, setZoom] = useState<number>(1);

  const isDark = colorMode === "dark";
  const rowH = 32;
  const headerH = 24;
  const labelW = 164;

  const times = waveform.times;
  const minT = times[0] ?? 0;
  const maxT = times[times.length - 1] ?? 1;
  const spanT = Math.max(1e-9, maxT - minT);

  const drawWaveform = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const cssW = canvas.clientWidth || 720;
    const cssH = Math.max(height, headerH + waveform.signals.length * rowH + 8);
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = isDark ? "#0b1120" : "#f8fafc";
    ctx.fillRect(0, 0, cssW, cssH);

    // Time axis header
    const plotW = Math.max(120, (cssW - labelW - 16) * zoom);
    ctx.fillStyle = isDark ? "#111827" : "#e2e8f0";
    ctx.fillRect(0, 0, cssW, headerH);
    ctx.strokeStyle = isDark ? "#1e293b" : "#cbd5e1";
    ctx.beginPath();
    ctx.moveTo(0, headerH);
    ctx.lineTo(cssW, headerH);
    ctx.stroke();

    const timeToX = (t: number) => labelW + ((t - minT) / spanT) * plotW;

    // Grid ticks
    const tickCount = Math.min(10, Math.max(2, Math.floor(plotW / 90)));
    ctx.font = "10px monospace";
    ctx.fillStyle = isDark ? "#94a3b8" : "#475569";
    for (let i = 0; i <= tickCount; i++) {
      const t = minT + (spanT * i) / tickCount;
      const x = timeToX(t);
      if (x > cssW) break;
      ctx.strokeStyle = isDark ? "rgba(148,163,184,0.12)" : "rgba(71,85,105,0.12)";
      ctx.beginPath();
      ctx.moveTo(x, headerH);
      ctx.lineTo(x, cssH);
      ctx.stroke();
      ctx.fillText(`${t.toFixed(0)}${waveform.timescale.replace(/^\d+/, "")}`, x + 3, 15);
    }

    // Signal rows
    waveform.signals.forEach((sig: DigitalWaveformSignal, rowIdx: number) => {
      const yTop = headerH + rowIdx * rowH;
      const yHigh = yTop + 6;
      const yMid = yTop + rowH / 2;
      const yLow = yTop + rowH - 6;

      // Zebra row stripe
      if (rowIdx % 2 === 1) {
        ctx.fillStyle = isDark ? "rgba(255,255,255,0.02)" : "rgba(15,23,42,0.02)";
        ctx.fillRect(0, yTop, cssW, rowH);
      }

      // Left signal label
      ctx.fillStyle = isDark ? "#e2e8f0" : "#0f172a";
      ctx.font = "11px monospace";
      const label = sig.width > 1 ? `${sig.name}[${sig.width - 1}:0]` : sig.name;
      ctx.fillText(label.slice(0, 18), 8, yMid + 4);

      if (times.length === 0) return;

      if (sig.width <= 1) {
        for (let ti = 0; ti < times.length; ti++) {
          const t0 = times[ti]!;
          const t1 = ti + 1 < times.length ? times[ti + 1]! : maxT + spanT * 0.05;
          const x0 = timeToX(t0);
          const x1 = Math.min(cssW, timeToX(t1));
          if (x1 < labelW || x0 > cssW) continue;

          const val = (sig.values[ti] ?? "X").toUpperCase();
          const prevVal = ti > 0 ? (sig.values[ti - 1] ?? val).toUpperCase() : val;
          const yVal = val === "1" ? yHigh : val === "0" ? yLow : yMid;
          const yPrev = prevVal === "1" ? yHigh : prevVal === "0" ? yLow : yMid;

          if (val === "X") {
            ctx.fillStyle = "rgba(239,68,68,0.22)";
            ctx.fillRect(x0, yHigh, Math.max(1, x1 - x0), yLow - yHigh);
          }

          ctx.strokeStyle = val === "X" ? "#ef4444" : val === "Z" ? "#f59e0b" : "#22c55e";
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          if (ti > 0 && yPrev !== yVal) {
            ctx.moveTo(x0, yPrev);
            ctx.lineTo(x0, yVal);
          } else {
            ctx.moveTo(x0, yVal);
          }
          ctx.lineTo(x1, yVal);
          ctx.stroke();
        }
      } else {
        // Multi-bit bus hexagonal ribbons
        let segStart = 0;
        while (segStart < times.length) {
          const val = sig.values[segStart] ?? "X";
          let segEnd = segStart + 1;
          while (segEnd < times.length && sig.values[segEnd] === val) segEnd++;

          const x0 = timeToX(times[segStart]!);
          const x1 = segEnd < times.length ? timeToX(times[segEnd]!) : Math.min(cssW, timeToX(maxT + spanT * 0.05));
          const w = x1 - x0;
          if (x1 >= labelW && x0 <= cssW && w > 1) {
            const hasX = /x/i.test(val);
            const bev = Math.min(4, w * 0.25);
            ctx.fillStyle = hasX ? "rgba(239,68,68,0.16)" : "rgba(56,189,248,0.12)";
            ctx.strokeStyle = hasX ? "#ef4444" : "#38bdf8";
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.moveTo(x0, yMid);
            ctx.lineTo(x0 + bev, yHigh);
            ctx.lineTo(x1 - bev, yHigh);
            ctx.lineTo(x1, yMid);
            ctx.lineTo(x1 - bev, yLow);
            ctx.lineTo(x0 + bev, yLow);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();

            if (w > 28) {
              ctx.fillStyle = isDark ? "#e0f2fe" : "#0c4a6e";
              ctx.font = "10px monospace";
              ctx.fillText(formatBusValue(val, radix), x0 + bev + 4, yMid + 3.5);
            }
          }
          segStart = segEnd;
        }
      }
    });

    // Hover cursor
    if (hoverIdx !== null && times[hoverIdx] !== undefined) {
      const hx = timeToX(times[hoverIdx]!);
      ctx.strokeStyle = "#facc15";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, headerH);
      ctx.lineTo(hx, cssH);
      ctx.stroke();
    }

    // Label separator line
    ctx.strokeStyle = isDark ? "#334155" : "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(labelW, 0);
    ctx.lineTo(labelW, cssH);
    ctx.stroke();

    ctx.restore();
  }, [waveform, height, isDark, radix, hoverIdx, zoom, times, minT, maxT, spanT]);

  useEffect(() => {
    drawWaveform();
  }, [drawWaveform]);

  const hoverTime = hoverIdx !== null ? times[hoverIdx] : undefined;
  const hoverSummary = useMemo(() => {
    if (hoverIdx === null || hoverTime === undefined) return null;
    return `${hoverTime}${waveform.timescale.replace(/^\d+/, "")}`;
  }, [hoverIdx, hoverTime, waveform.timescale]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <strong>Digital Timing Waveform</strong>
          {hoverSummary && <span style={{ opacity: 0.8 }}>t = {hoverSummary}</span>}
          {stlRobustness !== undefined && (
            <span
              style={{
                padding: "1px 6px",
                borderRadius: 4,
                backgroundColor: stlRobustness >= 0 ? "rgba(34,197,94,0.18)" : "rgba(239,68,68,0.18)",
                color: stlRobustness >= 0 ? "#4ade80" : "#f87171",
                fontFamily: "monospace",
              }}
            >
              STL ρ = {stlRobustness.toFixed(3)}
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {(["hex", "bin", "dec"] as const).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRadix(r)}
              style={{
                padding: "2px 6px",
                fontSize: 11,
                borderRadius: 4,
                border: "1px solid rgba(148,163,184,0.35)",
                background: radix === r ? "rgba(56,189,248,0.22)" : "transparent",
                color: "inherit",
                cursor: "pointer",
              }}
            >
              {r.toUpperCase()}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(8, z * 1.25))}
            style={{ padding: "2px 6px", fontSize: 11, cursor: "pointer" }}
          >
            +
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(1, z / 1.25))}
            style={{ padding: "2px 6px", fontSize: 11, cursor: "pointer" }}
          >
            −
          </button>
          {onExportVcd && (
            <button
              type="button"
              onClick={() => onExportVcd(exportVcd(waveform))}
              style={{ padding: "2px 8px", fontSize: 11, cursor: "pointer" }}
            >
              Export VCD
            </button>
          )}
        </div>
      </div>
      <canvas
        ref={canvasRef}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const x = e.clientX - rect.left;
          if (x < labelW || times.length === 0) {
            setHoverIdx(null);
            return;
          }
          const plotW = Math.max(120, (rect.width - labelW - 16) * zoom);
          const targetT = minT + ((x - labelW) / plotW) * spanT;
          let bestIdx = 0;
          let bestDist = Infinity;
          for (let i = 0; i < times.length; i++) {
            const d = Math.abs(times[i]! - targetT);
            if (d < bestDist) {
              bestDist = d;
              bestIdx = i;
            }
          }
          setHoverIdx(bestIdx);
        }}
        onMouseLeave={() => setHoverIdx(null)}
        style={{
          width: "100%",
          height: Math.max(height, headerH + waveform.signals.length * rowH + 8),
          borderRadius: 6,
          border: "1px solid rgba(148,163,184,0.25)",
        }}
      />
    </div>
  );
};

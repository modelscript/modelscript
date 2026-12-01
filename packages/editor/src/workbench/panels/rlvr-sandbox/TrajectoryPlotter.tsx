// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useEffect, useRef } from "react";
import { clampValue } from "./simulation";
import type { BuckSeedConfig, RlvrEvaluationResult, RlvrGateStatus, RlvrThemeTokens } from "./types";

interface TrajectoryPlotterProps {
  activeSeed: BuckSeedConfig;
  evaluation: RlvrEvaluationResult;
  theme: RlvrThemeTokens;
}

export const TrajectoryPlotter: React.FC<TrajectoryPlotterProps> = ({ activeSeed, evaluation, theme }) => {
  const { isDark, bgSubtle, bgInset, border, fg, fgMuted, accent, green, red, amber, purple } = theme;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const width = 640;
    const height = 220;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = bgInset;
    ctx.fillRect(0, 0, width, height);

    const pad = { left: 48, right: 16, top: 18, bottom: 28 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const vSpan = activeSeed.vMax - activeSeed.vMin;
    const yMin = activeSeed.vMin - vSpan * 0.45;
    const yMax = activeSeed.vMax + vSpan * 0.45;

    const mapX = (tMs: number) => pad.left + (tMs / activeSeed.tEndMs) * plotW;
    const mapY = (v: number) => pad.top + (1 - clampValue((v - yMin) / (yMax - yMin), -0.05, 1.05)) * plotH;

    // Grid lines
    ctx.strokeStyle = isDark ? "rgba(139,148,158,0.16)" : "rgba(101,109,118,0.16)";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = pad.top + (i / 4) * plotH;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(width - pad.right, y);
      ctx.stroke();
    }
    for (let t = 0; t <= activeSeed.tEndMs; t += 2) {
      const x = mapX(t);
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, height - pad.bottom);
      ctx.stroke();
    }

    // STL Safe Band (V_min .. V_max)
    const yVMax = mapY(activeSeed.vMax);
    const yVMin = mapY(activeSeed.vMin);
    ctx.fillStyle = isDark ? "rgba(63,185,80,0.06)" : "rgba(26,127,55,0.06)";
    ctx.fillRect(pad.left, yVMax, plotW, yVMin - yVMax);

    // Settling Target Band [tSettle .. tEnd]
    const xSettle = mapX(activeSeed.tSettleMs);
    const ySettleHi = mapY(activeSeed.vRef + activeSeed.settleBandV);
    const ySettleLo = mapY(activeSeed.vRef - activeSeed.settleBandV);
    ctx.fillStyle = isDark ? "rgba(88,166,255,0.12)" : "rgba(9,105,218,0.10)";
    ctx.fillRect(xSettle, ySettleHi, width - pad.right - xSettle, ySettleLo - ySettleHi);

    // STL Safety Boundaries (dashed red)
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = red;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(pad.left, yVMax);
    ctx.lineTo(width - pad.right, yVMax);
    ctx.moveTo(pad.left, yVMin);
    ctx.lineTo(width - pad.right, yVMin);
    ctx.stroke();

    // Hidden Load-Step Marker (vertical amber)
    const xStep = mapX(activeSeed.tStepMs);
    ctx.strokeStyle = amber;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xStep, pad.top);
    ctx.lineTo(xStep, height - pad.bottom);
    ctx.stroke();

    // Settling Deadline Marker (vertical purple)
    ctx.strokeStyle = purple;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(xSettle, pad.top);
    ctx.lineTo(xSettle, height - pad.bottom);
    ctx.stroke();
    ctx.restore();

    // Labels for markers
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = amber;
    ctx.fillText(`Hidden Load Step (${activeSeed.tStepMs}ms)`, xStep + 4, pad.top + 11);
    ctx.fillStyle = purple;
    ctx.fillText(`Settle (${activeSeed.tSettleMs}ms)`, xSettle + 4, pad.top + 23);

    if (!evaluation.nominalSim) {
      ctx.fillStyle = isDark ? "rgba(248,81,73,0.14)" : "rgba(207,34,46,0.10)";
      ctx.fillRect(pad.left + 16, pad.top + 52, plotW - 32, 64);
      ctx.strokeStyle = red;
      ctx.strokeRect(pad.left + 16, pad.top + 52, plotW - 32, 64);
      ctx.fillStyle = red;
      ctx.font = "bold 12px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(`FAST-FAILED AT GATE ${evaluation.fastFailGate} — SIMULATION SKIPPED`, pad.left + 28, pad.top + 78);
      ctx.fillStyle = fgMuted;
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      const reason = evaluation.gates[evaluation.fastFailGate ?? 0].summary;
      ctx.fillText(reason.slice(0, 74), pad.left + 28, pad.top + 98);
    } else {
      const nomPts = evaluation.nominalSim.points;

      // Shaded ±15% (L, C) 4-Corner ConstrainedZonotope Envelope
      if (evaluation.zonotopeCorners.length > 0 && nomPts.length > 1) {
        const upper: { x: number; y: number }[] = [];
        const lower: { x: number; y: number }[] = [];
        for (let i = 0; i < nomPts.length; i++) {
          let lo = nomPts[i].vOut;
          let hi = nomPts[i].vOut;
          for (const c of evaluation.zonotopeCorners) {
            const pt = c.sim.points[i];
            if (pt) {
              if (pt.vOut < lo) lo = pt.vOut;
              if (pt.vOut > hi) hi = pt.vOut;
            }
          }
          const x = mapX(nomPts[i].tMs);
          upper.push({ x, y: mapY(hi) });
          lower.push({ x, y: mapY(lo) });
        }

        ctx.beginPath();
        ctx.moveTo(upper[0].x, upper[0].y);
        for (let i = 1; i < upper.length; i++) {
          ctx.lineTo(upper[i].x, upper[i].y);
        }
        for (let i = lower.length - 1; i >= 0; i--) {
          ctx.lineTo(lower[i].x, lower[i].y);
        }
        ctx.closePath();
        ctx.fillStyle = isDark ? "rgba(163,113,247,0.22)" : "rgba(130,80,223,0.18)";
        ctx.fill();
        ctx.strokeStyle = isDark ? "rgba(163,113,247,0.55)" : "rgba(130,80,223,0.50)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // Worst-case corner dashed curve
      if (evaluation.worstCorner && evaluation.worstCorner.sim.points.length > 1) {
        const wPts = evaluation.worstCorner.sim.points;
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = purple;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        wPts.forEach((pt, idx) => {
          const x = mapX(pt.tMs);
          const y = mapY(pt.vOut);
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.restore();
      }

      // Nominal V_out(t) curve
      ctx.strokeStyle = evaluation.nominalSim.passedStl ? accent : red;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      nomPts.forEach((pt, idx) => {
        const x = mapX(pt.tMs);
        const y = mapY(pt.vOut);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    // Y-axis ticks & labels
    ctx.fillStyle = fgMuted;
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    const yTicks = [activeSeed.vMax, activeSeed.vRef, activeSeed.vMin];
    for (const v of yTicks) {
      const y = mapY(v);
      ctx.fillText(`${v.toFixed(1)}V`, 4, y + 3);
    }

    // X-axis ticks
    for (let t = 0; t <= activeSeed.tEndMs; t += 2) {
      ctx.fillText(`${t}ms`, mapX(t) - 8, height - 8);
    }
  }, [activeSeed, evaluation, isDark, bgInset, fgMuted, accent, red, amber, purple]);

  return (
    <div
      style={{
        background: bgSubtle,
        border: `1px solid ${border}`,
        borderRadius: 8,
        padding: 10,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <strong>Hidden Load-Step Trajectory &amp; ±15% Zonotope Envelope</strong>
        <div style={{ display: "flex", gap: 10, fontSize: 10, fontFamily: "monospace", color: fgMuted }}>
          <span style={{ color: accent }}>━ Nominal V_out(t)</span>
          <span style={{ color: purple }}>▓ ±15% (L, C) Envelope</span>
          <span style={{ color: red }}>┅ STL Bounds</span>
        </div>
      </div>

      <canvas
        ref={canvasRef}
        style={{
          width: "100%",
          height: 220,
          borderRadius: 6,
          border: `1px solid ${border}`,
          display: "block",
        }}
      />

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          fontSize: 11,
          fontFamily: "monospace",
          color: fgMuted,
        }}
      >
        <span>
          V_peak:{" "}
          <strong style={{ color: fg }}>
            {evaluation.nominalSim ? `${evaluation.nominalSim.vPeak.toFixed(2)} V` : "—"}
          </strong>
        </span>
        <span>
          V_trough:{" "}
          <strong style={{ color: fg }}>
            {evaluation.nominalSim ? `${evaluation.nominalSim.vTrough.toFixed(2)} V` : "—"}
          </strong>
        </span>
        <span>
          Nominal ρ:{" "}
          <strong style={{ color: evaluation.nominalSim?.passedStl ? green : red }}>
            {evaluation.nominalSim
              ? `${evaluation.nominalSim.stlRobustnessV >= 0 ? "+" : ""}${evaluation.nominalSim.stlRobustnessV.toFixed(3)} V`
              : "—"}
          </strong>
        </span>
        <span>
          Worst Corner ρ:{" "}
          <strong style={{ color: evaluation.worstCorner?.sim.passedStl ? green : red }}>
            {evaluation.worstCorner
              ? `${evaluation.worstCorner.sim.stlRobustnessV >= 0 ? "+" : ""}${evaluation.worstCorner.sim.stlRobustnessV.toFixed(3)} V`
              : "—"}
          </strong>
        </span>
      </div>
    </div>
  );
};

interface VerifierLadderProps {
  evaluation: RlvrEvaluationResult;
  theme: RlvrThemeTokens;
}

export const VerifierLadder: React.FC<VerifierLadderProps> = ({ evaluation, theme }) => {
  const { isDark, bg, bgSubtle, bgInset, border, fgMuted, green, red, amber } = theme;

  const statusColor = (status: RlvrGateStatus) => {
    if (status === "pass") return green;
    if (status === "fail") return red;
    return fgMuted;
  };

  return (
    <div
      style={{
        background: bgSubtle,
        border: `1px solid ${border}`,
        borderRadius: 8,
        padding: 10,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <strong>4-Gate Verifier Ladder</strong>
        <span
          style={{
            fontSize: 10,
            fontWeight: 700,
            fontFamily: "monospace",
            padding: "2px 8px",
            borderRadius: 999,
            border: `1px solid ${evaluation.hardPass ? green : red}`,
            color: evaluation.hardPass ? green : red,
            background: evaluation.hardPass
              ? isDark
                ? "rgba(63,185,80,0.14)"
                : "rgba(26,127,55,0.10)"
              : isDark
                ? "rgba(248,81,73,0.14)"
                : "rgba(207,34,46,0.10)",
          }}
        >
          {evaluation.hardPass ? "HARD PASS (1)" : "FAIL (0)"}
        </span>
      </div>

      {/* Composite Reward & STL Margin Summary */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 8,
          background: bgInset,
          border: `1px solid ${border}`,
          borderRadius: 6,
          padding: 8,
          fontFamily: "monospace",
        }}
      >
        <div>
          <div style={{ fontSize: 10, color: fgMuted }}>Composite Reward</div>
          <div style={{ fontSize: 16, fontWeight: 700, color: evaluation.hardPass ? green : amber }}>
            {evaluation.compositeReward.toFixed(3)}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 10, color: fgMuted }}>STL Margin ρ</div>
          <div style={{ fontSize: 16, fontWeight: 700, color: evaluation.stlMarginV >= 0 ? green : red }}>
            {evaluation.stlMarginV >= 0 ? "+" : ""}
            {evaluation.stlMarginV.toFixed(3)} V
          </div>
        </div>
      </div>

      {/* Gate Cards */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {evaluation.gates.map((g) => (
          <div
            key={g.gateIndex}
            style={{
              border: `1px solid ${g.status === "fail" ? red : border}`,
              borderRadius: 6,
              padding: "6px 8px",
              background: bg,
              display: "flex",
              flexDirection: "column",
              gap: 3,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontWeight: 600, fontSize: 11 }}>{g.name}</span>
              <span
                style={{
                  fontSize: 10,
                  fontFamily: "monospace",
                  fontWeight: 700,
                  color: statusColor(g.status),
                  textTransform: "uppercase",
                }}
              >
                {g.status} · {(g.score * g.weight).toFixed(2)}/{g.weight.toFixed(2)}
              </span>
            </div>
            <div style={{ fontSize: 10, color: fgMuted }}>{g.summary}</div>
            {g.diagnostics.map((d, idx) => (
              <div
                key={idx}
                style={{
                  fontSize: 10,
                  fontFamily: "monospace",
                  color: red,
                  marginTop: 2,
                }}
              >
                {d}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
};

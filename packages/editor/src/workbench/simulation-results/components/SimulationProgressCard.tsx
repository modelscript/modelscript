// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useState } from "react";
import Spinner from "../../../internal/Spinner";

export interface SimulationProgressStatus {
  status: "pending" | "processing" | "completed" | "failed" | "running" | "error" | "idle";
  error?: string | null | undefined;
  progress?: number | undefined;
  message?: string | undefined;
  phase?: string | undefined;
  completedRuns?: number | undefined;
  totalRuns?: number | undefined;
  jobId?: string | undefined;
}

interface SimulationProgressCardProps {
  status?: SimulationProgressStatus | null | undefined;
  colorMode?: "light" | "dark" | undefined;
}

const PIPELINE_STAGES = [
  { id: "flattening", label: "Flatten", threshold: 0 },
  { id: "solving", label: "Solve", threshold: 35 },
  { id: "finalizing", label: "Plot", threshold: 90 },
] as const;

/**
 * Resolves the active fallback label and eased progress percentage when real
 * backend notifications are still in flight between coarse milestones.
 */
function computeFallbackProgress(elapsedSec: number): { label: string; pct: number; phase: string } {
  if (elapsedSec < 0.35) {
    return { phase: "flattening", label: "Flattening Modelica equations & DAE…", pct: 18 };
  }
  if (elapsedSec < 1.2) {
    return {
      phase: "solving",
      label: "Integrating DAE solver…",
      pct: Math.round(35 + ((elapsedSec - 0.35) / 0.85) * 35),
    };
  }
  const tail = Math.min(92, Math.round(70 + (1 - Math.exp(-(elapsedSec - 1.2) * 0.45)) * 22));
  return {
    phase: tail >= 90 ? "finalizing" : "solving",
    label: tail >= 90 ? "Formatting trajectories…" : "Integrating DAE solver…",
    pct: tail,
  };
}

/**
 * Compact live progress indicator displayed while DAE/sweep/ensemble simulations execute.
 */
export function SimulationProgressCard({ status, colorMode = "light" }: SimulationProgressCardProps) {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    const startedAt = performance.now();
    setElapsedMs(0);
    const id = window.setInterval(() => {
      setElapsedMs(performance.now() - startedAt);
    }, 100);
    return () => window.clearInterval(id);
  }, [status?.jobId]);

  const elapsedSec = elapsedMs / 1000;
  const fallback = computeFallbackProgress(elapsedSec);
  const realPct = typeof status?.progress === "number" && Number.isFinite(status.progress) ? status.progress : null;
  const displayPct = Math.max(realPct ?? 0, fallback.pct);
  const clampedPct = Math.max(4, Math.min(99, Math.round(displayPct)));
  const activePhase = status?.phase ?? fallback.phase;
  const displayLabel = status?.message?.trim() || fallback.label;
  const dark = colorMode === "dark";

  const currentStageIndex =
    activePhase === "finalizing" ? 2 : activePhase === "solving" || activePhase === "compiling" ? 1 : 0;

  return (
    <div
      data-testid="simulation-progress-card"
      role="status"
      aria-live="polite"
      style={{
        width: "100%",
        maxWidth: 340,
        padding: "16px 18px",
        borderRadius: 12,
        background: dark ? "rgba(22, 27, 34, 0.9)" : "rgba(255, 255, 255, 0.96)",
        border: `1px solid ${dark ? "rgba(255,255,255,0.12)" : "rgba(15,23,42,0.1)"}`,
        boxShadow: dark ? "0 8px 28px rgba(0,0,0,0.4)" : "0 8px 24px rgba(15,23,42,0.07)",
        display: "flex",
        flexDirection: "column",
        gap: 11,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
          <Spinner size="small" />
          <span
            style={{
              fontSize: 12.5,
              fontWeight: 600,
              color: dark ? "#e6edf3" : "#1f2328",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={displayLabel}
          >
            {displayLabel}
          </span>
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "baseline",
            gap: 6,
            flexShrink: 0,
            fontFamily: "var(--ms-font-mono, monospace)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          <span
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: "var(--fgColor-accent, var(--ms-brand, #0e7490))",
            }}
          >
            {clampedPct}%
          </span>
          <span
            style={{
              fontSize: 11,
              color: dark ? "#8b949e" : "#656d76",
            }}
          >
            {elapsedSec.toFixed(1)}s
          </span>
        </div>
      </div>

      <div
        aria-hidden="true"
        style={{
          width: "100%",
          height: 6,
          borderRadius: 999,
          overflow: "hidden",
          backgroundColor: dark ? "rgba(255,255,255,0.09)" : "rgba(15,23,42,0.08)",
        }}
      >
        <div
          style={{
            width: `${clampedPct}%`,
            height: "100%",
            borderRadius: 999,
            background: "linear-gradient(90deg, var(--ms-brand, #0e7490) 0%, var(--fgColor-accent, #0ea5e9) 100%)",
            transition: "width 220ms cubic-bezier(0.22, 1, 0.36, 1)",
          }}
        />
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {PIPELINE_STAGES.map((stage, idx) => {
            const done = idx < currentStageIndex;
            const active = idx === currentStageIndex;
            return (
              <span
                key={stage.id}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  padding: "2px 7px",
                  borderRadius: 999,
                  fontSize: 10.5,
                  fontWeight: active || done ? 600 : 500,
                  border: `1px solid ${
                    active
                      ? "color-mix(in srgb, var(--fgColor-accent, #0ea5e9) 45%, transparent)"
                      : done
                        ? dark
                          ? "rgba(46, 160, 67, 0.4)"
                          : "rgba(26, 127, 55, 0.28)"
                        : dark
                          ? "rgba(255,255,255,0.1)"
                          : "rgba(15,23,42,0.1)"
                  }`,
                  background: active
                    ? "color-mix(in srgb, var(--fgColor-accent, #0ea5e9) 12%, transparent)"
                    : done
                      ? dark
                        ? "rgba(46, 160, 67, 0.14)"
                        : "rgba(26, 127, 55, 0.08)"
                      : "transparent",
                  color: active
                    ? "var(--fgColor-accent, var(--ms-brand, #0e7490))"
                    : done
                      ? dark
                        ? "#3fb950"
                        : "#1a7f37"
                      : dark
                        ? "#8b949e"
                        : "#656d76",
                }}
              >
                {done ? (
                  <span aria-hidden="true">✓</span>
                ) : active ? (
                  <span
                    aria-hidden="true"
                    style={{
                      width: 5,
                      height: 5,
                      borderRadius: "50%",
                      backgroundColor: "currentColor",
                      flexShrink: 0,
                    }}
                  />
                ) : null}
                <span>{stage.label}</span>
              </span>
            );
          })}
        </div>
        {typeof status?.totalRuns === "number" && status.totalRuns > 1 && (
          <span
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              fontFamily: "var(--ms-font-mono, monospace)",
              fontVariantNumeric: "tabular-nums",
              padding: "2px 7px",
              borderRadius: 999,
              background: dark ? "rgba(255,255,255,0.08)" : "rgba(15,23,42,0.06)",
              color: dark ? "#c9d1d9" : "#424a53",
              flexShrink: 0,
            }}
          >
            Run {Math.min(status.totalRuns, (status.completedRuns ?? 0) + 1)} / {status.totalRuns}
          </span>
        )}
      </div>
    </div>
  );
}

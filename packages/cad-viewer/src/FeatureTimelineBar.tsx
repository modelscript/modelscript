// SPDX-License-Identifier: AGPL-3.0-or-later

import { formatModelicaMultiBodyInertia, type AnalyticalMassProperties } from "@modelscript/cad";
import type React from "react";
import { useState } from "react";
import type { CommitPatternPayload, FeatureTimelineEntry } from "./cad-viewer-helpers";

export interface FeatureTimelineBarProps {
  dark: boolean;
  entries: readonly FeatureTimelineEntry[];
  rollbackIndex?: number | undefined;
  onChangeRollbackIndex?: ((index: number) => void) | undefined;
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
  onEditFeature?: ((featureId: string) => void) | undefined;
  onToggleSuppressFeature?: ((featureId: string) => void) | undefined;
  onCommitPattern?: ((payload: CommitPatternPayload) => void) | undefined;
  selectedComponentName?: string | null | undefined;
  massProperties?: AnalyticalMassProperties | null | undefined;
  onSyncMassToModelica?: ((modelicaSnippet: string) => void) | undefined;
}

/**
 * Interactive Feature History Timeline, Rollback Bar, Pattern Popover, and Mass HUD.
 */
export const FeatureTimelineBar: React.FC<FeatureTimelineBarProps> = ({
  dark,
  entries,
  rollbackIndex,
  onChangeRollbackIndex,
  onRevealLine,
  onEditFeature,
  onToggleSuppressFeature,
  onCommitPattern,
  selectedComponentName,
  massProperties,
  onSyncMassToModelica,
}) => {
  const [patternOpen, setPatternOpen] = useState(false);
  const [patternKind, setPatternKind] = useState<"linear" | "circular">("linear");
  const [patternCount, setPatternCount] = useState<string>("4");
  const [patternSpacing, setPatternSpacing] = useState<string>("25");
  const [patternAngle, setPatternAngle] = useState<string>("360");

  if (entries.length === 0 && !massProperties && !onCommitPattern) {
    return null;
  }

  const activeCutoff = rollbackIndex ?? entries.length - 1;
  const bg = dark ? "rgba(15, 23, 42, 0.88)" : "rgba(255, 255, 255, 0.94)";
  const fg = dark ? "#e2e8f0" : "#0f172a";
  const muted = dark ? "#94a3b8" : "#64748b";
  const border = dark ? "rgba(255, 255, 255, 0.14)" : "rgba(15, 23, 42, 0.12)";

  return (
    <div
      data-testid="cad-feature-timeline-bar"
      style={{
        position: "relative",
        pointerEvents: "auto",
        display: "inline-flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 6,
        padding: "4px 8px",
        borderRadius: 10,
        background: bg,
        color: fg,
        border: `1px solid ${border}`,
        backdropFilter: "blur(12px)",
        boxShadow: dark ? "0 6px 20px rgba(0,0,0,0.4)" : "0 6px 20px rgba(15,23,42,0.12)",
        fontSize: 11,
        maxWidth: "100%",
      }}
    >
      {entries.length > 0 && (
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
          <span style={{ fontSize: 10, fontWeight: 700, color: muted, textTransform: "uppercase" }}>History</span>
          {entries.map((entry, idx) => {
            const rolledBack = idx > activeCutoff;
            const suppressed = Boolean(entry.suppressed);
            return (
              <div
                key={entry.id}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  padding: "2px 6px",
                  borderRadius: 6,
                  border: `1px solid ${
                    suppressed ? "rgba(248, 113, 113, 0.35)" : rolledBack ? border : "rgba(34, 211, 238, 0.35)"
                  }`,
                  background: suppressed
                    ? "rgba(239, 68, 68, 0.1)"
                    : rolledBack
                      ? "transparent"
                      : "rgba(8, 145, 178, 0.12)",
                  opacity: rolledBack ? 0.45 : 1,
                }}
              >
                <button
                  type="button"
                  title={`${entry.op} (${entry.name}) — click to reveal line ${entry.line}, double-click to edit`}
                  onClick={() => onRevealLine?.(entry.line, entry.name)}
                  onDoubleClick={() => onEditFeature?.(entry.id)}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: fg,
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: "pointer",
                    padding: 0,
                    textDecoration: suppressed ? "line-through" : "none",
                  }}
                >
                  {entry.op}
                </button>
                {onToggleSuppressFeature && (
                  <button
                    type="button"
                    aria-label={suppressed ? `Unsuppress ${entry.name}` : `Suppress ${entry.name}`}
                    title={suppressed ? "Unsuppress feature" : "Suppress feature"}
                    onClick={() => onToggleSuppressFeature(entry.id)}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: suppressed ? "#f87171" : muted,
                      fontSize: 10,
                      cursor: "pointer",
                      padding: "0 2px",
                    }}
                  >
                    {suppressed ? "○" : "●"}
                  </button>
                )}
              </div>
            );
          })}
          {onChangeRollbackIndex && entries.length > 1 && (
            <input
              type="range"
              min={0}
              max={entries.length - 1}
              value={activeCutoff}
              aria-label="Feature rollback bar"
              title={`Rollback step ${activeCutoff + 1} / ${entries.length}`}
              onChange={(e) => onChangeRollbackIndex(Number.parseInt(e.target.value, 10))}
              style={{ width: 68, accentColor: "#0891b2", cursor: "pointer" }}
            />
          )}
        </div>
      )}

      {onCommitPattern && (
        <div style={{ position: "relative" }}>
          <button
            type="button"
            onClick={() => setPatternOpen((o) => !o)}
            style={{
              padding: "2px 7px",
              borderRadius: 6,
              border: `1px solid ${border}`,
              background: patternOpen ? "rgba(8, 145, 178, 0.18)" : "transparent",
              color: fg,
              fontSize: 11,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Pattern
          </button>
          {patternOpen && (
            <div
              style={{
                position: "absolute",
                bottom: "calc(100% + 8px)",
                left: 0,
                width: 220,
                padding: 10,
                borderRadius: 10,
                background: bg,
                border: `1px solid ${border}`,
                boxShadow: "0 10px 28px rgba(0,0,0,0.35)",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                zIndex: 40,
              }}
            >
              <div style={{ display: "flex", gap: 4 }}>
                {(["linear", "circular"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setPatternKind(k)}
                    style={{
                      flex: 1,
                      padding: "3px 6px",
                      borderRadius: 5,
                      border: `1px solid ${border}`,
                      background: patternKind === k ? "rgba(8,145,178,0.22)" : "transparent",
                      color: fg,
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {k === "linear" ? "Linear" : "Circular"}
                  </button>
                ))}
              </div>
              <label style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                <span style={{ color: muted }}>Count</span>
                <input
                  type="number"
                  min={2}
                  value={patternCount}
                  onChange={(e) => setPatternCount(e.target.value)}
                  style={{
                    width: 60,
                    padding: "2px 4px",
                    borderRadius: 4,
                    border: `1px solid ${border}`,
                    background: "transparent",
                    color: fg,
                  }}
                />
              </label>
              {patternKind === "linear" ? (
                <label style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                  <span style={{ color: muted }}>Spacing</span>
                  <input
                    type="number"
                    step={1}
                    value={patternSpacing}
                    onChange={(e) => setPatternSpacing(e.target.value)}
                    style={{
                      width: 60,
                      padding: "2px 4px",
                      borderRadius: 4,
                      border: `1px solid ${border}`,
                      background: "transparent",
                      color: fg,
                    }}
                  />
                </label>
              ) : (
                <label style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                  <span style={{ color: muted }}>Angle°</span>
                  <input
                    type="number"
                    step={15}
                    value={patternAngle}
                    onChange={(e) => setPatternAngle(e.target.value)}
                    style={{
                      width: 60,
                      padding: "2px 4px",
                      borderRadius: 4,
                      border: `1px solid ${border}`,
                      background: "transparent",
                      color: fg,
                    }}
                  />
                </label>
              )}
              <button
                type="button"
                onClick={() => {
                  onCommitPattern({
                    componentName: selectedComponentName ?? undefined,
                    kind: patternKind,
                    axis: patternKind === "linear" ? [1, 0, 0] : [0, 0, 1],
                    count: Math.max(2, Number.parseInt(patternCount, 10) || 4),
                    spacing: patternKind === "linear" ? Number.parseFloat(patternSpacing) || 25 : undefined,
                    totalAngleDeg: patternKind === "circular" ? Number.parseFloat(patternAngle) || 360 : undefined,
                  });
                  setPatternOpen(false);
                }}
                style={{
                  padding: "4px 8px",
                  borderRadius: 6,
                  border: "none",
                  background: "#0891b2",
                  color: "#fff",
                  fontWeight: 600,
                  fontSize: 11,
                  cursor: "pointer",
                }}
              >
                Apply Pattern
              </button>
            </div>
          )}
        </div>
      )}

      {massProperties && massProperties.volume > 0 && (
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <span
            data-testid="cad-mass-properties-pill"
            title={`Center of Mass: [${massProperties.centerOfMass.map((v) => v.toFixed(2)).join(", ")}]`}
            style={{
              padding: "2px 7px",
              borderRadius: 999,
              background: dark ? "rgba(16, 185, 129, 0.14)" : "rgba(16, 185, 129, 0.1)",
              color: dark ? "#6ee7b7" : "#047857",
              fontFamily: "var(--ms-font-mono, monospace)",
              fontSize: 10.5,
              fontWeight: 600,
            }}
          >
            V={massProperties.volume.toFixed(1)} · m={massProperties.mass.toFixed(1)}
          </span>
          {onSyncMassToModelica && (
            <button
              type="button"
              title="Emit Modelica MultiBody.Parts.Body inertia parameters"
              onClick={() =>
                onSyncMassToModelica(formatModelicaMultiBodyInertia(massProperties, selectedComponentName ?? "body"))
              }
              style={{
                padding: "2px 6px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(16,185,129,0.35)" : "rgba(5,150,105,0.35)"}`,
                background: "transparent",
                color: dark ? "#6ee7b7" : "#047857",
                fontSize: 10.5,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Sync → .mo
            </button>
          )}
        </div>
      )}
    </div>
  );
};

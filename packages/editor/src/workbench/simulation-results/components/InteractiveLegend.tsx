// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";

export interface InteractiveLegendProps {
  selectedVariables: string[];
  hiddenVars: Set<string>;
  onToggleVariable: (v: string) => void;
  colors: string[];
  sweepResults?: { value: number; y: number[][] }[] | null | undefined;
  compact?: boolean | undefined;
}

export const InteractiveLegend: React.FC<InteractiveLegendProps> = ({
  selectedVariables,
  hiddenVars,
  onToggleVariable,
  colors,
  sweepResults,
  compact = false,
}) => {
  if (selectedVariables.length === 0) return null;

  const sweepCount = sweepResults && sweepResults.length > 0 ? sweepResults.length : null;

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: compact ? "4px" : "6px",
        alignItems: "center",
        padding: compact ? "2px 0" : "4px 0",
        maxHeight: compact ? "48px" : undefined,
        overflowY: compact ? "auto" : undefined,
        flexShrink: 0,
      }}
    >
      {selectedVariables.map((v, i) => {
        const isHidden = hiddenVars.has(v);
        const color = colors[i % colors.length] || "#58a6ff";
        return (
          <button
            key={v}
            onClick={() => onToggleVariable(v)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: compact ? "5px" : "6px",
              padding: compact ? "1px 6px" : "2px 8px",
              borderRadius: "12px",
              fontSize: compact ? "10.5px" : "11px",
              fontFamily: "var(--ms-font-mono, monospace)",
              cursor: "pointer",
              border: `1px solid ${isHidden ? "var(--color-border-muted)" : color}`,
              background: isHidden ? "transparent" : `${color}15`,
              color: isHidden ? "var(--color-fg-muted)" : "inherit",
              opacity: isHidden ? 0.6 : 1,
              textDecoration: isHidden ? "line-through" : "none",
            }}
            title={`Click to ${isHidden ? "show" : "hide"} ${v}${sweepCount ? ` (${sweepCount} parameter sweeps)` : ""}`}
          >
            <span
              style={{
                width: "8px",
                height: "8px",
                borderRadius: "50%",
                backgroundColor: isHidden ? "var(--color-fg-muted)" : color,
              }}
            />
            {v}
            {sweepCount ? <span style={{ fontSize: "10px", opacity: 0.75 }}>({sweepCount} sweeps)</span> : null}
          </button>
        );
      })}
    </div>
  );
};

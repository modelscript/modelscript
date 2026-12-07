// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";

export interface CadParameterItem {
  readonly name: string;
  readonly value: number | boolean | string;
  readonly valueKind: "number" | "boolean" | "string";
  readonly line?: number | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  readonly configOptions?: readonly string[] | undefined;
}

export interface CadParametersDrawerProps {
  readonly open: boolean;
  readonly dark: boolean;
  readonly parameters: readonly CadParameterItem[];
  readonly onUpdateParameter: (name: string, value: number | boolean | string) => void;
  readonly onClose: () => void;
}

/**
 * Onshape-style Parametric Variable Studio & Configuration selector drawer
 * backed directly by top-level `.msx` / `.modelscript` scalar declarations.
 */
export const CadParametersDrawer: React.FC<CadParametersDrawerProps> = ({
  open,
  dark,
  parameters,
  onUpdateParameter,
  onClose,
}) => {
  if (!open) return null;

  const bg = dark ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 255, 255, 0.96)";
  const fg = dark ? "#e2e8f0" : "#0f172a";
  const muted = dark ? "#94a3b8" : "#64748b";
  const border = dark ? "rgba(255,255,255,0.14)" : "rgba(15,23,42,0.14)";

  return (
    <div
      data-testid="cad-parameters-drawer"
      style={{
        position: "absolute",
        top: 56,
        right: 12,
        width: 268,
        maxHeight: "calc(100% - 120px)",
        overflowY: "auto",
        zIndex: 40,
        borderRadius: 12,
        background: bg,
        color: fg,
        border: `1px solid ${border}`,
        backdropFilter: "blur(14px)",
        boxShadow: dark ? "0 12px 32px rgba(0,0,0,0.5)" : "0 12px 32px rgba(15,23,42,0.15)",
        padding: 12,
        display: "flex",
        flexDirection: "column",
        gap: 10,
        fontSize: 11.5,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ fontWeight: 700, fontSize: 12 }}>Variables & Configurations</span>
        <button
          type="button"
          onClick={onClose}
          style={{ border: "none", background: "transparent", color: muted, cursor: "pointer", fontSize: 14 }}
        >
          ×
        </button>
      </div>

      {parameters.length === 0 ? (
        <span style={{ color: muted, fontSize: 11 }}>
          Define top-level `let width = 40;` scalars (with optional `@range(10, 100)` or `@config("M6", "M8")`) in your
          `.msx` file to control them interactively here.
        </span>
      ) : (
        parameters.map((p) => (
          <div
            key={p.name}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 4,
              paddingBottom: 6,
              borderBottom: `1px solid ${border}`,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontWeight: 600 }}>{p.name}</span>
              {p.valueKind === "number" && (
                <input
                  type="number"
                  value={Number(p.value)}
                  step={p.step ?? 0.5}
                  onChange={(e) => {
                    const v = Number.parseFloat(e.target.value);
                    if (Number.isFinite(v)) onUpdateParameter(p.name, v);
                  }}
                  style={{
                    width: 68,
                    padding: "2px 6px",
                    borderRadius: 5,
                    border: `1px solid ${border}`,
                    background: dark ? "rgba(2,6,23,0.7)" : "#fff",
                    color: fg,
                    fontSize: 11,
                    fontFamily: "var(--ms-font-mono, monospace)",
                  }}
                />
              )}
              {p.valueKind === "boolean" && (
                <input
                  type="checkbox"
                  checked={Boolean(p.value)}
                  onChange={(e) => onUpdateParameter(p.name, e.target.checked)}
                />
              )}
            </div>

            {p.valueKind === "number" && p.min !== undefined && p.max !== undefined && (
              <input
                type="range"
                min={p.min}
                max={p.max}
                step={p.step ?? (p.max - p.min) / 100}
                value={Number(p.value)}
                onChange={(e) => onUpdateParameter(p.name, Number.parseFloat(e.target.value))}
                style={{ width: "100%", accentColor: "#0284c7", cursor: "pointer" }}
              />
            )}

            {p.configOptions && p.configOptions.length > 0 && (
              <select
                value={String(p.value)}
                onChange={(e) => {
                  const raw = e.target.value;
                  onUpdateParameter(p.name, p.valueKind === "number" ? Number.parseFloat(raw) : raw);
                }}
                style={{
                  padding: "3px 6px",
                  borderRadius: 5,
                  border: `1px solid ${border}`,
                  background: dark ? "rgba(2,6,23,0.7)" : "#fff",
                  color: fg,
                  fontSize: 11,
                }}
              >
                {p.configOptions.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            )}
          </div>
        ))
      )}
    </div>
  );
};

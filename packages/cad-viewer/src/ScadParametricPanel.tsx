// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useEffect, useMemo, useRef, useState } from "react";

export type ScadExportFormat = "step" | "stl" | "3mf" | "usd";

export interface ScadParamItem {
  readonly name: string;
  readonly value: number | string | boolean;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  readonly description?: string | undefined;
  readonly group?: string | undefined;
}

export interface ScadParametricPanelProps {
  readonly parameters: readonly ScadParamItem[];
  readonly values: Record<string, number | string | boolean>;
  readonly onChange: (name: string, value: number | string | boolean) => void;
  readonly onExport?: ((format: ScadExportFormat) => void) | undefined;
  readonly onReset?: (() => void) | undefined;
  readonly debounceMs?: number | undefined;
  readonly dark?: boolean | undefined;
}

/**
 * Parses top-level OpenSCAD variable assignments and OpenSCAD Customizer annotations
 * without pulling WASM parser dependencies into the viewer bundle.
 *
 * Supports:
 * - `width = 40; // [10:1:100]` (min:step:max)
 * - `width = 40; // [10:100]` (min:max)
 * - `enable_fillet = true; // Enable corner fillet`
 * - `/* [Dimensions] *\/` group headers
 */
export function parseScadCustomizerBounds(source: string): ScadParamItem[] {
  const params: ScadParamItem[] = [];
  const seen = new Set<string>();
  let currentGroup = "Parameters";
  let braceDepth = 0;

  const lines = source.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    // OpenSCAD Customizer section header: /* [Group Name] */
    const groupMatch = /^\/\*\s*\[([^\]]+)\]\s*\*\/$/.exec(trimmed);
    if (groupMatch && braceDepth === 0) {
      const grp = groupMatch[1]!.trim();
      if (grp && grp.toLowerCase() !== "hidden") {
        currentGroup = grp;
      }
      continue;
    }

    // Track brace depth conservatively outside line comments
    const codeOnly = rawLine.replace(/\/\/.*$/, "");
    for (let i = 0; i < codeOnly.length; i++) {
      if (codeOnly[i] === "{") braceDepth++;
      else if (codeOnly[i] === "}") braceDepth = Math.max(0, braceDepth - 1);
    }

    if (braceDepth !== 0) continue;

    const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;]+);\s*(?:\/\/\s*(.*))?$/.exec(trimmed);
    if (!assignMatch) continue;

    const name = assignMatch[1]!;
    if (name.startsWith("$") || seen.has(name)) continue;

    const rhs = assignMatch[2]!.trim();
    const comment = assignMatch[3]?.trim() ?? "";

    let parsedValue: number | string | boolean | undefined;
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(rhs)) {
      const n = Number(rhs);
      if (Number.isFinite(n)) parsedValue = n;
    } else if (rhs === "true" || rhs === "false") {
      parsedValue = rhs === "true";
    } else if (/^"[^"]*"$/.test(rhs)) {
      parsedValue = rhs.slice(1, -1);
    }

    if (parsedValue === undefined) continue;
    seen.add(name);

    let min: number | undefined;
    let max: number | undefined;
    let step: number | undefined;
    let description: string | undefined = comment || undefined;

    if (typeof parsedValue === "number" && comment) {
      const range3 = /^\[([+-]?\d+(?:\.\d+)?)\s*:\s*([+-]?\d+(?:\.\d+)?)\s*:\s*([+-]?\d+(?:\.\d+)?)\](.*)$/.exec(
        comment,
      );
      const range2 = /^\[([+-]?\d+(?:\.\d+)?)\s*:\s*([+-]?\d+(?:\.\d+)?)\](.*)$/.exec(comment);
      if (range3) {
        min = Number(range3[1]);
        step = Number(range3[2]);
        max = Number(range3[3]);
        description = range3[4]?.trim() || undefined;
      } else if (range2) {
        min = Number(range2[1]);
        max = Number(range2[2]);
        description = range2[3]?.trim() || undefined;
      }
    }

    if (typeof parsedValue === "number") {
      if (min === undefined) {
        min = parsedValue <= 0 ? parsedValue * 2 - 10 : 0;
      }
      if (max === undefined) {
        max = parsedValue === 0 ? 100 : Math.max(parsedValue * 3, min + 10);
      }
      if (step === undefined) {
        const span = Math.abs(max - min);
        step = Number.isInteger(parsedValue) && span >= 5 ? 1 : Number((span / 100).toPrecision(2)) || 0.1;
      }
    }

    params.push({
      name,
      value: parsedValue,
      min,
      max,
      step,
      description,
      group: currentGroup,
    });
  }

  return params;
}

export const ScadParametricPanel: React.FC<ScadParametricPanelProps> = ({
  parameters,
  values,
  onChange,
  onExport,
  onReset,
  debounceMs = 120,
  dark = true,
}) => {
  const [draftValues, setDraftValues] = useState<Record<string, number | string | boolean>>(values);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    setDraftValues(values);
  }, [values]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const scheduleChange = (name: string, nextVal: number | string | boolean) => {
    setDraftValues((prev) => ({ ...prev, [name]: nextVal }));
    const existing = timersRef.current.get(name);
    if (existing) clearTimeout(existing);
    if (debounceMs <= 0) {
      onChange(name, nextVal);
      return;
    }
    const timer = setTimeout(() => {
      timersRef.current.delete(name);
      onChange(name, nextVal);
    }, debounceMs);
    timersRef.current.set(name, timer);
  };

  const grouped = useMemo(() => {
    const map = new Map<string, ScadParamItem[]>();
    for (const p of parameters) {
      const grp = p.group || "Parameters";
      const list = map.get(grp) ?? [];
      list.push(p);
      map.set(grp, list);
    }
    return Array.from(map.entries());
  }, [parameters]);

  const surfaceBg = dark
    ? "var(--ms-surface-glass, var(--ms-bg, rgba(15, 23, 42, 0.88)))"
    : "var(--ms-surface-glass, var(--ms-bg, rgba(255, 255, 255, 0.94)))";
  const borderCol = dark ? "var(--ms-border, rgba(148, 163, 184, 0.22))" : "var(--ms-border, rgba(15, 23, 42, 0.14))";
  const textFg = dark ? "var(--ms-text-1, #f8fafc)" : "var(--ms-text-1, #0f172a)";
  const mutedFg = dark ? "var(--ms-text-2, #94a3b8)" : "var(--ms-text-2, #475569)";
  const inputBg = dark ? "rgba(15, 23, 42, 0.72)" : "rgba(248, 250, 252, 0.9)";

  return (
    <div
      data-testid="scad-parametric-panel"
      style={{
        width: 280,
        maxWidth: "100%",
        borderRadius: 12,
        background: surfaceBg,
        border: `1px solid ${borderCol}`,
        color: textFg,
        padding: 12,
        display: "flex",
        flexDirection: "column",
        gap: 10,
        fontSize: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 12 }}>Parametric CAD Controls</div>
          <div style={{ fontSize: 10, color: mutedFg }}>{parameters.length} parameters</div>
        </div>
        {onReset && (
          <button
            type="button"
            onClick={onReset}
            style={{
              height: 24,
              padding: "0 8px",
              borderRadius: 6,
              border: `1px solid ${borderCol}`,
              background: "transparent",
              color: mutedFg,
              fontSize: 11,
              cursor: "pointer",
            }}
          >
            Reset
          </button>
        )}
      </div>

      {parameters.length === 0 ? (
        <div style={{ fontSize: 11, color: mutedFg, padding: "8px 0" }}>
          No top-level parametric variables detected.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, maxHeight: 340, overflowY: "auto" }}>
          {grouped.map(([groupName, items]) => (
            <div key={groupName} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {grouped.length > 1 && (
                <div
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    textTransform: "uppercase",
                    letterSpacing: 0.6,
                    color: mutedFg,
                    borderBottom: `1px solid ${borderCol}`,
                    paddingBottom: 3,
                  }}
                >
                  {groupName}
                </div>
              )}
              {items.map((param) => {
                const current = draftValues[param.name] ?? param.value;
                return (
                  <div key={param.name} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <label
                        htmlFor={`scad-param-${param.name}`}
                        style={{ fontFamily: "monospace", fontSize: 11, fontWeight: 600 }}
                        title={param.description}
                      >
                        {param.name}
                      </label>
                      {typeof current === "number" ? (
                        <input
                          id={`scad-param-${param.name}`}
                          type="number"
                          value={current}
                          min={param.min}
                          max={param.max}
                          step={param.step ?? 0.1}
                          onChange={(e) => {
                            const next = Number(e.target.value);
                            if (Number.isFinite(next)) scheduleChange(param.name, next);
                          }}
                          style={{
                            width: 72,
                            padding: "2px 6px",
                            borderRadius: 6,
                            border: `1px solid ${borderCol}`,
                            background: inputBg,
                            color: textFg,
                            fontFamily: "monospace",
                            fontSize: 11,
                            textAlign: "right",
                          }}
                        />
                      ) : typeof current === "boolean" ? (
                        <input
                          id={`scad-param-${param.name}`}
                          type="checkbox"
                          checked={current}
                          onChange={(e) => scheduleChange(param.name, e.target.checked)}
                        />
                      ) : (
                        <input
                          id={`scad-param-${param.name}`}
                          type="text"
                          value={String(current)}
                          onChange={(e) => scheduleChange(param.name, e.target.value)}
                          style={{
                            width: 110,
                            padding: "2px 6px",
                            borderRadius: 6,
                            border: `1px solid ${borderCol}`,
                            background: inputBg,
                            color: textFg,
                            fontFamily: "monospace",
                            fontSize: 11,
                          }}
                        />
                      )}
                    </div>
                    {typeof current === "number" && (
                      <input
                        aria-label={`${param.name} slider`}
                        type="range"
                        min={param.min ?? 0}
                        max={param.max ?? Math.max(100, current * 2)}
                        step={param.step ?? 0.1}
                        value={current}
                        onChange={(e) => {
                          const next = Number(e.target.value);
                          if (Number.isFinite(next)) scheduleChange(param.name, next);
                        }}
                        style={{ width: "100%", accentColor: "var(--ms-brand)", cursor: "pointer" }}
                      />
                    )}
                    {param.description && <div style={{ fontSize: 10, color: mutedFg }}>{param.description}</div>}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {onExport && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
            gap: 6,
            paddingTop: 6,
            borderTop: `1px solid ${borderCol}`,
          }}
        >
          {(["step", "stl", "3mf", "usd"] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              onClick={() => onExport(fmt)}
              style={{
                height: 26,
                borderRadius: 6,
                border: `1px solid ${borderCol}`,
                background: inputBg,
                color: textFg,
                fontSize: 10,
                fontWeight: 700,
                textTransform: "uppercase",
                cursor: "pointer",
              }}
            >
              {fmt}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

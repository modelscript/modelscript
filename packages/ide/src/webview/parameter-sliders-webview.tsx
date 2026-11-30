// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEditorHost, useEditorTheme } from "@modelscript/editor/host";
import { extractParametersFromCode } from "@modelscript/editor/internal/modelica-params.js";
import ParameterSliderRibbon, {
  type ParameterRibbonItem,
} from "@modelscript/editor/workbench/ParameterSliderRibbon.js";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, useVsCodeHostActions, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

interface ParameterSlidersDocSync {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
}

interface SimulationSummary {
  stateCount: number;
  points: number;
  finalValues: Array<{ name: string; value: number }>;
}

const vscodeApi = getVsCodeWebviewApi();

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function applyOverridesToModelicaSource(code: string, overrides: Map<string, number>): string {
  let updated = code;
  for (const [name, val] of overrides.entries()) {
    const pattern = new RegExp(
      `(parameter\\s+(?:Real|Integer|[A-Za-z0-9_.]+)\\s+${escapeRegExp(name)}\\s*=\\s*)([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)`,
      "g",
    );
    updated = updated.replace(pattern, `$1${val}`);
  }
  return updated;
}

const ParameterSlidersWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();
  const host = useEditorHost();
  const actions = useVsCodeHostActions();

  const [docState, setDocState] = useState<ParameterSlidersDocSync>({
    documentUri: "",
    activeFileName: "",
    dialect: "modelica",
    code: "",
  });
  const [lspParams, setLspParams] = useState<ParameterRibbonItem[]>([]);
  const [overrides, setOverrides] = useState<Map<string, number>>(() => new Map());
  const [isSimulating, setIsSimulating] = useState(false);
  const [simSummary, setSimSummary] = useState<SimulationSummary | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: ParameterSlidersDocSync } | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncDocument" && msg.data) {
        setDocState(msg.data);
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (!docState.documentUri || !host.lspTransport) {
      setLspParams([]);
      return;
    }
    let cancelled = false;
    void host.lspTransport
      .sendRequest<{ parameters?: string[]; parameterValues?: Record<string, number> }>("modelscript/getParameters", {
        uri: docState.documentUri,
      })
      .then((res) => {
        if (cancelled || !res) return;
        const next: ParameterRibbonItem[] = [];
        for (const name of res.parameters ?? []) {
          const defaultVal = res.parameterValues?.[name];
          if (typeof defaultVal === "number" && Number.isFinite(defaultVal)) {
            next.push({ name, type: "real", defaultValue: defaultVal });
          }
        }
        setLspParams(next);
      })
      .catch(() => {
        if (!cancelled) setLspParams([]);
      });
    return () => {
      cancelled = true;
    };
  }, [docState.documentUri, docState.code, host.lspTransport]);

  const parameters = useMemo<ParameterRibbonItem[]>(() => {
    const extracted = extractParametersFromCode(docState.code).map((p) => ({
      ...p,
      type: "real" as const,
    }));
    const byName = new Map<string, ParameterRibbonItem>();
    for (const item of extracted) {
      byName.set(item.name, item);
    }
    for (const item of lspParams) {
      if (!byName.has(item.name)) {
        byName.set(item.name, item);
      }
    }
    return Array.from(byName.values());
  }, [docState.code, lspParams]);

  const handleChange = useCallback((name: string, value: number) => {
    setOverrides((prev) => {
      const next = new Map(prev);
      next.set(name, value);
      return next;
    });
  }, []);

  const handleReset = useCallback((name: string) => {
    setOverrides((prev) => {
      const next = new Map(prev);
      next.delete(name);
      return next;
    });
  }, []);

  const handleSimulate = useCallback(async () => {
    if (!host.lspTransport || !docState.documentUri) return;
    setIsSimulating(true);
    setSimError(null);
    try {
      const res = await host.lspTransport.sendRequest<{
        simulated?: { t?: number[]; y?: number[][]; states?: string[] };
        error?: string;
      }>("modelscript/simulate", {
        uri: docState.documentUri,
        parameterOverrides: Object.fromEntries(overrides),
      });
      if (res?.error) {
        setSimError(res.error);
      } else if (res?.simulated?.t && res.simulated.states && res.simulated.y) {
        const lastIdx = Math.max(0, res.simulated.t.length - 1);
        const finalValues = res.simulated.states.slice(0, 8).map((name, idx) => ({
          name,
          value: res.simulated!.y![idx]?.[lastIdx] ?? Number.NaN,
        }));
        setSimSummary({
          stateCount: res.simulated.states.length,
          points: res.simulated.t.length,
          finalValues,
        });
      }
    } catch (err) {
      setSimError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSimulating(false);
    }
  }, [docState.documentUri, host.lspTransport, overrides]);

  const handleApplyToSource = useCallback(() => {
    if (overrides.size === 0 || !docState.code) return;
    const nextCode = applyOverridesToModelicaSource(docState.code, overrides);
    if (nextCode !== docState.code) {
      setDocState((prev) => ({ ...prev, code: nextCode }));
      actions.applyEdit(nextCode);
    }
  }, [actions, docState.code, overrides]);

  const isDark = theme === "dark";
  const themeVars: React.CSSProperties = {
    position: "relative",
    width: "100%",
    height: "100vh",
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    fontFamily: "var(--vscode-font-family, system-ui, sans-serif)",
    ["--ms-surface-glass" as string]: isDark ? "rgba(22, 27, 34, 0.92)" : "rgba(255, 255, 255, 0.92)",
    ["--ms-bg-elv" as string]: isDark ? "#161b22" : "#f6f8fa",
    ["--ms-border" as string]: isDark ? "#30363d" : "#d0d7de",
    ["--ms-divider" as string]: isDark ? "#21262d" : "#d8dee4",
    ["--ms-text-1" as string]: isDark ? "#e6edf3" : "#1f2328",
    ["--ms-brand" as string]: "#0891b2",
    ["--ms-brand-soft" as string]: "rgba(8, 145, 178, 0.16)",
  };

  if (!docState.documentUri) {
    return (
      <div
        style={{
          padding: "24px",
          fontFamily: "var(--vscode-font-family, system-ui, sans-serif)",
          color: "var(--vscode-descriptionForeground, #8b949e)",
          fontSize: "13px",
        }}
      >
        Open a Modelica or ModelScript file with tunable parameters to adjust sliders and sweep overrides…
      </div>
    );
  }

  return (
    <div style={themeVars}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "8px 12px",
          borderBottom: "1px solid var(--ms-border)",
          fontSize: "12px",
        }}
      >
        <span>
          Model: <strong>{docState.activeFileName || docState.documentUri}</strong> ({parameters.length} parameters)
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          {overrides.size > 0 && (
            <>
              <button
                type="button"
                onClick={handleApplyToSource}
                style={{
                  background: "var(--vscode-button-background, #0e639c)",
                  color: "var(--vscode-button-foreground, #ffffff)",
                  border: "none",
                  borderRadius: "4px",
                  padding: "4px 10px",
                  cursor: "pointer",
                  fontSize: "11px",
                }}
              >
                Apply {overrides.size} Override{overrides.size === 1 ? "" : "s"} to Source
              </button>
              <button
                type="button"
                onClick={() => setOverrides(new Map())}
                style={{
                  background: "transparent",
                  color: "inherit",
                  border: "1px solid var(--ms-border)",
                  borderRadius: "4px",
                  padding: "4px 8px",
                  cursor: "pointer",
                  fontSize: "11px",
                }}
              >
                Reset All
              </button>
            </>
          )}
        </div>
      </div>

      <div style={{ flex: 1, overflow: "auto", padding: "12px 12px 150px" }}>
        {simError && (
          <div
            style={{
              marginBottom: "10px",
              padding: "8px 10px",
              borderRadius: "6px",
              background: "rgba(239, 68, 68, 0.16)",
              color: "#fca5a5",
              fontSize: "12px",
            }}
          >
            {simError}
          </div>
        )}

        {simSummary && (
          <div
            style={{
              marginBottom: "12px",
              padding: "10px 12px",
              borderRadius: "6px",
              border: "1px solid var(--ms-border)",
              background: "var(--ms-bg-elv)",
              fontSize: "12px",
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: "6px" }}>
              Last Run: {simSummary.stateCount} states · {simSummary.points} samples
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", fontFamily: "monospace", fontSize: "11px" }}>
              {simSummary.finalValues.map((item) => (
                <span key={item.name}>
                  {item.name} = {Number.isFinite(item.value) ? item.value.toFixed(4) : "NaN"}
                </span>
              ))}
            </div>
          </div>
        )}

        {parameters.length === 0 ? (
          <div style={{ color: "var(--vscode-descriptionForeground, #8b949e)", fontSize: "13px" }}>
            No tunable scalar parameters were found in <code>{docState.activeFileName || "this file"}</code>.
          </div>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid var(--ms-border)", opacity: 0.8 }}>
                <th style={{ padding: "6px 8px" }}>Parameter</th>
                <th style={{ padding: "6px 8px" }}>Default</th>
                <th style={{ padding: "6px 8px" }}>Active Value</th>
                <th style={{ padding: "6px 8px" }}>Unit</th>
              </tr>
            </thead>
            <tbody>
              {parameters.map((p) => {
                const activeVal = overrides.get(p.name) ?? p.defaultValue;
                const modified = overrides.has(p.name);
                return (
                  <tr key={p.name} style={{ borderBottom: "1px solid var(--ms-divider)" }}>
                    <td style={{ padding: "6px 8px", fontFamily: "monospace" }}>{p.name}</td>
                    <td style={{ padding: "6px 8px", fontFamily: "monospace", opacity: 0.75 }}>{p.defaultValue}</td>
                    <td
                      style={{
                        padding: "6px 8px",
                        fontFamily: "monospace",
                        fontWeight: modified ? 700 : 400,
                        color: modified ? "var(--ms-brand)" : "inherit",
                      }}
                    >
                      {activeVal}
                    </td>
                    <td style={{ padding: "6px 8px", opacity: 0.75 }}>{p.unit ?? "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <ParameterSliderRibbon
        parameters={parameters}
        overrides={overrides}
        onChange={handleChange}
        onReset={handleReset}
        onSimulate={() => void handleSimulate()}
        isSimulating={isSimulating}
        dark={isDark}
        defaultExpanded={true}
        fullWidth={true}
      />
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <ParameterSlidersWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { DiagramMethods, type DiagramData } from "@modelscript/diagram/protocol";
import { useEditorHost, useEditorTheme } from "@modelscript/editor/host";
import { useEditorZonotopeState } from "@modelscript/editor/workbench/hooks/useEditorZonotopeState.js";
import { DiagramZonotopeOverlay } from "@modelscript/editor/workbench/panels/DiagramZonotopeOverlay.js";
import { ZonotopeGeneratorRibbon } from "@modelscript/editor/workbench/panels/ZonotopeGeneratorRibbon.js";
import type {
  EditorRelationalHypergraphRecord,
  EditorRelationalHypergraphResponse,
} from "@modelscript/editor/workbench/util/lsp-bridge.js";
import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

interface ZonotopeDocSync {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
}

const vscodeApi = getVsCodeWebviewApi();

const ZonotopeReachabilityWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();
  const host = useEditorHost();

  const [docState, setDocState] = useState<ZonotopeDocSync>({
    documentUri: "",
    activeFileName: "",
    dialect: "modelica",
    code: "",
  });
  const [diagramData, setDiagramData] = useState<DiagramData | null>(null);

  const {
    zonotopeState,
    hypergraphRecord,
    setHypergraphRecord,
    worstCaseXiByGroupId,
    zonotopeRibbonCollapsed,
    setZonotopeRibbonCollapsed,
    handleChangeXi,
    handleChangeStressScale,
    handleSelectZonotopeGroup,
    handleChangeZonotopeBrush,
    handleToggleScramblePreview,
    handleResetNominal,
    handleSnapWorstCase,
    handleAddZonotopeConstraint,
    handleRemoveZonotopeConstraint,
    handleAddZonotopeOverride,
    handleToggleFaultGenerator,
  } = useEditorZonotopeState({
    initialStudioActive: true,
    setShowHypergraphOverlay: () => undefined,
  });

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: ZonotopeDocSync } | undefined;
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
      setHypergraphRecord(null);
      setDiagramData(null);
      return;
    }
    let cancelled = false;
    void host.lspTransport
      .sendRequest<EditorRelationalHypergraphResponse>("modelscript/getRelationalHypergraph", {
        uri: docState.documentUri,
        source: docState.code,
        dialect: docState.dialect || "modelica",
      })
      .then((res) => {
        if (!cancelled && res?.success && res.record) {
          setHypergraphRecord(res.record as EditorRelationalHypergraphRecord);
        }
      })
      .catch(() => {
        if (!cancelled) setHypergraphRecord(null);
      });

    void host.lspTransport
      .sendRequest<DiagramData>(DiagramMethods.getData, {
        uri: docState.documentUri,
        documentText: docState.code,
      })
      .then((res) => {
        if (!cancelled && res) {
          setDiagramData(res);
        }
      })
      .catch(() => {
        if (!cancelled) setDiagramData(null);
      });

    return () => {
      cancelled = true;
    };
  }, [docState.code, docState.dialect, docState.documentUri, host.lspTransport, setHypergraphRecord]);

  const viewportTransform = useMemo(() => {
    const nodes = diagramData?.nodes ?? [];
    if (nodes.length === 0) return { x: 40, y: 40, scale: 1 };
    let minX = Infinity;
    let minY = Infinity;
    for (const n of nodes) {
      if (n.x < minX) minX = n.x;
      if (n.y < minY) minY = n.y;
    }
    return {
      x: 40 - (Number.isFinite(minX) ? minX : 0),
      y: 40 - (Number.isFinite(minY) ? minY : 0),
      scale: 1,
    };
  }, [diagramData]);

  const isDark = theme === "dark";
  const themeVars: React.CSSProperties = {
    width: "100%",
    height: "100vh",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    fontFamily: "var(--vscode-font-family, system-ui, sans-serif)",
    ["--ms-bg" as string]: isDark ? "#0d1117" : "#ffffff",
    ["--ms-bg-elv" as string]: isDark ? "#161b22" : "#f6f8fa",
    ["--ms-surface-glass" as string]: isDark ? "rgba(22, 27, 34, 0.92)" : "rgba(255, 255, 255, 0.92)",
    ["--ms-border" as string]: isDark ? "#30363d" : "#d0d7de",
    ["--ms-divider" as string]: isDark ? "#21262d" : "#d8dee4",
    ["--ms-text-1" as string]: isDark ? "#e6edf3" : "#1f2328",
    ["--ms-text-2" as string]: isDark ? "#8b949e" : "#656d76",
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
        Open a Modelica or polyglot engineering file to inspect Constrained Zonotope generators, HC4 feasibility, and 2D
        reachability envelopes…
      </div>
    );
  }

  return (
    <div style={themeVars}>
      <div style={{ flexShrink: 0, zIndex: 25 }}>
        <ZonotopeGeneratorRibbon
          colorMode={theme}
          sourceCode={docState.code}
          hypergraphRecord={hypergraphRecord}
          state={zonotopeState}
          worstCaseXiByGroupId={worstCaseXiByGroupId}
          collapsed={zonotopeRibbonCollapsed}
          onToggleCollapsed={() => setZonotopeRibbonCollapsed((v) => !v)}
          onChangeXi={handleChangeXi}
          onChangeStressScale={handleChangeStressScale}
          onSelectGroup={handleSelectZonotopeGroup}
          onChangeBrush={handleChangeZonotopeBrush}
          onToggleScramblePreview={handleToggleScramblePreview}
          onResetNominal={handleResetNominal}
          onSnapWorstCase={handleSnapWorstCase}
          onAddConstraint={handleAddZonotopeConstraint}
          onRemoveConstraint={handleRemoveZonotopeConstraint}
        />
      </div>

      <div
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          background: isDark ? "#0b1120" : "#f8fafc",
        }}
      >
        <svg width="100%" height="100%" style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
          <g transform={`translate(${viewportTransform.x}, ${viewportTransform.y}) scale(${viewportTransform.scale})`}>
            {(diagramData?.edges ?? []).map((edge) => {
              const pts = (edge.vertices ?? []).map((v) => `${v.x},${v.y}`).join(" ");
              if (!pts) return null;
              return (
                <polyline
                  key={edge.id}
                  points={pts}
                  fill="none"
                  stroke={isDark ? "rgba(148,163,184,0.35)" : "rgba(71,85,105,0.35)"}
                  strokeWidth={1.5}
                />
              );
            })}
            {(diagramData?.nodes ?? []).map((node) => (
              <g key={node.id} transform={`translate(${node.x}, ${node.y})`}>
                <rect
                  width={node.width}
                  height={node.height}
                  rx={4}
                  fill={isDark ? "rgba(30,41,59,0.75)" : "rgba(255,255,255,0.85)"}
                  stroke={isDark ? "#475569" : "#94a3b8"}
                />
                <text
                  x={node.width / 2}
                  y={node.height + 12}
                  textAnchor="middle"
                  fontSize={10}
                  fill={isDark ? "#cbd5e1" : "#334155"}
                >
                  {String(node.properties?.name ?? node.id)}
                </text>
              </g>
            ))}
          </g>
        </svg>

        <DiagramZonotopeOverlay
          diagramData={diagramData}
          hypergraphRecord={hypergraphRecord}
          workbenchState={zonotopeState}
          colorMode={theme}
          viewportTransform={viewportTransform}
          onSelectGroup={handleSelectZonotopeGroup}
          onAddOverride={handleAddZonotopeOverride}
          onAddConstraint={handleAddZonotopeConstraint}
          onToggleFaultGenerator={handleToggleFaultGenerator}
        />
      </div>
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <ZonotopeReachabilityWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}

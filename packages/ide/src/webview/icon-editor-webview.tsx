// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  DiagramMethods,
  type DiagramApplyEditsResult,
  type DiagramData,
  type DiagramEditAction,
  type DiagramNode,
  type X6Markup,
} from "@modelscript/diagram/protocol";
import { useEditorHost, useEditorTheme } from "@modelscript/editor/host";
import { IconPrimitiveInspector } from "@modelscript/editor/workbench/panels/inspectors/IconPrimitiveInspector.js";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, useVsCodeHostActions, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

interface IconEditorDocSync {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
}

interface TextEditLike {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  newText: string;
}

const vscodeApi = getVsCodeWebviewApi();

function positionToOffset(text: string, pos: { line: number; character: number }): number {
  let line = 0;
  let idx = 0;
  while (line < pos.line && idx < text.length) {
    const nl = text.indexOf("\n", idx);
    if (nl === -1) {
      idx = text.length;
      break;
    }
    idx = nl + 1;
    line++;
  }
  return Math.min(text.length, idx + pos.character);
}

function applyLspTextEdits(source: string, edits: readonly TextEditLike[]): string {
  const indexed = edits
    .map((e) => ({
      start: positionToOffset(source, e.range.start),
      end: positionToOffset(source, e.range.end),
      newText: e.newText,
    }))
    .sort((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  for (const edit of indexed) {
    out = out.slice(0, edit.start) + edit.newText + out.slice(edit.end);
  }
  return out;
}

function camelAttrName(name: string): string {
  if (name === "stroke-width") return "strokeWidth";
  if (name === "stroke-dasharray") return "strokeDasharray";
  if (name === "stroke-linecap") return "strokeLinecap";
  if (name === "stroke-linejoin") return "strokeLinejoin";
  if (name === "fill-opacity") return "fillOpacity";
  if (name === "stroke-opacity") return "strokeOpacity";
  if (name === "font-size") return "fontSize";
  if (name === "font-family") return "fontFamily";
  if (name === "font-weight") return "fontWeight";
  if (name === "text-anchor") return "textAnchor";
  if (name === "dominant-baseline") return "dominantBaseline";
  return name;
}

function renderX6Markup(node: X6Markup | X6Markup[] | undefined, key: string): React.ReactNode {
  if (!node) return null;
  if (Array.isArray(node)) {
    return node.map((item, idx) => renderX6Markup(item, `${key}-${idx}`));
  }
  if (typeof node.tagName !== "string") return null;
  const props: Record<string, unknown> = { key };
  if (node.attrs && typeof node.attrs === "object") {
    for (const [k, v] of Object.entries(node.attrs)) {
      if (k === "style" && typeof v === "string") continue;
      props[camelAttrName(k)] = v;
    }
  }
  const children = Array.isArray(node.children)
    ? node.children.map((ch, idx) => renderX6Markup(ch, `${key}-${idx}`))
    : undefined;
  return React.createElement(node.tagName, props, node.textContent ?? children);
}

const DEFAULT_PRIMITIVES: Record<string, Record<string, unknown>> = {
  Rectangle: {
    "@type": "Rectangle",
    extent: [
      [-60, -40],
      [60, 40],
    ],
    lineColor: [0, 128, 255],
    fillColor: [215, 238, 255],
    fillPattern: "FillPattern.Solid",
  },
  Ellipse: {
    "@type": "Ellipse",
    extent: [
      [-45, -45],
      [45, 45],
    ],
    lineColor: [0, 128, 255],
    fillColor: [255, 255, 255],
    fillPattern: "FillPattern.Solid",
  },
  Line: {
    "@type": "Line",
    points: [
      [-80, 0],
      [80, 0],
    ],
    color: [0, 0, 0],
    thickness: 0.5,
  },
  Polygon: {
    "@type": "Polygon",
    points: [
      [-40, -40],
      [40, 0],
      [-40, 40],
    ],
    lineColor: [0, 128, 255],
    fillColor: [215, 238, 255],
    fillPattern: "FillPattern.Solid",
  },
  Text: {
    "@type": "Text",
    extent: [
      [-80, -20],
      [80, 20],
    ],
    textString: "%name",
    textColor: [0, 0, 0],
  },
};

const IconEditorWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();
  const host = useEditorHost();
  const actions = useVsCodeHostActions();

  const [docState, setDocState] = useState<IconEditorDocSync>({
    documentUri: "",
    activeFileName: "",
    dialect: "modelica",
    code: "",
  });
  const [iconNodes, setIconNodes] = useState<DiagramNode[]>([]);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [statusError, setStatusError] = useState<string | null>(null);
  const seqRef = useRef<number>(1);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: IconEditorDocSync } | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncDocument" && msg.data) {
        setDocState(msg.data);
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const refreshIconData = useCallback(async () => {
    if (!docState.documentUri || !host.lspTransport) {
      setIconNodes([]);
      return;
    }
    try {
      const data = await host.lspTransport.sendRequest<DiagramData>(DiagramMethods.getData, {
        uri: docState.documentUri,
        diagramType: "icon",
        documentText: docState.code,
      });
      const primitives = (data?.nodes ?? []).filter(
        (n) =>
          n.id.startsWith("__icon_gfx_") || Boolean((n.data as Record<string, unknown> | undefined)?.isIconPrimitive),
      );
      setIconNodes(primitives);
      setSelectedIndex((prev) => (primitives.length === 0 ? 0 : Math.min(prev, primitives.length - 1)));
      setStatusError(null);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }
  }, [docState.code, docState.documentUri, host.lspTransport]);

  useEffect(() => {
    void refreshIconData();
  }, [refreshIconData]);

  const dispatchIconAction = useCallback(
    async (action: DiagramEditAction) => {
      if (!docState.documentUri || !host.lspTransport) return;
      try {
        const res = await host.lspTransport.sendRequest<DiagramApplyEditsResult>(DiagramMethods.applyEdits, {
          uri: docState.documentUri,
          diagramType: "icon",
          seq: seqRef.current++,
          actions: [action],
        });
        if (Array.isArray(res?.edits) && res.edits.length > 0) {
          const nextCode = applyLspTextEdits(docState.code, res.edits);
          setDocState((prev) => ({ ...prev, code: nextCode }));
          actions.applyEdit(nextCode);
        }
        setStatusError(null);
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : String(err));
      }
    },
    [actions, docState.code, docState.documentUri, host.lspTransport],
  );

  const selectedNode = iconNodes[selectedIndex];
  const selectedData = (selectedNode?.data ?? {}) as {
    primitiveIndex?: number;
    primitive?: Record<string, unknown>;
  };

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
        Open a Modelica (<code>.mo</code>) file to inspect and edit its{" "}
        <code>annotation(Icon(graphics={"{...}"}))</code> vector primitives…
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
          flexWrap: "wrap",
          gap: "8px",
          padding: "8px 12px",
          borderBottom: "1px solid var(--ms-border)",
          fontSize: "12px",
        }}
      >
        <span>
          Icon: <strong>{docState.activeFileName || docState.documentUri}</strong> ({iconNodes.length} primitives)
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          {Object.keys(DEFAULT_PRIMITIVES).map((shape) => (
            <button
              key={shape}
              type="button"
              onClick={() =>
                void dispatchIconAction({ type: "addIconPrimitive", primitive: DEFAULT_PRIMITIVES[shape]! })
              }
              style={{
                background: "var(--vscode-button-secondaryBackground, rgba(148,163,184,0.16))",
                color: "inherit",
                border: "1px solid var(--ms-border)",
                borderRadius: "4px",
                padding: "3px 8px",
                cursor: "pointer",
                fontSize: "11px",
              }}
            >
              + {shape}
            </button>
          ))}
        </div>
      </div>

      {statusError && (
        <div
          style={{
            margin: "8px 12px 0",
            padding: "6px 10px",
            borderRadius: "4px",
            background: "rgba(239,68,68,0.16)",
            color: "#fca5a5",
            fontSize: "12px",
          }}
        >
          {statusError}
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: "minmax(240px, 1fr) 320px" }}>
        <div style={{ display: "flex", flexDirection: "column", padding: "12px", gap: "10px", overflow: "auto" }}>
          <div
            style={{
              flex: "0 0 280px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              borderRadius: "8px",
              border: "1px solid var(--ms-border)",
              background: isDark ? "#0b1120" : "#f8fafc",
              padding: "12px",
            }}
          >
            <svg viewBox="-110 -110 220 220" width="240" height="240" style={{ overflow: "visible" }}>
              <rect
                x={-100}
                y={-100}
                width={200}
                height={200}
                fill="none"
                stroke={isDark ? "rgba(148,163,184,0.22)" : "rgba(71,85,105,0.22)"}
                strokeDasharray="4 4"
              />
              <line x1={-100} y1={0} x2={100} y2={0} stroke="rgba(148,163,184,0.18)" />
              <line x1={0} y1={-100} x2={0} y2={100} stroke="rgba(148,163,184,0.18)" />
              {iconNodes.map((node, idx) => {
                const selected = idx === selectedIndex;
                return (
                  <g
                    key={node.id}
                    transform={`translate(${node.x}, ${node.y}) rotate(${node.angle ?? 0})`}
                    onClick={() => setSelectedIndex(idx)}
                    style={{ cursor: "pointer" }}
                  >
                    {renderX6Markup(node.markup, node.id)}
                    {selected && (
                      <rect
                        x={-2}
                        y={-2}
                        width={node.width + 4}
                        height={node.height + 4}
                        fill="none"
                        stroke="#22d3ee"
                        strokeWidth={1.5}
                        strokeDasharray="3 2"
                      />
                    )}
                  </g>
                );
              })}
            </svg>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            <div style={{ fontSize: "11px", fontWeight: 700, opacity: 0.75, textTransform: "uppercase" }}>
              Graphic Layers
            </div>
            {iconNodes.length === 0 ? (
              <div style={{ fontSize: "12px", color: "var(--ms-text-2)" }}>
                No Icon graphics primitives found. Use the <strong>+ Rectangle / + Ellipse / + Line</strong> buttons
                above to add one.
              </div>
            ) : (
              iconNodes.map((node, idx) => {
                const selected = idx === selectedIndex;
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => setSelectedIndex(idx)}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "6px 10px",
                      borderRadius: "6px",
                      border: `1px solid ${selected ? "var(--ms-brand)" : "var(--ms-border)"}`,
                      background: selected ? "var(--ms-brand-soft)" : "var(--ms-bg-elv)",
                      color: "inherit",
                      cursor: "pointer",
                      fontSize: "12px",
                    }}
                  >
                    <span>
                      #{idx + 1} · {String(node.properties?.className ?? node.properties?.name ?? "Primitive")}
                    </span>
                    <span style={{ opacity: 0.65, fontFamily: "monospace", fontSize: "11px" }}>
                      {Math.round(node.width)}×{Math.round(node.height)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div style={{ borderLeft: "1px solid var(--ms-border)", overflow: "auto", background: "var(--ms-bg-elv)" }}>
          {selectedNode && selectedData.primitive ? (
            <IconPrimitiveInspector
              primitiveIndex={Number(selectedData.primitiveIndex ?? selectedIndex)}
              totalPrimitives={iconNodes.length}
              primitive={selectedData.primitive}
              onUpdate={(index, patch) => void dispatchIconAction({ type: "updateIconPrimitive", index, patch })}
              onDelete={(index) => void dispatchIconAction({ type: "deleteIconPrimitive", index })}
              onReorder={(fromIndex, toIndex) =>
                void dispatchIconAction({ type: "reorderIconPrimitive", fromIndex, toIndex })
              }
            />
          ) : (
            <div style={{ padding: "16px", fontSize: "12px", color: "var(--ms-text-2)" }}>
              Select an Icon graphic primitive to edit its geometry, fill, stroke, or typography.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <IconEditorWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}

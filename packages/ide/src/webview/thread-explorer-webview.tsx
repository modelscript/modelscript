// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEditorTheme } from "@modelscript/editor/host";
import { EditorDigitalThreadPanel } from "@modelscript/editor/workbench/panels/EditorDigitalThreadPanel.js";
import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, useVsCodeHostActions, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

interface ThreadDocSync {
  documentUri: string;
  activeFileName: string;
  projectFiles: Record<string, string>;
}

interface CorrespondenceDiagItem {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  language: string;
  filePath?: string | undefined;
  line?: number | undefined;
  symbol?: string | undefined;
}

interface CorrespondenceHopItem {
  language: string;
  kind: string;
  name: string;
  filePath: string;
  line?: number | undefined;
  edgeRule?: string | undefined;
}

interface CorrespondenceChainItem {
  query: string;
  languages: string[];
  hops: CorrespondenceHopItem[];
}

interface CorrespondenceReportView {
  fileCount?: number;
  axiomsCount?: number;
  tggSlotsCount?: number;
  errorCount?: number;
  warningCount?: number;
  coordinatorSat?: { isSat: boolean; status: string };
  nodes?: unknown[];
  edges?: unknown[];
  diagnostics?: CorrespondenceDiagItem[];
}

const vscodeApi = getVsCodeWebviewApi();

export function ThreadExplorerApp(): React.ReactElement {
  const { theme } = useEditorTheme();
  const actions = useVsCodeHostActions();

  const [docState, setDocState] = useState<ThreadDocSync>({
    documentUri: "",
    activeFileName: "",
    projectFiles: {},
  });
  const [corrReport, setCorrReport] = useState<CorrespondenceReportView | null>(null);
  const [traceQuery, setTraceQuery] = useState<string>("");
  const [traceChains, setTraceChains] = useState<CorrespondenceChainItem[]>([]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as
        | {
            type?: string;
            data?: ThreadDocSync;
            report?: CorrespondenceReportView;
            chains?: CorrespondenceChainItem[];
          }
        | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncThreadDocument" && msg.data) {
        setDocState(msg.data);
      } else if (msg.type === "correspondenceReport" && msg.report) {
        setCorrReport(msg.report);
      } else if (msg.type === "correspondenceTrace") {
        setTraceChains(Array.isArray(msg.chains) ? msg.chains : []);
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const handleUpdateProjectFile = useCallback(
    (fileName: string, content: string) => {
      setDocState((prev) => ({
        ...prev,
        projectFiles: { ...prev.projectFiles, [fileName]: content },
      }));
      actions.updateProjectFile(fileName, content);
    },
    [actions],
  );

  return (
    <div style={{ width: "100%", height: "100vh", display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "6px 12px",
          borderBottom: "1px solid var(--vscode-panel-border, #30363d)",
          fontSize: "12px",
        }}
      >
        <span style={{ fontWeight: 600 }}>Digital Thread Explorer</span>
        <button
          type="button"
          onClick={() => vscodeApi.postMessage({ type: "exportProvenance" })}
          style={{
            background: "var(--vscode-button-secondaryBackground, #21262d)",
            color: "var(--vscode-button-secondaryForeground, #c9d1d9)",
            border: "1px solid var(--vscode-panel-border, #30363d)",
            borderRadius: "4px",
            padding: "4px 10px",
            cursor: "pointer",
            fontSize: "11px",
          }}
        >
          Export W3C PROV-O Bundle
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        <EditorDigitalThreadPanel
          documentUri={docState.documentUri || undefined}
          activeFileName={docState.activeFileName || undefined}
          projectFiles={docState.projectFiles}
          colorMode={theme}
          onUpdateProjectFile={handleUpdateProjectFile}
          onRevealLine={(line, identifier) => actions.revealLine(line, identifier)}
        />
      </div>
      <div
        style={{
          borderTop: "1px solid var(--vscode-panel-border, #30363d)",
          padding: "8px 12px",
          fontSize: "12px",
          maxHeight: "38vh",
          overflow: "auto",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            marginBottom: "6px",
          }}
        >
          <strong>Cross-Language Correspondence &amp; E/E Diagnostics (EE001–EE006)</strong>
          {corrReport && (
            <span style={{ opacity: 0.85, fontSize: "11px" }}>
              {corrReport.nodes?.length ?? 0} nodes · {corrReport.edges?.length ?? 0} edges ·{" "}
              {corrReport.errorCount ?? 0} errors · {corrReport.axiomsCount ?? 0} axioms ·{" "}
              {corrReport.coordinatorSat?.status ?? "SAT"}
            </span>
          )}
        </div>
        <div style={{ display: "flex", gap: "6px", marginBottom: "8px" }}>
          <input
            type="text"
            value={traceQuery}
            onChange={(e) => setTraceQuery(e.target.value)}
            placeholder="Trace symbol, connector, fuse, or wire (e.g. BMS_CellTemp, J1)"
            style={{
              flex: 1,
              padding: "4px 8px",
              fontSize: "11px",
              background: "var(--vscode-input-background, #0d1117)",
              color: "var(--vscode-input-foreground, #c9d1d9)",
              border: "1px solid var(--vscode-panel-border, #30363d)",
              borderRadius: "4px",
            }}
          />
          <button
            type="button"
            onClick={() => vscodeApi.postMessage({ type: "traceCorrespondence", query: traceQuery })}
            style={{
              background: "var(--vscode-button-background, #238636)",
              color: "var(--vscode-button-foreground, #ffffff)",
              border: "none",
              borderRadius: "4px",
              padding: "4px 10px",
              cursor: "pointer",
              fontSize: "11px",
            }}
          >
            Trace Signal
          </button>
        </div>
        {(corrReport?.diagnostics?.length ?? 0) > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: "4px", marginBottom: "8px" }}>
            {corrReport!.diagnostics!.map((d, idx) => (
              <div
                key={`${d.code}-${idx}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  padding: "4px 6px",
                  border: "1px solid var(--vscode-panel-border, #30363d)",
                  borderRadius: "4px",
                }}
              >
                <span style={{ fontSize: "11px" }}>
                  <code>
                    [{d.code}/{d.severity.toUpperCase()}]
                  </code>{" "}
                  {d.message}
                </span>
                {d.filePath && (
                  <button
                    type="button"
                    onClick={() =>
                      vscodeApi.postMessage({
                        type: "goToSource",
                        uri: d.filePath,
                        line: d.line ?? 1,
                        name: d.symbol ?? d.code,
                      })
                    }
                    style={{
                      background: "transparent",
                      color: "var(--vscode-textLink-foreground, #58a6ff)",
                      border: "none",
                      cursor: "pointer",
                      fontSize: "11px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    L{d.line ?? 1}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {traceChains.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            {traceChains.map((ch, idx) => (
              <div
                key={idx}
                style={{
                  fontSize: "11px",
                  padding: "4px 6px",
                  border: "1px solid var(--vscode-panel-border, #30363d)",
                  borderRadius: "4px",
                }}
              >
                <div style={{ fontWeight: 600, marginBottom: "2px" }}>Chain [{ch.languages.join(" -> ")}]</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {ch.hops.map((h, hIdx) => (
                    <button
                      key={hIdx}
                      type="button"
                      onClick={() =>
                        vscodeApi.postMessage({
                          type: "goToSource",
                          uri: h.filePath,
                          line: h.line ?? 1,
                          name: h.name,
                        })
                      }
                      style={{
                        background: "var(--vscode-button-secondaryBackground, #21262d)",
                        color: "var(--vscode-button-secondaryForeground, #c9d1d9)",
                        border: "1px solid var(--vscode-panel-border, #30363d)",
                        borderRadius: "3px",
                        padding: "2px 6px",
                        cursor: "pointer",
                        fontSize: "10px",
                      }}
                    >
                      [{h.language}] {h.kind}:{h.name}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <ThreadExplorerApp />
    </VsCodeEditorHostProvider>,
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEditorTheme } from "@modelscript/editor/host";
import { PcbTapeoutPanel } from "@modelscript/editor/internal/PcbTapeoutPanel.js";
import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

interface KiCadDocSync {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
  projectFiles?: Record<string, string> | undefined;
}

const vscodeApi = getVsCodeWebviewApi();

const KiCadEditorWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();

  const [docState, setDocState] = useState<KiCadDocSync>({
    documentUri: "",
    activeFileName: "",
    dialect: "kicad",
    code: "",
    projectFiles: {},
  });

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: KiCadDocSync } | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncDocument" && msg.data) {
        setDocState(msg.data);
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const handleSourceChange = useCallback((nextSource: string) => {
    setDocState((prev) => ({ ...prev, code: nextSource }));
    vscodeApi.postMessage({ type: "applySource", content: nextSource });
  }, []);

  const handleUpdateProjectFile = useCallback((fileName: string, content: string) => {
    setDocState((prev) => ({
      ...prev,
      projectFiles: {
        ...(prev.projectFiles ?? {}),
        [fileName]: content,
      },
    }));
    vscodeApi.postMessage({ type: "updateProjectFile", fileName, content });
  }, []);

  const handleOpenInVr = useCallback(() => {
    vscodeApi.postMessage({
      type: "openInVr",
      kind: "kicad",
      title: docState.activeFileName,
      fileContent: docState.code,
      languageId: "kicad",
    });
  }, [docState.activeFileName, docState.code]);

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
        Loading KiCad PCB (<code>.kicad_pcb</code>) &amp; Schematic (<code>.kicad_sch</code>) studio…
      </div>
    );
  }

  return (
    <div style={{ width: "100%", height: "100vh", overflow: "auto", boxSizing: "border-box" }}>
      <PcbTapeoutPanel
        source={docState.code}
        dialect="kicad"
        projectFiles={docState.projectFiles}
        activeFileName={docState.activeFileName}
        colorMode={theme}
        initialMode="editor"
        onSourceChange={handleSourceChange}
        onUpdateProjectFile={handleUpdateProjectFile}
        onOpenInVr={handleOpenInVr}
      />
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <KiCadEditorWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}

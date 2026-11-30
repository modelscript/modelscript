// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEditorTheme } from "@modelscript/editor/host";
import { EdaTapeoutPanel } from "@modelscript/editor/internal/EdaTapeoutPanel.js";
import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, useVsCodeHostActions, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

interface EdaTapeoutDocSync {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
  projectFiles?: Record<string, string> | undefined;
}

const vscodeApi = getVsCodeWebviewApi();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function resolveEdaDialect(dialect: string, fileName: string): "verilog" | "vhdl" {
  const lowerDialect = dialect.toLowerCase();
  const lowerFile = fileName.toLowerCase();
  if (lowerDialect === "vhdl" || lowerFile.endsWith(".vhd") || lowerFile.endsWith(".vhdl")) {
    return "vhdl";
  }
  return "verilog";
}

const EdaTapeoutWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();
  const actions = useVsCodeHostActions();

  const [docState, setDocState] = useState<EdaTapeoutDocSync>({
    documentUri: "",
    activeFileName: "",
    dialect: "verilog",
    code: "",
    projectFiles: {},
  });

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: EdaTapeoutDocSync } | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncDocument" && msg.data) {
        setDocState(msg.data);
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const handleDownloadArtifact = useCallback(
    (filename: string, content: string | Uint8Array) => {
      if (typeof content === "string") {
        actions.exportFile(filename, content, { encoding: "utf8", mimeType: "text/plain" });
      } else {
        actions.exportFile(filename, toBase64(content), {
          encoding: "base64",
          mimeType: "application/octet-stream",
        });
      }
    },
    [actions],
  );

  if (!docState.documentUri || !docState.code.trim()) {
    return (
      <div
        style={{
          padding: "24px",
          fontFamily: "var(--vscode-font-family, system-ui, sans-serif)",
          color: "var(--vscode-descriptionForeground, #8b949e)",
          fontSize: "13px",
        }}
      >
        Open a Verilog (<code>.v</code>, <code>.sv</code>) or VHDL (<code>.vhd</code>, <code>.vhdl</code>) RTL file to
        run synthesis, SAT LEC, place &amp; route, PVT STA, electro-thermal signoff, and GDSII die-shot preview…
      </div>
    );
  }

  return (
    <div style={{ width: "100%", height: "100vh", overflow: "auto", boxSizing: "border-box" }}>
      <EdaTapeoutPanel
        verilogSource={docState.code}
        dialect={resolveEdaDialect(docState.dialect, docState.activeFileName)}
        projectFiles={docState.projectFiles}
        activeFileName={docState.activeFileName}
        colorMode={theme}
        onDownloadArtifact={handleDownloadArtifact}
      />
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <EdaTapeoutWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}

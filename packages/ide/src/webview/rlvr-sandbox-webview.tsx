// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEditorTheme } from "@modelscript/editor/host";
import { ModelScriptRlvrSandboxPanel } from "@modelscript/editor/workbench/panels/ModelScriptRlvrSandboxPanel.js";
import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, useVsCodeHostActions, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

interface RlvrSandboxDocSync {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
  manifestYaml?: string | undefined;
  lockfileJson?: string | undefined;
}

const vscodeApi = getVsCodeWebviewApi();

const RlvrSandboxWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();
  const actions = useVsCodeHostActions();

  const [docState, setDocState] = useState<RlvrSandboxDocSync>({
    documentUri: "file:///Controller.mo",
    activeFileName: "Controller.mo",
    dialect: "modelica",
    code: "",
  });

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: RlvrSandboxDocSync } | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncDocument" && msg.data) {
        setDocState((prev) => ({
          ...prev,
          ...msg.data,
          documentUri: msg.data?.documentUri || prev.documentUri,
          dialect: msg.data?.dialect || prev.dialect,
        }));
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const handleLoadSource = useCallback(
    (source: string) => {
      setDocState((prev) => ({ ...prev, code: source }));
      actions.applyEdit(source);
    },
    [actions],
  );

  return (
    <div style={{ width: "100%", height: "100vh", overflow: "auto", boxSizing: "border-box" }}>
      <ModelScriptRlvrSandboxPanel
        documentUri={docState.documentUri}
        activeFileName={docState.activeFileName}
        dialect={docState.dialect}
        sourceCode={docState.code}
        manifestYaml={docState.manifestYaml}
        lockfileJson={docState.lockfileJson}
        colorMode={theme}
        onLoadSource={handleLoadSource}
      />
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <RlvrSandboxWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}

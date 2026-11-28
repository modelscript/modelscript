// SPDX-License-Identifier: AGPL-3.0-or-later

import { EditorHostProvider, registerEditorLanguageUi, type EditorHostAdapter } from "@modelscript/editor";
import ModelScriptEditor from "@modelscript/editor/workbench/ModelScriptEditor";
import {
  didChange,
  didClose,
  didOpen,
  getOpenedDocumentUris,
  verifyAllInLsp,
} from "@modelscript/editor/workbench/util/lsp-bridge";
import { getLsp, startLsp } from "@modelscript/editor/workbench/util/lsp-worker";
import { BaseStyles, ThemeProvider } from "@primer/react";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ANSATZ_PANEL_LOADERS,
  ARTIFACT_PANEL_LOADERS,
  LANGUAGE_SIMULATION_CARDS,
  LANGUAGE_STENCILS,
  LANGUAGE_TOOLBAR_BUTTONS,
} from "virtual:modelscript-language-ui";

registerEditorLanguageUi({
  ansatzPanels: ANSATZ_PANEL_LOADERS,
  artifactPanels: ARTIFACT_PANEL_LOADERS,
  simulationCards: LANGUAGE_SIMULATION_CARDS,
  stencils: LANGUAGE_STENCILS,
  toolbarButtons: LANGUAGE_TOOLBAR_BUTTONS,
});

export interface DocsEditorMountProps {
  code: string;
  dialect: string;
  activeFileName?: string | undefined;
  projectFiles?: Record<string, string> | undefined;
  isDark: boolean;
  initialView?: "split" | "code" | "diagram" | "3d" | "simulation" | "inspector" | undefined;
  lspBasePath?: string | undefined;
  editorKey?: string | number | undefined;
  simulateTriggerCount?: number | undefined;
  onCodeChange?: ((code: string) => void) | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string) => void) | undefined;
  onSelectProjectFile?: ((fileName: string) => void) | undefined;
  onDialectChange?: ((dialect: string) => void) | undefined;
  onActiveViewChange?: ((view: string) => void) | undefined;
  onReady?: (() => void) | undefined;
}

export interface DocsEditorMountHandle {
  update(nextProps: DocsEditorMountProps): void;
  unmount(): void;
}

function resolveLspBasePath(explicit?: string): string {
  if (explicit) return explicit;
  const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
  return `${rawBase}/lsp`;
}

function buildDocsHost(isDark: boolean, lspBasePath: string): EditorHostAdapter {
  return {
    theme: isDark ? "dark" : "light",
    isFeatureEnabled: () => true,
    featureFlags: {},
    capabilities: {
      localSimulation: true,
      cloudSimulation: false,
      aiAssistant: false,
      collaboration: false,
      fmuExport: true,
      cadViewer: true,
    },
    modelingPreferences: {
      fontSize: 13,
      wordWrap: "on",
      minimap: false,
      lineNumbers: "on",
      autoSimulate: false,
    },
    lspBasePath,
    disableRemoteLookups: true,
    notify: () => {},
  };
}

function renderBridgeTree(props: DocsEditorMountProps): React.ReactElement {
  const colorMode: "dark" | "light" = props.isDark ? "dark" : "light";
  const lspBasePath = resolveLspBasePath(props.lspBasePath);
  const host = buildDocsHost(props.isDark, lspBasePath);

  const requestedView = props.initialView ?? "split";
  const isSplitMode = requestedView === "split";
  const mappedInitialView = isSplitMode ? undefined : requestedView;

  return (
    <ThemeProvider colorMode={props.isDark ? "night" : "day"}>
      <BaseStyles
        style={{
          width: "100%",
          height: "100%",
          display: "block",
          backgroundColor: "transparent",
          fontFamily: "var(--ms-font-sans, inherit)",
          color: "var(--ms-text-1, inherit)",
        }}
      >
        <EditorHostProvider host={host}>
          <ModelScriptEditor
            key={props.editorKey ?? "docs-editor"}
            embed={true}
            hideFloatingDock={true}
            initialCode={props.code}
            initialDialect={props.dialect}
            activeFileName={props.activeFileName}
            projectFiles={props.projectFiles}
            isSplit={isSplitMode}
            initialView={mappedInitialView}
            colorMode={colorMode}
            simulateTriggerCount={props.simulateTriggerCount}
            onCodeChange={props.onCodeChange}
            onUpdateProjectFile={props.onUpdateProjectFile}
            onSelectProjectFile={props.onSelectProjectFile}
            onDialectChange={props.onDialectChange}
            onActiveViewChange={props.onActiveViewChange}
            onReady={props.onReady}
          />
        </EditorHostProvider>
      </BaseStyles>
    </ThemeProvider>
  );
}

function syncContainerTheme(container: HTMLElement, isDark: boolean): void {
  const mode = isDark ? "dark" : "light";
  container.setAttribute("data-color-mode", mode);
  container.setAttribute("data-theme", mode);
}

export function mountDocsModelScriptEditor(
  container: HTMLElement,
  initialProps: DocsEditorMountProps,
): DocsEditorMountHandle {
  syncContainerTheme(container, initialProps.isDark);
  const root: Root = createRoot(container);
  root.render(renderBridgeTree(initialProps));

  return {
    update(nextProps: DocsEditorMountProps) {
      syncContainerTheme(container, nextProps.isDark);
      root.render(renderBridgeTree(nextProps));
    },
    unmount() {
      root.unmount();
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Shared LSP helpers for HomePolyglotSandbox (uses the exact same LSP worker)
// ────────────────────────────────────────────────────────────────────────────

export interface SharedLspDiagnostic {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
  data?: unknown;
}

export async function ensureSharedDocsLsp(initialLang = "modelica", lspBasePath?: string) {
  const { setActiveEditorLspHostConfig } = await import("@modelscript/editor");
  setActiveEditorLspHostConfig({
    lspBasePath: resolveLspBasePath(lspBasePath),
    disableRemoteLookups: true,
  });
  return startLsp(initialLang);
}

export function onSharedLspDiagnostics(
  listener: (uri: string, diagnostics: SharedLspDiagnostic[]) => void,
): () => void {
  let active = true;
  let sub: { dispose(): void } | null = null;

  const attach = async () => {
    const conn = getLsp() ?? (await ensureSharedDocsLsp());
    if (!active) return;
    sub = conn.onNotification<{ uri?: string; diagnostics?: SharedLspDiagnostic[] }>(
      "textDocument/publishDiagnostics",
      (params) => {
        if (!active || !params?.uri) return;
        listener(params.uri, Array.isArray(params.diagnostics) ? params.diagnostics : []);
      },
    );
  };
  void attach().catch(() => {});

  return () => {
    active = false;
    sub?.dispose();
  };
}

export async function verifyAllSharedLsp(
  files: Array<{ fileName: string; langSlug: string; code: string }>,
  activeFileName: string,
  lspBasePath?: string,
): Promise<{ report: any; activeUri: string; uriByFileName: Record<string, string> }> {
  const activeEntry = files.find((f) => f.fileName === activeFileName) ?? files[0];
  await ensureSharedDocsLsp(activeEntry?.langSlug ?? "modelica", lspBasePath);

  const openUris = getOpenedDocumentUris();
  const uriByFileName: Record<string, string> = {};
  const allowedCleanNames = new Set(files.map((f) => f.fileName.replace(/^\/+/, "")));

  // Close any stale sandbox URIs no longer in the workspace, or duplicated by an active embed_ URI
  for (const u of openUris) {
    if (!u.startsWith("file:///sandbox/")) continue;
    const clean = u.slice("file:///sandbox/".length);
    const hasEmbedCounterpart = openUris.some((other) => other !== u && other.endsWith(`/${clean}`));
    if (!allowedCleanNames.has(clean) || hasEmbedCounterpart) {
      didClose(u);
    }
  }

  const remainingUris = getOpenedDocumentUris();
  for (const f of files) {
    const clean = f.fileName.replace(/^\/+/, "");
    const matchingUris = remainingUris.filter((u) => u.endsWith(`/${clean}`));
    if (matchingUris.length > 0) {
      uriByFileName[f.fileName] = matchingUris[0]!;
      for (const u of matchingUris) {
        await didChange(u, f.code);
      }
    } else {
      const targetUri = `file:///sandbox/${clean}`;
      uriByFileName[f.fileName] = targetUri;
      await didOpen(targetUri, f.code, f.langSlug);
    }
  }

  const activeUri = uriByFileName[activeFileName] ?? Object.values(uriByFileName)[0] ?? "file:///sandbox/model.mo";
  const report = await verifyAllInLsp({ uri: activeUri });
  return { report, activeUri, uriByFileName };
}

export async function getCodeActionsSharedLsp(
  uri: string,
  range: { start: { line: number; character: number }; end: { line: number; character: number } },
  diagnostics: SharedLspDiagnostic[],
): Promise<any[]> {
  const conn = getLsp() ?? (await ensureSharedDocsLsp());
  const res = await conn.sendRequest<any[] | null>("textDocument/codeAction", {
    textDocument: { uri },
    range,
    context: { diagnostics },
  });
  return Array.isArray(res) ? res : [];
}

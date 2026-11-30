// SPDX-License-Identifier: AGPL-3.0-or-later

import { EditorHostProvider, registerEditorLanguageUi, type EditorHostAdapter } from "@modelscript/editor";
import ModelScriptEditor from "@modelscript/editor/workbench/ModelScriptEditor";
import {
  didChange,
  didClose,
  didOpen,
  getOpenedDocumentText,
  getOpenedDocumentUris,
  verifyAllInLsp,
} from "@modelscript/editor/workbench/util/lsp-bridge";
import {
  getLsp,
  onLspReconnect,
  startLsp,
  type LspConnectionLike,
} from "@modelscript/editor/workbench/util/lsp-worker";
import { BaseStyles, ThemeProvider } from "@primer/react";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ARTIFACT_PANEL_LOADERS,
  EDITOR_PANEL_LOADERS,
  LANGUAGE_SIMULATION_CARDS,
  LANGUAGE_STENCILS,
  LANGUAGE_TOOLBAR_BUTTONS,
} from "virtual:modelscript-language-ui";

registerEditorLanguageUi({
  editorPanels: EDITOR_PANEL_LOADERS,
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
  hideCenterFloatingToolbar?: boolean | undefined;
  showLeftSidebar?: boolean | undefined;
  hideProjectFilesInSidebar?: boolean | undefined;
  defaultTreeWidth?: number | undefined;
  floatingEmbedPanels?: boolean | undefined;
  floatingRightInset?: number | undefined;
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
    isFeatureEnabled: (flag) => flag !== "vr_rotunda" && flag !== "ml_arena",
    featureFlags: { vr_rotunda: false, ml_arena: false },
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
    enableLocalStdlibs: true,
    notify: () => {},
  };
}

class DocsEditorErrorBoundary extends React.Component<
  { resetKey: string; children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { resetKey: string; children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: unknown) {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error ?? "Unexpected workbench error"),
    };
  }

  override componentDidUpdate(prevProps: { resetKey: string }) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: "" });
    }
  }

  override render() {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <div
        role="alert"
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          padding: 24,
          textAlign: "center",
          backgroundColor: "var(--vp-c-bg, transparent)",
          color: "var(--vp-c-text-1, inherit)",
        }}
      >
        <div style={{ fontWeight: 600, fontSize: 14 }}>Workbench view encountered an error</div>
        <div style={{ fontSize: 12, color: "var(--vp-c-text-2, inherit)", maxWidth: 420 }}>{this.state.message}</div>
        <button
          type="button"
          onClick={() => this.setState({ hasError: false, message: "" })}
          style={{
            padding: "5px 12px",
            borderRadius: 6,
            border: "1px solid var(--vp-c-divider, #64748b)",
            background: "var(--ms-brand, #0891b2)",
            color: "#ffffff",
            fontSize: 12,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Retry
        </button>
      </div>
    );
  }
}

const DocsEditorBridge: React.FC<DocsEditorMountProps> = (props) => {
  const colorMode: "dark" | "light" = props.isDark ? "dark" : "light";
  const lspBasePath = resolveLspBasePath(props.lspBasePath);
  const host = React.useMemo(() => buildDocsHost(props.isDark, lspBasePath), [props.isDark, lspBasePath]);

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
          <DocsEditorErrorBoundary resetKey={`${props.editorKey ?? ""}:${props.dialect}:${props.initialView ?? ""}`}>
            <ModelScriptEditor
              key={props.editorKey ?? "docs-editor"}
              embed={true}
              hideFloatingDock={true}
              hideCenterFloatingToolbar={props.hideCenterFloatingToolbar}
              showLeftSidebar={props.showLeftSidebar}
              hideProjectFilesInSidebar={props.hideProjectFilesInSidebar}
              defaultTreeWidth={props.defaultTreeWidth}
              floatingEmbedPanels={props.floatingEmbedPanels}
              floatingRightInset={props.floatingRightInset}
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
          </DocsEditorErrorBoundary>
        </EditorHostProvider>
      </BaseStyles>
    </ThemeProvider>
  );
};

function renderBridgeTree(props: DocsEditorMountProps): React.ReactElement {
  return <DocsEditorBridge {...props} />;
}

function syncContainerTheme(container: HTMLElement, isDark: boolean): void {
  const mode = isDark ? "dark" : "light";
  container.setAttribute("data-color-mode", mode);
  container.setAttribute("data-light-theme", "light");
  container.setAttribute("data-dark-theme", "dark");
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
    enableLocalStdlibs: true,
  });
  return startLsp(initialLang);
}

export function onSharedLspDiagnostics(
  listener: (uri: string, diagnostics: SharedLspDiagnostic[]) => void,
): () => void {
  let active = true;
  let sub: { dispose(): void } | null = null;

  const bindTo = (conn: LspConnectionLike) => {
    sub?.dispose();
    sub = conn.onNotification<{ uri?: string; diagnostics?: SharedLspDiagnostic[] }>(
      "textDocument/publishDiagnostics",
      (params) => {
        if (!active || !params?.uri) return;
        const diags = Array.isArray(params.diagnostics) ? params.diagnostics : [];
        if (diags.length === 0) {
          const openUris = getOpenedDocumentUris();
          const cleanName = params.uri.split("/").pop();
          if (
            cleanName &&
            openUris.length > 0 &&
            !openUris.includes(params.uri) &&
            openUris.some((u) => u !== params.uri && u.endsWith(`/${cleanName}`))
          ) {
            // Ignore trailing empty diagnostics emitted when a superseded duplicate URI is closed
            return;
          }
        }
        listener(params.uri, diags);
      },
    );
  };

  const stopReconnect = onLspReconnect((conn) => {
    if (active) bindTo(conn);
  });

  const attach = async () => {
    const conn = getLsp() ?? (await ensureSharedDocsLsp());
    if (!active) return;
    bindTo(conn);
  };
  void attach().catch(() => {});

  return () => {
    active = false;
    stopReconnect();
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

  // Close any stale sandbox/embed URIs no longer in the workspace, or sandbox URIs duplicated by an active embed_ URI
  for (const u of openUris) {
    if (u.startsWith("file:///sandbox/")) {
      const clean = u.slice("file:///sandbox/".length);
      const hasEmbedCounterpart = openUris.some((other) => other !== u && other.endsWith(`/${clean}`));
      if (!allowedCleanNames.has(clean) || hasEmbedCounterpart) {
        didClose(u);
      }
    } else if (/^file:\/\/\/embed_\d+\//.test(u)) {
      const clean = u.replace(/^file:\/\/\/embed_\d+\//, "");
      if (!allowedCleanNames.has(clean)) {
        didClose(u);
      }
    }
  }
  await Promise.resolve();

  const remainingUris = getOpenedDocumentUris();
  for (const f of files) {
    const clean = f.fileName.replace(/^\/+/, "");
    const matchingUris = remainingUris.filter((u) => u.endsWith(`/${clean}`));
    if (matchingUris.length > 0) {
      const preferred = matchingUris.find((u) => /^file:\/\/\/embed_\d+\//.test(u)) ?? matchingUris[0]!;
      uriByFileName[f.fileName] = preferred;
      for (const u of matchingUris) {
        if (u !== preferred) {
          didClose(u);
        } else if (getOpenedDocumentText(u) !== f.code) {
          await didChange(u, f.code);
        }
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

export async function injectFaultsSharedLsp(
  langSlug: string,
  originalCode: string,
  faultIds: string[],
  lspBasePath?: string,
): Promise<{
  success: boolean;
  code: string;
  applied: Array<{ id: string; title: string; category: string; code?: string; usedCst: boolean }>;
  label: string;
}> {
  const conn = getLsp() ?? (await ensureSharedDocsLsp(langSlug, lspBasePath));
  return conn.sendRequest("modelscript/injectFaults", {
    langSlug,
    originalCode,
    faultIds,
  });
}

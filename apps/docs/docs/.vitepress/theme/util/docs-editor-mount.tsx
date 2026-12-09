// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  EditorHostProvider,
  isDefaultHostFlagEnabled,
  registerEditorLanguageUi,
  setActiveEditorLspHostConfig,
  type EditorHostAdapter,
} from "@modelscript/editor";
import ModelScriptEditor from "@modelscript/editor/workbench/ModelScriptEditor";
import { uint8ArrayToBase64 } from "@modelscript/editor/workbench/util/file-drop-utils";
import {
  didChange,
  didClose,
  didOpen,
  getOpenedDocumentText,
  getOpenedDocumentUris,
  importFmuArchive,
  verifyAllInLsp,
  verifyProjectionParityInLsp,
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
import { isCadVariableBindingsEnabled, isHpcModeEnabled } from "../data/feature-flags";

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
  initialView?:
    "split" | "code" | "diagram" | "3d" | "simulation" | "inspector" | "rlvr" | "slm" | "preview" | undefined;
  hideCenterFloatingToolbar?: boolean | undefined;
  showLeftSidebar?: boolean | undefined;
  onLeftSidebarVisibleChange?: ((visible: boolean) => void) | undefined;
  hideProjectFilesInSidebar?: boolean | undefined;
  defaultTreeWidth?: number | undefined;
  floatingEmbedPanels?: boolean | undefined;
  floatingRightInset?: number | undefined;
  lspBasePath?: string | undefined;
  slmDatasetsUrl?: string | undefined;
  slmWasmUrl?: string | undefined;
  editorKey?: string | number | undefined;
  simulateTriggerCount?: number | undefined;
  revealRange?: { startLine: number; endLine: number; seq: number } | undefined;
  externalCadComponents?: unknown[] | undefined;
  externalVerificationOverlay?: unknown | null | undefined;
  externalGhostPoseSamples?: unknown[] | undefined;
  externalAnimationController?: unknown | null | undefined;
  enableCadDirectEditing?: boolean | undefined;
  onCadPartSelect?: ((partName: string) => void) | undefined;
  onExternalCadGizmoCommit?:
    | ((payload: {
        componentName: string;
        delta: [number, number, number];
        newPosition: [number, number, number];
      }) => void)
    | undefined;
  onCodeChange?: ((code: string) => void) | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string, options?: { select?: boolean }) => void) | undefined;
  onSelectProjectFile?: ((fileName: string) => void) | undefined;
  onDialectChange?: ((dialect: string) => void) | undefined;
  onActiveViewChange?: ((view: string) => void) | undefined;
  onLoadGeneratedSource?: ((source: string, dialect: string, uri?: string) => void) | undefined;
  onModelRegistered?: ((modelId: string) => void) | undefined;
  onReady?: (() => void) | undefined;
}

const LazyRlvrSandboxPanel = React.lazy(() =>
  import("@modelscript/editor/workbench/panels/ModelScriptRlvrSandboxPanel").then((m) => ({
    default: m.ModelScriptRlvrSandboxPanel,
  })),
);

const LazyWebGpuSlmStudioSection = React.lazy(() =>
  import("@modelscript/editor/workbench/panels/WebGpuSlmStudioSection").then((m) => ({
    default: m.WebGpuSlmStudioSection,
  })),
);

const LazyMarkdownReportPanel = React.lazy(() =>
  import("@modelscript/editor/workbench/panels/MarkdownReportPanel").then((m) => ({
    default: m.MarkdownReportPanel,
  })),
);

export interface DocsEditorMountHandle {
  update(nextProps: DocsEditorMountProps): void;
  unmount(): void;
}

function resolveLspBasePath(explicit?: string): string {
  if (explicit) return explicit;
  const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
  if (!rawBase || rawBase === ".") return "/lsp";
  return `${rawBase}/lsp`;
}

function resolveDocsRegistryUrl(explicit?: string): string {
  if (explicit) return explicit.replace(/\/$/, "");
  if (typeof window !== "undefined") {
    const { hostname, origin } = window.location;
    if (hostname === "modelscript.org" || hostname === "www.modelscript.org" || hostname === "docs.modelscript.org") {
      return "https://modelscript.net";
    }
    return origin.replace(/\/$/, "");
  }
  return "https://modelscript.net";
}

function buildDocsHost(isDark: boolean, lspBasePath: string, registryUrl?: string): EditorHostAdapter {
  const resolvedRegistryUrl = resolveDocsRegistryUrl(registryUrl);
  return {
    theme: isDark ? "dark" : "light",
    isFeatureEnabled: (flag) => {
      const keys = Array.isArray(flag) ? flag : [flag];
      return keys.every((k) => {
        if (k === "vr_rotunda" || k === "ml_arena") return false;
        if (k === "cad_variable_bindings") return isCadVariableBindingsEnabled;
        return isDefaultHostFlagEnabled(k);
      });
    },
    featureFlags: {
      vr_rotunda: false,
      ml_arena: false,
      cad_variable_bindings: isCadVariableBindingsEnabled,
    },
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
      wordWrap: "off",
      minimap: false,
      lineNumbers: "on",
      autoSimulate: false,
    },
    lspBasePath,
    registryUrl: resolvedRegistryUrl,
    disableRemoteLookups: false,
    enableLocalStdlibs:
      typeof window !== "undefined" &&
      (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"),
    maxCachedLanguages: 8,
    notify: (message, level = "info") => {
      if (level === "error") {
        console.error(`[ModelScript Docs] ${message}`);
      } else if (level === "warning") {
        console.warn(`[ModelScript Docs] ${message}`);
      } else {
        console.info(`[ModelScript Docs] ${message}`);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("modelscript:editor-notify", { detail: { level, message } }));
      }
    },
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
  const isSpecialOverlayView = requestedView === "rlvr" || requestedView === "slm" || requestedView === "preview";
  const isSplitMode = requestedView === "split";
  const mappedInitialView = isSplitMode || isSpecialOverlayView ? undefined : requestedView;

  // Keep ModelScriptEditor mounted across overlay views ("preview" / "rlvr" / "slm")
  // so switching to a README.md tab or AI studio never tears down Monaco/LSP state or
  // replays the splash loading screen.
  const hasMountedModelEditorRef = React.useRef(!isSpecialOverlayView);
  if (!isSpecialOverlayView) {
    hasMountedModelEditorRef.current = true;
  }

  const lastModelViewPropsRef = React.useRef<{
    code: string;
    dialect: string;
    activeFileName?: string | undefined;
    isSplitMode: boolean;
    mappedInitialView: DocsEditorMountProps["initialView"];
  }>({
    code: props.code,
    dialect: props.dialect,
    activeFileName: props.activeFileName,
    isSplitMode,
    mappedInitialView,
  });

  if (!isSpecialOverlayView) {
    lastModelViewPropsRef.current = {
      code: props.code,
      dialect: props.dialect,
      activeFileName: props.activeFileName,
      isSplitMode,
      mappedInitialView,
    };
  }

  const wasOverlayRef = React.useRef(isSpecialOverlayView);
  React.useEffect(() => {
    if (isSpecialOverlayView) {
      props.onReady?.();
    } else if (wasOverlayRef.current && typeof window !== "undefined") {
      // Trigger layout recalculation for Monaco & diagram canvas after un-hiding.
      const raf = requestAnimationFrame(() => {
        window.dispatchEvent(new Event("resize"));
      });
      wasOverlayRef.current = isSpecialOverlayView;
      return () => cancelAnimationFrame(raf);
    }
    wasOverlayRef.current = isSpecialOverlayView;
    return undefined;
  }, [isSpecialOverlayView, props.onReady]);

  const handleModelActiveViewChange = React.useCallback(
    (nextView: string) => {
      if (isSpecialOverlayView) return;
      props.onActiveViewChange?.(nextView);
    },
    [isSpecialOverlayView, props.onActiveViewChange],
  );

  const modelProps = lastModelViewPropsRef.current;

  const fallbackLoading = (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 13,
        color: "var(--vp-c-text-2, #94a3b8)",
      }}
    >
      Loading WASM module…
    </div>
  );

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
          <DocsEditorErrorBoundary resetKey={`${props.editorKey ?? ""}:${props.dialect}`}>
            <div style={{ position: "relative", width: "100%", height: "100%" }}>
              {hasMountedModelEditorRef.current && (
                <div
                  style={{
                    width: "100%",
                    height: "100%",
                    display: isSpecialOverlayView ? "none" : "block",
                  }}
                >
                  <ModelScriptEditor
                    key={props.editorKey ?? "docs-editor"}
                    embed={true}
                    hideFloatingDock={true}
                    hideCenterFloatingToolbar={props.hideCenterFloatingToolbar}
                    showLeftSidebar={props.showLeftSidebar}
                    onLeftSidebarVisibleChange={props.onLeftSidebarVisibleChange}
                    hideProjectFilesInSidebar={props.hideProjectFilesInSidebar}
                    defaultTreeWidth={props.defaultTreeWidth}
                    floatingEmbedPanels={props.floatingEmbedPanels}
                    floatingRightInset={props.floatingRightInset}
                    initialCode={modelProps.code}
                    initialDialect={modelProps.dialect}
                    activeFileName={modelProps.activeFileName}
                    projectFiles={props.projectFiles}
                    isSplit={modelProps.isSplitMode}
                    initialView={modelProps.mappedInitialView}
                    colorMode={colorMode}
                    simulateTriggerCount={props.simulateTriggerCount}
                    revealRange={props.revealRange}
                    externalCadComponents={
                      props.externalCadComponents as React.ComponentProps<
                        typeof ModelScriptEditor
                      >["externalCadComponents"]
                    }
                    externalVerificationOverlay={
                      props.externalVerificationOverlay as React.ComponentProps<
                        typeof ModelScriptEditor
                      >["externalVerificationOverlay"]
                    }
                    externalGhostPoseSamples={
                      props.externalGhostPoseSamples as React.ComponentProps<
                        typeof ModelScriptEditor
                      >["externalGhostPoseSamples"]
                    }
                    externalAnimationController={
                      props.externalAnimationController as React.ComponentProps<
                        typeof ModelScriptEditor
                      >["externalAnimationController"]
                    }
                    enableCadDirectEditing={props.enableCadDirectEditing ?? false}
                    onCadPartSelect={props.onCadPartSelect}
                    onExternalCadGizmoCommit={props.onExternalCadGizmoCommit}
                    onCodeChange={props.onCodeChange}
                    onUpdateProjectFile={props.onUpdateProjectFile}
                    onSelectProjectFile={props.onSelectProjectFile}
                    onDialectChange={props.onDialectChange}
                    onActiveViewChange={handleModelActiveViewChange}
                    onReady={props.onReady}
                  />
                </div>
              )}
              {requestedView === "rlvr" ? (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    overflowY: "auto",
                    padding: 14,
                    boxSizing: "border-box",
                    backgroundColor: props.isDark ? "#0d1117" : "#ffffff",
                  }}
                  data-testid="docs-rlvr-arena-panel"
                >
                  <React.Suspense fallback={fallbackLoading}>
                    <LazyRlvrSandboxPanel
                      documentUri={props.activeFileName ? `file:///sandbox/${props.activeFileName}` : undefined}
                      activeFileName={props.activeFileName}
                      dialect={props.dialect}
                      sourceCode={props.code}
                      colorMode={colorMode}
                      onLoadSource={props.onLoadGeneratedSource}
                    />
                  </React.Suspense>
                </div>
              ) : requestedView === "slm" ? (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    overflowY: "auto",
                    padding: 14,
                    boxSizing: "border-box",
                    backgroundColor: props.isDark ? "#0d1117" : "#ffffff",
                  }}
                  data-testid="docs-slm-studio-panel"
                >
                  <React.Suspense fallback={fallbackLoading}>
                    <LazyWebGpuSlmStudioSection
                      dialect={props.dialect}
                      sourceCode={props.code}
                      wasmUrl={props.slmWasmUrl}
                      createDpWorker={
                        typeof Worker !== "undefined"
                          ? () => new Worker(new URL("./slm-dp-worker.ts", import.meta.url), { type: "module" })
                          : undefined
                      }
                      staticDatasetsUrl={props.slmDatasetsUrl}
                      embeddedLandingMode={true}
                      hpcModeEnabled={isHpcModeEnabled}
                      colorMode={colorMode}
                      onModelRegistered={props.onModelRegistered}
                      onLoadSource={props.onLoadGeneratedSource}
                    />
                  </React.Suspense>
                </div>
              ) : requestedView === "preview" ? (
                <div
                  style={{ position: "absolute", inset: 0, overflow: "hidden" }}
                  data-testid="docs-markdown-preview-panel"
                >
                  <React.Suspense fallback={fallbackLoading}>
                    <LazyMarkdownReportPanel
                      content={props.code}
                      activeFileName={props.activeFileName}
                      projectFiles={props.projectFiles}
                      colorMode={colorMode}
                    />
                  </React.Suspense>
                </div>
              ) : null}
            </div>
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

function syncDocsHostLspConfig(props: DocsEditorMountProps): void {
  const isLocalHost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
  setActiveEditorLspHostConfig({
    lspBasePath: resolveLspBasePath(props.lspBasePath),
    registryUrl: resolveDocsRegistryUrl(),
    disableRemoteLookups: false,
    enableLocalStdlibs: isLocalHost,
    maxCachedLanguages: 8,
  });
}

export function mountDocsModelScriptEditor(
  container: HTMLElement,
  initialProps: DocsEditorMountProps,
): DocsEditorMountHandle {
  let isUnmounted = false;
  syncContainerTheme(container, initialProps.isDark);
  syncDocsHostLspConfig(initialProps);
  const root: Root = createRoot(container);
  root.render(renderBridgeTree(initialProps));

  return {
    update(nextProps: DocsEditorMountProps) {
      if (isUnmounted || !container.isConnected) return;
      syncContainerTheme(container, nextProps.isDark);
      syncDocsHostLspConfig(nextProps);
      root.render(renderBridgeTree(nextProps));
    },
    unmount() {
      if (isUnmounted) return;
      isUnmounted = true;
      try {
        root.unmount();
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "NotFoundError")) {
          throw err;
        }
      }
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

export { importFmuArchive, uint8ArrayToBase64 };

export async function ensureSharedDocsLsp(initialLang = "modelica", lspBasePath?: string, registryUrl?: string) {
  const { setActiveEditorLspHostConfig } = await import("@modelscript/editor");
  const isLocalHost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
  setActiveEditorLspHostConfig({
    lspBasePath: resolveLspBasePath(lspBasePath),
    registryUrl: resolveDocsRegistryUrl(registryUrl),
    disableRemoteLookups: false,
    enableLocalStdlibs: isLocalHost,
    maxCachedLanguages: 8,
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
  void attach().catch((err) => {
    console.warn("[docs-editor] Failed to attach shared LSP diagnostics listener:", err);
  });

  return () => {
    active = false;
    stopReconnect();
    sub?.dispose();
  };
}

let sandboxSyncQueue: Promise<unknown> = Promise.resolve();

function enqueueSandboxSync<T>(task: () => Promise<T>): Promise<T> {
  const run = sandboxSyncQueue.then(task, task);
  sandboxSyncQueue = run.catch(() => {});
  return run;
}

function extractSandboxRelativePath(uri: string): string | null {
  if (uri.startsWith("file:///sandbox/")) {
    return uri.slice("file:///sandbox/".length);
  }
  const embedMatch = /^file:\/\/\/embed_\d+\/(.+)$/.exec(uri);
  return embedMatch?.[1] ?? null;
}

export async function syncSandboxFilesToSharedLsp(
  files: Array<{ fileName: string; langSlug: string; code: string }>,
  activeFileName: string,
  lspBasePath?: string,
): Promise<{
  activeUri: string;
  uriByFileName: Record<string, string>;
  wasColdStart: boolean;
}> {
  return enqueueSandboxSync(async () => {
    const activeEntry = files.find((f) => f.fileName === activeFileName) ?? files[0];
    const wasColdStart = !getLsp();
    await ensureSharedDocsLsp(activeEntry?.langSlug ?? "modelica", lspBasePath);

    const openUris = getOpenedDocumentUris();
    const uriByFileName: Record<string, string> = {};
    const isMarkdownEntry = (f: { fileName: string; langSlug: string }) =>
      f.langSlug === "markdown" || /\.(md|markdown)$/i.test(f.fileName);
    const activeLang = activeEntry?.langSlug ?? "";
    const isLazyCrossLangCompanion = (f: { fileName: string; langSlug: string }) =>
      f.fileName !== activeFileName &&
      Boolean(activeLang) &&
      f.langSlug !== activeLang &&
      !(activeLang === "pscad" && f.langSlug === "fortran");
    const nonMarkdownFiles = files.filter((f) => !isMarkdownEntry(f) && !isLazyCrossLangCompanion(f));
    const allowedCleanNames = new Set(nonMarkdownFiles.map((f) => f.fileName.replace(/^\/+/, "")));

    // Close any stale sandbox/embed URIs no longer in the workspace, or sandbox URIs duplicated by an active embed_ URI
    for (const u of openUris) {
      if (u.startsWith("file:///sandbox/")) {
        const clean = u.slice("file:///sandbox/".length);
        const hasEmbedCounterpart = openUris.some(
          (other) =>
            other !== u && /^file:\/\/\/embed_\d+\//.test(other) && extractSandboxRelativePath(other) === clean,
        );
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

    if (nonMarkdownFiles.length === 0) {
      return { activeUri: "", uriByFileName, wasColdStart };
    }

    const remainingUris = getOpenedDocumentUris();
    const syncOps: Array<Promise<void>> = [];
    for (const f of nonMarkdownFiles) {
      const clean = f.fileName.replace(/^\/+/, "");
      const matchingUris = remainingUris.filter((u) => extractSandboxRelativePath(u) === clean);
      if (matchingUris.length > 0) {
        const preferred = matchingUris.find((u) => /^file:\/\/\/embed_\d+\//.test(u)) ?? matchingUris[0]!;
        uriByFileName[f.fileName] = preferred;
        for (const u of matchingUris) {
          if (u !== preferred) {
            didClose(u);
          } else if (getOpenedDocumentText(u) !== f.code) {
            syncOps.push(didChange(u, f.code));
          }
        }
      } else {
        const targetUri = `file:///sandbox/${clean}`;
        uriByFileName[f.fileName] = targetUri;
        syncOps.push(didOpen(targetUri, f.code, f.langSlug));
      }
    }
    if (syncOps.length > 0) {
      await Promise.all(syncOps);
    }

    const activeUri = uriByFileName[activeFileName] ?? Object.values(uriByFileName)[0] ?? "";
    return { activeUri, uriByFileName, wasColdStart };
  });
}

export async function verifyAllSharedLsp(
  files: Array<{ fileName: string; langSlug: string; code: string }>,
  activeFileName: string,
  lspBasePath?: string,
  verifyOptions?: { mode?: "fast" | "full" },
): Promise<{
  report: any;
  activeUri: string;
  uriByFileName: Record<string, string>;
  verifyDurationMs: number;
  wasColdStart: boolean;
}> {
  const { activeUri, uriByFileName, wasColdStart } = await syncSandboxFilesToSharedLsp(
    files,
    activeFileName,
    lspBasePath,
  );
  if (!activeUri) {
    return {
      report: {
        summary: { overallPassed: true, passedStages: 0, totalStages: 0, skippedStages: 0 },
        stages: {},
      },
      activeUri: "",
      uriByFileName,
      verifyDurationMs: 0.1,
      wasColdStart,
    };
  }
  const mode = verifyOptions?.mode ?? "full";
  const rpcStart = typeof performance !== "undefined" ? performance.now() : Date.now();
  const report = await verifyAllInLsp({
    uri: activeUri,
    options: mode === "fast" ? { all: false } : { all: true },
  });
  const rpcEnd = typeof performance !== "undefined" ? performance.now() : Date.now();
  const verifyDurationMs = Math.max(0.1, Math.round((rpcEnd - rpcStart) * 10) / 10);
  return { report, activeUri, uriByFileName, verifyDurationMs, wasColdStart };
}

export async function verifyProjectionParitySharedLsp(
  files: Array<{ fileName: string; langSlug: string; code: string }>,
  activeFileName: string,
  options?: {
    lspBasePath?: string;
    scope?: "full" | "plant";
    stopTime?: number;
    interval?: number;
    tolerance?: number;
    customModelicaSource?: string;
    customModelName?: string;
    onProgress?: (progress: {
      stage: string;
      stageIndex: number;
      totalStages: number;
      label: string;
      detail?: string;
      percent: number;
      elapsedMs: number;
    }) => void;
  },
): Promise<any> {
  options?.onProgress?.({
    stage: "sync",
    stageIndex: 1,
    totalStages: 7,
    label: "Syncing workspace & starting LSP worker",
    detail: activeFileName,
    percent: 4,
    elapsedMs: 0,
  });
  const { activeUri } = await syncSandboxFilesToSharedLsp(files, activeFileName, options?.lspBasePath);
  return verifyProjectionParityInLsp({
    uri: activeUri,
    scope: options?.scope ?? "plant",
    stopTime: options?.stopTime ?? 2.0,
    interval: options?.interval ?? 0.02,
    tolerance: options?.tolerance ?? 0.15,
    customModelicaSource: options?.customModelicaSource,
    customModelName: options?.customModelName,
    onProgress: options?.onProgress,
  });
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

// ────────────────────────────────────────────────────────────────────────────
// Local Trained SLM Registry & In-Browser WASM Chat Runner
// ────────────────────────────────────────────────────────────────────────────

import type { LocalModelIndexEntry } from "@modelscript/editor/internal/local-ai-runtime";
export type { LocalModelIndexEntry };

let cachedSlmWasmPromise: Promise<import("@modelscript/webgpu-slm").SlmWasmHandle> | null = null;

async function getSharedSlmWasm(wasmUrl?: string) {
  if (!cachedSlmWasmPromise) {
    const { loadSlmWasm } = await import("@modelscript/webgpu-slm");
    cachedSlmWasmPromise = loadSlmWasm(wasmUrl).catch((err) => {
      cachedSlmWasmPromise = null;
      throw err;
    });
  }
  return cachedSlmWasmPromise;
}

export async function listLocalTrainedModels(): Promise<LocalModelIndexEntry[]> {
  const { listLocalGgufModels, listLocalModelIndexSync } =
    await import("@modelscript/editor/internal/local-ai-runtime");
  const opfsModels = await listLocalGgufModels();
  const byId = new Map<string, LocalModelIndexEntry>();
  for (const entry of listLocalModelIndexSync()) {
    byId.set(entry.modelId, entry);
  }
  for (const rec of opfsModels) {
    byId.set(rec.modelId, {
      modelId: rec.modelId,
      modelName: rec.modelName,
      quantFormat: rec.quantFormat,
      ollamaModelfile: rec.ollamaModelfile,
      createdAtIso: rec.createdAtIso,
      recipeId: rec.recipeId,
      version: rec.version,
      baseName: rec.baseName,
      stage: rec.stage,
      dialect: rec.dialect,
      meanReward: rec.meanReward,
      byteLength: rec.byteLength ?? rec.ggufBytes.byteLength,
    });
  }
  return Array.from(byId.values()).sort((a, b) =>
    String(b.createdAtIso ?? "").localeCompare(String(a.createdAtIso ?? "")),
  );
}

export async function deleteLocalTrainedModel(modelId: string): Promise<boolean> {
  const { removeLocalGgufModel } = await import("@modelscript/editor/internal/local-ai-runtime");
  return removeLocalGgufModel(modelId);
}

export async function runLocalTrainedModelChat(params: {
  modelId: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  wasmUrl?: string | undefined;
  temperature?: number | undefined;
  maxTokens?: number | undefined;
  bestOfN?: number | undefined;
  dialect?: string | undefined;
}): Promise<{
  content: string;
  backend: string;
  latencyMs: number;
  modelId: string;
  modelName: string;
  reward?: number | undefined;
  passedGates?: number | undefined;
  candidatesEvaluated?: number | undefined;
}> {
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const [
    { ensureSharedWllamaEngine, getLastLocalAiError },
    { createModelScriptRlvrVerifier, createWllamaOrWasmChatEngine },
  ] = await Promise.all([import("@modelscript/editor/internal/local-ai-runtime"), import("@modelscript/webgpu-slm")]);

  const wasm = await getSharedSlmWasm(params.wasmUrl);
  const wrapped = await ensureSharedWllamaEngine(params.modelId, async (rec) => {
    const engine = await createWllamaOrWasmChatEngine({
      ggufBytes: rec.ggufBytes,
      wasm,
      modelName: rec.modelName,
      preferWllama: false,
    });
    return engine;
  });

  if (!wrapped) {
    throw new Error(
      getLastLocalAiError() ||
        `Trained model '${params.modelId}' weights were not found in OPFS/memory. Re-export the model in Train SLM.`,
    );
  }

  const nCandidates = Math.max(1, Math.min(8, Math.floor(params.bestOfN ?? 1)));
  const dialect = params.dialect ?? "modelica";
  const verifier = nCandidates > 1 ? createModelScriptRlvrVerifier({ dialect }) : null;
  const userPrompt = params.messages.filter((m) => m.role === "user").pop()?.content ?? "";

  let bestContent = "";
  let bestReward = -1;
  let bestGates = 0;

  for (let i = 0; i < nCandidates; i++) {
    const temp =
      nCandidates > 1 ? Math.min(1.1, (params.temperature ?? 0.65) + i * 0.08) : (params.temperature ?? 0.65);
    const res = await wrapped.engine.chat.completions.create({
      messages: params.messages,
      temperature: temp,
      max_tokens: params.maxTokens ?? 48,
    });
    const raw = String(res?.choices?.[0]?.message?.content ?? "").trim() || "(empty completion)";
    if (!verifier) {
      bestContent = raw;
      break;
    }
    const fenced = /```[a-zA-Z0-9_-]*\n([\s\S]*?)```/.exec(raw);
    const codeCandidate = (fenced ? fenced[1] : raw)?.trim() ?? raw;
    const verdict = await verifier(userPrompt, codeCandidate, {
      envId: `${dialect}-chat-rerank`,
      version: "1.0.0",
      seed: 100 + i,
    });
    if (verdict.reward > bestReward || bestContent.length === 0) {
      bestReward = verdict.reward;
      bestGates = verdict.passedGates;
      bestContent = raw;
    }
  }

  const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  return {
    content: bestContent || "(empty completion)",
    backend: nCandidates > 1 ? `wasm-nano · best-of-${nCandidates}` : "wasm-nano",
    latencyMs: Math.max(1, Math.round((endedAt - startedAt) * 10) / 10),
    modelId: wrapped.modelId,
    modelName: wrapped.modelName,
    ...(verifier ? { reward: bestReward, passedGates: bestGates, candidatesEvaluated: nCandidates } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Physical AI 6-DOF Arm Demo Helpers (lazy-loaded with docs-editor chunk)
// ────────────────────────────────────────────────────────────────────────────

function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException("Operation aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException("Operation aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function updateArm6DofKeepOutPos(
  mjcfXml: string,
  pos: readonly [number, number, number],
): Promise<string> {
  const { updateArm6DofKeepOutPosInMjcf } = await import("@modelscript/simulate");
  return updateArm6DofKeepOutPosInMjcf(mjcfXml, pos).text;
}

export async function disposeArm6DofWorker(): Promise<void> {
  const { disposeMujocoWorker } = await import("@modelscript/cad-viewer");
  disposeMujocoWorker();
}

export async function getArm6DofDemoAssets() {
  const sim = await import("@modelscript/simulate");
  return {
    mjcfXml: sim.ARM6DOF_MJCF_XML,
    pickPlaceMjcfXml: sim.ARM6DOF_PICK_PLACE_MJCF_XML,
    pickPlaceSpaceAnchor: sim.ARM6DOF_PICK_PLACE_SPACE_ANCHOR,
    actuatorModelica: sim.ARM6DOF_ACTUATOR_MODELICA,
    safetySysml: sim.ARM6DOF_SAFETY_SYSML,
    jointNames: sim.ARM6DOF_JOINT_NAMES,
    goalPos: sim.ARM6DOF_GOAL_POS,
    minClearanceM: sim.ARM6DOF_MIN_CLEARANCE_M,
  };
}

export async function parseArm6DofFileOverrides(files: {
  mjcfXml?: string;
  actuatorModelica?: string;
  safetySysml?: string;
}) {
  const { parseArm6DofOverridesFromFiles } = await import("@modelscript/simulate");
  return parseArm6DofOverridesFromFiles(files);
}

export async function encodeArm6DofBinaryOnnx(
  onnx: import("@modelscript/simulate").OnnxGraphExport,
): Promise<Uint8Array> {
  const { encodeBinaryOnnxModelProto } = await import("@modelscript/simulate");
  return encodeBinaryOnnxModelProto(onnx);
}

export async function createArm6DofAnimationController() {
  const { AnimationController } = await import("@modelscript/cad-viewer/animation-controller");
  return new AnimationController();
}

export async function buildArm6DofRolloutOverlay(
  rollout: import("@modelscript/simulate").MujocoRolloutResult,
  spaceAnchor?: import("@modelscript/simulate").SpaceAnchorManifest,
) {
  const { toMujocoVerification3DOverlay } = await import("@modelscript/cad-viewer");
  return toMujocoVerification3DOverlay(rollout, spaceAnchor);
}

export async function buildArm6DofPoseComponents(
  q: readonly number[],
  opts?: {
    violation?: boolean;
    goalReached?: boolean;
    goalPos?: readonly [number, number, number];
    keepOutMin?: readonly [number, number, number];
    keepOutMax?: readonly [number, number, number];
    preset?: "reach_avoid" | "pick_place";
    ghostJointAngles?: readonly number[];
    pokeArrow?: { bodyName: string; force: readonly [number, number, number] };
    bodyPoses?: readonly import("@modelscript/simulate").MujocoBodyPose[];
  },
) {
  const { buildArm6DofCadComponents } = await import("@modelscript/cad-viewer");
  return (
    buildArm6DofCadComponents as (
      qArg: readonly number[],
      oArg?: typeof opts,
    ) => ReturnType<typeof buildArm6DofCadComponents>
  )(q, opts);
}

export async function runArm6DofMujocoTrain(
  options: {
    mujocoWasmUrl?: string;
    seed?: number;
    iterations?: number;
    mjcfXml?: string;
    goalPos?: readonly [number, number, number];
    keepOutMin?: readonly [number, number, number];
    keepOutMax?: readonly [number, number, number];
    thresholds?: Partial<import("@modelscript/simulate").Arm6DofContractThresholds>;
    signal?: AbortSignal;
    onStatus?: (status: import("@modelscript/cad-viewer").MujocoWasmLoadStatus) => void;
  },
  onProgress?: (metric: import("@modelscript/simulate").PolicyTrainStepMetric) => void,
) {
  const { signal, onStatus, ...trainOptions } = options;
  const { trainMujocoPolicyAsync } = await import("@modelscript/cad-viewer");
  return withAbortSignal(
    trainMujocoPolicyAsync(
      {
        ...trainOptions,
        onStatus: onStatus
          ? (status) => {
              if (!signal?.aborted) onStatus(status);
            }
          : undefined,
      },
      onProgress
        ? (metric) => {
            if (!signal?.aborted) onProgress(metric);
          }
        : undefined,
    ),
    signal,
  );
}

export async function runArm6DofMujocoVerify(options: {
  reluLayers: import("@modelscript/formal").DenseReluLayer[];
  enableFault?: boolean;
  enableCbfShield?: boolean;
  mjcfXml?: string;
  goalPos?: readonly [number, number, number];
  keepOutMin?: readonly [number, number, number];
  keepOutMax?: readonly [number, number, number];
  thresholds?: Partial<import("@modelscript/simulate").Arm6DofContractThresholds>;
  mujocoWasmUrl?: string;
  signal?: AbortSignal;
  onStatus?: (status: import("@modelscript/cad-viewer").MujocoWasmLoadStatus) => void;
}) {
  const { signal, onStatus, ...verifyOptions } = options;
  const { verifyMujocoPolicyAsync } = await import("@modelscript/cad-viewer");
  return withAbortSignal(
    verifyMujocoPolicyAsync({
      ...verifyOptions,
      onStatus: onStatus
        ? (status) => {
            if (!signal?.aborted) onStatus(status);
          }
        : undefined,
    }),
    signal,
  );
}

export async function runArm6DofSingleRollout(options: {
  mjcfXml?: string;
  spaceAnchor?: import("@modelscript/simulate").SpaceAnchorManifest;
  policySpec?: import("@modelscript/cad-viewer").MujocoArm6DofPolicySpec;
  mujocoWasmUrl?: string;
  durationSec?: number;
  signal?: AbortSignal;
  onStatus?: (status: import("@modelscript/cad-viewer").MujocoWasmLoadStatus) => void;
}) {
  const [{ runMujocoRolloutAsync }, { ARM6DOF_MJCF_XML, ARM6DOF_SPACE_ANCHOR }] = await Promise.all([
    import("@modelscript/cad-viewer"),
    import("@modelscript/simulate"),
  ]);
  const bundle = await withAbortSignal(
    runMujocoRolloutAsync(
      {
        mjcfXml: options.mjcfXml ?? ARM6DOF_MJCF_XML,
        spaceAnchor: options.spaceAnchor ?? ARM6DOF_SPACE_ANCHOR,
        durationSec: options.durationSec ?? 1.4,
        dt: 0.01,
        substeps: 2,
      },
      undefined,
      options.mujocoWasmUrl,
      options.onStatus
        ? (status) => {
            if (!options.signal?.aborted) options.onStatus?.(status);
          }
        : undefined,
      options.policySpec ?? { mode: "untrained" },
    ),
    options.signal,
  );
  return bundle;
}

export async function runArm6DofPokeWrench(options: {
  mjcfXml?: string;
  spaceAnchor?: import("@modelscript/simulate").SpaceAnchorManifest;
  policySpec?: import("@modelscript/cad-viewer").MujocoArm6DofPolicySpec;
  mujocoWasmUrl?: string;
  forkTimeSec?: number;
  bodyName?: string;
  force?: [number, number, number];
  wrenchDurationSec?: number;
  durationSec?: number;
  signal?: AbortSignal;
  onStatus?: (status: import("@modelscript/cad-viewer").MujocoWasmLoadStatus) => void;
}) {
  const [{ pokeArm6DofWrenchAsync }, { ARM6DOF_MJCF_XML, ARM6DOF_SPACE_ANCHOR }] = await Promise.all([
    import("@modelscript/cad-viewer"),
    import("@modelscript/simulate"),
  ]);
  return withAbortSignal(
    pokeArm6DofWrenchAsync({
      config: {
        mjcfXml: options.mjcfXml ?? ARM6DOF_MJCF_XML,
        spaceAnchor: options.spaceAnchor ?? ARM6DOF_SPACE_ANCHOR,
        durationSec: options.durationSec ?? 1.4,
        dt: 0.01,
        substeps: 2,
      },
      policySpec: options.policySpec ?? { mode: "untrained" },
      forkTimeSec: options.forkTimeSec ?? 0.35,
      bodyName: options.bodyName ?? "forearm",
      force: options.force ?? [0, -25, 10],
      wrenchDurationSec: options.wrenchDurationSec ?? 0.25,
      mujocoWasmUrl: options.mujocoWasmUrl,
      onStatus: options.onStatus
        ? (status) => {
            if (!options.signal?.aborted) options.onStatus?.(status);
          }
        : undefined,
    }),
    options.signal,
  );
}

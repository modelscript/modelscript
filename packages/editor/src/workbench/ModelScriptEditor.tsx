// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ComponentPropertyData } from "@modelscript/diagram";
import type { DiagramData } from "@modelscript/diagram/protocol";
import { parseXmlSync } from "@modelscript/dsl/xml";
import { detectPolyglotLanguage } from "@modelscript/lsp/utils/polyglot-detector.js";
import {
  CodeIcon,
  PlayIcon,
  PulseIcon,
  StackIcon,
  SyncIcon,
  TableIcon,
  WorkflowIcon,
  type Icon,
} from "@primer/octicons-react";
import { SegmentedControl } from "@primer/react";
import type { editor } from "monaco-editor";
import { type DataUrl } from "parse-data-url";
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEditorTheme as useSiteTheme } from "../host";
import type { CodeEditorHandle } from "./Code";
import {
  EDITOR_LANGUAGES,
  getDefaultLanguageView,
  getLanguageExtension,
  getLanguageInfo,
  resolveCompanionFileLanguage,
} from "./constants";
import type { DiagramEditorHandle } from "./Diagram";
import "./modelscript-editor.css";
import { decodeDataUrl } from "./util/data-url";
import {
  extractModelicaDroppableClass,
  isBinaryFmuFile,
  MAX_FMU_DROP_BYTES,
  MAX_TEXT_DROP_BYTES,
  uint8ArrayToBase64,
} from "./util/file-drop-utils";
import { getTranslations, uiLanguages } from "./util/i18n";
import { EditorI18nProvider } from "./util/i18n-context";
import {
  didChange,
  didClose,
  didOpen,
  drillDownDiagram,
  getCadFeatureTree,
  getCadParameters,
  getComponentProperties,
  getDiagramData,
  getPrimaryClassName,
  importFmuArchive,
  parseCode,
  setPreferredLspLanguageId,
  updateLspSettings,
} from "./util/lsp-bridge";
import { startLsp } from "./util/lsp-worker";

import type { Verification3DOverlayPayload } from "@modelscript/cad";
import type { CadComponent, CadParameterItem, CadPartOverride } from "@modelscript/cad-viewer";
import type { AnimationController } from "@modelscript/cad-viewer/animation-controller";
import type { GizmoCommitPayload } from "@modelscript/cad-viewer/cad-viewer-helpers";
import {
  applyScadOperationOverrides,
  EMPTY_SCAD_FEATURE_OVERRIDES,
  type CadFeatureNode,
  type ScadFeatureOverrides,
} from "@modelscript/cad-viewer/scad-feature-tree";
import type { ApiHypergraphOverride, LinearConstraintSpec } from "@modelscript/cad-viewer/zonotope-workbench-state";
import type { GhostPoseSample } from "@modelscript/simulate";
import {
  useEditorHost,
  useEditorModelingPreferences,
  useEditorFeatureFlag as useFeatureFlag,
  useEditorToast as useToast,
} from "../host";
import {
  useEditorDiagnostics,
  useEditorDiagramEdits,
  useEditorEngine,
  useEditorToolbarActions,
  useEditorZonotopeState,
} from "./hooks";
import { LiveSimulationContext } from "./LiveSimulationContext";
import { COLLAPSED_DIAGNOSTICS_HEIGHT, EditorDiagnosticsPanel } from "./panels/EditorDiagnosticsPanel";
import {
  detectDefaultTourSteps,
  EditorFeatureTour,
  resolveVisibleTourSteps,
  type EditorTourStep,
} from "./panels/EditorFeatureTour";
import { EditorFloatingDock } from "./panels/EditorFloatingDock";
import { EditorLeftSidebar } from "./panels/EditorLeftSidebar";
import { EditorModals } from "./panels/EditorModals";
import { EditorResizeHandle } from "./panels/EditorResizeHandle";
import { EditorVisualizerPane } from "./panels/EditorVisualizerPane";
import type { TrainingStudioContextInfo } from "./panels/ModelScriptLifecycleStudioSections";
import { ReadmeFloatingBubble } from "./panels/ReadmeFloatingBubble";
import { EditorView as View } from "./panels/types";
import { DiagramReadOnlyContext } from "./panels/visualizer/DiagramCanvasOverlays";
import { ZonotopeGeneratorRibbon } from "./panels/ZonotopeGeneratorRibbon";
import ParameterSliderRibbon, { type ParameterRibbonItem } from "./ParameterSliderRibbon";
import { PreviousSimulationResultContext } from "./SimulationResultContext";
import { formatMonacoMarkers, type EditorToolHost } from "./util/editor-tool-bridge";
import { shouldFallbackEmptyVisualToCode } from "./util/empty-view-fallback";

const EditorAiPanel = React.lazy(() => import("./panels/EditorAiPanel").then((m) => ({ default: m.EditorAiPanel })));
const CodeEditor = React.lazy(() => import("./Code"));
const WorkspaceSymbolModal = React.lazy(() =>
  import("./panels/WorkspaceSymbolModal").then((m) => ({ default: m.WorkspaceSymbolModal })),
);

let nextEmbedEditorId = 1;

export interface ModelScriptEditorProps {
  dataUrl?: DataUrl | null | undefined;
  initialCode?: string | undefined;
  embed?: boolean | undefined;
  readOnly?: boolean | undefined;
  initialDialect?: string | undefined;
  initialLanguage?: string | undefined;
  initialView?: string | undefined;
  isSplit?: boolean | undefined;
  splitOrientation?: "columns" | "rows" | undefined;
  canSplit?: boolean | undefined;
  onViewChange?:
    ((view: "diagram" | "simulation" | "3d" | "inspector" | "studio" | "code" | "split") => void) | undefined;
  onToggleSplit?: (() => void) | undefined;
  isVrMode?: boolean | undefined;
  onVrModeChange?: ((enabled: boolean) => void) | undefined;
  /** Optional explicit color mode overriding EditorHostContext fallback so navbar, sidebar, 3D viewport, and Monaco stay 100% theme-synced. */
  colorMode?: "dark" | "light" | undefined;
  initialVisualizerSubview?: "diagram" | "simulation" | "3d" | "inspector" | "studio" | undefined;
  initialSimulationVariables?: string[] | undefined;
  initialStartTime?: number | undefined;
  initialStopTime?: number | undefined;
  initialDiagramType?: string | undefined;
  diagramType?: string | undefined;
  onDiagramTypeChange?: ((diagramType: string) => void) | undefined;
  /** Modelica: class to select initially (otherwise the file's primary class). */
  initialClassName?: string | undefined;
  initialAnchor?:
    | {
        elementId?: string | undefined;
        kind?: string | undefined;
        line?: number | undefined;
        column?: number | undefined;
      }
    | undefined;
  showParameterRibbon?: boolean | undefined;
  showLeftSidebar?: boolean | undefined;
  onLeftSidebarVisibleChange?: ((visible: boolean) => void) | undefined;
  hideProjectFilesInSidebar?: boolean | undefined;
  defaultTreeWidth?: number | undefined;
  floatingEmbedPanels?: boolean | undefined;
  floatingRightInset?: number | undefined;
  hideFloatingDock?: boolean | undefined;
  hideCenterFloatingToolbar?: boolean | undefined;
  /** When true, the floating left sidebar starts at top: 12px (full height) instead of below a full-width top navbar. */
  sidebarFullHeight?: boolean | undefined;
  /** Fires whenever the left sidebar visibility or width changes so a host topbar can align seamlessly. */
  onSidebarLayoutChange?: ((layout: { visible: boolean; width: number }) => void) | undefined;
  defaultRibbonExpanded?: boolean | undefined;
  simulateTriggerCount?: number | undefined;
  revealRange?: { startLine: number; endLine: number; seq: number } | undefined;
  externalParams?: Record<string, string | number | boolean> | undefined;
  onCodeChange?: ((code: string) => void) | undefined;
  onClassLoaded?:
    | ((code: string, className: string, dialect: string, files?: Record<string, string>, activeFile?: string) => void)
    | undefined;
  onDialectChange?: ((dialect: string) => void) | undefined;
  onAnchorClick?: ((anchor: { elementId: string; kind: "component" }) => void) | undefined;
  onSimulationStatus?: ((status: string, data?: unknown, error?: string | null) => void) | undefined;
  onActiveViewChange?:
    ((view: "diagram" | "simulation" | "3d" | "inspector" | "studio" | "code" | "split") => void) | undefined;
  onParametersChange?: ((params: Record<string, number>) => void) | undefined;
  onSave?: ((code: string) => void) | undefined;
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string, options?: { select?: boolean }) => void) | undefined;
  onSelectProjectFile?: ((fileName: string) => void) | undefined;
  onAddProjectFile?: ((fileName: string) => void) | undefined;
  onOpenNewModelModal?: (() => void) | undefined;
  isLoadingModel?: boolean | undefined;
  onRemoveProjectFile?: ((fileName: string) => void) | undefined;
  onRenameProjectFile?: ((oldName: string, newName: string) => void) | undefined;
  onMoveProjectFile?: ((fileName: string, targetDir: string) => void) | undefined;
  dirtyFiles?: string[] | Set<string> | undefined;
  simulationResetKey?: number | undefined;
  /** Optional sync group identifier to synchronize 3D CAD OrbitControls cameras across side-by-side ModelScriptEditor panes. */
  cameraSyncGroup?: string | undefined;
  defaultShowHypergraphOverlay?: boolean | undefined;
  showHypergraphOverlay?: boolean | undefined;
  onShowHypergraphOverlayChange?: ((show: boolean) => void) | undefined;
  isAiOpen?: boolean | undefined;
  onAiOpenChange?: ((open: boolean) => void) | undefined;
  trainingStudioContext?: TrainingStudioContextInfo | undefined;
  onZonotopeOverridesChange?:
    ((overrides: ApiHypergraphOverride[], constraints: LinearConstraintSpec[]) => void) | undefined;
  tourSteps?: EditorTourStep[] | undefined;
  onStartTour?: (() => void) | undefined;
  /** Fires once the workbench has finished initial LSP setup and loadingProgress reaches 100. */
  onReady?: (() => void) | undefined;
  /** Optional package registry diagram SVG URL to display when no live AST/CST diagram nodes exist. */
  registryDiagramUrl?: string | null | undefined;
  /** Optional package registry class metadata shown alongside the fallback diagram preview. */
  registryClassMeta?:
    | {
        libraryName: string;
        version: string;
        className: string;
      }
    | undefined;
  externalCadComponents?: CadComponent[] | undefined;
  externalVerificationOverlay?: Verification3DOverlayPayload | null | undefined;
  externalGhostPoseSamples?: GhostPoseSample[] | undefined;
  externalAnimationController?: AnimationController | null | undefined;
  enableCadDirectEditing?: boolean | undefined;
  onCadPartSelect?: ((partName: string) => void) | undefined;
  onExternalCadGizmoCommit?: ((payload: GizmoCommitPayload) => void) | undefined;
}

const isSplit = (v: View) => v === View.SPLIT_COLUMNS || v === View.SPLIT_ROWS;

const LAYOUT_STORAGE_KEY = "modelscript.layout.v1";

interface PersistedLayoutPrefs {
  treeWidth?: number;
  propertiesWidth?: number;
  diagnosticsPanelHeight?: number;
}

function readLayoutPrefs(): PersistedLayoutPrefs {
  if (typeof window === "undefined" || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as PersistedLayoutPrefs) : {};
  } catch {
    return {};
  }
}

function clampPanelWidths(
  rawTreeWidth: number,
  rawPropertiesWidth: number,
  viewportWidth: number,
): { treeWidth: number; propertiesWidth: number } {
  let treeW = Math.max(200, Math.min(600, Number.isFinite(rawTreeWidth) ? rawTreeWidth : 300));
  let propsW = Math.max(180, Math.min(600, Number.isFinite(rawPropertiesWidth) ? rawPropertiesWidth : 300));
  if (viewportWidth >= 768) {
    const maxCombined = Math.max(380, viewportWidth - 320);
    if (treeW + propsW > maxCombined) {
      const excess = treeW + propsW - maxCombined;
      const treeSlack = Math.max(0, treeW - 200);
      const propsSlack = Math.max(0, propsW - 180);
      const totalSlack = treeSlack + propsSlack;
      if (totalSlack > 0) {
        const treeReduce = Math.min(treeSlack, Math.round((excess * treeSlack) / totalSlack));
        treeW -= treeReduce;
        propsW -= Math.min(propsSlack, excess - treeReduce);
      }
      if (treeW + propsW > maxCombined) {
        treeW = Math.max(200, Math.min(treeW, maxCombined - propsW));
        propsW = Math.max(180, Math.min(propsW, maxCombined - treeW));
      }
    }
  }
  return { treeWidth: treeW, propertiesWidth: propsW };
}

const SCROLL_LOCK_CLASS = "ms-editor-lock-scroll";
const SCROLL_LOCK_STYLE_ID = "ms-editor-scroll-lock";
let activeScrollLockCount = 0;

function writeLayoutPrefs(patch: Partial<PersistedLayoutPrefs>): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    const current = readLayoutPrefs();
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ ...current, ...patch }));
  } catch {
    // ignore storage errors
  }
}

const DRAFT_STORAGE_PREFIX = "modelscript.draft.v1:";
const MAX_DRAFT_BYTES = 512 * 1024;
const DRAFT_AUTOSAVE_DEBOUNCE_MS = 1000;

interface PersistedEditorDraft {
  code: string;
  baselineHash?: string | undefined;
  dialect?: string | undefined;
  updatedAt: number;
}

function getDraftByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).byteLength;
  }
  return value.length * 2;
}

function computeDraftFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function buildEditorDraftKey(scope: {
  path?: string | undefined;
  dialect?: string | undefined;
  activeFileName?: string | undefined;
  initialClassName?: string | undefined;
  registryClassMeta?: { libraryName: string; version: string; className: string } | undefined;
}): string {
  const rawPath =
    scope.path ??
    (typeof window !== "undefined" && window.location
      ? `${window.location.pathname}${window.location.search || ""}`
      : "default");
  const sanitizedPath = rawPath.replace(/([?&])embed_token=[^&]*&?/g, "$1").replace(/[?&]$/, "");
  const modelScope = scope.registryClassMeta
    ? `${scope.registryClassMeta.libraryName}@${scope.registryClassMeta.version}:${scope.registryClassMeta.className}`
    : scope.initialClassName || scope.activeFileName || "default";
  const dialectScope = scope.dialect || "modelica";
  return `${DRAFT_STORAGE_PREFIX}${sanitizedPath}:${dialectScope}:${modelScope}`;
}

function readEditorDraft(key: string): PersistedEditorDraft | null {
  if (typeof window === "undefined" || !window.localStorage || !key) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw || getDraftByteLength(raw) > MAX_DRAFT_BYTES) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as PersistedEditorDraft).code === "string"
    ) {
      const draft = parsed as PersistedEditorDraft;
      if (getDraftByteLength(draft.code) > MAX_DRAFT_BYTES) return null;
      return draft;
    }
    return null;
  } catch {
    return null;
  }
}

function writeEditorDraft(key: string, draft: PersistedEditorDraft): boolean {
  if (typeof window === "undefined" || !window.localStorage || !key) return false;
  if (getDraftByteLength(draft.code) > MAX_DRAFT_BYTES) {
    return false;
  }
  try {
    const serialized = JSON.stringify(draft);
    if (getDraftByteLength(serialized) > MAX_DRAFT_BYTES) {
      return false;
    }
    window.localStorage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

function clearEditorDraft(key: string): void {
  if (typeof window === "undefined" || !window.localStorage || !key) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

interface WorkbenchPaneErrorBoundaryProps {
  panelName: string;
  resetKey?: string | undefined;
  fallbackStyle?: React.CSSProperties | undefined;
  children: React.ReactNode;
}

interface WorkbenchPaneErrorBoundaryState {
  hasError: boolean;
  message: string;
  retryCount: number;
}

/**
 * Isolates runtime failures inside individual workbench panes (Code, Visualizer/Simulation,
 * Sidebar, Diagnostics) with a Retry action so one crashing pane never takes down the editor.
 */
class WorkbenchPaneErrorBoundary extends React.Component<
  WorkbenchPaneErrorBoundaryProps,
  WorkbenchPaneErrorBoundaryState
> {
  constructor(props: WorkbenchPaneErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: "", retryCount: 0 };
  }

  static getDerivedStateFromError(error: unknown): Partial<WorkbenchPaneErrorBoundaryState> {
    const message = error instanceof Error ? error.message : String(error ?? "Unexpected rendering error");
    return { hasError: true, message };
  }

  override componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error("[WorkbenchPaneErrorBoundary]", this.props.panelName, error, errorInfo?.componentStack);
    if (typeof window === "undefined") return;
    try {
      window.dispatchEvent(
        new CustomEvent("modelscript:client-error", {
          detail: {
            source: `workbench-pane:${this.props.panelName}`,
            message: error.message || String(error ?? "Unexpected rendering error"),
            stack: error.stack || errorInfo.componentStack || undefined,
          },
        }),
      );
    } catch {
      // Ignore CustomEvent dispatch errors in restricted environments
    }
  }

  override componentDidUpdate(prevProps: WorkbenchPaneErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: "" });
    }
  }

  private handleRetry = (): void => {
    this.setState((prev) => ({ hasError: false, message: "", retryCount: prev.retryCount + 1 }));
  };

  override render(): React.ReactNode {
    if (!this.state.hasError) {
      return <React.Fragment key={this.state.retryCount}>{this.props.children}</React.Fragment>;
    }
    return (
      <div
        role="alert"
        style={{
          flex: 1,
          minHeight: 80,
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          padding: 16,
          textAlign: "center",
          backgroundColor: "var(--ms-bg, var(--color-canvas-default, #ffffff))",
          color: "var(--ms-text-1, var(--color-fg-default, inherit))",
          border: "1px solid var(--ms-border, rgba(15, 23, 42, 0.12))",
          borderRadius: 10,
          boxSizing: "border-box",
          ...this.props.fallbackStyle,
        }}
      >
        <div style={{ fontWeight: 600, fontSize: 13, color: "var(--ms-danger-fg, var(--ms-status-fail-fg, #e11d48))" }}>
          {this.props.panelName} failed to render
        </div>
        <div
          style={{
            maxWidth: "min(420px, 100%)",
            boxSizing: "border-box",
            fontSize: 12,
            fontFamily: "var(--ms-font-mono, monospace)",
            padding: "6px 10px",
            borderRadius: 6,
            backgroundColor: "var(--ms-danger-bg, var(--ms-status-fail-bg, rgba(225, 29, 72, 0.08)))",
            border: "1px solid var(--ms-danger-border, var(--ms-status-fail-border, rgba(225, 29, 72, 0.28)))",
            color: "var(--ms-text-2, var(--color-fg-muted, inherit))",
            overflowWrap: "anywhere",
            wordBreak: "break-word",
          }}
        >
          {this.state.message}
        </div>
        <button
          type="button"
          onClick={this.handleRetry}
          style={{
            appearance: "none",
            fontSize: 12,
            fontWeight: 600,
            padding: "5px 12px",
            borderRadius: 6,
            cursor: "pointer",
            backgroundColor: "var(--ms-brand, #0e7490)",
            color: "var(--ms-brand-contrast, #ffffff)",
            border: "none",
          }}
        >
          Retry
        </button>
      </div>
    );
  }
}

export default function ModelScriptEditor(props: ModelScriptEditorProps) {
  const toast = useToast();
  const { preferences: modelingPrefs } = useEditorModelingPreferences();
  const onReadyRef = useRef(props.onReady);
  onReadyRef.current = props.onReady;
  const [isLspReady, setIsLspReady] = useState(false);
  const [isWorkspaceSymbolOpen, setIsWorkspaceSymbolOpen] = useState(false);
  const [readmeRightInset, setReadmeRightInset] = useState(0);
  const [activeTourSteps, setActiveTourSteps] = useState<EditorTourStep[] | null>(null);
  const handleStartTour = useCallback(() => {
    if (props.onStartTour) {
      props.onStartTour();
      return;
    }
    const candidates = props.tourSteps ?? detectDefaultTourSteps(Boolean(props.embed));
    const visible = resolveVisibleTourSteps(candidates);
    if (visible.length > 0) {
      setActiveTourSteps(visible);
    }
  }, [props.onStartTour, props.tourSteps, props.embed]);
  const resolvedInitialDialect = props.initialDialect ?? props.initialLanguage;
  const initialLangInfo = getLanguageInfo(resolvedInitialDialect);
  const [dialect, setDialectState] = useState<string>(initialLangInfo.id);
  const prevInitialDialectRef = useRef(props.initialDialect);
  if (props.initialDialect && props.initialDialect !== prevInitialDialectRef.current) {
    prevInitialDialectRef.current = props.initialDialect;
    const nextInfo = getLanguageInfo(props.initialDialect);
    if (dialect !== nextInfo.id) {
      setDialectState(nextInfo.id);
    }
  }
  setPreferredLspLanguageId(dialect);
  const [diagramType, setDiagramTypeState] = useState<string>(() => {
    const requested = props.diagramType ?? props.initialDiagramType;
    if (requested) {
      const match = initialLangInfo.diagramTypes?.find((dt) => dt.id.toLowerCase() === requested.toLowerCase());
      if (match) return match.id;
      return requested;
    }
    return initialLangInfo.diagramTypes?.[0]?.id ?? "diagram";
  });

  const setDiagramType = useCallback(
    (next: string) => {
      setDiagramTypeState(next);
      props.onDiagramTypeChange?.(next);
    },
    [props.onDiagramTypeChange],
  );

  useEffect(() => {
    const activeDiagramTypes = getLanguageInfo(dialect).diagramTypes;
    const requested = props.diagramType ?? props.initialDiagramType;
    if (requested) {
      const match = activeDiagramTypes?.find((dt) => dt.id.toLowerCase() === requested.toLowerCase());
      setDiagramTypeState(match ? match.id : requested);
      return;
    }
    if (
      activeDiagramTypes &&
      activeDiagramTypes.length > 0 &&
      !activeDiagramTypes.some((dt) => dt.id === diagramType)
    ) {
      setDiagramTypeState(activeDiagramTypes[0]!.id);
    } else if ((!activeDiagramTypes || activeDiagramTypes.length === 0) && diagramType !== "diagram") {
      setDiagramTypeState("diagram");
    }
  }, [props.diagramType, props.initialDiagramType, dialect, diagramType]);
  const [sidecarContent, setSidecarContent] = useState<string | undefined>(undefined);
  const sidecarContentRef = useRef<string | undefined>(undefined);
  sidecarContentRef.current = sidecarContent;
  const sidecarHistoryRef = useRef<{
    undo: Array<{ prev: string | undefined; next: string | undefined; hadTextEdit: boolean }>;
    redo: Array<{ prev: string | undefined; next: string | undefined; hadTextEdit: boolean }>;
  }>({ undo: [], redo: [] });
  const instanceDocPrefix = useMemo(
    () => (props.embed ? `file:///embed_${nextEmbedEditorId++}_document` : "file:///document"),
    [props.embed],
  );
  const embedRootPrefix = useMemo(
    () => (props.embed ? `file:///embed_${nextEmbedEditorId++}` : "file://"),
    [props.embed],
  );
  const documentUri = useMemo(() => {
    if (props.activeFileName) {
      const cleanName = props.activeFileName.replace(/^\/+/, "");
      return `${embedRootPrefix}/${cleanName}`;
    }
    return `${instanceDocPrefix}.${getLanguageExtension(dialect)}`;
  }, [embedRootPrefix, instanceDocPrefix, dialect, props.activeFileName]);
  const documentUriRef = useRef(documentUri);
  documentUriRef.current = documentUri;
  const prevDocumentUriRef = useRef(documentUri);
  useEffect(() => {
    const prevUri = prevDocumentUriRef.current;
    if (prevUri !== documentUri) {
      prevDocumentUriRef.current = documentUri;
      const files = projectFilesRef.current;
      const prevRelName = prevUri.startsWith(`${embedRootPrefix}/`) ? prevUri.slice(embedRootPrefix.length + 1) : null;
      if (!prevRelName || !files || !(prevRelName in files)) {
        didClose(prevUri);
      }
      lastSyncedCodeRef.current = null;
    }
  }, [documentUri, embedRootPrefix]);
  const activeFileNameRef = useRef(props.activeFileName);
  activeFileNameRef.current = props.activeFileName;
  const projectFilesRef = useRef(props.projectFiles);
  projectFilesRef.current = props.projectFiles;
  const onUpdateProjectFileRef = useRef(props.onUpdateProjectFile);
  onUpdateProjectFileRef.current = props.onUpdateProjectFile;

  const persistSidecarToProjectFiles = useCallback((nextContent: string | undefined) => {
    const activeName = activeFileNameRef.current;
    const updater = onUpdateProjectFileRef.current;
    if (!activeName || !updater) return;
    const primaryKey = `${activeName}.layout`;
    const dotIdx = activeName.lastIndexOf(".");
    const legacyKey = dotIdx > 0 ? `${activeName.slice(0, dotIdx)}.layout` : undefined;
    const files = projectFilesRef.current;
    const targetKey =
      files && primaryKey in files ? primaryKey : files && legacyKey && legacyKey in files ? legacyKey : primaryKey;
    updater(targetKey, nextContent ?? "{}");
  }, []);

  useEffect(() => {
    sidecarHistoryRef.current = { undo: [], redo: [] };
    const activeName = activeFileNameRef.current;
    const files = projectFilesRef.current;
    let initialSidecar: string | undefined = undefined;
    if (files && activeName) {
      const primaryKey = `${activeName}.layout`;
      const dotIdx = activeName.lastIndexOf(".");
      const legacyKey = dotIdx > 0 ? `${activeName.slice(0, dotIdx)}.layout` : undefined;
      initialSidecar = files[primaryKey] ?? (legacyKey ? files[legacyKey] : undefined);
    }
    setSidecarContent(initialSidecar);
  }, [documentUri]);

  const syncedProjectFilesRef = useRef<Map<string, { uri: string; text: string }>>(new Map());
  useEffect(() => {
    const files = props.projectFiles;
    const synced = syncedProjectFilesRef.current;

    if (!files) {
      for (const [key, entry] of synced.entries()) {
        didClose(entry.uri);
        synced.delete(key);
      }
      return;
    }

    // Wait until the LSP worker is initialized before syncing companion files, and stagger
    // initial companion didOpen notifications so the active file gets priority for WASM parser
    // loading, validation, and diagram rendering.
    if (!isLspReady) {
      return;
    }

    const inferLang = (fileName: string): string => resolveCompanionFileLanguage(fileName, dialect);
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let cancelled = false;

    const activeText = (props.activeFileName ? files[props.activeFileName] : undefined) ?? props.initialCode ?? "";
    const referencedBasenames = new Set<string>();
    const extRefRe = /<(?:sourcefile|file|library)\b[^>]*(?:path|src|name)="([^"]+)"/gi;
    let extRefMatch: RegExpExecArray | null;
    while ((extRefMatch = extRefRe.exec(activeText)) !== null) {
      const base = extRefMatch[1]?.split(/[\\/]/).pop()?.toLowerCase();
      if (base) referencedBasenames.add(base);
    }
    const hasThreadDirectives = /@thread:|@port_map:|@mesh_source:/i.test(activeText);

    const toOpenImmediate: Array<{ fileName: string; uri: string; text: string; lang: string }> = [];
    const toOpenSameLang: Array<{ fileName: string; uri: string; text: string; lang: string }> = [];
    const toOpenCrossLang: Array<{ fileName: string; uri: string; text: string; lang: string }> = [];

    for (const [fileName, text] of Object.entries(files)) {
      const cleanLower = fileName.trim().toLowerCase();
      if (
        fileName === props.activeFileName ||
        cleanLower.endsWith(".md") ||
        cleanLower.endsWith(".markdown") ||
        cleanLower.endsWith(".layout") ||
        cleanLower.endsWith(".fmu") ||
        cleanLower === "package.order" ||
        cleanLower.endsWith("/package.order") ||
        cleanLower.endsWith(".mos") ||
        (dialect !== "sysml2" && (cleanLower.endsWith(".sysml") || cleanLower.endsWith(".kerml")))
      ) {
        synced.delete(fileName);
        continue;
      }
      const cleanName = fileName.replace(/^\/+/, "");
      const uri = `${embedRootPrefix}/${cleanName}`;
      const prev = synced.get(fileName);
      if (!prev || prev.uri !== uri) {
        const lang = inferLang(fileName);
        const baseName = fileName.split(/[\\/]/).pop()?.toLowerCase() ?? "";
        if (lang !== dialect && !referencedBasenames.has(baseName)) {
          synced.delete(fileName);
          continue;
        }
        if (prev) didClose(prev.uri);
        const item = { fileName, uri, text, lang };
        const isDirectCompanion =
          referencedBasenames.has(baseName) ||
          (hasThreadDirectives &&
            (cleanLower.endsWith(".sysml") || cleanLower.endsWith(".threads") || /@thread:/i.test(text)));
        if (isDirectCompanion) {
          toOpenImmediate.push(item);
        } else if (lang === dialect) {
          toOpenSameLang.push(item);
        } else {
          toOpenCrossLang.push(item);
        }
      } else if (prev.text !== text) {
        void didChange(uri, text);
        synced.set(fileName, { uri, text });
      }
    }

    for (const [fileName, entry] of synced.entries()) {
      if (!(fileName in files) && fileName !== props.activeFileName) {
        didClose(entry.uri);
        synced.delete(fileName);
      }
    }

    const flushBatch = (items: typeof toOpenSameLang) => {
      if (cancelled) return;
      for (const item of items) {
        if (cancelled) return;
        void didOpen(item.uri, item.text, item.lang);
        synced.set(item.fileName, { uri: item.uri, text: item.text });
      }
    };

    if (toOpenImmediate.length > 0) {
      flushBatch(toOpenImmediate);
    }
    if (toOpenSameLang.length > 0) {
      timers.push(setTimeout(() => flushBatch(toOpenSameLang), 250));
    }
    if (toOpenCrossLang.length > 0) {
      // Cross-language companions (e.g. .sysml/.raw alongside .pscx) can pull large lazy LSP
      // clusters; stagger them after the active file's parser, validation, and diagram settle.
      timers.push(setTimeout(() => flushBatch(toOpenCrossLang), 650));
    }

    return () => {
      cancelled = true;
      for (const t of timers) {
        clearTimeout(t);
      }
    };
  }, [props.projectFiles, props.activeFileName, embedRootPrefix, dialect, isLspReady]);

  useEffect(() => {
    return () => {
      for (const entry of syncedProjectFilesRef.current.values()) {
        didClose(entry.uri);
      }
      syncedProjectFilesRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!props.embed) return;
    const uriOnMount = documentUriRef.current;
    return () => {
      didClose(uriOnMount);
    };
  }, [props.embed]);

  const [isShareDialogOpen, setShareDialogOpen] = useState(false);
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const [isAddLibraryOpen, setIsAddLibraryOpen] = useState(false);
  const [addLibraryViewMode, setAddLibraryViewMode] = useState<"components" | "libraries" | "import">("components");
  const addLibraryButtonRef = useRef<HTMLButtonElement>(null);
  const [isOpenFileDialogOpen, setIsOpenFileDialogOpen] = useState(false);
  const openFileButtonRef = useRef<HTMLButtonElement>(null);
  const [isFlattenDialogOpen, setFlattenDialogOpen] = useState(false);
  const [flattenedCode, setFlattenedCode] = useState("");
  const [isCloudModalOpen, setIsCloudModalOpen] = useState(false);
  const [internalAiOpen, setInternalAiOpen] = useState(false);
  const isAiOpen = props.isAiOpen ?? internalAiOpen;
  const setIsAiOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(isAiOpen) : next;
      if (props.isAiOpen === undefined) {
        setInternalAiOpen(resolved);
      }
      props.onAiOpenChange?.(resolved);
    },
    [isAiOpen, props.isAiOpen, props.onAiOpenChange],
  );
  const [aiInitialPrompt, setAiInitialPrompt] = useState<string | undefined>(undefined);
  const [internalShowHypergraphOverlay, setInternalShowHypergraphOverlay] = useState<boolean>(() =>
    Boolean(props.showHypergraphOverlay ?? props.defaultShowHypergraphOverlay),
  );
  const showHypergraphOverlay = props.showHypergraphOverlay ?? internalShowHypergraphOverlay;
  const setShowHypergraphOverlay = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(showHypergraphOverlay) : next;
      if (props.showHypergraphOverlay === undefined) {
        setInternalShowHypergraphOverlay(resolved);
      }
      props.onShowHypergraphOverlayChange?.(resolved);
    },
    [showHypergraphOverlay, props.showHypergraphOverlay, props.onShowHypergraphOverlayChange],
  );
  const prevDefaultShowHypergraphOverlayRef = useRef<boolean>(Boolean(props.defaultShowHypergraphOverlay));
  useEffect(() => {
    const nextDefault = Boolean(props.defaultShowHypergraphOverlay);
    if (nextDefault && !prevDefaultShowHypergraphOverlayRef.current) {
      setShowHypergraphOverlay(true);
    }
    prevDefaultShowHypergraphOverlayRef.current = nextDefault;
  }, [props.defaultShowHypergraphOverlay, setShowHypergraphOverlay]);

  const {
    computeDial,
    setComputeDial,
    xrayTokenHeat,
    setXRayTokenHeat,
    zonotopeState,
    setZonotopeState,
    hypergraphRecord,
    setHypergraphRecord,
    worstCaseXiByGroupId,
    setWorstCaseXiByGroupId,
    zonotopeViolatingSymbols,
    setZonotopeViolatingSymbols,
    isStudioActive,
    setIsStudioActive,
    requestedInspectorSubtab,
    setRequestedInspectorSubtab,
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
    handleUpdateZonotopeBudgets,
    handleChangeCadToleranceFraction,
    handleClearPendingOverrides,
  } = useEditorZonotopeState({
    initialStudioActive: props.initialView === "studio" || props.initialVisualizerSubview === "studio",
    setShowHypergraphOverlay,
    onZonotopeOverridesChange: props.onZonotopeOverridesChange,
  });
  const hasModelScriptAi = useFeatureFlag(["modelscript_ai", "editor_ai"]);
  const codeEditorRef = useRef<CodeEditorHandle>(null);
  const [decodedContent] = decodeDataUrl(props.dataUrl ?? null);
  const baseContent = props.initialCode ?? decodedContent ?? initialLangInfo.defaultCode;
  const draftScopeKey = useMemo(
    () =>
      buildEditorDraftKey({
        dialect,
        activeFileName: props.activeFileName,
        initialClassName: props.initialClassName,
        registryClassMeta: props.registryClassMeta,
      }),
    [dialect, props.activeFileName, props.initialClassName, props.registryClassMeta],
  );
  const draftScopeKeyRef = useRef(draftScopeKey);
  draftScopeKeyRef.current = draftScopeKey;
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoredDraftRef = useRef<string | null>(null);
  const [loadedCodeOverride, setLoadedCodeOverride] = useState<string | null>(() => {
    if (props.embed || props.readOnly) return null;
    const draft = readEditorDraft(draftScopeKey);
    if (!draft || !draft.code || draft.code === baseContent) return null;
    if (draft.baselineHash && draft.baselineHash !== computeDraftFingerprint(baseContent)) {
      return null;
    }
    restoredDraftRef.current = draft.code;
    return draft.code;
  });
  const content = loadedCodeOverride ?? baseContent;
  const [editor, setEditor] = useState<editor.ICodeEditor | null>(null);

  const defaultLangView = getDefaultLanguageView(initialLangInfo);
  const hasExplicitSingleView =
    props.initialView === "code-only" ||
    props.initialView === "code" ||
    props.initialView === "diagram-only" ||
    props.initialView === "diagram" ||
    props.initialView === "cad-only" ||
    props.initialView === "cad" ||
    props.initialView === "3d" ||
    props.initialView === "plot-only" ||
    props.initialView === "plot" ||
    props.initialView === "simulation" ||
    props.initialView === "inspector" ||
    props.initialView === "studio";

  const isSplitInit =
    props.isSplit !== undefined
      ? Boolean(props.isSplit)
      : props.initialView === "split" || props.initialView === "split-columns" || props.initialView === "split-rows"
        ? true
        : hasExplicitSingleView
          ? false
          : defaultLangView.isSplit;

  const resolvedInitialSubview =
    props.initialVisualizerSubview ??
    (props.initialView === "cad-only" || props.initialView === "cad" || props.initialView === "3d"
      ? "3d"
      : props.initialView === "plot-only" || props.initialView === "plot" || props.initialView === "simulation"
        ? "simulation"
        : props.initialView === "studio"
          ? "studio"
          : props.initialView === "inspector"
            ? "inspector"
            : props.initialView === "diagram-only" || props.initialView === "diagram"
              ? "diagram"
              : defaultLangView.view);

  const initialIsCad = resolvedInitialSubview === "3d";
  const initialIsPlot = resolvedInitialSubview === "simulation";
  const initialIsInspector = resolvedInitialSubview === "inspector" || resolvedInitialSubview === "studio";
  const initialViewMode =
    props.initialView === "code-only" ||
    props.initialView === "code" ||
    (!props.initialView && props.isSplit === undefined && defaultLangView.view === "code")
      ? View.CODE
      : isSplitInit
        ? props.initialView === "split-rows"
          ? View.SPLIT_ROWS
          : View.SPLIT_COLUMNS
        : View.DIAGRAM;

  const [view, setView] = useState<View>(initialViewMode);
  const [vrQuickEditOpen, setVrQuickEditOpen] = useState(false);
  const isCodePaneVisible =
    (!props.isVrMode && (view === View.CODE || isSplit(view))) || (Boolean(props.isVrMode) && vrQuickEditOpen);
  const [hasMountedCodeEditor, setHasMountedCodeEditor] = useState<boolean>(() => isCodePaneVisible);
  useEffect(() => {
    if (isCodePaneVisible) {
      setHasMountedCodeEditor(true);
    }
  }, [isCodePaneVisible]);
  const [showResultsView, setShowResultsView] = useState(initialIsPlot);
  const [showCadView, setShowCadView] = useState(initialIsCad);
  const [caeTreePortalEl, setCaeTreePortalEl] = useState<HTMLDivElement | null>(null);
  const [showAnalysisView, setShowAnalysisView] = useState(initialIsInspector);
  const currentScopeKey = `${dialect}\0${documentUri}`;
  const currentScopeKeyRef = useRef(currentScopeKey);
  currentScopeKeyRef.current = currentScopeKey;
  const autoFallbackDoneScopeRef = useRef<string | null>(null);
  const userExplicitViewScopeRef = useRef<string | null>(null);
  const cadLoadingSeenScopeRef = useRef<string | null>(null);
  const prevInitialViewScopeRef = useRef<{ scope: string; initialView: string | undefined }>({
    scope: currentScopeKey,
    initialView: props.initialView,
  });
  const currentActiveViewRef = useRef<string>("diagram");
  useEffect(() => {
    if (!props.isVrMode || (view !== View.CODE && !isSplit(view))) {
      setVrQuickEditOpen(false);
    }
  }, [props.isVrMode, view]);
  useEffect(() => {
    if (props.isVrMode && vrQuickEditOpen) {
      const raf = requestAnimationFrame(() => {
        editorRef.current?.layout?.();
        editorRef.current?.focus?.();
      });
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [props.isVrMode, vrQuickEditOpen]);
  const [lastLoadedContent, setLastLoadedContent] = useState<string>(baseContent);
  const editorRef = useRef(editor);
  const lastLoadedContentRef = useRef(lastLoadedContent);
  editorRef.current = editor;
  lastLoadedContentRef.current = lastLoadedContent;
  const lastSyncedCodeRef = useRef<string | null>(null);
  const loadingClassRef = useRef<string | null>(null);
  const [isDirtyDialogOpen, setDirtyDialogOpen] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<string | null>(props.initialAnchor?.elementId ?? null);
  const [selectedComponent, setSelectedComponent] = useState<string | null>(props.initialAnchor?.elementId ?? null);
  const [selectedComponentProperties, setSelectedComponentProperties] = useState<ComponentPropertyData | null>(null);
  const selectedComponentRef = useRef<string | null>(selectedComponent);
  selectedComponentRef.current = selectedComponent;
  const selectedComponentPropertiesRef = useRef<ComponentPropertyData | null>(selectedComponentProperties);
  selectedComponentPropertiesRef.current = selectedComponentProperties;
  const [isPropertiesLoading, setIsPropertiesLoading] = useState(false);
  const [diagramData, setDiagramData] = useState<(DiagramData & { isLoading?: boolean }) | null>(null);
  const [selectedTreeClassName, setSelectedTreeClassName] = useState<string | null>(() =>
    dialect === "modelica" || !dialect ? (props.initialClassName ?? null) : null,
  );
  const [selectedModelIndex, setSelectedModelIndex] = useState(0);
  const [documentModels, setDocumentModels] = useState<{ name: string; kind: string }[]>([]);
  const [drillDownPath, setDrillDownPath] = useState<string[]>([]);
  const [psseDiagramOptions, setPsseDiagramOptions] = useState<{
    focusBus?: number | undefined;
    kHops?: number | undefined;
    layoutMode?: "auto" | "geographic" | undefined;
  }>({});
  const isSpatialEditPending = useRef(false);
  const lastDiagramEditTimeRef = useRef(0);
  const diagramDataRef = useRef<(DiagramData & { isLoading?: boolean }) | null>(null);
  diagramDataRef.current = diagramData;
  const lastDiagramTargetKeyRef = useRef<string>("");
  const lastDiagramRequestSigRef = useRef<string>("");
  const diagramEditorRef = useRef<DiagramEditorHandle>(null);
  const [loadingProgress, setLoadingProgress] = useState(15);
  const [loadingMessage, setLoadingMessage] = useState("Initializing modeling & simulation engine…");
  const waitingForInitialDiagramRef = useRef(false);
  const initialReadyFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const showCadViewRef = useRef(showCadView);
  showCadViewRef.current = showCadView;
  const showResultsViewRef = useRef(showResultsView);
  showResultsViewRef.current = showResultsView;
  const showAnalysisViewRef = useRef(showAnalysisView);
  showAnalysisViewRef.current = showAnalysisView;
  const finishInitialLoading = useCallback(() => {
    waitingForInitialDiagramRef.current = false;
    if (initialReadyFallbackTimerRef.current) {
      clearTimeout(initialReadyFallbackTimerRef.current);
      initialReadyFallbackTimerRef.current = null;
    }
    setLoadingProgress(100);
    setLoadingMessage("Ready");
    onReadyRef.current?.();
    setTimeout(() => {
      diagramEditorRef.current?.zoomToFit();
    }, 80);
  }, []);
  const [lspError, setLspError] = useState<string | null>(null);
  const [lspRetryCount, setLspRetryCount] = useState(0);
  const contentRef = useRef(content);
  contentRef.current = content;
  const dialectRef = useRef(dialect);
  dialectRef.current = dialect;
  const [isDiagramLoading, setIsDiagramLoading] = useState(false);
  const [treeVisible, setTreeVisible] = useState(
    () => props.showLeftSidebar ?? (!props.embed && (typeof window === "undefined" || window.innerWidth >= 768)),
  );
  useEffect(() => {
    if (props.showLeftSidebar !== undefined) {
      setTreeVisible(props.showLeftSidebar);
    }
  }, [props.showLeftSidebar]);
  const onLeftSidebarVisibleChangeRef = useRef(props.onLeftSidebarVisibleChange);
  onLeftSidebarVisibleChangeRef.current = props.onLeftSidebarVisibleChange;
  const onSidebarLayoutChangeRef = useRef(props.onSidebarLayoutChange);
  onSidebarLayoutChangeRef.current = props.onSidebarLayoutChange;
  const treeWidthRef = useRef(300);
  const setTreeVisibleAndNotify = useCallback((next: React.SetStateAction<boolean>) => {
    setTreeVisible((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      if (resolved !== prev) {
        queueMicrotask(() => {
          onLeftSidebarVisibleChangeRef.current?.(resolved);
          onSidebarLayoutChangeRef.current?.({ visible: resolved, width: treeWidthRef.current });
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("msnet:sidebar-changed", { detail: { open: resolved } }));
          }
        });
      }
      return resolved;
    });
  }, []);
  const [windowWidth, setWindowWidth] = useState(typeof window !== "undefined" ? window.innerWidth : 1200);
  const [windowHeight, setWindowHeight] = useState(typeof window !== "undefined" ? window.innerHeight : 800);
  const windowWidthRef = useRef(windowWidth);
  const windowHeightRef = useRef(windowHeight);
  windowWidthRef.current = windowWidth;
  windowHeightRef.current = windowHeight;
  const DEFAULT_SPLIT_RATIO = 0.62;
  const [splitRatio, setSplitRatio] = useState(DEFAULT_SPLIT_RATIO);
  const [contextVersion, setContextVersion] = useState(0);
  const {
    isRunningOnDemandLints,
    isDiagnosticsExpanded,
    diagnosticsPanelHeight,
    setDiagnosticsPanelHeight,
    handleDiagnosticsChange,
    activeOnDemandMarkers,
    mergedEditorDiagnostics,
    handleClearOnDemandLints,
    handleRunOnDemandLints,
    projectDiagnostics,
    fileDiagnosticCounts,
    handleToggleDiagnostics,
  } = useEditorDiagnostics({
    documentUri,
    documentUriRef,
    editor,
    content,
    dialect,
    projectFiles: props.projectFiles,
    embedRootPrefix,
    toast,
  });

  useEffect(() => {
    const handleToggle = () => {
      setTreeVisibleAndNotify((v) => !v);
    };
    window.addEventListener("msnet:toggle-sidebar", handleToggle);
    return () => window.removeEventListener("msnet:toggle-sidebar", handleToggle);
  }, [setTreeVisibleAndNotify]);

  const applyViewMode = useCallback(
    (targetView: string, splitOverride?: boolean) => {
      const activeSplit = splitOverride !== undefined ? splitOverride : Boolean(props.isSplit);
      const splitMode =
        props.splitOrientation === "rows" ||
        (props.splitOrientation !== "columns" && windowWidthRef.current < 960 && windowHeightRef.current >= 560)
          ? View.SPLIT_ROWS
          : View.SPLIT_COLUMNS;

      if (targetView === "code-only" || targetView === "code") {
        setView(View.CODE);
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(false);
      } else if (targetView === "diagram-only" || targetView === "diagram") {
        setView(activeSplit ? splitMode : View.DIAGRAM);
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(false);
      } else if (targetView === "cad-only" || targetView === "cad" || targetView === "3d") {
        setView(activeSplit ? splitMode : View.DIAGRAM);
        setShowCadView(true);
        setShowResultsView(false);
        setShowAnalysisView(false);
      } else if (targetView === "plot-only" || targetView === "plot" || targetView === "simulation") {
        setView(activeSplit ? splitMode : View.DIAGRAM);
        setShowCadView(false);
        setShowResultsView(true);
        setShowAnalysisView(false);
      } else if (targetView === "studio") {
        setView(activeSplit ? splitMode : View.DIAGRAM);
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(true);
        setRequestedInspectorSubtab("studio");
      } else if (targetView === "inspector") {
        setView(activeSplit ? splitMode : View.DIAGRAM);
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(true);
        setRequestedInspectorSubtab("domain");
      } else if (targetView === "split" || targetView === "split-columns") {
        setView(targetView === "split" ? splitMode : View.SPLIT_COLUMNS);
        setShowCadView(props.initialVisualizerSubview === "3d");
        setShowResultsView(props.initialVisualizerSubview === "simulation");
        setShowAnalysisView(
          props.initialVisualizerSubview === "inspector" || props.initialVisualizerSubview === "studio",
        );
        if (props.initialVisualizerSubview === "studio") {
          setRequestedInspectorSubtab("studio");
        }
      } else if (targetView === "split-rows") {
        setView(View.SPLIT_ROWS);
        setShowCadView(props.initialVisualizerSubview === "3d");
        setShowResultsView(props.initialVisualizerSubview === "simulation");
        setShowAnalysisView(
          props.initialVisualizerSubview === "inspector" || props.initialVisualizerSubview === "studio",
        );
        if (props.initialVisualizerSubview === "studio") {
          setRequestedInspectorSubtab("studio");
        }
      }
    },
    [props.isSplit, props.splitOrientation, props.initialVisualizerSubview],
  );

  useEffect(() => {
    const prev = prevInitialViewScopeRef.current;
    prevInitialViewScopeRef.current = { scope: currentScopeKey, initialView: props.initialView };
    if (
      prev.scope === currentScopeKey &&
      prev.initialView !== props.initialView &&
      (props.initialView === "diagram" ||
        props.initialView === "diagram-only" ||
        props.initialView === "3d" ||
        props.initialView === "cad" ||
        props.initialView === "cad-only") &&
      props.initialView !== currentActiveViewRef.current
    ) {
      userExplicitViewScopeRef.current = currentScopeKey;
    }
    if (!props.initialView && props.isSplit === undefined && props.splitOrientation === undefined) return;
    const effectiveView =
      props.initialView ||
      (showCadView
        ? "3d"
        : showResultsView
          ? "simulation"
          : showAnalysisView
            ? isStudioActive
              ? "studio"
              : "inspector"
            : "diagram");
    applyViewMode(effectiveView, props.isSplit);
  }, [props.initialView, props.isSplit, props.splitOrientation, applyViewMode, currentScopeKey]);

  useEffect(() => {
    if (!isSplit(view)) return;
    const targetSplitMode =
      props.splitOrientation === "rows" ||
      (props.splitOrientation !== "columns" && windowWidth < 960 && windowHeight >= 560)
        ? View.SPLIT_ROWS
        : View.SPLIT_COLUMNS;
    if (view !== targetSplitMode) {
      setView(targetSplitMode);
    }
  }, [view, props.splitOrientation, windowWidth, windowHeight]);

  useEffect(() => {
    if (props.initialAnchor?.elementId) {
      setPendingSelection(props.initialAnchor.elementId);
      setSelectedComponent(props.initialAnchor.elementId);
    }
  }, [props.initialAnchor?.elementId]);

  const prevInitialCodePropRef = useRef(props.initialCode);
  const pendingCodeEchoesRef = useRef<string[]>([]);

  useEffect(() => {
    return () => {
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
      }
    };
  }, [draftScopeKey]);

  const clearPendingDraft = useCallback(() => {
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
    restoredDraftRef.current = null;
    clearEditorDraft(draftScopeKeyRef.current);
  }, []);

  const scheduleDraftAutosave = useCallback(
    (nextText: string) => {
      if (props.embed || props.readOnly) return;
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
      }
      const key = draftScopeKeyRef.current;
      const baseline = lastLoadedContentRef.current;
      draftSaveTimerRef.current = setTimeout(() => {
        draftSaveTimerRef.current = null;
        if (nextText === baseline) {
          clearEditorDraft(key);
          return;
        }
        writeEditorDraft(key, {
          code: nextText,
          baselineHash: computeDraftFingerprint(baseline),
          dialect: dialectRef.current,
          updatedAt: Date.now(),
        });
      }, DRAFT_AUTOSAVE_DEBOUNCE_MS);
    },
    [props.embed, props.readOnly],
  );

  useEffect(() => {
    if (props.initialCode !== undefined) {
      const initialCodeChanged = props.initialCode !== prevInitialCodePropRef.current;
      if (initialCodeChanged) {
        prevInitialCodePropRef.current = props.initialCode;
        restoredDraftRef.current = null;
        if (loadedCodeOverride !== null && props.initialCode !== loadedCodeOverride) {
          setLoadedCodeOverride(null);
        }
      }
      const targetCode =
        !initialCodeChanged && restoredDraftRef.current !== null
          ? restoredDraftRef.current
          : loadedCodeOverride !== null && (props.initialCode === loadedCodeOverride || !initialCodeChanged)
            ? loadedCodeOverride
            : props.initialCode;
      const echoIdx = pendingCodeEchoesRef.current.indexOf(targetCode);
      if (echoIdx !== -1) {
        pendingCodeEchoesRef.current.splice(0, echoIdx + 1);
        lastSyncedCodeRef.current = targetCode;
        return;
      }
      pendingCodeEchoesRef.current.length = 0;
      if (restoredDraftRef.current === null || initialCodeChanged) {
        setLastLoadedContent(targetCode);
      }
      const alreadyInEditor = Boolean(editor && editor.getValue() === targetCode);
      if (editor && !alreadyInEditor) {
        editor.setValue(targetCode);
      }
      if (alreadyInEditor && lastSyncedCodeRef.current === targetCode) {
        lastSyncedCodeRef.current = targetCode;
      } else if (lastSyncedCodeRef.current !== targetCode) {
        lastSyncedCodeRef.current = targetCode;
        didOpen(documentUriRef.current, targetCode, dialect);
        codeEditorRef.current?.sync();
        setSelectedTreeClassName(null);
        setContextVersion((v) => v + 1);
      }
    }
  }, [props.initialCode, editor, dialect, documentUri, loadedCodeOverride]);

  const NARROW_BREAKPOINT = 768;
  const isNarrow = windowWidth < NARROW_BREAKPOINT;

  const handleSelectComponent = useCallback(
    (name: string | null, cachedProps?: unknown, isLoading?: boolean) => {
      if (!name || name === "__diagram_background__" || name === "__diagram_axes__") {
        setSelectedComponent(null);
        setSelectedComponentProperties(null);
        setIsPropertiesLoading(false);
        return;
      }
      setSelectedComponent(name);
      props.onAnchorClick?.({ elementId: name, kind: "component" });

      const cachedPropObj =
        cachedProps && typeof cachedProps === "object" ? (cachedProps as ComponentPropertyData) : undefined;
      const isRichProps = (p: ComponentPropertyData | null | undefined): boolean =>
        Boolean(p && (p.schema || p.values || (Array.isArray(p.parameters) && p.parameters.length > 0)));
      const isSameComponent = selectedComponentRef.current === name;
      const currentProps = selectedComponentPropertiesRef.current;
      const hasRichProps = isRichProps(currentProps);
      const isSkeleton = Boolean(cachedPropObj && !isRichProps(cachedPropObj));

      // Prevent skeleton downgrades from diagram re-renders when the same component is already loaded
      if (isSameComponent && hasRichProps && (cachedPropObj === undefined || isSkeleton)) {
        // Silently refresh in the background without clearing properties or flashing the loading spinner
        getComponentProperties(documentUri, selectedTreeClassName || undefined, name)
          .then((freshProps) => {
            if (freshProps && selectedComponentRef.current === name) {
              setSelectedComponentProperties((prev) => {
                if (!prev || prev.name !== name) return freshProps;
                return {
                  ...freshProps,
                  values: {
                    ...(freshProps.values || {}),
                    ...(prev.values || {}),
                  },
                };
              });
            }
          })
          .catch(() => {});
        return;
      }

      if (cachedPropObj !== undefined && (!isSkeleton || !hasRichProps)) {
        setSelectedComponentProperties(cachedPropObj);
        setIsPropertiesLoading(Boolean(isLoading) || isSkeleton);
        if (!isLoading && !isSkeleton) return;
      } else if (!hasRichProps) {
        // Show lightweight properties immediately while full schema loads
        const initialProps =
          (diagramData?.nodes?.find((n) => n.id === name)?.properties as ComponentPropertyData | undefined) ?? null;
        setSelectedComponentProperties(initialProps);
        setIsPropertiesLoading(true);
      }

      getComponentProperties(documentUri, selectedTreeClassName || undefined, name)
        .then((props) => {
          if (props && selectedComponentRef.current === name) {
            setSelectedComponentProperties(props);
          }
        })
        .catch((e) => {
          console.error("[editor] Error fetching component properties:", e);
        })
        .finally(() => {
          if (selectedComponentRef.current === name) {
            setIsPropertiesLoading(false);
          }
        });
    },
    [diagramData, documentUri, selectedTreeClassName, props.onAnchorClick],
  );

  const [cadPartOverrides, setCadPartOverrides] = useState<Record<string, CadPartOverride>>({});
  const [scadFeatureOverrides, setScadFeatureOverrides] = useState<ScadFeatureOverrides>(EMPTY_SCAD_FEATURE_OVERRIDES);
  const [selectedCadFeatureId, setSelectedCadFeatureId] = useState<string | null>(null);
  const [scadSourceSnapshot, setScadSourceSnapshot] = useState<string>(content);

  const [scadFeatureTree, setScadFeatureTree] = useState<CadFeatureNode[]>([]);
  const [cadParameters, setCadParameters] = useState<CadParameterItem[]>([]);
  const [cadRollbackIndex, setCadRollbackIndex] = useState<number | undefined>(undefined);

  useEffect(() => {
    setCadPartOverrides({});
    setScadFeatureOverrides(EMPTY_SCAD_FEATURE_OVERRIDES);
    setSelectedCadFeatureId(null);
    setCadRollbackIndex(undefined);
    if (dialect !== "scad") {
      setScadFeatureTree([]);
    }
    if (dialect !== "modelscript") {
      setCadParameters([]);
    }
  }, [documentUri, dialect]);

  useEffect(() => {
    if (dialect !== "modelscript") {
      setCadParameters([]);
      return;
    }
    if (!content.trim()) {
      setCadParameters([]);
      return;
    }
    let cancelled = false;
    void getCadParameters(documentUri, content)
      .then((params) => {
        if (!cancelled && Array.isArray(params)) {
          setCadParameters(params);
        }
      })
      .catch(() => {
        if (!cancelled) setCadParameters([]);
      });
    return () => {
      cancelled = true;
    };
  }, [dialect, documentUri, content]);

  useEffect(() => {
    if (dialect !== "scad" && dialect !== "modelscript") {
      setScadFeatureTree([]);
      return;
    }
    const src = scadSourceSnapshot || content;
    if (!src.trim()) {
      setScadFeatureTree([]);
      return;
    }
    let cancelled = false;
    void getCadFeatureTree(documentUri, src)
      .then((nodes) => {
        if (!cancelled && Array.isArray(nodes)) {
          setScadFeatureTree(nodes as CadFeatureNode[]);
        }
      })
      .catch(() => {
        if (!cancelled) setScadFeatureTree([]);
      });
    return () => {
      cancelled = true;
    };
  }, [dialect, documentUri, scadSourceSnapshot, content]);

  const scadOverrideCode = useMemo(
    () =>
      dialect === "scad"
        ? applyScadOperationOverrides(scadSourceSnapshot || content, scadFeatureTree, scadFeatureOverrides)
        : undefined,
    [dialect, scadSourceSnapshot, content, scadFeatureTree, scadFeatureOverrides],
  );

  const [liveSimulate, setLiveSimulate] = useState(false);

  const {
    simulationVariables,
    setSimulationVariables,
    selectedSimulationVariables,
    setSelectedSimulationVariables,
    handleToggleSimulationVariable,
    handleVariablesLoaded,
    simulationParameters,
    parameterOverrides,
    handleParameterChange,
    handleParameterReset,
    sweepState,
    setSweepState,
    sweepResults,
    ensembleConfig,
    setEnsembleConfig,
    ensembleResult,
    syncedSimTime,
    handleSelectEnsembleTime,
    handleApplyWorstParams,
    experimentOverrides,
    handleExperimentOverrideChange,
    handleExperimentOverrideReset,
    cachedSimulator,
    simulationStatus,
    setSimulationStatus,
    localSimulationData,
    pscadComplianceReport,
    pscadExports,
    setLocalSimulationData,
    cadComponents,
    isCadLoading,
    cadCameraTour,
    cadCallouts,
    pcbSolderMaskColor,
    setPcbSolderMaskColor,
    pcbDetailLevel,
    setPcbDetailLevel,
    pcbHeatmapEnabled,
    setPcbHeatmapEnabled,
    pcbAnalysisMode,
    setPcbAnalysisMode,
    pcbTargetNets,
    setPcbTargetNets,
    pcbAvailableNets,
    gdtOverlay,
    vtkBuffer,
    editorValue,
    animationControllerRef,
    animationMode,
    cosimDataSource,
    setCosimDataSource,
    ribbonParams,
    handleRibbonParamChange,
    handleRibbonParamReset,
    handleReplaySession,
    handleSaveCadBindings,
    handleCommitCadGizmoDelta,
    handleCommitCadDimensionDelta,
    handleCommitCadFaceTag,
    handleCommitCadAssemblyJoint,
    handleCommitCadPushPull,
    handleCommitCadEdgeBlend,
    handleCommitCadShell,
    handleCommitCadDeleteFace,
    handlePromoteStepToMsx,
    handleCommitCadSketch,
    handleCommitCadPattern,
    handleToggleSuppressCadFeature,
    handleUpdateCadParameter,
    handleEditCadFeature,
    handleCommitCadMate,
    handleCommitCadHole,
    handleCommitCadMirror,
    handleCommitCadDraft,
    handleSimulate,
    amplSolveResult,
  } = useEditorEngine({
    dialect,
    documentUri,
    selectedTreeClassName,
    contextVersion,
    content,
    editor,
    showResultsView,
    setShowResultsView,
    showCadView,
    isNarrow,
    setTreeVisible: setTreeVisibleAndNotify,
    setView,
    currentView: view,
    viewDiagramEnum: View.DIAGRAM,
    viewCodeEnum: View.CODE,
    initialSimulationVariables: props.initialSimulationVariables,
    initialStartTime: props.initialStartTime,
    initialStopTime: props.initialStopTime,
    projectFiles: props.projectFiles,
    activeFileName: props.activeFileName,
    onUpdateProjectFile: props.onUpdateProjectFile,
    scadOverrideCode,
    liveSimulate,
    cadRollbackIndex,
  });

  useEffect(() => {
    setScadSourceSnapshot(editorValue);
  }, [editorValue]);

  const lastSimulatedTriggerRef = useRef(0);
  useEffect(() => {
    if (
      props.simulateTriggerCount &&
      props.simulateTriggerCount > lastSimulatedTriggerRef.current &&
      contextVersion > 0
    ) {
      lastSimulatedTriggerRef.current = props.simulateTriggerCount;
      void handleSimulate();
    }
  }, [props.simulateTriggerCount, contextVersion, handleSimulate]);

  const lastRevealSeqRef = useRef(0);
  useEffect(() => {
    const req = props.revealRange;
    if (!req || req.seq <= lastRevealSeqRef.current) return;
    lastRevealSeqRef.current = req.seq;
    const applyReveal = (retriesLeft: number) => {
      const ed = editorRef.current;
      const model = ed?.getModel?.();
      if (!ed || !model) {
        if (retriesLeft > 0 && typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => applyReveal(retriesLeft - 1));
        }
        return;
      }
      const lineCount = model.getLineCount();
      if (lineCount < req.startLine && retriesLeft > 0 && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => applyReveal(retriesLeft - 1));
        return;
      }
      const startLine = Math.max(1, Math.min(lineCount, req.startLine));
      const endLine = Math.max(startLine, Math.min(lineCount, req.endLine));
      const endCol = model.getLineMaxColumn(endLine);
      const range = {
        startLineNumber: startLine,
        startColumn: 1,
        endLineNumber: endLine,
        endColumn: endCol,
      };
      ed.revealRangeInCenter(range);
      ed.setSelection(range);
      ed.focus();
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => applyReveal(30));
    } else {
      applyReveal(0);
    }
  }, [props.revealRange]);

  useEffect(() => {
    if (!props.externalParams) return;
    for (const [k, v] of Object.entries(props.externalParams)) {
      if (typeof v === "number" || typeof v === "string") {
        const num = typeof v === "number" ? v : parseFloat(v);
        if (!isNaN(num)) {
          handleParameterChange(k, num);
        }
      }
    }
  }, [props.externalParams, handleParameterChange]);

  useEffect(() => {
    if (simulationStatus && props.onSimulationStatus) {
      props.onSimulationStatus(simulationStatus.status, localSimulationData, simulationStatus.error);
    }
  }, [simulationStatus, localSimulationData, props.onSimulationStatus]);

  const [previousSimulationResult, setPreviousSimulationResult] = useState<Record<string, number | string>[] | null>(
    null,
  );
  const [comparePrevious, setComparePrevious] = useState(false);
  const latestSimulationResultRef = useRef<Record<string, number | string>[] | null>(null);

  useEffect(() => {
    latestSimulationResultRef.current = null;
    setPreviousSimulationResult(null);
    setComparePrevious(false);
  }, [documentUri, dialect, props.simulationResetKey]);

  useEffect(() => {
    if (localSimulationData && localSimulationData.length > 0) {
      if (latestSimulationResultRef.current && latestSimulationResultRef.current !== localSimulationData) {
        setPreviousSimulationResult(latestSimulationResultRef.current);
      }
      latestSimulationResultRef.current = localSimulationData;
    }
  }, [localSimulationData]);

  const liveSimulationContextValue = useMemo(
    () => ({
      liveSimulate,
      onToggleLiveSimulate: setLiveSimulate,
    }),
    [liveSimulate],
  );

  const previousSimulationContextValue = useMemo(
    () => ({
      previousSimulationResult,
      comparePrevious,
      onToggleComparePrevious: setComparePrevious,
    }),
    [previousSimulationResult, comparePrevious],
  );

  useEffect(() => {
    if (!props.simulationResetKey) return;
    setLocalSimulationData(null);
    setSimulationStatus(null);
    setSimulationVariables([]);
    setSelectedSimulationVariables([]);
  }, [props.simulationResetKey]);

  const onParametersChangeRef = useRef(props.onParametersChange);
  onParametersChangeRef.current = props.onParametersChange;
  useEffect(() => {
    onParametersChangeRef.current?.(Object.fromEntries(parameterOverrides));
  }, [parameterOverrides]);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const isDraggingSplit = useRef(false);
  const [isSplitResizerDragging, setIsSplitResizerDragging] = useState(false);
  const [treeWidth, setTreeWidth] = useState<number>(() => {
    const fallback = props.defaultTreeWidth ?? (props.embed ? 220 : 300);
    if (props.embed) return fallback;
    const prefs = readLayoutPrefs();
    const rawTree =
      typeof prefs.treeWidth === "number" && Number.isFinite(prefs.treeWidth) ? prefs.treeWidth : fallback;
    const rawProps =
      typeof prefs.propertiesWidth === "number" && Number.isFinite(prefs.propertiesWidth) ? prefs.propertiesWidth : 300;
    const vpWidth = typeof window !== "undefined" ? window.innerWidth : 1200;
    return clampPanelWidths(rawTree, rawProps, vpWidth).treeWidth;
  });
  treeWidthRef.current = treeWidth;
  const [propertiesWidth, setPropertiesWidth] = useState<number>(() => {
    const fallback = props.embed ? 240 : 300;
    if (props.embed) return fallback;
    const prefs = readLayoutPrefs();
    const rawTree =
      typeof prefs.treeWidth === "number" && Number.isFinite(prefs.treeWidth)
        ? prefs.treeWidth
        : (props.defaultTreeWidth ?? 300);
    const rawProps =
      typeof prefs.propertiesWidth === "number" && Number.isFinite(prefs.propertiesWidth)
        ? prefs.propertiesWidth
        : fallback;
    const vpWidth = typeof window !== "undefined" ? window.innerWidth : 1200;
    return clampPanelWidths(rawTree, rawProps, vpWidth).propertiesWidth;
  });

  useEffect(() => {
    if (props.embed || windowWidth < 768) return;
    const clamped = clampPanelWidths(treeWidth, propertiesWidth, windowWidth);
    if (clamped.treeWidth !== treeWidth) {
      setTreeWidth(clamped.treeWidth);
    }
    if (clamped.propertiesWidth !== propertiesWidth) {
      setPropertiesWidth(clamped.propertiesWidth);
    }
  }, [windowWidth, treeWidth, propertiesWidth, props.embed]);

  useEffect(() => {
    if (props.embed) return;
    writeLayoutPrefs({
      treeWidth: Math.round(treeWidth),
      propertiesWidth: Math.round(propertiesWidth),
    });
  }, [treeWidth, propertiesWidth, props.embed]);

  // Prevent global `html { overflow-y: scroll; scrollbar-gutter: stable }` from showing
  // an outer-viewport vertical scrollbar on the full-viewport 100dvh workbench.
  useEffect(() => {
    if (props.embed || typeof document === "undefined") return;
    const root = document.documentElement;
    if (!document.getElementById(SCROLL_LOCK_STYLE_ID)) {
      const style = document.createElement("style");
      style.id = SCROLL_LOCK_STYLE_ID;
      style.textContent =
        "html.ms-editor-lock-scroll { scrollbar-gutter: auto !important; } html.ms-editor-lock-scroll, html.ms-editor-lock-scroll body { overflow: hidden !important; }";
      document.head.appendChild(style);
    }
    activeScrollLockCount += 1;
    root.classList.add(SCROLL_LOCK_CLASS);

    return () => {
      activeScrollLockCount = Math.max(0, activeScrollLockCount - 1);
      if (activeScrollLockCount === 0) {
        root.classList.remove(SCROLL_LOCK_CLASS);
      }
    };
  }, [props.embed]);
  const editorHost = useEditorHost();
  const siteTheme = useSiteTheme();
  const theme = props.colorMode ?? (editorHost.lspTransport ? editorHost.theme : siteTheme.theme);
  const toggleTheme = editorHost.toggleTheme ?? siteTheme.toggleTheme;
  const isDark = theme === "dark";
  const colorMode = isDark ? "dark" : "light";
  const [libraryFilter, setLibraryFilter] = useState("");
  const [debouncedFilter, setDebouncedFilter] = useState("");
  const [isSearching, setIsSearching] = useState(false);
  const [isSearchExpanded, setIsSearchExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const expectedComponentNameRef = useRef<string | null>(null);
  const pendingModelNameRef = useRef<string | null>(null);
  const isInitialized = useRef(false);
  const [language, setLanguage] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const saved = window.localStorage.getItem("ms-locale");
      if (saved === "ar" || document.documentElement.lang === "ar") return "ar";
    } catch {
      // ignore
    }
    return document.documentElement.lang === "ar" ? "ar" : null;
  });
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onLocaleChange = (e: Event) => {
      const next = (e as CustomEvent<string>).detail;
      setLanguage(next === "ar" ? "ar" : next === "en" ? "en" : null);
    };
    window.addEventListener("ms-locale-change", onLocaleChange);
    return () => window.removeEventListener("ms-locale-change", onLocaleChange);
  }, []);
  const [availableLanguages, setAvailableLanguages] = useState<string[]>([]);
  const translations = useMemo(() => getTranslations(language), [language]);

  const { enqueueDiagramAction, onResetSpatialCooldown, onDiagramUndo, onDiagramRedo } = useEditorDiagramEdits({
    content,
    dialect,
    selectedTreeClassName,
    documentUriRef,
    editorRef,
    codeEditorRef,
    diagramEditorRef,
    diagramDataRef,
    lastLoadedContentRef,
    isSpatialEditPending,
    lastDiagramEditTimeRef,
    sidecarContentRef,
    sidecarHistoryRef,
    persistSidecarToProjectFiles,
    setSidecarContent,
    setLastLoadedContent,
    setIsDiagramLoading,
    setContextVersion,
    setSelectedComponentProperties,
    onCodeChange: props.onCodeChange,
  });

  const handleRevealLine = useCallback(
    (line: number, identifier?: string) => {
      const switchingFromSinglePaneNonCode = view !== View.CODE && !isSplit(view);
      if (switchingFromSinglePaneNonCode) {
        setView(View.CODE);
        setShowAnalysisView(false);
        setShowCadView(false);
        setShowResultsView(false);
      }
      const reveal = () => {
        const ed = editorRef.current;
        if (!ed) return;
        const model = ed.getModel();
        if (!model) return;
        const safeLine = Math.max(1, Math.min(model.getLineCount(), line));
        const lineText = model.getLineContent(safeLine);
        let startCol = 1;
        let endCol = lineText.length + 1;
        if (identifier) {
          const idx = lineText.indexOf(identifier);
          if (idx !== -1) {
            startCol = idx + 1;
            endCol = idx + 1 + identifier.length;
          }
        }
        ed.revealLineInCenter(safeLine);
        ed.setSelection({
          startLineNumber: safeLine,
          startColumn: startCol,
          endLineNumber: safeLine,
          endColumn: endCol,
        });
        ed.focus();
      };
      if (switchingFromSinglePaneNonCode && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(reveal));
      } else {
        reveal();
      }
    },
    [view],
  );

  const handleSelectDiagnostic = useCallback(
    (marker: editor.IMarkerData) => {
      if (view !== View.CODE && !isSplit(view)) {
        const splitMode =
          props.splitOrientation === "rows" ||
          (props.splitOrientation !== "columns" && windowWidth < 960 && windowHeight >= 560)
            ? View.SPLIT_ROWS
            : View.SPLIT_COLUMNS;
        setView(splitMode);
      }
      const focusMarker = () => {
        const ed = editorRef.current;
        if (!ed) return;
        const range = {
          startLineNumber: Math.max(1, marker.startLineNumber),
          startColumn: Math.max(1, marker.startColumn),
          endLineNumber: Math.max(1, marker.endLineNumber || marker.startLineNumber),
          endColumn: Math.max(1, marker.endColumn || marker.startColumn),
        };
        ed.revealRangeInCenter(range);
        ed.setSelection(range);
        ed.focus();
      };
      requestAnimationFrame(focusMarker);
    },
    [view, props.splitOrientation, windowWidth, windowHeight],
  );

  const handleNodeDoubleClick = useCallback(
    (nodeId: string, nodeData?: unknown) => {
      if (!nodeId || nodeId === "__diagram_background__" || nodeId === "__diagram_axes__") return;
      const shortName = nodeId.split(".").pop() || nodeId;

      // 1. Reveal source line in Monaco editor
      const ed = editorRef.current;
      if (ed) {
        const model = ed.getModel();
        if (model) {
          const lines = model.getLinesContent();
          const isWordCh = (c: number): boolean =>
            (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
          const hasWord = (line: string, word: string): boolean => {
            if (!word) return false;
            let pos = 0;
            while (pos <= line.length - word.length) {
              const idx = line.indexOf(word, pos);
              if (idx === -1) return false;
              const leftOk = idx === 0 || !isWordCh(line.charCodeAt(idx - 1));
              const rightIdx = idx + word.length;
              const rightOk = rightIdx >= line.length || !isWordCh(line.charCodeAt(rightIdx));
              if (leftOk && rightOk) return true;
              pos = idx + 1;
            }
            return false;
          };
          let foundLine = -1;
          for (let i = 0; i < lines.length; i++) {
            if (hasWord(lines[i]!, shortName)) {
              foundLine = i + 1;
              break;
            }
          }
          if (foundLine !== -1) {
            handleRevealLine(foundLine, shortName);
          }
        }
      }

      // 2. Drill down into subsystem/class if applicable and update breadcrumbs
      const nodeEntry = diagramData?.nodes?.find((n) => n.id === nodeId) as
        { type?: string; className?: string; properties?: { typeName?: string } } | undefined;
      const nodeDataObj =
        nodeData && typeof nodeData === "object" ? (nodeData as { type?: string; className?: string }) : undefined;
      const candidateType =
        nodeEntry?.type ||
        nodeEntry?.className ||
        nodeEntry?.properties?.typeName ||
        nodeDataObj?.type ||
        nodeDataObj?.className;
      const matchedModel = documentModels.find(
        (m) =>
          m.name === candidateType ||
          m.name === shortName ||
          (typeof candidateType === "string" && candidateType.endsWith(`.${m.name}`)),
      );
      if (matchedModel) {
        setDrillDownPath((prev) => {
          const rootName = selectedTreeClassName || documentModels[0]?.name || dialect;
          const base = prev.length === 0 ? [rootName] : prev;
          if (base[base.length - 1] === matchedModel.name) return base;
          return [...base, matchedModel.name];
        });
        setSelectedTreeClassName(matchedModel.name);
      } else if (dialect === "pscad" && documentUri) {
        void drillDownDiagram(documentUri, nodeId || shortName, selectedTreeClassName || undefined).then((res) => {
          if (res?.targetClassName) {
            setDrillDownPath((prev) => {
              if (res.breadcrumbs && res.breadcrumbs.length > 0) return res.breadcrumbs;
              const rootName = selectedTreeClassName || "Main";
              const base = prev.length === 0 ? [rootName] : prev;
              if (base[base.length - 1] === res.targetClassName) return base;
              return [...base, res.targetClassName!];
            });
            setSelectedTreeClassName(res.targetClassName);
          }
        });
      } else {
        setDrillDownPath((prev) => {
          const rootName = selectedTreeClassName || documentModels[0]?.name || dialect;
          const base = prev.length === 0 ? [rootName] : prev;
          if (base[base.length - 1] === shortName) return base;
          return [...base, shortName];
        });
      }
    },
    [diagramData, documentModels, selectedTreeClassName, dialect, documentUri, handleRevealLine],
  );

  const handleDrillRoot = useCallback(() => {
    if (drillDownPath.length > 0) {
      const rootModel = documentModels.find((m) => m.name === drillDownPath[0]);
      if (rootModel) {
        setSelectedTreeClassName(rootModel.name);
      } else if (dialect === "pscad") {
        setSelectedTreeClassName(null);
      }
    }
    setDrillDownPath([]);
  }, [drillDownPath, documentModels, dialect]);

  const handleDrillUp = useCallback(
    (index: number) => {
      const targetName = drillDownPath[index];
      if (!targetName) return;
      const matched = documentModels.find((m) => m.name === targetName);
      if (matched) {
        setSelectedTreeClassName(matched.name);
      } else if (dialect === "pscad") {
        setSelectedTreeClassName(index === 0 ? null : targetName);
      }
      setDrillDownPath((prev) => prev.slice(0, index + 1));
    },
    [drillDownPath, documentModels, dialect],
  );

  const handleInsertStencilSnippet = useCallback(
    (snippet: string, className?: string) => {
      if (
        (dialect === "modelica" || dialect === "modelscript" || dialect === "pscad") &&
        className &&
        editorRef.current
      ) {
        enqueueDiagramAction({ type: "addComponent", className, x: 0, y: 0 });
        return;
      }
      const ed = editorRef.current;
      if (!ed) return;
      const currentText = ed.getValue();
      const findLastUncommentedChar = (src: string, target: string): number => {
        let lastIdx = -1;
        let inStr: string | null = null;
        let inLineComment = false;
        let inBlockComment = false;
        for (let i = 0; i < src.length; i++) {
          const ch = src[i]!;
          const next = src[i + 1];
          if (inLineComment) {
            if (ch === "\n") inLineComment = false;
            continue;
          }
          if (inBlockComment) {
            if (ch === "*" && next === "/") {
              inBlockComment = false;
              i++;
            }
            continue;
          }
          if (inStr) {
            if (ch === "\\" && next !== undefined) {
              i++;
            } else if (ch === inStr) {
              inStr = null;
            }
            continue;
          }
          if (ch === "/" && next === "/") {
            inLineComment = true;
            i++;
            continue;
          }
          if (ch === "/" && next === "*") {
            inBlockComment = true;
            i++;
            continue;
          }
          if (ch === '"' || ch === "'") {
            inStr = ch;
            continue;
          }
          if (ch === target) lastIdx = i;
        }
        return lastIdx;
      };
      let nextText: string;
      if (dialect === "sysml2") {
        const idx = findLastUncommentedChar(currentText, "}");
        nextText =
          idx !== -1
            ? `${currentText.slice(0, idx)}${snippet}${currentText.slice(idx)}`
            : `${currentText.trimEnd()}\n${snippet}`;
      } else if (dialect === "owl2") {
        const idx = findLastUncommentedChar(currentText, ")");
        nextText =
          idx !== -1
            ? `${currentText.slice(0, idx)}  ${snippet}${currentText.slice(idx)}`
            : `${currentText.trimEnd()}\n${snippet}`;
      } else if (dialect === "urdf") {
        const xmlDoc = parseXmlSync(currentText);
        const robotEl = xmlDoc.root?.name.toLowerCase() === "robot" ? xmlDoc.root : undefined;
        const closeIdx = robotEl && robotEl.end > robotEl.start ? currentText.lastIndexOf("</", robotEl.end) : -1;
        nextText =
          closeIdx !== -1
            ? `${currentText.slice(0, closeIdx)}${snippet}${currentText.slice(closeIdx)}`
            : `${currentText.trimEnd()}\n${snippet}`;
      } else {
        nextText = `${currentText.trimEnd()}\n${snippet}`;
      }
      ed.setValue(nextText);
      didOpen(documentUriRef.current, nextText, dialect);
      setContextVersion((v) => v + 1);
    },
    [dialect, enqueueDiagramAction],
  );

  // Collect all displayable models/blocks defined in current document
  const nestedModels = documentModels;

  // Extract models/blocks defined in the current document for model tabs
  useEffect(() => {
    if (dialect !== "modelica" && dialect !== "modelscript") {
      setDocumentModels([]);
      setSelectedTreeClassName(null);
      return;
    }
    let cancelled = false;
    const updateDocumentModels = async () => {
      try {
        const text = editorRef.current?.getValue() || content;
        if (!text) return;
        const [res, preferredName] = await Promise.all([
          parseCode(text),
          getPrimaryClassName(documentUriRef.current, text).catch(() => null),
        ]);
        if (cancelled) return;
        if (res && res.classes) {
          setDocumentModels(res.classes);
          if (res.classes.length > 0) {
            setSelectedTreeClassName((prev) => {
              if (prev && res.classes.some((c) => c.name === prev)) return prev;
              if (preferredName && res.classes.some((c) => c.name === preferredName)) return preferredName;
              const simulatable = res.classes.filter((c) => {
                const k = (c.kind || "").toLowerCase();
                return k === "model" || k === "block" || k === "class";
              });
              if (simulatable.length > 0) return simulatable[simulatable.length - 1]!.name;
              return res.classes[0]!.name;
            });
          }
        }
      } catch {
        // ignore parse error during active typing
      }
    };
    updateDocumentModels();
    return () => {
      cancelled = true;
    };
  }, [contextVersion, content, dialect]);

  // Keep selectedModelIndex in sync with selectedTreeClassName
  useEffect(() => {
    if (!selectedTreeClassName || nestedModels.length === 0) return;
    const idx = nestedModels.findIndex((m) => m.name === selectedTreeClassName);
    if (idx !== -1 && idx !== selectedModelIndex) {
      setSelectedModelIndex(idx);
    }
  }, [selectedTreeClassName, nestedModels, selectedModelIndex]);

  useEffect(() => {
    if (!props.embed) {
      if (treeVisible) {
        document.body.classList.add("tree-visible");
      } else {
        document.body.classList.remove("tree-visible");
      }
    }
    return () => {
      document.body.classList.remove("tree-visible");
    };
  }, [treeVisible, props.embed]);

  useEffect(() => {
    if (editor && props.readOnly !== undefined) {
      editor.updateOptions({ readOnly: Boolean(props.readOnly) });
    }
  }, [editor, props.readOnly]);

  useEffect(() => {
    let cancelled = false;
    const disposables: Array<{ dispose(): void }> = [];
    const init = async () => {
      if (isInitialized.current) return;
      isInitialized.current = true;
      setLspError(null);
      const activeContent = contentRef.current;
      const activeDialect = dialectRef.current;
      const activeDocumentUri = documentUriRef.current;
      const isEmptyWorkspace =
        props.projectFiles !== undefined && Object.keys(props.projectFiles).length === 0 && !activeContent.trim();
      if (isEmptyWorkspace) {
        finishInitialLoading();
      } else {
        setLoadingProgress((p) => (p < 100 ? Math.max(p, 25) : p));
        setLoadingMessage("Initializing modeling & simulation engine…");
      }

      try {
        const conn = await startLsp(activeDialect);
        if (cancelled) return;
        disposables.push(
          conn.onNotification("modelscript/projectTreeChanged", () => {
            if (
              isSpatialEditPending.current ||
              (lastDiagramEditTimeRef.current > 0 && Date.now() - lastDiagramEditTimeRef.current < 1000)
            ) {
              isSpatialEditPending.current = false;
              setIsDiagramLoading(false);
            } else {
              setContextVersion((v) => v + 1);
            }
          }),
          conn.onNotification("modelscript/status", (params: { state?: string; message?: string }) => {
            if (params?.state === "loading" && params?.message) {
              setLoadingProgress((p) => (p < 100 ? Math.max(p, 75) : p));
              setLoadingMessage((prev) =>
                waitingForInitialDiagramRef.current || prev !== "Ready" ? params.message! : prev,
              );
            } else if (params?.state === "ready") {
              setContextVersion((v) => v + 1);
              if (waitingForInitialDiagramRef.current) {
                setLoadingProgress((p) => (p < 100 ? Math.max(p, 90) : p));
                setLoadingMessage("Rendering diagram…");
              }
            }
          }),
        );
        setIsLspReady(true);
      } catch (e) {
        console.error("Failed to start LSP:", e);
        if (!cancelled) {
          setLspError(e instanceof Error ? e.message : "Failed to initialize modeling & simulation engine.");
          setLoadingProgress(0);
          setLoadingMessage("Modeling engine failed to start.");
        }
        return;
      }

      if (cancelled) return;

      if (!isEmptyWorkspace) {
        setLoadingProgress((p) => (p < 100 ? Math.max(p, 55) : p));
        setLoadingMessage("Loading modeling workspace…");

        // Notify LSP of the initial file content and ensure notification is sent before triggering simulation/tree update
        await didOpen(activeDocumentUri, activeContent, activeDialect);
        if (cancelled) return;

        // Force tree update by bumping version now that LSP is ready
        setContextVersion((v) => v + 1);
      }

      setAvailableLanguages(uiLanguages);

      if (!isEmptyWorkspace) {
        const activeLangInfo = getLanguageInfo(activeDialect);
        const currentView = viewRef.current;
        const isDiagramPaneVisible =
          (currentView === View.DIAGRAM || isSplit(currentView)) &&
          !showCadViewRef.current &&
          !showResultsViewRef.current &&
          !showAnalysisViewRef.current;
        const expectsInitialDiagram = activeLangInfo.supportsDiagram && isDiagramPaneVisible;
        const alreadyHasDiagram = Boolean(diagramDataRef.current && !diagramDataRef.current.isLoading);

        if (expectsInitialDiagram && !alreadyHasDiagram) {
          waitingForInitialDiagramRef.current = true;
          setLoadingProgress((p) => (p < 100 ? Math.max(p, 70) : p));
          setLoadingMessage((prev) =>
            prev === "Loading modeling workspace…" || prev === "Initializing modeling & simulation engine…"
              ? (activeDialect === "modelica" || activeDialect === "modelscript") &&
                !(editorHost.disableRemoteLookups && editorHost.enableLocalStdlibs === false)
                ? "Loading Modelica Standard Library…"
                : "Building diagram…"
              : prev,
          );
          if (initialReadyFallbackTimerRef.current) {
            clearTimeout(initialReadyFallbackTimerRef.current);
          }
          initialReadyFallbackTimerRef.current = setTimeout(() => {
            if (!cancelled && waitingForInitialDiagramRef.current) {
              finishInitialLoading();
            }
          }, 15_000);
        } else {
          const hideLoading = () => {
            if (cancelled) return;
            finishInitialLoading();
          };
          if (props.embed) {
            hideLoading();
          } else if ("requestIdleCallback" in window) {
            requestIdleCallback(hideLoading, { timeout: 500 });
          } else {
            setTimeout(hideLoading, 300);
          }
        }
      }
    };
    init();
    return () => {
      cancelled = true;
      isInitialized.current = false;
      waitingForInitialDiagramRef.current = false;
      if (initialReadyFallbackTimerRef.current) {
        clearTimeout(initialReadyFallbackTimerRef.current);
        initialReadyFallbackTimerRef.current = null;
      }
      for (const d of disposables) {
        try {
          d.dispose();
        } catch {
          // ignore
        }
      }
    };
  }, [lspRetryCount]);

  // Surface LSP window/showMessage errors & warnings via toast (deduplicated/throttled)
  const lspToastThrottleRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const THROTTLE_MS = 5000;
    const handleLspMessage = (ev: Event) => {
      const detail = (ev as CustomEvent<{ type?: number; message?: string } | undefined>).detail;
      if (!detail || typeof detail.message !== "string") return;
      const msg = detail.message.trim();
      if (!msg) return;
      if (detail.type !== 1 && detail.type !== 2) return;

      const now = Date.now();
      const cache = lspToastThrottleRef.current;
      const key = `${detail.type}:${msg}`;
      const lastShown = cache.get(key);
      if (lastShown !== undefined && now - lastShown < THROTTLE_MS) return;

      cache.set(key, now);
      if (cache.size > 50) {
        for (const [k, ts] of cache.entries()) {
          if (now - ts >= THROTTLE_MS) cache.delete(k);
        }
      }

      if (detail.type === 1) {
        toast.error(msg);
      } else {
        toast.warning(msg);
      }
    };

    window.addEventListener("modelscript:lsp-message", handleLspMessage);
    return () => {
      window.removeEventListener("modelscript:lsp-message", handleLspMessage);
    };
  }, [toast]);

  // Sync modeling preferences to LSP on startup and whenever preferences change
  useEffect(() => {
    if (!isLspReady) return;
    void updateLspSettings({
      editor: { ...modelingPrefs },
    }).catch(() => {
      // Ignore transient LSP errors while worker is shutting down or restarting
    });
  }, [isLspReady, modelingPrefs]);

  // Bind Ctrl+Shift+O / Cmd+Shift+O for Workspace Symbol Quick-Open
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        setIsWorkspaceSymbolOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const handleSelectWorkspaceSymbol = useCallback(
    (uri: string, line: number, symbolName?: string) => {
      const files = projectFilesRef.current;
      let targetFileName: string | undefined;

      if (files && uri) {
        const cleanUri = uri.split(/[?#]/)[0] ?? uri;
        const decodedUri = (() => {
          try {
            return decodeURIComponent(cleanUri);
          } catch {
            return cleanUri;
          }
        })();

        const stripped = decodedUri
          .replace(new RegExp(`^${embedRootPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?`), "")
          .replace(/^file:\/\/\/?/, "")
          .replace(/^\/+/, "");

        const fileKeys = Object.keys(files);
        if (stripped in files) {
          targetFileName = stripped;
        } else {
          const exactMatch = fileKeys.find((k) => k.replace(/^\/+/, "") === stripped);
          if (exactMatch) {
            targetFileName = exactMatch;
          } else {
            const base = stripped.split("/").pop();
            if (base) {
              const baseMatches = fileKeys.filter((k) => k.split("/").pop() === base);
              if (baseMatches.length === 1) {
                targetFileName = baseMatches[0];
              }
            }
          }
        }
      }

      const switchedFile = Boolean(targetFileName && targetFileName !== activeFileNameRef.current);
      if (switchedFile && targetFileName) {
        props.onSelectProjectFile?.(targetFileName);
      }

      const switchedView = view !== View.CODE && !isSplit(view);
      if (switchedView) {
        const splitMode =
          props.splitOrientation === "rows" ||
          (props.splitOrientation !== "columns" && windowWidth < 960 && windowHeight >= 560)
            ? View.SPLIT_ROWS
            : View.SPLIT_COLUMNS;
        setView(splitMode);
      }

      const shortIdentifier = symbolName?.split(".").pop();
      if (switchedFile || switchedView) {
        window.setTimeout(() => {
          handleRevealLine(line, shortIdentifier);
        }, 120);
      } else {
        handleRevealLine(line, shortIdentifier);
      }
    },
    [
      embedRootPrefix,
      handleRevealLine,
      props.onSelectProjectFile,
      props.splitOrientation,
      view,
      windowHeight,
      windowWidth,
    ],
  );

  useEffect(() => {
    setIsSearching(true);
    const handler = setTimeout(() => {
      setDebouncedFilter(libraryFilter);
      setIsSearching(false);
    }, 300);

    return () => {
      clearTimeout(handler);
    };
  }, [libraryFilter]);

  useEffect(() => {
    const handleResize = () => {
      setWindowWidth(window.innerWidth);
      setWindowHeight(window.innerHeight);
    };
    const handleOpenShareModal = () => setShareDialogOpen(true);
    const handleEditorCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ action?: string } | undefined>).detail;
      if (!detail?.action) return;
      switch (detail.action) {
        case "simulate":
          void handleSimulate();
          break;
        case "view:diagram":
          userExplicitViewScopeRef.current = currentScopeKeyRef.current;
          applyViewMode("diagram");
          break;
        case "view:3d":
          userExplicitViewScopeRef.current = currentScopeKeyRef.current;
          applyViewMode("3d");
          break;
        case "view:simulation":
          applyViewMode("simulation");
          break;
        case "view:inspector":
          applyViewMode("inspector");
          break;
        case "view:studio":
          applyViewMode("studio");
          break;
        case "toggle:ai":
          setIsAiOpen((v) => !v);
          break;
        case "toggle:zonotope":
          setShowHypergraphOverlay((v) => !v);
          break;
        case "view:code":
          applyViewMode("code");
          break;
        case "view:split":
          applyViewMode("split");
          break;
        case "share":
          setShareDialogOpen(true);
          break;
      }
    };
    window.addEventListener("resize", handleResize);
    window.addEventListener("modelscript:open-share-modal", handleOpenShareModal);
    window.addEventListener("modelscript:editor-command", handleEditorCommand);
    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("modelscript:open-share-modal", handleOpenShareModal);
      window.removeEventListener("modelscript:editor-command", handleEditorCommand);
    };
  }, [handleSimulate]);

  useEffect(() => {
    if (isNarrow) {
      if (isSplit(view)) {
        setView(props.initialView === "code" || props.initialView === "code-only" ? View.CODE : View.DIAGRAM);
      }
    } else {
      if (props.showLeftSidebar !== undefined) {
        setTreeVisible(props.showLeftSidebar);
      } else if (!props.embed) {
        setTreeVisible(true);
      }
      if (
        !props.initialView ||
        props.initialView === "split" ||
        props.initialView === "split-columns" ||
        props.initialView === "split-rows"
      ) {
        setView((prev) => (prev === View.CODE ? View.SPLIT_COLUMNS : prev));
      }
    }
  }, [isNarrow, props.embed, props.initialView, props.showLeftSidebar, view]);

  const currentActiveView: "diagram" | "simulation" | "3d" | "inspector" | "studio" | "code" | "split" =
    view === View.CODE
      ? "code"
      : showResultsView
        ? "simulation"
        : showCadView
          ? "3d"
          : showAnalysisView
            ? isStudioActive
              ? "studio"
              : "inspector"
            : isSplit(view)
              ? "split"
              : "diagram";
  currentActiveViewRef.current = currentActiveView;

  const lastNotifiedViewRef = useRef<string | null>(null);

  useEffect(() => {
    if (lastNotifiedViewRef.current === currentActiveView) return;
    lastNotifiedViewRef.current = currentActiveView;
    props.onActiveViewChange?.(currentActiveView);
  }, [currentActiveView, props.onActiveViewChange]);

  useEffect(() => {
    if (content) {
      setLastLoadedContent(content);
    }
  }, [content]);

  useEffect(() => {
    if ((view === View.DIAGRAM || isSplit(view)) && (loadingProgress === undefined || loadingProgress >= 100)) {
      const timer = setTimeout(() => {
        diagramEditorRef.current?.zoomToFit();
      }, 100);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [view, treeVisible, loadingProgress]);

  useEffect(() => {
    if ((view === View.CODE || isSplit(view)) && editor) {
      const raf = requestAnimationFrame(() => {
        editor.layout();
      });
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [view, editor]);

  const handleSelectDialect = useCallback(
    (newDialectId: string) => {
      const nextInfo = getLanguageInfo(newDialectId);
      const prevInfo = getLanguageInfo(dialect);
      if (nextInfo.id === dialect) return;

      const prevUri = `${instanceDocPrefix}.${getLanguageExtension(dialect)}`;
      const nextUri = `${instanceDocPrefix}.${getLanguageExtension(nextInfo.id)}`;

      didClose(prevUri);
      setDialectState(nextInfo.id);
      setSidecarContent(undefined);
      setDrillDownPath([]);
      setDiagramType(nextInfo.diagramTypes?.[0]?.id ?? "diagram");

      if (!nextInfo.supportsSimulation) {
        setShowResultsView(false);
      }
      const nextDefaultView = getDefaultLanguageView(nextInfo);
      const keep3dView =
        nextInfo.supports3d && (showCadView || props.initialVisualizerSubview === "3d" || props.initialView === "3d");
      if (keep3dView || nextDefaultView.view === "3d") {
        setShowCadView(true);
        setShowResultsView(false);
        setShowAnalysisView(false);
      } else if (nextDefaultView.view === "diagram") {
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(false);
      } else if (nextDefaultView.view === "simulation") {
        setShowCadView(false);
        setShowResultsView(true);
        setShowAnalysisView(false);
      } else if (nextDefaultView.view === "inspector") {
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(true);
      } else if (nextDefaultView.view === "code") {
        setView(View.CODE);
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(false);
      }

      const currentVal = editorRef.current?.getValue() || props.initialCode || "";
      const isDefaultOrEmpty =
        !currentVal.trim() ||
        currentVal === prevInfo.defaultCode ||
        EDITOR_LANGUAGES.some((l) => l.defaultCode === currentVal);
      const nextCode = isDefaultOrEmpty ? nextInfo.defaultCode : currentVal;

      if (editorRef.current && nextCode !== currentVal) {
        editorRef.current.setValue(nextCode);
      }
      setLastLoadedContent(nextCode);
      lastSyncedCodeRef.current = nextCode;
      didOpen(nextUri, nextCode, nextInfo.id);
      setSelectedTreeClassName(null);
      setContextVersion((v) => v + 1);
      props.onDialectChange?.(nextInfo.id);
    },
    [
      dialect,
      instanceDocPrefix,
      props.initialCode,
      props.initialView,
      props.initialVisualizerSubview,
      props.onDialectChange,
      showCadView,
    ],
  );

  const [detectedDialectHint, setDetectedDialectHint] = useState<{
    slug: string;
    name: string;
    reason: string;
  } | null>(null);
  const [isEditorDragOver, setIsEditorDragOver] = useState(false);

  const handleEditorPaste = useCallback(
    (pastedText: string, fullText: string) => {
      if (pastedText.length < 24 && fullText.length < 40) return;
      const match = detectPolyglotLanguage(pastedText) ?? detectPolyglotLanguage(fullText);
      if (!match) return;
      const targetInfo = getLanguageInfo(match.slug);
      if (targetInfo.id !== dialect) {
        setDetectedDialectHint({
          slug: targetInfo.id,
          name: targetInfo.name,
          reason: match.reason,
        });
      } else {
        setDetectedDialectHint(null);
      }
    },
    [dialect],
  );

  const acceptDetectedDialect = useCallback(() => {
    if (!detectedDialectHint) return;
    const targetSlug = detectedDialectHint.slug;
    setDetectedDialectHint(null);
    handleSelectDialect(targetSlug);
  }, [detectedDialectHint, handleSelectDialect]);

  const handleWorkspaceFileDrop = useCallback(
    async (files: File[], canvasDrop?: { x: number; y: number }) => {
      if (!files || files.length === 0) return;
      const batch = files.slice(0, 8);
      const activeModelName = selectedTreeClassName || documentModels[0]?.name || "";
      const activeShortName = activeModelName.split(".").pop() || activeModelName;

      const applySingleFileToEditor = (text: string, fileName: string, detectedSlug?: string, reason?: string) => {
        const targetInfo = getLanguageInfo(detectedSlug ?? dialect);
        const targetUri = `${instanceDocPrefix}.${getLanguageExtension(targetInfo.id)}`;

        if (targetInfo.id !== dialect) {
          didClose(documentUriRef.current);
          setDialectState(targetInfo.id);
          setSidecarContent(undefined);
          setDrillDownPath([]);
          setDiagramType(targetInfo.diagramTypes?.[0]?.id ?? "diagram");
          if (targetInfo.defaultView === "3d" || (targetInfo.supports3d && !targetInfo.supportsDiagram)) {
            setShowCadView(true);
            setShowResultsView(false);
          } else if (targetInfo.supportsDiagram) {
            setShowCadView(false);
          }
          props.onDialectChange?.(targetInfo.id);
        }

        setLoadedCodeOverride(text);
        if (editorRef.current) {
          editorRef.current.setValue(text);
        }
        setLastLoadedContent(text);
        lastSyncedCodeRef.current = text;
        didOpen(targetUri, text, targetInfo.id);
        setContextVersion((v) => v + 1);
        setDetectedDialectHint(null);
        props.onCodeChange?.(text);
        toast.info(reason ? `Loaded ${fileName} (${reason})` : `Loaded ${fileName}`);
      };

      for (let i = 0; i < batch.length; i++) {
        const file = batch[i]!;
        try {
          if (isBinaryFmuFile(file)) {
            if (file.size > MAX_FMU_DROP_BYTES) {
              toast.warning(`FMU '${file.name}' exceeds 50 MB limit.`);
              continue;
            }
            const bytes = new Uint8Array(await file.arrayBuffer());
            const base64 = uint8ArrayToBase64(bytes);
            const cleanName = file.name.replace(/\.fmu$/i, "") || "ImportedFmu";
            const targetUri = `${embedRootPrefix}/${cleanName}.mo`;
            const res = await importFmuArchive(cleanName, base64, { targetUri });
            if (!res.ok || !res.source) {
              toast.error(`Failed to import FMU '${file.name}': ${res.error || "Unknown error"}`);
              continue;
            }

            const wrapperClassName = res.className || res.modelName || cleanName;
            const leafName = wrapperClassName.split(".").pop() || cleanName;
            const wrapperFileName = `${leafName}.mo`;
            const wrapperUri = `${embedRootPrefix}/${wrapperFileName}`;

            await didOpen(wrapperUri, res.source, "modelica");
            syncedProjectFilesRef.current.set(wrapperFileName, { uri: wrapperUri, text: res.source });
            setContextVersion((v) => v + 1);

            const backendLabel = res.backend ? ` [${res.backend}]` : "";

            if (canvasDrop && dialect === "modelica") {
              props.onUpdateProjectFile?.(wrapperFileName, res.source, { select: false });
              enqueueDiagramAction({
                type: "addComponent",
                className: wrapperClassName,
                x: canvasDrop.x + i * 40,
                y: canvasDrop.y,
              });
              toast.info(`Imported ${file.name}${backendLabel} & added '${wrapperClassName}' to canvas`);
            } else if (props.onUpdateProjectFile) {
              props.onUpdateProjectFile(wrapperFileName, res.source, { select: i === 0 });
              toast.info(`Imported ${file.name}${backendLabel} as ${wrapperFileName}`);
            } else {
              applySingleFileToEditor(res.source, wrapperFileName, "modelica", `FMU wrapper${backendLabel}`);
            }
            continue;
          }

          if (file.size > MAX_TEXT_DROP_BYTES) {
            toast.warning(`Dropped file '${file.name}' is too large (> 5 MB).`);
            continue;
          }

          const droppedText = await file.text();
          const isMo = file.name.trim().toLowerCase().endsWith(".mo");

          if (isMo) {
            const cleanRelName = file.name.replace(/^\/+/, "");
            const fileUri = `${embedRootPrefix}/${cleanRelName}`;
            await didOpen(fileUri, droppedText, "modelica");
            syncedProjectFilesRef.current.set(cleanRelName, { uri: fileUri, text: droppedText });
            setContextVersion((v) => v + 1);

            if (canvasDrop && dialect === "modelica") {
              props.onUpdateProjectFile?.(cleanRelName, droppedText, { select: false });
              const droppable = extractModelicaDroppableClass(droppedText);
              const droppableLeaf = droppable?.className.split(".").pop() || "";
              const isSelf =
                droppable &&
                (droppable.className === activeModelName || (droppableLeaf && droppableLeaf === activeShortName));
              if (droppable && !isSelf) {
                enqueueDiagramAction({
                  type: "addComponent",
                  className: droppable.className,
                  x: canvasDrop.x + i * 40,
                  y: canvasDrop.y,
                });
                toast.info(`Added ${cleanRelName} to workspace & inserted '${droppable.className}'`);
              } else {
                toast.info(`Added ${cleanRelName} to workspace`);
              }
            } else if (props.onUpdateProjectFile) {
              props.onUpdateProjectFile(cleanRelName, droppedText, { select: i === 0 });
              toast.info(`Added ${cleanRelName} to workspace`);
            } else {
              applySingleFileToEditor(droppedText, file.name, "modelica", "Modelica");
            }
            continue;
          }

          const match = detectPolyglotLanguage(droppedText, file.name);
          const targetInfo = getLanguageInfo(match?.slug ?? dialect);
          if (props.onUpdateProjectFile) {
            const cleanRelName = file.name.replace(/^\/+/, "");
            const fileUri = `${embedRootPrefix}/${cleanRelName}`;
            await didOpen(fileUri, droppedText, targetInfo.id);
            syncedProjectFilesRef.current.set(cleanRelName, { uri: fileUri, text: droppedText });
            setContextVersion((v) => v + 1);
            props.onUpdateProjectFile(cleanRelName, droppedText, { select: !canvasDrop && i === 0 });
            toast.info(match ? `Added ${cleanRelName} (${match.reason})` : `Added ${cleanRelName} to workspace`);
          } else {
            applySingleFileToEditor(droppedText, file.name, match?.slug, match?.reason);
          }
        } catch (err: unknown) {
          toast.error(
            `Failed to read dropped file '${file.name}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    },
    [
      dialect,
      documentModels,
      embedRootPrefix,
      enqueueDiagramAction,
      instanceDocPrefix,
      props.onCodeChange,
      props.onDialectChange,
      props.onUpdateProjectFile,
      selectedTreeClassName,
      toast,
    ],
  );

  const handleEditorDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      setIsEditorDragOver(false);
      void handleWorkspaceFileDrop(Array.from(files));
    },
    [handleWorkspaceFileDrop],
  );

  useEffect(() => {
    if (!resolvedInitialDialect) return;
    const canonical = getLanguageInfo(resolvedInitialDialect).id;
    if (canonical !== dialect) {
      handleSelectDialect(canonical);
    }
  }, [resolvedInitialDialect, dialect, handleSelectDialect]);

  const loadClass = async (className: string, kind?: string) => {
    if (!className || className.startsWith("__") || kind === "package" || kind === "loading-package") {
      return;
    }

    // Fast path: if selecting a top-level class already defined in the active document, switch to it directly
    if (!className.includes(".") && documentModels.some((m) => m.name === className)) {
      setSelectedTreeClassName(className);
      setDrillDownPath([]);
      setSelectedComponent(null);
      setSelectedComponentProperties(null);
      setShowResultsView(false);
      if (view === View.DIAGRAM || isSplit(view)) {
        setTimeout(() => {
          diagramEditorRef.current?.fitContent();
        }, 100);
      }
      return;
    }

    if (loadingClassRef.current === className) {
      return;
    }
    loadingClassRef.current = className;

    // Store the name so the diagram tab auto-selects if it's a model/block
    if (kind === "model" || kind === "block") {
      pendingModelNameRef.current = className;
    } else {
      pendingModelNameRef.current = null;
    }

    try {
      const { getClassSource } = await import("./util/lsp-bridge");
      const {
        content: fetchedContent,
        uri: sourceUri,
        error,
      } = (await getClassSource(className)) as {
        content: string | null;
        uri?: string | undefined;
        error?: string | undefined;
      };
      if (fetchedContent) {
        const lowerUri = (sourceUri || "").toLowerCase();
        const targetDialect =
          lowerUri.endsWith(".sysml") ||
          lowerUri.endsWith(".sysml2") ||
          lowerUri.endsWith(".kerml") ||
          lowerUri.startsWith("sysml2:")
            ? "sysml2"
            : "modelica";
        const targetUri = `${instanceDocPrefix}.${getLanguageExtension(targetDialect)}`;

        if (dialect !== targetDialect) {
          didClose(documentUriRef.current);
          setDialectState(targetDialect);
          setSidecarContent(undefined);
          setDiagramType(getLanguageInfo(targetDialect).diagramTypes?.[0]?.id ?? "diagram");
          props.onDialectChange?.(targetDialect);
        }

        setLoadedCodeOverride(fetchedContent);
        if (editorRef.current) {
          editorRef.current.setValue(fetchedContent);
        }
        setLastLoadedContent(fetchedContent);
        lastLoadedContentRef.current = fetchedContent;
        lastSyncedCodeRef.current = fetchedContent;
        setDrillDownPath([]);
        setSelectedComponent(null);
        setSelectedComponentProperties(null);
        setShowResultsView(false);

        didOpen(targetUri, fetchedContent, targetDialect);
        codeEditorRef.current?.sync();
        const primaryClassName = className.split(".").pop() || className;
        setSelectedTreeClassName(primaryClassName);
        setContextVersion((v) => v + 1);
        props.onClassLoaded?.(fetchedContent, className, targetDialect);
        props.onCodeChange?.(fetchedContent);

        if (view === View.DIAGRAM || isSplit(view)) {
          setTimeout(() => {
            diagramEditorRef.current?.fitContent();
          }, 150);
        }
      } else if (error) {
        console.warn("Failed to fetch source for %s:", className, error);
      }
    } catch (e) {
      console.error("Error loading source for %s:", className, e);
    } finally {
      if (loadingClassRef.current === className) {
        loadingClassRef.current = null;
      }
    }
  };

  const loadClassRef = useRef(loadClass);
  loadClassRef.current = loadClass;

  const handleLoadStarterExample = useCallback(
    (exampleCode: string, exampleTitle?: string, exampleFiles?: Record<string, string>, exampleActiveFile?: string) => {
      const resolvedActiveFile =
        exampleFiles && Object.keys(exampleFiles).length > 0
          ? (exampleActiveFile ?? Object.keys(exampleFiles)[0])
          : undefined;
      const resolvedCode =
        exampleFiles && resolvedActiveFile ? (exampleFiles[resolvedActiveFile] ?? exampleCode) : exampleCode;
      if (!resolvedCode) return;
      setLoadedCodeOverride(resolvedCode);
      if (editorRef.current) {
        editorRef.current.setValue(resolvedCode);
      }
      setLastLoadedContent(resolvedCode);
      lastLoadedContentRef.current = resolvedCode;
      lastSyncedCodeRef.current = resolvedCode;
      setDrillDownPath([]);
      setSelectedComponent(null);
      setSelectedComponentProperties(null);
      setShowResultsView(false);

      const targetUri = documentUriRef.current;
      didOpen(targetUri, resolvedCode, dialect);
      codeEditorRef.current?.sync();
      const primary = dialect === "modelica" || !dialect ? null : (exampleTitle ?? null);
      setSelectedTreeClassName(primary);
      setContextVersion((v) => v + 1);
      props.onClassLoaded?.(
        resolvedCode,
        exampleTitle || primary || "StarterModel",
        dialect,
        exampleFiles,
        resolvedActiveFile,
      );
      props.onCodeChange?.(resolvedCode);
    },
    [dialect, props.onClassLoaded, props.onCodeChange],
  );

  const handleLoadExampleSource = useCallback(
    (exampleSource: string, exampleDialect: string, exampleUri?: string) => {
      if (!exampleSource) return;
      const nextInfo = getLanguageInfo(exampleDialect || dialect);
      const dialectChanged = nextInfo.id !== dialect;
      if (dialectChanged) {
        const prevUri = `${instanceDocPrefix}.${getLanguageExtension(dialect)}`;
        didClose(prevUri);
        setDialectState(nextInfo.id);
        setSidecarContent(undefined);
        setDiagramType(nextInfo.diagramTypes?.[0]?.id ?? "diagram");
        props.onDialectChange?.(nextInfo.id);
      }

      setXRayTokenHeat(null);
      setLoadedCodeOverride(exampleSource);
      if (editorRef.current) {
        editorRef.current.setValue(exampleSource);
      }
      setLastLoadedContent(exampleSource);
      lastLoadedContentRef.current = exampleSource;
      lastSyncedCodeRef.current = exampleSource;
      setDrillDownPath([]);
      setSelectedComponent(null);
      setSelectedComponentProperties(null);
      setShowResultsView(false);

      const targetUri = dialectChanged
        ? `${instanceDocPrefix}.${getLanguageExtension(nextInfo.id)}`
        : documentUriRef.current;
      didOpen(targetUri, exampleSource, nextInfo.id);
      codeEditorRef.current?.sync();

      const fileLabel = exampleUri
        ?.split("/")
        .pop()
        ?.replace(/\.[^.]+$/, "");
      const primary = nextInfo.id === "modelica" || !nextInfo.id ? null : (fileLabel ?? null);
      setSelectedTreeClassName(primary);
      setContextVersion((v) => v + 1);
      props.onClassLoaded?.(exampleSource, fileLabel || primary || "ScrubberExample", nextInfo.id);
      props.onCodeChange?.(exampleSource);
    },
    [dialect, instanceDocPrefix, setDiagramType, props.onDialectChange, props.onClassLoaded, props.onCodeChange],
  );

  const handleTreeSelect = useCallback((className: string, kind?: string) => {
    if (!className || className.startsWith("__") || kind === "package" || kind === "loading-package") {
      return;
    }
    const currentEditorVal = editorRef.current?.getValue();
    const isDefaultOrEmpty =
      currentEditorVal === undefined ||
      !currentEditorVal.trim() ||
      EDITOR_LANGUAGES.some((l) => l.defaultCode === currentEditorVal);
    const isBufferDirty =
      currentEditorVal !== undefined && !isDefaultOrEmpty && currentEditorVal !== lastLoadedContentRef.current;

    if (isBufferDirty) {
      setPendingSelection(className);
      setDirtyDialogOpen(true);
      return;
    }
    loadClassRef.current(className, kind);
  }, []);

  const handleTreeHighlight = useCallback((name: string | null) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("msnet:highlight-component", { detail: { name } }));
    }
  }, []);

  useEffect(() => {
    if (props.embed) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      const currentVal = editorRef.current?.getValue();
      const baseline = lastLoadedContentRef.current ?? props.initialCode;
      if (currentVal !== undefined && baseline !== undefined && currentVal !== baseline) {
        event.preventDefault();
        event.returnValue = "";
        return "";
      }
      return undefined;
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [props.embed, props.initialCode]);

  // Clear diagram selection, drill-down, and cached diagram data when switching dialect or document
  const prevDiagramScopeKeyRef = useRef(`${dialect}\0${documentUri}`);
  useEffect(() => {
    const scopeKey = `${dialect}\0${documentUri}`;
    if (prevDiagramScopeKeyRef.current === scopeKey) return;
    prevDiagramScopeKeyRef.current = scopeKey;
    lastDiagramTargetKeyRef.current = "";
    lastDiagramRequestSigRef.current = "";
    setSelectedComponent(null);
    setSelectedComponentProperties(null);
    setIsPropertiesLoading(false);
    setDrillDownPath([]);
    setDiagramData(null);
  }, [dialect, documentUri]);

  // Fetch diagram data via LSP when selected component, diagram type, or file changes
  const isDiagramPaneVisible =
    (view === View.DIAGRAM || isSplit(view)) && !showCadView && !showResultsView && !showAnalysisView;
  useEffect(() => {
    const langInfo = getLanguageInfo(dialect);
    const requiresClassName = dialect === "modelica" || dialect === "modelscript";
    const effectiveClassName = requiresClassName ? selectedTreeClassName : null;
    if (!isDiagramPaneVisible) {
      setIsDiagramLoading(false);
      if (waitingForInitialDiagramRef.current) {
        finishInitialLoading();
      }
      return;
    }
    if (!langInfo.supportsDiagram || (requiresClassName && !effectiveClassName)) {
      setDiagramData(null);
      setIsDiagramLoading(false);
      if (!langInfo.supportsDiagram && waitingForInitialDiagramRef.current) {
        finishInitialLoading();
      }
      return;
    }

    let cancelled = false;
    const targetKey = `${documentUri}|${dialect}|${effectiveClassName ?? ""}|${diagramType}`;
    const isTargetSwitch = lastDiagramTargetKeyRef.current !== targetKey;
    lastDiagramTargetKeyRef.current = targetKey;

    if (isTargetSwitch) {
      setDiagramData(null);
      setIsDiagramLoading(true);
      setSelectedComponent(null);
      setSelectedComponentProperties(null);
      setIsPropertiesLoading(false);
    } else if (!diagramDataRef.current || diagramDataRef.current.isLoading) {
      setIsDiagramLoading(true);
    }

    const currentCode = editorRef.current?.getValue() ?? lastLoadedContentRef.current ?? content;
    const psseOptsSig = dialect === "psse" ? JSON.stringify(psseDiagramOptions ?? null) : "";
    const requestSig = `${targetKey}|${sidecarContent ?? ""}|${psseOptsSig}|${currentCode.length}:${currentCode}`;
    if (
      !requiresClassName &&
      !isTargetSwitch &&
      lastDiagramRequestSigRef.current === requestSig &&
      diagramDataRef.current &&
      !diagramDataRef.current.isLoading
    ) {
      setIsDiagramLoading(false);
      if (waitingForInitialDiagramRef.current) {
        finishInitialLoading();
      }
      return;
    }
    lastDiagramRequestSigRef.current = requestSig;

    getDiagramData(
      documentUri,
      effectiveClassName || undefined,
      diagramType,
      sidecarContent,
      currentCode,
      dialect === "psse" ? psseDiagramOptions : undefined,
    )
      .then((data) => {
        if (cancelled) return;
        setDiagramData(data);
        if (data?.isLoading) {
          lastDiagramRequestSigRef.current = "";
          setIsDiagramLoading(true);
          setTimeout(() => {
            if (!cancelled) {
              setContextVersion((v) => v + 1);
            }
          }, 150);
        } else {
          setIsDiagramLoading(false);
          if (waitingForInitialDiagramRef.current) {
            finishInitialLoading();
          }
        }
      })
      .catch((e) => {
        console.error("Failed to fetch diagram data:", e);
        if (cancelled) return;
        lastDiagramRequestSigRef.current = "";
        setDiagramData(null);
        setIsDiagramLoading(false);
        if (waitingForInitialDiagramRef.current) {
          finishInitialLoading();
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    documentUri,
    dialect,
    selectedTreeClassName,
    diagramType,
    sidecarContent,
    contextVersion,
    psseDiagramOptions,
    isDiagramPaneVisible,
    finishInitialLoading,
  ]);

  useEffect(() => {
    if (showCadView && isCadLoading) {
      cadLoadingSeenScopeRef.current = currentScopeKey;
    }
  }, [showCadView, isCadLoading, currentScopeKey]);

  // Automatically fall back to Code view when a single-pane Diagram or 3D view has nothing to render
  useEffect(() => {
    const langInfo = getLanguageInfo(dialect);
    const fallbackTarget = shouldFallbackEmptyVisualToCode({
      isSingleDiagramView: view === View.DIAGRAM,
      isSplitView: isSplit(view),
      showCadView,
      showResultsView,
      showAnalysisView,
      supportsDiagram: Boolean(langInfo.supportsDiagram),
      supports3d: Boolean(langInfo.supports3d),
      isDiagramLoading,
      isCadLoading,
      cadLoadingSettledForScope: cadLoadingSeenScopeRef.current === currentScopeKey || !langInfo.supports3d,
      diagramData: diagramData as (Partial<DiagramData> & Record<string, unknown>) | null,
      registryDiagramSvgUrl: props.registryDiagramUrl,
      cadComponents,
      externalCadComponents: props.externalCadComponents,
      vtkBuffer,
      currentScopeKey,
      autoFallbackDoneScope: autoFallbackDoneScopeRef.current,
      userExplicitViewScope: userExplicitViewScopeRef.current,
    });
    if (!fallbackTarget) return;
    autoFallbackDoneScopeRef.current = currentScopeKey;
    if (fallbackTarget === "3d") {
      setShowCadView(false);
    }
    setView(View.CODE);
  }, [
    view,
    showCadView,
    showResultsView,
    showAnalysisView,
    dialect,
    isDiagramLoading,
    isCadLoading,
    diagramData,
    props.registryDiagramUrl,
    cadComponents,
    props.externalCadComponents,
    vtkBuffer,
    currentScopeKey,
  ]);

  const handleFlatten = async () => {
    try {
      const result = await (await import("./util/lsp-bridge")).flatten(selectedTreeClassName ?? "", documentUri);
      if (result.text) {
        setFlattenedCode(result.text);
        setFlattenDialogOpen(true);
      } else if (result.error) {
        toast.error("Failed to flatten model: " + result.error);
      }
    } catch (e) {
      console.error("Flattening failed:", e);
      toast.error("Failed to flatten model: " + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleAutoLayout = useCallback(async () => {
    const applied = await diagramEditorRef.current?.layout();
    if (applied) {
      const isMac = typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/i.test(navigator.platform);
      toast.info(`Auto-layout applied (${isMac ? "⌘Z" : "Ctrl+Z"} to undo)`);
    }
  }, [toast]);

  useEditorToolbarActions({
    dialect,
    documentUri,
    view,
    setView,
    setShowResultsView,
    setShowCadView,
    setShowAnalysisView,
    setFlattenedCode,
    setFlattenDialogOpen,
    editorRef,
    lastLoadedContent,
    selectedComponent,
    enqueueDiagramAction,
    handleAutoLayout,
    handleFlatten,
    handleInsertStencilSnippet,
    handleRunOnDemandLints,
    handleSelectComponent,
    handleSimulate,
    toast,
  });

  const handleNewModel = useCallback(
    (e?: React.MouseEvent) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
      clearPendingDraft();
      const defaultCode = getLanguageInfo(dialect).defaultCode;
      setLoadedCodeOverride(defaultCode);
      if (editorRef.current) {
        editorRef.current.setValue(defaultCode);
      }
      setLastLoadedContent(defaultCode);
      setSidecarContent(undefined);
      didOpen(documentUri, defaultCode, dialect);
      setSelectedTreeClassName(null);
      setContextVersion((v) => v + 1);
    },
    [clearPendingDraft, dialect, documentUri],
  );

  const handleSaveModel = useCallback(async () => {
    const currentContent = editor?.getValue() || "";
    clearPendingDraft();
    setLastLoadedContent(currentContent);
    lastLoadedContentRef.current = currentContent;
    props.onSave?.(currentContent);
    const ext = getLanguageExtension(dialect);
    let filename = `model.${ext}`;
    if ((dialect === "modelica" || dialect === "modelscript") && codeEditorRef.current) {
      const synced = await codeEditorRef.current.sync();
      const firstNamed = Array.isArray(synced) ? (synced[0] as { name?: string } | undefined) : undefined;
      if (firstNamed?.name) {
        filename = `${firstNamed.name}.${ext}`;
      }
    }
    if (filename === `model.${ext}`) {
      const nameMatch = /(?:model|package|block|class|connector|record|function)\s+([A-Za-z_]\w*)/.exec(currentContent);
      if (nameMatch?.[1]) {
        filename = `${nameMatch[1]}.${ext}`;
      }
    }
    const blob = new Blob([currentContent], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [clearPendingDraft, editor, props, dialect]);

  const handleExecuteCodeLensCommand = useCallback(
    (commandId: string): boolean => {
      const splitMode =
        props.splitOrientation === "rows" ||
        (props.splitOrientation !== "columns" && windowWidth < 960 && windowHeight >= 560)
          ? View.SPLIT_ROWS
          : View.SPLIT_COLUMNS;

      const openInspectorSubtab = (subtab: "domain" | "thread" | "rtm") => {
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(true);
        if (isNarrow) {
          setView(View.DIAGRAM);
        } else {
          setView((prev) => (prev === View.CODE ? splitMode : prev));
        }
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("msnet:select-inspector-subtab", { detail: { subtab } }));
        }
      };

      if (commandId === "modelscript.openRawWorkbench" || /^modelscript\.open[A-Z]\w*Workbench$/.test(commandId)) {
        openInspectorSubtab("domain");
        return true;
      }
      if (commandId === "modelscript.openDiagram") {
        setShowCadView(false);
        setShowResultsView(false);
        setShowAnalysisView(false);
        if (isNarrow) {
          setView(View.DIAGRAM);
        } else {
          setView((prev) => (prev === View.CODE ? splitMode : prev));
        }
        return true;
      }
      if (commandId === "modelscript.openSimulationView") {
        setShowCadView(false);
        setShowResultsView(true);
        setShowAnalysisView(false);
        if (isNarrow) {
          setView(View.DIAGRAM);
        } else {
          setView((prev) => (prev === View.CODE ? splitMode : prev));
        }
        return true;
      }
      if (commandId === "modelscript.openContractExplorer") {
        openInspectorSubtab("rtm");
        return true;
      }
      if (commandId === "modelscript.openThreadExplorer") {
        openInspectorSubtab("thread");
        return true;
      }
      return false;
    },
    [isNarrow, props.splitOrientation, windowWidth, windowHeight],
  );

  const isModelScriptEditorRoute =
    typeof window !== "undefined" &&
    (window.location.pathname.startsWith("/editor") ||
      window.location.pathname.startsWith("/editor") ||
      window.location.pathname.startsWith("/sketch") ||
      window.location.pathname.startsWith("/editor"));
  const isFloatingWorkspace =
    !isNarrow && !props.embed && Boolean(props.hideCenterFloatingToolbar || isModelScriptEditorRoute);
  const isFloatingEmbedCanvas =
    !isNarrow &&
    Boolean(props.embed && props.floatingEmbedPanels) &&
    !showResultsView &&
    !showAnalysisView &&
    (view === View.DIAGRAM || showCadView);
  const effectiveFloatingWorkspace = isFloatingWorkspace || isFloatingEmbedCanvas;
  const floatingTopOffset = props.embed ? 12 : 72;
  const isFullScreenSplitCanvas = isFloatingWorkspace && isSplit(view);
  const isNonCaeInpDialect = ["epanet", "swmm", "chemkin", "doe2", "apdl", "gamess"].includes(dialect);
  const isCaeDocument =
    dialect === "fea" ||
    dialect === "cfd" ||
    (!isNonCaeInpDialect && /\.(inp|bdf|dat|fem|su2|cfg|foam)$/i.test(props.activeFileName || "")) ||
    Boolean(vtkBuffer);
  const isLive3dCaeMounted = isCaeDocument && showCadView && !showAnalysisView && !props.isVrMode && view !== View.CODE;
  const diagnosticsBottomOffset =
    !isNarrow && !props.embed
      ? 12 + (isDiagnosticsExpanded ? diagnosticsPanelHeight : COLLAPSED_DIAGNOSTICS_HEIGHT) + 12
      : 12;
  const aiPanelWidth = 380;
  const isAiDockedDesktop = hasModelScriptAi && !props.embed && isAiOpen && !isNarrow;
  const floatingRightOffset = isAiDockedDesktop ? 12 + aiPanelWidth + 12 : 12;
  const floatingCardShadow =
    colorMode === "dark"
      ? "0 1px 0 rgba(255, 255, 255, 0.04) inset, 0 16px 40px -8px rgba(0, 0, 0, 0.56)"
      : "0 1px 0 rgba(255, 255, 255, 0.8) inset, 0 10px 32px rgba(15, 23, 42, 0.10), 0 2px 6px rgba(15, 23, 42, 0.05)";
  const showParameterRibbonVisible =
    Boolean(props.showParameterRibbon) && ribbonParams.length > 0 && view !== View.CODE && !showAnalysisView;
  const showEmbedCodeToolbar = Boolean(props.embed && !props.hideCenterFloatingToolbar && view === View.CODE);
  const embedLangInfo = getLanguageInfo(dialect);
  const embedSupports3d = Boolean(
    embedLangInfo.supports3d || cadComponents.length > 0 || (props.externalCadComponents?.length ?? 0) > 0 || vtkBuffer,
  );
  const embedCodeTabs: Array<{
    id: "diagram" | "simulation" | "3d" | "inspector" | "code";
    label: string;
    icon: Icon;
  }> = [
    ...(embedLangInfo.supportsDiagram
      ? [{ id: "diagram" as const, label: translations.diagram, icon: WorkflowIcon }]
      : []),
    ...(embedLangInfo.supportsSimulation
      ? [{ id: "simulation" as const, label: translations.simulation, icon: PulseIcon }]
      : []),
    ...(embedSupports3d
      ? [
          {
            id: "3d" as const,
            label: cadComponents.length > 0 || vtkBuffer ? `3D (${cadComponents.length || 1})` : "3D",
            icon: StackIcon,
          },
        ]
      : []),
    {
      id: "inspector" as const,
      label:
        embedLangInfo.id === "owl2"
          ? "Reasoner & Axioms"
          : embedLangInfo.id === "sysml2"
            ? "Requirements"
            : "Inspector",
      icon: TableIcon,
    },
    { id: "code" as const, label: "Code", icon: CodeIcon },
  ];
  const isEmbedSimulating = simulationStatus?.status === "pending" || simulationStatus?.status === "processing";

  return (
    <EditorI18nProvider language={language}>
      <LiveSimulationContext.Provider value={liveSimulationContextValue}>
        <PreviousSimulationResultContext.Provider value={previousSimulationContextValue}>
          <div
            className="d-flex flex-column"
            dir={language === "ar" ? "rtl" : "ltr"}
            onDragOver={(e) => {
              if (e.dataTransfer?.types?.includes("Files")) {
                e.preventDefault();
              }
            }}
            onDrop={(e) => {
              const files = e.dataTransfer?.files;
              if (!files || files.length === 0) return;
              e.preventDefault();
              e.stopPropagation();
              setIsEditorDragOver(false);
              void handleWorkspaceFileDrop(Array.from(files));
            }}
            style={{
              height: "100%",
              width: "100%",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              position: "relative",
            }}
          >
            {!props.isVrMode && (showHypergraphOverlay || isStudioActive) && (
              <div style={{ flexShrink: 0, zIndex: 25 }}>
                <ZonotopeGeneratorRibbon
                  colorMode={colorMode}
                  sourceCode={editorValue || content}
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
                  onViolatingSymbolsChange={setZonotopeViolatingSymbols}
                />
              </div>
            )}

            <div
              className="d-flex flex-1"
              style={{
                display: "flex",
                flex: 1,
                flexDirection: "row",
                minHeight: 0,
                minWidth: 0,
                width: "100%",
                height: "100%",
                overflow: "hidden",
                position: "relative",
                padding: isNarrow || isFloatingWorkspace || props.embed ? 0 : 8,
                gap: isNarrow || isFloatingWorkspace || props.embed ? 0 : 8,
                backgroundColor: "var(--ms-bg-alt, var(--color-canvas-default, #ffffff))",
                boxSizing: "border-box",
              }}
            >
              {!props.isVrMode && (
                <WorkbenchPaneErrorBoundary
                  panelName="Sidebar"
                  resetKey={documentUri}
                  fallbackStyle={
                    effectiveFloatingWorkspace
                      ? {
                          position: "absolute",
                          top: isFloatingEmbedCanvas ? 12 : props.sidebarFullHeight ? 12 : floatingTopOffset,
                          left: 12,
                          bottom: 12,
                          width: treeWidth,
                          zIndex: 30,
                        }
                      : { width: isNarrow ? "100%" : treeWidth, flex: "0 0 auto" }
                  }
                >
                  <EditorLeftSidebar
                    treeVisible={treeVisible}
                    setTreeVisible={setTreeVisibleAndNotify}
                    onCloseMobileDrawer={() => setTreeVisibleAndNotify(false)}
                    isNarrow={isNarrow}
                    treeWidth={treeWidth}
                    setTreeWidth={(nextWidth) => {
                      const maxTree =
                        windowWidth >= 768 ? Math.min(600, Math.max(200, windowWidth - 320 - propertiesWidth)) : 600;
                      const clampedWidth = Math.max(200, Math.min(maxTree, nextWidth));
                      setTreeWidth(clampedWidth);
                      props.onSidebarLayoutChange?.({ visible: treeVisible, width: clampedWidth });
                    }}
                    colorMode={colorMode}
                    showResultsView={view !== View.CODE && showResultsView}
                    translations={translations}
                    libraryFilter={libraryFilter}
                    setLibraryFilter={setLibraryFilter}
                    isSearchExpanded={isSearchExpanded}
                    setIsSearchExpanded={setIsSearchExpanded}
                    isSearching={isSearching}
                    inputRef={inputRef}
                    addLibraryButtonRef={addLibraryButtonRef}
                    onOpenAddLibrary={() => {
                      setAddLibraryViewMode("libraries");
                      setIsAddLibraryOpen(true);
                    }}
                    onOpenAddComponent={() => {
                      setAddLibraryViewMode("components");
                      setIsAddLibraryOpen(true);
                    }}
                    documentUri={documentUri}
                    debouncedFilter={debouncedFilter}
                    onTreeSelect={handleTreeSelect}
                    onTreeHighlight={handleTreeHighlight}
                    contextVersion={contextVersion}
                    language={dialect}
                    diagramData={diagramData}
                    selectedComponent={selectedComponent}
                    onSelectComponent={handleSelectComponent}
                    simulationVariables={simulationVariables}
                    selectedSimulationVariables={selectedSimulationVariables}
                    onToggleSimulationVariable={handleToggleSimulationVariable}
                    simulationParameters={simulationParameters}
                    parameterOverrides={parameterOverrides}
                    onParameterChange={handleParameterChange}
                    onParameterReset={handleParameterReset}
                    sweepState={sweepState}
                    onSweepChange={setSweepState}
                    ensembleConfig={ensembleConfig}
                    onEnsembleChange={setEnsembleConfig}
                    experimentOverrides={experimentOverrides}
                    onExperimentOverrideChange={handleExperimentOverrideChange}
                    onExperimentOverrideReset={handleExperimentOverrideReset}
                    cachedSimulator={cachedSimulator}
                    onSimulate={handleSimulate}
                    onOpenCloud={() => setIsCloudModalOpen(true)}
                    isSimulating={simulationStatus?.status === "pending" || simulationStatus?.status === "processing"}
                    floating={effectiveFloatingWorkspace}
                    floatingTopOffset={isFloatingEmbedCanvas ? 12 : props.sidebarFullHeight ? 12 : floatingTopOffset}
                    embed={Boolean(props.embed)}
                    hideProjectFiles={Boolean(props.hideProjectFilesInSidebar)}
                    projectFiles={
                      props.projectFiles ?? { [`model.${getLanguageInfo(dialect || "modelica").ext || "mo"}`]: content }
                    }
                    activeFileName={
                      props.activeFileName ?? `model.${getLanguageInfo(dialect || "modelica").ext || "mo"}`
                    }
                    onSelectProjectFile={props.onSelectProjectFile}
                    onAddProjectFile={props.onAddProjectFile}
                    onOpenNewModelModal={props.onOpenNewModelModal ?? (() => setIsOpenFileDialogOpen(true))}
                    isLoadingModel={props.isLoadingModel}
                    onRemoveProjectFile={props.onRemoveProjectFile}
                    onRenameProjectFile={props.onRenameProjectFile}
                    onMoveProjectFile={props.onMoveProjectFile}
                    fileDiagnosticCounts={fileDiagnosticCounts}
                    dirtyFiles={props.dirtyFiles}
                    preferCadTree={
                      showCadView ||
                      dialect === "scad" ||
                      dialect === "step" ||
                      dialect === "urdf" ||
                      dialect === "stl" ||
                      dialect === "obj"
                    }
                    cadTree={{
                      featureNodes: scadFeatureTree,
                      featureOverrides: scadFeatureOverrides,
                      selectedFeatureId: selectedCadFeatureId,
                      onSelectFeature: (node) => {
                        setSelectedCadFeatureId(node.id);
                        const monacoEditor = editorRef.current ?? editor;
                        if (monacoEditor) {
                          monacoEditor.revealLineInCenter?.(node.line);
                          monacoEditor.setPosition?.({ lineNumber: node.line, column: 1 });
                        }
                      },
                      onToggleFeatureSuppress: (id) => {
                        setScadFeatureOverrides((prev) => {
                          const nextSuppressed = new Set(prev.suppressedIds);
                          if (nextSuppressed.has(id)) nextSuppressed.delete(id);
                          else nextSuppressed.add(id);
                          const nextGhost = new Set(prev.ghostIds);
                          nextGhost.delete(id);
                          return {
                            suppressedIds: nextSuppressed,
                            isolatedId: prev.isolatedId === id ? null : prev.isolatedId,
                            ghostIds: nextGhost,
                          };
                        });
                      },
                      onToggleFeatureIsolate: (id) => {
                        setScadFeatureOverrides((prev) => {
                          const nextIsolated = prev.isolatedId === id ? null : id;
                          const nextSuppressed = new Set(prev.suppressedIds);
                          if (nextIsolated) nextSuppressed.delete(id);
                          return {
                            suppressedIds: nextSuppressed,
                            isolatedId: nextIsolated,
                            ghostIds: prev.ghostIds,
                          };
                        });
                      },
                      onToggleFeatureGhost: (id) => {
                        setScadFeatureOverrides((prev) => {
                          const nextGhost = new Set(prev.ghostIds);
                          if (nextGhost.has(id)) nextGhost.delete(id);
                          else nextGhost.add(id);
                          const nextSuppressed = new Set(prev.suppressedIds);
                          nextSuppressed.delete(id);
                          return {
                            suppressedIds: nextSuppressed,
                            isolatedId: prev.isolatedId,
                            ghostIds: nextGhost,
                          };
                        });
                      },
                      onResetFeatureOverrides: () => setScadFeatureOverrides(EMPTY_SCAD_FEATURE_OVERRIDES),
                      cadComponents,
                      partOverrides: cadPartOverrides,
                      selectedPartName: selectedComponent,
                      onSelectPart: (name) => {
                        setSelectedComponent(name);
                        if (name) props.onCadPartSelect?.(name);
                      },
                      onUpdatePartOverride: (name, patch) => {
                        setCadPartOverrides((prev) => ({
                          ...prev,
                          [name]: { ...(prev[name] ?? {}), ...patch },
                        }));
                      },
                      onIsolatePart: (name) => {
                        setCadPartOverrides((prev) => {
                          const allOthersHidden = cadComponents
                            .filter((c) => c.name !== name)
                            .every((c) => prev[c.name]?.visible === false);
                          if (allOthersHidden) return {};
                          const next: Record<string, CadPartOverride> = {};
                          for (const c of cadComponents) {
                            next[c.name] = { ...(prev[c.name] ?? {}), visible: c.name === name };
                          }
                          return next;
                        });
                      },
                      onResetPartOverrides: () => setCadPartOverrides({}),
                    }}
                    caeTreePortalActive={isLive3dCaeMounted}
                    onCaeTreePortalRef={setCaeTreePortalEl}
                    caeFallbackSource={isCaeDocument && !isLive3dCaeMounted ? editorValue || content : undefined}
                    onCaeRevealLine={handleRevealLine}
                    onCaeSwitchTo3dAndRun={() => {
                      setShowCadView(true);
                      setShowAnalysisView(false);
                      setShowResultsView(false);
                      if (view === View.CODE) setView(View.DIAGRAM);
                    }}
                  />
                </WorkbenchPaneErrorBoundary>
              )}

              <div
                style={
                  effectiveFloatingWorkspace
                    ? {
                        display: "contents",
                      }
                    : {
                        display: "flex",
                        flex: 1,
                        flexDirection: "column",
                        minHeight: 0,
                        minWidth: 0,
                        height: "100%",
                        overflow: "hidden",
                        position: "relative",
                        gap: isNarrow || props.embed ? 0 : 8,
                      }
                }
              >
                <div
                  className={`d-flex flex-1 ${view === View.SPLIT_ROWS ? "flex-column" : ""}`}
                  ref={splitContainerRef}
                  style={
                    isFloatingWorkspace && isSplit(view) && !isFullScreenSplitCanvas
                      ? {
                          display: "flex",
                          position: "absolute",
                          top: 72,
                          left: treeVisible ? treeWidth + 24 : 12,
                          right: floatingRightOffset,
                          bottom: diagnosticsBottomOffset,
                          flexDirection: view === View.SPLIT_ROWS ? "column" : "row",
                          minHeight: 0,
                          minWidth: 0,
                          overflow: "hidden",
                          gap: 12,
                        }
                      : {
                          display: "flex",
                          flex: 1,
                          flexDirection: view === View.SPLIT_ROWS ? "column" : "row",
                          minHeight: 0,
                          minWidth: 0,
                          height: effectiveFloatingWorkspace ? "100%" : undefined,
                          overflow: "hidden",
                          position: effectiveFloatingWorkspace ? "absolute" : "relative",
                          inset: effectiveFloatingWorkspace ? 0 : undefined,
                          gap: isNarrow ? 0 : isSplit(view) && !isFullScreenSplitCanvas ? 4 : 0,
                        }
                  }
                >
                  {/* Visualizer Pane (Diagram / 3D / Simulation / Inspector on the left in split view) */}
                  <WorkbenchPaneErrorBoundary
                    panelName={
                      showResultsView
                        ? "Simulation"
                        : showCadView
                          ? "3D Viewport"
                          : showAnalysisView
                            ? "Inspector"
                            : "Diagram"
                    }
                    resetKey={`${dialect}:${documentUri}:${view}:${showResultsView}:${showCadView}:${showAnalysisView}`}
                  >
                    <DiagramReadOnlyContext.Provider value={Boolean(props.readOnly)}>
                      <EditorVisualizerPane
                        isLoadingModel={props.isLoadingModel}
                        view={view}
                        isNarrow={isNarrow}
                        splitRatio={splitRatio}
                        nestedModels={nestedModels}
                        selectedModelIndex={selectedModelIndex}
                        setSelectedModelIndex={setSelectedModelIndex}
                        setSelectedTreeClassName={setSelectedTreeClassName}
                        colorMode={colorMode}
                        translations={translations}
                        dialect={dialect}
                        diagramType={diagramType}
                        setDiagramType={setDiagramType}
                        vtkBuffer={vtkBuffer}
                        editorValue={editorValue}
                        drillDownPath={drillDownPath}
                        onDrillUp={handleDrillUp}
                        onDrillRoot={handleDrillRoot}
                        onNodeDoubleClick={handleNodeDoubleClick}
                        onRevealLine={handleRevealLine}
                        onInsertStencilSnippet={handleInsertStencilSnippet}
                        showResultsView={showResultsView}
                        setShowResultsView={setShowResultsView}
                        showCadView={showCadView}
                        setShowCadView={setShowCadView}
                        cadComponents={cadComponents}
                        externalCadComponents={props.externalCadComponents}
                        externalVerificationOverlay={props.externalVerificationOverlay}
                        externalGhostPoseSamples={props.externalGhostPoseSamples}
                        isCadLoading={isCadLoading}
                        cadCameraTour={cadCameraTour}
                        cadCallouts={cadCallouts}
                        pcbSolderMaskColor={pcbSolderMaskColor}
                        onChangePcbSolderMaskColor={setPcbSolderMaskColor}
                        pcbDetailLevel={pcbDetailLevel}
                        onChangePcbDetailLevel={setPcbDetailLevel}
                        pcbHeatmapEnabled={pcbHeatmapEnabled}
                        onTogglePcbHeatmap={() => setPcbHeatmapEnabled((prev) => !prev)}
                        pcbAnalysisMode={pcbAnalysisMode}
                        onChangePcbAnalysisMode={setPcbAnalysisMode}
                        pcbTargetNets={pcbTargetNets}
                        onChangePcbTargetNets={setPcbTargetNets}
                        pcbAvailableNets={pcbAvailableNets}
                        gdtOverlay={gdtOverlay}
                        animationMode={animationMode}
                        animationControllerRef={animationControllerRef}
                        externalAnimationController={props.externalAnimationController}
                        enableCadDirectEditing={props.enableCadDirectEditing}
                        diagramEditorRef={diagramEditorRef}
                        diagramData={diagramData}
                        psseDiagramOptions={psseDiagramOptions}
                        onPsseDiagramOptionsChange={setPsseDiagramOptions}
                        selectedTreeClassName={selectedTreeClassName}
                        selectedComponent={selectedComponent}
                        setSelectedComponent={(name) => {
                          setSelectedComponent(name);
                          if (name) props.onCadPartSelect?.(name);
                        }}
                        isDiagramLoading={isDiagramLoading}
                        setIsDiagramLoading={setIsDiagramLoading}
                        handleSelectComponent={handleSelectComponent}
                        enqueueDiagramAction={enqueueDiagramAction}
                        onResetSpatialCooldown={onResetSpatialCooldown}
                        onDiagramUndo={onDiagramUndo}
                        onDiagramRedo={onDiagramRedo}
                        editor={editor}
                        editorRef={editorRef}
                        isSpatialEditPending={isSpatialEditPending}
                        propertiesWidth={propertiesWidth}
                        setPropertiesWidth={(nextWidth) => {
                          const maxProps =
                            windowWidth >= 768 ? Math.min(600, Math.max(180, windowWidth - 320 - treeWidth)) : 600;
                          setPropertiesWidth(Math.max(180, Math.min(maxProps, nextWidth)));
                        }}
                        selectedComponentProperties={selectedComponentProperties}
                        isPropertiesLoading={isPropertiesLoading}
                        diagnosticsBottomOffset={diagnosticsBottomOffset}
                        expectedComponentNameRef={expectedComponentNameRef}
                        handleSaveCadBindings={handleSaveCadBindings}
                        handleCommitCadGizmoDelta={(payload) => {
                          if (props.externalCadComponents && props.onExternalCadGizmoCommit) {
                            props.onExternalCadGizmoCommit(payload);
                          } else {
                            handleCommitCadGizmoDelta(payload);
                          }
                        }}
                        handleCommitCadDimensionDelta={handleCommitCadDimensionDelta}
                        handleCommitCadFaceTag={handleCommitCadFaceTag}
                        handleCommitCadAssemblyJoint={handleCommitCadAssemblyJoint}
                        handleCommitCadPushPull={handleCommitCadPushPull}
                        handleCommitCadEdgeBlend={handleCommitCadEdgeBlend}
                        handleCommitCadShell={handleCommitCadShell}
                        handleCommitCadDeleteFace={handleCommitCadDeleteFace}
                        handlePromoteStepToMsx={handlePromoteStepToMsx}
                        handleCommitCadSketch={handleCommitCadSketch}
                        handleCommitCadPattern={handleCommitCadPattern}
                        handleToggleSuppressCadFeature={handleToggleSuppressCadFeature}
                        handleUpdateCadParameter={handleUpdateCadParameter}
                        handleEditCadFeature={handleEditCadFeature}
                        handleCommitCadMate={handleCommitCadMate}
                        handleCommitCadHole={handleCommitCadHole}
                        handleCommitCadMirror={handleCommitCadMirror}
                        handleCommitCadDraft={handleCommitCadDraft}
                        cadParameters={cadParameters}
                        cadRollbackIndex={cadRollbackIndex}
                        onChangeCadRollbackIndex={setCadRollbackIndex}
                        cadFeatureTree={scadFeatureTree}
                        simulationVariables={simulationVariables || []}
                        selectedSimulationVariables={selectedSimulationVariables}
                        cosimDataSource={cosimDataSource}
                        setCosimDataSource={setCosimDataSource}
                        handleReplaySession={handleReplaySession}
                        localSimulationData={localSimulationData}
                        pscadComplianceReport={pscadComplianceReport}
                        pscadExports={pscadExports}
                        sweepResults={sweepResults}
                        ensembleResult={ensembleResult}
                        syncedTime={syncedSimTime}
                        onSelectTime={handleSelectEnsembleTime}
                        onApplyWorstParams={handleApplyWorstParams}
                        simulationStatus={simulationStatus}
                        amplSolveResult={amplSolveResult}
                        handleVariablesLoaded={handleVariablesLoaded}
                        treeVisible={treeVisible}
                        setTreeVisible={setTreeVisible}
                        setView={setView}
                        onAutoLayout={handleAutoLayout}
                        onSimulate={handleSimulate}
                        onOpenCloudModal={() => setIsCloudModalOpen(true)}
                        onFlatten={handleFlatten}
                        embed={Boolean(props.embed)}
                        hasParameterRibbon={showParameterRibbonVisible}
                        hideCenterFloatingToolbar={props.hideCenterFloatingToolbar}
                        showAnalysisView={showAnalysisView}
                        setShowAnalysisView={setShowAnalysisView}
                        documentUri={documentUri}
                        projectFiles={props.projectFiles}
                        activeFileName={props.activeFileName}
                        onSelectProjectFile={props.onSelectProjectFile}
                        onUpdateProjectFile={props.onUpdateProjectFile}
                        onApplySourceCode={(nextCode) => {
                          setLoadedCodeOverride(nextCode);
                          if (editorRef.current && editorRef.current.getValue() !== nextCode) {
                            editorRef.current.setValue(nextCode);
                          }
                          setLastLoadedContent(nextCode);
                          lastSyncedCodeRef.current = nextCode;
                          void didChange(documentUriRef.current, nextCode);
                          if (props.activeFileName) {
                            props.onUpdateProjectFile?.(props.activeFileName, nextCode);
                          }
                          props.onCodeChange?.(nextCode);
                          setContextVersion((v) => v + 1);
                        }}
                        onFileDrop={(files, x, y) => {
                          void handleWorkspaceFileDrop(files, { x, y });
                        }}
                        loadingProgress={loadingProgress}
                        registryDiagramUrl={props.registryDiagramUrl}
                        registryClassMeta={props.registryClassMeta}
                        onLoadStarterExample={handleLoadStarterExample}
                        isSplitActive={isSplit(view)}
                        canSplit={props.canSplit ?? true}
                        splitOrientation={props.splitOrientation}
                        isVrMode={props.isVrMode}
                        onVrModeChange={props.onVrModeChange}
                        vrQuickEditOpen={vrQuickEditOpen}
                        onToggleVrQuickEdit={() => setVrQuickEditOpen((prev) => !prev)}
                        cadPartOverrides={cadPartOverrides}
                        onCadPartOverridesChange={setCadPartOverrides}
                        diagnostics={mergedEditorDiagnostics.map((m) => ({
                          severity:
                            m.severity >= 8
                              ? ("error" as const)
                              : m.severity >= 4
                                ? ("warning" as const)
                                : ("info" as const),
                          line: m.startLineNumber,
                          message: m.message,
                        }))}
                        treeWidth={treeWidth}
                        onSelectView={(target) => {
                          if (target === "diagram" || target === "3d") {
                            userExplicitViewScopeRef.current = currentScopeKey;
                          }
                          if (props.onViewChange) {
                            props.onViewChange(target);
                          } else {
                            applyViewMode(target);
                          }
                        }}
                        showHypergraphOverlay={showHypergraphOverlay}
                        onToggleHypergraphOverlay={setShowHypergraphOverlay}
                        computeDial={computeDial}
                        onChangeComputeDial={setComputeDial}
                        onXRayTokenHeatChange={setXRayTokenHeat}
                        onLoadExampleSource={handleLoadExampleSource}
                        caeTreePortalTarget={isLive3dCaeMounted ? caeTreePortalEl : null}
                        zonotopeWorkbenchState={zonotopeState}
                        hypergraphRecord={hypergraphRecord}
                        onSelectZonotopeGroup={handleSelectZonotopeGroup}
                        onAddZonotopeOverride={handleAddZonotopeOverride}
                        onAddZonotopeConstraint={handleAddZonotopeConstraint}
                        onToggleFaultGenerator={handleToggleFaultGenerator}
                        onUpdateZonotopeBudgets={handleUpdateZonotopeBudgets}
                        onClearPendingOverrides={handleClearPendingOverrides}
                        onWorstCaseXiChange={setWorstCaseXiByGroupId}
                        onStudioActiveChange={setIsStudioActive}
                        requestedInspectorSubtab={requestedInspectorSubtab}
                        trainingStudioContext={props.trainingStudioContext}
                        zonotopeViolatingComponents={zonotopeViolatingSymbols}
                        onChangeCadToleranceFraction={handleChangeCadToleranceFraction}
                        cameraSyncGroup={props.cameraSyncGroup}
                        floatingEmbedCanvas={isFloatingEmbedCanvas}
                        floatingRightInset={
                          isFloatingEmbedCanvas
                            ? (props.floatingRightInset ?? 0) + (showCadView ? readmeRightInset : 0)
                            : 0
                        }
                        onToggleSplit={
                          props.onToggleSplit ??
                          (() => {
                            if (isSplit(view)) {
                              setView(View.DIAGRAM);
                            } else {
                              const splitMode =
                                props.splitOrientation === "rows" ||
                                (props.splitOrientation !== "columns" && windowWidth < 960 && windowHeight >= 560)
                                  ? View.SPLIT_ROWS
                                  : View.SPLIT_COLUMNS;
                              setView(splitMode);
                            }
                          })
                        }
                      />
                    </DiagramReadOnlyContext.Provider>
                  </WorkbenchPaneErrorBoundary>

                  {/* Split Resizer */}
                  {!props.isVrMode && isSplit(view) && !isNarrow && (
                    <EditorResizeHandle
                      orientation={view === View.SPLIT_COLUMNS ? "vertical" : "horizontal"}
                      ariaLabel="Resize split panes"
                      ariaValueNow={Math.round(splitRatio * 100)}
                      ariaValueMin={20}
                      ariaValueMax={80}
                      isDragging={isSplitResizerDragging}
                      style={{
                        width: view === View.SPLIT_COLUMNS ? 8 : isFullScreenSplitCanvas ? "auto" : "100%",
                        height: view === View.SPLIT_ROWS ? 8 : isFullScreenSplitCanvas ? "auto" : "100%",
                        marginLeft: view === View.SPLIT_COLUMNS && !isFullScreenSplitCanvas ? -4 : 0,
                        marginRight: view === View.SPLIT_COLUMNS && !isFullScreenSplitCanvas ? -4 : 0,
                        marginTop: view === View.SPLIT_ROWS && !isFullScreenSplitCanvas ? -4 : 0,
                        marginBottom: view === View.SPLIT_ROWS && !isFullScreenSplitCanvas ? -4 : 0,
                        position: isFullScreenSplitCanvas ? "absolute" : "relative",
                        ...(isFullScreenSplitCanvas && view === View.SPLIT_COLUMNS
                          ? {
                              top: floatingTopOffset,
                              bottom: diagnosticsBottomOffset,
                              left: `max(${treeVisible ? treeWidth + 24 - 4 : 8}px, calc(${splitRatio * 100}% - 4px))`,
                            }
                          : isFullScreenSplitCanvas && view === View.SPLIT_ROWS
                            ? {
                                left: treeVisible ? treeWidth + 24 : 12,
                                right: floatingRightOffset,
                                top: `max(${Math.max(8, floatingTopOffset - 4)}px, calc(${splitRatio * 100}% - 4px))`,
                              }
                            : {}),
                        zIndex: isFullScreenSplitCanvas ? 25 : 10,
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                          e.preventDefault();
                          setSplitRatio((prev) => Math.max(0.2, Number((prev - 0.05).toFixed(2))));
                        } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                          e.preventDefault();
                          setSplitRatio((prev) => Math.min(0.8, Number((prev + 0.05).toFixed(2))));
                        } else if (e.key === "Home") {
                          e.preventDefault();
                          setSplitRatio(0.2);
                        } else if (e.key === "End") {
                          e.preventDefault();
                          setSplitRatio(0.8);
                        }
                      }}
                      onDoubleClick={() => {
                        setSplitRatio(DEFAULT_SPLIT_RATIO);
                      }}
                      onTouchStart={() => {
                        isDraggingSplit.current = true;
                        setIsSplitResizerDragging(true);
                        document.body.style.userSelect = "none";
                      }}
                      onTouchMove={(e) => {
                        if (!isDraggingSplit.current || !splitContainerRef.current) return;
                        const touch = e.touches[0];
                        if (!touch) return;
                        const rect = splitContainerRef.current.getBoundingClientRect();
                        if (view === View.SPLIT_COLUMNS) {
                          const x = touch.clientX - rect.left;
                          const ratio = Math.min(0.8, Math.max(0.2, x / rect.width));
                          setSplitRatio(ratio);
                        } else {
                          const y = touch.clientY - rect.top;
                          const ratio = Math.min(0.8, Math.max(0.2, y / rect.height));
                          setSplitRatio(ratio);
                        }
                      }}
                      onTouchEnd={() => {
                        isDraggingSplit.current = false;
                        setIsSplitResizerDragging(false);
                        document.body.style.userSelect = "";
                      }}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        isDraggingSplit.current = true;
                        setIsSplitResizerDragging(true);
                        const onMouseMove = (ev: MouseEvent) => {
                          if (!isDraggingSplit.current || !splitContainerRef.current) return;
                          const rect = splitContainerRef.current.getBoundingClientRect();
                          if (view === View.SPLIT_COLUMNS) {
                            const x = ev.clientX - rect.left;
                            const ratio = Math.min(0.8, Math.max(0.2, x / rect.width));
                            setSplitRatio(ratio);
                          } else {
                            const y = ev.clientY - rect.top;
                            const ratio = Math.min(0.8, Math.max(0.2, y / rect.height));
                            setSplitRatio(ratio);
                          }
                        };
                        const onMouseUp = () => {
                          isDraggingSplit.current = false;
                          setIsSplitResizerDragging(false);
                          document.removeEventListener("mousemove", onMouseMove);
                          document.removeEventListener("mouseup", onMouseUp);
                          document.body.style.cursor = "";
                          document.body.style.userSelect = "";
                        };
                        document.addEventListener("mousemove", onMouseMove);
                        document.addEventListener("mouseup", onMouseUp);
                        document.body.style.cursor = view === View.SPLIT_COLUMNS ? "col-resize" : "row-resize";
                        document.body.style.userSelect = "none";
                      }}
                    />
                  )}

                  {/* Code Editor (on the right in split view, or translucent Quick-Edit overlay in VR mode) */}
                  <div
                    data-testid={
                      props.isVrMode && vrQuickEditOpen ? "vr-quick-edit-overlay" : "modelscript-code-editor-pane"
                    }
                    onDragOver={(e) => {
                      if (e.dataTransfer?.types?.includes("Files")) {
                        e.preventDefault();
                        e.stopPropagation();
                        setIsEditorDragOver(true);
                      }
                    }}
                    onDragLeave={() => setIsEditorDragOver(false)}
                    onDrop={handleEditorDrop}
                    style={
                      props.isVrMode && vrQuickEditOpen
                        ? {
                            display: "flex",
                            position: "fixed",
                            zIndex: 39,
                            top: 76,
                            bottom: 76,
                            right: view === View.CODE ? "50%" : 16,
                            transform: view === View.CODE ? "translateX(50%)" : undefined,
                            width: view === View.CODE ? "min(780px, calc(100vw - 48px))" : "min(520px, 44vw)",
                            flexDirection: "column",
                            minWidth: 0,
                            minHeight: 0,
                            borderRadius: 12,
                            border: "1px solid rgba(99, 102, 241, 0.45)",
                            boxShadow: "0 20px 56px rgba(0, 0, 0, 0.55)",
                            backdropFilter: "blur(14px)",
                            WebkitBackdropFilter: "blur(14px)",
                            overflow: "hidden",
                            backgroundColor:
                              colorMode === "dark" ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.94)",
                          }
                        : {
                            display: !props.isVrMode && (view === View.CODE || isSplit(view)) ? "flex" : "none",
                            flex: isNarrow ? 1 : isSplit(view) ? "none" : 1,
                            position:
                              (isFloatingWorkspace && view === View.CODE) || isFullScreenSplitCanvas
                                ? "absolute"
                                : showEmbedCodeToolbar
                                  ? "relative"
                                  : undefined,
                            zIndex: isFullScreenSplitCanvas ? 20 : undefined,
                            top:
                              (isFloatingWorkspace && view === View.CODE) ||
                              (isFullScreenSplitCanvas && view === View.SPLIT_COLUMNS)
                                ? floatingTopOffset
                                : isFullScreenSplitCanvas && view === View.SPLIT_ROWS
                                  ? `max(${floatingTopOffset}px, calc(${splitRatio * 100}% + 6px))`
                                  : undefined,
                            left:
                              (isFloatingWorkspace && view === View.CODE) ||
                              (isFullScreenSplitCanvas && view === View.SPLIT_ROWS)
                                ? treeVisible
                                  ? treeWidth + 24
                                  : 12
                                : isFullScreenSplitCanvas && view === View.SPLIT_COLUMNS
                                  ? `max(${treeVisible ? treeWidth + 24 : 12}px, calc(${splitRatio * 100}% + 6px))`
                                  : undefined,
                            right:
                              (isFloatingWorkspace && view === View.CODE) || isFullScreenSplitCanvas
                                ? floatingRightOffset
                                : undefined,
                            bottom:
                              (isFloatingWorkspace && view === View.CODE) || isFullScreenSplitCanvas
                                ? diagnosticsBottomOffset
                                : undefined,
                            width:
                              (isFloatingWorkspace && view === View.CODE) || isFullScreenSplitCanvas
                                ? "auto"
                                : isNarrow
                                  ? "100%"
                                  : isSplit(view) && view === View.SPLIT_COLUMNS
                                    ? `${(1 - splitRatio) * 100}%`
                                    : isSplit(view)
                                      ? undefined
                                      : "100%",
                            height:
                              (isFloatingWorkspace && view === View.CODE) || isFullScreenSplitCanvas
                                ? "auto"
                                : isNarrow
                                  ? "100%"
                                  : isSplit(view) && view === View.SPLIT_ROWS
                                    ? `${(1 - splitRatio) * 100}%`
                                    : "100%",
                            flexDirection: "column",
                            minWidth: 0,
                            minHeight: 0,
                            outline: isEditorDragOver ? "2px dashed var(--ms-brand, #0891b2)" : "none",
                            outlineOffset: -2,
                            borderRadius: isNarrow || props.embed ? 0 : 8,
                            border:
                              isNarrow || props.embed
                                ? "none"
                                : isFloatingWorkspace
                                  ? "1px solid var(--ms-border, rgba(15, 23, 42, 0.12))"
                                  : "1px solid var(--borderColor-muted, var(--ms-divider))",
                            boxShadow: isFloatingWorkspace ? floatingCardShadow : undefined,
                            overflow: "hidden",
                            backgroundColor: "var(--ms-bg, var(--color-canvas-default, #ffffff))",
                            paddingTop: showEmbedCodeToolbar ? 52 : undefined,
                          }
                    }
                  >
                    {showEmbedCodeToolbar && (
                      <div
                        data-testid="embed-code-floating-toolbar"
                        style={{
                          position: "absolute",
                          top: 12,
                          left: 12,
                          maxWidth: isNarrow ? "calc(100% - 176px)" : "calc(100% - 24px)",
                          zIndex: 100,
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          overflowX: "auto",
                          scrollbarWidth: "none",
                          boxSizing: "border-box",
                          padding: isNarrow ? "4px 6px" : "6px 10px",
                          borderRadius: 12,
                          backgroundColor: "var(--ms-surface-glass)",
                          backdropFilter: "blur(12px)",
                          boxShadow:
                            colorMode === "dark"
                              ? "0 4px 24px rgba(0, 0, 0, 0.5), 0 0 0 1px var(--borderColor-muted, var(--ms-divider))"
                              : "0 4px 24px rgba(0, 0, 0, 0.1), 0 0 0 1px var(--borderColor-muted, var(--ms-divider))",
                        }}
                      >
                        <SegmentedControl
                          aria-label="Center Pane View"
                          size="small"
                          variant="default"
                          onChange={(i) => {
                            const targetTab = embedCodeTabs[i];
                            if (!targetTab || targetTab.id === "code") return;
                            if (targetTab.id === "diagram") {
                              userExplicitViewScopeRef.current = currentScopeKey;
                              setShowResultsView(false);
                              setShowCadView(false);
                              setShowAnalysisView(false);
                              setView(View.DIAGRAM);
                            } else if (targetTab.id === "simulation") {
                              setShowResultsView(true);
                              setShowCadView(false);
                              setShowAnalysisView(false);
                              setView(View.DIAGRAM);
                            } else if (targetTab.id === "3d") {
                              userExplicitViewScopeRef.current = currentScopeKey;
                              setShowResultsView(false);
                              setShowCadView(true);
                              setShowAnalysisView(false);
                              setView(View.DIAGRAM);
                            } else if (targetTab.id === "inspector") {
                              setShowResultsView(false);
                              setShowCadView(false);
                              setShowAnalysisView(true);
                              setView(View.DIAGRAM);
                            }
                          }}
                        >
                          {embedCodeTabs.map((tab) => (
                            <SegmentedControl.Button key={tab.id} selected={tab.id === "code"} leadingVisual={tab.icon}>
                              {tab.label}
                            </SegmentedControl.Button>
                          ))}
                        </SegmentedControl>
                        {embedLangInfo.supportsSimulation && (
                          <button
                            type="button"
                            data-testid="embed-code-toolbar-simulate-btn"
                            onClick={handleSimulate}
                            disabled={isEmbedSimulating}
                            title="Run simulation"
                            aria-label={isEmbedSimulating ? "Simulating…" : "Run simulation"}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              height: 26,
                              padding: "0 9px",
                              borderRadius: 999,
                              border: "none",
                              background: "var(--ms-brand, #0891b2)",
                              color: "#ffffff",
                              fontSize: 11,
                              fontWeight: 600,
                              cursor: isEmbedSimulating ? "wait" : "pointer",
                              opacity: isEmbedSimulating ? 0.65 : 1,
                              whiteSpace: "nowrap",
                              flexShrink: 0,
                            }}
                          >
                            {isEmbedSimulating ? <SyncIcon className="spin" size={11} /> : <PlayIcon size={11} />}
                            <span>{isEmbedSimulating ? "Running…" : "Run"}</span>
                          </button>
                        )}
                      </div>
                    )}
                    {props.isVrMode && vrQuickEditOpen && (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "6px 12px",
                          fontSize: 11.5,
                          fontWeight: 600,
                          background: "rgba(99, 102, 241, 0.14)",
                          borderBottom: "1px solid rgba(99, 102, 241, 0.28)",
                          color: colorMode === "dark" ? "#e2e8f0" : "#1e293b",
                        }}
                      >
                        <span>Quick Edit · Live Sync to VR</span>
                        <button
                          type="button"
                          data-testid="vr-quick-edit-done"
                          onClick={() => setVrQuickEditOpen(false)}
                          style={{
                            padding: "3px 9px",
                            borderRadius: 6,
                            border: "1px solid rgba(99, 102, 241, 0.45)",
                            background: "rgba(99, 102, 241, 0.22)",
                            color: "inherit",
                            fontSize: 11,
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Done (Esc)
                        </button>
                      </div>
                    )}
                    {detectedDialectHint && (
                      <div
                        role="status"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "6px 10px",
                          fontSize: 12,
                          background: colorMode === "dark" ? "rgba(8, 145, 178, 0.16)" : "rgba(8, 145, 178, 0.1)",
                          borderBottom: `1px solid ${colorMode === "dark" ? "rgba(56, 189, 248, 0.35)" : "rgba(8, 145, 178, 0.3)"}`,
                          color: colorMode === "dark" ? "#e2e8f0" : "#0f172a",
                        }}
                      >
                        <span>
                          Detected <strong>{detectedDialectHint.name}</strong> ({detectedDialectHint.reason}).
                        </span>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <button
                            type="button"
                            onClick={acceptDetectedDialect}
                            style={{
                              padding: "3px 9px",
                              fontSize: 11,
                              fontWeight: 600,
                              borderRadius: 6,
                              border: "none",
                              cursor: "pointer",
                              background: "var(--ms-brand, #0891b2)",
                              color: "#ffffff",
                            }}
                          >
                            Switch to {detectedDialectHint.name}
                          </button>
                          <button
                            type="button"
                            aria-label="Dismiss dialect suggestion"
                            onClick={() => setDetectedDialectHint(null)}
                            style={{
                              padding: "2px 6px",
                              fontSize: 13,
                              lineHeight: 1,
                              borderRadius: 4,
                              border: "none",
                              background: "transparent",
                              color: "inherit",
                              cursor: "pointer",
                              opacity: 0.75,
                            }}
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    )}
                    {(hasMountedCodeEditor || isCodePaneVisible) && (
                      <WorkbenchPaneErrorBoundary panelName="Code Editor" resetKey={`${dialect}:${documentUri}`}>
                        <Suspense fallback={null}>
                          <CodeEditor
                            uri={documentUri}
                            languageId={dialect}
                            ref={codeEditorRef}
                            embed={props.embed ?? false}
                            isNarrow={isNarrow}
                            readOnly={props.readOnly}
                            setEditor={setEditor}
                            content={content}
                            onChange={(nextText) => {
                              handleClearOnDemandLints();
                              pendingCodeEchoesRef.current.push(nextText);
                              if (pendingCodeEchoesRef.current.length > 64) {
                                pendingCodeEchoesRef.current.shift();
                              }
                              scheduleDraftAutosave(nextText);
                              props.onCodeChange?.(nextText);
                            }}
                            onSave={(savedText) => {
                              clearPendingDraft();
                              setLastLoadedContent(savedText);
                              lastLoadedContentRef.current = savedText;
                              props.onSave?.(savedText);
                            }}
                            onParsed={() => {
                              if (dialect !== "modelica" && dialect !== "modelscript") {
                                setContextVersion((v) => v + 1);
                              }
                            }}
                            onPaste={handleEditorPaste}
                            onDiagnostics={handleDiagnosticsChange}
                            onSimulate={handleSimulate}
                            onExecuteCommand={handleExecuteCodeLensCommand}
                            theme={colorMode === "dark" ? "vs-dark" : "light"}
                            externalErrors={
                              simulationStatus?.status === "failed" && simulationStatus.error
                                ? [simulationStatus.error]
                                : []
                            }
                            externalMarkers={activeOnDemandMarkers}
                            showHypergraphOverlay={showHypergraphOverlay}
                            xrayTokenHeat={xrayTokenHeat ?? undefined}
                            zonotopeActiveGroupId={zonotopeState.activeGroupId}
                            zonotopeBrush={zonotopeState.activeBrush}
                            zonotopeScramblePreview={zonotopeState.scramblePreview}
                            onToggleZonotopeScramble={(enabled) =>
                              setZonotopeState((prev) => ({ ...prev, scramblePreview: enabled }))
                            }
                            onAddZonotopeOverride={handleAddZonotopeOverride}
                            onAddZonotopeConstraint={handleAddZonotopeConstraint}
                            onHypergraphRecordChange={setHypergraphRecord}
                          />
                        </Suspense>
                      </WorkbenchPaneErrorBoundary>
                    )}
                  </div>
                </div>
                {!props.isVrMode && !isNarrow && !props.embed && (
                  <WorkbenchPaneErrorBoundary
                    panelName="Diagnostics"
                    resetKey={documentUri}
                    fallbackStyle={
                      isFloatingWorkspace
                        ? {
                            position: "absolute",
                            left: treeVisible ? treeWidth + 24 : 12,
                            right: 12,
                            bottom: 12,
                            zIndex: 30,
                          }
                        : { flexShrink: 0 }
                    }
                  >
                    <EditorDiagnosticsPanel
                      diagnostics={mergedEditorDiagnostics}
                      projectDiagnostics={projectDiagnostics}
                      activeFileName={props.activeFileName}
                      colorMode={colorMode}
                      isFloatingWorkspace={isFloatingWorkspace}
                      treeVisible={treeVisible}
                      treeWidth={treeWidth}
                      isExpanded={isDiagnosticsExpanded}
                      onToggleExpand={handleToggleDiagnostics}
                      panelHeight={diagnosticsPanelHeight}
                      onResizeHeight={setDiagnosticsPanelHeight}
                      onSelectDiagnostic={handleSelectDiagnostic}
                      onRunOnDemandLints={handleRunOnDemandLints}
                      onClearOnDemandLints={handleClearOnDemandLints}
                      isRunningOnDemandLints={isRunningOnDemandLints}
                      hasOnDemandResults={activeOnDemandMarkers.length > 0}
                      onSelectProjectDiagnostic={(fileName, marker) => {
                        if (fileName !== props.activeFileName) {
                          props.onSelectProjectFile?.(fileName);
                          setTimeout(() => handleSelectDiagnostic(marker), 80);
                        } else {
                          handleSelectDiagnostic(marker);
                        }
                      }}
                      onFixWithAi={
                        hasModelScriptAi
                          ? (marker, fileName) => {
                              setAiInitialPrompt(
                                `Please fix this diagnostic in ${fileName || props.activeFileName || "the active file"} at line ${marker.startLineNumber}: ${marker.message}`,
                              );
                              setIsAiOpen(true);
                            }
                          : undefined
                      }
                    />
                  </WorkbenchPaneErrorBoundary>
                )}
              </div>

              {hasModelScriptAi && !props.embed && (
                <WorkbenchPaneErrorBoundary panelName="AI Copilot" resetKey={documentUri}>
                  <Suspense fallback={null}>
                    <EditorAiPanel
                      isOpen={isAiOpen}
                      onClose={() => setIsAiOpen(false)}
                      colorMode={colorMode}
                      floating={isFloatingWorkspace}
                      topOffset={floatingTopOffset}
                      bottomOffset={diagnosticsBottomOffset}
                      isNarrow={isNarrow}
                      width={aiPanelWidth}
                      fileName={props.activeFileName || `model.${getLanguageExtension(dialect)}`}
                      dialect={dialect}
                      diagnostics={formatMonacoMarkers(mergedEditorDiagnostics)}
                      initialPrompt={aiInitialPrompt}
                      onConsumeInitialPrompt={() => setAiInitialPrompt(undefined)}
                      computeDial={computeDial}
                      onChangeComputeDial={setComputeDial}
                      toolHost={
                        {
                          getFileName: () => props.activeFileName || `model.${getLanguageExtension(dialect)}`,
                          getDialect: () => dialect,
                          getCode: () => editor?.getValue() ?? content,
                          getDiagnostics: () => formatMonacoMarkers(mergedEditorDiagnostics),
                          getSelectedComponent: () => selectedTreeClassName || undefined,
                          applyCodeEdit: (nextCode, description) => {
                            const model = editor?.getModel();
                            if (!editor || !model) {
                              setLoadedCodeOverride(nextCode);
                              scheduleDraftAutosave(nextCode);
                              props.onCodeChange?.(nextCode);
                              return true;
                            }
                            editor.executeEdits(description || "modelscript-ai", [
                              { range: model.getFullModelRange(), text: nextCode, forceMoveMarkers: true },
                            ]);
                            return true;
                          },
                          runFlatten: async () => {
                            await handleFlatten();
                            return { ok: true, output: flattenedCode || "Flatten triggered in Editor." };
                          },
                          runSimulate: async () => {
                            await handleSimulate();
                            return {
                              ok: simulationStatus?.status !== "failed",
                              output: simulationStatus?.error
                                ? `Simulation failed: ${simulationStatus.error}`
                                : `Simulation status: ${simulationStatus?.status ?? "completed"}`,
                            };
                          },
                          switchView: (nextView) => {
                            if (nextView === "code") {
                              setView(View.CODE);
                            } else if (nextView === "diagram") {
                              setShowResultsView(false);
                              setShowCadView(false);
                              setShowAnalysisView(false);
                              setView(View.DIAGRAM);
                            } else if (nextView === "split") {
                              setView(View.SPLIT_COLUMNS);
                            } else if (nextView === "simulation") {
                              setShowResultsView(true);
                              setShowCadView(false);
                              setShowAnalysisView(false);
                            } else if (nextView === "3d") {
                              setShowCadView(true);
                              setShowResultsView(false);
                              setShowAnalysisView(false);
                            } else if (nextView === "inspector") {
                              setShowAnalysisView(true);
                              setShowResultsView(false);
                              setShowCadView(false);
                            }
                          },
                          getDiagramSummary: async () => {
                            const diagram = await getDiagramData(documentUri, selectedTreeClassName || undefined);
                            return JSON.stringify(diagram ?? {});
                          },
                        } satisfies EditorToolHost
                      }
                    />
                  </Suspense>
                </WorkbenchPaneErrorBoundary>
              )}
            </div>

            {/* Floating dock */}
            {!props.embed && !props.hideFloatingDock && (
              <EditorFloatingDock
                colorMode={colorMode}
                treeVisible={treeVisible}
                setTreeVisible={setTreeVisible}
                translations={translations}
                dialect={dialect}
                onSelectDialect={handleSelectDialect}
                onNewModel={handleNewModel}
                openFileButtonRef={openFileButtonRef}
                onOpenFile={() => setIsOpenFileDialogOpen(true)}
                onSaveModel={handleSaveModel}
                onAutoLayout={handleAutoLayout}
                view={view}
                setView={setView}
                isNarrow={isNarrow}
                onSimulate={handleSimulate}
                onOpenCloudModal={() => setIsCloudModalOpen(true)}
                onFlatten={handleFlatten}
                onRunOnDemandLints={handleRunOnDemandLints}
                isRunningOnDemandLints={isRunningOnDemandLints}
                shareButtonRef={shareButtonRef}
                isShareDialogOpen={isShareDialogOpen}
                setShareDialogOpen={setShareDialogOpen}
                availableLanguages={availableLanguages}
                language={language}
                setLanguage={setLanguage}
                setContextVersion={setContextVersion}
                isDark={isDark}
                toggleTheme={toggleTheme}
                isAiOpen={isAiOpen}
                onToggleAi={() => setIsAiOpen((v) => !v)}
              />
            )}

            {/* Modals & Dialogs */}
            <EditorModals
              embed={Boolean(props.embed)}
              isShareDialogOpen={isShareDialogOpen}
              setShareDialogOpen={setShareDialogOpen}
              shareButtonRef={shareButtonRef}
              documentModels={documentModels}
              selectedModelIndex={selectedModelIndex}
              selectedTreeClassName={selectedTreeClassName}
              editor={editor}
              translations={translations}
              toast={toast}
              colorMode={colorMode}
              dialect={dialect}
              documentUri={documentUri}
              onSelectDialect={handleSelectDialect}
              onSelectTreeClassName={setSelectedTreeClassName}
              onPlaceComponent={handleInsertStencilSnippet}
              onUpdateProjectFile={props.onUpdateProjectFile}
              onClassLoaded={props.onClassLoaded}
              setLastLoadedContent={setLastLoadedContent}
              parameterOverrides={parameterOverrides}
              isDirtyDialogOpen={isDirtyDialogOpen}
              setDirtyDialogOpen={setDirtyDialogOpen}
              pendingSelection={pendingSelection}
              setPendingSelection={setPendingSelection}
              loadClass={loadClass}
              isOpenFileDialogOpen={isOpenFileDialogOpen}
              setIsOpenFileDialogOpen={setIsOpenFileDialogOpen}
              openFileButtonRef={openFileButtonRef}
              loadingProgress={loadingProgress}
              loadingMessage={loadingMessage}
              isAddLibraryOpen={isAddLibraryOpen}
              setIsAddLibraryOpen={setIsAddLibraryOpen}
              addLibraryInitialViewMode={addLibraryViewMode}
              setContextVersion={setContextVersion}
              isFlattenDialogOpen={isFlattenDialogOpen}
              setFlattenDialogOpen={setFlattenDialogOpen}
              flattenedCode={flattenedCode}
              isCloudModalOpen={isCloudModalOpen}
              setIsCloudModalOpen={setIsCloudModalOpen}
              experimentOverrides={experimentOverrides}
              content={content}
              onCloudResultLoaded={(data) => {
                if (Array.isArray(data?.t) && Array.isArray(data?.y)) {
                  const states: string[] = Array.isArray(data.states) ? data.states : [];
                  const yMatrix = data.y as number[][];
                  const rowMajorY = data.t.map((_: number, tIdx: number) =>
                    yMatrix.map((col: number[]) => col?.[tIdx] ?? 0),
                  );
                  const chartRows: Record<string, number | string>[] = data.t.map((tVal: number, tIdx: number) => {
                    const row: Record<string, number | string> = { time: tVal };
                    states.forEach((st: string, sIdx: number) => {
                      row[st] = rowMajorY[tIdx]?.[sIdx] ?? 0;
                    });
                    return row;
                  });
                  const varNames = states.filter((s: string) => s !== "time");
                  setSimulationVariables(varNames);
                  setSelectedSimulationVariables(varNames.slice(0, 6));
                  setLocalSimulationData(chartRows);
                } else if (Array.isArray(data?.series)) {
                  setLocalSimulationData(data.series);
                }
                setShowResultsView(true);
                setSimulationStatus({ status: "completed", error: null });
                setIsCloudModalOpen(false);
              }}
            />

            {isWorkspaceSymbolOpen && (
              <Suspense fallback={null}>
                <WorkspaceSymbolModal
                  isOpen={isWorkspaceSymbolOpen}
                  onClose={() => setIsWorkspaceSymbolOpen(false)}
                  onSelectSymbol={handleSelectWorkspaceSymbol}
                  colorMode={colorMode}
                />
              </Suspense>
            )}

            {showParameterRibbonVisible && (
              <ParameterSliderRibbon
                parameters={ribbonParams as ParameterRibbonItem[]}
                overrides={parameterOverrides}
                onChange={handleRibbonParamChange}
                onReset={handleRibbonParamReset}
                onSimulate={handleSimulate}
                isSimulating={simulationStatus?.status === "pending" || simulationStatus?.status === "processing"}
                dark={colorMode === "dark"}
                defaultExpanded={props.defaultRibbonExpanded ?? (!props.embed && !props.hideCenterFloatingToolbar)}
                fullWidth={Boolean(props.hideCenterFloatingToolbar || props.embed)}
                maxWidthCss={
                  props.embed && isSplit(view) && view === View.SPLIT_COLUMNS && !isNarrow
                    ? `calc(${splitRatio * 100}% - 24px)`
                    : undefined
                }
                hasFloatingDock={
                  !props.embed &&
                  !props.hideFloatingDock &&
                  !isNarrow &&
                  !(typeof window !== "undefined" && window.location.pathname.startsWith("/editor"))
                }
              />
            )}

            {loadingProgress >= 100 && !props.isLoadingModel && (
              <ReadmeFloatingBubble
                projectFiles={props.projectFiles}
                activeFileName={props.activeFileName}
                dialect={dialect}
                colorMode={colorMode}
                embed={Boolean(props.embed)}
                defaultExpanded={true}
                rightOffset={
                  (isFloatingEmbedCanvas ? (props.floatingRightInset ?? 0) : 0) +
                  (isAiDockedDesktop ? aiPanelWidth + 12 : 0) +
                  16
                }
                bottomOffset={props.embed ? "var(--ms-embed-hud-bottom, 16px)" : Math.max(16, diagnosticsBottomOffset)}
                onExpandedRightInsetChange={setReadmeRightInset}
                onOpenReadme={(fileName) => {
                  props.onSelectProjectFile?.(fileName);
                  if (view !== View.CODE && !isSplit(view)) {
                    setView(View.CODE);
                  }
                }}
                onStartTour={handleStartTour}
              />
            )}

            <EditorFeatureTour
              isOpen={Boolean(activeTourSteps && activeTourSteps.length > 0)}
              steps={activeTourSteps ?? []}
              colorMode={colorMode}
              onClose={() => setActiveTourSteps(null)}
            />

            {lspError && (
              <div
                role="alert"
                style={{
                  position: props.embed ? "absolute" : "fixed",
                  top: 16,
                  left: "50%",
                  transform: "translateX(-50%)",
                  zIndex: 10001,
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  maxWidth: "min(540px, calc(100% - 32px))",
                  padding: "10px 14px",
                  borderRadius: 8,
                  border: "1px solid var(--ms-danger-border, var(--ms-status-fail-border, rgba(248, 81, 73, 0.55)))",
                  backgroundColor: "var(--ms-danger-bg, var(--ms-bg-elv, #1e1e22))",
                  backgroundImage:
                    "linear-gradient(var(--ms-status-fail-bg, rgba(248, 81, 73, 0.14)), var(--ms-status-fail-bg, rgba(248, 81, 73, 0.14)))",
                  color: "var(--ms-danger-fg, var(--ms-status-fail-fg, var(--ms-danger, #ef4444)))",
                  boxShadow: "0 10px 30px rgba(0, 0, 0, 0.35)",
                  fontSize: 13,
                }}
              >
                <span style={{ flex: 1 }}>
                  <strong>Engine error:</strong> {lspError}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setLspError(null);
                    isInitialized.current = false;
                    setLspRetryCount((c) => c + 1);
                  }}
                  style={{
                    padding: "5px 12px",
                    borderRadius: 6,
                    border: "1px solid var(--ms-danger-border, var(--ms-status-fail-border, rgba(248, 81, 73, 0.6)))",
                    backgroundColor: "var(--ms-status-fail-bg, rgba(248, 81, 73, 0.16))",
                    color: "inherit",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                    flexShrink: 0,
                  }}
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLspError(null);
                    finishInitialLoading();
                  }}
                  style={{
                    padding: "5px 12px",
                    borderRadius: 6,
                    border: "1px solid var(--ms-border, rgba(148, 163, 184, 0.45))",
                    backgroundColor: "transparent",
                    color: "inherit",
                    fontSize: 12,
                    fontWeight: 500,
                    cursor: "pointer",
                    flexShrink: 0,
                  }}
                >
                  Continue without engine
                </button>
              </div>
            )}
          </div>
        </PreviousSimulationResultContext.Provider>
      </LiveSimulationContext.Provider>
    </EditorI18nProvider>
  );
}

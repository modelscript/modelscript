// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DynamicBindingConfig, GdtOverlayPayload } from "@modelscript/cad";
import type {
  CadComponent,
  CadParameterItem,
  CalloutPin3D,
  CameraTour,
  CommitAssemblyJointPayload,
  CommitDeleteFacePayload,
  CommitDimensionPayload,
  CommitEdgeBlendPayload,
  CommitFaceTagPayload,
  CommitMatePayload,
  CommitPatternPayload,
  CommitPushPullPayload,
  CommitShellPayload,
  CommitSketchPayload,
  FeatureTimelineEntry,
  GizmoCommitPayload,
} from "@modelscript/cad-viewer";
import type { AnimationController } from "@modelscript/cad-viewer/animation-controller";
import { formatCadPartDisplayName } from "@modelscript/cad-viewer/scad-feature-tree";
import type { EnsembleTubeColorMode } from "@modelscript/cad-viewer/zonotope-3d-geometry";
import type {
  LinearConstraintSpec,
  ZonotopePendingOverride,
  ZonotopeWorkbenchState,
} from "@modelscript/cad-viewer/zonotope-workbench-state";
import type { ComponentPropertyData } from "@modelscript/diagram";
import type { PcbDetailLevel, PcbSolderMaskColor } from "@modelscript/eda/ecad";
import type { SpatialSourceDiffPayload } from "@modelscript/rotunda/spatial-authoring";
import type { RotundaActiveView, RotundaModelEntry } from "@modelscript/rotunda/types";
import type { EnsembleResult } from "@modelscript/simulate";
import type { editor } from "monaco-editor";
import React, { Suspense, useCallback, useMemo, useState } from "react";
import { useEditorFeatureFlag } from "../../../host";
import Spinner from "../../../internal/Spinner";
import { CadPartIcon } from "../../ComponentList";
import { PrimerSelectMenu } from "../../components/PrimerSelectMenu";
import type { DiagramDataProp } from "../../Diagram";
import { isMillingDialect } from "../../hooks/engine-helpers";
import { selectVisibleEnsembleTubes } from "../../util/ensemble-helpers";
import type { DiagramNode, EditorRelationalHypergraphRecord } from "../../util/lsp-bridge";
import { EditorView } from "../types";
import { cadComponentsToRotundaParts, PcbVrFootprintEditorOverlay } from "./PcbVrFootprintEditorOverlay";
import { createSpatialAuthoringHostForDialect } from "./spatial-authoring-adapters";
import { UniversalVrAuthoringOverlay } from "./UniversalVrAuthoringOverlay";
import { UrdfJointSlidersOverlay } from "./UrdfJointSlidersOverlay";
import { UsdTimelineOverlay } from "./UsdTimelineOverlay";

export { isMillingDialect };

const CadViewerPanel = React.lazy(() => import("@modelscript/cad-viewer").then((m) => ({ default: m.CadViewer })));
const EngineeringRotundaPanel = React.lazy(() => import("@modelscript/rotunda/EngineeringRotunda"));
const WorkbenchMillingViewport = React.lazy(() =>
  import("./WorkbenchMillingViewport").then((m) => ({ default: m.WorkbenchMillingViewport })),
);

interface VrRotundaErrorBoundaryProps {
  onExitVr: () => void;
  children: React.ReactNode;
}

class VrRotundaErrorBoundary extends React.Component<
  VrRotundaErrorBoundaryProps,
  { hasError: boolean; message: string }
> {
  override state = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown) {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div
          data-testid="vr-rotunda-error-fallback"
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            padding: 24,
            backgroundColor: "var(--ms-bg-canvas, #050914)",
            color: "var(--ms-text-1, #e2e8f0)",
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 600 }}>VR Spatial Mode encountered a rendering issue</div>
          {this.state.message && (
            <div style={{ fontSize: 12, color: "var(--ms-text-2, #94a3b8)", maxWidth: 420 }}>{this.state.message}</div>
          )}
          <button
            type="button"
            onClick={() => {
              this.setState({ hasError: false, message: "" });
              this.props.onExitVr();
            }}
            style={{
              padding: "6px 14px",
              borderRadius: 8,
              border: "1px solid rgba(56, 189, 248, 0.45)",
              background: "rgba(8, 145, 178, 0.25)",
              color: "#e0f2fe",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Return to 3D View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const isSplitView = (v: EditorView) => v === EditorView.SPLIT_COLUMNS || v === EditorView.SPLIT_ROWS;

const WORKSPACE_EXTENSION_TO_LANGUAGE: ReadonlyArray<readonly [string, string]> = [
  [".sysml", "sysml2"],
  [".cir", "spice"],
  [".sp", "spice"],
  [".spice", "spice"],
  [".scad", "scad"],
  [".usd", "usd"],
  [".usda", "usd"],
  [".step", "step"],
  [".stp", "step"],
  [".qif", "qif"],
  [".urdf", "urdf"],
  [".pscx", "pscad"],
  [".raw", "psse"],
  [".mod", "ampl"],
  [".mo", "modelica"],
  [".kicad_pcb", "kicad"],
  [".kicad_sch", "kicad"],
  [".ato", "atopile"],
  [".gbr", "gerber"],
  [".gerber", "gerber"],
];

function resolveWorkspaceFileLanguage(filePath: string, fallbackDialect?: string): string {
  const lower = filePath.toLowerCase();
  for (const [ext, lang] of WORKSPACE_EXTENSION_TO_LANGUAGE) {
    if (lower.endsWith(ext)) return lang;
  }
  return fallbackDialect || "modelica";
}

export interface Cad3DVisualizerSectionProps {
  embed?: boolean | undefined;
  dialect: string;
  diagramType?: string | undefined;
  setDiagramType?: ((type: string) => void) | undefined;
  view: EditorView;
  showCadView: boolean;
  setShowCadView: (v: boolean) => void;
  showResultsView: boolean;
  setShowResultsView: (v: boolean) => void;
  showAnalysisView: boolean;
  setShowAnalysisView: (v: boolean) => void;
  showVrRotunda: boolean;
  setShowVrRotunda: (v: boolean) => void;
  openVrRotunda: () => void;
  cadComponents: CadComponent[];
  isCadLoading?: boolean | undefined;
  cadCameraTour?: CameraTour | null | undefined;
  cadCallouts?: CalloutPin3D[] | null | undefined;
  pcbSolderMaskColor?: PcbSolderMaskColor | undefined;
  onChangePcbSolderMaskColor?: ((color: PcbSolderMaskColor) => void) | undefined;
  pcbDetailLevel?: PcbDetailLevel | undefined;
  onChangePcbDetailLevel?: ((level: PcbDetailLevel) => void) | undefined;
  pcbHeatmapEnabled?: boolean | undefined;
  onTogglePcbHeatmap?: (() => void) | undefined;
  companionCadComponents: CadComponent[];
  setCompanionCadComponents: React.Dispatch<React.SetStateAction<CadComponent[]>>;
  hasActiveCaeFile: boolean;
  createdCaeStudySource: string | null;
  setCreatedCaeStudySource: React.Dispatch<React.SetStateAction<string | null>>;
  selectedComponent: string | null;
  setSelectedComponent: (comp: string | null) => void;
  handleSelectComponent: (name: string | null, cachedProps?: unknown, isLoading?: boolean) => void;
  selectedComponentProperties: ComponentPropertyData | null;
  colorMode: "dark" | "light";
  animationControllerRef: React.RefObject<AnimationController | null>;
  simulationVariables: string[];
  selectedSimulationVariables: string[];
  onToggleSimulationVariable?: ((variable: string) => void) | undefined;
  localSimulationData: Record<string, number | string>[] | null;
  simulationStatus: {
    status: "pending" | "processing" | "completed" | "failed" | "running" | "error" | "idle";
    error?: string | null | undefined;
    progress?: number | undefined;
    message?: string | undefined;
    jobId?: string | undefined;
  } | null;
  handleSaveCadBindings: (componentName: string, bindings: DynamicBindingConfig[]) => void;
  handleCommitCadGizmoDelta?: ((payload: GizmoCommitPayload) => void) | undefined;
  handleCommitCadDimensionDelta?: ((payload: CommitDimensionPayload) => void) | undefined;
  handleCommitCadFaceTag?: ((payload: CommitFaceTagPayload) => void) | undefined;
  handleCommitCadAssemblyJoint?: ((payload: CommitAssemblyJointPayload) => void) | undefined;
  handleCommitCadPushPull?: ((payload: CommitPushPullPayload) => void) | undefined;
  handleCommitCadEdgeBlend?: ((payload: CommitEdgeBlendPayload) => void) | undefined;
  handleCommitCadShell?: ((payload: CommitShellPayload) => void) | undefined;
  handleCommitCadDeleteFace?: ((payload: CommitDeleteFacePayload) => void) | undefined;
  handlePromoteStepToMsx?: (() => void) | undefined;
  handleCommitCadSketch?: ((payload: CommitSketchPayload) => void) | undefined;
  handleCommitCadPattern?: ((payload: CommitPatternPayload) => void) | undefined;
  handleToggleSuppressCadFeature?: ((featureId: string) => void) | undefined;
  handleEditCadFeature?: ((featureId: string) => void) | undefined;
  cadParameters?: readonly CadParameterItem[] | undefined;
  handleUpdateCadParameter?: ((name: string, value: number | boolean | string) => void) | undefined;
  handleCommitCadMate?: ((payload: CommitMatePayload) => void) | undefined;
  handleCommitCadHole?:
    | ((payload: { diameter?: number | undefined; depth?: number | undefined; holeKind?: string | undefined }) => void)
    | undefined;
  handleCommitCadMirror?: ((plane: "XY" | "XZ" | "YZ") => void) | undefined;
  handleCommitCadDraft?: ((angleDeg: number) => void) | undefined;
  cadRollbackIndex?: number | undefined;
  onChangeCadRollbackIndex?: ((index: number | undefined) => void) | undefined;
  cadFeatureTree?:
    | ReadonlyArray<{
        id: string;
        label: string;
        op: string;
        line: number;
        suppressed?: boolean | undefined;
      }>
    | undefined;
  editorValue: string;
  editor: editor.ICodeEditor | null;
  editorRef: React.RefObject<editor.ICodeEditor | null>;
  activeFileName?: string | undefined;
  projectFiles?: Record<string, string> | undefined;
  onSelectProjectFile?: ((fileName: string) => void) | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string) => void) | undefined;
  vtkBuffer?: Uint8Array | null | undefined;
  gdtOverlay?: GdtOverlayPayload | null | undefined;
  onOpenCloudModal?: (() => void) | undefined;
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
  hideCenterFloatingToolbar?: boolean | undefined;
  isModelScriptEditorRoute: boolean;
  isFloatingLayout: boolean;
  cadFitInsets: React.ComponentProps<typeof CadViewerPanel>["fitInsets"];
  cadPartOverrides?:
    Record<string, { visible?: boolean; ghost?: boolean; color?: string; material?: string }> | undefined;
  onCadPartOverridesChange?:
    | React.Dispatch<
        React.SetStateAction<Record<string, { visible?: boolean; ghost?: boolean; color?: string; material?: string }>>
      >
    | undefined;
  cameraSyncGroup?: string | undefined;
  showHypergraphOverlay?: boolean | undefined;
  zonotopeWorkbenchState?: ZonotopeWorkbenchState | undefined;
  hypergraphRecord?: EditorRelationalHypergraphRecord | null | undefined;
  onSelectZonotopeGroup?: ((groupId: number | null) => void) | undefined;
  onAddZonotopeOverride?: ((override: ZonotopePendingOverride) => void) | undefined;
  onAddZonotopeConstraint?: ((constraint: LinearConstraintSpec) => void) | undefined;
  zonotopeViolatingComponents?: string[] | undefined;
  onChangeCadToleranceFraction?: ((fraction: number) => void) | undefined;
  activeLangInfo: {
    supportsDiagram?: boolean | undefined;
    supports3d?: boolean | undefined;
    supportsSimulation?: boolean | undefined;
  };
  isSplitActive?: boolean | undefined;
  onSelectView?: ((target: "diagram" | "3d" | "simulation" | "inspector" | "studio" | "code") => void) | undefined;
  onToggleSplit?: (() => void) | undefined;
  vrQuickEditOpen?: boolean | undefined;
  onToggleVrQuickEdit?: (() => void) | undefined;
  rotundaDocument?: React.ComponentProps<typeof EngineeringRotundaPanel>["document"];
  rotundaModels: RotundaModelEntry[];
  rotundaTitle: string;
  rotundaParameters?: Array<{ name: string; value: string | number; unit?: string }> | undefined;
  handleModifyRotundaParameter: (name: string, value: string) => void;
  rotundaLibraryCatalog?: React.ComponentProps<typeof EngineeringRotundaPanel>["libraryCatalog"];
  rotundaLibraryProvider?: React.ComponentProps<typeof EngineeringRotundaPanel>["libraryProvider"];
  diagnostics?:
    | readonly {
        readonly severity: "error" | "warning" | "info";
        readonly line: number;
        readonly message: string;
      }[]
    | undefined;
  enqueueDiagramAction: (action: Record<string, unknown>) => void;
  handleUndo: () => void;
  handleRedo: () => void;
  onNodeDoubleClick?: ((nodeId: string, nodeData?: unknown) => void) | undefined;
  diagramData: DiagramDataProp;
  onAutoLayout?: (() => void) | undefined;
  onSimulate?: (() => void) | undefined;
  scadSource?: string | undefined;
  onScadParamChange?: ((name: string, value: number | string | boolean) => void) | undefined;
  onScadExport?: React.ComponentProps<typeof CadViewerPanel>["onScadExport"];
  onScadReset?: (() => void) | undefined;
  ensembleResult?: EnsembleResult | null | undefined;
  onSelectEnsembleTime?: ((time: number) => void) | undefined;
  verificationOverlay?: React.ComponentProps<typeof CadViewerPanel>["verificationOverlay"];
  ghostPoseSamples?: React.ComponentProps<typeof CadViewerPanel>["ghostPoseSamples"];
  externalAnimationController?: AnimationController | null | undefined;
  enableCadDirectEditing?: boolean | undefined;
  caeTreePortalTarget?: HTMLElement | null | undefined;
}

export const Cad3DVisualizerSection: React.FC<Cad3DVisualizerSectionProps> = ({
  embed = false,
  dialect,
  diagramType,
  setDiagramType,
  view,
  showCadView,
  setShowCadView,
  showResultsView,
  setShowResultsView,
  showAnalysisView,
  setShowAnalysisView,
  showVrRotunda,
  setShowVrRotunda,
  openVrRotunda,
  cadComponents,
  isCadLoading,
  cadCameraTour = null,
  cadCallouts = null,
  pcbSolderMaskColor = "green",
  onChangePcbSolderMaskColor,
  pcbDetailLevel = "high",
  onChangePcbDetailLevel,
  pcbHeatmapEnabled = false,
  onTogglePcbHeatmap,
  companionCadComponents,
  setCompanionCadComponents,
  hasActiveCaeFile,
  createdCaeStudySource,
  setCreatedCaeStudySource,
  selectedComponent,
  setSelectedComponent,
  handleSelectComponent,
  selectedComponentProperties,
  colorMode,
  animationControllerRef,
  simulationVariables,
  selectedSimulationVariables,
  onToggleSimulationVariable,
  localSimulationData,
  simulationStatus,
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
  handleEditCadFeature,
  cadParameters,
  handleUpdateCadParameter,
  handleCommitCadMate,
  handleCommitCadHole,
  handleCommitCadMirror,
  handleCommitCadDraft,
  cadRollbackIndex: controlledCadRollbackIndex,
  onChangeCadRollbackIndex,
  cadFeatureTree,
  editorValue,
  editor,
  editorRef,
  activeFileName,
  projectFiles,
  onSelectProjectFile,
  onUpdateProjectFile,
  vtkBuffer,
  gdtOverlay,
  onOpenCloudModal,
  onRevealLine,
  hideCenterFloatingToolbar,
  isModelScriptEditorRoute,
  isFloatingLayout,
  cadFitInsets,
  cadPartOverrides,
  onCadPartOverridesChange,
  cameraSyncGroup,
  showHypergraphOverlay,
  zonotopeWorkbenchState,
  hypergraphRecord,
  onSelectZonotopeGroup,
  onAddZonotopeOverride,
  onAddZonotopeConstraint,
  zonotopeViolatingComponents,
  onChangeCadToleranceFraction,
  activeLangInfo,
  isSplitActive,
  onSelectView,
  onToggleSplit,
  vrQuickEditOpen,
  onToggleVrQuickEdit,
  rotundaDocument,
  rotundaModels,
  rotundaTitle,
  rotundaParameters,
  handleModifyRotundaParameter,
  rotundaLibraryCatalog,
  rotundaLibraryProvider,
  diagnostics,
  enqueueDiagramAction,
  handleUndo,
  handleRedo,
  onNodeDoubleClick,
  diagramData,
  onAutoLayout,
  onSimulate,
  scadSource,
  onScadParamChange,
  onScadExport,
  onScadReset,
  ensembleResult,
  onSelectEnsembleTime,
  verificationOverlay,
  ghostPoseSamples,
  externalAnimationController,
  enableCadDirectEditing,
  caeTreePortalTarget,
}) => {
  const hasCadVariableBindings = useEditorFeatureFlag("cad_variable_bindings");
  const hasCadDirectEditing = useEditorFeatureFlag("cad_direct_editing");
  const effectiveDirectEditing = enableCadDirectEditing ?? hasCadDirectEditing;
  const [posedUrdfComponents, setPosedUrdfComponents] = useState<CadComponent[] | null>(null);
  const [animatedUsdComponents, setAnimatedUsdComponents] = useState<CadComponent[] | null>(null);
  const [pcbVrEditComponents, setPcbVrEditComponents] = useState<CadComponent[] | null>(null);
  const [pcbVrEditCallouts, setPcbVrEditCallouts] = useState<CalloutPin3D[] | null>(null);
  const [is3dTourPlaying, setIs3dTourPlaying] = useState(false);
  const [showEnsembleTubes, setShowEnsembleTubes] = useState(true);
  const [showGhostPoses, setShowGhostPoses] = useState(true);
  const [ensembleTubeColorMode, setEnsembleTubeColorMode] = useState<EnsembleTubeColorMode>("robustness");
  const [selectedEnsembleFrameId, setSelectedEnsembleFrameId] = useState<string>("auto");

  const visibleEnsembleTubes = useMemo(
    () => selectVisibleEnsembleTubes(ensembleResult?.tubes3D, selectedEnsembleFrameId, selectedComponent),
    [ensembleResult?.tubes3D, selectedEnsembleFrameId, selectedComponent],
  );

  const isKiCadPcbSource = dialect === "kicad" && editorValue.trimStart().startsWith("(kicad_pcb");

  const handlePcbVrPreviewChange = useCallback((components: CadComponent[] | null, callouts: CalloutPin3D[] | null) => {
    setPcbVrEditComponents(components);
    setPcbVrEditCallouts(callouts);
  }, []);

  const handleCommitPcbVrSource = useCallback(
    (nextSource: string) => {
      const targetEditor = editorRef.current ?? editor;
      if (targetEditor && targetEditor.getValue() !== nextSource) {
        targetEditor.setValue(nextSource);
      }
      if (onUpdateProjectFile && activeFileName) {
        onUpdateProjectFile(activeFileName, nextSource);
      }
    },
    [editorRef, editor, onUpdateProjectFile, activeFileName],
  );

  const base3dComponents =
    cadComponents.length > 0 ? cadComponents : hasActiveCaeFile ? companionCadComponents : cadComponents;
  const effective3dComponents =
    isKiCadPcbSource && pcbVrEditComponents && pcbVrEditComponents.length > 0
      ? pcbVrEditComponents
      : dialect === "urdf" && posedUrdfComponents && posedUrdfComponents.length > 0
        ? posedUrdfComponents
        : dialect === "usd" && animatedUsdComponents && animatedUsdComponents.length > 0
          ? animatedUsdComponents
          : base3dComponents;
  const effective3dCallouts = isKiCadPcbSource && pcbVrEditCallouts ? pcbVrEditCallouts : cadCallouts;
  const effectiveRotundaModels = useMemo(() => {
    if (!isKiCadPcbSource || !pcbVrEditComponents || pcbVrEditComponents.length === 0) {
      return rotundaModels;
    }
    const nextParts = cadComponentsToRotundaParts(pcbVrEditComponents);
    return rotundaModels.map((entry, idx) => (idx === 0 ? { ...entry, cadComponents: nextParts } : entry));
  }, [isKiCadPcbSource, pcbVrEditComponents, rotundaModels]);

  const rotundaSpatialAuthoringHost = useMemo(() => {
    if (!showVrRotunda) return null;
    return createSpatialAuthoringHostForDialect({
      dialect: dialect || "modelica",
      source: editorValue,
      diagramNodes: diagramData?.nodes,
      diagramEdges: diagramData?.edges,
      cadComponents: base3dComponents,
      diagnostics,
    });
  }, [showVrRotunda, dialect, editorValue, diagramData, base3dComponents, diagnostics]);

  const universalVrAuthoringHost = isKiCadPcbSource ? null : rotundaSpatialAuthoringHost;

  const handleUniversalVrDiffCommitted = useCallback(
    (diff: SpatialSourceDiffPayload) => {
      if (diff.diagramActions && diff.diagramActions.length > 0) {
        for (const action of diff.diagramActions) {
          enqueueDiagramAction(action as unknown as Record<string, unknown>);
        }
      }
      if (diff.gizmoCommit) {
        handleCommitCadGizmoDelta?.(diff.gizmoCommit);
      }
      if (diff.nextSource) {
        handleCommitPcbVrSource(diff.nextSource);
      }
    },
    [enqueueDiagramAction, handleCommitCadGizmoDelta, handleCommitPcbVrSource],
  );

  const [localCadRollbackIndex, setLocalCadRollbackIndex] = useState<number | undefined>(undefined);
  const cadRollbackIndex = controlledCadRollbackIndex ?? localCadRollbackIndex;
  const setCadRollbackIndex = onChangeCadRollbackIndex ?? setLocalCadRollbackIndex;
  const mappedFeatureTimeline = useMemo<FeatureTimelineEntry[] | undefined>(() => {
    if (!cadFeatureTree || cadFeatureTree.length === 0) return undefined;
    return cadFeatureTree.map((f) => ({
      id: f.id,
      name: f.label,
      op: f.op,
      line: f.line,
      suppressed: f.suppressed,
    }));
  }, [cadFeatureTree]);

  return (
    <>
      {/* 3D CAD Viewer pane */}
      {showCadView && !showAnalysisView && !showVrRotunda && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            minHeight: 0,
            zIndex: 2,
            backgroundColor: "var(--color-canvas-default)",
          }}
        >
          <Suspense
            fallback={
              <div
                style={{
                  height: "100%",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 12,
                  background: colorMode === "dark" ? "#121214" : "#f8fafc",
                  color: colorMode === "dark" ? "#94a3b8" : "#475569",
                  fontSize: 13,
                  fontWeight: 600,
                }}
              >
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <circle
                    cx="12"
                    cy="12"
                    r="9"
                    stroke={colorMode === "dark" ? "rgba(148,163,184,0.22)" : "rgba(15,23,42,0.14)"}
                    strokeWidth="2.5"
                  />
                  <path d="M 12 3 A 9 9 0 0 1 21 12" stroke="#0891b2" strokeWidth="2.5" strokeLinecap="round">
                    <animateTransform
                      attributeName="transform"
                      type="rotate"
                      from="0 12 12"
                      to="360 12 12"
                      dur="0.85s"
                      repeatCount="indefinite"
                    />
                  </path>
                </svg>
                <span>Loading 3D model…</span>
              </div>
            }
          >
            {isMillingDialect(dialect, editorValue) ? (
              <WorkbenchMillingViewport
                source={editorValue}
                dialect={dialect}
                colorMode={colorMode}
                editor={editorRef.current ?? editor}
                onRevealLine={isSplitView(view) ? onRevealLine : undefined}
                fitInsets={cadFitInsets}
              />
            ) : (
              <CadViewerPanel
                components={effective3dComponents}
                isLoading={Boolean(isCadLoading)}
                selectedName={selectedComponent}
                onSelect={(name) => {
                  setSelectedComponent(name || null);
                }}
                dark={colorMode === "dark"}
                animationController={externalAnimationController ?? animationControllerRef.current}
                availableVariables={simulationVariables}
                onSaveBindings={hasCadVariableBindings ? handleSaveCadBindings : undefined}
                enableDirectEditing={Boolean(effectiveDirectEditing)}
                onCommitGizmoDelta={handleCommitCadGizmoDelta}
                onCommitDimensionDelta={effectiveDirectEditing ? handleCommitCadDimensionDelta : undefined}
                onCommitFaceTag={effectiveDirectEditing ? handleCommitCadFaceTag : undefined}
                onCommitAssemblyJoint={effectiveDirectEditing ? handleCommitCadAssemblyJoint : undefined}
                onCommitPushPull={effectiveDirectEditing ? handleCommitCadPushPull : undefined}
                onCommitEdgeBlend={effectiveDirectEditing ? handleCommitCadEdgeBlend : undefined}
                onCommitShell={effectiveDirectEditing ? handleCommitCadShell : undefined}
                onCommitDeleteFace={effectiveDirectEditing ? handleCommitCadDeleteFace : undefined}
                onPromoteStepToMsx={effectiveDirectEditing ? handlePromoteStepToMsx : undefined}
                onCommitSketch={effectiveDirectEditing ? handleCommitCadSketch : undefined}
                onCommitPattern={effectiveDirectEditing ? handleCommitCadPattern : undefined}
                onToggleSuppressFeature={effectiveDirectEditing ? handleToggleSuppressCadFeature : undefined}
                onEditFeature={
                  effectiveDirectEditing
                    ? (handleEditCadFeature ??
                      ((featureId) => {
                        const hit = mappedFeatureTimeline?.find((f) => f.id === featureId);
                        if (hit) onRevealLine?.(hit.line, hit.name);
                      }))
                    : undefined
                }
                cadParameters={effectiveDirectEditing ? cadParameters : undefined}
                onUpdateParameter={effectiveDirectEditing ? handleUpdateCadParameter : undefined}
                onCommitMate={effectiveDirectEditing ? handleCommitCadMate : undefined}
                onCommitHole={effectiveDirectEditing ? handleCommitCadHole : undefined}
                onCommitMirror={effectiveDirectEditing ? handleCommitCadMirror : undefined}
                onCommitDraft={effectiveDirectEditing ? handleCommitCadDraft : undefined}
                featureTimeline={effectiveDirectEditing ? mappedFeatureTimeline : undefined}
                rollbackIndex={cadRollbackIndex}
                onChangeRollbackIndex={setCadRollbackIndex}
                onSyncMassToModelica={
                  effectiveDirectEditing
                    ? (snippet) => {
                        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                          void navigator.clipboard.writeText(snippet).catch(() => {});
                        }
                      }
                    : undefined
                }
                isStepDocument={Boolean(activeFileName && /\.(step|stp)$/i.test(activeFileName))}
                sourceCode={editorValue}
                activeFileName={activeFileName}
                vtkBuffer={vtkBuffer ?? undefined}
                gdtOverlay={gdtOverlay}
                caeSourceCode={
                  /\.(inp|bdf|dat|fem|su2|cfg|foam)$/i.test(activeFileName || "") || vtkBuffer
                    ? editorValue
                    : (createdCaeStudySource ?? undefined)
                }
                caeTreePortalTarget={caeTreePortalTarget}
                onCreateCaeStudy={(study) => {
                  if (cadComponents.length > 0) {
                    setCompanionCadComponents(cadComponents);
                  }
                  setCreatedCaeStudySource(study.content);
                  if (onUpdateProjectFile) {
                    onUpdateProjectFile(study.fileName, study.content);
                    onSelectProjectFile?.(study.fileName);
                  } else {
                    const targetEditor = editorRef.current ?? editor;
                    if (targetEditor) {
                      targetEditor.setValue(study.content);
                    }
                  }
                }}
                onTriggerHpcRun={onOpenCloudModal}
                onRevealLine={onRevealLine}
                onInsertCaeSnippet={(snippet) => {
                  const targetEditor = editorRef.current ?? editor;
                  if (targetEditor) {
                    const nextCode = `${targetEditor.getValue().trimEnd()}\n${snippet.trimStart()}`;
                    targetEditor.setValue(nextCode);
                  }
                }}
                onOpenVrRotunda={
                  embed || hideCenterFloatingToolbar || isModelScriptEditorRoute ? undefined : openVrRotunda
                }
                fitInsets={cadFitInsets}
                partOverrides={cadPartOverrides}
                onPartOverridesChange={onCadPartOverridesChange}
                cameraSyncGroup={cameraSyncGroup}
                showZonotopeOverlay={showHypergraphOverlay}
                zonotopeWorkbenchState={zonotopeWorkbenchState}
                hypergraphRecord={hypergraphRecord}
                onSelectZonotopeGroup={onSelectZonotopeGroup}
                onAddZonotopeOverride={onAddZonotopeOverride}
                onAddZonotopeConstraint={onAddZonotopeConstraint}
                zonotopeViolatingComponents={zonotopeViolatingComponents}
                onChangeCadToleranceFraction={onChangeCadToleranceFraction}
                cameraTour={cadCameraTour}
                calloutPins={effective3dCallouts}
                onTourPlayingChange={setIs3dTourPlaying}
                scadSource={scadSource}
                onScadParamChange={onScadParamChange}
                onScadExport={onScadExport}
                onScadReset={onScadReset}
                ensembleTubes={visibleEnsembleTubes}
                ensembleTubeColorMode={ensembleTubeColorMode}
                ghostPoseSamples={ghostPoseSamples ?? ensembleResult?.ghostPoseSamples}
                ensembleStates={ensembleResult?.states}
                showEnsembleTubes={showEnsembleTubes}
                showGhostPoses={showGhostPoses || Boolean(ghostPoseSamples && ghostPoseSamples.length > 0)}
                onSelectEnsembleTime={onSelectEnsembleTime}
                verificationOverlay={verificationOverlay}
                hideRequirementVerdictCard={Boolean(embed)}
                renderPartIcon={(comp, { dark }) => (
                  <CadPartIcon
                    partName={comp.name}
                    displayName={formatCadPartDisplayName(comp.name)}
                    nodes={
                      diagramData && "nodes" in diagramData && Array.isArray(diagramData.nodes)
                        ? (diagramData.nodes as DiagramNode[])
                        : null
                    }
                    language={dialect}
                    uri={activeFileName}
                    darkMode={dark}
                    size={16}
                  />
                )}
              />
            )}
          </Suspense>
          {ensembleResult &&
            ((ensembleResult.tubes3D && ensembleResult.tubes3D.length > 0) ||
              (ensembleResult.ghostPoseSamples && ensembleResult.ghostPoseSamples.length > 0)) && (
              <div
                data-testid="cad-3d-ensemble-controls"
                style={{
                  position: "absolute",
                  top: (cadFitInsets?.top ?? 12) + 4,
                  left: cadFitInsets?.left ?? 12,
                  zIndex: 14,
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "4px 6px",
                  borderRadius: 999,
                  backgroundColor: colorMode === "dark" ? "rgba(13, 17, 23, 0.88)" : "rgba(255, 255, 255, 0.94)",
                  border: `1px solid ${colorMode === "dark" ? "rgba(255,255,255,0.14)" : "rgba(15,23,42,0.12)"}`,
                  boxShadow:
                    colorMode === "dark" ? "0 4px 16px rgba(0, 0, 0, 0.45)" : "0 4px 14px rgba(15, 23, 42, 0.08)",
                  backdropFilter: "blur(10px)",
                  fontSize: 11,
                  fontWeight: 600,
                  color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                }}
              >
                {ensembleResult.tubes3D && ensembleResult.tubes3D.length > 0 && (
                  <button
                    type="button"
                    aria-pressed={showEnsembleTubes}
                    onClick={() => setShowEnsembleTubes((v) => !v)}
                    style={{
                      height: 24,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      padding: "0 9px",
                      borderRadius: 999,
                      border: showEnsembleTubes
                        ? "1px solid rgba(56, 189, 248, 0.75)"
                        : `1px solid ${colorMode === "dark" ? "rgba(255,255,255,0.08)" : "rgba(15,23,42,0.08)"}`,
                      background: showEnsembleTubes
                        ? colorMode === "dark"
                          ? "rgba(56, 189, 248, 0.18)"
                          : "rgba(14, 165, 233, 0.12)"
                        : "transparent",
                      color: "inherit",
                      fontSize: 11,
                      fontWeight: 600,
                      lineHeight: 1,
                      cursor: "pointer",
                      transition: "background-color 140ms ease, border-color 140ms ease, color 140ms ease",
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: "50%",
                        backgroundColor: showEnsembleTubes
                          ? "#38bdf8"
                          : colorMode === "dark"
                            ? "rgba(255,255,255,0.35)"
                            : "rgba(15,23,42,0.32)",
                      }}
                    />
                    <span>Path Tubes</span>
                  </button>
                )}
                {ensembleResult.ghostPoseSamples && ensembleResult.ghostPoseSamples.length > 0 && (
                  <button
                    type="button"
                    aria-pressed={showGhostPoses}
                    onClick={() => setShowGhostPoses((v) => !v)}
                    style={{
                      height: 24,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      padding: "0 9px",
                      borderRadius: 999,
                      border: showGhostPoses
                        ? "1px solid rgba(168, 85, 247, 0.75)"
                        : `1px solid ${colorMode === "dark" ? "rgba(255,255,255,0.08)" : "rgba(15,23,42,0.08)"}`,
                      background: showGhostPoses
                        ? colorMode === "dark"
                          ? "rgba(168, 85, 247, 0.2)"
                          : "rgba(168, 85, 247, 0.12)"
                        : "transparent",
                      color: "inherit",
                      fontSize: 11,
                      fontWeight: 600,
                      lineHeight: 1,
                      cursor: "pointer",
                      transition: "background-color 140ms ease, border-color 140ms ease, color 140ms ease",
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: "50%",
                        backgroundColor: showGhostPoses
                          ? "#a855f7"
                          : colorMode === "dark"
                            ? "rgba(255,255,255,0.35)"
                            : "rgba(15,23,42,0.32)",
                      }}
                    />
                    <span>Ghosts</span>
                  </button>
                )}
                {showEnsembleTubes && ensembleResult.tubes3D && ensembleResult.tubes3D.length > 0 && (
                  <span
                    aria-hidden="true"
                    style={{
                      width: 1,
                      height: 14,
                      backgroundColor: colorMode === "dark" ? "rgba(255,255,255,0.14)" : "rgba(15,23,42,0.12)",
                      flexShrink: 0,
                    }}
                  />
                )}
                {showEnsembleTubes &&
                  ensembleResult.tubes3D &&
                  ensembleResult.tubes3D.length > 0 &&
                  [
                    {
                      key: "metric",
                      ariaLabel: "3D Tube Color Metric",
                      value: ensembleTubeColorMode,
                      onChange: (val: string) => setEnsembleTubeColorMode(val as EnsembleTubeColorMode),
                      maxWidth: undefined as number | undefined,
                      options: [
                        { value: "robustness", label: "Safety" },
                        { value: "spread", label: "Spread" },
                        { value: "time", label: "Time" },
                      ],
                    },
                    ...(ensembleResult.tubes3D.length > 1
                      ? [
                          {
                            key: "body",
                            ariaLabel: "3D Tracked Body",
                            value: selectedEnsembleFrameId,
                            onChange: (val: string) => setSelectedEnsembleFrameId(val),
                            maxWidth: 138 as number | undefined,
                            options: [
                              { value: "auto", label: `Auto (${ensembleResult.tubes3D.length > 2 ? "Tip" : "All"})` },
                              { value: "all", label: `All (${ensembleResult.tubes3D.length})` },
                              ...ensembleResult.tubes3D.map((t) => ({ value: t.frameId, label: t.bodyName })),
                            ],
                          },
                        ]
                      : []),
                  ].map((sel) => (
                    <div
                      key={sel.key}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                      }}
                    >
                      <PrimerSelectMenu
                        ariaLabel={sel.ariaLabel}
                        value={sel.value}
                        options={sel.options}
                        onChange={sel.onChange}
                        style={{
                          height: 24,
                          maxWidth: sel.maxWidth,
                          fontSize: 11,
                          borderRadius: 999,
                          padding: "0 9px",
                        }}
                      />
                    </div>
                  ))}
              </div>
            )}
          {(dialect === "kicad" || dialect === "atopile" || dialect === "gerber") && onChangePcbSolderMaskColor && (
            <div
              style={{
                position: "absolute",
                top: (cadFitInsets?.top ?? 12) + 4,
                left: cadFitInsets?.left ?? 12,
                zIndex: 14,
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "4px 8px",
                borderRadius: 999,
                backgroundColor: colorMode === "dark" ? "rgba(13, 17, 23, 0.82)" : "rgba(255, 255, 255, 0.88)",
                border: `1px solid ${colorMode === "dark" ? "rgba(255,255,255,0.14)" : "rgba(15,23,42,0.12)"}`,
                backdropFilter: "blur(8px)",
                fontSize: 11,
                fontWeight: 600,
                color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
              }}
            >
              <span style={{ opacity: 0.72 }}>Mask</span>
              {(
                [
                  { id: "green", label: "Green", swatch: "#135d32" },
                  { id: "purple", label: "OSHPark", swatch: "#4b1f6f" },
                  { id: "blue", label: "Navy", swatch: "#103771" },
                  { id: "black", label: "Matte", swatch: "#16181d" },
                  { id: "red", label: "Crimson", swatch: "#851717" },
                ] as const
              ).map((opt) => {
                const active = pcbSolderMaskColor === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    title={opt.label}
                    onClick={() => onChangePcbSolderMaskColor(opt.id)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      padding: "2px 6px",
                      borderRadius: 999,
                      border: active
                        ? `1px solid ${colorMode === "dark" ? "#58a6ff" : "#0969da"}`
                        : "1px solid transparent",
                      background: active
                        ? colorMode === "dark"
                          ? "rgba(88, 166, 255, 0.16)"
                          : "rgba(9, 105, 218, 0.10)"
                        : "transparent",
                      color: "inherit",
                      fontSize: 10,
                      fontWeight: active ? 700 : 500,
                      cursor: "pointer",
                    }}
                  >
                    <span
                      style={{
                        width: 9,
                        height: 9,
                        borderRadius: "50%",
                        backgroundColor: opt.swatch,
                        border: "1px solid rgba(255,255,255,0.45)",
                      }}
                    />
                    {opt.label}
                  </button>
                );
              })}
              {onChangePcbDetailLevel && (
                <>
                  <span
                    style={{
                      width: 1,
                      height: 14,
                      backgroundColor: colorMode === "dark" ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.14)",
                      margin: "0 2px",
                    }}
                  />
                  <span style={{ opacity: 0.72 }}>Mesh</span>
                  {(
                    [
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Med" },
                      { id: "high", label: "High" },
                      { id: "ultra", label: "Ultra" },
                    ] as const
                  ).map((opt) => {
                    const active = pcbDetailLevel === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        title={`3D mesh curve resolution: ${opt.label}`}
                        onClick={() => onChangePcbDetailLevel(opt.id)}
                        style={{
                          padding: "2px 6px",
                          borderRadius: 999,
                          border: active
                            ? `1px solid ${colorMode === "dark" ? "#58a6ff" : "#0969da"}`
                            : "1px solid transparent",
                          background: active
                            ? colorMode === "dark"
                              ? "rgba(88, 166, 255, 0.16)"
                              : "rgba(9, 105, 218, 0.10)"
                            : "transparent",
                          color: "inherit",
                          fontSize: 10,
                          fontWeight: active ? 700 : 500,
                          cursor: "pointer",
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </>
              )}
              {onTogglePcbHeatmap && (
                <>
                  <span
                    style={{
                      width: 1,
                      height: 14,
                      backgroundColor: colorMode === "dark" ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.14)",
                      margin: "0 2px",
                    }}
                  />
                  <button
                    type="button"
                    title="Toggle 3D PCB thermal / IR-drop copper trace heatmap"
                    aria-pressed={pcbHeatmapEnabled}
                    onClick={onTogglePcbHeatmap}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      padding: "2px 7px",
                      borderRadius: 999,
                      border: pcbHeatmapEnabled ? "1px solid #f97316" : "1px solid transparent",
                      background: pcbHeatmapEnabled
                        ? "linear-gradient(90deg, rgba(37,99,235,0.28), rgba(234,179,8,0.28), rgba(239,68,68,0.34))"
                        : "transparent",
                      color: "inherit",
                      fontSize: 10,
                      fontWeight: pcbHeatmapEnabled ? 700 : 500,
                      cursor: "pointer",
                    }}
                  >
                    <span
                      style={{
                        width: 14,
                        height: 7,
                        borderRadius: 999,
                        background: "linear-gradient(90deg, #2563eb, #06b6d4, #eab308, #f97316, #ef4444)",
                        border: "1px solid rgba(255,255,255,0.4)",
                      }}
                    />
                    Thermal/IR
                  </button>
                </>
              )}
            </div>
          )}
          {dialect === "urdf" && (
            <UrdfJointSlidersOverlay
              editorValue={editorValue}
              baseComponents={base3dComponents}
              localSimulationData={localSimulationData}
              colorMode={colorMode}
              leftOffset={cadFitInsets ? cadFitInsets.left : 12}
              topOffset={cadFitInsets ? cadFitInsets.top : 12}
              onPosedComponentsChange={setPosedUrdfComponents}
            />
          )}
          {dialect === "usd" && (
            <UsdTimelineOverlay
              editorValue={editorValue}
              colorMode={colorMode}
              leftOffset={cadFitInsets ? cadFitInsets.left : 12}
              topOffset={cadFitInsets ? cadFitInsets.top : 12}
              onAnimatedComponentsChange={setAnimatedUsdComponents}
            />
          )}
          {isKiCadPcbSource && (
            <PcbVrFootprintEditorOverlay
              editorValue={editorValue}
              colorMode={colorMode}
              isVrMode={false}
              solderMaskColor={pcbSolderMaskColor}
              detailLevel={pcbDetailLevel}
              selectedComponent={selectedComponent}
              leftOffset={cadFitInsets ? cadFitInsets.left : 12}
              bottomOffset={14}
              onPreviewChange={handlePcbVrPreviewChange}
              onCommitSource={handleCommitPcbVrSource}
            />
          )}
        </div>
      )}

      {/* Engineering VR Rotunda Workstation Pane */}
      {showVrRotunda &&
        (() => {
          const isHostedWorkbench = Boolean(hideCenterFloatingToolbar || isModelScriptEditorRoute);
          const activeVrView: RotundaActiveView =
            view === EditorView.CODE
              ? "code"
              : showResultsView
                ? "simulation"
                : showCadView
                  ? "3d"
                  : showAnalysisView
                    ? "inspector"
                    : "diagram";
          const vrAvailableViews: RotundaActiveView[] = [
            ...(activeLangInfo.supportsDiagram !== false ? (["diagram"] as const) : []),
            ...(activeLangInfo.supports3d ? (["3d"] as const) : []),
            ...(activeLangInfo.supportsSimulation !== false ? (["simulation"] as const) : []),
            "inspector",
            "code",
          ];
          const isVrSplitOpen = Boolean((isSplitActive ?? isSplitView(view)) && activeVrView !== "code");
          return (
            <div
              data-testid="editor-vr-rotunda-pane"
              style={
                isModelScriptEditorRoute || isFloatingLayout
                  ? {
                      position: "fixed",
                      inset: 0,
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                      minHeight: 0,
                      zIndex: 38,
                      backgroundColor: "var(--ms-bg-canvas, #050914)",
                    }
                  : {
                      position: "absolute",
                      inset: 0,
                      paddingTop: hideCenterFloatingToolbar ? 0 : 56,
                      boxSizing: "border-box",
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                      minHeight: 0,
                      zIndex: 35,
                      backgroundColor: "var(--ms-bg-canvas, #050914)",
                    }
              }
            >
              <VrRotundaErrorBoundary onExitVr={() => setShowVrRotunda(false)}>
                <Suspense
                  fallback={
                    <div
                      style={{
                        flex: 1,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: "var(--ms-bg-canvas, #050914)",
                      }}
                    >
                      <Spinner />
                    </div>
                  }
                >
                  {rotundaDocument && rotundaLibraryCatalog ? (
                    <EngineeringRotundaPanel
                      document={rotundaDocument}
                      models={effectiveRotundaModels}
                      mode="spatial-3d"
                      title={rotundaTitle}
                      languageId={dialect || "modelica"}
                      diagramType={diagramType}
                      sourceCode={editorValue}
                      initialActiveView={activeVrView}
                      activeView={activeVrView}
                      onActiveViewChange={(nextView) => {
                        if (onSelectView) {
                          onSelectView(nextView);
                        } else if (nextView === "diagram") {
                          setShowResultsView(false);
                          setShowCadView(false);
                          setShowAnalysisView(false);
                        } else if (nextView === "3d") {
                          setShowResultsView(false);
                          setShowCadView(true);
                          setShowAnalysisView(false);
                        } else if (nextView === "simulation") {
                          setShowResultsView(true);
                          setShowCadView(false);
                          setShowAnalysisView(false);
                        } else if (nextView === "inspector") {
                          setShowResultsView(false);
                          setShowCadView(false);
                          setShowAnalysisView(true);
                        }
                      }}
                      initialCodeOverlayOpen={isVrSplitOpen || activeVrView === "code"}
                      splitCodeOpen={isVrSplitOpen}
                      onSplitCodeChange={(open) => {
                        if (open !== isVrSplitOpen) {
                          onToggleSplit?.();
                        }
                      }}
                      hostedInWorkbench={isHostedWorkbench}
                      vrQuickEditOpen={vrQuickEditOpen}
                      onToggleVrQuickEdit={onToggleVrQuickEdit}
                      availableViews={vrAvailableViews}
                      initialPodiumVisible={!isHostedWorkbench}
                      workspaceFiles={Object.keys(projectFiles ?? {})
                        .filter((p) => !p.endsWith(".layout"))
                        .map((p) => {
                          const lang = resolveWorkspaceFileLanguage(p, dialect);
                          const name = p.split("/").pop() ?? p;
                          return { path: p, name, languageId: lang };
                        })}
                      activeFilePath={activeFileName}
                      onSelectWorkspaceFile={onSelectProjectFile}
                      inspectorData={{
                        selectedComponent,
                        parameters: rotundaParameters?.map((p) => {
                          const rawParam = selectedComponentProperties?.parameters?.find((sp) => sp?.name === p.name);
                          return {
                            name: p.name,
                            value: String(p.value),
                            unit: p.unit,
                            isBoolean: rawParam?.isBoolean,
                          };
                        }),
                        diagnostics,
                        onModifyParameter: handleModifyRotundaParameter,
                        onRenameComponent: (oldName, newName) => {
                          enqueueDiagramAction({ type: "updateName", oldName, newName });
                        },
                        onUpdateProperty: (key, value) => {
                          if (!selectedComponent) return;
                          enqueueDiagramAction({ type: "updateProperty", name: selectedComponent, key, value });
                        },
                      }}
                      libraryCatalog={rotundaLibraryCatalog}
                      libraryProvider={rotundaLibraryProvider}
                      selectedNodeId={selectedComponent}
                      onSelectNode={(nodeId) => handleSelectComponent(nodeId)}
                      onUndo={handleUndo}
                      onRedo={handleRedo}
                      onDrillDown={onNodeDoubleClick}
                      onRevealSource={(nodeId) => {
                        const ed = editorRef?.current ?? editor;
                        const model = ed?.getModel?.();
                        if (!ed || !model) return;
                        const matches = model.findMatches?.(nodeId, false, false, true, null, false);
                        const first = matches?.[0];
                        if (first?.range) {
                          ed.revealRangeInCenter(first.range);
                          ed.setSelection(first.range);
                        }
                      }}
                      availableDiagramViews={diagramData?.availableViews}
                      onSelectDiagramType={setDiagramType}
                      onAutoLayout={onAutoLayout}
                      simulationData={{
                        onRunSimulation: onSimulate,
                        status: simulationStatus,
                        variables: simulationVariables,
                        selectedVariables: selectedSimulationVariables,
                        onToggleVariable: onToggleSimulationVariable,
                        rows: localSimulationData,
                      }}
                      onDiagramEdit={(actions) => {
                        for (const action of actions) {
                          enqueueDiagramAction(action as unknown as Record<string, unknown>);
                        }
                      }}
                      animationController={animationControllerRef.current}
                      cameraTour={cadCameraTour}
                      initialTourPlaying={is3dTourPlaying}
                      spatialAuthoringHost={rotundaSpatialAuthoringHost}
                      onSpatialAuthoringDiff={handleUniversalVrDiffCommitted}
                      topOverlayInset={isModelScriptEditorRoute || isFloatingLayout ? 72 : 12}
                      onExitTo2D={() => setShowVrRotunda(false)}
                    />
                  ) : (
                    <div
                      style={{
                        flex: 1,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: "var(--ms-bg-canvas, #050914)",
                      }}
                    >
                      <Spinner />
                    </div>
                  )}
                </Suspense>
              </VrRotundaErrorBoundary>
              {isKiCadPcbSource ? (
                <PcbVrFootprintEditorOverlay
                  editorValue={editorValue}
                  colorMode={colorMode}
                  isVrMode={true}
                  solderMaskColor={pcbSolderMaskColor}
                  detailLevel={pcbDetailLevel}
                  selectedComponent={selectedComponent}
                  onPreviewChange={handlePcbVrPreviewChange}
                  onCommitSource={handleCommitPcbVrSource}
                />
              ) : (
                <UniversalVrAuthoringOverlay
                  host={universalVrAuthoringHost}
                  colorMode={colorMode}
                  onDiffCommitted={handleUniversalVrDiffCommitted}
                />
              )}
            </div>
          );
        })()}
    </>
  );
};

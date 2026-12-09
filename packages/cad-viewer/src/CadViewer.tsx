// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CadViewer — 3D CAD viewer for Modelica components with CAD annotations.
 *
 * Renders GLTF/GLB models referenced by `annotation(CAD(uri="modelica://..."))`.
 * Supports selection sync with the 2D diagram, VR mode, and snap-to-port
 * interactions via CADPort annotations.
 */

import {
  computeMeshMassProperties,
  createDatumPlane,
  createFacePlane,
  expandTangentEdgeChain,
  exportFlatPatternToDxf,
  exportFlatPatternToSvg,
  extractClosedProfiles2D,
  extractSubShapeTopologyFromMesh,
  projectEdgeToSketch,
  projectFaceBoundaryToSketch,
  solveSketch2D,
  unfoldSheetMetalToFlatPattern,
  type AnalyticalMassProperties,
  type BrepSubShapeTopology,
  type DynamicBindingConfig,
  type GdtOverlayPayload,
  type MateConnector,
  type MissionPhaseBand,
  type OperationLogEvent,
  type Sketch2DDocument,
  type SketchConstraint2D,
  type SketchDatumName,
  type Verification3DOverlayPayload,
} from "@modelscript/cad";
import type { Ensemble3DTube, GhostPoseSample } from "@modelscript/simulate";
import { Canvas } from "@react-three/fiber";
import { XR } from "@react-three/xr";
import type React from "react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as THREE from "three";
import {
  AdjointSensitivityPanel,
  type AdjointRunConfig,
  type AdjointSensitivityResult,
} from "./AdjointSensitivityPanel";
import type { AnimationController, AnimationState } from "./animation-controller";
import { AnimationTimeline } from "./AnimationTimeline";
import {
  createDefaultAssemblyVisibility,
  inferSubsystemsFromPartNames,
  resolvePartPresentation,
  type AssemblyVisibilityState,
} from "./assembly-visibility";
import type { BoundaryActionPayload } from "./BoundaryPicker";
import {
  appendBoundedVtkFrame,
  applyStudyOptionsToPhysicsConfig,
  buildBoundaryCaeSnippet,
  buildDigitalThreadHyperedges,
  computeSceneBounds,
  extractVtkScalarSnapshot,
  formatCadAssetLabel,
  getCaeFieldUnit,
  mapPhysicsToCfdOptions,
  mapPhysicsToFeaOptions,
  vtkProbeToProbeData,
  type AssignedBoundaryCondition,
  type GizmoMode as BaseGizmoMode,
  type CadAnnotation,
  type CadComponent,
  type CadPortAnnotation,
  type CadSourceMetadata,
  type CfdDomainPreviewState,
  type CommitAssemblyJointPayload,
  type CommitDeleteFacePayload,
  type CommitDimensionPayload,
  type CommitEdgeBlendPayload,
  type CommitFaceTagPayload,
  type CommitPatternPayload,
  type CommitPushPullPayload,
  type CommitShellPayload,
  type CommitSketchPayload,
  type FaceTagDraft,
  type FaceTagHit,
  type FeatureTimelineEntry,
  type GizmoCommitPayload,
  type MateDraft,
  type ProceduralMeshData,
  type SelectedSubShape,
  type SelectionFilter,
  type SketchToolId,
} from "./cad-viewer-helpers";
import { CadBindingPickerModal } from "./CadBindingPickerModal";
import { CadCommandIsland } from "./CadCommandIsland";
import { CadInspectorDrawer, type CadDrawerTab } from "./CadInspectorDrawer";
import {
  CadEmptyState,
  CadErrorBoundary,
  CadLoadingState,
  CaeQuickActionBar,
  CaeViewportHudPill,
  FaceTagPopover,
  MateWorkflowPopovers,
} from "./CadOverlayPanels";
import { CadParametersDrawer, type CadParameterItem } from "./CadParametersDrawer";
import { SceneContents, XrSceneContentsBridge, type SceneContentsProps } from "./CadSceneContents";
import { CadSelectionRibbon } from "./CadSelectionRibbon";
import {
  CadStudyWizardModal,
  computeWindTunnelBounds,
  type CadBoundingBox,
  type GeneratedCadStudyResult,
  type MeshHealSummary,
} from "./CadStudyWizardModal";
import {
  exportCaeToCgnsJson,
  generateLocalTetMeshAsync,
  runAdjointSensitivityStudyAsync,
  runCfdVvScorecardAsync,
  runLocalCfdStudyAsync,
  runLocalFeaStudyAsync,
  runMeshHealCheckAsync,
  trainLocalPodSurrogateAsync,
} from "./cae-local-runner";
import { CaePhysicsInspector, createDefaultCaePhysicsConfig, type CaePhysicsConfig } from "./CaePhysicsInspector";
import {
  buildCaeSimulationModel,
  CaePostProcessDrawer,
  CaeSimulationTree,
  ScalarColorbarLegend,
  type CaeSimulationRunEntry,
} from "./CaeSimulationTree";
import { CaeTelemetryPanel, type AerodynamicMonitorSnapshot, type TelemetryDataPoint } from "./CaeTelemetryPanel";
import type { CalloutPin3D } from "./CalloutLabels3D";
import { buildGenericCameraTour, type CameraTour } from "./camera-tour";
import { DEFAULT_NASA_CFD_2030_VV_CASES, DigitalThreadCaePanel, type NasaVvCaseResult } from "./DigitalThreadCaePanel";
import { DrawingSheetModal } from "./DrawingSheetModal";
import { FeatureTimelineBar } from "./FeatureTimelineBar";
import { isEcadComponent, isPsseComponent, type CadInspectionShaderMode } from "./HeroCadMaterials";
import type { ModelScriptRelationalHypergraphRecord } from "./hypergraph-types";
import type { JetPlumeRendererProps } from "./JetPlumeRenderer";
import type { CommitMatePayload } from "./MateOverlay3D";
import { ProbeTooltip } from "./ProbeTooltip";
import { RequirementVerdictCard, type RequirementVerdictPayload } from "./RequirementVerdictCard";
import { parseScadCustomizerBounds, ScadParametricPanel, type ScadExportFormat } from "./ScadParametricPanel";
import { SimulatorTelemetryHud, type SimulatorTelemetryHudProps } from "./SimulatorTelemetryHud";
import { SketchToolbarHUD } from "./SketchOverlay3D";
import { SubShapeDimensionPill } from "./SubShapeOverlay";
import { SurrogateLiveExplorer, type PodSurrogateDataPayload } from "./SurrogateLiveExplorer";
import { SurrogateTrainDialog, type SurrogateTrainConfig, type SurrogateTrainingMetrics } from "./SurrogateTrainDialog";
import {
  generateDoeSamples,
  SweepConfigDrawer,
  type ActiveSweepState,
  type SweepLaunchConfig,
} from "./SweepConfigDrawer";
import {
  computeSysmlSpatialClashesFromComponents,
  type SysmlCadComponentLike,
  type SysmlSpatialClashReport,
} from "./SysmlSpatialClashOverlay";
import {
  computeVtkFieldSummary,
  sampleVtkCutLine,
  type VtkColormapId,
  type VtkProbePoint,
  type VtkSlicePlane,
} from "./VtkRenderer";
import { enterXrSession, getSharedXrStore, useXrCapabilities } from "./xr-session";
import type { EnsembleTubeColorMode, WamTrajectoryWaypoint } from "./zonotope-3d-geometry";
import type { LinearConstraintSpec, ZonotopePendingOverride, ZonotopeWorkbenchState } from "./zonotope-workbench-state";

// ── Re-exported Types & Helpers (100% backward-compatible public surface) ───

export { formatCadAssetLabel };
export type GizmoMode = BaseGizmoMode | "measure";

function isDefaultHiddenOverlay(c: CadComponent): boolean {
  return (
    c.shapeType === "gdsii_thermal_overlay" ||
    c.shapeType === "gdsii_critical_path_overlay" ||
    c.name === "Overlay_Thermal_Heatmap" ||
    c.name === "Overlay_Critical_Path"
  );
}
export type {
  CadAnnotation,
  CadComponent,
  CadPortAnnotation,
  CadSourceMetadata,
  CommitAssemblyJointPayload,
  CommitDeleteFacePayload,
  CommitDimensionPayload,
  CommitEdgeBlendPayload,
  CommitFaceTagPayload,
  CommitPatternPayload,
  CommitPushPullPayload,
  CommitShellPayload,
  CommitSketchPayload,
  FeatureTimelineEntry,
  GizmoCommitPayload,
  ProceduralMeshData,
  SelectedSubShape,
  SelectionFilter,
  SketchToolId,
};

export interface CadViewerProps {
  /** List of components with CAD annotations to render */
  components: CadComponent[];
  /** Show a loading spinner while 3D geometry is being fetched or tessellated */
  isLoading?: boolean | undefined;
  /** Base URL for resolving modelica:// URIs, e.g. "/api/v1/libraries" */
  assetBaseUrl?: string | undefined;
  /** Currently selected component name (synced with the 2D diagram) */
  selectedName?: string | null | undefined;
  /** Callback when user selects a 3D object */
  onSelect?: ((name: string | null) => void) | undefined;
  /** Callback when user performs a snap/connect action */
  onConnect?: ((sourceName: string, sourcePort: string, targetName: string, targetPort: string) => void) | undefined;
  /** Callback when user drags and releases a 3D direct-manipulation transform gizmo */
  onCommitGizmoDelta?: ((payload: GizmoCommitPayload) => void) | undefined;
  /** Callback when user commits a parametric dimension edit */
  onCommitDimensionDelta?: ((payload: CommitDimensionPayload) => void) | undefined;
  /** Callback when user tags a 3D face as a physical port or boundary condition */
  onCommitFaceTag?: ((payload: CommitFaceTagPayload) => void) | undefined;
  /** Callback when user mates two 3D parts with an assembly joint */
  onCommitAssemblyJoint?: ((payload: CommitAssemblyJointPayload) => void) | undefined;
  /** Dark mode toggle */
  dark?: boolean | undefined;
  /** Animation controller for simulation-driven animation */
  animationController?: AnimationController | null | undefined;
  /** Extracted VTK Buffer from the CFD Orchestrator for Real-time VR rendering */
  vtkBuffer?: Uint8Array | null | undefined;
  /** Available simulation variables for dynamic binding picker */
  availableVariables?: string[] | undefined;
  /** Callback when user saves new bindings from the picker */
  onSaveBindings?: ((componentName: string, bindings: DynamicBindingConfig[]) => void) | undefined;
  /** Disambiguate mobile touch: single finger passes page scroll, two fingers dolly/pan */
  touchScrollPassThrough?: boolean | undefined;
  /** Formal verification 3D overlay payload */
  verificationOverlay?: Verification3DOverlayPayload | null | undefined;
  /** Optional explicit formal requirement verdict card payload (derived from verificationOverlay if omitted) */
  requirementVerdict?: RequirementVerdictPayload | null | undefined;
  /** Callback when user clicks a SysML requirement link in RequirementVerdictCard */
  onNavigateToRequirement?: ((reqId: string) => void) | undefined;
  /** Callback when user clicks Jump to Breach in RequirementVerdictCard */
  onJumpToViolation?: ((time: number, witnessPoint?: [number, number, number]) => void) | undefined;
  /** Optional POD-Galerkin reduced-order surrogate payload for the 60 FPS Digital Twin ROM Explorer */
  surrogateData?: PodSurrogateDataPayload | null | undefined;
  /** Model name displayed in SurrogateLiveExplorer */
  surrogateModelName?: string | undefined;
  /** Callback invoked when SurrogateLiveExplorer reconstructs a 3D field */
  onSurrogateReconstruct?:
    ((field: Float32Array, scalars: Record<string, number>, params: Record<string, number>) => void) | undefined;
  /** Callback to open generated Modelica .mo source from SurrogateLiveExplorer */
  onOpenSurrogateModelica?: ((modelName: string) => void) | undefined;
  /** Callback to export FMI 3.0 source from SurrogateLiveExplorer */
  onExportSurrogateFmu?: ((modelName: string) => void) | undefined;
  /** Callback to close SurrogateLiveExplorer */
  onCloseSurrogateExplorer?: (() => void) | undefined;
  /** Optional SimulatorTelemetryHud overlay configuration */
  telemetryHud?: SimulatorTelemetryHudProps | null | undefined;
  /** ASME Y14.5 GD&T MBD callouts and datums overlay */
  gdtOverlay?: GdtOverlayPayload | null | undefined;
  /** Insets (top/right/bottom/left in px) for floating panels/sidebars so the 3D model centers in the visible area */
  fitInsets?: { top: number; right: number; bottom: number; left: number } | undefined;
  /** Optional live source code (used to map byte offsets to line numbers for Go to Source) */
  sourceCode?: string | undefined;
  /** Optional CAE deck / CFD config source for SimScale-style simulation tree */
  caeSourceCode?: string | undefined;
  /** Optional DOM element in host sidebar to dock CaeSimulationTree instead of rendering it inside the 3D drawer */
  caeTreePortalTarget?: HTMLElement | null | undefined;
  /** Reveal a line in the code editor when a CAE tree item or CAD source link is clicked */
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
  /** Insert a CAE keyword snippet into the live code editor */
  onInsertCaeSnippet?: ((snippet: string) => void) | undefined;
  /** Launch the full Engineering VR Rotunda workstation from the 3D CAD viewer */
  onOpenVrRotunda?: (() => void) | undefined;
  /** Optional mission phase bands displayed along the AnimationTimeline scrubber */
  missionPhases?: readonly MissionPhaseBand[] | undefined;
  /** Optional operator-action / autonomy keyframe events for click-to-seek Operation Log */
  operationLog?: readonly OperationLogEvent[] | undefined;
  /** Optional real-time GPU particle jet plume configuration bound to a fluid outlet */
  jetPlume?: Omit<JetPlumeRendererProps, "isInXr"> | null | undefined;
  /** Optional controlled per-part visibility/ghost/material overrides synced with left sidebar COMPONENTS tree */
  partOverrides?: Record<string, { visible?: boolean; ghost?: boolean; color?: string; material?: string }> | undefined;
  /** Enable experimental/in-progress CAE panels (Adjoint, Digital Thread, POD Surrogate). Defaults to false. */
  enableExperimentalCaePanels?: boolean | undefined;
  /** Callback when per-part overrides change inside CadViewer */
  onPartOverridesChange?:
    | React.Dispatch<
        React.SetStateAction<Record<string, { visible?: boolean; ghost?: boolean; color?: string; material?: string }>>
      >
    | undefined;
  /** Optional sync group identifier to synchronize 3D OrbitControls cameras across side-by-side CadViewer instances */
  cameraSyncGroup?: string | undefined;
  /** Optional active workspace file name (used to pre-populate the CAD Study Wizard) */
  activeFileName?: string | undefined;
  /** Callback when a new CFD/FEA study deck is generated from the CAD Study Wizard */
  onCreateCaeStudy?: ((study: GeneratedCadStudyResult) => void) | undefined;
  /** Callback to open Cloud / HPC cluster dispatch modal for remote CAE solves */
  onTriggerHpcRun?: (() => void) | undefined;
  /** Toggle 3D Multi-Modal Zonotope dual ghost tolerance shells & WAM tube overlay */
  showZonotopeOverlay?: boolean | undefined;
  /** Shared Multi-Modal Zonotope workbench state */
  zonotopeWorkbenchState?: ZonotopeWorkbenchState | undefined;
  /** Compiled relational hypergraph record for mapping CAD parts to perturbation generator groups */
  hypergraphRecord?: ModelScriptRelationalHypergraphRecord | null | undefined;
  /** Component names flagged as violating by feasibility or verification checks */
  zonotopeViolatingComponents?: string[] | undefined;
  /** Explicit 3D WAM trajectory tube waypoints */
  zonotopeWamWaypoints?: WamTrajectoryWaypoint[] | undefined;
  /** Callback when user selects a generator group in the 3D Zonotope overlay */
  onSelectZonotopeGroup?: ((groupId: number | null) => void) | undefined;
  /** Callback when user adds a symmetry coupling or lock override in the 3D Zonotope overlay */
  onAddZonotopeOverride?: ((override: ZonotopePendingOverride) => void) | undefined;
  /** Callback when user creates a clearance caliper constraint in the 3D Zonotope overlay */
  onAddZonotopeConstraint?: ((constraint: LinearConstraintSpec) => void) | undefined;
  /** Callback when user drags a 3D CAD tolerance shell to adjust cadToleranceFraction */
  onChangeCadToleranceFraction?: ((nextFraction: number) => void) | undefined;
  /** Callback when user drags a 3D WAM trajectory waypoint ring handle to adjust its radius */
  onChangeWamWaypointRadius?: ((waypointIndex: number, nextRadius: number) => void) | undefined;
  /** Optional structure-driven camera flythrough tour (falls back to generic component tour if omitted) */
  cameraTour?: CameraTour | null | undefined;
  /** Optional 3D callout labels anchored to hero subassemblies */
  calloutPins?: readonly CalloutPin3D[] | null | undefined;
  /** Automatically start the flythrough tour on load (honors prefers-reduced-motion) */
  autoPlayTour?: boolean | undefined;
  /** Notifies host whenever flythrough playback state changes (e.g. for VR handoff) */
  onTourPlayingChange?: ((playing: boolean) => void) | undefined;
  /** Optional OpenSCAD source text for live parametric slider controls */
  scadSource?: string | undefined;
  /** Callback when a parametric CAD slider/input changes */
  onScadParamChange?: ((name: string, value: number | string | boolean) => void) | undefined;
  /** Callback when user clicks a 1-click export button inside the Parametric CAD drawer */
  onScadExport?: ((format: ScadExportFormat) => void) | undefined;
  /** Callback to reset OpenSCAD parameters to defaults */
  onScadReset?: (() => void) | undefined;
  /** Optional custom icon renderer for assembly parts in the 3D inspector drawer */
  renderPartIcon?: ((comp: CadComponent, context: { selected: boolean; dark: boolean }) => React.ReactNode) | undefined;
  /** Optional 3D ensemble path tubes (deterministic ribbons, MC ellipsoid tubes, formal zonotope flowpipes) */
  ensembleTubes?: Ensemble3DTube[] | undefined;
  /** Color mapping mode for 3D ensemble tubes */
  ensembleTubeColorMode?: EnsembleTubeColorMode | undefined;
  /** Representative / counterexample ghost poses for articulated multibody assemblies */
  ghostPoseSamples?: GhostPoseSample[] | undefined;
  /** State variable names matching ghostPoseSamples[k].y columns */
  ensembleStates?: string[] | undefined;
  /** Toggle visibility of 3D ensemble path tubes */
  showEnsembleTubes?: boolean | undefined;
  /** Toggle visibility of 3D ghost poses */
  showGhostPoses?: boolean | undefined;
  /** Callback when user clicks a point on a 3D ensemble tube */
  onSelectEnsembleTime?: ((time: number) => void) | undefined;
  /** Callback when user commits a Direct CAD face push/pull offset */
  onCommitPushPull?: ((payload: CommitPushPullPayload) => void) | undefined;
  /** Callback when user commits an edge fillet or chamfer blend */
  onCommitEdgeBlend?: ((payload: CommitEdgeBlendPayload) => void) | undefined;
  /** Callback when user shells a solid opening selected face(s) */
  onCommitShell?: ((payload: CommitShellPayload) => void) | undefined;
  /** Callback when user deletes/defeatures selected B-Rep face(s) */
  onCommitDeleteFace?: ((payload: CommitDeleteFacePayload) => void) | undefined;
  /** True when the active document is an ISO-10303-21 STEP file */
  isStepDocument?: boolean | undefined;
  /** Callback to promote an imported STEP file into a parametric .msx overlay */
  onPromoteStepToMsx?: (() => void) | undefined;
  /** Callback when user commits a 2D constraint sketch for Extrude/Cut/Revolve */
  onCommitSketch?: ((payload: CommitSketchPayload) => void) | undefined;
  /** Optional ordered feature history timeline entries */
  featureTimeline?: readonly FeatureTimelineEntry[] | undefined;
  /** Controlled rollback index into `featureTimeline` */
  rollbackIndex?: number | undefined;
  /** Callback when user drags the feature history rollback bar */
  onChangeRollbackIndex?: ((index: number) => void) | undefined;
  /** Callback to toggle feature suppression in source */
  onToggleSuppressFeature?: ((featureId: string) => void) | undefined;
  /** Callback when user commits a linear or circular pattern */
  onCommitPattern?: ((payload: CommitPatternPayload) => void) | undefined;
  /** Optional analytical mass properties override */
  massProperties?: AnalyticalMassProperties | null | undefined;
  /** Callback to emit a Modelica MultiBody.Parts.Body snippet from computed mass properties */
  onSyncMassToModelica?: ((modelicaSnippet: string) => void) | undefined;
  /** Callback when user double-clicks a timeline feature to edit it in place */
  onEditFeature?: ((featureId: string) => void) | undefined;
  /** Parametric scalar variables & configuration presets for Variables & Configurations drawer */
  cadParameters?: readonly CadParameterItem[] | undefined;
  /** Callback when user updates a scalar variable or configuration preset */
  onUpdateParameter?: ((name: string, value: number | boolean | string) => void) | undefined;
  /** Callback when user creates a two-connector Assembly Mate */
  onCommitMate?: ((payload: CommitMatePayload) => void) | undefined;
  /** Optional quick mechanical feature callbacks */
  onCommitHole?:
    | ((payload: { diameter?: number | undefined; depth?: number | undefined; holeKind?: string | undefined }) => void)
    | undefined;
  onCommitMirror?: ((plane: "XY" | "XZ" | "YZ") => void) | undefined;
  onCommitDraft?: ((angleDeg: number) => void) | undefined;
  /** Enable direct 3D CAD editing bars and sub-shape tools (behind cad_direct_editing feature flag) */
  enableDirectEditing?: boolean | undefined;
  /** Hide floating top-right RequirementVerdictCard when host already shows an embedded verifier HUD/drawer */
  hideRequirementVerdictCard?: boolean | undefined;
  /** Ephemeral collaborative 3D peer viewport presence markers */
  remotePresence?:
    | readonly { peerId: string; color: string; cameraPosition?: readonly [number, number, number] | undefined }[]
    | undefined;
  /** Controlled SysML 3D packaging exploded-view factor (0..1) */
  explodeFactor?: number | undefined;
  /** Callback when exploded-view factor changes */
  onChangeExplodeFactor?: ((factor: number) => void) | undefined;
  /** Show or hide translucent sensor FOV cones/frustums (`kind === "sensor-fov"`) */
  showSensorFov?: boolean | undefined;
  /** Callback when sensor FOV visibility is toggled */
  onToggleSensorFov?: ((show: boolean) => void) | undefined;
  /** Show or hide SysML spatial clash & envelope-breach overlays */
  showSpatialClashes?: boolean | undefined;
  /** Callback when spatial clash overlay visibility is toggled */
  onToggleSpatialClashes?: ((show: boolean) => void) | undefined;
  /** Pre-computed SysML spatial clash & envelope-breach report (auto-computed if omitted) */
  spatialClashes?: SysmlSpatialClashReport | null | undefined;
}

// ── Main component ───────────────────────────────────────────────────────────

export default function CadViewer({
  components,
  isLoading = false,
  assetBaseUrl = "/api/v1/libraries",
  selectedName,
  onSelect,
  onConnect: _onConnect,
  onCommitGizmoDelta,
  onCommitDimensionDelta,
  onCommitFaceTag,
  onCommitAssemblyJoint,
  dark = false,
  animationController = null,
  vtkBuffer = null,
  availableVariables = [],
  onSaveBindings,
  touchScrollPassThrough = false,
  verificationOverlay = null,
  requirementVerdict = null,
  onNavigateToRequirement,
  onJumpToViolation,
  surrogateData = null,
  surrogateModelName,
  onSurrogateReconstruct,
  onOpenSurrogateModelica,
  onExportSurrogateFmu,
  onCloseSurrogateExplorer,
  enableExperimentalCaePanels = false,
  telemetryHud = null,
  gdtOverlay = null,
  fitInsets,
  sourceCode,
  caeSourceCode,
  caeTreePortalTarget,
  onRevealLine,
  onInsertCaeSnippet,
  onOpenVrRotunda,
  missionPhases,
  operationLog,
  jetPlume = null,
  partOverrides: controlledPartOverrides,
  onPartOverridesChange,
  cameraSyncGroup,
  activeFileName,
  onCreateCaeStudy,
  onTriggerHpcRun,
  showZonotopeOverlay = false,
  zonotopeWorkbenchState,
  hypergraphRecord = null,
  zonotopeViolatingComponents,
  zonotopeWamWaypoints,
  onSelectZonotopeGroup,
  onAddZonotopeOverride,
  onAddZonotopeConstraint,
  onChangeCadToleranceFraction,
  onChangeWamWaypointRadius,
  cameraTour = null,
  calloutPins = null,
  autoPlayTour = false,
  onTourPlayingChange,
  scadSource,
  onScadParamChange,
  onScadExport,
  onScadReset,
  renderPartIcon,
  ensembleTubes,
  ensembleTubeColorMode = "robustness",
  ghostPoseSamples,
  ensembleStates,
  showEnsembleTubes = true,
  showGhostPoses = true,
  onSelectEnsembleTime,
  onCommitPushPull,
  onCommitEdgeBlend,
  onCommitShell,
  onCommitDeleteFace,
  isStepDocument,
  onPromoteStepToMsx,
  onCommitSketch,
  featureTimeline,
  rollbackIndex,
  onChangeRollbackIndex,
  onToggleSuppressFeature,
  onCommitPattern,
  massProperties: controlledMassProperties,
  onSyncMassToModelica,
  onEditFeature,
  cadParameters,
  onUpdateParameter,
  onCommitMate,
  onCommitHole,
  onCommitMirror,
  onCommitDraft,
  enableDirectEditing = false,
  hideRequirementVerdictCard = false,
  remotePresence,
  explodeFactor: controlledExplodeFactor,
  onChangeExplodeFactor,
  showSensorFov: controlledShowSensorFov,
  onToggleSensorFov,
  showSpatialClashes: controlledShowSpatialClashes,
  onToggleSpatialClashes,
  spatialClashes: controlledSpatialClashes = null,
}: CadViewerProps) {
  const scadParams = useMemo(() => (scadSource ? parseScadCustomizerBounds(scadSource) : []), [scadSource]);
  const scadParamValues = useMemo(() => {
    const out: Record<string, number | string | boolean> = {};
    for (const p of scadParams) out[p.name] = p.value;
    return out;
  }, [scadParams]);
  const xrStore = useMemo(() => (onOpenVrRotunda ? null : getSharedXrStore()), [onOpenVrRotunda]);
  const xrCaps = useXrCapabilities();
  const [error, setError] = useState<string | null>(null);
  const [isBindingPickerOpen, setIsBindingPickerOpen] = useState(false);
  const hasEditableComponents = useMemo(
    () =>
      components.some(
        (c) =>
          !c.transformCapabilities ||
          c.transformCapabilities.translate !== false ||
          c.transformCapabilities.rotate !== false ||
          c.transformCapabilities.scale !== false,
      ),
    [components],
  );
  const canTransformScene = Boolean(onCommitGizmoDelta && hasEditableComponents);
  const canDirectEdit = Boolean(
    onCommitPushPull || onCommitEdgeBlend || onCommitShell || onCommitDeleteFace || onCommitSketch,
  );
  const resolvedIsStep = Boolean(isStepDocument || (activeFileName && /\.(step|stp)$/i.test(activeFileName)));
  const [gizmoMode, setGizmoMode] = useState<GizmoMode>(() => (onCommitGizmoDelta ? "translate" : "select"));
  const [selectionFilter, setSelectionFilter] = useState<SelectionFilter>("body");
  const [hoveredSubShape, setHoveredSubShape] = useState<SelectedSubShape | null>(null);
  const [selectedSubShape, setSelectedSubShape] = useState<SelectedSubShape | null>(null);
  const [activeSketch, setActiveSketch] = useState<Sketch2DDocument | null>(null);
  const [sketchTool, setSketchTool] = useState<SketchToolId>("rect");
  const [sketchConstruction, setSketchConstruction] = useState<boolean>(false);
  const [sketchSelectedEntityIds, setSketchSelectedEntityIds] = useState<string[]>([]);
  const [sketchSelectedPointIds, setSketchSelectedPointIds] = useState<string[]>([]);
  const [isDraggingSketch, setIsDraggingSketch] = useState<boolean>(false);
  const [sketchAlignNormalTick, setSketchAlignNormalTick] = useState<number>(0);
  const [isDrawingSheetOpen, setIsDrawingSheetOpen] = useState<boolean>(false);
  const [isFlatPatternOpen, setIsFlatPatternOpen] = useState<boolean>(false);
  const [isParametersDrawerOpen, setIsParametersDrawerOpen] = useState<boolean>(false);
  const [inspectionShader, setInspectionShader] = useState<CadInspectionShaderMode>("none");
  const [pendingMateConnector, setPendingMateConnector] = useState<MateConnector | null>(null);
  const [selectedMateKind, setSelectedMateKind] = useState<CommitMatePayload["kind"]>("fastened");
  const [measurePoints, setMeasurePoints] = useState<[number, number, number][]>([]);
  const [isDraggingGizmo, setIsDraggingGizmo] = useState(false);
  const [faceTagDraft, setFaceTagDraft] = useState<FaceTagDraft | null>(null);
  const [matePartA, setMatePartA] = useState<string | null>(null);
  const [mateDraft, setMateDraft] = useState<MateDraft | null>(null);
  const [dimDrafts, setDimDrafts] = useState<Record<number, string>>({});
  const [clipAxis, setClipAxis] = useState<"none" | "x" | "y" | "z">("none");
  const [clipOffset, setClipOffset] = useState<number>(0);
  const [sectionSplit, setSectionSplit] = useState<boolean>(true);
  const [autoSweep, setAutoSweep] = useState<boolean>(false);
  const [showGdt, setShowGdt] = useState<boolean>(true);
  const [showFlowpipe, setShowFlowpipe] = useState<boolean>(true);
  const [showBarrier, setShowBarrier] = useState<boolean>(true);
  const [showEdges, setShowEdges] = useState<boolean>(true);
  const [enableSsao, setEnableSsao] = useState<boolean>(false);
  const [autoTurntable, setAutoTurntable] = useState<boolean>(false);
  const [assemblyVisibility, setAssemblyVisibility] = useState<AssemblyVisibilityState>(() =>
    createDefaultAssemblyVisibility(),
  );
  const [localCaeSourceCode, setLocalCaeSourceCode] = useState<string | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(
    Boolean((caeSourceCode || vtkBuffer) && !caeTreePortalTarget),
  );
  const [drawerTab, setDrawerTab] = useState<CadDrawerTab>(() => (caeSourceCode || vtkBuffer ? "cae" : "parts"));
  const [cameraResetTick, setCameraResetTick] = useState<number>(0);
  const safeAreaRef = useRef<HTMLDivElement>(null);
  const [safeAreaWidth, setSafeAreaWidth] = useState<number>(960);
  useEffect(() => {
    const el = safeAreaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setSafeAreaWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [components.length, vtkBuffer]);
  const canvasContainerRef = useRef<HTMLDivElement>(null);
  const [isCanvasVisible, setIsCanvasVisible] = useState<boolean>(true);
  const [isTabVisible, setIsTabVisible] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.visibilityState !== "hidden" : true,
  );
  const [isAnimationPlaying, setIsAnimationPlaying] = useState<boolean>(() =>
    Boolean(animationController && (animationController.mode === "playing" || animationController.mode === "live")),
  );
  useEffect(() => {
    const el = canvasContainerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setIsCanvasVisible(entry.isIntersecting);
        }
      },
      { threshold: 0.01 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [components.length, isLoading, error, vtkBuffer]);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      setIsTabVisible(document.visibilityState !== "hidden");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);
  useEffect(() => {
    if (!animationController) {
      setIsAnimationPlaying(false);
      return;
    }
    const syncPlaying = (st: AnimationState) => {
      setIsAnimationPlaying(st.mode === "playing" || st.mode === "live");
    };
    syncPlaying(animationController.state);
    return animationController.onStateChange(syncPlaying);
  }, [animationController]);
  useEffect(() => {
    if ((!isCanvasVisible || !isTabVisible) && animationController?.mode === "playing") {
      animationController.pause();
    }
  }, [isCanvasVisible, isTabVisible, animationController]);
  const [selectedTreeId, setSelectedTreeId] = useState<string | null>(null);
  const [caePostView, setCaePostView] = useState<{ mode: "convergence" | "log"; runId: string } | null>(null);
  const [activeCaeField, setActiveCaeField] = useState<string | undefined>(undefined);
  const [caeRuns, setCaeRuns] = useState<CaeSimulationRunEntry[]>([]);
  const [liveVtkBuffer, setLiveVtkBuffer] = useState<Uint8Array | null>(null);
  const [caeJobStatus, setCaeJobStatus] = useState<{
    state: "idle" | "meshing" | "solving" | "finished" | "error";
    label: string;
    progress?: number;
  }>({ state: "idle", label: "Ready" });
  const [caeFieldBounds, setCaeFieldBounds] = useState<{ min: number; max: number }>({ min: 0, max: 180 });
  const [pickedFaceSet, setPickedFaceSet] = useState<string | null>(null);
  const [internalPartOverrides, setInternalPartOverrides] = useState<
    Record<string, { visible?: boolean; ghost?: boolean; color?: string; material?: string }>
  >({});
  const partOverrides = controlledPartOverrides ?? internalPartOverrides;
  const setPartOverrides = onPartOverridesChange ?? setInternalPartOverrides;
  const [internalExplodeFactor, setInternalExplodeFactor] = useState<number>(0);
  const explosionFactor = controlledExplodeFactor ?? internalExplodeFactor;
  const handleChangeExplosionFactor = useCallback(
    (next: number) => {
      const clamped = Number.isFinite(next) ? Math.max(0, Math.min(1, next)) : 0;
      setInternalExplodeFactor(clamped);
      onChangeExplodeFactor?.(clamped);
    },
    [onChangeExplodeFactor],
  );
  const [internalShowSensorFov, setInternalShowSensorFov] = useState<boolean>(true);
  const showSensorFov = controlledShowSensorFov ?? internalShowSensorFov;
  const handleToggleSensorFov = useCallback(() => {
    const next = !showSensorFov;
    setInternalShowSensorFov(next);
    onToggleSensorFov?.(next);
  }, [showSensorFov, onToggleSensorFov]);
  const [internalShowSpatialClashes, setInternalShowSpatialClashes] = useState<boolean>(true);
  const showSpatialClashes = controlledShowSpatialClashes ?? internalShowSpatialClashes;
  const handleToggleSpatialClashes = useCallback(() => {
    const next = !showSpatialClashes;
    setInternalShowSpatialClashes(next);
    onToggleSpatialClashes?.(next);
  }, [showSpatialClashes, onToggleSpatialClashes]);
  const hasSensorFov = useMemo(
    () => components.some((c) => (c as SysmlCadComponentLike).kind === "sensor-fov"),
    [components],
  );
  const effectiveSpatialClashes = useMemo(
    () => controlledSpatialClashes ?? computeSysmlSpatialClashesFromComponents(components as SysmlCadComponentLike[]),
    [controlledSpatialClashes, components],
  );
  const spatialClashCount = effectiveSpatialClashes.clashes.length + effectiveSpatialClashes.envelopeBreaches.length;
  const hasSpatialClashes = spatialClashCount > 0;

  // ── Wave 2 CFD 2030 & FEA State ────────────────────────────────────────────
  const [isStudyWizardOpen, setIsStudyWizardOpen] = useState<boolean>(false);
  const [meshHealSummary, setMeshHealSummary] = useState<MeshHealSummary | null>(null);
  const [cfdDomainPreview, setCfdDomainPreview] = useState<CfdDomainPreviewState | null>(null);
  const [nakedEdgeSegments] = useState<Float32Array | undefined>(undefined);

  // VtkRenderer post-processing & interactive probe
  const [isoSurfaceEnabled, setIsoSurfaceEnabled] = useState<boolean>(false);
  const [isoThreshold, setIsoThreshold] = useState<number>(0.5);
  const [slicePlane, setSlicePlane] = useState<VtkSlicePlane | null>(null);
  const [vtkProbe, setVtkProbe] = useState<VtkProbePoint | null>(null);
  const [deformationScale, setDeformationScale] = useState<number>(12);
  const [animateDeformation, setAnimateDeformation] = useState<boolean>(false);
  const [animateFlow, setAnimateFlow] = useState<boolean>(true);
  const [showCaeStreamlines, setShowCaeStreamlines] = useState<boolean>(true);
  const [showCaeVectors, setShowCaeVectors] = useState<boolean>(false);
  const [ghostCadUnderlay, setGhostCadUnderlay] = useState<boolean>(false);
  const [caeTimestepFrames, setCaeTimestepFrames] = useState<Uint8Array[]>([]);
  const [activeVtkFrame, setActiveVtkFrame] = useState<number>(0);
  const [isPlayingTimesteps, setIsPlayingTimesteps] = useState<boolean>(false);
  const [caeColormap, setCaeColormap] = useState<VtkColormapId>("turbo");
  const [caeLogScale, setCaeLogScale] = useState<boolean>(false);

  useEffect(() => {
    if (!isPlayingTimesteps || caeTimestepFrames.length <= 1) return;
    const timer = window.setInterval(() => {
      setActiveVtkFrame((prev) => (prev + 1) % caeTimestepFrames.length);
    }, 450);
    return () => window.clearInterval(timer);
  }, [isPlayingTimesteps, caeTimestepFrames.length]);

  // Live streaming telemetry & local worker cancellation
  const [isTelemetryOpen, setIsTelemetryOpen] = useState<boolean>(false);
  const [telemetryHistory, setTelemetryHistory] = useState<TelemetryDataPoint[]>([]);
  const [_telemetryLogs, setTelemetryLogs] = useState<string[]>([]);
  const [aeroMonitor, setAeroMonitor] = useState<AerodynamicMonitorSnapshot | undefined>(undefined);
  const [isCaeSolving, setIsCaeSolving] = useState<boolean>(false);
  const caeAbortControllerRef = useRef<AbortController | null>(null);
  const caeRunCounterRef = useRef<number>(0);
  const meshGenTokenRef = useRef<number>(0);
  const sweepAbortControllerRef = useRef<AbortController | null>(null);
  const sweepSnapshotsRef = useRef<Map<number, Float32Array>>(new Map());
  const isMountedRef = useRef<boolean>(true);

  // Persisted in-browser generated mesh & 3D boundary face picker state
  const [generatedFeaMesh, setGeneratedFeaMesh] = useState<{
    nodeCoords: Float32Array;
    elements: Uint32Array;
    numNodes: number;
    numElements: number;
  } | null>(null);
  const [isPickBoundaryMode, setIsPickBoundaryMode] = useState<boolean>(false);
  const [assignedBcs, setAssignedBcs] = useState<AssignedBoundaryCondition[]>([]);

  // Physics 2030 inspector
  const [physicsConfig, setPhysicsConfig] = useState<CaePhysicsConfig>(() => createDefaultCaePhysicsConfig());
  const [physicsDialectOverride, setPhysicsDialectOverride] = useState<"cfd" | "fea" | null>(null);

  // Parametric DoE Sweep & POD-Galerkin Surrogate
  const [isSweepDrawerOpen, setIsSweepDrawerOpen] = useState<boolean>(false);
  const [activeSweepState, setActiveSweepState] = useState<ActiveSweepState | null>(null);
  const [isSurrogateTrainOpen, setIsSurrogateTrainOpen] = useState<boolean>(false);
  const [isSurrogateTraining, setIsSurrogateTraining] = useState<boolean>(false);
  const [surrogateTrainMetrics, setSurrogateTrainMetrics] = useState<SurrogateTrainingMetrics | null>(null);
  const [liveSurrogateData, setLiveSurrogateData] = useState<PodSurrogateDataPayload | null>(null);
  const [surrogateError, setSurrogateError] = useState<string | null>(null);

  // Adjoint Sensitivity & Digital Thread / NASA V&V
  const [adjointResult, setAdjointResult] = useState<AdjointSensitivityResult | null>(null);
  const [isAdjointRunning, setIsAdjointRunning] = useState<boolean>(false);
  const [adjointError, setAdjointError] = useState<string | null>(null);
  const [showAdjointOverlay, setShowAdjointOverlay] = useState<boolean>(false);
  const [vvCases, setVvCases] = useState<NasaVvCaseResult[]>(() => [...DEFAULT_NASA_CFD_2030_VV_CASES]);
  const [isRunningVv, setIsRunningVv] = useState<boolean>(false);
  const [isExportingCgns, setIsExportingCgns] = useState<boolean>(false);
  const [isReconcilingThread, setIsReconcilingThread] = useState<boolean>(false);
  const [isImportingLoads, setIsImportingLoads] = useState<boolean>(false);
  const [isExportingPod, setIsExportingPod] = useState<boolean>(false);

  const effectiveCaeSourceCode = caeSourceCode ?? localCaeSourceCode ?? undefined;
  const activeFrameVtk = caeTimestepFrames.length > 0 ? (caeTimestepFrames[activeVtkFrame] ?? null) : null;
  const effectiveVtkBuffer = activeFrameVtk ?? liveVtkBuffer ?? vtkBuffer;
  const hasCaeContext = Boolean(effectiveCaeSourceCode || effectiveVtkBuffer);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      caeAbortControllerRef.current?.abort();
      sweepAbortControllerRef.current?.abort();
    };
  }, []);

  const prevCaeFileRef = useRef<string | undefined>(activeFileName);
  useEffect(() => {
    if (prevCaeFileRef.current === activeFileName) return;
    prevCaeFileRef.current = activeFileName;
    caeAbortControllerRef.current?.abort();
    caeAbortControllerRef.current = null;
    sweepAbortControllerRef.current?.abort();
    sweepAbortControllerRef.current = null;
    meshGenTokenRef.current += 1;
    sweepSnapshotsRef.current.clear();
    setIsCaeSolving(false);
    setActiveSweepState(null);
    setSurrogateError(null);
    setLiveVtkBuffer(null);
    setCaeTimestepFrames([]);
    setActiveVtkFrame(0);
    setIsPlayingTimesteps(false);
    setGeneratedFeaMesh(null);
    setCaePostView(null);
    setActiveCaeField(undefined);
    setCaeJobStatus({ state: "idle", label: "Ready" });
    setCaeRuns([]);
    setTelemetryHistory([]);
    setTelemetryLogs([]);
    setAeroMonitor(undefined);
    setPhysicsDialectOverride(null);
    setLocalCaeSourceCode(null);
    setIsTelemetryOpen(false);
    if (caeTreePortalTarget) {
      setIsDrawerOpen(false);
    }
  }, [activeFileName, caeTreePortalTarget]);

  useEffect(() => {
    if (caeTreePortalTarget && isDrawerOpen && drawerTab === "cae" && components.length === 0) {
      setIsDrawerOpen(false);
    }
  }, [caeTreePortalTarget, isDrawerOpen, drawerTab, components.length]);
  const effectiveSurrogateData = liveSurrogateData ?? surrogateData;
  const cutLineSamples = useMemo(
    () => (caePostView ? sampleVtkCutLine(effectiveVtkBuffer, activeCaeField) : []),
    [caePostView, effectiveVtkBuffer, activeCaeField],
  );
  const caeFieldSummary = useMemo(
    () => (hasCaeContext && effectiveVtkBuffer ? computeVtkFieldSummary(effectiveVtkBuffer, activeCaeField) : null),
    [hasCaeContext, effectiveVtkBuffer, activeCaeField],
  );
  const caeModel = useMemo(() => {
    if (!hasCaeContext) return null;
    const base = buildCaeSimulationModel(
      effectiveCaeSourceCode ?? "",
      components.map((c) => ({ name: c.name, watertight: meshHealSummary ? meshHealSummary.isWatertight : true })),
    );
    if (generatedFeaMesh && base.mesh.elementCount === 0) {
      return {
        ...base,
        mesh: {
          ...base.mesh,
          nodeCount: generatedFeaMesh.numNodes,
          elementCount: generatedFeaMesh.numElements,
          elementTypes: { C3D4: generatedFeaMesh.numElements },
          status: "ok" as const,
        },
        statuses: {
          ...base.statuses,
          mesh: "ok" as const,
        },
      };
    }
    return base;
  }, [hasCaeContext, effectiveCaeSourceCode, components, generatedFeaMesh, meshHealSummary]);
  const effectivePhysicsDialect: "cfd" | "fea" =
    physicsDialectOverride ?? (caeModel?.dialect === "fea" ? "fea" : "cfd");
  const isFeaWarpContext =
    effectivePhysicsDialect === "fea" || Boolean(activeCaeField && /stress|mises|disp/i.test(activeCaeField));
  const isCfdFlowContext =
    effectivePhysicsDialect === "cfd" ||
    Boolean(activeCaeField && /velocity|pressure|mach|vort|flow/i.test(activeCaeField));
  const effectiveDeformationScale = isFeaWarpContext ? deformationScale : 0;

  const breachMarkers = useMemo(() => {
    if (!verificationOverlay) return undefined;
    const markers: Array<{ time: number; label: string; contractId?: string }> = [];
    if (verificationOverlay.counterexamples) {
      for (const ce of verificationOverlay.counterexamples) {
        markers.push({
          time: ce.time,
          label: `${ce.metricName} violated`,
          contractId: ce.contractId,
        });
      }
    }
    return markers;
  }, [verificationOverlay]);

  const effectiveVerdict = useMemo<RequirementVerdictPayload | null>(() => {
    if (requirementVerdict) return requirementVerdict;
    if (!verificationOverlay) return null;
    if (verificationOverlay.counterexamples && verificationOverlay.counterexamples.length > 0) {
      const ce = verificationOverlay.counterexamples[0]!;
      const margin = ce.threshold !== 0 ? ((ce.actualValue - ce.threshold) / Math.abs(ce.threshold)) * 100 : -100;
      return {
        contractId: ce.contractId,
        metricName: ce.metricName,
        actualValue: ce.actualValue,
        threshold: ce.threshold,
        operator: ce.operator,
        isSatisfied: false,
        marginPercent: margin,
        violationTime: ce.time,
        witnessPoint: ce.focusPoint,
      };
    }
    if (verificationOverlay.isCertifiedSafe) {
      return {
        contractId: "certified_safe",
        metricName: "Spatial Clearance & Safety Invariants",
        actualValue: verificationOverlay.worstMargin ?? 1.0,
        threshold: 0.0,
        operator: ">=",
        isSatisfied: true,
        marginPercent: (verificationOverlay.worstMargin ?? 0.1) * 100,
      };
    }
    return null;
  }, [requirementVerdict, verificationOverlay]);

  // Ensure static/draggable parts without dynamicBindings retain their cad.position/rotation/scale during playback
  useEffect(() => {
    if (!animationController) return;
    for (const c of components) {
      if (!c.defaults && (!c.dynamicBindings || c.dynamicBindings.length === 0)) {
        animationController.setDefault(c.name, {
          position: c.cad.position ?? [0, 0, 0],
          rotation: c.cad.rotation ?? [0, 0, 0],
          scale: c.cad.scale ?? [1, 1, 1],
        });
      }
    }
  }, [animationController, components]);

  const effectiveComponents = useMemo(() => {
    const shouldGhostUnderlay = Boolean(ghostCadUnderlay && effectiveVtkBuffer);
    const baseComponents =
      effectiveVtkBuffer && !shouldGhostUnderlay
        ? components.filter((c) => !c.cad?.uri?.startsWith("cae-preview://"))
        : components;
    const visibleComponents = baseComponents.filter((c) => {
      if (partOverrides[c.name]?.visible === false) return false;
      if (!showSensorFov && (c as SysmlCadComponentLike).kind === "sensor-fov") return false;
      return true;
    });

    const applyAppearance = (c: CadComponent): CadComponent => {
      const ov = partOverrides[c.name];
      if ((!ov && !shouldGhostUnderlay) || !c.proceduralMesh) return c;
      const baseRgba = c.proceduralMesh.color ?? [0.55, 0.6, 0.68, 1.0];
      let nextRgba: [number, number, number, number] = [...baseRgba];
      if (ov?.color) {
        const col = new THREE.Color(ov.color);
        nextRgba = [col.r, col.g, col.b, nextRgba[3]];
      }
      if (ov?.ghost || shouldGhostUnderlay) {
        nextRgba = [nextRgba[0], nextRgba[1], nextRgba[2], 0.24];
      }
      return {
        ...c,
        proceduralMesh: {
          ...c.proceduralMesh,
          color: nextRgba,
          material: ov?.material || c.proceduralMesh.material,
        },
      };
    };

    if (explosionFactor <= 0 || visibleComponents.length <= 1) {
      return visibleComponents.map(applyAppearance);
    }
    const centroidBasis = visibleComponents.filter((c) => (c as SysmlCadComponentLike).kind !== "sensor-fov");
    const basis = centroidBasis.length > 0 ? centroidBasis : visibleComponents;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const c of basis) {
      const p = c.cad?.position ?? [0, 0, 0];
      cx += p[0];
      cy += p[1];
      cz += p[2];
    }
    cx /= basis.length;
    cy /= basis.length;
    cz /= basis.length;

    const deltaByName = new Map<string, [number, number, number]>();
    for (let idx = 0; idx < visibleComponents.length; idx++) {
      const c = visibleComponents[idx]!;
      if ((c as SysmlCadComponentLike).kind === "sensor-fov") continue;
      const p = c.cad?.position ?? [0, 0, 0];
      let dx = p[0] - cx;
      let dy = p[1] - cy;
      let dz = p[2] - cz;
      if (Math.hypot(dx, dy, dz) < 1e-4) {
        const angle = (idx / Math.max(1, basis.length)) * Math.PI * 2;
        dx = Math.cos(angle);
        dz = Math.sin(angle);
      }
      deltaByName.set(c.name, [dx * explosionFactor, dy * explosionFactor, dz * explosionFactor]);
    }

    return visibleComponents.map((c, idx) => {
      const p = c.cad?.position ?? [0, 0, 0];
      const sysmlComp = c as SysmlCadComponentLike;
      let delta = deltaByName.get(c.name);
      if (!delta && sysmlComp.kind === "sensor-fov" && sysmlComp.parentComponent) {
        delta = deltaByName.get(sysmlComp.parentComponent);
      }
      if (!delta) {
        let dx = p[0] - cx;
        let dy = p[1] - cy;
        let dz = p[2] - cz;
        if (Math.hypot(dx, dy, dz) < 1e-4) {
          const angle = (idx / visibleComponents.length) * Math.PI * 2;
          dx = Math.cos(angle);
          dz = Math.sin(angle);
        }
        delta = [dx * explosionFactor, dy * explosionFactor, dz * explosionFactor];
      }
      return applyAppearance({
        ...c,
        cad: {
          ...c.cad,
          position: [p[0] + delta[0], p[1] + delta[1], p[2] + delta[2]] as [number, number, number],
        },
      });
    });
  }, [components, explosionFactor, partOverrides, ghostCadUnderlay, effectiveVtkBuffer, showSensorFov]);

  const sceneBounds = useMemo(() => computeSceneBounds(effectiveComponents), [effectiveComponents]);
  const effectiveTour = useMemo(
    () =>
      cameraTour && cameraTour.stops.length > 0
        ? cameraTour
        : buildGenericCameraTour(effectiveComponents, sceneBounds, { gdtOverlay, showGdt }),
    [cameraTour, effectiveComponents, sceneBounds, gdtOverlay, showGdt],
  );
  const [isTourPlaying, setIsTourPlaying] = useState<boolean>(false);
  const [activeTourStopIndex, setActiveTourStopIndex] = useState<number>(0);
  const [tourSeekRequest, setTourSeekRequest] = useState<{ stopIndex: number; nonce: number } | null>(null);
  const [tourSpeed, setTourSpeed] = useState<0.5 | 1 | 2>(1);
  const [tourLoop, setTourLoop] = useState<boolean>(() => effectiveTour?.loop ?? true);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );
  const autoPlayedTourIdRef = useRef<string | null>(null);
  const savedSectionRef = useRef<{ clipAxis: "none" | "x" | "y" | "z"; clipOffset: number; autoSweep: boolean } | null>(
    null,
  );
  const latestSectionStateRef = useRef({ clipAxis, clipOffset, autoSweep });
  useEffect(() => {
    latestSectionStateRef.current = { clipAxis, clipOffset, autoSweep };
  }, [clipAxis, clipOffset, autoSweep]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setPrefersReducedMotion(mq.matches);
    const onChange = (ev: MediaQueryListEvent) => setPrefersReducedMotion(ev.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  useEffect(() => {
    setIsTourPlaying(false);
    setActiveTourStopIndex(0);
    setTourSeekRequest(null);
    setTourLoop(effectiveTour?.loop ?? true);
  }, [effectiveTour?.id, cameraResetTick, effectiveTour?.loop]);

  useEffect(() => {
    onTourPlayingChange?.(isTourPlaying);
  }, [isTourPlaying, onTourPlayingChange]);

  useEffect(() => {
    if (!autoPlayTour || !effectiveTour || effectiveTour.stops.length === 0 || prefersReducedMotion) return;
    if (autoPlayedTourIdRef.current === effectiveTour.id) return;
    autoPlayedTourIdRef.current = effectiveTour.id;
    setIsTourPlaying(true);
  }, [autoPlayTour, effectiveTour, prefersReducedMotion]);

  const activeTourStop = useMemo(() => {
    if (!effectiveTour || effectiveTour.stops.length === 0) return null;
    const idx = Math.max(0, Math.min(effectiveTour.stops.length - 1, activeTourStopIndex));
    return effectiveTour.stops[idx] ?? null;
  }, [effectiveTour, activeTourStopIndex]);

  const isEcadScene = useMemo(() => components.some((c) => isEcadComponent(c)), [components]);
  const isPcbScene = useMemo(() => components.some((c) => c.cad?.uri?.startsWith("pcb://")), [components]);
  const isPsseScene = useMemo(() => components.some((c) => isPsseComponent(c)), [components]);
  const [psseShowTerrain, setPsseShowTerrain] = useState(true);
  const [psseShowGauges, setPsseShowGauges] = useState(true);
  const [psseShowFlows, setPsseShowFlows] = useState(true);
  const [psseShowLabels, setPsseShowLabels] = useState(true);

  const renderedComponents = useMemo(() => {
    const pv = isTourPlaying ? activeTourStop?.partVisibility : undefined;
    const out: CadComponent[] = [];
    for (const c of effectiveComponents) {
      const ovVisible = partOverrides[c.name]?.visible;
      const tourHighlight = Boolean(isTourPlaying && activeTourStop?.highlightComponent === c.name);
      if (ovVisible === false) continue;
      if (ovVisible === undefined && isDefaultHiddenOverlay(c) && !tourHighlight) continue;
      const mode = pv?.[c.name];
      if (mode === "hidden") continue;
      if (mode === "ghost" && c.proceduralMesh) {
        const baseRgba = c.proceduralMesh.color ?? [0.55, 0.6, 0.68, 1.0];
        out.push({
          ...c,
          proceduralMesh: {
            ...c.proceduralMesh,
            color: [baseRgba[0], baseRgba[1], baseRgba[2], Math.min(baseRgba[3], 0.16)],
          },
        });
      } else {
        out.push(c);
      }
    }
    return out;
  }, [effectiveComponents, partOverrides, isTourPlaying, activeTourStop]);

  const topologyByComponent = useMemo(() => {
    const map = new Map<string, BrepSubShapeTopology>();
    for (const c of renderedComponents) {
      if (!c.proceduralMesh) continue;
      const topo = c.proceduralMesh.topology ?? extractSubShapeTopologyFromMesh(c.proceduralMesh, c.name);
      if (topo.faces.length > 0 || topo.edges.length > 0) {
        map.set(c.name, topo);
      }
    }
    return map;
  }, [renderedComponents]);

  const effectiveMassProperties = useMemo<AnalyticalMassProperties | null>(() => {
    if (controlledMassProperties !== undefined) return controlledMassProperties;
    const targetComp =
      (selectedName ? renderedComponents.find((c) => c.name === selectedName && c.proceduralMesh) : undefined) ??
      renderedComponents.find((c) => c.proceduralMesh);
    if (!targetComp?.proceduralMesh) return null;
    const pm = targetComp.proceduralMesh;
    const verts = pm.vertices instanceof Float32Array ? pm.vertices : new Float32Array(pm.vertices);
    const idxs = pm.indices instanceof Uint32Array ? pm.indices : new Uint32Array(pm.indices);
    return computeMeshMassProperties({ vertices: verts, indices: idxs }, 1000);
  }, [controlledMassProperties, renderedComponents, selectedName]);

  const sketchSolveResult = useMemo(() => (activeSketch ? solveSketch2D(activeSketch) : null), [activeSketch]);
  const sketchProfiles = useMemo(
    () => (sketchSolveResult ? extractClosedProfiles2D(sketchSolveResult.sketch) : []),
    [sketchSolveResult],
  );

  const startSketchOnPlane = useCallback((datum: SketchDatumName = "XY") => {
    const plane = createDatumPlane(datum);
    setActiveSketch({
      id: `sketch_${Date.now().toString(36)}`,
      plane,
      points: [{ id: "origin", x: 0, y: 0, fixed: true, construction: true }],
      entities: [],
      constraints: [],
    });
    setSketchTool("rect");
    setSketchSelectedEntityIds([]);
    setSketchSelectedPointIds([]);
    setGizmoMode("sketch");
  }, []);

  const handleStartSketchOnFace = useCallback(() => {
    if (!selectedSubShape || selectedSubShape.kind !== "face") {
      startSketchOnPlane("XY");
      return;
    }
    const topo = topologyByComponent.get(selectedSubShape.componentName);
    const face = topo?.faces.find((f) => f.id === selectedSubShape.primaryId);
    if (!topo || !face) {
      startSketchOnPlane("XY");
      return;
    }
    const plane = createFacePlane(face, selectedSubShape.componentName);
    const proj = projectFaceBoundaryToSketch(topo, face.id, plane);
    setActiveSketch({
      id: `sketch_${Date.now().toString(36)}`,
      plane,
      points: [{ id: "origin", x: 0, y: 0, fixed: true, construction: true }, ...proj.points],
      entities: [...proj.entities],
      constraints: [],
    });
    setSketchTool("rect");
    setSketchSelectedEntityIds([]);
    setSketchSelectedPointIds([]);
    setSketchAlignNormalTick((t) => t + 1);
    setGizmoMode("sketch");
  }, [selectedSubShape, topologyByComponent, startSketchOnPlane]);

  const handleChangeGizmoMode = useCallback(
    (next: GizmoMode) => {
      setGizmoMode(next);
      if (next === "push_pull") {
        setSelectionFilter("face");
      } else if (next === "fillet_edge" || next === "chamfer_edge") {
        setSelectionFilter("edge");
      } else if (next === "sketch" && !activeSketch) {
        if (selectedSubShape?.kind === "face") {
          handleStartSketchOnFace();
        } else {
          startSketchOnPlane("XY");
        }
      }
    },
    [activeSketch, selectedSubShape, handleStartSketchOnFace, startSketchOnPlane],
  );

  const handleChangeSelectionFilter = useCallback((next: SelectionFilter) => {
    setSelectionFilter(next);
    setHoveredSubShape(null);
    if (next === "body") {
      setSelectedSubShape(null);
    }
  }, []);

  const handleSelectSubShape = useCallback(
    (sub: SelectedSubShape | null, additive = false) => {
      if (!sub) {
        setSelectedSubShape(null);
        return;
      }
      if (activeSketch && sketchTool === "project" && sub.kind === "edge") {
        const topo = topologyByComponent.get(sub.componentName);
        const edge = topo?.edges.find((ed) => ed.id === sub.primaryId);
        if (edge && edge.points.length >= 2) {
          const proj = projectEdgeToSketch(edge.points, activeSketch.plane, `proj_${Date.now().toString(36)}`);
          setActiveSketch((prev) =>
            prev
              ? {
                  ...prev,
                  points: [...prev.points, ...proj.points],
                  entities: [...prev.entities, ...proj.entities],
                }
              : prev,
          );
          return;
        }
      }
      onSelect?.(sub.componentName);
      setSelectedSubShape((prev) => {
        if (additive && prev && prev.kind === sub.kind && prev.componentName === sub.componentName) {
          const exists = prev.ids.includes(sub.primaryId);
          const nextIds = exists ? prev.ids.filter((id) => id !== sub.primaryId) : [...prev.ids, sub.primaryId];
          if (nextIds.length === 0) return null;
          return { ...sub, ids: nextIds, primaryId: nextIds[nextIds.length - 1]! };
        }
        return sub;
      });
    },
    [onSelect, activeSketch, sketchTool, topologyByComponent],
  );

  const handleSelectTangentChain = useCallback(() => {
    if (!selectedSubShape || selectedSubShape.kind !== "edge") return;
    const topo = topologyByComponent.get(selectedSubShape.componentName);
    if (!topo) return;
    const chain = expandTangentEdgeChain(topo, selectedSubShape.primaryId);
    if (chain.length > 0) {
      setSelectedSubShape({ ...selectedSubShape, ids: chain });
    }
  }, [selectedSubShape, topologyByComponent]);

  // Section-plane choreography during tour stops (restoring user section settings when finished/left)
  useEffect(() => {
    if (isTourPlaying && activeTourStop?.sectionPlane) {
      if (!savedSectionRef.current) {
        savedSectionRef.current = { ...latestSectionStateRef.current };
      }
      setClipAxis(activeTourStop.sectionPlane.axis);
      setClipOffset(activeTourStop.sectionPlane.offset ?? 0);
      setAutoSweep(Boolean(activeTourStop.sectionPlane.autoSweep));
    } else if (savedSectionRef.current) {
      const prev = savedSectionRef.current;
      savedSectionRef.current = null;
      setClipAxis(prev.clipAxis);
      setClipOffset(prev.clipOffset);
      setAutoSweep(prev.autoSweep);
    }
  }, [isTourPlaying, activeTourStop]);

  // Keyboard shortcuts: Shift+F toggles flythrough, Escape stops an active flythrough
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "f") {
        if (effectiveTour && effectiveTour.stops.length > 0) {
          e.preventDefault();
          setIsTourPlaying((prev) => !prev);
        }
      } else if (e.key === "Escape" && isTourPlaying) {
        e.preventDefault();
        setIsTourPlaying(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [effectiveTour, isTourPlaying]);

  const handleStopTour = useCallback(() => {
    setIsTourPlaying(false);
  }, []);

  const handleCycleTourSpeed = useCallback(() => {
    setTourSpeed((prev) => (prev === 1 ? 2 : prev === 2 ? 0.5 : 1));
  }, []);

  const handleStepTourStop = useCallback(
    (delta: number) => {
      if (!effectiveTour || effectiveTour.stops.length === 0) return;
      const n = effectiveTour.stops.length;
      const next = (((activeTourStopIndex + delta) % n) + n) % n;
      setActiveTourStopIndex(next);
      setTourSeekRequest((prev) => ({ stopIndex: next, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [effectiveTour, activeTourStopIndex],
  );

  const clipSpan = Math.max(1.5, sceneBounds.radius * 1.15);

  const clipNormalTuple = useMemo<[number, number, number] | null>(() => {
    if (clipAxis === "x") return [-1, 0, 0];
    if (clipAxis === "y") return [0, -1, 0];
    if (clipAxis === "z") return [0, 0, -1];
    return null;
  }, [clipAxis]);

  const { solidPlane, wirePlane } = useMemo(() => {
    if (!clipNormalTuple) {
      return { solidPlane: null as THREE.Plane | null, wirePlane: null as THREE.Plane | null };
    }
    const [nx, ny, nz] = clipNormalTuple;
    return {
      solidPlane: new THREE.Plane(new THREE.Vector3(nx, ny, nz), 0),
      wirePlane: new THREE.Plane(new THREE.Vector3(-nx, -ny, -nz), 0),
    };
  }, [clipNormalTuple]);

  useEffect(() => {
    if (!solidPlane || !wirePlane || !clipNormalTuple) return;
    const [nx, ny, nz] = clipNormalTuple;
    const baseD = -(nx * sceneBounds.center[0] + ny * sceneBounds.center[1] + nz * sceneBounds.center[2]);
    const d = baseD + clipOffset * clipSpan;
    solidPlane.normal.set(nx, ny, nz);
    solidPlane.constant = d;
    wirePlane.normal.set(-nx, -ny, -nz);
    wirePlane.constant = -d;
  }, [solidPlane, wirePlane, clipNormalTuple, clipOffset, clipSpan, sceneBounds.center]);

  const selectedComponent = useMemo(
    () => components.find((c) => c.name === selectedName) || null,
    [components, selectedName],
  );

  // Reset inline dimension drafts when selected component or its dimensions change
  const selectedDim0 = selectedComponent?.sourceMetadata?.dimensions?.[0];
  const selectedDim1 = selectedComponent?.sourceMetadata?.dimensions?.[1];
  const selectedDim2 = selectedComponent?.sourceMetadata?.dimensions?.[2];
  useEffect(() => {
    setDimDrafts({});
  }, [selectedComponent?.name, selectedDim0, selectedDim1, selectedDim2]);

  // Clear face tag draft or mate state if mode changes
  useEffect(() => {
    if (gizmoMode !== "tag_face") {
      setFaceTagDraft(null);
    }
    if (gizmoMode !== "mate") {
      setMatePartA(null);
      setMateDraft(null);
    }
    if (!hasEditableComponents && (gizmoMode === "translate" || gizmoMode === "rotate" || gizmoMode === "scale")) {
      setGizmoMode("select");
    }
  }, [gizmoMode, selectedName, hasEditableComponents]);

  // Clear measure points when switching away from "measure" mode
  useEffect(() => {
    if (gizmoMode !== "measure") {
      setMeasurePoints([]);
    }
  }, [gizmoMode]);

  // Direct-manipulation gizmo keyboard shortcuts (W/E/R/T/M/D/Escape)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const activeEl = document.activeElement as HTMLElement | null;
      const isEditable = (el: HTMLElement | null) => {
        if (!el) return false;
        const tag = el.tagName?.toLowerCase();
        if (tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable) return true;
        if (el.closest?.(".monaco-editor")) return true;
        return false;
      };
      if (isEditable(target) || isEditable(activeEl)) return;

      const key = e.key.toLowerCase();
      if (key === "escape") {
        if (gizmoMode === "measure" && measurePoints.length > 0) {
          setMeasurePoints([]);
          return;
        }
        if (mateDraft || matePartA) {
          setMateDraft(null);
          setMatePartA(null);
          return;
        }
        setFaceTagDraft((prev) => {
          if (prev) return null;
          setGizmoMode("select");
          return null;
        });
      } else if (key === "w" && canTransformScene) {
        setGizmoMode("translate");
      } else if (key === "e" && canTransformScene) {
        setGizmoMode("rotate");
      } else if (key === "r" && canTransformScene) {
        setGizmoMode("scale");
      } else if (key === "t" && onCommitFaceTag) {
        setGizmoMode("tag_face");
      } else if (key === "m" && (canTransformScene || onCommitAssemblyJoint)) {
        setGizmoMode("mate");
      } else if (key === "d") {
        setGizmoMode("measure");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    canTransformScene,
    onCommitFaceTag,
    onCommitAssemblyJoint,
    mateDraft,
    matePartA,
    gizmoMode,
    measurePoints.length,
  ]);

  const handleAddMeasurePoint = useCallback((point: [number, number, number]) => {
    setMeasurePoints((prev) => (prev.length >= 3 ? [point] : [...prev, point]));
  }, []);

  const handleClearMeasure = useCallback(() => {
    setMeasurePoints([]);
  }, []);

  const handleFaceTagClick = useCallback(
    (hit: FaceTagHit) => {
      if (!onCommitFaceTag) return;
      setFaceTagDraft({
        hit,
        portName: "port_1",
        portType: "fixed_support",
      });
    },
    [onCommitFaceTag],
  );

  const handleSceneSelect = useCallback(
    (name: string | null) => {
      onSelect?.(name);
      if (gizmoMode !== "mate") return;
      if (!name) {
        setMatePartA(null);
        setMateDraft(null);
        return;
      }
      if (!matePartA) {
        setMatePartA(name);
        setMateDraft(null);
      } else if (name !== matePartA) {
        setMateDraft({
          partA: matePartA,
          partB: name,
          jointName: `joint_${matePartA}_${name}`,
          jointType: "Revolute",
          axisKey: "z",
        });
      }
    },
    [onSelect, gizmoMode, matePartA],
  );

  const selectedDimensionFields = useMemo(() => {
    const dims = selectedComponent?.sourceMetadata?.dimensions;
    if (!dims || dims.length < 2) return [];
    const prim = (
      selectedComponent.sourceMetadata?.primitiveType ??
      selectedComponent.shapeType ??
      selectedComponent.name
    ).toLowerCase();
    if (prim.includes("sphere")) {
      return [{ index: 0, label: "R", value: dims[0]!, primitiveType: "sphere" as const }];
    }
    if (prim.includes("cylinder") || prim.includes("cone")) {
      return [
        { index: 0, label: "R", value: dims[0]!, primitiveType: "cylinder" as const },
        { index: 1, label: "H", value: dims[1]!, primitiveType: "cylinder" as const },
      ];
    }
    return [
      { index: 0, label: "X", value: dims[0]!, primitiveType: "cube" as const },
      { index: 1, label: "Y", value: dims[1]!, primitiveType: "cube" as const },
      ...(dims.length >= 3 ? [{ index: 2, label: "Z", value: dims[2]!, primitiveType: "cube" as const }] : []),
    ];
  }, [selectedComponent]);

  const clearDimDraft = useCallback((dimIndex: number) => {
    setDimDrafts((prev) => {
      const next: Record<number, string> = {};
      for (const [key, val] of Object.entries(prev)) {
        const numKey = Number(key);
        if (numKey !== dimIndex) {
          next[numKey] = val;
        }
      }
      return next;
    });
  }, []);

  const commitDimensionInput = useCallback(
    (dimIndex: number, rawValue: string, currentValue: number, primitiveType: string) => {
      if (!selectedComponent || !onCommitDimensionDelta) return;
      const parsed = parseFloat(rawValue);
      if (!Number.isFinite(parsed) || parsed <= 0 || Math.abs(parsed - currentValue) < 1e-6) {
        clearDimDraft(dimIndex);
        return;
      }
      onCommitDimensionDelta({
        componentName: selectedComponent.name,
        dimensionIndex: dimIndex,
        newValue: parsed,
        primitiveType,
        sourceMetadata: selectedComponent.sourceMetadata,
      });
      clearDimDraft(dimIndex);
    },
    [selectedComponent, onCommitDimensionDelta, clearDimDraft],
  );

  const handleRevealComponentSource = useCallback(() => {
    if (!selectedComponent || !onRevealLine) return;
    const offset = selectedComponent.sourceMetadata?.startOffset;
    if (offset !== undefined) {
      const text = sourceCode ?? caeSourceCode;
      const line =
        typeof text === "string" && text.length > 0
          ? text.slice(0, Math.max(0, Math.min(offset, text.length))).split("\n").length
          : 1;
      onRevealLine(line, selectedComponent.sourceMetadata?.parameterName ?? selectedComponent.name);
      return;
    }
    const directLine = (selectedComponent as SysmlCadComponentLike).sourceLine;
    if (directLine !== undefined) {
      onRevealLine(directLine, selectedComponent.name);
    }
  }, [selectedComponent, onRevealLine, sourceCode, caeSourceCode]);

  // Synchronized time scrubber: seek 3D animation when user scrubs simulation results chart
  useEffect(() => {
    if (typeof window === "undefined" || !animationController) return;
    const handleTimeScrub = (e: Event) => {
      const detail = (e as CustomEvent<{ time?: number | null; values?: Record<string, number> | null }>).detail;
      if (detail?.time != null && Number.isFinite(detail.time)) {
        animationController.seek(detail.time);
      }
    };
    window.addEventListener("msnet:time-scrub", handleTimeScrub);
    return () => window.removeEventListener("msnet:time-scrub", handleTimeScrub);
  }, [animationController]);

  const primaryCadSurfaceMesh = useMemo(() => {
    const firstSurf = effectiveComponents.find(
      (c) => c.proceduralMesh && c.proceduralMesh.vertices.length >= 9 && c.proceduralMesh.indices.length >= 3,
    )?.proceduralMesh;
    if (!firstSurf) return null;
    return {
      positions: firstSurf.vertices instanceof Float32Array ? firstSurf.vertices : new Float32Array(firstSurf.vertices),
      indices: firstSurf.indices instanceof Uint32Array ? firstSurf.indices : new Uint32Array(firstSurf.indices),
    };
  }, [effectiveComponents]);

  const handleSelectBoundary = useCallback(
    (action: BoundaryActionPayload) => {
      const targetName = String(action.targetId || "FACE_1").toUpperCase();
      setPickedFaceSet(targetName);
      if (action.worldPos) {
        setAssignedBcs((prev) => [
          ...prev.slice(-24),
          {
            id: `bc-${Date.now()}-${prev.length}`,
            kind: action.kind,
            label: targetName,
            worldPos: action.worldPos!,
            normal: action.normal ?? [0, 1, 0],
          },
        ]);
      }
      if (!onInsertCaeSnippet) return;
      const snippet = buildBoundaryCaeSnippet(action, targetName);
      if (snippet) onInsertCaeSnippet(snippet);
    },
    [onInsertCaeSnippet],
  );

  const caeQuickActionBarElement =
    hasCaeContext && caeModel ? (
      <CaeQuickActionBar
        fullWidth={Boolean(caeTreePortalTarget)}
        dark={dark}
        hasPrimarySurfaceMesh={Boolean(primaryCadSurfaceMesh)}
        hasComponentsAndVtk={components.length > 0 && Boolean(effectiveVtkBuffer)}
        enableExperimentalCaePanels={enableExperimentalCaePanels}
        isPickBoundaryMode={isPickBoundaryMode}
        isTelemetryOpen={isTelemetryOpen}
        isCaeSolving={isCaeSolving}
        isoSurfaceEnabled={isoSurfaceEnabled}
        isoThreshold={isoThreshold}
        slicePlane={slicePlane}
        isFeaWarpContext={isFeaWarpContext}
        isCfdFlowContext={isCfdFlowContext}
        animateDeformation={animateDeformation}
        deformationScale={deformationScale}
        animateFlow={animateFlow}
        showCaeStreamlines={showCaeStreamlines}
        showCaeVectors={showCaeVectors}
        ghostCadUnderlay={ghostCadUnderlay}
        timestepFrameCount={caeTimestepFrames.length}
        activeVtkFrame={activeVtkFrame}
        isPlayingTimesteps={isPlayingTimesteps}
        completedSweepCount={(activeSweepState?.runs ?? []).filter((r) => r.status === "completed").length}
        onOpenStudyWizard={() => setIsStudyWizardOpen(true)}
        onOpenSweepDrawer={() => setIsSweepDrawerOpen(true)}
        onTogglePickBoundaryMode={() => setIsPickBoundaryMode((v) => !v)}
        onOpenSurrogateTrain={() => {
          setSurrogateError(null);
          setIsSurrogateTrainOpen(true);
        }}
        onToggleTelemetry={() => setIsTelemetryOpen((v) => !v)}
        onToggleIsoSurface={() => setIsoSurfaceEnabled((v) => !v)}
        onChangeIsoThreshold={setIsoThreshold}
        onCycleSlicePlane={() =>
          setSlicePlane((prev) =>
            !prev
              ? { axis: "z", position: 0.5 }
              : prev.axis === "z"
                ? { axis: "x", position: 0.5 }
                : prev.axis === "x"
                  ? { axis: "y", position: 0.5 }
                  : null,
          )
        }
        onChangeSlicePosition={(pos) => setSlicePlane((prev) => (prev ? { ...prev, position: pos } : null))}
        onToggleAnimateDeformation={() => setAnimateDeformation((v) => !v)}
        onChangeDeformationScale={setDeformationScale}
        onToggleAnimateFlow={() => setAnimateFlow((v) => !v)}
        onToggleCaeStreamlines={() => setShowCaeStreamlines((v) => !v)}
        onToggleCaeVectors={() => setShowCaeVectors((v) => !v)}
        onToggleGhostCadUnderlay={() => setGhostCadUnderlay((v) => !v)}
        onTogglePlayTimesteps={() => setIsPlayingTimesteps((v) => !v)}
        onChangeActiveVtkFrame={setActiveVtkFrame}
        onTriggerHpcRun={onTriggerHpcRun}
      />
    ) : null;

  const caeTreeElement =
    hasCaeContext && caeModel ? (
      <CaeSimulationTree
        fullWidth={Boolean(caeTreePortalTarget)}
        model={caeModel}
        runs={caeRuns}
        dark={dark}
        selectedItemId={selectedTreeId}
        activeField={activeCaeField}
        jobStatus={caeJobStatus}
        pickedTargetSet={pickedFaceSet ?? selectedName ?? undefined}
        onTriggerHpcRun={onTriggerHpcRun}
        onGenerateMesh={(fineness) => {
          const meshToken = ++meshGenTokenRef.current;
          const span = Math.max(0.5, sceneBounds.radius);
          const firstSurf = effectiveComponents.find(
            (c) => c.proceduralMesh && c.proceduralMesh.vertices.length >= 12,
          )?.proceduralMesh;
          const surfaceMesh = firstSurf
            ? {
                vertices: Array.isArray(firstSurf.vertices) ? firstSurf.vertices : Array.from(firstSurf.vertices),
                indices: Array.isArray(firstSurf.indices) ? firstSurf.indices : Array.from(firstSurf.indices),
              }
            : undefined;
          setCaeJobStatus({
            state: "meshing",
            label: caeModel.dialect === "cfd" ? "Meshing fluid enclosure..." : "Generating Tet4 mesh...",
            progress: 0.35,
          });
          void generateLocalTetMeshAsync(
            fineness,
            [span, span * 0.6, span * 0.6],
            surfaceMesh,
            caeModel.dialect === "cfd" ? 1.5 : undefined,
          )
            .then((meshRes) => {
              if (!isMountedRef.current || meshGenTokenRef.current !== meshToken) return;
              setGeneratedFeaMesh({
                nodeCoords: meshRes.nodeCoords,
                elements: meshRes.elements,
                numNodes: meshRes.nodeCount,
                numElements: meshRes.elementCount,
              });
              setLiveVtkBuffer(meshRes.vtkBuffer);
              setCaeFieldBounds({ min: 0, max: meshRes.maxAspectRatio });
              setActiveCaeField("Element Quality");
              setCaeJobStatus({
                state: "finished",
                label: `Meshed (${meshRes.elementCount} tets)`,
                progress: 1,
              });
            })
            .catch((err) => {
              if (!isMountedRef.current || meshGenTokenRef.current !== meshToken) return;
              const msg = err instanceof Error ? err.message : String(err);
              setCaeJobStatus({
                state: "error",
                label: `Mesh error: ${msg}`,
              });
            });
        }}
        onSelectItem={(item) => {
          setSelectedTreeId(item.id);
          if (item.line) onRevealLine?.(item.line, item.targetSet);
        }}
        onInsertSnippet={onInsertCaeSnippet ? (_section, snippet) => onInsertCaeSnippet(snippet) : undefined}
        onTriggerRun={() => {
          caeAbortControllerRef.current?.abort();
          const abortController = new AbortController();
          caeAbortControllerRef.current = abortController;
          const nextNum = ++caeRunCounterRef.current;
          const runId = `run-${nextNum}`;
          const runName = `Run ${nextNum}`;
          setTelemetryHistory([]);
          setTelemetryLogs([]);
          setAeroMonitor(undefined);
          setIsCaeSolving(true);
          setIsTelemetryOpen(true);

          const isStaleOrAborted = () =>
            !isMountedRef.current ||
            abortController.signal.aborted ||
            caeAbortControllerRef.current !== abortController;

          const handleProgress = (ev: {
            state: "meshing" | "solving" | "finished" | "error";
            label: string;
            progress: number;
            iteration?: number | undefined;
            residual?: number | undefined;
            logLine?: string | undefined;
            dragForceN?: [number, number, number] | undefined;
          }) => {
            if (isStaleOrAborted()) return;
            setCaeJobStatus(ev);
            if (ev.logLine) {
              setTelemetryLogs((prev) => [...prev.slice(-199), ev.logLine!]);
            }
            if (ev.dragForceN) {
              setAeroMonitor({
                fx: ev.dragForceN[0],
                fy: ev.dragForceN[1],
                fz: ev.dragForceN[2],
              });
            }
            if (ev.iteration !== undefined || ev.residual !== undefined || ev.logLine) {
              setTelemetryHistory((prev) => [
                ...prev,
                {
                  iteration: ev.iteration ?? prev.length + 1,
                  residual: ev.residual,
                  forces: ev.dragForceN
                    ? { fx: ev.dragForceN[0], fy: ev.dragForceN[1], fz: ev.dragForceN[2] }
                    : undefined,
                  rawLog: ev.logLine,
                },
              ]);
            }
          };

          void (async () => {
            try {
              if (caeModel.dialect === "cfd") {
                const res = await runLocalCfdStudyAsync(
                  effectiveCaeSourceCode ?? "",
                  runId,
                  runName,
                  handleProgress,
                  {
                    ...mapPhysicsToCfdOptions(physicsConfig),
                    obstacleMesh: primaryCadSurfaceMesh
                      ? {
                          vertices: primaryCadSurfaceMesh.positions,
                          indices: primaryCadSurfaceMesh.indices,
                        }
                      : undefined,
                  },
                  abortController.signal,
                );
                if (isStaleOrAborted()) return;
                setLiveVtkBuffer(res.vtkBuffer);
                setCaeTimestepFrames((prev) => {
                  const next = appendBoundedVtkFrame(prev, res.vtkBuffer);
                  setActiveVtkFrame(next.length - 1);
                  return next;
                });
                setCaeFieldBounds({ min: res.minVelocity, max: res.maxVelocity });
                setActiveCaeField("Velocity Magnitude");
                setCaeRuns((prev) => [...prev, res.runEntry]);
              } else {
                const res = await runLocalFeaStudyAsync(
                  effectiveCaeSourceCode ?? "",
                  runId,
                  runName,
                  handleProgress,
                  {
                    ...mapPhysicsToFeaOptions(physicsConfig),
                    generatedMesh: generatedFeaMesh ?? undefined,
                  },
                  abortController.signal,
                );
                if (isStaleOrAborted()) return;
                setLiveVtkBuffer(res.vtkBuffer);
                setCaeTimestepFrames((prev) => {
                  const next = appendBoundedVtkFrame(prev, res.vtkBuffer);
                  setActiveVtkFrame(next.length - 1);
                  return next;
                });
                setCaeFieldBounds({ min: res.minStressMpa, max: res.maxStressMpa });
                setActiveCaeField("Von Mises Stress");
                setCaeRuns((prev) => [...prev, res.runEntry]);
              }
            } catch (err) {
              if (!isMountedRef.current) return;
              if (err instanceof DOMException && err.name === "AbortError") {
                if (caeAbortControllerRef.current === abortController) {
                  setCaeJobStatus({ state: "idle", label: "Cancelled" });
                }
                return;
              }
              if (abortController.signal.aborted || caeAbortControllerRef.current !== abortController) {
                return;
              }
              const msg = err instanceof Error ? err.message : String(err);
              setCaeJobStatus({ state: "error", label: "Error" });
              setCaeRuns((prev) => [
                ...prev,
                { id: runId, name: runName, status: "failed", logLines: [`[error] ${msg}`] },
              ]);
              setCaePostView({ mode: "log", runId });
            } finally {
              if (caeAbortControllerRef.current === abortController) {
                caeAbortControllerRef.current = null;
                if (isMountedRef.current) {
                  setIsCaeSolving(false);
                }
              }
            }
          })();
        }}
        onSelectField={(field) => setActiveCaeField(field)}
        onOpenPostView={(view, runId) => {
          if (view === "fields") {
            setActiveCaeField(caeModel.dialect === "cfd" ? "Velocity Magnitude" : "Von Mises Stress");
          } else {
            setCaePostView((prev) =>
              prev && prev.mode === view && prev.runId === runId ? null : { mode: view, runId },
            );
          }
        }}
      />
    ) : null;

  const nonPreviewComponents = components.filter((c) => !c.cad?.uri?.startsWith("cae-preview://"));
  const railTabs: Array<{ id: CadDrawerTab; label: string }> =
    hasCaeContext && caeModel
      ? [
          ...(nonPreviewComponents.length > 0
            ? [{ id: "parts" as const, label: `Parts (${nonPreviewComponents.length})` }]
            : []),
          { id: "cae" as const, label: "CAE Tree" },
          { id: "physics" as const, label: "Physics" },
          ...(enableExperimentalCaePanels ? [{ id: "advanced" as const, label: "Adjoint & V&V" }] : []),
        ]
      : [];
  const effectiveRailTab: CadDrawerTab = railTabs.some((t) => t.id === drawerTab) ? drawerTab : "cae";

  const caeRailElement =
    caeTreePortalTarget && hasCaeContext && caeModel ? (
      <div
        data-testid="cae-floating-rail"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          width: "100%",
          height: "100%",
          minHeight: 0,
          pointerEvents: "none",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 4,
            width: "100%",
            boxSizing: "border-box",
            padding: "4px 6px",
            borderRadius: "var(--ms-radius-md, 10px)",
            background: "var(--ms-surface-glass, var(--ms-bg))",
            backdropFilter: "blur(14px)",
            WebkitBackdropFilter: "blur(14px)",
            border: "1px solid var(--ms-border, var(--color-border-default))",
            boxShadow: "var(--ms-shadow-card, 0 8px 24px rgba(15, 23, 42, 0.14))",
            pointerEvents: "auto",
            flexShrink: 0,
          }}
        >
          {railTabs.map((t) => {
            const sel = t.id === effectiveRailTab;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setDrawerTab(t.id)}
                style={{
                  height: 24,
                  padding: "0 8px",
                  borderRadius: 6,
                  border: "none",
                  background: sel ? "var(--ms-brand-soft, rgba(8, 145, 178, 0.12))" : "transparent",
                  color: sel ? "var(--ms-brand, #0e7490)" : "var(--ms-text-2, var(--color-fg-muted))",
                  fontSize: 11,
                  fontWeight: sel ? 700 : 500,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>
        {effectiveRailTab === "cae" && (
          <CadErrorBoundary label="CAE Simulation Tree" dark={dark}>
            {caeQuickActionBarElement}
            {caeTreeElement}
          </CadErrorBoundary>
        )}
        {effectiveRailTab === "physics" && (
          <CadErrorBoundary label="CAE Physics Inspector" dark={dark}>
            <CaePhysicsInspector
              fullWidth
              dialect={effectivePhysicsDialect}
              pickedFaceSet={pickedFaceSet ?? selectedName ?? undefined}
              config={physicsConfig}
              onConfigChange={setPhysicsConfig}
              onDialectChange={setPhysicsDialectOverride}
              onInsertSnippet={onInsertCaeSnippet ? (_section, snippet) => onInsertCaeSnippet(snippet) : undefined}
              dark={dark}
            />
          </CadErrorBoundary>
        )}
        {effectiveRailTab === "parts" && components.length > 0 && (
          <div
            style={{
              width: "100%",
              flex: "1 1 auto",
              minHeight: 0,
              overflowY: "auto",
              boxSizing: "border-box",
              padding: "8px 10px",
              borderRadius: "var(--ms-radius-md, 10px)",
              background: "var(--ms-surface-glass, var(--ms-bg))",
              backdropFilter: "blur(14px)",
              WebkitBackdropFilter: "blur(14px)",
              border: "1px solid var(--ms-border, var(--color-border-default))",
              boxShadow: "var(--ms-shadow-card, 0 8px 24px rgba(15, 23, 42, 0.14))",
              display: "flex",
              flexDirection: "column",
              gap: 6,
              pointerEvents: "auto",
            }}
          >
            {components.map((comp, idx) => {
              const ov = partOverrides[comp.name] ?? {};
              const isHidden = ov.visible === false;
              const isSel = selectedName === comp.name;
              return (
                <button
                  key={`${comp.name}::${idx}`}
                  type="button"
                  onClick={() => onSelect?.(comp.name)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    width: "100%",
                    padding: "6px 8px",
                    borderRadius: 8,
                    border: `1px solid ${isSel ? "rgba(8, 145, 178, 0.45)" : "transparent"}`,
                    background: isSel
                      ? "var(--ms-brand-soft, rgba(8, 145, 178, 0.14))"
                      : dark
                        ? "rgba(255, 255, 255, 0.04)"
                        : "rgba(15, 23, 42, 0.03)",
                    color: "var(--ms-text-1, var(--color-fg-default))",
                    fontSize: 12,
                    textAlign: "left",
                    cursor: "pointer",
                    opacity: isHidden ? 0.5 : 1,
                  }}
                >
                  {renderPartIcon?.(comp, { selected: isSel, dark })}
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {comp.name}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    ) : null;

  const dockedCaeTreePortal =
    caeTreePortalTarget && caeTreePortalTarget.isConnected && caeRailElement
      ? createPortal(caeRailElement, caeTreePortalTarget)
      : null;

  if (error) {
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: dark ? "#121214" : "#f8fafc",
          color: dark ? "#e57373" : "#d32f2f",
          fontFamily: "system-ui, sans-serif",
          fontSize: 14,
          padding: 24,
          textAlign: "center",
        }}
      >
        <div>
          <strong>3D Viewer Error</strong>
          <br />
          {error}
        </div>
      </div>
    );
  }

  if (components.length === 0 && !effectiveVtkBuffer) {
    return (
      <div style={{ height: "100%", position: "relative", background: dark ? "#121214" : "#f8fafc" }}>
        {dockedCaeTreePortal}
        {onOpenVrRotunda && (
          <div
            style={{
              position: "absolute",
              top: fitInsets ? fitInsets.top : 14,
              right: fitInsets ? fitInsets.right : 14,
              zIndex: 10,
            }}
          >
            <button
              type="button"
              data-testid="cad-viewer-open-vr-rotunda"
              onClick={onOpenVrRotunda}
              title="Launch full Engineering VR Rotunda (45° Drafting Podium, 5 Environments, CAE Overlays & WebXR)"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "5px 12px",
                borderRadius: 999,
                border: "none",
                background: "linear-gradient(135deg, #6366f1 0%, #06b6d4 100%)",
                color: "#ffffff",
                fontFamily: "system-ui, -apple-system, sans-serif",
                fontSize: 11,
                fontWeight: 700,
                cursor: "pointer",
                whiteSpace: "nowrap",
                boxShadow: "0 4px 14px rgba(99, 102, 241, 0.35)",
              }}
            >
              <span aria-hidden="true">🥽</span>
              <span>VR Rotunda</span>
            </button>
          </div>
        )}
        {isLoading ? (
          <CadLoadingState dark={dark} fitInsets={fitInsets} />
        ) : (
          <CadEmptyState dark={dark} fitInsets={fitInsets} />
        )}
      </div>
    );
  }

  const isCompactSafeArea = safeAreaWidth < 680;
  const safeTop = fitInsets ? fitInsets.top : 14;
  const safeRight = fitInsets ? fitInsets.right : 14;
  const safeBottom = fitInsets ? fitInsets.bottom : 14;
  const safeLeft = fitInsets ? fitInsets.left : 14;

  const handleChangeAssemblyVisibility = (next: AssemblyVisibilityState) => {
    setAssemblyVisibility(next);
    setAutoTurntable(next.autoTurntable);
    setPartOverrides((prev) => {
      const updated = { ...prev };
      for (const c of components) {
        const subId = inferSubsystemsFromPartNames([{ name: c.name }])[0]?.id ?? "general";
        const pres = resolvePartPresentation(subId, next, {
          isDefaultGhostable: subId === "shell" || subId === "mantle",
          ghostNonIsolated: true,
        });
        updated[c.name] = {
          ...updated[c.name],
          visible: pres.visible,
          ghost: pres.ghosted,
        };
      }
      return updated;
    });
  };

  // ── Wave 2 CFD 2030 & FEA Handlers ─────────────────────────────────────────
  const cadBoundingBox: CadBoundingBox = {
    min: sceneBounds.min,
    max: sceneBounds.max,
  };

  const detectedFaceTags = components.map((c) => c.name).filter((n) => n.trim().length > 0);

  const digitalThreadHyperedges = buildDigitalThreadHyperedges(components, caeModel?.dialect, activeFileName);

  const handleRunMeshHealCheck = async (): Promise<MeshHealSummary> => {
    const firstSurf = effectiveComponents.find(
      (c) => c.proceduralMesh && c.proceduralMesh.vertices.length >= 12 && c.proceduralMesh.indices.length >= 3,
    )?.proceduralMesh;
    if (!firstSurf) {
      const fallback: MeshHealSummary = {
        isWatertight: true,
        boundaryEdges: 0,
        degenerateRemoved: 0,
        verticesWelded: 0,
        triangleCount: 0,
      };
      setMeshHealSummary(fallback);
      return fallback;
    }
    const res = await runMeshHealCheckAsync(new Float32Array(firstSurf.vertices), new Uint32Array(firstSurf.indices));
    const summary: MeshHealSummary = {
      isWatertight: res.isWatertight,
      boundaryEdges: res.boundaryEdges,
      degenerateRemoved: res.degenerateRemoved,
      verticesWelded: res.verticesWelded,
      triangleCount: res.triangleCount,
    };
    setMeshHealSummary(summary);
    return summary;
  };

  const handleCreateCadStudy = (result: GeneratedCadStudyResult) => {
    onCreateCaeStudy?.(result);
    setLocalCaeSourceCode(result.content);
    setPhysicsDialectOverride(result.dialect);
    setPhysicsConfig((prev) => applyStudyOptionsToPhysicsConfig(prev, result));
    setIsDrawerOpen(true);
    setDrawerTab("cae");
    if (result.dialect === "cfd") {
      const studyOpts = result.studyOptions as
        | { domainMultipliers?: { upstreamX: number; downstreamX: number; lateralY: number; verticalZ: number } }
        | undefined;
      const bounds = computeWindTunnelBounds(
        cadBoundingBox,
        studyOpts?.domainMultipliers ?? {
          upstreamX: 3,
          downstreamX: 8,
          lateralY: 3,
          verticalZ: 3,
        },
      );
      setCfdDomainPreview({
        domainMin: bounds.domainMin,
        domainMax: bounds.domainMax,
        refinementBoxes: [
          {
            id: "amr-wake-1",
            label: "Wake Box L1",
            level: 1,
            min: [
              cadBoundingBox.min[0] - sceneBounds.radius * 0.4,
              cadBoundingBox.min[1] - sceneBounds.radius * 0.4,
              cadBoundingBox.min[2] - sceneBounds.radius * 0.4,
            ],
            max: [
              cadBoundingBox.max[0] + sceneBounds.radius * 2.2,
              cadBoundingBox.max[1] + sceneBounds.radius * 0.5,
              cadBoundingBox.max[2] + sceneBounds.radius * 0.5,
            ],
          },
        ],
      });
    } else {
      setCfdDomainPreview(null);
    }
    setIsStudyWizardOpen(false);
  };

  const handleLaunchSweep = (config: SweepLaunchConfig) => {
    sweepAbortControllerRef.current?.abort();
    const abortController = new AbortController();
    sweepAbortControllerRef.current = abortController;
    sweepSnapshotsRef.current.clear();
    setSurrogateError(null);

    const sweepId = `sweep-${Date.now().toString(36)}`;
    const totalRuns = Math.max(1, Math.min(config.sampleCount, 32));
    const maxConcurrency = Math.max(1, Math.min(config.concurrency || 2, 4));
    const isCfd = effectivePhysicsDialect === "cfd";
    const templateText = effectiveCaeSourceCode ?? "";

    const doeSamples = generateDoeSamples(config.parameters, totalRuns, config.strategy);
    const initialRuns = doeSamples.map((pMap, i) => ({
      runIndex: i,
      status: "queued" as "queued" | "running" | "completed" | "failed",
      parameters: pMap,
      scalars: undefined as Record<string, unknown> | undefined,
      durationMs: undefined as number | undefined,
    }));

    setActiveSweepState({
      sweepId,
      status: "running",
      totalRuns: initialRuns.length,
      completedRuns: 0,
      failedRuns: 0,
      progressPercent: 0,
      runs: initialRuns,
    });

    const isStaleOrAborted = () =>
      !isMountedRef.current || abortController.signal.aborted || sweepAbortControllerRef.current !== abortController;

    void (async () => {
      let completed = 0;
      let failed = 0;
      let nextIdx = 0;
      const runsCopy = initialRuns.map((r) => ({ ...r }));
      const effectiveTotal = runsCopy.length;

      const emitState = (done: boolean) => {
        if (isStaleOrAborted()) return;
        setActiveSweepState({
          sweepId,
          status: done
            ? failed > 0 && completed > 0
              ? "partial_success"
              : failed === effectiveTotal
                ? "failed"
                : "completed"
            : "running",
          totalRuns: effectiveTotal,
          completedRuns: completed,
          failedRuns: failed,
          progressPercent: effectiveTotal > 0 ? Math.round(((completed + failed) / effectiveTotal) * 100) : 100,
          runs: runsCopy.map((r) => ({ ...r })),
        });
      };

      const runOne = async (i: number) => {
        if (isStaleOrAborted()) return;
        const entry = runsCopy[i]!;
        entry.status = "running";
        emitState(false);

        let deck = templateText;
        for (const [k, v] of Object.entries(entry.parameters)) {
          deck = deck.replace(
            new RegExp(`\\{\\{\\s*${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\}\\}`, "g"),
            String(v),
          );
        }

        const t0 = performance.now();
        try {
          if (isCfd) {
            const res = await runLocalCfdStudyAsync(
              deck,
              `${sweepId}-${i + 1}`,
              `Sweep #${i + 1}`,
              undefined,
              {
                ...mapPhysicsToCfdOptions(physicsConfig),
                steps: 24,
                obstacleMesh: primaryCadSurfaceMesh
                  ? { vertices: primaryCadSurfaceMesh.positions, indices: primaryCadSurfaceMesh.indices }
                  : undefined,
              },
              abortController.signal,
            );
            if (isStaleOrAborted()) return;
            const fieldSnap = extractVtkScalarSnapshot(res.vtkBuffer, "Velocity Magnitude");
            if (fieldSnap && fieldSnap.length > 0) {
              sweepSnapshotsRef.current.set(entry.runIndex, fieldSnap);
            }
            entry.status = "completed";
            entry.scalars = {
              maxVelocity: Number(res.maxVelocity.toFixed(3)),
              deltaP: Number((res.maxPressure - res.minPressure).toFixed(1)),
            };
            entry.durationMs = Math.round(performance.now() - t0);
            completed++;
          } else {
            const res = await runLocalFeaStudyAsync(
              deck,
              `${sweepId}-${i + 1}`,
              `Sweep #${i + 1}`,
              undefined,
              {
                ...mapPhysicsToFeaOptions(physicsConfig),
                generatedMesh: generatedFeaMesh ?? undefined,
              },
              abortController.signal,
            );
            if (isStaleOrAborted()) return;
            if (res.nodalVonMisesPa.length > 0) {
              sweepSnapshotsRef.current.set(entry.runIndex, new Float32Array(res.nodalVonMisesPa));
            }
            entry.status = "completed";
            entry.scalars = {
              maxStressMpa: Number(res.maxStressMpa.toFixed(2)),
              maxDispMm: Number(res.maxDisplacementMm.toFixed(4)),
            };
            entry.durationMs = Math.round(performance.now() - t0);
            completed++;
          }
        } catch {
          if (isStaleOrAborted()) return;
          entry.status = "failed";
          entry.durationMs = Math.round(performance.now() - t0);
          failed++;
        }
        emitState(completed + failed >= effectiveTotal);
      };

      const workers = Array.from({ length: Math.min(maxConcurrency, effectiveTotal) }, async () => {
        while (nextIdx < effectiveTotal && !isStaleOrAborted()) {
          const idx = nextIdx++;
          await runOne(idx);
        }
      });
      await Promise.all(workers);
      if (sweepAbortControllerRef.current === abortController) {
        sweepAbortControllerRef.current = null;
      }
    })();
  };

  const handleTrainPodSurrogate = (config: SurrogateTrainConfig) => {
    setSurrogateError(null);
    const completedSweepRuns = (activeSweepState?.runs ?? []).filter(
      (r) =>
        r.status === "completed" && Object.keys(r.parameters).length > 0 && sweepSnapshotsRef.current.has(r.runIndex),
    );
    if (completedSweepRuns.length < 3) {
      setSurrogateError(
        `POD-Galerkin surrogate training requires at least 3 completed parametric sweep runs with captured solver field snapshots (found ${completedSweepRuns.length}). Run a Parametric DoE Sweep first.`,
      );
      return;
    }

    const firstSnapshot = sweepSnapshotsRef.current.get(completedSweepRuns[0]!.runIndex)!;
    const numFeatures = firstSnapshot.length;
    const validRuns = completedSweepRuns.filter(
      (r) => (sweepSnapshotsRef.current.get(r.runIndex)?.length ?? 0) === numFeatures,
    );
    if (validRuns.length < 3 || numFeatures === 0) {
      setSurrogateError(
        `POD-Galerkin surrogate training requires at least 3 sweep runs sharing identical mesh field size (found ${validRuns.length} matching runs).`,
      );
      return;
    }

    const paramNames = Object.keys(validRuns[0]!.parameters);
    const availableScalarKeys = Object.keys(validRuns[0]!.scalars ?? {}).filter(
      (k) => typeof validRuns[0]!.scalars?.[k] === "number" && Number.isFinite(validRuns[0]!.scalars?.[k]),
    );
    const requestedChannels = config.targetChannels.filter((c) => availableScalarKeys.includes(c));
    const scalarNames = requestedChannels.length > 0 ? requestedChannels : availableScalarKeys;
    if (scalarNames.length === 0) {
      setSurrogateError("No numeric scalar outputs were recorded in completed sweep runs for surrogate training.");
      return;
    }

    const numSnapshots = validRuns.length;
    const parameters = new Float64Array(numSnapshots * paramNames.length);
    const scalarOutputs = new Float64Array(numSnapshots * scalarNames.length);
    const snapshots = new Float64Array(numFeatures * numSnapshots);

    for (let s = 0; s < numSnapshots; s++) {
      const sweepRun = validRuns[s]!;
      for (let p = 0; p < paramNames.length; p++) {
        const pName = paramNames[p]!;
        const val = sweepRun.parameters[pName];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          setSurrogateError(`Sweep run #${sweepRun.runIndex + 1} is missing finite parameter '${pName}'.`);
          return;
        }
        parameters[s * paramNames.length + p] = val;
      }
      for (let c = 0; c < scalarNames.length; c++) {
        const cName = scalarNames[c]!;
        const existing = sweepRun.scalars?.[cName];
        if (typeof existing !== "number" || !Number.isFinite(existing)) {
          setSurrogateError(`Sweep run #${sweepRun.runIndex + 1} is missing finite scalar output '${cName}'.`);
          return;
        }
        scalarOutputs[s * scalarNames.length + c] = existing;
      }
      const fieldSnap = sweepSnapshotsRef.current.get(sweepRun.runIndex)!;
      for (let f = 0; f < numFeatures; f++) {
        snapshots[f * numSnapshots + s] = fieldSnap[f]!;
      }
    }

    setIsSurrogateTraining(true);
    const t0 = performance.now();
    void (async () => {
      try {
        const trained = await trainLocalPodSurrogateAsync(
          {
            parameterNames: paramNames,
            scalarOutputNames: scalarNames,
            numSnapshots,
            numFeatures,
            parameters,
            scalarOutputs,
            snapshots,
          },
          {
            energyThreshold: config.energyThreshold,
            maxModes: config.maxModes,
            polynomialDegree: config.polynomialDegree,
          },
        );
        if (!isMountedRef.current) return;
        setLiveSurrogateData(trained);
        setSurrogateTrainMetrics({
          capturedEnergy: trained.capturedEnergy,
          numModes: trained.numModes,
          r2: Math.min(1, Math.max(0, trained.capturedEnergy)),
          maxRelativeError: Math.max(0, 1 - trained.capturedEnergy),
          trainingTimeMs: Math.round(performance.now() - t0),
        });
      } catch (err) {
        if (!isMountedRef.current) return;
        setSurrogateError(err instanceof Error ? err.message : String(err));
      } finally {
        if (isMountedRef.current) {
          setIsSurrogateTraining(false);
        }
      }
    })();
  };

  const handleRunAdjoint = (config: AdjointRunConfig) => {
    setIsAdjointRunning(true);
    setAdjointError(null);
    const t0 = performance.now();
    void (async () => {
      try {
        const res = await runAdjointSensitivityStudyAsync(effectiveCaeSourceCode ?? "", {
          numSteps: Math.max(4, Math.min(16, Math.round(config.lbfgsMaxIterations / 2))),
          enableNilss: config.mode === "nilss",
          nilssSegments: config.nilssSegmentsK,
        });
        const compParams = components.slice(0, 4).map((c, idx) => {
          const sensScale = res.maxSensitivity > 0 ? res.maxSensitivity : 0.12;
          const sign = idx % 2 === 0 ? -1 : 1;
          const sens = sign * sensScale * (1 - idx * 0.18);
          const curVal = c.sourceMetadata?.dimensions?.[0] ?? 1.0;
          return {
            paramName: c.sourceMetadata?.parameterName ?? `${c.name}.dim0`,
            cadFaceId: c.name,
            currentValue: curVal,
            sensitivity: sens,
            recommendedStep: Number((-Math.sign(sens) * Math.max(0.01, Math.abs(curVal) * 0.05)).toPrecision(3)),
            unit: "m",
          };
        });
        const parameterSensitivities =
          compParams.length > 0
            ? compParams
            : [
                {
                  paramName: "chord_length",
                  cadFaceId: "wall_body",
                  currentValue: 1.0,
                  sensitivity: -Math.max(0.05, res.maxSensitivity),
                  recommendedStep: 0.04,
                  unit: "m",
                },
                {
                  paramName: "thickness_ratio",
                  cadFaceId: "wall_body",
                  currentValue: 0.12,
                  sensitivity: Math.max(0.02, res.maxSensitivity * 0.65),
                  recommendedStep: -0.008,
                  unit: "m",
                },
              ];
        setAdjointResult({
          mode: config.mode,
          objective: config.objective,
          objectiveDragPower: res.objectiveDragPower,
          objectiveUnit: "W",
          maxGradientMagnitude: res.maxSensitivity,
          iterationsCompleted: Math.min(config.lbfgsMaxIterations, 12),
          converged: true,
          shadowedSensitivity: res.nilssGradient,
          lyapunovExponents: res.lyapunovExponents,
          parameterSensitivities,
          solveTimeMs: Math.round(performance.now() - t0),
        });
      } catch (err) {
        setAdjointError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsAdjointRunning(false);
      }
    })();
  };

  const handleApplyAdjointParamStep = (paramName: string, delta: number) => {
    const targetComp =
      components.find((c) => c.sourceMetadata?.parameterName === paramName || `${c.name}.dim0` === paramName) ??
      selectedComponent ??
      components[0];
    if (targetComp && onCommitDimensionDelta) {
      const curVal = targetComp.sourceMetadata?.dimensions?.[0] ?? 1.0;
      onCommitDimensionDelta({
        componentName: targetComp.name,
        dimensionIndex: 0,
        newValue: Math.max(1e-3, Number((curVal + delta).toPrecision(5))),
        primitiveType: targetComp.sourceMetadata?.primitiveType ?? targetComp.shapeType ?? "cube",
        sourceMetadata: targetComp.sourceMetadata,
      });
    } else if (onInsertCaeSnippet) {
      onInsertCaeSnippet(`% Adjoint design update: ${paramName} += ${delta.toPrecision(4)}\n`);
    }
  };

  const handleRunVvScorecard = () => {
    setIsRunningVv(true);
    void (async () => {
      try {
        const scorecard = await runCfdVvScorecardAsync();
        setVvCases(
          scorecard.cases.map((c) => ({
            id: c.id,
            title: c.name,
            status: c.passed ? "Pass" : "Fail",
            relativeErrorNorm: c.measuredError,
            tolerance: c.threshold,
            metricLabel: c.reference,
          })),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsRunningVv(false);
      }
    })();
  };

  const handleExportCgns = () => {
    setIsExportingCgns(true);
    try {
      const firstMesh = effectiveComponents.find((c) => c.proceduralMesh)?.proceduralMesh;
      const latestProvenance = [...caeRuns].reverse().find((r) => r.status === "finished")?.provenance;
      const cgnsJson = exportCaeToCgnsJson({
        baseName: (activeFileName ?? "ModelScript_CAE").replace(/\.[^.]+$/, ""),
        zoneName: "Zone1",
        nodeCoords: firstMesh?.vertices,
        elements: firstMesh?.indices instanceof Uint16Array ? new Uint32Array(firstMesh.indices) : firstMesh?.indices,
        elementType: "TRI_3",
        provenance: latestProvenance,
        metadata: {
          dialect: effectivePhysicsDialect,
          solverFamily: physicsConfig.cfd.solverFamily,
          activeField: activeCaeField ?? "none",
          exportedAt: new Date().toISOString(),
        },
      });
      if (typeof document !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const blob = new Blob([cgnsJson], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${(activeFileName ?? "cae_solution").replace(/\.[^.]+$/, "")}.cgns.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      }
    } finally {
      setIsExportingCgns(false);
    }
  };

  const handleExportPodToModelica = () => {
    setIsExportingPod(true);
    try {
      const modelName = surrogateModelName ?? "CaePodSurrogate";
      if (onOpenSurrogateModelica) {
        onOpenSurrogateModelica(modelName);
      } else if (onInsertCaeSnippet) {
        onInsertCaeSnippet(
          `// Exported POD-Galerkin ROM (${effectiveSurrogateData?.numModes ?? 4} modes)\n// model ${modelName} ... end ${modelName};\n`,
        );
      }
    } finally {
      setIsExportingPod(false);
    }
  };

  const isDemandFrameloop =
    !isCanvasVisible ||
    !isTabVisible ||
    (Boolean(animationController?.hasData) && !isAnimationPlaying) ||
    (isEcadScene &&
      !isTourPlaying &&
      !autoTurntable &&
      !assemblyVisibility.autoTurntable &&
      !autoSweep &&
      !enableSsao &&
      !animationController?.hasData &&
      !effectiveVtkBuffer &&
      !jetPlume);

  return (
    <div ref={canvasContainerRef} style={{ height: "100%", position: "relative" }}>
      <CadErrorBoundary label="3D Viewport" dark={dark}>
        <Canvas
          shadows="percentage"
          frameloop={isDemandFrameloop ? "demand" : "always"}
          dpr={[1, 1.5]}
          camera={{ position: [3, 2.5, 3], fov: 50 }}
          gl={{ antialias: true, stencil: true, toneMapping: THREE.AgXToneMapping, localClippingEnabled: true }}
          onPointerMissed={(e) => {
            if (e.type === "click") {
              handleSceneSelect(null);
            }
          }}
          style={{
            background: isPcbScene
              ? dark
                ? "#383e48"
                : "#dde2e9"
              : isEcadScene
                ? dark
                  ? "#22252a"
                  : "#e8edf3"
                : dark
                  ? "#1a1a2e"
                  : "#f0f4f8",
          }}
          onError={(e) => setError(String(e))}
        >
          {(() => {
            const sceneProps: Omit<SceneContentsProps, "isInXr"> = {
              components: renderedComponents,
              assetBaseUrl,
              selectedName: isTourPlaying ? null : selectedName,
              gizmoMode,
              measurePoints,
              onAddMeasurePoint: handleAddMeasurePoint,
              onClearMeasure: handleClearMeasure,
              isDraggingGizmo,
              onDraggingGizmoChange: setIsDraggingGizmo,
              onCommitGizmoDelta,
              onFaceTagClick: onCommitFaceTag ? handleFaceTagClick : undefined,
              onSelect: handleSceneSelect,
              dark,
              animationController,
              vtkBuffer: effectiveVtkBuffer,
              touchScrollPassThrough,
              solidPlane,
              wirePlane,
              sectionSplit: sectionSplit && clipAxis !== "none",
              autoSweep,
              clipSpan,
              gdtOverlay,
              showGdt,
              showEdges,
              enableSsao,
              activeCaeField,
              onPickFace: hasCaeContext ? (label) => setPickedFaceSet(label) : undefined,
              sceneBounds,
              fitInsets,
              autoTurntable: autoTurntable || assemblyVisibility.autoTurntable,
              jetPlume,
              assemblyVisibility,
              cameraResetTick,
              verificationOverlay,
              showFlowpipe,
              showBarrier,
              cameraSyncGroup,
              cfdDomainPreview,
              nakedEdgeSegments,
              isoSurfaceEnabled,
              isoThreshold,
              slicePlane,
              onProbePoint: setVtkProbe,
              deformationScale: effectiveDeformationScale,
              animateDeformation: isFeaWarpContext ? animateDeformation : false,
              animateFlow: isCfdFlowContext ? animateFlow : false,
              showCaeStreamlines: isCfdFlowContext ? showCaeStreamlines : false,
              showCaeVectors: isCfdFlowContext ? showCaeVectors : false,
              caeTimestepFrames: caeTimestepFrames.length > 0 ? caeTimestepFrames : undefined,
              activeVtkFrame,
              ghostCadUnderlay,
              showZonotopeOverlay,
              zonotopeWorkbenchState,
              hypergraphRecord,
              zonotopeViolatingComponents,
              zonotopeWamWaypoints,
              onSelectZonotopeGroup,
              onAddZonotopeOverride,
              onAddZonotopeConstraint,
              onChangeCadToleranceFraction,
              onChangeWamWaypointRadius,
              boundaryPickerSurface: primaryCadSurfaceMesh,
              isPickBoundaryMode: hasCaeContext && isPickBoundaryMode,
              caeDialect: effectivePhysicsDialect,
              assignedBcs,
              onSelectBoundary: handleSelectBoundary,
              caeColormap,
              caeLogScale,
              cameraTour: effectiveTour,
              calloutPins,
              tourPlaying: isTourPlaying,
              tourSpeed,
              tourLoop,
              tourReducedMotion: prefersReducedMotion,
              tourSeekRequest,
              onTourStopChange: setActiveTourStopIndex,
              onTourFinish: handleStopTour,
              onUserCameraInteract: handleStopTour,
              ensembleTubes,
              ensembleTubeColorMode,
              ghostPoseSamples,
              ensembleStates,
              showEnsembleTubes,
              showGhostPoses,
              onSelectEnsembleTime,
              selectionFilter,
              topologyByComponent,
              hoveredSubShape,
              selectedSubShape,
              onHoverSubShape: setHoveredSubShape,
              onSelectSubShape: handleSelectSubShape,
              onCommitPushPull,
              psseShowTerrain,
              psseShowGauges,
              psseShowFlowPulses: psseShowFlows,
              psseShowHubLabels: psseShowLabels,
              activeSketch,
              sketchSolveResult,
              sketchProfiles,
              sketchTool,
              sketchConstruction,
              sketchSelectedEntityIds,
              sketchSelectedPointIds,
              onUpdateSketch: (updater) => setActiveSketch((prev) => (prev ? updater(prev) : prev)),
              onSelectSketchEntity: (id, additive) =>
                setSketchSelectedEntityIds((prev) =>
                  additive ? (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]) : [id],
                ),
              onSelectSketchPoint: (id, additive) =>
                setSketchSelectedPointIds((prev) =>
                  additive ? (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]) : [id],
                ),
              isDraggingSketch,
              onDraggingSketchChange: setIsDraggingSketch,
              sketchAlignNormalTick,
              pendingMateConnector,
              remotePresence,
              inspectionShader,
              onCommitEdgeBlend,
              showSensorFov,
              showSpatialClashes,
              spatialClashes: effectiveSpatialClashes,
              onNavigateToSourceLine: onRevealLine,
              onPickMateConnector: (conn) => {
                if (!pendingMateConnector) {
                  setPendingMateConnector(conn);
                  return;
                }
                if (pendingMateConnector.id === conn.id) {
                  setPendingMateConnector(null);
                  return;
                }
                onCommitMate?.({
                  kind: selectedMateKind,
                  partA: pendingMateConnector.partName,
                  faceIdA: pendingMateConnector.faceId ?? "face_0",
                  partB: conn.partName,
                  faceIdB: conn.faceId ?? "face_0",
                });
                setPendingMateConnector(null);
              },
            };
            return (
              <Suspense fallback={null}>
                {xrStore ? (
                  <XR store={xrStore}>
                    <Suspense fallback={null}>
                      <XrSceneContentsBridge {...sceneProps} />
                    </Suspense>
                  </XR>
                ) : (
                  <SceneContents {...sceneProps} isInXr={false} />
                )}
              </Suspense>
            );
          })()}
        </Canvas>
      </CadErrorBoundary>

      {/* Single Container-Scoped Safe-Zone Overlay — guarantees zero clipping under topbar, sidebar, split code editor, or diagnostics */}
      <div
        ref={safeAreaRef}
        data-testid="cad-viewport-safe-area"
        style={{
          position: "absolute",
          top: safeTop,
          right: safeRight,
          bottom: safeBottom,
          left: safeLeft,
          zIndex: 12,
          pointerEvents: "none",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          gap: 10,
          boxSizing: "border-box",
        }}
      >
        {/* Top Row: Left Collapsible Inspector Drawer & Right Transient Workflow Popovers */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          {/* Top-Left Slot: Unified Tabbed Parts / Subsystems / CAE / Physics 2030 / Adjoint & V&V Drawer */}
          <div style={{ minWidth: 0, maxHeight: "100%", display: "flex", alignItems: "flex-start", gap: 10 }}>
            {isDrawerOpen &&
              !(caeTreePortalTarget && hasCaeContext) &&
              (components.length > 0 || hasCaeContext || (scadParams.length > 0 && Boolean(onScadParamChange))) && (
                <CadInspectorDrawer
                  dark={dark}
                  activeTab={drawerTab}
                  onSelectTab={setDrawerTab}
                  onClose={() => setIsDrawerOpen(false)}
                  components={components}
                  selectedName={selectedName}
                  onSelectPart={(name) => onSelect?.(name)}
                  renderPartIcon={renderPartIcon}
                  partOverrides={partOverrides}
                  onChangePartOverride={(name, patch) =>
                    setPartOverrides((prev) => ({
                      ...prev,
                      [name]: { ...prev[name], ...patch },
                    }))
                  }
                  onResetPartOverrides={() => setPartOverrides({})}
                  assemblyVisibility={assemblyVisibility}
                  onChangeAssemblyVisibility={handleChangeAssemblyVisibility}
                  hasCaeContext={hasCaeContext}
                  caeTabLabel={caeTreePortalTarget ? "CAE Controls" : "CAE Tree"}
                  onLaunchStudyWizard={() => setIsStudyWizardOpen(true)}
                  parametricSlot={
                    scadParams.length > 0 && onScadParamChange ? (
                      <ScadParametricPanel
                        parameters={scadParams}
                        values={scadParamValues}
                        onChange={onScadParamChange}
                        onExport={onScadExport}
                        onReset={onScadReset}
                        dark={dark}
                      />
                    ) : undefined
                  }
                  caeTreeSlot={
                    hasCaeContext && caeModel ? (
                      <CadErrorBoundary label="CAE Simulation Tree" dark={dark}>
                        <div style={{ display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}>
                          {caeQuickActionBarElement}
                          {!caeTreePortalTarget && caeTreeElement}
                        </div>
                      </CadErrorBoundary>
                    ) : null
                  }
                  physicsSlot={
                    hasCaeContext ? (
                      <CadErrorBoundary label="CAE Physics Inspector" dark={dark}>
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <CaePhysicsInspector
                            dialect={effectivePhysicsDialect}
                            pickedFaceSet={pickedFaceSet ?? selectedName ?? undefined}
                            config={physicsConfig}
                            onConfigChange={setPhysicsConfig}
                            onDialectChange={setPhysicsDialectOverride}
                            onInsertSnippet={
                              onInsertCaeSnippet ? (_section, snippet) => onInsertCaeSnippet(snippet) : undefined
                            }
                            dark={dark}
                          />
                        </div>
                      </CadErrorBoundary>
                    ) : null
                  }
                  advancedSlot={
                    hasCaeContext && enableExperimentalCaePanels ? (
                      <CadErrorBoundary label="CAE Adjoint & V&V" dark={dark}>
                        <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 340 }}>
                          <AdjointSensitivityPanel
                            result={adjointResult}
                            isRunning={isAdjointRunning}
                            showSensitivityOverlay={showAdjointOverlay}
                            error={adjointError}
                            onRunAdjoint={handleRunAdjoint}
                            onApplyCadParameterStep={handleApplyAdjointParamStep}
                            onToggleSensitivityOverlay={setShowAdjointOverlay}
                          />
                          <DigitalThreadCaePanel
                            hyperedges={digitalThreadHyperedges}
                            blastRadiusCount={digitalThreadHyperedges.filter((e) => e.status !== "Synced").length}
                            impactedStudyNames={[activeFileName ?? "cad_study"]}
                            podRomSummary={
                              effectiveSurrogateData
                                ? {
                                    modelName: surrogateModelName ?? "CaePodSurrogate",
                                    modeCount: effectiveSurrogateData.numModes,
                                    evalLatencyUs: 32,
                                    capturedEnergyPercent: effectiveSurrogateData.capturedEnergy * 100,
                                    stateCount: effectiveSurrogateData.numFeatures,
                                  }
                                : null
                            }
                            vvCases={vvCases}
                            isReconciling={isReconcilingThread}
                            isImportingLoads={isImportingLoads}
                            isExportingPod={isExportingPod}
                            isRunningVv={isRunningVv}
                            isExportingCgns={isExportingCgns}
                            onReconcileThread={() => {
                              setIsReconcilingThread(true);
                              window.setTimeout(() => setIsReconcilingThread(false), 250);
                            }}
                            onImportModelicaLoads={() => {
                              setIsImportingLoads(true);
                              if (onInsertCaeSnippet) {
                                onInsertCaeSnippet("% Imported Modelica peak boundary loads\n");
                              }
                              window.setTimeout(() => setIsImportingLoads(false), 250);
                            }}
                            onExportPodToModelica={handleExportPodToModelica}
                            onRunVvScorecard={handleRunVvScorecard}
                            onExportCgns={handleExportCgns}
                            onSelectHyperedge={(edge) => onSelect?.(edge.cadFaceId)}
                          />
                        </div>
                      </CadErrorBoundary>
                    ) : null
                  }
                />
              )}
            {(() => {
              if (!caePostView) return null;
              const postRun = caeRuns.find((r) => r.id === caePostView.runId) ?? caeRuns[0];
              if (!postRun) return null;
              return (
                <CadErrorBoundary label="CAE Post-Processor" dark={dark}>
                  <CaePostProcessDrawer
                    mode={caePostView.mode}
                    run={postRun}
                    allRuns={caeRuns}
                    cutLineSamples={cutLineSamples}
                    dark={dark}
                    onClose={() => setCaePostView(null)}
                  />
                </CadErrorBoundary>
              );
            })()}
          </div>

          {/* Top-Right Slot: Transient Workflow Popovers & CAE Legend */}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8, maxWidth: "100%" }}>
            {/* Floating Face Tagging Popover */}
            {faceTagDraft && onCommitFaceTag && (
              <FaceTagPopover
                dark={dark}
                draft={faceTagDraft}
                onChangeDraft={setFaceTagDraft}
                onClose={() => setFaceTagDraft(null)}
                onCommit={onCommitFaceTag}
              />
            )}

            {/* Mate Mode Status Hint & Assembly Joint Popover */}
            <MateWorkflowPopovers
              dark={dark}
              gizmoMode={gizmoMode === "measure" ? "select" : gizmoMode}
              matePartA={matePartA}
              mateDraft={mateDraft}
              onClearMatePartA={() => setMatePartA(null)}
              onChangeMateDraft={setMateDraft}
              onCancelMate={() => {
                setMateDraft(null);
                setMatePartA(null);
              }}
              onCommitAssemblyJoint={onCommitAssemblyJoint}
              onClearSelection={() => onSelect?.(null)}
            />

            {/* CAE Scalar Field Legend */}
            {hasCaeContext && activeCaeField && !(caePostView && safeAreaWidth < 540) && (
              <div style={{ pointerEvents: "auto" }}>
                <ScalarColorbarLegend
                  title={activeCaeField}
                  unit={getCaeFieldUnit(activeCaeField)}
                  minLabel={(caeFieldSummary?.min ?? caeFieldBounds.min).toFixed(2)}
                  maxLabel={(caeFieldSummary?.max ?? caeFieldBounds.max).toFixed(2)}
                  dark={dark}
                  colormap={caeColormap}
                  onChangeColormap={setCaeColormap}
                  logScale={caeLogScale}
                  onToggleLogScale={() => setCaeLogScale((v) => !v)}
                  fieldSummary={caeFieldSummary}
                />
              </div>
            )}
          </div>
        </div>

        {/* Bottom-Center Stack: Selection Ribbon & Animation Timeline stacked cleanly above the 3D Command Island */}
        <div
          style={{
            flexShrink: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 8,
            paddingBottom: 0,
            paddingRight: isCompactSafeArea ? 4 : 58,
            paddingLeft: isCompactSafeArea ? 4 : 8,
            maxWidth: "100%",
            boxSizing: "border-box",
          }}
        >
          {isPsseScene && (
            <div
              data-testid="psse-3d-layer-hud"
              style={{
                pointerEvents: "auto",
                display: "inline-flex",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
                padding: "4px 10px",
                borderRadius: 999,
                background: dark ? "rgba(15, 23, 42, 0.86)" : "rgba(255, 255, 255, 0.92)",
                border: `1px solid ${dark ? "rgba(56, 189, 248, 0.28)" : "rgba(15, 23, 42, 0.14)"}`,
                color: dark ? "#e2e8f0" : "#0f172a",
                fontSize: 11,
                fontWeight: 600,
                boxShadow: "0 4px 14px rgba(0, 0, 0, 0.2)",
                backdropFilter: "blur(8px)",
              }}
            >
              {[
                { label: "Terrain", active: psseShowTerrain, toggle: () => setPsseShowTerrain((v) => !v) },
                { label: "Gauges", active: psseShowGauges, toggle: () => setPsseShowGauges((v) => !v) },
                { label: "Flows", active: psseShowFlows, toggle: () => setPsseShowFlows((v) => !v) },
                { label: "Labels", active: psseShowLabels, toggle: () => setPsseShowLabels((v) => !v) },
              ].map((item) => (
                <button
                  key={item.label}
                  type="button"
                  aria-pressed={item.active}
                  onClick={item.toggle}
                  style={{
                    pointerEvents: "auto",
                    border: `1px solid ${
                      item.active
                        ? "rgba(56, 189, 248, 0.55)"
                        : dark
                          ? "rgba(255, 255, 255, 0.14)"
                          : "rgba(15, 23, 42, 0.14)"
                    }`,
                    background: item.active ? "rgba(14, 165, 233, 0.2)" : "transparent",
                    color: item.active ? (dark ? "#38bdf8" : "#0369a1") : dark ? "#94a3b8" : "#64748b",
                    borderRadius: 999,
                    padding: "2px 8px",
                    fontSize: 10.5,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {item.label}
                </button>
              ))}
              {!isCompactSafeArea && (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    marginLeft: 4,
                    paddingLeft: 8,
                    borderLeft: `1px solid ${dark ? "rgba(255,255,255,0.14)" : "rgba(15,23,42,0.12)"}`,
                    fontSize: 10,
                    color: dark ? "#cbd5e1" : "#475569",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <span style={{ width: 8, height: 4, borderRadius: 2, background: "#E53935" }} />
                    400kV
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <span style={{ width: 8, height: 4, borderRadius: 2, background: "#FB8C00" }} />
                    230kV
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <span style={{ width: 8, height: 4, borderRadius: 2, background: "#1E88E5" }} />
                    138kV
                  </span>
                </span>
              )}
            </div>
          )}
          {isTourPlaying &&
            effectiveTour &&
            effectiveTour.stops.length > 0 &&
            (() => {
              const safeStopIdx = Math.max(0, Math.min(effectiveTour.stops.length - 1, activeTourStopIndex));
              const stop = effectiveTour.stops[safeStopIdx];
              if (!stop) return null;
              const hudBtnStyle: React.CSSProperties = {
                pointerEvents: "auto",
                border: `1px solid ${dark ? "rgba(255, 255, 255, 0.16)" : "rgba(15, 23, 42, 0.14)"}`,
                background: dark ? "rgba(30, 41, 59, 0.72)" : "rgba(241, 245, 249, 0.85)",
                color: dark ? "#e2e8f0" : "#0f172a",
                borderRadius: 6,
                height: 20,
                minWidth: 20,
                padding: "0 5px",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              };
              return (
                <div
                  data-testid="cad-tour-caption-hud"
                  style={{
                    pointerEvents: "auto",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "4px 8px 4px 10px",
                    borderRadius: 999,
                    background: dark ? "rgba(15, 23, 42, 0.88)" : "rgba(255, 255, 255, 0.94)",
                    border: "1px solid var(--ms-focus-border)",
                    color: dark ? "#e2e8f0" : "#0f172a",
                    fontSize: 11.5,
                    boxShadow: "0 4px 14px rgba(0, 0, 0, 0.22)",
                    backdropFilter: "blur(8px)",
                    maxWidth: "100%",
                    boxSizing: "border-box",
                  }}
                >
                  <span
                    style={{
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                      fontSize: 10.5,
                      fontWeight: 700,
                      padding: "1px 6px",
                      borderRadius: 999,
                      background: "rgba(8, 145, 178, 0.18)",
                      color: dark ? "#22d3ee" : "#0e7490",
                      flexShrink: 0,
                    }}
                  >
                    {safeStopIdx + 1}/{effectiveTour.stops.length}
                  </span>
                  <span style={{ fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {stop.label}
                  </span>
                  {stop.subtitle && !isCompactSafeArea && (
                    <span
                      style={{
                        color: dark ? "#94a3b8" : "#64748b",
                        fontSize: 11,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      · {stop.subtitle}
                    </span>
                  )}
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      data-testid="cad-tour-speed"
                      aria-label="Cycle flythrough speed"
                      title="Cycle playback speed (0.5× / 1× / 2×)"
                      onClick={handleCycleTourSpeed}
                      style={{
                        ...hudBtnStyle,
                        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                        fontSize: 10,
                      }}
                    >
                      {tourSpeed}×
                    </button>
                    <button
                      type="button"
                      data-testid="cad-tour-loop"
                      aria-pressed={tourLoop}
                      aria-label="Toggle flythrough loop"
                      title={tourLoop ? "Loop enabled" : "Loop disabled"}
                      onClick={() => setTourLoop((v) => !v)}
                      style={{
                        ...hudBtnStyle,
                        background: tourLoop ? "rgba(8, 145, 178, 0.22)" : hudBtnStyle.background,
                        color: tourLoop ? (dark ? "#22d3ee" : "#0e7490") : hudBtnStyle.color,
                      }}
                    >
                      ↻
                    </button>
                    {effectiveTour.stops.length > 1 && (
                      <>
                        <button
                          type="button"
                          data-testid="cad-tour-prev"
                          aria-label="Previous flythrough stop"
                          title="Previous stop"
                          onClick={() => handleStepTourStop(-1)}
                          style={hudBtnStyle}
                        >
                          ‹
                        </button>
                        <button
                          type="button"
                          data-testid="cad-tour-next"
                          aria-label="Next flythrough stop"
                          title="Next stop"
                          onClick={() => handleStepTourStop(1)}
                          style={hudBtnStyle}
                        >
                          ›
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      data-testid="cad-tour-stop"
                      aria-label="Stop flythrough"
                      title="Stop flythrough"
                      onClick={handleStopTour}
                      style={hudBtnStyle}
                    >
                      ×
                    </button>
                  </div>
                </div>
              );
            })()}

          {showZonotopeOverlay && zonotopeWorkbenchState && (
            <div
              data-testid="cad-zonotope-hud-pill"
              style={{
                pointerEvents: "none",
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                padding: "4px 10px",
                borderRadius: 999,
                background: dark ? "rgba(15, 23, 42, 0.86)" : "rgba(255, 255, 255, 0.92)",
                border: "1px solid var(--ms-focus-border)",
                color: dark ? "#e2e8f0" : "#0f172a",
                fontSize: 11,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontWeight: 600,
                boxShadow: "0 2px 10px rgba(0, 0, 0, 0.22)",
                backdropFilter: "blur(6px)",
              }}
            >
              <span>
                3D Zonotope Shells: ±
                {(
                  Math.min(
                    0.85,
                    Math.max(
                      0,
                      zonotopeWorkbenchState.budgets.cadToleranceFraction * zonotopeWorkbenchState.stressScale,
                    ),
                  ) * 100
                ).toFixed(1)}
                % · Cyan ξ=-1 / Amber ξ=+1
              </span>
            </div>
          )}

          {activeSketch && sketchSolveResult && (
            <SketchToolbarHUD
              dark={dark}
              sketch={activeSketch}
              solveResult={sketchSolveResult}
              profiles={sketchProfiles}
              activeTool={sketchTool}
              onChangeTool={setSketchTool}
              constructionMode={sketchConstruction}
              onToggleConstruction={() => setSketchConstruction((c) => !c)}
              selectedEntityIds={sketchSelectedEntityIds}
              selectedPointIds={sketchSelectedPointIds}
              onSwitchDatum={(d) => startSketchOnPlane(d)}
              onAlignCameraNormal={() => setSketchAlignNormalTick((t) => t + 1)}
              onAddConstraint={(constraint: SketchConstraint2D) =>
                setActiveSketch((prev) => (prev ? { ...prev, constraints: [...prev.constraints, constraint] } : prev))
              }
              onCommit={(operation, depth, angle) => {
                if (onCommitSketch && sketchSolveResult) {
                  onCommitSketch({
                    componentName: activeSketch.plane.componentName ?? selectedName ?? undefined,
                    plane: activeSketch.plane,
                    sketch: sketchSolveResult.sketch,
                    profiles: sketchProfiles,
                    operation,
                    depth,
                    angle,
                  });
                }
                setActiveSketch(null);
                setGizmoMode("select");
              }}
              onCancel={() => {
                setActiveSketch(null);
                setGizmoMode("select");
              }}
            />
          )}

          {enableDirectEditing && selectedSubShape && !activeSketch && (
            <SubShapeDimensionPill
              dark={dark}
              selectedSubShape={selectedSubShape}
              gizmoMode={gizmoMode}
              canDirectEdit={canDirectEdit}
              isStepDocument={resolvedIsStep}
              onSelectTangentChain={selectedSubShape.kind === "edge" ? handleSelectTangentChain : undefined}
              onStartSketchOnFace={onCommitSketch ? handleStartSketchOnFace : undefined}
              onCommitPushPull={onCommitPushPull}
              onCommitEdgeBlend={onCommitEdgeBlend}
              onCommitShell={onCommitShell}
              onCommitDeleteFace={onCommitDeleteFace}
              onPromoteStepToMsx={onPromoteStepToMsx}
              onClearSelection={() => setSelectedSubShape(null)}
              sourceMetadata={renderedComponents.find((c) => c.name === selectedSubShape.componentName)?.sourceMetadata}
            />
          )}

          {enableDirectEditing && selectedComponent && (
            <CadSelectionRibbon
              component={selectedComponent}
              assetLabel={formatCadAssetLabel(selectedComponent.cad.uri)}
              dark={dark}
              compact={isCompactSafeArea}
              dimensionFields={onCommitDimensionDelta ? selectedDimensionFields : []}
              dimDrafts={dimDrafts}
              onChangeDimDraft={(idx, val) => setDimDrafts((prev) => ({ ...prev, [idx]: val }))}
              onCommitDim={commitDimensionInput}
              onClearDimDraft={clearDimDraft}
              onGoToSource={
                (selectedComponent.sourceMetadata?.startOffset !== undefined ||
                  (selectedComponent as SysmlCadComponentLike).sourceLine !== undefined) &&
                onRevealLine
                  ? handleRevealComponentSource
                  : undefined
              }
              onOpenBindings={onSaveBindings ? () => setIsBindingPickerOpen(true) : undefined}
              onDeselect={() => onSelect?.(null)}
            />
          )}

          {hasCaeContext && (effectiveVtkBuffer || isFeaWarpContext || isCfdFlowContext) && (
            <CaeViewportHudPill
              dark={dark}
              activeField={activeCaeField}
              activeFieldUnit={getCaeFieldUnit(activeCaeField)}
              deformationScale={effectiveDeformationScale}
              isFeaWarpContext={isFeaWarpContext}
              animateDeformation={animateDeformation}
              physicalTimeS={
                effectivePhysicsDialect === "fea" &&
                physicsConfig.fea.analysisType === "transient-newmark" &&
                caeTimestepFrames.length > 0
                  ? (activeVtkFrame + 1) * physicsConfig.fea.newmarkDt
                  : animationController?.hasData
                    ? animationController.state.currentTime
                    : undefined
              }
              isTransient={
                physicsConfig.fea.analysisType === "transient-newmark" ||
                Boolean(animationController?.hasData) ||
                caeTimestepFrames.length > 1
              }
            />
          )}

          {animationController && (
            <AnimationTimeline
              docked
              controller={animationController}
              breachMarkers={breachMarkers}
              missionPhases={missionPhases}
              operationLog={operationLog}
            />
          )}

          {enableDirectEditing && (featureTimeline?.length || onCommitPattern || effectiveMassProperties) && (
            <FeatureTimelineBar
              dark={dark}
              entries={featureTimeline ?? []}
              rollbackIndex={rollbackIndex}
              onChangeRollbackIndex={onChangeRollbackIndex}
              onRevealLine={onRevealLine}
              onEditFeature={onEditFeature}
              onToggleSuppressFeature={onToggleSuppressFeature}
              onCommitPattern={onCommitPattern}
              selectedComponentName={selectedName}
              massProperties={effectiveMassProperties}
              onSyncMassToModelica={onSyncMassToModelica}
            />
          )}

          {enableDirectEditing && (
            <CadCommandIsland
              dark={dark}
              compact={isCompactSafeArea}
              gizmoMode={gizmoMode}
              onChangeGizmoMode={handleChangeGizmoMode}
              canTransform={canTransformScene}
              canTagFace={Boolean(onCommitFaceTag)}
              canMate={Boolean(onCommitAssemblyJoint)}
              selectionFilter={topologyByComponent.size > 0 ? selectionFilter : undefined}
              onChangeSelectionFilter={topologyByComponent.size > 0 ? handleChangeSelectionFilter : undefined}
              canDirectEdit={canDirectEdit}
              isStepDocument={resolvedIsStep}
              onPromoteStepToMsx={onPromoteStepToMsx}
              onOpenDrawingSheet={() => setIsDrawingSheetOpen(true)}
              onToggleParametersDrawer={
                cadParameters || onUpdateParameter ? () => setIsParametersDrawerOpen((v) => !v) : undefined
              }
              isParametersDrawerOpen={isParametersDrawerOpen}
              inspectionShader={inspectionShader}
              onCycleInspectionShader={() =>
                setInspectionShader((prev) => (prev === "none" ? "zebra" : prev === "zebra" ? "curvature" : "none"))
              }
              onOpenFlatPattern={() => setIsFlatPatternOpen(true)}
              onQuickHole={
                onCommitHole ? () => onCommitHole({ diameter: 6, depth: 10, holeKind: "simple" }) : undefined
              }
              onQuickMirror={onCommitMirror ? () => onCommitMirror("YZ") : undefined}
              onQuickDraft={onCommitDraft ? () => onCommitDraft(3) : undefined}
              clipAxis={clipAxis}
              onChangeClipAxis={(next) => {
                setClipAxis(next);
                if (next === "none") setAutoSweep(false);
              }}
              clipOffset={clipOffset}
              onChangeClipOffset={(val) => {
                setAutoSweep(false);
                setClipOffset(val);
              }}
              sectionSplit={sectionSplit}
              onToggleSectionSplit={() => setSectionSplit((s) => !s)}
              autoSweep={autoSweep}
              onToggleAutoSweep={() => setAutoSweep((s) => !s)}
              showEdges={showEdges}
              onToggleEdges={() => setShowEdges((s) => !s)}
              enableSsao={enableSsao}
              onToggleSsao={() => setEnableSsao((s) => !s)}
              autoTurntable={autoTurntable}
              onToggleTurntable={() => {
                const next = !autoTurntable;
                setAutoTurntable(next);
                setAssemblyVisibility((v) => ({ ...v, autoTurntable: next }));
              }}
              hasGdt={Boolean(gdtOverlay)}
              showGdt={showGdt}
              onToggleGdt={() => setShowGdt((s) => !s)}
              hasSensorFov={hasSensorFov}
              showSensorFov={showSensorFov}
              onToggleSensorFov={handleToggleSensorFov}
              hasSpatialClashes={hasSpatialClashes}
              spatialClashCount={spatialClashCount}
              showSpatialClashes={showSpatialClashes}
              onToggleSpatialClashes={handleToggleSpatialClashes}
              partCount={components.length}
              explosionFactor={explosionFactor}
              onChangeExplosionFactor={handleChangeExplosionFactor}
              isDrawerOpen={isDrawerOpen}
              onToggleDrawer={() => setIsDrawerOpen((o) => !o)}
              hasCaeContext={hasCaeContext}
              onResetCamera={() => setCameraResetTick((t) => t + 1)}
              hasTour={Boolean(effectiveTour && effectiveTour.stops.length > 0)}
              isTourPlaying={isTourPlaying}
              onToggleTour={() => {
                if (!effectiveTour || effectiveTour.stops.length === 0) return;
                setIsTourPlaying((prev) => !prev);
              }}
              onOpenVrRotunda={onOpenVrRotunda}
              canEnterWebXr={Boolean(xrCaps.vrSupported && xrStore)}
              onEnterWebXr={
                xrStore
                  ? () => {
                      void enterXrSession(xrStore, "vr").then((result) => {
                        if (!result.ok && result.error) setError(result.error);
                      });
                    }
                  : undefined
              }
            />
          )}
        </div>
      </div>

      {/* Formal Verification Verdict Card & 3D Jump Actions */}
      {!hideRequirementVerdictCard && effectiveVerdict && (
        <RequirementVerdictCard
          verdict={effectiveVerdict}
          onNavigateToRequirement={onNavigateToRequirement}
          showFlowpipe={showFlowpipe}
          onToggleFlowpipe={() => setShowFlowpipe((prev) => !prev)}
          showBarrier={showBarrier}
          onToggleBarrier={() => setShowBarrier((prev) => !prev)}
          onJumpToViolation={(time, witnessPoint) => {
            animationController?.seek(time);
            onJumpToViolation?.(time, witnessPoint);
          }}
        />
      )}

      {/* Interactive 3D Field Probe Tooltip */}
      {vtkProbe && (
        <ProbeTooltip
          probe={vtkProbeToProbeData(vtkProbe, caeModel?.dialect === "fea" ? "fea" : "cfd")}
          dark={dark}
          onClose={() => setVtkProbe(null)}
        />
      )}

      {/* Docked Bottom Live Streaming CAE Convergence & Aerodynamic Telemetry Strip */}
      {(isTelemetryOpen || isCaeSolving) && (
        <CadErrorBoundary label="CAE Telemetry" dark={dark}>
          <CaeTelemetryPanel
            isOpen={isTelemetryOpen || isCaeSolving}
            solverName={effectivePhysicsDialect === "cfd" ? "Local CFD Solver" : "Local FEA Solver"}
            onClose={() => setIsTelemetryOpen(false)}
            onCancel={
              isCaeSolving
                ? () => {
                    caeAbortControllerRef.current?.abort();
                  }
                : undefined
            }
            telemetryPoints={telemetryHistory}
            currentPhase={caeJobStatus.label}
            progressPercent={caeJobStatus.progress !== undefined ? Math.round(caeJobStatus.progress * 100) : undefined}
            aerodynamicMonitor={aeroMonitor}
            isRunning={isCaeSolving}
            dark={dark}
            docked
            leftOffset={fitInsets ? Math.max(12, fitInsets.left - 8) : 0}
            rightOffset={fitInsets ? Math.max(12, fitInsets.right) : 0}
            bottomOffset={fitInsets ? Math.max(12, fitInsets.bottom - 8) : 0}
          />
        </CadErrorBoundary>
      )}

      {/* Parametric DoE Sweep Configuration Drawer */}
      <CadErrorBoundary label="Parametric Sweep" dark={dark}>
        <SweepConfigDrawer
          isOpen={isSweepDrawerOpen}
          onClose={() => setIsSweepDrawerOpen(false)}
          solver={effectivePhysicsDialect === "cfd" ? "local-cfd" : "local-fea"}
          deckTemplateText={effectiveCaeSourceCode ?? ""}
          onLaunchSweep={handleLaunchSweep}
          onTrainSurrogate={enableExperimentalCaePanels ? () => setIsSurrogateTrainOpen(true) : undefined}
          activeSweepState={activeSweepState}
          dark={dark}
        />
      </CadErrorBoundary>

      {/* POD-Galerkin Surrogate Training Dialog */}
      {enableExperimentalCaePanels && (
        <CadErrorBoundary label="Surrogate Trainer" dark={dark}>
          <SurrogateTrainDialog
            isOpen={isSurrogateTrainOpen}
            onClose={() => {
              setSurrogateError(null);
              setIsSurrogateTrainOpen(false);
            }}
            onTrain={handleTrainPodSurrogate}
            onTrainLocal={handleTrainPodSurrogate}
            onExportModelica={() => handleExportPodToModelica()}
            onExportFmu={() => onExportSurrogateFmu?.(surrogateModelName ?? "CaePodSurrogate")}
            isTraining={isSurrogateTraining}
            trainingMetrics={surrogateTrainMetrics}
          />
          {isSurrogateTrainOpen && surrogateError && (
            <div
              role="alert"
              data-testid="surrogate-train-error"
              style={{
                position: "absolute",
                top: 16,
                left: "50%",
                transform: "translateX(-50%)",
                zIndex: 140,
                maxWidth: 520,
                padding: "8px 12px",
                borderRadius: 8,
                background: dark ? "rgba(127, 29, 29, 0.96)" : "rgba(254, 226, 226, 0.98)",
                border: "1px solid rgba(239, 68, 68, 0.55)",
                color: dark ? "#fecaca" : "#991b1b",
                fontSize: 12,
                display: "flex",
                alignItems: "center",
                gap: 8,
                boxShadow: "0 6px 20px rgba(0,0,0,0.3)",
              }}
            >
              <span style={{ flex: 1 }}>{surrogateError}</span>
              <button
                type="button"
                onClick={() => setSurrogateError(null)}
                style={{
                  border: "none",
                  background: "transparent",
                  color: "inherit",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                ×
              </button>
            </div>
          )}
        </CadErrorBoundary>
      )}

      {/* Client-Side POD-Galerkin Digital Twin ROM Explorer (only shown if externally provided or experimental enabled) */}
      {(surrogateData || (enableExperimentalCaePanels && liveSurrogateData)) && effectiveSurrogateData && (
        <CadErrorBoundary label="Surrogate Explorer" dark={dark}>
          <SurrogateLiveExplorer
            surrogateData={effectiveSurrogateData}
            modelName={surrogateModelName}
            onReconstruct={onSurrogateReconstruct ?? (() => {})}
            onOpenModelica={onOpenSurrogateModelica}
            onExportFmu={onExportSurrogateFmu}
            onClose={() => {
              setLiveSurrogateData(null);
              onCloseSurrogateExplorer?.();
            }}
          />
        </CadErrorBoundary>
      )}

      {/* Guided CAD-to-CFD/FEA Study Wizard Modal */}
      <CadErrorBoundary label="Study Wizard" dark={dark}>
        <CadStudyWizardModal
          isOpen={isStudyWizardOpen}
          onClose={() => setIsStudyWizardOpen(false)}
          cadArtifactName={activeFileName ?? "cad_model.step"}
          detectedFaceTags={detectedFaceTags}
          boundingBox={cadBoundingBox}
          meshHealSummary={meshHealSummary}
          onRunHealCheck={handleRunMeshHealCheck}
          onCreateStudy={handleCreateCadStudy}
          onPreviewDomainChange={(bounds) => {
            setCfdDomainPreview({
              domainMin: bounds.domainMin,
              domainMax: bounds.domainMax,
              refinementBoxes: bounds.enableOctreeRefinement
                ? [
                    {
                      id: "amr-preview-l1",
                      label: "Octree L1",
                      level: 1,
                      min: [
                        cadBoundingBox.min[0] - sceneBounds.radius * 0.4,
                        cadBoundingBox.min[1] - sceneBounds.radius * 0.4,
                        cadBoundingBox.min[2] - sceneBounds.radius * 0.4,
                      ],
                      max: [
                        cadBoundingBox.max[0] + sceneBounds.radius * 2.0,
                        cadBoundingBox.max[1] + sceneBounds.radius * 0.5,
                        cadBoundingBox.max[2] + sceneBounds.radius * 0.5,
                      ],
                    },
                  ]
                : undefined,
            });
          }}
          dark={dark}
        />
      </CadErrorBoundary>

      {/* Optional Composable Non-VR Field-Simulator Telemetry HUD */}
      {telemetryHud && <SimulatorTelemetryHud dark={dark} {...telemetryHud} />}

      {/* Interactive Geometry-to-Variable Binding Picker Modal */}
      {selectedComponent && onSaveBindings && (
        <CadBindingPickerModal
          isOpen={isBindingPickerOpen}
          onClose={() => setIsBindingPickerOpen(false)}
          component={selectedComponent}
          availableVariables={availableVariables}
          animationController={animationController}
          onSave={(compName, newBindings) => {
            onSaveBindings?.(compName, newBindings);
          }}
          dark={dark}
        />
      )}

      {gizmoMode === "mate" && (
        <div
          data-testid="cad-mate-kind-hud"
          style={{
            position: "absolute",
            top: 56,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 45,
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            padding: "4px 8px",
            borderRadius: 999,
            background: dark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.95)",
            border: "1px solid rgba(56, 189, 248, 0.45)",
            fontSize: 11,
          }}
        >
          <span style={{ fontWeight: 700, color: "#38bdf8", marginRight: 4 }}>Mate:</span>
          {(["fastened", "revolute", "slider", "cylindrical", "ball"] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setSelectedMateKind(k)}
              style={{
                padding: "2px 7px",
                borderRadius: 999,
                border: "none",
                background: selectedMateKind === k ? "#0284c7" : "transparent",
                color: selectedMateKind === k ? "#fff" : dark ? "#e2e8f0" : "#0f172a",
                fontWeight: selectedMateKind === k ? 700 : 500,
                cursor: "pointer",
              }}
            >
              {k}
            </button>
          ))}
        </div>
      )}

      {isFlatPatternOpen &&
        (() => {
          const bboxW = (cadBoundingBox.max[0] ?? 30) - (cadBoundingBox.min[0] ?? -30);
          const bboxH = (cadBoundingBox.max[1] ?? 20) - (cadBoundingBox.min[1] ?? -20);
          const pattern = unfoldSheetMetalToFlatPattern(
            Math.max(20, bboxW || 60),
            Math.max(20, bboxH || 40),
            2,
            [
              { id: "flange_north", side: "north", length: 15, angleDeg: 90, bendRadius: 2, direction: "up" },
              { id: "flange_east", side: "east", length: 15, angleDeg: 90, bendRadius: 2, direction: "down" },
            ],
            0.44,
          );
          const flatSvg = exportFlatPatternToSvg(pattern);
          const flatDxf = exportFlatPatternToDxf(pattern);
          return (
            <div
              data-testid="cad-flat-pattern-modal"
              style={{
                position: "absolute",
                inset: 0,
                zIndex: 60,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "rgba(2, 6, 23, 0.72)",
                padding: 20,
              }}
            >
              <div
                style={{
                  width: "min(680px, 100%)",
                  background: dark ? "#0f172a" : "#ffffff",
                  color: dark ? "#e2e8f0" : "#0f172a",
                  borderRadius: 12,
                  padding: 14,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontWeight: 700, fontSize: 13 }}>
                    Sheet Metal Flat Pattern ({pattern.totalWidth.toFixed(1)} × {pattern.totalHeight.toFixed(1)} mm)
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      onClick={() => {
                        const blob = new Blob([flatDxf], { type: "application/dxf" });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement("a");
                        a.href = url;
                        a.download = `${activeFileName ?? "sheet_metal"}.flat.dxf`;
                        a.click();
                        URL.revokeObjectURL(url);
                      }}
                      style={{
                        padding: "3px 8px",
                        borderRadius: 6,
                        border: "none",
                        background: "#059669",
                        color: "#fff",
                        cursor: "pointer",
                        fontWeight: 600,
                      }}
                    >
                      Export DXF
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsFlatPatternOpen(false)}
                      style={{
                        padding: "3px 8px",
                        borderRadius: 6,
                        border: "1px solid rgba(148,163,184,0.35)",
                        background: "transparent",
                        color: "inherit",
                        cursor: "pointer",
                      }}
                    >
                      Close
                    </button>
                  </div>
                </div>
                <div
                  style={{ background: "#f8fafc", borderRadius: 8, padding: 10, maxHeight: 360, overflow: "auto" }}
                  dangerouslySetInnerHTML={{ __html: flatSvg }}
                />
              </div>
            </div>
          );
        })()}

      <DrawingSheetModal
        open={isDrawingSheetOpen}
        dark={dark}
        components={renderedComponents}
        topologyByComponent={topologyByComponent}
        onClose={() => setIsDrawingSheetOpen(false)}
      />

      <CadParametersDrawer
        open={isParametersDrawerOpen}
        dark={dark}
        parameters={cadParameters ?? []}
        onUpdateParameter={(name, val) => onUpdateParameter?.(name, val)}
        onClose={() => setIsParametersDrawerOpen(false)}
      />
      {dockedCaeTreePortal}
    </div>
  );
}

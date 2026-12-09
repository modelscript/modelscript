// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  AdjointSensitivityPanel,
  type AdjointMode,
  type AdjointObjective,
  type AdjointRunConfig,
  type AdjointSensitivityPanelProps,
  type AdjointSensitivityResult,
  type CadParameterSensitivity,
} from "./AdjointSensitivityPanel";
export {
  buildAnatomyAnimationBindings,
  evaluateAnatomyAnimationFrame,
  simulatePulsatileCardioRespiratory,
  type AnatomyAnimationFrame,
  type BloodFlowParticleState,
  type CardioRespiratorySample,
  type OrganFrameTransform,
  type PulsatileSimOptions,
} from "./anatomy-animator";
export {
  ANATOMY_SUBSYSTEMS,
  classifyAnatomyPartSystem,
  createBodyParts3dManifest,
  getAnatomicalFrameMatrix4,
  inferAnatomySubsystemsFromParts,
  mapPhysiologyTelemetryToColor,
  resolveAnatomyMeshUrl,
  transformAnatomicalPoint,
  type AnatomicalCoordFrame,
  type AnatomicalSystemLayerId,
  type AnatomyAtlasManifest,
  type AnatomyMeshAsset,
  type PhysiologyTelemetryChannel,
  type TelemetryColorResult,
} from "./anatomy-atlas";
export { AnatomyStudioPanel, type AnatomyStudioPanelProps } from "./AnatomyStudioPanel";
export { AnimationController } from "./animation-controller";
export type {
  AnimationBinding,
  AnimationMode,
  AnimationState,
  CadDynamicBinding,
  ComponentTransform,
} from "./animation-controller";
export { AnimationTimeline } from "./AnimationTimeline";
export {
  createDefaultAssemblyVisibility,
  inferSubsystemsFromPartNames,
  resolvePartPresentation,
  type AssemblyVisibilityState,
  type ResolvedPartPresentation,
  type SubsystemSummary,
} from "./assembly-visibility";
export { AssemblyInspectorPanel, type AssemblyInspectorPanelProps } from "./AssemblyInspectorPanel";
export {
  computeFrustumFitDistance,
  computeOptimalCameraView,
  type AutoCameraViewResult,
  type AutoCameraViewport,
  type ShapeArchetype,
} from "./auto-camera-framing";
export { BarrierShellOverlay, type BarrierShellOverlayProps } from "./BarrierShellOverlay";
export {
  BoundaryPicker,
  type BoundaryActionPayload,
  type BoundaryConditionKind,
  type BoundaryPickerProps,
  type BoundaryProbeFields,
  type CfdBoundaryKind,
  type FaceGeometricReadout,
  type FeaBoundaryKind,
  type StressProbeMarker,
} from "./BoundaryPicker";
export { CadBindingPickerModal } from "./CadBindingPickerModal";
export { CadCommandIsland, type CadCommandIslandProps } from "./CadCommandIsland";
export { CadComponentTree, type CadComponentTreeProps } from "./CadComponentTree";
export {
  CadInspectorDrawer,
  type CadDrawerTab,
  type CadInspectorDrawerProps,
  type CadPartOverride,
} from "./CadInspectorDrawer";
export {
  CadMeasureOverlay,
  computeAngleMeasurement,
  computeDistanceMeasurement,
  type AngleMeasurementResult,
  type CadMeasureMode,
  type CadMeasureOverlayProps,
  type CadMeasurePoint,
  type DistanceMeasurementResult,
} from "./CadMeasureOverlay";
export { CadParametersDrawer, type CadParameterItem, type CadParametersDrawerProps } from "./CadParametersDrawer";
export { CadSelectionRibbon, type CadSelectionRibbonProps } from "./CadSelectionRibbon";
export {
  CadStudyWizardModal,
  STUDY_ARCHETYPES,
  computeWindTunnelBounds,
  generateStudyDeckFromCad,
  type CadBoundingBox,
  type CadStudyWizardConfig,
  type CadStudyWizardModalProps,
  type CfdDomainMultipliers,
  type FeaElementOrder,
  type FeaMaterialPresetId,
  type FeaMeshDensity,
  type GeneratedCadStudyResult,
  type MeshHealSummary,
  type StudyArchetypeId,
  type StudyArchetypeSpec,
} from "./CadStudyWizardModal";
export { default as CadViewer } from "./CadViewer";
export type {
  CadAnnotation,
  CadComponent,
  CadPortAnnotation,
  CadSourceMetadata,
  CadViewerProps,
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
  GizmoMode,
  ProceduralMeshData,
  SelectedSubShape,
  SelectionFilter,
  SketchToolId,
} from "./CadViewer";
export * from "./cae-local-runner";
export * from "./cae-provenance";
export {
  CaePhysicsInspector,
  computeCfrpLaminateSummary,
  computeYPlusMetrics,
  createDefaultCaePhysicsConfig,
  serializePhysicsToDeckDirectives,
  type CaeCfdPhysicsConfig,
  type CaeCltLaminateSummary,
  type CaeFeaPhysicsConfig,
  type CaePhysicsConfig,
  type CaePhysicsInspectorProps,
  type CaeYPlusResult,
} from "./CaePhysicsInspector";
export {
  CaePostProcessDrawer,
  CaeSimulationTree,
  ScalarColorbarLegend,
  buildCaeSimulationModel,
  type CaeGeometryEntry,
  type CaeNodeStatus,
  type CaeProvenanceManifest,
  type CaeSimulationModel,
  type CaeSimulationRunEntry,
  type CaeSimulationTreeProps,
  type CaeTreeItemRef,
} from "./CaeSimulationTree";
export {
  CaeTelemetryPanel,
  type AerodynamicMonitorSnapshot,
  type CaeTelemetryPanelProps,
  type TelemetryDataPoint,
} from "./CaeTelemetryPanel";
export { CalloutLabels3D, type CalloutLabels3DProps, type CalloutPin3D } from "./CalloutLabels3D";
export {
  buildGenericCameraTour,
  getCameraTourStopArrivalTime,
  getCameraTourTotalDuration,
  remapCameraTourToPlinth,
  sampleCameraTour,
  type CameraTour,
  type CameraTourEasing,
  type CameraTourPartVisibility,
  type CameraTourSample,
  type CameraTourSectionPlane,
  type CameraTourStop,
  type GenericCameraTourOptions,
  type RemapCameraTourOptions,
} from "./camera-tour";
export { CfdDomainGizmo, type CfdDomainGizmoProps, type CfdRefinementBox } from "./CfdDomainGizmo";
export {
  CANONICAL_SURGICAL_OBSTACLES,
  CANONICAL_VASCULAR_GRAPH,
  CLINICAL_SCENARIO_PRESETS,
  evaluateSurgicalTrajectoryClearance,
  evaluateVascularResectionRisk,
  simulateClosedLoopClinicalIntervention,
  type AffectedOrganRisk,
  type ClinicalDeviceTelemetry,
  type ClinicalMetricsSummary,
  type ClinicalSafetyInvariant,
  type ClinicalScenarioId,
  type ClinicalScenarioPreset,
  type ClinicalSimulationOptions,
  type ClinicalSimulationSummary,
  type MedicalDeviceKind,
  type ResectionRiskReport,
  type SurgicalClearanceItem,
  type SurgicalClearanceObstacle,
  type SurgicalClearanceResult,
  type VascularSupplyEdge,
} from "./clinical-twin";
export {
  DEFAULT_NASA_CFD_2030_VV_CASES,
  DigitalThreadCaePanel,
  type DigitalThreadCaePanelProps,
  type DigitalThreadHyperedge,
  type DigitalThreadTab,
  type HyperedgeSyncStatus,
  type ModelicaPeakLoadChannel,
  type NasaVvCaseResult,
  type PodRomBridgeSummary,
  type VvCaseStatus,
} from "./DigitalThreadCaePanel";
export { DrawingSheetModal, type DrawingSheetModalProps } from "./DrawingSheetModal";
export { DynamicClearanceVector, type DynamicClearanceVectorProps } from "./DynamicClearanceVector";
export { EnsembleGhostAssembly, type EnsembleGhostAssemblyProps } from "./EnsembleGhostAssembly";
export { FeatureTimelineBar, type FeatureTimelineBarProps } from "./FeatureTimelineBar";
export {
  buildCoupledWalkingPhysiologyOptions,
  buildGaitAnimationBindings,
  convertOsimPoseToThree,
  rotationMatrix3ToQuaternion,
  type GaitBonePoseInput,
  type GaitMuscleStateInput,
  type GaitVisualFrame,
  type ThreeBoneTransform,
  type ThreeMuscleVisualState,
} from "./gait-animator";
export {
  disposeGeometryPrepWorker,
  extractCreaseEdgesAsync,
  hasActiveGeometryPrepWorker,
  registerBrowserGeometryPrepWorkerUrl,
  sliceSectionContoursAsync,
} from "./geometry-prep-runner";
export * from "./gltf-cache-guard";
export {
  buildCleanCreaseEdgeGeometry,
  createCurvatureInspectionMaterial,
  createZebraInspectionMaterial,
  synthesizeStudioSoftboxHdrTexture,
  type CadInspectionShaderMode,
} from "./HeroCadMaterials";
export * from "./hypergraph-types";
export { InstancedCadAssembly, type InstancedCadAssemblyProps } from "./InstancedCadAssembly";
export { JetPlumeRenderer, type JetPlumeRendererProps } from "./JetPlumeRenderer";
export {
  MateOverlay3D,
  collectMateConnectorsFromTopology,
  type CommitMatePayload,
  type MateOverlay3DProps,
} from "./MateOverlay3D";
export {
  buildArm6DofCadComponents,
  buildMujocoAnimationBindings,
  buildMujocoGhostSamples,
  buildSpaceKeepOutBarrierShells,
  convertMujocoPoseToThree,
  extractMujocoClearanceHistory,
  runLocalMujocoRollout,
  toMujocoVerification3DOverlay,
  type MujocoGhostCornerInput,
  type ThreeMujocoPose,
} from "./mujoco-animator";
export {
  disposeMujocoWorker,
  forkMujocoRolloutWithWrench,
  pokeArm6DofWrenchAsync,
  runMujocoRolloutAsync,
  trainMujocoPolicyAsync,
  verifyMujocoPolicyAsync,
  type MujocoArm6DofPolicySpec,
  type MujocoRolloutBundleResult,
  type MujocoWrenchForkOptions,
  type MujocoWrenchForkResult,
  type VerifyMujocoPolicyBundle,
} from "./mujoco-local-runner";
export type { MujocoWasmLoadStatus } from "./mujoco.worker";
export {
  oddTubeToReachabilitySegments,
  type OddReachabilityAdapterOptions,
  type OddReachabilityTubeStepLike,
} from "./odd-reachability-adapter";
export { extractCadComponents, parseCadAnnotationString, parseSourceCadVariables } from "./parse-cad-annotations";
export { ProbeTooltip, type ProbeData, type ProbeTooltipProps } from "./ProbeTooltip";
export { ReachabilityTubeOverlay, type ReachabilityTubeOverlayProps } from "./ReachabilityTubeOverlay";
export {
  RequirementVerdictCard,
  type RequirementVerdictCardProps,
  type RequirementVerdictPayload,
} from "./RequirementVerdictCard";
export {
  EMPTY_SCAD_FEATURE_OVERRIDES,
  applyScadOperationOverrides,
  countCadFeatureNodes,
  formatCadPartDisplayName,
  hasActiveScadOverrides,
  type CadFeatureKind,
  type CadFeatureNode,
  type ScadFeatureOverrides,
  type ScadModifierChar,
} from "./scad-feature-tree";
export {
  ScadParametricPanel,
  parseScadCustomizerBounds,
  type ScadExportFormat,
  type ScadParamItem,
  type ScadParametricPanelProps,
} from "./ScadParametricPanel";
export * from "./SharedScissor3DHost";
export { SimulatorTelemetryHud, type SimulatorTelemetryHudProps } from "./SimulatorTelemetryHud";
export {
  Sketch3DCanvas,
  SketchToolbarHUD,
  type Sketch3DCanvasProps,
  type SketchToolbarHUDProps,
} from "./SketchOverlay3D";
export {
  SubShape3DOverlay,
  SubShapeDimensionPill,
  type SubShape3DOverlayProps,
  type SubShapeDimensionPillProps,
} from "./SubShapeOverlay";
export {
  SurrogateLiveExplorer,
  reconstructSurrogate,
  type PodSurrogateDataPayload,
  type SurrogateLiveExplorerProps,
} from "./SurrogateLiveExplorer";
export {
  SurrogateTrainDialog,
  type SurrogateExportTargets,
  type SurrogateTrainConfig,
  type SurrogateTrainDialogProps,
  type SurrogateTrainingMetrics,
} from "./SurrogateTrainDialog";
export {
  SweepConfigDrawer,
  extractTemplateParameters,
  type ActiveSweepState,
  type ParametricVariableConfig,
  type SweepConfigDrawerProps,
  type SweepLaunchConfig,
  type SweepRunInfo,
  type SweepSamplingStrategy,
  type SweepSolverKind,
} from "./SweepConfigDrawer";
export {
  SysmlSpatialClashOverlay,
  computeSysmlSpatialClashesFromComponents,
  type SysmlCadComponentLike,
  type SysmlEnvelopeBreach,
  type SysmlPartClash,
  type SysmlSensorFovSpec,
  type SysmlSpatialClashItem,
  type SysmlSpatialClashOverlayProps,
  type SysmlSpatialClashReport,
} from "./SysmlSpatialClashOverlay";
export {
  drawBarArrayWidget,
  drawHorizonWidget,
  drawSegmentedBarWidget,
  drawSparklineWidget,
  formatRuntimeClock,
  paintTelemetryOverlayToCanvas,
  type CanvasHitRegion,
} from "./telemetry-canvas-painter";
export { computeCadSafeInsets, type CadSafeInsets, type ComputeCadSafeInsetsInput } from "./viewport-safe-area";
export {
  VtkRenderer,
  computeStreamlineArrowCount,
  createMetallicCaeMaterial,
  getColormapLutTexture,
  samplePolylinePose,
  sampleVtkCutLine,
  vtkBufferToAsciiXml,
  type MetallicCaeMaterialOptions,
  type MetallicCaeUniforms,
  type VtkProbePoint,
  type VtkRendererProps,
  type VtkShadingMode,
  type VtkSlicePlane,
} from "./VtkRenderer";
export { parseVtu, type VtuField, type VtuParseResult } from "./vtu-parser";
export {
  createProgressiveCadRenderer,
  createR3fProgressiveGlFactory,
  is3dWebGpuSupported,
  type ProgressiveCadRendererOptions,
  type ProgressiveCadRendererResult,
  type ProgressiveGlFactory,
  type ProgressiveRendererLike,
} from "./webgpu-3d-renderer";
export * from "./xr-session";
export * from "./zonotope-3d-geometry";
export * from "./zonotope-workbench-state";
export { ZonotopeCadOverlay, type ZonotopeCadOverlayProps } from "./ZonotopeCadOverlay";

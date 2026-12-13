// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Public API re-exports.
 */

// Types
export type {
  AnalyticalMassProperties,
  Assembly,
  AssemblyGraph,
  AssemblyGraphNode,
  AssemblyJointDefinition,
  AssemblyJointKind,
  BooleanSolid,
  BoundaryPatchTag,
  BoundaryPatchType,
  BoundarySurfaceSolid,
  BoxOptions,
  BoxSolid,
  BrepEdgeConvexity,
  BrepEdgeCurveKind,
  BrepEdgeDescriptor,
  BrepFaceDescriptor,
  BrepSubShapeTopology,
  BrepSurfaceKind,
  BrepVertexDescriptor,
  ChamferSolid,
  CircularPatternSolid,
  CylinderOptions,
  CylinderSolid,
  DeleteFacesSolid,
  DraftSolid,
  ExtrusionOptions,
  ExtrusionSolid,
  FilletSolid,
  HoleKind,
  HoleSolid,
  LinearPatternSolid,
  LoftSection,
  LoftSolid,
  Mat4,
  MirrorSolid,
  OffsetFaceSolid,
  ParamMeta,
  ParamOptions,
  PartEntry,
  PolyhedronOptions,
  PolyhedronSolid,
  RevolveSolid,
  SheetMetalBaseSolid,
  SheetMetalFlangeSolid,
  ShellSolid,
  Solid,
  SolidSourceMetadata,
  SphereOptions,
  SphereSolid,
  SubsystemDefinition,
  SweepSolid,
  TaggedPatchSolid,
  ThickenSolid,
  TorusOptions,
  TorusSolid,
  TransformOffsetRange,
  TransformSolid,
  Vec3,
} from "./types.js";

export { SolidKind } from "./types.js";

// Primitives
export {
  boundarySurface,
  box,
  chamfer,
  circularPattern,
  cylinder,
  deleteFaces,
  draft,
  fillet,
  hole,
  linearExtrude,
  linearPattern,
  loft,
  mirrorSolid,
  offsetFace,
  polyhedron,
  resetNameCounter,
  revolve,
  sheetMetalBase,
  sheetMetalFlange,
  shell,
  sphere,
  sweep,
  tagPatch,
  thicken,
  torus,
} from "./primitives.js";

// Analytical mass & Modelica inertia sync
export {
  computeMeshMassProperties,
  computeSolidMassProperties,
  formatModelicaMultiBodyInertia,
} from "./mass-properties.js";

// Sub-shape topology & direct STEP editing
export {
  classifySketchEntityDof,
  createDatumPlane,
  createFacePlane,
  createSlotEntities,
  extractClosedProfiles2D,
  mirrorSketchEntities,
  patternSketchEntities,
  projectEdgeToSketch,
  projectFaceBoundaryToSketch,
  projectPointToSketchPlane,
  sketchPointTo3D,
  solveSketch2D,
  type EntityDofStatus,
  type Sketch2DDocument,
  type SketchConstraint2D,
  type SketchDatumName,
  type SketchEntity2D,
  type SketchPlaneFrame,
  type SketchPoint2D,
  type SketchProfileLoop2D,
  type SketchSolveResult,
  type SketchSolveStatus,
  type SolveSketchOptions,
} from "./sketch-solver.js";
export {
  applyDirectStepEdit,
  applyDirectStepEditWithOcct,
  generateParametricMsxOverlay,
  type DirectStepEditKind,
  type DirectStepEditRequest,
  type DirectStepEditResult,
  type ParametricMsxOverlayResult,
} from "./step-direct-edit.js";
export {
  expandTangentEdgeChain,
  extractSubShapeTopologyFromMesh,
  selectBrepEdges,
  selectBrepFaces,
  type BrepEdgePredicate,
  type BrepFacePredicate,
  type TopologyMeshInput,
} from "./subshape-topology.js";

// Transforms
export {
  IDENTITY,
  mat4Multiply,
  mergeSourceMetadata,
  mirror,
  mirrorMatrix,
  rotate,
  rotationMatrix,
  scale,
  scaleMatrix,
  translate,
  translationMatrix,
} from "./transforms.js";

// Booleans
export { intersect, subtract, union } from "./booleans.js";

// 3D BSP CSG Clipping & Mesh Metrics
export {
  CsgBspNode,
  computeMeshSurfaceArea,
  computeMeshVolume,
  computeMeshVolumeAndArea,
  createPolygon,
  csgIntersect,
  csgSubtract,
  csgUnion,
  planeFromPoints,
  type CsgPlane,
  type CsgPolygon,
  type CsgVertex,
} from "./csg-bsp.js";

// Assembly
export { assembly, buildAssemblyGraph, part } from "./assembly.js";

// STEP compiler
export {
  compileAssemblyToAp242Step,
  compileAssemblyToStep,
  compileToStep,
  type StepCompileOptions,
  type StepFeatureAnchor,
  type StepPmiDatumSpec,
  type StepPmiSpec,
  type StepPmiToleranceSpec,
  type StepToleranceEntityType,
} from "./step-compiler.js";

// OpenUSD & USDZ compiler
export {
  compileAssemblyToUsd,
  compileAssemblyToUsdz,
  compileToUsd,
  compileToUsdz,
  computeCrc32,
  createUsdzArchive,
  formatUsdGeomMesh,
  formatUsdMatrix4d,
  sanitizeUsdIdentifier,
  type UsdExportOptions,
} from "./usd-compiler.js";

// CSG OpenCascade Worker & Async Background Evaluator
export { evaluateSolidAsync, terminateCadWorker } from "./cad-worker-runner.js";
export { CSGWorker, type CSGExecutionGraph, type CSGNode } from "./worker.js";

// Manifold CSG Worker
export { ManifoldWorker, type ManifoldSurfaceMesh } from "./manifold-worker.js";

// Headless Multi-View Orthographic SVG Renderer & Mesh Quality Analyzer
export {
  analyzeMeshQuality,
  exportMeshToAsciiStl,
  renderMeshOrthographicSvg,
  type MeshQualityMetrics,
  type OrthographicRenderOptions,
  type OrthographicRenderResult,
  type OrthographicViewName,
} from "./orthographic-render.js";

// Parameter Inversion & ROM Load Pipeline
export {
  ParameterInversionEngine,
  invertAffineExpression,
  type AffineInversionResult,
  type InversionResult as CadInversionResult,
  type CertifiedInversionResult,
  type ParameterConstraintRule,
  type ParameterInversionUpdate,
  type SafeRegionGuard,
} from "./parameter-inversion.js";
export { RomLoadPipeline, type FeaBoundaryCondition, type TransientPeakLoad } from "./rom_load_pipeline.js";

// Spatial Clearance & Verification
export {
  computeAABBClosestPoints,
  computeAABBDistance,
  computeProjectedFrontalArea,
  computeSolidAABB,
  evaluateAssemblyClearance,
  resolveClearanceRule,
  transformAABB,
  unionAABB,
  verifyAssemblyClearance,
  type AABB,
  type ClearanceConstraint,
  type SpatialClearanceReport,
  type SpatialClearanceViolation,
} from "./clearance.js";

// Reachability-Certified Dynamic Clearance
export {
  DynamicClearanceVerifier,
  type DynamicClearanceOptions,
  type DynamicClearanceReport,
  type DynamicClearanceViolation,
  type DynamicDeformationBinding,
  type DynamicTransformBinding,
  type IntervalBox,
  type TrajectoryStepEnclosure,
} from "./dynamic-clearance.js";

// Dynamic GD&T and Operational Tolerance Stack-Up
export {
  ToleranceStackVerifier,
  type DimensionTolerance,
  type OperationalEnvironment,
  type ToleranceContributor,
  type ToleranceStackOptions,
  type ToleranceStackResult,
} from "./tolerance-stack.js";

// Kinematics & Spatial Orientation Solvers
export {
  QUAT_IDENTITY,
  composeTransformMatrix,
  evaluateForwardKinematics,
  getUnitScaleFactor,
  hermiteInterpolate,
  quaternionFromAxisAngle,
  quaternionFromDirections,
  quaternionFromEuler,
  quaternionFromMatrix3x3,
  quaternionMultiply,
  quaternionSlerp,
  quaternionToEuler,
  rotateVectorByQuaternion,
  solveSliderCrankKinematics,
  solveSwashplatePumpKinematics,
  type ForwardKinematicsOutput,
  type Quat,
  type SliderCrankState,
  type SwashplatePistonState,
  type SwashplatePumpSolution,
} from "./kinematics.js";

// Unified 3D CAD Animation Controller
export {
  AnimationController,
  type AnimationBinding,
  type AnimationMode,
  type AnimationState,
  type CadDynamicBinding,
  type CadDynamicProperty,
  type ComponentDefaultTransform,
  type ComponentTransform,
  type DynamicAttachmentRule,
  type StateListener,
} from "./animation-controller.js";

// Headless Field-Simulator Telemetry HUD & Operation Log Schema
export {
  resolveActiveMissionPhase,
  sampleTelemetryFrame,
  type MissionPhaseBand,
  type OperationLogEvent,
  type SampledBarArrayWidget,
  type SampledHorizonWidget,
  type SampledSegmentedBarWidget,
  type SampledSparklineWidget,
  type SampledTelemetryFrame,
  type SampledTelemetryWidget,
  type SimulatorHudSpec,
  type StatusBadgeRule,
  type TelemetryChannelProvider,
  type TelemetryWidgetSpec,
} from "./telemetry-hud.js";

// CAD Annotation Serialization, Parsing & Modelica Patching
export {
  parseCadBindings,
  patchModelicaAssemblyJoint,
  patchModelicaCadAnnotation,
  patchModelicaCadPortAnnotation,
  patchModelicaMultiBodyTransform,
  serializeCadAnnotation,
  serializeCadBinding,
  type AssemblyJointSpec,
  type CadAnnotationConfig,
  type DynamicBindingConfig,
  type ModelicaMultiBodyTransformEdit,
  type ModelicaTransformPatchResult,
  type MultiBodyJointType,
} from "./binding-writer.js";

// Large-Assembly Performance & Instancing
export {
  AssemblyClusteringEngine,
  InstanceBatchBuffer,
  composeTransformMatrixDirect,
  type ClusteringOptions,
  type ClusteringResult,
  type InstanceCluster,
  type InstancedPartDescriptor,
} from "./instancing.js";

// Hierarchical Spatial Partitioning & Frustum Culling (BVH)
export { AssemblyBVH, type BVHItem, type BVHNode, type FrustumPlane, type RaycastHit } from "./bvh.js";

// Dynamic Level of Detail (LoD)
export {
  LoDTier,
  computeProjectedScreenDiameter,
  decimateMeshForLoD,
  generateBoxProxyMesh,
  selectLoDTier,
  type CameraViewportConfig,
  type DecimatedMeshResult,
  type LoDThresholds,
} from "./lod.js";

// 3D Verification Overlay Protocol & Adapters
export {
  spatialOracleToVerification3DOverlay,
  toVerification3DOverlay,
  type BarrierCertificateShellSpec,
  type CounterexampleWitnessState,
  type DynamicClearanceVectorEntry,
  type ReachabilityTubeSegment,
  type SpatialOracleIntegrityReport,
  type SpatialPinDiagnostic,
  type Verification3DOverlayPayload,
} from "./verification-overlay.js";

// Hero-grade Studio PBR, Softbox IBL & Stencil Sectioning Shaders
export {
  ALLOY_MATERIAL_PRESETS,
  SECTION_CAP_FRAGMENT_SHADER,
  SECTION_CAP_VERTEX_SHADER,
  STUDIO_GRID_FRAGMENT_SHADER,
  STUDIO_GRID_VERTEX_SHADER,
  STUDIO_SOFTBOX_LOBES,
  classifyAlloyPreset,
  evaluateStudioDomeColor,
  sliceSectionContoursAtPlane,
  synthesizeBrushedAlloyTextures,
  synthesizeMechanicalDetailTextures,
  type AlloyMaterialSpec,
  type AlloyPresetKey,
  type MechanicalDetailTextureBuffers,
  type StudioPbrTextureBuffers,
  type StudioSoftboxLobeSpec,
} from "./studio-pbr.js";

// ASME Y14.5 GD&T 3D Feature Control Frame & STEP AP242 PMI Extraction
export {
  GDT_CHAR_SYMBOLS,
  buildWorkpieceGdtOverlay,
  extractQifGdtOverlay,
  extractStepGdtOverlay,
  formatFeatureControlFrameText,
  formatMaterialModifierGlyph,
  type GdtCallout3D,
  type GdtCharacteristicType,
  type GdtDatumFeature3D,
  type GdtDatumRef,
  type GdtMaterialModifier,
  type GdtOverlayPayload,
  type WorkpieceFeatureOverlayInput,
} from "./gdt-overlay.js";

// Self-Contained STEP Provenance, Cross-File Directives & Modelica Telemetry
export * from "./geometry-kernels.js";
export { quatFromYaw, type Quat4 } from "./math/transform.js";
export * from "./sdf-marching-cubes.js";
export {
  basenamePosix,
  dirnamePosix,
  extractModelicaTelemetryParams,
  joinPosix,
  normalizePosixPath,
  parseQifSourceDirectives,
  parseScadSourceDirectives,
  parseScadSpoolDirectives,
  parseStepProvenanceMeta,
  relativePosix,
  resolveStepPairingFromFileMap,
  serializeStepProvenanceMeta,
  stemPosix,
  type ModelicaTelemetryParams,
  type QifSourceDirectives,
  type ResolvedStepPairing,
  type ScadSourceDirectives,
  type SpoolId,
  type SpoolKinematicsSpec,
  type StepProvenanceMeta,
} from "./step-provenance.js";
export {
  buildRobotAnimationBindings,
  extractObjMtllibNames,
  parseColladaMesh,
  parseObjMesh,
  parseObjMeshGroups,
  parseStlMesh,
  type LoadedMeshBuffers,
  type ObjMeshGroup,
  type RobotSceneInput,
} from "./urdf-scene-builder.js";

// SimReady OpenUSD & Pure-TS PNG Rasterizer
export * from "./png-rasterizer.js";

// IFC (ISO 16739) 3D Geometry Compiler & 2D Floorplan Slicer
export * from "./assembly-mates.js";
export {
  extractStepBrepFeatures,
  toManufacturingAssemblySpec,
  type BrepFeatureKind,
  type BrepPartRecognition,
  type BrepRecognitionOptions,
  type BrepRecognitionResult,
  type BrepRecognizedFeature,
  type BrepSurfaceCounts,
  type ManufacturingAssemblySpecLike,
  type ManufacturingFeatureSpecLike,
  type ManufacturingJoinConstraintLike,
  type ManufacturingPartSpecLike,
} from "./brep-feature-recognizer.js";
export * from "./cad-importers.js";
export * from "./drawing-2d.js";
export {
  SIMREADY_FACTORY_ASSETS,
  computeRobot6DofPose,
  exportRichFactoryUsda,
  generateSimReadyUsdPrototype,
  type RichFactoryRobotCycle,
  type RichFactoryStationPlacement,
  type RichFactoryUsdInput,
  type Robot6DofPose,
  type SimReadyAssetDescriptor,
  type SimReadyAssetKind,
  type SimReadyPartGeometry,
  type SimReadySubComponent,
  type SimReadySubComponentRole,
} from "./factory-simready-assets.js";
export {
  exportTimeSampledFactoryUsda,
  type FactoryUsdAnimationInput,
  type UsdInstancedBatch,
  type UsdTimeSampledTransform,
  type UsdTransformSample,
} from "./factory-usd-animator.js";
export * from "./historical-acoustics.js";
export {
  evaluateBSplineBasis,
  evaluateNurbsSurfacePoint,
  tessellateIfcAdvancedBrep,
  type AdvancedBrepMeshBuffers,
  type AdvancedBrepTessellationOptions,
  type NurbsSurfaceData,
} from "./ifc-advanced-brep.js";
export {
  extractMaterialLayerStack,
  resolveLinearPlacementMatrix,
  sampleIfcAlignment3D,
  tessellateSectionedSolidHorizontal,
  type AlignmentStation,
  type MaterialLayerEntry,
} from "./ifc-alignments.js";
export {
  compileIfcProductToMesh,
  compileIfcToMeshes,
  evaluateIfcProfile,
  resolvePlacementMatrix,
  type CompileIfcOptions,
  type IfcAabbLike,
  type IfcEntityRecordLike,
  type IfcEvaluatedProfile,
  type IfcIndexLike,
  type IfcMeshLike,
  type IfcParamValueLike,
  type IfcSpatialNodeLike,
  type IfcUnitScaleLike,
} from "./ifc-compiler.js";
export {
  sliceAllIfcFloorplans,
  sliceIfcFloorplan,
  type IfcFloorplanSegmentLike,
  type IfcFloorplanSliceLike,
  type IfcFloorplanSpaceLike,
} from "./ifc-floorplan.js";
export {
  HeightfieldMillingEngine,
  inferStockFromSegments,
  parseMachiningSource,
  simulateMachiningTelemetry,
  type HeightfieldMillingOptions,
  type MachiningFormat,
  type MachiningProgram,
  type MachiningSegment,
  type MachiningSegmentKind,
  type MachiningStock,
  type MachiningTelemetryOptions,
  type MachiningTelemetryPoint,
  type MachiningTool,
  type MachiningToolType,
  type MillingFrameState,
} from "./milling-simulator.js";
export {
  SdfMillingEngine,
  type FiveAxisSegment,
  type SdfMillingMeshResult,
  type SdfMillingOptions,
} from "./sdf-milling-engine.js";
export * from "./sheet-metal.js";
export * from "./surfacing.js";
export * from "./topological-naming.js";
export {
  UMP_MATERIAL_PRESETS,
  detectRapidStockCollisions,
  evaluateUmpFromMachiningProgram,
  exportHeightfieldToMesh,
  type AstmE3012UmpResult,
  type HeightfieldMeshExport,
  type UmpCollisionWitness,
  type UmpCostAndGridConfig,
  type UmpMaterialId,
  type UmpMaterialPreset,
  type UmpOperationSummary,
} from "./ump-astm-e3012.js";
export * from "./usd-simready.js";

// Differentiable & Interval AssemblyScript SDF Kernel
export {
  BidirectionalCadSession,
  type AddFeature3DAction,
  type Drag3DOptions,
  type Drag3DSyncResult,
  type SurfacePickResult,
} from "./kernel/bidirectional-sync.js";
export { CadCommandBus, type CadCommand, type CadCommandResult } from "./kernel/cad-command-bus.js";
export {
  compileCadIrToTape,
  evalCadCompare,
  evalCadNumericExpr,
  parseCadScript,
  type CadCompareOp,
  type CadExpr,
  type CadFeatureDecl,
  type CadFeatureNode,
  type CadFnDecl,
  type CadParamDecl,
  type CadProgramIR,
  type CadSketchConstraintDecl,
  type CadSketchDecl,
  type CadSketchPointDecl,
  type CadTransform,
  type CompiledCadTape,
  type ProvenanceRecord,
  type SourceSpan,
} from "./kernel/cad-ir.js";
export {
  classifyCadIrTrack,
  exportCadSessionToStep,
  exportCadSessionToStl,
  lowerCadIrToAnalyticSolid,
  type CadGeometryTrack,
  type CadStepExportResult,
  type CadStlExportResult,
  type CadTrackClassification,
} from "./kernel/cad-step-bridge.js";
export {
  IncrementalCadGraph,
  type DagSurfaceDragResult,
  type FeatureDagEvalResult,
  type FeatureDagStats,
  type FeatureEvalContext,
} from "./kernel/feature-dag.js";
export {
  solveAssemblyMatesWasm,
  solveSketchWasm,
  type GcsSolveStatus,
  type WasmAssemblyBody,
  type WasmAssemblyMate,
  type WasmAssemblyMatesResult,
  type WasmAssemblyMatesSpec,
  type WasmBodyPose,
  type WasmLineRef,
  type WasmSketchCircle,
  type WasmSketchConstraint,
  type WasmSketchLine,
  type WasmSketchPoint,
  type WasmSketchSolveOptions,
  type WasmSketchSolveResult,
  type WasmSketchSpec,
} from "./kernel/gcs-wasm.js";
export {
  SdfTapeBuilder,
  createSdfKernel,
  isSdfNodeId,
  type DualContourMeshResult,
  type DualContourStats,
  type IntervalBoxClassification,
  type Point3Tuple,
  type SdfGradResult,
  type SdfIntervalResult,
  type SdfNodeId,
  type SdfVal,
  type SdfVec3,
  type SdfWasmExports,
  type SurfaceDragOptions,
  type SurfaceDragResult,
} from "./kernel/sdf-tape.js";
export {
  optimizeCadShape,
  type KeepoutClearanceConstraint,
  type ShapeOptimizationResult,
  type ShapeOptimizationSpec,
  type SurfaceTargetConstraint,
} from "./kernel/shape-optimizer.js";
export { CadViewportBridge, type CadViewportMessage, type CadViewportResponse } from "./kernel/viewport-bridge.js";
export {
  compileSdfTapeToWgsl,
  packSdfParamsBuffer,
  type WgslCodegenOptions,
  type WgslShaderBundle,
} from "./kernel/wgsl-codegen.js";

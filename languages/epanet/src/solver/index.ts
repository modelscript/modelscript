// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  solveHydraulics,
  solveHydraulicsFromArena,
  type EpanetHydraulicResult,
  type EpanetPddOptions,
  type EpanetSolverOptions,
} from "./todini-ggm.js";

export {
  solveExtendedPeriod,
  type EpanetEpsOptions,
  type EpanetEpsResult,
  type EpanetEpsStep,
} from "./extended-period-solver.js";

export { solvePddHydraulics, type EpanetPddResult } from "./pdd-solver.js";

export {
  classifyPumpQuadrant,
  evaluateSuterCurves,
  solveWaterHammerMoc,
  type FourQuadrantPumpConfig,
  type PumpQuadrant,
  type PumpSpecificSpeedType,
  type TransientEventType,
  type WaterHammerEvent,
  type WaterHammerOptions,
  type WaterHammerPipeParams,
  type WaterHammerResult,
  type WaterHammerTimeStep,
} from "./water-hammer-moc.js";

export {
  performAwwaM36WaterAudit,
  type AwwaM36AuditInput,
  type AwwaM36AuditResult,
  type WaterLossBand,
} from "./water-loss-audit.js";

export {
  DEFAULT_TOU_TARIFF,
  solveOptimalPumpScheduling,
  type OptimalPumpSchedulingOptions,
  type OptimalPumpSchedulingResult,
  type PumpHourlyDispatch,
  type PumpingTariffProfile,
  type TankHourlyTrajectory,
} from "./optimal-pump-scheduling.js";

export {
  solveWaterQuality,
  type NodeQualityProfile,
  type WaterQualityOptions,
  type WaterQualityParameter,
  type WaterQualityResult,
} from "./water-quality-solver.js";

export {
  extractEpanetScreeningModel,
  type EpanetScreeningModel,
  type EpanetScreeningNode,
  type EpanetScreeningPipe,
} from "./screening-bridge.js";

export {
  solveFireFlowAnalysis,
  type FireFlowAnalysisResult,
  type FireFlowOptions,
  type HydrantFireFlowResult,
} from "./fire-flow.js";

export {
  analyzeIsolationCriticality,
  type CriticalityAnalysisResult,
  type NetworkSegment,
  type SegmentOutageImpact,
} from "./criticality.js";

export {
  solveNetworkWaterHammerMoc,
  type NetworkWaterHammerOptions,
  type NetworkWaterHammerResult,
} from "./network-moc.js";

export {
  parseMsxDeck,
  solveMsxWaterQuality,
  type MsxModelSpec,
  type MsxSimulationOptions,
  type MsxSimulationResult,
  type MsxSpeciesDef,
} from "./msx-solver.js";

export {
  EPANET_OUT_MAGIC,
  EPANET_OUT_PROLOG_CODEC,
  EPANET_OUT_VERSION,
  formatEpanetRpt,
  readEpanetOutBinary,
  writeEpanetOutBinary,
  type EpanetOutReadResult,
} from "./epanet-out-codec.js";

export {
  planUnidirectionalFlushing,
  type FlushingOptions,
  type FlushingPlanResult,
  type FlushingStepResult,
} from "./flushing.js";

export { skeletonizeNetwork, type SkeletonizationOptions, type SkeletonizationResult } from "./skeletonizer.js";

export {
  calibrateNetwork,
  type CalibrationObservation,
  type CalibrationOptions,
  type CalibrationResult,
} from "./calibrator.js";

export {
  runScadaDigitalTwinStep,
  type ScadaAnomalyAlert,
  type ScadaDigitalTwinResult,
  type ScadaTelemetryPoint,
} from "./scada-twin.js";

export { WasmSparseLdltSession } from "./wasm-ldlt-bridge.js";

export {
  verifyPressureBoundsInterval,
  type FormalPressureBoundsOptions,
  type FormalPressureBoundsResult,
  type JunctionFormalBound,
} from "./formal-bounds.js";

export { EpanetLinkProperty, EpanetNodeProperty, EpanetProject, MsxProject } from "./toolkit-api.js";

export {
  CountType,
  DemandModel,
  FlowUnits,
  LinkProperty,
  LinkType,
  NodeProperty,
  NodeType,
  Option,
  Project,
  PumpType,
  QualType,
  TimeParameter,
  Workspace,
} from "./epanet-js-compat.js";

export {
  DEFAULT_PIPE_CATALOG,
  designNetworkPipes,
  type DarwinDesignerOptions,
  type DarwinDesignerResult,
  type PipeDiameterOption,
} from "./darwin-designer.js";

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/reservoir — Shared Subsurface Reservoir Engineering Types.
 */

export type ShapeFactorFormulation = "kazemi" | "gilman-kazemi" | "coats";

export interface DfnFracture {
  id: string;
  /** Center coordinates inside reservoir domain (ft or m). */
  x: number;
  y: number;
  z: number;
  /** Fracture strike azimuth in degrees clockwise from North (0..360). */
  strikeDeg: number;
  /** Dip angle from horizontal in degrees (0..90). */
  dipDeg: number;
  /** Fracture length and height (ft or m). */
  length: number;
  height: number;
  /** Hydraulic aperture (mm). */
  apertureMm: number;
  /** Optional explicit intrinsic permeability override (mD). */
  permeabilityMd?: number | undefined;
}

export interface DfnGridSpec {
  nx: number;
  ny: number;
  nz: number;
  dx: number;
  dy: number;
  dz: number;
  units?: "FIELD" | "METRIC" | undefined;
  formulation?: ShapeFactorFormulation | undefined;
  matrixPermMd?: number | undefined;
}

export interface UpscaledCellProperties {
  i: number;
  j: number;
  k: number;
  fractureCount: number;
  fracturePoro: number;
  permFxMd: number;
  permFyMd: number;
  permFzMd: number;
  sigma: number;
  spacingX: number;
  spacingY: number;
  spacingZ: number;
}

export interface UpscaledDualPorosityGrid {
  nx: number;
  ny: number;
  nz: number;
  formulation: ShapeFactorFormulation;
  avgFracturePoro: number;
  avgPermFxMd: number;
  avgPermFyMd: number;
  avgPermFzMd: number;
  avgSigma: number;
  dominantStrikeDeg: number;
  cells: UpscaledCellProperties[];
  eclipseSnippet: string;
  cmgSnippet: string;
}

export interface PvtComponentInput {
  name: string;
  moleFraction: number;
  mw: number;
  pcBar: number;
  tcK: number;
  acentric: number;
  volumeShift?: number | undefined;
}

export interface PvtLabSample {
  pressureBar: number;
  temperatureK: number;
  experiment: "CCE" | "DLE" | "SWELL";
  measuredRelativeVolume?: number | undefined;
  measuredBo?: number | undefined;
  measuredGor?: number | undefined;
  measuredZFactor?: number | undefined;
}

export interface EosTuneResult {
  eos: "PR";
  iterations: number;
  initialRmse: number;
  finalRmse: number;
  tunedComponents: PvtComponentInput[];
  binaryInteractionMatrix: number[][];
  predictedSamples: Array<{
    pressureBar: number;
    predictedZ: number;
    predictedBo: number;
    measuredBo?: number | undefined;
  }>;
  eclipseCompositionalSnippet: string;
  cmgGemSnippet: string;
}

export interface ScalMeasurementPoint {
  saturation: number;
  krWaterOrGas: number;
  krOil: number;
  pcBar?: number | undefined;
}

export interface ScalCurveFit {
  domain: "matrix" | "fracture";
  system: "oil-water" | "gas-oil";
  model: "corey" | "let";
  swir: number;
  sor: number;
  nw: number;
  no: number;
  krwEnd: number;
  kroEnd: number;
  pcEntryBar: number;
  rmse: number;
  monotonic: boolean;
  table: Array<{ saturation: number; krPhase: number; krOil: number; pc: number }>;
  eclipseSwofSnippet: string;
}

export interface HistoryObservation {
  timeDays: number;
  wellName?: string | undefined;
  oilRate?: number | undefined;
  waterRate?: number | undefined;
  gasRate?: number | undefined;
  waterCut?: number | undefined;
  gor?: number | undefined;
  bhp?: number | undefined;
}

export interface HistoryMatchParamSpec {
  name: string;
  target: "poro" | "permX" | "permY" | "permZ" | "sigma" | "aquiferStrength" | "wellIndex";
  priorMean: number;
  priorStd: number;
  min: number;
  max: number;
}

export interface HistoryMatchResult {
  iterations: number;
  ensembleSize: number;
  initialRmse: number;
  finalRmse: number;
  improvementPct: number;
  calibratedParams: Record<string, number>;
  posteriorStd: Record<string, number>;
  matchedTrajectory: Array<{
    timeDays: number;
    simOilRate: number;
    obsOilRate?: number | undefined;
    simWaterCut: number;
    obsWaterCut?: number | undefined;
    simBhp: number;
    obsBhp?: number | undefined;
  }>;
}

export interface UncertaintyParamSpec {
  name: string;
  target: "poro" | "permX" | "permY" | "permZ" | "initialPressure" | "wellIndex";
  distribution: "UNIFORM" | "NORMAL" | "LOGNORMAL" | "TRIANGULAR";
  min: number;
  max: number;
  mean?: number | undefined;
  stdDev?: number | undefined;
  mode?: number | undefined;
}

export interface ProbabilisticStepPoint {
  timeDays: number;
  p10OilRate: number;
  p50OilRate: number;
  p90OilRate: number;
  p10CumOil: number;
  p50CumOil: number;
  p90CumOil: number;
  p50WaterCut: number;
  p50Pressure: number;
}

export interface TornadoSensitivityEntry {
  parameter: string;
  lowOutcomeOil: number;
  baseOutcomeOil: number;
  highOutcomeOil: number;
  swingOil: number;
  rankCorrelation: number;
}

export interface ReservoirUqAnalysisResult {
  samples: number;
  seed: number;
  days: number;
  p10CumOil: number;
  p50CumOil: number;
  p90CumOil: number;
  p10Recovery: number;
  p50Recovery: number;
  p90Recovery: number;
  profile: ProbabilisticStepPoint[];
  tornado: TornadoSensitivityEntry[];
}

export interface ProductionObservationPoint {
  timeDays: number;
  wellName: string;
  oilRate: number;
  waterRate: number;
  gasRate: number;
  bhp: number;
  injectionRate?: number | undefined;
  tubingHeadPressure?: number | undefined;
}

export interface SurveillanceAlert {
  severity: "info" | "warning" | "critical";
  kind: "fracture-water-breakthrough" | "gas-cusping" | "hall-plugging" | "pressure-divergence";
  wellName: string;
  timeDays: number;
  metricValue: number;
  message: string;
}

export interface SurveillanceReport {
  wellCount: number;
  chanDiagnostics: Array<{
    wellName: string;
    latestWor: number;
    worDerivativeSlope: number;
    flowRegime: "matrix-coning" | "fracture-channeling" | "normal-depletion";
  }>;
  hallDiagnostics: Array<{
    wellName: string;
    hallSlope: number;
    injectivityTrend: "improving" | "stable" | "plugging";
  }>;
  alerts: SurveillanceAlert[];
}

export interface WorkoverCandidate {
  id: string;
  wellName: string;
  kind: "water-shutoff" | "gas-shutoff" | "acidizing" | "reperforation";
  targetLayers?: number[] | undefined;
  skinAfter?: number | undefined;
  capexUsd: number;
}

export interface WorkoverEvaluation {
  candidateId: string;
  wellName: string;
  kind: WorkoverCandidate["kind"];
  incrementalOilBbl: number;
  waterCutDelta: number;
  npvUsd: number;
  paybackDays: number;
  recommended: boolean;
}

export interface EorStrategyResult {
  strategy: "waterflood" | "miscible-co2" | "wag" | "thermal-steam";
  wagRatio?: number | undefined;
  cumulativeOilBbl: number;
  recoveryFactor: number;
  sweepEfficiency: number;
  fractureBypassRatio: number;
  capexUsd: number;
  npvUsd: number;
  rank: number;
}

export interface WellTrajectorySpec {
  name: string;
  kind: "vertical" | "deviated" | "horizontal";
  heelI: number;
  heelJ: number;
  heelK: number;
  toeI: number;
  toeJ: number;
  toeK: number;
  azimuthDeg: number;
  lateralLengthFt: number;
  drillingCostUsd: number;
}

export interface InfillPlacementResult {
  wellName: string;
  kind: WellTrajectorySpec["kind"];
  azimuthDeg: number;
  fractureIntersectionAngleDeg: number;
  completedCells: number;
  incrementalOilBbl: number;
  npvUsd: number;
  comdatSnippet: string;
  rank: number;
}

export interface ArtificialLiftInputWell {
  wellName: string;
  reservoirPressurePsi: number;
  productivityIndexBpdPsi: number;
  targetLiquidRateBpd: number;
  waterCut: number;
  gorScfStb: number;
  tvdFt: number;
  whpPsi: number;
  tubingIdIn: number;
}

export interface ArtificialLiftDesign {
  wellName: string;
  naturalFlowPossible: boolean;
  liftOnsetYear: number | null;
  recommendedMethod: "natural-flow" | "esp" | "gas-lift";
  espDesign?: {
    totalDynamicHeadFt: number;
    stages: number;
    hydraulicKw: number;
    shaftKw: number;
    pumpIntakePressurePsi: number;
  };
  gasLiftDesign?: {
    optimalGlrScfStb: number;
    injectionGasMscfd: number;
    valveDepthFt: number;
    flowingBhpPsi: number;
  };
  vfpprodSnippet: string;
}

export interface NetworkBottleneckReport {
  converged: boolean;
  maxNodalResidual: number;
  totalOilRateBpd: number;
  bottleneckConnections: Array<{
    name: string;
    fromNode: string;
    toNode: string;
    pressureDropPsi: number;
    flowRateBpd: number;
    utilizationRatio: number;
  }>;
  upliftPotentialBpd: number;
}

export interface EconomicsAssumptions {
  oilPriceUsdPerBbl: number;
  gasPriceUsdPerMscf?: number | undefined;
  fixedOpexUsdPerYear: number;
  variableWaterOpexUsdPerBbl?: number | undefined;
  capexUsd: number;
  royaltyFraction?: number | undefined;
  taxRate?: number | undefined;
  discountRate?: number | undefined;
  economicLimitBpd?: number | undefined;
}

export interface EconomicsSummary {
  npvUsd: number;
  irr: number;
  breakevenOilPriceUsd: number;
  economicLimitDay: number;
  recoverableOilBbl: number;
  totalRevenueUsd: number;
  totalOpexUsd: number;
  capexUsd: number;
  cashflows: Array<{
    year: number;
    oilProducedBbl: number;
    grossRevenueUsd: number;
    opexUsd: number;
    capexUsd: number;
    netCashflowUsd: number;
    discountedCashflowUsd: number;
  }>;
}

export interface ProbabilisticEconomicsReport {
  p10: EconomicsSummary;
  p50: EconomicsSummary;
  p90: EconomicsSummary;
}

export interface SpePrmsReservesReport {
  fieldTitle: string;
  standard: "SPE-PRMS" | "SEC";
  auditTimestamp: string;
  stoiipBbl: number;
  proved1PBbl: number;
  probable2PIncrementalBbl: number;
  provedPlusProbable2PBbl: number;
  possible3PIncrementalBbl: number;
  provedProbablePossible3PBbl: number;
  provedNpvUsd: number;
  twoPNpvUsd: number;
  threePNpvUsd: number;
  provenance: {
    modelHashSha256: string;
    seed: number;
    historyMatchRmse: number;
    ed25519SignatureHex: string;
    publicKeyPem: string;
  };
  markdownSummary: string;
}

export interface FdpDocument {
  title: string;
  generatedAt: string;
  markdown: string;
  html: string;
  recommendedCapexUsd: number;
  expectedTwoPNpvUsd: number;
}

export interface RmpActivityItem {
  quarter: "Q1" | "Q2" | "Q3" | "Q4";
  activity: "PLT" | "PTA-Buildup" | "PVT-Sampling" | "Tracers" | "BHP-Gauge-Survey";
  targetWells: string[];
  driverParameter: string;
  priorityScore: number;
  estimatedCostUsd: number;
  rationale: string;
}

export interface RmpPlan {
  year: number;
  fieldTitle: string;
  totalBudgetUsd: number;
  activities: RmpActivityItem[];
  markdown: string;
}

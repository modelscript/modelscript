// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified Ensemble Simulation Types
 *
 * Shared schema across deterministic parameter sweeps, Monte Carlo uncertainty
 * quantification, and set-based formal verification (interval/affine/zonotope)
 * for compute runners, 2D shaded plots, and 3D multibody/CAD tube overlays.
 */

export type EnsembleMode = "deterministic" | "monte-carlo" | "reachability";

export type EnsembleSampler = "grid" | "lhs" | "sobol" | "random";

export type EnsembleDistribution = "uniform" | "normal" | "log-uniform" | "triangular";

export type EnsembleSetMethod = "interval" | "affine" | "zonotope";

export type EnsembleBackendKind = "webgpu" | "wasm" | "cpu";

export type EnsembleVerificationVerdict = "proven" | "violated" | "inconclusive";

export type EnsembleVerificationMethod =
  "zonotope-dae" | "cpz-hybrid" | "filippov-dae" | "interval-dae" | "falsification";

export interface EnsembleVerificationStatus {
  verdict: EnsembleVerificationVerdict;
  method: EnsembleVerificationMethod;
  certified: boolean;
  reason?: string | undefined;
}

export interface EnsembleParameterSpec {
  /** Model parameter or initial-state variable name. */
  name: string;
  /** Deterministic sweep start value. */
  start?: number | undefined;
  /** Deterministic sweep end value. */
  end?: number | undefined;
  /** Deterministic sweep step count (minimum 2 for range). */
  steps?: number | undefined;
  /** Monte Carlo prior distribution. */
  distribution?: EnsembleDistribution | undefined;
  /** Lower bound (MC uniform/triangular/log-uniform or 3-sigma floor). */
  min?: number | undefined;
  /** Upper bound (MC uniform/triangular/log-uniform or 3-sigma ceiling). */
  max?: number | undefined;
  /** Nominal / mean value. */
  nominal?: number | undefined;
  /** Standard deviation for normal MC distribution. */
  stddev?: number | undefined;
  /** Reachability set center value. */
  center?: number | undefined;
  /** Reachability set half-width radius (±Δ). */
  radius?: number | undefined;
}

export interface EnsembleRequirement {
  /** Monitored variable name. */
  variable: string;
  /** Constraint direction ("max" means variable <= limit; "min" means variable >= limit). */
  direction: "max" | "min";
  /** Threshold limit value. */
  limit: number;
  /** Optional display label (e.g. "Max Tip Speed"). */
  label?: string | undefined;
}

export interface TrackedFrame3DSpec {
  /** Unique identifier for this 3D tracked frame. */
  id: string;
  /** CAD / multibody component name in the 3D scene. */
  bodyName: string;
  /** Modelica / simulation state variable for X world coordinate. */
  xVar: string;
  /** Modelica / simulation state variable for Y world coordinate. */
  yVar: string;
  /** Modelica / simulation state variable for Z world coordinate. */
  zVar: string;
  /** Optional rotation variable names (e.g. Euler angles). */
  rotVars?: string[] | undefined;
}

export interface EnsembleConfig {
  mode: EnsembleMode;
  parameters: EnsembleParameterSpec[];
  sampler?: EnsembleSampler | undefined;
  numSamples?: number | undefined;
  seed?: number | undefined;
  setMethod?: EnsembleSetMethod | undefined;
  /** Prefer WebGPU batched execution when available (default: true). */
  preferGpu?: boolean | undefined;
  requirements?: EnsembleRequirement[] | undefined;
  trackedFrames3D?: TrackedFrame3DSpec[] | undefined;
}

export type ShadedBandSemantics = "envelope" | "quantile" | "guaranteed";

export interface ShadedBand {
  id: string;
  label: string;
  semantics: ShadedBandSemantics;
  lo: number[];
  hi: number[];
  opacity: number;
  strokeStyle?: "none" | "solid" | "dashed" | undefined;
  hatch?: boolean | undefined;
  color?: string | undefined;
}

export interface DensityGrid2D {
  width: number;
  height: number;
  yMin: number;
  yMax: number;
  /** Row-major [row * width + col] where row 0 is yMin and row (height-1) is yMax. */
  counts: Uint32Array | number[];
}

export interface EnsembleBreach {
  variable: string;
  time: number;
  stepIndex: number;
  value: number;
  limit: number;
  direction: "max" | "min";
  worstParams: Record<string, number>;
}

export interface Ensemble3DRibbonGrid {
  paramName: string;
  paramValues: number[];
  /** Flattened [paramIdx * numSteps * 3 + stepIdx * 3 + axis] world positions. */
  positions: number[];
}

export interface Ensemble3DTube {
  frameId: string;
  bodyName: string;
  mode: "ribbon" | "ellipsoid-tube" | "zonotope-tube";
  times: number[];
  /** Flattened [numSteps * 3] center/nominal world coordinates. */
  centers: number[];
  /** Flattened [numSteps * 3] anisotropic radii (e.g. 3σ, zonotope half-width, or envelope radius). */
  radii: number[];
  /** Optional flattened [numSteps * 9] 3x3 column-major/row-major principal-axis rotation matrices. */
  principalAxes?: number[] | undefined;
  /** Optional flattened [numSteps * 3] inner core radii (e.g. 1σ MC core or inner affine core). */
  innerRadii?: number[] | undefined;
  /** Optional 1D deterministic swept surface grid. */
  ribbonGrid?: Ensemble3DRibbonGrid | undefined;
  /** Per-timestep STL robustness ρ(t) (>= 0 safe, < 0 violated). */
  robustness?: number[] | undefined;
  /** Step indices where a safety breach occurs. */
  breachIndices?: number[] | undefined;
}

export interface GhostPoseSample {
  label: string;
  paramValues: Record<string, number>;
  isCounterexample?: boolean | undefined;
  t: number[];
  /** Sample trajectories [stepIndex][stateIndex] aligned with EnsembleResult.states. */
  y: number[][];
}

export interface EnsembleSampleTrace {
  label: string;
  paramValues: Record<string, number>;
  isOutlier?: boolean | undefined;
  /** Per-variable values aligned with EnsembleResult.t. */
  values: Record<string, number[]>;
}

export interface EnsembleResult {
  mode: EnsembleMode;
  backend: EnsembleBackendKind;
  elapsedMs: number;
  numSamples: number;
  t: number[];
  states: string[];
  nominal: Record<string, number[]>;
  bands: Record<string, ShadedBand[]>;
  sampleTraces?: EnsembleSampleTrace[] | undefined;
  densityGrids?: Record<string, DensityGrid2D> | undefined;
  breaches?: EnsembleBreach[] | undefined;
  tubes3D?: Ensemble3DTube[] | undefined;
  ghostPoseSamples?: GhostPoseSample[] | undefined;
  /** Legacy 1D deterministic sweep compatibility array when mode === "deterministic". */
  sweepResults?: { value: number; y: number[][] }[] | undefined;
  /** Formal verification verdict and proof engine metadata when mode === "reachability". */
  verificationStatus?: EnsembleVerificationStatus | undefined;
}

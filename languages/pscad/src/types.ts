// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript PSCAD Language Types.
 *
 * Types representing PSCAD v4/v5 projects (.pscx), workspaces (.pswx),
 * component definitions (.psmx), and extracted electrical netlists.
 */

import type { PscxCableDefn, PscxTLineDefn } from "./parser/tline-cable-parser.js";

export interface Point2D {
  x: number;
  y: number;
}

export type PortKind = "electrical" | "signal" | "control";

export interface PscxPort {
  id: string;
  name: string;
  kind: PortKind;
  dimension: number; // 1 for single-phase/scalar, 3 for three-phase
  position: Point2D;
  busConnection?: string | undefined;
}

export interface PscxComponent {
  id: string;
  definitionName: string;
  instanceName?: string | undefined;
  position: Point2D;
  width?: number | undefined;
  height?: number | undefined;
  rotation?: number | undefined; // 0, 90, 180, 270
  mirror?: boolean | undefined;
  disabled?: boolean | undefined;
  layer?: string | undefined;
  z?: number | undefined;
  parameters: Record<string, string | number>;
  paramLocations?: Record<string, { line: number; column: number }> | undefined;
  ports: PscxPort[];
  line?: number | undefined;
  column?: number | undefined;
  endColumn?: number | undefined;
  sourceRange?: { startOffset: number; endOffset: number } | undefined;
}

export interface PscxWire {
  id: string;
  vertices: Point2D[];
  connectedPortIds: string[];
  startPortId?: string | undefined;
  endPortId?: string | undefined;
  line?: number | undefined;
  sourceRange?: { startOffset: number; endOffset: number } | undefined;
}

export interface PscxBus {
  id: string;
  name: string;
  voltageBaseKv?: number | undefined;
  position: Point2D;
  length?: number | undefined;
  vertices?: Point2D[] | undefined;
  phaseCount: number; // 1 or 3
  line?: number | undefined;
  column?: number | undefined;
  endColumn?: number | undefined;
  sourceRange?: { startOffset: number; endOffset: number } | undefined;
}

export interface PscxSticky {
  id: string;
  position: Point2D;
  width: number;
  height: number;
  text: string;
}

export interface PscxLine {
  id: string;
  classId: string; // e.g. "Divider"
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color?: string | undefined;
  sourceRange?: { startOffset: number; endOffset: number } | undefined;
}

export interface PscadScriptSegment {
  name: string;
  id?: string | undefined;
  classid?: string | undefined;
  content: string;
  startOffset?: number | undefined;
  startLine?: number | undefined;
}

export interface PscadFlyByDoc {
  summary: string;
  ports: Record<string, string>;
}

export interface PscadCheckRule {
  severity: "error" | "warning";
  message: string;
  condition?: string | undefined;
  guard?: string | undefined;
}

export interface PscadBranchDescriptor {
  name?: string | undefined;
  fromNode: string;
  toNode: string;
  kind: "passive" | "breaker" | "ammeter" | "source" | "other";
  r?: number | string | undefined;
  l?: number | string | undefined;
  c?: number | string | undefined;
  extra?: string | undefined;
  raw: string;
}

export interface PscxDefinitionGraphic {
  id?: string | undefined;
  name: string;
  classId?: string | undefined;
  description?: string | undefined;
  svgXml?: string | undefined;
  graphicsXml?: string | undefined;
  formXml?: string | undefined;
  ports?: PscxPort[] | undefined;
  parameterConditions?: Record<string, string> | undefined;
  scriptSegments?: Map<string, PscadScriptSegment> | undefined;
  flyBy?: PscadFlyByDoc | undefined;
  checks?: PscadCheckRule[] | undefined;
  rawExtraXml?: string[] | undefined;
}

export interface PscxModule {
  id: string;
  name: string;
  description?: string | undefined;
  components: PscxComponent[];
  buses: PscxBus[];
  wires: PscxWire[];
  stickies?: PscxSticky[] | undefined;
  lines?: PscxLine[] | undefined;
  junctions?: Point2D[] | undefined;
  wirelessNets?: Record<string, string[]> | undefined;
  /** Default values of the definition's `<form>` parameters (name → raw expression). */
  parameterDefaults?: Record<string, string> | undefined;
  /** Real PSCAD `<Frame classid="GraphFrame">` / `<Graph>` definitions inside this schematic. */
  graphFrames?: PscadGraphFrame[] | undefined;
  /** Unmodeled raw XML child blocks inside this module definition/schematic for lossless round-tripping. */
  rawExtraXml?: string[] | undefined;
}

export interface PscxProjectSettings {
  timeStepUs: number; // e.g. 50.0 microseconds
  plotStepUs?: number | undefined; // e.g. 250.0 microseconds
  durationSec: number; // e.g. 1.0 second
  startType: "flat" | "snapshot";
  snapshotFile?: string | undefined;
  frequencyHz: number; // 50 or 60 Hz
  enableCda?: boolean | undefined;
}

export interface PscxProject {
  name: string;
  version: string;
  projectType?: "case" | "library" | undefined;
  settings: PscxProjectSettings;
  rootModule: PscxModule;
  subModules: Map<string, PscxModule>;
  linkedLibraries: string[];
  definitions?: Map<string, PscxDefinitionGraphic> | undefined;
  /** Parsed overhead transmission line geometry definitions (`<Definition classid="TLineDefn">`). */
  tlineDefinitions?: Map<string, PscxTLineDefn> | undefined;
  /** Parsed underground cable geometry definitions (`<Definition classid="CableDefn">`). */
  cableDefinitions?: Map<string, PscxCableDefn> | undefined;
  /** Active global substitutions (`<GlobalSubstitutions>`) mapping symbol name -> expression/value. */
  globalSubstitutions?: Record<string, string> | undefined;
  /** Unmodeled raw XML blocks directly under `<project>` (e.g. hierarchy, paramlist, layers). */
  rawProjectXml?: string[] | undefined;
  /** Unmodeled raw XML blocks under `<definitions>` (e.g. StationDefn, TLineDefn, CableDefn, DS). */
  rawDefinitionsXml?: string[] | undefined;
  xmlErrors?:
    Array<{ start: number; end: number; message?: string | undefined; code?: string | undefined }> | undefined;
}

export interface PswxDependency {
  name: string;
  filepath: string;
}

export interface PswxProjectEntry {
  name: string;
  type: "case" | "library";
  filepath: string;
  active?: boolean | undefined;
  dependencies?: PswxDependency[] | undefined;
}

export interface PswxWorkspace {
  name?: string | undefined;
  version?: string | undefined;
  projects: PswxProjectEntry[];
  activeProject?: string | undefined;
  rawExtraXml?: string[] | undefined;
}

// ==========================================
// Extracted Electrical Netlist Types for EMT
// ==========================================

export interface EmtBus {
  id: string;
  name: string;
  baseKv: number;
  phaseCount: number;
  connectedBranchIds: string[];
  explicitBaseKv?: boolean | undefined;
  sourceComponentId?: string | undefined;
}

export type BranchKind = "rlc" | "transmission_line" | "transformer" | "switch" | "source" | "fmu_ibr";

export interface EmtBranch {
  id: string;
  kind: BranchKind;
  fromBus: string;
  toBus: string;
  resistanceOhm: number;
  inductanceH: number;
  capacitanceF: number;
  status?: "open" | "closed" | undefined;
  openTimeSec?: number | undefined;
  closeTimeSec?: number | undefined;
  /** Independent 3-pole closing times in seconds for circuit breakers with pole scatter. */
  poleCloseTimesSec?: { a: number; b: number; c: number } | undefined;
  /** Independent 3-pole opening times in seconds for circuit breakers. */
  poleOpenTimesSec?: { a: number; b: number; c: number } | undefined;
  choppingCurrentAmp?: number | undefined;
  singlePoleTripPhase?: 0 | 1 | 2 | undefined;
  /** Closed-contact resistance in ohms (switch branches). */
  rClosedOhm?: number | undefined;
  /** Open-contact resistance in ohms (switch branches). */
  rOpenOhm?: number | undefined;
  /** Naturally commutated diode: conducts N1 (anode) -> N2 (cathode), blocks otherwise. */
  diode?: boolean | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface EmtTransformer {
  id: string;
  fromBus: string;
  toBus: string;
  mvaRating: number;
  primaryKv: number;
  secondaryKv: number;
  leakageReactancePu: number;
  noLoadLossesPu?: number | undefined;
  windingConnection: "Yg-Yg" | "Yg-D" | "D-Yg" | "D-D";
  /** Optional off-nominal per-unit tap ratio multiplying nominal turns ratio (default: 1.0). */
  tapPu?: number | undefined;
  /** True when winding is an autotransformer with series + common sections. */
  isAutotransformer?: boolean | undefined;
  /** Optional tertiary bus ID for 3-winding transformer bank. */
  tertiaryBus?: string | undefined;
  /** Optional tertiary nominal line-to-line voltage in kV. */
  tertiaryKv?: number | undefined;
  /** Optional tertiary star-leg leakage reactance in per-unit on transformer MVA base. */
  tertiaryLeakagePu?: number | undefined;
  /** Tertiary winding vector connection (`"D"` / `"Yg"` / `"Y"`). */
  tertiaryConnection?: "Yg" | "Y" | "D" | undefined;
  /** Pairwise per-unit leakage reactances for exact T-equivalent 3-winding synthesis. */
  leakagePsPu?: number | undefined;
  leakagePtPu?: number | undefined;
  leakageStPu?: number | undefined;
  /** On-Load Tap Changer (OLTC) automatic voltage regulator config. */
  oltc?:
    | {
        tapMin?: number | undefined;
        tapMax?: number | undefined;
        tapStepPu?: number | undefined;
        targetBus?: string | undefined;
        vRefPu?: number | undefined;
        deadbandPu?: number | undefined;
        delaySec?: number | undefined;
      }
    | undefined;
  /** Whether core saturation modeling is enabled for this transformer. */
  saturation?: boolean | undefined;
  /** Core saturation and hysteresis model type (default: `"PIECEWISE_LINEAR"`). */
  coreModel?: "PIECEWISE_LINEAR" | "JILES_ATHERTON" | undefined;
  /** Linear unsaturated magnetizing inductance in Henries. */
  lUnsatH?: number | undefined;
  /** Saturated air-core magnetizing inductance in Henries. */
  lSatH?: number | undefined;
  /** Knee flux linkage in Weber-turns. */
  kneeFluxWb?: number | undefined;
  /** Remanent (residual) core flux linkage in Weber-turns. */
  remanentFluxWb?: number | undefined;
  /** Non-linear Jiles-Atherton dynamic hysteresis parameters. */
  jaParams?:
    | {
        ms?: number | undefined;
        a?: number | undefined;
        alpha?: number | undefined;
        k?: number | undefined;
        c?: number | undefined;
        coreAreaM2?: number | undefined;
        magneticLengthM?: number | undefined;
        primaryTurns?: number | undefined;
      }
    | undefined;
}

export interface EmtTransmissionLine {
  id: string;
  fromBus: string;
  toBus: string;
  lengthKm: number;
  rPerKm: number;
  lPerKm: number;
  cPerKm: number;
  /** Zero-sequence series resistance in Ohm/km (computed from Carson earth return or specified). */
  r0PerKm?: number | undefined;
  /** Zero-sequence series inductance in H/km (computed from Carson earth return or specified). */
  l0PerKm?: number | undefined;
  /** Zero-sequence shunt capacitance in F/km (computed from Maxwell potential matrix or specified). */
  c0PerKm?: number | undefined;
  r0TotalOhm?: number | undefined;
  l0TotalHenry?: number | undefined;
  c0TotalFarad?: number | undefined;
  hasModal?: boolean | undefined;
  modelType: "bergeron" | "pi" | "fdpm" | "ulm";
  ulmData?: import("./solver/universal-line-model.js").UniversalLineModelData | undefined;
  isCable?: boolean | undefined;
  coreRadiusM?: number | undefined;
  insulationRadiusM?: number | undefined;
  /** Overhead tower conductor height above ground in meters. */
  towerHeightM?: number | undefined;
  /** Horizontal phase-to-phase spacing in meters. */
  phaseSpacingM?: number | undefined;
  /** Outer radius of each sub-conductor in meters. */
  conductorRadiusM?: number | undefined;
  /** Number of sub-conductors per phase bundle (1, 2, 3, or 4). */
  bundleCount?: number | undefined;
  /** Bundle spacing between adjacent sub-conductors in meters. */
  bundleSpacingM?: number | undefined;
  /** Optional ULM / J. Marti rational approximation real negative poles (rad/s) for frequency-dependent lines. */
  poles?: number[] | undefined;
  /** Optional ULM / J. Marti rational approximation residues corresponding to `poles`. */
  residues?: number[] | undefined;
  /** Optional ULM / J. Marti high-frequency direct feedthrough attenuation weight. */
  d0?: number | undefined;
  insulationEpsR?: number | undefined;
  burialDepthM?: number | undefined;
  soilResistivityOhmM?: number | undefined;
}

export interface EmtFmuInstance {
  id: string;
  name: string;
  busConnection: string;
  fmuPath: string;
  ratedMva: number;
  ratedKv: number;
  controlMode: "grid_following" | "grid_forming";
}

export interface EmtSource {
  id: string;
  name: string;
  bus: string;
  vPeakKv: number;
  frequencyHz: number;
  phaseRad: number;
  mvaRating: number;
  rSourceOhm?: number | undefined;
  lSourceH?: number | undefined;
  /** True when the source declared an `R`/`r` parameter (so `rSourceOhm` undefined then means an explicit 0). */
  rSourceSpecified?: boolean | undefined;
  /** Constant (DC) source: `AC=0` on a `source_1`. */
  dc?: boolean | undefined;
}

/** Sinusoidal controlled current source (`master:src_ccin_1`); injects `iPeakA * sin(2*pi*f*t + phase)` into `bus`. */
export interface EmtCurrentSource {
  id: string;
  name: string;
  bus: string;
  /** Peak injected current in amperes (positive flows into the bus). */
  iPeakA: number;
  frequencyHz: number;
  phaseRad: number;
  parallelConductance?: number | undefined;
}

export interface EmtFault {
  id: string;
  bus: string;
  faultType: "SLG" | "LL" | "DLG" | "3PH";
  startSec: number;
  endSec: number;
  rFaultOhm?: number | undefined;
}

export interface EmtSurgeArrester {
  id: string;
  fromBus: string;
  toBus: string;
  vRefKv: number;
  rClampOhm?: number | undefined;
}

export interface EmtSynchronousMachine {
  id: string;
  bus: string;
  ratedMva: number;
  ratedKvLL: number;
  frequencyHz: number;
  xd?: number | undefined;
  xq?: number | undefined;
  xdPrime?: number | undefined;
  xqPrime?: number | undefined;
  xdSub?: number | undefined;
  xqSub?: number | undefined;
  hInertiaSec?: number | undefined;
  dampingPu?: number | undefined;
  mechanicalPowerPu?: number | undefined;
  fieldVoltagePu?: number | undefined;
  /** Optional CSMF signal ID dynamically driving field voltage Ef (pu). */
  efSignal?: string | undefined;
  /** Optional CSMF signal ID dynamically driving mechanical power/torque Pm (pu). */
  tmSignal?: string | undefined;
  /** Optional N-mass spring-mass torsional shaft stages (e.g. HP, IP, LP, GEN) for SSR analysis. */
  torsionalMasses?:
    | Array<{
        id: string;
        hInertiaSec: number;
        dampingPu?: number | undefined;
        kShaftPuPerRad?: number | undefined;
        dampingMutualPu?: number | undefined;
        torqueFraction?: number | undefined;
      }>
    | undefined;
}

export interface EmtInductionMachine {
  id: string;
  bus: string;
  ratedMva: number;
  ratedKvLL: number;
  frequencyHz: number;
  machineType?: "squirrel_cage" | "dfig" | undefined;
  rsPu?: number | undefined;
  xsPu?: number | undefined;
  xmPu?: number | undefined;
  rrPu?: number | undefined;
  xrPu?: number | undefined;
  hInertiaSec?: number | undefined;
  dampingPu?: number | undefined;
  mechanicalTorquePu?: number | undefined;
  initialSlip?: number | undefined;
  vRotorDPu?: number | undefined;
  vRotorQPu?: number | undefined;
  crowbarResistancePu?: number | undefined;
  crowbarTriggerCurrentPu?: number | undefined;
}

export interface EmtConverterBridge {
  id: string;
  acBus: string;
  kind: "vsc_pwm" | "lcc_6pulse" | "mmc_thevenin" | "mmc_valve_gpu";
  ratedKvLL: number;
  ratedMva: number;
  vDcNominalKv?: number | undefined;
  carrierFreqHz?: number | undefined;
  firingAngleDeg?: number | undefined;
  numSubmodulesPerArm?: number | undefined;
  submoduleCapacitanceF?: number | undefined;
  armInductanceH?: number | undefined;
  dcBus?: string | undefined;
  dcCapacitanceF?: number | undefined;
  dcLoadOhm?: number | undefined;
  vDcRefKv?: number | undefined;
  pRefMw?: number | undefined;
  qRefMvar?: number | undefined;
  controlMode?: "pq" | "vdc_q" | "vf_gfm" | undefined;
}

export interface EmtProtectionRelay {
  id: string;
  ansiCode: "21" | "87T" | "87L" | "50" | "51" | "67" | "27" | "59" | "81U" | "81O" | "81R";
  monitoredBus: string;
  monitoredBranch?: string | undefined;
  secondaryBranch?: string | undefined;
  tripBreakerId?: string | undefined;
  characteristic?: "mho" | "quadrilateral" | undefined;
  zone1ReachOhm?: number | undefined;
  zone2ReachOhm?: number | undefined;
  zone3ReachOhm?: number | undefined;
  lineAngleDeg?: number | undefined;
  pickupCurrentA?: number | undefined;
  timeDialSetting?: number | undefined;
  curveType?: "IEEE_MI" | "IEEE_VI" | "IEEE_EI" | "IEC_SI" | "IEC_VI" | "IEC_EI" | undefined;
  slope1Percent?: number | undefined;
  slope2Percent?: number | undefined;
  secondHarmonicBlockPercent?: number | undefined;
  underFrequencyHz?: number | undefined;
  overFrequencyHz?: number | undefined;
  rocofLimitHzPerSec?: number | undefined;
  mtaDeg?: number | undefined;
  ctKneeFluxVs?: number | undefined;
  ctBurdenOhm?: number | undefined;
}

export interface EmtControlBlock {
  id: string;
  kind:
    | "const"
    | "gain"
    | "sum"
    | "pi"
    | "lag"
    | "leadlag"
    | "limit"
    | "compar"
    | "mult"
    | "div"
    | "square"
    | "inv"
    | "integral"
    | "fp_int"
    | "sensor_v"
    | "sensor_i"
    | "abcdq0_d"
    | "abcdq0_q"
    | "abcdq0_0"
    | "select"
    | "upramp"
    | "tbreakn"
    | "x_power_y"
    | "angle_resolver"
    | "maxmin"
    | "rms3ph"
    | "compare"
    | "range"
    | "ratelimit"
    | "xy_table"
    | "bin_delay"
    | "trans_filt"
    | "trig"
    | "logic"
    | "time_sig"
    | "inv_abcdq0_a"
    | "inv_abcdq0_b"
    | "inv_abcdq0_c"
    | "abs"
    | "tdelay"
    | "zminusone"
    | "pll"
    | "freq_meas"
    | "fft"
    | "pwm"
    | "sample_hold"
    | "flip_flop"
    | "sequencer"
    | "ieee_exciter"
    | "ieee_governor"
    | "ieee_pss"
    | "wecc_ibr"
    | "sign"
    | "deadband"
    | "diffpole"
    | "exp"
    | "monostable"
    | "edge"
    | "rms_inst";
  inputs: string[];
  params: Record<string, number>;
  /** Bus id (`sensor_v`) or branch id (`sensor_i`) measured by a sensor block. */
  sensorTarget?: string | undefined;
  /** Original schematic component ID for accurate lowering coverage tracking. */
  componentId?: string | undefined;
  /** Drives a solver element from this block's output (breaker status: > 0.5 = open, otherwise closed). */
  actuator?: { type: "breaker_status"; targetId: string } | undefined;
}

export interface EmtNetlist {
  buses: Map<string, EmtBus>;
  branches: EmtBranch[];
  transformers: EmtTransformer[];
  saturableTransformers?: EmtTransformer[] | undefined;
  transmissionLines: EmtTransmissionLine[];
  fmuInstances: EmtFmuInstance[];
  sources: EmtSource[];
  currentSources?: EmtCurrentSource[] | undefined;
  faults?: EmtFault[] | undefined;
  surgeArresters?: EmtSurgeArrester[] | undefined;
  synchronousMachines?: EmtSynchronousMachine[] | undefined;
  inductionMachines?: EmtInductionMachine[] | undefined;
  converterBridges?: EmtConverterBridge[] | undefined;
  protectionRelays?: EmtProtectionRelay[] | undefined;
  controlBlocks?: EmtControlBlock[] | undefined;
  customFortranBlocks?: EmtCustomFortranBlock[] | undefined;
  pgbChannels?: PscadPgbChannel[] | undefined;
  graphFrames?: PscadGraphFrame[] | undefined;
  voltageDependentLoads?: EmtVoltageDependentLoad[] | undefined;
  /** Defaults the extractor had to assume because a parameter was missing or unrecognised. */
  assumptions?: string[] | undefined;
  nominalFrequencyHz: number;
}

export interface EmtVoltageDependentLoad {
  id: string;
  busId: string;
  p0Mw: number;
  q0Mvar: number;
  v0KvLL: number;
  np: number;
  nq: number;
  kpf: number;
  kqf: number;
  f0Hz: number;
}

export interface PscadPgbChannel {
  id: string;
  name: string;
  group?: string | undefined;
  min?: number | undefined;
  max?: number | undefined;
  scale?: number | undefined;
  sourceSignal?: string | undefined;
}

export interface PscadGraphFrame {
  id: string;
  title: string;
  kind: "graphframe" | "overlay" | "poly" | "xy";
  curves: string[];
  curveNames?: string[] | undefined;
  min?: number | undefined;
  max?: number | undefined;
  xLabel?: string | undefined;
  position?: Point2D | undefined;
  width?: number | undefined;
  height?: number | undefined;
}

export interface EmtCustomFortranBlock {
  id: string;
  name: string;
  referencedPorts: string[];
  assignedPorts: string[];
  numRealStates: number;
  numIntStates: number;
  inputs?: { portName: string; sourceId?: string | undefined }[] | undefined;
  outputs?: { portName: string; targetId?: string | undefined }[] | undefined;
  step?: ((ctx: import("@modelscript/fortran").FortranExecutionContext) => void) | undefined;
  dsoutStep?: ((ctx: import("@modelscript/fortran").FortranExecutionContext) => void) | undefined;
  /** Compiled vendor Windows PE .dll, Linux ELF .so, or macOS .dylib binary buffer. */
  binaryBuffer?: Uint8Array | undefined;
  dsdynSymbol?: string | undefined;
  dsoutSymbol?: string | undefined;
  connectedBus?: string | undefined;
  /** DRM vendor protection type: CodeMeter CmStick or Sentinel HASP. */
  drmType?: "codemeter" | "sentinel" | undefined;
  /** Required CodeMeter Firm Code or Sentinel Vendor Code. */
  drmFirmCode?: number | undefined;
  /** Required CodeMeter Product Code or Sentinel Feature ID. */
  drmProductCode?: number | undefined;
  /** Whether this OEM block requires physical USB hardware dongle presence. */
  requireHardwareDongle?: boolean | undefined;
  /** Original embedded script source for AST->WASM compilation. */
  scriptSource?: string | undefined;
  dsoutScriptSource?: string | undefined;
  /** Source language of `scriptSource`. */
  scriptLang?: "fortran" | "c" | undefined;
  /** Evaluated/raw component parameters passed to the UDM. */
  params?: Record<string, string | number> | undefined;
}

// ==========================================
// Diagnostics & Linter Types
// ==========================================

export type PscadLintTier = "fast" | "deep" | "formal";

export interface PscadLintOptions {
  /**
   * Execution tier for PSCAD linting:
   * - `"fast"`: `<20ms` keystroke-safe schematic, parameter, and topological checks (skips zonotope fixed-point and formal BMC/reachability).
   * - `"deep"` (default): includes zonotope control-loop analysis (`M6015`/`M6060`/`M6061`/`M6063`) and formal EMT checks (`M6080`–`M6082`).
   * - `"formal"`: additionally runs full DAE structural singularity / Pryce high-index verification and strict UDM re-entrancy analysis.
   */
  tier?: PscadLintTier | undefined;
  /** Optional pre-extracted EMT netlist to avoid redundant netlist extraction. */
  netlist?: EmtNetlist | undefined;
}

export interface PscadDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  componentId?: string | undefined;
  busId?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  tags?: Array<"unnecessary" | "deprecated"> | undefined;
  /** Verification rigor level when produced by a formal or abstract-interpretation check. */
  rigor?: "rigorous" | "float-sound" | "heuristic" | undefined;
}

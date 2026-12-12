// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Text range span for AST/CST nodes and tokens.
 */
export interface SourceSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  column: number;
}

/**
 * PSS/E bus operational type code.
 */
export enum BusType {
  PQ = 1,
  PV = 2,
  Swing = 3,
  Isolated = 4,
}

/**
 * Case Identification Data (First line of PSS/E .raw file).
 */
export interface CaseIdentification {
  ic: number;
  sbase: number;
  rev: number;
  xfrrat: number;
  nxfrat: number;
  basfrq: number;
  rawMetadataDetected?: boolean | undefined;
  minBusColumnCount?: number | undefined;
  maxBusColumnCount?: number | undefined;
  /** Structural evidence of which RAW record layout (v33 vs v35) each section actually uses. */
  layoutEvidence?: RawLayoutEvidence | undefined;
  span?: SourceSpan | undefined;
}

/**
 * Per-section counters collected while parsing, used by the `raw-version-column-mismatch`
 * lint to compare the declared `REV` against the record layouts actually present.
 */
export interface RawLayoutEvidence {
  /** Branch records seen / those carrying a quoted `NAME` field at column 7 (v34+ layout). */
  branchRecords: number;
  branchNamed: number;
  /** Transformer winding-1 lines seen / those with the 12-rating (v34+) layout (>= 23 columns). */
  xfmrWindingRecords: number;
  xfmrWindingExtended: number;
  /** Switched shunt records seen / those carrying a quoted `'ID'` at column 2 (v35+ layout). */
  switchedShuntRecords: number;
  switchedShuntWithId: number;
}

/**
 * Bus Data Record.
 */
export interface BusRecord {
  i: number;
  name: string;
  baseKv: number;
  ide: BusType;
  area: number;
  zone: number;
  owner: number;
  vm: number;
  va: number;
  nvhi?: number | undefined;
  nvlo?: number | undefined;
  evhi?: number | undefined;
  evlo?: number | undefined;
  span?: SourceSpan | undefined;
  fieldSpans?: SourceSpan[] | undefined;
  position?: { x: number; y: number } | undefined;
  orientation?: 0 | 90 | undefined;
}

/**
 * Load Data Record.
 */
export interface LoadRecord {
  i: number;
  id: string;
  status: number;
  area: number;
  zone: number;
  pl: number;
  ql: number;
  ip: number;
  iq: number;
  yp: number;
  yq: number;
  owner: number;
  scale: number;
  intrct: number;
  span?: SourceSpan | undefined;
  position?: { x: number; y: number } | undefined;
}

/**
 * Fixed Bus Shunt Data Record.
 */
export interface FixedShuntRecord {
  i: number;
  id: string;
  status: number;
  gl: number;
  bl: number;
  span?: SourceSpan | undefined;
  position?: { x: number; y: number } | undefined;
}

/**
 * Generator Data Record.
 */
export interface GeneratorRecord {
  i: number;
  id: string;
  pg: number;
  qg: number;
  qt: number;
  qb: number;
  vs: number;
  ireg: number;
  mbase: number;
  zr: number;
  zx: number;
  rt: number;
  xt: number;
  gtap: number;
  stat: number;
  rmpct: number;
  pt: number;
  pb: number;
  o1?: number | undefined;
  f1?: number | undefined;
  span?: SourceSpan | undefined;
  fieldSpans?: SourceSpan[] | undefined;
  position?: { x: number; y: number } | undefined;
}

/**
 * Transmission Line / Non-Transformer Branch Data Record.
 */
export interface BranchRecord {
  i: number;
  j: number;
  ckt: string;
  r: number;
  x: number;
  b: number;
  rateA: number;
  rateB: number;
  rateC: number;
  gi: number;
  bi: number;
  gj: number;
  bj: number;
  st: number;
  met: number;
  len: number;
  o1?: number | undefined;
  f1?: number | undefined;
  span?: SourceSpan | undefined;
  fieldSpans?: SourceSpan[] | undefined;
}

/**
 * Transformer Data Record (2-Winding or 3-Winding).
 */
export interface TransformerRecord {
  i: number;
  j: number;
  k: number;
  ckt: string;
  cw: number;
  cz?: number | undefined;
  cm: number;
  mag1: number;
  mag2: number;
  nmetr: number;
  name: string;
  stat: number;
  o1?: number | undefined;
  f1?: number | undefined;
  r12: number;
  x12: number;
  sbase12: number;
  r23?: number | undefined;
  x23?: number | undefined;
  sbase23?: number | undefined;
  r31?: number | undefined;
  x31?: number | undefined;
  sbase31?: number | undefined;
  vmstar?: number | undefined;
  anstar?: number | undefined;
  windv1: number;
  nomv1: number;
  ang1: number;
  rata1: number;
  ratb1: number;
  ratc1: number;
  cod1: number;
  cont1: number;
  rma1: number;
  rmi1: number;
  vma1: number;
  vmi1: number;
  ntp1: number;
  tab1: number;
  cr1: number;
  cx1: number;
  cnxa1: number;
  windv2: number;
  nomv2: number;
  ang2?: number | undefined;
  rata2?: number | undefined;
  ratb2?: number | undefined;
  ratc2?: number | undefined;
  cod2?: number | undefined;
  tab2?: number | undefined;
  windv3?: number | undefined;
  nomv3?: number | undefined;
  ang3?: number | undefined;
  rata3?: number | undefined;
  ratb3?: number | undefined;
  ratc3?: number | undefined;
  cod3?: number | undefined;
  tab3?: number | undefined;
  span?: SourceSpan | undefined;
}

/**
 * Area Interchange Data Record.
 */
export interface AreaRecord {
  i: number;
  isw: number;
  pdes: number;
  ptol: number;
  arname: string;
  span?: SourceSpan | undefined;
}

/**
 * Two-Terminal DC Line Data Record.
 */
export interface TwoTerminalDcRecord {
  i: number;
  name?: string | undefined;
  mdc: number;
  rdc: number;
  setvl: number;
  vschd: number;
  vcmod: number;
  rcomp: number;
  deltm: number;
  ipr?: number | undefined;
  ipi?: number | undefined;
  /** Additional Line 1 trailing fields (dcvmin..cccacc) preserved for lossless round-trip. */
  line1Rest?: string[] | undefined;
  /** Line 2 (rectifier data) raw/comma-joined line preserved for lossless round-trip. */
  rectifierLine?: string | undefined;
  /** Line 3 (inverter data) raw/comma-joined line preserved for lossless round-trip. */
  inverterLine?: string | undefined;
  span?: SourceSpan | undefined;
}

/**
 * Voltage Source Converter (VSC) DC Line Data Record.
 */
export interface VscDcRecord {
  name: string;
  mdc: number;
  rdc: number;
  ibus1?: number | undefined;
  ibus2?: number | undefined;
  o1?: number | undefined;
  f1?: number | undefined;
  /** Additional Line 1 trailing fields preserved for lossless round-trip. */
  line1Rest?: string[] | undefined;
  /** Line 2 (converter 1) raw line preserved for lossless round-trip. */
  conv1Line?: string | undefined;
  /** Line 3 (converter 2) raw line preserved for lossless round-trip. */
  conv2Line?: string | undefined;
  span?: SourceSpan | undefined;
}

/**
 * Switched Shunt Data Record.
 */
export interface SwitchedShuntRecord {
  i: number;
  /** PSS/E v35+ Switched Shunt identifier `'ID'`. */
  id?: string | undefined;
  modsw: number;
  adjm: number;
  stat: number;
  vswhi: number;
  vswlo: number;
  swrem: number;
  rmpct: number;
  rmidnt: string;
  binit: number;
  n1: number;
  b1: number;
  n2?: number | undefined;
  b2?: number | undefined;
  n3?: number | undefined;
  b3?: number | undefined;
  n4?: number | undefined;
  b4?: number | undefined;
  n5?: number | undefined;
  b5?: number | undefined;
  n6?: number | undefined;
  b6?: number | undefined;
  n7?: number | undefined;
  b7?: number | undefined;
  n8?: number | undefined;
  b8?: number | undefined;
  position?: { x: number; y: number } | undefined;
  span?: SourceSpan | undefined;
}

/**
 * Standard PSS/E Dynamic Model Categories in `.dyr` files.
 */
export type PsseDyrCategory =
  "generator" | "exciter" | "governor" | "stabilizer" | "load" | "facts" | "hvdc" | "relay" | "user";

/**
 * Record header shape in PSS/E `.dyr` files before `ICON` / `CON` parameters.
 */
export type DyrHeaderKind =
  "machine" | "bus" | "load" | "subsystem" | "branch" | "xfmr2w" | "dc2t" | "vscdc" | "facts" | "usrmdl";

/**
 * Parsed PSS/E `.dyr` Dynamic Model Record.
 *
 * Standard PSS/E `.dyr` syntax:
 * `IBUS 'MODEL' ID [ICON(1..M)] CON(1) ... CON(N) /`
 */
export interface PsseDyrRecord {
  ibus: number;
  model: string;
  id: string;
  category: PsseDyrCategory;
  con: number[];
  namedParams: Record<string, number>;
  icons?: (number | string)[] | undefined;
  namedIcons?: Record<string, number | string> | undefined;
  jbus?: number | undefined;
  ckt?: string | undefined;
  deviceName?: string | undefined;
  headerKind?: DyrHeaderKind | undefined;
  canonicalModel?: string | undefined;
  usrMeta?:
    | {
        ic: number;
        it: number;
        ni: number;
        nc: number;
        ns: number;
        nv: number;
      }
    | undefined;
  span?: SourceSpan | undefined;
}

/**
 * Digital-thread traceability annotation extracted from `// @thread:` comments in `.dyr` sources.
 */
export interface DyrThreadAnnotation {
  raw: string;
  lhs: string;
  operator: string;
  rhs: string;
  bus?: number | undefined;
  model?: string | undefined;
  id?: string | undefined;
  parameter?: string | undefined;
  line?: number | undefined;
}

/**
 * Parsed PSS/E `.dyr` Dynamic Data Collection.
 */
export interface PsseDyrCase {
  records: PsseDyrRecord[];
  generatorsByBusId: Map<string, PsseDyrRecord>;
  excitersByBusId: Map<string, PsseDyrRecord>;
  governorsByBusId: Map<string, PsseDyrRecord>;
  stabilizersByBusId: Map<string, PsseDyrRecord>;
  loadsByBusId?: Map<string, PsseDyrRecord> | undefined;
  factsByBusId?: Map<string, PsseDyrRecord> | undefined;
  limitersByBusId?: Map<string, PsseDyrRecord[]> | undefined;
  relaysByKey?: Map<string, PsseDyrRecord[]> | undefined;
  hvdcByName?: Map<string, PsseDyrRecord> | undefined;
  threads?: DyrThreadAnnotation[] | undefined;
}

/**
 * Generator positive, negative, and zero-sequence impedance record in a PSS/E `.seq` file.
 */
export interface SeqGeneratorRecord {
  i: number;
  id: string;
  zrpos: number;
  zxpos: number;
  zrneg: number;
  zxneg: number;
  zr0: number;
  zx0: number;
  zrg: number;
  zxg: number;
  span?: SourceSpan | undefined;
}

/**
 * Non-transformer AC branch zero-sequence record in a PSS/E `.seq` file.
 */
export interface SeqBranchRecord {
  i: number;
  j: number;
  ckt: string;
  r0: number;
  x0: number;
  b0: number;
  gi0: number;
  bi0: number;
  gj0: number;
  bj0: number;
  span?: SourceSpan | undefined;
}

/**
 * Mutual zero-sequence coupling between two transmission lines in a PSS/E `.seq` file.
 */
export interface SeqMutualRecord {
  i1: number;
  j1: number;
  ckt1: string;
  i2: number;
  j2: number;
  ckt2: string;
  rm: number;
  xm: number;
}

/**
 * Two-winding transformer zero-sequence grounding and leakage record in a PSS/E `.seq` file.
 */
export interface SeqTransformerRecord {
  i: number;
  j: number;
  /** Optional third winding bus number for 3-winding transformers in `.seq` files. */
  k?: number | undefined;
  ckt: string;
  /** Connection code (1 = Yg-Yg, 2 = Yg-D, 3 = D-Yg, 4 = D-D, 5 = Y-Y ungrounded). */
  cc: number;
  rg1: number;
  xg1: number;
  r01: number;
  x01: number;
  rg2: number;
  xg2: number;
  r02: number;
  x02: number;
  rg3?: number | undefined;
  xg3?: number | undefined;
  r03?: number | undefined;
  x03?: number | undefined;
  span?: SourceSpan | undefined;
}

/**
 * Zero-sequence fixed/switched shunt admittance record in a PSS/E `.seq` file.
 */
export interface SeqShuntRecord {
  i: number;
  g0: number;
  b0: number;
}

/**
 * Parsed PSS/E Sequence Data (`.seq`) Collection.
 */
export interface PsseSeqCase {
  generators: SeqGeneratorRecord[];
  branches: SeqBranchRecord[];
  mutuals: SeqMutualRecord[];
  transformers: SeqTransformerRecord[];
  shunts: SeqShuntRecord[];
}

/**
 * Substation node record in PSS/E v34/v35 Node-Breaker (`BEGIN SUBSTATION DATA`) format.
 */
export interface SubstationNodeRecord {
  ni: number;
  name: string;
  ibus: number;
  status: number;
  span?: SourceSpan | undefined;
}

/**
 * Substation switching device (breaker / disconnect switch) in PSS/E v34/v35 Node-Breaker format.
 */
export interface SubstationSwitchRecord {
  ni: number;
  nj: number;
  id: string;
  x: number;
  rate1: number;
  rate2: number;
  rate3: number;
  /** 1 = closed (in-service conducting path), 0 = open. */
  status: number;
  type: number;
  name: string;
  span?: SourceSpan | undefined;
}

/**
 * Equipment terminal attachment mapping a bus/branch/generator/load/transformer to a substation node `ni`.
 */
export interface SubstationTerminalRecord {
  eqType: "BUS" | "GEN" | "LOAD" | "SHUNT" | "SWSHUNT" | "BRANCH" | "XFMR" | "DC";
  i: number;
  j?: number | undefined;
  k?: number | undefined;
  id: string;
  ni: number;
  span?: SourceSpan | undefined;
}

/**
 * Parsed PSS/E v34/v35 Node-Breaker substation block.
 */
export interface SubstationRecord {
  is: number;
  name: string;
  lati: number;
  long: number;
  sgr: number;
  nodes: SubstationNodeRecord[];
  switches: SubstationSwitchRecord[];
  terminals: SubstationTerminalRecord[];
  span?: SourceSpan | undefined;
}

/**
 * PSS/E v34/v35/v36 System Switching Device Record (bus-to-bus breaker/switch).
 */
export interface SystemSwitchingDeviceRecord {
  i: number;
  j: number;
  ckt: string;
  x: number;
  rate1: number;
  rate2: number;
  rate3: number;
  stat: number;
  nstat: number;
  met: number;
  stype: number;
  name: string;
  span?: SourceSpan | undefined;
}

/**
 * Transformer Impedance Correction Table point `(T, F)` or complex `(T, Re(F), Im(F))`.
 */
export interface ImpedanceCorrectionPoint {
  t: number;
  f: number;
  fImag?: number | undefined;
}

/**
 * Transformer Impedance Correction Table Data Record (PSS/E Section 9).
 */
export interface ImpedanceCorrectionRecord {
  i: number;
  points: ImpedanceCorrectionPoint[];
  span?: SourceSpan | undefined;
}

/**
 * Multi-Section Line Grouping Data Record (PSS/E Section 11).
 */
export interface MultiSectionLineRecord {
  i: number;
  j: number;
  id: string;
  met: number;
  dummies: number[];
  span?: SourceSpan | undefined;
}

/**
 * Parsed PSS/E Base Case Document.
 */
export interface PsseCase {
  header: CaseIdentification;
  title1: string;
  title2: string;
  buses: Map<number, BusRecord>;
  loads: LoadRecord[];
  fixedShunts: FixedShuntRecord[];
  generators: GeneratorRecord[];
  branches: BranchRecord[];
  transformers: TransformerRecord[];
  areas: AreaRecord[];
  twoTerminalDc: TwoTerminalDcRecord[];
  vscDc: VscDcRecord[];
  switchedShunts: SwitchedShuntRecord[];
  impedanceCorrections?: ImpedanceCorrectionRecord[] | undefined;
  multiSectionLines?: MultiSectionLineRecord[] | undefined;
  substations?: SubstationRecord[] | undefined;
  systemSwitchingDevices?: SystemSwitchingDeviceRecord[] | undefined;
  /** Unmodeled PSS/E `.raw` sections preserved verbatim by canonical section key. */
  rawSections?: Map<string, string[]> | undefined;
  dyr?: PsseDyrCase | undefined;
  con?: PsseConCase | undefined;
  seq?: PsseSeqCase | undefined;
  unterminatedSection?: { section: number; span?: SourceSpan | undefined } | undefined;
}

/**
 * PSS/E Contingency Outage Action.
 */
export type ContingencyAction =
  | { type: "open_branch"; fromBus: number; toBus: number; ckt: string }
  | { type: "close_branch"; fromBus: number; toBus: number; ckt: string }
  | { type: "trip_generator"; bus: number; id: string }
  | { type: "disconnect_bus"; bus: number }
  | { type: "change_rating"; fromBus: number; toBus: number; ckt: string; rateA: number }
  | { type: "change_generator_pmax"; bus: number; id: string; pMax: number };

/**
 * Single defined contingency block in a PSS/E `.con` file.
 */
export interface ContingencyDefinition {
  id: string;
  label?: string | undefined;
  actions: ContingencyAction[];
  span?: SourceSpan | undefined;
}

/**
 * Parsed PSS/E Contingency Data Collection (`.con`).
 */
export interface PsseConCase {
  contingencies: ContingencyDefinition[];
  byName: Map<string, ContingencyDefinition>;
}

/**
 * Monitored voltage range rule in PSS/E `.mon` file.
 */
export interface MonitoredVoltageRange {
  busStart: number;
  busEnd: number;
  vMin: number;
  vMax: number;
}

/**
 * Monitored branch flow rule in PSS/E `.mon` file.
 */
export interface MonitoredBranch {
  fromBus: number;
  toBus: number;
  ckt?: string | undefined;
}

/**
 * Parsed PSS/E Monitored Elements Case (`.mon`).
 */
export interface PsseMonCase {
  voltageRanges: MonitoredVoltageRange[];
  monitoredBranches: MonitoredBranch[];
  monitoredSubsystems: string[];
  monitorTieLines: boolean;
}

/**
 * Parsed PSS/E Subsystem Definition (`.sub`).
 */
export interface SubsystemDefinition {
  name: string;
  kvRanges: Array<[number, number]>;
  buses: number[];
  areas: number[];
  zones: number[];
}

/**
 * Parsed PSS/E Subsystems Collection (`.sub`).
 */
export interface PsseSubCase {
  subsystems: Map<string, SubsystemDefinition>;
}

/**
 * Diagnostic emitted by the PSS/E linter.
 */
export type PsseLintTier = "fast" | "deep" | "formal";

export interface PsseLintOptions {
  /**
   * Execution tier for PSS/E linting:
   * - `"fast"`: `<20ms` keystroke-safe syntactic, schema, and topological checks (no sparse LU / NR / eigen solves).
   * - `"deep"` (default): includes sparse Z_bus SCR (`P6003`), Q-V Jacobian (`P6004`), DAE structural balance (`P6005`), and small-signal modal checks (`P6006`).
   * - `"formal"`: additionally runs full Pryce/Dulmage-Mendelsohn structural singularity & high-index verification (`P6005`) and SMT/SAT protection coordination (`P8001`).
   */
  tier?: PsseLintTier | undefined;
}

export interface PsseDiagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  rule?: string | undefined;
  message: string;
  startOffset: number;
  endOffset: number;
  line?: number | undefined;
  column?: number | undefined;
  /** Verification rigor level when produced by a formal or abstract-interpretation check. */
  rigor?: "rigorous" | "float-sound" | "heuristic" | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
}

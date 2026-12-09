// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Universal N-File, N-Language Digital Thread & Nelson-Oppen Theory Coordinator.
 *
 * Generalizes cross-language verification from fixed 4-pane scenarios to arbitrary
 * N-file workspaces across all 16 `ThreadDomain`s and all ModelScript languages.
 */

import { CaeContractOracle } from "../formal/oracles/cae_contract_oracle.js";
import { ConstraintTheoryOracle } from "../formal/oracles/constraint_oracle.js";
import {
  DimensionalTheoryOracle,
  areDimensionsEqual,
  type DimensionVector,
} from "../formal/oracles/dimensional_oracle.js";
import { OntologyTheoryOracle } from "../formal/oracles/ontology_oracle.js";
import { ToleranceStackOracle } from "../formal/oracles/tolerance_stack_oracle.js";
import { PolyglotDriftChecker, type PolyglotModelSource } from "../formal/polyglot_drift_checker.js";
import {
  extractModelicaThreadAnnotations,
  parseSysmlRequirements,
  parseThreadTargetModifiers,
  type SysmlRequirement,
  type ThreadComputedRef,
  type ThreadRelationTag,
  type ThreadRollupExpr,
  type ThreadSyncPolicy,
  type ThreadTransform,
} from "../formal/requirement_binder.js";
import { SemanticTheoryCoordinator, type ConflictClause, type SharedEquality } from "../formal/theory_coordinator.js";
import type { SymbolIndex } from "../runtime.js";
import { maskCommentsPreservingOffsets, parseModelicaCst, parseSysml2Cst } from "./cst-polyglot-adapters.js";
import type {
  CoordinatorDomainProviders,
  EvaluatedEquationRecord,
  InpDocLike,
  OpenFoamDocLike,
  ScadEvalResultLike,
  UrdfModelLike,
} from "./polyglot_coordinator_factory.js";
import type { CoordinatorDiagnosticLike } from "./semantic_coordinator_pipeline.js";
import { DigitalThreadHypergraph, ThreadDomain, ThreadRelation } from "./thread_hypergraph.js";

export interface GenericDigitalThreadOptions {
  providers?: Partial<CoordinatorDomainProviders> | undefined;
  symbolIndex?: SymbolIndex | undefined;
  autoAlignByAlias?: boolean | undefined;
  legacyDirectivesEnabled?: boolean | undefined;
  editedFileIndex?: number | undefined;
  variant?: string | undefined;
  computedValues?: Record<string, number> | undefined;
  staleComputedKeys?: Set<string> | string[] | undefined;
}

export interface GenericTheoryConstraints {
  namespaceFqn?: string | undefined;
  parameters?: GenericArtifactParameter[] | undefined;
  equations?: Array<{ lhs: string; rhs: string; line: number; unit: string }> | undefined;
  ports?: GenericArtifactPort[] | undefined;
}

export interface GenericWorkspaceFile {
  uri?: string | undefined;
  fileName: string;
  content: string;
  lang?: string | undefined;
  namespaceFqn?: string | undefined;
  threadDomain?: ThreadDomain | undefined;
  theoryConstraints?: GenericTheoryConstraints | undefined;
}

export interface GenericArtifactParameter {
  name: string;
  fqn: string;
  value: number;
  rawValueText: string;
  unit: string;
  line: number;
  startCol: number;
  endCol: number;
  valueStart?: number | undefined;
  valueEnd?: number | undefined;
}

export interface GenericArtifactPort {
  name: string;
  kind: string;
  normal?: [number, number, number] | undefined;
  line: number;
}

export interface GenericDirective {
  fileIndex: number;
  fileName: string;
  line: number;
  kind:
    | "@thread"
    | "@port_map"
    | "@mesh_source"
    | "annotation(__modelscript.thread)"
    | "sidecar"
    | "subject"
    | "*INCLUDE"
    | "geometry"
    | "owl2";
  sourceExpr: string;
  direction: "->" | "<-" | "<->";
  targetExpr: string;
  rawText: string;
  toleranceRel?: number | undefined;
  toleranceAbs?: number | undefined;
  transform?: ThreadTransform | undefined;
  policy?: ThreadSyncPolicy | undefined;
  variant?: string | undefined;
  relation?: ThreadRelationTag | undefined;
  rollup?: ThreadRollupExpr | undefined;
  computed?: ThreadComputedRef | undefined;
}

export interface GenericLocalIssue {
  code: string;
  message: string;
  line: number;
  startCol: number;
  endCol: number;
  theoryName: string;
  culprit: string;
}

export interface GenericExtractedArtifact {
  index: number;
  uri?: string | undefined;
  fileName: string;
  lang: string;
  domain: ThreadDomain;
  domainName: string;
  namespaceFqn: string;
  parameters: Map<string, GenericArtifactParameter>;
  equations: Array<{ lhs: string; rhs: string; line: number; unit: string }>;
  requirements: SysmlRequirement[];
  ports: GenericArtifactPort[];
  directives: GenericDirective[];
  localIssues?: GenericLocalIssue[] | undefined;
  owlAxioms: Array<
    | { kind: "subClassOf"; sub: string; sup: string; line: number }
    | { kind: "disjoint"; clsA: string; clsB: string; line: number }
    | { kind: "type"; individual: string; cls: string; line: number }
  >;
  scadEval?: ScadEvalResultLike | undefined;
  feaDoc?: InpDocLike | undefined;
  cfdDoc?: OpenFoamDocLike | undefined;
  urdfDoc?: UrdfModelLike | undefined;
  stepEntities?: Array<{ id: string; type: string; args: string }> | undefined;
}

export interface GenericVariableLink {
  symbol: string;
  canonicalFqn: string;
  bindingMechanism: string;
  label: string;
  valueFormatted: string;
  boundsFormatted: string;
  unit: string;
  sourceDomain: string;
  targetDomains: string[];
  domainBindings: Array<{
    domainLabel: string;
    fqn: string;
    bindingSyntax: string;
    valueText: string;
  }>;
  oracleName: string;
  status: "SAT" | "UNSAT" | "STALE";
  marginText: string;
  relation?: ThreadRelationTag | undefined;
  policy?: ThreadSyncPolicy | undefined;
  variant?: string | undefined;
}

export interface GenericPortBinding {
  portName: string;
  cadPortType: string;
  cadNormal: [number, number, number];
  cadFileName: string;
  cadLine: number;
  caeFileName: string;
  caeTargetKind: string;
  caePatchSpec: string;
  caeLine: number;
  isBound: boolean;
}

export interface GenericHypergraphNode {
  paneIndex: number;
  fileName: string;
  uri?: string | undefined;
  lang: string;
  formatLabel: string;
  namespaceFqn: string;
  domainName: string;
  oracleName: string;
  status: "SYNCED" | "CONFLICT" | "STALE";
  distanceFromEdit: number;
}

export interface GenericSuggestedEdit {
  fileIndex: number;
  uri?: string | undefined;
  fileName: string;
  line: number;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  newText: string;
  description: string;
}

export interface GenericDigitalThreadResult {
  mode: "generic" | "scenario";
  scenarioId: string;
  scenarioTitle: string;
  status: "SAT" | "UNSAT";
  isSat: boolean;
  elapsedMs: number;
  iterations: number;
  fileCount: number;
  domains: string[];
  artifacts: Array<{
    index: number;
    fileName: string;
    uri?: string | undefined;
    lang: string;
    domain: string;
    namespaceFqn: string;
    diagnostics: CoordinatorDiagnosticLike[];
  }>;
  hypergraphNodes: GenericHypergraphNode[];
  variableLinks: GenericVariableLink[];
  portBindings: GenericPortBinding[];
  directiveLinks: GenericDirective[];
  evaluatedEquations: EvaluatedEquationRecord[];
  updatedCodes: string[];
  suggestedEdits: GenericSuggestedEdit[];
  sharedEqualities: SharedEquality[];
  conflicts: ConflictClause[];
  summaryText: string;
}

const DOMAIN_META: Record<ThreadDomain, { label: string; oracle: string }> = {
  [ThreadDomain.SysML2]: { label: "SysML2", oracle: "ConstraintTheoryOracle" },
  [ThreadDomain.Modelica]: { label: "Modelica", oracle: "ConstraintTheoryOracle" },
  [ThreadDomain.CAD]: { label: "CAD", oracle: "SpatialPhysicsOracle" },
  [ThreadDomain.Requirements]: { label: "Requirements", oracle: "EntailmentTheoryOracle" },
  [ThreadDomain.FEA]: { label: "FEA", oracle: "CaeContractOracle" },
  [ThreadDomain.CFD]: { label: "CFD", oracle: "CaeContractOracle" },
  [ThreadDomain.BOM]: { label: "BOM", oracle: "ConstraintTheoryOracle" },
  [ThreadDomain.FMU]: { label: "FMU", oracle: "DynamicSimulationOracle" },
  [ThreadDomain.GDT]: { label: "GDT", oracle: "ToleranceStackOracle" },
  [ThreadDomain.Telemetry]: { label: "Telemetry", oracle: "DynamicSimulationOracle" },
  [ThreadDomain.Safety]: { label: "Safety", oracle: "SafetyTheoryOracle" },
  [ThreadDomain.Surrogate]: { label: "Surrogate", oracle: "AbstractDomainOracle" },
  [ThreadDomain.Manufacturing]: { label: "Manufacturing", oracle: "SpatialPhysicsOracle" },
  [ThreadDomain.CostCarbon]: { label: "CostCarbon", oracle: "ConstraintTheoryOracle" },
  [ThreadDomain.Verification]: { label: "Verification", oracle: "ConstraintTheoryOracle" },
  [ThreadDomain.Software]: { label: "Software", oracle: "AbstractDomainOracle" },
  [ThreadDomain.PowerRMS]: { label: "PowerRMS", oracle: "DynamicSimulationOracle" },
  [ThreadDomain.PowerEMT]: { label: "PowerEMT", oracle: "DynamicSimulationOracle" },
};

const EXT_TO_LANG: Array<{ ext: string; lang: string; domain: ThreadDomain }> = [
  { ext: ".sysml", lang: "sysml", domain: ThreadDomain.SysML2 },
  { ext: ".kerml", lang: "sysml", domain: ThreadDomain.SysML2 },
  { ext: ".mo", lang: "modelica", domain: ThreadDomain.Modelica },
  { ext: ".scad", lang: "scad", domain: ThreadDomain.CAD },
  { ext: ".inp", lang: "fea", domain: ThreadDomain.FEA },
  { ext: ".bdf", lang: "fea", domain: ThreadDomain.FEA },
  { ext: ".cfd", lang: "cfd", domain: ThreadDomain.CFD },
  { ext: ".foam", lang: "cfd", domain: ThreadDomain.CFD },
  { ext: ".urdf", lang: "urdf", domain: ThreadDomain.CAD },
  { ext: ".step", lang: "step", domain: ThreadDomain.GDT },
  { ext: ".stp", lang: "step", domain: ThreadDomain.GDT },
  { ext: ".reqif", lang: "reqif", domain: ThreadDomain.Requirements },
  { ext: ".sp", lang: "spice", domain: ThreadDomain.Modelica },
  { ext: ".raw", lang: "psse", domain: ThreadDomain.PowerRMS },
  { ext: ".dyr", lang: "psse", domain: ThreadDomain.PowerRMS },
  { ext: ".seq", lang: "psse", domain: ThreadDomain.PowerRMS },
  { ext: ".cgmes", lang: "cgmes", domain: ThreadDomain.PowerRMS },
  { ext: ".pscx", lang: "pscad", domain: ThreadDomain.PowerEMT },
  { ext: ".dss", lang: "opendss", domain: ThreadDomain.PowerEMT },
  { ext: ".olr", lang: "oneliner", domain: ThreadDomain.PowerEMT },
  { ext: ".p3743", lang: "p3743", domain: ThreadDomain.PowerEMT },
  { ext: ".cfg", lang: "comtrade", domain: ThreadDomain.Telemetry },
  { ext: ".dat", lang: "comtrade", domain: ThreadDomain.Telemetry },
  { ext: ".cff", lang: "comtrade", domain: ThreadDomain.Telemetry },
  { ext: ".soe", lang: "comfede", domain: ThreadDomain.Telemetry },
  { ext: ".comfede", lang: "comfede", domain: ThreadDomain.Telemetry },
  { ext: ".cir", lang: "spice", domain: ThreadDomain.Modelica },
  { ext: ".va", lang: "verilog-a", domain: ThreadDomain.Modelica },
  { ext: ".owl", lang: "owl2", domain: ThreadDomain.Safety },
  { ext: ".omn", lang: "owl2", domain: ThreadDomain.Safety },
  { ext: ".fmu", lang: "fmu", domain: ThreadDomain.FMU },
  { ext: ".ssp", lang: "ssp", domain: ThreadDomain.FMU },
  { ext: ".oscal", lang: "oscal", domain: ThreadDomain.Verification },
  { ext: ".csv", lang: "csv", domain: ThreadDomain.Telemetry },
  { ext: ".las", lang: "las", domain: ThreadDomain.Telemetry },
  { ext: ".sbml", lang: "sbml", domain: ThreadDomain.Modelica },
  { ext: ".cellml", lang: "cellml", domain: ThreadDomain.Modelica },
  { ext: ".c", lang: "c", domain: ThreadDomain.Software },
  { ext: ".h", lang: "c", domain: ThreadDomain.Software },
  { ext: ".kicad_sch", lang: "kicad", domain: ThreadDomain.CAD },
  { ext: ".kicad_pcb", lang: "kicad", domain: ThreadDomain.CAD },
  { ext: ".dbc", lang: "can-dbc", domain: ThreadDomain.Telemetry },
  { ext: ".arxml", lang: "autosar", domain: ThreadDomain.Software },
  { ext: ".threads", lang: "threads", domain: ThreadDomain.Verification },
];

const LANG_DISPLAY_DOMAIN: Record<string, string> = {
  spice: "SPICE",
  "verilog-a": "Verilog-A",
  sbml: "SBML",
  cellml: "CellML",
  threads: "DigitalThread",
  c: "C99",
  kicad: "KiCad",
  "can-dbc": "CAN-DBC",
  autosar: "AUTOSAR",
};

export function classifyWorkspaceFile(f: GenericWorkspaceFile): {
  lang: string;
  domain: ThreadDomain;
  domainName: string;
} {
  const lower = f.fileName.toLowerCase();
  const matched = EXT_TO_LANG.find((e) => lower.endsWith(e.ext));
  const lang = f.lang && f.lang !== "txt" ? f.lang.toLowerCase() : (matched?.lang ?? "txt");
  const domain = f.threadDomain ?? matched?.domain ?? ThreadDomain.Verification;
  return {
    lang,
    domain,
    domainName: LANG_DISPLAY_DOMAIN[lang] ?? DOMAIN_META[domain]?.label ?? "Domain",
  };
}

interface UnitSpec {
  baseUnit: string;
  scale: number;
  offset?: number;
  dim: DimensionVector;
}

const DIM_RESISTANCE: DimensionVector = [2, 1, -3, -2, 0, 0, 0];
const DIM_CAPACITANCE: DimensionVector = [-2, -1, 4, 2, 0, 0, 0];
const DIM_INDUCTANCE: DimensionVector = [2, 1, -2, -2, 0, 0, 0];
const DIM_FREQUENCY: DimensionVector = [0, 0, -1, 0, 0, 0, 0];

const UNIT_TABLE: Record<string, UnitSpec> = {
  m: { baseUnit: "m", scale: 1, dim: [1, 0, 0, 0, 0, 0, 0] },
  mm: { baseUnit: "m", scale: 1e-3, dim: [1, 0, 0, 0, 0, 0, 0] },
  cm: { baseUnit: "m", scale: 1e-2, dim: [1, 0, 0, 0, 0, 0, 0] },
  um: { baseUnit: "m", scale: 1e-6, dim: [1, 0, 0, 0, 0, 0, 0] },
  km: { baseUnit: "m", scale: 1e3, dim: [1, 0, 0, 0, 0, 0, 0] },
  kg: { baseUnit: "kg", scale: 1, dim: [0, 1, 0, 0, 0, 0, 0] },
  g: { baseUnit: "kg", scale: 1e-3, dim: [0, 1, 0, 0, 0, 0, 0] },
  s: { baseUnit: "s", scale: 1, dim: [0, 0, 1, 0, 0, 0, 0] },
  ms: { baseUnit: "s", scale: 1e-3, dim: [0, 0, 1, 0, 0, 0, 0] },
  us: { baseUnit: "s", scale: 1e-6, dim: [0, 0, 1, 0, 0, 0, 0] },
  ns: { baseUnit: "s", scale: 1e-9, dim: [0, 0, 1, 0, 0, 0, 0] },
  a: { baseUnit: "A", scale: 1, dim: [0, 0, 0, 1, 0, 0, 0] },
  ma: { baseUnit: "A", scale: 1e-3, dim: [0, 0, 0, 1, 0, 0, 0] },
  ka: { baseUnit: "A", scale: 1e3, dim: [0, 0, 0, 1, 0, 0, 0] },
  k: { baseUnit: "K", scale: 1, dim: [0, 0, 0, 0, 1, 0, 0] },
  degc: { baseUnit: "K", scale: 1, offset: 273.15, dim: [0, 0, 0, 0, 1, 0, 0] },
  n: { baseUnit: "N", scale: 1, dim: [1, 1, -2, 0, 0, 0, 0] },
  kn: { baseUnit: "N", scale: 1e3, dim: [1, 1, -2, 0, 0, 0, 0] },
  mn: { baseUnit: "N", scale: 1e-3, dim: [1, 1, -2, 0, 0, 0, 0] },
  pa: { baseUnit: "Pa", scale: 1, dim: [-1, 1, -2, 0, 0, 0, 0] },
  kpa: { baseUnit: "Pa", scale: 1e3, dim: [-1, 1, -2, 0, 0, 0, 0] },
  mpa: { baseUnit: "Pa", scale: 1e6, dim: [-1, 1, -2, 0, 0, 0, 0] },
  gpa: { baseUnit: "Pa", scale: 1e9, dim: [-1, 1, -2, 0, 0, 0, 0] },
  w: { baseUnit: "W", scale: 1, dim: [2, 1, -3, 0, 0, 0, 0] },
  kw: { baseUnit: "W", scale: 1e3, dim: [2, 1, -3, 0, 0, 0, 0] },
  mw: { baseUnit: "W", scale: 1e-3, dim: [2, 1, -3, 0, 0, 0, 0] },
  v: { baseUnit: "V", scale: 1, dim: [2, 1, -3, -1, 0, 0, 0] },
  mv: { baseUnit: "V", scale: 1e-3, dim: [2, 1, -3, -1, 0, 0, 0] },
  kv: { baseUnit: "V", scale: 1e3, dim: [2, 1, -3, -1, 0, 0, 0] },
  ohm: { baseUnit: "Ohm", scale: 1, dim: DIM_RESISTANCE },
  kohm: { baseUnit: "Ohm", scale: 1e3, dim: DIM_RESISTANCE },
  mohm: { baseUnit: "Ohm", scale: 1e6, dim: DIM_RESISTANCE },
  f: { baseUnit: "F", scale: 1, dim: DIM_CAPACITANCE },
  uf: { baseUnit: "F", scale: 1e-6, dim: DIM_CAPACITANCE },
  nf: { baseUnit: "F", scale: 1e-9, dim: DIM_CAPACITANCE },
  pf: { baseUnit: "F", scale: 1e-12, dim: DIM_CAPACITANCE },
  h: { baseUnit: "H", scale: 1, dim: DIM_INDUCTANCE },
  mh: { baseUnit: "H", scale: 1e-3, dim: DIM_INDUCTANCE },
  uh: { baseUnit: "H", scale: 1e-6, dim: DIM_INDUCTANCE },
  hz: { baseUnit: "Hz", scale: 1, dim: DIM_FREQUENCY },
  khz: { baseUnit: "Hz", scale: 1e3, dim: DIM_FREQUENCY },
  mhz: { baseUnit: "Hz", scale: 1e6, dim: DIM_FREQUENCY },
  "n*m": { baseUnit: "N*m", scale: 1, dim: [2, 1, -2, 0, 0, 0, 0] },
  nm: { baseUnit: "N*m", scale: 1, dim: [2, 1, -2, 0, 0, 0, 0] },
  "n·m": { baseUnit: "N*m", scale: 1, dim: [2, 1, -2, 0, 0, 0, 0] },
};

export function normalizeValueToBaseUnit(
  value: number,
  unit: string,
): { value: number; baseUnit: string; dim?: DimensionVector } {
  const key = unit
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!key) return { value, baseUnit: "" };
  const spec = UNIT_TABLE[key];
  if (!spec) return { value, baseUnit: unit.trim() };
  const scaled = value * spec.scale + (spec.offset ?? 0);
  const cleanScaled = scaled === 0 || !Number.isFinite(scaled) ? scaled : Number(scaled.toPrecision(12));
  return {
    value: cleanScaled,
    baseUnit: spec.baseUnit,
    dim: spec.dim,
  };
}

function parseSpiceNumber(raw: string): number | undefined {
  const s = raw.trim().toLowerCase();
  const m = /^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(meg|g|k|m|u|n|p|f)?$/.exec(s);
  if (!m) return undefined;
  const base = Number.parseFloat(m[1]!);
  if (!Number.isFinite(base)) return undefined;
  const suffix = m[2];
  const scale =
    suffix === "meg"
      ? 1e6
      : suffix === "g"
        ? 1e9
        : suffix === "k"
          ? 1e3
          : suffix === "m"
            ? 1e-3
            : suffix === "u"
              ? 1e-6
              : suffix === "n"
                ? 1e-9
                : suffix === "p"
                  ? 1e-12
                  : suffix === "f"
                    ? 1e-15
                    : 1;
  return base * scale;
}

function stripCommentTrailer(token: string): string {
  return token
    .replace(/\*\/$/, "")
    .replace(/--!?>$/, "")
    .replace(/\*\)$/, "")
    .trim();
}

function lineColAtOffset(text: string, offset: number): { line: number; col: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const prefix = text.slice(0, clamped);
  const lines = prefix.split("\n");
  return {
    line: lines.length,
    col: lines[lines.length - 1]!.length + 1,
  };
}

function buildParsedThreadDirective(params: {
  fileIndex: number;
  fileName: string;
  line: number;
  kind: "@thread" | "sidecar";
  lhsRaw: string;
  direction: "->" | "<-" | "<->";
  rhsRaw: string;
  rawText: string;
}): GenericDirective | undefined {
  const { fileIndex, fileName, line, kind, lhsRaw, direction, rhsRaw, rawText } = params;
  const parsedLhs = parseThreadTargetModifiers(lhsRaw);
  const parsedRhs = parseThreadTargetModifiers(rhsRaw);
  if (!parsedLhs.target || !parsedRhs.target) return undefined;

  const toleranceRel = parsedRhs.toleranceRel ?? parsedLhs.toleranceRel;
  const toleranceAbs = parsedRhs.toleranceAbs ?? parsedLhs.toleranceAbs;
  const policy = parsedRhs.policy ?? parsedLhs.policy;
  const variant = parsedRhs.variant ?? parsedLhs.variant;
  const relation = parsedRhs.relation ?? parsedLhs.relation;

  const rollup = parsedRhs.rollup ?? parsedLhs.rollup;
  const computed = !rollup ? (parsedRhs.computed ?? parsedLhs.computed) : undefined;
  const transform = parsedRhs.transform ?? parsedLhs.transform;

  const sourceExpr = parsedLhs.rollup
    ? parsedLhs.rollup.rawExpr
    : parsedLhs.computed && !parsedRhs.computed
      ? parsedLhs.computed.rawExpr
      : parsedLhs.target;
  const targetExpr = parsedRhs.target;

  return {
    fileIndex,
    fileName,
    line,
    kind,
    sourceExpr,
    direction,
    targetExpr,
    rawText,
    ...(toleranceRel !== undefined ? { toleranceRel } : {}),
    ...(toleranceAbs !== undefined ? { toleranceAbs } : {}),
    ...(transform !== undefined ? { transform } : {}),
    ...(policy !== undefined ? { policy } : {}),
    ...(variant !== undefined ? { variant } : {}),
    ...(relation !== undefined ? { relation } : {}),
    ...(rollup !== undefined ? { rollup } : {}),
    ...(computed !== undefined ? { computed } : {}),
  };
}

function extractDirectivesFromLines(
  fileIndex: number,
  fileName: string,
  content: string,
): { directives: GenericDirective[]; unitHints: Map<string, string> } {
  const directives: GenericDirective[] = [];
  const unitHints = new Map<string, string>();
  if (fileName.toLowerCase().endsWith(".threads")) {
    return { directives, unitHints };
  }
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!;
    const lineNum = i + 1;

    const threadIdx = lineText.indexOf("@thread:");
    const portIdx = lineText.indexOf("@port_map:");
    const markerIdx = threadIdx >= 0 ? threadIdx : portIdx;
    const markerLen = threadIdx >= 0 ? "@thread:".length : "@port_map:".length;
    if (markerIdx >= 0) {
      const rest = lineText.slice(markerIdx + markerLen).trim();
      const arrow = rest.includes("<->") ? "<->" : rest.includes("->") ? "->" : rest.includes("<-") ? "<-" : undefined;
      if (arrow) {
        const arrowPos = rest.indexOf(arrow);
        const afterArrow = rest.slice(arrowPos + arrow.length).trim();
        if (threadIdx >= 0) {
          const lhsRaw = rest.slice(0, arrowPos).trim();
          const cleanedAfterArrow = stripCommentTrailer(afterArrow.replace(/(?:\*\/|--!?>|\*\)).*$/, "").trim());
          const built = buildParsedThreadDirective({
            fileIndex,
            fileName,
            line: lineNum,
            kind: "@thread",
            lhsRaw,
            direction: arrow,
            rhsRaw: cleanedAfterArrow,
            rawText: lineText.trim(),
          });
          if (built) directives.push(built);
        } else {
          const src = rest.slice(0, arrowPos).trim().split(/\s+/)[0] ?? "";
          const dst = stripCommentTrailer(afterArrow.split(/\s+/)[0] ?? "");
          if (src && dst) {
            directives.push({
              fileIndex,
              fileName,
              line: lineNum,
              kind: "@port_map",
              sourceExpr: src,
              direction: arrow,
              targetExpr: dst,
              rawText: lineText.trim(),
            });
          }
        }
      }
    }

    const meshIdx = lineText.indexOf("@mesh_source:");
    if (meshIdx >= 0) {
      const rest = stripCommentTrailer(lineText.slice(meshIdx + "@mesh_source:".length).trim());
      if (rest) {
        directives.push({
          fileIndex,
          fileName,
          line: lineNum,
          kind: "@mesh_source",
          sourceExpr: fileName,
          direction: "<-",
          targetExpr: rest,
          rawText: lineText.trim(),
        });
      }
    }

    const unitIdx = lineText.indexOf("@unit:");
    if (unitIdx >= 0) {
      const rest = stripCommentTrailer(lineText.slice(unitIdx + "@unit:".length).trim());
      const eqIdx = rest.indexOf("=");
      if (eqIdx > 0) {
        const sym = rest.slice(0, eqIdx).trim();
        const unit = rest.slice(eqIdx + 1).trim();
        if (sym && unit) unitHints.set(sym, unit);
      }
    }

    const trimmedUpper = lineText.trim().toUpperCase();
    if (trimmedUpper.startsWith("*INCLUDE")) {
      const inpPos = trimmedUpper.indexOf("INPUT=");
      if (inpPos >= 0) {
        const target = lineText
          .trim()
          .slice(inpPos + "INPUT=".length)
          .split(/[,\s]/)[0]
          ?.trim();
        if (target) {
          directives.push({
            fileIndex,
            fileName,
            line: lineNum,
            kind: "*INCLUDE",
            sourceExpr: "*INCLUDE, INPUT",
            direction: "<-",
            targetExpr: target,
            rawText: lineText.trim(),
          });
        }
      }
    }
  }

  return { directives, unitHints };
}

function extractGenericArtifact(
  file: GenericWorkspaceFile,
  index: number,
  options?: GenericDigitalThreadOptions,
): GenericExtractedArtifact {
  const { lang, domain, domainName } = classifyWorkspaceFile(file);
  const baseStem =
    file.fileName
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.[^.]+$/, "") ?? `Artifact${index}`;
  let namespaceFqn = file.namespaceFqn ?? `${domainName}::${baseStem}`;
  const parameters = new Map<string, GenericArtifactParameter>();
  const equations: GenericExtractedArtifact["equations"] = [];
  const ports: GenericArtifactPort[] = [];
  const owlAxioms: GenericExtractedArtifact["owlAxioms"] = [];
  const localIssues: GenericLocalIssue[] = [];
  let requirements: SysmlRequirement[] = [];
  let scadEval: GenericExtractedArtifact["scadEval"];
  let feaDoc: GenericExtractedArtifact["feaDoc"];
  let cfdDoc: GenericExtractedArtifact["cfdDoc"];
  let urdfDoc: GenericExtractedArtifact["urdfDoc"];
  let stepEntities: GenericExtractedArtifact["stepEntities"];

  const { directives, unitHints } = extractDirectivesFromLines(index, file.fileName, file.content);
  const providers = options?.providers;

  const addCommentMaskedAssignments = () => {
    const masked = maskCommentsPreservingOffsets(file.content);
    const lines = masked.split("\n");
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const eqIdx = line.indexOf("=");
      if (eqIdx > 0) {
        const lhs = line.slice(0, eqIdx).trim().split(/\s+/).pop() ?? "";
        const rhsRaw = line.slice(eqIdx + 1).replace(/;.*$/, "");
        const rhsTrim = rhsRaw.trim();
        const num = Number.parseFloat(rhsTrim);
        if (lhs && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(lhs) && Number.isFinite(num) && !parameters.has(lhs)) {
          const col = Math.max(1, line.indexOf(lhs) + 1);
          const rhsStartInLine = line.indexOf(rhsTrim, eqIdx + 1);
          const numMatch = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rhsTrim);
          const vStart = rhsStartInLine >= 0 ? offset + rhsStartInLine : undefined;
          const vEnd = vStart !== undefined && numMatch ? vStart + numMatch[0]!.length : undefined;
          parameters.set(lhs, {
            name: lhs,
            fqn: `${namespaceFqn}::${lhs}`,
            value: num,
            rawValueText: rhsTrim,
            unit: unitHints.get(lhs) ?? "",
            line: i + 1,
            startCol: col,
            endCol: col + lhs.length,
            valueStart: vStart,
            valueEnd: vEnd,
          });
        }
      }
      offset += line.length + 1;
    }
  };

  if (lang === "sysml" || lang === "sysml2") {
    const cst = parseSysml2Cst(file.content);
    requirements = parseSysmlRequirements(file.content);
    const pkgMatch = /\bpackage\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(maskCommentsPreservingOffsets(file.content));
    const pkgName = requirements[0]?.packageName ?? pkgMatch?.[1];
    if (pkgName) {
      namespaceFqn = `SysML2::${pkgName}`;
    }
    for (const part of cst.partDefs) {
      for (const [attrName, rawVal] of Object.entries(part.attributes)) {
        const bracketOpen = rawVal.indexOf("[");
        const bracketClose = rawVal.indexOf("]", bracketOpen + 1);
        const unitFromVal =
          bracketOpen >= 0 && bracketClose > bracketOpen ? rawVal.slice(bracketOpen + 1, bracketClose).trim() : "";
        const num = Number.parseFloat(rawVal);
        if (Number.isFinite(num)) {
          const attrSpan = part.attributeSpans?.[attrName];
          let startOff = part.span.start;
          let spanLen = attrName.length;
          if (attrSpan?.declSpan) {
            const declText = file.content.slice(attrSpan.declSpan.start, attrSpan.declSpan.end);
            const escapedName = attrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const nameMatch = new RegExp(`\\b${escapedName}\\b`).exec(declText);
            startOff = nameMatch ? attrSpan.declSpan.start + nameMatch.index : attrSpan.declSpan.start;
          } else if (attrSpan?.valueSpan) {
            startOff = attrSpan.valueSpan.start;
            spanLen = Math.max(1, attrSpan.valueSpan.end - attrSpan.valueSpan.start);
          } else if (attrSpan && "start" in attrSpan) {
            startOff = (attrSpan as { start: number }).start;
          }
          const lc = lineColAtOffset(file.content, startOff);
          const fqn = `${namespaceFqn}::${part.name}.${attrName}`;
          let valStart = attrSpan?.valueSpan?.start;
          let valEnd = attrSpan?.valueSpan?.end;
          if (valStart !== undefined && valEnd !== undefined) {
            const rawSlice = file.content.slice(valStart, valEnd);
            const numPrefix = /^(\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rawSlice);
            if (numPrefix) {
              valStart = valStart + numPrefix[1]!.length;
              valEnd = valStart + numPrefix[2]!.length;
            }
          }
          parameters.set(attrName, {
            name: attrName,
            fqn,
            value: num,
            rawValueText: rawVal,
            unit: unitHints.get(attrName) ?? unitFromVal,
            line: lc.line,
            startCol: lc.col,
            endCol: lc.col + spanLen,
            valueStart: valStart,
            valueEnd: valEnd,
          });
        }
      }
    }
    const maskedSysml = maskCommentsPreservingOffsets(file.content);
    const importedTargets: Array<{ pkg: string; line: number }> = [];
    const importRegex = /\bimport\s+([A-Za-z_][A-Za-z0-9_:]*)(?:::\*|::([A-Za-z_]\w*))?\s*;/g;
    let impMatch: RegExpExecArray | null;
    while ((impMatch = importRegex.exec(maskedSysml)) !== null) {
      const targetPkg = impMatch[1]!.replace(/::+$/, "");
      if (targetPkg) {
        importedTargets.push({ pkg: targetPkg, line: lineColAtOffset(file.content, impMatch.index).line });
      }
    }

    const findAttrLine = (attr: string, fallback: number): number => {
      const short = attr.split(/::|\./).pop() ?? attr;
      const idx = maskedSysml.indexOf(attr);
      if (idx >= 0) return lineColAtOffset(file.content, idx).line;
      const shortIdx = maskedSysml.indexOf(short);
      if (shortIdx >= 0) return lineColAtOffset(file.content, shortIdx).line;
      return fallback;
    };

    for (const req of requirements) {
      const reqLine = req.targetAttribute ? findAttrLine(req.targetAttribute, 1) : 1;
      if (req.subjectName) {
        directives.push({
          fileIndex: index,
          fileName: file.fileName,
          line: reqLine,
          kind: "subject",
          sourceExpr: req.subjectName,
          direction: "<->",
          targetExpr: req.targetAttribute,
          rawText: `subject ${req.subjectName};`,
        });
      }
      if (req.targetAttribute) {
        const attrLine = findAttrLine(req.targetAttribute, reqLine);
        if (req.targetAttribute.includes(".") || req.targetAttribute.includes("::")) {
          directives.push({
            fileIndex: index,
            fileName: file.fileName,
            line: attrLine,
            kind: "subject",
            sourceExpr: req.targetAttribute,
            direction: "<->",
            targetExpr: req.targetAttribute.replace(/\./g, "::"),
            rawText: req.expressionText ?? req.targetAttribute,
          });
        } else {
          for (const imp of importedTargets) {
            directives.push({
              fileIndex: index,
              fileName: file.fileName,
              line: attrLine > 1 ? attrLine : imp.line,
              kind: "subject",
              sourceExpr: req.targetAttribute,
              direction: "<->",
              targetExpr: `${imp.pkg}::${req.targetAttribute}`,
              rawText: `import ${imp.pkg}::*; // ${req.targetAttribute}`,
            });
          }
        }
      }
    }
  } else if (lang === "modelica") {
    const cst = parseModelicaCst(file.content);
    const threads = extractModelicaThreadAnnotations(file.content);
    if (cst.modelName && cst.modelName !== "Model") {
      namespaceFqn = `Modelica::${cst.modelName}`;
    }
    for (const comp of cst.components) {
      const fqn = `${namespaceFqn}.${comp.name}`;
      if (comp.bindingExpr !== undefined) {
        const num = Number.parseFloat(comp.bindingExpr);
        const unit = unitHints.get(comp.name) ?? comp.modifications["unit"]?.replace(/^"|"$/g, "") ?? "";
        const lc = lineColAtOffset(file.content, comp.span.start);
        parameters.set(comp.name, {
          name: comp.name,
          fqn,
          value: Number.isFinite(num) ? num : 0,
          rawValueText: comp.bindingExpr,
          unit,
          line: lc.line,
          startCol: lc.col,
          endCol: lc.col + comp.name.length,
          valueStart: comp.bindingSpan?.start,
          valueEnd: comp.bindingSpan?.end,
        });
      }
      if (comp.typeSpecifier.toLowerCase().includes("port") || comp.typeSpecifier.toLowerCase().includes("flange")) {
        ports.push({
          name: comp.name,
          kind: comp.typeSpecifier,
          line: lineColAtOffset(file.content, comp.span.start).line,
        });
      }
    }
    for (const eq of cst.equations) {
      const lc = lineColAtOffset(file.content, eq.span.start);
      const lhsParam = parameters.get(eq.lhs);
      equations.push({
        lhs: eq.lhs,
        rhs: eq.rhs,
        line: lc.line,
        unit: lhsParam?.unit ?? unitHints.get(eq.lhs) ?? "",
      });
    }
    for (const [compName, bindings] of threads.entries()) {
      const compParam = parameters.get(compName);
      for (const binding of bindings) {
        directives.push({
          fileIndex: index,
          fileName: file.fileName,
          line: binding.line ?? compParam?.line ?? 1,
          kind: "annotation(__modelscript.thread)",
          sourceExpr: compName,
          direction: binding.direction,
          targetExpr: binding.target,
          rawText: binding.rawText,
          ...(binding.toleranceRel !== undefined ? { toleranceRel: binding.toleranceRel } : {}),
          ...(binding.toleranceAbs !== undefined ? { toleranceAbs: binding.toleranceAbs } : {}),
          ...(binding.transform !== undefined ? { transform: binding.transform } : {}),
          ...(binding.policy !== undefined ? { policy: binding.policy } : {}),
          ...(binding.variant !== undefined ? { variant: binding.variant } : {}),
          ...(binding.relation !== undefined ? { relation: binding.relation } : {}),
          ...(binding.rollup !== undefined ? { rollup: binding.rollup } : {}),
          ...(binding.computed !== undefined ? { computed: binding.computed } : {}),
        });
      }
    }
  } else if (lang === "spice") {
    const lines = file.content.split("\n");
    let lineStartOffset = 0;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      const curLineStart = lineStartOffset;
      lineStartOffset += raw.length + 1;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("*")) continue;
      if (trimmed.toLowerCase().startsWith(".param")) {
        const body = trimmed.slice(".param".length).trim();
        let scanPos = raw.toLowerCase().indexOf(".param") + ".param".length;
        for (const assign of body.split(/\s+/)) {
          const eq = assign.indexOf("=");
          if (eq > 0) {
            const name = assign.slice(0, eq).trim();
            const valStr = assign.slice(eq + 1).trim();
            const parsed = parseSpiceNumber(valStr);
            const assignPos = raw.indexOf(assign, scanPos);
            if (assignPos >= 0) scanPos = assignPos + assign.length;
            if (parsed !== undefined) {
              const col = Math.max(1, raw.indexOf(name) + 1);
              const valInAssign = assign.indexOf(valStr, eq + 1);
              const valStart = assignPos >= 0 && valInAssign >= 0 ? curLineStart + assignPos + valInAssign : undefined;
              const valEnd = valStart !== undefined ? valStart + valStr.length : undefined;
              parameters.set(name, {
                name,
                fqn: `${namespaceFqn}::${name}`,
                value: parsed,
                rawValueText: valStr,
                unit: unitHints.get(name) ?? "",
                line: i + 1,
                startCol: col,
                endCol: col + name.length,
                valueStart: valStart,
                valueEnd: valEnd,
              });
            }
          }
        }
      } else {
        // Basic passive component card: e.g. R1 in out 10k  | V1 in 0 12V
        const parts = trimmed.split(/\s+/);
        if (parts.length >= 4 && /^[rclv]/i.test(parts[0]!)) {
          const devName = parts[0]!;
          const rawVal = parts[parts.length - 1]!;
          const unitGuess =
            devName[0]!.toUpperCase() === "R"
              ? "Ohm"
              : devName[0]!.toUpperCase() === "C"
                ? "F"
                : devName[0]!.toUpperCase() === "L"
                  ? "H"
                  : "V";
          const parsed = parseSpiceNumber(
            rawVal.replace(/[a-z]+$/i, (s) => (["v", "a", "ohm"].includes(s.toLowerCase()) ? "" : s)),
          );
          if (parsed !== undefined) {
            const col = Math.max(1, raw.indexOf(devName) + 1);
            const valInRaw = raw.replace(/\r$/, "").lastIndexOf(rawVal);
            const valStart = valInRaw >= 0 ? curLineStart + valInRaw : undefined;
            const valEnd = valStart !== undefined ? valStart + rawVal.length : undefined;
            parameters.set(devName, {
              name: devName,
              fqn: `${namespaceFqn}::${devName}`,
              value: parsed,
              rawValueText: rawVal,
              unit: unitHints.get(devName) ?? unitGuess,
              line: i + 1,
              startCol: col,
              endCol: col + devName.length,
              valueStart: valStart,
              valueEnd: valEnd,
            });
          }
        }
      }
    }
  } else if (lang === "scad") {
    addCommentMaskedAssignments();
    if (providers?.evaluateScad) {
      try {
        scadEval = providers.evaluateScad(file.content);
        for (const [vName, vVal] of Object.entries(scadEval.variables ?? {})) {
          if (typeof vVal === "number" && Number.isFinite(vVal)) {
            const existing = parameters.get(vName);
            if (existing) {
              existing.value = vVal;
            } else {
              parameters.set(vName, {
                name: vName,
                fqn: `${namespaceFqn}::${vName}`,
                value: vVal,
                rawValueText: String(vVal),
                unit: unitHints.get(vName) ?? "",
                line: 1,
                startCol: 1,
                endCol: Math.max(2, vName.length + 1),
              });
            }
          }
        }
        const seenPortNames = new Set<string>();
        const collectSolidTags = (
          root: unknown,
          out: Array<{ portName: string; portType: string; normal?: readonly [number, number, number] | undefined }>,
        ): void => {
          const stack: unknown[] = [root];
          while (stack.length > 0) {
            const node = stack.pop() as
              | {
                  tag?: {
                    portName?: string;
                    portType?: string;
                    normal?: readonly [number, number, number] | undefined;
                  };
                  child?: unknown;
                  left?: unknown;
                  right?: unknown;
                  children?: unknown[];
                }
              | null
              | undefined;
            if (!node || typeof node !== "object") continue;
            if (node.tag?.portName) {
              out.push({
                portName: node.tag.portName,
                portType: node.tag.portType || "port",
                normal: node.tag.normal,
              });
            }
            if (node.child) stack.push(node.child);
            if (node.left) stack.push(node.left);
            if (node.right) stack.push(node.right);
            if (Array.isArray(node.children)) {
              for (const c of node.children) stack.push(c);
            }
          }
        };
        const scadAny = scadEval as unknown as {
          solid?: unknown;
          solids?: unknown[];
          mesh?: {
            tags?: ReadonlyArray<{
              portName: string;
              portType: string;
              normal?: readonly [number, number, number] | undefined;
            }>;
          };
        };
        const collectedTags: Array<{
          portName: string;
          portType: string;
          normal?: readonly [number, number, number] | undefined;
        }> = [];
        if (scadAny.solid) collectSolidTags(scadAny.solid, collectedTags);
        if (Array.isArray(scadAny.solids)) {
          for (const s of scadAny.solids) collectSolidTags(s, collectedTags);
        }
        // Only touch lazy .mesh getter when a test mock supplies prebuilt .mesh without .solid/.solids
        const tagsSource =
          collectedTags.length > 0 || scadAny.solid != null || Array.isArray(scadAny.solids)
            ? collectedTags
            : (scadAny.mesh?.tags ?? []);
        for (const tag of tagsSource) {
          if (tag.portName && !seenPortNames.has(tag.portName)) {
            seenPortNames.add(tag.portName);
            const idxTag = file.content.indexOf(`"${tag.portName}"`);
            const line = idxTag >= 0 ? lineColAtOffset(file.content, idxTag).line : 1;
            ports.push({
              name: tag.portName,
              kind: tag.portType || "port",
              normal: tag.normal ? [tag.normal[0], tag.normal[1], tag.normal[2]] : undefined,
              line,
            });
          }
        }
      } catch {
        // Retain comment-masked parameters on partial SCAD edit
      }
    }
  } else if (lang === "fea") {
    if (providers?.InpDialect) {
      try {
        feaDoc = new providers.InpDialect().parse(file.content);
        const firstMat = Array.from(feaDoc.materials.values())[0];
        if (firstMat?.E !== undefined) {
          parameters.set("E", {
            name: "E",
            fqn: `${namespaceFqn}::E`,
            value: firstMat.E,
            rawValueText: String(firstMat.E),
            unit: unitHints.get("E") ?? "MPa",
            line: 1,
            startCol: 1,
            endCol: 2,
          });
        }
        if (firstMat?.nu !== undefined) {
          parameters.set("nu", {
            name: "nu",
            fqn: `${namespaceFqn}::nu`,
            value: firstMat.nu,
            rawValueText: String(firstMat.nu),
            unit: unitHints.get("nu") ?? "",
            line: 1,
            startCol: 1,
            endCol: 3,
          });
        }
        for (const cload of feaDoc.cloads ?? []) {
          const targetKey = String(cload.target);
          if (!parameters.has(targetKey)) {
            parameters.set(targetKey, {
              name: targetKey,
              fqn: `${namespaceFqn}::${targetKey}`,
              value: Math.abs(cload.magnitude),
              rawValueText: String(cload.magnitude),
              unit: unitHints.get(targetKey) ?? "N",
              line: cload.line ?? 1,
              startCol: 1,
              endCol: Math.max(2, targetKey.length + 1),
            });
          }
        }
      } catch {
        // Fallback to comment-masked scanner
      }
    }
    addCommentMaskedAssignments();
  } else if (lang === "cfd") {
    if (providers?.OpenFoamDialect) {
      try {
        cfdDoc = new providers.OpenFoamDialect().parse(file.content);
        const geom =
          cfdDoc.directives instanceof Map ? cfdDoc.directives.get("geometry") : cfdDoc.directives["geometry"];
        if (typeof geom === "string" && geom.trim()) {
          directives.push({
            fileIndex: index,
            fileName: file.fileName,
            line: 1,
            kind: "geometry",
            sourceExpr: file.fileName,
            direction: "<-",
            targetExpr: geom.trim(),
            rawText: `geometry ${geom.trim()};`,
          });
        }
      } catch {
        // Fallback
      }
    }
    addCommentMaskedAssignments();
  } else if (lang === "urdf") {
    const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const findUrdfAttrSpan = (
      tagKind: "link" | "joint",
      elemName: string,
      childAttrRegex: RegExp,
    ): { line: number; startCol: number; endCol: number; valueStart?: number; valueEnd?: number } => {
      const openRe = new RegExp(`<${tagKind}\\b[^>]*\\bname\\s*=\\s*["']${escRe(elemName)}["'][^>]*>`, "i");
      const openMatch = openRe.exec(file.content);
      if (openMatch) {
        const searchStart = openMatch.index + openMatch[0].length;
        const closeIdx = file.content.indexOf(`</${tagKind}>`, searchStart);
        const slice = closeIdx >= 0 ? file.content.slice(searchStart, closeIdx) : file.content.slice(searchStart);
        const attrMatch = childAttrRegex.exec(slice);
        if (attrMatch && attrMatch[2] !== undefined) {
          const valIdxInMatch = attrMatch[0].lastIndexOf(attrMatch[2]);
          if (valIdxInMatch >= 0) {
            const valueStart = searchStart + attrMatch.index + valIdxInMatch;
            const valueEnd = valueStart + attrMatch[2].length;
            const lc = lineColAtOffset(file.content, valueStart);
            return { line: lc.line, startCol: lc.col, endCol: lc.col + attrMatch[2].length, valueStart, valueEnd };
          }
        }
      }
      return { line: 1, startCol: 1, endCol: elemName.length + 6 };
    };
    if (providers?.parseUrdf) {
      try {
        urdfDoc = providers.parseUrdf(file.content);
        for (const [linkName, link] of urdfDoc.links.entries()) {
          if (link.inertial?.mass !== undefined) {
            const span = findUrdfAttrSpan("link", linkName, /<mass\b[^>]*\bvalue\s*=\s*(["'])([^"']+)\1/i);
            parameters.set(`${linkName}.mass`, {
              name: `${linkName}.mass`,
              fqn: `${namespaceFqn}::${linkName}.mass`,
              value: link.inertial.mass,
              rawValueText: String(link.inertial.mass),
              unit: unitHints.get(`${linkName}.mass`) ?? "kg",
              line: span.line,
              startCol: span.startCol,
              endCol: span.endCol,
              valueStart: span.valueStart,
              valueEnd: span.valueEnd,
            });
          }
        }
        for (const [jointName, joint] of urdfDoc.joints.entries()) {
          if (joint.limits?.effort !== undefined) {
            const span = findUrdfAttrSpan("joint", jointName, /<limit\b[^>]*\beffort\s*=\s*(["'])([^"']+)\1/i);
            parameters.set(`${jointName}.effort`, {
              name: `${jointName}.effort`,
              fqn: `${namespaceFqn}::${jointName}.effort`,
              value: joint.limits.effort,
              rawValueText: String(joint.limits.effort),
              unit: unitHints.get(`${jointName}.effort`) ?? "N*m",
              line: span.line,
              startCol: span.startCol,
              endCol: span.endCol,
              valueStart: span.valueStart,
              valueEnd: span.valueEnd,
            });
          }
        }
      } catch {
        // Fallback
      }
    }
    addCommentMaskedAssignments();
  } else if (lang === "step") {
    const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (providers?.scanStepEntities) {
      try {
        stepEntities = providers.scanStepEntities(file.content);
        const isLargeStep = file.content.length > 262_144;
        for (const ent of stepEntities) {
          const rawFirstArg = ent.args.split(",")[0]?.trim() ?? "";
          const firstArg = Number.parseFloat(rawFirstArg);
          if (Number.isFinite(firstArg)) {
            const startOff = (ent as { startOffset?: number }).startOffset;
            const searchChunk =
              typeof startOff === "number" && startOff >= 0
                ? file.content.slice(startOff, Math.min(file.content.length, startOff + 512))
                : isLargeStep
                  ? ""
                  : file.content;
            const chunkBase = typeof startOff === "number" && startOff >= 0 ? startOff : 0;
            const entRe = new RegExp(`${escRe(ent.id)}\\s*=\\s*[A-Z0-9_]+\\s*\\(\\s*([^,)\\s]+)`, "i");
            const entMatch = searchChunk ? entRe.exec(searchChunk) : null;
            let valueStart: number | undefined;
            let valueEnd: number | undefined;
            let line = 1;
            let startCol = 1;
            let endCol = ent.id.length + 1;
            if (entMatch && entMatch[1] !== undefined) {
              const argIdx = entMatch[0].lastIndexOf(entMatch[1]);
              if (argIdx >= 0) {
                valueStart = chunkBase + entMatch.index + argIdx;
                valueEnd = valueStart + entMatch[1].length;
                if (!isLargeStep) {
                  const lc = lineColAtOffset(file.content, valueStart);
                  line = lc.line;
                  startCol = lc.col;
                  endCol = lc.col + entMatch[1].length;
                }
              }
            }
            parameters.set(ent.id, {
              name: ent.id,
              fqn: `${namespaceFqn}::${ent.id}`,
              value: firstArg,
              rawValueText: rawFirstArg || String(firstArg),
              unit: unitHints.get(ent.id) ?? "mm",
              line,
              startCol,
              endCol,
              valueStart,
              valueEnd,
            });
          }
        }
      } catch {
        // Fallback
      }
    }
    addCommentMaskedAssignments();
  } else if (lang === "reqif") {
    // Parse XML attribute values (<ATTRIBUTE-VALUE-... THE-VALUE="..."/>) & scalar assignments
    const attrRegex = /<ATTRIBUTE-VALUE-[A-Z]+\s+[^>]*THE-VALUE="(-?\d+(?:\.\d+)?)"[^>]*>/gi;
    let m: RegExpExecArray | null;
    let idxReq = 0;
    while ((m = attrRegex.exec(file.content)) !== null) {
      const val = Number.parseFloat(m[1]!);
      if (Number.isFinite(val)) {
        const tvToken = `THE-VALUE="${m[1]!}"`;
        const tvPos = m[0].indexOf(tvToken);
        const valueStart = tvPos >= 0 ? m.index + tvPos + 'THE-VALUE="'.length : undefined;
        const valueEnd = valueStart !== undefined ? valueStart + m[1]!.length : undefined;
        const lc = lineColAtOffset(file.content, valueStart ?? m.index);
        const name = `req_val_${++idxReq}`;
        parameters.set(name, {
          name,
          fqn: `${namespaceFqn}::${name}`,
          value: val,
          rawValueText: m[1]!,
          unit: unitHints.get(name) ?? "",
          line: lc.line,
          startCol: lc.col,
          endCol: lc.col + m[1]!.length,
          valueStart,
          valueEnd,
        });
      }
    }
    addCommentMaskedAssignments();
  } else if (lang === "owl2") {
    const lines = file.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      const subMatch = /^SubClassOf\(\s*([^\s)]+)\s+([^\s)]+)\s*\)/.exec(trimmed);
      if (subMatch) {
        owlAxioms.push({ kind: "subClassOf", sub: subMatch[1]!, sup: subMatch[2]!, line: i + 1 });
      }
      const disjMatch = /^DisjointClasses\(\s*([^)]+)\)/.exec(trimmed);
      if (disjMatch) {
        const classes = disjMatch[1]!.trim().split(/\s+/);
        for (let a = 0; a < classes.length; a++) {
          for (let b = a + 1; b < classes.length; b++) {
            owlAxioms.push({ kind: "disjoint", clsA: classes[a]!, clsB: classes[b]!, line: i + 1 });
          }
        }
      }
      const typeMatch = /^ClassAssertion\(\s*([^\s)]+)\s+([^\s)]+)\s*\)/.exec(trimmed);
      if (typeMatch) {
        owlAxioms.push({ kind: "type", cls: typeMatch[1]!, individual: typeMatch[2]!, line: i + 1 });
      }
    }
  } else if (lang === "threads") {
    const lines = file.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
      const arrow = trimmed.includes("<->")
        ? "<->"
        : trimmed.includes("->")
          ? "->"
          : trimmed.includes("<-")
            ? "<-"
            : undefined;
      if (!arrow) continue;
      const arrowPos = trimmed.indexOf(arrow);
      const lhsRaw = trimmed.slice(0, arrowPos).trim();
      const rhsRaw = trimmed.slice(arrowPos + arrow.length).trim();
      if (!lhsRaw || !rhsRaw) continue;
      const built = buildParsedThreadDirective({
        fileIndex: index,
        fileName: file.fileName,
        line: i + 1,
        kind: "sidecar",
        lhsRaw,
        direction: arrow,
        rhsRaw,
        rawText: trimmed,
      });
      if (built) directives.push(built);
    }
  } else if (lang === "c") {
    const masked = maskCommentsPreservingOffsets(file.content);
    const maskedLines = masked.split("\n");
    const rawLines = file.content.split("\n");
    let offset = 0;

    const inferUnitFromComment = (rawLine: string, name: string): string => {
      const hint = unitHints.get(name);
      if (hint) return hint;
      const commentMatch = /(?:\/\/|\/\*)\s*\[?([A-Za-z0-9*·]+)\]?\s*(?:\*\/)?$/.exec(rawLine.trim());
      if (commentMatch) {
        const cand = commentMatch[1]!;
        if (UNIT_TABLE[cand.toLowerCase()]) return cand;
      }
      return "";
    };

    for (let i = 0; i < maskedLines.length; i++) {
      const line = maskedLines[i]!;
      const rawLine = rawLines[i] ?? line;
      const defMatch =
        /^\s*#define\s+([A-Za-z_][A-Za-z0-9_]*)\s+(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:[fFuUlL]*)\b/.exec(line);
      const constMatch =
        !defMatch &&
        /^\s*(?:static\s+)?const\s+(?:double|float|int(?:8|16|32|64)?_t|uint(?:8|16|32|64)?_t|int|long|unsigned)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:[fFuUlL]*)\s*;/.exec(
          line,
        );
      const m = defMatch || constMatch;
      if (m) {
        const name = m[1]!;
        const numStr = m[2]!;
        const val = Number.parseFloat(numStr);
        if (Number.isFinite(val) && !parameters.has(name)) {
          const nameCol = Math.max(1, line.indexOf(name) + 1);
          const valIdx = line.indexOf(numStr, nameCol - 1 + name.length);
          const vStart = valIdx >= 0 ? offset + valIdx : undefined;
          const vEnd = vStart !== undefined ? vStart + numStr.length : undefined;
          parameters.set(name, {
            name,
            fqn: `${namespaceFqn}::${name}`,
            value: val,
            rawValueText: numStr,
            unit: inferUnitFromComment(rawLine, name),
            line: i + 1,
            startCol: nameCol,
            endCol: nameCol + name.length,
            valueStart: vStart,
            valueEnd: vEnd,
          });
        }
      }
      offset += line.length + 1;
    }

    // Formal bit-vector & hardware-interlock checks for C firmware safety shields
    const deadTime = parameters.get("DEADTIME_NS");
    if (deadTime && deadTime.value <= 0) {
      localIssues.push({
        code: "C_HBRIDGE_SHOOT_THROUGH",
        message: `H-bridge shoot-through hazard: 'DEADTIME_NS' is ${deadTime.value} ns (must be > 0 ns).`,
        line: deadTime.line,
        startCol: deadTime.startCol,
        endCol: deadTime.endCol,
        theoryName: "ConstraintTheoryOracle",
        culprit: deadTime.fqn,
      });
    }
    const tauMaxRaw = parameters.get("TAU_MAX_RAW");
    if (tauMaxRaw && /\(\s*int16_t\s*\)/.test(masked) && tauMaxRaw.value > 32767) {
      localIssues.push({
        code: "BITVECTOR_INT16_OVERFLOW",
        message: `Signed 16-bit torque wraparound: 'TAU_MAX_RAW' (${tauMaxRaw.value}) exceeds INT16_MAX (32767) before (int16_t) cast.`,
        line: tauMaxRaw.line,
        startCol: tauMaxRaw.startCol,
        endCol: tauMaxRaw.endCol,
        theoryName: "BitVectorTheoryOracle",
        culprit: tauMaxRaw.fqn,
      });
    }
    addCommentMaskedAssignments();
  } else if (lang === "kicad") {
    const parseKiCadValue = (ref: string, rawVal: string): { value: number; unit: string } | undefined => {
      const trimmed = rawVal.trim();
      const m =
        /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*(meg|M|k|m|u|n|p)?\s*(Ohm|V|A|F|H|ns|us|ms|s|Hz|kHz|MHz)?$/i.exec(
          trimmed,
        );
      if (!m) return undefined;
      const base = Number.parseFloat(m[1]!);
      if (!Number.isFinite(base)) return undefined;
      const prefix = m[2] ?? "";
      const rawUnit = m[3] ?? "";
      const prefixLower = prefix.toLowerCase();
      // Handle explicit time units like "500ns" without double-scaling
      if (rawUnit && /^(ns|us|ms|s|khz|mhz|hz)$/i.test(rawUnit) && !prefix) {
        return { value: base, unit: rawUnit };
      }
      const scale =
        prefix === "M" || prefixLower === "meg"
          ? 1e6
          : prefixLower === "k"
            ? 1e3
            : prefix === "m"
              ? 1e-3
              : prefixLower === "u"
                ? 1e-6
                : prefixLower === "n"
                  ? 1e-9
                  : prefixLower === "p"
                    ? 1e-12
                    : 1;
      let unit = rawUnit;
      if (!unit) {
        const rUpper = ref.toUpperCase();
        if (rUpper.startsWith("R")) unit = "Ohm";
        else if (rUpper.startsWith("C")) unit = "F";
        else if (rUpper.startsWith("L")) unit = "H";
        else if (rUpper.startsWith("V")) unit = "V";
      }
      return { value: Number((base * scale).toPrecision(12)), unit };
    };

    // Walk `(symbol ...)` and `(footprint ...)` blocks to extract (Reference, Value) pairs
    const blockStartRe = /\(\s*(?:symbol|footprint)\b/g;
    let bm: RegExpExecArray | null;
    while ((bm = blockStartRe.exec(file.content)) !== null) {
      let depth = 0;
      let endIdx = bm.index;
      for (let k = bm.index; k < file.content.length; k++) {
        const ch = file.content[k];
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) {
            endIdx = k + 1;
            break;
          }
        }
      }
      const block = file.content.slice(bm.index, endIdx);
      const refMatch = /\(property\s+"Reference"\s+"([^"]+)"/.exec(block);
      const valMatch = /\(property\s+"Value"\s+"([^"]+)"/.exec(block);
      if (refMatch && valMatch) {
        const refName = refMatch[1]!.trim();
        const rawVal = valMatch[1]!.trim();
        const parsed = parseKiCadValue(refName, rawVal);
        if (parsed && !parameters.has(refName)) {
          const valLiteralOffset = bm.index + valMatch.index + valMatch[0].lastIndexOf(`"${valMatch[1]!}"`) + 1;
          const lc = lineColAtOffset(file.content, valLiteralOffset);
          parameters.set(refName, {
            name: refName,
            fqn: `${namespaceFqn}::${refName}`,
            value: parsed.value,
            rawValueText: rawVal,
            unit: unitHints.get(refName) ?? parsed.unit,
            line: lc.line,
            startCol: lc.col,
            endCol: lc.col + rawVal.length,
            valueStart: valLiteralOffset,
            valueEnd: valLiteralOffset + rawVal.length,
          });
        }
      }
    }
  } else if (lang === "can-dbc" || lang === "dbc") {
    const lines = file.content.split("\n");
    let offset = 0;
    const msgNameById = new Map<number, string>();
    const boRegex = /^\s*BO_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/;
    const baCycleRegex = /^\s*BA_\s+"GenMsgCycleTime"\s+BO_\s+(\d+)\s+(-?\d+(?:\.\d+)?)\s*;?/;
    const sgRegex =
      /^\s*SG_\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(?:M|m\d+))?\s*:\s*(\d+)\|(\d+)@([01])([+-])\s*\(\s*([^,)\s]+)\s*,\s*([^)\s]+)\s*\)\s*\[\s*([^|\s]+)\s*\|\s*([^\]]+)\s*\]\s*"([^"]*)"/;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const boMatch = boRegex.exec(line);
      if (boMatch) {
        const msgId = Number.parseInt(boMatch[1]!, 10);
        const msgName = boMatch[2]!;
        if (Number.isFinite(msgId)) {
          msgNameById.set(msgId, msgName);
        }
      }
      const baMatch = baCycleRegex.exec(line);
      if (baMatch) {
        const msgId = Number.parseInt(baMatch[1]!, 10);
        const cycleRaw = baMatch[2]!;
        const cycleMs = Number.parseFloat(cycleRaw);
        const msgName = msgNameById.get(msgId);
        if (msgName && Number.isFinite(cycleMs)) {
          const valRel = line.lastIndexOf(cycleRaw);
          const vStart = valRel >= 0 ? offset + valRel : undefined;
          const vEnd = vStart !== undefined ? vStart + cycleRaw.length : undefined;
          const col = valRel >= 0 ? valRel + 1 : 1;
          parameters.set(`${msgName}_cycle_ms`, {
            name: `${msgName}_cycle_ms`,
            fqn: `${namespaceFqn}::${msgName}_cycle_ms`,
            value: cycleMs,
            rawValueText: cycleRaw,
            unit: "ms",
            line: i + 1,
            startCol: col,
            endCol: col + cycleRaw.length,
            valueStart: vStart,
            valueEnd: vEnd,
          });
          parameters.set(`${msgName}_cycle_s`, {
            name: `${msgName}_cycle_s`,
            fqn: `${namespaceFqn}::${msgName}_cycle_s`,
            value: cycleMs / 1000,
            rawValueText: String(cycleMs / 1000),
            unit: "s",
            line: i + 1,
            startCol: col,
            endCol: col + cycleRaw.length,
          });
        }
      }
      const m = sgRegex.exec(line);
      if (m) {
        const sigName = m[1]!;
        const bits = Number.parseInt(m[3]!, 10);
        const isSigned = m[5] === "-";
        const scaleStr = m[6]!;
        const offsetStr = m[7]!;
        const minStr = m[8]!;
        const maxStr = m[9]!;
        const unit = m[10] ?? "";
        const scaleVal = Number.parseFloat(scaleStr);
        const offsetVal = Number.parseFloat(offsetStr);
        const minVal = Number.parseFloat(minStr);
        const maxVal = Number.parseFloat(maxStr);

        const sigCol = Math.max(1, line.indexOf(sigName) + 1);
        const scaleRel = line.indexOf(`(${scaleStr}`);
        const scaleStart = scaleRel >= 0 ? offset + scaleRel + 1 : undefined;
        const scaleEnd = scaleStart !== undefined ? scaleStart + scaleStr.length : undefined;
        const scaleCol = scaleRel >= 0 ? scaleRel + 2 : sigCol;

        const bitMin = isSigned ? -Math.pow(2, bits - 1) : 0;
        const bitMax = isSigned ? Math.pow(2, bits - 1) - 1 : Math.pow(2, bits) - 1;
        const effOffset = Number.isFinite(offsetVal) ? offsetVal : 0;

        if (Number.isFinite(scaleVal)) {
          parameters.set(`${sigName}_scale`, {
            name: `${sigName}_scale`,
            fqn: `${namespaceFqn}::${sigName}_scale`,
            value: scaleVal,
            rawValueText: scaleStr,
            unit: "",
            line: i + 1,
            startCol: scaleCol,
            endCol: scaleCol + scaleStr.length,
            valueStart: scaleStart,
            valueEnd: scaleEnd,
          });
          const physMin = bitMin * scaleVal + effOffset;
          const physMax = bitMax * scaleVal + effOffset;
          parameters.set(`${sigName}_phys_min`, {
            name: `${sigName}_phys_min`,
            fqn: `${namespaceFqn}::${sigName}_phys_min`,
            value: physMin,
            rawValueText: String(physMin),
            unit,
            line: i + 1,
            startCol: sigCol,
            endCol: sigCol + sigName.length,
          });
          parameters.set(`${sigName}_phys_max`, {
            name: `${sigName}_phys_max`,
            fqn: `${namespaceFqn}::${sigName}_phys_max`,
            value: physMax,
            rawValueText: String(physMax),
            unit,
            line: i + 1,
            startCol: sigCol,
            endCol: sigCol + sigName.length,
          });
        }
        if (Number.isFinite(offsetVal)) {
          parameters.set(`${sigName}_offset`, {
            name: `${sigName}_offset`,
            fqn: `${namespaceFqn}::${sigName}_offset`,
            value: offsetVal,
            rawValueText: offsetStr,
            unit,
            line: i + 1,
            startCol: sigCol,
            endCol: sigCol + sigName.length,
          });
        }
        if (Number.isFinite(minVal)) {
          parameters.set(`${sigName}_min`, {
            name: `${sigName}_min`,
            fqn: `${namespaceFqn}::${sigName}_min`,
            value: minVal,
            rawValueText: minStr,
            unit,
            line: i + 1,
            startCol: sigCol,
            endCol: sigCol + sigName.length,
          });
        }
        if (Number.isFinite(maxVal)) {
          parameters.set(`${sigName}_max`, {
            name: `${sigName}_max`,
            fqn: `${namespaceFqn}::${sigName}_max`,
            value: maxVal,
            rawValueText: maxStr,
            unit,
            line: i + 1,
            startCol: sigCol,
            endCol: sigCol + sigName.length,
          });
          parameters.set(sigName, {
            name: sigName,
            fqn: `${namespaceFqn}::${sigName}`,
            value: maxVal,
            rawValueText: maxStr,
            unit,
            line: i + 1,
            startCol: sigCol,
            endCol: sigCol + sigName.length,
          });
        }
        parameters.set(`${sigName}_bits`, {
          name: `${sigName}_bits`,
          fqn: `${namespaceFqn}::${sigName}_bits`,
          value: bits,
          rawValueText: String(bits),
          unit: "",
          line: i + 1,
          startCol: sigCol,
          endCol: sigCol + sigName.length,
        });

        // Validate DBC bit-width representability and physical range ordering
        if (Number.isFinite(minVal) && Number.isFinite(maxVal) && minVal > maxVal) {
          localIssues.push({
            code: "DBC_INVERTED_RANGE",
            message: `CAN signal '${sigName}' has inverted physical range [${minVal}|${maxVal}].`,
            line: i + 1,
            startCol: sigCol,
            endCol: sigCol + sigName.length,
            theoryName: "ConstraintTheoryOracle",
            culprit: `${namespaceFqn}::${sigName}`,
          });
        } else if (
          Number.isFinite(scaleVal) &&
          scaleVal > 0 &&
          Number.isFinite(minVal) &&
          Number.isFinite(maxVal) &&
          !(minVal === 0 && maxVal === 0)
        ) {
          const rawMin = (minVal - effOffset) / scaleVal;
          const rawMax = (maxVal - effOffset) / scaleVal;
          if (rawMin < bitMin - 1e-6 || rawMax > bitMax + 1e-6) {
            localIssues.push({
              code: "BITVECTOR_DBC_OVERFLOW",
              message: `CAN signal '${sigName}' physical range [${minVal}|${maxVal}] at scale ${scaleVal} requires raw [${rawMin.toFixed(1)}, ${rawMax.toFixed(1)}], exceeding ${bits}-bit ${isSigned ? "signed" : "unsigned"} bounds [${bitMin}, ${bitMax}].`,
              line: i + 1,
              startCol: scaleCol,
              endCol: scaleCol + scaleStr.length,
              theoryName: "BitVectorTheoryOracle",
              culprit: `${namespaceFqn}::${sigName}_scale`,
            });
          }
        }
      }
      offset += line.length + 1;
    }
  } else if (lang === "autosar" || lang === "arxml") {
    const content = file.content;
    const setXmlParam = (name: string, rawVal: string, val: number, valueStart: number, unit: string) => {
      const lc = lineColAtOffset(content, valueStart);
      parameters.set(name, {
        name,
        fqn: `${namespaceFqn}::${name}`,
        value: val,
        rawValueText: rawVal,
        unit: unitHints.get(name) ?? unit,
        line: lc.line,
        startCol: lc.col,
        endCol: lc.col + rawVal.length,
        valueStart,
        valueEnd: valueStart + rawVal.length,
      });
    };

    const timingByRunnable = new Map<string, { eventName: string; period: number }>();

    // 1. <TIMING-EVENT> -> <SHORT-NAME> + <PERIOD>
    const teRe = /<TIMING-EVENT\b[^>]*>([\s\S]*?)<\/TIMING-EVENT>/gi;
    let teMatch: RegExpExecArray | null;
    while ((teMatch = teRe.exec(content)) !== null) {
      const body = teMatch[1] ?? "";
      const snMatch = /<SHORT-NAME>\s*([^<\s]+)\s*<\/SHORT-NAME>/i.exec(body);
      const periodMatch = /<PERIOD>\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*<\/PERIOD>/i.exec(body);
      const startRefMatch = /<START-ON-EVENT-REF[^>]*>\s*([^<\s]+)\s*<\/START-ON-EVENT-REF>/i.exec(body);
      if (snMatch && periodMatch) {
        const teName = snMatch[1]!;
        const rawPeriod = periodMatch[1]!;
        const periodVal = Number.parseFloat(rawPeriod);
        if (Number.isFinite(periodVal)) {
          const valIdxInBody = periodMatch.index + periodMatch[0].indexOf(rawPeriod);
          const valueStart = teMatch.index + teMatch[0].indexOf(body) + valIdxInBody;
          setXmlParam(`${teName}_period`, rawPeriod, periodVal, valueStart, "s");
          if (startRefMatch) {
            const runnableLeaf = startRefMatch[1]!.split("/").pop() ?? startRefMatch[1]!;
            timingByRunnable.set(runnableLeaf, { eventName: teName, period: periodVal });
          }
        }
      }
    }

    // 2. <RUNNABLE-ENTITY> -> <SHORT-NAME> + <MINIMUM-START-INTERVAL> / <EXECUTION-TIME-WCET>
    const runRe = /<RUNNABLE-ENTITY\b[^>]*>([\s\S]*?)<\/RUNNABLE-ENTITY>/gi;
    let runMatch: RegExpExecArray | null;
    while ((runMatch = runRe.exec(content)) !== null) {
      const body = runMatch[1] ?? "";
      const snMatch = /<SHORT-NAME>\s*([^<\s]+)\s*<\/SHORT-NAME>/i.exec(body);
      const msiMatch =
        /<(?:MINIMUM-START-INTERVAL|EXECUTION-TIME-WCET)>\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*<\/(?:MINIMUM-START-INTERVAL|EXECUTION-TIME-WCET)>/i.exec(
          body,
        );
      if (snMatch && msiMatch) {
        const rName = snMatch[1]!;
        const rawMsi = msiMatch[1]!;
        const msiVal = Number.parseFloat(rawMsi);
        if (Number.isFinite(msiVal)) {
          const valIdxInBody = msiMatch.index + msiMatch[0].indexOf(rawMsi);
          const valueStart = runMatch.index + runMatch[0].indexOf(body) + valIdxInBody;
          setXmlParam(`${rName}_msi`, rawMsi, msiVal, valueStart, "s");
          const lc = lineColAtOffset(content, valueStart);
          const linkedTe = timingByRunnable.get(rName);
          if (msiVal < 0) {
            localIssues.push({
              code: "AUTOSAR_WCET_OVERRUN",
              message: `AUTOSAR runnable '${rName}' has negative execution/MSI bound (${msiVal} s).`,
              line: lc.line,
              startCol: lc.col,
              endCol: lc.col + rawMsi.length,
              theoryName: "WCETTheoryOracle",
              culprit: `${namespaceFqn}::${rName}_msi`,
            });
          } else if (linkedTe && linkedTe.period > 0 && msiVal > linkedTe.period) {
            localIssues.push({
              code: "AUTOSAR_WCET_OVERRUN",
              message: `AUTOSAR runnable '${rName}' WCET/MSI (${(msiVal * 1000).toFixed(1)} ms) exceeds timing event '${linkedTe.eventName}' period (${(linkedTe.period * 1000).toFixed(1)} ms).`,
              line: lc.line,
              startCol: lc.col,
              endCol: lc.col + rawMsi.length,
              theoryName: "WCETTheoryOracle",
              culprit: `${namespaceFqn}::${rName}_msi`,
            });
          }
        }
      }
    }

    // 3. <DATA-CONSTR> -> <LOWER-LIMIT> & <UPPER-LIMIT>
    const dcRe = /<DATA-CONSTR\b[^>]*>([\s\S]*?)<\/DATA-CONSTR>/gi;
    let dcMatch: RegExpExecArray | null;
    while ((dcMatch = dcRe.exec(content)) !== null) {
      const body = dcMatch[1] ?? "";
      const bodyOffset = dcMatch.index + dcMatch[0].indexOf(body);
      const snMatch = /<SHORT-NAME>\s*([^<\s]+)\s*<\/SHORT-NAME>/i.exec(body);
      if (!snMatch) continue;
      const dcName = snMatch[1]!;
      const lowMatch = /<LOWER-LIMIT[^>]*>\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*<\/LOWER-LIMIT>/i.exec(body);
      if (lowMatch) {
        const rawLow = lowMatch[1]!;
        const lowVal = Number.parseFloat(rawLow);
        if (Number.isFinite(lowVal)) {
          const vStart = bodyOffset + lowMatch.index + lowMatch[0].indexOf(rawLow);
          setXmlParam(`${dcName}_min`, rawLow, lowVal, vStart, "");
        }
      }
      const highMatch = /<UPPER-LIMIT[^>]*>\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*<\/UPPER-LIMIT>/i.exec(body);
      if (highMatch) {
        const rawHigh = highMatch[1]!;
        const highVal = Number.parseFloat(rawHigh);
        if (Number.isFinite(highVal)) {
          const vStart = bodyOffset + highMatch.index + highMatch[0].indexOf(rawHigh);
          setXmlParam(`${dcName}_max`, rawHigh, highVal, vStart, "");
        }
      }
    }

    // 4. <COMPU-METHOD> -> <COMPU-NUMERATOR> (<V>offset</V><V>scale</V>) & <COMPU-DENOMINATOR>
    const cmRe = /<COMPU-METHOD\b[^>]*>([\s\S]*?)<\/COMPU-METHOD>/gi;
    let cmMatch: RegExpExecArray | null;
    while ((cmMatch = cmRe.exec(content)) !== null) {
      const body = cmMatch[1] ?? "";
      const bodyOffset = cmMatch.index + cmMatch[0].indexOf(body);
      const snMatch = /<SHORT-NAME>\s*([^<\s]+)\s*<\/SHORT-NAME>/i.exec(body);
      if (!snMatch) continue;
      const cmName = snMatch[1]!;
      const numBlock = /<COMPU-NUMERATOR>([\s\S]*?)<\/COMPU-NUMERATOR>/i.exec(body);
      if (numBlock) {
        const numBody = numBlock[1] ?? "";
        const numOffset = bodyOffset + numBlock.index + numBlock[0].indexOf(numBody);
        const vRe = /<V>\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*<\/V>/gi;
        const vMatches: Array<{ raw: string; val: number; start: number }> = [];
        let vm: RegExpExecArray | null;
        while ((vm = vRe.exec(numBody)) !== null) {
          const val = Number.parseFloat(vm[1]!);
          if (Number.isFinite(val)) {
            vMatches.push({
              raw: vm[1]!,
              val,
              start: numOffset + vm.index + vm[0].indexOf(vm[1]!),
            });
          }
        }
        let denom = 1;
        const denBlock =
          /<COMPU-DENOMINATOR>[\s\S]*?<V>\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*<\/V>[\s\S]*?<\/COMPU-DENOMINATOR>/i.exec(
            body,
          );
        if (denBlock) {
          const dVal = Number.parseFloat(denBlock[1]!);
          if (Number.isFinite(dVal) && dVal !== 0) denom = dVal;
        }
        if (vMatches.length >= 2) {
          const off = vMatches[0]!;
          const scl = vMatches[1]!;
          setXmlParam(`${cmName}_offset`, off.raw, off.val / denom, off.start, "");
          setXmlParam(`${cmName}_scale`, scl.raw, scl.val / denom, scl.start, "");
        } else if (vMatches.length === 1) {
          const scl = vMatches[0]!;
          setXmlParam(`${cmName}_scale`, scl.raw, scl.val / denom, scl.start, "");
        }
      }
    }

    // 5. <I-SIGNAL> -> <SHORT-NAME> + <LENGTH>
    const isigRe = /<I-SIGNAL\b[^>]*>([\s\S]*?)<\/I-SIGNAL>/gi;
    let isigMatch: RegExpExecArray | null;
    while ((isigMatch = isigRe.exec(content)) !== null) {
      const body = isigMatch[1] ?? "";
      const bodyOffset = isigMatch.index + isigMatch[0].indexOf(body);
      const snMatch = /<SHORT-NAME>\s*([^<\s]+)\s*<\/SHORT-NAME>/i.exec(body);
      const lenMatch = /<LENGTH>\s*(\d+)\s*<\/LENGTH>/i.exec(body);
      if (snMatch && lenMatch) {
        const sigName = snMatch[1]!;
        const rawLen = lenMatch[1]!;
        const lenVal = Number.parseInt(rawLen, 10);
        if (Number.isFinite(lenVal)) {
          const vStart = bodyOffset + lenMatch.index + lenMatch[0].indexOf(rawLen);
          setXmlParam(`${sigName}_bits`, rawLen, lenVal, vStart, "");
        }
      }
    }
  } else {
    addCommentMaskedAssignments();
  }

  if (file.theoryConstraints) {
    if (file.theoryConstraints.namespaceFqn) {
      namespaceFqn = file.theoryConstraints.namespaceFqn;
    }
    for (const p of file.theoryConstraints.parameters ?? []) {
      if (!parameters.has(p.name)) {
        parameters.set(p.name, p);
      }
    }
    for (const eq of file.theoryConstraints.equations ?? []) {
      equations.push(eq);
    }
    for (const port of file.theoryConstraints.ports ?? []) {
      if (!ports.some((existing) => existing.name === port.name)) {
        ports.push(port);
      }
    }
  }

  return {
    index,
    uri: file.uri,
    fileName: file.fileName,
    lang,
    domain,
    domainName,
    namespaceFqn,
    parameters,
    equations,
    requirements,
    ports,
    directives,
    ...(localIssues.length > 0 ? { localIssues } : {}),
    owlAxioms,
    scadEval,
    feaDoc,
    cfdDoc,
    urdfDoc,
    stepEntities,
  };
}

function resolveParameterByExpr(
  artifacts: GenericExtractedArtifact[],
  originIdx: number,
  expr: string,
): { artifact: GenericExtractedArtifact; param: GenericArtifactParameter } | undefined {
  const clean = expr.trim();
  const norm = (s: string) => s.replace(/\./g, "::");
  const normClean = norm(clean);
  const shortName = clean.split(/::|\./).pop() ?? clean;
  const isQualified = clean.includes("::") || clean.includes(".");

  const findParamInArtifact = (
    art: GenericExtractedArtifact,
    memberExpr: string,
  ): GenericArtifactParameter | undefined => {
    const direct = art.parameters.get(memberExpr);
    if (direct) return direct;
    const normMember = norm(memberExpr);
    for (const p of art.parameters.values()) {
      const pNorm = norm(p.fqn);
      if (p.name === memberExpr || pNorm === normMember || pNorm.endsWith(`::${normMember}`)) {
        return p;
      }
    }
    const leaf = memberExpr.split(/::|\./).pop();
    if (leaf) return art.parameters.get(leaf);
    return undefined;
  };

  // 0. Unqualified local name resolves to origin artifact first
  if (!isQualified) {
    const local = artifacts[originIdx]?.parameters.get(shortName);
    if (local) return { artifact: artifacts[originIdx]!, param: local };
  }

  const orderedArts = isQualified
    ? [...artifacts.filter((a) => a.index !== originIdx), ...(artifacts[originIdx] ? [artifacts[originIdx]!] : [])]
    : artifacts;

  // 0b. Explicit fileName::param or basename.ext::param resolution (e.g. `frame.scad::r`, `frame.step::#10`, `Sim.mo::bore_d`)
  const colonIdx = clean.indexOf("::");
  let filePrefixHasExt = false;
  if (colonIdx > 0) {
    const filePrefix = clean.slice(0, colonIdx).trim().toLowerCase();
    const memberExpr = clean.slice(colonIdx + 2).trim();
    filePrefixHasExt = /\.[a-z0-9]+$/i.test(filePrefix);
    if (memberExpr) {
      for (const art of orderedArts) {
        const baseName = (art.fileName.split(/[\\/]/).pop() ?? art.fileName).toLowerCase();
        if (art.fileName.toLowerCase() === filePrefix || baseName === filePrefix) {
          const p = findParamInArtifact(art, memberExpr);
          if (p) return { artifact: art, param: p };
        }
      }
    }
  }

  // 1. Exact or qualified-suffix FQN match across artifacts (prefer foreign artifacts when qualified)
  for (const art of orderedArts) {
    for (const p of art.parameters.values()) {
      const pNorm = norm(p.fqn);
      if (p.fqn === clean || (isQualified && (pNorm === normClean || pNorm.endsWith(`::${normClean}`)))) {
        return { artifact: art, param: p };
      }
    }
  }
  // 2. Namespace + parameter match
  for (const art of orderedArts) {
    if (clean.includes(art.namespaceFqn) || clean.startsWith(art.domainName + "::")) {
      const p = art.parameters.get(shortName);
      if (p) return { artifact: art, param: p };
    }
  }
  // 2b. File stem match (e.g. `frame::r` matching `frame.scad`)
  if (colonIdx > 0 && !filePrefixHasExt) {
    const filePrefix = clean.slice(0, colonIdx).trim().toLowerCase();
    const memberExpr = clean.slice(colonIdx + 2).trim();
    if (memberExpr) {
      for (const art of orderedArts) {
        const baseName = art.fileName.split(/[\\/]/).pop() ?? art.fileName;
        const stem = baseName.replace(/\.[^.]+$/, "").toLowerCase();
        if (stem === filePrefix) {
          const p = findParamInArtifact(art, memberExpr);
          if (p) return { artifact: art, param: p };
        }
      }
    }
  }
  if (filePrefixHasExt) {
    return undefined;
  }
  // 3. Cross-file shortName / suffix fallback
  for (const art of orderedArts) {
    if (art.index === originIdx) continue;
    const p = art.parameters.get(shortName);
    if (p) return { artifact: art, param: p };
    for (const cand of art.parameters.values()) {
      if (cand.name.split(/::|\./).pop() === shortName) {
        return { artifact: art, param: cand };
      }
    }
  }
  const localFallback = artifacts[originIdx]?.parameters.get(shortName);
  if (localFallback) return { artifact: artifacts[originIdx]!, param: localFallback };
  return undefined;
}

function mapRelationTagToThreadRelation(tag?: ThreadRelationTag): ThreadRelation {
  switch (tag) {
    case "satisfies":
      return ThreadRelation.Satisfies;
    case "derives":
      return ThreadRelation.DerivesFrom;
    case "verifies":
      return ThreadRelation.Verifies;
    case "calibrates":
      return ThreadRelation.Calibrates;
    case "manufactures":
      return ThreadRelation.Manufactures;
    case "measures":
      return ThreadRelation.Measures;
    case "allocates":
      return ThreadRelation.AllocatesTo;
    case "aligned":
    default:
      return ThreadRelation.Aligned;
  }
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function variantToBranchId(variant?: string): number {
  if (!variant) return 0;
  return fnv1a32(variant) || 1;
}

function resolveArtifactByTarget(
  artifacts: GenericExtractedArtifact[],
  originIdx: number,
  targetExpr: string,
): GenericExtractedArtifact | undefined {
  const clean = targetExpr.trim();
  if (!clean) return undefined;
  const cleanLower = clean.toLowerCase();
  const orderedArts = [
    ...artifacts.filter((a) => a.index !== originIdx),
    ...(artifacts[originIdx] ? [artifacts[originIdx]!] : []),
  ];

  // Match explicit file name or stem (e.g. "housing.scad" or "CAD::Housing" or "Housing")
  for (const art of orderedArts) {
    const baseName = (art.fileName.split(/[\\/]/).pop() ?? art.fileName).toLowerCase();
    const stem = baseName.replace(/\.[^.]+$/, "");
    if (
      art.fileName.toLowerCase() === cleanLower ||
      baseName === cleanLower ||
      stem === cleanLower ||
      art.namespaceFqn.toLowerCase() === cleanLower ||
      cleanLower.startsWith(`${art.namespaceFqn.toLowerCase()}::`) ||
      cleanLower.startsWith(`${art.namespaceFqn.toLowerCase()}.`)
    ) {
      return art;
    }
  }

  // Match domain::stem prefix (e.g. "CAD::Housing" matching "housing.scad" in CAD domain)
  const colonIdx = clean.indexOf("::");
  if (colonIdx > 0) {
    const prefix = clean.slice(0, colonIdx).trim().toLowerCase();
    const suffix = clean
      .slice(colonIdx + 2)
      .trim()
      .toLowerCase();
    const suffixHead = suffix.split(/::|\./)[0] ?? suffix;
    for (const art of orderedArts) {
      const baseName = (art.fileName.split(/[\\/]/).pop() ?? art.fileName).toLowerCase();
      const stem = baseName.replace(/\.[^.]+$/, "");
      if (
        (art.domainName.toLowerCase() === prefix || art.lang.toLowerCase() === prefix) &&
        (baseName === suffixHead || stem === suffixHead || art.namespaceFqn.toLowerCase().endsWith(`::${suffixHead}`))
      ) {
        return art;
      }
    }
  }

  return undefined;
}

/**
 * Evaluates an arbitrary N-file, N-language digital thread workspace without
 * restricting to hardcoded 4-pane scenarios.
 */
export function evaluateGenericDigitalThread(
  files: GenericWorkspaceFile[],
  options?: GenericDigitalThreadOptions,
): GenericDigitalThreadResult {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const artifacts = files.map((f, idx) => extractGenericArtifact(f, idx, options));
  const paneDiagnostics: CoordinatorDiagnosticLike[][] = artifacts.map(() => []);
  const rawDirectives = options?.legacyDirectivesEnabled === false ? [] : artifacts.flatMap((a) => a.directives);
  const allDirectives = options?.variant
    ? rawDirectives.filter((d) => !d.variant || d.variant === options.variant)
    : rawDirectives;
  const conflicts: ConflictClause[] = [];
  const providers = options?.providers;

  const coordinator = new SemanticTheoryCoordinator();
  const constraintOracle = new ConstraintTheoryOracle();
  const dimOracle = new DimensionalTheoryOracle();
  const ontOracle = new OntologyTheoryOracle();
  const caeOracle = new CaeContractOracle();
  const tolOracle = new ToleranceStackOracle();
  coordinator.registerOracle(constraintOracle);
  coordinator.registerOracle(dimOracle);
  coordinator.registerOracle(ontOracle);
  coordinator.registerOracle(caeOracle);
  coordinator.registerOracle(tolOracle);

  const hypergraph = new DigitalThreadHypergraph(Math.max(16, artifacts.length * 4));
  const threadSlot = hypergraph.createThread(2001, 1, ThreadRelation.Verifies);
  const artSlots = artifacts.map((art, idx) => {
    hypergraph.bindDomainNode(threadSlot, art.domain, (idx + 1) * 10);
    const s = hypergraph.createThread(2002 + idx, 1, ThreadRelation.Verifies);
    hypergraph.bindDomainNode(s, art.domain, (idx + 1) * 10);
    return s;
  });

  // 1. Assert all extracted artifact parameters + base units into Coordinator
  const seenParams = new Map<string, { artifact: GenericExtractedArtifact; param: GenericArtifactParameter }>();
  for (const art of artifacts) {
    for (const p of art.parameters.values()) {
      seenParams.set(p.fqn, { artifact: art, param: p });
      const norm = normalizeValueToBaseUnit(p.value, p.unit);
      coordinator.assertLiteral({
        predicate: "bound",
        args: [p.fqn, "==", norm.value],
        domain: "constraint",
        sourceContext: { fileIndex: art.index, fileName: art.fileName, line: p.line, col: p.startCol },
      });
      if (norm.dim) {
        coordinator.assertLiteral({
          predicate: "has_dim",
          args: [p.fqn, norm.dim],
          domain: "constraint",
        });
      }
    }
  }

  // 2. Assert SysML v2 requirements
  for (const art of artifacts) {
    for (const req of art.requirements) {
      const attrSuffix = req.targetAttribute.includes(".")
        ? req.targetAttribute.split(".").pop()!
        : req.targetAttribute;
      const candidateFqn = req.subjectName
        ? `${art.namespaceFqn}::${req.subjectName}.${attrSuffix}`
        : `${art.namespaceFqn}::${req.targetAttribute}`;
      const matched = resolveParameterByExpr(artifacts, art.index, candidateFqn);
      const targetFqn = matched ? matched.param.fqn : candidateFqn;
      const normLimit = normalizeValueToBaseUnit(req.limitValue, matched?.param.unit ?? "");
      coordinator.assertLiteral({
        predicate: "bound",
        args: [targetFqn, req.operator, normLimit.value],
        domain: "constraint",
        sourceContext: { fileIndex: art.index, fileName: art.fileName },
      });
    }
  }

  // 3. Assert OWL2 ontology axioms & check cross-domain type disjointness
  for (const art of artifacts) {
    for (const ax of art.owlAxioms) {
      if (ax.kind === "subClassOf") {
        coordinator.assertLiteral({ predicate: "subClassOf", args: [ax.sub, ax.sup], domain: "ontology" });
      } else if (ax.kind === "disjoint") {
        coordinator.assertLiteral({ predicate: "disjoint", args: [ax.clsA, ax.clsB], domain: "ontology" });
      } else if (ax.kind === "type") {
        coordinator.assertLiteral({ predicate: "type", args: [ax.individual, ax.cls], domain: "ontology" });
      }
    }
  }

  // 4. Process explicit @thread / annotation(__modelscript.thread) links + declarative TGG correspondences, per-component hypergraph slots, & surgical writeback
  const variableLinks: GenericVariableLink[] = [];
  const conflictedFiles = new Set<number>();
  const staleFiles = new Set<number>();
  const pendingEdits = new Map<number, Array<{ start: number; end: number; text: string }>>();
  const suggestedEdits: GenericSuggestedEdit[] = [];
  let componentSlotIdx = 0;

  // 3b. Record domain-local formal safety issues (C BitVector/shoot-through, CAN-DBC overflow)
  for (const art of artifacts) {
    for (const issue of art.localIssues ?? []) {
      const conflict: ConflictClause = {
        literals: [],
        explanation: issue.message,
        culpritEntities: [issue.culprit],
        theoryName: issue.theoryName,
      };
      conflicts.push(conflict);
      conflictedFiles.add(art.index);
      paneDiagnostics[art.index]!.push({
        startLine: issue.line,
        startCol: issue.startCol,
        endLine: issue.line,
        endCol: issue.endCol,
        severity: "error",
        code: issue.code,
        message: issue.message,
      });
    }
  }

  // 3c. KiCad Schematic-to-PCB component value consistency when both .kicad_sch and .kicad_pcb exist
  const kicadSchArts = artifacts.filter((a) => a.lang === "kicad" && a.fileName.toLowerCase().endsWith(".kicad_sch"));
  const kicadPcbArts = artifacts.filter((a) => a.lang === "kicad" && a.fileName.toLowerCase().endsWith(".kicad_pcb"));
  for (const sch of kicadSchArts) {
    for (const pcb of kicadPcbArts) {
      for (const [ref, schParam] of sch.parameters.entries()) {
        const pcbParam = pcb.parameters.get(ref);
        if (!pcbParam) continue;
        const schNorm = normalizeValueToBaseUnit(schParam.value, schParam.unit);
        const pcbNorm = normalizeValueToBaseUnit(pcbParam.value, pcbParam.unit);
        const diff = Math.abs(schNorm.value - pcbNorm.value);
        const tol = 1e-3 * Math.max(1e-9, Math.abs(schNorm.value), Math.abs(pcbNorm.value));
        if (diff > tol) {
          const msg = `KiCad schematic/PCB drift on '${ref}': '${sch.fileName}' (${schParam.rawValueText}) != '${pcb.fileName}' (${pcbParam.rawValueText}).`;
          conflicts.push({
            literals: [],
            explanation: msg,
            culpritEntities: [schParam.fqn, pcbParam.fqn],
            theoryName: "ConstraintTheoryOracle",
          });
          conflictedFiles.add(sch.index);
          conflictedFiles.add(pcb.index);
          paneDiagnostics[sch.index]!.push({
            startLine: schParam.line,
            startCol: schParam.startCol,
            endLine: schParam.line,
            endCol: schParam.endCol,
            severity: "error",
            code: "POLYGLOT_KICAD_SCH_PCB_DRIFT",
            message: msg,
          });
          paneDiagnostics[pcb.index]!.push({
            startLine: pcbParam.line,
            startCol: pcbParam.startCol,
            endLine: pcbParam.line,
            endCol: pcbParam.endCol,
            severity: "error",
            code: "POLYGLOT_KICAD_SCH_PCB_DRIFT",
            message: msg,
          });
        }
      }
    }
  }

  // 4a-pre: Ingest declarative TGG parameter/attribute correspondences from `options?.symbolIndex`
  const tggIdx = options?.symbolIndex as
    | (SymbolIndex & {
        tggProjectionTable?: { areMemberNamesAligned?: (lA: string, nA: string, lB: string, nB: string) => boolean };
        tggCorrespondenceIndexer?: {
          syncIndex?: (idx: SymbolIndex) => { touchedSlots: number[] };
          hypergraph?: DigitalThreadHypergraph;
        };
      })
    | undefined;
  if (tggIdx?.tggCorrespondenceIndexer?.syncIndex && tggIdx.tggCorrespondenceIndexer.hypergraph) {
    const tggSummary = tggIdx.tggCorrespondenceIndexer.syncIndex(tggIdx);
    const tggHg = tggIdx.tggCorrespondenceIndexer.hypergraph;
    const projTable = tggIdx.tggProjectionTable;
    const seenTggPairs = new Set<string>();
    const findArtifactForUri = (u: string | undefined) => {
      if (!u) return undefined;
      const uLower = u.toLowerCase();
      return artifacts.find(
        (a) =>
          (a.uri && a.uri.toLowerCase() === uLower) ||
          uLower.endsWith(`/${a.fileName.toLowerCase()}`) ||
          uLower === a.fileName.toLowerCase(),
      );
    };

    for (const slot of tggSummary.touchedSlots) {
      const rec = tggHg.getRecord(slot);
      if (!rec || rec.isRemoved || !rec.domainNodes) continue;
      const members = Object.values(rec.domainNodes)
        .filter((nid): nid is number => typeof nid === "number" && nid > 0)
        .map((nid) => tggIdx.symbols.get(nid))
        .filter((s): s is NonNullable<typeof s> => Boolean(s));
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          const symA = members[i]!;
          const symB = members[j]!;
          const artA = findArtifactForUri(symA.resourceId ?? symA.documentUri);
          const artB = findArtifactForUri(symB.resourceId ?? symB.documentUri);
          if (!artA || !artB || artA.index === artB.index) continue;

          // Match either direct leaf parameter symbols or aligned container parameters (including fieldAliases like m <-> mass)
          const paramPairs: Array<[GenericArtifactParameter, GenericArtifactParameter]> = [];
          const directA = artA.parameters.get(symA.name);
          const directB = artB.parameters.get(symB.name);
          if (directA && directB) {
            paramPairs.push([directA, directB]);
          } else {
            for (const pA of artA.parameters.values()) {
              for (const pB of artB.parameters.values()) {
                const sameCanon =
                  pA.name === pB.name ||
                  (pA.name === "m" && pB.name === "mass") ||
                  (pA.name === "mass" && pB.name === "m") ||
                  Boolean(projTable?.areMemberNamesAligned?.(artA.lang, pA.name, artB.lang, pB.name));
                if (sameCanon) {
                  paramPairs.push([pA, pB]);
                }
              }
            }
          }

          for (const [pA, pB] of paramPairs) {
            const pairKey = [pA.fqn, pB.fqn].sort().join("|");
            if (seenTggPairs.has(pairKey)) continue;
            seenTggPairs.add(pairKey);
            const alreadyExplicit = allDirectives.some(
              (d) =>
                (d.kind === "@thread" || d.kind === "annotation(__modelscript.thread)" || d.kind === "sidecar") &&
                ((d.sourceExpr.endsWith(pA.name) && d.targetExpr.endsWith(pB.name)) ||
                  (d.sourceExpr.endsWith(pB.name) && d.targetExpr.endsWith(pA.name))),
            );
            if (!alreadyExplicit) {
              allDirectives.push({
                fileIndex: artA.index,
                fileName: artA.fileName,
                line: pA.line,
                kind: "@thread",
                sourceExpr: pA.fqn,
                direction: "<->",
                targetExpr: pB.fqn,
                rawText: `TGG(${symA.name} <-> ${symB.name})`,
              });
            }
          }
        }
      }
    }
  }

  interface ResolvedThreadParam {
    artifact: GenericExtractedArtifact;
    param: GenericArtifactParameter;
  }

  interface ResolvedThreadLink {
    kind: "link";
    d: GenericDirective;
    lhs: ResolvedThreadParam;
    rhs: ResolvedThreadParam;
    authority?: ResolvedThreadParam | undefined;
    derived?: ResolvedThreadParam | undefined;
  }

  interface ResolvedRollupLink {
    kind: "rollup";
    d: GenericDirective;
    rollup: ThreadRollupExpr;
    derived: ResolvedThreadParam;
    operands: ResolvedThreadParam[];
    rollupIsLhs: boolean;
  }

  const resolvedLinks: ResolvedThreadLink[] = [];
  const resolvedRollups: ResolvedRollupLink[] = [];
  const computedDirectives: GenericDirective[] = [];
  const paramByFqn = new Map<string, ResolvedThreadParam>();

  const seenSuggestedKeys = new Set<string>();
  const seenPendingKeys = new Set<string>();

  const convertBaseValueToTargetUnit = (baseValue: number, unit: string): number => {
    const key = unit
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    const spec = key ? UNIT_TABLE[key] : undefined;
    if (spec) {
      const val = (baseValue - (spec.offset ?? 0)) / spec.scale;
      return val === 0 || !Number.isFinite(val) ? val : Number(val.toPrecision(6));
    }
    const targetUnitFactor = unit ? normalizeValueToBaseUnit(1, unit).value || 1 : 1;
    return Number((baseValue / targetUnitFactor).toPrecision(6));
  };

  const evaluateLinkMetrics = (lhsVal: number, rhsVal: number, d: GenericDirective) => {
    const scale = d.transform?.scale ?? 1;
    const offset = d.transform?.offset ?? 0;
    const expectedLhsVal = scale * rhsVal + offset;
    const absDiff = Math.abs(lhsVal - expectedLhsVal);
    const relDiff = absDiff / Math.max(1e-9, Math.abs(lhsVal), Math.abs(expectedLhsVal));
    const relTol = d.toleranceRel ?? 1e-3;
    const withinTol = (d.toleranceAbs !== undefined && absDiff <= d.toleranceAbs) || relDiff <= relTol;
    return { scale, offset, expectedLhsVal, absDiff, relDiff, relTol, withinTol };
  };

  const assertLinkConstraint = (
    lhsFqn: string,
    rhsFqn: string,
    lhsVal: number,
    expectedLhsVal: number,
    d: GenericDirective,
  ) => {
    const scale = d.transform?.scale ?? 1;
    const offset = d.transform?.offset ?? 0;
    const hasCustomTol = d.toleranceRel !== undefined || d.toleranceAbs !== undefined;
    if (scale === 1 && offset === 0 && !hasCustomTol) {
      coordinator.assertLiteral({
        predicate: "equal",
        args: [lhsFqn, rhsFqn],
        domain: "constraint",
      });
      return;
    }
    if (lhsFqn === rhsFqn) return;
    const eps = Math.max(
      1e-9,
      d.toleranceAbs ?? 0,
      (d.toleranceRel ?? 1e-3) * Math.max(1e-9, Math.abs(lhsVal), Math.abs(expectedLhsVal)),
    );
    coordinator.assertLiteral({
      predicate: "hyperplane",
      args: [{ [lhsFqn]: 1, [rhsFqn]: -scale }, "<=", offset + eps],
      domain: "constraint",
    });
    coordinator.assertLiteral({
      predicate: "hyperplane",
      args: [{ [lhsFqn]: 1, [rhsFqn]: -scale }, ">=", offset - eps],
      domain: "constraint",
    });
  };

  const queueWritebackEdit = (
    target: ResolvedThreadParam,
    sourceFileName: string,
    sourceBaseValue: number,
    allowPending: boolean,
  ) => {
    const convertedVal = convertBaseValueToTargetUnit(sourceBaseValue, target.param.unit);
    const sugKey = `${target.artifact.index}:${target.param.line}:${target.param.valueStart ?? -1}:${target.param.valueEnd ?? -1}:${convertedVal}`;
    if (!seenSuggestedKeys.has(sugKey)) {
      seenSuggestedKeys.add(sugKey);
      suggestedEdits.push({
        fileIndex: target.artifact.index,
        uri: target.artifact.uri,
        fileName: target.artifact.fileName,
        line: target.param.line,
        startOffset: target.param.valueStart,
        endOffset: target.param.valueEnd,
        newText: String(convertedVal),
        description: `Sync '${target.param.fqn}' -> ${convertedVal}${target.param.unit ? ` ${target.param.unit}` : ""} (from ${sourceFileName})`,
      });
    }
    if (
      allowPending &&
      options?.editedFileIndex !== undefined &&
      target.param.valueStart !== undefined &&
      target.param.valueEnd !== undefined
    ) {
      const pendKey = `${target.artifact.index}:${target.param.valueStart}:${target.param.valueEnd}`;
      if (!seenPendingKeys.has(pendKey)) {
        seenPendingKeys.add(pendKey);
        const list = pendingEdits.get(target.artifact.index) ?? [];
        list.push({
          start: target.param.valueStart,
          end: target.param.valueEnd,
          text: String(convertedVal),
        });
        pendingEdits.set(target.artifact.index, list);
      }
    }
  };

  const pushVariableLinkRecord = (
    link: { d: GenericDirective; lhs: ResolvedThreadParam; rhs: ResolvedThreadParam },
    linkSat: boolean,
    relDiff: number,
    statusOverride?: "SAT" | "UNSAT" | "STALE",
    marginTextOverride?: string,
    extraBindings?: Array<{ domainLabel: string; fqn: string; bindingSyntax: string; valueText: string }>,
    labelOverride?: string,
    boundsOverride?: string,
  ) => {
    const { d, lhs, rhs } = link;
    const status = statusOverride ?? (linkSat ? "SAT" : "UNSAT");
    const labelArrow = d.direction === "->" ? "→" : d.direction === "<-" ? "←" : "↔";
    variableLinks.push({
      symbol: lhs.param.name,
      canonicalFqn: lhs.param.fqn,
      bindingMechanism: d.kind,
      label: labelOverride ?? `${lhs.param.name} ${labelArrow} ${rhs.param.name}`,
      valueFormatted: `${lhs.param.value}${lhs.param.unit ? ` ${lhs.param.unit}` : ""}`,
      boundsFormatted: boundsOverride ?? `== ${rhs.param.value}${rhs.param.unit ? ` ${rhs.param.unit}` : ""}`,
      unit: lhs.param.unit || rhs.param.unit,
      sourceDomain: lhs.artifact.domainName,
      targetDomains: [rhs.artifact.domainName],
      domainBindings: extraBindings ?? [
        {
          domainLabel: lhs.artifact.domainName,
          fqn: lhs.param.fqn,
          bindingSyntax: d.kind,
          valueText: `${lhs.param.value} ${lhs.param.unit}`.trim(),
        },
        {
          domainLabel: rhs.artifact.domainName,
          fqn: rhs.param.fqn,
          bindingSyntax: d.kind,
          valueText: `${rhs.param.value} ${rhs.param.unit}`.trim(),
        },
      ],
      oracleName: "ConstraintTheoryOracle",
      status,
      marginText:
        marginTextOverride ??
        (status === "SAT" ? "Aligned" : status === "STALE" ? "Pending approval" : `Δ ${(relDiff * 100).toFixed(2)}%`),
      ...(d.relation !== undefined ? { relation: d.relation } : {}),
      ...(d.policy !== undefined ? { policy: d.policy } : {}),
      ...(d.variant !== undefined ? { variant: d.variant } : {}),
    });
  };

  const handleLinkDivergence = (params: {
    compSlot: number;
    d: GenericDirective;
    lhsLabel: string;
    lhsValueText: string;
    lhsSpan: { fileIndex: number; line: number; startCol: number; endCol: number };
    lhsFqn: string;
    rhsLabel: string;
    rhsValueText: string;
    rhsSpan?: { fileIndex: number; line: number; startCol: number; endCol: number } | undefined;
    rhsFqn: string;
    writeTarget?: ResolvedThreadParam | undefined;
    sourceName: string;
    targetBaseValue: number;
    allowPending: boolean;
    isDerivedEdited: boolean;
    revertTarget?: ResolvedThreadParam | undefined;
    authorityLabel?: string | undefined;
    authorityFileName?: string | undefined;
  }): { status: "UNSAT" | "STALE"; didDerivedEdit?: boolean } => {
    const {
      compSlot,
      d,
      lhsLabel,
      lhsValueText,
      lhsSpan,
      lhsFqn,
      rhsLabel,
      rhsValueText,
      rhsSpan,
      rhsFqn,
      writeTarget,
      sourceName,
      targetBaseValue,
      allowPending,
      isDerivedEdited,
      revertTarget,
      authorityLabel,
      authorityFileName,
    } = params;

    if (d.policy === "locked") {
      const msg = `Locked digital thread violation: '${lhsLabel}' (${lhsValueText}) != '${rhsLabel}' (${rhsValueText}).`;
      const conflict: ConflictClause = {
        literals: [],
        explanation: msg,
        culpritEntities: [lhsFqn, rhsFqn],
        theoryName: "ConstraintTheoryOracle",
      };
      conflicts.push(conflict);
      hypergraph.recordTheoryConflict(compSlot, conflict);
      conflictedFiles.add(lhsSpan.fileIndex);
      paneDiagnostics[lhsSpan.fileIndex]!.push({
        startLine: lhsSpan.line,
        startCol: lhsSpan.startCol,
        endLine: lhsSpan.line,
        endCol: lhsSpan.endCol,
        severity: "error",
        code: "POLYGLOT_THREAD_LOCKED_VIOLATION",
        message: msg,
      });
      if (rhsSpan) {
        conflictedFiles.add(rhsSpan.fileIndex);
        paneDiagnostics[rhsSpan.fileIndex]!.push({
          startLine: rhsSpan.line,
          startCol: rhsSpan.startCol,
          endLine: rhsSpan.line,
          endCol: rhsSpan.endCol,
          severity: "error",
          code: "POLYGLOT_THREAD_LOCKED_VIOLATION",
          message: msg,
        });
      }
      return { status: "UNSAT" };
    }

    if (d.policy === "approve") {
      const targetArtifact = writeTarget?.artifact;
      const diagTarget = writeTarget
        ? {
            fileIndex: writeTarget.artifact.index,
            line: writeTarget.param.line,
            startCol: writeTarget.param.startCol,
            endCol: writeTarget.param.endCol,
          }
        : lhsSpan;
      const msg = `Approval required for digital thread sync: '${lhsLabel}' (${lhsValueText}) != '${rhsLabel}' (${rhsValueText}).`;
      hypergraph.markStale(compSlot);
      if (targetArtifact) {
        hypergraph.markBlastRadiusStale(targetArtifact.domain, (targetArtifact.index + 1) * 100, {
          branchId: variantToBranchId(d.variant),
        });
      }
      staleFiles.add(diagTarget.fileIndex);
      paneDiagnostics[diagTarget.fileIndex]!.push({
        startLine: diagTarget.line,
        startCol: diagTarget.startCol,
        endLine: diagTarget.line,
        endCol: diagTarget.endCol,
        severity: "warning",
        code: "POLYGLOT_THREAD_APPROVAL_REQUIRED",
        message: msg,
      });
      if (writeTarget) {
        queueWritebackEdit(writeTarget, sourceName, targetBaseValue, false);
      }
      return { status: "STALE" };
    }

    if (isDerivedEdited && revertTarget && authorityLabel && authorityFileName) {
      const msg = `Cannot modify derived parameter '${revertTarget.param.fqn}': it is unidirectionally driven by authoritative parameter '${authorityLabel}' (${authorityFileName}).`;
      const conflict: ConflictClause = {
        literals: [],
        explanation: msg,
        culpritEntities: [revertTarget.param.fqn, authorityLabel],
        theoryName: "ConstraintTheoryOracle",
      };
      conflicts.push(conflict);
      hypergraph.recordTheoryConflict(compSlot, conflict);
      conflictedFiles.add(revertTarget.artifact.index);
      const convertedAuthVal = convertBaseValueToTargetUnit(targetBaseValue, revertTarget.param.unit);
      paneDiagnostics[revertTarget.artifact.index]!.push({
        startLine: revertTarget.param.line,
        startCol: revertTarget.param.startCol,
        endLine: revertTarget.param.line,
        endCol: revertTarget.param.endCol,
        severity: "error",
        code: "POLYGLOT_THREAD_DERIVED_EDIT",
        message: msg,
        data: {
          revertEdit: {
            uri: revertTarget.artifact.uri,
            fileName: revertTarget.artifact.fileName,
            line: revertTarget.param.line,
            startOffset: revertTarget.param.valueStart,
            endOffset: revertTarget.param.valueEnd,
            newText: String(convertedAuthVal),
            description: `Revert '${revertTarget.param.fqn}' to ${convertedAuthVal}${revertTarget.param.unit ? ` ${revertTarget.param.unit}` : ""} (from ${authorityFileName})`,
          },
          promoteEdit: {
            uri: artifacts[d.fileIndex]?.uri,
            fileName: d.fileName,
            line: d.line,
            direction: d.direction,
            rawText: d.rawText,
          },
        },
      });
      return { status: "UNSAT", didDerivedEdit: true };
    }

    if (writeTarget) {
      queueWritebackEdit(writeTarget, sourceName, targetBaseValue, allowPending);
    }
    const msg = `Digital thread value divergence: '${lhsLabel}' (${lhsValueText}) != '${rhsLabel}' (${rhsValueText}).`;
    const conflict: ConflictClause = {
      literals: [],
      explanation: msg,
      culpritEntities: [lhsFqn, rhsFqn],
      theoryName: "ConstraintTheoryOracle",
    };
    conflicts.push(conflict);
    hypergraph.recordTheoryConflict(compSlot, conflict);
    conflictedFiles.add(lhsSpan.fileIndex);
    paneDiagnostics[lhsSpan.fileIndex]!.push({
      startLine: lhsSpan.line,
      startCol: lhsSpan.startCol,
      endLine: lhsSpan.line,
      endCol: lhsSpan.endCol,
      severity: "error",
      code: "POLYGLOT_THREAD_DRIFT",
      message: msg,
    });
    if (rhsSpan) {
      conflictedFiles.add(rhsSpan.fileIndex);
      paneDiagnostics[rhsSpan.fileIndex]!.push({
        startLine: rhsSpan.line,
        startCol: rhsSpan.startCol,
        endLine: rhsSpan.line,
        endCol: rhsSpan.endCol,
        severity: "error",
        code: "POLYGLOT_THREAD_DRIFT",
        message: msg,
      });
    }
    return { status: "UNSAT" };
  };

  for (const d of allDirectives) {
    if (d.kind === "@thread" || d.kind === "annotation(__modelscript.thread)" || d.kind === "sidecar") {
      if (d.rollup) {
        const rollupIsLhs = d.sourceExpr === d.rollup.rawExpr;
        const targetExpr = rollupIsLhs ? d.targetExpr : d.sourceExpr;
        const isNonInvertible =
          d.direction === "<->" || (!rollupIsLhs && d.direction === "->") || (rollupIsLhs && d.direction === "<-");
        const targetEntry = resolveParameterByExpr(artifacts, d.fileIndex, targetExpr);
        const opEntries = d.rollup.operands.map((op) => resolveParameterByExpr(artifacts, d.fileIndex, op));

        if (isNonInvertible) {
          const validOps = opEntries.filter((o): o is ResolvedThreadParam => Boolean(o));
          const compSlot = hypergraph.createThread(
            3000 + ++componentSlotIdx,
            1,
            mapRelationTagToThreadRelation(d.relation),
            variantToBranchId(d.variant),
          );
          if (targetEntry) {
            hypergraph.bindDomainNode(compSlot, targetEntry.artifact.domain, (targetEntry.artifact.index + 1) * 100);
          }
          for (const op of validOps) {
            hypergraph.bindDomainNode(compSlot, op.artifact.domain, (op.artifact.index + 1) * 100);
          }
          const msg = `Non-invertible rollup expression '${d.rollup.rawExpr}' cannot be used with '${d.direction}' link to '${targetExpr}'.`;
          const conflict: ConflictClause = {
            literals: [],
            explanation: msg,
            culpritEntities: [targetEntry?.param.fqn ?? targetExpr, ...validOps.map((o) => o.param.fqn)],
            theoryName: "ConstraintTheoryOracle",
          };
          conflicts.push(conflict);
          hypergraph.recordTheoryConflict(compSlot, conflict);
          const diagFileIdx = targetEntry?.artifact.index ?? d.fileIndex;
          conflictedFiles.add(diagFileIdx);
          conflictedFiles.add(d.fileIndex);
          paneDiagnostics[diagFileIdx]!.push({
            startLine: targetEntry?.param.line ?? d.line,
            startCol: targetEntry?.param.startCol ?? 1,
            endLine: targetEntry?.param.line ?? d.line,
            endCol: targetEntry?.param.endCol ?? 20,
            severity: "error",
            code: "POLYGLOT_THREAD_NON_INVERTIBLE",
            message: msg,
          });
          if (targetEntry && validOps[0]) {
            pushVariableLinkRecord(
              { d, lhs: targetEntry, rhs: validOps[0] },
              false,
              1,
              "UNSAT",
              "Non-invertible",
              [
                {
                  domainLabel: targetEntry.artifact.domainName,
                  fqn: targetEntry.param.fqn,
                  bindingSyntax: d.kind,
                  valueText: `${targetEntry.param.value} ${targetEntry.param.unit}`.trim(),
                },
                ...validOps.map((op) => ({
                  domainLabel: op.artifact.domainName,
                  fqn: op.param.fqn,
                  bindingSyntax: d.kind,
                  valueText: `${op.param.value} ${op.param.unit}`.trim(),
                })),
              ],
              `${targetEntry.param.name} ↔ ${d.rollup.rawExpr}`,
            );
          }
          continue;
        }

        if (targetEntry && opEntries.length > 0 && opEntries.every(Boolean)) {
          const validOps = opEntries as ResolvedThreadParam[];
          paramByFqn.set(targetEntry.param.fqn, targetEntry);
          for (const op of validOps) paramByFqn.set(op.param.fqn, op);
          resolvedRollups.push({
            kind: "rollup",
            d,
            rollup: d.rollup,
            derived: targetEntry,
            operands: validOps,
            rollupIsLhs,
          });
        }
        continue;
      }

      if (d.computed) {
        computedDirectives.push(d);
        continue;
      }

      const lhs = resolveParameterByExpr(artifacts, d.fileIndex, d.sourceExpr);
      const rhs = resolveParameterByExpr(artifacts, d.fileIndex, d.targetExpr);
      if (lhs && rhs) {
        paramByFqn.set(lhs.param.fqn, lhs);
        paramByFqn.set(rhs.param.fqn, rhs);
        const authority = d.direction === "->" ? lhs : d.direction === "<-" ? rhs : undefined;
        const derived = d.direction === "->" ? rhs : d.direction === "<-" ? lhs : undefined;
        resolvedLinks.push({ kind: "link", d, lhs, rhs, authority, derived });
      }
    }
  }

  type UniEdgeItem = ResolvedThreadLink | ResolvedRollupLink;
  const uniLinks = resolvedLinks.filter((l) => l.authority && l.derived);
  const biLinks = resolvedLinks.filter((l) => !l.authority || !l.derived);

  // 4a. Detect directed cycles among unidirectional (-> / <-) parameter links & rollups
  const uniAdj = new Map<string, Array<{ toFqn: string; link: UniEdgeItem }>>();
  for (const link of uniLinks) {
    const fromFqn = link.authority!.param.fqn;
    const toFqn = link.derived!.param.fqn;
    const list = uniAdj.get(fromFqn) ?? [];
    list.push({ toFqn, link });
    uniAdj.set(fromFqn, list);
  }
  for (const rlink of resolvedRollups) {
    const toFqn = rlink.derived.param.fqn;
    const seenOpFqns = new Set<string>();
    for (const op of rlink.operands) {
      const fromFqn = op.param.fqn;
      if (seenOpFqns.has(fromFqn)) continue;
      seenOpFqns.add(fromFqn);
      const list = uniAdj.get(fromFqn) ?? [];
      list.push({ toFqn, link: rlink });
      uniAdj.set(fromFqn, list);
    }
  }

  const cyclicLinks = new Set<UniEdgeItem>();
  const cyclicNodes = new Set<string>();
  const seenCycleKeys = new Set<string>();
  const dfsState = new Map<string, 0 | 1 | 2>();
  const dfsNodeStack: string[] = [];
  const dfsEdgeStack: UniEdgeItem[] = [];

  const detectCycles = (u: string) => {
    dfsState.set(u, 1);
    dfsNodeStack.push(u);
    for (const edge of uniAdj.get(u) ?? []) {
      const v = edge.toFqn;
      const st = dfsState.get(v) ?? 0;
      if (st === 1) {
        const startIdx = dfsNodeStack.indexOf(v);
        const cycleNodes = dfsNodeStack.slice(startIdx);
        const cycleEdges = [...dfsEdgeStack.slice(startIdx), edge.link];
        for (const ce of cycleEdges) cyclicLinks.add(ce);
        for (const cn of cycleNodes) cyclicNodes.add(cn);
        const key = [...cycleNodes].sort().join("|");
        if (!seenCycleKeys.has(key)) {
          seenCycleKeys.add(key);
          const msg = `Directed cycle in unidirectional digital thread links: ${[...cycleNodes, v].join(" -> ")}.`;
          conflicts.push({
            literals: [],
            explanation: msg,
            culpritEntities: cycleNodes,
            theoryName: "ConstraintTheoryOracle",
          });
          const seenDiags = new Set<string>();
          for (const nodeFqn of cycleNodes) {
            const pEntry = paramByFqn.get(nodeFqn);
            if (!pEntry) continue;
            conflictedFiles.add(pEntry.artifact.index);
            const diagKey = `${pEntry.artifact.index}:${pEntry.param.line}:${pEntry.param.startCol}`;
            if (!seenDiags.has(diagKey)) {
              seenDiags.add(diagKey);
              paneDiagnostics[pEntry.artifact.index]!.push({
                startLine: pEntry.param.line,
                startCol: pEntry.param.startCol,
                endLine: pEntry.param.line,
                endCol: pEntry.param.endCol,
                severity: "error",
                code: "POLYGLOT_THREAD_CYCLE",
                message: msg,
              });
            }
          }
        }
      } else if (st === 0) {
        dfsEdgeStack.push(edge.link);
        detectCycles(v);
        dfsEdgeStack.pop();
      }
    }
    dfsNodeStack.pop();
    dfsState.set(u, 2);
  };

  for (const nodeFqn of uniAdj.keys()) {
    if ((dfsState.get(nodeFqn) ?? 0) === 0) {
      detectCycles(nodeFqn);
    }
  }

  // 4b-uni. Topological traversal of acyclic unidirectional links & rollups for transitive propagation,
  // conflicting driver detection, and derived-side edit protection
  const effectiveNorm = new Map<string, { value: number; dim?: DimensionVector | undefined; fileName: string }>();
  for (const art of artifacts) {
    for (const p of art.parameters.values()) {
      const n = normalizeValueToBaseUnit(p.value, p.unit);
      effectiveNorm.set(p.fqn, { value: n.value, dim: n.dim, fileName: art.fileName });
    }
  }

  const reachableFromEdit = new Set<string>();
  if (options?.editedFileIndex !== undefined) {
    const editedArt = artifacts[options.editedFileIndex];
    if (editedArt) {
      for (const p of editedArt.parameters.values()) {
        reachableFromEdit.add(p.fqn);
      }
    }
  }

  const acyclicUniLinks = uniLinks.filter((l) => !cyclicLinks.has(l));
  const acyclicRollups = resolvedRollups.filter((r) => !cyclicLinks.has(r));
  const incomingByTarget = new Map<string, UniEdgeItem[]>();
  const outgoingTargetsBySource = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const link of acyclicUniLinks) {
    const src = link.authority!.param.fqn;
    const dst = link.derived!.param.fqn;
    const inc = incomingByTarget.get(dst) ?? [];
    inc.push(link);
    incomingByTarget.set(dst, inc);
    const out = outgoingTargetsBySource.get(src) ?? [];
    out.push(dst);
    outgoingTargetsBySource.set(src, out);
    inDegree.set(dst, (inDegree.get(dst) ?? 0) + 1);
    if (!inDegree.has(src)) inDegree.set(src, 0);
  }
  for (const rlink of acyclicRollups) {
    const dst = rlink.derived.param.fqn;
    const inc = incomingByTarget.get(dst) ?? [];
    inc.push(rlink);
    incomingByTarget.set(dst, inc);
    const seenOps = new Set<string>();
    for (const op of rlink.operands) {
      const src = op.param.fqn;
      if (seenOps.has(src)) continue;
      seenOps.add(src);
      const out = outgoingTargetsBySource.get(src) ?? [];
      out.push(dst);
      outgoingTargetsBySource.set(src, out);
      inDegree.set(dst, (inDegree.get(dst) ?? 0) + 1);
      if (!inDegree.has(src)) inDegree.set(src, 0);
    }
  }

  const processedUniLinks = new Set<UniEdgeItem>();
  const conflictingDriverTargets = new Set<string>();

  const areVariantsCompatible = (varA?: string, varB?: string): boolean => {
    if (!varA || !varB) return true;
    return varA === varB;
  };

  const evaluateRollupBase = (rlink: ResolvedRollupLink): { value: number; dim?: DimensionVector | undefined } => {
    const vals = rlink.operands.map((op) => effectiveNorm.get(op.param.fqn)!.value);
    let aggVal = 0;
    switch (rlink.rollup.op) {
      case "sum":
      case "add":
        aggVal = vals.reduce((a, b) => a + b, 0);
        break;
      case "min":
        aggVal = Math.min(...vals);
        break;
      case "max":
        aggVal = Math.max(...vals);
        break;
      case "avg":
        aggVal = vals.reduce((a, b) => a + b, 0) / vals.length;
        break;
      case "sub":
        aggVal = vals[0]! - vals.slice(1).reduce((a, b) => a + b, 0);
        break;
    }
    const scale = rlink.d.transform?.scale ?? 1;
    const offset = rlink.d.transform?.offset ?? 0;
    return {
      value: scale * aggVal + offset,
      dim: effectiveNorm.get(rlink.operands[0]!.param.fqn)!.dim,
    };
  };

  const processTargetNodeLinks = (targetFqn: string) => {
    const inc = incomingByTarget.get(targetFqn) ?? [];
    if (inc.length === 0) return;

    const computeDriverTargetBase = (item: UniEdgeItem): { value: number; dim?: DimensionVector | undefined } => {
      if (item.kind === "rollup") {
        return evaluateRollupBase(item);
      }
      const auth = item.authority!;
      const eff = effectiveNorm.get(auth.param.fqn)!;
      const scale = item.d.transform?.scale ?? 1;
      const offset = item.d.transform?.offset ?? 0;
      const targetVal =
        auth === item.rhs
          ? scale * eff.value + offset
          : Math.abs(scale) > 1e-12
            ? (eff.value - offset) / scale
            : eff.value;
      return { value: targetVal, dim: eff.dim };
    };

    // Check for conflicting upstream drivers when >1 unidirectional driver targets the same parameter (respecting variants)
    const conflictingItems = new Set<UniEdgeItem>();
    if (inc.length > 1) {
      const computedTargets = inc.map((item) => computeDriverTargetBase(item));
      for (let i = 0; i < inc.length; i++) {
        for (let j = i + 1; j < inc.length; j++) {
          if (!areVariantsCompatible(inc[i]!.d.variant, inc[j]!.d.variant)) continue;
          const a = computedTargets[i]!;
          const b = computedTargets[j]!;
          const dimDiff = Boolean(a.dim && b.dim && !areDimensionsEqual(a.dim, b.dim));
          const valDiff = Math.abs(a.value - b.value) / Math.max(1e-9, Math.abs(a.value), Math.abs(b.value));
          if (dimDiff || valDiff > 1e-3) {
            conflictingItems.add(inc[i]!);
            conflictingItems.add(inc[j]!);
          }
        }
      }
      if (conflictingItems.size > 0) {
        conflictingDriverTargets.add(targetFqn);
        const conflictList = inc.filter((item) => conflictingItems.has(item));
        const targetEntry = conflictList[0]!.derived!;
        const driverDescs = conflictList.map((item) => {
          if (item.kind === "rollup") {
            return `'${item.rollup.rawExpr}' (${evaluateRollupBase(item).value})`;
          }
          const auth = item.authority!;
          const eff = effectiveNorm.get(auth.param.fqn)!;
          return `'${auth.param.fqn}' (${eff.value})`;
        });
        const culpritFqns: string[] = [targetFqn];
        for (const item of conflictList) {
          if (item.kind === "rollup") {
            for (const op of item.operands) culpritFqns.push(op.param.fqn);
          } else {
            culpritFqns.push(item.authority!.param.fqn);
          }
        }
        const msg = `Conflicting unidirectional drivers for '${targetFqn}': ${driverDescs.join(" vs ")}.`;
        conflicts.push({
          literals: [],
          explanation: msg,
          culpritEntities: culpritFqns,
          theoryName: "ConstraintTheoryOracle",
        });
        conflictedFiles.add(targetEntry.artifact.index);
        for (const item of conflictList) {
          if (item.kind === "rollup") {
            for (const op of item.operands) conflictedFiles.add(op.artifact.index);
          } else {
            conflictedFiles.add(item.authority!.artifact.index);
          }
        }
        paneDiagnostics[targetEntry.artifact.index]!.push({
          startLine: targetEntry.param.line,
          startCol: targetEntry.param.startCol,
          endLine: targetEntry.param.line,
          endCol: targetEntry.param.endCol,
          severity: "error",
          code: "POLYGLOT_THREAD_CONFLICTING_DRIVERS",
          message: msg,
        });
      }
    }

    for (const item of inc) {
      processedUniLinks.add(item);
      const itemHasDriverConflict = conflictingItems.has(item);

      if (item.kind === "rollup") {
        const { d, rollup, derived, operands } = item;
        const compSlot = hypergraph.createThread(
          3000 + ++componentSlotIdx,
          1,
          mapRelationTagToThreadRelation(d.relation),
          variantToBranchId(d.variant),
        );
        hypergraph.bindDomainNode(compSlot, derived.artifact.domain, (derived.artifact.index + 1) * 100);
        for (const op of operands) {
          hypergraph.bindDomainNode(compSlot, op.artifact.domain, (op.artifact.index + 1) * 100);
        }

        const derivedOrig = normalizeValueToBaseUnit(derived.param.value, derived.param.unit);
        const firstOpDim = effectiveNorm.get(operands[0]!.param.fqn)!.dim;
        const opDimMismatch = operands.some((op) => {
          const opDim = effectiveNorm.get(op.param.fqn)!.dim;
          return Boolean(firstOpDim && opDim && !areDimensionsEqual(firstOpDim, opDim));
        });
        const targetDimMismatch = Boolean(
          derivedOrig.dim && firstOpDim && !areDimensionsEqual(derivedOrig.dim, firstOpDim),
        );
        const dimMismatch = opDimMismatch || targetDimMismatch;

        if (dimMismatch) {
          const msg = `Dimensional mismatch across rollup '${rollup.rawExpr}' and '${derived.param.fqn}' (${derived.param.unit}).`;
          const conflict: ConflictClause = {
            literals: [],
            explanation: msg,
            culpritEntities: [derived.param.fqn, ...operands.map((o) => o.param.fqn)],
            theoryName: "DimensionalTheoryOracle",
          };
          conflicts.push(conflict);
          hypergraph.recordTheoryConflict(compSlot, conflict);
          conflictedFiles.add(derived.artifact.index);
          for (const op of operands) conflictedFiles.add(op.artifact.index);
          paneDiagnostics[derived.artifact.index]!.push({
            startLine: derived.param.line,
            startCol: derived.param.startCol,
            endLine: derived.param.line,
            endCol: derived.param.endCol,
            severity: "error",
            code: "POLYGLOT_DIM_MISMATCH",
            message: msg,
          });
        }

        const rollupEval = evaluateRollupBase(item);
        const absDiff = Math.abs(derivedOrig.value - rollupEval.value);
        const relDiff = absDiff / Math.max(1e-9, Math.abs(derivedOrig.value), Math.abs(rollupEval.value));
        const relTol = d.toleranceRel ?? 1e-3;
        const withinTol = (d.toleranceAbs !== undefined && absDiff <= d.toleranceAbs) || relDiff <= relTol;
        const convertedRollupVal = convertBaseValueToTargetUnit(rollupEval.value, derived.param.unit);

        if (!dimMismatch && !itemHasDriverConflict && !(d.policy === "approve" && !withinTol)) {
          if (rollup.op === "sum" || rollup.op === "add" || rollup.op === "sub") {
            const uniqueOps = new Set(operands.map((o) => o.param.fqn));
            if (uniqueOps.size === operands.length && !uniqueOps.has(derived.param.fqn)) {
              const scale = d.transform?.scale ?? 1;
              const offset = d.transform?.offset ?? 0;
              const coeffs: Record<string, number> = { [derived.param.fqn]: 1 };
              operands.forEach((op, idx) => {
                const sign = rollup.op === "sub" && idx > 0 ? -1 : 1;
                coeffs[op.param.fqn] = -scale * sign;
              });
              const eps = Math.max(
                1e-9,
                d.toleranceAbs ?? 0,
                relTol * Math.max(1e-9, Math.abs(derivedOrig.value), Math.abs(rollupEval.value)),
              );
              coordinator.assertLiteral({
                predicate: "hyperplane",
                args: [coeffs, "<=", offset + eps],
                domain: "constraint",
              });
              coordinator.assertLiteral({
                predicate: "hyperplane",
                args: [coeffs, ">=", offset - eps],
                domain: "constraint",
              });
            }
          }
        }

        const linkSat = withinTol && !dimMismatch && !itemHasDriverConflict;
        let linkStatus: "SAT" | "UNSAT" | "STALE" = linkSat ? "SAT" : "UNSAT";

        if (itemHasDriverConflict) {
          hypergraph.recordTheoryConflict(compSlot, conflicts[conflicts.length - 1]!);
        } else if (!dimMismatch && !withinTol) {
          const isDerivedEdited =
            options?.editedFileIndex !== undefined &&
            derived.artifact.index === options.editedFileIndex &&
            operands.every((op) => op.artifact.index !== options.editedFileIndex);
          const allowPending =
            options?.editedFileIndex !== undefined &&
            operands.some((op) => op.artifact.index === options.editedFileIndex || reachableFromEdit.has(op.param.fqn));

          const outcome = handleLinkDivergence({
            compSlot,
            d,
            lhsLabel: derived.param.fqn,
            lhsValueText: `${derived.param.value} ${derived.param.unit}`.trim(),
            lhsSpan: {
              fileIndex: derived.artifact.index,
              line: derived.param.line,
              startCol: derived.param.startCol,
              endCol: derived.param.endCol,
            },
            lhsFqn: derived.param.fqn,
            rhsLabel: rollup.rawExpr,
            rhsValueText: `${convertedRollupVal} ${derived.param.unit}`.trim(),
            rhsFqn: operands[0]!.param.fqn,
            writeTarget: derived,
            sourceName: rollup.rawExpr,
            targetBaseValue: rollupEval.value,
            allowPending,
            isDerivedEdited,
            revertTarget: derived,
            authorityLabel: rollup.rawExpr,
            authorityFileName: operands.map((o) => o.artifact.fileName).join(", "),
          });
          linkStatus = outcome.status;
          if (d.policy !== "approve" && d.policy !== "locked") {
            effectiveNorm.set(derived.param.fqn, {
              value: rollupEval.value,
              dim: derivedOrig.dim ?? rollupEval.dim,
              fileName: derived.artifact.fileName,
            });
            if (allowPending && !outcome.didDerivedEdit) {
              reachableFromEdit.add(derived.param.fqn);
            }
          }
        } else if (linkSat) {
          hypergraph.recordTheorySat(compSlot, []);
          if (
            options?.editedFileIndex !== undefined &&
            operands.some((op) => op.artifact.index === options.editedFileIndex || reachableFromEdit.has(op.param.fqn))
          ) {
            reachableFromEdit.add(derived.param.fqn);
          }
        }

        pushVariableLinkRecord(
          { d, lhs: derived, rhs: operands[0]! },
          linkSat,
          relDiff,
          linkStatus,
          undefined,
          [
            {
              domainLabel: derived.artifact.domainName,
              fqn: derived.param.fqn,
              bindingSyntax: d.kind,
              valueText: `${derived.param.value} ${derived.param.unit}`.trim(),
            },
            ...operands.map((op) => ({
              domainLabel: op.artifact.domainName,
              fqn: op.param.fqn,
              bindingSyntax: d.kind,
              valueText: `${op.param.value} ${op.param.unit}`.trim(),
            })),
          ],
          `${derived.param.name} ← ${rollup.rawExpr}`,
          `== ${convertedRollupVal}${derived.param.unit ? ` ${derived.param.unit}` : ""}`,
        );
        continue;
      }

      const link = item;
      const { d, lhs, rhs } = link;
      const authority = link.authority!;
      const derived = link.derived!;

      const compSlot = hypergraph.createThread(
        3000 + ++componentSlotIdx,
        1,
        mapRelationTagToThreadRelation(d.relation),
        variantToBranchId(d.variant),
      );
      hypergraph.bindDomainNode(compSlot, lhs.artifact.domain, (lhs.artifact.index + 1) * 100);
      hypergraph.bindDomainNode(compSlot, rhs.artifact.domain, (rhs.artifact.index + 1) * 100);

      const authEff = effectiveNorm.get(authority.param.fqn)!;
      const derivedOrig = normalizeValueToBaseUnit(derived.param.value, derived.param.unit);
      const lhsNorm = authority === lhs ? authEff : derivedOrig;
      const rhsNorm = authority === rhs ? authEff : derivedOrig;

      const dimMismatch = Boolean(lhsNorm.dim && rhsNorm.dim && !areDimensionsEqual(lhsNorm.dim, rhsNorm.dim));
      if (dimMismatch) {
        const msg = `Dimensional mismatch across '${lhs.param.fqn}' (${lhs.param.unit}) and '${rhs.param.fqn}' (${rhs.param.unit}).`;
        const conflict: ConflictClause = {
          literals: [],
          explanation: msg,
          culpritEntities: [lhs.param.fqn, rhs.param.fqn],
          theoryName: "DimensionalTheoryOracle",
        };
        conflicts.push(conflict);
        hypergraph.recordTheoryConflict(compSlot, conflict);
        conflictedFiles.add(lhs.artifact.index);
        conflictedFiles.add(rhs.artifact.index);
        paneDiagnostics[lhs.artifact.index]!.push({
          startLine: lhs.param.line,
          startCol: lhs.param.startCol,
          endLine: lhs.param.line,
          endCol: lhs.param.endCol,
          severity: "error",
          code: "POLYGLOT_DIM_MISMATCH",
          message: msg,
        });
      }

      const { scale, offset, expectedLhsVal, relDiff, withinTol } = evaluateLinkMetrics(
        lhsNorm.value,
        rhsNorm.value,
        d,
      );
      const expectedDerivedBase =
        authority === rhs
          ? scale * authEff.value + offset
          : Math.abs(scale) > 1e-12
            ? (authEff.value - offset) / scale
            : authEff.value;

      if (!(d.policy === "approve" && !withinTol)) {
        assertLinkConstraint(lhs.param.fqn, rhs.param.fqn, lhsNorm.value, expectedLhsVal, d);
      }

      const linkSat = withinTol && !dimMismatch && !itemHasDriverConflict;
      let linkStatus: "SAT" | "UNSAT" | "STALE" = linkSat ? "SAT" : "UNSAT";

      if (itemHasDriverConflict) {
        hypergraph.recordTheoryConflict(compSlot, conflicts[conflicts.length - 1]!);
      } else if (!dimMismatch && !withinTol) {
        const isDerivedEdited =
          options?.editedFileIndex !== undefined &&
          derived.artifact.index === options.editedFileIndex &&
          authority.artifact.index !== options.editedFileIndex;
        const allowPending =
          options?.editedFileIndex !== undefined &&
          (authority.artifact.index === options.editedFileIndex || reachableFromEdit.has(authority.param.fqn));

        const outcome = handleLinkDivergence({
          compSlot,
          d,
          lhsLabel: lhs.param.fqn,
          lhsValueText: `${lhs.param.value} ${lhs.param.unit}`.trim(),
          lhsSpan: {
            fileIndex: lhs.artifact.index,
            line: lhs.param.line,
            startCol: lhs.param.startCol,
            endCol: lhs.param.endCol,
          },
          lhsFqn: lhs.param.fqn,
          rhsLabel: rhs.param.fqn,
          rhsValueText: `${rhs.param.value} ${rhs.param.unit}`.trim(),
          rhsSpan: {
            fileIndex: rhs.artifact.index,
            line: rhs.param.line,
            startCol: rhs.param.startCol,
            endCol: rhs.param.endCol,
          },
          rhsFqn: rhs.param.fqn,
          writeTarget: derived,
          sourceName: authEff.fileName,
          targetBaseValue: expectedDerivedBase,
          allowPending,
          isDerivedEdited,
          revertTarget: derived,
          authorityLabel: authority.param.fqn,
          authorityFileName: authority.artifact.fileName,
        });
        linkStatus = outcome.status;
        if (d.policy !== "approve" && d.policy !== "locked") {
          effectiveNorm.set(derived.param.fqn, {
            value: expectedDerivedBase,
            dim: derivedOrig.dim ?? authEff.dim,
            fileName: derived.artifact.fileName,
          });
          if (allowPending && !outcome.didDerivedEdit) {
            reachableFromEdit.add(derived.param.fqn);
          }
        }
      } else if (linkSat) {
        hypergraph.recordTheorySat(compSlot, []);
        if (
          options?.editedFileIndex !== undefined &&
          (authority.artifact.index === options.editedFileIndex || reachableFromEdit.has(authority.param.fqn))
        ) {
          reachableFromEdit.add(derived.param.fqn);
        }
      }

      pushVariableLinkRecord(link, linkSat, relDiff, linkStatus);
    }
  };

  const topoQueue: string[] = [];
  for (const [fqn, deg] of inDegree.entries()) {
    if (deg === 0) topoQueue.push(fqn);
  }
  for (let qi = 0; qi < topoQueue.length; qi++) {
    const u = topoQueue[qi]!;
    processTargetNodeLinks(u);
    for (const v of outgoingTargetsBySource.get(u) ?? []) {
      const nextDeg = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, nextDeg);
      if (nextDeg === 0) topoQueue.push(v);
    }
  }

  // Record cyclic / remaining unidirectional links without propagation
  for (const link of uniLinks) {
    if (processedUniLinks.has(link)) continue;
    const { d, lhs, rhs } = link;
    const compSlot = hypergraph.createThread(
      3000 + ++componentSlotIdx,
      1,
      mapRelationTagToThreadRelation(d.relation),
      variantToBranchId(d.variant),
    );
    hypergraph.bindDomainNode(compSlot, lhs.artifact.domain, (lhs.artifact.index + 1) * 100);
    hypergraph.bindDomainNode(compSlot, rhs.artifact.domain, (rhs.artifact.index + 1) * 100);
    const lhsNorm = normalizeValueToBaseUnit(lhs.param.value, lhs.param.unit);
    const rhsNorm = normalizeValueToBaseUnit(rhs.param.value, rhs.param.unit);
    const { expectedLhsVal, relDiff } = evaluateLinkMetrics(lhsNorm.value, rhsNorm.value, d);
    assertLinkConstraint(lhs.param.fqn, rhs.param.fqn, lhsNorm.value, expectedLhsVal, d);
    if (conflicts.length > 0) {
      hypergraph.recordTheoryConflict(compSlot, conflicts[0]!);
    }
    pushVariableLinkRecord(link, false, relDiff);
  }

  // 4c-bi. Process bidirectional (<->) links
  for (const link of biLinks) {
    const { d, lhs, rhs } = link;
    const compSlot = hypergraph.createThread(
      3000 + ++componentSlotIdx,
      1,
      mapRelationTagToThreadRelation(d.relation),
      variantToBranchId(d.variant),
    );
    hypergraph.bindDomainNode(compSlot, lhs.artifact.domain, (lhs.artifact.index + 1) * 100);
    hypergraph.bindDomainNode(compSlot, rhs.artifact.domain, (rhs.artifact.index + 1) * 100);

    const lhsNorm = normalizeValueToBaseUnit(lhs.param.value, lhs.param.unit);
    const rhsNorm = normalizeValueToBaseUnit(rhs.param.value, rhs.param.unit);
    const dimMismatch = Boolean(lhsNorm.dim && rhsNorm.dim && !areDimensionsEqual(lhsNorm.dim, rhsNorm.dim));

    if (dimMismatch) {
      const msg = `Dimensional mismatch across '${lhs.param.fqn}' (${lhs.param.unit}) and '${rhs.param.fqn}' (${rhs.param.unit}).`;
      const conflict: ConflictClause = {
        literals: [],
        explanation: msg,
        culpritEntities: [lhs.param.fqn, rhs.param.fqn],
        theoryName: "DimensionalTheoryOracle",
      };
      conflicts.push(conflict);
      hypergraph.recordTheoryConflict(compSlot, conflict);
      conflictedFiles.add(lhs.artifact.index);
      conflictedFiles.add(rhs.artifact.index);
      paneDiagnostics[lhs.artifact.index]!.push({
        startLine: lhs.param.line,
        startCol: lhs.param.startCol,
        endLine: lhs.param.line,
        endCol: lhs.param.endCol,
        severity: "error",
        code: "POLYGLOT_DIM_MISMATCH",
        message: msg,
      });
    }

    const { scale, offset, expectedLhsVal, relDiff, withinTol } = evaluateLinkMetrics(lhsNorm.value, rhsNorm.value, d);
    if (!(d.policy === "approve" && !withinTol)) {
      assertLinkConstraint(lhs.param.fqn, rhs.param.fqn, lhsNorm.value, expectedLhsVal, d);
    }

    const linkSat = withinTol && !dimMismatch;
    let linkStatus: "SAT" | "UNSAT" | "STALE" = linkSat ? "SAT" : "UNSAT";
    if (!dimMismatch && !withinTol) {
      // Prepare unit-aware surgical writeback & IDE/LSP suggestedEdits
      const authoritativeIdx = options?.editedFileIndex ?? 0;
      const target =
        lhs.artifact.index === authoritativeIdx ? rhs : rhs.artifact.index === authoritativeIdx ? lhs : rhs;
      const source = target === rhs ? lhs : rhs;
      const sourceBase = source === lhs ? lhsNorm.value : rhsNorm.value;
      const targetBaseValue =
        target === rhs
          ? Math.abs(scale) > 1e-12
            ? (sourceBase - offset) / scale
            : sourceBase
          : scale * sourceBase + offset;

      const outcome = handleLinkDivergence({
        compSlot,
        d,
        lhsLabel: lhs.param.fqn,
        lhsValueText: `${lhs.param.value} ${lhs.param.unit}`.trim(),
        lhsSpan: {
          fileIndex: lhs.artifact.index,
          line: lhs.param.line,
          startCol: lhs.param.startCol,
          endCol: lhs.param.endCol,
        },
        lhsFqn: lhs.param.fqn,
        rhsLabel: rhs.param.fqn,
        rhsValueText: `${rhs.param.value} ${rhs.param.unit}`.trim(),
        rhsSpan: {
          fileIndex: rhs.artifact.index,
          line: rhs.param.line,
          startCol: rhs.param.startCol,
          endCol: rhs.param.endCol,
        },
        rhsFqn: rhs.param.fqn,
        writeTarget: target,
        sourceName: source.artifact.fileName,
        targetBaseValue,
        allowPending: true,
        isDerivedEdited: false,
      });
      linkStatus = outcome.status;
    } else if (linkSat) {
      hypergraph.recordTheorySat(compSlot, []);
    }

    pushVariableLinkRecord(link, linkSat, relDiff, linkStatus);
  }

  // 4b. Optional alias-based drift detection (opt-in via autoAlignByAlias)
  if (options?.autoAlignByAlias) {
    const sources: PolyglotModelSource[] = [];
    for (const art of artifacts) {
      for (const p of art.parameters.values()) {
        sources.push({
          lang: art.lang,
          uri: art.uri ?? art.fileName,
          component: art.namespaceFqn,
          param: p.name,
          value: p.value,
          unit: p.unit || undefined,
          startOffset: p.valueStart,
          endOffset: p.valueEnd,
        });
      }
    }
    const violations = PolyglotDriftChecker.checkDrift(sources);
    for (const v of violations) {
      conflicts.push({
        literals: [],
        explanation: v.message,
        culpritEntities: [`${v.sourceA.component}.${v.sourceA.param}`, `${v.sourceB.component}.${v.sourceB.param}`],
        theoryName: "PolyglotDriftChecker",
      });
      const idxA = artifacts.findIndex((a) => (a.uri ?? a.fileName) === v.sourceA.uri);
      const idxB = artifacts.findIndex((a) => (a.uri ?? a.fileName) === v.sourceB.uri);
      if (idxA >= 0) {
        conflictedFiles.add(idxA);
        paneDiagnostics[idxA]!.push({
          startLine: 1,
          startCol: 1,
          endLine: 1,
          endCol: 12,
          severity: "warning",
          code: "POLYGLOT_ALIAS_DRIFT",
          message: v.message,
        });
      }
      if (idxB >= 0) {
        conflictedFiles.add(idxB);
      }
    }
  }

  // 5. Evaluate static algebraic Modelica equations via evaluateCfdExpression
  const evaluatedEquations: EvaluatedEquationRecord[] = [];
  if (providers?.evaluateCfdExpression) {
    for (const art of artifacts) {
      if (art.equations.length === 0) continue;
      const resolver = (ident: string): number | undefined => art.parameters.get(ident)?.value;
      for (const eq of art.equations) {
        // Differential or compound LHS equations (e.g. `T_avr * der(Vt) = ...`) are not constant bindings
        if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(eq.lhs.trim())) continue;
        try {
          // Pass a scratch diagnostics array so symbolic equations with state variables fail silently
          const silentDiagnostics: Array<{
            severity: "error" | "info" | "warning";
            message: string;
            expression?: string;
          }> = [];
          const val = providers.evaluateCfdExpression(eq.rhs, resolver, silentDiagnostics);
          if (silentDiagnostics.length === 0 && typeof val === "number" && Number.isFinite(val)) {
            evaluatedEquations.push({
              paneIndex: art.index,
              fileName: art.fileName,
              language: art.lang,
              lhs: eq.lhs,
              rhsExpression: eq.rhs,
              evaluatedValue: val,
              unit: eq.unit,
            });
            const lhsParam = art.parameters.get(eq.lhs);
            const targetFqn = lhsParam ? lhsParam.fqn : `${art.namespaceFqn}::${eq.lhs}`;
            coordinator.assertLiteral({
              predicate: "bound",
              args: [targetFqn, "==", val],
              domain: "constraint",
              sourceContext: { fileIndex: art.index, fileName: art.fileName, line: eq.line },
            });
          }
        } catch {
          // Ignore unevaluatable symbolic equations
        }
      }
    }
  }

  // 6. Run CAD/FEA/CFD/STEP subgraph physics & port bindings when providers are available
  const portBindings: GenericPortBinding[] = [];
  const feaMaxVonMisesByFile = new Map<number, number>();
  const scadArtifacts = artifacts.filter((a) => a.lang === "scad" && a.scadEval);
  const feaArtifacts = artifacts.filter((a) => a.lang === "fea" && a.feaDoc);
  const cfdArtifacts = artifacts.filter((a) => a.lang === "cfd" && a.cfdDoc);
  const stepArtifacts = artifacts.filter((a) => a.lang === "step" && a.stepEntities);

  const matchCadForCae = (caeArt: GenericExtractedArtifact) => {
    const meshRefs = caeArt.directives
      .filter((d) => d.kind === "@mesh_source" || d.kind === "*INCLUDE")
      .map((d) => d.targetExpr.split(/[\\/]/).pop()?.toLowerCase() ?? "");
    const matched = scadArtifacts.find((cad) => meshRefs.includes(cad.fileName.toLowerCase()));
    return { cad: matched ?? scadArtifacts[0], hasExplicitRef: Boolean(matched || meshRefs.length > 0) };
  };

  if (providers && scadArtifacts.length > 0 && feaArtifacts.length > 0) {
    for (const fea of feaArtifacts) {
      const { cad, hasExplicitRef } = matchCadForCae(fea);
      if (!cad) continue;
      const bbox = cad.scadEval!.boundingBox;
      const width = Math.max(0.01, Math.abs((bbox.max[0] ?? 1) - (bbox.min[0] ?? 0)));
      const height = Math.max(0.01, Math.abs((bbox.max[1] ?? 1) - (bbox.min[1] ?? 0)));
      const depth = Math.max(0.01, Math.abs((bbox.max[2] ?? 1) - (bbox.min[2] ?? 0)));

      for (const p of cad.ports) {
        const boundInFea =
          (fea.feaDoc!.boundaries ?? []).some((b) => String(b.target).toLowerCase() === p.name.toLowerCase()) ||
          (fea.feaDoc!.cloads ?? []).some((c) => String(c.target).toLowerCase() === p.name.toLowerCase()) ||
          fea.directives.some(
            (d) => d.kind === "@port_map" && d.sourceExpr.toLowerCase().includes(p.name.toLowerCase()),
          );
        portBindings.push({
          portName: p.name,
          cadPortType: p.kind,
          cadNormal: p.normal ?? [0, 0, 1],
          cadFileName: cad.fileName,
          cadLine: p.line,
          caeFileName: fea.fileName,
          caeTargetKind: p.kind === "load" ? "*CLOAD" : "*BOUNDARY",
          caePatchSpec: p.name,
          caeLine: 1,
          isBound: boundInFea,
        });
        if (!boundInFea && hasExplicitRef) {
          const msg = `CAD boundary port '${p.name}' (${cad.fileName}:${p.line}) is unbound in FEA model '${fea.fileName}'.`;
          conflicts.push({
            literals: [],
            explanation: msg,
            culpritEntities: [`${cad.namespaceFqn}::${p.name}`, fea.namespaceFqn],
            theoryName: "CaeContractOracle",
          });
          conflictedFiles.add(cad.index);
          conflictedFiles.add(fea.index);
          paneDiagnostics[fea.index]!.push({
            startLine: 1,
            startCol: 1,
            endLine: 1,
            endCol: 12,
            severity: "warning",
            code: "POLYGLOT_UNBOUND_PORT",
            message: msg,
          });
        }
      }

      try {
        if (providers.Tet4Mesher && providers.FeaSolver) {
          const firstMat = fea.feaDoc!.materials.values().next().value;
          const E = firstMat?.E ?? fea.parameters.get("E")?.value ?? 2.1e11;
          const nu = firstMat?.nu ?? fea.parameters.get("nu")?.value ?? 0.3;
          const rho = fea.parameters.get("rho")?.value ?? 7850;
          const yieldStrength = fea.parameters.get("yield_strength")?.value ?? 250e6;
          const mesh = providers.Tet4Mesher.createBoxMesh({
            width,
            height,
            depth,
            nx: 6,
            ny: 3,
            nz: 3,
            faceTags: { xmin: "fixed", xmax: "load" },
          });
          providers.MeshQualityAnalyzer?.analyze(mesh);
          const solver = new providers.FeaSolver(mesh, { E, nu, rho, yieldStrength });
          const fixedNodes = new Set<number>(mesh.boundaryNodes.get("xmin") ?? [0]);
          const loadNodes = mesh.boundaryNodes.get("xmax") ?? [mesh.numNodes - 1];
          const totalLoad = fea.feaDoc!.cloads?.[0]?.magnitude ?? 1000;
          const perNode = totalLoad / Math.max(1, loadNodes.length);
          const nodalLoads = new Map<number, [number, number, number]>();
          for (const nid of loadNodes) nodalLoads.set(nid, [perNode, 0, 0]);
          const feaOut = solver.step({ fixedNodes, nodalLoads });
          feaMaxVonMisesByFile.set(fea.index, feaOut.maxVonMisesStress);
          coordinator.assertLiteral({
            predicate: "bound",
            args: [`${fea.namespaceFqn}::max_von_mises_stress`, "==", feaOut.maxVonMisesStress],
            domain: "constraint",
          });
          if (feaOut.maxVonMisesStress > yieldStrength) {
            const msg = `FEA peak von Mises stress (${(feaOut.maxVonMisesStress / 1e6).toFixed(2)} MPa) exceeds yield strength (${(yieldStrength / 1e6).toFixed(2)} MPa) in '${fea.fileName}'.`;
            conflicts.push({
              literals: [],
              explanation: msg,
              culpritEntities: [`${fea.namespaceFqn}::max_von_mises_stress`],
              theoryName: "CaeContractOracle",
            });
            conflictedFiles.add(fea.index);
            paneDiagnostics[fea.index]!.push({
              startLine: 1,
              startCol: 1,
              endLine: 1,
              endCol: 12,
              severity: "error",
              code: "POLYGLOT_FEA_YIELD_EXCEEDED",
              message: msg,
            });
          }
        }
      } catch {
        // Non-fatal fallback
      }
    }
  }

  if (providers && scadArtifacts.length > 0 && cfdArtifacts.length > 0) {
    for (const cfd of cfdArtifacts) {
      const { cad, hasExplicitRef } = matchCadForCae(cfd);
      if (!cad) continue;
      for (const p of cad.ports) {
        const hasMarker =
          cfd.ports.some((cp) => cp.name.toLowerCase() === p.name.toLowerCase()) ||
          cfd.directives.some(
            (d) => d.kind === "@port_map" && d.sourceExpr.toLowerCase().includes(p.name.toLowerCase()),
          );
        portBindings.push({
          portName: p.name,
          cadPortType: p.kind,
          cadNormal: p.normal ?? [1, 0, 0],
          cadFileName: cad.fileName,
          cadLine: p.line,
          caeFileName: cfd.fileName,
          caeTargetKind: "boundaryField",
          caePatchSpec: p.name,
          caeLine: 1,
          isBound: hasMarker,
        });
        if (!hasMarker && hasExplicitRef) {
          const msg = `CAD fluid port '${p.name}' (${cad.fileName}:${p.line}) has no matching boundary patch in '${cfd.fileName}'.`;
          conflicts.push({
            literals: [],
            explanation: msg,
            culpritEntities: [`${cad.namespaceFqn}::${p.name}`, cfd.namespaceFqn],
            theoryName: "CaeContractOracle",
          });
          conflictedFiles.add(cad.index);
          conflictedFiles.add(cfd.index);
          paneDiagnostics[cfd.index]!.push({
            startLine: 1,
            startCol: 1,
            endLine: 1,
            endCol: 12,
            severity: "warning",
            code: "POLYGLOT_UNBOUND_PORT",
            message: msg,
          });
        }
      }

      try {
        if (providers.LbmVoxelizer && providers.WebGPULbmRunner) {
          const vx = cfd.parameters.get("inlet_velocity")?.value ?? cfd.parameters.get("U")?.value ?? 2;
          const density = cfd.parameters.get("density")?.value ?? cfd.parameters.get("rho")?.value ?? 1.225;
          const tau = cfd.parameters.get("tau")?.value ?? 0.65;
          const cfg = {
            nx: 12,
            ny: 8,
            nz: 8,
            dx: 0.002,
            dt: 1e-4,
            tau,
            density,
            inletVelocity: [vx, 0, 0] as [number, number, number],
          };
          const bbox = cad.scadEval?.boundingBox;
          const obstacleBoxes: Array<{ min: [number, number, number]; max: [number, number, number] }> = [];
          if (bbox) {
            const spanX = Math.max(1e-4, Math.abs((bbox.max?.[0] ?? 1) - (bbox.min?.[0] ?? 0)));
            const spanY = Math.max(1e-4, Math.abs((bbox.max?.[1] ?? 1) - (bbox.min?.[1] ?? 0)));
            const spanZ = Math.max(1e-4, Math.abs((bbox.max?.[2] ?? 1) - (bbox.min?.[2] ?? 0)));
            const maxSpan = Math.max(spanX, spanY, spanZ);
            const hx = Math.min(0.3, Math.max(0.08, (spanX / maxSpan) * 0.35));
            const hy = Math.min(0.35, Math.max(0.08, (spanY / maxSpan) * 0.35));
            const hz = Math.min(0.35, Math.max(0.08, (spanZ / maxSpan) * 0.35));
            obstacleBoxes.push({
              min: [0.5 - hx, 0.5 - hy, 0.5 - hz],
              max: [0.5 + hx, 0.5 + hy, 0.5 + hz],
            });
          }
          const grid = providers.LbmVoxelizer.voxelize(cfg, { boxes: obstacleBoxes });
          const runner = new providers.WebGPULbmRunner(cfg, grid);
          const lbmOut = runner.step(20);
          coordinator.assertLiteral({
            predicate: "bound",
            args: [`${cfd.namespaceFqn}::pressure_drop_pa`, "==", lbmOut.pressureDropPa],
            domain: "constraint",
          });
        }
      } catch {
        // Non-fatal fallback
      }
    }
  }

  if (providers?.ToleranceStackVerifier && stepArtifacts.length > 0) {
    for (const stepArt of stepArtifacts) {
      const ents = stepArt.stepEntities ?? [];
      const tolByValueId = new Map<string, { upper: number; lower: number }>();
      const tolByTargetId = new Map<string, { upper: number; lower: number }>();
      let fallbackTol: { upper: number; lower: number } | undefined;

      for (const ent of ents) {
        const tUpper = ent.type.toUpperCase();
        if (tUpper.includes("TOLERANCE_VALUE")) {
          const nums = ent.args
            .split(",")
            .map((s) => Number.parseFloat(s.replace(/[^0-9eE+.-]/g, "")))
            .filter((n) => Number.isFinite(n));
          if (nums.length >= 2) {
            const upper = Math.max(nums[0]!, nums[1]!);
            const lower = Math.min(nums[0]!, nums[1]!);
            const rec = { upper, lower: lower > 0 ? -lower : lower };
            tolByValueId.set(ent.id.toUpperCase(), rec);
            fallbackTol ??= rec;
          }
        }
      }
      for (const ent of ents) {
        if (ent.type.toUpperCase().includes("PLUS_MINUS_TOLERANCE")) {
          const refs = ent.args.match(/#\d+/g) ?? [];
          if (refs.length >= 2) {
            const tolRec = tolByValueId.get(refs[0]!.toUpperCase()) ?? tolByValueId.get(refs[1]!.toUpperCase());
            if (tolRec) {
              tolByTargetId.set(refs[0]!.toUpperCase(), tolRec);
              tolByTargetId.set(refs[1]!.toUpperCase(), tolRec);
            }
          }
        }
      }

      const dims = Array.from(stepArt.parameters.values())
        .slice(0, 6)
        .map((p) => {
          const explicitTol = tolByTargetId.get(p.name.toUpperCase()) ?? fallbackTol;
          const synth = Math.max(0.01, Math.abs(p.value) * 0.01);
          return {
            name: p.name,
            nominal: p.value,
            upperTol: explicitTol ? explicitTol.upper : synth,
            lowerTol: explicitTol ? explicitTol.lower : -synth,
            direction: 1 as const,
          };
        });
      if (dims.length > 0) {
        try {
          providers.ToleranceStackVerifier.verify({
            name: stepArt.namespaceFqn,
            dimensions: dims,
          });
        } catch {
          // Non-fatal fallback
        }
      }
    }
  }

  // 6b. Evaluate Computed / Solver-Output Ref directives
  const staleComputedSet = options?.staleComputedKeys ? new Set(options.staleComputedKeys) : undefined;
  for (const d of computedDirectives) {
    const comp = d.computed!;
    const computedIsLhs = d.sourceExpr === comp.rawExpr;
    const paramExpr = computedIsLhs ? d.targetExpr : d.sourceExpr;
    const targetParam = resolveParameterByExpr(artifacts, d.fileIndex, paramExpr);
    const sourceArt = resolveArtifactByTarget(artifacts, d.fileIndex, comp.target);

    const compSlot = hypergraph.createThread(
      3000 + ++componentSlotIdx,
      1,
      mapRelationTagToThreadRelation(d.relation),
      variantToBranchId(d.variant),
    );
    if (targetParam) {
      hypergraph.bindDomainNode(compSlot, targetParam.artifact.domain, (targetParam.artifact.index + 1) * 100);
    }
    if (sourceArt) {
      hypergraph.bindDomainNode(compSlot, sourceArt.domain, (sourceArt.index + 1) * 100);
    }

    const argsJoinedNoSpace = (comp.args ?? []).join(",");
    const argsJoinedSpace = (comp.args ?? []).join(", ");
    const compFnKey = `${comp.target}.${comp.fn}`;
    const compCallKey = `${compFnKey}(${argsJoinedNoSpace})`;
    const isMarkedStale = Boolean(
      staleComputedSet &&
      (staleComputedSet.has(comp.rawExpr) ||
        staleComputedSet.has(compFnKey) ||
        staleComputedSet.has(compCallKey) ||
        staleComputedSet.has(comp.target)),
    );

    let resolvedVal: number | undefined;
    let fromFeaSolverPa = false;
    if (options?.computedValues) {
      const candidates = [
        comp.rawExpr,
        `${compFnKey}(${argsJoinedNoSpace})`,
        `${compFnKey}(${argsJoinedSpace})`,
        compFnKey,
        ...(comp.args?.[0] ? [`${comp.target}.${comp.args[0]}`, `${compFnKey}.${comp.args[0]}`] : []),
      ];
      for (const k of candidates) {
        const v = options.computedValues[k];
        if (typeof v === "number" && Number.isFinite(v)) {
          resolvedVal = v;
          break;
        }
      }
    }

    if (resolvedVal === undefined && sourceArt) {
      if (comp.fn === "volume") {
        const scadAny = sourceArt.scadEval as
          (ScadEvalResultLike & { volume?: unknown; surfaceArea?: unknown; area?: unknown }) | undefined;
        if (typeof scadAny?.volume === "number" && Number.isFinite(scadAny.volume)) {
          resolvedVal = scadAny.volume;
        } else if (providers?.computeMeshVolumeAndArea && scadAny?.mesh) {
          resolvedVal = providers.computeMeshVolumeAndArea(scadAny.mesh).volume;
        } else if (typeof scadAny?.variables?.["volume"] === "number" && Number.isFinite(scadAny.variables["volume"])) {
          resolvedVal = scadAny.variables["volume"];
        }
      } else if (comp.fn === "area" || comp.fn === "projected_area") {
        const scadAny = sourceArt.scadEval as
          (ScadEvalResultLike & { surfaceArea?: unknown; area?: unknown }) | undefined;
        if (typeof scadAny?.surfaceArea === "number" && Number.isFinite(scadAny.surfaceArea)) {
          resolvedVal = scadAny.surfaceArea;
        } else if (typeof scadAny?.area === "number" && Number.isFinite(scadAny.area)) {
          resolvedVal = scadAny.area;
        } else if (providers?.computeMeshVolumeAndArea && scadAny?.mesh) {
          resolvedVal = providers.computeMeshVolumeAndArea(scadAny.mesh).surfaceArea;
        }
      } else if (comp.fn === "max_von_mises") {
        const solverVal = feaMaxVonMisesByFile.get(sourceArt.index);
        if (typeof solverVal === "number" && Number.isFinite(solverVal)) {
          resolvedVal = solverVal;
          fromFeaSolverPa = true;
        } else {
          const feaAny = sourceArt.feaDoc as
            (InpDocLike & { maxVonMisesStress?: unknown; max_von_mises?: unknown }) | undefined;
          if (typeof feaAny?.maxVonMisesStress === "number" && Number.isFinite(feaAny.maxVonMisesStress)) {
            resolvedVal = feaAny.maxVonMisesStress;
          } else if (typeof feaAny?.max_von_mises === "number" && Number.isFinite(feaAny.max_von_mises)) {
            resolvedVal = feaAny.max_von_mises;
          } else {
            resolvedVal =
              sourceArt.parameters.get("max_von_mises")?.value ??
              sourceArt.parameters.get("max_von_mises_stress")?.value;
          }
        }
      } else if (comp.args?.[0]) {
        const eqMatch = evaluatedEquations.find((eq) => eq.paneIndex === sourceArt.index && eq.lhs === comp.args![0]);
        if (eqMatch && Number.isFinite(eqMatch.evaluatedValue)) {
          resolvedVal = eqMatch.evaluatedValue;
        }
      }
    }

    if (isMarkedStale || resolvedVal === undefined) {
      const diagFileIdx = targetParam?.artifact.index ?? d.fileIndex;
      const msg = isMarkedStale
        ? `Computed solver/geometry reference '${comp.rawExpr}' is stale.`
        : `Computed solver/geometry reference '${comp.rawExpr}' has no resolved value.`;
      hypergraph.markStale(compSlot);
      if (targetParam) {
        hypergraph.markBlastRadiusStale(targetParam.artifact.domain, (targetParam.artifact.index + 1) * 100, {
          branchId: variantToBranchId(d.variant),
        });
      }
      staleFiles.add(diagFileIdx);
      paneDiagnostics[diagFileIdx]!.push({
        startLine: targetParam?.param.line ?? d.line,
        startCol: targetParam?.param.startCol ?? 1,
        endLine: targetParam?.param.line ?? d.line,
        endCol: targetParam?.param.endCol ?? 20,
        severity: "warning",
        code: "POLYGLOT_THREAD_COMPUTED_STALE",
        message: msg,
      });
      if (targetParam) {
        const compArtifact = sourceArt ?? targetParam.artifact;
        pushVariableLinkRecord(
          {
            d,
            lhs: targetParam,
            rhs: {
              artifact: compArtifact,
              param: {
                name: comp.rawExpr,
                fqn: comp.rawExpr,
                value: NaN,
                rawValueText: "STALE",
                unit: targetParam.param.unit,
                line: d.line,
                startCol: 1,
                endCol: 1,
              },
            },
          },
          false,
          0,
          "STALE",
          "Computed value stale",
          [
            {
              domainLabel: targetParam.artifact.domainName,
              fqn: targetParam.param.fqn,
              bindingSyntax: d.kind,
              valueText: `${targetParam.param.value} ${targetParam.param.unit}`.trim(),
            },
            {
              domainLabel: sourceArt?.domainName ?? comp.target,
              fqn: comp.rawExpr,
              bindingSyntax: d.kind,
              valueText: "STALE",
            },
          ],
          `${targetParam.param.name} ← ${comp.rawExpr}`,
          "STALE",
        );
      }
      continue;
    }

    if (!targetParam) continue;

    const computedBase = fromFeaSolverPa
      ? normalizeValueToBaseUnit(resolvedVal, "Pa").value
      : normalizeValueToBaseUnit(resolvedVal, targetParam.param.unit).value;
    const scale = d.transform?.scale ?? 1;
    const offset = d.transform?.offset ?? 0;
    const expectedParamBase = scale * computedBase + offset;
    const convertedExpectedVal = convertBaseValueToTargetUnit(expectedParamBase, targetParam.param.unit);
    const paramNorm =
      effectiveNorm.get(targetParam.param.fqn) ??
      normalizeValueToBaseUnit(targetParam.param.value, targetParam.param.unit);

    const absDiff = Math.abs(paramNorm.value - expectedParamBase);
    const relDiff = absDiff / Math.max(1e-9, Math.abs(paramNorm.value), Math.abs(expectedParamBase));
    const relTol = d.toleranceRel ?? 1e-3;
    const withinTol = (d.toleranceAbs !== undefined && absDiff <= d.toleranceAbs) || relDiff <= relTol;

    let linkStatus: "SAT" | "UNSAT" | "STALE" = withinTol ? "SAT" : "UNSAT";
    if (withinTol) {
      hypergraph.recordTheorySat(compSlot, []);
    } else {
      const computedIsAuth =
        (!computedIsLhs && d.direction === "<-") || (computedIsLhs && d.direction === "->") || d.direction === "<->";
      const isDerivedEdited =
        computedIsAuth &&
        d.direction !== "<->" &&
        options?.editedFileIndex !== undefined &&
        targetParam.artifact.index === options.editedFileIndex &&
        sourceArt?.index !== options.editedFileIndex;
      const allowPending =
        computedIsAuth &&
        options?.editedFileIndex !== undefined &&
        (sourceArt
          ? sourceArt.index === options.editedFileIndex
          : options.editedFileIndex !== targetParam.artifact.index);

      const outcome = handleLinkDivergence({
        compSlot,
        d,
        lhsLabel: targetParam.param.fqn,
        lhsValueText: `${targetParam.param.value} ${targetParam.param.unit}`.trim(),
        lhsSpan: {
          fileIndex: targetParam.artifact.index,
          line: targetParam.param.line,
          startCol: targetParam.param.startCol,
          endCol: targetParam.param.endCol,
        },
        lhsFqn: targetParam.param.fqn,
        rhsLabel: comp.rawExpr,
        rhsValueText: `${convertedExpectedVal} ${targetParam.param.unit}`.trim(),
        rhsFqn: comp.rawExpr,
        writeTarget: computedIsAuth ? targetParam : undefined,
        sourceName: sourceArt?.fileName ?? comp.rawExpr,
        targetBaseValue: expectedParamBase,
        allowPending,
        isDerivedEdited,
        revertTarget: targetParam,
        authorityLabel: comp.rawExpr,
        authorityFileName: sourceArt?.fileName ?? comp.target,
      });
      linkStatus = outcome.status;
    }

    const compArtifact = sourceArt ?? targetParam.artifact;
    pushVariableLinkRecord(
      {
        d,
        lhs: targetParam,
        rhs: {
          artifact: compArtifact,
          param: {
            name: comp.rawExpr,
            fqn: comp.rawExpr,
            value: convertedExpectedVal,
            rawValueText: String(convertedExpectedVal),
            unit: targetParam.param.unit,
            line: d.line,
            startCol: 1,
            endCol: 1,
          },
        },
      },
      withinTol,
      relDiff,
      linkStatus,
      undefined,
      [
        {
          domainLabel: targetParam.artifact.domainName,
          fqn: targetParam.param.fqn,
          bindingSyntax: d.kind,
          valueText: `${targetParam.param.value} ${targetParam.param.unit}`.trim(),
        },
        {
          domainLabel: compArtifact.domainName,
          fqn: comp.rawExpr,
          bindingSyntax: d.kind,
          valueText: `${convertedExpectedVal} ${targetParam.param.unit}`.trim(),
        },
      ],
      `${targetParam.param.name} ${d.direction === "->" && !computedIsLhs ? "→" : "←"} ${comp.rawExpr}`,
      `== ${convertedExpectedVal}${targetParam.param.unit ? ` ${targetParam.param.unit}` : ""}`,
    );
  }

  // 7. Run Nelson-Oppen SAT fixpoint
  const satRes = coordinator.checkSat();
  if (!satRes.isSat && satRes.conflict) {
    conflicts.push(satRes.conflict);
    for (const art of artifacts) {
      if (art.requirements.length > 0) {
        conflictedFiles.add(art.index);
        paneDiagnostics[art.index]!.push({
          startLine: 1,
          startCol: 1,
          endLine: 1,
          endCol: 12,
          severity: "error",
          code: "POLYGLOT_THEORY_CONFLICT",
          message: satRes.conflict.explanation,
        });
      }
    }
  }

  const isSat = conflicts.length === 0 && satRes.isSat;
  if (isSat) {
    hypergraph.recordTheorySat(threadSlot, satRes.sharedEqualities);
  } else if (conflicts[0]) {
    hypergraph.recordTheoryConflict(threadSlot, conflicts[0]);
  }
  artifacts.forEach((art, idx) => {
    const slot = artSlots[idx]!;
    if (conflictedFiles.has(art.index)) {
      hypergraph.recordTheoryConflict(slot, conflicts[0] ?? satRes.conflict!);
    } else if (staleFiles.has(art.index)) {
      hypergraph.markStale(slot);
    } else {
      hypergraph.recordTheorySat(slot, satRes.sharedEqualities);
    }
  });

  // Compute surgical updatedCodes when editedFileIndex triggered writeback edits
  let updatedCodes: string[] | undefined;
  if (pendingEdits.size > 0) {
    updatedCodes = files.map((f, idx) => {
      const edits = pendingEdits.get(idx);
      if (!edits || edits.length === 0) return f.content;
      const sorted = [...edits].sort((a, b) => b.start - a.start);
      let out = f.content;
      for (const e of sorted) {
        out = out.slice(0, e.start) + e.text + out.slice(e.end);
      }
      return out;
    });
  }

  const uniqueDomains = Array.from(new Set(artifacts.map((a) => a.domainName)));
  const hypergraphNodes: GenericHypergraphNode[] = artifacts.map((a) => ({
    paneIndex: a.index,
    fileName: a.fileName,
    uri: a.uri,
    lang: a.lang,
    formatLabel: a.lang.toUpperCase(),
    namespaceFqn: a.namespaceFqn,
    domainName: a.domainName,
    oracleName: DOMAIN_META[a.domain]?.oracle ?? "ConstraintTheoryOracle",
    status: conflictedFiles.has(a.index) ? "CONFLICT" : staleFiles.has(a.index) ? "STALE" : "SYNCED",
    distanceFromEdit: a.index === (options?.editedFileIndex ?? 0) ? 0 : 1,
  }));

  const elapsedMs = Math.max(
    0.1,
    Number(((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2)),
  );
  return {
    mode: "generic",
    scenarioId: "workspace-digital-thread",
    scenarioTitle: `${uniqueDomains.join(" + ")} (${artifacts.length} Files)`,
    status: isSat ? "SAT" : "UNSAT",
    isSat,
    elapsedMs,
    iterations: Math.max(1, satRes.iterations || 1),
    fileCount: artifacts.length,
    domains: uniqueDomains,
    artifacts: artifacts.map((a, idx) => ({
      index: a.index,
      fileName: a.fileName,
      uri: a.uri,
      lang: a.lang,
      domain: a.domainName,
      namespaceFqn: a.namespaceFqn,
      diagnostics: paneDiagnostics[idx]!,
    })),
    hypergraphNodes,
    variableLinks,
    portBindings,
    directiveLinks: allDirectives,
    sharedEqualities: satRes.sharedEqualities,
    conflicts,
    evaluatedEquations,
    updatedCodes: updatedCodes ?? files.map((f) => f.content),
    suggestedEdits,
    summaryText: isSat
      ? `SAT across ${artifacts.length} files (${uniqueDomains.join(" ↔ ")}) via ${variableLinks.length} linked parameter(s).`
      : `UNSAT: ${conflicts[0]?.explanation ?? "Cross-domain theory contradiction detected."}`,
  };
}

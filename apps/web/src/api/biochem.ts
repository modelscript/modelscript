// SPDX-License-Identifier: AGPL-3.0-or-later

import { api } from "./client.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. Reaction Balance & Stoichiometry (/api/v1/biochem/balance)
// ─────────────────────────────────────────────────────────────────────────────

export interface BiochemReactionSpec {
  name?: string | undefined;
  reactants: Record<string, number>;
  products: Record<string, number>;
}

export interface BiochemBalanceRequest {
  reactions?: BiochemReactionSpec[] | undefined;
  formulas?: Record<string, string> | undefined;
  tolerance?: number | undefined;
  stoichiometricMatrix?: number[][] | undefined;
}

export interface ReactionBalanceResult {
  name?: string | undefined;
  balanced: boolean;
  elementImbalance: Record<string, number>;
  chargeImbalance: number;
  reactantElements: Record<string, number>;
  productElements: Record<string, number>;
  reactantCharge: number;
  productCharge: number;
  diagnostics: string[];
}

export interface NetworkBalanceResult {
  balanced: boolean;
  results: ReactionBalanceResult[];
  imbalancedIndices: number[];
  diagnostics: string[];
}

export interface StoichiometryAnalysisResult {
  numSpecies: number;
  numReactions: number;
  rank: number;
  conservedMoieties: number[][];
  steadyStateFluxModes: number[][];
}

export interface BiochemBalanceResponse {
  balanced: boolean;
  balance?: NetworkBalanceResult | undefined;
  species?: string[] | undefined;
  stoichiometry: StoichiometryAnalysisResult;
}

export async function checkBiochemBalance(payload: BiochemBalanceRequest): Promise<BiochemBalanceResponse> {
  const { data } = await api.post<BiochemBalanceResponse>("/biochem/balance", payload);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. PT / PH / PS / VLLE Thermodynamic Flash (/api/v1/biochem/flash)
// ─────────────────────────────────────────────────────────────────────────────

export type BiochemFlashMode = "PT" | "PH" | "PS" | "VLLE";
export type BiochemFlashModel = "PR" | "SRK" | "NRTL" | "Wilson" | "ideal" | "UNIQUAC" | "UNIFAC";

export interface BiochemFlashComponent {
  name?: string | undefined;
  Tc?: number | undefined;
  Pc?: number | undefined;
  omega?: number | undefined;
  Psat?: number | undefined;
  antoine?:
    | {
        A: number;
        B: number;
        C: number;
        base?: "10" | "e" | undefined;
      }
    | undefined;
  cpCoeffs?: number[] | undefined;
}

export interface BiochemFlashOptions {
  model?: BiochemFlashModel | undefined;
  kij?: number[][] | undefined;
  tau?: number[][] | undefined;
  alpha?: number[][] | undefined;
  lambda?: number[][] | undefined;
  molarVolumes?: number[] | undefined;
  r?: number[] | undefined;
  q?: number[] | undefined;
  TMin?: number | undefined;
  TMax?: number | undefined;
  TInitial?: number | undefined;
  maxOuterIterations?: number | undefined;
  outerTolerance?: number | undefined;
  maxIterations?: number | undefined;
  tolerance?: number | undefined;
}

export interface BiochemFlashRequest extends BiochemFlashOptions {
  mode?: BiochemFlashMode | undefined;
  components: BiochemFlashComponent[];
  feedZ: number[];
  P: number;
  T?: number | undefined;
  H_target?: number | undefined;
  S_target?: number | undefined;
  options?: BiochemFlashOptions | undefined;
}

export interface BiochemFlashResponse {
  mode: BiochemFlashMode;
  phase: string;
  vaporFraction: number;
  converged: boolean;
  iterations: number;
  x?: number[] | undefined;
  y: number[];
  K?: number[] | undefined;
  T?: number | undefined;
  enthalpy?: number | undefined;
  entropy?: number | undefined;
  outerIterations?: number | undefined;
  liquid1Fraction?: number | undefined;
  liquid2Fraction?: number | undefined;
  x1?: number[] | undefined;
  x2?: number[] | undefined;
}

export async function solveBiochemFlash(payload: BiochemFlashRequest): Promise<BiochemFlashResponse> {
  const { data } = await api.post<BiochemFlashResponse>("/biochem/flash", payload);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Joback Group-Contribution Properties (/api/v1/biochem/properties)
// ─────────────────────────────────────────────────────────────────────────────

export interface BiochemPropertiesRequest {
  smiles?: string | undefined;
  groups?: Record<string, number> | undefined;
  input?: string | Record<string, number> | undefined;
}

export interface BiochemPropertiesResponse {
  input: string | Record<string, number>;
  Tb: number;
  Tc: number;
  Pc: number;
  omega: number;
  cpCoeffs: [number, number, number, number];
  groups: Record<string, number>;
}

export async function estimateBiochemProperties(payload: BiochemPropertiesRequest): Promise<BiochemPropertiesResponse> {
  const { data } = await api.post<BiochemPropertiesResponse>("/biochem/properties", payload);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Fed-Batch Dynamic Flux Balance Analysis (/api/v1/biochem/dfba)
// ─────────────────────────────────────────────────────────────────────────────

export interface DfbaMetaboliteInput {
  name: string;
  exchangeFluxIndex: number;
  initialConcentration: number;
  feedConcentration?: number | undefined;
  vmax?: number | undefined;
  km?: number | undefined;
  isSubstrate?: boolean | undefined;
}

export interface BiochemDfbaRequest {
  stoichiometry: number[][];
  lowerBounds: number[];
  upperBounds: number[];
  objective: number[];
  biomassFluxIndex: number;
  initialBiomass: number;
  initialVolume?: number | undefined;
  feedRate?: number | undefined;
  metabolites: DfbaMetaboliteInput[];
  tEnd: number;
  dt: number;
  maxFbaIterations?: number | undefined;
}

export interface BiochemDfbaResponse {
  times: number[];
  volume: number[];
  biomass: number[];
  metabolites: Record<string, number[]>;
  growthRates: number[];
  feasibleSteps: number;
}

export async function runBiochemDfba(payload: BiochemDfbaRequest): Promise<BiochemDfbaResponse> {
  const { data } = await api.post<BiochemDfbaResponse>("/biochem/dfba", payload);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. COMBINE OMEX Validation (/api/v1/biochem/validate/omex)
// ─────────────────────────────────────────────────────────────────────────────

export interface OmexBundleEntryInput {
  location: string;
  format: string;
  master?: boolean | undefined;
  content?: string | undefined;
}

export interface OmexValidateRequest {
  manifestXml?: string | undefined;
  entries?: OmexBundleEntryInput[] | undefined;
  files?: Record<string, string> | undefined;
}

export interface OmexManifestEntry {
  location: string;
  format: string;
  master?: boolean | undefined;
}

export interface OmexValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  location?: string | undefined;
}

export interface OmexValidateResponse {
  valid: boolean;
  entryCount: number;
  manifest: OmexManifestEntry[];
  issues: OmexValidationIssue[];
  validation: {
    valid: boolean;
    issues: OmexValidationIssue[];
  };
}

export async function validateOmex(payload: OmexValidateRequest): Promise<OmexValidateResponse> {
  const { data } = await api.post<OmexValidateResponse>("/biochem/validate/omex", payload);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. PEtab Validation (/api/v1/biochem/validate/petab)
// ─────────────────────────────────────────────────────────────────────────────

export interface PetabValidateRequest {
  yaml?: string | undefined;
  parametersTsv: string;
  conditionsTsv: string;
  observablesTsv: string;
  measurementsTsv: string;
}

export interface PetabValidationIssue {
  severity: "error" | "warning";
  code: string;
  table: "yaml" | "parameters" | "conditions" | "observables" | "measurements";
  rowIndex?: number | undefined;
  id?: string | undefined;
  message: string;
}

export interface PetabValidateResponse {
  valid: boolean;
  counts: {
    parameters: number;
    conditions: number;
    observables: number;
    measurements: number;
  };
  issues: PetabValidationIssue[];
  validation: {
    valid: boolean;
    issues: PetabValidationIssue[];
  };
  problem: Record<string, unknown>;
}

export async function validatePetab(payload: PetabValidateRequest): Promise<PetabValidateResponse> {
  const { data } = await api.post<PetabValidateResponse>("/biochem/validate/petab", payload);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. DEXPI P&ID SVG Synthesis (/api/v1/biochem/diagram/dexpi)
// ─────────────────────────────────────────────────────────────────────────────

export interface DexpiDiagramOptions {
  theme?: "dark" | "light" | undefined;
  showStreamTable?: boolean | undefined;
  showInlineOverlays?: boolean | undefined;
}

export interface DexpiDiagramRequest extends DexpiDiagramOptions {
  xml: string;
  title?: string | undefined;
  options?: DexpiDiagramOptions | undefined;
}

export interface DexpiDiagramResponse {
  pid: {
    schemaVersion?: string | undefined;
    originatingSystem?: string | undefined;
    equipment: Array<{
      id: string;
      tagName: string;
      componentClass: string;
      attributes?: Record<string, string> | undefined;
    }>;
    pipingNetworkSegments: Array<{
      id: string;
      tagName?: string | undefined;
      componentClass: string;
      fromId?: string | undefined;
      toId?: string | undefined;
    }>;
    instrumentationFunctions: Array<{
      id: string;
      tagName: string;
      componentClass: string;
      processVariable?: string | undefined;
      targetId?: string | undefined;
    }>;
  };
  diagram: {
    title: string;
    nodes: Array<{
      id: string;
      kind: string;
      tag: string;
      label: string;
      x: number;
      y: number;
      width: number;
      height: number;
      subtitle?: string | undefined;
    }>;
    edges: Array<{
      id: string;
      from: string;
      to: string;
      label: string;
      kind: "process" | "instrument" | "utility";
    }>;
    streamTable: Array<Record<string, unknown>>;
    svg: string;
    width: number;
    height: number;
  };
}

export async function renderDexpiDiagram(payload: DexpiDiagramRequest): Promise<DexpiDiagramResponse> {
  const { data } = await api.post<DexpiDiagramResponse>("/biochem/diagram/dexpi", payload);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. Metabolic Flux SVG Diagram (/api/v1/biochem/diagram/flux)
// ─────────────────────────────────────────────────────────────────────────────

export interface MetabolicMetaboliteInput {
  id: string;
  name?: string | undefined;
  label?: string | undefined;
  compartment?: string | undefined;
  isPrimary?: boolean | undefined;
}

export interface MetabolicParticipantRef {
  metabolite: string;
  stoichiometry?: number | undefined;
}

export interface MetabolicReactionInput {
  id: string;
  name?: string | undefined;
  label?: string | undefined;
  geneReactionRule?: string | undefined;
  reversible?: boolean | undefined;
  reactants: Array<string | MetabolicParticipantRef>;
  products: Array<string | MetabolicParticipantRef>;
}

export interface MetabolicFluxOptions {
  theme?: "dark" | "light" | undefined;
  fluxUnit?: string | undefined;
  minStrokeWidth?: number | undefined;
  maxStrokeWidth?: number | undefined;
  maxFlux?: number | undefined;
}

export interface FluxDiagramRequest {
  network: {
    id?: string | undefined;
    name?: string | undefined;
    title?: string | undefined;
    metabolites: MetabolicMetaboliteInput[];
    reactions: MetabolicReactionInput[];
  };
  fluxes: Record<string, number>;
  options?: MetabolicFluxOptions | undefined;
}

export interface FluxDiagramResponse {
  title: string;
  maxAbsFlux: number;
  fluxUnit: string;
  nodes: Array<{
    id: string;
    kind: "metabolite" | "reaction";
    label: string;
    flux?: number | undefined;
    reversed?: boolean | undefined;
    x: number;
    y: number;
  }>;
  edges: Array<{
    id: string;
    reactionId: string;
    source: string;
    target: string;
    flux: number;
    direction: "forward" | "reverse" | "inactive";
  }>;
  svg: string;
  width: number;
  height: number;
}

export async function renderFluxDiagram(payload: FluxDiagramRequest): Promise<FluxDiagramResponse> {
  const { data } = await api.post<FluxDiagramResponse>("/biochem/diagram/flux", payload);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. SBOL Visual & SBGN Process Description SVG (/api/v1/biochem/diagram/sbol)
// ─────────────────────────────────────────────────────────────────────────────

export interface SbolVisualPartInput {
  id: string;
  label?: string | undefined;
  name?: string | undefined;
  role: string;
  orientation?: "inline" | "reverseComplement" | undefined;
  color?: string | undefined;
}

export interface SbolRegulationInput {
  id?: string | undefined;
  from: string;
  to: string;
  type: "repression" | "activation" | "inhibition" | "stimulation";
  label?: string | undefined;
}

export type SbgnSpeciesKind =
  "macromolecule" | "simple_chemical" | "nucleic_acid_feature" | "perturbing_agent" | "complex" | "source_sink";

export interface SbgnSpeciesInput {
  id: string;
  label?: string | undefined;
  kind: SbgnSpeciesKind;
  compartment?: string | undefined;
  stateVariable?: string | undefined;
}

export interface SbgnProcessInput {
  id: string;
  label?: string | undefined;
  reactants: Array<string | { species: string; stoichiometry?: number | undefined }>;
  products: Array<string | { species: string; stoichiometry?: number | undefined }>;
  modifiers?:
    | Array<{
        species: string;
        kind: "catalysis" | "inhibition" | "necessary_stimulation";
      }>
    | undefined;
}

export type SbolDiagramRequest =
  | {
      mode: "sbol";
      construct: {
        id?: string | undefined;
        name?: string | undefined;
        title?: string | undefined;
        parts: SbolVisualPartInput[];
        regulations?: SbolRegulationInput[] | undefined;
      };
      options?: { theme?: "dark" | "light" | undefined } | undefined;
    }
  | {
      mode: "sbgn";
      network: {
        id?: string | undefined;
        name?: string | undefined;
        title?: string | undefined;
        species: SbgnSpeciesInput[];
        processes: SbgnProcessInput[];
      };
      options?: { theme?: "dark" | "light" | undefined } | undefined;
    };

export interface SbolDiagramResponse {
  mode: "sbol" | "sbgn";
  title: string;
  nodes: Array<{
    id: string;
    label: string;
    role?: string | undefined;
    kind?: string | undefined;
    x: number;
    y: number;
  }>;
  edges: Array<{
    id: string;
    from: string;
    to: string;
    type?: string | undefined;
    kind?: string | undefined;
    label?: string | undefined;
  }>;
  svg: string;
  width: number;
  height: number;
}

export async function renderSbolDiagram(payload: SbolDiagramRequest): Promise<SbolDiagramResponse> {
  const { data } = await api.post<SbolDiagramResponse>("/biochem/diagram/sbol", payload);
  return data;
}

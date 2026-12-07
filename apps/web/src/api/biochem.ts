// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildDexpiPidDiagram,
  type DexpiEquipmentInput,
  type DexpiEquipmentKind,
  type DexpiPidRenderOptions,
  type DexpiPipingInput,
  type DexpiPidModel as DiagramDexpiPidModel,
} from "@modelscript/diagram/dexpi-pid-builder";
import {
  buildMetabolicFluxDiagram,
  type MetabolicFluxOptions as DiagramMetabolicFluxOptions,
  type MetabolicNetworkInput as DiagramMetabolicNetworkInput,
} from "@modelscript/diagram/metabolic-flux-builder";
import {
  buildSbgnProcessDiagram,
  buildSbolVisualDiagram,
  type SbgnNetworkInput as DiagramSbgnNetworkInput,
  type SbgnProcessOptions as DiagramSbgnProcessOptions,
  type SbolConstructInput as DiagramSbolConstructInput,
  type SbolVisualOptions as DiagramSbolVisualOptions,
} from "@modelscript/diagram/sbgn-sbol-builder";
import {
  createOmexBundle,
  parseOmexManifestXml,
  validateOmexBundle,
  type OmexBundleEntry as ExchangeOmexBundleEntry,
} from "@modelscript/exchange/biochem/combine-omex";
import { parseDexpiPid, type DexpiPidModel as ExchangeDexpiPidModel } from "@modelscript/exchange/biochem/dexpi-s88";
import { parsePetabProblem, validatePetabProblem } from "@modelscript/exchange/biochem/petab";
import {
  runDynamicFba,
  type DfbaConfig,
  type DfbaMetaboliteConfig,
} from "@modelscript/simulate/solvers/bio/petab-nlme";
import {
  solvePHFlash,
  solvePSFlash,
  solveVLLEFlash,
  type ThermalFlashComponent,
  type ThermalFlashOptions,
  type VLLEFlashOptions,
} from "@modelscript/simulate/solvers/chem/advanced-thermo";
import {
  analyzeStoichiometry,
  verifyNetworkBalances,
  type NetworkReactionSpec,
} from "@modelscript/simulate/solvers/chem/stoichiometry";
import {
  estimateJobackProperties,
  solvePTFlash,
  type FlashComponent,
  type PTFlashOptions,
} from "@modelscript/simulate/solvers/chem/thermo-flash";

const MAX_DFBA_STEPS = 50_000;
const FLASH_MODES = new Set(["PT", "PH", "PS", "VLLE"]);
const FLASH_MODELS = new Set(["PR", "SRK", "NRTL", "Wilson", "ideal", "UNIQUAC", "UNIFAC"]);
const SBGN_SPECIES_KINDS = new Set([
  "macromolecule",
  "simple_chemical",
  "nucleic_acid_feature",
  "perturbing_agent",
  "complex",
  "source_sink",
]);

class BiochemInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BiochemInputError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFiniteNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isFiniteNumber);
}

function isNumericMatrix(value: unknown): value is number[][] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const firstRow = value[0];
  if (!isFiniteNumberArray(firstRow) || firstRow.length === 0) return false;
  const cols = firstRow.length;
  return value.every((row) => isFiniteNumberArray(row) && row.length === cols);
}

function requireObjectPayload(payload: unknown): Record<string, unknown> {
  if (!isPlainObject(payload)) {
    throw new BiochemInputError("Request body must be a JSON object.");
  }
  return payload;
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BiochemInputError(`Missing or invalid '${fieldName}' string.`);
  }
  return value;
}

function parseOptionalTheme(raw: unknown): "dark" | "light" | undefined {
  if (raw === undefined) return undefined;
  if (raw === "dark" || raw === "light") return raw;
  throw new BiochemInputError("Invalid 'theme'. Expected 'dark' or 'light'.");
}

function parseStringRecord(raw: unknown, fieldName: string): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new BiochemInputError(`'${fieldName}' must be a plain object mapping strings to strings.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") {
      throw new BiochemInputError(`'${fieldName}.${k}' must be a string.`);
    }
    out[k] = v;
  }
  return out;
}

function parseNumberRecord(raw: unknown, fieldName: string, opts?: { nonNegative?: boolean }): Record<string, number> {
  if (!isPlainObject(raw)) {
    throw new BiochemInputError(`'${fieldName}' must be a plain object mapping keys to numbers.`);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isFiniteNumber(v) || (opts?.nonNegative && v < 0)) {
      throw new BiochemInputError(
        `'${fieldName}.${k}' must be a finite${opts?.nonNegative ? " non-negative" : ""} number.`,
      );
    }
    out[k] = v;
  }
  return out;
}

function buildStoichMatrixFromReactions(reactions: readonly NetworkReactionSpec[]): {
  species: string[];
  matrix: number[][];
} {
  const speciesSet = new Set<string>();
  for (const rxn of reactions) {
    for (const sp of Object.keys(rxn.reactants)) speciesSet.add(sp);
    for (const sp of Object.keys(rxn.products)) speciesSet.add(sp);
  }
  const species = Array.from(speciesSet).sort();
  const matrix = species.map((sp) => reactions.map((rxn) => (rxn.products[sp] ?? 0) - (rxn.reactants[sp] ?? 0)));
  return { species, matrix };
}

function mapDexpiComponentClassToKind(componentClass: string): DexpiEquipmentKind {
  const lower = componentClass.toLowerCase();
  if (lower.includes("distillation") || lower.includes("column")) return "DistillationColumn";
  if (lower.includes("reactor") || lower.includes("fermenter")) return "Reactor";
  if (
    lower.includes("heat") ||
    lower.includes("exchanger") ||
    lower.includes("cooler") ||
    lower.includes("heater") ||
    lower.includes("condenser") ||
    lower.includes("reboiler")
  ) {
    return "HeatExchanger";
  }
  if (lower.includes("pump") || lower.includes("compressor")) return "Pump";
  if (lower.includes("valve")) return "Valve";
  if (lower.includes("instrument")) return "InstrumentBubble";
  if (lower.includes("vessel") || lower.includes("tank") || lower.includes("drum") || lower.includes("separator")) {
    return "Vessel";
  }
  return componentClass;
}

function convertExchangeDexpiToDiagramModel(pid: ExchangeDexpiPidModel, titleOverride?: string): DiagramDexpiPidModel {
  const equipment: DexpiEquipmentInput[] = pid.equipment.map((eq) => ({
    id: eq.id,
    tag: eq.tagName || eq.id,
    name: eq.attributes?.["Service"] ?? eq.componentClass,
    kind: mapDexpiComponentClassToKind(eq.componentClass),
  }));

  const piping: DexpiPipingInput[] = [];
  for (const seg of pid.pipingNetworkSegments) {
    if (seg.fromId && seg.toId) {
      piping.push({
        id: seg.id,
        from: seg.fromId,
        to: seg.toId,
        ...(seg.tagName ? { lineNumber: seg.tagName } : {}),
        kind: "process",
      });
    }
  }

  for (const inst of pid.instrumentationFunctions) {
    equipment.push({
      id: inst.id,
      tag: inst.tagName || inst.id,
      kind: "InstrumentBubble",
      ...(inst.processVariable ? { subtitle: inst.processVariable } : {}),
    });
    if (inst.targetId) {
      piping.push({
        id: `sig_${inst.id}`,
        from: inst.targetId,
        to: inst.id,
        kind: "instrument",
        ...(inst.processVariable ? { label: inst.processVariable } : {}),
      });
    }
  }

  return {
    title: titleOverride ?? (pid.originatingSystem ? `DEXPI P&ID (${pid.originatingSystem})` : "DEXPI / ISA-5.1 P&ID"),
    equipment,
    piping,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Reaction Balance & Stoichiometry (client-side WASM/TS solver)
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
  const body = requireObjectPayload(payload);
  const rawReactions = body["reactions"];
  const rawFormulas = body["formulas"];
  const rawTolerance = body["tolerance"];
  const rawMatrix = body["stoichiometricMatrix"] ?? body["matrix"] ?? body["stoichiometry"];

  if (rawReactions === undefined && rawMatrix === undefined) {
    throw new BiochemInputError("Provide 'reactions' array and/or 'stoichiometricMatrix' 2D array.");
  }

  let reactions: NetworkReactionSpec[] | undefined;
  if (rawReactions !== undefined) {
    if (!Array.isArray(rawReactions) || rawReactions.length === 0) {
      throw new BiochemInputError("'reactions' must be a non-empty array.");
    }
    reactions = rawReactions.map((item, idx) => {
      if (!isPlainObject(item)) {
        throw new BiochemInputError(`'reactions[${idx}]' must be an object.`);
      }
      if (item["name"] !== undefined && typeof item["name"] !== "string") {
        throw new BiochemInputError(`'reactions[${idx}].name' must be a string.`);
      }
      const reactants = parseNumberRecord(item["reactants"], `reactions[${idx}].reactants`);
      const products = parseNumberRecord(item["products"], `reactions[${idx}].products`);
      return {
        ...(item["name"] !== undefined ? { name: item["name"] } : {}),
        reactants,
        products,
      };
    });
  }

  const formulas = rawFormulas !== undefined ? parseStringRecord(rawFormulas, "formulas") : undefined;

  let tolerance: number | undefined;
  if (rawTolerance !== undefined) {
    if (!isFiniteNumber(rawTolerance) || rawTolerance <= 0) {
      throw new BiochemInputError("'tolerance' must be a positive finite number.");
    }
    tolerance = rawTolerance;
  }

  let explicitMatrix: number[][] | undefined;
  if (rawMatrix !== undefined) {
    if (!isNumericMatrix(rawMatrix)) {
      throw new BiochemInputError(
        "'stoichiometricMatrix' must be a non-empty 2D array of finite numbers with equal row lengths.",
      );
    }
    explicitMatrix = rawMatrix;
  }

  const balance = reactions ? verifyNetworkBalances(reactions, formulas, tolerance) : undefined;
  const derived = !explicitMatrix && reactions ? buildStoichMatrixFromReactions(reactions) : undefined;
  const matrixToAnalyze = explicitMatrix ?? derived?.matrix;
  if (!matrixToAnalyze || matrixToAnalyze.length === 0) {
    throw new BiochemInputError("Unable to construct a non-empty stoichiometric matrix from the given inputs.");
  }

  const stoichiometry = analyzeStoichiometry(matrixToAnalyze);
  return {
    balanced: balance ? balance.balanced : true,
    ...(balance ? { balance } : {}),
    ...(derived ? { species: derived.species } : {}),
    stoichiometry,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. PT / PH / PS / VLLE Thermodynamic Flash (client-side WASM/TS solver)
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
  const body = requireObjectPayload(payload);
  const rawMode = body["mode"] ?? body["flashType"] ?? body["type"] ?? "PT";
  if (typeof rawMode !== "string" || !FLASH_MODES.has(rawMode.trim().toUpperCase())) {
    throw new BiochemInputError("Invalid flash 'mode'. Expected one of: PT, PH, PS, VLLE.");
  }
  const mode = rawMode.trim().toUpperCase() as BiochemFlashMode;

  const rawComponents = body["components"];
  if (!Array.isArray(rawComponents) || rawComponents.length === 0) {
    throw new BiochemInputError("'components' must be a non-empty array.");
  }
  if (!rawComponents.every(isPlainObject)) {
    throw new BiochemInputError("Every entry in 'components' must be an object.");
  }
  const components = rawComponents as unknown as ThermalFlashComponent[];

  const rawFeed = body["feedZ"] ?? body["feed"] ?? body["z"];
  if (!isFiniteNumberArray(rawFeed) || rawFeed.length !== components.length) {
    throw new BiochemInputError("'feedZ' must be a numeric array matching 'components' length.");
  }
  if (rawFeed.some((v) => v < 0) || rawFeed.reduce((acc, v) => acc + v, 0) <= 0) {
    throw new BiochemInputError("'feedZ' entries must be non-negative with a positive sum.");
  }

  const rawP = body["P"] ?? body["pressure"];
  if (!isFiniteNumber(rawP) || rawP <= 0) {
    throw new BiochemInputError("'P' (pressure in Pa) must be a positive finite number.");
  }

  const rawOpts = body["options"];
  if (rawOpts !== undefined && !isPlainObject(rawOpts)) {
    throw new BiochemInputError("'options' must be a JSON object.");
  }

  const mergedOpts: Record<string, unknown> = {
    ...(isPlainObject(rawOpts) ? rawOpts : {}),
  };
  for (const key of [
    "model",
    "kij",
    "tau",
    "alpha",
    "lambda",
    "molarVolumes",
    "r",
    "q",
    "uniquacOpts",
    "subgroups",
    "TMin",
    "TMax",
    "TInitial",
    "maxOuterIterations",
    "outerTolerance",
    "maxIterations",
    "tolerance",
  ]) {
    if (body[key] !== undefined) {
      mergedOpts[key] = body[key];
    }
  }

  if (mergedOpts["model"] !== undefined) {
    if (typeof mergedOpts["model"] !== "string" || !FLASH_MODELS.has(mergedOpts["model"])) {
      throw new BiochemInputError(
        "Invalid thermodynamic 'model'. Expected one of: PR, SRK, NRTL, Wilson, ideal, UNIQUAC, UNIFAC.",
      );
    }
  }

  if (mode === "PT") {
    const rawT = body["T"] ?? body["temperature"];
    if (!isFiniteNumber(rawT) || rawT <= 0) {
      throw new BiochemInputError("'T' (temperature in K) must be a positive finite number for PT flash.");
    }
    const ptRes = solvePTFlash(
      components as readonly FlashComponent[],
      rawFeed,
      rawT,
      rawP,
      mergedOpts as PTFlashOptions,
    );
    return {
      mode,
      phase: ptRes.phase,
      vaporFraction: ptRes.vaporFraction,
      converged: ptRes.converged,
      iterations: ptRes.iterations,
      x: Array.from(ptRes.x),
      y: Array.from(ptRes.y),
      K: Array.from(ptRes.K),
    };
  }

  if (mode === "PH" || mode === "PS") {
    const targetKey = mode === "PH" ? "H_target" : "S_target";
    const rawTarget =
      mode === "PH"
        ? (body["H_target"] ?? body["H"] ?? body["enthalpy"] ?? body["targetEnthalpy"])
        : (body["S_target"] ?? body["S"] ?? body["entropy"] ?? body["targetEntropy"]);
    if (!isFiniteNumber(rawTarget)) {
      throw new BiochemInputError(`'${targetKey}' must be a finite number for ${mode} flash.`);
    }
    const thermalRes =
      mode === "PH"
        ? solvePHFlash(components, rawFeed, rawTarget, rawP, mergedOpts as ThermalFlashOptions)
        : solvePSFlash(components, rawFeed, rawTarget, rawP, mergedOpts as ThermalFlashOptions);
    return {
      mode,
      phase: thermalRes.phase,
      T: thermalRes.T,
      enthalpy: thermalRes.enthalpy,
      entropy: thermalRes.entropy,
      vaporFraction: thermalRes.vaporFraction,
      converged: thermalRes.converged,
      iterations: thermalRes.iterations,
      outerIterations: thermalRes.outerIterations,
      x: Array.from(thermalRes.x),
      y: Array.from(thermalRes.y),
      K: Array.from(thermalRes.K),
    };
  }

  const rawT = body["T"] ?? body["temperature"];
  if (!isFiniteNumber(rawT) || rawT <= 0) {
    throw new BiochemInputError("'T' (temperature in K) must be a positive finite number for VLLE flash.");
  }
  const vlleRes = solveVLLEFlash(
    components as readonly FlashComponent[],
    rawFeed,
    rawT,
    rawP,
    mergedOpts as VLLEFlashOptions,
  );
  return {
    mode,
    phase: vlleRes.phase,
    vaporFraction: vlleRes.vaporFraction,
    liquid1Fraction: vlleRes.liquid1Fraction,
    liquid2Fraction: vlleRes.liquid2Fraction,
    converged: vlleRes.converged,
    iterations: vlleRes.iterations,
    x1: Array.from(vlleRes.x1),
    x2: Array.from(vlleRes.x2),
    y: Array.from(vlleRes.y),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Joback Group-Contribution Properties (client-side WASM/TS solver)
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
  const body = requireObjectPayload(payload);
  const rawSmiles = body["smiles"];
  const rawGroups = body["groups"];
  const rawInput = body["input"];

  let jobackInput: string | Record<string, number>;
  if (rawSmiles !== undefined) {
    jobackInput = requireNonEmptyString(rawSmiles, "smiles").trim();
  } else if (rawGroups !== undefined) {
    const parsedGroups = parseNumberRecord(rawGroups, "groups", { nonNegative: true });
    if (Object.keys(parsedGroups).length === 0) {
      throw new BiochemInputError("'groups' must contain at least one functional group.");
    }
    jobackInput = parsedGroups;
  } else if (typeof rawInput === "string" && rawInput.trim().length > 0) {
    jobackInput = rawInput.trim();
  } else if (isPlainObject(rawInput)) {
    const parsedGroups = parseNumberRecord(rawInput, "input", { nonNegative: true });
    if (Object.keys(parsedGroups).length === 0) {
      throw new BiochemInputError("'input' must contain at least one functional group.");
    }
    jobackInput = parsedGroups;
  } else {
    throw new BiochemInputError("Provide either 'smiles' string or 'groups' functional group count map.");
  }

  const props = estimateJobackProperties(jobackInput);
  return {
    input: jobackInput,
    Tb: props.Tb,
    Tc: props.Tc,
    Pc: props.Pc,
    omega: props.omega,
    cpCoeffs: [props.cpCoeffs[0], props.cpCoeffs[1], props.cpCoeffs[2], props.cpCoeffs[3]],
    groups: props.groups,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Fed-Batch Dynamic Flux Balance Analysis (client-side WASM/TS solver)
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
  const body = requireObjectPayload(payload);
  const rawStoich = body["stoichiometry"];
  if (!isNumericMatrix(rawStoich)) {
    throw new BiochemInputError(
      "'stoichiometry' must be a non-empty 2D array of finite numbers with equal row lengths.",
    );
  }
  const numRxns = rawStoich[0]!.length;

  const lowerBounds = body["lowerBounds"];
  const upperBounds = body["upperBounds"];
  const objective = body["objective"];
  if (!isFiniteNumberArray(lowerBounds) || lowerBounds.length !== numRxns) {
    throw new BiochemInputError(`'lowerBounds' must be a numeric array of length ${numRxns}.`);
  }
  if (!isFiniteNumberArray(upperBounds) || upperBounds.length !== numRxns) {
    throw new BiochemInputError(`'upperBounds' must be a numeric array of length ${numRxns}.`);
  }
  if (!isFiniteNumberArray(objective) || objective.length !== numRxns) {
    throw new BiochemInputError(`'objective' must be a numeric array of length ${numRxns}.`);
  }

  const biomassFluxIndex = body["biomassFluxIndex"];
  if (
    !Number.isInteger(biomassFluxIndex) ||
    (biomassFluxIndex as number) < 0 ||
    (biomassFluxIndex as number) >= numRxns
  ) {
    throw new BiochemInputError(`'biomassFluxIndex' must be an integer in [0, ${numRxns - 1}].`);
  }

  const initialBiomass = body["initialBiomass"];
  if (!isFiniteNumber(initialBiomass) || initialBiomass < 0) {
    throw new BiochemInputError("'initialBiomass' must be a non-negative finite number.");
  }

  const initialVolume = body["initialVolume"];
  if (initialVolume !== undefined && (!isFiniteNumber(initialVolume) || initialVolume <= 0)) {
    throw new BiochemInputError("'initialVolume' must be a positive finite number.");
  }

  const feedRate = body["feedRate"];
  if (feedRate !== undefined && (!isFiniteNumber(feedRate) || feedRate < 0)) {
    throw new BiochemInputError("'feedRate' must be a non-negative finite number.");
  }

  const tEnd = body["tEnd"];
  if (!isFiniteNumber(tEnd) || tEnd < 0) {
    throw new BiochemInputError("'tEnd' must be a non-negative finite number.");
  }

  const dt = body["dt"];
  if (!isFiniteNumber(dt) || dt <= 0) {
    throw new BiochemInputError("'dt' must be a positive finite number.");
  }
  if (tEnd / dt > MAX_DFBA_STEPS) {
    throw new BiochemInputError(`Simulation step count exceeds maximum allowed (${MAX_DFBA_STEPS}).`);
  }

  const maxFbaIterations = body["maxFbaIterations"];
  if (maxFbaIterations !== undefined && (!Number.isInteger(maxFbaIterations) || (maxFbaIterations as number) <= 0)) {
    throw new BiochemInputError("'maxFbaIterations' must be a positive integer.");
  }

  const rawMetabolites = body["metabolites"];
  if (!Array.isArray(rawMetabolites)) {
    throw new BiochemInputError("'metabolites' must be an array.");
  }
  const metabolites: DfbaMetaboliteConfig[] = rawMetabolites.map((m, idx) => {
    if (!isPlainObject(m)) {
      throw new BiochemInputError(`'metabolites[${idx}]' must be an object.`);
    }
    const name = requireNonEmptyString(m["name"], `metabolites[${idx}].name`);
    const exchangeFluxIndex = m["exchangeFluxIndex"];
    if (
      !Number.isInteger(exchangeFluxIndex) ||
      (exchangeFluxIndex as number) < 0 ||
      (exchangeFluxIndex as number) >= numRxns
    ) {
      throw new BiochemInputError(`'metabolites[${idx}].exchangeFluxIndex' must be an integer in [0, ${numRxns - 1}].`);
    }
    const initialConcentration = m["initialConcentration"];
    if (!isFiniteNumber(initialConcentration) || initialConcentration < 0) {
      throw new BiochemInputError(`'metabolites[${idx}].initialConcentration' must be >= 0.`);
    }
    const feedConcentration = m["feedConcentration"];
    if (feedConcentration !== undefined && (!isFiniteNumber(feedConcentration) || feedConcentration < 0)) {
      throw new BiochemInputError(`'metabolites[${idx}].feedConcentration' must be >= 0.`);
    }
    const vmax = m["vmax"];
    if (vmax !== undefined && (!isFiniteNumber(vmax) || vmax <= 0)) {
      throw new BiochemInputError(`'metabolites[${idx}].vmax' must be > 0.`);
    }
    const km = m["km"];
    if (km !== undefined && (!isFiniteNumber(km) || km < 0)) {
      throw new BiochemInputError(`'metabolites[${idx}].km' must be >= 0.`);
    }
    if (m["isSubstrate"] !== undefined && typeof m["isSubstrate"] !== "boolean") {
      throw new BiochemInputError(`'metabolites[${idx}].isSubstrate' must be a boolean.`);
    }
    return {
      name,
      exchangeFluxIndex: exchangeFluxIndex as number,
      initialConcentration,
      ...(feedConcentration !== undefined ? { feedConcentration } : {}),
      ...(vmax !== undefined ? { vmax } : {}),
      ...(km !== undefined ? { km } : {}),
      ...(m["isSubstrate"] !== undefined ? { isSubstrate: m["isSubstrate"] } : {}),
    };
  });

  const config: DfbaConfig = {
    stoichiometry: rawStoich,
    lowerBounds,
    upperBounds,
    objective,
    biomassFluxIndex: biomassFluxIndex as number,
    initialBiomass,
    ...(initialVolume !== undefined ? { initialVolume } : {}),
    ...(feedRate !== undefined ? { feedRate } : {}),
    metabolites,
    tEnd,
    dt,
    ...(maxFbaIterations !== undefined ? { maxFbaIterations: maxFbaIterations as number } : {}),
  };

  return runDynamicFba(config);
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. COMBINE OMEX Validation (client-side pure JS validator)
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
  const body = requireObjectPayload(payload);
  const rawManifestXml = body["manifestXml"];
  const rawEntries = body["entries"];
  const rawFiles = body["files"];

  if (rawManifestXml === undefined && rawEntries === undefined) {
    throw new BiochemInputError("Provide 'manifestXml' string and/or 'entries' array.");
  }

  let manifestXml: string | undefined;
  if (rawManifestXml !== undefined) {
    manifestXml = requireNonEmptyString(rawManifestXml, "manifestXml");
  }

  let entries: ExchangeOmexBundleEntry[] | undefined;
  if (rawEntries !== undefined) {
    if (!Array.isArray(rawEntries)) {
      throw new BiochemInputError("'entries' must be an array.");
    }
    entries = rawEntries.map((entry, idx) => {
      if (!isPlainObject(entry)) {
        throw new BiochemInputError(`'entries[${idx}]' must be an object.`);
      }
      const location = requireNonEmptyString(entry["location"], `entries[${idx}].location`);
      const format = requireNonEmptyString(entry["format"], `entries[${idx}].format`);
      if (entry["master"] !== undefined && typeof entry["master"] !== "boolean") {
        throw new BiochemInputError(`'entries[${idx}].master' must be a boolean.`);
      }
      if (entry["content"] !== undefined && typeof entry["content"] !== "string") {
        throw new BiochemInputError(`'entries[${idx}].content' must be a string.`);
      }
      return {
        location,
        format,
        ...(entry["master"] !== undefined ? { master: entry["master"] } : {}),
        ...(entry["content"] !== undefined ? { content: entry["content"] } : {}),
      };
    });
  }

  const files = rawFiles !== undefined ? parseStringRecord(rawFiles, "files") : undefined;

  const parsedManifest = entries ?? parseOmexManifestXml(manifestXml!);
  const bundle = createOmexBundle(
    parsedManifest.map((entry) => {
      const entryContent = "content" in entry && typeof entry.content === "string" ? entry.content : undefined;
      const fileContent = entryContent ?? files?.[entry.location] ?? files?.[entry.location.replace(/^\.\//, "")];
      return {
        location: entry.location,
        format: entry.format,
        ...(entry.master !== undefined ? { master: entry.master } : {}),
        ...(fileContent !== undefined ? { content: fileContent } : {}),
      };
    }),
  );

  if (manifestXml !== undefined) {
    bundle.manifestXml = manifestXml;
    bundle.files["manifest.xml"] = manifestXml;
  }

  const validation = validateOmexBundle(bundle);
  return {
    valid: validation.valid,
    entryCount: bundle.manifest.length,
    manifest: bundle.manifest,
    issues: validation.issues,
    validation,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. PEtab Validation (client-side pure JS validator)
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
  const body = requireObjectPayload(payload);
  const rawYaml = body["yaml"];
  if (rawYaml !== undefined && typeof rawYaml !== "string") {
    throw new BiochemInputError("'yaml' must be a string.");
  }
  const parametersTsv = requireNonEmptyString(body["parametersTsv"], "parametersTsv");
  const conditionsTsv = requireNonEmptyString(body["conditionsTsv"], "conditionsTsv");
  const observablesTsv = requireNonEmptyString(body["observablesTsv"], "observablesTsv");
  const measurementsTsv = requireNonEmptyString(body["measurementsTsv"], "measurementsTsv");

  const problem = parsePetabProblem({
    ...(rawYaml !== undefined ? { yaml: rawYaml } : {}),
    parametersTsv,
    conditionsTsv,
    observablesTsv,
    measurementsTsv,
  });
  const validation = validatePetabProblem(problem);

  return {
    valid: validation.valid,
    counts: {
      parameters: problem.parameters.length,
      conditions: problem.conditions.length,
      observables: problem.observables.length,
      measurements: problem.measurements.length,
    },
    issues: validation.issues,
    validation,
    problem: problem as unknown as Record<string, unknown>,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. DEXPI P&ID SVG Synthesis (client-side pure JS renderer)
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
  const body = requireObjectPayload(payload);
  const rawXml = body["xml"] ?? body["documentText"];
  const xml = requireNonEmptyString(rawXml, "xml");
  if (!/<[a-zA-Z]/.test(xml)) {
    throw new BiochemInputError("'xml' must be a valid DEXPI / Proteus XML document.");
  }

  if (body["title"] !== undefined && typeof body["title"] !== "string") {
    throw new BiochemInputError("'title' must be a string.");
  }

  const rawOptions = body["options"];
  if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
    throw new BiochemInputError("'options' must be a JSON object.");
  }
  const theme = parseOptionalTheme(rawOptions?.["theme"] ?? body["theme"]);
  const showStreamTable = rawOptions?.["showStreamTable"] ?? body["showStreamTable"];
  const showInlineOverlays = rawOptions?.["showInlineOverlays"] ?? body["showInlineOverlays"];
  if (showStreamTable !== undefined && typeof showStreamTable !== "boolean") {
    throw new BiochemInputError("'showStreamTable' must be a boolean.");
  }
  if (showInlineOverlays !== undefined && typeof showInlineOverlays !== "boolean") {
    throw new BiochemInputError("'showInlineOverlays' must be a boolean.");
  }

  const pid = parseDexpiPid(xml);
  const diagramModel = convertExchangeDexpiToDiagramModel(pid, body["title"] as string | undefined);
  const renderOpts: DexpiPidRenderOptions = {
    ...(theme !== undefined ? { theme } : {}),
    ...(showStreamTable !== undefined ? { showStreamTable } : {}),
    ...(showInlineOverlays !== undefined ? { showInlineOverlays } : {}),
  };
  const diagram = buildDexpiPidDiagram(diagramModel, renderOpts);

  return {
    pid,
    diagram: {
      ...diagram,
      streamTable: diagram.streamTable as unknown as Array<Record<string, unknown>>,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. Metabolic Flux SVG Diagram (client-side pure JS renderer)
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
  const body = requireObjectPayload(payload);
  const rawNetwork =
    body["network"] ??
    (body["metabolites"] !== undefined || body["reactions"] !== undefined
      ? {
          ...(body["id"] !== undefined ? { id: body["id"] } : {}),
          ...(body["name"] !== undefined ? { name: body["name"] } : {}),
          ...(body["title"] !== undefined ? { title: body["title"] } : {}),
          metabolites: body["metabolites"],
          reactions: body["reactions"],
        }
      : undefined);

  if (!isPlainObject(rawNetwork)) {
    throw new BiochemInputError("Provide 'network' object with 'metabolites' and 'reactions' arrays.");
  }

  const rawMetabolites = rawNetwork["metabolites"];
  const rawReactions = rawNetwork["reactions"];
  if (!Array.isArray(rawMetabolites) || rawMetabolites.length === 0) {
    throw new BiochemInputError("'network.metabolites' must be a non-empty array.");
  }
  if (!Array.isArray(rawReactions) || rawReactions.length === 0) {
    throw new BiochemInputError("'network.reactions' must be a non-empty array.");
  }

  for (let i = 0; i < rawMetabolites.length; i++) {
    const m = rawMetabolites[i];
    if (!isPlainObject(m) || typeof m["id"] !== "string" || m["id"].trim().length === 0) {
      throw new BiochemInputError(`'network.metabolites[${i}].id' must be a non-empty string.`);
    }
  }
  for (let i = 0; i < rawReactions.length; i++) {
    const r = rawReactions[i];
    if (
      !isPlainObject(r) ||
      typeof r["id"] !== "string" ||
      r["id"].trim().length === 0 ||
      !Array.isArray(r["reactants"]) ||
      !Array.isArray(r["products"])
    ) {
      throw new BiochemInputError(
        `'network.reactions[${i}]' must include a non-empty 'id', 'reactants' array, and 'products' array.`,
      );
    }
  }

  const rawFluxes = body["fluxes"];
  if (!isPlainObject(rawFluxes)) {
    throw new BiochemInputError("'fluxes' must be a plain object mapping reaction IDs to numbers.");
  }
  const fluxes = parseNumberRecord(rawFluxes, "fluxes");

  const rawOptions = body["options"];
  if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
    throw new BiochemInputError("'options' must be a JSON object.");
  }
  const theme = parseOptionalTheme(rawOptions?.["theme"] ?? body["theme"]);
  const fluxUnit = rawOptions?.["fluxUnit"];
  if (fluxUnit !== undefined && typeof fluxUnit !== "string") {
    throw new BiochemInputError("'options.fluxUnit' must be a string.");
  }
  const minStrokeWidth = rawOptions?.["minStrokeWidth"];
  if (minStrokeWidth !== undefined && (!isFiniteNumber(minStrokeWidth) || minStrokeWidth <= 0)) {
    throw new BiochemInputError("'options.minStrokeWidth' must be a positive finite number.");
  }
  const maxStrokeWidth = rawOptions?.["maxStrokeWidth"];
  if (maxStrokeWidth !== undefined && (!isFiniteNumber(maxStrokeWidth) || maxStrokeWidth <= 0)) {
    throw new BiochemInputError("'options.maxStrokeWidth' must be a positive finite number.");
  }
  const maxFlux = rawOptions?.["maxFlux"];
  if (maxFlux !== undefined && (!isFiniteNumber(maxFlux) || maxFlux <= 0)) {
    throw new BiochemInputError("'options.maxFlux' must be a positive finite number.");
  }

  const diagramOpts: DiagramMetabolicFluxOptions = {
    ...(theme !== undefined ? { theme } : {}),
    ...(fluxUnit !== undefined ? { fluxUnit } : {}),
    ...(minStrokeWidth !== undefined ? { minStrokeWidth } : {}),
    ...(maxStrokeWidth !== undefined ? { maxStrokeWidth } : {}),
    ...(maxFlux !== undefined ? { maxFlux } : {}),
  };

  return buildMetabolicFluxDiagram(rawNetwork as unknown as DiagramMetabolicNetworkInput, fluxes, diagramOpts);
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. SBOL Visual & SBGN Process Description SVG (client-side pure JS renderer)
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
  const body = requireObjectPayload(payload);
  const explicitMode = body["mode"] ?? body["kind"] ?? body["format"];
  let mode: "sbol" | "sbgn";

  if (explicitMode !== undefined) {
    if (typeof explicitMode !== "string") {
      throw new BiochemInputError("'mode' must be 'sbol' or 'sbgn'.");
    }
    const normalized = explicitMode.trim().toLowerCase();
    if (normalized !== "sbol" && normalized !== "sbgn") {
      throw new BiochemInputError("Invalid 'mode'. Expected 'sbol' or 'sbgn'.");
    }
    mode = normalized;
  } else if (body["construct"] !== undefined || body["parts"] !== undefined) {
    mode = "sbol";
  } else if (body["network"] !== undefined || body["species"] !== undefined || body["processes"] !== undefined) {
    mode = "sbgn";
  } else {
    throw new BiochemInputError(
      "Provide SBOL construct ('parts' or 'construct') or SBGN network ('species' + 'processes' or 'network').",
    );
  }

  const rawOptions = body["options"];
  if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
    throw new BiochemInputError("'options' must be a JSON object.");
  }
  const theme = parseOptionalTheme(rawOptions?.["theme"] ?? body["theme"]);

  if (mode === "sbol") {
    const rawConstruct =
      body["construct"] ??
      (body["parts"] !== undefined
        ? {
            ...(body["id"] !== undefined ? { id: body["id"] } : {}),
            ...(body["name"] !== undefined ? { name: body["name"] } : {}),
            ...(body["title"] !== undefined ? { title: body["title"] } : {}),
            parts: body["parts"],
            ...(body["regulations"] !== undefined ? { regulations: body["regulations"] } : {}),
          }
        : undefined);

    if (!isPlainObject(rawConstruct) || !Array.isArray(rawConstruct["parts"]) || rawConstruct["parts"].length === 0) {
      throw new BiochemInputError("SBOL mode requires a non-empty 'parts' array.");
    }
    for (let i = 0; i < rawConstruct["parts"].length; i++) {
      const part = rawConstruct["parts"][i];
      if (
        !isPlainObject(part) ||
        typeof part["id"] !== "string" ||
        part["id"].trim().length === 0 ||
        typeof part["role"] !== "string" ||
        part["role"].trim().length === 0
      ) {
        throw new BiochemInputError(`'parts[${i}]' must include non-empty 'id' and 'role' strings.`);
      }
    }
    if (rawConstruct["regulations"] !== undefined && !Array.isArray(rawConstruct["regulations"])) {
      throw new BiochemInputError("'regulations' must be an array.");
    }

    const opts: DiagramSbolVisualOptions = { ...(theme !== undefined ? { theme } : {}) };
    const result = buildSbolVisualDiagram(rawConstruct as unknown as DiagramSbolConstructInput, opts);
    return { mode: "sbol", ...result };
  }

  const rawNetwork =
    body["network"] ??
    (body["species"] !== undefined || body["processes"] !== undefined
      ? {
          ...(body["id"] !== undefined ? { id: body["id"] } : {}),
          ...(body["name"] !== undefined ? { name: body["name"] } : {}),
          ...(body["title"] !== undefined ? { title: body["title"] } : {}),
          species: body["species"],
          processes: body["processes"],
        }
      : undefined);

  if (
    !isPlainObject(rawNetwork) ||
    !Array.isArray(rawNetwork["species"]) ||
    rawNetwork["species"].length === 0 ||
    !Array.isArray(rawNetwork["processes"]) ||
    rawNetwork["processes"].length === 0
  ) {
    throw new BiochemInputError("SBGN mode requires non-empty 'species' and 'processes' arrays.");
  }

  for (let i = 0; i < rawNetwork["species"].length; i++) {
    const sp = rawNetwork["species"][i];
    if (
      !isPlainObject(sp) ||
      typeof sp["id"] !== "string" ||
      sp["id"].trim().length === 0 ||
      typeof sp["kind"] !== "string" ||
      !SBGN_SPECIES_KINDS.has(sp["kind"])
    ) {
      throw new BiochemInputError(
        `'species[${i}]' must include a non-empty 'id' and valid SBGN 'kind' (${Array.from(SBGN_SPECIES_KINDS).join(", ")}).`,
      );
    }
  }
  for (let i = 0; i < rawNetwork["processes"].length; i++) {
    const proc = rawNetwork["processes"][i];
    if (
      !isPlainObject(proc) ||
      typeof proc["id"] !== "string" ||
      proc["id"].trim().length === 0 ||
      !Array.isArray(proc["reactants"]) ||
      !Array.isArray(proc["products"])
    ) {
      throw new BiochemInputError(
        `'processes[${i}]' must include a non-empty 'id', 'reactants' array, and 'products' array.`,
      );
    }
  }

  const opts: DiagramSbgnProcessOptions = { ...(theme !== undefined ? { theme } : {}) };
  const result = buildSbgnProcessDiagram(rawNetwork as unknown as DiagramSbgnNetworkInput, opts);
  return { mode: "sbgn", ...result };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Bio & Chemical Engineering REST API Routes (`/api/v1/biochem/*`).
 *
 * Exposes stateless endpoints for:
 *   - Stoichiometric & elemental/charge balance verification (`/balance`)
 *   - Vapor-liquid / thermal / 3-phase VLLE flash calculations (`/flash`)
 *   - Joback group-contribution property estimation (`/properties`)
 *   - Fed-batch dynamic Flux Balance Analysis (`/dfba`)
 *   - COMBINE `.omex` & PEtab problem validation (`/validate/omex`, `/validate/petab`)
 *   - DEXPI P&ID, Metabolic Flux, and SBOL/SBGN SVG diagram synthesis (`/diagram/dexpi`, `/diagram/flux`, `/diagram/sbol`)
 */

import {
  buildDexpiPidDiagram,
  buildMetabolicFluxDiagram,
  buildSbgnProcessDiagram,
  buildSbolVisualDiagram,
  type DexpiEquipmentInput,
  type DexpiEquipmentKind,
  type DexpiPidRenderOptions,
  type DexpiPipingInput,
  type DexpiPidModel as DiagramDexpiPidModel,
  type MetabolicFluxOptions,
  type MetabolicNetworkInput,
  type SbgnNetworkInput,
  type SbgnProcessOptions,
  type SbolConstructInput,
  type SbolVisualOptions,
} from "@modelscript/diagram";
import {
  createOmexBundle,
  parseDexpiPid,
  parseOmexManifestXml,
  parsePetabProblem,
  validateOmexBundle,
  validatePetabProblem,
  type DexpiPidModel as ExchangeDexpiPidModel,
  type OmexBundleEntry,
} from "@modelscript/exchange";
import {
  analyzeStoichiometry,
  estimateJobackProperties,
  runDynamicFba,
  solvePHFlash,
  solvePSFlash,
  solvePTFlash,
  solveVLLEFlash,
  verifyNetworkBalances,
  type DfbaConfig,
  type DfbaMetaboliteConfig,
  type FlashComponent,
  type NetworkReactionSpec,
  type PTFlashOptions,
  type ThermalFlashComponent,
  type ThermalFlashOptions,
  type VLLEFlashOptions,
} from "@modelscript/simulate";
import express, { type Request, type Response, type Router } from "express";
import { publicErrorMessage } from "../util/http-error.js";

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

class ClientInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientInputError";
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

function requireBodyObject(req: Request): Record<string, unknown> {
  if (!isPlainObject(req.body)) {
    throw new ClientInputError("Request body must be a JSON object.");
  }
  return req.body;
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ClientInputError(`Missing or invalid '${fieldName}' string.`);
  }
  return value;
}

function parseOptionalTheme(raw: unknown): "dark" | "light" | undefined {
  if (raw === undefined) return undefined;
  if (raw === "dark" || raw === "light") return raw;
  throw new ClientInputError("Invalid 'theme'. Expected 'dark' or 'light'.");
}

function parseStringRecord(raw: unknown, fieldName: string): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new ClientInputError(`'${fieldName}' must be a plain object mapping strings to strings.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") {
      throw new ClientInputError(`'${fieldName}.${k}' must be a string.`);
    }
    out[k] = v;
  }
  return out;
}

function parseNumberRecord(raw: unknown, fieldName: string, opts?: { nonNegative?: boolean }): Record<string, number> {
  if (!isPlainObject(raw)) {
    throw new ClientInputError(`'${fieldName}' must be a plain object mapping keys to numbers.`);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isFiniteNumber(v) || (opts?.nonNegative && v < 0)) {
      throw new ClientInputError(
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

function handleRouteError(res: Response, tag: string, err: unknown, fallbackMessage: string): void {
  if (err instanceof ClientInputError) {
    res.status(400).json({ error: publicErrorMessage(err, fallbackMessage, 400) });
    return;
  }
  console.error(`[BioChem] ${tag} error:`, err);
  res.status(500).json({ error: publicErrorMessage(err, fallbackMessage, 500) });
}

function invokeSolverOrClientError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err: unknown) {
    if (err instanceof ClientInputError) throw err;
    if (err instanceof Error) {
      throw new ClientInputError(err.message);
    }
    throw err;
  }
}

/**
 * Creates the Express router for Biological & Chemical Engineering REST endpoints (`/api/v1/biochem`).
 */
export function biochemRouter(): Router {
  const router = express.Router();

  const requireBiochemAuth: express.RequestHandler = (req, res, next) => {
    if (process.env["NODE_ENV"] === "production" || process.env["STRICT_SIM_AUTH"] === "true") {
      const user = (req as Request & { user?: { id?: number | undefined } | undefined }).user;
      if (!user?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
    }
    next();
  };

  // 1. POST /api/v1/biochem/balance
  router.post("/balance", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
      const rawReactions = body["reactions"];
      const rawFormulas = body["formulas"];
      const rawTolerance = body["tolerance"];
      const rawMatrix = body["stoichiometricMatrix"] ?? body["matrix"] ?? body["stoichiometry"];

      if (rawReactions === undefined && rawMatrix === undefined) {
        throw new ClientInputError("Provide 'reactions' array and/or 'stoichiometricMatrix' 2D array.");
      }

      let reactions: NetworkReactionSpec[] | undefined;
      if (rawReactions !== undefined) {
        if (!Array.isArray(rawReactions) || rawReactions.length === 0) {
          throw new ClientInputError("'reactions' must be a non-empty array.");
        }
        reactions = rawReactions.map((item, idx) => {
          if (!isPlainObject(item)) {
            throw new ClientInputError(`'reactions[${idx}]' must be an object.`);
          }
          if (item["name"] !== undefined && typeof item["name"] !== "string") {
            throw new ClientInputError(`'reactions[${idx}].name' must be a string.`);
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
          throw new ClientInputError("'tolerance' must be a positive finite number.");
        }
        tolerance = rawTolerance;
      }

      let explicitMatrix: number[][] | undefined;
      if (rawMatrix !== undefined) {
        if (!isNumericMatrix(rawMatrix)) {
          throw new ClientInputError(
            "'stoichiometricMatrix' must be a non-empty 2D array of finite numbers with equal row lengths.",
          );
        }
        explicitMatrix = rawMatrix;
      }

      const balance = reactions
        ? invokeSolverOrClientError(() => verifyNetworkBalances(reactions, formulas, tolerance))
        : undefined;

      const derived = !explicitMatrix && reactions ? buildStoichMatrixFromReactions(reactions) : undefined;
      const matrixToAnalyze = explicitMatrix ?? derived?.matrix;
      if (!matrixToAnalyze || matrixToAnalyze.length === 0) {
        throw new ClientInputError("Unable to construct a non-empty stoichiometric matrix from the given inputs.");
      }

      const stoichiometry = invokeSolverOrClientError(() => analyzeStoichiometry(matrixToAnalyze));
      res.json({
        balanced: balance ? balance.balanced : true,
        ...(balance ? { balance } : {}),
        ...(derived ? { species: derived.species } : {}),
        stoichiometry,
      });
    } catch (err: unknown) {
      handleRouteError(res, "POST /balance", err, "Failed to verify balances and stoichiometry");
    }
  });

  // 2. POST /api/v1/biochem/flash
  router.post("/flash", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
      const rawMode = body["mode"] ?? body["flashType"] ?? body["type"] ?? "PT";
      if (typeof rawMode !== "string" || !FLASH_MODES.has(rawMode.trim().toUpperCase())) {
        throw new ClientInputError("Invalid flash 'mode'. Expected one of: PT, PH, PS, VLLE.");
      }
      const mode = rawMode.trim().toUpperCase() as "PT" | "PH" | "PS" | "VLLE";

      const rawComponents = body["components"];
      if (!Array.isArray(rawComponents) || rawComponents.length === 0) {
        throw new ClientInputError("'components' must be a non-empty array.");
      }
      if (!rawComponents.every(isPlainObject)) {
        throw new ClientInputError("Every entry in 'components' must be an object.");
      }
      const components = rawComponents as unknown as ThermalFlashComponent[];

      const rawFeed = body["feedZ"] ?? body["feed"] ?? body["z"];
      if (!isFiniteNumberArray(rawFeed) || rawFeed.length !== components.length) {
        throw new ClientInputError("'feedZ' must be a numeric array matching 'components' length.");
      }
      if (rawFeed.some((v) => v < 0) || rawFeed.reduce((acc, v) => acc + v, 0) <= 0) {
        throw new ClientInputError("'feedZ' entries must be non-negative with a positive sum.");
      }

      const rawP = body["P"] ?? body["pressure"];
      if (!isFiniteNumber(rawP) || rawP <= 0) {
        throw new ClientInputError("'P' (pressure in Pa) must be a positive finite number.");
      }

      const rawOpts = body["options"];
      if (rawOpts !== undefined && !isPlainObject(rawOpts)) {
        throw new ClientInputError("'options' must be a JSON object.");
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
          throw new ClientInputError(
            "Invalid thermodynamic 'model'. Expected one of: PR, SRK, NRTL, Wilson, ideal, UNIQUAC, UNIFAC.",
          );
        }
      }

      if (mode === "PT") {
        const rawT = body["T"] ?? body["temperature"];
        if (!isFiniteNumber(rawT) || rawT <= 0) {
          throw new ClientInputError("'T' (temperature in K) must be a positive finite number for PT flash.");
        }
        const ptRes = invokeSolverOrClientError(() =>
          solvePTFlash(components as readonly FlashComponent[], rawFeed, rawT, rawP, mergedOpts as PTFlashOptions),
        );
        res.json({
          mode,
          phase: ptRes.phase,
          vaporFraction: ptRes.vaporFraction,
          converged: ptRes.converged,
          iterations: ptRes.iterations,
          x: Array.from(ptRes.x),
          y: Array.from(ptRes.y),
          K: Array.from(ptRes.K),
        });
        return;
      }

      if (mode === "PH" || mode === "PS") {
        const targetKey = mode === "PH" ? "H_target" : "S_target";
        const rawTarget =
          mode === "PH"
            ? (body["H_target"] ?? body["H"] ?? body["enthalpy"] ?? body["targetEnthalpy"])
            : (body["S_target"] ?? body["S"] ?? body["entropy"] ?? body["targetEntropy"]);
        if (!isFiniteNumber(rawTarget)) {
          throw new ClientInputError(`'${targetKey}' must be a finite number for ${mode} flash.`);
        }
        const thermalRes = invokeSolverOrClientError(() =>
          mode === "PH"
            ? solvePHFlash(components, rawFeed, rawTarget, rawP, mergedOpts as ThermalFlashOptions)
            : solvePSFlash(components, rawFeed, rawTarget, rawP, mergedOpts as ThermalFlashOptions),
        );
        res.json({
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
        });
        return;
      }

      // VLLE
      const rawT = body["T"] ?? body["temperature"];
      if (!isFiniteNumber(rawT) || rawT <= 0) {
        throw new ClientInputError("'T' (temperature in K) must be a positive finite number for VLLE flash.");
      }
      const vlleRes = invokeSolverOrClientError(() =>
        solveVLLEFlash(components as readonly FlashComponent[], rawFeed, rawT, rawP, mergedOpts as VLLEFlashOptions),
      );
      res.json({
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
      });
    } catch (err: unknown) {
      handleRouteError(res, "POST /flash", err, "Failed to solve thermodynamic flash");
    }
  });

  // 3. POST /api/v1/biochem/properties
  router.post("/properties", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
      const rawSmiles = body["smiles"];
      const rawGroups = body["groups"];
      const rawInput = body["input"];

      let jobackInput: string | Record<string, number>;
      if (rawSmiles !== undefined) {
        jobackInput = requireNonEmptyString(rawSmiles, "smiles").trim();
      } else if (rawGroups !== undefined) {
        const parsedGroups = parseNumberRecord(rawGroups, "groups", { nonNegative: true });
        if (Object.keys(parsedGroups).length === 0) {
          throw new ClientInputError("'groups' must contain at least one functional group.");
        }
        jobackInput = parsedGroups;
      } else if (typeof rawInput === "string" && rawInput.trim().length > 0) {
        jobackInput = rawInput.trim();
      } else if (isPlainObject(rawInput)) {
        const parsedGroups = parseNumberRecord(rawInput, "input", { nonNegative: true });
        if (Object.keys(parsedGroups).length === 0) {
          throw new ClientInputError("'input' must contain at least one functional group.");
        }
        jobackInput = parsedGroups;
      } else {
        throw new ClientInputError("Provide either 'smiles' string or 'groups' functional group count map.");
      }

      const props = invokeSolverOrClientError(() => estimateJobackProperties(jobackInput));
      res.json({
        input: jobackInput,
        ...props,
      });
    } catch (err: unknown) {
      handleRouteError(res, "POST /properties", err, "Failed to estimate Joback properties");
    }
  });

  // 4. POST /api/v1/biochem/dfba
  router.post("/dfba", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
      const rawStoich = body["stoichiometry"];
      if (!isNumericMatrix(rawStoich)) {
        throw new ClientInputError(
          "'stoichiometry' must be a non-empty 2D array of finite numbers with equal row lengths.",
        );
      }
      const numRxns = rawStoich[0]!.length;

      const lowerBounds = body["lowerBounds"];
      const upperBounds = body["upperBounds"];
      const objective = body["objective"];
      if (!isFiniteNumberArray(lowerBounds) || lowerBounds.length !== numRxns) {
        throw new ClientInputError(`'lowerBounds' must be a numeric array of length ${numRxns}.`);
      }
      if (!isFiniteNumberArray(upperBounds) || upperBounds.length !== numRxns) {
        throw new ClientInputError(`'upperBounds' must be a numeric array of length ${numRxns}.`);
      }
      if (!isFiniteNumberArray(objective) || objective.length !== numRxns) {
        throw new ClientInputError(`'objective' must be a numeric array of length ${numRxns}.`);
      }

      const biomassFluxIndex = body["biomassFluxIndex"];
      if (
        !Number.isInteger(biomassFluxIndex) ||
        (biomassFluxIndex as number) < 0 ||
        (biomassFluxIndex as number) >= numRxns
      ) {
        throw new ClientInputError(`'biomassFluxIndex' must be an integer in [0, ${numRxns - 1}].`);
      }

      const initialBiomass = body["initialBiomass"];
      if (!isFiniteNumber(initialBiomass) || initialBiomass < 0) {
        throw new ClientInputError("'initialBiomass' must be a non-negative finite number.");
      }

      const initialVolume = body["initialVolume"];
      if (initialVolume !== undefined && (!isFiniteNumber(initialVolume) || initialVolume <= 0)) {
        throw new ClientInputError("'initialVolume' must be a positive finite number.");
      }

      const feedRate = body["feedRate"];
      if (feedRate !== undefined && (!isFiniteNumber(feedRate) || feedRate < 0)) {
        throw new ClientInputError("'feedRate' must be a non-negative finite number.");
      }

      const tEnd = body["tEnd"];
      if (!isFiniteNumber(tEnd) || tEnd < 0) {
        throw new ClientInputError("'tEnd' must be a non-negative finite number.");
      }

      const dt = body["dt"];
      if (!isFiniteNumber(dt) || dt <= 0) {
        throw new ClientInputError("'dt' must be a positive finite number.");
      }
      if (tEnd / dt > MAX_DFBA_STEPS) {
        throw new ClientInputError(`Simulation step count exceeds maximum allowed (${MAX_DFBA_STEPS}).`);
      }

      const maxFbaIterations = body["maxFbaIterations"];
      if (
        maxFbaIterations !== undefined &&
        (!Number.isInteger(maxFbaIterations) || (maxFbaIterations as number) <= 0)
      ) {
        throw new ClientInputError("'maxFbaIterations' must be a positive integer.");
      }

      const rawMetabolites = body["metabolites"];
      if (!Array.isArray(rawMetabolites)) {
        throw new ClientInputError("'metabolites' must be an array.");
      }
      const metabolites: DfbaMetaboliteConfig[] = rawMetabolites.map((m, idx) => {
        if (!isPlainObject(m)) {
          throw new ClientInputError(`'metabolites[${idx}]' must be an object.`);
        }
        const name = requireNonEmptyString(m["name"], `metabolites[${idx}].name`);
        const exchangeFluxIndex = m["exchangeFluxIndex"];
        if (
          !Number.isInteger(exchangeFluxIndex) ||
          (exchangeFluxIndex as number) < 0 ||
          (exchangeFluxIndex as number) >= numRxns
        ) {
          throw new ClientInputError(
            `'metabolites[${idx}].exchangeFluxIndex' must be an integer in [0, ${numRxns - 1}].`,
          );
        }
        const initialConcentration = m["initialConcentration"];
        if (!isFiniteNumber(initialConcentration) || initialConcentration < 0) {
          throw new ClientInputError(`'metabolites[${idx}].initialConcentration' must be >= 0.`);
        }
        const feedConcentration = m["feedConcentration"];
        if (feedConcentration !== undefined && (!isFiniteNumber(feedConcentration) || feedConcentration < 0)) {
          throw new ClientInputError(`'metabolites[${idx}].feedConcentration' must be >= 0.`);
        }
        const vmax = m["vmax"];
        if (vmax !== undefined && (!isFiniteNumber(vmax) || vmax <= 0)) {
          throw new ClientInputError(`'metabolites[${idx}].vmax' must be > 0.`);
        }
        const km = m["km"];
        if (km !== undefined && (!isFiniteNumber(km) || km < 0)) {
          throw new ClientInputError(`'metabolites[${idx}].km' must be >= 0.`);
        }
        if (m["isSubstrate"] !== undefined && typeof m["isSubstrate"] !== "boolean") {
          throw new ClientInputError(`'metabolites[${idx}].isSubstrate' must be a boolean.`);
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

      const result = invokeSolverOrClientError(() => runDynamicFba(config));
      res.json(result);
    } catch (err: unknown) {
      handleRouteError(res, "POST /dfba", err, "Failed to run dynamic FBA simulation");
    }
  });

  // 5. POST /api/v1/biochem/validate/omex
  router.post("/validate/omex", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
      const rawManifestXml = body["manifestXml"];
      const rawEntries = body["entries"];
      const rawFiles = body["files"];

      if (rawManifestXml === undefined && rawEntries === undefined) {
        throw new ClientInputError("Provide 'manifestXml' string and/or 'entries' array.");
      }

      let manifestXml: string | undefined;
      if (rawManifestXml !== undefined) {
        manifestXml = requireNonEmptyString(rawManifestXml, "manifestXml");
      }

      let entries: OmexBundleEntry[] | undefined;
      if (rawEntries !== undefined) {
        if (!Array.isArray(rawEntries)) {
          throw new ClientInputError("'entries' must be an array.");
        }
        entries = rawEntries.map((entry, idx) => {
          if (!isPlainObject(entry)) {
            throw new ClientInputError(`'entries[${idx}]' must be an object.`);
          }
          const location = requireNonEmptyString(entry["location"], `entries[${idx}].location`);
          const format = requireNonEmptyString(entry["format"], `entries[${idx}].format`);
          if (entry["master"] !== undefined && typeof entry["master"] !== "boolean") {
            throw new ClientInputError(`'entries[${idx}].master' must be a boolean.`);
          }
          if (entry["content"] !== undefined && typeof entry["content"] !== "string") {
            throw new ClientInputError(`'entries[${idx}].content' must be a string.`);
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
      res.json({
        valid: validation.valid,
        entryCount: bundle.manifest.length,
        manifest: bundle.manifest,
        issues: validation.issues,
        validation,
      });
    } catch (err: unknown) {
      handleRouteError(res, "POST /validate/omex", err, "Failed to validate COMBINE OMEX bundle");
    }
  });

  // 6. POST /api/v1/biochem/validate/petab
  router.post("/validate/petab", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
      const rawYaml = body["yaml"];
      if (rawYaml !== undefined && typeof rawYaml !== "string") {
        throw new ClientInputError("'yaml' must be a string.");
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

      res.json({
        valid: validation.valid,
        counts: {
          parameters: problem.parameters.length,
          conditions: problem.conditions.length,
          observables: problem.observables.length,
          measurements: problem.measurements.length,
        },
        issues: validation.issues,
        validation,
        problem,
      });
    } catch (err: unknown) {
      handleRouteError(res, "POST /validate/petab", err, "Failed to validate PEtab problem");
    }
  });

  // 7. POST /api/v1/biochem/diagram/dexpi
  router.post("/diagram/dexpi", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
      const rawXml = body["xml"] ?? body["documentText"];
      const xml = requireNonEmptyString(rawXml, "xml");
      if (!/<[a-zA-Z]/.test(xml)) {
        throw new ClientInputError("'xml' must be a valid DEXPI / Proteus XML document.");
      }

      if (body["title"] !== undefined && typeof body["title"] !== "string") {
        throw new ClientInputError("'title' must be a string.");
      }

      const rawOptions = body["options"];
      if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
        throw new ClientInputError("'options' must be a JSON object.");
      }
      const theme = parseOptionalTheme(rawOptions?.["theme"] ?? body["theme"]);
      const showStreamTable = rawOptions?.["showStreamTable"] ?? body["showStreamTable"];
      const showInlineOverlays = rawOptions?.["showInlineOverlays"] ?? body["showInlineOverlays"];
      if (showStreamTable !== undefined && typeof showStreamTable !== "boolean") {
        throw new ClientInputError("'showStreamTable' must be a boolean.");
      }
      if (showInlineOverlays !== undefined && typeof showInlineOverlays !== "boolean") {
        throw new ClientInputError("'showInlineOverlays' must be a boolean.");
      }

      const pid = parseDexpiPid(xml);
      const diagramModel = convertExchangeDexpiToDiagramModel(pid, body["title"] as string | undefined);
      const renderOpts: DexpiPidRenderOptions = {
        ...(theme !== undefined ? { theme } : {}),
        ...(showStreamTable !== undefined ? { showStreamTable } : {}),
        ...(showInlineOverlays !== undefined ? { showInlineOverlays } : {}),
      };
      const diagram = buildDexpiPidDiagram(diagramModel, renderOpts);

      res.json({
        pid,
        diagram,
      });
    } catch (err: unknown) {
      handleRouteError(res, "POST /diagram/dexpi", err, "Failed to build DEXPI P&ID diagram");
    }
  });

  // 8. POST /api/v1/biochem/diagram/flux
  router.post("/diagram/flux", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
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
        throw new ClientInputError("Provide 'network' object with 'metabolites' and 'reactions' arrays.");
      }

      const rawMetabolites = rawNetwork["metabolites"];
      const rawReactions = rawNetwork["reactions"];
      if (!Array.isArray(rawMetabolites) || rawMetabolites.length === 0) {
        throw new ClientInputError("'network.metabolites' must be a non-empty array.");
      }
      if (!Array.isArray(rawReactions) || rawReactions.length === 0) {
        throw new ClientInputError("'network.reactions' must be a non-empty array.");
      }

      for (let i = 0; i < rawMetabolites.length; i++) {
        const m = rawMetabolites[i];
        if (!isPlainObject(m) || typeof m["id"] !== "string" || m["id"].trim().length === 0) {
          throw new ClientInputError(`'network.metabolites[${i}].id' must be a non-empty string.`);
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
          throw new ClientInputError(
            `'network.reactions[${i}]' must include a non-empty 'id', 'reactants' array, and 'products' array.`,
          );
        }
      }

      const rawFluxes = body["fluxes"];
      if (!isPlainObject(rawFluxes)) {
        throw new ClientInputError("'fluxes' must be a plain object mapping reaction IDs to numbers.");
      }
      const fluxes = parseNumberRecord(rawFluxes, "fluxes");

      const rawOptions = body["options"];
      if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
        throw new ClientInputError("'options' must be a JSON object.");
      }
      const theme = parseOptionalTheme(rawOptions?.["theme"] ?? body["theme"]);
      const fluxUnit = rawOptions?.["fluxUnit"];
      if (fluxUnit !== undefined && typeof fluxUnit !== "string") {
        throw new ClientInputError("'options.fluxUnit' must be a string.");
      }
      const minStrokeWidth = rawOptions?.["minStrokeWidth"];
      if (minStrokeWidth !== undefined && (!isFiniteNumber(minStrokeWidth) || minStrokeWidth <= 0)) {
        throw new ClientInputError("'options.minStrokeWidth' must be a positive finite number.");
      }
      const maxStrokeWidth = rawOptions?.["maxStrokeWidth"];
      if (maxStrokeWidth !== undefined && (!isFiniteNumber(maxStrokeWidth) || maxStrokeWidth <= 0)) {
        throw new ClientInputError("'options.maxStrokeWidth' must be a positive finite number.");
      }
      const maxFlux = rawOptions?.["maxFlux"];
      if (maxFlux !== undefined && (!isFiniteNumber(maxFlux) || maxFlux <= 0)) {
        throw new ClientInputError("'options.maxFlux' must be a positive finite number.");
      }

      const diagramOpts: MetabolicFluxOptions = {
        ...(theme !== undefined ? { theme } : {}),
        ...(fluxUnit !== undefined ? { fluxUnit } : {}),
        ...(minStrokeWidth !== undefined ? { minStrokeWidth } : {}),
        ...(maxStrokeWidth !== undefined ? { maxStrokeWidth } : {}),
        ...(maxFlux !== undefined ? { maxFlux } : {}),
      };

      const result = buildMetabolicFluxDiagram(rawNetwork as unknown as MetabolicNetworkInput, fluxes, diagramOpts);
      res.json(result);
    } catch (err: unknown) {
      handleRouteError(res, "POST /diagram/flux", err, "Failed to build metabolic flux diagram");
    }
  });

  // 9. POST /api/v1/biochem/diagram/sbol
  router.post("/diagram/sbol", requireBiochemAuth, (req: Request, res: Response) => {
    try {
      const body = requireBodyObject(req);
      const explicitMode = body["mode"] ?? body["kind"] ?? body["format"];
      let mode: "sbol" | "sbgn";

      if (explicitMode !== undefined) {
        if (typeof explicitMode !== "string") {
          throw new ClientInputError("'mode' must be 'sbol' or 'sbgn'.");
        }
        const normalized = explicitMode.trim().toLowerCase();
        if (normalized !== "sbol" && normalized !== "sbgn") {
          throw new ClientInputError("Invalid 'mode'. Expected 'sbol' or 'sbgn'.");
        }
        mode = normalized;
      } else if (body["construct"] !== undefined || body["parts"] !== undefined) {
        mode = "sbol";
      } else if (body["network"] !== undefined || body["species"] !== undefined || body["processes"] !== undefined) {
        mode = "sbgn";
      } else {
        throw new ClientInputError(
          "Provide SBOL construct ('parts' or 'construct') or SBGN network ('species' + 'processes' or 'network').",
        );
      }

      const rawOptions = body["options"];
      if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
        throw new ClientInputError("'options' must be a JSON object.");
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

        if (
          !isPlainObject(rawConstruct) ||
          !Array.isArray(rawConstruct["parts"]) ||
          rawConstruct["parts"].length === 0
        ) {
          throw new ClientInputError("SBOL mode requires a non-empty 'parts' array.");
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
            throw new ClientInputError(`'parts[${i}]' must include non-empty 'id' and 'role' strings.`);
          }
        }
        if (rawConstruct["regulations"] !== undefined && !Array.isArray(rawConstruct["regulations"])) {
          throw new ClientInputError("'regulations' must be an array.");
        }

        const opts: SbolVisualOptions = { ...(theme !== undefined ? { theme } : {}) };
        const result = buildSbolVisualDiagram(rawConstruct as unknown as SbolConstructInput, opts);
        res.json({ mode: "sbol", ...result });
        return;
      }

      // SBGN Process Description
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
        throw new ClientInputError("SBGN mode requires non-empty 'species' and 'processes' arrays.");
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
          throw new ClientInputError(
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
          throw new ClientInputError(
            `'processes[${i}]' must include a non-empty 'id', 'reactants' array, and 'products' array.`,
          );
        }
      }

      const opts: SbgnProcessOptions = { ...(theme !== undefined ? { theme } : {}) };
      const result = buildSbgnProcessDiagram(rawNetwork as unknown as SbgnNetworkInput, opts);
      res.json({ mode: "sbgn", ...result });
    } catch (err: unknown) {
      handleRouteError(res, "POST /diagram/sbol", err, "Failed to build SBOL/SBGN diagram");
    }
  });

  return router;
}

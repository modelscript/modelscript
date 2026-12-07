// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: Biochemical & Chemical Engineering Subcommand (`msx biochem`).
 *
 * Actions:
 * - `balance` : Atom/charge balance & stoichiometric matrix analysis
 * - `flash`   : Isothermal PT flash (PR / SRK / NRTL / Wilson / ideal)
 * - `props`   : Joback group-contribution property estimation from SMILES or groups
 * - `dfba`    : Fed-batch dynamic Flux Balance Analysis (dFBA) simulation
 * - `omex`    : COMBINE `.omex` manifest XML validation
 * - `petab`   : PEtab parameter estimation problem validation
 * - `dexpi`   : DEXPI / Proteus P&ID XML parsing and optional ISA-5.1 SVG rendering
 * - `batch`   : ISA-88 / BatchML MasterRecipe XML parsing and validation
 */

import {
  buildDexpiPidDiagram,
  type DexpiEquipmentInput,
  type DexpiEquipmentKind,
  type DexpiPidDiagramResult,
  type DexpiPipingInput,
  type DexpiPidModel as DiagramDexpiPidModel,
} from "@modelscript/diagram";
import {
  createOmexBundle,
  parseBatchMlRecipe,
  parseDexpiPid,
  parseOmexManifestXml,
  parsePetabProblem,
  unpackOmexArchive,
  validateBatchRecipe,
  validateOmexBundle,
  validatePetabProblem,
  type DexpiPidModel as ExchangeDexpiPidModel,
  type OmexBundle,
  type PetabProblemFiles,
} from "@modelscript/exchange";
import {
  analyzeStoichiometry,
  estimateJobackProperties,
  runDynamicFba,
  solvePTFlash,
  verifyNetworkBalances,
  type DfbaConfig,
  type FlashComponent,
  type NetworkBalanceResult,
  type NetworkReactionSpec,
  type PTFlashOptions,
  type StoichiometryAnalysisResult,
} from "@modelscript/simulate";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError, isCliError } from "../util/cli-error.js";
import { writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

export type BiochemAction = "balance" | "flash" | "props" | "dfba" | "omex" | "petab" | "dexpi" | "batch";

export const VALID_BIOCHEM_ACTIONS: readonly BiochemAction[] = [
  "balance",
  "flash",
  "props",
  "dfba",
  "omex",
  "petab",
  "dexpi",
  "batch",
];

export interface BiochemActionOptions {
  json?: boolean | undefined;
  out?: string | undefined;
  svg?: string | boolean | undefined;
  theme?: "dark" | "light" | undefined;
  model?: "PR" | "SRK" | "NRTL" | "Wilson" | "ideal" | undefined;
  temperature?: number | undefined;
  pressure?: number | undefined;
  tEnd?: number | undefined;
  dt?: number | undefined;
  knownEquipmentClasses?: readonly string[] | undefined;
  yaml?: string | undefined;
  parameters?: string | undefined;
  conditions?: string | undefined;
  observables?: string | undefined;
  measurements?: string | undefined;
}

export interface BiochemActionResult {
  action: BiochemAction;
  passed: boolean;
  exitCode: number;
  data: unknown;
  text: string;
}

function assertValidAction(action: string): BiochemAction {
  if ((VALID_BIOCHEM_ACTIONS as readonly string[]).includes(action)) {
    return action as BiochemAction;
  }
  throw new Error(`[biochem] Unknown action '${action}'. Valid actions: ${VALID_BIOCHEM_ACTIONS.join(", ")}.`);
}

function readInlineOrFileText(
  target: string | undefined,
  action: BiochemAction,
): {
  content: string;
  sourcePath?: string | undefined;
} {
  const raw = target?.trim();
  if (!raw) {
    throw new Error(`[biochem] Target input is required for '${action}'.`);
  }

  const resolved = path.resolve(process.cwd(), raw);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    return {
      content: fs.readFileSync(resolved, "utf-8"),
      sourcePath: resolved,
    };
  }

  if (raw.startsWith("{") || raw.startsWith("[") || raw.startsWith("<")) {
    return { content: target ?? raw };
  }

  throw new Error(`[biochem] Input file not found for '${action}': ${resolved}`);
}

function parseJsonPayload(target: string | undefined, action: BiochemAction): unknown {
  const { content } = readInlineOrFileText(target, action);
  try {
    return JSON.parse(content);
  } catch (err) {
    throw new Error(
      `[biochem] Invalid JSON input for '${action}': ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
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
  const species = Array.from(speciesSet);
  const matrix = species.map((sp) => reactions.map((rxn) => (rxn.products[sp] ?? 0) - (rxn.reactants[sp] ?? 0)));
  return { species, matrix };
}

function readOptionalFile(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  const resolved = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`[biochem] PEtab file not found: ${resolved}`);
  }
  return fs.readFileSync(resolved, "utf-8");
}

function extractYamlFirstFileRef(yamlText: string, key: string): string | undefined {
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const clean = (lines[i] ?? "").replace(/#.*$/, "").trim();
    if (!clean) continue;
    const match = new RegExp(`^${key}\\s*:\\s*(.*)$`).exec(clean);
    if (!match) continue;
    const val = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
    if (val.startsWith("[") && val.endsWith("]")) {
      const first = val
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .find((s) => s.length > 0);
      if (first) return first;
    } else if (val.length > 0) {
      return val;
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = (lines[j] ?? "").replace(/#.*$/, "").trim();
      if (!next) continue;
      if (next.startsWith("- ")) {
        const item = next
          .slice(2)
          .trim()
          .replace(/^["']|["']$/g, "");
        if (item) return item;
      }
      break;
    }
  }
  return undefined;
}

function resolvePetabProblemFiles(target: string | undefined, opts: BiochemActionOptions): PetabProblemFiles {
  if (opts.parameters && opts.conditions && opts.observables && opts.measurements) {
    return {
      yaml: readOptionalFile(opts.yaml),
      parametersTsv: readOptionalFile(opts.parameters) ?? "",
      conditionsTsv: readOptionalFile(opts.conditions) ?? "",
      observablesTsv: readOptionalFile(opts.observables) ?? "",
      measurementsTsv: readOptionalFile(opts.measurements) ?? "",
    };
  }

  const raw = target?.trim();
  if (!raw) {
    throw new Error("[biochem] Target JSON, PEtab YAML, or directory is required for 'petab'.");
  }

  const resolved = path.resolve(process.cwd(), raw);
  if (fs.existsSync(resolved)) {
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      const yamlCandidate = ["problem.yaml", "petab.yaml", "problem.yml", "petab.yml"]
        .map((f) => path.join(resolved, f))
        .find((p) => fs.existsSync(p));
      const yamlText = yamlCandidate ? fs.readFileSync(yamlCandidate, "utf-8") : readOptionalFile(opts.yaml);
      const paramName = (yamlText && extractYamlFirstFileRef(yamlText, "parameter_file")) || "parameters.tsv";
      const condName = (yamlText && extractYamlFirstFileRef(yamlText, "condition_files")) || "conditions.tsv";
      const obsName = (yamlText && extractYamlFirstFileRef(yamlText, "observable_files")) || "observables.tsv";
      const measName = (yamlText && extractYamlFirstFileRef(yamlText, "measurement_files")) || "measurements.tsv";
      return {
        yaml: yamlText,
        parametersTsv: fs.readFileSync(path.resolve(resolved, paramName), "utf-8"),
        conditionsTsv: fs.readFileSync(path.resolve(resolved, condName), "utf-8"),
        observablesTsv: fs.readFileSync(path.resolve(resolved, obsName), "utf-8"),
        measurementsTsv: fs.readFileSync(path.resolve(resolved, measName), "utf-8"),
      };
    }

    if (resolved.endsWith(".yaml") || resolved.endsWith(".yml")) {
      const baseDir = path.dirname(resolved);
      const yamlText = fs.readFileSync(resolved, "utf-8");
      const paramName = extractYamlFirstFileRef(yamlText, "parameter_file") ?? "parameters.tsv";
      const condName = extractYamlFirstFileRef(yamlText, "condition_files") ?? "conditions.tsv";
      const obsName = extractYamlFirstFileRef(yamlText, "observable_files") ?? "observables.tsv";
      const measName = extractYamlFirstFileRef(yamlText, "measurement_files") ?? "measurements.tsv";
      return {
        yaml: yamlText,
        parametersTsv: fs.readFileSync(path.resolve(baseDir, paramName), "utf-8"),
        conditionsTsv: fs.readFileSync(path.resolve(baseDir, condName), "utf-8"),
        observablesTsv: fs.readFileSync(path.resolve(baseDir, obsName), "utf-8"),
        measurementsTsv: fs.readFileSync(path.resolve(baseDir, measName), "utf-8"),
      };
    }
  }

  const parsed = parseJsonPayload(target, "petab") as Partial<PetabProblemFiles>;
  return {
    yaml: parsed.yaml,
    parametersTsv: parsed.parametersTsv ?? "",
    conditionsTsv: parsed.conditionsTsv ?? "",
    observablesTsv: parsed.observablesTsv ?? "",
    measurementsTsv: parsed.measurementsTsv ?? "",
  };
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

function convertExchangeDexpiToDiagramModel(pid: ExchangeDexpiPidModel): DiagramDexpiPidModel {
  const equipment: DexpiEquipmentInput[] = pid.equipment.map((eq) => ({
    id: eq.id,
    tag: eq.tagName || eq.id,
    name: eq.componentClass,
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
    title: pid.originatingSystem ? `DEXPI P&ID (${pid.originatingSystem})` : "DEXPI / ISA-5.1 P&ID",
    equipment,
    piping,
  };
}

/**
 * Pure programmatic handler for all `msx biochem <action>` subcommands.
 */
export function runBiochemAction(
  action: BiochemAction | string,
  target?: string,
  opts: BiochemActionOptions = {},
): BiochemActionResult {
  const typedAction = assertValidAction(action);
  const useJson = Boolean(opts.json);

  switch (typedAction) {
    case "balance": {
      const parsed = parseJsonPayload(target, "balance");
      let reactions: NetworkReactionSpec[] | undefined;
      let formulas: Record<string, string> | undefined;
      let tolerance: number | undefined;
      let matrix: number[][] | undefined;

      if (Array.isArray(parsed)) {
        if (parsed.length > 0 && Array.isArray(parsed[0])) {
          matrix = parsed as number[][];
        } else {
          reactions = parsed as NetworkReactionSpec[];
        }
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as {
          reactions?: NetworkReactionSpec[];
          formulas?: Record<string, string>;
          tolerance?: number;
          matrix?: number[][];
          stoichiometry?: number[][];
        };
        reactions = obj.reactions;
        formulas = obj.formulas;
        tolerance = obj.tolerance;
        matrix = obj.matrix ?? obj.stoichiometry;
      }

      if (!reactions && !matrix) {
        throw new Error(
          "[biochem] 'balance' requires JSON with 'reactions' array and/or 'matrix' ('stoichiometry') 2D array.",
        );
      }

      const balanceResult: NetworkBalanceResult | undefined = reactions
        ? verifyNetworkBalances(reactions, formulas, tolerance)
        : undefined;

      let derivedSpecies: string[] | undefined;
      let matrixToAnalyze = matrix;
      if (!matrixToAnalyze && reactions && reactions.length > 0) {
        const built = buildStoichMatrixFromReactions(reactions);
        derivedSpecies = built.species;
        matrixToAnalyze = built.matrix;
      }

      const stoichiometryResult: StoichiometryAnalysisResult | undefined = matrixToAnalyze
        ? analyzeStoichiometry(matrixToAnalyze)
        : undefined;

      const passed = balanceResult ? balanceResult.balanced : true;
      const data = {
        passed,
        balance: balanceResult,
        stoichiometry: stoichiometryResult,
        ...(derivedSpecies ? { speciesOrder: derivedSpecies } : {}),
      };

      const lines: string[] = [];
      if (balanceResult) {
        lines.push(
          balanceResult.balanced
            ? `[PASS] Reaction network balanced (${balanceResult.results.length} reaction(s) verified).`
            : `[FAIL] Reaction network imbalanced (${balanceResult.imbalancedIndices.length}/${balanceResult.results.length} reaction(s)): ${balanceResult.diagnostics.join(" | ")}`,
        );
      }
      if (stoichiometryResult) {
        lines.push(
          `Stoichiometry Analysis: species=${stoichiometryResult.numSpecies}, reactions=${stoichiometryResult.numReactions}, rank=${stoichiometryResult.rank}, conservedMoieties=${stoichiometryResult.conservedMoieties.length}, steadyStateFluxModes=${stoichiometryResult.steadyStateFluxModes.length}.`,
        );
      }

      return {
        action: typedAction,
        passed,
        exitCode: passed ? 0 : 1,
        data,
        text: useJson ? JSON.stringify(data, null, 2) : lines.join("\n"),
      };
    }

    case "flash": {
      const parsed = parseJsonPayload(target, "flash") as {
        components?: FlashComponent[];
        feedZ?: number[];
        feed?: number[];
        z?: number[];
        T?: number;
        temperature?: number;
        P?: number;
        pressure?: number;
        options?: PTFlashOptions;
        model?: PTFlashOptions["model"];
        kij?: number[][];
        tau?: number[][];
        alpha?: number[][];
        lambda?: number[][];
        molarVolumes?: number[];
      };

      const components = parsed.components;
      const feedZ = parsed.feedZ ?? parsed.feed ?? parsed.z;
      const T = opts.temperature ?? parsed.T ?? parsed.temperature;
      const P = opts.pressure ?? parsed.P ?? parsed.pressure;

      if (!Array.isArray(components) || components.length === 0) {
        throw new Error("[biochem] 'flash' requires a non-empty 'components' array.");
      }
      if (!Array.isArray(feedZ) || feedZ.length !== components.length) {
        throw new Error("[biochem] 'flash' requires 'feedZ' (or 'feed'/'z') matching component count.");
      }
      if (typeof T !== "number" || typeof P !== "number") {
        throw new Error("[biochem] 'flash' requires numeric temperature 'T' (K) and pressure 'P' (Pa).");
      }

      const flashOpts: PTFlashOptions = {
        ...(parsed.options ?? {}),
        ...((opts.model ?? parsed.model) ? { model: opts.model ?? parsed.model } : {}),
        ...(parsed.kij ? { kij: parsed.kij } : {}),
        ...(parsed.tau ? { tau: parsed.tau } : {}),
        ...(parsed.alpha ? { alpha: parsed.alpha } : {}),
        ...(parsed.lambda ? { lambda: parsed.lambda } : {}),
        ...(parsed.molarVolumes ? { molarVolumes: parsed.molarVolumes } : {}),
      };

      const res = solvePTFlash(components, feedZ, T, P, flashOpts);
      const data = {
        phase: res.phase,
        vaporFraction: res.vaporFraction,
        converged: res.converged,
        iterations: res.iterations,
        x: Array.from(res.x),
        y: Array.from(res.y),
        K: Array.from(res.K),
      };

      const text = useJson
        ? JSON.stringify(data, null, 2)
        : [
            `PT Flash (${T} K, ${P} Pa, model=${flashOpts.model ?? "auto"}): phase=${res.phase}, vaporFraction=${res.vaporFraction.toFixed(6)}, converged=${res.converged} (${res.iterations} iter).`,
            ...components.map(
              (c, i) =>
                `  - ${c.name ?? `C${i + 1}`}: x=${(res.x[i] ?? 0).toFixed(4)}, y=${(res.y[i] ?? 0).toFixed(4)}, K=${(res.K[i] ?? 0).toFixed(4)}`,
            ),
          ].join("\n");

      return {
        action: typedAction,
        passed: res.converged,
        exitCode: res.converged ? 0 : 1,
        data,
        text,
      };
    }

    case "props": {
      const raw = target?.trim();
      if (!raw) {
        throw new Error("[biochem] 'props' requires a SMILES string, JSON groups, or file path.");
      }

      let jobackInput: string | Record<string, number> = raw;
      const resolved = path.resolve(process.cwd(), raw);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const content = fs.readFileSync(resolved, "utf-8").trim();
        if (content.startsWith("{")) {
          const parsed = JSON.parse(content) as { smiles?: string; groups?: Record<string, number> } & Record<
            string,
            unknown
          >;
          jobackInput = parsed.smiles ?? parsed.groups ?? (parsed as Record<string, number>);
        } else {
          jobackInput = content;
        }
      } else if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw) as { smiles?: string; groups?: Record<string, number> } & Record<
          string,
          unknown
        >;
        jobackInput = parsed.smiles ?? parsed.groups ?? (parsed as Record<string, number>);
      }

      const props = estimateJobackProperties(jobackInput);
      const data = {
        input: jobackInput,
        ...props,
      };

      const text = useJson
        ? JSON.stringify(data, null, 2)
        : [
            `Joback Property Estimation (${typeof jobackInput === "string" ? jobackInput : "groups"}):`,
            `  Tb    = ${props.Tb.toFixed(2)} K`,
            `  Tc    = ${props.Tc.toFixed(2)} K`,
            `  Pc    = ${(props.Pc / 1e5).toFixed(3)} bar (${props.Pc.toFixed(1)} Pa)`,
            `  omega = ${props.omega.toFixed(4)}`,
            `  groups: ${JSON.stringify(props.groups)}`,
          ].join("\n");

      return {
        action: typedAction,
        passed: true,
        exitCode: 0,
        data,
        text,
      };
    }

    case "dfba": {
      const rawConfig = parseJsonPayload(target, "dfba") as DfbaConfig;
      const config: DfbaConfig = {
        ...rawConfig,
        ...(opts.tEnd !== undefined ? { tEnd: opts.tEnd } : {}),
        ...(opts.dt !== undefined ? { dt: opts.dt } : {}),
      };
      const res = runDynamicFba(config);
      const finalIdx = Math.max(0, res.times.length - 1);
      const finalBiomass = res.biomass[finalIdx] ?? 0;
      const finalVolume = res.volume[finalIdx] ?? 0;
      const passed = res.times.length > 0 && (res.feasibleSteps > 0 || config.tEnd === 0);

      const text = useJson
        ? JSON.stringify(res, null, 2)
        : [
            `Fed-Batch dFBA Simulation (tEnd=${config.tEnd} h, dt=${config.dt} h):`,
            `  Steps: ${res.times.length - 1}, Feasible FBA steps: ${res.feasibleSteps}`,
            `  Final Volume:  ${finalVolume.toFixed(4)} L`,
            `  Final Biomass: ${finalBiomass.toFixed(4)} gDW/L`,
            ...Object.entries(res.metabolites).map(
              ([name, vals]) => `  - ${name}: ${vals[0]?.toFixed(4) ?? 0} -> ${vals[vals.length - 1]?.toFixed(4) ?? 0}`,
            ),
          ].join("\n");

      return {
        action: typedAction,
        passed,
        exitCode: passed ? 0 : 1,
        data: res,
        text,
      };
    }

    case "omex": {
      const raw = target?.trim();
      if (!raw) {
        throw new Error("[biochem] 'omex' requires a manifest.xml path, .omex archive path, or inline XML.");
      }

      const resolved = path.resolve(process.cwd(), raw);
      let bundle: OmexBundle;

      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile() && resolved.toLowerCase().endsWith(".omex")) {
        const bytes = fs.readFileSync(resolved);
        bundle = unpackOmexArchive(new Uint8Array(bytes));
      } else {
        const { content: xml } = readInlineOrFileText(target, "omex");
        const entries = parseOmexManifestXml(xml);
        const created = createOmexBundle(entries);
        bundle = {
          manifest: created.manifest,
          manifestXml: xml,
          files: {
            ...created.files,
            "manifest.xml": xml,
          },
        };
      }

      const validation = validateOmexBundle(bundle);
      const data = {
        valid: validation.valid,
        entryCount: bundle.manifest.length,
        manifest: bundle.manifest,
        issues: validation.issues,
      };

      const text = useJson
        ? JSON.stringify(data, null, 2)
        : validation.valid
          ? `[PASS] COMBINE OMEX manifest valid (${bundle.manifest.length} entries, 0 errors).`
          : `[FAIL] COMBINE OMEX manifest invalid (${validation.issues.length} issue(s)):\n${validation.issues
              .map((i) => `  - [${i.severity.toUpperCase()}] ${i.code}: ${i.message}`)
              .join("\n")}`;

      return {
        action: typedAction,
        passed: validation.valid,
        exitCode: validation.valid ? 0 : 1,
        data,
        text,
      };
    }

    case "petab": {
      const files = resolvePetabProblemFiles(target, opts);
      const problem = parsePetabProblem(files);
      const validation = validatePetabProblem(problem);
      const data = {
        valid: validation.valid,
        counts: {
          parameters: problem.parameters.length,
          conditions: problem.conditions.length,
          observables: problem.observables.length,
          measurements: problem.measurements.length,
        },
        issues: validation.issues,
        problem,
      };

      const text = useJson
        ? JSON.stringify(data, null, 2)
        : validation.valid
          ? `[PASS] PEtab problem valid (${problem.parameters.length} params, ${problem.conditions.length} conditions, ${problem.observables.length} observables, ${problem.measurements.length} measurements).`
          : `[FAIL] PEtab problem invalid (${validation.issues.length} issue(s)):\n${validation.issues
              .map((i) => `  - [${i.severity.toUpperCase()}] ${i.code} (${i.table}): ${i.message}`)
              .join("\n")}`;

      return {
        action: typedAction,
        passed: validation.valid,
        exitCode: validation.valid ? 0 : 1,
        data,
        text,
      };
    }

    case "dexpi": {
      const { content: xml } = readInlineOrFileText(target, "dexpi");
      const pid = parseDexpiPid(xml);

      const shouldRenderSvg =
        Boolean(opts.svg) || (typeof opts.out === "string" && opts.out.toLowerCase().endsWith(".svg"));

      let diagram: DexpiPidDiagramResult | undefined;
      let svgPath: string | undefined;

      if (shouldRenderSvg) {
        const diagramModel = convertExchangeDexpiToDiagramModel(pid);
        diagram = buildDexpiPidDiagram(diagramModel, {
          theme: opts.theme ?? "dark",
        });

        const destSvgPath = typeof opts.svg === "string" && opts.svg.length > 0 ? opts.svg : undefined;
        if (destSvgPath) {
          const resolvedSvg = path.resolve(process.cwd(), destSvgPath);
          fs.mkdirSync(path.dirname(resolvedSvg), { recursive: true });
          fs.writeFileSync(resolvedSvg, diagram.svg, "utf-8");
          svgPath = resolvedSvg;
        }
      }

      const data = {
        pid,
        ...(diagram
          ? {
              diagram: {
                title: diagram.title,
                width: diagram.width,
                height: diagram.height,
                nodeCount: diagram.nodes.length,
                edgeCount: diagram.edges.length,
                svg: diagram.svg,
                ...(svgPath ? { svgPath } : {}),
              },
            }
          : {}),
      };

      let text: string;
      if (useJson) {
        text = JSON.stringify(data, null, 2);
      } else if (diagram && opts.out && opts.out.toLowerCase().endsWith(".svg")) {
        text = diagram.svg;
      } else {
        const summaryLines = [
          `DEXPI P&ID Parsed: equipment=${pid.equipment.length}, pipingSegments=${pid.pipingNetworkSegments.length}, instrumentation=${pid.instrumentationFunctions.length}.`,
        ];
        if (diagram) {
          summaryLines.push(
            `Rendered ISA-5.1 SVG (${diagram.width}x${diagram.height}, ${diagram.nodes.length} nodes, ${diagram.edges.length} edges)${svgPath ? ` -> ${svgPath}` : ""}.`,
          );
        }
        text = summaryLines.join("\n");
      }

      return {
        action: typedAction,
        passed: true,
        exitCode: 0,
        data,
        text,
      };
    }

    case "batch": {
      const { content: xml } = readInlineOrFileText(target, "batch");
      const recipe = parseBatchMlRecipe(xml);
      const validation = validateBatchRecipe(
        recipe,
        opts.knownEquipmentClasses ? { knownEquipmentClasses: opts.knownEquipmentClasses } : undefined,
      );

      const data = {
        valid: validation.valid,
        recipe,
        issues: validation.issues,
      };

      const text = useJson
        ? JSON.stringify(data, null, 2)
        : validation.valid
          ? `[PASS] ISA-88 BatchML recipe '${recipe.id}' valid (${recipe.unitProcedures.length} unit procedure(s), 0 errors).`
          : `[FAIL] ISA-88 BatchML recipe '${recipe.id}' invalid (${validation.issues.length} issue(s)):\n${validation.issues
              .map((i) => `  - [${i.severity.toUpperCase()}] ${i.code}: ${i.message}`)
              .join("\n")}`;

      return {
        action: typedAction,
        passed: validation.valid,
        exitCode: validation.valid ? 0 : 1,
        data,
        text,
      };
    }
  }
}

export const BiochemCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "biochem <action> [target]",
  describe:
    "Run biochemical & chemical engineering balances, PT flash, Joback properties, dFBA, and OMEX/PEtab/DEXPI/BatchML validation",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Biochem workflow action",
        type: "string",
        choices: VALID_BIOCHEM_ACTIONS,
        demandOption: true,
      })
      .positional("target", {
        description: "Input file path, directory (for PEtab), SMILES string (for props), or inline JSON/XML",
        type: "string",
      })
      .option("json", {
        description: "Emit structured JSON output",
        type: "boolean",
        default: false,
      })
      .option("out", {
        alias: ["o", "output"],
        description: "Output file path",
        type: "string",
      })
      .option("svg", {
        description: "Render DEXPI P&ID diagram SVG (optionally pass output file path)",
      })
      .option("theme", {
        description: "Diagram SVG theme for 'dexpi'",
        choices: ["dark", "light"] as const,
        default: "dark" as const,
      })
      .option("model", {
        description: "Thermodynamic flash model override for 'flash'",
        choices: ["PR", "SRK", "NRTL", "Wilson", "ideal"] as const,
      })
      .option("temperature", {
        alias: "T",
        description: "Temperature in K override for 'flash'",
        type: "number",
      })
      .option("pressure", {
        alias: "P",
        description: "Pressure in Pa override for 'flash'",
        type: "number",
      })
      .option("t-end", {
        description: "Simulation end time (h) override for 'dfba'",
        type: "number",
      })
      .option("dt", {
        description: "Integration step size (h) override for 'dfba'",
        type: "number",
      })
      .option("yaml", {
        description: "PEtab YAML file path for 'petab'",
        type: "string",
      })
      .option("parameters", {
        description: "PEtab parameters TSV path for 'petab'",
        type: "string",
      })
      .option("conditions", {
        description: "PEtab conditions TSV path for 'petab'",
        type: "string",
      })
      .option("observables", {
        description: "PEtab observables TSV path for 'petab'",
        type: "string",
      })
      .option("measurements", {
        description: "PEtab measurements TSV path for 'petab'",
        type: "string",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const target = argv["target"] as string | undefined;
    const outPath = argv["out"] as string | undefined;
    const svgRaw = argv["svg"];
    const svgOpt = typeof svgRaw === "string" || typeof svgRaw === "boolean" ? svgRaw : undefined;
    const tEndRaw = argv["tEnd"] ?? argv["t-end"];

    try {
      const result = runBiochemAction(action, target, {
        json: Boolean(argv["json"]),
        out: outPath,
        svg: svgOpt,
        theme: argv["theme"] === "light" ? "light" : argv["theme"] === "dark" ? "dark" : undefined,
        model: typeof argv["model"] === "string" ? (argv["model"] as BiochemActionOptions["model"]) : undefined,
        temperature: typeof argv["temperature"] === "number" ? argv["temperature"] : undefined,
        pressure: typeof argv["pressure"] === "number" ? argv["pressure"] : undefined,
        tEnd: typeof tEndRaw === "number" ? tEndRaw : undefined,
        dt: typeof argv["dt"] === "number" ? argv["dt"] : undefined,
        yaml: typeof argv["yaml"] === "string" ? argv["yaml"] : undefined,
        parameters: typeof argv["parameters"] === "string" ? argv["parameters"] : undefined,
        conditions: typeof argv["conditions"] === "string" ? argv["conditions"] : undefined,
        observables: typeof argv["observables"] === "string" ? argv["observables"] : undefined,
        measurements: typeof argv["measurements"] === "string" ? argv["measurements"] : undefined,
      });

      writeOrPreviewTextOutput(result.text, outPath, {
        writtenMessage: (_resolvedPath, rawOut) => `[biochem] Saved ${action} output to: ${rawOut}`,
      });

      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }
    } catch (err: unknown) {
      if (isCliError(err)) throw err;
      throw new CliError(`Error: ${err instanceof Error ? err.message : String(err)}`, {
        exitCode: 1,
        code: "BIOCHEM_ERROR",
        cause: err,
      });
    }
  },
};

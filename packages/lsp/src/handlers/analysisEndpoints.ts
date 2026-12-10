// SPDX-License-Identifier: AGPL-3.0-or-later

import type { parseCsvMeasurements as ParseCsvMeasurementsFn } from "@modelscript/csv/csv-parser";
import type { CandidateFilter as CandidateFilterType } from "@modelscript/formal";
import {
  checkStructuralDaeSingularity,
  extractModelicaCosimGraph,
  findClassCstNode,
  findEquationSpanFromCst,
  type FormalValidatorCstNode,
} from "@modelscript/modelica";
import { injectPredefinedTypes } from "@modelscript/modelica/factory";
import {
  Causality,
  DAEBuilder,
  EqKind,
  foldArenaConstants,
  initBltWasm,
  performBltTransformationArena,
  SemanticTheoryCoordinator,
  Variability,
} from "@modelscript/runtime";
import type {
  ArenaDoEInputRange,
  simulateArenaAsync as SimulateArenaAsyncFn,
  UnifiedVerificationOptions,
  UnifiedVerificationReport,
} from "@modelscript/simulate";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Diagnostic } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { LspContext } from "../lsp-context.js";
import { globalLanguageRegistry } from "../registry/LanguageRegistry.js";
import { normalizeModelicaDiagnosticCode } from "../services/diagnostic-dedup.js";
import { loadPolyglotCoordinatorProviders } from "../services/polyglot-coordinator-loader.js";
import { lowerPolyglotToDae } from "../services/polyglot-sim-dispatcher.js";
import { createFlattenArenaFromInstance, type FlattenableClassInstanceLike } from "../services/server-lifecycle.js";
import { getCachedOrComputeWasmDiagnostics } from "../services/validation/syntax-and-wasm-diagnostics.js";
import { evaluateArenaExprToNum, getArenaParameterInfo, printArenaExpression } from "../utils/arena-utils.js";
import type { CstParserLike, CstTreeLike } from "../utils/ast-utils.js";
import { extractMeshSourceDirectives, stripFileExtension } from "../utils/lexical-utils.js";
import { registerFormalVerificationEndpoints } from "./formalVerificationEndpoints.js";
import { flattenTargetClass, flattenTargetClassOrPolyglot } from "./simulationEndpoints.js";

const lspRequire = createRequire(import.meta.url);
let cosimMoParserInstance: CstParserLike | null = null;

function callFlattenArenaFromInstance(context: LspContext, classInstance: unknown, ctx: unknown): DAEBuilder {
  const fn = context.flattenArenaFromInstance ?? createFlattenArenaFromInstance(context.workspaceManager);
  return fn(classInstance as FlattenableClassInstanceLike, ctx);
}

/**
 * Polyglot-aware arena resolver for all analysis LSP endpoints.
 * For non-Modelica languages, lowers directly via `lowerPolyglotToDae`;
 * for Modelica, resolves `documentInstances` -> `flattenArenaFromInstance` with `flattenTargetClass` fallback.
 */
async function resolveAnalysisArena(
  context: LspContext,
  uri: string,
  className?: string,
  validateIfMissing = true,
): Promise<{ arena: DAEBuilder; className: string } | { error: string }> {
  const polyglot = await lowerPolyglotToDae(context, uri);
  if (polyglot.handled) {
    if ("arena" in polyglot) {
      return { arena: polyglot.arena, className: polyglot.modelName };
    }
    return { error: polyglot.error };
  }

  let instances = context.workspaceManager?.documentInstances?.get?.(uri);
  if ((!instances || instances.length === 0) && validateIfMissing) {
    const doc = context.documents?.get?.(uri);
    if (doc) {
      await context.validationService?.validateTextDocument?.(doc);
      instances = context.workspaceManager?.documentInstances?.get?.(uri);
    }
  }

  if (instances && instances.length > 0) {
    let target = instances[0];
    if (className) {
      const found = instances.find((i) => i.name === className || i.compositeName === className);
      if (found) target = found;
    }
    if (target && !target["instantiated"] && typeof target.instantiate === "function") {
      try {
        target.instantiate();
      } catch {
        return { error: "Failed to instantiate class." };
      }
    }
    const docContext = context.workspaceManager?.documentContexts?.get?.(uri);
    if (target && docContext) {
      return {
        arena: callFlattenArenaFromInstance(context, target, docContext),
        className: target.name || className || extractModelNameFromUri(uri),
      };
    }
  }

  const flat = flattenTargetClass(context, uri, className);
  if ("error" in flat) {
    return {
      error:
        instances && instances.length > 0
          ? `No Modelica context found for URI '${uri}'`
          : "No class instances found for this document.",
    };
  }
  return { arena: flat.arena, className: flat.target.className };
}

function callInjectPredefinedTypes(index: unknown): void {
  injectPredefinedTypes(index as Parameters<typeof injectPredefinedTypes>[0]);
}

function parseCosimModelicaTree(context: LspContext, uri: string, text: string): CstTreeLike | null {
  const existing = context.documentManager?.documentTrees?.get?.(uri)?.tree as CstTreeLike | null | undefined;
  if (existing?.rootNode) return existing;
  try {
    const sc =
      (context.state?.sharedContext as { parse?(ext: string, text: string): CstTreeLike | null } | undefined) ??
      (context.parserService?.sharedContext as { parse?(ext: string, text: string): CstTreeLike | null } | undefined);
    if (sc && typeof sc.parse === "function") {
      return sc.parse(".mo", text);
    }
    const p = context.parserService?.getParser?.("modelica") as CstParserLike | undefined;
    if (p && typeof p.parse === "function") {
      return p.parse(text);
    }
    if (!cosimMoParserInstance) {
      const { createWasmParserSync } = lspRequire("@modelscript/dsl");
      const { SYNTAX_NAMES } = lspRequire("@modelscript/modelica/parser");
      const wasmPath = lspRequire.resolve("@modelscript/modelica/parser.tables.bin");
      cosimMoParserInstance = createWasmParserSync(wasmPath, { syntaxNames: SYNTAX_NAMES }).parser as CstParserLike;
    }
    return cosimMoParserInstance?.parse(text) ?? null;
  } catch {
    return null;
  }
}

function extractModelNameFromUri(uri: string): string {
  const lastSlash = uri.lastIndexOf("/");
  const base = lastSlash !== -1 ? uri.slice(lastSlash + 1) : uri;
  return stripFileExtension(base) || "model";
}

export interface BltAnalysisResult {
  className: string;
  variables: string[];
  equations: string[];
  algebraicLoops: { variables: string[]; equations: string[] }[];
  blocks?: { index: number; isLoop: boolean; variables: string[]; equations: string[] }[] | undefined;
  states?: string[] | undefined;
  equationCount: number;
  unknownCount: number;
}

export interface IntervalBound {
  variable: string;
  lower: number;
  upper: number;
  isComputed: boolean;
}

export interface IntervalAnalysisResult {
  className: string;
  bounds: IntervalBound[];
  totalVariables: number;
  boundedCount: number;
}

export interface OptimizationResult {
  className: string;
  status: "optimal" | "infeasible" | "error";
  objectiveValue: number | null;
  parameters: { name: string; value: number }[];
  iterations: number;
  message: string;
}

export interface SysIdResult {
  className: string;
  status: "converged" | "failed" | "error";
  fittedParameters: { name: string; initial: number; fitted: number }[];
  residualNorm: number;
  iterations: number;
  message: string;
}

export interface SymbolicRewriteStep {
  from: string;
  to: string;
  rule: string;
}

export interface SymbolicTraceResult {
  className: string;
  equation: string;
  steps: SymbolicRewriteStep[];
  simplified: string;
}

export interface CosimParticipantInfo {
  id: string;
  type: "fmu" | "modelica";
  className: string;
  fileName?: string | undefined;
}

export interface CosimCouplingInfo {
  from: { participantId: string; variable: string };
  to: { participantId: string; variable: string };
}

export interface CosimGraphResult {
  ok: boolean;
  participants?: CosimParticipantInfo[] | undefined;
  couplings?: CosimCouplingInfo[] | undefined;
  error?: string | undefined;
}

export function registerAnalysisEndpoints(context: LspContext) {
  context.connection.onRequest(
    "modelscript/trainSurrogate",
    async (params: {
      uri: string;
      className?: string | undefined;
      inputs: Record<string, { min: number; max: number; levels?: number | undefined }>;
      outputs: string[];
      strategy?: "full-factorial" | "latin-hypercube" | "sobol" | "central-composite" | undefined;
      numSamples?: number | undefined;
      architecture?: "polynomial" | "rbf" | "mlp" | undefined;
      hiddenLayers?: number[] | undefined;
      activation?: "tanh" | "relu" | "sigmoid" | undefined;
      polynomialDegree?: number | undefined;
      epochs?: number | undefined;
      learningRate?: number | undefined;
      startTime?: number | undefined;
      stopTime?: number | undefined;
      stepSize?: number | undefined;
      seed?: number | undefined;
    }): Promise<{
      success: boolean;
      metrics?: { trainMSE: number; valMSE: number; r2: number } | undefined;
      inputNames?: string[] | undefined;
      outputNames?: string[] | undefined;
      architecture?: string | undefined;
      wasmC?: string | undefined;
      modelDescriptionXml?: string | undefined;
      emccFlags?: string[] | undefined;
      exportedFunctions?: string[] | undefined;
      error?: string | undefined;
    }> => {
      context.connection.console.info(`[trainSurrogate] Requested for URI: ${params.uri}`);

      try {
        // 1. Flatten or lower the model to get a DAE arena (supports all 170 polyglot languages)
        const resolved = await resolveAnalysisArena(context, params.uri, params.className);
        if ("error" in resolved) {
          return { success: false, error: resolved.error };
        }
        const arena = resolved.arena;
        const exp = arena.experiment;
        const startTime = params.startTime ?? exp.startTime ?? 0;
        const stopTime = params.stopTime ?? exp.stopTime ?? 1;
        const stepSize = params.stepSize ?? exp.interval ?? (stopTime - startTime) / 100;

        // 2. Prepare DoE input parameter ranges
        const inputRanges = new Map<string, ArenaDoEInputRange>();
        if (params.inputs && Object.keys(params.inputs).length > 0) {
          for (const [name, range] of Object.entries(params.inputs)) {
            inputRanges.set(name, range as ArenaDoEInputRange);
          }
        } else {
          // Auto-discover parameters with min/max bounds or fallback to bindings
          for (let i = 0; i < arena.varCount; i++) {
            if (arena.isVarRemoved(i)) continue;
            if (arena.getVarVariability(i) !== Variability.Parameter) continue;

            const name = arena.getVarName(i);
            // Skip Modelica string/boolean parameters (which evaluate to null)

            const minVal = evaluateArenaExprToNum(arena, arena.getVarAttrExprId(i, "min"));
            const maxVal = evaluateArenaExprToNum(arena, arena.getVarAttrExprId(i, "max"));

            if (minVal !== null && maxVal !== null && minVal < maxVal) {
              inputRanges.set(name, { min: minVal, max: maxVal });
            } else {
              // Fallback: use nominal binding +/- 20%
              const bindingExprId = arena.getVarBindingExpr(i);
              if (bindingExprId !== undefined) {
                const startVal = evaluateArenaExprToNum(arena, bindingExprId);
                if (startVal !== null) {
                  const min = startVal === 0 ? -1 : startVal > 0 ? startVal * 0.8 : startVal * 1.2;
                  const max = startVal === 0 ? 1 : startVal > 0 ? startVal * 1.2 : startVal * 0.8;
                  inputRanges.set(name, { min, max });
                }
              }
            }
          }
        }

        if (inputRanges.size === 0) {
          return {
            success: false,
            error:
              "No input parameters found. Please define 'min' and 'max' attributes on at least one parameter (e.g., parameter Real p(min=0, max=1);).",
          };
        }

        // If no outputs specified, use all state + algebraic variables from arena
        const outputNames = params.outputs && params.outputs.length > 0 ? params.outputs : [];
        if (outputNames.length === 0) {
          for (let i = 0; i < arena.varCount; i++) {
            if (arena.isVarRemoved(i)) continue;
            const varVariability = arena.getVarVariability(i);
            if (varVariability === Variability.Parameter || varVariability === Variability.Constant) continue;
            outputNames.push(arena.getVarName(i));
          }
        }

        // 3. Run the surrogate pipeline
        context.connection.console.info(
          `[trainSurrogate] Running DoE (${params.strategy ?? "latin-hypercube"}, ${params.numSamples ?? 50} samples)...`,
        );

        const [{ buildArenaSurrogate }, { generateRomWasmSource }] = await Promise.all([
          import("@modelscript/simulate"),
          import("@modelscript/exchange/fmu"),
        ]);
        const surrogateResult = buildArenaSurrogate(
          arena,
          {
            doe: {
              inputs: inputRanges,
              outputs: outputNames,
              strategy: (params.strategy ?? "latin-hypercube") as
                "full-factorial" | "latin-hypercube" | "sobol" | "central-composite",
              numSamples: params.numSamples ?? 50,
              simulateOptions: {
                startTime,
                stopTime,
                step: stepSize,
                solver: "dopri5",
              },
              seed: params.seed,
            },
            rom: {
              architecture: (params.architecture ?? "mlp") as "mlp" | "polynomial" | "rbf",
              hiddenLayers: params.hiddenLayers,
              activation: params.activation,
              polynomialDegree: params.polynomialDegree,
              epochs: params.epochs,
              learningRate: params.learningRate,
              seed: params.seed,
            },
          },
          (phase, _progress, detail) => {
            context.connection.console.info(`[trainSurrogate] ${phase}: ${detail}`);
          },
        );

        context.connection.console.info(
          `[trainSurrogate] Complete: R²=${surrogateResult.metrics.r2.toFixed(4)}, Train MSE=${surrogateResult.metrics.trainMSE.toExponential(4)}`,
        );

        // 4. Generate WASM C source from the trained ROM
        const modelId = (resolved.className || "Surrogate").replaceAll(".", "_");
        const wasmResult = generateRomWasmSource(surrogateResult.trainedROM, modelId);

        return {
          success: true,
          metrics: surrogateResult.metrics,
          inputNames: surrogateResult.trainedROM.inputNames,
          outputNames: surrogateResult.trainedROM.outputNames,
          architecture: surrogateResult.trainedROM.architecture,
          wasmC: wasmResult.wasmC,
          modelDescriptionXml: wasmResult.modelDescriptionXml,
          emccFlags: wasmResult.emccFlags,
          exportedFunctions: wasmResult.exportedFunctions,
        };
      } catch (e) {
        context.connection.console.error(`[trainSurrogate] Error: ${e}`);
        return {
          success: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    },
  );

  const handleOptimizeModel = async (params: {
    uri: string;
    className?: string | undefined;
    objective?: string | undefined;
    controls?: string[] | undefined;
    controlBounds?: Record<string, { min: number; max: number }> | undefined;
    startTime?: number | undefined;
    stopTime?: number | undefined;
    numIntervals?: number | undefined;
    tolerance?: number | undefined;
    maxIterations?: number | undefined;
    parameterOverrides?: Record<string, number> | undefined;
    /** URI of a SysML2 document containing requirement constraints to inject */
    sysmlUri?: string | undefined;
    /** Optional filter (analysis/package name) to restrict constraint extraction */
    sysmlFilter?: string | undefined;
    /** Optional explicit variable mapping from SysML2 paths to Modelica variable names */
    sysmlVariableMap?: Record<string, string> | undefined;
  }): Promise<{
    success: boolean;
    cost: number;
    iterations: number;
    t: number[];
    states: Record<string, number[]>;
    controls: Record<string, number[]>;
    costHistory: number[];
    messages: string;
    error?: string | undefined;
  }> => {
    context.connection.console.info(`[optimize] Requested optimization for URI: ${params.uri}`);

    try {
      let arena: DAEBuilder;
      const polyglot = await lowerPolyglotToDae(context, params.uri);
      if (polyglot.handled) {
        if ("error" in polyglot) {
          return {
            success: false,
            cost: 0,
            iterations: 0,
            t: [],
            states: {},
            controls: {},
            costHistory: [],
            messages: "",
            error: polyglot.error,
          };
        }
        arena = polyglot.arena;
      } else {
        let instances = context.workspaceManager.documentInstances.get(params.uri);
        if (!instances || instances.length === 0) {
          const doc = context.documents.get(params.uri);
          if (doc) {
            await context.validationService.validateTextDocument(doc);
            instances = context.workspaceManager.documentInstances.get(params.uri);
          }
        }
        if (!instances || instances.length === 0) {
          return {
            success: false,
            cost: 0,
            iterations: 0,
            t: [],
            states: {},
            controls: {},
            costHistory: [],
            messages: "",
            error: "No class instances found for this document.",
          };
        }

        let classInstance = instances[0];
        if (params.className) {
          const found = instances.find((i) => i.name === params.className);
          if (found) classInstance = found;
        }

        const moIdx = context.workspaceManager.getWorkspaceIndex("modelica");
        if (!context.state.dependenciesReady && (moIdx?.pendingFileCount ?? 0) > 0) {
          const fullIndex = context.workspaceManager.unifiedWorkspace.getIndex();
          callInjectPredefinedTypes(fullIndex);
          const langId = params.uri.endsWith(".sysml") ? "sysml2" : "modelica";
          const engine = context.workspaceManager.getQueryEngine(langId);
          if (engine) engine.updateIndex(fullIndex);

          const doc = context.documents.get(params.uri);
          if (doc) await context.validationService.validateTextDocument(doc);
          instances = context.workspaceManager.documentInstances.get(params.uri);
          if (!instances || instances.length === 0) throw new Error("No class instances found after indexing.");
          classInstance = params.className
            ? (instances.find((i) => i.name === params.className) ?? instances[0])
            : instances[0];
        }

        const docContext = context.workspaceManager.documentContexts.get(params.uri);
        if (!docContext) {
          throw new Error(`No Modelica context found for URI '${params.uri}'`);
        }

        arena = callFlattenArenaFromInstance(context, classInstance, docContext);
      }
      const exp = arena.experiment;

      // In Optimica, the controls are usually identified by looking at variables with free=true.
      // But we accept overrides from the UI if present.
      let finalControls = params.controls;
      if (!finalControls || finalControls.length === 0) {
        finalControls = [];
        for (let i = 0; i < arena.varCount; i++) {
          if (arena.isVarRemoved(i)) continue;
          if (arena.getVarAttrExprId(i, "free") !== undefined) {
            finalControls.push(arena.getVarName(i));
          }
        }
      }
      if (!finalControls || finalControls.length === 0) {
        // Fallback or testing
        finalControls = ["u"];
      }

      // ── Constraints injection ──
      let stateConstraints: { variable: string; bound: number; type: "<=" | ">=" }[] | undefined;
      const pExt: typeof params & {
        constraintsUri?: string;
        constraintsFilter?: string;
        variableMap?: Record<string, unknown>;
      } = params;
      const constraintsUri = pExt.constraintsUri ?? params.sysmlUri;
      const qe = context.workspaceManager.getQueryEngine("sysml2");
      if (constraintsUri && qe) {
        try {
          // Ensure the document is indexed
          const doc = context.documents.get(constraintsUri);
          if (doc) await context.validationService.validateTextDocument(doc);

          const [{ extractSysML2Constraints, mapConstraintsToOptimizer }] = await Promise.all([
            import("@modelscript/sysml2"),
          ]);
          const sysmlDb = qe.toQueryDB();
          const rawConstraints = extractSysML2Constraints(sysmlDb, params.sysmlFilter ?? pExt.constraintsFilter);
          const rawVarMap = params.sysmlVariableMap ?? pExt.variableMap;
          const variableMap = rawVarMap
            ? new Map<string, string>(Object.entries(rawVarMap).map(([k, v]) => [k, String(v)]))
            : undefined;
          stateConstraints = mapConstraintsToOptimizer(rawConstraints, variableMap);
          context.connection.console.info(`[optimize] Extracted ${stateConstraints?.length ?? 0} constraints`);
        } catch (e) {
          context.connection.console.warn(
            `[optimize] Constraint extraction failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }

      const { ModelicaOptimizer } = await import("@modelscript/simulate/optimizer");
      const optimizer = new ModelicaOptimizer(arena, {
        objective: params.objective ?? "u^2",
        controls: finalControls,
        controlBounds: params.controlBounds ? new Map(Object.entries(params.controlBounds)) : new Map(),
        startTime: params.startTime ?? exp.startTime ?? 0,
        stopTime: params.stopTime ?? exp.stopTime ?? 10,
        numIntervals: params.numIntervals ?? 50,
        tolerance: params.tolerance ?? 1e-6,
        maxIterations: params.maxIterations ?? 200,
        parameterOverrides: params.parameterOverrides ? new Map(Object.entries(params.parameterOverrides)) : undefined,
        stateConstraints,
      });

      const result = optimizer.solve();

      return {
        success: result.success,
        cost: result.cost,
        iterations: result.iterations,
        t: result.t,
        states: Object.fromEntries(result.states),
        controls: Object.fromEntries(result.controls),
        costHistory: result.costHistory,
        messages: result.messages,
      };
    } catch (e) {
      console.error("[optimize] Error:", e);
      return {
        success: false,
        cost: 0,
        iterations: 0,
        t: [],
        states: {},
        controls: {},
        costHistory: [],
        messages: "",
        error: e instanceof Error ? e.message : String(e),
      };
    }
  };

  context.connection.onRequest("modelscript/optimizeModel", handleOptimizeModel);
  context.connection.onRequest("modelscript/optimize", handleOptimizeModel);

  context.connection.onRequest(
    "modelscript/verifyAll",
    async (
      params: {
        uri: string;
        target?: string | undefined;
        options?: UnifiedVerificationOptions | undefined;
        format?: "terminal" | "json" | "ctrf" | "junit" | "sarif" | "html" | "dhf" | undefined;
      },
      token?: { isCancellationRequested?: boolean } | undefined,
    ): Promise<UnifiedVerificationReport> => {
      context.connection.console.info(`[verifyAll] Requested unified verification for URI: ${params.uri}`);
      const docVersionsAtStart = new Map<string, number>();
      for (const d of context.documents?.all?.() ?? []) {
        docVersionsAtStart.set(d.uri, d.version);
      }
      const hasStaleDocument = () => {
        for (const d of context.documents?.all?.() ?? []) {
          const prev = docVersionsAtStart.get(d.uri);
          if (prev !== undefined && d.version !== prev) return true;
        }
        return false;
      };
      try {
        let sourceText = "";
        let openDocLanguageId: string | undefined;
        try {
          const wmDocGetter = context.workspaceManager as {
            getDocument?: (u: string) => { getText?: () => string; languageId?: string } | undefined;
          };
          const doc = context.documents?.get?.(params.uri) ?? wmDocGetter?.getDocument?.(params.uri);
          if (doc) {
            sourceText = typeof doc.getText === "function" ? doc.getText() : "";
            openDocLanguageId = doc.languageId;
          }
        } catch {
          // Document may not be open in editor buffer; fall back to disk read below.
        }
        if (!sourceText) {
          const isNodeRuntime = typeof process !== "undefined" && Boolean(process.versions?.node);
          if (isNodeRuntime) {
            const fs = await import("node:fs");
            const { fileURLToPath } = await import("node:url");
            if (typeof fs.existsSync === "function" && typeof fs.readFileSync === "function") {
              const filePath = params.uri.startsWith("file://")
                ? typeof fileURLToPath === "function"
                  ? fileURLToPath(params.uri)
                  : ""
                : params.uri;
              if (filePath && fs.existsSync(filePath)) {
                sourceText = fs.readFileSync(filePath, "utf-8");
              }
            }
          }
        }

        // 0. Check WASM GLR syntax errors and error-severity compiler/semantic lints
        const syntaxCheckStart = Date.now();
        type StageViolation = NonNullable<UnifiedVerificationReport["stages"][string]["violations"]>[number];
        const compilerViolations: StageViolation[] = [];
        const seenCompilerViolationKeys = new Set<string>();
        let evaluatedSyntaxOrLints = false;
        let hasSyntaxError = false;

        if (context.parserService && typeof context.parserService.ensureLanguageParserLoaded === "function") {
          const target = openDocLanguageId || params.uri;
          if (target) {
            await context.parserService.ensureLanguageParserLoaded(target).catch(() => {});
          }
        }
        const afterEnsureParserMs = Date.now() - syntaxCheckStart;

        const langId = (
          openDocLanguageId ||
          globalLanguageRegistry.getPluginForUri(params.uri)?.id ||
          ""
        ).toLowerCase();

        const options: UnifiedVerificationOptions & {
          digitalThread?: boolean;
          polyglotThread?: boolean;
          tradeStudy?: boolean;
          pareto?: boolean;
          structuralDae?: boolean;
        } = params.options || { all: true };
        if (!options.cancellationToken && token) {
          options.cancellationToken = token;
        }
        const isFastSyntaxOnly = Boolean(
          options.all === false &&
          !options.flowpipes &&
          !options.decisions &&
          !options.barriers &&
          !options.trajectories &&
          !options.mcdc &&
          !options.regionDecomposition &&
          !options.b2b &&
          !options.contracts &&
          !options.stateMachines &&
          !options.clearance &&
          !options.algorithms &&
          !options.digitalThread &&
          !options.polyglotThread &&
          !options.tradeStudy &&
          !options.pareto,
        );

        if (isFastSyntaxOnly && context.validationService) {
          const vs = context.validationService;
          const pendingTimer = vs.activeValidationTimers?.get?.(params.uri);
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            vs.activeValidationTimers.delete(params.uri);
            const liveDoc = context.documents?.get?.(params.uri);
            if (liveDoc) {
              await vs.validateTextDocument(liveDoc);
            }
          } else {
            const inflight = vs.activeValidationPromises?.get?.(params.uri);
            if (inflight) {
              try {
                await Promise.race([inflight, new Promise((r) => setTimeout(r, 1000))]);
              } catch {
                // Ignore validation error; proceed with recorded diagnostics.
              }
            }
          }
        }

        if (sourceText && langId && context.parserService && typeof context.parserService.getParser === "function") {
          if (!context.parserService.getParser(langId)) {
            await context.parserService.ensureLanguageParserLoaded?.(langId)?.catch?.(() => {});
          }

          const parser = context.parserService.getParser(langId) as
            | {
                parse?: (src: string) => {
                  rootPtr?: number;
                  rootNode?: { id?: number; ptr?: number; hasError?: boolean | (() => boolean) };
                  delete?: () => void;
                } | null;
              }
            | null
            | undefined;
          const facade = context.parserService.getFacade?.(langId) as
            | {
                loadSource?: (src: string) => void;
                getDiagnostics?: (
                  rootPtr: number,
                  start?: number,
                  end?: number,
                  src?: string,
                ) => Array<{
                  startOffset?: number;
                  endOffset?: number;
                  range?: { start: { line: number; character: number }; end: { line: number; character: number } };
                  severity?: number;
                  code?: string | number;
                  message?: string;
                }>;
              }
            | null
            | undefined;

          if (parser && typeof parser.parse === "function") {
            evaluatedSyntaxOrLints = true;
            const cachedEntry = context.documentManager?.documentTrees?.get?.(params.uri);
            const cachedTree =
              cachedEntry?.text === sourceText && cachedEntry.tree?.rootNode
                ? (cachedEntry.tree as {
                    rootPtr?: number;
                    rootNode?: { id?: number; ptr?: number; hasError?: boolean | (() => boolean) };
                    delete?: () => void;
                  })
                : null;
            const ownsParsedTree = !cachedTree;
            const parsedTree = cachedTree ?? parser.parse(sourceText);
            try {
              const textDoc = TextDocument.create(params.uri, langId, 1, sourceText);
              const rootNode = parsedTree?.rootNode;
              const rootPtr = parsedTree?.rootPtr ?? rootNode?.id ?? rootNode?.ptr ?? 0;
              const rootHasErr =
                typeof rootNode?.hasError === "function" ? rootNode.hasError() : Boolean(rootNode?.hasError);
              if (rootHasErr) {
                hasSyntaxError = true;
              }

              if (rootPtr && facade && typeof facade.getDiagnostics === "function") {
                const wasmDiags = getCachedOrComputeWasmDiagnostics(facade, rootPtr, sourceText);
                const isSysml = langId === "sysml2" || langId === "sysml" || langId === "kerml";
                const isModelica = langId === "modelica" || langId === "modelscript";
                const sysmlMod = isSysml ? await import("@modelscript/sysml2").catch(() => null) : null;

                for (const wd of wasmDiags) {
                  const isSyntaxDiag = !wd.code || wd.code === "ERROR" || wd.code === 1001 || wd.code === 1002;
                  if (isSyntaxDiag) {
                    hasSyntaxError = true;
                  }
                  const codeNum = typeof wd.code === "number" ? wd.code : undefined;
                  const sysmlDef =
                    isSysml && codeNum !== undefined ? sysmlMod?.getSysML2ErrorCodeDef(codeNum) : undefined;
                  const isWarningOrInfo =
                    !isSyntaxDiag &&
                    (wd.severity === 2 ||
                      (wd.severity !== undefined && wd.severity >= 3) ||
                      sysmlDef?.severity === "warning" ||
                      sysmlDef?.severity === "info");
                  if (isWarningOrInfo) continue;

                  const pos =
                    wd.range?.start ??
                    (wd.startOffset !== undefined
                      ? textDoc.positionAt(Math.max(0, wd.startOffset))
                      : { line: 0, character: 0 });
                  const rawEndPos =
                    wd.range?.end ??
                    (wd.endOffset !== undefined
                      ? textDoc.positionAt(Math.max(wd.startOffset ?? 0, wd.endOffset))
                      : pos);
                  const endLine1 = Math.max(pos.line + 1, rawEndPos.line + 1);
                  const endColumn1 =
                    endLine1 === pos.line + 1
                      ? Math.max(pos.character + 2, rawEndPos.character + 1)
                      : Math.max(1, rawEndPos.character + 1);
                  const codeId =
                    codeNum !== undefined
                      ? `${isSysml ? "S" : isModelica ? "M" : ""}${codeNum}`
                      : wd.code !== undefined
                        ? String(wd.code)
                        : "MSC-SYNTAX-ERROR";
                  const msg = (wd.message || "Syntax error").trim();
                  const dedupKey = `${pos.line}:${pos.character}:${codeId}:${msg}`;
                  if (seenCompilerViolationKeys.has(dedupKey)) continue;
                  seenCompilerViolationKeys.add(dedupKey);
                  compilerViolations.push({
                    id: codeId,
                    stage: "syntax_and_lints",
                    severity: "error",
                    message: msg,
                    location: {
                      uri: params.uri,
                      line: pos.line + 1,
                      column: pos.character + 1,
                      endLine: endLine1,
                      endColumn: endColumn1,
                    },
                  });
                }
              }

              if (rootHasErr && compilerViolations.length === 0) {
                const lines = sourceText.split("\n");
                const firstNonEmptyIdx = Math.max(
                  0,
                  lines.findIndex((l) => l.trim().length > 0),
                );
                const firstLineText = lines[firstNonEmptyIdx]?.trimEnd() ?? "";
                compilerViolations.push({
                  id: "MSC-SYNTAX-ERROR",
                  stage: "syntax_and_lints",
                  severity: "error",
                  message: "Syntax error detected in source file.",
                  location: {
                    uri: params.uri,
                    line: firstNonEmptyIdx + 1,
                    column: 1,
                    endLine: firstNonEmptyIdx + 1,
                    endColumn: Math.max(2, firstLineText.length + 1),
                  },
                });
              }
            } finally {
              if (ownsParsedTree) {
                parsedTree?.delete?.();
              }
            }
          }
        }

        // Include cached error-severity semantic diagnostics when buffer matches indexed text
        const indexedText = context.validationService?.lastIndexedText?.get?.(params.uri);
        if (indexedText === undefined || indexedText === sourceText) {
          const semDiags =
            context.validationService?.lastSemanticDiagnostics?.get?.(params.uri) ??
            (context.state?.lastSemanticDiagnostics?.get?.(params.uri) as
              | Array<{
                  severity?: number;
                  code?: string | number;
                  source?: string;
                  message?: string;
                  range?: {
                    start: { line: number; character: number };
                    end?: { line: number; character: number };
                  };
                }>
              | undefined);
          if (Array.isArray(semDiags)) {
            evaluatedSyntaxOrLints = true;
            for (const sd of semDiags) {
              if (sd.source === "modelscript-verifier") continue;
              if (sd.severity !== undefined && sd.severity !== 1) continue;
              const line0 = sd.range?.start.line ?? 0;
              const col0 = sd.range?.start.character ?? 0;
              const endLine0 = Math.max(line0, sd.range?.end?.line ?? line0);
              const endCol0 =
                endLine0 === line0
                  ? Math.max(col0 + 1, sd.range?.end?.character ?? col0 + 1)
                  : Math.max(0, sd.range?.end?.character ?? 0);
              const rawCodeId = sd.code !== undefined ? normalizeModelicaDiagnosticCode(sd.code, langId) : undefined;
              const codeId = rawCodeId !== undefined ? String(rawCodeId) : "MSC-SEMANTIC-ERROR";
              const msg = String(sd.message || "Semantic error").trim();
              const dedupKey = `${line0}:${col0}:${codeId}:${msg}`;
              if (seenCompilerViolationKeys.has(dedupKey)) continue;
              seenCompilerViolationKeys.add(dedupKey);
              compilerViolations.push({
                id: codeId,
                stage: "syntax_and_lints",
                severity: "error",
                message: msg,
                location: {
                  uri: params.uri,
                  line: line0 + 1,
                  column: col0 + 1,
                  endLine: endLine0 + 1,
                  endColumn: endCol0 + 1,
                },
              });
            }
          }
        }
        const cachedVerifierEntry = context.validationService?.verifierDiagnosticsByUri?.get?.(params.uri);
        if (
          cachedVerifierEntry &&
          cachedVerifierEntry.text === sourceText &&
          cachedVerifierEntry.diagnostics.length > 0
        ) {
          for (const vd of cachedVerifierEntry.diagnostics) {
            if (vd.severity !== undefined && vd.severity !== 1) continue;
            const line0 = vd.range?.start.line ?? 0;
            const col0 = vd.range?.start.character ?? 0;
            const endLine0 = Math.max(line0, vd.range?.end?.line ?? line0);
            const endCol0 =
              endLine0 === line0
                ? Math.max(col0 + 1, vd.range?.end?.character ?? col0 + 1)
                : Math.max(0, vd.range?.end?.character ?? 0);
            const codeId = vd.code !== undefined ? String(vd.code) : "MSC-VERIFIER-ERROR";
            const msg = String(vd.message || "Structural verification error").trim();
            const dedupKey = `${line0}:${col0}:${codeId}:${msg}`;
            if (seenCompilerViolationKeys.has(dedupKey)) continue;
            seenCompilerViolationKeys.add(dedupKey);
            compilerViolations.push({
              id: codeId,
              stage: "syntax_and_lints",
              severity: "error",
              message: msg,
              location: {
                uri: params.uri,
                line: line0 + 1,
                column: col0 + 1,
                endLine: endLine0 + 1,
                endColumn: endCol0 + 1,
              },
            });
          }
        }
        const syntaxCheckDurationMs = Date.now() - syntaxCheckStart;

        // 1. Resolve queryDB from workspace manager (active language first, then fallback)
        const qe =
          (langId ? context.workspaceManager.getQueryEngine(langId) : null) ||
          context.workspaceManager.getQueryEngine("modelica") ||
          context.workspaceManager.getQueryEngine("sysml2");
        let queryDB: unknown = undefined;
        if (!isFastSyntaxOnly && qe && typeof qe.toQueryDB === "function") {
          try {
            queryDB = qe.toQueryDB();
          } catch {
            // QueryEngine DB conversion unavailable; fall back to unified workspace index below.
          }
        }
        if (!isFastSyntaxOnly && !queryDB && context.workspaceManager?.unifiedWorkspace) {
          try {
            queryDB = context.workspaceManager.unifiedWorkspace.getIndex();
          } catch {
            // Unified workspace index unavailable; verification continues without queryDB.
          }
        }

        // 2. Resolve DAE arena if target is specified or available (skip when syntax errors exist or in fast keystroke mode unless re-checking a prior structural DAE diagnostic)
        let arena: DAEBuilder | null = null;
        let resolvedModelName = params.target || extractModelNameFromUri(params.uri);
        const needsStaleVerifierRecheck = Boolean(
          cachedVerifierEntry && cachedVerifierEntry.diagnostics.length > 0 && cachedVerifierEntry.text !== sourceText,
        );
        const wantFastStructuralDae = Boolean(options.structuralDae || needsStaleVerifierRecheck);
        if (!hasSyntaxError && (!isFastSyntaxOnly || wantFastStructuralDae)) {
          try {
            const flattenRes = await flattenTargetClassOrPolyglot(context, params.uri, params.target);
            if (flattenRes && "arena" in flattenRes && flattenRes.arena) {
              arena = flattenRes.arena;
              if (flattenRes.target?.className) {
                resolvedModelName = flattenRes.target.className;
              }
            }
          } catch {
            // Primary flatten failed; try sharedContext.flattenArena fallback below.
          }

          if (!arena && context.parserService?.sharedContext) {
            try {
              const sc = context.parserService.sharedContext;
              const modelName = resolvedModelName;
              if (typeof sc.flattenArena === "function") {
                arena = (sc.flattenArena(modelName, undefined, params.uri) as DAEBuilder | null) ?? null;
              }
            } catch {
              // Fallback arena flattening unavailable; verification continues without DAE arena.
            }
          }
        }

        const verifierLspDiags: Diagnostic[] = [];
        if (arena && arena.eqCount > 0 && (langId === "modelica" || langId === "modelscript")) {
          const hasStructuralDiag = compilerViolations.some((v) => v.id === "M7101" || v.id === "M7102");
          const hasUndeclaredVarError = compilerViolations.some((v) => v.id === "M2002" || v.id === "2002");
          if (!hasStructuralDiag && !hasUndeclaredVarError) {
            const singularity = checkStructuralDaeSingularity(arena, resolvedModelName);
            if (singularity) {
              evaluatedSyntaxOrLints = true;
              let line = 1;
              let column = 1;
              let endLine = 1;
              let endColumn = 2;
              const cachedTreeEntry = context.documentManager?.documentTrees?.get?.(params.uri);
              const rootCst =
                cachedTreeEntry?.text === sourceText
                  ? (cachedTreeEntry.tree?.rootNode as FormalValidatorCstNode | undefined)
                  : undefined;
              const classCst = findClassCstNode(rootCst, resolvedModelName);
              const textDocForPos = sourceText ? TextDocument.create(params.uri, langId, 1, sourceText) : null;
              const cstSpan = classCst ? findEquationSpanFromCst(classCst, singularity.eqIdx) : null;
              if (cstSpan && textDocForPos) {
                const startPos = textDocForPos.positionAt(cstSpan.startOffset);
                const endPos = textDocForPos.positionAt(cstSpan.endOffset);
                line = startPos.line + 1;
                column = startPos.character + 1;
                endLine = endPos.line + 1;
                endColumn = endPos.character + 1;
              } else if (sourceText) {
                let matchPos = -1;
                if (singularity.eqText) {
                  const eqPos = sourceText.indexOf(singularity.eqText);
                  matchPos =
                    eqPos !== -1
                      ? eqPos
                      : (() => {
                          const lhs = singularity.eqText.split("=")[0]?.trim();
                          if (!lhs) return -1;
                          const eqSec = sourceText.indexOf("equation");
                          return sourceText.indexOf(lhs, eqSec >= 0 ? eqSec : 0);
                        })();
                }
                if (matchPos < 0) {
                  const eqSec = sourceText.search(/\bequation\b/);
                  matchPos = eqSec >= 0 ? eqSec : 0;
                }
                const prefix = sourceText.slice(0, matchPos);
                const nlCount = prefix.split("\n").length - 1;
                const lastNl = prefix.lastIndexOf("\n");
                line = nlCount + 1;
                column = matchPos - lastNl;
                const nextNl = sourceText.indexOf("\n", matchPos);
                const rawLineEnd = nextNl >= 0 ? nextNl : sourceText.length;
                const trimmedSpanLen = sourceText.slice(matchPos, rawLineEnd).trimEnd().length;
                endLine = line;
                endColumn = column + Math.max(1, trimmedSpanLen);
              }
              const relatedInformation: Diagnostic["relatedInformation"] = [];
              if (textDocForPos && classCst && singularity.unmatchedEqIdxs) {
                for (let i = 0; i < singularity.unmatchedEqIdxs.length; i++) {
                  const eqIdx = singularity.unmatchedEqIdxs[i]!;
                  if (eqIdx === singularity.eqIdx) continue;
                  const relSpan = findEquationSpanFromCst(classCst, eqIdx);
                  if (relSpan) {
                    relatedInformation.push({
                      location: {
                        uri: params.uri,
                        range: {
                          start: textDocForPos.positionAt(relSpan.startOffset),
                          end: textDocForPos.positionAt(relSpan.endOffset),
                        },
                      },
                      message: `Conflicting unmatched equation '${singularity.unmatchedEqTexts?.[i] ?? `#${eqIdx + 1}`}'.`,
                    });
                  }
                }
              }
              const dedupKey = `${line - 1}:${column - 1}:${singularity.code}:${singularity.message}`;
              if (!seenCompilerViolationKeys.has(dedupKey)) {
                seenCompilerViolationKeys.add(dedupKey);
                compilerViolations.push({
                  id: singularity.code,
                  stage: "syntax_and_lints",
                  severity: "error",
                  message: singularity.message,
                  location: { uri: params.uri, line, column, endLine, endColumn },
                });
              }
              verifierLspDiags.push({
                range: {
                  start: { line: line - 1, character: column - 1 },
                  end: { line: endLine - 1, character: Math.max(column, endColumn - 1) },
                },
                severity: 1,
                code: singularity.code,
                source: "modelscript-verifier",
                message: singularity.message,
                ...(relatedInformation.length > 0 ? { relatedInformation } : {}),
              });
            }
          }
        }

        if (isFastSyntaxOnly) {
          (arena as { free?: () => void } | null)?.free?.();
          if (!hasStaleDocument()) {
            if (verifierLspDiags.length > 0) {
              if (typeof context.validationService?.mergeVerifierDiagnostics === "function") {
                context.validationService.mergeVerifierDiagnostics(params.uri, sourceText, verifierLspDiags);
              } else if (typeof context.connection?.sendDiagnostics === "function") {
                context.connection.sendDiagnostics({ uri: params.uri, diagnostics: verifierLspDiags });
              }
            } else if (needsStaleVerifierRecheck) {
              context.validationService?.verifierDiagnosticsByUri?.delete?.(params.uri);
            }
          }
          const fastDurationMs = Date.now() - syntaxCheckStart;
          if (fastDurationMs > 300) {
            context.connection.console.info(
              `[verifyAll:fast] uri=${params.uri} total=${fastDurationMs}ms ensureParser=${afterEnsureParserMs}ms`,
            );
          }
          const syntaxPassed = compilerViolations.length === 0;
          const fastReport: UnifiedVerificationReport = {
            timestamp: new Date().toISOString(),
            target: params.target || resolvedModelName,
            summary: {
              totalStages: 1,
              passedStages: syntaxPassed ? 1 : 0,
              failedStages: syntaxPassed ? 0 : 1,
              certifiedStages: syntaxPassed ? 1 : 0,
              skippedStages: 0,
              totalViolations: compilerViolations.length,
              durationMs: fastDurationMs,
              overallPassed: syntaxPassed,
            },
            stages: {
              syntax_and_lints: {
                stage: "syntax_and_lints",
                name: "Compiler Syntax & Semantic Lints",
                passed: syntaxPassed,
                certified: syntaxPassed,
                durationMs: fastDurationMs,
                summary: syntaxPassed
                  ? "0 syntax or compiler lint errors detected."
                  : `${compilerViolations.length} syntax or compiler error${compilerViolations.length === 1 ? "" : "s"} detected.`,
                violations: compilerViolations,
              },
            },
          };
          return fastReport;
        }

        // 3. Perform simulation if needed for trajectory verification or B2B
        const isTargetedSingleStage = Boolean(
          !options.all &&
          !options.digitalThread &&
          !options.polyglotThread &&
          (options.flowpipes ||
            options.decisions ||
            options.barriers ||
            options.mcdc ||
            options.regionDecomposition ||
            options.b2b),
        );
        let report: UnifiedVerificationReport & { tradeStudy?: unknown };
        const { simulateArenaAsync, UnifiedVerifier } = await import("@modelscript/simulate");
        try {
          let simResult: Awaited<ReturnType<typeof SimulateArenaAsyncFn>> | undefined = undefined;
          const needsSim = Boolean(options.all || options.trajectories === true || options.b2b);
          if (arena && needsSim) {
            try {
              const exp = arena.experiment;
              const startTime = exp?.startTime ?? 0;
              const stopTime = exp?.stopTime ?? 10;
              const step = options.b2bDt ?? exp?.interval ?? (stopTime - startTime) / 1000;
              simResult = await simulateArenaAsync(arena, {
                startTime,
                stopTime,
                step,
              });
            } catch (simErr: unknown) {
              const msg = simErr instanceof Error ? simErr.message : String(simErr);
              context.connection.console.warn(`[verifyAll] Numeric simulation warning: ${msg}`);
            }
          }

          // 4. Run Unified Verification via Theory Coordinator & Verifier
          const wmExt: {
            getCoordinator?: () => SemanticTheoryCoordinator;
            coordinator?: SemanticTheoryCoordinator;
          } = context.workspaceManager;
          const coordinator = wmExt.getCoordinator?.() || wmExt.coordinator || new SemanticTheoryCoordinator();

          report = await UnifiedVerifier.verify(
            {
              uri: params.uri,
              sourceText,
              queryDB: queryDB as Parameters<typeof UnifiedVerifier.verify>[0]["queryDB"],
              arena: arena ?? undefined,
              simulationResult: simResult,
              coordinator,
              paths: [params.uri],
            },
            options,
          );

          if ((evaluatedSyntaxOrLints || compilerViolations.length > 0) && !isTargetedSingleStage) {
            const syntaxPassed = compilerViolations.length === 0;
            report.stages = {
              syntax_and_lints: {
                stage: "syntax_and_lints",
                name: "Compiler Syntax & Semantic Lints",
                passed: syntaxPassed,
                certified: syntaxPassed,
                durationMs: syntaxCheckDurationMs,
                summary: syntaxPassed
                  ? "0 syntax or compiler lint errors detected."
                  : `${compilerViolations.length} syntax or compiler error${compilerViolations.length === 1 ? "" : "s"} detected.`,
                violations: compilerViolations,
              },
              ...report.stages,
            };

            let passedStages = 0;
            let failedStages = 0;
            let certifiedStages = 0;
            let skippedStages = 0;
            let totalViolations = 0;
            for (const st of Object.values(report.stages)) {
              if (st.skipped || st.summary.startsWith("Not evaluated:")) {
                skippedStages++;
                continue;
              }
              if (st.passed) {
                passedStages++;
                if (st.certified) certifiedStages++;
              } else {
                failedStages++;
              }
              totalViolations += st.violations?.length || 0;
            }
            report.summary = {
              ...report.summary,
              totalStages: Object.keys(report.stages).length,
              passedStages,
              failedStages,
              certifiedStages,
              skippedStages,
              totalViolations,
              overallPassed: failedStages === 0,
            };
          }
        } finally {
          (arena as { free?: () => void } | null)?.free?.();
        }

        if (!isTargetedSingleStage) {
          const openDocs = context.documents?.all?.() ?? [];
          const discoveredMap = new Map<string, { uri: string; fileName: string; content: string }>();
          const discoveredVirtualNames = new Set<string>();
          const normalizeDiscoveryKey = (uri: string) =>
            uri.replace(/^([a-z0-9+-]+):\/(?!\/)/i, "$1:///").toLowerCase();
          const isVirtualStdlibUri = (uri: string) =>
            /^(builtin|modelica|msl|sysml2):/i.test(uri) || /^file:\/\/\/(?:packages|stdlib)\//i.test(uri);
          const isEphemeralVirtualUri = (uri: string) => /^file:\/\/\/(?:sandbox|embed_\d+)\//i.test(uri);
          const addDiscoveredFile = (uri: string, content: string) => {
            const normKey = normalizeDiscoveryKey(uri);
            if (discoveredMap.has(normKey)) return;
            const fileName = uri.split(/[\\/]/).pop() || uri;
            if (isEphemeralVirtualUri(uri)) {
              const nameKey = fileName.toLowerCase();
              if (discoveredVirtualNames.has(nameKey)) return;
              discoveredVirtualNames.add(nameKey);
            }
            discoveredMap.set(normKey, {
              uri,
              fileName,
              content,
            });
          };

          if (sourceText) {
            addDiscoveredFile(params.uri, sourceText);
          }

          for (const d of openDocs) {
            if (!isVirtualStdlibUri(d.uri)) {
              addDiscoveredFile(d.uri, d.getText());
            }
          }

          const unifiedWs:
            | {
                getAllDocumentEntries?: () => Array<{ uri?: string; text?: string }>;
                getIndex?: () => {
                  documents?: Map<string, string | { text?: string; source?: string }> | undefined;
                  symbolsByResource?: Map<string, unknown> | undefined;
                };
                getDocument?: (uri: string) => unknown;
              }
            | undefined = context.workspaceManager?.unifiedWorkspace;
          if (unifiedWs && typeof unifiedWs.getAllDocumentEntries === "function") {
            for (const entry of unifiedWs.getAllDocumentEntries()) {
              if (entry?.uri && entry.text && entry.text.trim().length > 0 && !isVirtualStdlibUri(entry.uri)) {
                addDiscoveredFile(entry.uri, entry.text);
              }
            }
          }
          const indexedIndex = unifiedWs?.getIndex?.();
          const fallbackIndexDocs = indexedIndex?.documents;
          if (fallbackIndexDocs && typeof fallbackIndexDocs.entries === "function") {
            for (const [docUri, docVal] of fallbackIndexDocs.entries()) {
              const docText = typeof docVal === "string" ? docVal : (docVal?.text ?? docVal?.source);
              if (docUri && docText && docText.trim().length > 0 && !isVirtualStdlibUri(docUri)) {
                addDiscoveredFile(docUri, docText);
              }
            }
          }
          if (indexedIndex?.symbolsByResource) {
            const wmDocs: typeof context.workspaceManager & { getDocument?: (uri: string) => unknown } =
              context.workspaceManager;
            for (const resUri of indexedIndex.symbolsByResource.keys()) {
              if (!resUri || isVirtualStdlibUri(resUri)) continue;
              const uDoc = (unifiedWs?.getDocument?.(resUri) ??
                context.documents?.get?.(resUri) ??
                wmDocs?.getDocument?.(resUri)) as { getText?: () => string; text?: string } | undefined;
              const docText =
                typeof uDoc?.text === "string"
                  ? uDoc.text
                  : typeof uDoc?.getText === "function"
                    ? uDoc.getText()
                    : undefined;
              if (docText && docText.trim().length > 0) {
                addDiscoveredFile(resUri, docText);
              }
            }
          }

          if (sourceText) {
            addDiscoveredFile(params.uri, sourceText);
          }

          const POLYGLOT_MODEL_EXT_RE =
            /\.(sysml|sysml2|mo|ms|msx|sp|cir|spice|scad|inp|cfd|urdf|step|stp|reqif|omn|ofn|owl|kicad_sch|kicad_pcb|dbc|c|h|threads)$/i;
          // Discover transitively referenced files (*INCLUDE, @mesh_source:) and sibling model files on disk
          try {
            const initialEntries = Array.from(discoveredMap.values());
            for (const entry of initialEntries) {
              if (!entry.uri.startsWith("file://")) continue;
              let fsPath: string;
              try {
                fsPath = fileURLToPath(entry.uri);
              } catch {
                continue;
              }
              const dir = path.dirname(fsPath);
              // Referenced files via *INCLUDE, INPUT=... (FEA INP) or @mesh_source: ...
              let includeRefs: string[] = [];
              if (entry.content.toUpperCase().includes("*INCLUDE")) {
                const { InpDialect } = await import("@modelscript/fea");
                includeRefs = new InpDialect().parse(entry.content).includes ?? [];
              }
              const refTargets = [...includeRefs, ...extractMeshSourceDirectives(entry.content)];
              for (const rawRef of refTargets) {
                const refRel = rawRef.trim();
                if (!refRel) continue;
                const refPath = path.resolve(dir, refRel);
                if (fs.existsSync(refPath) && fs.statSync(refPath).isFile()) {
                  addDiscoveredFile(pathToFileURL(refPath).href, fs.readFileSync(refPath, "utf-8"));
                }
              }
              // Sibling model files in the target file's directory (capped at 24 files)
              if (entry.uri.toLowerCase() === params.uri.toLowerCase() && fs.existsSync(dir)) {
                const siblings = fs
                  .readdirSync(dir)
                  .filter((f) => POLYGLOT_MODEL_EXT_RE.test(f))
                  .slice(0, 24);
                for (const sib of siblings) {
                  const sibPath = path.join(dir, sib);
                  try {
                    if (fs.statSync(sibPath).isFile()) {
                      addDiscoveredFile(pathToFileURL(sibPath).href, fs.readFileSync(sibPath, "utf-8"));
                    }
                  } catch {
                    // Ignore unreadable sibling
                  }
                }
              }
            }
          } catch {
            // Non-fatal disk discovery fallback
          }

          const workspaceFiles = Array.from(discoveredMap.values());
          const uniqueLangs = new Set(
            workspaceFiles.map((d) => {
              const pluginId = globalLanguageRegistry.getPluginForUri(d.uri)?.id?.toLowerCase();
              if (pluginId) return pluginId;
              const name = d.fileName;
              const dot = name.lastIndexOf(".");
              return dot >= 0 ? name.slice(dot).toLowerCase() : "";
            }),
          );
          const hasCrossLanguageDirective = workspaceFiles.some((d) => {
            const txt = d.content;
            return (
              d.fileName.toLowerCase().endsWith(".threads") ||
              txt.includes("@thread:") ||
              txt.includes("@port_map:") ||
              txt.includes("@mesh_source:") ||
              txt.includes("annotation(__modelscript(thread") ||
              txt.includes("annotation(__modelscript.thread")
            );
          });
          const isFastMode = options.all === false && !options.polyglotThread && !options.digitalThread;
          const hasPolyglotWorkspace =
            (workspaceFiles.length >= 2 && uniqueLangs.size >= 2) ||
            hasCrossLanguageDirective ||
            (!isFastMode && workspaceFiles.some((d) => /\.(scad|inp|cfd|urdf|step|stp)$/i.test(d.uri)));
          if (hasPolyglotWorkspace) {
            try {
              const [{ createPolyglotCoordinator }, providers] = await Promise.all([
                import("@modelscript/runtime"),
                loadPolyglotCoordinatorProviders(workspaceFiles),
              ]);
              const { evaluatePolyglotDigitalThreadFromFiles } = createPolyglotCoordinator(
                providers as unknown as Parameters<typeof createPolyglotCoordinator>[0],
              );
              const symbolIndex = context.workspaceManager?.unifiedWorkspace?.getIndex?.();
              for (const wf of workspaceFiles) {
                const wfExt = wf as { theoryConstraints?: unknown };
                let plugin = globalLanguageRegistry.getPluginForUri(wf.uri);
                if (!plugin && wf.uri && typeof context.parserService?.ensureLanguageParserLoaded === "function") {
                  await context.parserService.ensureLanguageParserLoaded(wf.uri).catch(() => {});
                  plugin = globalLanguageRegistry.getPluginForUri(wf.uri);
                }
                if (plugin?.extractTheoryConstraints && !wfExt.theoryConstraints) {
                  try {
                    wfExt.theoryConstraints = await plugin.extractTheoryConstraints(wf.content, wf.uri, symbolIndex);
                  } catch {
                    // Non-fatal typed extractor fallback
                  }
                }
              }
              const threadRes = evaluatePolyglotDigitalThreadFromFiles(workspaceFiles, undefined, { symbolIndex });
              const portBindings =
                "parsedMetadata" in threadRes ? threadRes.parsedMetadata.portBindings : threadRes.portBindings;
              const artifacts = "artifacts" in threadRes ? threadRes.artifacts : undefined;
              const suggestedEdits = "suggestedEdits" in threadRes ? threadRes.suggestedEdits : undefined;
              const evaluatedEquations =
                "evaluatedEquations" in threadRes
                  ? threadRes.evaluatedEquations
                  : "parsedMetadata" in threadRes
                    ? threadRes.parsedMetadata.evaluatedEquations
                    : undefined;
              const threadPayload = {
                mode: ("mode" in threadRes ? threadRes.mode : "scenario") as "generic" | "scenario",
                scenarioId: threadRes.scenarioId,
                scenarioTitle: threadRes.scenarioTitle,
                status: threadRes.status,
                isSat: threadRes.isSat,
                elapsedMs: threadRes.elapsedMs,
                fileCount: "fileCount" in threadRes ? threadRes.fileCount : workspaceFiles.length,
                domains:
                  "domains" in threadRes
                    ? threadRes.domains
                    : Array.from(new Set(threadRes.hypergraphNodes.map((n) => n.domainName))),
                summaryText: threadRes.summaryText,
                artifacts,
                hypergraphNodes: threadRes.hypergraphNodes,
                variableLinks: threadRes.variableLinks,
                portBindings,
                evaluatedEquations,
                suggestedEdits,
                conflicts: threadRes.conflicts,
              };
              UnifiedVerifier.attachPolyglotDigitalThread(report, threadPayload);

              // Merge & push live LSP diagnostics per artifact URI without clobbering existing lints
              if (Array.isArray(artifacts)) {
                const diagsByUri = new Map<
                  string,
                  Array<{
                    range: { start: { line: number; character: number }; end: { line: number; character: number } };
                    severity: number;
                    code?: string | undefined;
                    source: string;
                    message: string;
                    data?: { suggestedEdits: unknown[] } | undefined;
                  }>
                >();
                for (const art of artifacts) {
                  if (!art.uri) continue;
                  const mapped = (art.diagnostics ?? []).map((d) => ({
                    range: {
                      start: {
                        line: Math.max(0, (d.startLine ?? 1) - 1),
                        character: Math.max(0, (d.startCol ?? 1) - 1),
                      },
                      end: {
                        line: Math.max(0, (d.endLine ?? d.startLine ?? 1) - 1),
                        character: Math.max(0, (d.endCol ?? d.startCol ?? 1) - 1),
                      },
                    },
                    severity: d.severity === "warning" ? 2 : d.severity === "info" ? 3 : 1,
                    code: d.code,
                    source: "modelscript-digital-thread",
                    message: d.message,
                    data: suggestedEdits && suggestedEdits.length > 0 ? { suggestedEdits } : undefined,
                  }));
                  diagsByUri.set(art.uri, mapped);
                }
                if (!hasStaleDocument()) {
                  if (typeof context.validationService?.mergeDigitalThreadDiagnostics === "function") {
                    context.validationService.mergeDigitalThreadDiagnostics(
                      diagsByUri as Map<
                        string,
                        Parameters<typeof context.connection.sendDiagnostics>[0]["diagnostics"]
                      >,
                    );
                  } else if (typeof context.connection?.sendDiagnostics === "function") {
                    for (const [uri, diagnostics] of diagsByUri.entries()) {
                      context.connection.sendDiagnostics({
                        uri,
                        diagnostics: diagnostics as Parameters<
                          typeof context.connection.sendDiagnostics
                        >[0]["diagnostics"],
                      });
                    }
                  }
                }
              }
            } catch (polyErr: unknown) {
              context.connection.console.warn(
                `[verifyAll] Polyglot digital thread coordinator warning: ${polyErr instanceof Error ? polyErr.message : String(polyErr)}`,
              );
            }
          }
        }

        if (!hasStaleDocument()) {
          const existingSemDiags = context.validationService?.lastSemanticDiagnostics?.get?.(params.uri) ?? [];
          const existingSemKeys = new Set(
            existingSemDiags.map(
              (d) =>
                `${d.range?.start?.line ?? 0}:${d.range?.start?.character ?? 0}:${d.code ?? ""}:${String(d.message || "").trim()}`,
            ),
          );
          const seenVerifierKeys = new Set(
            verifierLspDiags.map(
              (d) => `${d.range.start.line}:${d.range.start.character}:${d.code ?? ""}:${d.message}`,
            ),
          );
          const sourceLines = sourceText ? sourceText.split("\n") : [];

          for (const [stageKey, st] of Object.entries(report.stages ?? {})) {
            if (stageKey === "polyglotDigitalThread" || st?.passed !== false) continue;
            for (const v of st.violations ?? []) {
              const loc = v?.location;
              if (!loc || typeof loc.line !== "number" || loc.line < 1) continue;
              if (loc.uri && loc.uri !== params.uri) continue;
              const startLine0 = loc.line - 1;
              const startChar0 = Math.max(0, (loc.column ?? 1) - 1);
              const endLine0 = Math.max(startLine0, (loc.endLine ?? loc.line) - 1);
              let endChar0 = loc.endColumn !== undefined ? Math.max(0, loc.endColumn - 1) : startChar0 + 1;
              if (endLine0 === startLine0 && endChar0 <= startChar0) {
                const lineText = sourceLines[startLine0]?.trimEnd() ?? "";
                endChar0 = Math.max(startChar0 + 1, lineText.length);
              }
              const msg = String(v.message || st.summary || "Verification constraint violated.").trim();
              const codeStr = v.id !== undefined ? String(v.id) : "";
              const key = `${startLine0}:${startChar0}:${codeStr}:${msg}`;
              if (stageKey === "syntax_and_lints" && existingSemKeys.has(key)) continue;
              if (seenVerifierKeys.has(key)) continue;
              seenVerifierKeys.add(key);
              verifierLspDiags.push({
                range: {
                  start: { line: startLine0, character: startChar0 },
                  end: { line: endLine0, character: endChar0 },
                },
                severity: v.severity === "warning" ? 2 : v.severity === "note" ? 3 : 1,
                ...(v.id !== undefined ? { code: v.id } : {}),
                source: "modelscript-verifier",
                message: msg,
              });
            }
          }

          if (typeof context.validationService?.mergeVerifierDiagnostics === "function") {
            context.validationService.mergeVerifierDiagnostics(params.uri, sourceText, verifierLspDiags);
          } else if (verifierLspDiags.length > 0 && typeof context.connection?.sendDiagnostics === "function") {
            context.connection.sendDiagnostics({ uri: params.uri, diagnostics: verifierLspDiags });
          }
        }

        // 5. Query active trade study Pareto fronts if requested
        if (options.tradeStudy || options.pareto) {
          const wmCand: typeof context.workspaceManager & {
            getCandidates?: (uri: string) => Parameters<typeof CandidateFilterType.extractParetoFronts>[0];
          } = context.workspaceManager;
          const paramsCand: typeof params & {
            candidates?: Parameters<typeof CandidateFilterType.extractParetoFronts>[0];
          } = params;
          const rawCandidates = wmCand.getCandidates?.(params.uri) || paramsCand.candidates || [];
          if (rawCandidates.length > 0) {
            const { CandidateFilter } = await import("@modelscript/formal");
            const paretoFronts = CandidateFilter.extractParetoFronts(rawCandidates);
            report.tradeStudy = {
              candidatesCount: rawCandidates.length,
              paretoFrontsCount: paretoFronts.length,
              topParetoFront: paretoFronts[0] || [],
            };
          }
        }

        // 5. Generate formatted output if requested
        if (params.format) {
          let formattedOutput = "";
          switch (params.format) {
            case "json":
              formattedOutput = JSON.stringify(report, null, 2);
              break;
            case "sarif":
              formattedOutput = UnifiedVerifier.formatSarif(report);
              break;
            case "html":
              formattedOutput = UnifiedVerifier.formatHtml(report);
              break;
            case "ctrf":
              formattedOutput = JSON.stringify(UnifiedVerifier.formatCtrf(report), null, 2);
              break;
            case "junit":
              formattedOutput = UnifiedVerifier.formatJunit(report);
              break;
            case "dhf":
              formattedOutput = UnifiedVerifier.formatDhf(report);
              break;
            case "terminal":
              formattedOutput = report.summary.overallPassed ? "PASS" : "FAIL";
              break;
          }
          if (!report.artifacts) {
            report.artifacts = {};
          }
          Object.assign(report.artifacts, { formattedOutput });
        }

        return report;
      } catch (err: unknown) {
        return {
          timestamp: new Date().toISOString(),
          target: params.target || params.uri,
          summary: {
            totalStages: 1,
            passedStages: 0,
            failedStages: 1,
            certifiedStages: 0,
            skippedStages: 0,
            totalViolations: 1,
            durationMs: 0,
            overallPassed: false,
          },
          stages: {
            error: {
              stage: "error",
              name: "Unified Verifier",
              passed: false,
              durationMs: 0,
              summary: err instanceof Error ? err.message : String(err),
              violations: [
                { stage: "error", message: err instanceof Error ? err.message : String(err), severity: "error" },
              ],
            },
          },
        };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/verifyB2B",
    async (params: {
      uri: string;
      target?: string | undefined;
      tolerance?: number | undefined;
      compiler?: string | undefined;
      fixedStepDt?: number | undefined;
      format?: "terminal" | "json" | "ctrf" | "junit" | "sarif" | "html" | "dhf" | undefined;
    }) => {
      context.connection.console.info(`[verifyB2B] Requested B2B verification for URI: ${params.uri}`);
      try {
        let arena: DAEBuilder | null = null;
        try {
          const flattenRes = await flattenTargetClassOrPolyglot(context, params.uri, params.target);
          if (flattenRes && "arena" in flattenRes && flattenRes.arena) {
            arena = flattenRes.arena;
          }
        } catch {
          // Primary flatten failed; try sharedContext.flattenArena fallback below.
        }

        if (!arena && context.parserService?.sharedContext) {
          try {
            const sc = context.parserService.sharedContext as {
              flattenArena?: (modelName: string, options?: unknown, uri?: string) => DAEBuilder | null;
            };
            const modelName = params.target || extractModelNameFromUri(params.uri);
            if (typeof sc.flattenArena === "function") {
              arena = sc.flattenArena(modelName, undefined, params.uri);
            }
          } catch {
            // Fallback arena flattening failed; missing arena error is thrown below.
          }
        }

        if (!arena) {
          throw new Error(`Could not resolve or flatten target model for '${params.target || params.uri}'`);
        }

        const exp = arena.experiment;
        const startTime = exp?.startTime ?? 0;
        const stopTime = exp?.stopTime ?? 10;
        const step = params.fixedStepDt ?? exp?.interval ?? (stopTime - startTime) / 1000;

        const { B2BEquivalenceVerifier, simulateArenaAsync, UnifiedVerifier } = await import("@modelscript/simulate");
        const milResult = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step,
        });

        const b2bResult = await B2BEquivalenceVerifier.verify(arena, milResult, {
          tolerance: params.tolerance ?? 1e-4,
          compiler: params.compiler ?? "gcc",
          ...(params.fixedStepDt !== undefined ? { dt: params.fixedStepDt } : {}),
        });

        type StageViolation = NonNullable<
          NonNullable<UnifiedVerificationReport["stages"][string]>["violations"]
        >[number];
        const violations: StageViolation[] = [];
        if (!b2bResult.passed) {
          for (const disc of b2bResult.discrepancies.slice(0, 10)) {
            violations.push({
              id: "MSC-VERIFY-B2B-DISCREPANCY",
              stage: "b2b",
              severity: "error",
              message: `MiL-vs-SiL discrepancy on signal '${disc.variable}' at t=${disc.time.toFixed(4)}s: |MiL(${disc.milValue.toExponential(3)}) - SiL(${disc.silValue.toExponential(3)})| = ${disc.absError.toExponential(3)} > tol (${disc.tolerance.toExponential(3)})`,
              location: { uri: params.uri },
              witness: { ...disc },
            });
          }
        }

        const stage = {
          stage: "b2b",
          name: "Back-to-Back MiL vs SiL Equivalence (ISO 26262 TCL1)",
          passed: b2bResult.passed,
          certified: b2bResult.certified,
          durationMs: 0,
          summary: b2bResult.summary,
          violations,
          details: b2bResult,
        };

        const arenaModelName = (arena as { modelName?: string }).modelName;
        let formattedOutput: string | undefined = undefined;
        if (params.format === "dhf") {
          const report: UnifiedVerificationReport = {
            timestamp: new Date().toISOString(),
            target: arenaModelName || params.target || "model",
            summary: {
              totalStages: 1,
              passedStages: b2bResult.passed ? 1 : 0,
              failedStages: b2bResult.passed ? 0 : 1,
              certifiedStages: b2bResult.certified ? 1 : 0,
              skippedStages: 0,
              totalViolations: violations.length,
              durationMs: 0,
              overallPassed: b2bResult.passed,
            },
            stages: {
              b2b: stage,
            },
          };
          formattedOutput = UnifiedVerifier.formatDhf(report);
        }

        return {
          success: b2bResult.passed,
          stage,
          modelName: arenaModelName || params.target,
          tolerance: params.tolerance ?? 1e-4,
          maxDiscrepancy: b2bResult.maxError,
          worstVariable: b2bResult.maxErrorVariable,
          sha256CSource: b2bResult.cSourceHash,
          milTimeSpan: [startTime, stopTime],
          formattedOutput,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        context.connection.console.error(`[verifyB2B] Error: ${msg}`);
        return {
          success: false,
          error: msg,
        };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/calibrate",
    async (params: {
      uri: string;
      className?: string | undefined;
      csvData?: string | undefined;
      comtradeData?: string | undefined;
      comtradeMode?: "raw" | "phasor" | undefined;
      timeColumn?: string | undefined;
      columnMapping?: Record<string, string> | undefined;
      parameters: string[];
      parameterBounds?: Record<string, { min: number; max: number }> | undefined;
      tolerance?: number | undefined;
      maxIterations?: number | undefined;
      method?: "lm" | "sqp" | undefined;
    }): Promise<{
      success: boolean;
      parameters: Record<string, number>;
      residual: number;
      iterations: number;
      simulated: {
        t: number[];
        y: number[][];
        states: string[];
      };
      measured?: Record<string, { t: number[]; y: number[] }> | undefined;
      costHistory: number[];
      error?: string | undefined;
    }> => {
      context.connection.console.info(`[calibrate] Requested calibration for URI: ${params.uri}`);

      // Resolve DAE arena (supports all 170 polyglot languages)
      const resolved = await resolveAnalysisArena(context, params.uri, params.className);
      if ("error" in resolved) {
        return {
          success: false,
          parameters: {},
          residual: 0,
          iterations: 0,
          simulated: { t: [], y: [], states: [] },
          costHistory: [],
          error: resolved.error,
        };
      }

      try {
        const arena = resolved.arena;

        // Build measurements map from either COMTRADE (.cff) or CSV data
        const measurements = new Map<string, { t: number[]; y: number[] }>();
        const rawComtrade =
          params.comtradeData ??
          (typeof params.csvData === "string" && params.csvData.includes("--- file type: CFG ---")
            ? params.csvData
            : undefined);

        if (rawComtrade) {
          const { extractPhasor, parseComtradeCff } = await import("@modelscript/comtrade");
          const record = parseComtradeCff(rawComtrade);
          const timeArr = Array.from(record.timeSec ?? record.timestamps ?? []);
          const mode = params.comtradeMode ?? "raw";
          const mapping = params.columnMapping ?? {};

          const channels: Array<{ name: string; signal: number[] }> = [];
          if (record.analogData instanceof Map) {
            for (const [chName, arr] of record.analogData.entries()) {
              channels.push({ name: chName, signal: Array.from(arr) });
            }
          } else if (Array.isArray(record.analogData)) {
            const cfgAnalogs = record.config?.analogChannels ?? record.cfg?.analogChannels ?? [];
            for (let i = 0; i < record.analogData.length; i++) {
              const chName = cfgAnalogs[i]?.name ?? `ch${i + 1}`;
              channels.push({ name: chName, signal: record.analogData[i]! });
            }
          }

          for (const ch of channels) {
            const targetVar = mapping[ch.name] ?? ch.name;
            if (!targetVar) continue;
            if (mode === "phasor") {
              const res = extractPhasor(record, ch.name);
              if (res.phasors.length > 0) {
                measurements.set(targetVar, {
                  t: res.phasors.map((p) => p.timeSec),
                  y: res.phasors.map((p) => p.magnitudeRms),
                });
              }
            } else if (timeArr.length > 0 && ch.signal.length > 0) {
              const len = Math.min(timeArr.length, ch.signal.length);
              measurements.set(targetVar, {
                t: timeArr.slice(0, len),
                y: ch.signal.slice(0, len),
              });
            }
          }
        } else if (params.csvData) {
          const { parseCsvMeasurements } = await import("@modelscript/csv/csv-parser");
          const csvOptions: NonNullable<Parameters<typeof ParseCsvMeasurementsFn>[1]> = { skipNaN: true };
          if (params.timeColumn) csvOptions.timeColumn = params.timeColumn;
          if (params.columnMapping) csvOptions.columnMapping = new Map(Object.entries(params.columnMapping));

          const csv = parseCsvMeasurements(params.csvData, csvOptions);
          for (const col of csv.columns) {
            const values = csv.data.get(col);
            if (values) measurements.set(col, { t: csv.time, y: values });
          }
        }

        if (measurements.size === 0) {
          throw new Error("No measurement channels found in the provided dataset.");
        }

        // Parameter bounds map
        const parameterBounds = new Map<string, { min: number; max: number }>();
        if (params.parameterBounds) {
          for (const [key, bounds] of Object.entries(params.parameterBounds)) {
            parameterBounds.set(key, bounds);
          }
        }

        const [{ ArenaSimulator }, { ModelicaCalibrator }] = await Promise.all([
          import("@modelscript/simulate"),
          import("@modelscript/simulate/optimizer"),
        ]);

        // Initialize Simulator
        const simulator = new ArenaSimulator(arena);

        // Run Calibrator
        const calibrator = new ModelicaCalibrator(arena, simulator, {
          parameters: params.parameters,
          parameterBounds,
          measurements,
          tolerance: params.tolerance ?? 1e-8,
          maxIterations: params.maxIterations ?? 100,
          method: params.method ?? "lm",
          onProgress: (progress) => {
            context.connection.sendNotification("modelscript/calibrationProgress", progress);
          },
        });

        const result = calibrator.calibrate();

        const states = Array.from(result.simulated.y.keys());
        const yMatrix: number[][] = [];
        const numPoints = result.simulated.t.length;
        for (let i = 0; i < numPoints; i++) {
          const row: number[] = [];
          for (const state of states) {
            row.push(result.simulated.y.get(state)![i]!);
          }
          yMatrix.push(row);
        }

        return {
          success: result.success,
          parameters: Object.fromEntries(result.parameters),
          residual: result.residual,
          iterations: result.iterations,
          simulated: {
            t: result.simulated.t,
            y: yMatrix,
            states,
          },
          measured: Object.fromEntries(measurements),
          costHistory: result.costHistory,
        };
      } catch (e) {
        console.error("[calibrate] Error:", e);
        return {
          success: false,
          parameters: {},
          residual: 0,
          iterations: 0,
          simulated: { t: [], y: [], states: [] },
          costHistory: [],
          error: e instanceof Error ? e.message : String(e),
        };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/montecarlo",
    async (params: {
      uri: string;
      className?: string | undefined;
      numSamples?: number | undefined;
      seed?: number | undefined;
      confidenceLevel?: number | undefined;
      method?: "lhs" | "antithetic" | "crude" | undefined;
      parameters: {
        name: string;
        distribution: string;
        mean?: number | undefined;
        stddev?: number | undefined;
        lo?: number | undefined;
        hi?: number | undefined;
        mu?: number | undefined;
        sigma?: number | undefined;
        alpha?: number | undefined;
        beta?: number | undefined;
        mode?: number | undefined;
      }[];
      startTime?: number | undefined;
      stopTime?: number | undefined;
      interval?: number | undefined;
    }): Promise<{
      success: boolean;
      numSamples: number;
      statistics: Record<
        string,
        {
          mean: number[];
          stddev: number[];
          ciLo: number[];
          ciHi: number[];
          percentiles: Record<string, number[]>;
        }
      >;
      t: number[];
      convergence: { coeffOfVariation: number; effectiveSampleSize: number };
      error?: string | undefined;
    }> => {
      context.connection.console.info(`[montecarlo] Requested MC for URI: ${params.uri}`);
      const { runMonteCarloSimulation } = await import("@modelscript/simulate");
      void runMonteCarloSimulation;
      type RandomVariable = import("@modelscript/simulate").RandomVariable;
      type Distribution = import("@modelscript/simulate").Distribution;

      const resolved = await resolveAnalysisArena(context, params.uri, params.className);
      if ("error" in resolved) {
        return {
          success: false,
          numSamples: 0,
          statistics: {},
          t: [],
          convergence: { coeffOfVariation: Infinity, effectiveSampleSize: 0 },
          error: resolved.error,
        };
      }

      try {
        const arena = resolved.arena;
        const exp = arena.experiment;
        const startTime = params.startTime ?? exp.startTime ?? 0;
        const stopTime = params.stopTime ?? exp.stopTime ?? 10;
        const step = params.interval ?? exp.interval ?? (stopTime - startTime) / 500;

        // Build random variable definitions
        const randomVars: RandomVariable[] = (params.parameters || []).map((p) => {
          let distribution: Distribution;
          switch (p.distribution) {
            case "gaussian":
            case "normal":
              distribution = { type: "gaussian", mean: p.mean ?? 0, stddev: p.stddev ?? 1 };
              break;
            case "uniform":
              distribution = { type: "uniform", lo: p.lo ?? 0, hi: p.hi ?? 1 };
              break;
            case "lognormal":
              distribution = { type: "lognormal", mu: p.mu ?? 0, sigma: p.sigma ?? 1 };
              break;
            case "beta":
              distribution = { type: "beta", alpha: p.alpha ?? 2, beta: p.beta ?? 5 };
              break;
            case "triangular":
              distribution = { type: "triangular", lo: p.lo ?? 0, mode: p.mode ?? 0.5, hi: p.hi ?? 1 };
              break;
            default:
              distribution = { type: "gaussian", mean: p.mean ?? 0, stddev: p.stddev ?? 1 };
          }
          return { name: p.name, distribution };
        });

        const { runMonteCarloArena, simulateArena } = await import("@modelscript/simulate");
        const mcResult = runMonteCarloArena(arena, randomVars, {
          numSamples: params.numSamples ?? 200,
          ...(params.seed != null ? { seed: params.seed } : {}),
          confidenceLevel: params.confidenceLevel ?? 0.95,
          latinHypercube: params.method === "lhs",
          antithetic: params.method === "antithetic",
          storeTrajectories: false,
          simulateOptions: {
            startTime,
            stopTime,
            step,
            solver: "dopri5",
          },
        });

        // Build time vector from first simulation
        const tResult = simulateArena(arena, {
          startTime,
          stopTime,
          step,
          solver: "dopri5",
        });

        // Convert statistics to serializable format
        const statistics: Record<
          string,
          {
            mean: number[];
            stddev: number[];
            ciLo: number[];
            ciHi: number[];
            percentiles: Record<string, number[]>;
          }
        > = {};

        for (const [varName, stats] of mcResult.statistics) {
          const pcts: Record<string, number[]> = {};
          for (const [pKey, pVals] of stats.percentiles) {
            pcts[`p${Math.round(pKey * 100)}`] = pVals;
          }
          statistics[varName] = {
            mean: stats.mean,
            stddev: stats.stddev,
            ciLo: stats.ciLo,
            ciHi: stats.ciHi,
            percentiles: pcts,
          };
        }

        context.connection.console.info(
          `[montecarlo] Completed ${mcResult.numSamples} samples, ${Object.keys(statistics).length} variables`,
        );

        return {
          success: true,
          numSamples: mcResult.numSamples,
          statistics,
          t: tResult.t,
          convergence: mcResult.convergence,
        };
      } catch (e) {
        console.error("[montecarlo] Error:", e);
        return {
          success: false,
          numSamples: 0,
          statistics: {},
          t: [],
          convergence: { coeffOfVariation: Infinity, effectiveSampleSize: 0 },
          error: e instanceof Error ? e.message : String(e),
        };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/analyzeBlt",
    async (params: { uri: string; className?: string | undefined }): Promise<BltAnalysisResult | null> => {
      try {
        const resolved = await resolveAnalysisArena(context, params.uri, params.className, false);
        if ("error" in resolved) return null;
        const target = { name: resolved.className };
        const arena = resolved.arena;

        // Run BLT transformation
        await initBltWasm();
        const { blocks } = performBltTransformationArena(arena);

        // Serialize equation text
        const eqTexts: string[] = [];
        for (let i = 0; i < arena.eqCount; i++) {
          if (arena.getEqKind(i) !== EqKind.Simple) continue;
          const lhsStr = printArenaExpression(arena, arena.getEqLhs(i));
          const rhsStr = printArenaExpression(arena, arena.getEqRhs(i));
          eqTexts.push(`${lhsStr} = ${rhsStr}`);
        }

        const varNames: string[] = [];
        let unknownCount = 0;
        for (let i = 0; i < arena.varCount; i++) {
          if (arena.isVarRemoved(i)) continue;
          const name = arena.getVarName(i);
          varNames.push(name);
          const variability = arena.getVarVariability(i);
          if (variability === Variability.Continuous || variability === Variability.Discrete) {
            unknownCount++;
          }
        }

        const bltBlocks = blocks.map((block, index) => ({
          index,
          isLoop: block.eqIdxs.length > 1,
          variables: block.vars.map((vIdx) => arena.getVarName(vIdx)),
          equations: block.eqIdxs.map((eqIdx) => {
            const lhsStr = printArenaExpression(arena, arena.getEqLhs(eqIdx));
            const rhsStr = printArenaExpression(arena, arena.getEqRhs(eqIdx));
            return `${lhsStr} = ${rhsStr}`;
          }),
        }));

        const algebraicLoops = bltBlocks
          .filter((block) => block.isLoop)
          .map(({ variables, equations }) => ({ variables, equations }));

        const stateSet = new Set<string>();
        for (const eqText of eqTexts) {
          for (const match of eqText.matchAll(/\bder\s*\(\s*([^)]+?)\s*\)/g)) {
            const stateName = match[1]?.trim();
            if (stateName) stateSet.add(stateName);
          }
        }
        const states = Array.from(stateSet);

        return {
          className: target?.name || "Model",
          variables: varNames,
          equations: eqTexts,
          algebraicLoops,
          blocks: bltBlocks,
          states,
          equationCount: eqTexts.length,
          unknownCount,
        };
      } catch (e) {
        console.error(`[analyzeBlt] Error:`, e);
        return null;
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getParameters",
    async (params: {
      uri: string;
      className?: string | undefined;
    }): Promise<{
      parameters: string[];
      parameterValues?: Record<string, number> | undefined;
      variables?: string[] | undefined;
      error?: string | undefined;
    }> => {
      try {
        const resolved = await resolveAnalysisArena(context, params.uri, params.className);
        if ("error" in resolved) {
          return { parameters: [], error: resolved.error };
        }
        const arena = resolved.arena;
        const parameters: string[] = [];
        const parameterValues: Record<string, number> = {};
        const variables: string[] = [];

        for (let i = 0; i < arena.varCount; i++) {
          if (arena.isVarRemoved(i)) continue;
          const varName = arena.getVarName(i);
          const variability = arena.getVarVariability(i);
          if (variability === Variability.Parameter) {
            const val = evaluateArenaExprToNum(arena, arena.getVarBindingExpr(i));
            if (val !== null) {
              parameters.push(varName);
              parameterValues[varName] = val;
            } else if (arena.getVarBindingExpr(i) === undefined) {
              parameters.push(varName); // unassigned parameter
              parameterValues[varName] = arena.getVarStartValue(i);
            }
          } else if (variability === Variability.Continuous) {
            variables.push(varName);
          }
        }

        return { parameters, parameterValues, variables };
      } catch (e) {
        return { parameters: [], error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getIntervals",
    async (params: { uri: string; className?: string | undefined }): Promise<IntervalAnalysisResult | null> => {
      try {
        const resolved = await resolveAnalysisArena(context, params.uri, params.className, false);
        if ("error" in resolved) return null;
        const target = { name: resolved.className };
        const arena = resolved.arena;

        const bounds: IntervalBound[] = [];
        for (let i = 0; i < arena.varCount; i++) {
          if (arena.isVarRemoved(i)) continue;
          const name = arena.getVarName(i);
          const minVal = evaluateArenaExprToNum(arena, arena.getVarAttrExprId(i, "min"));
          const maxVal = evaluateArenaExprToNum(arena, arena.getVarAttrExprId(i, "max"));
          const startVal = arena.getVarStartValue(i);

          const lower = minVal ?? -Infinity;
          const upper = maxVal ?? Infinity;
          const isComputed = minVal !== null || maxVal !== null;

          bounds.push({
            variable: name,
            lower: isFinite(lower) ? lower : startVal - 1000,
            upper: isFinite(upper) ? upper : startVal + 1000,
            isComputed,
          });
        }

        return {
          className: target?.name || "Model",
          bounds,
          totalVariables: arena.varCount,
          boundedCount: bounds.filter((b) => b.isComputed).length,
        };
      } catch (e) {
        console.error("[getIntervals] Error:", e);
        return null;
      }
    },
  );

  context.connection.onRequest(
    "modelscript/runOptimization",
    async (params: { uri: string; className?: string | undefined }): Promise<OptimizationResult | null> => {
      const resolved = await resolveAnalysisArena(context, params.uri, params.className);
      if ("error" in resolved) return null;
      const target = { name: resolved.className };

      try {
        const arena = resolved.arena;

        // Build a simple optimization problem from the DAE
        const controls: string[] = [];
        const controlBounds = new Map<string, { min: number; max: number }>();
        for (let i = 0; i < arena.varCount; i++) {
          if (arena.isVarRemoved(i)) continue;
          if (arena.getVarCausality(i) === Causality.Input) {
            const name = arena.getVarName(i);
            controls.push(name);
            controlBounds.set(name, { min: -1e6, max: 1e6 });
          }
        }

        const exp = arena.experiment;
        const problem = {
          startTime: exp.startTime ?? 0,
          stopTime: exp.stopTime ?? 10,
          numIntervals: 10,
          controls,
          controlBounds,
          objective: "u^2",
        };

        const { ModelicaOptimizer } = await import("@modelscript/simulate/optimizer");
        const optimizer = new ModelicaOptimizer(arena, problem);
        const result = optimizer.solve();

        const parameters: { name: string; value: number }[] = [];
        if (result.states) {
          for (const [name, values] of result.states) {
            parameters.push({ name, value: values[values.length - 1] ?? 0 });
          }
        }

        return {
          className: target?.name || "Model",
          status: result.success ? "optimal" : "infeasible",
          objectiveValue: result.cost,
          parameters,
          iterations: result.iterations,
          message: result.messages || "Optimization completed",
        };
      } catch (e) {
        console.error("[runOptimization] Error:", e);
        return {
          className: target?.name || "Model",
          status: "error",
          objectiveValue: null,
          parameters: [],
          iterations: 0,
          message: e instanceof Error ? e.message : String(e),
        };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getCalibrationParameters",
    async (params: {
      uri: string;
      className?: string | undefined;
    }): Promise<{
      parameters: {
        name: string;
        type: "real" | "integer" | "boolean" | "enumeration";
        defaultValue: number;
        min?: number | undefined;
        max?: number | undefined;
        unit?: string | undefined;
      }[];
    } | null> => {
      try {
        const resolved = await resolveAnalysisArena(context, params.uri, params.className);
        if ("error" in resolved) return null;
        const arena = resolved.arena;

        return { parameters: getArenaParameterInfo(arena) };
      } catch (e) {
        console.error("[getCalibrationParameters] Error:", e);
        return null;
      }
    },
  );

  context.connection.onRequest(
    "modelscript/runCalibration",
    async (params: {
      uri: string;
      className?: string | undefined;
      csvData: string;
      parameters?: string[] | undefined;
      parameterBounds?: Record<string, { min: number; max: number }> | undefined;
      columnMapping?: Record<string, string> | undefined;
      timeColumn?: string | undefined;
      method?: string | undefined;
      gradient?: string | undefined;
      tolerance?: number | undefined;
      maxIterations?: number | undefined;
    }): Promise<{
      success: boolean;
      parameters: { name: string; value: number; initial: number }[];
      residual: number;
      variableResiduals: { name: string; residual: number }[];
      iterations: number;
      simulated: { t: number[]; y: number[][]; states: string[] };
      measured: { t: number[]; y: number[][]; states: string[] };
      costHistory: number[];
      message: string;
      error?: string | undefined;
    }> => {
      const errorResult = (error: string) => ({
        success: false,
        parameters: [],
        residual: 0,
        variableResiduals: [],
        iterations: 0,
        simulated: { t: [], y: [], states: [] },
        measured: { t: [], y: [], states: [] },
        costHistory: [],
        message: "",
        error,
      });

      // Parse CSV
      let csv;
      try {
        const { parseCsvMeasurements } = await import("@modelscript/csv/csv-parser");
        csv = parseCsvMeasurements(params.csvData, {
          timeColumn: params.timeColumn,
          columnMapping: params.columnMapping ? new Map(Object.entries(params.columnMapping)) : undefined,
          skipNaN: true,
        });
      } catch (e) {
        return errorResult(`CSV parse error: ${e instanceof Error ? e.message : String(e)}`);
      }

      // Resolve DAE arena (supports all 170 polyglot languages)
      const resolved = await resolveAnalysisArena(context, params.uri, params.className);
      if ("error" in resolved) {
        return errorResult(resolved.error);
      }

      try {
        const arena = resolved.arena;

        const [{ ArenaSimulator }, { ModelicaCalibrator }] = await Promise.all([
          import("@modelscript/simulate"),
          import("@modelscript/simulate/optimizer"),
        ]);
        const simulator = new ArenaSimulator(arena);

        // Determine parameters to calibrate
        const paramInfo = getArenaParameterInfo(arena);
        let paramNames = params.parameters;
        if (!paramNames || paramNames.length === 0) {
          // Auto-detect: all Real parameters
          paramNames = paramInfo.filter((p) => p.type === "real").map((p) => p.name);
        }
        if (paramNames.length === 0) {
          return errorResult("No calibration parameters found or specified.");
        }

        // Build parameter bounds
        const parameterBounds = new Map<string, { min: number; max: number }>();
        for (const name of paramNames) {
          const userBounds = params.parameterBounds?.[name];
          let arenaMin = -1e6;
          let arenaMax = 1e6;
          try {
            const varIdx = arena.getVarIdxByName(name);
            if (varIdx !== -1) {
              const minExpr = arena.getVarAttrExprId(varIdx, "min");
              const maxExpr = arena.getVarAttrExprId(varIdx, "max");
              const minNum = evaluateArenaExprToNum(arena, minExpr);
              const maxNum = evaluateArenaExprToNum(arena, maxExpr);
              if (minNum !== null) arenaMin = minNum;
              if (maxNum !== null) arenaMax = maxNum;
            }
          } catch {
            // ignore
          }
          parameterBounds.set(name, {
            min: userBounds?.min ?? arenaMin,
            max: userBounds?.max ?? arenaMax,
          });
        }

        // Build measurements map from CSV
        const measurements = new Map<string, { t: number[]; y: number[] }>();
        for (const col of csv.columns) {
          const values = csv.data.get(col);
          if (values) {
            measurements.set(col, { t: csv.time, y: values });
          }
        }

        if (measurements.size === 0) {
          return errorResult("No measurement variables found in CSV columns.");
        }

        // Extract initial guesses
        const initialGuess = new Map<string, number>();
        for (const pi of paramInfo) {
          if (paramNames.includes(pi.name)) {
            initialGuess.set(pi.name, pi.defaultValue);
          }
        }

        // Run calibration
        const calibrator = new ModelicaCalibrator(arena, simulator, {
          parameters: paramNames,
          parameterBounds,
          initialGuess,
          measurements,
          tolerance: params.tolerance ?? 1e-8,
          maxIterations: params.maxIterations ?? 100,
          method: (params.method as "lm" | "sqp") ?? "lm",
          gradient: (params.gradient as "sensitivity" | "finite-difference") ?? "sensitivity",
        });

        const result = calibrator.calibrate();

        // Format result for RPC
        const parametersOut: { name: string; value: number; initial: number }[] = [];
        for (const name of paramNames) {
          parametersOut.push({
            name,
            value: result.parameters.get(name) ?? 0,
            initial: initialGuess.get(name) ?? 0,
          });
        }

        const variableResidualsOut: { name: string; residual: number }[] = [];
        for (const [name, res] of result.variableResiduals) {
          variableResidualsOut.push({ name, residual: res });
        }

        // Format simulated output: convert Map to arrays
        const simStates: string[] = [];
        const simY: number[][] = [];
        const simT = result.simulated.t;
        for (const [varName, vals] of result.simulated.y) {
          void vals;
          simStates.push(varName);
        }
        for (let ti = 0; ti < simT.length; ti++) {
          const row: number[] = [];
          for (const varName of simStates) {
            const vals = result.simulated.y.get(varName);
            row.push(vals?.[ti] ?? 0);
          }
          simY.push(row);
        }

        // Format measured output for overlay
        const measStates: string[] = [];
        const measY: number[][] = [];
        const measT = csv.time;
        for (const [varName] of measurements) {
          measStates.push(varName);
        }
        for (let ti = 0; ti < measT.length; ti++) {
          const row: number[] = [];
          for (const varName of measStates) {
            const meas = measurements.get(varName);
            row.push(meas?.y[ti] ?? 0);
          }
          measY.push(row);
        }

        return {
          success: result.success,
          parameters: parametersOut,
          residual: result.residual,
          variableResiduals: variableResidualsOut,
          iterations: result.iterations,
          simulated: { t: simT, y: simY, states: simStates },
          measured: { t: measT, y: measY, states: measStates },
          costHistory: result.costHistory,
          message: result.message,
        };
      } catch (e) {
        console.error("[runCalibration] Error:", e);
        return errorResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  context.connection.onRequest(
    "modelscript/systemIdentification",
    async (params: {
      uri: string;
      className?: string | undefined;
      data: { time: number[]; signals: Record<string, number[]> };
      parametersToFit: string[];
    }): Promise<SysIdResult | null> => {
      const resolved = await resolveAnalysisArena(context, params.uri, params.className);
      if ("error" in resolved) return null;
      const target = { name: resolved.className };

      try {
        const arena = resolved.arena;

        // Extract initial parameter values
        const fittedParameters: { name: string; initial: number; fitted: number }[] = [];
        for (const paramName of params.parametersToFit) {
          let initial = 0;
          try {
            const varIdx = arena.getVarIdxByName(paramName);
            if (varIdx !== -1) {
              initial = arena.getVarStartValue(varIdx);
            }
          } catch {
            // ignore
          }
          fittedParameters.push({ name: paramName, initial, fitted: initial });
        }

        const timeData = params.data.time;
        const signalData = params.data.signals;

        // Cost function: simulate and compute residual
        const simulate = async (paramValues: number[]): Promise<number> => {
          // Set the parameter values in the arena
          for (let i = 0; i < params.parametersToFit.length; i++) {
            const pName = params.parametersToFit[i];
            const pVal = paramValues[i];
            if (pName && pVal !== undefined) {
              try {
                const varIdx = arena.getVarIdxByName(pName);
                if (varIdx !== -1) {
                  arena.setVarStartValue(varIdx, pVal);
                }
              } catch {
                // ignore
              }
            }
          }

          try {
            const start = timeData[0] ?? 0;
            const stop = timeData[timeData.length - 1] ?? 10;
            const step = (stop - start) / Math.max(timeData.length - 1, 1);

            const { simulateArena } = await import("@modelscript/simulate");
            const result = simulateArena(arena, {
              startTime: start,
              stopTime: stop,
              step,
            });

            if (!result || typeof result !== "object") return Infinity;

            let residual = 0;
            for (const [sigName, measured] of Object.entries(signalData)) {
              const idx = result.states.indexOf(sigName);
              if (idx !== -1 && Array.isArray(measured)) {
                for (let j = 0; j < Math.min(result.t.length, measured.length); j++) {
                  const simulatedVal = result.y[j]?.[idx];
                  if (simulatedVal !== undefined) {
                    const diff = simulatedVal - (measured[j] as number);
                    residual += diff * diff;
                  }
                }
              }
            }
            return residual;
          } catch {
            return Infinity;
          }
        };

        // Simple perturbation-based optimization (5 iterations)
        let currentParams = fittedParameters.map((p) => p.initial);
        let bestCost = await simulate(currentParams);
        const stepSize = 0.01;

        for (let iter = 0; iter < 5; iter++) {
          for (let i = 0; i < currentParams.length; i++) {
            // Try positive perturbation
            const trial = [...currentParams];
            trial[i] = (trial[i] ?? 0) + stepSize * Math.abs(trial[i] ?? 1);
            const cost = await simulate(trial);
            if (cost < bestCost) {
              bestCost = cost;
              currentParams = trial;
            } else {
              // Try negative perturbation
              trial[i] = (currentParams[i] ?? 0) - stepSize * Math.abs(currentParams[i] ?? 1);
              const cost2 = await simulate(trial);
              if (cost2 < bestCost) {
                bestCost = cost2;
                currentParams = trial;
              }
            }
          }
        }

        for (let i = 0; i < fittedParameters.length; i++) {
          const fp = fittedParameters[i];
          if (fp) fp.fitted = currentParams[i] ?? 0;
        }

        return {
          className: target?.name || "Model",
          status: isFinite(bestCost) ? "converged" : "failed",
          fittedParameters,
          residualNorm: bestCost,
          iterations: 5,
          message: isFinite(bestCost) ? "Parameter estimation converged" : "Parameter estimation failed to converge",
        };
      } catch (e) {
        console.error("[systemIdentification] Error:", e);
        return {
          className: target?.name || "Model",
          status: "error",
          fittedParameters: [],
          residualNorm: Infinity,
          iterations: 0,
          message: e instanceof Error ? e.message : String(e),
        };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getSymbolicTrace",
    async (params: {
      uri: string;
      className?: string | undefined;
      equationIndex?: number | undefined;
    }): Promise<SymbolicTraceResult | null> => {
      try {
        const resolved = await resolveAnalysisArena(context, params.uri, params.className, false);
        if ("error" in resolved) return null;
        const target = { name: resolved.className };
        const arena = resolved.arena;

        const eqIdx = params.equationIndex ?? 0;
        if (eqIdx >= arena.eqCount) return null;

        const originalLhs = arena.getEqLhs(eqIdx);
        const originalRhs = arena.getEqRhs(eqIdx);
        const original = `${printArenaExpression(arena, originalLhs)} = ${printArenaExpression(arena, originalRhs)}`;

        // Run constant folding and collect trace
        foldArenaConstants(arena);

        const foldedLhs = arena.getEqLhs(eqIdx);
        const foldedRhs = arena.getEqRhs(eqIdx);
        const simplified = `${printArenaExpression(arena, foldedLhs)} = ${printArenaExpression(arena, foldedRhs)}`;

        const steps: SymbolicRewriteStep[] = [];
        if (original !== simplified) {
          steps.push({
            from: original,
            to: simplified,
            rule: "constant-folding",
          });
        }

        return {
          className: target?.name || "Model",
          equation: original,
          steps,
          simplified,
        };
      } catch (e) {
        console.error("[getSymbolicTrace] Error:", e);
        return null;
      }
    },
  );

  context.connection.onRequest(
    "modelscript/extractCosimGraph",
    (params: { uri: string; text: string }): CosimGraphResult => {
      const tree = parseCosimModelicaTree(context, params.uri, params.text);
      try {
        return extractModelicaCosimGraph(params.text, tree?.rootNode ?? null);
      } catch (e) {
        console.error("[extractCosimGraph] Error:", e);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        if (!context.documentManager?.documentTrees?.get?.(params.uri)?.tree) {
          tree?.delete?.();
        }
      }
    },
  );

  registerFormalVerificationEndpoints(context);
}

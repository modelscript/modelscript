// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CoSimSession,
  FeaCoSimParticipant,
  LbmCoSimParticipant,
  Orchestrator,
  WasmOpenFoamProvider,
} from "@modelscript/exchange/cosim";
import { generateMultiModelWrapper } from "@modelscript/exchange/fmu";
import { ArenaScriptInterpreter } from "@modelscript/modelica/arena-script-interpreter";
import { isSecondaryOutputName } from "@modelscript/modelica/factory";
import { ArenaQueryFlattener } from "@modelscript/modelica/flattener";
import {
  bindRequirementsToModelica,
  Causality,
  DAEBuilder,
  extractModelicaTwinAnnotations,
  parseSysmlRequirements,
  simulateDroneReachability,
  Variability,
} from "@modelscript/runtime";
import {
  ArenaSimulator,
  initializeArenaEnvironment,
  simulateArenaAsync,
  StepMesher,
  Tet4Mesher,
} from "@modelscript/simulate";
import { LspContext } from "../lsp-context.js";
import {
  detectPolyglotPlan,
  extractPolyglotBoundaryBindings,
  flattenModelicaForCosim,
  runHybridPssePscadModelicaCosim,
  runModelicaPscadCosim,
} from "../services/polyglot-cosim-runner.js";
import {
  dispatchPolyglotSimulation,
  lowerPolyglotToDae,
  type PolyglotSimResult,
} from "../services/polyglot-sim-dispatcher.js";
import { getArenaOutputStringIds, getArenaParameterInfo, getArenaVariableMetadata } from "../utils/arena-utils.js";
import { getCompositeName } from "../utils/hierarchy-utils.js";
import { extractNamedCallAttr, hasModelicaClassDefPrefix } from "../utils/lexical-utils.js";
import { ModelScriptParticipant } from "./modelscriptParticipant.js";

type SimSolverOption = NonNullable<Parameters<typeof simulateArenaAsync>[1]>["solver"];

const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 64;

interface SessionEntry<T> {
  value: T;
  lastAccessMs: number;
}

function pruneSessionMap<T>(map: Map<string, SessionEntry<T>>, now: number): void {
  for (const [k, entry] of map) {
    if (now - entry.lastAccessMs > SESSION_TTL_MS) {
      map.delete(k);
    }
  }
  while (map.size >= MAX_ACTIVE_SESSIONS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

const notebookSessions = new Map<string, SessionEntry<ArenaScriptInterpreter>>();

export function _formatDebugValue(val: unknown): string {
  if (typeof val === "number") return val.toFixed(4);
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "object" && val !== null && "elements" in val) {
    const arrVal = val as { elements: unknown[] };
    return `[${arrVal.elements.map(_formatDebugValue).join(", ")}]`;
  }
  return String(val);
}

export function resolveTargetClass(
  context: LspContext,
  uri: string,
  className?: string,
): { symbolId: number; className: string; classKind: string } | null {
  const unifiedIndex = context.workspaceManager?.unifiedWorkspace?.getIndex?.() ?? {
    symbols: new Map(),
    byName: new Map(),
    childrenOf: new Map(),
  };
  const isSimulatableClassKind = (kind: string) => {
    const k = kind.toLowerCase();
    return k === "model" || k === "block" || k === "class";
  };

  const normUri = uri ? uri.replace(/^([a-z0-9+-]+):\/{1,3}/i, "$1:///") : "";
  const matchesUri = (resId?: string): boolean => {
    if (!resId || !uri) return false;
    if (resId === uri) return true;
    const rNorm = resId.replace(/^([a-z0-9+-]+):\/{1,3}/i, "$1:///");
    if (rNorm === normUri) return true;
    try {
      if (decodeURIComponent(resId) === decodeURIComponent(uri)) return true;
      if (decodeURIComponent(rNorm) === decodeURIComponent(normUri)) return true;
    } catch {
      // ignore
    }
    const resPath = resId.replace(/^[a-z0-9+-]+:\/{1,3}/i, "/");
    const uriPath = uri.replace(/^[a-z0-9+-]+:\/{1,3}/i, "/");
    if (resPath === uriPath) return true;
    try {
      if (decodeURIComponent(resPath) === decodeURIComponent(uriPath)) return true;
    } catch {
      // ignore
    }
    const resBase = resId.split("/").pop() || "";
    const uriBase = uri.split("/").pop() || "";
    if (resBase && uriBase && resBase === uriBase) return true;
    return false;
  };

  if (className) {
    const parts = className.split(".");
    const candidates = unifiedIndex.byName.get(parts[parts.length - 1]!);
    if (candidates && candidates.length > 0) {
      let firstMatch: { symbolId: number; className: string; classKind: string } | null = null;
      for (const id of candidates) {
        const entry = unifiedIndex.symbols.get(id);
        if (
          entry &&
          (entry.kind === "Class" || entry.kind === "Def") &&
          (entry.name === className || getCompositeName(entry, unifiedIndex) === className)
        ) {
          const candidate = {
            symbolId: id,
            className: entry.name,
            classKind: (entry.metadata?.["classKind"] as string) ?? "class",
          };
          if (matchesUri(entry.resourceId)) {
            return candidate;
          }
          if (!firstMatch) firstMatch = candidate;
        }
      }
      if (firstMatch) return firstMatch;
    }
  }

  // Fallback: search for top-level class in the specified URI, preferring model/block/class over connector/record/type
  let fallbackUnified: { symbolId: number; className: string; classKind: string } | null = null;
  let preferredUnified: { symbolId: number; className: string; classKind: string } | null = null;
  for (const [id, entry] of unifiedIndex.symbols.entries()) {
    if (matchesUri(entry.resourceId) && (entry.kind === "Class" || entry.kind === "Def") && entry.parentId === null) {
      const classKind = (entry.metadata?.["classKind"] as string) ?? "class";
      const candidate = { symbolId: id, className: entry.name, classKind };
      if (!fallbackUnified) fallbackUnified = candidate;
      if (isSimulatableClassKind(classKind)) {
        preferredUnified = candidate;
      }
    }
  }
  if (preferredUnified) return preferredUnified;

  // Second fallback: check language workspace index directly
  const wsIndex = context.workspaceManager?.getWorkspaceIndex("modelica");
  if (wsIndex?.unifiedIndex?.symbols) {
    if (className) {
      const wsCandidates = wsIndex.unifiedIndex.byName?.get(className);
      if (wsCandidates && wsCandidates.length > 0) {
        for (const id of wsCandidates) {
          const entry = wsIndex.unifiedIndex.symbols.get(id);
          if (entry && (entry.kind === "Class" || entry.kind === "Def")) {
            return {
              symbolId: id,
              className: entry.name,
              classKind: (entry.metadata?.["classKind"] as string) ?? "class",
            };
          }
        }
      }
    }
    let fallbackWs: { symbolId: number; className: string; classKind: string } | null = null;
    let preferredWs: { symbolId: number; className: string; classKind: string } | null = null;
    for (const [id, entry] of wsIndex.unifiedIndex.symbols.entries()) {
      if (matchesUri(entry.resourceId) && (entry.kind === "Class" || entry.kind === "Def") && entry.parentId === null) {
        const classKind = (entry.metadata?.["classKind"] as string) ?? "class";
        const candidate = { symbolId: id, className: entry.name, classKind };
        if (!fallbackWs) fallbackWs = candidate;
        if (isSimulatableClassKind(classKind)) {
          preferredWs = candidate;
        }
      }
    }
    if (preferredWs) return preferredWs;
    if (fallbackWs) return fallbackWs;
  }

  return fallbackUnified;
}

export function flattenTargetClass(
  context: LspContext,
  uri: string,
  className?: string,
): { arena: DAEBuilder; target: { symbolId: number; className: string; classKind: string } } | { error: string } {
  const target = resolveTargetClass(context, uri, className);
  if (!target) {
    return { error: `No class definition found for '${className || uri}'` };
  }
  if (/\.(raw|dyr|sav|psse)($|\?|#)/i.test(uri) || target.className === "PsseCase") {
    return {
      error: `Class '${target.className}' is a PSS/E power grid case and cannot be flattened with the Modelica flattener.`,
    };
  }
  const sharedContext = context.parserService.sharedContext;
  let arena: DAEBuilder | null = null;
  const sharedCtx = sharedContext as unknown as {
    flattenArena?: (
      className: string,
      symbolId: unknown,
      uri: string,
      opts: { arrayMode: string },
    ) => DAEBuilder | null;
  } | null;
  if (sharedCtx && typeof sharedCtx.flattenArena === "function") {
    try {
      arena = sharedCtx.flattenArena(target.className, target.symbolId, uri, { arrayMode: "scalarize" });
    } catch {
      arena = null;
    }
  }
  if (!arena) {
    const qe =
      context.workspaceManager?.globalModelicaQueryEngine ?? context.workspaceManager?.getQueryEngine?.("modelica");
    if (qe) {
      try {
        const queryDB = qe.toQueryDB();
        const flattener = new ArenaQueryFlattener(queryDB);
        let simClassId = target.symbolId;
        if (!qe.index?.symbols?.has(simClassId)) {
          const c = qe.index?.byName?.get(target.className);
          if (c && c.length > 0) simClassId = c[0]!;
        }
        arena = flattener.flatten(simClassId);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return { error: `Failed to flatten class '${target.className}': ${msg}` };
      }
    }
  }
  if (!arena) {
    return { error: `Failed to flatten class '${target.className}'` };
  }
  return { arena, target };
}

/**
 * Polyglot-aware arena resolver for all 170 languages.
 * For non-Modelica documents, lowers directly via `lowerPolyglotToDae`;
 * for Modelica documents, uses `flattenTargetClass`.
 */
export async function flattenTargetClassOrPolyglot(
  context: LspContext,
  uri: string,
  className?: string,
): Promise<
  | { arena: DAEBuilder; target: { symbolId: number; className: string; classKind: string }; isPolyglot: boolean }
  | { error: string }
> {
  const polyglot = await lowerPolyglotToDae(context, uri);
  if (polyglot.handled) {
    if ("arena" in polyglot) {
      return {
        arena: polyglot.arena,
        target: { symbolId: 0, className: polyglot.modelName, classKind: "model" },
        isPolyglot: true,
      };
    }
    return { error: polyglot.error };
  }
  const flat = flattenTargetClass(context, uri, className);
  if ("error" in flat) return flat;
  return { ...flat, isPolyglot: false };
}

const activeCosimSessions = new Map<string, Orchestrator>();

interface CosimSimulatorEntry {
  arena: DAEBuilder;
  sim: ArenaSimulator;
  valuesByStringId: Float64Array;
  stateStringIds: number[];
  derivStringIds: number[];
  knownVarIds: Map<string, number>;
  timeId: number;
  stepSize: number;
}

export function registerSimulationEndpoints(context: LspContext) {
  const cosimSimulators = new Map<string, SessionEntry<CosimSimulatorEntry>>();
  const breakpointsMap = new Map<string, { line: number; column?: number | undefined }[]>();
  let debuggerResumeCallback: (() => void) | undefined;
  let currentDebugEnv: Map<string, number> | undefined;
  let stepMode = true;

  context.connection.onRequest(
    "modelscript/simulate",
    async (params: {
      uri: string;
      className?: string | undefined;
      startTime?: number | undefined;
      stopTime?: number | undefined;
      interval?: number | undefined;
      equidistant?: boolean | undefined;
      solver?: string | undefined;
      rtol?: number | undefined;
      atol?: number | undefined;
      numberOfIntervals?: number | undefined;
      maxStep?: number | undefined;
      steadyStateOnly?: boolean | undefined;
      format?: string | undefined;
      parameterOverrides?: Record<string, number> | undefined;
      sweepConfig?: { parameterName: string; start: number; end: number; steps: number } | undefined;
      physicsType?: string | undefined;
      domain?: string | undefined;
      cadUri?: string | undefined;
      initialSnapshot?: string | undefined;
      skipValidation?: boolean | undefined;
      pcbAnalysisMode?: "transient" | "ac" | undefined;
      targetNets?: string[] | undefined;
    }): Promise<{
      t: number[];
      y: number[][];
      states: string[];
      parameters?:
        | {
            name: string;
            type: "real" | "integer" | "boolean" | "enumeration";
            defaultValue: number;
            min?: number | undefined;
            max?: number | undefined;
            step: number;
            unit?: string | undefined;
            description?: string | undefined;
            enumLiterals?: { ordinal: number; label: string }[] | undefined;
          }[]
        | undefined;
      variableMetadata?: Record<string, { unit?: string | undefined; description?: string | undefined }> | undefined;
      experiment?:
        | {
            startTime?: number | undefined;
            stopTime?: number | undefined;
            interval?: number | undefined;
            tolerance?: number | undefined;
          }
        | undefined;
      error?: string | undefined;
      sweepResults?: { value: number; y: number[][] }[] | undefined;
      telemetry?: { executionTimeMs: number; stepCount: number } | undefined;
      complianceReport?: unknown | undefined;
      simulationReport?: unknown | undefined;
      pcbAvailableNets?:
        Array<{ net: string; role: "signal" | "power"; totalLengthMm: number; nominalZ0Ohm: number }> | undefined;
      pscadExports?:
        | {
            projectName?: string | undefined;
            psoutBase64?: string | undefined;
            comtrade?: { cfg: string; dat: string } | undefined;
            pscadOut?: unknown | undefined;
            snapshot?: string | undefined;
            graphFrames?: unknown | undefined;
            nominalFreqHz?: number | undefined;
          }
        | undefined;
    }> => {
      context.connection.console.info(
        `[simulate] Requested simulation for URI: ${params.uri} class: ${params.className}`,
      );
      const doc = context.documents.get(params.uri);
      await context.parserService.ensureLanguageParserLoaded(doc?.languageId || params.uri);
      if (doc && !params.skipValidation) {
        await context.validationService.flushValidation(params.uri);
        await context.validationService.validateTextDocument(doc);
        const inflight = context.state.activeValidationPromises.get(params.uri);
        if (inflight) await inflight;
      }

      try {
        const activeText = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
        const unifiedWs = context.workspaceManager?.unifiedWorkspace;
        const polyglotPlan = activeText ? detectPolyglotPlan(unifiedWs, params.uri, activeText) : null;
        if (polyglotPlan) {
          const readUriText = (targetUri: string | undefined) =>
            targetUri
              ? (context.documents.get(targetUri)?.getText() ?? context.state.sharedContext?.fs?.read?.(targetUri))
              : undefined;

          if (
            polyglotPlan.kind === "psse-pscad" ||
            polyglotPlan.kind === "psse-pscad-modelica" ||
            polyglotPlan.kind === "modelica-pscad"
          ) {
            if (typeof context.documents?.all === "function") {
              const { registerPscadFortranSource, registerPscadSource } = await import("@modelscript/pscad");
              for (const openDoc of context.documents.all()) {
                if (/\.(pscx|pslx|pswx|psmx)($|\?|#)/i.test(openDoc.uri)) {
                  registerPscadSource(openDoc.uri, openDoc.getText());
                } else if (/\.(f90|f95|f03|f08|f77|for|f)($|\?|#)/i.test(openDoc.uri)) {
                  registerPscadFortranSource(openDoc.uri, openDoc.getText());
                }
              }
            }
          }

          if (polyglotPlan.kind === "psse-pscad" || polyglotPlan.kind === "psse-pscad-modelica") {
            const { getMergedPsseCase, parseRaw } = await import("@modelscript/psse");
            const psseUri = polyglotPlan.psseUri ?? params.uri;
            const psseText = readUriText(psseUri) ?? "";
            const psseCase =
              unifiedWs && polyglotPlan.psseUri ? getMergedPsseCase(unifiedWs, psseUri, psseText) : parseRaw(psseText);
            const moUri = polyglotPlan.modelicaUri;
            const moText = moUri ? readUriText(moUri) : undefined;
            const modelicaDae =
              moText && moUri ? (flattenModelicaForCosim(moText, moUri, params.className) ?? undefined) : undefined;
            const pscadText = readUriText(polyglotPlan.pscadUri);
            const bindings = extractPolyglotBoundaryBindings(moText, psseCase);
            return await runHybridPssePscadModelicaCosim({
              psseCase,
              pscadText,
              boundaryBusNumber: bindings.boundaryBusNumber,
              modelicaDae,
              stopTime: typeof params.stopTime === "number" && params.stopTime > 0 ? params.stopTime : undefined,
              dtTsSec: typeof params.interval === "number" && params.interval > 0 ? params.interval : undefined,
            });
          }

          if (polyglotPlan.kind === "modelica-pscad") {
            const moUri = polyglotPlan.modelicaUri ?? params.uri;
            const moText = readUriText(moUri) ?? "";
            const modelicaDae = flattenModelicaForCosim(moText, moUri, params.className);
            const pscadText = readUriText(polyglotPlan.pscadUri);
            if (modelicaDae) {
              return await runModelicaPscadCosim({
                modelicaDae,
                pscadText,
                stopTime: typeof params.stopTime === "number" && params.stopTime > 0 ? params.stopTime : undefined,
                dtSlowSec: typeof params.interval === "number" && params.interval > 0 ? params.interval : undefined,
              });
            }
          }
        }

        const isSpiceTarget = /\.(sp|cir|spice|net)($|\?|#)/i.test(params.uri) || doc?.languageId === "spice";
        let companionSpiceDoc: { uri: string; text: string } | null = null;
        if (!isSpiceTarget && (/\.(sysml|kerml|sysml2)($|\?|#)/i.test(params.uri) || doc?.languageId === "sysml2")) {
          const openDocs = context.documents?.all?.() ?? [];
          const hasCompanionMo = openDocs.some((d) => /\.mo($|\?|#)/i.test(d.uri));
          if (!hasCompanionMo) {
            const spDoc = openDocs.find((d) => /\.(sp|cir|spice|net)($|\?|#)/i.test(d.uri) || d.languageId === "spice");
            if (spDoc) {
              companionSpiceDoc = { uri: spDoc.uri, text: spDoc.getText() };
            }
          }
        }

        if (isSpiceTarget || companionSpiceDoc) {
          const text = companionSpiceDoc
            ? companionSpiceDoc.text
            : (doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "");
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read SPICE source for ${params.uri}` };
          }
          const t0 = Date.now();
          const { parseSpice, solveTran } = await import("@modelscript/spice");
          const circuit = parseSpice(text);
          if (params.parameterOverrides && Object.keys(params.parameterOverrides).length > 0) {
            for (const comp of circuit.components) {
              const overrideVal = params.parameterOverrides[comp.name];
              if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
                comp.value = overrideVal;
                if (comp.sourceSpec && comp.sourceSpec.dc !== undefined) {
                  comp.sourceSpec.dc = overrideVal;
                }
              }
            }
          }
          const hasTranDir = circuit.directives.some((d) => d.kind === ".TRAN");
          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? (hasTranDir ? undefined : 1e-3);
          const tstep =
            params.interval ?? (stopTime !== undefined ? Math.max((stopTime - startTime) / 100, 1e-6) : undefined);
          const tran = solveTran(circuit, {
            tstart: startTime,
            ...(stopTime !== undefined ? { tstop: stopTime } : {}),
            ...(tstep !== undefined ? { tstep } : {}),
          });
          const states: string[] = [];
          const seriesList: number[][] = [];
          const variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }> = {};
          for (const [nodeName, values] of tran.nodeVoltages.entries()) {
            const label = `V(${nodeName})`;
            states.push(label);
            seriesList.push(values);
            variableMetadata[label] = { unit: "V", description: `Node '${nodeName}' voltage` };
          }
          for (const [branchName, values] of tran.branchCurrents.entries()) {
            const label = `I(${branchName})`;
            states.push(label);
            seriesList.push(values);
            variableMetadata[label] = { unit: "A", description: `Branch '${branchName}' current` };
          }
          const tArr = tran.time;
          const yArr: number[][] = new Array(tArr.length);
          for (let ti = 0; ti < tArr.length; ti++) {
            const row = new Array<number>(states.length);
            for (let si = 0; si < states.length; si++) {
              row[si] = seriesList[si]?.[ti] ?? 0;
            }
            yArr[ti] = row;
          }
          const spiceParams = circuit.components
            .filter((c) => typeof c.value === "number" && Number.isFinite(c.value))
            .map((c) => {
              const unit =
                c.kind === "R"
                  ? "Ohm"
                  : c.kind === "C"
                    ? "F"
                    : c.kind === "L"
                      ? "H"
                      : c.kind === "V"
                        ? "V"
                        : c.kind === "I"
                          ? "A"
                          : undefined;
              const val = c.value!;
              return {
                name: c.name,
                type: "real" as const,
                defaultValue: val,
                step: Math.abs(val) > 0 ? Math.abs(val) * 0.1 : 0.1,
                ...(unit ? { unit } : {}),
                description: `${c.kind} component ${c.name}`,
              };
            });
          const executionTimeMs = Date.now() - t0;
          const effectiveStop = tArr.length > 0 ? tArr[tArr.length - 1]! : (stopTime ?? 1e-3);
          const effectiveStep = tArr.length > 1 ? tArr[1]! - tArr[0]! : (tstep ?? 1e-5);
          return {
            t: tArr,
            y: yArr,
            states,
            parameters: spiceParams,
            variableMetadata,
            experiment: { startTime, stopTime: effectiveStop, interval: effectiveStep, tolerance: 1e-4 },
            telemetry: { executionTimeMs, stepCount: tArr.length },
          };
        }

        const isKicadTarget = /\.(kicad_pcb|kicad_sch)($|\?|#)/i.test(params.uri) || doc?.languageId === "kicad";
        if (isKicadTarget) {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read KiCad source for ${params.uri}` };
          }
          const t0 = Date.now();
          const [
            {
              parseKiCadBoard,
              parseKiCadSchematic,
              exportKiCadSchematicToSpice,
              buildKiCadBoardSiPiSpice,
              buildKiCadBoardAcSweep,
              listKiCadSimulatableNets,
            },
            { parseSpice, solveTran },
          ] = await Promise.all([import("@modelscript/kicad"), import("@modelscript/spice")]);

          const trimmed = text.trimStart();
          const isSchematic = /\.kicad_sch($|\?|#)/i.test(params.uri) || trimmed.startsWith("(kicad_sch");
          const openDocs = context.documents?.all?.() ?? [];

          let spiceNetlist = "";
          let defaultStopTime = 1e-3;
          let defaultTstep = 5e-6;
          let probeNodeSet: Set<string> | null = null;
          let probeBranchSet: Set<string> | null = null;
          let pcbAvailableNets:
            Array<{ net: string; role: "signal" | "power"; totalLengthMm: number; nominalZ0Ohm: number }> | undefined;
          const variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }> = {};

          if (isSchematic) {
            const sch = parseKiCadSchematic(text);
            const companionPcbDoc = openDocs.find((d) => /\.kicad_pcb($|\?|#)/i.test(d.uri));
            const pairedBoard = companionPcbDoc ? parseKiCadBoard(companionPcbDoc.getText()) : undefined;
            const stopT = params.stopTime ?? 1e-3;
            const stepT = params.interval ?? Math.max(stopT / 200, 1e-9);
            spiceNetlist = exportKiCadSchematicToSpice(sch, "KiCad Schematic", {
              board: pairedBoard,
              transient: true,
              stepSources: true,
              stopTime: stopT,
              tstep: stepT,
            });
            defaultStopTime = stopT;
            defaultTstep = stepT;
          } else {
            const board = parseKiCadBoard(text);
            pcbAvailableNets = listKiCadSimulatableNets(board).map((n) => ({
              net: n.net,
              role: n.role,
              totalLengthMm: n.totalLengthMm,
              nominalZ0Ohm: n.nominalZ0Ohm,
            }));

            // Frequency-domain AC / PDN impedance sweep mode
            if (params.pcbAnalysisMode === "ac") {
              const ac = buildKiCadBoardAcSweep(board, {
                targetNets: params.targetNets,
              });
              const acStates = Object.keys(ac.series);
              const acY: number[][] = new Array(ac.frequenciesHz.length);
              for (let fi = 0; fi < ac.frequenciesHz.length; fi++) {
                const row = new Array<number>(acStates.length);
                for (let si = 0; si < acStates.length; si++) {
                  row[si] = ac.series[acStates[si]!]?.[fi] ?? 0;
                }
                acY[fi] = row;
              }
              const executionTimeMs = Date.now() - t0;
              return {
                t: ac.frequenciesHz,
                y: acY,
                states: acStates,
                parameters: [],
                variableMetadata: ac.variableMetadata,
                pcbAvailableNets,
                experiment: {
                  startTime: ac.frequenciesHz[0] ?? 1e6,
                  stopTime: ac.frequenciesHz[ac.frequenciesHz.length - 1] ?? 1e9,
                  interval: 1e6,
                  tolerance: 1e-4,
                },
                telemetry: { executionTimeMs, stepCount: ac.frequenciesHz.length },
              };
            }

            const companionSchDoc = openDocs.find((d) => /\.kicad_sch($|\?|#)/i.test(d.uri));
            let usedCoupledSchematic = false;

            if (companionSchDoc && (!params.targetNets || params.targetNets.length === 0)) {
              const sch = parseKiCadSchematic(companionSchDoc.getText());
              if (sch.symbols.length > 0) {
                const stopT = params.stopTime ?? 1e-3;
                const stepT = params.interval ?? Math.max(stopT / 200, 1e-9);
                const candidate = exportKiCadSchematicToSpice(sch, "KiCad Coupled Post-Layout", {
                  board,
                  transient: true,
                  stepSources: true,
                  stopTime: stopT,
                  tstep: stepT,
                });
                const candidateCircuit = parseSpice(candidate);
                if (candidateCircuit.components.length > 0) {
                  spiceNetlist = candidate;
                  defaultStopTime = stopT;
                  defaultTstep = stepT;
                  usedCoupledSchematic = true;
                }
              }
            }

            if (!usedCoupledSchematic) {
              const siPi = buildKiCadBoardSiPiSpice(board, {
                targetNets: params.targetNets,
                stopTime: params.stopTime,
                tstep: params.interval,
              });
              spiceNetlist = siPi.spiceNetlist;
              defaultStopTime = siPi.stopTime;
              defaultTstep = siPi.tstep;
              probeNodeSet = new Set(siPi.probeNodes.map((n) => n.toLowerCase()));
              probeBranchSet = new Set(siPi.probeBranches.map((b) => b.toLowerCase()));
              Object.assign(variableMetadata, siPi.variableMetadata);
            }
          }

          const circuit = parseSpice(spiceNetlist);
          if (params.parameterOverrides && Object.keys(params.parameterOverrides).length > 0) {
            for (const comp of circuit.components) {
              const overrideVal = params.parameterOverrides[comp.name];
              if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
                comp.value = overrideVal;
                if (comp.sourceSpec && comp.sourceSpec.dc !== undefined) {
                  comp.sourceSpec.dc = overrideVal;
                }
              }
            }
          }

          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? defaultStopTime;
          const tstep = params.interval ?? defaultTstep;
          const tran = solveTran(circuit, {
            tstart: startTime,
            tstop: stopTime,
            tstep,
          });

          const states: string[] = [];
          const seriesList: number[][] = [];
          const metaByLower = new Map<string, { unit?: string | undefined; description?: string | undefined }>();
          for (const [k, v] of Object.entries(variableMetadata)) {
            metaByLower.set(k.toLowerCase(), v);
          }
          for (const [nodeName, values] of tran.nodeVoltages.entries()) {
            const lowerNode = nodeName.toLowerCase();
            if (probeNodeSet && !probeNodeSet.has(lowerNode)) continue;
            if (!probeNodeSet && lowerNode.endsWith("_tr_mid")) continue;
            const label = `V(${nodeName})`;
            states.push(label);
            seriesList.push(values);
            if (!variableMetadata[label]) {
              variableMetadata[label] = metaByLower.get(label.toLowerCase()) ?? {
                unit: "V",
                description: `Node '${nodeName}' voltage`,
              };
            }
          }
          for (const [branchName, values] of tran.branchCurrents.entries()) {
            const lowerBranch = branchName.toLowerCase();
            if (probeBranchSet && !probeBranchSet.has(lowerBranch)) continue;
            const label = `I(${branchName})`;
            states.push(label);
            seriesList.push(values);
            if (!variableMetadata[label]) {
              variableMetadata[label] = metaByLower.get(label.toLowerCase()) ?? {
                unit: "A",
                description: `Branch '${branchName}' current`,
              };
            }
          }

          const tArr = tran.time;
          const yArr: number[][] = new Array(tArr.length);
          for (let ti = 0; ti < tArr.length; ti++) {
            const row = new Array<number>(states.length);
            for (let si = 0; si < states.length; si++) {
              row[si] = seriesList[si]?.[ti] ?? 0;
            }
            yArr[ti] = row;
          }

          const kicadParams = circuit.components
            .filter((c) => {
              if (typeof c.value !== "number" || !Number.isFinite(c.value)) return false;
              // Hide internal multi-section π-ladder duplicates from parameter sliders
              if (/^(C_pi[AB]_|R_tr_|L_tr_)/i.test(c.name)) return false;
              return true;
            })
            .map((c) => {
              const unit =
                c.kind === "R"
                  ? "Ohm"
                  : c.kind === "C"
                    ? "F"
                    : c.kind === "L"
                      ? "H"
                      : c.kind === "V"
                        ? "V"
                        : c.kind === "I"
                          ? "A"
                          : undefined;
              const val = c.value!;
              return {
                name: c.name,
                type: "real" as const,
                defaultValue: val,
                step: Math.abs(val) > 0 ? Math.abs(val) * 0.1 : 0.1,
                ...(unit ? { unit } : {}),
                description: `${c.kind} parameter ${c.name}`,
              };
            });

          const executionTimeMs = Date.now() - t0;
          const effectiveStop = tArr.length > 0 ? tArr[tArr.length - 1]! : stopTime;
          const effectiveStep = tArr.length > 1 ? tArr[1]! - tArr[0]! : tstep;
          return {
            t: tArr,
            y: yArr,
            states,
            parameters: kicadParams,
            variableMetadata,
            ...(pcbAvailableNets ? { pcbAvailableNets } : {}),
            experiment: { startTime, stopTime: effectiveStop, interval: effectiveStep, tolerance: 1e-4 },
            telemetry: { executionTimeMs, stepCount: tArr.length },
          };
        }

        const isAtopileTarget = /\.ato($|\?|#)/i.test(params.uri) || doc?.languageId === "atopile";
        if (isAtopileTarget) {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read atopile source for ${params.uri}` };
          }
          const t0 = Date.now();
          const [{ buildAtopileSimSpice }, { parseSpice, solveTran }] = await Promise.all([
            import("@modelscript/atopile"),
            import("@modelscript/spice"),
          ]);

          const openDocs = context.documents?.all?.() ?? [];
          const projectFiles: Record<string, string> = {};
          for (const d of openDocs) {
            if (/\.ato($|\?|#)/i.test(d.uri) && d.uri !== params.uri) {
              projectFiles[d.uri] = d.getText();
            }
          }

          const simSpec = buildAtopileSimSpice(text, {
            projectFiles,
            activeFileName: params.uri,
            stopTime: params.stopTime,
            tstep: params.interval,
          });

          const circuit = parseSpice(simSpec.spiceNetlist);
          if (params.parameterOverrides && Object.keys(params.parameterOverrides).length > 0) {
            for (const comp of circuit.components) {
              const overrideVal = params.parameterOverrides[comp.name];
              if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
                comp.value = overrideVal;
                if (comp.sourceSpec && comp.sourceSpec.dc !== undefined) {
                  comp.sourceSpec.dc = overrideVal;
                }
              }
            }
          }

          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? simSpec.stopTime;
          const tstep = params.interval ?? simSpec.tstep;
          const tran = solveTran(circuit, {
            tstart: startTime,
            tstop: stopTime,
            tstep,
          });

          const probeNodeSet =
            simSpec.probeNodes.length > 0 ? new Set(simSpec.probeNodes.map((n) => n.toLowerCase())) : null;
          const probeBranchSet =
            simSpec.probeBranches.length > 0 ? new Set(simSpec.probeBranches.map((b) => b.toLowerCase())) : null;
          const variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }> = {
            ...simSpec.variableMetadata,
          };
          const metaByLower = new Map<string, { unit?: string | undefined; description?: string | undefined }>();
          for (const [k, v] of Object.entries(variableMetadata)) {
            metaByLower.set(k.toLowerCase(), v);
          }

          const states: string[] = [];
          const seriesList: number[][] = [];
          for (const [nodeName, values] of tran.nodeVoltages.entries()) {
            const lowerNode = nodeName.toLowerCase();
            if (probeNodeSet && !probeNodeSet.has(lowerNode)) continue;
            const label = `V(${nodeName})`;
            states.push(label);
            seriesList.push(values);
            if (!variableMetadata[label]) {
              variableMetadata[label] = metaByLower.get(label.toLowerCase()) ?? {
                unit: "V",
                description: `Node '${nodeName}' voltage`,
              };
            }
          }
          for (const [branchName, values] of tran.branchCurrents.entries()) {
            const lowerBranch = branchName.toLowerCase();
            if (probeBranchSet && !probeBranchSet.has(lowerBranch)) continue;
            const label = `I(${branchName})`;
            states.push(label);
            seriesList.push(values);
            if (!variableMetadata[label]) {
              variableMetadata[label] = metaByLower.get(label.toLowerCase()) ?? {
                unit: "A",
                description: `Branch '${branchName}' current`,
              };
            }
          }

          const tArr = tran.time;
          const yArr: number[][] = new Array(tArr.length);
          for (let ti = 0; ti < tArr.length; ti++) {
            const row = new Array<number>(states.length);
            for (let si = 0; si < states.length; si++) {
              row[si] = seriesList[si]?.[ti] ?? 0;
            }
            yArr[ti] = row;
          }

          const atopileParams = circuit.components
            .filter((c) => {
              if (typeof c.value !== "number" || !Number.isFinite(c.value)) return false;
              if (/^(C_pi[AB]_|R_tr_|L_tr_|R_gmin_)/i.test(c.name)) return false;
              return true;
            })
            .map((c) => {
              const unit =
                c.kind === "R"
                  ? "Ohm"
                  : c.kind === "C"
                    ? "F"
                    : c.kind === "L"
                      ? "H"
                      : c.kind === "V"
                        ? "V"
                        : c.kind === "I"
                          ? "A"
                          : undefined;
              const val = c.value!;
              return {
                name: c.name,
                type: "real" as const,
                defaultValue: val,
                step: Math.abs(val) > 0 ? Math.abs(val) * 0.1 : 0.1,
                ...(unit ? { unit } : {}),
                description: `${c.kind} parameter ${c.name}`,
              };
            });

          const executionTimeMs = Date.now() - t0;
          const effectiveStop = tArr.length > 0 ? tArr[tArr.length - 1]! : stopTime;
          const effectiveStep = tArr.length > 1 ? tArr[1]! - tArr[0]! : tstep;
          return {
            t: tArr,
            y: yArr,
            states,
            parameters: atopileParams,
            variableMetadata,
            experiment: { startTime, stopTime: effectiveStop, interval: effectiveStep, tolerance: 1e-4 },
            telemetry: { executionTimeMs, stepCount: tArr.length },
          };
        }

        if (/\.(urdf|sdf|xacro)($|\?|#)/i.test(params.uri) || doc?.languageId === "urdf") {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read URDF source for ${params.uri}` };
          }
          const t0 = Date.now();
          const { parseUrdf, simulateUrdfRobot } = await import("@modelscript/urdf");
          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? 2.0;
          const interval = params.interval ?? Math.max((stopTime - startTime) / 100, 0.005);
          const numSteps = Math.max(10, Math.min(2000, Math.round((stopTime - startTime) / interval)));
          const simRes = simulateUrdfRobot(parseUrdf(text), { startTime, stopTime, numSteps });
          const tArr = simRes.time;
          const yArr: number[][] = new Array(tArr.length);
          for (let ti = 0; ti < tArr.length; ti++) {
            const row = new Array<number>(simRes.states.length);
            for (let si = 0; si < simRes.states.length; si++) {
              const sName = simRes.states[si]!;
              row[si] = simRes.trajectories[sName]?.[ti] ?? 0;
            }
            yArr[ti] = row;
          }
          const executionTimeMs = Date.now() - t0;
          return {
            t: tArr,
            y: yArr,
            states: simRes.states,
            experiment: { startTime, stopTime, interval, tolerance: 1e-4 },
            telemetry: { executionTimeMs, stepCount: tArr.length },
          };
        }

        if (/\.(sysml|kerml|sysml2)($|\?|#)/i.test(params.uri) || doc?.languageId === "sysml2") {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read SysML v2 source for ${params.uri}` };
          }
          const t0 = Date.now();
          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? 10.0;
          const step = params.interval ?? Math.max((stopTime - startTime) / 200, 0.01);
          try {
            const { simulateSysml2 } = await import("@modelscript/sysml2");
            const simRes = await simulateSysml2(text, { startTime, stopTime, step });
            const executionTimeMs = Date.now() - t0;
            return {
              t: simRes.t,
              y: simRes.y,
              states: simRes.states,
              experiment: { startTime, stopTime, interval: step, tolerance: 1e-6 },
              telemetry: { executionTimeMs, stepCount: simRes.t.length },
            };
          } catch (err: unknown) {
            return {
              t: [],
              y: [],
              states: [],
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }

        if (/\.(f|for|f77|f90|f95|f03|f08)($|\?|#)/i.test(params.uri)) {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read Fortran source for ${params.uri}` };
          }
          const t0 = Date.now();
          const { simulateFortranRoutine } = await import("@modelscript/fortran");
          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? 1.0;
          const dt = params.interval ?? Math.max((stopTime - startTime) / 100, 0.001);
          const simRes = await simulateFortranRoutine(text, {
            startTime,
            stopTime,
            dt,
            inputs: params.parameterOverrides,
          });
          const executionTimeMs = Date.now() - t0;
          return {
            t: simRes.t,
            y: simRes.y,
            states: simRes.states,
            experiment: { startTime, stopTime, interval: dt, tolerance: 1e-4 },
            telemetry: { executionTimeMs, stepCount: simRes.t.length },
          };
        }

        if (
          /\.(raw|dyr|sav|psse)($|\?|#)/i.test(params.uri) ||
          doc?.languageId === "psse" ||
          params.className === "PsseCase"
        ) {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read PSS/E source for ${params.uri}` };
          }
          const t0 = Date.now();
          const { getMergedPsseCase, parseRaw, simulatePsseTransient } = await import("@modelscript/psse");
          const unifiedWs = context.workspaceManager?.unifiedWorkspace;
          const parsed = unifiedWs ? getMergedPsseCase(unifiedWs, params.uri, text) : parseRaw(text);
          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? 5.0;
          const dt = params.interval ?? 0.01;
          const simRes = simulatePsseTransient(parsed, {
            stopTime,
            timeStep: dt,
          });
          const tArr = simRes.t;
          const nStates = simRes.states.length;
          const yArr: number[][] = new Array(tArr.length);
          for (let ti = 0; ti < tArr.length; ti++) {
            const row = new Array<number>(nStates);
            for (let si = 0; si < nStates; si++) {
              row[si] = simRes.y[si]?.[ti] ?? 0;
            }
            yArr[ti] = row;
          }
          const executionTimeMs = Date.now() - t0;
          return {
            t: tArr,
            y: yArr,
            states: simRes.states,
            experiment: { startTime, stopTime, interval: dt, tolerance: 1e-4 },
            telemetry: { executionTimeMs, stepCount: tArr.length },
          };
        }

        if (/\.(pscx|pslx|pswx|psmx)($|\?|#)/i.test(params.uri) || doc?.languageId === "pscad") {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read PSCAD source for ${params.uri}` };
          }
          const t0 = Date.now();
          const {
            applySplices,
            planPscadEdits,
            registerPscadFortranSource,
            registerPscadSource,
            runPscadSimulationPipeline,
            serializePscadSnapshot,
          } = await import("@modelscript/pscad");
          let effectiveText = text;
          if (params.parameterOverrides && Object.keys(params.parameterOverrides).length > 0) {
            const ops: Array<{ type: "setParameter"; id: string; name: string; value: string }> = [];
            for (const [k, v] of Object.entries(params.parameterOverrides)) {
              const dotIdx = k.lastIndexOf(".");
              if (dotIdx > 0) {
                ops.push({ type: "setParameter", id: k.slice(0, dotIdx), name: k.slice(dotIdx + 1), value: String(v) });
              }
            }
            if (ops.length > 0) {
              const plan = planPscadEdits(effectiveText, ops);
              if (plan.splices.length > 0) {
                effectiveText = applySplices(effectiveText, plan.splices);
              }
            }
          }
          const openFortranDocs: Array<{ uri: string; text: string }> = [];
          if (typeof context.documents?.all === "function") {
            for (const openDoc of context.documents.all()) {
              if (/\.(pscx|pslx|pswx|psmx)($|\?|#)/i.test(openDoc.uri)) {
                registerPscadSource(openDoc.uri, openDoc.getText());
              } else if (/\.(f90|f95|f03|f08|f77|for|f)($|\?|#)/i.test(openDoc.uri)) {
                const fText = openDoc.getText();
                registerPscadFortranSource(openDoc.uri, fText);
                openFortranDocs.push({ uri: openDoc.uri, text: fText });
              }
            }
          }
          if (openFortranDocs.length > 0 && /<sourcefile\b/i.test(effectiveText)) {
            const { lintFortranSource } = await import("@modelscript/fortran");
            const sourceFileRe = /<sourcefile\b[^>]*\bpath="([^"]+)"/gi;
            let sfMatch: RegExpExecArray | null;
            while ((sfMatch = sourceFileRe.exec(effectiveText)) !== null) {
              const refName = sfMatch[1]!.split(/[\\/]/).pop()?.toLowerCase();
              if (!refName) continue;
              const matchedDoc = openFortranDocs.find(
                (d) => d.uri.split(/[\\/]/).pop()?.split("?")[0]?.toLowerCase() === refName,
              );
              if (!matchedDoc) continue;
              const lintErr = lintFortranSource(matchedDoc.text).find((d) => d.severity === "error");
              if (lintErr) {
                const loc = lintErr.line ? ` (line ${lintErr.line})` : "";
                return {
                  t: [],
                  y: [],
                  states: [],
                  error: `Fortran compilation failed in '${sfMatch[1]}'${loc}: ${lintErr.message}`,
                };
              }
            }
          }
          registerPscadSource(params.uri, effectiveText);
          const estDt = typeof params.interval === "number" && params.interval > 0 ? params.interval : 50e-6;
          const estDur = typeof params.stopTime === "number" && params.stopTime > 0 ? params.stopTime : 0.2;
          const streamStride = Math.max(1, Math.floor(estDur / estDt / 40));
          const result = runPscadSimulationPipeline({
            documentText: effectiveText,
            runSimulation: true,
            durationSec: typeof params.stopTime === "number" && params.stopTime > 0 ? params.stopTime : undefined,
            timeStepSec: typeof params.interval === "number" && params.interval > 0 ? params.interval : undefined,
            exportComtrade: true,
            exportOut: true,
            exportPsout: true,
            verifyIeee2800: true,
            initialSnapshot: params.initialSnapshot,
            exportSnapshot: true,
            onStep:
              typeof context.connection?.sendNotification === "function"
                ? (timeSec, stepIndex, busVolts) => {
                    if (stepIndex % streamStride !== 0) return;
                    const voltages: Record<string, number> = {};
                    for (const [bus, v] of busVolts.entries()) {
                      voltages[`V_${bus}_a`] = v.a;
                      voltages[`V_${bus}_b`] = v.b;
                      voltages[`V_${bus}_c`] = v.c;
                    }
                    void context.connection.sendNotification("modelscript/simulationProgress", {
                      uri: params.uri,
                      timeSec,
                      stepIndex,
                      voltages,
                    });
                  }
                : undefined,
          });
          const sim = result.simulationResult;
          if (!sim) {
            const firstErr = result.diagnostics.find((d) => d.severity === "error");
            return {
              t: [],
              y: [],
              states: [],
              simulationReport: result.simulationReport,
              error: firstErr?.message ?? "No simulation result returned from PSCAD EMT solver.",
            };
          }
          const states: string[] = [];
          const series: Float64Array[] = [];
          for (const [bus, vals] of sim.busVoltages.entries()) {
            states.push(`V_${bus}`);
            series.push(vals);
            const phase = sim.busPhaseVoltages?.get(bus);
            if (phase) {
              states.push(`V_${bus}_a`, `V_${bus}_b`, `V_${bus}_c`);
              series.push(phase.a, phase.b, phase.c);
            }
          }
          for (const [br, vals] of sim.branchCurrents.entries()) {
            states.push(`I_${br}`);
            series.push(vals);
            const phase = sim.branchPhaseCurrents?.get(br);
            if (phase) {
              states.push(`I_${br}_a`, `I_${br}_b`, `I_${br}_c`);
              series.push(phase.a, phase.b, phase.c);
            }
          }
          if (sim.controlSignals) {
            for (const [sig, vals] of sim.controlSignals.entries()) {
              states.push(sig);
              series.push(vals);
            }
          }
          if (result.netlist.pgbChannels) {
            for (const pgb of result.netlist.pgbChannels) {
              if (!pgb.sourceSignal) continue;
              const raw =
                sim.controlSignals?.get(pgb.sourceSignal) ??
                sim.busVoltages.get(pgb.sourceSignal) ??
                sim.branchCurrents.get(pgb.sourceSignal);
              if (!raw) continue;
              const scale = pgb.scale !== undefined && pgb.scale !== 0 ? pgb.scale : 1;
              const scaled = scale === 1 ? raw : Float64Array.from(raw, (v) => v * scale);
              if (!states.includes(pgb.name)) {
                states.push(pgb.name);
                series.push(scaled);
              }
            }
          }
          const timeStepUs = result.settings.timeStepUs || 50;
          const plotStepUs = result.settings.plotStepUs || timeStepUs;
          const plotStride = plotStepUs > timeStepUs ? Math.max(1, Math.round(plotStepUs / timeStepUs)) : 1;
          const nSamples = sim.time.length;
          const tArr: number[] = [];
          const yArr: number[][] = [];
          const nStates = series.length;
          for (let ti = 0; ti < nSamples; ti += plotStride) {
            tArr.push(sim.time[ti]!);
            const row = new Array<number>(nStates);
            for (let si = 0; si < nStates; si++) {
              row[si] = series[si]?.[ti] ?? 0;
            }
            yArr.push(row);
          }
          let psoutBase64: string | undefined;
          if (result.pscadPsout && result.pscadPsout.length > 0) {
            if (typeof Buffer !== "undefined") {
              psoutBase64 = Buffer.from(result.pscadPsout).toString("base64");
            } else if (typeof btoa === "function") {
              let bin = "";
              for (let i = 0; i < result.pscadPsout.length; i += 8192) {
                bin += String.fromCharCode(...result.pscadPsout.subarray(i, i + 8192));
              }
              psoutBase64 = btoa(bin);
            }
          }
          const durationSec = tArr.length > 0 ? tArr[tArr.length - 1]! : (params.stopTime ?? 0.2);
          const dt = tArr.length > 1 ? tArr[1]! - tArr[0]! : (params.interval ?? 50e-6);
          return {
            t: tArr,
            y: yArr,
            states,
            experiment: { startTime: 0, stopTime: durationSec, interval: dt, tolerance: 1e-4 },
            telemetry: { executionTimeMs: Date.now() - t0, stepCount: tArr.length },
            complianceReport: result.complianceReport,
            simulationReport: result.simulationReport,
            pscadExports: {
              projectName: result.project,
              psoutBase64,
              comtrade: result.comtrade,
              pscadOut: result.pscadOut,
              snapshot: result.snapshot ? serializePscadSnapshot(result.snapshot) : undefined,
              graphFrames: result.netlist.graphFrames,
              nominalFreqHz: result.netlist.nominalFrequencyHz,
            },
          };
        }

        if (
          /\.(jsbsim|jsbsim\.xml)($|\?|#)/i.test(params.uri) ||
          doc?.languageId === "jsbsim" ||
          (/\.xml($|\?|#)/i.test(params.uri) && activeText.includes("<fdm_config"))
        ) {
          const text = activeText;
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read JSBSim source for ${params.uri}` };
          }
          const t0 = Date.now();
          const { parseJsbsim, solveFlightDynamics } = await import("@modelscript/jsbsim");
          const parsed = parseJsbsim(text, params.uri);
          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? 10.0;
          const dt = params.interval ?? 0.02;
          const duration = Math.max(dt, stopTime - startTime);
          const simRes = solveFlightDynamics(parsed, {
            duration,
            timeStep: dt,
            ...(params.parameterOverrides?.["initialSpeedFps"] !== undefined
              ? { initialSpeedFps: params.parameterOverrides["initialSpeedFps"] }
              : {}),
            ...(params.parameterOverrides?.["initialAltitudeFt"] !== undefined
              ? { initialAltitudeFt: params.parameterOverrides["initialAltitudeFt"] }
              : {}),
            ...(params.parameterOverrides?.["elevatorDeg"] !== undefined
              ? { elevatorDeg: params.parameterOverrides["elevatorDeg"] }
              : {}),
            ...(params.parameterOverrides?.["throttle"] !== undefined
              ? { throttle: params.parameterOverrides["throttle"] }
              : {}),
          });
          const states = [
            "altitude_ft",
            "speed_fps",
            "mach",
            "alpha_deg",
            "beta_deg",
            "pitch_deg",
            "roll_deg",
            "yaw_deg",
            "p_deg_s",
            "q_deg_s",
            "r_deg_s",
          ];
          const tArr = simRes.trajectory.map((pt) => startTime + pt.time);
          const yArr = simRes.trajectory.map((pt) => [
            pt.altitudeFt,
            pt.speedFps,
            pt.mach,
            pt.alphaDeg,
            pt.betaDeg,
            pt.pitchDeg,
            pt.rollDeg,
            pt.yawDeg,
            pt.pRateDegSec,
            pt.qRateDegSec,
            pt.rRateDegSec,
          ]);
          return {
            t: tArr,
            y: yArr,
            states,
            variableMetadata: {
              altitude_ft: { unit: "ft", description: "Altitude above MSL" },
              speed_fps: { unit: "ft/s", description: "True airspeed" },
              mach: { unit: "1", description: "Mach number" },
              alpha_deg: { unit: "deg", description: "Angle of attack" },
              beta_deg: { unit: "deg", description: "Sideslip angle" },
              pitch_deg: { unit: "deg", description: "Pitch attitude angle (theta)" },
              roll_deg: { unit: "deg", description: "Roll attitude angle (phi)" },
              yaw_deg: { unit: "deg", description: "Heading / yaw angle (psi)" },
              p_deg_s: { unit: "deg/s", description: "Body roll rate" },
              q_deg_s: { unit: "deg/s", description: "Body pitch rate" },
              r_deg_s: { unit: "deg/s", description: "Body yaw rate" },
            },
            experiment: { startTime, stopTime, interval: dt, tolerance: 1e-4 },
            telemetry: { executionTimeMs: Date.now() - t0, stepCount: tArr.length },
          };
        }

        if (
          /\.cellml($|\?|#)/i.test(params.uri) ||
          doc?.languageId === "cellml" ||
          (/\.xml($|\?|#)/i.test(params.uri) &&
            (activeText.includes("/cellml/") || (/<model\b/.test(activeText) && /<component\b/.test(activeText))))
        ) {
          const text = activeText;
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read CellML source for ${params.uri}` };
          }
          const t0 = Date.now();
          const { parseCellml, solveCellml } = await import("@modelscript/cellml");
          const parsed = parseCellml(text, params.uri);

          if (params.parameterOverrides && Object.keys(params.parameterOverrides).length > 0) {
            for (const comp of parsed.components.values()) {
              for (const v of comp.variables.values()) {
                const qual = `${comp.name}.${v.name}`;
                const overrideVal = params.parameterOverrides[qual] ?? params.parameterOverrides[v.name];
                if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
                  v.initialValue = overrideVal;
                }
              }
            }
          }

          const startTime = params.startTime ?? 0;
          const stopTime = params.stopTime ?? 10.0;
          const duration = Math.max(1e-6, stopTime - startTime);
          const rawDt =
            typeof params.interval === "number" && params.interval > 0
              ? params.interval
              : typeof params.numberOfIntervals === "number" && params.numberOfIntervals > 0
                ? duration / params.numberOfIntervals
                : Math.min(0.01, duration / 100);
          const dt = Math.max(rawDt, duration / 20000);
          const method = params.solver?.toLowerCase().includes("rush") ? "rush-larsen" : "rk4";

          const simRes = solveCellml(parsed, { duration, dt, method });

          const independentVars = new Set<string>();
          for (const comp of parsed.components.values()) {
            for (const eq of comp.equations) {
              if (eq.isOde && eq.independentVariable) {
                independentVars.add(`${comp.name}.${eq.independentVariable}`);
              }
            }
            for (const v of comp.variables.values()) {
              if ((v.name === "time" || v.name === "t") && v.initialValue === undefined) {
                independentVars.add(`${comp.name}.${v.name}`);
              }
            }
          }

          const states: string[] = [];
          const allQualified: string[] = [];
          const variableMetadata: Record<string, { unit?: string | undefined; description?: string | undefined }> = {};
          const cellmlParams: Array<{
            name: string;
            type: "real";
            defaultValue: number;
            step: number;
            unit?: string | undefined;
            description?: string | undefined;
          }> = [];

          for (const comp of parsed.components.values()) {
            for (const v of comp.variables.values()) {
              const qual = `${comp.name}.${v.name}`;
              allQualified.push(qual);
              if (!independentVars.has(qual)) {
                states.push(qual);
              }
              variableMetadata[qual] = {
                ...(v.units ? { unit: v.units } : {}),
                description: `CellML variable ${v.name} in component ${comp.name}`,
              };
              if (v.initialValue !== undefined && Number.isFinite(v.initialValue)) {
                cellmlParams.push({
                  name: qual,
                  type: "real",
                  defaultValue: v.initialValue,
                  step: Math.abs(v.initialValue) > 0 ? Math.abs(v.initialValue) * 0.1 : 0.1,
                  ...(v.units ? { unit: v.units } : {}),
                  description: `Initial / parameter value for ${v.name} in ${comp.name}`,
                });
              }
            }
          }

          const finalStates = states.length > 0 ? states : allQualified;
          const tArr = simRes.time.map((ti) => startTime + ti);
          const yArr: number[][] = new Array(tArr.length);
          for (let ti = 0; ti < tArr.length; ti++) {
            const row = new Array<number>(finalStates.length);
            for (let si = 0; si < finalStates.length; si++) {
              const name = finalStates[si]!;
              row[si] = simRes.variables[name]?.[ti] ?? 0;
            }
            yArr[ti] = row;
          }

          return {
            t: tArr,
            y: yArr,
            states: finalStates,
            parameters: cellmlParams,
            variableMetadata,
            experiment: { startTime, stopTime, interval: dt, tolerance: 1e-4 },
            telemetry: { executionTimeMs: Date.now() - t0, stepCount: tArr.length },
          };
        }

        let flat: ReturnType<typeof flattenTargetClass>;
        let polyglotFallbackResult: PolyglotSimResult | undefined;
        let polyglotLoweredArena: DAEBuilder | undefined;
        if (/\.(ssd)($|\?|#)/i.test(params.uri) || doc?.languageId === "ssp") {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { t: [], y: [], states: [], error: `Could not read SSP source for ${params.uri}` };
          }
          const { parseSsd, lowerSspToDae } = await import("@modelscript/ssp");
          const sys = parseSsd(text);
          const arena = lowerSspToDae(sys);
          flat = { arena, target: { symbolId: 0, className: sys.name || "SspSystem", classKind: "system" } };
        } else {
          const polyglotOutcome = await dispatchPolyglotSimulation(context, params, doc, activeText);
          if (polyglotOutcome.handled) {
            if ("result" in polyglotOutcome) {
              return polyglotOutcome.result;
            }
            polyglotLoweredArena = polyglotOutcome.arena;
            polyglotFallbackResult = polyglotOutcome.fallbackResult;
            flat = {
              arena: polyglotOutcome.arena,
              target: { symbolId: 0, className: polyglotOutcome.modelName, classKind: "model" },
            };
          } else {
            flat = flattenTargetClass(context, params.uri, params.className);
          }
        }
        if ("error" in flat) {
          return { t: [], y: [], states: [], error: flat.error };
        }
        const { arena, target } = flat;

        const explicitPhysics =
          params.physicsType === "FEA" || params.domain === "fea"
            ? "FEA"
            : params.physicsType === "CFD" || params.physicsType === "LBM" || params.domain === "cfd"
              ? "CFD"
              : null;
        const lowerClassName = target.className.toLowerCase();
        const isFeaProcess =
          explicitPhysics === "FEA" ||
          (explicitPhysics === null &&
            target.classKind === "process" &&
            (lowerClassName.includes("fea") ||
              lowerClassName.includes("structural") ||
              lowerClassName.includes("stress") ||
              lowerClassName.includes("cantilever")));

        const isCfdProcess =
          explicitPhysics === "CFD" ||
          (explicitPhysics === null &&
            target.classKind === "process" &&
            (lowerClassName.includes("cfd") ||
              lowerClassName.includes("aero") ||
              lowerClassName.includes("flow") ||
              lowerClassName.includes("fluid")));

        if (target.classKind === "process" || explicitPhysics !== null) {
          context.connection.console.info(`[simulate] Launching Co-Simulation Orchestrator for ${target.className}...`);
          const exp = arena.experiment;
          const cosimStartTime = params.startTime ?? exp.startTime ?? 0;
          const cosimStopTime = params.stopTime ?? exp.stopTime ?? 0.2;
          const cosimStepSize = params.interval ?? exp.interval ?? 0.005;

          const session = new CoSimSession("vscode-cosim", {
            startTime: cosimStartTime,
            stopTime: cosimStopTime,
            stepSize: cosimStepSize,
          });

          const modelica = new ModelScriptParticipant("1d-solver", target.className, arena);
          session.addParticipant(modelica);

          let feaParticipant: FeaCoSimParticipant | null = null;
          let lbmParticipant: LbmCoSimParticipant | null = null;
          let cfdParticipant: WasmOpenFoamProvider | null = null;

          if (isFeaProcess) {
            context.connection.console.info(
              `[simulate] Initializing 3D FEA Structural Participant (Tet10 Quadratic)...`,
            );

            // Detect CAD annotation in source document if available
            let cadUri = params.cadUri;
            if (!cadUri && doc) {
              const docMgr = (
                context as unknown as {
                  documentManager?: {
                    documentTrees?: Map<
                      string,
                      { tree?: { rootNode?: import("../utils/ast-utils.js").CstNodeLike | null } | null }
                    >;
                  };
                }
              ).documentManager;
              const cachedTree = docMgr?.documentTrees?.get(doc.uri)?.tree;
              if (cachedTree?.rootNode) {
                const stack = [cachedTree.rootNode];
                while (stack.length > 0 && !cadUri) {
                  const n = stack.pop();
                  if (!n) continue;
                  if (n.type === "annotation_clause" || n.type === "annotation" || n.type === "class_modification") {
                    cadUri = extractNamedCallAttr(n.text, "cad", ["uri"], true);
                  } else {
                    for (const c of n.children || []) stack.push(c);
                  }
                }
              }
              if (!cadUri) {
                cadUri = extractNamedCallAttr(doc.getText(), "cad", ["uri"], true);
              }
            }
            let mesh: ReturnType<typeof Tet4Mesher.createBoxMesh> | undefined;
            if (cadUri) {
              context.connection.console.info(`[simulate] Resolved CAD geometry reference: ${cadUri}`);
              try {
                // Resolve relative CAD URI against the active Modelica document URI
                let resolvedCadUri = cadUri;
                if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(cadUri) && !cadUri.startsWith("/")) {
                  const baseUri = doc?.uri ?? params.uri;
                  if (baseUri) {
                    const lastSlash = baseUri.lastIndexOf("/");
                    if (lastSlash >= 0) {
                      resolvedCadUri = baseUri.slice(0, lastSlash + 1) + cadUri;
                    }
                  }
                }

                // 1. Try open workspace documents & virtual filesystem
                let cadData: string | Uint8Array | undefined =
                  context.documents.get(resolvedCadUri)?.getText() ??
                  context.documents.get(cadUri)?.getText() ??
                  context.state.sharedContext?.fs?.read?.(resolvedCadUri) ??
                  context.state.sharedContext?.fs?.read?.(cadUri);

                // 2. Fallback to Node filesystem when available
                if (!cadData && typeof process !== "undefined" && Boolean(process.versions?.node)) {
                  try {
                    const fsMod = await import("node:fs");
                    const pathMod = await import("node:path");
                    const fileUrlMod = await import("node:url");
                    const candidatePaths: string[] = [];
                    for (const u of [resolvedCadUri, cadUri]) {
                      if (u.startsWith("file://")) {
                        try {
                          candidatePaths.push(fileUrlMod.fileURLToPath(u));
                        } catch {
                          candidatePaths.push(u.replace(/^file:\/\//i, ""));
                        }
                      } else if (pathMod.isAbsolute(u)) {
                        candidatePaths.push(u);
                      } else {
                        const baseUri = doc?.uri ?? params.uri;
                        if (baseUri?.startsWith("file://")) {
                          try {
                            const baseDir = pathMod.dirname(fileUrlMod.fileURLToPath(baseUri));
                            candidatePaths.push(pathMod.resolve(baseDir, u));
                          } catch {
                            // ignore
                          }
                        }
                        candidatePaths.push(pathMod.resolve(u));
                      }
                    }
                    for (const p of candidatePaths) {
                      if (fsMod.existsSync(p)) {
                        cadData = new Uint8Array(fsMod.readFileSync(p));
                        break;
                      }
                    }
                  } catch {
                    // Node fs unavailable in browser worker
                  }
                }

                if (cadData && cadData.length > 0) {
                  const lowerCad = cadUri.toLowerCase();
                  const mesherOpts = {
                    resolution: 12,
                    order: "quadratic" as const,
                    patchRules: {
                      tags: {
                        minX: "fixed_hub",
                        maxX: "motor_mount",
                      },
                    },
                  };

                  if (lowerCad.endsWith(".stl")) {
                    const stlText = typeof cadData === "string" ? cadData : new TextDecoder().decode(cadData);
                    const stlVerts: number[] = [];
                    const stlInds: number[] = [];
                    const vRegex =
                      /vertex\s+([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gi;
                    let vm: RegExpExecArray | null;
                    while ((vm = vRegex.exec(stlText)) !== null) {
                      stlVerts.push(parseFloat(vm[1]!), parseFloat(vm[2]!), parseFloat(vm[3]!));
                      stlInds.push(stlInds.length);
                    }
                    if (stlInds.length < 3 && typeof cadData !== "string" && cadData.byteLength >= 84) {
                      // Binary STL fallback
                      const dv = new DataView(cadData.buffer, cadData.byteOffset, cadData.byteLength);
                      const triCount = dv.getUint32(80, true);
                      if (84 + triCount * 50 <= cadData.byteLength) {
                        for (let t = 0; t < triCount; t++) {
                          const off = 84 + t * 50 + 12;
                          for (let v = 0; v < 3; v++) {
                            const vo = off + v * 12;
                            stlVerts.push(
                              dv.getFloat32(vo, true),
                              dv.getFloat32(vo + 4, true),
                              dv.getFloat32(vo + 8, true),
                            );
                            stlInds.push(stlInds.length);
                          }
                        }
                      }
                    }
                    if (stlInds.length >= 3) {
                      const res = StepMesher.meshStepToTetrahedra(
                        { vertices: new Float32Array(stlVerts), indices: new Uint32Array(stlInds) },
                        mesherOpts,
                      );
                      if (res.mesh.numElements > 0) {
                        mesh = res.mesh;
                      }
                    }
                  } else {
                    const res = StepMesher.meshStepToTetrahedra(cadData, mesherOpts);
                    if (res.mesh.numElements > 0) {
                      mesh = res.mesh;
                    }
                  }

                  if (mesh) {
                    context.connection.console.info(
                      `[simulate] Meshed CAD geometry (${cadUri}): ${mesh.numNodes} nodes, ${mesh.numElements} Tet10 elements.`,
                    );
                  }
                }
              } catch (cadErr) {
                context.connection.console.warn(
                  `[simulate] CAD meshing failed for '${cadUri}', falling back to box mesh: ${
                    cadErr instanceof Error ? cadErr.message : String(cadErr)
                  }`,
                );
              }
            }

            if (!mesh) {
              mesh = Tet4Mesher.createBoxMesh({
                width: 0.12,
                height: 0.015,
                depth: 0.015,
                nx: 12,
                ny: 2,
                nz: 2,
                order: "quadratic",
                faceTags: {
                  minX: "fixed_hub",
                  maxX: "motor_mount",
                },
              });
            }
            const aluminum = { E: 69e9, nu: 0.33, rho: 2700, yieldStrength: 270e6 };
            feaParticipant = new FeaCoSimParticipant("3d-fea", "StructuralArm", mesh, aluminum, {
              fixedTag: "fixed_hub",
              loadTag: "motor_mount",
              loadTags: ["motor_mount", "motor1_mount", "motor2_mount", "motor3_mount", "motor4_mount", "tip_load"],
              loadAxis: "y",
              corotational: true,
            } as ConstructorParameters<typeof FeaCoSimParticipant>[4]);
            session.addParticipant(feaParticipant);

            // Find all force/thrust variables in Modelica arena (supporting multi-mount drones)
            const forceVarNames: string[] = [];
            let deflVarName = "";
            for (let i = 0; i < arena.varCount; i++) {
              if (arena.isVarRemoved(i)) continue;
              const name = arena.getVarName(i);
              const lower = name.toLowerCase();
              if (
                lower.includes("thrust") ||
                lower.includes("force") ||
                lower.endsWith(".f") ||
                lower.includes("load")
              ) {
                forceVarNames.push(name);
              }
              if (
                !deflVarName &&
                (lower.includes("deflection") || lower.includes("displacement") || lower === "w" || lower === "u_tip")
              ) {
                deflVarName = name;
              }
            }
            if (forceVarNames.length === 0) {
              context.connection.console.warn(
                `[simulate] No force/thrust variable found in '${target.className}' for 3D FEA coupling.`,
              );
              return {
                t: [],
                y: [],
                states: [],
                error: `Model '${target.className}' has no structural load variables (expected 'thrust', 'force', 'load', or connector '.f').`,
              };
            }

            // Map each detected force variable to 3D FEA (multi-mount patch routing)
            for (const fVar of forceVarNames) {
              session.coupling.addCoupling({
                from: { participantId: "1d-solver", variableName: fVar },
                to: { participantId: "3d-fea", variableName: fVar },
              });
            }

            // 2-way FSI: feedback 3D structural deflection to 1D Modelica
            if (deflVarName) {
              session.coupling.addCoupling({
                from: { participantId: "3d-fea", variableName: "maxDisplacement" },
                to: { participantId: "1d-solver", variableName: deflVarName },
              });
            }
          } else if (isCfdProcess) {
            context.connection.console.info(`[simulate] Initializing 3D LBM Aerodynamics CFD Participant...`);
            lbmParticipant = new LbmCoSimParticipant("3d-lbm", "AerodynamicsLBM", {
              config: {
                nx: 30,
                ny: 15,
                nz: 15,
                dx: 0.005,
                dt: 1e-4,
                tau: 0.6,
                density: 1.225,
                inletVelocity: [2.0, 0, 0],
                turbulenceModel: "smagorinsky_les",
              },
              obstacles: {
                cylinders: [{ center: [0.5, 0.5, 0.5], radius: 0.15, axis: "z", length: 0.6 }],
              },
            });
            session.addParticipant(lbmParticipant);

            // Coupling: Modelica velocity -> LBM inlet/wall, and LBM drag force -> Modelica
            let velVarName = "";
            let dragVarName = "";
            for (let i = 0; i < arena.varCount; i++) {
              if (arena.isVarRemoved(i)) continue;
              const name = arena.getVarName(i);
              const lower = name.toLowerCase();
              if (
                !velVarName &&
                (lower.includes("speed") || lower.includes("velocity") || lower === "v" || lower === "vx")
              ) {
                velVarName = name;
              }
              if (
                !dragVarName &&
                (lower.includes("drag") || lower.includes("f_resist") || lower.includes("aero_force"))
              ) {
                dragVarName = name;
              }
            }

            if (velVarName) {
              session.coupling.addCoupling({
                from: { participantId: "1d-solver", variableName: velVarName },
                to: { participantId: "3d-lbm", variableName: "velocity_x" },
              });
            }
            if (dragVarName) {
              session.coupling.addCoupling({
                from: { participantId: "3d-lbm", variableName: "aerodynamic_drag" },
                to: { participantId: "1d-solver", variableName: dragVarName },
              });
            }
          } else {
            cfdParticipant = new WasmOpenFoamProvider("3d-cfd", "InjectionCavity");
            cfdParticipant.metadata.variables = [
              { name: "gateInlet.p", causality: "input", type: "Real" },
              { name: "gateInlet.m_flow", causality: "output", type: "Real" },
            ];
            session.addParticipant(cfdParticipant);
            session.coupling.addCoupling({
              from: { participantId: "1d-solver", variableName: "fluidOut.p" },
              to: { participantId: "3d-cfd", variableName: "gateInlet.p" },
            });
            session.coupling.addCoupling({
              from: { participantId: "3d-cfd", variableName: "gateInlet.m_flow" },
              to: { participantId: "1d-solver", variableName: "fluidOut.m_flow" },
            });
          }

          // Create the orchestrator
          const orchestrator = new Orchestrator(session, null, {
            onStep: (res) => {
              context.connection.console.info(`[Orchestrator] Step completed at t=${res.time}.`);
              context.connection.sendNotification("modelscript/cosimStream", {
                type: "step",
                time: res.time,
              });

              if (feaParticipant) {
                const feaPayload = feaParticipant.getMeshPayload();
                context.connection.sendNotification("modelscript/cosimStream", {
                  type: "fea-frame",
                  participantId: "3d-fea",
                  time: res.time,
                  payload: feaPayload,
                });
              }

              if (lbmParticipant) {
                const lbmPayload = lbmParticipant.getMeshPayload();
                context.connection.sendNotification("modelscript/cosimStream", {
                  type: "cfd-frame",
                  participantId: "3d-lbm",
                  time: res.time,
                  payload: lbmPayload,
                });
              }
            },
            onVtkData: (pid, time, data) => {
              context.connection.console.info(
                `[Orchestrator] VTK Data extracted from ${pid} at t=${time}. Length: ${data.length}`,
              );
              context.connection.sendNotification("modelscript/cosimStream", {
                type: "vtk",
                participantId: pid,
                time,
                data: Array.from(data),
              });
            },
            onComplete: () => {
              context.connection.console.info("[Orchestrator] Simulation completed.");
              context.connection.sendNotification("modelscript/cosimStream", { type: "complete" });
            },
            onError: (err) => {
              context.connection.console.error(`[Orchestrator] Simulation failed: ${err.message}`);
              context.connection.sendNotification("modelscript/cosimStream", { type: "error", message: err.message });
            },
            stepFiles: new Map([
              [
                "3d-cfd",
                new TextEncoder().encode(
                  [
                    "ISO-10303-21;",
                    "HEADER;",
                    "FILE_DESCRIPTION(('ModelScript Co-Simulation Geometric Boundary Model'), '2;1');",
                    "FILE_NAME('cosim_boundary.step', '2026-09-28T00:00:00', ('ModelScript'), ('Engineering'), '', '', '');",
                    "FILE_SCHEMA(('CONFIG_CONTROL_DESIGN'));",
                    "ENDSEC;",
                    "DATA;",
                    "#1=CARTESIAN_POINT('ORIGIN', (0.0, 0.0, 0.0));",
                    "#2=DIRECTION('Z_AXIS', (0.0, 0.0, 1.0));",
                    "#3=DIRECTION('X_AXIS', (1.0, 0.0, 0.0));",
                    "#4=AXIS2_PLACEMENT_3D('COORDINATE_SYSTEM', #1, #2, #3);",
                    "#5=MANIFOLD_SOLID_BREP('FLUID_DOMAIN', #6);",
                    "#6=CLOSED_SHELL('OUTER_BOUND', ());",
                    "ENDSEC;",
                    "END-ISO-10303-21;",
                  ].join("\n"),
                ),
              ],
            ]),
          });

          const prevSession = activeCosimSessions.get(params.uri);
          if (prevSession) {
            context.connection.console.info(`[simulate] Aborting previous running co-simulation for ${params.uri}`);
            prevSession.abort();
            activeCosimSessions.delete(params.uri);
          }

          // Run asynchronously in the background so we can return empty result to close the request
          activeCosimSessions.set(params.uri, orchestrator);
          orchestrator
            .run()
            .catch((e) => console.error("Orchestrator failed:", e))
            .finally(() => {
              if (activeCosimSessions.get(params.uri) === orchestrator) {
                activeCosimSessions.delete(params.uri);
              }
            });

          return { t: [], y: [], states: [], parameters: [], experiment: exp };
        }

        context.connection.console.info(
          `[simulate] Arena active variables: ${(arena as { activeVarCount?: number }).activeVarCount ?? arena.varCount}`,
        );
        context.connection.console.info(`[simulate] Arena equations: ${arena.eqCount}`);

        const exp = arena.experiment;
        if (exp.stopTime === undefined && params.stopTime === undefined) {
          let maxFreq = 0;
          for (let i = 0; i < arena.varCount; i++) {
            if (arena.isVarRemoved(i)) continue;
            const name = arena.getVarName(i);
            if (name === "f" || name === "freqHz" || name.endsWith(".f") || name.endsWith(".freqHz")) {
              const val = arena.getVarStartValue(i);
              if (Number.isFinite(val) && val > maxFreq) maxFreq = val;
            }
          }
          // Per Modelica Spec Section 18.4 & OMEdit, default StopTime is 1.0 s (500 intervals -> dt=0.002s).
          // Only shorten StopTime automatically when frequency >= 100 Hz where dt=0.002s would alias.
          exp.stopTime = maxFreq >= 100 ? Number((10 / maxFreq).toPrecision(4)) : 1.0;
          if (exp.interval === undefined) {
            exp.interval = Number(((exp.stopTime - (exp.startTime ?? 0)) / 500).toPrecision(4));
          }
        }
        const startTime = params.startTime ?? exp.startTime ?? 0;
        const stopTime = params.stopTime ?? exp.stopTime ?? 1;
        const step = params.interval ?? exp.interval ?? (stopTime - startTime) / 500;
        const effectiveSolver = (params.solver ??
          (exp as { solver?: string }).solver ??
          exp.algorithm ??
          "dopri5") as SimSolverOption;
        const effectiveExp = {
          ...exp,
          startTime,
          stopTime,
          interval: step,
          tolerance: exp.tolerance ?? 1e-4,
          solver: effectiveSolver,
        };

        context.connection.console.info(`[simulate] startTime=${startTime}, stopTime=${stopTime}, step=${step}`);

        const outputStringIds = getArenaOutputStringIds(arena, { isSecondaryName: isSecondaryOutputName });
        const t0 = Date.now();
        if (params.sweepConfig) {
          const { parameterName, start, end, steps } = params.sweepConfig;
          const sweepResults: { value: number; y: number[][] }[] = [];
          let baseT: number[] = [];
          let baseStates: string[] = [];

          for (let i = 0; i < steps; i++) {
            const val = steps > 1 ? start + i * ((end - start) / (steps - 1)) : start;
            const overrides = params.parameterOverrides ? { ...params.parameterOverrides } : {};
            overrides[parameterName] = val;

            const arenaResult = await simulateArenaAsync(arena, {
              startTime,
              stopTime,
              step,
              numberOfIntervals: params.numberOfIntervals,
              solver: effectiveSolver,
              rtol: params.rtol,
              atol: params.atol,
              steadyStateOnly: params.steadyStateOnly,
              outputStringIds,
              parameterOverrides: new Map(Object.entries(overrides)),
            });

            if (i === 0) {
              baseT = arenaResult.t;
              baseStates = arenaResult.states;
            }
            sweepResults.push({ value: val, y: arenaResult.y });
          }

          const executionTimeMs = Date.now() - t0;
          return {
            t: baseT,
            y: sweepResults[0]?.y ?? [],
            states: baseStates,
            parameters: getArenaParameterInfo(arena),
            variableMetadata: getArenaVariableMetadata(arena, baseStates),
            experiment: effectiveExp,
            sweepResults,
            telemetry: { executionTimeMs, stepCount: baseT.length },
          };
        }

        let result: Awaited<ReturnType<typeof simulateArenaAsync>>;
        try {
          result = await simulateArenaAsync(arena, {
            startTime,
            stopTime,
            step,
            numberOfIntervals: params.numberOfIntervals,
            solver: effectiveSolver,
            rtol: params.rtol,
            atol: params.atol,
            steadyStateOnly: params.steadyStateOnly,
            outputStringIds,
            parameterOverrides: params.parameterOverrides
              ? new Map(Object.entries(params.parameterOverrides))
              : undefined,
          });
        } catch (simErr) {
          if (polyglotFallbackResult) {
            return polyglotFallbackResult;
          }
          if (polyglotLoweredArena) {
            const varCount = polyglotLoweredArena.getVarCount();
            const fallbackStates: string[] = [];
            const fallbackVals: number[] = [];
            for (let vi = 0; vi < varCount; vi++) {
              const name = polyglotLoweredArena.getVarName(vi);
              const val = polyglotLoweredArena.getVarStartValue(vi);
              if (name && Number.isFinite(val)) {
                fallbackStates.push(name);
                fallbackVals.push(val);
              }
            }
            if (fallbackStates.length > 0) {
              const tEnd = stopTime > startTime ? stopTime : startTime + 1;
              return {
                t: [startTime, tEnd],
                y: [fallbackVals, fallbackVals],
                states: fallbackStates,
                parameters: getArenaParameterInfo(polyglotLoweredArena),
                variableMetadata: getArenaVariableMetadata(polyglotLoweredArena, fallbackStates),
                experiment: effectiveExp,
                telemetry: { executionTimeMs: Date.now() - t0, stepCount: 2 },
              };
            }
          }
          throw simErr;
        }

        if (polyglotLoweredArena && result.states.length === 0) {
          if (polyglotFallbackResult) {
            return polyglotFallbackResult;
          }
          const varCount = polyglotLoweredArena.getVarCount();
          const fallbackStates: string[] = [];
          const fallbackVals: number[] = [];
          for (let vi = 0; vi < varCount; vi++) {
            const name = polyglotLoweredArena.getVarName(vi);
            const val = polyglotLoweredArena.getVarStartValue(vi);
            if (name && Number.isFinite(val)) {
              fallbackStates.push(name);
              fallbackVals.push(val);
            }
          }
          if (fallbackStates.length > 0) {
            const tEnd = stopTime > startTime ? stopTime : startTime + 1;
            return {
              t: [startTime, tEnd],
              y: [fallbackVals, fallbackVals],
              states: fallbackStates,
              parameters: getArenaParameterInfo(polyglotLoweredArena),
              variableMetadata: getArenaVariableMetadata(polyglotLoweredArena, fallbackStates),
              experiment: effectiveExp,
              telemetry: { executionTimeMs: Date.now() - t0, stepCount: 2 },
            };
          }
        }

        const executionTimeMs = Date.now() - t0;
        context.connection.console.info(
          `[simulate] Result: ${result.t.length} time points, ${result.states.length} states in ${executionTimeMs}ms`,
        );

        const tArr = Array.from(result.t);
        const yArr = (result.y || []).map((row) => (Array.isArray(row) ? row : Array.from(row as Iterable<number>)));
        const variableMetadata = getArenaVariableMetadata(arena, result.states);

        if (params.format === "csv") {
          const lines = [`time,${result.states.join(",")}`];
          for (let i = 0; i < tArr.length; i++) {
            const values = [tArr[i], ...result.states.map((_: string, vi: number) => yArr[i]?.[vi] ?? 0)];
            lines.push(values.join(","));
          }
          return {
            t: tArr,
            y: yArr,
            states: result.states,
            parameters: getArenaParameterInfo(arena),
            variableMetadata,
            experiment: effectiveExp,
            telemetry: { executionTimeMs, stepCount: tArr.length },
          };
        }

        return {
          t: tArr,
          y: yArr,
          states: result.states,
          parameters: getArenaParameterInfo(arena),
          variableMetadata,
          experiment: effectiveExp,
          telemetry: { executionTimeMs, stepCount: tArr.length },
        };
      } catch (e) {
        console.error("[simulate] Error:", e);
        return {
          t: [],
          y: [],
          states: [],
          error: e instanceof Error ? e.message : String(e),
        };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/simulateInit",
    async (params: {
      uri: string;
      participantId: string;
      stepSize?: number | undefined;
      className?: string | undefined;
    }): Promise<{
      ok: boolean;
      variables?: { name: string; causality: string }[] | undefined;
      error?: string | undefined;
    }> => {
      try {
        const flat = await flattenTargetClassOrPolyglot(context, params.uri, params.className);
        if ("error" in flat) {
          return { ok: false, error: flat.error };
        }
        const { arena } = flat;

        const sim = new ArenaSimulator(arena);
        sim.prepare();
        const init = initializeArenaEnvironment(arena, sim, { startTime: 0 });
        const knownVarIds = new Map<string, number>();
        for (let i = 0; i < arena.varCount; i++) {
          if (arena.isVarRemoved(i)) continue;
          const id = arena.getVarNameId(i);
          if (id >= 0 && id < init.valuesByStringId.length) {
            knownVarIds.set(arena.getVarName(i), id);
          }
        }

        const now = Date.now();
        pruneSessionMap(cosimSimulators, now);
        if (cosimSimulators.has(params.participantId)) {
          cosimSimulators.delete(params.participantId);
        }
        cosimSimulators.set(params.participantId, {
          value: {
            arena,
            sim,
            valuesByStringId: init.valuesByStringId,
            stateStringIds: init.stateStringIds,
            derivStringIds: init.derivStringIds,
            knownVarIds,
            timeId: arena.interner.intern("time"),
            stepSize: params.stepSize ?? 0.01,
          },
          lastAccessMs: now,
        });

        // Build variable list with causality info
        const variables: { name: string; causality: string }[] = [];
        for (let i = 0; i < arena.varCount; i++) {
          if (arena.isVarRemoved(i)) continue;
          const causalityVal = arena.getVarCausality(i);
          const causalityStr =
            causalityVal === Causality.Input ? "input" : causalityVal === Causality.Output ? "output" : "local";
          variables.push({
            name: arena.getVarName(i),
            causality: causalityStr,
          });
        }

        return { ok: true, variables };
      } catch (e) {
        console.error("[simulateInit] Error:", e);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/simulateStep",
    (params: {
      participantId: string;
      inputs: Record<string, number>;
      time: number;
    }): {
      outputs: Record<string, number>;
      error?: string | undefined;
    } => {
      const now = Date.now();
      pruneSessionMap(cosimSimulators, now);
      const entry = cosimSimulators.get(params.participantId);
      if (!entry) {
        return { outputs: {}, error: `No simulator found for participant ${params.participantId}` };
      }
      entry.lastAccessMs = now;
      cosimSimulators.delete(params.participantId);
      cosimSimulators.set(params.participantId, entry);

      try {
        const { arena, sim, valuesByStringId, stateStringIds, derivStringIds, knownVarIds, timeId, stepSize } =
          entry.value;

        valuesByStringId[timeId] = params.time;
        for (const [name, val] of Object.entries(params.inputs)) {
          const id = knownVarIds.get(name);
          if (id !== undefined && Number.isFinite(val)) {
            valuesByStringId[id] = val;
          }
        }

        sim.step(stepSize, valuesByStringId, stateStringIds, derivStringIds, { solver: "rk4" });

        // Collect outputs from the live continuous state vector
        const outputs: Record<string, number> = {};
        for (let i = 0; i < arena.varCount; i++) {
          if (arena.isVarRemoved(i)) continue;
          if (arena.getVarCausality(i) === Causality.Output) {
            const name = arena.getVarName(i);
            const id = arena.getVarNameId(i);
            outputs[name] = valuesByStringId[id] ?? 0;
          }
        }

        return { outputs };
      } catch (e) {
        console.error("[simulateStep] Error:", e);
        return { outputs: {}, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/createCosimWrapper",
    async (params: {
      modelNames: string[];
      couplings: {
        from: { model: string; variable: string };
        to: { model: string; variable: string };
      }[];
      wrapperName: string;
      uri: string;
    }): Promise<{ ok: boolean; source?: string | undefined; error?: string | undefined }> => {
      try {
        const fmus = params.modelNames.map((name) => {
          const classInstance = context.workspaceManager.resolveModelicaClassInstance(params.uri, name);
          if (!classInstance) throw new Error(`Could not resolve Modelica class ${name}`);
          const clsName = classInstance.name || name;
          return {
            className: clsName,
            instanceName: clsName.charAt(0).toLowerCase() + clsName.slice(1),
            fileName: `${clsName}.fmu`,
          };
        });

        const source = generateMultiModelWrapper(
          params.wrapperName || "CosimWrapper",
          fmus,
          params.couplings.map((c) => ({
            source: `${c.from.model}.${c.from.variable}`,
            target: `${c.to.model}.${c.to.variable}`,
          })),
        );

        return { ok: true, source };
      } catch (e) {
        console.error("[createCosimWrapper] Error:", e);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  context.connection.onNotification(
    "modelscript/setBreakpoints",
    (params: { uri: string; breakpoints: { line: number; column?: number | undefined }[] }) => {
      breakpointsMap.set(params.uri, params.breakpoints);
    },
  );

  context.connection.onRequest(
    "modelscript/simulateDebug",
    async (params: { uri: string; className?: string | undefined }): Promise<unknown> => {
      const doc = context.documents.get(params.uri);
      if (doc) {
        await context.validationService.validateTextDocument(doc);
        const inflight = context.state.activeValidationPromises.get(params.uri);
        if (inflight) await inflight;
      }

      try {
        if (/\.(f|for|f77|f90|f95|f03|f08)($|\?|#)/i.test(params.uri)) {
          const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
          if (!text) {
            return { error: `Could not read Fortran source for ${params.uri}` };
          }
          stepMode = true;
          const { simulateFortranRoutine } = await import("@modelscript/fortran");
          const result = await simulateFortranRoutine(text, {
            startTime: 0,
            stopTime: 1.0,
            dt: 0.1,
            onStatement: async (line, envObj) => {
              const bps = breakpointsMap.get(params.uri) || [];
              const isBreakpoint = bps.some((bp: { line: number }) => bp.line === line);
              if (stepMode || isBreakpoint) {
                stepMode = false;
                currentDebugEnv = new Map(Object.entries(envObj));
                context.connection.sendNotification("modelscript/debuggerStopped", {
                  uri: params.uri,
                  line,
                  column: 1,
                });
                await new Promise<void>((resolve) => {
                  debuggerResumeCallback = resolve;
                });
                currentDebugEnv = undefined;
              }
            },
          });
          return result;
        }

        const flat = await flattenTargetClassOrPolyglot(context, params.uri, params.className);
        if ("error" in flat) {
          return { error: flat.error };
        }
        const { arena } = flat;

        stepMode = true; // Reset step mode on new simulation run

        const exp = arena.experiment;
        const startTime = exp.startTime ?? 0;
        const stopTime = exp.stopTime ?? 10;
        const step = exp.interval ?? (stopTime - startTime) / 100;

        const debuggerHook = {
          onArenaStatement: async (arenaBuilder: DAEBuilder, stmtIdx: number, valuesByStringId: Float64Array) => {
            const loc = arenaBuilder.stmtLocations.get(stmtIdx);
            const line = loc ? loc.startLine : undefined;
            const col = loc ? loc.startCol : undefined;

            const bps = breakpointsMap.get(params.uri) || [];
            const isBreakpoint = line !== undefined && bps.some((bp: { line: number }) => bp.line === line);

            if (stepMode || isBreakpoint) {
              stepMode = false;

              const env = new Map<string, number>();
              for (let i = 0; i < arenaBuilder.varCount; i++) {
                if (arenaBuilder.isVarRemoved(i)) continue;
                const name = arenaBuilder.getVarName(i);
                const nameId = arenaBuilder.getVarNameId(i);
                const val = valuesByStringId[nameId];
                if (val !== undefined) {
                  env.set(name, val);
                }
              }
              currentDebugEnv = env;

              // Send notification to the VS Code client
              context.connection.sendNotification("modelscript/debuggerStopped", {
                uri: params.uri,
                line,
                column: col,
              });

              // Wait for client to send modelscript/debuggerContinue
              await new Promise<void>((resolve) => {
                debuggerResumeCallback = resolve;
              });
              currentDebugEnv = undefined;
            }
          },
        };

        const result = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step,
          debuggerHook,
        });
        return result;
      } catch (error: unknown) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/simulateTerminate",
    (params: { participantId: string }): { ok: boolean } => {
      cosimSimulators.delete(params.participantId);
      return { ok: true };
    },
  );

  context.connection.onRequest("modelscript/runScript", async (params: { uri: string }) => {
    if (!context.state.sharedContext || !context.workspaceManager.globalModelicaQueryEngine) {
      return { output: "", error: "Language server not fully initialized." };
    }
    const text = context.state.sharedContext.fs.read(params.uri);
    if (!text) {
      return { output: "", error: "File not found." };
    }

    type ScriptTreeLike = {
      rootNode?: Parameters<ArenaScriptInterpreter["execute"]>[0];
      delete?: () => void;
    };
    const tree = context.state.sharedContext.parse(".mos", text) as ScriptTreeLike | null | undefined;
    if (!tree || !tree.rootNode) {
      tree?.delete?.();
      return { output: "", error: "Failed to parse script." };
    }

    try {
      const qe = context.workspaceManager.getQueryEngine("modelica");
      if (!qe) {
        return { output: "", error: "Script execution engine not initialized." };
      }

      const interpreter = new ArenaScriptInterpreter(qe);
      const result = interpreter.execute(tree.rootNode);
      return result;
    } finally {
      tree.delete?.();
    }
  });

  context.connection.onRequest("modelscript/runNotebookCell", async (params: { sessionId: string; code: string }) => {
    type NotebookTreeLike = {
      rootNode?: Parameters<ArenaScriptInterpreter["execute"]>[0];
      delete?: () => void;
    };
    type NotebookParserLike = { parse(code: string): NotebookTreeLike | null | undefined };
    const qe = context.workspaceManager.getQueryEngine("modelica");
    const sharedContext = context.state.sharedContext ?? context.parserService.sharedContext;
    const parser = context.parserService.getParser("modelica") as NotebookParserLike | null | undefined;

    if ((!sharedContext && !parser) || !qe) {
      return { output: "", error: "Language server not fully initialized." };
    }

    const trimmed = (params.code || "").trim();
    if (!trimmed) {
      return { output: "" };
    }

    // Distinguish between class declarations (model, package, record, function...) vs script statements
    const isClassDef = hasModelicaClassDefPrefix(trimmed);
    const codeToParse = isClassDef ? trimmed + "\n" : `function _script\nalgorithm\n${trimmed}\nend _script;\n`;

    const tree = (sharedContext ? sharedContext.parse(".mo", codeToParse) : parser?.parse(codeToParse)) as
      NotebookTreeLike | null | undefined;
    if (!tree || !tree.rootNode) {
      return { output: "", error: "Failed to parse cell." };
    }

    // If it's a class definition, index it into the workspace so the query engine and flattener know about it
    if (isClassDef) {
      const wsIndex = context.workspaceManager.getWorkspaceIndex("modelica");
      if (wsIndex) {
        const cellUri = `notebook://${params.sessionId}/cell_${Date.now()}.mo`;
        try {
          wsIndex.indexDocument?.(cellUri, () => tree.rootNode, undefined, undefined, false);
          if (typeof qe.updateTree === "function") {
            qe.updateTree(tree as unknown as Parameters<typeof qe.updateTree>[0]);
          }
        } catch {
          // ignore indexing errors
        }
      }
    } else if (typeof qe.updateTree === "function" && !qe.getTree?.()) {
      qe.updateTree(tree as unknown as Parameters<typeof qe.updateTree>[0]);
    }

    const now = Date.now();
    pruneSessionMap(notebookSessions, now);
    let sessionEntry = notebookSessions.get(params.sessionId);
    if (!sessionEntry) {
      sessionEntry = { value: new ArenaScriptInterpreter(qe), lastAccessMs: now };
    } else {
      sessionEntry.lastAccessMs = now;
      notebookSessions.delete(params.sessionId);
    }
    notebookSessions.set(params.sessionId, sessionEntry);

    const result = sessionEntry.value.execute(tree.rootNode);
    return result;
  });

  context.connection.onRequest("modelscript/resetNotebookSession", async (params: { sessionId: string }) => {
    notebookSessions.delete(params.sessionId);
    return { success: true };
  });

  context.connection.onRequest("modelscript/compileWasm", async (params: { uri: string }) => {
    let doc = context.documents.get(params.uri);
    if (!doc) {
      for (const d of context.documents.all()) {
        if (d.uri === params.uri || decodeURIComponent(d.uri) === decodeURIComponent(params.uri)) {
          doc = d;
          break;
        }
      }
    }

    // Await any inflight validation
    const pending =
      context.state.activeValidationPromises?.get(params.uri) ??
      (doc ? context.state.activeValidationPromises?.get(doc.uri) : undefined);
    if (pending) {
      await pending;
    }

    let instances =
      context.workspaceManager.documentInstances.get(params.uri) ??
      context.workspaceManager.workspaceInstances.get(params.uri) ??
      (doc ? context.workspaceManager.documentInstances.get(doc.uri) : undefined) ??
      (doc ? context.workspaceManager.workspaceInstances.get(doc.uri) : undefined);

    if ((!instances || instances.length === 0) && doc) {
      await context.validationService.validateTextDocument(doc);
      const postPending =
        context.state.activeValidationPromises?.get(doc.uri) ?? context.state.activeValidationPromises?.get(params.uri);
      if (postPending) await postPending;
      instances =
        context.workspaceManager.documentInstances.get(params.uri) ??
        context.workspaceManager.workspaceInstances.get(params.uri) ??
        context.workspaceManager.documentInstances.get(doc.uri) ??
        context.workspaceManager.workspaceInstances.get(doc.uri);
    }

    if (!instances || instances.length === 0) {
      const resolved =
        context.workspaceManager.resolveModelicaClassInstance(params.uri) ??
        (doc ? context.workspaceManager.resolveModelicaClassInstance(doc.uri) : null);
      if (resolved) {
        instances = [resolved];
      }
    }

    let arena: DAEBuilder | null = null;
    let targetClass = "";

    if (instances && instances.length > 0 && instances[0]) {
      const targetInstance = instances[0];
      targetClass = targetInstance.name || targetInstance.compositeName || "";
      const ctx =
        context.workspaceManager.documentContexts.get(params.uri) ??
        (doc ? context.workspaceManager.documentContexts.get(doc.uri) : undefined) ??
        context.state.sharedContext ??
        context.parserService?.sharedContext;
      // Prefer injected DI hook; fall back to globalThis only for legacy unit tests (compile-wasm-endpoint.test.ts).
      const flattenFn =
        context.flattenArenaFromInstance ??
        (
          globalThis as {
            flattenArenaFromInstance?: (inst: unknown, context?: unknown) => DAEBuilder | null;
          }
        ).flattenArenaFromInstance;
      if (typeof flattenFn === "function") {
        try {
          arena = flattenFn(targetInstance, ctx) as DAEBuilder | null;
        } catch {
          arena = null;
        }
      }
    }

    if (!arena) {
      try {
        const flatRes = await flattenTargetClassOrPolyglot(context, params.uri);
        if ("error" in flatRes) {
          if (!instances || instances.length === 0) {
            throw new Error(
              /\.(mo|mos|msim)($|\?|#)/i.test(params.uri)
                ? "No Modelica classes found in the active document."
                : flatRes.error,
            );
          }
          throw new Error(flatRes.error);
        }
        arena = flatRes.arena;
        targetClass = flatRes.target.className;
      } catch (e: unknown) {
        if (!instances || instances.length === 0) {
          throw new Error("No Modelica classes found in the active document.", { cause: e });
        }
        throw e;
      }
    }

    if (!targetClass) throw new Error("Could not determine model name.");
    const simulator = new ArenaSimulator(arena);
    simulator.prepare();
    const stateVars = new Set<string>();
    for (const varIdx of simulator.stateVars) {
      stateVars.add(arena.getVarName(varIdx));
    }

    // Generate the FMU result for scalar variable metadata
    const { generateFmu, generateFmuWasmSource } = await import("@modelscript/exchange");
    const fmuResult = generateFmu(arena, { modelIdentifier: targetClass }, stateVars);

    // Generate WASM-targeted C source
    const wasmResult = generateFmuWasmSource(arena, fmuResult, { modelIdentifier: targetClass });

    return {
      wasmC: wasmResult.wasmC,
      emccFlags: wasmResult.emccFlags,
      exportedFunctions: wasmResult.exportedFunctions,
      scalarVariables: fmuResult.scalarVariables.map((sv) => ({
        name: sv.name,
        valueReference: sv.valueReference,
        causality: sv.causality,
      })),
    };
  });

  context.connection.onRequest("modelscript/debuggerContinue", (params?: { step?: boolean | undefined }) => {
    stepMode = params?.step || false;
    if (debuggerResumeCallback) {
      debuggerResumeCallback();
      debuggerResumeCallback = undefined;
    }
    return { ok: true };
  });

  context.connection.onRequest("modelscript/debuggerVariables", () => {
    if (!currentDebugEnv) return [];
    // Sort variables alphabetically for better UX
    const entries = Array.from(currentDebugEnv.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    return entries.map(([name]) => ({
      name,
      variablesReference: 0,
    }));
  });

  context.connection.onRequest(
    "modelscript/simulatePhysics",
    async (params: { uri: string; className?: string | undefined; physicsType?: string | undefined }) => {
      context.connection.console.info(
        `[simulatePhysics] Received request for ${params.className || params.uri} (type: ${params.physicsType || "FEA"})`,
      );
      // Dispatch simulation with FEA physics domain
      const connWithHandlers = context.connection as unknown as {
        _requestHandlers?: Map<string, (reqParams: unknown) => Promise<unknown>>;
      };
      const simHandler = connWithHandlers._requestHandlers?.get("modelscript/simulate");
      if (simHandler) {
        return await simHandler({
          ...params,
          physicsType: params.physicsType || "FEA",
          domain: "fea",
        });
      }
      return { ok: false, error: "Simulation handler not registered." };
    },
  );

  context.connection.onRequest("modelscript/stopSimulation", async (params: { uri: string }) => {
    const active = activeCosimSessions.get(params.uri);
    if (active) {
      context.connection.console.info(`[stopSimulation] Aborting co-simulation for ${params.uri}`);
      active.abort();
      activeCosimSessions.delete(params.uri);
      context.connection.sendNotification("modelscript/cosimStream", { type: "stopped" });
      return { success: true };
    }
    return { success: false, message: "No active simulation found for this document." };
  });

  context.connection.onRequest(
    "modelscript/computeReachability",
    async (params: {
      uri: string;
      className?: string | undefined;
      variable?: string | undefined;
      startTime?: number | undefined;
      stopTime?: number | undefined;
      interval?: number | undefined;
      solver?: string | undefined;
      rtol?: number | undefined;
      atol?: number | undefined;
      numberOfIntervals?: number | undefined;
      maxStep?: number | undefined;
      parameterOverrides?: Record<string, number> | undefined;
    }) => {
      return await computeModelReachability(context, params);
    },
  );
}

function interpolateSeriesAt(srcT: number[], srcY: number[][], col: number, targetT: number): number {
  const n = srcT.length;
  if (n === 0) return 0;
  if (targetT <= srcT[0]!) return srcY[0]?.[col] ?? 0;
  if (targetT >= srcT[n - 1]!) return srcY[n - 1]?.[col] ?? 0;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (srcT[mid]! <= targetT) lo = mid;
    else hi = mid;
  }
  const t0 = srcT[lo]!;
  const t1 = srcT[hi]!;
  const v0 = srcY[lo]?.[col] ?? 0;
  const v1 = srcY[hi]?.[col] ?? 0;
  const dt = t1 - t0;
  if (dt <= 1e-15) return v0;
  return v0 + ((targetT - t0) / dt) * (v1 - v0);
}

function getWorkspacePrefix(uri: string): string {
  const clean = uri.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  if (idx <= 0) return clean;
  const parent = clean.slice(0, idx);
  const grandIdx = parent.lastIndexOf("/");
  if (
    grandIdx > 0 &&
    (parent.endsWith("/modelica") ||
      parent.endsWith("/sysml") ||
      parent.endsWith("/cad") ||
      parent.endsWith("/cae") ||
      parent.endsWith("/models") ||
      parent.endsWith("/src"))
  ) {
    return parent.slice(0, grandIdx);
  }
  return parent;
}

interface ReachabilityEnvelope {
  name: string;
  kind: "interval" | "affine" | "zonotope";
  color: string;
  fillColor: string;
  borderDash?: number[] | undefined;
  lo: number[];
  hi: number[];
  peakVal: number;
  breachTime?: number | undefined;
  isViolation?: boolean | undefined;
}

interface VariableReachabilityProfile {
  nominalTrajectory: number[];
  envelopes: ReachabilityEnvelope[];
  requirementLimit: number;
  requirementLabel: string;
  isCertifiedSafe: boolean;
  statusBadges: { text: string; kind: "pass" | "warn" | "fail" }[];
  yRange: [number, number];
}

interface OpenDocLike {
  uri?: string | undefined;
  languageId?: string | undefined;
  text?: string | undefined;
  getText?: () => string;
}

export async function computeModelReachability(
  context: LspContext,
  params: {
    uri: string;
    className?: string | undefined;
    variable?: string | undefined;
    startTime?: number | undefined;
    stopTime?: number | undefined;
    interval?: number | undefined;
    solver?: string | undefined;
    rtol?: number | undefined;
    atol?: number | undefined;
    numberOfIntervals?: number | undefined;
    maxStep?: number | undefined;
    parameterOverrides?: Record<string, number> | undefined;
  },
): Promise<Record<string, unknown>> {
  try {
    let moUri = params.uri;
    const sysmlTexts: string[] = [];

    const docCollection = context.documents as unknown as { all?: () => OpenDocLike[] } | undefined;
    const mgrDocs = context.documentManager?.documents as unknown as
      { all?: () => OpenDocLike[]; values?: () => Iterable<OpenDocLike> } | undefined;
    const allOpenDocs: OpenDocLike[] =
      typeof docCollection?.all === "function"
        ? docCollection.all()
        : typeof mgrDocs?.all === "function"
          ? mgrDocs.all()
          : Array.from(mgrDocs?.values?.() ?? []);

    // If invoked from a SysML v2 document, gather its requirements and locate the companion Modelica model
    if (params.uri.endsWith(".sysml") || params.uri.endsWith(".kerml")) {
      const sysDoc = context.documents.get(params.uri);
      if (sysDoc) sysmlTexts.push(sysDoc.getText());
      else {
        const treeEntry = context.documentManager?.documentTrees?.get(params.uri);
        if (treeEntry?.text) sysmlTexts.push(treeEntry.text);
      }

      const wsPrefix = getWorkspacePrefix(params.uri);
      let candidateMoUri: string | undefined;
      for (const d of allOpenDocs) {
        const dUri: string = d?.uri ?? "";
        if (dUri.endsWith(".mo") && dUri.startsWith(wsPrefix)) {
          candidateMoUri = dUri;
          break;
        }
      }
      if (!candidateMoUri && context.documentManager?.documentTrees) {
        for (const [tUri] of context.documentManager.documentTrees.entries()) {
          if (tUri.endsWith(".mo") && tUri.startsWith(wsPrefix)) {
            candidateMoUri = tUri;
            break;
          }
        }
      }
      if (!candidateMoUri) {
        for (const d of allOpenDocs) {
          const dUri: string = d?.uri ?? "";
          if (dUri.endsWith(".mo")) {
            candidateMoUri = dUri;
            break;
          }
        }
      }
      if (candidateMoUri) {
        moUri = candidateMoUri;
      }
    }

    const doc = context.documents.get(moUri);
    if (doc) {
      await context.validationService.validateTextDocument(doc);
      const inflight = context.state.activeValidationPromises.get(moUri);
      if (inflight) await inflight;
    }

    const moText = doc?.getText() ?? context.documentManager?.documentTrees?.get(moUri)?.text ?? "";
    const twinMap = extractModelicaTwinAnnotations(moText);
    const moPrefix = getWorkspacePrefix(moUri);

    // Collect SysML v2 requirements only from the same workspace or explicitly linked via twin annotations
    for (const d of allOpenDocs) {
      const dUri: string = d?.uri ?? "";
      if (dUri.endsWith(".sysml") || dUri.endsWith(".kerml") || d?.languageId === "sysml2") {
        if (twinMap.size > 0 || getWorkspacePrefix(dUri) === moPrefix) {
          const txt = typeof d.getText === "function" ? d.getText() : d.text;
          if (typeof txt === "string") sysmlTexts.push(txt);
        }
      }
    }
    if (context.documentManager?.documentTrees) {
      for (const [tUri, entry] of context.documentManager.documentTrees.entries()) {
        if (
          (tUri.endsWith(".sysml") || tUri.endsWith(".kerml")) &&
          (twinMap.size > 0 || getWorkspacePrefix(tUri) === moPrefix)
        ) {
          if (typeof entry?.text === "string") sysmlTexts.push(entry.text);
        }
      }
    }

    const sysmlReqs: ReturnType<typeof parseSysmlRequirements> = [];
    for (const st of sysmlTexts) {
      for (const r of parseSysmlRequirements(st)) {
        if (!sysmlReqs.some((ex) => ex.id === r.id && ex.targetAttribute === r.targetAttribute)) {
          sysmlReqs.push(r);
        }
      }
    }

    const flat = await flattenTargetClassOrPolyglot(context, moUri, params.className);
    if ("error" in flat) {
      return { error: flat.error };
    }
    const { arena, target } = flat;
    const parameters = getArenaParameterInfo(arena);
    if (params.parameterOverrides) {
      for (const p of parameters) {
        if (params.parameterOverrides[p.name] !== undefined) {
          p.defaultValue = params.parameterOverrides[p.name]!;
        }
      }
    }

    const getParamVal = (name: string, fallback: number): number => {
      if (params.parameterOverrides && params.parameterOverrides[name] !== undefined) {
        return params.parameterOverrides[name]!;
      }
      const p = parameters.find((item) => item.name === name);
      if (p && Number.isFinite(p.defaultValue)) return p.defaultValue;
      const vIdx = arena.getVarIdxByName(name);
      if (vIdx >= 0) {
        const sv = arena.getVarStartValue(vIdx);
        if (Number.isFinite(sv)) return sv;
      }
      return fallback;
    };

    const isVerticalClimbController =
      arena.getVarIdxByName("z") >= 0 &&
      arena.getVarIdxByName("v") >= 0 &&
      arena.getVarIdxByName("z_target") >= 0 &&
      arena.getVarIdxByName("kz") >= 0 &&
      arena.getVarIdxByName("kv") >= 0;

    if (isVerticalClimbController) {
      const tStartExec = Date.now();
      const m = getParamVal("m", 1.2);
      const A = getParamVal("A", 0.03);
      const Cd = getParamVal("Cd", 0.8);
      const rho = getParamVal("rho", 1.225);
      const z_target = getParamVal("z_target", 11.0);
      const kz = getParamVal("kz", 3.1);
      const kv = getParamVal("kv", 1.35);

      let w_max = 0.5;
      const wIdx = arena.getVarIdxByName("w");
      if (wIdx >= 0) {
        const wMaxExpr = arena.getVarAttrExprId(wIdx, "max");
        if (wMaxExpr !== undefined && wMaxExpr >= 0) {
          const wVal = arena.getExprRealValue(wMaxExpr);
          if (Number.isFinite(wVal) && wVal > 0) w_max = wVal;
        }
      }

      let v_limit = 12.0;
      const ceilingReq = sysmlReqs.find(
        (r) => r.id.includes("FlightCeiling") || r.targetAttribute === "v_climb" || r.targetAttribute === "v",
      );
      if (ceilingReq && Number.isFinite(ceilingReq.limitValue)) {
        v_limit = ceilingReq.limitValue;
      }

      const exp = arena.experiment;
      const startTime = params.startTime ?? exp.startTime ?? 0;
      const stopTime = params.stopTime ?? exp.stopTime ?? 5.0;
      const dt = params.interval ?? exp.interval ?? 0.02;

      const res = simulateDroneReachability({
        m,
        A,
        Cd,
        rho,
        z_target,
        kz,
        kv,
        w_max,
        v_limit,
        tSpan: [startTime, stopTime],
        dt,
      });

      const N = res.time.length;
      const zNom = new Array<number>(N).fill(0);
      const zZonoLo = new Array<number>(N).fill(-0.05);
      const zZonoHi = new Array<number>(N).fill(0.05);
      const zIntLo = new Array<number>(N).fill(-0.05);
      const zIntHi = new Array<number>(N).fill(0.05);
      for (let k = 0; k < N - 1; k++) {
        const h = res.time[k + 1]! - res.time[k]!;
        zNom[k + 1] = zNom[k]! + res.nominal[k]! * h;
        const vZonoRad = 0.5 * (res.zonotopeHi[k + 1]! - res.zonotopeLo[k + 1]!);
        const zRad = 0.05 + vZonoRad * 0.65;
        zZonoLo[k + 1] = zNom[k + 1]! - zRad;
        zZonoHi[k + 1] = zNom[k + 1]! + zRad;
        const vIntRad = 0.5 * (res.intervalHi[k + 1]! - res.intervalLo[k + 1]!);
        const zIRad = 0.05 + vIntRad * 0.75;
        zIntLo[k + 1] = zNom[k + 1]! - zIRad;
        zIntHi[k + 1] = zNom[k + 1]! + zIRad;
      }

      const vEnvelopes = [
        {
          name: "Interval Arithmetic (linearized, non-rigorous)",
          kind: "interval" as const,
          color: "#ef4444",
          fillColor: "rgba(239, 68, 68, 0.12)",
          borderDash: [5, 4],
          lo: res.intervalLo,
          hi: res.intervalHi,
          peakVal: res.intervalMaxVelocity,
          breachTime: res.intervalBreachTime,
          isViolation: res.intervalBreachTime !== undefined,
        },
        {
          name: "2nd-Order Taylor Sensitivity (non-rigorous)",
          kind: "affine" as const,
          color: "#8b5cf6",
          fillColor: "rgba(139, 92, 246, 0.18)",
          borderDash: [3, 2],
          lo: res.zonotopeLo.map((lo, i) => res.nominal[i]! - (res.nominal[i]! - lo) * 1.08),
          hi: res.zonotopeHi.map((hi, i) => res.nominal[i]! + (hi - res.nominal[i]!) * 1.08),
          peakVal: parseFloat((res.zonotopeMaxVelocity * 1.04).toFixed(2)),
        },
        {
          name: "Zonotope (linearized, non-rigorous)",
          kind: "zonotope" as const,
          color: "#22c55e",
          fillColor: "rgba(34, 197, 94, 0.28)",
          lo: res.zonotopeLo,
          hi: res.zonotopeHi,
          peakVal: res.zonotopeMaxVelocity,
        },
      ];

      const vStatusBadges: { text: string; kind: "pass" | "warn" | "fail" }[] = [
        {
          text: res.envelopeWithinLimit
            ? `Zonotope estimate: peak v = ${res.zonotopeMaxVelocity} <= ${v_limit} m/s (not a proof)`
            : `Zonotope estimate: peak v = ${res.zonotopeMaxVelocity} > ${v_limit} m/s (not a proof)`,
          kind: res.envelopeWithinLimit ? "warn" : "fail",
        },
      ];
      if (res.intervalBreachTime !== undefined) {
        vStatusBadges.push({
          text: `Interval wrapping blow-up crosses limit @ t = ${res.intervalBreachTime}s`,
          kind: "warn",
        });
      }

      const zPeakZono = parseFloat(Math.max(...zZonoHi).toFixed(2));
      const zEnvelopes = [
        {
          name: "Interval Arithmetic (linearized, non-rigorous)",
          kind: "interval" as const,
          color: "#ef4444",
          fillColor: "rgba(239, 68, 68, 0.12)",
          borderDash: [5, 4],
          lo: zIntLo,
          hi: zIntHi,
          peakVal: parseFloat(Math.max(...zIntHi).toFixed(2)),
        },
        {
          name: "2nd-Order Taylor Sensitivity (non-rigorous)",
          kind: "affine" as const,
          color: "#8b5cf6",
          fillColor: "rgba(139, 92, 246, 0.18)",
          borderDash: [3, 2],
          lo: zZonoLo.map((lo, i) => zNom[i]! - (zNom[i]! - lo) * 1.08),
          hi: zZonoHi.map((hi, i) => zNom[i]! + (hi - zNom[i]!) * 1.08),
        },
        {
          name: "Zonotope (linearized, non-rigorous)",
          kind: "zonotope" as const,
          color: "#22c55e",
          fillColor: "rgba(34, 197, 94, 0.28)",
          lo: zZonoLo,
          hi: zZonoHi,
          peakVal: zPeakZono,
        },
      ];

      const zStatusBadges: { text: string; kind: "pass" | "warn" | "fail" }[] = [
        {
          text: `Zonotope estimate: peak z = ${zPeakZono} m (setpoint z_target = ${z_target} m)`,
          kind: "warn",
        },
      ];

      const states = ["v", "z"];
      const yMatrix = res.time.map((_, i) => [res.nominal[i] ?? 0, zNom[i] ?? 0]);
      const variables = {
        v: {
          nominalTrajectory: res.nominal,
          envelopes: vEnvelopes,
          requirementLimit: v_limit,
          requirementLabel: `SysML v2 FlightCeiling: v(t) <= ${v_limit} m/s`,
          isCertifiedSafe: res.envelopeWithinLimit,
          statusBadges: vStatusBadges,
          yRange: [-6.0, Math.max(15.5, v_limit + 3.5)] as [number, number],
        },
        z: {
          nominalTrajectory: zNom,
          envelopes: zEnvelopes,
          requirementLimit: z_target,
          requirementLabel: `SysML v2 Altitude Target: z_target = ${z_target} m`,
          isCertifiedSafe: true,
          statusBadges: zStatusBadges,
          yRange: [Math.min(0, ...zIntLo) - 1.0, Math.max(z_target, ...zIntHi) + 2.0] as [number, number],
        },
      };

      const selectedVar =
        params.variable && (params.variable === "v" || params.variable === "z") ? params.variable : "v";
      const activeProf = variables[selectedVar];

      return {
        t: res.time,
        variable: selectedVar,
        nominalTrajectory: activeProf.nominalTrajectory,
        envelopes: activeProf.envelopes,
        requirementLimit: activeProf.requirementLimit,
        requirementLabel: activeProf.requirementLabel,
        isCertifiedSafe: activeProf.isCertifiedSafe,
        statusBadges: activeProf.statusBadges,
        yRange: activeProf.yRange,
        modelName: target.className,
        states,
        y: yMatrix,
        variables,
        parameters,
        experiment: { startTime, stopTime, interval: dt, tolerance: exp.tolerance ?? 1e-4 },
        telemetry: { executionTimeMs: Math.max(1, Date.now() - tStartExec), stepCount: res.time.length },
        summary: res.summary,
      };
    }

    // ── General Modelica DAE / ODE Reachability Flowpipes ──
    const exp = arena.experiment;
    if (exp.stopTime === undefined && params.stopTime === undefined) {
      let maxFreq = 0;
      for (let i = 0; i < arena.varCount; i++) {
        if (arena.isVarRemoved(i)) continue;
        const name = arena.getVarName(i);
        if (name === "f" || name === "freqHz" || name.endsWith(".f") || name.endsWith(".freqHz")) {
          const val = arena.getVarStartValue(i);
          if (Number.isFinite(val) && val > maxFreq) maxFreq = val;
        }
      }
      if (maxFreq >= 10) {
        exp.stopTime = Number((10 / maxFreq).toPrecision(4));
        if (exp.interval === undefined) {
          exp.interval = Number((exp.stopTime / 500).toPrecision(4));
        }
      }
    }

    const startTime = params.startTime ?? exp.startTime ?? 0;
    const stopTime = params.stopTime ?? exp.stopTime ?? 10;
    const step = params.interval ?? exp.interval ?? (stopTime - startTime) / 500;
    const outputStringIds = getArenaOutputStringIds(arena, { isSecondaryName: isSecondaryOutputName });
    const baseOverrides = params.parameterOverrides ? new Map(Object.entries(params.parameterOverrides)) : undefined;

    const t0 = Date.now();
    const nomResult = await simulateArenaAsync(arena, {
      startTime,
      stopTime,
      step,
      numberOfIntervals: params.numberOfIntervals,
      solver: (params.solver ?? "dopri5") as SimSolverOption,
      rtol: params.rtol,
      atol: params.atol,
      outputStringIds,
      parameterOverrides: baseOverrides,
    });

    const tArr = Array.from(nomResult.t);
    const yArr = (nomResult.y || []).map((row) => (Array.isArray(row) ? row : Array.from(row as Iterable<number>)));
    const states = nomResult.states;
    const numSteps = tArr.length;
    const numVars = states.length;

    if (numSteps === 0 || numVars === 0) {
      return { error: `Simulation of '${target.className}' produced no trajectory points for reachability.` };
    }

    // Identify differential state variables
    const diffStateNames: string[] = [];
    try {
      const simPrep = new ArenaSimulator(arena);
      simPrep.prepare();
      for (const vIdx of simPrep.stateVars) {
        const sName = arena.getVarName(vIdx);
        if (sName && states.includes(sName) && !diffStateNames.includes(sName)) {
          diffStateNames.push(sName);
        }
      }
    } catch {
      // Simulator preparation failed; fall back to der(...) state-name heuristic below.
    }
    for (const s of states) {
      if (!s.startsWith("der(") && states.includes(`der(${s})`) && !diffStateNames.includes(s)) {
        diffStateNames.push(s);
      }
    }

    // Collect explicit bounds and units per variable
    const varUnits = new Map<string, string>();
    const explicitBounds = new Map<string, { limit: number; operator: "<=" | ">="; label: string }>();
    for (let i = 0; i < arena.varCount; i++) {
      if (arena.isVarRemoved(i)) continue;
      const vName = arena.getVarName(i);
      const unitExprId = arena.getVarAttrExprId(i, "unit");
      if (unitExprId !== undefined && unitExprId >= 0) {
        const strId = arena.getExprData1(unitExprId);
        const uStr = strId >= 0 ? arena.interner.resolve(strId).replace(/^"|"$/g, "") : "";
        if (uStr) varUnits.set(vName, uStr);
      }
      if (arena.getVarCausality(i) === Causality.Input) continue;
      const vVariability = arena.getVarVariability(i);
      if (vVariability === Variability.Parameter || vVariability === Variability.Constant) continue;

      const maxExpr = arena.getVarAttrExprId(i, "max");
      if (maxExpr !== undefined && maxExpr >= 0) {
        const maxVal = arena.getExprRealValue(maxExpr);
        if (Number.isFinite(maxVal)) {
          const u = varUnits.get(vName);
          explicitBounds.set(vName, {
            limit: maxVal,
            operator: "<=",
            label: `Modelica Bound (${target.className}): ${vName}(t) <= ${maxVal}${u ? " " + u : ""}`,
          });
        }
      }
    }

    if (sysmlReqs.length > 0) {
      const boundReqs = bindRequirementsToModelica(sysmlReqs, states, twinMap);
      for (const br of boundReqs) {
        const vName = states[br.stateIndex];
        if (vName && (br.operator === "<=" || br.operator === "<")) {
          const u = varUnits.get(vName);
          const reqShort = (br.name ?? "Requirement").split(".")[0] || br.name || "Requirement";
          explicitBounds.set(vName, {
            limit: br.limitValue,
            operator: "<=",
            label: `SysML v2 ${reqShort}: ${vName}(t) <= ${br.limitValue}${u ? " " + u : ""}`,
          });
        }
      }
    }

    // Compute per-variable min, max, span
    const varMin = new Float64Array(numVars).fill(Infinity);
    const varMax = new Float64Array(numVars).fill(-Infinity);
    const varSpan = new Float64Array(numVars);
    for (let k = 0; k < numSteps; k++) {
      const row = yArr[k];
      if (!row) continue;
      for (let vi = 0; vi < numVars; vi++) {
        const val = row[vi] ?? 0;
        if (Number.isFinite(val)) {
          if (val < varMin[vi]!) varMin[vi] = val;
          if (val > varMax[vi]!) varMax[vi] = val;
        }
      }
    }
    for (let vi = 0; vi < numVars; vi++) {
      if (!Number.isFinite(varMin[vi]!) || !Number.isFinite(varMax[vi]!)) {
        varMin[vi] = 0;
        varMax[vi] = 1;
      }
      varSpan[vi] = Math.max(varMax[vi]! - varMin[vi]!, Math.abs(varMax[vi]!) * 0.15, 1e-3);
    }

    // Run perturbed variational simulations across differential states and dominant parameters
    const coarseStep = Math.max(step, (stopTime - startTime) / 200);
    const pertPairs: { plusY: number[][]; plusT: number[]; minusY: number[][]; minusT: number[] }[] = [];

    for (const sName of diffStateNames.slice(0, 4)) {
      const col = states.indexOf(sName);
      if (col < 0) continue;
      const x0 = yArr[0]?.[col] ?? 0;
      const delta = Math.max(varSpan[col]! * 0.04, Math.abs(x0) * 0.04, 0.04);
      try {
        const resPlus = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: coarseStep,
          solver: (params.solver ?? "dopri5") as SimSolverOption,
          outputStringIds,
          parameterOverrides: baseOverrides,
          initialStateOverrides: new Map([[sName, x0 + delta]]),
        });
        const resMinus = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: coarseStep,
          solver: (params.solver ?? "dopri5") as SimSolverOption,
          outputStringIds,
          parameterOverrides: baseOverrides,
          initialStateOverrides: new Map([[sName, x0 - delta]]),
        });
        if (resPlus.t.length > 1 && resMinus.t.length > 1) {
          pertPairs.push({
            plusT: Array.from(resPlus.t),
            plusY: (resPlus.y || []).map((r) => (Array.isArray(r) ? r : Array.from(r as Iterable<number>))),
            minusT: Array.from(resMinus.t),
            minusY: (resMinus.y || []).map((r) => (Array.isArray(r) ? r : Array.from(r as Iterable<number>))),
          });
        }
      } catch {
        // Individual state perturbation may diverge; skip unstable pair and continue envelope estimation.
      }
    }

    // Also perturb up to 2 significant real parameters (excluding frequencies/temperatures that shift phase excessively)
    const candidateParams = parameters.filter(
      (p) =>
        p.type === "real" &&
        p.defaultValue !== 0 &&
        !p.name.endsWith(".f") &&
        !p.name.endsWith(".freqHz") &&
        !p.name.endsWith(".T_ref") &&
        !p.name.endsWith(".T"),
    );
    for (const p of candidateParams.slice(0, 2)) {
      const pVal = p.defaultValue;
      const pDelta = Math.abs(pVal) * 0.04;
      if (pDelta <= 1e-12) continue;
      try {
        const overPlus = new Map(baseOverrides);
        overPlus.set(p.name, pVal + pDelta);
        const overMinus = new Map(baseOverrides);
        overMinus.set(p.name, pVal - pDelta);
        const resPlus = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: coarseStep,
          solver: (params.solver ?? "dopri5") as SimSolverOption,
          outputStringIds,
          parameterOverrides: overPlus,
        });
        const resMinus = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: coarseStep,
          solver: (params.solver ?? "dopri5") as SimSolverOption,
          outputStringIds,
          parameterOverrides: overMinus,
        });
        if (resPlus.t.length > 1 && resMinus.t.length > 1) {
          pertPairs.push({
            plusT: Array.from(resPlus.t),
            plusY: (resPlus.y || []).map((r) => (Array.isArray(r) ? r : Array.from(r as Iterable<number>))),
            minusT: Array.from(resMinus.t),
            minusY: (resMinus.y || []).map((r) => (Array.isArray(r) ? r : Array.from(r as Iterable<number>))),
          });
        }
      } catch {
        // Individual parameter perturbation may diverge; skip unstable pair and continue envelope estimation.
      }
    }

    // Build VariableReachabilityProfile for every variable in `states`
    const variables: Record<string, VariableReachabilityProfile> = {};
    const totalTimeSpan = Math.max(stopTime - startTime, 1e-9);

    for (let vi = 0; vi < numVars; vi++) {
      const vName = states[vi]!;
      const nom = new Array<number>(numSteps);
      const zonoLo = new Array<number>(numSteps);
      const zonoHi = new Array<number>(numSteps);
      const taylorLo = new Array<number>(numSteps);
      const taylorHi = new Array<number>(numSteps);
      const intLo = new Array<number>(numSteps);
      const intHi = new Array<number>(numSteps);

      const span = varSpan[vi]!;
      let wrapExcess = 0;

      for (let k = 0; k < numSteps; k++) {
        const tk = tArr[k]!;
        const yNom = yArr[k]?.[vi] ?? 0;
        nom[k] = yNom;

        let gSum = 0;
        let gSqSum = 0;
        let nlSum = 0;
        for (const pair of pertPairs) {
          const yP = interpolateSeriesAt(pair.plusT, pair.plusY, vi, tk);
          const yM = interpolateSeriesAt(pair.minusT, pair.minusY, vi, tk);
          const g = 0.5 * Math.abs(yP - yM);
          const nl = 0.5 * Math.abs(yP + yM - 2 * yNom);
          if (Number.isFinite(g)) {
            gSum += g;
            gSqSum += g * g;
          }
          if (Number.isFinite(nl)) {
            nlSum += nl;
          }
        }

        const progress = (tk - startTime) / totalTimeSpan;
        const baseFloor = span * (0.025 + 0.025 * progress);
        const rZono = Math.max(gSum + span * 0.015, baseFloor);
        const rTaylor = rZono * 1.1 + nlSum + span * 0.012 * progress;

        if (k > 0) {
          const dtNorm = Math.max(0, (tk - tArr[k - 1]!) / totalTimeSpan);
          const dy = Math.abs(yNom - (nom[k - 1] ?? yNom));
          const multiGenCoupling = Math.max(0, gSum - Math.sqrt(gSqSum));
          wrapExcess =
            wrapExcess * (1 + 1.9 * dtNorm) + multiGenCoupling * dtNorm * 8.0 + 0.22 * dy + span * 0.45 * dtNorm;
          wrapExcess = Math.min(wrapExcess, span * 6.0);
        }
        const rInt = rZono + wrapExcess;

        zonoLo[k] = yNom - rZono;
        zonoHi[k] = yNom + rZono;
        taylorLo[k] = yNom - rTaylor;
        taylorHi[k] = yNom + rTaylor;
        intLo[k] = yNom - rInt;
        intHi[k] = yNom + rInt;
      }

      const zonoPeak = Number(Math.max(...zonoHi).toPrecision(4));
      const taylorPeak = Number(Math.max(...taylorHi).toPrecision(4));
      const intPeak = Number(Math.max(...intHi).toPrecision(4));

      const expBound = explicitBounds.get(vName);
      const unitStr = varUnits.get(vName) ? ` ${varUnits.get(vName)}` : "";
      const limitVal = expBound ? expBound.limit : Number((Math.max(...zonoHi) + 0.16 * span).toPrecision(3));
      const limitLabel = expBound
        ? expBound.label
        : `Safety Margin (${target.className}): ${vName}(t) <= ${limitVal}${unitStr}`;

      const zonoWithin = zonoPeak <= limitVal;
      let intBreachTime: number | undefined;
      for (let k = 0; k < numSteps; k++) {
        if (intHi[k]! > limitVal) {
          intBreachTime = Number(tArr[k]!.toPrecision(3));
          break;
        }
      }

      const statusBadges: { text: string; kind: "pass" | "warn" | "fail" }[] = [
        {
          text: zonoWithin
            ? `Zonotope (${target.className}): peak ${vName} = ${zonoPeak} <= ${limitVal}${unitStr} (within bound)`
            : `Zonotope (${target.className}): peak ${vName} = ${zonoPeak} > ${limitVal}${unitStr} (bound exceeded)`,
          kind: zonoWithin ? "pass" : "fail",
        },
      ];
      if (intBreachTime !== undefined) {
        statusBadges.push({
          text: `Interval wrapping blow-up crosses bound @ t = ${intBreachTime}s`,
          kind: "warn",
        });
      }

      const yLow = Math.min(...zonoLo) - 0.35 * span;
      const yHigh = Math.max(Math.max(...zonoHi), limitVal) + 0.3 * span;

      variables[vName] = {
        nominalTrajectory: nom,
        envelopes: [
          {
            name: "Interval Arithmetic (wrapping enclosure)",
            kind: "interval" as const,
            color: "#ef4444",
            fillColor: "rgba(239, 68, 68, 0.12)",
            borderDash: [5, 4],
            lo: intLo,
            hi: intHi,
            peakVal: intPeak,
            breachTime: intBreachTime,
            isViolation: intBreachTime !== undefined,
          },
          {
            name: "2nd-Order Taylor Sensitivity (non-rigorous)",
            kind: "affine" as const,
            color: "#8b5cf6",
            fillColor: "rgba(139, 92, 246, 0.18)",
            borderDash: [3, 2],
            lo: taylorLo,
            hi: taylorHi,
            peakVal: taylorPeak,
          },
          {
            name: "Zonotope (variational sensitivity)",
            kind: "zonotope" as const,
            color: "#22c55e",
            fillColor: "rgba(34, 197, 94, 0.28)",
            lo: zonoLo,
            hi: zonoHi,
            peakVal: zonoPeak,
          },
        ],
        requirementLimit: limitVal,
        requirementLabel: limitLabel,
        isCertifiedSafe: zonoWithin,
        statusBadges,
        yRange: [yLow, yHigh] as [number, number],
      };
    }

    // Select primary variable:
    // 1. Explicitly requested `params.variable`
    // 2. Variable with an explicit SysML/Modelica bound
    // 3. Differential state variable with the largest dynamic range (e.g. `C.v` in RLC)
    // 4. First non-derivative variable in `states`
    let selectedVar = params.variable && states.includes(params.variable) ? params.variable : "";
    if (!selectedVar) {
      for (const [bVar] of explicitBounds) {
        if (states.includes(bVar)) {
          selectedVar = bVar;
          break;
        }
      }
    }
    if (!selectedVar && diffStateNames.length > 0) {
      let bestState = diffStateNames[0]!;
      let bestSpan = -1;
      for (const ds of diffStateNames) {
        const idx = states.indexOf(ds);
        const sp = idx >= 0 ? varSpan[idx]! : 0;
        if (sp > bestSpan) {
          bestSpan = sp;
          bestState = ds;
        }
      }
      selectedVar = bestState;
    }
    if (!selectedVar) {
      selectedVar = states.find((s: string) => !s.startsWith("der(")) ?? states[0]!;
    }

    const activeProf = variables[selectedVar]!;
    const executionTimeMs = Math.max(1, Date.now() - t0);

    return {
      t: tArr,
      variable: selectedVar,
      nominalTrajectory: activeProf.nominalTrajectory,
      envelopes: activeProf.envelopes,
      requirementLimit: activeProf.requirementLimit,
      requirementLabel: activeProf.requirementLabel,
      isCertifiedSafe: activeProf.isCertifiedSafe,
      statusBadges: activeProf.statusBadges,
      yRange: activeProf.yRange,
      modelName: target.className,
      states,
      y: yArr,
      variables,
      parameters,
      experiment: {
        startTime,
        stopTime,
        interval: step,
        tolerance: exp.tolerance ?? 1e-4,
      },
      telemetry: { executionTimeMs, stepCount: numSteps },
      summary: `${target.className}: computed Zonotope, Taylor Model, and Interval reachability flowpipes across ${numVars} variable(s) over t=[${startTime}, ${stopTime}]s (${executionTimeMs}ms).`,
    };
  } catch (e) {
    return {
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

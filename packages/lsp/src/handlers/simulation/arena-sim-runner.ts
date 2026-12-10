// SPDX-License-Identifier: AGPL-3.0-or-later

import type { verifyCRoutine as VerifyCRoutineFn } from "@modelscript/c";
import type { Orchestrator } from "@modelscript/exchange/cosim";
import { isSecondaryOutputName } from "@modelscript/modelica/factory";
import { Interval, type DAEBuilder } from "@modelscript/runtime";
import type { simulateArenaAsync as SimulateArenaAsyncFn } from "@modelscript/simulate";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { LspContext } from "../../lsp-context.js";
import { inferPolyglotFfiLanguage } from "../../services/polyglot-ffi-lang.js";
import type { WorkspacePolyglotFfiVerifier as WorkspacePolyglotFfiVerifierType } from "../../services/polyglot-ffi-verifier.js";
import { dispatchPolyglotSimulation, type PolyglotSimResult } from "../../services/polyglot-sim-dispatcher.js";
import { getArenaOutputStringIds, getArenaParameterInfo, getArenaVariableMetadata } from "../../utils/arena-utils.js";
import { tryRunStandaloneDomainSimulation } from "./domain-simulators.js";
import { buildFmuRegistryForArena } from "./fmu-registry-builder.js";
import { runProcessCosimulation } from "./process-cosim.js";
import { flattenTargetClass } from "./target-resolution.js";
import type { SimSolverOption, SimulateExperimentMeta, SimulateRequestParams, SimulateResponse } from "./types.js";

function buildWorkspaceExternalCallEvaluator(
  context: LspContext,
  verifyCRoutine?: typeof VerifyCRoutineFn,
  VerifierCtor?: typeof WorkspacePolyglotFfiVerifierType,
): ((funcName: string, argIntervals: Interval[]) => Interval | null) | undefined {
  const docEntries = new Map<string, { lang: "c" | "fortran"; text: string }>();
  const collect = (uri: string, text: string) => {
    if (!uri || !text || docEntries.has(uri)) return;
    const lang = inferPolyglotFfiLanguage(uri);
    if (lang === "c" || lang === "fortran") {
      docEntries.set(uri, { lang, text });
    }
  };

  for (const doc of context.documents?.all?.() ?? []) {
    collect(doc.uri, doc.getText());
  }
  const treeMap = (context.documentManager as { documentTrees?: Map<string, { text?: string }> } | undefined)
    ?.documentTrees;
  if (treeMap) {
    for (const [uri, entry] of treeMap.entries()) {
      if (typeof entry?.text === "string") collect(uri, entry.text);
    }
  }
  if (docEntries.size === 0 || !VerifierCtor) return undefined;

  const verifier = new VerifierCtor();
  const cSourcesByFunc = new Map<string, string>();
  for (const { lang, text } of docEntries.values()) {
    if (lang === "c") {
      for (const s of verifier.indexCFile(text)) {
        cSourcesByFunc.set(s.name, text);
      }
    } else {
      verifier.indexFortranFile(text);
    }
  }

  const registry = verifier.getRegistry();
  const widen = (lo: number, hi: number): Interval =>
    new Interval(lo - 1e-15 * (1 + Math.abs(lo)), hi + 1e-15 * (1 + Math.abs(hi)));

  return (funcName: string, argIntervals: Interval[]): Interval | null => {
    const summary = registry.get(funcName) ?? registry.get(funcName.toLowerCase());
    if (!summary) return null;

    // Check parameter precondition intervals before trusting static summary
    for (let i = 0; i < summary.params.length; i++) {
      const reqIv = summary.params[i]?.requiredInterval;
      const argIv = argIntervals[i];
      if (reqIv && argIv && (argIv.lo < reqIv.low || argIv.hi > reqIv.high)) {
        return null;
      }
    }

    // Refine C routines on step-specific finite input intervals when source is available
    const cSource = cSourcesByFunc.get(summary.name) ?? cSourcesByFunc.get(funcName);
    if (
      cSource &&
      argIntervals.length === summary.params.length &&
      argIntervals.every((iv) => Number.isFinite(iv.lo) && Number.isFinite(iv.hi))
    ) {
      try {
        const inputIntervals: Record<string, { min: number; max: number; low: number; high: number }> = {};
        for (let i = 0; i < summary.params.length; i++) {
          const lo = argIntervals[i]!.lo;
          const hi = argIntervals[i]!.hi;
          inputIntervals[summary.params[i]!.name] = { min: lo, max: hi, low: lo, high: hi };
        }
        const refined = verifyCRoutine
          ? (verifyCRoutine(cSource, { inputIntervals }) as {
              summaries?: {
                get(name: string): { returnInterval?: { low: number; high: number; isBottom?(): boolean } } | undefined;
              };
            })
          : undefined;
        const retIv = refined?.summaries?.get(summary.name)?.returnInterval;
        if (retIv && !retIv.isBottom?.() && Number.isFinite(retIv.low) && Number.isFinite(retIv.high)) {
          return widen(retIv.low, retIv.high);
        }
      } catch {
        // Fall through to cached static summary below
      }
    }

    const r = summary.returnInterval;
    if (r && !r.isBottom() && Number.isFinite(r.low) && Number.isFinite(r.high)) {
      return widen(r.low, r.high);
    }
    return null;
  };
}

function buildPolyglotArenaFallback(
  polyglotLoweredArena: DAEBuilder,
  startTime: number,
  stopTime: number,
  effectiveExp: SimulateExperimentMeta,
  t0: number,
): SimulateResponse | null {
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
  if (fallbackStates.length === 0) return null;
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

function emitSimProgress(
  context: LspContext,
  uri: string,
  data: {
    phase: string;
    message: string;
    percent: number;
    completedRuns?: number | undefined;
    totalRuns?: number | undefined;
  },
): void {
  void context.connection.sendNotification("modelscript/simulationProgress", {
    uri,
    ...data,
  });
}

/**
 * Executes a `modelscript/simulate` request after parser initialization and validation.
 */
export async function executeSimulateRequest(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
  activeCosimSessions: Map<string, Orchestrator>,
): Promise<SimulateResponse> {
  try {
    const activeText = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";

    const standaloneResult = await tryRunStandaloneDomainSimulation(context, params, doc, activeText);
    if (standaloneResult) {
      return standaloneResult;
    }

    emitSimProgress(context, params.uri, {
      phase: "flattening",
      message: "Flattening Modelica equations & DAE…",
      percent: 15,
    });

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

    if (target.classKind === "process" || explicitPhysics !== null) {
      return await runProcessCosimulation(context, params, doc, arena, target, explicitPhysics, activeCosimSessions);
    }

    context.connection.console.info(
      `[simulate] Arena active variables: ${(arena as { activeVarCount?: number }).activeVarCount ?? arena.varCount}`,
    );
    context.connection.console.info(`[simulate] Arena equations: ${arena.eqCount}`);

    // A flattened model with zero equations but fatal flattening diagnostics is not a valid DAE:
    // surface the real error instead of silently integrating constant start values ("flat" plots).
    const fatalFlattenDiags = (arena.diagnostics ?? []).filter(
      (d: { severity?: string }) => d.severity === "error",
    ) as { code?: number; message?: string }[];
    if (fatalFlattenDiags.length > 0) {
      const summary = fatalFlattenDiags
        .slice(0, 5)
        .map((d) => `${d.code !== undefined ? `[M${d.code}] ` : ""}${d.message ?? ""}`)
        .join("; ");
      context.connection.console.warn(`[simulate] Flattening diagnostics (${fatalFlattenDiags.length}): ${summary}`);
      if (arena.eqCount === 0) {
        return {
          t: [],
          y: [],
          states: [],
          error: `Cannot simulate '${target.className}': flattening produced no equations. ${summary}`,
        };
      }
    }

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
    const effectiveExp: SimulateExperimentMeta = {
      ...exp,
      startTime,
      stopTime,
      interval: step,
      tolerance: exp.tolerance ?? 1e-4,
      solver: effectiveSolver,
    };

    context.connection.console.info(`[simulate] startTime=${startTime}, stopTime=${stopTime}, step=${step}`);

    const outputStringIds = getArenaOutputStringIds(arena, { isSecondaryName: isSecondaryOutputName });
    emitSimProgress(context, params.uri, {
      phase: "compiling",
      message: "Preparing DAE solver & parameters…",
      percent: 35,
    });
    const { fmuRegistry, fmuLoader } = await buildFmuRegistryForArena(context, arena);
    const t0 = Date.now();
    if (params.ensembleConfig) {
      const modeLabel =
        params.ensembleConfig.mode === "monte-carlo"
          ? "Running Monte Carlo ensemble…"
          : params.ensembleConfig.mode === "reachability"
            ? "Computing reachable tube…"
            : "Running parameter sweep ensemble…";
      const totalRuns = params.ensembleConfig.numSamples ?? params.ensembleConfig.parameters?.[0]?.steps;
      emitSimProgress(context, params.uri, {
        phase: "solving",
        message: modeLabel,
        percent: 45,
        ...(typeof totalRuns === "number" ? { completedRuns: 0, totalRuns } : {}),
      });
      const { runEnsembleArena } = await import("@modelscript/simulate");
      const [verifyCRoutine, VerifierCtor] =
        params.ensembleConfig.mode === "reachability"
          ? await Promise.all([
              import("@modelscript/c").then((m) => m.verifyCRoutine),
              import("../../services/polyglot-ffi-verifier.js").then((m) => m.WorkspacePolyglotFfiVerifier),
            ])
          : [undefined, undefined];
      const externalCall =
        params.ensembleConfig.mode === "reachability"
          ? buildWorkspaceExternalCallEvaluator(context, verifyCRoutine, VerifierCtor)
          : undefined;
      const ensembleResult = await runEnsembleArena(arena, params.ensembleConfig, {
        startTime,
        stopTime,
        step,
        numberOfIntervals: params.numberOfIntervals,
        solver: effectiveSolver,
        rtol: params.rtol,
        atol: params.atol,
        steadyStateOnly: params.steadyStateOnly,
        outputStringIds,
        parameterOverrides: params.parameterOverrides ? new Map(Object.entries(params.parameterOverrides)) : undefined,
        fmuRegistry,
        fmuLoader,
        ...(externalCall ? { externalCall } : {}),
      });

      const nominalY = ensembleResult.t.map((_, ti) =>
        ensembleResult.states.map((s) => ensembleResult.nominal[s]?.[ti] ?? 0),
      );
      const executionTimeMs = Date.now() - t0;
      return {
        t: ensembleResult.t,
        y: nominalY,
        states: ensembleResult.states,
        parameters: getArenaParameterInfo(arena),
        variableMetadata: getArenaVariableMetadata(arena, ensembleResult.states),
        experiment: effectiveExp,
        ...(ensembleResult.sweepResults ? { sweepResults: ensembleResult.sweepResults } : {}),
        ensembleResult,
        telemetry: { executionTimeMs, stepCount: ensembleResult.t.length },
      };
    }
    if (params.sweepConfig) {
      const { parameterName, start, end, steps } = params.sweepConfig;
      const sweepResults: { value: number; y: number[][] }[] = [];
      let baseT: number[] = [];
      let baseStates: string[] = [];

      const { simulateArenaAsync } = await import("@modelscript/simulate");
      for (let i = 0; i < steps; i++) {
        const val = steps > 1 ? start + i * ((end - start) / (steps - 1)) : start;
        emitSimProgress(context, params.uri, {
          phase: "solving",
          message: `Running sweep ${i + 1} / ${steps} (${parameterName} = ${Number(val.toPrecision(4))})…`,
          percent: Math.round(35 + (i / Math.max(1, steps)) * 58),
          completedRuns: i,
          totalRuns: steps,
        });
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
          fmuRegistry,
          fmuLoader,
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

    let result: Awaited<ReturnType<typeof SimulateArenaAsyncFn>>;
    try {
      emitSimProgress(context, params.uri, {
        phase: "solving",
        message: `Integrating transient response (${startTime}s → ${stopTime}s)…`,
        percent: 55,
      });
      const { simulateArenaAsync } = await import("@modelscript/simulate");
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
        parameterOverrides: params.parameterOverrides ? new Map(Object.entries(params.parameterOverrides)) : undefined,
        fmuRegistry,
        fmuLoader,
      });
    } catch (simErr) {
      if (polyglotFallbackResult) {
        return polyglotFallbackResult;
      }
      if (polyglotLoweredArena) {
        const fallback = buildPolyglotArenaFallback(polyglotLoweredArena, startTime, stopTime, effectiveExp, t0);
        if (fallback) return fallback;
      }
      throw simErr;
    }

    emitSimProgress(context, params.uri, {
      phase: "finalizing",
      message: "Formatting trajectories…",
      percent: 95,
    });

    if (polyglotLoweredArena && result.states.length === 0) {
      if (polyglotFallbackResult) {
        return polyglotFallbackResult;
      }
      const fallback = buildPolyglotArenaFallback(polyglotLoweredArena, startTime, stopTime, effectiveExp, t0);
      if (fallback) return fallback;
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
    context.connection.console.error(
      `[simulate] Error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`.slice(0, 1800),
    );
    return {
      t: [],
      y: [],
      states: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

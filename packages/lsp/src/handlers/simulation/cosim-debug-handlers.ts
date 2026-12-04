// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Orchestrator } from "@modelscript/exchange/cosim";
import { Causality, type DAEBuilder } from "@modelscript/runtime";
import type { LspContext } from "../../lsp-context.js";
import { buildFmuRegistryForArena } from "./fmu-registry-builder.js";
import { flattenTargetClassOrPolyglot } from "./target-resolution.js";
import { type CosimSimulatorEntry, pruneSessionMap, type SessionEntry } from "./types.js";

/**
 * Registers step-wise co-simulation, wrapper generation, breakpoint debugging,
 * physics dispatch, and stop-simulation endpoints on the LSP connection.
 */
export function registerCosimAndDebugHandlers(
  context: LspContext,
  activeCosimSessions: Map<string, Orchestrator>,
): void {
  const cosimSimulators = new Map<string, SessionEntry<CosimSimulatorEntry>>();
  const breakpointsMap = new Map<string, { line: number; column?: number | undefined }[]>();
  let debuggerResumeCallback: (() => void) | undefined;
  let currentDebugEnv: Map<string, number> | undefined;
  let stepMode = true;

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

        const [{ fmuRegistry, fmuLoader }, { ArenaSimulator, initializeArenaEnvironment }] = await Promise.all([
          buildFmuRegistryForArena(context, arena),
          import("@modelscript/simulate"),
        ]);
        const sim = new ArenaSimulator(arena);
        if (fmuRegistry) sim.fmuRegistry = fmuRegistry;
        if (fmuLoader) sim.fmuLoader = fmuLoader;
        sim.prepare();
        sim.initializeFmuSubsystems(0, 10, params.stepSize ?? 0.01);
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

        const { generateMultiModelWrapper } = await import("@modelscript/exchange/fmu");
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

        const [{ fmuRegistry, fmuLoader }, { simulateArenaAsync }] = await Promise.all([
          buildFmuRegistryForArena(context, arena),
          import("@modelscript/simulate"),
        ]);
        const result = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step,
          debuggerHook,
          fmuRegistry,
          fmuLoader,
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
}

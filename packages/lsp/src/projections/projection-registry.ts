// SPDX-License-Identifier: AGPL-3.0-or-later

import type { UnifiedWorkspace } from "@modelscript/runtime";

export type ProjectionScope = "full" | "plant";

export interface ProjectedSignalMap {
  /** Human-readable label shown in plots & parity table. */
  label: string;
  /** Variable name emitted by the native domain simulator. */
  nativeSignal: string;
  /** Flattened variable name in the generated Modelica/OpenIPSL DAE. */
  modelicaSignal: string;
  unit?: string | undefined;
  /** Optional linear conversion applied to Modelica value: `modelica * scale + offset`. */
  scale?: number | undefined;
  offset?: number | undefined;
  /** Optional key into `traceMap` linking this signal to its declaration in the generated `.mo`. */
  traceKey?: string | undefined;
}

export interface ProjectionDisturbanceSpec {
  faultBus?: number | undefined;
  faultStartSec?: number | undefined;
  faultClearSec?: number | undefined;
  faultSusceptancePu?: number | undefined;
}

export interface ModelicaProjectionResult {
  filename: string;
  modelName: string;
  source: string;
  requiredLibraries: string[];
  signalMap: ProjectedSignalMap[];
  traceMap?: Record<string, { startLine: number; endLine: number }> | undefined;
  /** Optional opaque context passed to `runNativeSimulation` (e.g. equivalent SMIB case). */
  nativeContext?: unknown;
}

export interface NativeSimulationSample {
  t: number[];
  states: string[];
  /** Time-major rows `y[tIdx][stateIdx]`. */
  y: number[][];
  executionTimeMs: number;
  error?: string | undefined;
}

export interface ProjectionContext {
  uri: string;
  text: string;
  workspaceFiles: Map<string, string>;
  unifiedWorkspace?: UnifiedWorkspace | undefined;
  options?:
    | {
        scope?: ProjectionScope | undefined;
        focusBus?: number | undefined;
        stopTime?: number | undefined;
        timeStep?: number | undefined;
        disturbance?: ProjectionDisturbanceSpec | undefined;
      }
    | undefined;
}

export interface ModelicaProjectionProvider {
  languageId: string;
  targetName: string;
  supportsParity: boolean;
  project(ctx: ProjectionContext): Promise<ModelicaProjectionResult>;
  /**
   * Optional specialized native simulation runner aligned with `project()`
   * (e.g. running the identical SMIB equivalent when `scope === "plant"`).
   */
  runNativeSimulation?(ctx: ProjectionContext, projected: ModelicaProjectionResult): Promise<NativeSimulationSample>;
}

const providersByLanguage = new Map<string, ModelicaProjectionProvider[]>();
let defaultsRegistered = false;

export function registerModelicaProjectionProvider(provider: ModelicaProjectionProvider): void {
  const key = provider.languageId.trim().toLowerCase();
  const list = providersByLanguage.get(key) ?? [];
  const existingIdx = list.findIndex((p) => p.targetName === provider.targetName);
  if (existingIdx >= 0) {
    list[existingIdx] = provider;
  } else {
    list.push(provider);
  }
  providersByLanguage.set(key, list);
}

function ensureDefaultProjectionProviders(): void {
  if (defaultsRegistered) return;
  defaultsRegistered = true;

  // 1. PSS/E (.raw / .dyr) -> OpenIPSL 3.1.0
  registerModelicaProjectionProvider({
    languageId: "psse",
    targetName: "OpenIPSL 3.1.0",
    supportsParity: true,
    async project(ctx) {
      const { getMergedPsseCase, parseDyr, parseRaw, projectPsseToOpenIpsl } = await import("@modelscript/psse");
      let psseCase = ctx.unifiedWorkspace
        ? getMergedPsseCase(ctx.unifiedWorkspace, ctx.uri, ctx.text)
        : parseRaw(ctx.text);

      // Also merge any open .dyr companion files if not already attached via UnifiedWorkspace
      if (!psseCase.dyr) {
        const dyrTexts: string[] = [];
        for (const [fUri, fText] of ctx.workspaceFiles.entries()) {
          if (/\.dyr($|\?|#)/i.test(fUri) && fText.trim()) {
            dyrTexts.push(fText);
          }
        }
        if (dyrTexts.length > 0) {
          psseCase = { ...psseCase, dyr: parseDyr(dyrTexts.join("\n")) };
        }
      }

      const baseTitle =
        ctx.uri
          .split("/")
          .pop()
          ?.replace(/\.[^.]+$/, "") || psseCase.title1;

      const proj = projectPsseToOpenIpsl(psseCase, {
        modelName: baseTitle,
        scope: ctx.options?.scope ?? "full",
        focusBus: ctx.options?.focusBus,
        disturbance: ctx.options?.disturbance,
      });

      return {
        filename: proj.filename,
        modelName: proj.modelName,
        source: proj.source,
        requiredLibraries: proj.requiredLibraries,
        signalMap: proj.signalMap,
        traceMap: proj.traceMap,
        nativeContext: {
          effectiveCase: proj.effectiveCase,
          faultBus: proj.faultBus,
          faultStartSec: proj.faultStartSec,
          faultClearSec: proj.faultClearSec,
        },
      };
    },
    async runNativeSimulation(ctx, projected) {
      const t0 = Date.now();
      const { simulatePsseTransient } = await import("@modelscript/psse");
      const nativeCtx = projected.nativeContext as
        | {
            effectiveCase: Parameters<typeof simulatePsseTransient>[0];
            faultBus: number;
            faultStartSec: number;
            faultClearSec: number;
          }
        | undefined;
      if (!nativeCtx?.effectiveCase) {
        return { t: [], states: [], y: [], executionTimeMs: 0, error: "Missing effective PSS/E case for simulation." };
      }

      const stopTime = ctx.options?.stopTime ?? 5.0;
      const timeStep = ctx.options?.timeStep ?? 0.01;
      const simRes = simulatePsseTransient(nativeCtx.effectiveCase, {
        stopTime,
        timeStep,
        faultBus: ctx.options?.disturbance?.faultBus ?? nativeCtx.faultBus,
        faultStartSec: ctx.options?.disturbance?.faultStartSec ?? nativeCtx.faultStartSec,
        faultClearSec: ctx.options?.disturbance?.faultClearSec ?? nativeCtx.faultClearSec,
        faultSusceptancePu: ctx.options?.disturbance?.faultSusceptancePu ?? 4.0,
      });

      const nT = simRes.t.length;
      const nS = simRes.states.length;
      const yRows: number[][] = new Array(nT);
      for (let ti = 0; ti < nT; ti++) {
        const row = new Array<number>(nS);
        for (let si = 0; si < nS; si++) {
          row[si] = simRes.y[si]?.[ti] ?? 0;
        }
        yRows[ti] = row;
      }

      return {
        t: simRes.t,
        states: simRes.states,
        y: yRows,
        executionTimeMs: Date.now() - t0,
      };
    },
  });

  // 2. CGMES (CIM RDF/XML) -> OpenIPSL 3.1.0
  registerModelicaProjectionProvider({
    languageId: "cgmes",
    targetName: "OpenIPSL 3.1.0",
    supportsParity: false,
    async project(ctx) {
      const { cgmesToModelica, parseCgmesRdf } = await import("@modelscript/cgmes");
      const model = parseCgmesRdf(ctx.text);
      const baseTitle =
        ctx.uri
          .split("/")
          .pop()
          ?.replace(/\.[^.]+$/, "") || "CgmesGrid";
      const modelName = baseTitle.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[0-9]/, "_$&") || "CgmesGrid";
      const source = cgmesToModelica(model, { modelName, useOpenIpsl: true, openIpslVersion: "3.1.0" });
      return {
        filename: `${modelName}.openipsl.mo`,
        modelName,
        source,
        requiredLibraries: ["Modelica", "OpenIPSL"],
        signalMap: [],
      };
    },
  });

  // 3. DIgSILENT PowerFactory -> OpenIPSL 3.1.0
  registerModelicaProjectionProvider({
    languageId: "powerfactory",
    targetName: "OpenIPSL 3.1.0",
    supportsParity: false,
    async project(ctx) {
      const { parsePowerFactoryText, powerFactoryToModelica } = await import("@modelscript/powerfactory");
      const baseTitle =
        ctx.uri
          .split("/")
          .pop()
          ?.replace(/\.[^.]+$/, "") || "PowerFactoryGrid";
      const modelName = baseTitle.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[0-9]/, "_$&") || "PowerFactoryGrid";
      const pfModel = parsePowerFactoryText(ctx.text, modelName);
      const source = powerFactoryToModelica(pfModel, { modelName, openIpslVersion: "3.1.0" });
      return {
        filename: `${modelName}.openipsl.mo`,
        modelName,
        source,
        requiredLibraries: ["Modelica", "OpenIPSL"],
        signalMap: [],
      };
    },
  });

  // 4. EPANET -> Modelica.Fluid 4.1.0
  registerModelicaProjectionProvider({
    languageId: "epanet",
    targetName: "Modelica.Fluid 4.1.0",
    supportsParity: true,
    async project(ctx) {
      const { parseInp, epanetToModelica, skeletonizeNetwork } = await import("@modelscript/epanet");
      const net = parseInp(ctx.text);
      const targetNet = net.pipes.length > 80 ? skeletonizeNetwork(net).network : net;
      const rawTitle = (targetNet.title ?? "EpanetNetwork").replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[0-9]/, "_$&");
      const modelName = rawTitle || "EpanetNetwork";
      const source = epanetToModelica({ ...targetNet, title: modelName });
      const signalMap = targetNet.tanks.slice(0, 4).map((t) => {
        const cleanId = t.id.replace(/[^a-zA-Z0-9_]/g, "_");
        return {
          label: `Tank ${t.id} Level`,
          nativeSignal: `Tank_${t.id}_Level_m`,
          modelicaSignal: `tank_${cleanId}.level`,
          unit: "m",
        };
      });
      return {
        filename: `${modelName}.fluid.mo`,
        modelName,
        source,
        requiredLibraries: ["Modelica"],
        signalMap,
      };
    },
    async runNativeSimulation(ctx) {
      const t0 = Date.now();
      const { parseInp, skeletonizeNetwork, solveExtendedPeriod, solveHydraulics } =
        await import("@modelscript/epanet");
      const rawNet = parseInp(ctx.text);
      const net = rawNet.pipes.length > 80 ? skeletonizeNetwork(rawNet).network : rawNet;
      const isEps =
        (net.options.durationHours ?? 0) > 0 ||
        net.patterns.length > 0 ||
        (net.controls?.length ?? 0) > 0 ||
        (net.rules?.length ?? 0) > 0;
      if (isEps) {
        const eps = solveExtendedPeriod(net, { durationHours: Math.min(net.options.durationHours ?? 24, 24) });
        const states = net.tanks.slice(0, 4).map((tk) => `Tank_${tk.id}_Level_m`);
        const t = eps.steps.map((s) => s.timeSeconds);
        const y = eps.steps.map((s) => net.tanks.slice(0, 4).map((tk) => s.tankLevels.get(tk.id) ?? tk.initLevel));
        return { t, states, y, executionTimeMs: Date.now() - t0 };
      }
      const hyd = solveHydraulics(net);
      const states = net.tanks.slice(0, 4).map((tk) => `Tank_${tk.id}_Level_m`);
      return {
        t: [0, 1],
        states,
        y: [
          net.tanks.slice(0, 4).map((tk) => tk.initLevel),
          net.tanks.slice(0, 4).map((tk) => hyd.nodeHeads.get(tk.id) ?? tk.initLevel),
        ],
        executionTimeMs: Date.now() - t0,
      };
    },
  });
}

export function getProjectionProvider(languageId: string, targetName?: string): ModelicaProjectionProvider | undefined {
  ensureDefaultProjectionProviders();
  const list = providersByLanguage.get(languageId.trim().toLowerCase());
  if (!list || list.length === 0) return undefined;
  if (targetName) {
    return list.find((p) => p.targetName === targetName) ?? list[0];
  }
  return list[0];
}

export function listSupportedProjectionLanguages(): Array<{
  languageId: string;
  targetName: string;
  supportsParity: boolean;
}> {
  ensureDefaultProjectionProviders();
  const out: Array<{ languageId: string; targetName: string; supportsParity: boolean }> = [];
  for (const list of providersByLanguage.values()) {
    for (const p of list) {
      out.push({
        languageId: p.languageId,
        targetName: p.targetName,
        supportsParity: p.supportsParity,
      });
    }
  }
  return out;
}

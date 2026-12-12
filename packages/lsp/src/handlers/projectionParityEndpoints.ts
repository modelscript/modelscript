// SPDX-License-Identifier: AGPL-3.0-or-later

import { isSecondaryOutputName } from "@modelscript/modelica/factory";
import { getDefaultWasmExports, initBltWasm } from "@modelscript/runtime";
import { TextDocument } from "vscode-languageserver-textdocument";
import type { LspContext } from "../lsp-context.js";
import {
  getProjectionProvider,
  listSupportedProjectionLanguages,
  type NativeSimulationSample,
  type ProjectedSignalMap,
  type ProjectionDisturbanceSpec,
  type ProjectionScope,
} from "../projections/projection-registry.js";
import { globalLanguageRegistry } from "../registry/LanguageRegistry.js";
import { getArenaOutputStringIds } from "../utils/arena-utils.js";
import { mountedLibraryMetadata } from "../utils/hierarchy-utils.js";
import { ensureLibraryVersionMounted, loadMSL, loadOpenIPSL } from "../vfs/library-loader.js";
import { executeSimulateRequest } from "./simulation/arena-sim-runner.js";
import { flattenTargetClass } from "./simulation/target-resolution.js";

export interface VerifyProjectionParityParams {
  uri: string;
  targetName?: string | undefined;
  scope?: ProjectionScope | undefined;
  focusBus?: number | undefined;
  stopTime?: number | undefined;
  interval?: number | undefined;
  tolerance?: number | undefined;
  customModelicaSource?: string | undefined;
  customModelName?: string | undefined;
  disturbance?: ProjectionDisturbanceSpec | undefined;
}

export interface SignalParityMetric {
  label: string;
  nativeSignal: string;
  modelicaSignal: string;
  unit?: string | undefined;
  traceKey?: string | undefined;
  rmse: number;
  nrmse: number;
  maxAbsError: number;
  passed: boolean;
}

export interface ParityOverlaySeries {
  label: string;
  nativeSignal: string;
  modelicaSignal: string;
  unit?: string | undefined;
  traceKey?: string | undefined;
  native: number[];
  projected: number[];
  residual: number[];
}

export interface VerifyProjectionParityResponse {
  passed: boolean;
  languageId: string;
  targetName: string;
  scope: ProjectionScope;
  summary: {
    overallRmse: number;
    maxNrmse?: number | undefined;
    maxAbsError: number;
    nativeMs: number;
    projectedMs: number;
    projectedFlattenMs?: number | undefined;
    projectedPrepareMs?: number | undefined;
    projectedSimulateMs?: number | undefined;
    matchedSignals: number;
    tolerance: number;
  };
  perSignalMetrics: SignalParityMetric[];
  overlay: {
    t: number[];
    series: ParityOverlaySeries[];
  };
  generatedModel: {
    filename: string;
    uri: string;
    modelName: string;
    source: string;
    targetName: string;
    traceMap?: Record<string, { startLine: number; endLine: number }> | undefined;
  };
  projectedError?: string | undefined;
  nativeError?: string | undefined;
}

const DEFAULT_LIBRARY_VERSIONS: Record<string, string> = {
  Modelica: "4.1.0",
  OpenIPSL: "3.1.0",
  SysML: "2026.3.0",
};

let virtualDocRev = 1;

function inferLanguageIdFromUri(uri: string, doc: TextDocument | undefined): string {
  if (doc?.languageId) return doc.languageId;
  const plugin = globalLanguageRegistry.getPluginForUri(uri);
  if (plugin?.id) return plugin.id;
  const lower = uri.toLowerCase();
  if (/\.(raw|dyr|seq|sav)($|\?|#)/.test(lower)) return "psse";
  if (/\.(xml|rdf)($|\?|#)/.test(lower)) return "cgmes";
  if (/\.(dz|pfd|dsl)($|\?|#)/.test(lower)) return "powerfactory";
  if (/\.(epanet|net|inp)($|\?|#)/.test(lower)) return "epanet";
  if (/\.(mo)($|\?|#)/.test(lower)) return "modelica";
  return "";
}

function collectWorkspaceFiles(context: LspContext, activeUri: string, activeText: string): Map<string, string> {
  const files = new Map<string, string>();
  if (activeUri && activeText) {
    files.set(activeUri, activeText);
  }
  for (const d of context.documents?.all?.() ?? []) {
    if (!files.has(d.uri)) {
      files.set(d.uri, d.getText());
    }
  }
  const treeMap = (context.documentManager as { documentTrees?: Map<string, { text?: string }> } | undefined)
    ?.documentTrees;
  if (treeMap) {
    for (const [u, entry] of treeMap.entries()) {
      if (!files.has(u) && typeof entry?.text === "string") {
        files.set(u, entry.text);
      }
    }
  }
  return files;
}

/**
 * Linearly interpolates series `yVals(tSrc)` onto `tTarget`.
 */
function resampleSeries(tSrc: number[], yVals: number[], tTarget: number[]): number[] {
  const nSrc = tSrc.length;
  if (nSrc === 0 || yVals.length === 0) return tTarget.map(() => 0);
  const out = new Array<number>(tTarget.length);
  let idx = 0;
  for (let i = 0; i < tTarget.length; i++) {
    const t = tTarget[i]!;
    if (t <= tSrc[0]!) {
      out[i] = yVals[0] ?? 0;
      continue;
    }
    if (t >= tSrc[nSrc - 1]!) {
      out[i] = yVals[nSrc - 1] ?? 0;
      continue;
    }
    while (idx + 1 < nSrc && tSrc[idx + 1]! < t) {
      idx++;
    }
    const t0 = tSrc[idx]!;
    const t1 = tSrc[idx + 1]!;
    const y0 = yVals[idx] ?? 0;
    const y1 = yVals[idx + 1] ?? y0;
    const span = t1 - t0;
    const alpha = span > 1e-12 ? (t - t0) / span : 0;
    out[i] = y0 + alpha * (y1 - y0);
  }
  return out;
}

function extractColumn(rows: number[][], colIdx: number): number[] {
  const out = new Array<number>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    out[i] = rows[i]?.[colIdx] ?? 0;
  }
  return out;
}

async function ensureRequiredLibrariesLoaded(context: LspContext, libs: string[]): Promise<void> {
  if (libs.length === 0) return;
  // Ensure the Modelica parser is loaded before mounting Modelica / OpenIPSL into globalWorkspaceIndex
  // (critical when Cross-Verify is triggered from a non-Modelica tab such as PSS/E).
  await context.parserService?.ensureLanguageParserLoaded?.("modelica");

  const loaderCtx = context.parserService?.getOrCreateLoaderContext?.();
  if (!loaderCtx) return;
  const distBase = context.parserService?.getServerDistBase?.() || loaderCtx.serverDistBase || "";
  let anyChanged = false;

  for (const lib of libs) {
    const version = DEFAULT_LIBRARY_VERSIONS[lib] ?? "1.0.0";
    const meta = mountedLibraryMetadata.get(lib);
    if (meta?.version === version && meta?.explicitlyInstalled) continue;
    if (!distBase && !loaderCtx.registryUrl && !meta) continue;

    await ensureLibraryVersionMounted({ name: lib, version }, loaderCtx, distBase, true);

    // Guard against registry/cache partial mounts missing key Modelica/OpenIPSL symbols
    const byName = context.workspaceManager?.unifiedWorkspace?.getIndex?.()?.byName;
    if (byName && distBase) {
      if (lib === "Modelica" && !byName.has("LimIntegrator") && !byName.has("Modelica")) {
        await loadMSL(distBase, loaderCtx, version, { skipRegistryRetry: true });
      } else if (lib === "OpenIPSL" && !byName.has("OpenIPSL")) {
        await loadOpenIPSL(distBase, loaderCtx, version);
      }
    }

    context.validationService?.markDependencyLoaded?.(lib, version);
    anyChanged = true;
  }

  if (anyChanged) {
    (context.diagramService as { clearDiagramCache?: () => void } | undefined)?.clearDiagramCache?.();
    context.connection?.sendNotification?.("modelscript/projectTreeChanged", {});
  }
}

export function registerProjectionParityEndpoints(context: LspContext): void {
  context.connection.onRequest("modelscript/listProjectionProviders", () => {
    return { languages: listSupportedProjectionLanguages() };
  });

  context.connection.onRequest(
    "modelscript/verifyProjectionParity",
    async (params: VerifyProjectionParityParams): Promise<VerifyProjectionParityResponse> => {
      const reqStartMs = Date.now();
      const emitProgress = (
        stage: string,
        stageIndex: number,
        label: string,
        percent: number,
        detail?: string,
      ): void => {
        try {
          context.connection?.sendNotification?.("modelscript/projectionParityProgress", {
            stage,
            stageIndex,
            totalStages: 7,
            label,
            ...(detail ? { detail } : {}),
            percent,
            elapsedMs: Date.now() - reqStartMs,
          });
        } catch {
          // Notification channel optional
        }
      };

      const doc = context.documents.get(params.uri);
      const activeText = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
      const languageId = inferLanguageIdFromUri(params.uri, doc);
      const scope: ProjectionScope = params.scope ?? "full";
      const stopTime = params.stopTime ?? 2.0;
      const interval = params.interval ?? 0.02;
      const tolerance = params.tolerance ?? 0.05;

      const provider = getProjectionProvider(languageId, params.targetName);
      if (!provider) {
        throw new Error(`No Modelica projection provider registered for language '${languageId || params.uri}'.`);
      }

      emitProgress("wasm", 1, "Initializing WebAssembly solver kernel", 10);

      const workspaceFiles = collectWorkspaceFiles(context, params.uri, activeText);
      const projCtx = {
        uri: params.uri,
        text: activeText,
        workspaceFiles,
        unifiedWorkspace: context.workspaceManager?.unifiedWorkspace,
        options: {
          scope,
          focusBus: params.focusBus,
          stopTime,
          timeStep: interval,
          disturbance: params.disturbance,
        },
      };

      // 0. Ensure runtime WASM kernels (sparse LU, BLT, solvers) are initialized BEFORE
      // projection (e.g. PSS/E -> OpenIPSL solves AC power flow via flatSparseLuFactor) and simulation.
      const ensureRuntimeWasmReady = async (): Promise<void> => {
        if (getDefaultWasmExports()) return;
        const base = (context.parserService?.serverDistBase || "").replace(/\/+$/, "");
        if (base) {
          try {
            await initBltWasm(`${base}/modelscript-core.wasm`);
            if (getDefaultWasmExports()) return;
          } catch {
            // Fall through to release.wasm
          }
          try {
            await initBltWasm(`${base}/release.wasm`);
            if (getDefaultWasmExports()) return;
          } catch {
            // Fall through to default Node/ambient loader
          }
        }
        await initBltWasm();
      };
      await ensureRuntimeWasmReady();

      emitProgress(
        "project",
        2,
        `Projecting to ${provider.targetName}`,
        22,
        scope === "plant"
          ? "Reducing Plant SMIB equivalent & seeding AC equilibrium"
          : "Solving AC power flow & wiring OpenIPSL network",
      );
      const projected = await provider.project(projCtx);
      const effectiveSource = params.customModelicaSource ?? projected.source;
      const effectiveModelName = params.customModelName ?? projected.modelName;
      const virtualUri = `file:///sandbox/__generated__/${projected.filename}`;

      // 1. Run native simulation
      emitProgress("native-sim", 3, "Running clean-room PSS/E-compatible solver", 35, projected.filename);
      let nativeSim: NativeSimulationSample;
      if (provider.runNativeSimulation) {
        nativeSim = await provider.runNativeSimulation(projCtx, projected);
      } else {
        const simT0 = Date.now();
        const simResp = await executeSimulateRequest(
          context,
          { uri: params.uri, startTime: 0, stopTime, interval },
          doc,
          new Map(),
        );
        nativeSim = {
          t: simResp.t,
          states: simResp.states,
          y: simResp.y,
          executionTimeMs: simResp.telemetry?.executionTimeMs ?? Date.now() - simT0,
          error: simResp.error,
        };
      }

      // 2. Lazy-mount required Modelica libraries (e.g. MSL + OpenIPSL 3.1.0) and compile/simulate generated .mo
      let projectedError: string | undefined;
      let projT: number[] = [];
      let projStates: string[] = [];
      let projY: number[][] = [];
      let projectedMs = 0;
      let projectedFlattenMs = 0;
      let projectedPrepareMs = 0;
      let projectedSimulateMs = 0;

      try {
        emitProgress(
          "mount-libs",
          4,
          "Mounting Modelica 4.1.0 & OpenIPSL 3.1.0 libraries",
          50,
          projected.requiredLibraries.join(" + "),
        );
        await ensureRuntimeWasmReady();
        await ensureRequiredLibrariesLoaded(context, projected.requiredLibraries);

        const byName = context.workspaceManager?.unifiedWorkspace?.getIndex?.()?.byName;
        const hasMsl = mountedLibraryMetadata.has("Modelica") || Boolean(byName?.has("Modelica"));
        const hasOpenIpsl =
          mountedLibraryMetadata.has("OpenIPSL") || Boolean(byName?.has("GENROU") && byName?.has("OpenIPSL"));
        if (projected.requiredLibraries.includes("Modelica") && !hasMsl) {
          throw new Error(
            "Modelica Standard Library (4.1.0) failed to mount in the worker; cannot simulate OpenIPSL blocks.",
          );
        }
        if (projected.requiredLibraries.includes("OpenIPSL") && !hasOpenIpsl) {
          throw new Error("OpenIPSL (3.1.0) library failed to mount in the worker.");
        }

        emitProgress("flatten", 5, "Indexing & flattening OpenIPSL Modelica DAE", 68, effectiveModelName);
        const virtualDoc = TextDocument.create(virtualUri, "modelica", virtualDocRev++, effectiveSource);
        if (context.validationService?.validateTextDocument) {
          await context.validationService.validateTextDocument(virtualDoc);
        }

        const flatT0 = performance.now();
        const flat = flattenTargetClass(context, virtualUri, effectiveModelName);
        projectedFlattenMs = Math.round((performance.now() - flatT0) * 10) / 10;
        if ("error" in flat) {
          projectedError = flat.error;
        } else {
          const { arena } = flat;
          const outputIds = new Set<number>(getArenaOutputStringIds(arena, { isSecondaryName: isSecondaryOutputName }));
          for (const sig of projected.signalMap) {
            const vIdx = arena.getVarIdxByName(sig.modelicaSignal);
            if (vIdx >= 0) {
              const nameId = arena.getVarNameId(vIdx);
              if (nameId >= 0) outputIds.add(nameId);
            }
          }

          const useSparseHybrid = arena.getVarCount() > 48;
          emitProgress(
            "openipsl-sim",
            6,
            `Integrating ${provider.targetName} ${useSparseHybrid ? "sparse hybrid DAE (CVODE + KLU)" : "DAE (Radau5)"}`,
            82,
            `${arena.getVarCount()} vars · ${arena.getEqCount()} eqs`,
          );
          const simT0 = performance.now();
          const { simulateArenaAsync } = await import("@modelscript/simulate");
          const simRes = await simulateArenaAsync(arena, {
            startTime: 0,
            stopTime,
            step: interval,
            solver: useSparseHybrid ? "cvode" : "radau5",
            rtol: 1e-6,
            atol: 1e-6,
            maxWallMs: 30000,
            outputStringIds: Array.from(outputIds),
          });
          projectedMs = Math.round((performance.now() - simT0) * 10) / 10;
          projectedPrepareMs = Math.round((simRes.timings?.prepareMs ?? 0) * 10) / 10;
          projectedSimulateMs = Math.round((simRes.timings?.simulateMs ?? projectedMs) * 10) / 10;
          projT = simRes.t;
          projStates = simRes.states;
          projY = simRes.y;
          const lastProjT = projT.length > 0 ? projT[projT.length - 1]! : 0;
          if (projT.length < 2 || lastProjT < stopTime * 0.9) {
            projectedError = `OpenIPSL integration ended early at t=${lastProjT.toFixed(3)}s (expected ${stopTime.toFixed(2)}s).`;
          }
        }
      } catch (err: unknown) {
        projectedError = err instanceof Error ? err.message : String(err);
      }

      emitProgress("compare", 7, "Comparing trajectories & computing parity metrics", 96);

      // 3. Align & compare matched signals
      const tGrid = nativeSim.t.length > 0 ? nativeSim.t : projT;
      const perSignalMetrics: SignalParityMetric[] = [];
      const series: ParityOverlaySeries[] = [];
      let sumSqTotal = 0;
      let countTotal = 0;
      let maxAbsOverall = 0;

      const nativeColByName = new Map<string, number>();
      nativeSim.states.forEach((s, idx) => nativeColByName.set(s, idx));
      const projColByName = new Map<string, number>();
      projStates.forEach((s, idx) => projColByName.set(s, idx));

      const matchedPairs: ProjectedSignalMap[] = [];
      for (const sig of projected.signalMap) {
        if (nativeColByName.has(sig.nativeSignal)) {
          matchedPairs.push(sig);
        }
      }

      for (const sig of matchedPairs) {
        const natIdx = nativeColByName.get(sig.nativeSignal)!;
        const rawNative = extractColumn(nativeSim.y, natIdx);
        const nativeAligned = nativeSim.t === tGrid ? rawNative : resampleSeries(nativeSim.t, rawNative, tGrid);

        const modIdx = projColByName.get(sig.modelicaSignal);
        let projAligned: number[];
        let hasProjSignal = false;
        if (modIdx !== undefined && projT.length > 0) {
          hasProjSignal = true;
          const rawMod = extractColumn(projY, modIdx);
          const scale = sig.scale ?? 1;
          const offset = sig.offset ?? 0;
          const scaledMod = rawMod.map((v) => v * scale + offset);
          projAligned = resampleSeries(projT, scaledMod, tGrid);
        } else {
          projAligned = nativeAligned.map(() => Number.NaN);
        }

        const residual = new Array<number>(tGrid.length);
        let sqErr = 0;
        let maxAbs = 0;
        let minVal = Infinity;
        let maxVal = -Infinity;
        let validCount = 0;

        for (let i = 0; i < tGrid.length; i++) {
          const a = nativeAligned[i]!;
          const b = projAligned[i]!;
          if (Number.isFinite(a)) {
            if (a < minVal) minVal = a;
            if (a > maxVal) maxVal = a;
          }
          if (hasProjSignal && Number.isFinite(a) && Number.isFinite(b)) {
            const diff = a - b;
            residual[i] = diff;
            sqErr += diff * diff;
            const absDiff = Math.abs(diff);
            if (absDiff > maxAbs) maxAbs = absDiff;
            validCount++;
          } else {
            residual[i] = 0;
          }
        }

        const rmse = validCount > 0 ? Math.sqrt(sqErr / validCount) : Number.NaN;
        const unitFloor = sig.unit === "deg" ? 90.0 : 1.0;
        const range = Math.max(1e-6, maxVal - minVal, Math.abs(maxVal), unitFloor);
        const nrmse = Number.isFinite(rmse) ? rmse / range : Number.NaN;

        if (Number.isFinite(rmse)) {
          sumSqTotal += sqErr;
          countTotal += validCount;
          if (maxAbs > maxAbsOverall) maxAbsOverall = maxAbs;
        }

        const sigPassed = hasProjSignal && Number.isFinite(nrmse) && nrmse <= tolerance;
        perSignalMetrics.push({
          label: sig.label,
          nativeSignal: sig.nativeSignal,
          modelicaSignal: sig.modelicaSignal,
          unit: sig.unit,
          traceKey: sig.traceKey,
          rmse,
          nrmse,
          maxAbsError: maxAbs,
          passed: sigPassed,
        });
        series.push({
          label: sig.label,
          nativeSignal: sig.nativeSignal,
          modelicaSignal: sig.modelicaSignal,
          unit: sig.unit,
          traceKey: sig.traceKey,
          native: nativeAligned,
          projected: projAligned,
          residual,
        });
      }

      const overallRmse = countTotal > 0 ? Math.sqrt(sumSqTotal / countTotal) : Number.NaN;
      const finiteNrmses = perSignalMetrics.map((m) => m.nrmse).filter((v) => Number.isFinite(v));
      const maxNrmse = finiteNrmses.length > 0 ? Math.max(...finiteNrmses) : Number.NaN;
      const passed =
        !projectedError &&
        !nativeSim.error &&
        perSignalMetrics.length > 0 &&
        perSignalMetrics.some((m) => Number.isFinite(m.rmse)) &&
        perSignalMetrics.every((m) => m.passed);

      emitProgress("done", 7, passed ? "Cross-verification passed" : "Cross-verification complete", 100);

      return {
        passed,
        languageId,
        targetName: provider.targetName,
        scope,
        summary: {
          overallRmse: Number.isFinite(overallRmse) ? overallRmse : 0,
          maxNrmse: Number.isFinite(maxNrmse) ? maxNrmse : undefined,
          maxAbsError: maxAbsOverall,
          nativeMs: nativeSim.executionTimeMs,
          projectedMs,
          projectedFlattenMs,
          projectedPrepareMs,
          projectedSimulateMs,
          matchedSignals: perSignalMetrics.filter((m) => Number.isFinite(m.rmse)).length,
          tolerance,
        },
        perSignalMetrics,
        overlay: {
          t: tGrid,
          series,
        },
        generatedModel: {
          filename: projected.filename,
          uri: virtualUri,
          modelName: effectiveModelName,
          source: effectiveSource,
          targetName: provider.targetName,
          traceMap: projected.traceMap,
        },
        ...(projectedError ? { projectedError } : {}),
        ...(nativeSim.error ? { nativeError: nativeSim.error } : {}),
      };
    },
  );
}

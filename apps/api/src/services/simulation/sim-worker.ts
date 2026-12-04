// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Isolated `node:worker_threads` execution entry point for CPU-bound Modelica
 * simulation preparation (`prepareNativeSimulation`) and PSCAD EMT solving
 * (`EmtSolver.solve()`).
 *
 * Runs inside a dedicated V8 worker isolate with memory ceilings (`resourceLimits`)
 * and hard wall-clock preemption (`worker.terminate()`) managed by `SimWorkerPool`.
 */

import type { EmtNetlist, EmtNetlistInput, EmtSolverOptions, EmtSolverResult } from "@modelscript/pscad";
import { parentPort } from "node:worker_threads";
import type { NativeSimPrepResult, NativeSimSpec } from "./native-sim-runner.js";

export const PSCAD_LIMITS = {
  MAX_DURATION_SEC: 5.0,
  MIN_TIME_STEP_SEC: 1e-6,
  MAX_STEPS: 50_000,
  MAX_NODES: 2_000,
  MAX_BRANCHES: 5_000,
  MAX_STEP_NODE_PRODUCT: 2_000_000,
  MAX_SOURCE_BYTES: 5 * 1024 * 1024,
  MAX_SOURCES: 50,
} as const;

export interface RequestSourceItem {
  uri?: unknown;
  text?: unknown;
}

export interface PscadSimulateWorkerInput {
  documentText: string;
  sources?: unknown;
  durationSec?: unknown;
  timeStepSec?: unknown;
  verifyIeee2800?: unknown;
  strict?: unknown;
  faultSpec?: unknown;
  exportOut?: unknown;
  exportPsout?: unknown;
}

export interface PscadSimulateWorkerOutput {
  httpStatus: number;
  body: Record<string, unknown>;
}

/**
 * Structured-cloneable subset of `NativeSimPrepResult` (omits the non-cloneable
 * WASM `DAEBuilder` arena while preserving all generated file paths).
 */
export type NativeSimPrepWorkerResult = Omit<NativeSimPrepResult, "arena">;

export type SimWorkerTask =
  | {
      kind: "emt-solve";
      id?: string | undefined;
      netlist: EmtNetlist | EmtNetlistInput;
      options: EmtSolverOptions;
    }
  | {
      kind: "pscad-simulate";
      id?: string | undefined;
      input: PscadSimulateWorkerInput;
    }
  | {
      kind: "prepare-native-sim";
      id?: string | undefined;
      workingDir: string;
      spec: NativeSimSpec;
    }
  | {
      kind: "echo";
      id?: string | undefined;
      payload?: unknown;
    }
  | {
      kind: "sleep";
      id?: string | undefined;
      durationMs: number;
      payload?: unknown;
    }
  | {
      kind: "spin";
      id?: string | undefined;
      durationMs?: number | undefined;
      payload?: unknown;
    };

export interface SimWorkerRequestMessage {
  requestId: number;
  task: SimWorkerTask;
}

export interface SimWorkerResponseMessage<TResult = unknown> {
  requestId: number;
  ok: boolean;
  result?: TResult | undefined;
  error?: string | undefined;
  stack?: string | undefined;
  oom?: boolean | undefined;
}

/**
 * Detects whether an error originated from V8 worker heap exhaustion / OOM.
 */
export function isWorkerOomError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const maybeErr = err as { code?: unknown; message?: unknown };
  if (maybeErr.code === "ERR_WORKER_OUT_OF_MEMORY") {
    return true;
  }
  const msg = typeof maybeErr.message === "string" ? maybeErr.message : String(err);
  return /out of memory|allocation failed|heap limit|array buffer allocation failed/i.test(msg);
}

/**
 * Builds an external definition resolver map from companion `.pscx`/`.pslx` sources
 * attached to a PSCAD REST request.
 */
export async function buildPscadExternalDefinitions(sources: unknown) {
  if (!Array.isArray(sources) || sources.length === 0) return undefined;
  const boundedSources = sources.slice(0, PSCAD_LIMITS.MAX_SOURCES);
  const { buildProjectModel } = await import("@modelscript/pscad");
  type PscadProjectModel = ReturnType<typeof buildProjectModel>;
  const localModels = new Map<string, PscadProjectModel>();
  for (const s of boundedSources as RequestSourceItem[]) {
    if (s && typeof s.uri === "string" && typeof s.text === "string") {
      if (Buffer.byteLength(s.text, "utf8") > PSCAD_LIMITS.MAX_SOURCE_BYTES) continue;
      try {
        const m = buildProjectModel(s.text);
        if (m.name) {
          if (!localModels.has(m.name)) localModels.set(m.name, m);
          const lower = m.name.toLowerCase();
          if (!localModels.has(lower)) localModels.set(lower, m);
        }
        if (s.uri.toLowerCase().endsWith("master.pslx") && !localModels.has("master")) {
          localModels.set("master", m);
        }
      } catch {
        // Ignore unparseable companion sources in request-scoped registry
      }
    }
  }
  if (localModels.size === 0) return undefined;
  return (lib: string, name: string) =>
    localModels.get(lib)?.definitions.get(name) ?? localModels.get(lib.toLowerCase())?.definitions.get(name);
}

async function runPscadSimulateTask(input: PscadSimulateWorkerInput): Promise<PscadSimulateWorkerOutput> {
  const {
    documentText,
    sources,
    durationSec: rawDurationSec,
    timeStepSec: rawTimeStepSec,
    verifyIeee2800,
    strict,
    faultSpec,
    exportOut,
    exportPsout,
  } = input;

  const {
    parsePscx,
    lintPscx,
    extractEmtNetlist,
    EmtSolver,
    verifyIeee2800Compliance,
    writePscadOut,
    writePscadPsout,
  } = await import("@modelscript/pscad");

  const external = await buildPscadExternalDefinitions(sources);
  const project = parsePscx(documentText, external ? { external } : undefined);
  const timeStepSec =
    typeof rawTimeStepSec === "number" && Number.isFinite(rawTimeStepSec)
      ? rawTimeStepSec
      : Math.max(1e-6, (project.settings.timeStepUs || 50.0) * 1e-6);
  const durationSec =
    typeof rawDurationSec === "number" && Number.isFinite(rawDurationSec)
      ? rawDurationSec
      : Math.max(timeStepSec * 10, project.settings.durationSec || 0.2);

  if (timeStepSec < PSCAD_LIMITS.MIN_TIME_STEP_SEC || durationSec <= 0 || durationSec > PSCAD_LIMITS.MAX_DURATION_SEC) {
    return {
      httpStatus: 400,
      body: {
        error: `Simulation bounds exceeded: durationSec must be in (0, ${PSCAD_LIMITS.MAX_DURATION_SEC}] and timeStepSec >= ${PSCAD_LIMITS.MIN_TIME_STEP_SEC}`,
      },
    };
  }

  const totalSteps = Math.ceil(durationSec / timeStepSec);
  if (totalSteps > PSCAD_LIMITS.MAX_STEPS) {
    return {
      httpStatus: 400,
      body: {
        error: `Simulation step count (${totalSteps}) exceeds cap of ${PSCAD_LIMITS.MAX_STEPS}`,
      },
    };
  }

  const netlist = extractEmtNetlist(project);
  if (netlist.buses.size > PSCAD_LIMITS.MAX_NODES) {
    return {
      httpStatus: 400,
      body: {
        error: `EMT netlist node count (${netlist.buses.size}) exceeds maximum cap of ${PSCAD_LIMITS.MAX_NODES}`,
      },
    };
  }
  if (netlist.branches.length > PSCAD_LIMITS.MAX_BRANCHES) {
    return {
      httpStatus: 400,
      body: {
        error: `EMT netlist branch count (${netlist.branches.length}) exceeds maximum cap of ${PSCAD_LIMITS.MAX_BRANCHES}`,
      },
    };
  }
  if (totalSteps * Math.max(1, netlist.buses.size) > PSCAD_LIMITS.MAX_STEP_NODE_PRODUCT) {
    return {
      httpStatus: 400,
      body: {
        error: `EMT simulation complexity (${totalSteps} steps × ${netlist.buses.size} nodes) exceeds maximum cap of ${PSCAD_LIMITS.MAX_STEP_NODE_PRODUCT}`,
      },
    };
  }

  const diagnostics = lintPscx(project, { netlist });
  if (strict && diagnostics.some((d) => d.severity === "error")) {
    return {
      httpStatus: 400,
      body: {
        project: project.name,
        settings: project.settings,
        diagnostics,
        error: "Strict linting failed",
      },
    };
  }

  const effectiveNetlist =
    faultSpec && typeof faultSpec === "object"
      ? {
          ...netlist,
          faults: [...(netlist.faults ?? []), faultSpec as NonNullable<typeof netlist.faults>[number]],
        }
      : netlist;

  const solver = new EmtSolver(effectiveNetlist, {
    durationSec,
    timeStepSec,
    nominalFrequencyHz: effectiveNetlist.nominalFrequencyHz,
    initializeFromLoadFlow: true,
    enableCda: true,
    enableSwitchingInterpolation: true,
  });
  const sim = solver.solve();

  const busVoltages: Record<string, number[]> = {};
  for (const [k, v] of sim.busVoltages.entries()) {
    busVoltages[k] = Array.from(v);
  }
  const branchCurrents: Record<string, number[]> = {};
  for (const [k, v] of sim.branchCurrents.entries()) {
    branchCurrents[k] = Array.from(v);
  }

  let complianceReport: unknown;
  if (verifyIeee2800) {
    const poiBus = Array.from(effectiveNetlist.buses.keys())[0];
    const vPoi = poiBus ? sim.busVoltages.get(poiBus) : undefined;
    const firstBranch = Array.from(sim.branchCurrents.entries())[0];
    if (!poiBus || !vPoi || !firstBranch || firstBranch[1].every((val) => val === 0)) {
      return {
        httpStatus: 422,
        body: {
          error: "IEEE 2800 verification failed: missing non-zero measured IBR POI branch current waveform (iIbr).",
        },
      };
    }
    const busMeta = effectiveNetlist.buses.get(poiBus);
    const vNomKv = busMeta?.baseKv ?? 230.0;
    const flt = effectiveNetlist.faults?.[0];
    const faultStartSec = flt?.startSec ?? 0.05;
    const faultDurationSec = flt ? Math.max(0.01, flt.endSec - flt.startSec) : 0.15;
    complianceReport = verifyIeee2800Compliance(
      project.name,
      effectiveNetlist,
      {
        time: sim.time,
        vPoi,
        iIbr: firstBranch[1],
        vPoiAbc: sim.busPhaseVoltages?.get(poiBus),
        iIbrAbc: sim.branchPhaseCurrents?.get(firstBranch[0]),
      },
      {
        faultStartSec,
        faultDurationSec,
        vPreFaultKv: vNomKv,
        vFaultKv: vNomKv * 0.05,
        evaluateExtendedClauses: true,
      },
    );
  }

  return {
    httpStatus: 200,
    body: {
      project: { name: project.name },
      settings: project.settings,
      diagnostics,
      simulationReport: {
        solver: "EmtSolver",
        status: "completed",
        steps: sim.time.length,
      },
      complianceReport,
      ...(exportOut ? { outContent: writePscadOut(sim, project.name) } : {}),
      ...(exportPsout ? { psoutBase64: Buffer.from(writePscadPsout(sim)).toString("base64") } : {}),
      simulationResult: {
        time: Array.from(sim.time),
        busVoltages,
        branchCurrents,
      },
    },
  };
}

/**
 * Executes a single `SimWorkerTask` inside the current worker isolate.
 */
export async function executeSimWorkerTask(task: SimWorkerTask): Promise<unknown> {
  switch (task.kind) {
    case "emt-solve": {
      const { EmtSolver } = await import("@modelscript/pscad");
      const solver = new EmtSolver(task.netlist, task.options);
      const result: EmtSolverResult = solver.solve();
      return result;
    }

    case "pscad-simulate":
      return await runPscadSimulateTask(task.input);

    case "prepare-native-sim": {
      const { prepareNativeSimulation } = await import("./native-sim-runner.js");
      const prep = await prepareNativeSimulation(task.workingDir, task.spec);
      if (!prep) {
        return null;
      }
      const result: NativeSimPrepWorkerResult = {
        cFile: prep.cFile,
        runScript: prep.runScript,
        fileNamePrefix: prep.fileNamePrefix,
        csvFile: prep.csvFile,
      };
      return result;
    }

    case "echo":
      return task.payload;

    case "sleep": {
      if (process.env["NODE_ENV"] === "production") {
        throw new Error("Simulation worker task 'sleep' is disabled in production");
      }
      const ms = Math.max(0, Number(task.durationMs ?? 0));
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
      return task.payload;
    }

    case "spin": {
      if (process.env["NODE_ENV"] === "production") {
        throw new Error("Simulation worker task 'spin' is disabled in production");
      }
      const durationMs = task.durationMs ?? Number.POSITIVE_INFINITY;
      const start = performance.now();
      while (durationMs < 0 || !Number.isFinite(durationMs) || performance.now() - start < durationMs) {
        // Intentional synchronous CPU spin for preemption / isolation testing
      }
      return task.payload;
    }
  }
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (msg: SimWorkerRequestMessage) => {
    void (async () => {
      try {
        const result = await executeSimWorkerTask(msg.task);
        const response: SimWorkerResponseMessage = {
          requestId: msg.requestId,
          ok: true,
          result,
        };
        port.postMessage(response);
      } catch (err: unknown) {
        const response: SimWorkerResponseMessage = {
          requestId: msg.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
          oom: isWorkerOomError(err),
        };
        port.postMessage(response);
      }
    })();
  });
}

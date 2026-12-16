// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  formatFmuSimulateResult,
  generateFmu,
  generateSimulationC,
  simulateFmuArchive,
} from "@modelscript/exchange/fmu";
import { Context } from "@modelscript/modelica/context";
import { createWasmParser } from "@modelscript/modelica/parser";
import {
  foldArenaConstants,
  hasArrayEquations,
  initBltWasm,
  scalarizeArena,
  type DAEBuilder,
} from "@modelscript/runtime";
import { simulateArenaAsync, snapshotMemory, type MemorySnapshot } from "@modelscript/simulate";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { simulateCloud } from "../lib/simulate-cloud.js";
import { CliError, isCliError } from "../util/cli-error.js";
import { inferPrimaryModelName, resolveLanguageOption, resolveOutputPath } from "../util/cli-options.js";
import { dispatchDomainAction } from "../util/domain-dispatcher.js";
import { NodeFileSystem } from "../util/filesystem.js";
import { LanguageResolver } from "../util/language-registry.js";
import { registerShutdownHandler } from "../util/signals.js";
import { Profiler } from "../util/timing.js";
import { parseStartValueArgs } from "./fmu.js";

const require = createRequire(import.meta.url);
const modelicaWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");

/** CLI arguments and flags for the `msx simulate` command. */
export interface SimulateArgs {
  /** Fully-qualified name of the Modelica/SysML class to simulate, or path to a model/archive file. */
  name: string;
  /** Additional library or module file paths to load. */
  paths?: string[] | undefined;
  /** Optional output file path for writing simulation results. */
  output?: string | undefined;
  out?: string | undefined;
  /** Optional explicit class/system name when the first positional argument is a source file. */
  model?: string | undefined;
  /** Optional explicit language ID override. */
  language?: string | undefined;
  lang?: string | undefined;
  "start-time"?: number | undefined;
  /** Experiment start time override in seconds. */
  startTime?: number | undefined;
  "stop-time"?: number | undefined;
  /** Experiment stop time override in seconds. */
  stopTime?: number | undefined;
  /** Relative/absolute integration tolerance override. */
  tolerance?: number | undefined;
  /** Output communication interval / step size in seconds. */
  interval?: number | undefined;
  "step-size"?: number | undefined;
  stepSize?: number | undefined;
  "output-interval"?: number | undefined;
  outputInterval?: number | undefined;
  /** Output serialization format (`"csv"`, `"json"`, or `"none"`). */
  format: string;
  /** Numerical ODE/DAE solver algorithm name (`"dopri5"`, `"cvode"`, `"bdf"`, `"rodas4p"`, etc.). */
  solver: string;
  /** Real-time pacing scale factor (e.g., `1.0` for 1x wall-clock speed). */
  realtime?: number | undefined;
  /** Simulation execution backend (`"js"`, `"arena"`, `"wasm"`, `"c"`, or `"jit"`). */
  engine: string;
  /** Whether to emit stage timing metrics as JSON to stderr. */
  timing?: boolean | undefined;
  "memory-profile"?: boolean | undefined;
  /** Whether to profile heap/linear-memory consumption across compilation and simulation phases. */
  memoryProfile?: boolean | undefined;
  /** Jacobian evaluation strategy (`"dense"`, `"sparse"`, or `"fd"`). */
  jacobian: "dense" | "sparse" | "fd";
  /** Flattener backend (`"ts"`, `"wasm"`, `"hybrid"`, or `"diff"`). */
  flattener?: "ts" | "wasm" | "hybrid" | "diff" | undefined;
  "steady-state"?: boolean | undefined;
  /** Whether to solve only the initial steady-state equilibrium without time integration. */
  steadyState?: boolean | undefined;
  /** Whether to use the in-memory JIT compilation engine. */
  jit?: boolean | undefined;

  // FMU direct simulation options
  "interface-type"?: "cs" | "me" | "auto" | undefined;
  /** FMI interface mode (`"cs"` Co-Simulation, `"me"` Model Exchange, or `"auto"`). */
  interfaceType?: "cs" | "me" | "auto" | undefined;
  "start-value"?: string[] | undefined;
  /** Variable start-value overrides (`name=value`). */
  startValue?: string[] | undefined;
  "input-file"?: string | undefined;
  /** Path to a CSV file containing time-varying input trajectories. */
  inputFile?: string | undefined;
  "output-variable"?: string[] | undefined;
  /** Specific variable names to record in FMU simulation output. */
  outputVariable?: string[] | undefined;
  "initial-fmu-state-file"?: string | undefined;
  /** Path to a serialized FMU state file to restore before integration. */
  initialFmuStateFile?: string | undefined;
  "final-fmu-state-file"?: string | undefined;
  /** Path where the final serialized FMU state should be saved after integration. */
  finalFmuStateFile?: string | undefined;
  "log-fmi-calls"?: boolean | undefined;
  /** Whether to log all FMI C API calls and diagnostic callbacks to stderr. */
  logFmiCalls?: boolean | undefined;

  // Cloud bursting options
  /** Whether to dispatch the simulation job to the ModelScript Cloud HPC cluster. */
  cloud?: boolean | undefined;
  /** Cloud compute profile (`"standard"`, `"high-memory"`, `"gpu-a100"`, `"hpc-mpi-64"`). */
  profile?: string | undefined;
  /** Whether to submit the cloud job asynchronously and return the Job ID immediately. */
  async?: boolean | undefined;
  "poll-interval"?: number | undefined;
  /** Polling interval in milliseconds when waiting for cloud simulation completion. */
  pollInterval?: number | undefined;
  "output-dir"?: string | undefined;
  /** Local directory for downloaded cloud simulation result artifacts. */
  outputDir?: string | undefined;
  "api-url"?: string | undefined;
  /** Override base URL for the ModelScript Cloud API server. */
  apiUrl?: string | undefined;
}

interface SimulationCleanupTracker {
  isAborted(): boolean;
  registerCleanup(fn: () => void): () => void;
}

/**
 * Spawns a compiled simulation subprocess (`node` or native binary) and registers it for
 * signal-triggered termination.
 */
async function runSpawnedSimulation(
  command: string,
  args: string[],
  label: string,
  cleanupTracker?: SimulationCleanupTracker,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const unregisterChild = cleanupTracker?.registerCleanup(() => {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    child.on("close", (code: number | null) => {
      unregisterChild?.();
      if (code !== 0) {
        reject(new Error(`${label} exited with code ${code}: ${stderr}`));
      } else {
        resolve(stdout);
      }
    });
    child.on("error", (err) => {
      unregisterChild?.();
      reject(err);
    });
  });
}

/**
 * `msx simulate <name> [paths..]` CLI command module supporting Modelica, SysML v2, FMU, and
 * polyglot domain simulation across JS, linear-memory Arena, Emscripten WASM, native C, JIT, and Cloud HPC backends.
 */
export const Simulate: CommandModule<{}, SimulateArgs> = {
  command: ["simulate <name> [paths..]", "sim <name> [paths..]"],
  describe: "Simulate a Modelica model, SysML v2 system, FMU archive, or domain engineering deck",

  builder: ((yargs: Argv) => {
    return yargs
      .positional("name", {
        demandOption: true,
        description: "name of class to simulate, or path to a model/deck/.fmu file",
        type: "string",
      })
      .positional("paths", {
        array: true,
        demandOption: false,
        description: "paths of libraries and modules to load",
        type: "string",
      })
      .option("output", {
        alias: ["o", "out"],
        description: "output file path for simulation results",
        type: "string",
      })
      .option("model", {
        alias: "m",
        description: "explicit class/system name when first positional argument is a file",
        type: "string",
      })
      .option("language", {
        alias: ["l", "lang"],
        description: "explicit language ID override",
        type: "string",
      })
      .option("start-time", {
        description: "override experiment start time",
        type: "number",
      })
      .option("stop-time", {
        description: "override experiment stop time",
        type: "number",
      })
      .option("tolerance", {
        description: "override experiment tolerance",
        type: "number",
      })
      .option("interval", {
        alias: ["step-size", "output-interval"],
        description: "override experiment output interval / step size",
        type: "number",
      })
      .option("format", {
        alias: "f",
        description: "output format",
        type: "string",
        choices: ["csv", "json", "none"],
        default: "csv",
      })
      .option("solver", {
        description: "ODE/DAE/Symplectic/QSS solver to use",
        type: "string",
        choices: [
          "euler",
          "rk4",
          "dopri5",
          "tsit5",
          "vern7",
          "vern9",
          "trbdf2",
          "rodas4p",
          "kencarp4",
          "radau5",
          "radau9",
          "verlet",
          "yoshida4",
          "yoshida6",
          "yoshida8",
          "qss1",
          "qss2",
          "qss3",
          "liqss2",
          "bdf",
          "auto",
          "cvode",
          "webgpu",
        ],
        default: "dopri5",
      })
      .option("linear-solver", {
        description: "Linear system solver for implicit/stiff steps",
        type: "string",
        choices: ["dense-lu", "klu", "gmres", "bicgstab", "distributed-ras"],
        default: "klu",
      })
      .option("interface-type", {
        description: "FMI interface type when simulating an FMU: 'cs', 'me', or 'auto'",
        type: "string",
        choices: ["cs", "me", "auto"],
      })
      .option("start-value", {
        array: true,
        description: "override FMU variable start value as name=value (repeatable)",
        type: "string",
      })
      .option("input-file", {
        description: "CSV file providing time-varying input trajectories (time,u1,u2,...)",
        type: "string",
      })
      .option("output-variable", {
        array: true,
        description: "variable name(s) to record in FMU simulation output (repeatable)",
        type: "string",
      })
      .option("initial-fmu-state-file", {
        description: "restore serialized FMU state from file before stepping",
        type: "string",
      })
      .option("final-fmu-state-file", {
        description: "save serialized FMU state to file after simulation finishes",
        type: "string",
      })
      .option("log-fmi-calls", {
        description: "log all FMI C API calls and logger callbacks to stderr",
        type: "boolean",
        default: false,
      })
      .option("realtime", {
        description: "run simulation in real-time mode with given scale factor (e.g., 1.0 for 1x)",
        type: "number",
      })
      .option("engine", {
        description:
          "simulation backend: js (pure JavaScript), arena (arena-native DoD), wasm (WebAssembly via emcc), c (native compiled), jit (in-memory JIT), msx (native ModelScript compiler)",
        type: "string",
        choices: ["js", "arena", "wasm", "c", "jit", "msx"],
        default: "js",
      })
      .option("jit", {
        description: "enable in-memory JIT compilation engine (sub-15ms execution)",
        type: "boolean",
        default: false,
      })
      .option("timing", {
        description: "report timing information for each stage as JSON to stderr",
        type: "boolean",
        default: false,
      })
      .option("memory-profile", {
        description: "profile memory usage across phases and report as JSON to stderr",
        type: "boolean",
        default: false,
      })
      .option("jacobian", {
        description: "Jacobian calculation method",
        choices: ["dense", "sparse", "fd"],
        default: "sparse",
      })
      .option("flattener", {
        alias: "F",
        choices: ["ts", "wasm", "hybrid", "diff"],
        default: "hybrid",
        description:
          "Flattener backend: 'ts' (reference TS), 'wasm' (zero-GC kernel), 'hybrid' (WASM with TS fallback), or 'diff' (parity comparison)",
        type: "string",
      })
      .option("steady-state", {
        description: "Solve steady-state initial equilibrium only without time integration",
        type: "boolean",
        default: false,
      })
      .option("cloud", {
        description: "dispatch simulation to ModelScript Cloud HPC cluster",
        type: "boolean",
        default: false,
      })
      .option("profile", {
        description: "cloud compute profile (standard, high-memory, gpu-a100, hpc-mpi-64)",
        type: "string",
        default: "standard",
      })
      .option("async", {
        description: "submit cloud job asynchronously and return immediately with Job ID",
        type: "boolean",
        default: false,
      })
      .option("poll-interval", {
        description: "polling interval in milliseconds for cloud simulation status",
        type: "number",
        default: 1500,
      })
      .option("output-dir", {
        description: "directory to write downloaded simulation result file",
        type: "string",
        default: "./results",
      })
      .option("api-url", {
        description: "override ModelScript API base URL",
        type: "string",
      });
  }) as CommandModule<{}, SimulateArgs>["builder"],
  handler: async (args) => {
    let aborted = false;
    const activeCleanups = new Set<() => void>();
    const unregisterShutdown = registerShutdownHandler(() => {
      aborted = true;
      for (const cleanup of activeCleanups) {
        try {
          cleanup();
        } catch {
          // ignore cleanup errors during signal shutdown
        }
      }
      activeCleanups.clear();
    });
    const cleanupTracker: SimulationCleanupTracker = {
      isAborted: () => aborted,
      registerCleanup: (fn: () => void) => {
        activeCleanups.add(fn);
        return () => {
          activeCleanups.delete(fn);
        };
      },
    };

    try {
      const resolvedOut = resolveOutputPath(args as unknown as Record<string, unknown>);
      if (resolvedOut) {
        args.output = resolvedOut;
      }

      const fmuCandidate = args.name.endsWith(".fmu") ? args.name : args.paths?.find((p) => p.endsWith(".fmu"));
      if (fmuCandidate) {
        try {
          const meSolver = args.solver === "euler" || args.solver === "cvode" ? args.solver : "rk4";
          const simRes = await simulateFmuArchive(fmuCandidate, {
            interfaceType: args.interfaceType ?? args["interface-type"] ?? "auto",
            solver: meSolver,
            startTime: args.startTime ?? args["start-time"],
            stopTime: args.stopTime ?? args["stop-time"],
            stepSize:
              args.interval ?? args.stepSize ?? args["step-size"] ?? args.outputInterval ?? args["output-interval"],
            tolerance: args.tolerance,
            startValues: parseStartValueArgs(args.startValue ?? args["start-value"]),
            inputFile: args.inputFile ?? args["input-file"],
            outputVariables: args.outputVariable ?? args["output-variable"],
            initialStateFile: args.initialFmuStateFile ?? args["initial-fmu-state-file"],
            finalStateFile: args.finalFmuStateFile ?? args["final-fmu-state-file"],
            logFmiCalls: Boolean(args.logFmiCalls ?? args["log-fmi-calls"]),
          });
          const formatted = formatFmuSimulateResult(simRes, (args.format as "csv" | "json" | "none") ?? "csv");
          if (args.output) {
            fs.writeFileSync(path.resolve(args.output), formatted, "utf-8");
          } else if (formatted) {
            process.stdout.write(formatted);
          }
        } catch (err) {
          if (!aborted) {
            throw new CliError(`FMU simulation failed: ${err instanceof Error ? err.message : String(err)}`, {
              exitCode: 1,
              code: "FMU_SIMULATION_FAILED",
              cause: err,
            });
          }
        }
        return;
      }

      if (args.cloud) {
        await simulateCloud(args);
        return;
      }

      let paths = args.paths ? [...args.paths] : [];
      const langOverride = resolveLanguageOption(args as unknown as Record<string, unknown>);

      // Support single-file and polyglot invocation: `msx simulate model.mo` or `msx simulate circuit.cir`
      if (paths.length === 0 && fs.existsSync(path.resolve(args.name))) {
        try {
          const resolved = await LanguageResolver.resolve(args.name, langOverride);
          const langId = resolved.manifest.id;
          if (langId === "modelica" || langId === "sysml2" || langId === "modelscript") {
            const filePath = args.name;
            const sourceText = fs.readFileSync(path.resolve(filePath), "utf-8");
            args.name = args.model ?? inferPrimaryModelName(filePath, sourceText);
            paths = [filePath];
            args.paths = paths;
          } else {
            await dispatchDomainAction({
              language: langId,
              action: "simulate",
              files: [args.name],
              output: args.output,
              out: args.output,
              format: args.format,
              extraArgs: args as unknown as Record<string, unknown>,
            });
            return;
          }
        } catch {
          // Fall through to standard validation
        }
      }

      if (paths.length === 0) {
        throw new CliError("Error: Please provide at least one Modelica/SysML file or a .fmu archive.", {
          exitCode: 1,
          code: "MISSING_SOURCE_PATH",
        });
      }

      const profiler = new Profiler();
      const memProfiles: Record<string, unknown> = {};
      let lastSnap = args.memoryProfile ? snapshotMemory(true) : null;

      const isSysml = paths.some((p) => p.endsWith(".sysml") || p.endsWith(".kerml"));
      const { isMsxEngineEnabled } = await import("../lib/msx-modelica-bridge.js");
      if (!isSysml && isMsxEngineEnabled(args.engine) && paths[0]) {
        const { simWithMsx } = await import("../lib/msx-modelica-bridge.js");
        const stopTime = args.stopTime ?? args["stop-time"];
        const stepSize =
          args.interval ?? args.stepSize ?? args["step-size"] ?? args.outputInterval ?? args["output-interval"];
        const steps = stepSize && stepSize > 0 ? Math.max(1, Math.round((stopTime ?? 1.0) / stepSize)) : undefined;
        const libDir = paths.slice(1).find((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
        const wantCsv = (args.format ?? "csv") !== "none";
        const simRes = simWithMsx(paths[0], args.model ?? args.name, {
          csv: wantCsv,
          ...(stopTime !== undefined ? { stopTime } : {}),
          ...(steps !== undefined ? { steps } : {}),
          ...(libDir ? { libDir } : {}),
          ...(args.output && args.format !== "json" ? { outputPath: path.resolve(args.output) } : {}),
        });
        if (args.format === "json" && simRes.stdout) {
          const lines = simRes.stdout.trim().split(/\r?\n/);
          const headers = (lines[0] ?? "").split(",");
          const rows = lines
            .slice(1)
            .filter(Boolean)
            .map((line) => {
              const vals = line.split(",");
              const row: Record<string, number> = {};
              headers.forEach((h, idx) => {
                row[h] = Number(vals[idx] ?? 0);
              });
              return row;
            });
          const jsonOut = JSON.stringify(rows, null, 2) + "\n";
          if (args.output) {
            fs.writeFileSync(path.resolve(args.output), jsonOut, "utf-8");
          } else {
            process.stdout.write(jsonOut);
          }
        } else if (!args.output && simRes.stdout) {
          process.stdout.write(simRes.stdout);
        }
        if (args.timing) profiler.report();
        return;
      }
      let arena: DAEBuilder | null = null;

      if (isSysml) {
        profiler.start("parsing");
        const { createSysML2WorkspaceIndex, createSysML2QueryEngine, getSysmlParser, SysML2DaeLowerer } =
          await import("@modelscript/sysml2");
        const ws = createSysML2WorkspaceIndex();
        const parser = getSysmlParser();
        let primarySource = "";
        for (const p of paths) {
          if (p.endsWith(".sysml") || p.endsWith(".kerml")) {
            const content = fs.readFileSync(p, "utf-8");
            const uri = "file://" + path.resolve(p);
            if (parser) {
              ws.register(uri, () => {
                const tree = parser.parse(content);
                return (tree?.rootNode ?? tree) as unknown as ReturnType<
                  NonNullable<Parameters<typeof ws.register>[1]>
                >;
              });
            }
            if (!primarySource || (args.name && content.includes(args.name))) {
              primarySource = content;
            }
          }
        }
        const unified = await ws.getIndexAsync();
        const qe = createSysML2QueryEngine(unified);
        const queryDb = qe.toQueryDB();
        profiler.end("parsing");

        profiler.start("flattening");
        arena = await SysML2DaeLowerer.lowerSystem(primarySource, undefined, {
          queryDb,
          workspaceIndex: ws,
          rootComponentName: args.model || args.name,
        });
        profiler.end("flattening");
      } else {
        const { parser } = await createWasmParser(modelicaWasmPath);
        Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
        const context = Context.createBatch(new NodeFileSystem());

        // Auto-load workspace `.modelscript/packages` and root package from MODELICAPATH if specified
        await context.loadWorkspacePackages();
        const rootName = args.name.split(".")[0];
        if (rootName) {
          await context.loadFromModelicaPath(rootName);
        }

        // Build mapping from absolute resolved paths to user-provided paths
        const pathMap = new Map<string, string>();
        for (const p of paths) {
          pathMap.set(path.resolve(p), p);
        }

        profiler.start("parsing");
        for (const p of paths) await context.addLibrary(p);
        profiler.end("parsing");

        if (args.memoryProfile && lastSnap) {
          const snap = snapshotMemory(true);
          memProfiles["parsing"] = { before: lastSnap, after: snap };
          lastSnap = snap;
        }

        // Flatten the model
        profiler.start("flattening");
        arena = context.flattenArena(args.name, undefined, undefined, {
          backend: args.flattener,
        });
        profiler.end("flattening");
      }

      if (aborted) return;

      if (arena) {
        let hasArrays = hasArrayEquations(arena);
        if (!hasArrays) {
          for (let i = 0; i < arena.varCount; i++) {
            if (arena.getVarShape(i).length > 0) {
              hasArrays = true;
              break;
            }
          }
        }
        if (hasArrays) {
          arena = scalarizeArena(arena, true);
          foldArenaConstants(arena);
        }
      }

      if (args.memoryProfile && lastSnap) {
        const snap = snapshotMemory(true);
        memProfiles["flattening"] = { before: lastSnap, after: snap };
        lastSnap = snap;
      }

      await initBltWasm();

      if (!arena) {
        throw new CliError(`'${args.name}' not found or had flattening errors.`, {
          exitCode: 1,
          code: "FLATTEN_FAILED",
          details: { model: args.name },
        });
      }

      const exp = arena.experiment;
      const startTime = args.startTime ?? exp.startTime ?? 0;
      const stopTime = args.stopTime ?? exp.stopTime ?? 10;
      const step = args.interval ?? exp.interval ?? (stopTime - startTime) / 1000;

      try {
        if (args.jit) {
          args.engine = "jit";
        }
        switch (args.engine) {
          case "wasm":
            await simulateWasm(arena, args, profiler, startTime, stopTime, step, memProfiles, lastSnap, cleanupTracker);
            break;
          case "c":
            await simulateC(arena, args, profiler, startTime, stopTime, step, memProfiles, lastSnap, cleanupTracker);
            break;
          case "jit":
            await simulateJit(arena, args, profiler, startTime, stopTime, step, memProfiles, lastSnap);
            break;
          case "arena":
            await simulateArenaEngine(arena, args, profiler, startTime, stopTime, step, memProfiles, lastSnap);
            break;
          case "js":
          default:
            await simulateJs(arena, args, profiler, startTime, stopTime, step, memProfiles, lastSnap);
            break;
        }
      } catch (err: unknown) {
        if (aborted) return;
        if (isCliError(err)) throw err;
        throw new CliError(`Simulation failed: ${err instanceof Error ? err.message : String(err)}`, {
          exitCode: 1,
          code: "SIMULATION_FAILED",
          cause: err,
        });
      }

      if (aborted) return;

      if (args.memoryProfile) {
        console.error(JSON.stringify({ memory: memProfiles }, null, 2));
      }

      if (args.timing) profiler.report();
    } finally {
      unregisterShutdown();
    }
  },
};

// ── JS Engine ──

/**
 * Executes JavaScript/Arena DAE simulation via `simulateArenaAsync` and formats trajectories to stdout.
 */
async function simulateJs(
  arena: DAEBuilder,
  args: SimulateArgs,
  profiler: Profiler,
  startTime: number,
  stopTime: number,
  step: number,
  memProfiles: Record<string, unknown>,
  lastSnap: MemorySnapshot | null,
): Promise<void> {
  profiler.start("simulation");

  const outputStringIds: number[] = [];
  for (let i = 0; i < arena.varCount; i++) {
    const name = arena.getVarName(i);
    if (!name.startsWith("$") && !name.startsWith("der(")) {
      outputStringIds.push(arena.getVarNameId(i));
    }
  }

  // Map CLI solver to simulateArena solver
  const solver = args.solver as
    "euler" | "rk4" | "dopri5" | "tsit5" | "trbdf2" | "rodas4p" | "bdf" | "auto" | "cvode" | "webgpu";
  const opts: NonNullable<Parameters<typeof simulateArenaAsync>[1]> = {
    startTime,
    stopTime,
    step,
    solver,
    outputStringIds,
    steadyStateOnly: Boolean(args["steady-state"] || args.steadyState),
  };
  if (args.tolerance) {
    opts.atol = Number(args.tolerance);
    opts.rtol = Number(args.tolerance);
  }
  if (args.jacobian) {
    (opts as Record<string, unknown>)["jacobian"] = args.jacobian;
  }
  const simWallStart = performance.now();
  const result = await simulateArenaAsync(arena, opts);
  if (args.realtime && args.realtime > 0) {
    const targetWallMs = ((stopTime - startTime) / args.realtime) * 1000;
    const elapsedMs = performance.now() - simWallStart;
    const remainingMs = Math.min(2000, Math.max(0, targetWallMs - elapsedMs));
    if (remainingMs > 0) {
      await new Promise((r) => setTimeout(r, remainingMs));
    }
  }

  profiler.end("simulation");

  if (args.memoryProfile && lastSnap) {
    const snap = snapshotMemory(true);
    memProfiles["simulation"] = { before: lastSnap, after: snap };
  }

  outputResults(result.t, result.y, result.states, args.format, args.output);
}

// ── Arena Engine ──

/**
 * Executes asynchronous linear-memory DAE simulation (supporting CVODE WASM and WebGPU solvers)
 * via `simulateArenaAsync`.
 */
async function simulateArenaEngine(
  arena: DAEBuilder,
  args: SimulateArgs,
  profiler: Profiler,
  startTime: number,
  stopTime: number,
  step: number,
  memProfiles: Record<string, unknown>,
  lastSnap: MemorySnapshot | null,
): Promise<void> {
  return simulateJs(arena, args, profiler, startTime, stopTime, step, memProfiles, lastSnap);
}

// ── WASM Engine ──

/**
 * Generates standalone C simulation source from the DAE arena, compiles it to WebAssembly
 * via Emscripten (`emcc`), and runs the compiled module under Node.js.
 */
async function simulateWasm(
  arena: DAEBuilder,
  args: SimulateArgs,
  profiler: Profiler,
  startTime: number,
  stopTime: number,
  step: number,
  memProfiles: Record<string, unknown>,
  lastSnap: MemorySnapshot | null,
  cleanupTracker?: SimulationCleanupTracker,
): Promise<void> {
  const modelIdentifier = args.name.replace(/\./g, "_");
  const fmuResult = generateFmu(arena, { modelIdentifier, generationTool: "ModelScript CLI" });
  const isCvode = args.solver === "cvode";

  // Generate standalone C simulation source
  profiler.start("codegen");
  const cSource = generateSimulationC(arena, fmuResult, {
    modelIdentifier,
    startTime,
    stopTime,
    stepSize: step,
    quiet: args.format === "none",
    solver: isCvode ? "cvode" : "rk4",
    tolerance: args.tolerance,
  });
  profiler.end("codegen");

  // Compile with Emscripten
  profiler.start("compilation");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-wasm-"));
  const unregisterTmpDir = cleanupTracker?.registerCleanup(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  try {
    const cFile = path.join(tmpDir, `${modelIdentifier}_sim.c`);
    const jsFile = path.join(tmpDir, `${modelIdentifier}_sim.js`);

    fs.writeFileSync(cFile, cSource);

    const rawEmcc = process.env["EMCC"] ?? "emcc";
    const emcc = /^[a-zA-Z0-9_./-]+$/.test(rawEmcc) ? rawEmcc : "emcc";
    const optFlag = process.env["EMCC_CFLAGS"] ?? (process.env["CFLAGS"] ? process.env["CFLAGS"] : "-O3");
    const emccArgs: string[] = [...optFlag.split(/\s+/).filter(Boolean), "-w", cFile];
    if (isCvode) {
      const sundialsInstall = path.resolve(
        path.dirname(require.resolve("@modelscript/dsl/package.json")),
        ".build/sundials/install",
      );
      emccArgs.push(
        `-I${path.join(sundialsInstall, "include")}`,
        path.join(sundialsInstall, "lib/libsundials_cvode.a"),
        path.join(sundialsInstall, "lib/libsundials_nvecserial.a"),
        path.join(sundialsInstall, "lib/libsundials_core.a"),
      );
    }
    emccArgs.push("-s", "ALLOW_MEMORY_GROWTH=1", "-s", "NODEJS_CATCH_EXIT=0", "-o", jsFile);

    try {
      execFileSync(emcc, emccArgs, { stdio: "pipe", timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
    } catch (e: unknown) {
      const stderr =
        e && typeof e === "object" && "stderr" in e ? String((e as { stderr: unknown }).stderr) : String(e);
      throw new CliError(`WASM compilation failed:\n${stderr}`, {
        exitCode: 1,
        code: "WASM_COMPILATION_FAILED",
        cause: e,
      });
    }
    profiler.end("compilation");

    if (args.memoryProfile && lastSnap) {
      const snap = snapshotMemory(true);
      memProfiles["codegen"] = { before: lastSnap, after: snap };
      lastSnap = snap;
    }

    console.error(`WASM compiled: ${emcc} ${optFlag} → ${jsFile}`);

    // Run simulation via Node
    profiler.start("simulation");
    const output = await runSpawnedSimulation("node", [jsFile], "WASM simulation", cleanupTracker);
    profiler.end("simulation");

    if (args.memoryProfile && lastSnap) {
      const snap = snapshotMemory(true);
      memProfiles["simulation"] = { before: lastSnap, after: snap };
    }

    if (args.format === "none") {
      // No output
    } else if (args.format === "json") {
      const lines = output.trim().split("\n");
      const header = lines[0]?.split(",") ?? [];
      const rows = lines.slice(1).map((l) => l.split(",").map(Number));
      const times = rows.map((r) => r[0] ?? 0);
      const y = rows.map((r) => r.slice(1));
      const varNames = header.slice(1);
      outputResults(times, y, varNames, "json", args.output);
    } else if (args.output) {
      fs.writeFileSync(path.resolve(args.output), output, "utf-8");
    } else {
      process.stdout.write(output);
    }
  } finally {
    unregisterTmpDir?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ── JIT Engine ──

/**
 * Generates standalone C source from the DAE arena and executes it via the in-memory JIT engine (`simulateArenaJit`).
 */
async function simulateJit(
  arena: DAEBuilder,
  args: SimulateArgs,
  profiler: Profiler,
  startTime: number,
  stopTime: number,
  step: number,
  memProfiles: Record<string, unknown>,
  lastSnap: MemorySnapshot | null,
): Promise<void> {
  const modelIdentifier = args.name.replace(/\./g, "_");
  const fmuResult = generateFmu(arena, { modelIdentifier, generationTool: "ModelScript CLI" });

  profiler.start("codegen");
  const cSource = generateSimulationC(arena, fmuResult, {
    modelIdentifier,
    startTime,
    stopTime,
    stepSize: step,
    quiet: args.format === "none",
    solver: "rk4",
    tolerance: args.tolerance,
  });
  profiler.end("codegen");

  profiler.start("simulation");
  const { simulateArenaJit } = await import("@modelscript/simulate");
  const res = await simulateArenaJit(arena, {
    startTime,
    stopTime,
    step,
    cSource,
    modelName: modelIdentifier,
    mode: "auto",
  });
  profiler.end("simulation");

  if (args.timing) {
    console.error(
      `JIT (${res.modeUsed}) compile: ${res.compilationTimeMs.toFixed(2)}ms, exec: ${res.executionTimeMs.toFixed(2)}ms, total: ${res.totalTimeMs.toFixed(2)}ms, cacheHit: ${res.cacheHit}`,
    );
  }

  if (args.memoryProfile && lastSnap) {
    const snap = snapshotMemory(true);
    memProfiles["simulation"] = { before: lastSnap, after: snap };
  }

  outputResults(res.t, res.y, res.states, args.format, args.output);
}

// ── C Engine ──

/**
 * Generates standalone C simulation source from the DAE arena, compiles a native binary via `$CC` (`gcc`),
 * and executes the native binary to stream CSV/JSON trajectories.
 */
async function simulateC(
  arena: DAEBuilder,
  args: SimulateArgs,
  profiler: Profiler,
  startTime: number,
  stopTime: number,
  step: number,
  memProfiles: Record<string, unknown>,
  lastSnap: MemorySnapshot | null,
  cleanupTracker?: SimulationCleanupTracker,
): Promise<void> {
  const modelIdentifier = args.name.replace(/\./g, "_");
  const fmuResult = generateFmu(arena, { modelIdentifier, generationTool: "ModelScript CLI" });
  const isCvode = args.solver === "cvode";

  // Generate standalone C simulation source
  profiler.start("codegen");
  const cSource = generateSimulationC(arena, fmuResult, {
    modelIdentifier,
    startTime,
    stopTime,
    stepSize: step,
    quiet: args.format === "none",
    solver: isCvode ? "cvode" : "rk4",
    tolerance: args.tolerance,
  });
  profiler.end("codegen");

  // Compile
  profiler.start("compilation");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-sim-"));
  const unregisterTmpDir = cleanupTracker?.registerCleanup(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  try {
    const cFile = path.join(tmpDir, `${modelIdentifier}_sim.c`);
    const binFile = path.join(tmpDir, `${modelIdentifier}_sim`);

    fs.writeFileSync(cFile, cSource);

    const splitFlags = (raw: string): string[] =>
      raw
        .trim()
        .split(/\s+/)
        .filter((flag) => flag.length > 0);
    const cc = process.env["CC"] ?? "gcc";
    const optFlags = splitFlags(process.env["CFLAGS"] ?? "-O3 -fno-math-errno");
    const defaultCvodeFlags = [
      "-I/usr/include/omc/sundials",
      "-L/usr/lib/x86_64-linux-gnu/omc",
      "-Wl,-rpath=/usr/lib/x86_64-linux-gnu/omc",
      "-lsundials_cvode",
      "-lsundials_nvecserial",
    ];
    const cvodeFlags = isCvode
      ? process.env["SUNDIALS_FLAGS"]
        ? splitFlags(process.env["SUNDIALS_FLAGS"])
        : defaultCvodeFlags
      : [];
    const ccArgs = [...optFlags, "-w", cFile, ...cvodeFlags, "-o", binFile, "-lm"];

    const ccRes = spawnSync(cc, ccArgs, {
      shell: false,
      stdio: "pipe",
      timeout: 300000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (ccRes.error || ccRes.status !== 0) {
      const stderr = ccRes.stderr ? ccRes.stderr.toString() : "";
      const errMsg = ccRes.error ? ccRes.error.message : stderr || `exit code ${ccRes.status ?? "unknown"}`;
      throw new CliError(`C compilation failed:\n${stderr || errMsg}`, {
        exitCode: 1,
        code: "C_COMPILATION_FAILED",
        ...(ccRes.error ? { cause: ccRes.error } : {}),
      });
    }
    profiler.end("compilation");

    if (args.memoryProfile && lastSnap) {
      const snap = snapshotMemory(true);
      memProfiles["codegen"] = { before: lastSnap, after: snap };
      lastSnap = snap;
    }

    console.error(`Compiled: ${cc} ${optFlags.join(" ")} → ${binFile}`);

    // Execute the compiled binary and capture stdout
    profiler.start("simulation");
    const output = await runSpawnedSimulation(binFile, [], "Simulation binary", cleanupTracker);
    profiler.end("simulation");

    if (args.memoryProfile && lastSnap) {
      const snap = snapshotMemory(true);
      memProfiles["simulation"] = { before: lastSnap, after: snap };
    }

    // The C binary outputs CSV to stdout — relay it or convert to JSON
    if (args.format === "none") {
      // No output requested
    } else if (args.format === "json") {
      const lines = output.trim().split("\n");
      const header = lines[0]?.split(",") ?? [];
      const rows = lines.slice(1).map((line) => {
        const values = line.split(",");
        const row: Record<string, number> = {};
        for (let i = 0; i < header.length; i++) {
          row[header[i] as string] = parseFloat(values[i] ?? "0");
        }
        return row;
      });
      const jsonStr = JSON.stringify(rows, null, 2) + "\n";
      if (args.output) {
        fs.writeFileSync(path.resolve(args.output), jsonStr, "utf-8");
      } else {
        process.stdout.write(jsonStr);
      }
    } else if (args.output) {
      fs.writeFileSync(path.resolve(args.output), output, "utf-8");
    } else {
      // Already CSV — write directly
      process.stdout.write(output);
    }
  } finally {
    unregisterTmpDir?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ── Output helpers ──

/**
 * Formats and writes time-series simulation trajectories (`t`, `y`, `varNames`) to `outputPath`
 * (when specified) or `process.stdout` as CSV or JSON.
 */
function outputResults(t: number[], y: number[][], varNames: string[], format: string, outputPath?: string): void {
  if (format === "none") return;
  let formatted: string;
  if (format === "json") {
    const rows = t.map((time: number, i: number) => {
      const row: Record<string, number> = { time };
      varNames.forEach((name: string, vIndex: number) => {
        row[name] = y[i]?.[vIndex] ?? 0;
      });
      return row;
    });
    formatted = JSON.stringify(rows, null, 2) + "\n";
  } else {
    const lines: string[] = [["time", ...varNames].join(",")];
    for (let i = 0; i < t.length; i++) {
      const values = [t[i], ...varNames.map((_: string, vIndex: number) => y[i]?.[vIndex] ?? 0)];
      lines.push(values.join(","));
    }
    formatted = lines.join("\n") + "\n";
  }

  if (outputPath) {
    fs.writeFileSync(path.resolve(outputPath), formatted, "utf-8");
  } else {
    process.stdout.write(formatted);
  }
}

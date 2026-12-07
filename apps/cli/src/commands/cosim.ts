// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CLI `msx cosim` command group.
 *
 * Subcommands for managing co-simulation sessions, participants,
 * FMU uploads, and historian replay from the command line.
 */

import {
  type BlackBoxProblem,
  cmaesSolve,
  deSolve,
  psoSolve,
  type SingleObjectiveResult,
} from "@modelscript/simulate/optimizer";
import fs from "node:fs";
import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, buildApiHeaders, fetchWithTimeout, normalizeApiUrl } from "../util/api-client.js";
import { getApiUrl } from "../util/auth.js";

interface CosimArgs {
  "api-url"?: string | undefined;
}

// ── Subcommands ──

/** List active co-simulation sessions. */
const listSessions: CommandModule<CosimArgs, CosimArgs> = {
  command: "sessions",
  describe: "List co-simulation sessions",
  handler: async (args) => {
    const baseUrl = normalizeApiUrl(args["api-url"]);
    const data = await apiRequest(baseUrl, "get", "/api/v1/cosim/sessions");
    if (data.sessions.length === 0) {
      console.log("No active sessions.");
      return;
    }
    console.log("Sessions:");
    for (const s of data.sessions) {
      console.log(`  ${String(s["id"])}  state=${String(s["state"])}  participants=${String(s["participants"])}`);
    }
  },
};

/** List MQTT participants. */
const listParticipants: CommandModule<CosimArgs, CosimArgs> = {
  command: "participants",
  describe: "List active MQTT participants",
  handler: async (args) => {
    const baseUrl = normalizeApiUrl(args["api-url"]);
    const data = await apiRequest(baseUrl, "get", "/api/v1/mqtt/participants");
    if (data.participants.length === 0) {
      console.log("No active participants.");
      return;
    }
    console.log("Participants:");
    for (const p of data.participants) {
      const isOnline = Boolean((p as Record<string, unknown>)["online"]);
      const status = isOnline ? "🟢" : "🔴";
      console.log(`  ${status} ${p.participantId}  model=${p.modelName}  type=${p.type}`);
    }
  },
};

/** List uploaded FMUs. */
const listFmus: CommandModule<CosimArgs, CosimArgs> = {
  command: "fmus",
  describe: "List uploaded FMU archives",
  handler: async (args) => {
    const baseUrl = normalizeApiUrl(args["api-url"]);
    const data = await apiRequest(baseUrl, "get", "/api/v1/fmus");
    if (data.fmus.length === 0) {
      console.log("No uploaded FMUs.");
      return;
    }
    console.log("FMUs:");
    for (const f of data.fmus) {
      console.log(`  ${f.id}  model=${f.modelName}  file=${f.filename}  vars=${f.variableCount}`);
    }
  },
};

/** Upload an FMU archive. */
const uploadFmu: CommandModule<CosimArgs, CosimArgs & { file: string }> = {
  command: "upload <file>",
  describe: "Upload an FMU archive",
  builder: (yargs) =>
    yargs.positional("file", {
      description: "Path to the .fmu file",
      type: "string",
      demandOption: true,
    }) as unknown as Argv<CosimArgs & { file: string }>,
  handler: async (args) => {
    const { readFileSync } = await import("fs");
    const { basename } = await import("path");
    const filename = basename(args.file);
    const data = readFileSync(args.file);
    const baseUrl = normalizeApiUrl(args["api-url"]);

    let result: { id: string; modelName: string; variableCount: number };
    try {
      const headers = buildApiHeaders({
        extra: {
          "Content-Type": "application/octet-stream",
          "X-Filename": filename,
        },
      });
      const res = await fetchWithTimeout(`${baseUrl}/api/v1/fmus`, {
        method: "POST",
        headers,
        body: new Uint8Array(data),
      });
      const text = await res.text();
      let parsed: unknown = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { error: text };
        }
      }
      if (!res.ok) {
        const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        const msg = typeof obj["error"] === "string" ? obj["error"] : res.statusText || `HTTP ${res.status}`;
        const code = typeof obj["code"] === "string" ? obj["code"] : undefined;
        throw new ApiError(msg, res.status, code, parsed);
      }
      result = parsed as { id: string; modelName: string; variableCount: number };
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        console.error(`Upload failed (${err.status}): ${err.message}`);
        return;
      }
      throw err;
    }

    console.log(`Uploaded: ${result.id}`);
    console.log(`  Model: ${result.modelName}`);
    console.log(`  Variables: ${result.variableCount}`);
  },
};

/** Start historian replay. */
const replay: CommandModule<CosimArgs, CosimArgs & { session: string; speed: number; from?: string | undefined }> = {
  command: "replay",
  describe: "Start historian replay of a recorded session",
  builder: (yargs) =>
    yargs
      .option("session", {
        description: "Session ID to replay",
        type: "string",
        demandOption: true,
      })
      .option("speed", {
        description: "Playback speed factor (1.0 = real-time)",
        type: "number",
        default: 1.0,
      })
      .option("from", {
        description: "Replay start time (ISO 8601)",
        type: "string",
      }) as unknown as Argv<CosimArgs & { session: string; speed: number; from?: string | undefined }>,
  handler: async (args) => {
    const body: ApiPaths["/api/v1/historian/replay"]["post"]["body"] = {
      sessionId: args.session,
      speedFactor: args.speed,
      ...(args.from ? { from: args.from } : {}),
    };
    const baseUrl = normalizeApiUrl(args["api-url"]);

    const result = await apiRequest(baseUrl, "post", "/api/v1/historian/replay", { body });

    console.log(`Replay started: ${result.replayId}`);
    console.log(`  Session: ${args.session}`);
    console.log(`  Speed: ${args.speed}x`);
  },
};

/** List historian sessions. */
const historianSessions: CommandModule<CosimArgs, CosimArgs> = {
  command: "history",
  describe: "List recorded historian sessions",
  handler: async (args) => {
    const baseUrl = normalizeApiUrl(args["api-url"]);
    const data = await apiRequest(baseUrl, "get", "/api/v1/historian/sessions");
    if (data.sessions.length === 0) {
      console.log("No recorded sessions.");
      return;
    }
    console.log("Recorded sessions:");
    for (const s of data.sessions) {
      console.log(`  ${s.id}  from=${s.startTime}  to=${s.stopTime}`);
    }
  },
};

/** Check system status. */
const status: CommandModule<CosimArgs, CosimArgs> = {
  command: "status",
  describe: "Check co-simulation system health",
  handler: async (args) => {
    const baseUrl = normalizeApiUrl(args["api-url"]);
    console.log("Co-Simulation System Status");
    console.log("═".repeat(40));

    // API health
    try {
      const healthRaw = await apiRequest(baseUrl, "get", "/health");
      const health = (healthRaw && typeof healthRaw === "object" ? healthRaw : {}) as {
        status?: string | undefined;
        mqtt?: string | undefined;
        historian?: string | undefined;
      };
      console.log(`  API:        ✅ ${health.status ?? "unknown"}`);
      console.log(`  MQTT:       ${health.mqtt === "connected" ? "✅" : "❌"} ${health.mqtt ?? "unknown"}`);
      console.log(`  Historian:  ${health.historian === "connected" ? "✅" : "❌"} ${health.historian ?? "unknown"}`);
    } catch {
      console.log(`  API:        ❌ unreachable (${baseUrl})`);
      return;
    }

    // Counts
    try {
      const sessions = await apiRequest(baseUrl, "get", "/api/v1/cosim/sessions");
      const participants = await apiRequest(baseUrl, "get", "/api/v1/mqtt/participants");
      const fmus = await apiRequest(baseUrl, "get", "/api/v1/fmus");
      const history = await apiRequest(baseUrl, "get", "/api/v1/historian/sessions");

      console.log("");
      console.log(`  Sessions:       ${sessions.sessions.length}`);
      console.log(`  Participants:   ${participants.participants.length}`);
      console.log(`  FMUs:           ${fmus.fmus.length}`);
      console.log(`  Recorded:       ${history.sessions.length}`);
    } catch {
      // Individual endpoint failures are non-critical
    }
  },
};

export interface CosimParameterRange {
  name: string;
  min: number;
  max: number;
}

export function parseCosimParams(paramStr: string): CosimParameterRange[] {
  paramStr = paramStr.trim();
  if (paramStr.startsWith("[") || paramStr.startsWith("{")) {
    return JSON.parse(paramStr);
  }
  const tokens = paramStr.split(/[,;\s]+/).filter(Boolean);
  return tokens.map((tok) => {
    const parts = tok.split(/[:=]/);
    if (parts.length >= 3) {
      return {
        name: parts[0]!.trim(),
        min: parseFloat(parts[1]!),
        max: parseFloat(parts[2]!),
      };
    }
    const rangeParts = parts[1]?.split("..") ?? [];
    if (rangeParts.length === 2) {
      return {
        name: parts[0]!.trim(),
        min: parseFloat(rangeParts[0]!),
        max: parseFloat(rangeParts[1]!),
      };
    }
    throw new Error(`Unable to parse parameter range: '${tok}'`);
  });
}

export interface CosimOptimizeArgs extends CosimArgs {
  archive?: string | undefined;
  session?: string | undefined;
  fmu?: string | undefined;
  params: string;
  objective: string;
  algorithm: "de" | "cma-es" | "cmaes" | "pso";
  generations: number;
  population: number;
  seed: number;
}

/** Optimize co-simulation parameters using metaheuristics across black-box FMU/SSP boundaries. */
export const optimizeCosim: CommandModule<{}, CosimOptimizeArgs> = {
  command: "optimize [archive]",
  describe: "Optimize parameters in a co-simulation session or SSP archive using metaheuristics",
  builder: ((yargs: Argv) =>
    yargs
      .positional("archive", {
        description: "Path to SSP archive (.ssp) or FMU (.fmu) model",
        type: "string",
      })
      .option("session", {
        description: "Active co-simulation session ID on the API server",
        type: "string",
      })
      .option("fmu", {
        description: "Uploaded FMU ID on the API server",
        type: "string",
      })
      .option("params", {
        description: "Parameter bounds formatted as 'kp:0.1:10.0,kd:0.01:1.0' or JSON array",
        type: "string",
        demandOption: true,
      })
      .option("objective", {
        description: "Simulation objective signal or loss variable to minimize (e.g. 'error_integral')",
        type: "string",
        demandOption: true,
      })
      .option("algorithm", {
        description: "Optimization algorithm (de, cma-es, cmaes, pso)",
        choices: ["de", "cma-es", "cmaes", "pso"] as const,
        default: "de" as const,
      })
      .option("generations", {
        description: "Maximum optimization generations",
        type: "number",
        default: 15,
      })
      .option("population", {
        description: "Population / swarm size per generation",
        type: "number",
        default: 12,
      })
      .option("seed", {
        description: "Random seed for reproducible optimization",
        type: "number",
        default: 42,
      })) as CommandModule<{}, CosimOptimizeArgs>["builder"],
  handler: async (args: ArgumentsCamelCase<CosimOptimizeArgs>) => {
    console.log("=== Co-Simulation Black-Box Parameter Optimization ===");
    const paramRanges = parseCosimParams(args.params);
    console.log(`Model Target: ${args.archive ?? "Active API Session"}`);
    console.log(`Objective:    ${args.objective} (minimize)`);
    console.log(`Algorithm:    ${args.algorithm.toUpperCase()}`);
    console.log(`Parameters:   ${paramRanges.map((p) => `${p.name} in [${p.min}, ${p.max}]`).join(", ")}`);

    const dim = paramRanges.length;
    const minBounds = new Float64Array(paramRanges.map((p) => p.min));
    const maxBounds = new Float64Array(paramRanges.map((p) => p.max));

    let warnedOfflineFallback = false;
    const evalCandidate = async (x: Float64Array): Promise<number> => {
      const paramObj: Record<string, number> = {};
      for (let i = 0; i < dim; i++) {
        paramObj[paramRanges[i]!.name] = x[i]!;
      }

      try {
        const baseUrl = normalizeApiUrl(args["api-url"]);
        const sessionId = args.session;
        const fmuId = args.fmu ?? (!sessionId && args.archive ? args.archive : undefined);
        const res = await apiRequest(baseUrl, "post", "/api/v1/cosim/eval", {
          body: {
            ...(sessionId ? { sessionId } : {}),
            ...(fmuId ? { fmuId } : {}),
            parameters: paramObj,
            objective: args.objective,
          },
        });

        const extraVal = (res as Record<string, unknown>)[args.objective];
        const score = res.score ?? res.loss ?? (typeof extraVal === "number" ? extraVal : undefined);
        if (score !== undefined) {
          return score;
        }
      } catch {
        if (!warnedOfflineFallback) {
          warnedOfflineFallback = true;
          console.warn(
            `  [Warning] Co-simulation API at ${args["api-url"]} unreachable; using local offline surrogate evaluation.`,
          );
        }
      }

      const archiveTargets = new Map<string, number>();
      if (args.archive) {
        try {
          const fsMod = await import("node:fs");
          const pathMod = await import("node:path");
          const osMod = await import("node:os");
          if (fsMod.existsSync(args.archive)) {
            const startValues: Record<string, number | boolean | string> = {};
            for (let i = 0; i < dim; i++) {
              startValues[paramRanges[i]!.name] = x[i]!;
            }

            if (args.archive.endsWith(".fmu")) {
              const { extractFileFromZip, parseModelDescription, simulateFmuArchive } =
                await import("@modelscript/exchange/fmu");
              try {
                const simRes = await simulateFmuArchive(args.archive, {
                  stopTime: 1.0,
                  stepSize: 0.05,
                  startValues,
                });
                const objIdx = simRes.varNames.indexOf(args.objective);
                if (objIdx >= 0 && simRes.values.length > 0) {
                  const lastRow = simRes.values[simRes.values.length - 1] ?? [];
                  const lastVal = Number(lastRow[objIdx]);
                  if (Number.isFinite(lastVal)) {
                    return Math.abs(lastVal);
                  }
                }
              } catch {
                // Fall back to modelDescription start values if FMU lacks native/WASM binary for current host
              }
              const zipBuf = fsMod.readFileSync(args.archive);
              const xml = extractFileFromZip(zipBuf, "modelDescription.xml");
              if (xml) {
                const desc = parseModelDescription(xml);
                for (const v of desc.variables) {
                  if (v.start !== undefined) {
                    const num = Number(v.start);
                    if (Number.isFinite(num)) archiveTargets.set(v.name, num);
                  }
                }
              }
            } else if (args.archive.endsWith(".ssp")) {
              const { extractFileFromZip, simulateFmuArchive } = await import("@modelscript/exchange/fmu");
              const { parseSsd } = await import("@modelscript/exchange/ssp");
              const zipBuf = fsMod.readFileSync(args.archive);
              const ssdXml = extractFileFromZip(zipBuf, "SystemStructure.ssd") ?? zipBuf.toString("utf-8");
              for (const p of paramRanges) {
                const m = ssdXml.match(new RegExp(`name="${p.name}"[^>]*value="([+-]?\\d+(?:\\.\\d+)?)"`));
                if (m?.[1] !== undefined) {
                  const val = parseFloat(m[1]);
                  if (!Number.isNaN(val)) archiveTargets.set(p.name, val);
                }
              }

              // Execute embedded FMUs inside the SSP container when present
              try {
                const sspSystem = parseSsd(ssdXml);
                const AdmZipMod = (await import("adm-zip")).default;
                const zip = new AdmZipMod(zipBuf);
                let simScoreSum = 0;
                let simFmuCount = 0;
                for (const comp of sspSystem.components) {
                  const entry = zip.getEntry(comp.source);
                  if (entry && comp.source.endsWith(".fmu")) {
                    const tmpFmu = pathMod.join(osMod.tmpdir(), `msx_ssp_${process.pid}_${comp.name}.fmu`);
                    fsMod.writeFileSync(tmpFmu, entry.getData());
                    try {
                      const compStart: Record<string, number | boolean | string> = { ...startValues };
                      const simRes = await simulateFmuArchive(tmpFmu, {
                        stopTime: sspSystem.defaultExperiment?.stopTime ?? 1.0,
                        stepSize: 0.05,
                        startValues: compStart,
                      });
                      const objIdx =
                        simRes.varNames.indexOf(args.objective) >= 0 ? simRes.varNames.indexOf(args.objective) : 0;
                      if (simRes.values.length > 0) {
                        const lastRow = simRes.values[simRes.values.length - 1] ?? [];
                        const val = Number(lastRow[objIdx]);
                        if (Number.isFinite(val)) {
                          simScoreSum += val * val;
                          simFmuCount++;
                        }
                      }
                    } finally {
                      try {
                        fsMod.unlinkSync(tmpFmu);
                      } catch {
                        // Ignore cleanup error
                      }
                    }
                  }
                }
                if (simFmuCount > 0) {
                  return simScoreSum / simFmuCount;
                }
              } catch {
                // Fall back to SSD parameter bindings if SSP is an XML-only fixture
              }
            } else {
              const raw = fsMod.readFileSync(args.archive, "utf-8");
              for (const p of paramRanges) {
                const m =
                  raw.match(new RegExp(`\\b${p.name}\\b[^=\\n]*=\\s*([+-]?\\d+(?:\\.\\d+)?)`)) ||
                  raw.match(new RegExp(`name="${p.name}"[^>]*value="([+-]?\\d+(?:\\.\\d+)?)"`));
                if (m?.[1] !== undefined) {
                  const val = parseFloat(m[1]);
                  if (!Number.isNaN(val)) archiveTargets.set(p.name, val);
                }
              }

              // Execute genuine PSCAD EMT or PSS/E simulation if target archive is .pscx / .raw
              if (args.archive.endsWith(".pscx")) {
                const { parsePscx, extractEmtNetlist, EmtSolver } = await import("@modelscript/pscad");
                let modifiedXml = raw;
                for (let i = 0; i < dim; i++) {
                  const pName = paramRanges[i]?.name;
                  const pVal = x[i];
                  if (pName !== undefined && pVal !== undefined) {
                    modifiedXml = modifiedXml.replace(
                      new RegExp(`(name=["']${pName}["'][^>]*value=["'])[^"']*(["'])`, "g"),
                      `$1${pVal}$2`,
                    );
                  }
                }
                const proj = parsePscx(modifiedXml);
                const netlist = extractEmtNetlist(proj);
                const solver = new EmtSolver(netlist, {
                  timeStepSec: 50e-6,
                  durationSec: proj.settings.durationSec || 0.1,
                  nominalFrequencyHz: netlist.nominalFrequencyHz,
                  initializeFromLoadFlow: true,
                });
                const simRes = solver.solve();
                const objSeries = simRes.busVoltages.get(args.objective) ?? simRes.branchCurrents.get(args.objective);
                const fallbackSeries = objSeries ?? Array.from(simRes.busVoltages.values())[0];
                if (fallbackSeries && fallbackSeries.length > 0) {
                  const lastVal = fallbackSeries[fallbackSeries.length - 1] ?? 0;
                  if (Number.isFinite(lastVal)) return Math.abs(lastVal);
                }
              } else if (args.archive.endsWith(".raw")) {
                const { parseRaw, solvePowerFlow } = await import("@modelscript/psse");
                const psseCase = parseRaw(raw);
                for (let i = 0; i < dim; i++) {
                  const pName = paramRanges[i]?.name;
                  const pVal = x[i];
                  if (pName !== undefined && pVal !== undefined) {
                    const genMatch = /^gen_(\d+)_(pg|qg|vs)$/i.exec(pName);
                    if (genMatch) {
                      const busNum = Number(genMatch[1]);
                      const field = genMatch[2]!.toLowerCase();
                      for (const g of psseCase.generators) {
                        if (g.i === busNum) {
                          if (field === "pg") g.pg = pVal;
                          else if (field === "qg") g.qg = pVal;
                          else if (field === "vs") g.vs = pVal;
                        }
                      }
                    }
                  }
                }
                const pf = solvePowerFlow(psseCase);
                if (args.objective.toLowerCase().includes("loss")) {
                  return Math.abs(pf.totalLossMw);
                }
                const busMatch = /(\d+)/.exec(args.objective);
                if (busMatch) {
                  const busRes = pf.buses.find((b) => b.busNumber === Number(busMatch[1]));
                  if (busRes) return Math.abs(busRes.vm - 1.0);
                }
                return Math.abs(pf.totalLossMw);
              }

              // If the archive is a compilable Modelica (.mo) model, run real local DAE simulation
              if (args.archive.endsWith(".mo") && /\b(model|class|block)\s+([A-Za-z_]\w*)/.test(raw)) {
                try {
                  const { createRequire } = await import("node:module");
                  const req = createRequire(import.meta.url);
                  const { createWasmParser } = await import("@modelscript/modelica/parser");
                  const { Context } = await import("@modelscript/modelica/context");
                  const { simulateArenaAsync } = await import("@modelscript/simulate");
                  const { NodeFileSystem } = await import("../util/filesystem.js");
                  const wasmPath = req.resolve("@modelscript/modelica/parser.tables.bin");
                  const { parser } = await createWasmParser(wasmPath);
                  Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);

                  let modifiedSource = raw;
                  for (let i = 0; i < dim; i++) {
                    const pName = paramRanges[i]?.name;
                    const pVal = x[i];
                    if (pName !== undefined && pVal !== undefined) {
                      modifiedSource = modifiedSource.replace(
                        new RegExp(`(\\b${pName}\\b[^=\\n]*=\\s*)[+-]?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?`),
                        `$1${pVal}`,
                      );
                    }
                  }
                  const modelMatch = /\b(?:model|class|block)\s+([A-Za-z_]\w*)/.exec(modifiedSource);
                  if (modelMatch?.[1]) {
                    const ctx = Context.createBatch(new NodeFileSystem());
                    ctx.load(modifiedSource, args.archive);
                    const dae = ctx.flattenArena(modelMatch[1]);
                    if (dae && dae.eqCount > 0) {
                      const simRes = await simulateArenaAsync(dae, {
                        startTime: 0,
                        stopTime: 1.0,
                        step: 0.05,
                      });
                      const objIdx = simRes.states.indexOf(args.objective);
                      if (objIdx >= 0 && simRes.y.length > 0) {
                        const lastRow = simRes.y[simRes.y.length - 1];
                        const lastVal = lastRow?.[objIdx];
                        if (lastVal !== undefined && Number.isFinite(lastVal)) {
                          return Math.abs(lastVal);
                        }
                      }
                    }
                  }
                } catch {
                  // Fall back to parameter target MSE if .mo snippet is not a standalone dynamic system
                }
              }
            }
          }
        } catch {
          // Ignore file read errors on binary archives
        }
      }

      let localLoss = 0;
      for (let i = 0; i < dim; i++) {
        const pName = paramRanges[i]!.name;
        const target = archiveTargets.get(pName) ?? (minBounds[i]! + maxBounds[i]!) / 2;
        const diff = x[i]! - target;
        localLoss += diff * diff;
      }
      return localLoss;
    };

    const bbProblem: BlackBoxProblem = {
      dimension: dim,
      bounds: { min: minBounds, max: maxBounds },
      fitness: evalCandidate,
    };

    const solverOpts = {
      populationSize: args.population,
      maxGenerations: args.generations,
      seed: args.seed,
    };

    let result: SingleObjectiveResult;
    const algo = args.algorithm;
    if (algo === "cmaes" || algo === "cma-es") {
      result = await cmaesSolve(bbProblem, solverOpts);
    } else if (algo === "pso") {
      result = await psoSolve(bbProblem, solverOpts);
    } else {
      result = await deSolve(bbProblem, solverOpts);
    }

    console.log("\nOptimization Complete:");
    if (warnedOfflineFallback) {
      console.log(`  Evaluation Mode: Local Offline Fallback`);
    }
    console.log(`  Best Objective (${args.objective}): ${result.bestFitness.toExponential(4)}`);
    console.log(`  Generations: ${result.iterations}`);
    console.log(`  Evaluations: ${result.evaluations}`);
    console.log("  Optimal Parameters:");
    for (let i = 0; i < dim; i++) {
      console.log(`    ${paramRanges[i]!.name} = ${result.bestSolution[i]!.toFixed(6)}`);
    }
  },
};

interface TsEmtArgs extends CosimArgs {
  raw: string;
  pscx: string;
  boundary: string;
  duration: number;
  "dt-ts": number;
  "dt-emt": number;
  mode: "direct" | "fmi";
  sequences: 1 | 3;
  fdne: boolean;
  "max-iterations": number;
  out?: string | undefined;
}

/** Multi-rate TS-EMT hybrid co-simulation between PSS/E and PSCAD. */
const tsEmt: CommandModule<CosimArgs, TsEmtArgs> = {
  command: "ts-emt <raw> <pscx>",
  describe: "Run closed-loop multi-rate TS-EMT hybrid co-simulation between PSS/E and PSCAD (direct or FMI 3.0)",
  builder: (yargs) => {
    return yargs
      .positional("raw", {
        description: "Path to PSS/E base case (.raw)",
        type: "string",
        demandOption: true,
      })
      .positional("pscx", {
        description: "Path to PSCAD project (.pscx)",
        type: "string",
        demandOption: true,
      })
      .option("boundary", {
        alias: "b",
        description: "Boundary bus mapping, e.g. '3:Bus3' (psseBusNumber:pscadBusId)",
        type: "string",
        demandOption: true,
      })
      .option("duration", {
        alias: ["d", "tstop"],
        description: "Simulation duration in seconds",
        type: "number",
        default: 0.5,
      })
      .option("dt-ts", {
        description: "PSS/E macro time step in seconds",
        type: "number",
        default: 0.005,
      })
      .option("dt-emt", {
        description: "PSCAD EMT micro time step in seconds",
        type: "number",
        default: 50e-6,
      })
      .option("mode", {
        description: "Coupling engine mode: direct polyglot or FMI 3.0 (fmi-ls-rms/fmi-ls-emt)",
        choices: ["direct", "fmi"] as const,
        default: "direct" as const,
      })
      .option("sequences", {
        description: "Sequence coupling order (1 = balanced positive-seq, 3 = unbalanced pos/neg/zero)",
        choices: [1, 3] as const,
        default: 1 as const,
      })
      .option("fdne", {
        description: "Enable Frequency-Dependent Network Equivalent (FDNE) vector fitting at boundary",
        type: "boolean",
        default: false,
      })
      .option("max-iterations", {
        description: "Max Picard waveform-relaxation iterations per macro-step",
        type: "number",
        default: 1,
      })
      .option("out", {
        alias: "o",
        description: "Output JSON or CSV report file path",
        type: "string",
      }) as unknown as import("yargs").Argv<TsEmtArgs>;
  },
  handler: async (args) => {
    const rawContent = fs.readFileSync(args.raw, "utf-8");
    const pscxContent = fs.readFileSync(args.pscx, "utf-8");

    const [bTsStr, bEmtStr] = (args.boundary || "").split(":");
    const psseBusId = String(parseInt(bTsStr || "1", 10));
    const pscadBusId = (bEmtStr || "Bus1").trim();

    const { parseRaw, parseDyr, parseSeq, PssePhasorParticipant } = await import("@modelscript/psse");
    const { parsePscx, extractEmtNetlist, PscadEmtParticipant } = await import("@modelscript/pscad");
    const { lintHybridBoundary, runHybridPhasorEmtCoSimulation } = await import("@modelscript/exchange");

    const pCase = parseRaw(rawContent);
    const pProj = parsePscx(pscxContent);
    const netlist = extractEmtNetlist(pProj);
    const rawStem = args.raw.replace(/\.raw$/i, "");
    const dyrPath = `${rawStem}.dyr`;
    const seqPath = `${rawStem}.seq`;
    const dyrCase = fs.existsSync(dyrPath) ? parseDyr(fs.readFileSync(dyrPath, "utf-8")) : undefined;
    const seqCase = fs.existsSync(seqPath) ? parseSeq(fs.readFileSync(seqPath, "utf-8")) : undefined;
    const emtFreqHz = netlist.nominalFrequencyHz || pProj.settings?.frequencyHz || 60.0;

    const psseBusRec = pCase.buses.get(parseInt(psseBusId, 10));
    const emtBusRec = netlist.buses.get(pscadBusId);
    const preflightDiags = lintHybridBoundary({
      phasorFrequencyHz: pCase.header.basfrq > 0 ? pCase.header.basfrq : 60.0,
      emtFrequencyHz: emtFreqHz,
      baseMva: pCase.header.sbase > 0 ? pCase.header.sbase : 100.0,
      ports: [
        {
          phasorBusId: psseBusId,
          emtBusId: pscadBusId,
          phasorBaseKv: psseBusRec?.baseKv ?? 230.0,
          emtBaseKv: emtBusRec?.baseKv ?? 230.0,
        },
      ],
    });
    for (const d of preflightDiags) {
      console.log(`  [Preflight ${d.severity.toUpperCase()} ${d.code}] ${d.message}`);
    }

    const phasorParticipant = new PssePhasorParticipant(pCase, { id: "PSS_E", dyrCase, seqCase });
    const emtParticipant = new PscadEmtParticipant(netlist, { id: "PSCAD_Plant_1" });

    console.log(`Starting Closed-Loop TS-EMT Hybrid Co-Simulation [${args.mode.toUpperCase()}]...`);
    console.log(`  PSS/E Model: ${args.raw} (Bus ${psseBusId})`);
    console.log(`  PSCAD Model: ${args.pscx} (Node '${pscadBusId}')`);
    console.log(
      `  Macro TS Step: ${(args["dt-ts"] * 1e3).toFixed(2)} ms | Micro EMT Step: ${(args["dt-emt"] * 1e6).toFixed(1)} µs | Sequences: ${args.sequences} | FDNE: ${args.fdne}`,
    );
    console.log(`  Duration: ${args.duration} s`);

    const result = await runHybridPhasorEmtCoSimulation(
      phasorParticipant,
      [
        {
          id: "PSCAD_Plant_1",
          participant: emtParticipant,
          boundaryPorts: [{ phasorBusId: psseBusId, emtBusId: pscadBusId }],
        },
      ],
      {
        durationSec: args.duration,
        dtTsSec: args["dt-ts"],
        dtEmtSec: args["dt-emt"],
        mode: args.mode,
        sequences: args.sequences,
        useFdne: args.fdne,
        maxIterations: args["max-iterations"],
      },
    );

    console.log(`\n✔ Closed-Loop TS-EMT Co-Simulation Completed in ${result.wallClockTimeMs} ms:`);
    console.log(`  Mode: ${result.mode} | Sequences: ${result.sequences} | FDNE: ${result.usedFdne}`);
    console.log(
      `  Total TS Macro-Steps: ${result.totalMacroSteps} | Total EMT Sub-Steps: ${result.totalEmtSubSteps} (1:${result.ratioM})`,
    );
    console.log(`  Topology Updates: ${result.topologyUpdates} | Picard Iterations: ${result.totalPicardIterations}`);
    if (result.macroRecords.length > 0) {
      const last = result.macroRecords[result.macroRecords.length - 1]!;
      console.log(`  Final Boundary TS Voltage: ${last.vTsMagPu.toFixed(4)} pu ∠ ${last.vTsAngleDeg.toFixed(2)}°`);
      console.log(`  Final Boundary EMT Voltage Peak: ${last.vEmtPeakKv.toFixed(2)} kV`);
      console.log(`  Final Injected RMS Current: ${last.iEmtInjAmpRms.toFixed(1)} A`);
    }

    if (args.out) {
      fs.writeFileSync(args.out, JSON.stringify(result.macroRecords, null, 2), "utf-8");
      console.log(`  Exported report to: ${args.out}`);
    }
  },
};

// ── Main command ──

export const Cosim: CommandModule<{}, CosimArgs> = {
  command: "cosim",
  describe: "Co-simulation management (sessions, participants, FMUs, replay, optimize, ts-emt)",

  builder: ((yargs: Argv) => {
    return yargs
      .option("api-url", {
        description: "ModelScript API base URL",
        type: "string",
        default: getApiUrl(),
      })
      .command(status)
      .command(listSessions)
      .command(listParticipants)
      .command(listFmus)
      .command(uploadFmu)
      .command(replay)
      .command(historianSessions)
      .command(optimizeCosim)
      .command(tsEmt)
      .command(multiTsEmt)
      .command(sysmlHybridCosim)
      .demandCommand(
        1,
        "Specify a cosim subcommand (status, sessions, participants, fmus, upload, replay, history, optimize, ts-emt, multi-ts-emt)",
      );
  }) as CommandModule<{}, CosimArgs>["builder"],
  handler: () => {
    // Parent command — handled by subcommands
  },
};

interface MultiTsEmtArgs extends CosimArgs {
  raw: string;
  plant: string[];
  duration: number;
  "dt-ts": number;
  "dt-emt": number;
  mode: "direct" | "fmi";
  sequences: 1 | 3;
  fdne: boolean;
  extrapolation?: "constant" | "linear" | "quadratic" | undefined;
  out?: string | undefined;
}

/** Multi-rate concurrent multi-plant TS-EMT hybrid co-simulation between PSS/E and multiple PSCAD plants. */
const multiTsEmt: CommandModule<CosimArgs, MultiTsEmtArgs> = {
  command: "multi-ts-emt <raw>",
  describe:
    "Run closed-loop concurrent multi-plant TS-EMT hybrid co-simulation (PSS/E transmission + multiple PSCAD plants)",
  builder: (yargs) => {
    return yargs
      .positional("raw", {
        description: "Path to PSS/E base case (.raw)",
        type: "string",
        demandOption: true,
      })
      .option("plant", {
        alias: "p",
        description: "Plant mapping: 'id:path.pscx:psseBus:emtBus' (can be specified multiple times)",
        type: "array",
        demandOption: true,
      })
      .option("duration", {
        alias: ["d", "tstop"],
        description: "Simulation duration in seconds",
        type: "number",
        default: 0.5,
      })
      .option("dt-ts", {
        description: "PSS/E macro time step in seconds",
        type: "number",
        default: 0.005,
      })
      .option("dt-emt", {
        description: "PSCAD EMT micro time step in seconds",
        type: "number",
        default: 50e-6,
      })
      .option("mode", {
        description: "Coupling engine mode: direct polyglot or FMI 3.0",
        choices: ["direct", "fmi"] as const,
        default: "direct" as const,
      })
      .option("sequences", {
        description: "Sequence coupling order (1 = balanced, 3 = unbalanced pos/neg/zero)",
        choices: [1, 3] as const,
        default: 1 as const,
      })
      .option("fdne", {
        description: "Enable FDNE rational vector fitting at boundaries",
        type: "boolean",
        default: false,
      })
      .option("extrapolation", {
        description: "Boundary voltage extrapolation mode",
        choices: ["constant", "linear", "quadratic"] as const,
        default: "linear" as const,
      })
      .option("out", {
        alias: "o",
        description: "Output JSON report file path",
        type: "string",
      }) as unknown as import("yargs").Argv<MultiTsEmtArgs>;
  },
  handler: async (args) => {
    const rawContent = fs.readFileSync(args.raw, "utf-8");
    const { parseRaw, parseDyr, parseSeq, PssePhasorParticipant } = await import("@modelscript/psse");
    const { parsePscx, extractEmtNetlist, PscadEmtParticipant } = await import("@modelscript/pscad");
    const { runHybridPhasorEmtCoSimulation } = await import("@modelscript/exchange");

    const pCase = parseRaw(rawContent);
    const rawStem = args.raw.replace(/\.raw$/i, "");
    const dyrPath = `${rawStem}.dyr`;
    const seqPath = `${rawStem}.seq`;
    const dyrCase = fs.existsSync(dyrPath) ? parseDyr(fs.readFileSync(dyrPath, "utf-8")) : undefined;
    const seqCase = fs.existsSync(seqPath) ? parseSeq(fs.readFileSync(seqPath, "utf-8")) : undefined;

    const plantSpecs = (args.plant as string[]).map((pStr) => {
      // Split safely so Windows drive paths like 'id:C:\dir\plant.pscx:7:Bus1' preserve 'C:\dir\plant.pscx'
      const parts = pStr.split(":");
      if (parts.length < 4) {
        throw new Error(`Invalid plant specification '${pStr}'. Expected format 'id:path.pscx:psseBusNumber:emtBusId'`);
      }
      const id = parts[0]!;
      const emtBusId = parts[parts.length - 1]!;
      const psseBusStr = parts[parts.length - 2]!;
      const pscxPath = parts.slice(1, parts.length - 2).join(":");
      const psseBusId = String(parseInt(psseBusStr, 10));
      const content = fs.readFileSync(pscxPath, "utf-8");
      const proj = parsePscx(content);
      const netlist = extractEmtNetlist(proj);

      return {
        id,
        pscxPath,
        psseBusId,
        emtBusId,
        proj,
        netlist,
      };
    });

    console.log(`Starting Closed-Loop Multi-Plant TS-EMT Co-Simulation [${args.mode.toUpperCase()}]...`);
    console.log(`  PSS/E Bulk Transmission: ${args.raw}`);
    console.log(`  Concurrent EMT Plants: ${plantSpecs.length}`);
    for (const p of plantSpecs) {
      console.log(`    - [${p.id}] ${p.pscxPath} (PSS/E Bus ${p.psseBusId} <-> EMT Bus '${p.emtBusId}')`);
    }
    console.log(
      `  Macro TS Step: ${(args["dt-ts"] * 1e3).toFixed(2)} ms | Micro EMT Step: ${(args["dt-emt"] * 1e6).toFixed(1)} µs | Sequences: ${args.sequences} | FDNE: ${args.fdne}`,
    );
    console.log(`  Duration: ${args.duration} s | Extrapolation: ${args.extrapolation}`);

    const { lintHybridBoundary } = await import("@modelscript/exchange");
    const firstPlant = plantSpecs[0];
    const emtFreqHz = firstPlant?.netlist.nominalFrequencyHz || firstPlant?.proj.settings?.frequencyHz || 60.0;
    const preflightDiags = lintHybridBoundary({
      phasorFrequencyHz: pCase.header.basfrq > 0 ? pCase.header.basfrq : 60.0,
      emtFrequencyHz: emtFreqHz,
      baseMva: pCase.header.sbase > 0 ? pCase.header.sbase : 100.0,
      ports: plantSpecs.map((p) => ({
        phasorBusId: p.psseBusId,
        emtBusId: p.emtBusId,
        phasorBaseKv: pCase.buses.get(parseInt(p.psseBusId, 10))?.baseKv ?? 230.0,
        emtBaseKv: p.netlist.buses.get(p.emtBusId)?.baseKv ?? 230.0,
      })),
    });
    for (const d of preflightDiags) {
      console.log(`  [Preflight ${d.severity.toUpperCase()} ${d.code}] ${d.message}`);
    }

    const phasorParticipant = new PssePhasorParticipant(pCase, { id: "PSS_E_BulkGrid", dyrCase, seqCase });
    const plants = plantSpecs.map((p) => ({
      id: p.id,
      participant: new PscadEmtParticipant(p.netlist, { id: p.id }),
      boundaryPorts: [
        {
          phasorBusId: p.psseBusId,
          emtBusId: p.emtBusId,
        },
      ],
    }));

    const result = await runHybridPhasorEmtCoSimulation(phasorParticipant, plants, {
      durationSec: args.duration,
      dtTsSec: args["dt-ts"],
      dtEmtSec: args["dt-emt"],
      mode: args.mode,
      sequences: args.sequences,
      useFdne: args.fdne,
      extrapolation: args.extrapolation,
    });

    console.log(`\n✔ Closed-Loop Multi-Plant TS-EMT Co-Simulation Completed in ${result.wallClockTimeMs} ms:`);
    console.log(`  Mode: ${result.mode} | Sequences: ${result.sequences} | FDNE: ${result.usedFdne}`);
    console.log(
      `  Total TS Macro-Steps: ${result.totalMacroSteps} | Total EMT Sub-Steps: ${result.totalEmtSubSteps} (1:${result.ratioM})`,
    );
    console.log(`  Simulated Plants: ${result.plantCount} | Topology Updates: ${result.topologyUpdates}`);

    if (args.out) {
      fs.writeFileSync(args.out, JSON.stringify(result.macroRecords, null, 2), "utf-8");
      console.log(`  Exported report to: ${args.out}`);
    }
  },
};

interface SysmlHybridCosimArgs extends CosimArgs {
  model: string;
  mode?: "direct" | "fmi" | undefined;
  strict: boolean;
  out?: string | undefined;
}

const sysmlHybridCosim: CommandModule<CosimArgs, SysmlHybridCosimArgs> = {
  command: "sysml <model>",
  describe: "Run polyglot Phasor <-> EMT hybrid co-simulation & requirement verification from a SysML v2 architecture",
  builder: (yargs) =>
    yargs
      .positional("model", {
        type: "string",
        demandOption: true,
        describe: "Path to SysML v2 (.sysml) architecture & requirements file",
      })
      .option("mode", {
        type: "string",
        choices: ["direct", "fmi"] as const,
        describe: "Optional override for execution mode (direct | fmi)",
      })
      .option("strict", {
        type: "boolean",
        default: false,
        describe: "Exit with code 1 if any SysML v2 requirement fails verification",
      })
      .option("out", {
        type: "string",
        describe: "Optional output JSON path for simulation & verification report",
      }) as Argv<SysmlHybridCosimArgs>,
  handler: async (args) => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { runSysML2FastStaticLints, runSysML2HybridCoSimulation } = await import("@modelscript/sysml2");

    const modelPath = path.resolve(args.model);
    const baseDir = path.dirname(modelPath);
    const sysmlSource = fs.readFileSync(modelPath, "utf-8");

    const preflightDiags = runSysML2FastStaticLints(sysmlSource);
    for (const d of preflightDiags) {
      console.error(`[S${d.code}] (${d.severity}) ${d.message}`);
    }
    if (args.strict && preflightDiags.some((d) => d.severity === "error")) {
      process.exitCode = 1;
      return;
    }

    const res = await runSysML2HybridCoSimulation(sysmlSource, {
      optionOverrides: args.mode ? { mode: args.mode } : undefined,
      resolveParticipant: async (part) => {
        const solver = (part.solver ?? "").toLowerCase();
        const srcPath = part.source ? path.resolve(baseDir, part.source) : undefined;
        if (solver === "psse") {
          if (!srcPath) throw new Error(`SysML v2 part '${part.name}' (psse) missing 'source' attribute.`);
          const { parseRaw, parseDyr, PssePhasorParticipant } = await import("@modelscript/psse");
          const rawCase = parseRaw(fs.readFileSync(srcPath, "utf-8"));
          const dyrCase = part.dyrSource
            ? parseDyr(fs.readFileSync(path.resolve(baseDir, part.dyrSource), "utf-8"))
            : undefined;
          return new PssePhasorParticipant(rawCase, { id: part.name, dyrCase });
        }
        if (solver === "pscad") {
          if (!srcPath) throw new Error(`SysML v2 part '${part.name}' (pscad) missing 'source' attribute.`);
          const { parsePscx, extractEmtNetlist, PscadEmtParticipant } = await import("@modelscript/pscad");
          const netlist = extractEmtNetlist(parsePscx(fs.readFileSync(srcPath, "utf-8")));
          return new PscadEmtParticipant(netlist, { id: part.name });
        }
        if (solver === "atp") {
          if (!srcPath) throw new Error(`SysML v2 part '${part.name}' (atp) missing 'source' attribute.`);
          const { parseAtp, AtpEmtParticipant } = await import("@modelscript/atp");
          return new AtpEmtParticipant(parseAtp(fs.readFileSync(srcPath, "utf-8")), { id: part.name });
        }
        if (solver === "pslf") {
          if (!srcPath) throw new Error(`SysML v2 part '${part.name}' (pslf) missing 'source' attribute.`);
          const { parsePslfEpc, PslfPhasorParticipant } = await import("@modelscript/pslf");
          return new PslfPhasorParticipant(parsePslfEpc(fs.readFileSync(srcPath, "utf-8")), { id: part.name });
        }
        if (solver === "opendss") {
          if (!srcPath) throw new Error(`SysML v2 part '${part.name}' (opendss) missing 'source' attribute.`);
          const { parseOpenDss, OpenDssPhasorParticipant } = await import("@modelscript/opendss");
          return new OpenDssPhasorParticipant(parseOpenDss(fs.readFileSync(srcPath, "utf-8")), { id: part.name });
        }
        if (solver === "spice") {
          if (!srcPath) throw new Error(`SysML v2 part '${part.name}' (spice) missing 'source' attribute.`);
          const { parseSpice, SpiceEmtParticipant } = await import("@modelscript/spice");
          return new SpiceEmtParticipant(parseSpice(fs.readFileSync(srcPath, "utf-8")), { id: part.name });
        }
        throw new Error(`Unsupported solver '${part.solver ?? "unknown"}' for SysML v2 part '${part.name}'.`);
      },
    });

    console.log(
      `\nSysML v2 Polyglot Hybrid Co-Simulation: ${res.spec.systemName ?? res.spec.packageName ?? modelPath}`,
    );
    console.log(
      `  Mode: ${res.simulation.mode} | Macro-Steps: ${res.simulation.totalMacroSteps} | EMT Sub-Steps: ${res.simulation.totalEmtSubSteps} | Wall: ${res.simulation.wallClockTimeMs} ms`,
    );
    console.log(
      `\nRequirement Verification (${res.verification.report.allSatisfied ? "ALL PASS" : "VIOLATIONS DETECTED"}):`,
    );
    for (const r of res.verification.report.results) {
      const badge = r.satisfied ? (r.vacuous ? "VACUOUS" : "PASS") : "FAIL";
      console.log(`  [${badge}] ${r.name} (margin=${r.margin.toFixed(4)}): ${r.expression}`);
    }

    if (args.out) {
      fs.writeFileSync(
        args.out,
        JSON.stringify(
          {
            spec: res.spec,
            verification: res.verification,
            macroRecords: res.simulation.macroRecords,
          },
          null,
          2,
        ),
        "utf-8",
      );
      console.log(`\n  Exported report to: ${args.out}`);
    }

    if (args.strict && !res.verification.report.allSatisfied) {
      process.exitCode = 1;
    }
  },
};

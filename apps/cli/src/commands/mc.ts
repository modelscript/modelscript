// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileToWasm, generateFmu, generateFmuWasmSource } from "@modelscript/exchange/fmu";
import { Context } from "@modelscript/modelica/context";
import { createWasmParser } from "@modelscript/modelica/parser";
import { type Distribution, type RandomVariable, runMonteCarloArena, runWasmSimulation } from "@modelscript/simulate";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { NodeFileSystem } from "../util/filesystem.js";

const require = createRequire(import.meta.url);
const modelicaWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");

interface McArgs {
  name: string;
  paths: string[];
  runs: number;
  threads: number;
  params: string;
  seed?: number | undefined;
  lhs: boolean;
  format: "csv" | "json";
  output?: string | undefined;
  engine: string;
}

export const MC: CommandModule<{}, McArgs> = {
  command: "mc <name> <paths..>",
  describe: "Run Monte Carlo simulation",
  builder: ((yargs: import("yargs").Argv) => {
    return yargs
      .positional("name", {
        demandOption: true,
        description: "name of class to simulate",
        type: "string",
      })
      .positional("paths", {
        array: true,
        demandOption: true,
        description: "paths of libraries and modules to load",
        type: "string",
      })
      .option("runs", {
        description: "Number of Monte Carlo runs",
        type: "number",
        default: 1000,
      })
      .option("threads", {
        description: "Number of parallel threads",
        type: "number",
        default: 1,
      })
      .option("params", {
        description: "Random variables in format name:dist:arg1:arg2 (comma-separated)",
        type: "string",
        demandOption: true,
      })
      .option("seed", {
        description: "PRNG seed",
        type: "number",
      })
      .option("lhs", {
        description: "Use Latin Hypercube Sampling",
        type: "boolean",
        default: false,
      })
      .option("format", {
        description: "Output format",
        choices: ["csv", "json"],
        default: "json",
      })
      .option("output", {
        description: "Output file path (defaults to stdout if not provided)",
        type: "string",
      })
      .option("engine", {
        description: "simulation backend: wasm or js",
        type: "string",
        choices: ["wasm", "js"],
        default: "wasm",
      });
  }) as CommandModule<{}, McArgs>["builder"],
  handler: async (args) => {
    const { parser } = await createWasmParser(modelicaWasmPath);
    Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
    const context = Context.createBatch(new NodeFileSystem());

    for (const p of args.paths) await context.addLibrary(p);
    const arena = context.flattenArena(args.name);
    if (!arena) {
      throw new CliError(`'${args.name}' not found or had flattening errors.`, {
        exitCode: 1,
        code: "FLATTEN_FAILED",
      });
    }

    const exp = arena.experiment;
    const startTime = exp.startTime ?? 0;
    const stopTime = exp.stopTime ?? 10;
    const stepSize = exp.interval ?? (stopTime - startTime) / 100;

    // Parse params: e.g. e:gaussian:0.8:0.05
    const randomVars: RandomVariable[] = [];
    for (const part of args.params.split(",")) {
      const pieces = part.trim().split(":");
      if (pieces.length < 2) continue;
      const name = pieces[0] ?? "";
      const distStr = pieces[1] ?? "";
      let dist: Distribution | undefined;

      switch (distStr) {
        case "gaussian":
          dist = { type: "gaussian", mean: parseFloat(pieces[2] ?? "0"), stddev: parseFloat(pieces[3] ?? "1") };
          break;
        case "uniform":
          dist = { type: "uniform", lo: parseFloat(pieces[2] ?? "0"), hi: parseFloat(pieces[3] ?? "1") };
          break;
        case "lognormal":
          dist = { type: "lognormal", mu: parseFloat(pieces[2] ?? "0"), sigma: parseFloat(pieces[3] ?? "1") };
          break;
        case "beta":
          dist = { type: "beta", alpha: parseFloat(pieces[2] ?? "2"), beta: parseFloat(pieces[3] ?? "2") };
          break;
        case "triangular":
          dist = {
            type: "triangular",
            lo: parseFloat(pieces[2] ?? "0"),
            mode: parseFloat(pieces[3] ?? "0.5"),
            hi: parseFloat(pieces[4] ?? "1"),
          };
          break;
        default:
          throw new Error(`Unsupported distribution: ${distStr}`);
      }

      if (dist) {
        randomVars.push({ name, distribution: dist });
      }
    }

    const mcOpts: Parameters<typeof runMonteCarloArena>[2] = {
      numSamples: args.runs,
      latinHypercube: args.lhs,
      storeTrajectories: false, // Too much memory for CLI
      concurrency: args.threads,
      simulateOptions: {
        startTime,
        stopTime,
        step: stepSize,
        solver: "rk4",
      },
    };
    if (args.seed !== undefined) {
      mcOpts.seed = args.seed;
    }

    console.error(
      `Running Monte Carlo with ${args.runs} runs using ${args.engine} engine (${args.threads} threads)...`,
    );

    let mcResult;

    if (args.engine === "js") {
      const { runMonteCarloArenaAsync } = await import("@modelscript/simulate");
      mcResult = await runMonteCarloArenaAsync(arena, randomVars, mcOpts);
    } else {
      // WASM execution path
      const { latinHypercubeSample, sampleDistribution, Xoshiro256pp, normalQuantile } =
        await import("@modelscript/simulate");

      const modelIdentifier = args.name.replace(/\./g, "_");
      const stateVars = new Set<string>();
      // To get state variables we need to prepare the simulator once
      const { ArenaSimulator } = await import("@modelscript/simulate");
      const simulator = new ArenaSimulator(arena);
      simulator.prepare();
      for (const varIdx of simulator.stateVars) {
        stateVars.add(arena.getVarName(varIdx));
      }

      const fmuResult = generateFmu(arena, { modelIdentifier, generationTool: "ModelScript CLI" }, stateVars);
      const wasmSource = generateFmuWasmSource(arena, fmuResult, { modelIdentifier });
      console.error("Compiling WASM...");
      const compileResult = await compileToWasm(wasmSource.wasmC, modelIdentifier, wasmSource.exportedFunctions);

      if (!compileResult.success || !compileResult.wasm || !compileResult.jsGlue) {
        throw new CliError(`WASM compilation failed: ${compileResult.message}`, {
          exitCode: 1,
          code: "WASM_BUILD_FAILED",
        });
      }

      const scalarVars = fmuResult.scalarVariables.map((sv) => ({
        name: sv.name,
        valueReference: sv.valueReference,
        causality: sv.causality,
      }));

      // Generate Samples
      const rng = new Xoshiro256pp(args.seed ?? Date.now());
      let allSamples: Map<string, number>[] = [];
      if (args.lhs) {
        allSamples = latinHypercubeSample(randomVars, args.runs, rng);
      } else {
        for (let i = 0; i < args.runs; i++) {
          const sample = new Map<string, number>();
          for (const rv of randomVars) {
            sample.set(rv.name, sampleDistribution(rv.distribution, rng));
          }
          allSamples.push(sample);
        }
      }

      const allResults: { t: number[]; states: string[]; y: number[][] }[] = [];
      const batchSize = Math.max(1, args.threads || 1);
      for (let batchStart = 0; batchStart < allSamples.length; batchStart += batchSize) {
        const batch = allSamples.slice(batchStart, batchStart + batchSize);
        const batchOutcomes = await Promise.all(
          batch.map(async (sample) => {
            if (!sample) return null;
            const paramMap = new Map<number, number>();
            for (const [k, v] of sample) {
              const sv = scalarVars.find((s) => s.name === k);
              if (sv) {
                paramMap.set(sv.valueReference, v);
              }
            }
            try {
              const wasmResult = await runWasmSimulation(compileResult.wasm!, compileResult.jsGlue!, scalarVars, {
                startTime,
                stopTime,
                stepSize,
                parameters: paramMap,
              });
              if (!wasmResult.error) {
                const times = wasmResult.times;
                const names = wasmResult.variableNames;
                const y = times.map((_t: number, i: number) =>
                  names.map((_n: string, j: number) => wasmResult.trajectories[j]?.[i] ?? 0),
                );
                return { t: times, states: names, y };
              }
            } catch {
              return null;
            }
            return null;
          }),
        );
        for (const outcome of batchOutcomes) {
          if (outcome) allResults.push(outcome);
        }
      }

      const { aggregateResults } = await import("@modelscript/simulate");
      mcResult = aggregateResults(allResults, normalQuantile((1 + 0.95) / 2), false);
    }

    console.error(`Finished ${mcResult.numSamples} valid runs.`);

    // Output stats
    let outputStr = "";
    if (args.format === "json") {
      const outStats: Record<string, unknown> = {};
      for (const [v, stat] of mcResult.statistics) {
        outStats[v] = {
          mean: stat.mean,
          stddev: stat.stddev,
          variance: stat.variance,
          ciLo: stat.ciLo,
          ciHi: stat.ciHi,
        };
      }
      outputStr = JSON.stringify(
        {
          convergence: mcResult.convergence,
          statistics: outStats,
        },
        null,
        2,
      );
    } else {
      // csv format
      const vars = Array.from(mcResult.statistics.keys());
      if (vars.length > 0) {
        const header = ["time", ...vars.flatMap((v) => [`${v}_mean`, `${v}_stddev`])].join(",");
        outputStr += header + "\n";

        const nT = mcResult.statistics.get(vars[0] ?? "")?.mean.length ?? 0;
        for (let i = 0; i < nT; i++) {
          const row = [startTime + i * stepSize];
          for (const v of vars) {
            const stat = mcResult.statistics.get(v);
            if (stat) {
              row.push(stat.mean[i] ?? 0);
              row.push(stat.stddev[i] ?? 0);
            } else {
              row.push(0);
              row.push(0);
            }
          }
          outputStr += row.join(",") + "\n";
        }
      }
    }

    if (args.output) {
      await fs.writeFile(args.output, outputStr);
      console.error(`Results saved to ${args.output}`);
    } else {
      process.stdout.write(outputStr + "\n");
    }
  },
};

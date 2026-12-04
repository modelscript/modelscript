// SPDX-License-Identifier: AGPL-3.0-or-later

import { Context } from "@modelscript/modelica/context";
import { createWasmParser } from "@modelscript/modelica/parser";
import { ModelicaOptimizer } from "@modelscript/simulate/optimizer";
import { createRequire } from "node:module";
import type { Argv, CommandModule } from "yargs";
import { NodeFileSystem } from "../util/filesystem.js";

const require = createRequire(import.meta.url);
const modelicaWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");

/** CLI arguments for the `msx optimize` dynamic optimal control command. */
interface OptimizeArgs {
  /** Fully-qualified name of the Modelica class to optimize. */
  name: string;
  /** File or library paths to load into the compilation context. */
  paths: string[];
  /** Lagrange cost integrand expression (e.g., `"u^2"`). */
  objective: string;
  /** Comma-separated control input variable names. */
  controls: string;
  "control-bounds"?: string | undefined;
  /** Comma-separated box constraints on control variables (`var:min:max`). */
  controlBounds?: string | undefined;
  "start-time"?: number | undefined;
  /** Horizon start time in seconds. */
  startTime?: number | undefined;
  "stop-time"?: number | undefined;
  /** Horizon stop time in seconds. */
  stopTime?: number | undefined;
  "num-intervals"?: number | undefined;
  /** Number of direct collocation intervals (default: `50`). */
  numIntervals?: number | undefined;
  /** NLP convergence tolerance (default: `1e-6`). */
  tolerance?: number | undefined;
  "max-iterations"?: number | undefined;
  /** Maximum number of SQP/NLP iterations (default: `200`). */
  maxIterations?: number | undefined;
  /** Output serialization format (`"csv"` or `"json"`). */
  format: string;
}

/**
 * `msx optimize <name> <paths..>` CLI command module for solving direct-collocation optimal
 * control problems on Modelica models via `ModelicaOptimizer`.
 */
export const Optimize: CommandModule<{}, OptimizeArgs> = {
  command: "optimize <name> <paths..>",
  describe: "Solve an optimal control problem for a Modelica model",

  builder: ((yargs: Argv) => {
    return yargs
      .positional("name", {
        demandOption: true,
        description: "name of class to optimize",
        type: "string",
      })
      .positional("paths", {
        array: true,
        demandOption: true,
        description: "paths of libraries and modules to load",
        type: "string",
      })
      .option("objective", {
        demandOption: true,
        description: 'cost integrand expression (e.g. "u^2")',
        type: "string",
      })
      .option("controls", {
        demandOption: true,
        description: "control variable names (comma-separated)",
        type: "string",
      })
      .option("control-bounds", {
        description: "control bounds as var:min:max (comma-separated)",
        type: "string",
      })
      .option("start-time", {
        description: "override start time",
        type: "number",
      })
      .option("stop-time", {
        description: "override stop time",
        type: "number",
      })
      .option("num-intervals", {
        description: "number of collocation intervals",
        type: "number",
        default: 50,
      })
      .option("tolerance", {
        description: "NLP convergence tolerance",
        type: "number",
        default: 1e-6,
      })
      .option("max-iterations", {
        description: "maximum SQP iterations",
        type: "number",
        default: 200,
      })
      .option("format", {
        description: "output format",
        choices: ["csv", "json"],
        default: "csv",
      });
  }) as CommandModule<{}, OptimizeArgs>["builder"],
  handler: async (args) => {
    const { parser } = await createWasmParser(modelicaWasmPath);
    Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
    const context = Context.createBatch(new NodeFileSystem());

    for (const p of args.paths) await context.addLibrary(p);
    const arena = context.flattenArena(args.name);
    if (!arena) {
      console.error(`'${args.name}' not found or had flattening errors.`);
      return;
    }

    // Parse control names
    const controlNames = args.controls.split(",").map((s) => s.trim());

    // Parse control bounds
    const controlBounds = new Map<string, { min: number; max: number }>();
    if (args.controlBounds) {
      for (const part of args.controlBounds.split(",")) {
        const pieces = part.trim().split(":");
        if (pieces.length === 3 && pieces[0] && pieces[1] && pieces[2]) {
          controlBounds.set(pieces[0].trim(), {
            min: parseFloat(pieces[1]),
            max: parseFloat(pieces[2]),
          });
        }
      }
    }
    // Default bounds for controls without explicit bounds
    for (const name of controlNames) {
      if (!controlBounds.has(name)) {
        controlBounds.set(name, { min: -1e6, max: 1e6 });
      }
    }

    // Resolve experiment parameters
    const exp = arena.experiment;
    const startTime = args.startTime ?? exp.startTime ?? 0;
    const stopTime = args.stopTime ?? exp.stopTime ?? 10;
    const numIntervals = args.numIntervals ?? 50;

    // Run optimization
    const optimizer = new ModelicaOptimizer(arena, {
      objective: args.objective,
      controls: controlNames,
      controlBounds,
      startTime,
      stopTime,
      numIntervals,
      ...(args.tolerance !== undefined && { tolerance: args.tolerance }),
      ...(args.maxIterations !== undefined && { maxIterations: args.maxIterations }),
    });
    const result = optimizer.solve();

    // Print status
    console.error(result.messages);
    if (!result.success) {
      console.error("Optimization did not converge.");
    }

    // Output results
    if (args.format === "json") {
      const rows = result.t.map((t: number, i: number) => {
        const row: Record<string, number> = { time: t };
        for (const [name, vals] of result.states) row[name] = vals[i] ?? 0;
        for (const [name, vals] of result.controls) row[name] = vals[i] ?? 0;
        return row;
      });
      process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
    } else {
      // CSV format
      const stateNames = Array.from(result.states.keys());
      const controlVarNames = Array.from(result.controls.keys());
      const header = ["time", ...stateNames, ...controlVarNames].join(",");
      process.stdout.write(header + "\n");
      for (let i = 0; i < result.t.length; i++) {
        const values = [
          result.t[i],
          ...stateNames.map((name) => result.states.get(name)?.[i] ?? 0),
          ...controlVarNames.map((name) => result.controls.get(name)?.[i] ?? 0),
        ];
        process.stdout.write(values.join(",") + "\n");
      }
    }
  },
};

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: C Subcommand.
 *
 * Provides headless CLI operations for C source files and headers (.c, .h):
 * - `msx c inspect <file>`
 * - `msx c lint <file>`
 * - `msx c to-modelica <header.h> -o <out.mo>`
 * - `msx c to-dae <file.c>`
 * - `msx c simulate <file.c>`
 */

import {
  bindCHeaderToModelica,
  compileCStep,
  lintC,
  lowerCToDae,
  scrapeCHeader,
  simulateCRoutine,
} from "@modelscript/c";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { hasErrorDiagnostics, writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

export const CCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "c <action> [files...]",
  describe: "Inspect, lint, simulate, and bridge C99/ANSI C files and headers (.c, .h)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (inspect, summary, lint, to-modelica, to-dae, step, simulate)",
        type: "string",
        choices: ["inspect", "summary", "lint", "to-modelica", "to-dae", "step", "simulate"],
        demandOption: true,
      })
      .positional("files", {
        description: "C source or header file(s) (.c, .h) to process",
        type: "string",
        array: true,
      })
      .option("out", {
        alias: ["o", "output"],
        description: "Output file path (e.g. for Modelica export or simulation JSON)",
        type: "string",
      })
      .option("include", {
        description: "Header include directive name for Modelica external annotation",
        type: "string",
      })
      .option("start", {
        description: "Simulation start time (s)",
        type: "number",
        default: 0,
      })
      .option("stop", {
        description: "Simulation stop time (s)",
        type: "number",
        default: 1.0,
      })
      .option("dt", {
        description: "Simulation time step (s)",
        type: "number",
        default: 0.01,
      })
      .option("backend", {
        description: "Simulation execution backend (auto, wasm, ts)",
        choices: ["auto", "wasm", "ts"] as const,
        default: "auto",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[]) ?? [];
    const out = argv["out"] as string | undefined;
    const includeDirective = argv["include"] as string | undefined;
    const startTime = typeof argv["start"] === "number" ? argv["start"] : 0;
    const stopTime = typeof argv["stop"] === "number" ? argv["stop"] : 1.0;
    const dt = typeof argv["dt"] === "number" ? argv["dt"] : 0.01;
    const backend: "auto" | "wasm" | "ts" =
      argv["backend"] === "wasm" || argv["backend"] === "ts" ? argv["backend"] : "auto";

    if (files.length === 0) {
      console.error("[c] Error: No input C files (.c, .h) specified.");
      process.exitCode = 1;
      return;
    }

    for (const filePath of files) {
      const resolvedPath = path.resolve(process.cwd(), filePath);
      if (!fs.existsSync(resolvedPath)) {
        console.error(`[c] Error: File not found: ${resolvedPath}`);
        process.exitCode = 1;
        continue;
      }

      const content = fs.readFileSync(resolvedPath, "utf-8");
      const baseName = path.basename(resolvedPath);

      switch (action) {
        case "inspect":
        case "summary": {
          const scraped = scrapeCHeader(content);
          console.log(`=== C File Inspection: ${baseName} ===`);
          console.log(`Functions: ${scraped.functions.length}`);
          for (const fn of scraped.functions) {
            console.log(`  - ${fn.rawSignature}`);
          }
          console.log(`Structs: ${scraped.structs.length}`);
          for (const st of scraped.structs) {
            console.log(`  - struct ${st.name} (${st.fields.length} fields)`);
          }
          console.log(`Typedefs: ${scraped.typedefs.size}`);
          break;
        }

        case "lint": {
          const diags = lintC(content);
          console.log(`[c] Linting ${baseName}: ${diags.length} diagnostic(s) found.`);
          for (const d of diags) {
            const loc = d.line ? `:${d.line}` : "";
            console.log(`  [M${d.code}/${d.rule}] ${d.severity.toUpperCase()}${loc}: ${d.message}`);
          }
          if (hasErrorDiagnostics(diags)) {
            process.exitCode = 1;
          }
          break;
        }

        case "to-modelica": {
          const inc = includeDirective ?? (baseName.endsWith(".h") ? baseName : `${path.basename(baseName, ".c")}.h`);
          const moCode = bindCHeaderToModelica(content, inc);
          writeOrPreviewTextOutput(moCode, out, {
            writtenMessage: (resolvedOut) => `[c] Exported Modelica external C bindings to ${resolvedOut}`,
          });
          break;
        }

        case "to-dae": {
          const { DAEBuilder } = await import("@modelscript/runtime");
          const dae = new DAEBuilder();
          const lines = content.split(/\r?\n/);
          const res = lowerCToDae(dae, lines, path.basename(baseName, path.extname(baseName)));
          console.log(
            `[c] Lowered to DAE Arena: ${res.equationCount} equations, ${res.stateVarIndices.length} state variables.`,
          );
          if (out) {
            writeOrPreviewTextOutput(
              JSON.stringify({ equations: res.equationCount, states: res.stateVarIndices }, null, 2),
              out,
              {
                writtenMessage: (resolvedOut) => `[c] Saved DAE metadata to ${resolvedOut}`,
              },
            );
          }
          break;
        }

        case "step": {
          const compiled = compileCStep(content);
          console.log(`[c] Compiled procedural step closure for ${baseName}`);
          console.log(`  Real states: ${compiled.numRealStates}, Int states: ${compiled.numIntStates}`);
          console.log(`  Referenced ports: ${compiled.referencedPorts.join(", ") || "none"}`);
          console.log(`  Assigned ports: ${compiled.assignedPorts.join(", ") || "none"}`);
          break;
        }

        case "simulate": {
          const res = await simulateCRoutine(content, { startTime, stopTime, dt, backend });
          console.log(
            `[c] Simulated '${res.routineName}' (${res.t.length} steps, t=[${startTime}, ${stopTime}], dt=${dt})`,
          );
          console.log(`  Tracked signals: ${res.states.join(", ") || "none"}`);
          const lastRow = res.y[res.y.length - 1] ?? [];
          for (let i = 0; i < res.states.length; i++) {
            console.log(`  ${res.states[i]} = ${lastRow[i] ?? 0}`);
          }
          if (res.stdout && res.stdout.length > 0) {
            console.log("  Stdout:");
            for (const line of res.stdout) {
              process.stdout.write(`    ${line.endsWith("\n") ? line : `${line}\n`}`);
            }
          }
          if (res.stderr && res.stderr.length > 0) {
            console.error("  Stderr:");
            for (const line of res.stderr) {
              process.stderr.write(`    ${line.endsWith("\n") ? line : `${line}\n`}`);
            }
          }
          if (res.assertions && res.assertions.length > 0) {
            console.error("  Assertion failures:");
            for (const msg of res.assertions) {
              console.error(`    ${msg}`);
            }
            process.exitCode = 1;
          }
          if (out) {
            writeOrPreviewTextOutput(JSON.stringify(res, null, 2), out, {
              writtenMessage: (resolvedOut) => `[c] Saved simulation results to ${resolvedOut}`,
            });
          }
          break;
        }
      }
    }
  },
};

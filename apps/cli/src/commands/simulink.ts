// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  lintSimulinkModel,
  lowerSimulinkToDae,
  parseMdl,
  parseSlx,
  simulinkToModelica,
  synchronizeModelicaToSimulink,
  type SimulinkModel,
} from "@modelscript/simulink";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { formatLintSeverity, writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

function loadSimulinkModel(filePath: string): SimulinkModel {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".slx") {
    const buffer = fs.readFileSync(filePath);
    return parseSlx(buffer);
  }
  const content = fs.readFileSync(filePath, "utf-8");
  return parseMdl(content);
}

export const SimulinkCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "simulink <action> [files...]",
  describe: "Inspect, lint, lower to DAE, and project Simulink-compatible control models (.slx, .mdl)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: lint | inspect | to-modelica | to-dae | sync",
        choices: ["lint", "inspect", "to-modelica", "to-dae", "sync"],
      })
      .positional("files", {
        type: "string",
        array: true,
        describe: "Input Simulink model files (.slx, .mdl)",
      })
      .option("from-modelica", {
        type: "string",
        describe: "Path to modified Modelica file for bidirectional synchronization",
      })
      .option("strategy", {
        type: "string",
        choices: ["target-wins", "source-wins", "physics-simplex"],
        default: "target-wins",
        describe: "Conflict reconciliation strategy",
      })
      .option("out", {
        alias: ["o", "output"],
        type: "string",
        describe: "Output file path for generated code or export",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[]) ?? [];

    if (files.length === 0) {
      throw new CliError("Error: No input files provided.", {
        exitCode: 1,
        code: "NO_INPUT_FILES",
      });
    }

    for (const file of files) {
      const fullPath = path.resolve(process.cwd(), file);
      if (!fs.existsSync(fullPath)) {
        throw new CliError(`Error: File not found: ${file}`, {
          exitCode: 1,
          code: "FILE_NOT_FOUND",
        });
      }

      switch (action) {
        case "lint": {
          const model = loadSimulinkModel(fullPath);
          const diagnostics = lintSimulinkModel(model);
          if (diagnostics.length === 0) {
            console.log(`[Simulink Linter] ${file}: Clean. 0 diagnostics.`);
          } else {
            console.log(`[Simulink Linter] ${file}: ${diagnostics.length} diagnostic(s) found:`);
            for (const d of diagnostics) {
              const loc = `${d.range.startLine}:${d.range.startColumn}`;
              console.log(`  [${loc}] [${d.code}] ${formatLintSeverity(d.severity, "plain")}: ${d.message}`);
            }
          }
          break;
        }

        case "inspect": {
          const model = loadSimulinkModel(fullPath);
          console.log(`[Simulink Model] '${model.name}' (${model.version ?? "R2024b"}):`);
          console.log(`  Solver: ${model.solver ?? "ode45"}`);
          console.log(`  Start Time: ${model.startTime ?? 0}s, Stop Time: ${model.stopTime ?? 10}s`);
          console.log(`  Blocks: ${model.rootSystem.blocks.size}`);
          console.log(`  Lines: ${model.rootSystem.lines.length}`);
          for (const block of model.rootSystem.blocks.values()) {
            console.log(`    - [${block.type}] '${block.name}'`);
          }
          break;
        }

        case "to-modelica": {
          const model = loadSimulinkModel(fullPath);
          const mo = simulinkToModelica(model);
          const out = argv["out"] as string | undefined;
          writeOrPreviewTextOutput(mo, out, {
            writtenMessage: (_resolvedPath, rawOut) => `[Simulink -> Modelica] Written to ${rawOut}`,
          });
          break;
        }

        case "to-dae": {
          const model = loadSimulinkModel(fullPath);
          const dae = lowerSimulinkToDae(model);
          console.log(`[Simulink -> DAE] Model: '${model.name}' lowered to linear WebAssembly memory arena:`);
          console.log(`  Variables: ${dae.varCount}`);
          console.log(`  Equations: ${dae.eqCount}`);
          break;
        }

        case "sync": {
          const fromMo = argv["from-modelica"] as string | undefined;
          if (!fromMo) {
            throw new CliError("Error: --from-modelica=<file.mo> is required for sync action.", {
              exitCode: 1,
              code: "MISSING_OPTION",
            });
          }
          const moPath = path.resolve(process.cwd(), fromMo);
          if (!fs.existsSync(moPath)) {
            throw new CliError(`Error: Modelica file not found: ${fromMo}`, {
              exitCode: 1,
              code: "FILE_NOT_FOUND",
            });
          }
          const moText = fs.readFileSync(moPath, "utf-8");
          const originalText = fs.readFileSync(fullPath, "utf-8");
          const strategy = argv["strategy"] as
            NonNullable<Parameters<typeof synchronizeModelicaToSimulink>[2]>["strategy"] | undefined;
          const result = synchronizeModelicaToSimulink(originalText, moText, { strategy });

          console.log(`[Simulink Sync] Reconciled ${result.changes.length} change(s) from '${fromMo}' into '${file}':`);
          for (const c of result.changes) {
            const prop = c.property ? `.${c.property}` : "";
            console.log(`  - [${c.target}] ${c.elementId}${prop}: ${c.sourceOldVal ?? ""} -> ${c.reconciledVal}`);
          }

          const out = argv["out"] as string | undefined;
          if (out) {
            writeOrPreviewTextOutput(result.updatedText, out, {
              writtenMessage: (_resolvedPath, rawOut) => `[Simulink Sync] Saved synchronized model to ${rawOut}`,
            });
          } else {
            fs.writeFileSync(fullPath, result.updatedText, "utf-8");
            console.log(`[Simulink Sync] Updated in-place: ${file}`);
          }
          break;
        }
      }
    }
  },
};

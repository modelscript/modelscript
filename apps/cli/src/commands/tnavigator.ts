// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: tNavigator Subcommand.
 */

import {
  lintTNavigator,
  lowerTNavigatorToDae,
  parseTNavigator,
  runTNavigatorUncertaintyEnsemble,
  tnavigatorToModelica,
} from "@modelscript/tnavigator";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const TNavigatorCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "tnavigator <action> [files...]",
  describe: "Inspect, lint, run UQ/HM ensembles, and lower RFD tNavigator decks (.tnav, .data, .dat)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (inspect, lint, solve, to-dae, to-modelica)",
        type: "string",
        choices: ["inspect", "summary", "lint", "solve", "to-dae", "to-modelica"],
        demandOption: true,
      })
      .positional("files", {
        description: "tNavigator deck file(s) (.tnav, .data, .dat) to process",
        type: "string",
        array: true,
      })
      .option("out", {
        alias: ["o", "output"],
        description: "Output file path (e.g. for Modelica export)",
        type: "string",
      })
      .option("days", {
        alias: "d",
        description: "Simulation duration in days (default: 365.0)",
        type: "number",
      })
      .option("samples", {
        alias: "s",
        description: "Number of LHS UQ ensemble samples (default: 10)",
        type: "number",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[]) ?? [];
    const out = argv["out"] as string | undefined;
    const days = argv["days"] as number | undefined;
    const samples = argv["samples"] as number | undefined;

    const inputs = resolveCliInputFiles(files, {
      emptyErrorMessage: "[tnavigator] No tNavigator deck file(s) specified.",
      notFoundErrorMessage: (absPath) => `[tnavigator] File not found: ${absPath}`,
    });

    for (const { rawFile: file, absPath, baseName, content } of inputs) {
      const deck = parseTNavigator(content, path.basename(absPath));

      switch (action) {
        case "inspect":
        case "summary": {
          const dims = deck.eclipse.dimensions;
          console.log(`\n=== tNavigator Deck Summary: ${path.basename(file)} ===`);
          console.log(`Title:              ${deck.eclipse.title}`);
          console.log(`Dimensions:         ${dims.nx} x ${dims.ny} x ${dims.nz}`);
          console.log(`Wells:              ${deck.eclipse.wells.size}`);
          console.log(`Uncertainty Params: ${deck.uncertaintyParams.length}`);
          console.log(`HM Objectives:      ${deck.hmObjectives.length}`);
          console.log(`Arithmetic Exprs:   ${deck.arithmeticBlocks.length}`);
          break;
        }
        case "lint": {
          const diagnostics = lintTNavigator(deck);
          if (diagnostics.length === 0) {
            console.log(`[tnavigator] ✓ ${path.basename(file)} passed all pre-flight checks (0 diagnostics).`);
          } else {
            console.log(`[tnavigator] Found ${diagnostics.length} diagnostic(s) in ${path.basename(file)}:`);
            for (const d of diagnostics) {
              console.log(`  [M${d.code}] ${formatLintSeverity(d.severity, "plain")} (${d.rule}): ${d.message}`);
            }
          }
          break;
        }
        case "solve": {
          const res = runTNavigatorUncertaintyEnsemble(deck, {
            days: days ?? 365.0,
            samples: samples ?? 10,
            seed: 42,
          });
          console.log(`\n=== tNavigator UQ / HM Ensemble Results: ${path.basename(file)} ===`);
          console.log(`Samples:             ${res.samples}`);
          console.log(
            `P10 / P50 / P90 Oil: ${res.p10Oil.toFixed(1)} / ${res.p50Oil.toFixed(1)} / ${res.p90Oil.toFixed(1)}`,
          );
          console.log(`Best HM RMSE:        ${res.bestHmRmse.toFixed(4)} (sample #${res.bestSampleIndex})`);
          break;
        }
        case "to-dae": {
          const dae = lowerTNavigatorToDae(deck);
          console.log(`\n=== Lowered DAE Summary: ${path.basename(file)} ===`);
          console.log(`Variables:           ${dae.variables().length}`);
          console.log(`Equations:           ${dae.equations().length}`);
          break;
        }
        case "to-modelica": {
          const modelName = baseName.replace(/[^a-zA-Z0-9_]/g, "_");
          const moCode = tnavigatorToModelica(deck, modelName);
          writeOrPreviewTextOutput(moCode, out, {
            writtenMessage: (resolvedPath) => `[tnavigator] Modelica model written to: ${resolvedPath}`,
          });
          break;
        }
        default:
          throw new CliError(`[tnavigator] Unknown action: ${action}`, {
            exitCode: 1,
            code: "UNKNOWN_ACTION",
          });
      }
    }
  },
};

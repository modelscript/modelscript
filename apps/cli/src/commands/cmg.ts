// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: CMG Subcommand (IMEX / GEM / STARS).
 */

import { cmgToModelica, lintCmg, lowerCmgToDae, parseCmg, solveCmgReservoir } from "@modelscript/cmg";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const CmgCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "cmg <action> [files...]",
  describe: "Inspect, lint, solve, and lower CMG IMEX/GEM/STARS decks (.dat, .cmg, .inc)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (inspect, lint, solve, to-dae, to-modelica)",
        type: "string",
        choices: ["inspect", "summary", "lint", "solve", "to-dae", "to-modelica"],
        demandOption: true,
      })
      .positional("files", {
        description: "CMG deck file(s) (.dat, .cmg, .inc) to process",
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
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[]) ?? [];
    const out = argv["out"] as string | undefined;
    const days = argv["days"] as number | undefined;

    const inputs = resolveCliInputFiles(files, {
      emptyErrorMessage: "[cmg] No CMG deck file(s) specified.",
      notFoundErrorMessage: (absPath) => `[cmg] File not found: ${absPath}`,
    });

    for (const { rawFile: file, absPath, baseName, content } of inputs) {
      const deck = parseCmg(content, path.basename(absPath));

      switch (action) {
        case "inspect":
        case "summary": {
          const g = deck.grid;
          console.log(`\n=== CMG (${deck.mode}) Deck Summary: ${path.basename(file)} ===`);
          console.log(`Title:          ${deck.title}`);
          console.log(`Units:          ${deck.units}`);
          console.log(`Dimensions:     ${g.ni} x ${g.nj} x ${g.nk}`);
          console.log(`Dual Porosity:  ${g.dualPorosity ? "Yes" : "No"}`);
          console.log(`Components:     ${deck.components.length}`);
          console.log(`Reactions:      ${deck.reactions.length}`);
          console.log(`Wells:          ${deck.wells.size}`);
          break;
        }
        case "lint": {
          const diagnostics = lintCmg(deck);
          if (diagnostics.length === 0) {
            console.log(`[cmg] ✓ ${path.basename(file)} (${deck.mode}) passed all pre-flight checks (0 diagnostics).`);
          } else {
            console.log(`[cmg] Found ${diagnostics.length} diagnostic(s) in ${path.basename(file)}:`);
            for (const d of diagnostics) {
              console.log(`  [M${d.code}] ${formatLintSeverity(d.severity, "plain")} (${d.rule}): ${d.message}`);
            }
          }
          break;
        }
        case "solve": {
          const res = solveCmgReservoir(deck, { totalDays: days ?? 365.0 });
          console.log(`\n=== CMG (${res.mode}) Simulation Results: ${path.basename(file)} ===`);
          console.log(`STOIIP:              ${res.stoiip.toFixed(1)}`);
          console.log(`Initial Pressure:    ${res.initialPressure.toFixed(1)}`);
          console.log(`Final Pressure:      ${res.finalPressure.toFixed(1)}`);
          console.log(`Final Temperature:   ${res.finalTemperature.toFixed(2)}`);
          console.log(`Recovery Factor:     ${(res.recoveryFactor * 100).toFixed(2)}%`);
          break;
        }
        case "to-dae": {
          const dae = lowerCmgToDae(deck);
          console.log(`\n=== Lowered DAE Summary: ${path.basename(file)} ===`);
          console.log(`Variables:           ${dae.variables().length}`);
          console.log(`Equations:           ${dae.equations().length}`);
          break;
        }
        case "to-modelica": {
          const modelName = baseName.replace(/[^a-zA-Z0-9_]/g, "_");
          const moCode = cmgToModelica(deck, modelName);
          writeOrPreviewTextOutput(moCode, out, {
            writtenMessage: (resolvedPath) => `[cmg] Modelica model written to: ${resolvedPath}`,
          });
          break;
        }
        default:
          throw new CliError(`[cmg] Unknown action: ${action}`, {
            exitCode: 1,
            code: "UNKNOWN_ACTION",
          });
      }
    }
  },
};

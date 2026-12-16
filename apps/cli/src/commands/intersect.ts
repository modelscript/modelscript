// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: INTERSECT Subcommand.
 */

import {
  intersectToModelica,
  lintIntersect,
  lowerIntersectToDae,
  parseIntersect,
  solveIntersectReservoir,
} from "@modelscript/intersect";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const IntersectCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "intersect <action> [files...]",
  describe: "Inspect, lint, solve, and lower SLB INTERSECT reservoir + IxPy decks (.ixf, .ixpy, .data)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (inspect, lint, solve, to-dae, to-modelica)",
        type: "string",
        choices: ["inspect", "summary", "lint", "solve", "to-dae", "to-modelica"],
        demandOption: true,
      })
      .positional("files", {
        description: "INTERSECT deck file(s) (.ixf, .ixpy, .data) to process",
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
      emptyErrorMessage: "[intersect] No INTERSECT deck file(s) specified.",
      notFoundErrorMessage: (absPath) => `[intersect] File not found: ${absPath}`,
    });

    for (const { rawFile: file, absPath, baseName, content } of inputs) {
      const deck = parseIntersect(content, path.basename(absPath));

      switch (action) {
        case "inspect":
        case "summary": {
          const dims = deck.eclipse.dimensions;
          console.log(`\n=== INTERSECT Deck Summary: ${path.basename(file)} ===`);
          console.log(`Format:         ${deck.format.toUpperCase()}`);
          console.log(`Title:          ${deck.eclipse.title}`);
          console.log(`Dimensions:     ${dims.nx} x ${dims.ny} x ${dims.nz}`);
          console.log(`Wells:          ${deck.eclipse.wells.size}`);
          console.log(`IXF Blocks:     ${deck.ixfBlocks.length}`);
          console.log(`IxPy Scripts:   ${deck.ixpyScripts.length}`);
          break;
        }
        case "lint": {
          const diagnostics = lintIntersect(deck);
          if (diagnostics.length === 0) {
            console.log(`[intersect] ✓ ${path.basename(file)} passed all pre-flight checks (0 diagnostics).`);
          } else {
            console.log(`[intersect] Found ${diagnostics.length} diagnostic(s) in ${path.basename(file)}:`);
            for (const d of diagnostics) {
              console.log(`  [M${d.code}] ${formatLintSeverity(d.severity, "plain")} (${d.rule}): ${d.message}`);
            }
          }
          break;
        }
        case "solve": {
          const res = solveIntersectReservoir(deck, { totalDays: days ?? 365.0 });
          console.log(`\n=== INTERSECT Reservoir Depletion Results: ${path.basename(file)} ===`);
          console.log(`STOIIP:              ${res.stoiip.toFixed(1)}`);
          console.log(`Initial Pressure:    ${res.initialPressure.toFixed(1)}`);
          console.log(`Final Pressure:      ${res.finalPressure.toFixed(1)}`);
          console.log(`Recovery Factor:     ${(res.recoveryFactor * 100).toFixed(2)}%`);
          console.log(`FM Constraints Hit:  ${res.activeConstraintsTriggered.length}`);
          break;
        }
        case "to-dae": {
          const dae = lowerIntersectToDae(deck);
          console.log(`\n=== Lowered DAE Summary: ${path.basename(file)} ===`);
          console.log(`Variables:           ${dae.variables().length}`);
          console.log(`Equations:           ${dae.equations().length}`);
          break;
        }
        case "to-modelica": {
          const modelName = baseName.replace(/[^a-zA-Z0-9_]/g, "_");
          const moCode = intersectToModelica(deck, modelName);
          writeOrPreviewTextOutput(moCode, out, {
            writtenMessage: (resolvedPath) => `[intersect] Modelica model written to: ${resolvedPath}`,
          });
          break;
        }
        default:
          throw new CliError(`[intersect] Unknown action: ${action}`, {
            exitCode: 1,
            code: "UNKNOWN_ACTION",
          });
      }
    }
  },
};

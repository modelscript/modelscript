// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: Halliburton Nexus Subcommand.
 */

import { lintNexus, lowerNexusToDae, nexusToModelica, parseNexus, solveCoupledNexus } from "@modelscript/nexus";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const NexusCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "nexus <action> [files...]",
  describe: "Inspect, lint, solve coupled surface-subsurface models, and lower Nexus decks (.fcs, .nx, .dat)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (inspect, lint, solve, to-dae, to-modelica)",
        type: "string",
        choices: ["inspect", "summary", "lint", "solve", "to-dae", "to-modelica"],
        demandOption: true,
      })
      .positional("files", {
        description: "Nexus deck file(s) (.fcs, .nx, .dat) to process",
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
      emptyErrorMessage: "[nexus] No Nexus deck file(s) specified.",
      notFoundErrorMessage: (absPath) => `[nexus] File not found: ${absPath}`,
    });

    for (const { rawFile: file, absPath, baseName, content } of inputs) {
      const deck = parseNexus(content, path.basename(absPath));

      switch (action) {
        case "inspect":
        case "summary": {
          const g = deck.grid;
          console.log(`\n=== Halliburton Nexus Deck Summary: ${path.basename(file)} ===`);
          console.log(`Title:          ${deck.title}`);
          console.log(`Units:          ${deck.units}`);
          console.log(`Dimensions:     ${g.nx} x ${g.ny} x ${g.nz}`);
          console.log(`Wells:          ${deck.wells.size}`);
          console.log(`Surface Nodes:  ${deck.network.nodes.size}`);
          console.log(`Connections:    ${deck.network.connections.length}`);
          break;
        }
        case "lint": {
          const diagnostics = lintNexus(deck);
          if (diagnostics.length === 0) {
            console.log(`[nexus] ✓ ${path.basename(file)} passed all pre-flight checks (0 diagnostics).`);
          } else {
            console.log(`[nexus] Found ${diagnostics.length} diagnostic(s) in ${path.basename(file)}:`);
            for (const d of diagnostics) {
              console.log(`  [M${d.code}] ${formatLintSeverity(d.severity, "plain")} (${d.rule}): ${d.message}`);
            }
          }
          break;
        }
        case "solve": {
          const res = solveCoupledNexus(deck, { totalDays: days ?? 365.0 });
          console.log(`\n=== Nexus Coupled Reservoir-Network Results: ${path.basename(file)} ===`);
          console.log(`STOIIP:              ${res.stoiip.toFixed(1)}`);
          console.log(`Initial Pressure:    ${res.initialPressure.toFixed(1)}`);
          console.log(`Final Pressure:      ${res.finalPressure.toFixed(1)}`);
          console.log(`Recovery Factor:     ${(res.recoveryFactor * 100).toFixed(2)}%`);
          break;
        }
        case "to-dae": {
          const dae = lowerNexusToDae(deck);
          console.log(`\n=== Lowered DAE Summary: ${path.basename(file)} ===`);
          console.log(`Variables:           ${dae.variables().length}`);
          console.log(`Equations:           ${dae.equations().length}`);
          break;
        }
        case "to-modelica": {
          const modelName = baseName.replace(/[^a-zA-Z0-9_]/g, "_");
          const moCode = nexusToModelica(deck, modelName);
          writeOrPreviewTextOutput(moCode, out, {
            writtenMessage: (resolvedPath) => `[nexus] Modelica model written to: ${resolvedPath}`,
          });
          break;
        }
        default:
          throw new CliError(`[nexus] Unknown action: ${action}`, {
            exitCode: 1,
            code: "UNKNOWN_ACTION",
          });
      }
    }
  },
};

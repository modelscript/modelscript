// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: USGS MODFLOW Subcommand.
 *
 * Provides headless CLI operations for USGS MODFLOW 6 groundwater models (.dis/.dis6/.npf/.wel):
 * - `msx modflow inspect <file>`
 * - `msx modflow lint <file>`
 * - `msx modflow balance <file>`
 * - `msx modflow to-dae <file>`
 */

import { lintModflow, lowerModflowToDae, parseModflow, solveAquiferBalance } from "@modelscript/modflow";
import { printArenaDAE } from "@modelscript/runtime";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  hasErrorDiagnostics,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const ModflowCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "modflow <action> [files...]",
  describe:
    "Inspect, lint, solve 3D Darcy groundwater balances, and lower USGS MODFLOW 6 aquifer packages (.dis, .dis6, .npf, .wel, .riv)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (inspect, summary, lint, balance, heads, solve, to-dae)",
        type: "string",
        choices: ["inspect", "summary", "lint", "balance", "heads", "solve", "to-dae"],
        demandOption: true,
      })
      .positional("files", {
        description: "MODFLOW input file(s) (.dis, .dis6, .npf, .wel) to process",
        type: "string",
        array: true,
      })
      .option("out", {
        alias: ["o", "output"],
        description: "Output file path (e.g. for DAE dump)",
        type: "string",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[] | undefined) ?? [];
    const out = argv["out"] as string | undefined;

    const inputs = resolveCliInputFiles(files, {
      emptyErrorMessage: "[modflow] No MODFLOW groundwater model file(s) specified.",
      notFoundErrorMessage: (absPath) => `[modflow] File not found: ${absPath}`,
    });

    for (const { rawFile: file, content: text } of inputs) {
      const model = parseModflow(text);

      switch (action) {
        case "lint": {
          console.log(`[modflow] Linting ${path.basename(file)}...`);
          const diags = lintModflow(model);
          if (diags.length === 0) {
            console.log("  ✔ No discretization, conductivity, or boundary condition diagnostics found.");
          } else {
            for (const d of diags) {
              console.log(`  ${formatLintSeverity(d.severity, "icon")} [M${d.code}] Line ${d.line ?? 1}: ${d.message}`);
            }
            if (hasErrorDiagnostics(diags)) {
              process.exitCode = 1;
            }
          }
          break;
        }

        case "inspect":
        case "summary": {
          console.log(`=== USGS MODFLOW 6 Groundwater Model: ${model.name || path.basename(file)} ===`);
          console.log(
            `  Grid Discretization: ${model.dis.nlay} layers x ${model.dis.nrow} rows x ${model.dis.ncol} cols`,
          );
          console.log(`  Cell Dimensions:     delr=${model.dis.delr[0] ?? 100} m, delc=${model.dis.delc[0] ?? 100} m`);
          console.log(`  Top Elevation:       ${model.dis.top} m`);
          console.log(`  Conductivity (NPF):  K=${model.npf.k} m/d (k33=${model.npf.k33 ?? model.npf.k} m/d)`);
          console.log(`  Pumping Wells (WEL): ${model.wells.length}`);
          for (const w of model.wells) {
            console.log(`    - Cell (${w.cell.layer}, ${w.cell.row}, ${w.cell.col}): Q=${w.q} m³/d`);
          }
          console.log(`  River Reaches (RIV): ${model.rivers.length}`);
          console.log(`  Constant Heads (CHD):${model.chds.length}`);
          break;
        }

        case "balance":
        case "heads":
        case "solve": {
          const balance = solveAquiferBalance(model);
          console.log(`=== USGS MODFLOW 6 Aquifer Water Budget & Drawdown ===`);
          console.log(`  Total Pumping Rate:     ${balance.totalPumpingRate.toFixed(1)} m³/d`);
          console.log(`  Total Injection Rate:   ${balance.totalInjectionRate.toFixed(1)} m³/d`);
          console.log(`  River Infiltration/Gain:${balance.totalRiverLeakage.toFixed(1)} m³/d`);
          console.log(`  Constant-Head Flux:     ${balance.totalChdExchange.toFixed(1)} m³/d`);
          console.log(`  Mean Water Table Elev:  ${balance.meanAquiferHead.toFixed(2)} m`);
          console.log(`  Max Water Drawdown:     ${balance.maxDrawdown.toFixed(2)} m`);
          break;
        }

        case "to-dae": {
          const arena = lowerModflowToDae(model);
          console.log(`[modflow] Lowered groundwater model to DAE arena:`);
          console.log(`  Variables: ${arena.getVarCount()}`);
          console.log(`  Equations: ${arena.getEqCount()}`);
          if (out) {
            writeOrPreviewTextOutput(printArenaDAE(arena), out, {
              writtenMessage: (_resolvedPath, rawOut) => `[modflow] Saved DAE representation to ${rawOut}`,
            });
          }
          break;
        }

        default:
          throw new CliError(`[modflow] Unknown action: ${action}`, {
            exitCode: 1,
            code: "UNKNOWN_ACTION",
          });
      }
    }
  },
};

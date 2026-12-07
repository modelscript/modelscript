// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: ASPEN OneLiner Subcommand (`msx oneliner <action> [files...]`).
 *
 * Provides headless CLI operations for ASPEN OneLiner / CAPE short-circuit cases:
 * - `msx oneliner lint <files...>`: Pre-flight bus, branch, and relay coordination checks (OLX1001-OLX4001)
 * - `msx oneliner summary <files...>`: Power grid summary (buses, lines, mutuals, generators, and relays)
 * - `msx oneliner solve-fault <files...>`: Symmetrical components 3-phase and SLG short-circuit calculation
 * - `msx oneliner to-dxt <files...>`: Export DXT text format
 * - `msx oneliner to-dae <files...>`: Lower into zero-GC WebAssembly DAE linear memory arena
 */

import {
  calculateBusFaultCurrents,
  lintOneLinerCase,
  lowerOneLinerToDae,
  parseOneLiner,
  writeOneLinerDxt,
} from "@modelscript/oneliner";
import { printArenaDAE } from "@modelscript/runtime";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const OnelinerCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "oneliner <action> [files...]",
  describe: "Inspect, lint, solve short-circuit faults, and convert ASPEN OneLiner / CAPE cases (.olx, .dxt)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (lint, summary, solve-fault, to-dxt, to-dae)",
        type: "string",
        choices: ["lint", "summary", "solve-fault", "to-dxt", "to-dae"],
        demandOption: true,
      })
      .positional("files", {
        description: "OneLiner file(s) (.olx, .dxt, .json)",
        type: "string",
        array: true,
      })
      .option("bus", {
        alias: "b",
        type: "string",
        describe: "Bus ID or number to fault",
      })
      .option("out", {
        alias: "o",
        type: "string",
        describe: "Output destination path",
      });
  },
  handler: async (argv) => {
    const action = String(argv["action"] ?? "summary");
    const rawFiles = (argv["files"] as string[]) ?? [];

    const outArg = argv["out"] ? String(argv["out"]) : undefined;

    const inputs = resolveCliInputFiles(rawFiles, {
      emptyErrorMessage: "Error: At least one OneLiner file (.olx, .dxt) is required.",
    });

    for (const { rawFile, absPath: filePath, baseName, content } of inputs) {
      const oneCase = parseOneLiner(content);

      if (action === "lint") {
        const diagnostics = lintOneLinerCase(oneCase);
        if (diagnostics.length === 0) {
          console.log(`[PASS] ${rawFile}: No ASPEN OneLiner lint violations found.`);
        } else {
          console.log(`\nDiagnostics for ${rawFile}:`);
          for (const d of diagnostics) {
            console.log(`  ${formatLintSeverity(d.severity, "bracket")} [${d.code}] ${d.message}`);
          }
        }
        continue;
      }

      if (action === "summary") {
        console.log(`\n================================================================================`);
        console.log(`                 ASPEN ONELINER CASE SUMMARY: ${baseName}`);
        console.log(`================================================================================`);
        console.log(` Case Title:           ${oneCase.title}`);
        console.log(` Base MVA:             ${oneCase.baseMva} MVA`);
        console.log(` Nominal Frequency:    ${oneCase.frequencyHz} Hz`);
        console.log(` Buses:                ${oneCase.busses.length}`);
        console.log(` Branches / Lines:     ${oneCase.branches.length}`);
        console.log(` Mutual Couplings:     ${oneCase.mutuals.length}`);
        console.log(` Generators:           ${oneCase.generators.length}`);
        console.log(` Protective Relays:    ${oneCase.overcurrentRelays.length + oneCase.distanceRelays.length}`);
        console.log(`================================================================================\n`);
        continue;
      }

      if (action === "solve-fault") {
        if (oneCase.busses.length === 0) {
          throw new CliError("Error: No buses present in OneLiner case.", {
            exitCode: 1,
            code: "NO_BUSES",
          });
        }
        const busTarget = argv["bus"] ? String(argv["bus"]) : oneCase.busses[0]!.id;
        const faultRes = calculateBusFaultCurrents(oneCase, busTarget);

        console.log(`\nShort Circuit Calculation at Bus '${faultRes.busId}':`);
        console.log(`  Nominal Voltage:     ${faultRes.vNominalVolts.toFixed(1)} V`);
        console.log(`  3-Phase Fault:       ${faultRes.i3PhaseA.toFixed(2)} A`);
        console.log(`  SLG Fault Current:   ${faultRes.iSlgA.toFixed(2)} A`);
        console.log(`  Thevenin Z1 Mag:     ${faultRes.z1Thevenin.mag.toFixed(4)} Ω`);
        console.log(`  Thevenin Z0 Mag:     ${faultRes.z0Thevenin.mag.toFixed(4)} Ω`);
        console.log(`  Residual Error:      ${faultRes.residualMax.toExponential(3)}\n`);
        continue;
      }

      if (action === "to-dxt") {
        const dxtText = writeOneLinerDxt(oneCase);
        const outTarget = outArg ?? path.join(path.dirname(filePath), `${baseName}.dxt`);
        writeOrPreviewTextOutput(dxtText, outTarget, {
          writtenMessage: (outPath) => `Successfully exported OneLiner DXT text to:\n  ${outPath}`,
        });
        continue;
      }

      if (action === "to-dae") {
        const arena = lowerOneLinerToDae(oneCase);
        const printed = printArenaDAE(arena);
        writeOrPreviewTextOutput(printed, outArg, {
          writtenMessage: (outPath) => `Successfully lowered OneLiner case to DAE arena:\n  ${outPath}`,
          previewMaxChars: 500,
          previewSuffix: "\n... (truncated)",
        });
        continue;
      }
    }
  },
};

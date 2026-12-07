// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: Touchstone Subcommand.
 *
 * Provides headless CLI operations for Touchstone N-port scattering/admittance networks (.s1p ... .sNp, .ts):
 * - `msx touchstone inspect <file>`
 * - `msx touchstone lint <file>`
 * - `msx touchstone passivity <file>`
 * - `msx touchstone to-dae <file>`
 * - `msx touchstone to-modelica <file>`
 * - `msx touchstone fit <file>`
 */

import {
  fitStateSpaceModel,
  lintTouchstone,
  lowerTouchstoneToDae,
  parseTouchstone,
  touchstoneToModelica,
  verifyPassivity,
} from "@modelscript/touchstone";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const TouchstoneCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "touchstone <action> [files...]",
  describe: "Inspect, lint, verify passivity, and lower Touchstone N-Port models (.s1p ... .sNp, .ts)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (inspect, lint, passivity, to-dae, to-modelica, fit, vector-fit)",
        type: "string",
        choices: ["inspect", "summary", "lint", "passivity", "to-dae", "to-modelica", "fit", "vector-fit"],
        demandOption: true,
      })
      .positional("files", {
        description: "Touchstone file(s) (.s1p ... .sNp, .ts) to process",
        type: "string",
        array: true,
      })
      .option("out", {
        alias: ["o", "output"],
        description: "Output file path (e.g. for Modelica export)",
        type: "string",
      })
      .option("order", {
        description: "Rational macromodel order for vector fitting",
        type: "number",
        default: 2,
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[]) ?? [];
    const out = argv["out"] as string | undefined;
    const order = (argv["order"] as number) ?? 2;

    const inputs = resolveCliInputFiles(files, {
      emptyErrorMessage: "[touchstone] No Touchstone file(s) specified.",
      notFoundErrorMessage: (absPath) => `[touchstone] File not found: ${absPath}`,
    });

    for (const { rawFile: file, absPath, content } of inputs) {
      const deck = parseTouchstone(content, path.basename(absPath));

      switch (action) {
        case "inspect":
        case "summary": {
          console.log(`\n=== Touchstone Network Summary: ${path.basename(file)} ===`);
          console.log(`Specification: Touchstone v${deck.version}`);
          console.log(`Port Count:    ${deck.numPorts}`);
          console.log(`Parameter:     ${deck.options.parameterType} (Scattering)`);
          console.log(`Format:        ${deck.options.format}`);
          console.log(`Ref Impedance: ${deck.options.referenceResistance} Ω`);
          console.log(`Frequencies:   ${deck.points.length} points (${deck.options.frequencyUnit})`);
          if (deck.points.length > 0) {
            const pFirst = deck.points[0]!;
            const pLast = deck.points[deck.points.length - 1]!;
            console.log(`Frequency Range: ${pFirst.frequency} to ${pLast.frequency} ${deck.options.frequencyUnit}`);
          }
          break;
        }

        case "lint": {
          const diags = lintTouchstone(deck);
          console.log(`\n=== Touchstone Lint Results: ${path.basename(file)} ===`);
          if (diags.length === 0) {
            console.log("✓ No issues detected (0 diagnostics).");
          } else {
            for (const d of diags) {
              const prefix = formatLintSeverity(d.severity, "plain");
              console.log(`[${prefix}] [M${d.code}] Line ${d.range.startLine}: ${d.message}`);
            }
          }
          break;
        }

        case "passivity": {
          const report = verifyPassivity(deck);
          console.log(`\n=== Touchstone Passivity Report: ${path.basename(file)} ===`);
          console.log(`Passivity Status: ${report.isPassive ? "✓ PASSIVE" : "⚠ NON-PASSIVE"}`);
          console.log(`Max Spectral Norm ||S||_2: ${report.maxNorm.toFixed(4)}`);
          console.log(`Worst Frequency: ${(report.worstFrequencyHz / 1e9).toFixed(3)} GHz`);
          if (!report.isPassive) {
            console.log(`Passivity Violations Count: ${report.violations.length}`);
            for (const v of report.violations.slice(0, 5)) {
              console.log(
                `  Line ${v.line}: ${(v.frequencyHz / 1e9).toFixed(3)} GHz -> ||S|| = ${v.norm.toFixed(4)} > 1.0`,
              );
            }
            if (report.violations.length > 5) {
              console.log(`  ... and ${report.violations.length - 5} more points.`);
            }
          }
          break;
        }

        case "to-dae": {
          const dae = lowerTouchstoneToDae(deck, { macromodelOrder: order });
          console.log(`\n=== Touchstone DAE Lowering: ${path.basename(file)} ===`);
          console.log(`Model Name:      NPortMacromodel`);
          console.log(`Macromodel Order: ${order}`);
          console.log(`DAE Variables:   ${dae.variables().length}`);
          console.log(`DAE Equations:   ${dae.equations().length}`);
          break;
        }

        case "to-modelica": {
          const moCode = touchstoneToModelica(deck);
          writeOrPreviewTextOutput(moCode, out, {
            writtenMessage: (outPath) => `[touchstone] Exported Modelica model to ${outPath}`,
          });
          break;
        }

        case "fit": {
          const ss = fitStateSpaceModel(deck, order);
          console.log(`\n=== Vector Fitting State Space Model: ${path.basename(file)} ===`);
          console.log(`Order:      ${ss.order}`);
          console.log(`Ports:      ${ss.numPorts}`);
          console.log(`States (M): ${ss.A.length}`);
          console.log(`Stable Poles Count: ${ss.poles.length}`);
          for (let k = 0; k < ss.poles.length; k++) {
            const p = ss.poles[k]!;
            console.log(`  Pole ${k + 1}: ${p.re.toExponential(3)} + ${p.im.toExponential(3)}j rad/s`);
          }
          break;
        }

        case "vector-fit": {
          const { touchstoneToPassiveMacromodel } = await import("@modelscript/simulate");
          const freqs = deck.points.map((pt) => pt.frequency);
          const s11Re = deck.points.map((pt) => pt.matrix[0]?.[0]?.re ?? 0);
          const s11Im = deck.points.map((pt) => pt.matrix[0]?.[0]?.im ?? 0);
          const res = touchstoneToPassiveMacromodel(path.basename(file), freqs, s11Re, s11Im, order);
          console.log(
            JSON.stringify(
              {
                oracleCertifiedPassive: res.oracleCertifiedPassive,
                rmsError: res.fit.rmsError,
                maxMagnitude: res.fit.maxMagnitude,
                poles: Array.from(res.fit.poles),
                residues: Array.from(res.fit.residues),
              },
              null,
              2,
            ),
          );
          break;
        }

        default:
          throw new CliError(`[touchstone] Unknown action: ${action}`, {
            exitCode: 1,
            code: "UNKNOWN_ACTION",
          });
      }
    }
  },
};

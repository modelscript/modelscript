// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: DNP3 Subcommand (`msx dnp3 <action> [files...]`).
 *
 * Provides headless CLI operations for IEEE 1815 / DNP3 SCADA device profiles:
 * - `msx dnp3 lint <files...>`: Pre-flight point indices, addressing, and limit validation (DNP1001-DNP4001)
 * - `msx dnp3 summary <files...>`: Outstation telemetry point roster (BI, BO, AI, AO, Counters)
 * - `msx dnp3 process-telemetry <files...>`: Deadband event filtering and engineering unit transformation
 * - `msx dnp3 to-xml <files...>`: Export standard IEEE 1815 XML device profile
 * - `msx dnp3 to-dae <files...>`: Lower into zero-GC WebAssembly DAE linear memory arena
 */

import { lintDnp3Profile, lowerDnp3ToDae, parseDnp3, processTelemetryStream, writeDnp3Xml } from "@modelscript/dnp3";
import { printArenaDAE } from "@modelscript/runtime";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const Dnp3Command: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "dnp3 <action> [files...]",
  describe: "Inspect, lint, process telemetry, and convert IEEE 1815 / DNP3 device profiles (.dnp3, .xml, .json)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (lint, summary, process-telemetry, to-xml, to-dae)",
        type: "string",
        choices: ["lint", "summary", "process-telemetry", "to-xml", "to-dae"],
        demandOption: true,
      })
      .positional("files", {
        description: "DNP3 file(s) (.dnp3, .xml, .json)",
        type: "string",
        array: true,
      })
      .option("out", {
        alias: "o",
        type: "string",
        describe: "Output destination path",
      })
      .option("deadband", {
        type: "number",
        describe: "Deadband threshold for telemetry filtering",
      });
  },
  handler: async (argv) => {
    const action = String(argv["action"] ?? "summary");
    const rawFiles = (argv["files"] as string[] | undefined) ?? [];
    const outArg = argv["out"] ? String(argv["out"]) : undefined;

    const inputs = resolveCliInputFiles(rawFiles, {
      emptyErrorMessage: "Error: At least one DNP3 file (.dnp3, .xml, .json) is required.",
    });

    for (const { rawFile, absPath: filePath, baseName, content } of inputs) {
      const profile = parseDnp3(content);

      if (action === "lint") {
        const diagnostics = lintDnp3Profile(profile);
        if (diagnostics.length === 0) {
          console.log(`[PASS] ${rawFile}: No DNP3 profile violations found.`);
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
        console.log(`                 IEEE 1815 / DNP3 DEVICE PROFILE: ${baseName}`);
        console.log(`================================================================================`);
        console.log(` Device Name:          ${profile.deviceName}`);
        console.log(` Vendor:               ${profile.vendor}`);
        console.log(` Outstation Address:   ${profile.outstationAddress}`);
        console.log(` Master Address:       ${profile.masterAddress}`);
        console.log(` Binary Inputs:        ${profile.binaryInputs.length}`);
        console.log(` Binary Outputs:       ${profile.binaryOutputs.length}`);
        console.log(` Analog Inputs:        ${profile.analogInputs.length}`);
        console.log(` Analog Outputs:       ${profile.analogOutputs.length}`);
        console.log(` Counters:             ${profile.counters.length}`);
        console.log(`================================================================================\n`);
        continue;
      }

      if (action === "process-telemetry") {
        const firstAi = profile.analogInputs[0];
        if (!firstAi) {
          throw new CliError("Error: No analog inputs configured in DNP3 profile.", {
            exitCode: 1,
            code: "DNP3_NO_ANALOG_INPUTS",
          });
        }
        const ai = { ...firstAi };
        if (typeof argv["deadband"] === "number") {
          ai.deadband = argv["deadband"];
        }
        const testSamples = [100, 102, 105, 110, 112, 125, 130];
        const res = processTelemetryStream(testSamples, ai);
        console.log(`\nProcessed telemetry for ${ai.name} (Deadband: ${ai.deadband}):`);
        console.log(`  Total Raw Samples:   ${res.rawSampleCount}`);
        console.log(`  Reported Events:     ${res.reportedEventCount}`);
        console.log(`  Filtering Residual:  ${res.residualMax.toFixed(4)}`);
        console.log(`  Reconstruction RMSE: ${res.rmse.toFixed(4)}\n`);
        continue;
      }

      if (action === "to-xml") {
        const xmlText = writeDnp3Xml(profile);
        const outTarget = outArg ?? path.join(path.dirname(filePath), `${baseName}.xml`);
        writeOrPreviewTextOutput(xmlText, outTarget, {
          writtenMessage: (resolvedPath) => `Successfully exported IEEE 1815 XML profile to:\n  ${resolvedPath}`,
        });
        continue;
      }

      if (action === "to-dae") {
        const arena = lowerDnp3ToDae(profile);
        const printed = printArenaDAE(arena);
        writeOrPreviewTextOutput(printed, outArg, {
          writtenMessage: (resolvedPath) => `Successfully lowered DNP3 profile to DAE arena:\n  ${resolvedPath}`,
          previewMaxChars: 500,
          previewSuffix: "\n... (truncated)",
        });
        continue;
      }
    }
  },
};

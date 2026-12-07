// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: COMTRADE Subcommand (`msx comtrade <action> [files...]`).
 *
 * Provides headless CLI operations for IEEE C37.111 / IEC 60255-24 COMTRADE recordings:
 * - `msx comtrade lint <files...>`: Pre-flight format, channel count, and sample rate validation
 * - `msx comtrade summary <files...>`: Station metadata, channel roster, duration, and sampling rates
 * - `msx comtrade extract-phasor <files...>`: 1-cycle sliding DFT dynamic phasor extraction
 * - `msx comtrade to-dae <files...>`: Lower into zero-GC WebAssembly DAE linear memory arena
 * - `msx comtrade to-cff <files...>`: Package .cfg and .dat into single unified .cff container
 */

import {
  extractPhasorSeries,
  lintComtradeRecord,
  lowerComtradeToDae,
  parseComtradeCfg,
  parseComtradeDatAscii,
  writeComtradeCff,
  type ComtradeRecord,
} from "@modelscript/comtrade";
import { printArenaDAE } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const ComtradeCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "comtrade <action> [files...]",
  describe: "Inspect, lint, analyze, and convert COMTRADE fault recordings (.cfg, .dat, .cff)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (lint, summary, extract-phasor, ringdown, to-dae, to-cff)",
        type: "string",
        choices: ["lint", "summary", "extract-phasor", "ringdown", "to-dae", "to-cff"],
        demandOption: true,
      })
      .positional("files", {
        description: "COMTRADE file(s) (.cfg, .dat, .cff)",
        type: "string",
        array: true,
      })
      .option("channel", {
        alias: "c",
        type: "number",
        default: 0,
        describe: "Analog channel index for phasor extraction",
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

    const inputs = resolveCliInputFiles(rawFiles, {
      emptyErrorMessage: "Error: At least one COMTRADE file (.cfg or .cff) is required.",
    });

    for (const { rawFile, absPath: filePath, baseName, content } of inputs) {
      const datPath = filePath.replace(/\.cfg$/, ".dat");

      const cfg = parseComtradeCfg(content);
      const datContent = fs.existsSync(datPath) ? fs.readFileSync(datPath, "utf-8") : undefined;
      const record: ComtradeRecord = datContent
        ? parseComtradeDatAscii(datContent, cfg)
        : {
            config: cfg,
            cfg,
            analogData: [],
            digitalData: [],
            timestamps: [],
            timeSec: new Float64Array(0),
          };

      if (action === "lint") {
        const diagnostics = lintComtradeRecord(record);
        if (diagnostics.length === 0) {
          console.log(`[PASS] ${rawFile}: No COMTRADE lint violations found.`);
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
        console.log(`                 COMTRADE RECORDING SUMMARY: ${baseName}`);
        console.log(`================================================================================`);
        console.log(` Station Name:         ${cfg.stationName}`);
        console.log(` Recording Device:     ${cfg.recDevId ?? cfg.recordingDeviceId}`);
        console.log(` Standard Revision:    ${cfg.revYear ?? cfg.standardVersionYear}`);
        console.log(` Total Channels:       ${cfg.analogChannels.length + cfg.digitalChannels.length}`);
        console.log(` Analog Channels:      ${cfg.analogChannels.length}`);
        console.log(` Digital Channels:     ${cfg.digitalChannels.length}`);
        console.log(` Line Frequency:       ${cfg.nominalFrequency ?? cfg.lineFrequencyHz} Hz`);
        console.log(
          ` Sampling Rates:       ${cfg.samplingRates
            .map((s) => `${s.rateHz ?? s.rate ?? 0} Hz (${s.lastSampleNumber ?? 0} pts)`)
            .join(", ")}`,
        );
        console.log(`================================================================================\n`);
        continue;
      }

      if (action === "extract-phasor") {
        if (!datContent) {
          throw new CliError(`Error: Associated .dat file not found for phasor extraction: ${datPath}`, {
            exitCode: 1,
            code: "DAT_FILE_NOT_FOUND",
          });
        }
        const chIdx = Number(argv["channel"] ?? 0);
        const phasors = extractPhasorSeries(record, chIdx);
        console.log(`Extracted ${phasors.length} dynamic DFT phasor windows for channel ${chIdx}:`);
        for (let i = 0; i < Math.min(phasors.length, 10); i++) {
          const p = phasors[i]!;
          console.log(
            `  t=${p.timeSec.toFixed(4)}s: RMS=${p.magnitudeRms.toFixed(2)}, Phase=${p.phaseDeg.toFixed(1)}°`,
          );
        }
        if (phasors.length > 10) console.log(`  ... and ${phasors.length - 10} more samples.`);
        continue;
      }

      if (action === "ringdown") {
        if (!datContent) {
          throw new CliError(`Error: Associated .dat file not found for ringdown analysis: ${datPath}`, {
            exitCode: 1,
            code: "DAT_FILE_NOT_FOUND",
          });
        }
        const { comtradeWaveformDiagnostics } = await import("@modelscript/simulate");
        const chIdx = Number(argv["channel"] ?? 0);
        const samples = Array.isArray(record.analogData)
          ? (record.analogData[chIdx] ?? [])
          : (Array.from(record.analogData.values())[chIdx] ?? []);
        const fsHz = cfg.samplingRates[0]?.rateHz ?? cfg.samplingRates[0]?.rate ?? 1000;
        const diag = comtradeWaveformDiagnostics(samples, fsHz, { pronyOrder: 4 });
        console.log(JSON.stringify(diag, null, 2));
        continue;
      }

      if (action === "to-dae") {
        const arena = lowerComtradeToDae(record);
        const printed = printArenaDAE(arena);
        const outArg = argv["out"] ? String(argv["out"]) : undefined;
        writeOrPreviewTextOutput(printed, outArg, {
          writtenMessage: (resolvedPath) => `Successfully lowered COMTRADE recording to DAE arena:\n  ${resolvedPath}`,
          previewMaxChars: 500,
          previewSuffix: "\n... (truncated)",
        });
        continue;
      }

      if (action === "to-cff") {
        if (!datContent) {
          throw new CliError(`Error: .dat file required for CFF bundling: ${datPath}`, {
            exitCode: 1,
            code: "DAT_FILE_NOT_FOUND",
          });
        }
        const cffText = writeComtradeCff(record);
        const outPath = argv["out"] ? String(argv["out"]) : path.join(path.dirname(filePath), `${baseName}.cff`);
        writeOrPreviewTextOutput(cffText, outPath, {
          writtenMessage: (resolvedPath) => `Successfully bundled COMTRADE to CFF container:\n  ${resolvedPath}`,
        });
        continue;
      }
    }
  },
};

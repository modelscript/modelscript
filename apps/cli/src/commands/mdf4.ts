// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: MDF4 Subcommand (`msx mdf4 <action> [files...]`).
 */

import { parseDbc } from "@modelscript/can-dbc";
import { decodeCanBusFromMdf4, extractTrajectoryTrace, lintMdf4, lowerMdf4ToDae, parseMdf4 } from "@modelscript/mdf4";
import { printArenaDAE, StlMonitor, type StlFormula, type TrajectoryTrace } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { formatLintSeverity, hasErrorDiagnostics, writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

const MDF4_ACTIONS = ["inspect", "summary", "lint", "to-dae", "decode-can", "stl"] as const;

export const Mdf4Command: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "mdf4 <action> [files...]",
  describe: "Inspect, lint, decode CAN frames, verify STL properties, and lower ASAM MDF4 files (.mf4, .mdf)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: inspect | summary | lint | to-dae | decode-can | stl",
        choices: MDF4_ACTIONS,
        demandOption: true,
      })
      .positional("files", {
        type: "string",
        array: true,
        describe: "Input MDF4 file(s) (.mf4, .mdf)",
      })
      .option("dbc", {
        type: "string",
        describe: "CAN DBC file (.dbc) for `decode-can` or CAN-decoded `stl` checks",
      })
      .option("signal", {
        type: "string",
        describe: "Target signal name for `stl` verification",
      })
      .option("min", {
        type: "number",
        describe: "Minimum allowed signal threshold (Always >= min) for `stl`",
      })
      .option("max", {
        type: "number",
        describe: "Maximum allowed signal threshold (Always <= max) for `stl`",
      })
      .option("out", {
        alias: ["o", "output"],
        type: "string",
        describe: "Output destination file path",
      });
  },
  handler: async (argv) => {
    const action = String(argv["action"] ?? "summary");
    const rawFiles = (argv["files"] as string[]) ?? [];
    const outArg = argv["out"] ? String(argv["out"]) : undefined;

    if (rawFiles.length === 0) {
      throw new CliError("Error: At least one MDF4 file (.mf4, .mdf) is required.", {
        exitCode: 1,
        code: "INVALID_ARGUMENTS",
      });
    }

    for (const rawFile of rawFiles) {
      const absPath = path.resolve(process.cwd(), rawFile);
      if (!fs.existsSync(absPath)) {
        throw new CliError(`Error: File not found: ${absPath}`, {
          exitCode: 1,
          code: "FILE_NOT_FOUND",
        });
      }

      const buffer = new Uint8Array(fs.readFileSync(absPath));
      const baseName = path.basename(absPath, path.extname(absPath));
      const doc = parseMdf4(buffer);

      switch (action) {
        case "inspect": {
          console.log(`[MDF4] File: ${path.basename(absPath)} (${buffer.length} bytes)`);
          console.log(
            `  Version:     ${(doc.header.versionNumber / 100).toFixed(2)} (program: ${doc.header.idProg || "-"})`,
          );
          console.log(`  DataGroups:  ${doc.dataGroups.length}`);
          let dgIdx = 0;
          for (const dg of doc.dataGroups) {
            console.log(`  DG[${dgIdx++}] (recIdSize=${dg.recordIdSize}): ${dg.channelGroups.length} group(s)`);
            for (const cg of dg.channelGroups) {
              console.log(
                `    - Group '${cg.name ?? "(unnamed)"}': ${cg.cycleCount} samples, ${cg.dataBytes} bytes/rec, ${cg.channels.length} channel(s)`,
              );
              for (const ch of cg.channels) {
                console.log(
                  `        * ${ch.name} [${ch.channelType}] (${ch.dataType}, ${ch.bitCount}b, unit='${ch.unit}', conv=${ch.conversion.kind})`,
                );
              }
            }
          }
          break;
        }

        case "summary": {
          let cgCount = 0;
          let chCount = 0;
          let totalSamples = 0;
          for (const dg of doc.dataGroups) {
            cgCount += dg.channelGroups.length;
            for (const cg of dg.channelGroups) {
              chCount += cg.channels.length;
              totalSamples += cg.cycleCount;
            }
          }
          console.log(`MDF4 Summary: ${baseName}`);
          console.log(`  Format Version:  ${(doc.header.versionNumber / 100).toFixed(2)}`);
          console.log(`  Data Groups:     ${doc.dataGroups.length}`);
          console.log(`  Channel Groups:  ${cgCount}`);
          console.log(`  Channels:        ${chCount}`);
          console.log(`  Total Cycles:    ${totalSamples}`);
          console.log(`  Parse Errors:    ${doc.parseErrors.length}`);
          break;
        }

        case "lint": {
          const diagnostics = lintMdf4(doc);
          if (diagnostics.length === 0) {
            console.log(`[PASS] ${rawFile}: No MDF4 lint violations found.`);
          } else {
            console.log(`[MDF4 Linter] ${rawFile}: ${diagnostics.length} diagnostic(s) found:`);
            for (const d of diagnostics) {
              const loc = d.channelName ?? (d.groupIndex !== undefined ? `CG_${d.groupIndex}` : "file");
              console.log(`  [${loc}] ${formatLintSeverity(d.severity, "bracket")} [${d.code}] ${d.message}`);
            }
            if (hasErrorDiagnostics(diagnostics)) {
              process.exitCode = 1;
            }
          }
          break;
        }

        case "to-dae": {
          const dae = lowerMdf4ToDae(doc, { modelName: baseName });
          const printed = printArenaDAE(dae);
          writeOrPreviewTextOutput(printed, outArg, {
            writtenMessage: (resolvedPath) => `[MDF4 -> DAE] Written to ${resolvedPath}`,
          });
          break;
        }

        case "decode-can": {
          const dbcPath = argv["dbc"] ? String(argv["dbc"]) : undefined;
          if (!dbcPath) {
            throw new CliError("Error: `mdf4 decode-can` requires --dbc <file.dbc>.", {
              exitCode: 1,
              code: "INVALID_ARGUMENTS",
            });
          }
          const absDbc = path.resolve(process.cwd(), dbcPath);
          if (!fs.existsSync(absDbc)) {
            throw new CliError(`Error: DBC file not found: ${absDbc}`, {
              exitCode: 1,
              code: "FILE_NOT_FOUND",
            });
          }
          const dbcDoc = parseDbc(fs.readFileSync(absDbc, "utf-8"), path.basename(absDbc));
          const trace = decodeCanBusFromMdf4(doc, dbcDoc);
          const payload = {
            samples: trace.time.length,
            time: Array.from(trace.time),
            signals: Object.fromEntries(Object.entries(trace.signals).map(([k, v]) => [k, Array.from(v)])),
          };
          const jsonText = JSON.stringify(payload, null, 2);
          writeOrPreviewTextOutput(jsonText, outArg, {
            writtenMessage: (resolvedPath) => `[MDF4 CAN Decode] Written to ${resolvedPath}`,
            previewMaxChars: 2000,
            previewSuffix: "\n... (truncated)",
          });
          break;
        }

        case "stl": {
          const sigName = argv["signal"] ? String(argv["signal"]) : undefined;
          const minVal = typeof argv["min"] === "number" ? argv["min"] : undefined;
          const maxVal = typeof argv["max"] === "number" ? argv["max"] : undefined;
          if (!sigName || (minVal === undefined && maxVal === undefined)) {
            throw new CliError(
              "Error: `mdf4 stl` requires --signal <name> and at least one of --min <val> or --max <val>.",
              {
                exitCode: 1,
                code: "INVALID_ARGUMENTS",
              },
            );
          }

          let trace: TrajectoryTrace;
          const dbcPath = argv["dbc"] ? String(argv["dbc"]) : undefined;
          if (dbcPath) {
            const absDbc = path.resolve(process.cwd(), dbcPath);
            if (!fs.existsSync(absDbc)) {
              throw new CliError(`Error: DBC file not found: ${absDbc}`, {
                exitCode: 1,
                code: "FILE_NOT_FOUND",
              });
            }
            const dbcDoc = parseDbc(fs.readFileSync(absDbc, "utf-8"), path.basename(absDbc));
            trace = decodeCanBusFromMdf4(doc, dbcDoc);
          } else {
            trace = extractTrajectoryTrace(doc, [sigName]);
          }

          if (trace.time.length === 0 || !trace.signals[sigName]) {
            throw new CliError(`Error: Signal '${sigName}' not found or empty in ${rawFile}.`, {
              exitCode: 1,
              code: "SIGNAL_NOT_FOUND",
            });
          }

          let inner: StlFormula;
          if (minVal !== undefined && maxVal !== undefined) {
            inner = StlMonitor.and(
              StlMonitor.predicate(sigName, ">=", minVal),
              StlMonitor.predicate(sigName, "<=", maxVal),
            );
          } else if (minVal !== undefined) {
            inner = StlMonitor.predicate(sigName, ">=", minVal);
          } else {
            inner = StlMonitor.predicate(sigName, "<=", maxVal!);
          }

          const tStart = trace.time[0]!;
          const tEnd = trace.time[trace.time.length - 1]!;
          const formula = StlMonitor.always([0, Math.max(0, tEnd - tStart)], inner);
          const result = StlMonitor.evaluate(formula, trace);

          console.log(
            `[MDF4 STL] ${sigName}: ${result.isSatisfied ? "SATISFIED" : "VIOLATED"} (robustness=${result.robustness.toFixed(6)}, worst=${result.worstRobustness.toFixed(6)})`,
          );
          if (!result.isSatisfied) {
            process.exitCode = 1;
          }
          break;
        }
      }
    }
  },
};

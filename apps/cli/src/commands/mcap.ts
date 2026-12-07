// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: MCAP Subcommand (`msx mcap <action> [files...]`).
 */

import {
  extractScenarioFromMcap,
  extractTrajectoryTrace,
  lintMcap,
  lowerMcapToDae,
  parseMcap,
} from "@modelscript/mcap";
import { printArenaDAE, StlMonitor, type StlFormula } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { formatLintSeverity, hasErrorDiagnostics, writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

const MCAP_ACTIONS = ["inspect", "summary", "lint", "to-dae", "to-xosc", "stl"] as const;

export const McapCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "mcap <action> [files...]",
  describe: "Inspect, lint, verify STL properties, lower to DAE, and mine OpenSCENARIO from MCAP files (.mcap)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: inspect | summary | lint | to-dae | to-xosc | stl",
        choices: MCAP_ACTIONS,
        demandOption: true,
      })
      .positional("files", {
        type: "string",
        array: true,
        describe: "Input MCAP file(s) (.mcap)",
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
      .option("ego-topic", {
        type: "string",
        describe: "Override ego odometry/pose topic for `to-xosc`",
      })
      .option("start-time", {
        type: "number",
        describe: "Scenario extraction start time in seconds for `to-xosc`",
      })
      .option("end-time", {
        type: "number",
        describe: "Scenario extraction end time in seconds for `to-xosc`",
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
      throw new CliError("Error: At least one MCAP file (.mcap) is required.", {
        exitCode: 1,
        code: "NO_INPUT_FILES",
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
      const doc = parseMcap(buffer);

      switch (action) {
        case "inspect": {
          console.log(`[MCAP] File: ${path.basename(absPath)} (${buffer.length} bytes)`);
          console.log(`  Profile:     ${doc.header.profile || "-"} (library: ${doc.header.library || "-"})`);
          console.log(`  Schemas:     ${doc.schemas.size}`);
          for (const s of doc.schemas.values()) {
            console.log(`    - [${s.id}] ${s.name} (${s.encoding}, ${s.data.length} bytes)`);
          }
          console.log(`  Channels:    ${doc.channels.size}`);
          for (const ch of doc.channels.values()) {
            const schema = ch.schemaId !== 0 ? doc.schemas.get(ch.schemaId) : undefined;
            console.log(`    - [${ch.id}] ${ch.topic} (schema=${schema?.name ?? "none"}, enc=${ch.messageEncoding})`);
          }
          console.log(`  Chunks:      ${doc.chunks.length}`);
          console.log(`  Messages:    ${doc.messages.length}`);
          break;
        }

        case "summary": {
          console.log(`MCAP Summary: ${baseName}`);
          console.log(`  Profile:       ${doc.header.profile || "-"}`);
          console.log(`  Schemas:       ${doc.schemas.size}`);
          console.log(`  Channels:      ${doc.channels.size}`);
          console.log(`  Chunks:        ${doc.chunks.length}`);
          console.log(`  Messages:      ${doc.messages.length}`);
          console.log(`  Parse Errors:  ${doc.parseErrors.length}`);
          break;
        }

        case "lint": {
          const diagnostics = lintMcap(doc);
          if (diagnostics.length === 0) {
            console.log(`[PASS] ${rawFile}: No MCAP lint violations found.`);
          } else {
            console.log(`[MCAP Linter] ${rawFile}: ${diagnostics.length} diagnostic(s) found:`);
            for (const d of diagnostics) {
              const loc = d.topic ?? (d.channelId !== undefined ? `ch_${d.channelId}` : "file");
              console.log(`  [${loc}] ${formatLintSeverity(d.severity, "bracket")} [${d.code}] ${d.message}`);
            }
            if (hasErrorDiagnostics(diagnostics)) {
              process.exitCode = 1;
            }
          }
          break;
        }

        case "to-dae": {
          const dae = lowerMcapToDae(doc, { modelName: baseName });
          const printed = printArenaDAE(dae);
          writeOrPreviewTextOutput(printed, outArg, {
            writtenMessage: (resolvedPath) => `[MCAP -> DAE] Written to ${resolvedPath}`,
          });
          break;
        }

        case "to-xosc": {
          const egoTopic = argv["ego-topic"] ? String(argv["ego-topic"]) : undefined;
          const startTimeSec = typeof argv["start-time"] === "number" ? argv["start-time"] : undefined;
          const endTimeSec = typeof argv["end-time"] === "number" ? argv["end-time"] : undefined;
          const mined = extractScenarioFromMcap(doc, { egoTopic, startTimeSec, endTimeSec });
          writeOrPreviewTextOutput(mined.xosc, outArg, {
            writtenMessage: (resolvedPath) => `[MCAP -> OpenSCENARIO] Written to ${resolvedPath}`,
          });
          break;
        }

        case "stl": {
          const sigName = argv["signal"] ? String(argv["signal"]) : undefined;
          const minVal = typeof argv["min"] === "number" ? argv["min"] : undefined;
          const maxVal = typeof argv["max"] === "number" ? argv["max"] : undefined;
          if (!sigName || (minVal === undefined && maxVal === undefined)) {
            throw new CliError(
              "Error: `mcap stl` requires --signal <name> and at least one of --min <val> or --max <val>.",
              {
                exitCode: 1,
                code: "MISSING_OPTION",
              },
            );
          }

          const trace = extractTrajectoryTrace(doc);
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
            `[MCAP STL] ${sigName}: ${result.isSatisfied ? "SATISFIED" : "VIOLATED"} (robustness=${result.robustness.toFixed(6)}, worst=${result.worstRobustness.toFixed(6)})`,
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

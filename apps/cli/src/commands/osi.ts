// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: ASAM OSI Subcommand (`msx osi <action> [files...]`).
 */

import { lintOsi, lowerOsiToDae, osiTraceToOpenScenario, parseOsi } from "@modelscript/asam-osi";
import { printArenaDAE } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { formatLintSeverity, hasErrorDiagnostics, writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

const OSI_ACTIONS = ["inspect", "summary", "lint", "to-dae", "to-xosc"] as const;

export const OsiCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "osi <action> [files...]",
  describe: "Inspect, lint, lower to DAE, and project ASAM OSI 3.x traces (.osi, .osi.json)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: inspect | summary | lint | to-dae | to-xosc",
        choices: OSI_ACTIONS,
        demandOption: true,
      })
      .positional("files", {
        type: "string",
        array: true,
        describe: "Input ASAM OSI file(s) (.osi, .osi.json)",
      })
      .option("ego-name", {
        type: "string",
        describe: "Override ego entity name in `to-xosc` projection",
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
    const egoName = argv["ego-name"] ? String(argv["ego-name"]) : undefined;

    if (rawFiles.length === 0) {
      throw new CliError("Error: At least one ASAM OSI file (.osi, .osi.json) is required.", {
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

      const rawBytes = new Uint8Array(fs.readFileSync(absPath));
      const baseName = path.basename(absPath).replace(/(\.osi\.json|\.osi)$/i, "");
      const isJson = absPath.toLowerCase().endsWith(".json");
      const doc = parseOsi(isJson ? fs.readFileSync(absPath, "utf-8") : rawBytes);

      switch (action) {
        case "inspect": {
          console.log(`[ASAM OSI] File: ${path.basename(absPath)} (${rawBytes.length} bytes, format=${doc.format})`);
          console.log(`  Frames: ${doc.frames.length}`);
          for (let i = 0; i < Math.min(doc.frames.length, 10); i++) {
            const f = doc.frames[i]!;
            const tStr = f.timestamp ? `${f.timestamp.seconds}.${String(f.timestamp.nanos).padStart(9, "0")}s` : "-";
            console.log(
              `    - Frame[${i}] t=${tStr} host=${f.hostVehicleId ?? "-"} moving=${f.movingObjects.length} stationary=${f.stationaryObjects.length} lanes=${f.lanes.length}`,
            );
          }
          if (doc.frames.length > 10) {
            console.log(`    ... (${doc.frames.length - 10} more frame(s))`);
          }
          break;
        }

        case "summary": {
          const movingIds = new Set<number>();
          const laneIds = new Set<number>();
          for (const f of doc.frames) {
            for (const m of f.movingObjects) movingIds.add(m.id);
            for (const l of f.lanes) laneIds.add(l.id);
          }
          console.log(`ASAM OSI Summary: ${baseName}`);
          console.log(`  Format:          ${doc.format}`);
          console.log(`  Frames:          ${doc.frames.length}`);
          console.log(`  Moving Objects:  ${movingIds.size}`);
          console.log(`  Lanes:           ${laneIds.size}`);
          console.log(`  Parse Errors:    ${doc.parseErrors.length}`);
          break;
        }

        case "lint": {
          const diagnostics = lintOsi(doc);
          if (diagnostics.length === 0) {
            console.log(`[PASS] ${rawFile}: No ASAM OSI lint violations found.`);
          } else {
            console.log(`[ASAM OSI Linter] ${rawFile}: ${diagnostics.length} diagnostic(s) found:`);
            for (const d of diagnostics) {
              const loc = d.frameIndex !== undefined ? `frame ${d.frameIndex}` : "trace";
              console.log(`  [${loc}] ${formatLintSeverity(d.severity, "bracket")} [${d.code}] ${d.message}`);
            }
            if (hasErrorDiagnostics(diagnostics)) {
              process.exitCode = 1;
            }
          }
          break;
        }

        case "to-dae": {
          const dae = lowerOsiToDae(doc, { modelName: baseName });
          const printed = printArenaDAE(dae);
          writeOrPreviewTextOutput(printed, outArg, {
            writtenMessage: (resolvedPath) => `[ASAM OSI -> DAE] Written to ${resolvedPath}`,
          });
          break;
        }

        case "to-xosc": {
          const xosc = osiTraceToOpenScenario(doc, { egoName });
          writeOrPreviewTextOutput(xosc, outArg, {
            writtenMessage: (resolvedPath) => `[ASAM OSI -> OpenSCENARIO] Written to ${resolvedPath}`,
          });
          break;
        }
      }
    }
  },
};
